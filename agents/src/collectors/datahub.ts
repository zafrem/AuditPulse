import crypto from 'node:crypto';
import fs from 'node:fs';
import yaml from 'js-yaml';
import { CollectorSkip, clampInt, type AgentObservationInput, type Collector, type CollectorOutput } from '../collect.js';

export type DataHubDriverType = 'snowflake' | 'splunk' | 'http_json';
export type DataHubValueKind = 'bool' | 'int' | 'double' | 'enum' | 'list' | 'date';

export interface DataHubQueryItem {
  /** 수집기 이름 (미지정 시 factKey 기반 자동 생성) */
  id?: string;
  /** AuditPulse 중앙 Fact Schema 키 (예: tech.endpoint_encryption_and_mdm_enforced) */
  factKey: string;
  valueKind: DataHubValueKind;
  /** 실행할 읽기 전용 SQL 또는 SPL 쿼리 ({{var}} 치환 지원) */
  query: string;
  /** 출력 결과에서 값을 읽을 컬럼명 (기본: "val") */
  valueColumn?: string;
  /** 업스트림 원천 데이터의 최신 시각 컬럼명 (기본: "observed_at") */
  observedAtColumn?: string;
  /** 자산/뷰 식별자 컬럼명 또는 고정 리소스 라벨 */
  targetColumn?: string;
  targetResource?: string;
  /** 업스트림 데이터 허용 최대 경과 시간(시간, 기본: 팩 defaultMaxAgeHours 또는 48) */
  maxAgeHours?: number;
  /** 회사별 코드값을 AuditPulse 표준 값으로 치환 (예: { "TLSv1.3": "TLS_1_3" }) */
  valueMap?: Record<string, string>;
  /** 숫자형 허용 범위 (선택) */
  min?: number;
  max?: number;
  /**
   * true면 결과의 **행 1개 = 대상 1개**로 보고한다(수천 대 DB·계정의 요약을 한 쿼리로 수집).
   * `targetColumn`이 필수이며 대상 이름이 비어 있거나 중복이면 그 행은 보고하지 않는다.
   * 각 행은 집계 결과(예: 대상별 암호화 여부)여야 하며 원문 로그 덤프는 허용되지 않는다.
   */
  perTarget?: boolean;
  /** perTarget 최대 대상 수(기본 5000, 상한 20000). 초과분은 보고하지 않고 TRUNCATED 경고를 낸다. */
  maxTargets?: number;
}

export interface DataHubQueryPack {
  packName: string;
  driver: DataHubDriverType;
  defaultMaxAgeHours?: number;
  /** 회사별 DB/스키마/인덱스명 등 템플릿 변수 ({{key}} 치환) */
  vars?: Record<string, string | number>;
  queries: DataHubQueryItem[];
}

export interface DataHubQueryExecutionResult {
  rows: Array<Record<string, unknown>>;
  queryId?: string;
  /** 드라이버가 결과를 일부만 가져온 경우(분할 결과·행 수 상한) true */
  truncated?: boolean;
}

export interface DataHubDriver {
  readonly type: DataHubDriverType;
  execute(
    query: string,
    meta: { factKey: string; vars: Record<string, string>; maxRows?: number },
  ): Promise<DataHubQueryExecutionResult>;
}

export const DEFAULT_MAX_TARGETS = 5000;
export const MAX_TARGETS_LIMIT = 20000;
const MAX_TARGET_LEN = 240;

const SAFE_VAR_VALUE = /^[A-Za-z0-9_.\-/:* ]+$/;
const MAX_SCALAR_STR_LEN = 512;

const FORBIDDEN_SQL_PATTERNS: RegExp[] = [
  /;/,
  /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|MERGE|TRUNCATE|GRANT|REVOKE|EXEC|EXECUTE|CALL|PUT|REMOVE)\b/i,
  /\bCOPY\s+INTO\b/i,
];

const FORBIDDEN_SPL_PATTERNS: RegExp[] = [
  /\|\s*(outputlookup|outputcsv|delete|collect|sendemail|script|run)\b/i,
];

