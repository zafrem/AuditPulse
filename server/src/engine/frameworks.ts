import fs from 'node:fs';
import path from 'node:path';
import { FRAMEWORKS_DIR } from '../paths.js';
import type { ConditionClause, EvaluationRule, EvaluationRun, EvaluationStatus, PostureSnapshot, RuleEvaluationItem } from '../types.js';
import { loadControlMaster, type ControlMaster } from './controls.js';
import { evaluateSingleCondition } from './evaluator.js';
import { getFactField } from './schema.js';
import { provenanceLines, type Provenance } from './provenance.js';

export interface FrameworkManifest {
  id: string;
  name: string;
  shortName: string;
  version: string;
  jurisdiction: string;
  category: 'certification' | 'regulation' | 'internal';
  isDefault?: boolean;
  description: string;
  controlsFile: string;
  crosswalkFile?: string;
  /** 통제코드별 자체 정형 평가 조건(사내 내규 강화/완화 임계치 등) */
  conditionsFile?: string;
  lawsDir?: string;
  docs?: Record<string, string>;
  domains: string[];
}

export interface LoadedFrameworkPack {
  manifest: FrameworkManifest;
  dir: string;
  controls: ControlMaster[];
  /** 통제코드 -> AuditPulse 규칙 ID 목록 (미지정 시 기본 isms-p 직접 매핑 사용) */
  crosswalk: Record<string, string[]> | null;
  /** 통제코드 -> 자체 정형 조건 (사내 내규는 대체 평가, 외부 인증 팩은 추가 강화 기준 보수적 병합) */
  conditions: Record<string, ConditionClause | ConditionClause[]> | null;
}

export type FrameworkControlStatus = EvaluationStatus | 'UNMAPPED';

export interface FrameworkControlResult {
  code: string;
  name: string;
  domain: string;
  status: FrameworkControlStatus;
  linkedRuleIds: string[];
  reasons: string[];
}

export interface FrameworkDomainSummary {
  domain: string;
  total: number;
  applicable: number;
  pass: number;
  warn: number;
  partial: number;
  fail: number;
  unknown: number;
  na: number;
  unmapped: number;
  complianceRate: number;
}

export interface FrameworkEvaluationView {
  framework: {
    id: string;
    name: string;
    shortName: string;
    version: string;
    jurisdiction: string;
    category: FrameworkManifest['category'];
    isDefault: boolean;
    description: string;
  };
  sourceEvaluationId: string;
  evaluatedAt: string;
  companyName: string;
  summary: {
    totalControls: number;
    mappedControls: number;
    applicableControls: number;
    passCount: number;
    warnCount: number;
    partialCount: number;
    failCount: number;
    unknownCount: number;
    naCount: number;
    unmappedCount: number;
    complianceRate: number;
  };
  domainSummaries: FrameworkDomainSummary[];
  controls: FrameworkControlResult[];
}

const WORST_PRIORITY: Record<EvaluationStatus, number> = {
  FAIL: 5,
  UNKNOWN: 4,
  PARTIAL: 3,
  WARN: 2,
  PASS: 1,
  'N/A': 0,
};

function loadPackFromDir(packDir: string): LoadedFrameworkPack | null {
  const manifestPath = path.join(packDir, 'framework.json');
  if (!fs.existsSync(manifestPath)) return null;
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf-8')) as FrameworkManifest;
  const controlsPath = path.join(packDir, manifest.controlsFile || 'controls.csv');
  const controls = loadControlMaster(controlsPath) ?? [];

  let crosswalk: Record<string, string[]> | null = null;
  if (manifest.crosswalkFile) {
    const cwPath = path.join(packDir, manifest.crosswalkFile);
    if (fs.existsSync(cwPath)) {
      crosswalk = JSON.parse(fs.readFileSync(cwPath, 'utf-8')) as Record<string, string[]>;
    }
  }

  let conditions: Record<string, ConditionClause | ConditionClause[]> | null = null;
  if (manifest.conditionsFile) {
    const condPath = path.join(packDir, manifest.conditionsFile);
    if (fs.existsSync(condPath)) {
      conditions = JSON.parse(fs.readFileSync(condPath, 'utf-8')) as Record<string, ConditionClause | ConditionClause[]>;
    }
  }

  return { manifest, dir: packDir, controls, crosswalk, conditions };
}

