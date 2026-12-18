import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { AuditPulseStore } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { authenticate, parseApiTokens } from '../src/auth.js';
import { createApiRouter } from '../src/routes.js';
import { createExternalAssetsRouter } from '../src/externalAssets.js';
import { prepareCollectorConfigSave } from '../src/engine/collectorConfig.js';

async function startTestServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-ext-api-'));
  const store = new AuditPulseStore(dir);
  const monitor = new ContinuousMonitor(store, 300);
  const authConfig = parseApiTokens('admin:SYSTEM_ADMIN:admin-token-1234567890');
  const app = express();
  app.use(express.json());
  app.use('/api/v1/external/assets', createExternalAssetsRouter(store));
  app.use('/api/v1', authenticate(authConfig), createApiRouter(store, monitor));
  const server = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (server.address() as AddressInfo).port;
  return {
    dir,
    store,
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('external asset API authenticates via encrypted WEBHOOK_INGEST secret and supports upsert, bulk, soft/hard delete', async () => {
  const ctx = await startTestServer();
  try {
    const secret = 'ext-terraform-secret-1234567890';

    // 1. 미설정/무토큰 시 401 fail-closed
    const noAuth = await fetch(`${ctx.baseUrl}/api/v1/external/assets`);
    assert.equal(noAuth.status, 401);
    const badAuth = await fetch(`${ctx.baseUrl}/api/v1/external/assets`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    assert.equal(badAuth.status, 401);

    // 2. WEBHOOK_INGEST 수집기 설정 등록 (암호화)
    const prep = prepareCollectorConfigSave(
      {
        name: 'terraform-sync',
        provider: 'WEBHOOK_INGEST',
        config: { sourceLabel: 'terraform', allowedIpCidr: '127.0.0.0/8,::1' },
        secrets: { sharedSecret: secret },
      },
      ctx.dir,
    );
    assert.equal(prep.ok, true);
    if (!prep.ok) return;
    ctx.store.saveCollectorConfig(prep.value);

    // 3. 외부 토큰은 다른 관리자 API에 접근 불가 (최소 권한)
    const adminCheck = await fetch(`${ctx.baseUrl}/api/v1/collector-configs`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    assert.equal(adminCheck.status, 401);

    // 4. 상위 자산 생성 (Bearer)
    const parentRes = await fetch(`${ctx.baseUrl}/api/v1/external/assets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'prod-aws',
        type: 'AWS_ACCOUNT',
        canonicalKey: 'arn:aws:organizations::111122223333:account',
        tags: { env: 'prod', owner: 'team:core', service: 'svc:billing' },
      }),
    });
    assert.equal(parentRes.status, 201);
    const parentBody = (await parentRes.json()) as { action: string; asset: { id: string } };
    assert.equal(parentBody.action, 'created');

    // 5. 하위 자산 생성 (X-API-Key, parentKey 상속, observedTags 별칭 정규화)
    const arn = 'arn:aws:rds:ap-northeast-2:111122223333:db:billing/main';
    const childRes = await fetch(`${ctx.baseUrl}/api/v1/external/assets`, {
      method: 'POST',
      headers: { 'X-API-Key': secret, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'billing-rds',
        type: 'DATABASE',
        canonicalKey: arn,
        parentKey: 'prod-aws',
        hasPersonalData: true,
        observedTags: { 'eks:cluster-name': 'prod-1', Environment: 'prod' },
      }),
    });
    assert.equal(childRes.status, 201);
    const childBody = (await childRes.json()) as {
      action: string;
      asset: { id: string; parentId: string };
      effective: { unregisteredObservedKeys: string[]; missingRequiredKeys: string[] };
    };
    assert.equal(childBody.asset.parentId, parentBody.asset.id);
    assert.deepEqual(childBody.effective.missingRequiredKeys, []);
    assert.deepEqual(childBody.effective.unregisteredObservedKeys, ['eks:cluster-name']);

    // 6. 동일 canonicalKey로 재전송 시 200 updated (멱등 Upsert)
    const upsertRes = await fetch(`${ctx.baseUrl}/api/v1/external/assets`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ canonicalKey: arn, note: 'updated by terraform' }),
    });
    assert.equal(upsertRes.status, 200);
    const upsertBody = (await upsertRes.json()) as { action: string; asset: { note: string; name: string } };
    assert.equal(upsertBody.action, 'updated');
    assert.equal(upsertBody.asset.name, 'billing-rds');
    assert.equal(upsertBody.asset.note, 'updated by terraform');

    // 7. 배치 upsert + delete (부분 성공)
    const bulkRes = await fetch(`${ctx.baseUrl}/api/v1/external/assets/bulk`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        upsert: [
          { name: 'temp-cache', type: 'DATABASE', environment: 'DEV' },
          { name: 'bad-item', type: 'INVALID_TYPE' },
        ],
        delete: [{ name: 'temp-cache', mode: 'soft' }, { name: 'nonexistent' }],
      }),
    });
    assert.equal(bulkRes.status, 200);
    const bulkBody = (await bulkRes.json()) as { created: number; decommissioned: number; errors: unknown[] };
    assert.equal(bulkBody.created, 1);
    assert.equal(bulkBody.decommissioned, 1);
    assert.equal(bulkBody.errors.length, 2);
    assert.equal(ctx.store.listInventory().find((s) => s.name === 'temp-cache')?.managementStatus, 'DECOMMISSIONED');

    // 8. 쿼리 파라미터 canonicalKey로 하드 삭제 (ARN의 '/' 지원)
    const delRes = await fetch(`${ctx.baseUrl}/api/v1/external/assets?canonicalKey=${encodeURIComponent(arn)}`, {
      method: 'DELETE',
      headers: { 'X-API-Key': secret },
    });
    assert.equal(delRes.status, 200);
    const delBody = (await delRes.json()) as { action: string; name: string };
    assert.equal(delBody.action, 'deleted');
    assert.equal(ctx.store.listInventory().some((s) => s.name === 'billing-rds'), false);

    // 9. 감사 로그에 ext:terraform-sync 행위자로 기록되었는지 확인
    const logs = ctx.store.getAuditLogs(20);
    assert.ok(logs.some((l) => l.actor === 'ext:terraform-sync' && l.action === 'EXT_ASSET_CREATED'));
    assert.ok(logs.some((l) => l.actor === 'ext:terraform-sync' && l.action === 'EXT_ASSET_DELETED'));

    // 10. 허용 IP 대역 불일치 시 403 거부
    const cfg = ctx.store.listCollectorConfigs()[0]!;
    ctx.store.saveCollectorConfig({ ...cfg, config: { ...cfg.config, allowedIpCidr: '10.0.0.0/8' } }, cfg.id);
    const ipBlocked = await fetch(`${ctx.baseUrl}/api/v1/external/assets`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    assert.equal(ipBlocked.status, 403);
  } finally {
    await ctx.close();
  }
});
