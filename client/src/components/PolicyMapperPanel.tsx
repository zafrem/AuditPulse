import React, { useEffect, useState } from 'react';
import {
  CheckCircle2,
  Edit3,
  FileUp,
  Layers,
  Save,
  Sparkles,
  Upload,
} from 'lucide-react';
import { api } from '../api';
import { PolicyPortfolioView } from './PolicyPortfolioView';
import type {
  EvaluatedPolicyClause,
  FactFieldDefinition,
  PolicyCondition,
  PolicyMappingAnalysis,
  PolicyStrictness,
} from '../types';

interface PolicyMapperPanelProps {
  schema: FactFieldDefinition[];
  onPackPublished: () => Promise<void>;
}

const STRICTNESS_BADGE: Record<PolicyStrictness, { label: string; cls: string }> = {
  STRICTER: { label: '기준 강화', cls: 'badge-pass' },
  ALIGNED: { label: '기준 일치', cls: 'badge-na' },
  WEAKER: { label: '기준 완화', cls: 'badge-warn' },
  CUSTOM: { label: '자체 기준', cls: 'badge-unknown' },
};

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  PASS: { label: '충족', cls: 'badge-pass' },
  FAIL: { label: '미충족', cls: 'badge-fail' },
  WARN: { label: '주의', cls: 'badge-warn' },
  PARTIAL: { label: '부분', cls: 'badge-partial' },
  UNKNOWN: { label: '판정불가', cls: 'badge-unknown' },
  UNMAPPED: { label: '미매핑', cls: 'badge-na' },
};

