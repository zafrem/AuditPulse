import React, { useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ClipboardList,
  Clock,
  Database,
  Download,
  Eye,
  FileSpreadsheet,
  FileText,
  Play,
  ShieldAlert,
  TrendingUp,
  X,
  XCircle,
} from 'lucide-react';
import { api } from '../api';
import type {
  EvaluationHistoryItem,
  EvaluationRun,
  FrameworkControlStatus,
  FrameworkEvaluationView,
  FrameworkPackOverview,
  RuleEvaluationItem,
  SchedulerStatus,
  UnifiedStrictestBaseline,
} from '../types';

interface DashboardProps {
  evaluation: EvaluationRun | null;
  history: EvaluationHistoryItem[];
  scheduler: SchedulerStatus | null;
  frameworks?: FrameworkPackOverview[];
  loaded?: boolean;
  canLoadDemo?: boolean;
  onGoToPosture?: () => void;
  onLoadDemo?: () => Promise<void>;
  onRunNow: () => Promise<void>;
  onSelectHistory: (id: string) => Promise<void>;
  onUpdateScheduler: (payload: { enabled?: boolean; intervalSeconds?: number }) => Promise<void>;
}

const STATUS_BADGE: Record<RuleEvaluationItem['status'], { label: string; cls: string }> = {
  PASS: { label: '충족', cls: 'badge-pass' },
  WARN: { label: '만료임박', cls: 'badge-warn' },
  PARTIAL: { label: '부분충족', cls: 'badge-partial' },
  FAIL: { label: '미충족', cls: 'badge-fail' },
  'N/A': { label: '해당없음', cls: 'badge-na' },
  UNKNOWN: { label: '판정불가', cls: 'badge-unknown' },
};

const FW_STATUS_BADGE: Record<FrameworkControlStatus, { label: string; cls: string }> = {
  ...STATUS_BADGE,
  UNMAPPED: { label: '미매핑', cls: 'badge-na' },
};

const ComplianceGauge: React.FC<{ rate: number }> = ({ rate }) => {
  const r = 70;
  const circ = 2 * Math.PI * r;
  const offset = circ - (Math.max(0, Math.min(100, rate)) / 100) * circ;
  const strokeColor = rate >= 85 ? '#10b981' : rate >= 65 ? '#f59e0b' : '#ef4444';

  return (
    <div className="gauge-ring-wrap">
      <svg width="176" height="176" viewBox="0 0 176 176">
        <circle cx="88" cy="88" r={r} fill="none" stroke="#e2e8f0" strokeWidth="14" />
        <circle
          cx="88"
          cy="88"
          r={r}
          fill="none"
          stroke={strokeColor}
          strokeWidth="14"
          strokeLinecap="round"
          strokeDasharray={circ}
          strokeDashoffset={offset}
          transform="rotate(-90 88 88)"
          style={{ transition: 'stroke-dashoffset 0.55s ease, stroke 0.3s ease' }}
        />
      </svg>
      <div className="gauge-center">
        <span className="gauge-pct tabular" style={{ color: strokeColor }}>
          {rate}%
        </span>
        <span className="gauge-label">기준 준수율</span>
      </div>
    </div>
  );
};

