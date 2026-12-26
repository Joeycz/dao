import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase, SCHEMA_VERSION } from '../packages/server/db.ts'
import { createPiAdapter } from '../packages/server/executors/pi.ts'
import { createLlmProxy } from '../packages/server/llm-proxy.ts'
import { createMemoryStore } from '../packages/server/memory.ts'
import { createProviderStore } from '../packages/server/provider.ts'

test('Anthropic Messages API: provider probe, llmProxy x-api-key injection, Pi SDK streaming, and memory compaction', async () => {
  const realKey = 'sk-ant-real-secret-987654321'
  const seenRequests: Array<{ method: string; url: string; xApiKey: string; auth: string; version: string; body: string }> = []

  const upstream = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const pathname = (req.url || '').split('?')[0] || ''
    seenRequests.push({
      method: req.method || '',
      url: pathname,
      xApiKey: String(req.headers['x-api-key'] || ''),
      auth: String(req.headers.authorization || ''),
      version: String(req.headers['anthropic-version'] || ''),
      body,
    })

    if (pathname === '/v1/models') {
      if (req.headers['x-api-key'] !== realKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { type: 'authentication_error' } }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'claude-sonnet-4-6' }] }))
      return
    }

    if (pathname === '/v1/messages') {
      if (req.headers['x-api-key'] !== realKey) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { type: 'authentication_error' } }))
        return
      }
      const parsed = JSON.parse(body || '{}') as { stream?: boolean; model?: string }
      if (!parsed.stream) {
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
          id: 'msg_compact_1',
          type: 'message',
          role: 'assistant',
          model: parsed.model || 'claude-sonnet-4-6',
          content: [{ type: 'text', text: '- [摘要] 已通过 Anthropic 协议完成记忆压缩' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 12 },
        }))
        return
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      const ev = (name: string, data: unknown) => {
        res.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`)
      }
      ev('message_start', {
        type: 'message_start',
        message: {
          id: 'msg_1',
          type: 'message',
          role: 'assistant',
          model: parsed.model || 'claude-sonnet-4-6',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 15, output_tokens: 1 },
        },
      })
      ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } })
      ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你好，这是 Anthropic Messages 回复。' } })
      ev('content_block_stop', { type: 'content_block_stop', index: 0 })
      ev('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 14 } })
      ev('message_stop', { type: 'message_stop' })
      res.end()
      return
    }

    res.writeHead(404).end('not found')
  })

  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r))
  const port = (upstream.address() as AddressInfo).port
  const baseUrl = `http://127.0.0.1:${port}`
  const home = mkdtempSync(join(tmpdir(), 'dao-anthropic-'))

  try {
    // 1. Verify /api/provider saves api='anthropic-messages', tests connection with x-api-key, and exposes api in /api/jobs
    const app = createApp(configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0' }))
    try {
      const host = '127.0.0.1:5370'
      const pair = await app.inject({
        method: 'POST',
        url: '/api/pair',
        headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
        payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
      })
      const authHdr = { host, authorization: `Bearer ${pair.json().accessToken}`, 'x-dao-client': 'test' }

      const saveRes = await app.inject({
        method: 'POST',
        url: '/api/provider',
        headers: { ...authHdr, 'idempotency-key': randomUUID() },
        payload: {
          baseUrl: `${baseUrl}/v1`, // Verify trailing /v1 is handled cleanly without /v1/v1!
          model: 'claude-sonnet-4-6',
          api: 'anthropic-messages',
          apiKey: realKey,
          testConnection: true,
        },
      })
      assert.equal(saveRes.statusCode, 200)
      assert.equal(saveRes.json().provider.api, 'anthropic-messages')

      const jobsPage = (await app.inject({ method: 'GET', url: '/api/jobs', headers: authHdr })).json()
      assert.equal(jobsPage.api, 'anthropic-messages')
      assert.equal(jobsPage.providers[0].api, 'anthropic-messages')
    } finally {
      await app.close()
    }

    // 2. Verify PiAdapter + LlmProxy + Memory Compaction over real Anthropic Messages SSE
    const db = openDatabase(home)
    assert.equal(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION)
    const cfg = configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0' })
    const provider = createProviderStore(db, cfg, 'f'.repeat(64))
    provider.upsert({
      id: 'magpie-ant',
      name: 'Magpie Anthropic',
      baseUrl: `${baseUrl}/v1`,
      model: 'claude-sonnet-4-6',
      api: 'anthropic-messages',
      apiKey: realKey,
      roles: ['primary', 'fast'],
      priority: 0,
    })

    const llmProxy = createLlmProxy(provider)
    const memory = createMemoryStore(db, home, () => [realKey])
    mkdirSync(join(home, 'workspace'), { recursive: true })
    mkdirSync(join(home, 'sessions'), { recursive: true })
    writeFileSync(join(home, 'sessions', 'main.jsonl'), `${JSON.stringify({ type: 'message', message: { role: 'user', content: 'old context line from prior turn' } })}\n`)

    const adapter = createPiAdapter({
      dataDir: home,
      llmProxy,
      memory,
      compactThresholdBytes: 10, // force pre-compaction over Anthropic /v1/messages!
      resolveProviders: (role, id, opts) => provider.resolveRole(role, id, opts),
      getExecutionMode: () => 'confirm-writes',
      getAllSecrets: () => [realKey],
    })

    let output = ''
    let compactedSummary = ''
    try {
      await adapter.run(
        { jobId: 'j-ant-1', prompt: '你好' },
        {
          signal: AbortSignal.timeout(10_000),
          onText: d => { output += d },
          onActivity() {},
          onCheckpoint() {},
          onCompaction: rec => { compactedSummary = rec.summary },
          approve: async () => false,
        },
      )
    } finally {
      await llmProxy.close()
      db.close()
    }

    assert.equal(output, '你好，这是 Anthropic Messages 回复。')
    assert.match(compactedSummary, /Anthropic 协议完成记忆压缩/)

    const msgCalls = seenRequests.filter(r => r.url === '/v1/messages')
    assert.ok(msgCalls.length >= 2, 'expected both compaction and Pi streaming POST /v1/messages calls')
    assert.ok(
      msgCalls.some(c => c.body.includes('old context line from prior turn')),
      'compaction prompt must include real archived message text rather than fallback placeholder',
    )
    for (const c of msgCalls) {
      assert.equal(c.xApiKey, realKey, 'llmProxy must inject real x-api-key')
      assert.equal(c.auth, '', 'Anthropic requests must not send Bearer auth header')
      assert.ok(c.version.length > 0, 'anthropic-version header must be forwarded')
    }
  } finally {
    await new Promise<void>(r => upstream.close(() => r()))
    rmSync(home, { recursive: true, force: true })
  }
})
