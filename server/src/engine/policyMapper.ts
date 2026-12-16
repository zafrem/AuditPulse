import fs from 'node:fs';
import path from 'node:path';
import type {
  ConditionClause,
  EvaluationRule,
  EvaluationRun,
  EvaluationStatus,
  PostureSnapshot,
  RuleOperator,
} from '../types.js';
import { FRAMEWORKS_DIR } from '../paths.js';
import { FACT_SCHEMA, getFactField } from './schema.js';
import { evaluateSingleCondition } from './evaluator.js';
import { askClaudeJson, llmConfigured } from './llm.js';
import type { LoadedFrameworkPack } from './frameworks.js';

export type PolicyStrictness = 'STRICTER' | 'ALIGNED' | 'WEAKER' | 'CUSTOM';

export interface MappedPolicyClause {
  clauseId: string;
  title: string;
  text: string;
  mappedBy: 'CLAUDE_LLM' | 'HEURISTIC' | 'MANUAL' | 'UNMAPPED';
  condition: ConditionClause | null;
  matchedRuleIds: string[];
  strictness: PolicyStrictness;
  rationale: string;
}

export interface EvaluatedPolicyClause extends MappedPolicyClause {
  status: EvaluationStatus | 'UNMAPPED';
  observedValue: unknown;
  observedSource: string | null;
  evaluationReason: string;
  relatedControls: Array<{ frameworkId: string; shortName: string; code: string; name: string }>;
}

export interface FrameworkPolicyCoverage {
  frameworkId: string;
  shortName: string;
  name: string;
  totalControls: number;
  coveredByPolicy: number;
  coveragePercent: number;
}

export interface PolicyGapRecommendation {
  ruleId: string;
  ismspControlCode: string;
  title: string;
  severity: string;
  suggestion: string;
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
  frameworkComparison: FrameworkPolicyCoverage[];
  missingRecommendations: PolicyGapRecommendation[];
}

export const SAMPLE_INTERNAL_POLICY_NAME = '사내 정보보호 기준선 정책 v1.0 (예시)';
export const SAMPLE_INTERNAL_POLICY_TEXT = `# 사내 정보보호 기준선 정책 v1.0

1. 관리자 인증 강화: 개인정보처리시스템 및 클라우드 콘솔 관리자는 반드시 다중인증(MFA)을 적용해야 한다.
2. 비밀번호 정책: 모든 사내 시스템 비밀번호는 최소 10자리 이상, 3종 문자 조합으로 강제한다.
3. 퇴사자 권한 회수: 퇴사 또는 보직변경 발생 시 모든 계정 접근권한은 12시간 이내에 회수해야 한다.
4. 클라우드 액세스 키 관리: IAM 액세스 키는 생성 후 60일 이내에 교체해야 한다.
5. 접속기록 보관: 개인정보처리시스템 접속기록은 최소 730일(2년) 이상 안전하게 보관하고 월 1회 이상 점검한다.
6. 전송구간 암호화: 대외 서비스 및 API 전송구간은 TLS 1.3 이상 프로토콜을 적용해야 한다.
7. 클라우드 스토리지 보호: AWS S3 등 클라우드 오브젝트 스토리지의 퍼블릭 접근을 원천 차단한다.
8. 단말 보안 및 악성코드 방지: 전 임직원 업무용 단말은 디스크 암호화·MDM 관리 및 EDR 실시간 감시를 유지한다.
9. 소스코드 및 시크릿 보호: 프로덕션 Git 저장소는 브랜치 보호와 시크릿 스캔을 활성화해야 한다.
10. 취약점 점검 및 백업 복구: 주요 자산 취약점 점검은 180일 이내, 백업 복구 테스트는 180일 이내 주기로 수행한다.
11. 임직원 보안 교육: 전 임직원 연간 정보보호 교육 이수율은 95% 이상을 유지한다.
`;

const VALID_OPS = new Set<RuleOperator>([
  '==',
  '!=',
  '>=',
  '<=',
  '>',
  '<',
  'in',
  'contains_all',
  'contains_any',
  'date_within_days',
]);

export interface RawPolicyClause {
  clauseId: string;
  title: string;
  text: string;
}

/**
 * 자유 형식의 사내 보안정책/사규 텍스트·Markdown을 개별 조항 단위로 분할한다.
 * - `제N조`, `제N조의M` 형식의 다중 행 사규 조문을 하나의 조항 블록으로 유지한다.
 * - 번호 목록(`1.`, `1)`) 및 글머리 기호 형식도 지원한다(문서당 최대 200조항).
 */
