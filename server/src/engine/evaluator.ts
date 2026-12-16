import crypto from 'node:crypto';
import { canonicalJson, sha256Hex } from './hash.js';
import { describeAge, isStaleFact } from './freshness.js';
import { isOverrideActive } from './merge.js';
import type {
  ConditionClause,
  DataQualityIssue,
  ConditionGroup,
  DomainSummary,
  EvaluationRule,
  EvaluationRun,
  EvaluationStatus,
  IsmspDomain,
  InputSource,
  PostureSnapshot,
  RuleEvaluationItem,
} from '../types.js';

const ALL_DOMAINS: IsmspDomain[] = [
  '1. 관리체계 수립 및 운영',
  '2. 보호대책 요구사항',
  '3. 개인정보 처리단계별 요구사항',
];

function evaluateClause(
  clause: ConditionClause,
  facts: PostureSnapshot['facts'],
  referenceDate: Date,
): {
  passed: boolean;
  /** true: 값이 없거나 오래되어 참/거짓을 결정할 수 없음 (3값 논리의 UNKNOWN) */
  missing: boolean;
  observed: unknown;
  source: InputSource;
  detail: string;
  quality: DataQualityIssue[];
} {
  const entry = facts[clause.fact];
  const observed = entry?.value ?? null;
  const source: InputSource = entry?.source ?? 'DEFAULT';
  const quality: DataQualityIssue[] = [];

  if (observed === null || observed === undefined) {
    const detail = `${clause.fact} 미입력`;
    quality.push({ factKey: clause.fact, issue: 'MISSING', detail });
    return { passed: false, missing: true, observed: null, source, detail, quality };
  }

  if (entry && isStaleFact(entry, referenceDate)) {
    const detail = `${clause.fact} 관측값 오래됨 (${source}, 수집 ${describeAge(entry, referenceDate)})`;
    quality.push({ factKey: clause.fact, issue: 'STALE', detail });
    return { passed: false, missing: true, observed, source, detail, quality };
  }

  if (entry && source === 'DEFAULT') {
    quality.push({
      factKey: clause.fact,
      issue: 'DEFAULT_VALUE',
      detail: `${clause.fact} 초기 기본값 사용 중 (실제 확인 필요)`,
    });
  }
  if (entry && isOverrideActive(entry, referenceDate) && entry.override) {
    quality.push({
      factKey: clause.fact,
      issue: 'MANUAL_OVERRIDE',
      detail: `${clause.fact} 수동 오버라이드 적용 (${entry.override.reasonCode}, ${entry.override.actor}, ~${entry.override.expiresAt.slice(0, 10)})`,
    });
  }

  let passed = false;
  switch (clause.op) {
    case '==':
      passed = observed === clause.value;
      break;
    case '!=':
      passed = observed !== clause.value;
      break;
    case '>=':
      passed = typeof observed === 'number' && typeof clause.value === 'number' && observed >= clause.value;
      break;
    case '<=':
      passed = typeof observed === 'number' && typeof clause.value === 'number' && observed <= clause.value;
      break;
    case '>':
      passed = typeof observed === 'number' && typeof clause.value === 'number' && observed > clause.value;
      break;
    case '<':
      passed = typeof observed === 'number' && typeof clause.value === 'number' && observed < clause.value;
      break;
    case 'in':
      passed = Array.isArray(clause.value) && clause.value.includes(String(observed));
      break;
    case 'contains_all':
      passed =
        Array.isArray(observed) &&
        Array.isArray(clause.value) &&
        clause.value.every((req) => observed.includes(req));
      break;
    case 'contains_any':
      passed =
        Array.isArray(observed) &&
        Array.isArray(clause.value) &&
        clause.value.some((req) => observed.includes(req));
      break;
    case 'date_within_days': {
      if (typeof observed === 'string' && typeof clause.value === 'number') {
        const dt = new Date(`${observed}T00:00:00Z`);
        const diffDays = Math.floor((referenceDate.getTime() - dt.getTime()) / (1000 * 60 * 60 * 24));
        passed = !Number.isNaN(diffDays) && diffDays >= 0 && diffDays <= clause.value;
      }
      break;
    }
  }

  const detail = `${clause.fact}(${JSON.stringify(observed)}) ${clause.op} ${JSON.stringify(clause.value)} → ${passed ? '충족' : '미충족'}`;
  return { passed, missing: false, observed, source, detail, quality };
}

