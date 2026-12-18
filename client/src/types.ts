export type FactValueType = 'boolean' | 'enum' | 'integer' | 'number' | 'date' | 'multi_select';
export type FactCategory = 'company_profile' | 'technical' | 'administrative';
export type InputSource =
  | 'WEB_FORM'
  | 'CONFIG_FILE_UPLOAD'
  | 'CONNECTOR_AWS'
  | 'CONNECTOR_CLOUD_MOCK'
  | 'AGENT_GRPC'
  | 'DEFAULT';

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
  options?: Array<{ value: string; label: string }>;
  defaultValue: boolean | string | number | string[] | null;
  requiresEvidence?: boolean;
  defaultRenewalDays?: number;
  visibleWhen?: Array<{ fact: string; op: string; value: unknown }>;
}

export type OverrideReasonCode =
  | 'COLLECTOR_MISCONFIGURED'
  | 'OUT_OF_SCOPE_SYSTEM'
  | 'COMPENSATING_CONTROL_VERIFIED'
  | 'MANUAL_VERIFICATION_COMPLETED';

export const OVERRIDE_REASON_LABELS: Record<OverrideReasonCode, string> = {
  COLLECTOR_MISCONFIGURED: '수집기 설정 오류로 자동 수집값이 부정확함',
  OUT_OF_SCOPE_SYSTEM: '점검 범위 밖(대상 제외) 시스템의 값임',
  COMPENSATING_CONTROL_VERIFIED: '보완 통제로 위험이 해소됨을 확인함',
  MANUAL_VERIFICATION_COMPLETED: '담당자가 직접 현황을 재확인함',
};

export interface FactConflict {
  factKey: string;
  autoSource: string;
  autoValue: boolean | string | number | string[] | null;
  autoCollectedAt: string;
  manualValue: boolean | string | number | string[] | null;
}

export interface FactEntry {
  value: boolean | string | number | string[] | null;
  source: InputSource;
  collectedAt: string;
  override?: {
    reasonCode: OverrideReasonCode;
    actor: string;
    overriddenAt: string;
    expiresAt: string;
  };
}

export type EvidenceReviewStatus = 'PENDING' | 'APPROVED' | 'REJECTED';

