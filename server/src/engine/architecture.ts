import crypto from 'node:crypto';
import type {
  ArchitectureComponent,
  ArchitectureComponentRole,
  ArchitectureDataFlow,
  ArchitectureExternalVendor,
  ArchitectureNetworkZone,
  ArchitectureRequestRecord,
  ArchitectureSubmission,
  DataFlowLegalBasis,
} from '../types.js';
import { provenanceLines, type Provenance } from './provenance.js';

export const ARCHITECTURE_NETWORK_ZONES: readonly ArchitectureNetworkZone[] = [
  'PUBLIC_DMZ',
  'PRIVATE_VPC',
  'INTERNAL_CORP',
  'HYBRID',
];

export const ARCHITECTURE_COMPONENT_ROLES: readonly ArchitectureComponentRole[] = [
  'WEB',
  'API',
  'DB',
  'CACHE',
  'QUEUE',
  'STORAGE',
  'BATCH',
  'OTHER',
];

export const DATA_FLOW_LEGAL_BASES: readonly DataFlowLegalBasis[] = [
  'CONSENT',
  'CONTRACT',
  'LEGAL_OBLIGATION',
  'ENTRUSTMENT',
  'THIRD_PARTY',
  'NONE',
];

export function validateArchitectureRequestInput(raw: unknown):
  | {
      ok: true;
      value: {
        title: string;
        domainTeam: string;
        owner: string;
        dueDate: string;
        targetFrameworks: string[];
        targetSystemIds: string[];
        requestNote: string;
      };
    }
  | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: '요청 본문이 올바르지 않습니다.' };
  }
  const body = raw as Record<string, unknown>;
  const title = typeof body.title === 'string' ? body.title.trim().slice(0, 120) : '';
  const domainTeam = typeof body.domainTeam === 'string' ? body.domainTeam.trim().slice(0, 80) : '';
  const owner = typeof body.owner === 'string' ? body.owner.trim().slice(0, 80) : '';
  const dueDate = typeof body.dueDate === 'string' ? body.dueDate.trim() : '';

  if (title.length < 2) return { ok: false, message: '요청 제목은 2자 이상이어야 합니다.' };
  if (domainTeam.length < 2) return { ok: false, message: '대상 도메인팀명은 2자 이상이어야 합니다.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) {
    return { ok: false, message: '제출 기한(dueDate)은 YYYY-MM-DD 형식이어야 합니다.' };
  }

  const targetFrameworks = Array.isArray(body.targetFrameworks)
    ? Array.from(new Set(body.targetFrameworks.map((x) => String(x).trim()).filter(Boolean))).slice(0, 12)
    : ['isms-p'];
  const targetSystemIds = Array.isArray(body.targetSystemIds)
    ? Array.from(new Set(body.targetSystemIds.map((x) => String(x).trim()).filter(Boolean))).slice(0, 30)
    : [];
  const requestNote = typeof body.requestNote === 'string' ? body.requestNote.trim().slice(0, 600) : '';

  return {
    ok: true,
    value: {
      title,
      domainTeam,
      owner: owner || `${domainTeam} 담당자`,
      dueDate,
      targetFrameworks: targetFrameworks.length > 0 ? targetFrameworks : ['isms-p'],
      targetSystemIds,
      requestNote,
    },
  };
}

function clampCia(v: unknown): 1 | 2 | 3 {
  const n = Number(v);
  if (n >= 3) return 3;
  if (n <= 1) return 1;
  return 2;
}

