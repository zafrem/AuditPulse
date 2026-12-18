import crypto from 'node:crypto';
import type { AuditPulseStore } from '../db.js';
import { decryptString, encryptString, resolveEvidenceKey } from './crypto.js';
import {
  buildNotificationPayload,
  loadNotificationSettings,
  validateWebhookUrl,
  type NotificationDispatcher,
} from './notifications.js';

export const DATA_REQUEST_CATEGORIES = ['EVIDENCE', 'FACT', 'ARCHITECTURE', 'ACTION', 'GENERAL'] as const;
export type DataRequestCategory = (typeof DATA_REQUEST_CATEGORIES)[number];

export const DATA_REQUEST_CHANNELS = ['SLACK', 'EMAIL', 'BOTH'] as const;
export type DataRequestChannel = (typeof DATA_REQUEST_CHANNELS)[number];

export const DATA_REQUEST_STATUSES = ['PENDING', 'IN_PROGRESS', 'SUBMITTED', 'APPROVED', 'CANCELLED'] as const;
export type DataRequestStatus = (typeof DATA_REQUEST_STATUSES)[number];

export interface DataRequestRecord {
  id: string;
  title: string;
  category: DataRequestCategory;
  targetRef: string;
  description: string;
  recipientName: string;
  recipientTeam: string;
  recipientEmail: string;
  recipientSlack: string;
  channel: DataRequestChannel;
  dueDate: string; // YYYY-MM-DD
  reminderIntervalHours: number; // 0 = 비활성
  status: DataRequestStatus;
  lastRemindedAt: string | null;
  reminderCount: number;
  responseNote: string;
  requestedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface EmailSettings {
  enabled: boolean;
  host: string;
  port: number;
  secure: boolean;
  username: string;
  password: string; // DB에는 APENC1 암호화 저장
  fromAddress: string;
  fromName: string;
}

export interface PublicEmailSettings extends Omit<EmailSettings, 'password'> {
  passwordConfigured: boolean;
  passwordMasked: string;
}

const EMAIL_META_KEY = 'email_settings';

export const DEFAULT_EMAIL_SETTINGS: EmailSettings = {
  enabled: false,
  host: '',
  port: 587,
  secure: false,
  username: '',
  password: '',
  fromAddress: '',
  fromName: 'AuditPulse',
};

function maskPassword(p: string): string {
  if (!p) return '';
  if (p.length <= 4) return '****';
  return `****${p.slice(-2)}`;
}

export function loadEmailSettings(store: AuditPulseStore): EmailSettings {
  const raw = store.getMeta(EMAIL_META_KEY, '');
  if (!raw) return { ...DEFAULT_EMAIL_SETTINGS };
  try {
    const parsed = JSON.parse(raw) as Partial<EmailSettings>;
    let password = parsed.password ?? '';
    if (password) {
      try {
        password = decryptString(password, resolveEvidenceKey(store.dataDir));
      } catch {
        password = '';
      }
    }
    return {
      ...DEFAULT_EMAIL_SETTINGS,
      ...parsed,
      port: Number.isFinite(Number(parsed.port)) ? Number(parsed.port) : 587,
      secure: parsed.secure === true,
      enabled: parsed.enabled === true,
      password,
    };
  } catch {
    return { ...DEFAULT_EMAIL_SETTINGS };
  }
}

export function toPublicEmailSettings(settings: EmailSettings, includeMask: boolean): PublicEmailSettings {
  const { password, ...rest } = settings;
  return {
    ...rest,
    passwordConfigured: Boolean(password),
    passwordMasked: includeMask ? maskPassword(password) : '',
  };
}

export function saveEmailSettings(
  store: AuditPulseStore,
  patch: Partial<EmailSettings> & { clearPassword?: boolean },
): EmailSettings {
  const current = loadEmailSettings(store);
  const next: EmailSettings = {
    enabled: typeof patch.enabled === 'boolean' ? patch.enabled : current.enabled,
    host: typeof patch.host === 'string' ? patch.host.trim().slice(0, 200) : current.host,
    port: patch.port !== undefined && Number.isFinite(Number(patch.port)) ? Math.min(65535, Math.max(1, Math.round(Number(patch.port)))) : current.port,
    secure: typeof patch.secure === 'boolean' ? patch.secure : current.secure,
    username: typeof patch.username === 'string' ? patch.username.trim().slice(0, 200) : current.username,
    password:
      patch.clearPassword === true
        ? ''
        : typeof patch.password === 'string' && patch.password.trim() !== ''
          ? patch.password
          : current.password,
    fromAddress: typeof patch.fromAddress === 'string' ? patch.fromAddress.trim().slice(0, 200) : current.fromAddress,
    fromName: typeof patch.fromName === 'string' ? patch.fromName.trim().slice(0, 100) || 'AuditPulse' : current.fromName,
  };

  const toStore: EmailSettings = {
    ...next,
    password: next.password ? encryptString(next.password, resolveEvidenceKey(store.dataDir)) : '',
  };
  store.setMeta(EMAIL_META_KEY, JSON.stringify(toStore));
  return next;
}

export interface SendEmailResult {
  status: 'SENT' | 'DRY_RUN' | 'FAILED';
  message: string;
}

/**
 * 이메일 발송 (nodemailer 지연 로드 — 미설치 또는 SMTP 미설정 시 DRY_RUN 기록).
 */
export async function sendEmailMessage(
  store: AuditPulseStore,
  params: { to: string; subject: string; text: string },
  opts: { transport?: { sendMail(mail: Record<string, unknown>): Promise<unknown> } } = {},
): Promise<SendEmailResult> {
  const to = params.to.trim();
  if (!to || !to.includes('@')) {
    return { status: 'FAILED', message: '유효한 수신자 이메일 주소가 없습니다.' };
  }
  const settings = loadEmailSettings(store);
  if (!opts.transport && (!settings.enabled || !settings.host || !settings.fromAddress)) {
    return { status: 'DRY_RUN', message: 'SMTP 이메일 설정 미완료 또는 비활성 (DRY_RUN 기록)' };
  }
  try {
    let transporter = opts.transport;
    if (!transporter) {
      let nm: { createTransport?: (cfg: Record<string, unknown>) => { sendMail(mail: Record<string, unknown>): Promise<unknown> }; default?: { createTransport?: (cfg: Record<string, unknown>) => { sendMail(mail: Record<string, unknown>): Promise<unknown> } } };
      try {
        const pkg = 'nodemailer';
        nm = (await import(pkg)) as typeof nm;
      } catch {
        return {
          status: 'DRY_RUN',
          message: "nodemailer 패키지가 설치되어 있지 않습니다. 실제 메일 발송을 위해 'npm --workspace=server install nodemailer @types/nodemailer'를 실행하세요. (DRY_RUN 기록)",
        };
      }
      const createTransport = nm.createTransport ?? nm.default?.createTransport;
      if (!createTransport) return { status: 'FAILED', message: 'nodemailer.createTransport를 찾을 수 없습니다.' };
      transporter = createTransport({
        host: settings.host,
        port: settings.port,
        secure: settings.secure,
        auth: settings.username ? { user: settings.username, pass: settings.password } : undefined,
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 10000,
      });
    }
    await transporter.sendMail({
      from: settings.fromName ? `"${settings.fromName}" <${settings.fromAddress}>` : settings.fromAddress,
      to,
      subject: params.subject,
      text: params.text,
    });
    return { status: 'SENT', message: `이메일 발송 완료 (${to})` };
  } catch (err) {
    return { status: 'FAILED', message: `이메일 발송 실패: ${(err as Error).message}` };
  }
}

export function formatDueTag(dueDate: string, now = new Date()): string {
  const todayMs = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`);
  const dueMs = Date.parse(`${dueDate}T00:00:00Z`);
  if (Number.isNaN(dueMs)) return '';
  const diff = Math.round((dueMs - todayMs) / 86_400_000);
  if (diff > 0) return `D-${diff}`;
  if (diff === 0) return 'D-DAY';
  return `기한초과 +${Math.abs(diff)}일`;
}

export function validateDataRequestInput(raw: unknown):
  | {
      ok: true;
      value: {
        title: string;
        category: DataRequestCategory;
        targetRef: string;
        description: string;
        recipientName: string;
        recipientTeam: string;
        recipientEmail: string;
        recipientSlack: string;
        channel: DataRequestChannel;
        dueDate: string;
        reminderIntervalHours: number;
      };
    }
  | { ok: false; message: string } {
  const b = (raw ?? {}) as Record<string, unknown>;
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (!title || title.length > 120) return { ok: false, message: '요청 제목은 1~120자여야 합니다.' };
  const category = (b.category ?? 'EVIDENCE') as DataRequestCategory;
  if (!DATA_REQUEST_CATEGORIES.includes(category)) {
    return { ok: false, message: `유형은 ${DATA_REQUEST_CATEGORIES.join(', ')} 중 하나여야 합니다.` };
  }
  const recipientName = typeof b.recipientName === 'string' ? b.recipientName.trim() : '';
  if (!recipientName || recipientName.length > 80) return { ok: false, message: '수신자 이름/담당자는 1~80자여야 합니다.' };
  const recipientTeam = typeof b.recipientTeam === 'string' ? b.recipientTeam.trim().slice(0, 80) : '';
  const recipientEmail = typeof b.recipientEmail === 'string' ? b.recipientEmail.trim().slice(0, 200) : '';
  const recipientSlack = typeof b.recipientSlack === 'string' ? b.recipientSlack.trim().slice(0, 500) : '';
  const channel = (b.channel ?? 'BOTH') as DataRequestChannel;
  if (!DATA_REQUEST_CHANNELS.includes(channel)) {
    return { ok: false, message: `발송 채널은 ${DATA_REQUEST_CHANNELS.join(', ')} 중 하나여야 합니다.` };
  }
  if ((channel === 'EMAIL' || channel === 'BOTH') && recipientEmail && !recipientEmail.includes('@')) {
    return { ok: false, message: '유효한 수신자 이메일 주소를 입력하세요.' };
  }
  if (recipientSlack.startsWith('http://') || recipientSlack.startsWith('https://')) {
    try {
      validateWebhookUrl(recipientSlack);
    } catch (err) {
      return { ok: false, message: `Slack Webhook URL 오류: ${(err as Error).message}` };
    }
  }
  const dueDate = typeof b.dueDate === 'string' ? b.dueDate.trim() : '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dueDate)) return { ok: false, message: '마감일(dueDate)은 YYYY-MM-DD 형식이어야 합니다.' };
  const rawHours = Number(b.reminderIntervalHours ?? 72);
  const reminderIntervalHours = Number.isFinite(rawHours) ? Math.min(720, Math.max(0, Math.round(rawHours))) : 72;
  const targetRef = typeof b.targetRef === 'string' ? b.targetRef.trim().slice(0, 120) : '';
  const description = typeof b.description === 'string' ? b.description.trim().slice(0, 1000) : '';

  return {
    ok: true,
    value: {
      title,
      category,
      targetRef,
      description,
      recipientName,
      recipientTeam,
      recipientEmail,
      recipientSlack,
      channel,
      dueDate,
      reminderIntervalHours,
    },
  };
}

export interface ReminderDeliveryResult {
  requestId: string;
  slack?: { status: 'SENT' | 'DRY_RUN' | 'FAILED'; message: string };
  email?: { status: 'SENT' | 'DRY_RUN' | 'FAILED'; message: string };
}

export async function sendDataRequestReminder(
  store: AuditPulseStore,
  req: DataRequestRecord,
  kind: 'INITIAL' | 'REMINDER',
  opts: {
    notifier?: NotificationDispatcher;
    fetchImpl?: typeof fetch;
    mailTransport?: { sendMail(mail: Record<string, unknown>): Promise<unknown> };
    now?: Date;
  } = {},
): Promise<ReminderDeliveryResult> {
  const now = opts.now ?? new Date();
  const dueTag = formatDueTag(req.dueDate, now);
  const prefix = kind === 'INITIAL' ? '[자료 요청]' : `[정기 리마인드 · ${dueTag || req.dueDate}]`;
  const subject = `${prefix} ${req.title}`;
  const mention = req.recipientSlack && !req.recipientSlack.startsWith('http') ? `${req.recipientSlack} ` : '';
  const summary = `${mention}${req.recipientName}${req.recipientTeam ? ` (${req.recipientTeam})` : ''}님, 컴플라이언스 자료 제출을 요청드립니다.`;
  const details = [
    `유형: ${req.category}${req.targetRef ? ` (${req.targetRef})` : ''}`,
    `마감일: ${req.dueDate}${dueTag ? ` (${dueTag})` : ''}`,
    `요청자: ${req.requestedBy || '보안팀'}`,
    req.description ? `내용: ${req.description}` : '',
    `요청 ID: ${req.id}`,
  ].filter(Boolean);

  const result: ReminderDeliveryResult = { requestId: req.id };
  const nowIso = now.toISOString();

  // 1. Slack / Webhook 발송
  if (req.channel === 'SLACK' || req.channel === 'BOTH') {
    const isDirectWebhook = req.recipientSlack.startsWith('http://') || req.recipientSlack.startsWith('https://');
    if (isDirectWebhook) {
      const payload = buildNotificationPayload({
        channelType: 'SLACK',
        eventType: 'SCHEDULED_REPORT',
        title: subject,
        summary,
        details,
        timestamp: nowIso,
      });
      const doFetch = opts.fetchImpl ?? fetch;
      try {
        const res = await doFetch(req.recipientSlack, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(8000),
        });
        result.slack = { status: res.ok ? 'SENT' : 'FAILED', message: res.ok ? 'Slack 발송 완료' : `HTTP ${res.status}` };
      } catch (err) {
        result.slack = { status: 'FAILED', message: (err as Error).message };
      }
    } else if (opts.notifier) {
      const rec = await opts.notifier.dispatch({
        eventType: 'SCHEDULED_REPORT',
        title: subject,
        summary,
        details,
        force: true,
        fetchImpl: opts.fetchImpl,
      });
      result.slack = {
        status: rec?.status ?? 'DRY_RUN',
        message: rec?.errorMessage ?? (rec?.status === 'SENT' ? 'Slack 발송 완료' : 'DRY_RUN 기록'),
      };
    } else {
      const settings = loadNotificationSettings(store);
      result.slack = {
        status: 'DRY_RUN',
        message: settings.webhookUrl ? 'Dispatcher 미연결 (DRY_RUN)' : 'Slack Webhook URL 미설정 (DRY_RUN)',
      };
    }
    if (isDirectWebhook || !opts.notifier) {
      store.saveNotificationDelivery({
        id: `ntf-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
        eventType: 'SCHEDULED_REPORT',
        channelType: 'SLACK',
        title: subject,
        summary: `${req.recipientName} / ${req.id}`,
        status: result.slack.status,
        httpStatus: null,
        errorMessage: result.slack.status === 'SENT' ? null : result.slack.message,
        sentAt: nowIso,
      });
    }
  }

  // 2. 이메일 발송
  if (req.channel === 'EMAIL' || req.channel === 'BOTH') {
    if (!req.recipientEmail) {
      result.email = { status: 'DRY_RUN', message: '수신자 이메일 미입력 (건너뜀)' };
    } else {
      const text = [summary, '', ...details.map((d) => `- ${d}`), '', 'AuditPulse에서 제출 또는 담당자에게 회신해 주세요.'].join('\n');
      result.email = await sendEmailMessage(store, { to: req.recipientEmail, subject, text }, { transport: opts.mailTransport });
      store.saveNotificationDelivery({
        id: `ntf-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`,
        eventType: 'SCHEDULED_REPORT',
        channelType: 'WEBHOOK',
        title: `[EMAIL] ${subject}`,
        summary: `${req.recipientEmail} / ${req.id}`,
        status: result.email.status,
        httpStatus: null,
        errorMessage: result.email.status === 'SENT' ? null : result.email.message,
        sentAt: nowIso,
      });
    }
  }

  store.markDataRequestReminded(req.id, nowIso);
  store.addAuditLog(
    kind === 'INITIAL' ? req.requestedBy || 'SYSTEM' : 'SCHEDULER',
    kind === 'INITIAL' ? 'DATA_REQUEST_NOTIFIED' : 'DATA_REQUEST_REMINDED',
    req.id,
    `to=${req.recipientName}, slack=${result.slack?.status ?? '-'}, email=${result.email?.status ?? '-'}`,
  );
  return result;
}

/** 주기가 도래한 미완료 자료 요청에 대해 정기 리마인더를 일괄 발송한다. */
export async function processDueDataRequestReminders(
  store: AuditPulseStore,
  opts: {
    notifier?: NotificationDispatcher;
    fetchImpl?: typeof fetch;
    mailTransport?: { sendMail(mail: Record<string, unknown>): Promise<unknown> };
    now?: Date;
  } = {},
): Promise<ReminderDeliveryResult[]> {
  const now = opts.now ?? new Date();
  const nowMs = now.getTime();
  const active = store
    .listDataRequests()
    .filter((r) => (r.status === 'PENDING' || r.status === 'IN_PROGRESS') && r.reminderIntervalHours > 0);

  const results: ReminderDeliveryResult[] = [];
  for (const req of active) {
    const intervalMs = req.reminderIntervalHours * 3600_000;
    const refIso = req.lastRemindedAt ?? req.createdAt;
    const refMs = Date.parse(refIso);
    if (Number.isNaN(refMs) || nowMs - refMs >= intervalMs) {
      results.push(await sendDataRequestReminder(store, req, 'REMINDER', { ...opts, now }));
    }
  }
  return results;
}