/**
 * frameworks/* 아래의 모든 프레임워크 팩을 동적으로 로드한다.
 * 기본 팩(isDefault=true)을 맨 앞에 두고 나머지는 id 순으로 정렬한다.
 */
export function listFrameworkPacks(frameworksDir = FRAMEWORKS_DIR): LoadedFrameworkPack[] {
  if (!fs.existsSync(frameworksDir)) return [];
  const entries = fs.readdirSync(frameworksDir, { withFileTypes: true });
  const packs: LoadedFrameworkPack[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const loaded = loadPackFromDir(path.join(frameworksDir, entry.name));
    if (loaded) packs.push(loaded);
  }
  packs.sort((a, b) => {
    if (Boolean(a.manifest.isDefault) !== Boolean(b.manifest.isDefault)) {
      return a.manifest.isDefault ? -1 : 1;
    }
    return a.manifest.id.localeCompare(b.manifest.id);
  });
  return packs;
}

export function getFrameworkPack(id: string, frameworksDir = FRAMEWORKS_DIR): LoadedFrameworkPack | null {
  const packs = listFrameworkPacks(frameworksDir);
  return packs.find((p) => p.manifest.id === id) ?? null;
}

function rollupStatuses(items: RuleEvaluationItem[]): EvaluationStatus {
  const nonNa = items.filter((i) => i.status !== 'N/A');
  if (nonNa.length === 0) return 'N/A';
  let worst: EvaluationStatus = 'PASS';
  for (const item of nonNa) {
    if (WORST_PRIORITY[item.status] > WORST_PRIORITY[worst]) {
      worst = item.status;
    }
  }
  return worst;
}

/**
 * 단일 EvaluationRun(Collect Once)을 임의의 프레임워크 팩 기준(Comply Many)으로 투영 평가한다.
 * 팩에 자체 조건(conditions.json)이 정의되어 있고 posture가 전달되면 커스텀 임계치를 직접 결정론적 평가한다.
 */
