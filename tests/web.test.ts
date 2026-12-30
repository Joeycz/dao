import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { computeActionHash } from '../packages/server/executors/types.ts'

test('Web 配对、分页加载、断线重发、增量流式、懒加载审批预览、设备管理和退出', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-web-'))
  const config = configuration({ DAO_HOME: home, DEEPSEEK_API_KEY: 'test' })
  let runs = 0
  const app = createApp(config, {
    executor: {
      id: 'pi',
      displayName: 'Pi',
      async run(input, hooks) {
        runs++
        const content = `# 详细内容：${input.prompt}\n\n- [ ] 待办项\n\n| 事项 | 状态 |\n| --- | --- |\n| 预览 | 正常 |\n`
        if (await hooks.approve({
          kind: 'file.write',
          title: '写入文件 计划.md',
          target: '计划.md',
          summary: '1 行 · 简短摘要',
          artifactContent: content,
          actionHash: computeActionHash({ kind: 'file.write', target: '计划.md', content }),
        })) {
          hooks.onSaveArtifact?.({
            content: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
            mimeType: 'image/png',
          })
          hooks.onText('**已保存** ![不可加载](https://example.org/x.png) [危险链接](javascript:alert)\n\n| 时间 | 内容 | 阅读 |\n|---|---|---|---:|\n| 21:28 | 测试 | 70 |')
        }
      },
    },
  })
  const dist = join(import.meta.dirname, '../packages/web/dist')
  const { window } = new JSDOM(readFileSync(join(dist, 'index.html'), 'utf8'), {
    runScripts: 'outside-only', url: config.origin.href,
  })
  t.after(async () => {
    window.close()
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  // Inject requests directly into the real API and lose the first job acknowledgement.
  let cookie = ''
  const keys: string[] = []
  async function request(url: string, options?: { method?: string; headers?: Record<string, string>; body?: string }) {
    const result = await app.inject({
      method: (options?.method as 'GET' | 'POST') ?? (options?.body ? 'POST' : 'GET'),
      url,
      headers: { ...options?.headers, host: config.origin.host, cookie },
      payload: options?.body,
    })
    if (result.cookies.length) cookie = 'dao_session=' + result.cookies[0]!.value
    if (url === '/api/jobs' && options?.body) {
      keys.push(options.headers!['Idempotency-Key']!)
      if (keys.length === 1) throw new Error('offline')
    }
    // Simulate real network latency on lazy artifact fetches so React effect cleanup races are caught!
    if (url.startsWith('/api/artifacts/')) {
      await new Promise(resolve => setTimer(resolve, 25))
    }
    return Response.json(result.json(), { status: result.statusCode })
  }

  let events: Stream
  class Stream extends window.EventTarget {
    closed = false
    url: string
    constructor(url: string) {
      super()
      this.url = url
      events = this
    }
    close() { this.closed = true }
  }

  const timers = new Map<number, { id: number; run: () => void }>()
  const cleared = new Set<number>()
  let nextTimerId = -1
  const setTimer = window.setTimeout.bind(window)
  const clearTimer = window.clearTimeout.bind(window)
  Object.assign(window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  })
  Object.assign(window, {
    fetch: request, EventSource: Stream,
    setTimeout(callback: () => void, delay: number) {
      if ([3000, 15000, 50000].includes(delay)) {
        const id = nextTimerId--
        timers.set(delay, { id, run: callback })
        return id
      }
      return setTimer(callback, delay)
    },
    clearTimeout(id: number) {
      if (id < 0) cleared.add(id)
      else clearTimer(id)
    },
  })

  const get = (selector: string) => window.document.querySelector<HTMLElement>(selector)!
  window.eval(readFileSync(join(dist, get('script').getAttribute('src')!), 'utf8'))
  const type = (element: HTMLElement, value: string) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!.call(element, value)
    element.dispatchEvent(new window.Event('input', { bubbles: true }))
  }

  await t.waitFor(() => assert.ok(get('#token')))
  type(get('#token'), app.dao.auth.bootstrapCode!)
  get('.pair button.primary').click()
  await t.waitFor(() => assert.ok(get('textarea')))
  assert.equal(window.localStorage.length, 0)

  // Verify SSE connects with ?after= cursor and resets 50s heartbeat on ready/ping.
  const first = events!
  assert.match(first.url, /^\/api\/events\?after=\d+&boot=[a-f0-9-]+$/)
  timers.get(15000)!.run()
  assert.equal(first.closed, true)
  timers.get(3000)!.run()
  await t.waitFor(() => assert.notEqual(events, first))
  events!.dispatchEvent(new window.MessageEvent('ready', { data: JSON.stringify({ lastEventId: 0 }) }))
  const watchdog = timers.get(50000)
  events!.dispatchEvent(new window.Event('ping'))
  assert.ok(watchdog)
  assert.ok(cleared.has(watchdog.id))
  assert.notEqual(timers.get(50000)?.id, watchdog.id)

  // Offline outbox retry sends same Idempotency-Key and runs executor once.
  type(get('textarea'), '本周计划')
  get('.composer button').click()
  await t.waitFor(() => assert.match(get('.toolbar').textContent, /待发送/))
  assert.equal(window.localStorage.length, 1)
  timers.get(3000)!.run()
  await t.waitFor(() => assert.equal(window.localStorage.length, 0))
  assert.equal(keys.length, 2)
  assert.equal(keys[0], keys[1])
  assert.equal(runs, 1)

  // Push incremental job.created + approval.created + job.status from real API state.
  let job: { id: string; approvals: { id: string }[] }
  await t.waitFor(async () => {
    const page = await (await request('/api/jobs?limit=30')).json()
    job = page.jobs[0]
    assert.equal(job?.approvals.length, 1)
    assert.equal(page.pendingApprovals?.length, 1)
    assert.equal(page.pendingApprovals[0].jobPrompt, '本周计划')
  })
  events!.dispatchEvent(new window.MessageEvent('job.created', { data: JSON.stringify(job!) }))
  await t.waitFor(() => assert.match(get('.permission .summary-line')?.textContent ?? '', /简短摘要/))
  // Global approval modal pops up automatically + header pill reflects 1 pending approval.
  await t.waitFor(() => assert.ok(get('.approval-modal')))
  assert.match(get('.pending-approval-pill')?.textContent ?? '', /1 条待审核/)
  // Minimize global modal without denying, verify pill persists and reopens modal cleanly.
  get('.approval-modal [aria-label="暂时收起"]').click()
  await t.waitFor(() => assert.ok(!get('.approval-modal')))
  assert.ok(get('.pending-approval-pill'))
  get('.pending-approval-pill').click()
  await t.waitFor(() => assert.ok(get('.approval-modal')))
  // Full preview is NOT rendered until user explicitly clicks lazy-load toggle!
  assert.equal(get('.permission pre'), null)
  assert.equal(get('.artifact-md'), null)
  get('.artifact-toggle').click()
  await t.waitFor(() => {
    assert.equal(get('.artifact-md h1')?.textContent, '详细内容：本周计划')
    assert.ok(get('.artifact-md table'))
  })
  // Toggle to raw source view for security byte-level audit before approving.
  get('.artifact-mode').click()
  await t.waitFor(() => assert.match(get('.permission pre')?.textContent ?? '', /# 详细内容：本周计划/))

  // Approve via the global modal primary button and stream incremental delta + status completion.
  get('.approval-modal-decisions .primary').click()
  await t.waitFor(async () => {
    const page = await (await request('/api/jobs?limit=30')).json()
    assert.equal(page.jobs[0].status, 'completed')
    assert.equal(page.pendingApprovals?.length, 0)
  })
  const finalPage = await (await request('/api/jobs?limit=30')).json()
  const finished = finalPage.jobs[0]
  events!.dispatchEvent(new window.MessageEvent('approval.decided', {
    data: JSON.stringify({
      jobId: finished.id,
      approvalId: finished.approvals[0].id,
      decision: 'allow',
      decidedAt: finished.approvals[0].decidedAt,
    }),
  }))
  await t.waitFor(() => assert.ok(!get('.approval-modal')))
  assert.ok(!get('.pending-approval-pill'))
  events!.dispatchEvent(new window.MessageEvent('job.delta', {
    data: JSON.stringify({ jobId: finished.id, delta: finished.output, updatedAt: finished.updatedAt }),
  }))
  if (finished.mediaArtifacts?.length) {
    events!.dispatchEvent(new window.MessageEvent('job.artifact', {
      data: JSON.stringify({ jobId: finished.id, artifact: finished.mediaArtifacts[0] }),
    }))
  }
  events!.dispatchEvent(new window.MessageEvent('job.status', {
    data: JSON.stringify({ jobId: finished.id, status: 'completed', error: null, updatedAt: finished.updatedAt }),
  }))

  await t.waitFor(() => assert.equal(get('.reply strong')?.textContent, '已保存'))
  await t.waitFor(() => assert.equal(get('.reply .table-wrap table tbody td')?.textContent, '21:28'))
  // Single aggregated browser card renders in chronological order BEFORE .reply (never pushed to the bottom),
  // with zero internal tab strip or merge badge clutter.
  await t.waitFor(() => assert.ok(get('.browser-card-thumb img')?.getAttribute('src')?.startsWith('data:image/png')))
  assert.equal(window.document.querySelectorAll('.browser-card').length, 1)
  assert.equal(get('.browser-card-tabs'), null)
  assert.equal(get('.browser-card-count'), null)
  const cardEl = get('.browser-card')
  const replyEl = get('.reply')
  assert.ok((cardEl.compareDocumentPosition(replyEl) & window.Node.DOCUMENT_POSITION_FOLLOWING) !== 0)
  assert.equal(window.document.querySelectorAll('article').length, 1)
  assert.equal(get('.reply img, .reply a'), null)

  // Open right drawer and verify audit log shows the recorded approval decision.
  get('.drawer-toggle').click()
  await t.waitFor(() => assert.match(get('.audit-list')?.textContent ?? '', /已允许一次 · 计划\.md/))

  // Open left daily conversation directory and verify day-grouped episode renders and is clickable.
  get('.dir-toggle').click()
  await t.waitFor(() => assert.ok(get('.timeline-dir .dir-day')))
  await t.waitFor(() => assert.match(get('.timeline-dir')?.textContent ?? '', /本周计划/))
  get('.timeline-dir-close').click()
  await t.waitFor(() => assert.ok(!get('.timeline-dir')))

  // Online header keeps minimal chrome: no redundant browser chip or online status pill.
  assert.equal(get('.stage-chip'), null)
  assert.equal(get('.connection'), null)

  // Navigate to dedicated Settings page via left rail Settings button, verify device management, pairing code, and logout.
  get('.rail [aria-label="设置"]').click()
  await t.waitFor(() => assert.ok(get('.settings-nav')))
  await t.waitFor(() => assert.ok(get('.device-list li')))
  get('.dialog-subtitle .mini').click()
  await t.waitFor(() => assert.ok(get('.code-banner code')?.textContent))
  get('.logout').click()
  await t.waitFor(() => assert.ok(get('#token')))
  assert.equal((await request('/api/jobs')).status, 401)
})

test('GET /api/jobs surfaces off-page pendingApprovals even when newer jobs push the waiting job off the first page', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-pending-offpage-'))
  const config = configuration({ DAO_HOME: home, DEEPSEEK_API_KEY: 'test' })
  const app = createApp(config, {
    executor: {
      id: 'pi',
      displayName: 'Pi',
      async run(input, hooks) {
        if (input.prompt.includes('需要审批')) {
          await hooks.approve({
            kind: 'browser.action',
            title: '确认删除旧微博',
            target: '删除旧微博',
            summary: '即将在 weibo.com 删除旧微博',
            actionHash: computeActionHash({ kind: 'browser.action', target: '删除旧微博', content: '' }),
          })
        }
        hooks.onText('done')
      },
    },
  })
  t.after(async () => {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: { host: config.origin.host, origin: config.origin.origin, 'x-dao-client': 'web', 'idempotency-key': randomUUID() },
    payload: { token: app.dao.auth.bootstrapCode!, deviceName: 'dev', mode: 'bearer' },
  })
  assert.equal(pairRes.statusCode, 200)
  const { accessToken } = pairRes.json() as { accessToken: string }
  const auth = {
    host: config.origin.host,
    origin: config.origin.origin,
    authorization: `Bearer ${accessToken}`,
    'x-dao-client': 'web',
  }

  // Enqueue job 1 (waits for approval), then job 2 (completes immediately as a newer job).
  const j1 = (await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { ...auth, 'idempotency-key': randomUUID() },
    payload: { prompt: '需要审批的旧任务' },
  })).json() as { id: string }

  await t.waitFor(async () => {
    const res = await app.inject({ method: 'GET', url: '/api/jobs?limit=1', headers: auth })
    const body = res.json() as { pendingApprovals?: Array<{ jobId: string }> }
    assert.equal(body.pendingApprovals?.length, 1)
    assert.equal(body.pendingApprovals?.[0]?.jobId, j1.id)
  })

  // Create two newer completed jobs so a historical page (`before=3&limit=1`) contains ONLY j2 (excluding j1).
  const j2 = (await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { ...auth, 'idempotency-key': randomUUID() },
    payload: { prompt: '直接完成的新任务 A' },
  })).json() as { id: string }
  const j3 = (await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: { ...auth, 'idempotency-key': randomUUID() },
    payload: { prompt: '直接完成的新任务 B' },
  })).json() as { id: string }

  await t.waitFor(async () => {
    const res = await app.inject({ method: 'GET', url: '/api/jobs?before=3&limit=1', headers: auth })
    const body = res.json() as {
      jobs: Array<{ id: string; status: string }>
      pendingApprovals?: Array<{ id: string; jobId: string; jobSeq?: number; jobPrompt?: string; title: string }>
    }
    assert.equal(body.jobs.length, 1)
    assert.equal(body.jobs[0]?.id, j2.id)
    assert.equal(body.jobs[0]?.status, 'completed')
    assert.ok(j3.id)
    // Even though j1 is NOT in body.jobs (detached historical page), its pending approval MUST still be returned!
    assert.equal(body.pendingApprovals?.length, 1)
    assert.equal(body.pendingApprovals?.[0]?.jobId, j1.id)
    assert.equal(body.pendingApprovals?.[0]?.jobSeq, 1)
    assert.equal(body.pendingApprovals?.[0]?.jobPrompt, '需要审批的旧任务')
    assert.equal(body.pendingApprovals?.[0]?.title, '确认删除旧微博')
  })
})
