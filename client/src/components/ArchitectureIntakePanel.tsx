import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ClipboardCheck,
  Copy,
  Download,
  GitBranch,
  Plus,
  Send,
  Trash2,
  XCircle,
} from 'lucide-react';
import { api } from '../api';
import type {
  ArchitectureComponent,
  ArchitectureComponentRole,
  ArchitectureDataFlow,
  ArchitectureExternalVendor,
  ArchitectureNetworkZone,
  ArchitectureOverviewResponse,
  ArchitectureRequestRecord,
  ArchitectureRequestStatus,
  DataFlowLegalBasis,
  FrameworkPackOverview,
} from '../types';

interface ArchitectureIntakePanelProps {
  frameworks: FrameworkPackOverview[];
  actorRole?: string;
  onUpdated?: () => Promise<void>;
}

const STATUS_BADGE: Record<ArchitectureRequestStatus, { label: string; cls: string }> = {
  REQUESTED: { label: '미제출', cls: 'badge-unknown' },
  SUBMITTED: { label: '검토 대기', cls: 'badge-warn' },
  CHANGES_REQUESTED: { label: '보완 요청', cls: 'badge-fail' },
  APPROVED: { label: '승인 완료', cls: 'badge-pass' },
};

const NETWORK_ZONE_LABELS: Record<ArchitectureNetworkZone, string> = {
  PUBLIC_DMZ: '대외망 / DMZ',
  PRIVATE_VPC: '프라이빗 VPC',
  INTERNAL_CORP: '사내 내부망',
  HYBRID: '하이브리드 (클라우드+온프렘)',
};

const LEGAL_BASIS_LABELS: Record<DataFlowLegalBasis, string> = {
  CONSENT: '정보주체 동의',
  CONTRACT: '계약 체결·이행',
  LEGAL_OBLIGATION: '법령상 의무',
  ENTRUSTMENT: '처리 위탁',
  THIRD_PARTY: '제3자 제공',
  NONE: '해당없음',
};

const EMPTY_COMPONENT: ArchitectureComponent = {
  name: '',
  role: 'API',
  techStack: '',
  storesPersonalData: false,
  encryptedAtRest: true,
};

const EMPTY_FLOW: ArchitectureDataFlow = {
  source: '',
  target: '',
  protocol: 'HTTPS/TLS 1.3',
  dataTypes: [],
  containsPersonalData: true,
  legalBasis: 'CONTRACT',
  crossBorder: false,
  retentionPeriod: '회원 탈퇴 시까지',
};

const EMPTY_VENDOR: ArchitectureExternalVendor = {
  vendorName: '',
  purpose: '',
  dataShared: '',
  contractReviewed: false,
  crossBorderCountry: '',
};

function defaultDueDate(daysAhead = 14): string {
  return new Date(Date.now() + daysAhead * 86400000).toISOString().slice(0, 10);
}

