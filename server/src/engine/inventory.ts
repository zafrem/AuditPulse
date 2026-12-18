import type { AgentNodeRecord, EvaluationRun } from '../types.js';

/** 데이터 인벤토리: 회사가 운영하는 시스템 목록. 어떤 수집기를 연동하면 감사가 쉬워지는지 추천하는 데 쓴다. */
export const SYSTEM_TYPES = [
  'AWS_ACCOUNT',
  'LINUX_HOST',
  'MACOS_HOST',
  'WINDOWS_HOST',
  'DATABASE',
  'IDP',
  'GCP_PROJECT',
  'AZURE_SUBSCRIPTION',
  'WEB_APP',
  'SERVICE',
  'NETWORK_DEVICE',
  'STORAGE',
  'SAAS',
  'OTHER',
] as const;
export type SystemType = (typeof SYSTEM_TYPES)[number];

export const ENVIRONMENTS = ['PROD', 'STAGING', 'DEV'] as const;
export type Environment = (typeof ENVIRONMENTS)[number];

export const MANAGEMENT_STATUSES = [
  'UNIDENTIFIED',
  'MANAGED',
  'DECOMMISSIONING',
  'DECOMMISSIONED',
  'EXCLUDED',
] as const;
export type ManagementStatus = (typeof MANAGEMENT_STATUSES)[number];

export interface InventorySystem {
  id: string;
  name: string;
  type: SystemType;
  environment: Environment;
  owner: string;
  hasPersonalData: boolean;
  note: string;
  parentId: string | null;
  canonicalKey: string;
  managementStatus: ManagementStatus;
  createdAt: string;
  updatedAt: string;
}

export type InventorySystemInput = Omit<
  InventorySystem,
  'id' | 'createdAt' | 'updatedAt' | 'parentId' | 'canonicalKey' | 'managementStatus'
> & {
  parentId?: string | null;
  canonicalKey?: string;
  managementStatus?: ManagementStatus;
};

export interface CollectorBundle {
  /** 연동 수단 이름 */
  label: string;
  agentType: string;
  /** 실행 명령(저장소 루트 기준) */
  command: string;
  /** 이 수집기가 채우는 팩트 키 (agents/src/collectors 기준) */
  facts: string[];
  /** 사전 준비 사항 */
  prerequisite: string;
}

const HOST_FACTS = [
  'tech.antimalware_auto_update',
  'tech.backup_recovery_tested_within_days',
  'tech.host_firewall_enabled',
  'tech.password_complexity_types',
  'tech.password_min_length',
  'tech.ssh_root_login_disabled',
  'tech.time_sync_enabled',
  'tech.tls_min_version',
  'tech.vulnerability_scan_interval_days',
];

