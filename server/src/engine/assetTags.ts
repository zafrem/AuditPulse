import { SYSTEM_TYPES, type InventorySystem, type SystemType } from './inventory.js';

export const TAG_CATEGORIES = ['CORE', 'SECURITY', 'CUSTOM'] as const;
export type TagCategory = (typeof TAG_CATEGORIES)[number];

export const TAG_VALUE_TYPES = ['ENUM', 'MULTI_ENUM', 'STRING', 'NUMBER', 'BOOLEAN', 'DATE'] as const;
export type TagValueType = (typeof TAG_VALUE_TYPES)[number];

export const TAG_AUTHORITIES = ['OBSERVED_OK', 'MANAGED_ONLY'] as const;
export type TagAuthority = (typeof TAG_AUTHORITIES)[number];

export const TAG_SOURCES = ['observed', 'inferred', 'managed'] as const;
export type TagSource = (typeof TAG_SOURCES)[number];

export const SCOPE_VALUES = ['IN_SCOPE', 'OUT_OF_SCOPE', 'INDIRECT'] as const;
export type ScopeValue = (typeof SCOPE_VALUES)[number];

export type TagValue = string | number | boolean | string[];

export interface TagDefinition {
  key: string;
  label: string;
  category: TagCategory;
  valueType: TagValueType;
  allowedValues: string[] | null;
  pattern: string | null;
  required: boolean;
  inheritable: boolean;
  authority: TagAuthority;
  appliesTo: SystemType[] | null;
  externalKeyAliases: string[];
  description: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type TagDefinitionInput = Omit<TagDefinition, 'createdAt' | 'updatedAt'>;

export interface AssetTagRecord {
  assetId: string;
  key: string;
  value: TagValue;
  source: TagSource;
  updatedBy: string;
  updatedAt: string;
}

export interface AssetScopeDecision {
  assetId: string;
  frameworkId: string;
  scope: ScopeValue;
  rationale: string;
  approvedBy: string;
  approvedAt: string | null;
  reviewBy: string | null;
  updatedAt: string;
}

export interface EffectiveTag {
  key: string;
  label: string;
  category: TagCategory;
  valueType: TagValueType;
  value: TagValue;
  source: TagSource;
  inheritedFrom: string | null;
  drift: boolean;
  observedValue?: TagValue;
  unregistered?: boolean;
}

export interface EffectiveScope {
  frameworkId: string;
  scope: ScopeValue;
  rationale: string;
  approvedBy: string;
  approvedAt: string | null;
  reviewBy: string | null;
  inheritedFrom: string | null;
  reviewDue: boolean;
}

export interface EffectiveAssetMetadata {
  assetId: string;
  tags: EffectiveTag[];
  scopes: EffectiveScope[];
  missingRequiredKeys: string[];
  driftKeys: string[];
  reviewDueFrameworks: string[];
  unregisteredObservedKeys: string[];
}

export const DEFAULT_TAG_DEFINITIONS: readonly TagDefinitionInput[] = [
  {
    key: 'env',
    label: '환경',
    category: 'CORE',
    valueType: 'ENUM',
    allowedValues: ['prod', 'staging', 'dev', 'sandbox'],
    pattern: null,
    required: true,
    inheritable: true,
    authority: 'OBSERVED_OK',
    appliesTo: null,
    externalKeyAliases: ['environment', 'Environment', 'ENV', 'stage'],
    description: '운영·스테이징·개발 등 실행 환경 구분',
    enabled: true,
  },
  {
    key: 'owner',
    label: '담당 팀',
    category: 'CORE',
    valueType: 'STRING',
    allowedValues: null,
    pattern: null,
    required: true,
    inheritable: true,
    authority: 'OBSERVED_OK',
    appliesTo: null,
    externalKeyAliases: ['Owner', 'team', 'Team', 'owner-team'],
    description: '자산 관리 책임 조직 (개인명 대신 팀 단위 권장)',
    enabled: true,
  },
  {
    key: 'service',
    label: '서비스/도메인',
    category: 'CORE',
    valueType: 'STRING',
    allowedValues: null,
    pattern: null,
    required: true,
    inheritable: true,
    authority: 'OBSERVED_OK',
    appliesTo: null,
    externalKeyAliases: ['Service', 'domain', 'application', 'app'],
    description: '소속 서비스 또는 비즈니스 도메인',
    enabled: true,
  },
  {
    key: 'data',
    label: '데이터 민감도',
    category: 'SECURITY',
    valueType: 'MULTI_ENUM',
    allowedValues: ['pii', 'card', 'confidential', 'internal', 'public'],
    pattern: null,
    required: false,
    inheritable: false,
    authority: 'MANAGED_ONLY',
    appliesTo: null,
    externalKeyAliases: ['data-classification', 'DataClassification', 'sensitivity'],
    description: '처리·저장하는 데이터 분류 (보안팀 확정값 우선)',
    enabled: true,
  },
  {
    key: 'lifecycle',
    label: '수명주기',
    category: 'CORE',
    valueType: 'ENUM',
    allowedValues: ['active', 'decommissioning', 'decommissioned'],
    pattern: null,
    required: false,
    inheritable: false,
    authority: 'MANAGED_ONLY',
    appliesTo: null,
    externalKeyAliases: ['Lifecycle', 'status'],
    description: '자산 운영 수명주기 (보안팀 확정값 우선)',
    enabled: true,
  },
];

const KEY_REGEX = /^[a-z][a-z0-9_.:-]{0,63}$/;
const DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateString(v: string): boolean {
  if (!DATE_REGEX.test(v)) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().startsWith(v);
}

function valuesEqual(a: TagValue, b: TagValue): boolean {
  if (Array.isArray(a) && Array.isArray(b)) {
    const sa = [...a].map((x) => x.toLowerCase()).sort();
    const sb = [...b].map((x) => x.toLowerCase()).sort();
    return sa.length === sb.length && sa.every((x, i) => x === sb[i]);
  }
  if (Array.isArray(a) || Array.isArray(b)) return false;
  return String(a).trim().toLowerCase() === String(b).trim().toLowerCase();
}

export function validateTagDefinitionInput(
  raw: unknown,
  existing?: TagDefinition,
): { ok: true; value: TagDefinitionInput } | { ok: false; message: string } {
  const b = (raw ?? {}) as Record<string, unknown>;
  const key = existing ? existing.key : typeof b.key === 'string' ? b.key.trim().toLowerCase() : '';
  if (!KEY_REGEX.test(key)) {
    return { ok: false, message: '키(key)는 영문 소문자로 시작하는 1~64자의 소문자·숫자·_·.·:·- 조합이어야 합니다.' };
  }
  if (key.startsWith('scope:')) {
    return { ok: false, message: 'scope: 접두사는 프레임워크 스코프 전용 예약어입니다.' };
  }

  const label = typeof b.label === 'string' ? b.label.trim() : existing?.label ?? '';
  if (!label || label.length > 80) {
    return { ok: false, message: '표시명(label)은 1~80자여야 합니다.' };
  }

  const category: TagCategory = existing ? existing.category : 'CUSTOM';
  const valueType = (b.valueType ?? existing?.valueType ?? 'STRING') as TagValueType;
  if (!TAG_VALUE_TYPES.includes(valueType)) {
    return { ok: false, message: `값 타입은 ${TAG_VALUE_TYPES.join(', ')} 중 하나여야 합니다.` };
  }
  if (existing && existing.category !== 'CUSTOM' && valueType !== existing.valueType) {
    return { ok: false, message: '기본 내장 태그의 값 타입은 변경할 수 없습니다.' };
  }

  let allowedValues: string[] | null = null;
  if (valueType === 'ENUM' || valueType === 'MULTI_ENUM') {
    const rawAllowed = b.allowedValues ?? existing?.allowedValues;
    if (!Array.isArray(rawAllowed)) {
      return { ok: false, message: `${valueType} 타입은 허용값(allowedValues) 배열이 필요합니다.` };
    }
    const cleaned = Array.from(
      new Set(rawAllowed.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)),
    ).slice(0, 100);
    if (cleaned.length === 0) {
      return { ok: false, message: '허용값은 최소 1개 이상이어야 합니다.' };
    }
    allowedValues = cleaned;
  }

