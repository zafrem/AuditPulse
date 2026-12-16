import ExcelJS from 'exceljs';
import type {
  ActionItemRecord,
  AgentNodeRecord,
  AgentReportSummary,
  EvaluationRun,
  EvaluationStatus,
  PostureSnapshot,
  RuleDraftProposal,
} from '../types.js';
import type { LawChangeSet } from '../engine/lawDiff.js';
import { provenanceLines, type Provenance } from '../engine/provenance.js';
import { FACT_SCHEMA } from '../engine/schema.js';

export interface EvaluationTrendPoint {
  id: string;
  executedAt: string;
  trigger: string;
  complianceRate: number;
  passCount: number;
  warnCount: number;
  failCount: number;
  naCount: number;
}

export interface StatusDriftItem {
  ruleId: string;
  ismspControlCode: string;
  title: string;
  severity: string;
  previousStatus: EvaluationStatus;
  currentStatus: EvaluationStatus;
  direction: 'REGRESSED' | 'IMPROVED' | 'CHANGED';
  reason: string;
}

export interface UpcomingEvidenceItem {
  factKey: string;
  label: string;
  fileName: string;
  owner: string;
  approvedDate: string;
  expiresAt: string;
  daysRemaining: number;
  state: 'EXPIRED' | 'EXPIRING_SOON';
}

export interface ContinuousOpsReport {
  reportSchemaVersion: '1.0.0';
  reportType: 'CONTINUOUS_MONITORING_OPERATIONS';
  generatedAt: string;
  periodDays: number;
  periodStart: string;
  periodEnd: string;
  companyName: string;
  disclaimer: string;
  provenance?: Provenance;
  readinessKpi: {
    latestComplianceRate: number;
    periodDeltaRate: number | null;
    minComplianceRate: number;
    maxComplianceRate: number;
    evaluationCountInPeriod: number;
    determinableRate: number; // 적용 대상 중 UNKNOWN 제외 판정 가능 비율(%)
    onlineAgentRate: number | null; // 등록 에이전트 중 ONLINE 비율(%)
    actionResolutionRate: number; // 전체 개선 과제 중 RESOLVED 비율(%)
    auditChainValid: boolean;
  };
  drift: {
    baselineEvalId: string | null;
    baselineExecutedAt: string | null;
    regressed: StatusDriftItem[];
    improved: StatusDriftItem[];
    otherChanged: StatusDriftItem[];
  };
  agentHealth: {
    totalAgents: number;
    onlineCount: number;
    degradedCount: number;
    offlineCount: number;
    reportsInPeriod: number;
    agents: Array<{
      agentId: string;
      displayName: string;
      agentType: string;
      healthState: string;
      lastHeartbeatAt: string;
      issueCollectors: Array<{ collectorName: string; state: string; errorCode: string }>;
    }>;
  };
  dataQuality: {
    unknownRulesCount: number;
    staleFactCount: number;
    missingFactCount: number;
    defaultValueFactCount: number;
    manualOverrideCount: number;
  };
  actionSummary: {
    total: number;
    open: number;
    inProgress: number;
    resolved: number;
    overdueCount: number;
    createdInPeriod: number;
    resolvedInPeriod: number;
    urgentItems: Array<{
      id: string;
      ruleId: string;
      ismspControlCode: string;
      title: string;
      severity: string;
      status: string;
      owner: string;
      dueDate: string;
      overdue: boolean;
    }>;
  };
  evidenceCalendar: {
    expiredCount: number;
    expiringSoonCount: number;
    items: UpcomingEvidenceItem[];
  };
  governance: {
    lawChangesInPeriod: number;
    pendingProposalsCount: number;
    recentLawChanges: Array<{
      id: string;
      lawName: string;
      detectedAt: string;
      summary: string;
      impactedRuleCount: number;
    }>;
  };
  trend: EvaluationTrendPoint[];
}

