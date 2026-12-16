import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AuditPulseStore } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { INITIAL_RULES } from '../src/engine/rules.js';
import { buildProvenance } from '../src/engine/provenance.js';
import {
  buildRuleFrameworkImpactMap,
  computeUnifiedStrictestBaseline,
  evaluateFrameworkFromRun,
  generateFrameworkMarkdownReport,
  getFrameworkPack,
  listFrameworkPacks,
} from '../src/engine/frameworks.js';

test('멀티 프레임워크 팩 6종(isms-p, iso27001, soc2, csap, efsr, pci-dss)이 동적으로 로드되고 Crosswalk 규칙 ID가 모두 유효하다', () => {
  const packs = listFrameworkPacks();
  const ids = packs.map((p) => p.manifest.id);
  assert.equal(ids[0], 'isms-p'); // 기본 팩 최상단 정렬
  for (const expected of ['iso27001', 'soc2', 'csap', 'efsr', 'pci-dss']) {
    assert.ok(ids.includes(expected), `프레임워크 팩 누락: ${expected}`);
  }

  const validRuleIds = new Set(INITIAL_RULES.map((r) => r.ruleId));
  for (const pack of packs) {
    assert.ok(pack.controls.length > 0, `${pack.manifest.id} controls 비어 있음`);
    if (pack.crosswalk) {
      for (const [ctrlCode, ruleIds] of Object.entries(pack.crosswalk)) {
        for (const ruleId of ruleIds) {
          assert.ok(
            validRuleIds.has(ruleId),
            `${pack.manifest.id} crosswalk ${ctrlCode} -> 존재하지 않는 규칙 ${ruleId}`,
          );
        }
      }
    }
  }
});

test('단일 EvaluationRun(Collect Once)으로 ISMS-P, ISO 27001, SOC 2 동시 판정 및 Markdown 리포트를 생성한다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-fw-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store);
  const run = monitor.executeEvaluation('INITIAL', 'tester');
  const provenance = buildProvenance(store, run);

  const ismsPack = getFrameworkPack('isms-p');
  const isoPack = getFrameworkPack('iso27001');
  const soc2Pack = getFrameworkPack('soc2');
  assert.ok(ismsPack && isoPack && soc2Pack);

  const ismsView = evaluateFrameworkFromRun(ismsPack, run);
  assert.equal(ismsView.summary.totalControls, 101);
  assert.equal(ismsView.summary.unmappedCount, 0);

  const isoView = evaluateFrameworkFromRun(isoPack, run);
  assert.equal(isoView.summary.totalControls, 25);
  assert.equal(isoView.summary.unmappedCount, 0);
  assert.equal(isoView.domainSummaries.length, 4);

  const soc2View = evaluateFrameworkFromRun(soc2Pack, run);
  assert.equal(soc2View.summary.totalControls, 18);
  assert.equal(soc2View.summary.unmappedCount, 0);
  assert.equal(soc2View.domainSummaries.length, 4);

  for (const [id, expectedControls] of [
    ['csap', 18],
    ['efsr', 20],
    ['pci-dss', 12],
  ] as const) {
    const pack = getFrameworkPack(id);
    assert.ok(pack, `${id} 팩 로드 실패`);
    const view = evaluateFrameworkFromRun(pack, run);
    assert.equal(view.summary.totalControls, expectedControls);
    assert.equal(view.summary.unmappedCount, 0);
  }

  const isoMd = generateFrameworkMarkdownReport(isoView, provenance);
  assert.ok(isoMd.includes('ISO/IEC 27001:2022'));
  assert.ok(isoMd.includes('A.8.5'));
  assert.ok(isoMd.includes(run.id));

  fs.rmSync(dir, { recursive: true, force: true });
});

test('프레임워크 준수율 산식이 메인 evaluator.ts와 일치한다(WARN=1.0, PARTIAL=0.0)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-fw-rate-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store);
  const run = monitor.executeEvaluation('INITIAL', 'tester');

  const fakeRun = {
    ...run,
    results: [
      { ...run.results[0], ruleId: 'R1', status: 'PASS' as const },
      { ...run.results[0], ruleId: 'R2', status: 'WARN' as const },
      { ...run.results[0], ruleId: 'R3', status: 'PARTIAL' as const },
      { ...run.results[0], ruleId: 'R4', status: 'FAIL' as const },
    ],
  };

  const fakePack = {
    manifest: {
      id: 'test-fw',
      name: 'Test FW',
      shortName: 'TEST',
      version: '1.0',
      jurisdiction: 'KR',
      category: 'internal' as const,
      description: 'test',
      controlsFile: 'controls.csv',
      domains: ['D1'],
    },
    dir,
    controls: [
      { code: 'C1', name: 'Pass', domain: 'D1' },
      { code: 'C2', name: 'Warn', domain: 'D1' },
      { code: 'C3', name: 'Partial', domain: 'D1' },
      { code: 'C4', name: 'Fail', domain: 'D1' },
    ],
    crosswalk: { C1: ['R1'], C2: ['R2'], C3: ['R3'], C4: ['R4'] },
    conditions: null,
  };

  const view = evaluateFrameworkFromRun(fakePack, fakeRun);
  // PASS(1) + WARN(1) = 2 / 4 = 50% (구 가중치 방식이면 (1 + 0.8 + 0.5)/4 = 57.5%였음)
  assert.equal(view.summary.complianceRate, 50);
  assert.equal(view.domainSummaries[0].complianceRate, 50);

  fs.rmSync(dir, { recursive: true, force: true });
});

