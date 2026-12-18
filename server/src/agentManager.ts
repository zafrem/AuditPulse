import crypto from 'node:crypto';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import fs from 'node:fs';
import { PROTO_PATH } from './paths.js';
import { isProduction, safeEqual } from './auth.js';
import { FACT_SCHEMA, validateFactValue } from './engine/schema.js';
import { aggregateAgentFacts } from './engine/aggregator.js';
import { isOverrideActive, mergeFacts } from './engine/merge.js';
import type { AuditPulseStore } from './db.js';
import type { ContinuousMonitor } from './scheduler.js';
import type { NotificationDispatcher } from './engine/notifications.js';
import { ObservationScopeResolver, type ObservationScopeResult } from './engine/observationScope.js';
import { listFrameworkPacks } from './engine/frameworks.js';
import { hashToken, looksLikeGroupToken } from './engine/enrollmentTokens.js';
import {
  buildFactGroupDetail,
  buildGroupOverviews,
  createGroupKeyResolver,
  DEFAULT_GROUP_BY,
  DEFAULT_TOP_N,
  groupObservations,
} from './engine/groupAggregation.js';
import type {
  AgentCollectorHealth,
  AgentFactObservationRecord,
  AgentNodeRecord,
  AggregatedFactSummary,
  EvaluationRun,
  QueuedAgentCommand,
} from './types.js';

const DEV_ENROLLMENT_TOKEN = 'auditpulse-dev-token';
export const DEFAULT_ENROLLMENT_TOKEN = process.env.AGENT_ENROLLMENT_TOKEN?.trim() || DEV_ENROLLMENT_TOKEN;
export const DEFAULT_POLICY_VERSION = 'policy-2026.1';
const HEARTBEAT_INTERVAL_SEC = 30;
const COLLECT_INTERVAL_SEC = 120;

interface ProtoFactObservation {
  fact_key: string;
  collector_name: string;
  target_resource: string;
  collected_at: string;
  evidence_sha256: string;
  typed_value?: 'bool_val' | 'int_val' | 'double_val' | 'enum_val' | 'list_val' | 'date_val';
  bool_val?: boolean;
  int_val?: number;
  double_val?: number;
  enum_val?: string;
  list_val?: { values?: string[] };
  date_val?: string;
}

interface ProtoRegisterRequest {
  enrollment_token: string;
  host_identifier: string;
  display_name: string;
  agent_type: string;
  network_zone: string;
  agent_version: string;
  os_name: string;
  os_version: string;
  capabilities: string[];
  labels: Record<string, string>;
}

interface ProtoHeartbeatRequest {
  agent_id: string;
  agent_version: string;
  health_state: string;
  active_policy_version: string;
  timestamp: string;
  collectors: Array<{
    collector_name: string;
    state: string;
    last_collected_at: string;
    error_code: string;
  }>;
  uptime_seconds: number;
}

interface ProtoReportFactsRequest {
  report_id: string;
  agent_id: string;
  policy_version: string;
  reported_at: string;
  command_id: string;
  observations: ProtoFactObservation[];
}

function extractTypedValue(obs: ProtoFactObservation): { ok: true; value: boolean | string | number | string[] } | { ok: false } {
  switch (obs.typed_value) {
    case 'bool_val':
      return { ok: true, value: Boolean(obs.bool_val) };
    case 'int_val':
      return { ok: true, value: Number(obs.int_val) };
    case 'double_val':
      return { ok: true, value: Number(obs.double_val) };
    case 'enum_val':
      return { ok: true, value: String(obs.enum_val ?? '') };
    case 'list_val':
      return { ok: true, value: Array.isArray(obs.list_val?.values) ? obs.list_val.values : [] };
    case 'date_val':
      return { ok: true, value: String(obs.date_val ?? '') };
    default:
      return { ok: false };
  }
}

export class AgentManagerCore {
  private readonly activeStreams = new Map<string, grpc.ServerDuplexStream<unknown, unknown>>();
  private grpcServer: grpc.Server | null = null;
  public boundPort: number | null = null;
  /** 0이면 보고마다 즉시 평가(기본). 양수면 해당 창(ms) 동안 보고를 모아 1회만 집계·평가한다. */
  private readonly evalDebounceMs: number;
  private pendingFactKeys = new Set<string>();
  private pendingAgents = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private lastExclusionSignature = '';

