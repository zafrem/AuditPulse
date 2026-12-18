import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditPulseStore } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { AgentManagerCore } from '../src/agentManager.js';
import { ObservationScopeResolver } from '../src/engine/observationScope.js';
import { listFrameworkPacks } from '../src/engine/frameworks.js';
import type { InventorySystem } from '../src/engine/inventory.js';
import type { AssetScopeDecision } from '../src/engine/assetTags.js';
import type { AgentFactObservationRecord } from '../src/types.js';

const KEY = 'tech.admin_mfa_enabled';
const TOKEN = 'test-secret-token-1234';

function sys(id: string, name: string, canonicalKey = '', parentId: string | null = null): InventorySystem {
  return {
    id, name, canonicalKey, parentId, type: 'DATABASE', environment: 'PROD', owner: '', hasPersonalData: false,
    note: '', managementStatus: 'MANAGED', createdAt: '', updatedAt: '',
  } as InventorySystem;
}
function decision(assetId: string, frameworkId: string, scope: AssetScopeDecision['scope'], reviewBy: string | null = null): AssetScopeDecision {
  return { assetId, frameworkId, scope, rationale: 'r', approvedBy: 'a', approvedAt: 'x', reviewBy, updatedAt: '' };
}
function obs(target: string, value = true, extra: Partial<AgentFactObservationRecord> = {}): AgentFactObservationRecord {
  return {
    agentId: 'a1', displayName: 'A', hostIdentifier: 'hub', networkZone: 'z', factKey: KEY, collectorName: 'c',
    targetResource: target, collectedAt: new Date().toISOString(), evidenceSha256: '', value, ...extra,
  };
}
const FW = ['isms-p', 'soc2'];

test('매핑은 id·canonicalKey·name 정확 일치만 인정하고 부분 일치는 UNMAPPED', () => {
  const r = new ObservationScopeResolver([sys('s1', 'billing-db', 'db:billing')], []);
  assert.equal(r.resolveAsset(obs('s1'))?.id, 's1');
  assert.equal(r.resolveAsset(obs('DB:Billing'))?.id, 's1');
  assert.equal(r.resolveAsset(obs('billing-db'))?.id, 's1');
  assert.equal(r.resolveAsset(obs('db:billing-replica')), null);
  assert.equal(r.resolveAsset(obs('alb://billing-db')), null);
  // targetResource가 없으면 호스트 식별자로 매핑
  assert.equal(r.resolveAsset(obs('', true, { hostIdentifier: 'billing-db' }))?.id, 's1');
});

test('모든 인증에서 제외된 자산만 전사 집계에서 빠지고, 미매핑은 포함된다', () => {
  const systems = [sys('s1', 'a', 'acct:1'), sys('s2', 'b', 'acct:2'), sys('s3', 'c', 'acct:3')];
  const scopes = [
    decision('s1', 'isms-p', 'OUT_OF_SCOPE'), decision('s1', 'soc2', 'OUT_OF_SCOPE'), // 전부 제외
    decision('s2', 'isms-p', 'OUT_OF_SCOPE'), // 일부만 제외 → 포함
    decision('s3', 'isms-p', 'INDIRECT'),
  ];
  const r = new ObservationScopeResolver(systems, scopes);
  const res = r.partition([obs('acct:1', false), obs('acct:2'), obs('acct:3'), obs('acct:9', false)], FW, 'ALL_FRAMEWORKS');
  assert.deepEqual(res.excluded.map((e) => e.assetName), ['a']);
  assert.deepEqual(res.included.map((o) => o.targetResource), ['acct:2', 'acct:3', 'acct:9']);
  assert.deepEqual(res.unmapped.map((o) => o.targetResource), ['acct:9']);
  assert.deepEqual(res.indirect.map((o) => o.targetResource), ['acct:3']);

  const perFw = r.partition([obs('acct:2')], FW, { frameworkId: 'isms-p' });
  assert.equal(perFw.excluded.length, 1);
  assert.equal(r.partition([obs('acct:2')], FW, { frameworkId: 'soc2' }).excluded.length, 0);
});

test('스코프는 부모에서 상속되고, 자식의 직접 설정이 우선하며, 재검토일이 지난 제외는 무효', () => {
  const systems = [sys('p', 'parent'), sys('c1', 'child1', 'k:1', 'p'), sys('c2', 'child2', 'k:2', 'p')];
  const scopes = [decision('p', 'isms-p', 'OUT_OF_SCOPE'), decision('c2', 'isms-p', 'IN_SCOPE')];
  const r = new ObservationScopeResolver(systems, scopes);
  assert.equal(r.scopeOf('c1', 'isms-p'), 'OUT_OF_SCOPE');
  assert.equal(r.scopeOf('c2', 'isms-p'), 'IN_SCOPE');

  const expired = new ObservationScopeResolver(systems, [decision('p', 'isms-p', 'OUT_OF_SCOPE', '2020-01-01')], '2026-12-18');
  assert.equal(expired.scopeOf('c1', 'isms-p'), 'IN_SCOPE');
});

