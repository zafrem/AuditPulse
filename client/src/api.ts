import type {
  ActionItemRecord,
  ActionItemsResponse,
  ActionItemStatus,
  AgentsOverviewResponse,
  ArchitectureOverviewResponse,
  ArchitectureRequestRecord,
  ArchitectureSubmission,
  AuditLogEntry,
  EvaluationHistoryItem,
  EvaluationRule,
  EvaluationRun,
  EvidenceRecord,
  FactConflict,
  FactFieldDefinition,
  FrameworkEvaluationView,
  FrameworkPackOverview,
  LawBaseline,
  PolicyDocumentCategory,
  PolicyMappingAnalysis,
  PolicyPortfolioLlmReview,
  PolicyPortfolioResponse,
  InventoryRecommendationReport,
  InventorySystem,
  LawGapReport,
  LlmSettings,
  LawChangeSet,
  NotificationDeliveryRecord,
  NotificationSettings,
  OverrideReasonCode,
  PostureSnapshot,
  RuleDraftProposal,
  SchedulerStatus,
  UnifiedStrictestBaseline,
} from './types';

const TOKEN_KEY = 'auditpulse_api_token';

function getToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export class UnauthorizedError extends Error {
  constructor(message = 'API 인증 토큰이 필요합니다.') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

const unauthorizedListeners = new Set<() => void>();

export function onUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

/** API 토큰 헤더를 첨부해 요청하고, 401 응답 시 로그인 모달 트리거 콜백을 호출한다. */
async function authedFetch(url: string, init?: RequestInit): Promise<Response> {
  const token = getToken();
  const headers = new Headers(init?.headers);
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(url, { ...init, headers });
  if (res.status === 401) {
    for (const listener of unauthorizedListeners) {
      listener();
    }
  }
  return res;
}

export function setApiToken(token: string): void {
  try {
    if (token.trim()) localStorage.setItem(TOKEN_KEY, token.trim());
    else localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

export function clearApiToken(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
  } catch {
    // ignore
  }
}

export function hasApiToken(): boolean {
  return Boolean(getToken());
}

/** 자동 수집값과 다른 수동 입력이 사유 코드 없이 제출되었을 때(409) */
export class FactConflictError extends Error {
  constructor(
    message: string,
    public readonly conflicts: FactConflict[],
  ) {
    super(message);
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await authedFetch(url, init);
  if (!res.ok) {
    let msg = `요청 실패 (${res.status})`;
    try {
      const data = (await res.json()) as {
        message?: string;
        errors?: Array<{ key: string; message: string }>;
        conflicts?: FactConflict[];
      };
      if (res.status === 401) {
        throw new UnauthorizedError(data.message ?? msg);
      }
      if (res.status === 409 && data.conflicts?.length) {
        throw new FactConflictError(data.message ?? msg, data.conflicts);
      }
      if (data.errors?.length) {
        msg = `${data.message ?? msg}: ${data.errors.map((e) => e.message).join(', ')}`;
      } else if (data.message) {
        msg = data.message;
      }
    } catch (e) {
      if (e instanceof FactConflictError || e instanceof UnauthorizedError) throw e;
    }
    if (res.status === 401) throw new UnauthorizedError(msg);
    throw new Error(msg);
  }
  return (await res.json()) as T;
}

export const api = {
  getSchema: () => request<{ schemaVersion: string; fields: FactFieldDefinition[] }>('/api/v1/schema'),
  getPosture: () => request<PostureSnapshot>('/api/v1/posture'),
  updatePosture: (companyName: string, facts: Record<string, unknown>, overrides?: Record<string, OverrideReasonCode>) =>
    request<{ posture: PostureSnapshot; evaluation: EvaluationRun }>('/api/v1/posture', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ companyName, facts, overrides }),
    }),
  importConfigText: (content: string, format: 'json' | 'yaml') =>
    request<{ mappedCount: number; warnings: string[]; posture: PostureSnapshot; evaluation: EvaluationRun }>(
      '/api/v1/posture/import',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content, format }),
      },
    ),
  importConfigFile: (file: File) => {
    const form = new FormData();
    form.append('file', file);
    return request<{ mappedCount: number; warnings: string[]; posture: PostureSnapshot; evaluation: EvaluationRun }>(
      '/api/v1/posture/import',
      { method: 'POST', body: form },
    );
  },
  runCloudConnector: () =>
    request<{ mappedCount: number; posture: PostureSnapshot; evaluation: EvaluationRun }>(
      '/api/v1/posture/connector/cloud',
      { method: 'POST' },
    ),
  uploadEvidence: (payload: {
    factKey: string;
    approvedDate: string;
    renewalCycleDays: number;
    owner: string;
    documentType: string;
    periodLabel?: string;
    file?: File | null;
    fileName?: string;
  }) => {
    const form = new FormData();
    form.append('factKey', payload.factKey);
    form.append('approvedDate', payload.approvedDate);
    form.append('renewalCycleDays', String(payload.renewalCycleDays));
    form.append('owner', payload.owner);
    form.append('documentType', payload.documentType);
    if (payload.periodLabel) form.append('periodLabel', payload.periodLabel);
    if (payload.file) form.append('file', payload.file);
    if (payload.fileName) form.append('fileName', payload.fileName);
    return request<{ posture: PostureSnapshot; evaluation: EvaluationRun; historyCount?: number }>('/api/v1/posture/evidence', {
      method: 'POST',
      body: form,
    });
  },
  getEvidences: (factKey?: string) =>
    request<{
      summary: { total: number; approved: number; pending: number; rejected: number; encryptedFiles: number };
      countsByFact: Record<string, number>;
      items: EvidenceRecord[];
    }>(factKey ? `/api/v1/evidences?factKey=${encodeURIComponent(factKey)}` : '/api/v1/evidences'),
  downloadEvidenceById: (id: string, fileName: string) =>
    api.downloadFile(`/api/v1/evidences/${encodeURIComponent(id)}/download`, fileName),
  reviewEvidence: (id: string, reviewStatus: 'APPROVED' | 'REJECTED', reviewNote?: string) =>
    request<{ evidence: EvidenceRecord; evaluation: EvaluationRun }>(`/api/v1/evidences/${encodeURIComponent(id)}/review`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reviewStatus, reviewNote }),
    }),
  getEvaluations: () =>
    request<{ latest: EvaluationRun | null; history: EvaluationHistoryItem[] }>('/api/v1/evaluations'),
  getEvaluationById: (id: string) => request<EvaluationRun>(`/api/v1/evaluations/${id}`),
  runEvaluationNow: () => request<EvaluationRun>('/api/v1/evaluations/run', { method: 'POST' }),
  getLaws: () =>
    request<{
      rulesetVersion: string;
      lawBaselineVersion: string;
      baselines: LawBaseline[];
      rules: EvaluationRule[];
      proposals: RuleDraftProposal[];
    }>('/api/v1/laws'),
  getCoverage: () =>
    request<{
      masterLoaded: boolean;
      masterCount: number;
      totalRules: number;
      covered: number;
      coveragePercent: number | null;
      unverifiedRules: Array<{ ruleId: string; code: string }>;
      ruleAutomation: { auto: number; partial: number; manual: number };
      invalidRules: Array<{ ruleId: string; errors: string[] }>;
    }>('/api/v1/coverage'),
  getFrameworks: () => request<{ frameworks: FrameworkPackOverview[] }>('/api/v1/frameworks'),
  getFrameworkBaseline: (ids?: string[]) =>
    request<UnifiedStrictestBaseline>(
      ids && ids.length > 0
        ? `/api/v1/frameworks/baseline?ids=${encodeURIComponent(ids.join(','))}`
        : '/api/v1/frameworks/baseline',
    ),
  evaluateFramework: (id: string) => request<FrameworkEvaluationView>(`/api/v1/frameworks/${encodeURIComponent(id)}/evaluate`),
  downloadFrameworkReport: async (id: string, format: 'md' | 'json') =>
    api.downloadFile(`/api/v1/frameworks/${encodeURIComponent(id)}/report?format=${format}`, `framework-${id}.${format}`),
  downloadFrameworkBinderZip: async (id: string) =>
    api.downloadFile(`/api/v1/frameworks/${encodeURIComponent(id)}/binder.zip`, `${id}-binder.zip`),
  getPolicyMapperSample: () =>
    request<{ policyName: string; policyText: string; llmReady: boolean }>('/api/v1/policy-mapper/sample'),
  getCurrentPolicyMapping: () =>
    request<{ analysis: PolicyMappingAnalysis | null; llmReady: boolean }>('/api/v1/policy-mapper/current'),
  analyzeInternalPolicy: (payload: { policyName: string; policyText: string; useLlm: boolean }) =>
    request<{ analysis: PolicyMappingAnalysis; llmReady: boolean }>('/api/v1/policy-mapper/analyze', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  updatePolicyMappingClauses: (clauses: PolicyMappingAnalysis['clauses']) =>
    request<{ analysis: PolicyMappingAnalysis }>('/api/v1/policy-mapper/clauses', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ clauses }),
    }),
  publishInternalPolicyPack: () =>
    request<{ published: { packDir: string; controlCount: number; mappedRuleCount: number }; frameworkId: string }>(
      '/api/v1/policy-mapper/publish-pack',
      { method: 'POST' },
    ),
  getPolicyPortfolio: () => request<PolicyPortfolioResponse>('/api/v1/policy-mapper/documents'),
  importPolicyFiles: (files: File[], opts?: { category?: PolicyDocumentCategory; version?: string; useLlm?: boolean }) => {
    const form = new FormData();
    for (const f of files) form.append('files', f);
    if (opts?.category) form.append('category', opts.category);
    if (opts?.version) form.append('version', opts.version);
    if (opts?.useLlm !== undefined) form.append('useLlm', String(opts.useLlm));
    return request<{ importedCount: number } & PolicyPortfolioResponse>('/api/v1/policy-mapper/documents/import', {
      method: 'POST',
      body: form,
    });
  },
  importPolicyText: (payload: {
    name: string;
    category: PolicyDocumentCategory;
    version: string;
    content: string;
    useLlm: boolean;
  }) =>
    request<{ importedCount: number } & PolicyPortfolioResponse>('/api/v1/policy-mapper/documents/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  importSamplePolicies: () =>
    request<{ importedCount: number } & PolicyPortfolioResponse>('/api/v1/policy-mapper/documents/import-samples', {
      method: 'POST',
    }),
  deletePolicyDocument: (id: string) =>
    request<{ deleted: string; portfolio: PolicyPortfolioResponse['portfolio'] }>(
      `/api/v1/policy-mapper/documents/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  runPolicyPortfolioLlmReview: () =>
    request<{ llmReview: PolicyPortfolioLlmReview; portfolio: PolicyPortfolioResponse['portfolio'] }>(
      '/api/v1/policy-mapper/portfolio/llm-review',
      { method: 'POST' },
    ),
  publishPolicyPortfolioPack: () =>
    request<{ published: { packDir: string; controlCount: number; mappedRuleCount: number }; frameworkId: string }>(
      '/api/v1/policy-mapper/portfolio/publish-pack',
      { method: 'POST' },
    ),
  downloadPolicyPortfolioReport: (format: 'md' | 'json') =>
    api.downloadFile(`/api/v1/policy-mapper/portfolio/report?format=${format}`, `policy-portfolio.${format}`),
  getLlmSettings: () => request<LlmSettings>('/api/v1/settings/llm'),
  saveLlmSettings: (patch: Partial<LlmSettings>) =>
    request<LlmSettings>('/api/v1/settings/llm', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  runLawGapAnalysis: () => request<LawGapReport>('/api/v1/analysis/law-gap', { method: 'POST' }),
  getAnalysisReports: () => request<{ reports: LawGapReport[] }>('/api/v1/analysis/reports'),
  downloadAnalysisMarkdown: (id: string) => api.downloadFile(`/api/v1/analysis/reports/${encodeURIComponent(id)}?format=md`, 'law-gap.md'),
  getTemplates: () =>
    request<{
      templates: Array<{
        lawId: string;
        draft: { versionKey: string; generatedAt: string; articles: number; model: string } | null;
        approved: { versionKey: string; approvedBy?: string; approvedAt?: string; articles: number } | null;
      }>;
    }>('/api/v1/templates'),
  generateTemplates: () =>
    request<{ results: Array<{ lawId: string; modelCalls: number; reusedArticles: number; generatedArticles: number; errors: string[] }> }>(
      '/api/v1/templates/generate',
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' },
    ),
  approveTemplate: (lawId: string) => request(`/api/v1/templates/${encodeURIComponent(lawId)}/approve`, { method: 'POST' }),
  downloadChecklist: () => api.downloadFile('/api/v1/checklist?format=md', 'checklist.md'),
  getLawChanges: () => request<{ changeSets: LawChangeSet[] }>('/api/v1/laws/changes'),
  editProposal: (id: string, patch: Partial<EvaluationRule>) =>
    request<{ proposal: RuleDraftProposal }>(`/api/v1/laws/proposals/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  getLawMarkdown: (lawId: string) => request<{ fileName: string; content: string }>(`/api/v1/laws/${lawId}/markdown`),
  syncLaws: (simulate: boolean) =>
    request<{ message: string; detectedChanges: number }>(`/api/v1/laws/sync?simulate=${simulate}`, {
      method: 'POST',
    }),
  dryRunProposal: (id: string) =>
    request<{
      currentComplianceRate: number | null;
      projectedComplianceRate: number;
      deltaRate: number | null;
      beforeStatus: string | null;
      projectedStatus: string | null;
      projectedReason: string;
    }>(`/api/v1/laws/proposals/${id}/dry-run`, { method: 'POST' }),
  approveProposal: (id: string, note: string) =>
    request<{ evaluation: EvaluationRun }>(`/api/v1/laws/proposals/${id}/approve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    }),
  rejectProposal: (id: string, note: string) =>
    request(`/api/v1/laws/proposals/${id}/reject`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ note }),
    }),
  getScheduler: () => request<SchedulerStatus>('/api/v1/scheduler'),
  updateScheduler: (payload: { enabled?: boolean; intervalSeconds?: number }) =>
    request<SchedulerStatus>('/api/v1/scheduler', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  getInventory: () => request<{ systems: InventorySystem[]; types: string[]; environments: string[] }>('/api/v1/inventory'),
  getInventoryRecommendations: () => request<InventoryRecommendationReport>('/api/v1/inventory/recommendations'),
  saveInventory: (payload: Omit<InventorySystem, 'id'>, id?: string) =>
    request<InventorySystem>(id ? `/api/v1/inventory/${id}` : '/api/v1/inventory', {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  deleteInventory: (id: string) => request<{ deleted: string }>(`/api/v1/inventory/${id}`, { method: 'DELETE' }),
  getAuditLogs: () => request<{ logs: AuditLogEntry[] }>('/api/v1/audit-logs'),
  verifyAuditLogs: () =>
    request<{
      ok: boolean;
      mode: string;
      filePath?: string;
      checkedLines: number;
      issues: Array<{ line?: number; message: string }>;
    }>('/api/v1/audit-logs/verify'),
  getAuthMe: () =>
    request<{
      authEnabled: boolean;
      isProduction?: boolean;
      mockConnectorEnabled?: boolean;
      dataResetEnabled?: boolean;
      demoSeedEnabled?: boolean;
      actor: { name: string; role: string };
    }>('/api/v1/auth/me'),
  resetAllData: () =>
    request<{
      reset: true;
      posture: PostureSnapshot;
      evaluation: null;
      removedInternalPolicyPack: boolean;
    }>('/api/v1/system/reset', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirm: 'RESET_ALL_DATA' }),
    }),
  loadDemoData: () =>
    request<{
      seeded: true;
      summary: {
        companyName: string;
        complianceRate: number;
        evidencesCount: number;
        inventoryCount: number;
        agentsCount: number;
        policiesCount: number;
        architectureRequestsCount: number;
      };
      posture: PostureSnapshot;
      evaluation: EvaluationRun;
    }>('/api/v1/system/load-demo', {
      method: 'POST',
    }),
  downloadEvidence: (factKey: string, fileName: string) =>
    api.downloadFile(`/api/v1/posture/evidence/${encodeURIComponent(factKey)}/download`, fileName),
  getAgents: () => request<AgentsOverviewResponse>('/api/v1/agents'),
  getActions: () => request<ActionItemsResponse>('/api/v1/actions'),
  getArchitectureRequests: () => request<ArchitectureOverviewResponse>('/api/v1/architecture/requests'),
  createArchitectureRequest: (payload: {
    title: string;
    domainTeam: string;
    owner: string;
    dueDate: string;
    targetFrameworks: string[];
    requestNote: string;
  }) =>
    request<{ request: ArchitectureRequestRecord } & ArchitectureOverviewResponse>('/api/v1/architecture/requests', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  submitArchitecture: (
    id: string,
    payload: Omit<ArchitectureSubmission, 'submittedBy' | 'submittedAt'>,
  ) =>
    request<{ request: ArchitectureRequestRecord } & ArchitectureOverviewResponse>(
      `/api/v1/architecture/requests/${encodeURIComponent(id)}/submit`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    ),
  reviewArchitecture: (
    id: string,
    payload: { decision: 'APPROVE' | 'REQUEST_CHANGES'; note?: string; syncToInventory?: boolean },
  ) =>
    request<{ request: ArchitectureRequestRecord; syncedInventoryCount: number } & ArchitectureOverviewResponse>(
      `/api/v1/architecture/requests/${encodeURIComponent(id)}/review`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    ),
  deleteArchitectureRequest: (id: string) =>
    request<{ deleted: string } & ArchitectureOverviewResponse>(
      `/api/v1/architecture/requests/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    ),
  downloadArchitectureReport: (format: 'md' | 'json') =>
    api.downloadFile(`/api/v1/architecture/report?format=${format}`, `architecture-report.${format}`),
  syncActions: () => request<ActionItemsResponse>('/api/v1/actions/sync', { method: 'POST' }),
  updateAction: (
    id: string,
    patch: { status?: ActionItemStatus; assignee?: string; dueDate?: string; note?: string },
  ) =>
    request<{ item: ActionItemRecord } & ActionItemsResponse>(`/api/v1/actions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  getNotificationSettings: () => request<NotificationSettings>('/api/v1/notifications/settings'),
  saveNotificationSettings: (patch: Partial<NotificationSettings>) =>
    request<NotificationSettings>('/api/v1/notifications/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    }),
  getNotificationHistory: () => request<{ deliveries: NotificationDeliveryRecord[] }>('/api/v1/notifications/history'),
  sendTestNotification: () =>
    request<{ delivery: NotificationDeliveryRecord | null }>('/api/v1/notifications/test', { method: 'POST' }),
  sendReportNotification: () =>
    request<{ delivery: NotificationDeliveryRecord | null }>('/api/v1/notifications/send-report', { method: 'POST' }),
  triggerAgentCollectNow: (agentId: string) =>
    request<{ command: { commandId: string; delivered: boolean } }>(`/api/v1/agents/${agentId}/collect-now`, {
      method: 'POST',
    }),
  getSample: (name: 'aws-json' | 'infra-yaml') =>
    request<{ fileName: string; format: 'json' | 'yaml'; content: string }>(`/api/v1/samples/${name}`),
  /** 인증 헤더가 필요하므로 앵커 링크 대신 fetch → Blob 다운로드를 사용한다. */
  downloadReport: async (evalId: string, format: 'pdf' | 'xlsx' | 'csv' | 'json' | 'md') =>
    api.downloadFile(`/api/v1/reports/${encodeURIComponent(evalId)}?format=${format}`, `report.${format}`),
  /** 심사 제출 자료(운영현황·명세서·기준별 이행 증적) */
  downloadCertification: async (format: 'xlsx' | 'md') =>
    api.downloadFile(`/api/v1/certification/package?format=${format}`, `certification.${format}`),
  /** 상시 점검 운영 리포트(추이·Drift·개선과제·증적 만료·에이전트 가동성) */
  downloadContinuousReport: async (days: number, format: 'xlsx' | 'md' | 'json') =>
    api.downloadFile(`/api/v1/reports/continuous?days=${days}&format=${format}`, `continuous-ops-${days}d.${format}`),
  downloadFile: async (url: string, fallbackName: string) => {
    const res = await authedFetch(url);
    if (!res.ok) throw new Error(`리포트 다운로드 실패 (${res.status})`);
    const disposition = res.headers.get('Content-Disposition') ?? '';
    const m = /filename="?([^";]+)"?/.exec(disposition);
    const blob = await res.blob();
    const href = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = href;
    a.download = m?.[1] ?? fallbackName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(href);
  },
};
