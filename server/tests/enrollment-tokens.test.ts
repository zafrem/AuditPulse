import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditPulseStore } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { AgentManagerCore } from '../src/agentManager.js';
import { generateGroupToken, hashToken, looksLikeGroupToken, validateEnrollmentTokenInput } from '../src/engine/enrollmentTokens.js';

const GLOBAL = 'global-secret-token-1234';

test('입력 검증: 이름·라벨 키/값·개수·만료일', () => {
  assert.equal(validateEnrollmentTokenInput({ name: '' }).ok, false);
  assert.equal(validateEnrollmentTokenInput({ name: 'x'.repeat(81) }).ok, false);
  assert.equal(validateEnrollmentTokenInput({ name: 'a', labels: { Env: 'prod' } }).ok, false, '대문자 키 거부');
  assert.equal(validateEnrollmentTokenInput({ name: 'a', labels: { env: 'a;b' } }).ok, false, '허용 문자 외 거부');
  assert.equal(validateEnrollmentTokenInput({ name: 'a', labels: { env: 1 } }).ok, false);
  assert.equal(validateEnrollmentTokenInput({ name: 'a', labels: ['x'] }).ok, false);
  assert.equal(validateEnrollmentTokenInput({ name: 'a', labels: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v'])) }).ok, false);
  assert.equal(validateEnrollmentTokenInput({ name: 'a', expiresInDays: 0 }).ok, false);
  assert.equal(validateEnrollmentTokenInput({ name: 'a', expiresInDays: 400 }).ok, false);
  const ok = validateEnrollmentTokenInput({ name: '결제팀 운영', labels: { env: 'prod', team: '결제팀' }, expiresInDays: 30 });
  assert.ok(ok.ok && ok.value.expiresAt && ok.value.labels.team === '결제팀');
  const t = generateGroupToken();
  assert.ok(looksLikeGroupToken(t));
  assert.notEqual(generateGroupToken(), t);
  assert.equal(hashToken(t).length, 64);
});

function reg(manager: AgentManagerCore, token: string, host: string, labels: Record<string, string> = {}) {
  return manager.handleRegisterAgent({
    enrollment_token: token, host_identifier: host, display_name: host, agent_type: 'AGENT_TYPE_HOST_LINUX',
    network_zone: 'NETWORK_ZONE_INTERNAL_APP', agent_version: '0.1.0', os_name: 'linux', os_version: '6', capabilities: [], labels,
  });
}

test('HTTP: 토큰 발급 → 등록 시 라벨 자동 부여(에이전트가 주장한 값보다 우선) → 폐기 후 등록 거부', async () => {
  const { default: express } = await import('express');
  const { createApiRouter } = await import('../src/routes.js');
  const { authenticate, parseApiTokens } = await import('../src/auth.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-enroll-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store, 300);
  const manager = new AgentManagerCore(store, monitor, GLOBAL);
  const app = express();
  app.use(express.json());
  app.use(
    '/api/v1',
    authenticate(parseApiTokens('admin:SYSTEM_ADMIN:admin-token-1234567890,comp:COMPLIANCE_ADMIN:comp-token-1234567890,aud:AUDITOR:aud-token-1234567890')),
    createApiRouter(store, monitor, manager),
  );
  const server = await new Promise<ReturnType<typeof app.listen>>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
  const H = (t: string) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });
  const admin = H('admin-token-1234567890');
  try {
    // 권한: 발급은 SYSTEM_ADMIN만, 조회는 COMPLIANCE까지, AUDITOR 불가
    const body = JSON.stringify({ name: '결제팀 prod', labels: { env: 'prod', team: '결제팀' }, expiresInDays: 30 });
    assert.equal((await fetch(`${base}/agents/enrollment-tokens`, { method: 'POST', headers: H('comp-token-1234567890'), body })).status, 403);
    assert.equal((await fetch(`${base}/agents/enrollment-tokens`, { headers: H('aud-token-1234567890') })).status, 403);
    assert.equal((await fetch(`${base}/agents/enrollment-tokens`, { method: 'POST', headers: admin, body: JSON.stringify({ name: '' }) })).status, 400);

    const created = await fetch(`${base}/agents/enrollment-tokens`, { method: 'POST', headers: admin, body });
    assert.equal(created.status, 201);
    assert.equal(created.headers.get('cache-control'), 'no-store');
    const { token, record } = (await created.json()) as { token: string; record: { id: string; labels: Record<string, string> } };
    assert.ok(looksLikeGroupToken(token));

    // 목록에는 원문·해시가 없다
    const listText = await (await fetch(`${base}/agents/enrollment-tokens`, { headers: H('comp-token-1234567890') })).text();
    assert.ok(!listText.includes(token) && !listText.includes(hashToken(token)));
    assert.ok(listText.includes(record.id));

    // 등록: 에이전트가 env=dev라고 주장해도 서버 라벨(prod)이 이긴다
    const r1 = reg(manager, token, 'host-a', { env: 'dev', region: 'ap-northeast-2' });
    const a = store.getAgentById(r1.agent_id)!;
    assert.deepEqual(a.labels, { env: 'prod', region: 'ap-northeast-2', team: '결제팀' });
    reg(manager, token, 'host-b');
    const used = store.listEnrollmentTokens().find((t) => t.id === record.id)!;
    assert.equal(used.useCount, 2);
    assert.ok(used.lastUsedAt);

    // 전역 토큰은 라벨을 건드리지 않는다
    assert.deepEqual(store.getAgentById(reg(manager, GLOBAL, 'host-c', { env: 'dev' }).agent_id)!.labels, { env: 'dev' });
    // 엉뚱한 토큰은 거부
    assert.throws(() => reg(manager, 'apgt_' + 'x'.repeat(43), 'host-d'), /Enrollment Token/);
    assert.throws(() => reg(manager, 'nope', 'host-d'), /Enrollment Token/);

    // 폐기 후 신규 등록 차단, 이미 등록된 에이전트의 세션은 유지
    assert.equal((await fetch(`${base}/agents/enrollment-tokens/${record.id}`, { method: 'DELETE', headers: H('comp-token-1234567890') })).status, 403);
    assert.equal((await fetch(`${base}/agents/enrollment-tokens/${record.id}`, { method: 'DELETE', headers: admin })).status, 200);
    assert.equal((await fetch(`${base}/agents/enrollment-tokens/${record.id}`, { method: 'DELETE', headers: admin })).status, 404);
    assert.throws(() => reg(manager, token, 'host-e'), /Enrollment Token/);
    assert.ok(store.getAgentById(r1.agent_id));

    // 감사 로그에는 원문이 남지 않는다
    const logs = JSON.stringify(store.getAuditLogs(500));
    assert.ok(logs.includes('ENROLLMENT_TOKEN_CREATED') && !logs.includes(token));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('만료된 토큰은 등록할 수 없다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-enroll-exp-'));
  try {
    const store = new AuditPulseStore(dir);
    const manager = new AgentManagerCore(store, new ContinuousMonitor(store, 300), GLOBAL);
    const token = generateGroupToken();
    store.createEnrollmentToken({ id: 'etk-1', name: 'old', tokenSha256: hashToken(token), labels: {}, createdBy: 't', expiresAt: new Date(Date.now() - 1000).toISOString() });
    assert.throws(() => reg(manager, token, 'h'), /Enrollment Token/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
