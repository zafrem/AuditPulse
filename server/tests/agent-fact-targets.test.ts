import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AuditPulseStore } from '../src/db.js';
import { aggregateAgentFacts } from '../src/engine/aggregator.js';
import type { AgentFactObservationRecord } from '../src/types.js';

function obs(overrides: Partial<AgentFactObservationRecord> = {}): AgentFactObservationRecord {
  return {
    agentId: 'agent-hub',
    displayName: 'AWS Hub',
    hostIdentifier: 'aws-hub',
    networkZone: 'NETWORK_ZONE_INTERNAL_APP',
    factKey: 'tech.admin_mfa_enabled',
    collectorName: 'aws',
    targetResource: 'account:111',
    collectedAt: new Date().toISOString(),
    evidenceSha256: '',
    value: true,
    ...overrides,
  };
}

test('한 에이전트가 같은 팩트를 여러 대상으로 보고하면 모두 보존·집계된다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-targets-'));
  try {
    const store = new AuditPulseStore(dir);
    store.upsertAgentFactObservation(obs({ targetResource: 'account:111', value: true }));
    store.upsertAgentFactObservation(obs({ targetResource: 'account:222', value: false }));
    store.upsertAgentFactObservation(obs({ targetResource: 'account:333', value: true }));

    const all = store.listAllAgentFactObservations();
    assert.equal(all.length, 3);

    const { factUpdates, summaries } = aggregateAgentFacts(all);
    assert.equal(factUpdates['tech.admin_mfa_enabled'].value, false);
    const s = summaries.find((x) => x.factKey === 'tech.admin_mfa_enabled')!;
    assert.equal(s.contributingCount, 3);
    assert.deepEqual(
      s.weakestAgents.map((w) => w.targetResource),
      ['account:222'],
    );
    assert.deepEqual(
      s.allAgents.map((a) => a.targetResource).sort(),
      ['account:111', 'account:222', 'account:333'],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('같은 대상의 재보고는 덮어쓰고, 고친 대상은 다시 충족으로 집계된다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-targets-'));
  try {
    const store = new AuditPulseStore(dir);
    store.upsertAgentFactObservation(obs({ targetResource: 'account:222', value: false }));
    store.upsertAgentFactObservation(obs({ targetResource: 'account:222', value: true }));
    const all = store.listAllAgentFactObservations();
    assert.equal(all.length, 1);
    assert.equal(aggregateAgentFacts(all).factUpdates['tech.admin_mfa_enabled'].value, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('targetResource가 없으면 호스트 식별자로 구분한다(하위 호환)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-targets-'));
  try {
    const store = new AuditPulseStore(dir);
    store.upsertAgentFactObservation(obs({ targetResource: '', value: true }));
    store.upsertAgentFactObservation(obs({ targetResource: '  ', value: false }));
    assert.equal(store.listAllAgentFactObservations().length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('구 스키마 DB(agent_id, fact_key 키)를 시작 시 target_id 키로 이전하고 값을 보존한다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-targets-'));
  try {
    // 1) 정상 스키마 생성 후 테이블만 구 형태로 되돌린다.
    new AuditPulseStore(dir);
    const raw = new DatabaseSync(path.join(dir, 'auditpulse.db'));
    raw.exec(`
      DROP TABLE agent_latest_facts;
      CREATE TABLE agent_latest_facts (
        agent_id TEXT NOT NULL,
        fact_key TEXT NOT NULL,
        collected_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (agent_id, fact_key)
      );
    `);
    const old = obs({ targetResource: 'bucket-a', value: false });
    const noTarget = obs({ factKey: 'tech.tls_min_version', targetResource: '', hostIdentifier: 'host-1', value: 'TLS_1_2' });
    const ins = raw.prepare('INSERT INTO agent_latest_facts VALUES (?, ?, ?, ?)');
    ins.run(old.agentId, old.factKey, old.collectedAt, JSON.stringify(old));
    ins.run(noTarget.agentId, noTarget.factKey, noTarget.collectedAt, JSON.stringify(noTarget));
    raw.close();

    // 2) 재시작 → 마이그레이션
    const store = new AuditPulseStore(dir);
    const rows = store.listAllAgentFactObservations();
    assert.equal(rows.length, 2);

    // 3) 이전 후에는 같은 에이전트·팩트의 다른 대상이 공존한다.
    store.upsertAgentFactObservation(obs({ targetResource: 'bucket-b', value: true }));
    assert.equal(store.listAllAgentFactObservations().filter((r) => r.factKey === 'tech.admin_mfa_enabled').length, 2);

    // 4) 멱등: 한 번 더 재시작해도 그대로
    const again = new AuditPulseStore(dir);
    assert.equal(again.listAllAgentFactObservations().length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
