import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Download,
  FileUp,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from 'lucide-react';
import { api } from '../api';
import type { PolicyDocumentCategory, PolicyPortfolioAnalysis } from '../types';

interface PolicyPortfolioViewProps {
  onPackPublished: () => Promise<void>;
}

const CATEGORY_LABELS: Record<PolicyDocumentCategory, string> = {
  SECURITY_POLICY: '정보보호 기본규정',
  PRIVACY_PLAN: '개인정보 내부관리계획·지침',
  INFRA_STANDARD: '인프라·클라우드 보안세칙',
  DEV_GUIDELINE: '개발·배포(SDLC) 지침',
  HR_OPERATIONS: '인사·교육·운영 규정',
  OTHER: '기타 사규',
};

const CONFLICT_CATEGORY_LABELS: Record<string, string> = {
  RESPONSIBILITY_CONFLICT: '책임주체 충돌',
  PROCEDURE_CONFLICT: '절차 충돌',
  EXCEPTION_CONFLICT: '예외규정 상충',
  THRESHOLD_CONFLICT: '수치·주기 불일치',
  TERMINOLOGY_CONFLICT: '용어·정의 불일치',
};

const SEV_CLASS: Record<string, string> = {
  CRITICAL: 'badge-fail',
  HIGH: 'badge-fail',
  MEDIUM: 'badge-warn',
  LOW: 'badge-na',
};