export function parsePolicyClauses(policyText: string): RawPolicyClause[] {
  const lines = policyText
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !/^[-=]{3,}$/.test(l));

  // 문서에 `제N조` 패턴이 2개 이상 있으면 장·절·조 구조 파서로 묶어 처리한다.
  const articleHeaderRe = /^(?:#{1,4}\s*)?(제\s*\d+\s*조(?:의\s*\d+)?)\s*(?:\(([^)]+)\))?\s*(.*)$/;
  const articleCount = lines.filter((l) => articleHeaderRe.test(l)).length;

  const out: RawPolicyClause[] = [];

  if (articleCount >= 2) {
    let current: { articleNo: string; title: string; parts: string[] } | null = null;
    const flush = () => {
      if (!current) return;
      const body = current.parts.join(' ').trim();
      if (body.length < 4 && !current.title) return;
      const seq = out.length + 1;
      const title = current.title || `${current.articleNo} ${(body || '').slice(0, 22)}${body.length > 22 ? '…' : ''}`;
      out.push({
        clauseId: `POL-${String(seq).padStart(2, '0')}`,
        title: `${current.articleNo} ${title}`.replace(/\s+/g, ' ').trim().slice(0, 60),
        text: `${current.articleNo}${current.title ? `(${current.title})` : ''} ${body}`.trim().slice(0, 1000),
      });
    };

    for (const line of lines) {
      if (/^#{1,3}\s*(?:제\s*\d+\s*[장절관]|부칙|목차)/.test(line)) continue;
      if (/^#\s+/.test(line) && !articleHeaderRe.test(line)) continue;
      const m = articleHeaderRe.exec(line);
      if (m) {
        flush();
        if (out.length >= 200) {
          current = null;
          break;
        }
        current = {
          articleNo: m[1].replace(/\s+/g, ''),
          title: (m[2] ?? '').trim(),
          parts: m[3]?.trim() ? [m[3].trim()] : [],
        };
      } else if (current) {
        current.parts.push(line);
      }
    }
    flush();
    if (out.length > 0) return out;
  }

  let seq = 0;
  for (const line of lines) {
    if (line.startsWith('#')) continue;
    const cleaned = line.replace(/^(?:\d+[.)]\s*|[-*•]\s*|제\s*\d+\s*조(?:의\s*\d+)?\s*(?:\([^)]+\))?\s*)/, '').trim();
    if (cleaned.length < 4) continue;
    seq += 1;
    const colonIdx = cleaned.indexOf(':');
    const title =
      colonIdx > 1 && colonIdx < 36
        ? cleaned.slice(0, colonIdx).trim()
        : cleaned.slice(0, 28) + (cleaned.length > 28 ? '…' : '');
    out.push({
      clauseId: `POL-${String(seq).padStart(2, '0')}`,
      title,
      text: cleaned,
    });
    if (out.length >= 200) break;
  }

  return out;
}

/** 외부 LLM 전송 전 사규 내 이메일·전화번호·내부 IPv4 주소를 마스킹한다. */
export function redactSensitivePolicyText(text: string): string {
  return text
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '[REDACTED_EMAIL]')
    .replace(/\b01[016789]-?\d{3,4}-?\d{4}\b/g, '[REDACTED_PHONE]')
    .replace(/\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g, '[REDACTED_INTERNAL_IP]');
}

function extractNumber(text: string, unitPattern: RegExp): number | null {
  const m = text.match(unitPattern);
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) ? n : null;
}

/**
 * Claude API 미설정 시에도 즉시 동작하는 한국어·영문 휴리스틱 정책 해석기.
 * 사내 정책 조항에서 정형 팩트 키·연산자·임계치 및 외부 기준 대비 강도를 도출한다.
 */
