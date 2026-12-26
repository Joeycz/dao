import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { createBrowserInteractions } from '../packages/server/browser/interactions.ts'
import type { CdpBrowserManager } from '../packages/server/browser/cdp.ts'
import { configuration } from '../packages/server/config.ts'
import { listAuditEvents, openDatabase } from '../packages/server/db.ts'
import { createSecretsVault } from '../packages/server/secrets.ts'

async function reservePort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const addr = srv.address()
  const port = addr && typeof addr !== 'string' ? addr.port : 0
  await new Promise<void>(r => srv.close(() => r()))
  return port
}

test('P1-01: browser takeover and blind-input waits enforce independent timeouts and unblock queue cleanly', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-p1-01-'))
  const db = openDatabase(home)
  const secrets = createSecretsVault(db, 'test-key')
  const emitted: Array<{ type: string; data: unknown }> = []
  const waitStates: Array<{ waiting: boolean; reason?: string }> = []
  const fakeBrowser = {
    async getPageMeta() {
      return { url: 'https://console.aliyun.com/login', origin: 'https://console.aliyun.com', title: 'Login', readyState: 'complete', isHtml: true, textLen: 10 }
    },
  } as unknown as CdpBrowserManager

  const interactions = createBrowserInteractions({
    db,
    browser: fakeBrowser,
    secrets,
    takeoverTimeoutMs: 60,
    blindInputTimeoutMs: 60,
    emit: ev => emitted.push(ev),
  })

  try {
    const ac = new AbortController()
    const hooks = {
      signal: ac.signal,
      onActivity() {},
      onText() {},
      onCheckpoint() {},
      onWaitStateChange(waiting: boolean, reason?: string) { waitStates.push({ waiting, reason }) },
      async approve() { return true },
    }

    const tk = await interactions.requestTakeover({ jobId: 'j1', reason: '请扫码', hooks })
    assert.equal(tk.completed, false)
    assert.match(tk.note || '', /超时/)
    assert.equal(interactions.getPendingTakeover(), null)

    const bf = await interactions.requestBlindInput({
      jobId: 'j2',
      title: '输入密码',
      reason: '登录',
      fields: [{ id: 'password', label: '密码', kind: 'password' }],
      hooks,
    })
    assert.equal(bf.cancelled, true)
    assert.equal(interactions.getPendingBlindInput(), null)

    assert.deepEqual(waitStates, [
      { waiting: true, reason: 'takeover' },
      { waiting: false, reason: undefined },
      { waiting: true, reason: 'blind_input' },
      { waiting: false, reason: undefined },
    ])
    assert.ok(emitted.some(e => e.type === 'browser.takeover.resolved' && (e.data as { status: string }).status === 'timeout'))
    assert.ok(emitted.some(e => e.type === 'browser.blind_input.resolved' && (e.data as { status: string }).status === 'timeout'))

    const audits = listAuditEvents(db, 20)
    assert.ok(audits.some(a => a.eventType === 'browser.takeover_timeout'))
    assert.ok(audits.some(a => a.eventType === 'browser.blind_input_timeout'))
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('P1-05: SSE bootId mismatch forces resync, concurrent runIdempotentAsync deduplicates in-flight calls, and concurrent approvals only allow one decision', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-p1-05-'))
  const port = await reservePort()
  let resolveRun: () => void = () => {}
  const app = createApp(configuration({
    DAO_HOME: home,
    DAO_PORT: String(port),
    DAO_LOCAL_CALLERS: '0',
    DEEPSEEK_API_KEY: 'test-key',
  }), {
    executor: {
      id: 'mock',
      displayName: 'Mock',
      async run(_input, hooks) {
        const ok = await hooks.approve({
          kind: 'shell.exec',
          title: '高风险命令',
          target: 'rm -rf tmp',
          summary: '测试并发审批',
          actionHash: 'a'.repeat(64),
        })
        hooks.onText(ok ? 'approved' : 'denied')
        await new Promise<void>(r => { resolveRun = r })
      },
    },
  })

  try {
    await app.listen({ host: '127.0.0.1', port })
    const base = `http://127.0.0.1:${port}`
    const hostHeader = { Host: `127.0.0.1:${port}`, Origin: base }

    const code = app.dao.auth.issuePairingCode('client-1').code
    const pairRes = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { ...hostHeader, 'Content-Type': 'application/json', 'X-Dao-Client': 'test', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ token: code, deviceName: 'client-1', mode: 'bearer' }),
    })
    const { accessToken } = await pairRes.json() as { accessToken: string }
    const auth = { ...hostHeader, Authorization: `Bearer ${accessToken}` }

    // 1. Verify /api/jobs exposes bootId and /api/events with mismatched boot forces resync!
    const jobsPage = await (await fetch(`${base}/api/jobs`, { headers: auth })).json() as { bootId: string; lastEventId: number }
    assert.ok(jobsPage.bootId && jobsPage.bootId.length > 10)

    const staleSse = await fetch(`${base}/api/events?after=0&boot=stale-previous-boot-id`, { headers: auth })
    const reader = staleSse.body!.getReader()
    const firstChunk = new TextDecoder().decode((await reader.read()).value)
    await reader.cancel()
    assert.match(firstChunk, /event: resync/)
    assert.ok(firstChunk.includes(jobsPage.bootId))

    // 2. Verify runIdempotentAsync deduplicates concurrent in-flight requests with same key!
    let execCount = 0
    const sameKey = randomUUID()
    const [r1, r2] = await Promise.all([
      app.dao.timeline.runIdempotentAsync('test-dedupe', sameKey, { a: 1 }, async () => {
        execCount++
        await new Promise(r => setTimeout(r, 40))
        return { n: execCount }
      }),
      app.dao.timeline.runIdempotentAsync('test-dedupe', sameKey, { a: 1 }, async () => {
        execCount++
        return { n: execCount }
      }),
    ])
    assert.equal(execCount, 1)
    assert.deepEqual(r1.body, { n: 1 })
    assert.deepEqual(r2.body, { n: 1 })

    // 3. Verify two devices concurrently deciding the same approval -> ONLY ONE succeeds (200), second gets 409!
    await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ prompt: 'test concurrent approval' }),
    })

    let approvalId = ''
    for (let i = 0; i < 40; i++) {
      const page = await (await fetch(`${base}/api/jobs`, { headers: auth })).json() as {
        jobs: Array<{ status: string; waitingReason?: string; approvals: Array<{ id: string }> }>
      }
      if (page.jobs[0]?.status === 'waiting' && page.jobs[0]?.approvals[0]?.id) {
        assert.equal(page.jobs[0].waitingReason, 'approval')
        approvalId = page.jobs[0].approvals[0].id
        break
      }
      await new Promise(r => setTimeout(r, 25))
    }
    assert.ok(approvalId)

    const [d1, d2] = await Promise.all([
      fetch(`${base}/api/approvals/${approvalId}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ decision: 'allow', actionHash: 'a'.repeat(64) }),
      }),
      fetch(`${base}/api/approvals/${approvalId}`, {
        method: 'POST',
        headers: { ...auth, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
        body: JSON.stringify({ decision: 'deny', actionHash: 'a'.repeat(64) }),
      }),
    ])
    const statuses = [d1.status, d2.status].sort()
    assert.deepEqual(statuses, [200, 409])
    resolveRun?.()
  } finally {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})