export function validateArchitectureSubmission(
  raw: unknown,
  actor: string,
  nowIso = new Date().toISOString(),
): { ok: true; value: ArchitectureSubmission } | { ok: false; message: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: '제출 데이터 형식이 올바르지 않습니다.' };
  }
  const body = raw as Record<string, unknown>;
  const serviceName = typeof body.serviceName === 'string' ? body.serviceName.trim().slice(0, 100) : '';
  if (serviceName.length < 2) {
    return { ok: false, message: '서비스/도메인명(serviceName)은 2자 이상 입력해야 합니다.' };
  }

  const inCertificationScope = body.inCertificationScope !== false;
  const rawZone = String(body.networkZone ?? 'PRIVATE_VPC').toUpperCase() as ArchitectureNetworkZone;
  const networkZone: ArchitectureNetworkZone = ARCHITECTURE_NETWORK_ZONES.includes(rawZone) ? rawZone : 'PRIVATE_VPC';

  const rawCia = (body.ciaRating && typeof body.ciaRating === 'object' ? body.ciaRating : {}) as Record<string, unknown>;
  const ciaRating = {
    confidentiality: clampCia(rawCia.confidentiality ?? 2),
    integrity: clampCia(rawCia.integrity ?? 2),
    availability: clampCia(rawCia.availability ?? 2),
  };

  const components: ArchitectureComponent[] = [];
  if (Array.isArray(body.components)) {
    for (const item of body.components.slice(0, 40)) {
      if (!item || typeof item !== 'object') continue;
      const c = item as Record<string, unknown>;
      const name = typeof c.name === 'string' ? c.name.trim().slice(0, 80) : '';
      if (!name) continue;
      const rawRole = String(c.role ?? 'OTHER').toUpperCase() as ArchitectureComponentRole;
      components.push({
        name,
        role: ARCHITECTURE_COMPONENT_ROLES.includes(rawRole) ? rawRole : 'OTHER',
        techStack: typeof c.techStack === 'string' ? c.techStack.trim().slice(0, 80) : '',
        storesPersonalData: Boolean(c.storesPersonalData),
        encryptedAtRest: Boolean(c.encryptedAtRest),
      });
    }
  }
  if (components.length === 0) {
    return { ok: false, message: '최소 1개 이상의 서비스 구성요소(components)를 입력해 주세요.' };
  }

  const dataFlows: ArchitectureDataFlow[] = [];
  if (Array.isArray(body.dataFlows)) {
    for (const item of body.dataFlows.slice(0, 60)) {
      if (!item || typeof item !== 'object') continue;
      const f = item as Record<string, unknown>;
      const source = typeof f.source === 'string' ? f.source.trim().slice(0, 80) : '';
      const target = typeof f.target === 'string' ? f.target.trim().slice(0, 80) : '';
      if (!source || !target) continue;
      const rawBasis = String(f.legalBasis ?? 'NONE').toUpperCase() as DataFlowLegalBasis;
      const dataTypes = Array.isArray(f.dataTypes)
        ? f.dataTypes.map((x) => String(x).trim().slice(0, 40)).filter(Boolean).slice(0, 10)
        : typeof f.dataTypes === 'string'
          ? f.dataTypes
              .split(',')
              .map((x) => x.trim().slice(0, 40))
              .filter(Boolean)
              .slice(0, 10)
          : [];
      dataFlows.push({
        source,
        target,
        protocol: typeof f.protocol === 'string' && f.protocol.trim() ? f.protocol.trim().slice(0, 40) : 'HTTPS/TLS',
        dataTypes,
        containsPersonalData: Boolean(f.containsPersonalData),
        legalBasis: DATA_FLOW_LEGAL_BASES.includes(rawBasis) ? rawBasis : 'NONE',
        crossBorder: Boolean(f.crossBorder),
        retentionPeriod: typeof f.retentionPeriod === 'string' ? f.retentionPeriod.trim().slice(0, 60) : '',
      });
    }
  }

  const externalVendors: ArchitectureExternalVendor[] = [];
  if (Array.isArray(body.externalVendors)) {
    for (const item of body.externalVendors.slice(0, 30)) {
      if (!item || typeof item !== 'object') continue;
      const v = item as Record<string, unknown>;
      const vendorName = typeof v.vendorName === 'string' ? v.vendorName.trim().slice(0, 80) : '';
      if (!vendorName) continue;
      externalVendors.push({
        vendorName,
        purpose: typeof v.purpose === 'string' ? v.purpose.trim().slice(0, 120) : '',
        dataShared: typeof v.dataShared === 'string' ? v.dataShared.trim().slice(0, 120) : '',
        contractReviewed: Boolean(v.contractReviewed),
        crossBorderCountry: typeof v.crossBorderCountry === 'string' ? v.crossBorderCountry.trim().slice(0, 60) : '',
      });
    }
  }

  const diagramNotes = typeof body.diagramNotes === 'string' ? body.diagramNotes.trim().slice(0, 1000) : '';

  return {
    ok: true,
    value: {
      serviceName,
      inCertificationScope,
      networkZone,
      ciaRating,
      components,
      dataFlows,
      externalVendors,
      diagramNotes,
      submittedBy: actor,
      submittedAt: nowIso,
    },
  };
}