test('외부 인증별 conditions.json 강화 임계치(PCI-DSS 비밀번호 12자·취약점 90일, EFSR 로그 1825일)와 통합 최강 기준선이 정확히 동작한다', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-fw-cond-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store);

  const nowIso = new Date().toISOString();
  const basePosture = store.getCurrentPosture();
  // ISMS-P는 충족(비밀번호 8자, 취약점 180일, 로그 730일)하지만 PCI-DSS(12자/90일)·EFSR(1825일)에는 미달하는 현황 설정
  const posture = {
    ...basePosture,
    id: 'posture-diverge',
    updatedAt: new Date(Date.now() + 1000).toISOString(),
    facts: {
      ...basePosture.facts,
      'tech.password_min_length': { value: 8, source: 'WEB_FORM' as const, collectedAt: nowIso },
      'tech.password_complexity_types': { value: 3, source: 'WEB_FORM' as const, collectedAt: nowIso },
      'tech.vulnerability_scan_interval_days': { value: 180, source: 'WEB_FORM' as const, collectedAt: nowIso },
      'tech.access_log_retention_days': { value: 730, source: 'WEB_FORM' as const, collectedAt: nowIso },
    },
  };
  store.savePostureSnapshot(posture);
  const run = monitor.executeEvaluation('POSTURE_UPDATE', 'tester');

  const ismsRulePw = run.results.find((r) => r.ruleId === 'RULE-TECH-002');
  assert.equal(ismsRulePw?.status, 'PASS');

  const pciPack = getFrameworkPack('pci-dss')!;
  const efsrPack = getFrameworkPack('efsr')!;
  const ismsPack = getFrameworkPack('isms-p')!;

  const pciView = evaluateFrameworkFromRun(pciPack, run, posture);
  const pci8 = pciView.controls.find((c) => c.code === 'PCI-8.1');
  const pci11 = pciView.controls.find((c) => c.code === 'PCI-11.1');
  assert.equal(pci8?.status, 'FAIL');
  assert.ok(pci8?.reasons.some((r) => r.includes('PCI-DSS 추가 기준') && r.includes('password_min_length')));
  assert.equal(pci11?.status, 'FAIL');

  const efsrView = evaluateFrameworkFromRun(efsrPack, run, posture);
  const efsr35 = efsrView.controls.find((c) => c.code === 'EFSR-3.5');
  assert.equal(efsr35?.status, 'FAIL');
  assert.ok(efsr35?.reasons.some((r) => r.includes('전자금융규정 추가 기준') && r.includes('1825')));

  // 통합 최강 기준선(Unified Strictest Baseline) 검증
  const baseline = computeUnifiedStrictestBaseline([ismsPack, pciPack, efsrPack], store.getAllRules(), posture);
  const pwReq = baseline.items.find((i) => i.factKey === 'tech.password_min_length');
  assert.equal(pwReq?.strictestCondition.value, 12);
  assert.equal(pwReq?.hasDivergentThresholds, true);
  assert.equal(pwReq?.currentStatus, 'FAIL');
  assert.ok(pwReq?.drivingFrameworks.some((d) => d.frameworkId === 'pci-dss'));

  const vulnReq = baseline.items.find((i) => i.factKey === 'tech.vulnerability_scan_interval_days');
  assert.equal(vulnReq?.strictestCondition.value, 90);
  assert.equal(vulnReq?.currentStatus, 'FAIL');

  const logReq = baseline.items.find((i) => i.factKey === 'tech.access_log_retention_days');
  assert.equal(logReq?.strictestCondition.value, 1825);
  assert.equal(logReq?.currentStatus, 'FAIL');

  // 규칙별 멀티 프레임워크 영향 맵 검증
  const impactMap = buildRuleFrameworkImpactMap(listFrameworkPacks(), store.getAllRules());
  assert.ok((impactMap.get('RULE-TECH-001')?.length ?? 0) >= 6);

  fs.rmSync(dir, { recursive: true, force: true });
});
