import type {
  AgentFactObservationRecord,
  AggregatedFactSummary,
  AggregationMode,
  FactEntry,
} from '../types.js';
import { FACT_MAX_AGE_MS } from './freshness.js';

// 숫자형 중 "클수록 취약(최대 허용 기준)"인 항목 목록
const MAX_IS_WORST_KEYS = new Set<string>([
  'tech.access_rights_review_interval_days',
  'tech.terminated_account_revoked_within_hours',
  'tech.vulnerability_scan_interval_days',
  'tech.backup_recovery_tested_within_days',
  'tech.unused_credential_max_days',
  'tech.iam_access_key_max_age_days',
]);

// 보안 등급 Enum 순위 (숫자가 낮을수록 취약)
const ENUM_SECURITY_RANK: Record<string, Record<string, number>> = {
  'tech.tls_min_version': {
    NONE: 0,
    TLS_1_0: 1,
    TLS_1_2: 2,
    TLS_1_3: 3,
  },
};

export function resolveAggregationMode(
  factKey: string,
  sampleValue: boolean | string | number | string[],
): AggregationMode {
  if (typeof sampleValue === 'boolean') return 'AND';
  if (typeof sampleValue === 'number') {
    return MAX_IS_WORST_KEYS.has(factKey) ? 'MAX' : 'MIN';
  }
  if (typeof sampleValue === 'string' && ENUM_SECURITY_RANK[factKey]) {
    return 'LOWEST_TIER';
  }
  if (Array.isArray(sampleValue)) return 'INTERSECTION';
  return 'LATEST';
}

/** 오래된 관측값(죽은/오프라인 에이전트의 마지막 보고)을 걸러낸다. */
export function filterFreshObservations(
  observations: AgentFactObservationRecord[],
  now: Date = new Date(),
): AgentFactObservationRecord[] {
  const maxAge = FACT_MAX_AGE_MS.AGENT_GRPC;
  if (maxAge === null) return observations;
  return observations.filter((o) => {
    const t = Date.parse(o.collectedAt);
    return !Number.isNaN(t) && now.getTime() - t <= maxAge;
  });
}

/**
 * 다중 에이전트 수집 팩트의 결정론적 보수적 집계 (Worst-Case / Weakest-Link Aggregation)
 * @param opts.maxListed 지정하면 요약의 weakestAgents/allAgents를 이 개수로 자른다(대규모용). 판정 값에는 영향 없음.
 */
export function aggregateAgentFacts(
  observations: AgentFactObservationRecord[],
  now: Date = new Date(),
  opts?: { maxListed?: number },
): {
  factUpdates: Record<string, FactEntry>;
  summaries: AggregatedFactSummary[];
} {
  observations = filterFreshObservations(observations, now);
  const cap = opts?.maxListed && opts.maxListed > 0 ? opts.maxListed : null;

  const byFact = new Map<string, AgentFactObservationRecord[]>();
  for (const obs of observations) {
    const list = byFact.get(obs.factKey) ?? [];
    list.push(obs);
    byFact.set(obs.factKey, list);
  }

  const factUpdates: Record<string, FactEntry> = {};
  const summaries: AggregatedFactSummary[] = [];

  for (const [factKey, list] of Array.from(byFact.entries()).sort((a, b) => a[0].localeCompare(b[0]))) {
    const mode = resolveAggregationMode(factKey, list[0].value);
    let aggregatedValue: boolean | string | number | string[] = list[0].value;
    let weakest: AgentFactObservationRecord[] = [];

    if (mode === 'AND') {
      const boolResult = list.every((o) => o.value === true);
      aggregatedValue = boolResult;
      weakest = boolResult ? list : list.filter((o) => o.value === false);
    } else if (mode === 'MIN') {
      const minVal = Math.min(...list.map((o) => Number(o.value)));
      aggregatedValue = minVal;
      weakest = list.filter((o) => Number(o.value) === minVal);
    } else if (mode === 'MAX') {
      const maxVal = Math.max(...list.map((o) => Number(o.value)));
      aggregatedValue = maxVal;
      weakest = list.filter((o) => Number(o.value) === maxVal);
    } else if (mode === 'LOWEST_TIER') {
      const rankMap = ENUM_SECURITY_RANK[factKey];
      const minRank = Math.min(...list.map((o) => rankMap[String(o.value)] ?? 0));
      const matched = list.filter((o) => (rankMap[String(o.value)] ?? 0) === minRank);
      aggregatedValue = String(matched[0].value);
      weakest = matched;
    } else if (mode === 'INTERSECTION') {
      const arrays = list.map((o) => (Array.isArray(o.value) ? o.value : []));
      let common = new Set<string>(arrays[0]);
      for (let i = 1; i < arrays.length; i += 1) {
        const nextSet = new Set<string>(arrays[i]);
        common = new Set(Array.from(common).filter((x) => nextSet.has(x)));
      }
      const intersection = Array.from(common).sort();
      aggregatedValue = intersection;
      // 전체 합집합 대비 누락 항목이 있는 에이전트를 weakest로 표기
      const union = new Set<string>(arrays.flat());
      const missing = list.filter((o) => {
        const set = new Set(Array.isArray(o.value) ? o.value : []);
        return Array.from(union).some((u) => !set.has(u));
      });
      weakest = missing.length > 0 ? missing : list;
    } else {
      const sorted = [...list].sort((a, b) => b.collectedAt.localeCompare(a.collectedAt));
      aggregatedValue = sorted[0].value;
      weakest = [sorted[0]];
    }

    const latestTime = [...list].sort((a, b) => b.collectedAt.localeCompare(a.collectedAt))[0].collectedAt;
    factUpdates[factKey] = {
      value: aggregatedValue,
      source: 'AGENT_GRPC',
      collectedAt: latestTime,
    };

    summaries.push({
      factKey,
      aggregationMode: mode,
      aggregatedValue,
      contributingCount: list.length,
      weakestTotal: weakest.length,
      weakestAgents: (cap ? weakest.slice(0, cap) : weakest).map((w) => ({
        agentId: w.agentId,
        displayName: w.displayName,
        hostIdentifier: w.hostIdentifier,
        networkZone: w.networkZone,
        targetResource: w.targetResource,
        value: w.value,
        collectedAt: w.collectedAt,
        evidenceSha256: w.evidenceSha256,
      })),
      allAgents: (cap ? list.slice(0, cap) : list).map((o) => ({
        agentId: o.agentId,
        displayName: o.displayName,
        hostIdentifier: o.hostIdentifier,
        targetResource: o.targetResource,
        value: o.value,
        collectedAt: o.collectedAt,
      })),
    });
  }

  return { factUpdates, summaries };
}
