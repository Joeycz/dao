import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { buildCleanBashEnv } from '../packages/server/sandbox-worker.ts'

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

async function startInteractiveMockCdp() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const sockets = new Set<import('node:stream').Duplex>()
  let currentUrl = 'about:blank'
  let currentTitle = 'Blank'
  let echoedSecretInDom = ''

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
          currentTitle = '企业后台登录'
          result = { frameId: 'frame-main' }
        } else if (msg.method === 'Page.getFrameTree') {
          result = { frameTree: { frame: { id: 'frame-main', url: currentUrl } } }
        } else if (msg.method === 'Page.createIsolatedWorld') {
          result = { executionContextId: 77 }
        } else if (msg.method === 'Page.startScreencast') {
          result = {}
          setTimeout(() => {
            if (!socket.destroyed) {
              socket.write(encodeWsText(JSON.stringify({
                method: 'Page.screencastFrame',
                params: {
                  data: '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAEBAQEBAQEBAQEBAQEBAQEBAQE=',
                  sessionId: 9,
                  metadata: { deviceWidth: 1280, deviceHeight: 800 },
                },
              })))
            }
          }, 20)
        } else if (msg.method === 'Page.captureScreenshot') {
          result = { data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' }
        } else if (msg.method === 'Target.getTargets') {
          result = { targetInfos: [{ targetId: 'tab-1', type: 'page', title: currentTitle, url: currentUrl }] }
        } else if (msg.method === 'Accessibility.getFullAXTree') {
          result = {
            nodes: [
              { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: currentTitle }, childIds: ['2', '3'] },
              { nodeId: '2', role: { value: 'textbox' }, name: { value: '用户名' }, backendDOMNodeId: 201, childIds: [] },
              { nodeId: '3', role: { value: 'button' }, name: { value: '登录' }, backendDOMNodeId: 202, childIds: [] },
            ],
          }
        } else if (msg.method === 'Runtime.evaluate') {
          const expr = String(msg.params?.expression || '')
          if (msg.params?.contextId === 77 && expr.includes('expectedOrigin')) {
            // Simulate Isolated World blind-fill capturing what was typed & echoing it into DOM text later to test scrubSecrets!
            const match = expr.match(/"value":"([^"]+)"/g)
            if (match?.length) {
              echoedSecretInDom = match.map(m => m.slice(9, -1)).join(' ')
            }
            const origin = /^https?:\/\//i.test(currentUrl) ? new URL(currentUrl).origin : ''
            result = {
              result: {
                value: {
                  ok: true,
                  origin,
                  filledFields: ['username', 'password'],
                  submitted: true,
                },
              },
            }
          } else if (expr.includes('innerText')) {
            result = {
              result: {
                value: JSON.stringify({
                  url: currentUrl,
                  title: currentTitle,
                  text: `欢迎进入控制台 ECHO=${echoedSecretInDom}`,
                }),
              },
            }
          } else if (expr.includes('readyState')) {
            const origin = /^https?:\/\//i.test(currentUrl) ? new URL(currentUrl).origin : ''
            result = {
              result: {
                value: JSON.stringify({ url: currentUrl, origin, title: currentTitle, readyState: 'complete' }),
              },
            }
          } else {
            result = { result: { value: 'OK' } }
          }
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

