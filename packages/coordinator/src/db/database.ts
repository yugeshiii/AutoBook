import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA synchronous = NORMAL;

CREATE TABLE IF NOT EXISTS runs (
  id                TEXT PRIMARY KEY,
  name              TEXT NOT NULL,
  adapter_name      TEXT NOT NULL DEFAULT 'mock',
  target_url        TEXT NOT NULL,
  scheduled_at      TEXT,
  status            TEXT NOT NULL DEFAULT 'DRAFT',
  burst_config_json TEXT NOT NULL,
  site_config_json  TEXT NOT NULL,
  created_at        TEXT NOT NULL,
  updated_at        TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS logins (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  label               TEXT NOT NULL,
  username            TEXT NOT NULL,
  password_enc        TEXT,
  password_iv         TEXT,
  password_tag        TEXT,
  upi_id              TEXT NOT NULL,
  priority            INTEGER NOT NULL DEFAULT 100,
  is_backup           INTEGER NOT NULL DEFAULT 0,
  assigned_worker_id  TEXT,
  proxy_url           TEXT,
  notes               TEXT,
  created_at          TEXT NOT NULL,
  UNIQUE(run_id, username)
);

CREATE TABLE IF NOT EXISTS customers (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  login_id            TEXT REFERENCES logins(id) ON DELETE SET NULL,
  slot_order          INTEGER CHECK(slot_order IS NULL OR (slot_order BETWEEN 1 AND 4)),
  full_name           TEXT NOT NULL,
  age                 INTEGER NOT NULL CHECK(age BETWEEN 1 AND 120),
  gender              TEXT NOT NULL,
  id_type             TEXT NOT NULL,
  id_number_enc       TEXT,
  id_number_iv        TEXT,
  id_number_tag       TEXT,
  id_number_masked    TEXT NOT NULL DEFAULT '',
  id_number_hash      TEXT NOT NULL,
  phone               TEXT,
  extra_fields_json   TEXT NOT NULL DEFAULT '{}',
  created_at          TEXT NOT NULL,
  UNIQUE(run_id, id_number_hash)
);

CREATE TABLE IF NOT EXISTS session_runs (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  login_id            TEXT NOT NULL REFERENCES logins(id) ON DELETE CASCADE,
  worker_id           TEXT,
  shard_id            INTEGER,
  state               TEXT NOT NULL DEFAULT 'QUEUED',
  attempt_count       INTEGER NOT NULL DEFAULT 0,
  staged_at           TEXT,
  armed_at            TEXT,
  t_unlock_ms         INTEGER,
  t_continue_ms       INTEGER,
  t_payment_page_ms   INTEGER,
  t_provider_ms       INTEGER,
  t_upi_sent_ms       INTEGER,
  upi_submitted_flag  INTEGER NOT NULL DEFAULT 0,
  error_code          TEXT,
  error_message       TEXT,
  updated_at          TEXT NOT NULL,
  UNIQUE(run_id, login_id)
);

CREATE TABLE IF NOT EXISTS workers (
  id                  TEXT PRIMARY KEY,
  hostname            TEXT NOT NULL,
  ip_address          TEXT,
  shards_count        INTEGER NOT NULL,
  contexts_per_shard  INTEGER NOT NULL,
  status              TEXT NOT NULL,
  ram_free_mb         INTEGER,
  cpu_load_pct        REAL,
  last_heartbeat_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS run_logs (
  id                  TEXT PRIMARY KEY,
  run_id              TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  session_run_id      TEXT,
  login_label         TEXT,
  worker_id           TEXT,
  shard_id            INTEGER,
  level               TEXT NOT NULL,
  stage               TEXT NOT NULL,
  code                TEXT,
  source              TEXT,
  url                 TEXT,
  selector            TEXT,
  stack               TEXT,
  message             TEXT NOT NULL,
  created_at          TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_logins_run_priority ON logins(run_id, is_backup, priority);
CREATE INDEX IF NOT EXISTS idx_customers_run_login ON customers(run_id, login_id, slot_order);
CREATE INDEX IF NOT EXISTS idx_sessions_run_state ON session_runs(run_id, state);
CREATE INDEX IF NOT EXISTS idx_run_logs_run_created ON run_logs(run_id, created_at DESC);

CREATE TRIGGER IF NOT EXISTS trg_customers_max_4_insert
BEFORE INSERT ON customers
WHEN NEW.login_id IS NOT NULL
BEGIN
  SELECT CASE
    WHEN (SELECT COUNT(*) FROM customers WHERE login_id = NEW.login_id) >= 4
    THEN RAISE(ABORT, 'MAX_4_CUSTOMERS_PER_LOGIN')
  END;
END;

CREATE TRIGGER IF NOT EXISTS trg_customers_max_4_update
BEFORE UPDATE OF login_id ON customers
WHEN NEW.login_id IS NOT NULL AND (OLD.login_id IS NULL OR NEW.login_id != OLD.login_id)
BEGIN
  SELECT CASE
    WHEN (SELECT COUNT(*) FROM customers WHERE login_id = NEW.login_id) >= 4
    THEN RAISE(ABORT, 'MAX_4_CUSTOMERS_PER_LOGIN')
  END;
END;
`;

export function openDatabase(dbPath: string): DatabaseSync {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(SCHEMA_SQL);
  // Idempotent migration for existing local DBs created prior to structured error columns
  const cols = toPlainRows<{ name: string }>(db.prepare('PRAGMA table_info(run_logs)').all()).map(
    (c) => c.name
  );
  for (const col of ['source', 'url', 'selector', 'stack']) {
    if (!cols.includes(col)) {
      db.exec(`ALTER TABLE run_logs ADD COLUMN ${col} TEXT`);
    }
  }
  return db;
}

const txDepthMap = new WeakMap<DatabaseSync, number>();

export function withTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const depth = txDepthMap.get(db) ?? 0;
  const savepoint = `sp_${depth}`;
  txDepthMap.set(db, depth + 1);

  if (depth === 0) {
    db.exec('BEGIN IMMEDIATE');
  } else {
    db.exec(`SAVEPOINT ${savepoint}`);
  }

  try {
    const result = fn();
    if (depth === 0) {
      db.exec('COMMIT');
    } else {
      db.exec(`RELEASE SAVEPOINT ${savepoint}`);
    }
    return result;
  } catch (err) {
    try {
      if (depth === 0) {
        db.exec('ROLLBACK');
      } else {
        db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint}`);
      }
    } catch {
      // ignore rollback errors if connection already rolled back
    }
    throw err;
  } finally {
    if (depth === 0) {
      txDepthMap.delete(db);
    } else {
      txDepthMap.set(db, depth);
    }
  }
}

export function toPlainRow<T extends Record<string, unknown>>(row: unknown): T | undefined {
  if (!row || typeof row !== 'object') return undefined;
  return { ...(row as Record<string, unknown>) } as T;
}

export function toPlainRows<T extends Record<string, unknown>>(rows: unknown[]): T[] {
  return rows.map((r) => ({ ...(r as Record<string, unknown>) }) as T);
}
