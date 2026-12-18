import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Building2,
  ClipboardList,
  Code2,
  Database,
  FileSpreadsheet,
  FileText,
  GitBranch,
  GitMerge,
  History,
  KeyRound,
  LayoutDashboard,
  Lightbulb,
  ListChecks,
  Radio,
  RotateCcw,
  Scale,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import { api, clearApiToken, hasApiToken, onUnauthorized, setApiToken, UnauthorizedError } from './api';
import { Dashboard } from './components/Dashboard';
import { PostureForm } from './components/PostureForm';
import { LawRulesPanel } from './components/LawRulesPanel';
import { AgentsPanel } from './components/AgentsPanel';
import { AuditLogPanel } from './components/AuditLogPanel';
import { InventoryPanel } from './components/InventoryPanel';
import { ActionsAlertsPanel } from './components/ActionsAlertsPanel';
import { PolicyMapperPanel } from './components/PolicyMapperPanel';
import { ArchitectureIntakePanel } from './components/ArchitectureIntakePanel';
import { GuidePanel, type GuideSection } from './components/GuidePanel';
import type {
  AgentsOverviewResponse,
  DailyMetricSnapshot,
  WeeklyDeltaSummary,
  AuditLogEntry,
  EvaluationHistoryItem,
  EvaluationRule,
  EvaluationRun,
  FactFieldDefinition,
  FrameworkPackOverview,
  LawBaseline,
  PostureSnapshot,
  RuleDraftProposal,
  SchedulerStatus,
} from './types';

type Tab = 'dashboard' | 'policy' | 'architecture' | 'actions' | 'posture' | 'inventory' | 'agents' | 'laws' | 'audit' | 'guide';

const TAB_META: Record<Tab, { title: string; subtitle: string }> = {
  dashboard: {
    title: '컴플라이언스 대시보드 · 리포트',
    subtitle: '멀티 프레임워크(ISMS-P · ISO 27001 · SOC 2) 상시 자동 분석, 운영 리포트 및 심사 제출 자료 추출',
  },
  policy: {
    title: '사내 보안정책 매핑 · 비교분석 (AI)',
    subtitle: '사내 정책 문서를 LLM·휴리스틱으로 정형 팩트에 매핑해 현재 환경과 대조하고 외부 인증 대비 보강점을 찾습니다',
  },
  architecture: {
    title: '도메인팀 아키텍처 · 개인정보 흐름 취합',
    subtitle: '도메인팀에 서비스 구성·개인정보 흐름·외부 수탁사를 정형 요청하고 전사 아키텍처로 취합·승인합니다',
  },
  actions: {
    title: '개선 과제 · 외부 알림',
    subtitle: '미충족·만료임박 항목 개선 과제 추적 및 Slack/Webhook·정기 리포트 자동 발송 관리',
  },
  posture: {
    title: '정형 현황 입력 · 자동 수집',
    subtitle: '자유 서술 없이 JSON Schema 기반 정형 입력과 설정 파일 업로드로 모호함을 제거합니다',
  },
  inventory: {
    title: '데이터 인벤토리 · 연동 추천',
    subtitle: '운영 중인 시스템을 등록하고 자동 증적 수집을 위한 최적 수집기 연동을 추천받습니다',
  },
  agents: {
    title: '분산 에이전트 관리 (gRPC · Protobuf)',
    subtitle: '다중 Collector Agent 연결 상태, 보수적 집계(Worst-Case) 결과 및 원격 수집 제어',
  },
  laws: {
    title: '법령 저장소 · 규칙 승인 (HITL)',
    subtitle: '로컬 Markdown 법령 기준(laws/*.md), 법령 템플릿·대조 분석 및 관리자 승인 워크플로우',
  },
  audit: {
    title: '위변조 방지 감사 로그',
    subtitle: '모든 현황 변경, 에이전트 수집, 규칙 승인, 평가 실행 및 리포트 추출 이력 추적',
  },
  guide: {
    title: '운영 가이드 · 매뉴얼',
    subtitle: 'AuditPulse 화면별 매뉴얼, 표준 운영 프로세스, 실무 유즈케이스 및 외부 API 사용 안내',
  },
};

