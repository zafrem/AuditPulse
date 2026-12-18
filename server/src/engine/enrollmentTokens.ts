import crypto from 'node:crypto';

/** 그룹 등록 토큰 접두사. 전역 토큰(AGENT_ENROLLMENT_TOKEN)과 구분하는 용도이며 비밀이 아니다. */
export const GROUP_TOKEN_PREFIX = 'apgt_';
export const MAX_TOKEN_LABELS = 10;
export const MAX_TOKEN_NAME = 80;
export const MAX_TOKEN_DAYS = 365;

const LABEL_KEY_RE = /^[a-z][a-z0-9_.-]{0,31}$/;
const LABEL_VALUE_RE = /^[\p{L}\p{N}_.:\/@+ -]{1,64}$/u;

export function generateGroupToken(): string {
  return GROUP_TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
}

export function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token, 'utf-8').digest('hex');
}

export function looksLikeGroupToken(token: string): boolean {
  return token.startsWith(GROUP_TOKEN_PREFIX) && token.length >= GROUP_TOKEN_PREFIX.length + 32;
}

export function validateEnrollmentTokenInput(raw: unknown):
  | { ok: true; value: { name: string; labels: Record<string, string>; expiresAt: string | null } }
  | { ok: false; message: string } {
  const b = (raw ?? {}) as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name || name.length > MAX_TOKEN_NAME) return { ok: false, message: `이름은 1~${MAX_TOKEN_NAME}자여야 합니다.` };

  const labels: Record<string, string> = {};
  if (b.labels !== undefined) {
    if (typeof b.labels !== 'object' || b.labels === null || Array.isArray(b.labels)) {
      return { ok: false, message: 'labels는 키-값 객체여야 합니다.' };
    }
    const entries = Object.entries(b.labels as Record<string, unknown>);
    if (entries.length > MAX_TOKEN_LABELS) return { ok: false, message: `라벨은 최대 ${MAX_TOKEN_LABELS}개입니다.` };
    for (const [k, v] of entries) {
      if (!LABEL_KEY_RE.test(k)) return { ok: false, message: `라벨 키 형식 오류(소문자로 시작, 32자 이내): ${k}` };
      if (typeof v !== 'string' || !LABEL_VALUE_RE.test(v.trim())) {
        return { ok: false, message: `라벨 값 형식 오류(64자 이내, 문자·숫자·_.:/@+- 만 허용): ${k}` };
      }
      labels[k] = v.trim();
    }
  }

  let expiresAt: string | null = null;
  if (b.expiresInDays !== undefined && b.expiresInDays !== null) {
    const d = Number(b.expiresInDays);
    if (!Number.isInteger(d) || d < 1 || d > MAX_TOKEN_DAYS) {
      return { ok: false, message: `expiresInDays는 1~${MAX_TOKEN_DAYS} 사이 정수여야 합니다.` };
    }
    expiresAt = new Date(Date.now() + d * 86_400_000).toISOString();
  }
  return { ok: true, value: { name, labels, expiresAt } };
}
