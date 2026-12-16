import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_DATA_DIR } from './paths.js';
import { AuditExporter } from './auditExport.js';
import { createInitialPostureSnapshot } from './engine/schema.js';
import { INITIAL_RULES, INITIAL_RULESET_VERSION } from './engine/rules.js';
import { INITIAL_LAW_BASELINES } from './engine/lawSync.js';
import type {
  ActionItemRecord,
  AgentFactObservationRecord,
  AgentNodeRecord,
  AgentReportSummary,
  ArchitectureRequestRecord,
  AuditLogEntry,
  EvaluationRule,
  EvaluationRun,
  EvidenceRecord,
  LawBaseline,
  NotificationDeliveryRecord,
  PolicyDocumentRecord,
  PostureSnapshot,
  QueuedAgentCommand,
  RuleDraftProposal,
} from './types.js';
import type { LawSnapshot } from './engine/lawParser.js';
import type { LawChangeSet } from './engine/lawDiff.js';
import type { LawGapReport } from './engine/lawGapAnalysis.js';
import type { InventorySystem } from './engine/inventory.js';

export class AuditPulseStore {
  private db: DatabaseSync;
  public readonly dataDir: string;
  private readonly auditExporter: AuditExporter;
  public readonly evidenceDir: string;

  constructor(dataDir?: string) {
    this.dataDir = dataDir ?? DEFAULT_DATA_DIR;
    this.auditExporter = new AuditExporter(this.dataDir);
    this.evidenceDir = path.join(this.dataDir, 'evidences');
    fs.mkdirSync(this.evidenceDir, { recursive: true });

    const dbPath = path.join(this.dataDir, 'auditpulse.db');
    this.db = new DatabaseSync(dbPath);
    this.initSchema();
    this.seedDefaultsIfEmpty();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS posture_snapshots (
        id TEXT PRIMARY KEY,
        company_name TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rules (
        rule_id TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS law_baselines (
        law_id TEXT PRIMARY KEY,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS rule_proposals (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS evaluation_runs (
        id TEXT PRIMARY KEY,
        executed_at TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        compliance_rate REAL NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        timestamp TEXT NOT NULL,
        actor TEXT NOT NULL,
        action TEXT NOT NULL,
        target TEXT NOT NULL,
        detail TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS meta_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        agent_id TEXT PRIMARY KEY,
        host_identifier TEXT UNIQUE NOT NULL,
        last_heartbeat_at TEXT NOT NULL,
        health_state TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_reports (
        report_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        reported_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_latest_facts (
        agent_id TEXT NOT NULL,
        fact_key TEXT NOT NULL,
        collected_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (agent_id, fact_key)
      );

      CREATE TABLE IF NOT EXISTS law_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        law_id TEXT NOT NULL,
        source_mode TEXT NOT NULL,
        version_key TEXT NOT NULL,
        captured_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS law_change_sets (
        id TEXT PRIMARY KEY,
        law_id TEXT NOT NULL,
        detected_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS llm_cache (
        key TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS analysis_reports (
        id TEXT PRIMARY KEY,
        created_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS inventory_systems (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        environment TEXT NOT NULL,
        owner TEXT NOT NULL DEFAULT '',
        has_personal_data INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_commands (
        command_id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        issued_at TEXT NOT NULL,
        delivered INTEGER NOT NULL DEFAULT 0,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS action_items (
        id TEXT PRIMARY KEY,
        rule_id TEXT UNIQUE NOT NULL,
        status TEXT NOT NULL,
        severity TEXT NOT NULL,
        due_date TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS notification_deliveries (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        status TEXT NOT NULL,
        sent_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS architecture_requests (
        id TEXT PRIMARY KEY,
        domain_team TEXT NOT NULL,
        status TEXT NOT NULL,
        due_date TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS policy_documents (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        version TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS evidence_items (
        id TEXT PRIMARY KEY,
        fact_key TEXT NOT NULL,
        approved_date TEXT NOT NULL,
        uploaded_at TEXT NOT NULL,
        review_status TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
    `);
  }

  private seedDefaultsIfEmpty(): void {
    const postureCount = this.db.prepare('SELECT COUNT(*) as cnt FROM posture_snapshots').get() as { cnt: number };
    if (postureCount.cnt === 0) {
      const initial = createInitialPostureSnapshot();
      this.savePostureSnapshot(initial);
    }

    const rulesCount = this.db.prepare('SELECT COUNT(*) as cnt FROM rules').get() as { cnt: number };
    if (rulesCount.cnt === 0) {
      for (const rule of INITIAL_RULES) {
        this.upsertRule(rule);
      }
      this.setMeta('ruleset_version', INITIAL_RULESET_VERSION);
    } else {
      // 기존 DB 마이그레이션: 새로 추가된 내장 규칙 보충 및 TBD 코드 규칙을 공식 코드로 업그레이드
      const existingMap = new Map(this.getAllRules().map((r) => [r.ruleId, r]));
      const missing = INITIAL_RULES.filter((r) => !existingMap.has(r.ruleId));
      const upgraded: string[] = [];
      for (const rule of missing) {
        this.upsertRule(rule);
      }
      for (const builtin of INITIAL_RULES) {
        const cur = existingMap.get(builtin.ruleId);
        if (cur && cur.ismspControlCode === 'TBD' && builtin.ismspControlCode !== 'TBD') {
          this.upsertRule({
            ...cur,
            ismspControlCode: builtin.ismspControlCode,
            ismspControlName: builtin.ismspControlName,
            lawReferences: cur.lawReferences.length > 0 ? cur.lawReferences : builtin.lawReferences,
          });
          upgraded.push(builtin.ruleId);
        }
      }
      if (missing.length > 0 || upgraded.length > 0) {
        this.setMeta('ruleset_version', INITIAL_RULESET_VERSION);
        this.addAuditLog(
          'SYSTEM',
          'RULESET_MIGRATED',
          INITIAL_RULESET_VERSION,
          `내장 규칙 추가=${missing.length}건, TBD 코드 공식화=${upgraded.length}건`,
        );
      }
    }

    const lawCount = this.db.prepare('SELECT COUNT(*) as cnt FROM law_baselines').get() as { cnt: number };
    if (lawCount.cnt === 0) {
      for (const law of INITIAL_LAW_BASELINES) {
        this.upsertLawBaseline(law);
      }
      this.setMeta('law_baseline_version', '2026-Q4-BASELINE');
    }
  }

  getMeta(key: string, fallback = ''): string {
    const row = this.db.prepare('SELECT value FROM meta_state WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? fallback;
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare('INSERT INTO meta_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  }

  deleteMeta(key: string): void {
    this.db.prepare('DELETE FROM meta_state WHERE key = ?').run(key);
  }

  /**
   * 모든 운영 데이터를 삭제하고 규칙셋·법령 기준선만 기본값으로 복원한다.
   * 암호화된 증적 파일과 감사 로그 내보내기(audit.jsonl) 해시 체인도 함께 초기화한다.
   */
  resetAllOperationalData(): void {
    this.db.exec(`
      DELETE FROM posture_snapshots;
      DELETE FROM evaluation_runs;
      DELETE FROM agents;
      DELETE FROM agent_reports;
      DELETE FROM agent_latest_facts;
      DELETE FROM agent_commands;
      DELETE FROM action_items;
      DELETE FROM notification_deliveries;
      DELETE FROM inventory_systems;
      DELETE FROM architecture_requests;
      DELETE FROM policy_documents;
      DELETE FROM evidence_items;
      DELETE FROM analysis_reports;
      DELETE FROM law_snapshots;
      DELETE FROM law_change_sets;
      DELETE FROM rule_proposals;
      DELETE FROM llm_cache;
      DELETE FROM audit_logs;
      DELETE FROM rules;
      DELETE FROM law_baselines;
    `);

    const operationalMetaKeys = [
      'internal_policy_mapping',
      'policy_portfolio_llm_review',
      'notification_settings',
      'llm_usage',
    ];
    for (const key of operationalMetaKeys) {
      this.deleteMeta(key);
    }

    for (const rule of INITIAL_RULES) {
      this.upsertRule(rule);
    }
    this.setMeta('ruleset_version', INITIAL_RULESET_VERSION);

    for (const law of INITIAL_LAW_BASELINES) {
      this.upsertLawBaseline(law);
    }
    this.setMeta('law_baseline_version', '2026-Q4-BASELINE');

    // 증적 디렉토리 내 암호화 실물 파일 일괄 삭제
    if (fs.existsSync(this.evidenceDir)) {
      for (const entry of fs.readdirSync(this.evidenceDir)) {
        const full = path.join(this.evidenceDir, entry);
        try {
          fs.rmSync(full, { recursive: true, force: true });
        } catch {
          // ignore individual unlink failure
        }
      }
    }

    // 감사 로그 JSONL 해시 체인 제네시스 초기화
    this.auditExporter.reset();
  }

  getCurrentPosture(): PostureSnapshot {
    const row = this.db
      .prepare('SELECT payload_json FROM posture_snapshots ORDER BY updated_at DESC LIMIT 1')
      .get() as { payload_json: string };
    return JSON.parse(row.payload_json) as PostureSnapshot;
  }

  savePostureSnapshot(snapshot: PostureSnapshot): void {
    this.db
      .prepare(
        `INSERT INTO posture_snapshots (id, company_name, created_at, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           company_name = excluded.company_name,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      )
      .run(snapshot.id, snapshot.companyName, snapshot.createdAt, snapshot.updatedAt, JSON.stringify(snapshot));
  }

  getAllRules(): EvaluationRule[] {
    const rows = this.db.prepare('SELECT payload_json FROM rules ORDER BY rule_id ASC').all() as Array<{
      payload_json: string;
    }>;
    return rows.map((r) => JSON.parse(r.payload_json) as EvaluationRule);
  }

  upsertRule(rule: EvaluationRule): void {
    this.db
      .prepare(
        `INSERT INTO rules (rule_id, version, status, payload_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(rule_id) DO UPDATE SET
           version = excluded.version,
           status = excluded.status,
           payload_json = excluded.payload_json`,
      )
      .run(rule.ruleId, rule.version, rule.status, JSON.stringify(rule));
  }

  getLawBaselines(): LawBaseline[] {
    const rows = this.db.prepare('SELECT payload_json FROM law_baselines ORDER BY law_id ASC').all() as Array<{
      payload_json: string;
    }>;
    return rows.map((r) => JSON.parse(r.payload_json) as LawBaseline);
  }

  upsertLawBaseline(law: LawBaseline): void {
    this.db
      .prepare(
        `INSERT INTO law_baselines (law_id, payload_json)
         VALUES (?, ?)
         ON CONFLICT(law_id) DO UPDATE SET payload_json = excluded.payload_json`,
      )
      .run(law.lawId, JSON.stringify(law));
  }

  /** 같은 법령·같은 출처(sourceMode)의 가장 최근 조문 스냅샷 */
  getLatestLawSnapshot(lawId: string, sourceMode?: LawSnapshot['sourceMode']): LawSnapshot | null {
    const row = (
      sourceMode
        ? this.db
            .prepare('SELECT payload_json FROM law_snapshots WHERE law_id = ? AND source_mode = ? ORDER BY id DESC LIMIT 1')
            .get(lawId, sourceMode)
        : this.db.prepare('SELECT payload_json FROM law_snapshots WHERE law_id = ? ORDER BY id DESC LIMIT 1').get(lawId)
    ) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as LawSnapshot) : null;
  }

  saveLawSnapshot(snapshot: LawSnapshot): void {
    this.db
      .prepare(
        'INSERT INTO law_snapshots (law_id, source_mode, version_key, captured_at, payload_json) VALUES (?, ?, ?, ?, ?)',
      )
      .run(snapshot.lawId, snapshot.sourceMode, snapshot.versionKey, snapshot.capturedAt, JSON.stringify(snapshot));
  }

  listLawSnapshotMeta(lawId: string): Array<{ versionKey: string; capturedAt: string; sourceMode: string; docHash: string }> {
    const rows = this.db
      .prepare('SELECT payload_json FROM law_snapshots WHERE law_id = ? ORDER BY id DESC')
      .all(lawId) as Array<{ payload_json: string }>;
    return rows.map((r) => {
      const s = JSON.parse(r.payload_json) as LawSnapshot;
      return { versionKey: s.versionKey, capturedAt: s.capturedAt, sourceMode: s.sourceMode, docHash: s.docHash };
    });
  }

  saveLawChangeSet(set: LawChangeSet): void {
    this.db
      .prepare('INSERT OR REPLACE INTO law_change_sets (id, law_id, detected_at, payload_json) VALUES (?, ?, ?, ?)')
      .run(set.id, set.lawId, set.detectedAt, JSON.stringify(set));
  }

  listLawChangeSets(limit = 30): LawChangeSet[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM law_change_sets ORDER BY detected_at DESC LIMIT ?')
      .all(limit) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as LawChangeSet);
  }

  getLlmCache<T>(key: string): T | null {
    const row = this.db.prepare('SELECT payload_json FROM llm_cache WHERE key = ?').get(key) as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as T) : null;
  }

  setLlmCache(key: string, value: unknown): void {
    this.db
      .prepare('INSERT OR REPLACE INTO llm_cache (key, created_at, payload_json) VALUES (?, ?, ?)')
      .run(key, new Date().toISOString(), JSON.stringify(value));
  }

  saveAnalysisReport(report: LawGapReport): void {
    this.db
      .prepare('INSERT OR REPLACE INTO analysis_reports (id, created_at, payload_json) VALUES (?, ?, ?)')
      .run(report.id, report.createdAt, JSON.stringify(report));
  }

  listAnalysisReports(limit = 20): LawGapReport[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM analysis_reports ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as LawGapReport);
  }

  getAnalysisReport(id: string): LawGapReport | null {
    const row = this.db.prepare('SELECT payload_json FROM analysis_reports WHERE id = ?').get(id) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as LawGapReport) : null;
  }

  getProposals(): RuleDraftProposal[] {
    const rows = this.db.prepare('SELECT payload_json FROM rule_proposals ORDER BY created_at DESC').all() as Array<{
      payload_json: string;
    }>;
    return rows.map((r) => JSON.parse(r.payload_json) as RuleDraftProposal);
  }

  getProposalById(id: string): RuleDraftProposal | null {
    const row = this.db.prepare('SELECT payload_json FROM rule_proposals WHERE id = ?').get(id) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as RuleDraftProposal) : null;
  }

  saveProposal(proposal: RuleDraftProposal): void {
    this.db
      .prepare(
        `INSERT INTO rule_proposals (id, created_at, status, payload_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, payload_json = excluded.payload_json`,
      )
      .run(proposal.id, proposal.createdAt, proposal.status, JSON.stringify(proposal));
  }

  saveEvaluationRun(run: EvaluationRun): void {
    this.db
      .prepare(
        `INSERT INTO evaluation_runs (id, executed_at, trigger_type, compliance_rate, payload_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(run.id, run.executedAt, run.trigger, run.summary.complianceRate, JSON.stringify(run));
  }

  getLatestEvaluationRun(): EvaluationRun | null {
    const row = this.db
      .prepare('SELECT payload_json FROM evaluation_runs ORDER BY executed_at DESC LIMIT 1')
      .get() as { payload_json: string } | undefined;
    return row ? (JSON.parse(row.payload_json) as EvaluationRun) : null;
  }

  getEvaluationRunById(id: string): EvaluationRun | null {
    const row = this.db.prepare('SELECT payload_json FROM evaluation_runs WHERE id = ?').get(id) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as EvaluationRun) : null;
  }

  listEvaluationRuns(limit = 20): Array<{
    id: string;
    executedAt: string;
    trigger: string;
    companyName: string;
    complianceRate: number;
    failCount: number;
    warnCount: number;
    passCount: number;
    naCount: number;
  }> {
    const rows = this.db
      .prepare('SELECT payload_json FROM evaluation_runs ORDER BY executed_at DESC LIMIT ?')
      .all(limit) as Array<{ payload_json: string }>;
    return rows.map((r) => {
      const run = JSON.parse(r.payload_json) as EvaluationRun;
      return {
        id: run.id,
        executedAt: run.executedAt,
        trigger: run.trigger,
        companyName: run.companyName,
        complianceRate: run.summary.complianceRate,
        failCount: run.summary.failCount + run.summary.partialCount,
        warnCount: run.summary.warnCount,
        passCount: run.summary.passCount,
        naCount: run.summary.naCount,
      };
    });
  }

  addAuditLog(actor: string, action: string, target: string, detail: string): void {
    const timestamp = new Date().toISOString();
    const result = this.db
      .prepare('INSERT INTO audit_logs (timestamp, actor, action, target, detail) VALUES (?, ?, ?, ?, ?)')
      .run(timestamp, actor, action, target, detail);
    this.auditExporter.write({ id: Number(result.lastInsertRowid), timestamp, actor, action, target, detail });
  }

  listInventory(): InventorySystem[] {
    const rows = this.db.prepare('SELECT * FROM inventory_systems ORDER BY name').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      type: r.type as InventorySystem['type'],
      environment: r.environment as InventorySystem['environment'],
      owner: String(r.owner),
      hasPersonalData: Number(r.has_personal_data) === 1,
      note: String(r.note),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  /** id가 있으면 수정, 없으면 추가. 이름 중복이면 예외. */
  saveInventorySystem(input: Omit<InventorySystem, 'id' | 'createdAt' | 'updatedAt'>, id?: string): InventorySystem | null {
    const now = new Date().toISOString();
    if (id) {
      const res = this.db
        .prepare('UPDATE inventory_systems SET name=?, type=?, environment=?, owner=?, has_personal_data=?, note=?, updated_at=? WHERE id=?')
        .run(input.name, input.type, input.environment, input.owner, input.hasPersonalData ? 1 : 0, input.note, now, id);
      if (res.changes === 0) return null;
      return this.listInventory().find((s) => s.id === id) ?? null;
    }
    const newId = `SYS-${crypto.randomUUID().slice(0, 8)}`;
    this.db
      .prepare('INSERT INTO inventory_systems (id, name, type, environment, owner, has_personal_data, note, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(newId, input.name, input.type, input.environment, input.owner, input.hasPersonalData ? 1 : 0, input.note, now, now);
    return this.listInventory().find((s) => s.id === newId) ?? null;
  }

  deleteInventorySystem(id: string): boolean {
    return this.db.prepare('DELETE FROM inventory_systems WHERE id = ?').run(id).changes > 0;
  }

  getLastAuditLogId(): number {
    const row = this.db.prepare('SELECT MAX(id) AS id FROM audit_logs').get() as { id: number | null };
    return row.id ?? 0;
  }

  getAuditExportInfo(): { mode: 'file' | 'stdout' | 'off'; file: string } {
    return this.auditExporter.getInfo();
  }

  getAuditLogs(limit = 100): AuditLogEntry[] {
    const rows = this.db
      .prepare('SELECT id, timestamp, actor, action, target, detail FROM audit_logs ORDER BY id DESC LIMIT ?')
      .all(limit) as unknown as AuditLogEntry[];
    return rows;
  }

  // === Agent Manager 영속화 메서드 ===

  upsertAgent(agent: AgentNodeRecord): void {
    this.db
      .prepare(
        `INSERT INTO agents (agent_id, host_identifier, last_heartbeat_at, health_state, payload_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           host_identifier = excluded.host_identifier,
           last_heartbeat_at = excluded.last_heartbeat_at,
           health_state = excluded.health_state,
           payload_json = excluded.payload_json`,
      )
      .run(agent.agentId, agent.hostIdentifier, agent.lastHeartbeatAt, agent.healthState, JSON.stringify(agent));
  }

  getAgentById(agentId: string): AgentNodeRecord | null {
    const row = this.db.prepare('SELECT payload_json FROM agents WHERE agent_id = ?').get(agentId) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as AgentNodeRecord) : null;
  }

  getAgentByHost(hostIdentifier: string): AgentNodeRecord | null {
    const row = this.db.prepare('SELECT payload_json FROM agents WHERE host_identifier = ?').get(hostIdentifier) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as AgentNodeRecord) : null;
  }

  listAgents(): AgentNodeRecord[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM agents ORDER BY last_heartbeat_at DESC')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as AgentNodeRecord);
  }

  hasAgentReport(reportId: string): boolean {
    const row = this.db.prepare('SELECT report_id FROM agent_reports WHERE report_id = ?').get(reportId);
    return Boolean(row);
  }

  saveAgentReport(report: AgentReportSummary): void {
    this.db
      .prepare(
        `INSERT INTO agent_reports (report_id, agent_id, reported_at, payload_json)
         VALUES (?, ?, ?, ?)`,
      )
      .run(report.reportId, report.agentId, report.reportedAt, JSON.stringify(report));
  }

  listAgentReports(limit = 30): AgentReportSummary[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM agent_reports ORDER BY reported_at DESC LIMIT ?')
      .all(limit) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as AgentReportSummary);
  }

  upsertAgentFactObservation(obs: AgentFactObservationRecord): void {
    this.db
      .prepare(
        `INSERT INTO agent_latest_facts (agent_id, fact_key, collected_at, payload_json)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(agent_id, fact_key) DO UPDATE SET
           collected_at = excluded.collected_at,
           payload_json = excluded.payload_json`,
      )
      .run(obs.agentId, obs.factKey, obs.collectedAt, JSON.stringify(obs));
  }

  listAllAgentFactObservations(): AgentFactObservationRecord[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM agent_latest_facts ORDER BY fact_key ASC, agent_id ASC')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as AgentFactObservationRecord);
  }

  queueAgentCommand(cmd: QueuedAgentCommand): void {
    this.db
      .prepare(
        `INSERT INTO agent_commands (command_id, agent_id, issued_at, delivered, payload_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(cmd.commandId, cmd.agentId, cmd.issuedAt, cmd.delivered ? 1 : 0, JSON.stringify(cmd));
  }

  popPendingCommands(agentId: string): QueuedAgentCommand[] {
    const rows = this.db
      .prepare('SELECT command_id, payload_json FROM agent_commands WHERE agent_id = ? AND delivered = 0 ORDER BY issued_at ASC')
      .all(agentId) as Array<{ command_id: string; payload_json: string }>;
    const cmds = rows.map((r) => JSON.parse(r.payload_json) as QueuedAgentCommand);
    for (const r of rows) {
      this.db.prepare('UPDATE agent_commands SET delivered = 1 WHERE command_id = ?').run(r.command_id);
    }
    return cmds;
  }

  // === 개선 과제 (Action Items) ===

  upsertActionItem(item: ActionItemRecord): void {
    this.db
      .prepare(
        `INSERT INTO action_items (id, rule_id, status, severity, due_date, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(rule_id) DO UPDATE SET
           status = excluded.status,
           severity = excluded.severity,
           due_date = excluded.due_date,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      )
      .run(item.id, item.ruleId, item.status, item.severity, item.dueDate, item.updatedAt, JSON.stringify(item));
  }

  getActionItemById(id: string): ActionItemRecord | null {
    const row = this.db.prepare('SELECT payload_json FROM action_items WHERE id = ?').get(id) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as ActionItemRecord) : null;
  }

  listActionItems(): ActionItemRecord[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM action_items ORDER BY updated_at DESC')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as ActionItemRecord);
  }

  // === 외부 알림 발송 이력 ===

  saveNotificationDelivery(record: NotificationDeliveryRecord): void {
    this.db
      .prepare(
        `INSERT INTO notification_deliveries (id, event_type, status, sent_at, payload_json)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(record.id, record.eventType, record.status, record.sentAt, JSON.stringify(record));
  }

  listNotificationDeliveries(limit = 50): NotificationDeliveryRecord[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM notification_deliveries ORDER BY sent_at DESC LIMIT ?')
      .all(limit) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as NotificationDeliveryRecord);
  }

  // === 도메인팀 아키텍처 · 개인정보 흐름 요청 및 취합 ===

  upsertArchitectureRequest(record: ArchitectureRequestRecord): void {
    this.db
      .prepare(
        `INSERT INTO architecture_requests (id, domain_team, status, due_date, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           domain_team = excluded.domain_team,
           status = excluded.status,
           due_date = excluded.due_date,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      )
      .run(record.id, record.domainTeam, record.status, record.dueDate, record.updatedAt, JSON.stringify(record));
  }

  getArchitectureRequestById(id: string): ArchitectureRequestRecord | null {
    const row = this.db.prepare('SELECT payload_json FROM architecture_requests WHERE id = ?').get(id) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as ArchitectureRequestRecord) : null;
  }

  listArchitectureRequests(): ArchitectureRequestRecord[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM architecture_requests ORDER BY updated_at DESC')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as ArchitectureRequestRecord);
  }

  deleteArchitectureRequest(id: string): boolean {
    const info = this.db.prepare('DELETE FROM architecture_requests WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  // === 다중 사규 문서 저장소 (Policy Library) ===

  upsertPolicyDocument(doc: PolicyDocumentRecord): void {
    this.db
      .prepare(
        `INSERT INTO policy_documents (id, name, category, version, updated_at, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           category = excluded.category,
           version = excluded.version,
           updated_at = excluded.updated_at,
           payload_json = excluded.payload_json`,
      )
      .run(doc.id, doc.name, doc.category, doc.version, doc.updatedAt, JSON.stringify(doc));
  }

  getPolicyDocumentById(id: string): PolicyDocumentRecord | null {
    const row = this.db.prepare('SELECT payload_json FROM policy_documents WHERE id = ?').get(id) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as PolicyDocumentRecord) : null;
  }

  listPolicyDocuments(): PolicyDocumentRecord[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM policy_documents ORDER BY updated_at DESC')
      .all() as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as PolicyDocumentRecord);
  }

  deletePolicyDocument(id: string): boolean {
    const info = this.db.prepare('DELETE FROM policy_documents WHERE id = ?').run(id);
    return Number(info.changes) > 0;
  }

  // === 시계열 다중 증적 저장소 (Evidence Vault) ===

  upsertEvidenceItem(ev: EvidenceRecord): void {
    this.db
      .prepare(
        `INSERT INTO evidence_items (id, fact_key, approved_date, uploaded_at, review_status, payload_json)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           approved_date = excluded.approved_date,
           review_status = excluded.review_status,
           payload_json = excluded.payload_json`,
      )
      .run(
        ev.id,
        ev.factKey,
        ev.approvedDate,
        ev.uploadedAt,
        ev.reviewStatus ?? 'APPROVED',
        JSON.stringify(ev),
      );
  }

  getEvidenceItemById(id: string): EvidenceRecord | null {
    const row = this.db.prepare('SELECT payload_json FROM evidence_items WHERE id = ?').get(id) as
      | { payload_json: string }
      | undefined;
    return row ? (JSON.parse(row.payload_json) as EvidenceRecord) : null;
  }

  listEvidenceItems(factKey?: string): EvidenceRecord[] {
    const rows = factKey
      ? (this.db
          .prepare('SELECT payload_json FROM evidence_items WHERE fact_key = ? ORDER BY approved_date DESC, uploaded_at DESC')
          .all(factKey) as Array<{ payload_json: string }>)
      : (this.db
          .prepare('SELECT payload_json FROM evidence_items ORDER BY approved_date DESC, uploaded_at DESC')
          .all() as Array<{ payload_json: string }>);
    return rows.map((r) => JSON.parse(r.payload_json) as EvidenceRecord);
  }
}