export function mapClauseHeuristic(clause: RawPolicyClause): MappedPolicyClause {
  const t = `${clause.title} ${clause.text}`;
  const lower = t.toLowerCase();

  const build = (
    condition: ConditionClause,
    matchedRuleIds: string[],
    strictness: PolicyStrictness,
    rationale: string,
  ): MappedPolicyClause => ({
    ...clause,
    mappedBy: 'HEURISTIC',
    condition,
    matchedRuleIds,
    strictness,
    rationale,
  });

  // 1. 관리자 MFA
  if (/mfa|다중인증|2fa|otp/.test(lower) && !/vpn/.test(lower)) {
    return build(
      { fact: 'tech.admin_mfa_enabled', op: '==', value: true },
      ['RULE-TECH-001'],
      'ALIGNED',
      '관리자 다중인증(MFA) 의무 적용 요건으로 매핑됨',
    );
  }

  // 2. VPN MFA
  if (/vpn/.test(lower) && /mfa|다중인증|원격/.test(lower)) {
    return build(
      { fact: 'tech.remote_access_vpn_mfa_enforced', op: '==', value: true },
      ['RULE-ISMSP-035'],
      'ALIGNED',
      '원격접속 VPN 다중인증 통제로 매핑됨',
    );
  }

  // 3. 비밀번호 길이
  if (/비밀번호|패스워드|password/.test(lower) && /자리|글자|length|길이/.test(lower)) {
    const len = extractNumber(t, /(\d+)\s*(?:자리|자|글자|chars?)/i) ?? 8;
    const strictness: PolicyStrictness = len > 8 ? 'STRICTER' : len === 8 ? 'ALIGNED' : 'WEAKER';
    return build(
      { fact: 'tech.password_min_length', op: '>=', value: len },
      ['RULE-TECH-002'],
      strictness,
      `비밀번호 최소 길이 ${len}자리 기준 (기본 법령 8자리 대비 ${strictness})`,
    );
  }

  // 4. 퇴사자 권한 회수
  if (/퇴사|보직|인사이동|offboarding/.test(lower) && /회수|말소|삭제|차단|revoke/.test(lower)) {
    const hours =
      extractNumber(t, /(\d+)\s*(?:시간|hours?|h\b)/i) ??
      (extractNumber(t, /(\d+)\s*(?:일|days?)/i) ? extractNumber(t, /(\d+)\s*(?:일|days?)/i)! * 24 : 24);
    const strictness: PolicyStrictness = hours < 24 ? 'STRICTER' : hours === 24 ? 'ALIGNED' : 'WEAKER';
    return build(
      { fact: 'tech.terminated_account_revoked_within_hours', op: '<=', value: hours },
      ['RULE-TECH-003'],
      strictness,
      `퇴사자 계정 권한 ${hours}시간 이내 회수 (기본 권장 24시간 대비 ${strictness})`,
    );
  }

  // 5. IAM 액세스 키 교체 주기
  if (/액세스\s*키|access\s*key|api\s*키/.test(lower) && /교체|로테이션|주기|일|days?/.test(lower)) {
    const days = extractNumber(t, /(\d+)\s*(?:일|days?)/i) ?? 90;
    const strictness: PolicyStrictness = days < 90 ? 'STRICTER' : days === 90 ? 'ALIGNED' : 'WEAKER';
    return build(
      { fact: 'tech.iam_access_key_max_age_days', op: '<=', value: days },
      ['RULE-TECH-017'],
      strictness,
      `IAM 액세스 키 ${days}일 이내 교체 (내부 기준 90일 대비 ${strictness})`,
    );
  }

  // 6. 접속기록 보관기간
  if (/접속기록|접근로그|access\s*log/.test(lower) && /보관|보존|년|일|retention/.test(lower)) {
    const explicitDays = extractNumber(t, /(\d+)\s*(?:일|days?)/i);
    const years = extractNumber(t, /(\d+)\s*(?:년|years?)/i);
    const days = explicitDays ?? (years ? years * 365 : 365);
    const strictness: PolicyStrictness = days >= 730 ? 'ALIGNED' : 'WEAKER';
    return build(
      { fact: 'tech.access_log_retention_days', op: '>=', value: days },
      ['RULE-TECH-004A', 'RULE-TECH-004B', 'RULE-TECH-005'],
      strictness,
      `개인정보 접속기록 ${days}일 이상 보관 기준 매핑`,
    );
  }

  // 7. 전송구간 TLS 버전
  if (/tls|https|전송구간|암호화\s*프로토콜/.test(lower)) {
    const is13 = /tls\s*1\.?3/i.test(t);
    return build(
      { fact: 'tech.tls_min_version', op: 'in', value: is13 ? ['TLS_1_3'] : ['TLS_1_2', 'TLS_1_3'] },
      ['RULE-TECH-008'],
      is13 ? 'STRICTER' : 'ALIGNED',
      is13 ? 'TLS 1.3 단독 강제 (기본 TLS 1.2+ 대비 강화)' : 'TLS 1.2 이상 전송 암호화 기준 매핑',
    );
  }

  // 8. S3 / 클라우드 퍼블릭 차단
  if (/s3|스토리지|버킷|storage|bucket/.test(lower) && /퍼블릭|공개|public/.test(lower)) {
    return build(
      { fact: 'tech.cloud_public_storage_blocked', op: '==', value: true },
      ['RULE-TECH-009'],
      'ALIGNED',
      '클라우드 스토리지 퍼블릭 접근 차단 정책 매핑',
    );
  }

  // 9. 단말 디스크 암호화 · MDM
  if (/단말|노트북|pc|mdm|디스크\s*암호화|filevault|bitlocker/.test(lower)) {
    return build(
      { fact: 'tech.endpoint_encryption_and_mdm_enforced', op: '==', value: true },
      ['RULE-ISMSP-049', 'RULE-TECH-012'],
      'ALIGNED',
      '업무용 단말 디스크 암호화·MDM/EDR 통제 매핑',
    );
  }

  // 10. 백신 / EDR / 악성코드
  if (/백신|edr|악성코드|antimalware|시그니처/.test(lower)) {
    return build(
      { fact: 'tech.antimalware_auto_update', op: '==', value: true },
      ['RULE-TECH-012'],
      'ALIGNED',
      '악성코드 방지(백신/EDR) 실시간 감시·자동 업데이트 매핑',
    );
  }

  // 11. 소스코드 · 시크릿 스캔
  if (/소스코드|git|저장소|시크릿|secret|브랜치/.test(lower)) {
    return build(
      { fact: 'dev.source_code_access_and_secrets_protected', op: '==', value: true },
      ['RULE-ISMSP-041'],
      'ALIGNED',
      '소스코드 접근통제 및 시크릿 스캔 정책 매핑',
    );
  }

  // 12. 취약점 점검 주기
  if (/취약점|vulnerability/.test(lower)) {
    const days = extractNumber(t, /(\d+)\s*(?:일|days?)/i) ?? 365;
    const strictness: PolicyStrictness = days < 365 ? 'STRICTER' : days === 365 ? 'ALIGNED' : 'WEAKER';
    return build(
      { fact: 'tech.vulnerability_scan_interval_days', op: '<=', value: days },
      ['RULE-TECH-010'],
      strictness,
      `취약점 점검 주기 ${days}일 이내 (법령 연 1회 365일 대비 ${strictness})`,
    );
  }

  // 13. 백업 복구 테스트
  if (/백업|복구|backup|restore/.test(lower)) {
    const days = extractNumber(t, /(\d+)\s*(?:일|days?)/i) ?? 365;
    const strictness: PolicyStrictness = days < 365 ? 'STRICTER' : days === 365 ? 'ALIGNED' : 'WEAKER';
    return build(
      { fact: 'tech.backup_recovery_tested_within_days', op: '<=', value: days },
      ['RULE-TECH-011'],
      strictness,
      `백업 복구 테스트 ${days}일 이내 (기본 365일 대비 ${strictness})`,
    );
  }

  // 14. 보안 교육 이수율
  if (/교육|training|이수율/.test(lower)) {
    const pct = extractNumber(t, /(\d+)\s*%/) ?? 95;
    const strictness: PolicyStrictness = pct > 95 ? 'STRICTER' : pct === 95 ? 'ALIGNED' : 'WEAKER';
    return build(
      { fact: 'admin.security_training_completion_rate', op: '>=', value: pct },
      ['RULE-MGMT-005'],
      strictness,
      `연간 보안 교육 이수율 ${pct}% 이상 기준 매핑`,
    );
  }

  // 15. 패치 관리
  if (/패치|patch/.test(lower)) {
    return build(
      { fact: 'tech.security_patch_management_enforced', op: '==', value: true },
      ['RULE-ISMSP-051'],
      'ALIGNED',
      '보안 패치 관리 체계 이행 기준 매핑',
    );
  }

  // 16. SSH root 차단
  if (/ssh|root\s*로그인|permitrootlogin/.test(lower)) {
    return build(
      { fact: 'tech.ssh_root_login_disabled', op: '==', value: true },
      ['RULE-TECH-019'],
      'ALIGNED',
      'SSH root 직접 로그인 차단 기준 매핑',
    );
  }

  // 17. 방화벽 / 관리포트
  if (/방화벽|firewall|관리\s*포트|0\.0\.0\.0/.test(lower)) {
    return build(
      { fact: 'tech.admin_ports_restricted', op: '==', value: true },
      ['RULE-TECH-013', 'RULE-TECH-021'],
      'ALIGNED',
      '관리·DB 포트 외부 개방 차단 및 방화벽 기준 매핑',
    );
  }

  // 18. 내부감사
  if (/내부감사|internal\s*audit/.test(lower)) {
    return build(
      { fact: 'admin.internal_audit_completed', op: '==', value: true },
      ['RULE-MGMT-006'],
      'ALIGNED',
      '독립적 내부감사 수행 기준 매핑',
    );
  }

  // 19. 개인정보 파기
  if (/파기|삭제\s*배치|auto_destruction/.test(lower)) {
    return build(
      { fact: 'privacy.auto_destruction_enabled', op: '==', value: true },
      ['RULE-PRIV-004'],
      'ALIGNED',
      '보유기간 경과 개인정보 지체 없는 파기 기준 매핑',
    );
  }

  // 20. CISO / CPO 지정
  if (/ciso|cpo|정보보호\s*최고책임자|개인정보\s*보호책임자/.test(lower)) {
    return build(
      { fact: 'admin.ciso_cpo_designated', op: '==', value: true },
      ['RULE-MGMT-001'],
      'ALIGNED',
      '정보보호 최고책임자(CISO)·개인정보 보호책임자(CPO) 지정 기준 매핑',
    );
  }

  // 21. 내부관리계획 수립
  if (/내부관리계획|정보보호\s*정책\s*수립/.test(lower)) {
    return build(
      { fact: 'admin.internal_management_plan_established', op: '==', value: true },
      ['RULE-MGMT-002'],
      'ALIGNED',
      '개인정보 내부관리계획 수립 및 정기 검토 기준 매핑',
    );
  }

  // 22. 위험평가
  if (/위험평가|위험분석|위험관리|risk\s*assessment/.test(lower)) {
    return build(
      { fact: 'admin.risk_assessment_completed', op: '==', value: true },
      ['RULE-MGMT-004'],
      'ALIGNED',
      '연 1회 이상 정기 위험평가 및 보호대책 수립 기준 매핑',
    );
  }

  // 23. 침해사고 대응 · 모의훈련
  if (/침해사고|보안사고|사고\s*대응|모의훈련|incident/.test(lower)) {
    return build(
      { fact: 'admin.incident_response_plan_and_drill', op: '==', value: true },
      ['RULE-MGMT-007'],
      'ALIGNED',
      '침해사고 대응 절차 수립 및 정기 모의훈련 기준 매핑',
    );
  }

  // 24. 수탁사 · 외부자 관리
  if (/수탁사|위탁\s*관리|외부자|위탁계약/.test(lower)) {
    return build(
      { fact: 'privacy.vendor_management_controls', op: '==', value: true },
      ['RULE-PRIV-005'],
      'ALIGNED',
      '개인정보 처리 위탁 계약 및 수탁사 관리·감독 기준 매핑',
    );
  }

  // 25. 개인정보처리방침 공개
  if (/개인정보\s*처리방침|privacy\s*policy/.test(lower)) {
    return build(
      { fact: 'privacy.policy_published_and_updated', op: '==', value: true },
      ['RULE-PRIV-001'],
      'ALIGNED',
      '개인정보처리방침 공개 및 최신화 기준 매핑',
    );
  }

  // 26. 국외 이전
  if (/국외\s*이전|해외\s*이전|cross[\s-]*border/.test(lower)) {
    return build(
      { fact: 'privacy.cross_border_disclosure_completed', op: '==', value: true },
      ['RULE-PRIV-006'],
      'ALIGNED',
      '개인정보 국외 이전 고지·동의 및 보호조치 기준 매핑',
    );
  }

  // 27. 저장 암호화 / KMS
  if (/kms|암호키\s*교체|키\s*로테이션/.test(lower)) {
    return build(
      { fact: 'tech.kms_key_rotation_enabled', op: '==', value: true },
      ['RULE-TECH-015'],
      'ALIGNED',
      'KMS 암호화 키 자동 교체 기준 매핑',
    );
  }
  if (/저장\s*암호화|볼륨\s*암호화|ebs|rds\s*암호화|at[\s-]*rest/.test(lower)) {
    return build(
      { fact: 'tech.cloud_volumes_encrypted', op: '==', value: true },
      ['RULE-TECH-014'],
      'ALIGNED',
      '클라우드 스토리지·DB 저장 데이터 암호화 기준 매핑',
    );
  }

  // 28. 시각 동기화 (NTP)
  if (/ntp|시각\s*동기화|표준시각/.test(lower)) {
    return build(
      { fact: 'tech.time_sync_enabled', op: '==', value: true },
      ['RULE-TECH-020'],
      'ALIGNED',
      '로그 무결성을 위한 표준시각(NTP) 동기화 기준 매핑',
    );
  }

  // 29. 미사용 계정/자격증명 차단
  if (/미사용\s*계정|휴면\s*계정|장기\s*미사용|unused\s*credential/.test(lower)) {
    const days = extractNumber(t, /(\d+)\s*(?:일|days?)/i) ?? 90;
    const strictness: PolicyStrictness = days < 90 ? 'STRICTER' : days === 90 ? 'ALIGNED' : 'WEAKER';
    return build(
      { fact: 'tech.unused_credential_max_days', op: '<=', value: days },
      ['RULE-TECH-016'],
      strictness,
      `미사용 자격증명 ${days}일 이내 비활성화 기준 매핑`,
    );
  }

  // 30. 변경관리 / 개발·운영 분리
  if (/변경관리|배포\s*승인|change\s*management/.test(lower)) {
    return build(
      { fact: 'dev.change_management_approval_enforced', op: '==', value: true },
      ['RULE-ISMSP-044'],
      'ALIGNED',
      '운영 시스템 배포 변경관리 승인 절차 매핑',
    );
  }
  if (/개발\s*[·/]?\s*운영\s*분리|테스트\s*데이터|실데이터/.test(lower)) {
    return build(
      { fact: 'dev.dev_prod_separated_and_no_real_pii', op: '==', value: true },
      ['RULE-ISMSP-042'],
      'ALIGNED',
      '개발·테스트·운영 환경 분리 및 테스트 실데이터 사용 금지 매핑',
    );
  }

  return {
    ...clause,
    mappedBy: 'UNMAPPED',
    condition: null,
    matchedRuleIds: [],
    strictness: 'CUSTOM',
    rationale: '자동 매핑되는 정형 팩트를 찾지 못했습니다(수동으로 팩트·규칙을 지정하거나 Claude LLM 해석을 활성화하세요).',
  };
}

