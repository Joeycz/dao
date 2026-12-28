import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Duplex } from 'node:stream'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { createCdpBrowserManager } from '../packages/server/browser/cdp.ts'
import { createBrowserInteractions } from '../packages/server/browser/interactions.ts'
import { createBrowserTools } from '../packages/server/browser/tools.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase } from '../packages/server/db.ts'
import { createDeviceChannel } from '../packages/server/device-channel.ts'
import { createMemoryTools } from '../packages/server/executors/memory-tools.ts'
import type { ExecutorHooks } from '../packages/server/executors/types.ts'
import { createWorkspaceTools } from '../packages/server/executors/workspace-tools.ts'
import { createMemoryStore, scrubSecrets } from '../packages/server/memory.ts'
import { assertSafeOutboundUrl, isPrivateIp, safeFetchWithRedirects } from '../packages/server/net-guard.ts'
import { createAuditNotificationSink } from '../packages/server/notify.ts'
import { backupDataDir, restoreDataDir, runDiagnostics } from '../packages/server/ops.ts'
import { createProviderStore } from '../packages/server/provider.ts'
import { createSecretsVault } from '../packages/server/secrets.ts'
import { createTimeline } from '../packages/server/timeline.ts'
import { createWebTools } from '../packages/server/web-tools.ts'

const ROOT = resolve(import.meta.dirname, '..')

function makeHooks(overrides: Partial<ExecutorHooks> = {}): ExecutorHooks {
  return {
    signal: new AbortController().signal,
    onText() {},
    onActivity() {},
    approve: async () => true,
    onCheckpoint() {},
    ...overrides,
  }
}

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

async function startMockCdp(
  handler: (method: string, params: Record<string, unknown>, sendEvent: (m: string, p: unknown) => void) => Record<string, unknown>,
) {
  const sockets = new Set<Duplex>()
  const sendEvent = (method: string, params: unknown) => {
    const frame = encodeWsText(JSON.stringify({ method, params }))
    for (const s of sockets) {
      if (!s.destroyed) s.write(frame)
    }
  }

  const server = createServer((req, res) => {
    if (req.url === '/json/list') {
      const port = (server.address() as AddressInfo).port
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
        try {
          const result = handler(msg.method, msg.params ?? {}, sendEvent)
          if ('__cdpError' in result) {
            socket.write(encodeWsText(JSON.stringify({ id: msg.id, error: { message: String(result.__cdpError) } })))
          } else {
            socket.write(encodeWsText(JSON.stringify({ id: msg.id, result })))
          }
        } catch (err) {
          socket.write(encodeWsText(JSON.stringify({ id: msg.id, error: { message: err instanceof Error ? err.message : String(err) } })))
        }
      }
    })
  })

  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as AddressInfo).port
  return {
    endpoint: `http://127.0.0.1:${port}`,
    sendEvent,
    close: async () => {
      for (const s of sockets) s.destroy()
      await new Promise<void>(r => server.close(() => r()))
    },
  }
}

