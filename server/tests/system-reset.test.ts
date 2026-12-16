import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { AuditPulseStore } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { createApiRouter } from '../src/routes.js';
import { authenticate, parseApiTokens } from '../src/auth.js';
import { verifyAuditExport } from '../src/auditExport.js';
import { BLANK_COMPANY_NAME, DEMO_COMPANY_NAME, resetSystemData, seedDemoData } from '../src/engine/demoData.js';

function createTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('seedDemoData populates full demo dataset and resetSystemData wipes all operational data cleanly', async () => {
  const dataDir = createTempDir('auditpulse-reset-data-');
  const fwDir = createTempDir('auditpulse-reset-fw-');

  try {
    const store = new AuditPulseStore(dataDir);
    const monitor = new ContinuousMonitor(store, 300);

    // 1. 데모 데이터 적재 검증
    const seeded = await seedDemoData(store, monitor, 'TEST_ADMIN', { frameworksDir: fwDir });
    assert.equal(seeded.seeded, true);
    assert.equal(seeded.summary.companyName, DEMO_COMPANY_NAME);
    assert.ok(seeded.summary.complianceRate >= 80 && seeded.summary.complianceRate <= 95, `데모 준수율이 현실적 범위(80~95%)여야 함 (actual=${seeded.summary.complianceRate})`);
    assert.ok(seeded.summary.evidencesCount >= 60, '핵심+확장 ISMS-P 데모 증적이 충분히 적재되어야 함');
    assert.equal(seeded.summary.inventoryCount, 4);
    assert.equal(seeded.summary.agentsCount, 3);
    assert.equal(seeded.summary.policiesCount, 3);
    assert.equal(seeded.summary.architectureRequestsCount, 3);
    assert.ok(store.listEvaluationRuns(10).length >= 2, '추이 스파크라인용 2회 이상 평가가 저장되어야 함');
    assert.ok(store.listActionItems().length > 0, '미충족/만료임박 개선 과제가 생성되어야 함');
    assert.ok(fs.existsSync(path.join(fwDir, 'internal-policy', 'framework.json')), 'internal-policy 팩이 생성되어야 함');
    assert.ok(fs.readdirSync(store.evidenceDir).length >= 60, '암호화된 증적 파일이 존재해야 함');

    // 감사 로그 해시 체인 정상 확인
    const auditInfo = store.getAuditExportInfo();
    assert.equal(auditInfo.mode, 'file');
    assert.equal(verifyAuditExport(auditInfo.file).ok, true);

    // 2. 전체 데이터 초기화 실행
    const reset = resetSystemData(store, monitor, 'TEST_ADMIN', { frameworksDir: fwDir });
    assert.equal(reset.reset, true);
    assert.equal(reset.evaluation, null);
    assert.equal(reset.removedInternalPolicyPack, true);
    assert.equal(reset.posture.companyName, BLANK_COMPANY_NAME);
    assert.equal(Object.keys(reset.posture.evidences).length, 0);

    // 모든 팩트 값이 null인지 확인
    const nonNullFacts = Object.entries(reset.posture.facts).filter(([, entry]) => entry.value !== null);
    assert.equal(nonNullFacts.length, 0, '초기화 후 모든 정형 팩트 값은 null이어야 함');

    // 모든 운영 테이블 비워졌는지 확인
    assert.equal(store.getLatestEvaluationRun(), null);
    assert.equal(store.listEvaluationRuns(10).length, 0);
    assert.equal(store.listEvidenceItems().length, 0);
    assert.equal(store.listInventory().length, 0);
    assert.equal(store.listAgents().length, 0);
    assert.equal(store.listAgentReports(10).length, 0);
    assert.equal(store.listAllAgentFactObservations().length, 0);
    assert.equal(store.listPolicyDocuments().length, 0);
    assert.equal(store.listArchitectureRequests().length, 0);
    assert.equal(store.listActionItems().length, 0);
    assert.equal(store.listNotificationDeliveries(10).length, 0);
    assert.equal(fs.readdirSync(store.evidenceDir).length, 0, '암호화 증적 실물 파일도 모두 삭제되어야 함');
    assert.equal(fs.existsSync(path.join(fwDir, 'internal-policy')), false, 'internal-policy 디렉토리도 삭제되어야 함');

    // 내장 규칙셋과 법령 기준선은 유지되어야 함
    assert.ok(store.getAllRules().length >= 30);
    assert.ok(store.getLawBaselines().length >= 3);

    // 감사 로그는 SYSTEM_DATA_RESET 1건만 남고 해시 체인이 유효해야 함
    const logsAfterReset = store.getAuditLogs(20);
    assert.equal(logsAfterReset.length, 1);
    assert.equal(logsAfterReset[0].action, 'SYSTEM_DATA_RESET');
    const verifyAfterReset = verifyAuditExport(auditInfo.file);
    assert.equal(verifyAfterReset.ok, true, '초기화 후에도 감사 로그 해시 체인이 유효해야 함');
    assert.equal(verifyAfterReset.lines, 1);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(fwDir, { recursive: true, force: true });
  }
});

test('POST /api/v1/system/reset requires confirmation token and blocks non-admin', async () => {
  const dataDir = createTempDir('auditpulse-reset-api-');
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'test';
  const adminToken = 'admin-secret-token-123456';
  const auditorToken = 'auditor-secret-token-123456';
  const authConfig = parseApiTokens(`Admin:SYSTEM_ADMIN:${adminToken},Aud:AUDITOR:${auditorToken}`);

  const store = new AuditPulseStore(dataDir);
  const monitor = new ContinuousMonitor(store, 300);
  const app = express();
  app.use(express.json());
  app.use('/api/v1', authenticate(authConfig), createApiRouter(store, monitor));

  const server = await new Promise<import('node:http').Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const addr = server.address() as { port: number };
  const baseUrl = `http://127.0.0.1:${addr.port}/api/v1`;

  try {
    // 1. AUDITOR 역할은 403 차단
    const resForbidden = await fetch(`${baseUrl}/system/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auditorToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'RESET_ALL_DATA' }),
    });
    assert.equal(resForbidden.status, 403);

    // 2. 확인 토큰 누락 시 400 차단
    const resBadConfirm = await fetch(`${baseUrl}/system/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'WRONG' }),
    });
    assert.equal(resBadConfirm.status, 400);

    // 3. 정상 확인 토큰으로 초기화 성공
    const resOk = await fetch(`${baseUrl}/system/reset`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'RESET_ALL_DATA' }),
    });
    assert.equal(resOk.status, 200);
    const body = (await resOk.json()) as { reset: boolean; posture: { companyName: string }; evaluation: null };
    assert.equal(body.reset, true);
    assert.equal(body.posture.companyName, BLANK_COMPANY_NAME);
    assert.equal(body.evaluation, null);

    // 4. 데모 데이터 적재 API 성공 확인 (AUDITOR는 403)
    const resDemoForbidden = await fetch(`${baseUrl}/system/load-demo`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${auditorToken}` },
    });
    assert.equal(resDemoForbidden.status, 403);

    const resDemoOk = await fetch(`${baseUrl}/system/load-demo`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    assert.equal(resDemoOk.status, 200);
    const demoBody = (await resDemoOk.json()) as { seeded: boolean; summary: { companyName: string } };
    assert.equal(demoBody.seeded, true);
    assert.equal(demoBody.summary.companyName, DEMO_COMPANY_NAME);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (prevEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prevEnv;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
