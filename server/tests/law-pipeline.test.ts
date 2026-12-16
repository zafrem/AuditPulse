import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditPulseStore } from '../src/db.js';
import { INITIAL_RULES } from '../src/engine/rules.js';
import { diffSnapshots } from '../src/engine/lawDiff.js';
import { normalizeArticleNo, parseLawMarkdown, parseOpenApiLawJson, articleNoFromReference } from '../src/engine/lawParser.js';
import { fetchOpenApiSnapshot, runLawSync, withBackoff } from '../src/engine/lawPipeline.js';
import { validateRule } from '../src/engine/ruleValidation.js';
import { readLawMarkdownContent } from '../src/engine/lawSync.js';

const safeMd = () => readLawMarkdownContent('LAW-SAFE')!.content;

test('조문 번호 정규화와 규칙 참조에서 조문 추출', () => {
  assert.equal(normalizeArticleNo('제 6 조의 2 (인터넷망의 차단 조치 등)'), '제6조의2');
  assert.equal(normalizeArticleNo('별표 7 — ISMS-P'), '별표7');
  assert.equal(normalizeArticleNo('총칙'), null);
  assert.equal(articleNoFromReference('제6조 제4항'), '제6조');
  assert.equal(articleNoFromReference('제8조 제1항 단서'), '제8조');
  assert.equal(articleNoFromReference('별표 7 (1.2.3)'), '별표7');
  assert.equal(articleNoFromReference('제28조의8'), '제28조의8');
});

test('Markdown 법령을 조문 단위로 파싱하고, 시스템 연계 주석 변경은 Diff로 보지 않음', () => {
  const snap = parseLawMarkdown(safeMd())!;
  const nos = snap.articles.map((a) => a.articleNo);
  assert.ok(nos.includes('제6조') && nos.includes('제6조의2') && nos.includes('제9조'));
  const art6 = snap.articles.find((a) => a.articleNo === '제6조')!;
  assert.equal(art6.title, '접근통제');
  assert.ok(art6.linkedRuleIds.includes('RULE-TECH-010'));
  assert.ok(!art6.text.includes('연계 ISMS-P'), '주석은 원문 해시에서 제외');

  // 연계 주석만 바꿔도 해시 동일, 본문을 바꾸면 해시 변경
  const annotationEdited = safeMd().replace('(`RULE-TECH-010`)', '(`RULE-TECH-010`, `RULE-TECH-999`)');
  assert.equal(parseLawMarkdown(annotationEdited)!.docHash, snap.docHash);
  const bodyEdited = safeMd().replace('정기적인 취약점 점검 및 보완 조치를 이행한다.', '반기 1회 이상 취약점 점검 및 보완 조치를 이행한다.');
  const snap2 = parseLawMarkdown(bodyEdited)!;
  assert.notEqual(snap2.docHash, snap.docHash);

  const changes = diffSnapshots(snap, snap2, INITIAL_RULES);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].articleNo, '제6조');
  assert.equal(changes[0].changeType, 'MODIFIED');
  assert.ok(changes[0].before.includes('정기적인'));
  assert.ok(changes[0].after.includes('반기 1회'));
  const ids = changes[0].impactedRules.map((r) => r.ruleId).sort();
  assert.deepEqual(ids, ['RULE-TECH-001', 'RULE-TECH-009', 'RULE-TECH-010', 'RULE-TECH-013', 'RULE-TECH-021']);
});