export function interpolateQuery(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    if (!(key in vars)) {
      throw new CollectorSkip('DATAHUB_MISSING_VAR', `쿼리 템플릿 변수 누락: ${key}`);
    }
    const val = vars[key];
    if (!SAFE_VAR_VALUE.test(val)) {
      throw new CollectorSkip('DATAHUB_UNSAFE_VAR', `허용되지 않는 문자가 포함된 변수 값: ${key}`);
    }
    return val;
  });
}

/**
 * 실행 전 Read-Only 가드: 쓰기·변경·다중 문장 쿼리를 원천 차단한다.
 */
export function assertReadOnlyQuery(driver: DataHubDriverType, query: string): void {
  const trimmed = query.trim().replace(/;+\s*$/, '');
  if (!trimmed) {
    throw new CollectorSkip('DATAHUB_EMPTY_QUERY', '쿼리가 비어 있습니다.');
  }
  // 주석 제거 후 검사
  const stripped = trimmed
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .trim();

  if (driver === 'splunk') {
    for (const pat of FORBIDDEN_SPL_PATTERNS) {
      if (pat.test(stripped)) {
        throw new Error(`Splunk Read-Only 정책 위반 쿼리 차단: ${pat.source}`);
      }
    }
    return;
  }

  // snowflake / http_json(SQL)
  if (!/^(SELECT|WITH)\b/i.test(stripped)) {
    throw new Error('Read-Only 정책 위반: SQL 쿼리는 SELECT 또는 WITH로 시작해야 합니다.');
  }
  for (const pat of FORBIDDEN_SQL_PATTERNS) {
    if (pat.test(stripped)) {
      throw new Error(`SQL Read-Only 정책 위반 키워드 차단: ${pat.source}`);
    }
  }
}

function applyValueMap(raw: string, valueMap?: Record<string, string>): string {
  if (!valueMap) return raw;
  if (raw in valueMap) return valueMap[raw];
  const upper = raw.toUpperCase();
  for (const [k, v] of Object.entries(valueMap)) {
    if (k.toUpperCase() === upper) return v;
  }
  return raw;
}

/**
 * 회사마다 다른 표현형(1/0, Y/N, "TLSv1.3", 콤마 구분 리스트 등)을 AuditPulse 정형 타입으로 변환한다.
 * 판단 불가(null/빈값)나 원문 덤프 의심(과도한 길이)은 CollectorSkip으로 안전하게 제외한다.
 */
