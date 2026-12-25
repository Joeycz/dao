import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'

const require = createRequire(import.meta.url)
const { createComputerGuard } = require('../packages/desktop/computer-guard.cjs') as {
  createComputerGuard: (opts?: {
    cuaBin?: string
    runner?: (bin: string, tool: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<string>
    now?: () => number
    onChange?: (st: { granted: boolean; expiresAt: number | null }) => void
  }) => {
    isGranted: () => boolean
    status: () => { granted: boolean; grantedAt: number | null; expiresAt: number | null; allowedTools: string[] }
    grant: (durationMs?: number) => { granted: boolean; expiresAt: number | null }
    revoke: (reason?: string) => { granted: boolean; expiresAt: number | null }
    execute: (tool: string, args?: Record<string, unknown>) => Promise<{ ok: true; output: string }>
  }
}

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

test('v0.6 Desktop computer-guard enforces fail-closed default, allowlist, time-limited expiry, and instant kill switch', async () => {
  let fakeNow = 1_700_000_000_000
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = []
  const guard = createComputerGuard({
    now: () => fakeNow,
    async runner(_bin, tool, args) {
      calls.push({ tool, args })
      return JSON.stringify({ ok: true, tool })
    },
  })

  // 1. Default disabled (fail-closed)
  assert.equal(guard.isGranted(), false)
  await assert.rejects(() => guard.execute('list_apps', {}), /Local Guard Fail-Closed/)

  // 2. Grant 5-second local lease
  guard.grant(5_000)
  assert.equal(guard.isGranted(), true)

  // 3. Non-allowlisted tool is rejected even while granted
  await assert.rejects(() => guard.execute('clipboard_read', {}), /白名单/)

  // 4. Allowlisted tool succeeds
  const res = await guard.execute('list_apps', {})
  assert.equal(res.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.tool, 'list_apps')

  // 5. Instant Kill Switch revokes immediately
  guard.revoke('kill')
  assert.equal(guard.isGranted(), false)
  await assert.rejects(() => guard.execute('list_apps', {}), /Fail-Closed/)

  // 6. Auto-expires when clock advances past lease TTL
  guard.grant(2_000)
  assert.equal(guard.isGranted(), true)
  fakeNow += 2_001
  assert.equal(guard.isGranted(), false)
  await assert.rejects(() => guard.execute('list_apps', {}), /Fail-Closed/)
})

test('v0.6 Reverse DeviceChannel dispatches cua-driver tools to granted Desktop, gates sensitive apps, and supports remote kill switch', async t => {
  const llmRequests: string[] = []
  let turn = 0
  const llm = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    llmRequests.push(raw)
    const parsed = JSON.parse(raw || '{}') as { messages?: Array<{ role: string }> }
    const toolReplies = (parsed.messages ?? []).filter(m => m.role === 'tool').length

    if (turn === 0) {
      if (toolReplies === 0) {
        sendSseReply(res, { toolCalls: [['computer_list_apps', {}]] })
      } else {
        turn++
        sendSseReply(res, { text: '未开启本机授权，已提示用户。' })
      }
      return
    }

    if (toolReplies <= 1) {
      sendSseReply(res, {
        toolCalls: [
          ['computer_list_apps', {}],
          ['computer_window_state', { pid: 4200, query: 'Save' }],
          ['computer_click', { pid: 4200, element_token: 's01:5', app_name: 'Notes' }],
          ['computer_click', { pid: 9999, element_token: 's02:9', app_name: 'System Settings' }],
        ],
      })
    } else {
      sendSseReply(res, { text: '已完成桌面检查与 Notes 点击，System Settings 已按用户拒绝取消。' })
    }
  })
  await new Promise<void>(r => llm.listen(0, '127.0.0.1', r))
  const llmAddr = llm.address()
  assert(llmAddr && typeof llmAddr !== 'string')

  const home = mkdtempSync(join(tmpdir(), 'dao-v06-computer-'))
  const config = configuration({
    DAO_HOME: home,
    DEEPSEEK_API_KEY: 'llm-key',
    DAO_BASE_URL: `http://127.0.0.1:${llmAddr.port}/v1`,
    DAO_MODEL: 'mock-computer',
    DAO_LOCAL_CALLERS: 'off',
  })
  const app = createApp(config)
  const bridgeAbort = new AbortController()
  t.after(async () => {
    bridgeAbort.abort()
    await app.close()
    llm.close()
    llm.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })
  await app.listen({ host: '127.0.0.1', port: 0 })
  const serverAddr = app.server.address()
  assert(serverAddr && typeof serverAddr !== 'string')
  config.origin.port = String(serverAddr.port)
  const serverOrigin = config.origin.origin

  // Pair a Desktop session
  const pairRes = await fetch(`${serverOrigin}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Dao-Client': 'desktop', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ token: app.dao.auth.bootstrapCode!, deviceName: 'MacBook Pro', mode: 'bearer' }),
  })
  assert.equal(pairRes.status, 200)
  const pairJson = await pairRes.json() as { sessionId: string; accessToken: string }
  const authHeaders = { Authorization: `Bearer ${pairJson.accessToken}` }

  // Job 1 BEFORE Desktop local grant -> MUST fail closed!
  const j1 = await fetch(`${serverOrigin}/api/jobs`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ prompt: '列出我电脑上的应用' }),
  })
  assert.equal(j1.status, 200)
  await t.waitFor(async () => {
    const page = await (await fetch(`${serverOrigin}/api/jobs`, { headers: authHeaders })).json() as { jobs: Array<{ status: string }> }
    assert.equal(page.jobs[0]?.status, 'completed')
  })
  assert.match(llmRequests.at(-1)!, /请先在桌面端菜单手动开启限时授权/)

  // Now simulate real Desktop connecting reverse channel + human enabling Local Guard!
  const desktopGuard = createComputerGuard({
    async runner(_bin, tool, args) {
      if (tool === 'list_apps') return JSON.stringify([{ name: 'Notes', pid: 4200 }])
      if (tool === 'get_window_state') return 'snapshot=s01 [5] button "Save" (s01:5)'
      if (tool === 'click') return `clicked ${args.element_token}`
      return 'ok'
    },
  })
  desktopGuard.grant(10 * 60 * 1000)

  let receivedRemoteRevoke = false
  const channelRes = await fetch(`${serverOrigin}/api/device/channel?platform=darwin`, {
    headers: { ...authHeaders, Accept: 'text/event-stream' },
    signal: bridgeAbort.signal,
  })
  assert.equal(channelRes.status, 200)

  // Consume SSE reverse channel in background
  void (async () => {
    const reader = channelRes.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    try {
      while (!bridgeAbort.signal.aborted) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const frames = buf.split('\n\n')
        buf = frames.pop() || ''
        for (const frame of frames) {
          let ev = 'message'
          let data = ''
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) ev = line.slice(6).trim()
            else if (line.startsWith('data:')) data += line.slice(5).trim()
          }
          if (ev === 'computer.revoke') {
            receivedRemoteRevoke = true
            desktopGuard.revoke('remote-kill')
          } else if (ev === 'computer.command' && data) {
            const cmd = JSON.parse(data) as { commandId: string; tool: string; args: Record<string, unknown> }
            let result: { ok: boolean; output?: string; error?: string }
            try {
              result = await desktopGuard.execute(cmd.tool, cmd.args)
            } catch (err) {
              result = { ok: false, error: err instanceof Error ? err.message : String(err) }
            }
            await fetch(`${serverOrigin}/api/device/results/${cmd.commandId}`, {
              method: 'POST',
              headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Dao-Client': 'desktop', 'Idempotency-Key': randomUUID() },
              body: JSON.stringify(result),
            })
          }
        }
      }
    } catch { /* aborted */ }
  })()

  // Wait for device to register, then report human local grant status
  await t.waitFor(async () => {
    const devRes = await (await fetch(`${serverOrigin}/api/devices/computer`, { headers: authHeaders })).json() as { devices: Array<{ id: string; granted: boolean }> }
    assert.equal(devRes.devices.length, 1)
    assert.equal(devRes.devices[0]!.granted, false) // ALWAYS starts false!
  })

  const statusRes = await fetch(`${serverOrigin}/api/device/status`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Dao-Client': 'desktop', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ granted: true, expiresAt: desktopGuard.status().expiresAt, platform: 'darwin' }),
  })
  assert.equal(statusRes.status, 200)

  // Job 2 WITH Desktop local grant: list_apps, window_state, Notes click run cleanly; System Settings click triggers approval card!
  await fetch(`${serverOrigin}/api/jobs`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ prompt: '帮我操作 Notes 并顺便点一下系统设置' }),
  })

  let approvalId = ''
  let actionHash = ''
  await t.waitFor(async () => {
    const page = await (await fetch(`${serverOrigin}/api/jobs`, { headers: authHeaders })).json() as {
      jobs: Array<{ status: string; approvals: Array<{ id: string; kind: string; actionHash: string }> }>
    }
    assert.equal(page.jobs[1]?.status, 'waiting')
    assert.equal(page.jobs[1]!.approvals[0]!.kind, 'computer.action')
    approvalId = page.jobs[1]!.approvals[0]!.id
    actionHash = page.jobs[1]!.approvals[0]!.actionHash
  })

  // Deny System Settings click
  const denyRes = await fetch(`${serverOrigin}/api/approvals/${approvalId}`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ decision: 'deny', actionHash }),
  })
  assert.equal(denyRes.status, 200)

  await t.waitFor(async () => {
    const page = await (await fetch(`${serverOrigin}/api/jobs`, { headers: authHeaders })).json() as { jobs: Array<{ status: string }> }
    assert.equal(page.jobs[1]?.status, 'completed')
  })

  const followup = llmRequests.at(-1)!
  assert.match(followup, /Notes/)
  assert.match(followup, /s01:5/)
  assert.match(followup, /clicked s01:5/)
  assert.match(followup, /用户拒绝执行该高敏桌面操作/)

  // Remote Kill Switch revokes Desktop lease immediately and pushes computer.revoke down channel!
  const revokeRes = await fetch(`${serverOrigin}/api/devices/computer/${pairJson.sessionId}/revoke`, {
    method: 'POST',
    headers: { ...authHeaders, 'Content-Type': 'application/json', 'X-Dao-Client': 'web', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({}),
  })
  assert.equal(revokeRes.status, 200)

  await t.waitFor(() => {
    assert.equal(receivedRemoteRevoke, true)
    assert.equal(desktopGuard.isGranted(), false)
  })
})