/** 시스템 유형별 연동 가능한 수집기. 수집기가 없는 유형은 null(수동 증적). */
export const COLLECTOR_CATALOG: Record<SystemType, CollectorBundle | null> = {
  AWS_ACCOUNT: {
    label: 'AWS 클라우드 에이전트',
    agentType: 'AGENT_TYPE_CLOUD_AWS',
    command: 'npm --workspace=agents run start:cloud',
    facts: [
      'tech.access_log_retention_days',
      'tech.admin_mfa_enabled',
      'tech.admin_ports_restricted',
      'tech.cloud_public_storage_blocked',
      'tech.cloud_volumes_encrypted',
      'tech.iam_access_key_max_age_days',
      'tech.kms_key_rotation_enabled',
      'tech.password_complexity_types',
      'tech.password_min_length',
      'tech.threat_detection_enabled',
      'tech.tls_min_version',
      'tech.unused_credential_max_days',
    ],
    prerequisite: '읽기 전용 IAM 권한(조회 전용)과 AWS 자격 증명 환경변수',
  },
  LINUX_HOST: {
    label: '호스트 에이전트(Linux)',
    agentType: 'AGENT_TYPE_HOST_LINUX',
    command: 'npm --workspace=agents run start:host',
    facts: HOST_FACTS,
    prerequisite: '대상 서버에서 에이전트 실행(읽기 전용 점검)',
  },
  MACOS_HOST: {
    label: '호스트 에이전트(macOS)',
    agentType: 'AGENT_TYPE_HOST_MACOS',
    command: 'npm --workspace=agents run start:host',
    facts: HOST_FACTS,
    prerequisite: '대상 장비에서 에이전트 실행(읽기 전용 점검)',
  },
  WINDOWS_HOST: null,
  DATABASE: {
    label: 'DB 실수집 · 팩트 파일 에이전트 (PostgreSQL / DB·IdP)',
    agentType: 'AGENT_TYPE_DB_INSPECTOR',
    command: 'npm --workspace=agents run start:db-idp',
    facts: [
      'tech.access_log_retention_days',
      'tech.access_log_monthly_audit_enabled',
      'tech.encrypted_fields',
      'tech.tls_min_version',
      'privacy.auto_destruction_enabled',
    ],
    prerequisite: 'PostgreSQL 읽기 전용 DSN(AGENT_PG_DSN) 또는 운영자 점검 JSON 팩트 파일(AGENT_DB_*_FACTS_PATH)',
  },
  IDP: {
    label: 'IdP 실수집 · 권한 점검 에이전트 (Okta / Entra ID / 팩트 파일)',
    agentType: 'AGENT_TYPE_DB_INSPECTOR',
    command: 'npm --workspace=agents run start:db-idp',
    facts: [
      'tech.access_rights_review_interval_days',
      'tech.admin_mfa_enabled',
      'tech.password_complexity_types',
      'tech.password_min_length',
      'tech.terminated_account_revoked_within_hours',
      'tech.unused_credential_max_days',
    ],
    prerequisite: 'Okta/Entra ID 읽기 전용 API 토큰 또는 권한 점검 JSON 팩트 파일(AGENT_IDP_REVIEW_FACTS_PATH)',
  },
  GCP_PROJECT: null,
  AZURE_SUBSCRIPTION: null,
  WEB_APP: null,
  SERVICE: null,
  NETWORK_DEVICE: null,
  STORAGE: null,
  SAAS: null,
  OTHER: null,
};

export interface SystemRecommendation {
  systemId: string;
  name: string;
  type: SystemType;
  priority: 'HIGH' | 'MEDIUM' | 'LOW';
  /** CONNECTED: 해당 유형 에이전트가 모두 등록됨 / PARTIAL: 일부만 / NOT_CONNECTED / NO_COLLECTOR */
  status: 'CONNECTED' | 'PARTIAL' | 'NOT_CONNECTED' | 'NO_COLLECTOR';
  collector: CollectorBundle | null;
  /** 연동하면 채워지는 팩트 중 현재 평가에서 누락·오래된 것 */
  factsGained: string[];
  /** 위 팩트 때문에 UNKNOWN인 규칙 */
  unknownRulesResolved: Array<{ ruleId: string; title: string }>;
  reasons: string[];
  nextAction: string;
}

export interface InventoryRecommendationReport {
  generatedAt: string;
  evaluationId: string | null;
  summary: { systems: number; connected: number; needsAction: number; manualEvidenceSystems: number };
  recommendations: SystemRecommendation[];
  /** 인벤토리에 없지만 누락 팩트를 채울 수 있는 시스템 유형 */
  missingSystemTypes: Array<{ type: SystemType; reason: string; unknownRules: number }>;
  /** 어떤 인벤토리 시스템 연동으로도 채울 수 없어 수동 입력·증적이 필요한 팩트 */
  manualFacts: string[];
  notice: string;
}

const NOTICE =
  '추천은 인벤토리와 최신 평가의 누락·오래된 팩트로 계산한 안내이며, 판정은 항상 결정론적 규칙 엔진이 합니다. 에이전트는 유형 기준으로 대응시키므로 같은 유형의 시스템이 여러 개면 에이전트 수와 비교해 일부 미연결로 표시합니다.';

function gapFacts(run: EvaluationRun | null): Map<string, Set<string>> {
  // factKey → 그 팩트가 누락·오래되어 UNKNOWN인 규칙 ID 집합
  const out = new Map<string, Set<string>>();
  if (!run) return out;
  for (const r of run.results) {
    if (r.status !== 'UNKNOWN') continue;
    for (const q of r.dataQuality ?? []) {
      if (q.issue !== 'MISSING' && q.issue !== 'STALE') continue;
      if (!out.has(q.factKey)) out.set(q.factKey, new Set());
      out.get(q.factKey)!.add(r.ruleId);
    }
  }
  return out;
}

