import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type {
  ConditionClause,
  EvaluationRule,
  EvaluationRun,
  PolicyDocumentCategory,
  PolicyDocumentRecord,
  PostureSnapshot,
} from '../types.js';
import { FRAMEWORKS_DIR } from '../paths.js';
import { evaluateSingleCondition } from './evaluator.js';
import {
  buildRuleFrameworkImpactMap,
  computeUnifiedStrictestBaseline,
  type FrameworkImpactRef,
  type LoadedFrameworkPack,
} from './frameworks.js';
import { askClaudeJson, getRuntimeLlmSettings, llmConfigured } from './llm.js';
import { getFactField } from './schema.js';
import {
  mapInternalPolicyClauses,
  redactSensitivePolicyText,
  type FrameworkPolicyCoverage,
  type MappedPolicyClause,
} from './policyMapper.js';
import { provenanceLines, type Provenance } from './provenance.js';

export const POLICY_DOCUMENT_CATEGORIES: readonly PolicyDocumentCategory[] = [
  'SECURITY_POLICY',
  'PRIVACY_PLAN',
  'INFRA_STANDARD',
  'DEV_GUIDELINE',
  'HR_OPERATIONS',
  'OTHER',
];

export const POLICY_CATEGORY_LABELS: Record<PolicyDocumentCategory, string> = {
  SECURITY_POLICY: '정보보호 기본규정',
  PRIVACY_PLAN: '개인정보 내부관리계획 · 지침',
  INFRA_STANDARD: '인프라 · 클라우드 보안세칙',
  DEV_GUIDELINE: '개발 · 배포(SDLC) 지침',
  HR_OPERATIONS: '인사 · 교육 · 운영 규정',
  OTHER: '기타 사규 · 내규',
};

// ---------------------------------------------------------------------------
// 1. 다중 포맷 사규 파일 텍스트 추출 (.md, .txt, .docx, .html, .json, .yaml)
// ---------------------------------------------------------------------------

/**
 * 순수 Node zlib 기반 DOCX(word/document.xml) 텍스트 추출기.
 * 외부 네이티브 의존성 없이 표준 ZIP Local File Header / Central Directory에서 document.xml을 복원한다.
 */
export function extractDocxText(buffer: Buffer): string {
  // End of Central Directory(EOCD) 시그니처 0x06054b50 탐색
  let eocdOffset = -1;
  const minOffset = Math.max(0, buffer.length - 65557);
  for (let i = buffer.length - 22; i >= minOffset; i -= 1) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('올바른 DOCX(ZIP) 파일 구조가 아닙니다.');
  }

  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  let ptr = cdOffset;

  for (let idx = 0; idx < totalEntries && ptr + 46 <= buffer.length; idx += 1) {
    if (buffer.readUInt32LE(ptr) !== 0x02014b50) break;
    const compression = buffer.readUInt16LE(ptr + 10);
    const compressedSize = buffer.readUInt32LE(ptr + 20);
    const nameLen = buffer.readUInt16LE(ptr + 28);
    const extraLen = buffer.readUInt16LE(ptr + 30);
    const commentLen = buffer.readUInt16LE(ptr + 32);
    const localHeaderOffset = buffer.readUInt32LE(ptr + 42);
    const entryName = buffer.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf-8');
    ptr += 46 + nameLen + extraLen + commentLen;

    if (entryName !== 'word/document.xml') continue;
    if (localHeaderOffset + 30 > buffer.length || buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error('DOCX 내부 word/document.xml 헤더를 읽을 수 없습니다.');
    }
    const localNameLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawEntry = buffer.subarray(dataStart, dataStart + compressedSize);
    const xmlBuf = compression === 0 ? rawEntry : compression === 8 ? zlib.inflateRawSync(rawEntry) : null;
    if (!xmlBuf) {
      throw new Error(`지원하지 않는 DOCX 압축 방식입니다: ${compression}`);
    }
    const xml = xmlBuf.toString('utf-8');
    return xml
      .replace(/<w:tab[^>]*\/>/g, ' ')
      .replace(/<w:br[^>]*\/>/g, '\n')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<\/w:tr>/g, '\n')
      .replace(/<\/w:tc>/g, ' | ')
      .replace(/<[^>]+>/g, '')
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  throw new Error('DOCX 파일 내에서 word/document.xml 본문을 찾을 수 없습니다.');
}

export function extractTextFromUploadedPolicy(fileName: string, buffer: Buffer): string {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.docx') {
    return extractDocxText(buffer);
  }
  if (ext === '.html' || ext === '.htm') {
    return buffer
      .toString('utf-8')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<\/(p|div|li|tr|h[1-6]|br)>/gi, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
  if (ext === '.pdf') {
    throw new Error('PDF 바이너리는 직접 텍스트 추출을 지원하지 않습니다. DOCX, Markdown(.md), TXT 파일로 변환하거나 본문을 붙여넣어 임포트해 주세요.');
  }
  return buffer.toString('utf-8').replace(/^\uFEFF/, '').trim();
}

// ---------------------------------------------------------------------------
// 2. 다중 사규 임포트용 시연 샘플 3종 (충돌·미달·구법령·모호성 포함)
// ---------------------------------------------------------------------------

