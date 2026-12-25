import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'

function postHeaders(host: string, extra: Record<string, string> = {}) {
  return {
    host,
    'x-dao-client': 'test',
    'idempotency-key': randomUUID(),
    ...extra,
  }
}

function sendSseReply(res: ServerResponse, options: {
  text?: string
  toolCalls?: [string, object][]
  usage?: { prompt_tokens: number; completion_tokens: number }
}) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  const chunk = (delta: object, finish_reason: string | null = null, usage?: object) => {
    res.write(`data: ${JSON.stringify({
      id: 'msg-' + randomUUID().slice(0, 6),
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta, finish_reason }],
      ...(usage ? { usage } : {}),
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
    chunk({}, 'stop', options.usage ?? { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 })
  }
  res.end('data: [DONE]\n\n')
}

test('v0.3 Multi-Provider priority failover, token usage tracking, and fast LLM Pre-Compaction Flush', async t => {
  const seenModels: string[] = []
  const seenAuths: string[] = []
  let compactionCalls = 0

  const upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const body = JSON.parse(raw || '{}') as { model?: string; stream?: boolean }
    seenModels.push(body.model || '')
    seenAuths.push(String(req.headers.authorization || ''))

    // Non-streaming compaction call to fast model
    if (!body.stream && body.model === 'fast-summarizer') {
      compactionCalls++
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        choices: [{ message: { content: '- [项目] 核心代号：玄武；已完成首轮方案。' } }],
      }))
      return
    }

    if (body.model === 'broken-primary') {
      res.writeHead(503).end('upstream overloaded')
      return
    }

    sendSseReply(res, {
      text: `由备用模型 ${body.model} 成功接管响应`,
      usage: { prompt_tokens: 42, completion_tokens: 18 },
    })
  })
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r))
  const addr = upstream.address()
  assert(addr && typeof addr !== 'string')
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`

  const home = mkdtempSync(join(tmpdir(), 'dao-v03-providers-'))
  const config = configuration({
    DAO_HOME: home,
    DAO_COMPACT_THRESHOLD_BYTES: '120',
  })
  config.retryDelaysMs = [5]

  const app = createApp(config)
  t.after(async () => {
    await app.close()
    upstream.close()
    upstream.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })

  // Pair device
  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: postHeaders(config.origin.host),
    payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
  })
  assert.equal(pairRes.statusCode, 200)
  const authHeader = { authorization: `Bearer ${pairRes.json().accessToken}` }

  // Register 3 providers: broken primary (priority 0), backup primary (priority 10), fast summarizer (priority 5)
  const brokenKey = ['sk', 'brokenprimarykey999'].join('-')
  const backupKey = ['sk', 'backupprimarykey888'].join('-')
  const fastKey = ['sk', 'fastmodelsecret777'].join('-')

  for (const entry of [
    { id: 'p-broken', name: '主模型', baseUrl, model: 'broken-primary', apiKey: brokenKey, roles: ['primary'], priority: 0 },
    { id: 'p-backup', name: '备援模型', baseUrl, model: 'backup-primary', apiKey: backupKey, roles: ['primary'], priority: 10 },
    { id: 'p-fast', name: '压缩模型', baseUrl, model: 'fast-summarizer', apiKey: fastKey, roles: ['fast'], priority: 5 },
  ]) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/providers',
      headers: postHeaders(config.origin.host, authHeader),
      payload: entry,
    })
    assert.equal(res.statusCode, 200)
  }

  // Verify GET /api/providers never exposes raw keys.
  const listRes = await app.inject({ method: 'GET', url: '/api/providers', headers: { host: config.origin.host, ...authHeader } })
  assert.equal(listRes.statusCode, 200)
  assert.equal(listRes.json().providers.length, 3)
  assert.doesNotMatch(listRes.body, new RegExp(`${brokenKey}|${backupKey}|${fastKey}`))

  // Turn 1: primary fails (503) -> automatically fails over to backup-primary via LLM proxy!
  const j1 = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { prompt: '请汇报项目代号玄武的进展' },
  })
  assert.equal(j1.statusCode, 200)

  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    const job = page.jobs[0]
    assert.equal(job?.status, 'completed')
    assert.match(job.output, /backup-primary/)
    assert.equal(job.usage?.model, 'backup-primary')
    assert.equal(job.usage?.inputTokens, 42)
    assert.equal(job.usage?.outputTokens, 18)
  })
  assert.ok(seenAuths.includes(`Bearer ${brokenKey}`))
  assert.ok(seenAuths.includes(`Bearer ${backupKey}`))

  // Turn 2: triggers LLM Pre-Compaction Flush (> 120 bytes) using fast-summarizer & records CompactionDivider!
  const j2 = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { prompt: '继续下一步工作' },
  })
  assert.equal(j2.statusCode, 200)

  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    assert.equal(page.jobs.length, 2)
    assert.equal(page.jobs[1].status, 'completed')
    assert.ok(page.compactions.length >= 1)
    assert.match(page.compactions[0].summary, /玄武/)
  })
  assert.equal(compactionCalls, 1)
  assert.ok(seenModels.includes('fast-summarizer'))
})

