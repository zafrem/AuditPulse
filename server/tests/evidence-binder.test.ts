import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { buildZipBuffer } from '../src/engine/evidenceBinder.js';

/** 표준 ZIP 버퍼에서 파일 목록과 압축 해제된 내용을 읽어 무결성을 검증한다. */
function readZipEntries(zip: Buffer): Map<string, Buffer> {
  let eocdOffset = -1;
  for (let i = zip.length - 22; i >= Math.max(0, zip.length - 65557); i -= 1) {
    if (zip.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP EOCD 시그니처가 존재해야 함');
  const cdOffset = zip.readUInt32LE(eocdOffset + 16);
  const count = zip.readUInt16LE(eocdOffset + 10);
  const out = new Map<string, Buffer>();
  let ptr = cdOffset;
  for (let i = 0; i < count; i += 1) {
    assert.equal(zip.readUInt32LE(ptr), 0x02014b50);
    const method = zip.readUInt16LE(ptr + 10);
    const compSize = zip.readUInt32LE(ptr + 20);
    const nameLen = zip.readUInt16LE(ptr + 28);
    const extraLen = zip.readUInt16LE(ptr + 30);
    const commentLen = zip.readUInt16LE(ptr + 32);
    const lfhOffset = zip.readUInt32LE(ptr + 42);
    const name = zip.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf-8');
    ptr += 46 + nameLen + extraLen + commentLen;

    const localNameLen = zip.readUInt16LE(lfhOffset + 26);
    const localExtraLen = zip.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + localNameLen + localExtraLen;
    const raw = zip.subarray(dataStart, dataStart + compSize);
    out.set(name, method === 8 ? zlib.inflateRawSync(raw) : raw);
  }
  return out;
}

test('순수 Node ZIP 빌더가 UTF-8 파일명 및 DEFLATE 압축을 정확히 생성·복원한다', () => {
  const payload = Buffer.from('AuditPulse 멀티 프레임워크 증적 바인더 테스트 '.repeat(20), 'utf-8');
  const zip = buildZipBuffer([
    { name: '00_INDEX_REPORT.md', data: Buffer.from('# Index', 'utf-8') },
    { name: 'evidences/1.1.1_관리체계/2026-01_내부관리계획.txt', data: payload },
  ]);
  const extracted = readZipEntries(zip);
  assert.equal(extracted.size, 2);
  assert.equal(extracted.get('00_INDEX_REPORT.md')?.toString('utf-8'), '# Index');
  assert.deepEqual(extracted.get('evidences/1.1.1_관리체계/2026-01_내부관리계획.txt'), payload);
});

test('시계열 다중 증적 누적 보관, 2단계 검토(승인/반려 폴백), 개별 다운로드 및 ISMS-P/ISO 27001 범용 증적 바인더 ZIP 생성', async () => {
  const { createApp } = await import('../src/index.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ap-binder-'));
  try {
    const { app, monitor } = createApp(tmp);
    const server = app.listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/v1`;

      const janBuf = Buffer.from('2026년 1월 내부관리계획 승인본 PDF 데이터', 'utf-8');
      const febBuf = Buffer.from('2026년 2월 내부관리계획 개정본 PDF 데이터', 'utf-8');

      // 1월 증적 업로드
      const f1 = new FormData();
      f1.append('factKey', 'admin.internal_management_plan_established');
      f1.append('approvedDate', '2026-01-15');
      f1.append('periodLabel', '2026-01');
      f1.append('renewalCycleDays', '365');
      f1.append('owner', '보안기획팀');
      f1.append('file', new Blob([janBuf], { type: 'application/pdf' }), 'plan-2026-01.pdf');
      const r1 = await fetch(`${base}/posture/evidence`, { method: 'POST', body: f1 });
      assert.equal(r1.status, 200);
      const j1 = (await r1.json()) as { evidence: { id: string }; historyCount: number };
      assert.equal(j1.historyCount, 1);

      // 2월 증적 추가 업로드 -> 덮어쓰지 않고 2건 누적되어야 함
      const f2 = new FormData();
      f2.append('factKey', 'admin.internal_management_plan_established');
      f2.append('approvedDate', '2026-02-20');
      f2.append('periodLabel', '2026-02');
      f2.append('renewalCycleDays', '365');
      f2.append('owner', '보안기획팀');
      f2.append('file', new Blob([febBuf], { type: 'application/pdf' }), 'plan-2026-02.pdf');
      const r2 = await fetch(`${base}/posture/evidence`, { method: 'POST', body: f2 });
      assert.equal(r2.status, 200);
      const j2 = (await r2.json()) as { evidence: { id: string }; historyCount: number };
      assert.equal(j2.historyCount, 2);

      // 시계열 목록 조회 및 과거 1월 증적 개별 다운로드 확인
      const listRes = await fetch(`${base}/evidences?factKey=admin.internal_management_plan_established`);
      assert.equal(listRes.status, 200);
      const listJson = (await listRes.json()) as { items: Array<{ id: string; periodLabel: string }> };
      assert.equal(listJson.items.length, 2);
      assert.equal(listJson.items[0].periodLabel, '2026-02');
      assert.equal(listJson.items[1].periodLabel, '2026-01');

      const dlJan = await fetch(`${base}/evidences/${j1.evidence.id}/download`);
      assert.equal(dlJan.status, 200);
      assert.deepEqual(Buffer.from(await dlJan.arrayBuffer()), janBuf);

      // ISMS-P 및 ISO 27001 바인더 ZIP 모두 2건의 누적 증적과 색인·매니페스트를 포함해야 함
      for (const fwId of ['isms-p', 'iso27001']) {
        const zipRes = await fetch(`${base}/frameworks/${fwId}/binder.zip`);
        assert.equal(zipRes.status, 200);
        const zipBuf = Buffer.from(await zipRes.arrayBuffer());
        const entries = readZipEntries(zipBuf);
        assert.ok(entries.has('00_INDEX_REPORT.md'), `${fwId}: 00_INDEX_REPORT.md 누락`);
        assert.ok(entries.has('00_MANIFEST.json'), `${fwId}: 00_MANIFEST.json 누락`);
        const manifest = JSON.parse(entries.get('00_MANIFEST.json')!.toString('utf-8')) as {
          totalEvidenceFiles: number;
          files: Array<{ zipPath: string; fileName: string; verified: boolean }>;
        };
        assert.ok(manifest.totalEvidenceFiles >= 2, `${fwId}: 누적 증적 2건 이상 포함되어야 함`);
        for (const mf of manifest.files) {
          assert.equal(mf.verified, true);
          assert.ok(entries.has(mf.zipPath), `${fwId}: ${mf.zipPath} ZIP 내 누락`);
        }
      }

      // 2월 증적을 반려(REJECTED)하면 posture.evidences가 1월 증적으로 자동 폴백되어야 함
      const rejRes = await fetch(`${base}/evidences/${j2.evidence.id}/review`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reviewStatus: 'REJECTED', reviewNote: '결재란 누락' }),
      });
      assert.equal(rejRes.status, 200);

      const postureRes = await fetch(`${base}/posture`);
      const posture = (await postureRes.json()) as { evidences: Record<string, { id: string; fileName: string }> };
      assert.equal(posture.evidences['admin.internal_management_plan_established'].id, j1.evidence.id);
    } finally {
      server.close();
      monitor.stop?.();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
