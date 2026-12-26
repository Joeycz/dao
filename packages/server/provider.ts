import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { DeployProfile, ExecutionMode, IsolationLevel, ProviderApi, ProviderEntry, ProviderLocality, ProviderRole, ProviderStatus } from '../shared/protocol.ts'
import type { Config } from './config.ts'
import { recordAudit } from './db.ts'
import { isPrivateHostnameLiteral } from './net-guard.ts'

export interface ResolvedProvider {
  id: string
  name: string
  apiKey: string
  baseUrl: string
  model: string
  api: ProviderApi
  roles: ProviderRole[]
  locality: ProviderLocality
  priority: number
}

export interface RuntimeProvider {
  id: string
  apiKey: string
  baseUrl: string
  model: string
  api: ProviderApi
  configured: boolean
  locked: boolean
  executionMode: ExecutionMode
  deployProfile: DeployProfile
  sandboxIsolated: boolean
  sandboxHealthy: boolean
  isolationLevel: IsolationLevel
  keyHint: string | null
}

interface ProviderRow {
  id: string
  name: string
  base_url: string
  model: string
  api?: ProviderApi
  api_key_enc: string
  key_hint: string
  roles_json: string
  locality?: ProviderLocality
  priority: number
  enabled: number
  created_at: number
  updated_at: number
}

export function inferProviderApi(baseUrl: string): ProviderApi {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase()
    if (host === 'api.anthropic.com' || host.endsWith('.anthropic.com')) return 'anthropic-messages'
  } catch { /* ignore */ }
  return 'openai-completions'
}

function normalizeProviderApi(raw: string | undefined, fallback: ProviderApi): ProviderApi {
  if (raw === 'anthropic-messages' || raw === 'openai-completions') return raw
  return fallback
}

export function inferProviderLocality(baseUrl: string): ProviderLocality {
  try {
    const parsed = new URL(baseUrl)
    return isPrivateHostnameLiteral(parsed.hostname) ? 'private' : 'external'
  } catch {
    return 'external'
  }
}

function maskKey(key: string): string | null {
  const trimmed = key.trim()
  if (!trimmed) return null
  if (trimmed.length <= 8) return '****'
  return `${trimmed.slice(0, 3)}••••${trimmed.slice(-4)}`
}

function normalizeBaseUrl(raw: string): string {
  const u = new URL(raw.trim())
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error('模型接口地址必须以 http:// 或 https:// 开头')
  }
  return u.href.replace(/\/+$/, '')
}

function normalizeRoles(roles: ProviderRole[] | undefined): ProviderRole[] {
  const valid = (roles ?? ['primary', 'fast']).filter(
    (r): r is ProviderRole => r === 'primary' || r === 'fast' || r === 'vision',
  )
  return valid.length ? Array.from(new Set(valid)) : ['primary']
}

