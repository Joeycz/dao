import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  AccessLevel,
  ConnectorEntry,
  ConnectorKind,
  ConnectorTriggerEntry,
  ConnectorTriggerFilter,
  GitHubConnectorConfig,
  GitHubTriggerEventKind,
} from '../../shared/protocol.ts'
import { recordAudit } from '../db.ts'
import { assertSafeOutboundUrl } from '../net-guard.ts'

export const DEFAULT_GITHUB_API_BASE = 'https://api.github.com'
export const DEFAULT_GITHUB_GIT_BASE = 'https://github.com'

const REPO_SEGMENT_RE = /^[A-Za-z0-9_.-]{1,100}$/
const CONNECTOR_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/

interface ConnectorRow {
  id: string
  kind: ConnectorKind
  name: string
  enabled: number
  read_level: AccessLevel
  write_level: AccessLevel
  config_json: string
  secret_enc: string
  key_hint: string
  account_login: string | null
  account_name: string | null
  scopes_json: string
  last_checked_at: number | null
  last_status: 'ok' | 'error' | null
  last_error: string | null
  updated_at: number
}

export interface ConnectorTriggerRow {
  id: string
  connector_id: string
  name: string
  event_kind: GitHubTriggerEventKind
  repo: string
  filter_json: string
  prompt: string
  poll_interval_sec: number
  enabled: number
  etag: string | null
  cursor_json: string
  last_polled_at: number | null
  last_triggered_at: number | null
  last_error: string | null
  consecutive_errors: number
  updated_at: number
}

export interface TriggerCursor {
  seeded?: boolean
  seenIds?: string[]
}