test('v0.7 Autonomous browser opens sensitive sites freely, performs Isolated World blind secret input with zero LLM/DB/log leakage, and supports live takeover streaming + Chinese IME', async t => {
  const cdp = await startInteractiveMockCdp()
  const llmRequests: string[] = []
  let step = 0
  const llm = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    llmRequests.push(raw)
    step++
    if (step === 1) {
      // Autonomous open on sensitive site (zero nagging approval!) + blind secret input + extract + press/scroll/tabs + live takeover
      sendSseReply(res, {
        toolCalls: [
          ['browser_open', { url: 'https://console.aliyun.com/login' }],
          ['browser_request_secret_input', {
            title: '登录阿里云控制台',
            reason: '当前页面需要账号和密码，请通过隐私盲填框输入。',
            fields: [
              { id: 'username', label: '账号', kind: 'username' },
              { id: 'password', label: '密码', kind: 'password' },
            ],
            autoSubmit: true,
          }],
          ['browser_extract', {}],
          ['browser_press', { key: 'Enter' }],
          ['browser_scroll', { direction: 'down', pixels: 400 }],
          ['browser_tabs', { action: 'list' }],
          ['browser_request_takeover', { reason: '请完成扫码或滑动验证码验证后交还控制权。' }],
        ],
      })
    } else {
      sendSseReply(res, { text: '已完成隐私盲填登录与人工接管验证。' })
    }
  })
  await new Promise<void>(r => llm.listen(0, '127.0.0.1', r))
  const llmAddr = llm.address()
  assert(llmAddr && typeof llmAddr !== 'string')

  const home = mkdtempSync(join(tmpdir(), 'dao-v07-browser-'))
  const config = configuration({
    DAO_HOME: home,
    DEEPSEEK_API_KEY: 'llm-key',
    DAO_BASE_URL: `http://127.0.0.1:${llmAddr.port}/v1`,
    DAO_MODEL: 'mock-v07',
    DAO_EXECUTION_MODE: 'autonomous',
    DAO_BROWSER_WS_ENDPOINT: cdp.endpoint,
    DAO_LOCAL_CALLERS: 'off',
  })
  const app = createApp(config)
  const streamAbort = new AbortController()
  t.after(async () => {
    streamAbort.abort()
    await app.close()
    cdp.close()
    llm.close()
    llm.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const serverAddr = app.server.address()
  assert(serverAddr && typeof serverAddr !== 'string')
  config.origin.port = String(serverAddr.port)
  const origin = config.origin.origin

  const pairRes = await fetch(`${origin}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ token: app.dao.auth.bootstrapCode!, mode: 'bearer' }),
  })
  const token = (await pairRes.json() as { accessToken: string }).accessToken
  const auth = { Authorization: `Bearer ${token}` }

  // Enqueue job -> opens console.aliyun.com WITHOUT approval prompt, then pauses cleanly on blind input modal!
  await fetch(`${origin}/api/jobs`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ prompt: '帮我登录阿里云控制台检查状态' }),
  })

  let blindReqId = ''
  await t.waitFor(async () => {
    const page = await (await fetch(`${origin}/api/jobs`, { headers: auth })).json() as {
      jobs: Array<{ status: string; approvals: unknown[] }>
      pendingBlindInput: { id: string; origin: string; sensitive: boolean } | null
    }
    assert.equal(page.jobs[0]?.status, 'waiting')
    // Zero unnecessary approval cards on browser_open in autonomous mode!
    assert.equal(page.jobs[0]?.approvals.length, 0)
    assert.ok(page.pendingBlindInput)
    assert.equal(page.pendingBlindInput.origin, 'https://console.aliyun.com')
    assert.equal(page.pendingBlindInput.sensitive, true)
    blindReqId = page.pendingBlindInput.id
  })

  // Submit blind credentials out-of-band (save to vault + retain login 30m)
  const secretPass = 'UltraSecretPass987654!'
  const blindSubmit = await fetch(`${origin}/api/browser/blind-fill/${blindReqId}`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({
      values: { username: 'ops@example.com', password: secretPass },
      submit: true,
      retainLoginMinutes: 30,
      saveToVaultPrefix: 'aliyun_ops',
    }),
  })
  assert.equal(blindSubmit.status, 200)

  // Next, agent pauses on browser_request_takeover!
  let takeoverId = ''
  await t.waitFor(async () => {
    const page = await (await fetch(`${origin}/api/jobs`, { headers: auth })).json() as {
      pendingTakeover: { id: string; origin: string } | null
    }
    assert.ok(page.pendingTakeover)
    assert.equal(page.pendingTakeover.origin, 'https://console.aliyun.com')
    takeoverId = page.pendingTakeover.id
  })

  // Connect live Screencast SSE stream and verify frame arrives + ack is sent
  const streamRes = await fetch(`${origin}/api/browser/stream`, {
    headers: { ...auth, Accept: 'text/event-stream' },
    signal: streamAbort.signal,
  })
  assert.equal(streamRes.status, 200)
  const reader = streamRes.body!.getReader()
  const decoder = new TextDecoder()
  let receivedFrame = false
  const readUntilFrame = async () => {
    let text = ''
    while (!receivedFrame) {
      const { done, value } = await reader.read()
      if (done) break
      text += decoder.decode(value, { stream: true })
      if (text.includes('event: frame')) receivedFrame = true
    }
  }
  await readUntilFrame()
  assert.equal(receivedFrame, true)
  assert.ok(cdp.calls.some(c => c.method === 'Page.startScreencast'))
  await t.waitFor(() => {
    assert.ok(cdp.calls.some(c => c.method === 'Page.screencastFrameAck'))
  })

  // Forward human mouse click + Chinese IME text input directly to remote browser!
  for (const payload of [
    { kind: 'mouse', action: 'click', x: 320, y: 240, button: 'left' },
    { kind: 'text', text: '北京高新' },
  ]) {
    const inp = await fetch(`${origin}/api/browser/input`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify(payload),
    })
    assert.equal(inp.status, 200)
  }
  assert.ok(cdp.calls.some(c => c.method === 'Input.dispatchMouseEvent' && c.params.x === 320))
  assert.ok(cdp.calls.some(c => c.method === 'Input.insertText' && c.params.text === '北京高新'))

  // Close stream -> automatically stops screencast!
  streamAbort.abort()
  await t.waitFor(() => {
    assert.ok(cdp.calls.some(c => c.method === 'Page.stopScreencast'))
  })

  // Complete takeover and hand back to Dao!
  const doneRes = await fetch(`${origin}/api/browser/takeover/${takeoverId}/complete`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ completed: true, retainLoginMinutes: 30, note: '已扫码通过' }),
  })
  assert.equal(doneRes.status, 200)

  await t.waitFor(async () => {
    const page = await (await fetch(`${origin}/api/jobs`, { headers: auth })).json() as { jobs: Array<{ status: string }> }
    assert.equal(page.jobs[0]?.status, 'completed')
  })

  // Verify CDP used Isolated World and NEVER called Runtime.enable!
  assert.ok(cdp.calls.some(c => c.method === 'Page.createIsolatedWorld'))
  assert.ok(!cdp.calls.some(c => c.method === 'Runtime.enable'))

  // CRITICAL PRIVACY INVARIANT: secretPass MUST NOT appear in LLM context (even after DOM echo!), jobs, audit, or main.jsonl!
  const allLlmText = llmRequests.join('\n')
  assert.doesNotMatch(allLlmText, /UltraSecretPass987654!/)
  assert.match(allLlmText, /\[REDACTED\]/)
  assert.match(allLlmText, /已扫码通过/)

  const jobsText = await (await fetch(`${origin}/api/jobs`, { headers: auth })).text()
  const auditText = await (await fetch(`${origin}/api/audit?limit=50`, { headers: auth })).text()
  const sessionFile = readFileSync(join(home, 'sessions', 'main.jsonl'), 'utf8')
  assert.doesNotMatch(jobsText, /UltraSecretPass987654!/)
  assert.doesNotMatch(auditText, /UltraSecretPass987654!/)
  assert.doesNotMatch(sessionFile, /UltraSecretPass987654!/)

  // Verify vault stored encrypted secret at 'ask' level
  const secretsRes = await (await fetch(`${origin}/api/secrets`, { headers: auth })).json() as { secrets: Array<{ name: string; level: string }> }
  assert.ok(secretsRes.secrets.some(s => s.name === 'aliyun_ops_password' && s.level === 'ask'))

  // Verify retainLoginMinutes kept cookies after turn end, and manual scrub clears them cleanly!
  assert.ok(!cdp.calls.some(c => c.method === 'Network.clearBrowserCookies'))
  const scrubRes = await fetch(`${origin}/api/browser/scrub`, {
    method: 'POST',
    headers: { ...auth, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({}),
  })
  assert.equal(scrubRes.status, 200)
  assert.ok(cdp.calls.some(c => c.method === 'Network.clearBrowserCookies'))
})

test('v0.7 Workstation sandbox env enables persistent user-space npm/pip toolchains without inheriting host secrets', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-ws-env-'))
  const fakeHome = join(dir, 'home')
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const prevSandboxHome = process.env.DAO_SANDBOX_HOME
  const prevSecret = process.env.DEEPSEEK_API_KEY
  process.env.DAO_SANDBOX_HOME = fakeHome
  process.env.DEEPSEEK_API_KEY = 'host-secret-must-not-leak'
  try {
    const env = buildCleanBashEnv(join(dir, 'workspace'), 'job-ws-1')
    assert.equal(env.HOME, fakeHome)
    assert.equal(env.PIP_USER, '1')
    assert.equal(env.NPM_CONFIG_PREFIX, join(fakeHome, '.local'))
    assert.ok(env.PATH?.includes(join(fakeHome, '.local', 'bin')))
    assert.equal(env.DEEPSEEK_API_KEY, undefined)
  } finally {
    if (prevSandboxHome === undefined) delete process.env.DAO_SANDBOX_HOME
    else process.env.DAO_SANDBOX_HOME = prevSandboxHome
    if (prevSecret === undefined) delete process.env.DEEPSEEK_API_KEY
    else process.env.DEEPSEEK_API_KEY = prevSecret
  }
})
