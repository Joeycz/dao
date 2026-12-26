import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase } from '../packages/server/db.ts'
import { createAuditNotificationSink } from '../packages/server/notify.ts'

const require = createRequire(import.meta.url)
const { probeDriver, createComputerGuard } = require('../packages/desktop/computer-guard.cjs') as {
  probeDriver: (bin?: string, execFn?: (bin: string, argv: string[]) => Promise<{ ok: boolean; stdout: string; stderr: string }>) => Promise<{
    installed: boolean
    version: string | null
    daemonRunning: boolean
    accessibility: boolean | null
    screenRecording: boolean | null
    platform: string
    platformVerified: boolean
    ready: boolean
    detail: string
  }>
  createComputerGuard: (opts?: Record<string, unknown>) => {
    grant: (ms?: number) => { granted: boolean; expiresAt: number | null }
    revoke: (reason?: string) => void
    execute: (tool: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; output: string }>
    probeDriver: () => Promise<{ installed: boolean; ready: boolean; detail: string }>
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

test('P1-02: NotificationSink deduplicates events, hides secrets/prompts, and pushes to both main SSE and Desktop reverse channel', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-p1-02-'))
  const db = openDatabase(home)
  const sseEvents: Array<{ type: string; data: unknown }> = []
  const desktopNotices: Array<{ title: string; body: string; dedupeKey: string; jobId?: string | null }> = []

  try {
    const sink = createAuditNotificationSink(db, {
      emit: ev => sseEvents.push(ev),
      pushToDesktop: n => desktopNotices.push(n),
      dedupeWindowMs: 5_000,
    })

    const job = {
      seq: 1,
      id: 'job-secret-1',
      prompt: '请用密钥 sk-super-secret-value-123456 登录我的账户',
      status: 'completed' as const,
      output: '内部敏感结果 sk-super-secret-value-123456',
      error: null,
      executor: 'pi',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      approvals: [],
    }
    sink.onJobFinished(job)
    sink.onJobFinished(job) // Duplicate within dedupe window must be dropped!

    assert.equal(sseEvents.length, 1)
    assert.equal(desktopNotices.length, 1)
    assert.equal(sseEvents[0]!.type, 'notification')
    assert.equal(desktopNotices[0]!.jobId, 'job-secret-1')
    // Must NEVER leak raw prompt or secret into OS notification text!
    assert.doesNotMatch(JSON.stringify(desktopNotices[0]), /sk-super-secret-value-123456/)

    sink.onTakeoverRequested?.({
      id: 'tk-1',
      jobId: 'job-secret-1',
      reason: '需要扫码',
      url: 'https://console.aliyun.com/login',
      origin: 'https://console.aliyun.com',
      title: '登录',
      sensitive: true,
      createdAt: Date.now(),
    })
    assert.equal(desktopNotices.length, 2)
    assert.match(desktopNotices[1]!.title, /浏览器|接管/)
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('P1-02 & P1-03: Desktop reverse channel receives live notifications & reports driverReady, and main.cjs queries /api Cookie path', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-p1-03-'))
  const port = await reservePort()
  const app = createApp(configuration({
    DAO_HOME: home,
    DAO_PORT: String(port),
    DAO_LOCAL_CALLERS: '0',
    DEEPSEEK_API_KEY: 'test-key',
  }), {
    executor: {
      id: 'mock',
      displayName: 'Mock',
      async run(_input, hooks) {
        hooks.onText('任务执行完毕')
      },
    },
  })

  try {
    // Static verification that Desktop main.cjs fixes the Cookie Path=/api lookup & global kill-switch hotkey.
    const mainCjs = readFileSync(resolve(import.meta.dirname, '../packages/desktop/main.cjs'), 'utf8')
    assert.match(mainCjs, /cookies\.get\(\{\s*url:\s*`\$\{origin\}\/api`,\s*name:\s*'dao_session'\s*\}\)/)
    assert.match(mainCjs, /globalShortcut\.register\('CommandOrControl\+Shift\+K'/)
    assert.match(mainCjs, /if \(evType === 'notification'/)

    await app.listen({ host: '127.0.0.1', port })
    const base = `http://127.0.0.1:${port}`
    const hostHeader = { Host: `127.0.0.1:${port}`, Origin: base }
    const code = app.dao.auth.issuePairingCode('mac-desktop').code
    const pairRes = await fetch(`${base}/api/pair`, {
      method: 'POST',
      headers: { ...hostHeader, 'Content-Type': 'application/json', 'X-Dao-Client': 'desktop', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ token: code, deviceName: 'mac-desktop', mode: 'bearer' }),
    })
    const { accessToken } = await pairRes.json() as { accessToken: string }
    const auth = { ...hostHeader, Authorization: `Bearer ${accessToken}` }

    // Connect reverse device channel (even with localGranted=false, Desktop receives notifications!)
    const ac = new AbortController()
    const chRes = await fetch(`${base}/api/device/channel?platform=darwin`, { headers: auth, signal: ac.signal })
    assert.equal(chRes.status, 200)
    const reader = chRes.body!.getReader()
    const dec = new TextDecoder()
    let chBuf = ''
    const firstChunk = await reader.read()
    chBuf += dec.decode(firstChunk.value, { stream: true })
    assert.match(chBuf, /event: ready/)

    // Report driverReady=false clearly without faking capability
    const statusRes = await fetch(`${base}/api/device/status`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'X-Dao-Client': 'desktop', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ granted: false, expiresAt: null, platform: 'darwin', driverReady: false, driverDetail: 'cua-driver daemon 未启动' }),
    })
    assert.equal(statusRes.status, 200)
    const devList = await (await fetch(`${base}/api/devices/computer`, { headers: auth })).json() as {
      devices: Array<{ driverReady: boolean; driverDetail: string; granted: boolean }>
    }
    assert.equal(devList.devices[0]?.granted, false)
    assert.equal(devList.devices[0]?.driverReady, false)
    assert.match(devList.devices[0]?.driverDetail || '', /未启动/)

    // Enqueue a job and verify Desktop reverse channel receives `event: notification` when job completes!
    await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { ...auth, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
      body: JSON.stringify({ prompt: 'hello notify' }),
    })

    const deadline = Date.now() + 4000
    while (Date.now() < deadline && !chBuf.includes('event: notification')) {
      const next = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>(r => setTimeout(() => r({ done: true, value: undefined }), 500)),
      ])
      if (next.value) chBuf += dec.decode(next.value, { stream: true })
    }
    assert.match(chBuf, /event: notification/)
    assert.match(chBuf, /job\.completed/)
    ac.abort()
  } finally {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('P1-03: computer-guard invokes real cua-driver `call <tool> <json>` syntax and probes driver permissions honestly', async () => {
  // 1. Verify probeDriver handles missing binary vs installed-without-daemon vs fully ready
  const missing = await probeDriver('nonexistent-cua-bin', async () => ({ ok: false, stdout: '', stderr: 'ENOENT' }))
  assert.equal(missing.installed, false)
  assert.equal(missing.ready, false)

  const readyProbe = await probeDriver('cua-driver', async (_bin, argv) => {
    if (argv[0] === '--version') return { ok: true, stdout: 'cua-driver 0.77.0', stderr: '' }
    return {
      ok: true,
      stdout: JSON.stringify({ accessibility: true, screen_recording: true, daemon_running: true }),
      stderr: '',
    }
  })
  assert.equal(readyProbe.installed, true)
  assert.equal(readyProbe.version, 'cua-driver 0.77.0')
  assert.equal(readyProbe.ready, true)

  // 2. Verify real computer-guard.cjs uses `['call', tool, JSON.stringify(args)]`
  const guardSrc = readFileSync(resolve(import.meta.dirname, '../packages/desktop/computer-guard.cjs'), 'utf8')
  assert.match(guardSrc, /const argv = \['call', tool, JSON\.stringify\(args \|\| \{\}\)\]/)

  // 3. Real host read-only probe if cua-driver exists locally (never fails on CI without cua-driver)
  const localProbe = await probeDriver()
  if (localProbe.installed) {
    assert.match(localProbe.version || '', /cua-driver/)
    assert.equal(typeof localProbe.daemonRunning, 'boolean')
  }
})
