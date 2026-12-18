import Anthropic from '@anthropic-ai/sdk';
import type { AuditPulseStore } from '../db.js';
import { decryptString, encryptString, resolveEvidenceKey } from './crypto.js';

const API_KEY_META = 'llm_api_key_enc';

/** 기본 모델: Claude Opus 5.5. 제품 설정(PUT /settings/llm) 또는 LAW_LLM_MODEL 로 바꿀 수 있다. */
export const DEFAULT_LLM_MODEL = 'claude-opus-5-5';
export const EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type LlmEffort = (typeof EFFORT_LEVELS)[number];

export interface LlmSettings {
  /** LLM 보조 기능 사용 여부 (키가 있어도 끌 수 있음) */
  enabled: boolean;
  model: string;
  effort: LlmEffort;
  /**
   * 회사 현황(설정값·판정 결과)을 Claude API로 보내 법령과 대조 분석하는 것을 허용할지.
   * 기본 꺼짐: 켜야만 법령-현황 대조 분석이 동작한다. 개인정보 원문·증적 파일·회사명은 어떤 경우에도 보내지 않는다.
   */
  allowCompanyData: boolean;
}

export function defaultLlmSettings(): LlmSettings {
  return {
    enabled: true,
    model: process.env.LAW_LLM_MODEL?.trim() || DEFAULT_LLM_MODEL,
    effort: 'medium',
    allowCompanyData: false,
  };
}

export interface LlmUsage {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
}

let usageStore: AuditPulseStore | null = null;

export function getLlmUsage(store: AuditPulseStore): LlmUsage {
  try {
    return { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, ...(JSON.parse(store.getMeta('llm_usage', '{}')) as Partial<LlmUsage>) };
  } catch {
    return { calls: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 };
  }
}

function recordUsage(u: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number | null }): void {
  if (!usageStore) return;
  const cur = getLlmUsage(usageStore);
  usageStore.setMeta(
    'llm_usage',
    JSON.stringify({
      calls: cur.calls + 1,
      inputTokens: cur.inputTokens + (u.input_tokens ?? 0),
      outputTokens: cur.outputTokens + (u.output_tokens ?? 0),
      cacheReadTokens: cur.cacheReadTokens + (u.cache_read_input_tokens ?? 0),
    }),
  );
}

// 서버 프로세스의 현재 설정 (시작 시 DB에서 로드, 설정 변경 시 갱신)
let runtime: LlmSettings = defaultLlmSettings();

export function getRuntimeLlmSettings(): LlmSettings {
  return runtime;
}

export function loadLlmSettings(store: AuditPulseStore): LlmSettings {
  usageStore = store;
  let stored: Partial<LlmSettings> = {};
  try {
    stored = JSON.parse(store.getMeta('llm_settings', '{}')) as Partial<LlmSettings>;
  } catch {
    stored = {};
  }
  runtime = sanitizeLlmSettings({ ...defaultLlmSettings(), ...stored });
  return runtime;
}

export function sanitizeLlmSettings(input: Partial<LlmSettings>): LlmSettings {
  const base = defaultLlmSettings();
  const model = typeof input.model === 'string' && /^[A-Za-z0-9._-]{3,64}$/.test(input.model.trim()) ? input.model.trim() : base.model;
  const effort = EFFORT_LEVELS.includes(input.effort as LlmEffort) ? (input.effort as LlmEffort) : base.effort;
  return {
    enabled: typeof input.enabled === 'boolean' ? input.enabled : base.enabled,
    model,
    effort,
    allowCompanyData: input.allowCompanyData === true,
  };
}

export function saveLlmSettings(store: AuditPulseStore, input: Partial<LlmSettings>): LlmSettings {
  runtime = sanitizeLlmSettings({ ...runtime, ...input });
  store.setMeta('llm_settings', JSON.stringify(runtime));
  return runtime;
}

function maskApiKey(plain: string): string {
  if (!plain) return '';
  if (plain.length <= 8) return '****';
  return `${plain.slice(0, 4)}****${plain.slice(-4)}`;
}

export function saveLlmApiKey(store: AuditPulseStore, rawApiKey: string): void {
  const trimmed = rawApiKey.trim();
  if (!trimmed) return;
  const enc = encryptString(trimmed, resolveEvidenceKey(store.dataDir));
  store.setMeta(API_KEY_META, enc);
}

export function clearLlmApiKey(store: AuditPulseStore): void {
  store.deleteMeta(API_KEY_META);
}

