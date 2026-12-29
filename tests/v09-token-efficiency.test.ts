import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deflateSync } from 'node:zlib'
import { SessionManager } from '@earendil-works/pi-coding-agent'
import { formatAxTree, type CdpBrowserManager } from '../packages/server/browser/cdp.ts'
import type { BrowserInteractions } from '../packages/server/browser/interactions.ts'
import { createBrowserTools } from '../packages/server/browser/tools.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase, SCHEMA_VERSION } from '../packages/server/db.ts'
import { createMemoryTools } from '../packages/server/executors/memory-tools.ts'
import {
  appendTurnRuntimeContext,
  collectIncrementalSessionUsage,
  createConvergenceGuard,
  createPiAdapter,
  findLatestAttemptAssistant,
  resolveCompactionSettings,
  resolveSessionMemoryAppendix,
  sanitizeLegacySyntheticUsageInSession,
  shouldAllowEmptyThinkingSignature,
  trimOversizedMainSessionFile,
} from '../packages/server/executors/pi.ts'
import {
  compactBashOutput,
  compressImageBufferForModel,
  createBashOutputCapture,
  createReadDedupCache,
  createWorkspaceTools,
  DEFAULT_BASH_MAX_BYTES,
  DEFAULT_READ_IMAGE_MAX_BASE64_BYTES,
} from '../packages/server/executors/workspace-tools.ts'
import { createMemoryStore } from '../packages/server/memory.ts'
import { sliceSafeChars } from '../packages/server/scrub.ts'
import { createSecretsVault } from '../packages/server/secrets.ts'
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
  //    (4098 bytes specifically hits both head & tail mid-surrogate boundaries on old code!)
  const emojiHeavy = '🚀🎉🔥'.repeat(2000)
  const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  for (const budget of [4096, 4098, 4100]) {
    const emojiCompact = compactBashOutput(emojiHeavy, { maxBytes: budget, maxLines: 10 })
    assert.equal(emojiCompact.truncated, true)
    assert.equal(loneSurrogateRe.test(emojiCompact.text), false, `compacted UTF-16 string at maxBytes=${budget} must remain well-formed`)
  }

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

test('Codex audit round 2: private memory locality isolation, polluted MEMORY.md self-heal, and same-ms compaction uniqueness', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-audit-mem-'))
  const db = openDatabase(dataDir)
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  // 1. P2-05: Pre-populate polluted MEMORY.md from an older release; opening createMemoryStore auto-heals it.
  const memDir = join(dataDir, 'memory')
  mkdirSync(memDir, { recursive: true })
  const storeA = createMemoryStore(db, dataDir)
  storeA.saveMemory({ slug: 'user-lang', category: 'user', content: '始终用简体中文回复' })
  writeFileSync(join(memDir, 'MEMORY.md'), '- [user] (user-lang) 始终用简体中文回复\n## 会话阶段摘要 (2026-12-29T00:00:00.000Z)\n旧版泄漏压缩摘要\n')
  const storeB = createMemoryStore(db, dataDir)
  assert.doesNotMatch(storeB.loadCoreMemory(), /旧版泄漏压缩摘要/, 'polluted MEMORY.md must self-heal on startup')
  assert.match(storeB.loadCoreMemory(), /始终用简体中文回复/)

  // 2. P2-06: Two compactions in the exact same millisecond do NOT overwrite each other in FTS or compactions.
  const realDateNow = Date.now
  Date.now = () => 1798500000000
  try {
    const c1 = storeB.recordNativeCompaction({ summary: '私有内部财报摘要-ALPHA-991', locality: 'private' })
    const c2 = storeB.recordNativeCompaction({ summary: '私有内部法务摘要-BETA-992', locality: 'private' })
    assert.ok(c1 && c2 && c1.archiveFile !== c2.archiveFile)
  } finally {
    Date.now = realDateNow
  }
  assert.equal(storeB.listCompactions().length, 2)
  assert.equal(storeB.searchMemory('ALPHA-991', 5, { includePrivate: true }).length, 1)
  assert.equal(storeB.searchMemory('BETA-992', 5, { includePrivate: true }).length, 1)

  // 3. P1-04: External memory tools CANNOT search, list, or forget private compactions or private memories.
  storeB.saveMemory({ slug: 'priv-secret', category: 'user', content: '私有项目代号 OMEGA-777', locality: 'private' })
  assert.doesNotMatch(storeB.buildPromptAppendix({ includePrivate: false }).join('\n'), /OMEGA-777/)
  assert.match(storeB.buildPromptAppendix({ includePrivate: true }).join('\n'), /OMEGA-777/)

  const noopHooks = {
    signal: AbortSignal.timeout(5000),
    onText() {},
    onActivity() {},
    onCheckpoint() {},
    approve: async () => false,
  }
  const externalTools = createMemoryTools(storeB, noopHooks, false, undefined, { allowPrivate: false, defaultLocality: 'external' })
  const privateTools = createMemoryTools(storeB, noopHooks, false, undefined, { allowPrivate: true, defaultLocality: 'private' })

  const extSearch = await externalTools.find(tool => tool.name === 'memory_search')!.execute('s1', { query: 'ALPHA-991' }, noopHooks.signal, undefined, {} as never)
  assert.match((extSearch.content[0] as { text: string }).text, /未检索到/)
  const extList = await externalTools.find(tool => tool.name === 'memory_list')!.execute('l1', { category: 'archive' }, noopHooks.signal, undefined, {} as never)
  assert.doesNotMatch((extList.content[0] as { text: string }).text, /ALPHA-991|BETA-992/)
  const extForget = await externalTools.find(tool => tool.name === 'memory_forget')!.execute('f1', { slug: 'priv-secret' }, noopHooks.signal, undefined, {} as never)
  assert.match((extForget.content[0] as { text: string }).text, /未找到/)

  const privSearch = await privateTools.find(tool => tool.name === 'memory_search')!.execute('s2', { query: 'ALPHA-991' }, noopHooks.signal, undefined, {} as never)
  assert.match((privSearch.content[0] as { text: string }).text, /ALPHA-991/)
})

