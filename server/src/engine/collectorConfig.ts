import { decryptString, encryptString, isEncryptedString, resolveEvidenceKey } from './crypto.js';
import { validateWebhookUrl } from './notifications.js';

export const COLLECTOR_PROVIDERS = [
  'AWS_API',
  'AWS_CUR',
  'OKTA',
  'ENTRA_ID',
  'GOOGLE_WORKSPACE',
  'DATAHUB_SNOWFLAKE',
  'DATAHUB_SPLUNK',
  'HTTP_JSON',
  'WEBHOOK_INGEST',
] as const;
export type CollectorProvider = (typeof COLLECTOR_PROVIDERS)[number];

export interface CollectorFieldSpec {
  key: string;
  label: string;
  secret: boolean;
  required?: boolean;
  multiline?: boolean;
  isUrl?: boolean;
  placeholder?: string;
}

export interface CollectorProviderSchema {
  provider: CollectorProvider;
  label: string;
  description: string;
  fields: CollectorFieldSpec[];
}

export const COLLECTOR_PROVIDER_SCHEMAS: readonly CollectorProviderSchema[] = [
  {
    provider: 'AWS_API',
    label: 'AWS 관리 API',
    description: 'Resource Explorer · Config · Organizations 읽기 전용 자산 수집',
    fields: [
      { key: 'accountId', label: 'AWS Account ID', secret: false, placeholder: '123456789012' },
      { key: 'regions', label: '리전 목록 (쉼표)', secret: false, placeholder: 'ap-northeast-2,us-east-1' },
      { key: 'roleArn', label: 'AssumeRole ARN (권장)', secret: false, placeholder: 'arn:aws:iam::123456789012:role/AuditPulseReadOnly' },
      { key: 'externalId', label: 'External ID', secret: true, placeholder: 'AssumeRole ExternalId' },
      { key: 'accessKeyId', label: 'Access Key ID', secret: true, placeholder: 'AKIA...' },
      { key: 'secretAccessKey', label: 'Secret Access Key', secret: true },
      { key: 'sessionToken', label: 'Session Token (선택)', secret: true },
    ],
  },
  {
    provider: 'AWS_CUR',
    label: 'AWS 청구서 (CUR / Cost)',
    description: 'Cost Explorer 또는 Athena 집계 비용 데이터 대사용',
    fields: [
      { key: 'accountId', label: 'Payer Account ID', secret: false, placeholder: '123456789012' },
      { key: 'region', label: '리전', secret: false, placeholder: 'us-east-1' },
      { key: 's3Bucket', label: 'CUR S3 버킷', secret: false, placeholder: 'company-cur-reports' },
      { key: 's3Prefix', label: 'S3 프리픽스', secret: false, placeholder: 'cur/hourly/' },
      { key: 'athenaDatabase', label: 'Athena DB명', secret: false, placeholder: 'athenacurcfn_cur' },
      { key: 'athenaWorkgroup', label: 'Athena Workgroup', secret: false, placeholder: 'primary' },
      { key: 'roleArn', label: 'AssumeRole ARN', secret: false },
      { key: 'accessKeyId', label: 'Access Key ID', secret: true },
      { key: 'secretAccessKey', label: 'Secret Access Key', secret: true },
    ],
  },
  {
    provider: 'OKTA',
    label: 'Okta (IdP / OAuth)',
    description: 'Okta 연동 앱 및 OAuth 승인 내역 수집',
    fields: [
      { key: 'domain', label: 'Okta 도메인', secret: false, required: true, placeholder: 'company.okta.com' },
      { key: 'apiToken', label: 'API Token (SSWS)', secret: true },
      { key: 'clientId', label: 'OAuth Client ID', secret: true },
      { key: 'clientSecret', label: 'OAuth Client Secret', secret: true },
    ],
  },
  {
    provider: 'ENTRA_ID',
    label: 'Microsoft Entra ID',
    description: 'Enterprise Apps 및 OAuth 권한 동의 내역 수집',
    fields: [
      { key: 'tenantId', label: 'Tenant ID', secret: false, required: true, placeholder: '00000000-0000-0000-0000-000000000000' },
      { key: 'clientId', label: 'Application (Client) ID', secret: true, required: true },
      { key: 'clientSecret', label: 'Client Secret', secret: true, required: true },
    ],
  },
  {
    provider: 'GOOGLE_WORKSPACE',
    label: 'Google Workspace',
    description: '직원 OAuth 토큰 승인(외부 SaaS · AI 도구) 수집',
    fields: [
      { key: 'customerId', label: 'Customer ID', secret: false, placeholder: 'my_customer' },
      { key: 'adminEmail', label: '위임 관리자 이메일', secret: false, placeholder: 'audit-reader@company.com' },
      { key: 'clientEmail', label: 'Service Account Email', secret: true },
      { key: 'privateKey', label: 'Service Account Private Key (PEM)', secret: true, multiline: true },
    ],
  },
  {
    provider: 'DATAHUB_SNOWFLAKE',
    label: 'DataHub · Snowflake',
    description: 'CUR · DNS · Flow Logs 집계 YAML 쿼리 실행용',
    fields: [
      { key: 'account', label: 'Account 식별자', secret: false, required: true, placeholder: 'xy12345.ap-northeast-2.aws' },
      { key: 'warehouse', label: 'Warehouse', secret: false, placeholder: 'AUDIT_WH' },
      { key: 'database', label: 'Database', secret: false, placeholder: 'SECURITY_DW' },
      { key: 'schema', label: 'Schema', secret: false, placeholder: 'PUBLIC' },
      { key: 'role', label: 'Role', secret: false, placeholder: 'AUDIT_READER' },
      { key: 'username', label: 'Username', secret: true },
      { key: 'password', label: 'Password', secret: true },
      { key: 'privateKey', label: 'Key-Pair Private Key (PEM)', secret: true, multiline: true },
    ],
  },
  {
    provider: 'DATAHUB_SPLUNK',
    label: 'DataHub · Splunk',
    description: 'DNS · VPC Flow Logs 집계 검색용',
    fields: [
      { key: 'baseUrl', label: 'Splunk REST URL', secret: false, required: true, isUrl: true, placeholder: 'https://splunk.company.com:8089' },
      { key: 'index', label: '기본 인덱스', secret: false, placeholder: 'main' },
      { key: 'token', label: 'Bearer / HEC Token', secret: true },
      { key: 'username', label: 'Username (선택)', secret: true },
      { key: 'password', label: 'Password (선택)', secret: true },
    ],
  },
  {
    provider: 'HTTP_JSON',
    label: '범용 HTTP JSON',
    description: '외부 ASM · CT Log · 사내 CMDB API 연동',
    fields: [
      { key: 'endpointUrl', label: 'Endpoint URL', secret: false, required: true, isUrl: true, placeholder: 'https://api.example.com/assets' },
      { key: 'method', label: 'HTTP 메서드', secret: false, placeholder: 'GET' },
      { key: 'apiKey', label: 'API Key', secret: true },
      { key: 'bearerToken', label: 'Bearer Token', secret: true },
      { key: 'basicUsername', label: 'Basic Auth User', secret: true },
      { key: 'basicPassword', label: 'Basic Auth Password', secret: true },
      { key: 'customHeaderName', label: '커스텀 헤더명', secret: false, placeholder: 'X-Api-Key' },
      { key: 'customHeaderValue', label: '커스텀 헤더값', secret: true },
    ],
  },
  {
    provider: 'WEBHOOK_INGEST',
    label: 'Webhook 푸시 수신',
    description: 'CI/CD · security-sidecar · 외부 스크립트 푸시 인증용',
    fields: [
      { key: 'sourceLabel', label: '소스 라벨', secret: false, placeholder: 'security-sidecar' },
      { key: 'allowedIpCidr', label: '허용 IP/CIDR (선택)', secret: false, placeholder: '10.0.0.0/8' },
      { key: 'sharedSecret', label: '공유 시크릿 (Bearer / HMAC)', secret: true, required: true },
    ],
  },
];

