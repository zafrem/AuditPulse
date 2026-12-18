export type FactValueType = 'boolean' | 'enum' | 'integer' | 'number' | 'date' | 'multi_select';

export type FactCategory = 'company_profile' | 'technical' | 'administrative';

export type InputSource =
  | 'WEB_FORM'
  | 'CONFIG_FILE_UPLOAD'
  | 'CONNECTOR_AWS'
  | 'CONNECTOR_CLOUD_MOCK'
  | 'AGENT_GRPC'
  | 'DEFAULT';

export interface FactFieldOption {
  value: string;
  label: string;
}

export interface FactFieldDefinition {
  key: string;
  category: FactCategory;
  section: string;
  label: string;
  description: string;
  type: FactValueType;
  required: boolean;
  unit?: string;
  min?: number;
  max?: number;
  options?: FactFieldOption[];
  defaultValue: boolean | string | number | string[] | null;
  requiresEvidence?: boolean;
  defaultRenewalDays?: number;
  visibleWhen?: ConditionClause[];
}

/** 자동 수집값을 수동 입력으로 덮어쓸 때 선택하는 사유 코드 (자유 서술 배제) */
export type OverrideReasonCode =
  | 'COLLECTOR_MISCONFIGURED'
  | 'OUT_OF_SCOPE_SYSTEM'
  | 'COMPENSATING_CONTROL_VERIFIED'
  | 'MANUAL_VERIFICATION_COMPLETED';

export interface FactOverride {
  reasonCode: OverrideReasonCode;
  actor: string;
  overriddenAt: string;
  /** 이 시각 이후에는 자동 수집값이 다시 우선한다 */
  expiresAt: string;
  /** 덮어쓰기 직전의 자동 수집값 */
  previous: { value: FactValue; source: InputSource; collectedAt: string };
  /** 오버라이드 유효 기간 중 새로 수집된 자동 수집값 (참고용, 판정에는 미반영) */
  latestAuto?: { value: FactValue; source: InputSource; collectedAt: string };
}

export type FactValue = boolean | string | number | string[] | null;

export interface FactEntry {
  value: FactValue;
  source: InputSource;
  collectedAt: string;
  override?: FactOverride;
}

export type EvidenceReviewStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface EvidenceRecord {
  id: string;
  factKey: string;
  fileName: string;
  documentType: string;
  approvedDate: string; // YYYY-MM-DD
  renewalCycleDays: number;
  owner: string;
  sha256: string;
  uploadedAt: string;
  storedPath?: string;
  encrypted?: boolean;
  mimeType?: string;
  fileSize?: number;
  periodLabel?: string; // 예: 2026-01, 2026-Q1 (시계열 다중 증적 구분)
  reviewStatus?: EvidenceReviewStatus;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
  reviewNote?: string | null;
}

export interface PostureSnapshot {
  id: string;
  companyName: string;
  createdAt: string;
  updatedAt: string;
  facts: Record<string, FactEntry>;
  evidences: Record<string, EvidenceRecord>;
}

export type RuleOperator =
  | '=='
  | '!='
  | '>='
  | '<='
  | '>'
  | '<'
  | 'in'
  | 'contains_all'
  | 'contains_any'
  | 'date_within_days';

export interface ConditionClause {
  fact: string;
  op: RuleOperator;
  value: boolean | string | number | string[];
}

export interface ConditionGroup {
  all?: ConditionClause[];
  any?: ConditionClause[];
}

export type Severity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export type ControlDomain = string;
/** @deprecated 멀티 프레임워크 확장을 위해 ControlDomain 사용 권장 (하위호환 별칭 유지) */
export type IsmspDomain = ControlDomain;

export interface LawReference {
  lawId: string;
  lawName: string;
  article: string;
  effectiveDate: string;
  summary: string;
}

export interface EvidenceRequirement {
  factKey: string;
  maxAgeDays: number;
  warnBeforeDays: number;
  description: string;
}

export interface EvaluationRule {
  ruleId: string;
  version: string;
  status: 'ACTIVE' | 'DRAFT' | 'ARCHIVED';
  frameworkId?: string;
  domain: ControlDomain;
  ismspControlCode: string;
  ismspControlName: string;
  title: string;
  severity: Severity;
  lawReferences: LawReference[];
  applicability?: ConditionGroup;
  evaluation: ConditionGroup;
  evidenceRequirement?: EvidenceRequirement;
  remediation: {
    title: string;
    action: string;
  };
}

