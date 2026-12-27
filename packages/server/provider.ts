import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { OAuthCredential } from '@earendil-works/pi-ai'
import type {
  DeployProfile,
  DiscoveredModel,
  ExecutionMode,
  IsolationLevel,
  OAuthProviderId,
  ProviderApi,
  ProviderAuthType,
  ProviderEntry,
  ProviderLocality,
  ProviderRole,
  ProviderStatus,
} from '../shared/protocol.ts'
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
  authType: ProviderAuthType
  oauthProvider?: OAuthProviderId | null
  oauthCredential?: OAuthCredential | null
  accountHint?: string | null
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
  authType: ProviderAuthType
  oauthProvider: OAuthProviderId | null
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
  auth_type?: ProviderAuthType
  oauth_provider?: OAuthProviderId | null
  oauth_cred_enc?: string | null
  account_hint?: string | null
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
    const parsed = new URL(baseUrl)
    const host = parsed.hostname.toLowerCase()
    const pathname = parsed.pathname.toLowerCase().replace(/\/+$/, '')
    if (host === 'api.anthropic.com' || host.endsWith('.anthropic.com') || pathname.endsWith('/messages')) {
      return 'anthropic-messages'
    }
    if (host === 'chatgpt.com' && pathname.includes('/backend-api')) {
      return 'openai-codex-responses'
    }
  } catch { /* ignore */ }
  return 'openai-completions'
}

export function normalizeProviderApi(raw: string | undefined, fallback: ProviderApi): ProviderApi {
  if (
    raw === 'anthropic-messages'
    || raw === 'openai-completions'
    || raw === 'openai-codex-responses'
    || raw === 'openai-responses'
  ) return raw
  return fallback
}

export function isValidOAuthProviderId(raw: string | null | undefined): raw is OAuthProviderId {
  return raw === 'anthropic' || raw === 'openai-codex' || raw === 'github-copilot' || raw === 'kimi-coding'
}

export function inferModelSupportsImage(modelId: string, api?: ProviderApi): boolean {
  if (api === 'anthropic-messages' || api === 'openai-codex-responses') return true
  const m = modelId.toLowerCase()
  return /(claude|gpt-4o|gpt-4\.1|gpt-5|gpt-6|o3|o4|gemini|qwen.*vl|qwen3|glm-4v|glm-4\.5v|glm-5|doubao.*vision|kimi|deepseek-flash|grok-4|pixtral|llava|minicpm-v|internvl)/.test(m)
}