/**
 * 단일 정형 조건 절을 결정론적으로 평가한다 (신선도 검증 포함).
 * 사내 보안정책 대조(policyMapper) 및 커스텀 조건 기반 프레임워크 팩 평가에서 공용으로 사용한다.
 */
export function evaluateSingleCondition(
  clause: ConditionClause,
  posture: PostureSnapshot,
  referenceDate = new Date(),
): {
  status: 'PASS' | 'FAIL' | 'UNKNOWN';
  observedValue: unknown;
  observedSource: InputSource | null;
  detail: string;
} {
  const entry = posture.facts[clause.fact];
  const res = evaluateClause(clause, posture.facts, referenceDate);
  if (res.missing) {
    return {
      status: 'UNKNOWN',
      observedValue: res.observed,
      observedSource: entry ? res.source : null,
      detail: res.detail,
    };
  }
  return {
    status: res.passed ? 'PASS' : 'FAIL',
    observedValue: res.observed,
    observedSource: res.source,
    detail: res.detail,
  };
}

function evaluateGroup(
  group: ConditionGroup,
  facts: PostureSnapshot['facts'],
  referenceDate: Date,
): {
  /** 누락 값을 불충족으로 간주했을 때의 결과 (확정 충족) */
  passed: boolean;
  /** 누락 값이 모두 충족으로 채워진다고 가정했을 때의 결과 (false면 확정 불충족) */
  possible: boolean;
  partial: boolean;
  observedFacts: Record<string, { value: unknown; source: InputSource }>;
  failedDetails: string[];
  allDetails: string[];
  quality: DataQualityIssue[];
} {
  const observedFacts: Record<string, { value: unknown; source: InputSource }> = {};
  const failedDetails: string[] = [];
  const allDetails: string[] = [];
  const quality: DataQualityIssue[] = [];

  let allPassed = true;
  let allPossible = true;
  let allCount = 0;
  let allSuccessCount = 0;

  if (group.all && group.all.length > 0) {
    allCount = group.all.length;
    for (const clause of group.all) {
      const r = evaluateClause(clause, facts, referenceDate);
      observedFacts[clause.fact] = { value: r.observed, source: r.source };
      allDetails.push(r.detail);
      quality.push(...r.quality);
      if (r.passed) {
        allSuccessCount += 1;
      } else {
        allPassed = false;
        failedDetails.push(r.detail);
        if (!r.missing) allPossible = false;
      }
    }
  }

  let anyPassed = true;
  let anyPossible = true;
  if (group.any && group.any.length > 0) {
    anyPassed = false;
    anyPossible = false;
    const anyFailed: string[] = [];
    for (const clause of group.any) {
      const r = evaluateClause(clause, facts, referenceDate);
      observedFacts[clause.fact] = { value: r.observed, source: r.source };
      allDetails.push(r.detail);
      quality.push(...r.quality);
      if (r.passed) {
        anyPassed = true;
        anyPossible = true;
      } else {
        anyFailed.push(r.detail);
        if (r.missing) anyPossible = true;
      }
    }
    if (!anyPassed) {
      failedDetails.push(`(${anyFailed.join(' OR ')})`);
    }
  }

  const passed = allPassed && anyPassed;
  const possible = allPossible && anyPossible;
  const partial = !passed && allCount > 1 && allSuccessCount > 0;
  return { passed, possible, partial, observedFacts, failedDetails, allDetails, quality };
}

