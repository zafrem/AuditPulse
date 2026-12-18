import React, { useCallback, useEffect, useState } from 'react';
import { BellRing, Check, Lock, Mail, Plus, Send, Trash2 } from 'lucide-react';
import { api } from '../api';
import type { DataRequestCategory, DataRequestChannel, DataRequestRecord, DataRequestStatus, EmailSettings } from '../types';

const STATUS_BADGE: Record<DataRequestStatus, { text: string; cls: string }> = {
  PENDING: { text: '대기', cls: 'badge-warn' },
  IN_PROGRESS: { text: '진행 중', cls: 'badge-unknown' },
  SUBMITTED: { text: '제출 완료', cls: 'badge-pass' },
  APPROVED: { text: '승인 완료', cls: 'badge-pass' },
  CANCELLED: { text: '취소', cls: 'badge-na' },
};

const CAT_LABEL: Record<DataRequestCategory, string> = {
  EVIDENCE: '증적 자료',
  FACT: '정형 팩트',
  ARCHITECTURE: '아키텍처',
  ACTION: '개선 조치',
  GENERAL: '일반 요청',
};

const INTERVAL_LABEL: Record<number, string> = {
  0: '꺼짐',
  24: '매일',
  48: '2일마다',
  72: '3일마다',
  168: '매주',
};

function defaultDueDate(days = 7): string {
  return new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
}