export function coerceTypedValue(
  raw: unknown,
  item: Pick<DataHubQueryItem, 'valueKind' | 'valueMap' | 'min' | 'max'>,
): boolean | number | string | string[] {
  if (raw === null || raw === undefined || raw === '') {
    throw new CollectorSkip('DATAHUB_NULL_VALUE', '집계 결과 값이 비어 있습니다.');
  }

  if (typeof raw === 'string' && raw.length > MAX_SCALAR_STR_LEN && item.valueKind !== 'list') {
    throw new CollectorSkip('DATAHUB_PAYLOAD_TOO_LARGE', '원문 로그/PII 혼입 의심으로 결과 차단');
  }

  switch (item.valueKind) {
    case 'bool': {
      if (typeof raw === 'boolean') return raw;
      if (typeof raw === 'number') {
        if (raw === 1) return true;
        if (raw === 0) return false;
      }
      const norm = String(raw).trim().toLowerCase();
      if (['true', '1', 'y', 'yes', 'on', 'enabled', 'pass'].includes(norm)) return true;
      if (['false', '0', 'n', 'no', 'off', 'disabled', 'fail'].includes(norm)) return false;
      throw new CollectorSkip('DATAHUB_INVALID_BOOL', `불리언 변환 불가: ${norm.slice(0, 32)}`);
    }
    case 'int': {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new CollectorSkip('DATAHUB_INVALID_INT', '정수 변환 불가');
      const min = item.min ?? 0;
      const max = item.max ?? 100_000_000;
      return clampInt(n, min, max);
    }
    case 'double': {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw new CollectorSkip('DATAHUB_INVALID_NUMBER', '숫자 변환 불가');
      const min = item.min ?? 0;
      const max = item.max ?? 100_000_000;
      return Math.min(max, Math.max(min, Math.round(n * 100) / 100));
    }
    case 'enum': {
      const mapped = applyValueMap(String(raw).trim(), item.valueMap);
      if (!mapped) throw new CollectorSkip('DATAHUB_EMPTY_ENUM', 'Enum 값이 비어 있습니다.');
      return mapped;
    }
    case 'date': {
      const s = String(raw).trim().slice(0, 10);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        throw new CollectorSkip('DATAHUB_INVALID_DATE', 'YYYY-MM-DD 형식 날짜가 아닙니다.');
      }
      return s;
    }
    case 'list': {
      let arr: string[];
      if (Array.isArray(raw)) {
        arr = raw.map((x) => String(x).trim()).filter(Boolean);
      } else if (typeof raw === 'string') {
        const trimmed = raw.trim();
        if (trimmed.startsWith('[')) {
          try {
            const parsed = JSON.parse(trimmed);
            if (!Array.isArray(parsed)) throw new Error('not array');
            arr = parsed.map((x) => String(x).trim()).filter(Boolean);
          } catch {
            throw new CollectorSkip('DATAHUB_INVALID_LIST', 'JSON 배열 파싱 실패');
          }
        } else {
          arr = trimmed
            .split(',')
            .map((x) => x.trim())
            .filter(Boolean);
        }
      } else {
        throw new CollectorSkip('DATAHUB_INVALID_LIST', '리스트 변환 불가');
      }
      if (arr.length > 50) {
        throw new CollectorSkip('DATAHUB_LIST_TOO_LARGE', '과도한 리스트 길이 차단');
      }
      return Array.from(new Set(arr.map((v) => applyValueMap(v, item.valueMap)))).sort();
    }
  }
}

export function parseQueryPackYaml(yamlText: string): DataHubQueryPack {
  const doc = yaml.load(yamlText) as Partial<DataHubQueryPack> | null;
  if (!doc || typeof doc !== 'object') {
    throw new Error('YAML 쿼리 팩 최상위 객체가 유효하지 않습니다.');
  }
  const driver = doc.driver;
  if (driver !== 'snowflake' && driver !== 'splunk' && driver !== 'http_json') {
    throw new Error(`지원하지 않는 DataHub 드라이버입니다: ${String(driver)} (snowflake | splunk | http_json)`);
  }
  if (!Array.isArray(doc.queries) || doc.queries.length === 0) {
    throw new Error('쿼리 팩에 최소 1개 이상의 queries 항목이 필요합니다.');
  }
  return {
    packName: String(doc.packName ?? `${driver}-pack`),
    driver,
    defaultMaxAgeHours: typeof doc.defaultMaxAgeHours === 'number' ? doc.defaultMaxAgeHours : 48,
    vars: doc.vars ?? {},
    queries: doc.queries,
  };
}

export function loadQueryPackFile(filePath: string): DataHubQueryPack {
  return parseQueryPackYaml(fs.readFileSync(filePath, 'utf-8'));
}

export interface QueryPackValidationSummary {
  packName: string;
  driver: DataHubDriverType;
  queryCount: number;
  factKeys: string[];
}

/**
 * 외부 DataHub에 연결하지 않고 YAML 문법, 변수 치환, Read-Only 가드만 사전 검증한다.
 */
