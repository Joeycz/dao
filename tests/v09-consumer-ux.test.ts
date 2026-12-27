import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase } from '../packages/server/db.ts'
import { createMemoryTools } from '../packages/server/executors/memory-tools.ts'
import { classifyError } from '../packages/server/executors/retry-policy.ts'
import { computeActionHash } from '../packages/server/executors/types.ts'
import { createMemoryStore } from '../packages/server/memory.ts'

const require = createRequire(import.meta.url)
const connectHelpers = require('../packages/desktop/connect.cjs') as {
  reconnectBackoff: (attempt: number, random?: () => number) => number
  networkSignature: (ifaces: Record<string, Array<{ internal?: boolean; family?: string; address?: string }>>) => string
}

test('Consumer UX: memory tools hide internal slugs, retry-policy avoids jargon, and desktop hides dev shortcuts by default', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-consumer-unit-'))
  const db = openDatabase(home)
  try {
    const memory = createMemoryStore(db, home)
    const tools = createMemoryTools(memory, {
      signal: new AbortController().signal,
      onText: () => {},
      onActivity: () => {},
      approve: async () => true,
      onCheckpoint: () => {},
    })
    const saveTool = tools.find(t => t.name === 'memory_save')!
    const forgetTool = tools.find(t => t.name === 'memory_forget')!

    const saved = await saveTool.execute('c1', {
      slug: 'internal-secret-slug-42',
      category: 'user',
      content: '以后汇报直接给结论，不要列技术细节。',
    }, new AbortController().signal, undefined, {} as never)
    const savedText = (saved.content[0] as { text: string }).text
    assert.doesNotMatch(savedText, /internal-secret-slug-42/)
    assert.match(savedText, /已记住/)

    const forgot = await forgetTool.execute('c2', { slug: 'internal-secret-slug-42' }, new AbortController().signal, undefined, {} as never)
    const forgotText = (forgot.content[0] as { text: string }).text
    assert.doesNotMatch(forgotText, /internal-secret-slug-42/)
    assert.match(forgotText, /已忘掉/)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }

  for (const sample of ['401 unauthorized', '429 rate limit', '503 service unavailable', 'context_length exceeded', 'timeout', 'weird unknown']) {
    const info = classifyError(new Error(sample))
    assert.doesNotMatch(info.userMessage, /Pi|上游|上下文|鉴权|token/i, `Error copy leaked jargon for ${sample}: ${info.userMessage}`)
  }

  const root = resolve(import.meta.dirname, '..')
  const mainCjs = readFileSync(join(root, 'packages/desktop/main.cjs'), 'utf8')
  assert.match(mainCjs, /\.\.\.\(debugMode \? \[\{ label: `连接本机服务/)
  assert.doesNotMatch(mainCjs, /开发模式 · 本机服务/)
  assert.doesNotMatch(mainCjs, /Local Guard/)

  const onboardingHtml = readFileSync(join(root, 'packages/desktop/onboarding.html'), 'utf8')
  assert.match(onboardingHtml, /id="devLocalBtn"[^>]*style="display:none"/)
  assert.doesNotMatch(onboardingHtml, /零信任私网|执行工作站|控制面密钥/)
  assert.match(onboardingHtml, /onOfflineState/)
  assert.match(onboardingHtml, /setRetryPaused/)

  // Dreamshift-inspired Desktop & Web wake-up / auto-reconnect resilience checks
  assert.equal(connectHelpers.reconnectBackoff(0, () => 0.5), 1000)
  assert.equal(connectHelpers.reconnectBackoff(1, () => 0.5), 2000)
  assert.equal(connectHelpers.reconnectBackoff(2, () => 0.5), 4000)
  assert.equal(connectHelpers.reconnectBackoff(10, () => 0.5), 15000)
  assert.equal(
    connectHelpers.networkSignature({
      lo0: [{ internal: true, family: 'IPv4', address: '127.0.0.1' }],
      en0: [{ internal: false, family: 'IPv4', address: '192.168.1.20' }],
    }),
    'en0:IPv4:192.168.1.20',
  )
  assert.match(mainCjs, /powerMonitor\.on\('resume'/)
  assert.match(mainCjs, /watchNetwork\(\)/)
  assert.match(mainCjs, /scheduleOfflineRetry/)
  assert.match(mainCjs, /closeAllConnections/)
  assert.match(mainCjs, /reloadAppInPlace/)

  const clientTs = readFileSync(join(root, 'packages/web/client.ts'), 'utf8')
  assert.match(clientTs, /addEventListener\('online'/)
  assert.match(clientTs, /addEventListener\('focus'/)
  assert.match(clientTs, /addEventListener\('visibilitychange'/)

  const mainTsx = readFileSync(join(root, 'packages/web/main.tsx'), 'utf8')
  assert.doesNotMatch(mainTsx, /landscape\.svg/)
  assert.match(mainTsx, /<InkOrb/)
})

test('Consumer UX (Web): hides completed thinking, translates schedules/memory/nav, and distinguishes one-shot vs 15m approval buttons', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-consumer-web-'))
  const config = configuration({ DAO_HOME: home, DEEPSEEK_API_KEY: 'test' })
  let step = 0
  const app = createApp(config, {
    executor: {
      id: 'pi',
      displayName: 'Pi',
      async run(_input, hooks) {
        step++
        if (step === 1) {
          hooks.onThinking?.('Also log it in log.md for completeness.\n\nStep 2: check slug xhs-pref.')
          hooks.onToolEvent?.({ id: 'tool-1', tool: 'browser_open', status: 'running', summary: 'https://example.com', at: Date.now() })
          await hooks.approve({
            kind: 'file.write',
            title: '写入文件 计划.md',
            target: '计划.md',
            summary: '1 行内容',
            actionHash: computeActionHash({ kind: 'file.write', target: '计划.md', content: 'ok' }),
          })
          hooks.onText('已经帮你记下来了，以后都会按这个风格发。')
        } else {
          await hooks.approve({
            kind: 'mcp.call',
            title: '调用扩展「日历」',
            target: 'mcp://calendar/list',
            summary: '将允许该扩展在 15 分钟内生效。',
            actionHash: computeActionHash({ kind: 'mcp.call', target: 'mcp://calendar/list', content: '{}' }),
          })
          hooks.onText('日历已同步。')
        }
      },
    },
  })

  // Seed a memory with an internal slug + two cron schedules to verify consumer rendering.
  app.dao.memory.saveMemory({
    slug: 'xhs-style-infographic-pref',
    category: 'user',
    content: '配图风格偏好\n以后保持奶油暖底、3:4 竖图。',
  })
  app.dao.scheduler.upsert({
    name: '晚间内容发送',
    kind: 'cron',
    cronExpr: '0 20 * * *',
    prompt: '按约定风格整理晚间内容',
  })
  app.dao.scheduler.upsert({
    name: '工作日早报',
    kind: 'cron',
    cronExpr: '0 9 * * 1-5',
    prompt: '整理今日关注摘要',
  })

  const dist = join(import.meta.dirname, '../packages/web/dist')
  const { window } = new JSDOM(readFileSync(join(dist, 'index.html'), 'utf8'), {
    runScripts: 'outside-only',
    url: config.origin.href,
  })
  t.after(async () => {
    window.close()
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  let cookie = ''
  async function request(url: string, options?: { method?: string; headers?: Record<string, string>; body?: string }) {
    const result = await app.inject({
      method: (options?.method as 'GET' | 'POST') ?? (options?.body ? 'POST' : 'GET'),
      url,
      headers: { ...options?.headers, host: config.origin.host, cookie },
      payload: options?.body,
    })
    if (result.cookies.length) cookie = 'dao_session=' + result.cookies[0]!.value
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

  Object.assign(window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false },
  })
  Object.assign(window, { fetch: request, EventSource: Stream })

  const get = (selector: string) => window.document.querySelector<HTMLElement>(selector)!
  const getAll = (selector: string) => Array.from(window.document.querySelectorAll<HTMLElement>(selector))
  window.eval(readFileSync(join(dist, get('script').getAttribute('src')!), 'utf8'))
  const type = (element: HTMLElement, value: string) => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(element), 'value')!.set!.call(element, value)
    element.dispatchEvent(new window.Event('input', { bubbles: true }))
  }

  // Pair — InkOrb renders gracefully with static SVG fallback in non-WebGL environments
  await t.waitFor(() => assert.ok(get('#token')))
  assert.ok(get('.ink-hero-stage .ink-orb-static'))
  type(get('#token'), app.dao.auth.bootstrapCode!)
  get('.pair button.primary').click()
  await t.waitFor(() => assert.ok(get('textarea')))
  assert.ok(get('.rail-brand .ink-orb'))
  assert.ok(get('.welcome .ink-hero-stage .ink-orb'))

  // Left nav rail should have 4 primary buttons (对话/浏览器/长期记忆/定时任务) + 2 bottom buttons (操作记录/设置), without standalone 金库/MCP
  const navButtons = getAll('.rail .rail-btn')
  assert.equal(navButtons.length, 6)
  assert.equal(getAll('.rail-group .rail-btn').length, 4)
  assert.doesNotMatch(navButtons.map(b => b.getAttribute('title') || '').join(' '), /金库|MCP|开发者/)

  // Job 1: one-shot approval must read "仅允许本次"; active tool status must be plain Chinese
  type(get('textarea'), '记下我的配图风格')
  get('.composer button').click()
  let job1: { id: string; approvals: { id: string }[] }
  await t.waitFor(async () => {
    const page = await (await request('/api/jobs?limit=30')).json()
    job1 = page.jobs[0]
    assert.equal(job1?.approvals.length, 1)
  })
  events!.dispatchEvent(new window.MessageEvent('job.created', { data: JSON.stringify(job1!) }))
  await t.waitFor(() => assert.match(get('.choices .primary')?.textContent ?? '', /仅允许本次/))
  assert.equal(get('.rail-brand .ink-orb')?.getAttribute('data-mood'), 'waiting')
  assert.doesNotMatch(get('.timeline')?.textContent ?? '', /browser_open/)

  // Approve Job 1 and complete it (with thinking persisted in DB)
  get('.choices .primary').click()
  await t.waitFor(async () => {
    const page = await (await request('/api/jobs?limit=30')).json()
    assert.equal(page.jobs[0].status, 'completed')
  })
  const done1 = (await (await request('/api/jobs?limit=30')).json()).jobs[0]
  assert.match(done1.thinking, /Also log it in log\.md/)
  events!.dispatchEvent(new window.MessageEvent('job.delta', {
    data: JSON.stringify({ jobId: done1.id, delta: done1.output, updatedAt: done1.updatedAt }),
  }))
  events!.dispatchEvent(new window.MessageEvent('job.status', {
    data: JSON.stringify({ jobId: done1.id, status: 'completed', error: null, updatedAt: done1.updatedAt }),
  }))
  await t.waitFor(() => assert.match(get('.reply')?.textContent ?? '', /已经帮你记下来了/))
  // Completed turn MUST NOT render .thinking-panel or expose English CoT!
  assert.equal(get('.thinking-panel'), null)
  assert.doesNotMatch(get('.timeline')?.textContent ?? '', /Also log it|log\.md|思考过程/)

  // Job 2: 15-minute reusable MCP grant must honestly read "允许 15 分钟"
  type(get('textarea'), '帮我查一下日历')
  get('.composer button').click()
  let job2: { id: string; approvals: { id: string }[] }
  await t.waitFor(async () => {
    const page = await (await request('/api/jobs?limit=30')).json()
    job2 = page.jobs[1]
    assert.equal(job2?.approvals.length, 1)
  })
  events!.dispatchEvent(new window.MessageEvent('job.created', { data: JSON.stringify(job2!) }))
  await t.waitFor(() => {
    const allowButtons = getAll('.choices .primary').map(b => b.textContent || '')
    assert.ok(allowButtons.some(txt => txt.includes('允许 15 分钟')), `Expected 允许 15 分钟 in ${JSON.stringify(allowButtons)}`)
  })
  getAll('.choices .primary').at(-1)!.click()

  // Structured scheduled job: renders compact .schedule-trigger-pill using scheduleName, never leaking prompt
  const scheduledJob = {
    seq: 99,
    id: 'job-sched-ui',
    prompt: '',
    source: 'schedule',
    scheduleId: 'sched-daily-1',
    scheduleName: '每日行业简报 09:00',
    status: 'completed',
    output: '今天的行业简报已经整理好了。',
    error: null,
    executor: 'pi',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    approvals: [],
  }
  events!.dispatchEvent(new window.MessageEvent('job.created', { data: JSON.stringify(scheduledJob) }))
  await t.waitFor(() => assert.match(get('.schedule-trigger-pill')?.textContent ?? '', /定时执行 · 每日行业简报 09:00/))
  const schedArticle = window.document.querySelector('article[data-job-id="job-sched-ui"]')!
  assert.equal(schedArticle.querySelector('.question'), null)

  // User message literally starting with "[定时任务 · ...]" MUST still render as normal user bubble (no fragile regex!)
  const userLookalikeJob = {
    seq: 100,
    id: 'job-user-lookalike',
    prompt: '[定时任务 · 排查日志]\n这是我手动粘贴的日志文本',
    source: 'user',
    status: 'completed',
    output: '收到，帮你看一下这段日志。',
    error: null,
    executor: 'pi',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    approvals: [],
  }
  events!.dispatchEvent(new window.MessageEvent('job.created', { data: JSON.stringify(userLookalikeJob) }))
  await t.waitFor(() => {
    const el = window.document.querySelector('article[data-job-id="job-user-lookalike"]')
    assert.ok(el)
    assert.equal(el.querySelector('.schedule-trigger-pill'), null)
    assert.match(el.querySelector('.question')?.textContent ?? '', /这是我手动粘贴的日志文本/)
  })

  // Long-term memory view: hides internal slug and shows plain Chinese categories
  navButtons.find(b => (b.getAttribute('title') || '').includes('长期记忆'))!.click()
  await t.waitFor(() => assert.match(get('.workspace-page')?.textContent ?? '', /配图风格偏好/))
  const memText = get('.workspace-page')?.textContent ?? ''
  assert.match(memText, /偏好习惯/)
  assert.doesNotMatch(memText, /xhs-style-infographic-pref|FTS5|SQLite/)

  // Schedules view: translates Cron into plain Chinese
  navButtons.find(b => (b.getAttribute('title') || '').includes('定时任务'))!.click()
  await t.waitFor(() => assert.match(get('.workspace-page')?.textContent ?? '', /晚间内容发送/))
  const schedText = get('.workspace-page')?.textContent ?? ''
  assert.match(schedText, /每天 20:00/)
  assert.match(schedText, /工作日 09:00/)
  assert.doesNotMatch(schedText, /0 20 \* \* \*|0 9 \* \* 1-5|Cheap Gate/)

  // Settings view: hosts "密码本与扩展" without any Developer Mode switch
  navButtons.find(b => (b.getAttribute('title') || '').includes('设置'))!.click()
  await t.waitFor(() => assert.ok(get('.settings-nav')))
  const settingsNavText = get('.settings-nav')?.textContent ?? ''
  assert.match(settingsNavText, /密码本与扩展/)
  assert.doesNotMatch(settingsNavText, /开发者模式/)
})
