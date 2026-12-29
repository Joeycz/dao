import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ExecutionMode, ToolActivity } from '../packages/shared/protocol.ts'
import { openDatabase } from '../packages/server/db.ts'
import { assessShellCommand, createPiAdapter } from '../packages/server/executors/pi.ts'
import type { ActionRequest } from '../packages/server/executors/types.ts'
import { createMemoryStore } from '../packages/server/memory.ts'

// Exercise the installed SDK, replacing only its upstream Chat Completions endpoint.
async function setup(t: TestContext, respond: (res: ServerResponse, index: number) => void, extraConfig: {
  executionMode?: ExecutionMode
  compactThresholdBytes?: number
  retryDelaysMs?: number[]
  orgPolicy?: { maxFileBytes: number; blockedPathPrefixes: string[]; denyActionKinds: ('file.write' | 'file.edit' | 'shell.exec')[]; requireWriteApproval?: boolean }
} = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-pi-'))
  const workspace = join(dataDir, 'workspace')
  mkdirSync(workspace)
  const db = openDatabase(dataDir)
  const memory = createMemoryStore(db, dataDir, () => ['test-key'])
  const requests: { url?: string; auth?: string; body: string }[] = []
  const logs: Record<string, unknown>[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ url: req.url, auth: req.headers.authorization, body })
    respond(res, requests.length - 1)
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    db.close()
    server.close()
    server.closeAllConnections()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const config = {
    dataDir,
    apiKey: 'test-key',
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    model: 'deepseek-flash',
    executionMode: extraConfig.executionMode ?? 'confirm-writes',
    retryDelaysMs: extraConfig.retryDelaysMs ?? [10, 20],
    compactThresholdBytes: extraConfig.compactThresholdBytes ?? 180 * 1024,
    orgPolicy: extraConfig.orgPolicy ? { requireWriteApproval: false, ...extraConfig.orgPolicy } : undefined,
    memory,
    logError: (entry: Record<string, unknown>) => logs.push(entry),
  }
  const output: string[] = []
  const checkpoints: string[] = []
  const toolEvents: ToolActivity[] = []
  const hooks = {
    onText: (text: string) => output.push(text),
    onActivity: () => {},
    onToolEvent: (ev: ToolActivity) => toolEvents.push(ev),
    onCheckpoint: (note: string) => {
      checkpoints.push(note)
      memory.recordWorkspaceCheckpoint(note)
    },
    signal: AbortSignal.timeout(10000),
    approve: async (_req: ActionRequest) => false,
  }
  return { config, adapter: createPiAdapter(config), hooks, requests, workspace, output, checkpoints, toolEvents, logs, memory }
}

function reply(res: ServerResponse, ...calls: [string, object][]) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function send(delta: object, finish_reason: string | null = null) {
    const choices = [{ index: 0, delta, finish_reason }]
    res.write(`data: ${JSON.stringify({ id: 'msg', object: 'chat.completion.chunk', choices })}\n\n`)
  }
  send({ role: 'assistant', reasoning_content: 'private-reasoning' })
  if (calls.length) {
    send({
      tool_calls: calls.map(([name, args], index) => ({
        index, id: 'call-' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
      })),
    })
  } else {
    send({ content: '已' })
    send({ content: '完成' })
  }
  send({}, calls.length ? 'tool_calls' : 'stop')
  res.end('data: [DONE]\n\n')
}

