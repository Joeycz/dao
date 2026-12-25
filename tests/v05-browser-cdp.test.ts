import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { classifySensitiveUrl, isHighRiskBrowserAction } from '../packages/server/browser/sensitive-sites.ts'
import { configuration } from '../packages/server/config.ts'

function postHeaders(host: string, extra: Record<string, string> = {}) {
  return {
    host,
    'x-dao-client': 'test',
    'idempotency-key': randomUUID(),
    ...extra,
  }
}

function sendSseReply(res: ServerResponse, options: { text?: string; toolCalls?: [string, object][] }) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const chunk = (delta: object, finish_reason: string | null = null) => {
    res.write(`data: ${JSON.stringify({
      id: 'msg-' + randomUUID().slice(0, 6),
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
    })}\n\n`)
  }
  chunk({ role: 'assistant' })
  if (options.toolCalls?.length) {
    chunk({
      tool_calls: options.toolCalls.map(([name, args], index) => ({
        index,
        id: 'call-' + index,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      })),
    })
    chunk({}, 'tool_calls')
  } else {
    chunk({ content: options.text ?? '完成' })
    chunk({}, 'stop')
  }
  res.end('data: [DONE]\n\n')
}

// Minimal RFC 6455 pure-Node WebSocket mock CDP server (zero external deps).
function encodeWsText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  }
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(payload.length, 2)
  return Buffer.concat([header, payload])
}