export const SAMPLE_POLICY_SUITE: Array<{
  name: string;
  category: PolicyDocumentCategory;
  version: string;
  fileName: string;
  rawText: string;
}> = [
  {
    name: '정보보호 기본규정',
    category: 'SECURITY_POLICY',
    version: 'v2.0',
    fileName: '01-information-security-policy.md',
    rawText: `# 정보보호 기본규정 v2.0

제1조(목적) 본 규정은 회사의 정보자산을 안전하게 보호하기 위한 합리적이고 적절한 보호조치 기준을 정함을 목적으로 한다.
제2조(책임자 지정) 대표이사는 정보보호 최고책임자(CISO)를 지정하며, 예외 사항 승인은 각 현업 부서장이 판단하여 처리한다.
제3조(관리자 인증) 주요 시스템 및 클라우드 콘솔 관리자는 다중인증(MFA)을 의무 적용한다.
제4조(비밀번호 기준) 사내 모든 시스템의 비밀번호는 최소 8자리 이상, 영문·숫자·특수문자 3종 조합으로 설정한다.
제5조(퇴사자 권한 회수) 퇴사 또는 보직변경 발생 시 계정 및 접근권한은 24시간 이내에 회수한다.
제6조(취약점 점검) 주요 정보자산에 대한 취약점 점검은 연 1회(365일 이내) 정기적으로 수행한다.
제7조(보안 교육 및 내부감사) 전 임직원 연간 보안 교육 이수율은 95% 이상을 유지하며, 연 1회 독립적 내부감사를 수행한다.
제8조(법령 준수) 회사는 정보통신망법 제28조에 따른 기술적·관리적 보호조치를 성실히 이행한다.
`,
  },
  {
    name: '개인정보 내부관리계획',
    category: 'PRIVACY_PLAN',
    version: 'v1.4',
    fileName: '02-privacy-internal-management-plan.md',
    rawText: `# 개인정보 내부관리계획 v1.4

제1조(내부관리계획 수립) 개인정보 보호책임자(CPO)는 개인정보의 기술적·관리적 보호조치 기준에 따라 내부관리계획을 수립·시행한다.
제2조(접속기록 보관) 개인정보처리시스템 접속기록은 최소 365일(1년) 이상 안전하게 보관하고 정기적으로 점검한다.
제3조(개인정보 파기) 보유기간이 경과한 개인정보는 지체 없이 안전하게 파기하며, 1년 미이용 휴면계정은 유효기간제에 따라 별도 분리보관한다.
제4조(수탁사 관리) 개인정보 처리를 위탁하는 경우 위탁계약을 체결하고 수탁사를 적절히 관리·감독한다.
제5조(보안 예외 승인) 개인정보 처리시스템 관련 보안 정책 예외는 반드시 CISO 및 CPO의 사전 서면 승인을 받아야 하며, 부서장 단독 승인은 금지한다.
`,
  },
  {
    name: '클라우드·인프라 보안세칙',
    category: 'INFRA_STANDARD',
    version: 'v3.1',
    fileName: '03-cloud-infra-security-standard.md',
    rawText: `# 클라우드·인프라 보안세칙 v3.1

제1조(비밀번호 강화) 클라우드 및 서버 계정 비밀번호는 최소 12자리 이상으로 강제한다.
제2조(액세스 키 교체) IAM 액세스 키는 생성 후 60일 이내에 반드시 교체한다.
제3조(취약점 점검 주기) 프로덕션 인프라 및 컨테이너 취약점 점검은 분기별 90일 이내 주기로 수행한다.
제4조(전송·저장 암호화) 대외 API 전송구간은 TLS 1.3 이상을 강제하고, EBS·RDS 등 클라우드 볼륨 저장 암호화를 활성화한다.
제5조(퍼블릭 접근 및 SSH 통제) AWS S3 퍼블릭 접근을 원천 차단하고, Linux 서버 SSH root 직접 로그인을 금지한다.
제6조(긴급 패치 예외) 긴급 장애 대응 시 담당 엔지니어 판단으로 변경 승인 없이 선적용 후 필요 시 사후 공유한다.
`,
  },
];

// ---------------------------------------------------------------------------
// 3. 구법령 / 폐지 조항 사전 (결정론적 1차 탐지)
// ---------------------------------------------------------------------------

interface OutdatedPattern {
  code: string;
  pattern: RegExp;
  deprecatedTerm: string;
  replacement: string;
  severity: 'HIGH' | 'MEDIUM';
}

const OUTDATED_LAW_PATTERNS: OutdatedPattern[] = [
  {
    code: 'ICNA_28_MIGRATED',
    pattern: /정보통신망법\s*제\s*28\s*조|정보통신망\s*이용촉진\s*및\s*정보보호\s*등에\s*관한\s*법률\s*제\s*28\s*조/,
    deprecatedTerm: '정보통신망법 제28조 (개인정보 보호조치)',
    replacement: '2020년 데이터 3법 개정으로 개인정보보호법 제29조 및 안전성 확보조치 기준으로 이관·삭제되었습니다. 인용 조문을 개인정보보호법으로 개정하세요.',
    severity: 'HIGH',
  },
  {
    code: 'OLD_TECH_ADMIN_NOTICE',
    pattern: /개인정보의\s*기술적[·ㆍ,\s]*관리적\s*보호조치\s*기준/,
    deprecatedTerm: '개인정보의 기술적·관리적 보호조치 기준 (구 고시)',
    replacement: '2023년 9월 「개인정보의 안전성 확보조치 기준」(개인정보보호위원회 고시)으로 통합 폐지되었습니다.',
    severity: 'HIGH',
  },
  {
    code: 'DORMANT_VALIDITY_ABOLISHED',
    pattern: /유효기간제|1년\s*미이용\s*휴면\s*계정\s*(?:별도\s*)?분리\s*보관\s*(?:의무)?/,
    deprecatedTerm: '개인정보 유효기간제 (1년 미이용 휴면계정 분리보관 의무)',
    replacement: '2023년 9월 개인정보보호법 개정으로 유효기간제(제39조의6)가 폐지되었습니다. 자체 서비스 정책으로 유지할지 삭제할지 명확히 정비하세요.',
    severity: 'MEDIUM',
  },
  {
    code: 'OLD_MINISTRY_NAME',
    pattern: /안전행정부|행정자치부|미래창조과학부|방송통신위원회\s*고시\s*개인정보/,
    deprecatedTerm: '구 정부 부처명 / 구 소관 고시',
    replacement: '개인정보보호위원회(개보위) 또는 과학기술정보통신부 등 현행 소관 기관명으로 수정하세요.',
    severity: 'MEDIUM',
  },
];

// ---------------------------------------------------------------------------
// 4. 다중 사규 통합 분석 (결정론적 충돌·미달·누락 + LLM 의미 분석 병합)
// ---------------------------------------------------------------------------

export interface PolicyClauseRef {
  documentId: string;
  documentName: string;
  clauseId: string;
  title: string;
  text: string;
  condition: ConditionClause;
}

export interface PolicyConflictItem {
  id: string;
  type: 'DIRECT_CONTRADICTION' | 'THRESHOLD_CONFLICT' | 'DUPLICATE_CLAUSE';
  severity: 'CRITICAL' | 'HIGH' | 'LOW';
  factKey: string;
  factLabel: string;
  summary: string;
  recommendedCondition: ConditionClause;
  resolutionGuide: string;
  clauses: PolicyClauseRef[];
}

