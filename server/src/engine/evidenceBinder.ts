import crypto from 'node:crypto';
import fs from 'node:fs';
import zlib from 'node:zlib';
import type { EvaluationRule, EvaluationRun, EvidenceRecord, PostureSnapshot } from '../types.js';
import { decryptBuffer, isEncryptedPayload, resolveEvidenceKey } from './crypto.js';
import { evaluateFrameworkFromRun, generateFrameworkMarkdownReport, type LoadedFrameworkPack } from './frameworks.js';
import type { Provenance } from './provenance.js';

// ---------------------------------------------------------------------------
// 1. 순수 Node 표준 ZIP 생성기 (외부 의존성 없음 · UTF-8 파일명 지원)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let j = 0; j < 8; j += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  name: string;
  data: Buffer;
}

/**
 * 표준 PKZIP(DEFLATE, UTF-8 flag 0x0800) 바이너리를 생성한다.
 * macOS/Windows/Linux 기본 압축 해제기 및 unzip CLI와 100% 호환된다.
 */
export function buildZipBuffer(entries: ZipEntryInput[]): Buffer {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const cleanName = entry.name.replace(/^\/+/, '').replace(/\\/g, '/');
    const nameBuf = Buffer.from(cleanName, 'utf-8');
    const raw = entry.data;
    const compressed = zlib.deflateRawSync(raw);
    const useDeflate = compressed.length < raw.length;
    const body = useDeflate ? compressed : raw;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(raw);

    // Local File Header (30 bytes + name)
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed 2.0
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(0, 10); // mod time
    lfh.writeUInt16LE(0x5821, 12); // mod date
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(body.length, 18);
    lfh.writeUInt32LE(raw.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localChunks.push(lfh, nameBuf, body);

    // Central Directory Header (46 bytes + name)
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4); // version made by
    cdh.writeUInt16LE(20, 6); // version needed
    cdh.writeUInt16LE(0x0800, 8); // UTF-8 flag
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0x5821, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(body.length, 20);
    cdh.writeUInt32LE(raw.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);

    centralChunks.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + body.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

// ---------------------------------------------------------------------------
// 2. 범용 멀티 프레임워크 증적 바인더(ZIP) 생성기
//    (ISMS-P · ISO 27001 · SOC 2 · PCI-DSS · CSAP · EFSR · 사내 사규 모두 동일 지원)
// ---------------------------------------------------------------------------

function safePathSegment(raw: string, maxLen = 48): string {
  return raw
    .replace(/[\\/:*?"<>|\r\n]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, maxLen) || 'item';
}

export interface BinderManifestEntry {
  zipPath: string;
  controlCode: string;
  controlName: string;
  factKey: string;
  evidenceId: string;
  fileName: string;
  approvedDate: string;
  periodLabel: string;
  reviewStatus: string;
  owner: string;
  sha256: string;
  verified: boolean;
}

/**
 * 임의의 프레임워크 팩 기준으로 연계된 모든 시계열 증적 파일을
 * 복호화·SHA-256 무결성 검증 후 통제코드별 폴더 구조의 ZIP 바인더로 패키징한다.
 */
export function buildFrameworkEvidenceBinderZip(input: {
  pack: LoadedFrameworkPack;
  run: EvaluationRun;
  posture: PostureSnapshot;
  rules: EvaluationRule[];
  evidenceHistory: EvidenceRecord[];
  dataDir: string;
  provenance?: Provenance;
}): { zipBuffer: Buffer; fileCount: number; manifest: BinderManifestEntry[] } {
  const view = evaluateFrameworkFromRun(input.pack, input.run, input.posture);
  const ruleMap = new Map(input.rules.map((r) => [r.ruleId, r]));

  // factKey별 유효 증적 목록(시계열 저장소 + posture.evidences 통합, REJECTED 제외)
  const byFact = new Map<string, EvidenceRecord[]>();
  const seenIds = new Set<string>();
  const allEvidences: EvidenceRecord[] = [
    ...input.evidenceHistory,
    ...Object.values(input.posture.evidences ?? {}),
  ];
  for (const ev of allEvidences) {
    if (ev.reviewStatus === 'REJECTED') continue;
    if (seenIds.has(ev.id)) continue;
    seenIds.add(ev.id);
    const list = byFact.get(ev.factKey) ?? [];
    list.push(ev);
    byFact.set(ev.factKey, list);
  }
  for (const list of byFact.values()) {
    list.sort((a, b) => b.approvedDate.localeCompare(a.approvedDate) || b.uploadedAt.localeCompare(a.uploadedAt));
  }

  const entries: ZipEntryInput[] = [];
  const usedPaths = new Set<string>();
  const manifest: BinderManifestEntry[] = [];
  const encKey = resolveEvidenceKey(input.dataDir);

  for (const ctrl of view.controls) {
    // 이 통제에 연계된 모든 factKey 추출 (연계 규칙의 평가 조건 + 증적 요건 + pack.conditions)
    const factKeys = new Set<string>();
    for (const rid of ctrl.linkedRuleIds) {
      const rule = ruleMap.get(rid);
      if (!rule) continue;
      if (rule.evidenceRequirement?.factKey) factKeys.add(rule.evidenceRequirement.factKey);
      for (const cl of [...(rule.evaluation.all ?? []), ...(rule.evaluation.any ?? [])]) {
        factKeys.add(cl.fact);
      }
    }
    const rawCond = input.pack.conditions?.[ctrl.code];
    if (rawCond) {
      for (const c of Array.isArray(rawCond) ? rawCond : [rawCond]) factKeys.add(c.fact);
    }

    const folder = `${safePathSegment(ctrl.code, 24)}_${safePathSegment(ctrl.name, 36)}`;
    for (const fk of factKeys) {
      const evList = byFact.get(fk) ?? [];
      for (const ev of evList) {
        if (!ev.storedPath || !fs.existsSync(ev.storedPath)) continue;
        let plaintext: Buffer;
        try {
          const rawOnDisk = fs.readFileSync(ev.storedPath);
          plaintext = ev.encrypted || isEncryptedPayload(rawOnDisk) ? decryptBuffer(rawOnDisk, encKey) : rawOnDisk;
        } catch {
          continue;
        }
        const actualHash = crypto.createHash('sha256').update(plaintext).digest('hex');
        const verified = actualHash === ev.sha256;
        if (!verified) continue; // 변조된 파일은 바인더에 포함하지 않음

        const periodTag = ev.periodLabel ? `${safePathSegment(ev.periodLabel, 16)}_` : '';
        let zipPath = `evidences/${folder}/${ev.approvedDate}_${periodTag}${safePathSegment(ev.fileName, 80)}`;
        let dupIdx = 2;
        while (usedPaths.has(zipPath)) {
          zipPath = `evidences/${folder}/${ev.approvedDate}_${periodTag}${dupIdx}_${safePathSegment(ev.fileName, 76)}`;
          dupIdx += 1;
        }
        usedPaths.add(zipPath);
        entries.push({ name: zipPath, data: plaintext });
        manifest.push({
          zipPath,
          controlCode: ctrl.code,
          controlName: ctrl.name,
          factKey: fk,
          evidenceId: ev.id,
          fileName: ev.fileName,
          approvedDate: ev.approvedDate,
          periodLabel: ev.periodLabel ?? ev.approvedDate.slice(0, 7),
          reviewStatus: ev.reviewStatus ?? 'APPROVED',
          owner: ev.owner,
          sha256: ev.sha256,
          verified,
        });
      }
    }
  }

  // 00_INDEX_REPORT.md: 프레임워크 준수 현황 리포트 + 포함 증적 색인
  const reportLines: string[] = [generateFrameworkMarkdownReport(view, input.provenance), '', '## 4. 바인더 포함 증적 색인', ''];
  if (manifest.length === 0) {
    reportLines.push('- 현재 이 프레임워크에 첨부·암호화 저장된 실물 증적 파일이 없습니다(메타데이터 전용 항목은 제외됨).');
  } else {
    reportLines.push('| 통제코드 | 기간 | 승인일 | 파일명 | 검토상태 | 담당자 | ZIP 경로 | SHA-256 |');
    reportLines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
    for (const m of manifest) {
      reportLines.push(
        `| ${m.controlCode} | ${m.periodLabel} | ${m.approvedDate} | ${m.fileName} | ${m.reviewStatus} | ${m.owner} | \`${m.zipPath}\` | \`${m.sha256.slice(0, 12)}\` |`,
      );
    }
  }

  const indexBuf = Buffer.from(reportLines.join('\n') + '\n', 'utf-8');
  const manifestBuf = Buffer.from(
    JSON.stringify(
      {
        framework: view.framework,
        generatedAt: new Date().toISOString(),
        sourceEvaluationId: input.run.id,
        provenance: input.provenance,
        totalEvidenceFiles: manifest.length,
        files: manifest,
      },
      null,
      2,
    ) + '\n',
    'utf-8',
  );

  const zipBuffer = buildZipBuffer([
    { name: '00_INDEX_REPORT.md', data: indexBuf },
    { name: '00_MANIFEST.json', data: manifestBuf },
    ...entries,
  ]);

  return { zipBuffer, fileCount: manifest.length, manifest };
}