/** UNKNOWN: 입력 누락·관측값 만료로 판정 또는 적용 여부를 결정할 수 없음 (N/A·FAIL과 구분) */
export type EvaluationStatus = 'PASS' | 'WARN' | 'PARTIAL' | 'FAIL' | 'N/A' | 'UNKNOWN';

export interface DataQualityIssue {
  factKey: string;
  issue: 'MISSING' | 'STALE' | 'DEFAULT_VALUE' | 'MANUAL_OVERRIDE';
  detail: string;
}

export interface RuleEvaluationItem {
  ruleId: string;
  ruleVersion: string;
  domain: IsmspDomain;
  ismspControlCode: string;
  ismspControlName: string;
  title: string;
  severity: Severity;
  status: EvaluationStatus;
  reason: string;
  observedFacts: Record<string, { value: unknown; source: InputSource }>;
  /** 판정에 사용된 팩트의 데이터 품질 이슈 (누락·오래됨·기본값·수동 오버라이드) */
  dataQuality?: DataQualityIssue[];
  evidenceStatus?: {
    attached: boolean;
    fileName?: string;
    approvedDate?: string;
    expiresDate?: string;
    daysRemaining?: number;
    sha256?: string;
  };
  lawReferences: LawReference[];
  remediation: {
    title: string;
    action: string;
  };
}

export interface DomainSummary {
  domain: IsmspDomain;
  total: number;
  applicable: number;
  pass: number;
  warn: number;
  partial: number;
  fail: number;
  na: number;
  unknown: number;
  complianceRate: number;
}

export interface EvaluationSummary {
  totalRules: number;
  applicableRules: number;
  passCount: number;
  warnCount: number;
  partialCount: number;
  failCount: number;
  naCount: number;
  unknownCount: number;
  complianceRate: number;
  previousComplianceRate: number | null;
  deltaRate: number | null;
  criticalFailCount: number;
  highFailCount: number;
  domainSummaries: DomainSummary[];
}

export interface EvaluationRun {
  id: string;
  trigger: 'MANUAL' | 'POSTURE_UPDATE' | 'RULE_APPROVED' | 'SCHEDULED' | 'INITIAL';
  executedAt: string;
  companyName: string;
  postureSnapshotId: string;
  /** 평가 입력(현황 팩트, 증적 해시, 규칙 버전)의 SHA-256. 리포트 출처 추적용 */
  inputHash?: string;
  rulesetVersion: string;
  lawBaselineVersion: string;
  summary: EvaluationSummary;
  results: RuleEvaluationItem[];
}

export interface LawBaseline {
  lawId: string;
  lawName: string;
  mstCode: string;
  currentVersion: string;
  effectiveDate: string;
  lastSyncedAt: string;
  sourceMode: 'OPEN_API' | 'LOCAL_MARKDOWN' | 'BUILTIN_BASELINE';
  keyArticlesCount: number;
  markdownFile?: string;
}

export interface RuleDraftProposal {
  id: string;
  createdAt: string;
  status: 'PENDING' | 'APPROVED' | 'REJECTED';
  lawName: string;
  changedArticle: string;
  changeSummary: string;
  diffBefore: string;
  diffAfter: string;
  generatedBy: 'CLAUDE_LLM' | 'RULE_DIFF_ENGINE';
  proposedRule: EvaluationRule;
  /** 이 초안을 만든 법령 조문 변경 (조항 단위 Diff 파이프라인에서 생성된 경우) */
  sourceChange?: {
    lawId: string;
    articleNo: string;
    changeType: 'ADDED' | 'MODIFIED' | 'REMOVED';
    hashBefore: string;
    hashAfter: string;
  };
  /** true: 평가 조건을 자동으로 도출하지 못해 사람이 규칙을 편집한 뒤에만 승인 가능 */
  needsManualEdit?: boolean;
  validationErrors?: string[];
  reviewedBy?: string;
  reviewedAt?: string;
  reviewNote?: string;
}

