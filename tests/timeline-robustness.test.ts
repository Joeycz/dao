import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase } from '../packages/server/db.ts'
import { computeActionHash } from '../packages/server/executors/types.ts'

async function pairBearer(app: ReturnType<typeof createApp>, host: string) {
  const code = app.dao.auth.bootstrapCode || app.dao.auth.issuePairingCode('test').code
  const res = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { token: code, mode: 'bearer', deviceName: 'test-device' },
  })
  assert.equal(res.statusCode, 200)
  return `Bearer ${res.json().accessToken}`
}

test('Pagination, lazy artifact loading, incremental SSE catch-up, and NotificationSink hooks', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-tl-'))
  const config = configuration({ DAO_HOME: home, DEEPSEEK_API_KEY: 'test-key' })
  const bigPreview = 'A'.repeat(120_000)
  const actionHash = computeActionHash({ kind: 'file.write', target: 'big.txt', content: bigPreview })
  const notified = { approvals: 0, finished: 0 }

  const app = createApp(config, {
    notify: {
      onApprovalCreated() { notified.approvals++ },
      onJobFinished() { notified.finished++ },
    },
    executor: {
      id: 'mock',
      displayName: 'Mock',
      async run(input, hooks) {
        if (input.prompt === 'job-with-artifact') {
          await hooks.approve({
            kind: 'file.write',
            title: '写入 big.txt',
            target: 'big.txt',
            summary: '1 行 · 120000 B',
            artifactContent: bigPreview,
            actionHash,
          })
        }
        hooks.onText(`done:${input.prompt}`)
      },
    },
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const addr = app.server.address()
  assert(addr && typeof addr !== 'string')
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const host = `127.0.0.1:${addr.port}`
  // Align config origin host with bound ephemeral port for real HTTP SSE test.
  config.origin.port = String(addr.port)

  t.after(async () => {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  const authorization = await pairBearer(app, host)

  for (const prompt of ['job-1', 'job-2', 'job-with-artifact']) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { host, authorization, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { prompt },
    })
    assert.equal(res.statusCode, 200)
  }

  // Wait until job-with-artifact pauses at waiting.
  let artifactId = ''
  let approvalId = ''
  await t.waitFor(async () => {
    const page1 = (await app.inject({ method: 'GET', url: '/api/jobs?limit=2', headers: { host, authorization } })).json()
    assert.equal(page1.jobs.length, 2)
    assert.equal(page1.hasMore, true)
    assert.ok(page1.nextBefore > 0)
    const waitingJob = page1.jobs[1]
    assert.equal(waitingJob.status, 'waiting')
    // Big preview MUST NOT be inlined inside /api/jobs payload!
    assert.ok(!JSON.stringify(page1).includes('A'.repeat(1000)))
    approvalId = waitingJob.approvals[0].id
    artifactId = waitingJob.approvals[0].artifactId
    assert.ok(artifactId)
  })

  // Load older page via cursor pagination.
  const latestPage = (await app.inject({ method: 'GET', url: '/api/jobs?limit=2', headers: { host, authorization } })).json()
  const olderPage = (await app.inject({
    method: 'GET',
    url: `/api/jobs?before=${latestPage.nextBefore}&limit=2`,
    headers: { host, authorization },
  })).json()
  assert.equal(olderPage.jobs.length, 1)
  assert.equal(olderPage.jobs[0].prompt, 'job-1')
  assert.equal(olderPage.hasMore, false)

  // Lazy-fetch full artifact content via dedicated endpoint.
  const artifactRes = await app.inject({
    method: 'GET',
    url: `/api/artifacts/${artifactId}`,
    headers: { host, authorization },
  })
  assert.equal(artifactRes.statusCode, 200)
  assert.equal(artifactRes.json().content.length, 120_000)

  // Connect to SSE with Last-Event-ID = latestPage.lastEventId, then approve and verify incremental delta delivery.
  const sseAbort = new AbortController()
  const sseRes = await fetch(`${baseUrl}/api/events?after=${latestPage.lastEventId}`, {
    headers: { authorization },
    signal: sseAbort.signal,
  })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body!.getReader()
  const decoder = new TextDecoder()
  let received = ''
  const pump = (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        received += decoder.decode(value, { stream: true })
      }
    } catch { /* aborted */ }
  })()

  await app.inject({
    method: 'POST',
    url: `/api/approvals/${approvalId}`,
    headers: { host, authorization, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { decision: 'allow', actionHash },
  })

  await t.waitFor(() => {
    assert.match(received, /event: approval\.decided/)
    assert.match(received, /event: job\.delta/)
    assert.match(received, /done:job-with-artifact/)
    assert.match(received, /event: job\.status[\s\S]*"completed"/)
  })
  sseAbort.abort()
  await pump

  assert.equal(notified.approvals, 1)
  assert.equal(notified.finished, 3)

  // Out-of-range future cursor triggers resync event.
  const resyncAbort = new AbortController()
  const resyncRes = await fetch(`${baseUrl}/api/events?after=999999`, {
    headers: { authorization },
    signal: resyncAbort.signal,
  })
  const firstChunk = decoder.decode((await resyncRes.body!.getReader().read()).value)
  assert.match(firstChunk, /event: resync/)
  resyncAbort.abort()
})

