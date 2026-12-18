import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { AuditPulseStore } from '../src/db.js';
import {
  decryptCollectorConfig,
  prepareCollectorConfigSave,
  toPublicCollectorConfig,
} from '../src/engine/collectorConfig.js';
import { isEncryptedString } from '../src/engine/crypto.js';

function makeTempStore(): { store: AuditPulseStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-colcfg-'));
  return { store: new AuditPulseStore(dir), dir };
}

test('collector secrets are encrypted at rest (APENC1), masked in public view, and preserved/cleared properly', () => {
  const { store, dir } = makeTempStore();
  try {
    const plainAccess = 'AKIAIOSFODNN7EXAMPLE';
    const plainSecret = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    const customSecret = 'my-super-secret-custom-token-9999';

    // 민감 필드를 config로 보내면 거부
    const bad = prepareCollectorConfigSave(
      {
        name: 'bad-aws',
        provider: 'AWS_API',
        config: { secretAccessKey: plainSecret },
      },
      dir,
    );
    assert.equal(bad.ok, false);

    // 정상 생성
    const created = prepareCollectorConfigSave(
      {
        name: 'prod-aws',
        provider: 'AWS_API',
        scheduleCron: '0 2 * * *',
        config: { accountId: '123456789012', regions: 'ap-northeast-2' },
        secrets: {
          accessKeyId: plainAccess,
          secretAccessKey: plainSecret,
          customToken: customSecret,
        },
        note: '조직 읽기 전용',
      },
      dir,
    );
    assert.equal(created.ok, true);
    if (!created.ok) return;
    assert.deepEqual(created.changedSecretKeys.sort(), ['accessKeyId', 'customToken', 'secretAccessKey']);

    const saved = store.saveCollectorConfig(created.value)!;
    assert.ok(isEncryptedString(saved.encryptedSecrets.accessKeyId));
    assert.ok(isEncryptedString(saved.encryptedSecrets.secretAccessKey));
    assert.ok(isEncryptedString(saved.encryptedSecrets.customToken));

    // SQLite 원본 파일 직접 조회 시 평문이 없어야 함
    const rawDb = new DatabaseSync(path.join(dir, 'auditpulse.db'), { readOnly: true });
    const rawRow = rawDb.prepare('SELECT config_json, secrets_enc_json FROM collector_configs WHERE id = ?').get(saved.id) as {
      config_json: string;
      secrets_enc_json: string;
    };
    rawDb.close();
    assert.equal(rawRow.secrets_enc_json.includes(plainAccess), false);
    assert.equal(rawRow.secrets_enc_json.includes(plainSecret), false);
    assert.equal(rawRow.secrets_enc_json.includes(customSecret), false);
    assert.equal(rawRow.config_json.includes(plainSecret), false);

    // 공개(UI) 응답은 마스킹되며 평문이 노출되지 않음
    const pub = toPublicCollectorConfig(saved, dir);
    assert.equal(pub.secrets.accessKeyId.configured, true);
    assert.equal(pub.secrets.accessKeyId.masked, '****MPLE');
    assert.equal(pub.secrets.secretAccessKey.masked, '****EKEY');
    assert.equal(pub.secrets.sessionToken.configured, false);
    assert.deepEqual(pub.customSecretKeys, ['customToken']);
    assert.equal(JSON.stringify(pub).includes(plainSecret), false);

    // 서버 내부 복호화 확인
    const dec = decryptCollectorConfig(saved, dir);
    assert.equal(dec.secrets.accessKeyId, plainAccess);
    assert.equal(dec.secrets.secretAccessKey, plainSecret);
    assert.equal(dec.secrets.customToken, customSecret);

    // 수정 시 빈 secret은 기존 암호화 값 유지, clearSecrets로 삭제
    const prevEnc = saved.encryptedSecrets.secretAccessKey;
    const updatedPrep = prepareCollectorConfigSave(
      {
        name: 'prod-aws',
        secrets: { secretAccessKey: '', accessKeyId: 'AKIANEWKEY1234567890' },
        clearSecrets: ['customToken'],
      },
      dir,
      saved,
    );
    assert.equal(updatedPrep.ok, true);
    if (!updatedPrep.ok) return;
    const updated = store.saveCollectorConfig(updatedPrep.value, saved.id)!;
    assert.equal(updated.encryptedSecrets.secretAccessKey, prevEnc, '빈 값이면 기존 암호문 유지');
    assert.equal(updated.encryptedSecrets.customToken, undefined, 'clearSecrets 대상은 삭제');
    assert.equal(decryptCollectorConfig(updated, dir).secrets.accessKeyId, 'AKIANEWKEY1234567890');

    // SSRF URL 검증 (루프백 차단)
    const ssrf = prepareCollectorConfigSave(
      {
        name: 'bad-http',
        provider: 'HTTP_JSON',
        config: { endpointUrl: 'http://127.0.0.1:8080/internal' },
      },
      dir,
    );
    assert.equal(ssrf.ok, false);

    // resetAllOperationalData 시 삭제
    store.resetAllOperationalData();
    assert.equal(store.listCollectorConfigs().length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
