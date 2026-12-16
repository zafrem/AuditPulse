import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditPulseStore } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { evaluateFrameworkFromRun, listFrameworkPacks } from '../src/engine/frameworks.js';
import {
  evaluateMappedPolicy,
  mapInternalPolicyClauses,
  publishInternalPolicyFrameworkPack,
  redactSensitivePolicyText,
  SAMPLE_INTERNAL_POLICY_NAME,
  SAMPLE_INTERNAL_POLICY_TEXT,
  sanitizePolicyClauses,
} from '../src/engine/policyMapper.js';
import {
  analyzePolicyPortfolio,
  buildPolicyDocumentFromInput,
  generatePolicyPortfolioMarkdownReport,
  publishPortfolioFrameworkPack,
  runLlmPolicyPortfolioReview,
  SAMPLE_POLICY_SUITE,
} from '../src/engine/policyPortfolio.js';

test('휴리스틱 정책 해석기가 사내 강화 기준(12시간 퇴사자 회수, 60일 키교체, TLS 1.3)을 추출하고 결정론적으로 대조한다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-pm-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store);
  const run = monitor.executeEvaluation('INITIAL', 'tester');
  const rules = store.getAllRules();

  const { clauses, interpreterMode } = await mapInternalPolicyClauses(SAMPLE_INTERNAL_POLICY_TEXT, rules, {
    useLlm: false,
  });
  assert.equal(interpreterMode, 'HEURISTIC');
  assert.equal(clauses.length, 11);

  // 퇴사자 회수 12시간(기본 24시간보다 강화) -> 초기 기본값은 24시간이므로 사내 정책 기준에서는 FAIL이어야 함
  const analysis = evaluateMappedPolicy({
    policyName: SAMPLE_INTERNAL_POLICY_NAME,
    policyText: SAMPLE_INTERNAL_POLICY_TEXT,
    interpreterMode,
    clauses,
    posture: store.getCurrentPosture(),
    latestRun: run,
    rules,
    frameworkPacks: listFrameworkPacks(),
  });

  const revokeClause = analysis.clauses.find((c) => c.condition?.fact === 'tech.terminated_account_revoked_within_hours');
  assert.ok(revokeClause);
  assert.equal(revokeClause.strictness, 'STRICTER');
  assert.equal(revokeClause.condition?.value, 12);
  assert.equal(revokeClause.status, 'FAIL'); // 현재값 24h > 사내 기준 12h

  const mfaClause = analysis.clauses.find((c) => c.condition?.fact === 'tech.admin_mfa_enabled');
  assert.equal(mfaClause?.status, 'PASS');

  assert.ok(analysis.summary.stricterCount >= 3);
  assert.ok(analysis.frameworkComparison.length >= 3);
  assert.ok(analysis.missingRecommendations.length > 0);

  // 프레임워크 팩으로 임시 디렉터리에 등록 및 재로드 확인
  const fwTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-fw-pub-'));
  const pub = publishInternalPolicyFrameworkPack(analysis, fwTmp);
  assert.equal(pub.controlCount, 11);
  assert.ok(pub.mappedRuleCount >= 10);

  const loaded = listFrameworkPacks(fwTmp);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].manifest.id, 'internal-policy');
  assert.equal(loaded[0].controls.length, 11);
  assert.ok(loaded[0].conditions, 'conditions.json이 함께 저장·로드되어야 함');

  // 대시보드 멀티 프레임워크 투영 시에도 사내 강화 임계치(12시간)가 유실되지 않고 FAIL로 판정되어야 함
  const fwView = evaluateFrameworkFromRun(loaded[0], run, store.getCurrentPosture());
  const fwRevoke = fwView.controls.find((c) => c.code === revokeClause.clauseId);
  assert.equal(fwRevoke?.status, 'FAIL');

  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(fwTmp, { recursive: true, force: true });
});

