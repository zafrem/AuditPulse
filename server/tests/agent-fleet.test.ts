import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditPulseStore } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { AgentManagerCore } from '../src/agentManager.js';
import { filterAgents, sortAgentsAbnormalFirst, summarizeAgentFleet } from '../src/engine/agentFleet.js';
import type { AgentNodeRecord } from '../src/types.js';

function agent(i: number, over: Partial<AgentNodeRecord> = {}): AgentNodeRecord {
  return {
    agentId: `ag-${i}`, hostIdentifier: `host-${i}`, displayName: `Agent ${i}`, agentType: 'AGENT_TYPE_HOST_LINUX',
    networkZone: 'NETWORK_ZONE_INTERNAL_APP', agentVersion: '1', osName: 'linux', osVersion: '6', capabilities: [],
    labels: { env: i % 2 ? 'prod' : 'dev' }, sessionToken: 'secret', healthState: 'AGENT_HEALTH_STATE_ONLINE',
    registeredAt: '', lastHeartbeatAt: `2026-12-18T00:00:${String(i % 60).padStart(2, '0')}.000Z`, lastReportAt: null,
    uptimeSeconds: 0, collectors: [], ...over,
  };
}

test('요약: 상태·유형·라벨별 개수와 오프라인 상위 목록', () => {
  const agents = [
    agent(1), agent(2, { healthState: 'AGENT_HEALTH_STATE_OFFLINE' }), agent(3, { healthState: 'AGENT_HEALTH_STATE_DEGRADED' }),
    agent(4, { agentType: 'AGENT_TYPE_CLOUD_AWS', healthState: 'AGENT_HEALTH_STATE_OFFLINE', labels: { env: 'prod', team: 'pay' } }),
  ];
  const s = summarizeAgentFleet(agents);
  assert.deepEqual([s.total, s.online, s.degraded, s.offline], [4, 1, 1, 2]);
  assert.equal(s.byType.find((t) => t.value === 'AGENT_TYPE_CLOUD_AWS')?.offline, 1);
  assert.equal(s.byLabel.env[0].value, 'prod'); // 오프라인 많은 값 우선
  assert.deepEqual(s.byLabel.team, [{ value: 'pay', count: 1, offline: 1 }]);
  assert.equal(s.offlineTop.length, 2);
  assert.equal(s.offlineTop[0].agentId, 'ag-2', '하트비트가 더 오래된 쪽이 먼저');
});

test('필터·정렬: 검색어·상태·라벨 조합, 이상 우선', () => {
  const agents = [agent(1), agent(2, { healthState: 'AGENT_HEALTH_STATE_OFFLINE' }), agent(3), agent(4, { healthState: 'AGENT_HEALTH_STATE_DEGRADED' })];
  assert.deepEqual(filterAgents(agents, { q: 'AGENT 3' }).map((a) => a.agentId), ['ag-3']);
  assert.deepEqual(filterAgents(agents, { health: 'offline' }).map((a) => a.agentId), ['ag-2']);
  assert.deepEqual(filterAgents(agents, { label: 'env=prod' }).map((a) => a.agentId), ['ag-1', 'ag-3']);
  assert.deepEqual(filterAgents(agents, { q: 'prod', health: 'online' }).map((a) => a.agentId), ['ag-1', 'ag-3']);
  assert.deepEqual(sortAgentsAbnormalFirst(agents).map((a) => a.agentId), ['ag-2', 'ag-4', 'ag-1', 'ag-3']);
});

test('HTTP: GET /agents 는 목록 제한·필터·요약을 주고 세션 토큰은 노출하지 않는다', async () => {
  const { default: express } = await import('express');
  const { createApiRouter } = await import('../src/routes.js');
  const { authenticate, parseApiTokens } = await import('../src/auth.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-fleet-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store, 300);
  const manager = new AgentManagerCore(store, monitor, 'test-secret-token-1234');
  for (let i = 0; i < 30; i += 1) {
    store.upsertAgent(agent(i, { lastHeartbeatAt: new Date().toISOString(), healthState: i < 3 ? 'AGENT_HEALTH_STATE_DEGRADED' : 'AGENT_HEALTH_STATE_ONLINE' }));
  }
  const app = express();
  app.use(express.json());
  app.use('/api/v1', authenticate(parseApiTokens('admin:SYSTEM_ADMIN:admin-token-1234567890')), createApiRouter(store, monitor, manager));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
  const headers = { authorization: 'Bearer admin-token-1234567890' };
  try {
    const r = (await (await fetch(`${base}/agents?agentLimit=5`, { headers })).json()) as {
      agents: Array<Record<string, unknown>>; agentsMatched: number; agentSummary: { total: number; degraded: number };
    };
    assert.equal(r.agents.length, 5);
    assert.equal(r.agentsMatched, 30);
    assert.equal(r.agentSummary.total, 30);
    assert.equal(r.agentSummary.degraded, 3);
    assert.ok(r.agents.every((a) => !('sessionToken' in a)));
    assert.equal(r.agents[0].healthState, 'AGENT_HEALTH_STATE_DEGRADED', '이상 우선 정렬');

    const f = (await (await fetch(`${base}/agents?health=degraded&q=agent`, { headers })).json()) as { agents: unknown[]; agentsMatched: number };
    assert.equal(f.agentsMatched, 3);
    assert.equal((await fetch(`${base}/agents?health=bogus`, { headers })).status, 400);
    assert.equal((await fetch(`${base}/agents?agentLimit=0`, { headers })).status, 400);
    assert.equal((await fetch(`${base}/agents?topN=999`, { headers })).status, 400);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
