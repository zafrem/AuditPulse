import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditPulseStore } from '../src/db.js';
import {
  DEFAULT_TAG_DEFINITIONS,
  computeEffectiveAssetMetadata,
  detectParentCycle,
  matchesTagFilter,
  resolveAliasKey,
  validateScopeDecisionInput,
  validateTagDefinitionInput,
  validateTagValue,
} from '../src/engine/assetTags.js';

function makeTempStore(): { store: AuditPulseStore; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-tags-'));
  return { store: new AuditPulseStore(dir), dir };
}

test('default tag definitions are seeded, protected from deletion, and restored on reset', () => {
  const { store, dir } = makeTempStore();
  try {
    const defs = store.listTagDefinitions();
    assert.equal(defs.length, DEFAULT_TAG_DEFINITIONS.length);
    assert.ok(defs.some((d) => d.key === 'env' && d.category === 'CORE'));
    assert.ok(defs.some((d) => d.key === 'data' && d.category === 'SECURITY'));

    // 기본 태그는 삭제 불가
    assert.equal(store.deleteTagDefinition('env'), false);

    // 커스텀 필드 추가 후 삭제
    const parsed = validateTagDefinitionInput({
      key: 'cost_center',
      label: '비용 센터',
      valueType: 'STRING',
      pattern: '^CC-[0-9]{4}$',
      inheritable: true,
      externalKeyAliases: ['CostCenter', 'finops/cc'],
    });
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    store.upsertTagDefinition(parsed.value);
    assert.ok(store.getTagDefinition('cost_center'));
    assert.equal(resolveAliasKey('CostCenter', store.listTagDefinitions()), 'cost_center');
    assert.equal(resolveAliasKey('finops/cc', store.listTagDefinitions()), 'cost_center');

    // reset 시 커스텀 필드는 제거되고 기본 태그는 복원됨
    store.resetAllOperationalData();
    assert.equal(store.getTagDefinition('cost_center'), null);
    assert.equal(store.listTagDefinitions().length, DEFAULT_TAG_DEFINITIONS.length);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('custom field validation enforces reserved prefixes, enum values, regex, appliesTo, and dates', () => {
  assert.equal(validateTagDefinitionInput({ key: 'scope:isms-p', label: '예약어' }).ok, false);
  assert.equal(validateTagDefinitionInput({ key: 'InvalidKey', label: '대문자' }).ok, true); // 소문자 정규화
  assert.equal(validateTagDefinitionInput({ key: '1bad', label: '숫자시작' }).ok, false);
  assert.equal(validateTagDefinitionInput({ key: 'grade', label: '등급', valueType: 'ENUM' }).ok, false);
  assert.equal(validateTagDefinitionInput({ key: 'bad_re', label: '정규식오류', valueType: 'STRING', pattern: '[unclosed' }).ok, false);

  const { store, dir } = makeTempStore();
  try {
    const cc = validateTagDefinitionInput({
      key: 'cost_center',
      label: '비용 센터',
      valueType: 'STRING',
      pattern: '^CC-[0-9]{4}$',
    });
    assert.equal(cc.ok, true);
    const ccDef = store.upsertTagDefinition(cc.ok ? cc.value : (() => { throw new Error(); })());
    assert.equal(validateTagValue(ccDef, 'CC-1024', 'DATABASE').ok, true);
    assert.equal(validateTagValue(ccDef, 'WRONG', 'DATABASE').ok, false);

    const dbOnly = validateTagDefinitionInput({
      key: 'db_engine',
      label: 'DB 엔진',
      valueType: 'ENUM',
      allowedValues: ['postgresql', 'mysql'],
      appliesTo: ['DATABASE'],
    });
    assert.equal(dbOnly.ok, true);
    const dbDef = store.upsertTagDefinition(dbOnly.ok ? dbOnly.value : (() => { throw new Error(); })());
    assert.equal(validateTagValue(dbDef, 'postgresql', 'DATABASE').ok, true);
    assert.equal(validateTagValue(dbDef, 'postgresql', 'LINUX_HOST').ok, false);

    const dateField = validateTagDefinitionInput({
      key: 'maintenance_expires_at',
      label: '유지보수 만료일',
      valueType: 'DATE',
    });
    const dateDef = store.upsertTagDefinition(dateField.ok ? dateField.value : (() => { throw new Error(); })());
    assert.equal(validateTagValue(dateDef, '2027-06-30', 'NETWORK_DEVICE').ok, true);
    assert.equal(validateTagValue(dateDef, '2027-02-30', 'NETWORK_DEVICE').ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('tag inheritance, MANAGED_ONLY drift detection, scope inheritance, and filter matching work together', () => {
  const { store, dir } = makeTempStore();
  try {
    const acct = store.saveInventorySystem({
      name: 'prod-payment-aws',
      type: 'AWS_ACCOUNT',
      environment: 'PROD',
      owner: '결제플랫폼팀',
      hasPersonalData: true,
      note: '',
      canonicalKey: 'arn:aws:organizations::111122223333:account',
      managementStatus: 'MANAGED',
    })!;
    const db = store.saveInventorySystem({
      name: 'payment-rds',
      type: 'DATABASE',
      environment: 'PROD',
      owner: '결제플랫폼팀',
      hasPersonalData: true,
      note: '',
      parentId: acct.id,
      managementStatus: 'MANAGED',
    })!;
    const devBox = store.saveInventorySystem({
      name: 'internal-sandbox',
      type: 'LINUX_HOST',
      environment: 'DEV',
      owner: '인프라팀',
      hasPersonalData: false,
      note: '',
      managementStatus: 'MANAGED',
    })!;

    // 순환 참조 감지
    const systems = store.listInventory();
    assert.equal(detectParentCycle(acct.id, acct.id, systems), true);
    assert.equal(detectParentCycle(acct.id, db.id, systems), true);
    assert.equal(detectParentCycle(db.id, devBox.id, systems), false);

    // 상위 계정에 env/owner/service 설정 → 하위 DB가 상속
    store.replaceManagedAssetTags(
      acct.id,
      [
        { key: 'env', value: 'prod' },
        { key: 'owner', value: 'team:payments' },
        { key: 'service', value: 'svc:checkout' },
      ],
      'admin',
    );
    // 하위 DB: MANAGED_ONLY(data)에 managed=['pii','card'], observed=['public'] → Drift 발생, managed 우선
    store.upsertAssetTag(db.id, 'data', ['pii', 'card'], 'managed', 'admin');
    store.upsertAssetTag(db.id, 'data', ['public'], 'observed', 'aws-agent');
    // 미등록 외부 태그 보존
    store.upsertAssetTag(db.id, 'eks:cluster-name', 'prod-eks-1', 'observed', 'aws-agent');

    // 스코프: 상위 계정에 isms-p=IN_SCOPE → 하위 DB 상속
    store.upsertAssetScopeDecision({
      assetId: acct.id,
      frameworkId: 'isms-p',
      scope: 'IN_SCOPE',
      rationale: '핵심 결제 계정',
      approvedBy: 'admin',
      reviewBy: '2027-12-31',
    });
    // devBox는 isms-p=OUT_OF_SCOPE (재검토 기한 만료), internal-policy=IN_SCOPE
    assert.equal(validateScopeDecisionInput({ scope: 'OUT_OF_SCOPE', rationale: '' }).ok, false);
    store.upsertAssetScopeDecision({
      assetId: devBox.id,
      frameworkId: 'isms-p',
      scope: 'OUT_OF_SCOPE',
      rationale: '실데이터 미보관·망분리',
      approvedBy: 'admin',
      reviewBy: '2025-01-01',
    });
    store.upsertAssetScopeDecision({
      assetId: devBox.id,
      frameworkId: 'internal-policy',
      scope: 'IN_SCOPE',
      rationale: '내부 관리 대상',
      approvedBy: 'admin',
      reviewBy: null,
    });

    const defs = store.listTagDefinitions();
    const allTags = store.listAssetTags();
    const allScopes = store.listAssetScopeDecisions();
    const now = new Date('2026-12-18T00:00:00Z');

    const dbEff = computeEffectiveAssetMetadata(db.id, systems, defs, allTags, allScopes, now);
    assert.equal(dbEff.missingRequiredKeys.length, 0);
    const envTag = dbEff.tags.find((t) => t.key === 'env');
    assert.equal(envTag?.value, 'prod');
    assert.equal(envTag?.inheritedFrom, acct.id);
    const dataTag = dbEff.tags.find((t) => t.key === 'data');
    assert.deepEqual(dataTag?.value, ['pii', 'card']);
    assert.equal(dataTag?.drift, true);
    assert.deepEqual(dbEff.driftKeys, ['data']);
    assert.deepEqual(dbEff.unregisteredObservedKeys, ['eks:cluster-name']);
    assert.equal(matchesTagFilter(dbEff, 'env=prod'), true);
    assert.equal(matchesTagFilter(dbEff, 'data=pii'), true);
    assert.equal(matchesTagFilter(dbEff, 'scope:isms-p=in'), true);
    assert.equal(matchesTagFilter(dbEff, 'scope:isms-p=out'), false);

    const devEff = computeEffectiveAssetMetadata(devBox.id, systems, defs, allTags, allScopes, now);
    assert.deepEqual(devEff.missingRequiredKeys.sort(), ['env', 'owner', 'service']);
    assert.deepEqual(devEff.reviewDueFrameworks, ['isms-p']);
    assert.equal(matchesTagFilter(devEff, 'scope:isms-p=out'), true);
    assert.equal(matchesTagFilter(devEff, 'scope:internal-policy=in'), true);

    // 상위 삭제 시 하위 parent_id 정리 및 태그 삭제
    assert.equal(store.deleteInventorySystem(acct.id), true);
    assert.equal(store.listInventory().find((s) => s.id === db.id)?.parentId, null);
    assert.equal(store.listAssetTags(acct.id).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
