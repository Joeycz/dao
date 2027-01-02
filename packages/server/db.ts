import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AuditEvent } from '../shared/protocol.ts'

export const SCHEMA_VERSION = 16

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

  if (tables.has('jobs')) {
    const legacy = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'jobs_legacy_v0'").get()
    if (legacy) db.exec('DROP TABLE jobs_legacy_v0;')
  }
}

function migrateToV2(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS providers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      model TEXT NOT NULL,
      api_key_enc TEXT NOT NULL,
      key_hint TEXT NOT NULL,
      roles_json TEXT NOT NULL,
      priority INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_providers_order ON providers(enabled, priority, created_at);

    CREATE TABLE IF NOT EXISTS job_usage (
      job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
      provider_id TEXT,
      model TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS compactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      after_job_seq INTEGER NOT NULL,
      summary TEXT NOT NULL,
      archive_file TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_compactions_seq ON compactions(after_job_seq);
  `)

  const memCols = new Set(
    (db.prepare('PRAGMA table_info(memory_entries)').all() as { name: string }[]).map(r => r.name),
  )
  if (!memCols.has('category')) {
    db.exec("ALTER TABLE memory_entries ADD COLUMN category TEXT NOT NULL DEFAULT 'general';")
  }
  if (!memCols.has('deleted_at')) {
    db.exec('ALTER TABLE memory_entries ADD COLUMN deleted_at INTEGER;')
  }
}

function migrateToV3(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS secrets (
      name TEXT PRIMARY KEY,
      level TEXT NOT NULL CHECK (level IN ('auto', 'ask', 'never')),
      value_enc TEXT NOT NULL,
      key_hint TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      transport TEXT NOT NULL CHECK (transport IN ('stdio', 'http')),
      config_json TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('auto', 'ask', 'never')),
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      cron_expr TEXT NOT NULL,
      gate_command TEXT,
      prompt TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_run_at INTEGER,
      last_status TEXT,
      last_gate_skipped INTEGER NOT NULL DEFAULT 0,
      next_run_at INTEGER,
      updated_at INTEGER NOT NULL
    );
  `)
}