export interface AuditLogEntry {
  id: number;
  timestamp: string;
  actor: string;
  action: string;
  target: string;
  detail: string;
}

export interface SchedulerStatus {
  enabled: boolean;
  intervalSeconds: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  totalRuns: number;
  lawApiConfigured: boolean;
  llmConfigured: boolean;
  grpcPort?: number;
}

export interface AgentCollectorHealth {
  collectorName: string;
  state: string;
  lastCollectedAt: string;
  errorCode: string;
}

export interface AgentNodeRecord {
  agentId: string;
  hostIdentifier: string;
  displayName: string;
  agentType: string;
  networkZone: string;
  agentVersion: string;
  osName: string;
  osVersion: string;
  capabilities: string[];
  labels: Record<string, string>;
  sessionToken: string;
  /** 세션 토큰 만료 시각(ISO). 만료 시 재등록 필요 */
  tokenExpiresAt?: string;
  healthState: string;
  registeredAt: string;
  lastHeartbeatAt: string;
  lastReportAt: string | null;
  uptimeSeconds: number;
  collectors: AgentCollectorHealth[];
}

export interface AgentFactObservationRecord {
  agentId: string;
  displayName: string;
  hostIdentifier: string;
  networkZone: string;
  factKey: string;
  collectorName: string;
  targetResource: string;
  collectedAt: string;
  evidenceSha256: string;
  value: boolean | string | number | string[];
}

export interface AgentReportSummary {
  reportId: string;
  agentId: string;
  displayName: string;
  reportedAt: string;
  acceptedCount: number;
  rejectedCount: number;
  evaluationRunId: string | null;
}

export type AggregationMode = 'AND' | 'MIN' | 'MAX' | 'LOWEST_TIER' | 'INTERSECTION' | 'LATEST';

export interface AggregatedFactSummary {
  factKey: string;
  aggregationMode: AggregationMode;
  aggregatedValue: boolean | string | number | string[];
  contributingCount: number;
  /** 가장 약한 관측 전체 개수(weakestAgents가 잘려도 원래 개수) */
  weakestTotal?: number;
  weakestAgents: Array<{
    agentId: string;
    displayName: string;
    hostIdentifier: string;
    networkZone: string;
    targetResource: string;
    value: boolean | string | number | string[];
    collectedAt: string;
    evidenceSha256: string;
  }>;
  allAgents: Array<{
    agentId: string;
    displayName: string;
    hostIdentifier: string;
    targetResource?: string;
    value: boolean | string | number | string[];
    collectedAt: string;
  }>;
}

export interface QueuedAgentCommand {
  commandId: string;
  agentId: string;
  type: string;
  issuedAt: string;
  targetCollectors: string[];
  delivered: boolean;
}

// === 개선 과제 (Action Item, FR-EVL-006) ===

export type ActionItemStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';

export interface ActionItemRecord {
  id: string;
  ruleId: string;
  ismspControlCode: string;
  domain: IsmspDomain;
  title: string;
  actionGuide: string;
  severity: Severity;
  evaluationStatus: EvaluationStatus;
  reason: string;
  status: ActionItemStatus;
  assignee: string;
  dueDate: string; // YYYY-MM-DD
  note: string;
  sourceEvaluationId: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
}

// === 외부 알림 및 정기 리포트 발송 (FR-INP-007, FR-RPT-005) ===

export type NotificationChannelType = 'SLACK' | 'WEBHOOK';

export type NotificationEventType =
  | 'EVIDENCE_EXPIRING'
  | 'LAW_AMENDMENT'
  | 'AGENT_OFFLINE'
  | 'EVALUATION_REGRESSION'
  | 'SCHEDULED_REPORT'
  | 'TEST';

export interface NotificationSettings {
  enabled: boolean;
  channelType: NotificationChannelType;
  webhookUrl: string;
  events: Record<Exclude<NotificationEventType, 'TEST'>, boolean>;
  scheduledReportIntervalHours: number; // 0 = 비활성, 24 = 일간, 168 = 주간
  lastScheduledReportAt: string | null;
}

export interface NotificationDeliveryRecord {
  id: string;
  eventType: NotificationEventType;
  channelType: NotificationChannelType;
  title: string;
  summary: string;
  status: 'SENT' | 'DRY_RUN' | 'FAILED';
  httpStatus: number | null;
  errorMessage: string | null;
  sentAt: string;
}

