import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ProviderStatus } from '../shared/protocol.ts'
import type { Config } from './config.ts'
import { recordAudit } from './db.ts'

export interface RuntimeProvider {
  apiKey: string
  baseUrl: string
  model: string
  configured: boolean
  locked: boolean
  keyHint: string | null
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

export function createProviderStore(db: DatabaseSync, config: Config, sessionSecret: string) {
  const encKey = Buffer.from(hkdfSync('sha256', Buffer.from(sessionSecret, 'hex'), Buffer.from('dao-provider-v1'), Buffer.from('aes-256-gcm'), 32))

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

  let currentApiKey = config.apiKey
  let currentBaseUrl = config.baseUrl
  let currentModel = config.model

  // Load persisted overrides unless enterprise locked provider config via env.
  if (!config.providerLocked) {
    const savedBaseUrl = readMeta('provider_base_url')
    const savedModel = readMeta('provider_model')
    const savedEncKey = readMeta('provider_api_key_enc')
    if (savedBaseUrl) currentBaseUrl = savedBaseUrl
    if (savedModel) currentModel = savedModel
    if (savedEncKey) {
      try {
        currentApiKey = decrypt(savedEncKey)
      } catch {
        // Ignore undecryptable legacy entry; fall back to env key.
      }
    }
  }

  function get(): RuntimeProvider {
    return {
      apiKey: currentApiKey,
      baseUrl: currentBaseUrl,
      model: currentModel,
      configured: !!currentApiKey,
      locked: config.providerLocked,
      keyHint: maskKey(currentApiKey),
    }
  }

  function status(executorName: string): ProviderStatus {
    const p = get()
    return {
      executor: executorName,
      baseUrl: p.baseUrl,
      model: p.model,
      configured: p.configured,
      locked: p.locked,
      keyHint: p.keyHint,
    }
  }

  function update(input: { baseUrl: string; model: string; apiKey?: string }, actor = 'owner'): RuntimeProvider {
    if (config.providerLocked) {
      throw new Error('LOCKED')
    }
    const nextBaseUrl = normalizeBaseUrl(input.baseUrl)
    const nextModel = input.model.trim()
    if (!nextModel) throw new Error('模型名称不能为空')

    const nextApiKey = input.apiKey !== undefined && input.apiKey.trim() !== ''
      ? input.apiKey.trim()
      : currentApiKey

    if (!nextApiKey) {
      throw new Error('请填写有效的 API Key')
    }

    writeMeta('provider_base_url', nextBaseUrl)
    writeMeta('provider_model', nextModel)
    if (input.apiKey !== undefined && input.apiKey.trim() !== '') {
      writeMeta('provider_api_key_enc', encrypt(nextApiKey))
    }

    currentBaseUrl = nextBaseUrl
    currentModel = nextModel
    currentApiKey = nextApiKey

    recordAudit(db, actor, 'provider.updated', {
      baseUrl: nextBaseUrl,
      model: nextModel,
      keyUpdated: !!(input.apiKey && input.apiKey.trim()),
    })
    return get()
  }

  return {
    get,
    status,
    update,
  }
}

export type ProviderStore = ReturnType<typeof createProviderStore>
