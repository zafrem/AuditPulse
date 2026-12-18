import type { AgentFactObservationRecord, AggregatedFactSummary } from '../types.js';
import type { InventorySystem } from './inventory.js';
import { computeEffectiveAssetMetadata, type AssetTagRecord, type TagDefinition } from './assetTags.js';
import { aggregateAgentFacts, filterFreshObservations } from './aggregator.js';
import { observationTarget, type ObservationScopeResolver } from './observationScope.js';

/** 그룹 키를 만들 수 없는 관측의 라벨 */
export const UNMAPPED_GROUP = '(미매핑)';
export const UNSET_VALUE = '(미지정)';
export const DEFAULT_GROUP_BY = ['env'];
export const MAX_GROUP_BY_KEYS = 3;
export const DEFAULT_TOP_N = 10;
export const MAX_TOP_N = 200;

export interface GroupLabelSet {
  groupKey: string;
  labels: Record<string, string>;
}

/**
 * 자산의 유효 태그(상속 포함)로 그룹 키를 만드는 함수를 만든다.
 * 자산마다 체인(자기+상위)의 태그만 넘겨 계산하므로 자산·태그가 많아도 선형에 가깝다.
 */
export function createGroupKeyResolver(
  systems: InventorySystem[],
  definitions: TagDefinition[],
  allTags: AssetTagRecord[],
  groupBy: string[],
): (asset: InventorySystem | null) => GroupLabelSet {
  const byId = new Map(systems.map((s) => [s.id, s]));
  const tagsByAsset = new Map<string, AssetTagRecord[]>();
  for (const t of allTags) {
    const arr = tagsByAsset.get(t.assetId) ?? [];
    arr.push(t);
    tagsByAsset.set(t.assetId, arr);
  }
  const cache = new Map<string, GroupLabelSet>();

  const unmapped: GroupLabelSet = {
    groupKey: UNMAPPED_GROUP,
    labels: Object.fromEntries(groupBy.map((k) => [k, UNMAPPED_GROUP])),
  };

  return (asset) => {
    if (!asset) return unmapped;
    const hit = cache.get(asset.id);
    if (hit) return hit;

    const chain: InventorySystem[] = [];
    const seen = new Set<string>();
    let cur: InventorySystem | undefined = asset;
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.push(cur);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
    }
    const chainTags = chain.flatMap((c) => tagsByAsset.get(c.id) ?? []);
    const effective = computeEffectiveAssetMetadata(asset.id, chain, definitions, chainTags, []);

    const labels: Record<string, string> = {};
    for (const key of groupBy) {
      const tag = effective.tags.find((t) => t.key === key);
      if (!tag) {
        labels[key] = UNSET_VALUE;
      } else if (Array.isArray(tag.value)) {
        labels[key] = [...tag.value].map(String).sort().join('+') || UNSET_VALUE;
      } else {
        labels[key] = String(tag.value) || UNSET_VALUE;
      }
    }
    const result = { groupKey: groupBy.map((k) => `${k}=${labels[k]}`).join(' | '), labels };
    cache.set(asset.id, result);
    return result;
  };
}

/** 그룹 설정 검증: 등록된(활성) 태그 키만, 중복 없이 최대 3개 */
export function validateGroupBy(raw: unknown, definitions: TagDefinition[]):
  | { ok: true; value: string[] }
  | { ok: false; message: string } {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, message: 'groupBy는 태그 키 1개 이상의 배열이어야 합니다.' };
  const keys = raw.map((k) => (typeof k === 'string' ? k.trim() : ''));
  if (keys.some((k) => !k)) return { ok: false, message: 'groupBy 항목은 비어 있지 않은 문자열이어야 합니다.' };
  if (new Set(keys).size !== keys.length) return { ok: false, message: 'groupBy에 중복된 키가 있습니다.' };
  if (keys.length > MAX_GROUP_BY_KEYS) return { ok: false, message: `groupBy는 최대 ${MAX_GROUP_BY_KEYS}개까지 지정할 수 있습니다.` };
  const known = new Set(definitions.filter((d) => d.enabled).map((d) => d.key));
  const unknown = keys.filter((k) => !known.has(k));
  if (unknown.length > 0) return { ok: false, message: `등록되지 않았거나 비활성인 태그 키입니다: ${unknown.join(', ')}` };
  return { ok: true, value: keys };
}

export interface GroupedObservations {
  groupKey: string;
  labels: Record<string, string>;
  observations: AgentFactObservationRecord[];
}

/** 관측을 그룹별로 나눈다(순서: 그룹 키 오름차순, 관측 순서 유지). */
export function groupObservations(
  observations: AgentFactObservationRecord[],
  resolver: ObservationScopeResolver,
  keyOf: (asset: InventorySystem | null) => GroupLabelSet,
): GroupedObservations[] {
  const map = new Map<string, GroupedObservations>();
  for (const obs of observations) {
    const g = keyOf(resolver.resolveAsset(obs));
    let entry = map.get(g.groupKey);
    if (!entry) {
      entry = { groupKey: g.groupKey, labels: g.labels, observations: [] };
      map.set(g.groupKey, entry);
    }
    entry.observations.push(obs);
  }
  return Array.from(map.values()).sort((a, b) => a.groupKey.localeCompare(b.groupKey));
}

export interface WorstTarget {
  target: string;
  failedFacts: number;
  failedFactKeys: string[];
}