test('v0.3 Memory tools, sub_run isolated context + artifact, and Live Steering API', async t => {
  const upstreamCalls: { model: string; body: string }[] = []
  const upstream = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const parsed = JSON.parse(raw || '{}') as { model?: string; messages?: Array<{ role: string; content: unknown }> }
    const model = parsed.model || ''
    upstreamCalls.push({ model, body: raw })

    // Sub-run uses fast model: first call reads file, second returns concise finding
    if (model === 'fast-researcher') {
      const hasToolResult = parsed.messages?.some(m => m.role === 'tool')
      if (!hasToolResult) {
        sendSseReply(res, { toolCalls: [['read', { path: 'notes/secret-plan.txt' }]] })
      } else {
        sendSseReply(res, { text: '子任务分析结论：目标文件包含核心指标 KPI-99。' })
      }
      return
    }

    // Main turn: first call saves memory + delegates sub_run, second returns final summary
    const hasToolResult = parsed.messages?.some(m => m.role === 'tool')
    if (!hasToolResult) {
      sendSseReply(res, {
        toolCalls: [
          ['memory_save', { slug: 'user-pref', category: 'user', content: `用户偏好简明结论，勿存密钥 ${['sk', 'leakedtoken123456'].join('-')}` }],
          ['sub_run', { task: '读取并总结 notes/secret-plan.txt', role: 'fast' }],
        ],
      })
    } else {
      sendSseReply(res, { text: '已保存记忆并完成子任务隔离分析：KPI-99。' })
    }
  })
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r))
  const addr = upstream.address()
  assert(addr && typeof addr !== 'string')
  const baseUrl = `http://127.0.0.1:${addr.port}/v1`

  const home = mkdtempSync(join(tmpdir(), 'dao-v03-subrun-'))
  mkdirSync(join(home, 'workspace', 'notes'), { recursive: true })
  writeFileSync(join(home, 'workspace', 'notes', 'secret-plan.txt'), 'KPI-99 is our Q4 target.')

  const config = configuration({ DAO_HOME: home })
  const app = createApp(config)
  t.after(async () => {
    await app.close()
    upstream.close()
    upstream.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })

  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: postHeaders(config.origin.host),
    payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
  })
  const authHeader = { authorization: `Bearer ${pairRes.json().accessToken}` }

  await app.inject({
    method: 'POST',
    url: '/api/providers',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { id: 'main', name: 'Main', baseUrl, model: 'main-model', apiKey: 'main-key', roles: ['primary'], priority: 0 },
  })
  await app.inject({
    method: 'POST',
    url: '/api/providers',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { id: 'fast', name: 'Fast', baseUrl, model: 'fast-researcher', apiKey: 'fast-key', roles: ['fast'], priority: 1 },
  })

  await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { prompt: '请记住我的偏好并用子任务分析 notes/secret-plan.txt' },
  })

  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    assert.equal(page.jobs[0]?.status, 'completed')
    assert.match(page.jobs[0].output, /KPI-99/)
  })

  // Verify memory was saved AND secret was scrubbed.
  const memRes = await app.inject({ method: 'GET', url: '/api/memories', headers: { host: config.origin.host, ...authHeader } })
  const memories = memRes.json().memories as { slug: string; content: string }[]
  const pref = memories.find(m => m.slug === 'user-pref')
  assert.ok(pref)
  assert.match(pref.content, /\[REDACTED\]/)
  assert.doesNotMatch(pref.content, /leakedtoken123456/)

  // Verify sub_run saved raw transcript into artifacts table and passed artifact ID back to main session.
  const mainFollowup = upstreamCalls.findLast(c => c.model === 'main-model')!
  const match = mainFollowup.body.match(/\[sub_run artifact: ([a-f0-9-]+)/)
  assert.ok(match, 'expected sub_run artifact ID in main turn tool result')
  const artifactRes = await app.inject({
    method: 'GET',
    url: `/api/artifacts/${match[1]}`,
    headers: { host: config.origin.host, ...authHeader },
  })
  assert.equal(artifactRes.statusCode, 200)
  assert.match(artifactRes.json().content, /KPI-99/)

  // Verify memory forget endpoint removes entry from active list.
  const forgetRes = await app.inject({
    method: 'POST',
    url: '/api/memories/user-pref/forget',
    headers: postHeaders(config.origin.host, authHeader),
    payload: {},
  })
  assert.equal(forgetRes.statusCode, 200)
  const memAfter = (await app.inject({ method: 'GET', url: '/api/memories', headers: { host: config.origin.host, ...authHeader } })).json().memories
  assert.equal(memAfter.find((m: { slug: string }) => m.slug === 'user-pref'), undefined)
})