async function startMockCdpServer() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const sockets = new Set<import('node:stream').Duplex>()
  let currentUrl = 'about:blank'
  let currentTitle = 'Blank'

  const server = createServer((req, res) => {
    if (req.url === '/json/list') {
      const addr = server.address()
      const port = addr && typeof addr !== 'string' ? addr.port : 0
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify([{ type: 'page', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/1` }]))
      return
    }
    res.writeHead(404).end()
  })

  server.on('upgrade', (req, socket) => {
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
        if (opcode === 0x8) {
          socket.end()
          return
        }
        if (opcode !== 0x1) continue

        const msg = JSON.parse(payload.toString('utf8')) as { id: number; method: string; params?: Record<string, unknown> }
        calls.push({ method: msg.method, params: msg.params ?? {} })

        let result: Record<string, unknown> = {}
        if (msg.method === 'Page.navigate') {
          currentUrl = String(msg.params?.url || 'about:blank')
          currentTitle = currentUrl.includes('aliyun') ? '阿里云控制台' : 'Example Docs'
          result = { frameId: 'f1' }
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression || '')
          if (expr.includes('innerText')) {
            result = { result: { value: JSON.stringify({ url: currentUrl, title: currentTitle, text: 'Cloud Status: Healthy · Secret=browser-leak-999' }) } }
          } else {
            result = { result: { value: JSON.stringify({ url: currentUrl, title: currentTitle }) } }
          }
        } else if (msg.method === 'Accessibility.getFullAXTree') {
          result = {
            nodes: [
              { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: currentTitle }, childIds: ['2', '3', '4'] },
              { nodeId: '2', role: { value: 'heading' }, name: { value: '账单与实例概览' }, childIds: [] },
              { nodeId: '3', role: { value: 'textbox' }, name: { value: '搜索实例' }, backendDOMNodeId: 101, childIds: [] },
              { nodeId: '4', role: { value: 'button' }, name: { value: '确认删除实例' }, backendDOMNodeId: 102, childIds: [] },
            ],
          }
        } else if (msg.method === 'DOM.resolveNode') {
          result = { object: { objectId: `obj-${msg.params?.backendNodeId}` } }
        } else if (msg.method === 'Runtime.callFunctionOn') {
          result = { result: { value: 'OK' } }
        } else if (msg.method === 'Page.captureScreenshot') {
          // 1x1 transparent PNG base64
          result = { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' }
        }
        socket.write(encodeWsText(JSON.stringify({ id: msg.id, result })))
      }
    })
  })

  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  assert(addr && typeof addr !== 'string')
  return {
    endpoint: `http://127.0.0.1:${addr.port}`,
    calls,
    close: () => {
      for (const s of sockets) s.destroy()
      sockets.clear()
      server.close()
      server.closeAllConnections()
    },
  }
}

test('v0.5 Sensitive-site classifier detects cloud consoles, banking, login/payment paths, and high-risk actions', () => {
  assert.equal(classifySensitiveUrl('https://console.aliyun.com/ecs').sensitive, true)
  assert.equal(classifySensitiveUrl('https://pay.weixin.qq.com/checkout').sensitive, true)
  assert.equal(classifySensitiveUrl('https://example.org/docs/guide').sensitive, false)
  assert.equal(classifySensitiveUrl('https://internal.partner.test/admin', ['partner.test']).sensitive, true)
  assert.equal(isHighRiskBrowserAction('确认删除实例'), true)
  assert.equal(isHighRiskBrowserAction('查看详情'), false)
  assert.equal(isHighRiskBrowserAction('刚刚'), false)
  assert.equal(isHighRiskBrowserAction('发布微博'), false)
})

test('v0.5 Cloud Browser CDP driver renders ARIA tree, enforces sensitive-site approvals, saves screenshot artifact, and auto-scrubs cookies/storage on turn end', async t => {
  const cdp = await startMockCdpServer()
  let step = 0
  const llmRequests: string[] = []
  const llm = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    llmRequests.push(raw)
    step++
    if (step === 1) {
      sendSseReply(res, {
        toolCalls: [
          ['browser_open', { url: 'https://console.aliyun.com/ecs' }],
          ['browser_snapshot', {}],
          ['browser_click', { target: '@e2', description: '确认删除实例' }],
          ['browser_extract', {}],
          ['browser_screenshot', {}],
        ],
      })
    } else {
      sendSseReply(res, { text: '已完成云端浏览器检查并截图归档。' })
    }
  })
  await new Promise<void>(r => llm.listen(0, '127.0.0.1', r))
  const llmAddr = llm.address()
  assert(llmAddr && typeof llmAddr !== 'string')

  const home = mkdtempSync(join(tmpdir(), 'dao-v05-browser-'))
  const config = configuration({
    DAO_HOME: home,
    DEEPSEEK_API_KEY: 'llm-key',
    DAO_BASE_URL: `http://127.0.0.1:${llmAddr.port}/v1`,
    DAO_MODEL: 'mock-browser',
    DAO_EXECUTION_MODE: 'confirm-writes',
    DAO_BROWSER_WS_ENDPOINT: cdp.endpoint,
    DAO_BROWSER_AUTO_SCRUB: '1',
  })
  const app = createApp(config)
  t.after(async () => {
    await app.close()
    cdp.close()
    llm.close()
    llm.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })

  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: postHeaders(config.origin.host),
    payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
  })
  const authHeader = { authorization: `Bearer ${pairRes.json().accessToken}` }

  // Add a secret to verify browser_extract scrubs it from page text too.
  await app.inject({
    method: 'POST',
    url: '/api/secrets',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { name: 'leak_check', level: 'auto', value: 'browser-leak-999' },
  })

  await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { prompt: '打开阿里云控制台检查实例并截图' },
  })

  // Approval 1: opening sensitive site console.aliyun.com -> allow
  let approval1Id = ''
  let approval1Hash = ''
  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    assert.equal(page.jobs[0]?.status, 'waiting')
    assert.equal(page.jobs[0].approvals[0].kind, 'browser.action')
    assert.match(page.jobs[0].approvals[0].title, /敏感站点/)
    approval1Id = page.jobs[0].approvals[0].id
    approval1Hash = page.jobs[0].approvals[0].actionHash
  })
  await app.inject({
    method: 'POST',
    url: `/api/approvals/${approval1Id}`,
    headers: postHeaders(config.origin.host, authHeader),
    payload: { decision: 'allow', actionHash: approval1Hash },
  })

  // Approval 2: high-risk click "@e2 确认删除实例" on sensitive site -> DENY!
  let approval2Id = ''
  let approval2Hash = ''
  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    assert.equal(page.jobs[0]?.status, 'waiting')
    assert.equal(page.jobs[0].approvals.length, 2)
    approval2Id = page.jobs[0].approvals[1].id
    approval2Hash = page.jobs[0].approvals[1].actionHash
  })
  await app.inject({
    method: 'POST',
    url: `/api/approvals/${approval2Id}`,
    headers: postHeaders(config.origin.host, authHeader),
    payload: { decision: 'deny', actionHash: approval2Hash },
  })

  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    assert.equal(page.jobs[0]?.status, 'completed')
  })

  // Verify ARIA tree snapshot with @e1/@e2 refs was returned to LLM and secret scrubbed from extract!
  const followup = llmRequests.at(-1)!
  assert.match(followup, /\[@e1\] textbox/)
  assert.match(followup, /\[@e2\] button/)
  assert.match(followup, /用户拒绝执行该浏览器点击操作/)
  assert.doesNotMatch(followup, /browser-leak-999/)
  assert.match(followup, /\[REDACTED\]/)

  // Verify screenshot artifact was stored as image/png data URL!
  const artMatch = followup.match(/\[artifact: ([a-f0-9-]+)\]/)
  assert.ok(artMatch)
  const artRes = await app.inject({
    method: 'GET',
    url: `/api/artifacts/${artMatch[1]}`,
    headers: { host: config.origin.host, ...authHeader },
  })
  assert.equal(artRes.statusCode, 200)
  assert.equal(artRes.json().mimeType, 'image/png')
  assert.match(artRes.json().content, /^data:image\/png;base64,/)

  // Verify sensitive-site cookies & origin storage were AUTOMATICALLY scrubbed on turn end!
  await t.waitFor(() => {
    assert.ok(cdp.calls.some(c => c.method === 'Network.clearBrowserCookies'))
    assert.ok(cdp.calls.some(c => c.method === 'Storage.clearDataForOrigin' && c.params.origin === 'https://console.aliyun.com'))
  })

  const statusRes = await app.inject({ method: 'GET', url: '/api/browser/status', headers: { host: config.origin.host, ...authHeader } })
  assert.equal(statusRes.statusCode, 200)
  assert.equal(statusRes.json().configured, true)
  assert.equal(statusRes.json().sensitiveOriginsCount, 0)
})