function migrateToV4(db: DatabaseSync) {
  const jobCols = new Set(
    (db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(r => r.name),
  )
  if (!jobCols.has('requested_provider_id')) {
    db.exec('ALTER TABLE jobs ADD COLUMN requested_provider_id TEXT;')
  }
  if (!jobCols.has('allow_failover')) {
    db.exec('ALTER TABLE jobs ADD COLUMN allow_failover INTEGER NOT NULL DEFAULT 1;')
  }
  if (!jobCols.has('execution_mode')) {
    db.exec('ALTER TABLE jobs ADD COLUMN execution_mode TEXT;')
  }

  const provCols = new Set(
    (db.prepare('PRAGMA table_info(providers)').all() as { name: string }[]).map(r => r.name),
  )
  if (!provCols.has('locality')) {
    db.exec("ALTER TABLE providers ADD COLUMN locality TEXT NOT NULL DEFAULT 'external';")
    // Backfill private locality for existing local/RFC1918/internal providers.
    const rows = db.prepare('SELECT id, base_url FROM providers').all() as { id: string; base_url: string }[]
    const upd = db.prepare("UPDATE providers SET locality = 'private' WHERE id = ?")
    for (const row of rows) {
      try {
        const host = new URL(row.base_url).hostname.toLowerCase().replace(/^\[|\]$/g, '')
        if (
          host === 'localhost'
          || host === '127.0.0.1'
          || host === '::1'
          || host.startsWith('10.')
          || host.startsWith('192.168.')
          || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
          || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)
          || host.endsWith('.local')
          || host.endsWith('.internal')
        ) {
          upd.run(row.id)
        }
      } catch { /* ignore invalid URL */ }
    }
  }

  const artCols = new Set(
    (db.prepare('PRAGMA table_info(artifacts)').all() as { name: string }[]).map(r => r.name),
  )
  if (!artCols.has('filename')) {
    db.exec('ALTER TABLE artifacts ADD COLUMN filename TEXT;')
  }
  if (!artCols.has('title')) {
    db.exec('ALTER TABLE artifacts ADD COLUMN title TEXT;')
  }
  if (!artCols.has('kind')) {
    db.exec("ALTER TABLE artifacts ADD COLUMN kind TEXT NOT NULL DEFAULT 'general';")
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS job_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      attempt INTEGER NOT NULL,
      provider_id TEXT,
      model TEXT,
      status TEXT NOT NULL,
      error_category TEXT,
      error_detail TEXT,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_job_attempts_job ON job_attempts(job_id, attempt);

    CREATE TABLE IF NOT EXISTS push_tokens (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      platform TEXT NOT NULL CHECK (platform IN ('ios', 'android', 'harmonyos', 'web')),
      token TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `)
}

function migrateToV5(db: DatabaseSync) {
  const provCols = new Set(
    (db.prepare('PRAGMA table_info(providers)').all() as { name: string }[]).map(r => r.name),
  )
  if (!provCols.has('api')) {
    db.exec("ALTER TABLE providers ADD COLUMN api TEXT NOT NULL DEFAULT 'openai-completions';")
  }
}

function migrateToV6(db: DatabaseSync) {
  const schedCols = new Set(
    (db.prepare('PRAGMA table_info(schedules)').all() as { name: string }[]).map(r => r.name),
  )
  if (!schedCols.has('kind')) {
    db.exec("ALTER TABLE schedules ADD COLUMN kind TEXT NOT NULL DEFAULT 'cron';")
  }
  if (!schedCols.has('run_at')) {
    db.exec('ALTER TABLE schedules ADD COLUMN run_at INTEGER;')
  }
  if (!schedCols.has('time_zone')) {
    db.exec('ALTER TABLE schedules ADD COLUMN time_zone TEXT;')
  }
  if (!schedCols.has('misfire_policy')) {
    db.exec("ALTER TABLE schedules ADD COLUMN misfire_policy TEXT NOT NULL DEFAULT 'run_once';")
  }
  if (!schedCols.has('consecutive_failures')) {
    db.exec('ALTER TABLE schedules ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;')
  }
  if (!schedCols.has('paused_reason')) {
    db.exec('ALTER TABLE schedules ADD COLUMN paused_reason TEXT;')
  }
  if (!schedCols.has('running_job_id')) {
    db.exec('ALTER TABLE schedules ADD COLUMN running_job_id TEXT;')
  }
  if (!schedCols.has('last_scheduled_for')) {
    db.exec('ALTER TABLE schedules ADD COLUMN last_scheduled_for INTEGER;')
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS schedule_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      schedule_id TEXT NOT NULL REFERENCES schedules(id) ON DELETE CASCADE,
      scheduled_for INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      trigger TEXT NOT NULL CHECK (trigger IN ('scheduled', 'manual')),
      status TEXT NOT NULL,
      job_id TEXT,
      error TEXT,
      UNIQUE(schedule_id, scheduled_for)
    );
    CREATE INDEX IF NOT EXISTS idx_schedule_runs_sched ON schedule_runs(schedule_id, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_schedule_runs_job ON schedule_runs(job_id);
  `)
}

function migrateToV7(db: DatabaseSync) {
  const jobCols = new Set(
    (db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(r => r.name),
  )
  if (!jobCols.has('thinking')) {
    db.exec("ALTER TABLE jobs ADD COLUMN thinking TEXT NOT NULL DEFAULT '';")
  }
}

function migrateToV8(db: DatabaseSync) {
  const schedCols = new Set(
    (db.prepare('PRAGMA table_info(schedules)').all() as { name: string }[]).map(r => r.name),
  )
  if (!schedCols.has('gate_approved_hash')) {
    db.exec('ALTER TABLE schedules ADD COLUMN gate_approved_hash TEXT;')
  }
  const jobCols = new Set(
    (db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(r => r.name),
  )
  if (!jobCols.has('time_zone')) {
    db.exec('ALTER TABLE jobs ADD COLUMN time_zone TEXT;')
  }
}

function migrateToV9(db: DatabaseSync) {
  const artCols = new Set(
    (db.prepare('PRAGMA table_info(artifacts)').all() as { name: string }[]).map(r => r.name),
  )
  if (!artCols.has('meta_json')) {
    db.exec('ALTER TABLE artifacts ADD COLUMN meta_json TEXT;')
  }
}

function migrateToV10(db: DatabaseSync) {
  const jobCols = new Set(
    (db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(r => r.name),
  )
  if (!jobCols.has('source')) {
    db.exec("ALTER TABLE jobs ADD COLUMN source TEXT NOT NULL DEFAULT 'user';")
  }
  if (!jobCols.has('schedule_id')) {
    db.exec('ALTER TABLE jobs ADD COLUMN schedule_id TEXT;')
  }
  if (!jobCols.has('schedule_name')) {
    db.exec('ALTER TABLE jobs ADD COLUMN schedule_name TEXT;')
  }

  // Authoritative backfill 1: active schedule_runs ledger joined with schedules.
  db.exec(`
    UPDATE jobs
    SET
      source = 'schedule',
      schedule_id = (
        SELECT r.schedule_id FROM schedule_runs r
        WHERE r.job_id = jobs.id
        ORDER BY r.started_at DESC LIMIT 1
      ),
      schedule_name = (
        SELECT s.name FROM schedule_runs r
        JOIN schedules s ON s.id = r.schedule_id
        WHERE r.job_id = jobs.id
        ORDER BY r.started_at DESC LIMIT 1
      )
    WHERE EXISTS (SELECT 1 FROM schedule_runs r WHERE r.job_id = jobs.id);
  `)

  // Authoritative backfill 2: audit_events preserves schedule.triggered snapshots even if the schedule was later deleted.
  const auditRows = db.prepare(`
    SELECT job_id, detail_json FROM audit_events
    WHERE event_type = 'schedule.triggered' AND job_id IS NOT NULL
    ORDER BY id DESC
  `).all() as Array<{ job_id: string; detail_json: string }>
  const updateFromAudit = db.prepare(`
    UPDATE jobs
    SET
      source = 'schedule',
      schedule_id = COALESCE(schedule_id, ?),
      schedule_name = COALESCE(schedule_name, ?)
    WHERE id = ? AND (source != 'schedule' OR schedule_name IS NULL)
  `)
  for (const row of auditRows) {
    try {
      const detail = JSON.parse(row.detail_json) as { id?: unknown; name?: unknown }
      const sid = typeof detail.id === 'string' && detail.id ? detail.id : null
      const sname = typeof detail.name === 'string' && detail.name ? detail.name : null
      updateFromAudit.run(sid, sname, row.job_id)
    } catch {
      updateFromAudit.run(null, null, row.job_id)
    }
  }
}

function migrateToV11(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY,
      filename TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      sha256 TEXT NOT NULL,
      workspace_path TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_uploads_created ON uploads(created_at DESC);
  `)

  const jobCols = new Set(
    (db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(r => r.name),
  )
  if (!jobCols.has('attachments_json')) {
    db.exec('ALTER TABLE jobs ADD COLUMN attachments_json TEXT;')
  }

  const provCols = new Set(
    (db.prepare('PRAGMA table_info(providers)').all() as { name: string }[]).map(r => r.name),
  )
  if (!provCols.has('auth_type')) {
    db.exec("ALTER TABLE providers ADD COLUMN auth_type TEXT NOT NULL DEFAULT 'api_key';")
  }
  if (!provCols.has('oauth_provider')) {
    db.exec('ALTER TABLE providers ADD COLUMN oauth_provider TEXT;')
  }
  if (!provCols.has('oauth_cred_enc')) {
    db.exec('ALTER TABLE providers ADD COLUMN oauth_cred_enc TEXT;')
  }
  if (!provCols.has('account_hint')) {
    db.exec('ALTER TABLE providers ADD COLUMN account_hint TEXT;')
  }
}

function migrateToV12(db: DatabaseSync) {
  const usageCols = new Set(
    (db.prepare('PRAGMA table_info(job_usage)').all() as { name: string }[]).map(r => r.name),
  )
  if (!usageCols.has('cache_read_tokens')) {
    db.exec('ALTER TABLE job_usage ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0;')
  }
  if (!usageCols.has('cache_write_tokens')) {
    db.exec('ALTER TABLE job_usage ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0;')
  }
  if (!usageCols.has('reasoning_tokens')) {
    db.exec('ALTER TABLE job_usage ADD COLUMN reasoning_tokens INTEGER;')
  }
  if (!usageCols.has('request_count')) {
    db.exec('ALTER TABLE job_usage ADD COLUMN request_count INTEGER NOT NULL DEFAULT 0;')
  }
  if (!usageCols.has('compaction_count')) {
    db.exec('ALTER TABLE job_usage ADD COLUMN compaction_count INTEGER NOT NULL DEFAULT 0;')
  }

  const attemptCols = new Set(
    (db.prepare('PRAGMA table_info(job_attempts)').all() as { name: string }[]).map(r => r.name),
  )
  if (!attemptCols.has('cache_read_tokens')) {
    db.exec('ALTER TABLE job_attempts ADD COLUMN cache_read_tokens INTEGER NOT NULL DEFAULT 0;')
  }
  if (!attemptCols.has('cache_write_tokens')) {
    db.exec('ALTER TABLE job_attempts ADD COLUMN cache_write_tokens INTEGER NOT NULL DEFAULT 0;')
  }
  if (!attemptCols.has('reasoning_tokens')) {
    db.exec('ALTER TABLE job_attempts ADD COLUMN reasoning_tokens INTEGER;')
  }
}

function migrateToV13(db: DatabaseSync) {
  const memCols = new Set(
    (db.prepare('PRAGMA table_info(memory_entries)').all() as { name: string }[]).map(r => r.name),
  )
  if (!memCols.has('locality')) {
    db.exec("ALTER TABLE memory_entries ADD COLUMN locality TEXT NOT NULL DEFAULT 'external';")
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_memory_entries_locality ON memory_entries(deleted_at, locality, category, updated_at);')
}

function migrateToV14(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS connectors (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      read_level TEXT NOT NULL CHECK (read_level IN ('auto', 'ask', 'never')) DEFAULT 'auto',
      write_level TEXT NOT NULL CHECK (write_level IN ('auto', 'ask', 'never')) DEFAULT 'ask',
      config_json TEXT NOT NULL DEFAULT '{}',
      secret_enc TEXT NOT NULL DEFAULT '',
      key_hint TEXT NOT NULL DEFAULT '',
      account_login TEXT,
      account_name TEXT,
      scopes_json TEXT NOT NULL DEFAULT '[]',
      last_checked_at INTEGER,
      last_status TEXT,
      last_error TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS connector_triggers (
      id TEXT PRIMARY KEY,
      connector_id TEXT NOT NULL REFERENCES connectors(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      event_kind TEXT NOT NULL,
      repo TEXT NOT NULL,
      filter_json TEXT NOT NULL DEFAULT '{}',
      prompt TEXT NOT NULL,
      poll_interval_sec INTEGER NOT NULL DEFAULT 300,
      enabled INTEGER NOT NULL DEFAULT 1,
      etag TEXT,
      cursor_json TEXT NOT NULL DEFAULT '{}',
      last_polled_at INTEGER,
      last_triggered_at INTEGER,
      last_error TEXT,
      consecutive_errors INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_connector_triggers_conn ON connector_triggers(connector_id, enabled);
  `)
}

function migrateToV15(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_rules (
      id TEXT PRIMARY KEY,
      scope_key TEXT NOT NULL UNIQUE,
      kind TEXT NOT NULL,
      label TEXT NOT NULL,
      allow_in_schedules INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_approval_rules_created ON approval_rules(created_at DESC);
  `)

  const appCols = new Set(
    (db.prepare('PRAGMA table_info(approvals)').all() as { name: string }[]).map(r => r.name),
  )
  if (!appCols.has('always_allow_scope')) {
    db.exec('ALTER TABLE approvals ADD COLUMN always_allow_scope TEXT;')
  }
  if (!appCols.has('always_allow_label')) {
    db.exec('ALTER TABLE approvals ADD COLUMN always_allow_label TEXT;')
  }
  if (!appCols.has('always_allow_schedules')) {
    db.exec('ALTER TABLE approvals ADD COLUMN always_allow_schedules INTEGER NOT NULL DEFAULT 0;')
  }
}

function migrateToV16(db: DatabaseSync) {
  const jobCols = new Set(
    (db.prepare('PRAGMA table_info(jobs)').all() as { name: string }[]).map(r => r.name),
  )
  if (!jobCols.has('effective_prompt')) {
    db.exec('ALTER TABLE jobs ADD COLUMN effective_prompt TEXT;')
  }
  if (!jobCols.has('superseded_by_job_id')) {
    db.exec('ALTER TABLE jobs ADD COLUMN superseded_by_job_id TEXT;')
  }
  if (!jobCols.has('merged_from_job_id')) {
    db.exec('ALTER TABLE jobs ADD COLUMN merged_from_job_id TEXT;')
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
  if (currentVersion < SCHEMA_VERSION) {
    db.exec('BEGIN IMMEDIATE')
    try {
      if (currentVersion < 1) migrateToV1(db)
      if (currentVersion < 2) migrateToV2(db)
      if (currentVersion < 3) migrateToV3(db)
      if (currentVersion < 4) migrateToV4(db)
      if (currentVersion < 5) migrateToV5(db)
      if (currentVersion < 6) migrateToV6(db)
      if (currentVersion < 7) migrateToV7(db)
      if (currentVersion < 8) migrateToV8(db)
      if (currentVersion < 9) migrateToV9(db)
      if (currentVersion < 10) migrateToV10(db)
      if (currentVersion < 11) migrateToV11(db)
      if (currentVersion < 12) migrateToV12(db)
      if (currentVersion < 13) migrateToV13(db)
      if (currentVersion < 14) migrateToV14(db)
      if (currentVersion < 15) migrateToV15(db)
      if (currentVersion < 16) migrateToV16(db)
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
