import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditPulseStore } from '../src/db.js';
import {
  buildArchitectureAggregation,
  createArchitectureRequestRecord,
  generateArchitectureMarkdownReport,
  validateArchitectureRequestInput,
  validateArchitectureSubmission,
} from '../src/engine/architecture.js';

test('도메인팀 아키텍처·개인정보 흐름 요청 발행, 제출, 취합 집계, 경고 탐지 및 Mermaid/Markdown 보고서 생성', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-arch-'));
  try {
    const store = new AuditPulseStore(dir);

    // 1. 잘못된 요청 입력 차단
    const badReq = validateArchitectureRequestInput({ title: 'a', domainTeam: '', dueDate: 'invalid' });
    assert.equal(badReq.ok, false);

    // 2. 정상 요청 2건 생성 (1건은 기한 초과 미제출, 1건은 도메인팀 제출)
    const req1Parsed = validateArchitectureRequestInput({
      title: '결제 도메인 아키텍처 및 개인정보 흐름 확인',
      domainTeam: '결제팀',
      owner: '김결제',
      dueDate: '2026-12-30',
      targetFrameworks: ['isms-p', 'pci-dss'],
      requestNote: 'PG 연동 및 개인정보 저장 암호화 여부 확인',
    });
    assert.equal(req1Parsed.ok, true);
    const req1 = createArchitectureRequestRecord(req1Parsed.value, '보안관리자', '2026-12-16T00:00:00.000Z');
    store.upsertArchitectureRequest(req1);

    const req2Parsed = validateArchitectureRequestInput({
      title: '마케팅 CRM 데이터 흐름 확인',
      domainTeam: '마케팅팀',
      owner: '이마케팅',
      dueDate: '2026-12-01', // 기한 초과
      targetFrameworks: ['isms-p'],
    });
    assert.equal(req2Parsed.ok, true);
    const req2 = createArchitectureRequestRecord(req2Parsed.value, '보안관리자', '2026-12-01T00:00:00.000Z');
    store.upsertArchitectureRequest(req2);

    // 3. 도메인팀(결제팀) 정형 제출 (미암호화 PII DB + 국외이전 흐름 + 미검토 수탁사 포함)
    const subParsed = validateArchitectureSubmission(
      {
        serviceName: '결제 플랫폼',
        inCertificationScope: true,
        networkZone: 'PRIVATE_VPC',
        ciaRating: { confidentiality: 3, integrity: 3, availability: 3 },
        components: [
          { name: 'Billing API', role: 'API', techStack: 'Node.js', storesPersonalData: false, encryptedAtRest: true },
          { name: 'Billing DB', role: 'DB', techStack: 'PostgreSQL', storesPersonalData: true, encryptedAtRest: false },
        ],
        dataFlows: [
          {
            source: 'Billing API',
            target: 'Global CRM',
            protocol: 'HTTPS/TLS 1.3',
            dataTypes: ['이메일', '결제이력'],
            containsPersonalData: true,
            legalBasis: 'ENTRUSTMENT',
            crossBorder: true,
            retentionPeriod: '5년',
          },
        ],
        externalVendors: [
          {
            vendorName: 'Global CRM Inc.',
            purpose: '결제 영수증 메일 발송',
            dataShared: '이메일',
            contractReviewed: false,
            crossBorderCountry: '미국',
          },
        ],
        diagramNotes: 'DB 암호화는 다음 스프린트 적용 예정',
      },
      '김결제',
      '2026-12-16T02:00:00.000Z',
    );
    assert.equal(subParsed.ok, true);

    store.upsertArchitectureRequest({
      ...req1,
      status: 'SUBMITTED',
      updatedAt: '2026-12-16T02:00:00.000Z',
      submission: subParsed.value,
    });

    const all = store.listArchitectureRequests();
    const agg = buildArchitectureAggregation(all, new Date('2026-12-16T12:00:00.000Z'));

    assert.equal(agg.summary.totalRequests, 2);
    assert.equal(agg.summary.submittedCount, 1);
    assert.equal(agg.summary.requestedCount, 1);
    assert.equal(agg.summary.overdueCount, 1);
    assert.equal(agg.summary.responseRate, 50);
    assert.equal(agg.summary.piiComponents, 1);
    assert.equal(agg.summary.unencryptedPiiComponents, 1);
    assert.equal(agg.summary.crossBorderFlows, 1);
    assert.equal(agg.summary.unreviewedVendorContracts, 1);
    assert.equal(agg.alerts.length, 4);

    assert.ok(agg.mermaidDiagram.includes('flowchart LR'));
    assert.ok(agg.mermaidDiagram.includes('결제팀'));
    assert.ok(agg.mermaidDiagram.includes('국외이전'));

    const md = generateArchitectureMarkdownReport(agg, all);
    assert.ok(md.includes('전사 아키텍처 · 개인정보 흐름 취합 보고서'));
    assert.ok(md.includes('Global CRM Inc.'));
    assert.ok(md.includes('```mermaid'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('REST: 도메인팀(DOMAIN_OWNER)은 아키텍처 제출 가능·승인 불가(403), 보안팀 승인 시 인벤토리 자동 반영', async () => {
  const { createApp } = await import('../src/index.js');
  const prevTokens = process.env.AUDITPULSE_API_TOKENS;
  process.env.AUDITPULSE_API_TOKENS =
    'sec:COMPLIANCE_ADMIN:sec-token-0123456789,dev:DOMAIN_OWNER:dev-token-0123456789';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-arch-api-'));
  try {
    const { app, store, monitor } = createApp(dir);
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
      const H = (tok: string) => ({ Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' });

      // 1. 보안팀 요청 발행
      const createRes = await fetch(`${base}/architecture/requests`, {
        method: 'POST',
        headers: H('sec-token-0123456789'),
        body: JSON.stringify({
          title: '회원 서비스 아키텍처 확인',
          domainTeam: '회원팀',
          owner: '박회원',
          dueDate: '2026-12-30',
          targetFrameworks: ['isms-p', 'iso27001'],
        }),
      });
      assert.equal(createRes.status, 201);
      const created = (await createRes.json()) as { request: { id: string } };
      const reqId = created.request.id;

      // 2. 도메인팀(DOMAIN_OWNER) 제출 성공
      const subRes = await fetch(`${base}/architecture/requests/${reqId}/submit`, {
        method: 'POST',
        headers: H('dev-token-0123456789'),
        body: JSON.stringify({
          serviceName: 'Member Core',
          inCertificationScope: true,
          networkZone: 'PRIVATE_VPC',
          ciaRating: { confidentiality: 3, integrity: 3, availability: 2 },
          components: [
            { name: 'Member DB', role: 'DB', techStack: 'PostgreSQL', storesPersonalData: true, encryptedAtRest: true },
          ],
          dataFlows: [],
          externalVendors: [],
          diagramNotes: '',
        }),
      });
      assert.equal(subRes.status, 200);

      // 3. 도메인팀은 자체 승인 불가 (403)
      const forbiddenReview = await fetch(`${base}/architecture/requests/${reqId}/review`, {
        method: 'POST',
        headers: H('dev-token-0123456789'),
        body: JSON.stringify({ decision: 'APPROVE' }),
      });
      assert.equal(forbiddenReview.status, 403);

      // 4. 보안팀 승인 시 인벤토리 자동 반영
      const approveRes = await fetch(`${base}/architecture/requests/${reqId}/review`, {
        method: 'POST',
        headers: H('sec-token-0123456789'),
        body: JSON.stringify({ decision: 'APPROVE', note: '확인 완료', syncToInventory: true }),
      });
      assert.equal(approveRes.status, 200);
      const approved = (await approveRes.json()) as {
        request: { status: string };
        syncedInventoryCount: number;
      };
      assert.equal(approved.request.status, 'APPROVED');
      assert.equal(approved.syncedInventoryCount, 1);
      assert.ok(store.listInventory().some((s) => s.name === 'Member Core-Member DB' && s.hasPersonalData));
    } finally {
      server.close();
      monitor.stop?.();
    }
  } finally {
    if (prevTokens === undefined) delete process.env.AUDITPULSE_API_TOKENS;
    else process.env.AUDITPULSE_API_TOKENS = prevTokens;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