export interface StoredCollectorConfig {
  id: string;
  name: string;
  provider: CollectorProvider;
  enabled: boolean;
  scheduleCron: string;
  config: Record<string, string>;
  /** 키별 AES-256-GCM 암호문 ("APENC1:...") */
  encryptedSecrets: Record<string, string>;
  note: string;
  lastTestedAt: string | null;
  lastStatus: string;
  createdAt: string;
  updatedAt: string;
}

export interface MaskedSecretInfo {
  configured: boolean;
  masked: string;
}

export interface PublicCollectorConfig {
  id: string;
  name: string;
  provider: CollectorProvider;
  enabled: boolean;
  scheduleCron: string;
  config: Record<string, string>;
  secrets: Record<string, MaskedSecretInfo>;
  customSecretKeys: string[];
  note: string;
  lastTestedAt: string | null;
  lastStatus: string;
  createdAt: string;
  updatedAt: string;
}

export interface DecryptedCollectorConfig extends Omit<StoredCollectorConfig, 'encryptedSecrets'> {
  secrets: Record<string, string>;
}

const CUSTOM_KEY_REGEX = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

export function getProviderSchema(provider: string): CollectorProviderSchema | undefined {
  return COLLECTOR_PROVIDER_SCHEMAS.find((s) => s.provider === provider);
}