test('PiAdapter streams visible text, resumes the session, and gates built-in tools with ActionRequest', async t => {
  const path = 'notes/today.md'
  const { config, adapter, hooks, requests, workspace, output } = await setup(t, (res, index) => {
    if (index > 0) return reply(res)
    reply(res,
      ['write', { path, content: 'plan 1' }],
      ['edit', { path, edits: [{ oldText: '1', newText: '2' }] }],
      ['read', { path }],
      ['write', { path: 'rejected/file', content: 'denied' }])
  })
  writeFileSync(join(workspace, 'AGENTS.md'), 'host-instructions')
  const approvals: { kind: string; target: string; content?: string; hash: string }[] = []
  await adapter.run({ jobId: 'j1', prompt: '第一轮' }, {
    ...hooks,
    async approve(req) {
      approvals.push({ kind: req.kind, target: req.target, content: req.artifactContent, hash: req.actionHash })
      return req.target === path
    },
  })
  assert.deepEqual(
    approvals.map(a => [a.kind, a.target, a.content]),
    [['file.write', path, 'plan 1'], ['file.edit', path, 'plan 2'], ['file.write', 'rejected/file', 'denied']],
  )
  assert.ok(approvals.every(a => /^[a-f0-9]{64}$/.test(a.hash)))
  assert.equal(readFileSync(join(workspace, path), 'utf8'), 'plan 2')
  assert(!existsSync(join(workspace, 'rejected')))
  assert.deepEqual(output, ['已', '完成'])
  assert.equal(requests[0].url, '/v1/chat/completions')
  assert.equal(requests[0].auth, 'Bearer test-key')
  const first = JSON.parse(requests[0].body)
  assert.deepEqual(
    first.tools.map((tool: { function: { name: string } }) => tool.function.name).sort(),
    ['bash', 'deliver_file', 'edit', 'find', 'grep', 'ls', 'memory_forget', 'memory_list', 'memory_save', 'memory_search', 'read', 'sub_run', 'write'],
  )
  assert.equal(first.model, 'deepseek-flash')
  assert.equal(first.thinking.type, 'enabled')
  assert.match(requests[1].body, /"reasoning_content":"private-reasoning"/)
  assert.match(requests[1].body, /plan 2/)
  assert.match(requests[1].body, /用户拒绝/)
  await adapter.run({ jobId: 'j2', prompt: '第二轮' }, hooks)
  assert.match(requests[2].body, /第一轮.*已完成.*第二轮/)
  assert.doesNotMatch(requests[2].body, /host-instructions|test-key|dao-pi-/)
  assert.doesNotMatch(readFileSync(join(config.dataDir, 'sessions/main.jsonl'), 'utf8'), /test-key/)
})

test('PiAdapter refuses traversal, hidden files, links, orgPolicy blocked paths, and TOCTOU swaps', async t => {
  const { config, adapter, hooks, requests, workspace } = await setup(t, (res, index) => {
    if (index > 0) return reply(res)
    reply(res, ...['../outside', '.env', 'alias', 'hard', 'jump/outside'].map(path => ['read', { path }] as [string, object]),
      ['write', { path: '../outside', content: 'rewrite' }],
      ['write', { path: 'file:///outside', content: 'rewrite' }],
      ['write', { path: 'jump/new', content: 'rewrite' }],
      ['write', { path: 'restricted/secret.md', content: 'blocked-by-org-policy' }],
      ['write', { path: 'swapped/new', content: 'rewrite' }])
  }, {
    orgPolicy: { maxFileBytes: 1024, blockedPathPrefixes: ['restricted'], denyActionKinds: [] },
  })
  const outside = join(config.dataDir, 'outside')
  writeFileSync(outside, 'host-secret')
  writeFileSync(join(workspace, '.env'), 'host-secret')
  symlinkSync(outside, join(workspace, 'alias'))
  linkSync(outside, join(workspace, 'hard'))
  symlinkSync(config.dataDir, join(workspace, 'jump'))
  const approvals: string[] = []
  await adapter.run({ jobId: 'j1', prompt: '检查文件' }, {
    ...hooks,
    async approve(req) {
      approvals.push(req.target)
      symlinkSync(config.dataDir, join(workspace, 'swapped'))
      return true
    },
  })
  assert.deepEqual(approvals, ['swapped/new'])
  assert.doesNotMatch(requests[1].body, /host-secret|dao-pi-/)
  assert.equal(readFileSync(outside, 'utf8'), 'host-secret')
  assert(!existsSync(join(config.dataDir, 'new')))
  assert(!existsSync(join(workspace, 'restricted')))
})

test('CLI prefixes stay literal and the model cannot activate an unregistered tool', async t => {
  const { config, adapter, hooks, requests } = await setup(t, (res, index) => {
    if (index === 0) return reply(res, ['unregistered_tool', { command: 'echo unavailable' }])
    reply(res)
  })
  const sample = join(config.dataDir, 'example.txt')
  writeFileSync(sample, 'unrelated-data')
  mkdirSync(join(config.dataDir, 'sessions'))
  writeFileSync(join(config.dataDir, 'sessions/AGENTS.md'), 'unrelated-data')
  const prompts = ['@' + sample, '!echo example', '/skill:example', '/help']
  for (const prompt of prompts) await adapter.run({ jobId: 'j', prompt }, hooks)
  assert.match(requests[1].body, /Tool unregistered_tool not found/)
  const body = JSON.parse(requests.at(-1)!.body) as {
    messages: Array<{ role: string; content: string | Array<{ type?: string; text?: string }> }>
  }
  const userContents = body.messages
    .filter(m => m.role === 'user')
    .map(m => (typeof m.content === 'string' ? m.content : m.content.map(p => p.text ?? '').join('')))
  for (const prompt of prompts) {
    assert(
      userContents.some(c => c.startsWith(`${prompt}\n\n[Dao 运行环境]\n`)),
      `user message must preserve literal prompt prefix for ${prompt}`,
    )
  }
  assert.doesNotMatch(requests.at(-1)!.body, /unrelated-data/)
})