  constructor(
    private readonly store: AuditPulseStore,
    private readonly monitor: ContinuousMonitor,
    private readonly enrollmentToken = DEFAULT_ENROLLMENT_TOKEN,
    private readonly notifier?: NotificationDispatcher,
    options?: { evalDebounceMs?: number },
  ) {
    const envSec = Number(process.env.AGENT_EVAL_DEBOUNCE_SECONDS ?? 0);
    this.evalDebounceMs = Math.max(0, options?.evalDebounceMs ?? (Number.isFinite(envSec) ? envSec * 1000 : 0));
    if (isProduction() && (enrollmentToken === DEV_ENROLLMENT_TOKEN || enrollmentToken.length < 16)) {
      throw new Error('운영 환경에서는 AGENT_ENROLLMENT_TOKEN을 기본값이 아닌 16자 이상의 값으로 설정해야 합니다.');
    }
  }

  public buildPolicy(capabilities: string[]) {
    const allAllowedKeys = FACT_SCHEMA.map((f) => f.key);
    return {
      policy_version: DEFAULT_POLICY_VERSION,
      heartbeat_interval_seconds: HEARTBEAT_INTERVAL_SEC,
      default_collect_interval_seconds: COLLECT_INTERVAL_SEC,
      collectors: (capabilities.length > 0 ? capabilities : ['default']).map((c) => ({
        collector_name: c,
        enabled: true,
        interval_seconds: COLLECT_INTERVAL_SEC,
        allowed_fact_keys: allAllowedKeys,
      })),
    };
  }

  public handleRegisterAgent(req: ProtoRegisterRequest) {
    // 전역 토큰 또는 그룹 등록 토큰(폐기·만료 전). 그룹 토큰은 서버가 정한 라벨을 자동 부여한다.
    const isGlobal = Boolean(req.enrollment_token) && safeEqual(req.enrollment_token, this.enrollmentToken);
    const groupToken =
      !isGlobal && req.enrollment_token && looksLikeGroupToken(req.enrollment_token)
        ? this.store.findActiveEnrollmentToken(hashToken(req.enrollment_token))
        : null;
    if (!isGlobal && !groupToken) {
      throw Object.assign(new Error('유효하지 않은 Enrollment Token입니다.'), {
        code: grpc.status.UNAUTHENTICATED,
      });
    }
    if (!req.host_identifier) {
      throw Object.assign(new Error('host_identifier는 필수입니다.'), {
        code: grpc.status.INVALID_ARGUMENT,
      });
    }

    const now = new Date().toISOString();
    const existing = this.store.getAgentByHost(req.host_identifier);
    const agentId = existing?.agentId ?? `agt-${crypto.randomBytes(4).toString('hex')}`;
    const sessionToken = crypto.randomBytes(24).toString('hex');
    const tokenExpiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const record: AgentNodeRecord = {
      agentId,
      hostIdentifier: req.host_identifier,
      displayName: req.display_name || req.host_identifier,
      agentType: req.agent_type || 'AGENT_TYPE_UNSPECIFIED',
      networkZone: req.network_zone || 'NETWORK_ZONE_UNSPECIFIED',
      agentVersion: req.agent_version || '0.1.0',
      osName: req.os_name || 'unknown',
      osVersion: req.os_version || '',
      capabilities: req.capabilities ?? [],
      // 서버가 토큰으로 정한 라벨이 에이전트가 주장한 값보다 우선한다(그룹을 에이전트가 스스로 고르지 못함).
      labels: { ...(req.labels ?? {}), ...(groupToken?.labels ?? {}) },
      sessionToken,
      tokenExpiresAt,
      healthState: 'AGENT_HEALTH_STATE_ONLINE',
      registeredAt: existing?.registeredAt ?? now,
      lastHeartbeatAt: now,
      lastReportAt: existing?.lastReportAt ?? null,
      uptimeSeconds: existing?.uptimeSeconds ?? 0,
      collectors: existing?.collectors ?? [],
    };

    this.store.upsertAgent(record);
    this.store.addAuditLog(
      `AGENT:${record.displayName}`,
      'AGENT_REGISTERED',
      agentId,
      `host=${record.hostIdentifier}, type=${record.agentType}, zone=${record.networkZone}${groupToken ? `, enrollmentGroup=${groupToken.name}` : ''}`,
    );
    if (groupToken) this.store.touchEnrollmentToken(groupToken.id);

    return {
      agent_id: agentId,
      agent_session_token: sessionToken,
      token_expires_at: tokenExpiresAt,
      initial_policy: this.buildPolicy(record.capabilities),
    };
  }

