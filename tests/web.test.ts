import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { JSDOM } from 'jsdom'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'

test('Web 配对、断线重发、流式更新、文件审批和退出', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-web-'))
  const config = configuration({ DAO_HOME: home, DEEPSEEK_API_KEY: 'test' })
  let runs = 0
  const app = createApp(config, async (_, prompt, hooks) => {
    runs++
    if (await hooks.approve('write', '计划.md', prompt)) {
      hooks.onText('**已保存** ![不可加载](https://example.org/x.png) [危险链接](javascript:alert)')
    }
  })
  const dist = join(import.meta.dirname, '../packages/web/dist')
  const { window } = new JSDOM(readFileSync(join(dist, 'index.html'), 'utf8'), {
    runScripts: 'outside-only', url: config.origin.href,
  })
  t.after(async () => {
    window.close()
    await app.close()
    rmSync(home, { recursive: true })
  })

  // Inject requests directly into the real API and lose the first job acknowledgement.
  let cookie = ''
  const keys: string[] = []
  async function request(url: string, options?: { headers: Record<string, string>, body?: string }) {
    const result = await app.inject({
      method: options?.body ? 'POST' : 'GET', url,
      headers: { ...options?.headers, host: config.origin.host, cookie }, payload: options?.body,
    })
    if (result.cookies.length) cookie = 'dao_session=' + result.cookies[0]!.value
    if (url === '/api/jobs') {
      keys.push(options!.headers['Idempotency-Key']!)
      if (keys.length === 1) throw new Error('offline')
    }
    return Response.json(result.json(), { status: result.statusCode })
  }

  let events: Stream
  class Stream extends window.EventTarget {
    onmessage!: (event: MessageEvent) => void
    closed = false
    constructor() { super(); events = this }
    close() { this.closed = true }
  }
  const timers = new Map<number, { id: number, run: () => void }>()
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
  type(get('#token'), config.token)
  get('.pair button.primary').click()
  await t.waitFor(() => assert.ok(get('textarea')))
  assert.equal(window.localStorage.length, 0)

  const first = events!
  timers.get(15000)!.run()
  assert.equal(first.closed, true)
  timers.get(3000)!.run()
  await t.waitFor(() => assert.notEqual(events, first))
  const snapshot = await (await request('/api/state')).json()
  events!.onmessage(new window.MessageEvent('message', { data: JSON.stringify(snapshot) }))
  const watchdog = timers.get(50000)
  events!.dispatchEvent(new window.Event('ping'))
  assert.ok(watchdog)
  assert.ok(cleared.has(watchdog.id))
  assert.notEqual(timers.get(50000)?.id, watchdog.id)

  type(get('textarea'), '本周计划')
  get('.composer button').click()
  await t.waitFor(() => assert.match(get('.toolbar').textContent, /待发送/))
  assert.equal(window.localStorage.length, 1)
  timers.get(3000)!.run()
  await t.waitFor(() => assert.equal(window.localStorage.length, 0))
  assert.equal(keys.length, 2)
  assert.equal(keys[0], keys[1])
  assert.equal(runs, 1)

  async function updateJob() {
    const { jobs } = await (await request('/api/state')).json()
    events.dispatchEvent(new window.MessageEvent('job', { data: JSON.stringify(jobs[0]) }))
  }
  await updateJob()
  await t.waitFor(() => assert.equal(get('.permission pre')?.textContent, '本周计划'))
  get('.choices .primary').click()
  await t.waitFor(async () => {
    await updateJob()
    assert.equal(get('.reply strong')?.textContent, '已保存')
  })
  assert.equal(window.document.querySelectorAll('article').length, 1)
  assert.equal(get('.reply img, .reply a'), null)

  get('.connection').click()
  get('.logout').click()
  await t.waitFor(() => assert.ok(get('#token')))
  assert.equal((await request('/api/state')).status, 401)
})