export interface ContinuousOpsInput {
  periodDays: number;
  now?: Date;
  latestRun: EvaluationRun;
  baselineRun: EvaluationRun | null;
  trend: EvaluationTrendPoint[];
  posture: PostureSnapshot;
  agents: AgentNodeRecord[];
  agentReports: AgentReportSummary[];
  actions: ActionItemRecord[];
  lawChanges: LawChangeSet[];
  proposals: RuleDraftProposal[];
  auditChainValid: boolean;
  provenance?: Provenance;
}

const STATUS_RANK: Record<EvaluationStatus, number> = {
  PASS: 4,
  'N/A': 4,
  WARN: 3,
  PARTIAL: 2,
  UNKNOWN: 1,
  FAIL: 0,
};

function normalizeHealthState(state: string): 'ONLINE' | 'DEGRADED' | 'OFFLINE' | 'OTHER' {
  const s = (state || '').toUpperCase();
  if (s === 'ONLINE' || s === 'AGENT_HEALTH_STATE_ONLINE') return 'ONLINE';
  if (s === 'DEGRADED' || s === 'AGENT_HEALTH_STATE_DEGRADED') return 'DEGRADED';
  if (s === 'OFFLINE' || s === 'AGENT_HEALTH_STATE_OFFLINE') return 'OFFLINE';
  return 'OTHER';
}

function isCollectorHealthy(state: string): boolean {
  const s = (state || '').toUpperCase();
  return s === 'OK' || s === 'COLLECTOR_STATE_OK';
}

const SCHEMA_LABEL_MAP = new Map(FACT_SCHEMA.map((f) => [f.key, f.label]));