  let pattern: string | null = null;
  const rawPattern = b.pattern !== undefined ? b.pattern : existing?.pattern;
  if (valueType === 'STRING' && typeof rawPattern === 'string' && rawPattern.trim()) {
    const p = rawPattern.trim();
    if (p.length > 200) return { ok: false, message: '정규식 패턴은 200자 이내여야 합니다.' };
    try {
      new RegExp(p);
    } catch {
      return { ok: false, message: '유효하지 않은 정규식 패턴입니다.' };
    }
    pattern = p;
  }

  const authority = (b.authority ?? existing?.authority ?? 'OBSERVED_OK') as TagAuthority;
  if (!TAG_AUTHORITIES.includes(authority)) {
    return { ok: false, message: `권한 기준은 ${TAG_AUTHORITIES.join(', ')} 중 하나여야 합니다.` };
  }

  let appliesTo: SystemType[] | null = null;
  const rawApplies = b.appliesTo !== undefined ? b.appliesTo : existing?.appliesTo;
  if (Array.isArray(rawApplies) && rawApplies.length > 0) {
    const invalid = rawApplies.find((t) => !SYSTEM_TYPES.includes(t as SystemType));
    if (invalid) return { ok: false, message: `알 수 없는 적용 대상 유형: ${String(invalid)}` };
    appliesTo = Array.from(new Set(rawApplies as SystemType[]));
  }

