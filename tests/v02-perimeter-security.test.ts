import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { createLlmProxy } from '../packages/server/llm-proxy.ts'
import { createProviderStore } from '../packages/server/provider.ts'
import {
  createRemoteSandboxBashOperations,
  runLocalShellCommand,
  startSandboxWorker,
} from '../packages/server/sandbox-worker.ts'
import { openDatabase } from '../packages/server/db.ts'

test('Out-of-band LLM egress proxy injects real API key while revoking single-turn dummy leases', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-proxy-'))
  let seenAuth = ''
  let seenUrl = ''
  const upstream = createServer((req, res) => {
    seenAuth = req.headers.authorization || ''
    seenUrl = req.url || ''
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ ok: true }))
  })
  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done))
  const addr = upstream.address()
  assert(addr && typeof addr !== 'string')

  const db = openDatabase(dir)
  const cfg = configuration({
    DAO_HOME: dir,
    DEEPSEEK_API_KEY: 'real-secret-api-key-999',
    DAO_BASE_URL: `http://127.0.0.1:${addr.port}/v1`,
  })
  const provider = createProviderStore(db, cfg, 'a'.repeat(64))
  const proxy = createLlmProxy(provider)

  t.after(async () => {
    await proxy.close()
    db.close()
    upstream.close()
    upstream.closeAllConnections()
    rmSync(dir, { recursive: true, force: true })
  })

  const lease = await proxy.issueLease()
  assert.ok(lease.token.startsWith('dao-lease-'))
  assert.ok(!lease.token.includes('real-secret-api-key-999'))

  const res = await fetch(`${lease.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lease.token}` },
    body: JSON.stringify({ model: 'deepseek-flash', messages: [] }),
  })
  assert.equal(res.status, 200)
  assert.equal(seenAuth, 'Bearer real-secret-api-key-999')
  assert.equal(seenUrl, '/v1/chat/completions')

  // Revoking the turn lease immediately rejects any replay.
  lease.revoke()
  const afterRevoke = await fetch(`${lease.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${lease.token}` },
    body: JSON.stringify({}),
  })
  assert.equal(afterRevoke.status, 401)
})

test('Isolated sandbox-worker executes bash over Unix socket with clean env and respects AbortSignal', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-sbx-'))
  const workspace = join(dir, 'workspace')
  const socketPath = join(dir, 'exec.sock')
  const worker = await startSandboxWorker({ socketPath, workspaceRoot: workspace })
  t.after(async () => {
    await worker.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const ops = createRemoteSandboxBashOperations({
    socketPath,
    jobId: 'job-sbx-1',
    getSecrets: () => ['super-secret-value'],
  })

  let out = ''
  const res = await ops.exec('pwd && echo "KEY=${DEEPSEEK_API_KEY:-NONE}" && echo "LEAK=super-secret-value"', '/workspace', {
    onData: buf => { out += buf.toString('utf8') },
  })
  assert.equal(res.exitCode, 0)
  assert.match(out, /KEY=NONE/)
  assert.match(out, /LEAK=\[REDACTED\]/)
  assert.ok(!out.includes('super-secret-value'))

  // AbortSignal terminates a long-running command cleanly.
  const ac = new AbortController()
  setTimeout(() => ac.abort(new Error('cancel')), 150)
  const started = Date.now()
  await assert.rejects(
    ops.exec('sleep 20', '/workspace', { onData: () => {}, signal: ac.signal }),
  )
  assert.ok(Date.now() - started < 3000)
})

test('Kernel local-caller guard blocks Dao-spawned bash child process from calling human-only APIs', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-caller-'))
  const config = configuration({
    DAO_HOME: home,
    DEEPSEEK_API_KEY: 'test-key-123456',
    DAO_LOCAL_CALLERS: 'on',
  })
  const app = createApp(config)
  await app.listen({ host: '127.0.0.1', port: 0 })
  const addr = app.server.address()
  assert(addr && typeof addr !== 'string')
  config.origin.port = String(addr.port)
  const host = `127.0.0.1:${addr.port}`

  t.after(async () => {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  // Pair via in-memory inject to obtain a valid Bearer token (simulating worst-case stolen token).
  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer', deviceName: 'Owner' },
  })
  assert.equal(pairRes.statusCode, 200)
  const token = pairRes.json().accessToken as string

  // Spawn a real bash child process (exact same lineage as Pi's bash tool) trying to call human-only /api/pairing-codes!
  const workspace = join(home, 'workspace')
  let cmdOut = ''
  const script = `node -e 'fetch("http://${host}/api/pairing-codes", { method: "POST", headers: { "Content-Type": "application/json", "Authorization": "Bearer ${token}", "X-Dao-Client": "agent", "Idempotency-Key": "${randomUUID()}" }, body: "{}" }).then(async r => console.log("STATUS:" + r.status + ":" + await r.text()))'`
  const execRes = await runLocalShellCommand({
    command: script,
    workspaceRoot: workspace,
    jobId: 'attack-job',
    onData: buf => { cmdOut += buf.toString('utf8') },
  })
  assert.equal(execRes.exitCode, 0)
  assert.match(cmdOut, /STATUS:403:.*仅限人类/)

  // Verify audit trail recorded the blocked agent escalation attempt.
  const auditRow = app.dao.db.prepare("SELECT event_type FROM audit_events WHERE event_type = 'security.agent_caller_blocked'").get() as { event_type: string } | undefined
  assert.equal(auditRow?.event_type, 'security.agent_caller_blocked')
})