export function sanitizeCondition(raw: unknown): ConditionClause | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const fact = typeof obj.fact === 'string' ? obj.fact.trim() : '';
  const op = typeof obj.op === 'string' ? (obj.op.trim() as RuleOperator) : null;
  const field = getFactField(fact);
  if (!field || !op || !VALID_OPS.has(op)) return null;

  const val = obj.value;
  if (field.type === 'boolean') {
    if (typeof val !== 'boolean') return null;
    return { fact, op: op === '!=' ? '!=' : '==', value: val };
  }
  if (field.type === 'integer' || field.type === 'number') {
    if (typeof val !== 'number' || !Number.isFinite(val)) return null;
    if (op === 'in' || op === 'contains_all' || op === 'contains_any' || op === 'date_within_days') return null;
    return { fact, op, value: val };
  }
  if (field.type === 'date') {
    if (op === 'date_within_days') {
      if (typeof val !== 'number' || !Number.isFinite(val) || val < 0) return null;
      return { fact, op: 'date_within_days', value: val };
    }
    if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val)) {
      return { fact, op: op === '!=' ? '!=' : '==', value: val };
    }
    return null;
  }
  if (field.type === 'enum') {
    const allowed = new Set((field.options ?? []).map((o) => o.value));
    if (op === 'in' && Array.isArray(val)) {
      const filtered = val.filter((v): v is string => typeof v === 'string' && allowed.has(v));
      return filtered.length > 0 ? { fact, op: 'in', value: filtered } : null;
    }
    if (typeof val === 'string' && allowed.has(val)) {
      return { fact, op: op === '!=' ? '!=' : '==', value: val };
    }
    return null;
  }
  if (field.type === 'multi_select') {
    const allowed = new Set((field.options ?? []).map((o) => o.value));
    if (Array.isArray(val)) {
      const filtered = val.filter((v): v is string => typeof v === 'string' && allowed.has(v));
      const safeOp = op === 'contains_any' ? 'contains_any' : 'contains_all';
      return filtered.length > 0 ? { fact, op: safeOp, value: filtered } : null;
    }
    return null;
  }
  return null;
}

