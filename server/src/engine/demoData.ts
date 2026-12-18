import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AuditPulseStore } from '../db.js';
import type { ContinuousMonitor } from '../scheduler.js';
import { FRAMEWORKS_DIR } from '../paths.js';
import { createInitialPostureSnapshot, FACT_SCHEMA } from './schema.js';
import { EXTENDED_FACT_SCHEMA } from './extendedControls.js';
import { encryptBuffer, resolveEvidenceKey } from './crypto.js';
import {
  buildPolicyDocumentFromInput,
  publishPortfolioFrameworkPack,
  SAMPLE_POLICY_SUITE,
} from './policyPortfolio.js';
import {
  createArchitectureRequestRecord,
  validateArchitectureSubmission,
} from './architecture.js';
import type {
  AgentFactObservationRecord,
  AgentNodeRecord,
  AgentReportSummary,
  EvaluationRun,
  EvidenceRecord,
  FactEntry,
  PostureSnapshot,
} from '../types.js';

export const BLANK_COMPANY_NAME = '미설정 조직';
export const DEMO_COMPANY_NAME = '아크메 핀테크 (Demo)';

function isoDateOffset(daysOffset: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + daysOffset);
  return d.toISOString().slice(0, 10);
}

/**
 * 모든 팩트 값이 null(미입력)이고 증적이 비어 있는 백지 현황 스냅샷을 생성한다.
 * 전체 데이터 초기화(Reset) 시 사용한다.
 */
export function createBlankPostureSnapshot(): PostureSnapshot {
  const now = new Date().toISOString();
  const facts: Record<string, FactEntry> = {};
  for (const field of FACT_SCHEMA) {
    facts[field.key] = {
      value: null,
      source: 'DEFAULT',
      collectedAt: now,
    };
  }
  return {
    id: `posture-blank-${Date.now()}`,
    companyName: BLANK_COMPANY_NAME,
    createdAt: now,
    updatedAt: now,
    facts,
    evidences: {},
  };
}

export interface ResetSystemResult {
  reset: true;
  posture: PostureSnapshot;
  evaluation: null;
  removedInternalPolicyPack: boolean;
}

/**
 * AuditPulse의 모든 운영 데이터(현황, 증적 실물 파일, 평가 이력, 에이전트, 인벤토리,
 * 개선과제, 사규 문서 및 internal-policy 팩, 아키텍처 취합, 알림, 감사로그)를
 * 완전히 삭제하고 백지 상태로 초기화한다.
 */
export function resetSystemData(
  store: AuditPulseStore,
  monitor: ContinuousMonitor,
  actor = 'SYSTEM_ADMIN',
  options?: { frameworksDir?: string },
): ResetSystemResult {
  const frameworksDir = options?.frameworksDir ?? FRAMEWORKS_DIR;
  store.resetAllOperationalData();

  const internalPolicyDir = path.join(frameworksDir, 'internal-policy');
  let removedInternalPolicyPack = false;
  if (fs.existsSync(internalPolicyDir)) {
    fs.rmSync(internalPolicyDir, { recursive: true, force: true });
    removedInternalPolicyPack = true;
  }

  const blankPosture = createBlankPostureSnapshot();
  store.savePostureSnapshot(blankPosture);
  monitor.resetAfterDataWipe();

  store.addAuditLog(
    actor,
    'SYSTEM_DATA_RESET',
    'ALL_OPERATIONAL_DATA',
    `전체 데이터 초기화 완료 (사내 사규 팩 제거=${removedInternalPolicyPack})`,
  );

  return {
    reset: true,
    posture: blankPosture,
    evaluation: null,
    removedInternalPolicyPack,
  };
}

export interface SeedDemoSummary {
  companyName: string;
  complianceRate: number;
  passCount: number;
  warnCount: number;
  failCount: number;
  unknownCount: number;
  evidencesCount: number;
  inventoryCount: number;
  agentsCount: number;
  policiesCount: number;
  architectureRequestsCount: number;
}

export interface SeedDemoResult {
  seeded: true;
  summary: SeedDemoSummary;
  posture: PostureSnapshot;
  evaluation: EvaluationRun;
}

/**
 * GitHub에 버전 관리되는 공식 데모 데이터셋('아크메 핀테크 (Demo)')을 적재한다.
 * - 기존 운영 데이터를 깨끗하게 초기화한 뒤 멱등하게 적재
 * - 멀티 프레임워크 기준 차이를 체감할 수 있도록 ISMS-P/PCI-DSS/전자금융 간 차등 수치 포함
 * - 암호화된 시계열 증적 7건(만료임박 D-20 WARN 1건 포함), 인벤토리 4건,
 *   분산 gRPC 에이전트 3대, 다중 사규 3종 + 통합 팩, 도메인 아키텍처 3건, 추이 평가 2회
 */