  public handleHeartbeat(req: ProtoHeartbeatRequest, authToken?: string) {
    const agent = this.authenticateAgent(req.agent_id, authToken);
    const now = new Date().toISOString();

    const collectors: AgentCollectorHealth[] = (req.collectors ?? []).map((c) => ({
      collectorName: c.collector_name,
      state: c.state,
      lastCollectedAt: c.last_collected_at,
      errorCode: c.error_code,
    }));

    const updated: AgentNodeRecord = {
      ...agent,
      agentVersion: req.agent_version || agent.agentVersion,
      healthState: req.health_state || 'AGENT_HEALTH_STATE_ONLINE',
      lastHeartbeatAt: now,
      uptimeSeconds: Number(req.uptime_seconds ?? agent.uptimeSeconds),
      collectors,
    };
    this.store.upsertAgent(updated);

    const pendingCommands = this.store.popPendingCommands(agent.agentId).map((cmd) => ({
      command_id: cmd.commandId,
      type: cmd.type,
      issued_at: cmd.issuedAt,
      target_collectors: cmd.targetCollectors,
    }));

    return {
      server_time: now,
      next_heartbeat_seconds: HEARTBEAT_INTERVAL_SEC,
      latest_policy_version: DEFAULT_POLICY_VERSION,
      commands: pendingCommands,
    };
  }

  public handleGetCollectionPolicy(agentId: string, authToken?: string) {
    const agent = this.authenticateAgent(agentId, authToken);
    return this.buildPolicy(agent.capabilities);
  }