export function createProviderStore(
  db: DatabaseSync,
  config: Config,
  sessionSecret: string,
  options: { isSandboxHealthy?: () => boolean } = {},
) {
  const encKey = Buffer.from(
    hkdfSync('sha256', Buffer.from(sessionSecret, 'hex'), Buffer.from('dao-provider-v1'), Buffer.from('aes-256-gcm'), 32),
  )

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

  function readMeta(key: string): string | null {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
    return row ? row.value : null
  }

  function writeMeta(key: string, value: string) {
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  let currentMode: ExecutionMode = config.executionMode
  if (!config.providerLocked) {
    const savedMode = readMeta('execution_mode')
    if (savedMode === 'autonomous' || savedMode === 'confirm-writes') {
      currentMode = config.orgPolicy.requireWriteApproval ? 'confirm-writes' : savedMode
    }
  }

  // One-time seamless migration of v1 single meta provider into v2 providers table.
  if (!config.providerLocked) {
    const count = Number((db.prepare('SELECT COUNT(*) AS count FROM providers').get() as { count: number }).count)
    if (count === 0) {
      const legacyEnc = readMeta('provider_api_key_enc')
      const legacyBaseUrl = readMeta('provider_base_url') || config.baseUrl
      const legacyModel = readMeta('provider_model') || config.model
      if (legacyEnc) {
        try {
          const decrypted = decrypt(legacyEnc)
          const now = Date.now()
          db.prepare(`
            INSERT INTO providers (id, name, base_url, model, api_key_enc, key_hint, roles_json, priority, enabled, created_at, updated_at)
            VALUES ('default', '默认模型', ?, ?, ?, ?, '["primary","fast"]', 0, 1, ?, ?)
          `).run(legacyBaseUrl, legacyModel, legacyEnc, maskKey(decrypted) || '****', now, now)
        } catch { /* ignore corrupted legacy key */ }
      }
    }
  }

  function loadDbRows(): ProviderRow[] {
    if (config.providerLocked) return []
    return db.prepare('SELECT * FROM providers ORDER BY priority ASC, created_at ASC').all() as unknown as ProviderRow[]
  }

  function list(): ProviderEntry[] {
    if (config.providerLocked) {
      if (!config.apiKey) return []
      return [{
        id: 'env-locked',
        name: '环境变量锁定配置',
        baseUrl: config.baseUrl,
        model: config.model,
        api: config.apiProtocol,
        keyHint: maskKey(config.apiKey),
        roles: ['primary', 'fast', 'vision'],
        locality: inferProviderLocality(config.baseUrl),
        priority: 0,
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
      }]
    }
    const rows = loadDbRows()
    if (rows.length > 0) {
      return rows.map(r => ({
        id: r.id,
        name: r.name,
        baseUrl: r.base_url,
        model: r.model,
        api: normalizeProviderApi(r.api, inferProviderApi(r.base_url)),
        keyHint: r.key_hint || null,
        roles: JSON.parse(r.roles_json) as ProviderRole[],
        locality: r.locality === 'private' ? 'private' : inferProviderLocality(r.base_url),
        priority: r.priority,
        enabled: r.enabled === 1,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }))
    }
    if (config.apiKey) {
      return [{
        id: 'env-default',
        name: '默认环境变量',
        baseUrl: config.baseUrl,
        model: config.model,
        api: config.apiProtocol,
        keyHint: maskKey(config.apiKey),
        roles: ['primary', 'fast'],
        locality: inferProviderLocality(config.baseUrl),
        priority: 0,
        enabled: true,
        createdAt: 0,
        updatedAt: 0,
      }]
    }
    return []
  }

  function resolveRole(
    role: ProviderRole,
    overrideId?: string,
    options: { allowFailover?: boolean; restrictToPrivate?: boolean } = {},
  ): ResolvedProvider[] {
    if (config.providerLocked) {
      if (!config.apiKey) return []
      const lockedLocality = inferProviderLocality(config.baseUrl)
      if (options.restrictToPrivate && lockedLocality !== 'private') return []
      return [{
        id: 'env-locked',
        name: '环境变量锁定配置',
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        model: config.model,
        api: config.apiProtocol,
        roles: ['primary', 'fast', 'vision'],
        locality: lockedLocality,
        priority: 0,
      }]
    }

    const dbRows = loadDbRows()
    const allEnabled: ResolvedProvider[] = []
    for (const row of dbRows) {
      if (row.enabled !== 1) continue
      try {
        const apiKey = decrypt(row.api_key_enc)
        if (!apiKey) continue
        allEnabled.push({
          id: row.id,
          name: row.name,
          apiKey,
          baseUrl: row.base_url,
          model: row.model,
          api: normalizeProviderApi(row.api, inferProviderApi(row.base_url)),
          roles: JSON.parse(row.roles_json) as ProviderRole[],
          locality: row.locality === 'private' ? 'private' : inferProviderLocality(row.base_url),
          priority: row.priority,
        })
      } catch { /* skip unreadable entry */ }
    }

    if (allEnabled.length === 0 && dbRows.length === 0 && config.apiKey) {
      allEnabled.push({
        id: 'env-default',
        name: '默认环境变量',
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        model: config.model,
        api: config.apiProtocol,
        roles: ['primary', 'fast'],
        locality: inferProviderLocality(config.baseUrl),
        priority: 0,
      })
    }

    const ordered: ResolvedProvider[] = []
    const pushUnique = (item: ResolvedProvider | undefined) => {
      if (item && !ordered.some(x => x.id === item.id)) ordered.push(item)
    }

    let forcedPrivate = options.restrictToPrivate === true
    if (overrideId) {
      const explicitMatch = allEnabled.find(p => p.id === overrideId)
      if (!explicitMatch) {
        // Explicit provider was disabled, deleted, or unreadable:
        // - If allowFailover === false, fail closed (NEVER reroute to a different provider).
        // - If the disabled row was marked private, NEVER silently fail over to an external provider!
        if (options.allowFailover === false) return []
        const disabledRow = dbRows.find(r => r.id === overrideId)
        if (!disabledRow) return []
        const disabledLocality = disabledRow.locality === 'private' ? 'private' : inferProviderLocality(disabledRow.base_url)
        if (disabledLocality === 'private') forcedPrivate = true
      } else {
        if (forcedPrivate && explicitMatch.locality !== 'private') return []
        pushUnique(explicitMatch)
        if (options.allowFailover === false) return ordered
        if (explicitMatch.locality === 'private') forcedPrivate = true
      }
    }

    // Strict data-boundary rule: if the chosen/highest-priority provider is `private`,
    // NEVER silently fail over to an `external` public cloud model!
    const anchor = ordered[0]
      ?? allEnabled.find(p => p.roles.includes(role))
      ?? allEnabled.find(p => p.roles.includes('primary'))
      ?? allEnabled[0]
    if (anchor?.locality === 'private') forcedPrivate = true
    const eligible = forcedPrivate ? allEnabled.filter(p => p.locality === 'private') : allEnabled

    for (const p of eligible) {
      if (p.roles.includes(role)) pushUnique(p)
    }
    for (const p of eligible) {
      if (p.roles.includes('primary')) pushUnique(p)
    }
    for (const p of eligible) {
      pushUnique(p)
    }
    return options.allowFailover === false ? ordered.slice(0, 1) : ordered
  }

  function get(): RuntimeProvider {
    const primary = resolveRole('primary')[0]
    const sandboxConfigured = !!config.sandboxSocket
    const sandboxHealthy = sandboxConfigured ? (options.isSandboxHealthy ? options.isSandboxHealthy() : true) : false
    const isolationLevel: IsolationLevel = sandboxConfigured
      ? (sandboxHealthy ? 'container-sandbox' : 'sandbox-unavailable')
      : 'native-local'
    return {
      id: primary?.id ?? 'unconfigured',
      apiKey: primary?.apiKey ?? '',
      baseUrl: primary?.baseUrl ?? config.baseUrl,
      model: primary?.model ?? config.model,
      api: primary?.api ?? config.apiProtocol,
      configured: !!primary?.apiKey,
      locked: config.providerLocked,
      executionMode: config.orgPolicy.requireWriteApproval ? 'confirm-writes' : currentMode,
      deployProfile: config.deployProfile,
      sandboxIsolated: sandboxConfigured && sandboxHealthy,
      sandboxHealthy,
      isolationLevel,
      keyHint: primary ? maskKey(primary.apiKey) : null,
    }
  }

  function status(executorName: string): ProviderStatus {
    const p = get()
    return {
      executor: executorName,
      baseUrl: p.baseUrl,
      model: p.model,
      api: p.api,
      configured: p.configured,
      locked: p.locked,
      executionMode: p.executionMode,
      deployProfile: p.deployProfile,
      sandboxIsolated: p.sandboxIsolated,
      sandboxHealthy: p.sandboxHealthy,
      isolationLevel: p.isolationLevel,
      keyHint: p.keyHint,
      providers: list(),
    }
  }

  function allSecrets(): string[] {
    const keys = new Set<string>()
    if (config.apiKey) keys.add(config.apiKey)
    for (const p of resolveRole('primary')) {
      if (p.apiKey) keys.add(p.apiKey)
    }
    return Array.from(keys)
  }

  function upsert(input: {
    id?: string
    name?: string
    baseUrl: string
    model: string
    api?: ProviderApi
    apiKey?: string
    roles?: ProviderRole[]
    locality?: ProviderLocality
    priority?: number
    enabled?: boolean
  }, actor = 'owner'): ProviderEntry {
    if (config.providerLocked) throw new Error('LOCKED')
    const id = (input.id?.trim() || randomUUID()).slice(0, 64)
    const existing = db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow | undefined
    const nextBaseUrl = normalizeBaseUrl(input.baseUrl)
    const nextModel = input.model.trim()
    if (!nextModel) throw new Error('模型名称不能为空')

    let nextApiKeyEnc = existing?.api_key_enc ?? ''
    let nextKeyHint = existing?.key_hint ?? ''
    if (input.apiKey !== undefined && input.apiKey.trim() !== '') {
      const clean = input.apiKey.trim()
      nextApiKeyEnc = encrypt(clean)
      nextKeyHint = maskKey(clean) || '****'
    } else if (!nextApiKeyEnc && config.apiKey) {
      nextApiKeyEnc = encrypt(config.apiKey)
      nextKeyHint = maskKey(config.apiKey) || '****'
    }
    if (!nextApiKeyEnc) throw new Error('请填写有效的 API Key')

    const nextName = (input.name?.trim() || existing?.name || nextModel).slice(0, 64)
    const nextRoles = normalizeRoles(input.roles ?? (existing ? JSON.parse(existing.roles_json) as ProviderRole[] : ['primary', 'fast']))
    const nextApi: ProviderApi = input.api
      ?? (existing && existing.base_url === nextBaseUrl ? normalizeProviderApi(existing.api, inferProviderApi(nextBaseUrl)) : inferProviderApi(nextBaseUrl))
    const nextLocality: ProviderLocality = input.locality
      ?? (existing && existing.base_url === nextBaseUrl && existing.locality === 'private' ? 'private' : inferProviderLocality(nextBaseUrl))
    const nextPriority = Number.isInteger(input.priority) ? input.priority! : (existing?.priority ?? 0)
    const nextEnabled = input.enabled === undefined ? (existing ? existing.enabled : 1) : (input.enabled ? 1 : 0)
    const now = Date.now()

    db.prepare(`
      INSERT INTO providers (id, name, base_url, model, api, api_key_enc, key_hint, roles_json, locality, priority, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        base_url = excluded.base_url,
        model = excluded.model,
        api = excluded.api,
        api_key_enc = excluded.api_key_enc,
        key_hint = excluded.key_hint,
        roles_json = excluded.roles_json,
        locality = excluded.locality,
        priority = excluded.priority,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `).run(id, nextName, nextBaseUrl, nextModel, nextApi, nextApiKeyEnc, nextKeyHint, JSON.stringify(nextRoles), nextLocality, nextPriority, nextEnabled, existing?.created_at ?? now, now)

    // Keep legacy meta keys updated for default entry compatibility.
    if (id === 'default') {
      writeMeta('provider_base_url', nextBaseUrl)
      writeMeta('provider_model', nextModel)
      writeMeta('provider_api_key_enc', nextApiKeyEnc)
    }

    recordAudit(db, actor, 'provider.upserted', {
      id,
      name: nextName,
      baseUrl: nextBaseUrl,
      model: nextModel,
      api: nextApi,
      roles: nextRoles,
      locality: nextLocality,
      priority: nextPriority,
      enabled: nextEnabled === 1,
      keyUpdated: !!(input.apiKey && input.apiKey.trim()),
    })

    return {
      id,
      name: nextName,
      baseUrl: nextBaseUrl,
      model: nextModel,
      api: nextApi,
      keyHint: nextKeyHint,
      roles: nextRoles,
      locality: nextLocality,
      priority: nextPriority,
      enabled: nextEnabled === 1,
      createdAt: existing?.created_at ?? now,
      updatedAt: now,
    }
  }

  function remove(id: string, actor = 'owner'): boolean {
    if (config.providerLocked) throw new Error('LOCKED')
    const res = db.prepare('DELETE FROM providers WHERE id = ?').run(id)
    if (res.changes > 0) {
      recordAudit(db, actor, 'provider.removed', { id })
      return true
    }
    return false
  }

  // Backward-compatible single-provider update (updates the first/default primary entry).
  function update(input: { baseUrl: string; model: string; api?: ProviderApi; apiKey?: string; executionMode?: ExecutionMode }, actor = 'owner'): RuntimeProvider {
    if (config.providerLocked) throw new Error('LOCKED')
    // Validate executionMode lock BEFORE mutating provider rows so rejected 403 requests never partially persist!
    if (input.executionMode && config.orgPolicy.requireWriteApproval) {
      throw new Error('LOCKED')
    }
    const currentPrimary = loadDbRows()[0]
    const targetId = currentPrimary?.id ?? 'default'
    upsert({
      id: targetId,
      name: currentPrimary?.name ?? '主模型',
      baseUrl: input.baseUrl,
      model: input.model,
      api: input.api,
      apiKey: input.apiKey,
      roles: currentPrimary ? JSON.parse(currentPrimary.roles_json) as ProviderRole[] : ['primary', 'fast'],
      priority: currentPrimary?.priority ?? 0,
      enabled: true,
    }, actor)
    if (input.executionMode) {
      setExecutionMode(input.executionMode, actor)
    }
    return get()
  }

  function setExecutionMode(mode: ExecutionMode, actor = 'owner'): RuntimeProvider {
    if (config.providerLocked || config.orgPolicy.requireWriteApproval) {
      throw new Error('LOCKED')
    }
    writeMeta('execution_mode', mode)
    currentMode = mode
    recordAudit(db, actor, 'execution_mode.updated', { executionMode: mode })
    return get()
  }

  return {
    get,
    list,
    status,
    resolveRole,
    allSecrets,
    upsert,
    remove,
    update,
    setExecutionMode,
  }
}

export type ProviderStore = ReturnType<typeof createProviderStore>