export function createArchitectureRequestRecord(
  input: {
    title: string;
    domainTeam: string;
    owner: string;
    dueDate: string;
    targetFrameworks: string[];
    targetSystemIds: string[];
    requestNote: string;
  },
  actor: string,
  nowIso = new Date().toISOString(),
): ArchitectureRequestRecord {
  return {
    id: `arch-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
    ...input,
    status: 'REQUESTED',
    requestedBy: actor,
    requestedAt: nowIso,
    updatedAt: nowIso,
    submission: null,
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: null,
  };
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

function sanitizeMermaidId(raw: string): string {
  const hash = crypto.createHash('sha1').update(raw).digest('hex').slice(0, 6);
  const ascii = raw.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 18);
  return `n_${ascii || 'node'}_${hash}`;
}

function escapeMermaidLabel(raw: string): string {
  return raw.replace(/"/g, "'").replace(/[\r\n]+/g, ' ');
}

/**
 * 도메인팀들이 제출·승인한 아키텍처 및 개인정보 흐름 명세서를 전사 통합 현황으로 취합한다.
 */
export function buildArchitectureAggregation(
  requests: ArchitectureRequestRecord[],
  now = new Date(),
): ArchitectureAggregationReport {
  const todayIso = now.toISOString().slice(0, 10);
  const requestedCount = requests.filter((r) => r.status === 'REQUESTED').length;
  const submittedCount = requests.filter((r) => r.status === 'SUBMITTED').length;
  const changesRequestedCount = requests.filter((r) => r.status === 'CHANGES_REQUESTED').length;
  const approvedCount = requests.filter((r) => r.status === 'APPROVED').length;
  const overdueCount = requests.filter(
    (r) => (r.status === 'REQUESTED' || r.status === 'CHANGES_REQUESTED') && r.dueDate < todayIso,
  ).length;
  const respondedCount = requests.filter((r) => r.submission !== null).length;

  const components: ArchitectureAggregationReport['components'] = [];
  const dataFlows: ArchitectureAggregationReport['dataFlows'] = [];
  const externalVendors: ArchitectureAggregationReport['externalVendors'] = [];
  let scopedServiceCount = 0;

  const mermaidLines: string[] = ['flowchart LR'];
  const nodeIds = new Map<string, string>();

  const ensureNodeId = (scopeKey: string, label: string): string => {
    const key = `${scopeKey}::${label}`;
    const existing = nodeIds.get(key);
    if (existing) return existing;
    const id = sanitizeMermaidId(key);
    nodeIds.set(key, id);
    return id;
  };

  for (const req of requests) {
    const sub = req.submission;
    if (!sub) continue;
    if (sub.inCertificationScope) scopedServiceCount += 1;

    const sgId = sanitizeMermaidId(`sg_${req.id}`);
    const scopeTag = sub.inCertificationScope ? '인증범위' : '범위외';
    mermaidLines.push(
      `  subgraph ${sgId}["${escapeMermaidLabel(`${req.domainTeam} · ${sub.serviceName} (${scopeTag}, ${req.status})`)}"]`,
    );

    for (const c of sub.components) {
      components.push({
        ...c,
        requestId: req.id,
        domainTeam: req.domainTeam,
        serviceName: sub.serviceName,
        status: req.status,
      });
      const nid = ensureNodeId(req.id, c.name);
      const piiMark = c.storesPersonalData ? (c.encryptedAtRest ? ' [PII·암호화]' : ' [PII·미암호화!]') : '';
      mermaidLines.push(`    ${nid}["${escapeMermaidLabel(`${c.name} (${c.role})${piiMark}`)}"]`);
    }
    mermaidLines.push('  end');

    for (const f of sub.dataFlows) {
      dataFlows.push({
        ...f,
        requestId: req.id,
        domainTeam: req.domainTeam,
        serviceName: sub.serviceName,
        status: req.status,
      });
      const srcId = ensureNodeId(req.id, f.source);
      const dstId = ensureNodeId(req.id, f.target);
      if (!sub.components.some((c) => c.name === f.source)) {
        mermaidLines.push(`  ${srcId}["${escapeMermaidLabel(f.source)}"]`);
      }
      if (!sub.components.some((c) => c.name === f.target)) {
        mermaidLines.push(`  ${dstId}["${escapeMermaidLabel(f.target)}"]`);
      }
      const tags = [f.protocol, f.containsPersonalData ? 'PII' : '', f.crossBorder ? '국외이전' : ''].filter(Boolean);
      mermaidLines.push(`  ${srcId} -->|"${escapeMermaidLabel(tags.join(' · '))}"| ${dstId}`);
    }

    for (const v of sub.externalVendors) {
      externalVendors.push({
        ...v,
        requestId: req.id,
        domainTeam: req.domainTeam,
        serviceName: sub.serviceName,
        status: req.status,
      });
    }
  }

  if (mermaidLines.length === 1) {
    mermaidLines.push('  empty["도메인팀에서 제출된 아키텍처 명세가 아직 없습니다"]');
  }

  const piiComponents = components.filter((c) => c.storesPersonalData).length;
  const unencryptedPiiComponents = components.filter((c) => c.storesPersonalData && !c.encryptedAtRest).length;
  const piiFlows = dataFlows.filter((f) => f.containsPersonalData).length;
  const crossBorderFlows = dataFlows.filter((f) => f.crossBorder).length;
  const unreviewedVendorContracts = externalVendors.filter((v) => !v.contractReviewed).length;

  const alerts: string[] = [];
  if (overdueCount > 0) alerts.push(`제출 기한이 초과된 도메인팀 요청이 ${overdueCount}건 있습니다.`);
  if (unencryptedPiiComponents > 0) {
    alerts.push(`개인정보를 저장하지만 저장 암호화가 미적용으로 보고된 구성요소가 ${unencryptedPiiComponents}건 있습니다.`);
  }
  if (crossBorderFlows > 0) {
    alerts.push(`개인정보 국외 이전이 포함된 데이터 흐름이 ${crossBorderFlows}건 식별되었습니다(국외이전 고지·동의 확인 필요).`);
  }
  if (unreviewedVendorContracts > 0) {
    alerts.push(`보안 조항·위탁 계약 검토가 완료되지 않은 외부 수탁사가 ${unreviewedVendorContracts}건 있습니다.`);
  }

  const totalRequests = requests.length;
  const responseRate = totalRequests > 0 ? Math.round((respondedCount / totalRequests) * 1000) / 10 : 0;
  const approvalRate = totalRequests > 0 ? Math.round((approvedCount / totalRequests) * 1000) / 10 : 0;

  return {
    generatedAt: now.toISOString(),
    summary: {
      totalRequests,
      requestedCount,
      submittedCount,
      changesRequestedCount,
      approvedCount,
      overdueCount,
      responseRate,
      approvalRate,
      scopedServiceCount,
      totalComponents: components.length,
      piiComponents,
      unencryptedPiiComponents,
      totalDataFlows: dataFlows.length,
      piiFlows,
      crossBorderFlows,
      totalVendors: externalVendors.length,
      unreviewedVendorContracts,
    },
    alerts,
    components,
    dataFlows,
    externalVendors,
    mermaidDiagram: mermaidLines.join('\n'),
  };
}

export function generateArchitectureMarkdownReport(
  agg: ArchitectureAggregationReport,
  requests: ArchitectureRequestRecord[],
  provenance?: Provenance,
): string {
  const s = agg.summary;
  const lines: string[] = [];
  lines.push('# AuditPulse 전사 아키텍처 · 개인정보 흐름 취합 보고서');
  lines.push('');
  lines.push(`- **생성 시각**: ${agg.generatedAt}`);
  lines.push(`- **취합 현황**: 총 ${s.totalRequests}건 요청 · 응답률 **${s.responseRate}%** · 승인률 **${s.approvalRate}%** (승인 ${s.approvedCount} / 검토대기 ${s.submittedCount} / 보완요청 ${s.changesRequestedCount} / 미제출 ${s.requestedCount} · 기한초과 ${s.overdueCount})`);
  lines.push(`- **자산 · 흐름 집계**: 인증범위 서비스 ${s.scopedServiceCount}개 · 구성요소 ${s.totalComponents}개(PII ${s.piiComponents}, 미암호화 ${s.unencryptedPiiComponents}) · 데이터 흐름 ${s.totalDataFlows}건(PII ${s.piiFlows}, 국외이전 ${s.crossBorderFlows}) · 외부 수탁사 ${s.totalVendors}곳`);
  lines.push('');

  if (provenance) {
    lines.push('> **출처 요약**');
    for (const l of provenanceLines(provenance)) lines.push(`> - ${l}`);
    lines.push('');
  }

  if (agg.alerts.length > 0) {
    lines.push('## 주의 및 즉시 확인 사항');
    lines.push('');
    for (const a of agg.alerts) lines.push(`- ⚠️ ${a}`);
    lines.push('');
  }

  lines.push('## 1. 도메인팀별 제출 및 승인 현황');
  lines.push('');
  lines.push('| 도메인팀 | 요청명 | 담당자 | 기한 | 대상 인증 | 상태 | 서비스명 | CIA (C/I/A) |');
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
  for (const r of requests) {
    const cia = r.submission
      ? `${r.submission.ciaRating.confidentiality}/${r.submission.ciaRating.integrity}/${r.submission.ciaRating.availability}`
      : '-';
    lines.push(
      `| ${r.domainTeam} | ${r.title} | ${r.owner} | ${r.dueDate} | ${r.targetFrameworks.join(', ')} | **${r.status}** | ${r.submission?.serviceName ?? '-'} | ${cia} |`,
    );
  }
  lines.push('');

  lines.push('## 2. 취합 아키텍처 및 데이터 흐름도 (Mermaid)');
  lines.push('');
  lines.push('```mermaid');
  lines.push(agg.mermaidDiagram);
  lines.push('```');
  lines.push('');

  lines.push('## 3. 개인정보 · 데이터 흐름 명세');
  lines.push('');
  lines.push('| 도메인팀 | 서비스 | 출발 | 도착 | 프로토콜 | 데이터 유형 | PII | 법적 근거 | 국외이전 | 보유기간 |');
  lines.push('| --- | --- | --- | --- | --- | --- | :---: | --- | :---: | --- |');
  for (const f of agg.dataFlows) {
    lines.push(
      `| ${f.domainTeam} | ${f.serviceName} | ${f.source} | ${f.target} | ${f.protocol} | ${f.dataTypes.join(', ') || '-'} | ${f.containsPersonalData ? 'Y' : 'N'} | ${f.legalBasis} | ${f.crossBorder ? 'Y' : 'N'} | ${f.retentionPeriod || '-'} |`,
    );
  }
  lines.push('');

  lines.push('## 4. 외부 연동 · 수탁사 통합 대장');
  lines.push('');
  lines.push('| 도메인팀 | 서비스 | 외부 수탁사 | 연동 목적 | 공유 데이터 | 보안계약 검토 | 국외 이전 국가 |');
  lines.push('| --- | --- | --- | --- | --- | :---: | --- |');
  for (const v of agg.externalVendors) {
    lines.push(
      `| ${v.domainTeam} | ${v.serviceName} | ${v.vendorName} | ${v.purpose || '-'} | ${v.dataShared || '-'} | ${v.contractReviewed ? '완료' : '미완료'} | ${v.crossBorderCountry || '국내'} |`,
    );
  }
  lines.push('');

  return lines.join('\n');
}
