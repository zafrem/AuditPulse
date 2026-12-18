import type { AuditPulseStore, WeeklyDeltaSummary } from '../db.js';
import type { EvaluationRun } from '../types.js';
import { apiKeyPresent, askClaudeJsonDetailed, getRuntimeLlmSettings } from './llm.js';

export interface ReportAnalysisCommentary {
  evaluationId: string;
  summary: string;
  keyRisks: string[];
  recommendations: string[];
  source: 'MANUAL' | 'CLAUDE';
  model?: string;
  updatedAt: string;
  updatedBy: string;
}

const META_PREFIX = 'report_analysis:';

function analysisMetaKey(evaluationId: string, frameworkId?: string): string {
  const fw = frameworkId?.trim();
  return fw && fw !== 'all' ? `${META_PREFIX}${evaluationId}:${fw}` : `${META_PREFIX}${evaluationId}`;
}

export function loadReportAnalysis(
  store: AuditPulseStore,
  evaluationId: string,
  frameworkId?: string,
): ReportAnalysisCommentary | null {
  const raw = store.getMeta(analysisMetaKey(evaluationId, frameworkId), '');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ReportAnalysisCommentary>;
    if (!parsed || typeof parsed !== 'object') return null;
    return {
      evaluationId,
      summary: typeof parsed.summary === 'string' ? parsed.summary : '',
      keyRisks: Array.isArray(parsed.keyRisks) ? parsed.keyRisks.map((x) => String(x)).filter(Boolean) : [],
      recommendations: Array.isArray(parsed.recommendations) ? parsed.recommendations.map((x) => String(x)).filter(Boolean) : [],
      source: parsed.source === 'CLAUDE' ? 'CLAUDE' : 'MANUAL',
      model: typeof parsed.model === 'string' ? parsed.model : undefined,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
      updatedBy: typeof parsed.updatedBy === 'string' ? parsed.updatedBy : '',
    };
  } catch {
    return null;
  }
}

export function saveReportAnalysis(
  store: AuditPulseStore,
  evaluationId: string,
  input: {
    summary: string;
    keyRisks: string[];
    recommendations: string[];
    source: 'MANUAL' | 'CLAUDE';
    model?: string;
    frameworkId?: string;
  },
  actor: string,
): ReportAnalysisCommentary {
  const record: ReportAnalysisCommentary = {
    evaluationId,
    summary: input.summary.trim().slice(0, 3000),
    keyRisks: input.keyRisks.map((s) => s.trim()).filter(Boolean).slice(0, 8),
    recommendations: input.recommendations.map((s) => s.trim()).filter(Boolean).slice(0, 8),
    source: input.source,
    model: input.model,
    updatedAt: new Date().toISOString(),
    updatedBy: actor,
  };
  store.setMeta(analysisMetaKey(evaluationId, input.frameworkId), JSON.stringify(record));
  return record;
}

export function validateReportAnalysisInput(raw: unknown):
  | { ok: true; value: { summary: string; keyRisks: string[]; recommendations: string[] } }
  | { ok: false; message: string } {
  const b = (raw ?? {}) as Record<string, unknown>;
  const summary = typeof b.summary === 'string' ? b.summary.trim() : '';
  if (summary.length > 3000) return { ok: false, message: '종합 요약은 3000자 이내여야 합니다.' };
  const toList = (v: unknown): string[] => {
    if (Array.isArray(v)) return v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean).slice(0, 8);
    if (typeof v === 'string') return v.split('\n').map((x) => x.replace(/^[•\-*]\s*/, '').trim()).filter(Boolean).slice(0, 8);
    return [];
  };
  const keyRisks = toList(b.keyRisks);
  const recommendations = toList(b.recommendations);
  if (!summary && keyRisks.length === 0 && recommendations.length === 0) {
    return { ok: false, message: '요약, 주요 리스크, 권고 사항 중 하나 이상을 입력하세요.' };
  }
  return { ok: true, value: { summary, keyRisks, recommendations } };
}

/**
 * 익명화된 평가 요약(회사명·개인정보·비밀값·증적 원문 제외)만 Claude API로 보내
 * PDF 리포트 상단 경영진 분석 코멘트(JSON)를 생성한다.
 */
export async function generateClaudeReportAnalysis(
  run: EvaluationRun,
  weeklyDelta: WeeklyDeltaSummary | null,
  frameworkSummaries: Array<{ shortName: string; complianceRate: number; delta?: number | null }>,
  opts: { fetchImpl?: typeof fetch; scopeLabel?: string } = {},
): Promise<
  | { ok: true; value: { summary: string; keyRisks: string[]; recommendations: string[]; model: string } }
  | { ok: false; status: number; message: string }
