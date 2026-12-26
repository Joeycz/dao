import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'

function encodeWsText(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  if (payload.length < 126) return Buffer.concat([Buffer.from([0x81, payload.length]), payload])
  const header = Buffer.alloc(4)
  header[0] = 0x81
  header[1] = 126
  header.writeUInt16BE(payload.length, 2)
  return Buffer.concat([header, payload])
}

async function startSimpleMockCdp() {
  const sockets = new Set<import('node:stream').Duplex>()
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
        const msg = JSON.parse(payload.toString('utf8')) as { id: number; method: string }
        let result: Record<string, unknown> = {}
        if (msg.method === 'Page.captureScreenshot') result = { data: Buffer.from('png').toString('base64') }
        socket.write(encodeWsText(JSON.stringify({ id: msg.id, result })))
      }
    })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  const addr = server.address()
  const port = addr && typeof addr !== 'string' ? addr.port : 0
  return {
    endpoint: `http://127.0.0.1:${port}`,
    async close() {
      for (const s of sockets) s.destroy()
      await new Promise<void>(r => server.close(() => r()))
    },
  }
}

function openSse(url: string, headers: Record<string, string>) {
  const controller = new AbortController()
  let ended = false
  let buffer = ''
  let resolveReady: () => void = () => {}
  const ready = new Promise<void>(r => { resolveReady = r })
  let resolveEnd: () => void = () => {}
  const done = new Promise<void>(r => { resolveEnd = r })

  void (async () => {
    try {
      const res = await fetch(url, { headers, signal: controller.signal })
      assert.equal(res.status, 200, `SSE ${url} expected 200, got ${res.status}`)
      const reader = res.body!.getReader()
      const dec = new TextDecoder()
      while (true) {
        const { done: streamDone, value } = await reader.read()
        if (streamDone) break
        buffer += dec.decode(value, { stream: true })
        if (buffer.includes('event: ready')) resolveReady?.()
      }
    } catch {
      // Closed or aborted.
    } finally {
      ended = true
      resolveReady?.()
      resolveEnd?.()
    }
  })()

  return {
    ready,
    done,
    isEnded: () => ended,
    text: () => buffer,
    abort: () => controller.abort(),
  }
}

async function reservePort(): Promise<number> {
  const srv = createServer()
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const addr = srv.address()
  const port = addr && typeof addr !== 'string' ? addr.port : 0
  await new Promise<void>(r => srv.close(() => r()))
  return port
}

test('P0-04: revoking, CLI-revoking, or expiring a session closes main SSE, browser stream, and device channel without affecting peers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-p0-04-'))
  const cdp = await startSimpleMockCdp()
  let app: ReturnType<typeof createApp> | null = null

  try {
    const port = await reservePort()
    app = createApp(configuration({
      DAO_HOME: home,
      DAO_PORT: String(port),
      DAO_LOCAL_CALLERS: '0',
      DAO_BROWSER_WS_ENDPOINT: cdp.endpoint,
    }), { sessionCheckIntervalMs: 40 })
    await app.listen({ host: '127.0.0.1', port })
    const base = `http://127.0.0.1:${port}`
    const originHeader = { Host: `127.0.0.1:${port}`, Origin: base }

    async function pairDevice(name: string) {
      const code = app!.dao.auth.issuePairingCode(name).code
      const res = await fetch(`${base}/api/pair`, {
        method: 'POST',
        headers: {
          ...originHeader,
          'Content-Type': 'application/json',
          'X-Dao-Client': 'test',
          'Idempotency-Key': randomUUID(),
        },
        body: JSON.stringify({ token: code, deviceName: name, mode: 'bearer' }),
      })
      assert.equal(res.status, 200)
      return await res.json() as { sessionId: string; accessToken: string }
    }

    const devA = await pairDevice('Desktop-A')
    const devB = await pairDevice('Web-B')

    const authA = { ...originHeader, Authorization: `Bearer ${devA.accessToken}` }
    const authB = { ...originHeader, Authorization: `Bearer ${devB.accessToken}` }

    // Open all 3 stream types for Device A + main SSE for Device B
    const mainA = openSse(`${base}/api/events`, authA)
    const browserA = openSse(`${base}/api/browser/stream`, authA)
    const deviceA = openSse(`${base}/api/device/channel?platform=darwin`, authA)
    const mainB = openSse(`${base}/api/events`, authB)
    await Promise.all([mainA.ready, browserA.ready, deviceA.ready, mainB.ready])

    // Enable Desktop local grant on Device A & start an in-flight command
    const grantRes = await fetch(`${base}/api/device/status`, {
      method: 'POST',
      headers: { ...authA, 'Content-Type': 'application/json', 'X-Dao-Client': 'desktop', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ granted: true, expiresAt: Date.now() + 60_000, platform: 'darwin' }),
    })
    assert.equal(grantRes.status, 200)
    assert.equal(app.dao.deviceChannel.hasGrantedDevice(), true)

    const inflightResult = app.dao.deviceChannel.dispatch('list_windows', {}).then(
      () => null,
      err => err as Error,
    )

    // 1. Device B revokes Device A via API -> ALL 3 streams of A close, inflight command rejects, B stays alive!
    const revokeRes = await fetch(`${base}/api/sessions/${devA.sessionId}/revoke`, {
      method: 'POST',
      headers: { ...authB, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
      body: '{}',
    })
    assert.equal(revokeRes.status, 200)

    await Promise.all([mainA.done, browserA.done, deviceA.done])
    assert.match(deviceA.text(), /event: computer\.revoke/)
    const inflightErr = await inflightResult
    assert.ok(inflightErr instanceof Error)
    assert.match(inflightErr.message, /会话已失效|已断开/)
    assert.equal(app.dao.deviceChannel.hasGrantedDevice(), false)
    assert.equal(mainB.isEnded(), false, 'revoking Device A must NOT disconnect Device B')

    // 2. Out-of-process CLI revocation (DB update only) -> sweep timer terminates all 3 streams of Device C
    const devC = await pairDevice('Desktop-C')
    const authC = { ...originHeader, Authorization: `Bearer ${devC.accessToken}` }
    const mainC = openSse(`${base}/api/events`, authC)
    const browserC = openSse(`${base}/api/browser/stream`, authC)
    const deviceC = openSse(`${base}/api/device/channel?platform=darwin`, authC)
    await Promise.all([mainC.ready, browserC.ready, deviceC.ready])

    // Simulate CLI `revoke-session` directly modifying SQLite
    app.dao.auth.revokeSession(devC.sessionId, 'cli')
    await Promise.all([mainC.done, browserC.done, deviceC.done])
    assert.match(deviceC.text(), /event: computer\.revoke/)

    // 3. Natural session expiration -> sweep timer terminates all 3 streams of Device D
    const devD = await pairDevice('Desktop-D')
    const authD = { ...originHeader, Authorization: `Bearer ${devD.accessToken}` }
    const mainD = openSse(`${base}/api/events`, authD)
    const browserD = openSse(`${base}/api/browser/stream`, authD)
    const deviceD = openSse(`${base}/api/device/channel?platform=darwin`, authD)
    await Promise.all([mainD.ready, browserD.ready, deviceD.ready])

    app.dao.db.prepare('UPDATE sessions SET expires_at = ? WHERE id LIKE ?').run(Date.now() - 1000, `${devD.sessionId}%`)
    await Promise.all([mainD.done, browserD.done, deviceD.done])
    assert.equal(mainB.isEnded(), false, 'Device B must still stay connected')

    mainB.abort()
  } finally {
    if (app) await app.close()
    await cdp.close()
    rmSync(home, { recursive: true, force: true })
  }
})
