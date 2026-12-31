import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApp } from '../packages/server/app.ts'
import type { CdpBrowserManager } from '../packages/server/browser/cdp.ts'
import type { BrowserInteractions } from '../packages/server/browser/interactions.ts'
import { createBrowserTools } from '../packages/server/browser/tools.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase } from '../packages/server/db.ts'
import { createConvergenceGuard, createPiAdapter } from '../packages/server/executors/pi.ts'
import { classifyError } from '../packages/server/executors/retry-policy.ts'
import type { ExecutorAdapter } from '../packages/server/executors/types.ts'
import { createSecretsVault } from '../packages/server/secrets.ts'

test('scheduled job hard tool-round cap blocks runaway loops cleanly and aborts stubborn models', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-hardcap-'))
  mkdirSync(join(dataDir, 'workspace'), { recursive: true })
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))

  // Unit check on convergence guard hard cap helpers
  const guard = createConvergenceGuard({ maxToolRounds: 5 })
  for (let i = 0; i < 4; i++) guard.noteAssistantToolRound()
  const warn = guard.inspectToolResult('ls', {}, 'ok')
  assert.ok(warn && /4\/5 轮/.test(warn), '80% warning must fire at round 4/5')
  assert.equal(guard.isHardCapReached(), false)
  guard.noteAssistantToolRound()
  assert.equal(guard.isHardCapReached(), true)
  assert.equal(guard.consumeHardCapBlock().abort, false)
  assert.equal(guard.consumeHardCapBlock().abort, false)
  assert.equal(guard.consumeHardCapBlock().abort, true)

  // Mode 1: cooperative model summarizes once beforeToolCall blocks at round 2
  // Mode 2: stubborn model keeps calling tools and gets aborted without transient retries
  let mode: 'cooperative' | 'stubborn' = 'cooperative'
  let callCount = 0
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const c of req) body += c
    callCount += 1
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const sawBlocked = body.includes('安全步数上限')
    if (mode === 'cooperative' && sawBlocked) {
      res.write(`data: ${JSON.stringify({ id: `c${callCount}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '已达到步数上限，已完成部分整理。' }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: `c${callCount}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })}\n\n`)
    } else {
      res.write(`data: ${JSON.stringify({ id: `c${callCount}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `tc_${callCount}`, type: 'function', function: { name: 'ls', arguments: '{}' } }] }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: `c${callCount}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } })}\n\n`)
    }
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const addr = server.address()
  assert(addr && typeof addr !== 'string')

  const adapter = createPiAdapter({
    dataDir,
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    model: 'mock-model',
    api: 'openai-completions',
    maxScheduledToolRounds: 2,
    retryDelaysMs: [10],
  })

  let streamed = ''
  const hooks = {
    signal: AbortSignal.timeout(8000),
    onText(chunk: string) { streamed += chunk },
    onActivity() {},
    onCheckpoint() {},
    approve: async () => true,
  }

  // Case A: cooperative model stops cleanly after hard cap block
  await adapter.run({ jobId: 'sched-coop', prompt: 'run scheduled check', source: 'schedule', scheduleName: '巡检' }, hooks)
  assert.match(streamed, /已完成部分整理/)
  assert.ok(callCount <= 4, `cooperative model should stop within 4 calls, got ${callCount}`)

  // Case B: stubborn model ignores block 3 times -> aborts with explicit non-retryable message
  mode = 'stubborn'
  callCount = 0
  await assert.rejects(
    () => adapter.run({ jobId: 'sched-stubborn', prompt: 'run stubborn', source: 'schedule', scheduleName: '巡检' }, hooks),
    /定时任务步骤过多未能收敛/,
  )
  assert.ok(callCount <= 6, `stubborn model must abort promptly without transient retries, got ${callCount}`)
  const cls = classifyError(new Error('定时任务步骤过多未能收敛，已自动停止，可点击重试或简化任务要求'))
  assert.equal(cls.retryable, false)
  assert.match(cls.userMessage, /定时任务步骤过多未能收敛/)
})

