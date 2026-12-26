import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createCdpBrowserManager } from '../packages/server/browser/cdp.ts'
import { createBrowserInteractions } from '../packages/server/browser/interactions.ts'
import { classifySensitiveUrl } from '../packages/server/browser/sensitive-sites.ts'
import { createBrowserTools } from '../packages/server/browser/tools.ts'
import { listAuditEvents, openDatabase } from '../packages/server/db.ts'
import { createSecretsVault } from '../packages/server/secrets.ts'

function encodeWsText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(payload.length, 2)
  return Buffer.concat([header, payload])
}

async function startConfigurableMockCdp(opts: {
  failIsolatedWorld?: boolean
  failStorageClear?: boolean
  throwOnBlindEval?: boolean
} = {}) {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = []
  const sockets = new Set<import('node:stream').Duplex>()
  let currentUrl = 'about:blank'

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
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n'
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
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); offset = 4 }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); offset = 10 }
        const maskLen = masked ? 4 : 0
        if (buf.length < offset + maskLen + len) return
        const mask = masked ? buf.subarray(offset, offset + 4) : null
        const payload = Buffer.from(buf.subarray(offset + maskLen, offset + maskLen + len))
        buf = buf.subarray(offset + maskLen + len)
        if (opcode === 8) { socket.end(); return }
        if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]!
        const msg = JSON.parse(payload.toString('utf8')) as { id: number; method: string; params?: Record<string, unknown> }
        calls.push({ method: msg.method, params: msg.params ?? {} })

        if (msg.method === 'Page.createIsolatedWorld' && opts.failIsolatedWorld) {
          socket.write(encodeWsText(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'Isolated world disabled' } })))
          continue
        }
        if (msg.method === 'Storage.clearDataForOrigin' && opts.failStorageClear) {
          socket.write(encodeWsText(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'Storage wipe blocked' } })))
          continue
        }
        if (msg.method === 'Runtime.evaluate' && opts.throwOnBlindEval && String(msg.params?.expression || '').includes('expectedOrigin')) {
          socket.write(encodeWsText(JSON.stringify({ id: msg.id, error: { code: -32000, message: 'Target closed mid-fill' } })))
          continue
        }

        let result: Record<string, unknown> = {}
        if (msg.method === 'Page.navigate') {
          currentUrl = String(msg.params?.url || 'about:blank')
          result = { frameId: 'f1' }
        } else if (msg.method === 'Page.getFrameTree') {
          result = { frameTree: { frame: { id: 'f1', url: currentUrl } } }
        } else if (msg.method === 'Page.createIsolatedWorld') {
          result = { executionContextId: 55 }
        } else if (msg.method === 'Network.getCookies') {
          result = { cookies: [{ name: 'sid', domain: 'console.aliyun.com', path: '/' }] }
        } else if (msg.method === 'Runtime.evaluate') {
          const origin = /^https?:\/\//i.test(currentUrl) ? new URL(currentUrl).origin : ''
          result = { result: { value: JSON.stringify({ url: currentUrl, origin, title: 'Page', readyState: 'complete', isHtml: true, textLen: 40 }) } }
        }
        socket.write(encodeWsText(JSON.stringify({ id: msg.id, result })))
      }
    })
  })

  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  const port = addr && typeof addr !== 'string' ? addr.port : 0
  return {
    endpoint: `http://127.0.0.1:${port}`,
    calls,
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise<void>(r => server.close(() => r()))
    },
  }
}