  const rawAliases = b.externalKeyAliases !== undefined ? b.externalKeyAliases : existing?.externalKeyAliases ?? [];
  if (!Array.isArray(rawAliases)) {
    return { ok: false, message: 'externalKeyAliases는 문자열 배열이어야 합니다.' };
  }
  const externalKeyAliases = Array.from(
    new Set(rawAliases.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)),
  ).slice(0, 30);

  const description = typeof b.description === 'string' ? b.description.trim() : existing?.description ?? '';
  if (description.length > 300) {
    return { ok: false, message: '설명은 300자 이내여야 합니다.' };
  }

  const required = typeof b.required === 'boolean' ? b.required : existing?.required ?? false;
  const inheritable = typeof b.inheritable === 'boolean' ? b.inheritable : existing?.inheritable ?? false;
  const enabled = typeof b.enabled === 'boolean' ? b.enabled : existing?.enabled ?? true;
  if (existing && existing.category !== 'CUSTOM' && !enabled) {
    return { ok: false, message: '기본 내장 태그는 비활성화할 수 없습니다.' };
  }

  return {
    ok: true,
    value: {
      key,
      label,
      category,
      valueType,
      allowedValues,
      pattern,
      required,
      inheritable,
      authority,
      appliesTo,
      externalKeyAliases,
      description,
      enabled,
    },
  };
}

export function definitionAppliesTo(def: TagDefinition, assetType: SystemType): boolean {
  return !def.appliesTo || def.appliesTo.length === 0 || def.appliesTo.includes(assetType);
}

