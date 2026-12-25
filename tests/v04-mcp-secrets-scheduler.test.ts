import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { computeNextRun, matchesCron } from '../packages/server/scheduler.ts'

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

// Create a tiny real Stdio MCP server script for end-to-end MCP Host testing.
function writeMockMcpServerScript(dir: string): string {
  const scriptPath = join(dir, 'mock-mcp-server.mjs')
  const sdkServer = join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/index.js')
  const sdkStdio = join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/server/stdio.js')
  const sdkTypes = join(process.cwd(), 'node_modules/@modelcontextprotocol/sdk/dist/esm/types.js')
  writeFileSync(scriptPath, `
import { Server } from ${JSON.stringify(sdkServer)};
import { StdioServerTransport } from ${JSON.stringify(sdkStdio)};
import { ListToolsRequestSchema, CallToolRequestSchema } from ${JSON.stringify(sdkTypes)};

const server = new Server({ name: 'mock-crm', version: '1.0.0' }, { capabilities: { tools: {} } });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [{
    name: 'lookup_ticket',
    description: 'Look up a support ticket by ID',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' } },
      required: ['id']
    }
  }]
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === 'lookup_ticket') {
    const id = String(req.params.arguments?.id || '');
    return {
      content: [{ type: 'text', text: 'Ticket #' + id + ' status=OPEN env_token=' + (process.env.CRM_KEY || 'missing') }]
    };
  }
  return { isError: true, content: [{ type: 'text', text: 'unknown tool' }] };
});

const transport = new StdioServerTransport();
await server.connect(transport);
`)
  return scriptPath
}

test('v0.4 3-Tier Secrets Vault (auto/ask/never), web_fetch credential:// injection, and Live Accesses instant revoke', async t => {
  const receivedHeaders: Record<string, string | string[] | undefined>[] = []
  const targetApi = createServer((req, res) => {
    receivedHeaders.push(req.headers)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, echoedAuth: req.headers.authorization, message: 'CRM-OK-42' }))
  })
  await new Promise<void>(r => targetApi.listen(0, '127.0.0.1', r))
  const targetAddr = targetApi.address()
  assert(targetAddr && typeof targetAddr !== 'string')
  const targetUrl = `http://127.0.0.1:${targetAddr.port}/status`

  const llmRequests: string[] = []
  const llm = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    llmRequests.push(raw)
    const parsed = JSON.parse(raw || '{}') as { messages?: Array<{ role: string }> }
    const hasToolResult = parsed.messages?.some(m => m.role === 'tool')
    if (!hasToolResult) {
      // First job calls auto + never + ask credentials through web_fetch
      const calls: [string, object][] = [
        ['web_fetch', { url: targetUrl, headers: { Authorization: 'Bearer credential://api_auto' } }],
        ['web_fetch', { url: targetUrl, headers: { Authorization: 'Bearer credential://api_never' } }],
        ['web_fetch', { url: targetUrl, headers: { Authorization: 'Bearer credential://api_ask' } }],
      ]
      sendSseReply(res, { toolCalls: calls })
    } else {
      sendSseReply(res, { text: '已验证三级凭证边界：CRM-OK-42' })
    }
  })
  await new Promise<void>(r => llm.listen(0, '127.0.0.1', r))
  const llmAddr = llm.address()
  assert(llmAddr && typeof llmAddr !== 'string')

  const home = mkdtempSync(join(tmpdir(), 'dao-v04-secrets-'))
  const config = configuration({
    DAO_HOME: home,
    DEEPSEEK_API_KEY: 'llm-test-key',
    DAO_BASE_URL: `http://127.0.0.1:${llmAddr.port}/v1`,
    DAO_MODEL: 'mock-v04',
  })
  const app = createApp(config, { allowPrivateWebFetch: true })
  t.after(async () => {
    await app.close()
    targetApi.close()
    targetApi.closeAllConnections()
    llm.close()
    llm.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })

  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: postHeaders(config.origin.host),
    payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
  })
  const authHeader = { authorization: `Bearer ${pairRes.json().accessToken}` }

  const autoVal = 'auto-secret-value-alpha999'
  const askVal = 'ask-secret-value-beta888'
  const neverVal = 'never-secret-value-gamma777'

  for (const s of [
    { name: 'api_auto', level: 'auto', value: autoVal, description: '自动出站凭证' },
    { name: 'api_ask', level: 'ask', value: askVal, description: '需审批凭证' },
    { name: 'api_never', level: 'never', value: neverVal, description: '禁用凭证' },
  ]) {
    const res = await app.inject({
      method: 'POST',
      url: '/api/secrets',
      headers: postHeaders(config.origin.host, authHeader),
      payload: s,
    })
    assert.equal(res.statusCode, 200)
  }

  // Enqueue job -> api_auto runs silently, api_never is hard-blocked, api_ask pauses for approval!
  await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { prompt: '请通过 web_fetch 访问接口' },
  })

  let approvalId = ''
  let actionHash = ''
  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    const job = page.jobs[0]
    assert.equal(job?.status, 'waiting')
    assert.equal(job.approvals.length, 1)
    assert.equal(job.approvals[0].target, 'credential://api_ask')
    approvalId = job.approvals[0].id
    actionHash = job.approvals[0].actionHash
  })

  // Approve api_ask -> grants 15m Live Access lease & completes turn
  const decideRes = await app.inject({
    method: 'POST',
    url: `/api/approvals/${approvalId}`,
    headers: postHeaders(config.origin.host, authHeader),
    payload: { decision: 'allow', actionHash },
  })
  assert.equal(decideRes.statusCode, 200)

  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    assert.equal(page.jobs[0]?.status, 'completed')
  })

  // Verify real egress injected auto & ask values, never sent neverVal!
  assert.ok(receivedHeaders.some(h => h.authorization === `Bearer ${autoVal}`))
  assert.ok(receivedHeaders.some(h => h.authorization === `Bearer ${askVal}`))
  assert.ok(!receivedHeaders.some(h => String(h.authorization).includes(neverVal)))

  // Verify echoed raw secrets were scrubbed before returning to the LLM!
  const followupLlmBody = llmRequests.at(-1)!
  assert.doesNotMatch(followupLlmBody, new RegExp(`${autoVal}|${askVal}|${neverVal}`))
  assert.match(followupLlmBody, /\[REDACTED\]/)
  assert.match(followupLlmBody, /never 级别/)

  // Verify Live Accesses shows the active lease for api_ask and instant revoke-all clears it.
  const grantsRes = await app.inject({ method: 'GET', url: '/api/grants', headers: { host: config.origin.host, ...authHeader } })
  assert.equal(grantsRes.json().grants.length, 1)
  assert.equal(grantsRes.json().grants[0].target, 'api_ask')

  const revokeAll = await app.inject({
    method: 'POST',
    url: '/api/grants/revoke-all',
    headers: postHeaders(config.origin.host, authHeader),
    payload: {},
  })
  assert.equal(revokeAll.statusCode, 200)
  assert.equal(revokeAll.json().revoked, 1)
  const grantsAfter = await app.inject({ method: 'GET', url: '/api/grants', headers: { host: config.origin.host, ...authHeader } })
  assert.equal(grantsAfter.json().grants.length, 0)
})

