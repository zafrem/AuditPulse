import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Bell, CheckCircle2, Clock, ListChecks, RefreshCw, Save, Send, AlertTriangle } from 'lucide-react';
import { api } from '../api';
import { DataRequestsPanel } from './DataRequestsPanel';
import type {
  ActionItemRecord,
  ActionItemsResponse,
  ActionItemStatus,
  NotificationDeliveryRecord,
  NotificationSettings,
} from '../types';

interface ActionsAlertsPanelProps {
  onUpdated?: () => Promise<void>;
}

const ACTION_STATUS_META: Record<ActionItemStatus, { label: string; cls: string }> = {
  OPEN: { label: '미착수', cls: 'badge-fail' },
  IN_PROGRESS: { label: '진행 중', cls: 'badge-warn' },
  RESOLVED: { label: '해소됨', cls: 'badge-pass' },
};

const EVENT_LABELS: Array<{ key: keyof NotificationSettings['events']; label: string }> = [
  { key: 'EVIDENCE_EXPIRING', label: '증적 만료 임박 (WARN, D-30 이내)' },
  { key: 'LAW_AMENDMENT', label: '법령 개정 감지 및 규칙 초안 생성' },
  { key: 'AGENT_OFFLINE', label: '분산 에이전트 오프라인 감지 (3주기 미응답)' },
  { key: 'EVALUATION_REGRESSION', label: '평가 준수율 하락(회귀) 감지' },
  { key: 'SCHEDULED_REPORT', label: '정기 리포트 요약 자동 발송' },
];