/**
 * 담당자가 수동 편집해 제출한 사내 보안정책 조항 목록을 스키마·활성 규칙 기준으로 검증·정규화한다.
 */
export function sanitizePolicyClauses(
  rawClauses: unknown[],
  validRuleIds: Set<string>,
): { clauses: MappedPolicyClause[]; errors: string[] } {
  const clauses: MappedPolicyClause[] = [];
  const errors: string[] = [];

  for (let i = 0; i < rawClauses.length; i += 1) {
    const raw = rawClauses[i];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errors.push(`clauses[${i}]: 객체 형식이어야 합니다.`);
      continue;
    }
    const obj = raw as Record<string, unknown>;
    const clauseId =
      typeof obj.clauseId === 'string' && obj.clauseId.trim()
        ? obj.clauseId.trim().slice(0, 32)
        : `POL-${String(i + 1).padStart(2, '0')}`;
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 120) : clauseId;
    const text = typeof obj.text === 'string' ? obj.text.trim().slice(0, 1000) : title;

    let condition: ConditionClause | null = null;
    if (obj.condition !== null && obj.condition !== undefined) {
      const sanitized = sanitizeCondition(obj.condition);
      if (!sanitized) {
        errors.push(`${clauseId}: 유효하지 않은 정형 조건(fact/op/value)입니다.`);
        continue;
      }
      condition = sanitized;
    }

    const matchedRuleIds = Array.isArray(obj.matchedRuleIds)
      ? Array.from(new Set(obj.matchedRuleIds.map((x) => String(x)).filter((id) => validRuleIds.has(id))))
      : [];

    const rawStrict = String(obj.strictness ?? 'CUSTOM').toUpperCase();
    const strictness: PolicyStrictness =
      rawStrict === 'STRICTER' || rawStrict === 'ALIGNED' || rawStrict === 'WEAKER' ? rawStrict : 'CUSTOM';

    const rawMappedBy = String(obj.mappedBy ?? 'UNMAPPED');
    const mappedBy: MappedPolicyClause['mappedBy'] =
      rawMappedBy === 'CLAUDE_LLM' || rawMappedBy === 'HEURISTIC' || rawMappedBy === 'MANUAL'
        ? rawMappedBy
        : condition || matchedRuleIds.length > 0
          ? 'MANUAL'
          : 'UNMAPPED';

    const rationale = typeof obj.rationale === 'string' ? obj.rationale.trim().slice(0, 300) : '';

    clauses.push({
      clauseId,
      title,
      text,
      mappedBy,
      condition,
      matchedRuleIds,
      strictness,
      rationale,
    });
  }

  return { clauses, errors };
}