test('v0.4 Standard MCP Host (Stdio) discovers tools, enforces ask-level approval, and scrubs returned secrets', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dao-v04-mcp-'))
  const mockScript = writeMockMcpServerScript(home)

  const llmRequests: string[] = []
  const llm = createServer(async (req, res) => {
    let raw = ''
    for await (const c of req) raw += c
    llmRequests.push(raw)
    const parsed = JSON.parse(raw || '{}') as { messages?: Array<{ role: string }> }
    const hasToolResult = parsed.messages?.some(m => m.role === 'tool')
    if (!hasToolResult) {
      sendSseReply(res, { toolCalls: [['mcp__crm__lookup_ticket', { id: 'T-700' }]] })
    } else {
      sendSseReply(res, { text: '工单 T-700 状态为 OPEN。' })
    }
  })
  await new Promise<void>(r => llm.listen(0, '127.0.0.1', r))
  const llmAddr = llm.address()
  assert(llmAddr && typeof llmAddr !== 'string')

  const config = configuration({
    DAO_HOME: home,
    DEEPSEEK_API_KEY: 'llm-test-key',
    DAO_BASE_URL: `http://127.0.0.1:${llmAddr.port}/v1`,
    DAO_MODEL: 'mock-mcp',
  })
  const app = createApp(config)
  t.after(async () => {
    await app.close()
    llm.close()
    llm.closeAllConnections()
    rmSync(home, { recursive: true, force: true })
  })

  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: postHeaders(config.origin.host),
    payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
  })
  const authHeader = { authorization: `Bearer ${pairRes.json().accessToken}` }

  // Store CRM secret in vault (auto) so MCP env resolves credential://crm_key without exposing it back to LLM.
  const crmSecret = 'crm-super-secret-value-555'
  await app.inject({
    method: 'POST',
    url: '/api/secrets',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { name: 'crm_key', level: 'auto', value: crmSecret },
  })

  // Register and connect real Stdio MCP server at 'ask' level
  const mcpRes = await app.inject({
    method: 'POST',
    url: '/api/mcp',
    headers: postHeaders(config.origin.host, authHeader),
    payload: {
      name: 'crm',
      transport: 'stdio',
      command: process.execPath,
      args: [mockScript],
      env: { CRM_KEY: 'credential://crm_key' },
      level: 'ask',
    },
  })
  assert.equal(mcpRes.statusCode, 200)
  const serverInfo = mcpRes.json().server
  assert.equal(serverInfo.connected, true)
  assert.equal(serverInfo.tools.length, 1)
  assert.equal(serverInfo.tools[0].name, 'lookup_ticket')

  // Trigger a job that invokes mcp__crm__lookup_ticket -> requires approval!
  await app.inject({
    method: 'POST',
    url: '/api/jobs',
    headers: postHeaders(config.origin.host, authHeader),
    payload: { prompt: '查一下工单 T-700' },
  })

  let approvalId = ''
  let actionHash = ''
  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    const job = page.jobs[0]
    assert.equal(job?.status, 'waiting')
    assert.equal(job.approvals[0].kind, 'mcp.call')
    approvalId = job.approvals[0].id
    actionHash = job.approvals[0].actionHash
  })

  await app.inject({
    method: 'POST',
    url: `/api/approvals/${approvalId}`,
    headers: postHeaders(config.origin.host, authHeader),
    payload: { decision: 'allow', actionHash },
  })

  await t.waitFor(async () => {
    const page = (await app.inject({ method: 'GET', url: '/api/jobs', headers: { host: config.origin.host, ...authHeader } })).json()
    assert.equal(page.jobs[0]?.status, 'completed')
    assert.match(page.jobs[0].output, /OPEN/)
  })

  // Confirm MCP received injected secret AND Dao scrubbed it out of tool output before LLM saw it!
  const followup = llmRequests.at(-1)!
  assert.match(followup, /Ticket #T-700 status=OPEN env_token=\[REDACTED\]/)
  assert.doesNotMatch(followup, new RegExp(crmSecret))
})

