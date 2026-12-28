import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { configuration } from '../packages/server/config.ts'
import { openDatabase } from '../packages/server/db.ts'
import { createPiAdapter } from '../packages/server/executors/pi.ts'
import { computeActionHash } from '../packages/server/executors/types.ts'
import { createCdpBrowserManager } from '../packages/server/browser/cdp.ts'
import { createBrowserInteractions } from '../packages/server/browser/interactions.ts'
import { createBrowserTools } from '../packages/server/browser/tools.ts'
import { createMemoryStore } from '../packages/server/memory.ts'
import { createAuditNotificationSink } from '../packages/server/notify.ts'
import { createSecretsVault } from '../packages/server/secrets.ts'
import { createTimeline } from '../packages/server/timeline.ts'
import { computeTimelineBrowserPlan } from '../packages/web/browser-cards.ts'
import type { Job } from '../packages/shared/protocol.ts'

async function waitUntil(pred: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise(r => setTimeout(r, 15))
  }
  assert.ok(pred(), 'waitUntil timed out')
}

test('Parallel timeline pool: schedules never starve user chat, multi-job approvals & cancel stay isolated', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-par-pool-'))
  const db = openDatabase(home)
  try {
    const cfg = configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0', DAO_SILENCE_TIMEOUT_MS: '10000' })
    assert.equal(cfg.maxConcurrentJobs, 4)
    assert.equal(cfg.maxConcurrentUserJobs, 3)
    assert.equal(cfg.maxConcurrentScheduleJobs, 2)

    const started = new Set<string>()
    const releases = new Map<string, () => void>()
    const approvalResults = new Map<string, boolean>()

    const timeline = createTimeline({
      db,
      config: cfg,
      memory: createMemoryStore(db, home),
      notify: createAuditNotificationSink(db),
      isConfigured: () => true,
      onEvent() {},
      executor: {
        id: 'mock-par',
        displayName: 'Mock',
        async run(input, hooks) {
          started.add(input.jobId)
          if (input.prompt.startsWith('approval:')) {
            const ok = await hooks.approve({
              kind: 'shell.exec',
              title: `审批 ${input.jobId}`,
              target: input.jobId,
              summary: '并行审批测试',
              actionHash: computeActionHash({ kind: 'shell.exec', target: input.jobId, content: input.prompt }),
            })
            approvalResults.set(input.jobId, ok)
          }
          if (hooks.signal.aborted) return
          await new Promise<void>(resolve => {
            releases.set(input.jobId, resolve)
            hooks.signal.addEventListener('abort', () => resolve(), { once: true })
          })
          hooks.onText(`done:${input.jobId}`)
        },
      },
    })
    timeline.start()

    // 1. Enqueue 3 scheduled jobs -> cap at 2 concurrent schedules (2 slots stay free for user chat!)
    timeline.enqueue('s1', 'sched 1', undefined, { source: 'schedule', scheduleId: 'sc1', scheduleName: '定时1' })
    timeline.enqueue('s2', 'sched 2', undefined, { source: 'schedule', scheduleId: 'sc2', scheduleName: '定时2' })
    timeline.enqueue('s3', 'sched 3', undefined, { source: 'schedule', scheduleId: 'sc3', scheduleName: '定时3' })
    await waitUntil(() => started.has('s1') && started.has('s2'))
    await new Promise(r => setTimeout(r, 40))
    assert.equal(started.has('s3'), false, '3rd schedule must wait while 2 schedules hold schedule cap')

    // 2. User sends 2 interactive jobs while schedules are running -> BOTH start IMMEDIATELY in parallel!
    timeline.enqueue('u1', 'approval:user-1')
    timeline.enqueue('u2', 'approval:user-2')
    await waitUntil(() => started.has('u1') && started.has('u2'))
    assert.equal(started.size, 4, '2 schedules + 2 user jobs run simultaneously')

    // Wait for both user jobs to enter 'waiting' for approval
    await waitUntil(() => {
      const jobs = timeline.page({ limit: 20 }).jobs
      const j1 = jobs.find(j => j.id === 'u1')
      const j2 = jobs.find(j => j.id === 'u2')
      return j1?.status === 'waiting' && j2?.status === 'waiting' && j1.approvals.length === 1 && j2.approvals.length === 1
    })

    // 3. Approving u1 must transition ONLY u1 back to 'running' while u2 stays 'waiting'!
    const pageWait = timeline.page({ limit: 20 }).jobs
    const a1 = pageWait.find(j => j.id === 'u1')!.approvals[0]!
    timeline.decide(a1.id, 'allow', a1.actionHash, 'owner')
    await waitUntil(() => timeline.page({ limit: 20 }).jobs.find(j => j.id === 'u1')?.status === 'running')
    assert.equal(timeline.page({ limit: 20 }).jobs.find(j => j.id === 'u2')?.status, 'waiting')

    // 4. Cancelling u2 must cancel ONLY u2 and immediately free a slot for queued s3? Wait: schedules capped at 2!
    //    Enqueue u3 -> u3 gets the freed slot immediately while u1, s1, s2 remain running!
    timeline.cancel('u2', 'owner')
    await waitUntil(() => timeline.page({ limit: 20 }).jobs.find(j => j.id === 'u2')?.status === 'cancelled')
    assert.equal(timeline.page({ limit: 20 }).jobs.find(j => j.id === 'u1')?.status, 'running')
    timeline.enqueue('u3', 'normal user 3')
    await waitUntil(() => started.has('u3'))

    // Release remaining jobs and verify all finish cleanly (including queued s3 once s1 finishes)
    releases.get('s1')?.()
    await waitUntil(() => started.has('s3'))
    releases.get('s2')?.()
    releases.get('s3')?.()
    releases.get('u1')?.()
    releases.get('u3')?.()
    await waitUntil(() => {
      const statuses = timeline.page({ limit: 20 }).jobs.map(j => j.status)
      return statuses.every(st => st === 'completed' || st === 'cancelled')
    })
    assert.equal(approvalResults.get('u1'), true)
    assert.equal(approvalResults.get('u2'), false)
    await timeline.stop()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('PiAdapter parallel sessions: concurrent user turns and isolated schedule runs merge cleanly into main.jsonl without overwrite', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-pi-par-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))

  const seenBodies: string[] = []
  let releaseFirstUser!: () => void
  let markFirstUserStarted!: () => void
  const firstUserStarted = new Promise<void>(r => { markFirstUserStarted = r })

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      seenBodies.push(body)
      const parsed = JSON.parse(body) as { messages?: Array<{ role: string; content: unknown }> }
      const lastUser = [...(parsed.messages ?? [])].reverse().find(m => m.role === 'user')
      const lastText = typeof lastUser?.content === 'string'
        ? lastUser.content
        : JSON.stringify(lastUser?.content ?? '')

      const finish = (replyText: string) => {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ id: randomUUID(), object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: replyText }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: randomUUID(), object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`)
        res.end('data: [DONE]\n\n')
      }

      if (lastText.includes('ALPHA_TASK')) {
        markFirstUserStarted()
        new Promise<void>(r => { releaseFirstUser = r }).then(() => finish('ALPHA_RESULT_COMPLETE'))
      } else if (lastText.includes('BETA_TASK')) {
        finish('BETA_RESULT_COMPLETE')
      } else if (lastText.includes('SCHED_TASK')) {
        finish('SCHED_REPORT_PUBLISHED')
      } else {
        finish('FOLLOWUP_SEES_ALL')
      }
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  t.after(() => server.close())
  const addr = server.address() as { port: number }

  const adapter = createPiAdapter({
    dataDir: home,
    apiKey: 'sk-test-parallel',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    model: 'deepseek-chat',
    executionMode: 'autonomous',
  })

  const makeHooks = () => ({
    signal: new AbortController().signal,
    onText() {},
    onActivity() {},
    onCheckpoint() {},
    async approve() { return true },
  })

  // Start ALPHA (slow user job), wait until it is in flight, then run BETA (fast user job) + SCHED (scheduled job) in parallel!
  const pAlpha = adapter.run({ jobId: 'job-alpha', prompt: '执行 ALPHA_TASK', source: 'user' }, makeHooks())
  await firstUserStarted
  const pBeta = adapter.run({ jobId: 'job-beta', prompt: '执行 BETA_TASK', source: 'user' }, makeHooks())
  const pSched = adapter.run({ jobId: 'job-sched', prompt: '执行 SCHED_TASK', source: 'schedule', scheduleName: '日常巡检' }, makeHooks())

  await Promise.all([pBeta, pSched])
  // Now let ALPHA finish AFTER BETA and SCHED already committed to main.jsonl!
  releaseFirstUser()
  await pAlpha

  // Run a subsequent follow-up turn and assert main.jsonl preserved ALL THREE parallel outcomes!
  await adapter.run({ jobId: 'job-check', prompt: '汇总刚才的结果', source: 'user' }, makeHooks())
  const finalRequestBody = seenBodies.at(-1)!
  assert.match(finalRequestBody, /ALPHA_RESULT_COMPLETE/, 'slow parallel user turn must not be lost')
  assert.match(finalRequestBody, /BETA_RESULT_COMPLETE/, 'fast parallel user turn must not be overwritten by slower turn')
  assert.match(finalRequestBody, /SCHED_REPORT_PUBLISHED/, 'scheduled job summary must be appended without blocking or overwriting')
})

async function startMultiTabMockCdp() {
  let seq = 1
  const tabs = new Map<string, { id: string; url: string; title: string; text: string }>()
  tabs.set('tab-1', { id: 'tab-1', url: 'about:blank', title: '', text: '' })

  const server = createServer((req, res) => {
    const url = req.url || '/'
    if (url === '/json/list') {
      const addr = server.address() as { port: number }
      const list = Array.from(tabs.values()).map(t => ({
        id: t.id,
        type: 'page',
        title: t.title,
        url: t.url,
        webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/${t.id}`,
      }))
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(list))
      return
    }
    if (url.startsWith('/json/new')) {
      const addr = server.address() as { port: number }
      const id = `tab-${++seq}`
      tabs.set(id, { id, url: 'about:blank', title: '', text: '' })
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        id,
        type: 'page',
        title: '',
        url: 'about:blank',
        webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/${id}`,
      }))
      return
    }
    if (url.startsWith('/json/activate/')) {
      res.writeHead(200).end('Target activated')
      return
    }
    if (url.startsWith('/json/close/')) {
      const id = url.slice('/json/close/'.length)
      tabs.delete(id)
      res.writeHead(200).end('Target is closing')
      return
    }
    res.writeHead(404).end()
  })

  // Minimal RFC 6455 WebSocket upgrade for multi-tab mock CDP
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'] || ''
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    const tabId = (req.url || '').split('/').pop() || 'tab-1'
    let buf = Buffer.alloc(0)
    const sendJson = (obj: unknown) => {
      const payload = Buffer.from(JSON.stringify(obj), 'utf8')
      const header = payload.length < 126
        ? Buffer.from([0x81, payload.length])
        : Buffer.from([0x81, 126, (payload.length >> 8) & 0xff, payload.length & 0xff])
      socket.write(Buffer.concat([header, payload]))
    }
    socket.on('data', chunk => {
      buf = Buffer.concat([buf, chunk])
      while (buf.length >= 2) {
        const opcode = buf[0]! & 0x0f
        const masked = (buf[1]! & 0x80) !== 0
        let len = buf[1]! & 0x7f
        let offset = 2
        if (len === 126) {
          if (buf.length < 4) return
          len = buf.readUInt16BE(2)
          offset = 4
        }
        const need = offset + (masked ? 4 : 0) + len
        if (buf.length < need) return
        const mask = masked ? buf.subarray(offset, offset + 4) : null
        if (masked) offset += 4
        const data = Buffer.from(buf.subarray(offset, offset + len))
        buf = buf.subarray(need)
        if (opcode === 8) { socket.end(); return }
        if (mask) for (let i = 0; i < data.length; i++) data[i] = data[i]! ^ mask[i % 4]!
        const msg = JSON.parse(data.toString('utf8')) as { id: number; method: string; params?: Record<string, unknown> }
        const tab = tabs.get(tabId) ?? { id: tabId, url: 'about:blank', title: '', text: '' }
        if (msg.method === 'Page.navigate') {
          const nextUrl = String(msg.params?.url ?? 'about:blank')
          tab.url = nextUrl
          tab.title = `Title(${nextUrl})`
          tab.text = `Body of ${nextUrl}`
          sendJson({ id: msg.id, result: { frameId: 'f1' } })
          sendJson({ method: 'Page.loadEventFired', params: {} })
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression ?? '')
          if (expr.includes('readyState')) {
            sendJson({
              id: msg.id,
              result: {
                result: {
                  value: JSON.stringify({
                    url: tab.url,
                    origin: tab.url.startsWith('http') ? new URL(tab.url).origin : '',
                    title: tab.title,
                    readyState: 'complete',
                    isHtml: true,
                    textLen: tab.text.length,
                  }),
                },
              },
            })
          } else {
            sendJson({
              id: msg.id,
              result: {
                result: {
                  value: JSON.stringify({ url: tab.url, title: tab.title, text: tab.text }),
                },
              },
            })
          }
        } else if (msg.method === 'Page.captureScreenshot') {
          sendJson({ id: msg.id, result: { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' } })
        } else {
          sendJson({ id: msg.id, result: {} })
        }
      }
    })
  })

  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const addr = server.address() as { port: number }
  return {
    endpoint: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>(r => server.close(() => r())),
  }
}

test('Parallel browser tab leases isolate concurrent jobs and queue overlapping takeover requests cleanly', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-par-browser-'))
  const db = openDatabase(home)
  const cdp = await startMultiTabMockCdp()
  const browser = createCdpBrowserManager({ endpoint: cdp.endpoint, db })
  const secrets = createSecretsVault(db, 'test-secret-key')
  const interactions = createBrowserInteractions({ db, browser, secrets, emit() {} })

  try {
    const makeTools = (jobId: string) => createBrowserTools({
      browser,
      interactions,
      secrets,
      getExecutionMode: () => 'autonomous',
      allowPrivateUrls: true,
    })({
      jobId,
      workspaceRoot: home,
      dataDir: home,
      hooks: {
        signal: new AbortController().signal,
        onActivity() {},
        onText() {},
        onCheckpoint() {},
        async approve() { return true },
      },
      getSecrets: () => [],
      onSideEffect() {},
    })

    const toolsA = makeTools('job-A')
    const toolsB = makeTools('job-B')
    const openA = toolsA.find(t => t.name === 'browser_open')!
    const openB = toolsB.find(t => t.name === 'browser_open')!
    const extractA = toolsA.find(t => t.name === 'browser_extract')!
    const extractB = toolsB.find(t => t.name === 'browser_extract')!

    const resA = await openA.execute('1', { url: 'http://127.0.0.1/site-a' }, new AbortController().signal, undefined, {} as never)
    const resB = await openB.execute('2', { url: 'http://127.0.0.1/site-b' }, new AbortController().signal, undefined, {} as never)
    const textA = (resA.content[0] as { text: string }).text
    const textB = (resB.content[0] as { text: string }).text
    const tabA = textA.match(/Tab ID: (tab-\d+)/)?.[1]
    const tabB = textB.match(/Tab ID: (tab-\d+)/)?.[1]
    assert.ok(tabA && tabB, 'both jobs must get valid tabs')
    assert.notEqual(tabA, tabB, 'parallel job B must automatically receive a fresh tab instead of hijacking job A tab')

    // Calling browser_extract WITHOUT explicit tabId stays bound to each job's own tab!
    const extA = (await extractA.execute('3', {}, new AbortController().signal, undefined, {} as never)).content[0] as { text: string }
    const extB = (await extractB.execute('4', {}, new AbortController().signal, undefined, {} as never)).content[0] as { text: string }
    assert.match(extA.text, /Body of http:\/\/127\.0\.0\.1\/site-a/)
    assert.match(extB.text, /Body of http:\/\/127\.0\.0\.1\/site-b/)

    // Releasing Job A keeps Job B's lease active
    browser.releaseJobTabs('job-A')
    assert.equal(browser.hasActiveLeases(), true)
    browser.releaseJobTabs('job-B')
    assert.equal(browser.hasActiveLeases(), false)

    // Overlapping takeover requests queue in FIFO order instead of throwing an error
    const ac1 = new AbortController()
    const ac2 = new AbortController()
    const t1 = interactions.requestTakeover({
      jobId: 'job-A',
      tabId: tabA,
      reason: '登录 A',
      hooks: { signal: ac1.signal, onActivity() {}, onText() {}, onCheckpoint() {}, async approve() { return true } },
    })
    const t2 = interactions.requestTakeover({
      jobId: 'job-B',
      tabId: tabB,
      reason: '登录 B',
      hooks: { signal: ac2.signal, onActivity() {}, onText() {}, onCheckpoint() {}, async approve() { return true } },
    })
    await waitUntil(() => interactions.getPendingTakeover()?.jobId === 'job-A')
    await interactions.resolveTakeover(interactions.getPendingTakeover()!.id, { completed: true })
    assert.equal((await t1).completed, true)

    await waitUntil(() => interactions.getPendingTakeover()?.jobId === 'job-B')
    await interactions.resolveTakeover(interactions.getPendingTakeover()!.id, { completed: true })
    assert.equal((await t2).completed, true)
  } finally {
    await browser.close()
    await cdp.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('computeTimelineBrowserPlan keeps parallel active schedule and user browser cards separate', () => {
  const now = Date.now()
  const makeJob = (id: string, source: 'user' | 'schedule', tabId: string, url: string): Job => ({
    seq: id === 's1' ? 1 : 2,
    id,
    prompt: id,
    source,
    status: 'running',
    output: '',
    error: null,
    executor: 'pi',
    createdAt: now,
    updatedAt: now,
    approvals: [],
    mediaArtifacts: [{ id: `art-${id}`, mimeType: 'image/jpeg', createdAt: now, tabId, pageUrl: url, title: id }],
  })
  const jobs = [
    makeJob('s1', 'schedule', 'tab-1', 'https://bing.com'),
    makeJob('u1', 'user', 'tab-2', 'https://pet-the-cat.pages.dev'),
  ]
  const plan = computeTimelineBrowserPlan(jobs, new Set(['s1', 'u1']))
  assert.equal(plan.get('s1')?.mode, 'card')
  assert.equal(plan.get('u1')?.mode, 'card')
  assert.equal(plan.get('s1')?.cards[0]?.tabId, 'tab-1')
  assert.equal(plan.get('u1')?.cards[0]?.tabId, 'tab-2')
})
