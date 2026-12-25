import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase, SCHEMA_VERSION } from '../packages/server/db.ts'
import { computeActionHash } from '../packages/server/executors/types.ts'

function headersFor(host: string, extra: Record<string, string> = {}) {
  return {
    host,
    'x-dao-client': 'test',
    'idempotency-key': randomUUID(),
    ...extra,
  }
}

test('SQLite migration upgrades legacy v0 tables and allows concurrent read-only hot backup', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-db-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  // Simulate legacy v0 database schema without user_version.
  const legacy = new DatabaseSync(join(dir, 'dao.db'))
  legacy.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL);
  `)
  legacy.close()

  const db = openDatabase(dir)
  t.after(() => db.close())
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
  assert.equal(version, SCHEMA_VERSION)

  // Verify WAL allows a concurrent reader (backup / CLI helper) without locking_mode=EXCLUSIVE blocking.
  const reader = new DatabaseSync(join(dir, 'dao.db'), { readOnly: true })
  t.after(() => reader.close())
  const tables = (reader.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map(r => r.name)
  for (const required of ['meta', 'pairing_codes', 'sessions', 'jobs', 'approvals', 'artifacts', 'idempotency_keys', 'audit_events']) {
    assert.ok(tables.includes(required), `missing table ${required}`)
  }
})

test('Decoupled pairing codes, rate limiting, Cookie/Bearer dual auth, and single-device revocation', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-auth-'))
  const config = configuration({ DAO_HOME: home, DEEPSEEK_API_KEY: 'test-key' })
  const app = createApp(config, {
    rateLimit: { rateWindowMs: 60_000, maxAttemptsPerWindow: 3, baseLockoutMs: 5_000 },
  })
  t.after(async () => {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  const bootstrapCode = app.dao.auth.bootstrapCode!
  assert.ok(bootstrapCode)
  const initialInstanceId = app.dao.auth.instanceId

  // Pair device 1 via Cookie.
  const p1 = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: headersFor(config.origin.host),
    payload: { token: bootstrapCode, deviceName: 'MacBook', mode: 'cookie' },
  })
  assert.equal(p1.statusCode, 200)
  const cookie1 = 'dao_session=' + p1.cookies[0]!.value

  // Reusing the same one-time code must fail.
  const reuse = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: headersFor(config.origin.host),
    payload: { token: bootstrapCode, deviceName: 'Replay' },
  })
  assert.equal(reuse.statusCode, 401)

  // Mint a second short-lived code via authenticated API; instanceId and existing cookie remain intact.
  const issued = await app.inject({
    method: 'POST',
    url: '/api/pairing-codes',
    headers: headersFor(config.origin.host, { cookie: cookie1 }),
    payload: { label: 'iPhone', ttlMinutes: 5 },
  })
  assert.equal(issued.statusCode, 200)
  const code2 = issued.json().code as string

  // Pair device 2 via Bearer token (mobile / HarmonyOS path).
  const p2 = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: headersFor(config.origin.host),
    payload: { token: code2, deviceName: 'iPhone', mode: 'bearer' },
  })
  assert.equal(p2.statusCode, 200)
  const bearer2 = p2.json().accessToken as string
  const session2Id = p2.json().sessionId as string
  assert.ok(bearer2)

  // Both devices can access /api/jobs and see the same immutable instanceId.
  const jobs1 = await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, cookie: cookie1 } })
  const jobs2 = await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, authorization: `Bearer ${bearer2}` } })
  assert.equal(jobs1.statusCode, 200)
  assert.equal(jobs2.statusCode, 200)
  assert.equal(jobs1.json().instanceId, initialInstanceId)
  assert.equal(jobs2.json().instanceId, initialInstanceId)

  // List sessions and revoke device 2 from device 1.
  const listRes = await app.inject({ method: 'GET', url: '/api/sessions', headers: { host: config.origin.host, cookie: cookie1 } })
  assert.equal(listRes.json().sessions.length, 2)

  const revokeRes = await app.inject({
    method: 'POST',
    url: `/api/sessions/${session2Id}/revoke`,
    headers: headersFor(config.origin.host, { cookie: cookie1 }),
    payload: {},
  })
  assert.equal(revokeRes.statusCode, 200)

  // Device 2 is blocked immediately, while device 1 remains active.
  const jobs2After = await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, authorization: `Bearer ${bearer2}` } })
  const jobs1After = await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, cookie: cookie1 } })
  assert.equal(jobs2After.statusCode, 401)
  assert.equal(jobs1After.statusCode, 200)

  // Rate limit brute-force pairing attempts from a separate caller.
  const brute = () => app.inject({
    method: 'POST',
    url: '/api/pair',
    remoteAddress: '10.0.0.99',
    headers: headersFor(config.origin.host),
    payload: { token: 'wrong-code' },
  })
  assert.equal((await brute()).statusCode, 401)
  assert.equal((await brute()).statusCode, 401)
  assert.equal((await brute()).statusCode, 401)
  assert.equal((await brute()).statusCode, 429)
})

test('Custom DAO_OWNER_LOGIN enforces mesh identity and universal Idempotency-Key covers approvals & actionHash', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-idem-'))
  const config = configuration({
    DAO_HOME: home,
    DEEPSEEK_API_KEY: 'test-key',
    DAO_SOCKET: join(home, 'http.sock'),
    DAO_ORIGIN: 'https://alice.mesh.internal',
    DAO_OWNER_LOGIN: 'alice@corp.internal',
  })

  const content = 'approved-content-v1'
  const expectedHash = computeActionHash({ kind: 'file.write', target: 'doc.md', content })
  let approvedResult: boolean | null = null
  const app = createApp(config, {
    executor: {
      id: 'mock',
      displayName: 'Mock',
      async run(_input, hooks) {
        approvedResult = await hooks.approve({
          kind: 'file.write',
          title: '写入文件 doc.md',
          target: 'doc.md',
          summary: '1 行',
          artifactContent: content,
          actionHash: expectedHash,
        })
        hooks.onText(approvedResult ? 'ok' : 'denied')
      },
    },
  })
  t.after(async () => {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  const meshHeaders = (extra: Record<string, string> = {}) => ({
    host: 'localhost',
    'x-forwarded-host': 'alice.mesh.internal',
    'tailscale-user-login': 'alice@corp.internal',
    'x-dao-client': 'test',
    'idempotency-key': randomUUID(),
    ...extra,
  })

  // Wrong Tailscale owner login must be rejected with 403.
  const wrongOwner = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: meshHeaders({ 'tailscale-user-login': 'owner@dao.invalid' }),
    payload: { token: app.dao.auth.bootstrapCode! },
  })
  assert.equal(wrongOwner.statusCode, 403)

  // Pair as configured owner.
  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: meshHeaders(),
    payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
  })
  assert.equal(pairRes.statusCode, 200)
  const authHeader = { authorization: `Bearer ${pairRes.json().accessToken}` }

  // Enqueue job and wait for approval card.
  const jobKey = randomUUID()
  const enq1 = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: meshHeaders({ ...authHeader, 'idempotency-key': jobKey }),
    payload: { prompt: 'write doc' },
  })
  assert.equal(enq1.statusCode, 200)

  // Reusing jobKey with different prompt returns 422.
  const enqConflict = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: meshHeaders({ ...authHeader, 'idempotency-key': jobKey }),
    payload: { prompt: 'different prompt' },
  })
  assert.equal(enqConflict.statusCode, 422)

  let approvalId = ''
  await t.waitFor(async () => {
    const res = await app.inject({ method: 'GET', url: '/api/jobs', headers: meshHeaders(authHeader) })
    const job = res.json().jobs[0]
    assert.equal(job?.status, 'waiting')
    approvalId = job.approvals[0].id
  })

  // Wrong actionHash must be rejected with 409 (tamper protection).
  const badHash = await app.inject({
    method: 'POST',
    url: `/api/approvals/${approvalId}`,
    headers: meshHeaders(authHeader),
    payload: { decision: 'allow', actionHash: '0'.repeat(64) },
  })
  assert.equal(badHash.statusCode, 409)

  // Valid approval with Idempotency-Key succeeds AND network retry with same key replays 200 (not 409!).
  const approveKey = randomUUID()
  const ok1 = await app.inject({
    method: 'POST',
    url: `/api/approvals/${approvalId}`,
    headers: meshHeaders({ ...authHeader, 'idempotency-key': approveKey }),
    payload: { decision: 'allow', actionHash: expectedHash },
  })
  assert.equal(ok1.statusCode, 200)

  const okRetry = await app.inject({
    method: 'POST',
    url: `/api/approvals/${approvalId}`,
    headers: meshHeaders({ ...authHeader, 'idempotency-key': approveKey }),
    payload: { decision: 'allow', actionHash: expectedHash },
  })
  assert.equal(okRetry.statusCode, 200)
  assert.deepEqual(okRetry.json(), { ok: true })

  // Same key with changed decision returns 422.
  const mismatch = await app.inject({
    method: 'POST',
    url: `/api/approvals/${approvalId}`,
    headers: meshHeaders({ ...authHeader, 'idempotency-key': approveKey }),
    payload: { decision: 'deny', actionHash: expectedHash },
  })
  assert.equal(mismatch.statusCode, 422)

  await t.waitFor(async () => {
    const res = await app.inject({ method: 'GET', url: '/api/jobs', headers: meshHeaders(authHeader) })
    assert.equal(res.json().jobs[0].status, 'completed')
    assert.equal(approvedResult, true)
  })
})