export function validateQueryPack(
  pack: DataHubQueryPack,
  overrideVars?: Record<string, string>,
): QueryPackValidationSummary {
  const mergedVars: Record<string, string> = {};
  for (const [k, v] of Object.entries(pack.vars ?? {})) {
    mergedVars[k] = String(v);
  }
  for (const [k, v] of Object.entries(overrideVars ?? {})) {
    if (v !== undefined && v !== '') mergedVars[k] = v;
  }

  const factKeys: string[] = [];
  for (const item of pack.queries) {
    if (!item.factKey || typeof item.factKey !== 'string') {
      throw new Error('각 쿼리 항목에는 factKey가 필요합니다.');
    }
    const rendered = interpolateQuery(item.query, mergedVars);
    assertReadOnlyQuery(pack.driver, rendered);
    if (item.targetResource) {
      interpolateQuery(item.targetResource, mergedVars);
    }
    if (item.perTarget) {
      if (!item.targetColumn) throw new Error(`perTarget 쿼리(${item.factKey})에는 targetColumn이 필요합니다.`);
      if (item.maxTargets !== undefined && (!Number.isInteger(item.maxTargets) || item.maxTargets < 1 || item.maxTargets > MAX_TARGETS_LIMIT)) {
        throw new Error(`maxTargets는 1~${MAX_TARGETS_LIMIT} 사이 정수여야 합니다(${item.factKey}).`);
      }
    }
    factKeys.push(item.factKey);
  }

  return {
    packName: pack.packName,
    driver: pack.driver,
    queryCount: pack.queries.length,
    factKeys,
  };
}