test('사내 정책 대조는 오래된(stale) 자동 수집 팩트를 UNKNOWN으로 처리하고, 수동 편집 입력을 스키마 검증한다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-pm-stale-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store);
  const run = monitor.executeEvaluation('INITIAL', 'tester');
  const rules = store.getAllRules();

  const posture = store.getCurrentPosture();
  const stalePosture = {
    ...posture,
    facts: {
      ...posture.facts,
      'tech.admin_mfa_enabled': {
        value: true,
        source: 'AGENT_GRPC' as const,
        collectedAt: '2020-01-01T00:00:00.000Z',
      },
    },
  };

  const analysis = evaluateMappedPolicy({
    policyName: '신선도 테스트 정책',
    policyText: '1. 관리자 MFA 적용',
    interpreterMode: 'HEURISTIC',
    clauses: [
      {
        clauseId: 'POL-01',
        title: '관리자 MFA',
        text: '관리자 MFA 필수',
        mappedBy: 'HEURISTIC',
        condition: { fact: 'tech.admin_mfa_enabled', op: '==', value: true },
        matchedRuleIds: ['RULE-TECH-001'],
        strictness: 'ALIGNED',
        rationale: 'test',
      },
    ],
    posture: stalePosture,
    latestRun: run,
    rules,
    frameworkPacks: listFrameworkPacks(),
    referenceDate: new Date('2026-12-16T00:00:00.000Z'),
  });
  assert.equal(analysis.clauses[0].status, 'UNKNOWN');

  // 수동 편집 입력 검증: 존재하지 않는 팩트 키 거부 및 미존재 ruleId 제거
  const validIds = new Set(rules.filter((r) => r.status === 'ACTIVE').map((r) => r.ruleId));
  const bad = sanitizePolicyClauses(
    [
      {
        clauseId: 'POL-01',
        title: '잘못된 조건',
        text: 'bad',
        condition: { fact: 'fake.nonexistent', op: '==', value: true },
        matchedRuleIds: ['RULE-FAKE-1'],
      },
    ],
    validIds,
  );
  assert.ok(bad.errors.length > 0);

  const ok = sanitizePolicyClauses(
    [
      {
        clauseId: 'POL-01',
        title: '유효 조건',
        text: 'ok',
        condition: { fact: 'tech.password_min_length', op: '>=', value: 12 },
        matchedRuleIds: ['RULE-TECH-002', 'RULE-FAKE-1'],
        strictness: 'STRICTER',
      },
    ],
    validIds,
  );
  assert.equal(ok.errors.length, 0);
  assert.deepEqual(ok.clauses[0].matchedRuleIds, ['RULE-TECH-002']);

  // 연계 규칙 기반 판정에서 WARN은 충족(준수율 포함·failCount 미포함), N/A는 분모 제외 확인
  const fakeRun = {
    ...run,
    results: [
      { ...run.results[0], ruleId: 'RULE-WARN-1', status: 'WARN' as const },
      { ...run.results[0], ruleId: 'RULE-NA-1', status: 'N/A' as const },
    ],
  };
  const warnNaAnalysis = evaluateMappedPolicy({
    policyName: 'WARN/NA 산식 일관성 테스트',
    policyText: '1. 경고\n2. 해당없음',
    interpreterMode: 'HEURISTIC',
    clauses: [
      {
        clauseId: 'POL-01',
        title: '증적 만료 임박 연계',
        text: 'warn',
        mappedBy: 'MANUAL',
        condition: null,
        matchedRuleIds: ['RULE-WARN-1'],
        strictness: 'ALIGNED',
        rationale: 'test',
      },
      {
        clauseId: 'POL-02',
        title: '적용 제외 연계',
        text: 'na',
        mappedBy: 'MANUAL',
        condition: null,
        matchedRuleIds: ['RULE-NA-1'],
        strictness: 'ALIGNED',
        rationale: 'test',
      },
    ],
    posture,
    latestRun: fakeRun,
    rules,
    frameworkPacks: listFrameworkPacks(),
  });
  assert.equal(warnNaAnalysis.clauses[0].status, 'WARN');
  assert.equal(warnNaAnalysis.clauses[1].status, 'N/A');
  assert.equal(warnNaAnalysis.summary.failCount, 0);
  assert.equal(warnNaAnalysis.summary.complianceRate, 100);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('Claude LLM 해석 결과에서 스키마·규칙에 없는 환각 키를 제거하고 유효한 매핑만 반영한다', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-pm-llm-'));
  const store = new AuditPulseStore(dir);
  const rules = store.getAllRules();

  const text = `
1. 관리자 계정은 MFA를 의무화한다.
2. 사내 특수 규정은 알 수 없는 키로 테스트한다.
`;

  const { clauses, interpreterMode } = await mapInternalPolicyClauses(text, rules, {
    useLlm: true,
    askJsonImpl: async () => ({
      mappings: [
        {
          clauseId: 'POL-01',
          condition: { fact: 'tech.admin_mfa_enabled', op: '==', value: true },
          matchedRuleIds: ['RULE-TECH-001', 'RULE-FAKE-999'],
          strictness: 'ALIGNED',
          rationale: 'LLM이 관리자 MFA로 해석',
        },
        {
          clauseId: 'POL-02',
          condition: { fact: 'nonexistent.hallucinated_fact', op: '==', value: true },
          matchedRuleIds: ['RULE-FAKE-888'],
          strictness: 'CUSTOM',
          rationale: '환각 테스트',
        },
      ],
    }),
  });

  assert.equal(interpreterMode, 'HYBRID');
  assert.equal(clauses[0].mappedBy, 'CLAUDE_LLM');
  assert.deepEqual(clauses[0].matchedRuleIds, ['RULE-TECH-001']); // RULE-FAKE-999 제거됨
  assert.equal(clauses[1].condition, null); // 환각 팩트 차단 → 휴리스틱 폴백(UNMAPPED)
  assert.equal(clauses[1].mappedBy, 'UNMAPPED');

  fs.rmSync(dir, { recursive: true, force: true });
});