function maskToken(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length <= 8) return '****'
  if (trimmed.startsWith('github_pat_') && trimmed.length > 18) {
    return `github_pat_••••${trimmed.slice(-4)}`
  }
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`
}

export function normalizeRepoName(raw: string): string {
  const trimmed = raw.trim().replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
  const parts = trimmed.split('/')
  if (parts.length !== 2) {
    throw new Error(`仓库名称格式必须为 owner/repo（收到：${raw}）`)
  }
  const [owner, repo] = parts as [string, string]
  if (!REPO_SEGMENT_RE.test(owner) || !REPO_SEGMENT_RE.test(repo) || owner === '.' || owner === '..' || repo === '.' || repo === '..') {
    throw new Error(`仓库名称包含非法字符：${raw}`)
  }
  return `${owner}/${repo}`
}

export function parseAllowedRepos(raw: string[] | string | undefined): string[] {
  if (!raw) return []
  const items = Array.isArray(raw) ? raw : raw.split(/[\n,;]+/)
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of items) {
    const trimmed = item.trim()
    if (!trimmed) continue
    const norm = normalizeRepoName(trimmed)
    const lower = norm.toLowerCase()
    if (!seen.has(lower)) {
      seen.add(lower)
      out.push(norm)
    }
  }
  return out
}

export function isRepoAllowed(config: GitHubConnectorConfig, repo: string): boolean {
  const allowed = config.allowedRepos ?? []
  if (allowed.length === 0) return true
  const norm = normalizeRepoName(repo).toLowerCase()
  return allowed.some(r => r.toLowerCase() === norm)
}

function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback
  try {
    return JSON.parse(raw) as T
  } catch {
    return fallback
  }
}

export function createConnectorStore(
  db: DatabaseSync,
  sessionSecret: string,
  options: { allowPrivateHttp?: boolean } = {},
) {
  const allowPrivateHttp = options.allowPrivateHttp === true
  const keyMaterial = /^[0-9a-f]+$/i.test(sessionSecret) && sessionSecret.length % 2 === 0
    ? Buffer.from(sessionSecret, 'hex')
    : Buffer.from(sessionSecret, 'utf8')
  const encKey = Buffer.from(
    hkdfSync('sha256', keyMaterial, Buffer.from('dao-connectors-v1'), Buffer.from('aes-256-gcm'), 32),
  )

  function encrypt(plaintext: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', encKey, iv)
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([iv, tag, ciphertext]).toString('base64')
  }

  function decrypt(encoded: string): string {
    if (!encoded) return ''
    const buf = Buffer.from(encoded, 'base64')
    if (buf.length < 28) throw new Error('corrupted-connector-secret')
    const iv = buf.subarray(0, 12)
    const tag = buf.subarray(12, 28)
    const ciphertext = buf.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', encKey, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  }

  function rowToEntry(row: ConnectorRow): ConnectorEntry {
    const config = parseJsonSafe<GitHubConnectorConfig>(row.config_json, {})
    const scopes = parseJsonSafe<string[]>(row.scopes_json, [])
    return {
      id: row.id,
      kind: row.kind,
      name: row.name,
      enabled: row.enabled === 1,
      readLevel: row.read_level,
      writeLevel: row.write_level,
      hasSecret: !!row.secret_enc,
      keyHint: row.key_hint,
      accountLogin: row.account_login,
      accountName: row.account_name,
      scopes,
      config,
      lastCheckedAt: row.last_checked_at,
      lastStatus: row.last_status,
      lastError: row.last_error,
      updatedAt: row.updated_at,
    }
  }

  function triggerRowToEntry(row: ConnectorTriggerRow): ConnectorTriggerEntry {
    return {
      id: row.id,
      connectorId: row.connector_id,
      name: row.name,
      eventKind: row.event_kind,
      repo: row.repo,
      filter: parseJsonSafe<ConnectorTriggerFilter>(row.filter_json, {}),
      prompt: row.prompt,
      pollIntervalSec: row.poll_interval_sec,
      enabled: row.enabled === 1,
      lastPolledAt: row.last_polled_at,
      lastTriggeredAt: row.last_triggered_at,
      lastError: row.last_error,
      consecutiveErrors: row.consecutive_errors,
      updatedAt: row.updated_at,
    }
  }

  function list(): ConnectorEntry[] {
    const rows = db.prepare('SELECT * FROM connectors ORDER BY updated_at ASC').all() as unknown as ConnectorRow[]
    return rows.map(rowToEntry)
  }

  function get(id: string): ConnectorEntry | null {
    const row = db.prepare('SELECT * FROM connectors WHERE id = ?').get(id) as unknown as ConnectorRow | undefined
    return row ? rowToEntry(row) : null
  }

  function getEnabledByKind(kind: ConnectorKind): ConnectorEntry | null {
    const row = db.prepare(
      'SELECT * FROM connectors WHERE kind = ? AND enabled = 1 AND secret_enc != \'\' ORDER BY updated_at DESC LIMIT 1',
    ).get(kind) as unknown as ConnectorRow | undefined
    return row ? rowToEntry(row) : null
  }

  function getSecret(id: string): string | null {
    const row = db.prepare('SELECT secret_enc FROM connectors WHERE id = ?').get(id) as { secret_enc: string } | undefined
    if (!row || !row.secret_enc) return null
    try {
      return decrypt(row.secret_enc)
    } catch {
      return null
    }
  }

  function allSecretValues(): string[] {
    const rows = db.prepare("SELECT secret_enc FROM connectors WHERE secret_enc != ''").all() as { secret_enc: string }[]
    const values: string[] = []
    for (const r of rows) {
      try {
        const val = decrypt(r.secret_enc)
        if (val.length >= 6) values.push(val)
      } catch { /* ignore corrupted row */ }
    }
    return values
  }

  async function normalizeConfig(kind: ConnectorKind, raw: GitHubConnectorConfig | undefined): Promise<GitHubConnectorConfig> {
    if (kind !== 'github') return {}
    const out: GitHubConnectorConfig = {}
    if (raw?.apiBaseUrl && raw.apiBaseUrl.trim()) {
      const parsed = await assertSafeOutboundUrl(raw.apiBaseUrl.trim(), { allowPrivate: allowPrivateHttp })
      out.apiBaseUrl = parsed.href.replace(/\/+$/, '')
    }
    if (raw?.gitBaseUrl && raw.gitBaseUrl.trim()) {
      const trimmed = raw.gitBaseUrl.trim()
      if (/^file:\/\//i.test(trimmed) && allowPrivateHttp) {
        out.gitBaseUrl = trimmed.replace(/\/+$/, '')
      } else {
        const parsed = await assertSafeOutboundUrl(trimmed, { allowPrivate: allowPrivateHttp })
        out.gitBaseUrl = parsed.href.replace(/\/+$/, '')
      }
    }
    if (raw?.allowedRepos && raw.allowedRepos.length > 0) {
      out.allowedRepos = parseAllowedRepos(raw.allowedRepos)
    }
    if (raw?.defaultOwner && raw.defaultOwner.trim()) {
      const owner = raw.defaultOwner.trim()
      if (!REPO_SEGMENT_RE.test(owner)) throw new Error('默认 GitHub 用户名/组织名不合法')
      out.defaultOwner = owner
    }
    return out
  }

  async function upsert(input: {
    id?: string
    kind: ConnectorKind
    name?: string
    enabled?: boolean
    readLevel?: AccessLevel
    writeLevel?: AccessLevel
    token?: string
    config?: GitHubConnectorConfig
  }, actor = 'owner'): Promise<ConnectorEntry> {
    const id = (input.id?.trim().toLowerCase() || input.kind).trim()
    if (!CONNECTOR_ID_RE.test(id)) {
      throw new Error('连接器 ID 仅允许小写字母、数字、连字符与下划线')
    }
    const existing = db.prepare('SELECT * FROM connectors WHERE id = ?').get(id) as unknown as ConnectorRow | undefined
    const name = (input.name?.trim() || existing?.name || (input.kind === 'github' ? 'GitHub' : id)).slice(0, 64)
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 1)
    const readLevel: AccessLevel = input.readLevel ?? existing?.read_level ?? 'auto'
    const writeLevel: AccessLevel = input.writeLevel ?? existing?.write_level ?? 'ask'
    const prevConfig = existing ? parseJsonSafe<GitHubConnectorConfig>(existing.config_json, {}) : {}
    const mergedConfig = input.config !== undefined
      ? await normalizeConfig(input.kind, { ...prevConfig, ...input.config })
      : prevConfig

    let secretEnc = existing?.secret_enc ?? ''
    let keyHint = existing?.key_hint ?? ''
    if (input.token !== undefined && input.token.trim() !== '') {
      const cleanToken = input.token.trim()
      secretEnc = encrypt(cleanToken)
      keyHint = maskToken(cleanToken)
    }
    if (!secretEnc) {
      throw new Error('请填写 GitHub Personal Access Token')
    }

    const now = Date.now()
    db.prepare(`
      INSERT INTO connectors (
        id, kind, name, enabled, read_level, write_level, config_json,
        secret_enc, key_hint, account_login, account_name, scopes_json,
        last_checked_at, last_status, last_error, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        enabled = excluded.enabled,
        read_level = excluded.read_level,
        write_level = excluded.write_level,
        config_json = excluded.config_json,
        secret_enc = excluded.secret_enc,
        key_hint = excluded.key_hint,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.kind,
      name,
      enabled,
      readLevel,
      writeLevel,
      JSON.stringify(mergedConfig),
      secretEnc,
      keyHint,
      existing?.account_login ?? null,
      existing?.account_name ?? null,
      existing?.scopes_json ?? '[]',
      existing?.last_checked_at ?? null,
      existing?.last_status ?? null,
      existing?.last_error ?? null,
      now,
    )

    recordAudit(db, actor, 'connector.upserted', {
      id,
      kind: input.kind,
      enabled: enabled === 1,
      readLevel,
      writeLevel,
      allowedReposCount: mergedConfig.allowedRepos?.length ?? 0,
    })
    return get(id)!
  }

  function updateCheckStatus(id: string, info: {
    status: 'ok' | 'error'
    accountLogin?: string | null
    accountName?: string | null
    scopes?: string[]
    error?: string | null
  }): ConnectorEntry | null {
    const now = Date.now()
    const existing = db.prepare('SELECT * FROM connectors WHERE id = ?').get(id) as unknown as ConnectorRow | undefined
    if (!existing) return null
    const nextLogin = info.accountLogin !== undefined ? info.accountLogin : existing.account_login
    const nextName = info.accountName !== undefined ? info.accountName : existing.account_name
    const nextScopes = info.scopes !== undefined ? JSON.stringify(info.scopes) : existing.scopes_json
    const nextConfig = parseJsonSafe<GitHubConnectorConfig>(existing.config_json, {})
    if (!nextConfig.defaultOwner && nextLogin) {
      nextConfig.defaultOwner = nextLogin
    }
    db.prepare(`
      UPDATE connectors
      SET account_login = ?, account_name = ?, scopes_json = ?, config_json = ?,
          last_checked_at = ?, last_status = ?, last_error = ?, updated_at = ?
      WHERE id = ?
    `).run(
      nextLogin,
      nextName,
      nextScopes,
      JSON.stringify(nextConfig),
      now,
      info.status,
      info.error ? info.error.slice(0, 300) : null,
      now,
      id,
    )
    return get(id)
  }

  function setEnabled(id: string, enabled: boolean, actor = 'owner'): ConnectorEntry | null {
    const existing = get(id)
    if (!existing) return null
    db.prepare('UPDATE connectors SET enabled = ?, updated_at = ? WHERE id = ?').run(enabled ? 1 : 0, Date.now(), id)
    recordAudit(db, actor, 'connector.toggled', { id, enabled })
    return get(id)
  }

  function remove(id: string, actor = 'owner'): boolean {
    const res = db.prepare('DELETE FROM connectors WHERE id = ?').run(id)
    if (res.changes > 0) {
      recordAudit(db, actor, 'connector.deleted', { id })
      return true
    }
    return false
  }

  // --- Triggers CRUD ---

  function listTriggers(connectorId?: string): ConnectorTriggerEntry[] {
    const rows = connectorId
      ? (db.prepare('SELECT * FROM connector_triggers WHERE connector_id = ? ORDER BY updated_at DESC').all(connectorId) as unknown as ConnectorTriggerRow[])
      : (db.prepare('SELECT * FROM connector_triggers ORDER BY updated_at DESC').all() as unknown as ConnectorTriggerRow[])
    return rows.map(triggerRowToEntry)
  }

  function listRawEnabledTriggers(): ConnectorTriggerRow[] {
    return db.prepare(`
      SELECT t.* FROM connector_triggers t
      JOIN connectors c ON c.id = t.connector_id
      WHERE t.enabled = 1 AND c.enabled = 1 AND c.secret_enc != ''
      ORDER BY t.updated_at ASC
    `).all() as unknown as ConnectorTriggerRow[]
  }

  function getRawTrigger(id: string): ConnectorTriggerRow | null {
    return (db.prepare('SELECT * FROM connector_triggers WHERE id = ?').get(id) as unknown as ConnectorTriggerRow | undefined) ?? null
  }

  function getTrigger(id: string): ConnectorTriggerEntry | null {
    const row = getRawTrigger(id)
    return row ? triggerRowToEntry(row) : null
  }

  function upsertTrigger(input: {
    id?: string
    connectorId: string
    name: string
    eventKind: GitHubTriggerEventKind
    repo: string
    filter?: ConnectorTriggerFilter
    prompt: string
    pollIntervalSec?: number
    enabled?: boolean
  }, actor = 'owner'): ConnectorTriggerEntry {
    const conn = get(input.connectorId)
    if (!conn) throw new Error('关联的连接器不存在')
    const repo = normalizeRepoName(input.repo)
    if (!isRepoAllowed(conn.config, repo)) {
      throw new Error(`仓库 ${repo} 不在当前连接器允许的仓库白名单内`)
    }
    const cleanFilter: ConnectorTriggerFilter = {}
    if (input.filter?.label?.trim()) cleanFilter.label = input.filter.label.trim().slice(0, 80)
    if (input.filter?.branch?.trim()) cleanFilter.branch = input.filter.branch.trim().slice(0, 120)
    if (input.filter?.workflowName?.trim()) cleanFilter.workflowName = input.filter.workflowName.trim().slice(0, 120)
    if (input.filter?.author?.trim()) cleanFilter.author = input.filter.author.trim().slice(0, 80)
    if (input.filter?.titleContains?.trim()) cleanFilter.titleContains = input.filter.titleContains.trim().slice(0, 120)
    if (input.eventKind === 'issue_labeled' && !cleanFilter.label) {
      throw new Error('「Issue 打标签」触发器必须指定标签名（如 dao-fix）')
    }

    const id = input.id?.trim() || randomUUID().slice(0, 12)
    const existing = getRawTrigger(id)
    const pollSec = Math.max(allowPrivateHttp ? 1 : 60, Math.min(86400, Math.floor(input.pollIntervalSec ?? existing?.poll_interval_sec ?? 300)))
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : (existing?.enabled ?? 1)
    const now = Date.now()
    const filterJson = JSON.stringify(cleanFilter)
    // Reset ETag/cursor if repo/eventKind/filter changed so we cleanly re-seed instead of firing stale diffs.
    const configChanged = existing && (existing.repo !== repo || existing.event_kind !== input.eventKind || existing.filter_json !== filterJson)

    db.prepare(`
      INSERT INTO connector_triggers (
        id, connector_id, name, event_kind, repo, filter_json, prompt,
        poll_interval_sec, enabled, etag, cursor_json,
        last_polled_at, last_triggered_at, last_error, consecutive_errors, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        event_kind = excluded.event_kind,
        repo = excluded.repo,
        filter_json = excluded.filter_json,
        prompt = excluded.prompt,
        poll_interval_sec = excluded.poll_interval_sec,
        enabled = excluded.enabled,
        etag = excluded.etag,
        cursor_json = excluded.cursor_json,
        last_error = excluded.last_error,
        consecutive_errors = excluded.consecutive_errors,
        updated_at = excluded.updated_at
    `).run(
      id,
      input.connectorId,
      input.name.trim().slice(0, 80),
      input.eventKind,
      repo,
      filterJson,
      input.prompt.trim().slice(0, 4000),
      pollSec,
      enabled,
      configChanged ? null : (existing?.etag ?? null),
      configChanged ? '{}' : (existing?.cursor_json ?? '{}'),
      existing?.last_polled_at ?? null,
      existing?.last_triggered_at ?? null,
      null,
      0,
      now,
    )
    recordAudit(db, actor, 'connector.trigger_upserted', { id, connectorId: input.connectorId, repo, eventKind: input.eventKind, enabled: enabled === 1 })
    return getTrigger(id)!
  }

  function setTriggerEnabled(id: string, enabled: boolean, actor = 'owner'): ConnectorTriggerEntry | null {
    const existing = getRawTrigger(id)
    if (!existing) return null
    db.prepare('UPDATE connector_triggers SET enabled = ?, consecutive_errors = CASE WHEN ? = 1 THEN 0 ELSE consecutive_errors END, last_error = CASE WHEN ? = 1 THEN NULL ELSE last_error END, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, enabled ? 1 : 0, enabled ? 1 : 0, Date.now(), id)
    recordAudit(db, actor, 'connector.trigger_toggled', { id, enabled })
    return getTrigger(id)
  }

  function removeTrigger(id: string, actor = 'owner'): boolean {
    const res = db.prepare('DELETE FROM connector_triggers WHERE id = ?').run(id)
    if (res.changes > 0) {
      recordAudit(db, actor, 'connector.trigger_deleted', { id })
      return true
    }
    return false
  }

  function updateTriggerPollState(id: string, patch: {
    etag?: string | null
    cursor?: TriggerCursor
    lastPolledAt?: number
    lastTriggeredAt?: number
    lastError?: string | null
    consecutiveErrors?: number
    enabled?: boolean
  }) {
    const row = getRawTrigger(id)
    if (!row) return
    db.prepare(`
      UPDATE connector_triggers
      SET etag = ?, cursor_json = ?, last_polled_at = ?, last_triggered_at = ?,
          last_error = ?, consecutive_errors = ?, enabled = ?, updated_at = ?
      WHERE id = ?
    `).run(
      patch.etag !== undefined ? patch.etag : row.etag,
      patch.cursor !== undefined ? JSON.stringify(patch.cursor) : row.cursor_json,
      patch.lastPolledAt !== undefined ? patch.lastPolledAt : row.last_polled_at,
      patch.lastTriggeredAt !== undefined ? patch.lastTriggeredAt : row.last_triggered_at,
      patch.lastError !== undefined ? (patch.lastError ? patch.lastError.slice(0, 300) : null) : row.last_error,
      patch.consecutiveErrors !== undefined ? patch.consecutiveErrors : row.consecutive_errors,
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : row.enabled,
      Date.now(),
      id,
    )
  }

  return {
    list,
    get,
    getEnabledByKind,
    getSecret,
    allSecretValues,
    upsert,
    updateCheckStatus,
    setEnabled,
    remove,
    listTriggers,
    listRawEnabledTriggers,
    getRawTrigger,
    getTrigger,
    upsertTrigger,
    setTriggerEnabled,
    removeTrigger,
    updateTriggerPollState,
  }
}

export type ConnectorStore = ReturnType<typeof createConnectorStore>