test('POST /api/execution-mode defaults safely in native-local, supports sandbox mode, and respects orgPolicy lock', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-mode-'))
  const policyPath = join(home, 'org-policy.json')
  writeFileSync(policyPath, JSON.stringify({ requireWriteApproval: true }))

  // 1. Fresh native-local install without isolated sandbox defaults to confirm-writes (never silently autonomous).
  const cfg1 = configuration({ DAO_HOME: join(home, 'personal'), DEEPSEEK_API_KEY: 'k' })
  assert.equal(cfg1.deployProfile, 'native-local')
  assert.equal(cfg1.executionMode, 'confirm-writes')
  const app1 = createApp(cfg1)
  t.after(async () => { await app1.close() })
  assert.equal(app1.dao.provider.get().executionMode, 'confirm-writes')
  assert.equal(app1.dao.provider.get().isolationLevel, 'native-local')

  const p1 = await app1.inject({
    method: 'POST',
    url: '/api/pair',
    headers: { host: cfg1.origin.host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { token: app1.dao.auth.bootstrapCode!, mode: 'bearer' },
  })
  const auth1 = { host: cfg1.origin.host, authorization: `Bearer ${p1.json().accessToken}`, 'x-dao-client': 'test' }

  const toggleRes = await app1.inject({
    method: 'POST',
    url: '/api/execution-mode',
    headers: { ...auth1, 'idempotency-key': randomUUID() },
    payload: { mode: 'autonomous' },
  })
  assert.equal(toggleRes.statusCode, 200)
  assert.equal(toggleRes.json().provider.executionMode, 'autonomous')

  // 2. Sandbox-backed docker-local defaults to autonomous, reports live sandbox health, and allows host pairing without Linux /proc PID lookup!
  const sbxDir = join(home, 'sbx')
  const sbxSock = join(sbxDir, 'exec.sock')
  const worker = await startSandboxWorker({ socketPath: sbxSock, workspaceRoot: join(sbxDir, 'workspace') })
  t.after(async () => { await worker.close() })
  const cfgDocker = configuration({
    DAO_HOME: join(home, 'docker'),
    DEEPSEEK_API_KEY: 'k',
    DAO_SANDBOX_SOCKET: sbxSock,
  }, ['node', 'main.ts', '--container'])
  assert.equal(cfgDocker.deployProfile, 'docker-local')
  assert.equal(cfgDocker.executionMode, 'autonomous')
  assert.equal(cfgDocker.localCallerGuard, false)
  const appDocker = createApp(cfgDocker)
  t.after(async () => { await appDocker.close() })
  await appDocker.listen({ host: '127.0.0.1', port: 0 })
  const dAddr = appDocker.server.address()
  assert(dAddr && typeof dAddr !== 'string')
  cfgDocker.origin.port = String(dAddr.port)
  const dHealth = await (await fetch(`${cfgDocker.origin.origin}/api/health`)).json() as {
    deployProfile: string; sandboxHealthy: boolean; isolationLevel: string
  }
  assert.equal(dHealth.deployProfile, 'docker-local')
  assert.equal(dHealth.sandboxHealthy, true)
  assert.equal(dHealth.isolationLevel, 'container-sandbox')
  const dPair = await fetch(`${cfgDocker.origin.origin}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ token: appDocker.dao.auth.bootstrapCode!, mode: 'bearer' }),
  })
  assert.equal(dPair.status, 200)

  // When sandbox worker goes down, sandboxHealthy flips false and remote bash refuses fallback to host shell!
  await worker.close()
  const brokenOps = createRemoteSandboxBashOperations({ socketPath: sbxSock, jobId: 'broken-1' })
  await assert.rejects(() => brokenOps.exec('echo hi', '/workspace', { onData: () => {} }), /独立执行沙箱不可用/)

  // 3. Enterprise orgPolicy with requireWriteApproval=true forces confirm-writes even with sandbox and blocks weakening.
  const cfg2 = configuration({ DAO_HOME: join(home, 'corp'), DEEPSEEK_API_KEY: 'k', DAO_SANDBOX_SOCKET: sbxSock, DAO_ORG_POLICY_PATH: policyPath })
  const app2 = createApp(cfg2)
  t.after(async () => {
    await app2.close()
    rmSync(home, { recursive: true, force: true })
  })
  assert.equal(app2.dao.provider.get().executionMode, 'confirm-writes')
  const p2 = await app2.inject({
    method: 'POST',
    url: '/api/pair',
    headers: { host: cfg2.origin.host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { token: app2.dao.auth.bootstrapCode!, mode: 'bearer' },
  })
  const denyToggle = await app2.inject({
    method: 'POST',
    url: '/api/execution-mode',
    headers: { host: cfg2.origin.host, authorization: `Bearer ${p2.json().accessToken}`, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { mode: 'autonomous' },
  })
  assert.equal(denyToggle.statusCode, 403)
})