/**
 * 사내 보안정책 텍스트를 해석해 정형 팩트 조건과 기존 규칙 ID로 매핑한다.
 * - Claude API가 활성화되어 있으면 LLM으로 해석하되, 반환된 factKey/ruleId는 화이트리스트 검증한다.
 * - LLM 미설정 또는 누락 조항은 휴리스틱 매퍼로 폴백한다.
 */
export async function mapInternalPolicyClauses(
  policyText: string,
  rules: EvaluationRule[],
  opts?: {
    useLlm?: boolean;
    askJsonImpl?: typeof askClaudeJson;
  },
): Promise<{ clauses: MappedPolicyClause[]; interpreterMode: 'CLAUDE_LLM' | 'HEURISTIC' | 'HYBRID' }> {
  const rawClauses = parsePolicyClauses(policyText);
  if (rawClauses.length === 0) {
    return { clauses: [], interpreterMode: 'HEURISTIC' };
  }

  const validRuleIds = new Set(rules.filter((r) => r.status === 'ACTIVE').map((r) => r.ruleId));
  const askFn = opts?.askJsonImpl ?? askClaudeJson;
  const shouldUseLlm = opts?.useLlm !== false && (Boolean(opts?.askJsonImpl) || llmConfigured());

  if (shouldUseLlm) {
    const schemaSummary = FACT_SCHEMA.map((f) => ({
      key: f.key,
      type: f.type,
      label: f.label,
      options: f.options?.map((o) => o.value),
    }));
    const ruleSummary = rules
      .filter((r) => r.status === 'ACTIVE')
      .map((r) => ({ ruleId: r.ruleId, code: r.ismspControlCode, title: r.title }));

    const systemPrompt = [
      '당신은 기업 정보보호 정책을 AuditPulse 정형 팩트 스키마와 규칙에 매핑하는 컴플라이언스 분석기입니다.',
      '반드시 제공된 schema의 fact key와 rules의 ruleId만 사용하십시오. 목록에 없는 키를 만들어내지 마십시오.',
      '반드시 다음 JSON 형식으로만 응답하십시오:',
      '{"mappings":[{"clauseId":"POL-01","condition":{"fact":"...","op":"==|>=|<=|in|contains_all","value":true},"matchedRuleIds":["RULE-..."],"strictness":"STRICTER|ALIGNED|WEAKER|CUSTOM","rationale":"한 줄 근거"}]}',
    ].join('\n');

    const redactedClauses = rawClauses.map((c) => ({
      ...c,
      title: redactSensitivePolicyText(c.title),
      text: redactSensitivePolicyText(c.text),
    }));

    const userPrompt = JSON.stringify({
      clauses: redactedClauses,
      schema: schemaSummary,
      rules: ruleSummary,
    });

    const llmRes = await askFn(systemPrompt, userPrompt, { maxTokens: 4096 });
    const rawMappings = Array.isArray(llmRes?.mappings) ? (llmRes.mappings as Array<Record<string, unknown>>) : null;

    if (rawMappings && rawMappings.length > 0) {
      const byId = new Map(rawMappings.map((m) => [String(m.clauseId ?? ''), m]));
      let llmCount = 0;
      let heuristicCount = 0;

      const mapped = rawClauses.map((clause) => {
        const m = byId.get(clause.clauseId);
        if (!m) {
          heuristicCount += 1;
          return mapClauseHeuristic(clause);
        }
        const condition = sanitizeCondition(m.condition);
        const matchedRuleIds = Array.isArray(m.matchedRuleIds)
          ? m.matchedRuleIds.map((x) => String(x)).filter((id) => validRuleIds.has(id))
          : [];
        const rawStrict = String(m.strictness ?? 'CUSTOM').toUpperCase();
        const strictness: PolicyStrictness =
          rawStrict === 'STRICTER' || rawStrict === 'ALIGNED' || rawStrict === 'WEAKER' ? rawStrict : 'CUSTOM';
        const rationale = typeof m.rationale === 'string' && m.rationale.trim() ? m.rationale.trim() : 'Claude LLM 매핑 결과';

        if (!condition && matchedRuleIds.length === 0) {
          heuristicCount += 1;
          return mapClauseHeuristic(clause);
        }
        llmCount += 1;
        return {
          ...clause,
          mappedBy: 'CLAUDE_LLM' as const,
          condition,
          matchedRuleIds,
          strictness,
          rationale,
        };
      });

      const interpreterMode =
        llmCount > 0 && heuristicCount === 0 ? 'CLAUDE_LLM' : llmCount > 0 ? 'HYBRID' : 'HEURISTIC';
      return { clauses: mapped, interpreterMode };
    }
  }

  return {
    clauses: rawClauses.map(mapClauseHeuristic),
    interpreterMode: 'HEURISTIC',
  };
}

