import React, { useEffect, useState } from 'react';
import { Check, FileText, FlaskConical, RefreshCw, Scale, Sparkles, X } from 'lucide-react';
import { api } from '../api';
import { LawGapPanel } from './LawGapPanel';
import { TemplatePanel } from './TemplatePanel';
import type { EvaluationRule, LawBaseline, LawChangeSet, RuleDraftProposal } from '../types';

interface LawRulesPanelProps {
  rulesetVersion: string;
  baselines: LawBaseline[];
  rules: EvaluationRule[];
  proposals: RuleDraftProposal[];
  onChanged: () => Promise<void>;
}

export const LawRulesPanel: React.FC<LawRulesPanelProps> = ({
  rulesetVersion,
  baselines,
  rules,
  proposals,
  onChanged,
}) => {
  const [busy, setBusy] = useState(false);
  const [changeSets, setChangeSets] = useState<LawChangeSet[]>([]);
  const [coverage, setCoverage] = useState<Awaited<ReturnType<typeof api.getCoverage>> | null>(null);
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [editError, setEditError] = useState<string | null>(null);

  useEffect(() => {
    api.getLawChanges().then((r) => setChangeSets(r.changeSets)).catch(() => {});
    api.getCoverage().then(setCoverage).catch(() => {});
  }, [proposals, baselines]);

  const handleSaveEdit = async (p: RuleDraftProposal) => {
    setEditError(null);
    setBusy(true);
    try {
      const evaluation = JSON.parse(editing[p.id]);
      await api.editProposal(p.id, { evaluation });
      setEditing((prev) => {
        const next = { ...prev };
        delete next[p.id];
        return next;
      });
      await onChanged();
      setNotice('규칙 초안이 검증을 통과해 저장되었습니다. 이제 승인할 수 있습니다.');
    } catch (err) {
      setEditError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const [notice, setNotice] = useState<string | null>(null);
  const [markdownDoc, setMarkdownDoc] = useState<{ fileName: string; content: string } | null>(null);
  const [dryRunMap, setDryRunMap] = useState<
    Record<
      string,
      {
        currentComplianceRate: number | null;
        projectedComplianceRate: number;
        deltaRate: number | null;
        beforeStatus: string | null;
        projectedStatus: string | null;
        projectedReason: string;
      }
    >
  >({});

  const handleSync = async (simulate: boolean) => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.syncLaws(simulate);
      await onChanged();
      setNotice(res.message);
    } finally {
      setBusy(false);
    }
  };

  const handleDryRun = async (id: string) => {
    setBusy(true);
    try {
      const res = await api.dryRunProposal(id);
      setDryRunMap((prev) => ({ ...prev, [id]: res }));
    } finally {
      setBusy(false);
    }
  };

  const handleApprove = async (id: string) => {
    setBusy(true);
    try {
      await api.approveProposal(id, '관리자 영향도 검토 후 승인 반영');
      await onChanged();
      setNotice('규칙 초안이 승인되어 ACTIVE 규칙셋에 반영되었고 전사 재평가가 실행되었습니다.');
    } finally {
      setBusy(false);
    }
  };

  const handleReject = async (id: string) => {
    setBusy(true);
    try {
      await api.rejectProposal(id, '현행 기준 유지 (관리자 반려)');
      await onChanged();
      setNotice('규칙 초안을 반려 처리했습니다.');
    } finally {
      setBusy(false);
    }
  };

  const pendingProposals = proposals.filter((p) => p.status === 'PENDING');

  return (
    <div className="stack-lg">
      {/* 법령 수집 컨트롤 히어로 */}
      <div className="hero-card section-header" style={{ marginBottom: 0 }}>
        <div>
          <h3 className="card-title" style={{ color: '#ffffff' }}>
            <Scale size={18} style={{ color: '#e5e5e5' }} /> 법령 수집 현황 및 개정 감지 (활성 규칙셋:{' '}
            <code>{rulesetVersion}</code>)
          </h3>
          <p className="text-sm text-muted" style={{ margin: '4px 0 0' }}>
            현재 로컬 Markdown 저장소(<code>laws/*.md</code>)를 기준으로 동기화하며, 추후 <code>LAW_API_OC</code> 등록
            시 국가법령정보센터 Open API로 자동 전환됩니다.
          </p>
        </div>
        <div className="btn-row">
          <button className="btn btn-ghost-dark" onClick={() => handleSync(false)} disabled={busy}>
            <RefreshCw size={15} /> 법령 동기화
          </button>
          <button className="btn btn-primary" onClick={() => handleSync(true)} disabled={busy}>
            <Sparkles size={15} /> 개정 감지 시뮬레이션 (AI 초안)
          </button>
        </div>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}

      {/* HITL 승인 대기 초안 */}
      {pendingProposals.length > 0 && (
        <div className="card proposal-card">
          <h3 className="card-title">관리자 승인 대기 중인 규칙 변경 초안 (HITL: {pendingProposals.length}건)</h3>
          <div className="stack-md">
            {pendingProposals.map((p) => {
              const dry = dryRunMap[p.id];
              return (
                <div key={p.id} className="proposal-item">
                  <div className="section-header">
                    <div>
                      <span className="badge badge-warn">승인 대기 (PENDING)</span>{' '}
                      <strong>
                        {p.lawName} {p.changedArticle}
                      </strong>{' '}
                      <span className="source-chip">{p.generatedBy}</span>
                    </div>
                    <div className="btn-row">
                      <button className="btn btn-sm btn-outline" onClick={() => handleDryRun(p.id)} disabled={busy}>
                        <FlaskConical size={14} /> 영향도 미리보기 (Dry-Run)
                      </button>
                      <button className="btn btn-sm btn-primary" onClick={() => handleApprove(p.id)} disabled={busy}>
                        <Check size={14} /> 승인 및 반영
                      </button>
                      <button className="btn btn-sm btn-danger" onClick={() => handleReject(p.id)} disabled={busy}>
                        <X size={14} /> 반려
                      </button>
                    </div>
                  </div>
                  <p className="text-sm">{p.changeSummary}</p>

                  {p.needsManualEdit && (
                    <div className="alert alert-warn">
                      평가 조건을 자동으로 도출하지 못했습니다. 조건(evaluation)을 검토·편집해 저장해야 승인할 수 있습니다.
                    </div>
                  )}
                  {editing[p.id] !== undefined ? (
                    <div className="stack-sm">
                      <textarea
                        className="input"
                        rows={8}
                        value={editing[p.id]}
                        onChange={(e) => setEditing((prev) => ({ ...prev, [p.id]: e.target.value }))}
                      />
                      {editError && <div className="alert alert-error">{editError}</div>}
                      <div className="btn-row">
                        <button className="btn btn-sm btn-primary" onClick={() => handleSaveEdit(p)} disabled={busy}>
                          검증 후 저장
                        </button>
                        <button
                          className="btn btn-sm btn-outline"
                          onClick={() => setEditing((prev) => { const n = { ...prev }; delete n[p.id]; return n; })}
                        >
                          취소
                        </button>
                      </div>
                    </div>
                  ) : (
                    <button
                      className="btn btn-sm btn-outline"
                      onClick={() => setEditing((prev) => ({ ...prev, [p.id]: JSON.stringify(p.proposedRule.evaluation, null, 2) }))}
                    >
                      조건 편집
                    </button>
                  )}

                  <div className="diff-grid">
                    <div className="diff-before">
                      <div className="text-xs">변경 전 조항</div>
                      <div>{p.diffBefore}</div>
                    </div>
                    <div className="diff-after">
                      <div className="text-xs">변경 후 조항</div>
                      <div>{p.diffAfter}</div>
                    </div>
                  </div>

                  {dry && (
                    <div className="dry-run-box">
                      <strong>영향도 시뮬레이션 결과:</strong> 종합 준수율 {dry.currentComplianceRate}% →{' '}
                      <strong>{dry.projectedComplianceRate}%</strong> | 해당 규칙 판정:{' '}
                      <code>{dry.beforeStatus}</code> → <code>{dry.projectedStatus}</code> ({dry.projectedReason})
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {coverage && (
        <div className="card">
          <h3 className="card-title">통제항목 커버리지 및 자동 수집 현황</h3>
          <p className="text-sm">
            활성 규칙 {coverage.totalRules}건 — 완전 자동 {coverage.ruleAutomation.auto} · 일부 자동 {coverage.ruleAutomation.partial} · 수동 입력{' '}
            {coverage.ruleAutomation.manual}
          </p>
          {coverage.masterLoaded ? (
            <p className="text-sm">
              공식 통제항목 {coverage.masterCount}개 중 {coverage.covered}개 연결 ({coverage.coveragePercent}%)
            </p>
          ) : (
            <p className="text-sm text-muted">
              공식 통제항목 목록(<code>docs/ismsp-controls.csv</code>)이 없어 커버리지와 통제코드 검증을 계산할 수 없습니다.
            </p>
          )}
          {coverage.unverifiedRules.length > 0 && (
            <p className="text-xs text-muted">통제코드 미검증 규칙 {coverage.unverifiedRules.length}건 (TBD 또는 목록에 없는 코드)</p>
          )}
          {coverage.invalidRules.length > 0 && <div className="alert alert-error">스키마 검증 실패 규칙 {coverage.invalidRules.length}건</div>}
        </div>
      )}

      <TemplatePanel />
      <LawGapPanel />

      {/* 조문 변경 이력 / 영향도 리포트 */}
      {changeSets.length > 0 && (
        <div className="card">
          <h3 className="card-title">법령 조문 변경 이력 및 영향 규칙</h3>
          {changeSets.slice(0, 5).map((set) => (
            <div key={set.id} className="stack-sm">
              <strong>{set.lawName}</strong>{' '}
              <span className="text-xs text-muted">
                {new Date(set.detectedAt).toLocaleString()} · {set.fromVersion} → {set.toVersion}
              </span>
              <ul>
                {set.changes.map((c) => (
                  <li key={c.articleNo} className="text-sm">
                    <span className="badge">{c.changeType}</span> {c.articleNo} {c.title} →{' '}
                    {c.impactedRules.length > 0 ? c.impactedRules.map((r) => r.ruleId).join(', ') : '영향 규칙 없음'}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}

      {/* 추적 법령 테이블 */}
      <div className="card">
        <h3 className="card-title">추적 중인 법령·고시 기준 ({baselines.length}종)</h3>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>법령 ID</th>
                <th>법령 / 고시명</th>
                <th>현재 버전</th>
                <th>시행일</th>
                <th>수집 모드</th>
                <th>최근 동기화</th>
                <th>로컬 문서</th>
              </tr>
            </thead>
            <tbody>
              {baselines.map((b) => (
                <tr key={b.lawId}>
                  <td>
                    <code>{b.lawId}</code>
                  </td>
                  <td>
                    <strong>{b.lawName}</strong>
                  </td>
                  <td>{b.currentVersion}</td>
                  <td>{b.effectiveDate}</td>
                  <td>
                    <span className="source-chip">{b.sourceMode}</span>
                  </td>
                  <td className="text-sm">{b.lastSyncedAt.slice(0, 19).replace('T', ' ')}</td>
                  <td>
                    <button
                      className="btn btn-xs btn-outline"
                      onClick={async () => {
                        const doc = await api.getLawMarkdown(b.lawId);
                        setMarkdownDoc(doc);
                      }}
                    >
                      <FileText size={12} /> Markdown 보기
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {markdownDoc && (
        <div className="card detail-panel">
          <div className="section-header">
            <h3 className="card-title">
              <FileText size={16} /> 로컬 법령 파일: <code>{markdownDoc.fileName}</code>
            </h3>
            <button className="btn btn-sm btn-outline" onClick={() => setMarkdownDoc(null)}>
              닫기
            </button>
          </div>
          <pre className="markdown-pre">{markdownDoc.content}</pre>
        </div>
      )}

      {/* 활성 평가 규칙 카탈로그 */}
      <div className="card">
        <h3 className="card-title">활성 평가 규칙 카탈로그 ({rules.length}개)</h3>
        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>규칙 ID</th>
                <th>ISMS-P</th>
                <th>버전</th>
                <th>심각도</th>
                <th>규칙명</th>
                <th>평가 식 (JSON)</th>
              </tr>
            </thead>
            <tbody>
              {rules.map((r) => (
                <tr key={r.ruleId}>
                  <td>
                    <code>{r.ruleId}</code>
                  </td>
                  <td>
                    <code>{r.ismspControlCode}</code>
                  </td>
                  <td>{r.version}</td>
                  <td>
                    <span className={`sev-tag sev-${r.severity.toLowerCase()}`}>{r.severity}</span>
                  </td>
                  <td>
                    <strong>{r.title}</strong>
                    <div className="text-xs text-muted">
                      {r.lawReferences.map((l) => `${l.lawName} ${l.article}`).join(', ')}
                    </div>
                  </td>
                  <td>
                    <code className="text-xs">{JSON.stringify(r.evaluation)}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
