import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { formatAxTree } from '../packages/server/browser/cdp.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase, SCHEMA_VERSION } from '../packages/server/db.ts'
import {
  appendTurnRuntimeContext,
  collectIncrementalSessionUsage,
  createConvergenceGuard,
  createPiAdapter,
  shouldAllowEmptyThinkingSignature,
} from '../packages/server/executors/pi.ts'
import {
  compactBashOutput,
  createReadDedupCache,
  createWorkspaceTools,
  DEFAULT_BASH_MAX_BYTES,
} from '../packages/server/executors/workspace-tools.ts'
import { createMemoryStore } from '../packages/server/memory.ts'
import { createTimeline } from '../packages/server/timeline.ts'
import type { JobAttempt, JobUsage } from '../packages/shared/protocol.ts'

test('P0-1 & P0-2: synthetic merged turns write zero usage and getEntries() usage survives Pi compaction & migrates v12', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-tok-p0-'))
  const workspace = join(dataDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const db = openDatabase(dataDir)
  assert.equal(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION)
  const memory = createMemoryStore(db, dataDir)
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  // 1. Verify collectIncrementalSessionUsage counts entries accurately even after Pi compaction shrinks messages.
  const sm = SessionManager.inMemory('/workspace')
  const beforeCount = sm.getEntryCount()
  sm.appendMessage({ role: 'user', content: 'turn 1', timestamp: 1 })
  const firstAssistantId = sm.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: 'reply 1' }],
    api: 'anthropic-messages',
    provider: 'dao-anthropic',
    model: 'auto/deepseek-v4.1-flash',
    usage: {
      input: 1200,
      output: 300,
      cacheRead: 5000,
      cacheWrite: 800,
      reasoning: 220,
      totalTokens: 7300,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 2,
  })
  sm.appendCompaction('stage summary', firstAssistantId, 7300, undefined, false, {
    input: 500,
    output: 120,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 620,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  })
  sm.appendMessage({ role: 'user', content: 'turn 2', timestamp: 3 })
  sm.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: 'reply 2' }],
    api: 'anthropic-messages',
    provider: 'dao-anthropic',
    model: 'auto/deepseek-v4.1-flash',
    usage: {
      input: 400,
      output: 150,
      cacheRead: 2000,
      cacheWrite: 100,
      reasoning: 80,
      totalTokens: 2650,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: 'stop',
    timestamp: 4,
  })
  const usage = collectIncrementalSessionUsage(sm.getEntries().slice(beforeCount))
  assert.equal(usage.inputTokens, 2100)
  assert.equal(usage.outputTokens, 570)
  assert.equal(usage.cacheReadTokens, 7000)
  assert.equal(usage.cacheWriteTokens, 900)
  assert.equal(usage.reasoningTokens, 300)
  assert.equal(usage.requestCount, 3)
  assert.equal(usage.compactionCount, 1)

  // 2. Verify timeline persists & hydrates v12 cache/reasoning usage columns cleanly.
  const cfg = configuration({ DAO_HOME: dataDir })
  assert.equal(cfg.compactThresholdBytes, undefined, 'default config must not enable legacy 180 KiB file-size wipe')
  let doneResolve!: () => void
  const donePromise = new Promise<void>(resolve => { doneResolve = resolve })
  const timeline = createTimeline({
    db,
    config: cfg,
    executor: {
      id: 'stub',
      displayName: 'Stub',
      async run(_input, hooks) {
        hooks.onUsage?.({
          providerId: 'p1',
          model: 'auto/deepseek-v4.1-flash',
          inputTokens: 2100,
          outputTokens: 570,
          cacheReadTokens: 7000,
          cacheWriteTokens: 900,
          reasoningTokens: 300,
          requestCount: 3,
          compactionCount: 1,
          durationMs: 1234,
        })
        hooks.onAttempt?.({
          attempt: 1,
          providerId: 'p1',
          model: 'auto/deepseek-v4.1-flash',
          status: 'ok',
          errorCategory: null,
          errorDetail: null,
          inputTokens: 2100,
          outputTokens: 570,
          cacheReadTokens: 7000,
          cacheWriteTokens: 900,
          reasoningTokens: 300,
          durationMs: 1234,
          createdAt: Date.now(),
        })
        hooks.onText('done')
      },
    },
    memory,
    notify: { onApprovalCreated() {}, onJobFinished() {} },
    isConfigured: () => true,
    onEvent() {},
    onJobDone() { doneResolve() },
  })
  const created = timeline.enqueue('测试用量字段', 'test-actor')
  await donePromise
  const fetched = timeline.page({ limit: 10 }).jobs.find(j => j.id === created.id)
  assert.equal(fetched?.usage?.cacheReadTokens, 7000)
  assert.equal(fetched?.usage?.cacheWriteTokens, 900)
  assert.equal(fetched?.usage?.reasoningTokens, 300)
  assert.equal(fetched?.usage?.requestCount, 3)
  assert.equal(fetched?.usage?.compactionCount, 1)
  assert.equal(fetched?.attempts?.[0]?.cacheReadTokens, 7000)
  assert.equal(fetched?.attempts?.[0]?.reasoningTokens, 300)
  await timeline.stop()

  // 3. Verify recordNativeCompaction indexes into FTS + compactions table WITHOUT polluting MEMORY.md
  //    even after subsequent saveMemory()/forgetMemory() triggers rebuildCoreMemory()!
  memory.saveMemory({ slug: 'pref-1', category: 'user', content: '偏好简洁中文' })
  const coreBefore = memory.loadCoreMemory()
  const compRec = memory.recordNativeCompaction({
    summary: '原生压缩摘要：已完成调研任务 Alpha，密钥 sk-1234567890abcdef1234 已脱敏',
    tokensBefore: 165000,
    estimatedTokensAfter: 24000,
  })
  assert.ok(compRec)
  assert.equal(memory.loadCoreMemory(), coreBefore, 'native compaction must NOT duplicate into MEMORY.md')
  memory.saveMemory({ slug: 'pref-2', category: 'user', content: '保持客观直白' })
  assert.doesNotMatch(memory.loadCoreMemory(), /原生压缩摘要/, 'rebuildCoreMemory must never pull compaction-* entries into MEMORY.md')
  assert.ok(memory.searchMemory('Alpha').length > 0, 'native compaction summary must remain FTS searchable')
  assert.ok(!memory.searchMemory('Alpha')[0]!.content.includes('sk-1234567890abcdef1234'))
})

