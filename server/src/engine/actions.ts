import crypto from 'node:crypto';
import type { AuditPulseStore } from '../db.js';
import type { ActionItemRecord, EvaluationRun, Severity } from '../types.js';
import type { FrameworkImpactRef } from './frameworks.js';

const DEFAULT_DUE_DAYS: Record<Severity, number> = {
  CRITICAL: 7,
  HIGH: 14,
  MEDIUM: 30,
  LOW: 60,
};

const SEVERITY_ORDER: Record<Severity, number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
};

function addDaysIso(baseDate: Date, days: number): string {
  const d = new Date(baseDate.getTime() + days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

function defaultAssigneeForDomain(domain: string): string {
  if (domain.startsWith('1.')) return '보안기획팀';
  if (domain.startsWith('3.')) return '개인정보보호팀';
  return '인프라보안팀';
}

export interface ActionSyncSummary {
  created: number;
  reopened: number;
  autoResolved: number;
  totalActive: number;
}

/**
 * 평가 결과에서 FAIL / PARTIAL / WARN / UNKNOWN 항목을 개선 과제(Action Item)로 자동 동기화한다.
 * - 신규 미충족/만료임박 항목 -> OPEN 과제 생성 (심각도별 목표 기한 자동 산정)
 * - 기존 RESOLVED 항목이 다시 미충족으로 회귀 -> OPEN으로 재오픈
 * - 기존 OPEN/IN_PROGRESS 항목이 PASS 또는 N/A로 해소 -> 자동 RESOLVED 처리
 */
export function syncActionItemsFromEvaluation(
  store: AuditPulseStore,
  evaluation: EvaluationRun,
): ActionSyncSummary {
  const nowDate = new Date(evaluation.executedAt);
  const nowIso = nowDate.toISOString();
  const existingByRule = new Map(store.listActionItems().map((item) => [item.ruleId, item]));

  let created = 0;
  let reopened = 0;
  let autoResolved = 0;

  for (const res of evaluation.results) {
    const needsAction =
      res.status === 'FAIL' || res.status === 'PARTIAL' || res.status === 'WARN' || res.status === 'UNKNOWN';
    const existing = existingByRule.get(res.ruleId);

    if (needsAction) {
      if (!existing) {
        const record: ActionItemRecord = {
          id: `act-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`,
          ruleId: res.ruleId,
          ismspControlCode: res.ismspControlCode,
          domain: res.domain,
          title: res.remediation.title || res.title,
          actionGuide: res.remediation.action,
          severity: res.severity,
          evaluationStatus: res.status,
          reason: res.reason,
          status: 'OPEN',
          assignee: defaultAssigneeForDomain(res.domain),
          dueDate: addDaysIso(nowDate, DEFAULT_DUE_DAYS[res.severity]),
          note: '',
          sourceEvaluationId: evaluation.id,
          createdAt: nowIso,
          updatedAt: nowIso,
          resolvedAt: null,
        };
        store.upsertActionItem(record);
        created += 1;
      } else {
        const wasResolved = existing.status === 'RESOLVED';
        const updated: ActionItemRecord = {
          ...existing,
          ismspControlCode: res.ismspControlCode,
          title: res.remediation.title || res.title,
          actionGuide: res.remediation.action,
          severity: res.severity,
          evaluationStatus: res.status,
          reason: res.reason,
          status: wasResolved ? 'OPEN' : existing.status,
          resolvedAt: wasResolved ? null : existing.resolvedAt,
          sourceEvaluationId: evaluation.id,
          updatedAt: nowIso,
        };
        store.upsertActionItem(updated);
        if (wasResolved) reopened += 1;
      }
    } else if (existing && existing.status !== 'RESOLVED') {
      const resolved: ActionItemRecord = {
        ...existing,
        evaluationStatus: res.status,
        reason: res.reason,
        status: 'RESOLVED',
        resolvedAt: nowIso,
        sourceEvaluationId: evaluation.id,
        updatedAt: nowIso,
      };
      store.upsertActionItem(resolved);
      autoResolved += 1;
    }
  }

  const all = store.listActionItems();
  const totalActive = all.filter((i) => i.status !== 'RESOLVED').length;
  return { created, reopened, autoResolved, totalActive };
}

export interface EnrichedActionItem extends ActionItemRecord {
  impactedFrameworks?: FrameworkImpactRef[];
}

export function sortAndSummarizeActionItems(
  items: ActionItemRecord[],
  todayIso = new Date().toISOString().slice(0, 10),
  impactMap?: Map<string, FrameworkImpactRef[]>,
) {
  const statusRank = { OPEN: 0, IN_PROGRESS: 1, RESOLVED: 2 } as const;
  const enriched: EnrichedActionItem[] = items.map((item) => ({
    ...item,
    impactedFrameworks: impactMap ? impactMap.get(item.ruleId) ?? [] : undefined,
  }));

  const sorted = [...enriched].sort((a, b) => {
    const s = statusRank[a.status] - statusRank[b.status];
    if (s !== 0) return s;
    const sev = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
    if (sev !== 0) return sev;
    const imp = (b.impactedFrameworks?.length ?? 0) - (a.impactedFrameworks?.length ?? 0);
    if (imp !== 0) return imp;
    return a.dueDate.localeCompare(b.dueDate);
  });

  const openCount = sorted.filter((i) => i.status === 'OPEN').length;
  const inProgressCount = sorted.filter((i) => i.status === 'IN_PROGRESS').length;
  const resolvedCount = sorted.filter((i) => i.status === 'RESOLVED').length;
  const overdueCount = sorted.filter((i) => i.status !== 'RESOLVED' && i.dueDate < todayIso).length;

  return {
    summary: {
      total: sorted.length,
      open: openCount,
      inProgress: inProgressCount,
      resolved: resolvedCount,
      overdue: overdueCount,
    },
    items: sorted,
  };
}