export default function App() {
  const [tab, setTab] = useState<Tab>('dashboard');
  const [guideSection, setGuideSection] = useState<GuideSection>('manual');
  const [schema, setSchema] = useState<FactFieldDefinition[]>([]);
  const [posture, setPosture] = useState<PostureSnapshot | null>(null);
  const [evaluation, setEvaluation] = useState<EvaluationRun | null>(null);
  const [history, setHistory] = useState<EvaluationHistoryItem[]>([]);
  const [weeklyDelta, setWeeklyDelta] = useState<WeeklyDeltaSummary | null>(null);
  const [dailyHistory, setDailyHistory] = useState<DailyMetricSnapshot[]>([]);
  const [scheduler, setScheduler] = useState<SchedulerStatus | null>(null);
  const [rulesetVersion, setRulesetVersion] = useState('2026.1.0');
  const [baselines, setBaselines] = useState<LawBaseline[]>([]);
  const [rules, setRules] = useState<EvaluationRule[]>([]);
  const [proposals, setProposals] = useState<RuleDraftProposal[]>([]);
  const [agentsData, setAgentsData] = useState<AgentsOverviewResponse | null>(null);
  const [openActionCount, setOpenActionCount] = useState<number>(0);
  const [pendingArchCount, setPendingArchCount] = useState<number>(0);
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [frameworks, setFrameworks] = useState<FrameworkPackOverview[]>([]);
  const [authInfo, setAuthInfo] = useState<{
    authEnabled: boolean;
    isProduction?: boolean;
    mockConnectorEnabled?: boolean;
    dataResetEnabled?: boolean;
    demoSeedEnabled?: boolean;
    actor: { name: string; role: string };
  } | null>(null);
  const [loadedOnce, setLoadedOnce] = useState(false);
  const [showAuthModal, setShowAuthModal] = useState(false);
  const [authMessage, setAuthMessage] = useState<string | null>(null);
  const [tokenInput, setTokenInput] = useState('');
  const [showDataModal, setShowDataModal] = useState(false);
  const [dataBusy, setDataBusy] = useState<'reset' | 'demo' | null>(null);
  const [dataError, setDataError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    let meRes: {
      authEnabled: boolean;
      isProduction?: boolean;
      mockConnectorEnabled?: boolean;
      dataResetEnabled?: boolean;
      demoSeedEnabled?: boolean;
      actor: { name: string; role: string };
    };
    try {
      meRes = await api.getAuthMe();
      setAuthInfo(meRes);
      setAuthMessage(null);
    } catch (err) {
      if (err instanceof UnauthorizedError) {
        setAuthInfo(null);
        setAuthMessage('유효한 API 토큰을 입력해 주세요.');
        setShowAuthModal(true);
        return;
      }
      throw err;
    }

    const canReadAudit = meRes.actor.role !== 'DOMAIN_OWNER';
    const [schemaRes, postureRes, evalRes, lawRes, schedRes, agentsRes, actionsRes, logRes, fwRes, archRes] =
      await Promise.all([
        api.getSchema(),
        api.getPosture(),
        api.getEvaluations(),
        api.getLaws(),
        api.getScheduler(),
        api.getAgents(),
        api.getActions(),
        canReadAudit ? api.getAuditLogs().catch(() => ({ logs: [] })) : Promise.resolve({ logs: [] }),
        api.getFrameworks().catch(() => ({ frameworks: [] })),
        api.getArchitectureRequests().catch(() => null),
      ]);
    setSchema(schemaRes.fields);
    setPosture(postureRes);
    setEvaluation(evalRes.latest);
    setHistory(evalRes.history);
    setWeeklyDelta(evalRes.weeklyDelta ?? null);
    setDailyHistory(evalRes.dailyHistory ?? []);
    setRulesetVersion(lawRes.rulesetVersion);
    setBaselines(lawRes.baselines);
    setRules(lawRes.rules);
    setProposals(lawRes.proposals);
    setScheduler(schedRes);
    setAgentsData(agentsRes);
    setOpenActionCount(actionsRes.summary.open + actionsRes.summary.inProgress);
    setAuditLogs(logRes.logs);
    setFrameworks(fwRes.frameworks);
    if (archRes) {
      setPendingArchCount(
        archRes.aggregation.summary.requestedCount +
          archRes.aggregation.summary.submittedCount +
          archRes.aggregation.summary.changesRequestedCount,
      );
    }
    setLoadedOnce(true);
  }, []);

  useEffect(() => {
    const unsubscribe = onUnauthorized(() => {
      setAuthInfo(null);
      setAuthMessage('인증이 만료되었거나 토큰이 유효하지 않습니다. 다시 입력해 주세요.');
      setShowAuthModal(true);
    });
    loadAll().catch(() => {});
    const id = setInterval(() => {
      loadAll().catch(() => {});
    }, 30000);
    return () => {
      unsubscribe();
      clearInterval(id);
    };
  }, [loadAll]);

  const pendingCount = proposals.filter((p) => p.status === 'PENDING').length;
  const totalAgents = agentsData?.agentSummary?.total ?? agentsData?.agents.length ?? 0;
  const onlineAgents = agentsData?.agentSummary
    ? agentsData.agentSummary.total - agentsData.agentSummary.offline
    : (agentsData?.agents ?? []).filter((a) => a.healthState !== 'AGENT_HEALTH_STATE_OFFLINE').length;
  const meta = TAB_META[tab];
  const canResetData =
    authInfo?.actor.role === 'SYSTEM_ADMIN' && authInfo.dataResetEnabled !== false;
  const canLoadDemo =
    authInfo?.actor.role === 'SYSTEM_ADMIN' && authInfo.demoSeedEnabled !== false;

  const handleResetAllData = async () => {
    setDataBusy('reset');
    setDataError(null);
    try {
      await api.resetAllData();
      setShowDataModal(false);
      await loadAll();
    } catch (err) {
      setDataError((err as Error).message);
    } finally {
      setDataBusy(null);
    }
  };

  const handleLoadDemoData = async () => {
    setDataBusy('demo');
    setDataError(null);
    try {
      await api.loadDemoData();
      setShowDataModal(false);
      await loadAll();
    } catch (err) {
      setDataError((err as Error).message);
    } finally {
      setDataBusy(null);
    }
  };

  return (
    <div className="app-shell">
      {/* 좌측 다크 사이드바 */}
      <aside className="sidebar">
        <div className="sidebar-top">
          <div className="brand">
            <div className="brand-mark">
              <ShieldCheck size={22} />
            </div>
            <div>
              <div className="brand-name">AuditPulse</div>
              <div className="brand-sub">Continuous Compliance Engine</div>
            </div>
          </div>

          <div>
            <div className="nav-section-label">Governance &amp; Audit</div>
            <nav className="nav-tabs">
              <button
                className={`nav-tab ${tab === 'dashboard' ? 'active' : ''}`}
                onClick={() => setTab('dashboard')}
              >
                <span className="nav-tab-left">
                  <LayoutDashboard size={17} /> 대시보드 · 리포트
                </span>
                {evaluation && (
                  <span className="nav-badge nav-badge-cyan tabular">{evaluation.summary.complianceRate}%</span>
                )}
              </button>

              <button className={`nav-tab ${tab === 'policy' ? 'active' : ''}`} onClick={() => setTab('policy')}>
                <span className="nav-tab-left">
                  <Sparkles size={17} /> 사내 정책 매핑 (AI)
                </span>
              </button>

              <button
                className={`nav-tab ${tab === 'architecture' ? 'active' : ''}`}
                onClick={() => setTab('architecture')}
              >
                <span className="nav-tab-left">
                  <GitBranch size={17} /> 아키텍처 취합
                </span>
                {pendingArchCount > 0 && <span className="nav-badge tabular">{pendingArchCount}</span>}
              </button>

              <button className={`nav-tab ${tab === 'actions' ? 'active' : ''}`} onClick={() => setTab('actions')}>
                <span className="nav-tab-left">
                  <ListChecks size={17} /> 개선 과제 · 알림
                </span>
                {openActionCount > 0 && <span className="nav-badge tabular">{openActionCount}</span>}
              </button>

              <button className={`nav-tab ${tab === 'posture' ? 'active' : ''}`} onClick={() => setTab('posture')}>
                <span className="nav-tab-left">
                  <ClipboardList size={17} /> 정형 현황 입력
                </span>
              </button>

              <button
                className={`nav-tab ${tab === 'inventory' ? 'active' : ''}`}
                onClick={() => setTab('inventory')}
              >
                <span className="nav-tab-left">
                  <Database size={17} /> 데이터 인벤토리
                </span>
              </button>

              <button className={`nav-tab ${tab === 'agents' ? 'active' : ''}`} onClick={() => setTab('agents')}>
                <span className="nav-tab-left">
                  <Radio size={17} /> 에이전트 (gRPC)
                </span>
                {totalAgents > 0 && (
                  <span className="nav-badge nav-badge-cyan tabular">
                    {onlineAgents}/{totalAgents}
                  </span>
                )}
              </button>

              <button className={`nav-tab ${tab === 'laws' ? 'active' : ''}`} onClick={() => setTab('laws')}>
                <span className="nav-tab-left">
                  <Scale size={17} /> 법령 · 규칙
                </span>
                {pendingCount > 0 && <span className="nav-badge tabular">{pendingCount}</span>}
              </button>

              <button className={`nav-tab ${tab === 'audit' ? 'active' : ''}`} onClick={() => setTab('audit')}>
                <span className="nav-tab-left">
                  <History size={17} /> 감사 로그
                </span>
              </button>
            </nav>
          </div>
        </div>

        {/* 사이드바 하단 실시간 엔진 상태 카드 + 가이드 링크 */}
        <div className="sidebar-bottom">
          <div className="sidebar-status-card">
            <div className="sidebar-status-title">System Pulse</div>
            <div className="status-row">
              <span className="status-dot-wrap">
                <span className={`live-dot ${scheduler?.enabled ? 'pulse' : 'off'}`} />
                상시 분석 엔진
              </span>
              <strong className="tabular">{scheduler?.enabled ? `${scheduler.intervalSeconds}s` : 'OFF'}</strong>
            </div>
            <div className="status-row">
              <span className="status-dot-wrap">
                <span className={`live-dot ${onlineAgents > 0 ? 'pulse' : 'off'}`} />
                gRPC Manager
              </span>
              <strong className="tabular">:{agentsData?.grpcPort ?? 50051}</strong>
            </div>
            <div className="status-row">
              <span>규칙셋 버전</span>
              <strong className="tabular">{rulesetVersion}</strong>
            </div>
          </div>

          <div className="sidebar-guide-card">
            <div className="sidebar-status-title">Guide &amp; Docs</div>
            <div className="sidebar-guide-grid">
              <button
                type="button"
                className={`sidebar-guide-btn ${tab === 'guide' && guideSection === 'manual' ? 'active' : ''}`}
                onClick={() => {
                  setGuideSection('manual');
                  setTab('guide');
                }}
              >
                <BookOpen size={13} /> 매뉴얼
              </button>
              <button
                type="button"
                className={`sidebar-guide-btn ${tab === 'guide' && guideSection === 'process' ? 'active' : ''}`}
                onClick={() => {
                  setGuideSection('process');
                  setTab('guide');
                }}
              >
                <GitMerge size={13} /> 프로세스
              </button>
              <button
                type="button"
                className={`sidebar-guide-btn ${tab === 'guide' && guideSection === 'usecases' ? 'active' : ''}`}
                onClick={() => {
                  setGuideSection('usecases');
                  setTab('guide');
                }}
              >
                <Lightbulb size={13} /> 유즈케이스
              </button>
              <button
                type="button"
                className={`sidebar-guide-btn ${tab === 'guide' && guideSection === 'api' ? 'active' : ''}`}
                onClick={() => {
                  setGuideSection('api');
                  setTab('guide');
                }}
              >
                <Code2 size={13} /> API 가이드
              </button>
            </div>
          </div>
        </div>
      </aside>

      {/* 우측 메인 워크스페이스 */}
      <div className="workspace">
        <header className="workspace-header">
          <div className="header-title-block">
            <h1>{meta.title}</h1>
            <p>{meta.subtitle}</p>
          </div>

          <div className="header-actions">
            {posture && (
              <span className="company-pill">
                <Building2 size={14} /> {posture.companyName}
              </span>
            )}
            <button
              type="button"
              className="btn btn-sm btn-outline"
              title="API 인증 토큰 설정 및 역할 확인"
              onClick={() => {
                setTokenInput('');
                setShowAuthModal(true);
              }}
            >
              <KeyRound size={14} />{' '}
              {authInfo ? `${authInfo.actor.name} (${authInfo.actor.role})` : '토큰 인증'}
            </button>
            {canResetData && (
              <button
                type="button"
                className="btn btn-sm btn-outline"
                style={{ color: '#111111', borderColor: '#171717' }}
                title="모든 운영 데이터 삭제(초기화) 또는 데모 데이터 불러오기"
                onClick={() => {
                  setDataError(null);
                  setShowDataModal(true);
                }}
              >
                <RotateCcw size={14} /> 데이터 초기화
              </button>
            )}
            {evaluation && (
              <>
                <button
                  type="button"
                  className="btn btn-sm btn-report"
                  onClick={() => void api.downloadReport(evaluation.id, 'pdf')}
                >
                  <FileText size={14} /> PDF 리포트
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-outline"
                  onClick={() => void api.downloadReport(evaluation.id, 'xlsx')}
                >
                  <FileSpreadsheet size={14} /> Excel
                </button>
              </>
            )}
          </div>
        </header>

        <main className="main-content">
          {tab === 'dashboard' && (
            <Dashboard
              evaluation={evaluation}
              history={history}
              weeklyDelta={weeklyDelta}
              dailyHistory={dailyHistory}
              scheduler={scheduler}
              frameworks={frameworks}
              loaded={loadedOnce}
              canLoadDemo={canLoadDemo}
              onGoToPosture={() => setTab('posture')}
              onLoadDemo={handleLoadDemoData}
              onRunNow={async () => {
                const run = await api.runEvaluationNow();
                setEvaluation(run);
                await loadAll();
              }}
              onSelectHistory={async (id) => {
                const run = await api.getEvaluationById(id);
                setEvaluation(run);
              }}
              onUpdateScheduler={async (payload) => {
                const next = await api.updateScheduler(payload);
                setScheduler(next);
              }}
            />
          )}

          {tab === 'policy' && <PolicyMapperPanel schema={schema} onPackPublished={loadAll} />}

          {tab === 'architecture' && (
            <ArchitectureIntakePanel
              frameworks={frameworks}
              actorRole={authInfo?.actor.role}
              onUpdated={loadAll}
            />
          )}

          {tab === 'actions' && <ActionsAlertsPanel onUpdated={loadAll} />}

          {tab === 'posture' && (
            <PostureForm
              schema={schema}
              posture={posture}
              mockConnectorEnabled={authInfo?.mockConnectorEnabled !== false}
              onChanged={loadAll}
            />
          )}

          {tab === 'inventory' && <InventoryPanel />}

          {tab === 'agents' && <AgentsPanel data={agentsData} onRefresh={loadAll} />}

          {tab === 'laws' && (
            <LawRulesPanel
              rulesetVersion={rulesetVersion}
              baselines={baselines}
              rules={rules}
              proposals={proposals}
              onChanged={loadAll}
            />
          )}

          {tab === 'guide' && (
            <GuidePanel section={guideSection} onChangeSection={setGuideSection} onNavigateTab={(next) => setTab(next)} />
          )}

          {tab === 'audit' &&
            (authInfo?.actor.role === 'DOMAIN_OWNER' ? (
              <div className="card">
                <h3 className="card-title">감사 로그 열람 권한 없음</h3>
                <p className="text-sm text-muted">
                  현재 역할(<code>DOMAIN_OWNER</code>)은 감사 로그 열람 권한이 없습니다. 감사 로그는{' '}
                  <code>SYSTEM_ADMIN</code>, <code>COMPLIANCE_ADMIN</code>, <code>AUDITOR</code> 역할로 조회할 수 있습니다.
                </p>
              </div>
            ) : (
              <AuditLogPanel logs={auditLogs} />
            ))}
        </main>
      </div>

      {/* 데이터 초기화 · 데모 데이터 관리 모달 */}
      {showDataModal && (
        <div className="modal-backdrop">
          <div className="modal-card">
            <h3 style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <AlertTriangle size={18} color="#111111" /> 데이터 초기화 · 데모 데이터 관리
            </h3>
            <p className="text-sm text-muted" style={{ margin: 0 }}>
              <strong>전체 데이터 삭제</strong>를 실행하면 아래 운영 데이터가 모두 영구 삭제되며 백지 상태로 초기화됩니다.
            </p>
            <ul
              className="text-xs text-muted"
              style={{
                margin: '4px 0',
                padding: '10px 14px 10px 28px',
                background: '#f4f4f5',
                border: '1px solid #a3a3a3',
                borderRadius: 8,
                lineHeight: 1.7,
              }}
            >
              <li>정형 현황 입력값 전체(미설정 상태) 및 암호화된 증적 실물 파일</li>
              <li>평가 이력, 개선 과제(Action Items), 알림 설정 · 발송 이력</li>
              <li>분산 에이전트(gRPC) 등록 정보 및 수집 관측 데이터</li>
              <li>데이터 인벤토리 및 도메인팀 아키텍처 · 개인정보 흐름 취합 내역</li>
              <li>임포트된 사내 사규 문서 및 통합 사규 팩(<code>internal-policy</code>)</li>
              <li>법령 개정 제안, 대조 분석 보고서 및 감사 로그(해시 체인 재시작)</li>
            </ul>
            <p className="text-xs text-muted" style={{ margin: 0 }}>
              ※ 기본 평가 규칙셋 및 로컬 법령 기준선(<code>laws/*.md</code>)은 유지됩니다.
            </p>
            {dataError && (
              <p className="text-xs text-fail" style={{ margin: 0 }}>
                {dataError}
              </p>
            )}
            <div className="modal-actions" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
              <div>
                {canLoadDemo && (
                  <button
                    type="button"
                    className="btn btn-outline"
                    disabled={dataBusy !== null}
                    onClick={() => void handleLoadDemoData()}
                  >
                    <Database size={14} />{' '}
                    {dataBusy === 'demo' ? '데모 적재 중...' : '데모 데이터 불러오기'}
                  </button>
                )}
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  disabled={dataBusy !== null}
                  onClick={() => setShowDataModal(false)}
                >
                  취소
                </button>
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={dataBusy !== null}
                  onClick={() => void handleResetAllData()}
                >
                  <Trash2 size={14} />{' '}
                  {dataBusy === 'reset' ? '초기화 중...' : '전체 데이터 삭제'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* API 인증 토큰 로그인/전환 모달 */}
      {showAuthModal && (
        <div className="modal-backdrop">
          <form
            className="modal-card"
            onSubmit={async (e) => {
              e.preventDefault();
              setApiToken(tokenInput);
              setShowAuthModal(false);
              await loadAll().catch(() => {});
            }}
          >
            <h3>API 토큰 인증 및 역할 전환</h3>
            <p className="text-sm text-muted" style={{ margin: 0 }}>
              현재 상태:{' '}
              <strong>
                {authInfo
                  ? `${authInfo.actor.name} · ${authInfo.actor.role} (${authInfo.authEnabled ? '운영 토큰 인증 활성' : '개발 모드'})`
                  : '미인증'}
              </strong>
            </p>
            {authMessage && (
              <p className="text-xs text-fail" style={{ margin: 0 }}>
                {authMessage}
              </p>
            )}
            <label className="form-field-row">
              <span>Bearer API 토큰 (서버 AUDITPULSE_API_TOKENS에 등록된 값)</span>
              <input
                type="password"
                className="input-text"
                placeholder="토큰 입력..."
                value={tokenInput}
                onChange={(e) => setTokenInput(e.target.value)}
              />
            </label>
            <div className="modal-actions">
              {hasApiToken() && (
                <button
                  type="button"
                  className="btn btn-danger"
                  onClick={async () => {
                    clearApiToken();
                    setShowAuthModal(false);
                    await loadAll().catch(() => {});
                  }}
                >
                  토큰 삭제 (로그아웃)
                </button>
              )}
              <button type="button" className="btn btn-outline" onClick={() => setShowAuthModal(false)}>
                닫기
              </button>
              <button type="submit" className="btn btn-primary" disabled={!tokenInput.trim()}>
                적용
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
