import fs from 'node:fs';
import { AssumeRoleCommand, STSClient } from '@aws-sdk/client-sts';
import { IAMClient } from '@aws-sdk/client-iam';
import { S3ControlClient } from '@aws-sdk/client-s3-control';
import { S3Client } from '@aws-sdk/client-s3';
import { CloudTrailClient } from '@aws-sdk/client-cloudtrail';
import { ElasticLoadBalancingV2Client } from '@aws-sdk/client-elastic-load-balancing-v2';
import { EC2Client } from '@aws-sdk/client-ec2';
import { RDSClient } from '@aws-sdk/client-rds';
import { KMSClient } from '@aws-sdk/client-kms';
import { GuardDutyClient } from '@aws-sdk/client-guardduty';
import type { AgentObservationInput, Collector, CollectorOutput } from '../collect.js';
import { CollectorSkip } from '../collect.js';
import { AWS_COLLECTOR_NAMES, awsCollectors, type AwsClients } from './aws.js';

/**
 * 다계정 AWS 수집: 에이전트 1개가 계정 목록을 순회(AssumeRole)한다.
 *
 * - 각 관측의 targetResource는 `account:<12자리 계정ID>`로 바꿔 보고한다. 서버가 인벤토리 자산의
 *   canonicalKey(`account:123456789012`)와 정확히 일치시켜 그룹·스코프를 적용하기 때문이다.
 *   (원래의 세부 리소스 식별자는 증적 해시 스냅샷(rawSnapshotForHash)에 보존한다.)
 * - 한 계정이 실패해도 나머지 계정은 보고한다. 실패한 계정은 보고하지 않아(추측 금지) 서버에서
 *   오래된 값으로 남다가 신선도 만료 후 UNKNOWN이 된다. 수집기 상태는 WARNING(`PARTIAL:<실패>/<전체>`),
 *   전 계정이 실패하면 ERROR로 올라간다.
 */
export interface AwsAccountConfig {
  accountId: string;
  /** 지정하지 않으면 arn:aws:iam::<accountId>:role/<roleName> */
  roleArn?: string;
  externalId?: string;
  /** 화면·로그용 표시 이름 (선택) */
  alias?: string;
}

export const ACCOUNT_ID_RE = /^\d{12}$/;
export const DEFAULT_ASSUME_ROLE_NAME = 'AuditPulseReadOnly';
export const MAX_ACCOUNTS = 500;

export function accountTarget(accountId: string): string {
  return `account:${accountId}`;
}

/** `AGENT_AWS_ACCOUNTS`(쉼표 구분 ID 목록)와 `AGENT_AWS_ACCOUNTS_FILE`(JSON 배열)에서 계정 목록을 읽는다. */
export function loadAwsAccounts(env: NodeJS.ProcessEnv = process.env): AwsAccountConfig[] {
  const out = new Map<string, AwsAccountConfig>();
  const add = (raw: AwsAccountConfig) => {
    const accountId = String(raw.accountId ?? '').trim();
    if (!ACCOUNT_ID_RE.test(accountId)) {
      throw new Error(`유효하지 않은 AWS 계정 ID입니다(12자리 숫자): ${accountId || '(빈 값)'}`);
    }
    if (raw.roleArn && !/^arn:aws[a-z-]*:iam::\d{12}:role\/[\w+=,.@\/-]+$/.test(raw.roleArn)) {
      throw new Error(`유효하지 않은 roleArn입니다: ${accountId}`);
    }
    out.set(accountId, { ...raw, accountId });
  };
  const file = env.AGENT_AWS_ACCOUNTS_FILE?.trim();
  if (file) {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf-8')) as unknown;
    if (!Array.isArray(parsed)) throw new Error('AGENT_AWS_ACCOUNTS_FILE은 JSON 배열이어야 합니다.');
    for (const item of parsed) add(typeof item === 'string' ? { accountId: item } : (item as AwsAccountConfig));
  }
  const list = env.AGENT_AWS_ACCOUNTS?.trim();
  if (list) for (const id of list.split(',')) if (id.trim()) add({ accountId: id.trim() });
  if (out.size > MAX_ACCOUNTS) throw new Error(`계정은 최대 ${MAX_ACCOUNTS}개까지 지정할 수 있습니다(${out.size}개).`);
  return Array.from(out.values());
}

export function roleArnFor(account: AwsAccountConfig, roleName = DEFAULT_ASSUME_ROLE_NAME): string {
  return account.roleArn ?? `arn:aws:iam::${account.accountId}:role/${roleName}`;
}

export type AwsClientFactory = (account: AwsAccountConfig) => Promise<AwsClients> | AwsClients;

interface TempCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken: string;
  expiration?: Date;
}

