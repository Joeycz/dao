import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'

const require = createRequire(import.meta.url)
const connect = require('../packages/desktop/connect.cjs') as {
  CLOUD_PROVIDERS: { id: string; name: string; comingSoon?: boolean }[]
  parseConnectInput: (raw: string) => { ok: boolean; origin?: string; code?: string | null; error?: string }
  buildInstallCommand: (mode: string, domain?: string) => string
  buildAgentDeployPrompt: (providerName: string, mode?: string) => string
  isAllowedAppRequestUrl: (rawUrl: string, activeOrigin: string) => boolean
  canInvokeSetupIpc: (senderUrl: string, onboardingFileUrl: string) => boolean
}

test('GET /api/health and encrypted live POST /api/provider hot-reload without restart', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-prov-'))
  const modelServer = createServer((req, res) => {
    if (req.url === '/v1/models') {
      if (req.headers.authorization === 'Bearer live-secret-key-9876') {
        return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'deepseek-chat' }] }))
      }
      return res.writeHead(401).end('unauthorized')
    }
    res.writeHead(404).end()
  })
  await new Promise<void>(done => modelServer.listen(0, '127.0.0.1', done))
  const addr = modelServer.address()
  assert(addr && typeof addr !== 'string')
  const mockBaseUrl = `http://127.0.0.1:${addr.port}/v1`

  const config = configuration({ DAO_HOME: home })
  const app = createApp(config)
  t.after(async () => {
    await app.close()
    modelServer.close()
    modelServer.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })

  // 1. Unauthenticated /api/health works for Desktop probe and reports unconfigured.
  const healthBefore = await app.inject({ method: 'GET', url: '/api/health', headers: { host: config.origin.host } })
  assert.equal(healthBefore.statusCode, 200)
  assert.equal(healthBefore.json().service, 'dao')
  assert.equal(healthBefore.json().configured, false)

  // Pair first device.
  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: { host: config.origin.host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer', deviceName: 'Mac' },
  })
  assert.equal(pairRes.statusCode, 200)
  const auth = { host: config.origin.host, authorization: `Bearer ${pairRes.json().accessToken}` }

  // 2. Enqueueing before configuring model fails cleanly with 503.
  const beforeJob = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { ...auth, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { prompt: 'hello' },
  })
  assert.equal(beforeJob.statusCode, 503)

  // 3. Invalid API key fails testConnection probe and does not save.
  const badSave = await app.inject({
    method: 'POST',
    url: '/api/provider',
    headers: { ...auth, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { baseUrl: mockBaseUrl, model: 'deepseek-chat', apiKey: 'wrong-key', testConnection: true },
  })
  assert.equal(badSave.statusCode, 400)
  assert.equal(app.dao.provider.get().configured, false)

  // 4. Valid API key saves encrypted in SQLite, never echoes plaintext, and hot-reloads immediately.
  const okSave = await app.inject({
    method: 'POST',
    url: '/api/provider',
    headers: { ...auth, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { baseUrl: mockBaseUrl, model: 'deepseek-chat', apiKey: 'live-secret-key-9876', testConnection: true },
  })
  assert.equal(okSave.statusCode, 200)
  assert.equal(okSave.json().provider.configured, true)
  assert.equal(okSave.json().provider.keyHint, 'liv••••9876')
  assert.doesNotMatch(okSave.body, /live-secret-key-9876/)

  // Verify stored SQLite value is encrypted (not plaintext).
  const encRow = app.dao.db.prepare("SELECT value FROM meta WHERE key = 'provider_api_key_enc'").get() as { value: string }
  assert.ok(encRow?.value)
  assert.doesNotMatch(encRow.value, /live-secret-key-9876/)

  // Verify pairing-codes response includes dao://connect?... link.
  const codeRes = await app.inject({
    method: 'POST',
    url: '/api/pairing-codes',
    headers: { ...auth, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { label: 'desktop' },
  })
  assert.equal(codeRes.statusCode, 200)
  assert.match(codeRes.json().connectUrl, /^dao:\/\/connect\?url=/)

  // Restart a fresh server instance against the same DAO_HOME -> encrypted provider config restores automatically.
  await app.close()
  const app2 = createApp(configuration({ DAO_HOME: home }))
  t.after(() => app2.close())
  assert.equal(app2.dao.provider.get().configured, true)
  assert.equal(app2.dao.provider.get().apiKey, 'live-secret-key-9876')
  assert.equal(app2.dao.provider.get().model, 'deepseek-chat')
})

test('DAO_LOCK_PROVIDER=1 prevents Web UI from overwriting enterprise provider configuration', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-lock-'))
  const config = configuration({ DAO_HOME: home, DEEPSEEK_API_KEY: 'corp-key-1234', DAO_LOCK_PROVIDER: '1' })
  const app = createApp(config)
  t.after(async () => {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: { host: config.origin.host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
  })
  const auth = { host: config.origin.host, authorization: `Bearer ${pairRes.json().accessToken}` }

  const res = await app.inject({
    method: 'POST',
    url: '/api/provider',
    headers: { ...auth, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { baseUrl: 'https://evil.example/v1', model: 'x', apiKey: 'override' },
  })
  assert.equal(res.statusCode, 403)
  assert.equal(app.dao.provider.get().apiKey, 'corp-key-1234')
})

test('Desktop connect.cjs parses dao://connect strings, enforces own-page IPC boundary, and lists domestic clouds', () => {
  const parsedLink = connect.parseConnectInput('dao://connect?url=https%3A%2F%2Fdao.mesh.internal&code=abc-123')
  assert.deepEqual(parsedLink, { ok: true, origin: 'https://dao.mesh.internal', code: 'abc-123' })

  const parsedBare = connect.parseConnectInput('dao.mesh.internal')
  assert.deepEqual(parsedBare, { ok: true, origin: 'http://dao.mesh.internal', code: null })

  assert.equal(connect.parseConnectInput('javascript:alert(1)').ok, false)
  assert.equal(connect.parseConnectInput('dao://evil?url=http://x').ok, false)

  // Own-page IPC boundary: remote Dao web page must NEVER be allowed to invoke setup IPC.
  const onboardingUrl = 'file:///app/packages/desktop/onboarding.html'
  assert.equal(connect.canInvokeSetupIpc('file:///app/packages/desktop/onboarding.html?mode=offline', onboardingUrl), true)
  assert.equal(connect.canInvokeSetupIpc('http://dao.mesh.internal/', onboardingUrl), false)
  assert.equal(connect.canInvokeSetupIpc('file:///tmp/evil.html', onboardingUrl), false)

  // Request filter allows active origin + data: URIs, blocks cross-origin.
  assert.equal(connect.isAllowedAppRequestUrl('data:image/svg+xml;base64,PHN2Zz4=', 'http://dao.mesh.internal'), true)
  assert.equal(connect.isAllowedAppRequestUrl('http://dao.mesh.internal/api/jobs', 'http://dao.mesh.internal'), true)
  assert.equal(connect.isAllowedAppRequestUrl('https://evil.example/x.js', 'http://dao.mesh.internal'), false)

  const ids = connect.CLOUD_PROVIDERS.map(p => p.id)
  for (const required of ['aliyun', 'tencent', 'volcengine', 'huawei', 'custom', 'dao-cloud']) {
    assert.ok(ids.includes(required), `missing cloud provider ${required}`)
  }
  assert.match(connect.buildInstallCommand('mesh-proxy', 'mesh.test.cn'), /DAO_MESH_TLS=proxy/)
  assert.match(connect.buildAgentDeployPrompt('阿里云 ECS', 'mesh-proxy'), /dao:\/\/connect/)
})