  public handleReportFacts(req: ProtoReportFactsRequest, authToken?: string) {
    const agent = this.authenticateAgent(req.agent_id, authToken);
    const reportId = req.report_id || `rep-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;

    // 멱등성 보장: 이미 처리된 report_id는 중복 적용하지 않음
    if (this.store.hasAgentReport(reportId)) {
      return {
        report_id: reportId,
        accepted_count: 0,
        rejected_count: 0,
        rejections: [],
        evaluation_triggered: false,
        evaluation_run_id: '',
      };
    }

    const now = new Date().toISOString();
    let acceptedCount = 0;
    const rejections: Array<{ fact_key: string; code: string; detail: string }> = [];
    const touchedKeys = new Set<string>();

    for (const obs of req.observations ?? []) {
      const extracted = extractTypedValue(obs);
      if (!extracted.ok) {
        rejections.push({
          fact_key: obs.fact_key,
          code: 'FACT_REJECTION_CODE_TYPE_MISMATCH',
          detail: 'Protobuf oneof typed_value가 비어 있습니다.',
        });
        continue;
      }

      const validation = validateFactValue(obs.fact_key, extracted.value);
      if (!validation.valid) {
        rejections.push({
          fact_key: obs.fact_key,
          code: validation.error.includes('정의되지 않은')
            ? 'FACT_REJECTION_CODE_UNKNOWN_KEY'
            : 'FACT_REJECTION_CODE_TYPE_MISMATCH',
          detail: validation.error,
        });
        continue;
      }

      const record: AgentFactObservationRecord = {
        agentId: agent.agentId,
        displayName: agent.displayName,
        hostIdentifier: agent.hostIdentifier,
        networkZone: agent.networkZone,
        factKey: obs.fact_key,
        collectorName: obs.collector_name || 'agent',
        targetResource: obs.target_resource || agent.hostIdentifier,
        collectedAt: obs.collected_at || now,
        evidenceSha256: obs.evidence_sha256 || '',
        value: validation.normalized as boolean | string | number | string[],
      };

      this.store.upsertAgentFactObservation(record);
      touchedKeys.add(obs.fact_key);
      acceptedCount += 1;
    }

    // 에이전트 상태 갱신
    this.store.upsertAgent({
      ...agent,
      // 에이전트가 보고한 DEGRADED 상태는 유지하고, OFFLINE이었던 경우만 복귀시킨다.
      healthState:
        agent.healthState === 'AGENT_HEALTH_STATE_OFFLINE' ? 'AGENT_HEALTH_STATE_ONLINE' : agent.healthState,
      lastHeartbeatAt: now,
      lastReportAt: now,
    });

    let evaluationRunId = '';
    let evaluationTriggered = false;
    if (acceptedCount > 0) {
      if (this.evalDebounceMs <= 0) {
        // 즉시 모드: 이번 보고로 바뀐 팩트 키만 재집계(Worst-Case)하고 평가 1회 실행
        evaluationRunId = this.applyFactsAndEvaluate(touchedKeys, `AGENT:${agent.displayName}`)?.id ?? '';
        evaluationTriggered = evaluationRunId !== '';
      } else {
        // 디바운스 모드: 변경 키만 쌓아 두고 창이 끝날 때 한 번에 집계·평가한다.
        for (const k of touchedKeys) this.pendingFactKeys.add(k);
        this.pendingAgents.add(agent.displayName);
        this.scheduleFlush();
      }
    }

    this.store.saveAgentReport({
      reportId,
      agentId: agent.agentId,
      displayName: agent.displayName,
      reportedAt: req.reported_at || now,
      acceptedCount,
      rejectedCount: rejections.length,
      evaluationRunId: evaluationRunId || null,
    });

    this.store.addAuditLog(
      `AGENT:${agent.displayName}`,
      'AGENT_FACTS_REPORTED',
      reportId,
      `수용=${acceptedCount}건, 거부=${rejections.length}건, 평가ID=${evaluationRunId || '-'}`,
    );

    return {
      report_id: reportId,
      accepted_count: acceptedCount,
      rejected_count: rejections.length,
      rejections,
      evaluation_triggered: evaluationTriggered,
      evaluation_run_id: evaluationRunId,
    };
  }

  /** 인벤토리·스코프 결정으로 관측 필터 컨텍스트를 만든다. 제외 결정이 없으면 null(필터 생략). */
  private buildScopeContext(): { resolver: ObservationScopeResolver; frameworkIds: string[] } | null {
    const resolver = new ObservationScopeResolver(this.store.listInventory(), this.store.listAssetScopeDecisions());
    if (!resolver.hasExclusions()) return null;
    return { resolver, frameworkIds: listFrameworkPacks().map((p) => p.manifest.id) };
  }

  /**
   * 변경된 팩트 키만 집계해 Posture에 병합하고 평가를 1회 실행한다.
   * 모든 인증에서 OUT_OF_SCOPE인 자산의 관측은 집계에서 제외하며, 한 키의 관측이 전부 제외되면
   * 이전에 에이전트가 채운 값을 스키마 기본값으로 되돌린다(낡은 값이 남아 거짓 충족되는 것을 방지).
   */
  private applyFactsAndEvaluate(factKeys: Iterable<string>, actor: string): EvaluationRun | null {
    const keys = Array.from(new Set(factKeys));
    if (keys.length === 0) return null;
    let observations = this.store.listAgentFactObservationsByKeys(keys);
    const fullyExcluded = new Set<string>();
    const ctx = this.buildScopeContext();
    if (ctx) {
      const part = ctx.resolver.partition(observations, ctx.frameworkIds, 'ALL_FRAMEWORKS');
      observations = part.included;
      const includedKeys = new Set(part.included.map((o) => o.factKey));
      for (const e of part.excluded) if (!includedKeys.has(e.observation.factKey)) fullyExcluded.add(e.observation.factKey);
    }
    const { factUpdates } = aggregateAgentFacts(observations);
    const now = new Date();
    const currentPosture = this.store.getCurrentPosture();
    const facts = mergeFacts(currentPosture.facts, factUpdates, { actor }).facts;
    for (const key of fullyExcluded) {
      const ex = facts[key];
      if (!ex || ex.source !== 'AGENT_GRPC' || isOverrideActive(ex, now)) continue;
      const field = FACT_SCHEMA.find((f) => f.key === key);
      if (!field) continue;
      facts[key] = {
        value: Array.isArray(field.defaultValue) ? [...field.defaultValue] : field.defaultValue,
        source: 'DEFAULT',
        collectedAt: now.toISOString(),
      };
    }
    this.store.savePostureSnapshot({
      ...currentPosture,
      id: `posture-agt-${Date.now()}`,
      updatedAt: now.toISOString(),
      facts,
    });
    return this.monitor.executeEvaluation('POSTURE_UPDATE', actor);
  }

  /** 스코프·인벤토리 변경 후 저장된 모든 관측값을 다시 집계해 반영한다. 관측이 없으면 null. */
  public refreshAggregation(actor: string): EvaluationRun | null {
    const all = this.store.listAllAgentFactObservations();
    if (all.length === 0) return null;
    // 제외 대상 집합이 직전과 같으면(예: 스코프와 무관한 자산 수정) 재평가하지 않는다.
    const ctx = this.buildScopeContext();
    const signature = ctx
      ? ctx.resolver
          .partition(all, ctx.frameworkIds, 'ALL_FRAMEWORKS')
          .excluded.map((e) => `${e.observation.agentId}|${e.observation.factKey}|${e.observation.targetResource}`)
          .sort()
          .join('\n')
      : '';
    if (signature === this.lastExclusionSignature) return null;
    this.lastExclusionSignature = signature;
    return this.applyFactsAndEvaluate(new Set(all.map((o) => o.factKey)), actor);
  }

  /** 저장된 그룹 기준(태그 키). 설정이 없거나 더 이상 유효하지 않으면 기본값(env). */
  public getGroupBy(): string[] {
    try {
      const raw = JSON.parse(this.store.getMeta('group_by', '')) as unknown;
      const known = new Set(this.store.listTagDefinitions(true).map((d) => d.key));
      if (Array.isArray(raw) && raw.length > 0 && raw.every((k) => typeof k === 'string' && known.has(k))) return raw as string[];
    } catch {
      /* 기본값 사용 */
    }
    return [...DEFAULT_GROUP_BY];
  }

  public setGroupBy(groupBy: string[]): void {
    this.store.setMeta('group_by', JSON.stringify(groupBy));
  }

  /**
   * 태그 그룹별 집계 보기. factKey가 없으면 그룹 개요(충족률·최악 대상 Top N),
   * 있으면 그 팩트의 그룹별 값·최악 대상 Top N. 스코프 필터는 getAggregatedFacts와 같은 기준.
   */
  public getGroupView(opts: { groupBy?: string[]; frameworkId?: string; factKey?: string; topN?: number }) {
    const groupBy = opts.groupBy && opts.groupBy.length > 0 ? opts.groupBy : this.getGroupBy();
    const topN = opts.topN ?? DEFAULT_TOP_N;
    const resolver = new ObservationScopeResolver(this.store.listInventory(), this.store.listAssetScopeDecisions());
    const all = this.store.listAllAgentFactObservations();
    let observations = all;
    let excluded = 0;
    let unmapped = 0;
    let indirect = 0;
    const frameworkIds = listFrameworkPacks().map((p) => p.manifest.id);
    const part = resolver.partition(all, frameworkIds, opts.frameworkId ? { frameworkId: opts.frameworkId } : 'ALL_FRAMEWORKS');
    observations = part.included;
    excluded = part.excluded.length;
    unmapped = part.unmapped.length;
    indirect = part.indirect.length;

    const keyOf = createGroupKeyResolver(
      this.store.listInventory(),
      this.store.listTagDefinitions(true),
      this.store.listAssetTags(),
      groupBy,
    );
    const groups = groupObservations(observations, resolver, keyOf);
    const base = {
      generatedAt: new Date().toISOString(),
      groupBy,
      frameworkId: opts.frameworkId ?? null,
      topN,
      scope: { totalObservations: all.length, included: observations.length, excluded, unmapped, indirect },
    };
    if (opts.factKey) {
      return { ...base, factKey: opts.factKey, ...buildFactGroupDetail(groups, opts.factKey, topN) };
    }
    return { ...base, groups: buildGroupOverviews(groups, topN) };
  }

  /** 스코프 필터 적용 현황(제외·미매핑·간접 대상 수와 예시). */
  public getScopeSummary(): {
    filterActive: boolean;
    totalObservations: number;
    excluded: number;
    unmapped: number;
    indirect: number;
    excludedTargets: Array<{ assetId: string; assetName: string; targetResource: string }>;
    unmappedTargets: string[];
  } {
    const all = this.store.listAllAgentFactObservations();
    const resolver = new ObservationScopeResolver(this.store.listInventory(), this.store.listAssetScopeDecisions());
    const frameworkIds = listFrameworkPacks().map((p) => p.manifest.id);
    const part: ObservationScopeResult = resolver.partition(all, frameworkIds, 'ALL_FRAMEWORKS');
    const uniq = <T,>(xs: T[], key: (x: T) => string) => Array.from(new Map(xs.map((x) => [key(x), x])).values());
    return {
      filterActive: resolver.hasExclusions(),
      totalObservations: all.length,
      excluded: part.excluded.length,
      unmapped: part.unmapped.length,
      indirect: part.indirect.length,
      excludedTargets: uniq(part.excluded, (e) => e.assetId + e.observation.targetResource)
        .slice(0, 20)
        .map((e) => ({ assetId: e.assetId, assetName: e.assetName, targetResource: e.observation.targetResource })),
      unmappedTargets: uniq(part.unmapped, (o) => o.targetResource || o.hostIdentifier)
        .slice(0, 20)
        .map((o) => o.targetResource || o.hostIdentifier),
    };
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return; // 첫 보고 시점 기준 고정 창(스로틀): 보고가 계속 와도 지연이 무한정 늘지 않는다.
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      try {
        this.flushPending();
      } catch (err) {
        this.store.addAuditLog('AGENT_MANAGER', 'AGENT_BATCH_EVALUATION_FAILED', '-', String((err as Error)?.message ?? err));
      }
    }, this.evalDebounceMs);
    this.flushTimer.unref?.();
  }

  /** 대기 중인 보고를 즉시 집계·평가한다. 대기분이 없으면 null. */
  public flushPending(): EvaluationRun | null {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const keys = this.pendingFactKeys;
    const agents = Array.from(this.pendingAgents);
    this.pendingFactKeys = new Set();
    this.pendingAgents = new Set();
    if (keys.size === 0) return null;
    const actor = agents.length === 1 ? `AGENT:${agents[0]}` : `AGENT_BATCH:${agents.length}agents`;
    return this.applyFactsAndEvaluate(keys, actor);
  }

  public queueCollectNow(agentId: string, actor = 'Compliance Admin'): QueuedAgentCommand {
    const agent = this.store.getAgentById(agentId);
    if (!agent) {
      throw new Error(`에이전트를 찾을 수 없습니다: ${agentId}`);
    }

    const cmd: QueuedAgentCommand = {
      commandId: `cmd-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
      agentId,
      type: 'COMMAND_TYPE_COLLECT_NOW',
      issuedAt: new Date().toISOString(),
      targetCollectors: [],
      delivered: false,
    };