export function buildContinuousOpsReport(input: ContinuousOpsInput): ContinuousOpsReport {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const periodDays = Math.min(365, Math.max(1, Math.round(input.periodDays || 30)));
  const startMs = nowMs - periodDays * 24 * 60 * 60 * 1000;
  const startIso = new Date(startMs).toISOString();
  const endIso = now.toISOString();

  const periodTrend = input.trend
    .filter((t) => Date.parse(t.executedAt) >= startMs)
    .sort((a, b) => Date.parse(a.executedAt) - Date.parse(b.executedAt));

  const rates = periodTrend.map((t) => t.complianceRate);
  if (rates.length === 0) rates.push(input.latestRun.summary.complianceRate);
  const minComplianceRate = Math.min(...rates);
  const maxComplianceRate = Math.max(...rates);

  // 기간 시작 스냅샷 대비 상태 변화(Drift) 분석
  const regressed: StatusDriftItem[] = [];
  const improved: StatusDriftItem[] = [];
  const otherChanged: StatusDriftItem[] = [];
  let periodDeltaRate: number | null = null;

  if (input.baselineRun && input.baselineRun.id !== input.latestRun.id) {
    periodDeltaRate =
      Math.round((input.latestRun.summary.complianceRate - input.baselineRun.summary.complianceRate) * 10) / 10;
    const baseMap = new Map(input.baselineRun.results.map((r) => [r.ruleId, r]));
    for (const cur of input.latestRun.results) {
      const prev = baseMap.get(cur.ruleId);
      if (!prev || prev.status === cur.status) continue;
      // FAIL/PARTIAL -> UNKNOWN 은 해소(개선)가 아니라 수집 중단·관측 불능이므로 CHANGED로 분류한다.
      const lostVisibilityFromFailure =
        cur.status === 'UNKNOWN' && (prev.status === 'FAIL' || prev.status === 'PARTIAL');
      const diff = STATUS_RANK[cur.status] - STATUS_RANK[prev.status];
      const direction: StatusDriftItem['direction'] = lostVisibilityFromFailure
        ? 'CHANGED'
        : diff < 0
          ? 'REGRESSED'
          : diff > 0
            ? 'IMPROVED'
            : 'CHANGED';
      const item: StatusDriftItem = {
        ruleId: cur.ruleId,
        ismspControlCode: cur.ismspControlCode,
        title: cur.title,
        severity: cur.severity,
        previousStatus: prev.status,
        currentStatus: cur.status,
        direction,
        reason: cur.reason,
      };
      if (direction === 'REGRESSED') regressed.push(item);
      else if (direction === 'IMPROVED') improved.push(item);
      else otherChanged.push(item);
    }
  }

  // 데이터 품질 집계
  let staleFactCount = 0;
  let missingFactCount = 0;
  let defaultValueFactCount = 0;
  let manualOverrideCount = 0;
  for (const r of input.latestRun.results) {
    for (const dq of r.dataQuality ?? []) {
      if (dq.issue === 'STALE') staleFactCount += 1;
      else if (dq.issue === 'MISSING') missingFactCount += 1;
      else if (dq.issue === 'DEFAULT_VALUE') defaultValueFactCount += 1;
      else if (dq.issue === 'MANUAL_OVERRIDE') manualOverrideCount += 1;
    }
  }

  const applicable = input.latestRun.summary.applicableRules;
  const unknownCount = input.latestRun.summary.unknownCount ?? 0;
  const determinableRate = applicable > 0 ? Math.round(((applicable - unknownCount) / applicable) * 1000) / 10 : 100;

  // 에이전트·수집기 건강도 (Protobuf enum명과 단축명 모두 지원)
  const onlineCount = input.agents.filter((a) => normalizeHealthState(a.healthState) === 'ONLINE').length;
  const degradedCount = input.agents.filter((a) => normalizeHealthState(a.healthState) === 'DEGRADED').length;
  const offlineCount = input.agents.filter((a) => normalizeHealthState(a.healthState) === 'OFFLINE').length;
  const reportsInPeriod = input.agentReports.filter((r) => Date.parse(r.reportedAt) >= startMs).length;
  const onlineAgentRate =
    input.agents.length > 0 ? Math.round((onlineCount / input.agents.length) * 1000) / 10 : null;

  // 개선 과제 진행률 및 기한 초과
  const todayStr = endIso.slice(0, 10);
  const open = input.actions.filter((a) => a.status === 'OPEN').length;
  const inProgress = input.actions.filter((a) => a.status === 'IN_PROGRESS').length;
  const resolved = input.actions.filter((a) => a.status === 'RESOLVED').length;
  const createdInPeriod = input.actions.filter((a) => Date.parse(a.createdAt) >= startMs).length;
  const resolvedInPeriod = input.actions.filter((a) => a.resolvedAt && Date.parse(a.resolvedAt) >= startMs).length;
  const activeActions = input.actions.filter((a) => a.status !== 'RESOLVED');
  const overdueItems = activeActions.filter((a) => a.dueDate < todayStr);
  const actionResolutionRate =
    input.actions.length > 0 ? Math.round((resolved / input.actions.length) * 1000) / 10 : 100;

  const severityOrder: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  const urgentItems = activeActions
    .map((a) => ({
      id: a.id,
      ruleId: a.ruleId,
      ismspControlCode: a.ismspControlCode,
      title: a.title,
      severity: a.severity,
      status: a.status,
      owner: a.assignee,
      dueDate: a.dueDate,
      overdue: a.dueDate < todayStr,
    }))
    .sort((a, b) => {
      if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
      const sevDiff = (severityOrder[a.severity] ?? 9) - (severityOrder[b.severity] ?? 9);
      if (sevDiff !== 0) return sevDiff;
      return a.dueDate.localeCompare(b.dueDate);
    })
    .slice(0, 20);

  // 증적 만료 캘린더 (60일 이내 만료 예정 또는 이미 만료)
  const evidenceItems: UpcomingEvidenceItem[] = [];
  for (const [factKey, ev] of Object.entries(input.posture.evidences ?? {})) {
    const approvedMs = Date.parse(`${ev.approvedDate}T00:00:00Z`);
    if (Number.isNaN(approvedMs)) continue;
    const expiresMs = approvedMs + ev.renewalCycleDays * 24 * 60 * 60 * 1000;
    const daysRemaining = Math.floor((expiresMs - nowMs) / (24 * 60 * 60 * 1000));
    if (daysRemaining <= 60) {
      evidenceItems.push({
        factKey,
        label: SCHEMA_LABEL_MAP.get(factKey) ?? factKey,
        fileName: ev.fileName,
        owner: ev.owner,
        approvedDate: ev.approvedDate,
        expiresAt: new Date(expiresMs).toISOString().slice(0, 10),
        daysRemaining,
        state: daysRemaining < 0 ? 'EXPIRED' : 'EXPIRING_SOON',
      });
    }
  }
  evidenceItems.sort((a, b) => a.daysRemaining - b.daysRemaining);

  // 법령 변경 및 승인 대기 초안
  const recentLawChanges = input.lawChanges
    .filter((c) => Date.parse(c.detectedAt) >= startMs)
    .map((c) => {
      const impactedRuleIds = new Set(c.changes.flatMap((ch) => ch.impactedRules.map((ir) => ir.ruleId)));
      return {
        id: c.id,
        lawName: c.lawName,
        detectedAt: c.detectedAt,
        summary: `${c.fromVersion} → ${c.toVersion} (조문 변경 ${c.changes.length}건)`,
        impactedRuleCount: impactedRuleIds.size,
      };
    });
  const pendingProposalsCount = input.proposals.filter((p) => p.status === 'PENDING').length;

  return {
    reportSchemaVersion: '1.0.0',
    reportType: 'CONTINUOUS_MONITORING_OPERATIONS',
    generatedAt: endIso,
    periodDays,
    periodStart: startIso,
    periodEnd: endIso,
    companyName: input.latestRun.companyName,
    disclaimer:
      '본 리포트는 상시 점검 운영 추이, 상태 이탈(Drift), 수집기 가동성, 개선 과제 및 증적 만료 일정을 추적하기 위한 내부 운영 보고서이며, 공인 인증심사 결과를 대체하지 않습니다.',
    provenance: input.provenance,
    readinessKpi: {
      latestComplianceRate: input.latestRun.summary.complianceRate,
      periodDeltaRate,
      minComplianceRate,
      maxComplianceRate,
      evaluationCountInPeriod: periodTrend.length,
      determinableRate,
      onlineAgentRate,
      actionResolutionRate,
      auditChainValid: input.auditChainValid,
    },
    drift: {
      baselineEvalId: input.baselineRun?.id ?? null,
      baselineExecutedAt: input.baselineRun?.executedAt ?? null,
      regressed,
      improved,
      otherChanged,
    },
    agentHealth: {
      totalAgents: input.agents.length,
      onlineCount,
      degradedCount,
      offlineCount,
      reportsInPeriod,
      agents: input.agents.map((a) => ({
        agentId: a.agentId,
        displayName: a.displayName,
        agentType: a.agentType,
        healthState: a.healthState,
        lastHeartbeatAt: a.lastHeartbeatAt,
        issueCollectors: (a.collectors ?? [])
          .filter((c) => !isCollectorHealthy(c.state))
          .map((c) => ({ collectorName: c.collectorName, state: c.state, errorCode: c.errorCode })),
      })),
    },
    dataQuality: {
      unknownRulesCount: unknownCount,
      staleFactCount,
      missingFactCount,
      defaultValueFactCount,
      manualOverrideCount,
    },
    actionSummary: {
      total: input.actions.length,
      open,
      inProgress,
      resolved,
      overdueCount: overdueItems.length,
      createdInPeriod,
      resolvedInPeriod,
      urgentItems,
    },
    evidenceCalendar: {
      expiredCount: evidenceItems.filter((e) => e.state === 'EXPIRED').length,
      expiringSoonCount: evidenceItems.filter((e) => e.state === 'EXPIRING_SOON').length,
      items: evidenceItems,
    },
    governance: {
      lawChangesInPeriod: recentLawChanges.length,
      pendingProposalsCount,
      recentLawChanges,
    },
    trend: periodTrend,
  };
}

