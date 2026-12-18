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
  AgentEnrollmentTokenRecord,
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
import type { InventorySystem, InventorySystemInput, ManagementStatus } from './engine/inventory.js';
import {
  DEFAULT_TAG_DEFINITIONS,
  type AssetScopeDecision,
  type AssetTagRecord,
  type ScopeValue,
  type TagAuthority,
  type TagCategory,
  type TagDefinition,
  type TagDefinitionInput,
  type TagSource,
  type TagValue,
  type TagValueType,
} from './engine/assetTags.js';
import type { CollectorProvider, StoredCollectorConfig } from './engine/collectorConfig.js';
import type {
  DataRequestCategory,
  DataRequestChannel,
  DataRequestRecord,
  DataRequestStatus,
} from './engine/reminders.js';
import { evaluateFrameworkFromRun, listFrameworkPacks } from './engine/frameworks.js';
import { buildSchemaSql, hasSqliteColumn, resolveDbConfig, type SqlDialect } from './dbAdapter.js';

/** 관측 대상 식별자: targetResource가 없으면 호스트 식별자(하위 호환). */
export function observationTargetId(obs: { targetResource?: string; hostIdentifier: string }): string {
  return (obs.targetResource ?? '').trim() || obs.hostIdentifier;
}

export interface DailyMetricSnapshot {
  snapshotDate: string; // YYYY-MM-DD (UTC)
  capturedAt: string;
  complianceRate: number;
  passCount: number;
  failCount: number;
  warnCount: number;
  unknownCount: number;
  naCount: number;
  totalRules: number;
  assetCount: number;
  unidentifiedAssetCount: number;
  openActionCount: number;
  evaluationId: string;
  frameworkRates: Record<string, number>;
}

export interface FrameworkPeriodDelta {
  current: number;
  baseline: number;
  delta: number;
}

export interface WeeklyDeltaSummary {
  days: number;
  hasBaseline: boolean;
  isFullWindow: boolean;
  actualDaysDiff: number;
  baselineDate: string | null;
  currentDate: string | null;
  complianceRateDelta: number | null;
  passDelta: number | null;
  failDelta: number | null;
  warnDelta: number | null;
  unknownDelta: number | null;
  assetDelta: number | null;
  unidentifiedAssetDelta: number | null;
  openActionDelta: number | null;
  frameworkDeltas: Record<string, FrameworkPeriodDelta>;
  baseline: DailyMetricSnapshot | null;
  current: DailyMetricSnapshot | null;
}

export class AuditPulseStore {
  private db: DatabaseSync;
  public readonly dialect: SqlDialect = 'sqlite';
  public readonly dataDir: string;
  private readonly auditExporter: AuditExporter;
  public readonly evidenceDir: string;

  constructor(dataDir?: string) {
    const dbCfg = resolveDbConfig();
    if (dbCfg.dialect === 'postgres') {
      throw new Error(
        'DB_CLIENT=postgres는 비동기 어댑터(PostgresAsyncAdapter)가 필요합니다. 현재 AuditPulseStore는 동기 SQLite 모드만 지원하며, PostgresAsyncAdapter는 dbAdapter.ts에 준비되어 있습니다.',
      );
    }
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
    this.db.exec(buildSchemaSql(this.dialect));

    // 기존 inventory_systems DB 멱등 마이그레이션
    if (!hasSqliteColumn(this.db, 'inventory_systems', 'parent_id')) {
      this.db.exec('ALTER TABLE inventory_systems ADD COLUMN parent_id TEXT');
    }
    if (!hasSqliteColumn(this.db, 'inventory_systems', 'canonical_key')) {
      this.db.exec("ALTER TABLE inventory_systems ADD COLUMN canonical_key TEXT NOT NULL DEFAULT ''");
    }
    if (!hasSqliteColumn(this.db, 'inventory_systems', 'management_status')) {
      this.db.exec("ALTER TABLE inventory_systems ADD COLUMN management_status TEXT NOT NULL DEFAULT 'MANAGED'");
    }
    if (!hasSqliteColumn(this.db, 'daily_metric_snapshots', 'framework_rates_json')) {
      this.db.exec("ALTER TABLE daily_metric_snapshots ADD COLUMN framework_rates_json TEXT NOT NULL DEFAULT '{}'");
    }
    this.migrateAgentFactTargetKey();
  }

