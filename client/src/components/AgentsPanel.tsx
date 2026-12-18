import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Cpu, Radio, RefreshCw, Search, Send, Server } from 'lucide-react';
import { api } from '../api';
import type { AgentListQuery, AgentNodeView, AgentsOverviewResponse } from '../types';
import { AgentGroupsPanel } from './AgentGroupsPanel';

interface AgentsPanelProps {
  data: AgentsOverviewResponse | null;
  onRefresh: () => Promise<void>;
}

const ZONE_LABELS: Record<string, string> = {
  NETWORK_ZONE_DMZ: 'DMZ',
  NETWORK_ZONE_INTERNAL_APP: '내부 앱망',
  NETWORK_ZONE_INTERNAL_DB: '내부 DB망',
  NETWORK_ZONE_CLOUD_VPC: '클라우드 VPC',
  NETWORK_ZONE_MANAGEMENT: '관리망',
  NETWORK_ZONE_CORP_ENDPOINT: '업무 단말',
};

const TYPE_LABELS: Record<string, string> = {
  AGENT_TYPE_CLOUD_AWS: 'Cloud (AWS)',
  AGENT_TYPE_HOST_LINUX: 'Host (Linux)',
  AGENT_TYPE_HOST_MACOS: 'Host (macOS)',
  AGENT_TYPE_HOST_WINDOWS: 'Host (Windows)',
  AGENT_TYPE_DB_INSPECTOR: 'DB · IdP Inspector',
  AGENT_TYPE_IDP_CONNECTOR: 'IdP Connector',
};

const PAGE_SIZE = 60;
type HealthFilter = NonNullable<AgentListQuery['health']>;
const HEALTH_LABELS: Record<HealthFilter, string> = { offline: '오프라인', degraded: '지연', online: '정상' };