function evaluateConditionDeterministic(
  cond: ConditionClause,
  posture: PostureSnapshot,
  referenceDate = new Date(),
): { status: EvaluationStatus; observedValue: unknown; observedSource: string | null; reason: string } {
  const res = evaluateSingleCondition(cond, posture, referenceDate);
  if (res.status === 'UNKNOWN') {
    return {
      status: 'UNKNOWN',
      observedValue: res.observedValue,
      observedSource: res.observedSource,
      reason:
        res.observedValue === null || res.observedValue === undefined
          ? `팩트 ${cond.fact} 값이 아직 수집·입력되지 않았습니다.`
          : `판정 불가 (${res.detail})`,
    };
  }

  return {
    status: res.status,
    observedValue: res.observedValue,
    observedSource: res.observedSource,
    reason:
      res.status === 'PASS'
        ? `사내 정책 기준 충족 (${cond.fact} = ${JSON.stringify(res.observedValue)}, 기준 ${cond.op} ${JSON.stringify(cond.value)})`
        : `사내 정책 기준 미충족 (현재 ${cond.fact} = ${JSON.stringify(res.observedValue)}, 요구 ${cond.op} ${JSON.stringify(cond.value)})`,
  };
}

/**
 * 매핑된 사내 보안정책 조항을 현재 회사 현황(posture)과 결정론적으로 대조하고,
 * 외부 인증 프레임워크(ISMS-P · ISO 27001 · SOC 2)와의 커버리지·누락 보강 항목을 분석한다.
 */
export function evaluateMappedPolicy(input: {
  policyName: string;
  policyText: string;
  interpreterMode: 'CLAUDE_LLM' | 'HEURISTIC' | 'HYBRID';
  clauses: MappedPolicyClause[];
  posture: PostureSnapshot;
  latestRun: EvaluationRun;
  rules: EvaluationRule[];
  frameworkPacks: LoadedFrameworkPack[];
  referenceDate?: Date;
}): PolicyMappingAnalysis {
  const referenceDate = input.referenceDate ?? new Date();
  const ruleMap = new Map(input.rules.map((r) => [r.ruleId, r]));
  const evalResultMap = new Map(input.latestRun.results.map((r) => [r.ruleId, r]));
  const externalPacks = input.frameworkPacks.filter((p) => p.manifest.id !== 'internal-policy');

  // 각 ruleId가 어느 프레임워크 통제에 속하는지 역인덱스 생성
  const ruleToControls = new Map<string, Array<{ frameworkId: string; shortName: string; code: string; name: string }>>();
  for (const pack of externalPacks) {
    for (const ctrl of pack.controls) {
      const ruleIds = pack.crosswalk
        ? pack.crosswalk[ctrl.code] ?? []
        : input.rules.filter((r) => r.ismspControlCode === ctrl.code).map((r) => r.ruleId);
      for (const rid of ruleIds) {
        const arr = ruleToControls.get(rid) ?? [];
        arr.push({
          frameworkId: pack.manifest.id,
          shortName: pack.manifest.shortName,
          code: ctrl.code,
          name: ctrl.name,
        });
        ruleToControls.set(rid, arr);
      }
    }
  }

  const allPolicyRuleIds = new Set<string>();
  const evaluatedClauses: EvaluatedPolicyClause[] = input.clauses.map((clause) => {
    for (const rid of clause.matchedRuleIds) allPolicyRuleIds.add(rid);

    const relatedControlsMap = new Map<string, { frameworkId: string; shortName: string; code: string; name: string }>();
    for (const rid of clause.matchedRuleIds) {
      for (const rc of ruleToControls.get(rid) ?? []) {
        relatedControlsMap.set(`${rc.frameworkId}:${rc.code}`, rc);
      }
    }

    if (clause.condition) {
      const det = evaluateConditionDeterministic(clause.condition, input.posture, referenceDate);
      return {
        ...clause,
        status: det.status,
        observedValue: det.observedValue,
        observedSource: det.observedSource,
        evaluationReason: det.reason,
        relatedControls: Array.from(relatedControlsMap.values()),
      };
    }

    if (clause.matchedRuleIds.length > 0) {
      const linked = clause.matchedRuleIds
        .map((id) => evalResultMap.get(id))
        .filter((x): x is NonNullable<typeof x> => Boolean(x));
      if (linked.length > 0) {
        const nonNa = linked.filter((l) => l.status !== 'N/A');
        const worst: EvaluationStatus =
          nonNa.length === 0
            ? 'N/A'
            : nonNa.some((l) => l.status === 'FAIL')
              ? 'FAIL'
              : nonNa.some((l) => l.status === 'UNKNOWN')
                ? 'UNKNOWN'
                : nonNa.some((l) => l.status === 'PARTIAL')
                  ? 'PARTIAL'
                  : nonNa.some((l) => l.status === 'WARN')
                    ? 'WARN'
                    : 'PASS';
        return {
          ...clause,
          status: worst,
          observedValue: linked[0].observedFacts,
          observedSource: 'RULE_LINK',
          evaluationReason: linked.map((l) => `[${l.status}] ${l.reason}`).join(' / '),
          relatedControls: Array.from(relatedControlsMap.values()),
        };
      }
    }

    return {
      ...clause,
      status: 'UNMAPPED',
      observedValue: null,
      observedSource: null,
      evaluationReason: '정형 팩트 또는 규칙이 매핑되지 않아 자동 판정할 수 없습니다.',
      relatedControls: [],
    };
  });

  // 외부 프레임워크별 사내 정책 커버리지 비교
  const frameworkComparison: FrameworkPolicyCoverage[] = externalPacks.map((pack) => {
    let coveredByPolicy = 0;
    for (const ctrl of pack.controls) {
      const ruleIds = pack.crosswalk
        ? pack.crosswalk[ctrl.code] ?? []
        : input.rules.filter((r) => r.ismspControlCode === ctrl.code).map((r) => r.ruleId);
      if (ruleIds.some((rid) => allPolicyRuleIds.has(rid))) {
        coveredByPolicy += 1;
      }
    }
    const totalControls = pack.controls.length;
    return {
      frameworkId: pack.manifest.id,
      shortName: pack.manifest.shortName,
      name: pack.manifest.name,
      totalControls,
      coveredByPolicy,
      coveragePercent: totalControls > 0 ? Math.round((coveredByPolicy / totalControls) * 1000) / 10 : 0,
    };
  });

  // 사내 정책에 누락된 핵심 통제 보강 추천 (CRITICAL / HIGH 우선)
  const sevOrder: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  const missingRecommendations: PolicyGapRecommendation[] = input.rules
    .filter((r) => r.status === 'ACTIVE' && !allPolicyRuleIds.has(r.ruleId) && (r.severity === 'CRITICAL' || r.severity === 'HIGH'))
    .sort((a, b) => (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9))
    .slice(0, 12)
    .map((r) => ({
      ruleId: r.ruleId,
      ismspControlCode: r.ismspControlCode,
      title: r.title,
      severity: r.severity,
      suggestion: r.remediation.action,
    }));

  const passCount = evaluatedClauses.filter((c) => c.status === 'PASS').length;
  const warnCount = evaluatedClauses.filter((c) => c.status === 'WARN').length;
  const naCount = evaluatedClauses.filter((c) => c.status === 'N/A').length;
  const failCount = evaluatedClauses.filter((c) => c.status === 'FAIL' || c.status === 'PARTIAL').length;
  const unknownCount = evaluatedClauses.filter((c) => c.status === 'UNKNOWN').length;
  const unmappedCount = evaluatedClauses.filter((c) => c.status === 'UNMAPPED').length;
  const mappedClauses = evaluatedClauses.length - unmappedCount;
  const applicableClauses = mappedClauses - naCount;
  // evaluator.ts 및 frameworks.ts와 동일한 산식: WARN은 현재 충족(만료 임박 경고), N/A는 분모 제외
  const complianceRate =
    applicableClauses > 0
      ? Math.round(((passCount + warnCount) / applicableClauses) * 1000) / 10
      : mappedClauses > 0
        ? 100
        : 0;

  // 미사용 경고 방지
  void ruleMap;

  return {
    policyName: input.policyName,
    policyText: input.policyText,
    analyzedAt: new Date().toISOString(),
    interpreterMode: input.interpreterMode,
    clauses: evaluatedClauses,
    summary: {
      totalClauses: evaluatedClauses.length,
      mappedClauses,
      passCount,
      failCount,
      unknownCount,
      unmappedCount,
      complianceRate,
      stricterCount: evaluatedClauses.filter((c) => c.strictness === 'STRICTER').length,
      alignedCount: evaluatedClauses.filter((c) => c.strictness === 'ALIGNED').length,
      weakerCount: evaluatedClauses.filter((c) => c.strictness === 'WEAKER').length,
    },
    frameworkComparison,
    missingRecommendations,
  };
}

