import React, { useCallback, useEffect, useState } from 'react';
import { Bot, Download } from 'lucide-react';
import { api } from '../api';
import type { LawGapReport, LlmSettings } from '../types';

const ASSESS_LABEL = { CONSISTENT: '부합', GAP: '차이 있음', UNCLEAR: '판단 불가' } as const;

export const LawGapPanel: React.FC = () => {
  const [settings, setSettings] = useState<LlmSettings | null>(null);
  const [report, setReport] = useState<LawGapReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [keyNotice, setKeyNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setSettings(await api.getLlmSettings());
    const { reports } = await api.getAnalysisReports();
    setReport((prev) => prev ?? reports[0] ?? null);
  }, []);

  useEffect(() => {
    load().catch(() => {});
  }, [load]);

  const update = async (patch: Partial<LlmSettings> & { apiKey?: string; clearApiKey?: boolean }) => {
    setError(null);
    setKeyNotice(null);
    try {
      setSettings(await api.saveLlmSettings(patch));
      if (patch.apiKey) {
        setApiKeyDraft('');
        setKeyNotice('Claude API 키를 AES-256-GCM으로 암호화해 저장했습니다.');
      } else if (patch.clearApiKey) {
        setKeyNotice('저장된 Claude API 키를 삭제했습니다.');
      }
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const run = async () => {
    setBusy(true);
    setError(null);
    try {
      setReport(await api.runLawGapAnalysis());
      setSettings(await api.getLlmSettings());
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!settings) return null;

  return (
    <div className="card">
      <h3 className="card-title">
        <Bot size={18} /> 법령·현황 대조 분석 (Claude API, AI 보조)
      </h3>

      <div className="stack-sm">
        <div className="stack-sm">
          <div className="text-sm" style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span>Claude API 키:</span>
            {settings.apiKeySource === 'STORED_ENCRYPTED' ? (
              <span className="badge badge-pass">암호화 저장됨 {settings.apiKeyMasked || ''}</span>
            ) : settings.apiKeySource === 'ENV' ? (
              <span className="badge badge-na">환경변수 사용 중 {settings.apiKeyMasked || ''}</span>
            ) : (
              <span className="badge badge-warn">미설정</span>
            )}
            <span className="text-xs text-muted">(AES-256-GCM 암호화 보관 · 조회 시 마스킹)</span>
          </div>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
            <input
              type="password"
              autoComplete="new-password"
              className="input-text"
              style={{ maxWidth: 320 }}
              value={apiKeyDraft}
              onChange={(e) => setApiKeyDraft(e.target.value)}
              placeholder="sk-ant-... (새 키 입력 시 암호화 저장)"
            />
            <button
              type="button"
              className="btn btn-xs btn-primary"
              disabled={!apiKeyDraft.trim()}
              onClick={() => void update({ apiKey: apiKeyDraft.trim() })}
            >
              암호화 저장
            </button>
            {settings.apiKeySource === 'STORED_ENCRYPTED' && (
              <button type="button" className="btn btn-xs btn-danger" onClick={() => void update({ clearApiKey: true })}>
                저장된 키 삭제
              </button>
            )}
          </div>
          {keyNotice && <div className="alert alert-info text-xs">{keyNotice}</div>}
        </div>
        <label className="text-sm">
          <input type="checkbox" checked={settings.enabled} onChange={(e) => update({ enabled: e.target.checked })} /> LLM 기능 사용
        </label>
        <label className="text-sm">
          모델{' '}
          <input
            className="input"
            defaultValue={settings.model}
            onBlur={(e) => e.target.value !== settings.model && update({ model: e.target.value })}
          />{' '}
          추론 강도{' '}
          <select className="input" value={settings.effort} onChange={(e) => update({ effort: e.target.value as LlmSettings['effort'] })}>
            {['low', 'medium', 'high', 'xhigh', 'max'].map((v) => (
              <option key={v}>{v}</option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          <input
            type="checkbox"
            checked={settings.allowCompanyData}
            onChange={(e) => update({ allowCompanyData: e.target.checked })}
          />{' '}
          회사 현황(설정값·판정 결과) 전송 허용 — 켜면 분석 시 이 정보가 Claude API로 전송됩니다. 회사명·증적 파일·개인정보는 전송하지 않습니다.
        </label>
        {settings.usage && (
          <p className="text-xs text-muted">
            누적 사용량: 호출 {settings.usage.calls}회 · 입력 {settings.usage.inputTokens.toLocaleString()} · 출력 {settings.usage.outputTokens.toLocaleString()} 토큰
            {report?.cachedArticles ? ` (최근 분석에서 ${report.cachedArticles}개 조문은 결과 재사용)` : ''}
          </p>
        )}
        <div className="btn-row">
          <button
            className="btn btn-primary"
            onClick={run}
            disabled={busy || !settings.apiKeyConfigured || !settings.enabled || !settings.allowCompanyData}
          >
            <Bot size={15} /> {busy ? '분석 중…' : '법령 대조 분석 실행'}
          </button>
          {report && (
            <button className="btn btn-outline" onClick={() => void api.downloadAnalysisMarkdown(report.id)}>
              <Download size={15} /> Markdown
            </button>
          )}
        </div>
        {error && <div className="alert alert-error">{error}</div>}
      </div>

      {report && (
        <div className="stack-md">
          <p className="text-xs text-muted">
            {new Date(report.createdAt).toLocaleString()} · 모델 {report.model} · 기준 평가 {report.evaluationId}
          </p>
          <div className="alert alert-warn">{report.notice}</div>
          {report.errors.map((e) => (
            <div key={e} className="alert alert-error">
              {e}
            </div>
          ))}
          {report.articles.map((a) => (
            <div key={`${a.lawId}-${a.articleNo}`} className="proposal-item">
              <strong>
                {a.lawId} {a.articleNo} {a.title}
              </strong>{' '}
              <span className="badge">{ASSESS_LABEL[a.assessment]}</span>{' '}
              <span className="text-xs text-muted">
                엔진 판정: {Object.entries(a.engineStatuses).map(([k, v]) => `${k}=${v}`).join(', ')}
              </span>
              <p className="text-sm">{a.requirementSummary}</p>
              {a.gaps.map((g) => (
                <p key={g} className="text-sm">
                  차이: {g}
                </p>
              ))}
              <ul>
                {a.checkpoints.map((c) => (
                  <li key={c.text} className="text-sm">
                    <span className="badge">{c.priority}</span> {c.text}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