export function evaluateFrameworkFromRun(
  pack: LoadedFrameworkPack,
  run: EvaluationRun,
  posture?: PostureSnapshot,
  referenceDate?: Date,
): FrameworkEvaluationView {
  const refDate = referenceDate ?? new Date(run.executedAt);
  const byRuleId = new Map(run.results.map((r) => [r.ruleId, r]));
  const byControlCode = new Map<string, RuleEvaluationItem[]>();
  for (const r of run.results) {
    const list = byControlCode.get(r.ismspControlCode) ?? [];
    list.push(r);
    byControlCode.set(r.ismspControlCode, list);
  }

  const controlResults: FrameworkControlResult[] = pack.controls.map((ctrl) => {
    let linked: RuleEvaluationItem[] = [];
    if (pack.crosswalk) {
      const ruleIds = pack.crosswalk[ctrl.code] ?? [];
      linked = ruleIds
        .map((id) => byRuleId.get(id))
        .filter((x): x is RuleEvaluationItem => Boolean(x));
    } else {
      linked = byControlCode.get(ctrl.code) ?? [];
    }

    const rawCond = pack.conditions?.[ctrl.code];
    const customConditions = rawCond ? (Array.isArray(rawCond) ? rawCond : [rawCond]) : [];

    if (customConditions.length > 0 && posture) {
      const condEvals = customConditions.map((c) => evaluateSingleCondition(c, posture, refDate));
      const condStatuses = condEvals.map((e) => e.status);

      // 사내 내규(internal) 팩은 자체 조건이 최우선이며, 외부 인증/규제 팩은 Crosswalk 규칙 + 자체 강화 조건을 보수적으로 병합한다.
      const isInternal = pack.manifest.category === 'internal';
      const combinedStatuses: EvaluationStatus[] = isInternal
        ? condStatuses
        : [...linked.map((r) => r.status), ...condStatuses];

      const nonNa = combinedStatuses.filter((s) => s !== 'N/A');
      let worst: EvaluationStatus = 'N/A';
      if (nonNa.length > 0) {
        worst = 'PASS';
        for (const st of nonNa) {
          if (WORST_PRIORITY[st] > WORST_PRIORITY[worst]) worst = st;
        }
      }

      const reasons = isInternal
        ? condEvals.map((e) => `[${e.status}] 자체 기준 평가: ${e.detail}`)
        : [
            ...linked.map((r) => `[${r.status}] ${r.ruleId}: ${r.reason}`),
            ...condEvals.map((e) => `[${e.status}] ${pack.manifest.shortName} 추가 기준: ${e.detail}`),
          ];

      return {
        code: ctrl.code,
        name: ctrl.name,
        domain: ctrl.domain,
        status: worst,
        linkedRuleIds: linked.map((r) => r.ruleId),
        reasons,
      };
    }

    if (linked.length === 0) {
      return {
        code: ctrl.code,
        name: ctrl.name,
        domain: ctrl.domain,
        status: 'UNMAPPED',
        linkedRuleIds: [],
        reasons: ['연결된 자동·정형 평가 규칙이 없습니다(수동 확인 필요).'],
      };
    }

    return {
      code: ctrl.code,
      name: ctrl.name,
      domain: ctrl.domain,
      status: rollupStatuses(linked),
      linkedRuleIds: linked.map((r) => r.ruleId),
      reasons: linked.map((r) => `[${r.status}] ${r.ruleId}: ${r.reason}`),
    };
  });

  const domainOrder =
    pack.manifest.domains.length > 0
      ? pack.manifest.domains
      : Array.from(new Set(controlResults.map((c) => c.domain)));

  const domainSummaries: FrameworkDomainSummary[] = domainOrder.map((domain) => {
    const rows = controlResults.filter((c) => c.domain === domain);
    const pass = rows.filter((r) => r.status === 'PASS').length;
    const warn = rows.filter((r) => r.status === 'WARN').length;
    const partial = rows.filter((r) => r.status === 'PARTIAL').length;
    const fail = rows.filter((r) => r.status === 'FAIL').length;
    const unknown = rows.filter((r) => r.status === 'UNKNOWN').length;
    const na = rows.filter((r) => r.status === 'N/A').length;
    const unmapped = rows.filter((r) => r.status === 'UNMAPPED').length;
    const mapped = rows.length - unmapped;
    const applicable = mapped - na;
    // 메인 evaluator.ts와 동일한 기준: WARN은 현재 충족(만료 임박 경고), PARTIAL/FAIL/UNKNOWN은 미충족
    const complianceRate =
      applicable > 0 ? Math.round(((pass + warn) / applicable) * 1000) / 10 : mapped > 0 ? 100 : 0;
    return { domain, total: rows.length, applicable, pass, warn, partial, fail, unknown, na, unmapped, complianceRate };
  });

  const passCount = controlResults.filter((r) => r.status === 'PASS').length;
  const warnCount = controlResults.filter((r) => r.status === 'WARN').length;
  const partialCount = controlResults.filter((r) => r.status === 'PARTIAL').length;
  const failCount = controlResults.filter((r) => r.status === 'FAIL').length;
  const unknownCount = controlResults.filter((r) => r.status === 'UNKNOWN').length;
  const naCount = controlResults.filter((r) => r.status === 'N/A').length;
  const unmappedCount = controlResults.filter((r) => r.status === 'UNMAPPED').length;
  const mappedControls = controlResults.length - unmappedCount;
  const applicableControls = mappedControls - naCount;
  const complianceRate =
    applicableControls > 0
      ? Math.round(((passCount + warnCount) / applicableControls) * 1000) / 10
      : mappedControls > 0
        ? 100
        : 0;

  return {
    framework: {
      id: pack.manifest.id,
      name: pack.manifest.name,
      shortName: pack.manifest.shortName,
      version: pack.manifest.version,
      jurisdiction: pack.manifest.jurisdiction,
      category: pack.manifest.category,
      isDefault: Boolean(pack.manifest.isDefault),
      description: pack.manifest.description,
    },
    sourceEvaluationId: run.id,
    evaluatedAt: run.executedAt,
    companyName: run.companyName,
    summary: {
      totalControls: controlResults.length,
      mappedControls,
      applicableControls,
      passCount,
      warnCount,
      partialCount,
      failCount,
      unknownCount,
      naCount,
      unmappedCount,
      complianceRate,
    },
    domainSummaries,
    controls: controlResults,
  };
}