test('browser_open escalates chrome-error and 418 rate-limit circuit-breaker hints cleanly', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-browser-cb-'))
  const workspace = join(dataDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const db = openDatabase(dataDir)
  const secrets = createSecretsVault(db, dataDir)
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const pages = [
    { tabId: 't1', url: 'chrome-error://chromewebdata/', title: 'weibo.com', reused: false, reloaded: false, sensitive: false, tabs: [] },
    { tabId: 't1', url: 'chrome-error://chromewebdata/', title: 'weibo.com', reused: true, reloaded: true, sensitive: false, tabs: [] },
    { tabId: 't1', url: 'https://example.com/', title: 'Example', reused: true, reloaded: false, sensitive: false, tabs: [] },
  ]
  let idx = 0
  const fakeBrowser = {
    configured: () => true,
    leaseTab() {},
    getEphemeralSecrets: () => [],
    async open() { return pages[idx++]! },
    async screenshot() { return { tabId: 't1', url: 'chrome-error://chromewebdata/', title: 'weibo.com', base64: '', base64Png: '', mimeType: 'image/jpeg' } },
  } as unknown as CdpBrowserManager
  const fakeInteractions = { isHumanControlActive: () => ({ active: false }) } as unknown as BrowserInteractions

  const tools = createBrowserTools({
    browser: fakeBrowser,
    interactions: fakeInteractions,
    secrets,
    getExecutionMode: () => 'autonomous',
    allowPrivateUrls: true,
  })({
    jobId: 'j-cb',
    workspaceRoot: workspace,
    dataDir,
    hooks: {
      signal: AbortSignal.timeout(5000),
      onText() {},
      onActivity() {},
      onCheckpoint() {},
      approve: async () => true,
    },
    onSideEffect() {},
    getSecrets: () => [],
  })
  const openTool = tools.find(tool => tool.name === 'browser_open')!

  const r1 = await openTool.execute('o1', { url: 'https://weibo.com/' }, AbortSignal.timeout(5000), undefined, {} as never)
  assert.match((r1.content[0] as { text: string }).text, /站点访问受限提示/)

  const r2 = await openTool.execute('o2', { url: 'https://weibo.com/' }, AbortSignal.timeout(5000), undefined, {} as never)
  assert.match((r2.content[0] as { text: string }).text, /风控熔断提示/)

  const r3 = await openTool.execute('o3', { url: 'https://example.com/' }, AbortSignal.timeout(5000), undefined, {} as never)
  assert.doesNotMatch((r3.content[0] as { text: string }).text, /受限提示|风控熔断/)
})