export const ArchitectureIntakePanel: React.FC<ArchitectureIntakePanelProps> = ({
  frameworks,
  actorRole = 'SYSTEM_ADMIN',
  onUpdated,
}) => {
  const [data, setData] = useState<ArchitectureOverviewResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [aggTab, setAggTab] = useState<'flows' | 'vendors' | 'components' | 'mermaid'>('flows');

  // 보안팀 요청 발행 폼
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [reqTitle, setReqTitle] = useState('');
  const [reqTeam, setReqTeam] = useState('');
  const [reqOwner, setReqOwner] = useState('');
  const [reqDueDate, setReqDueDate] = useState(defaultDueDate(14));
  const [reqFrameworks, setReqFrameworks] = useState<string[]>(['isms-p']);
  const [reqNote, setReqNote] = useState('');

  // 도메인팀 아키텍처 제출 모달/패널 상태
  const [submittingReq, setSubmittingReq] = useState<ArchitectureRequestRecord | null>(null);
  const [serviceName, setServiceName] = useState('');
  const [inScope, setInScope] = useState(true);
  const [networkZone, setNetworkZone] = useState<ArchitectureNetworkZone>('PRIVATE_VPC');
  const [ciaC, setCiaC] = useState<1 | 2 | 3>(3);
  const [ciaI, setCiaI] = useState<1 | 2 | 3>(3);
  const [ciaA, setCiaA] = useState<1 | 2 | 3>(2);
  const [components, setComponents] = useState<ArchitectureComponent[]>([{ ...EMPTY_COMPONENT }]);
  const [dataFlows, setDataFlows] = useState<ArchitectureDataFlow[]>([]);
  const [vendors, setVendors] = useState<ArchitectureExternalVendor[]>([]);
  const [diagramNotes, setDiagramNotes] = useState('');

  // 보안팀 검토 메모
  const [reviewNotes, setReviewNotes] = useState<Record<string, string>>({});

  const isComplianceAdmin = actorRole === 'SYSTEM_ADMIN' || actorRole === 'COMPLIANCE_ADMIN';
  const canSubmit = actorRole !== 'AUDITOR';

  const load = useCallback(async () => {
    const res = await api.getArchitectureRequests();
    setData(res);
  }, []);

  useEffect(() => {
    load().catch((e) => setError((e as Error).message));
  }, [load]);

  const openSubmitForm = (req: ArchitectureRequestRecord) => {
    setSubmittingReq(req);
    setError(null);
    setNotice(null);
    if (req.submission) {
      setServiceName(req.submission.serviceName);
      setInScope(req.submission.inCertificationScope);
      setNetworkZone(req.submission.networkZone);
      setCiaC(req.submission.ciaRating.confidentiality);
      setCiaI(req.submission.ciaRating.integrity);
      setCiaA(req.submission.ciaRating.availability);
      setComponents(req.submission.components.length > 0 ? req.submission.components : [{ ...EMPTY_COMPONENT }]);
      setDataFlows(req.submission.dataFlows);
      setVendors(req.submission.externalVendors);
      setDiagramNotes(req.submission.diagramNotes);
    } else {
      setServiceName(`${req.domainTeam} 서비스`);
      setInScope(true);
      setNetworkZone('PRIVATE_VPC');
      setCiaC(3);
      setCiaI(3);
      setCiaA(2);
      setComponents([{ ...EMPTY_COMPONENT }]);
      setDataFlows([]);
      setVendors([]);
      setDiagramNotes('');
    }
  };

  const fillSampleSubmission = () => {
    setServiceName('결제 · 정산 플랫폼');
    setInScope(true);
    setNetworkZone('HYBRID');
    setCiaC(3);
    setCiaI(3);
    setCiaA(3);
    setComponents([
      { name: 'Checkout Web', role: 'WEB', techStack: 'React / CloudFront', storesPersonalData: false, encryptedAtRest: true },
      { name: 'Billing API', role: 'API', techStack: 'Node.js / EKS', storesPersonalData: false, encryptedAtRest: true },
      { name: 'Billing RDS', role: 'DB', techStack: 'PostgreSQL 16 (RDS)', storesPersonalData: true, encryptedAtRest: true },
    ]);
    setDataFlows([
      {
        source: 'Checkout Web',
        target: 'Billing API',
        protocol: 'HTTPS/TLS 1.3',
        dataTypes: ['이름', '휴대전화', '결제토큰'],
        containsPersonalData: true,
        legalBasis: 'CONTRACT',
        crossBorder: false,
        retentionPeriod: '전자상거래법 5년',
      },
      {
        source: 'Billing API',
        target: 'Billing RDS',
        protocol: 'PostgreSQL TLS',
        dataTypes: ['주문내역', '마스킹된 결제정보'],
        containsPersonalData: true,
        legalBasis: 'LEGAL_OBLIGATION',
        crossBorder: false,
        retentionPeriod: '5년',
      },
      {
        source: 'Billing API',
        target: 'PG 결제대행사',
        protocol: 'HTTPS/TLS 1.3',
        dataTypes: ['결제요청정보'],
        containsPersonalData: true,
        legalBasis: 'ENTRUSTMENT',
        crossBorder: false,
        retentionPeriod: '위탁 계약 종료 시 파기',
      },
    ]);
    setVendors([
      {
        vendorName: 'OO페이먼츠 (PG)',
        purpose: '신용카드·간편결제 승인 및 정산 대행',
        dataShared: '성명, 연락처, 결제 승인정보',
        contractReviewed: true,
        crossBorderCountry: '',
      },
    ]);
    setDiagramNotes('카드번호(PAN)는 자체 저장하지 않고 PG 토큰화 방식을 사용합니다.');
  };

  const handleCreateRequest = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createArchitectureRequest({
        title: reqTitle,
        domainTeam: reqTeam,
        owner: reqOwner,
        dueDate: reqDueDate,
        targetFrameworks: reqFrameworks,
        requestNote: reqNote,
      });
      setData({ requests: res.requests, aggregation: res.aggregation });
      setShowCreateForm(false);
      setReqTitle('');
      setReqTeam('');
      setReqOwner('');
      setReqNote('');
      setNotice(`도메인팀(${res.request.domainTeam})에 아키텍처·데이터 흐름 확인 요청을 발행했습니다.`);
      await onUpdated?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleCreateSampleRequest = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.createArchitectureRequest({
        title: '결제 · 정산 도메인 아키텍처 및 개인정보 흐름 확인',
        domainTeam: '결제플랫폼팀',
        owner: '김결제 (결제플랫폼팀)',
        dueDate: defaultDueDate(14),
        targetFrameworks: ['isms-p', 'iso27001', 'pci-dss'],
        requestNote: '인증 심사 범위 획정 및 개인정보 흐름도 최신화를 위해 구성요소·외부 수탁사 현황을 제출해 주세요.',
      });
      setData({ requests: res.requests, aggregation: res.aggregation });
      setNotice('샘플 아키텍처 확인 요청을 생성했습니다. "아키텍처 제출"을 눌러 도메인팀 입력 흐름을 테스트해 보세요.');
      await onUpdated?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleSubmitArchitecture = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!submittingReq) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.submitArchitecture(submittingReq.id, {
        serviceName,
        inCertificationScope: inScope,
        networkZone,
        ciaRating: { confidentiality: ciaC, integrity: ciaI, availability: ciaA },
        components: components.filter((c) => c.name.trim()),
        dataFlows: dataFlows.filter((f) => f.source.trim() && f.target.trim()),
        externalVendors: vendors.filter((v) => v.vendorName.trim()),
        diagramNotes,
      });
      setData({ requests: res.requests, aggregation: res.aggregation });
      setSubmittingReq(null);
      setNotice(`${res.request.domainTeam}의 아키텍처·개인정보 흐름 명세가 제출되어 전사 취합 현황에 반영되었습니다.`);
      await onUpdated?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleReview = async (req: ArchitectureRequestRecord, decision: 'APPROVE' | 'REQUEST_CHANGES') => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.reviewArchitecture(req.id, {
        decision,
        note: reviewNotes[req.id] || undefined,
        syncToInventory: decision === 'APPROVE',
      });
      setData({ requests: res.requests, aggregation: res.aggregation });
      setNotice(
        decision === 'APPROVE'
          ? `${req.domainTeam} 제출본을 승인했습니다.${res.syncedInventoryCount > 0 ? ` (인벤토리 ${res.syncedInventoryCount}개 자산 자동 등록)` : ''}`
          : `${req.domainTeam}에 아키텍처 보완을 요청했습니다.`,
      );
      await onUpdated?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleDelete = async (id: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.deleteArchitectureRequest(id);
      setData({ requests: res.requests, aggregation: res.aggregation });
      await onUpdated?.();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const todayIso = new Date().toISOString().slice(0, 10);
  const agg = data?.aggregation;
  const requests = data?.requests ?? [];

  return (
    <div className="stack-lg">
      {/* 히어로 배너 */}
      <div className="hero-card section-header" style={{ marginBottom: 0 }}>
        <div>
          <h3 className="card-title" style={{ color: '#ffffff' }}>
            <GitBranch size={18} style={{ color: '#38bdf8' }} /> 도메인팀 아키텍처 · 개인정보 흐름 요청 및 전사 취합
          </h3>
          <p className="text-sm text-muted" style={{ margin: '4px 0 0' }}>
            에이전트가 추론할 수 없는 서비스 범위·개인정보 처리 목적·외부 수탁사·CIA 등급을 도메인팀에 정형 요청하고,
            제출본을 전사 아키텍처·데이터 흐름도(Mermaid) 및 수탁사 대장으로 자동 취합합니다.
          </p>
        </div>
        <div className="btn-row">
          {isComplianceAdmin && (
            <>
              <button type="button" className="btn btn-primary" onClick={() => setShowCreateForm((v) => !v)}>
                <Plus size={15} /> 도메인팀 요청 발행
              </button>
              {requests.length === 0 && (
                <button type="button" className="btn btn-ghost-dark" onClick={() => void handleCreateSampleRequest()} disabled={busy}>
                  샘플 요청 생성
                </button>
              )}
            </>
          )}
          <button type="button" className="btn btn-ghost-dark" onClick={() => void api.downloadArchitectureReport('md')}>
            <Download size={15} /> 통합 보고서 (MD)
          </button>
          <button type="button" className="btn btn-ghost-dark" onClick={() => void api.downloadArchitectureReport('json')}>
            <Download size={15} /> JSON
          </button>
        </div>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}
      {error && <div className="alert alert-error">{error}</div>}

      {/* 전사 취합 경고 배너 */}
      {agg && agg.alerts.length > 0 && (
        <div className="card" style={{ borderLeft: '4px solid #f59e0b', background: '#fffbeb' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
            <AlertTriangle size={16} color="#d97706" />
            <strong>취합 아키텍처 리스크 알림 ({agg.alerts.length}건)</strong>
          </div>
          <ul style={{ margin: 0, paddingLeft: 18 }} className="text-sm">
            {agg.alerts.map((a, i) => (
              <li key={i}>{a}</li>
            ))}
          </ul>
        </div>
      )}

      {/* 전사 취합 KPI */}
      {agg && (
        <div className="kpi-grid">
          <div className="card kpi-card">
            <div className="kpi-top">
              <span className="kpi-title">도메인팀 응답률</span>
              <span className="kpi-icon-badge kpi-icon-pass">
                <ClipboardCheck size={18} />
              </span>
            </div>
            <div className="kpi-value tabular">{agg.summary.responseRate}%</div>
            <div className="kpi-sub tabular">
              승인 {agg.summary.approvedCount} · 검토대기 {agg.summary.submittedCount} · 미제출 {agg.summary.requestedCount}
              {agg.summary.overdueCount > 0 ? ` · 기한초과 ${agg.summary.overdueCount}` : ''}
            </div>
          </div>

          <div className="card kpi-card">
            <div className="kpi-top">
              <span className="kpi-title">취합 구성요소 (PII)</span>
            </div>
            <div className="kpi-value tabular">
              {agg.summary.totalComponents}개 <span className="text-sm text-muted">({agg.summary.piiComponents} PII)</span>
            </div>
            <div className="kpi-sub tabular">
              인증범위 서비스 {agg.summary.scopedServiceCount}개 · 미암호화 PII {agg.summary.unencryptedPiiComponents}건
            </div>
          </div>

          <div className="card kpi-card">
            <div className="kpi-top">
              <span className="kpi-title">개인정보 · 데이터 흐름</span>
            </div>
            <div className="kpi-value tabular">
              {agg.summary.totalDataFlows}건 <span className="text-sm text-muted">({agg.summary.piiFlows} PII)</span>
            </div>
            <div className="kpi-sub tabular">국외 이전 포함 흐름 {agg.summary.crossBorderFlows}건</div>
          </div>

          <div className="card kpi-card">
            <div className="kpi-top">
              <span className="kpi-title">외부 연동 · 수탁사</span>
            </div>
            <div className="kpi-value tabular">{agg.summary.totalVendors}곳</div>
            <div className="kpi-sub tabular">보안계약 미검토 {agg.summary.unreviewedVendorContracts}곳</div>
          </div>
        </div>
      )}

      {/* 보안팀 요청 발행 폼 */}
      {showCreateForm && isComplianceAdmin && (
        <form className="card stack-md" onSubmit={handleCreateRequest}>
          <div className="flex-between">
            <h3 className="card-title" style={{ margin: 0 }}>
              새 도메인팀 아키텍처 · 개인정보 흐름 확인 요청 발행
            </h3>
            <button type="button" className="btn btn-sm btn-outline" onClick={() => setShowCreateForm(false)}>
              닫기
            </button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 }}>
            <label className="form-field-row">
              <span>요청 제목 *</span>
              <input
                className="input-text"
                required
                placeholder="예: 회원 도메인 아키텍처 및 개인정보 흐름 확인"
                value={reqTitle}
                onChange={(e) => setReqTitle(e.target.value)}
              />
            </label>
            <label className="form-field-row">
              <span>대상 도메인팀 *</span>
              <input
                className="input-text"
                required
                placeholder="예: 회원플랫폼팀"
                value={reqTeam}
                onChange={(e) => setReqTeam(e.target.value)}
              />
            </label>
            <label className="form-field-row">
              <span>도메인 담당자</span>
              <input
                className="input-text"
                placeholder="예: 홍길동 (팀장)"
                value={reqOwner}
                onChange={(e) => setReqOwner(e.target.value)}
              />
            </label>
            <label className="form-field-row">
              <span>제출 기한 *</span>
              <input
                type="date"
                className="input-text tabular"
                required
                value={reqDueDate}
                onChange={(e) => setReqDueDate(e.target.value)}
              />
            </label>
          </div>

          <div>
            <div className="text-xs text-muted" style={{ marginBottom: 6 }}>
              대상 인증 · 규제 프레임워크
            </div>
            <div className="btn-row" style={{ flexWrap: 'wrap', gap: 8 }}>
              {(frameworks.length > 0 ? frameworks : [{ id: 'isms-p', shortName: 'ISMS-P' }]).map((fw) => {
                const checked = reqFrameworks.includes(fw.id);
                return (
                  <label key={fw.id} className="text-xs" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() =>
                        setReqFrameworks((prev) =>
                          checked ? prev.filter((id) => id !== fw.id) : [...prev, fw.id],
                        )
                      }
                    />
                    {fw.shortName}
                  </label>
                );
              })}
            </div>
          </div>

          <label className="form-field-row">
            <span>요청 안내 메모</span>
            <textarea
              className="input"
              rows={2}
              placeholder="확인할 중점 사항(예: 외부 API 수탁사, 개인정보 보유기간, 망구간 등)"
              value={reqNote}
              onChange={(e) => setReqNote(e.target.value)}
            />
          </label>

          <div className="btn-row">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              <Send size={14} /> 요청 발행
            </button>
          </div>
        </form>
      )}

      {/* 도메인팀 정형 제출 폼 */}
      {submittingReq && (
        <form className="card stack-md" style={{ border: '2px solid #2563eb' }} onSubmit={handleSubmitArchitecture}>
          <div className="flex-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <div>
              <h3 className="card-title" style={{ margin: 0 }}>
                [{submittingReq.domainTeam}] 아키텍처 · 개인정보 흐름 명세 제출
              </h3>
              <p className="text-xs text-muted" style={{ margin: '2px 0 0' }}>
                {submittingReq.title} · 기한 {submittingReq.dueDate}
              </p>
            </div>
            <div className="btn-row">
              <button type="button" className="btn btn-sm btn-outline" onClick={fillSampleSubmission}>
                샘플 아키텍처 채우기
              </button>
              <button type="button" className="btn btn-sm btn-outline" onClick={() => setSubmittingReq(null)}>
                취소
              </button>
            </div>
          </div>

          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 12 }}>
            <label className="form-field-row">
              <span>서비스 / 시스템명 *</span>
              <input
                className="input-text"
                required
                value={serviceName}
                onChange={(e) => setServiceName(e.target.value)}
              />
            </label>
            <label className="form-field-row">
              <span>네트워크 구간</span>
              <select
                className="select-sm"
                value={networkZone}
                onChange={(e) => setNetworkZone(e.target.value as ArchitectureNetworkZone)}
              >
                {(Object.keys(NETWORK_ZONE_LABELS) as ArchitectureNetworkZone[]).map((k) => (
                  <option key={k} value={k}>
                    {NETWORK_ZONE_LABELS[k]}
                  </option>
                ))}
              </select>
            </label>
            <label className="form-field-row">
              <span>인증 범위 포함 여부</span>
              <select className="select-sm" value={inScope ? 'true' : 'false'} onChange={(e) => setInScope(e.target.value === 'true')}>
                <option value="true">포함 (인증 대상)</option>
                <option value="false">제외 (인증 범위 외)</option>
              </select>
            </label>
            <div className="form-field-row">
              <span>자산 중요도 CIA (1=하, 2=중, 3=상)</span>
              <div className="btn-row" style={{ gap: 6 }}>
                <select className="select-sm" value={ciaC} onChange={(e) => setCiaC(Number(e.target.value) as 1 | 2 | 3)}>
                  <option value={1}>C:1</option>
                  <option value={2}>C:2</option>
                  <option value={3}>C:3</option>
                </select>
                <select className="select-sm" value={ciaI} onChange={(e) => setCiaI(Number(e.target.value) as 1 | 2 | 3)}>
                  <option value={1}>I:1</option>
                  <option value={2}>I:2</option>
                  <option value={3}>I:3</option>
                </select>
                <select className="select-sm" value={ciaA} onChange={(e) => setCiaA(Number(e.target.value) as 1 | 2 | 3)}>
                  <option value={1}>A:1</option>
                  <option value={2}>A:2</option>
                  <option value={3}>A:3</option>
                </select>
              </div>
            </div>
          </div>

          {/* 1. 구성요소 */}
          <div className="stack-sm">
            <div className="flex-between">
              <strong className="text-sm">1. 서비스 구성요소 (웹·API·DB·스토리지) *</strong>
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => setComponents((prev) => [...prev, { ...EMPTY_COMPONENT }])}
              >
                <Plus size={13} /> 구성요소 추가
              </button>
            </div>
            {components.map((c, idx) => (
              <div key={idx} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  className="input-text"
                  style={{ flex: 1, minWidth: 140 }}
                  placeholder="이름 (예: Billing RDS)"
                  value={c.name}
                  onChange={(e) =>
                    setComponents((prev) => prev.map((it, i) => (i === idx ? { ...it, name: e.target.value } : it)))
                  }
                />
                <select
                  className="select-sm"
                  value={c.role}
                  onChange={(e) =>
                    setComponents((prev) =>
                      prev.map((it, i) => (i === idx ? { ...it, role: e.target.value as ArchitectureComponentRole } : it)),
                    )
                  }
                >
                  {(['WEB', 'API', 'DB', 'CACHE', 'QUEUE', 'STORAGE', 'BATCH', 'OTHER'] as const).map((r) => (
                    <option key={r} value={r}>
                      {r}
                    </option>
                  ))}
                </select>
                <input
                  className="input-text"
                  style={{ flex: 1, minWidth: 140 }}
                  placeholder="기술스택 (예: PostgreSQL 16)"
                  value={c.techStack}
                  onChange={(e) =>
                    setComponents((prev) => prev.map((it, i) => (i === idx ? { ...it, techStack: e.target.value } : it)))
                  }
                />
                <label className="text-xs" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={c.storesPersonalData}
                    onChange={(e) =>
                      setComponents((prev) =>
                        prev.map((it, i) => (i === idx ? { ...it, storesPersonalData: e.target.checked } : it)),
                      )
                    }
                  />
                  PII 저장
                </label>
                <label className="text-xs" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={c.encryptedAtRest}
                    onChange={(e) =>
                      setComponents((prev) =>
                        prev.map((it, i) => (i === idx ? { ...it, encryptedAtRest: e.target.checked } : it)),
                      )
                    }
                  />
                  저장 암호화
                </label>
                {components.length > 1 && (
                  <button
                    type="button"
                    className="btn btn-sm btn-outline"
                    onClick={() => setComponents((prev) => prev.filter((_, i) => i !== idx))}
                  >
                    <Trash2 size={13} />
                  </button>
                )}
              </div>
            ))}
          </div>

          {/* 2. 데이터 · 개인정보 흐름 */}
          <div className="stack-sm">
            <div className="flex-between">
              <strong className="text-sm">2. 데이터 · 개인정보 흐름 (DFD)</strong>
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => setDataFlows((prev) => [...prev, { ...EMPTY_FLOW }])}
              >
                <Plus size={13} /> 흐름 추가
              </button>
            </div>
            {dataFlows.map((f, idx) => (
              <div key={idx} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  className="input-text"
                  style={{ width: 130 }}
                  placeholder="출발 (Source)"
                  value={f.source}
                  onChange={(e) =>
                    setDataFlows((prev) => prev.map((it, i) => (i === idx ? { ...it, source: e.target.value } : it)))
                  }
                />
                <span>→</span>
                <input
                  className="input-text"
                  style={{ width: 130 }}
                  placeholder="도착 (Target)"
                  value={f.target}
                  onChange={(e) =>
                    setDataFlows((prev) => prev.map((it, i) => (i === idx ? { ...it, target: e.target.value } : it)))
                  }
                />
                <input
                  className="input-text"
                  style={{ width: 110 }}
                  placeholder="프로토콜"
                  value={f.protocol}
                  onChange={(e) =>
                    setDataFlows((prev) => prev.map((it, i) => (i === idx ? { ...it, protocol: e.target.value } : it)))
                  }
                />
                <input
                  className="input-text"
                  style={{ flex: 1, minWidth: 140 }}
                  placeholder="데이터 유형(쉼표 구분: 이름,전화번호)"
                  value={f.dataTypes.join(', ')}
                  onChange={(e) =>
                    setDataFlows((prev) =>
                      prev.map((it, i) =>
                        i === idx
                          ? {
                              ...it,
                              dataTypes: e.target.value
                                .split(',')
                                .map((s) => s.trim())
                                .filter(Boolean),
                            }
                          : it,
                      ),
                    )
                  }
                />
                <select
                  className="select-sm"
                  value={f.legalBasis}
                  onChange={(e) =>
                    setDataFlows((prev) =>
                      prev.map((it, i) => (i === idx ? { ...it, legalBasis: e.target.value as DataFlowLegalBasis } : it)),
                    )
                  }
                >
                  {(Object.keys(LEGAL_BASIS_LABELS) as DataFlowLegalBasis[]).map((k) => (
                    <option key={k} value={k}>
                      {LEGAL_BASIS_LABELS[k]}
                    </option>
                  ))}
                </select>
                <input
                  className="input-text"
                  style={{ width: 120 }}
                  placeholder="보유기간"
                  value={f.retentionPeriod}
                  onChange={(e) =>
                    setDataFlows((prev) =>
                      prev.map((it, i) => (i === idx ? { ...it, retentionPeriod: e.target.value } : it)),
                    )
                  }
                />
                <label className="text-xs" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={f.containsPersonalData}
                    onChange={(e) =>
                      setDataFlows((prev) =>
                        prev.map((it, i) => (i === idx ? { ...it, containsPersonalData: e.target.checked } : it)),
                      )
                    }
                  />
                  PII
                </label>
                <label className="text-xs" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={f.crossBorder}
                    onChange={(e) =>
                      setDataFlows((prev) =>
                        prev.map((it, i) => (i === idx ? { ...it, crossBorder: e.target.checked } : it)),
                      )
                    }
                  />
                  국외이전
                </label>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => setDataFlows((prev) => prev.filter((_, i) => i !== idx))}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>

          {/* 3. 외부 연동 · 수탁사 */}
          <div className="stack-sm">
            <div className="flex-between">
              <strong className="text-sm">3. 외부 연동 · 수탁사 (SaaS · PG · 알림톡 · CRM 등)</strong>
              <button
                type="button"
                className="btn btn-sm btn-outline"
                onClick={() => setVendors((prev) => [...prev, { ...EMPTY_VENDOR }])}
              >
                <Plus size={13} /> 수탁사 추가
              </button>
            </div>
            {vendors.map((v, idx) => (
              <div key={idx} style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
                <input
                  className="input-text"
                  style={{ width: 150 }}
                  placeholder="수탁사/외부사명"
                  value={v.vendorName}
                  onChange={(e) =>
                    setVendors((prev) => prev.map((it, i) => (i === idx ? { ...it, vendorName: e.target.value } : it)))
                  }
                />
                <input
                  className="input-text"
                  style={{ flex: 1, minWidth: 140 }}
                  placeholder="위탁·연동 목적"
                  value={v.purpose}
                  onChange={(e) =>
                    setVendors((prev) => prev.map((it, i) => (i === idx ? { ...it, purpose: e.target.value } : it)))
                  }
                />
                <input
                  className="input-text"
                  style={{ flex: 1, minWidth: 140 }}
                  placeholder="공유 항목"
                  value={v.dataShared}
                  onChange={(e) =>
                    setVendors((prev) => prev.map((it, i) => (i === idx ? { ...it, dataShared: e.target.value } : it)))
                  }
                />
                <input
                  className="input-text"
                  style={{ width: 110 }}
                  placeholder="국외이전 국가"
                  value={v.crossBorderCountry}
                  onChange={(e) =>
                    setVendors((prev) =>
                      prev.map((it, i) => (i === idx ? { ...it, crossBorderCountry: e.target.value } : it)),
                    )
                  }
                />
                <label className="text-xs" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <input
                    type="checkbox"
                    checked={v.contractReviewed}
                    onChange={(e) =>
                      setVendors((prev) =>
                        prev.map((it, i) => (i === idx ? { ...it, contractReviewed: e.target.checked } : it)),
                      )
                    }
                  />
                  보안계약 검토완료
                </label>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => setVendors((prev) => prev.filter((_, i) => i !== idx))}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
          </div>

          <label className="form-field-row">
            <span>아키텍처 비고 / 예외·보완통제 설명</span>
            <textarea
              className="input"
              rows={2}
              value={diagramNotes}
              onChange={(e) => setDiagramNotes(e.target.value)}
            />
          </label>

          <div className="btn-row">
            <button type="submit" className="btn btn-primary" disabled={busy}>
              <Send size={14} /> 아키텍처 명세 제출 (검토 요청)
            </button>
          </div>
        </form>
      )}

      {/* 도메인팀별 요청 및 검토 목록 */}
      <div className="card">
        <h3 className="card-title">도메인팀별 요청 · 제출 · 승인 현황 ({requests.length}건)</h3>
        {requests.length === 0 ? (
          <p className="text-sm text-muted">
            아직 발행된 아키텍처 확인 요청이 없습니다. 상단의 <strong>도메인팀 요청 발행</strong> 또는{' '}
            <strong>샘플 요청 생성</strong>을 눌러 취합을 시작하세요.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>상태</th>
                  <th>도메인팀 / 요청명</th>
                  <th>담당자 · 기한</th>
                  <th>대상 인증</th>
                  <th>제출 요약</th>
                  <th>작업 / 검토</th>
                </tr>
              </thead>
              <tbody>
                {requests.map((req) => {
                  const badge = STATUS_BADGE[req.status];
                  const overdue =
                    (req.status === 'REQUESTED' || req.status === 'CHANGES_REQUESTED') && req.dueDate < todayIso;
                  return (
                    <tr key={req.id}>
                      <td>
                        <span className={`badge ${badge.cls}`}>{badge.label}</span>
                        {overdue && (
                          <div className="text-xs text-fail" style={{ marginTop: 3, fontWeight: 700 }}>
                            기한 초과
                          </div>
                        )}
                      </td>
                      <td>
                        <strong>{req.domainTeam}</strong> · {req.title}
                        {req.requestNote && (
                          <div className="text-xs text-muted" style={{ marginTop: 2 }}>
                            {req.requestNote}
                          </div>
                        )}
                        {req.reviewNote && (
                          <div className="text-xs" style={{ marginTop: 3, color: '#b45309' }}>
                            검토 메모: {req.reviewNote} ({req.reviewedBy})
                          </div>
                        )}
                      </td>
                      <td className="text-xs">
                        <div>{req.owner}</div>
                        <div className="text-muted tabular">~{req.dueDate}</div>
                      </td>
                      <td>
                        <div className="btn-row" style={{ gap: 4, flexWrap: 'wrap' }}>
                          {req.targetFrameworks.map((f) => (
                            <span key={f} className="badge badge-na">
                              {f}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="text-xs">
                        {req.submission ? (
                          <div>
                            <strong>{req.submission.serviceName}</strong>{' '}
                            <span className="badge badge-na">
                              CIA {req.submission.ciaRating.confidentiality}/{req.submission.ciaRating.integrity}/
                              {req.submission.ciaRating.availability}
                            </span>
                            <div className="text-muted" style={{ marginTop: 2 }}>
                              구성요소 {req.submission.components.length} · 흐름 {req.submission.dataFlows.length} · 수탁사{' '}
                              {req.submission.externalVendors.length}
                            </div>
                          </div>
                        ) : (
                          <span className="text-muted">미제출</span>
                        )}
                      </td>
                      <td>
                        <div className="stack-sm">
                          <div className="btn-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                            {canSubmit && (
                              <button
                                type="button"
                                className="btn btn-sm btn-outline"
                                onClick={() => openSubmitForm(req)}
                              >
                                {req.submission ? '명세 수정·재제출' : '아키텍처 제출'}
                              </button>
                            )}
                            {isComplianceAdmin && req.submission && req.status !== 'APPROVED' && (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-primary"
                                  disabled={busy}
                                  onClick={() => void handleReview(req, 'APPROVE')}
                                >
                                  <CheckCircle2 size={13} /> 승인
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-sm btn-outline"
                                  disabled={busy}
                                  onClick={() => void handleReview(req, 'REQUEST_CHANGES')}
                                >
                                  <XCircle size={13} /> 보완요청
                                </button>
                              </>
                            )}
                            {isComplianceAdmin && (
                              <button
                                type="button"
                                className="btn btn-sm btn-outline"
                                title="요청 삭제"
                                disabled={busy}
                                onClick={() => void handleDelete(req.id)}
                              >
                                <Trash2 size={13} />
                              </button>
                            )}
                          </div>
                          {isComplianceAdmin && req.submission && req.status !== 'APPROVED' && (
                            <input
                              className="input-text"
                              style={{ fontSize: 12 }}
                              placeholder="검토/보완 메모 (선택)"
                              value={reviewNotes[req.id] ?? ''}
                              onChange={(e) => setReviewNotes((prev) => ({ ...prev, [req.id]: e.target.value }))}
                            />
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 전사 통합 취합 뷰 (데이터 흐름 / 외부 수탁사 / 구성요소 / Mermaid) */}
      {agg && (
        <div className="card stack-md">
          <div className="flex-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <h3 className="card-title" style={{ margin: 0 }}>
              전사 통합 취합 결과 (자동 집계)
            </h3>
            <div className="btn-row">
              {[
                ['flows', `데이터·개인정보 흐름 (${agg.dataFlows.length})`],
                ['vendors', `외부 연동·수탁사 대장 (${agg.externalVendors.length})`],
                ['components', `구성요소 목록 (${agg.components.length})`],
                ['mermaid', '통합 Mermaid 흐름도'],
              ].map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`btn btn-sm ${aggTab === key ? 'btn-primary' : 'btn-outline'}`}
                  onClick={() => setAggTab(key as typeof aggTab)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {aggTab === 'flows' && (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>도메인팀 · 서비스</th>
                    <th>출발 → 도착</th>
                    <th>프로토콜</th>
                    <th>데이터 유형</th>
                    <th>PII / 국외이전</th>
                    <th>법적 근거 · 보유기간</th>
                  </tr>
                </thead>
                <tbody>
                  {agg.dataFlows.map((f, i) => (
                    <tr key={i}>
                      <td className="text-xs">
                        <strong>{f.domainTeam}</strong> · {f.serviceName}
                      </td>
                      <td className="text-xs">
                        <strong>{f.source}</strong> → <strong>{f.target}</strong>
                      </td>
                      <td className="text-xs">{f.protocol}</td>
                      <td className="text-xs">{f.dataTypes.join(', ') || '-'}</td>
                      <td>
                        {f.containsPersonalData && <span className="badge badge-warn">PII</span>}{' '}
                        {f.crossBorder && <span className="badge badge-fail">국외이전</span>}
                        {!f.containsPersonalData && !f.crossBorder && <span className="badge badge-na">일반</span>}
                      </td>
                      <td className="text-xs text-muted">
                        {LEGAL_BASIS_LABELS[f.legalBasis]} · {f.retentionPeriod || '-'}
                      </td>
                    </tr>
                  ))}
                  {agg.dataFlows.length === 0 && (
                    <tr>
                      <td colSpan={6} className="text-center text-muted text-sm">
                        제출된 데이터 흐름이 아직 없습니다.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}

          {aggTab === 'vendors' && (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>도메인팀 · 서비스</th>
                    <th>외부 수탁사 / 제휴사</th>
                    <th>위탁 · 연동 목적</th>
                    <th>공유 데이터</th>
                    <th>보안계약 검토</th>
                    <th>국외 이전</th>
                  </tr>
                </thead>
                <tbody>
                  {agg.externalVendors.map((v, i) => (
                    <tr key={i}>
                      <td className="text-xs">
                        <strong>{v.domainTeam}</strong> · {v.serviceName}
                      </td>
                      <td>
                        <strong>{v.vendorName}</strong>
                      </td>
                      <td className="text-xs">{v.purpose || '-'}</td>
                      <td className="text-xs">{v.dataShared || '-'}</td>
                      <td>
                        <span className={`badge ${v.contractReviewed ? 'badge-pass' : 'badge-fail'}`}>
                          {v.contractReviewed ? '검토 완료' : '미검토'}
                        </span>
                      </td>
                      <td className="text-xs">{v.crossBorderCountry || '국내'}</td>
                    </tr>
                  ))}
                  {agg.externalVendors.length === 0 && (
                    <tr>
                      <td colSpan={6} className="text-center text-muted text-sm">
                        제출된 외부 수탁사가 아직 없습니다.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}

          {aggTab === 'components' && (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>도메인팀 · 서비스</th>
                    <th>구성요소</th>
                    <th>역할</th>
                    <th>기술스택</th>
                    <th>개인정보 저장</th>
                    <th>저장 암호화</th>
                  </tr>
                </thead>
                <tbody>
                  {agg.components.map((c, i) => (
                    <tr key={i}>
                      <td className="text-xs">
                        <strong>{c.domainTeam}</strong> · {c.serviceName}
                      </td>
                      <td>
                        <strong>{c.name}</strong>
                      </td>
                      <td>
                        <span className="badge badge-na">{c.role}</span>
                      </td>
                      <td className="text-xs">{c.techStack || '-'}</td>
                      <td>
                        <span className={`badge ${c.storesPersonalData ? 'badge-warn' : 'badge-na'}`}>
                          {c.storesPersonalData ? 'PII 저장' : '미저장'}
                        </span>
                      </td>
                      <td>
                        <span className={`badge ${c.encryptedAtRest ? 'badge-pass' : c.storesPersonalData ? 'badge-fail' : 'badge-na'}`}>
                          {c.encryptedAtRest ? '암호화 적용' : '미적용'}
                        </span>
                      </td>
                    </tr>
                  ))}
                  {agg.components.length === 0 && (
                    <tr>
                      <td colSpan={6} className="text-center text-muted text-sm">
                        제출된 구성요소가 아직 없습니다.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          )}

          {aggTab === 'mermaid' && (
            <div className="stack-sm">
              <div className="flex-between">
                <span className="text-xs text-muted">
                  심사 제출 문서·위키·노션에 바로 붙여넣을 수 있는 전사 아키텍처·데이터 흐름 Mermaid 다이어그램입니다.
                </span>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => {
                    void navigator.clipboard?.writeText(agg.mermaidDiagram);
                    setNotice('Mermaid 다이어그램 코드를 클립보드에 복사했습니다.');
                  }}
                >
                  <Copy size={13} /> 코드 복사
                </button>
              </div>
              <pre
                style={{
                  background: '#0f172a',
                  color: '#e2e8f0',
                  padding: 14,
                  borderRadius: 8,
                  overflowX: 'auto',
                  fontSize: 12,
                  margin: 0,
                }}
              >
                {agg.mermaidDiagram}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
