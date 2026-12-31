import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { AccessLevel, ActionKind, LiveGrant, SecretEntry } from '../shared/protocol.ts'
import { recordAudit } from './db.ts'
import { computeActionHash, type ActionRequest } from './executors/types.ts'

const DEFAULT_GRANT_TTL_MS = 15 * 60 * 1000
const CREDENTIAL_HANDLE_RE = /credential:\/\/([a-zA-Z0-9._-]{1,64})/g

interface SecretRow {
  name: string
  level: AccessLevel
  value_enc: string
  key_hint: string
  description: string
  updated_at: number
}

function maskSecret(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length <= 8) return '****'
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-4)}`
}

function normalizeName(raw: string): string {
  const name = raw.trim().replace(/[^a-zA-Z0-9._-]/g, '')
  if (!name || name.length > 64) {
    throw new Error('凭证名称仅允许字母、数字、点、下划线和连字符（1-64 字符）')
  }
  return name
}

export function createSecretsVault(
  db: DatabaseSync,
  sessionSecret: string,
  onGrantsChanged?: (count: number) => void,
) {
  const encKey = Buffer.from(
    hkdfSync('sha256', Buffer.from(sessionSecret, 'hex'), Buffer.from('dao-secrets-v1'), Buffer.from('aes-256-gcm'), 32),
  )

  const grants = new Map<string, LiveGrant>()

  function encrypt(plaintext: string): string {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', encKey, iv)
    const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
    const tag = cipher.getAuthTag()
    return Buffer.concat([iv, tag, ciphertext]).toString('base64')
  }

  function decrypt(encoded: string): string {
    const buf = Buffer.from(encoded, 'base64')
    if (buf.length < 28) throw new Error('corrupted-secret')
    const iv = buf.subarray(0, 12)
    const tag = buf.subarray(12, 28)
    const ciphertext = buf.subarray(28)
    const decipher = createDecipheriv('aes-256-gcm', encKey, iv)
    decipher.setAuthTag(tag)
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
  }

  function pruneExpiredGrants() {
    const now = Date.now()
    let changed = false
    for (const [id, g] of grants.entries()) {
      if (g.expiresAt <= now) {
        grants.delete(id)
        changed = true
      }
    }
    if (changed) onGrantsChanged?.(grants.size)
  }

  function list(): SecretEntry[] {
    const rows = db.prepare('SELECT name, level, key_hint, description, updated_at FROM secrets ORDER BY name ASC').all() as unknown as Omit<SecretRow, 'value_enc'>[]
    return rows.map(r => ({
      name: r.name,
      level: r.level,
      keyHint: r.key_hint,
      description: r.description,
      updatedAt: r.updated_at,
    }))
  }

  function upsert(input: {
    name: string
    value?: string
    level: AccessLevel
    description?: string
  }, actor = 'owner'): SecretEntry {
    const name = normalizeName(input.name)
    const existing = db.prepare('SELECT * FROM secrets WHERE name = ?').get(name) as SecretRow | undefined
    let valueEnc = existing?.value_enc ?? ''
    let keyHint = existing?.key_hint ?? ''
    if (input.value !== undefined && input.value !== '') {
      valueEnc = encrypt(input.value)
      keyHint = maskSecret(input.value)
    }
    if (!valueEnc) throw new Error('请填写凭证密文值')

    const description = (input.description ?? existing?.description ?? '').trim().slice(0, 200)
    const now = Date.now()
    db.prepare(`
      INSERT INTO secrets (name, level, value_enc, key_hint, description, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(name) DO UPDATE SET
        level = excluded.level,
        value_enc = excluded.value_enc,
        key_hint = excluded.key_hint,
        description = excluded.description,
        updated_at = excluded.updated_at
    `).run(name, input.level, valueEnc, keyHint, description, now)

    // If downgraded to never or ask, immediately revoke any active grant (including scoped grants) for this secret.
    if (input.level === 'never' || input.level === 'ask') {
      let changed = false
      for (const [id, g] of grants.entries()) {
        if (g.kind === 'secret' && (g.target === name || g.target.startsWith(`${name}@`))) {
          grants.delete(id)
          changed = true
        }
      }
      if (changed) onGrantsChanged?.(grants.size)
    }

    recordAudit(db, actor, 'secret.upserted', {
      name,
      level: input.level,
      valueUpdated: !!(input.value && input.value.length > 0),
    })
    return { name, level: input.level, keyHint, description, updatedAt: now }
  }

  function remove(rawName: string, actor = 'owner'): boolean {
    const name = normalizeName(rawName)
    const res = db.prepare('DELETE FROM secrets WHERE name = ?').run(name)
    for (const [id, g] of grants.entries()) {
      if (g.kind === 'secret' && (g.target === name || g.target.startsWith(`${name}@`))) grants.delete(id)
    }
    onGrantsChanged?.(grants.size)
    if (res.changes > 0) {
      recordAudit(db, actor, 'secret.removed', { name })
      return true
    }
    return false
  }

  function allSecretValues(): string[] {
    const rows = db.prepare('SELECT value_enc FROM secrets').all() as { value_enc: string }[]
    const out: string[] = []
    for (const row of rows) {
      try {
        const val = decrypt(row.value_enc)
        if (val) out.push(val)
      } catch { /* ignore */ }
    }
    return out
  }

  function listGrants(): LiveGrant[] {
    pruneExpiredGrants()
    return Array.from(grants.values()).sort((a, b) => b.createdAt - a.createdAt)
  }

  function grant(input: {
    kind: LiveGrant['kind']
    target: string
    scope?: string | null
    ttlMs?: number
    grantedBy?: string
  }): LiveGrant {
    pruneExpiredGrants()
    const now = Date.now()
    const item: LiveGrant = {
      id: randomUUID().slice(0, 12),
      kind: input.kind,
      target: input.target,
      scope: input.scope ?? null,
      grantedBy: input.grantedBy ?? 'owner',
      createdAt: now,
      expiresAt: now + (input.ttlMs ?? DEFAULT_GRANT_TTL_MS),
    }
    grants.set(item.id, item)
    recordAudit(db, item.grantedBy, 'grant.issued', { kind: item.kind, target: item.target, scope: item.scope, expiresAt: item.expiresAt })
    onGrantsChanged?.(grants.size)
    return item
  }

  function hasActiveGrant(kind: LiveGrant['kind'], target: string, scope?: string | null): boolean {
    pruneExpiredGrants()
    const wantScope = scope ?? null
    for (const g of grants.values()) {
      if (g.kind === kind && g.target === target && (g.scope ?? null) === wantScope && g.expiresAt > Date.now()) {
        return true
      }
    }
    return false
  }

  function revokeGrant(id: string, actor = 'owner'): boolean {
    const existing = grants.get(id)
    if (!existing) return false
    grants.delete(id)
    recordAudit(db, actor, 'grant.revoked', { id, kind: existing.kind, target: existing.target })
    onGrantsChanged?.(grants.size)
    return true
  }

  function revokeAllGrants(actor = 'owner'): number {
    const count = grants.size
    grants.clear()
    if (count > 0) {
      recordAudit(db, actor, 'grant.revoked_all', { count })
      onGrantsChanged?.(0)
    }
    return count
  }

  /**
   * Resolve a credential://<name> handle strictly at a server-side egress boundary.
   * Never expose the returned plaintext to LLM prompt/tool text.
   */
  async function resolveHandle(
    rawName: string,
    opts: {
      purpose: string
      scope?: string
      actionKind?: ActionKind
      approve?: (req: ActionRequest) => Promise<boolean>
      allowAskWithoutPrompt?: boolean
    },
  ): Promise<string> {
    const name = normalizeName(rawName)
    const row = db.prepare('SELECT * FROM secrets WHERE name = ?').get(name) as SecretRow | undefined
    if (!row) throw new Error(`找不到名为 ${name} 的凭证`)

    if (row.level === 'never') {
      recordAudit(db, 'agent', 'secret.blocked_never', { name, purpose: opts.purpose })
      throw new Error(`凭证 ${name} 为 never 级别，禁止智能体调用`)
    }

    const cleanScope = opts.scope?.trim() || null
    const grantTarget = cleanScope ? `${name}@${cleanScope}` : name
    const kind: ActionKind = opts.actionKind ?? 'http.request'

    if (row.level === 'ask' && !hasActiveGrant('secret', name, cleanScope)) {
      if (!opts.approve) {
        throw new Error(`凭证 ${name} 需要人工审批授权（ask 级别）`)
      }
      const scopeHint = cleanScope ? `（仅用于 ${cleanScope.slice(0, 120)}）` : ''
      const approved = await opts.approve({
        kind,
        title: `使用密码本中的「${name}」`,
        target: `credential://${name}`,
        summary: `用途：${opts.purpose.slice(0, 200)}${scopeHint}。同意后 15 分钟内可复用，随时可在「设置 → 密码本与扩展」中一键收回。`,
        actionHash: computeActionHash({ kind, target: grantTarget, content: opts.purpose }),
        alwaysAllow: {
          scopeKey: `secret:${name}:${cleanScope || '*'}`,
          label: cleanScope
            ? `始终允许向 ${cleanScope.slice(0, 42)} 使用「${name}」`
            : `始终允许使用密钥「${name}」`,
          allowInSchedules: true,
        },
      })
      if (!approved) {
        recordAudit(db, 'owner', 'secret.denied', { name, scope: cleanScope, purpose: opts.purpose })
        throw new Error(`用户拒绝授权使用凭证 ${name}`)
      }
      // Re-read row after approval in case the secret was deleted or downgraded to `never` while waiting.
      const freshRow = db.prepare('SELECT * FROM secrets WHERE name = ?').get(name) as SecretRow | undefined
      if (!freshRow) throw new Error(`凭证 ${name} 已被删除`)
      if (freshRow.level === 'never') {
        recordAudit(db, 'agent', 'secret.blocked_never', { name, purpose: opts.purpose })
        throw new Error(`凭证 ${name} 已调整为 never 级别，禁止智能体调用`)
      }
      grant({ kind: 'secret', target: name, scope: cleanScope, ttlMs: DEFAULT_GRANT_TTL_MS, grantedBy: 'approval' })
      recordAudit(db, 'agent', 'secret.used', { name, scope: cleanScope, level: freshRow.level, purpose: opts.purpose.slice(0, 120) })
      return decrypt(freshRow.value_enc)
    }

    recordAudit(db, 'agent', 'secret.used', { name, scope: cleanScope, level: row.level, purpose: opts.purpose.slice(0, 120) })
    return decrypt(row.value_enc)
  }

  /**
   * Resolve any credential://<name> tokens inside a string (e.g. HTTP header or MCP env) at egress boundary.
   */
  async function resolveString(
    raw: string,
    opts: { purpose: string; scope?: string; actionKind?: ActionKind; approve?: (req: ActionRequest) => Promise<boolean> },
  ): Promise<string> {
    const matches = Array.from(raw.matchAll(CREDENTIAL_HANDLE_RE))
    if (!matches.length) return raw
    let out = raw
    for (const m of matches) {
      const full = m[0]!
      const name = m[1]!
      const value = await resolveHandle(name, opts)
      out = out.split(full).join(value)
    }
    return out
  }

  return {
    list,
    upsert,
    remove,
    allSecretValues,
    listGrants,
    grant,
    hasActiveGrant,
    revokeGrant,
    revokeAllGrants,
    resolveHandle,
    resolveString,
  }
}

export type SecretsVault = ReturnType<typeof createSecretsVault>
