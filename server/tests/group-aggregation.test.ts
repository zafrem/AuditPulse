import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditPulseStore } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { AgentManagerCore } from '../src/agentManager.js';
import { aggregateAgentFacts } from '../src/engine/aggregator.js';
import { DEFAULT_TAG_DEFINITIONS, type TagDefinition } from '../src/engine/assetTags.js';
import {
  buildFactGroupDetail,
  buildGroupOverviews,
  createGroupKeyResolver,
  groupObservations,
  validateGroupBy,
  UNMAPPED_GROUP,
  UNSET_VALUE,
} from '../src/engine/groupAggregation.js';
import { ObservationScopeResolver } from '../src/engine/observationScope.js';
import type { InventorySystem } from '../src/engine/inventory.js';
import type { AgentFactObservationRecord } from '../src/types.js';

const DEFS: TagDefinition[] = DEFAULT_TAG_DEFINITIONS.map((d) => ({ ...d, createdAt: '', updatedAt: '' }));
const TOKEN = 'test-secret-token-1234';

function sys(id: string, canonicalKey: string, parentId: string | null = null): InventorySystem {
  return {
    id, name: id, canonicalKey, parentId, type: 'DATABASE', environment: 'PROD', owner: '', hasPersonalData: false,
    note: '', managementStatus: 'MANAGED', createdAt: '', updatedAt: '',
  } as InventorySystem;
}
function tag(assetId: string, key: string, value: string) {
  return { assetId, key, value, source: 'managed' as const, updatedBy: 't', updatedAt: '' };
}
let seq = 0;
function obs(target: string, factKey: string, value: AgentFactObservationRecord['value'], extra: Partial<AgentFactObservationRecord> = {}): AgentFactObservationRecord {
  seq += 1;
  return {
    agentId: 'a1', displayName: 'A', hostIdentifier: 'hub', networkZone: 'z', factKey, collectorName: 'c',
    targetResource: target, collectedAt: new Date(Date.now() - 1000 + seq).toISOString(), evidenceSha256: '', value, ...extra,
  };
}

test('그룹 키: 태그를 상위 자산에서 상속하고, 없으면 (미지정), 미매핑은 (미매핑)', () => {
  const systems = [sys('acct', 'acct:1'), sys('db1', 'db:1', 'acct'), sys('db2', 'db:2'), sys('db3', 'db:3', 'acct')];
  const tags = [tag('acct', 'owner', '결제팀'), tag('acct', 'env', 'prod'), tag('db3', 'env', 'dev'), tag('db2', 'env', 'prod')];
  const keyOf = createGroupKeyResolver(systems, DEFS, tags, ['env', 'owner']);
  const r = new ObservationScopeResolver(systems, []);
  assert.equal(keyOf(r.resolveAsset(obs('db:1', 'k', true))).groupKey, 'env=prod | owner=결제팀'); // 전부 상속
  assert.equal(keyOf(r.resolveAsset(obs('db:3', 'k', true))).groupKey, 'env=dev | owner=결제팀'); // env는 자식 우선
  assert.equal(keyOf(r.resolveAsset(obs('db:2', 'k', true))).groupKey, `env=prod | owner=${UNSET_VALUE}`);
  assert.equal(keyOf(r.resolveAsset(obs('nope', 'k', true))).groupKey, UNMAPPED_GROUP);
});

test('groupBy 검증: 등록된 태그만, 중복·초과·빈 값 거부', () => {
  assert.equal(validateGroupBy(['env'], DEFS).ok, true);
  assert.equal(validateGroupBy(['env', 'owner'], DEFS).ok, true);
  assert.equal(validateGroupBy([], DEFS).ok, false);
  assert.equal(validateGroupBy(['env', 'env'], DEFS).ok, false);
  assert.equal(validateGroupBy(['nope'], DEFS).ok, false);
  assert.equal(validateGroupBy(['env', 'owner', 'service', 'data'], DEFS).ok, false);
  assert.equal(validateGroupBy('env', DEFS).ok, false);
});

// 간단한 시드 PRNG(재현 가능)
function prng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