export const ActionsAlertsPanel: React.FC<ActionsAlertsPanelProps> = ({ onUpdated }) => {
  const [actionsData, setActionsData] = useState<ActionItemsResponse | null>(null);
  const [filter, setFilter] = useState<'ACTIVE' | 'ALL' | ActionItemStatus>('ACTIVE');
  const [settings, setSettings] = useState<NotificationSettings | null>(null);
  const [deliveries, setDeliveries] = useState<NotificationDeliveryRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [actRes, setRes, histRes] = await Promise.all([
      api.getActions(),
      api.getNotificationSettings(),
      api.getNotificationHistory(),
    ]);
    setActionsData(actRes);
    setSettings(setRes);
    setDeliveries(histRes.deliveries);
  }, []);

  useEffect(() => {
    load().catch((e) => setError((e as Error).message));
  }, [load]);

  const todayIso = new Date().toISOString().slice(0, 10);

  const filteredItems = useMemo(() => {
    const list = actionsData?.items ?? [];
    if (filter === 'ALL') return list;
    if (filter === 'ACTIVE') return list.filter((i) => i.status !== 'RESOLVED');
    return list.filter((i) => i.status === filter);
  }, [actionsData, filter]);

  const handleSync = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.syncActions();
      setActionsData(next);
      setNotice('최신 평가 결과와 개선 과제 목록을 동기화했습니다.');
      await onUpdated?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handlePatchItem = async (
    item: ActionItemRecord,
    patch: { status?: ActionItemStatus; assignee?: string; dueDate?: string; note?: string },
  ) => {
    setError(null);
    try {
      const res = await api.updateAction(item.id, patch);
      setActionsData({ summary: res.summary, items: res.items });
      await onUpdated?.();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const handleSaveSettings = async () => {
    if (!settings) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const saved = await api.saveNotificationSettings(settings);
      setSettings(saved);
      setNotice('외부 알림 및 정기 리포트 발송 설정이 저장되었습니다.');
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleSendTest = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { delivery } = await api.sendTestNotification();
      const hist = await api.getNotificationHistory();
      setDeliveries(hist.deliveries);
      setNotice(
        delivery
          ? `테스트 알림 처리 완료 (${delivery.status}${delivery.errorMessage ? `: ${delivery.errorMessage}` : ''})`
          : '알림이 발송되지 않았습니다.',
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleSendReportNow = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const { delivery } = await api.sendReportNotification();
      const [setRes, hist] = await Promise.all([api.getNotificationSettings(), api.getNotificationHistory()]);
      setSettings(setRes);
      setDeliveries(hist.deliveries);
      setNotice(
        delivery
          ? `정기 리포트 요약 발송 완료 (${delivery.status}${delivery.errorMessage ? `: ${delivery.errorMessage}` : ''})`
          : '발송할 평가 결과가 없습니다.',
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const summary = actionsData?.summary ?? { total: 0, open: 0, inProgress: 0, resolved: 0, overdue: 0 };

  return (
    <div className="stack-lg">
      {/* 상단 히어로 바 */}
      <div className="hero-card section-header" style={{ marginBottom: 0 }}>
        <div>
          <h3 className="card-title" style={{ color: '#ffffff' }}>
            <ListChecks size={18} style={{ color: '#e5e5e5' }} /> 개선 과제(Action Item) 트래킹 &amp; 외부 알림 자동화
          </h3>
          <p className="text-sm text-muted" style={{ margin: '4px 0 0' }}>
            미충족·만료임박·판정불가 항목을 자동으로 개선 과제로 생성하고, 충족 시 자동 해소합니다. Slack/Webhook으로
            증적 만료·법령 개정·정기 리포트를 자동 발송합니다.
          </p>
        </div>
        <div className="btn-row">
          <button className="btn btn-ghost-dark" onClick={handleSync} disabled={busy}>
            <RefreshCw size={15} /> 최신 평가에서 동기화
          </button>
          <button className="btn btn-primary" onClick={handleSendReportNow} disabled={busy}>
            <Send size={15} /> 정기 리포트 지금 발송
          </button>
        </div>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}
      {error && <div className="alert alert-error">{error}</div>}

      {/* 자료 요청 및 정기 독촉 (이메일 / Slack) */}
      <DataRequestsPanel />

      {/* 개선 과제 KPI */}
      <div className="kpi-grid">
        <div className="card kpi-card kpi-fail">
          <div className="kpi-top">
            <span className="kpi-title">미착수 (OPEN)</span>
            <span className="kpi-icon-badge kpi-icon-fail">
              <AlertTriangle size={18} />
            </span>
          </div>
          <div className="kpi-value text-fail tabular">{summary.open}건</div>
          <div className="kpi-sub">기한 초과 {summary.overdue}건</div>
        </div>
        <div className="card kpi-card kpi-warn">
          <div className="kpi-top">
            <span className="kpi-title">조치 진행 중 (IN_PROGRESS)</span>
            <span className="kpi-icon-badge kpi-icon-warn">
              <Clock size={18} />
            </span>
          </div>
          <div className="kpi-value text-warn tabular">{summary.inProgress}건</div>
          <div className="kpi-sub">담당자 배정 및 보완 진행</div>
        </div>
        <div className="card kpi-card kpi-pass">
          <div className="kpi-top">
            <span className="kpi-title">조치 완료 (RESOLVED)</span>
            <span className="kpi-icon-badge kpi-icon-pass">
              <CheckCircle2 size={18} />
            </span>
          </div>
          <div className="kpi-value text-pass tabular">{summary.resolved}건</div>
          <div className="kpi-sub">전체 과제 {summary.total}건 중 해소</div>
        </div>
      </div>

      {/* 개선 과제 목록 테이블 */}
      <div className="card">
        <div className="section-header">
          <div>
            <h3 className="card-title">개선 과제 목록 ({filteredItems.length}건)</h3>
            <p className="text-sm text-muted" style={{ margin: 0 }}>
              상태·담당자·목표 기한을 바로 수정하면 감사 로그에 자동 기록됩니다.
            </p>
          </div>
          <div className="filter-pills">
            {[
              ['ACTIVE', '미해결'],
              ['ALL', '전체'],
              ['OPEN', '미착수'],
              ['IN_PROGRESS', '진행 중'],
              ['RESOLVED', '해소됨'],
            ].map(([val, lbl]) => (
              <button
                key={val}
                className={`pill ${filter === val ? 'active' : ''}`}
                onClick={() => setFilter(val as typeof filter)}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div className="table-wrap">
          <table className="data-table">
            <thead>
              <tr>
                <th>상태</th>
                <th>코드 / 심각도</th>
                <th>개선 과제 및 보완 가이드</th>
                <th>담당자</th>
                <th>목표 기한</th>
              </tr>
            </thead>
            <tbody>
              {filteredItems.map((item) => {
                const isOverdue = item.status !== 'RESOLVED' && item.dueDate < todayIso;
                return (
                  <tr key={item.id}>
                    <td>
                      <select
                        className="select-sm"
                        value={item.status}
                        onChange={(e) => void handlePatchItem(item, { status: e.target.value as ActionItemStatus })}
                      >
                        <option value="OPEN">미착수 (OPEN)</option>
                        <option value="IN_PROGRESS">진행 중 (IN_PROGRESS)</option>
                        <option value="RESOLVED">해소됨 (RESOLVED)</option>
                      </select>
                      <div style={{ marginTop: 4 }}>
                        <span className={`badge ${ACTION_STATUS_META[item.status].cls}`}>
                          평가: {item.evaluationStatus}
                        </span>
                      </div>
                    </td>
                    <td>
                      <code>{item.ismspControlCode}</code>
                      <div style={{ marginTop: 4 }}>
                        <span className={`sev-tag sev-${item.severity.toLowerCase()}`}>{item.severity}</span>
                      </div>
                    </td>
                    <td>
                      <strong>{item.title}</strong>
                      <div className="text-xs text-muted" style={{ marginTop: 3 }}>
                        {item.actionGuide}
                      </div>
                      {item.impactedFrameworks && item.impactedFrameworks.length > 0 && (
                        <div className="btn-row" style={{ marginTop: 6, gap: 4, flexWrap: 'wrap' }}>
                          {item.impactedFrameworks.length >= 2 && (
                            <span className="badge badge-warn tabular">
                              {item.impactedFrameworks.length}개 인증 동시 영향
                            </span>
                          )}
                          {item.impactedFrameworks.map((fw) => (
                            <span
                              key={fw.frameworkId}
                              className="badge badge-na"
                              title={fw.controlCodes.join(', ')}
                            >
                              {fw.shortName} ({fw.controlCodes[0]}
                              {fw.controlCodes.length > 1 ? ` +${fw.controlCodes.length - 1}` : ''})
                            </span>
                          ))}
                        </div>
                      )}
                    </td>
                    <td>
                      <input
                        className="input-text"
                        style={{ width: 130 }}
                        defaultValue={item.assignee}
                        onBlur={(e) => {
                          if (e.target.value.trim() !== item.assignee) {
                            void handlePatchItem(item, { assignee: e.target.value.trim() });
                          }
                        }}
                      />
                    </td>
                    <td>
                      <input
                        type="date"
                        className="input-text tabular"
                        value={item.dueDate}
                        onChange={(e) => void handlePatchItem(item, { dueDate: e.target.value })}
                      />
                      {isOverdue && (
                        <div className="text-xs text-fail" style={{ marginTop: 3, fontWeight: 700 }}>
                          기한 초과
                        </div>
                      )}
                    </td>
                  </tr>
                );
              })}
              {filteredItems.length === 0 && (
                <tr>
                  <td colSpan={5} className="text-muted">
                    표시할 개선 과제가 없습니다.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* 외부 알림 설정 (Slack / Webhook) */}
      {settings && (
        <div className="two-col">
          <div className="card">
            <h3 className="card-title">
              <Bell size={16} /> 외부 알림 채널 및 정기 리포트 발송 설정
            </h3>
            <p className="text-sm text-muted" style={{ marginTop: 0 }}>
              Webhook URL이 비어 있으면 로컬 <code>DRY_RUN</code> 모드로 발송 이력만 기록해 테스트할 수 있습니다.
              개인정보 원문이나 증적 파일은 절대 전송하지 않습니다.
            </p>

            <div className="stack-sm">
              <label className="check-chip" style={{ width: 'fit-content' }}>
                <input
                  type="checkbox"
                  checked={settings.enabled}
                  onChange={(e) => setSettings({ ...settings, enabled: e.target.checked })}
                />
                <span>외부 알림 자동 발송 활성화</span>
              </label>

              <div className="inv-form" style={{ margin: '6px 0' }}>
                <label className="inv-field">
                  채널 유형
                  <select
                    className="input-select"
                    value={settings.channelType}
                    onChange={(e) =>
                      setSettings({ ...settings, channelType: e.target.value as 'SLACK' | 'WEBHOOK' })
                    }
                  >
                    <option value="SLACK">Slack Incoming Webhook</option>
                    <option value="WEBHOOK">Generic JSON Webhook</option>
                  </select>
                </label>

                <label className="inv-field">
                  정기 리포트 발송 주기
                  <select
                    className="input-select"
                    value={settings.scheduledReportIntervalHours}
                    onChange={(e) =>
                      setSettings({ ...settings, scheduledReportIntervalHours: Number(e.target.value) })
                    }
                  >
                    <option value={0}>비활성 (수동 발송만)</option>
                    <option value={24}>매일 (24시간)</option>
                    <option value={168}>매주 (168시간)</option>
                    <option value={720}>매월 (30일)</option>
                  </select>
                </label>
              </div>

              <label className="inv-field">
                Webhook URL (https://hooks.slack.com/services/... 또는 사내 Webhook)
                <input
                  type="url"
                  className="input-text"
                  placeholder="https://hooks.slack.com/services/T000/B000/XXXX"
                  value={settings.webhookUrl}
                  onChange={(e) => setSettings({ ...settings, webhookUrl: e.target.value })}
                />
              </label>

              <div className="stack-sm" style={{ marginTop: 6 }}>
                <div className="text-xs text-muted" style={{ fontWeight: 700 }}>
                  알림 수신 이벤트 선택
                </div>
                <div className="checkbox-group">
                  {EVENT_LABELS.map((ev) => (
                    <label key={ev.key} className="check-chip">
                      <input
                        type="checkbox"
                        checked={settings.events[ev.key]}
                        onChange={(e) =>
                          setSettings({
                            ...settings,
                            events: { ...settings.events, [ev.key]: e.target.checked },
                          })
                        }
                      />
                      <span>{ev.label}</span>
                    </label>
                  ))}
                </div>
              </div>

              <div className="btn-row" style={{ marginTop: 8 }}>
                <button className="btn btn-primary" onClick={handleSaveSettings} disabled={busy}>
                  <Save size={15} /> 설정 저장
                </button>
                <button className="btn btn-outline" onClick={handleSendTest} disabled={busy}>
                  <Send size={15} /> 테스트 알림 발송
                </button>
              </div>
            </div>
          </div>

          {/* 최근 알림 발송 이력 */}
          <div className="card">
            <h3 className="card-title">최근 알림 발송 이력 ({deliveries.length}건)</h3>
            <div className="table-wrap">
              <table className="data-table">
                <thead>
                  <tr>
                    <th>상태</th>
                    <th>이벤트</th>
                    <th>내용</th>
                    <th>시각 (UTC)</th>
                  </tr>
                </thead>
                <tbody>
                  {deliveries.slice(0, 12).map((d) => (
                    <tr key={d.id}>
                      <td>
                        <span
                          className={`badge ${
                            d.status === 'SENT' ? 'badge-pass' : d.status === 'DRY_RUN' ? 'badge-warn' : 'badge-fail'
                          }`}
                        >
                          {d.status}
                        </span>
                      </td>
                      <td>
                        <code>{d.eventType}</code>
                      </td>
                      <td className="text-xs">
                        <strong>{d.title}</strong>
                        <div className="text-muted">{d.errorMessage || d.summary}</div>
                      </td>
                      <td className="text-xs tabular" style={{ whiteSpace: 'nowrap' }}>
                        {d.sentAt.slice(0, 19).replace('T', ' ')}
                      </td>
                    </tr>
                  ))}
                  {deliveries.length === 0 && (
                    <tr>
                      <td colSpan={4} className="text-muted">
                        아직 발송된 알림 이력이 없습니다. &ldquo;테스트 알림 발송&rdquo;으로 바로 확인해 보세요.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