function dueBadge(dueDate: string, status: DataRequestStatus): { text: string; cls: string } | null {
  if (status === 'APPROVED' || status === 'CANCELLED' || status === 'SUBMITTED') return null;
  const todayMs = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`);
  const dueMs = Date.parse(`${dueDate}T00:00:00Z`);
  if (Number.isNaN(dueMs)) return null;
  const diff = Math.round((dueMs - todayMs) / 86_400_000);
  if (diff < 0) return { text: `초과 +${Math.abs(diff)}일`, cls: 'badge-fail' };
  if (diff <= 2) return { text: diff === 0 ? 'D-DAY' : `D-${diff}`, cls: 'badge-warn' };
  return { text: `D-${diff}`, cls: 'badge-na' };
}

export const DataRequestsPanel: React.FC = () => {
  const [requests, setRequests] = useState<DataRequestRecord[]>([]);
  const [emailSettings, setEmailSettings] = useState<EmailSettings | null>(null);
  const [showSmtp, setShowSmtp] = useState(false);

  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<DataRequestCategory>('EVIDENCE');
  const [targetRef, setTargetRef] = useState('');
  const [description, setDescription] = useState('');
  const [recipientName, setRecipientName] = useState('');
  const [recipientTeam, setRecipientTeam] = useState('');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [recipientSlack, setRecipientSlack] = useState('');
  const [channel, setChannel] = useState<DataRequestChannel>('BOTH');
  const [dueDate, setDueDate] = useState(defaultDueDate(7));
  const [reminderHours, setReminderHours] = useState(72);
  const [sendNow, setSendNow] = useState(true);

  const [smtpPassword, setSmtpPassword] = useState('');
  const [testTo, setTestTo] = useState('');

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [reqRes, mailRes] = await Promise.all([api.getDataRequests(), api.getEmailSettings()]);
    setRequests(reqRes.requests);
    setEmailSettings(mailRes);
  }, []);

  useEffect(() => {
    load().catch((e) => setError((e as Error).message));
  }, [load]);

  const act = async (fn: () => Promise<string | void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const msg = await fn();
      await load();
      if (msg) setNotice(msg);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="section-stack">
      <div className="card">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <h3 className="card-title" style={{ margin: 0 }}>
            <BellRing size={18} /> 자료 요청 · 정기 독촉 (이메일 / Slack)
          </h3>
          <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-xs btn-outline" onClick={() => setShowSmtp((v) => !v)}>
              <Mail size={13} /> {showSmtp ? 'SMTP 설정 닫기' : 'SMTP 이메일 설정 (암호화)'}
            </button>
            <button
              type="button"
              className="btn btn-xs btn-outline"
              disabled={busy}
              onClick={() =>
                act(async () => {
                  const res = await api.remindDueDataRequests();
                  return `주기 도래 미제출 요청 ${res.processed}건에 리마인더를 발송했습니다.`;
                })
              }
            >
              <Send size={13} /> 도래분 일괄 독촉
            </button>
          </div>
        </div>
        <p className="text-sm text-muted">
          자동 수집이 불가능한 증적·팩트·아키텍처 자료를 담당자에게 요청하고, 제출될 때까지 설정한 주기마다 <strong>Slack</strong> 또는{' '}
          <strong>이메일</strong>로 자동 리마인더를 보냅니다. (SMTP/Slack 미설정 시 <code>DRY_RUN</code>으로 이력만 기록)
        </p>

        {showSmtp && emailSettings && (
          <div style={{ padding: 14, borderRadius: 10, border: '1px solid var(--border)', background: 'var(--surface-subtle)', marginBottom: 14 }}>
            <div className="text-sm" style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8, fontWeight: 700 }}>
              <Lock size={14} /> SMTP 이메일 설정 (비밀번호 AES-256-GCM 암호화 저장)
              {emailSettings.passwordConfigured && (
                <span className="badge badge-pass">비밀번호 저장됨 {emailSettings.passwordMasked}</span>
              )}
            </div>
            <div className="inv-form">
              <label className="inv-field">
                <span>이메일 발송 활성화</span>
                <input
                  type="checkbox"
                  checked={emailSettings.enabled}
                  onChange={(e) => setEmailSettings({ ...emailSettings, enabled: e.target.checked })}
                />
              </label>
              <label className="inv-field">
                SMTP Host
                <input
                  className="input-text"
                  value={emailSettings.host}
                  onChange={(e) => setEmailSettings({ ...emailSettings, host: e.target.value })}
                  placeholder="예: smtp.gmail.com"
                />
              </label>
              <label className="inv-field">
                Port
                <input
                  type="number"
                  className="input-text"
                  value={emailSettings.port}
                  onChange={(e) => setEmailSettings({ ...emailSettings, port: Number(e.target.value) })}
                />
              </label>
              <label className="inv-field">
                <span>TLS/SSL (465)</span>
                <input
                  type="checkbox"
                  checked={emailSettings.secure}
                  onChange={(e) => setEmailSettings({ ...emailSettings, secure: e.target.checked })}
                />
              </label>
              <label className="inv-field">
                Username
                <input
                  className="input-text"
                  value={emailSettings.username}
                  onChange={(e) => setEmailSettings({ ...emailSettings, username: e.target.value })}
                  placeholder="noreply@company.com"
                />
              </label>
              <label className="inv-field">
                Password / 앱 비밀번호
                <input
                  type="password"
                  autoComplete="new-password"
                  className="input-text"
                  value={smtpPassword}
                  onChange={(e) => setSmtpPassword(e.target.value)}
                  placeholder={emailSettings.passwordConfigured ? '비워두면 기존 값 유지' : '암호화 저장'}
                />
              </label>
              <label className="inv-field">
                발신 이메일 (From)
                <input
                  className="input-text"
                  value={emailSettings.fromAddress}
                  onChange={(e) => setEmailSettings({ ...emailSettings, fromAddress: e.target.value })}
                  placeholder="security@company.com"
                />
              </label>
              <label className="inv-field">
                발신자 표시명
                <input
                  className="input-text"
                  value={emailSettings.fromName}
                  onChange={(e) => setEmailSettings({ ...emailSettings, fromName: e.target.value })}
                  placeholder="AuditPulse 보안팀"
                />
              </label>
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <button
                type="button"
                className="btn btn-xs btn-primary"
                disabled={busy}
                onClick={() =>
                  act(async () => {
                    const updated = await api.saveEmailSettings({
                      enabled: emailSettings.enabled,
                      host: emailSettings.host,
                      port: emailSettings.port,
                      secure: emailSettings.secure,
                      username: emailSettings.username,
                      fromAddress: emailSettings.fromAddress,
                      fromName: emailSettings.fromName,
                      password: smtpPassword || undefined,
                    });
                    setEmailSettings(updated);
                    setSmtpPassword('');
                    return 'SMTP 이메일 설정을 저장했습니다.';
                  })
                }
              >
                SMTP 설정 저장
              </button>
              <input
                className="input-text"
                style={{ maxWidth: 220, padding: '4px 8px', fontSize: 12 }}
                value={testTo}
                onChange={(e) => setTestTo(e.target.value)}
                placeholder="테스트 수신 이메일"
              />
              <button
                type="button"
                className="btn btn-xs btn-outline"
                disabled={busy || !testTo.trim()}
                onClick={() =>
                  act(async () => {
                    const r = await api.testEmailSettings(testTo.trim());
                    return `테스트 메일 결과 [${r.status}]: ${r.message}`;
                  })
                }
              >
                테스트 발송
              </button>
            </div>
          </div>
        )}

        <div className="inv-form">
          <label className="inv-field">
            요청 제목 *
            <input
              className="input-text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="예: 2026년 4분기 정기 보안 교육 이수 결과서"
            />
          </label>
          <label className="inv-field">
            유형
            <select className="input-select" value={category} onChange={(e) => setCategory(e.target.value as DataRequestCategory)}>
              {Object.entries(CAT_LABEL).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
          </label>
          <label className="inv-field">
            대상 코드/팩트 (선택)
            <input
              className="input-text"
              value={targetRef}
              onChange={(e) => setTargetRef(e.target.value)}
              placeholder="예: 2.2.4 또는 tech.backup..."
            />
          </label>
          <label className="inv-field">
            담당자명 *
            <input className="input-text" value={recipientName} onChange={(e) => setRecipientName(e.target.value)} placeholder="예: 김보안" />
          </label>
          <label className="inv-field">
            소속 팀
            <input className="input-text" value={recipientTeam} onChange={(e) => setRecipientTeam(e.target.value)} placeholder="예: 피플운영팀" />
          </label>
          <label className="inv-field">
            수신 이메일
            <input className="input-text" value={recipientEmail} onChange={(e) => setRecipientEmail(e.target.value)} placeholder="kim@company.com" />
          </label>
          <label className="inv-field">
            Slack 멘션 또는 Webhook URL
            <input
              className="input-text"
              value={recipientSlack}
              onChange={(e) => setRecipientSlack(e.target.value)}
              placeholder="@kim 또는 https://hooks.slack.com/..."
            />
          </label>
          <label className="inv-field">
            알림 채널
            <select className="input-select" value={channel} onChange={(e) => setChannel(e.target.value as DataRequestChannel)}>
              <option value="BOTH">Slack + 이메일</option>
              <option value="SLACK">Slack만</option>
              <option value="EMAIL">이메일만</option>
            </select>
          </label>
          <label className="inv-field">
            마감일 *
            <input type="date" className="input-text" value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
          </label>
          <label className="inv-field">
            정기 독촉 주기
            <select className="input-select" value={reminderHours} onChange={(e) => setReminderHours(Number(e.target.value))}>
              <option value={0}>자동 독촉 끔</option>
              <option value={24}>매일 (24시간)</option>
              <option value={48}>2일마다 (48시간)</option>
              <option value={72}>3일마다 (72시간)</option>
              <option value={168}>매주 (168시간)</option>
            </select>
          </label>
          <label className="inv-field">
            요청 설명 (선택)
            <input className="input-text" value={description} onChange={(e) => setDescription(e.target.value)} placeholder="제출 형식·참고 안내" />
          </label>
          <label className="inv-field">
            <span>등록 즉시 최초 알림 발송</span>
            <input type="checkbox" checked={sendNow} onChange={(e) => setSendNow(e.target.checked)} />
          </label>
        </div>

        <div className="btn-row">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy || !title.trim() || !recipientName.trim() || !dueDate}
            onClick={() =>
              act(async () => {
                await api.createDataRequest({
                  title: title.trim(),
                  category,
                  targetRef: targetRef.trim(),
                  description: description.trim(),
                  recipientName: recipientName.trim(),
                  recipientTeam: recipientTeam.trim(),
                  recipientEmail: recipientEmail.trim(),
                  recipientSlack: recipientSlack.trim(),
                  channel,
                  dueDate,
                  reminderIntervalHours: reminderHours,
                  sendInitialNotification: sendNow,
                });
                setTitle('');
                setTargetRef('');
                setDescription('');
                return sendNow ? '자료 요청을 등록하고 최초 알림을 발송했습니다.' : '자료 요청을 등록했습니다.';
              })
            }
          >
            <Plus size={15} /> 자료 요청 발행
          </button>
        </div>

        {error && <div className="alert alert-error text-xs">{error}</div>}
        {notice && <div className="alert alert-info text-xs">{notice}</div>}

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>상태</th>
                <th>요청 내용</th>
                <th>수신자 / 채널</th>
                <th>마감일</th>
                <th>정기 독촉</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {requests.map((r) => {
                const st = STATUS_BADGE[r.status];
                const due = dueBadge(r.dueDate, r.status);
                const isDone = r.status === 'APPROVED' || r.status === 'CANCELLED';
                return (
                  <tr key={r.id} style={{ opacity: r.status === 'CANCELLED' ? 0.55 : 1 }}>
                    <td>
                      <span className={`badge ${st.cls}`}>{st.text}</span>
                    </td>
                    <td>
                      <strong>{r.title}</strong>
                      <div className="text-xs text-muted">
                        {CAT_LABEL[r.category]}
                        {r.targetRef ? ` · ${r.targetRef}` : ''}
                      </div>
                      {r.description && <div className="text-xs text-muted">{r.description}</div>}
                    </td>
                    <td className="text-xs">
                      <strong>{r.recipientName}</strong>
                      {r.recipientTeam ? ` (${r.recipientTeam})` : ''}
                      <div className="text-muted">
                        채널: {r.channel}
                        {r.recipientEmail ? ` · ${r.recipientEmail}` : ''}
                      </div>
                    </td>
                    <td className="text-xs tabular">
                      {r.dueDate}
                      {due && (
                        <div>
                          <span className={`badge ${due.cls}`}>{due.text}</span>
                        </div>
                      )}
                    </td>
                    <td className="text-xs text-muted">
                      {INTERVAL_LABEL[r.reminderIntervalHours] ?? `${r.reminderIntervalHours}시간`}
                      <div>
                        발송 {r.reminderCount}회{r.lastRemindedAt ? ` · ${r.lastRemindedAt.slice(0, 10)}` : ''}
                      </div>
                    </td>
                    <td style={{ whiteSpace: 'nowrap' }}>
                      {!isDone && (
                        <button
                          type="button"
                          className="btn btn-xs btn-outline"
                          style={{ marginRight: 4 }}
                          disabled={busy}
                          onClick={() =>
                            act(async () => {
                              const res = await api.remindDataRequest(r.id);
                              const parts = [];
                              if (res.delivery.slack) parts.push(`Slack=${res.delivery.slack.status}`);
                              if (res.delivery.email) parts.push(`Email=${res.delivery.email.status}`);
                              return `'${r.title}' 독촉 발송 완료 (${parts.join(', ')})`;
                            })
                          }
                        >
                          <Send size={12} /> 독촉
                        </button>
                      )}
                      {r.status !== 'SUBMITTED' && !isDone && (
                        <button
                          type="button"
                          className="btn btn-xs btn-outline"
                          style={{ marginRight: 4 }}
                          disabled={busy}
                          onClick={() => act(() => api.updateDataRequest(r.id, { status: 'SUBMITTED' }).then(() => '제출 완료로 변경했습니다.'))}
                        >
                          제출
                        </button>
                      )}
                      {r.status === 'SUBMITTED' && (
                        <button
                          type="button"
                          className="btn btn-xs btn-primary"
                          style={{ marginRight: 4 }}
                          disabled={busy}
                          onClick={() => act(() => api.updateDataRequest(r.id, { status: 'APPROVED' }).then(() => '승인 완료 처리했습니다.'))}
                        >
                          <Check size={12} /> 승인
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn btn-xs btn-danger"
                        disabled={busy}
                        onClick={() => act(() => api.deleteDataRequest(r.id).then(() => '요청을 삭제했습니다.'))}
                      >
                        <Trash2 size={12} />
                      </button>
                    </td>
                  </tr>
                );
              })}
              {requests.length === 0 && (
                <tr>
                  <td colSpan={6} className="text-muted">
                    등록된 자료 요청이 없습니다.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