test('결합법칙: 그룹 값만 다시 합친 값은 단일 전사 집계와 항상 같다(모든 집계 모드)', () => {
  const rnd = prng(42);
  const tls = ['NONE', 'TLS_1_0', 'TLS_1_2', 'TLS_1_3'];
  const specs: Array<{ key: string; gen: () => AgentFactObservationRecord['value'] }> = [
    { key: 'k.bool', gen: () => rnd() > 0.2 },
    { key: 'k.num', gen: () => Math.floor(rnd() * 100) },
    { key: 'tech.access_rights_review_interval_days', gen: () => Math.floor(rnd() * 400) },
    { key: 'tech.tls_min_version', gen: () => tls[Math.floor(rnd() * tls.length)] },
    { key: 'k.list', gen: () => ['A', 'B', 'C', 'D'].filter(() => rnd() > 0.3) },
    { key: 'k.latest', gen: () => `v${Math.floor(rnd() * 1000)}` },
  ];
  for (let trial = 0; trial < 20; trial += 1) {
    const all: AgentFactObservationRecord[] = [];
    const nTargets = 5 + Math.floor(rnd() * 40);
    for (let i = 0; i < nTargets; i += 1) for (const sp of specs) all.push(obs(`t:${i}`, sp.key, sp.gen()));
    const nGroups = 1 + Math.floor(rnd() * 5);
    const groups = Array.from({ length: nGroups }, (_, g) => ({ groupKey: `g${g}`, labels: {}, observations: [] as AgentFactObservationRecord[] }));
    for (const o of all) groups[Math.floor(rnd() * nGroups)].observations.push(o);

    for (const sp of specs) {
      const global = aggregateAgentFacts(all.filter((o) => o.factKey === sp.key)).summaries[0];
      const pseudo: AgentFactObservationRecord[] = [];
      for (const g of groups) {
        const own = g.observations.filter((o) => o.factKey === sp.key);
        if (own.length === 0) continue;
        const s = aggregateAgentFacts(own).summaries[0];
        const latest = own.map((o) => o.collectedAt).sort().at(-1)!;
        pseudo.push(obs(g.groupKey, sp.key, s.aggregatedValue, { collectedAt: latest }));
      }
      const recombined = aggregateAgentFacts(pseudo).summaries[0];
      assert.deepEqual(recombined.aggregatedValue, global.aggregatedValue, `${sp.key} trial=${trial}`);
    }
  }
});

test('Top N: 대상 500개여도 목록은 N개로 잘리고 값·전체 개수는 그대로', () => {
  const all: AgentFactObservationRecord[] = [];
  for (let i = 0; i < 500; i += 1) all.push(obs(`t:${i}`, 'k.bool', i % 5 !== 0)); // 100개 미충족
  const full = aggregateAgentFacts(all).summaries[0];
  const capped = aggregateAgentFacts(all, new Date(), { maxListed: 10 }).summaries[0];
  assert.equal(capped.aggregatedValue, full.aggregatedValue);
  assert.equal(capped.contributingCount, 500);
  assert.equal(capped.weakestAgents.length, 10);
  assert.equal(capped.allAgents.length, 10);
  assert.equal(capped.weakestTotal, 100);
  assert.equal(full.weakestAgents.length, 100);
});

test('그룹 개요: 충족률 낮은 그룹 우선, 최악 대상 Top N, 오래된 관측은 stale로 분리', () => {
  const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  const mk = (g: string, o: AgentFactObservationRecord[]) => ({ groupKey: g, labels: { env: g }, observations: o });
  const groups = [
    mk('dev', [obs('d1', 'f.a', true), obs('d1', 'f.b', true), obs('d2', 'f.a', true)]),
    mk('prod', [
      obs('p1', 'f.a', false), obs('p1', 'f.b', false), obs('p2', 'f.a', false), obs('p3', 'f.a', true), obs('p4', 'f.a', true),
      obs('p5', 'f.a', false, { collectedAt: old }), // stale
    ]),
    mk('empty', []),
  ];
  const ov = buildGroupOverviews(groups, 2);
  assert.deepEqual(ov.map((g) => g.groupKey), ['prod', 'dev', 'empty']);
  const prod = ov[0];
  assert.equal(prod.targets, 4);
  assert.equal(prod.staleObservations, 1);
  assert.equal(prod.booleanFailed, 3);
  assert.equal(prod.passRate, 40);
  assert.equal(prod.failingFacts, 2);
  assert.deepEqual(prod.worstTargets.map((w) => [w.target, w.failedFacts]), [['p1', 2], ['p2', 1]]);
  assert.equal(prod.worstTargetsTotal, 2);
  assert.equal(ov[1].passRate, 100);
  assert.equal(ov[2].passRate, null);
});

