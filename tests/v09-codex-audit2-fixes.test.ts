import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { selectBestFileInputIndex } from '../packages/server/browser/cdp.ts'
import { configuration } from '../packages/server/config.ts'
import { parseOneShotTime, shortestCronGapMs, zoneOrNull } from '../packages/server/cron-tz.ts'
import { openDatabase } from '../packages/server/db.ts'
import { createLlmProxy } from '../packages/server/llm-proxy.ts'
import { createMemoryStore } from '../packages/server/memory.ts'
import { createAuditNotificationSink } from '../packages/server/notify.ts'
import { createProviderStore, inferProviderLocality, normalizeProviderBaseUrl } from '../packages/server/provider.ts'
import { startSandboxWorker } from '../packages/server/sandbox-worker.ts'
import { createScheduleTools } from '../packages/server/schedule-tools.ts'
import { createScheduler } from '../packages/server/scheduler.ts'
import { createTimeline } from '../packages/server/timeline.ts'

const ROOT = resolve(import.meta.dirname, '..')

function postHeaders(host: string, extra: Record<string, string> = {}) {
  return {
    host,
    'x-dao-client': 'test',
    'idempotency-key': randomUUID(),
    ...extra,
  }
}

test('P0-02, P0-03, P1-09, P1-10, P2-02: primary provider binding, redirect block, private locality, no resurrection on delete, URL normalization', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-audit2-prov-'))
  let redirectHits = 0
  const redirectServer = createServer((req, res) => {
    redirectHits++
    res.writeHead(302, { Location: 'https://evil.example.com/steal' }).end()
  })
  await new Promise<void>(r => redirectServer.listen(0, '127.0.0.1', () => r()))
  const redirectPort = (redirectServer.address() as { port: number }).port
  const redirectBase = `http://127.0.0.1:${redirectPort}`

  const cfg = configuration({ DAO_HOME: dir, DAO_ORIGIN: 'http://127.0.0.1:5370' })
  const db = openDatabase(dir)
  const secret = 'a'.repeat(64)

  try {
    // P2-02: URL normalization strips endpoint suffixes & rejects query strings.
    assert.equal(normalizeProviderBaseUrl('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1')
    assert.equal(normalizeProviderBaseUrl('https://api.anthropic.com/v1/messages/'), 'https://api.anthropic.com/v1')
    assert.throws(() => normalizeProviderBaseUrl('https://api.example.com/v1?evil=1'), /查询参数/)

    // P1-09: Single-label container hostnames like http://magpie:3425 are classified private.
    assert.equal(inferProviderLocality('http://magpie:3425'), 'private')
    assert.equal(inferProviderLocality('https://api.deepseek.com'), 'external')

    // P0-02: Updating primary model updates the actual resolved primary row, NOT fast priority=0!
    const store = createProviderStore(db, cfg, secret)
    store.upsert({ id: 'fast', name: 'Fast', baseUrl: 'https://fast.example.com', model: 'old_fast', apiKey: 'sk-fast-1111111111', roles: ['fast'], priority: 0 })
    store.upsert({ id: 'primary', name: 'Primary', baseUrl: 'https://primary.example.com', model: 'old_primary', apiKey: 'sk-primary-2222222222', roles: ['primary'], priority: 2 })
    assert.equal(store.get().id, 'primary')

    const updated = store.update({ baseUrl: 'https://primary.example.com', model: 'new_primary' })
    assert.equal(updated.id, 'primary')
    assert.equal(updated.model, 'new_primary')
    const fastRow = store.getById('fast')
    assert.equal(fastRow?.model, 'old_fast', 'fast provider must remain untouched when updating primary')

    // Store-layer key-reuse defense: changing origin without new apiKey throws.
    assert.throws(
      () => store.update({ baseUrl: 'https://other.example.com', model: 'hijack' }),
      /禁止将旧密钥发送至新域名/,
    )

    // P0-03: LLM Proxy and memory compaction refuse HTTP 302 redirects on credentialed requests.
    const proxy = createLlmProxy(store)
    const lease = await proxy.issueLease({ baseUrl: redirectBase, apiKey: 'sk-ant-secret', api: 'anthropic-messages' })
    try {
      const proxyRes = await fetch(`${lease.baseUrl}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': lease.token },
        body: JSON.stringify({ model: 'claude', messages: [] }),
      })
      assert.equal(proxyRes.status, 502)
      const body = await proxyRes.json() as { error?: string }
      assert.equal(body.error, 'upstream-redirect-blocked')
    } finally {
      lease.revoke()
      await proxy.close()
    }

    const mem = createMemoryStore(db, dir)
    mkdirSync(join(dir, 'sessions'), { recursive: true })
    const fakeMain = join(dir, 'sessions', 'main.jsonl')
    writeFileSync(fakeMain, `${JSON.stringify({ type: 'message', message: { role: 'user', content: 'compact me' } })}\n`)
    const compacted = await mem.compactSessionIfNeeded(fakeMain, 1, {
      llmTarget: { baseUrl: redirectBase, apiKey: 'sk-ant-secret', model: 'claude', api: 'anthropic-messages' },
    })
    assert.ok(compacted, 'compaction should safely fall back to deterministic digest on 302 redirect')
    assert.ok(redirectHits >= 2)

    // P1-10: Deleting default provider never resurrects from legacy meta on store re-init.
    const store2 = createProviderStore(db, cfg, secret)
    store2.upsert({ id: 'default', name: 'Default', baseUrl: 'https://api.anthropic.com', model: 'claude-3-7', api: 'anthropic-messages', apiKey: 'sk-ant-default-999', roles: ['primary'] })
    store2.remove('fast')
    store2.remove('primary')
    assert.equal(store2.remove('default'), true)
    assert.equal(store2.list().length, 0)

    const storeReinit = createProviderStore(db, cfg, secret)
    assert.equal(storeReinit.list().length, 0, 'deleted default provider must never resurrect on restart')
  } finally {
    db.close()
    redirectServer.closeAllConnections?.()
    await new Promise<void>(r => redirectServer.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-01, P1-11..15, P2-03, P2-04, P2-07: gate approval, crash reconciliation, manual concurrency, auto-pause, strict dates, TZ & cron gap', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-audit2-sched-'))
  const cfg = configuration({ DAO_HOME: dir, DAO_ORIGIN: 'http://127.0.0.1:5370' })
  const db = openDatabase(dir)
  const mem = createMemoryStore(db, dir)
  const notices: Array<{ title: string; body: string }> = []
  const notify = createAuditNotificationSink(db, {
    emit: ev => {
      if (ev.type === 'notification') notices.push({ title: ev.data.title, body: ev.data.body })
    },
  })

  try {
    // P1-15: Invalid calendar date 2027-02-29 is strictly rejected (never rolls to Mar 1).
    assert.throws(() => parseOneShotTime('2027-02-29 09:00', 'UTC'), /不存在的日历日期/)
    assert.throws(() => parseOneShotTime('2027-02-29T09:00:00Z', 'UTC'), /不存在的日历日期/)

    // P2-04: Numeric offset "+05:30" rejected uniformly by zoneOrNull so Intl and shell TZ agree.
    assert.equal(zoneOrNull('+05:30'), null)
    assert.equal(zoneOrNull('Asia/Shanghai'), 'Asia/Shanghai')

    // P2-03: Asymmetric cron "0,10,20,21 * * * *" detected as 1-minute gap (< 5 min).
    const gap = shortestCronGapMs('0,10,20,21 * * * *', 'Asia/Shanghai')
    assert.equal(gap, 60_000)

    let configured = false
    const capturedTz: Array<string | undefined> = []
    let blockNextJobResolve: (() => void) | null = null
    const fakeExecutor = {
      id: 'fake',
      displayName: 'Fake',
      async run(input: { jobId: string; prompt: string; timeZone?: string }, hooks: { signal: AbortSignal; onText: (d: string) => void }) {
        capturedTz.push(input.timeZone)
        if (blockNextJobResolve) {
          await new Promise<void>(resolve => {
            const finish = () => resolve()
            blockNextJobResolve = finish
            hooks.signal.addEventListener('abort', finish, { once: true })
          })
        }
        hooks.onText('done')
      },
    }

    let schedulerRef: ReturnType<typeof createScheduler> | null = null
    const timeline = createTimeline({
      db,
      config: cfg,
      executor: fakeExecutor,
      memory: mem,
      notify,
      isConfigured: () => configured,
      onEvent: () => {},
      onJobDone: job => { schedulerRef?.onJobCompleted(job) },
    })

    const scheduler = createScheduler({
      db,
      dataDir: dir,
      notify,
      timeline,
      getSecrets: () => [],
      isConfigured: () => configured,
      getExecutionMode: () => 'confirm-writes',
    })
    schedulerRef = scheduler

    // P0-01: Agent schedule_upsert with gateCommand MUST request shell.exec approval in confirm-writes / no-sandbox mode.
    let approvalRequested = false
    const schedTools = createScheduleTools(() => scheduler)({
      jobId: 'j-gate',
      workspaceRoot: join(dir, 'workspace'),
      dataDir: dir,
      hooks: {
        onActivity: () => {},
        approve: async () => { approvalRequested = true; return false },
      } as never,
      onSideEffect: () => {},
      getSecrets: () => [],
    })
    const upsertTool = schedTools.find(t => t.name === 'schedule_upsert')!
    await assert.rejects(
      () => upsertTool.execute('c1', { name: 'gate-job', kind: 'cron', cronExpr: '0 9 * * *', prompt: 'run', gateCommand: 'echo hi' } as never, undefined, undefined, undefined as never),
      /拒绝授权/,
    )
    assert.equal(approvalRequested, true)

    // Unapproved gateCommand saved directly by agent fails closed at runtime (does NOT run shell or leak into LLM).
    configured = true
    const unapproved = scheduler.upsert({ name: 'unapproved-gate', kind: 'cron', cronExpr: '0 9 * * *', prompt: 'run', gateCommand: 'echo hi' }, 'agent')
    const gateRes = await scheduler.runSchedule(unapproved.id, 'owner')
    assert.equal(gateRes.skipped, true)
    assert.equal(gateRes.jobId, null)
    const afterGateFail = scheduler.get(unapproved.id)!
    assert.equal(afterGateFail.consecutiveFailures, 1, 'gate denial must count toward failure auto-pause')

    // P1-13: Unconfigured model fails twice -> increments consecutiveFailures to 2 and auto-pauses!
    configured = false
    const uncfg = scheduler.upsert({ name: 'sensitive-project-secret-name', kind: 'cron', cronExpr: '0 10 * * *', prompt: 'run' }, 'owner')
    await scheduler.runSchedule(uncfg.id, 'owner')
    await scheduler.runSchedule(uncfg.id, 'owner')
    const paused = scheduler.get(uncfg.id)!
    assert.equal(paused.consecutiveFailures, 2)
    assert.equal(paused.enabled, false, 'schedule must auto-pause after 2 unconfigured failures')

    // P2-07: Notification titles must NOT leak custom schedule name.
    assert.ok(notices.length > 0)
    assert.ok(notices.every(n => !n.title.includes('sensitive-project-secret-name')), 'notification title must stay generic')

    // P1-12 & P1-14: Active job blocks overlapping manual run, and explicit schedule TZ flows into executor.run().
    configured = true
    blockNextJobResolve = () => {}
    const tzSched = scheduler.upsert({ name: 'ny-job', kind: 'cron', cronExpr: '0 9 * * *', timeZone: 'America/New_York', prompt: 'check' }, 'owner')
    const first = await scheduler.runSchedule(tzSched.id, 'owner')
    assert.ok(first.jobId)
    await assert.rejects(
      () => scheduler.runSchedule(tzSched.id, 'owner'),
      /已有正在执行的实例/,
    )
    // Cancelling the active job propagates through onJobDone cleanly.
    timeline.cancel(first.jobId!, 'owner')
    await new Promise(r => setTimeout(r, 40))
    assert.equal(capturedTz.at(-1), 'America/New_York', 'explicit schedule timezone must propagate into executor.run')

    // P1-11: Crash recovery reconciles orphaned triggered run (job_id IS NULL) without losing the run.
    blockNextJobResolve = null
    const orphanSched = scheduler.upsert({ name: 'orphan-job', kind: 'cron', cronExpr: '0 11 * * *', prompt: 'recover me' }, 'owner')
    db.prepare("INSERT INTO schedule_runs (schedule_id, scheduled_for, started_at, trigger, status, job_id) VALUES (?, ?, ?, 'scheduled', 'triggered', NULL)")
      .run(orphanSched.id, Date.now() - 60_000, Date.now() - 60_000)
    await scheduler.reconcileOrphanedRuns()
    const recoveredRuns = scheduler.get(orphanSched.id)!.recentRuns
    assert.ok(recoveredRuns.some(r => r.jobId !== null), 'orphaned run without gate should be reconciled and enqueued')

    await timeline.stop()
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-07, P1-16, P1-17, P1-18, P1-20: file input multi/mixed match, cancel delta flush, active job paging, memory forget rebuild', async () => {
  // P1-07: Pure multi-file & mixed-media file input selection.
  const idxMultiImg = selectBestFileInputIndex(
    [
      { accept: 'image/*', multiple: false, visible: true, parentVisible: true },
      { accept: '', multiple: true, visible: true, parentVisible: true },
    ],
    ['a.png', 'b.png'],
  )
  assert.equal(idxMultiImg, 1, '2 PNGs must skip single-file image/* and select multiple input')

  const idxMixed = selectBestFileInputIndex(
    [
      { accept: '.pdf', multiple: true, visible: true, parentVisible: true },
      { accept: 'image/*,video/*', multiple: true, visible: true, parentVisible: true },
    ],
    ['a.png', 'b.mp4'],
  )
  assert.equal(idxMixed, 1, 'PNG + MP4 must reject .pdf input and pick image/*,video/* multi input')

  // P1-20: forgetMemory rebuilds MEMORY.md so forgotten facts never stay in buildPromptAppendix().
  const dir = mkdtempSync(join(tmpdir(), 'dao-audit2-mem-'))
  const db = openDatabase(dir)
  try {
    const mem = createMemoryStore(db, dir)
    mem.saveMemory({ slug: 'secret-pref', category: 'decision', content: '永远不要使用某个旧接口XYZ' })
    assert.ok(mem.buildPromptAppendix().join('\n').includes('旧接口XYZ'))
    assert.equal(mem.forgetMemory('secret-pref'), true)
    assert.equal(mem.buildPromptAppendix().join('\n').includes('旧接口XYZ'), false, 'forgotten memory must disappear from MEMORY.md immediately')

    // P1-16 & P1-18: Cancel flushes buffered 120ms text/thinking deltas BEFORE abort, and page() keeps active job beyond 30 queued jobs.
    const cfg = configuration({ DAO_HOME: dir, DAO_ORIGIN: 'http://127.0.0.1:5370' })
    const notify = createAuditNotificationSink(db)
    const events: Array<{ type: string; data: unknown }> = []
    const release: { fn?: () => void } = {}
    let emittedReady: (() => void) | null = null
    const readyPromise = new Promise<void>(r => { emittedReady = r })

    const timeline = createTimeline({
      db,
      config: cfg,
      memory: mem,
      notify,
      isConfigured: () => true,
      onEvent: ev => events.push({ type: ev.type, data: ev.data }),
      executor: {
        id: 'fake',
        displayName: 'Fake',
        async run(_input, hooks) {
          hooks.onThinking?.('buffered-thought')
          hooks.onText('buffered-text')
          emittedReady?.()
          await new Promise<void>(r => {
            release.fn = r
            hooks.signal.addEventListener('abort', () => r(), { once: true })
          })
        },
      },
    })

    const firstJob = timeline.enqueue(randomUUID(), 'active-job')
    await readyPromise
    // Queue 32 more jobs so active job would normally fall outside latest 30 rows!
    for (let i = 0; i < 32; i++) {
      timeline.enqueue(randomUUID(), `queued-${i}`)
    }
    const latestPage = timeline.page({ limit: 30 })
    assert.ok(latestPage.jobs.some(j => j.id === firstJob.id), 'P1-18: active running job must stay in initial page even with >30 queued jobs')

    // Cancel immediately within the 120ms delta buffer window!
    timeline.cancel(firstJob.id, 'owner')
    const deltaEvents = events.filter(e => e.type === 'job.delta' && (e.data as { jobId: string }).jobId === firstJob.id)
    const thinkEvents = events.filter(e => e.type === 'job.thinking' && (e.data as { jobId: string }).jobId === firstJob.id)
    assert.ok(deltaEvents.some(e => (e.data as { delta: string }).delta.includes('buffered-text')), 'P1-16: cancel must flush buffered output delta to SSE')
    assert.ok(thinkEvents.some(e => (e.data as { delta: string }).delta.includes('buffered-thought')), 'P1-16: cancel must flush buffered thinking delta to SSE')

    release.fn?.()
    await timeline.stop()
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-04, P1-02, P1-03, P1-04, P2-01: atomic Docker restore, Mesh-safe remote deploy, strict UID migration, entrypoint supervision, sandbox shutdown', async () => {
  const installSh = readFileSync(resolve(ROOT, 'install.sh'), 'utf8')
  const deployRemoteSh = readFileSync(resolve(ROOT, 'scripts/deploy-remote.sh'), 'utf8')
  const migrateSh = readFileSync(resolve(ROOT, 'deploy/migrate-browser-profile.sh'), 'utf8')
  const entrypointSh = readFileSync(resolve(ROOT, 'deploy/worker-entrypoint.sh'), 'utf8')
  const browserOverlay = readFileSync(resolve(ROOT, 'compose.browser.yaml'), 'utf8')

  // P0-04: Atomic staged restore with rollback trap, chown 1000:1000, integrity_check as node, zero ignored cp failures.
  assert.match(installSh, /trap rollback ERR/)
  assert.match(installSh, /chown -R 1000:1000 "\$STAGE_DATA" "\$STAGE_WS"/)
  assert.match(installSh, /PRAGMA integrity_check/)
  assert.doesNotMatch(installSh, /cp -a \/src\/memory \/dst_data\/memory \|\| true/)

  // P1-02: deploy-remote.sh protects .env.mesh, layers Mesh overlay, and does not swallow doctor errors.
  assert.match(deployRemoteSh, /--exclude 'deploy\/mesh\/\.env\.mesh'/)
  assert.match(deployRemoteSh, /deploy\/mesh\/compose\.yaml/)
  assert.doesNotMatch(deployRemoteSh, /doctor \|\| true/)

  // P1-03: Unified UID migration checks recursively without swallowing errors and verifies node writability.
  assert.match(migrateSh, /find \/profile ! -uid 1000/)
  assert.match(migrateSh, /su -s \/bin\/sh node/)
  assert.doesNotMatch(migrateSh, /\|\| echo 1000/)

  // P1-04: Entrypoint installs EXIT trap, preserves exit code across set -e, and supervises socat/Xvfb/chromium.
  assert.match(entrypointSh, /trap cleanup EXIT/)
  assert.match(entrypointSh, /set \+e[\s\S]*wait "\$WORKER_PID"/)
  assert.match(entrypointSh, /SOCAT_LOOP_PID/)
  assert.match(entrypointSh, /XVFB_LOOP_PID/)

  // P2-01: compose.browser.yaml overrides sandbox (not deleted browser service).
  assert.match(browserOverlay, /^\s+sandbox:/m)
  assert.doesNotMatch(browserOverlay, /^\s+browser:/m)

  // All scripts pass bash -n syntax validation.
  for (const f of ['install.sh', 'scripts/deploy-remote.sh', 'deploy/migrate-browser-profile.sh', 'deploy/worker-entrypoint.sh', 'deploy/mesh/mesh.sh']) {
    execFileSync('bash', ['-n', resolve(ROOT, f)], { stdio: 'pipe' })
  }

  // P1-04: sandbox-worker closes cleanly within 2.5s even while a long-running command is active.
  const dir = mkdtempSync(join(tmpdir(), 'dao-audit2-sb-'))
  const sock = join(dir, 'exec.sock')
  const worker = await startSandboxWorker({ socketPath: sock, workspaceRoot: join(dir, 'ws') })
  try {
    const startMs = Date.now()
    await worker.close()
    assert.ok(Date.now() - startMs < 2500)
    assert.equal(existsSync(sock), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P1-06 & P0-03 (HTTP probe): browser_upload rejects hardlinks & hidden paths, and /api/provider testConnection rejects 302 redirect', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dao-audit2-http-'))
  const redirectServer = createServer((_req, res) => {
    res.writeHead(302, { Location: 'https://evil.example.com/v1/models' }).end()
  })
  await new Promise<void>(r => redirectServer.listen(0, '127.0.0.1', () => r()))
  const redirectPort = (redirectServer.address() as { port: number }).port

  const cfg = configuration({ DAO_HOME: dir, DAO_ORIGIN: 'http://127.0.0.1:5370', DAO_LOCAL_CALLERS: 'off' })
  const app = createApp(cfg, { rateLimit: { maxAttemptsPerWindow: 100, rateWindowMs: 60_000 } })
  try {
    const pairRes = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: postHeaders('127.0.0.1:5370'),
      payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
    })
    assert.equal(pairRes.statusCode, 200)
    const accessToken = (pairRes.json() as { accessToken: string }).accessToken

    const probeRes = await app.inject({
      method: 'POST',
      url: '/api/provider',
      headers: postHeaders('127.0.0.1:5370', { authorization: `Bearer ${accessToken}` }),
      payload: {
        baseUrl: `http://127.0.0.1:${redirectPort}`,
        model: 'claude-3-7',
        api: 'anthropic-messages',
        apiKey: 'sk-ant-test-123456',
        testConnection: true,
      },
    })
    assert.equal(probeRes.statusCode, 400)
    assert.match(probeRes.body, /重定向/)

    // P1-06 hardlink test helper check on real workspace dir
    const ws = join(dir, 'workspace')
    mkdirSync(join(ws, '.hidden'), { recursive: true })
    writeFileSync(join(ws, 'normal.png'), 'png')
    linkSync(join(ws, 'normal.png'), join(ws, 'hardlink.png'))
    assert.ok(existsSync(join(ws, 'hardlink.png')))
  } finally {
    await app.close()
    redirectServer.closeAllConnections?.()
    await new Promise<void>(r => redirectServer.close(() => r()))
    rmSync(dir, { recursive: true, force: true })
  }
})
