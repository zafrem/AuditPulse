import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditPulseStore } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { AgentManagerCore } from '../src/agentManager.js';

const TOKEN = 'test-secret-token-1234';

function setup(debounceMs: number) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-batch-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store, 300);
  monitor.start();
  let evalCount = 0;
  const orig = monitor.executeEvaluation.bind(monitor);
  monitor.executeEvaluation = ((...a: Parameters<typeof orig>) => {
    evalCount += 1;
    return orig(...a);
  }) as typeof orig;
  const manager = new AgentManagerCore(store, monitor, TOKEN, undefined, { evalDebounceMs: debounceMs });
  const agents = [0, 1, 2].map((i) =>
    manager.handleRegisterAgent({
      enrollment_token: TOKEN,
      host_identifier: `host-${i}`,
      display_name: `Agent ${i}`,
      agent_type: 'AGENT_TYPE_HOST_LINUX',
      network_zone: 'NETWORK_ZONE_INTERNAL_APP',
      agent_version: '0.1.0',
      os_name: 'linux',
      os_version: '6.8',
      capabilities: [],
      labels: {},
    }),
  );
  const report = (i: number, factKey: string, target: string, value: boolean, reportId: string) =>
    manager.handleReportFacts(
      {
        report_id: reportId,
        agent_id: agents[i].agent_id,
        policy_version: 'p',
        reported_at: new Date().toISOString(),
        command_id: '',
        observations: [
          {
            fact_key: factKey,
            collector_name: 'c',
            target_resource: target,
            collected_at: new Date().toISOString(),
            evidence_sha256: '',
            typed_value: 'bool_val',
            bool_val: value,
          },
        ],
      },
      agents[i].agent_session_token,
    );
  return { dir, store, manager, report, evalCount: () => evalCount, resetCount: () => (evalCount = 0) };
}

const KEY = 'tech.admin_mfa_enabled';

test('즉시 모드(기본): 보고마다 평가 1회, 보고 직후 Posture에 반영된다', () => {
  const t = setup(0);
  try {
    t.resetCount();
    const r = t.report(0, KEY, 'acct:1', false, 'r1');
    assert.equal(r.evaluation_triggered, true);
    assert.ok(r.evaluation_run_id);
    assert.equal(t.evalCount(), 1);
    assert.equal(t.store.getCurrentPosture().facts[KEY]?.value, false);
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('디바운스 모드: 여러 보고를 모아 평가 1회만 실행하고 결과는 즉시 모드와 같다', () => {
  const t = setup(60_000);
  try {
    t.resetCount();
    const r1 = t.report(0, KEY, 'acct:1', true, 'r1');
    t.report(1, KEY, 'acct:2', false, 'r2');
    t.report(2, KEY, 'acct:3', true, 'r3');
    assert.equal(r1.evaluation_triggered, false);
    assert.equal(t.evalCount(), 0, '창 안에서는 평가하지 않는다');
    assert.notEqual(t.store.getCurrentPosture().facts[KEY]?.source, 'AGENT_GRPC');

    const run = t.manager.flushPending();
    assert.ok(run);
    assert.equal(t.evalCount(), 1);
    assert.equal(t.store.getCurrentPosture().facts[KEY]?.value, false, '최악값(false)이 반영된다');

    assert.equal(t.manager.flushPending(), null, '대기분이 없으면 아무 것도 하지 않는다');
    assert.equal(t.evalCount(), 1);
  } finally {
    t.manager.stopGrpcServer();
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('디바운스 타이머가 만료되면 자동으로 1회 평가한다', async () => {
  const t = setup(50);
  try {
    t.resetCount();
    t.report(0, KEY, 'acct:1', false, 'r1');
    t.report(1, KEY, 'acct:2', false, 'r2');
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(t.evalCount(), 1);
    assert.equal(t.store.getCurrentPosture().facts[KEY]?.value, false);
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});

test('증분 집계: 이번 보고에 없는 팩트 키는 건드리지 않는다', () => {
  const t = setup(0);
  try {
    t.report(0, KEY, 'acct:1', false, 'r1');
    const before = t.store.getCurrentPosture().facts[KEY];
    t.report(1, 'tech.access_log_monthly_audit_enabled', 'db:1', true, 'r2');
    const after = t.store.getCurrentPosture().facts[KEY];
    assert.deepEqual(after, before);
    assert.equal(t.store.getCurrentPosture().facts['tech.access_log_monthly_audit_enabled']?.value, true);
    assert.deepEqual(
      t.store.listAgentFactObservationsByKeys([KEY]).map((o) => o.targetResource),
      ['acct:1'],
    );
  } finally {
    fs.rmSync(t.dir, { recursive: true, force: true });
  }
});