test('팩트 상세: 전사 값을 결정한 그룹 표시, 전부 stale이면 값 없음', () => {
  const old = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
  const groups = [
    { groupKey: 'prod', labels: {}, observations: [obs('p1', 'f.a', false), obs('p2', 'f.a', true)] },
    { groupKey: 'dev', labels: {}, observations: [obs('d1', 'f.a', true)] },
    { groupKey: 'old', labels: {}, observations: [obs('o1', 'f.a', false, { collectedAt: old })] },
  ];
  const d = buildFactGroupDetail(groups, 'f.a', 5);
  assert.equal(d.global?.aggregatedValue, false);
  const prod = d.groups.find((g) => g.groupKey === 'prod')!;
  assert.equal(prod.decidesGlobal, true);
  assert.equal(prod.failed, 1);
  assert.equal(prod.passed, 1);
  assert.equal(d.groups[0].groupKey, 'prod', '전사 값을 결정한 그룹이 먼저');
  const dev = d.groups.find((g) => g.groupKey === 'dev')!;
  assert.equal(dev.decidesGlobal, false);
  const oldG = d.groups.find((g) => g.groupKey === 'old')!;
  assert.equal(oldG.total, 0);
  assert.equal(oldG.stale, 1);
  assert.equal(oldG.aggregatedValue, null);
});

