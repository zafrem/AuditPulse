import React, { useEffect, useMemo, useState } from 'react';
import { CloudDownload, Download, FileCode, Lock, Save, Search, Upload } from 'lucide-react';
import { api, FactConflictError } from '../api';
import { OVERRIDE_REASON_LABELS } from '../types';
import type { EvidenceRecord, FactConflict, FactFieldDefinition, OverrideReasonCode, PostureSnapshot } from '../types';

interface PostureFormProps {
  schema: FactFieldDefinition[];
  posture: PostureSnapshot | null;
  mockConnectorEnabled?: boolean;
  onChanged: () => Promise<void>;
}

export const PostureForm: React.FC<PostureFormProps> = ({
  schema,
  posture,
  mockConnectorEnabled = true,
  onChanged,
}) => {
  const [companyName, setCompanyName] = useState('');
  const [values, setValues] = useState<Record<string, boolean | string | number | string[] | null>>({});
  const [activeCategory, setActiveCategory] = useState<'company_profile' | 'technical' | 'administrative'>(
    'company_profile',
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [onlyUnfilled, setOnlyUnfilled] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<FactConflict[]>([]);
  const [reasons, setReasons] = useState<Record<string, OverrideReasonCode | ''>>({});

  // 증적 등록 모달 + 시계열 다중 증적 이력 상태
  const [evidenceTarget, setEvidenceTarget] = useState<FactFieldDefinition | null>(null);
  const [evDate, setEvDate] = useState(new Date().toISOString().slice(0, 10));
  const [evPeriod, setEvPeriod] = useState(new Date().toISOString().slice(0, 7));
  const [evCycle, setEvCycle] = useState(365);
  const [evOwner, setEvOwner] = useState('보안기획팀');
  const [evFile, setEvFile] = useState<File | null>(null);
  const [evCounts, setEvCounts] = useState<Record<string, number>>({});
  const [evHistory, setEvHistory] = useState<EvidenceRecord[]>([]);

  useEffect(() => {
    api
      .getEvidences()
      .then((res) => setEvCounts(res.countsByFact))
      .catch(() => {});
  }, [posture?.id]);

  useEffect(() => {
    if (!evidenceTarget) {
      setEvHistory([]);
      return;
    }
    api
      .getEvidences(evidenceTarget.key)
      .then((res) => setEvHistory(res.items))
      .catch(() => setEvHistory([]));
  }, [evidenceTarget]);

  useEffect(() => {
    if (!posture) return;
    setCompanyName(posture.companyName);
    const next: Record<string, boolean | string | number | string[] | null> = {};
    for (const field of schema) {
      next[field.key] = posture.facts[field.key]?.value ?? field.defaultValue;
    }
    setValues(next);
  }, [posture, schema]);

  const isVisible = (field: FactFieldDefinition): boolean => {
    if (!field.visibleWhen || field.visibleWhen.length === 0) return true;
    return field.visibleWhen.every((cond) => values[cond.fact] === cond.value);
  };

  const groupedFields = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = schema.filter((f) => {
      if (f.category !== activeCategory) return false;
      if (onlyUnfilled && values[f.key] !== null && values[f.key] !== undefined) return false;
      if (!q) return true;
      return (
        f.label.toLowerCase().includes(q) ||
        f.section.toLowerCase().includes(q) ||
        f.key.toLowerCase().includes(q) ||
        f.description.toLowerCase().includes(q)
      );
    });
    const map = new Map<string, FactFieldDefinition[]>();
    for (const f of filtered) {
      const list = map.get(f.section) ?? [];
      list.push(f);
      map.set(f.section, list);
    }
    return Array.from(map.entries());
  }, [schema, activeCategory, searchQuery, onlyUnfilled, values]);

  const categoryCounts = useMemo(() => {
    const counts = { company_profile: { total: 0, filled: 0 }, technical: { total: 0, filled: 0 }, administrative: { total: 0, filled: 0 } };
    for (const f of schema) {
      counts[f.category].total += 1;
      if (values[f.key] !== null && values[f.key] !== undefined) counts[f.category].filled += 1;
    }
    return counts;
  }, [schema, values]);

  const handleSave = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const overrides: Record<string, OverrideReasonCode> = {};
      for (const [k, v] of Object.entries(reasons)) if (v) overrides[k] = v;
      await api.updatePosture(companyName, values, overrides);
      setConflicts([]);
      setReasons({});
      await onChanged();
      setMessage('정형 현황이 저장되었고 결정론적 규칙 엔진으로 즉시 재평가가 완료되었습니다.');
    } catch (err) {
      if (err instanceof FactConflictError) {
        setConflicts(err.conflicts);
      }
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleCloudSync = async () => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await api.runCloudConnector();
      await onChanged();
      setMessage(`클라우드(AWS Read-Only Mock) 커넥터에서 ${res.mappedCount}개 기술 설정을 자동 수집하고 재평가했습니다.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleFileUpload = async (file: File) => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const res = await api.importConfigFile(file);
      await onChanged();
      setMessage(`설정 파일(${file.name})에서 ${res.mappedCount}개 정형 필드를 자동 매핑하고 재평가했습니다.`);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleSampleImport = async (sample: 'aws-json' | 'infra-yaml') => {
    setBusy(true);
    setError(null);
    setMessage(null);
    try {
      const sampleData = await api.getSample(sample);
      const res = await api.importConfigText(sampleData.content, sampleData.format);
      await onChanged();
      setMessage(
        `샘플 파일(${sampleData.fileName})에서 ${res.mappedCount}개 항목을 자동 파싱·반영하고 재평가했습니다.`,
      );
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleEvidenceSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!evidenceTarget) return;
    setBusy(true);
    setError(null);
    try {
      await api.uploadEvidence({
        factKey: evidenceTarget.key,
        approvedDate: evDate,
        periodLabel: evPeriod,
        renewalCycleDays: evCycle,
        owner: evOwner,
        documentType: 'COMPLIANCE_EVIDENCE',
        file: evFile,
        fileName: evFile?.name ?? `${evidenceTarget.key}_${evDate}.pdf`,
      });
      await onChanged();
      const refreshed = await api.getEvidences(evidenceTarget.key).catch(() => null);
      if (refreshed) {
        setEvHistory(refreshed.items);
        setEvCounts((prev) => ({ ...prev, [evidenceTarget.key]: refreshed.items.filter((i) => i.reviewStatus !== 'REJECTED').length }));
      }
      setMessage(`증적(${evidenceTarget.label} · ${evPeriod})이 시계열 저장소에 누적 등록되고 즉시 재평가되었습니다.`);
      setEvFile(null);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="stack-lg">
      {/* 자동 수집 / 설정 파일 임포트 히어로 패널 */}
      <div className="hero-card section-header" style={{ marginBottom: 0 }}>
        <div>
          <h3 className="card-title" style={{ color: '#ffffff' }}>
            자동 수집 및 인프라 설정 임포트 (자유 서술 배제 · 정형 스키마 강제)
          </h3>
          <p className="text-sm text-muted" style={{ margin: 0 }}>
            인터뷰나 자유 텍스트 없이, 클라우드 API 커넥터 또는 JSON/YAML 설정 파일로 기술적 통제값을 일괄 수집하고
            즉시 재평가합니다.
          </p>
        </div>
        <div className="automation-actions">
          {mockConnectorEnabled && (
            <button className="btn btn-primary" onClick={handleCloudSync} disabled={busy}>
              <CloudDownload size={15} /> AWS 커넥터 수집 (Mock)
            </button>
          )}
          <label className="btn btn-ghost-dark file-btn">
            <Upload size={15} /> JSON / YAML 업로드
            <input
              type="file"
              accept=".json,.yaml,.yml"
              hidden
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) handleFileUpload(f);
                e.target.value = '';
              }}
            />
          </label>
          <button className="btn btn-ghost-dark" onClick={() => handleSampleImport('aws-json')} disabled={busy}>
            <FileCode size={15} /> 샘플 AWS JSON
          </button>
          <button className="btn btn-ghost-dark" onClick={() => handleSampleImport('infra-yaml')} disabled={busy}>
            <FileCode size={15} /> 샘플 YAML
          </button>
        </div>
      </div>

      {message && <div className="alert alert-success">{message}</div>}
      {error && <div className="alert alert-error">{error}</div>}
      {conflicts.length > 0 && (
        <div className="card">
          <h3 className="card-title">자동 수집값과 다른 입력 ({conflicts.length}건)</h3>
          <p className="text-sm">
            에이전트/커넥터가 최근 수집한 값이 우선합니다. 수동 값으로 덮어쓰려면 항목마다 사유를 선택한 뒤 다시 저장하세요.
            (오버라이드는 30일간 유지되며 감사 로그에 기록됩니다.) 충돌 항목이 하나라도 남아 있으면 저장되지 않으므로, 모든
            항목에 사유를 선택하거나 아래 버튼으로 자동 수집값을 유지하세요.
          </p>
          <button
            type="button"
            className="btn btn-sm btn-outline"
            onClick={() => {
              setValues((prev) => {
                const next = { ...prev };
                for (const c of conflicts) next[c.factKey] = c.autoValue;
                return next;
              });
              setConflicts([]);
              setReasons({});
              setError(null);
            }}
          >
            모두 자동 수집값 유지
          </button>
          {conflicts.map((c) => (
            <div key={c.factKey} className="form-row">
              <code>{c.factKey}</code> 자동 수집 <strong>{JSON.stringify(c.autoValue)}</strong> ({c.autoSource}) → 입력{' '}
              <strong>{JSON.stringify(c.manualValue)}</strong>{' '}
              <select
                value={reasons[c.factKey] ?? ''}
                onChange={(e) => setReasons({ ...reasons, [c.factKey]: e.target.value as OverrideReasonCode | '' })}
              >
                <option value="">(사유 선택 - 미선택 시 자동 수집값 유지)</option>
                {(Object.keys(OVERRIDE_REASON_LABELS) as OverrideReasonCode[]).map((code) => (
                  <option key={code} value={code}>
                    {OVERRIDE_REASON_LABELS[code]}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>
      )}

      {/* 기업명 및 카테고리 탭 */}
      <div className="card">
        <div className="section-header">
          <div className="company-input-wrap">
            <label className="text-xs text-muted">대상 기업명 (리포트 표기용)</label>
            <input
              type="text"
              className="input-text"
              value={companyName}
              onChange={(e) => setCompanyName(e.target.value)}
            />
          </div>
          <button className="btn btn-primary" onClick={handleSave} disabled={busy}>
            <Save size={16} /> {busy ? '저장 및 재평가 중...' : '정형 입력 저장 & 즉시 재평가'}
          </button>
        </div>

        <div className="subtabs" style={{ justifyContent: 'space-between', alignItems: 'center' }}>
          <div className="btn-row">
            <button
              className={`subtab ${activeCategory === 'company_profile' ? 'active' : ''}`}
              onClick={() => setActiveCategory('company_profile')}
            >
              1. 기업 프로필 ({categoryCounts.company_profile.filled}/{categoryCounts.company_profile.total})
            </button>
            <button
              className={`subtab ${activeCategory === 'technical' ? 'active' : ''}`}
              onClick={() => setActiveCategory('technical')}
            >
              2. 기술적 보호대책 ({categoryCounts.technical.filled}/{categoryCounts.technical.total})
            </button>
            <button
              className={`subtab ${activeCategory === 'administrative' ? 'active' : ''}`}
              onClick={() => setActiveCategory('administrative')}
            >
              3. 관리적·개인정보 통제 ({categoryCounts.administrative.filled}/{categoryCounts.administrative.total})
            </button>
          </div>
          <div className="search-bar">
            <div style={{ position: 'relative', display: 'inline-flex', alignItems: 'center' }}>
              <Search size={14} style={{ position: 'absolute', left: 10, color: '#64748b' }} />
              <input
                type="text"
                className="input-text"
                style={{ paddingLeft: 30, width: 210 }}
                placeholder="통제코드(예: 2.8)·항목 검색..."
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
              />
            </div>
            <label className="check-chip">
              <input
                type="checkbox"
                checked={onlyUnfilled}
                onChange={(e) => setOnlyUnfilled(e.target.checked)}
              />
              <span>미입력만 보기</span>
            </label>
          </div>
        </div>

        <div className="stack-md">
          {groupedFields.map(([section, fields]) => (
            <div key={section} className="form-section">
              <h4 className="form-section-title">{section}</h4>
              <div className="field-grid">
                {fields.map((field) => {
                  const visible = isVisible(field);
                  const val = values[field.key];
                  const source = posture?.facts[field.key]?.source ?? 'DEFAULT';
                  const ev = posture?.evidences[field.key];

                  return (
                    <div key={field.key} className={`field-card ${!visible ? 'field-disabled' : ''}`}>
                      <div className="field-head">
                        <label className="field-label">{field.label}</label>
                        <span className="source-chip">{source}</span>
                      </div>
                      <p className="text-xs text-muted">{field.description}</p>

                      {!visible ? (
                        <div className="text-xs text-muted na-note">
                          기업 프로필 조건에 따라 자동 해당없음(N/A) 처리됩니다.
                        </div>
                      ) : (
                        <div className="field-control">
                          {field.type === 'boolean' && (
                            <div className="bool-toggle">
                              <button
                                type="button"
                                className={`toggle-opt ${val === true ? 'yes' : ''}`}
                                onClick={() => setValues((p) => ({ ...p, [field.key]: true }))}
                              >
                                예 (적용)
                              </button>
                              <button
                                type="button"
                                className={`toggle-opt ${val === false ? 'no' : ''}`}
                                onClick={() => setValues((p) => ({ ...p, [field.key]: false }))}
                              >
                                아니오 (미적용)
                              </button>
                            </div>
                          )}

                          {(field.type === 'integer' || field.type === 'number') && (
                            <div className="num-input-wrap">
                              <input
                                type="number"
                                className="input-num"
                                min={field.min}
                                max={field.max}
                                step={field.type === 'integer' ? 1 : 0.1}
                                value={typeof val === 'number' ? val : ''}
                                placeholder={val === null || val === undefined ? '미수집·미입력' : undefined}
                                onChange={(e) => {
                                  const raw = e.target.value;
                                  const num = field.type === 'integer' ? parseInt(raw, 10) : parseFloat(raw);
                                  setValues((p) => ({ ...p, [field.key]: Number.isNaN(num) ? null : num }));
                                }}
                              />
                              {field.unit && <span className="unit-label">{field.unit}</span>}
                            </div>
                          )}

                          {field.type === 'enum' && (
                            <select
                              className="input-select"
                              value={typeof val === 'string' ? val : ''}
                              onChange={(e) => setValues((p) => ({ ...p, [field.key]: e.target.value }))}
                            >
                              {field.options?.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          )}

                          {field.type === 'multi_select' && (
                            <div className="checkbox-group">
                              {field.options?.map((opt) => {
                                const arr = Array.isArray(val) ? val : [];
                                const checked = arr.includes(opt.value);
                                return (
                                  <label key={opt.value} className="check-chip">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      onChange={() => {
                                        const nextArr = checked
                                          ? arr.filter((x) => x !== opt.value)
                                          : [...arr, opt.value];
                                        setValues((p) => ({ ...p, [field.key]: nextArr }));
                                      }}
                                    />
                                    <span>{opt.label}</span>
                                  </label>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      )}

                      {field.requiresEvidence && visible && (
                        <div className="evidence-strip">
                          <div className="text-xs">
                            {ev ? (
                              <>
                                증적: <strong>{ev.fileName}</strong> (승인 {ev.approvedDate}, 주기 {ev.renewalCycleDays}
                                일)
                                {ev.encrypted && (
                                  <span className="badge badge-pass" style={{ marginLeft: 6, padding: '1px 6px' }}>
                                    <Lock size={10} /> AES-256-GCM
                                  </span>
                                )}
                              </>
                            ) : (
                              <span className="text-fail">필수 증적 미등록</span>
                            )}
                          </div>
                          <div className="btn-row">
                            {ev?.storedPath && (
                              <button
                                type="button"
                                className="btn btn-xs btn-outline"
                                onClick={() =>
                                  void api.downloadEvidence(field.key, ev.fileName).catch((e) => setError((e as Error).message))
                                }
                              >
                                <Download size={11} /> 다운로드
                              </button>
                            )}
                            <button
                              type="button"
                              className="btn btn-xs btn-outline"
                              onClick={() => {
                                const defaultDate = ev?.approvedDate ?? new Date().toISOString().slice(0, 10);
                                setEvidenceTarget(field);
                                setEvDate(defaultDate);
                                setEvPeriod(new Date().toISOString().slice(0, 7));
                                setEvCycle(ev?.renewalCycleDays ?? field.defaultRenewalDays ?? 365);
                                setEvOwner(ev?.owner ?? '보안기획팀');
                              }}
                            >
                              증적 등록·이력 {(evCounts[field.key] ?? (ev ? 1 : 0)) > 0 ? `(${evCounts[field.key] ?? 1})` : ''}
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* 증적 등록 및 시계열 이력 모달 */}
      {evidenceTarget && (
        <div className="modal-backdrop">
          <form className="modal-card" style={{ maxWidth: 640 }} onSubmit={handleEvidenceSubmit}>
            <h3>증적 등록 및 시계열 이력 보관함</h3>
            <p className="text-sm text-muted">{evidenceTarget.label}</p>
            <div className="stack-sm">
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <label className="form-field-row">
                  <span>승인일 (YYYY-MM-DD)</span>
                  <input
                    type="date"
                    className="input-text"
                    required
                    value={evDate}
                    onChange={(e) => {
                      setEvDate(e.target.value);
                      if (/^\d{4}-\d{2}/.test(e.target.value)) setEvPeriod(e.target.value.slice(0, 7));
                    }}
                  />
                </label>
                <label className="form-field-row">
                  <span>이행 기간 라벨 (예: 2026-01, 2026-Q1)</span>
                  <input
                    type="text"
                    className="input-text"
                    placeholder="2026-12"
                    value={evPeriod}
                    onChange={(e) => setEvPeriod(e.target.value)}
                  />
                </label>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                <label className="form-field-row">
                  <span>유효기간 / 갱신주기 (일)</span>
                  <input
                    type="number"
                    className="input-text"
                    min={1}
                    max={1825}
                    required
                    value={evCycle}
                    onChange={(e) => setEvCycle(parseInt(e.target.value, 10) || 365)}
                  />
                </label>
                <label className="form-field-row">
                  <span>담당 부서/담당자</span>
                  <input
                    type="text"
                    className="input-text"
                    required
                    value={evOwner}
                    onChange={(e) => setEvOwner(e.target.value)}
                  />
                </label>
              </div>
              <label className="form-field-row">
                <span>증적 파일 (AES-256-GCM 암호화 · 기존 이력 유지 누적)</span>
                <input type="file" onChange={(e) => setEvFile(e.target.files?.[0] ?? null)} />
              </label>
            </div>
            <div className="modal-actions">
              <button type="button" className="btn btn-outline" onClick={() => setEvidenceTarget(null)}>
                닫기
              </button>
              <button type="submit" className="btn btn-primary" disabled={busy}>
                증적 누적 등록 &amp; 재평가
              </button>
            </div>

            {evHistory.length > 0 && (
              <div style={{ marginTop: 14, paddingTop: 12, borderTop: '1px solid #e2e8f0' }} className="stack-sm">
                <strong className="text-xs">누적 증적 이력 ({evHistory.length}건 · 모든 인증 바인더 ZIP에 자동 포함)</strong>
                <div style={{ maxHeight: 200, overflowY: 'auto' }} className="stack-sm">
                  {evHistory.map((item) => (
                    <div
                      key={item.id}
                      className="flex-between text-xs"
                      style={{ padding: '6px 8px', background: '#f8fafc', borderRadius: 6, gap: 8 }}
                    >
                      <div>
                        <strong>{item.periodLabel ?? item.approvedDate.slice(0, 7)}</strong> · {item.fileName}{' '}
                        <span
                          className={`badge ${
                            item.reviewStatus === 'REJECTED'
                              ? 'badge-fail'
                              : item.reviewStatus === 'PENDING'
                                ? 'badge-warn'
                                : 'badge-pass'
                          }`}
                        >
                          {item.reviewStatus ?? 'APPROVED'}
                        </span>
                        <div className="text-muted">
                          승인 {item.approvedDate} · {item.owner} · SHA256 {item.sha256.slice(0, 10)}
                        </div>
                      </div>
                      <div className="btn-row" style={{ gap: 4 }}>
                        {item.hasFile && (
                          <button
                            type="button"
                            className="btn btn-xs btn-outline"
                            onClick={() => void api.downloadEvidenceById(item.id, item.fileName)}
                          >
                            <Download size={11} />
                          </button>
                        )}
                        {item.reviewStatus !== 'APPROVED' && (
                          <button
                            type="button"
                            className="btn btn-xs btn-outline"
                            onClick={async () => {
                              await api.reviewEvidence(item.id, 'APPROVED');
                              const next = await api.getEvidences(evidenceTarget.key);
                              setEvHistory(next.items);
                              await onChanged();
                            }}
                          >
                            승인
                          </button>
                        )}
                        {item.reviewStatus !== 'REJECTED' && (
                          <button
                            type="button"
                            className="btn btn-xs btn-outline"
                            onClick={async () => {
                              await api.reviewEvidence(item.id, 'REJECTED', '보완 필요');
                              const next = await api.getEvidences(evidenceTarget.key);
                              setEvHistory(next.items);
                              await onChanged();
                            }}
                          >
                            반려
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </form>
        </div>
      )}
    </div>
  );
};