export function generateContinuousOpsMarkdown(report: ContinuousOpsReport): string {
  const lines: string[] = [];
  const kpi = report.readinessKpi;
  const deltaText =
    kpi.periodDeltaRate === null
      ? '비교 기준 없음(단일 평가)'
      : kpi.periodDeltaRate >= 0
        ? `+${kpi.periodDeltaRate}%p`
        : `${kpi.periodDeltaRate}%p`;

  lines.push(`# AuditPulse ISMS-P 상시 점검 운영 리포트 (최근 ${report.periodDays}일)`);
  lines.push('');
  lines.push(`- **대상 기업**: ${report.companyName}`);
  lines.push(`- **집계 기간**: ${report.periodStart.slice(0, 10)} ~ ${report.periodEnd.slice(0, 10)} (${report.periodDays}일간)`);
  lines.push(`- **생성 시각**: ${report.generatedAt}`);
  lines.push('');

  if (report.provenance) {
    lines.push('> **출처 요약**');
    for (const l of provenanceLines(report.provenance)) lines.push(`> - ${l}`);
    lines.push('');
  }

  lines.push(`## 1. 상시 점검 체제 핵심 지표 (KPI)`);
  lines.push('');
  lines.push(`| 지표 | 현재값 | 비고 |`);
  lines.push(`| --- | --- | --- |`);
  lines.push(`| 최신 ISMS-P 준수율 | **${kpi.latestComplianceRate}%** | 기간 변동 ${deltaText} (최저 ${kpi.minComplianceRate}% / 최고 ${kpi.maxComplianceRate}%) |`);
  lines.push(`| 기간 내 자동·수동 평가 횟수 | **${kpi.evaluationCountInPeriod}회** | 상시 분석 실행 누적 |`);
  lines.push(`| 판정 가능률 (UNKNOWN 제외) | **${kpi.determinableRate}%** | UNKNOWN 규칙 ${report.dataQuality.unknownRulesCount}건 |`);
  lines.push(
    `| 에이전트 온라인율 | **${kpi.onlineAgentRate === null ? '미연동' : `${kpi.onlineAgentRate}%`}** | ONLINE ${report.agentHealth.onlineCount} / DEGRADED ${report.agentHealth.degradedCount} / OFFLINE ${report.agentHealth.offlineCount} |`,
  );
  lines.push(
    `| 개선 과제 해소율 | **${kpi.actionResolutionRate}%** | 해소 ${report.actionSummary.resolved}/${report.actionSummary.total}건 (기한초과 ${report.actionSummary.overdueCount}건) |`,
  );
  lines.push(`| 감사 로그 해시체인 무결성 | **${kpi.auditChainValid ? '정상 (VERIFIED)' : '이상 탐지 (CHECK REQUIRED)'}** | SQLite + JSONL 해시 체인 검증 |`);
  lines.push('');

  lines.push(`## 2. 기간 내 상태 변화 (Drift)`);
  lines.push('');
  if (!report.drift.baselineEvalId) {
    lines.push(`기간 내 비교 가능한 이전 평가 스냅샷이 없어 변동 내역이 없습니다.`);
  } else {
    lines.push(
      `- 기준 평가: \`${report.drift.baselineEvalId}\` (${report.drift.baselineExecutedAt}) 대비 **이탈 ${report.drift.regressed.length}건 · 개선 ${report.drift.improved.length}건**`,
    );
    lines.push('');
    if (report.drift.regressed.length > 0) {
      lines.push(`### 2.1 신규 이탈 / 악화 (${report.drift.regressed.length}건)`);
      lines.push('');
      lines.push(`| 통제코드 | 항목명 | 심각도 | 변화 | 사유 |`);
      lines.push(`| --- | --- | --- | --- | --- |`);
      for (const d of report.drift.regressed) {
        lines.push(`| ${d.ismspControlCode} | ${d.title} | ${d.severity} | ${d.previousStatus} → **${d.currentStatus}** | ${d.reason} |`);
      }
      lines.push('');
    }
    if (report.drift.improved.length > 0) {
      lines.push(`### 2.2 개선 / 해소 (${report.drift.improved.length}건)`);
      lines.push('');
      lines.push(`| 통제코드 | 항목명 | 변화 |`);
      lines.push(`| --- | --- | --- |`);
      for (const d of report.drift.improved) {
        lines.push(`| ${d.ismspControlCode} | ${d.title} | ${d.previousStatus} → **${d.currentStatus}** |`);
      }
      lines.push('');
    }
  }

  lines.push(`## 3. 개선 과제 진행 및 우선 조치 목록`);
  lines.push('');
  lines.push(
    `- 전체 ${report.actionSummary.total}건: 미착수 ${report.actionSummary.open} · 진행중 ${report.actionSummary.inProgress} · 완료 ${report.actionSummary.resolved} · **기한초과 ${report.actionSummary.overdueCount}건** (기간 내 신규 ${report.actionSummary.createdInPeriod} / 완료 ${report.actionSummary.resolvedInPeriod})`,
  );
  lines.push('');
  if (report.actionSummary.urgentItems.length === 0) {
    lines.push(`현재 미해결 개선 과제가 없습니다.`);
  } else {
    lines.push(`| 상태 | 통제코드 | 항목명 | 심각도 | 담당자 | 기한 |`);
    lines.push(`| --- | --- | --- | --- | --- | --- |`);
    for (const a of report.actionSummary.urgentItems) {
      const dueTag = a.overdue ? `**${a.dueDate} (지연)**` : a.dueDate;
      lines.push(`| ${a.status} | ${a.ismspControlCode} | ${a.title} | ${a.severity} | ${a.owner} | ${dueTag} |`);
    }
  }
  lines.push('');

  lines.push(`## 4. 증적 만료 캘린더 (60일 이내)`);
  lines.push('');
  if (report.evidenceCalendar.items.length === 0) {
    lines.push(`60일 이내 만료 예정이거나 이미 만료된 증적이 없습니다.`);
  } else {
    lines.push(`| 구분 | 항목 | 파일명 | 담당자 | 만료일 | 잔여 |`);
    lines.push(`| --- | --- | --- | --- | --- | --- |`);
    for (const ev of report.evidenceCalendar.items) {
      const dday = ev.daysRemaining < 0 ? `**만료 (+${Math.abs(ev.daysRemaining)}일)**` : `D-${ev.daysRemaining}`;
      lines.push(`| ${ev.state} | ${ev.label} | ${ev.fileName} | ${ev.owner} | ${ev.expiresAt} | ${dday} |`);
    }
  }
  lines.push('');

  lines.push(`## 5. 수집 에이전트 · 데이터 품질 · 법령 거버넌스`);
  lines.push('');
  lines.push(
    `- **수집 에이전트**: 총 ${report.agentHealth.totalAgents}대 (기간 내 보고 ${report.agentHealth.reportsInPeriod}건)`,
  );
  lines.push(
    `- **데이터 품질 이슈**: 미입력(MISSING) ${report.dataQuality.missingFactCount} · 기간만료(STALE) ${report.dataQuality.staleFactCount} · 기본값 ${report.dataQuality.defaultValueFactCount} · 수동재정의 ${report.dataQuality.manualOverrideCount}`,
  );
  lines.push(
    `- **법령 거버넌스**: 기간 내 개정 감지 ${report.governance.lawChangesInPeriod}건 · 승인 대기 초안(HITL) ${report.governance.pendingProposalsCount}건`,
  );
  lines.push('');
  if (report.agentHealth.agents.length > 0) {
    lines.push(`| 에이전트 | 유형 | 상태 | 마지막 Heartbeat | 이상 수집기 |`);
    lines.push(`| --- | --- | --- | --- | --- |`);
    for (const ag of report.agentHealth.agents) {
      const issues =
        ag.issueCollectors.length === 0
          ? '-'
          : ag.issueCollectors.map((c) => `${c.collectorName}(${c.state}:${c.errorCode})`).join(', ');
      lines.push(`| ${ag.displayName} | ${ag.agentType} | **${ag.healthState}** | ${ag.lastHeartbeatAt} | ${issues} |`);
    }
    lines.push('');
  }

  lines.push(`> **면책 고지**: ${report.disclaimer}`);
  return lines.join('\n');
}

