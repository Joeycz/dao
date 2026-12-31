import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { createApp } from '../packages/server/app.ts'
import { createBrowserInteractions } from '../packages/server/browser/interactions.ts'
import type { CdpBrowserManager } from '../packages/server/browser/cdp.ts'
import { configuration } from '../packages/server/config.ts'
import { listAuditEvents, openDatabase } from '../packages/server/db.ts'
import { createWorkspaceTools } from '../packages/server/executors/workspace-tools.ts'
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

test('Collapsible thinking: multi-step narration promotes into persisted job.thinking while keeping job.output clean', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-thinking-'))
  const app = createApp(configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0', DEEPSEEK_API_KEY: 'sk-test-key' }), {
    executor: {
      id: 'mock',
      displayName: 'Mock',
      async run(_input, hooks) {
        hooks.onThinking?.('先分析一下页面结构')
        hooks.onText('让我先打开首页看看。')
        hooks.onPromoteOutputToThinking?.()
        hooks.onText('再点一下创作者中心。')
        hooks.onPromoteOutputToThinking?.()
        hooks.onText('## 最终诊断报告\n\n账号定位清晰，建议保持每日更新。')
      },
    },
  })
  try {
    const host = '127.0.0.1:5370'
    const pair = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
    })
    const authHdr = { host, authorization: `Bearer ${pair.json().accessToken}`, 'x-dao-client': 'test' }
    app.dao.timeline.start()

    await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { prompt: '诊断账号' },
    })

    let doneJob: { status: string; output: string; thinking?: string } | undefined
    for (let i = 0; i < 40; i++) {
      const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: authHdr })).json()
      if (page.jobs[0]?.status === 'completed') {
        doneJob = page.jobs[0]
        break
      }
      await new Promise(r => setTimeout(r, 25))
    }
    assert.ok(doneJob)
    assert.equal(doneJob!.output, '## 最终诊断报告\n\n账号定位清晰，建议保持每日更新。')
    assert.match(doneJob!.thinking ?? '', /先分析一下页面结构/)
    assert.match(doneJob!.thinking ?? '', /让我先打开首页看看/)
    assert.match(doneJob!.thinking ?? '', /再点一下创作者中心/)
    assert.doesNotMatch(doneJob!.output, /让我先打开首页看看|再点一下创作者中心/)
  } finally {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Timeline transport: includeThinking=0 strips large thinking, gzip compresses API JSON, and thinking.sync caps SSE payload', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-transport-'))
  const hugeThinking = '深度推理步骤与网页分析内容。'.repeat(1500) // ~21 KB UTF-8
  const app = createApp(configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0', DEEPSEEK_API_KEY: 'sk-test-key' }), {
    executor: {
      id: 'fake-big-thinking',
      displayName: 'Fake',
      async run(_input, hooks) {
        hooks.onThinking?.(hugeThinking)
        hooks.onText('第一段旁白')
        hooks.onPromoteOutputToThinking?.()
        hooks.onText('精简最终交付结果')
      },
    },
  })
  try {
    const host = '127.0.0.1:5370'
    const pair = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
    })
    const authHdr = { host, authorization: `Bearer ${pair.json().accessToken}`, 'x-dao-client': 'test' }
    app.dao.timeline.start()

    await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { prompt: '执行长任务' },
    })

    for (let i = 0; i < 40; i++) {
      const res = await app.inject({ method: 'GET', url: '/api/jobs?limit=30&includeThinking=0', headers: authHdr })
      if (res.json().jobs[0]?.status === 'completed') break
      await new Promise(r => setTimeout(r, 25))
    }

    // 1. Default GET /api/jobs retains full persisted thinking (backwards compatibility)
    const fullRes = await app.inject({ method: 'GET', url: '/api/jobs?limit=30', headers: authHdr })
    assert.equal(fullRes.statusCode, 200)
    const fullBody = fullRes.json() as { jobs: Array<{ output: string; thinking?: string }> }
    assert.equal(fullBody.jobs[0]!.output, '精简最终交付结果')
    assert.ok((fullBody.jobs[0]!.thinking ?? '').length > 15_000, 'full thinking remains persisted')

    // 2. includeThinking=0 omits huge thinking payload while keeping output intact
    const slimRes = await app.inject({ method: 'GET', url: '/api/jobs?limit=30&includeThinking=0', headers: authHdr })
    assert.equal(slimRes.statusCode, 200)
    const slimBody = slimRes.json() as { jobs: Array<{ output: string; thinking?: string }> }
    assert.equal(slimBody.jobs[0]!.output, '精简最终交付结果')
    assert.equal(slimBody.jobs[0]!.thinking, '')
    assert.ok(slimRes.rawPayload.byteLength < fullRes.rawPayload.byteLength / 5, 'includeThinking=0 drastically shrinks payload')

    // 3. Accept-Encoding: gzip compresses large JSON responses cleanly
    const gzRes = await app.inject({
      method: 'GET',
      url: '/api/jobs?limit=30',
      headers: { ...authHdr, 'accept-encoding': 'gzip, deflate, br' },
    })
    assert.equal(gzRes.statusCode, 200)
    assert.equal(gzRes.headers['content-encoding'], 'gzip')
    assert.match(String(gzRes.headers.vary ?? ''), /Accept-Encoding/i)
    assert.ok(gzRes.rawPayload.byteLength < fullRes.rawPayload.byteLength / 5, 'gzip shrinks repetitive JSON dramatically')
    const decoded = JSON.parse(gunzipSync(gzRes.rawPayload).toString('utf8')) as { jobs: Array<{ output: string; thinking?: string }> }
    assert.equal(decoded.jobs[0]!.output, '精简最终交付结果')
    assert.equal(decoded.jobs[0]!.thinking, fullBody.jobs[0]!.thinking)

    // 4. SSE event ring caps job.thinking.sync so multi-step jobs don't blow up eventRing / SSE
    const events = app.dao.timeline.eventsSince(0) ?? []
    const syncEvent = events.find(ev => ev.type === 'job.thinking.sync')
    assert.ok(syncEvent, 'job.thinking.sync emitted')
    const syncThinking = (syncEvent!.data as { thinking: string }).thinking
    assert.ok(syncThinking.length <= 4000, `expected capped SSE thinking.sync <= 4000 chars, got ${syncThinking.length}`)

    // 5. Static hashed JS bundle is gzip-compressed (stream path) and marked immutable
    const assetsDir = join(import.meta.dirname, '..', 'packages', 'web', 'dist', 'assets')
    const jsAsset = readdirSync(assetsDir).find(f => f.endsWith('.js'))
    assert.ok(jsAsset, 'built web JS asset exists')
    const assetRes = await app.inject({
      method: 'GET',
      url: `/assets/${jsAsset}`,
      headers: { host, 'accept-encoding': 'gzip, deflate, br' },
    })
    assert.equal(assetRes.statusCode, 200)
    assert.equal(assetRes.headers['content-encoding'], 'gzip')
    assert.equal(assetRes.headers['cache-control'], 'public, max-age=31536000, immutable')
    const decodedJs = gunzipSync(assetRes.rawPayload).toString('utf8')
    assert.ok(decodedJs.length > assetRes.rawPayload.byteLength * 2, 'gzipped JS stream decompresses cleanly')
  } finally {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Silence watchdog: long quiet bash command (e.g. sleep) heartbeats activity and is not falsely aborted', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-bash-hb-'))
  const cfg = configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0', DAO_SILENCE_TIMEOUT_MS: '250', DEEPSEEK_API_KEY: 'sk-test-key' })
  const app = createApp(cfg, {
    executor: {
      id: 'bash-hb-test',
      displayName: 'Test',
      async run(input, hooks) {
        const tools = createWorkspaceTools({
          root: join(home, 'workspace'),
          dataDir: home,
          jobId: input.jobId,
          mode: 'autonomous',
          bashHeartbeatMs: 60,
          hooks,
          getSecrets: () => [],
          onSideEffect() {},
        })
        const bashTool = tools.find(t => t.name === 'bash')!
        const res = await bashTool.execute('call-sleep', { command: 'sleep 0.65 && echo awake' }, hooks.signal, undefined, {} as never)
        const text = res.content.map(c => ('text' in c ? c.text : '')).join('')
        hooks.onText(`bash-ok:${text.trim()}`)
      },
    },
  })
  try {
    const host = '127.0.0.1:5370'
    const pair = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
    })
    const authHdr = { host, authorization: `Bearer ${pair.json().accessToken}`, 'x-dao-client': 'test' }
    app.dao.timeline.start()

    await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { prompt: '执行静默等待命令' },
    })

    let doneJob: { status: string; output: string; error: string | null } | undefined
    for (let i = 0; i < 60; i++) {
      const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: authHdr })).json()
      const job = page.jobs[0]
      if (job && ['completed', 'failed', 'cancelled'].includes(job.status)) {
        doneJob = job
        break
      }
      await new Promise(r => setTimeout(r, 30))
    }
    assert.ok(doneJob)
    assert.equal(doneJob!.status, 'completed', `expected completed, got ${doneJob!.status}: ${doneJob!.error}`)
    assert.match(doneJob!.output, /bash-ok:awake/)
  } finally {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Silence watchdog: streaming auto-compaction heartbeats via llm-proxy & runtime without false timeout, while truly stalled upstream still times out', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-compact-hb-'))
  let mode: 'compact-stream' | 'hang' = 'compact-stream'
  let reqCount = 0
  let sawCompactionRequest = false

  const writeSse = (res: ServerResponse, event: string, data: object) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
  }

  const upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    reqCount += 1

    if (mode === 'hang') {
      // Truly stalled upstream: never sends response headers or chunks until aborted.
      await new Promise<void>(resolve => {
        req.on('close', resolve)
        res.on('close', resolve)
      })
      return
    }

    const parsed = JSON.parse(raw) as { system?: unknown; messages?: Array<{ content?: unknown }> }
    const systemText = JSON.stringify(parsed.system ?? '')
    const isCompactionCall = /summariz/i.test(systemText) && systemText.length < 2500

    if (!isCompactionCall) {
      // Return high token usage above the 200k-40k=160k compaction threshold so Pi triggers auto-compaction
      // once turn 2 finishes (with > keepRecentTokens in turn 1 to summarize).
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      const isSecondTurn = reqCount >= 2
      writeSse(res, 'message_start', {
        type: 'message_start',
        message: {
          id: `m-${reqCount}`,
          type: 'message',
          role: 'assistant',
          model: 'auto/deepseek-v4.1-flash',
          content: [],
          stop_reason: null,
          usage: { input_tokens: isSecondTurn ? 175000 : 30000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
        },
      })
      writeSse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      const replyText = isSecondTurn
        ? '落地页已构建完成。'
        : `背景资料已收到：${'Next.js landing page detail line.\n'.repeat(1600)}`
      writeSse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: replyText },
      })
      writeSse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
      writeSse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 20 } })
      writeSse(res, 'message_stop', { type: 'message_stop' })
      res.end()
      return
    }

    // Slow streaming compaction call (~600ms total, > 2x silenceTimeoutMs=280ms):
    // Pi SDK swallows these deltas internally, so only llm-proxy + runtime stream heartbeats keep the job alive.
    sawCompactionRequest = true
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    writeSse(res, 'message_start', {
      type: 'message_start',
      message: {
        id: `c-${reqCount}`,
        type: 'message',
        role: 'assistant',
        model: 'auto/deepseek-v4.1-flash',
        content: [],
        stop_reason: null,
        usage: { input_tokens: 4000, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 1 },
      },
    })
    writeSse(res, 'content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
    for (let i = 0; i < 8; i++) {
      await new Promise(r => setTimeout(r, 75))
      if (res.writableEnded || res.destroyed) return
      writeSse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'text_delta', text: `## 摘要段 ${i + 1}\n已完成核心页面改造。\n` },
      })
    }
    writeSse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 })
    writeSse(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 80 } })
    writeSse(res, 'message_stop', { type: 'message_stop' })
    res.end()
  })

  await new Promise<void>(done => upstream.listen(0, '127.0.0.1', done))
  const upAddr = upstream.address()
  assert(upAddr && typeof upAddr !== 'string')

  const cfg = configuration({
    DAO_HOME: home,
    DAO_LOCAL_CALLERS: '0',
    DAO_SILENCE_TIMEOUT_MS: '280',
    DEEPSEEK_API_KEY: 'sk-test-compact-hb',
    DAO_BASE_URL: `http://127.0.0.1:${upAddr.port}`,
    DAO_MODEL: 'auto/deepseek-v4.1-flash',
    DAO_API_PROTOCOL: 'anthropic-messages',
  })
  const app = createApp(cfg, { allowPrivateWebFetch: true })

  try {
    const host = '127.0.0.1:5370'
    const pair = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
    })
    const authHdr = { host, authorization: `Bearer ${pair.json().accessToken}`, 'x-dao-client': 'test' }
    app.dao.timeline.start()

    // 0. Seed a large turn 1 (> keepRecentTokens=10k) so turn 2 has real history to compact
    const seedRes = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { prompt: '先记录项目上下文与文件结构' },
    })
    assert.equal(seedRes.statusCode, 200)
    const seedJobId = (seedRes.json() as { id: string }).id
    for (let i = 0; i < 60; i++) {
      const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: authHdr })).json()
      const j = page.jobs.find((x: { id: string }) => x.id === seedJobId)
      if (j && ['completed', 'failed', 'cancelled'].includes(j.status)) {
        assert.equal(j.status, 'completed')
        break
      }
      await new Promise(r => setTimeout(r, 25))
    }

    // 1. Streaming compaction lasting ~600ms (> 280ms silence timeout) MUST succeed and emit context_compact activity
    const runRes = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { prompt: '请帮我搭建个人落地页并把小工具放到子页面' },
    })
    assert.equal(runRes.statusCode, 200)
    const runJobId = (runRes.json() as { id: string }).id
    let job1: { id: string; status: string; output: string; error: string | null } | undefined
    for (let i = 0; i < 80; i++) {
      const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: authHdr })).json()
      const j = page.jobs.find((x: { id: string }) => x.id === runJobId)
      if (j && ['completed', 'failed', 'cancelled'].includes(j.status)) {
        job1 = j
        break
      }
      await new Promise(r => setTimeout(r, 30))
    }
    assert.ok(job1)
    assert.equal(job1!.status, 'completed', `expected completed, got ${job1!.status}: ${job1!.error}`)
    assert.match(job1!.output, /落地页已构建完成/)
    assert.equal(sawCompactionRequest, true, 'expected Pi auto-compaction request to run')
    const events = app.dao.timeline.eventsSince(0) ?? []
    const compactStart = events.find(ev =>
      ev.type === 'job.tool'
      && (ev.data as { activity?: { tool?: string; status?: string } }).activity?.tool === 'context_compact'
      && (ev.data as { activity?: { status?: string } }).activity?.status === 'running',
    )
    const compactDone = events.find(ev =>
      ev.type === 'job.tool'
      && (ev.data as { activity?: { tool?: string; status?: string } }).activity?.tool === 'context_compact'
      && (ev.data as { activity?: { status?: string } }).activity?.status === 'done',
    )
    assert.ok(compactStart, 'expected context_compact running activity during compaction')
    assert.ok(compactDone, 'expected context_compact done activity after compaction')

    // 2. Truly hung upstream (zero headers/bytes for > 280ms) MUST still trigger job.silence_timeout
    mode = 'hang'
    const hangRes = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { prompt: '测试真实卡死请求' },
    })
    const hangJobId = (hangRes.json() as { id: string }).id
    let job2: { id: string; status: string; error: string | null } | undefined
    for (let i = 0; i < 60; i++) {
      const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: authHdr })).json()
      const j = page.jobs.find((x: { id: string }) => x.id === hangJobId)
      if (j && ['completed', 'failed', 'cancelled'].includes(j.status)) {
        job2 = j
        break
      }
      await new Promise(r => setTimeout(r, 30))
    }
    assert.ok(job2)
    assert.equal(job2!.status, 'failed')
    assert.match(job2!.error ?? '', /长时间无响应/)
    const audits = listAuditEvents(app.dao.db, 20)
    assert.ok(audits.some(a => a.eventType === 'job.silence_timeout' && a.jobId === job2!.id))
  } finally {
    await app.close()
    upstream.close()
    upstream.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  }
})