function getCaseInsensitive(row: Record<string, unknown>, col: string): unknown {
  if (col in row) return row[col];
  const lower = col.toLowerCase();
  for (const [k, v] of Object.entries(row)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}


/**
 * perTarget 모드: 행 1개 = 대상 1개. 일부 행이 잘못돼도(오래됨·값 오류·이름 없음·중복) 나머지는 보고하고
 * 건너뛴 개수를 경고 코드로 알린다. 보고된 대상이 하나도 없으면 첫 사유로 CollectorSkip.
 */
function perTargetResult(
  item: DataHubQueryItem,
  pack: DataHubQueryPack,
  driver: DataHubDriver,
  execRes: DataHubQueryExecutionResult,
  renderedQuery: string,
  collectorName: string,
  maxTargets: number,
  now: Date,
  vars: Record<string, string>,
): { observations: AgentObservationInput[]; warningCode?: string } {
  const rows = Array.isArray(execRes.rows) ? execRes.rows : [];
  if (rows.length === 0) throw new CollectorSkip('DATAHUB_NO_ROWS', '쿼리 결과가 0행입니다.');
  const valueCol = item.valueColumn ?? 'val';
  const obsCol = item.observedAtColumn ?? 'observed_at';
  const targetCol = item.targetColumn ?? 'target';
  const maxAgeHours = item.maxAgeHours ?? pack.defaultMaxAgeHours ?? 48;
  const querySha256 = crypto.createHash('sha256').update(renderedQuery, 'utf-8').digest('hex');

  let truncated = Boolean(execRes.truncated);
  let usable = rows;
  if (rows.length > maxTargets) {
    truncated = true;
    usable = rows.slice(0, maxTargets);
  }

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const observations: AgentObservationInput[] = [];
  const skipped = new Map<string, number>();
  const firstReason: { code?: string } = {};
  const skip = (code: string) => {
    skipped.set(code, (skipped.get(code) ?? 0) + 1);
    firstReason.code ??= code;
  };

  // 중복 대상은 어느 값이 맞는지 알 수 없으므로 해당 대상 전체를 보고하지 않는다.
  for (const row of usable) {
    const t = getCaseInsensitive(row, targetCol);
    const name = typeof t === 'string' ? t.trim() : typeof t === 'number' ? String(t) : '';
    if (!name) continue;
    if (seen.has(name)) duplicates.add(name);
    seen.add(name);
  }

  for (const row of usable) {
    const rawTarget = getCaseInsensitive(row, targetCol);
    const target = typeof rawTarget === 'string' ? rawTarget.trim() : typeof rawTarget === 'number' ? String(rawTarget) : '';
    if (!target || target.length > MAX_TARGET_LEN) {
      skip('DATAHUB_BAD_TARGET');
      continue;
    }
    if (duplicates.has(target)) {
      skip('DATAHUB_DUPLICATE_TARGET');
      continue;
    }
    let observedAtIso: string | undefined;
    const rawObs = getCaseInsensitive(row, obsCol);
    if (rawObs !== undefined && rawObs !== null && String(rawObs).trim() !== '') {
      const ms = Date.parse(String(rawObs));
      if (!Number.isNaN(ms)) {
        observedAtIso = new Date(ms).toISOString();
        if ((now.getTime() - ms) / 3_600_000 > maxAgeHours) {
          skip('UPSTREAM_STALE');
          continue;
        }
      }
    }
    try {
      const value = coerceTypedValue(getCaseInsensitive(row, valueCol), item);
      observations.push({
        factKey: item.factKey,
        collectorName,
        targetResource: target,
        value,
        valueKind: item.valueKind,
        rawSnapshotForHash: {
          driver: driver.type,
          packName: pack.packName,
          queryId: execRes.queryId ?? null,
          querySha256,
          observedAt: observedAtIso ?? null,
          target,
          value,
        },
      });
    } catch (err) {
      skip(err instanceof CollectorSkip ? err.code : 'DATAHUB_INVALID_VALUE');
    }
  }
  void vars;

  if (observations.length === 0) {
    throw new CollectorSkip(firstReason.code ?? 'DATAHUB_NO_TARGETS', `보고 가능한 대상이 없습니다(행 ${rows.length}개).`);
  }
  const skippedTotal = Array.from(skipped.values()).reduce((a, b) => a + b, 0);
  const parts: string[] = [];
  if (truncated) parts.push('TRUNCATED');
  if (skippedTotal > 0) parts.push(`SKIPPED:${skippedTotal}:${firstReason.code}`);
  return parts.length > 0 ? { observations, warningCode: parts.join(',') } : { observations };
}

/**
 * 선언형 YAML 쿼리 팩의 각 쿼리를 독립 Collector로 변환한다.
 * - 단일 행(집계)만 허용(다중 행 원문 덤프 차단)
 * - observed_at 기반 업스트림 지연 감지 (maxAgeHours 초과 시 CollectorSkip -> UNKNOWN)
 * - 쿼리문 해시 + queryId + 집계 결과 스냅샷을 rawSnapshotForHash에 포함
 */
export function createDataHubCollectors(
  pack: DataHubQueryPack,
  driver: DataHubDriver,
  opts?: {
    overrideVars?: Record<string, string>;
    now?: () => Date;
  },
): Collector[] {
  const mergedVars: Record<string, string> = {};
  for (const [k, v] of Object.entries(pack.vars ?? {})) {
    mergedVars[k] = String(v);
  }
  for (const [k, v] of Object.entries(opts?.overrideVars ?? {})) {
    if (v !== undefined && v !== '') mergedVars[k] = v;
  }
  const nowFn = opts?.now ?? (() => new Date());

  return pack.queries.map((item, idx) => {
    const collectorName = item.id || `${pack.driver}_${item.factKey.replace(/\./g, '_')}_${idx + 1}`;
    return {
      name: collectorName,
      run: async (): Promise<CollectorOutput> => {
        const renderedQuery = interpolateQuery(item.query, mergedVars);
        assertReadOnlyQuery(driver.type, renderedQuery);

        const maxTargets = Math.min(item.maxTargets ?? DEFAULT_MAX_TARGETS, MAX_TARGETS_LIMIT);
        const execRes = await driver.execute(renderedQuery, {
          factKey: item.factKey,
          vars: mergedVars,
          maxRows: item.perTarget ? maxTargets + 1 : undefined,
        });

        if (item.perTarget) {
          return perTargetResult(item, pack, driver, execRes, renderedQuery, collectorName, maxTargets, nowFn(), mergedVars);
        }

        if (!Array.isArray(execRes.rows) || execRes.rows.length === 0) {
          throw new CollectorSkip('DATAHUB_NO_ROWS', '쿼리 결과가 0행입니다.');
        }
        if (execRes.rows.length > 1) {
          throw new CollectorSkip(
            'DATAHUB_MULTI_ROW_BLOCKED',
            `집계 결과 1행만 허용됩니다(수신=${execRes.rows.length}행 — 원문 덤프 차단).`,
          );
        }

        const row = execRes.rows[0];
        const valueCol = item.valueColumn ?? 'val';
        const obsCol = item.observedAtColumn ?? 'observed_at';
        const targetCol = item.targetColumn ?? 'target';

        // 업스트림 데이터 신선도 검증
        const rawObsAt = getCaseInsensitive(row, obsCol);
        let observedAtIso: string | undefined;
        if (rawObsAt !== undefined && rawObsAt !== null && String(rawObsAt).trim() !== '') {
          const parsedMs = Date.parse(String(rawObsAt));
          if (!Number.isNaN(parsedMs)) {
            observedAtIso = new Date(parsedMs).toISOString();
            const maxAgeHours = item.maxAgeHours ?? pack.defaultMaxAgeHours ?? 48;
            const ageHours = (nowFn().getTime() - parsedMs) / (1000 * 60 * 60);
            if (ageHours > maxAgeHours) {
              throw new CollectorSkip(
                'UPSTREAM_STALE',
                `업스트림 데이터 지연 (${Math.round(ageHours)}h > ${maxAgeHours}h)`,
              );
            }
          }
        }

        const coerced = coerceTypedValue(getCaseInsensitive(row, valueCol), item);
        const rowTarget = getCaseInsensitive(row, targetCol);
        const renderedTarget = item.targetResource ? interpolateQuery(item.targetResource, mergedVars) : undefined;
        const targetResource =
          (typeof rowTarget === 'string' && rowTarget.trim()) ||
          renderedTarget ||
          `${driver.type}://${pack.packName}/${item.factKey}`;

        const querySha256 = crypto.createHash('sha256').update(renderedQuery, 'utf-8').digest('hex');

        return [
          {
            factKey: item.factKey,
            collectorName,
            targetResource,
            value: coerced,
            valueKind: item.valueKind,
            rawSnapshotForHash: {
              driver: driver.type,
              packName: pack.packName,
              queryId: execRes.queryId ?? null,
              querySha256,
              observedAt: observedAtIso ?? null,
              value: coerced,
            },
          },
        ];
      },
    };
  });
}

// =============================================================================
// Built-in Drivers: Snowflake SQL REST API, Splunk REST API, Generic HTTP JSON
// =============================================================================

export function createSnowflakeDriver(opts?: {
  accountUrl?: string;
  authToken?: string;
  warehouse?: string;
  database?: string;
  schema?: string;
  role?: string;
  fetchImpl?: typeof fetch;
}): DataHubDriver {
  return {
    type: 'snowflake',
    execute: async (query) => {
      const accountUrl = (opts?.accountUrl ?? process.env.SNOWFLAKE_ACCOUNT_URL ?? '').trim().replace(/\/+$/, '');
      const token = (opts?.authToken ?? process.env.SNOWFLAKE_AUTH_TOKEN ?? '').trim();
      if (!accountUrl || !token) {
        throw new CollectorSkip('SNOWFLAKE_NOT_CONFIGURED', 'SNOWFLAKE_ACCOUNT_URL/AUTH_TOKEN 미설정');
      }

      const doFetch = opts?.fetchImpl ?? fetch;
      const body: Record<string, unknown> = {
        statement: query,
        timeout: 30,
      };
      const warehouse = opts?.warehouse ?? process.env.SNOWFLAKE_WAREHOUSE?.trim();
      const database = opts?.database ?? process.env.SNOWFLAKE_DATABASE?.trim();
      const schema = opts?.schema ?? process.env.SNOWFLAKE_SCHEMA?.trim();
      const role = opts?.role ?? process.env.SNOWFLAKE_ROLE?.trim();
      if (warehouse) body.warehouse = warehouse;
      if (database) body.database = database;
      if (schema) body.schema = schema;
      if (role) body.role = role;

      const res = await doFetch(`${accountUrl}/api/v2/statements`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'X-Snowflake-Authorization-Token-Type': 'KEYPAIR_JWT',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(35_000),
      });

      if (!res.ok) {
        throw new Error(`Snowflake SQL API 오류: HTTP ${res.status}`);
      }
      const payload = (await res.json()) as {
        statementHandle?: string;
        resultSetMetaData?: { rowType?: Array<{ name: string }>; numRows?: number; partitionInfo?: unknown[] };
        data?: Array<Array<unknown>>;
      };

      const cols = (payload.resultSetMetaData?.rowType ?? []).map((c) => c.name);
      const rows = (payload.data ?? []).map((cells) => {
        const obj: Record<string, unknown> = {};
        cols.forEach((col, i) => {
          obj[col] = cells[i];
        });
        return obj;
      });

      const meta2 = payload.resultSetMetaData;
      // 큰 결과는 분할(partition)되어 첫 조각만 오므로, 전체 행 수보다 적으면 잘렸다고 표시한다.
      const truncated = (meta2?.partitionInfo?.length ?? 1) > 1 || (meta2?.numRows !== undefined && meta2.numRows > rows.length);
      return { rows, queryId: payload.statementHandle, truncated };
    },
  };
}