export async function seedDemoData(
  store: AuditPulseStore,
  monitor: ContinuousMonitor,
  actor = 'DEMO_SEED',
  options?: { frameworksDir?: string },
): Promise<SeedDemoResult> {
  const frameworksDir = options?.frameworksDir ?? FRAMEWORKS_DIR;

  // 1. 기존 데이터 정리 (중복·혼합 방지)
  store.resetAllOperationalData();
  const internalPolicyDir = path.join(frameworksDir, 'internal-policy');
  if (fs.existsSync(internalPolicyDir)) {
    fs.rmSync(internalPolicyDir, { recursive: true, force: true });
  }

  const now = new Date();
  const nowIso = now.toISOString();
  const rules = store.getAllRules();

  // 2. 데모 기업 정형 현황 (인증 심사 직전 보완 단계 ~85~90% 준수율, 프레임워크별 기준 차이 시연)
  const initialDefaults = createInitialPostureSnapshot();
  const baseDemoFacts: Record<string, FactEntry> = { ...initialDefaults.facts };

  // 의도된 데모 미충족(FAIL) 확장 통제 (아키텍처·운영 시나리오와 자연스럽게 연결)
  const DEMO_EXTENDED_FAIL_KEYS = new Set<string>([
    'tech.security_patch_management_enforced',
    'sec.third_party_compliance_monitored',
    'sec.segregation_of_duties_enforced',
    'dev.security_testing_and_code_review',
    'ops.asset_disposal_sanitization_enforced',
    'dr.annual_dr_drill_completed',
    'privacy.legal_retention_db_separated',
  ]);
  // 의도된 데모 만료임박(WARN) 확장 통제
  const DEMO_EXTENDED_WARN_DAYS: Record<string, number> = {
    'sec.policy_annual_review_completed': 351, // D-14
    'ir.annual_incident_drill_completed': 343, // D-22
  };

  for (const field of EXTENDED_FACT_SCHEMA) {
    const isFail = DEMO_EXTENDED_FAIL_KEYS.has(field.key);
    baseDemoFacts[field.key] = {
      value: !isFail,
      source: 'WEB_FORM',
      collectedAt: nowIso,
    };
  }
  const demoFacts: Record<string, FactEntry> = {
    ...baseDemoFacts,
    'company.industry': { value: 'FINTECH', source: 'WEB_FORM', collectedAt: nowIso },
    'company.ict_annual_revenue_krw_billion': { value: 420, source: 'WEB_FORM', collectedAt: nowIso },
    'company.daily_active_users': { value: 210000, source: 'WEB_FORM', collectedAt: nowIso },
    'company.personal_info_records_count': { value: 380000, source: 'WEB_FORM', collectedAt: nowIso },
    'company.uses_cloud': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'company.outsources_personal_data': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'company.transfers_data_overseas': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'tech.admin_mfa_enabled': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.password_min_length': { value: 10, source: 'AGENT_GRPC', collectedAt: nowIso }, // ISMS-P PASS, PCI-DSS(12) FAIL
    'tech.password_complexity_types': { value: 3, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.access_log_retention_days': { value: 730, source: 'AGENT_GRPC', collectedAt: nowIso }, // ISMS-P PASS, EFSR(1825) FAIL
    'tech.access_log_monthly_audit_enabled': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.tls_min_version': { value: 'TLS_1_2', source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.cloud_public_storage_blocked': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.cloud_volumes_encrypted': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.kms_key_rotation_enabled': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.ssh_root_login_disabled': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.admin_ports_restricted': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.host_firewall_enabled': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.time_sync_enabled': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.antimalware_auto_update': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.vulnerability_scan_interval_days': { value: 180, source: 'AGENT_GRPC', collectedAt: nowIso }, // ISMS-P PASS, PCI-DSS(90) FAIL
    'tech.backup_recovery_tested_within_days': { value: 90, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.iam_access_key_max_age_days': { value: 112, source: 'AGENT_GRPC', collectedAt: nowIso }, // FAIL (>90일)
    'tech.unused_credential_max_days': { value: 45, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.terminated_account_revoked_within_hours': { value: 18, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.threat_detection_enabled': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.endpoint_encryption_and_mdm_enforced': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.remote_access_vpn_mfa_enforced': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'tech.security_patch_management_enforced': { value: false, source: 'AGENT_GRPC', collectedAt: nowIso }, // FAIL
    'dev.source_code_access_and_secrets_protected': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'admin.ciso_cpo_designated': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'admin.internal_management_plan_established': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'admin.asset_inventory_maintained': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'admin.risk_assessment_completed': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'admin.security_training_completion_rate': { value: 97, source: 'WEB_FORM', collectedAt: nowIso },
    'admin.internal_audit_completed': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'admin.incident_response_plan_and_drill': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'privacy.policy_published_and_updated': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'privacy.auto_destruction_enabled': { value: true, source: 'AGENT_GRPC', collectedAt: nowIso },
    'privacy.vendor_management_controls': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'privacy.vendor_audit_completed': { value: true, source: 'WEB_FORM', collectedAt: nowIso },
    'privacy.cross_border_disclosure_completed': { value: false, source: 'WEB_FORM', collectedAt: nowIso }, // FAIL
  };

  // 3. 시계열 다중 증적 (AES-256-GCM 암호화 실물 파일 포함, CISO 지정서는 D-20 만료임박 WARN 유도)
  const encKey = resolveEvidenceKey(store.dataDir);
  const year = now.getUTCFullYear();
  const addDemoEvidence = (
    factKey: string,
    fileName: string,
    approvedDate: string,
    periodLabel: string,
    owner: string,
    cycleDays = 365,
  ): EvidenceRecord => {
    const plain = Buffer.from(
      `[AuditPulse Demo Evidence]\nfactKey: ${factKey}\nperiod: ${periodLabel}\napprovedDate: ${approvedDate}\nowner: ${owner}\n`,
      'utf-8',
    );
    const sha256 = crypto.createHash('sha256').update(plain).digest('hex');
    const safeKey = factKey.replace(/[^a-z0-9]/gi, '_');
    const storedPath = path.join(store.evidenceDir, `demo-${periodLabel}-${safeKey}.enc`);
    fs.writeFileSync(storedPath, encryptBuffer(plain, encKey), { mode: 0o600 });

    const rec: EvidenceRecord = {
      id: `ev-demo-${safeKey}-${periodLabel}`,
      factKey,
      fileName,
      documentType: 'COMPLIANCE_EVIDENCE',
      approvedDate,
      renewalCycleDays: cycleDays,
      owner,
      sha256,
      uploadedAt: nowIso,
      storedPath,
      encrypted: true,
      mimeType: 'text/plain',
      fileSize: plain.length,
      periodLabel,
      reviewStatus: 'APPROVED',
      reviewedBy: '보안관리자',
      reviewedAt: nowIso,
      reviewNote: '데모 증적 검증 완료',
    };
    store.upsertEvidenceItem(rec);
    return rec;
  };

  // 시계열 누적 예시 (동일 팩트에 구버전 + 개정본 2건 보관)
  addDemoEvidence(
    'admin.internal_management_plan_established',
    `내부관리계획서_${year}-H1.txt`,
    isoDateOffset(-260),
    `${year}-H1`,
    '보안기획팀',
  );
  const evPlanLatest = addDemoEvidence(
    'admin.internal_management_plan_established',
    `내부관리계획서_${year}-H2_개정본.txt`,
    isoDateOffset(-55),
    `${year}-H2`,
    '보안기획팀',
  );
  const evCiso = addDemoEvidence(
    'admin.ciso_cpo_designated',
    `CISO_CPO_지정서_${year}.txt`,
    isoDateOffset(-345), // 365 - 345 = D-20 만료임박 WARN
    `${year}-Q1`,
    '경영지원팀',
  );
  const evRisk = addDemoEvidence(
    'admin.risk_assessment_completed',
    `위험평가_결과보고서_${year}H2.txt`,
    isoDateOffset(-95),
    `${year}-H2`,
    '보안기획팀',
  );
  const evTrain = addDemoEvidence(
    'admin.security_training_completion_rate',
    `전임직원_보안교육_수료현황_${year}.txt`,
    isoDateOffset(-115),
    `${year}-Q3`,
    '인사팀',
  );
  const evAudit = addDemoEvidence(
    'admin.internal_audit_completed',
    `내부감사_결과보고서_${year}.txt`,
    isoDateOffset(-45),
    `${year}-Q4`,
    '감사팀',
  );
  const evIr = addDemoEvidence(
    'admin.incident_response_plan_and_drill',
    `침해사고_모의훈련_보고서_${year}.txt`,
    isoDateOffset(-150),
    `${year}-H2`,
    '인프라보안팀',
  );
  const evAssetInv = addDemoEvidence(
    'admin.asset_inventory_maintained',
    `정보자산목록_및_개인정보흐름표_${year}.txt`,
    isoDateOffset(-75),
    `${year}-H2`,
    '인프라운영팀',
  );
  const evPrivacyPolicy = addDemoEvidence(
    'privacy.policy_published_and_updated',
    `개인정보처리방침_게시증적_${year}.txt`,
    isoDateOffset(-65),
    `${year}-H2`,
    '법무/개인정보팀',
  );
  const evVendorAudit = addDemoEvidence(
    'privacy.vendor_audit_completed',
    `수탁사_정기점검_및_교육결과서_${year}.txt`,
    isoDateOffset(-110),
    `${year}-Q3`,
    '개인정보보호팀',
  );

  const demoEvidences: Record<string, EvidenceRecord> = {
    'admin.internal_management_plan_established': evPlanLatest,
    'admin.ciso_cpo_designated': evCiso,
    'admin.asset_inventory_maintained': evAssetInv,
    'admin.risk_assessment_completed': evRisk,
    'admin.security_training_completion_rate': evTrain,
    'admin.internal_audit_completed': evAudit,
    'admin.incident_response_plan_and_drill': evIr,
    'privacy.policy_published_and_updated': evPrivacyPolicy,
    'privacy.vendor_audit_completed': evVendorAudit,
  };

  // 확장 ISMS-P 통제 항목별 암호화 데모 증적 자동 시드 (미충족 항목은 제외, 일부는 만료 임박 WARN 유도)
  const ownerForExtended = (key: string): string => {
    if (key.startsWith('privacy.')) return '개인정보보호팀';
    if (key.startsWith('dev.')) return '개발보안팀';
    if (key.startsWith('mgmt.') || key.startsWith('sec.')) return '보안기획팀';
    return '인프라보안팀';
  };
  EXTENDED_FACT_SCHEMA.forEach((field, idx) => {
    if (DEMO_EXTENDED_FAIL_KEYS.has(field.key)) return;
    if (demoEvidences[field.key]) return;
    const cycleDays = field.defaultRenewalDays ?? 365;
    const warnDaysAgo = DEMO_EXTENDED_WARN_DAYS[field.key];
    const daysAgo = warnDaysAgo ?? 35 + ((idx * 17) % Math.max(60, Math.min(200, cycleDays - 45)));
    const codeMatch = /^\[([0-9.]+)\]/.exec(field.label);
    const codePrefix = codeMatch ? codeMatch[1] : field.key;
    demoEvidences[field.key] = addDemoEvidence(
      field.key,
      `ISMSP_${codePrefix}_이행증적_${year}.txt`,
      isoDateOffset(-daysAgo),
      `${year}-H2`,
      ownerForExtended(field.key),
      cycleDays,
    );
  });

  // 1회차 초기 스냅샷(추이 스파크라인 생성용 — 과거 시점 소폭 낮은 준수율)
  const earlierIso = new Date(now.getTime() - 3600 * 1000).toISOString();
  const earlierPosture: PostureSnapshot = {
    id: `posture-demo-prev-${now.getTime()}`,
    companyName: DEMO_COMPANY_NAME,
    createdAt: earlierIso,
    updatedAt: earlierIso,
    facts: {
      ...demoFacts,
      'tech.kms_key_rotation_enabled': { value: false, source: 'AGENT_GRPC', collectedAt: earlierIso },
      'tech.host_firewall_enabled': { value: false, source: 'AGENT_GRPC', collectedAt: earlierIso },
      'mgmt.budget_and_resources_allocated': { value: false, source: 'WEB_FORM', collectedAt: earlierIso },
      'ops.change_management_enforced': { value: false, source: 'WEB_FORM', collectedAt: earlierIso },
    },
    evidences: demoEvidences,
  };
  store.savePostureSnapshot(earlierPosture);
  monitor.executeEvaluation('INITIAL', actor);

  // 최신 데모 스냅샷 저장
  const currentPosture: PostureSnapshot = {
    id: `posture-demo-${now.getTime() + 1000}`,
    companyName: DEMO_COMPANY_NAME,
    createdAt: earlierIso,
    updatedAt: new Date(now.getTime() + 1000).toISOString(),
    facts: demoFacts,
    evidences: earlierPosture.evidences,
  };
  store.savePostureSnapshot(currentPosture);

  // 4. 데이터 인벤토리 샘플 시스템 4종
  const demoInventory = [
    {
      name: 'AWS Production Account (ap-northeast-2)',
      type: 'AWS_ACCOUNT' as const,
      environment: 'PROD' as const,
      owner: '클라우드팀',
      hasPersonalData: true,
      note: '주요 결제·회원 서비스 운영 계정',
    },
    {
      name: 'Core Billing PostgreSQL RDS',
      type: 'DATABASE' as const,
      environment: 'PROD' as const,
      owner: '결제플랫폼팀',
      hasPersonalData: true,
      note: '주문·결제 이력 및 마스킹 토큰 저장',
    },
    {
      name: 'Okta Enterprise IdP',
      type: 'IDP' as const,
      environment: 'PROD' as const,
      owner: 'IT운영팀',
      hasPersonalData: true,
      note: '전 임직원 SSO 및 MFA 인증',
    },
    {
      name: 'API Gateway Bastion Linux',
      type: 'LINUX_HOST' as const,
      environment: 'PROD' as const,
      owner: '인프라보안팀',
      hasPersonalData: false,
      note: '운영망 접근 제어 호스트',
    },
  ];
  for (const sys of demoInventory) {
    store.saveInventorySystem(sys);
  }

  // 5. 분산 gRPC 에이전트 3대 및 최신 관측 팩트/리포트 시드
  const demoAgents: Array<{
    node: AgentNodeRecord;
    observations: Array<{ factKey: string; collectorName: string; targetResource: string; value: boolean | string | number }>;
  }> = [
    {
      node: {
        agentId: 'agent-demo-cloud-01',
        hostIdentifier: 'aws-ap-northeast-2-prod',
        displayName: 'AWS Cloud Collector (Prod)',
        agentType: 'AGENT_TYPE_CLOUD_AWS',
        networkZone: 'CLOUD_PROD',
        agentVersion: '0.2.0',
        osName: 'linux',
        osVersion: '6.6.0-cloud',
        capabilities: ['aws-s3', 'aws-ebs', 'aws-kms', 'aws-iam', 'aws-guardduty'],
        labels: { env: 'prod', region: 'ap-northeast-2', demo: 'true' },
        sessionToken: 'demo-session-cloud-01',
        healthState: 'AGENT_HEALTH_STATE_HEALTHY',
        registeredAt: earlierIso,
        lastHeartbeatAt: nowIso,
        lastReportAt: nowIso,
        uptimeSeconds: 18420,
        collectors: [
          { collectorName: 'aws-iam', state: 'COLLECTOR_STATE_OK', lastCollectedAt: nowIso, errorCode: '' },
          { collectorName: 'aws-storage', state: 'COLLECTOR_STATE_OK', lastCollectedAt: nowIso, errorCode: '' },
        ],
      },
      observations: [
        { factKey: 'tech.cloud_public_storage_blocked', collectorName: 'aws-storage', targetResource: 's3://acme-prod-*', value: true },
        { factKey: 'tech.cloud_volumes_encrypted', collectorName: 'aws-storage', targetResource: 'ebs:ap-northeast-2', value: true },
        { factKey: 'tech.kms_key_rotation_enabled', collectorName: 'aws-iam', targetResource: 'kms:alias/acme-prod', value: true },
        { factKey: 'tech.iam_access_key_max_age_days', collectorName: 'aws-iam', targetResource: 'iam:deploy-bot', value: 112 },
        { factKey: 'tech.threat_detection_enabled', collectorName: 'aws-iam', targetResource: 'guardduty:ap-northeast-2', value: true },
      ],
    },
    {
      node: {
        agentId: 'agent-demo-linux-01',
        hostIdentifier: 'bastion-prod-01.acme.internal',
        displayName: 'Linux Bastion Collector',
        agentType: 'AGENT_TYPE_LINUX_HOST',
        networkZone: 'PRIVATE_VPC',
        agentVersion: '0.2.0',
        osName: 'linux',
        osVersion: 'Ubuntu 24.04 LTS',
        capabilities: ['sshd', 'ufw', 'chrony', 'apt-patch', 'tls'],
        labels: { env: 'prod', role: 'bastion', demo: 'true' },
        sessionToken: 'demo-session-linux-01',
        healthState: 'AGENT_HEALTH_STATE_HEALTHY',
        registeredAt: earlierIso,
        lastHeartbeatAt: nowIso,
        lastReportAt: nowIso,
        uptimeSeconds: 42100,
        collectors: [
          { collectorName: 'linux-cis', state: 'COLLECTOR_STATE_OK', lastCollectedAt: nowIso, errorCode: '' },
          { collectorName: 'linux-patch', state: 'COLLECTOR_STATE_OK', lastCollectedAt: nowIso, errorCode: '' },
        ],
      },
      observations: [
        { factKey: 'tech.ssh_root_login_disabled', collectorName: 'linux-cis', targetResource: '/etc/ssh/sshd_config', value: true },
        { factKey: 'tech.host_firewall_enabled', collectorName: 'linux-cis', targetResource: 'ufw', value: true },
        { factKey: 'tech.time_sync_enabled', collectorName: 'linux-cis', targetResource: 'chronyd', value: true },
        { factKey: 'tech.tls_min_version', collectorName: 'linux-cis', targetResource: 'nginx-ingress', value: 'TLS_1_2' },
        { factKey: 'tech.security_patch_management_enforced', collectorName: 'linux-patch', targetResource: 'unattended-upgrades', value: false },
      ],
    },
    {
      node: {
        agentId: 'agent-demo-idp-01',
        hostIdentifier: 'okta-enterprise.acme.internal',
        displayName: 'Okta IdP & Audit Collector',
        agentType: 'AGENT_TYPE_IDP',
        networkZone: 'CORP_SAAS',
        agentVersion: '0.2.0',
        osName: 'linux',
        osVersion: 'Container 2026',
        capabilities: ['okta-mfa', 'okta-password-policy', 'okta-lifecycle'],
        labels: { env: 'prod', provider: 'okta', demo: 'true' },
        sessionToken: 'demo-session-idp-01',
        healthState: 'AGENT_HEALTH_STATE_HEALTHY',
        registeredAt: earlierIso,
        lastHeartbeatAt: nowIso,
        lastReportAt: nowIso,
        uptimeSeconds: 9630,
        collectors: [
          { collectorName: 'idp-policy', state: 'COLLECTOR_STATE_OK', lastCollectedAt: nowIso, errorCode: '' },
        ],
      },
      observations: [
        { factKey: 'tech.admin_mfa_enabled', collectorName: 'idp-policy', targetResource: 'okta:admin-group', value: true },
        { factKey: 'tech.password_min_length', collectorName: 'idp-policy', targetResource: 'okta:default-policy', value: 10 },
        { factKey: 'tech.password_complexity_types', collectorName: 'idp-policy', targetResource: 'okta:default-policy', value: 3 },
        { factKey: 'tech.access_log_retention_days', collectorName: 'idp-policy', targetResource: 'siem:access-logs', value: 730 },
        { factKey: 'tech.terminated_account_revoked_within_hours', collectorName: 'idp-policy', targetResource: 'okta:hr-sync', value: 18 },
      ],
    },
  ];

  for (const item of demoAgents) {
    store.upsertAgent(item.node);
    for (const obs of item.observations) {
      const sha = crypto
        .createHash('sha256')
        .update(`${item.node.agentId}:${obs.factKey}:${String(obs.value)}`)
        .digest('hex');
      const record: AgentFactObservationRecord = {
        agentId: item.node.agentId,
        displayName: item.node.displayName,
        hostIdentifier: item.node.hostIdentifier,
        networkZone: item.node.networkZone,
        factKey: obs.factKey,
        collectorName: obs.collectorName,
        targetResource: obs.targetResource,
        collectedAt: nowIso,
        evidenceSha256: sha,
        value: obs.value,
      };
      store.upsertAgentFactObservation(record);
    }
    const report: AgentReportSummary = {
      reportId: `rpt-demo-${item.node.agentId}`,
      agentId: item.node.agentId,
      displayName: item.node.displayName,
      reportedAt: nowIso,
      acceptedCount: item.observations.length,
      rejectedCount: 0,
      evaluationRunId: null,
    };
    store.saveAgentReport(report);
  }

  // 6. 다중 사규 샘플 3종 임포트 + 통합 팩(internal-policy) 등록
  for (const sample of SAMPLE_POLICY_SUITE) {
    const doc = await buildPolicyDocumentFromInput({
      ...sample,
      actor: '보안관리자',
      rules,
      useLlm: false,
    });
    store.upsertPolicyDocument(doc);
  }
  const allDocs = store.listPolicyDocuments();
  publishPortfolioFrameworkPack(allDocs, frameworksDir);

  // 7. 도메인팀 아키텍처 취합 샘플 3건 (승인 1, 검토대기 1, 기한초과 미제출 1)
  const r1 = createArchitectureRequestRecord(
    {
      title: '결제 · 정산 플랫폼 아키텍처 및 개인정보 흐름 확인',
      domainTeam: '결제플랫폼팀',
      owner: '김결제 (팀장)',
      dueDate: isoDateOffset(12),
      targetFrameworks: ['isms-p', 'iso27001', 'pci-dss'],
      targetSystemIds: [],
      requestNote: 'PG 연동, PAN 토큰화 및 저장 암호화 현황 제출 요청',
    },
    '보안관리자',
  );
  const sub1 = validateArchitectureSubmission(
    {
      serviceName: '결제 · 정산 플랫폼',
      inCertificationScope: true,
      networkZone: 'HYBRID',
      ciaRating: { confidentiality: 3, integrity: 3, availability: 3 },
      components: [
        { name: 'Checkout Web', role: 'WEB', techStack: 'React / CloudFront', storesPersonalData: false, encryptedAtRest: true },
        { name: 'Billing API', role: 'API', techStack: 'Node.js / EKS', storesPersonalData: false, encryptedAtRest: true },
        { name: 'Billing RDS', role: 'DB', techStack: 'PostgreSQL 16 (RDS)', storesPersonalData: true, encryptedAtRest: true },
      ],
      dataFlows: [
        {
          source: 'Checkout Web',
          target: 'Billing API',
          protocol: 'HTTPS/TLS 1.3',
          dataTypes: ['성명', '휴대전화', '결제토큰'],
          containsPersonalData: true,
          legalBasis: 'CONTRACT',
          crossBorder: false,
          retentionPeriod: '전자상거래법 5년',
        },
        {
          source: 'Billing API',
          target: 'Billing RDS',
          protocol: 'PostgreSQL TLS',
          dataTypes: ['주문내역', '결제토큰'],
          containsPersonalData: true,
          legalBasis: 'LEGAL_OBLIGATION',
          crossBorder: false,
          retentionPeriod: '5년',
        },
        {
          source: 'Billing API',
          target: 'OO페이먼츠 (PG)',
          protocol: 'HTTPS/TLS 1.3',
          dataTypes: ['결제승인정보'],
          containsPersonalData: true,
          legalBasis: 'ENTRUSTMENT',
          crossBorder: false,
          retentionPeriod: '계약 종료 시 파기',
        },
      ],
      externalVendors: [
        {
          vendorName: 'OO페이먼츠 (PG)',
          purpose: '카드 결제 승인·정산 대행',
          dataShared: '성명, 연락처, 결제토큰',
          contractReviewed: true,
          crossBorderCountry: '',
        },
      ],
      diagramNotes: '카드번호 원문은 저장하지 않고 PG 토큰만 보관합니다.',
    },
    '김결제',
  );
  if (sub1.ok) {
    store.upsertArchitectureRequest({
      ...r1,
      status: 'APPROVED',
      submission: sub1.value,
      reviewedBy: '보안관리자',
      reviewedAt: nowIso,
      reviewNote: '검토 및 승인 완료',
    });
  }

  const r2 = createArchitectureRequestRecord(
    {
      title: '글로벌 CRM · 알림 발송 데이터 흐름 확인',
      domainTeam: '그로스마케팅팀',
      owner: '박그로스',
      dueDate: isoDateOffset(6),
      targetFrameworks: ['isms-p', 'soc2'],
      targetSystemIds: [],
      requestNote: '외부 SaaS(CRM/이메일) 국외 이전 여부 및 위탁 계약 검토 현황 제출',
    },
    '보안관리자',
  );
  const sub2 = validateArchitectureSubmission(
    {
      serviceName: '고객 알림 · CRM 연동',
      inCertificationScope: true,
      networkZone: 'PRIVATE_VPC',
      ciaRating: { confidentiality: 3, integrity: 2, availability: 2 },
      components: [
        { name: 'Notification Worker', role: 'BATCH', techStack: 'Python / SQS', storesPersonalData: false, encryptedAtRest: true },
        { name: 'Campaign Cache', role: 'CACHE', techStack: 'Redis', storesPersonalData: true, encryptedAtRest: false },
      ],
      dataFlows: [
        {
          source: 'Notification Worker',
          target: 'GlobalMail SaaS',
          protocol: 'HTTPS/TLS 1.3',
          dataTypes: ['이메일', '마케팅수신동의'],
          containsPersonalData: true,
          legalBasis: 'ENTRUSTMENT',
          crossBorder: true,
          retentionPeriod: '동의 철회 시까지',
        },
      ],
      externalVendors: [
        {
          vendorName: 'GlobalMail Inc.',
          purpose: '이메일·푸시 알림 발송',
          dataShared: '이메일, 이름',
          contractReviewed: false,
          crossBorderCountry: '미국(US-East)',
        },
      ],
      diagramNotes: 'Redis 저장 암호화 및 수탁사 보안계약서 검토 진행 중입니다.',
    },
    '박그로스',
  );
  if (sub2.ok) {
    store.upsertArchitectureRequest({ ...r2, status: 'SUBMITTED', submission: sub2.value });
  }

  const r3 = createArchitectureRequestRecord(
    {
      title: '사내 HR · 임직원 계정 연동 아키텍처 확인',
      domainTeam: '피플운영팀',
      owner: '이피플',
      dueDate: isoDateOffset(-6), // 기한 초과
      targetFrameworks: ['isms-p', 'iso27001'],
      targetSystemIds: [],
      requestNote: '입·퇴사자 HRIS ↔ Okta 자동 프로비저닝 흐름 제출 요청',
    },
    '보안관리자',
  );
  store.upsertArchitectureRequest(r3);

  // 8. 최종 평가 실행 + 과거 7일 일별 스냅샷 시드 + 감사 로그 기록
  const latestRun = monitor.executeEvaluation('POSTURE_UPDATE', actor);
  const todaySnap = store.listDailyMetricSnapshots(1)[0];
  const baseFwRates = todaySnap?.frameworkRates ?? {};
  const fwShiftFactor: Record<string, number> = {
    'isms-p': 1.0,
    csap: 1.2,
    efsr: 0.9,
    'internal-policy': 0.8,
    iso27001: 1.1,
    'pci-dss': 0.7,
    soc2: 1.3,
  };
  const invCount = store.listInventory().length;
  const openCount = store.listActionItems().filter((a) => a.status === 'OPEN' || a.status === 'IN_PROGRESS').length;
  const totalFail = latestRun.summary.failCount + latestRun.summary.partialCount;
  const offsets: Array<{ d: number; rateDiff: number; passDiff: number; failDiff: number; warnDiff: number; assetDiff: number; actionDiff: number }> = [
    { d: -7, rateDiff: -4.2, passDiff: -4, failDiff: 2, warnDiff: 1, assetDiff: -1, actionDiff: 3 },
    { d: -6, rateDiff: -3.6, passDiff: -3, failDiff: 2, warnDiff: 1, assetDiff: -1, actionDiff: 3 },
    { d: -5, rateDiff: -2.8, passDiff: -3, failDiff: 1, warnDiff: 1, assetDiff: -1, actionDiff: 2 },
    { d: -4, rateDiff: -2.1, passDiff: -2, failDiff: 1, warnDiff: 1, assetDiff: 0, actionDiff: 2 },
    { d: -3, rateDiff: -1.4, passDiff: -1, failDiff: 1, warnDiff: 0, assetDiff: 0, actionDiff: 1 },
    { d: -2, rateDiff: -0.9, passDiff: -1, failDiff: 0, warnDiff: 0, assetDiff: 0, actionDiff: 1 },
    { d: -1, rateDiff: -0.3, passDiff: 0, failDiff: 0, warnDiff: 0, assetDiff: 0, actionDiff: 0 },
  ];
  for (const o of offsets) {
    const dt = isoDateOffset(o.d);
    const frameworkRates: Record<string, number> = {};
    for (const [fwId, curRate] of Object.entries(baseFwRates)) {
      const factor = fwShiftFactor[fwId] ?? 1.0;
      frameworkRates[fwId] = Math.max(0, Math.min(100, Math.round((curRate + o.rateDiff * factor) * 10) / 10));
    }
    store.upsertDailyMetricSnapshot({
      snapshotDate: dt,
      capturedAt: `${dt}T09:00:00.000Z`,
      complianceRate: Math.max(0, Math.min(100, Math.round((latestRun.summary.complianceRate + o.rateDiff) * 10) / 10)),
      passCount: Math.max(0, latestRun.summary.passCount + o.passDiff),
      failCount: Math.max(0, totalFail + o.failDiff),
      warnCount: Math.max(0, latestRun.summary.warnCount + o.warnDiff),
      unknownCount: latestRun.summary.unknownCount ?? 0,
      naCount: latestRun.summary.naCount,
      totalRules: latestRun.summary.totalRules,
      assetCount: Math.max(0, invCount + o.assetDiff),
      unidentifiedAssetCount: 0,
      openActionCount: Math.max(0, openCount + o.actionDiff),
      evaluationId: `eval-demo-${dt}`,
      frameworkRates,
    });
  }
  store.addAuditLog(
    actor,
    'DEMO_DATA_SEEDED',
    DEMO_COMPANY_NAME,
    `준수율=${latestRun.summary.complianceRate}%, 증적=${store.listEvidenceItems().length}건, 에이전트=${store.listAgents().length}대, 사규=${allDocs.length}종, 아키텍처=${store.listArchitectureRequests().length}건`,
  );

  return {
    seeded: true,
    summary: {
      companyName: latestRun.companyName,
      complianceRate: latestRun.summary.complianceRate,
      passCount: latestRun.summary.passCount,
      warnCount: latestRun.summary.warnCount,
      failCount: latestRun.summary.failCount,
      unknownCount: latestRun.summary.unknownCount,
      evidencesCount: store.listEvidenceItems().length,
      inventoryCount: store.listInventory().length,
      agentsCount: store.listAgents().length,
      policiesCount: allDocs.length,
      architectureRequestsCount: store.listArchitectureRequests().length,
    },
    posture: currentPosture,
    evaluation: latestRun,
  };
}