export function validateTagValue(
  def: TagDefinition,
  rawValue: unknown,
  assetType: SystemType,
): { ok: true; value: TagValue } | { ok: false; message: string } {
  if (!def.enabled) return { ok: false, message: `비활성화된 태그 키입니다: ${def.key}` };
  if (!definitionAppliesTo(def, assetType)) {
    return { ok: false, message: `태그 '${def.key}'는 ${assetType} 유형에 적용할 수 없습니다.` };
  }

  switch (def.valueType) {
    case 'STRING': {
      if (typeof rawValue !== 'string') return { ok: false, message: `'${def.key}' 값은 문자열이어야 합니다.` };
      const v = rawValue.trim();
      if (!v || v.length > 200) return { ok: false, message: `'${def.key}' 값은 1~200자여야 합니다.` };
      if (def.pattern && !new RegExp(def.pattern).test(v)) {
        return { ok: false, message: `'${def.key}' 값이 패턴(${def.pattern})과 일치하지 않습니다.` };
      }
      return { ok: true, value: v };
    }
    case 'NUMBER': {
      const n = typeof rawValue === 'number' ? rawValue : typeof rawValue === 'string' && rawValue.trim() ? Number(rawValue) : Number.NaN;
      if (!Number.isFinite(n)) return { ok: false, message: `'${def.key}' 값은 숫자여야 합니다.` };
      return { ok: true, value: n };
    }
    case 'BOOLEAN': {
      if (typeof rawValue === 'boolean') return { ok: true, value: rawValue };
      if (rawValue === 'true') return { ok: true, value: true };
      if (rawValue === 'false') return { ok: true, value: false };
      return { ok: false, message: `'${def.key}' 값은 true/false여야 합니다.` };
    }
    case 'DATE': {
      if (typeof rawValue !== 'string' || !isValidDateString(rawValue.trim())) {
        return { ok: false, message: `'${def.key}' 값은 YYYY-MM-DD 형식의 날짜여야 합니다.` };
      }
      return { ok: true, value: rawValue.trim() };
    }
    case 'ENUM': {
      if (typeof rawValue !== 'string') return { ok: false, message: `'${def.key}' 값은 문자열이어야 합니다.` };
      const v = rawValue.trim();
      if (!def.allowedValues?.includes(v)) {
        return { ok: false, message: `'${def.key}' 값은 ${def.allowedValues?.join(', ')} 중 하나여야 합니다.` };
      }
      return { ok: true, value: v };
    }
    case 'MULTI_ENUM': {
      if (!Array.isArray(rawValue)) return { ok: false, message: `'${def.key}' 값은 배열이어야 합니다.` };
      const cleaned = Array.from(new Set(rawValue.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean)));
      if (cleaned.length === 0) return { ok: false, message: `'${def.key}' 값은 1개 이상 선택해야 합니다.` };
      const invalid = cleaned.find((x) => !def.allowedValues?.includes(x));
      if (invalid) {
        return { ok: false, message: `'${def.key}'에 허용되지 않은 값: ${invalid}` };
      }
      return { ok: true, value: cleaned };
    }
  }
}

export function validateScopeDecisionInput(raw: unknown):
  | { ok: true; value: { scope: ScopeValue; rationale: string; reviewBy: string | null } }
  | { ok: false; message: string } {
  const b = (raw ?? {}) as Record<string, unknown>;
  const scope = b.scope as ScopeValue;
  if (!SCOPE_VALUES.includes(scope)) {
    return { ok: false, message: `스코프는 ${SCOPE_VALUES.join(', ')} 중 하나여야 합니다.` };
  }
  const rationale = typeof b.rationale === 'string' ? b.rationale.trim() : '';
  if (rationale.length > 500) {
    return { ok: false, message: '사유는 500자 이내여야 합니다.' };
  }
  if (scope === 'OUT_OF_SCOPE' && rationale.length === 0) {
    return { ok: false, message: '범위 제외(OUT_OF_SCOPE) 시 제외 사유를 입력해야 합니다.' };
  }
  let reviewBy: string | null = null;
  if (typeof b.reviewBy === 'string' && b.reviewBy.trim()) {
    const d = b.reviewBy.trim();
    if (!isValidDateString(d)) return { ok: false, message: '재검토일(reviewBy)은 YYYY-MM-DD 형식이어야 합니다.' };
    reviewBy = d;
  }
  return { ok: true, value: { scope, rationale, reviewBy } };
}

/** 외부 태그 키를 tag_definitions의 정규 키로 매핑한다 (일치하지 않으면 소문자 원본 반환). */
export function resolveAliasKey(rawKey: string, definitions: TagDefinition[]): string {
  const needle = rawKey.trim().toLowerCase();
  for (const def of definitions) {
    if (def.key.toLowerCase() === needle) return def.key;
    if (def.externalKeyAliases.some((a) => a.toLowerCase() === needle)) return def.key;
  }
  return needle;
}

