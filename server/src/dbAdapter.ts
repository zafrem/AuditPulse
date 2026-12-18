import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export type SqlDialect = 'sqlite' | 'postgres';
export type SqlParam = string | number | boolean | null | Uint8Array;

export interface RunResult {
  changes: number;
}

/**
 * SQLite / PostgreSQL 공용 비동기 DB 어댑터 인터페이스.
 * - 모든 쿼리는 표준 ANSI SQL + `?` 플레이스홀더를 사용한다.
 * - PostgreSQL 어댑터는 `?`를 `$1, $2, ...`로 자동 변환한다.
 * - `INSERT OR IGNORE` / `INSERT OR REPLACE` 대신 `ON CONFLICT (...) DO NOTHING | DO UPDATE SET ...`를 사용한다.
 * - 자동 증가 PK 반환은 `RETURNING id`를 사용한다.
 */
export interface AsyncDbAdapter {
  readonly dialect: SqlDialect;
  query<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: readonly SqlParam[]): Promise<T | undefined>;
  run(sql: string, params?: readonly SqlParam[]): Promise<RunResult>;
  exec(sql: string): Promise<void>;
  hasColumn(table: string, column: string): Promise<boolean>;
  transaction<T>(fn: (tx: AsyncDbAdapter) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

/**
 * SQL 문자열 리터럴('...')과 이스케이프('') 밖의 `?`만 PostgreSQL `$1, $2, ...`로 변환한다.
 */
export function toPgPlaceholders(sql: string): string {
  let out = '';
  let index = 1;
  let inSingleQuote = false;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    if (ch === "'") {
      out += ch;
      if (inSingleQuote && sql[i + 1] === "'") {
        out += "'";
        i += 1;
      } else {
        inSingleQuote = !inSingleQuote;
      }
      continue;
    }
    if (ch === '?' && !inSingleQuote) {
      out += `$${index}`;
      index += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

function toSqliteParams(params: readonly SqlParam[]): SQLInputValue[] {
  return params.map((p) => (typeof p === 'boolean' ? (p ? 1 : 0) : p));
}

export function resolveDbConfig(env: NodeJS.ProcessEnv = process.env): {
  dialect: SqlDialect;
  databaseUrl: string;
} {
  const raw = (env.DB_CLIENT ?? 'sqlite').trim().toLowerCase();
  if (raw === 'postgres' || raw === 'postgresql' || raw === 'pg') {
    const databaseUrl = (env.DATABASE_URL ?? '').trim();
    return { dialect: 'postgres', databaseUrl };
  }
  return { dialect: 'sqlite', databaseUrl: '' };
}

/** SQLite / PostgreSQL 공용 전체 스키마 DDL을 생성한다. */
export function buildSchemaSql(dialect: SqlDialect): string {
  const autoPk = dialect === 'postgres' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const floatType = dialect === 'postgres' ? 'DOUBLE PRECISION' : 'REAL';
  return `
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
        compliance_rate ${floatType} NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id ${autoPk},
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

      CREATE TABLE IF NOT EXISTS agent_enrollment_tokens (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token_sha256 TEXT NOT NULL UNIQUE,
        labels_json TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT,
        revoked_at TEXT,
        last_used_at TEXT,
        use_count INTEGER NOT NULL DEFAULT 0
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
        target_id TEXT NOT NULL DEFAULT '',
        collected_at TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (agent_id, fact_key, target_id)
      );

      CREATE TABLE IF NOT EXISTS law_snapshots (
        id ${autoPk},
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
        parent_id TEXT,
        canonical_key TEXT NOT NULL DEFAULT '',
        management_status TEXT NOT NULL DEFAULT 'MANAGED',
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

      CREATE TABLE IF NOT EXISTS tag_definitions (
        key TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        category TEXT NOT NULL,
        value_type TEXT NOT NULL,
        allowed_values_json TEXT,
        pattern TEXT,
        required INTEGER NOT NULL DEFAULT 0,
        inheritable INTEGER NOT NULL DEFAULT 0,
        authority TEXT NOT NULL DEFAULT 'OBSERVED_OK',
        applies_to_json TEXT,
        external_key_aliases_json TEXT NOT NULL DEFAULT '[]',
        description TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS asset_tags (
        asset_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        source TEXT NOT NULL,
        updated_by TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL,
        PRIMARY KEY (asset_id, key, source)
      );
      CREATE INDEX IF NOT EXISTS idx_asset_tags_key ON asset_tags(key);

      CREATE TABLE IF NOT EXISTS asset_scope_decisions (
        asset_id TEXT NOT NULL,
        framework_id TEXT NOT NULL,
        scope TEXT NOT NULL,
        rationale TEXT NOT NULL DEFAULT '',
        approved_by TEXT NOT NULL DEFAULT '',
        approved_at TEXT,
        review_by TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (asset_id, framework_id)
      );

      CREATE TABLE IF NOT EXISTS collector_configs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        schedule_cron TEXT NOT NULL DEFAULT '',
        config_json TEXT NOT NULL DEFAULT '{}',
        secrets_enc_json TEXT NOT NULL DEFAULT '{}',
        note TEXT NOT NULL DEFAULT '',
        last_tested_at TEXT,
        last_status TEXT NOT NULL DEFAULT 'CONFIGURED',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS daily_metric_snapshots (
        snapshot_date TEXT PRIMARY KEY,
        captured_at TEXT NOT NULL,
        compliance_rate ${floatType} NOT NULL,
        pass_count INTEGER NOT NULL,
        fail_count INTEGER NOT NULL,
        warn_count INTEGER NOT NULL,
        unknown_count INTEGER NOT NULL,
        na_count INTEGER NOT NULL,
        total_rules INTEGER NOT NULL,
        asset_count INTEGER NOT NULL,
        unidentified_asset_count INTEGER NOT NULL,
        open_action_count INTEGER NOT NULL,
        evaluation_id TEXT NOT NULL DEFAULT '',
        framework_rates_json TEXT NOT NULL DEFAULT '{}'
      );

      CREATE TABLE IF NOT EXISTS data_requests (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'EVIDENCE',
        target_ref TEXT NOT NULL DEFAULT '',
        description TEXT NOT NULL DEFAULT '',
        recipient_name TEXT NOT NULL,
        recipient_team TEXT NOT NULL DEFAULT '',
        recipient_email TEXT NOT NULL DEFAULT '',
        recipient_slack TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL DEFAULT 'BOTH',
        due_date TEXT NOT NULL,
        reminder_interval_hours INTEGER NOT NULL DEFAULT 72,
        status TEXT NOT NULL DEFAULT 'PENDING',
        last_reminded_at TEXT,
        reminder_count INTEGER NOT NULL DEFAULT 0,
        response_note TEXT NOT NULL DEFAULT '',
        requested_by TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_data_requests_status ON data_requests(status);
    `;
}

export function hasSqliteColumn(db: DatabaseSync, table: string, column: string): boolean {
  if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(table)) {
    throw new Error(`유효하지 않은 테이블명: ${table}`);
  }
  const rows = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((r) => r.name === column);
}

/** 기존 동기 AuditPulseStore와 호환되는 SQLite 기반 비동기 어댑터 */
export class SqliteAsyncAdapter implements AsyncDbAdapter {
  public readonly dialect: SqlDialect = 'sqlite';
  private readonly db: DatabaseSync;
  private readonly ownsDb: boolean;

  constructor(dbOrPath: string | DatabaseSync) {
    if (typeof dbOrPath === 'string') {
      this.db = new DatabaseSync(dbOrPath);
      this.ownsDb = true;
    } else {
      this.db = dbOrPath;
      this.ownsDb = false;
    }
  }

  async query<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): Promise<T[]> {
    return this.db.prepare(sql).all(...toSqliteParams(params)) as unknown as T[];
  }

  async get<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): Promise<T | undefined> {
    return this.db.prepare(sql).get(...toSqliteParams(params)) as unknown as T | undefined;
  }

  async run(sql: string, params: readonly SqlParam[] = []): Promise<RunResult> {
    const res = this.db.prepare(sql).run(...toSqliteParams(params));
    return { changes: Number(res.changes ?? 0) };
  }

  async exec(sql: string): Promise<void> {
    this.db.exec(sql);
  }

  async hasColumn(table: string, column: string): Promise<boolean> {
    return hasSqliteColumn(this.db, table, column);
  }

  async transaction<T>(fn: (tx: AsyncDbAdapter) => Promise<T>): Promise<T> {
    this.db.exec('BEGIN');
    try {
      const result = await fn(this);
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.ownsDb) this.db.close();
  }
}