export const PolicyMapperPanel: React.FC<PolicyMapperPanelProps> = ({ schema, onPackPublished }) => {
  const [mode, setMode] = useState<'portfolio' | 'single'>('portfolio');
  const [policyName, setPolicyName] = useState('사내 정보보호 기준선 정책');
  const [policyText, setPolicyText] = useState('');
  const [useLlm, setUseLlm] = useState(true);
  const [llmReady, setLlmReady] = useState(false);
  const [analysis, setAnalysis] = useState<PolicyMappingAnalysis | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // 인라인 조항 편집 상태
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editFact, setEditFact] = useState('');
  const [editOp, setEditOp] = useState<PolicyCondition['op']>('==');
  const [editValue, setEditValue] = useState('');
  const [editStrictness, setEditStrictness] = useState<PolicyStrictness>('ALIGNED');

  useEffect(() => {
    api
      .getCurrentPolicyMapping()
      .then((res) => {
        setLlmReady(res.llmReady);
        if (res.analysis) {
          setAnalysis(res.analysis);
          setPolicyName(res.analysis.policyName);
          setPolicyText(res.analysis.policyText);
        }
      })
      .catch(() => {});
  }, []);

  const handleLoadSample = async () => {
    setError(null);
    setMessage(null);
    const sample = await api.getPolicyMapperSample();
    setPolicyName(sample.policyName);
    setPolicyText(sample.policyText);
    setLlmReady(sample.llmReady);
    setMessage('샘플 사내 보안정책을 불러왔습니다. "해석 및 대조 분석"을 눌러보세요.');
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      setPolicyName(file.name.replace(/\.(md|txt)$/i, ''));
      setPolicyText(String(reader.result ?? ''));
      setMessage(`정책 파일(${file.name})을 불러왔습니다.`);
    };
    reader.readAsText(file, 'utf-8');
  };

  const handleAnalyze = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await api.analyzeInternalPolicy({ policyName, policyText, useLlm });
      setAnalysis(res.analysis);
      setLlmReady(res.llmReady);
      setMessage(
        `분석 완료 (${res.analysis.interpreterMode}) — 총 ${res.analysis.summary.totalClauses}개 조항 중 ${res.analysis.summary.mappedClauses}개 정형 매핑 완료`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const startEdit = (clause: EvaluatedPolicyClause) => {
    setEditingId(clause.clauseId);
    setEditFact(clause.condition?.fact ?? schema[0]?.key ?? '');
    setEditOp(clause.condition?.op ?? '==');
    setEditValue(
      clause.condition ? (Array.isArray(clause.condition.value) ? clause.condition.value.join(',') : String(clause.condition.value)) : 'true',
    );
    setEditStrictness(clause.strictness);
  };

  const saveEdit = async (clauseId: string) => {
    if (!analysis) return;
    const field = schema.find((f) => f.key === editFact);
    let parsedValue: boolean | string | number | string[] = editValue;
    if (field?.type === 'boolean') {
      parsedValue = editValue.trim().toLowerCase() === 'true';
    } else if (field?.type === 'integer' || field?.type === 'number') {
      parsedValue = Number(editValue);
    } else if (editOp === 'in' || editOp === 'contains_all' || field?.type === 'multi_select') {
      parsedValue = editValue
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
    }

    const nextClauses = analysis.clauses.map((c) =>
      c.clauseId === clauseId
        ? {
            ...c,
            mappedBy: 'MANUAL' as const,
            condition: editFact ? { fact: editFact, op: editOp, value: parsedValue } : null,
            strictness: editStrictness,
            rationale: '담당자 검토 후 수동 확정(HITL)',
          }
        : c,
    );
    setBusy(true);
    setError(null);
    try {
      const res = await api.updatePolicyMappingClauses(nextClauses);
      setAnalysis(res.analysis);
      setEditingId(null);
      setMessage(`${clauseId} 매핑 조건을 반영하고 실시간 재평가했습니다.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handlePublishPack = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await api.publishInternalPolicyPack();
      await onPackPublished();
      setMessage(
        `사내 정책 팩(frameworks/internal-policy, ${res.published.controlCount}개 조항)으로 등록했습니다. 대시보드 멀티 프레임워크 현황에서 바로 확인할 수 있습니다.`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack-lg">
      {/* 모드 전환: 다중 사규 임포트·충돌/부족 LLM 심층 분석 vs 단일 정책 조항별 편집 */}
      <div className="btn-row" style={{ gap: 8 }}>
        <button
          type="button"
          className={`btn btn-sm ${mode === 'portfolio' ? 'btn-primary' : 'btn-outline'}`}
          onClick={() => setMode('portfolio')}
        >
          다중 사규 임포트 · 충돌/부족 LLM 분석
        </button>
        <button
          type="button"
          className={`btn btn-sm ${mode === 'single' ? 'btn-primary' : 'btn-outline'}`}
          onClick={() => setMode('single')}
        >
          단일 정책 조항별 정형 편집기
        </button>
      </div>

      {mode === 'portfolio' && <PolicyPortfolioView onPackPublished={onPackPublished} />}

      {mode === 'single' && (
        <>
      {/* 1. 정책 입력 & 해석 실행 카드 */}
      <div className="card">
        <div className="flex-between" style={{ marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
          <div>
            <h3 className="card-title" style={{ margin: 0 }}>
              <Sparkles size={16} /> 사내 보안정책 매핑 · 비교분석 워크벤치
            </h3>
            <p className="text-xs text-muted" style={{ marginTop: 4 }}>
              회사 자체 보안지침(Markdown/텍스트)을 붙여넣으면 Claude LLM(또는 내장 휴리스틱)이 AuditPulse 정형 팩트와 외부 인증(ISMS-P · ISO 27001 · SOC 2)에 자동 매핑하고, 현재 실제 운영 현황과 결정론적으로 대조합니다.
            </p>
          </div>
          <div className="btn-row">
            <button type="button" className="btn btn-sm btn-outline" onClick={() => void handleLoadSample()}>
              샘플 정책 불러오기
            </button>
            <label className="btn btn-sm btn-outline" style={{ cursor: 'pointer' }}>
              <FileUp size={14} /> 파일 불러오기 (.md/.txt)
              <input type="file" accept=".md,.txt" style={{ display: 'none' }} onChange={handleFileUpload} />
            </label>
          </div>
        </div>

        <div className="stack-sm">
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              type="text"
              className="input"
              style={{ flex: 1, minWidth: 240 }}
              placeholder="사내 정책 문서명 (예: ACME 정보보호 지침 v2.1)"
              value={policyName}
              onChange={(e) => setPolicyName(e.target.value)}
            />
            <label className="text-xs" style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
              <input type="checkbox" checked={useLlm} onChange={(e) => setUseLlm(e.target.checked)} />
              <span>
                Claude LLM 해석 우선 사용 (
                {llmReady ? (
                  <strong className="text-pass">API 키 · 데이터 전송 허용됨</strong>
                ) : (
                  <span className="text-muted">키 미설정 또는 회사 데이터 전송 비허용 → 로컬 휴리스틱 폴백</span>
                )}
                )
              </span>
            </label>
          </div>

          <textarea
            className="input"
            rows={9}
            placeholder="사내 보안정책 조항을 번호나 글머리 기호로 입력하세요. (예: 1. IAM 액세스 키는 60일 이내 교체한다.)"
            value={policyText}
            onChange={(e) => setPolicyText(e.target.value)}
            style={{ fontFamily: 'monospace', fontSize: 13 }}
          />

          <div className="flex-between" style={{ flexWrap: 'wrap', gap: 8 }}>
            <span className="text-xs text-muted">
              ※ LLM 호출 시 정책 문구와 AuditPulse 공개 스키마 키만 전송하며, 회사 현황·증적·PII는 전송하지 않습니다. 최종 판정은 항상 결정론적 규칙 엔진이 수행합니다.
            </span>
            <div className="btn-row">
              <button
                type="button"
                className="btn btn-primary"
                disabled={busy || policyText.trim().length < 10}
                onClick={() => void handleAnalyze()}
              >
                <Sparkles size={14} /> {busy ? '분석 중...' : '정책 해석 및 대조 분석'}
              </button>
              {analysis && (
                <button
                  type="button"
                  className="btn btn-outline"
                  disabled={busy}
                  onClick={() => void handlePublishPack()}
                >
                  <Upload size={14} /> 프레임워크 팩(internal-policy)으로 등록
                </button>
              )}
            </div>
          </div>

          {message && <div className="alert-info">{message}</div>}
          {error && <div className="alert-danger">{error}</div>}
        </div>
      </div>

      {/* 2. 분석 요약 & 외부 프레임워크 커버리지 비교 */}
      {analysis && (
        <>
          <div className="kpi-grid">
            <div className="card kpi-card kpi-pass">
              <div className="kpi-top">
                <span className="kpi-title">사내 정책 준수율</span>
                <span className="kpi-icon-badge kpi-icon-pass">
                  <CheckCircle2 size={18} />
                </span>
              </div>
              <div className="kpi-value text-pass tabular">{analysis.summary.complianceRate}%</div>
              <div className="kpi-sub tabular">
                충족 {analysis.summary.passCount} · 미충족 {analysis.summary.failCount} · 판정불가{' '}
                {analysis.summary.unknownCount} (해석: {analysis.interpreterMode})
              </div>
            </div>

            <div className="card kpi-card">
              <div className="kpi-top">
                <span className="kpi-title">외부 기준 대비 강도</span>
                <span className="kpi-icon-badge">
                  <Layers size={18} />
                </span>
              </div>
              <div className="kpi-value tabular">강화 {analysis.summary.stricterCount}건</div>
              <div className="kpi-sub tabular">
                기준 일치 {analysis.summary.alignedCount} · 기준 완화 {analysis.summary.weakerCount} · 미매핑{' '}
                {analysis.summary.unmappedCount}
              </div>
            </div>

            <div className="card kpi-card">
              <div className="kpi-top">
                <span className="kpi-title">외부 인증 대비 사내 정책 커버리지</span>
              </div>
              <div className="stack-xs" style={{ marginTop: 6 }}>
                {analysis.frameworkComparison.map((fc) => (
                  <div key={fc.frameworkId} className="flex-between text-xs">
                    <span>
                      <strong>{fc.shortName}</strong> ({fc.coveredByPolicy}/{fc.totalControls})
                    </span>
                    <strong className="tabular">{fc.coveragePercent}%</strong>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* 3. 조항별 매핑 · 실시간 대조 결과 테이블 (HITL 편집 가능) */}
          <div className="card">
            <h3 className="card-title">조항별 매핑 및 실제 현황 대조 ({analysis.clauses.length}개 조항)</h3>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>ID</th>
                    <th>사내 정책 조항</th>
                    <th>매핑된 정형 조건 (팩트 · 기준)</th>
                    <th>현재 실제 값</th>
                    <th>사내 판정</th>
                    <th>강도</th>
                    <th>연계 인증 통제</th>
                    <th>편집</th>
                  </tr>
                </thead>
                <tbody>
                  {analysis.clauses.map((c) => {
                    const st = STATUS_BADGE[c.status] ?? { label: c.status, cls: 'badge-na' };
                    const str = STRICTNESS_BADGE[c.strictness];
                    const isEditing = editingId === c.clauseId;
                    return (
                      <tr key={c.clauseId}>
                        <td className="tabular">
                          <strong>{c.clauseId}</strong>
                          <div className="text-xs text-muted">{c.mappedBy}</div>
                        </td>
                        <td style={{ maxWidth: 280 }}>
                          <strong>{c.title}</strong>
                          <div className="text-xs text-muted">{c.text}</div>
                        </td>
                        <td>
                          {isEditing ? (
                            <div className="stack-xs">
                              <select
                                className="select-sm"
                                value={editFact}
                                onChange={(e) => setEditFact(e.target.value)}
                              >
                                {schema.map((f) => (
                                  <option key={f.key} value={f.key}>
                                    {f.key} ({f.type})
                                  </option>
                                ))}
                              </select>
                              <div className="btn-row">
                                <select
                                  className="select-sm"
                                  value={editOp}
                                  onChange={(e) => setEditOp(e.target.value as PolicyCondition['op'])}
                                >
                                  <option value="==">==</option>
                                  <option value=">=">&gt;=</option>
                                  <option value="<=">&lt;=</option>
                                  <option value="in">in</option>
                                  <option value="contains_all">contains_all</option>
                                </select>
                                <input
                                  type="text"
                                  className="input"
                                  style={{ width: 110, padding: '4px 6px', fontSize: 12 }}
                                  value={editValue}
                                  onChange={(e) => setEditValue(e.target.value)}
                                />
                                <select
                                  className="select-sm"
                                  value={editStrictness}
                                  onChange={(e) => setEditStrictness(e.target.value as PolicyStrictness)}
                                >
                                  <option value="STRICTER">강화</option>
                                  <option value="ALIGNED">일치</option>
                                  <option value="WEAKER">완화</option>
                                  <option value="CUSTOM">자체</option>
                                </select>
                              </div>
                            </div>
                          ) : c.condition ? (
                            <div>
                              <code>
                                {c.condition.fact} {c.condition.op} {JSON.stringify(c.condition.value)}
                              </code>
                              <div className="text-xs text-muted">{c.rationale}</div>
                            </div>
                          ) : (
                            <span className="text-xs text-muted">{c.rationale}</span>
                          )}
                        </td>
                        <td className="tabular text-xs">
                          {c.observedValue === null || c.observedValue === undefined
                            ? '-'
                            : JSON.stringify(c.observedValue)}
                          {c.observedSource && <div className="text-muted">{c.observedSource}</div>}
                        </td>
                        <td>
                          <span className={`badge ${st.cls}`}>{st.label}</span>
                        </td>
                        <td>
                          <span className={`badge ${str.cls}`}>{str.label}</span>
                        </td>
                        <td className="text-xs">
                          {c.relatedControls.length === 0
                            ? '-'
                            : c.relatedControls
                                .slice(0, 4)
                                .map((rc) => `${rc.shortName} ${rc.code}`)
                                .join(', ')}
                        </td>
                        <td>
                          {isEditing ? (
                            <div className="btn-row">
                              <button
                                type="button"
                                className="btn btn-sm btn-primary"
                                onClick={() => void saveEdit(c.clauseId)}
                              >
                                <Save size={12} /> 저장
                              </button>
                              <button
                                type="button"
                                className="btn btn-sm btn-outline"
                                onClick={() => setEditingId(null)}
                              >
                                취소
                              </button>
                            </div>
                          ) : (
                            <button
                              type="button"
                              className="btn btn-sm btn-outline"
                              onClick={() => startEdit(c)}
                            >
                              <Edit3 size={12} /> 수정
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* 4. 사내 정책 보강 추천 (누락된 고위험 핵심 통제) */}
          {analysis.missingRecommendations.length > 0 && (
            <div className="card">
              <h3 className="card-title">사내 보안정책 보강 추천 (누락된 핵심 통제 TOP {analysis.missingRecommendations.length})</h3>
              <p className="text-xs text-muted" style={{ marginBottom: 10 }}>
                현재 사내 보안정책 문구에는 명시되지 않았으나, ISMS-P · ISO 27001 · SOC 2 기준상 고위험(Critical/High)으로 요구되는 항목입니다.
              </p>
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>심각도</th>
                      <th>기준 코드</th>
                      <th>누락 통제 항목</th>
                      <th>정책 보강 권고</th>
                    </tr>
                  </thead>
                  <tbody>
                    {analysis.missingRecommendations.map((rec) => (
                      <tr key={rec.ruleId}>
                        <td>
                          <span className={`badge ${rec.severity === 'CRITICAL' ? 'badge-fail' : 'badge-warn'}`}>
                            {rec.severity}
                          </span>
                        </td>
                        <td className="tabular">{rec.ismspControlCode}</td>
                        <td>
                          <strong>{rec.title}</strong>
                        </td>
                        <td className="text-xs">{rec.suggestion}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
        </>
      )}
    </div>
  );
};