/** candidateParentId 설정 시 순환 참조가 발생하는지 검사한다. */
export function detectParentCycle(assetId: string, candidateParentId: string | null, systems: InventorySystem[]): boolean {
  if (!candidateParentId) return false;
  if (assetId === candidateParentId) return true;
  const byId = new Map(systems.map((s) => [s.id, s]));
  const visited = new Set<string>([assetId]);
  let cur: string | null = candidateParentId;
  while (cur) {
    if (visited.has(cur)) return true;
    visited.add(cur);
    cur = byId.get(cur)?.parentId ?? null;
  }
  return false;
}

export function computeEffectiveAssetMetadata(
  assetId: string,
  systems: InventorySystem[],
  definitions: TagDefinition[],
  allTags: AssetTagRecord[],
  allScopes: AssetScopeDecision[],
  now = new Date(),
): EffectiveAssetMetadata {
  const byId = new Map(systems.map((s) => [s.id, s]));
  const asset = byId.get(assetId);
  if (!asset) {
    return {
      assetId,
      tags: [],
      scopes: [],
      missingRequiredKeys: [],
      driftKeys: [],
      reviewDueFrameworks: [],
      unregisteredObservedKeys: [],
    };
  }

  // [self, parent, grandparent, ...] (순환 방지)
  const chain: InventorySystem[] = [];
  const seen = new Set<string>();
  let cur: InventorySystem | undefined = asset;
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    chain.push(cur);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }

  const tagsByAsset = new Map<string, AssetTagRecord[]>();
  for (const t of allTags) {
    if (!seen.has(t.assetId)) continue;
    const arr = tagsByAsset.get(t.assetId) ?? [];
    arr.push(t);
    tagsByAsset.set(t.assetId, arr);
  }

  const findTag = (id: string, key: string, source: TagSource): AssetTagRecord | undefined =>
    tagsByAsset.get(id)?.find((t) => t.key === key && t.source === source);

  const defByKey = new Map(definitions.map((d) => [d.key, d]));
  const effectiveTags: EffectiveTag[] = [];
  const driftKeys: string[] = [];
  const missingRequiredKeys: string[] = [];

  for (const def of definitions) {
    if (!def.enabled || !definitionAppliesTo(def, asset.type)) continue;

    const ownManaged = findTag(asset.id, def.key, 'managed');
    const ownObserved = findTag(asset.id, def.key, 'observed');
    const ownInferred = findTag(asset.id, def.key, 'inferred');

    const pickFromAncestors = (sources: TagSource[]): { rec: AssetTagRecord; fromId: string } | null => {
      if (!def.inheritable) return null;
      for (let i = 1; i < chain.length; i += 1) {
        const anc = chain[i];
        for (const src of sources) {
          const rec = findTag(anc.id, def.key, src);
          if (rec) return { rec, fromId: anc.id };
        }
      }
      return null;
    };

    let chosen: { rec: AssetTagRecord; fromId: string | null } | null = null;
    if (def.authority === 'MANAGED_ONLY') {
      if (ownManaged) chosen = { rec: ownManaged, fromId: null };
      else chosen = pickFromAncestors(['managed']);
      if (!chosen && ownInferred) chosen = { rec: ownInferred, fromId: null };
      if (!chosen && ownObserved) chosen = { rec: ownObserved, fromId: null };
      if (!chosen) chosen = pickFromAncestors(['inferred', 'observed']);
    } else {
      if (ownManaged) chosen = { rec: ownManaged, fromId: null };
      else if (ownObserved) chosen = { rec: ownObserved, fromId: null };
      else chosen = pickFromAncestors(['managed', 'observed', 'inferred']);
      if (!chosen && ownInferred) chosen = { rec: ownInferred, fromId: null };
    }

    if (chosen) {
      const drift =
        def.authority === 'MANAGED_ONLY' &&
        Boolean(ownManaged) &&
        Boolean(ownObserved) &&
        !valuesEqual(ownManaged!.value, ownObserved!.value);
      if (drift) driftKeys.push(def.key);
      effectiveTags.push({
        key: def.key,
        label: def.label,
        category: def.category,
        valueType: def.valueType,
        value: chosen.rec.value,
        source: chosen.rec.source,
        inheritedFrom: chosen.fromId,
        drift,
        observedValue: drift ? ownObserved!.value : undefined,
      });
    } else if (def.required && asset.managementStatus === 'MANAGED') {
      missingRequiredKeys.push(def.key);
    }
  }

  // 사전에 등록되지 않은 observed 태그 보존 (UI에서 커스텀 필드 승격용)
  const unregisteredObservedKeys: string[] = [];
  for (const rec of tagsByAsset.get(asset.id) ?? []) {
    if (rec.source === 'observed' && !defByKey.has(rec.key)) {
      unregisteredObservedKeys.push(rec.key);
      effectiveTags.push({
        key: rec.key,
        label: rec.key,
        category: 'CUSTOM',
        valueType: Array.isArray(rec.value) ? 'MULTI_ENUM' : typeof rec.value === 'number' ? 'NUMBER' : typeof rec.value === 'boolean' ? 'BOOLEAN' : 'STRING',
        value: rec.value,
        source: 'observed',
        inheritedFrom: null,
        drift: false,
        unregistered: true,
      });
    }
  }

  // 프레임워크별 스코프 상속 계산
  const today = now.toISOString().slice(0, 10);
  const scopesByAsset = new Map<string, AssetScopeDecision[]>();
  const frameworkIds = new Set<string>();
  for (const sc of allScopes) {
    if (!seen.has(sc.assetId)) continue;
    frameworkIds.add(sc.frameworkId);
    const arr = scopesByAsset.get(sc.assetId) ?? [];
    arr.push(sc);
    scopesByAsset.set(sc.assetId, arr);
  }

  const effectiveScopes: EffectiveScope[] = [];
  const reviewDueFrameworks: string[] = [];
  for (const fwId of Array.from(frameworkIds).sort()) {
    let found: { sc: AssetScopeDecision; fromId: string | null } | null = null;
    for (let i = 0; i < chain.length; i += 1) {
      const sc = scopesByAsset.get(chain[i].id)?.find((x) => x.frameworkId === fwId);
      if (sc) {
        found = { sc, fromId: i === 0 ? null : chain[i].id };
        break;
      }
    }
    if (!found) continue;
    const reviewDue = Boolean(found.sc.reviewBy && found.sc.reviewBy < today);
    if (reviewDue) reviewDueFrameworks.push(fwId);
    effectiveScopes.push({
      frameworkId: fwId,
      scope: found.sc.scope,
      rationale: found.sc.rationale,
      approvedBy: found.sc.approvedBy,
      approvedAt: found.sc.approvedAt,
      reviewBy: found.sc.reviewBy,
      inheritedFrom: found.fromId,
      reviewDue,
    });
  }

  return {
    assetId,
    tags: effectiveTags,
    scopes: effectiveScopes,
    missingRequiredKeys,
    driftKeys,
    reviewDueFrameworks,
    unregisteredObservedKeys: Array.from(new Set(unregisteredObservedKeys)).sort(),
  };
}

