import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditPulseStore } from '../src/db.js';
import { isEncryptedString } from '../src/engine/crypto.js';
import {
  formatDueTag,
  loadEmailSettings,
  processDueDataRequestReminders,
  saveEmailSettings,
  sendDataRequestReminder,
  validateDataRequestInput,
} from '../src/engine/reminders.js';

test('SMTP password is encrypted at rest and cleared on reset', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-mail-'));
  try {
    const store = new AuditPulseStore(dir);
    saveEmailSettings(store, {
      enabled: true,
      host: 'smtp.example.com',
      port: 587,
      username: 'bot@example.com',
      password: 'super-secret-smtp-password',
      fromAddress: 'security@example.com',
    });

    const raw = JSON.parse(store.getMeta('email_settings', '{}')) as { password: string };
    assert.ok(isEncryptedString(raw.password));
    assert.equal(raw.password.includes('super-secret-smtp-password'), false);
    assert.equal(loadEmailSettings(store).password, 'super-secret-smtp-password');

    // 빈 비밀번호로 저장 시 기존 값 유지
    saveEmailSettings(store, { host: 'smtp2.example.com', password: '' });
    assert.equal(loadEmailSettings(store).password, 'super-secret-smtp-password');

    // reset 시 삭제
    store.resetAllOperationalData();
    assert.equal(store.getMeta('email_settings', ''), '');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('data requests validate, send initial/periodic reminders via Slack & Email, and stop after submission', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-req-'));
  try {
    const store = new AuditPulseStore(dir);

    assert.equal(validateDataRequestInput({ title: '', recipientName: '김', dueDate: '2026-12-25' }).ok, false);
    assert.equal(
      validateDataRequestInput({ title: 'x', recipientName: '김', dueDate: '2026-12-25', recipientSlack: 'http://127.0.0.1/hook' }).ok,
      false,
    );

    assert.equal(formatDueTag('2026-12-20', new Date('2026-12-18T00:00:00Z')), 'D-2');
    assert.equal(formatDueTag('2026-12-18', new Date('2026-12-18T00:00:00Z')), 'D-DAY');
    assert.equal(formatDueTag('2026-12-16', new Date('2026-12-18T00:00:00Z')), '기한초과 +2일');

    const req = store.createDataRequest(
      {
        title: '보안 교육 이수 결과서',
        category: 'EVIDENCE',
        targetRef: '2.2.4',
        description: '4분기 결과 PDF 제출',
        recipientName: '이피플',
        recipientTeam: '피플운영팀',
        recipientEmail: 'lee@example.com',
        recipientSlack: 'https://hooks.slack.com/services/T00/B00/XXX',
        channel: 'BOTH',
        dueDate: '2026-12-20',
        reminderIntervalHours: 24,
      },
      'admin',
    );

    const slackCalls: string[] = [];
    const mailCalls: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (url) => {
      slackCalls.push(String(url));
      return new Response('ok', { status: 200 });
    };
    const mockTransport = {
      sendMail: async (mail: Record<string, unknown>) => {
        mailCalls.push(mail);
        return { messageId: '1' };
      },
    };

    const t0 = new Date('2026-12-18T00:00:00Z');
    const first = await sendDataRequestReminder(store, req, 'INITIAL', { fetchImpl: mockFetch, mailTransport: mockTransport, now: t0 });
    assert.equal(first.slack?.status, 'SENT');
    assert.equal(first.email?.status, 'SENT');
    assert.equal(store.getDataRequest(req.id)?.reminderCount, 1);

    // 12시간 후 → 아직 주기(24h) 미도래 → 발송 안 됨
    const t1 = new Date('2026-12-18T12:00:00Z');
    const due1 = await processDueDataRequestReminders(store, { fetchImpl: mockFetch, mailTransport: mockTransport, now: t1 });
    assert.equal(due1.length, 0);

    // 25시간 후 → 주기 도래 → 자동 리마인더 발송
    const t2 = new Date('2026-12-19T01:00:00Z');
    const due2 = await processDueDataRequestReminders(store, { fetchImpl: mockFetch, mailTransport: mockTransport, now: t2 });
    assert.equal(due2.length, 1);
    assert.equal(store.getDataRequest(req.id)?.reminderCount, 2);
    assert.equal(slackCalls.length, 2);
    assert.equal(mailCalls.length, 2);

    // 제출 완료 처리 후 → 48시간 뒤에도 독촉 중단
    store.updateDataRequest(req.id, { status: 'SUBMITTED' });
    const t3 = new Date('2026-12-21T01:00:00Z');
    const due3 = await processDueDataRequestReminders(store, { fetchImpl: mockFetch, mailTransport: mockTransport, now: t3 });
    assert.equal(due3.length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