test('부모 순환이 있어도 무한 루프에 빠지지 않는다', () => {
  const r = new ObservationScopeResolver([sys('a', 'a', '', 'b'), sys('b', 'b', '', 'a')], []);
  assert.equal(r.scopeOf('a', 'isms-p'), 'IN_SCOPE');
});

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-scope-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store, 300);
  monitor.start();
  const manager = new AgentManagerCore(store, monitor, TOKEN);
  const agent = manager.handleRegisterAgent({
    enrollment_token: TOKEN, host_identifier: 'hub', display_name: 'Hub', agent_type: 'AGENT_TYPE_CLOUD_AWS',
    network_zone: 'NETWORK_ZONE_CLOUD_VPC', agent_version: '0.1.0', os_name: 'linux', os_version: '6', capabilities: [], labels: {},
  });
  const report = (target: string, value: boolean, id: string) =>
    manager.handleReportFacts(
      {
        report_id: id, agent_id: agent.agent_id, policy_version: 'p', reported_at: new Date().toISOString(), command_id: '',
        observations: [{
          fact_key: KEY, collector_name: 'c', target_resource: target, collected_at: new Date().toISOString(),
          evidence_sha256: '', typed_value: 'bool_val', bool_val: value,
        }],
      },
      agent.agent_session_token,
    );
  return { dir, store, manager, report };
}

test('E2E: 제외된 자산의 불량 값은 전사 판정에서 빠지고, 스코프를 되돌리면 다시 반영된다', () => {
  const t = setup();
  try {
    const fwIds = listFrameworkPacks().map((p) => p.manifest.id);
    assert.ok(fwIds.length >= 2);
    const bad = t.store.saveInventorySystem({ name: 'sandbox-acct', type: 'DATABASE', environment: 'DEV', owner: '', hasPersonalData: false, note: '', canonicalKey: 'acct:sandbox' })!;

    t.report('acct:prod', true, 'r1');
    t.report('acct:sandbox', false, 'r2');
    assert.equal(t.store.getCurrentPosture().facts[KEY].value, false, '제외 전에는 최악값(false)');

    // 모든 인증에서 제외 → 라우트와 동일하게 저장 후 재집계
    for (const fw of fwIds) {
      t.store.upsertAssetScopeDecision({ assetId: bad.id, frameworkId: fw, scope: 'OUT_OF_SCOPE', rationale: '샌드박스', approvedBy: 'tester', reviewBy: null });
    }
    assert.ok(t.manager.refreshAggregation('tester'));
    assert.equal(t.store.getCurrentPosture().facts[KEY].value, true, '제외 후에는 prod 값만 반영');
    const summary = t.manager.getScopeSummary();
    assert.equal(summary.excluded, 1);
    assert.equal(summary.excludedTargets[0].targetResource, 'acct:sandbox');
    assert.equal(summary.filterActive, true);

    // 동일 상태에서 재호출은 평가를 반복하지 않는다
    assert.equal(t.manager.refreshAggregation('tester'), null);

    // 한 인증만 되돌리면 전사(최악값) 기준에서는 다시 포함
    t.store.deleteAssetScopeDecision(bad.id, fwIds[0]);
    assert.ok(t.manager.refreshAggregation('tester'));
    assert.equal(t.store.getCurrentPosture().facts[KEY].value, false);
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('E2E: 관측이 전부 제외되면 낡은 에이전트 값 대신 기본값(DEFAULT)으로 되돌린다', () => {
  const t = setup();
  try {
    const fwIds = listFrameworkPacks().map((p) => p.manifest.id);
    const only = t.store.saveInventorySystem({ name: 'only', type: 'DATABASE', environment: 'DEV', owner: '', hasPersonalData: false, note: '', canonicalKey: 'acct:only' })!;
    t.report('acct:only', true, 'r1');
    assert.equal(t.store.getCurrentPosture().facts[KEY].source, 'AGENT_GRPC');
    for (const fw of fwIds) {
      t.store.upsertAssetScopeDecision({ assetId: only.id, frameworkId: fw, scope: 'OUT_OF_SCOPE', rationale: 'x', approvedBy: 't', reviewBy: null });
    }
    t.manager.refreshAggregation('tester');
    assert.equal(t.store.getCurrentPosture().facts[KEY].source, 'DEFAULT');
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('제외 결정이 없으면 필터는 비활성이고 기존 동작과 같다', () => {
  const t = setup();
  try {
    t.report('acct:x', false, 'r1');
    const s = t.manager.getScopeSummary();
    assert.equal(s.filterActive, false);
    assert.equal(s.excluded, 0);
    assert.equal(s.unmapped, 1);
    assert.equal(t.store.getCurrentPosture().facts[KEY].value, false);
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});