/** `key=value` 또는 `scope:<frameworkId>=in|out|indirect` 형식의 단일 필터를 평가한다. */
export function matchesTagFilter(effective: EffectiveAssetMetadata, rawExpr: string): boolean {
  const expr = rawExpr.trim();
  if (!expr) return true;
  const eq = expr.indexOf('=');
  if (eq <= 0) {
    const k = expr.toLowerCase();
    return effective.tags.some((t) => t.key.toLowerCase() === k);
  }
  const key = expr.slice(0, eq).trim().toLowerCase();
  const val = expr.slice(eq + 1).trim().toLowerCase();
  if (key.startsWith('scope:')) {
    const fwId = key.slice('scope:'.length);
    const sc = effective.scopes.find((s) => s.frameworkId.toLowerCase() === fwId);
    if (!sc) return false;
    const normalized =
      sc.scope === 'IN_SCOPE' ? 'in' : sc.scope === 'OUT_OF_SCOPE' ? 'out' : 'indirect';
    return normalized === val || sc.scope.toLowerCase() === val;
  }
  const tag = effective.tags.find((t) => t.key.toLowerCase() === key);
  if (!tag) return false;
  if (Array.isArray(tag.value)) return tag.value.some((x) => x.toLowerCase() === val);
  return String(tag.value).toLowerCase() === val;
}