export async function discoverModelsFromEndpoint(
  baseUrl: string,
  apiKey: string,
  api: ProviderApi = 'openai-completions',
): Promise<{ models: DiscoveredModel[]; endpoint: string }> {
  const modelsUrl = resolveProviderEndpointUrl(baseUrl, '/v1/models')
  const attemptFetch = async (headers: Record<string, string>) => {
    const res = await fetch(modelsUrl, {
      headers: { Accept: 'application/json', ...headers },
      redirect: 'manual',
      signal: AbortSignal.timeout(10_000),
    })
    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel().catch(() => {})
      throw new Error('模型接口返回重定向（HTTP 3xx），出于凭证保护已拒绝跟随重定向，请填写最终直连地址')
    }
    return res
  }

  let res: Response
  try {
    if (api === 'anthropic-messages') {
      res = await attemptFetch({ 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' })
      // Some Anthropic-compatible gateways (e.g. local proxies) accept Bearer auth instead of x-api-key.
      if (res.status === 401 || res.status === 403) {
        res.body?.cancel().catch(() => {})
        res = await attemptFetch({ Authorization: `Bearer ${apiKey}`, 'anthropic-version': '2023-06-01' })
      }
    } else {
      res = await attemptFetch({ Authorization: `Bearer ${apiKey}` })
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('重定向')) throw err
    throw new Error('无法连接模型服务，请检查服务地址与网络状态')
  }

  if (res.status === 401 || res.status === 403) {
    throw new Error('访问密钥校验失败（401/403），请检查密钥是否正确')
  }
  if (!res.ok) {
    throw new Error(`该服务暂不支持自动获取模型列表（HTTP ${res.status}），可手动填写模型名称`)
  }

  let payload: unknown
  try {
    payload = await res.json()
  } catch {
    throw new Error('模型列表返回格式不是有效的 JSON，可手动填写模型名称')
  }

  const rawItems: unknown[] = Array.isArray(payload)
    ? payload
    : (payload && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data))
      ? (payload as { data: unknown[] }).data
      : (payload && typeof payload === 'object' && Array.isArray((payload as { models?: unknown }).models))
        ? (payload as { models: unknown[] }).models
        : []

  const seen = new Set<string>()
  const models: DiscoveredModel[] = []
  for (const item of rawItems) {
    if (typeof item === 'string') {
      const id = item.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      models.push({ id, name: id, supportsImage: inferModelSupportsImage(id, api) })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const rawId = typeof rec.id === 'string'
      ? rec.id
      : typeof rec.name === 'string'
        ? rec.name.replace(/^models\//, '')
        : ''
    const id = rawId.trim()
    if (!id || seen.has(id)) continue
    seen.add(id)
    const displayName = typeof rec.display_name === 'string' && rec.display_name.trim()
      ? rec.display_name.trim()
      : typeof rec.displayName === 'string' && rec.displayName.trim()
        ? rec.displayName.trim()
        : typeof rec.name === 'string' && rec.name.trim() && rec.name.trim() !== id
          ? rec.name.trim()
          : id
    const ownedBy = typeof rec.owned_by === 'string' && rec.owned_by.trim() ? rec.owned_by.trim() : undefined
    models.push({
      id,
      name: displayName,
      ...(ownedBy ? { ownedBy } : {}),
      supportsImage: inferModelSupportsImage(id, api),
    })
  }

  // Keep non-chat utility models (embeddings, tts, whisper, moderation, image-only) at the bottom so chat models appear first.
  const isUtility = (id: string) => /(embedding|embed|whisper|tts|dall-e|moderation|rerank|bge-|omni-moderation)/i.test(id)
  models.sort((a, b) => {
    const au = isUtility(a.id) ? 1 : 0
    const bu = isUtility(b.id) ? 1 : 0
    if (au !== bu) return au - bu
    return a.id.localeCompare(b.id)
  })

  return { models, endpoint: modelsUrl }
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

export function normalizeProviderBaseUrl(raw: string): string {
  const u = new URL(raw.trim())
  if (!['http:', 'https:'].includes(u.protocol)) {
    throw new Error('模型接口地址必须以 http:// 或 https:// 开头')
  }
  if (u.search || u.hash) {
    throw new Error('模型接口 Base URL 不应包含查询参数或锚点')
  }
  let cleanPath = u.pathname.replace(/\/+$/, '')
  // Strip accidental full endpoint suffixes while keeping optional /v1 prefix clean.
  cleanPath = cleanPath
    .replace(/\/chat\/completions$/i, '')
    .replace(/\/messages$/i, '')
    .replace(/\/models$/i, '')
    .replace(/\/+$/, '')
  return `${u.origin}${cleanPath}`
}

export function resolveProviderEndpointUrl(baseUrl: string, suffixPath: string): string {
  const base = normalizeProviderBaseUrl(baseUrl)
  const cleanSuffix = suffixPath.startsWith('/') ? suffixPath : `/${suffixPath}`
  if (base.endsWith('/v1') && cleanSuffix.startsWith('/v1/')) {
    return `${base}${cleanSuffix.slice(3)}`
  }
  return `${base}${cleanSuffix}`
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

  // One-time seamless migration of v1 single meta provider into v2 providers table (never resurrects after deletion).
  if (!config.providerLocked && readMeta('providers_migrated_v2') !== '1') {
    const count = Number((db.prepare('SELECT COUNT(*) AS count FROM providers').get() as { count: number }).count)
    if (count === 0) {
      const legacyEnc = readMeta('provider_api_key_enc')
      const legacyBaseUrl = readMeta('provider_base_url') || config.baseUrl
      const legacyModel = readMeta('provider_model') || config.model
      if (legacyEnc) {
        try {
          const decrypted = decrypt(legacyEnc)
          const now = Date.now()
          const legacyApi = inferProviderApi(legacyBaseUrl)
          const legacyLocality = inferProviderLocality(legacyBaseUrl)
          db.prepare(`
            INSERT INTO providers (id, name, base_url, model, api, api_key_enc, key_hint, roles_json, locality, priority, enabled, created_at, updated_at)
            VALUES ('default', '默认模型', ?, ?, ?, ?, ?, '["primary","fast"]', ?, 0, 1, ?, ?)
          `).run(legacyBaseUrl, legacyModel, legacyApi, legacyEnc, maskKey(decrypted) || '****', legacyLocality, now, now)
        } catch { /* ignore corrupted legacy key */ }
      }
    }
    writeMeta('providers_migrated_v2', '1')
  }

  function loadDbRows(): ProviderRow[] {
    if (config.providerLocked) return []
    return db.prepare('SELECT * FROM providers ORDER BY priority ASC, created_at ASC').all() as unknown as ProviderRow[]
  }

  function parseOAuthCred(rawEnc: string | null | undefined): OAuthCredential | null {
    if (!rawEnc) return null
    try {
      const parsed = JSON.parse(decrypt(rawEnc)) as OAuthCredential
      if (parsed && parsed.type === 'oauth' && typeof parsed.access === 'string' && parsed.access) {
        return parsed
      }
    } catch { /* ignore corrupted cred */ }
    return null
  }

  function rowToResolved(row: ProviderRow): ResolvedProvider | undefined {
    const authType: ProviderAuthType = row.auth_type === 'oauth' && isValidOAuthProviderId(row.oauth_provider)
      ? 'oauth'
      : 'api_key'
    if (authType === 'oauth') {
      const cred = parseOAuthCred(row.oauth_cred_enc)
      if (!cred) return undefined
      return {
        id: row.id,
        name: row.name,
        apiKey: cred.access,
        baseUrl: row.base_url,
        model: row.model,
        api: normalizeProviderApi(row.api, inferProviderApi(row.base_url)),
        authType: 'oauth',
        oauthProvider: row.oauth_provider!,
        oauthCredential: cred,
        accountHint: row.account_hint ?? null,
        roles: JSON.parse(row.roles_json) as ProviderRole[],
        locality: 'external',
        priority: row.priority,
      }
    }
    try {
      const apiKey = decrypt(row.api_key_enc)
      if (!apiKey) return undefined
      return {
        id: row.id,
        name: row.name,
        apiKey,
        baseUrl: row.base_url,
        model: row.model,
        api: normalizeProviderApi(row.api, inferProviderApi(row.base_url)),
        authType: 'api_key',
        oauthProvider: null,
        oauthCredential: null,
        accountHint: null,
        roles: JSON.parse(row.roles_json) as ProviderRole[],
        locality: row.locality === 'private' ? 'private' : inferProviderLocality(row.base_url),
        priority: row.priority,
      }
    } catch {
      return undefined
    }
  }

  function rowToEntry(r: ProviderRow): ProviderEntry {
    const isOAuth = r.auth_type === 'oauth' && isValidOAuthProviderId(r.oauth_provider)
    const cred = isOAuth ? parseOAuthCred(r.oauth_cred_enc) : null
    return {
      id: r.id,
      name: r.name,
      baseUrl: r.base_url,
      model: r.model,
      api: normalizeProviderApi(r.api, inferProviderApi(r.base_url)),
      authType: isOAuth ? 'oauth' : 'api_key',
      oauthProvider: isOAuth ? r.oauth_provider! : null,
      accountHint: r.account_hint ?? null,
      oauthExpiresAt: cred?.expires ?? null,
      keyHint: isOAuth ? (r.account_hint || '账号已登录') : (r.key_hint || null),
      roles: JSON.parse(r.roles_json) as ProviderRole[],
      locality: isOAuth ? 'external' : (r.locality === 'private' ? 'private' : inferProviderLocality(r.base_url)),
      priority: r.priority,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    }
  }

  function getById(id: string): ResolvedProvider | undefined {
    if (config.providerLocked) {
      if (id === 'env-locked' && config.apiKey) {
        return {
          id: 'env-locked',
          name: '环境变量锁定配置',
          apiKey: config.apiKey,
          baseUrl: config.baseUrl,
          model: config.model,
          api: config.apiProtocol,
          authType: 'api_key',
          oauthProvider: null,
          oauthCredential: null,
          roles: ['primary', 'fast', 'vision'],
          locality: inferProviderLocality(config.baseUrl),
          priority: 0,
        }
      }
      return undefined
    }
    const row = db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow | undefined
    if (!row) return undefined
    return rowToResolved(row)
  }

  function getOAuthCredential(id: string): OAuthCredential | null {
    if (config.providerLocked) return null
    const row = db.prepare('SELECT auth_type, oauth_provider, oauth_cred_enc FROM providers WHERE id = ?').get(id) as {
      auth_type?: string; oauth_provider?: string | null; oauth_cred_enc?: string | null
    } | undefined
    if (!row || row.auth_type !== 'oauth') return null
    return parseOAuthCred(row.oauth_cred_enc)
  }

  function updateOAuthCredential(id: string, cred: OAuthCredential): boolean {
    if (config.providerLocked) return false
    const now = Date.now()
    const enc = encrypt(JSON.stringify(cred))
    const res = db.prepare(
      "UPDATE providers SET oauth_cred_enc = ?, updated_at = ? WHERE id = ? AND auth_type = 'oauth'",
    ).run(enc, now, id)
    return res.changes > 0
  }

  function resolvePrimaryDbRow(): ProviderRow | undefined {
    const rows = loadDbRows()
    if (rows.length === 0) return undefined
    const resolved = resolveRole('primary')[0]
    if (resolved) {
      const exact = rows.find(r => r.id === resolved.id)
      if (exact) return exact
    }
    return rows.find(r => {
      try { return (JSON.parse(r.roles_json) as ProviderRole[]).includes('primary') } catch { return false }
    }) ?? rows[0]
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
        authType: 'api_key',
        oauthProvider: null,
        accountHint: null,
        oauthExpiresAt: null,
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
      return rows.map(rowToEntry)
    }
    if (config.apiKey) {
      return [{
        id: 'env-default',
        name: '默认环境变量',
        baseUrl: config.baseUrl,
        model: config.model,
        api: config.apiProtocol,
        authType: 'api_key',
        oauthProvider: null,
        accountHint: null,
        oauthExpiresAt: null,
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
        authType: 'api_key',
        oauthProvider: null,
        oauthCredential: null,
        roles: ['primary', 'fast', 'vision'],
        locality: lockedLocality,
        priority: 0,
      }]
    }

    const dbRows = loadDbRows()
    const allEnabled: ResolvedProvider[] = []
    for (const row of dbRows) {
      if (row.enabled !== 1) continue
      const resolved = rowToResolved(row)
      if (resolved) allEnabled.push(resolved)
    }

    if (allEnabled.length === 0 && dbRows.length === 0 && config.apiKey) {
      allEnabled.push({
        id: 'env-default',
        name: '默认环境变量',
        apiKey: config.apiKey,
        baseUrl: config.baseUrl,
        model: config.model,
        api: config.apiProtocol,
        authType: 'api_key',
        oauthProvider: null,
        oauthCredential: null,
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
      authType: primary?.authType ?? 'api_key',
      oauthProvider: primary?.oauthProvider ?? null,
      configured: Boolean(primary?.apiKey || primary?.oauthCredential?.access),
      locked: config.providerLocked,
      executionMode: config.orgPolicy.requireWriteApproval ? 'confirm-writes' : currentMode,
      deployProfile: config.deployProfile,
      sandboxIsolated: sandboxConfigured && sandboxHealthy,
      sandboxHealthy,
      isolationLevel,
      keyHint: primary
        ? (primary.authType === 'oauth' ? (primary.accountHint || '账号已登录') : maskKey(primary.apiKey))
        : null,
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
      if (p.oauthCredential?.access) keys.add(p.oauthCredential.access)
      if (p.oauthCredential?.refresh) keys.add(p.oauthCredential.refresh)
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
    const nextBaseUrl = normalizeProviderBaseUrl(input.baseUrl)
    const nextModel = input.model.trim()
    if (!nextModel) throw new Error('模型名称不能为空')

    const nextOrigin = new URL(nextBaseUrl).origin
    const prevOrigin = existing ? (() => { try { return new URL(existing.base_url).origin } catch { return '' } })() : ''

    let nextApiKeyEnc = existing?.api_key_enc ?? ''
    let nextKeyHint = existing?.key_hint ?? ''
    if (input.apiKey !== undefined && input.apiKey.trim() !== '') {
      const clean = input.apiKey.trim()
      nextApiKeyEnc = encrypt(clean)
      nextKeyHint = maskKey(clean) || '****'
    } else if (existing && prevOrigin && nextOrigin !== prevOrigin) {
      throw new Error('变更模型服务地址后请重新填写对应服务的 API Key，禁止将旧密钥发送至新域名')
    } else if (!nextApiKeyEnc && config.apiKey) {
      const envOrigin = (() => { try { return new URL(config.baseUrl).origin } catch { return '' } })()
      if (!envOrigin || envOrigin === nextOrigin) {
        nextApiKeyEnc = encrypt(config.apiKey)
        nextKeyHint = maskKey(config.apiKey) || '****'
      }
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
      INSERT INTO providers (id, name, base_url, model, api, auth_type, oauth_provider, oauth_cred_enc, account_hint, api_key_enc, key_hint, roles_json, locality, priority, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'api_key', NULL, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        base_url = excluded.base_url,
        model = excluded.model,
        api = excluded.api,
        auth_type = 'api_key',
        oauth_provider = NULL,
        oauth_cred_enc = NULL,
        account_hint = NULL,
        api_key_enc = excluded.api_key_enc,
        key_hint = excluded.key_hint,
        roles_json = excluded.roles_json,
        locality = excluded.locality,
        priority = excluded.priority,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `).run(id, nextName, nextBaseUrl, nextModel, nextApi, nextApiKeyEnc, nextKeyHint, JSON.stringify(nextRoles), nextLocality, nextPriority, nextEnabled, existing?.created_at ?? now, now)

    // Keep legacy meta keys updated for default entry compatibility and mark v2 migration done.
    writeMeta('providers_migrated_v2', '1')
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
      authType: 'api_key',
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
      authType: 'api_key',
      oauthProvider: null,
      accountHint: null,
      oauthExpiresAt: null,
      keyHint: nextKeyHint,
      roles: nextRoles,
      locality: nextLocality,
      priority: nextPriority,
      enabled: nextEnabled === 1,
      createdAt: existing?.created_at ?? now,
      updatedAt: now,
    }
  }

  function upsertOAuth(input: {
    id?: string
    oauthProvider: OAuthProviderId
    name: string
    baseUrl: string
    model: string
    api: ProviderApi
    credential?: OAuthCredential
    accountHint?: string | null
    roles?: ProviderRole[]
    priority?: number
    enabled?: boolean
  }, actor = 'owner'): ProviderEntry {
    if (config.providerLocked) throw new Error('LOCKED')
    const id = (input.id?.trim() || `oauth-${input.oauthProvider}`).slice(0, 64)
    const existing = db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow | undefined
    const nextModel = input.model.trim()
    if (!nextModel) throw new Error('模型名称不能为空')

    let nextCredEnc = existing?.oauth_cred_enc ?? null
    let expiresAt: number | null = null
    if (input.credential) {
      nextCredEnc = encrypt(JSON.stringify(input.credential))
      expiresAt = typeof input.credential.expires === 'number' ? input.credential.expires : null
    } else if (existing?.oauth_cred_enc) {
      const parsed = parseOAuthCred(existing.oauth_cred_enc)
      expiresAt = parsed?.expires ?? null
    }
    if (!nextCredEnc) throw new Error('请先完成账号授权登录')

    const nextName = (input.name.trim() || existing?.name || input.oauthProvider).slice(0, 64)
    const nextBaseUrl = normalizeProviderBaseUrl(input.baseUrl)
    const nextAccountHint = (input.accountHint?.trim() || existing?.account_hint || '账号已登录').slice(0, 64)
    const nextRoles = normalizeRoles(input.roles ?? (existing ? JSON.parse(existing.roles_json) as ProviderRole[] : ['primary', 'fast', 'vision']))
    const existingRows = loadDbRows()
    const nextPriority = Number.isInteger(input.priority)
      ? input.priority!
      : (existing?.priority ?? (existingRows.length === 0 ? 0 : 10))
    const nextEnabled = input.enabled === undefined ? (existing ? existing.enabled : 1) : (input.enabled ? 1 : 0)
    const now = Date.now()

    db.prepare(`
      INSERT INTO providers (id, name, base_url, model, api, auth_type, oauth_provider, oauth_cred_enc, account_hint, api_key_enc, key_hint, roles_json, locality, priority, enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, 'oauth', ?, ?, ?, '', ?, ?, 'external', ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        base_url = excluded.base_url,
        model = excluded.model,
        api = excluded.api,
        auth_type = 'oauth',
        oauth_provider = excluded.oauth_provider,
        oauth_cred_enc = excluded.oauth_cred_enc,
        account_hint = excluded.account_hint,
        api_key_enc = '',
        key_hint = excluded.key_hint,
        roles_json = excluded.roles_json,
        locality = 'external',
        priority = excluded.priority,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `).run(id, nextName, nextBaseUrl, nextModel, input.api, input.oauthProvider, nextCredEnc, nextAccountHint, nextAccountHint, JSON.stringify(nextRoles), nextPriority, nextEnabled, existing?.created_at ?? now, now)

    writeMeta('providers_migrated_v2', '1')
    recordAudit(db, actor, 'provider.oauth_upserted', {
      id,
      oauthProvider: input.oauthProvider,
      name: nextName,
      model: nextModel,
      api: input.api,
      roles: nextRoles,
      priority: nextPriority,
      enabled: nextEnabled === 1,
      credentialUpdated: Boolean(input.credential),
    })

    return {
      id,
      name: nextName,
      baseUrl: nextBaseUrl,
      model: nextModel,
      api: input.api,
      authType: 'oauth',
      oauthProvider: input.oauthProvider,
      accountHint: nextAccountHint,
      oauthExpiresAt: expiresAt,
      keyHint: nextAccountHint,
      roles: nextRoles,
      locality: 'external',
      priority: nextPriority,
      enabled: nextEnabled === 1,
      createdAt: existing?.created_at ?? now,
      updatedAt: now,
    }
  }

  function remove(id: string, actor = 'owner'): boolean {
    if (config.providerLocked) throw new Error('LOCKED')
    let removed = false
    db.exec('BEGIN IMMEDIATE')
    try {
      const res = db.prepare('DELETE FROM providers WHERE id = ?').run(id)
      writeMeta('providers_migrated_v2', '1')
      if (id === 'default') {
        db.prepare("DELETE FROM meta WHERE key IN ('provider_base_url', 'provider_model', 'provider_api_key_enc')").run()
      }
      removed = res.changes > 0
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    if (removed) {
      recordAudit(db, actor, 'provider.removed', { id })
      return true
    }
    return false
  }

  // Backward-compatible single-provider update: ALWAYS binds to the exact resolved primary provider ID.
  function update(
    input: { targetId?: string; baseUrl: string; model: string; api?: ProviderApi; apiKey?: string; locality?: ProviderLocality; executionMode?: ExecutionMode },
    actor = 'owner',
  ): RuntimeProvider {
    if (config.providerLocked) throw new Error('LOCKED')
    // Validate executionMode lock BEFORE mutating provider rows so rejected 403 requests never partially persist!
    if (input.executionMode && config.orgPolicy.requireWriteApproval) {
      throw new Error('LOCKED')
    }
    const rows = loadDbRows()
    const targetId = input.targetId?.trim() || resolvePrimaryDbRow()?.id || 'default'
    const currentPrimary = rows.find(r => r.id === targetId)
    upsert({
      id: targetId,
      name: currentPrimary?.name ?? '主模型',
      baseUrl: input.baseUrl,
      model: input.model,
      api: input.api,
      apiKey: input.apiKey,
      locality: input.locality,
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

  function updateModel(id: string, model: string, actor = 'owner'): ProviderEntry | null {
    if (config.providerLocked) throw new Error('LOCKED')
    const cleanModel = model.trim()
    if (!cleanModel) throw new Error('模型名称不能为空')
    const existing = db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as ProviderRow | undefined
    if (!existing) return null
    const now = Date.now()
    db.prepare('UPDATE providers SET model = ?, updated_at = ? WHERE id = ?').run(cleanModel, now, id)
    if (id === 'default') writeMeta('provider_model', cleanModel)
    recordAudit(db, actor, 'provider.model_updated', { id, model: cleanModel })
    return rowToEntry({ ...existing, model: cleanModel, updated_at: now })
  }

  function setPrimary(id: string, actor = 'owner'): ProviderEntry | null {
    if (config.providerLocked) throw new Error('LOCKED')
    const rows = loadDbRows()
    const target = rows.find(r => r.id === id)
    if (!target) return null
    const now = Date.now()
    db.exec('BEGIN IMMEDIATE')
    try {
      let nextPrio = 10
      for (const r of rows) {
        if (r.id === id) {
          const roles = normalizeRoles([...(JSON.parse(r.roles_json) as ProviderRole[]), 'primary'])
          db.prepare('UPDATE providers SET priority = 0, enabled = 1, roles_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(roles), now, r.id)
        } else {
          db.prepare('UPDATE providers SET priority = ? WHERE id = ?').run(nextPrio, r.id)
          nextPrio += 10
        }
      }
      db.exec('COMMIT')
    } catch (err) {
      db.exec('ROLLBACK')
      throw err
    }
    recordAudit(db, actor, 'provider.primary_switched', { id })
    const updated = db.prepare('SELECT * FROM providers WHERE id = ?').get(id) as unknown as ProviderRow
    return rowToEntry(updated)
  }

  return {
    get,
    getById,
    getOAuthCredential,
    updateOAuthCredential,
    list,
    status,
    resolveRole,
    allSecrets,
    upsert,
    upsertOAuth,
    updateModel,
    setPrimary,
    remove,
    update,
    setExecutionMode,
  }
}

export type ProviderStore = ReturnType<typeof createProviderStore>