export function generateFrameworkMarkdownReport(
  view: FrameworkEvaluationView,
  provenance?: Provenance,
): string {
  const lines: string[] = [];
  lines.push(`# AuditPulse ${view.framework.name} 준수 현황 리포트`);
  lines.push('');
  lines.push(`- **대상 기업**: ${view.companyName}`);
  lines.push(`- **프레임워크**: ${view.framework.id} (${view.framework.version}, ${view.framework.jurisdiction})`);
  lines.push(`- **기준 평가 ID**: \`${view.sourceEvaluationId}\` (${view.evaluatedAt})`);
  lines.push('');
  if (provenance) {
    lines.push('> **출처 요약**');
    for (const l of provenanceLines(provenance)) lines.push(`> - ${l}`);
    lines.push('');
  }
  const s = view.summary;
  lines.push(`## 1. 종합 요약`);
  lines.push('');
  lines.push(`| 지표 | 결과 |`);
  lines.push(`| --- | --- |`);
  lines.push(`| 종합 준수율 | **${s.complianceRate}%** |`);
  lines.push(`| 매핑 / 전체 통제 | ${s.mappedControls} / ${s.totalControls} (적용 ${s.applicableControls} · N/A ${s.naCount} · 미매핑 ${s.unmappedCount}) |`);
  lines.push(`| 충족(PASS) / 임박(WARN) / 부분(PARTIAL) | ${s.passCount} / ${s.warnCount} / ${s.partialCount} |`);
  lines.push(`| 미충족(FAIL) / 판정불가(UNKNOWN) | ${s.failCount} / ${s.unknownCount} |`);
  lines.push('');
  lines.push(`## 2. 영역별 현황`);
  lines.push('');
  lines.push(`| 영역 | 적용/전체 | 충족 | 임박 | 미충족 | 판정불가 | 준수율 |`);
  lines.push(`| --- | --- | ---: | ---: | ---: | ---: | ---: |`);
  for (const d of view.domainSummaries) {
    lines.push(`| ${d.domain} | ${d.applicable}/${d.total} | ${d.pass} | ${d.warn} | ${d.fail + d.partial} | ${d.unknown} | **${d.complianceRate}%** |`);
  }
  lines.push('');
  lines.push(`## 3. 통제항목별 상세 매핑 결과`);
  lines.push('');
  lines.push(`| 코드 | 통제항목 | 영역 | 상태 | 연계 규칙 |`);
  lines.push(`| --- | --- | --- | --- | --- |`);
  for (const c of view.controls) {
    lines.push(`| ${c.code} | ${c.name} | ${c.domain} | **${c.status}** | ${c.linkedRuleIds.join(', ') || '-'} |`);
  }
  lines.push('');
  lines.push(`> **면책 고지**: 본 리포트는 AuditPulse에서 수집·정규화된 공통 팩트를 ${view.framework.shortName} 통제 기준에 자동 매핑해 산출한 내부 자체 점검 참고 자료이며, 공인 인증심사를 대체하지 않습니다.`);
  return lines.join('\n');
}

export interface FrameworkImpactRef {
  frameworkId: string;
  shortName: string;
  controlCodes: string[];
}

/**
 * 규칙 ID별로 영향을 받는 모든 프레임워크 팩과 통제코드를 역인덱싱한다.
 * 개선과제(Action Item) 우선순위 및 "1건 조치 시 동시 개선 인증 수" 표시에 사용한다.
 */
export function buildRuleFrameworkImpactMap(
  packs: LoadedFrameworkPack[],
  rules: EvaluationRule[],
): Map<string, FrameworkImpactRef[]> {
  const byRule = new Map<string, Map<string, { shortName: string; codes: Set<string> }>>();

  for (const pack of packs) {
    for (const ctrl of pack.controls) {
      const ruleIds = pack.crosswalk
        ? pack.crosswalk[ctrl.code] ?? []
        : rules.filter((r) => r.ismspControlCode === ctrl.code).map((r) => r.ruleId);
      for (const rid of ruleIds) {
        let fwMap = byRule.get(rid);
        if (!fwMap) {
          fwMap = new Map();
          byRule.set(rid, fwMap);
        }
        let entry = fwMap.get(pack.manifest.id);
        if (!entry) {
          entry = { shortName: pack.manifest.shortName, codes: new Set() };
          fwMap.set(pack.manifest.id, entry);
        }
        entry.codes.add(ctrl.code);
      }
    }
  }

  const out = new Map<string, FrameworkImpactRef[]>();
  for (const [rid, fwMap] of byRule.entries()) {
    out.set(
      rid,
      Array.from(fwMap.entries()).map(([frameworkId, v]) => ({
        frameworkId,
        shortName: v.shortName,
        controlCodes: Array.from(v.codes),
      })),
    );
  }
  return out;
}