test('P0-1, P0-4 & P0-5: static system prompt, empty-signature thinking replay on custom gateway, and zero synthetic usage', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-tok-anth-'))
  mkdirSync(join(dataDir, 'workspace'), { recursive: true })
  const db = openDatabase(dataDir)
  const memory = createMemoryStore(db, dataDir)
  const requests: Array<Record<string, unknown>> = []

  const sendAnthropicSse = (res: ServerResponse, events: Array<{ event: string; data: object }>) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    for (const ev of events) {
      res.write(`event: ${ev.event}\ndata: ${JSON.stringify(ev.data)}\n\n`)
    }
    res.end()
  }

  const server = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += chunk
    const parsed = JSON.parse(raw) as Record<string, unknown>
    requests.push(parsed)
    const idx = requests.length
    if (idx === 1) {
      // Scheduled run emits a thinking block with EMPTY signature + large usage
      sendAnthropicSse(res, [
        { event: 'message_start', data: { type: 'message_start', message: { id: 'm1', type: 'message', role: 'assistant', model: 'auto/deepseek-v4.1-flash', content: [], stop_reason: null, usage: { input_tokens: 180000, cache_read_input_tokens: 900000, cache_creation_input_tokens: 1200, output_tokens: 1 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'internal thought without sig' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '定时任务已完成汇总。' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 55000 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ])
      return
    }
    if (idx === 2) {
      // User turn 1 returns unsigned thinking + reply (saved directly into main.jsonl)
      sendAnthropicSse(res, [
        { event: 'message_start', data: { type: 'message_start', message: { id: 'm2', type: 'message', role: 'assistant', model: 'auto/deepseek-v4.1-flash', content: [], stop_reason: null, usage: { input_tokens: 900, cache_read_input_tokens: 3000, cache_creation_input_tokens: 100, output_tokens: 1 } } } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'unsigned reasoning turn 1' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
        { event: 'content_block_start', data: { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } } },
        { event: 'content_block_delta', data: { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: '第一轮答复。' } } },
        { event: 'content_block_stop', data: { type: 'content_block_stop', index: 1 } },
        { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 120 } } },
        { event: 'message_stop', data: { type: 'message_stop' } },
      ])
      return
    }
    // User turn 2
    sendAnthropicSse(res, [
      { event: 'message_start', data: { type: 'message_start', message: { id: 'm3', type: 'message', role: 'assistant', model: 'auto/deepseek-v4.1-flash', content: [], stop_reason: null, usage: { input_tokens: 200, cache_read_input_tokens: 4000, cache_creation_input_tokens: 0, output_tokens: 1 } } } },
      { event: 'content_block_start', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
      { event: 'content_block_delta', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '第二轮答复。' } } },
      { event: 'content_block_stop', data: { type: 'content_block_stop', index: 0 } },
      { event: 'message_delta', data: { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 40 } } },
      { event: 'message_stop', data: { type: 'message_stop' } },
    ])
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    db.close()
    server.close()
    server.closeAllConnections()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const addr = server.address()
  assert(addr && typeof addr !== 'string')

  // Verify gateway allowEmptySignature guard rules
  assert.equal(shouldAllowEmptyThinkingSignature('http://127.0.0.1:3425', 'auto/deepseek-v4.1-flash'), true)
  assert.equal(shouldAllowEmptyThinkingSignature('https://api.deepseek.com/anthropic', 'deepseek-chat'), true)
  assert.equal(shouldAllowEmptyThinkingSignature('https://api.anthropic.com', 'claude-sonnet-4-5'), false)
  assert.equal(shouldAllowEmptyThinkingSignature('http://gateway:3425', 'anyrouter/claude-opus-4-6'), false)

  const adapter = createPiAdapter({
    dataDir,
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${addr.port}`,
    model: 'auto/deepseek-v4.1-flash',
    api: 'anthropic-messages',
    memory,
  })
  const usages: JobUsage[] = []
  const attempts: JobAttempt[] = []
  const baseHooks = {
    signal: AbortSignal.timeout(10_000),
    onText() {},
    onActivity() {},
    onCheckpoint() {},
    onUsage: (u: JobUsage) => usages.push(u),
    onAttempt: (a: JobAttempt) => attempts.push(a),
    approve: async () => false,
  }

  // Turn 1: scheduled run writes giant usage to job_usage, but ZERO synthetic usage into main.jsonl!
  await adapter.run({ jobId: 'sched-1', prompt: '跑一次定时任务', source: 'schedule', scheduleName: '测试档', timeZone: 'Asia/Shanghai' }, baseHooks)
  assert.equal(usages[0]?.inputTokens, 180000)
  assert.equal(usages[0]?.cacheReadTokens, 900000)
  assert.equal(usages[0]?.cacheWriteTokens, 1200)
  const mainLines = readFileSync(join(dataDir, 'sessions', 'main.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const syntheticAssistant = mainLines.find(e => e.type === 'message' && e.message?.role === 'assistant')
  assert.equal(syntheticAssistant.message.usage.totalTokens, 0, 'synthetic merged turn usage must be strictly zero')

  // Turn 2: user turn right after the 235k-token scheduled job MUST still get full max_tokens (NOT 1!)
  await adapter.run({ jobId: 'user-1', prompt: '你好，第一轮', timeZone: 'Asia/Shanghai' }, baseHooks)
  assert.equal(requests[1]?.max_tokens, 16384, 'user turn after high-token schedule must keep full max_tokens=16384')

  // Turn 3: user turn 2 must keep byte-identical system prompt (clock lives in user message) AND
  // replay turn 1's unsigned thinking as type:"thinking" (NOT downgraded to plain text)!
  await adapter.run({ jobId: 'user-2', prompt: '继续，第二轮', timeZone: 'Asia/Shanghai' }, baseHooks)
  assert.deepEqual(requests[1]?.system, requests[2]?.system, 'system prompt must remain static across turns for Prompt Caching')
  const sysText = JSON.stringify(requests[2]?.system)
  assert.doesNotMatch(sysText, /当前本地时间：/, 'dynamic clock must not live in system prompt')
  const turn3Messages = requests[2]?.messages as Array<{ role: string; content: unknown }>
  const lastUserJson = JSON.stringify(turn3Messages.at(-1))
  assert.match(lastUserJson, /\[Dao 运行环境\]/)
  assert.match(lastUserJson, /Asia\/Shanghai/)
  const replayedAssistant = turn3Messages.find(m => m.role === 'assistant' && JSON.stringify(m.content).includes('unsigned reasoning turn 1'))
  assert.ok(replayedAssistant, 'turn 1 assistant message must be replayed')
  const replayedBlocks = replayedAssistant.content as Array<{ type: string; thinking?: string; signature?: string }>
  const thinkingBlock = replayedBlocks.find(b => b.type === 'thinking')
  assert.ok(thinkingBlock, 'unsigned thinking on custom DeepSeek gateway must replay as type:thinking instead of plain text')
  assert.equal(thinkingBlock?.signature, '')
  assert.equal(attempts.length, 3)

  // Helper smoke check
  const envPrompt = appendTurnRuntimeContext('检查日程', Date.UTC(2026, 11, 29, 2, 30, 0), 'Asia/Shanghai')
  assert.match(envPrompt, /本轮开始时间：2026-12-29 10:30/)
})

test('P1: bash output compaction, .dao-tmp log spill, read dedup + 16 KiB default cap, AXTree dedup, and soft convergence guard', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-tok-p1-'))
  const workspace = join(dataDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))

  // 1. compactBashOutput preserves head + tail and hint path
  const longLines = Array.from({ length: 400 }, (_, i) => `line-${i + 1}: ${'x'.repeat(40)}`).join('\n')
  const compact = compactBashOutput(longLines, { fullLogHintPath: '.dao-tmp/cmd-demo.log' })
  assert.equal(compact.truncated, true)
  assert.match(compact.text, /line-1:/)
  assert.match(compact.text, /line-400:/)
  assert.match(compact.text, /\.dao-tmp\/cmd-demo\.log/)
  assert.ok(Buffer.byteLength(compact.text, 'utf8') < DEFAULT_BASH_MAX_BYTES + 1024)

  // 2. Real workspace bash + read dedup + default 16 KiB text cap
  const readDedup = createReadDedupCache()
  const tools = createWorkspaceTools({
    root: workspace,
    dataDir,
    jobId: 'job-p1',
    mode: 'autonomous',
    readDedup,
    hooks: {
      signal: AbortSignal.timeout(10_000),
      onText() {},
      onActivity() {},
      onCheckpoint() {},
      approve: async () => true,
    },
    getSecrets: () => [],
    onSideEffect() {},
  })
  const bashTool = tools.find(tool => tool.name === 'bash')!
  const readTool = tools.find(tool => tool.name === 'read')!
  const writeTool = tools.find(tool => tool.name === 'write')!

  const bashRes = await bashTool.execute('b1', { command: 'seq 1 450 | awk \'{print "row-" $1 " 0123456789abcdefghijklmnopqrstuvwxyz"}\'' }, AbortSignal.timeout(5000), undefined, {} as never)
  const bashText = (bashRes.content[0] as { text: string }).text
  assert.match(bashText, /row-1 /)
  assert.match(bashText, /row-450 /)
  assert.match(bashText, /\.dao-tmp\/cmd-/)
  const savedLogs = readdirSync(join(workspace, '.dao-tmp')).filter(f => f.startsWith('cmd-') && f.endsWith('.log'))
  assert.equal(savedLogs.length, 1, 'truncated bash output must be saved into .dao-tmp for zero-side-effect inspection')
  assert.ok(existsSync(join(workspace, '.dao-tmp', savedLogs[0]!)))

  // Read dedup: first read returns content, second identical read returns dedup pointer, write invalidates dedup
  writeFileSync(join(workspace, 'big.txt'), Array.from({ length: 600 }, (_, i) => `item-${i + 1}: ${'a'.repeat(50)}`).join('\n'))
  const r1 = await readTool.execute('r1', { path: 'big.txt' }, AbortSignal.timeout(5000), undefined, {} as never)
  const r1Text = (r1.content[0] as { text: string }).text
  assert.match(r1Text, /item-1:/)
  assert.ok(Buffer.byteLength(r1Text, 'utf8') <= 18 * 1024, 'default unbounded text read must stay near 16 KiB cap')

  const r2 = await readTool.execute('r2', { path: 'big.txt' }, AbortSignal.timeout(5000), undefined, {} as never)
  assert.match((r2.content[0] as { text: string }).text, /无需重复读取/)

  // Different offset bypasses dedup
  const r3 = await readTool.execute('r3', { path: 'big.txt', offset: 501, limit: 100 }, AbortSignal.timeout(5000), undefined, {} as never)
  assert.match((r3.content[0] as { text: string }).text, /item-501:/)

  // File write invalidates dedup automatically
  await writeTool.execute('w1', { path: 'big.txt', content: 'updated-content' }, AbortSignal.timeout(5000), undefined, {} as never)
  const r4 = await readTool.execute('r4', { path: 'big.txt' }, AbortSignal.timeout(5000), undefined, {} as never)
  assert.match((r4.content[0] as { text: string }).text, /updated-content/)

  // Compaction clear() invalidates dedup
  readDedup.clear()
  const r5 = await readTool.execute('r5', { path: 'big.txt' }, AbortSignal.timeout(5000), undefined, {} as never)
  assert.match((r5.content[0] as { text: string }).text, /updated-content/)

  // 3. formatAxTree collapses redundant child StaticText while preserving interactive @eN refs
  const ax = formatAxTree([
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Demo' }, childIds: ['2', '4'] },
    { nodeId: '2', role: { value: 'link' }, name: { value: '查看详情' }, backendDOMNodeId: 10, childIds: ['3'] },
    { nodeId: '3', role: { value: 'StaticText' }, name: { value: '查看详情' } },
    { nodeId: '4', role: { value: 'button' }, name: { value: '提交' }, backendDOMNodeId: 11 },
  ])
  assert.equal(ax.refs.length, 2)
  assert.doesNotMatch(ax.treeText, /StaticText "查看详情"/, 'redundant child StaticText identical to parent link must collapse')
  assert.match(ax.treeText, /\[@e1\] link "查看详情"/)
  assert.match(ax.treeText, /\[@e2\] button "提交"/)

  // 4. Convergence guard nudges on 3 consecutive identical calls, skips browser_wait, and enforces cooldown
  const guard = createConvergenceGuard()
  assert.equal(guard.inspectToolResult('browser_wait', { ms: 1000 }, 'ok'), null)
  assert.equal(guard.inspectToolResult('browser_wait', { ms: 1000 }, 'ok'), null)
  assert.equal(guard.inspectToolResult('browser_wait', { ms: 1000 }, 'ok'), null)
  assert.equal(guard.inspectToolResult('grep', { pattern: 'foo' }, 'none'), null)
  assert.equal(guard.inspectToolResult('grep', { pattern: 'foo' }, 'none'), null)
  const loopNudge = guard.inspectToolResult('grep', { pattern: 'foo' }, 'none')
  assert.ok(loopNudge && /连续 3 次/.test(loopNudge))
  // Cooldown prevents immediate spam on 4th repeat
  assert.equal(guard.inspectToolResult('grep', { pattern: 'foo' }, 'none'), null)
})

test('Audit hardening: .dao-tmp symlink escape blocked, missing read hides host path, emoji slice valid, retry accumulates usage', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-audit-hard-'))
  const workspace = join(dataDir, 'workspace')
  const outside = join(dataDir, 'outside-secret')
  mkdirSync(workspace, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'cmd-keep.log'), 'important-control-plane-file')
  t.after(() => rmSync(dataDir, { recursive: true, force: true }))

  // 1. Symlink .dao-tmp -> outside MUST NOT write or delete anything outside workspace
  symlinkSync(outside, join(workspace, '.dao-tmp'))
  const secretToken = 'secret-audit-token-987654321'
  const readDedup = createReadDedupCache()
  const tools = createWorkspaceTools({
    root: workspace,
    dataDir,
    jobId: 'job-sym',
    mode: 'autonomous',
    readDedup,
    hooks: {
      signal: AbortSignal.timeout(10_000),
      onText() {},
      onActivity() {},
      onCheckpoint() {},
      approve: async () => true,
    },
    getSecrets: () => [secretToken],
    onSideEffect() {},
  })
  const bashTool = tools.find(tool => tool.name === 'bash')!
  const readTool = tools.find(tool => tool.name === 'read')!

  const symBash = await bashTool.execute(
    'b-sym',
    { command: `seq 1 300 | awk '{print "line-" $1 " ${secretToken} abcdefghijklmnopqrstuvwxyz"}'` },
    AbortSignal.timeout(5000),
    undefined,
    {} as never,
  )
  const symText = (symBash.content[0] as { text: string }).text
  assert.doesNotMatch(symText, /\.dao-tmp\/cmd-/, 'must refuse saving bash log when .dao-tmp is a symlink')
  assert.deepEqual(readdirSync(outside), ['cmd-keep.log'], 'must never write into symlinked outside directory')

  // Replace symlink with real directory and verify secrets are scrubbed in saved .dao-tmp log too
  unlinkSync(join(workspace, '.dao-tmp'))
  await bashTool.execute(
    'b-real',
    { command: `seq 1 300 | awk '{print "line-" $1 " ${secretToken} abcdefghijklmnopqrstuvwxyz"}'` },
    AbortSignal.timeout(5000),
    undefined,
    {} as never,
  )
  const realLogs = readdirSync(join(workspace, '.dao-tmp')).filter(f => f.startsWith('cmd-'))
  assert.equal(realLogs.length, 1)
  assert.doesNotMatch(readFileSync(join(workspace, '.dao-tmp', realLogs[0]!), 'utf8'), new RegExp(secretToken))

  // 2. Missing file in smartReadTool throws generic error WITHOUT leaking host path
  await assert.rejects(
    readTool.execute('r-miss', { path: 'does-not-exist.txt' }, AbortSignal.timeout(5000), undefined, {} as never),
    err => {
      const msg = err instanceof Error ? err.message : String(err)
      assert.equal(msg, '找不到文件')
      assert.ok(!msg.includes(dataDir))
      return true
    },
  )

  // 3. Emoji surrogate pairs are never split into lone surrogates by compactBashOutput
  const emojiHeavy = '🚀🎉🔥'.repeat(2000)
  const emojiCompact = compactBashOutput(emojiHeavy, { maxBytes: 4096, maxLines: 10 })
  assert.equal(emojiCompact.truncated, true)
  const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  assert.equal(loneSurrogateRe.test(emojiCompact.text), false, 'compacted UTF-16 string must remain well-formed without lone surrogates')

  // 4. Multi-attempt retry accumulates job_usage across attempts while keeping per-attempt stats separate
  const db = openDatabase(dataDir)
  const memory = createMemoryStore(db, dataDir)
  let reqIdx = 0
  const retryServer = createServer(async (req, res) => {
    for await (const _chunk of req) { /* drain */ }
    reqIdx++
    if (reqIdx === 1) {
      // Attempt 1, step 1: read-only ls tool call with usage (no side effect!)
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'r1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'ls', arguments: '{}' } }] }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: 'r1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200 } })}\n\n`)
      res.end('data: [DONE]\n\n')
      return
    }
    if (reqIdx === 2) {
      // Attempt 1, step 2: transient 503 triggers retry!
      res.writeHead(503).end('transient upstream 503')
      return
    }
    // Attempt 2 succeeds with fresh usage
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ id: 'r3', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '重试后成功' }, finish_reason: null }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ id: 'r3', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 600, completion_tokens: 100, total_tokens: 700 } })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>(done => retryServer.listen(0, '127.0.0.1', done))
  t.after(() => {
    db.close()
    retryServer.close()
    retryServer.closeAllConnections()
  })
  const addr = retryServer.address()
  assert(addr && typeof addr !== 'string')

  const adapter = createPiAdapter({
    dataDir,
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    model: 'local-test',
    retryDelaysMs: [10],
    memory,
    logError() {},
  })
  const emittedUsages: JobUsage[] = []
  const emittedAttempts: JobAttempt[] = []
  await adapter.run({ jobId: 'j-retry-usage', prompt: '列目录' }, {
    signal: AbortSignal.timeout(10_000),
    onText() {},
    onActivity() {},
    onCheckpoint() {},
    onUsage: u => emittedUsages.push(u),
    onAttempt: a => emittedAttempts.push(a),
    approve: async () => false,
  })
  assert.equal(emittedAttempts.length, 2)
  assert.equal(emittedAttempts[0]?.status, 'failed')
  assert.equal(emittedAttempts[0]?.inputTokens, 1000)
  assert.equal(emittedAttempts[1]?.status, 'ok')
  assert.equal(emittedAttempts[1]?.inputTokens, 600)
  const finalUsage = emittedUsages.at(-1)!
  assert.equal(finalUsage.inputTokens, 1600, 'job_usage must accumulate failed + succeeded attempts')
  assert.equal(finalUsage.outputTokens, 300)
})
