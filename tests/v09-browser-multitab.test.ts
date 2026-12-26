import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { createCdpBrowserManager } from '../packages/server/browser/cdp.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase, SCHEMA_VERSION } from '../packages/server/db.ts'

function encodeWsText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(payload.length, 2)
  return Buffer.concat([header, payload])
}

interface MockTabState {
  id: string
  url: string
  title: string
  text: string
  navCount: number
  screencastStarts: number
  screencastStops: number
  clickedBackendIds: number[]
}

async function startMultiTabMockCdp() {
  const tabs = new Map<string, MockTabState>()
  let tabSeq = 1
  const makeTab = (url = 'about:blank'): MockTabState => {
    const id = `tab-${tabSeq++}`
    const state: MockTabState = {
      id,
      url,
      title: url === 'about:blank' ? '' : `Title for ${url}`,
      text: url === 'about:blank' ? '' : `Content of ${url}`,
      navCount: 0,
      screencastStarts: 0,
      screencastStops: 0,
      clickedBackendIds: [],
    }
    tabs.set(id, state)
    return state
  }
  makeTab('about:blank')

  const sockets = new Set<import('node:stream').Duplex>()
  let port = 0
  const tabJson = (t: MockTabState) => ({
    id: t.id,
    type: 'page',
    title: t.title,
    url: t.url,
    webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/${t.id}`,
  })

  const server = createServer((req, res) => {
    const urlPath = req.url || ''
    if (urlPath === '/json/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(Array.from(tabs.values()).map(tabJson)))
      return
    }
    if (urlPath.startsWith('/json/new')) {
      const qIdx = urlPath.indexOf('?')
      const initialUrl = qIdx >= 0 ? decodeURIComponent(urlPath.slice(qIdx + 1)) || 'about:blank' : 'about:blank'
      const created = makeTab(initialUrl)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(tabJson(created)))
      return
    }
    if (urlPath.startsWith('/json/activate/')) {
      const id = decodeURIComponent(urlPath.slice('/json/activate/'.length))
      if (tabs.has(id)) {
        res.writeHead(200).end('Target activated')
      } else {
        res.writeHead(404).end('Not found')
      }
      return
    }
    if (urlPath.startsWith('/json/close/')) {
      const id = decodeURIComponent(urlPath.slice('/json/close/'.length))
      if (tabs.delete(id)) {
        res.writeHead(200).end('Target is closing')
      } else {
        res.writeHead(404).end('Not found')
      }
      return
    }
    res.writeHead(404).end()
  })

  server.on('upgrade', (req, socket) => {
    const match = (req.url || '').match(/\/devtools\/page\/([^/?]+)/)
    const tabId = match?.[1] || 'tab-1'
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    const key = String(req.headers['sec-websocket-key'] || '')
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )

    let buf = Buffer.alloc(0)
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
        } else if (len === 127) {
          if (buf.length < 10) return
          len = Number(buf.readBigUInt64BE(2))
          offset = 10
        }
        const maskLen = masked ? 4 : 0
        if (buf.length < offset + maskLen + len) return
        const mask = masked ? buf.subarray(offset, offset + 4) : null
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
        buf = buf.subarray(offset + maskLen + len)
        if (mask) {
          for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ mask[i % 4]!
        }
        if (opcode === 0x8) { socket.end(); return }
        if (opcode !== 0x1) continue

        const msg = JSON.parse(payload.toString('utf8')) as { id: number; method: string; params?: Record<string, unknown> }
        const state = tabs.get(tabId)
        let result: Record<string, unknown> = {}

        if (state) {
          if (msg.method === 'Page.navigate') {
            const nextUrl = String(msg.params?.url || 'about:blank')
            state.url = nextUrl
            state.title = nextUrl === 'about:blank' ? '' : `Page:${new URL(nextUrl).hostname}${new URL(nextUrl).pathname}`
            state.text = nextUrl === 'about:blank' ? '' : `Body of ${nextUrl} on ${state.id}`
            state.navCount++
            result = { frameId: `frame-${state.id}` }
          } else if (msg.method === 'Runtime.evaluate') {
            const expr = String(msg.params?.expression || '')
            if (expr.includes('innerText') && expr.includes('text:')) {
              result = { result: { value: JSON.stringify({ url: state.url, title: state.title, text: state.text }) } }
            } else if (expr.includes('readyState')) {
              result = {
                result: {
                  value: JSON.stringify({
                    url: state.url,
                    origin: /^https?:\/\//i.test(state.url) ? new URL(state.url).origin : '',
                    title: state.title,
                    readyState: 'complete',
                    isHtml: true,
                    textLen: state.text.length || 1,
                  }),
                },
              }
            } else {
              result = { result: { value: 'OK' } }
            }
          } else if (msg.method === 'Accessibility.getFullAXTree') {
            const backendId = 1000 + Number(state.id.replace(/\D/g, '') || 1)
            result = {
              nodes: [
                { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: state.title }, childIds: ['2'] },
                { nodeId: '2', role: { value: 'button' }, name: { value: `Action-${state.id}` }, backendDOMNodeId: backendId, childIds: [] },
              ],
            }
          } else if (msg.method === 'DOM.resolveNode') {
            result = { object: { objectId: `obj-${msg.params?.backendNodeId}` } }
          } else if (msg.method === 'Runtime.callFunctionOn') {
            const objId = String(msg.params?.objectId || '')
            const bid = Number(objId.replace('obj-', ''))
            if (Number.isFinite(bid)) state.clickedBackendIds.push(bid)
            result = { result: { value: 'OK' } }
          } else if (msg.method === 'Page.captureScreenshot') {
            result = { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' }
          } else if (msg.method === 'Page.startScreencast') {
            state.screencastStarts++
          } else if (msg.method === 'Page.stopScreencast') {
            state.screencastStops++
          }
        }
        socket.write(encodeWsText(JSON.stringify({ id: msg.id, result })))
      }
    })
  })

  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  port = addr.port

  return {
    endpoint: `http://127.0.0.1:${port}`,
    tabs,
    close: async () => {
      for (const s of sockets) s.destroy()
      server.closeAllConnections?.()
      await new Promise<void>(r => server.close(() => r()))
    },
  }
}

test('Multi-tab CDP: reuses idle same-URL/same-origin/blank tabs, auto-opens tabs for distinct sites, and isolates concurrent tabId operations', async () => {
  const mock = await startMultiTabMockCdp()
  const browser = createCdpBrowserManager({ endpoint: mock.endpoint, maxTabs: 3, reuseNoReloadMs: 60_000 })
  try {
    // 1. Opening first URL reuses initial about:blank tab (no extra tab spawned).
    const r1 = await browser.open('https://alpha.example/news')
    assert.equal(r1.reused, true)
    assert.equal(r1.reloaded, true)
    assert.equal(r1.tabs.length, 1)
    const tabAlpha = r1.tabId
    assert.equal(mock.tabs.get(tabAlpha)?.navCount, 1)

    // 2. Reopening the exact same URL shortly after reuses tab WITHOUT redundant reload.
    const r2 = await browser.open('https://alpha.example/news')
    assert.equal(r2.tabId, tabAlpha)
    assert.equal(r2.reused, true)
    assert.equal(r2.reloaded, false)
    assert.equal(mock.tabs.get(tabAlpha)?.navCount, 1)

    // 3. Navigating to another path on the SAME origin reuses the same tab cleanly.
    const r3 = await browser.open('https://alpha.example/about')
    assert.equal(r3.tabId, tabAlpha)
    assert.equal(r3.reused, true)
    assert.equal(r3.reloaded, true)
    assert.equal(r3.tabs.length, 1)
    assert.equal(mock.tabs.get(tabAlpha)?.navCount, 2)

    // 4. Opening a DIFFERENT site automatically creates a second tab while preserving Tab 1.
    const r4 = await browser.open('https://beta.example/dashboard')
    assert.notEqual(r4.tabId, tabAlpha)
    assert.equal(r4.reused, false)
    assert.equal(r4.tabs.length, 2)
    const tabBeta = r4.tabId
    assert.equal(mock.tabs.get(tabAlpha)?.url, 'https://alpha.example/about')
    assert.equal(mock.tabs.get(tabBeta)?.url, 'https://beta.example/dashboard')

    // 5. Reopening alpha.example later reuses the idle Tab 1 instead of spawning Tab 3.
    const r5 = await browser.open('https://alpha.example/profile')
    assert.equal(r5.tabId, tabAlpha)
    assert.equal(r5.reused, true)
    assert.equal(r5.tabs.length, 2)

    // 6. Concurrent per-tab snapshot + extract + click stay isolated per tabId!
    const [snapA, snapB] = await Promise.all([
      browser.snapshot(tabAlpha),
      browser.snapshot(tabBeta),
    ])
    assert.equal(snapA.tabId, tabAlpha)
    assert.equal(snapB.tabId, tabBeta)
    assert.match(snapA.treeText, new RegExp(`Action-${tabAlpha}`))
    assert.match(snapB.treeText, new RegExp(`Action-${tabBeta}`))

    const [extA, extB] = await Promise.all([
      browser.extract(undefined, tabAlpha),
      browser.extract(undefined, tabBeta),
    ])
    assert.match(extA.text, /alpha\.example\/profile/)
    assert.match(extB.text, /beta\.example\/dashboard/)

    await Promise.all([
      browser.click('@e1', tabAlpha),
      browser.click('@e1', tabBeta),
    ])
    assert.deepEqual(mock.tabs.get(tabAlpha)?.clickedBackendIds, [1001])
    assert.deepEqual(mock.tabs.get(tabBeta)?.clickedBackendIds, [1002])

    // 7. Explicit newTab=true opens a 3rd tab; opening a 4th distinct site evicts LRU (maxTabs=3).
    const r6 = await browser.open('https://alpha.example/compare', { newTab: true })
    assert.equal(r6.reused, false)
    assert.equal(r6.tabs.length, 3)

    const r7 = await browser.open('https://gamma.example/home')
    assert.equal(r7.reused, false)
    assert.equal(r7.tabs.length, 3)

    // 8. Screencast hands off smoothly when switching active tabs.
    const tabEvents: Array<{ count: number; activeId: string | null }> = []
    const unsub = await browser.subscribeScreencast({
      onFrame: () => {},
      onTabs: (list, activeId) => tabEvents.push({ count: list.length, activeId }),
    })
    const activeBefore = browser.status().activeTabId!
    const otherTab = browser.listTabs().find(t => t.id !== activeBefore)!
    await browser.activateTab(otherTab.id)
    assert.equal(browser.status().activeTabId, otherTab.id)
    assert.ok((mock.tabs.get(activeBefore)?.screencastStops ?? 0) >= 1)
    assert.ok((mock.tabs.get(otherTab.id)?.screencastStarts ?? 0) >= 1)
    assert.ok(tabEvents.some(e => e.activeId === otherTab.id))
    unsub()
  } finally {
    await browser.close()
    await mock.close()
  }
})

test('HTTP /api/browser/input tab controls, closed-tab URL reopen fallback, and SQLite v9 per-tab artifact metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-multitab-'))
  const mock = await startMultiTabMockCdp()
  const config = configuration({
    DAO_HOME: dir,
    DEEPSEEK_API_KEY: 'test-key-local',
    DAO_MODEL: 'deepseek-chat',
    DAO_EXECUTION_MODE: 'autonomous',
    DAO_BROWSER_WS_ENDPOINT: mock.endpoint,
    DAO_LOCAL_CALLERS: 'off',
  })

  const app = createApp(config, {
    allowPrivateWebFetch: true,
    executor: {
      id: 'stub',
      displayName: 'Stub',
      async run(_input, hooks) {
        hooks.onSaveArtifact?.({
          content: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
          mimeType: 'image/png',
          title: 'Alpha News',
          tabId: 'tab-alpha-hist',
          pageUrl: 'https://alpha.example/news',
        })
        hooks.onSaveArtifact?.({
          content: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
          mimeType: 'image/png',
          title: 'Beta Docs',
          tabId: 'tab-beta-hist',
          pageUrl: 'https://beta.example/docs',
        })
        hooks.onText('已完成两个站点的并行采集。')
      },
    },
  })

  try {
    // Check SQLite schema upgraded to v9 cleanly.
    const checkDb = openDatabase(dir)
    const ver = (checkDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version
    assert.equal(ver, SCHEMA_VERSION)
    assert.equal(ver, 9)
    checkDb.close()

    // Pair a session.
    const pairRes = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host: config.origin.host, 'x-dao-client': '1', 'idempotency-key': randomUUID() },
      payload: { token: app.dao.auth.bootstrapCode!, deviceName: 'Test Browser', mode: 'bearer' },
    })
    assert.equal(pairRes.statusCode, 200)
    const token = pairRes.json().accessToken as string
    const authHeaders = { host: config.origin.host, authorization: `Bearer ${token}`, 'x-dao-client': '1' }

    // Run stub multi-tab job and verify GET /api/jobs exposes tabId + pageUrl + title on each mediaArtifact.
    const jobRes = await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHeaders, 'idempotency-key': randomUUID() },
      payload: { prompt: '同时查看 Alpha 和 Beta' },
    })
    assert.equal(jobRes.statusCode, 200)
    await new Promise(r => setTimeout(r, 80))

    const pageRes = await app.inject({ method: 'GET', url: '/api/jobs', headers: authHeaders })
    assert.equal(pageRes.statusCode, 200)
    const media = pageRes.json().jobs[0].mediaArtifacts as Array<{ tabId?: string; pageUrl?: string; title?: string }>
    assert.equal(media.length, 2)
    assert.equal(media[0]?.tabId, 'tab-alpha-hist')
    assert.equal(media[0]?.pageUrl, 'https://alpha.example/news')
    assert.equal(media[0]?.title, 'Alpha News')
    assert.equal(media[1]?.tabId, 'tab-beta-hist')
    assert.equal(media[1]?.pageUrl, 'https://beta.example/docs')
    assert.equal(media[1]?.title, 'Beta Docs')

    // Click historical card whose tabId no longer exists in Chromium -> safely reopens its pageUrl instead of about:blank!
    const reopenRes = await app.inject({
      method: 'POST',
      url: '/api/browser/input',
      headers: { ...authHeaders, 'idempotency-key': randomUUID() },
      payload: { kind: 'tab', action: 'activate', tabId: 'tab-alpha-hist', url: 'https://alpha.example/news' },
    })
    assert.equal(reopenRes.statusCode, 200)
    assert.equal(reopenRes.json().url, 'https://alpha.example/news')
    const firstTabId = reopenRes.json().tabId as string

    // Open a new tab via human tab strip `+` button and close it cleanly.
    const newTabRes = await app.inject({
      method: 'POST',
      url: '/api/browser/input',
      headers: { ...authHeaders, 'idempotency-key': randomUUID() },
      payload: { kind: 'tab', action: 'new', url: 'https://beta.example/docs' },
    })
    assert.equal(newTabRes.statusCode, 200)
    const secondTabId = newTabRes.json().tabId as string
    assert.notEqual(secondTabId, firstTabId)
    assert.equal(newTabRes.json().tabs.length, 2)

    // Switch back to Tab 1 via tab strip click.
    const switchRes = await app.inject({
      method: 'POST',
      url: '/api/browser/input',
      headers: { ...authHeaders, 'idempotency-key': randomUUID() },
      payload: { kind: 'tab', action: 'activate', tabId: firstTabId },
    })
    assert.equal(switchRes.statusCode, 200)
    assert.equal(switchRes.json().tabId, firstTabId)
    assert.equal(switchRes.json().url, 'https://alpha.example/news')

    // Close Tab 2 -> back to 1 tab.
    const closeRes = await app.inject({
      method: 'POST',
      url: '/api/browser/input',
      headers: { ...authHeaders, 'idempotency-key': randomUUID() },
      payload: { kind: 'tab', action: 'close', tabId: secondTabId },
    })
    assert.equal(closeRes.statusCode, 200)
    assert.equal(closeRes.json().tabs.length, 1)

    // Closing the last remaining tab resets to about:blank safely instead of leaving 0 tabs.
    const closeLastRes = await app.inject({
      method: 'POST',
      url: '/api/browser/input',
      headers: { ...authHeaders, 'idempotency-key': randomUUID() },
      payload: { kind: 'tab', action: 'close', tabId: firstTabId },
    })
    assert.equal(closeLastRes.statusCode, 200)
    assert.equal(closeLastRes.json().tabs.length, 1)
    assert.equal(closeLastRes.json().url, 'about:blank')
  } finally {
    await app.close()
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