export interface UnifiedBaselineRequirement {
  factKey: string;
  label: string;
  strictestCondition: ConditionClause;
  currentStatus: 'PASS' | 'FAIL' | 'UNKNOWN';
  observedValue: unknown;
  observedSource: string | null;
  detail: string;
  drivingFrameworks: Array<{ frameworkId: string; shortName: string }>;
  allFrameworks: Array<{ frameworkId: string; shortName: string }>;
  hasDivergentThresholds: boolean;
}

export interface UnifiedStrictestBaseline {
  selectedFrameworks: Array<{ id: string; shortName: string; name: string }>;
  totalFacts: number;
  passCount: number;
  failCount: number;
  unknownCount: number;
  divergentCount: number;
  readinessRate: number;
  items: UnifiedBaselineRequirement[];
}

interface FactCandidate {
  clause: ConditionClause;
  frameworkId: string;
  shortName: string;
}

const TLS_RANK: Record<string, number> = { NONE: 0, TLS_1_0: 1, TLS_1_2: 2, TLS_1_3: 3 };

function synthesizeStrictestClause(factKey: string, candidates: FactCandidate[]): {
  clause: ConditionClause;
  drivers: FactCandidate[];
  divergent: boolean;
} {
  const uniqueExprs = new Set(candidates.map((c) => `${c.clause.op}:${JSON.stringify(c.clause.value)}`));
  const divergent = uniqueExprs.size > 1;

  // 숫자형 >= / > : 최댓값이 가장 엄격
  const gteCands = candidates.filter((c) => (c.clause.op === '>=' || c.clause.op === '>') && typeof c.clause.value === 'number');
  if (gteCands.length > 0 && gteCands.length === candidates.length) {
    const maxVal = Math.max(...gteCands.map((c) => Number(c.clause.value)));
    const drivers = gteCands.filter((c) => Number(c.clause.value) === maxVal);
    return { clause: { fact: factKey, op: drivers[0].clause.op, value: maxVal }, drivers, divergent };
  }

  // 숫자형 <= / < : 최솟값이 가장 엄격
  const lteCands = candidates.filter((c) => (c.clause.op === '<=' || c.clause.op === '<') && typeof c.clause.value === 'number');
  if (lteCands.length > 0 && lteCands.length === candidates.length) {
    const minVal = Math.min(...lteCands.map((c) => Number(c.clause.value)));
    const drivers = lteCands.filter((c) => Number(c.clause.value) === minVal);
    return { clause: { fact: factKey, op: drivers[0].clause.op, value: minVal }, drivers, divergent };
  }

  // multi_select contains_all : 모든 인증의 요구 항목 합집합이 가장 엄격
  const listCands = candidates.filter((c) => c.clause.op === 'contains_all' && Array.isArray(c.clause.value));
  if (listCands.length > 0 && listCands.length === candidates.length) {
    const union = Array.from(new Set(listCands.flatMap((c) => c.clause.value as string[]))).sort();
    return { clause: { fact: factKey, op: 'contains_all', value: union }, drivers: listCands, divergent };
  }

  // enum in (예: TLS 버전) : 교집합 또는 가장 높은 최소 등급
  const inCands = candidates.filter((c) => c.clause.op === 'in' && Array.isArray(c.clause.value));
  if (inCands.length > 0 && inCands.length === candidates.length) {
    let common = new Set<string>(inCands[0].clause.value as string[]);
    for (let i = 1; i < inCands.length; i += 1) {
      const next = new Set(inCands[i].clause.value as string[]);
      common = new Set(Array.from(common).filter((v) => next.has(v)));
    }
    if (common.size > 0) {
      const vals = Array.from(common);
      const minRank = Math.min(...vals.map((v) => TLS_RANK[v] ?? 0));
      const drivers = inCands.filter((c) => {
        const arr = c.clause.value as string[];
        return Math.min(...arr.map((v) => TLS_RANK[v] ?? 0)) >= minRank;
      });
      return { clause: { fact: factKey, op: 'in', value: vals }, drivers: drivers.length ? drivers : inCands, divergent };
    }
  }

  // 그 외(불리언 == true 등): 첫 후보 기준
  const trueDrivers = candidates.filter((c) => c.clause.op === '==' && c.clause.value === true);
  if (trueDrivers.length > 0) {
    return { clause: trueDrivers[0].clause, drivers: trueDrivers, divergent };
  }
  return { clause: candidates[0].clause, drivers: [candidates[0]], divergent };
}

