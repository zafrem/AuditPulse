export interface AgentObservationInput {
  factKey: string;
  collectorName: string;
  targetResource: string;
  value: boolean | number | string | string[];
  valueKind: 'bool' | 'int' | 'double' | 'enum' | 'list' | 'date';
  /** 증적 해시 산출용 원본 설정 스냅샷 (개인정보 원문·비밀값 금지, 설정 메타데이터만) */
  rawSnapshotForHash: unknown;
}

/**
 * 수집기가 "값을 판단할 수 없음"을 알릴 때 던진다.
 * 값을 추측해 보고하는 대신 해당 팩트를 보고하지 않아 서버에서 UNKNOWN으로 처리되게 한다.
 */
export class CollectorSkip extends Error {
  constructor(
    public readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

/**
 * 수집 결과. 일부 대상만 실패한 경우(예: 계정 30개 중 2개 접근 거부) 성공분은 보고하면서
 * `warningCode`로 Heartbeat 상태를 WARNING으로 올릴 수 있다.
 */
export type CollectorOutput =
  | AgentObservationInput[]
  | { observations: AgentObservationInput[]; warningCode?: string };

export interface Collector {
  /** proto CollectorHealth.collector_name (capabilities와 동일 값) */
  name: string;
  run: () => Promise<CollectorOutput> | CollectorOutput;
}

export type CollectorState = 'COLLECTOR_STATE_OK' | 'COLLECTOR_STATE_WARNING' | 'COLLECTOR_STATE_ERROR';

export interface CollectorHealthReport {
  collectorName: string;
  state: CollectorState;
  lastCollectedAt: string;
  /** 짧은 기계 판독 코드 (원시 로그·민감 정보 금지) */
  errorCode: string;
}

export interface CollectResult {
  observations: AgentObservationInput[];
  health: CollectorHealthReport[];
}

function errorCodeOf(err: unknown): string {
  if (err instanceof CollectorSkip) return err.code;
  const e = err as { name?: string; Code?: string; code?: string };
  const raw = e?.Code ?? e?.code ?? e?.name ?? 'COLLECTOR_ERROR';
  return String(raw)
    .replace(/[^A-Za-z0-9_.-]/g, '_')
    .slice(0, 64);
}

/**
 * 수집기를 개별적으로 실행해 하나가 실패해도 나머지는 보고한다.
 * 실패·판단불가 수집기의 팩트는 보고하지 않으며(추측 금지), 상태는 Heartbeat로 전달된다.
 */
export async function runCollectors(collectors: Collector[], now = new Date()): Promise<CollectResult> {
  const observations: AgentObservationInput[] = [];
  const health: CollectorHealthReport[] = [];

  for (const c of collectors) {
    try {
      const out = await c.run();
      const list = Array.isArray(out) ? out : out.observations;
      const warningCode = Array.isArray(out) ? '' : (out.warningCode ?? '');
      observations.push(...list);
      health.push({
        collectorName: c.name,
        state: warningCode ? 'COLLECTOR_STATE_WARNING' : 'COLLECTOR_STATE_OK',
        lastCollectedAt: now.toISOString(),
        errorCode: warningCode.replace(/[^A-Za-z0-9_.:/-]/g, '_').slice(0, 64),
      });
    } catch (err) {
      health.push({
        collectorName: c.name,
        // 판단 불가(Skip)는 경고, 그 외 예외는 오류
        state: err instanceof CollectorSkip ? 'COLLECTOR_STATE_WARNING' : 'COLLECTOR_STATE_ERROR',
        lastCollectedAt: now.toISOString(),
        errorCode: errorCodeOf(err),
      });
    }
  }
  return { observations, health };
}

/** 값을 스키마가 허용하는 범위로 보정한다 (서버 스키마 min/max와 동일해야 함). */
export function clampInt(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** 데모 모드: 고정 시연 데이터를 보고한다 (--demo 또는 AGENT_DEMO=true). 기본은 실제 환경 수집. */
export function isDemoMode(): boolean {
  return process.argv.includes('--demo') || process.env.AGENT_DEMO === 'true';
}