export interface EvidenceRecord {
  id: string;
  factKey: string;
  fileName: string;
  documentType: string;
  approvedDate: string;
  renewalCycleDays: number;
  owner: string;
  sha256: string;
  uploadedAt: string;
  storedPath?: string;
  hasFile?: boolean;
  encrypted?: boolean;
  mimeType?: string;
  fileSize?: number;
  periodLabel?: string;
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

export type EvaluationStatus = 'PASS' | 'WARN' | 'PARTIAL' | 'FAIL' | 'N/A' | 'UNKNOWN';

export interface LawReference {
  lawId: string;
  lawName: string;
  article: string;
  effectiveDate: string;
  summary: string;
}

export interface RuleEvaluationItem {
  ruleId: string;
  ruleVersion: string;
  domain: string;
  ismspControlCode: string;
  ismspControlName: string;
  title: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  status: EvaluationStatus;
  reason: string;
  observedFacts: Record<string, { value: unknown; source: InputSource }>;
  dataQuality?: Array<{ factKey: string; issue: 'MISSING' | 'STALE' | 'DEFAULT_VALUE' | 'MANUAL_OVERRIDE'; detail: string }>;
  evidenceStatus?: {
    attached: boolean;
    fileName?: string;
    approvedDate?: string;
    expiresDate?: string;
    daysRemaining?: number;
    sha256?: string;
  };
  lawReferences: LawReference[];
  remediation: { title: string; action: string };
}

export interface EvaluationRun {
  id: string;
  trigger: string;
  executedAt: string;
  companyName: string;
  postureSnapshotId: string;
  rulesetVersion: string;
  lawBaselineVersion: string;
  summary: {
    totalRules: number;
    applicableRules: number;
    passCount: number;
    warnCount: number;
    partialCount: number;
    failCount: number;
    naCount: number;
    unknownCount?: number;
    complianceRate: number;
    previousComplianceRate: number | null;
    deltaRate: number | null;
    criticalFailCount: number;
    highFailCount: number;
    domainSummaries: Array<{
      domain: string;
      total: number;
      applicable: number;
      pass: number;
      warn: number;
      partial: number;
      fail: number;
      na: number;
      unknown?: number;
      complianceRate: number;
    }>;
  };
  results: RuleEvaluationItem[];
}

export interface EvaluationHistoryItem {
  id: string;
  executedAt: string;
  trigger: string;
  companyName: string;
  complianceRate: number;
  failCount: number;
  warnCount: number;
  passCount: number;
  naCount: number;
}

export interface LawBaseline {
  lawId: string;
  lawName: string;
  mstCode: string;
  currentVersion: string;
  effectiveDate: string;
  lastSyncedAt: string;
  sourceMode: string;
  keyArticlesCount: number;
}

export interface EvaluationRule {
  ruleId: string;
  version: string;
  status: string;
  domain: string;
  ismspControlCode: string;
  ismspControlName: string;
  title: string;
  severity: string;
  lawReferences: LawReference[];
  evaluation: unknown;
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
  generatedBy: string;
  proposedRule: EvaluationRule;
  needsManualEdit?: boolean;
  sourceChange?: { lawId: string; articleNo: string; changeType: 'ADDED' | 'MODIFIED' | 'REMOVED' };
  reviewedBy?: string;
  reviewedAt?: string;
  reviewNote?: string;
}

export interface SchedulerStatus {
  enabled: boolean;
  intervalSeconds: number;
  lastRunAt: string | null;
  nextRunAt: string | null;
  totalRuns: number;
  lawApiConfigured: boolean;
  llmConfigured: boolean;
}

export interface AuditLogEntry {
  id: number;
  timestamp: string;
  actor: string;
  action: string;
  target: string;
  detail: string;
}

export interface AgentNodeView {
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
  healthState: string;
  registeredAt: string;
  lastHeartbeatAt: string;
  lastReportAt: string | null;
  uptimeSeconds: number;
  collectors: Array<{
    collectorName: string;
    state: string;
    lastCollectedAt: string;
    errorCode: string;
  }>;
}

export interface AggregatedFactSummary {
  factKey: string;
  aggregationMode: string;
  aggregatedValue: boolean | string | number | string[];
  contributingCount: number;
  /** 가장 약한 관측 전체 개수(목록이 Top N으로 잘려도 원래 개수) */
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

export interface AgentReportSummary {
  reportId: string;
  agentId: string;
  displayName: string;
  reportedAt: string;
  acceptedCount: number;
  rejectedCount: number;
  evaluationRunId: string | null;
}

export interface CountWithOffline {
  value: string;
  count: number;
  offline: number;
}

export interface AgentFleetSummary {
  total: number;
  online: number;
  degraded: number;
  offline: number;
  byType: CountWithOffline[];
  byZone: CountWithOffline[];
  byLabel: Record<string, CountWithOffline[]>;
  offlineTop: Array<{ agentId: string; displayName: string; hostIdentifier: string; lastHeartbeatAt: string }>;
}

export interface ScopeSummary {
  filterActive: boolean;
  totalObservations: number;
  excluded: number;
  unmapped: number;
  indirect: number;
  excludedTargets: Array<{ assetId: string; assetName: string; targetResource: string }>;
  unmappedTargets: string[];
}

export interface AgentsOverviewResponse {
  grpcPort: number;
  protoPackage: string;
  /** 이상 우선 정렬 후 agentLimit개로 잘린 목록 */
  agents: AgentNodeView[];
  agentsMatched: number;
  agentSummary: AgentFleetSummary;
  aggregatedFacts: AggregatedFactSummary[];
  scopeSummary: ScopeSummary | null;
  recentReports: AgentReportSummary[];
}

export interface AgentListQuery {
  q?: string;
  health?: 'online' | 'degraded' | 'offline';
  type?: string;
  zone?: string;
  label?: string;
  agentLimit?: number;
  topN?: number;
}

export interface WorstTarget {
  target: string;
  failedFacts: number;
  failedFactKeys: string[];
}

export interface GroupOverview {
  groupKey: string;
  labels: Record<string, string>;
  targets: number;
  staleObservations: number;
  booleanPassed: number;
  booleanFailed: number;
  passRate: number | null;
  failingFacts: number;
  worstTargets: WorstTarget[];
  worstTargetsTotal: number;
}

export interface GroupViewScope {
  totalObservations: number;
  included: number;
  excluded: number;
  unmapped: number;
  indirect: number;
}

export interface GroupOverviewResponse {
  generatedAt: string;
  groupBy: string[];
  frameworkId: string | null;
  topN: number;
  scope: GroupViewScope;
  groups: GroupOverview[];
}

export interface GroupFactDetail {
  groupKey: string;
  labels: Record<string, string>;
  aggregationMode: string | null;
  aggregatedValue: boolean | string | number | string[] | null;
  total: number;
  stale: number;
  passed: number | null;
  failed: number | null;
  weakest: AggregatedFactSummary['weakestAgents'];
  weakestTotal: number;
  decidesGlobal: boolean;
}

export interface GroupFactDetailResponse {
  generatedAt: string;
  groupBy: string[];
  frameworkId: string | null;
  topN: number;
  scope: GroupViewScope;
  factKey: string;
  global: AggregatedFactSummary | null;
  groups: GroupFactDetail[];
}

export interface GroupConfigResponse {
  groupBy: string[];
  maxKeys: number;
  availableKeys: Array<{ key: string; label: string }>;
}

export interface LawImpactedRule {
  ruleId: string;
  title: string;
  ismspControlCode: string;
  via: 'RULE_REFERENCE' | 'LAW_ANNOTATION';
}

export interface LawChange {
  lawId: string;
  lawName: string;
  articleNo: string;
  title: string;
  changeType: 'ADDED' | 'MODIFIED' | 'REMOVED';
  impactedRules: LawImpactedRule[];
}

export interface LawChangeSet {
  id: string;
  lawId: string;
  lawName: string;
  detectedAt: string;
  fromVersion: string;
  toVersion: string;
  changes: LawChange[];
}

export interface LlmSettings {
  enabled: boolean;
  model: string;
  effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  allowCompanyData: boolean;
  apiKeyConfigured: boolean;
  apiKeySource?: 'STORED_ENCRYPTED' | 'ENV' | 'NONE';
  apiKeyMasked?: string;
  usage?: { calls: number; inputTokens: number; outputTokens: number; cacheReadTokens: number };
}

export interface ArticleAnalysis {
  lawId: string;
  articleNo: string;
  title: string;
  requirementSummary: string;
  assessment: 'CONSISTENT' | 'GAP' | 'UNCLEAR';
  evidenceFacts: string[];
  gaps: string[];
  checkpoints: Array<{ text: string; priority: 'HIGH' | 'MEDIUM' | 'LOW' }>;
  relatedRuleIds: string[];
  engineStatuses: Record<string, string>;
}

export interface LawGapReport {
  id: string;
  createdAt: string;
  evaluationId: string;
  model: string;
  lawsAnalyzed: string[];
  articles: ArticleAnalysis[];
  errors: string[];
  cachedArticles?: number;
  notice: string;
}

export type ManagementStatus = 'UNIDENTIFIED' | 'MANAGED' | 'DECOMMISSIONING' | 'DECOMMISSIONED' | 'EXCLUDED';
export type TagCategory = 'CORE' | 'SECURITY' | 'CUSTOM';
export type TagValueType = 'ENUM' | 'MULTI_ENUM' | 'STRING' | 'NUMBER' | 'BOOLEAN' | 'DATE';
export type TagAuthority = 'OBSERVED_OK' | 'MANAGED_ONLY';
export type TagSource = 'observed' | 'inferred' | 'managed';
export type ScopeValue = 'IN_SCOPE' | 'OUT_OF_SCOPE' | 'INDIRECT';
export type TagValue = string | number | boolean | string[];

export interface InventorySystem {
  id: string;
  name: string;
  type: string;
  environment: string;
  owner: string;
  hasPersonalData: boolean;
  note: string;
  parentId?: string | null;
  canonicalKey?: string;
  managementStatus?: ManagementStatus;
}

export interface TagDefinition {
  key: string;
  label: string;
  category: TagCategory;
  valueType: TagValueType;
  allowedValues: string[] | null;
  pattern: string | null;
  required: boolean;
  inheritable: boolean;
  authority: TagAuthority;
  appliesTo: string[] | null;
  externalKeyAliases: string[];
  description: string;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AssetTagRecord {
  assetId: string;
  key: string;
  value: TagValue;
  source: TagSource;
  updatedBy: string;
  updatedAt: string;
}

export interface AssetScopeDecision {
  assetId: string;
  frameworkId: string;
  scope: ScopeValue;
  rationale: string;
  approvedBy: string;
  approvedAt: string | null;
  reviewBy: string | null;
  updatedAt: string;
}

export interface EffectiveTag {
  key: string;
  label: string;
  category: TagCategory;
  valueType: TagValueType;
  value: TagValue;
  source: TagSource;
  inheritedFrom: string | null;
  drift: boolean;
  observedValue?: TagValue;
  unregistered?: boolean;
}

export interface EffectiveScope {
  frameworkId: string;
  scope: ScopeValue;
  rationale: string;
  approvedBy: string;
  approvedAt: string | null;
  reviewBy: string | null;
  inheritedFrom: string | null;
  reviewDue: boolean;
}

export interface EffectiveAssetMetadata {
  assetId: string;
  tags: EffectiveTag[];
  scopes: EffectiveScope[];
  missingRequiredKeys: string[];
  driftKeys: string[];
  reviewDueFrameworks: string[];
  unregisteredObservedKeys: string[];
}

export interface CollectorFieldSpec {
  key: string;
  label: string;
  secret: boolean;
  required?: boolean;
  multiline?: boolean;
  isUrl?: boolean;
  placeholder?: string;
}

export interface CollectorProviderSchema {
  provider: string;
  label: string;
  description: string;
  fields: CollectorFieldSpec[];
}

export interface MaskedSecretInfo {
  configured: boolean;
  masked: string;
}

export interface CollectorConfigItem {
  id: string;
  name: string;
  provider: string;
  enabled: boolean;
  scheduleCron: string;
  config: Record<string, string>;
  secrets: Record<string, MaskedSecretInfo>;
  customSecretKeys: string[];
  note: string;
  lastTestedAt: string | null;
  lastStatus: string;
  createdAt: string;
  updatedAt: string;
}

export interface DailyMetricSnapshot {
  snapshotDate: string;
  capturedAt: string;
  complianceRate: number;
  passCount: number;
  failCount: number;
  warnCount: number;
  unknownCount: number;
  naCount: number;
  totalRules: number;
  assetCount: number;
  unidentifiedAssetCount: number;
  openActionCount: number;
  evaluationId: string;
  frameworkRates?: Record<string, number>;
}

export interface FrameworkPeriodDelta {
  current: number;
  baseline: number;
  delta: number;
}

export interface WeeklyDeltaSummary {
  days: number;
  hasBaseline: boolean;
  isFullWindow: boolean;
  actualDaysDiff: number;
  baselineDate: string | null;
  currentDate: string | null;
  complianceRateDelta: number | null;
  passDelta: number | null;
  failDelta: number | null;
  warnDelta: number | null;
  unknownDelta: number | null;
  assetDelta: number | null;
  unidentifiedAssetDelta: number | null;
  openActionDelta: number | null;
  frameworkDeltas?: Record<string, FrameworkPeriodDelta>;
  baseline: DailyMetricSnapshot | null;
  current: DailyMetricSnapshot | null;
}

export interface ReportAnalysisCommentary {
  evaluationId: string;
  summary: string;
  keyRisks: string[];
  recommendations: string[];
  source: 'MANUAL' | 'CLAUDE';
  model?: string;
  updatedAt: string;
  updatedBy: string;
}

export type DataRequestCategory = 'EVIDENCE' | 'FACT' | 'ARCHITECTURE' | 'ACTION' | 'GENERAL';
export type DataRequestChannel = 'SLACK' | 'EMAIL' | 'BOTH';
export type DataRequestStatus = 'PENDING' | 'IN_PROGRESS' | 'SUBMITTED' | 'APPROVED' | 'CANCELLED';

export interface DataRequestRecord {
  id: string;
  title: string;
  category: DataRequestCategory;
  targetRef: string;
  description: string;
  recipientName: string;
  recipientTeam: string;
  recipientEmail: string;
  recipientSlack: string;
  channel: DataRequestChannel;
  dueDate: string;
  reminderIntervalHours: number;
  status: DataRequestStatus;
  lastRemindedAt: string | null;
  reminderCount: number;
  responseNote: string;
  requestedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface EmailSettings {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  fromAddress: string;
  fromName: string;
  passwordConfigured: boolean;
  passwordMasked: string;
}

export interface InventoryRecommendation {
  systemId: string;
  name: string;
  type: string;
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  status: 'CONNECTED' | 'PARTIAL' | 'NOT_CONNECTED' | 'NO_COLLECTOR';
  collector: { label: string; command: string; prerequisite: string; facts: string[] } | null;
  factsGained: string[];
  unknownRulesResolved: Array<{ ruleId: string; title: string }>;
  reasons: string[];
  nextAction: string;
}

export interface InventoryRecommendationReport {
  generatedAt: string;
  evaluationId: string | null;
  summary: { systems: number; connected: number; needsAction: number; manualEvidenceSystems: number };
  recommendations: InventoryRecommendation[];
  missingSystemTypes: Array<{ type: string; reason: string; unknownRules: number }>;
  manualFacts: string[];
  notice: string;
}

export type ActionItemStatus = 'OPEN' | 'IN_PROGRESS' | 'RESOLVED';

export interface FrameworkImpactRef {
  frameworkId: string;
  shortName: string;
  controlCodes: string[];
}

export interface ActionItemRecord {
  id: string;
  ruleId: string;
  ismspControlCode: string;
  domain: string;
  title: string;
  actionGuide: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  evaluationStatus: EvaluationStatus;
  reason: string;
  status: ActionItemStatus;
  assignee: string;
  dueDate: string;
  note: string;
  sourceEvaluationId: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt: string | null;
  impactedFrameworks?: FrameworkImpactRef[];
}

export interface ActionItemsResponse {
  summary: {
    total: number;
    open: number;
    inProgress: number;
    resolved: number;
    overdue: number;
  };
  items: ActionItemRecord[];
}

export interface NotificationSettings {
  enabled: boolean;
  channelType: 'SLACK' | 'WEBHOOK';
  webhookUrl: string;
  webhookConfigured?: boolean;
  events: {
    EVIDENCE_EXPIRING: boolean;
    LAW_AMENDMENT: boolean;
    AGENT_OFFLINE: boolean;
    EVALUATION_REGRESSION: boolean;
    SCHEDULED_REPORT: boolean;
  };
  scheduledReportIntervalHours: number;
  lastScheduledReportAt: string | null;
}

export interface NotificationDeliveryRecord {
  id: string;
  eventType: string;
  channelType: 'SLACK' | 'WEBHOOK';
  title: string;
  summary: string;
  status: 'SENT' | 'DRY_RUN' | 'FAILED';
  httpStatus: number | null;
  errorMessage: string | null;
  sentAt: string;
}

export interface FrameworkPackOverview {
  id: string;
  name: string;
  shortName: string;
  version: string;
  jurisdiction: string;
  weeklyDelta?: {
    delta: number;
    baseline: number;
    baselineDate: string | null;
    actualDaysDiff: number;
    isFullWindow: boolean;
  } | null;
  category: 'certification' | 'regulation' | 'internal';
  isDefault: boolean;
  description: string;
  totalControls: number;
  domains: string[];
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
  } | null;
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
    category: 'certification' | 'regulation' | 'internal';
    isDefault: boolean;
    description: string;
  };
  sourceEvaluationId: string;
  evaluatedAt: string;
  companyName: string;
  summary: NonNullable<FrameworkPackOverview['summary']>;
  domainSummaries: FrameworkDomainSummary[];
  controls: FrameworkControlResult[];
}

export type PolicyStrictness = 'STRICTER' | 'ALIGNED' | 'WEAKER' | 'CUSTOM';

export interface PolicyCondition {
  fact: string;
  op: '==' | '!=' | '>=' | '<=' | '>' | '<' | 'in' | 'contains_all';
  value: boolean | string | number | string[];
}

export interface EvaluatedPolicyClause {
  clauseId: string;
  title: string;
  text: string;
  mappedBy: 'CLAUDE_LLM' | 'HEURISTIC' | 'MANUAL' | 'UNMAPPED';
  condition: PolicyCondition | null;
  matchedRuleIds: string[];
  strictness: PolicyStrictness;
  rationale: string;
  status: EvaluationRun['results'][number]['status'] | 'UNMAPPED';
  observedValue: unknown;
  observedSource: string | null;
  evaluationReason: string;
  relatedControls: Array<{ frameworkId: string; shortName: string; code: string; name: string }>;
}

export interface PolicyMappingAnalysis {
  policyName: string;
  policyText: string;
  analyzedAt: string;
  interpreterMode: 'CLAUDE_LLM' | 'HEURISTIC' | 'HYBRID';
  clauses: EvaluatedPolicyClause[];
  summary: {
    totalClauses: number;
    mappedClauses: number;
    passCount: number;
    failCount: number;
    unknownCount: number;
    unmappedCount: number;
    complianceRate: number;
    stricterCount: number;
    alignedCount: number;
    weakerCount: number;
  };
  frameworkComparison: Array<{
    frameworkId: string;
    shortName: string;
    name: string;
    totalControls: number;
    coveredByPolicy: number;
    coveragePercent: number;
  }>;
  missingRecommendations: Array<{
    ruleId: string;
    ismspControlCode: string;
    title: string;
    severity: string;
    suggestion: string;
  }>;
}

export interface UnifiedBaselineRequirement {
  factKey: string;
  label: string;
  strictestCondition: { fact: string; op: string; value: boolean | string | number | string[] };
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

export interface ArchitectureSubmission {
  serviceName: string;
  inCertificationScope: boolean;
  networkZone: ArchitectureNetworkZone;
  ciaRating: { confidentiality: 1 | 2 | 3; integrity: 1 | 2 | 3; availability: 1 | 2 | 3 };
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
  dueDate: string;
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

export interface ArchitectureAggregationReport {
  generatedAt: string;
  summary: {
    totalRequests: number;
    requestedCount: number;
    submittedCount: number;
    changesRequestedCount: number;
    approvedCount: number;
    overdueCount: number;
    responseRate: number;
    approvalRate: number;
    scopedServiceCount: number;
    totalComponents: number;
    piiComponents: number;
    unencryptedPiiComponents: number;
    totalDataFlows: number;
    piiFlows: number;
    crossBorderFlows: number;
    totalVendors: number;
    unreviewedVendorContracts: number;
  };
  alerts: string[];
  components: Array<ArchitectureComponent & { requestId: string; domainTeam: string; serviceName: string; status: string }>;
  dataFlows: Array<ArchitectureDataFlow & { requestId: string; domainTeam: string; serviceName: string; status: string }>;
  externalVendors: Array<
    ArchitectureExternalVendor & { requestId: string; domainTeam: string; serviceName: string; status: string }
  >;
  mermaidDiagram: string;
}

export interface ArchitectureOverviewResponse {
  requests: ArchitectureRequestRecord[];
  aggregation: ArchitectureAggregationReport;
}

export type PolicyDocumentCategory =
  | 'SECURITY_POLICY'
  | 'PRIVACY_PLAN'
  | 'INFRA_STANDARD'
  | 'DEV_GUIDELINE'
  | 'HR_OPERATIONS'
  | 'OTHER';

export interface PolicyPortfolioConflict {
  id: string;
  type: 'DIRECT_CONTRADICTION' | 'THRESHOLD_CONFLICT' | 'DUPLICATE_CLAUSE';
  severity: 'CRITICAL' | 'HIGH' | 'LOW';
  factKey: string;
  factLabel: string;
  summary: string;
  recommendedCondition: { fact: string; op: string; value: unknown };
  resolutionGuide: string;
  clauses: Array<{
    documentId: string;
    documentName: string;
    clauseId: string;
    title: string;
    text: string;
    condition: { fact: string; op: string; value: unknown };
  }>;
}

export interface PolicyPortfolioDeficit {
  documentId: string;
  documentName: string;
  clauseId: string;
  title: string;
  factKey: string;
  factLabel: string;
  policyCondition: { fact: string; op: string; value: unknown };
  requiredCondition: { fact: string; op: string; value: unknown };
  drivingFrameworks: Array<{ frameworkId: string; shortName: string }>;
  reason: string;
}

export interface PolicyPortfolioOutdatedRef {
  documentId: string;
  documentName: string;
  clauseId: string;
  title: string;
  code: string;
  deprecatedTerm: string;
  replacement: string;
  severity: 'HIGH' | 'MEDIUM';
}

export interface PolicyPortfolioMissingControl {
  ruleId: string;
  ismspControlCode: string;
  domain: string;
  title: string;
  severity: string;
  impactedFrameworks: FrameworkImpactRef[];
  suggestedAction: string;
}

export interface PolicyPortfolioRealityDrift {
  factKey: string;
  factLabel: string;
  strictestPolicyCondition: { fact: string; op: string; value: unknown };
  sourceDocuments: string[];
  status: 'PASS' | 'FAIL' | 'UNKNOWN';
  observedValue: unknown;
  observedSource: string | null;
  detail: string;
}

export interface PolicyPortfolioLlmReview {
  id: string;
  analyzedAt: string;
  model: string;
  documentSignature: string;
  documentCount: number;
  clauseCount: number;
  redacted: boolean;
  executiveSummary: string;
  semanticConflicts: Array<{
    severity: 'CRITICAL' | 'HIGH' | 'MEDIUM';
    category: string;
    title: string;
    description: string;
    involvedClauses: Array<{ documentName: string; clauseId: string; excerpt: string }>;
    suggestedResolution: string;
  }>;
  ambiguities: Array<{
    severity: 'HIGH' | 'MEDIUM' | 'LOW';
    documentName: string;
    clauseId: string;
    vagueExpression: string;
    auditRisk: string;
    concreteRewrite: string;
  }>;
  semanticGaps: Array<{
    severity: 'CRITICAL' | 'HIGH' | 'MEDIUM';
    targetControl: string;
    area: string;
    gapDescription: string;
    draftClause: string;
  }>;
}

export interface PolicyPortfolioAnalysis {
  analyzedAt: string;
  documentSignature: string;
  documents: Array<{
    id: string;
    name: string;
    category: PolicyDocumentCategory;
    version: string;
    fileName: string;
    interpreterMode: 'CLAUDE_LLM' | 'HEURISTIC' | 'HYBRID';
    clauseCount: number;
    mappedClauseCount: number;
    importedBy: string;
    updatedAt: string;
  }>;
  summary: {
    totalDocuments: number;
    totalClauses: number;
    mappedClauses: number;
    conflictCount: number;
    duplicateCount: number;
    deficitCount: number;
    outdatedRefCount: number;
    missingControlCount: number;
    realityFailCount: number;
    realityUnknownCount: number;
    llmSemanticConflictCount: number;
    llmAmbiguityCount: number;
    llmSemanticGapCount: number;
  };
  conflicts: PolicyPortfolioConflict[];
  deficits: PolicyPortfolioDeficit[];
  outdatedReferences: PolicyPortfolioOutdatedRef[];
  missingControls: PolicyPortfolioMissingControl[];
  realityDrift: PolicyPortfolioRealityDrift[];
  frameworkCoverage: Array<{
    frameworkId: string;
    shortName: string;
    name: string;
    totalControls: number;
    coveredByPolicy: number;
    coveragePercent: number;
  }>;
  llmReview: PolicyPortfolioLlmReview | null;
  llmReviewStale: boolean;
}

export interface PolicyPortfolioResponse {
  portfolio: PolicyPortfolioAnalysis;
  llmReady: boolean;
  apiKeyConfigured?: boolean;
  allowCompanyData?: boolean;
}