test('Codex audit round 2: Pi recovery errors, cancel/hook accounting, legacy usage cleanup, physical trim, and llmProxy upstream signature check', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-audit-pi2-'))
  mkdirSync(join(dataDir, 'workspace'), { recursive: true })
  mkdirSync(join(dataDir, 'sessions'), { recursive: true })
  const db = openDatabase(dataDir)
  const memory = createMemoryStore(db, dataDir)
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  // 1. P1-06 unit check: omitted assistant entry is detected even when earlier turn succeeded.
  const smCheck = SessionManager.inMemory('/workspace')
  smCheck.appendMessage({ role: 'user', content: 'turn 1', timestamp: 1 })
  smCheck.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: 'old ok' }],
    api: 'openai-completions',
    provider: 'dao',
    model: 'm',
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: 2,
  })
  const beforeAttempt2 = smCheck.getEntryCount()
  smCheck.appendMessage({ role: 'user', content: 'turn 2', timestamp: 3 })
  const failedId = smCheck.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: 'partial' }],
    api: 'openai-completions',
    provider: 'dao',
    model: 'm',
    usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'length',
    timestamp: 4,
  })
  smCheck.appendContextEdit(failedId, null)
  const attemptCheck = findLatestAttemptAssistant(smCheck.getEntries().slice(beforeAttempt2))
  assert.equal(attemptCheck.wasOmitted, true)
  assert.equal(attemptCheck.assistant?.stopReason, 'length')

  // 2. P2-08: Pre-populate legacy synthetic scheduled turn with huge usage (91200 tokens);
  //    adapter must sanitize it on load so custom 65536-context model still gets full max_tokens=8192 (NOT 1).
  const mainPath = join(dataDir, 'sessions', 'main.jsonl')
  const legacySm = SessionManager.create('/workspace', join(dataDir, 'sessions'))
  legacySm.appendMessage({ role: 'user', content: '[后台定时任务完成 · 巡场]', timestamp: 100 })
  legacySm.appendMessage({
    role: 'assistant',
    content: [{ type: 'text', text: '巡场已完成。' }],
    api: 'openai-completions',
    provider: 'dao',
    model: 'custom-65k',
    usage: { input: 90000, output: 1200, cacheRead: 0, cacheWrite: 0, totalTokens: 91200, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: 'stop',
    timestamp: 101,
  })
  writeFileSync(mainPath, readFileSync(legacySm.getSessionFile()!, 'utf8'))
  assert.equal(sanitizeLegacySyntheticUsageInSession(mainPath), true)

  const seenBodies: Array<Record<string, unknown>> = []
  let mode: 'ok' | 'overflow' | 'length' | 'abort-mid' = 'ok'
  let abortMidStep = 0
  let abortCtrl: AbortController | null = null
  const mockServer = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    seenBodies.push(JSON.parse(raw) as Record<string, unknown>)
    if (mode === 'overflow') {
      res.writeHead(400, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'prompt is too long: 210000 tokens > 200000 maximum', type: 'invalid_request_error' } }))
      return
    }
    if (mode === 'length') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.write(`data: ${JSON.stringify({ id: 'l1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'truncated-part' }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id: 'l1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'length' }], usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 } })}\n\n`)
      res.end('data: [DONE]\n\n')
      return
    }
    if (mode === 'abort-mid') {
      abortMidStep++
      if (abortMidStep === 1) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ id: 'a1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'tc1', type: 'function', function: { name: 'ls', arguments: '{}' } }] }, finish_reason: null }] })}\n\n`)
        res.write(`data: ${JSON.stringify({ id: 'a1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60 } })}\n\n`)
        res.end('data: [DONE]\n\n')
        return
      }
      // Step 2: abort deterministically once step 1's 50 tokens are already persisted in SessionManager.
      abortCtrl?.abort(new Error('user-cancel'))
      res.writeHead(200, { 'Content-Type': 'text/event-stream' })
      res.end()
      return
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ id: 'ok1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: '正常回复' }, finish_reason: null }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ id: 'ok1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 50, completion_tokens: 15, total_tokens: 65 } })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>(done => mockServer.listen(0, '127.0.0.1', done))
  t.after(() => {
    mockServer.close()
    mockServer.closeAllConnections()
  })
  const addr = mockServer.address()
  assert(addr && typeof addr !== 'string')

  const adapter = createPiAdapter({
    dataDir,
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    model: 'custom-65k',
    retryDelaysMs: [],
    memory,
    logError() {},
  })

  // 2a. Verify full max_tokens=8192 after legacy usage cleanup AND P2-02 hook exception isolation (no double count / no failure).
  const hookUsages: JobUsage[] = []
  const hookAttempts: JobAttempt[] = []
  await adapter.run({ jobId: 'j-hook-err', prompt: '你好' }, {
    signal: AbortSignal.timeout(5000),
    onText() {},
    onActivity() {},
    onCheckpoint() {},
    onUsage(u) {
      hookUsages.push(u)
      throw new Error('simulated DB write error in onUsage')
    },
    onAttempt(a) { hookAttempts.push(a) },
    approve: async () => false,
  })
  assert.equal(seenBodies[0]?.max_tokens, 8192, 'legacy synthetic usage must be cleaned so max_tokens stays 8192')
  assert.equal(hookUsages.length, 1, 'onUsage throw must NOT re-enter catch and double-count usage')
  assert.equal(hookUsages[0]?.inputTokens, 50)
  assert.equal(hookAttempts.length, 1)
  assert.equal(hookAttempts[0]?.status, 'ok')

  // 2b. P1-06: Context overflow on turn 2 MUST fail instead of falling back to turn 1's assistant reply.
  mode = 'overflow'
  await assert.rejects(
    adapter.run({ jobId: 'j-overflow', prompt: '触发溢出' }, {
      signal: AbortSignal.timeout(5000),
      onText() {},
      onActivity() {},
      onCheckpoint() {},
      approve: async () => false,
    }),
  )

  // 2c. P1-06: Unrecovered length truncation MUST fail instead of reporting completed success.
  mode = 'length'
  await assert.rejects(
    adapter.run({ jobId: 'j-length', prompt: '触发截断' }, {
      signal: AbortSignal.timeout(5000),
      onText() {},
      onActivity() {},
      onCheckpoint() {},
      approve: async () => false,
    }),
  )

  // 2d. P2-01: Aborted attempt with partial usage MUST record BOTH onUsage AND onAttempt(errorCategory='cancelled').
  mode = 'abort-mid'
  abortCtrl = new AbortController()
  const abortUsages: JobUsage[] = []
  const abortAttempts: JobAttempt[] = []
  await assert.rejects(
    adapter.run({ jobId: 'j-abort', prompt: '列目录后取消' }, {
      signal: abortCtrl.signal,
      onText() {},
      onActivity() {},
      onCheckpoint() {},
      onUsage: u => abortUsages.push(u),
      onAttempt: a => abortAttempts.push(a),
      approve: async () => false,
    }),
  )
  assert.ok(abortUsages.some(u => u.inputTokens === 50), 'cancelled run must record partial usage')
  assert.equal(abortAttempts.length, 1, 'cancelled run must still record attempt row')
  assert.equal(abortAttempts[0]?.errorCategory, 'cancelled')
  assert.equal(abortAttempts[0]?.inputTokens, 50)

  // 3. P2-07: Physical trim shrinks oversized main.jsonl while keeping active post-compaction context intact.
  const trimDir = join(dataDir, 'sessions-trim')
  mkdirSync(trimDir, { recursive: true })
  const bigSm = SessionManager.create('/workspace', trimDir)
  bigSm.appendMessage({
    role: 'user',
    content: [{ type: 'text', text: 'old image' }, { type: 'image', data: 'A'.repeat(20_000), mimeType: 'image/png' }],
    timestamp: 1,
  })
  const keepId = bigSm.appendMessage({ role: 'user', content: 'kept turn after summary', timestamp: 2 })
  bigSm.appendCompaction('compressed summary', keepId, 5000)
  bigSm.appendMessage({ role: 'user', content: 'latest user turn', timestamp: 3 })
  const bigPath = join(trimDir, 'main.jsonl')
  writeFileSync(bigPath, readFileSync(bigSm.getSessionFile()!, 'utf8'))
  const beforeBytes = readFileSync(bigPath).length
  assert.equal(trimOversizedMainSessionFile(bigPath, trimDir, 2048), true)
  const afterBytes = readFileSync(bigPath).length
  assert.ok(afterBytes < beforeBytes / 2, 'physical trim must drop pre-compaction dead entries')
  const reopened = SessionManager.open(bigPath, trimDir, '/workspace')
  assert.match(JSON.stringify(reopened.buildSessionContext().messages), /latest user turn/)
  assert.match(JSON.stringify(reopened.buildSessionContext().messages), /compressed summary/)
})

