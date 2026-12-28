import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase, SCHEMA_VERSION } from '../packages/server/db.ts'
import { createMcpHost } from '../packages/server/mcp.ts'
import { assertSafeOutboundUrl, isPrivateIp, safeFetchWithRedirects } from '../packages/server/net-guard.ts'
import { createProviderStore } from '../packages/server/provider.ts'
import { createSecretsVault } from '../packages/server/secrets.ts'

test('P1-04: SQLite v3->v4 migration backfills provider locality, persists queued providerId across restarts, and blocks private->external failover', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-p1-04-'))
  try {
    // 1. Seed a legacy v3 database and verify seamless v3 -> v4 upgrade.
    const rawDb = new DatabaseSync(join(home, 'dao.db'))
    rawDb.exec(`
      CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE pairing_codes (code_hash TEXT PRIMARY KEY, label TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, revoked_at INTEGER);
      CREATE TABLE sessions (id TEXT PRIMARY KEY, auth_type TEXT NOT NULL, device_name TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, revoked_at INTEGER);
      CREATE TABLE jobs (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, prompt TEXT NOT NULL, status TEXT NOT NULL, output TEXT NOT NULL DEFAULT '', error TEXT, executor TEXT NOT NULL DEFAULT 'pi', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE artifacts (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, mime_type TEXT NOT NULL, byte_size INTEGER NOT NULL, sha256 TEXT NOT NULL, content TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE approvals (id TEXT PRIMARY KEY, job_id TEXT NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, target TEXT NOT NULL, summary TEXT NOT NULL, action_hash TEXT NOT NULL, artifact_id TEXT, decision TEXT, created_at INTEGER NOT NULL, decided_at INTEGER, expires_at INTEGER NOT NULL);
      CREATE TABLE idempotency_keys (scope_key TEXT PRIMARY KEY, request_hash TEXT NOT NULL, status_code INTEGER NOT NULL, response_json TEXT NOT NULL, expires_at INTEGER NOT NULL);
      CREATE TABLE audit_events (id INTEGER PRIMARY KEY AUTOINCREMENT, actor TEXT NOT NULL, event_type TEXT NOT NULL, job_id TEXT, approval_id TEXT, detail_json TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE memory_entries (id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, content TEXT NOT NULL, category TEXT NOT NULL DEFAULT 'general', updated_at INTEGER NOT NULL, deleted_at INTEGER);
      CREATE VIRTUAL TABLE memory_fts USING fts5(slug, content, tokenize = 'unicode61');
      CREATE TABLE providers (id TEXT PRIMARY KEY, name TEXT NOT NULL, base_url TEXT NOT NULL, model TEXT NOT NULL, api_key_enc TEXT NOT NULL, key_hint TEXT NOT NULL, roles_json TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE job_usage (job_id TEXT PRIMARY KEY, provider_id TEXT, model TEXT, input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0, duration_ms INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE compactions (id INTEGER PRIMARY KEY AUTOINCREMENT, after_job_seq INTEGER NOT NULL, summary TEXT NOT NULL, archive_file TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE secrets (name TEXT PRIMARY KEY, level TEXT NOT NULL, value_enc TEXT NOT NULL, key_hint TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL);
      CREATE TABLE mcp_servers (id TEXT PRIMARY KEY, name TEXT NOT NULL, transport TEXT NOT NULL, config_json TEXT NOT NULL, level TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
      CREATE TABLE schedules (id TEXT PRIMARY KEY, name TEXT NOT NULL, cron_expr TEXT NOT NULL, gate_command TEXT, prompt TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, last_run_at INTEGER, last_status TEXT, last_gate_skipped INTEGER NOT NULL DEFAULT 0, next_run_at INTEGER, updated_at INTEGER NOT NULL);
      INSERT INTO providers VALUES ('local-ollama', 'Ollama', 'http://127.0.0.1:11434/v1', 'qwen', 'enc', '****', '["primary"]', 0, 1, 1, 1);
      INSERT INTO providers VALUES ('cloud-ds', 'DeepSeek', 'https://api.deepseek.com', 'deepseek-chat', 'enc', '****', '["primary"]', 10, 1, 1, 1);
      PRAGMA user_version = 3;
    `)
    rawDb.close()

    const db = openDatabase(home)
    assert.equal(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION)
    const locLocal = db.prepare("SELECT locality FROM providers WHERE id = 'local-ollama'").get() as { locality: string }
    const locCloud = db.prepare("SELECT locality FROM providers WHERE id = 'cloud-ds'").get() as { locality: string }
    assert.equal(locLocal.locality, 'private')
    assert.equal(locCloud.locality, 'external')
    db.close()

    // 2. Verify private provider NEVER silently fails over to external provider & allowFailover=false locks single choice.
    const home2 = mkdtempSync(join(tmpdir(), 'dao-p1-04-route-'))
    const db2 = openDatabase(home2)
    try {
      const cfg = configuration({ DAO_HOME: home2, DAO_LOCAL_CALLERS: '0' })
      const store = createProviderStore(db2, cfg, 'a'.repeat(64))
      store.upsert({ id: 'priv-1', name: 'Local vLLM', baseUrl: 'http://10.0.0.5:8000/v1', model: 'qwen-local', apiKey: 'k1', roles: ['primary'], priority: 0 })
      store.upsert({ id: 'priv-2', name: 'Backup LAN', baseUrl: 'http://192.168.1.50:8000/v1', model: 'llama-lan', apiKey: 'k2', roles: ['primary'], priority: 5 })
      store.upsert({ id: 'ext-1', name: 'Public Cloud', baseUrl: 'https://api.deepseek.com', model: 'deepseek', apiKey: 'k3', roles: ['primary'], priority: 10 })

      const privChain = store.resolveRole('primary')
      assert.deepEqual(privChain.map(p => p.id), ['priv-1', 'priv-2'], 'private primary must never leak to external provider')

      const strictSingle = store.resolveRole('primary', 'ext-1', { allowFailover: false })
      assert.deepEqual(strictSingle.map(p => p.id), ['ext-1'])
    } finally {
      db2.close()
      rmSync(home2, { recursive: true, force: true })
    }

    // 3. Verify queued job persists requestedProviderId & allowFailover across full app restart, and onOutputReset clears partial output!
    const home3 = mkdtempSync(join(tmpdir(), 'dao-p1-04-persist-'))
    const seenInputs: Array<{ providerId?: string; allowFailover?: boolean }> = []
    let releaseFirst: () => void = () => {}

    const app1 = createApp(configuration({ DAO_HOME: home3, DAO_LOCAL_CALLERS: '0', DAO_MAX_CONCURRENT_JOBS: '1', DAO_SHUTDOWN_GRACE_MS: '200', DEEPSEEK_API_KEY: 'k-test' }), {
      executor: {
        id: 'mock',
        displayName: 'Mock',
        async run(_input, hooks) {
          hooks.onText('partial-wrong-')
          hooks.onOutputReset?.()
          hooks.onText('clean-final')
          hooks.onAttempt?.({
            attempt: 1,
            providerId: 'p1',
            model: 'm1',
            status: 'failed',
            errorCategory: 'upstream',
            errorDetail: '503',
            inputTokens: 0,
            outputTokens: 0,
            durationMs: 12,
            createdAt: Date.now(),
          })
          hooks.onAttempt?.({
            attempt: 2,
            providerId: 'p2',
            model: 'm2',
            status: 'ok',
            errorCategory: null,
            errorDetail: null,
            inputTokens: 10,
            outputTokens: 5,
            durationMs: 25,
            createdAt: Date.now(),
          })
          await new Promise<void>(r => {
            releaseFirst = r
            hooks.signal.addEventListener('abort', () => r(), { once: true })
          })
        },
      },
    })

    const host = '127.0.0.1:5370'
    const pair1 = await app1.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { token: app1.dao.auth.bootstrapCode!, mode: 'bearer' },
    })
    const authHdr = { host, authorization: `Bearer ${pair1.json().accessToken}` }

    // Register push token (P1-02 / P3-02)
    const pushRes = await app1.inject({
      method: 'POST',
      url: '/api/devices/push-token',
      headers: { ...authHdr, 'x-dao-client': 'mobile', 'idempotency-key': randomUUID() },
      payload: { platform: 'ios', token: 'apns-device-token-1234567890' },
    })
    assert.equal(pushRes.statusCode, 200)

    // Job 1 holds the queue; Job 2 is queued with explicit providerId + allowFailover=false.
    const j1Res = await app1.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHdr, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { prompt: 'job 1' },
    })
    assert.equal(j1Res.statusCode, 200)
    // Wait past the 120ms SSE delta flush interval so emittedOutput reflects 'clean-final'
    await new Promise(r => setTimeout(r, 170))

    const j2Res = await app1.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHdr, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { prompt: 'job 2', providerId: 'custom-priv-model', allowFailover: false },
    })
    assert.equal(j2Res.statusCode, 200)

    // Check job 1 output was cleanly reset & attempts were persisted before closing!
    const page1 = (await app1.inject({ method: 'GET', url: '/api/jobs', headers: authHdr })).json()
    assert.equal(page1.jobs[0].output, 'clean-final')
    assert.equal(page1.jobs[0].attempts.length, 2)
    assert.equal(page1.jobs[1].requestedProviderId, 'custom-priv-model')
    assert.equal(page1.jobs[1].allowFailover, false)

    // Close app1 while Job 1 is still active so Job 2 stays 'queued' in SQLite across restart!
    void releaseFirst
    await app1.close()

    // Restart server (new process instance) -> queued Job 2 MUST still execute with providerId='custom-priv-model' & allowFailover=false!
    const app2 = createApp(configuration({ DAO_HOME: home3, DAO_LOCAL_CALLERS: '0', DEEPSEEK_API_KEY: 'k-test' }), {
      executor: {
        id: 'mock',
        displayName: 'Mock',
        async run(input, hooks) {
          seenInputs.push({ providerId: input.providerId, allowFailover: input.allowFailover })
          hooks.onText('after-restart')
        },
      },
    })
    try {
      app2.dao.timeline.start()
      for (let i = 0; i < 40 && seenInputs.length === 0; i++) {
        await new Promise(r => setTimeout(r, 25))
      }
      assert.equal(seenInputs.length, 1)
      assert.equal(seenInputs[0]!.providerId, 'custom-priv-model')
      assert.equal(seenInputs[0]!.allowFailover, false)
    } finally {
      await app2.close()
      rmSync(home3, { recursive: true, force: true })
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('P1-06: unified SSRF guard blocks CGNAT/DNS-rebinding/redirects, secret leases are origin-scoped, and container disables Stdio MCP by default', async () => {
  // 1. IP & DNS & Redirect SSRF checks
  assert.equal(isPrivateIp('100.64.0.1'), true)
  assert.equal(isPrivateIp('169.254.169.254'), true)
  assert.equal(isPrivateIp('::ffff:127.0.0.1'), true)
  assert.equal(isPrivateIp('fd7a:115c:a1e0::1'), true)
  assert.equal(isPrivateIp('93.184.216.34'), false)

  await assert.rejects(
    assertSafeOutboundUrl('http://rebind.example.com/secret', {
      lookupFn: (async () => [{ address: '10.0.0.8', family: 4 }]) as never,
    }),
    /内网地址/,
  )

  await assert.rejects(
    safeFetchWithRedirects(
      'https://public.example.com/start',
      { method: 'GET' },
      {
        lookupFn: (async (host: string) => (host === 'public.example.com' ? [{ address: '93.184.216.34', family: 4 }] : [{ address: '127.0.0.1', family: 4 }])) as never,
        fetchFn: (async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:5370/api/health' } })) as never,
      },
    ),
    /SSRF/,
  )

  // 2. Origin-scoped secret grants & container Stdio MCP default-deny
  const home = mkdtempSync(join(tmpdir(), 'dao-p1-06-'))
  const db = openDatabase(home)
  try {
    const vault = createSecretsVault(db, 'b'.repeat(64))
    vault.upsert({ name: 'gh_pat', value: 'ghp_SecretTokenValue123456', level: 'ask', description: 'GitHub PAT' })

    let approvals = 0
    const approvedKinds: string[] = []
    const approve = async (req: { kind: string }) => {
      approvals++
      approvedKinds.push(req.kind)
      return true
    }

    // First use on https://api.github.com -> asks approval once
    const v1 = await vault.resolveString('Bearer credential://gh_pat', {
      purpose: 'GET https://api.github.com/user',
      scope: 'https://api.github.com',
      actionKind: 'http.request',
      approve,
    })
    assert.equal(v1, 'Bearer ghp_SecretTokenValue123456')
    assert.equal(approvals, 1)

    // Repeat on SAME origin -> reuses active scoped lease (no second prompt)
    await vault.resolveString('Bearer credential://gh_pat', {
      purpose: 'GET https://api.github.com/repos',
      scope: 'https://api.github.com',
      actionKind: 'http.request',
      approve,
    })
    assert.equal(approvals, 1)

    // Attempt to send SAME secret to a DIFFERENT origin -> MUST prompt again (cannot exfiltrate via active lease!)
    await vault.resolveString('credential://gh_pat', {
      purpose: 'fill evil form',
      scope: 'https://evil.example.com',
      actionKind: 'browser.action',
      approve,
    })
    assert.equal(approvals, 2)
    assert.deepEqual(approvedKinds, ['http.request', 'browser.action'])

    // Container MCP host with allowStdio=false MUST reject stdio MCP servers
    const containerMcp = createMcpHost(db, vault, { allowStdio: false })
    await assert.rejects(
      containerMcp.upsert({ name: 'local-fs', transport: 'stdio', command: 'node', args: ['-e', ''] }),
      /禁用 Stdio MCP/,
    )
    // And HTTP MCP targeting private IP is blocked by unified net-guard
    await assert.rejects(
      containerMcp.upsert({ name: 'internal-mcp', transport: 'http', url: 'http://169.254.169.254/mcp' }),
      /SSRF/,
    )
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})