  /**
   * agent_latest_facts 키를 (agent_id, fact_key) → (agent_id, fact_key, target_id)로 확장한다.
   * 한 에이전트가 같은 팩트를 여러 대상(계정·DB)으로 보고해도 모두 보존하기 위함. 멱등.
   */
  private migrateAgentFactTargetKey(): void {
    if (hasSqliteColumn(this.db, 'agent_latest_facts', 'target_id')) return;
    this.db.exec('BEGIN');
    try {
      this.db.exec(`
        ALTER TABLE agent_latest_facts RENAME TO agent_latest_facts_old;
        CREATE TABLE agent_latest_facts (
          agent_id TEXT NOT NULL,
          fact_key TEXT NOT NULL,
          target_id TEXT NOT NULL DEFAULT '',
          collected_at TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          PRIMARY KEY (agent_id, fact_key, target_id)
        );
        INSERT INTO agent_latest_facts (agent_id, fact_key, target_id, collected_at, payload_json)
          SELECT agent_id, fact_key,
                 COALESCE(NULLIF(json_extract(payload_json, '$.targetResource'), ''),
                          json_extract(payload_json, '$.hostIdentifier'), ''),
                 collected_at, payload_json
          FROM agent_latest_facts_old;
        DROP TABLE agent_latest_facts_old;
      `);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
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

    this.seedDefaultTagDefinitions();
    this.backfillDailySnapshotsIfEmpty();
  }

  private seedDefaultTagDefinitions(): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT INTO tag_definitions
        (key, label, category, value_type, allowed_values_json, pattern, required, inheritable, authority, applies_to_json, external_key_aliases_json, description, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(key) DO NOTHING
    `);
    for (const def of DEFAULT_TAG_DEFINITIONS) {
      stmt.run(
        def.key,
        def.label,
        def.category,
        def.valueType,
        def.allowedValues ? JSON.stringify(def.allowedValues) : null,
        def.pattern,
        def.required ? 1 : 0,
        def.inheritable ? 1 : 0,
        def.authority,
        def.appliesTo ? JSON.stringify(def.appliesTo) : null,
        JSON.stringify(def.externalKeyAliases),
        def.description,
        def.enabled ? 1 : 0,
        now,
        now,
      );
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
      DELETE FROM asset_tags;
      DELETE FROM asset_scope_decisions;
      DELETE FROM tag_definitions;
      DELETE FROM collector_configs;
      DELETE FROM daily_metric_snapshots;
      DELETE FROM data_requests;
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
      'email_settings',
      'llm_usage',
      'llm_api_key_enc',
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
    this.seedDefaultTagDefinitions();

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
      .prepare(`
        INSERT INTO law_change_sets (id, law_id, detected_at, payload_json) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          law_id = excluded.law_id,
          detected_at = excluded.detected_at,
          payload_json = excluded.payload_json
      `)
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
      .prepare(`
        INSERT INTO llm_cache (key, created_at, payload_json) VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          created_at = excluded.created_at,
          payload_json = excluded.payload_json
      `)
      .run(key, new Date().toISOString(), JSON.stringify(value));
  }

  saveAnalysisReport(report: LawGapReport): void {
    this.db
      .prepare(`
        INSERT INTO analysis_reports (id, created_at, payload_json) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          created_at = excluded.created_at,
          payload_json = excluded.payload_json
      `)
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
    this.recordDailySnapshotFromRun(run);
  }

  private getCurrentAssetAndActionCounts(): { assetCount: number; unidentifiedAssetCount: number; openActionCount: number } {
    const assetRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM inventory_systems').get() as { cnt: number };
    const unidRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM inventory_systems WHERE management_status = 'UNIDENTIFIED'")
      .get() as { cnt: number };
    const actionRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM action_items WHERE status IN ('OPEN', 'IN_PROGRESS')")
      .get() as { cnt: number };
    return {
      assetCount: Number(assetRow?.cnt ?? 0),
      unidentifiedAssetCount: Number(unidRow?.cnt ?? 0),
      openActionCount: Number(actionRow?.cnt ?? 0),
    };
  }

  upsertDailyMetricSnapshot(snap: DailyMetricSnapshot): void {
    this.db
      .prepare(`
        INSERT INTO daily_metric_snapshots (
          snapshot_date, captured_at, compliance_rate,
          pass_count, fail_count, warn_count, unknown_count, na_count, total_rules,
          asset_count, unidentified_asset_count, open_action_count, evaluation_id, framework_rates_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(snapshot_date) DO UPDATE SET
          captured_at = excluded.captured_at,
          compliance_rate = excluded.compliance_rate,
          pass_count = excluded.pass_count,
          fail_count = excluded.fail_count,
          warn_count = excluded.warn_count,
          unknown_count = excluded.unknown_count,
          na_count = excluded.na_count,
          total_rules = excluded.total_rules,
          asset_count = excluded.asset_count,
          unidentified_asset_count = excluded.unidentified_asset_count,
          open_action_count = excluded.open_action_count,
          evaluation_id = excluded.evaluation_id,
          framework_rates_json = excluded.framework_rates_json
      `)
      .run(
        snap.snapshotDate,
        snap.capturedAt,
        snap.complianceRate,
        snap.passCount,
        snap.failCount,
        snap.warnCount,
        snap.unknownCount,
        snap.naCount,
        snap.totalRules,
        snap.assetCount,
        snap.unidentifiedAssetCount,
        snap.openActionCount,
        snap.evaluationId,
        JSON.stringify(snap.frameworkRates ?? {}),
      );
  }

  private computeFrameworkRatesForRun(run: EvaluationRun): Record<string, number> {
    const rates: Record<string, number> = {};
    try {
      const posture = this.getCurrentPosture() ?? undefined;
      for (const pack of listFrameworkPacks()) {
        const proj = evaluateFrameworkFromRun(pack, run, posture);
        rates[pack.manifest.id] = proj.summary.complianceRate;
      }
    } catch {
      // 프레임워크 팩 로드 불가 시 빈 객체 유지
    }
    return rates;
  }

  recordDailySnapshotFromRun(run: EvaluationRun): void {
    const counts = this.getCurrentAssetAndActionCounts();
    this.upsertDailyMetricSnapshot({
      snapshotDate: run.executedAt.slice(0, 10),
      capturedAt: run.executedAt,
      complianceRate: run.summary.complianceRate,
      passCount: run.summary.passCount,
      failCount: run.summary.failCount + run.summary.partialCount,
      warnCount: run.summary.warnCount,
      unknownCount: run.summary.unknownCount ?? 0,
      naCount: run.summary.naCount,
      totalRules: run.summary.totalRules,
      assetCount: counts.assetCount,
      unidentifiedAssetCount: counts.unidentifiedAssetCount,
      openActionCount: counts.openActionCount,
      evaluationId: run.id,
      frameworkRates: this.computeFrameworkRatesForRun(run),
    });
  }

  refreshTodayDailyCounts(): void {
    const today = new Date().toISOString().slice(0, 10);
    const counts = this.getCurrentAssetAndActionCounts();
    this.db
      .prepare(
        'UPDATE daily_metric_snapshots SET asset_count = ?, unidentified_asset_count = ?, open_action_count = ? WHERE snapshot_date = ?',
      )
      .run(counts.assetCount, counts.unidentifiedAssetCount, counts.openActionCount, today);
  }

  private backfillDailySnapshotsIfEmpty(): void {
    const existing = this.db.prepare('SELECT COUNT(*) AS cnt FROM daily_metric_snapshots').get() as { cnt: number };
    if (Number(existing?.cnt ?? 0) > 0) return;
    const rows = this.db
      .prepare('SELECT payload_json FROM evaluation_runs ORDER BY executed_at ASC')
      .all() as Array<{ payload_json: string }>;
    for (const r of rows) {
      try {
        const run = JSON.parse(r.payload_json) as EvaluationRun;
        if (run?.executedAt && run?.summary) {
          this.recordDailySnapshotFromRun(run);
        }
      } catch {
        // 손상된 스냅샷 건너뜀
      }
    }
  }

  private mapDailySnapshotRow(r: Record<string, unknown>): DailyMetricSnapshot {
    return {
      snapshotDate: String(r.snapshot_date),
      capturedAt: String(r.captured_at),
      complianceRate: Number(r.compliance_rate),
      passCount: Number(r.pass_count),
      failCount: Number(r.fail_count),
      warnCount: Number(r.warn_count),
      unknownCount: Number(r.unknown_count),
      naCount: Number(r.na_count),
      totalRules: Number(r.total_rules),
      assetCount: Number(r.asset_count),
      unidentifiedAssetCount: Number(r.unidentified_asset_count),
      openActionCount: Number(r.open_action_count),
      evaluationId: String(r.evaluation_id ?? ''),
      frameworkRates: r.framework_rates_json ? (JSON.parse(String(r.framework_rates_json)) as Record<string, number>) : {},
    };
  }

  /** 날짜 오름차순(과거 → 최신)으로 일별 스냅샷을 반환한다. */
  listDailyMetricSnapshots(limit = 30): DailyMetricSnapshot[] {
    const rows = this.db
      .prepare('SELECT * FROM daily_metric_snapshots ORDER BY snapshot_date DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDailySnapshotRow(r)).reverse();
  }

  getPeriodDelta(days = 7): WeeklyDeltaSummary {
    const latestRow = this.db
      .prepare('SELECT * FROM daily_metric_snapshots ORDER BY snapshot_date DESC LIMIT 1')
      .get() as Record<string, unknown> | undefined;

    if (!latestRow) {
      return {
        days,
        hasBaseline: false,
        isFullWindow: false,
        actualDaysDiff: 0,
        baselineDate: null,
        currentDate: null,
        complianceRateDelta: null,
        passDelta: null,
        failDelta: null,
        warnDelta: null,
        unknownDelta: null,
        assetDelta: null,
        unidentifiedAssetDelta: null,
        openActionDelta: null,
        frameworkDeltas: {},
        baseline: null,
        current: null,
      };
    }

    const current = this.mapDailySnapshotRow(latestRow);
    const curMs = Date.parse(`${current.snapshotDate}T00:00:00Z`);
    const targetDate = new Date(curMs - days * 86_400_000).toISOString().slice(0, 10);

    // 1순위: (현재 - days) 이하 중 가장 최근 스냅샷 (정확한 N일+ 기준선)
    let baseRow = this.db
      .prepare('SELECT * FROM daily_metric_snapshots WHERE snapshot_date <= ? ORDER BY snapshot_date DESC LIMIT 1')
      .get(targetDate) as Record<string, unknown> | undefined;
    let isFullWindow = Boolean(baseRow);

    // 2순위: 아직 N일이 안 쌓였으면 현재 이전 중 가장 오래된 스냅샷으로 폴백
    if (!baseRow) {
      baseRow = this.db
        .prepare('SELECT * FROM daily_metric_snapshots WHERE snapshot_date < ? ORDER BY snapshot_date ASC LIMIT 1')
        .get(current.snapshotDate) as Record<string, unknown> | undefined;
      isFullWindow = false;
    }

    if (!baseRow) {
      return {
        days,
        hasBaseline: false,
        isFullWindow: false,
        actualDaysDiff: 0,
        baselineDate: null,
        currentDate: current.snapshotDate,
        complianceRateDelta: null,
        passDelta: null,
        failDelta: null,
        warnDelta: null,
        unknownDelta: null,
        assetDelta: null,
        unidentifiedAssetDelta: null,
        openActionDelta: null,
        frameworkDeltas: {},
        baseline: null,
        current,
      };
    }

    const baseline = this.mapDailySnapshotRow(baseRow);
    const baseMs = Date.parse(`${baseline.snapshotDate}T00:00:00Z`);
    const actualDaysDiff = Math.max(1, Math.round((curMs - baseMs) / 86_400_000));
    const round1 = (n: number) => Math.round(n * 10) / 10;
    const frameworkDeltas: Record<string, FrameworkPeriodDelta> = {};
    for (const [fwId, curRate] of Object.entries(current.frameworkRates)) {
      const baseRate = baseline.frameworkRates[fwId];
      if (typeof baseRate === 'number' && Number.isFinite(baseRate)) {
        frameworkDeltas[fwId] = {
          current: curRate,
          baseline: baseRate,
          delta: round1(curRate - baseRate),
        };
      }
    }

    return {
      days,
      hasBaseline: true,
      isFullWindow,
      actualDaysDiff,
      baselineDate: baseline.snapshotDate,
      currentDate: current.snapshotDate,
      complianceRateDelta: round1(current.complianceRate - baseline.complianceRate),
      passDelta: current.passCount - baseline.passCount,
      failDelta: current.failCount - baseline.failCount,
      warnDelta: current.warnCount - baseline.warnCount,
      unknownDelta: current.unknownCount - baseline.unknownCount,
      assetDelta: current.assetCount - baseline.assetCount,
      unidentifiedAssetDelta: current.unidentifiedAssetCount - baseline.unidentifiedAssetCount,
      openActionDelta: current.openActionCount - baseline.openActionCount,
      frameworkDeltas,
      baseline,
      current,
    };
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
    const row = this.db
      .prepare('INSERT INTO audit_logs (timestamp, actor, action, target, detail) VALUES (?, ?, ?, ?, ?) RETURNING id')
      .get(timestamp, actor, action, target, detail) as { id: number | bigint };
    this.auditExporter.write({ id: Number(row.id), timestamp, actor, action, target, detail });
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
      parentId: r.parent_id ? String(r.parent_id) : null,
      canonicalKey: r.canonical_key ? String(r.canonical_key) : '',
      managementStatus: (r.management_status ? String(r.management_status) : 'MANAGED') as ManagementStatus,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  /** id가 있으면 수정, 없으면 추가. 이름 중복이면 예외. */
  saveInventorySystem(input: InventorySystemInput, id?: string): InventorySystem | null {
    const now = new Date().toISOString();
    const parentId = input.parentId ?? null;
    const canonicalKey = input.canonicalKey ?? '';
    const managementStatus = input.managementStatus ?? 'MANAGED';
    if (id) {
      const res = this.db
        .prepare(
          'UPDATE inventory_systems SET name=?, type=?, environment=?, owner=?, has_personal_data=?, note=?, parent_id=?, canonical_key=?, management_status=?, updated_at=? WHERE id=?',
        )
        .run(input.name, input.type, input.environment, input.owner, input.hasPersonalData ? 1 : 0, input.note, parentId, canonicalKey, managementStatus, now, id);
      if (res.changes === 0) return null;
      this.refreshTodayDailyCounts();
      return this.listInventory().find((s) => s.id === id) ?? null;
    }
    const newId = `SYS-${crypto.randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        'INSERT INTO inventory_systems (id, name, type, environment, owner, has_personal_data, note, parent_id, canonical_key, management_status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(newId, input.name, input.type, input.environment, input.owner, input.hasPersonalData ? 1 : 0, input.note, parentId, canonicalKey, managementStatus, now, now);
    this.refreshTodayDailyCounts();
    return this.listInventory().find((s) => s.id === newId) ?? null;
  }

  deleteInventorySystem(id: string): boolean {
    const deleted = this.db.prepare('DELETE FROM inventory_systems WHERE id = ?').run(id).changes > 0;
    if (deleted) {
      this.db.prepare('UPDATE inventory_systems SET parent_id = NULL WHERE parent_id = ?').run(id);
      this.db.prepare('DELETE FROM asset_tags WHERE asset_id = ?').run(id);
      this.db.prepare('DELETE FROM asset_scope_decisions WHERE asset_id = ?').run(id);
      this.refreshTodayDailyCounts();
    }
    return deleted;
  }

  private mapTagDefinitionRow(r: Record<string, unknown>): TagDefinition {
    return {
      key: String(r.key),
      label: String(r.label),
      category: String(r.category) as TagCategory,
      valueType: String(r.value_type) as TagValueType,
      allowedValues: r.allowed_values_json ? (JSON.parse(String(r.allowed_values_json)) as string[]) : null,
      pattern: r.pattern ? String(r.pattern) : null,
      required: Number(r.required) === 1,
      inheritable: Number(r.inheritable) === 1,
      authority: String(r.authority) as TagAuthority,
      appliesTo: r.applies_to_json ? (JSON.parse(String(r.applies_to_json)) as TagDefinition['appliesTo']) : null,
      externalKeyAliases: r.external_key_aliases_json ? (JSON.parse(String(r.external_key_aliases_json)) as string[]) : [],
      description: String(r.description ?? ''),
      enabled: Number(r.enabled) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listTagDefinitions(onlyEnabled = false): TagDefinition[] {
    const sql = onlyEnabled
      ? "SELECT * FROM tag_definitions WHERE enabled = 1 ORDER BY CASE category WHEN 'CORE' THEN 0 WHEN 'SECURITY' THEN 1 ELSE 2 END, key"
      : "SELECT * FROM tag_definitions ORDER BY CASE category WHEN 'CORE' THEN 0 WHEN 'SECURITY' THEN 1 ELSE 2 END, key";
    const rows = this.db.prepare(sql).all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTagDefinitionRow(r));
  }

  getTagDefinition(key: string): TagDefinition | null {
    const row = this.db.prepare('SELECT * FROM tag_definitions WHERE key = ?').get(key) as Record<string, unknown> | undefined;
    return row ? this.mapTagDefinitionRow(row) : null;
  }

  upsertTagDefinition(input: TagDefinitionInput): TagDefinition {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO tag_definitions
          (key, label, category, value_type, allowed_values_json, pattern, required, inheritable, authority, applies_to_json, external_key_aliases_json, description, enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          label = excluded.label,
          value_type = excluded.value_type,
          allowed_values_json = excluded.allowed_values_json,
          pattern = excluded.pattern,
          required = excluded.required,
          inheritable = excluded.inheritable,
          authority = excluded.authority,
          applies_to_json = excluded.applies_to_json,
          external_key_aliases_json = excluded.external_key_aliases_json,
          description = excluded.description,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `)
      .run(
        input.key,
        input.label,
        input.category,
        input.valueType,
        input.allowedValues ? JSON.stringify(input.allowedValues) : null,
        input.pattern,
        input.required ? 1 : 0,
        input.inheritable ? 1 : 0,
        input.authority,
        input.appliesTo ? JSON.stringify(input.appliesTo) : null,
        JSON.stringify(input.externalKeyAliases),
        input.description,
        input.enabled ? 1 : 0,
        now,
        now,
      );
    return this.getTagDefinition(input.key)!;
  }

  deleteTagDefinition(key: string): boolean {
    const deleted = this.db.prepare("DELETE FROM tag_definitions WHERE key = ? AND category = 'CUSTOM'").run(key).changes > 0;
    if (deleted) {
      this.db.prepare("DELETE FROM asset_tags WHERE key = ? AND source = 'managed'").run(key);
    }
    return deleted;
  }

  listAssetTags(assetId?: string): AssetTagRecord[] {
    const rows = (
      assetId
        ? this.db.prepare('SELECT * FROM asset_tags WHERE asset_id = ? ORDER BY key, source').all(assetId)
        : this.db.prepare('SELECT * FROM asset_tags ORDER BY asset_id, key, source').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      assetId: String(r.asset_id),
      key: String(r.key),
      value: JSON.parse(String(r.value_json)) as TagValue,
      source: String(r.source) as TagSource,
      updatedBy: String(r.updated_by ?? ''),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertAssetTag(assetId: string, key: string, value: TagValue, source: TagSource, updatedBy: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO asset_tags (asset_id, key, value_json, source, updated_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_id, key, source) DO UPDATE SET
          value_json = excluded.value_json,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at
      `)
      .run(assetId, key, JSON.stringify(value), source, updatedBy, now);
  }

  replaceManagedAssetTags(assetId: string, entries: Array<{ key: string; value: TagValue }>, updatedBy: string): void {
    this.db.exec('BEGIN');
    try {
      this.db.prepare("DELETE FROM asset_tags WHERE asset_id = ? AND source = 'managed'").run(assetId);
      for (const e of entries) {
        this.upsertAssetTag(assetId, e.key, e.value, 'managed', updatedBy);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  deleteAssetTag(assetId: string, key: string, source: TagSource): boolean {
    return this.db.prepare('DELETE FROM asset_tags WHERE asset_id = ? AND key = ? AND source = ?').run(assetId, key, source).changes > 0;
  }

  listAssetScopeDecisions(assetId?: string): AssetScopeDecision[] {
    const rows = (
      assetId
        ? this.db.prepare('SELECT * FROM asset_scope_decisions WHERE asset_id = ? ORDER BY framework_id').all(assetId)
        : this.db.prepare('SELECT * FROM asset_scope_decisions ORDER BY asset_id, framework_id').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      assetId: String(r.asset_id),
      frameworkId: String(r.framework_id),
      scope: String(r.scope) as ScopeValue,
      rationale: String(r.rationale ?? ''),
      approvedBy: String(r.approved_by ?? ''),
      approvedAt: r.approved_at ? String(r.approved_at) : null,
      reviewBy: r.review_by ? String(r.review_by) : null,
      updatedAt: String(r.updated_at),
    }));
  }

  upsertAssetScopeDecision(input: {
    assetId: string;
    frameworkId: string;
    scope: ScopeValue;
    rationale: string;
    approvedBy: string;
    reviewBy: string | null;
  }): AssetScopeDecision {
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO asset_scope_decisions (asset_id, framework_id, scope, rationale, approved_by, approved_at, review_by, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(asset_id, framework_id) DO UPDATE SET
          scope = excluded.scope,
          rationale = excluded.rationale,
          approved_by = excluded.approved_by,
          approved_at = excluded.approved_at,
          review_by = excluded.review_by,
          updated_at = excluded.updated_at
      `)
      .run(input.assetId, input.frameworkId, input.scope, input.rationale, input.approvedBy, now, input.reviewBy, now);
    return this.listAssetScopeDecisions(input.assetId).find((s) => s.frameworkId === input.frameworkId)!;
  }

  deleteAssetScopeDecision(assetId: string, frameworkId: string): boolean {
    return this.db.prepare('DELETE FROM asset_scope_decisions WHERE asset_id = ? AND framework_id = ?').run(assetId, frameworkId).changes > 0;
  }

  private mapCollectorConfigRow(r: Record<string, unknown>): StoredCollectorConfig {
    return {
      id: String(r.id),
      name: String(r.name),
      provider: String(r.provider) as CollectorProvider,
      enabled: Number(r.enabled) === 1,
      scheduleCron: String(r.schedule_cron ?? ''),
      config: JSON.parse(String(r.config_json ?? '{}')) as Record<string, string>,
      encryptedSecrets: JSON.parse(String(r.secrets_enc_json ?? '{}')) as Record<string, string>,
      note: String(r.note ?? ''),
      lastTestedAt: r.last_tested_at ? String(r.last_tested_at) : null,
      lastStatus: String(r.last_status ?? 'CONFIGURED'),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listCollectorConfigs(): StoredCollectorConfig[] {
    const rows = this.db.prepare('SELECT * FROM collector_configs ORDER BY provider, name').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapCollectorConfigRow(r));
  }

  getCollectorConfig(id: string): StoredCollectorConfig | null {
    const row = this.db.prepare('SELECT * FROM collector_configs WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapCollectorConfigRow(row) : null;
  }

  saveCollectorConfig(
    input: {
      name: string;
      provider: CollectorProvider;
      enabled: boolean;
      scheduleCron: string;
      config: Record<string, string>;
      encryptedSecrets: Record<string, string>;
      note: string;
    },
    id?: string,
  ): StoredCollectorConfig | null {
    const now = new Date().toISOString();
    if (id) {
      const res = this.db
        .prepare(
          'UPDATE collector_configs SET name=?, enabled=?, schedule_cron=?, config_json=?, secrets_enc_json=?, note=?, updated_at=? WHERE id=?',
        )
        .run(
          input.name,
          input.enabled ? 1 : 0,
          input.scheduleCron,
          JSON.stringify(input.config),
          JSON.stringify(input.encryptedSecrets),
          input.note,
          now,
          id,
        );
      if (res.changes === 0) return null;
      return this.getCollectorConfig(id);
    }
    const newId = `COL-${crypto.randomUUID().slice(0, 8)}`;
    this.db
      .prepare(
        'INSERT INTO collector_configs (id, name, provider, enabled, schedule_cron, config_json, secrets_enc_json, note, last_status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
      )
      .run(
        newId,
        input.name,
        input.provider,
        input.enabled ? 1 : 0,
        input.scheduleCron,
        JSON.stringify(input.config),
        JSON.stringify(input.encryptedSecrets),
        input.note,
        'CONFIGURED',
        now,
        now,
      );
    return this.getCollectorConfig(newId);
  }

  deleteCollectorConfig(id: string): boolean {
    return this.db.prepare('DELETE FROM collector_configs WHERE id = ?').run(id).changes > 0;
  }

  private mapDataRequestRow(r: Record<string, unknown>): DataRequestRecord {
    return {
      id: String(r.id),
      title: String(r.title),
      category: String(r.category) as DataRequestCategory,
      targetRef: String(r.target_ref ?? ''),
      description: String(r.description ?? ''),
      recipientName: String(r.recipient_name),
      recipientTeam: String(r.recipient_team ?? ''),
      recipientEmail: String(r.recipient_email ?? ''),
      recipientSlack: String(r.recipient_slack ?? ''),
      channel: String(r.channel) as DataRequestChannel,
      dueDate: String(r.due_date),
      reminderIntervalHours: Number(r.reminder_interval_hours ?? 0),
      status: String(r.status) as DataRequestStatus,
      lastRemindedAt: r.last_reminded_at ? String(r.last_reminded_at) : null,
      reminderCount: Number(r.reminder_count ?? 0),
      responseNote: String(r.response_note ?? ''),
      requestedBy: String(r.requested_by ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listDataRequests(status?: string): DataRequestRecord[] {
    const rows = (
      status
        ? this.db.prepare('SELECT * FROM data_requests WHERE status = ? ORDER BY due_date ASC, created_at DESC').all(status)
        : this.db.prepare('SELECT * FROM data_requests ORDER BY due_date ASC, created_at DESC').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapDataRequestRow(r));
  }

  getDataRequest(id: string): DataRequestRecord | null {
    const row = this.db.prepare('SELECT * FROM data_requests WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapDataRequestRow(row) : null;
  }

  createDataRequest(
    input: {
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
    },
    requestedBy: string,
  ): DataRequestRecord {
    const id = `REQ-${crypto.randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(`
        INSERT INTO data_requests (
          id, title, category, target_ref, description,
          recipient_name, recipient_team, recipient_email, recipient_slack,
          channel, due_date, reminder_interval_hours, status,
          last_reminded_at, reminder_count, response_note, requested_by, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', NULL, 0, '', ?, ?, ?)
      `)
      .run(
        id,
        input.title,
        input.category,
        input.targetRef,
        input.description,
        input.recipientName,
        input.recipientTeam,
        input.recipientEmail,
        input.recipientSlack,
        input.channel,
        input.dueDate,
        input.reminderIntervalHours,
        requestedBy,
        now,
        now,
      );
    return this.getDataRequest(id)!;
  }

  updateDataRequest(
    id: string,
    patch: { status?: DataRequestStatus; responseNote?: string; reminderIntervalHours?: number; dueDate?: string },
  ): DataRequestRecord | null {
    const cur = this.getDataRequest(id);
    if (!cur) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        'UPDATE data_requests SET status = ?, response_note = ?, reminder_interval_hours = ?, due_date = ?, updated_at = ? WHERE id = ?',
      )
      .run(
        patch.status ?? cur.status,
        patch.responseNote !== undefined ? patch.responseNote : cur.responseNote,
        patch.reminderIntervalHours !== undefined ? patch.reminderIntervalHours : cur.reminderIntervalHours,
        patch.dueDate ?? cur.dueDate,
        now,
        id,
      );
    return this.getDataRequest(id);
  }

  markDataRequestReminded(id: string, atIso: string): void {
    this.db
      .prepare('UPDATE data_requests SET last_reminded_at = ?, reminder_count = reminder_count + 1, updated_at = ? WHERE id = ?')
      .run(atIso, atIso, id);
  }

  deleteDataRequest(id: string): boolean {
    return this.db.prepare('DELETE FROM data_requests WHERE id = ?').run(id).changes > 0;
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

  createEnrollmentToken(input: {
    id: string;
    name: string;
    tokenSha256: string;
    labels: Record<string, string>;
    createdBy: string;
    expiresAt: string | null;
  }): AgentEnrollmentTokenRecord {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO agent_enrollment_tokens (id, name, token_sha256, labels_json, created_by, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(input.id, input.name, input.tokenSha256, JSON.stringify(input.labels), input.createdBy, now, input.expiresAt);
    return this.listEnrollmentTokens().find((t) => t.id === input.id)!;
  }

  private mapEnrollmentToken(r: Record<string, unknown>): AgentEnrollmentTokenRecord {
    return {
      id: String(r.id),
      name: String(r.name),
      labels: JSON.parse(String(r.labels_json || '{}')) as Record<string, string>,
      createdBy: String(r.created_by),
      createdAt: String(r.created_at),
      expiresAt: r.expires_at ? String(r.expires_at) : null,
      revokedAt: r.revoked_at ? String(r.revoked_at) : null,
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
      useCount: Number(r.use_count ?? 0),
    };
  }

  listEnrollmentTokens(): AgentEnrollmentTokenRecord[] {
    const rows = this.db.prepare('SELECT * FROM agent_enrollment_tokens ORDER BY created_at DESC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEnrollmentToken(r));
  }

  /** 폐기·만료되지 않은 토큰만 반환한다. */
  findActiveEnrollmentToken(tokenSha256: string, now = new Date()): AgentEnrollmentTokenRecord | null {
    const row = this.db
      .prepare('SELECT * FROM agent_enrollment_tokens WHERE token_sha256 = ? AND revoked_at IS NULL')
      .get(tokenSha256) as Record<string, unknown> | undefined;
    if (!row) return null;
    const rec = this.mapEnrollmentToken(row);
    if (rec.expiresAt && Date.parse(rec.expiresAt) <= now.getTime()) return null;
    return rec;
  }

  touchEnrollmentToken(id: string): void {
    this.db
      .prepare('UPDATE agent_enrollment_tokens SET last_used_at = ?, use_count = use_count + 1 WHERE id = ?')
      .run(new Date().toISOString(), id);
  }

  revokeEnrollmentToken(id: string): boolean {
    return (
      this.db
        .prepare('UPDATE agent_enrollment_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
        .run(new Date().toISOString(), id).changes > 0
    );
  }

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
        `INSERT INTO agent_latest_facts (agent_id, fact_key, target_id, collected_at, payload_json)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(agent_id, fact_key, target_id) DO UPDATE SET
           collected_at = excluded.collected_at,
           payload_json = excluded.payload_json`,
      )
      .run(obs.agentId, obs.factKey, observationTargetId(obs), obs.collectedAt, JSON.stringify(obs));
  }

  /** 지정한 팩트 키의 관측값만 조회한다(증분 집계용). */
  listAgentFactObservationsByKeys(factKeys: string[]): AgentFactObservationRecord[] {
    const out: AgentFactObservationRecord[] = [];
    const unique = Array.from(new Set(factKeys));
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const rows = this.db
        .prepare(
          `SELECT payload_json FROM agent_latest_facts WHERE fact_key IN (${chunk.map(() => '?').join(',')})
           ORDER BY fact_key ASC, agent_id ASC, target_id ASC`,
        )
        .all(...chunk) as Array<{ payload_json: string }>;
      for (const r of rows) out.push(JSON.parse(r.payload_json) as AgentFactObservationRecord);
    }
    return out;
  }

  listAllAgentFactObservations(): AgentFactObservationRecord[] {
    const rows = this.db
      .prepare('SELECT payload_json FROM agent_latest_facts ORDER BY fact_key ASC, agent_id ASC, target_id ASC')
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