function dedupeQuality(items: DataQualityIssue[]): DataQualityIssue[] {
  const seen = new Set<string>();
  return items.filter((q) => {
    const k = `${q.factKey}|${q.issue}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

function evaluateEvidence(
  rule: EvaluationRule,
  posture: PostureSnapshot,
  referenceDate: Date,
): {
  statusOverride: 'NONE' | 'WARN' | 'FAIL';
  reason?: string;
  evidenceStatus?: RuleEvaluationItem['evidenceStatus'];
} {
  if (!rule.evidenceRequirement) {
    return { statusOverride: 'NONE' };
  }

  const req = rule.evidenceRequirement;
  const ev = posture.evidences[req.factKey];

  if (!ev) {
    return {
      statusOverride: 'FAIL',
      reason: `필수 증적 누락 (${req.description})`,
      evidenceStatus: { attached: false },
    };
  }

  const approvedMs = Date.parse(`${ev.approvedDate}T00:00:00Z`);
  const cycleDays = ev.renewalCycleDays || req.maxAgeDays;
  const effectiveMaxDays = Math.min(cycleDays, req.maxAgeDays);
  const expiresMs = approvedMs + effectiveMaxDays * 24 * 60 * 60 * 1000;
  const expiresDate = new Date(expiresMs).toISOString().slice(0, 10);
  const daysRemaining = Math.floor((expiresMs - referenceDate.getTime()) / (1000 * 60 * 60 * 24));

  const evidenceStatus: RuleEvaluationItem['evidenceStatus'] = {
    attached: true,
    fileName: ev.fileName,
    approvedDate: ev.approvedDate,
    expiresDate,
    daysRemaining,
    sha256: ev.sha256,
  };

  if (daysRemaining < 0) {
    return {
      statusOverride: 'FAIL',
      reason: `증적 유효기간 만료 (${ev.fileName}, ${Math.abs(daysRemaining)}일 초과)`,
      evidenceStatus,
    };
  }

  if (daysRemaining <= req.warnBeforeDays) {
    return {
      statusOverride: 'WARN',
      reason: `증적 만료 임박 (${ev.fileName}, D-${daysRemaining})`,
      evidenceStatus,
    };
  }

  return { statusOverride: 'NONE', evidenceStatus };
}

export function evaluateRule(
  rule: EvaluationRule,
  posture: PostureSnapshot,
  referenceDate = new Date(),
): RuleEvaluationItem {
  let applicabilityQuality: DataQualityIssue[] = [];
  if (rule.applicability) {
    const appRes = evaluateGroup(rule.applicability, posture.facts, referenceDate);
    if (!appRes.passed && appRes.possible) {
      // 적용 여부 자체를 결정할 수 없음: N/A로 빠지면 준수율이 부풀려지므로 UNKNOWN으로 분리한다.
      return {
        ruleId: rule.ruleId,
        ruleVersion: rule.version,
        domain: rule.domain,
        ismspControlCode: rule.ismspControlCode,
        ismspControlName: rule.ismspControlName,
        title: rule.title,
        severity: rule.severity,
        status: 'UNKNOWN',
        reason: `적용 여부 판단 불가 - 입력/수집 필요: ${appRes.failedDetails.join('; ')}`,
        observedFacts: appRes.observedFacts,
        dataQuality: dedupeQuality(appRes.quality),
        lawReferences: rule.lawReferences,
        remediation: rule.remediation,
      };
    }
    if (!appRes.passed) {
      return {
        ruleId: rule.ruleId,
        ruleVersion: rule.version,
        domain: rule.domain,
        ismspControlCode: rule.ismspControlCode,
        ismspControlName: rule.ismspControlName,
        title: rule.title,
        severity: rule.severity,
        status: 'N/A',
        reason: `적용 대상 아님 (${appRes.failedDetails.join('; ')})`,
        observedFacts: appRes.observedFacts,
        lawReferences: rule.lawReferences,
        remediation: rule.remediation,
      };
    }
    applicabilityQuality = appRes.quality;
  }

  const evalRes = evaluateGroup(rule.evaluation, posture.facts, referenceDate);
  const evRes = evaluateEvidence(rule, posture, referenceDate);

  let status: EvaluationStatus;
  let reason: string;

  if (!evalRes.passed && evalRes.possible && evRes.statusOverride !== 'FAIL') {
    // 값이 없거나 오래되어 충족 여부를 단정할 수 없음 (확정 FAIL과 구분)
    status = 'UNKNOWN';
    reason = `판정 불가 - 입력/수집 필요: ${evalRes.failedDetails.join('; ')}`;
  } else if (!evalRes.passed) {
    status = evalRes.partial && !evalRes.possible ? 'PARTIAL' : 'FAIL';
    reason = `기준 미충족: ${evalRes.failedDetails.join('; ')}`;
    if (evRes.statusOverride === 'FAIL' && evRes.reason) {
      reason = `${reason} / ${evRes.reason}`;
    }
  } else if (evRes.statusOverride === 'FAIL') {
    status = 'FAIL';
    reason = evRes.reason ?? '필수 증적 요건 미충족';
  } else if (evRes.statusOverride === 'WARN') {
    status = 'WARN';
    reason = evRes.reason ?? '증적 만료 임박';
  } else {
    status = 'PASS';
    reason = `모든 정형 기준 충족 (${evalRes.allDetails.join(', ')})`;
  }

  return {
    ruleId: rule.ruleId,
    ruleVersion: rule.version,
    domain: rule.domain,
    ismspControlCode: rule.ismspControlCode,
    ismspControlName: rule.ismspControlName,
    title: rule.title,
    severity: rule.severity,
    status,
    reason,
    observedFacts: evalRes.observedFacts,
    dataQuality: dedupeQuality([...applicabilityQuality, ...evalRes.quality]),
    evidenceStatus: evRes.evidenceStatus,
    lawReferences: rule.lawReferences,
    remediation: rule.remediation,
  };
}

export function runDeterministicEvaluation(params: {
  posture: PostureSnapshot;
  rules: EvaluationRule[];
  trigger: EvaluationRun['trigger'];
  rulesetVersion: string;
  lawBaselineVersion: string;
  previousComplianceRate: number | null;
  referenceDate?: Date;
}): EvaluationRun {
  const referenceDate = params.referenceDate ?? new Date();
  const activeRules = params.rules.filter((r) => r.status === 'ACTIVE');
  const results = activeRules.map((rule) => evaluateRule(rule, params.posture, referenceDate));
  // 평가 입력의 해시: 현황 팩트(값·출처·수집 시각), 증적 해시, 규칙 ID·버전. 리포트 출처 추적에 쓴다.
  const inputHash = sha256Hex(
    canonicalJson({
      facts: params.posture.facts,
      evidences: Object.fromEntries(Object.entries(params.posture.evidences ?? {}).map(([k, v]) => [k, v.sha256])),
      rules: activeRules.map((r) => `${r.ruleId}@${r.version}`),
    }),
  );

  const domainSummaries: DomainSummary[] = ALL_DOMAINS.map((domain) => {
    const items = results.filter((r) => r.domain === domain);
    const pass = items.filter((r) => r.status === 'PASS').length;
    const warn = items.filter((r) => r.status === 'WARN').length;
    const partial = items.filter((r) => r.status === 'PARTIAL').length;
    const fail = items.filter((r) => r.status === 'FAIL').length;
    const na = items.filter((r) => r.status === 'N/A').length;
    const unknown = items.filter((r) => r.status === 'UNKNOWN').length;
    // UNKNOWN은 적용 대상이면서 충족이 확인되지 않은 항목이므로 분모에 포함한다(보수적).
    const applicable = items.length - na;
    // WARN은 현재 충족 상태(만료 임박 경고)로 간주하되 대시보드·리포트에 별도 경고 표시
    const complianceRate =
      applicable === 0 ? 100 : Math.round(((pass + warn) / applicable) * 1000) / 10;

    return {
      domain,
      total: items.length,
      applicable,
      pass,
      warn,
      partial,
      fail,
      na,
      unknown,
      complianceRate,
    };
  });

  const passCount = results.filter((r) => r.status === 'PASS').length;
  const warnCount = results.filter((r) => r.status === 'WARN').length;
  const partialCount = results.filter((r) => r.status === 'PARTIAL').length;
  const failCount = results.filter((r) => r.status === 'FAIL').length;
  const naCount = results.filter((r) => r.status === 'N/A').length;
  const unknownCount = results.filter((r) => r.status === 'UNKNOWN').length;
  const applicableRules = results.length - naCount;
  const complianceRate =
    applicableRules === 0 ? 100 : Math.round(((passCount + warnCount) / applicableRules) * 1000) / 10;

  const deltaRate =
    params.previousComplianceRate === null
      ? null
      : Math.round((complianceRate - params.previousComplianceRate) * 10) / 10;

  const criticalFailCount = results.filter(
    (r) => (r.status === 'FAIL' || r.status === 'PARTIAL') && r.severity === 'CRITICAL',
  ).length;
  const highFailCount = results.filter(
    (r) => (r.status === 'FAIL' || r.status === 'PARTIAL') && r.severity === 'HIGH',
  ).length;

  return {
    id: `eval-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    trigger: params.trigger,
    executedAt: referenceDate.toISOString(),
    companyName: params.posture.companyName,
    postureSnapshotId: params.posture.id,
    inputHash,
    rulesetVersion: params.rulesetVersion,
    lawBaselineVersion: params.lawBaselineVersion,
    summary: {
      totalRules: results.length,
      applicableRules,
      passCount,
      warnCount,
      partialCount,
      failCount,
      naCount,
      unknownCount,
      complianceRate,
      previousComplianceRate: params.previousComplianceRate,
      deltaRate,
      criticalFailCount,
      highFailCount,
      domainSummaries,
    },
    results,
  };
}