test('Per-session SSE connection cap closes oldest stream cleanly', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-sse-cap-'))
  const config = configuration({
    DAO_HOME: home,
    DEEPSEEK_API_KEY: 'test-key',
    DAO_MAX_SSE_PER_SESSION: '2',
  })
  const app = createApp(config)
  await app.listen({ host: '127.0.0.1', port: 0 })
  const addr = app.server.address()
  assert(addr && typeof addr !== 'string')
  config.origin.port = String(addr.port)
  const baseUrl = `http://127.0.0.1:${addr.port}`
  const host = `127.0.0.1:${addr.port}`

  t.after(async () => {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  const authorization = await pairBearer(app, host)
  const aborts = [new AbortController(), new AbortController(), new AbortController()]
  const r1 = (await fetch(`${baseUrl}/api/events`, { headers: { authorization }, signal: aborts[0]!.signal })).body!.getReader()
  await r1.read() // ready
  const r2 = (await fetch(`${baseUrl}/api/events`, { headers: { authorization }, signal: aborts[1]!.signal })).body!.getReader()
  await r2.read() // ready
  const r3 = (await fetch(`${baseUrl}/api/events`, { headers: { authorization }, signal: aborts[2]!.signal })).body!.getReader()
  await r3.read() // ready -> evicts r1

  const nextFromFirst = await r1.read()
  assert.equal(nextFromFirst.done, true)
  for (const a of aborts) a.abort()
})

test('Silence watchdog aborts stalled running job, pauses during waiting, and approval TTL auto-expires', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-wd-'))
  const config = configuration({
    DAO_HOME: home,
    DEEPSEEK_API_KEY: 'test-key',
    DAO_SILENCE_TIMEOUT_MS: '160',
    DAO_APPROVAL_TTL_MS: '260',
  })

  let approvalDecisionInExecutor: boolean | null = null
  const app = createApp(config, {
    executor: {
      id: 'mock',
      displayName: 'Mock',
      async run(input, hooks) {
        if (input.prompt === 'stall-forever') {
          await new Promise<void>((_, reject) => {
            hooks.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
          })
          return
        }
        // Approval waits 260ms (> 160ms silence timeout!) — silence watchdog MUST pause while waiting.
        approvalDecisionInExecutor = await hooks.approve({
          kind: 'file.write',
          title: '写入 expire.md',
          target: 'expire.md',
          summary: 'expire test',
          actionHash: computeActionHash({ kind: 'file.write', target: 'expire.md', content: 'x' }),
        })
        hooks.onText(approvalDecisionInExecutor ? 'allowed' : 'auto-expired')
      },
    },
  })
  t.after(async () => {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  const authorization = await pairBearer(app, config.origin.host)
  const postJob = (prompt: string) => app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { host: config.origin.host, authorization, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { prompt },
  })

  // 1. Stalled job must be killed by silence watchdog.
  await postJob('stall-forever')
  await t.waitFor(async () => {
    const jobs = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, authorization } })).json().jobs
    assert.equal(jobs[0]?.status, 'failed')
    assert.match(jobs[0]?.error ?? '', /超时/)
  })

  // 2. Waiting approval survives past silence timeout (160ms) and cleanly auto-expires at TTL (260ms).
  await postJob('expire-approval')
  await t.waitFor(async () => {
    const jobs = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, authorization } })).json().jobs
    assert.equal(jobs[1]?.status, 'completed')
    assert.equal(jobs[1]?.output, 'auto-expired')
    assert.equal(jobs[1]?.approvals[0]?.decision, 'expired')
    assert.equal(approvalDecisionInExecutor, false)
  })
})

test('Startup recovery fails interrupted jobs without replay and graceful stop respects shutdownGraceMs', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-restart-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  // Seed an interrupted 'running' job directly in SQLite.
  const seedDb = openDatabase(home)
  const now = Date.now()
  seedDb.prepare(
    "INSERT INTO jobs (id, prompt, status, output, error, executor, created_at, updated_at) VALUES (?, 'interrupted', 'running', '', NULL, 'pi', ?, ?)",
  ).run(randomUUID(), now, now)
  seedDb.close()

  const config = configuration({
    DAO_HOME: home,
    DEEPSEEK_API_KEY: 'test-key',
    DAO_SHUTDOWN_GRACE_MS: '120',
  })

  let executed = 0
  const app = createApp(config, {
    executor: {
      id: 'mock',
      displayName: 'Mock',
      async run() {
        executed++
        // Intentionally ignore abort signal to verify shutdown grace window prevents hang.
        await new Promise(() => {})
      },
    },
  })

  const authorization = await pairBearer(app, config.origin.host)
  const jobsBefore = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, authorization } })).json().jobs
  assert.equal(jobsBefore[0].status, 'failed')
  assert.match(jobsBefore[0].error, /服务已中断/)
  assert.equal(executed, 0)

  // Start an uninterruptible job and verify app.close() finishes promptly within shutdownGraceMs.
  await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { host: config.origin.host, authorization, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
    payload: { prompt: 'uninterruptible' },
  })
  await t.waitFor(() => assert.equal(executed, 1))

  const startedStop = Date.now()
  await app.close()
  assert.ok(Date.now() - startedStop < 1000, 'graceful stop must not hang indefinitely')
})