> {
  if (!apiKeyPresent()) {
    return {
      ok: false,
      status: 400,
      message: 'Claude API 키가 설정되어 있지 않습니다. 대시보드 → [PDF 분석 코멘트] 또는 [법령·규칙 → LLM 설정]에서 키를 입력해 암호화 저장하세요.',
    };
  }
  const settings = getRuntimeLlmSettings();
  if (!settings.enabled) {
    return { ok: false, status: 400, message: 'LLM 기능이 비활성화되어 있습니다. (법령·규칙 → LLM 설정에서 활성화)' };
  }
  if (!settings.allowCompanyData) {
    return {
      ok: false,
      status: 409,
      message: '회사 현황/판정 결과 전송이 꺼져 있습니다. (법령·규칙 → LLM 설정에서 allowCompanyData를 켜주세요. 회사명·개인정보·비밀값은 전송하지 않습니다.)',
    };
  }

  const { summary } = run;
  const severityRank: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  const topIssues = run.results
    .filter((r) => r.status === 'FAIL' || r.status === 'PARTIAL' || r.status === 'WARN')
    .sort((a, b) => (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9))
    .slice(0, 12)
    .map((r) => ({
      code: r.ismspControlCode,
      status: r.status,
      severity: r.severity,
      title: r.title,
    }));

  const payload = {
    overall: {
      complianceRate: summary.complianceRate,
      passCount: summary.passCount,
      failAndPartialCount: summary.failCount + summary.partialCount,
      criticalFailCount: summary.criticalFailCount,
      highFailCount: summary.highFailCount,
      warnCount: summary.warnCount,
      unknownCount: summary.unknownCount ?? 0,
      applicableRules: summary.applicableRules,
      totalRules: summary.totalRules,
    },
    weeklyDelta: weeklyDelta?.hasBaseline
      ? {
          days: weeklyDelta.actualDaysDiff,
          complianceRateDelta: weeklyDelta.complianceRateDelta,
          passDelta: weeklyDelta.passDelta,
          failDelta: weeklyDelta.failDelta,
          warnDelta: weeklyDelta.warnDelta,
        }
      : null,
    domains: summary.domainSummaries.map((d) => ({
      domain: d.domain,
      rate: d.complianceRate,
      pass: d.pass,
      warn: d.warn,
      fail: d.fail + d.partial,
      unknown: d.unknown ?? 0,
    })),
    frameworks: frameworkSummaries.slice(0, 8),
    topIssues,
  };

  const scopeDesc = opts.scopeLabel ? `대상 인증 범위: ${opts.scopeLabel}` : '대상 인증 범위: 전체 (ISMS-P 및 멀티 프레임워크 종합)';
  const systemPrompt = [
    '당신은 국내 ISMS-P 및 멀티 프레임워크(ISO 27001, SOC 2, PCI-DSS) 컴플라이언스 수석 심사원이다.',
    scopeDesc,
    '주어진 익명화 수치와 미충족 항목 목록만 근거로 경영진 보고용 PDF 리포트 최상단에 들어갈 간결하고 명확한 한국어 분석 코멘트를 작성하라.',
    '제공되지 않은 수치나 회사명을 지어내지 마라.',
    '반드시 아래 JSON 형식만 출력하라:',
    '{',
    '  "summary": "2~4문장의 핵심 종합 평가 (현재 수준, 7일 추세, 핵심 병목 포함)",',
    '  "keyRisks": ["가장 시급한 리스크 1 (최대 1문장)", "리스크 2", "리스크 3"],',
    '  "recommendations": ["우선 실행 권고 1 (구체적·간결)", "권고 2", "권고 3"]',
    '}',
  ].join('\n');

  const res = await askClaudeJsonDetailed(systemPrompt, JSON.stringify(payload), {
    fetchImpl: opts.fetchImpl,
    maxTokens: 1200,
    timeoutMs: 60_000,
    useEffort: false,
  });

  if (!res.ok) {
    return { ok: false, status: res.status ?? 502, message: res.error };
  }

  const parsedSummary = typeof res.data.summary === 'string' ? res.data.summary.trim() : '';
  const keyRisks = Array.isArray(res.data.keyRisks) ? res.data.keyRisks.map((x) => String(x).trim()).filter(Boolean).slice(0, 5) : [];
  const recommendations = Array.isArray(res.data.recommendations)
    ? res.data.recommendations.map((x) => String(x).trim()).filter(Boolean).slice(0, 5)
    : [];

  if (!parsedSummary) {
    return { ok: false, status: 502, message: 'Claude 응답에 요약(summary)이 비어 있습니다.' };
  }

  return {
    ok: true,
    value: {
      summary: parsedSummary,
      keyRisks,
      recommendations,
      model: settings.model,
    },
  };
}