test('P0-05: tiered browser auto-scrub preserves normal/auth logins while scrubbing critical origins with origin-scoped cookies', async () => {
  assert.equal(classifySensitiveUrl('https://news.example.com/feed').tier, 'normal')
  assert.equal(classifySensitiveUrl('https://forum.example.com/login').tier, 'auth')
  assert.equal(classifySensitiveUrl('https://console.aliyun.com/ecs').tier, 'critical')
  assert.equal(classifySensitiveUrl('https://shop.example.com/checkout').tier, 'critical')

  const home = mkdtempSync(join(tmpdir(), 'dao-p0-05-tier-'))
  const db = openDatabase(home)
  const cdp = await startConfigurableMockCdp()
  const browser = createCdpBrowserManager({ endpoint: cdp.endpoint, db }) // defaults to 'critical'

  try {
    // Visit normal site + ordinary login page -> onTurnFinished must NOT clear cookies!
    await browser.open('https://forum.example.com/login')
    await browser.onTurnFinished()
    assert.equal(cdp.calls.some(c => c.method === 'Network.clearBrowserCookies' || c.method === 'Network.deleteCookies'), false)

    // Visit critical cloud console -> onTurnFinished scrubs ONLY that critical origin via origin-scoped cookies!
    await browser.open('https://console.aliyun.com/billing')
    await browser.onTurnFinished()
    assert.ok(cdp.calls.some(c => c.method === 'Network.getCookies'))
    assert.ok(cdp.calls.some(c => c.method === 'Network.deleteCookies' && c.params.domain === 'console.aliyun.com'))
    assert.equal(cdp.calls.some(c => c.method === 'Network.clearBrowserCookies'), false)
    assert.ok(cdp.calls.some(c => c.method === 'Storage.clearDataForOrigin' && c.params.origin === 'https://console.aliyun.com'))
    const audits = listAuditEvents(db, 20)
    assert.ok(audits.some(a => a.eventType === 'browser.sensitive_scrubbed'))
  } finally {
    await browser.close()
    await cdp.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('P0-05: blindFillInIsolatedWorld fails closed when Isolated World fails and scrub failure audits honestly', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-p0-05-failclosed-'))
  const db = openDatabase(home)
  const cdp = await startConfigurableMockCdp({ failIsolatedWorld: true, failStorageClear: true })
  const browser = createCdpBrowserManager({ endpoint: cdp.endpoint, db })

  try {
    await browser.open('https://console.aliyun.com/login')
    const fill = await browser.blindFillInIsolatedWorld({
      expectedOrigin: 'https://console.aliyun.com',
      fields: [{ id: 'password', label: '密码', kind: 'password' }],
      values: { password: 'TopSecretPassword123' },
      submit: true,
    })
    assert.equal(fill.ok, false)
    assert.match(fill.error || '', /Isolated World/)
    // Must NEVER fall back to main-world Runtime.evaluate containing the blind-fill payload!
    assert.equal(
      cdp.calls.some(c => c.method === 'Runtime.evaluate' && String(c.params.expression || '').includes('TopSecretPassword123')),
      false,
    )

    // Storage clear failure must NOT record success!
    const scrub = await browser.scrubSensitiveState('turn-end', 'critical')
    assert.equal(scrub.ok, false)
    assert.deepEqual(scrub.failedOrigins, ['https://console.aliyun.com'])
    const audits = listAuditEvents(db, 20)
    assert.ok(audits.some(a => a.eventType === 'browser.blind_fill_isolated_world_failed'))
    assert.ok(audits.some(a => a.eventType === 'browser.sensitive_scrub_failed'))
    assert.equal(audits.some(a => a.eventType === 'browser.sensitive_scrubbed'), false)
  } finally {
    await browser.close()
    await cdp.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('P0-05: blind-fill exception never deadlocks waiting job, and active takeover blocks concurrent agent browser tools', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-p0-05-lock-'))
  const db = openDatabase(home)
  const cdp = await startConfigurableMockCdp({ throwOnBlindEval: true })
  const browser = createCdpBrowserManager({ endpoint: cdp.endpoint, db })
  const secrets = createSecretsVault(db, 'test-secret-key')
  const emitted: Array<{ type: string; data: unknown }> = []
  const interactions = createBrowserInteractions({
    db,
    browser,
    secrets,
    emit: ev => emitted.push(ev),
  })

  try {
    await browser.open('https://console.aliyun.com/login')

    // 1. Start blind-input wait, submit while CDP throws -> job promise MUST resolve cleanly without hanging!
    const ac = new AbortController()
    const waitPromise = interactions.requestBlindInput({
      jobId: 'job-1',
      title: '登录',
      reason: '输入密码',
      fields: [{ id: 'password', label: '密码', kind: 'password' }],
      hooks: {
        signal: ac.signal,
        onActivity() {},
        onText() {},
        onCheckpoint() {},
        async approve() { return true },
      },
    })
    await new Promise(r => setTimeout(r, 20))
    const pending = interactions.getPendingBlindInput()
    assert.ok(pending)

    const submitRes = await interactions.submitBlindInput(pending.id, {
      values: { password: 'SuperSecretValue999' },
      submit: true,
    }, 'owner')
    assert.equal(submitRes.ok, true)
    assert.equal(submitRes.result?.ok, false)

    const resolved = await waitPromise
    assert.equal(resolved.cancelled, false)
    assert.equal(resolved.fillResult?.ok, false)
    assert.ok(emitted.some(e => e.type === 'browser.blind_input.resolved' && (e.data as { status: string }).status === 'failed'))
    // Secret must never appear in audit logs
    const auditJson = JSON.stringify(listAuditEvents(db, 20))
    assert.doesNotMatch(auditJson, /SuperSecretValue999/)

    // 2. Mutual exclusion: while human takeover is active, agent browser_open / browser_click MUST fail closed!
    const takeoverPromise = interactions.requestTakeover({
      jobId: 'job-2',
      reason: '请扫码登录',
      hooks: {
        signal: ac.signal,
        onActivity() {},
        onText() {},
        onCheckpoint() {},
        async approve() { return true },
      },
    })
    await new Promise(r => setTimeout(r, 20))
    const pendingTakeover = interactions.getPendingTakeover()
    assert.ok(pendingTakeover)

    const tools = createBrowserTools({
      browser,
      interactions,
      secrets,
      getExecutionMode: () => 'autonomous',
    })({
      jobId: 'job-2',
      workspaceRoot: home,
      dataDir: home,
      hooks: {
        signal: ac.signal,
        onActivity() {},
        onText() {},
        onCheckpoint() {},
        async approve() { return true },
      },
      getSecrets: () => [],
      onSideEffect() {},
    })
    const openTool = tools.find(t => t.name === 'browser_open')!
    await assert.rejects(
      async () => openTool.execute('t1', { url: 'https://example.com' }, ac.signal, undefined, {} as never),
      /人工接管/,
    )

    await interactions.resolveTakeover(pendingTakeover.id, { completed: true }, 'owner')
    const tkOutcome = await takeoverPromise
    assert.equal(tkOutcome.completed, true)
  } finally {
    await browser.close()
    await cdp.close()
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