interface PgQueryable {
  query(text: string, values?: unknown[]): Promise<{ rows: unknown[]; rowCount: number | null }>;
}

interface PgPoolClient extends PgQueryable {
  release(): void;
}

interface PgPool extends PgQueryable {
  connect(): Promise<PgPoolClient>;
  end(): Promise<void>;
}

/**
 * PostgreSQL 비동기 어댑터 (`pg` 패키지를 지연 로드하므로 SQLite 단독 사용 시 설치 불필요).
 * 사용 시: `npm --workspace=server install pg @types/pg`
 */
export class PostgresAsyncAdapter implements AsyncDbAdapter {
  public readonly dialect: SqlDialect = 'postgres';
  private readonly runner: PgQueryable;
  private readonly pool?: PgPool;

  private constructor(runner: PgQueryable, pool?: PgPool) {
    this.runner = runner;
    this.pool = pool;
  }

  static async connect(connectionString: string): Promise<PostgresAsyncAdapter> {
    if (!connectionString.trim()) {
      throw new Error('DB_CLIENT=postgres 사용 시 DATABASE_URL 환경변수가 필요합니다.');
    }
    let pgMod: { Pool?: new (opts: { connectionString: string }) => PgPool; default?: { Pool?: new (opts: { connectionString: string }) => PgPool } };
    try {
      const pkg = 'pg';
      pgMod = (await import(pkg)) as typeof pgMod;
    } catch {
      throw new Error("PostgreSQL 어댑터를 사용하려면 'pg' 패키지를 설치하세요: npm --workspace=server install pg @types/pg");
    }
    const PoolCtor = pgMod.Pool ?? pgMod.default?.Pool;
    if (!PoolCtor) {
      throw new Error("'pg' 모듈에서 Pool 생성자를 찾을 수 없습니다.");
    }
    const pool = new PoolCtor({ connectionString });
    return new PostgresAsyncAdapter(pool, pool);
  }