    const liveStream = this.activeStreams.get(agentId);
    if (liveStream && !liveStream.destroyed) {
      liveStream.write({
        command_id: cmd.commandId,
        type: cmd.type,
        issued_at: cmd.issuedAt,
        target_collectors: [],
      });
      cmd.delivered = true;
    }

    this.store.queueAgentCommand(cmd);
    this.store.addAuditLog(
      actor,
      'AGENT_COMMAND_ISSUED',
      agent.displayName,
      `command=${cmd.type}, immediateStream=${cmd.delivered}`,
    );
    return cmd;
  }

  public markStaleAgentsOffline(now = new Date()): number {
    const thresholdMs = HEARTBEAT_INTERVAL_SEC * 3 * 1000;
    let marked = 0;
    for (const agent of this.store.listAgents()) {
      if (agent.healthState === 'AGENT_HEALTH_STATE_OFFLINE') continue;
      const elapsed = now.getTime() - Date.parse(agent.lastHeartbeatAt);
      if (elapsed > thresholdMs) {
        this.store.upsertAgent({ ...agent, healthState: 'AGENT_HEALTH_STATE_OFFLINE' });
        this.store.addAuditLog(
          'AGENT_MANAGER',
          'AGENT_OFFLINE_DETECTED',
          agent.agentId,
          `${agent.displayName} (${agent.hostIdentifier}) 3주기 연속 Heartbeat 미응답`,
        );
        if (this.notifier) {
          void this.notifier
            .dispatch({
              eventType: 'AGENT_OFFLINE',
              title: `에이전트 오프라인 감지: ${agent.displayName}`,
              summary: `${agent.displayName} (${agent.hostIdentifier}, ${agent.networkZone})가 3주기 연속 Heartbeat에 응답하지 않았습니다.`,
              details: [`에이전트 ID: ${agent.agentId}`, `마지막 Heartbeat: ${agent.lastHeartbeatAt}`],
              dedupKey: `offline:${agent.agentId}`,
            })
            .catch(() => {});
        }
        marked += 1;
      }
    }
    return marked;
  }

  /** frameworkId를 주면 그 인증 기준 스코프로, 생략하면 전사 Posture와 같은 기준(모든 인증에서 제외된 자산만 뺌)으로 집계한다. */
  public getAggregatedFacts(frameworkId?: string, maxListed?: number): AggregatedFactSummary[] {
    let observations = this.store.listAllAgentFactObservations();
    const resolver = new ObservationScopeResolver(this.store.listInventory(), this.store.listAssetScopeDecisions());
    if (resolver.hasExclusions()) {
      const ids = listFrameworkPacks().map((p) => p.manifest.id);
      observations = resolver.partition(observations, ids, frameworkId ? { frameworkId } : 'ALL_FRAMEWORKS').included;
    }
    return aggregateAgentFacts(observations, new Date(), maxListed ? { maxListed } : undefined).summaries;
  }

  private authenticateAgent(agentId: string, authToken?: string): AgentNodeRecord {
    const agent = this.store.getAgentById(agentId);
    if (!agent) {
      throw Object.assign(new Error(`미등록 에이전트입니다: ${agentId}`), {
        code: grpc.status.UNAUTHENTICATED,
      });
    }
    // 토큰은 필수: 누락·불일치·만료 모두 거부한다. (만료 정보가 없는 구형 레코드도 재등록 필요)
    if (!authToken || !safeEqual(authToken, agent.sessionToken)) {
      throw Object.assign(new Error('에이전트 세션 토큰이 없거나 일치하지 않습니다.'), {
        code: grpc.status.UNAUTHENTICATED,
      });
    }
    if (!agent.tokenExpiresAt || Date.parse(agent.tokenExpiresAt) <= Date.now()) {
      throw Object.assign(new Error('에이전트 세션 토큰이 만료되었습니다. 재등록이 필요합니다.'), {
        code: grpc.status.UNAUTHENTICATED,
      });
    }
    return agent;
  }

  private extractBearerToken(metadata: grpc.Metadata): string | undefined {
    const raw = metadata.get('authorization')[0];
    if (!raw) return undefined;
    const str = String(raw);
    return str.startsWith('Bearer ') ? str.slice(7).trim() : str.trim();
  }

  /**
   * GRPC_TLS_CERT / GRPC_TLS_KEY 설정 시 TLS, GRPC_TLS_CA까지 설정하면 클라이언트 인증서를 요구하는 mTLS.
   * 운영 환경에서는 평문 gRPC를 명시적(GRPC_ALLOW_INSECURE=true)으로 허용하지 않는 한 거부한다.
   */
  private buildServerCredentials(): grpc.ServerCredentials {
    const certPath = process.env.GRPC_TLS_CERT?.trim();
    const keyPath = process.env.GRPC_TLS_KEY?.trim();
    const caPath = process.env.GRPC_TLS_CA?.trim();
    if (certPath && keyPath) {
      return grpc.ServerCredentials.createSsl(
        caPath ? fs.readFileSync(caPath) : null,
        [{ cert_chain: fs.readFileSync(certPath), private_key: fs.readFileSync(keyPath) }],
        Boolean(caPath),
      );
    }
    if (isProduction() && process.env.GRPC_ALLOW_INSECURE !== 'true') {
      throw new Error('운영 환경에서는 gRPC TLS(GRPC_TLS_CERT/GRPC_TLS_KEY[/GRPC_TLS_CA])가 필요합니다.');
    }
    return grpc.ServerCredentials.createInsecure();
  }

  public async startGrpcServer(port = Number(process.env.GRPC_PORT ?? 50051)): Promise<number> {
    const packageDef = protoLoader.loadSync(PROTO_PATH, {
      keepCase: true,
      longs: Number,
      enums: String,
      defaults: true,
      oneofs: true,
    });
    const protoObj = grpc.loadPackageDefinition(packageDef) as unknown as {
      auditpulse: { agent: { v1: { AgentManager: grpc.ServiceClientConstructor } } };
    };

    const server = new grpc.Server();
    server.addService(protoObj.auditpulse.agent.v1.AgentManager.service, {
      RegisterAgent: (
        call: grpc.ServerUnaryCall<ProtoRegisterRequest, unknown>,
        callback: grpc.sendUnaryData<unknown>,
      ) => {
        try {
          callback(null, this.handleRegisterAgent(call.request));
        } catch (err) {
          const e = err as Error & { code?: number };
          callback({ code: e.code ?? grpc.status.INTERNAL, message: e.message });
        }
      },
      Heartbeat: (
        call: grpc.ServerUnaryCall<ProtoHeartbeatRequest, unknown>,
        callback: grpc.sendUnaryData<unknown>,
      ) => {
        try {
          const token = this.extractBearerToken(call.metadata);
          callback(null, this.handleHeartbeat(call.request, token));
        } catch (err) {
          const e = err as Error & { code?: number };
          callback({ code: e.code ?? grpc.status.INTERNAL, message: e.message });
        }
      },
      GetCollectionPolicy: (
        call: grpc.ServerUnaryCall<{ agent_id: string }, unknown>,
        callback: grpc.sendUnaryData<unknown>,
      ) => {
        try {
          const token = this.extractBearerToken(call.metadata);
          callback(null, this.handleGetCollectionPolicy(call.request.agent_id, token));
        } catch (err) {
          const e = err as Error & { code?: number };
          callback({ code: e.code ?? grpc.status.INTERNAL, message: e.message });
        }
      },
      ReportFacts: (
        call: grpc.ServerUnaryCall<ProtoReportFactsRequest, unknown>,
        callback: grpc.sendUnaryData<unknown>,
      ) => {
        try {
          const token = this.extractBearerToken(call.metadata);
          callback(null, this.handleReportFacts(call.request, token));
        } catch (err) {
          const e = err as Error & { code?: number };
          callback({ code: e.code ?? grpc.status.INTERNAL, message: e.message });
        }
      },
      ControlStream: (call: grpc.ServerDuplexStream<{ agent_id?: string; heartbeat?: ProtoHeartbeatRequest }, unknown>) => {
        let boundAgentId: string | null = null;
        const token = this.extractBearerToken(call.metadata);

        const rejectStream = (err: unknown) => {
          const e = err as Error & { code?: number };
          if (boundAgentId) this.activeStreams.delete(boundAgentId);
          call.destroy(Object.assign(new Error(e.message), { code: e.code ?? grpc.status.UNAUTHENTICATED }));
        };

        call.on('data', (event) => {
          try {
            if (event.agent_id && !boundAgentId) {
              // 스트림 바인딩 전에 반드시 토큰 인증 (타 에이전트 스트림 가로채기 방지)
              this.authenticateAgent(event.agent_id, token);
              boundAgentId = event.agent_id;
              this.activeStreams.set(event.agent_id, call);
            }
            if (event.heartbeat) {
              const res = this.handleHeartbeat(event.heartbeat, token);
              for (const cmd of res.commands) {
                call.write(cmd);
              }
            }
          } catch (err) {
            rejectStream(err);
          }
        });

        call.on('end', () => {
          if (boundAgentId) this.activeStreams.delete(boundAgentId);
          call.end();
        });
        call.on('error', () => {
          if (boundAgentId) this.activeStreams.delete(boundAgentId);
        });
      },
    });

    const bound = await new Promise<number>((resolve, reject) => {
      server.bindAsync(`0.0.0.0:${port}`, this.buildServerCredentials(), (err, actualPort) => {
        if (err) reject(err);
        else resolve(actualPort);
      });
    });

    this.grpcServer = server;
    this.boundPort = bound;
    return bound;
  }

  public stopGrpcServer(): void {
    try {
      this.flushPending(); // 종료 전 대기 중인 보고 반영
    } catch {
      /* 종료 경로에서는 무시 */
    }
    if (this.grpcServer) {
      this.grpcServer.forceShutdown();
      this.grpcServer = null;
      this.boundPort = null;
    }
  }
}