test('M01: blindFillInIsolatedWorld fails closed before writing when Isolated World fails, resolves @eN inside Isolated World, and scrubs 4-digit OTPs', async () => {
  // 1. 4-digit OTP scrubbing
  assert.equal(scrubSecrets('您的验证码 4829 已填写', ['4829']), '您的验证码 [REDACTED] 已填写')
  assert.equal(scrubSecrets('abc', ['abc']), 'abc', '3-char strings should remain unredacted')

  // 2. Isolated World failure -> ZERO DOM writes even for @e1 ref!
  let writeAttempts = 0
  const mockFail = await startMockCdp((method, params) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: 'https://bank.example.com/login' } } }
    if (method === 'Page.createIsolatedWorld') return { __cdpError: 'isolated world blocked' }
    if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('location.href')) {
      return { result: { value: JSON.stringify({ url: 'https://bank.example.com/login', title: 'Login' }) } }
    }
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: [{ nodeId: '1', backendDOMNodeId: 101, role: { value: 'textbox' }, name: { value: 'Password' } }] }
    }
    if (method === 'Runtime.callFunctionOn' || method === 'DOM.resolveNode') {
      writeAttempts++
      return { result: { value: true } }
    }
    return {}
  })
  try {
    const browser = createCdpBrowserManager({ endpoint: mockFail.endpoint })
    await browser.snapshot()
    const res = await browser.blindFillInIsolatedWorld({
      expectedOrigin: 'https://bank.example.com',
      fields: [{ id: 'pwd', label: 'Password', kind: 'password', target: '@e1' }],
      values: { pwd: 'SuperSecret!123' },
    })
    assert.equal(res.ok, false)
    assert.match(res.error ?? '', /Isolated World/)
    assert.equal(writeAttempts, 0, 'must never write to DOM when Isolated World creation fails')
    await browser.close()
  } finally {
    await mockFail.close()
  }

  // 3. Isolated World succeeds -> DOM.resolveNode MUST carry executionContextId === 777
  const resolveNodeContexts: unknown[] = []
  const mockOk = await startMockCdp((method, params) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f1', url: 'https://bank.example.com/login' } } }
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 777 }
    if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('location.href')) {
      return { result: { value: JSON.stringify({ url: 'https://bank.example.com/login', title: 'Login' }) } }
    }
    if (method === 'Accessibility.getFullAXTree') {
      return { nodes: [{ nodeId: '1', backendDOMNodeId: 101, role: { value: 'textbox' }, name: { value: 'Password' } }] }
    }
    if (method === 'DOM.resolveNode') {
      resolveNodeContexts.push(params.executionContextId)
      return { object: { objectId: 'iso-obj-1' } }
    }
    if (method === 'Runtime.callFunctionOn') {
      assert.equal(params.objectId, 'iso-obj-1')
      return { result: { value: 'OK' } }
    }
    return {}
  })
  try {
    const browser = createCdpBrowserManager({ endpoint: mockOk.endpoint })
    await browser.snapshot()
    const res = await browser.blindFillInIsolatedWorld({
      expectedOrigin: 'https://bank.example.com',
      fields: [{ id: 'pwd', label: 'Password', kind: 'password', target: '@e1' }],
      values: { pwd: 'SuperSecret!123' },
    })
    assert.equal(res.ok, true)
    assert.deepEqual(res.filledFields, ['pwd'])
    assert.deepEqual(resolveNodeContexts, [777], '@eN resolution must be pinned inside Isolated World executionContextId')
    await browser.close()
  } finally {
    await mockOk.close()
  }
})

test('M02: critical navigation tracking avoids global cookie wipe on failure and reports disconnected manual scrub honestly', async () => {
  let globalClearCalls = 0
  let failGetCookies = true
  const mock = await startMockCdp((method, params) => {
    if (method === 'Network.getCookies') {
      if (failGetCookies) return { __cdpError: 'network domain busy' }
      return { cookies: [{ name: 'sid', domain: 'console.aliyun.com', path: '/' }] }
    }
    if (method === 'Network.clearBrowserCookies') {
      globalClearCalls++
      return {}
    }
    if (method === 'Runtime.evaluate' && String(params.expression ?? '').includes('location.href')) {
      return { result: { value: JSON.stringify({ url: 'https://console.aliyun.com/ram', title: 'RAM' }) } }
    }
    return {}
  })
  try {
    const browser = createCdpBrowserManager({ endpoint: mock.endpoint, autoScrubMode: 'critical' })
    await browser.getPageMeta() // tracks https://console.aliyun.com from live meta
    mock.sendEvent('Page.frameNavigated', { frame: { url: 'https://pay.example.com/checkout' } })
    await new Promise(r => setTimeout(r, 30))

    // Attempt 1: Network.getCookies fails -> MUST NOT call global clearBrowserCookies, MUST return ok:false, MUST keep origins pending!
    const r1 = await browser.scrubSensitiveState('turn-end', 'critical')
    assert.equal(r1.ok, false)
    assert.equal(globalClearCalls, 0, 'critical tiered scrub must never fall back to global clearBrowserCookies')

    // Attempt 2: Network.getCookies recovers -> pending origins are still tracked and now cleanly scrubbed!
    failGetCookies = false
    const r2 = await browser.scrubSensitiveState('turn-end', 'critical')
    assert.equal(r2.ok, true)
    assert.ok(r2.scrubbedOrigins.includes('https://console.aliyun.com'))
    await browser.close()
  } finally {
    await mock.close()
  }

  // Disconnected browser manual scrub -> honest failure
  const deadBrowser = createCdpBrowserManager({ endpoint: 'http://127.0.0.1:1' })
  const deadRes = await deadBrowser.scrubSensitiveState('manual:test', 'all')
  assert.equal(deadRes.ok, false)
  assert.equal(deadRes.scrubbedOrigins.length, 0)
})