export function recommendInventory(
  systems: InventorySystem[],
  agents: AgentNodeRecord[],
  run: EvaluationRun | null,
  now = new Date(),
): InventoryRecommendationReport {
  const gaps = gapFacts(run);
  const titleOf = new Map((run?.results ?? []).map((r) => [r.ruleId, r.title]));
  const agentCount = new Map<string, number>();
  for (const a of agents) agentCount.set(a.agentType, (agentCount.get(a.agentType) ?? 0) + 1);
  // (DB·IdP는 에이전트 하나가 함께 처리하므로, 같은 에이전트 유형을 쓰는 인벤토리 유형 중 시스템 수가 가장 많은 쪽을 필요 에이전트 수로 본다)
  const typeCounts = new Map<string, Map<SystemType, number>>();
  for (const s of systems) {
    const b = COLLECTOR_CATALOG[s.type];
    if (!b) continue;
    const m = typeCounts.get(b.agentType) ?? new Map<SystemType, number>();
    m.set(s.type, (m.get(s.type) ?? 0) + 1);
    typeCounts.set(b.agentType, m);
  }
  const systemsPerAgentType = new Map<string, number>(
    Array.from(typeCounts, ([agentType, m]) => [agentType, Math.max(...m.values())] as [string, number]),
  );

  const recommendations: SystemRecommendation[] = systems.map((s) => {
    const bundle = COLLECTOR_CATALOG[s.type];
    const reasons: string[] = [];
    if (!bundle) {
      return {
        systemId: s.id,
        name: s.name,
        type: s.type,
        priority: s.hasPersonalData && s.environment === 'PROD' ? 'MEDIUM' : 'LOW',
        status: 'NO_COLLECTOR',
        collector: null,
        factsGained: [],
        unknownRulesResolved: [],
        reasons: ['이 유형은 현재 제공되는 수집기가 없습니다.'],
        nextAction: '담당자가 설정 화면(스크린샷·설정 내보내기)을 증적으로 남기고 정형 현황 입력에서 수동 입력합니다.',
      };
    }
    const registered = agentCount.get(bundle.agentType) ?? 0;
    const expected = systemsPerAgentType.get(bundle.agentType) ?? 1;
    const status: SystemRecommendation['status'] = registered === 0 ? 'NOT_CONNECTED' : registered < expected ? 'PARTIAL' : 'CONNECTED';
    const factsGained = bundle.facts.filter((f) => gaps.has(f));
    const rules = new Set<string>();
    for (const f of factsGained) for (const id of gaps.get(f) ?? []) rules.add(id);
    if (status === 'NOT_CONNECTED') reasons.push('연동된 에이전트가 없습니다.');
    if (status === 'PARTIAL') reasons.push(`이 유형 시스템 ${expected}개 중 에이전트 ${registered}개만 등록되었습니다.`);
    if (rules.size > 0) {
      reasons.push(
        status === 'CONNECTED'
          ? `에이전트는 등록되어 있지만 아래 팩트가 아직 수집되지 않아 UNKNOWN인 규칙이 ${rules.size}건 있습니다.`
          : `연동하면 현재 UNKNOWN인 규칙 ${rules.size}건의 판정 근거가 채워집니다.`,
      );
    }
    if (s.hasPersonalData) reasons.push('개인정보를 처리하는 시스템입니다.');
    if (s.environment === 'PROD') reasons.push('운영 환경입니다.');
    let score = (status === 'CONNECTED' ? 0 : 2) + (s.hasPersonalData ? 2 : 0) + (s.environment === 'PROD' ? 1 : 0) + Math.min(rules.size, 3);
    if (status === 'CONNECTED') score = Math.min(score + (rules.size > 0 ? 2 : 0), rules.size > 0 ? 3 : 1);
    return {
      systemId: s.id,
      name: s.name,
      type: s.type,
      priority: score >= 5 ? 'HIGH' : score >= 3 ? 'MEDIUM' : 'LOW',
      status,
      collector: bundle,
      factsGained,
      unknownRulesResolved: Array.from(rules).sort().map((ruleId) => ({ ruleId, title: titleOf.get(ruleId) ?? ruleId })),
      reasons,
      nextAction:
        status === 'CONNECTED'
          ? rules.size > 0
            ? '에이전트 화면에서 수집기 상태(건너뜀 사유, 자격 증명·권한)를 확인하세요.'
            : '연동되어 있습니다. 수집 주기와 최근 보고 시각을 에이전트 화면에서 확인하세요.'
          : `${bundle.label}를 실행합니다(\`${bundle.command}\`). 준비: ${bundle.prerequisite}.`,
    };
  });

  // 인벤토리에 없는 유형 중, 누락 팩트를 채울 수 있는 것
  const present = new Set(systems.map((s) => s.type));
  const missingSystemTypes: InventoryRecommendationReport['missingSystemTypes'] = [];
  for (const type of SYSTEM_TYPES) {
    const b = COLLECTOR_CATALOG[type];
    if (!b || present.has(type)) continue;
    const rules = new Set<string>();
    for (const f of b.facts) for (const id of gaps.get(f) ?? []) rules.add(id);
    if (rules.size > 0) {
      missingSystemTypes.push({ type, unknownRules: rules.size, reason: `${b.label}로 채울 수 있는 팩트 때문에 UNKNOWN인 규칙이 ${rules.size}건 있습니다. 해당 시스템이 있다면 인벤토리에 등록하세요.` });
    }
  }
  missingSystemTypes.sort((a, b) => b.unknownRules - a.unknownRules);

  // 어떤 수집기로도 못 채우는 누락 팩트
  const collectable = new Set(Object.values(COLLECTOR_CATALOG).flatMap((b) => b?.facts ?? []));
  const manualFacts = Array.from(gaps.keys()).filter((f) => !collectable.has(f)).sort();

  const order = { HIGH: 0, MEDIUM: 1, LOW: 2 } as const;
  recommendations.sort((a, b) => order[a.priority] - order[b.priority] || a.name.localeCompare(b.name));

  return {
    generatedAt: now.toISOString(),
    evaluationId: run?.id ?? null,
    summary: {
      systems: systems.length,
      connected: recommendations.filter((r) => r.status === 'CONNECTED').length,
      needsAction: recommendations.filter((r) => r.status === 'NOT_CONNECTED' || r.status === 'PARTIAL').length,
      manualEvidenceSystems: recommendations.filter((r) => r.status === 'NO_COLLECTOR').length,
    },
    recommendations,
    missingSystemTypes,
    manualFacts,
    notice: NOTICE,
  };
}