test('Codex audit round 2: P1-05 private locality commit order, P2-13 proxy upstream check, P1-03/P2-09/P2-10 bash hardening, and P1-07/P1-08/P2-12 browser/web', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-audit-sec2-'))
  const workspace = join(dataDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const db = openDatabase(dataDir)
  const memory = createMemoryStore(db, dataDir)
  const secretsVault = createSecretsVault(db, 'test-secret-key-for-vault-audit-2')
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  // 1. P2-10: createBashOutputCapture preserves BOTH head and true tail when exceeding maxBytes.
  const capture = createBashOutputCapture(4096)
  capture.push(Buffer.from('START_MARKER_001\n'))
  for (let i = 0; i < 60; i++) {
    capture.push(Buffer.from(`middle-noise-line-${i}-${'z'.repeat(120)}\n`))
  }
  capture.push(Buffer.from('FINAL_BUILD_SUMMARY_999\n'))
  const fin = capture.finalize()
  assert.equal(fin.overflowed, true)
  assert.match(fin.text, /START_MARKER_001/)
  assert.match(fin.text, /FINAL_BUILD_SUMMARY_999/)
  const partialCompact = compactBashOutput(fin.text, {
    maxBytes: 2048,
    maxLines: 30,
    fullLogHintPath: '.dao-tmp/cmd-test-12345678.log',
    partialCapture: true,
  })
  assert.doesNotMatch(partialCompact.text, /完整输出已保存/, 'partial capture must not falsely claim full output saved')
  assert.match(partialCompact.text, /首尾捕获片段已保存/)

  // 2. P1-03 & P2-09: Cross-chunk secret scrubbed in BOTH model output and .dao-tmp log; custom cmd-*.log preserved & current log never pruned.
  const tmpDir = join(workspace, '.dao-tmp')
  mkdirSync(tmpDir, { recursive: true })
  writeFileSync(join(tmpDir, 'cmd-user-custom.log'), 'user-owned')
  const futureTime = new Date(Date.now() + 600_000)
  for (let i = 0; i < 42; i++) {
    const p = join(tmpDir, `cmd-old-${String(i).padStart(8, '0')}.log`)
    writeFileSync(p, `old-${i}`)
    utimesSync(p, futureTime, futureTime)
  }
  const splitSecret = 'SUPER_SPLIT_SECRET_TOKEN_XYZ_987654'
  const wsTools = createWorkspaceTools({
    root: workspace,
    dataDir,
    jobId: 'job-split',
    mode: 'autonomous',
    readDedup: createReadDedupCache(),
    hooks: {
      signal: AbortSignal.timeout(10_000),
      onText() {},
      onActivity() {},
      onCheckpoint() {},
      approve: async () => true,
    },
    getSecrets: () => [splitSecret],
    onSideEffect() {},
  })
  const bashTool = wsTools.find(tool => tool.name === 'bash')!
  // Emit secret split across two separate stdout writes using node -e with flush delay.
  const p1 = splitSecret.slice(0, 15)
  const p2 = splitSecret.slice(15)
  const splitCmd = `node -e 'process.stdout.write(${JSON.stringify(p1)}); setTimeout(() => { process.stdout.write(${JSON.stringify(p2)} + "\\n"); for (let i = 0; i < 250; i++) console.log("pad-" + i + " " + "x".repeat(40)); }, 30);'`
  const splitRes = await bashTool.execute('b-split', { command: splitCmd }, AbortSignal.timeout(5000), undefined, {} as never)
  const splitText = (splitRes.content[0] as { text: string }).text
  assert.doesNotMatch(splitText, new RegExp(splitSecret), 'cross-chunk secret must be scrubbed from model-visible bash output')
  assert.match(splitText, /\[REDACTED\]/)
  const hintMatch = splitText.match(/\.dao-tmp\/(cmd-[a-zA-Z0-9_-]+-[0-9a-f]{8}\.log)/)
  assert.ok(hintMatch, 'bash spill log path must be present')
  assert.ok(existsSync(join(tmpDir, hintMatch[1]!)), 'just-written log must never be pruned even when older logs have future mtime')
  assert.ok(existsSync(join(tmpDir, 'cmd-user-custom.log')), 'non-Dao cmd-*.log must never be deleted by pruner')
  assert.doesNotMatch(readFileSync(join(tmpDir, hintMatch[1]!), 'utf8'), new RegExp(splitSecret))

  // 3. P1-08 & P2-12: ARIA tree scrubs 104-char secret BEFORE 80-char slice AND keeps adjacent equal table cells.
  const longSecret = 'VAULT_SECRET_' + 'S'.repeat(91)
  assert.equal(longSecret.length, 104)
  const ax = formatAxTree([
    { nodeId: '1', role: { value: 'RootWebArea' }, name: { value: 'Sheet' }, childIds: ['2', '3', '4'] },
    { nodeId: '2', role: { value: 'textbox' }, name: { value: '密钥' }, value: { value: longSecret }, backendDOMNodeId: 10 },
    { nodeId: '3', role: { value: 'cell' }, name: { value: '0' } },
    { nodeId: '4', role: { value: 'cell' }, name: { value: '0' } },
  ], 180, [longSecret])
  assert.doesNotMatch(ax.treeText, /VAULT_SECRET_/, 'long secret in AX value must be scrubbed BEFORE 80-char truncation')
  assert.match(ax.treeText, /\[REDACTED\]/)
  assert.equal((ax.treeText.match(/cell "0"/g) ?? []).length, 2, 'adjacent semantically distinct table cells must not be collapsed')

  // 4. P1-07 & P2-12: browser_open(includeSnapshot=true) drops snapshot on takeover or page navigation; browser_extract bounds huge titles & emojis cleanly.
  let humanControlActive = false
  let navChanged = false
  let clearedRefsCount = 0
  const fakeBrowser = {
    configured: () => true,
    open: async () => ({
      tabId: 'tab-1',
      url: 'https://example.com/a',
      title: 'Page A',
      sensitive: false,
      reused: false,
      reloaded: true,
      tabs: [{ id: 'tab-1', url: 'https://example.com/a', title: 'Page A', active: true }],
    }),
    screenshot: async () => {
      if (navChanged) humanControlActive = true
      return { base64: 'AA==', base64Png: 'AA==', mimeType: 'image/png' as const, tabId: 'tab-1', url: 'https://example.com/a', title: 'Page A' }
    },
    snapshot: async () => ({
      tabId: 'tab-1',
      url: 'https://example.com/b',
      title: 'Page B',
      treeText: 'B_SECRET_TREE',
      refs: [],
    }),
    clearTabRefs: () => { clearedRefsCount++ },
    extract: async () => ({
      tabId: 'tab-1',
      url: 'https://example.com/a',
      title: 'T'.repeat(50_000),
      text: `${'a'.repeat(4499)}🚀${'b'.repeat(100)}`,
    }),
    click: async () => ({ clicked: `@e1 (button "${longSecret}")`, tabId: 'tab-1' }),
    getRef: () => undefined,
    getTabInfo: () => ({ id: 'tab-1', url: 'https://example.com/a', title: 'Page A', active: true }),
    status: () => ({ currentUrl: 'https://example.com/a' }),
    getEphemeralSecrets: () => [longSecret],
    leaseTab: () => {},
  } as unknown as CdpBrowserManager
  const fakeInteractions = {
    isHumanControlActive: () => ({ active: humanControlActive, kind: humanControlActive ? 'takeover' as const : null }),
  } as unknown as BrowserInteractions

  const bTools = createBrowserTools({
    browser: fakeBrowser,
    interactions: fakeInteractions,
    secrets: secretsVault,
    getExecutionMode: () => 'autonomous',
    allowPrivateUrls: true,
  })({
    jobId: 'jb-1',
    workspaceRoot: workspace,
    dataDir,
    hooks: {
      signal: AbortSignal.timeout(5000),
      onText() {},
      onActivity() {},
      onCheckpoint() {},
      approve: async () => true,
    },
    onSideEffect() {},
    getSecrets: () => [longSecret],
  })

  // 4a. Navigation during screenshot (url changed A -> B): inline snapshot MUST be dropped and refs cleared!
  const openNavRes = await bTools.find(x => x.name === 'browser_open')!.execute('o1', { url: 'https://example.com/a', includeSnapshot: true }, AbortSignal.timeout(5000), undefined, {} as never)
  assert.doesNotMatch((openNavRes.content[0] as { text: string }).text, /B_SECRET_TREE/)
  assert.equal(clearedRefsCount, 1)

  // 4b. Takeover activates during screenshot: snapshot must NOT be included!
  navChanged = true
  const openTakeoverRes = await bTools.find(x => x.name === 'browser_open')!.execute('o2', { url: 'https://example.com/a', includeSnapshot: true }, AbortSignal.timeout(5000), undefined, {} as never)
  assert.doesNotMatch((openTakeoverRes.content[0] as { text: string }).text, /B_SECRET_TREE/)
  humanControlActive = false

  // 4c. browser_extract bounds huge 50k title and does not split emoji at char 4500.
  const extRes = await bTools.find(x => x.name === 'browser_extract')!.execute('e1', {}, AbortSignal.timeout(5000), undefined, {} as never)
  const extText = (extRes.content[0] as { text: string }).text
  assert.ok(extText.length < 6000, 'browser_extract must cap oversized titles too')
  const loneSurrogateRe = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  assert.equal(loneSurrogateRe.test(extText), false, 'browser_extract must not split surrogate pairs')
  assert.equal(loneSurrogateRe.test(sliceSafeChars('a🚀b', 2)), false)

  // 4d. browser_click scrubs returned label.
  const clickRes = await bTools.find(x => x.name === 'browser_click')!.execute('c1', { target: '@e1' }, AbortSignal.timeout(5000), undefined, {} as never)
  assert.doesNotMatch((clickRes.content[0] as { text: string }).text, /VAULT_SECRET_/)

  // 5. P2-13B: llmProxy localhost lease must NOT fool shouldAllowEmptyThinkingSignature for official Anthropic upstream.
  const anthRequests: Array<Record<string, unknown>> = []
  const anthServer = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    anthRequests.push(JSON.parse(raw) as Record<string, unknown>)
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    const idx = anthRequests.length
    if (idx === 1) {
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'p1', type: 'message', role: 'assistant', model: 'alias-model', content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 1 } } })}\n\n`)
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } })}\n\n`)
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'unsigned-official-thought' } })}\n\n`)
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`)
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } })}\n\n`)
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'first' } })}\n\n`)
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 1 })}\n\n`)
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } })}\n\n`)
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
      res.end()
      return
    }
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: 'p2', type: 'message', role: 'assistant', model: 'alias-model', content: [], stop_reason: null, usage: { input_tokens: 20, output_tokens: 1 } } })}\n\n`)
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`)
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'second' } })}\n\n`)
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`)
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 10 } })}\n\n`)
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
    res.end()
  })
  await new Promise<void>(done => anthServer.listen(0, '127.0.0.1', done))
  t.after(() => {
    anthServer.close()
    anthServer.closeAllConnections()
  })
  const anthAddr = anthServer.address()
  assert(anthAddr && typeof anthAddr !== 'string')

  const proxyAdapter = createPiAdapter({
    dataDir,
    apiKey: 'real-anth-key',
    baseUrl: 'https://api.anthropic.com',
    model: 'alias-model',
    api: 'anthropic-messages',
    memory,
    llmProxy: {
      issueLease: async () => ({ baseUrl: `http://127.0.0.1:${anthAddr.port}`, token: 'lease-tok', revoke() {} }),
      close: async () => {},
    },
  })
  const pHooks = {
    signal: AbortSignal.timeout(5000),
    onText() {},
    onActivity() {},
    onCheckpoint() {},
    approve: async () => false,
  }
  await proxyAdapter.run({ jobId: 'p-1', prompt: 'turn 1' }, pHooks)
  await proxyAdapter.run({ jobId: 'p-2', prompt: 'turn 2' }, pHooks)
  const turn2Msgs = anthRequests[1]?.messages as Array<{ role: string; content: Array<{ type: string; signature?: string }> }>
  const assistantTurn1 = turn2Msgs.find(m => m.role === 'assistant')
  assert.ok(assistantTurn1)
  assert.equal(
    assistantTurn1.content.some(b => b.type === 'thinking' && b.signature === ''),
    false,
    'official api.anthropic.com behind localhost llmProxy must NOT emit empty-signature thinking blocks',
  )

  // 6. P1-05: Private locality marker is persisted BEFORE commit & even when compaction indexing throws,
  //    so a subsequent external provider run isolates private history cleanly.
  const privDir = mkdtempSync(join(tmpdir(), 'dao-audit-p105-'))
  mkdirSync(join(privDir, 'workspace'), { recursive: true })
  const privDb = openDatabase(privDir)
  const realPrivMem = createMemoryStore(privDb, privDir)
  const throwingMem = {
    ...realPrivMem,
    recordNativeCompaction() {
      throw new Error('simulated FTS index write failure')
    },
  }
  const privBodies: string[] = []
  const privServer = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    privBodies.push(raw)
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ id: 'pv1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { role: 'assistant', content: 'PRIVATE_DATA_MARKER_555' }, finish_reason: null }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ id: 'pv1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 } })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  await new Promise<void>(done => privServer.listen(0, '127.0.0.1', done))
  t.after(() => {
    privDb.close()
    privServer.close()
    privServer.closeAllConnections()
    rmSync(privDir, { recursive: true, force: true })
  })
  const privAddr = privServer.address()
  assert(privAddr && typeof privAddr !== 'string')

  let currentLocality: 'private' | 'external' = 'private'
  const privAdapter = createPiAdapter({
    dataDir: privDir,
    memory: throwingMem,
    logError() {},
    resolveProviders: () => [{
      id: currentLocality === 'private' ? 'p-priv' : 'p-ext',
      name: currentLocality,
      apiKey: 'k',
      baseUrl: `http://127.0.0.1:${privAddr.port}/v1`,
      model: 'local-m',
      api: 'openai-completions',
      authType: 'api_key',
      oauthProvider: null,
      oauthCredential: null,
      roles: ['primary', 'fast', 'vision'],
      locality: currentLocality,
      priority: 0,
    }],
  })
  await privAdapter.run({ jobId: 'priv-1', prompt: '机密项目代号 TOPSECRET_888' }, pHooks)
  assert.equal(readFileSync(join(privDir, 'sessions', 'main.locality'), 'utf8').trim(), 'private')
  currentLocality = 'external'
  await privAdapter.run({ jobId: 'ext-2', prompt: '外部问题' }, pHooks)
  assert.doesNotMatch(privBodies[1]!, /TOPSECRET_888|PRIVATE_DATA_MARKER_555/, 'external provider must never receive private session history')
})

