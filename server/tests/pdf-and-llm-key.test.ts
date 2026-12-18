import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditPulseStore } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { seedDemoData } from '../src/engine/demoData.js';
import { isEncryptedString } from '../src/engine/crypto.js';
import {
  clearLlmApiKey,
  getLlmApiKeyStatus,
  loadLlmSettings,
  resolveLlmApiKey,
  saveLlmApiKey,
  saveLlmSettings,
} from '../src/engine/llm.js';
import {
  generateClaudeReportAnalysis,
  loadReportAnalysis,
  saveReportAnalysis,
} from '../src/engine/reportAnalysis.js';
import { generatePdfReport } from '../src/reports/pdf.js';

test('Claude API key is stored encrypted in meta_state, masked in status, and cleared on reset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-llmkey-'));
  const prevEnv = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const store = new AuditPulseStore(dir);
    loadLlmSettings(store);

    assert.equal(getLlmApiKeyStatus(store).configured, false);
    assert.equal(getLlmApiKeyStatus(store).source, 'NONE');

    const secretKey = 'sk-ant-api03-very-secret-test-key-987654';
    saveLlmApiKey(store, secretKey);

    const rawStored = store.getMeta('llm_api_key_enc', '');
    assert.ok(isEncryptedString(rawStored), 'API 키는 APENC1로 암호화 저장되어야 함');
    assert.equal(rawStored.includes(secretKey), false, '평문 키가 DB에 저장되면 안 됨');

    const status = getLlmApiKeyStatus(store);
    assert.equal(status.configured, true);
    assert.equal(status.source, 'STORED_ENCRYPTED');
    assert.equal(status.masked, 'sk-a****7654');
    assert.equal(resolveLlmApiKey(store).key, secretKey);

    clearLlmApiKey(store);
    assert.equal(getLlmApiKeyStatus(store).configured, false);

    saveLlmApiKey(store, secretKey);
    store.resetAllOperationalData();
    assert.equal(store.getMeta('llm_api_key_enc', ''), '');
  } finally {
    if (prevEnv !== undefined) process.env.ANTHROPIC_API_KEY = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude report analysis strips company name and PDF renders cleanly with analysis + 7-day delta', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-pdf-'));
  const fwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-pdf-fw-'));
  const prevEnv = process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    const store = new AuditPulseStore(dir);
    loadLlmSettings(store);
    const monitor = new ContinuousMonitor(store, 300);
    const seeded = await seedDemoData(store, monitor, 'TEST_ADMIN', { frameworksDir: fwDir });
    const run = seeded.evaluation;

    // allowCompanyData 꺼져 있으면 409 거부
    saveLlmApiKey(store, 'sk-ant-test-key-1234567890');
    saveLlmSettings(store, { enabled: true, allowCompanyData: false });
    const blocked = await generateClaudeReportAnalysis(run, store.getPeriodDelta(7), []);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) assert.equal(blocked.status, 409);

    // allowCompanyData 켜고 mock fetch로 회사명 미전송 확인
    saveLlmSettings(store, { enabled: true, allowCompanyData: true });
    let capturedBody = '';
    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBody = String(init?.body ?? '');
      return new Response(
        JSON.stringify({
          id: 'msg_test',
          type: 'message',
          role: 'assistant',
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                summary: '지난 7일간 준수율이 4.2%p 상승했습니다. 다만 미충족 핵심 통제항목의 조기 보완이 필요합니다.',
                keyRisks: ['Critical 미충족 통제항목 잔존', '판정 불가(UNKNOWN) 항목 입력 지연'],
                recommendations: ['미충족 항목 우선 조치 및 증적 등록', '에이전트 미연결 시스템 연동 확대'],
              }),
            },
          ],
          model: 'claude-test',
          stop_reason: 'end_turn',
          usage: { input_tokens: 120, output_tokens: 80 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const gen = await generateClaudeReportAnalysis(run, store.getPeriodDelta(7), [{ shortName: 'ISMS-P', complianceRate: 71, delta: 4.2 }], {
      fetchImpl: mockFetch,
    });
    assert.equal(gen.ok, true);
    assert.equal(capturedBody.includes(run.companyName), false, '회사명은 Claude API로 전송되면 안 됨');
    if (!gen.ok) return;

    const saved = saveReportAnalysis(store, run.id, { ...gen.value, source: 'CLAUDE' }, 'admin');
    assert.equal(loadReportAnalysis(store, run.id)?.source, 'CLAUDE');

    const pdfBuf = await generatePdfReport(run, store.getLawBaselines(), undefined, {
      analysis: saved,
      weeklyDelta: store.getPeriodDelta(7),
      frameworks: [
        { id: 'isms-p', shortName: 'ISMS-P', name: 'ISMS-P', jurisdiction: 'KR', complianceRate: 71, passCount: 68, warnCount: 3, failCount: 8, unknownCount: 21, delta: 4.2 },
        { id: 'pci-dss', shortName: 'PCI-DSS', name: 'PCI-DSS v4.0', jurisdiction: 'GLOBAL', complianceRate: 16.7, passCount: 2, warnCount: 0, failCount: 10, unknownCount: 0, delta: 2.9 },
      ],
    });
    assert.ok(pdfBuf.subarray(0, 5).toString('ascii') === '%PDF-');
    assert.ok(pdfBuf.length > 5000);
  } finally {
    if (prevEnv !== undefined) process.env.ANTHROPIC_API_KEY = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fwDir, { recursive: true, force: true });
  }
});