export interface PolicyDeficitItem {
  documentId: string;
  documentName: string;
  clauseId: string;
  title: string;
  factKey: string;
  factLabel: string;
  policyCondition: ConditionClause;
  requiredCondition: ConditionClause;
  drivingFrameworks: Array<{ frameworkId: string; shortName: string }>;
  reason: string;
}

export interface OutdatedLawRefFinding {
  documentId: string;
  documentName: string;
  clauseId: string;
  title: string;
  code: string;
  deprecatedTerm: string;
  replacement: string;
  severity: 'HIGH' | 'MEDIUM';
}

export interface PolicyMissingControl {
  ruleId: string;
  ismspControlCode: string;
  domain: string;
  title: string;
  severity: string;
  impactedFrameworks: FrameworkImpactRef[];
  suggestedAction: string;
}

export interface PolicyRealityDriftItem {
  factKey: string;
  factLabel: string;
  strictestPolicyCondition: ConditionClause;
  sourceDocuments: string[];
  status: 'PASS' | 'FAIL' | 'UNKNOWN';
  observedValue: unknown;
  observedSource: string | null;
  detail: string;
}

// === LLM 의미 기반 심층 분석 결과 (사규의 형의상학적·절차적 충돌/모호성/누락) ===

export interface LlmSemanticConflict {
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM';
  category: 'RESPONSIBILITY_CONFLICT' | 'PROCEDURE_CONFLICT' | 'EXCEPTION_CONFLICT' | 'THRESHOLD_CONFLICT' | 'TERMINOLOGY_CONFLICT';
  title: string;
  description: string;
  involvedClauses: Array<{ documentName: string; clauseId: string; excerpt: string }>;
  suggestedResolution: string;
}

export interface LlmAmbiguityFinding {
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  documentName: string;
  clauseId: string;
  vagueExpression: string;
  auditRisk: string;
  concreteRewrite: string;
}

export interface LlmSemanticGap {
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM';
  targetControl: string;
  area: string;
  gapDescription: string;
  draftClause: string;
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
  semanticConflicts: LlmSemanticConflict[];
  ambiguities: LlmAmbiguityFinding[];
  semanticGaps: LlmSemanticGap[];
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
    interpreterMode: PolicyDocumentRecord['interpreterMode'];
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
  conflicts: PolicyConflictItem[];
  deficits: PolicyDeficitItem[];
  outdatedReferences: OutdatedLawRefFinding[];
  missingControls: PolicyMissingControl[];
  realityDrift: PolicyRealityDriftItem[];
  frameworkCoverage: FrameworkPolicyCoverage[];
  llmReview: PolicyPortfolioLlmReview | null;
  llmReviewStale: boolean;
}

export function computeDocumentsSignature(docs: PolicyDocumentRecord[]): string {
  const parts = [...docs]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((d) => `${d.id}:${d.sha256}:${d.clauses.length}`);
  return crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16);
}

const TLS_ORDER: Record<string, number> = { NONE: 0, TLS_1_0: 1, TLS_1_2: 2, TLS_1_3: 3 };

function pickStrictestCondition(factKey: string, list: ConditionClause[]): ConditionClause {
  const gte = list.filter((c) => (c.op === '>=' || c.op === '>') && typeof c.value === 'number');
  if (gte.length > 0 && gte.length === list.length) {
    const maxV = Math.max(...gte.map((c) => Number(c.value)));
    return { fact: factKey, op: gte[0].op, value: maxV };
  }
  const lte = list.filter((c) => (c.op === '<=' || c.op === '<') && typeof c.value === 'number');
  if (lte.length > 0 && lte.length === list.length) {
    const minV = Math.min(...lte.map((c) => Number(c.value)));
    return { fact: factKey, op: lte[0].op, value: minV };
  }
  const inOps = list.filter((c) => c.op === 'in' && Array.isArray(c.value));
  if (inOps.length > 0 && inOps.length === list.length) {
    // 가장 높은 최소 TLS 등급을 요구하는 조건 선택
    let best = inOps[0];
    let bestRank = -1;
    for (const c of inOps) {
      const minR = Math.min(...(c.value as string[]).map((v) => TLS_ORDER[v] ?? 0));
      if (minR > bestRank) {
        bestRank = minR;
        best = c;
      }
    }
    return best;
  }
  const trueCond = list.find((c) => c.op === '==' && c.value === true);
  return trueCond ?? list[0];
}

function isWeakerThanRequired(policy: ConditionClause, required: ConditionClause): boolean {
  if (policy.fact !== required.fact) return false;
  if ((policy.op === '>=' || policy.op === '>') && (required.op === '>=' || required.op === '>')) {
    return typeof policy.value === 'number' && typeof required.value === 'number' && policy.value < required.value;
  }
  if ((policy.op === '<=' || policy.op === '<') && (required.op === '<=' || required.op === '<')) {
    return typeof policy.value === 'number' && typeof required.value === 'number' && policy.value > required.value;
  }
  if (policy.op === '==' && required.op === '==' && typeof policy.value === 'boolean' && typeof required.value === 'boolean') {
    return required.value === true && policy.value === false;
  }
  if (policy.op === 'in' && required.op === 'in' && Array.isArray(policy.value) && Array.isArray(required.value)) {
    const pMin = Math.min(...policy.value.map((v) => TLS_ORDER[v] ?? 0));
    const rMin = Math.min(...required.value.map((v) => TLS_ORDER[v] ?? 0));
    return pMin < rMin;
  }
  return false;
}