test('다중 사규 임포트: 사규 간 충돌(8자 vs 12자, 365일 vs 90일), 법령 미달, 구법령 인용, 통합 팩 등록 및 LLM 심층 분석 검증', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-pm-port-'));
  const fwTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-pm-port-fw-'));
  try {
    const store = new AuditPulseStore(dir);
    const monitor = new ContinuousMonitor(store);
    const run = monitor.executeEvaluation('INITIAL', 'tester');
    const rules = store.getAllRules();

    // 샘플 사규 3종 임포트 (정보보호 기본규정 + 개인정보 내부관리계획 + 클라우드 보안세칙)
    for (const s of SAMPLE_POLICY_SUITE) {
      const doc = await buildPolicyDocumentFromInput({
        ...s,
        actor: 'tester',
        rules,
        useLlm: false,
      });
      store.upsertPolicyDocument(doc);
    }

    const docs = store.listPolicyDocuments();
    assert.equal(docs.length, 3);

    const portfolio = analyzePolicyPortfolio({
      documents: docs,
      posture: store.getCurrentPosture(),
      latestRun: run,
      rules,
      frameworkPacks: listFrameworkPacks(),
    });

    // 1. 사규 간 정형 충돌 탐지 (비밀번호 8 vs 12, 취약점 점검 365 vs 90)
    assert.ok(portfolio.conflicts.some((c) => c.factKey === 'tech.password_min_length' && c.type === 'THRESHOLD_CONFLICT'));
    assert.ok(
      portfolio.conflicts.some((c) => c.factKey === 'tech.vulnerability_scan_interval_days' && c.type === 'THRESHOLD_CONFLICT'),
    );

    // 2. 법령·인증 기준 미달 탐지 (접속기록 365일 < 요구 기준)
    assert.ok(portfolio.deficits.some((d) => d.factKey === 'tech.access_log_retention_days'));

    // 3. 구법령·폐지 고시 인용 탐지 (정보통신망법 제28조, 보호조치 기준, 유효기간제)
    assert.ok(portfolio.outdatedReferences.some((o) => o.code === 'ICNA_28_MIGRATED'));
    assert.ok(portfolio.outdatedReferences.some((o) => o.code === 'OLD_TECH_ADMIN_NOTICE'));
    assert.ok(portfolio.outdatedReferences.some((o) => o.code === 'DORMANT_VALIDITY_ABOLISHED'));

    // 4. 민감정보 마스킹 검증
    const masked = redactSensitivePolicyText('담당자 alice@acme.co.kr, 010-1234-5678, 내부서버 10.20.30.40');
    assert.ok(!masked.includes('alice@acme.co.kr'));
    assert.ok(!masked.includes('010-1234-5678'));
    assert.ok(!masked.includes('10.20.30.40'));

    // 5. LLM 심층 의미 분석 검증 (환각 문서명 제거 포함)
    let capturedPrompt = '';
    const llmReview = await runLlmPolicyPortfolioReview({
      documents: docs,
      rules,
      frameworkPacks: listFrameworkPacks(),
      askJsonImpl: async (_sys, user) => {
        capturedPrompt = user;
        return {
          executiveSummary: '예외 승인 주체(부서장 vs CISO) 충돌과 추상적 표현 2건이 확인되었습니다.',
          semanticConflicts: [
            {
              severity: 'CRITICAL',
              category: 'RESPONSIBILITY_CONFLICT',
              title: '보안 예외 승인 권한 충돌 (부서장 vs CISO/CPO)',
              description: '정보보호 기본규정은 부서장 단독 승인을 허용하나, 개인정보 내부관리계획은 CISO/CPO 서면 승인만 허용합니다.',
              involvedClauses: [
                { documentName: '정보보호 기본규정', clauseId: 'POL-02', excerpt: '각 현업 부서장이 판단하여 처리' },
                { documentName: '개인정보 내부관리계획', clauseId: 'POL-05', excerpt: '부서장 단독 승인은 금지' },
                { documentName: '존재하지않는환각규정', clauseId: 'POL-99', excerpt: 'hallucinated' },
              ],
              suggestedResolution: '모든 보안 예외 승인을 CISO(개인정보 포함 시 CPO 공동) 사전 서면 승인으로 통일하십시오.',
            },
          ],
          ambiguities: [
            {
              severity: 'HIGH',
              documentName: '정보보호 기본규정',
              clauseId: 'POL-01',
              vagueExpression: '합리적이고 적절한 보호조치',
              auditRisk: '구체적 이행 기준과 점검 주기가 없어 심사 시 증적 검증이 불가합니다.',
              concreteRewrite: 'ISMS-P 및 사내 기술 기준선에 따라 반기 1회 이상 점검하고 CISO에게 보고한다.',
            },
            {
              severity: 'LOW',
              documentName: '없는사규',
              clauseId: 'POL-01',
              vagueExpression: '환각',
              auditRisk: 'x',
              concreteRewrite: 'y',
            },
          ],
          semanticGaps: [
            {
              severity: 'HIGH',
              targetControl: 'ISMS-P 2.11.2',
              area: '침해사고 대응 및 보고 체계',
              gapDescription: '사고 발생 시 24시간 내 신고 및 복구 절차 조항이 사규 전체에 누락되어 있습니다.',
              draftClause: '제N조(침해사고 대응) 침해사고 인지 시 즉시 CISO에게 보고하고 24시간 이내 관계기관 신고 여부를 검토한다.',
            },
          ],
        };
      },
    });
    assert.ok(capturedPrompt.includes('정보보호 기본규정'));
    assert.equal(llmReview.semanticConflicts.length, 1);
    assert.equal(llmReview.semanticConflicts[0].involvedClauses.length, 2); // 환각 문서명 제거됨
    assert.equal(llmReview.ambiguities.length, 1); // 없는사규 제거됨
    assert.equal(llmReview.semanticGaps.length, 1);

    const withLlm = analyzePolicyPortfolio({
      documents: docs,
      posture: store.getCurrentPosture(),
      latestRun: run,
      rules,
      frameworkPacks: listFrameworkPacks(),
      llmReview,
    });
    assert.equal(withLlm.llmReviewStale, false);
    assert.equal(withLlm.summary.llmSemanticConflictCount, 1);

    const md = generatePolicyPortfolioMarkdownReport(withLlm);
    assert.ok(md.includes('보안 예외 승인 권한 충돌'));
    assert.ok(md.includes('합리적이고 적절한 보호조치'));

    // 6. 통합 사규 포트폴리오를 internal-policy 팩으로 등록 시 최강 임계치(12자/90일) 반영 확인
    const pub = publishPortfolioFrameworkPack(docs, fwTmp);
    assert.ok(pub.controlCount >= 8);
    const loaded = listFrameworkPacks(fwTmp);
    assert.equal(loaded.length, 1);
    const condValues = Object.values(loaded[0].conditions ?? {});
    const pwCond = condValues.find((c) => !Array.isArray(c) && c.fact === 'tech.password_min_length');
    assert.ok(pwCond && !Array.isArray(pwCond) && pwCond.value === 12);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fwTmp, { recursive: true, force: true });
  }
});
