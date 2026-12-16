import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

/**
 * 감사 로그 내보내기: 감사 로그를 DB 밖의 JSON Lines 로도 남겨, 회사의 로그 수집기(Filebeat, Fluent Bit, Promtail 등)가
 * 가져갈 수 있게 한다. 각 줄은 이전 줄의 해시(prevHash)에 연결되어 파일이 사후에 수정·삭제되면 verifyAuditExport 로 탐지된다.
 * 해시 체인은 변조 "탐지"용이며, 파일을 통째로 교체하는 공격은 외부 로그 시스템 수집분과의 대조로 막아야 한다.
 *
 * AUDIT_LOG_EXPORT: file(기본) | stdout | off,  AUDIT_LOG_FILE: 파일 경로(기본 <data>/logs/audit.jsonl)
 */
export interface AuditExportRecord {
  seq: number;
  id: number;
  timestamp: string;
  actor: string;
  action: string;
  target: string;
  detail: string;
  prevHash: string;
  hash: string;
}

export const GENESIS_HASH = '0'.repeat(64);

type Body = Omit<AuditExportRecord, 'prevHash' | 'hash'>;

function hashOf(prevHash: string, body: Body): string {
  const canonical = JSON.stringify([body.seq, body.id, body.timestamp, body.actor, body.action, body.target, body.detail]);
  return crypto.createHash('sha256').update(`${prevHash}\n${canonical}`).digest('hex');
}

function lastLine(file: string): string | null {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    if (size === 0) return null;
    const len = Math.min(size, 16 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf-8').split('\n').filter((l) => l.trim());
    return lines.length > 0 ? lines[lines.length - 1] : null;
  } finally {
    fs.closeSync(fd);
  }
}

export class AuditExporter {
  private readonly mode: 'file' | 'stdout' | 'off';
  private readonly file: string;
  private seq = 0;
  private prevHash = GENESIS_HASH;
  private warned = false;

  constructor(dataDir: string) {
    const raw = (process.env.AUDIT_LOG_EXPORT ?? 'file').toLowerCase();
    this.mode = raw === 'stdout' || raw === 'off' ? raw : 'file';
    this.file = process.env.AUDIT_LOG_FILE?.trim() || path.join(dataDir, 'logs', 'audit.jsonl');
    if (this.mode === 'file') this.resume();
  }

  getInfo(): { mode: 'file' | 'stdout' | 'off'; file: string } {
    return { mode: this.mode, file: this.file };
  }

  /** 재시작 후에도 체인이 이어지도록 마지막 줄에서 이어 쓴다. */
  private resume(): void {
    try {
      if (!fs.existsSync(this.file)) return;
      const line = lastLine(this.file);
      if (!line) return;
      const rec = JSON.parse(line) as AuditExportRecord;
      this.seq = rec.seq;
      this.prevHash = rec.hash;
    } catch {
      this.warn('감사 로그 내보내기 파일의 마지막 줄을 읽지 못해 새 체인으로 시작합니다.');
    }
  }

  private needsNewline(): boolean {
    if (!fs.existsSync(this.file)) return false;
    const fd = fs.openSync(this.file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      if (size === 0) return false;
      const b = Buffer.alloc(1);
      fs.readSync(fd, b, 0, 1, size - 1);
      return b[0] !== 0x0a;
    } finally {
      fs.closeSync(fd);
    }
  }

  private warn(msg: string): void {
    if (this.warned) return;
    this.warned = true;
    console.error(`[AuditPulse-ISMS-P] ${msg}`);
  }

  /** 내보내기 실패가 업무 처리를 막아서는 안 되므로 예외를 던지지 않는다. */
  write(entry: { id: number; timestamp: string; actor: string; action: string; target: string; detail: string }): void {
    if (this.mode === 'off') return;
    try {
      const body: Body = { seq: this.seq + 1, ...entry };
      const record: AuditExportRecord = { ...body, prevHash: this.prevHash, hash: hashOf(this.prevHash, body) };
      const line = `${JSON.stringify(record)}\n`;
      if (this.mode === 'stdout') process.stdout.write(`${line}`);
      else {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
        // 이전 쓰기가 줄 중간에서 끊겼다면 줄바꿈을 먼저 넣어 새 기록이 깨진 줄에 붙지 않게 한다
        if (this.needsNewline()) fs.appendFileSync(this.file, '\n', 'utf-8');
        fs.appendFileSync(this.file, line, 'utf-8');
      }
      this.seq = record.seq;
      this.prevHash = record.hash;
    } catch (err) {
      this.warn(`감사 로그 내보내기 실패: ${(err as Error).message}`);
    }
  }

  /** 데이터 전체 초기화 시 감사 로그 내보내기 파일과 해시 체인 상태를 제네시스 상태로 재설정한다. */
  reset(): void {
    this.seq = 0;
    this.prevHash = GENESIS_HASH;
    this.warned = false;
    if (this.mode === 'file') {
      try {
        if (fs.existsSync(this.file)) {
          fs.unlinkSync(this.file);
        }
      } catch (err) {
        this.warn(`감사 로그 내보내기 파일 초기화 실패: ${(err as Error).message}`);
      }
    }
  }
}

export interface AuditVerifyResult {
  ok: boolean;
  lines: number;
  /** 문제가 처음 발견된 줄 번호(1부터) */
  brokenAtLine?: number;
  reason?: string;
  /** 마지막 줄이 담고 있는 DB 감사 로그 id (DB와 끝부분 대조용) */
  lastId?: number;
}

/** 내보낸 파일의 해시 체인을 검증한다. 수정(해시 불일치)·삭제·순서 변경(연결 불일치)을 탐지한다. */
export function verifyAuditExport(file: string): AuditVerifyResult {
  const lines = fs.readFileSync(file, 'utf-8').split('\n').filter((l) => l.trim());
  let prev = GENESIS_HASH;
  let seq = 0;
  let lastId: number | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    let rec: AuditExportRecord;
    try {
      rec = JSON.parse(lines[i]) as AuditExportRecord;
    } catch {
      return { ok: false, lines: lines.length, brokenAtLine: i + 1, reason: 'JSON 형식 오류' };
    }
    if (rec.prevHash !== prev) return { ok: false, lines: lines.length, brokenAtLine: i + 1, reason: '이전 줄과 연결되지 않음(삭제 또는 순서 변경)' };
    if (rec.seq !== seq + 1) return { ok: false, lines: lines.length, brokenAtLine: i + 1, reason: '순번 불연속' };
    const { prevHash: _p, hash, ...body } = rec;
    if (hashOf(prev, body) !== hash) return { ok: false, lines: lines.length, brokenAtLine: i + 1, reason: '내용이 변경됨(해시 불일치)' };
    prev = hash;
    seq = rec.seq;
    lastId = rec.id;
  }
  return { ok: true, lines: lines.length, lastId };
}
