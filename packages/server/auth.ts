import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { SessionInfo } from '../shared/protocol.ts'
import { recordAudit } from './db.ts'

export const SESSION_COOKIE_NAME = 'dao_session'
export const SESSION_TTL_SECONDS = 30 * 86400
const DEFAULT_PAIR_TTL_MS = 10 * 60 * 1000
const BOOTSTRAP_PAIR_TTL_MS = 24 * 60 * 60 * 1000

const sha256Hex = (value: string) => createHash('sha256').update(value).digest('hex')

export class AuthError extends Error {
  statusCode: number
  constructor(statusCode: number, message: string) {
    super(message)
    this.statusCode = statusCode
  }
}

interface RateBucket {
  attempts: number[]
  failures: number
  lockedUntil: number
}

export function createAuthService(db: DatabaseSync, dataDir: string, options: {
  rateWindowMs?: number
  maxAttemptsPerWindow?: number
  baseLockoutMs?: number
} = {}) {
  const rateWindowMs = options.rateWindowMs ?? 60_000
  const maxAttemptsPerWindow = options.maxAttemptsPerWindow ?? 5
  const baseLockoutMs = options.baseLockoutMs ?? 15_000
  const buckets = new Map<string, RateBucket>()

  const getMeta = db.prepare('SELECT value FROM meta WHERE key = ?')
  const setMeta = db.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)')

  function ensureMeta(key: string, generator: () => string): string {
    const existing = getMeta.get(key) as { value: string } | undefined
    if (existing) return existing.value
    const value = generator()
    setMeta.run(key, value)
    return (getMeta.get(key) as { value: string }).value
  }

  // Decoupled immutable instance_id and internal session_secret.
  const instanceId = ensureMeta('instance_id', () => randomUUID())
  const sessionSecret = ensureMeta('session_secret', () => randomBytes(32).toString('hex'))

  const sessionHash = (rawToken: string) =>
    createHmac('sha256', sessionSecret).update(rawToken).digest('hex')

  function issuePairingCode(label = 'new-device', ttlMs = DEFAULT_PAIR_TTL_MS): { code: string; expiresAt: number } {
    const now = Date.now()
    db.prepare('DELETE FROM pairing_codes WHERE expires_at <= ? OR used_at IS NOT NULL OR revoked_at IS NOT NULL').run(now)
    const code = randomBytes(24).toString('base64url')
    const expiresAt = now + ttlMs
    db.prepare(
      'INSERT INTO pairing_codes (code_hash, label, created_at, expires_at) VALUES (?, ?, ?, ?)',
    ).run(sha256Hex(code), label.slice(0, 64), now, expiresAt)
    recordAudit(db, 'system', 'pairing_code.issued', { label: label.slice(0, 64), expiresAt })
    return { code, expiresAt }
  }

  function ensureBootstrapCode(): string | null {
    const now = Date.now()
    const activeSessions = Number(
      (db.prepare('SELECT COUNT(*) AS count FROM sessions WHERE revoked_at IS NULL AND expires_at > ?').get(now) as { count: number }).count,
    )
    const activeCodes = Number(
      (db.prepare('SELECT COUNT(*) AS count FROM pairing_codes WHERE revoked_at IS NULL AND used_at IS NULL AND expires_at > ?').get(now) as { count: number }).count,
    )
    if (activeSessions > 0 || activeCodes > 0) return null
    const { code } = issuePairingCode('bootstrap', BOOTSTRAP_PAIR_TTL_MS)
    // Persist latest one-time bootstrap code for first-boot terminal / docker logs convenience.
    writeFileSync(join(dataDir, 'pairing-code'), code + '\n', { mode: 0o600 })
    return code
  }

  function checkRateLimit(callerKey: string, now: number) {
    let bucket = buckets.get(callerKey)
    if (!bucket) {
      bucket = { attempts: [], failures: 0, lockedUntil: 0 }
      buckets.set(callerKey, bucket)
    }
    if (bucket.lockedUntil > now) {
      recordAudit(db, callerKey, 'pair.rate_limited', { retryAfterMs: bucket.lockedUntil - now })
      throw new AuthError(429, '配对尝试过于频繁，请稍后再试')
    }
    bucket.attempts = bucket.attempts.filter(ts => now - ts < rateWindowMs)
    if (bucket.attempts.length >= maxAttemptsPerWindow) {
      bucket.lockedUntil = now + baseLockoutMs * Math.min(8, 2 ** Math.max(0, bucket.failures - 1))
      recordAudit(db, callerKey, 'pair.rate_limited', { windowAttempts: bucket.attempts.length })
      throw new AuthError(429, '配对尝试过于频繁，请稍后再试')
    }
    bucket.attempts.push(now)
    return bucket
  }

  function consumePairingCode(rawCode: string, now: number): boolean {
    const providedBuf = Buffer.from(sha256Hex(rawCode), 'hex')
    const candidates = db.prepare(
      'SELECT code_hash FROM pairing_codes WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ?',
    ).all(now) as { code_hash: string }[]

    let matchedHash: string | null = null
    for (const row of candidates) {
      const candidateBuf = Buffer.from(row.code_hash, 'hex')
      if (candidateBuf.length === providedBuf.length && timingSafeEqual(candidateBuf, providedBuf)) {
        matchedHash = row.code_hash
      }
    }
    if (!matchedHash) return false
    const result = db.prepare(
      'UPDATE pairing_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?',
    ).run(now, matchedHash, now)
    return result.changes === 1
  }

  function pair(input: {
    code: string
    callerKey: string
    deviceName?: string
    authType?: 'cookie' | 'bearer'
  }): { sessionId: string; rawToken: string; expiresAt: number } {
    const now = Date.now()
    const bucket = checkRateLimit(input.callerKey, now)

    if (!consumePairingCode(input.code, now)) {
      bucket.failures++
      if (bucket.failures >= maxAttemptsPerWindow) {
        bucket.lockedUntil = now + baseLockoutMs * Math.min(16, 2 ** (bucket.failures - maxAttemptsPerWindow))
      }
      recordAudit(db, input.callerKey, 'pair.failed', { failures: bucket.failures })
      throw new AuthError(401, '配对码无效或已过期')
    }

    bucket.failures = 0
    bucket.lockedUntil = 0
    const rawToken = randomBytes(32).toString('base64url')
    const id = sessionHash(rawToken)
    const expiresAt = now + SESSION_TTL_SECONDS * 1000
    const authType = input.authType ?? 'cookie'
    const deviceName = (input.deviceName?.trim() || '未命名设备').slice(0, 64)

    db.prepare('DELETE FROM sessions WHERE expires_at <= ?').run(now)
    db.prepare(
      'INSERT INTO sessions (id, auth_type, device_name, created_at, last_seen_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(id, authType, deviceName, now, now, expiresAt)

    recordAudit(db, input.callerKey, 'pair.succeeded', { sessionId: id.slice(0, 12), authType, deviceName })
    return { sessionId: id, rawToken, expiresAt }
  }

  function authenticate(rawToken: string | undefined): { id: string; expiresAt: number; authType: 'cookie' | 'bearer'; deviceName: string } | null {
    if (!rawToken) return null
    const id = sessionHash(rawToken)
    const now = Date.now()
    const row = db.prepare(
      'SELECT id, auth_type, device_name, last_seen_at, expires_at FROM sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?',
    ).get(id, now) as {
      id: string
      auth_type: 'cookie' | 'bearer'
      device_name: string
      last_seen_at: number
      expires_at: number
    } | undefined
    if (!row) return null
    if (now - row.last_seen_at >= 60_000) {
      db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?').run(now, id)
    }
    return { id: row.id, expiresAt: row.expires_at, authType: row.auth_type, deviceName: row.device_name }
  }

  function isSessionActive(sessionId: string): boolean {
    if (!sessionId) return false
    const now = Date.now()
    const row = db.prepare(
      'SELECT 1 AS ok FROM sessions WHERE id = ? AND revoked_at IS NULL AND expires_at > ?',
    ).get(sessionId, now) as { ok: number } | undefined
    return Boolean(row)
  }

  function revokeSession(sessionIdOrPrefix: string, actor = 'owner'): string | null {
    if (!/^[a-f0-9]{12,64}$/.test(sessionIdOrPrefix)) return null
    const now = Date.now()
    const row = db.prepare(
      'SELECT id, device_name FROM sessions WHERE (id = ? OR id LIKE ?) AND revoked_at IS NULL',
    ).get(sessionIdOrPrefix, sessionIdOrPrefix + '%') as { id: string; device_name: string } | undefined
    if (!row) return null
    db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?').run(now, row.id)
    try { db.prepare('DELETE FROM push_tokens WHERE session_id = ?').run(row.id) } catch { /* legacy table guard */ }
    recordAudit(db, actor, 'session.revoked', { sessionId: row.id.slice(0, 12), deviceName: row.device_name })
    return row.id
  }

  function listSessions(currentSessionId?: string): SessionInfo[] {
    const now = Date.now()
    const rows = db.prepare(
      'SELECT id, auth_type, device_name, created_at, last_seen_at, expires_at FROM sessions WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC',
    ).all(now) as {
      id: string
      auth_type: 'cookie' | 'bearer'
      device_name: string
      created_at: number
      last_seen_at: number
      expires_at: number
    }[]
    return rows.map(r => ({
      id: r.id.slice(0, 12),
      authType: r.auth_type,
      deviceName: r.device_name,
      createdAt: r.created_at,
      lastSeenAt: r.last_seen_at,
      expiresAt: r.expires_at,
      current: r.id === currentSessionId,
    }))
  }

  const bootstrapCode = ensureBootstrapCode()

  return {
    instanceId,
    sessionSecret,
    bootstrapCode,
    issuePairingCode,
    pair,
    authenticate,
    isSessionActive,
    revokeSession,
    listSessions,
  }
}

export type AuthService = ReturnType<typeof createAuthService>