/**
 * 선택한 여러 인증/규제 프레임워크를 한 번에 통과하기 위한
 * "통합 최강 기준선(Unified Strictest Baseline)"을 자동 합성하고 현재 현황과 대조한다.
 */
export function computeUnifiedStrictestBaseline(
  selectedPacks: LoadedFrameworkPack[],
  rules: EvaluationRule[],
  posture: PostureSnapshot,
  referenceDate = new Date(),
): UnifiedStrictestBaseline {
  const activeRuleMap = new Map(rules.filter((r) => r.status === 'ACTIVE').map((r) => [r.ruleId, r]));
  const byFact = new Map<string, FactCandidate[]>();

  const pushClause = (clause: ConditionClause, fwId: string, shortName: string) => {
    const arr = byFact.get(clause.fact) ?? [];
    arr.push({ clause, frameworkId: fwId, shortName });
    byFact.set(clause.fact, arr);
  };

  for (const pack of selectedPacks) {
    const fwId = pack.manifest.id;
    const shortName = pack.manifest.shortName;
    for (const ctrl of pack.controls) {
      const rawCond = pack.conditions?.[ctrl.code];
      const customConditions = rawCond ? (Array.isArray(rawCond) ? rawCond : [rawCond]) : [];
      for (const cc of customConditions) {
        pushClause(cc, fwId, shortName);
      }

      // 사내 내규(internal)에 자체 조건이 있으면 Crosswalk 규칙 조건은 중복 합산하지 않음
      if (pack.manifest.category === 'internal' && customConditions.length > 0) continue;

      const ruleIds = pack.crosswalk
        ? pack.crosswalk[ctrl.code] ?? []
        : rules.filter((r) => r.status === 'ACTIVE' && r.ismspControlCode === ctrl.code).map((r) => r.ruleId);

      for (const rid of ruleIds) {
        const rule = activeRuleMap.get(rid);
        if (!rule) continue;
        // 적용 조건(applicability)이 현재 기업 프로필에 해당하지 않는 규칙은 통합 기준선에서 제외
        if (rule.applicability) {
          const allApp = rule.applicability.all ?? [];
          const anyApp = rule.applicability.any ?? [];
          const appFail =
            allApp.some((cl) => evaluateSingleCondition(cl, posture, referenceDate).status === 'FAIL') ||
            (anyApp.length > 0 && anyApp.every((cl) => evaluateSingleCondition(cl, posture, referenceDate).status === 'FAIL'));
          if (appFail) continue;
        }
        for (const cl of rule.evaluation.all ?? []) {
          pushClause(cl, fwId, shortName);
        }
      }
    }
  }

  const dedupeFws = (list: FactCandidate[]) => {
    const map = new Map<string, { frameworkId: string; shortName: string }>();
    for (const item of list) map.set(item.frameworkId, { frameworkId: item.frameworkId, shortName: item.shortName });
    return Array.from(map.values());
  };

  const items: UnifiedBaselineRequirement[] = [];
  for (const [factKey, cands] of byFact.entries()) {
    const { clause, drivers, divergent } = synthesizeStrictestClause(factKey, cands);
    const evalRes = evaluateSingleCondition(clause, posture, referenceDate);
    const field = getFactField(factKey);
    items.push({
      factKey,
      label: field?.label ?? factKey,
      strictestCondition: clause,
      currentStatus: evalRes.status,
      observedValue: evalRes.observedValue,
      observedSource: evalRes.observedSource,
      detail: evalRes.detail,
      drivingFrameworks: dedupeFws(drivers),
      allFrameworks: dedupeFws(cands),
      hasDivergentThresholds: divergent,
    });
  }

  const statusOrder = { FAIL: 0, UNKNOWN: 1, PASS: 2 } as const;
  items.sort((a, b) => {
    if (a.hasDivergentThresholds !== b.hasDivergentThresholds) return a.hasDivergentThresholds ? -1 : 1;
    const s = statusOrder[a.currentStatus] - statusOrder[b.currentStatus];
    if (s !== 0) return s;
    const f = b.allFrameworks.length - a.allFrameworks.length;
    if (f !== 0) return f;
    return a.factKey.localeCompare(b.factKey);
  });

  const passCount = items.filter((i) => i.currentStatus === 'PASS').length;
  const failCount = items.filter((i) => i.currentStatus === 'FAIL').length;
  const unknownCount = items.filter((i) => i.currentStatus === 'UNKNOWN').length;
  const divergentCount = items.filter((i) => i.hasDivergentThresholds).length;
  const readinessRate = items.length > 0 ? Math.round((passCount / items.length) * 1000) / 10 : 100;

  return {
    selectedFrameworks: selectedPacks.map((p) => ({
      id: p.manifest.id,
      shortName: p.manifest.shortName,
      name: p.manifest.name,
    })),
    totalFacts: items.length,
    passCount,
    failCount,
    unknownCount,
    divergentCount,
    readinessRate,
    items,
  };
}