export function resolveLlmApiKey(store: AuditPulseStore | null = usageStore): {
  key: string;
  source: 'STORED_ENCRYPTED' | 'ENV' | 'NONE';
} {
  if (store) {
    const enc = store.getMeta(API_KEY_META, '');
    if (enc) {
      try {
        const plain = decryptString(enc, resolveEvidenceKey(store.dataDir)).trim();
        if (plain) return { key: plain, source: 'STORED_ENCRYPTED' };
      } catch {
        // 키 변경 등으로 복호화 실패 시 안전하게 무시하고 폴백
      }
    }
  }
  const envKey = process.env.ANTHROPIC_API_KEY?.trim() || '';
  if (envKey) return { key: envKey, source: 'ENV' };
  return { key: '', source: 'NONE' };
}

export function getLlmApiKeyStatus(store: AuditPulseStore | null = usageStore): {
  configured: boolean;
  source: 'STORED_ENCRYPTED' | 'ENV' | 'NONE';
  masked: string;
} {
  const resolved = resolveLlmApiKey(store);
  return {
    configured: Boolean(resolved.key),
    source: resolved.source,
    masked: resolved.key ? maskApiKey(resolved.key) : '',
  };
}

export function apiKeyPresent(): boolean {
  return Boolean(resolveLlmApiKey().key);
}

/** 키가 있고 설정에서 켜져 있을 때만 LLM 보조 기능을 쓴다. */
export function llmConfigured(): boolean {
  return apiKeyPresent() && runtime.enabled;
}

export interface ClaudeJsonResult {
  ok: true;
  data: Record<string, unknown>;
}
export interface ClaudeJsonError {
  ok: false;
  status?: number;
  error: string;
}

/**
 * Claude API(공식 SDK)로 JSON 객체 하나를 요청하고 실패 시 구체적인 오류 사유를 반환한다.
 * - API 키는 절대 로그나 오류 메시지에 포함하지 않는다.
 * - 모델이 output_config(effort)를 지원하지 않아 400을 반환하면 output_config 없이 1회 재시도한다.
 */
export async function askClaudeJsonDetailed(
  system: string,
  user: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; maxTokens?: number; useEffort?: boolean } = {},
): Promise<ClaudeJsonResult | ClaudeJsonError> {
  const apiKey = resolveLlmApiKey().key;
  if (!apiKey) return { ok: false, status: 400, error: 'Claude API 키가 설정되지 않았습니다.' };
  if (!runtime.enabled) return { ok: false, status: 400, error: 'LLM 기능이 비활성화되어 있습니다.' };

  const client = new Anthropic({ apiKey, fetch: opts.fetchImpl, maxRetries: 1, timeout: opts.timeoutMs ?? 60_000 });
  const send = async (withEffort: boolean) => {
    const params: Record<string, unknown> = {
      model: runtime.model,
      max_tokens: opts.maxTokens ?? 8000,
      system,
      messages: [{ role: 'user', content: user }],
    };
    if (withEffort && opts.useEffort !== false) {
      params.output_config = { effort: runtime.effort };
    }
    return client.messages.create(params as unknown as Anthropic.MessageCreateParamsNonStreaming);
  };

  try {
    let res: Anthropic.Message;
    try {
      res = await send(opts.useEffort !== false);
    } catch (firstErr) {
      const msg = firstErr instanceof Error ? firstErr.message : String(firstErr);
      const status = (firstErr as { status?: number })?.status;
      if (opts.useEffort !== false && status === 400 && /output_config|effort/i.test(msg)) {
        res = await send(false);
      } else {
        throw firstErr;
      }
    }

    recordUsage(res.usage);
    if (res.stop_reason === 'refusal') return { ok: false, status: 422, error: 'Claude 모델이 요청 응답을 거절(refusal)했습니다.' };
    if (res.stop_reason === 'max_tokens') return { ok: false, status: 502, error: '응답이 최대 토큰 한도(max_tokens)에서 잘렸습니다.' };
    const text = res.content.find((b): b is Anthropic.TextBlock => b.type === 'text')?.text ?? '';
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return { ok: false, status: 502, error: 'Claude 응답에서 JSON 객체를 찾을 수 없습니다.' };
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, status: 502, error: 'Claude 응답이 유효한 JSON 객체가 아닙니다.' };
    }
    return { ok: true, data: parsed as Record<string, unknown> };
  } catch (err) {
    const status = (err as { status?: number })?.status;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = rawMsg.replace(/sk-ant-[A-Za-z0-9_-]+/g, 'sk-ant-***').slice(0, 400);
    return { ok: false, status: status ?? 502, error: status ? `Claude API 오류 (HTTP ${status}): ${safeMsg}` : `Claude API 호출 실패: ${safeMsg}` };
  }
}

/**
 * Claude API(공식 SDK)로 JSON 객체 하나를 요청한다. 키 미설정·비활성·거절(refusal)·오류·JSON 아님이면 null.
 * 전송 내용은 호출부가 책임진다.
 */
export async function askClaudeJson(
  system: string,
  user: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; maxTokens?: number } = {},
): Promise<Record<string, unknown> | null> {
  const res = await askClaudeJsonDetailed(system, user, opts);
  return res.ok ? res.data : null;
}