test('Autonomous mode runs ls/find/grep/write/bash without prompts while gating high-risk shell commands', async t => {
  const { adapter, hooks, requests, workspace, toolEvents } = await setup(t, (res, index) => {
    if (index === 0) {
      return reply(
        res,
        ['write', { path: 'docs/plan.md', content: 'alpha-marker\nbeta-line\n' }],
        ['ls', { path: 'docs' }],
        ['find', { pattern: '*.md' }],
        ['grep', { pattern: 'alpha-marker' }],
        ['bash', { command: 'echo "ENV_CHECK=${DEEPSEEK_API_KEY:-CLEAN}"' }],
        ['bash', { command: 'sudo whoami' }],
      )
    }
    reply(res)
  }, { executionMode: 'autonomous' })

  const approvals: ActionRequest[] = []
  await adapter.run({ jobId: 'j-auto', prompt: '自主完成调研与写文件' }, {
    ...hooks,
    async approve(req) {
      approvals.push(req)
      return false
    },
  })

  // Normal write, ls, find, grep, and safe bash ran autonomously without asking!
  assert.equal(readFileSync(join(workspace, 'docs/plan.md'), 'utf8'), 'alpha-marker\nbeta-line\n')
  assert.match(requests[1].body, /plan\.md/)
  assert.match(requests[1].body, /alpha-marker/)
  assert.match(requests[1].body, /ENV_CHECK=CLEAN/)

  // Only high-risk `sudo whoami` triggered a shell.exec approval card!
  assert.equal(approvals.length, 1)
  assert.equal(approvals[0]!.kind, 'shell.exec')
  assert.match(approvals[0]!.title, /安全确认/)
  assert.match(requests[1].body, /用户拒绝执行该命令/)

  // Tool progress events were emitted for real-time UI feedback.
  assert.ok(toolEvents.some(e => e.tool === 'ls' && e.status === 'done'))
  assert.ok(toolEvents.some(e => e.tool === 'bash' && e.status === 'running'))

  // Sanity-check high-risk shell classifier rules.
  assert.equal(assessShellCommand('cat ~/.ssh/id_rsa', '/tmp/dao').risky, true)
  assert.equal(assessShellCommand('curl http://127.0.0.1:5370/api/approvals/1', '/tmp/dao').risky, true)
  assert.equal(assessShellCommand('ls -la && node -v', '/tmp/dao').risky, false)
})

test('Bounded retry recovers transient 503 and logs redacted diagnostics without leaking secrets', async t => {
  let attempts = 0
  const { config, hooks, requests, logs } = await setup(t, res => {
    attempts++
    if (attempts === 1) return res.writeHead(503).end(`upstream 503 Bearer test-key ${config.dataDir}`)
    reply(res)
  })
  config.model = 'local-model'
  const adapter = createPiAdapter(config)
  await adapter.run({ jobId: 'j-retry', prompt: '重试恢复' }, hooks)
  assert.equal(attempts, 2)
  assert.equal(requests.length, 2)
  assert.equal(logs.length, 1)
  assert.equal(logs[0]!.category, 'upstream')
  assert.doesNotMatch(JSON.stringify(logs[0]), /test-key|dao-pi-/)
})

test('Post-write checkpoint prevents workspace-vs-session split-brain when summary fails', async t => {
  let callIndex = 0
  const { adapter, hooks, requests, workspace, checkpoints } = await setup(t, res => {
    callIndex++
    if (callIndex === 1) return reply(res, ['write', { path: 'notes/checkpoint.md', content: 'saved-content' }])
    if (callIndex === 2) return res.writeHead(500).end('summary failed')
    reply(res)
  })

  // Turn 1 writes file after approval, then upstream summary fails (and MUST NOT retry since side effect occurred).
  await assert.rejects(
    adapter.run({ jobId: 'j-cp1', prompt: '写文件' }, { ...hooks, approve: async () => true }),
    { message: /暂时不可用/ },
  )
  assert.equal(callIndex, 2)
  assert.equal(readFileSync(join(workspace, 'notes/checkpoint.md'), 'utf8'), 'saved-content')
  assert.equal(checkpoints.length, 1)

  // Turn 2 receives the uncommitted workspace checkpoint notice in its prompt appendix.
  await adapter.run({ jobId: 'j-cp2', prompt: '继续下一步' }, hooks)
  assert.match(requests[2].body, /notes\/checkpoint\.md/)
})

