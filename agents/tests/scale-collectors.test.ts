import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CollectorSkip, runCollectors } from '../src/collect.js';
import { jitteredIntervalMs } from '../src/baseAgent.js';
import {
  accountTarget,
  awsMultiAccountCollectors,
  createAssumeRoleClientFactory,
  loadAwsAccounts,
  mapWithConcurrency,
  retargetToAccount,
  roleArnFor,
} from '../src/collectors/awsMulti.js';
import type { AwsClients } from '../src/collectors/aws.js';
import { createDataHubCollectors, validateQueryPack, type DataHubDriver, type DataHubQueryPack } from '../src/collectors/datahub.js';

const ID1 = '111111111111';
const ID2 = '222222222222';
const ID3 = '333333333333';

function fakeClients(accountId: string): AwsClients {
  const sts = { send: async () => ({ Account: accountId }) };
  const none = { send: async () => ({}) };
  return { iam: none, sts, s3control: none, s3: none, cloudtrail: none, elbv2: none, ec2: none, rds: none, kms: none, guardduty: none };
}

test('loadAwsAccounts: 목록·파일 병합, 중복 제거, 잘못된 ID·roleArn 거부', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-accts-'));
  try {
    const file = path.join(dir, 'accounts.json');
    fs.writeFileSync(file, JSON.stringify([{ accountId: ID3, alias: 'sandbox' }, ID2]));
    const list = loadAwsAccounts({ AGENT_AWS_ACCOUNTS: `${ID1}, ${ID2}`, AGENT_AWS_ACCOUNTS_FILE: file } as NodeJS.ProcessEnv);
    assert.deepEqual(list.map((a) => a.accountId).sort(), [ID1, ID2, ID3]);
    assert.equal(list.find((a) => a.accountId === ID3)?.alias, 'sandbox');
    assert.throws(() => loadAwsAccounts({ AGENT_AWS_ACCOUNTS: '123' } as NodeJS.ProcessEnv), /12자리/);
    fs.writeFileSync(file, JSON.stringify([{ accountId: ID1, roleArn: 'not-an-arn' }]));
    assert.throws(() => loadAwsAccounts({ AGENT_AWS_ACCOUNTS_FILE: file } as NodeJS.ProcessEnv), /roleArn/);
    assert.deepEqual(loadAwsAccounts({} as NodeJS.ProcessEnv), []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('retargetToAccount: 대상이 account:<ID>로 바뀌고 원래 리소스는 해시 스냅샷에 보존, 같은 팩트 중복은 첫 값만', () => {
  const out = retargetToAccount(ID1, [
    { factKey: 'f.a', collectorName: 'c', targetResource: 'iam://x', value: true, valueKind: 'bool', rawSnapshotForHash: { n: 1 } },
    { factKey: 'f.a', collectorName: 'c', targetResource: 'iam://y', value: false, valueKind: 'bool', rawSnapshotForHash: { n: 2 } },
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].targetResource, accountTarget(ID1));
  assert.equal(out[0].value, true);
  assert.deepEqual(out[0].rawSnapshotForHash, { account: ID1, resource: 'iam://x', snapshot: { n: 1 } });
});

test('다계정 수집기: 계정별 대상으로 보고하고, 일부 실패는 WARNING, 전부 실패는 ERROR', async () => {
  const accounts = [{ accountId: ID1 }, { accountId: ID2 }, { accountId: ID3 }];
  const all = awsMultiAccountCollectors(accounts, (a) => fakeClients(a.accountId)).filter((c) => c.name === 'aws_account');
  const ok = await runCollectors(all);
  assert.equal(ok.health[0].state, 'COLLECTOR_STATE_OK');
  assert.deepEqual(ok.observations.map((o) => o.targetResource).sort(), accounts.map((a) => accountTarget(a.accountId)).sort());

  const partial = awsMultiAccountCollectors(accounts, (a) => {
    if (a.accountId === ID2) throw Object.assign(new Error('denied'), { name: 'AccessDenied' });
    return fakeClients(a.accountId);
  }).filter((c) => c.name === 'aws_account');
  const p = await runCollectors(partial);
  assert.equal(p.observations.length, 2, '실패한 계정은 보고하지 않는다(추측 금지)');
  assert.ok(!p.observations.some((o) => o.targetResource === accountTarget(ID2)));
  assert.equal(p.health[0].state, 'COLLECTOR_STATE_WARNING');
  assert.match(p.health[0].errorCode, /^PARTIAL:1\/3:AccessDenied/);

  const none = awsMultiAccountCollectors(accounts, () => {
    throw new Error('boom');
  }).filter((c) => c.name === 'aws_account');
  const n = await runCollectors(none);
  assert.equal(n.observations.length, 0);
  assert.equal(n.health[0].state, 'COLLECTOR_STATE_WARNING'); // CollectorSkip = 판단 불가
  assert.match(n.health[0].errorCode, /^ALL_ACCOUNTS_FAILED/);
});

test('mapWithConcurrency: 동시 실행 수를 제한하고 입력 순서대로 결과를 돌려준다', async () => {
  let running = 0;
  let peak = 0;
  const res = await mapWithConcurrency([1, 2, 3, 4, 5, 6, 7, 8], 3, async (n) => {
    running += 1;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 5));
    running -= 1;
    return n * 2;
  });
  assert.deepEqual(res, [2, 4, 6, 8, 10, 12, 14, 16]);
  assert.ok(peak <= 3 && peak >= 2);
});

test('AssumeRole 팩토리: 역할 ARN·외부 ID를 쓰고, 계정별로 자격증명을 재사용한다', async () => {
  const calls: Array<{ RoleArn?: string; ExternalId?: string }> = [];
  const sts = {
    send: async (cmd: { input: { RoleArn?: string; ExternalId?: string } }) => {
      calls.push(cmd.input);
      return { Credentials: { AccessKeyId: 'AK', SecretAccessKey: 'SK', SessionToken: 'ST', Expiration: new Date(Date.now() + 3600_000) } };
    },
  };
  const factory = createAssumeRoleClientFactory({ region: 'ap-northeast-2', sts, roleName: 'Reader' });
  await factory({ accountId: ID1, externalId: 'ext-1' });
  await factory({ accountId: ID1, externalId: 'ext-1' });
  await factory({ accountId: ID2, roleArn: `arn:aws:iam::${ID2}:role/Custom` });
  assert.equal(calls.length, 2, '같은 계정은 만료 전까지 재사용');
  assert.equal(calls[0].RoleArn, `arn:aws:iam::${ID1}:role/Reader`);
  assert.equal(calls[0].ExternalId, 'ext-1');
  assert.equal(calls[1].RoleArn, `arn:aws:iam::${ID2}:role/Custom`);
  assert.equal(roleArnFor({ accountId: ID3 }), `arn:aws:iam::${ID3}:role/AuditPulseReadOnly`);
});

test('지터: 기준 주기에 ±percent 범위로만 변하고 0이면 고정', () => {
  assert.equal(jitteredIntervalMs(100, 10, () => 0), 90_000);
  assert.equal(jitteredIntervalMs(100, 10, () => 0.5), 100_000);
  assert.equal(jitteredIntervalMs(100, 10, () => 1), 110_000);
  assert.equal(jitteredIntervalMs(100, 0, () => 0.9), 100_000);
  assert.equal(jitteredIntervalMs(100, 999, () => 1), 150_000, '상한 50%');
});

// ── DataHub perTarget ──────────────────────────────────────────────

const basePack = (over: Record<string, unknown> = {}): DataHubQueryPack => ({
  packName: 'fleet',
  driver: 'http_json',
  queries: [
    {
      factKey: 'tech.admin_mfa_enabled',
      valueKind: 'bool',
      query: 'SELECT target, val, observed_at FROM v',
      targetColumn: 'target',
      perTarget: true,
      ...over,
    },
  ],
});
const driverOf = (rows: Array<Record<string, unknown>>, truncated = false): DataHubDriver => ({
  type: 'http_json',
  execute: async () => ({ rows, queryId: 'q1', truncated }),
});
const NOW = new Date('2026-12-18T00:00:00Z');
const FRESH = '2026-12-17T20:00:00Z';

test('perTarget: 행 1개 = 대상 1개로 보고하고 대상 이름이 targetResource가 된다', async () => {
  const rows = Array.from({ length: 300 }, (_, i) => ({ target: `db:${i}`, val: i % 10 !== 0, observed_at: FRESH }));
  const [c] = createDataHubCollectors(basePack(), driverOf(rows), { now: () => NOW });
  const r = await runCollectors([c]);
  assert.equal(r.observations.length, 300);
  assert.equal(r.health[0].state, 'COLLECTOR_STATE_OK');
  assert.equal(r.observations[7].targetResource, 'db:7');
  assert.equal(r.observations.filter((o) => o.value === false).length, 30);
});

test('perTarget: 이상한 행은 건너뛰고 나머지는 보고하며 경고로 알린다(중복 대상은 전부 제외)', async () => {
  const rows = [
    { target: 'a', val: true, observed_at: FRESH },
    { target: 'b', val: 'maybe', observed_at: FRESH }, // 값 오류
    { target: 'c', val: true, observed_at: '2026-12-10T00:00:00Z' }, // 오래됨
    { target: '', val: true, observed_at: FRESH }, // 이름 없음
    { target: 'd', val: true, observed_at: FRESH },
    { target: 'd', val: false, observed_at: FRESH }, // 중복
  ];
  const [c] = createDataHubCollectors(basePack(), driverOf(rows), { now: () => NOW });
  const r = await runCollectors([c]);
  assert.deepEqual(r.observations.map((o) => o.targetResource), ['a']);
  assert.equal(r.health[0].state, 'COLLECTOR_STATE_WARNING');
  assert.match(r.health[0].errorCode, /^SKIPPED:5:/);
});

test('perTarget: 상한 초과·드라이버 잘림은 TRUNCATED 경고, 보고 가능한 대상이 없으면 CollectorSkip', async () => {
  const rows = Array.from({ length: 12 }, (_, i) => ({ target: `t${i}`, val: true, observed_at: FRESH }));
  const [c] = createDataHubCollectors(basePack({ maxTargets: 10 }), driverOf(rows), { now: () => NOW });
  const r = await runCollectors([c]);
  assert.equal(r.observations.length, 10);
  assert.match(r.health[0].errorCode, /TRUNCATED/);

  const [t] = createDataHubCollectors(basePack(), driverOf(rows.slice(0, 2), true), { now: () => NOW });
  assert.match((await runCollectors([t])).health[0].errorCode, /TRUNCATED/);

  const [bad] = createDataHubCollectors(basePack(), driverOf([{ target: 'x', val: 'zzz', observed_at: FRESH }]), { now: () => NOW });
  const b = await runCollectors([bad]);
  assert.equal(b.observations.length, 0);
  assert.equal(b.health[0].state, 'COLLECTOR_STATE_WARNING');
  assert.equal(b.health[0].errorCode, 'DATAHUB_INVALID_BOOL');
});

test('perTarget가 아닌 쿼리는 여전히 다중 행을 차단하고, 팩 검증은 targetColumn을 요구한다', async () => {
  const [c] = createDataHubCollectors(basePack({ perTarget: false }), driverOf([{ val: true }, { val: false }]), { now: () => NOW });
  const r = await runCollectors([c]);
  assert.equal(r.observations.length, 0);
  assert.equal(r.health[0].errorCode, 'DATAHUB_MULTI_ROW_BLOCKED');

  assert.throws(() => validateQueryPack(basePack({ targetColumn: undefined })), /targetColumn/);
  assert.throws(() => validateQueryPack(basePack({ maxTargets: 0 })), /maxTargets/);
  assert.doesNotThrow(() => validateQueryPack(basePack()));
});

test('CollectorSkip는 계속 판단 불가(WARNING)로 표시된다', async () => {
  const r = await runCollectors([{ name: 'x', run: () => { throw new CollectorSkip('NOPE'); } }]);
  assert.equal(r.health[0].state, 'COLLECTOR_STATE_WARNING');
});
