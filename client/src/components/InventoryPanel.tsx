import React, { useCallback, useEffect, useState } from 'react';
import { Database, KeyRound, Lightbulb, Pencil, Plus, ShieldCheck, Tag, Trash2, X } from 'lucide-react';
import { api } from '../api';
import { CollectorConfigPanel } from './CollectorConfigPanel';
import type {
  AssetScopeDecision,
  AssetTagRecord,
  EffectiveAssetMetadata,
  FrameworkPackOverview,
  InventoryRecommendationReport,
  InventorySystem,
  ManagementStatus,
  ScopeValue,
  TagAuthority,
  TagDefinition,
  TagValue,
  TagValueType,
} from '../types';

const TYPE_LABEL: Record<string, string> = {
  AWS_ACCOUNT: 'AWS 계정',
  LINUX_HOST: 'Linux 서버',
  MACOS_HOST: 'macOS 장비',
  WINDOWS_HOST: 'Windows 서버',
  DATABASE: '데이터베이스',
  IDP: 'ID/접근관리(IdP)',
  GCP_PROJECT: 'GCP 프로젝트',
  AZURE_SUBSCRIPTION: 'Azure 구독',
  WEB_APP: '웹/업무 애플리케이션',
  SERVICE: '서비스/도메인',
  NETWORK_DEVICE: '네트워크 장비',
  STORAGE: '스토리지',
  SAAS: 'SaaS/외부 앱',
  OTHER: '기타',
};

const MGMT_LABEL: Record<ManagementStatus, { text: string; cls: string }> = {
  MANAGED: { text: '관리 대상', cls: 'badge-pass' },
  UNIDENTIFIED: { text: '비식별', cls: 'badge-fail' },
  DECOMMISSIONING: { text: '폐기 예정', cls: 'badge-warn' },
  DECOMMISSIONED: { text: '폐기 완료', cls: 'badge-na' },
  EXCLUDED: { text: '예외', cls: 'badge-na' },
};

const SCOPE_LABEL: Record<ScopeValue, { text: string; cls: string }> = {
  IN_SCOPE: { text: '포함', cls: 'badge-pass' },
  INDIRECT: { text: '간접', cls: 'badge-warn' },
  OUT_OF_SCOPE: { text: '제외', cls: 'badge-na' },
};

const STATUS_LABEL: Record<string, { text: string; cls: string }> = {
  CONNECTED: { text: '연동됨', cls: 'badge-pass' },
  PARTIAL: { text: '일부 연동', cls: 'badge-warn' },
  NOT_CONNECTED: { text: '미연동', cls: 'badge-fail' },
  NO_COLLECTOR: { text: '수동 증적', cls: 'badge-na' },
};

const PRIORITY_LABEL: Record<string, string> = { HIGH: '높음', MEDIUM: '보통', LOW: '낮음' };
const CATEGORY_LABEL: Record<string, string> = { CORE: '기본', SECURITY: '보안', CUSTOM: '커스텀' };

const EMPTY: Omit<InventorySystem, 'id'> = {
  name: '',
  type: 'AWS_ACCOUNT',
  environment: 'PROD',
  owner: '',
  hasPersonalData: false,
  note: '',
  parentId: null,
  canonicalKey: '',
  managementStatus: 'MANAGED',
};

interface CustomFieldDraft {
  key: string;
  label: string;
  valueType: TagValueType;
  allowedValuesText: string;
  pattern: string;
  appliesTo: string[];
  aliasesText: string;
  required: boolean;
  inheritable: boolean;
  authority: TagAuthority;
  description: string;
}

const EMPTY_FIELD: CustomFieldDraft = {
  key: '',
  label: '',
  valueType: 'STRING',
  allowedValuesText: '',
  pattern: '',
  appliesTo: [],
  aliasesText: '',
  required: false,
  inheritable: false,
  authority: 'OBSERVED_OK',
  description: '',
};

function formatTagValue(v: TagValue): string {
  if (Array.isArray(v)) return v.join(', ');
  if (typeof v === 'boolean') return v ? '예' : '아니오';
  return String(v);
}