  async query<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): Promise<T[]> {
    const res = await this.runner.query(toPgPlaceholders(sql), [...params]);
    return res.rows as T[];
  }

  async get<T = Record<string, unknown>>(sql: string, params: readonly SqlParam[] = []): Promise<T | undefined> {
    const rows = await this.query<T>(sql, params);
    return rows[0];
  }

  async run(sql: string, params: readonly SqlParam[] = []): Promise<RunResult> {
    const res = await this.runner.query(toPgPlaceholders(sql), [...params]);
    return { changes: Number(res.rowCount ?? 0) };
  }

  async exec(sql: string): Promise<void> {
    await this.runner.query(sql);
  }

  async hasColumn(table: string, column: string): Promise<boolean> {
    const row = await this.get<{ found: number }>(
      `SELECT 1 AS found FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ? AND column_name = ?`,
      [table.toLowerCase(), column.toLowerCase()],
    );
    return Boolean(row);
  }

  async transaction<T>(fn: (tx: AsyncDbAdapter) => Promise<T>): Promise<T> {
    if (!this.pool) {
      return fn(this);
    }
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const tx = new PostgresAsyncAdapter(client);
      const result = await fn(tx);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async close(): Promise<void> {
    if (this.pool) await this.pool.end();
  }
}

/**
 * 스키마 생성 + 멱등 컬럼 마이그레이션을 두 DB 방언 모두에서 실행한다.
 */
export async function applySchemaAndMigrations(adapter: AsyncDbAdapter): Promise<void> {
  await adapter.exec(buildSchemaSql(adapter.dialect));
  if (!(await adapter.hasColumn('inventory_systems', 'parent_id'))) {
    await adapter.exec('ALTER TABLE inventory_systems ADD COLUMN parent_id TEXT');
  }
  if (!(await adapter.hasColumn('inventory_systems', 'canonical_key'))) {
    await adapter.exec("ALTER TABLE inventory_systems ADD COLUMN canonical_key TEXT NOT NULL DEFAULT ''");
  }
  if (!(await adapter.hasColumn('inventory_systems', 'management_status'))) {
    await adapter.exec("ALTER TABLE inventory_systems ADD COLUMN management_status TEXT NOT NULL DEFAULT 'MANAGED'");
  }
  if (!(await adapter.hasColumn('daily_metric_snapshots', 'framework_rates_json'))) {
    await adapter.exec("ALTER TABLE daily_metric_snapshots ADD COLUMN framework_rates_json TEXT NOT NULL DEFAULT '{}'");
  }
}