export const PolicyPortfolioView: React.FC<PolicyPortfolioViewProps> = ({ onPackPublished }) => {
  const [portfolio, setPortfolio] = useState<PolicyPortfolioAnalysis | null>(null);
  const [llmReady, setLlmReady] = useState(false);
  const [apiKeyConfigured, setApiKeyConfigured] = useState(false);
  const [allowCompanyData, setAllowCompanyData] = useState(false);
  const [busy, setBusy] = useState(false);
  const [llmBusy, setLlmBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [subTab, setSubTab] = useState<'llm' | 'conflicts' | 'missing' | 'reality'>('llm');

  // 텍스트 직접 임포트 폼
  const [showPasteForm, setShowPasteForm] = useState(false);
  const [docName, setDocName] = useState('');
  const [docCategory, setDocCategory] = useState<PolicyDocumentCategory>('SECURITY_POLICY');
  const [docVersion, setDocVersion] = useState('v1.0');
  const [docContent, setDocContent] = useState('');

  const load = useCallback(async () => {
    const res = await api.getPolicyPortfolio();
    setPortfolio(res.portfolio);
    setLlmReady(res.llmReady);
    setApiKeyConfigured(Boolean(res.apiKeyConfigured));
    setAllowCompanyData(Boolean(res.allowCompanyData));
  }, []);

  useEffect(() => {
    load().catch((e) => setError((e as Error).message));
  }, [load]);

  const handleFilesImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.importPolicyFiles(files, { category: docCategory, useLlm: llmReady });
      setPortfolio(res.portfolio);
      setLlmReady(res.llmReady);
      setNotice(`사규 파일 ${res.importedCount}건을 임포트하고 충돌·부족 분석을 갱신했습니다.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handlePasteImport = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.importPolicyText({
        name: docName,
        category: docCategory,
        version: docVersion,
        content: docContent,
        useLlm: llmReady,
      });
      setPortfolio(res.portfolio);
      setShowPasteForm(false);
      setDocName('');
      setDocContent('');
      setNotice(`사규(${docName})를 임포트하고 전체 사규 교차 분석을 갱신했습니다.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleImportSamples = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.importSamplePolicies();
      setPortfolio(res.portfolio);
      setNotice(
        res.importedCount > 0
          ? `샘플 사규 ${res.importedCount}권(정보보호 기본규정·개인정보 내부관리계획·클라우드 보안세칙)을 임포트했습니다. 충돌·미달·LLM 심층 분석을 확인해 보세요.`
          : '샘플 사규 3종이 이미 모두 임포트되어 있습니다.',
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRunLlmReview = async () => {
    setLlmBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.runPolicyPortfolioLlmReview();
      setPortfolio(res.portfolio);
      setSubTab('llm');
      setNotice(
        `Claude LLM 심층 분석 완료 — 의미적 충돌 ${res.llmReview.semanticConflicts.length}건, 모호 표현 ${res.llmReview.ambiguities.length}건, 절차적 누락 ${res.llmReview.semanticGaps.length}건이 도출되었습니다.`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLlmBusy(false);
    }
  };

  const handlePublishPortfolioPack = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await api.publishPolicyPortfolioPack();
      await onPackPublished();
      setNotice(
        `임포트된 전체 사규 기준선(${res.published.controlCount}개 통합 기준)을 대시보드 internal-policy 팩으로 등록했습니다.`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteDoc = async (id: string, name: string) => {
    setBusy(true);
    setError(null);
    try {
      const res = await api.deletePolicyDocument(id);
      setPortfolio(res.portfolio);
      setNotice(`사규(${name})를 삭제했습니다.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const s = portfolio?.summary;
  const llm = portfolio?.llmReview ?? null;

  return (
    <div className="stack-lg">
      {/* 히어로 배너 */}
      <div className="hero-card section-header" style={{ marginBottom: 0 }}>
        <div>
          <h3 className="card-title" style={{ color: '#ffffff' }}>
            <BookOpen size={18} style={{ color: '#e5e5e5' }} /> 다중 사규 임포트 · 충돌/부족 분석 (Claude LLM 심층 검토)
          </h3>
          <p className="text-sm text-muted" style={{ margin: '4px 0 0' }}>
            여러 권의 사규(.docx · .md · .txt · .html)를 임포트하면, Claude LLM이 사규 간 책임·절차·예외 충돌과
            추상적·모호한 조항, 법령·인증 대비 누락 사항을 정밀 분석하고 구체적 개정 문구를 제안합니다.
          </p>
        </div>
        <div className="btn-row" style={{ flexWrap: 'wrap' }}>
          <label className="btn btn-primary" style={{ cursor: 'pointer' }}>
            <FileUp size={15} /> 사규 파일 일괄 임포트 (.docx/.md/.txt)
            <input
              type="file"
              accept=".md,.txt,.docx,.html,.htm"
              multiple
              hidden
              onChange={(e) => void handleFilesImport(e)}
            />
          </label>
          <button type="button" className="btn btn-ghost-dark" onClick={() => setShowPasteForm((v) => !v)}>
            <Plus size={15} /> 텍스트 직접 입력
          </button>
          <button type="button" className="btn btn-ghost-dark" onClick={() => void handleImportSamples()} disabled={busy}>
            샘플 사규 3종 임포트
          </button>
          <button
            type="button"
            className="btn btn-ghost-dark"
            onClick={() => void api.downloadPolicyPortfolioReport('md')}
          >
            <Download size={15} /> 분석 보고서 (MD)
          </button>
        </div>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}
      {error && <div className="alert alert-error">{error}</div>}

      {/* LLM 심층 분석 실행 바 */}
      <div className="card flex-between" style={{ flexWrap: 'wrap', gap: 12, background: '#f8fafc' }}>
        <div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <strong>Claude LLM 사규 심층 분석</strong>
            {llmReady ? (
              <span className="badge badge-pass">API 키 · 데이터 전송 준비됨</span>
            ) : !apiKeyConfigured ? (
              <span className="badge badge-unknown">ANTHROPIC_API_KEY 미설정</span>
            ) : !allowCompanyData ? (
              <span className="badge badge-warn">allowCompanyData 비허용 ([법령·규칙] 탭에서 활성화)</span>
            ) : (
              <span className="badge badge-unknown">LLM 비활성</span>
            )}
            {portfolio?.llmReviewStale && (
              <span className="badge badge-warn">사규 변경됨 · LLM 재분석 권장</span>
            )}
          </div>
          <p className="text-xs text-muted" style={{ margin: '4px 0 0' }}>
            ※ 전송 전 이메일·전화번호·내부 IP는 자동 마스킹됩니다. 추상적 표현(&ldquo;적절한 조치&rdquo;, &ldquo;지체 없이&rdquo;),
            부서 간 승인 충돌, 법령 대비 부족 조항은 LLM API를 통해 의미 단위로 분석합니다.
          </p>
        </div>
        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={llmBusy || !portfolio || portfolio.documents.length === 0}
            onClick={() => void handleRunLlmReview()}
          >
            <Sparkles size={15} /> {llmBusy ? 'Claude LLM 심층 분석 중...' : 'Claude LLM 심층 분석 실행'}
          </button>
          {portfolio && portfolio.documents.length > 0 && (
            <button type="button" className="btn btn-outline" disabled={busy} onClick={() => void handlePublishPortfolioPack()}>
              <Upload size={14} /> 통합 사규 팩 등록
            </button>
          )}
        </div>
      </div>

      {/* 텍스트 직접 임포트 폼 */}
      {showPasteForm && (
        <form className="card stack-md" onSubmit={handlePasteImport}>
          <div className="flex-between">
            <h4 style={{ margin: 0 }}>사규 텍스트 직접 임포트</h4>
            <button type="button" className="btn btn-sm btn-outline" onClick={() => setShowPasteForm(false)}>
              닫기
            </button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 10 }}>
            <label className="form-field-row">
              <span>사규명 *</span>
              <input
                className="input-text"
                required
                placeholder="예: 정보보호 기본규정"
                value={docName}
                onChange={(e) => setDocName(e.target.value)}
              />
            </label>
            <label className="form-field-row">
              <span>분류</span>
              <select
                className="select-sm"
                value={docCategory}
                onChange={(e) => setDocCategory(e.target.value as PolicyDocumentCategory)}
              >
                {(Object.keys(CATEGORY_LABELS) as PolicyDocumentCategory[]).map((k) => (
                  <option key={k} value={k}>
                    {CATEGORY_LABELS[k]}
                  </option>
                ))}
              </select>
            </label>
            <label className="form-field-row">
              <span>버전</span>
              <input className="input-text" value={docVersion} onChange={(e) => setDocVersion(e.target.value)} />
            </label>
          </div>
          <label className="form-field-row">
            <span>사규 본문 (제N조 형식 또는 번호 목록) *</span>
            <textarea
              className="input"
              rows={8}
              required
              placeholder="제1조(목적) ...&#10;제2조(비밀번호 기준) ..."
              value={docContent}
              onChange={(e) => setDocContent(e.target.value)}
              style={{ fontFamily: 'monospace', fontSize: 13 }}
            />
          </label>
          <div>
            <button type="submit" className="btn btn-primary" disabled={busy || docContent.trim().length < 10}>
              사규 임포트 및 분석 반영
            </button>
          </div>
        </form>
      )}

      {/* KPI 카드 */}
      {s && (
        <div className="kpi-grid">
          <div className="card kpi-card">
            <div className="kpi-top">
              <span className="kpi-title">임포트된 사규</span>
            </div>
            <div className="kpi-value tabular">{s.totalDocuments}권</div>
            <div className="kpi-sub tabular">
              총 {s.totalClauses}개 조항 · 정형 매핑 {s.mappedClauses}개
            </div>
          </div>

          <div className="card kpi-card kpi-fail">
            <div className="kpi-top">
              <span className="kpi-title">사규 간 충돌 · 모순</span>
              <span className="kpi-icon-badge kpi-icon-fail">
                <AlertTriangle size={18} />
              </span>
            </div>
            <div className="kpi-value text-fail tabular">{s.conflictCount + s.llmSemanticConflictCount}건</div>
            <div className="kpi-sub tabular">
              정형 {s.conflictCount} · LLM 의미 {s.llmSemanticConflictCount} · 중복 {s.duplicateCount}
            </div>
          </div>

          <div className="card kpi-card kpi-warn">
            <div className="kpi-top">
              <span className="kpi-title">기준 미달 · 구법령 · 모호성</span>
            </div>
            <div className="kpi-value text-warn tabular">
              {s.deficitCount + s.outdatedRefCount + s.llmAmbiguityCount}건
            </div>
            <div className="kpi-sub tabular">
              미달 {s.deficitCount} · 구법령 {s.outdatedRefCount} · LLM 모호 {s.llmAmbiguityCount}
            </div>
          </div>

          <div className="card kpi-card">
            <div className="kpi-top">
              <span className="kpi-title">누락 통제 · 운영 괴리</span>
            </div>
            <div className="kpi-value tabular">
              {s.missingControlCount} / <span className="text-fail">{s.realityFailCount}</span>
            </div>
            <div className="kpi-sub tabular">
              누락 통제 {s.missingControlCount} · LLM 누락 {s.llmSemanticGapCount} · 운영 미충족 {s.realityFailCount}
            </div>
          </div>
        </div>
      )}

      {/* 임포트된 사규 보관함 */}
      <div className="card">
        <h3 className="card-title">임포트된 사규 보관함 ({portfolio?.documents.length ?? 0}권)</h3>
        {!portfolio || portfolio.documents.length === 0 ? (
          <p className="text-sm text-muted">
            아직 임포트된 사규가 없습니다. 상단의 <strong>사규 파일 일괄 임포트</strong> 또는{' '}
            <strong>샘플 사규 3종 임포트</strong>를 눌러 시작하세요.
          </p>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>사규명</th>
                  <th>분류</th>
                  <th>버전</th>
                  <th>파일명</th>
                  <th>조항 / 정형 매핑</th>
                  <th>해석 방식</th>
                  <th>관리</th>
                </tr>
              </thead>
              <tbody>
                {portfolio.documents.map((doc) => (
                  <tr key={doc.id}>
                    <td>
                      <strong>{doc.name}</strong>
                    </td>
                    <td className="text-xs">{CATEGORY_LABELS[doc.category]}</td>
                    <td className="text-xs tabular">{doc.version}</td>
                    <td className="text-xs text-muted">{doc.fileName}</td>
                    <td className="text-xs tabular">
                      {doc.clauseCount}조항 (매핑 {doc.mappedClauseCount})
                    </td>
                    <td>
                      <span className="badge badge-na">{doc.interpreterMode}</span>
                    </td>
                    <td>
                      <button
                        type="button"
                        className="btn btn-sm btn-outline"
                        disabled={busy}
                        onClick={() => void handleDeleteDoc(doc.id, doc.name)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 통합 분석 결과 서브탭 */}
      {portfolio && portfolio.documents.length > 0 && (
        <div className="card stack-md">
          <div className="btn-row" style={{ flexWrap: 'wrap', gap: 6 }}>
            <button
              type="button"
              className={`btn btn-sm ${subTab === 'llm' ? 'btn-primary' : 'btn-outline'}`}
              onClick={() => setSubTab('llm')}
            >
              <Sparkles size={13} /> LLM 심층 분석 (
              {(s?.llmSemanticConflictCount ?? 0) + (s?.llmAmbiguityCount ?? 0) + (s?.llmSemanticGapCount ?? 0)})
            </button>
            <button
              type="button"
              className={`btn btn-sm ${subTab === 'conflicts' ? 'btn-primary' : 'btn-outline'}`}
              onClick={() => setSubTab('conflicts')}
            >
              정형 충돌 · 미달 · 구법령 ({(s?.conflictCount ?? 0) + (s?.deficitCount ?? 0) + (s?.outdatedRefCount ?? 0)})
            </button>
            <button
              type="button"
              className={`btn btn-sm ${subTab === 'missing' ? 'btn-primary' : 'btn-outline'}`}
              onClick={() => setSubTab('missing')}
            >
              누락 통제 보강 ({s?.missingControlCount ?? 0})
            </button>
            <button
              type="button"
              className={`btn btn-sm ${subTab === 'reality' ? 'btn-primary' : 'btn-outline'}`}
              onClick={() => setSubTab('reality')}
            >
              사규 vs 운영 현황 괴리 ({portfolio.realityDrift.length})
            </button>
          </div>

          {/* 1. LLM 심층 분석 결과 */}
          {subTab === 'llm' && (
            <div className="stack-md">
              {!llm ? (
                <div style={{ padding: 18, background: '#f8fafc', borderRadius: 8 }} className="stack-sm">
                  <strong>아직 Claude LLM 심층 분석을 실행하지 않았습니다.</strong>
                  <p className="text-sm text-muted" style={{ margin: 0 }}>
                    정형 수치 비교만으로는 잡기 어려운 <strong>부서장 vs CISO 예외 승인 충돌</strong>,{' '}
                    <strong>&ldquo;적절한 보호조치 · 지체 없이&rdquo; 같은 형의상학적/모호한 표현</strong>,{' '}
                    <strong>법령·ISMS-P 대비 절차적 누락</strong>을 Claude API가 전체 사규를 교차 판독하여 개정 문구까지
                    제안합니다.
                  </p>
                  <div>
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={llmBusy}
                      onClick={() => void handleRunLlmReview()}
                    >
                      <Sparkles size={14} /> {llmBusy ? '분석 중...' : 'Claude LLM 심층 분석 지금 실행'}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="stack-md">
                  <div style={{ padding: 14, background: '#f4f4f5', borderRadius: 8, border: '1px solid #d4d4d4' }}>
                    <div className="flex-between" style={{ marginBottom: 6 }}>
                      <strong>종합 진단 요약 ({llm.model})</strong>
                      <span className="text-xs text-muted tabular">
                        {llm.analyzedAt.slice(0, 19).replace('T', ' ')} UTC · {llm.documentCount}권 {llm.clauseCount}조항
                      </span>
                    </div>
                    <p className="text-sm" style={{ margin: 0 }}>
                      {llm.executiveSummary}
                    </p>
                  </div>

                  {/* 의미적 충돌 */}
                  <div className="stack-sm">
                    <h4 style={{ margin: 0 }}>1. 의미적 · 책임 · 절차 충돌 ({llm.semanticConflicts.length}건)</h4>
                    {llm.semanticConflicts.length === 0 ? (
                      <p className="text-xs text-muted">탐지된 의미적 충돌이 없습니다.</p>
                    ) : (
                      llm.semanticConflicts.map((c, idx) => (
                        <div key={idx} style={{ border: '1px solid #a3a3a3', background: '#f4f4f5', borderRadius: 8, padding: 12 }}>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 4, flexWrap: 'wrap' }}>
                            <span className={`badge ${SEV_CLASS[c.severity]}`}>{c.severity}</span>
                            <span className="badge badge-na">{CONFLICT_CATEGORY_LABELS[c.category] ?? c.category}</span>
                            <strong>{c.title}</strong>
                          </div>
                          <p className="text-sm" style={{ margin: '4px 0' }}>
                            {c.description}
                          </p>
                          {c.involvedClauses.length > 0 && (
                            <ul className="text-xs text-muted" style={{ margin: '4px 0', paddingLeft: 18 }}>
                              {c.involvedClauses.map((ic, i) => (
                                <li key={i}>
                                  <code>
                                    {ic.documentName} {ic.clauseId}
                                  </code>
                                  : &ldquo;{ic.excerpt}&rdquo;
                                </li>
                              ))}
                            </ul>
                          )}
                          <div className="text-xs" style={{ marginTop: 6, color: '#262626' }}>
                            <strong>통일 개정안:</strong> {c.suggestedResolution}
                          </div>
                        </div>
                      ))
                    )}
                  </div>

                  {/* 모호한 표현 */}
                  <div className="stack-sm">
                    <h4 style={{ margin: 0 }}>2. 추상적 · 모호한 표현 및 구체화 제안 ({llm.ambiguities.length}건)</h4>
                    {llm.ambiguities.length === 0 ? (
                      <p className="text-xs text-muted">지적된 모호 표현이 없습니다.</p>
                    ) : (
                      <div className="table-wrap">
                        <table className="data-table">
                          <thead>
                            <tr>
                              <th>심각도</th>
                              <th>사규 · 조항</th>
                              <th>모호한 표현</th>
                              <th>심사 지적 위험</th>
                              <th>구체적 개정 문구 제안</th>
                            </tr>
                          </thead>
                          <tbody>
                            {llm.ambiguities.map((a, idx) => (
                              <tr key={idx}>
                                <td>
                                  <span className={`badge ${SEV_CLASS[a.severity]}`}>{a.severity}</span>
                                </td>
                                <td className="text-xs">
                                  <strong>{a.documentName}</strong> <code>{a.clauseId}</code>
                                </td>
                                <td className="text-xs">&ldquo;{a.vagueExpression}&rdquo;</td>
                                <td className="text-xs text-muted">{a.auditRisk}</td>
                                <td className="text-xs" style={{ color: '#262626' }}>
                                  {a.concreteRewrite}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* 의미적 누락 */}
                  <div className="stack-sm">
                    <h4 style={{ margin: 0 }}>3. 법령 · 인증 대비 절차적 누락 및 신설 조문 초안 ({llm.semanticGaps.length}건)</h4>
                    {llm.semanticGaps.length === 0 ? (
                      <p className="text-xs text-muted">탐지된 절차적 누락이 없습니다.</p>
                    ) : (
                      llm.semanticGaps.map((g, idx) => (
                        <div key={idx} style={{ border: '1px solid #e2e8f0', borderRadius: 8, padding: 12, background: '#f8fafc' }}>
                          <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 4 }}>
                            <span className={`badge ${SEV_CLASS[g.severity]}`}>{g.severity}</span>
                            <code>{g.targetControl}</code>
                            <strong>{g.area}</strong>
                          </div>
                          <p className="text-sm" style={{ margin: '4px 0' }}>
                            {g.gapDescription}
                          </p>
                          <div className="text-xs" style={{ marginTop: 6, color: '#171717' }}>
                            <strong>신설 조문 초안:</strong> {g.draftClause}
                          </div>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 2. 정형 충돌 · 법령/인증 미달 · 구법령 인용 */}
          {subTab === 'conflicts' && (
            <div className="stack-md">
              <div className="stack-sm">
                <h4 style={{ margin: 0 }}>사규 간 정형 기준 충돌 및 중복 ({portfolio.conflicts.length}건)</h4>
                {portfolio.conflicts.length === 0 ? (
                  <p className="text-xs text-muted">정형 수치/불리언 충돌이 없습니다.</p>
                ) : (
                  portfolio.conflicts.map((c) => (
                    <div
                      key={c.id}
                      style={{
                        border: c.type === 'DUPLICATE_CLAUSE' ? '1px solid #e5e5e5' : '1px solid #a3a3a3',
                        background: c.type === 'DUPLICATE_CLAUSE' ? '#fafafa' : '#f4f4f5',
                        borderRadius: 8,
                        padding: 12,
                      }}
                    >
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center', marginBottom: 4 }}>
                        <span className={`badge ${SEV_CLASS[c.severity]}`}>{c.severity}</span>
                        <span className="badge badge-na">{c.type}</span>
                        <strong>{c.factLabel}</strong>
                      </div>
                      <p className="text-sm" style={{ margin: '4px 0' }}>
                        {c.summary}
                      </p>
                      <div className="text-xs" style={{ color: '#262626' }}>
                        <strong>권고:</strong> {c.resolutionGuide}
                      </div>
                    </div>
                  ))
                )}
              </div>

              <div className="stack-sm">
                <h4 style={{ margin: 0 }}>법령 · 외부 인증 기준 미달 ({portfolio.deficits.length}건)</h4>
                {portfolio.deficits.length === 0 ? (
                  <p className="text-xs text-muted">탐지된 기준 미달 조항이 없습니다.</p>
                ) : (
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>사규 · 조항</th>
                          <th>항목</th>
                          <th>사규 기준</th>
                          <th>요구 기준</th>
                          <th>사유</th>
                        </tr>
                      </thead>
                      <tbody>
                        {portfolio.deficits.map((d, idx) => (
                          <tr key={idx}>
                            <td className="text-xs">
                              <strong>{d.documentName}</strong> <code>{d.clauseId}</code>
                            </td>
                            <td className="text-xs">{d.factLabel}</td>
                            <td className="text-xs tabular">
                              <code>
                                {d.policyCondition.op} {JSON.stringify(d.policyCondition.value)}
                              </code>
                            </td>
                            <td className="text-xs tabular">
                              <code style={{ color: '#111111', fontWeight: 700 }}>
                                {d.requiredCondition.op} {JSON.stringify(d.requiredCondition.value)}
                              </code>
                            </td>
                            <td className="text-xs text-muted">{d.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              <div className="stack-sm">
                <h4 style={{ margin: 0 }}>구법령 · 폐지 고시 인용 탐지 ({portfolio.outdatedReferences.length}건)</h4>
                {portfolio.outdatedReferences.length === 0 ? (
                  <p className="text-xs text-muted">탐지된 구법령 인용이 없습니다.</p>
                ) : (
                  portfolio.outdatedReferences.map((o, idx) => (
                    <div key={idx} style={{ border: '1px solid #a3a3a3', background: '#fafafa', borderRadius: 8, padding: 10 }}>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <span className={`badge ${SEV_CLASS[o.severity]}`}>{o.severity}</span>
                        <strong>
                          {o.documentName} {o.clauseId}
                        </strong>
                        <span className="text-xs">· {o.deprecatedTerm}</span>
                      </div>
                      <p className="text-xs text-muted" style={{ margin: '4px 0 0' }}>
                        {o.replacement}
                      </p>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* 3. 누락 통제 보강 */}
          {subTab === 'missing' && (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>통제코드 / 심각도</th>
                    <th>누락 통제항목</th>
                    <th>동시 영향 인증</th>
                    <th>사규 보강 가이드</th>
                  </tr>
                </thead>
                <tbody>
                  {portfolio.missingControls.map((m) => (
                    <tr key={m.ruleId}>
                      <td>
                        <code>{m.ismspControlCode}</code>{' '}
                        <span className={`badge ${SEV_CLASS[m.severity]}`}>{m.severity}</span>
                      </td>
                      <td className="text-xs">
                        <strong>{m.title}</strong>
                      </td>
                      <td>
                        <div className="btn-row" style={{ gap: 4, flexWrap: 'wrap' }}>
                          {m.impactedFrameworks.map((fw) => (
                            <span key={fw.frameworkId} className="badge badge-na">
                              {fw.shortName}
                            </span>
                          ))}
                        </div>
                      </td>
                      <td className="text-xs text-muted">{m.suggestedAction}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 4. 사규 vs 실제 운영 현황 괴리 */}
          {subTab === 'reality' && (
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>상태</th>
                    <th>통제 항목</th>
                    <th>통합 사규 최강 기준</th>
                    <th>현재 관측값</th>
                    <th>근거 사규</th>
                  </tr>
                </thead>
                <tbody>
                  {portfolio.realityDrift.map((r) => (
                    <tr key={r.factKey}>
                      <td>
                        <span
                          className={`badge ${r.status === 'PASS' ? 'badge-pass' : r.status === 'FAIL' ? 'badge-fail' : 'badge-unknown'}`}
                        >
                          {r.status}
                        </span>
                      </td>
                      <td className="text-xs">
                        <strong>{r.factLabel}</strong>
                        <div className="text-muted">
                          <code>{r.factKey}</code>
                        </div>
                      </td>
                      <td className="text-xs tabular">
                        <code>
                          {r.strictestPolicyCondition.op} {JSON.stringify(r.strictestPolicyCondition.value)}
                        </code>
                      </td>
                      <td className="text-xs tabular">
                        {r.observedValue === null || r.observedValue === undefined
                          ? '미입력'
                          : JSON.stringify(r.observedValue)}
                      </td>
                      <td className="text-xs text-muted">{r.sourceDocuments.join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
