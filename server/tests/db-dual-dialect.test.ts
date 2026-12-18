import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  PostgresAsyncAdapter,
  SqliteAsyncAdapter,
  applySchemaAndMigrations,
  buildSchemaSql,
  toPgPlaceholders,
} from '../src/dbAdapter.js';

test('toPgPlaceholders converts ? to $1..$n outside single-quoted string literals', () => {
  assert.equal(
    toPgPlaceholders('SELECT * FROM t WHERE a = ? AND b = ?'),
    'SELECT * FROM t WHERE a = $1 AND b = $2',
  );
  assert.equal(
    toPgPlaceholders("SELECT * FROM t WHERE note = 'what?' AND a = ? AND esc = 'it''s ?' AND b = ?"),
    "SELECT * FROM t WHERE note = 'what?' AND a = $1 AND esc = 'it''s ?' AND b = $2",
  );
});

test('buildSchemaSql produces dialect-appropriate DDL without SQLite-only syntax for PostgreSQL', () => {
  const sqliteSql = buildSchemaSql('sqlite');
  const pgSql = buildSchemaSql('postgres');

  assert.ok(sqliteSql.includes('INTEGER PRIMARY KEY AUTOINCREMENT'));
  assert.ok(pgSql.includes('BIGSERIAL PRIMARY KEY'));
  assert.ok(pgSql.includes('DOUBLE PRECISION'));
  assert.equal(/AUTOINCREMENT/i.test(pgSql), false);
  assert.equal(/INSERT\s+OR\s+/i.test(pgSql), false);
  assert.equal(/\bPRAGMA\b/i.test(pgSql), false);
});

test('db.ts contains no SQLite-only DML/DDL syntax', () => {
  const dbSource = fs.readFileSync(path.resolve(import.meta.dirname, '../src/db.ts'), 'utf-8');
  assert.equal(/INSERT\s+OR\s+IGNORE/i.test(dbSource), false, 'ON CONFLICT DO NOTHING을 사용하세요');
  assert.equal(/INSERT\s+OR\s+REPLACE/i.test(dbSource), false, 'ON CONFLICT DO UPDATE를 사용하세요');
  assert.equal(/\blastInsertRowid\b/.test(dbSource), false, 'RETURNING id를 사용하세요');
  assert.equal(/\bAUTOINCREMENT\b/i.test(dbSource), false, 'buildSchemaSql(dialect)를 사용하세요');
  assert.equal(/\bPRAGMA\b/i.test(dbSource), false, 'dbAdapter.hasColumn / hasSqliteColumn을 사용하세요');
});

test('SqliteAsyncAdapter executes dual-dialect schema, ON CONFLICT, RETURNING id, hasColumn, and transactions', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auditpulse-adapter-'));
  const adapter = new SqliteAsyncAdapter(path.join(dir, 'test.db'));
  try {
    await applySchemaAndMigrations(adapter);
    assert.equal(await adapter.hasColumn('inventory_systems', 'parent_id'), true);
    assert.equal(await adapter.hasColumn('inventory_systems', 'nonexistent'), false);

    // RETURNING id
    const inserted = await adapter.get<{ id: number }>(
      'INSERT INTO audit_logs (timestamp, actor, action, target, detail) VALUES (?, ?, ?, ?, ?) RETURNING id',
      ['2026-12-18T00:00:00Z', 'tester', 'TEST', 't1', 'ok'],
    );
    assert.ok(inserted && Number(inserted.id) > 0);

    // ON CONFLICT DO NOTHING / DO UPDATE
    await adapter.run('INSERT INTO meta_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING', ['k1', 'v1']);
    await adapter.run('INSERT INTO meta_state (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING', ['k1', 'v2']);
    assert.equal((await adapter.get<{ value: string }>('SELECT value FROM meta_state WHERE key = ?', ['k1']))?.value, 'v1');

    // Transaction rollback
    await assert.rejects(
      adapter.transaction(async (tx) => {
        await tx.run('INSERT INTO meta_state (key, value) VALUES (?, ?)', ['rollback_key', '1']);
        throw new Error('force rollback');
      }),
    );
    assert.equal(await adapter.get('SELECT value FROM meta_state WHERE key = ?', ['rollback_key']), undefined);

    // PostgresAsyncAdapter requires DATABASE_URL
    await assert.rejects(PostgresAsyncAdapter.connect(''), /DATABASE_URL/);
  } finally {
    await adapter.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