test('E2E: 매니저에서 태그 그룹 개요·팩트 상세·스코프 필터·groupBy 설정', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-groups-'));
  try {
    const store = new AuditPulseStore(dir);
    const monitor = new ContinuousMonitor(store, 300);
    monitor.start();
    const manager = new AgentManagerCore(store, monitor, TOKEN);
    const KEY = 'tech.admin_mfa_enabled';

    const mkAsset = (name: string, key: string, parentId: string | null = null) =>
      store.saveInventorySystem({ name, type: 'DATABASE', environment: 'PROD', owner: '', hasPersonalData: false, note: '', canonicalKey: key, parentId })!;
    const prodAcct = mkAsset('prod-acct', 'acct:prod');
    store.upsertAssetTag(prodAcct.id, 'env', 'prod', 'managed', 't');
    const devAcct = mkAsset('dev-acct', 'acct:dev');
    store.upsertAssetTag(devAcct.id, 'env', 'dev', 'managed', 't');
    const prodDb = mkAsset('prod-db', 'db:prod-1', prodAcct.id); // env 상속

    const agent = manager.handleRegisterAgent({
      enrollment_token: TOKEN, host_identifier: 'hub', display_name: 'Hub', agent_type: 'AGENT_TYPE_CLOUD_AWS',
      network_zone: 'NETWORK_ZONE_CLOUD_VPC', agent_version: '0.1.0', os_name: 'linux', os_version: '6', capabilities: [], labels: {},
    });
    const report = (target: string, value: boolean, id: string) =>
      manager.handleReportFacts(
        {
          report_id: id, agent_id: agent.agent_id, policy_version: 'p', reported_at: new Date().toISOString(), command_id: '',
          observations: [{ fact_key: KEY, collector_name: 'c', target_resource: target, collected_at: new Date().toISOString(), evidence_sha256: '', typed_value: 'bool_val', bool_val: value }],
        },
        agent.agent_session_token,
      );
    report('db:prod-1', false, 'r1');
    report('acct:dev', true, 'r2');
    report('mystery', false, 'r3');

    assert.deepEqual(manager.getGroupBy(), ['env']);
    const view = manager.getGroupView({ topN: 5 }) as { groups: Array<{ groupKey: string; targets: number }>; scope: { unmapped: number } };
    assert.deepEqual(view.groups.map((g) => g.groupKey).sort(), ['(미매핑)', 'env=dev', 'env=prod']);
    assert.equal(view.scope.unmapped, 1);
    assert.equal(view.groups.find((g) => g.groupKey === 'env=prod')!.targets, 1);

    const detail = manager.getGroupView({ factKey: KEY, topN: 5 }) as { global: { aggregatedValue: unknown }; groups: Array<{ groupKey: string; failed: number | null; decidesGlobal: boolean }> };
    assert.equal(detail.global.aggregatedValue, false);
    assert.equal(detail.groups.find((g) => g.groupKey === 'env=dev')!.failed, 0);
    assert.equal(detail.groups.find((g) => g.groupKey === 'env=prod')!.decidesGlobal, true);

    // 설정 저장 후 기본 groupBy가 바뀐다(유효하지 않은 값은 기본값으로 복귀)
    manager.setGroupBy(['env', 'owner']);
    assert.deepEqual(manager.getGroupBy(), ['env', 'owner']);
    store.setMeta('group_by', JSON.stringify(['no-such-tag']));
    assert.deepEqual(manager.getGroupBy(), ['env']);

    // 모든 인증에서 제외된 dev 계정은 그룹 집계에서도 빠진다
    for (const fw of ['isms-p', 'iso27001', 'soc2', 'csap', 'pci-dss', 'efsr', 'internal-policy']) {
      store.upsertAssetScopeDecision({ assetId: devAcct.id, frameworkId: fw, scope: 'OUT_OF_SCOPE', rationale: 'x', approvedBy: 't', reviewBy: null });
    }
    const after = manager.getGroupView({}) as { groups: Array<{ groupKey: string }>; scope: { excluded: number } };
    assert.equal(after.scope.excluded, 1);
    assert.ok(!after.groups.some((g) => g.groupKey === 'env=dev'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('HTTP API: /agents/groups 개요·상세·검증 오류, /groups/config 조회·저장', async () => {
  const { default: express } = await import('express');
  const { createApiRouter } = await import('../src/routes.js');
  const { authenticate, parseApiTokens } = await import('../src/auth.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-groups-api-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store, 300);
  const manager = new AgentManagerCore(store, monitor, TOKEN);
  const app = express();
  app.use(express.json());
  app.use('/api/v1', authenticate(parseApiTokens('admin:SYSTEM_ADMIN:admin-token-1234567890')), createApiRouter(store, monitor, manager));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
  const headers = { authorization: 'Bearer admin-token-1234567890', 'content-type': 'application/json' };
  try {
    store.upsertAgentFactObservation(obs('db:1', 'tech.admin_mfa_enabled', false));
    const overview = await (await fetch(`${base}/agents/groups`, { headers })).json() as { groupBy: string[]; groups: unknown[] };
    assert.deepEqual(overview.groupBy, ['env']);
    assert.equal(overview.groups.length, 1);

    const detail = await (await fetch(`${base}/agents/groups?factKey=tech.admin_mfa_enabled&topN=3`, { headers })).json() as { global: { aggregatedValue: boolean } };
    assert.equal(detail.global.aggregatedValue, false);

    assert.equal((await fetch(`${base}/agents/groups?topN=0`, { headers })).status, 400);
    assert.equal((await fetch(`${base}/agents/groups?topN=abc`, { headers })).status, 400);
    assert.equal((await fetch(`${base}/agents/groups?groupBy=nope`, { headers })).status, 400);
    assert.equal((await fetch(`${base}/agents/groups`)).status, 401);

    assert.equal((await fetch(`${base}/groups/config`, { method: 'PUT', headers, body: JSON.stringify({ groupBy: ['env', 'owner'] }) })).status, 200);
    const cfg = await (await fetch(`${base}/groups/config`, { headers })).json() as { groupBy: string[]; availableKeys: unknown[] };
    assert.deepEqual(cfg.groupBy, ['env', 'owner']);
    assert.ok(cfg.availableKeys.length > 0);
    assert.equal((await fetch(`${base}/groups/config`, { method: 'PUT', headers, body: JSON.stringify({ groupBy: ['bogus'] }) })).status, 400);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
