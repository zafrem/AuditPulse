import type { AgentNodeRecord } from '../types.js';

export const HEALTH = {
  OFFLINE: 'AGENT_HEALTH_STATE_OFFLINE',
  DEGRADED: 'AGENT_HEALTH_STATE_DEGRADED',
} as const;

export type HealthFilter = 'online' | 'degraded' | 'offline';
export const LABEL_SUMMARY_KEYS = ['env', 'team', 'service', 'region'] as const;
export const DEFAULT_AGENT_LIMIT = 200;
export const MAX_AGENT_LIMIT = 1000;

export type AgentView = Omit<AgentNodeRecord, 'sessionToken'>;

export interface CountWithOffline {
  value: string;
  count: number;
  offline: number;
}

export interface AgentFleetSummary {
  total: number;
  online: number;
  degraded: number;
  offline: number;
  byType: CountWithOffline[];
  byZone: CountWithOffline[];
  byLabel: Record<string, CountWithOffline[]>;
  /** 응답이 가장 오래 끊긴 오프라인 에이전트(최대 10) */
  offlineTop: Array<{ agentId: string; displayName: string; hostIdentifier: string; lastHeartbeatAt: string }>;
}

export function healthBucket(a: Pick<AgentNodeRecord, 'healthState'>): HealthFilter {
  if (a.healthState === HEALTH.OFFLINE) return 'offline';
  if (a.healthState === HEALTH.DEGRADED) return 'degraded';
  return 'online';
}

function tally(items: AgentNodeRecord[], valueOf: (a: AgentNodeRecord) => string | undefined): CountWithOffline[] {
  const map = new Map<string, CountWithOffline>();
  for (const a of items) {
    const v = valueOf(a);
    if (!v) continue;
    const e = map.get(v) ?? { value: v, count: 0, offline: 0 };
    e.count += 1;
    if (a.healthState === HEALTH.OFFLINE) e.offline += 1;
    map.set(v, e);
  }
  // 오프라인이 많은 값이 먼저, 같으면 개수·이름순
  return Array.from(map.values()).sort((x, y) => y.offline - x.offline || y.count - x.count || x.value.localeCompare(y.value));
}

export function summarizeAgentFleet(agents: AgentNodeRecord[]): AgentFleetSummary {
  const byLabel: Record<string, CountWithOffline[]> = {};
  for (const key of LABEL_SUMMARY_KEYS) {
    const t = tally(agents, (a) => a.labels?.[key]);
    if (t.length > 0) byLabel[key] = t.slice(0, 30);
  }
  const offline = agents.filter((a) => a.healthState === HEALTH.OFFLINE);
  return {
    total: agents.length,
    online: agents.filter((a) => healthBucket(a) === 'online').length,
    degraded: agents.filter((a) => healthBucket(a) === 'degraded').length,
    offline: offline.length,
    byType: tally(agents, (a) => a.agentType),
    byZone: tally(agents, (a) => a.networkZone),
    byLabel,
    offlineTop: [...offline]
      .sort((a, b) => a.lastHeartbeatAt.localeCompare(b.lastHeartbeatAt))
      .slice(0, 10)
      .map((a) => ({ agentId: a.agentId, displayName: a.displayName, hostIdentifier: a.hostIdentifier, lastHeartbeatAt: a.lastHeartbeatAt })),
  };
}

export interface AgentFilter {
  q?: string;
  health?: HealthFilter;
  type?: string;
  zone?: string;
  /** 'env=prod' 형태 */
  label?: string;
}

export function filterAgents(agents: AgentNodeRecord[], f: AgentFilter): AgentNodeRecord[] {
  const q = f.q?.trim().toLowerCase();
  let labelKey = '';
  let labelValue = '';
  if (f.label) {
    const i = f.label.indexOf('=');
    if (i > 0) {
      labelKey = f.label.slice(0, i);
      labelValue = f.label.slice(i + 1);
    }
  }
  return agents.filter((a) => {
    if (f.health && healthBucket(a) !== f.health) return false;
    if (f.type && a.agentType !== f.type) return false;
    if (f.zone && a.networkZone !== f.zone) return false;
    if (labelKey && a.labels?.[labelKey] !== labelValue) return false;
    if (q) {
      const hay = [a.displayName, a.hostIdentifier, ...Object.values(a.labels ?? {})].join(' ').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

/** 이상 우선: 오프라인 → 지연 → 정상, 같은 그룹 안에서는 하트비트가 오래된 순 */
export function sortAgentsAbnormalFirst<T extends Pick<AgentNodeRecord, 'healthState' | 'lastHeartbeatAt' | 'displayName'>>(agents: T[]): T[] {
  const rank = (a: T) => (a.healthState === HEALTH.OFFLINE ? 0 : a.healthState === HEALTH.DEGRADED ? 1 : 2);
  return [...agents].sort(
    (a, b) => rank(a) - rank(b) || a.lastHeartbeatAt.localeCompare(b.lastHeartbeatAt) || a.displayName.localeCompare(b.displayName),
  );
}