export const InventoryPanel: React.FC = () => {
  const [systems, setSystems] = useState<InventorySystem[]>([]);
  const [allSystems, setAllSystems] = useState<InventorySystem[]>([]);
  const [effectiveMap, setEffectiveMap] = useState<Record<string, EffectiveAssetMetadata>>({});
  const [types, setTypes] = useState<string[]>([]);
  const [envs, setEnvs] = useState<string[]>([]);
  const [mgmtStatuses, setMgmtStatuses] = useState<ManagementStatus[]>(['MANAGED', 'UNIDENTIFIED', 'DECOMMISSIONING', 'DECOMMISSIONED', 'EXCLUDED']);
  const [tagDefs, setTagDefs] = useState<TagDefinition[]>([]);
  const [valueTypes, setValueTypes] = useState<string[]>([]);
  const [frameworks, setFrameworks] = useState<FrameworkPackOverview[]>([]);
  const [report, setReport] = useState<InventoryRecommendationReport | null>(null);

  const [form, setForm] = useState<Omit<InventorySystem, 'id'>>(EMPTY);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedDetail, setSelectedDetail] = useState<{
    asset: InventorySystem;
    effective: EffectiveAssetMetadata;
    ownTags: AssetTagRecord[];
    ownScopes: AssetScopeDecision[];
  } | null>(null);
  const [tagDraft, setTagDraft] = useState<Record<string, unknown>>({});
  const [scopeDrafts, setScopeDrafts] = useState<Record<string, { scope: ScopeValue; rationale: string; reviewBy: string }>>({});

  const [fieldDraft, setFieldDraft] = useState<CustomFieldDraft>(EMPTY_FIELD);
  const [showSchemaCard, setShowSchemaCard] = useState(false);
  const [showCollectorCard, setShowCollectorCard] = useState(false);

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadSelected = useCallback(async (id: string, fwList: FrameworkPackOverview[]) => {
    const detail = await api.getAssetEffective(id);
    setSelectedDetail(detail);
    const managedMap: Record<string, unknown> = {};
    for (const t of detail.ownTags) {
      if (t.source === 'managed') managedMap[t.key] = t.value;
    }
    setTagDraft(managedMap);
    const sMap: Record<string, { scope: ScopeValue; rationale: string; reviewBy: string }> = {};
    for (const fw of fwList) {
      const own = detail.ownScopes.find((s) => s.frameworkId === fw.id);
      if (own) {
        sMap[fw.id] = { scope: own.scope, rationale: own.rationale, reviewBy: own.reviewBy ?? '' };
      } else {
        sMap[fw.id] = { scope: 'IN_SCOPE', rationale: '', reviewBy: '' };
      }
    }
    setScopeDrafts(sMap);
  }, []);

  const load = useCallback(async () => {
    const [inv, allInv, rec, defsRes, fwRes] = await Promise.all([
      api.getInventory({
        status: statusFilter || undefined,
        tag: tagFilter.trim() || undefined,
        include: 'effective',
      }),
      api.getInventory(),
      api.getInventoryRecommendations(),
      api.getTagDefinitions(false),
      api.getFrameworks(),
    ]);
    setSystems(inv.systems);
    setAllSystems(allInv.systems);
    setEffectiveMap(inv.effective ?? {});
    setTypes(inv.types);
    setEnvs(inv.environments);
    if (inv.managementStatuses) setMgmtStatuses(inv.managementStatuses);
    setReport(rec);
    setTagDefs(defsRes.definitions);
    setValueTypes(defsRes.valueTypes);
    setFrameworks(fwRes.frameworks);
    if (selectedId && allInv.systems.some((s) => s.id === selectedId)) {
      await loadSelected(selectedId, fwRes.frameworks);
    } else if (selectedId) {
      setSelectedId(null);
      setSelectedDetail(null);
    }
  }, [statusFilter, tagFilter, selectedId, loadSelected]);

  useEffect(() => {
    load().catch((e) => setError((e as Error).message));
  }, [load]);

  const act = async (fn: () => Promise<unknown>, okMsg?: string) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      await load();
      if (okMsg) setNotice(okMsg);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const nameById = new Map(allSystems.map((s) => [s.id, s.name]));

  const startEdit = (s: InventorySystem) => {
    setEditingId(s.id);
    setForm({
      name: s.name,
      type: s.type,
      environment: s.environment,
      owner: s.owner,
      hasPersonalData: s.hasPersonalData,
      note: s.note,
      parentId: s.parentId ?? null,
      canonicalKey: s.canonicalKey ?? '',
      managementStatus: s.managementStatus ?? 'MANAGED',
    });
  };

  const openDetail = (id: string) => {
    setSelectedId(id);
    loadSelected(id, frameworks).catch((e) => setError((e as Error).message));
  };

  const toggleMultiEnum = (key: string, option: string) => {
    const cur = Array.isArray(tagDraft[key]) ? [...(tagDraft[key] as string[])] : [];
    const idx = cur.indexOf(option);
    if (idx >= 0) cur.splice(idx, 1);
    else cur.push(option);
    setTagDraft({ ...tagDraft, [key]: cur });
  };

  const handlePromoteObserved = (key: string, valueType: TagValueType) => {
    setShowSchemaCard(true);
    setFieldDraft({
      ...EMPTY_FIELD,
      key: key.toLowerCase().replace(/[^a-z0-9_.:-]/g, '_'),
      label: key,
      valueType: valueType === 'ENUM' || valueType === 'MULTI_ENUM' ? 'STRING' : valueType,
      aliasesText: key,
    });
    setNotice(`미등록 태그 '${key}'를 아래 커스텀 필드 폼에 채웠습니다. 확인 후 추가하세요.`);
  };

  const applicableDefs = selectedDetail
    ? tagDefs.filter((d) => d.enabled && (!d.appliesTo || d.appliesTo.length === 0 || d.appliesTo.includes(selectedDetail.asset.type)))
    : [];

  return (
    <div className="section-stack">
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
          <h3 className="card-title" style={{ margin: 0 }}>
            <Database size={18} /> 데이터 인벤토리 (자산 · 태그 · 스코프)
          </h3>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button className="btn btn-xs" onClick={() => setShowCollectorCard((v) => !v)}>
              <KeyRound size={13} /> {showCollectorCard ? '수집기 설정 닫기' : '수집기 연결 설정 (암호화)'}
            </button>
            <button className="btn btn-xs" onClick={() => setShowSchemaCard((v) => !v)}>
              <Tag size={13} /> {showSchemaCard ? '커스텀 필드 사전 닫기' : `태그·커스텀 필드 사전 (${tagDefs.length})`}
            </button>
          </div>
        </div>
        <p className="text-sm text-muted">
          인증 범위 밖이라도 <strong>관리 대상(MANAGED)</strong>으로 등록해 관리할 수 있으며, 프레임워크별 포함/제외 스코프와 구조화 태그·커스텀 필드를
          상속·검증합니다.
        </p>

        <div className="inv-form">
          <label className="inv-field">
            이름
            <input className="input-text" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="예: 회원 DB" />
          </label>
          <label className="inv-field">
            유형
            <select className="input-select" value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
              {types.map((t) => (
                <option key={t} value={t}>
                  {TYPE_LABEL[t] ?? t}
                </option>
              ))}
            </select>
          </label>
          <label className="inv-field">
            환경
            <select className="input-select" value={form.environment} onChange={(e) => setForm({ ...form, environment: e.target.value })}>
              {envs.map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </label>
          <label className="inv-field">
            관리 상태
            <select
              className="input-select"
              value={form.managementStatus ?? 'MANAGED'}
              onChange={(e) => setForm({ ...form, managementStatus: e.target.value as ManagementStatus })}
            >
              {mgmtStatuses.map((st) => (
                <option key={st} value={st}>
                  {MGMT_LABEL[st]?.text ?? st}
                </option>
              ))}
            </select>
          </label>
          <label className="inv-field">
            상위 자산 (상속)
            <select
              className="input-select"
              value={form.parentId ?? ''}
              onChange={(e) => setForm({ ...form, parentId: e.target.value || null })}
            >
              <option value="">없음</option>
              {allSystems
                .filter((s) => s.id !== editingId)
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
            </select>
          </label>
          <label className="inv-field">
            담당자/팀
            <input className="input-text" value={form.owner} onChange={(e) => setForm({ ...form, owner: e.target.value })} placeholder="예: 결제플랫폼팀" />
          </label>
          <label className="inv-field">
            식별자 (ARN/도메인)
            <input
              className="input-text"
              value={form.canonicalKey ?? ''}
              onChange={(e) => setForm({ ...form, canonicalKey: e.target.value })}
              placeholder="선택: arn:aws:... 또는 도메인"
            />
          </label>
          <label className="inv-field">
            <span>개인정보 처리</span>
            <input type="checkbox" checked={form.hasPersonalData} onChange={(e) => setForm({ ...form, hasPersonalData: e.target.checked })} />
          </label>
        </div>

        <div className="btn-row">
          <button
            className="btn btn-primary"
            disabled={!form.name.trim()}
            onClick={() =>
              act(
                async () => {
                  await api.saveInventory(form, editingId ?? undefined);
                  setForm(EMPTY);
                  setEditingId(null);
                },
                editingId ? '시스템을 수정했습니다.' : '시스템을 추가했습니다.',
              )
            }
          >
            <Plus size={15} /> {editingId ? '수정 저장' : '시스템 추가'}
          </button>
          {editingId && (
            <button
              className="btn"
              onClick={() => {
                setEditingId(null);
                setForm(EMPTY);
              }}
            >
              취소
            </button>
          )}
        </div>

        {error && <div className="alert alert-error">{error}</div>}
        {notice && <div className="alert alert-info">{notice}</div>}

        <div className="inv-form" style={{ marginTop: 8 }}>
          <label className="inv-field">
            상태 필터
            <select className="input-select" value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)}>
              <option value="">전체 상태</option>
              {mgmtStatuses.map((st) => (
                <option key={st} value={st}>
                  {MGMT_LABEL[st]?.text ?? st}
                </option>
              ))}
            </select>
          </label>
          <label className="inv-field">
            태그 · 스코프 필터 (쉼표로 AND)
            <input
              className="input-text"
              value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value)}
              placeholder="예: env=prod, scope:isms-p=out"
            />
          </label>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>이름</th>
                <th>유형</th>
                <th>상태</th>
                <th>태그 · 스코프 요약</th>
                <th>담당</th>
                <th>개인정보</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {systems.map((s) => {
                const eff = effectiveMap[s.id];
                const mgmt = MGMT_LABEL[s.managementStatus ?? 'MANAGED'];
                return (
                  <tr key={s.id}>
                    <td>
                      <strong>{s.name}</strong>
                      {s.parentId && <div className="text-sm text-muted">상위: {nameById.get(s.parentId) ?? s.parentId}</div>}
                      {s.canonicalKey && <div className="text-sm text-muted">{s.canonicalKey}</div>}
                    </td>
                    <td>
                      {TYPE_LABEL[s.type] ?? s.type}
                      <div className="text-sm text-muted">{s.environment}</div>
                    </td>
                    <td>
                      <span className={`badge ${mgmt.cls}`}>{mgmt.text}</span>
                    </td>
                    <td>
                      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                        {eff?.tags
                          .filter((t) => !t.unregistered)
                          .slice(0, 4)
                          .map((t) => (
                            <span key={t.key} className={`badge ${t.drift ? 'badge-fail' : 'badge-na'}`}>
                              {t.key}={formatTagValue(t.value)}
                              {t.inheritedFrom ? ' ↑' : ''}
                              {t.drift ? ' ⚠' : ''}
                            </span>
                          ))}
                        {eff?.scopes.map((sc) => (
                          <span key={sc.frameworkId} className={`badge ${SCOPE_LABEL[sc.scope].cls}`}>
                            {sc.frameworkId}:{SCOPE_LABEL[sc.scope].text}
                            {sc.inheritedFrom ? ' ↑' : ''}
                          </span>
                        ))}
                        {eff && eff.missingRequiredKeys.length > 0 && (
                          <span className="badge badge-warn">필수 누락 {eff.missingRequiredKeys.length}</span>
                        )}
                      </div>
                    </td>
                    <td>{s.owner || '-'}</td>
                    <td>{s.hasPersonalData ? '예' : '-'}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      <button className="btn btn-xs" onClick={() => openDetail(s.id)} style={{ marginRight: 4 }}>
                        <Tag size={13} /> 태그·스코프
                      </button>
                      <button className="btn btn-xs" onClick={() => startEdit(s)} style={{ marginRight: 4 }}>
                        <Pencil size={13} />
                      </button>
                      <button className="btn btn-xs btn-danger" onClick={() => act(() => api.deleteInventory(s.id), '시스템을 삭제했습니다.')}>
                        <Trash2 size={13} />
                      </button>
                    </td>
                  </tr>
                );
              })}
              {systems.length === 0 && (
                <tr>
                  <td colSpan={7} className="text-muted">
                    조건에 맞는 시스템이 없습니다.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {selectedDetail && (
        <div className="card">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <h3 className="card-title" style={{ margin: 0 }}>
              <ShieldCheck size={18} /> {selectedDetail.asset.name} — 태그 · 커스텀 필드 · 스코프
            </h3>
            <button
              className="btn btn-xs"
              onClick={() => {
                setSelectedId(null);
                setSelectedDetail(null);
              }}
            >
              <X size={13} /> 닫기
            </button>
          </div>

          {selectedDetail.effective.missingRequiredKeys.length > 0 && (
            <div className="alert alert-warning" style={{ marginTop: 10 }}>
              필수 태그 누락: <strong>{selectedDetail.effective.missingRequiredKeys.join(', ')}</strong>
            </div>
          )}
          {selectedDetail.effective.driftKeys.length > 0 && (
            <div className="alert alert-error" style={{ marginTop: 10 }}>
              외부 태그와 확정값 불일치(Drift): <strong>{selectedDetail.effective.driftKeys.join(', ')}</strong>
            </div>
          )}

          <h4 style={{ marginTop: 14, marginBottom: 8 }}>구조화 태그 & 커스텀 필드</h4>
          <div className="inv-form">
            {applicableDefs.map((def) => {
              const effTag = selectedDetail.effective.tags.find((t) => t.key === def.key);
              const ownVal = tagDraft[def.key];
              const inheritedHint =
                effTag && effTag.inheritedFrom ? `상속: ${formatTagValue(effTag.value)} (${nameById.get(effTag.inheritedFrom) ?? effTag.inheritedFrom})` : '';
              return (
                <label key={def.key} className="inv-field">
                  <span>
                    {def.label} <code className="text-sm">{def.key}</code>
                    {def.required ? ' *' : ''}
                    {def.category === 'CUSTOM' && <span className="badge badge-na" style={{ marginLeft: 4 }}>커스텀</span>}
                    {def.authority === 'MANAGED_ONLY' && <span className="badge badge-warn" style={{ marginLeft: 4 }}>보안확정</span>}
                  </span>

                  {def.valueType === 'ENUM' && (
                    <select
                      className="input-select"
                      value={typeof ownVal === 'string' ? ownVal : ''}
                      onChange={(e) => setTagDraft({ ...tagDraft, [def.key]: e.target.value })}
                    >
                      <option value="">{inheritedHint || '(미지정)'}</option>
                      {(def.allowedValues ?? []).map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  )}

                  {def.valueType === 'MULTI_ENUM' && (
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8, paddingTop: 4 }}>
                      {(def.allowedValues ?? []).map((opt) => {
                        const checked = Array.isArray(ownVal) && ownVal.includes(opt);
                        return (
                          <label key={opt} style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 13 }}>
                            <input type="checkbox" checked={checked} onChange={() => toggleMultiEnum(def.key, opt)} />
                            {opt}
                          </label>
                        );
                      })}
                    </div>
                  )}

                  {def.valueType === 'STRING' && (
                    <input
                      className="input-text"
                      value={typeof ownVal === 'string' ? ownVal : ''}
                      placeholder={inheritedHint || def.pattern || ''}
                      onChange={(e) => setTagDraft({ ...tagDraft, [def.key]: e.target.value })}
                    />
                  )}

                  {def.valueType === 'NUMBER' && (
                    <input
                      type="number"
                      className="input-text"
                      value={ownVal === undefined || ownVal === null ? '' : String(ownVal)}
                      placeholder={inheritedHint}
                      onChange={(e) => setTagDraft({ ...tagDraft, [def.key]: e.target.value === '' ? '' : Number(e.target.value) })}
                    />
                  )}

                  {def.valueType === 'BOOLEAN' && (
                    <select
                      className="input-select"
                      value={ownVal === true ? 'true' : ownVal === false ? 'false' : ''}
                      onChange={(e) =>
                        setTagDraft({
                          ...tagDraft,
                          [def.key]: e.target.value === '' ? '' : e.target.value === 'true',
                        })
                      }
                    >
                      <option value="">{inheritedHint || '(미지정)'}</option>
                      <option value="true">예 (true)</option>
                      <option value="false">아니오 (false)</option>
                    </select>
                  )}

                  {def.valueType === 'DATE' && (
                    <input
                      type="date"
                      className="input-text"
                      value={typeof ownVal === 'string' ? ownVal : ''}
                      onChange={(e) => setTagDraft({ ...tagDraft, [def.key]: e.target.value })}
                    />
                  )}

                  {inheritedHint && <span className="text-sm text-muted">{inheritedHint}</span>}
                  {effTag?.drift && effTag.observedValue !== undefined && (
                    <span className="text-sm" style={{ color: 'var(--danger, #111111)', fontWeight: 600 }}>
                      외부 관측값: {formatTagValue(effTag.observedValue)}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
          <div className="btn-row">
            <button
              className="btn btn-primary"
              onClick={() => act(() => api.saveAssetTags(selectedDetail.asset.id, tagDraft), '태그를 저장했습니다.')}
            >
              태그 저장
            </button>
          </div>

          {selectedDetail.effective.tags.some((t) => t.unregistered) && (
            <div style={{ marginTop: 12 }}>
              <h4>미등록 외부 관측 태그</h4>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
                {selectedDetail.effective.tags
                  .filter((t) => t.unregistered)
                  .map((t) => (
                    <span key={t.key} className="badge badge-warn" style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                      {t.key}={formatTagValue(t.value)}
                      <button className="btn btn-xs" onClick={() => handlePromoteObserved(t.key, t.valueType)}>
                        커스텀 필드로 승격
                      </button>
                    </span>
                  ))}
              </div>
            </div>
          )}

          <h4 style={{ marginTop: 18, marginBottom: 8 }}>프레임워크별 심사 스코프</h4>
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>프레임워크</th>
                  <th>현재 유효</th>
                  <th>스코프 설정</th>
                  <th>사유 (제외 시 필수)</th>
                  <th>재검토일</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {frameworks.map((fw) => {
                  const effSc = selectedDetail.effective.scopes.find((s) => s.frameworkId === fw.id);
                  const ownSc = selectedDetail.ownScopes.find((s) => s.frameworkId === fw.id);
                  const draft = scopeDrafts[fw.id] ?? { scope: 'IN_SCOPE' as ScopeValue, rationale: '', reviewBy: '' };
                  return (
                    <tr key={fw.id}>
                      <td>
                        <strong>{fw.shortName || fw.name}</strong>
                        <div className="text-sm text-muted">{fw.id}</div>
                      </td>
                      <td>
                        {effSc ? (
                          <>
                            <span className={`badge ${SCOPE_LABEL[effSc.scope].cls}`}>{SCOPE_LABEL[effSc.scope].text}</span>
                            {effSc.inheritedFrom && (
                              <div className="text-sm text-muted">상속: {nameById.get(effSc.inheritedFrom) ?? effSc.inheritedFrom}</div>
                            )}
                            {effSc.reviewDue && <div className="text-sm" style={{ color: 'var(--danger, #111111)', fontWeight: 600 }}>재검토 기한 초과</div>}
                          </>
                        ) : (
                          <span className="text-muted">미설정</span>
                        )}
                      </td>
                      <td>
                        <select
                          className="input-select"
                          value={draft.scope}
                          onChange={(e) =>
                            setScopeDrafts({ ...scopeDrafts, [fw.id]: { ...draft, scope: e.target.value as ScopeValue } })
                          }
                        >
                          <option value="IN_SCOPE">포함 (IN_SCOPE)</option>
                          <option value="INDIRECT">간접 (INDIRECT)</option>
                          <option value="OUT_OF_SCOPE">제외 (OUT_OF_SCOPE)</option>
                        </select>
                      </td>
                      <td>
                        <input
                          className="input-text"
                          value={draft.rationale}
                          onChange={(e) => setScopeDrafts({ ...scopeDrafts, [fw.id]: { ...draft, rationale: e.target.value } })}
                          placeholder="예: 실데이터 미보관·망분리"
                        />
                      </td>
                      <td>
                        <input
                          type="date"
                          className="input-text"
                          value={draft.reviewBy}
                          onChange={(e) => setScopeDrafts({ ...scopeDrafts, [fw.id]: { ...draft, reviewBy: e.target.value } })}
                        />
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <button
                          className="btn btn-xs btn-primary"
                          style={{ marginRight: 4 }}
                          onClick={() =>
                            act(
                              () =>
                                api.saveAssetScope(selectedDetail.asset.id, fw.id, {
                                  scope: draft.scope,
                                  rationale: draft.rationale,
                                  reviewBy: draft.reviewBy || null,
                                }),
                              `${fw.shortName || fw.id} 스코프를 저장했습니다.`,
                            )
                          }
                        >
                          저장
                        </button>
                        {ownSc && (
                          <button
                            className="btn btn-xs btn-danger"
                            onClick={() =>
                              act(
                                () => api.deleteAssetScope(selectedDetail.asset.id, fw.id),
                                `${fw.shortName || fw.id} 직접 설정을 해제했습니다.`,
                              )
                            }
                          >
                            해제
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
      )}

      {showCollectorCard && <CollectorConfigPanel />}

      {showSchemaCard && (
        <div className="card">
          <h3 className="card-title">
            <Tag size={18} /> 태그 · 커스텀 필드 사전
          </h3>
          <p className="text-sm text-muted">
            기본 내장 태그는 삭제할 수 없으며, 회사에 필요한 <strong>커스텀 필드</strong>(예: <code>cost_center</code>, <code>cia_grade</code>)를
            자유롭게 추가할 수 있습니다.
          </p>

          <div className="inv-form">
            <label className="inv-field">
              키 (영문 소문자)
              <input
                className="input-text"
                value={fieldDraft.key}
                onChange={(e) => setFieldDraft({ ...fieldDraft, key: e.target.value })}
                placeholder="예: cost_center"
              />
            </label>
            <label className="inv-field">
              표시명
              <input
                className="input-text"
                value={fieldDraft.label}
                onChange={(e) => setFieldDraft({ ...fieldDraft, label: e.target.value })}
                placeholder="예: 비용 센터"
              />
            </label>
            <label className="inv-field">
              값 타입
              <select
                className="input-select"
                value={fieldDraft.valueType}
                onChange={(e) => setFieldDraft({ ...fieldDraft, valueType: e.target.value as TagValueType })}
              >
                {(valueTypes.length > 0 ? valueTypes : ['STRING', 'ENUM', 'MULTI_ENUM', 'NUMBER', 'BOOLEAN', 'DATE']).map((vt) => (
                  <option key={vt} value={vt}>
                    {vt}
                  </option>
                ))}
              </select>
            </label>
            {(fieldDraft.valueType === 'ENUM' || fieldDraft.valueType === 'MULTI_ENUM') && (
              <label className="inv-field">
                허용값 (쉼표 구분)
                <input
                  className="input-text"
                  value={fieldDraft.allowedValuesText}
                  onChange={(e) => setFieldDraft({ ...fieldDraft, allowedValuesText: e.target.value })}
                  placeholder="예: 1등급, 2등급, 3등급"
                />
              </label>
            )}
            {fieldDraft.valueType === 'STRING' && (
              <label className="inv-field">
                정규식 패턴 (선택)
                <input
                  className="input-text"
                  value={fieldDraft.pattern}
                  onChange={(e) => setFieldDraft({ ...fieldDraft, pattern: e.target.value })}
                  placeholder="예: ^CC-[0-9]{4}$"
                />
              </label>
            )}
            <label className="inv-field">
              외부 태그 별칭 (쉼표)
              <input
                className="input-text"
                value={fieldDraft.aliasesText}
                onChange={(e) => setFieldDraft({ ...fieldDraft, aliasesText: e.target.value })}
                placeholder="예: CostCenter, finops/cc"
              />
            </label>
            <label className="inv-field">
              권한 기준
              <select
                className="input-select"
                value={fieldDraft.authority}
                onChange={(e) => setFieldDraft({ ...fieldDraft, authority: e.target.value as TagAuthority })}
              >
                <option value="OBSERVED_OK">외부 태그 수용 (OBSERVED_OK)</option>
                <option value="MANAGED_ONLY">보안 확정 우선 (MANAGED_ONLY)</option>
              </select>
            </label>
            <label className="inv-field">
              <span>필수 입력</span>
              <input type="checkbox" checked={fieldDraft.required} onChange={(e) => setFieldDraft({ ...fieldDraft, required: e.target.checked })} />
            </label>
            <label className="inv-field">
              <span>상위 자산 상속</span>
              <input type="checkbox" checked={fieldDraft.inheritable} onChange={(e) => setFieldDraft({ ...fieldDraft, inheritable: e.target.checked })} />
            </label>
          </div>

          <div className="btn-row">
            <button
              className="btn btn-primary"
              disabled={!fieldDraft.key.trim() || !fieldDraft.label.trim()}
              onClick={() =>
                act(async () => {
                  const allowedValues =
                    fieldDraft.valueType === 'ENUM' || fieldDraft.valueType === 'MULTI_ENUM'
                      ? fieldDraft.allowedValuesText.split(',').map((s) => s.trim()).filter(Boolean)
                      : null;
                  const externalKeyAliases = fieldDraft.aliasesText.split(',').map((s) => s.trim()).filter(Boolean);
                  await api.createTagDefinition({
                    key: fieldDraft.key.trim(),
                    label: fieldDraft.label.trim(),
                    valueType: fieldDraft.valueType,
                    allowedValues,
                    pattern: fieldDraft.pattern.trim() || null,
                    appliesTo: fieldDraft.appliesTo.length > 0 ? fieldDraft.appliesTo : null,
                    externalKeyAliases,
                    required: fieldDraft.required,
                    inheritable: fieldDraft.inheritable,
                    authority: fieldDraft.authority,
                    description: fieldDraft.description.trim(),
                  });
                  setFieldDraft(EMPTY_FIELD);
                }, '커스텀 필드를 추가했습니다.')
              }
            >
              <Plus size={15} /> 커스텀 필드 추가
            </button>
          </div>

          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th>키</th>
                  <th>표시명</th>
                  <th>구분</th>
                  <th>타입 / 허용값</th>
                  <th>옵션</th>
                  <th>별칭</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {tagDefs.map((d) => (
                  <tr key={d.key} style={{ opacity: d.enabled ? 1 : 0.55 }}>
                    <td><code>{d.key}</code></td>
                    <td>{d.label}</td>
                    <td><span className={`badge ${d.category === 'CUSTOM' ? 'badge-na' : 'badge-pass'}`}>{CATEGORY_LABEL[d.category]}</span></td>
                    <td>
                      {d.valueType}
                      {d.allowedValues && <div className="text-sm text-muted">{d.allowedValues.join(', ')}</div>}
                      {d.pattern && <div className="text-sm text-muted">/{d.pattern}/</div>}
                    </td>
                    <td className="text-sm">
                      {[d.required && '필수', d.inheritable && '상속', d.authority === 'MANAGED_ONLY' && '보안확정'].filter(Boolean).join(' · ') || '-'}
                    </td>
                    <td className="text-sm text-muted">{d.externalKeyAliases.join(', ') || '-'}</td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {d.category === 'CUSTOM' && (
                        <>
                          <button
                            className="btn btn-xs"
                            style={{ marginRight: 4 }}
                            onClick={() => act(() => api.updateTagDefinition(d.key, { enabled: !d.enabled }))}
                          >
                            {d.enabled ? '비활성' : '활성'}
                          </button>
                          <button
                            className="btn btn-xs btn-danger"
                            onClick={() => act(() => api.deleteTagDefinition(d.key), `커스텀 필드 '${d.key}'를 삭제했습니다.`)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <div className="card">
        <h3 className="card-title">
          <Lightbulb size={18} /> 연동 추천
        </h3>
        {report && (
          <>
            <p className="text-sm">
              시스템 {report.summary.systems}개 · 연동됨 {report.summary.connected} · 조치 필요 {report.summary.needsAction} · 수동 증적{' '}
              {report.summary.manualEvidenceSystems}
            </p>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>우선순위</th>
                    <th>시스템</th>
                    <th>상태</th>
                    <th>추천 내용</th>
                  </tr>
                </thead>
                <tbody>
                  {report.recommendations.map((r) => (
                    <tr key={r.systemId}>
                      <td>{PRIORITY_LABEL[r.priority]}</td>
                      <td>
                        {r.name}
                        <div className="text-sm text-muted">{TYPE_LABEL[r.type] ?? r.type}</div>
                      </td>
                      <td>
                        <span className={`badge ${STATUS_LABEL[r.status].cls}`}>{STATUS_LABEL[r.status].text}</span>
                      </td>
                      <td>
                        <div>{r.nextAction}</div>
                        {r.reasons.length > 0 && <div className="text-sm text-muted">{r.reasons.join(' · ')}</div>}
                        {r.unknownRulesResolved.length > 0 && (
                          <div className="text-sm">UNKNOWN 규칙: {r.unknownRulesResolved.map((u) => u.title).join(', ')}</div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            {report.missingSystemTypes.length > 0 && (
              <div className="alert alert-warning">
                <strong>인벤토리에 없는 유형</strong>
                <ul>
                  {report.missingSystemTypes.map((m) => (
                    <li key={m.type}>
                      {TYPE_LABEL[m.type] ?? m.type}: {m.reason}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {report.manualFacts.length > 0 && (
              <p className="text-sm text-muted">수집기로 채울 수 없어 수동 입력이 필요한 팩트: {report.manualFacts.join(', ')}</p>
            )}
            <p className="text-sm text-muted">{report.notice}</p>
          </>
        )}
      </div>
    </div>
  );
};
