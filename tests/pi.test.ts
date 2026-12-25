import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { runPi } from '../packages/server/pi.ts'

// Exercise the installed SDK, replacing only its upstream Chat Completions endpoint.
async function setup(t: TestContext, respond: (res: ServerResponse, index: number) => void) {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-pi-'))
  const workspace = join(dataDir, 'workspace')
  mkdirSync(workspace)
  const requests: { url?: string; auth?: string; body: string }[] = []
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push({ url: req.url, auth: req.headers.authorization, body })
    respond(res, requests.length - 1)
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  t.after(() => {
    server.close()
    server.closeAllConnections()
    rmSync(dataDir, { recursive: true, force: true })
  })
  const address = server.address()
  assert(address && typeof address !== 'string')
  const config = { dataDir, apiKey: 'test-key', baseUrl: `http://127.0.0.1:${address.port}/v1`, model: 'deepseek-flash' }
  const output: string[] = []
  const hooks = { onText: (text: string) => output.push(text), signal: AbortSignal.timeout(10000), approve: async () => false }
  return { config, hooks, requests, workspace, output }
}

function reply(res: ServerResponse, ...calls: [string, object][]) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  function send(delta: object, finish_reason: string | null = null) {
    const choices = [{ index: 0, delta, finish_reason }]
    res.write(`data: ${JSON.stringify({ id: 'msg', object: 'chat.completion.chunk', choices })}\n\n`)
  }
  send({ role: 'assistant', reasoning_content: 'private-reasoning' })
  if (calls.length) {
    send({ tool_calls: calls.map(([name, args], index) => ({
      index, id: 'call-' + index, type: 'function', function: { name, arguments: JSON.stringify(args) },
    })) })
  } else {
    send({ content: '已' })
    send({ content: '完成' })
  }
  send({}, calls.length ? 'tool_calls' : 'stop')
  res.end('data: [DONE]\n\n')
}

test('Pi streams visible text, resumes the session, and gates the final bytes of built-in tools', async t => {
  const path = 'notes/today.md'
  const { config, hooks, requests, workspace, output } = await setup(t, (res, index) => {
    if (index > 0) return reply(res)
    reply(res,
      ['write', { path, content: 'plan 1' }],
      ['edit', { path, edits: [{ oldText: '1', newText: '2' }] }],
      ['read', { path }],
      ['write', { path: 'rejected/file', content: 'denied' }])
  })
  writeFileSync(join(workspace, 'AGENTS.md'), 'host-instructions')
  const approvals: string[][] = []
  await runPi(config, '第一轮', { ...hooks, async approve(...args) {
    approvals.push(args)
    return args[1] === path
  } })
  assert.deepEqual(approvals, [['write', path, 'plan 1'], ['edit', path, 'plan 2'], ['write', 'rejected/file', 'denied']])
  assert.equal(readFileSync(join(workspace, path), 'utf8'), 'plan 2')
  assert(!existsSync(join(workspace, 'rejected')))
  assert.deepEqual(output, ['已', '完成'])
  assert.equal(requests[0].url, '/v1/chat/completions')
  assert.equal(requests[0].auth, 'Bearer test-key')
  const first = JSON.parse(requests[0].body)
  assert.deepEqual(first.tools.map((t: { function: { name: string } }) => t.function.name).sort(), ['edit', 'read', 'write'])
  assert.equal(first.model, 'deepseek-flash')
  assert.equal(first.thinking.type, 'enabled')
  assert.match(requests[1].body, /"reasoning_content":"private-reasoning"/)
  assert.match(requests[1].body, /plan 2/)
  assert.match(requests[1].body, /用户拒绝/)
  await runPi(config, '第二轮', hooks)
  assert.match(requests[2].body, /第一轮.*已完成.*第二轮/)
  assert.doesNotMatch(requests[2].body, /host-instructions|test-key|dao-pi-/)
  assert.doesNotMatch(readFileSync(join(config.dataDir, 'sessions/main.jsonl'), 'utf8'), /test-key/)
})

test('Pi refuses traversal, hidden files, links and path replacement during approval', async t => {
  const { config, hooks, requests, workspace } = await setup(t, (res, index) => {
    if (index > 0) return reply(res)
    reply(res, ...['../outside', '.env', 'alias', 'hard', 'jump/outside'].map(path => ['read', { path }] as [string, object]),
      ['write', { path: '../outside', content: 'rewrite' }],
      ['write', { path: 'file:///outside', content: 'rewrite' }],
      ['write', { path: 'jump/new', content: 'rewrite' }],
      ['write', { path: 'swapped/new', content: 'rewrite' }])
  })
  const outside = join(config.dataDir, 'outside')
  writeFileSync(outside, 'host-secret')
  writeFileSync(join(workspace, '.env'), 'host-secret')
  symlinkSync(outside, join(workspace, 'alias'))
  linkSync(outside, join(workspace, 'hard'))
  symlinkSync(config.dataDir, join(workspace, 'jump'))
  const approvals: string[] = []
  await runPi(config, '检查文件', { ...hooks, async approve(_tool, name) {
    approvals.push(name)
    symlinkSync(config.dataDir, join(workspace, 'swapped'))
    return true
  } })
  assert.deepEqual(approvals, ['swapped/new'])
  assert.doesNotMatch(requests[1].body, /host-secret|dao-pi-/)
  assert.equal(readFileSync(outside, 'utf8'), 'host-secret')
  assert(!existsSync(join(config.dataDir, 'new')))
})

test('CLI prefixes stay literal and the model cannot activate an unregistered tool', async t => {
  const { config, hooks, requests } = await setup(t, (res, index) => {
    if (index === 0) return reply(res, ['bash', { command: 'echo unavailable' }])
    reply(res)
  })
  const sample = join(config.dataDir, 'example.txt')
  writeFileSync(sample, 'unrelated-data')
  mkdirSync(join(config.dataDir, 'sessions'))
  writeFileSync(join(config.dataDir, 'sessions/AGENTS.md'), 'unrelated-data')
  const prompts = ['@' + sample, '!echo example', '/skill:example', '/help']
  for (const prompt of prompts) await runPi(config, prompt, hooks)
  assert.match(requests[1].body, /Tool bash not found/)
  const body = requests.at(-1)!.body
  for (const prompt of prompts) assert(body.includes(JSON.stringify(prompt)))
  assert.doesNotMatch(body, /unrelated-data/)
})

test('self-hosted model supports cancellation and excludes failed turns and provider secrets', async t => {
  const controller = new AbortController()
  const { config, hooks, requests } = await setup(t, (res, index) => {
    if (index === 0) return controller.abort()
    if (index === 1) return res.writeHead(401).end('provider-error Bearer test-key')
    reply(res)
  })
  config.model = 'local-model'
  await assert.rejects(runPi(config, '已取消', { ...hooks, signal: controller.signal }), { name: 'AbortError' })
  await assert.rejects(runPi(config, '已失败', hooks), { message: '模型鉴权失败，请检查服务端密钥' })
  await runPi(config, '重试', hooks)
  assert.equal(JSON.parse(requests[2].body).model, 'local-model')
  assert.doesNotMatch(requests[2].body, /已取消|已失败|provider-error|test-key/)
})