export function createSplunkDriver(opts?: {
  baseUrl?: string;
  authToken?: string;
  fetchImpl?: typeof fetch;
}): DataHubDriver {
  return {
    type: 'splunk',
    execute: async (query, meta) => {
      const baseUrl = (opts?.baseUrl ?? process.env.SPLUNK_BASE_URL ?? '').trim().replace(/\/+$/, '');
      const token = (opts?.authToken ?? process.env.SPLUNK_AUTH_TOKEN ?? '').trim();
      if (!baseUrl || !token) {
        throw new CollectorSkip('SPLUNK_NOT_CONFIGURED', 'SPLUNK_BASE_URL/AUTH_TOKEN 미설정');
      }

      const doFetch = opts?.fetchImpl ?? fetch;
      const searchStr = /^\s*search\b|\s*\|/i.test(query) ? query : `search ${query}`;
      const form = new URLSearchParams({
        search: searchStr,
        exec_mode: 'oneshot',
        output_mode: 'json',
        // 기본은 단일 집계 행 보호용으로 5행. perTarget은 호출자가 maxRows를 지정한다.
        count: String(meta?.maxRows ?? 5),
      });

      const res = await doFetch(`${baseUrl}/services/search/jobs`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: form.toString(),
        signal: AbortSignal.timeout(35_000),
      });

      if (!res.ok) {
        throw new Error(`Splunk REST API 오류: HTTP ${res.status}`);
      }
      const payload = (await res.json()) as {
        sid?: string;
        results?: Array<Record<string, unknown>>;
      };
      const results = payload.results ?? [];
      return {
        rows: results,
        queryId: payload.sid,
        // 요청한 상한까지 꽉 찼다면 더 있을 수 있다.
        truncated: meta?.maxRows !== undefined && results.length >= meta.maxRows,
      };
    },
  };
}