test('POST /api/jobs/:id/retry retries failed user jobs and auto-paused scheduled jobs with idempotency', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-retry-api-'))
  mkdirSync(join(dataDir, 'workspace'), { recursive: true })
  let failNext = true
  const seenPrompts: Array<{ jobId: string; prompt: string; source?: string }> = []
  const fakeExecutor: ExecutorAdapter = {
    id: 'fake',
    displayName: 'Fake',
    async run(input, hooks) {
      seenPrompts.push({ jobId: input.jobId, prompt: input.prompt, source: input.source })
      if (failNext) {
        failNext = false
        throw new Error('模拟上游超时失败')
      }
      hooks.onText(`重试成功：${input.prompt.slice(0, 20)}`)
    },
  }
  const config = configuration({
    DAO_HOME: dataDir,
    DAO_ORIGIN: 'http://127.0.0.1:5379',
    DAO_LOCAL_CALLERS: 'off',
    DEEPSEEK_API_KEY: 'sk-test-retry',
  })
  const app = createApp(config, { executor: fakeExecutor })
  await app.ready()
  t.after(async () => {
    await app.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const pairCode = app.dao.auth.bootstrapCode!
  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: { 'x-dao-client': '1', 'idempotency-key': randomUUID(), origin: 'http://127.0.0.1:5379', host: '127.0.0.1:5379' },
    payload: { token: pairCode, deviceName: 'retry-test-web', mode: 'bearer' },
  })
  assert.equal(pairRes.statusCode, 200)
  const accessToken = (pairRes.json() as { accessToken: string }).accessToken
  const authedHeaders = (key = randomUUID()) => ({
    authorization: `Bearer ${accessToken}`,
    'x-dao-client': '1',
    'idempotency-key': key,
    origin: 'http://127.0.0.1:5379',
    host: '127.0.0.1:5379',
  })

  // 1. User job fails first time -> retry via POST /api/jobs/:id/retry -> succeeds
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: authedHeaders(),
    payload: { prompt: '整理今天的新闻要点' },
  })
  assert.equal(createRes.statusCode, 200)
  const failedJobId = (createRes.json() as { id: string }).id

  // Wait for initial failure
  for (let i = 0; i < 40; i++) {
    const row = app.dao.db.prepare('SELECT status FROM jobs WHERE id = ?').get(failedJobId) as { status: string }
    if (row.status === 'failed') break
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal((app.dao.db.prepare('SELECT status FROM jobs WHERE id = ?').get(failedJobId) as { status: string }).status, 'failed')

  const retryIdemKey = randomUUID()
  const retryRes1 = await app.inject({
    method: 'POST',
    url: `/api/jobs/${failedJobId}/retry`,
    headers: authedHeaders(retryIdemKey),
    payload: {},
  })
  assert.equal(retryRes1.statusCode, 200)
  const retryBody1 = retryRes1.json() as { ok: boolean; id: string; retriedFromJobId: string }
  assert.equal(retryBody1.ok, true)
  assert.equal(retryBody1.retriedFromJobId, failedJobId)
  assert.notEqual(retryBody1.id, failedJobId)

  // Duplicate idempotency-key returns the exact same retried job id without creating a 2nd retry
  const retryResDup = await app.inject({
    method: 'POST',
    url: `/api/jobs/${failedJobId}/retry`,
    headers: authedHeaders(retryIdemKey),
    payload: {},
  })
  assert.equal(retryResDup.statusCode, 200)
  assert.equal((retryResDup.json() as { id: string }).id, retryBody1.id)

  for (let i = 0; i < 40; i++) {
    const row = app.dao.db.prepare('SELECT status, output FROM jobs WHERE id = ?').get(retryBody1.id) as { status: string; output: string }
    if (row.status === 'completed') {
      assert.match(row.output, /重试成功：整理今天的新闻要点/)
      break
    }
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal((app.dao.db.prepare('SELECT status FROM jobs WHERE id = ?').get(retryBody1.id) as { status: string }).status, 'completed')

  // 2. Scheduled job fails -> retry via POST /api/jobs/:id/retry triggers schedule run immediately (bypassGate)
  const sched = app.dao.scheduler.upsert({
    name: '早间巡场',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    prompt: '执行一次早间巡场检查',
  }, 'test')
  failNext = true
  const firstRun = await app.dao.scheduler.runSchedule(sched.id, 'test')
  assert.ok(firstRun.jobId)
  for (let i = 0; i < 40; i++) {
    const row = app.dao.db.prepare('SELECT status FROM jobs WHERE id = ?').get(firstRun.jobId) as { status: string }
    if (row.status === 'failed') break
    await new Promise(r => setTimeout(r, 25))
  }
  const retrySchedRes = await app.inject({
    method: 'POST',
    url: `/api/jobs/${firstRun.jobId}/retry`,
    headers: authedHeaders(),
    payload: {},
  })
  assert.equal(retrySchedRes.statusCode, 200)
  const retriedSchedId = (retrySchedRes.json() as { id: string }).id
  assert.ok(retriedSchedId && retriedSchedId !== firstRun.jobId)

  for (let i = 0; i < 40; i++) {
    const row = app.dao.db.prepare('SELECT status, source FROM jobs WHERE id = ?').get(retriedSchedId) as { status: string; source: string }
    if (row.status === 'completed') {
      assert.equal(row.source, 'schedule')
      break
    }
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal((app.dao.db.prepare('SELECT status FROM jobs WHERE id = ?').get(retriedSchedId) as { status: string }).status, 'completed')

  // 3. Unknown job returns 404
  const notFoundRes = await app.inject({
    method: 'POST',
    url: `/api/jobs/${randomUUID()}/retry`,
    headers: authedHeaders(),
    payload: {},
  })
  assert.equal(notFoundRes.statusCode, 404)
})

test('scheduled tasks default to 100-round ceiling for complex work while stall circuit breaker stops zero-progress loops early', () => {
  const cfg = configuration({ DAO_HOME: '/tmp/dao-cfg-check' })
  assert.equal(cfg.maxScheduledToolRounds, 100)

  // Legitimate complex workflow making distinct forward progress runs cleanly past 60 rounds up to 99
  const complexGuard = createConvergenceGuard({ maxToolRounds: 100 })
  for (let i = 1; i <= 75; i++) {
    complexGuard.noteAssistantToolRound()
    const nudge = complexGuard.inspectToolResult('bash', { step: i }, `unique-output-${i}`)
    if (i === 55) assert.equal(nudge, null, '100-round scheduled guard should not fire premature 55-round hard stop nudge')
    assert.equal(complexGuard.isHardCapReached(), false)
  }
  for (let i = 76; i <= 80; i++) {
    complexGuard.noteAssistantToolRound()
    const nudge = complexGuard.inspectToolResult('bash', { step: i }, `unique-output-${i}`)
    if (i === 80) assert.match(nudge ?? '', /80\/100 轮/)
  }
  assert.equal(complexGuard.isHardCapReached(), false)

  // Genuine zero-progress spin loop trips stall breaker at streak 6 well before round 100
  const spinGuard = createConvergenceGuard({ maxToolRounds: 100 })
  for (let i = 1; i <= 6; i++) {
    spinGuard.noteAssistantToolRound()
    spinGuard.inspectToolResult('browser_snapshot', { tabId: 't1' }, 'identical-stuck-dom')
  }
  assert.equal(spinGuard.isHardCapReached(), true)
  const block = spinGuard.consumeHardCapBlock()
  assert.equal(block.abort, false)
  assert.match(block.reason, /连续多次重复完全相同的操作/)
})