export async function generateContinuousOpsExcel(report: ContinuousOpsReport): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'AuditPulse-ISMS-P';
  wb.created = new Date();

  const headerFill: ExcelJS.Fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A5F' } };
  const headerFont: Partial<ExcelJS.Font> = { bold: true, color: { argb: 'FFFFFFFF' }, size: 11 };

  const styleHeader = (sheet: ExcelJS.Worksheet) => {
    const row = sheet.getRow(1);
    row.eachCell((cell) => {
      cell.fill = headerFill;
      cell.font = headerFont;
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    });
    row.height = 24;
  };

  // Sheet 1: 운영 요약
  const s1 = wb.addWorksheet('상시점검 운영 요약');
  s1.columns = [
    { header: '지표', key: 'metric', width: 32 },
    { header: '값', key: 'value', width: 24 },
    { header: '세부 내용', key: 'detail', width: 52 },
  ];
  styleHeader(s1);
  const kpi = report.readinessKpi;
  s1.addRows([
    { metric: '대상 기업', value: report.companyName, detail: `집계 기간: ${report.periodStart.slice(0, 10)} ~ ${report.periodEnd.slice(0, 10)} (${report.periodDays}일)` },
    { metric: '최신 ISMS-P 준수율', value: `${kpi.latestComplianceRate}%`, detail: `기간 변동: ${kpi.periodDeltaRate === null ? '단일 평가' : `${kpi.periodDeltaRate >= 0 ? '+' : ''}${kpi.periodDeltaRate}%p`} (최저 ${kpi.minComplianceRate}% / 최고 ${kpi.maxComplianceRate}%)` },
    { metric: '기간 내 평가 횟수', value: `${kpi.evaluationCountInPeriod}회`, detail: `이탈 ${report.drift.regressed.length}건 · 개선 ${report.drift.improved.length}건` },
    { metric: '판정 가능률 (UNKNOWN 제외)', value: `${kpi.determinableRate}%`, detail: `UNKNOWN ${report.dataQuality.unknownRulesCount}건, MISSING ${report.dataQuality.missingFactCount}건, STALE ${report.dataQuality.staleFactCount}건` },
    { metric: '에이전트 온라인율', value: kpi.onlineAgentRate === null ? '미연동' : `${kpi.onlineAgentRate}%`, detail: `ONLINE ${report.agentHealth.onlineCount} / DEGRADED ${report.agentHealth.degradedCount} / OFFLINE ${report.agentHealth.offlineCount} (기간 보고 ${report.agentHealth.reportsInPeriod}건)` },
    { metric: '개선 과제 해소율', value: `${kpi.actionResolutionRate}%`, detail: `전체 ${report.actionSummary.total}건 (완료 ${report.actionSummary.resolved}, 기한초과 ${report.actionSummary.overdueCount})` },
    { metric: '증적 만료 주의 (60일 이내)', value: `${report.evidenceCalendar.items.length}건`, detail: `이미 만료 ${report.evidenceCalendar.expiredCount}건 · 만료 임박 ${report.evidenceCalendar.expiringSoonCount}건` },
    { metric: '법령 거버넌스', value: `개정 ${report.governance.lawChangesInPeriod}건`, detail: `HITL 승인 대기 초안 ${report.governance.pendingProposalsCount}건` },
    { metric: '감사 로그 해시체인 무결성', value: kpi.auditChainValid ? 'VERIFIED' : 'CHECK_REQUIRED', detail: 'SQLite + JSONL 해시체인 검증 결과' },
  ]);
  if (report.provenance) {
    s1.addRow({ metric: '출처 요약', value: report.provenance.evaluation.id, detail: provenanceLines(report.provenance).join(' | ') });
  }

  // Sheet 2: 상태 변화 (Drift)
  const s2 = wb.addWorksheet('상태 변화(Drift)');
  s2.columns = [
    { header: '구분', key: 'direction', width: 14 },
    { header: '통제코드', key: 'code', width: 12 },
    { header: '규칙 ID', key: 'ruleId', width: 18 },
    { header: '항목명', key: 'title', width: 36 },
    { header: '심각도', key: 'severity', width: 12 },
    { header: '이전 상태', key: 'prev', width: 12 },
    { header: '현재 상태', key: 'cur', width: 12 },
    { header: '판정 사유', key: 'reason', width: 48 },
  ];
  styleHeader(s2);
  for (const d of [...report.drift.regressed, ...report.drift.improved, ...report.drift.otherChanged]) {
    s2.addRow({
      direction: d.direction === 'REGRESSED' ? '이탈(악화)' : d.direction === 'IMPROVED' ? '개선(해소)' : '변경',
      code: d.ismspControlCode,
      ruleId: d.ruleId,
      title: d.title,
      severity: d.severity,
      prev: d.previousStatus,
      cur: d.currentStatus,
      reason: d.reason,
    });
  }

  // Sheet 3: 개선 과제 & 증적 만료
  const s3 = wb.addWorksheet('개선과제·증적만료');
  s3.columns = [
    { header: '유형', key: 'kind', width: 14 },
    { header: '상태', key: 'status', width: 14 },
    { header: '코드/키', key: 'code', width: 22 },
    { header: '항목명', key: 'title', width: 40 },
    { header: '담당자', key: 'owner', width: 16 },
    { header: '기한/만료일', key: 'due', width: 16 },
    { header: '비고', key: 'note', width: 24 },
  ];
  styleHeader(s3);
  for (const a of report.actionSummary.urgentItems) {
    s3.addRow({
      kind: '개선 과제',
      status: a.overdue ? `${a.status} (지연)` : a.status,
      code: a.ismspControlCode,
      title: a.title,
      owner: a.owner,
      due: a.dueDate,
      note: `심각도: ${a.severity}`,
    });
  }
  for (const ev of report.evidenceCalendar.items) {
    s3.addRow({
      kind: '증적 만료',
      status: ev.state,
      code: ev.factKey,
      title: `${ev.label} (${ev.fileName})`,
      owner: ev.owner,
      due: ev.expiresAt,
      note: ev.daysRemaining < 0 ? `만료 +${Math.abs(ev.daysRemaining)}일` : `D-${ev.daysRemaining}`,
    });
  }

  // Sheet 4: 에이전트 · 평가 추이
  const s4 = wb.addWorksheet('에이전트·평가추이');
  s4.columns = [
    { header: '구분', key: 'kind', width: 12 },
    { header: '시각 / Heartbeat', key: 'time', width: 26 },
    { header: '이름 / ID', key: 'name', width: 32 },
    { header: '상태 / 트리거', key: 'status', width: 20 },
    { header: '준수율 / 세부', key: 'detail', width: 44 },
  ];
  styleHeader(s4);
  for (const ag of report.agentHealth.agents) {
    s4.addRow({
      kind: '에이전트',
      time: ag.lastHeartbeatAt,
      name: `${ag.displayName} (${ag.agentType})`,
      status: ag.healthState,
      detail:
        ag.issueCollectors.length === 0
          ? '모든 수집기 정상'
          : ag.issueCollectors.map((c) => `${c.collectorName}:${c.state}(${c.errorCode})`).join(', '),
    });
  }
  for (const pt of report.trend) {
    s4.addRow({
      kind: '평가 추이',
      time: pt.executedAt,
      name: pt.id,
      status: pt.trigger,
      detail: `준수율 ${pt.complianceRate}% (PASS ${pt.passCount} / WARN ${pt.warnCount} / FAIL ${pt.failCount})`,
    });
  }

  const out = await wb.xlsx.writeBuffer();
  return Buffer.from(out);
}