test('v0.4 Proactive Cron Scheduler with deterministic Cheap Gate skips LLM when clean and triggers when changed', async t => {
  // Cron parser unit checks
  assert.equal(matchesCron('*/15 9 * * 1-5', new Date(2026, 11, 25, 9, 30)), true)
  assert.equal(matchesCron('*/15 9 * * 1-5', new Date(2026, 11, 25, 9, 31)), false)
  assert.ok(computeNextRun('0 9 * * *')! > Date.now())

  const home = mkdtempSync(join(tmpdir(), 'dao-v04-cron-'))
  mkdirSync(join(home, 'workspace'), { recursive: true })
  let executorCalls = 0
  let lastPrompt = ''
  const config = configuration({ DAO_HOME: home, DEEPSEEK_API_KEY: 'test-key' })
  const app = createApp(config, {
    executor: {
      id: 'mock-cron',
      displayName: 'MockCron',
      async run(input, hooks) {
        executorCalls++
        lastPrompt = input.prompt
        hooks.onText('巡检处理完成')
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

  // Schedule with Cheap Gate checking whether workspace/alert.txt exists
  const createRes = await app.inject({
    method: 'POST',
    url: '/api/schedules',
    headers: postHeaders(config.origin.host, authHeader),
    payload: {
      name: '告警文件巡检',
      cronExpr: '*/5 * * * *',
      gateCommand: 'test -f alert.txt && cat alert.txt || true',
      prompt: '检测到告警，请整理摘要',
    },
  })
  assert.equal(createRes.statusCode, 200)
  const scheduleId = createRes.json().schedule.id as string

  // Run 1: alert.txt absent -> gate exits 0 with empty stdout -> SKIPPED (0 LLM tokens!)
  const run1 = await app.inject({
    method: 'POST',
    url: `/api/schedules/${scheduleId}/run`,
    headers: postHeaders(config.origin.host, authHeader),
    payload: {},
  })
  assert.equal(run1.statusCode, 200)
  assert.equal(run1.json().skipped, true)
  assert.equal(run1.json().jobId, null)
  assert.equal(executorCalls, 0)

  // Run 2: alert.txt appears -> gate outputs text -> TRIGGERS single-session job!
  writeFileSync(join(home, 'workspace', 'alert.txt'), 'DISK_USAGE=92%')
  const run2 = await app.inject({
    method: 'POST',
    url: `/api/schedules/${scheduleId}/run`,
    headers: postHeaders(config.origin.host, authHeader),
    payload: {},
  })
  assert.equal(run2.statusCode, 200)
  assert.equal(run2.json().skipped, false)
  assert.ok(run2.json().jobId)

  await t.waitFor(() => {
    assert.equal(executorCalls, 1)
    assert.match(lastPrompt, /DISK_USAGE=92%/)
  })
})