test('조문 신설·삭제·개정 감지', () => {
  const base = parseLawMarkdown(safeMd())!;
  const added = parseLawMarkdown(safeMd() + '\n## 제10조 (신설 조문)\n- 신설된 요건이다.\n')!;
  const removed = parseLawMarkdown(safeMd().replace(/## 제9조[\s\S]*$/, ''))!;
  assert.deepEqual(diffSnapshots(base, added, INITIAL_RULES).map((c) => [c.articleNo, c.changeType]), [['제10조', 'ADDED']]);
  const rm = diffSnapshots(base, removed, INITIAL_RULES);
  assert.deepEqual(rm.map((c) => [c.articleNo, c.changeType]), [['제9조', 'REMOVED']]);
  assert.ok(rm[0].impactedRules.some((r) => r.ruleId === 'RULE-TECH-012'));
});

test('Open API 조문 JSON 파싱, 지수 백오프 재시도, 장애 시 로컬 폴백', async () => {
  const articles = parseOpenApiLawJson({
    법령: {
      조문: {
        조문단위: [
          { 조문번호: '1', 조문여부: '전문', 조문내용: '제1장 총칙' },
          { 조문번호: '21', 조문여부: '조문', 조문제목: '개인정보의 파기', 조문내용: '제21조(개인정보의 파기) ① 파기한다.', 항: [{ 항내용: '② 복구 불가능하게 파기', 호: [{ 호내용: '1. 전자적 파일' }] }] },
          { 조문번호: '28', 조문가지번호: '8', 조문여부: '조문', 조문제목: '국외 이전', 조문내용: '제28조의8(국외 이전)', 조문시행일자: '20260911' },
        ],
      },
    },
  });
  assert.deepEqual(articles.map((a) => a.articleNo), ['제21조', '제28조의8']);
  assert.ok(articles[0].text.includes('복구 불가능') && articles[0].text.includes('전자적 파일'));
  assert.ok(!articles[1].text.includes('20260911'), '시행일자 같은 메타데이터는 본문에서 제외');

  // 백오프: 2번 실패 후 성공, 대기 시간은 500, 1000ms
  const waits: number[] = [];
  let calls = 0;
  const v = await withBackoff(async () => { calls += 1; if (calls < 3) throw new Error('x'); return 'ok'; }, { sleep: async (ms) => { waits.push(ms); } });
  assert.equal(v, 'ok');
  assert.deepEqual(waits, [500, 1000]);
  await assert.rejects(withBackoff(async () => { throw new Error('always'); }, { attempts: 2, sleep: async () => {} }), /always/);

  const fakeFetch = (async (url: string) => {
    const u = new URL(url);
    if (u.pathname.endsWith('lawSearch.do')) return Response.json({ LawSearch: { law: { 법령일련번호: '777', 법령명한글: '개인정보 보호법', 시행일자: '20260911', 공포번호: '21445' } } });
    return Response.json({ 법령: { 조문: { 조문단위: [{ 조문번호: '21', 조문여부: '조문', 조문제목: '파기', 조문내용: '제21조 파기' }] } } });
  }) as unknown as typeof fetch;
  const baseline = { lawId: 'LAW-PIPA', lawName: '개인정보 보호법', mstCode: '', currentVersion: '', effectiveDate: '', lastSyncedAt: '', sourceMode: 'LOCAL_MARKDOWN' as const, keyArticlesCount: 0 };
  const snap = await fetchOpenApiSnapshot('oc', baseline, { fetchImpl: fakeFetch, sleep: async () => {} });
  assert.equal(snap.sourceMode, 'OPEN_API');
  assert.equal(snap.effectiveDate, '2026-09-11');
  assert.equal(snap.articles.length, 1);

  // 전부 실패하면 로컬 Markdown 으로 폴백하고 경고를 남긴다
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-law-'));
  const prevOc = process.env.LAW_API_OC;
  process.env.LAW_API_OC = 'test-oc';
  try {
    const store = new AuditPulseStore(tmp);
    const res = await runLawSync(store, { fetchImpl: (async () => { throw new Error('network down'); }) as unknown as typeof fetch, sleep: async () => {} });
    assert.equal(res.mode, 'LOCAL_MARKDOWN');
    assert.ok(res.failures.some((f) => f.includes('LAW-PIPA') && f.includes('Open API 실패')));
    assert.equal(store.getLatestLawSnapshot('LAW-PIPA')?.sourceMode, 'LOCAL_MARKDOWN');
    assert.ok(store.getAuditLogs(20).some((l) => l.action === 'LAW_SYNC_WARNING'));
  } finally {
    if (prevOc === undefined) delete process.env.LAW_API_OC;
    else process.env.LAW_API_OC = prevOc;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('동기화 파이프라인: 최초 기준 스냅샷 → 조문 변경 감지 → 영향 규칙·초안(HITL) 생성, 중복 방지', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-law-pipe-'));
  try {
    const store = new AuditPulseStore(tmp);
    const first = await runLawSync(store, { actor: 'tester' });
    assert.equal(first.detectedChanges, 0);
    assert.equal(first.generatedProposals.length, 0);
    assert.ok(store.getLatestLawSnapshot('LAW-SAFE'));

    // 변경 없음: 재실행해도 스냅샷·초안이 늘지 않는다
    const again = await runLawSync(store, { actor: 'tester' });
    assert.equal(again.detectedChanges, 0);
    assert.equal(store.listLawSnapshotMeta('LAW-SAFE').length, 1);

    // 직전 스냅샷을 "개정 전" 상태로 바꿔 둔다: 제6조 본문 상이, 제9조 없음, 제99조 존재
    const latest = store.getLatestLawSnapshot('LAW-SAFE')!;
    const tampered = {
      ...latest,
      capturedAt: new Date(Date.now() - 1000).toISOString(),
      docHash: 'tampered',
      articles: [
        ...latest.articles.filter((a) => a.articleNo !== '제9조').map((a) => (a.articleNo === '제6조' ? { ...a, text: '개정 전 본문', hash: 'old-hash' } : a)),
        { articleNo: '제99조', title: '삭제될 조문', text: 'x', hash: 'h99', linkedRuleIds: [] },
      ],
    };
    store.saveLawSnapshot(tampered);

    const res = await runLawSync(store, { actor: 'tester' });
    const set = res.changeSets.find((s) => s.lawId === 'LAW-SAFE')!;
    const byNo = Object.fromEntries(set.changes.map((c) => [c.articleNo, c.changeType]));
    assert.deepEqual(byNo, { 제6조: 'MODIFIED', 제9조: 'ADDED', 제99조: 'REMOVED' });
    assert.equal(res.detectedChanges, 3);
    assert.equal(store.listLawChangeSets().length, 1);

    // 영향 규칙마다 초안 1건: 제6조(001, 009, 010, 013, 021) + 제9조(012). 삭제 조문은 초안 없음
    const draftRules = res.generatedProposals.map((p) => p.proposedRule.ruleId).sort();
    assert.deepEqual(draftRules, ['RULE-TECH-001', 'RULE-TECH-009', 'RULE-TECH-010', 'RULE-TECH-012', 'RULE-TECH-013', 'RULE-TECH-021']);
    for (const p of res.generatedProposals) {
      assert.equal(p.status, 'PENDING');
      assert.equal(p.proposedRule.status, 'DRAFT');
      assert.equal(p.needsManualEdit, true, 'LLM 없이는 평가 조건을 자동 변경하지 않는다');
      assert.ok(p.sourceChange?.hashAfter);
    }
    // HITL: 활성 규칙은 그대로
    assert.equal(store.getAllRules().find((r) => r.ruleId === 'RULE-TECH-010')?.version, '2026.1');

    // 같은 변경이 다시 감지돼도(같은 해시) 초안은 중복 생성되지 않는다
    store.saveLawSnapshot({ ...tampered, capturedAt: new Date().toISOString() });
    const dupRun = await runLawSync(store, { actor: 'tester' });
    assert.equal(dupRun.generatedProposals.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('LLM 보조: 스키마 검증을 통과한 제안만 반영하고 회사 현황은 전송하지 않음', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-law-llm-'));
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  try {
    const store = new AuditPulseStore(tmp);
    await runLawSync(store, { actor: 't' });
    const latest = store.getLatestLawSnapshot('LAW-SAFE')!;
    // 지정 조문을 "개정 전" 상태로 되돌린 직전 스냅샷을 저장한다 (같은 조문·같은 해시의 재감지는 중복 초안 방지 대상)
    const tamper = (articleNo: string) =>
      store.saveLawSnapshot({
        ...latest, capturedAt: new Date().toISOString(), docHash: `t${Math.random()}`,
        articles: latest.articles.map((a) => (a.articleNo === articleNo ? { ...a, text: '개정 전', hash: `old${Math.random()}` } : a)),
      });
    const sent: string[] = [];
    const llm = (evaluation: unknown) =>
      (async (_url: string, init: { body: string }) => {
        sent.push(init.body);
        return Response.json({
          id: 'msg_test', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
          content: [{ type: 'text', text: JSON.stringify({ summary: '취약점 점검 주기가 단축되었습니다.', evaluation }) }],
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      }) as unknown as typeof fetch;

    // 유효한 제안 → 반영(needsManualEdit=false), 그래도 PENDING
    tamper('제6조');
    const ok = await runLawSync(store, { fetchImpl: llm({ all: [{ fact: 'tech.vulnerability_scan_interval_days', op: '<=', value: 180 }] }) });
    const p010 = ok.generatedProposals.find((p) => p.proposedRule.ruleId === 'RULE-TECH-010')!;
    assert.equal(p010.generatedBy, 'CLAUDE_LLM');
    assert.equal(p010.needsManualEdit, false);
    assert.equal((p010.proposedRule.evaluation.all![0] as { value: number }).value, 180);
    assert.equal(p010.status, 'PENDING');

    // 스키마에 없는 팩트를 지어낸 제안 → 평가 조건은 반영하지 않고 수동 편집 필요
    tamper('제8조');
    const bad = await runLawSync(store, { fetchImpl: llm({ all: [{ fact: 'tech.made_up_fact', op: '==', value: true }] }) });
    const bad005 = bad.generatedProposals.find((p) => p.proposedRule.ruleId === 'RULE-TECH-005')!;
    assert.equal(bad005.needsManualEdit, true);
    assert.equal((bad005.proposedRule.evaluation.all![0] as { fact: string }).fact, 'tech.access_log_monthly_audit_enabled');

    // 전송 본문에는 회사 현황 값이 없고, 공개 조문·규칙 정의·팩트 목록만 있다
    assert.ok(sent.length > 0);
    for (const body of sent) {
      assert.ok(!body.includes('샘플테크'), '회사명 미전송');
      assert.ok(body.includes('allowedFacts') && body.includes('currentRule'));
    }
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('규칙 검증(FR-LAW-007): 스키마에 없는 팩트·잘못된 연산자/값 거부', () => {
  const ok = INITIAL_RULES.find((r) => r.ruleId === 'RULE-TECH-010')!;
  assert.deepEqual(validateRule(ok), []);
  for (const rule of INITIAL_RULES) assert.deepEqual(validateRule(rule), [], rule.ruleId); // 내장 규칙은 모두 유효

  const bad = (evaluation: unknown) => validateRule({ ...ok, evaluation: evaluation as typeof ok.evaluation });
  assert.ok(bad({ all: [{ fact: 'nope.fact', op: '==', value: true }] })[0].includes('스키마에 없는'));
  assert.ok(bad({ all: [{ fact: 'tech.admin_mfa_enabled', op: '>=', value: 3 }] }).length > 0);
  assert.ok(bad({ all: [{ fact: 'tech.vulnerability_scan_interval_days', op: '<=', value: 'abc' }] }).length > 0);
  assert.ok(bad({ all: [{ fact: 'tech.tls_min_version', op: 'in', value: ['TLS_9'] }] }).length > 0);
  assert.ok(bad({}).length > 0);
  assert.ok(validateRule({ ...ok, severity: 'SEVERE' as never }).length > 0);
});

test('REST: 초안 편집(PATCH)·검증 후에만 수동 편집 필요 초안 승인, 변경 이력 조회', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-law-rest-'));
  const prevTokens = process.env.AUDITPULSE_API_TOKENS;
  delete process.env.AUDITPULSE_API_TOKENS;
  const { createApp } = await import('../src/index.js');
  const { app, store, monitor } = createApp(tmp);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
    await runLawSync(store, { actor: 't' });
    const latest = store.getLatestLawSnapshot('LAW-SAFE')!;
    store.saveLawSnapshot({
      ...latest, capturedAt: new Date().toISOString(), docHash: 'x',
      articles: latest.articles.map((a) => (a.articleNo === '제6조' ? { ...a, text: '개정 전', hash: 'old' } : a)),
    });
    const sync = await (await fetch(`${base}/laws/sync`, { method: 'POST' })).json() as { generatedProposals: Array<{ id: string; proposedRule: { ruleId: string } }> };
    const draft = sync.generatedProposals.find((p) => p.proposedRule.ruleId === 'RULE-TECH-010')!;

    const changes = await (await fetch(`${base}/laws/changes`)).json() as { changeSets: Array<{ lawId: string }> };
    assert.equal(changes.changeSets[0].lawId, 'LAW-SAFE');

    // 편집 전에는 승인 불가
    assert.equal((await fetch(`${base}/laws/proposals/${draft.id}/approve`, { method: 'POST' })).status, 409);
    const post = (body: unknown) => fetch(`${base}/laws/proposals/${draft.id}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    // 잘못된 규칙은 거부
    assert.equal((await post({ evaluation: { all: [{ fact: 'bogus', op: '==', value: 1 }] } })).status, 400);
    // 유효한 편집 후 승인 가능
    assert.equal((await post({ evaluation: { all: [{ fact: 'tech.vulnerability_scan_interval_days', op: '<=', value: 180 }] } })).status, 200);
    assert.equal((await fetch(`${base}/laws/proposals/${draft.id}/approve`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 200);
    const active = store.getAllRules().find((r) => r.ruleId === 'RULE-TECH-010')!;
    assert.equal((active.evaluation.all![0] as { value: number }).value, 180);
    assert.equal(active.status, 'ACTIVE');
    monitor.configure({ enabled: false });
  } finally {
    server.close();
    if (prevTokens !== undefined) process.env.AUDITPULSE_API_TOKENS = prevTokens;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('통제 커버리지: 마스터 없음 → 코드 미검증, 마스터 있음 → 규칙 연결·자동수집 분류, TBD 미검증 표시', async () => {
  const { computeCoverage, loadControlMaster, ruleAutomationLevel } = await import('../src/engine/controls.js');
  const none = computeCoverage(INITIAL_RULES, null);
  assert.equal(none.masterLoaded, false);
  assert.equal(none.coveragePercent, null);
  assert.ok(none.unverifiedRules.length > 0);
  assert.deepEqual(none.invalidRules, []);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-ctl-'));
  try {
    const csv = path.join(tmp, 'c.csv');
    fs.writeFileSync(csv, '﻿code,name,domain\n2.5.3,"사용자 인증, 테스트",2\n9.9.9,없는 통제,2\nbad,무시,2\n');
    const master = loadControlMaster(csv)!;
    assert.deepEqual(master.map((m) => m.code), ['2.5.3', '9.9.9']);
    assert.equal(master[0].name, '사용자 인증, 테스트');
    const cov = computeCoverage(INITIAL_RULES, master);
    assert.equal(cov.masterCount, 2);
    assert.ok(cov.controls.find((c) => c.code === '9.9.9')!.automation === 'NO_RULE');
    assert.ok(cov.covered >= 1 && cov.coveragePercent! > 0);
    // 공식 101개 마스터 파일 로드 시 101/101(100%) 커버리지 및 미검증/유효성 오류 0건
    const officialMaster = loadControlMaster()!;
    assert.equal(officialMaster.length, 101);
    const officialCov = computeCoverage(INITIAL_RULES, officialMaster);
    assert.equal(officialCov.covered, 101);
    assert.equal(officialCov.coveragePercent, 100);
    assert.deepEqual(officialCov.unverifiedRules, []);
    assert.deepEqual(officialCov.invalidRules, []);
    // 임의의 TBD 규칙은 미검증으로 탐지되어야 함
    const withTbd = computeCoverage([...INITIAL_RULES, { ...INITIAL_RULES[0], ruleId: 'RULE-TMP-TBD', ismspControlCode: 'TBD' }], officialMaster);
    assert.ok(withTbd.unverifiedRules.some((r) => r.code === 'TBD'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  assert.equal(loadControlMaster('/nonexistent.csv'), null);
  assert.equal(ruleAutomationLevel(INITIAL_RULES.find((r) => r.ruleId === 'RULE-TECH-013')!), 'AUTO');
});

test('심사 제출 자료: 마스터 없을 때 부분표, 있을 때 전체 행·수동 증적 필요 표시, 엑셀 3개 시트', async () => {
  const { buildCertificationPackage, generateCertificationExcel, generateCertificationMarkdown } = await import('../src/reports/certification.js');
  const { runDeterministicEvaluation } = await import('../src/engine/evaluator.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-cert-'));
  try {
    const store = new AuditPulseStore(tmp);
    const run = store.getLatestEvaluationRun() ?? runDeterministicEvaluation({
      posture: store.getCurrentPosture(), rules: store.getAllRules(), trigger: 'MANUAL',
      rulesetVersion: '2026.2.0', lawBaselineVersion: 'x',
    } as never);
    const common = { run, rules: store.getAllRules(), agents: [], observations: [], baselines: store.getLawBaselines() };

    const partial = buildCertificationPackage({ ...common, master: null });
    assert.equal(partial.masterLoaded, false);
    assert.ok(partial.notices.some((n) => n.includes('101개')));
    assert.ok(partial.criteria.every((c) => /^\d+(\.\d+)+$/.test(c.code)), '검증 불가 코드(TBD)는 기준표에 넣지 않음');

    const master = [
      { code: partial.criteria[0].code, name: partial.criteria[0].name, domain: 'd' },
      { code: '9.9.9', name: '규칙 없는 기준', domain: 'd' },
    ];
    const full = buildCertificationPackage({ ...common, master });
    const none = full.criteria.find((c) => c.code === '9.9.9')!;
    assert.equal(none.status, null);
    assert.equal(none.automation, 'NO_RULE');
    assert.ok(none.gaps[0].includes('수동'));
    assert.equal(full.coverage.criteriaTotal, 2);

    const xlsx = await generateCertificationExcel(full);
    const ExcelJS = (await import('exceljs')).default;
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(xlsx as never);
    assert.deepEqual(wb.worksheets.map((w) => w.name), ['안내', '1.관리체계 운영현황', '2.관리체계 명세서', '3.기준별 이행 증적']);
    assert.ok(generateCertificationMarkdown(full).includes('9.9.9 규칙 없는 기준 — 수동 증적 필요'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('법령-현황 대조 분석: 설정 게이트, 전송 데이터 최소화, 응답 검증(없는 팩트 키 제거)', async () => {
  const { runLawGapAnalysis, lawGapReportToMarkdown } = await import('../src/engine/lawGapAnalysis.js');
  const { loadLlmSettings, saveLlmSettings, getRuntimeLlmSettings } = await import('../src/engine/llm.js');
  const { runDeterministicEvaluation } = await import('../src/engine/evaluator.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-gap-'));
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  try {
    const store = new AuditPulseStore(tmp);
    loadLlmSettings(store);
    assert.equal(getRuntimeLlmSettings().allowCompanyData, false, '기본값은 회사 현황 전송 금지');
    assert.equal(saveLlmSettings(store, { model: 'bad model!', effort: 'huge' as never, allowCompanyData: true }).model, 'claude-opus-5-5');
    assert.equal(saveLlmSettings(store, { effort: 'high' }).effort, 'high');
    assert.equal(loadLlmSettings(store).allowCompanyData, true, '설정은 DB에 저장되어 재시작 후에도 유지');

    await runLawSync(store, { actor: 't' });
    const posture = store.getCurrentPosture();
    posture.companyName = '비밀상사주식회사';
    const run = runDeterministicEvaluation({ posture, rules: store.getAllRules(), trigger: 'MANUAL', rulesetVersion: 'x', lawBaselineVersion: 'y' } as never);

    const bodies: string[] = [];
    const fake = (async (_u: string, init: { body: string }) => {
      bodies.push(init.body);
      const req = JSON.parse(JSON.parse(init.body).messages[0].content) as { articles: Array<{ articleNo: string }> };
      return Response.json({
        id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
        content: [{ type: 'text', text: JSON.stringify({ articles: req.articles.map((a) => ({
          articleNo: a.articleNo, requirementSummary: '요약', assessment: 'GAP', evidenceFacts: ['tech.vulnerability_scan_interval_days', 'made.up'],
          gaps: ['차이'], checkpoints: [{ text: '점검 이력 확인', priority: 'HIGH' }, { text: '기타', priority: 'WEIRD' }],
        })) }) }],
      });
    }) as unknown as typeof fetch;

    const report = await runLawGapAnalysis(store, run, { lawIds: ['LAW-SAFE'], fetchImpl: fake });
    assert.deepEqual(report.lawsAnalyzed, ['LAW-SAFE']);
    assert.ok(report.articles.length > 0);
    const art6 = report.articles.find((a) => a.articleNo === '제6조')!;
    assert.ok(!art6.evidenceFacts.includes('made.up'), '전송하지 않은 팩트 키는 제거');
    assert.equal(art6.checkpoints[1].priority, 'MEDIUM');
    assert.ok(Object.keys(art6.engineStatuses).includes('RULE-TECH-010'));
    assert.ok(bodies.every((b) => !b.includes('비밀상사')), '회사명 미전송');
    assert.ok(bodies.every((b) => !b.includes('sha256') && !b.includes('fileName')), '증적 파일 정보 미전송');
    assert.ok(lawGapReportToMarkdown(report).includes('- [ ] (HIGH) 점검 이력 확인'));

    // 응답 형식 오류 → 해당 법령은 오류로 기록, 예외 없음
    saveLlmSettings(store, { effort: 'low' }); // 캐시 키가 달라지므로 실제 호출 경로를 탄다
    const bad = await runLawGapAnalysis(store, run, { lawIds: ['LAW-SAFE'], fetchImpl: (async () => Response.json({ nope: 1 }, { status: 500 })) as unknown as typeof fetch });
    assert.equal(bad.articles.length, 0);
    assert.ok(bad.errors[0].includes('LAW-SAFE'));
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('REST: 회사 현황 전송 허용 전에는 대조 분석 거부(409), 설정은 SYSTEM_ADMIN이 변경', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-gap-rest-'));
  const prevTokens = process.env.AUDITPULSE_API_TOKENS;
  const prevKey = process.env.ANTHROPIC_API_KEY;
  delete process.env.AUDITPULSE_API_TOKENS;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  const { createApp } = await import('../src/index.js');
  const { app, monitor } = createApp(tmp);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
    const s = await (await fetch(`${base}/settings/llm`)).json() as { allowCompanyData: boolean; apiKeyConfigured: boolean; apiKey?: string };
    assert.equal(s.allowCompanyData, false);
    assert.equal(s.apiKeyConfigured, true);
    assert.equal(JSON.stringify(s).includes('test-key'), false, '키 값은 응답에 노출되지 않음');
    assert.equal((await fetch(`${base}/analysis/law-gap`, { method: 'POST' })).status, 409);
    const put = await fetch(`${base}/settings/llm`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ allowCompanyData: true }) });
    assert.equal(((await put.json()) as { allowCompanyData: boolean }).allowCompanyData, true);
    monitor.configure({ enabled: false });
  } finally {
    server.close();
    if (prevTokens !== undefined) process.env.AUDITPULSE_API_TOKENS = prevTokens;
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('법령 점검 템플릿: 생성(회사 데이터 미전송)·증분 재사용·승인·회사별 엔진 채움·분석 결과 재사용·토큰 기록', async () => {
  const { generateLawTemplate, approveTemplate, readTemplate, fillTemplates, checklistToMarkdown } = await import('../src/engine/lawTemplate.js');
  const { loadLlmSettings, saveLlmSettings, getLlmUsage } = await import('../src/engine/llm.js');
  const { runLawGapAnalysis } = await import('../src/engine/lawGapAnalysis.js');
  const { runDeterministicEvaluation } = await import('../src/engine/evaluator.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-tpl-'));
  const tplDir = path.join(tmp, 'templates');
  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  try {
    const store = new AuditPulseStore(path.join(tmp, 'data'));
    loadLlmSettings(store);
    saveLlmSettings(store, { enabled: true, allowCompanyData: true });
    await runLawSync(store, { actor: 't' });

    const bodies: string[] = [];
    const reply = (text: unknown) => Response.json({
      id: 'm', type: 'message', role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 100, output_tokens: 50 }, content: [{ type: 'text', text: JSON.stringify(text) }],
    });
    const fake = (async (_u: string, init: { body: string }) => {
      bodies.push(init.body);
      const req = JSON.parse(JSON.parse(init.body).messages[0].content) as { articles: Array<{ articleNo: string; linkedRules?: Array<{ ruleId: string; factKeys: string[] }> }> };
      return reply({ articles: req.articles.map((a) => ({
        articleNo: a.articleNo, requirementSummary: `${a.articleNo} 요약`,
        checkpoints: [
          { text: '자동 점검 항목', priority: 'HIGH', ruleIds: [...(a.linkedRules?.map((r) => r.ruleId) ?? []), 'RULE-NOPE'], factKeys: [...(a.linkedRules?.[0]?.factKeys ?? []), 'made.up'], evidenceHint: '' },
          { text: '정책 문서 확인', priority: 'LOW', ruleIds: [], factKeys: [], evidenceHint: '내부 정책 문서' },
        ],
      })) });
    }) as unknown as typeof fetch;

    // 1) 생성: 회사 데이터가 요청에 없고, 존재하지 않는 규칙/팩트 참조는 제거된다
    const gen = await generateLawTemplate(store, 'LAW-SAFE', { dir: tplDir, fetchImpl: fake });
    assert.equal(gen.errors.length, 0);
    assert.ok(gen.modelCalls >= 1 && gen.generatedArticles === gen.template!.articles.length);
    assert.ok(bodies.every((b) => !b.includes('샘플') && !b.includes('companyName')));
    const art6 = gen.template!.articles.find((a) => a.articleNo === '제6조')!;
    assert.ok(art6.checkpoints[0].ruleIds.includes('RULE-TECH-010'));
    assert.ok(!art6.checkpoints[0].ruleIds.includes('RULE-NOPE') && !art6.checkpoints[0].factKeys.includes('made.up'));
    assert.equal(art6.checkpoints[0].id, 'LAW-SAFE:제6조:1');

    // 2) 변경 없으면 호출 0, 한 조문만 바뀌면 그 조문만 재생성
    const before = bodies.length;
    const same = await generateLawTemplate(store, 'LAW-SAFE', { dir: tplDir, fetchImpl: fake });
    assert.equal(same.modelCalls, 0);
    assert.equal(bodies.length, before);
    const snap = store.getLatestLawSnapshot('LAW-SAFE')!;
    store.saveLawSnapshot({ ...snap, capturedAt: new Date().toISOString(), docHash: 'changed',
      articles: snap.articles.map((a) => (a.articleNo === '제6조' ? { ...a, text: a.text + ' 개정', hash: 'new6' } : a)) });
    const inc = await generateLawTemplate(store, 'LAW-SAFE', { dir: tplDir, fetchImpl: fake });
    assert.equal(inc.generatedArticles, 1);
    assert.equal(inc.modelCalls, 1);
    assert.equal(inc.reusedArticles, snap.articles.length - 1);

    // 3) 승인 전에는 approved 없음, 승인 후 생성
    assert.equal(readTemplate('LAW-SAFE', 'approved', tplDir), null);
    const approved = approveTemplate('LAW-SAFE', 'tester', tplDir)!;
    assert.equal(approved.status, 'APPROVED');
    assert.equal(readTemplate('LAW-SAFE', 'approved', tplDir)!.approvedBy, 'tester');

    // 4) 회사별 채움: LLM 호출 없이 엔진 판정으로 채우고, 규칙 없는 항목은 수동 확인
    const calls = bodies.length;
    const run = runDeterministicEvaluation({ posture: store.getCurrentPosture(), rules: store.getAllRules(), trigger: 'MANUAL', rulesetVersion: 'x', lawBaselineVersion: 'y' } as never);
    const checklist = fillTemplates([approved], run);
    assert.equal(bodies.length, calls);
    const items = checklist.articles.flatMap((a) => a.items);
    assert.ok(items.some((i) => i.status === 'MANUAL' && i.evidenceHint === '내부 정책 문서'));
    assert.ok(items.some((i) => i.status !== 'MANUAL' && i.basis.includes('RULE-')));
    assert.equal(Object.values(checklist.summary).reduce((a, b) => a + b, 0), items.length);
    assert.ok(checklistToMarkdown(checklist, '테스트').includes('정책 문서 확인'));

    // 5) 분석 결과 재사용: 같은 입력이면 두 번째 실행은 모델 호출 0
    const gapFake = (async (_u: string, init: { body: string }) => {
      bodies.push(init.body);
      const req = JSON.parse(JSON.parse(init.body).messages[0].content) as { articles: Array<{ articleNo: string }> };
      return reply({ articles: req.articles.map((a) => ({ articleNo: a.articleNo, requirementSummary: 's', assessment: 'GAP', evidenceFacts: [], gaps: [], checkpoints: [] })) });
    }) as unknown as typeof fetch;
    const r1 = await runLawGapAnalysis(store, run, { lawIds: ['LAW-SAFE'], fetchImpl: gapFake });
    const n = bodies.length;
    const r2 = await runLawGapAnalysis(store, run, { lawIds: ['LAW-SAFE'], fetchImpl: gapFake });
    assert.equal(bodies.length, n, '두 번째 실행은 호출 없음');
    assert.equal(r2.cachedArticles, r1.articles.length);
    assert.equal(r2.articles.length, r1.articles.length);

    // 6) 토큰 사용량이 누적 기록된다
    const usage = getLlmUsage(store);
    assert.ok(usage.calls >= 3 && usage.inputTokens >= 300 && usage.outputTokens >= 150);
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = prevKey;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('감사 로그 JSON 내보내기: 해시 체인, 재시작 후 이어쓰기, 수정·삭제 탐지, off 모드', async () => {
  const { verifyAuditExport, GENESIS_HASH } = await import('../src/auditExport.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-audit-'));
  const prevMode = process.env.AUDIT_LOG_EXPORT;
  const prevFile = process.env.AUDIT_LOG_FILE;
  delete process.env.AUDIT_LOG_EXPORT;
  delete process.env.AUDIT_LOG_FILE;
  try {
    const store = new AuditPulseStore(tmp);
    const file = store.getAuditExportInfo().file;
    assert.equal(file, path.join(tmp, 'logs', 'audit.jsonl'));
    store.addAuditLog('alice', 'TEST_A', 't1', '첫 번째');
    store.addAuditLog('bob', 'TEST_B', 't2', '두 번째');
    const v1 = verifyAuditExport(file);
    assert.equal(v1.ok, true);
    const lines = fs.readFileSync(file, 'utf-8').trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(lines[0].prevHash, GENESIS_HASH);
    assert.equal(lines[lines.length - 1].action, 'TEST_B');
    assert.equal(lines[lines.length - 1].prevHash, lines[lines.length - 2].hash);
    // DB의 감사 로그와 같은 내용이 남는다
    assert.ok(store.getAuditLogs(5).some((l) => l.action === 'TEST_B' && l.actor === 'bob'));

    // 재시작(새 저장소 객체) 후에도 체인이 이어진다
    const again = new AuditPulseStore(tmp);
    again.addAuditLog('carol', 'TEST_C', 't3', '재시작 후');
    assert.equal(verifyAuditExport(file).ok, true);

    // 줄 중간에서 끊긴 쓰기 뒤에도 새 기록이 깨진 줄에 붙지 않는다
    fs.appendFileSync(file, '{"seq":99,');
    const afterCrash = new AuditPulseStore(tmp);
    afterCrash.addAuditLog('dave', 'TEST_D', 't4', '끊긴 줄 이후');
    const crashed = verifyAuditExport(file);
    assert.equal(crashed.ok, false, '깨진 줄은 탐지된다');
    assert.ok(fs.readFileSync(file, 'utf-8').trim().split('\n').pop()!.includes('TEST_D'));
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').split('\n').filter((l) => !l.startsWith('{"seq":99,')).join('\n'));
    fs.writeFileSync(file, fs.readFileSync(file, 'utf-8').trim().split('\n').slice(0, -1).join('\n') + '\n');
    assert.equal(verifyAuditExport(file).ok, true);

    // 내용 수정 탐지
    const original = fs.readFileSync(file, 'utf-8');
    fs.writeFileSync(file, original.replace('두 번째', '조작됨'));
    const edited = verifyAuditExport(file);
    assert.equal(edited.ok, false);
    assert.match(edited.reason ?? '', /해시 불일치/);
    // 중간 줄 삭제 탐지
    const rows = original.trim().split('\n');
    const removed = rows.filter((_, i) => i !== 1).join('\n') + '\n';
    fs.writeFileSync(file, removed);
    assert.equal(verifyAuditExport(file).ok, false);
    fs.writeFileSync(file, original);
    assert.equal(verifyAuditExport(file).ok, true);

    // off 모드는 파일을 만들지 않는다
    process.env.AUDIT_LOG_EXPORT = 'off';
    const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-audit-off-'));
    const off = new AuditPulseStore(tmp2);
    off.addAuditLog('x', 'Y', 'z', 'w');
    assert.equal(fs.existsSync(path.join(tmp2, 'logs', 'audit.jsonl')), false);
    fs.rmSync(tmp2, { recursive: true, force: true });
  } finally {
    if (prevMode === undefined) delete process.env.AUDIT_LOG_EXPORT; else process.env.AUDIT_LOG_EXPORT = prevMode;
    if (prevFile === undefined) delete process.env.AUDIT_LOG_FILE; else process.env.AUDIT_LOG_FILE = prevFile;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('출처 요약: 입력 해시는 입력이 바뀌면 달라지고, 모든 리포트에 출처가 포함됨', async () => {
  const { buildProvenance, provenanceLines } = await import('../src/engine/provenance.js');
  const { runDeterministicEvaluation } = await import('../src/engine/evaluator.js');
  const { generateMarkdownReport, generateJsonReport } = await import('../src/reports/text.js');
  const { generateExcelReport } = await import('../src/reports/excel.js');
  const { buildCertificationPackage, generateCertificationMarkdown, generateCertificationExcel } = await import('../src/reports/certification.js');
  const { fillTemplates, checklistToMarkdown } = await import('../src/engine/lawTemplate.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-prov-'));
  try {
    const store = new AuditPulseStore(tmp);
    await runLawSync(store, { actor: 't' });
    const posture = store.getCurrentPosture();
    const rules = store.getAllRules();
    const evalOf = (p: typeof posture) =>
      runDeterministicEvaluation({ posture: p, rules, trigger: 'MANUAL', rulesetVersion: 'r1', lawBaselineVersion: 'l1', previousComplianceRate: null });

    const run1 = evalOf(posture);
    const run1b = evalOf(posture);
    assert.match(run1.inputHash ?? '', /^[0-9a-f]{64}$/);
    assert.equal(run1.inputHash, run1b.inputHash, '같은 입력이면 같은 해시');
    const changed = structuredClone(posture);
    const key = Object.keys(changed.facts)[0];
    changed.facts[key] = { ...changed.facts[key], value: typeof changed.facts[key].value === 'boolean' ? !changed.facts[key].value : 'x' as never };
    assert.notEqual(evalOf(changed).inputHash, run1.inputHash, '입력이 바뀌면 해시가 달라짐');

    const prov = buildProvenance(store, run1);
    assert.equal(prov.evaluation.id, run1.id);
    assert.equal(prov.evaluation.inputHash, run1.inputHash);
    assert.ok(prov.laws.some((l) => l.lawId === 'LAW-SAFE'));
    assert.equal(prov.evaluation.resultHash, buildProvenance(store, run1).evaluation.resultHash, '결과 해시는 결정적');
    const lines = provenanceLines(prov).join('\n');
    assert.ok(lines.includes(run1.id) && lines.includes('LAW-SAFE'));
    const shortInput = run1.inputHash!.slice(0, 16);

    const baselines = store.getLawBaselines();
    assert.ok(generateMarkdownReport(run1, baselines, prov).includes(shortInput));
    assert.equal(JSON.parse(generateJsonReport(run1, baselines, prov)).provenance.evaluation.inputHash, run1.inputHash);

    const ExcelJS = (await import('exceljs')).default;
    const sheetText = async (buf: Buffer, name: string) => {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf as never);
      const out: string[] = [];
      wb.getWorksheet(name)!.eachRow((r) => out.push(r.values!.toString()));
      return out.join('\n');
    };
    assert.ok((await sheetText(await generateExcelReport(run1, baselines, prov), '진단 요약')).includes(shortInput));

    const pkg = buildCertificationPackage({ run: run1, rules, master: null, agents: [], observations: [], baselines, provenance: prov });
    assert.ok(generateCertificationMarkdown(pkg).includes(shortInput));
    assert.ok((await sheetText(await generateCertificationExcel(pkg), '안내')).includes(shortInput));
    assert.ok(checklistToMarkdown(fillTemplates([], run1, new Date(), prov)).includes(shortInput));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('데이터 인벤토리: 추천 계산(미연결·수동 증적·누락 유형)과 입력 검증', async () => {
  const { recommendInventory, validateInventoryInput } = await import('../src/engine/inventory.js');
  const { runDeterministicEvaluation } = await import('../src/engine/evaluator.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-inv-'));
  try {
    const store = new AuditPulseStore(tmp);
    const a = validateInventoryInput({ name: '회원 DB', type: 'DATABASE', environment: 'PROD', hasPersonalData: true });
    const b = validateInventoryInput({ name: '사내 위키', type: 'WEB_APP', environment: 'PROD' });
    assert.ok(a.ok && b.ok);
    if (!a.ok || !b.ok) return;
    const db = store.saveInventorySystem(a.value)!;
    store.saveInventorySystem(b.value);
    assert.throws(() => store.saveInventorySystem(a.value), '이름 중복은 거부');
    assert.equal(validateInventoryInput({ name: '', type: 'DATABASE' }).ok, false);
    assert.equal(validateInventoryInput({ name: 'x', type: 'FOO' }).ok, false);

    const run = runDeterministicEvaluation({
      posture: store.getCurrentPosture(), rules: store.getAllRules(), trigger: 'MANUAL',
      rulesetVersion: 'r', lawBaselineVersion: 'l', previousComplianceRate: null,
    });
    const report = recommendInventory(store.listInventory(), [], run);
    const dbRec = report.recommendations.find((r) => r.systemId === db.id)!;
    assert.equal(dbRec.status, 'NOT_CONNECTED');
    assert.equal(dbRec.collector?.agentType, 'AGENT_TYPE_DB_INSPECTOR');
    assert.notEqual(dbRec.priority, 'LOW', '개인정보 운영 DB 미연결은 우선순위가 낮지 않다');
    assert.equal(report.recommendations.find((r) => r.name === '사내 위키')!.status, 'NO_COLLECTOR');
    assert.equal(report.summary.systems, 2);
    // 인벤토리에 없는 유형은 누락 팩트가 있으면 추천된다(AWS 등)
    assert.ok(report.missingSystemTypes.every((m) => m.type !== 'DATABASE'));

    // 같은 유형 에이전트가 등록되면 연결됨
    const agent = { agentType: 'AGENT_TYPE_DB_INSPECTOR' } as never;
    assert.equal(recommendInventory(store.listInventory(), [agent], run).recommendations.find((r) => r.systemId === db.id)!.status, 'CONNECTED');

    assert.ok(store.deleteInventorySystem(db.id));
    assert.equal(store.listInventory().length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('인증 실패·권한 거부가 감사 로그에 남고(토큰 값 제외) 401은 중복 억제됨, 인벤토리 API 권한', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-authlog-'));
  const prevTokens = process.env.AUDITPULSE_API_TOKENS;
  process.env.AUDITPULSE_API_TOKENS = 'admin:SYSTEM_ADMIN:admin-token-0123456789,aud:AUDITOR:auditor-token-0123456789';
  const { createApp } = await import('../src/index.js');
  const { app, store, monitor } = createApp(tmp);
  const server = app.listen(0);
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;
    const H = (t: string) => ({ Authorization: `Bearer ${t}`, 'Content-Type': 'application/json' });
    assert.equal((await fetch(`${base}/inventory`, { headers: { Authorization: 'Bearer wrong-token-value-xxxxx' } })).status, 401);
    assert.equal((await fetch(`${base}/inventory`, { headers: { Authorization: 'Bearer wrong-token-value-xxxxx' } })).status, 401);
    const body = JSON.stringify({ name: 'AWS 운영', type: 'AWS_ACCOUNT', environment: 'PROD' });
    assert.equal((await fetch(`${base}/inventory`, { method: 'POST', headers: H('auditor-token-0123456789'), body })).status, 403);
    const created = await fetch(`${base}/inventory`, { method: 'POST', headers: H('admin-token-0123456789'), body });
    assert.equal(created.status, 201);
    assert.equal((await fetch(`${base}/inventory`, { method: 'POST', headers: H('admin-token-0123456789'), body })).status, 409);
    const rec = await (await fetch(`${base}/inventory/recommendations`, { headers: H('auditor-token-0123456789') })).json() as { recommendations: Array<{ status: string }> };
    assert.equal(rec.recommendations[0].status, 'NOT_CONNECTED');
    await new Promise((r) => setTimeout(r, 50));
    const logs = store.getAuditLogs(50);
    assert.equal(logs.filter((l) => l.action === 'AUTH_FAILED').length, 1, '같은 출처의 401은 한 번만');
    assert.ok(logs.some((l) => l.action === 'PERMISSION_DENIED' && l.actor === 'aud'));
    assert.ok(logs.some((l) => l.action === 'INVENTORY_ADDED'));
    assert.ok(!JSON.stringify(logs).includes('wrong-token-value'), '토큰 값은 기록하지 않는다');
  } finally {
    server.close();
    monitor.stop?.();
    if (prevTokens === undefined) delete process.env.AUDITPULSE_API_TOKENS; else process.env.AUDITPULSE_API_TOKENS = prevTokens;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('개선 과제(Action Item): 미충족 항목 자동 생성, 충족 시 자동 해소, 회귀 시 재오픈', async () => {
  const { syncActionItemsFromEvaluation, sortAndSummarizeActionItems } = await import('../src/engine/actions.js');
  const { runDeterministicEvaluation } = await import('../src/engine/evaluator.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-act-'));
  try {
    const store = new AuditPulseStore(tmp);
    const posture = store.getCurrentPosture();
    const run1 = runDeterministicEvaluation({
      posture,
      rules: store.getAllRules(),
      trigger: 'MANUAL',
      rulesetVersion: '2026.3.0',
      lawBaselineVersion: 'x',
      previousComplianceRate: null,
    });
    const sync1 = syncActionItemsFromEvaluation(store, run1);
    assert.ok(sync1.created > 0);
    const logItem = store.listActionItems().find((i) => i.ruleId === 'RULE-TECH-004A');
    assert.ok(logItem && logItem.status === 'OPEN');

    // 접속기록 보관기간을 730일로 개선 후 재평가 -> 자동 RESOLVED 확인
    posture.facts['tech.access_log_retention_days'] = {
      value: 730,
      source: 'WEB_FORM',
      collectedAt: new Date().toISOString(),
    };
    const run2 = runDeterministicEvaluation({
      posture,
      rules: store.getAllRules(),
      trigger: 'POSTURE_UPDATE',
      rulesetVersion: '2026.3.0',
      lawBaselineVersion: 'x',
      previousComplianceRate: run1.summary.complianceRate,
    });
    const sync2 = syncActionItemsFromEvaluation(store, run2);
    assert.ok(sync2.autoResolved >= 1);
    const resolvedItem = store.listActionItems().find((i) => i.ruleId === 'RULE-TECH-004A');
    assert.equal(resolvedItem?.status, 'RESOLVED');

    // 다시 365일로 회귀 시 재오픈 확인
    posture.facts['tech.access_log_retention_days'].value = 365;
    const run3 = runDeterministicEvaluation({
      posture,
      rules: store.getAllRules(),
      trigger: 'POSTURE_UPDATE',
      rulesetVersion: '2026.3.0',
      lawBaselineVersion: 'x',
      previousComplianceRate: run2.summary.complianceRate,
    });
    const sync3 = syncActionItemsFromEvaluation(store, run3);
    assert.equal(sync3.reopened, 1);
    const summary = sortAndSummarizeActionItems(store.listActionItems());
    assert.ok(summary.summary.open >= 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('외부 알림(Slack/Webhook): 설정 검증, DRY_RUN, 실제 발송(Mock fetch), 중복 억제 및 정기 리포트 발송', async () => {
  const {
    NotificationDispatcher,
    buildNotificationPayload,
    loadNotificationSettings,
    saveNotificationSettings,
  } = await import('../src/engine/notifications.js');
  const { runDeterministicEvaluation } = await import('../src/engine/evaluator.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-ntf-'));
  try {
    const store = new AuditPulseStore(tmp);
    const dispatcher = new NotificationDispatcher(store);

    // 잘못된 URL 차단
    assert.throws(() => saveNotificationSettings(store, { webhookUrl: 'ftp://bad.example' }));
    assert.throws(() => saveNotificationSettings(store, { webhookUrl: 'http://127.0.0.1:8080/hook' }));
    assert.throws(() => saveNotificationSettings(store, { webhookUrl: 'http://169.254.169.254/latest/meta-data/' }));
    assert.throws(() => saveNotificationSettings(store, { webhookUrl: 'http://10.0.0.5/internal' }));

    // URL 미설정 시 DRY_RUN 기록
    saveNotificationSettings(store, { enabled: true, channelType: 'SLACK', webhookUrl: '' });
    const dry = await dispatcher.dispatch({
      eventType: 'TEST',
      title: '테스트',
      summary: '요약',
      force: true,
    });
    assert.equal(dry?.status, 'DRY_RUN');

    // Slack Block Kit 페이로드 생성 확인
    const slackPayload = buildNotificationPayload({
      channelType: 'SLACK',
      eventType: 'EVIDENCE_EXPIRING',
      title: '만료 임박',
      summary: '1건',
      details: ['내부관리계획 D-15'],
      timestamp: '2026-12-12T00:00:00Z',
    });
    assert.ok(Array.isArray(slackPayload.blocks));

    // Mock fetch로 실제 SENT 및 중복 억제 검증
    let calls = 0;
    const mockFetch = (async () => {
      calls += 1;
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    saveNotificationSettings(store, {
      enabled: true,
      channelType: 'WEBHOOK',
      webhookUrl: 'https://hooks.example.test/auditpulse',
    });
    const rawMeta = store.getMeta('notification_settings', '');
    assert.ok(!rawMeta.includes('https://hooks.example.test/auditpulse'), 'Webhook URL은 DB에 평문 저장되면 안 됨');
    assert.ok(rawMeta.includes('APENC1:'), 'Webhook URL은 AES-256-GCM(APENC1:)으로 암호화 저장되어야 함');
    assert.equal(loadNotificationSettings(store).webhookUrl, 'https://hooks.example.test/auditpulse');
    const sent1 = await dispatcher.dispatch({
      eventType: 'AGENT_OFFLINE',
      title: '오프라인',
      summary: 'host-01',
      dedupKey: 'offline:host-01',
      fetchImpl: mockFetch,
    });
    const sent2 = await dispatcher.dispatch({
      eventType: 'AGENT_OFFLINE',
      title: '오프라인',
      summary: 'host-01',
      dedupKey: 'offline:host-01',
      fetchImpl: mockFetch,
    });
    assert.equal(sent1?.status, 'SENT');
    assert.equal(sent2, null, '1시간 이내 동일 dedupKey 중복 억제');
    assert.equal(calls, 1);

    // 정기 리포트 발송 확인
    const run = runDeterministicEvaluation({
      posture: store.getCurrentPosture(),
      rules: store.getAllRules(),
      trigger: 'SCHEDULED',
      rulesetVersion: '2026.3.0',
      lawBaselineVersion: 'x',
      previousComplianceRate: null,
    });
    const rep = await dispatcher.sendEvaluationSummaryReport(run, true, mockFetch);
    assert.equal(rep?.status, 'SENT');
    assert.equal(calls, 2);
    assert.ok(store.listNotificationDeliveries(10).length >= 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('증적 파일 AES-256-GCM 암호화 저장, 변조 탐지, 복호화 다운로드 및 /auth/me 검증', async () => {
  const { decryptBuffer, encryptBuffer, isEncryptedPayload, resolveEvidenceKey } = await import('../src/engine/crypto.js');
  const { createApp } = await import('../src/index.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-enc-'));
  try {
    // 1. 순수 암호화/복호화 + 변조 차단
    const key = resolveEvidenceKey(tmp);
    const plain = Buffer.from('ISMS-P 내부관리계획 승인 증적 PDF 바이너리 데이터', 'utf-8');
    const enc = encryptBuffer(plain, key);
    assert.equal(isEncryptedPayload(enc), true);
    assert.ok(!enc.includes(plain), '디스크 저장본에 평문이 노출되면 안 됨');
    assert.deepEqual(decryptBuffer(enc, key), plain);

    // 1바이트 변조 시 GCM 인증 태그 실패
    const tampered = Buffer.from(enc);
    tampered[tampered.length - 1] ^= 0xff;
    assert.throws(() => decryptBuffer(tampered, key));

    // 2. REST API 업로드 -> 암호화 저장 -> 복호화 다운로드 -> /auth/me
    const { app, store, monitor } = createApp(tmp);
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;

      const meRes = await fetch(`${base}/auth/me`);
      assert.equal(meRes.status, 200);
      const me = (await meRes.json()) as { actor: { role: string } };
      assert.equal(me.actor.role, 'SYSTEM_ADMIN');

      const form = new FormData();
      form.append('factKey', 'admin.internal_management_plan_established');
      form.append('approvedDate', '2026-12-01');
      form.append('renewalCycleDays', '365');
      form.append('owner', '보안기획팀');
      form.append('file', new Blob([plain], { type: 'application/pdf' }), 'plan_2026.pdf');

      const upRes = await fetch(`${base}/posture/evidence`, { method: 'POST', body: form });
      assert.equal(upRes.status, 200);
      const upJson = (await upRes.json()) as { evidence: { encrypted: boolean; storedPath: string } };
      assert.equal(upJson.evidence.encrypted, true);

      // 디스크 저장본이 실제로 암호화되어 있는지 확인
      const onDisk = fs.readFileSync(upJson.evidence.storedPath);
      assert.equal(isEncryptedPayload(onDisk), true);

      // 다운로드 시 원본 평문과 100% 일치
      const dlRes = await fetch(`${base}/posture/evidence/admin.internal_management_plan_established/download`);
      assert.equal(dlRes.status, 200);
      const downloaded = Buffer.from(await dlRes.arrayBuffer());
      assert.deepEqual(downloaded, plain);

      // 허용되지 않은 확장자 차단
      const badForm = new FormData();
      badForm.append('factKey', 'admin.internal_management_plan_established');
      badForm.append('approvedDate', '2026-12-01');
      badForm.append('file', new Blob(['#!/bin/sh']), 'evil.sh');
      const badRes = await fetch(`${base}/posture/evidence`, { method: 'POST', body: badForm });
      assert.equal(badRes.status, 400);

      assert.ok(store.getAuditLogs(20).some((l) => l.action === 'EVIDENCE_DOWNLOADED'));
    } finally {
      server.close();
      monitor.stop?.();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