test('v0.3 Live Steering injects mid-turn instruction without aborting active job', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-v03-steer-'))
  const config = configuration({ DAO_HOME: home, DEEPSEEK_API_KEY: 'test-key' })
  let steeredNote = ''
  let releaseTurn!: () => void
  const turnGate = new Promise<void>(r => { releaseTurn = r })

  const app = createApp(config, {
    executor: {
      id: 'mock-steer',
      displayName: 'MockSteer',
      async run(_input, hooks) {
        hooks.onSteerReady?.(async note => {
          steeredNote = note
          releaseTurn()
        })
        hooks.onText('前半段输出…')
        await turnGate
        hooks.onText(`收到插话：${steeredNote}`)
        hooks.onSteerReady?.(null)
      },
    },
  })
  t.after(async () => {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  })

  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: postHeaders(config.origin.host),
    payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
  })
  const authHeader = { authorization: `Bearer ${pairRes.json().accessToken}` }

  const jobRes = await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { prompt: '写一份长报告' },
  })
  const jobId = jobRes.json().id as string

  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    assert.equal(page.jobs[0]?.status, 'running')
  })

  const steerRes = await app.inject({
    method: 'POST',
    url: `/api/jobs/${jobId}/steer`,
    headers: postHeaders(config.origin.host, authHeader),
    payload: { note: '请改成 3 条要点列表' },
  })
  assert.equal(steerRes.statusCode, 200)

  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    assert.equal(page.jobs[0]?.status, 'completed')
    assert.match(page.jobs[0].output, /请改成 3 条要点列表/)
  })

  const auditRes = await app.inject({ method: 'GET', url: '/api/audit?limit=20', headers: { host: config.origin.host, ...authHeader } })
  const events = auditRes.json().events as { eventType: string }[]
  assert.ok(events.some(e => e.eventType === 'job.steered'))
})
