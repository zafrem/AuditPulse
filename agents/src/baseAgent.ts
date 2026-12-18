import fs from 'node:fs';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as grpc from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import { runCollectors, type AgentObservationInput, type Collector, type CollectorHealthReport } from './collect.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const PROTO_PATH = path.resolve(__dirname, '..', '..', 'proto', 'auditpulse_agent.proto');

export type { AgentObservationInput } from './collect.js';

export interface AgentDefinition {
  hostIdentifier: string;
  displayName: string;
  agentType: string;
  networkZone: string;
  capabilities: string[];
  labels: Record<string, string>;
  /** 항목별로 독립 실행되는 수집기. 실패한 수집기의 팩트는 보고하지 않고 상태만 Heartbeat로 알린다. */
  collectors: Collector[];
}

function toProtoObservation(obs: AgentObservationInput, collectedAt: string) {
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify(obs.rawSnapshotForHash))
    .digest('hex');

  const base: Record<string, unknown> = {
    fact_key: obs.factKey,
    collector_name: obs.collectorName,
    target_resource: obs.targetResource,
    collected_at: collectedAt,
    evidence_sha256: hash,
  };

  switch (obs.valueKind) {
    case 'bool':
      base.bool_val = Boolean(obs.value);
      break;
    case 'int':
      base.int_val = Math.round(Number(obs.value));
      break;
    case 'double':
      base.double_val = Number(obs.value);
      break;
    case 'enum':
      base.enum_val = String(obs.value);
      break;
    case 'list':
      base.list_val = { values: Array.isArray(obs.value) ? obs.value : [] };
      break;
    case 'date':
      base.date_val = String(obs.value);
      break;
  }

  return base;
}

function createGrpcClient(address: string): grpc.Client & Record<string, (...args: unknown[]) => unknown> {
  const packageDef = protoLoader.loadSync(PROTO_PATH, {
    keepCase: true,
    longs: Number,
    enums: String,
    defaults: true,
    oneofs: true,
  });
  const protoObj = grpc.loadPackageDefinition(packageDef) as unknown as {
    auditpulse: {
      agent: {
        v1: {
          AgentManager: new (
            addr: string,
            creds: grpc.ChannelCredentials,
          ) => grpc.Client & Record<string, (...args: unknown[]) => unknown>;
        };
      };
    };
  };
  // AGENT_TLS_CA 설정 시 TLS, AGENT_TLS_CERT/AGENT_TLS_KEY까지 설정하면 mTLS
  const caPath = process.env.AGENT_TLS_CA?.trim();
  const certPath = process.env.AGENT_TLS_CERT?.trim();
  const keyPath = process.env.AGENT_TLS_KEY?.trim();
  const creds = caPath
    ? grpc.credentials.createSsl(
        fs.readFileSync(caPath),
        keyPath ? fs.readFileSync(keyPath) : undefined,
        certPath ? fs.readFileSync(certPath) : undefined,
      )
    : grpc.credentials.createInsecure();
  return new protoObj.auditpulse.agent.v1.AgentManager(address, creds);
}

function unaryCall<T>(
  client: Record<string, (...args: unknown[]) => unknown>,
  method: string,
  req: unknown,
  meta?: grpc.Metadata,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const cb = (err: grpc.ServiceError | null, res: T) => {
      if (err) reject(err);
      else resolve(res);
    };
    if (meta) {
      client[method](req, meta, cb);
    } else {
      client[method](req, cb);
    }
  });
}

/** 기준 주기(초)에 ±percent% 무작위 지터를 더한 대기 시간(ms). percent는 0~50으로 제한한다. */
export function jitteredIntervalMs(
  baseSec: number,
  percent = Number(process.env.AGENT_COLLECT_JITTER_PERCENT ?? 10),
  random: () => number = Math.random,
): number {
  const p = Number.isFinite(percent) ? Math.min(50, Math.max(0, percent)) : 10;
  const factor = 1 + ((random() * 2 - 1) * p) / 100;
  return Math.round(baseSec * 1000 * factor);
}