/** AssumeRole로 계정별 읽기 전용 클라이언트를 만든다. 자격증명은 만료 5분 전까지 재사용한다. */
export function createAssumeRoleClientFactory(opts?: {
  region?: string;
  roleName?: string;
  sessionName?: string;
  sts?: { send(cmd: unknown): Promise<unknown> };
}): AwsClientFactory {
  const region = opts?.region ?? process.env.AWS_REGION ?? 'ap-northeast-2';
  const sts = (opts?.sts ?? new STSClient({ region })) as { send(cmd: unknown): Promise<{ Credentials?: { AccessKeyId?: string; SecretAccessKey?: string; SessionToken?: string; Expiration?: Date } }> };
  const cache = new Map<string, TempCredentials>();

  const credentialsFor = async (account: AwsAccountConfig): Promise<TempCredentials> => {
    const hit = cache.get(account.accountId);
    if (hit && (!hit.expiration || hit.expiration.getTime() - Date.now() > 5 * 60_000)) return hit;
    const res = await sts.send(
      new AssumeRoleCommand({
        RoleArn: roleArnFor(account, opts?.roleName ?? process.env.AGENT_AWS_ASSUME_ROLE_NAME ?? DEFAULT_ASSUME_ROLE_NAME),
        RoleSessionName: (opts?.sessionName ?? 'auditpulse-agent').slice(0, 64),
        ExternalId: account.externalId || process.env.AGENT_AWS_EXTERNAL_ID?.trim() || undefined,
        DurationSeconds: 3600,
      }),
    );
    const c = res.Credentials;
    if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken) throw new CollectorSkip('ASSUME_ROLE_EMPTY');
    const creds = { accessKeyId: c.AccessKeyId, secretAccessKey: c.SecretAccessKey, sessionToken: c.SessionToken, expiration: c.Expiration };
    cache.set(account.accountId, creds);
    return creds;
  };

  return async (account) => {
    const credentials = await credentialsFor(account);
    const cfg = { region, credentials };
    return {
      iam: new IAMClient(cfg),
      sts: new STSClient(cfg),
      s3control: new S3ControlClient(cfg),
      s3: new S3Client(cfg),
      cloudtrail: new CloudTrailClient(cfg),
      elbv2: new ElasticLoadBalancingV2Client(cfg),
      ec2: new EC2Client(cfg),
      rds: new RDSClient(cfg),
      kms: new KMSClient(cfg),
      guardduty: new GuardDutyClient(cfg),
    };
  };
}

/** 동시에 최대 `limit`개씩 실행한다(결과 순서는 입력 순서 유지). */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (true) {
      const i = next;
      next += 1;
      if (i >= items.length) return;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

function errCode(err: unknown): string {
  const e = err as { name?: string; Code?: string; code?: string };
  return String(e?.Code ?? e?.code ?? e?.name ?? 'ERROR').replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 24);
}

/** 한 계정의 관측을 계정 단위 대상으로 바꾼다. 같은 팩트가 여러 번 나오면 마지막 값을 쓰지 않고 첫 값만 유지한다. */
export function retargetToAccount(accountId: string, observations: AgentObservationInput[]): AgentObservationInput[] {
  const seen = new Set<string>();
  const out: AgentObservationInput[] = [];
  for (const o of observations) {
    if (seen.has(o.factKey)) continue;
    seen.add(o.factKey);
    out.push({
      ...o,
      targetResource: accountTarget(accountId),
      rawSnapshotForHash: { account: accountId, resource: o.targetResource, snapshot: o.rawSnapshotForHash },
    });
  }
  return out;
}

/** AWS 수집기 이름별로, 모든 계정을 순회하는 다계정 수집기 목록을 만든다. */
export function awsMultiAccountCollectors(
  accounts: AwsAccountConfig[],
  clientFor: AwsClientFactory,
  opts?: { concurrency?: number; sleep?: (ms: number) => Promise<void> },
): Collector[] {
  const concurrency = opts?.concurrency ?? Math.max(1, Number(process.env.AGENT_AWS_CONCURRENCY ?? 5) || 5);
  return AWS_COLLECTOR_NAMES.map((name) => ({
    name,
    run: async (): Promise<CollectorOutput> => {
      const perAccount = await mapWithConcurrency(accounts, concurrency, async (account) => {
        try {
          const clients = await clientFor(account);
          const collector = awsCollectors(clients, opts?.sleep).find((c) => c.name === name);
          if (!collector) return { ok: true as const, observations: [] as AgentObservationInput[] };
          const out = await collector.run();
          const list = Array.isArray(out) ? out : out.observations;
          return { ok: true as const, observations: retargetToAccount(account.accountId, list) };
        } catch (err) {
          // 이 계정은 판단 불가 → 보고하지 않는다(추측 금지)
          return { ok: false as const, code: err instanceof CollectorSkip ? err.code : errCode(err) };
        }
      });
      const failed = perAccount.filter((r) => !r.ok) as Array<{ ok: false; code: string }>;
      const observations = perAccount.flatMap((r) => (r.ok ? r.observations : []));
      if (failed.length === accounts.length && accounts.length > 0) {
        throw new CollectorSkip(`ALL_ACCOUNTS_FAILED:${failed[0].code}`, `전 계정 수집 실패(${accounts.length}개)`);
      }
      if (failed.length > 0) return { observations, warningCode: `PARTIAL:${failed.length}/${accounts.length}:${failed[0].code}` };
      return observations;
    },
  }));
}