/** 입력 검증. 잘못되면 오류 메시지를 반환한다. */
export function validateInventoryInput(body: unknown): { ok: true; value: Omit<InventorySystem, 'id' | 'createdAt' | 'updatedAt'> } | { ok: false; message: string } {
  const b = (body ?? {}) as Record<string, unknown>;
  const name = typeof b.name === 'string' ? b.name.trim() : '';
  if (!name || name.length > 80) return { ok: false, message: '이름은 1~80자여야 합니다.' };
  if (!SYSTEM_TYPES.includes(b.type as SystemType)) return { ok: false, message: `유형은 ${SYSTEM_TYPES.join(', ')} 중 하나여야 합니다.` };
  const environment = (b.environment ?? 'PROD') as Environment;
  if (!ENVIRONMENTS.includes(environment)) return { ok: false, message: `환경은 ${ENVIRONMENTS.join(', ')} 중 하나여야 합니다.` };
  const owner = typeof b.owner === 'string' ? b.owner.trim() : '';
  const note = typeof b.note === 'string' ? b.note.trim() : '';
  if (owner.length > 80 || note.length > 500) return { ok: false, message: '담당자는 80자, 메모는 500자 이내여야 합니다.' };
  const parentId = typeof b.parentId === 'string' && b.parentId.trim() ? b.parentId.trim() : null;
  const canonicalKey = typeof b.canonicalKey === 'string' ? b.canonicalKey.trim() : '';
  if (canonicalKey.length > 240) return { ok: false, message: '정규화 식별자(canonicalKey)는 240자 이내여야 합니다.' };
  const managementStatus = (b.managementStatus ?? 'MANAGED') as ManagementStatus;
  if (!MANAGEMENT_STATUSES.includes(managementStatus)) {
    return { ok: false, message: `관리 상태는 ${MANAGEMENT_STATUSES.join(', ')} 중 하나여야 합니다.` };
  }
  return {
    ok: true,
    value: {
      name,
      type: b.type as SystemType,
      environment,
      owner,
      hasPersonalData: b.hasPersonalData === true,
      note,
      parentId,
      canonicalKey,
      managementStatus,
    },
  };
}
