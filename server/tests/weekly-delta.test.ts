import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AuditPulseStore, type DailyMetricSnapshot } from '../src/db.js';
import { ContinuousMonitor } from '../src/scheduler.js';
import { seedDemoData } from '../src/engine/demoData.js';

function makeSnap(date: string, overrides: Partial<DailyMetricSnapshot> = {}): DailyMetricSnapshot {
  return {
    snapshotDate: date,
    capturedAt: `${date}T09:00:00.000Z`,
    complianceRate: 70,
    passCount: 60,
    failCount: 10,
    warnCount: 3,
    unknownCount: 5,
    naCount: 2,
    totalRules: 80,
    assetCount: 4,
    unidentifiedAssetCount: 0,
    openActionCount: 10,
    evaluationId: `eval-${date}`,
    frameworkRates: { 'isms-p': 70, 'pci-dss': 20 },
    ...overrides,
  };
}

test('daily_metric_snapshots computes empty, partial-window, and exact 7-day deltas accurately', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-weekly-'));
  try {
    const store = new AuditPulseStore(dir);

    // 1. 데이터 없음
    const empty = store.getPeriodDelta(7);
    assert.equal(empty.hasBaseline, false);
    assert.equal(empty.complianceRateDelta, null);

    // 2. 1일치만 있음 → hasBaseline=false
    store.upsertDailyMetricSnapshot(makeSnap('2026-12-18', { complianceRate: 75.5, passCount: 65, failCount: 8, assetCount: 6 }));
    const oneDay = store.getPeriodDelta(7);
    assert.equal(oneDay.hasBaseline, false);
    assert.equal(oneDay.currentDate, '2026-12-18');

    // 3. 3일 전 데이터 추가 → 부분 기간 폴백 (isFullWindow=false, actualDaysDiff=3)
    store.upsertDailyMetricSnapshot(makeSnap('2026-12-15', { complianceRate: 72.0, passCount: 62, failCount: 10, assetCount: 5 }));
    const partial = store.getPeriodDelta(7);
    assert.equal(partial.hasBaseline, true);
    assert.equal(partial.isFullWindow, false);
    assert.equal(partial.actualDaysDiff, 3);
    assert.equal(partial.baselineDate, '2026-12-15');
    assert.equal(partial.complianceRateDelta, 3.5);
    assert.equal(partial.passDelta, 3);
    assert.equal(partial.failDelta, -2);
    assert.equal(partial.assetDelta, 1);

    // 4. 7일 전 및 10일 전 데이터 추가 → 7일 전(2026-12-11) 기준선 선택 (isFullWindow=true)
    store.upsertDailyMetricSnapshot(makeSnap('2026-12-08', { complianceRate: 60.0 }));
    store.upsertDailyMetricSnapshot(makeSnap('2026-12-11', { complianceRate: 70.1, passCount: 60, failCount: 12, warnCount: 4, openActionCount: 15, assetCount: 4 }));
    const full = store.getPeriodDelta(7);
    assert.equal(full.hasBaseline, true);
    assert.equal(full.isFullWindow, true);
    assert.equal(full.actualDaysDiff, 7);
    assert.equal(full.baselineDate, '2026-12-11');
    assert.equal(full.complianceRateDelta, 5.4);
    assert.equal(full.passDelta, 5);
    assert.equal(full.failDelta, -4);
    assert.equal(full.warnDelta, -1);
    assert.equal(full.openActionDelta, -5);
    assert.equal(full.assetDelta, 2);

    // 5. 날짜 오름차순 반환 확인
    const list = store.listDailyMetricSnapshots(10);
    assert.deepEqual(
      list.map((s) => s.snapshotDate),
      ['2026-12-08', '2026-12-11', '2026-12-15', '2026-12-18'],
    );

    // 6. resetAllOperationalData 시 삭제
    store.resetAllOperationalData();
    assert.equal(store.listDailyMetricSnapshots(10).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('seedDemoData populates 8 days of snapshots and inventory updates refresh today counts', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-weekly-demo-'));
  const fwDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-weekly-fw-'));
  try {
    const store = new AuditPulseStore(dir);
    const monitor = new ContinuousMonitor(store, 300);
    await seedDemoData(store, monitor, 'TEST_ADMIN', { frameworksDir: fwDir });

    const snaps = store.listDailyMetricSnapshots(30);
    assert.equal(snaps.length, 8);
    const delta = store.getPeriodDelta(7);
    assert.equal(delta.hasBaseline, true);
    assert.equal(delta.isFullWindow, true);
    assert.equal(delta.actualDaysDiff, 7);
    assert.ok(Object.keys(delta.frameworkDeltas).length >= 6, '각 인증별 7일 증감이 계산되어야 함');

    // 자산 추가 시 오늘 스냅샷의 assetCount 자동 갱신
    const beforeAssets = snaps[snaps.length - 1]!.assetCount;
    store.saveInventorySystem({
      name: 'extra-test-db',
      type: 'DATABASE',
      environment: 'DEV',
      owner: 'qa',
      hasPersonalData: false,
      note: '',
    });
    const afterSnaps = store.listDailyMetricSnapshots(30);
    assert.equal(afterSnaps[afterSnaps.length - 1]!.assetCount, beforeAssets + 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fwDir, { recursive: true, force: true });
  }
});
