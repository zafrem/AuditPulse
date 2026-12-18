import type { AgentFactObservationRecord } from '../types.js';
import type { InventorySystem } from './inventory.js';
import type { AssetScopeDecision, ScopeValue } from './assetTags.js';

/**
 * 관측 대상(targetResource) → 인벤토리 자산 매핑과 인증별 스코프 필터.
 *
 * 안전 원칙(거짓 충족 방지):
 * - 매핑은 `id` · `canonicalKey` · `name`과 **정확히 일치**할 때만 인정한다(부분 일치·접두사 제거 없음).
 * - 매핑되지 않은 대상(UNMAPPED)은 제외하지 않고 집계에 포함한다.
 * - OUT_OF_SCOPE라도 재검토일(reviewBy)이 지났으면 제외 효력이 만료된 것으로 보고 포함한다.
 * - INDIRECT는 포함하되 별도로 표시한다.
 */
export interface ScopeExcludedObservation {
  observation: AgentFactObservationRecord;
  assetId: string;
  assetName: string;
}

export interface ObservationScopeResult {
  included: AgentFactObservationRecord[];
  excluded: ScopeExcludedObservation[];
  /** 자산에 매핑되지 않은 관측(집계에는 포함됨) */
  unmapped: AgentFactObservationRecord[];
  /** INDIRECT 자산의 관측(집계에는 포함됨) */
  indirect: AgentFactObservationRecord[];
}

/** 관측 대상 식별자(P1과 동일 규칙): targetResource가 없으면 호스트 식별자. */
export function observationTarget(obs: Pick<AgentFactObservationRecord, 'targetResource' | 'hostIdentifier'>): string {
  return (obs.targetResource ?? '').trim() || obs.hostIdentifier;
}

export class ObservationScopeResolver {
  private readonly byId = new Map<string, InventorySystem>();
  private readonly byKey = new Map<string, InventorySystem>();
  private readonly byName = new Map<string, InventorySystem>();
  private readonly decisions = new Map<string, AssetScopeDecision>(); // `${assetId}\u0000${frameworkId}`

  constructor(
    systems: InventorySystem[],
    scopes: AssetScopeDecision[],
    private readonly today = new Date().toISOString().slice(0, 10),
  ) {
    for (const s of systems) {
      this.byId.set(s.id, s);
      const key = s.canonicalKey.trim().toLowerCase();
      if (key && !this.byKey.has(key)) this.byKey.set(key, s);
      const name = s.name.trim().toLowerCase();
      if (name && !this.byName.has(name)) this.byName.set(name, s);
    }
    for (const d of scopes) this.decisions.set(`${d.assetId}\u0000${d.frameworkId}`, d);
  }

  /** OUT_OF_SCOPE 결정이 하나라도 있는지 (없으면 필터를 건너뛴다). */
  public hasExclusions(): boolean {
    for (const d of this.decisions.values()) if (d.scope === 'OUT_OF_SCOPE') return true;
    return false;
  }

  public resolveAsset(obs: AgentFactObservationRecord): InventorySystem | null {
    const target = observationTarget(obs);
    if (!target) return null;
    return this.byId.get(target) ?? this.byKey.get(target.toLowerCase()) ?? this.byName.get(target.toLowerCase()) ?? null;
  }

  /** 자산의 인증별 유효 스코프(부모 체인 상속, 결정이 없으면 IN_SCOPE). 재검토일이 지난 제외는 IN_SCOPE로 본다. */
  public scopeOf(assetId: string, frameworkId: string): ScopeValue {
    const seen = new Set<string>();
    let cur: InventorySystem | undefined = this.byId.get(assetId);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      const d = this.decisions.get(`${cur.id}\u0000${frameworkId}`);
      if (d) {
        if (d.scope === 'OUT_OF_SCOPE' && d.reviewBy && d.reviewBy < this.today) return 'IN_SCOPE';
        return d.scope;
      }
      cur = cur.parentId ? this.byId.get(cur.parentId) : undefined;
    }
    return 'IN_SCOPE';
  }

  /**
   * @param frameworkIds 판정 대상 인증 ID 목록
   * @param mode `{ frameworkId }`: 해당 인증에서 제외된 자산만 뺀다.
   *             'ALL_FRAMEWORKS': 모든 인증에서 OUT_OF_SCOPE인 자산만 뺀다(전사 단일 Posture용).
   */
  public partition(
    observations: AgentFactObservationRecord[],
    frameworkIds: string[],
    mode: { frameworkId: string } | 'ALL_FRAMEWORKS',
  ): ObservationScopeResult {
    const out: ObservationScopeResult = { included: [], excluded: [], unmapped: [], indirect: [] };
    const targets = mode === 'ALL_FRAMEWORKS' ? frameworkIds : [mode.frameworkId];
    const cache = new Map<string, ScopeValue>();

    for (const obs of observations) {
      const asset = this.resolveAsset(obs);
      if (!asset) {
        out.unmapped.push(obs);
        out.included.push(obs);
        continue;
      }
      let scope = cache.get(asset.id);
      if (!scope) {
        const scopes = targets.map((fw) => this.scopeOf(asset.id, fw));
        if (scopes.length > 0 && scopes.every((s) => s === 'OUT_OF_SCOPE')) scope = 'OUT_OF_SCOPE';
        else if (scopes.some((s) => s === 'INDIRECT')) scope = 'INDIRECT';
        else scope = 'IN_SCOPE';
        cache.set(asset.id, scope);
      }
      if (scope === 'OUT_OF_SCOPE') {
        out.excluded.push({ observation: obs, assetId: asset.id, assetName: asset.name });
        continue;
      }
      if (scope === 'INDIRECT') out.indirect.push(obs);
      out.included.push(obs);
    }
    return out;
  }
}