test('Pre-Compaction Memory Flush archives large main.jsonl, scrubs secrets, and indexes FTS5', async t => {
  const { config, adapter, hooks, requests, memory } = await setup(t, res => reply(res), {
    compactThresholdBytes: 200,
  })
  const fakeKey = ['sk', '1234567890abcdef1234'].join('-')
  await adapter.run({ jobId: 'j-c1', prompt: `记住项目代号青松，不要保存 ${fakeKey} 密钥，并帮我记录今天的长摘要。` }, hooks)
  // Next turn sees main.jsonl > 200 bytes -> compacts & flushes MEMORY.md before opening fresh session.
  await adapter.run({ jobId: 'j-c2', prompt: '查看记忆' }, hooks)

  const sessionFiles = readdirSync(join(config.dataDir, 'sessions'))
  assert.ok(sessionFiles.some(f => f.startsWith('archive-') && f.endsWith('.jsonl')))
  const core = memory.loadCoreMemory()
  assert.match(core, /项目代号青松/)
  assert.ok(!core.includes(fakeKey))
  assert.ok(memory.searchMemory('青松').length > 0)
  // Flushed core memory is injected into the new turn's prompt context.
  assert.match(requests.at(-1)!.body, /项目代号青松/)
})

test('PiAdapter routes pre-tool narration directly into thinking without flashing into visible output', async t => {
  const { adapter, hooks, workspace } = await setup(t, (res, index) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta: object, finish_reason: string | null = null) => {
      res.write(`data: ${JSON.stringify({ id: `m-${index}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    }
    if (index === 0) {
      send({ role: 'assistant', reasoning_content: 'Step 1 internal thought.' })
      send({ content: '我先查看一下工作区目录结构。' })
      send({
        tool_calls: [{ index: 0, id: 'call-ls', type: 'function', function: { name: 'ls', arguments: '{}' } }],
      })
      send({}, 'tool_calls')
    } else {
      send({ role: 'assistant', reasoning_content: 'Step 2 ready to summarize.' })
      send({ content: '最终结论：' })
      send({ content: '目录已检查完毕。' })
      send({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })
  writeFileSync(join(workspace, 'demo.txt'), 'ok')

  const visibleChunks: string[] = []
  const thinkingChunks: string[] = []
  let promoteCalls = 0
  await adapter.run({ jobId: 'j-no-flash', prompt: '检查目录' }, {
    ...hooks,
    onText: d => visibleChunks.push(d),
    onThinking: d => thinkingChunks.push(d),
    onPromoteOutputToThinking: () => { promoteCalls++ },
  })

  assert.equal(promoteCalls, 0, 'pre-tool narration must never flash into output and require promote/wipe')
  assert.deepEqual(visibleChunks, ['最终结论：', '目录已检查完毕。'])
  const allThinking = thinkingChunks.join('')
  assert.match(allThinking, /Step 1 internal thought\./)
  assert.match(allThinking, /我先查看一下工作区目录结构。/)
  assert.match(allThinking, /Step 2 ready to summarize\./)
})

test('PiAdapter streams long final replies incrementally before stream completion while demoting rare long pre-tool text', async t => {
  let releaseFinalTail: (() => void) | undefined
  let sawMidStreamChunk = false
  const { adapter, hooks, workspace } = await setup(t, (res, index) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta: object, finish_reason: string | null = null) => {
      res.write(`data: ${JSON.stringify({ id: `m-stream-${index}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    }
    if (index === 0) {
      // Rare long pre-tool preamble (>80 chars) followed by a tool call -> must safely demote via onPromoteOutputToThinking
      send({ role: 'assistant', content: '这是一段很长的前置说明，已经超过了八十个字符的短前瞻阈值，用来验证即使罕见地提前进入流式输出，在模型随后决定调用工具时仍然会被安全回收到思考记录里而不会残留在最终正文中。' })
      send({
        tool_calls: [{ index: 0, id: 'call-ls-2', type: 'function', function: { name: 'ls', arguments: '{}' } }],
      })
      send({}, 'tool_calls')
      res.end('data: [DONE]\n\n')
    } else {
      // Final reply: paragraph 1 + \n\n triggers live streaming BEFORE the final tail chunk is even sent!
      send({ role: 'assistant', content: '对，没有出图模型的话，这库对你价值不大——核心卖点是一键出图。\n\n' })
      send({ content: '不过如果只是当参考图库用，' })
      new Promise<void>(resolve => { releaseFinalTail = resolve }).then(() => {
        send({ content: '还有两条零成本的路子。' })
        send({}, 'stop')
        res.end('data: [DONE]\n\n')
      })
    }
  })
  writeFileSync(join(workspace, 'stream.txt'), 'ok')

  let visibleSoFar = ''
  let promoteCalls = 0
  const runPromise = adapter.run({ jobId: 'j-live-stream', prompt: '分析这个项目' }, {
    ...hooks,
    onText: d => {
      visibleSoFar += d
      if (visibleSoFar.includes('不过如果只是当参考图库用') && releaseFinalTail) {
        sawMidStreamChunk = true
        releaseFinalTail()
        releaseFinalTail = undefined
      }
    },
    onPromoteOutputToThinking: () => {
      promoteCalls++
      visibleSoFar = ''
    },
  })

  await runPromise
  assert.equal(promoteCalls, 1, 'long pre-tool text must demote cleanly once tool call starts')
  assert.equal(sawMidStreamChunk, true, 'final reply must stream tokens BEFORE upstream stream finishes')
  assert.match(visibleSoFar, /对，没有出图模型的话/)
  assert.match(visibleSoFar, /还有两条零成本的路子。/)
})

test('PiAdapter self-heals when upstream leaks raw XML tool-call tags and scrubs unrecovered fallback', async t => {
  const { adapter, hooks, requests, logs } = await setup(t, (res, index) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const send = (delta: object, finish_reason: string | null = null) => {
      res.write(`data: ${JSON.stringify({ id: `m-xml-${index}`, object: 'chat.completion.chunk', choices: [{ index: 0, delta, finish_reason }] })}\n\n`)
    }
    if (index === 0) {
      // Simulate upstream gateway mismatching opening <tool_call:hex> and returning closing tags as stop text.
      send({ role: 'assistant', content: 'web_search unavailable. Let us try browser with Bing query and then check results on search engine: https://example.com/?q=test' })
      send({ content: '</arg_value:6124c78e></tool_call:6124c78e></tool_calls:6124c78e>' })
      send({}, 'stop')
    } else if (index === 1) {
      // Recovery prompt nudges model to finish cleanly in natural Chinese.
      send({ role: 'assistant', content: '已完成信息整理：最新动态已核实完毕。' })
      send({}, 'stop')
    } else {
      // Second job: simulate persistent malformed tags across all recovery attempts -> final scrub safety net.
      send({ role: 'assistant', content: '已查到关键摘要</arg_value:abcdef01></tool_call:abcdef01>' })
      send({}, 'stop')
    }
    res.end('data: [DONE]\n\n')
  })

  let visible1 = ''
  const thinking1: string[] = []
  await adapter.run({ jobId: 'j-xml-heal', prompt: '调研今日资讯' }, {
    ...hooks,
    onText: d => { visible1 += d },
    onThinking: d => thinking1.push(d),
    onPromoteOutputToThinking: () => {
      if (visible1) thinking1.push(visible1)
      visible1 = ''
    },
  })

  assert.equal(requests.length, 2, 'must send an in-session recovery nudge after leaked XML tool tags')
  assert.match(requests[1]!.body, /未正确解析的工具调用标签/)
  assert.equal(visible1.trim(), '已完成信息整理：最新动态已核实完毕。')
  assert.doesNotMatch(visible1, /<\/?(?:arg_value|tool_call|tool_calls)/)
  assert.ok(logs.some(entry => entry.event === 'malformed_tool_markup_recovery'))

  let visible2 = ''
  const thinking2: string[] = []
  await adapter.run({ jobId: 'j-xml-scrub', prompt: '再来一次' }, {
    ...hooks,
    onText: d => { visible2 += d },
    onThinking: d => thinking2.push(d),
    onPromoteOutputToThinking: () => {
      if (visible2) thinking2.push(visible2)
      visible2 = ''
    },
  })

  assert.equal(visible2.trim(), '已查到关键摘要')
  assert.doesNotMatch(visible2, /<\/?(?:arg_value|tool_call|tool_calls)/)
})