function makeNoisyPng(width: number, height: number): Buffer {
  // Pure-Node PNG encoder generating a high-entropy RGB image that exceeds the 360 KB read cap.
  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (buf: Buffer) => {
    let c = 0xffffffff
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const tag = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(Buffer.concat([tag, data])), 0)
    return Buffer.concat([len, tag, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const stride = 1 + width * 3
  const raw = Buffer.alloc(stride * height)
  let seed = 0x12345678
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride
    raw[rowOff] = 0
    for (let x = 0; x < width; x++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      const px = rowOff + 1 + x * 3
      raw[px] = (seed >>> 16) & 0xff
      raw[px + 1] = ((seed >>> 8) ^ y) & 0xff
      raw[px + 2] = (seed ^ x) & 0xff
    }
  }
  const idat = deflateSync(raw, { level: 1 })
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

test('Token efficiency round 2: frozen system addendum preserves Prompt Cache across cron memory_save, read compresses tall PNGs, compaction & convergence guard tuned', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-token-r2-'))
  const workspace = join(dataDir, 'workspace')
  mkdirSync(workspace, { recursive: true })
  const db = openDatabase(dataDir)
  const memory = createMemoryStore(db, dataDir)
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  // 1. Seed initial memory and run multi-turn Anthropic mock verifying byte-identical system prompt
  //    even after background cron memory_save + workspace checkpoint, and immediate refresh on forgetMemory.
  memory.saveMemory({ slug: 'mem-initial', category: 'user', content: '初始偏好：保留严谨风格' })
  const recordedRequests: Array<{ system?: unknown; messages?: Array<{ role: string; content: unknown }> }> = []
  const anthServer = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    recordedRequests.push(JSON.parse(raw) as { system?: unknown; messages?: Array<{ role: string; content: unknown }> })
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const idx = recordedRequests.length
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: `m${idx}`, type: 'message', role: 'assistant', model: 'deepseek-v4.1-flash', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1, cache_read_input_tokens: idx > 1 ? 95 : 0 } } })}\n\n`)
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })}\n\n`)
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: `回复-${idx}` } })}\n\n`)
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`)
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } })}\n\n`)
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`)
    res.end()
  })
  await new Promise<void>(done => anthServer.listen(0, '127.0.0.1', done))
  t.after(() => {
    anthServer.close()
    anthServer.closeAllConnections()
  })
  const addr = anthServer.address()
  assert(addr && typeof addr !== 'string')

  const adapter = createPiAdapter({
    dataDir,
    apiKey: 'k-test',
    baseUrl: `http://127.0.0.1:${addr.port}`,
    model: 'deepseek-v4.1-flash',
    api: 'anthropic-messages',
    memory,
  })
  const hooks = {
    signal: AbortSignal.timeout(5000),
    onText() {},
    onActivity() {},
    onCheckpoint() {},
    approve: async () => true,
  }

  // Turn 1: establishes baseline system prompt with mem-initial
  await adapter.run({ jobId: 'r2-1', prompt: '第一轮问题' }, hooks)
  const sys1 = JSON.stringify(recordedRequests[0]?.system)
  assert.match(sys1, /mem-initial/)

  // Background cron adds a new project memory + pending workspace checkpoint
  memory.saveMemory({ slug: 'cron-guobu-post', category: 'project', content: '22:04 已发布国补汽车细则原创帖' })
  memory.recordWorkspaceCheckpoint('2026-12-29T14:10:00Z 已写入 make_xhs_guobu.py')

  // Turn 2: system prompt MUST stay byte-identical (Prompt Cache intact!), while delta memory & checkpoint ride on user turn tail
  await adapter.run({ jobId: 'r2-2', prompt: '第二轮问题' }, hooks)
  const sys2 = JSON.stringify(recordedRequests[1]?.system)
  assert.equal(sys2, sys1, 'additive memory_save and pending checkpoints MUST NOT mutate the cached leading system prompt')
  const turn2LastUser = JSON.stringify(recordedRequests[1]?.messages?.at(-1))
  assert.match(turn2LastUser, /本会话开始后新增的长期记忆/)
  assert.match(turn2LastUser, /cron-guobu-post/)
  assert.match(turn2LastUser, /未完成回复前已落盘的工作区修改/)
  assert.match(turn2LastUser, /make_xhs_guobu\.py/)

  // Turn 3: no new memory -> system prompt STILL identical, and cron-guobu-post is NOT duplicated in user message
  await adapter.run({ jobId: 'r2-3', prompt: '第三轮问题' }, hooks)
  const sys3 = JSON.stringify(recordedRequests[2]?.system)
  assert.equal(sys3, sys1)
  const turn3LastUser = JSON.stringify(recordedRequests[2]?.messages?.at(-1))
  assert.doesNotMatch(turn3LastUser, /cron-guobu-post/, 'already surfaced memory delta must not repeat on subsequent turns')

  // Turn 4: forgetMemory MUST unfreeze & immediately purge the forgotten fact from the system prompt
  assert.equal(memory.forgetMemory('mem-initial'), true)
  await adapter.run({ jobId: 'r2-4', prompt: '第四轮问题' }, hooks)
  const sys4 = JSON.stringify(recordedRequests[3]?.system)
  assert.doesNotMatch(sys4, /mem-initial/, 'forgotten memory MUST unfreeze and refresh system prompt immediately')
  assert.match(sys4, /cron-guobu-post/, 'refreshed system prompt now absorbs previously added active memories')

  // Direct unit check on resolveSessionMemoryAppendix with non-existent session
  const freshRes = resolveSessionMemoryAppendix({
    sessionPath: join(dataDir, 'sessions', 'does-not-exist.jsonl'),
    sessionsDir: join(dataDir, 'sessions'),
    isScheduled: false,
    isolatedPrivateHistory: false,
    freshCoreAppendix: ['line-a'],
  })
  assert.deepEqual(freshRes.appendPrompt, ['line-a'])
  assert.equal(freshRes.frozeSystemAddendum, false)

  // 2. Oversized PNG read compression + multi-image hint + readDedup still hits on raw SHA-256
  const bigPng = makeNoisyPng(240, 2100)
  assert.ok(bigPng.byteLength > 400 * 1024 && bigPng.byteLength < 1800 * 1024, `expected noisy PNG between 400 KB and 1.8 MB, got ${bigPng.byteLength}`)
  const compressed = await compressImageBufferForModel(bigPng, 'image/png')
  assert.equal(compressed.wasResized, true)
  assert.ok(compressed.data.length <= DEFAULT_READ_IMAGE_MAX_BASE64_BYTES, `expected compressed base64 <= ${DEFAULT_READ_IMAGE_MAX_BASE64_BYTES}, got ${compressed.data.length}`)
  assert.match(compressed.dimensionNote ?? '', /240x2100/)

  writeFileSync(join(workspace, 'tall.png'), bigPng)
  for (let i = 1; i <= 3; i++) {
    writeFileSync(join(workspace, `small-${i}.png`), makeNoisyPng(40 + i, 40))
  }
  const readDedup = createReadDedupCache()
  const wsTools = createWorkspaceTools({
    root: workspace,
    dataDir,
    jobId: 'img-job',
    mode: 'autonomous',
    readDedup,
    hooks,
    getSecrets: () => [],
    onSideEffect() {},
  })
  const readTool = wsTools.find(tool => tool.name === 'read')!
  const rImg1 = await readTool.execute('img-1', { path: 'tall.png' }, hooks.signal, undefined, {} as never)
  const imgBlock1 = rImg1.content.find(c => c.type === 'image') as { type: 'image'; data: string; mimeType: string } | undefined
  assert.ok(imgBlock1)
  assert.ok(imgBlock1.data.length <= DEFAULT_READ_IMAGE_MAX_BASE64_BYTES)

  // Second read of identical tall.png still deduplicates cleanly via raw SHA-256
  const rImg1Dup = await readTool.execute('img-1-dup', { path: 'tall.png' }, hooks.signal, undefined, {} as never)
  assert.equal(rImg1Dup.content.some(c => c.type === 'image'), false)
  assert.match((rImg1Dup.content[0] as { text: string }).text, /无需重复读取/)

  // Reading 3 more distinct images (total 4) surfaces the multi-image budget hint
  await readTool.execute('img-2', { path: 'small-1.png' }, hooks.signal, undefined, {} as never)
  await readTool.execute('img-3', { path: 'small-2.png' }, hooks.signal, undefined, {} as never)
  const rImg4 = await readTool.execute('img-4', { path: 'small-3.png' }, hooks.signal, undefined, {} as never)
  assert.match((rImg4.content[0] as { text: string }).text, /已读取 4 张图片/)

  // 3. trimOversizedMainSessionFile strips BOTH old user AND old toolResult images when oversized
  const trimDir = join(dataDir, 'trim-tool-imgs')
  mkdirSync(trimDir, { recursive: true })
  const bigPath = join(trimDir, 'main.jsonl')
  const sm = SessionManager.open(bigPath, trimDir, '/workspace')
  sm.appendMessage({ role: 'user', content: 'turn 1', timestamp: 1 })
  sm.appendMessage({
    role: 'toolResult',
    toolCallId: 'tc-1',
    toolName: 'read',
    content: [
      { type: 'text', text: 'Read image file tall.png' },
      { type: 'image', data: 'B'.repeat(4000), mimeType: 'image/jpeg' },
    ],
    isError: false,
    timestamp: 2,
  })
  sm.appendMessage({ role: 'user', content: 'turn 2', timestamp: 3 })
  sm.appendMessage({ role: 'user', content: 'turn 3', timestamp: 4 })
  assert.equal(trimOversizedMainSessionFile(bigPath, trimDir, 2048), true)
  const trimmedText = readFileSync(bigPath, 'utf8')
  assert.doesNotMatch(trimmedText, /B{200}/, 'old toolResult base64 image must be archived when main.jsonl exceeds maxBytes')
  assert.match(trimmedText, /历史工具读取的图片已归档/)

  // 4. Compaction budget tuning scales cleanly by model contextWindow
  assert.deepEqual(resolveCompactionSettings(200_000), { enabled: true, reserveTokens: 40_000, keepRecentTokens: 10_000 })
  const smallComp = resolveCompactionSettings(65_536)
  assert.equal(smallComp.enabled, true)
  assert.ok(smallComp.reserveTokens >= 12_000 && smallComp.reserveTokens <= 20_000)
  assert.ok(smallComp.keepRecentTokens >= 6_000 && smallComp.keepRecentTokens <= 10_000)

  // 5. Convergence guard fires browser inspection thrashing + unconditional 30/55 round checkpoints
  const guard = createConvergenceGuard()
  let browserNudge: string | null = null
  for (let i = 1; i <= 16; i++) {
    guard.noteAssistantToolRound()
    const tool = i % 2 === 0 ? 'browser_snapshot' : 'browser_click'
    const n = guard.inspectToolResult(tool, { step: i }, `res-${i}`)
    if (n && /浏览器页面探测/.test(n)) browserNudge = n
  }
  assert.ok(browserNudge, 'alternating browser_click / browser_snapshot thrashing must trigger nudge after round 14')

  let nudge30: string | null = null
  let nudge55: string | null = null
  for (let i = 17; i <= 56; i++) {
    guard.noteAssistantToolRound()
    const n = guard.inspectToolResult('bash', { cmd: `echo ${i}` }, `out-${i}`)
    if (n && /30 轮/.test(n)) nudge30 = n
    if (n && /55 轮/.test(n)) nudge55 = n
  }
  assert.ok(nudge30, 'unconditional checkpoint nudge must fire at round 30')
  assert.ok(nudge55, 'unconditional checkpoint nudge must fire at round 55')
})