export function maskSecretValue(plaintext: string): string {
  if (!plaintext) return '';
  if (plaintext.length <= 4) return '****';
  if (plaintext.length <= 8) return `****${plaintext.slice(-2)}`;
  return `****${plaintext.slice(-4)}`;
}

export function toPublicCollectorConfig(stored: StoredCollectorConfig, dataDir: string): PublicCollectorConfig {
  const schema = getProviderSchema(stored.provider);
  const schemaSecretKeys = new Set(schema?.fields.filter((f) => f.secret).map((f) => f.key) ?? []);
  const secrets: Record<string, MaskedSecretInfo> = {};
  const customSecretKeys: string[] = [];

  let encKey: Buffer | null = null;
  const getKey = () => {
    if (!encKey) encKey = resolveEvidenceKey(dataDir);
    return encKey;
  };

  for (const k of schemaSecretKeys) {
    secrets[k] = { configured: false, masked: '' };
  }

  for (const [k, encVal] of Object.entries(stored.encryptedSecrets)) {
    if (!encVal) continue;
    let masked = '****';
    try {
      const plain = decryptString(encVal, getKey());
      masked = maskSecretValue(plain);
    } catch {
      masked = '****(복호화 오류)';
    }
    secrets[k] = { configured: true, masked };
    if (!schemaSecretKeys.has(k)) {
      customSecretKeys.push(k);
    }
  }

  return {
    id: stored.id,
    name: stored.name,
    provider: stored.provider,
    enabled: stored.enabled,
    scheduleCron: stored.scheduleCron,
    config: { ...stored.config },
    secrets,
    customSecretKeys: customSecretKeys.sort(),
    note: stored.note,
    lastTestedAt: stored.lastTestedAt,
    lastStatus: stored.lastStatus,
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  };
}

/** 서버 내부/수집기 실행 시에만 호출하여 복호화된 시크릿을 반환한다. REST API 응답에 절대 직접 반환하지 않는다. */
export function decryptCollectorConfig(stored: StoredCollectorConfig, dataDir: string): DecryptedCollectorConfig {
  const key = resolveEvidenceKey(dataDir);
  const secrets: Record<string, string> = {};
  for (const [k, encVal] of Object.entries(stored.encryptedSecrets)) {
    if (!encVal) continue;
    secrets[k] = decryptString(encVal, key);
  }
  const { encryptedSecrets: _ignored, ...rest } = stored;
  return { ...rest, secrets };
}