export interface GroupOverview {
  groupKey: string;
  labels: Record<string, string>;
  /** 신선한 관측이 있는 고유 대상 수 */
  targets: number;
  /** 집계에서 빠진 오래된 관측 수(= 최신 값 없음, 사실상 판정불가) */
  staleObservations: number;
  /** 불리언 팩트 관측 기준 충족/미충족 건수 */
  booleanPassed: number;
  booleanFailed: number;
  /** booleanPassed / (booleanPassed + booleanFailed) × 100, 불리언 관측이 없으면 null */
  passRate: number | null;
  /** 미충족 대상이 하나라도 있는 불리언 팩트 수 */
  failingFacts: number;
  worstTargets: WorstTarget[];
  worstTargetsTotal: number;
}

export function buildGroupOverviews(
  groups: GroupedObservations[],
  topN: number,
  now: Date = new Date(),
): GroupOverview[] {
  const overviews = groups.map((g): GroupOverview => {
    const fresh = filterFreshObservations(g.observations, now);
    const targets = new Set<string>();
    const failedByTarget = new Map<string, Set<string>>();
    const failingFactKeys = new Set<string>();
    let passed = 0;
    let failed = 0;
    for (const o of fresh) {
      const target = observationTarget(o);
      targets.add(target);
      if (o.value === true) passed += 1;
      else if (o.value === false) {
        failed += 1;
        failingFactKeys.add(o.factKey);
        const set = failedByTarget.get(target) ?? new Set<string>();
        set.add(o.factKey);
        failedByTarget.set(target, set);
      }
    }
    const ranked = Array.from(failedByTarget.entries())
      .map(([target, keys]) => ({ target, failedFacts: keys.size, failedFactKeys: Array.from(keys).sort().slice(0, 5) }))
      .sort((a, b) => b.failedFacts - a.failedFacts || a.target.localeCompare(b.target));
    return {
      groupKey: g.groupKey,
      labels: g.labels,
      targets: targets.size,
      staleObservations: g.observations.length - fresh.length,
      booleanPassed: passed,
      booleanFailed: failed,
      passRate: passed + failed > 0 ? Math.round((passed / (passed + failed)) * 1000) / 10 : null,
      failingFacts: failingFactKeys.size,
      worstTargets: ranked.slice(0, topN),
      worstTargetsTotal: ranked.length,
    };
  });
  // 나쁜 그룹이 먼저: 충족률 오름차순(관측 없음은 뒤), 같으면 이름순
  return overviews.sort((a, b) => {
    if (a.passRate === null && b.passRate !== null) return 1;
    if (b.passRate === null && a.passRate !== null) return -1;
    return (a.passRate ?? 0) - (b.passRate ?? 0) || a.groupKey.localeCompare(b.groupKey);
  });
}

export interface GroupFactDetail {
  groupKey: string;
  labels: Record<string, string>;
  aggregationMode: AggregatedFactSummary['aggregationMode'] | null;
  aggregatedValue: AggregatedFactSummary['aggregatedValue'] | null;
  /** 최신 값이 있는 대상 수 */
  total: number;
  stale: number;
  /** 불리언 팩트일 때만 */
  passed: number | null;
  failed: number | null;
  weakest: AggregatedFactSummary['weakestAgents'];
  weakestTotal: number;
  /** 전사 집계값과 같은 값을 만든 그룹(= 전사 판정을 결정한 그룹)인지 */
  decidesGlobal: boolean;
}

/** 한 팩트에 대한 그룹별 집계 + 그룹 값만으로 다시 합친 전사 값(결합법칙 검증용) */
export function buildFactGroupDetail(
  groups: GroupedObservations[],
  factKey: string,
  topN: number,
  now: Date = new Date(),
): { global: AggregatedFactSummary | null; groups: GroupFactDetail[] } {
  const all = groups.flatMap((g) => g.observations.filter((o) => o.factKey === factKey));
  const global = aggregateAgentFacts(all, now, { maxListed: topN }).summaries[0] ?? null;

  const details = groups.map((g): GroupFactDetail => {
    const own = g.observations.filter((o) => o.factKey === factKey);
    const fresh = filterFreshObservations(own, now);
    const summary = aggregateAgentFacts(own, now, { maxListed: topN }).summaries[0] ?? null;
    const isBool = fresh.length > 0 && fresh.every((o) => typeof o.value === 'boolean');
    return {
      groupKey: g.groupKey,
      labels: g.labels,
      aggregationMode: summary?.aggregationMode ?? null,
      aggregatedValue: summary?.aggregatedValue ?? null,
      total: fresh.length,
      stale: own.length - fresh.length,
      passed: isBool ? fresh.filter((o) => o.value === true).length : null,
      failed: isBool ? fresh.filter((o) => o.value === false).length : null,
      weakest: summary?.weakestAgents ?? [],
      weakestTotal: summary?.weakestTotal ?? 0,
      decidesGlobal: Boolean(
        summary && global && JSON.stringify(summary.aggregatedValue) === JSON.stringify(global.aggregatedValue),
      ),
    };
  });
  const populated = details.filter((d) => d.total > 0 || d.stale > 0);
  populated.sort((a, b) => Number(b.decidesGlobal) - Number(a.decidesGlobal) || a.groupKey.localeCompare(b.groupKey));
  return { global, groups: populated };
}