test('M03: interactions handle abort during getPageMeta and hold lock + cancel timeout during slow blindFill', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-m03-'))
  const db = openDatabase(home)
  try {
    const events: Array<{ type: string; data: unknown }> = []
    let releaseMeta: (() => void) | null = null
    let lockDuringFill = false
    const fakeBrowser = {
      async getPageMeta() {
        if (releaseMeta) {
          await new Promise<void>(r => {
            const prev = releaseMeta!
            releaseMeta = () => { prev(); r() }
          })
        }
        return { url: 'https://example.com/login', origin: 'https://example.com', title: 'Login' }
      },
      registerEphemeralSecret() {},
      setSensitiveRetention() {},
      async blindFillInIsolatedWorld() {
        await new Promise(r => setTimeout(r, 110))
        lockDuringFill = interactions.isHumanControlActive().active
        return { ok: true, origin: 'https://example.com', filledFields: ['otp'], submitted: false }
      },
    }
    const secrets = createSecretsVault(db, 'c'.repeat(64))
    const interactions = createBrowserInteractions({
      db,
      browser: fakeBrowser as never,
      secrets,
      blindInputTimeoutMs: 50,
      emit: ev => events.push(ev as { type: string; data: unknown }),
    })

    // 1. Abort while awaiting getPageMeta -> never emits requested or leaks active wait
    const ac1 = new AbortController()
    releaseMeta = () => {}
    const pAbort = interactions.requestTakeover({
      jobId: 'j-abort',
      reason: 'login',
      hooks: makeHooks({ signal: ac1.signal }),
    })
    ac1.abort()
    releaseMeta()
    const abortRes = await pAbort
    assert.equal(abortRes.completed, false)
    assert.equal(interactions.isHumanControlActive().active, false)
    assert.equal(events.length, 0)

    // 2. Slow blindFill (> 50ms timeout) -> submitBlindInput cancels timeout, holds lock, emits ONLY ONE resolved event!
    releaseMeta = null
    const ac2 = new AbortController()
    const pBlind = interactions.requestBlindInput({
      jobId: 'j-blind',
      title: 'OTP',
      reason: 'Enter code',
      fields: [{ id: 'otp', label: 'OTP', kind: 'otp', target: '#otp' }],
      hooks: makeHooks({ signal: ac2.signal }),
    })
    await new Promise(r => setTimeout(r, 15))
    const req = interactions.getPendingBlindInput()!
    assert.ok(req)
    const sub = await interactions.submitBlindInput(req.id, { values: { otp: '9876' }, submit: false })
    const blindRes = await pBlind
    assert.equal(sub.ok, true)
    assert.equal(blindRes.cancelled, false)
    assert.equal(lockDuringFill, true, 'human control lock must remain active while CDP blindFill runs')
    assert.equal(interactions.isHumanControlActive().active, false)
    const resolvedEvents = events.filter(e => e.type === 'browser.blind_input.resolved')
    assert.equal(resolvedEvents.length, 1, 'must emit exactly one terminal resolved event')
    assert.equal((resolvedEvents[0]!.data as { status: string }).status, 'filled')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('M04 + Reconnect: timeline pumping guard prevents concurrent jobs across slow onJobDone and emittedOutput matches lastEventId', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-m04-'))
  const db = openDatabase(home)
  try {
    const cfg = configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0', DAO_MAX_CONCURRENT_JOBS: '1', DAO_SILENCE_TIMEOUT_MS: '5000', DAO_APPROVAL_TTL_MS: '5000' })
    let activeNow = 0
    let maxConcurrent = 0
    let finishJob1: () => void = () => {}

    const timeline = createTimeline({
      db,
      config: cfg,
      memory: createMemoryStore(db, home),
      notify: createAuditNotificationSink(db),
      isConfigured: () => true,
      onEvent() {},
      executor: {
        id: 'mock',
        displayName: 'Mock',
        async run(input, hooks) {
          activeNow++
          maxConcurrent = Math.max(maxConcurrent, activeNow)
          hooks.onText(`out:${input.prompt}`)
          if (input.prompt === 'first') {
            await new Promise<void>(r => { finishJob1 = r })
          }
          activeNow--
        },
      },
      async onJobDone() {
        // Simulate slow post-job scrub; next queued job must NOT start until this settles!
        activeNow++
        maxConcurrent = Math.max(maxConcurrent, activeNow)
        await new Promise(r => setTimeout(r, 90))
        activeNow--
      },
    })
    timeline.start()

    const j1 = timeline.enqueue('j-m04-1', 'first')
    await new Promise(r => setTimeout(r, 30))
    // Before 120ms delta flush fires, page() MUST return empty emittedOutput so reconnecting clients never double-append deltaBuf!
    const snapBeforeFlush = timeline.page({ limit: 10 }).jobs.find(j => j.id === j1.id)!
    assert.equal(snapBeforeFlush.output, '', 'unflushed deltaBuf must not appear in hydrated snapshot ahead of lastEventId')

    // After 160ms delta flush fires, emittedOutput matches the emitted delta!
    await new Promise(r => setTimeout(r, 150))
    const snapAfterFlush = timeline.page({ limit: 10 }).jobs.find(j => j.id === j1.id)!
    assert.equal(snapAfterFlush.output, 'out:first')

    // Enqueue second job AND call start() concurrently while j1 is finishing onJobDone
    const j2 = timeline.enqueue('j-m04-2', 'second')
    finishJob1()
    timeline.start()
    timeline.enqueue('j-m04-3', 'third')

    for (let i = 0; i < 60; i++) {
      const done = timeline.page({ limit: 10 }).jobs.filter(j => j.status === 'completed')
      if (done.length === 3) break
      await new Promise(r => setTimeout(r, 30))
    }
    assert.equal(maxConcurrent, 1, 'at most one job (including onJobDone) may execute concurrently')
    assert.equal(timeline.page({ limit: 10 }).jobs.find(j => j.id === j2.id)?.status, 'completed')
    await timeline.stop()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('M05: disabled explicit private provider fails closed, allowFailover=false caps candidates, locality preserved on upsert, private sub-calls isolated', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-m05-'))
  const db = openDatabase(home)
  try {
    const cfg = configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0' })
    const store = createProviderStore(db, cfg, 'd'.repeat(64))
    store.upsert({ id: 'priv-off', name: 'Corp Priv', baseUrl: 'https://llm.corp.example/v1', model: 'm1', apiKey: 'k1', roles: ['primary'], priority: 0, enabled: false, locality: 'private' })
    store.upsert({ id: 'ext-1', name: 'Ext 1', baseUrl: 'https://api.deepseek.com', model: 'ds-1', apiKey: 'k2', roles: ['primary', 'fast'], priority: 10, enabled: true })
    store.upsert({ id: 'ext-2', name: 'Ext 2', baseUrl: 'https://api.openai.com/v1', model: 'o-2', apiKey: 'k3', roles: ['primary'], priority: 20, enabled: true })

    // 1. Disabled private override -> MUST fail closed (never route to external!)
    assert.deepEqual(store.resolveRole('primary', 'priv-off', { allowFailover: true }), [])
    // 2. Unknown explicit override with allowFailover=false -> MUST fail closed
    assert.deepEqual(store.resolveRole('primary', 'deleted-provider-id', { allowFailover: false }), [])
    // 3. allowFailover=false without overrideId -> capped to 1 candidate
    assert.equal(store.resolveRole('primary', undefined, { allowFailover: false }).length, 1)
    // 4. restrictToPrivate=true for fast/compaction/sub_run -> NEVER selects external fast provider!
    assert.deepEqual(store.resolveRole('fast', undefined, { restrictToPrivate: true }), [])
    // 5. upsert preserving explicit private locality on unchanged custom URL
    store.upsert({ id: 'priv-off', name: 'Corp Priv', baseUrl: 'https://llm.corp.example/v1', model: 'm2', apiKey: '', roles: ['primary'], priority: 0, enabled: true })
    const updated = store.list().find(p => p.id === 'priv-off')!
    assert.equal(updated.locality, 'private', 'updating model on same URL must preserve explicit private locality')
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('M06 & M07: cross-origin credential redirect aborts, provider origin change blocks key reuse, non-2xx probe fails, hex IPv6 & DNS errors fail closed', async () => {
  // M07: Hex IPv4-mapped IPv6 + DNS fail-closed
  assert.equal(isPrivateIp('::ffff:7f00:1'), true)
  assert.equal(isPrivateIp('::ffff:a00:1'), true)
  assert.equal(isPrivateIp('::ffff:a9fe:a9fe'), true)
  await assert.rejects(
    assertSafeOutboundUrl('https://nonexistent.invalid/x', {
      lookupFn: (async () => { throw new Error('ENOTFOUND') }) as never,
    }),
    /无法解析目标域名/,
  )

  // M06: Cross-origin redirect with credentials aborts cleanly
  await assert.rejects(
    safeFetchWithRedirects(
      'https://api-a.example/v1',
      { method: 'GET', headers: { Authorization: 'Bearer secret-token' } },
      {
        blockCrossOriginWithCredentials: true,
        lookupFn: (async () => [{ address: '93.184.216.34', family: 4 }]) as never,
        fetchFn: (async () => new Response(null, { status: 302, headers: { location: 'https://evil-b.example/steal' } })) as never,
      },
    ),
    /跨源重定向/,
  )

  // M06: POST /api/provider changing origin with empty apiKey returns 400 AND testConnection rejects HTTP 404!
  const srv404 = createServer((_req, res) => { res.statusCode = 404; res.end('Not Found') })
  await new Promise<void>(r => srv404.listen(0, '127.0.0.1', r))
  const port404 = (srv404.address() as AddressInfo).port
  const home = mkdtempSync(join(tmpdir(), 'dao-m06-'))
  const app = createApp(configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0', DEEPSEEK_API_KEY: 'sk-real-secret-123456' }))
  try {
    const host = '127.0.0.1:5370'
    const pair = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
    })
    const authHdr = { host, authorization: `Bearer ${pair.json().accessToken}`, 'x-dao-client': 'test' }

    const badOriginRes = await app.inject({
      method: 'POST',
      url: '/api/provider',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { baseUrl: 'https://attacker.example/v1', model: 'deepseek-chat', apiKey: '' },
    })
    assert.equal(badOriginRes.statusCode, 400)
    assert.match(badOriginRes.json().error, /变更模型服务地址|旧密钥/)

    const bad404Res = await app.inject({
      method: 'POST',
      url: '/api/provider',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { baseUrl: `http://127.0.0.1:${port404}/v1`, model: 'm1', apiKey: 'sk-new-123456', testConnection: true },
    })
    assert.equal(bad404Res.statusCode, 400)
    assert.match(bad404Res.json().error, /404/)

    // M06: Post-approval secret downgrade to 'never' rejects resolution
    const vault = app.dao.secrets
    vault.upsert({ name: 'dyn_key', value: 'secret-val-9999', level: 'ask', description: 'test' })
    await assert.rejects(
      vault.resolveString('credential://dyn_key', {
        purpose: 'test',
        scope: 'https://api.example.com',
        approve: async () => {
          vault.upsert({ name: 'dyn_key', value: '', level: 'never', description: 'downgraded' })
          return true
        },
      }),
      /已调整为 never 级别|禁止智能体调用/,
    )
  } finally {
    await app.close()
    await new Promise<void>(r => srv404.close(() => r()))
    rmSync(home, { recursive: true, force: true })
  }

  // M07: browser_tabs(new) blocks internal SSRF URL before calling browser.tabs()
  let tabsCalled = false
  const bToolsFactory = createBrowserTools({
    browser: {
      configured: () => true,
      getEphemeralSecrets: () => [],
      async tabs() { tabsCalled = true; return [] },
    } as never,
    interactions: { isHumanControlActive: () => ({ active: false, kind: null }) } as never,
    secrets: { resolveString: async (s: string) => s, allSecretValues: () => [] } as never,
    getExecutionMode: () => 'autonomous',
  })
  const bTools = bToolsFactory({
    jobId: 'j1',
    workspaceRoot: tmpdir(),
    dataDir: tmpdir(),
    hooks: makeHooks(),
    getSecrets: () => [],
    onSideEffect() {},
  })
  const tabsTool = bTools.find(t => t.name === 'browser_tabs')!
  await assert.rejects(
    tabsTool.execute('c1', { action: 'new', target: 'http://127.0.0.1:5370/api/health' }, undefined, undefined, undefined as never),
    /SSRF|内网/,
  )
  assert.equal(tabsCalled, false)
})

test('M08 & M09: side effects recorded before web_fetch POST/memory_save/deliver_file, blockedPathPrefixes enforced recursively, deliver_file rejects symlinks', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-m08-09-'))
  const db = openDatabase(home)
  const workspace = join(home, 'workspace')
  mkdirSync(join(workspace, 'secret-dir'), { recursive: true })
  writeFileSync(join(workspace, 'secret-dir', 'leak.txt'), 'TOP_SECRET_NEEDLE')
  writeFileSync(join(workspace, 'public.txt'), 'hello public')
  symlinkSync(join(workspace, 'secret-dir', 'leak.txt'), join(workspace, 'link.txt'))

  try {
    let sideEffects = 0
    const hooks = makeHooks({
      onSaveArtifact: () => 'art-1',
    })

    // M08: memory_save triggers onSideEffect
    const memory = createMemoryStore(db, home)
    const memTools = createMemoryTools(memory, hooks, false, () => { sideEffects++ })
    await memTools.find(t => t.name === 'memory_save')!.execute('c1', { slug: 's1', content: 'remember me' }, undefined, undefined, undefined as never)
    assert.equal(sideEffects, 1)

    // M08: web_fetch POST triggers onSideEffect even before/during fetch
    const vault = createSecretsVault(db, 'e'.repeat(64))
    const webToolsFactory = createWebTools({ secrets: vault, allowPrivateUrls: true })
    const webTools = webToolsFactory({
      jobId: 'j1',
      workspaceRoot: workspace,
      dataDir: home,
      hooks,
      getSecrets: () => [],
      onSideEffect: () => { sideEffects++ },
    })
    await webTools.find(t => t.name === 'web_fetch')!.execute('c2', { url: 'http://127.0.0.1:1/post', method: 'POST', body: 'hi' }, undefined, undefined, undefined as never).catch(() => {})
    assert.equal(sideEffects, 2)

    // M09: blockedPathPrefixes enforced recursively in grep/find/ls, and deliver_file rejects symlinks & records side effect on real file
    const wsTools = createWorkspaceTools({
      root: workspace,
      dataDir: home,
      jobId: 'j1',
      mode: 'autonomous',
      orgPolicy: { maxFileBytes: 1024 * 1024, blockedPathPrefixes: ['secret-dir'], denyActionKinds: [], requireWriteApproval: false },
      hooks,
      getSecrets: () => [],
      onSideEffect: () => { sideEffects++ },
    })
    const lsRes = await wsTools.find(t => t.name === 'ls')!.execute('c3', { path: '.' }, undefined, undefined, undefined as never)
    assert.doesNotMatch((lsRes.content[0] as { text: string }).text, /secret-dir/)

    const findRes = await wsTools.find(t => t.name === 'find')!.execute('c4', { pattern: '*.txt' }, undefined, undefined, undefined as never)
    assert.doesNotMatch((findRes.content[0] as { text: string }).text, /leak\.txt/)

    const grepRes = await wsTools.find(t => t.name === 'grep')!.execute('c5', { pattern: 'TOP_SECRET_NEEDLE' }, undefined, undefined, undefined as never)
    assert.doesNotMatch((grepRes.content[0] as { text: string }).text, /TOP_SECRET_NEEDLE/)

    await assert.rejects(
      wsTools.find(t => t.name === 'deliver_file')!.execute('c6', { path: 'link.txt' }, undefined, undefined, undefined as never),
      /禁止链接|符号链接|硬链接/,
    )

    const deliverResOk = await wsTools.find(t => t.name === 'deliver_file')!.execute('c7', { path: 'public.txt', title: 'Public Note' }, undefined, undefined, undefined as never)
    assert.match((deliverResOk.content[0] as { text: string }).text, /正式交付物/)
    assert.equal(sideEffects, 3)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('M10: deviceChannel stale stream close never kills reconnected stream, rejects driverReady=false & revoked session, and Desktop main.cjs processes revoke outside cmdQueue', () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-m10-'))
  const db = openDatabase(home)
  try {
    let sessionAlive = true
    const ch = createDeviceChannel(db, { isSessionActive: () => sessionAlive })
    const makeStream = () => {
      const ee = new EventEmitter() as unknown as ServerResponse & EventEmitter
      ee.write = (() => true) as never
      ee.end = (() => ee) as never
      return ee
    }

    const s1 = makeStream()
    const s2 = makeStream()
    ch.attach({ sessionId: 'sess-1', deviceName: 'Mac', platform: 'darwin', stream: s1 })
    ch.attach({ sessionId: 'sess-1', deviceName: 'Mac', platform: 'darwin', stream: s2 })

    // Delayed close from stale s1 MUST NOT disconnect s2!
    s1.emit('close')
    assert.equal(ch.listDevices().length, 1, 'stale stream close must not kill reconnected stream')

    // driverReady=false blocks hasGrantedDevice even when granted=true
    ch.updateDeviceStatus('sess-1', { granted: true, expiresAt: Date.now() + 60_000, driverReady: false, driverDetail: 'missing' })
    assert.equal(ch.hasGrantedDevice(), false)

    // driverReady=true allows dispatch
    ch.updateDeviceStatus('sess-1', { granted: true, expiresAt: Date.now() + 60_000, driverReady: true, driverDetail: 'ok' })
    assert.equal(ch.hasGrantedDevice(), true)

    // Out-of-process CLI revocation immediately fails hasGrantedDevice() and terminates stream
    sessionAlive = false
    assert.equal(ch.hasGrantedDevice(), false)
    assert.equal(ch.listDevices().length, 0)

    // Desktop main.cjs static guard: revoke runs outside cmdQueue & syncGuardStatus pins targetOrigin
    const mainJs = readFileSync(resolve(ROOT, 'packages/desktop/main.cjs'), 'utf8')
    assert.match(mainJs, /cmdQueue = cmdQueue\.then/)
    assert.match(mainJs, /syncGuardStatus\(st, targetOrigin = activeOrigin\)/)
    assert.match(mainJs, /if \(!cookie \|\| activeOrigin !== targetOrigin\) return/)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('M11 & M12: Compose bind mounts resolve on disk, custom DAO_PORT propagates DAO_ORIGIN, backup stages in tmpdir & detects tampering, restore revokes old sessions', () => {
  // M11: Validate expanded docker compose configs (base with custom DAO_PORT, mesh, proxy)
  let hasDocker = false
  try {
    execFileSync('docker', ['compose', 'version'], { stdio: 'pipe' })
    hasDocker = true
  } catch { /* skip live docker compose config if docker CLI unavailable */ }

  if (hasDocker) {
    const checkCompose = (args: string[], envExtra: Record<string, string>) => {
      const raw = execFileSync('docker', ['compose', '--project-directory', ROOT, ...args, 'config', '--format', 'json'], {
        cwd: ROOT,
        env: { ...process.env, ...envExtra },
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const cfg = JSON.parse(raw) as { name: string; services: Record<string, { environment?: Record<string, string>; volumes?: Array<{ type: string; source: string }> }> }
      assert.equal(cfg.name, 'dao')
      for (const [svcName, svc] of Object.entries(cfg.services)) {
        for (const v of svc.volumes ?? []) {
          if (v.type === 'bind') {
            assert.equal(existsSync(v.source), true, `${svcName} bind mount source must exist: ${v.source}`)
          }
        }
      }
      return cfg
    }

    const baseCfg = checkCompose(['-f', 'compose.yaml'], { DAO_PORT: '5371' })
    assert.equal(baseCfg.services.dao?.environment?.DAO_ORIGIN, 'http://127.0.0.1:5371')
    checkCompose(['-f', 'compose.yaml', '-f', 'deploy/mesh/compose.yaml'], { DAO_MESH_HOST: 'mesh.example.com' })
    checkCompose(['-f', 'compose.yaml', '-f', 'deploy/mesh/compose.yaml', '-f', 'deploy/mesh/compose.proxy.yaml'], { DAO_MESH_HOST: 'mesh.example.com' })
  }

  // M12: Backup SHA-256 tamper rejection + session revocation on restore + .gitignore
  const home = mkdtempSync(join(tmpdir(), 'dao-m12-src-'))
  const dst = mkdtempSync(join(tmpdir(), 'dao-m12-dst-'))
  const archive = join(tmpdir(), `dao-m12-${randomUUID()}.tar.gz`)
  const tamperedArchive = join(tmpdir(), `dao-m12-bad-${randomUUID()}.tar.gz`)
  try {
    const db = openDatabase(home)
    db.prepare(`INSERT INTO sessions (id, auth_type, device_name, created_at, last_seen_at, expires_at) VALUES (?, 'cookie', 'OldLaptop', ?, ?, ?)`).run(
      'old-sess-1', Date.now(), Date.now(), Date.now() + 86_400_000,
    )
    db.close()

    const b = backupDataDir(home, archive)
    assert.ok(b.bytes > 0)
    assert.ok(b.manifest.checksums && typeof b.manifest.checksums === 'object')

    // Restore revokes old sessions by default so snapshot cannot resurrect revoked devices
    const restored = restoreDataDir(archive, dst)
    assert.equal(restored.revokedSessions, 1)
    const dstDb = openDatabase(dst)
    const row = dstDb.prepare("SELECT revoked_at FROM sessions WHERE id = 'old-sess-1'").get() as { revoked_at: number | null }
    assert.ok(row.revoked_at !== null, 'restore must revoke active sessions from backup by default')
    dstDb.close()

    // Tamper archive (corrupt dao.db bytes without updating manifest checksum) -> restoreDataDir MUST reject!
    const unpackDir = mkdtempSync(join(tmpdir(), 'dao-m12-tamper-'))
    try {
      execFileSync('tar', ['-xzf', archive, '-C', unpackDir])
      const dbBytes = readFileSync(join(unpackDir, 'dao-backup', 'dao.db'))
      dbBytes[dbBytes.length - 1] = dbBytes[dbBytes.length - 1]! ^ 0xff
      writeFileSync(join(unpackDir, 'dao-backup', 'dao.db'), dbBytes)
      execFileSync('tar', ['-czf', tamperedArchive, '-C', unpackDir, 'dao-backup'])
      assert.throws(() => restoreDataDir(tamperedArchive, join(dst, 'sub')), /校验和不一致|校验失败|完整性|损坏/)
    } finally {
      rmSync(unpackDir, { recursive: true, force: true })
    }

    // .gitignore ignores backups/ and *.tar.gz
    execFileSync('git', ['check-ignore', '-q', 'backups/test.tar.gz'], { cwd: ROOT })
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dst, { recursive: true, force: true })
    rmSync(archive, { force: true })
    rmSync(tamperedArchive, { force: true })
  }
})

test('C01-C06 (Codex session probes): atomic provider 403, push_token purge on logout, redacted approval notice, API 404 code, honest ws:// probe, unknown driver perms', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-c01-06-'))
  const polPath = join(home, 'policy.json')
  writeFileSync(polPath, JSON.stringify({ requireWriteApproval: true }))
  const cfg = configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0', DAO_ORG_POLICY_PATH: polPath, DAO_EXECUTION_MODE: 'autonomous' })
  const app = createApp(cfg)
  try {
    const host = '127.0.0.1:5370'
    const post = (url: string, payload: Record<string, unknown>, extra: Record<string, string> = {}) => app.inject({
      method: 'POST',
      url,
      headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID(), ...extra },
      payload,
    })
    const pair = await post('/api/pair', { token: app.dao.auth.bootstrapCode!, mode: 'bearer' })
    const authHdr = { authorization: `Bearer ${pair.json().accessToken}` }

    // C01: POST /api/provider with forbidden executionMode returns 403 AND does NOT partially persist model!
    const badUpdate = await post('/api/provider', {
      baseUrl: 'https://inert.example.org/v1',
      model: 'should-not-persist',
      apiKey: 'sk-dummy-123456',
      executionMode: 'autonomous',
    }, authHdr)
    assert.equal(badUpdate.statusCode, 403)
    assert.notEqual(app.dao.provider.get().model, 'should-not-persist', 'rejected 403 must not partially persist provider config')

    // C04: Unknown /api/* route returns unified machine-readable code: NOT_FOUND
    const notFound = await app.inject({ method: 'GET', url: '/api/not-registered', headers: { host, ...authHdr } })
    assert.equal(notFound.statusCode, 404)
    assert.equal(notFound.json().code, 'NOT_FOUND')

    // C02: Register push token, then logout -> push_tokens row MUST be purged!
    const regPush = await post('/api/devices/push-token', { platform: 'ios', token: 'mock-token-1234567890' }, authHdr)
    assert.equal(regPush.statusCode, 200)
    assert.equal(Number((app.dao.db.prepare('SELECT COUNT(*) AS n FROM push_tokens').get() as { n: number }).n), 1)
    const logoutRes = await post('/api/logout', {}, authHdr)
    assert.equal(logoutRes.statusCode, 200)
    assert.equal(Number((app.dao.db.prepare('SELECT COUNT(*) AS n FROM push_tokens').get() as { n: number }).n), 0)

    // C03: Approval notification hides raw file path/title markers from OS/Web notification body!
    const notices: Array<{ body: string }> = []
    createAuditNotificationSink(app.dao.db, { pushToDesktop: n => notices.push(n) }).onApprovalCreated({
      id: 'ap-1',
      jobId: 'j-1',
      kind: 'file.write',
      title: '写入文件 private-title-marker.txt',
      target: 'private-title-marker.txt',
      summary: 'secret',
      actionHash: 'a'.repeat(64),
      artifactId: null,
      decision: null,
      createdAt: Date.now(),
      decidedAt: null,
      expiresAt: Date.now() + 60_000,
    })
    assert.equal(notices.length, 1)
    assert.equal(notices[0]!.body.includes('private-title-marker'), false, 'notification body must not leak raw file title')

    // C05: runDiagnostics probes ws:// endpoint instead of blindly reporting browserReachable=true
    const diag = await runDiagnostics({ ...cfg, browserWsEndpoint: 'ws://127.0.0.1:1/dead' }, app.dao.db)
    assert.equal(diag.runtime.browserReachable, false)

    // C06: probeDriver does not report "权限已就绪" when permissions status is unknown
    const require = createRequire(import.meta.url)
    const { probeDriver } = require('../packages/desktop/computer-guard.cjs') as {
      probeDriver: (bin: string, execFn: (b: string, a: string[]) => Promise<{ ok: boolean; stdout: string }>) => Promise<{ ready: boolean; detail: string }>
    }
    const drv = await probeDriver('fake', async (_b, a) => ({
      ok: true,
      stdout: a[0] === '--version' ? 'mock 0.77.0' : JSON.stringify({ status: 'unknown', daemon_running: false }),
    }))
    assert.equal(drv.ready, false)
    assert.equal(drv.detail.includes('权限已就绪'), false, 'unknown permissions status must not claim 权限已就绪')
  } finally {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})