// === 도메인팀 아키텍처 · 개인정보 흐름 요청 및 취합 (Domain Architecture Intake) ===

export type ArchitectureRequestStatus = 'REQUESTED' | 'SUBMITTED' | 'CHANGES_REQUESTED' | 'APPROVED';
export type ArchitectureNetworkZone = 'PUBLIC_DMZ' | 'PRIVATE_VPC' | 'INTERNAL_CORP' | 'HYBRID';
export type ArchitectureComponentRole = 'WEB' | 'API' | 'DB' | 'CACHE' | 'QUEUE' | 'STORAGE' | 'BATCH' | 'OTHER';
export type DataFlowLegalBasis =
  | 'CONSENT'
  | 'CONTRACT'
  | 'LEGAL_OBLIGATION'
  | 'ENTRUSTMENT'
  | 'THIRD_PARTY'
  | 'NONE';

export interface ArchitectureComponent {
  name: string;
  role: ArchitectureComponentRole;
  techStack: string;
  storesPersonalData: boolean;
  encryptedAtRest: boolean;
}

export interface ArchitectureDataFlow {
  source: string;
  target: string;
  protocol: string;
  dataTypes: string[];
  containsPersonalData: boolean;
  legalBasis: DataFlowLegalBasis;
  crossBorder: boolean;
  retentionPeriod: string;
}

export interface ArchitectureExternalVendor {
  vendorName: string;
  purpose: string;
  dataShared: string;
  contractReviewed: boolean;
  crossBorderCountry: string;
}

export interface ArchitectureCiaRating {
  confidentiality: 1 | 2 | 3;
  integrity: 1 | 2 | 3;
  availability: 1 | 2 | 3;
}

export interface ArchitectureSubmission {
  serviceName: string;
  inCertificationScope: boolean;
  networkZone: ArchitectureNetworkZone;
  ciaRating: ArchitectureCiaRating;
  components: ArchitectureComponent[];
  dataFlows: ArchitectureDataFlow[];
  externalVendors: ArchitectureExternalVendor[];
  diagramNotes: string;
  submittedBy: string;
  submittedAt: string;
}

export interface ArchitectureRequestRecord {
  id: string;
  title: string;
  domainTeam: string;
  owner: string;
  dueDate: string; // YYYY-MM-DD
  targetFrameworks: string[];
  targetSystemIds: string[];
  requestNote: string;
  status: ArchitectureRequestStatus;
  requestedBy: string;
  requestedAt: string;
  updatedAt: string;
  submission: ArchitectureSubmission | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  reviewNote: string | null;
}

// === 다중 사규 임포트 및 충돌·누락 분석 (Multi-Document Policy Library) ===

export type PolicyDocumentCategory =
  | 'SECURITY_POLICY'
  | 'PRIVACY_PLAN'
  | 'INFRA_STANDARD'
  | 'DEV_GUIDELINE'
  | 'HR_OPERATIONS'
  | 'OTHER';

export interface PolicyDocumentRecord {
  id: string;
  name: string;
  category: PolicyDocumentCategory;
  version: string;
  fileName: string;
  rawText: string;
  sha256: string;
  interpreterMode: 'CLAUDE_LLM' | 'HEURISTIC' | 'HYBRID';
  clauses: Array<{
    clauseId: string;
    title: string;
    text: string;
    mappedBy: 'CLAUDE_LLM' | 'HEURISTIC' | 'MANUAL' | 'UNMAPPED';
    condition: ConditionClause | null;
    matchedRuleIds: string[];
    strictness: 'STRICTER' | 'ALIGNED' | 'WEAKER' | 'CUSTOM';
    rationale: string;
  }>;
  importedBy: string;
  importedAt: string;
  updatedAt: string;
}

/** 그룹 등록 토큰: 이 토큰으로 등록한 에이전트에 서버가 정한 라벨을 자동 부여한다(토큰 원문은 저장하지 않음). */
export interface AgentEnrollmentTokenRecord {
  id: string;
  name: string;
  labels: Record<string, string>;
  createdBy: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
  useCount: number;
}
