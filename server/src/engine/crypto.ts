import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAGIC = Buffer.from('APENC1', 'ascii'); // 6 bytes
const IV_LEN = 12;
const TAG_LEN = 16;

function isProduction(): boolean {
  return process.env.NODE_ENV === 'production';
}

function parseKeyString(raw: string): Buffer {
  const trimmed = raw.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  const b64 = Buffer.from(trimmed, 'base64');
  if (b64.length === 32 && b64.toString('base64') === trimmed) {
    return b64;
  }
  // 32바이트 미만의 키 문자열도 안전하게 32바이트 키로 파생
  return crypto.createHash('sha256').update(trimmed, 'utf-8').digest();
}

/**
 * 증적 암호화 키를 로드한다.
 * - EVIDENCE_ENCRYPTION_KEY 환경변수가 있으면 사용 (운영 환경에서는 필수, 16자 이상)
 * - 개발/로컬 환경에서는 <dataDir>/.evidence-key 파일에 32바이트 무작위 키를 자동 생성(0600) 후 재사용
 */
export function resolveEvidenceKey(dataDir: string): Buffer {
  const envKey = process.env.EVIDENCE_ENCRYPTION_KEY?.trim();
  if (envKey) {
    if (isProduction() && envKey.length < 16) {
      throw new Error('운영 환경에서는 EVIDENCE_ENCRYPTION_KEY를 16자 이상(권장 64자리 hex)으로 설정해야 합니다.');
    }
    return parseKeyString(envKey);
  }

  if (isProduction()) {
    throw new Error('운영 환경(NODE_ENV=production)에서는 EVIDENCE_ENCRYPTION_KEY 환경변수가 필수입니다.');
  }

  const keyFile = path.join(dataDir, '.evidence-key');
  if (fs.existsSync(keyFile)) {
    const saved = fs.readFileSync(keyFile, 'utf-8').trim();
    if (/^[0-9a-fA-F]{64}$/.test(saved)) {
      return Buffer.from(saved, 'hex');
    }
  }

  fs.mkdirSync(dataDir, { recursive: true });
  const generated = crypto.randomBytes(32);
  fs.writeFileSync(keyFile, `${generated.toString('hex')}\n`, { mode: 0o600 });
  return generated;
}

/**
 * AES-256-GCM 인증 암호화 포맷: [MAGIC(6) | IV(12) | TAG(16) | CIPHERTEXT]
 */
export function encryptBuffer(plaintext: Buffer, key: Buffer): Buffer {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([MAGIC, iv, tag, ciphertext]);
}

export function isEncryptedPayload(data: Buffer): boolean {
  return data.length >= MAGIC.length + IV_LEN + TAG_LEN && data.subarray(0, MAGIC.length).equals(MAGIC);
}

export function decryptBuffer(encrypted: Buffer, key: Buffer): Buffer {
  if (!isEncryptedPayload(encrypted)) {
    throw new Error('암호화된 증적 포맷(APENC1)이 아닙니다.');
  }
  const ivStart = MAGIC.length;
  const tagStart = ivStart + IV_LEN;
  const dataStart = tagStart + TAG_LEN;

  const iv = encrypted.subarray(ivStart, tagStart);
  const tag = encrypted.subarray(tagStart, dataStart);
  const ciphertext = encrypted.subarray(dataStart);

  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

const STRING_ENC_PREFIX = 'APENC1:';

export function isEncryptedString(value: string): boolean {
  return value.startsWith(STRING_ENC_PREFIX);
}

/**
 * DB(meta_state 등)에 저장되는 민감 설정 문자열(Webhook URL 등)을 AES-256-GCM으로 암호화한다.
 */
export function encryptString(plaintext: string, key: Buffer): string {
  if (!plaintext) return '';
  const enc = encryptBuffer(Buffer.from(plaintext, 'utf-8'), key);
  return `${STRING_ENC_PREFIX}${enc.toString('base64')}`;
}

/**
 * encryptString으로 암호화된 문자열을 복호화한다.
 * 기존 평문 레코드(마이그레이션 전 데이터)는 그대로 반환해 무중단 호환을 유지한다.
 */
export function decryptString(stored: string, key: Buffer): string {
  if (!stored) return '';
  if (!isEncryptedString(stored)) return stored;
  const buf = Buffer.from(stored.slice(STRING_ENC_PREFIX.length), 'base64');
  return decryptBuffer(buf, key).toString('utf-8');
}