export function createHttpJsonDriver(opts?: {
  url?: string;
  token?: string;
  fetchImpl?: typeof fetch;
}): DataHubDriver {
  return {
    type: 'http_json',
    execute: async (query, meta) => {
      const url = (opts?.url ?? process.env.DATAHUB_HTTP_URL ?? '').trim();
      const token = (opts?.token ?? process.env.DATAHUB_HTTP_TOKEN ?? '').trim();
      if (!url) {
        throw new CollectorSkip('HTTP_DATAHUB_NOT_CONFIGURED', 'DATAHUB_HTTP_URL 미설정');
      }
      const doFetch = opts?.fetchImpl ?? fetch;
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (token) headers.Authorization = `Bearer ${token}`;

      const res = await doFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, factKey: meta.factKey, vars: meta.vars }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        throw new Error(`HTTP DataHub API 오류: HTTP ${res.status}`);
      }
      const payload = (await res.json()) as {
        queryId?: string;
        rows?: Array<Record<string, unknown>>;
        row?: Record<string, unknown>;
      };
      const rows = payload.rows ?? (payload.row ? [payload.row] : []);
      return { rows, queryId: payload.queryId };
    },
  };
}

export function createDriverForPack(pack: DataHubQueryPack): DataHubDriver {
  switch (pack.driver) {
    case 'snowflake':
      return createSnowflakeDriver();
    case 'splunk':
      return createSplunkDriver();
    case 'http_json':
      return createHttpJsonDriver();
  }
}