export async function runCollectorAgent(
  def: AgentDefinition,
  options?: { once?: boolean; address?: string; enrollmentToken?: string },
): Promise<{ agentId: string; acceptedCount: number; rejectedCount: number; evaluationRunId: string }> {
  const address = options?.address ?? process.env.AGENT_MANAGER_ADDR ?? '127.0.0.1:50051';
  const enrollmentToken = options?.enrollmentToken ?? process.env.AGENT_ENROLLMENT_TOKEN ?? 'auditpulse-dev-token';
  const once = options?.once ?? process.argv.includes('--once');

  const client = createGrpcClient(address);

  // 1. RegisterAgent RPC (세션 토큰 만료·거부 시 재등록에도 재사용)
  type RegisterResponse = {
    agent_id: string;
    agent_session_token: string;
    initial_policy: {
      policy_version: string;
      heartbeat_interval_seconds: number;
      default_collect_interval_seconds: number;
    };
  };
  let agentId = '';
  let policyVersion = 'policy-2026.1';
  const authMeta = new grpc.Metadata();
  const register = async (): Promise<RegisterResponse> => {
    const res = await unaryCall<RegisterResponse>(client, 'RegisterAgent', {
      enrollment_token: enrollmentToken,
      host_identifier: def.hostIdentifier,
      display_name: def.displayName,
      agent_type: def.agentType,
      network_zone: def.networkZone,
      agent_version: '0.1.0',
      os_name: os.platform(),
      os_version: os.release(),
      capabilities: def.capabilities,
      labels: def.labels,
    });
    agentId = res.agent_id;
    policyVersion = res.initial_policy?.policy_version || policyVersion;
    authMeta.set('authorization', `Bearer ${res.agent_session_token}`);
    return res;
  };
  const regRes = await register();

  /** 인증 오류(UNAUTHENTICATED: 토큰 만료 등) 시 한 번 재등록 후 재시도 */
  const authed = async <T>(method: string, makeReq: () => unknown): Promise<T> => {
    try {
      return await unaryCall<T>(client, method, makeReq(), authMeta);
    } catch (err) {
      if ((err as grpc.ServiceError).code !== grpc.status.UNAUTHENTICATED) throw err;
      console.log(`[${def.displayName}] 세션 인증 실패 → 재등록 후 재시도`);
      await register();
      return unaryCall<T>(client, method, makeReq(), authMeta);
    }
  };

  console.log(`[${def.displayName}] 등록 완료 → agent_id=${agentId} (manager=${address})`);

  let lastHealth: CollectorHealthReport[] = [];

  const collectAndReport = async (commandId = '') => {
    const now = new Date().toISOString();
    const { observations, health } = await runCollectors(def.collectors);
    lastHealth = health;
    for (const h of health.filter((x) => x.state !== 'COLLECTOR_STATE_OK')) {
      console.warn(`[${def.displayName}] 수집기 ${h.collectorName}: ${h.state} (${h.errorCode})`);
    }

    // 수집된 팩트가 없으면 보고하지 않는다 (판단 불가 항목은 서버에서 UNKNOWN 처리)
    if (observations.length === 0) {
      return {
        report_id: '',
        accepted_count: 0,
        rejected_count: 0,
        evaluation_triggered: false,
        evaluation_run_id: '',
        rejections: [] as Array<{ fact_key: string; detail: string }>,
      };
    }

    const reportId = `rep-${agentId}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
    const reportRes = await authed<{
      report_id: string;
      accepted_count: number;
      rejected_count: number;
      evaluation_triggered: boolean;
      evaluation_run_id: string;
      rejections: Array<{ fact_key: string; detail: string }>;
    }>('ReportFacts', () => ({
      report_id: reportId,
      agent_id: agentId,
      policy_version: policyVersion,
      reported_at: now,
      command_id: commandId,
      observations: observations.map((c: AgentObservationInput) => toProtoObservation(c, now)),
    }));

    console.log(
      `[${def.displayName}] ReportFacts 전송 완료 → 수용=${reportRes.accepted_count}건, 거부=${reportRes.rejected_count}건, 평가ID=${reportRes.evaluation_run_id || '-'}`,
    );
    return reportRes;
  };

  const sendHeartbeat = async () => {
    const now = new Date().toISOString();
    const failing = lastHealth.filter((h) => h.state === 'COLLECTOR_STATE_ERROR').length;
    const hbRes = await authed<{
      commands: Array<{ command_id: string; type: string }>;
    }>('Heartbeat', () => ({
      agent_id: agentId,
      agent_version: '0.1.0',
      // 수집기가 하나라도 오류면 DEGRADED로 알린다
      health_state: failing > 0 ? 'AGENT_HEALTH_STATE_DEGRADED' : 'AGENT_HEALTH_STATE_ONLINE',
      active_policy_version: policyVersion,
      timestamp: now,
      uptime_seconds: Math.floor(os.uptime()),
      collectors: lastHealth.map((h) => ({
        collector_name: h.collectorName,
        state: h.state,
        last_collected_at: h.lastCollectedAt,
        error_code: h.errorCode,
      })),
    }));

    for (const cmd of hbRes.commands ?? []) {
      if (cmd.type === 'COMMAND_TYPE_COLLECT_NOW') {
        console.log(`[${def.displayName}] 원격 즉시 수집 명령 수신 (${cmd.command_id})`);
        await collectAndReport(cmd.command_id);
      }
    }
  };

  const firstReport = await collectAndReport();
  await sendHeartbeat();

  if (once) {
    client.close();
    return {
      agentId,
      acceptedCount: firstReport.accepted_count,
      rejectedCount: firstReport.rejected_count,
      evaluationRunId: firstReport.evaluation_run_id,
    };
  }

  // 지속 감시 모드: ControlStream + 주기적 Heartbeat + 주기적 재수집
  const stream = client.ControlStream(authMeta) as grpc.ClientDuplexStream<unknown, { command_id?: string; type?: string }>;
  stream.write({
    agent_id: agentId,
    timestamp: new Date().toISOString(),
  });
  stream.on('data', async (cmd) => {
    if (cmd.type === 'COMMAND_TYPE_COLLECT_NOW') {
      console.log(`[${def.displayName}] 실시간 ControlStream 즉시 수집 명령 수신 (${cmd.command_id})`);
      await collectAndReport(cmd.command_id ?? '');
    }
  });
  stream.on('error', () => {
    // Heartbeat 폴링이 폴백으로 동작
  });

  const hbSec = Math.max(10, regRes.initial_policy?.heartbeat_interval_seconds || 30);
  const collectSec = Math.max(30, regRes.initial_policy?.default_collect_interval_seconds || 120);

  setInterval(() => {
    sendHeartbeat().catch((err) => console.error(`[${def.displayName}] Heartbeat 오류:`, err.message));
  }, hbSec * 1000);

  // 수천 대가 같은 주기로 동시에 보고하지 않도록 매 주기에 ±지터를 준다(AGENT_COLLECT_JITTER_PERCENT, 기본 10%).
  const scheduleCollect = () => {
    const t = setTimeout(() => {
      collectAndReport()
        .catch((err) => console.error(`[${def.displayName}] 수집 오류:`, err.message))
        .finally(scheduleCollect);
    }, jitteredIntervalMs(collectSec));
    t.unref?.();
    // 프로세스를 살려 두는 것은 Heartbeat 타이머이므로 수집 타이머는 unref해도 된다.
  };
  scheduleCollect();

  console.log(`[${def.displayName}] 상시 수집 모드 대기 중 (Heartbeat ${hbSec}초 / 수집 ${collectSec}초)`);
  return {
    agentId,
    acceptedCount: firstReport.accepted_count,
    rejectedCount: firstReport.rejected_count,
    evaluationRunId: firstReport.evaluation_run_id,
  };
}
