import React, { useCallback, useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, Layers, Save } from 'lucide-react';
import { api } from '../api';
import type {
  AggregatedFactSummary,
  GroupConfigResponse,
  GroupFactDetailResponse,
  GroupOverviewResponse,
  ScopeSummary,
} from '../types';

interface Props {
  /** 팩트 상세 선택지(기존 집계 목록의 factKey) */
  factKeys: string[];
  scopeSummary: ScopeSummary | null;
}

const TOP_N_OPTIONS = [5, 10, 20, 50];

function fmt(v: AggregatedFactSummary['aggregatedValue'] | null): string {
  return v === null ? '-' : JSON.stringify(v);
}

function rateClass(rate: number | null): string {
  if (rate === null) return 'rate-na';
  if (rate >= 90) return 'rate-good';
  if (rate >= 70) return 'rate-mid';
  return 'rate-bad';
}

export const AgentGroupsPanel: React.FC<Props> = ({ factKeys, scopeSummary }) => {
  const [config, setConfig] = useState<GroupConfigResponse | null>(null);
  const [draft, setDraft] = useState<string[]>([]);
  const [topN, setTopN] = useState(10);
  const [factKey, setFactKey] = useState('');
  const [overview, setOverview] = useState<GroupOverviewResponse | null>(null);
  const [detail, setDetail] = useState<GroupFactDetailResponse | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saveMsg, setSaveMsg] = useState<string | null>(null);

  useEffect(() => {
    api
      .getGroupConfig()
      .then((c) => {
        setConfig(c);
        setDraft(c.groupBy);
      })
      .catch((e: unknown) => setError(e instanceof Error ? e.message : '그룹 설정을 불러오지 못했습니다.'));
  }, []);

  const load = useCallback(async () => {
    if (!config) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.getAgentGroups({ groupBy: config.groupBy, topN, factKey: factKey || undefined });
      if (factKey) {
        setDetail(res as GroupFactDetailResponse);
        setOverview(null);
      } else {
        setOverview(res as GroupOverviewResponse);
        setDetail(null);
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : '그룹 집계를 불러오지 못했습니다.');
    } finally {
      setLoading(false);
    }
  }, [config, topN, factKey]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggleKey = (key: string) => {
    setSaveMsg(null);
    setDraft((cur) => {
      if (cur.includes(key)) return cur.filter((k) => k !== key);
      if (cur.length >= (config?.maxKeys ?? 3)) return cur;
      return [...cur, key];
    });
  };

  const save = async () => {
    setSaveMsg(null);
    setError(null);
    try {
      const res = await api.saveGroupConfig(draft);
      setConfig((c) => (c ? { ...c, groupBy: res.groupBy } : c));
      setExpanded(new Set());
      setSaveMsg('그룹 기준을 저장했습니다.');
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : '저장하지 못했습니다.');
    }
  };

  const toggleRow = (key: string) =>
    setExpanded((cur) => {
      const next = new Set(cur);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  const dirty = config ? draft.join(',') !== config.groupBy.join(',') : false;

  return (
    <div className="card">
      <h3 className="card-title">
        <Layers size={16} /> 그룹별 집계 · 최악 대상 Top {topN}
      </h3>
      <p className="text-sm text-muted" style={{ marginTop: 0 }}>
        자산 태그(상속 포함)로 수집 대상을 묶어 보여줍니다. 전사 판정은 그대로 <strong>최악값 기준</strong>이며, 이 화면은
        어느 그룹·대상이 결과를 결정하는지 찾기 위한 보기입니다. 충족률은 불리언 팩트만 센 값으로 규칙 엔진의 준수율과
        다릅니다.
      </p>

      {scopeSummary && (scopeSummary.excluded > 0 || scopeSummary.unmapped > 0 || scopeSummary.indirect > 0) && (
        <div className="scope-strip">
          <span className="badge badge-na">스코프 제외 {scopeSummary.excluded}건</span>
          <span className={`badge ${scopeSummary.unmapped > 0 ? 'badge-warn' : 'badge-na'}`}>
            자산 미매핑 {scopeSummary.unmapped}건
          </span>
          <span className="badge badge-na">간접 {scopeSummary.indirect}건</span>
          <span className="text-xs text-muted">
            미매핑 대상은 제외하지 않고 집계에 포함합니다. 인벤토리 자산의 <code>canonicalKey</code>를 수집 대상 이름과
            같게 맞추면 그룹에 반영됩니다.
            {scopeSummary.unmappedTargets.length > 0 && (
              <>
                {' '}
                예: <code>{scopeSummary.unmappedTargets.slice(0, 3).join(', ')}</code>
              </>
            )}
          </span>
        </div>
      )}

      <div className="group-toolbar">
        <div className="group-keys" role="group" aria-label="그룹 기준 태그">
          <span className="text-xs text-muted">그룹 기준</span>
          {(config?.availableKeys ?? []).map((k) => (
            <label key={k.key} className={`chip-toggle ${draft.includes(k.key) ? 'on' : ''}`}>
              <input type="checkbox" checked={draft.includes(k.key)} onChange={() => toggleKey(k.key)} />
              {k.label} <code>{k.key}</code>
            </label>
          ))}
          <button className="btn btn-xs btn-outline" disabled={!dirty || draft.length === 0} onClick={save}>
            <Save size={12} /> 기준 저장
          </button>
        </div>
        <div className="group-controls">
          <label className="text-xs text-muted">
            팩트{' '}
            <select className="input-select" value={factKey} onChange={(e) => setFactKey(e.target.value)}>
              <option value="">전체 개요</option>
              {factKeys.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </label>
          <label className="text-xs text-muted">
            Top N{' '}
            <select className="input-select" value={topN} onChange={(e) => setTopN(Number(e.target.value))}>
              {TOP_N_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {n}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {saveMsg && <div className="alert alert-success">{saveMsg}</div>}
      {error && <div className="alert alert-error">{error}</div>}
      {loading && !overview && !detail && <div className="text-sm text-muted">불러오는 중…</div>}

      {overview &&
        (overview.groups.length === 0 ? (
          <div className="text-sm text-muted">집계할 에이전트 관측값이 없습니다.</div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th />
                  <th>그룹 ({overview.groupBy.join(' · ')})</th>
                  <th>대상</th>
                  <th>충족률 (불리언 팩트)</th>
                  <th>미충족 팩트</th>
                  <th>오래된 관측</th>
                </tr>
              </thead>
              <tbody>
                {overview.groups.map((g) => {
                  const open = expanded.has(g.groupKey);
                  return (
                    <React.Fragment key={g.groupKey}>
                      <tr>
                        <td style={{ width: 28 }}>
                          {g.worstTargets.length > 0 && (
                            <button
                              className="btn btn-xs btn-ghost"
                              aria-expanded={open}
                              aria-label={`${g.groupKey} 최악 대상 ${open ? '접기' : '펼치기'}`}
                              onClick={() => toggleRow(g.groupKey)}
                            >
                              {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                            </button>
                          )}
                        </td>
                        <td>
                          <strong>{g.groupKey}</strong>
                        </td>
                        <td className="tabular">{g.targets.toLocaleString()}</td>
                        <td style={{ minWidth: 180 }}>
                          {g.passRate === null ? (
                            <span className="text-muted">불리언 관측 없음</span>
                          ) : (
                            <div className="rate-cell">
                              <div className="rate-bar" title={`충족 ${g.booleanPassed} / 미충족 ${g.booleanFailed}`}>
                                <div className={`rate-fill ${rateClass(g.passRate)}`} style={{ width: `${g.passRate}%` }} />
                              </div>
                              <span className="tabular">{g.passRate}%</span>
                            </div>
                          )}
                        </td>
                        <td className="tabular">{g.failingFacts}</td>
                        <td className="tabular">
                          {g.staleObservations > 0 ? (
                            <span className="badge badge-unknown">{g.staleObservations}</span>
                          ) : (
                            '-'
                          )}
                        </td>
                      </tr>
                      {open && (
                        <tr className="group-detail-row">
                          <td />
                          <td colSpan={5}>
                            <div className="text-xs text-muted" style={{ marginBottom: 6 }}>
                              미충족이 많은 대상 상위 {g.worstTargets.length}개 (미충족 대상 전체 {g.worstTargetsTotal}개)
                            </div>
                            <ul className="worst-list">
                              {g.worstTargets.map((w) => (
                                <li key={w.target}>
                                  <code>{w.target}</code> — 미충족 {w.failedFacts}개{' '}
                                  <span className="text-muted">
                                    ({w.failedFactKeys.join(', ')}
                                    {w.failedFacts > w.failedFactKeys.length ? ' …' : ''})
                                  </span>
                                </li>
                              ))}
                            </ul>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        ))}

      {detail && (
        <>
          <div className="text-sm" style={{ margin: '8px 0' }}>
            <code>{detail.factKey}</code> 전사 집계값{' '}
            <strong className="tabular">{fmt(detail.global?.aggregatedValue ?? null)}</strong>
            {detail.global && <span className="source-chip">{detail.global.aggregationMode}</span>}
          </div>
          {detail.groups.length === 0 ? (
            <div className="text-sm text-muted">이 팩트를 보고한 대상이 없습니다.</div>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>그룹 ({detail.groupBy.join(' · ')})</th>
                    <th>그룹 집계값</th>
                    <th>대상</th>
                    <th>충족 / 미충족</th>
                    <th>오래된</th>
                    <th>기준 결정(최약) 대상 Top {detail.topN}</th>
                  </tr>
                </thead>
                <tbody>
                  {detail.groups.map((g) => (
                    <tr key={g.groupKey}>
                      <td>
                        <strong>{g.groupKey}</strong>{' '}
                        {g.decidesGlobal && <span className="badge badge-fail">전사 판정에 기여</span>}
                      </td>
                      <td>
                        <strong className="tabular">{fmt(g.aggregatedValue)}</strong>
                      </td>
                      <td className="tabular">{g.total.toLocaleString()}</td>
                      <td className="tabular">{g.passed === null ? '-' : `${g.passed} / ${g.failed}`}</td>
                      <td className="tabular">{g.stale || '-'}</td>
                      <td className="text-xs" style={{ minWidth: 240, wordBreak: 'break-all' }}>
                        {g.weakest.map((w, i) => (
                          <div key={i}>
                            <code>{w.targetResource}</code> = <code>{JSON.stringify(w.value)}</code>
                          </div>
                        ))}
                        {g.weakestTotal > g.weakest.length && (
                          <div className="text-muted">외 {g.weakestTotal - g.weakest.length}건</div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
};
