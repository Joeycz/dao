import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { createScopedOAuthCredentialStore } from '../packages/server/oauth.ts'

function headers(host: string, cookie: string, extra: Record<string, string> = {}) {
  return {
    host,
    'x-dao-client': 'web',
    'idempotency-key': randomUUID(),
    'content-type': 'application/json',
    cookie,
    ...extra,
  }
}

test('Provider auto model discovery supports OpenAI & Anthropic gateways, enforces origin pinning, and blocks redirects', async () => {
  let receivedHeaders: Record<string, string | string[] | undefined> = {}
  const mockUpstream = createServer((req, res) => {
    receivedHeaders = req.headers
    if (req.url === '/redirect/v1/models') {
      res.writeHead(302, { Location: 'http://127.0.0.1:9999/steal' })
      res.end()
      return
    }
    if (req.url === '/anthropic-bearer/v1/models') {
      if (req.headers.authorization !== 'Bearer sk-magpie-secret') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { message: 'send Bearer' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        data: [
          { id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet 4.6' },
          { id: 'claude-opus-4-6', display_name: 'Claude Opus 4.6' },
        ],
      }))
      return
    }
    if (req.url === '/v1/models') {
      if (req.headers.authorization !== 'Bearer sk-openai-test') {
        res.writeHead(401, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: 'unauthorized' }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        data: [
          { id: 'text-embedding-3-small', owned_by: 'openai' },
          { id: 'gpt-4o', owned_by: 'openai' },
          { id: 'deepseek-chat', owned_by: 'deepseek' },
        ],
      }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(r => mockUpstream.listen(0, '127.0.0.1', () => r()))
  const port = (mockUpstream.address() as { port: number }).port

  const dir = mkdtempSync(join(tmpdir(), 'dao-models-'))
  const cfg = configuration({ DAO_HOME: dir, DAO_LOCAL_CALLERS: 'off' })
  const host = cfg.origin.host
  const app = createApp(cfg)

  try {
    const pairRes = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'web', 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
      payload: { token: app.dao.auth.bootstrapCode! },
    })
    assert.equal(pairRes.statusCode, 200)
    const cookie = pairRes.headers['set-cookie']!.toString().split(';')[0]!

    // 1. OpenAI-compatible discovery puts chat models before embeddings and marks vision models
    const openaiRes = await app.inject({
      method: 'POST',
      url: '/api/providers/models',
      headers: headers(host, cookie),
      payload: {
        baseUrl: `http://127.0.0.1:${port}`,
        api: 'openai-completions',
        apiKey: 'sk-openai-test',
      },
    })
    assert.equal(openaiRes.statusCode, 200)
    const openaiData = openaiRes.json() as { ok: true; models: Array<{ id: string; supportsImage?: boolean }> }
    assert.deepEqual(openaiData.models.map(m => m.id), ['deepseek-chat', 'gpt-4o', 'text-embedding-3-small'])
    assert.equal(openaiData.models.find(m => m.id === 'gpt-4o')?.supportsImage, true)

    // 2. Anthropic-compatible gateway requiring Bearer fallback works cleanly
    const anthRes = await app.inject({
      method: 'POST',
      url: '/api/providers/models',
      headers: headers(host, cookie),
      payload: {
        baseUrl: `http://127.0.0.1:${port}/anthropic-bearer`,
        api: 'anthropic-messages',
        apiKey: 'sk-magpie-secret',
      },
    })
    assert.equal(anthRes.statusCode, 200)
    const anthData = anthRes.json() as { ok: true; models: Array<{ id: string; name?: string }> }
    assert.equal(anthData.models.length, 2)
    assert.equal(anthData.models[0]?.id, 'claude-opus-4-6')
    assert.equal(receivedHeaders['anthropic-version'], '2023-06-01')

    // 3. HTTP 3xx redirect blocked for credential safety
    const redirRes = await app.inject({
      method: 'POST',
      url: '/api/providers/models',
      headers: headers(host, cookie),
      payload: {
        baseUrl: `http://127.0.0.1:${port}/redirect`,
        api: 'openai-completions',
        apiKey: 'sk-openai-test',
      },
    })
    assert.equal(redirRes.statusCode, 400)
    assert.match((redirRes.json() as { error: string }).error, /重定向/)

    // 4. Save provider, then verify saved key reuse works on SAME origin and is BLOCKED on DIFFERENT origin
    const saveRes = await app.inject({
      method: 'POST',
      url: '/api/provider',
      headers: headers(host, cookie),
      payload: {
        baseUrl: `http://127.0.0.1:${port}`,
        model: 'gpt-4o',
        api: 'openai-completions',
        apiKey: 'sk-openai-test',
      },
    })
    assert.equal(saveRes.statusCode, 200)

    const sameOriginReuse = await app.inject({
      method: 'POST',
      url: '/api/providers/models',
      headers: headers(host, cookie),
      payload: {
        baseUrl: `http://127.0.0.1:${port}`,
        api: 'openai-completions',
        useCurrentPrimary: true,
      },
    })
    assert.equal(sameOriginReuse.statusCode, 200)

    const diffOriginReuse = await app.inject({
      method: 'POST',
      url: '/api/providers/models',
      headers: headers(host, cookie),
      payload: {
        baseUrl: 'https://evil.example.com/v1',
        api: 'openai-completions',
        useCurrentPrimary: true,
      },
    })
    assert.equal(diffOriginReuse.statusCode, 400)
    assert.match((diffOriginReuse.json() as { error: string }).error, /域名已变更/)
  } finally {
    await app.close()
    await new Promise<void>(r => mockUpstream.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OAuth accounts (Codex, Claude Code, Copilot, Kimi): catalog, interactive flow, encrypted persistence, refresh store, and model switching', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-oauth-'))
  const cfg = configuration({ DAO_HOME: dir, DAO_LOCAL_CALLERS: 'off' })
  const host = cfg.origin.host
  const app = createApp(cfg)

  try {
    const pairRes = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'web', 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
      payload: { token: app.dao.auth.bootstrapCode! },
    })
    assert.equal(pairRes.statusCode, 200)
    const cookie = pairRes.headers['set-cookie']!.toString().split(';')[0]!

    // 1. OAuth catalog lists Codex, Claude Code, GitHub Copilot, Kimi Code with Pi built-in models
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/oauth/providers',
      headers: { host, cookie },
    })
    assert.equal(listRes.statusCode, 200)
    const catalog = (listRes.json() as { providers: Array<{ id: string; defaultModel: string; models: Array<{ id: string }> }> }).providers
    assert.deepEqual(catalog.map(p => p.id), ['openai-codex', 'anthropic', 'github-copilot', 'kimi-coding'])
    for (const p of catalog) {
      assert.ok(p.models.length > 0, `expected built-in models for ${p.id}`)
    }

    // 2. Starting Anthropic copy_code flow returns authUrl + waiting_input immediately without external network calls
    const startAnth = await app.inject({
      method: 'POST',
      url: '/api/oauth/start',
      headers: headers(host, cookie),
      payload: { oauthProvider: 'anthropic', method: 'copy_code' },
    })
    assert.equal(startAnth.statusCode, 200)
    const anthFlow = (startAnth.json() as { flow: { flowId: string; status: string; authUrl: string; promptPlaceholder: string } }).flow
    assert.equal(anthFlow.status, 'waiting_input')
    assert.match(anthFlow.authUrl, /^https:\/\/claude\.ai\/oauth\/authorize\?/)
    assert.match(anthFlow.authUrl, /code_challenge_method=S256/)
    assert.equal(anthFlow.promptPlaceholder, 'code#state')

    const cancelAnth = await app.inject({
      method: 'POST',
      url: `/api/oauth/flows/${anthFlow.flowId}/cancel`,
      headers: headers(host, cookie),
      payload: {},
    })
    assert.equal(cancelAnth.statusCode, 200)

    // 3. Encrypted OAuth credential persistence, secret scrubbing, and Pi CredentialStore token refresh round-trip
    const fakeAccess = 'oauth-secret-access-token-xyz123456'
    const fakeRefresh = 'oauth-secret-refresh-token-abc789012'
    const saved = app.dao.provider.upsertOAuth({
      id: 'oauth-openai-codex',
      oauthProvider: 'openai-codex',
      name: 'Codex（ChatGPT 账号）',
      baseUrl: 'https://chatgpt.com/backend-api',
      model: 'gpt-6.3-astra',
      api: 'openai-codex-responses',
      credential: {
        type: 'oauth',
        access: fakeAccess,
        refresh: fakeRefresh,
        expires: Date.now() + 3600_000,
        accountId: 'acct_demo_9999',
      },
      accountHint: '账号 acct_d…9999',
      priority: 0,
    })
    assert.equal(saved.authType, 'oauth')
    assert.equal(saved.oauthProvider, 'openai-codex')

    // Raw tokens must NEVER appear in SQLite columns, provider list, or audit log; MUST appear in allSecrets()
    const rawRow = app.dao.db.prepare('SELECT oauth_cred_enc, key_hint FROM providers WHERE id = ?').get('oauth-openai-codex') as { oauth_cred_enc: string; key_hint: string }
    assert.ok(!rawRow.oauth_cred_enc.includes(fakeAccess))
    assert.ok(!rawRow.oauth_cred_enc.includes(fakeRefresh))
    const providersRes = await app.inject({ method: 'GET', url: '/api/providers', headers: { host, cookie } })
    assert.ok(!providersRes.body.includes(fakeAccess))
    assert.ok(!providersRes.body.includes(fakeRefresh))
    const secrets = app.dao.provider.allSecrets()
    assert.ok(secrets.includes(fakeAccess))
    assert.ok(secrets.includes(fakeRefresh))

    // Scoped CredentialStore supports Pi's serialized modify() token rotation and persists encrypted to SQLite
    const credStore = createScopedOAuthCredentialStore(app.dao.provider, 'oauth-openai-codex', 'openai-codex')
    const initialCred = await credStore.read('openai-codex')
    assert.equal(initialCred?.type, 'oauth')
    assert.equal(initialCred?.access, fakeAccess)
    await credStore.modify('openai-codex', async cur => ({
      ...(cur as { type: 'oauth'; access: string; refresh: string; expires: number }),
      access: 'rotated-access-token-new999',
      refresh: 'rotated-refresh-token-new999',
      expires: Date.now() + 7200_000,
    }))
    const reloaded = app.dao.provider.getOAuthCredential('oauth-openai-codex')
    assert.equal(reloaded?.access, 'rotated-access-token-new999')
    assert.equal(reloaded?.refresh, 'rotated-refresh-token-new999')

    // 4. Discover OAuth models via POST /api/providers/models and switch model without re-login
    const oauthModelsRes = await app.inject({
      method: 'POST',
      url: '/api/providers/models',
      headers: headers(host, cookie),
      payload: { providerId: 'oauth-openai-codex' },
    })
    assert.equal(oauthModelsRes.statusCode, 200)
    const oauthModels = (oauthModelsRes.json() as { models: Array<{ id: string }> }).models
    assert.ok(oauthModels.some(m => m.id === 'gpt-6-astra'))

    const switchModelRes = await app.inject({
      method: 'POST',
      url: '/api/providers/oauth-openai-codex/model',
      headers: headers(host, cookie),
      payload: { model: 'gpt-6-astra' },
    })
    assert.equal(switchModelRes.statusCode, 200)
    assert.equal(app.dao.provider.get().model, 'gpt-6-astra')

    // 5. Configuring an API-key provider via POST /api/provider preserves the OAuth account instead of overwriting it
    const addApiRes = await app.inject({
      method: 'POST',
      url: '/api/provider',
      headers: headers(host, cookie),
      payload: {
        baseUrl: 'https://api.deepseek.com',
        model: 'deepseek-chat',
        api: 'openai-completions',
        apiKey: 'sk-ds-primary',
      },
    })
    assert.equal(addApiRes.statusCode, 200)
    const allEntries = app.dao.provider.list()
    assert.equal(allEntries.length, 2)
    assert.equal(allEntries[0]?.id, 'default')
    assert.ok(allEntries.some(e => e.id === 'oauth-openai-codex' && e.authType === 'oauth'))

    // Switching primary back to Codex OAuth via POST /api/providers/:id/primary works cleanly
    const primaryRes = await app.inject({
      method: 'POST',
      url: '/api/providers/oauth-openai-codex/primary',
      headers: headers(host, cookie),
      payload: {},
    })
    assert.equal(primaryRes.statusCode, 200)
    assert.equal(app.dao.provider.get().id, 'oauth-openai-codex')
    assert.equal(app.dao.provider.get().authType, 'oauth')
  } finally {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