const TrendSparkline: React.FC<{ history: EvaluationHistoryItem[] }> = ({ history }) => {
  const ordered = [...history].slice(0, 12).reverse();
  if (ordered.length < 2) {
    return (
      <div className="text-xs text-muted" style={{ padding: '20px 0' }}>
        평가가 2회 이상 누적되면 준수율 변화 추이 그래프가 표시됩니다.
      </div>
    );
  }

  const w = 420;
  const h = 76;
  const padX = 12;
  const padY = 10;
  const points = ordered.map((item, idx) => {
    const x = padX + (idx / (ordered.length - 1)) * (w - padX * 2);
    const y = h - padY - (item.complianceRate / 100) * (h - padY * 2);
    return { x, y, rate: item.complianceRate };
  });

  const linePath = points.map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(1)} ${p.y.toFixed(1)}`).join(' ');
  const areaPath = `${linePath} L ${points[points.length - 1].x.toFixed(1)} ${h} L ${points[0].x.toFixed(1)} ${h} Z`;

  return (
    <svg className="sparkline-svg" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
      <defs>
        <linearGradient id="trendGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="#2563eb" stopOpacity="0.28" />
          <stop offset="100%" stopColor="#2563eb" stopOpacity="0.02" />
        </linearGradient>
      </defs>
      <line x1={padX} y1={h * 0.25} x2={w - padX} y2={h * 0.25} stroke="#e2e8f0" strokeDasharray="3 3" />
      <line x1={padX} y1={h * 0.65} x2={w - padX} y2={h * 0.65} stroke="#e2e8f0" strokeDasharray="3 3" />
      <path d={areaPath} fill="url(#trendGrad)" />
      <path d={linePath} fill="none" stroke="#2563eb" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      {points.map((p, i) => (
        <circle key={i} cx={p.x} cy={p.y} r="3.5" fill="#ffffff" stroke="#2563eb" strokeWidth="2" />
      ))}
    </svg>
  );
};

export const Dashboard: React.FC<DashboardProps> = ({
  evaluation,
  history,
  scheduler,
  frameworks = [],
  loaded = false,
  canLoadDemo = false,
  onGoToPosture,
  onLoadDemo,
  onRunNow,
  onSelectHistory,
  onUpdateScheduler,
}) => {
  const [filterStatus, setFilterStatus] = useState<string>('ALL');
  const [selectedItem, setSelectedItem] = useState<RuleEvaluationItem | null>(null);
  const [busy, setBusy] = useState(false);
  const [opsDays, setOpsDays] = useState<number>(30);

  // 멀티 프레임워크 상세 드릴다운 상태
  const [selectedFrameworkId, setSelectedFrameworkId] = useState<string | null>(null);
  const [frameworkView, setFrameworkView] = useState<FrameworkEvaluationView | null>(null);
  const [frameworkLoading, setFrameworkLoading] = useState(false);
  const [frameworkError, setFrameworkError] = useState<string | null>(null);
  const [fwFilterStatus, setFwFilterStatus] = useState<string>('ALL');

  // 통합 최강 기준선(Unified Strictest Baseline) 상태
  const [showBaseline, setShowBaseline] = useState(false);
  const [baselineIds, setBaselineIds] = useState<string[]>([]);
  const [baseline, setBaseline] = useState<UnifiedStrictestBaseline | null>(null);
  const [baselineOnlyDivergent, setBaselineOnlyDivergent] = useState(false);

  useEffect(() => {
    if (!showBaseline || !evaluation) return;
    let cancelled = false;
    api
      .getFrameworkBaseline(baselineIds.length > 0 ? baselineIds : undefined)
      .then((res) => {
        if (!cancelled) setBaseline(res);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [showBaseline, baselineIds, evaluation?.id]);

  useEffect(() => {
    if (!selectedFrameworkId || !evaluation) {
      setFrameworkView(null);
      return;
    }
    let cancelled = false;
    setFrameworkLoading(true);
    setFrameworkError(null);
    api
      .evaluateFramework(selectedFrameworkId)
      .then((view) => {
        if (!cancelled) setFrameworkView(view);
      })
      .catch((err) => {
        if (!cancelled) setFrameworkError((err as Error).message);
      })
      .finally(() => {
        if (!cancelled) setFrameworkLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedFrameworkId, evaluation?.id]);

  const filteredFrameworkControls = useMemo(() => {
    if (!frameworkView) return [];
    if (fwFilterStatus === 'ALL') return frameworkView.controls;
    if (fwFilterStatus === 'ISSUES') {
      return frameworkView.controls.filter(
        (c) => c.status === 'FAIL' || c.status === 'PARTIAL' || c.status === 'WARN' || c.status === 'UNKNOWN',
      );
    }
    return frameworkView.controls.filter((c) => c.status === fwFilterStatus);
  }, [frameworkView, fwFilterStatus]);

  const filteredResults = useMemo(() => {
    if (!evaluation) return [];
    if (filterStatus === 'ALL') return evaluation.results;
    if (filterStatus === 'ISSUES') {
      return evaluation.results.filter(
        (r) => r.status === 'FAIL' || r.status === 'PARTIAL' || r.status === 'WARN' || r.status === 'UNKNOWN',
      );
    }
    return evaluation.results.filter((r) => r.status === filterStatus);
  }, [evaluation, filterStatus]);

  const handleRun = async () => {
    setBusy(true);
    try {
      await onRunNow();
    } finally {
      setBusy(false);
    }
  };

  if (!evaluation) {
    if (!loaded) {
      return <div className="card">평가 데이터를 불러오는 중입니다...</div>;
    }
    return (
      <div className="card" style={{ textAlign: 'center', padding: '48px 28px' }}>
        <div style={{ display: 'inline-flex', padding: 14, borderRadius: 16, background: '#f1f5f9', marginBottom: 14 }}>
          <Database size={28} color="#475569" />
        </div>
        <h2 style={{ margin: '0 0 8px', fontSize: 19 }}>평가 데이터가 없습니다 (초기화 상태)</h2>
        <p className="text-sm text-muted" style={{ maxWidth: 520, margin: '0 auto 20px', lineHeight: 1.65 }}>
          모든 운영 데이터가 삭제된 깨끗한 상태입니다. 정형 현황을 직접 입력해 컴플라이언스 점검을 시작하거나,
          GitHub에 포함된 데모 데이터셋을 불러와 기능을 바로 체험할 수 있습니다.
        </p>
        <div style={{ display: 'flex', justifyContent: 'center', gap: 10, flexWrap: 'wrap' }}>
          {onGoToPosture && (
            <button type="button" className="btn btn-primary" onClick={onGoToPosture}>
              <ClipboardList size={15} /> 정형 현황 입력하기
            </button>
          )}
          <button type="button" className="btn btn-outline" disabled={busy} onClick={() => void handleRun()}>
            <Play size={15} /> {busy ? '분석 중...' : '지금 즉시 분석 (빈 기준선)'}
          </button>
          {canLoadDemo && onLoadDemo && (
            <button
              type="button"
              className="btn btn-outline"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onLoadDemo();
                } finally {
                  setBusy(false);
                }
              }}
            >
              <Database size={15} /> 데모 데이터 불러오기
            </button>
          )}
        </div>
      </div>
    );
  }

  const { summary } = evaluation;

  return (
    <div className="stack-lg">
      {/* 상단 상시 모니터링 & 5종 리포트 툴바 */}
      <div className="control-bar">
        <div className="control-bar-left">
          <div className="monitor-pill">
            <span className={`live-dot ${scheduler?.enabled ? 'pulse' : 'off'}`} />
            <Activity size={14} className={scheduler?.enabled ? 'pulse-green' : 'text-muted'} />
            <span>
              상시 분석:{' '}
              <strong className="tabular">
                {scheduler?.enabled ? `활성 (매 ${scheduler.intervalSeconds}초)` : '일시중지'}
              </strong>
            </span>
          </div>
          {scheduler && (
            <div className="monitor-controls">
              <button
                className="btn btn-sm btn-outline"
                onClick={() => onUpdateScheduler({ enabled: !scheduler.enabled })}
              >
                {scheduler.enabled ? '일시중지' : '감시 시작'}
              </button>
              <select
                className="select-sm"
                value={scheduler.intervalSeconds}
                onChange={(e) => onUpdateScheduler({ intervalSeconds: Number(e.target.value) })}
              >
                <option value={30}>30초 (데모)</option>
                <option value={300}>5분 주기</option>
                <option value={3600}>1시간 주기</option>
                <option value={86400}>24시간 주기</option>
              </select>
              <button className="btn btn-sm btn-primary" onClick={handleRun} disabled={busy}>
                <Play size={14} /> {busy ? '분석 중...' : '지금 즉시 분석'}
              </button>
            </div>
          )}
        </div>

        <div className="report-bar">
          <span className="report-label">리포트 추출:</span>
          <button type="button" className="btn btn-sm btn-report" onClick={() => void api.downloadReport(evaluation.id, 'pdf')}>
            <FileText size={14} /> PDF
          </button>
          <button type="button" className="btn btn-sm btn-report" onClick={() => void api.downloadReport(evaluation.id, 'xlsx')}>
            <FileSpreadsheet size={14} /> Excel
          </button>
          <button type="button" className="btn btn-sm btn-outline" onClick={() => void api.downloadReport(evaluation.id, 'csv')}>
            <Download size={14} /> CSV
          </button>
          <button type="button" className="btn btn-sm btn-outline" onClick={() => void api.downloadReport(evaluation.id, 'md')}>
            <Download size={14} /> MD
          </button>
          <button type="button" className="btn btn-sm btn-outline" onClick={() => void api.downloadReport(evaluation.id, 'json')}>
            <Download size={14} /> JSON
          </button>
          <span className="report-label" style={{ marginLeft: 4 }}>
            심사 제출:
          </span>
          <button type="button" className="btn btn-sm btn-report" onClick={() => void api.downloadCertification('xlsx')}>
            <FileSpreadsheet size={14} /> 인증패키지 (Excel)
          </button>
          <button type="button" className="btn btn-sm btn-outline" onClick={() => void api.downloadCertification('md')}>
            <Download size={14} /> MD
          </button>
          <span className="report-label" style={{ marginLeft: 4 }}>
            상시 점검:
          </span>
          <select
            className="select-sm"
            aria-label="상시 점검 리포트 기간"
            value={opsDays}
            onChange={(e) => setOpsDays(Number(e.target.value))}
          >
            <option value={7}>최근 7일</option>
            <option value={30}>최근 30일</option>
            <option value={90}>최근 90일</option>
          </select>
          <button
            type="button"
            className="btn btn-sm btn-report"
            onClick={() => void api.downloadContinuousReport(opsDays, 'xlsx')}
          >
            <FileSpreadsheet size={14} /> 운영리포트 (Excel)
          </button>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => void api.downloadContinuousReport(opsDays, 'md')}
          >
            <Download size={14} /> MD
          </button>
        </div>
      </div>

      {/* 멀티 프레임워크 동시 준수 현황 (Collect Once, Comply Many) */}
      {frameworks.length > 0 && (
        <div className="card">
          <div className="flex-between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
            <div>
              <h3 className="card-title" style={{ margin: 0 }}>
                멀티 프레임워크 동시 준수 현황 (Collect Once, Comply Many)
              </h3>
              <p className="text-xs text-muted" style={{ marginTop: 2 }}>
                한 번 수집한 공통 팩트를 내장 프레임워크 팩(<code>frameworks/*</code>)별 기준에 자동 매핑한 결과입니다. 카드를 클릭하면 통제항목별 상세 판정표를 바로 확인할 수 있습니다.
              </p>
            </div>
            <button
              type="button"
              className={`btn btn-sm ${showBaseline ? 'btn-primary' : 'btn-outline'}`}
              onClick={() => {
                if (!showBaseline && baselineIds.length === 0) {
                  setBaselineIds(frameworks.map((f) => f.id));
                }
                setShowBaseline((v) => !v);
              }}
            >
              {showBaseline ? '통합 최강 기준선 닫기' : '통합 최강 기준선 비교'}
            </button>
          </div>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
              gap: 12,
            }}
          >
            {frameworks.map((fw) => {
              const s = fw.summary;
              const isSelected = selectedFrameworkId === fw.id;
              return (
                <div
                  key={fw.id}
                  role="button"
                  tabIndex={0}
                  onClick={() => {
                    setFwFilterStatus('ALL');
                    setSelectedFrameworkId((prev) => (prev === fw.id ? null : fw.id));
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      setFwFilterStatus('ALL');
                      setSelectedFrameworkId((prev) => (prev === fw.id ? null : fw.id));
                    }
                  }}
                  style={{
                    border: isSelected ? '2px solid #2563eb' : '1px solid #e2e8f0',
                    borderRadius: 10,
                    padding: 14,
                    background: isSelected ? '#eff6ff' : fw.isDefault ? '#f8fafc' : '#ffffff',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 8,
                    cursor: 'pointer',
                    transition: 'border-color 0.15s ease, background 0.15s ease',
                  }}
                >
                  <div className="flex-between">
                    <div>
                      <strong>{fw.shortName}</strong>{' '}
                      <span className="badge badge-na">{fw.jurisdiction}</span>
                    </div>
                    <strong className="tabular" style={{ fontSize: 18, color: '#0f172a' }}>
                      {s ? `${s.complianceRate}%` : '-'}
                    </strong>
                  </div>
                  <div className="text-xs text-muted">{fw.name}</div>
                  {s && (
                    <div className="btn-row" style={{ gap: 6, flexWrap: 'wrap' }}>
                      <span className="badge badge-pass tabular">충족 {s.passCount}</span>
                      {s.warnCount > 0 && <span className="badge badge-warn tabular">임박 {s.warnCount}</span>}
                      <span className="badge badge-fail tabular">미충족 {s.failCount + s.partialCount}</span>
                      <span className="badge badge-unknown tabular">판정불가 {s.unknownCount}</span>
                      <span className="badge badge-na tabular">전체 {s.totalControls}</span>
                    </div>
                  )}
                  <div className="btn-row" style={{ marginTop: 4 }}>
                    <button
                      type="button"
                      className={`btn btn-sm ${isSelected ? 'btn-primary' : 'btn-outline'}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setFwFilterStatus('ALL');
                        setSelectedFrameworkId((prev) => (prev === fw.id ? null : fw.id));
                      }}
                    >
                      <Eye size={13} /> {isSelected ? '상세 닫기' : '상세 보기'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-outline"
                      onClick={(e) => {
                        e.stopPropagation();
                        void api.downloadFrameworkReport(fw.id, 'md');
                      }}
                    >
                      <Download size={13} /> MD
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-outline"
                      onClick={(e) => {
                        e.stopPropagation();
                        void api.downloadFrameworkReport(fw.id, 'json');
                      }}
                    >
                      <Download size={13} /> JSON
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm btn-outline"
                      title="통제별 폴더로 묶인 복호화 증적 ZIP + 색인 리포트 + SHA-256 매니페스트"
                      onClick={(e) => {
                        e.stopPropagation();
                        void api.downloadFrameworkBinderZip(fw.id);
                      }}
                    >
                      <Download size={13} /> 증적 ZIP
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* 통합 최강 기준선(Unified Strictest Baseline) 패널 */}
          {showBaseline && (
            <div style={{ marginTop: 16, paddingTop: 16, borderTop: '1px solid #e2e8f0' }} className="stack-md">
              <div className="flex-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <h4 style={{ margin: 0 }}>
                    통합 최강 기준선 (Unified Strictest Baseline)
                    {baseline && (
                      <>
                        {' '}
                        <span className="badge badge-pass tabular">충족률 {baseline.readinessRate}%</span>{' '}
                        {baseline.divergentCount > 0 && (
                          <span className="badge badge-warn tabular">인증별 임계치 상이 {baseline.divergentCount}건</span>
                        )}
                      </>
                    )}
                  </h4>
                  <p className="text-xs text-muted" style={{ margin: '4px 0 0' }}>
                    선택한 인증들을 한 번에 모두 통과하기 위해 필요한 팩트별 가장 엄격한 목표 기준을 자동 합성합니다.
                  </p>
                </div>
                <label className="text-xs" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={baselineOnlyDivergent}
                    onChange={(e) => setBaselineOnlyDivergent(e.target.checked)}
                  />
                  인증별 기준 상이(충돌) 항목만 보기
                </label>
              </div>

              <div className="btn-row" style={{ flexWrap: 'wrap', gap: 8 }}>
                {frameworks.map((fw) => {
                  const active = baselineIds.includes(fw.id);
                  return (
                    <button
                      key={fw.id}
                      type="button"
                      className={`btn btn-sm ${active ? 'btn-primary' : 'btn-outline'}`}
                      onClick={() =>
                        setBaselineIds((prev) => {
                          if (active) {
                            return prev.length > 1 ? prev.filter((id) => id !== fw.id) : prev;
                          }
                          return [...prev, fw.id];
                        })
                      }
                    >
                      {fw.shortName}
                    </button>
                  );
                })}
              </div>

              {baseline && (
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>정형 팩트</th>
                        <th>통합 최강 요구 기준</th>
                        <th>최강 기준 요구 인증</th>
                        <th>현재 판정</th>
                        <th>현재 관측값</th>
                      </tr>
                    </thead>
                    <tbody>
                      {baseline.items
                        .filter((it) => !baselineOnlyDivergent || it.hasDivergentThresholds)
                        .slice(0, 35)
                        .map((it) => {
                          const badge = STATUS_BADGE[it.currentStatus];
                          return (
                            <tr key={it.factKey}>
                              <td>
                                <strong>{it.label}</strong>
                                <div className="text-xs text-muted">
                                  <code>{it.factKey}</code> ({it.allFrameworks.length}개 인증 공통)
                                </div>
                              </td>
                              <td className="tabular text-xs">
                                <code>
                                  {it.strictestCondition.op} {JSON.stringify(it.strictestCondition.value)}
                                </code>
                                {it.hasDivergentThresholds && (
                                  <div style={{ marginTop: 3 }}>
                                    <span className="badge badge-warn">인증별 기준 상이</span>
                                  </div>
                                )}
                              </td>
                              <td>
                                <div className="btn-row" style={{ gap: 4, flexWrap: 'wrap' }}>
                                  {it.drivingFrameworks.map((df) => (
                                    <span key={df.frameworkId} className="badge badge-na">
                                      {df.shortName}
                                    </span>
                                  ))}
                                </div>
                              </td>
                              <td>
                                <span className={`badge ${badge.cls}`}>{badge.label}</span>
                              </td>
                              <td className="text-xs tabular">
                                {it.observedValue === null || it.observedValue === undefined
                                  ? '미입력'
                                  : JSON.stringify(it.observedValue)}
                              </td>
                            </tr>
                          );
                        })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {/* 선택한 프레임워크 통제항목 상세 드릴다운 패널 */}
          {selectedFrameworkId && (
            <div
              style={{
                marginTop: 16,
                paddingTop: 16,
                borderTop: '1px solid #e2e8f0',
              }}
            >
              {frameworkLoading && <div className="text-sm text-muted">프레임워크 통제별 상세 판정을 불러오는 중...</div>}
              {frameworkError && <div className="alert alert-error">{frameworkError}</div>}
              {frameworkView && !frameworkLoading && (
                <div className="stack-md">
                  <div className="flex-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                    <div>
                      <h4 style={{ margin: 0 }}>
                        {frameworkView.framework.name}{' '}
                        <span className="badge badge-na">{frameworkView.framework.version}</span>{' '}
                        <span className="badge badge-pass tabular">{frameworkView.summary.complianceRate}%</span>
                      </h4>
                      <p className="text-xs text-muted" style={{ margin: '4px 0 0' }}>
                        {frameworkView.framework.description} · 매핑 {frameworkView.summary.mappedControls}/
                        {frameworkView.summary.totalControls} (적용 {frameworkView.summary.applicableControls} · N/A{' '}
                        {frameworkView.summary.naCount} · 미매핑 {frameworkView.summary.unmappedCount})
                      </p>
                    </div>
                    <button
                      type="button"
                      className="btn btn-sm btn-outline"
                      onClick={() => setSelectedFrameworkId(null)}
                    >
                      <X size={14} /> 닫기
                    </button>
                  </div>

                  {/* 영역별 요약 바 */}
                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                      gap: 10,
                    }}
                  >
                    {frameworkView.domainSummaries.map((d) => (
                      <div
                        key={d.domain}
                        style={{
                          border: '1px solid #e2e8f0',
                          borderRadius: 8,
                          padding: 10,
                          background: '#f8fafc',
                        }}
                      >
                        <div className="flex-between text-xs">
                          <strong>{d.domain}</strong>
                          <strong className="tabular">{d.complianceRate}%</strong>
                        </div>
                        <div className="progress-track" style={{ margin: '6px 0' }}>
                          <div
                            className="progress-fill"
                            style={{
                              width: `${d.complianceRate}%`,
                              background: d.complianceRate >= 85 ? '#10b981' : d.complianceRate >= 65 ? '#f59e0b' : '#ef4444',
                            }}
                          />
                        </div>
                        <div className="text-xs text-muted tabular">
                          충족 {d.pass} · 임박 {d.warn} · 미충족 {d.fail + d.partial} · 판정불가 {d.unknown}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* 상태 필터 */}
                  <div className="btn-row" style={{ flexWrap: 'wrap', gap: 6 }}>
                    {[
                      { key: 'ALL', label: `전체 (${frameworkView.controls.length})` },
                      {
                        key: 'ISSUES',
                        label: `조치 필요 (${frameworkView.summary.failCount + frameworkView.summary.partialCount + frameworkView.summary.warnCount + frameworkView.summary.unknownCount})`,
                      },
                      { key: 'FAIL', label: `미충족 (${frameworkView.summary.failCount})` },
                      { key: 'UNKNOWN', label: `판정불가 (${frameworkView.summary.unknownCount})` },
                      { key: 'PASS', label: `충족 (${frameworkView.summary.passCount})` },
                      { key: 'N/A', label: `해당없음 (${frameworkView.summary.naCount})` },
                    ].map((f) => (
                      <button
                        key={f.key}
                        type="button"
                        className={`btn btn-sm ${fwFilterStatus === f.key ? 'btn-primary' : 'btn-outline'}`}
                        onClick={() => setFwFilterStatus(f.key)}
                      >
                        {f.label}
                      </button>
                    ))}
                  </div>

                  {/* 통제항목별 상세 표 */}
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th style={{ width: 96 }}>코드</th>
                          <th style={{ width: 220 }}>통제항목</th>
                          <th style={{ width: 150 }}>영역</th>
                          <th style={{ width: 90 }}>상태</th>
                          <th style={{ width: 160 }}>연계 규칙</th>
                          <th>판정 근거</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredFrameworkControls.map((ctrl) => {
                          const badge = FW_STATUS_BADGE[ctrl.status];
                          return (
                            <tr key={ctrl.code}>
                              <td className="tabular">
                                <code>{ctrl.code}</code>
                              </td>
                              <td>
                                <strong>{ctrl.name}</strong>
                              </td>
                              <td className="text-xs text-muted">{ctrl.domain}</td>
                              <td>
                                <span className={`badge ${badge.cls}`}>{badge.label}</span>
                              </td>
                              <td className="text-xs">
                                {ctrl.linkedRuleIds.length > 0 ? ctrl.linkedRuleIds.join(', ') : '-'}
                              </td>
                              <td className="text-xs text-muted">{ctrl.reasons.join(' / ')}</td>
                            </tr>
                          );
                        })}
                        {filteredFrameworkControls.length === 0 && (
                          <tr>
                            <td colSpan={6} className="text-center text-muted text-sm">
                              선택한 상태에 해당하는 통제항목이 없습니다.
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Executive Overview: 원형 게이지 + KPI 3카드 + 추이 스파크라인 */}
      <div className="exec-grid">
        <div className="card gauge-card">
          <ComplianceGauge rate={summary.complianceRate} />
          <div className="btn-row" style={{ justifyContent: 'center' }}>
            {summary.deltaRate !== null && summary.deltaRate !== 0 && (
              <span className={`delta-chip tabular ${summary.deltaRate > 0 ? 'badge-pass' : 'badge-fail'}`}>
                직전 대비 {summary.deltaRate > 0 ? `+${summary.deltaRate}%p` : `${summary.deltaRate}%p`}
              </span>
            )}
            <span className="badge badge-na tabular">
              적용 {summary.applicableRules} / 전체 {summary.totalRules} (N/A {summary.naCount} · 판정불가{' '}
              {summary.unknownCount ?? 0})
            </span>
          </div>
          <div className="text-xs text-muted">
            평가 시각: {evaluation.executedAt.slice(0, 19).replace('T', ' ')} UTC
          </div>
        </div>

        <div className="kpi-stack">
          <div className="kpi-grid">
            <div className="card kpi-card kpi-pass">
              <div className="kpi-top">
                <span className="kpi-title">충족 (PASS)</span>
                <span className="kpi-icon-badge kpi-icon-pass">
                  <CheckCircle2 size={18} />
                </span>
              </div>
              <div className="kpi-value text-pass tabular">{summary.passCount}건</div>
              <div className="kpi-sub">정형 기준 및 증적 유효</div>
            </div>

            <div className="card kpi-card kpi-fail">
              <div className="kpi-top">
                <span className="kpi-title">미충족 (FAIL / PARTIAL)</span>
                <span className="kpi-icon-badge kpi-icon-fail">
                  <XCircle size={18} />
                </span>
              </div>
              <div className="kpi-value text-fail tabular">{summary.failCount + summary.partialCount}건</div>
              <div className="kpi-sub tabular">
                Critical {summary.criticalFailCount} · High {summary.highFailCount}
              </div>
            </div>

            <div className="card kpi-card kpi-warn">
              <div className="kpi-top">
                <span className="kpi-title">증적 만료 임박 (WARN)</span>
                <span className="kpi-icon-badge kpi-icon-warn">
                  <AlertTriangle size={18} />
                </span>
              </div>
              <div className="kpi-value text-warn tabular">{summary.warnCount}건</div>
              <div className="kpi-sub">D-30 이내 갱신 필요</div>
            </div>
          </div>

          <div className="card trend-card">
            <div className="trend-header">
              <span className="card-title" style={{ margin: 0, fontSize: 13.5 }}>
                <TrendingUp size={15} className="text-pass" /> 최근 평가 회차별 준수율 추이 ({Math.min(history.length, 12)}회)
              </span>
              <span className="text-xs text-muted tabular">규칙셋 {evaluation.rulesetVersion}</span>
            </div>
            <TrendSparkline history={history} />
          </div>
        </div>
      </div>

      {/* 영역별 스택드 프로그레스 바 & 스냅샷 이력 */}
      <div className="two-col">
        <div className="card">
          <h3 className="card-title">ISMS-P 3대 영역별 준수 현황</h3>
          <div className="domain-list">
            {summary.domainSummaries.map((d) => {
              const denom = Math.max(1, d.applicable);
              const passPct = (d.pass / denom) * 100;
              const warnPct = (d.warn / denom) * 100;
              const failPct = ((d.fail + d.partial) / denom) * 100;
              const unknownPct = ((d.unknown ?? 0) / denom) * 100;
              return (
                <div key={d.domain} className="domain-item">
                  <div className="domain-head">
                    <strong>{d.domain}</strong>
                    <span
                      className={`domain-rate tabular ${
                        d.complianceRate >= 85 ? 'text-pass' : d.complianceRate >= 65 ? 'text-warn' : 'text-fail'
                      }`}
                    >
                      {d.complianceRate}%
                    </span>
                  </div>
                  <div className="stacked-track">
                    <div className="seg-pass" style={{ width: `${passPct}%` }} />
                    <div className="seg-warn" style={{ width: `${warnPct}%` }} />
                    <div className="seg-fail" style={{ width: `${failPct}%` }} />
                    <div className="seg-unknown" style={{ width: `${unknownPct}%` }} />
                  </div>
                  <div className="domain-legend tabular">
                    <span>충족 {d.pass}</span>
                    <span>만료임박 {d.warn}</span>
                    <span>미충족 {d.fail + d.partial}</span>
                    <span>판정불가 {d.unknown ?? 0}</span>
                    <span>해당없음 {d.na}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        <div className="card">
          <h3 className="card-title">
            <Clock size={16} /> 진단 스냅샷 이력 (클릭하여 시점 복원)
          </h3>
          <div className="history-list">
            {history.slice(0, 6).map((h) => (
              <button
                key={h.id}
                className={`history-row ${h.id === evaluation.id ? 'active' : ''}`}
                onClick={() => onSelectHistory(h.id)}
              >
                <div>
                  <div className="history-id tabular">
                    <span className="trigger-tag">{h.trigger}</span> {h.executedAt.slice(0, 19).replace('T', ' ')}
                  </div>
                  <div className="history-meta tabular">
                    미충족 {h.failCount} · 임박 {h.warnCount} · 충족 {h.passCount}
                  </div>
                </div>
                <strong className={`tabular ${h.complianceRate >= 85 ? 'text-pass' : 'text-fail'}`}>
                  {h.complianceRate}%
                </strong>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* 통제항목 판정 매트릭스 */}
      <div className="card">
        <div className="section-header">
          <div>
            <h3 className="card-title">통제항목별 법령 대조 결과 ({filteredResults.length}건)</h3>
            <p className="text-muted text-sm" style={{ margin: 0 }}>
              평가 ID <code>{evaluation.id}</code> · 행을 클릭하면 법령 근거 조항과 정형 입력 출처를 확인할 수 있습니다.
            </p>
          </div>
          <div className="filter-pills">
            {[
              ['ALL', '전체'],
              ['ISSUES', '미충족+임박'],
              ['FAIL', '미충족'],
              ['WARN', '만료임박'],
              ['UNKNOWN', '판정불가'],
              ['PASS', '충족'],
              ['N/A', '해당없음'],
            ].map(([val, lbl]) => (
              <button
                key={val}
                className={`pill ${filterStatus === val ? 'active' : ''}`}
                onClick={() => setFilterStatus(val)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>상태</th>
                <th>코드</th>
                <th>심각도</th>
                <th>진단 항목</th>
                <th>법령 근거</th>
                <th>판정 사유</th>
              </tr>
            </thead>
            <tbody>
              {filteredResults.map((item) => {
                const badge = STATUS_BADGE[item.status];
                return (
                  <tr
                    key={item.ruleId}
                    className={`clickable-row ${selectedItem?.ruleId === item.ruleId ? 'selected-row' : ''}`}
                    onClick={() => setSelectedItem(item)}
                  >
                    <td>
                      <span className={`badge ${badge.cls}`}>{badge.label}</span>
                    </td>
                    <td>
                      <code>{item.ismspControlCode}</code>
                    </td>
                    <td>
                      <span className={`sev-tag sev-${item.severity.toLowerCase()}`}>{item.severity}</span>
                    </td>
                    <td>
                      <strong>{item.title}</strong>
                      <div className="text-xs text-muted">{item.domain}</div>
                    </td>
                    <td className="text-sm">
                      {item.lawReferences.map((l, i) => (
                        <div key={i}>
                          {l.lawName} <strong>{l.article}</strong>
                        </div>
                      ))}
                    </td>
                    <td className="text-sm">{item.reason}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* 항목 상세 드릴다운 */}
      {selectedItem && (
        <div className="card detail-panel">
          <div className="section-header">
            <h3 className="card-title">
              <ShieldAlert size={18} className="text-fail" /> [{selectedItem.ismspControlCode}] {selectedItem.title}
            </h3>
            <button className="btn btn-sm btn-outline" onClick={() => setSelectedItem(null)}>
              닫기
            </button>
          </div>

          <div className="detail-grid">
            <div>
              <h4>판정 근거 및 관찰된 정형 입력값</h4>
              <p className="text-sm">{selectedItem.reason}</p>
              {selectedItem.dataQuality && selectedItem.dataQuality.length > 0 && (
                <ul className="dq-list">
                  {selectedItem.dataQuality.map((q) => (
                    <li key={`${q.factKey}-${q.issue}`}>{q.detail}</li>
                  ))}
                </ul>
              )}
              <ul className="fact-list">
                {Object.entries(selectedItem.observedFacts).map(([k, v]) => (
                  <li key={k}>
                    <code>{k}</code> = <strong>{JSON.stringify(v.value)}</strong>{' '}
                    <span className="source-chip">{v.source}</span>
                  </li>
                ))}
              </ul>
              {selectedItem.evidenceStatus && (
                <div className="evidence-box">
                  <strong>증적 상태:</strong>{' '}
                  {selectedItem.evidenceStatus.attached ? (
                    <>
                      {selectedItem.evidenceStatus.fileName} (승인일: {selectedItem.evidenceStatus.approvedDate} /
                      만료일: {selectedItem.evidenceStatus.expiresDate} / D-{selectedItem.evidenceStatus.daysRemaining})
                      <div className="text-xs text-muted" style={{ marginTop: 4 }}>
                        SHA-256: <code>{selectedItem.evidenceStatus.sha256}</code>
                      </div>
                    </>
                  ) : (
                    <span className="text-fail">필수 증적 미첨부</span>
                  )}
                </div>
              )}
            </div>

            <div>
              <h4>관련 법령 원문 요약</h4>
              {selectedItem.lawReferences.map((l, idx) => (
                <div key={idx} className="law-quote">
                  <strong>
                    {l.lawName} {l.article}
                  </strong>{' '}
                  <span className="text-xs text-muted">(시행일 {l.effectiveDate})</span>
                  <p className="text-sm" style={{ margin: '4px 0 0' }}>
                    {l.summary}
                  </p>
                </div>
              ))}
              <h4>보완 권고 조치</h4>
              <div className="remediation-box">
                <strong>{selectedItem.remediation.title}</strong>
                <p className="text-sm" style={{ margin: '4px 0 0' }}>
                  {selectedItem.remediation.action}
                </p>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