/**
 * 특정 프레임워크 투영 결과(FrameworkEvaluationView)를 공용 리포트 생성기(PDF/Excel/CSV/MD/JSON)가
 * 소비하는 EvaluationRun 형태로 변환한다.
 */
export function projectFrameworkViewToEvaluationRun(view: FrameworkEvaluationView, baseRun: EvaluationRun): EvaluationRun {
  const ruleById = new Map(baseRun.results.map((r) => [r.ruleId, r]));
  const sevRank: Record<RuleEvaluationItem['severity'], number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

  const results: RuleEvaluationItem[] = view.controls.map((ctrl) => {
    const linked = ctrl.linkedRuleIds.map((id) => ruleById.get(id)).filter((r): r is RuleEvaluationItem => Boolean(r));
    const worstSev =
      linked.length > 0
        ? linked.reduce((best, cur) => (sevRank[cur.severity] < sevRank[best] ? cur.severity : best), linked[0].severity)
        : 'MEDIUM';
    const lawReferences = linked.flatMap((r) => r.lawReferences).slice(0, 6);
    const primary = linked.find((r) => r.status === 'FAIL' || r.status === 'PARTIAL' || r.status === 'WARN') ?? linked[0];
    const isUnmapped = ctrl.status === 'UNMAPPED';
    return {
      ruleId: primary?.ruleId ?? `FW-${view.framework.id.toUpperCase()}-${ctrl.code}`,
      ruleVersion: view.framework.version,
      domain: ctrl.domain as RuleEvaluationItem['domain'],
      ismspControlCode: ctrl.code,
      ismspControlName: ctrl.name,
      title: ctrl.name,
      severity: worstSev,
      status: ctrl.status === 'UNMAPPED' ? 'UNKNOWN' : ctrl.status,
      reason: isUnmapped ? '매핑된 점검 규칙이 없습니다.' : ctrl.reasons.join(' / ') || (primary?.reason ?? '-'),
      observedFacts: primary?.observedFacts ?? {},
      dataQuality: primary?.dataQuality,
      evidenceStatus: primary?.evidenceStatus,
      lawReferences,
      remediation: primary?.remediation ?? {
        title: `${ctrl.code} 통제 보완`,
        action: isUnmapped ? '해당 통제코드에 대한 수동 증적 또는 Crosswalk 규칙을 매핑하세요.' : '연결된 통제 기준을 충족하도록 설정 및 증적을 보완하세요.',
        references: [],
      },
    };
  });

  const criticalFailCount = results.filter((r) => (r.status === 'FAIL' || r.status === 'PARTIAL') && r.severity === 'CRITICAL').length;
  const highFailCount = results.filter((r) => (r.status === 'FAIL' || r.status === 'PARTIAL') && r.severity === 'HIGH').length;

  return {
    ...baseRun,
    rulesetVersion: `${view.framework.shortName} ${view.framework.version}`,
    lawBaselineVersion: view.framework.jurisdiction,
    summary: {
      totalRules: view.summary.totalControls,
      applicableRules: view.summary.applicableControls,
      passCount: view.summary.passCount,
      warnCount: view.summary.warnCount,
      partialCount: view.summary.partialCount,
      failCount: view.summary.failCount,
      naCount: view.summary.naCount,
      unknownCount: view.summary.unknownCount + view.summary.unmappedCount,
      complianceRate: view.summary.complianceRate,
      previousComplianceRate: null,
      deltaRate: null,
      criticalFailCount,
      highFailCount,
      domainSummaries: view.domainSummaries.map((d) => ({
        domain: d.domain as RuleEvaluationItem['domain'],
        total: d.total,
        applicable: d.applicable,
        pass: d.pass,
        warn: d.warn,
        partial: d.partial,
        fail: d.fail,
        na: d.na,
        unknown: d.unknown + d.unmapped,
        complianceRate: d.complianceRate,
      })),
    },
    results,
  };
}