/**
 * 확정된 사내 보안정책 매핑을 `frameworks/internal-policy/` 팩으로 저장하여
 * 대시보드의 멀티 프레임워크 목록(ISMS-P · ISO 27001 · SOC 2)에 함께 노출한다.
 */
export function publishInternalPolicyFrameworkPack(
  analysis: PolicyMappingAnalysis,
  frameworksDir = FRAMEWORKS_DIR,
): { packDir: string; controlCount: number; mappedRuleCount: number } {
  const packDir = path.join(frameworksDir, 'internal-policy');
  fs.mkdirSync(packDir, { recursive: true });

  const manifest = {
    id: 'internal-policy',
    name: analysis.policyName || '사내 보안정책 기준선',
    shortName: '사내 내규',
    version: analysis.analyzedAt.slice(0, 10),
    jurisdiction: 'INTERNAL',
    category: 'internal',
    description: '사내 보안정책 문서를 AuditPulse 정형 팩트·규칙과 매핑해 생성한 내부 기준선 팩',
    controlsFile: 'controls.csv',
    crosswalkFile: 'crosswalk.json',
    conditionsFile: 'conditions.json',
    domains: ['사내 보안정책 기준선'],
  };

  const csvLines = ['code,name,domain'];
  const crosswalk: Record<string, string[]> = {};
  const conditions: Record<string, ConditionClause> = {};
  let mappedRuleCount = 0;

  for (const c of analysis.clauses) {
    const safeName = c.title.replace(/"/g, '""');
    csvLines.push(`${c.clauseId},"${safeName}",사내 보안정책 기준선`);
    if (c.matchedRuleIds.length > 0) {
      crosswalk[c.clauseId] = Array.from(new Set(c.matchedRuleIds));
      mappedRuleCount += crosswalk[c.clauseId].length;
    }
    if (c.condition) {
      conditions[c.clauseId] = c.condition;
    }
  }

  fs.writeFileSync(path.join(packDir, 'framework.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  fs.writeFileSync(path.join(packDir, 'controls.csv'), csvLines.join('\n') + '\n', 'utf-8');
  fs.writeFileSync(path.join(packDir, 'crosswalk.json'), JSON.stringify(crosswalk, null, 2) + '\n', 'utf-8');
  fs.writeFileSync(path.join(packDir, 'conditions.json'), JSON.stringify(conditions, null, 2) + '\n', 'utf-8');

  return { packDir, controlCount: analysis.clauses.length, mappedRuleCount };
}