export async function buildPolicyDocumentFromInput(input: {
  id?: string;
  name: string;
  category?: PolicyDocumentCategory;
  version?: string;
  fileName?: string;
  rawText: string;
  actor: string;
  rules: EvaluationRule[];
  useLlm?: boolean;
  askJsonImpl?: typeof askClaudeJson;
  nowIso?: string;
}): Promise<PolicyDocumentRecord> {
  const nowIso = input.nowIso ?? new Date().toISOString();
  const rawText = input.rawText.trim();
  const sha256 = crypto.createHash('sha256').update(rawText, 'utf-8').digest('hex');
  const category: PolicyDocumentCategory = POLICY_DOCUMENT_CATEGORIES.includes(input.category as PolicyDocumentCategory)
    ? (input.category as PolicyDocumentCategory)
    : 'SECURITY_POLICY';

  const { clauses, interpreterMode } = await mapInternalPolicyClauses(rawText, input.rules, {
    useLlm: input.useLlm,
    askJsonImpl: input.askJsonImpl,
  });

  return {
    id: input.id ?? `pol-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    name: input.name.trim().slice(0, 120),
    category,
    version: (input.version?.trim() || 'v1.0').slice(0, 40),
    fileName: (input.fileName?.trim() || `${input.name.trim().slice(0, 40)}.md`).slice(0, 160),
    rawText,
    sha256,
    interpreterMode,
    clauses,
    importedBy: input.actor,
    importedAt: nowIso,
    updatedAt: nowIso,
  };
}

/**
 * 임포트된 다중 사규 전체를 대상으로
 * 1) 사규 간/사규 내 충돌(모순·임계치 불일치·중복)
 * 2) 법령·외부 인증 기준 대비 미달 & 구법령 인용
 * 3) 전체 사규 통합 커버리지 및 누락 통제 (멀티 인증 영향도 순)
 * 4) 통합 사규 vs 현재 운영 현황 괴리(Drift)
 * 를 분석하고, 저장된 LLM 의미 분석 결과와 병합한다.
 */
export function analyzePolicyPortfolio(input: {
  documents: PolicyDocumentRecord[];
  posture: PostureSnapshot;
  latestRun: EvaluationRun | null;
  rules: EvaluationRule[];
  frameworkPacks: LoadedFrameworkPack[];
  llmReview?: PolicyPortfolioLlmReview | null;
  referenceDate?: Date;
}): PolicyPortfolioAnalysis {
  const referenceDate = input.referenceDate ?? new Date();
  const docs = input.documents;
  const documentSignature = computeDocumentsSignature(docs);
  const externalPacks = input.frameworkPacks.filter((p) => p.manifest.id !== 'internal-policy');

  // 1. 팩트별 조항 그룹핑 + 구법령 인용 스캔 + 커버된 규칙 합집합 수집
  const byFact = new Map<string, PolicyClauseRef[]>();
  const allPolicyRuleIds = new Set<string>();
  const outdatedReferences: OutdatedLawRefFinding[] = [];
  let totalClauses = 0;
  let mappedClauses = 0;

  for (const doc of docs) {
    for (const c of doc.clauses) {
      totalClauses += 1;
      if (c.condition || c.matchedRuleIds.length > 0) mappedClauses += 1;
      for (const rid of c.matchedRuleIds) allPolicyRuleIds.add(rid);

      if (c.condition) {
        const list = byFact.get(c.condition.fact) ?? [];
        list.push({
          documentId: doc.id,
          documentName: doc.name,
          clauseId: c.clauseId,
          title: c.title,
          text: c.text,
          condition: c.condition,
        });
        byFact.set(c.condition.fact, list);
      }

      for (const pat of OUTDATED_LAW_PATTERNS) {
        if (pat.pattern.test(c.text)) {
          outdatedReferences.push({
            documentId: doc.id,
            documentName: doc.name,
            clauseId: c.clauseId,
            title: c.title,
            code: pat.code,
            deprecatedTerm: pat.deprecatedTerm,
            replacement: pat.replacement,
            severity: pat.severity,
          });
        }
      }
    }
  }

  // 2. 사규 간 / 사규 내 충돌 & 중복 탐지
  const conflicts: PolicyConflictItem[] = [];
  for (const [factKey, refs] of byFact.entries()) {
    if (refs.length < 2) continue;
    const field = getFactField(factKey);
    const factLabel = field?.label ?? factKey;
    const exprSet = new Set(refs.map((r) => `${r.condition.op}:${JSON.stringify(r.condition.value)}`));
    const recommended = pickStrictestCondition(
      factKey,
      refs.map((r) => r.condition),
    );
    const uniqueDocs = new Set(refs.map((r) => r.documentId));

    if (exprSet.size > 1) {
      const boolVals = new Set(refs.filter((r) => typeof r.condition.value === 'boolean').map((r) => r.condition.value));
      const isDirect = boolVals.has(true) && boolVals.has(false);
      const docPairs = refs.map((r) => `[${r.documentName} ${r.clauseId}: ${r.condition.op} ${JSON.stringify(r.condition.value)}]`).join(' vs ');
      conflicts.push({
        id: `conf-${factKey}`,
        type: isDirect ? 'DIRECT_CONTRADICTION' : 'THRESHOLD_CONFLICT',
        severity: isDirect ? 'CRITICAL' : 'HIGH',
        factKey,
        factLabel,
        summary: isDirect
          ? `${factLabel}에 대해 상반된 의무/금지 규정이 충돌합니다: ${docPairs}`
          : `${factLabel} 기준값이 사규 간 서로 다릅니다: ${docPairs}`,
        recommendedCondition: recommended,
        resolutionGuide: `가장 엄격한 기준(${recommended.op} ${JSON.stringify(recommended.value)})으로 관련 사규를 통일하거나 상위 규정에 기준을 일원화하세요.`,
        clauses: refs,
      });
    } else if (uniqueDocs.size >= 2) {
      conflicts.push({
        id: `dup-${factKey}`,
        type: 'DUPLICATE_CLAUSE',
        severity: 'LOW',
        factKey,
        factLabel,
        summary: `${factLabel} 동일 기준(${recommended.op} ${JSON.stringify(recommended.value)})이 ${uniqueDocs.size}개 사규에 중복 명시되어 있습니다.`,
        recommendedCondition: recommended,
        resolutionGuide: '향후 개정 시 불일치가 생기지 않도록 대표 규정 1곳에만 수치를 두고 하위 지침은 참조하도록 정비하는 것을 권장합니다.',
        clauses: refs,
      });
    }
  }
  const confOrder = { CRITICAL: 0, HIGH: 1, LOW: 2 } as const;
  conflicts.sort((a, b) => confOrder[a.severity] - confOrder[b.severity]);

  // 3. 법령 · 외부 인증 기준 대비 미달(Deficit) 탐지
  const unifiedBaseline = computeUnifiedStrictestBaseline(externalPacks, input.rules, input.posture, referenceDate);
  const requiredByFact = new Map(unifiedBaseline.items.map((it) => [it.factKey, it]));
  const deficits: PolicyDeficitItem[] = [];

  for (const [factKey, refs] of byFact.entries()) {
    const req = requiredByFact.get(factKey);
    if (!req) continue;
    for (const ref of refs) {
      if (isWeakerThanRequired(ref.condition, req.strictestCondition)) {
        deficits.push({
          documentId: ref.documentId,
          documentName: ref.documentName,
          clauseId: ref.clauseId,
          title: ref.title,
          factKey,
          factLabel: req.label,
          policyCondition: ref.condition,
          requiredCondition: req.strictestCondition,
          drivingFrameworks: req.drivingFrameworks,
          reason: `사규 기준(${ref.condition.op} ${JSON.stringify(ref.condition.value)})이 ${req.drivingFrameworks.map((d) => d.shortName).join('·')} 요구 기준(${req.strictestCondition.op} ${JSON.stringify(req.strictestCondition.value)})에 미달합니다.`,
        });
      }
    }
  }

  // 4. 사규 전체 대비 누락 통제 (멀티 인증 영향도 우선 정렬)
  const impactMap = buildRuleFrameworkImpactMap(externalPacks, input.rules);
  const sevOrder: Record<string, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };
  const missingControls: PolicyMissingControl[] = input.rules
    .filter((r) => r.status === 'ACTIVE' && !allPolicyRuleIds.has(r.ruleId))
    .map((r) => ({
      ruleId: r.ruleId,
      ismspControlCode: r.ismspControlCode,
      domain: r.domain,
      title: r.title,
      severity: r.severity,
      impactedFrameworks: impactMap.get(r.ruleId) ?? [],
      suggestedAction: r.remediation.action,
    }))
    .sort((a, b) => {
      const s = (sevOrder[a.severity] ?? 9) - (sevOrder[b.severity] ?? 9);
      if (s !== 0) return s;
      return b.impactedFrameworks.length - a.impactedFrameworks.length;
    })
    .slice(0, 30);

  // 5. 통합 사규(최강 기준) vs 현재 실제 운영 현황 괴리(Drift)
  const realityDrift: PolicyRealityDriftItem[] = [];
  for (const [factKey, refs] of byFact.entries()) {
    const strictest = pickStrictestCondition(
      factKey,
      refs.map((r) => r.condition),
    );
    const evalRes = evaluateSingleCondition(strictest, input.posture, referenceDate);
    const field = getFactField(factKey);
    realityDrift.push({
      factKey,
      factLabel: field?.label ?? factKey,
      strictestPolicyCondition: strictest,
      sourceDocuments: Array.from(new Set(refs.map((r) => r.documentName))),
      status: evalRes.status,
      observedValue: evalRes.observedValue,
      observedSource: evalRes.observedSource,
      detail: evalRes.detail,
    });
  }
  const stOrder = { FAIL: 0, UNKNOWN: 1, PASS: 2 } as const;
  realityDrift.sort((a, b) => stOrder[a.status] - stOrder[b.status]);

  // 6. 외부 프레임워크별 통합 사규 커버리지
  const frameworkCoverage: FrameworkPolicyCoverage[] = externalPacks.map((pack) => {
    let coveredByPolicy = 0;
    for (const ctrl of pack.controls) {
      const ruleIds = pack.crosswalk
        ? pack.crosswalk[ctrl.code] ?? []
        : input.rules.filter((r) => r.ismspControlCode === ctrl.code).map((r) => r.ruleId);
      if (ruleIds.some((rid) => allPolicyRuleIds.has(rid))) coveredByPolicy += 1;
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

  const llmReview = input.llmReview ?? null;
  const llmReviewStale = Boolean(llmReview && llmReview.documentSignature !== documentSignature);

  return {
    analyzedAt: referenceDate.toISOString(),
    documentSignature,
    documents: docs.map((d) => ({
      id: d.id,
      name: d.name,
      category: d.category,
      version: d.version,
      fileName: d.fileName,
      interpreterMode: d.interpreterMode,
      clauseCount: d.clauses.length,
      mappedClauseCount: d.clauses.filter((c) => c.condition || c.matchedRuleIds.length > 0).length,
      importedBy: d.importedBy,
      updatedAt: d.updatedAt,
    })),
    summary: {
      totalDocuments: docs.length,
      totalClauses,
      mappedClauses,
      conflictCount: conflicts.filter((c) => c.type !== 'DUPLICATE_CLAUSE').length,
      duplicateCount: conflicts.filter((c) => c.type === 'DUPLICATE_CLAUSE').length,
      deficitCount: deficits.length,
      outdatedRefCount: outdatedReferences.length,
      missingControlCount: missingControls.length,
      realityFailCount: realityDrift.filter((r) => r.status === 'FAIL').length,
      realityUnknownCount: realityDrift.filter((r) => r.status === 'UNKNOWN').length,
      llmSemanticConflictCount: llmReview?.semanticConflicts.length ?? 0,
      llmAmbiguityCount: llmReview?.ambiguities.length ?? 0,
      llmSemanticGapCount: llmReview?.semanticGaps.length ?? 0,
    },
    conflicts,
    deficits,
    outdatedReferences,
    missingControls,
    realityDrift,
    frameworkCoverage,
    llmReview,
    llmReviewStale,
  };
}

// ---------------------------------------------------------------------------
// 5. LLM 기반 사규 심층 분석 (의미적 충돌 · 형의상학적 모호성 · 절차적 누락)
// ---------------------------------------------------------------------------

/**
 * Claude LLM API를 통해 다중 사규 전체의 의미적·절차적 충돌, 모호한 선언형 문구,
 * 법령/인증 대비 부족한 관리·운영 통제를 분석하고 구체적인 개정 초안을 생성한다.
 * - 전송 전 이메일·전화번호·내부 IP를 자동 마스킹(redactSensitivePolicyText)한다.
 * - 응답에서 인용된 문서명은 실제 임포트된 문서 목록으로 검증한다.
 */
export async function runLlmPolicyPortfolioReview(input: {
  documents: PolicyDocumentRecord[];
  rules: EvaluationRule[];
  frameworkPacks: LoadedFrameworkPack[];
  askJsonImpl?: typeof askClaudeJson;
  now?: Date;
}): Promise<PolicyPortfolioLlmReview> {
  const docs = input.documents;
  if (docs.length === 0) {
    throw new Error('분석할 사규 문서가 없습니다. 먼저 사규를 임포트하세요.');
  }

  const askFn = input.askJsonImpl ?? askClaudeJson;
  if (!input.askJsonImpl && !llmConfigured()) {
    throw new Error('Claude API 키(ANTHROPIC_API_KEY)가 설정되지 않았거나 LLM 기능이 꺼져 있습니다.');
  }

  const now = input.now ?? new Date();
  const validDocNames = new Set(docs.map((d) => d.name));

  // LLM에 전달할 마스킹된 사규 조항 요약 (대량 사규 대비 토큰 예산 관리)
  const docPayloads = docs.map((d) => ({
    documentName: d.name,
    category: POLICY_CATEGORY_LABELS[d.category] ?? d.category,
    version: d.version,
    clauses: d.clauses.slice(0, 80).map((c) => ({
      clauseId: c.clauseId,
      title: redactSensitivePolicyText(c.title),
      text: redactSensitivePolicyText(c.text).slice(0, 450),
    })),
  }));

  const targetFrameworks = input.frameworkPacks
    .filter((p) => p.manifest.id !== 'internal-policy')
    .map((p) => `${p.manifest.shortName} (${p.manifest.version})`);

  const keyControlCatalog = input.rules
    .filter((r) => r.status === 'ACTIVE' && (r.severity === 'CRITICAL' || r.severity === 'HIGH'))
    .slice(0, 45)
    .map((r) => `${r.ismspControlCode}: ${r.title}`);

  const systemPrompt = [
    '당신은 한국 기업의 정보보호·개인정보보호 사규(규정·지침·세칙)를 정밀 감사하는 ISMS-P / ISO 27001 / 개인정보보호법 수석 심사원입니다.',
    '여러 권의 사규 조항을 교차 검토하여, 단순 수치 비교 로직으로는 잡기 어려운 다음 3가지를 정밀하게 찾아내십시오:',
    '1. semanticConflicts: 사규 간 또는 사규 내 의미적·절차적·책임주체·예외규정·임계치 충돌 및 모순',
    '2. ambiguities: "적절한 조치", "합리적 수준", "지체 없이", "정기적으로"처럼 추상적·형의상학적 표현으로 인해 심사원이 구체적 이행 기준·주기·책임자를 지적할 수 있는 모호한 조항과 구체적 개정 문구',
    '3. semanticGaps: 대상 인증(ISMS-P·ISO 27001·SOC 2·PCI-DSS·전자금융규정) 및 국내 개인정보보호법 대비 사규 전체에서 누락되었거나 선언만 있고 이행 절차·증적 요건이 부족한 영역과 추가할 조문 초안',
    '',
    '반드시 제공된 documents 안의 실제 documentName과 clauseId만 인용하십시오. 없는 문서명이나 조항을 지어내지 마십시오.',
    '반드시 아래 JSON 스키마 객체 하나만 출력하십시오(설명·코드블록 금지):',
    '{"executiveSummary":"3문장 이내 종합 진단","semanticConflicts":[{"severity":"CRITICAL|HIGH|MEDIUM","category":"RESPONSIBILITY_CONFLICT|PROCEDURE_CONFLICT|EXCEPTION_CONFLICT|THRESHOLD_CONFLICT|TERMINOLOGY_CONFLICT","title":"...","description":"...","involvedClauses":[{"documentName":"...","clauseId":"POL-01","excerpt":"핵심 문구"}],"suggestedResolution":"구체적 통일 개정안"}],"ambiguities":[{"severity":"HIGH|MEDIUM|LOW","documentName":"...","clauseId":"POL-01","vagueExpression":"...","auditRisk":"심사 지적 위험","concreteRewrite":"심사 통과 가능한 구체적 개정 문구"}],"semanticGaps":[{"severity":"CRITICAL|HIGH|MEDIUM","targetControl":"ISMS-P 2.x.x 등","area":"영역명","gapDescription":"부족한 내용","draftClause":"사규에 추가할 조문 초안"}]}',
  ].join('\n');

  const userPrompt = JSON.stringify({
    targetFrameworks,
    keyControls: keyControlCatalog,
    documents: docPayloads,
  });

  const parsed = await askFn(systemPrompt, userPrompt, { maxTokens: 8000 });
  if (!parsed) {
    throw new Error('Claude LLM으로부터 유효한 JSON 분석 응답을 받지 못했습니다. 잠시 후 다시 시도하세요.');
  }

  const pickSev3 = (v: unknown): 'CRITICAL' | 'HIGH' | 'MEDIUM' => {
    const s = String(v ?? 'MEDIUM').toUpperCase();
    return s === 'CRITICAL' || s === 'HIGH' ? s : 'MEDIUM';
  };
  const pickSevAmb = (v: unknown): 'HIGH' | 'MEDIUM' | 'LOW' => {
    const s = String(v ?? 'MEDIUM').toUpperCase();
    return s === 'HIGH' || s === 'LOW' ? s : 'MEDIUM';
  };
  const VALID_CONFLICT_CATS = new Set([
    'RESPONSIBILITY_CONFLICT',
    'PROCEDURE_CONFLICT',
    'EXCEPTION_CONFLICT',
    'THRESHOLD_CONFLICT',
    'TERMINOLOGY_CONFLICT',
  ]);

  const rawConflicts = Array.isArray(parsed.semanticConflicts) ? parsed.semanticConflicts : [];
  const semanticConflicts: LlmSemanticConflict[] = rawConflicts
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    .map((c) => {
      const involvedRaw = Array.isArray(c.involvedClauses) ? c.involvedClauses : [];
      const involvedClauses = involvedRaw
        .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
        .map((ic) => ({
          documentName: String(ic.documentName ?? '').trim(),
          clauseId: String(ic.clauseId ?? '').trim(),
          excerpt: String(ic.excerpt ?? '').trim().slice(0, 240),
        }))
        .filter((ic) => ic.documentName && validDocNames.has(ic.documentName));
      const rawCat = String(c.category ?? 'PROCEDURE_CONFLICT').toUpperCase();
      return {
        severity: pickSev3(c.severity),
        category: (VALID_CONFLICT_CATS.has(rawCat) ? rawCat : 'PROCEDURE_CONFLICT') as LlmSemanticConflict['category'],
        title: String(c.title ?? '').trim().slice(0, 120),
        description: String(c.description ?? '').trim().slice(0, 600),
        involvedClauses,
        suggestedResolution: String(c.suggestedResolution ?? '').trim().slice(0, 500),
      };
    })
    .filter((c) => c.title && c.description);

  const rawAmbiguities = Array.isArray(parsed.ambiguities) ? parsed.ambiguities : [];
  const ambiguities: LlmAmbiguityFinding[] = rawAmbiguities
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    .map((a) => ({
      severity: pickSevAmb(a.severity),
      documentName: String(a.documentName ?? '').trim(),
      clauseId: String(a.clauseId ?? '').trim(),
      vagueExpression: String(a.vagueExpression ?? '').trim().slice(0, 200),
      auditRisk: String(a.auditRisk ?? '').trim().slice(0, 400),
      concreteRewrite: String(a.concreteRewrite ?? '').trim().slice(0, 500),
    }))
    .filter((a) => a.vagueExpression && validDocNames.has(a.documentName));

  const rawGaps = Array.isArray(parsed.semanticGaps) ? parsed.semanticGaps : [];
  const semanticGaps: LlmSemanticGap[] = rawGaps
    .filter((x): x is Record<string, unknown> => Boolean(x && typeof x === 'object'))
    .map((g) => ({
      severity: pickSev3(g.severity),
      targetControl: String(g.targetControl ?? '').trim().slice(0, 80),
      area: String(g.area ?? '').trim().slice(0, 80),
      gapDescription: String(g.gapDescription ?? '').trim().slice(0, 500),
      draftClause: String(g.draftClause ?? '').trim().slice(0, 600),
    }))
    .filter((g) => g.gapDescription);

  const executiveSummary =
    typeof parsed.executiveSummary === 'string' && parsed.executiveSummary.trim()
      ? parsed.executiveSummary.trim().slice(0, 800)
      : `임포트된 사규 ${docs.length}권(총 ${docs.reduce((n, d) => n + d.clauses.length, 0)}개 조항)에 대한 LLM 심층 검토가 완료되었습니다.`;

  return {
    id: `polrev-${now.getTime()}-${crypto.randomBytes(2).toString('hex')}`,
    analyzedAt: now.toISOString(),
    model: getRuntimeLlmSettings().model,
    documentSignature: computeDocumentsSignature(docs),
    documentCount: docs.length,
    clauseCount: docs.reduce((n, d) => n + d.clauses.length, 0),
    redacted: true,
    executiveSummary,
    semanticConflicts,
    ambiguities,
    semanticGaps,
  };
}

// ---------------------------------------------------------------------------
// 6. 통합 사규 포트폴리오 → internal-policy 팩 등록 & Markdown 보고서 생성
// ---------------------------------------------------------------------------

export function publishPortfolioFrameworkPack(
  documents: PolicyDocumentRecord[],
  frameworksDir = FRAMEWORKS_DIR,
): { packDir: string; controlCount: number; mappedRuleCount: number } {
  const packDir = path.join(frameworksDir, 'internal-policy');
  fs.mkdirSync(packDir, { recursive: true });

  const csvLines = ['code,name,domain'];
  const crosswalk: Record<string, string[]> = {};
  const conditions: Record<string, ConditionClause> = {};
  let mappedRuleCount = 0;
  let seq = 0;

  // 팩트별 최강 조건으로 통합하되, 출처 사규를 영역(domain)에 표시
  const byFact = new Map<string, { docs: Set<string>; clauses: MappedPolicyClause[] }>();
  const ruleOnlyClauses: Array<{ docName: string; clause: MappedPolicyClause }> = [];

  for (const doc of documents) {
    for (const c of doc.clauses) {
      if (c.condition) {
        const entry = byFact.get(c.condition.fact) ?? { docs: new Set(), clauses: [] };
        entry.docs.add(doc.name);
        entry.clauses.push(c);
        byFact.set(c.condition.fact, entry);
      } else if (c.matchedRuleIds.length > 0) {
        ruleOnlyClauses.push({ docName: doc.name, clause: c });
      }
    }
  }

  for (const [factKey, entry] of byFact.entries()) {
    seq += 1;
    const code = `POL-${String(seq).padStart(2, '0')}`;
    const strictest = pickStrictestCondition(
      factKey,
      entry.clauses.map((c) => c.condition!),
    );
    const field = getFactField(factKey);
    const title = (field?.label ?? entry.clauses[0].title).replace(/"/g, '""');
    csvLines.push(`${code},"${title}",통합 사규 기준선`);
    conditions[code] = strictest;
    const ruleIds = Array.from(new Set(entry.clauses.flatMap((c) => c.matchedRuleIds)));
    if (ruleIds.length > 0) {
      crosswalk[code] = ruleIds;
      mappedRuleCount += ruleIds.length;
    }
  }

  for (const item of ruleOnlyClauses) {
    seq += 1;
    const code = `POL-${String(seq).padStart(2, '0')}`;
    const safeName = `${item.docName} - ${item.clause.title}`.replace(/"/g, '""');
    csvLines.push(`${code},"${safeName}",통합 사규 기준선`);
    crosswalk[code] = Array.from(new Set(item.clause.matchedRuleIds));
    mappedRuleCount += crosswalk[code].length;
  }

  const manifest = {
    id: 'internal-policy',
    name: `통합 사내 사규 기준선 (${documents.length}개 규정)`,
    shortName: '사내 사규',
    version: new Date().toISOString().slice(0, 10),
    jurisdiction: 'INTERNAL',
    category: 'internal',
    description: `임포트된 사내 사규 ${documents.length}권의 최강 기준을 통합해 생성한 내부 컴플라이언스 기준선 팩`,
    controlsFile: 'controls.csv',
    crosswalkFile: 'crosswalk.json',
    conditionsFile: 'conditions.json',
    domains: ['통합 사규 기준선'],
  };

  fs.writeFileSync(path.join(packDir, 'framework.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf-8');
  fs.writeFileSync(path.join(packDir, 'controls.csv'), csvLines.join('\n') + '\n', 'utf-8');
  fs.writeFileSync(path.join(packDir, 'crosswalk.json'), JSON.stringify(crosswalk, null, 2) + '\n', 'utf-8');
  fs.writeFileSync(path.join(packDir, 'conditions.json'), JSON.stringify(conditions, null, 2) + '\n', 'utf-8');

  return { packDir, controlCount: seq, mappedRuleCount };
}

export function generatePolicyPortfolioMarkdownReport(
  portfolio: PolicyPortfolioAnalysis,
  provenance?: Provenance,
): string {
  const s = portfolio.summary;
  const lines: string[] = [];
  lines.push('# AuditPulse 다중 사규 통합 충돌 · 부족 · LLM 심층 분석 보고서');
  lines.push('');
  lines.push(`- **분석 시각**: ${portfolio.analyzedAt}`);
  lines.push(`- **대상 사규**: 총 ${s.totalDocuments}권 (${s.totalClauses}개 조항 · 정형 매핑 ${s.mappedClauses}개)`);
  lines.push(`- **자동 탐지 요약**: 정형 충돌 ${s.conflictCount}건 · 중복 ${s.duplicateCount}건 · 법령/인증 미달 ${s.deficitCount}건 · 구법령 인용 ${s.outdatedRefCount}건 · 누락 통제 ${s.missingControlCount}건 · 운영 괴리(FAIL) ${s.realityFailCount}건`);
  if (portfolio.llmReview) {
    lines.push(
      `- **LLM 심층 분석 (${portfolio.llmReview.model}, ${portfolio.llmReview.analyzedAt})**: 의미적 충돌 ${s.llmSemanticConflictCount}건 · 모호 표현 ${s.llmAmbiguityCount}건 · 의미적 누락 ${s.llmSemanticGapCount}건`,
    );
  }
  lines.push('');

  if (provenance) {
    lines.push('> **출처 요약**');
    for (const l of provenanceLines(provenance)) lines.push(`> - ${l}`);
    lines.push('');
  }

  lines.push('## 1. 임포트된 사규 목록');
  lines.push('');
  lines.push('| 사규명 | 분류 | 버전 | 파일명 | 조항 수 | 정형 매핑 | 해석 방식 |');
  lines.push('| --- | --- | --- | --- | ---: | ---: | --- |');
  for (const d of portfolio.documents) {
    lines.push(
      `| ${d.name} | ${POLICY_CATEGORY_LABELS[d.category]} | ${d.version} | ${d.fileName} | ${d.clauseCount} | ${d.mappedClauseCount} | ${d.interpreterMode} |`,
    );
  }
  lines.push('');

  if (portfolio.llmReview) {
    lines.push('## 2. LLM 심층 의미 분석 (사규 간 모순 · 모호 표현 · 절차적 누락)');
    lines.push('');
    lines.push(`> ${portfolio.llmReview.executiveSummary}`);
    lines.push('');
    if (portfolio.llmReview.semanticConflicts.length > 0) {
      lines.push('### 2.1 의미적 · 책임 · 절차 충돌');
      lines.push('');
      for (const c of portfolio.llmReview.semanticConflicts) {
        lines.push(`- **[${c.severity} · ${c.category}] ${c.title}**: ${c.description}`);
        for (const ic of c.involvedClauses) {
          lines.push(`  - 인용: \`${ic.documentName} ${ic.clauseId}\` — "${ic.excerpt}"`);
        }
        lines.push(`  - **개정 권고**: ${c.suggestedResolution}`);
      }
      lines.push('');
    }
    if (portfolio.llmReview.ambiguities.length > 0) {
      lines.push('### 2.2 추상적 · 모호한 조항 (심사 지적 위험)');
      lines.push('');
      for (const a of portfolio.llmReview.ambiguities) {
        lines.push(`- **[${a.severity}] \`${a.documentName} ${a.clauseId}\` — "${a.vagueExpression}"**`);
        lines.push(`  - 심사 위험: ${a.auditRisk}`);
        lines.push(`  - **구체적 개정 문구 제안**: ${a.concreteRewrite}`);
      }
      lines.push('');
    }
    if (portfolio.llmReview.semanticGaps.length > 0) {
      lines.push('### 2.3 법령 · 인증 대비 의미적 부족 및 조문 초안');
      lines.push('');
      for (const g of portfolio.llmReview.semanticGaps) {
        lines.push(`- **[${g.severity}] ${g.targetControl} (${g.area})**: ${g.gapDescription}`);
        lines.push(`  - **신설 조문 초안**: ${g.draftClause}`);
      }
      lines.push('');
    }
  }

  lines.push('## 3. 정형 기준 충돌 및 중복 (결정론적 대조)');
  lines.push('');
  if (portfolio.conflicts.length === 0) {
    lines.push('- 정형 기준 충돌이 감지되지 않았습니다.');
  } else {
    for (const c of portfolio.conflicts) {
      lines.push(`- **[${c.severity} · ${c.type}] ${c.factLabel}**: ${c.summary}`);
      lines.push(`  - 통일 권고: ${c.resolutionGuide}`);
    }
  }
  lines.push('');

  lines.push('## 4. 법령 · 인증 기준 미달 및 구법령 인용');
  lines.push('');
  for (const d of portfolio.deficits) {
    lines.push(`- **[미달] \`${d.documentName} ${d.clauseId}\`**: ${d.reason}`);
  }
  for (const o of portfolio.outdatedReferences) {
    lines.push(`- **[구법령 · ${o.severity}] \`${o.documentName} ${o.clauseId}\` (${o.deprecatedTerm})**: ${o.replacement}`);
  }
  if (portfolio.deficits.length === 0 && portfolio.outdatedReferences.length === 0) {
    lines.push('- 탐지된 임계치 미달 또는 구법령 인용이 없습니다.');
  }
  lines.push('');

  lines.push('## 5. 사규 전체 대비 누락된 주요 통제 (멀티 인증 영향 순)');
  lines.push('');
  lines.push('| 통제코드 | 심각도 | 누락 통제항목 | 동시 영향 인증 | 보강 가이드 |');
  lines.push('| --- | --- | --- | --- | --- |');
  for (const m of portfolio.missingControls.slice(0, 20)) {
    const fws = m.impactedFrameworks.map((f) => f.shortName).join(', ') || '-';
    lines.push(`| ${m.ismspControlCode} | ${m.severity} | ${m.title} | ${fws} | ${m.suggestedAction} |`);
  }
  lines.push('');

  return lines.join('\n');
}
