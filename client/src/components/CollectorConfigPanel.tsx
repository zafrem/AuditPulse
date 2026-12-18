import React, { useCallback, useEffect, useState } from 'react';
import { KeyRound, Lock, Pencil, Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import type { CollectorConfigItem, CollectorProviderSchema } from '../types';

export const CollectorConfigPanel: React.FC = () => {
  const [configs, setConfigs] = useState<CollectorConfigItem[]>([]);
  const [schemas, setSchemas] = useState<CollectorProviderSchema[]>([]);
  const [editing, setEditing] = useState<CollectorConfigItem | null>(null);

  const [name, setName] = useState('');
  const [provider, setProvider] = useState('AWS_API');
  const [enabled, setEnabled] = useState(true);
  const [scheduleCron, setScheduleCron] = useState('0 2 * * *');
  const [note, setNote] = useState('');
  const [configVals, setConfigVals] = useState<Record<string, string>>({});
  const [secretVals, setSecretVals] = useState<Record<string, string>>({});
  const [clearSecrets, setClearSecrets] = useState<Set<string>>(new Set());
  const [extraSecretKey, setExtraSecretKey] = useState('');
  const [extraSecretVal, setExtraSecretVal] = useState('');

  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const res = await api.getCollectorConfigs();
    setConfigs(res.configs);
    setSchemas(res.schemas);
  }, []);

  useEffect(() => {
    load().catch((e) => setError((e as Error).message));
  }, [load]);

  const resetForm = () => {
    setEditing(null);
    setName('');
    setProvider('AWS_API');
    setEnabled(true);
    setScheduleCron('0 2 * * *');
    setNote('');
    setConfigVals({});
    setSecretVals({});
    setClearSecrets(new Set());
    setExtraSecretKey('');
    setExtraSecretVal('');
  };

  const startEdit = (item: CollectorConfigItem) => {
    setEditing(item);
    setName(item.name);
    setProvider(item.provider);
    setEnabled(item.enabled);
    setScheduleCron(item.scheduleCron);
    setNote(item.note);
    setConfigVals({ ...item.config });
    setSecretVals({});
    setClearSecrets(new Set());
    setError(null);
    setNotice(null);
  };

  const activeSchema = schemas.find((s) => s.provider === (editing ? editing.provider : provider));
  const schemaLabel = (p: string) => schemas.find((s) => s.provider === p)?.label ?? p;

  const toggleClear = (k: string) => {
    const next = new Set(clearSecrets);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setClearSecrets(next);
  };

  const handleSave = async () => {
    setError(null);
    setNotice(null);
    try {
      const secretsPayload: Record<string, string> = {};
      for (const [k, v] of Object.entries(secretVals)) {
        if (v.trim()) secretsPayload[k] = v;
      }
      if (extraSecretKey.trim() && extraSecretVal.trim()) {
        secretsPayload[extraSecretKey.trim()] = extraSecretVal;
      }
      await api.saveCollectorConfig(
        {
          name: name.trim(),
          provider: editing ? undefined : provider,
          enabled,
          scheduleCron: scheduleCron.trim(),
          config: configVals,
          secrets: secretsPayload,
          clearSecrets: Array.from(clearSecrets),
          note: note.trim(),
        },
        editing?.id,
      );
      await load();
      setNotice(editing ? '수집기 설정을 수정했습니다. (민감 필드는 AES-256-GCM 암호화 저장)' : '수집기 설정을 추가했습니다.');
      resetForm();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleToggleEnabled = async (item: CollectorConfigItem) => {
    setError(null);
    try {
      await api.saveCollectorConfig({ name: item.name, enabled: !item.enabled }, item.id);
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleDelete = async (item: CollectorConfigItem) => {
    setError(null);
    setNotice(null);
    try {
      await api.deleteCollectorConfig(item.id);
      if (editing?.id === item.id) resetForm();
      await load();
      setNotice(`수집기 설정 '${item.name}'을 삭제했습니다.`);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="card">
      <h3 className="card-title">
        <KeyRound size={18} /> 수집기 연결 설정 (암호화 보관)
      </h3>
      <p className="text-sm text-muted">
        <Lock size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
        ID · Token · Secret 등 민감 필드는 저장 시 <strong>AES-256-GCM (<code>APENC1</code>)</strong>으로 암호화되며(운영 환경은{' '}
        <code>EVIDENCE_ENCRYPTION_KEY</code> 필수), 조회 API와 화면에는 마스킹된 값만 표시됩니다. 감사 로그에도 값은 기록되지 않습니다.
      </p>

      <div className="inv-form">
        <label className="inv-field">
          설정 이름
          <input
            className="input-text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="예: prod-aws-readonly"
          />
        </label>
        <label className="inv-field">
          커넥터 유형
          <select
            className="input-select"
            value={editing ? editing.provider : provider}
            disabled={Boolean(editing)}
            onChange={(e) => {
              setProvider(e.target.value);
              setConfigVals({});
              setSecretVals({});
            }}
          >
            {schemas.map((s) => (
              <option key={s.provider} value={s.provider}>
                {s.label}
              </option>
            ))}
          </select>
        </label>
        <label className="inv-field">
          수집 주기 (Cron, 선택)
          <input
            className="input-text"
            value={scheduleCron}
            onChange={(e) => setScheduleCron(e.target.value)}
            placeholder="예: 0 2 * * *"
          />
        </label>
        <label className="inv-field">
          메모
          <input className="input-text" value={note} onChange={(e) => setNote(e.target.value)} placeholder="예: 조직 전체 읽기 전용" />
        </label>
        <label className="inv-field">
          <span>활성화</span>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        </label>
      </div>

      {activeSchema && (
        <>
          <p className="text-sm text-muted" style={{ marginTop: 4 }}>
            {activeSchema.description}
          </p>
          <div className="inv-form">
            {activeSchema.fields.map((f) => {
              if (!f.secret) {
                return (
                  <label key={f.key} className="inv-field">
                    <span>
                      {f.label}
                      {f.required ? ' *' : ''}
                    </span>
                    <input
                      className="input-text"
                      value={configVals[f.key] ?? ''}
                      placeholder={f.placeholder ?? ''}
                      onChange={(e) => setConfigVals({ ...configVals, [f.key]: e.target.value })}
                    />
                  </label>
                );
              }
              const existingInfo = editing?.secrets[f.key];
              const isClearing = clearSecrets.has(f.key);
              return (
                <label key={f.key} className="inv-field">
                  <span>
                    <Lock size={11} style={{ marginRight: 3, verticalAlign: 'middle' }} />
                    {f.label}
                    {f.required && !existingInfo?.configured ? ' *' : ''}
                    {existingInfo?.configured && (
                      <span className="badge badge-pass" style={{ marginLeft: 6 }}>
                        저장됨 {existingInfo.masked}
                      </span>
                    )}
                  </span>
                  {f.multiline ? (
                    <textarea
                      className="input-text"
                      rows={3}
                      disabled={isClearing}
                      value={secretVals[f.key] ?? ''}
                      placeholder={existingInfo?.configured ? '비워두면 기존 암호화 값 유지' : f.placeholder ?? '암호화 저장'}
                      onChange={(e) => setSecretVals({ ...secretVals, [f.key]: e.target.value })}
                    />
                  ) : (
                    <input
                      type="password"
                      autoComplete="new-password"
                      className="input-text"
                      disabled={isClearing}
                      value={secretVals[f.key] ?? ''}
                      placeholder={existingInfo?.configured ? '비워두면 기존 암호화 값 유지' : f.placeholder ?? '암호화 저장'}
                      onChange={(e) => setSecretVals({ ...secretVals, [f.key]: e.target.value })}
                    />
                  )}
                  {existingInfo?.configured && (
                    <span className="text-sm text-muted" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <input type="checkbox" checked={isClearing} onChange={() => toggleClear(f.key)} />
                      저장된 값 삭제
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        </>
      )}

      {editing && editing.customSecretKeys.length > 0 && (
        <div style={{ marginBottom: 10 }}>
          <span className="text-sm text-muted">추가된 커스텀 시크릿: </span>
          {editing.customSecretKeys.map((k) => (
            <label key={k} className="badge badge-na" style={{ marginRight: 6, display: 'inline-flex', alignItems: 'center', gap: 4 }}>
              <code>{k}</code> ({editing.secrets[k]?.masked})
              <input type="checkbox" checked={clearSecrets.has(k)} onChange={() => toggleClear(k)} title="삭제" />
            </label>
          ))}
        </div>
      )}

      <div className="inv-form">
        <label className="inv-field">
          커스텀 시크릿 키 (선택)
          <input
            className="input-text"
            value={extraSecretKey}
            onChange={(e) => setExtraSecretKey(e.target.value)}
            placeholder="예: customApiSecret"
          />
        </label>
        <label className="inv-field">
          커스텀 시크릿 값 (암호화 저장)
          <input
            type="password"
            autoComplete="new-password"
            className="input-text"
            value={extraSecretVal}
            onChange={(e) => setExtraSecretVal(e.target.value)}
            placeholder="값 입력"
          />
        </label>
      </div>

      <div className="btn-row">
        <button className="btn btn-primary" disabled={!name.trim()} onClick={handleSave}>
          <Plus size={15} /> {editing ? '설정 수정 저장' : '수집기 설정 추가'}
        </button>
        {editing && (
          <button className="btn" onClick={resetForm}>
            취소
          </button>
        )}
      </div>

      {error && <div className="alert alert-error">{error}</div>}
      {notice && <div className="alert alert-info">{notice}</div>}

      <div className="table-wrap">
        <table className="data-table">
          <thead>
            <tr>
              <th>이름</th>
              <th>커넥터</th>
              <th>상태</th>
              <th>주기</th>
              <th>암호화 시크릿</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {configs.map((c) => {
              const configuredKeys = Object.entries(c.secrets)
                .filter(([, info]) => info.configured)
                .map(([k, info]) => `${k}(${info.masked})`);
              return (
                <tr key={c.id} style={{ opacity: c.enabled ? 1 : 0.6 }}>
                  <td>
                    <strong>{c.name}</strong>
                    {c.note && <div className="text-sm text-muted">{c.note}</div>}
                  </td>
                  <td>{schemaLabel(c.provider)}</td>
                  <td>
                    <span className={`badge ${c.enabled ? 'badge-pass' : 'badge-na'}`}>{c.enabled ? '활성' : '비활성'}</span>
                  </td>
                  <td className="text-sm"><code>{c.scheduleCron || '-'}</code></td>
                  <td className="text-sm text-muted">{configuredKeys.join(', ') || '미등록'}</td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <button className="btn btn-xs" style={{ marginRight: 4 }} onClick={() => handleToggleEnabled(c)}>
                      {c.enabled ? '비활성' : '활성'}
                    </button>
                    <button className="btn btn-xs" style={{ marginRight: 4 }} onClick={() => startEdit(c)}>
                      <Pencil size={13} />
                    </button>
                    <button className="btn btn-xs btn-danger" onClick={() => handleDelete(c)}>
                      <Trash2 size={13} />
                    </button>
                  </td>
                </tr>
              );
            })}
            {configs.length === 0 && (
              <tr>
                <td colSpan={6} className="text-muted">
                  등록된 수집기 설정이 없습니다.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
};
