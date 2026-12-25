import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AuditEvent } from '../shared/protocol.ts'

export const SCHEMA_VERSION = 1

function migrateToV1(db: DatabaseSync) {
  // Handle upgrade from pre-v1 prototype schema (single JSON blob jobs / minimal sessions).
  const tables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(r => r.name),
  )
  if (tables.has('jobs')) {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(r => r.name),
    )
    if (!cols.has('seq')) {
      db.exec('ALTER TABLE jobs RENAME TO jobs_legacy_v0;')
    }
  }
  if (tables.has('sessions')) {
    const cols = new Set(
      (db.prepare('PRAGMA table_info(sessions)').all() as { name: string }[]).map(r => r.name),
    )
    if (!cols.has('auth_type')) {
      db.exec('DROP TABLE sessions;')
    }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pairing_codes (
      code_hash TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_at INTEGER,
      revoked_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      auth_type TEXT NOT NULL CHECK (auth_type IN ('cookie', 'bearer')),
      device_name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_active ON sessions(revoked_at, expires_at);

    CREATE TABLE IF NOT EXISTS jobs (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL,
      output TEXT NOT NULL DEFAULT '',
      error TEXT,
      executor TEXT NOT NULL DEFAULT 'pi',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status, seq);

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      mime_type TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_artifacts_job ON artifacts(job_id);

    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      kind TEXT NOT NULL,
      title TEXT NOT NULL,
      target TEXT NOT NULL,
      summary TEXT NOT NULL,
      action_hash TEXT NOT NULL,
      artifact_id TEXT REFERENCES artifacts(id) ON DELETE SET NULL,
      decision TEXT,
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_approvals_job ON approvals(job_id, created_at);

    CREATE TABLE IF NOT EXISTS idempotency_keys (
      scope_key TEXT PRIMARY KEY,
      request_hash TEXT NOT NULL,
      status_code INTEGER NOT NULL,
      response_json TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_idempotency_exp ON idempotency_keys(expires_at);

    CREATE TABLE IF NOT EXISTS audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      actor TEXT NOT NULL,
      event_type TEXT NOT NULL,
      job_id TEXT,
      approval_id TEXT,
      detail_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_events(created_at DESC);

    CREATE TABLE IF NOT EXISTS memory_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT NOT NULL UNIQUE,
      content TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
      slug,
      content,
      tokenize = 'unicode61'
    );
  `)

  // Clean up legacy table if migrated.
  if (tables.has('jobs')) {
    const legacy = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jobs_legacy_v0'").get()
    if (legacy) db.exec('DROP TABLE jobs_legacy_v0;')
  }
}

export function openDatabase(dataDir: string): DatabaseSync {
  const db = new DatabaseSync(join(dataDir, 'dao.db'))
  // Standard WAL without locking_mode=EXCLUSIVE so online backup tools and CLI helpers work concurrently.
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
  `)

  const currentVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
  if (currentVersion > SCHEMA_VERSION) {
    db.close()
    throw new Error(`数据库版本 (${currentVersion}) 高于当前服务支持版本 (${SCHEMA_VERSION})`)
  }
  if (currentVersion < 1) {
    db.exec('BEGIN IMMEDIATE')
    try {
      migrateToV1(db)
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      db.close()
      throw err
    }
  }
  return db
}

export function recordAudit(
  db: DatabaseSync,
  actor: string,
  eventType: string,
  detail: Record<string, unknown> = {},
  refs: { jobId?: string | null; approvalId?: string | null } = {},
) {
  db.prepare(
    'INSERT INTO audit_events (actor, event_type, job_id, approval_id, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(actor, eventType, refs.jobId ?? null, refs.approvalId ?? null, JSON.stringify(detail), Date.now())
}

export function listAuditEvents(db: DatabaseSync, limit = 50): AuditEvent[] {
  const safeLimit = Math.max(1, Math.min(200, limit))
  const rows = db.prepare(
    'SELECT id, actor, event_type, job_id, approval_id, detail_json, created_at FROM audit_events ORDER BY id DESC LIMIT ?',
  ).all(safeLimit) as {
    id: number
    actor: string
    event_type: string
    job_id: string | null
    approval_id: string | null
    detail_json: string
    created_at: number
  }[]
  return rows.map(r => ({
    id: r.id,
    actor: r.actor,
    eventType: r.event_type,
    jobId: r.job_id,
    approvalId: r.approval_id,
    detail: JSON.parse(r.detail_json) as Record<string, unknown>,
    createdAt: r.created_at,
  }))
}