export function prepareCollectorConfigSave(
  raw: unknown,
  dataDir: string,
  existing?: StoredCollectorConfig,
):
  | {
      ok: true;
      value: {
        name: string;
        provider: CollectorProvider;
        enabled: boolean;
        scheduleCron: string;
        config: Record<string, string>;
        encryptedSecrets: Record<string, string>;
        note: string;
      };
      changedSecretKeys: string[];
      clearedSecretKeys: string[];
    }
  | { ok: false; message: string } {
  const b = (raw ?? {}) as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name.trim() : existing?.name ?? '';
  if (!name || name.length > 80) {
    return { ok: false, message: '설정 이름(name)은 1~80자여야 합니다.' };
  }

  const provider = (existing ? existing.provider : b.provider) as CollectorProvider;
  const schema = getProviderSchema(provider);
  if (!schema) {
    return { ok: false, message: `지원하지 않는 커넥터 유형입니다. (${COLLECTOR_PROVIDERS.join(', ')})` };
  }

  const enabled = typeof b.enabled === 'boolean' ? b.enabled : existing?.enabled ?? true;
  const scheduleCron = typeof b.scheduleCron === 'string' ? b.scheduleCron.trim().slice(0, 64) : existing?.scheduleCron ?? '';
  const note = typeof b.note === 'string' ? b.note.trim() : existing?.note ?? '';
  if (note.length > 500) {
    return { ok: false, message: '메모는 500자 이내여야 합니다.' };
  }

  const secretKeySet = new Set(schema.fields.filter((f) => f.secret).map((f) => f.key));
  const fieldByKey = new Map(schema.fields.map((f) => [f.key, f]));

  const config: Record<string, string> = existing ? { ...existing.config } : {};
  if (b.config !== undefined) {
    if (!b.config || typeof b.config !== 'object' || Array.isArray(b.config)) {
      return { ok: false, message: 'config는 key-value 객체여야 합니다.' };
    }
    for (const [k, v] of Object.entries(b.config as Record<string, unknown>)) {
      if (secretKeySet.has(k)) {
        return { ok: false, message: `민감 필드 '${k}'는 config가 아닌 secrets로 전달해야 합니다.` };
      }
      if (!fieldByKey.has(k) && !CUSTOM_KEY_REGEX.test(k)) {
        return { ok: false, message: `유효하지 않은 설정 키입니다: ${k}` };
      }
      if (v === null || v === undefined || String(v).trim() === '') {
        delete config[k];
        continue;
      }
      const str = String(v).trim();
      if (str.length > 1000) {
        return { ok: false, message: `설정 '${k}' 값은 1000자 이내여야 합니다.` };
      }
      if (fieldByKey.get(k)?.isUrl) {
        try {
          validateWebhookUrl(str);
        } catch (err) {
          return { ok: false, message: `${k}: ${(err as Error).message}` };
        }
      }
      config[k] = str;
    }
  }

  const encryptedSecrets: Record<string, string> = existing ? { ...existing.encryptedSecrets } : {};
  const clearedSecretKeys: string[] = [];
  if (Array.isArray(b.clearSecrets)) {
    for (const k of b.clearSecrets) {
      if (typeof k === 'string' && encryptedSecrets[k] !== undefined) {
        delete encryptedSecrets[k];
        clearedSecretKeys.push(k);
      }
    }
  }

  const changedSecretKeys: string[] = [];
  if (b.secrets !== undefined) {
    if (!b.secrets || typeof b.secrets !== 'object' || Array.isArray(b.secrets)) {
      return { ok: false, message: 'secrets는 key-value 객체여야 합니다.' };
    }
    const encKey = resolveEvidenceKey(dataDir);
    for (const [k, v] of Object.entries(b.secrets as Record<string, unknown>)) {
      if (!secretKeySet.has(k) && !CUSTOM_KEY_REGEX.test(k)) {
        return { ok: false, message: `유효하지 않은 시크릿 키입니다: ${k}` };
      }
      if (v === null || v === undefined || typeof v !== 'string') continue;
      // 빈 문자열이면 기존 암호화 값 유지
      if (v.trim() === '') continue;
      if (v.length > 16384) {
        return { ok: false, message: `시크릿 '${k}' 값이 너무 큽니다 (최대 16KB).` };
      }
      encryptedSecrets[k] = isEncryptedString(v) ? v : encryptString(v, encKey);
      changedSecretKeys.push(k);
    }
  }

  return {
    ok: true,
    value: { name, provider, enabled, scheduleCron, config, encryptedSecrets, note },
    changedSecretKeys,
    clearedSecretKeys,
  };
}