export const AgentsPanel: React.FC<AgentsPanelProps> = ({ data, onRefresh }) => {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [health, setHealth] = useState<HealthFilter | ''>('');
  const [typeFilter, setTypeFilter] = useState('');
  const [labelFilter, setLabelFilter] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [filtered, setFiltered] = useState<{ agents: AgentNodeView[]; matched: number } | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const reqSeq = useRef(0);

  const filterActive = Boolean(search.trim() || health || typeFilter || labelFilter);

  // 필터·검색은 서버에서 수행한다(에이전트가 수천 대여도 화면에는 limit개만 내려받는다).
  useEffect(() => {
    if (!filterActive && limit <= PAGE_SIZE) {
      setFiltered(null);
      return;
    }
    const seq = ++reqSeq.current;
    const t = setTimeout(() => {
      api
        .getAgents({
          q: search.trim() || undefined,
          health: health || undefined,
          type: typeFilter || undefined,
          label: labelFilter || undefined,
          agentLimit: limit,
          topN: 1,
        })
        .then((res) => {
          if (seq !== reqSeq.current) return;
          setFiltered({ agents: res.agents, matched: res.agentsMatched });
          setListError(null);
        })
        .catch((e: unknown) => {
          if (seq === reqSeq.current) setListError(e instanceof Error ? e.message : '목록을 불러오지 못했습니다.');
        });
    }, 250);
    return () => clearTimeout(t);
  }, [search, health, typeFilter, labelFilter, limit, filterActive]);

  const resetFilters = () => {
    setSearch('');
    setHealth('');
    setTypeFilter('');
    setLabelFilter('');
    setLimit(PAGE_SIZE);
  };

  const handleCollectNow = async (agentId: string, name: string) => {
    setBusyId(agentId);
    setNotice(null);
    try {
      const res = await api.triggerAgentCollectNow(agentId);
      setNotice(
        res.command.delivered
          ? `[${name}] ControlStream으로 즉시 수집 명령(${res.command.commandId})을 실시간 전달했습니다.`
          : `[${name}] 즉시 수집 명령(${res.command.commandId})을 대기열에 등록했습니다(다음 Heartbeat 시 전달).`,
      );
      await onRefresh();
    } finally {
      setBusyId(null);
    }
  };

  const summary = data?.agentSummary;
  const allAgents = data?.agents ?? [];
  const shownAgents = (filtered ? filtered.agents : allAgents).slice(0, limit);
  const matched = filtered ? filtered.matched : (data?.agentsMatched ?? allAgents.length);
  const totalAgents = summary?.total ?? allAgents.length;
  const offlineCount = summary?.offline ?? allAgents.filter((a) => a.healthState === 'AGENT_HEALTH_STATE_OFFLINE').length;
  const onlineCount = totalAgents - offlineCount;
  const factKeys = useMemo(() => (data?.aggregatedFacts ?? []).map((f) => f.factKey), [data?.aggregatedFacts]);

  return (
    <div className="stack-lg">
      {/* gRPC Agent Manager 히어로 바 */}
      <div className="hero-card section-header" style={{ marginBottom: 0 }}>
        <div>
          <h3 className="card-title" style={{ color: '#ffffff' }}>
            <Radio size={18} className="pulse-green" /> gRPC Agent Manager{' '}
            <code>{data?.protoPackage ?? 'auditpulse.agent.v1.AgentManager'}</code>
          </h3>
          <p className="text-sm text-muted" style={{ margin: '4px 0 0' }}>
            수신 포트 <code>0.0.0.0:{data?.grpcPort ?? 50051}</code> · 등록 에이전트{' '}
            <strong style={{ color: '#fff' }} className="tabular">
              {totalAgents.toLocaleString()}대
            </strong>{' '}
            (온라인 {onlineCount} · 오프라인 {offlineCount}) · 개인정보 원문 없이 Protobuf <code>oneof</code> 정형
            설정만 수신
          </p>
          <p className="text-xs text-muted" style={{ margin: '6px 0 0' }}>
            터미널 실행: <code>npm run agents:once</code> (1회 일괄 수집) · <code>npm run agents</code> (상시 연결
            모드)
          </p>
        </div>
        <button className="btn btn-ghost-dark" onClick={onRefresh}>
          <RefreshCw size={15} /> 새로고침
        </button>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}

      {/* 분산 에이전트 노드 카드 그리드 */}
      <div className="card">
        <h3 className="card-title">
          <Server size={16} /> 등록된 분산 Collector Agent ({totalAgents.toLocaleString()}대)
        </h3>

        {summary && summary.total > 0 && (
          <>
            <div className="fleet-summary">
              <div className="fleet-stat">
                <span className="text-xs text-muted">정상</span>
                <strong className="tabular">{summary.online.toLocaleString()}</strong>
              </div>
              <div className="fleet-stat">
                <span className="text-xs text-muted">지연(DEGRADED)</span>
                <strong className="tabular">{summary.degraded.toLocaleString()}</strong>
              </div>
              <div className="fleet-stat">
                <span className="text-xs text-muted">오프라인</span>
                <strong className="tabular" style={{ color: summary.offline > 0 ? 'var(--fail)' : undefined }}>
                  {summary.offline.toLocaleString()}
                </strong>
              </div>
            </div>

            <div className="fleet-filters" aria-label="에이전트 필터">
              <span className="text-xs text-muted">유형</span>
              {summary.byType.map((t) => (
                <button
                  key={t.value}
                  className={`filter-chip ${typeFilter === t.value ? 'on' : ''}`}
                  aria-pressed={typeFilter === t.value}
                  onClick={() => setTypeFilter(typeFilter === t.value ? '' : t.value)}
                >
                  {TYPE_LABELS[t.value] ?? t.value} <span className="tabular">{t.count}</span>
                  {t.offline > 0 && <span className="chip-off tabular">· 끊김 {t.offline}</span>}
                </button>
              ))}
            </div>
            {Object.entries(summary.byLabel).map(([key, values]) => (
              <div className="fleet-filters" key={key}>
                <span className="text-xs text-muted">
                  라벨 <code>{key}</code>
                </span>
                {values.slice(0, 12).map((v) => {
                  const id = `${key}=${v.value}`;
                  return (
                    <button
                      key={id}
                      className={`filter-chip ${labelFilter === id ? 'on' : ''}`}
                      aria-pressed={labelFilter === id}
                      onClick={() => setLabelFilter(labelFilter === id ? '' : id)}
                    >
                      {v.value} <span className="tabular">{v.count}</span>
                      {v.offline > 0 && <span className="chip-off tabular">· 끊김 {v.offline}</span>}
                    </button>
                  );
                })}
              </div>
            ))}

            {summary.offlineTop.length > 0 && !filterActive && (
              <div className="alert alert-warning" style={{ marginTop: 10 }}>
                응답이 가장 오래 끊긴 에이전트:{' '}
                {summary.offlineTop.slice(0, 5).map((o, i) => (
                  <span key={o.agentId}>
                    {i > 0 && ', '}
                    <strong>{o.displayName}</strong> (<code>{o.hostIdentifier}</code>, 마지막 HB{' '}
                    {o.lastHeartbeatAt.slice(0, 16).replace('T', ' ')})
                  </span>
                ))}
                {summary.offline > 5 && <> 외 {summary.offline - 5}대</>}
              </div>
            )}

            <div className="fleet-filters">
              <label className="text-xs text-muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                <Search size={13} />
                <input
                  className="input-text"
                  placeholder="이름 · 호스트 · 라벨 검색"
                  aria-label="에이전트 검색"
                  value={search}
                  onChange={(e) => {
                    setSearch(e.target.value);
                    setLimit(PAGE_SIZE);
                  }}
                />
              </label>
              {(['offline', 'degraded', 'online'] as HealthFilter[]).map((h) => (
                <button
                  key={h}
                  className={`filter-chip ${health === h ? 'on' : ''}`}
                  aria-pressed={health === h}
                  onClick={() => {
                    setHealth(health === h ? '' : h);
                    setLimit(PAGE_SIZE);
                  }}
                >
                  {HEALTH_LABELS[h]}
                </button>
              ))}
              {filterActive && (
                <button className="btn btn-xs btn-outline" onClick={resetFilters}>
                  필터 해제
                </button>
              )}
              <span className="text-xs text-muted tabular">
                {matched.toLocaleString()}대 중 {shownAgents.length.toLocaleString()}대 표시 · 이상(오프라인·지연) 우선
              </span>
            </div>
            {listError && <div className="alert alert-error">{listError}</div>}
          </>
        )}

        {totalAgents === 0 ? (
          <div className="evidence-box">
            아직 연결된 에이전트가 없습니다. 터미널에서 <code>npm run agents:once</code> 또는{' '}
            <code>npm run agents</code>를 실행하면 Cloud / Host / DB·IdP 3개 에이전트가 gRPC Protobuf로 자동 등록 및
            전송합니다.
          </div>
        ) : (
          <div className="agent-card-grid" style={{ marginTop: 12 }}>
            {shownAgents.map((a) => {
              const isOffline = a.healthState === 'AGENT_HEALTH_STATE_OFFLINE';
              return (
                <div key={a.agentId} className="agent-node-card">
                  <div className="agent-node-top">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                        <span className={`live-dot ${isOffline ? 'danger' : 'pulse'}`} />
                        <strong style={{ fontSize: 14.5 }}>{a.displayName}</strong>
                      </div>
                      <div className="text-xs text-muted" style={{ marginTop: 4 }}>
                        <code>{a.hostIdentifier}</code> · {a.osName}
                      </div>
                    </div>
                    <span className={`badge ${isOffline ? 'badge-fail' : 'badge-pass'}`}>
                      {isOffline ? 'OFFLINE' : 'ONLINE'}
                    </span>
                  </div>

                  <div className="agent-node-meta">
                    <span className="source-chip">{TYPE_LABELS[a.agentType] ?? a.agentType}</span>
                    <span className="badge badge-na">{ZONE_LABELS[a.networkZone] ?? a.networkZone}</span>
                  </div>

                  <div className="checkbox-group">
                    {a.capabilities.map((c) => (
                      <code key={c}>{c}</code>
                    ))}
                  </div>

                  <div className="agent-node-footer">
                    <div className="text-xs text-muted tabular">
                      <div>HB: {a.lastHeartbeatAt.slice(0, 19).replace('T', ' ')}</div>
                      <div>보고: {a.lastReportAt ? a.lastReportAt.slice(0, 19).replace('T', ' ') : '-'}</div>
                    </div>
                    <button
                      className="btn btn-xs btn-primary"
                      disabled={busyId === a.agentId}
                      onClick={() => handleCollectNow(a.agentId, a.displayName)}
                    >
                      <Send size={12} /> 즉시 수집
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
        {shownAgents.length < matched && (
          <div style={{ marginTop: 12, textAlign: 'center' }}>
            <button className="btn btn-sm btn-outline" onClick={() => setLimit((l) => l + PAGE_SIZE)}>
              {Math.min(PAGE_SIZE, matched - shownAgents.length)}대 더 보기
            </button>
          </div>
        )}
      </div>

      <AgentGroupsPanel factKeys={factKeys} scopeSummary={data?.scopeSummary ?? null} />

      {/* 보수적 집계 현황 (Worst-Case Aggregation) */}
      <div className="card">
        <h3 className="card-title">
          <Cpu size={16} /> 멀티 에이전트 보수적 집계 현황 (Worst-Case Aggregation ·{' '}
          {data?.aggregatedFacts.length ?? 0}개 항목)
        </h3>
        <p className="text-sm text-muted" style={{ marginTop: 0 }}>
          동일 <code>fact_key</code>가 여러 에이전트에서 수집되면 보수적 기준(AND / MIN / MAX / 최저 보안등급 / 교집합)으로
          집계해 중앙 평가 엔진에 자동 반영합니다.
        </p>

        {!data || data.aggregatedFacts.length === 0 ? (
          <div className="text-sm text-muted">에이전트로부터 수집된 팩트가 아직 없습니다.</div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Fact Key</th>
                  <th>집계 방식</th>
                  <th>최종 집계값</th>
                  <th>보고 에이전트</th>
                  <th>기준 결정(최약) 에이전트 · 대상 리소스</th>
                </tr>
              </thead>
              <tbody>
                {data.aggregatedFacts.map((agg) => (
                  <tr key={agg.factKey}>
                    <td>
                      <code>{agg.factKey}</code>
                    </td>
                    <td>
                      <span className="source-chip">{agg.aggregationMode}</span>
                    </td>
                    <td>
                      <strong className="tabular">{JSON.stringify(agg.aggregatedValue)}</strong>
                    </td>
                    <td className="tabular">{agg.contributingCount.toLocaleString()}건</td>
                    <td className="text-xs" style={{ minWidth: 260, wordBreak: 'break-all' }}>
                      {agg.weakestAgents.map((w, idx) => (
                        <div key={idx} style={{ marginBottom: 4 }}>
                          <strong>{w.displayName}</strong> (<code>{w.targetResource}</code>) ={' '}
                          <code>{JSON.stringify(w.value)}</code>
                          {w.evidenceSha256 && (
                            <span className="text-muted"> · sha256:{w.evidenceSha256.slice(0, 8)}</span>
                          )}
                        </div>
                      ))}
                      {(agg.weakestTotal ?? agg.weakestAgents.length) > agg.weakestAgents.length && (
                        <div className="text-muted">
                          외 {(agg.weakestTotal ?? 0) - agg.weakestAgents.length}건 (그룹별 집계에서 Top N·검색)
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 최근 Protobuf ReportFacts 수신 이력 */}
      <div className="card">
        <h3 className="card-title">최근 Protobuf ReportFacts 수신 이력 ({data?.recentReports.length ?? 0}건)</h3>
        {!data || data.recentReports.length === 0 ? (
          <div className="text-sm text-muted">수신 이력이 없습니다.</div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Report ID (멱등성 키)</th>
                  <th>에이전트</th>
                  <th>보고 시각 (UTC)</th>
                  <th>수용 / 거부</th>
                  <th>트리거된 평가 ID</th>
                </tr>
              </thead>
              <tbody>
                {data.recentReports.map((r) => (
                  <tr key={r.reportId}>
                    <td>
                      <code>{r.reportId}</code>
                    </td>
                    <td>{r.displayName}</td>
                    <td className="text-sm tabular">{r.reportedAt.slice(0, 19).replace('T', ' ')}</td>
                    <td>
                      <span className="badge badge-pass">수용 {r.acceptedCount}</span>{' '}
                      {r.rejectedCount > 0 && <span className="badge badge-fail">거부 {r.rejectedCount}</span>}
                    </td>
                    <td>
                      <code>{r.evaluationRunId ?? '-'}</code>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
};
