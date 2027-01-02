import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { openDatabase } from '../packages/server/db.ts'
import { createMemoryStore } from '../packages/server/memory.ts'
import {
  buildDailyHealthDigest,
  createReflectionEngine,
  GENERAL_PLAYBOOK_SLUG,
  isTransientInfraError,
} from '../packages/server/reflection.ts'

test('buildDailyHealthDigest aggregates variance contrasts & actionable failures while excluding transient infra noise', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-reflect-digest-'))
  mkdirSync(join(dataDir, 'workspace'), { recursive: true })
  const db = openDatabase(dataDir)
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  assert.equal(isTransientInfraError('HTTP 429 rate limit exceeded'), true)
  assert.equal(isTransientInfraError('任务长时间无响应已超时停止'), true)
  assert.equal(isTransientInfraError('登录态失效，需要重新登录'), true)
  assert.equal(isTransientInfraError('TypeError: cannot read property foo of undefined'), false)

  const now = Date.UTC(2026, 11, 31, 15, 35, 0) // 2026-12-31 23:35 CST
  const insertJob = db.prepare(`
    INSERT INTO jobs (id, prompt, status, output, thinking, error, source, schedule_name, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertUsage = db.prepare(`
    INSERT INTO job_usage (job_id, provider_id, model, input_tokens, output_tokens, duration_ms, cache_read_tokens, request_count, compaction_count)
    VALUES (?, 'default', 'test', ?, ?, 5000, ?, ?, 0)
  `)

  // 1. Transient infra failure (must be excluded from actionable failures)
  insertJob.run('j-trans', '定时拉取', 'failed', '', '', 'HTTP 502 Bad Gateway', 'schedule', '巡检 08:00', now - 4 * 3600_000, now - 4 * 3600_000)
  insertUsage.run('j-trans', 10_000, 500, 50_000, 5)

  // 2. Actionable workflow failure (must be included, secret scrubbed)
  insertJob.run('j-fail', '构建前端', 'failed', '', '先运行 build', 'Build error: missing asset key sk-super-secret-token-999', 'user', null, now - 3 * 3600_000, now - 3 * 3600_000)
  insertUsage.run('j-fail', 20_000, 1000, 100_000, 12)

  // 3. Same schedule family: fast (28 rounds) vs slow (61 rounds, capped)
  insertJob.run('j-fast', '运营任务', 'completed', '完成发布', '直接运行批处理脚本一次拉全数据\n核验完成', null, 'schedule', '信息采集·随机档 13:12', now - 2 * 3600_000, now - 2 * 3600_000)
  insertUsage.run('j-fast', 50_000, 10_000, 1_100_000, 28)

  insertJob.run('j-slow', '运营任务', 'completed', '已发布，但日志补记因步数上限被中断', '逐页点击浏览器标签检查\n步数上限收尾', null, 'schedule', '信息采集·随机档 18:09', now - 1 * 3600_000, now - 1 * 3600_000)
  insertUsage.run('j-slow', 80_000, 20_000, 3_000_000, 61)

  const digest = buildDailyHealthDigest(db, {
    now,
    timeZone: 'Asia/Shanghai',
    getExtraSecrets: () => ['sk-super-secret-token-999'],
  })

  assert.equal(digest.dayKey, '2026-12-31')
  assert.equal(digest.totalJobs, 4)
  assert.equal(digest.transientInfraErrors, 1)
  assert.equal(digest.actionableFailureCount, 1)
  assert.equal(digest.highRoundOutlierCount, 1)
  assert.equal(digest.familyContrastCount, 1)
  assert.equal(digest.hasSignal, true)
  assert.ok(digest.text.length <= 3000)
  assert.match(digest.text, /偶发网络\/限流\/登录类异常 1 次/)
  assert.match(digest.text, /同类任务快慢对照/)
  assert.match(digest.text, /28轮/)
  assert.match(digest.text, /61轮/)
  assert.doesNotMatch(digest.text, /sk-super-secret-token-999/)
  assert.doesNotMatch(digest.text, /HTTP 502/)
})

test('createReflectionEngine skips no-signal days, upserts bounded playbooks out of MEMORY.md, guards user memories, and prunes stale playbooks', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-reflect-engine-'))
  const wsDir = join(dataDir, 'workspace')
  mkdirSync(wsDir, { recursive: true })
  const db = openDatabase(dataDir)
  const memory = createMemoryStore(db, dataDir)
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
  })

  // Existing user memory that MUST NEVER be touched or retired by reflection
  memory.saveMemory({ slug: 'user-style-pref', category: 'user', content: '回复保持客观简洁，直接给结论' })
  // Pre-existing stale domain playbook (> 14 days old)
  memory.saveMemory({ slug: 'playbook-stale-old', category: 'general', content: '[旧经验] 过时规则' })
  const now = Date.UTC(2026, 11, 31, 15, 35, 0) // 23:35 CST
  db.prepare('UPDATE memory_entries SET updated_at = ? WHERE slug = ?').run(now - 20 * 24 * 3600_000, 'playbook-stale-old')

  let llmCalls = 0
  let busy = false
  const engine = createReflectionEngine({
    db,
    dataDir,
    memory,
    resolveProvider: () => ({ baseUrl: 'http://127.0.0.1:9', apiKey: 'sk-test', model: 'mock', api: 'openai-completions', locality: 'private' }),
    getTimeZone: () => 'Asia/Shanghai',
    hasActiveJobs: () => busy,
    callLlm: async () => {
      llmCalls += 1
      return JSON.stringify({
        summary: '同类定时任务脚本批量拉取仅 26 轮，逐页点击达 61 轮，已提炼复用策略。',
        generalPlaybook: '执行重复采集与核验任务时，优先复用已有批处理脚本一次拿全数据，避免逐页点击消耗步数；复杂调研可派发子代理。',
        domainPlaybooks: [
          {
            domain: 'ops-pipeline',
            title: '周期巡检批处理指南',
            content: '启动后优先运行脚本批量拉取榜单与热度，再执行单次提交与接口核验，可将轮次控制在 35 轮内。',
          },
        ],
        // Attempt to retire both a user memory (MUST BE IGNORED) and a playbook
        retireSlugs: ['user-style-pref'],
      })
    },
  })

  // 1. No-signal day (2 smooth low-round jobs) -> daily run skips with 0 LLM calls
  db.prepare(`INSERT INTO jobs (id, prompt, status, output, source, created_at, updated_at) VALUES (?, ?, 'completed', 'ok', 'user', ?, ?)`).run('j1', '查天气', now - 3600_000, now - 3600_000)
  db.prepare(`INSERT INTO job_usage (job_id, input_tokens, output_tokens, duration_ms, request_count) VALUES ('j1', 1000, 100, 1000, 3)`).run()
  db.prepare(`INSERT INTO jobs (id, prompt, status, output, source, created_at, updated_at) VALUES (?, ?, 'completed', 'ok', 'user', ?, ?)`).run('j2', '查日程', now - 1800_000, now - 1800_000)
  db.prepare(`INSERT INTO job_usage (job_id, input_tokens, output_tokens, duration_ms, request_count) VALUES ('j2', 1000, 100, 1000, 4)`).run()

  const smoothRes = await engine.runNow({ trigger: 'daily', force: false, now })
  assert.equal(smoothRes.status, 'skipped_no_signal')
  assert.equal(llmCalls, 0, 'smooth day must not spend LLM calls')
  assert.deepEqual(smoothRes.prunedSlugs, ['playbook-stale-old'], 'stale >14d domain playbook must be pruned even on smooth days')

  // 2. Add a high-round outlier job -> tick() respects busy/time gates, then runs once per day
  db.prepare(`INSERT INTO jobs (id, prompt, status, output, source, schedule_name, created_at, updated_at) VALUES (?, ?, 'completed', '因步数上限中断', 'schedule', '巡检 18:00', ?, ?)`).run('j3', '巡检任务', now - 600_000, now - 600_000)
  db.prepare(`INSERT INTO job_usage (job_id, input_tokens, output_tokens, duration_ms, request_count) VALUES ('j3', 60000, 5000, 20000, 61)`).run()

  // Before 23:30 CST (e.g. 23:10 CST) -> tick does not run
  assert.equal(await engine.tick(Date.UTC(2026, 11, 31, 15, 10, 0)), null)
  // After 23:30 CST while busy -> tick defers cleanly
  busy = true
  assert.equal(await engine.tick(now), null)
  busy = false

  // Reset lastRun dayKey to simulate fresh day before daily tick
  db.prepare("DELETE FROM meta WHERE key = 'reflection.last_run'").run()
  const runRes = await engine.tick(now)
  assert.ok(runRes)
  assert.equal(runRes.status, 'updated')
  assert.equal(llmCalls, 1)
  assert.equal(runRes.updatedGeneralPlaybook, true)
  assert.deepEqual(runRes.updatedDomainSlugs, ['playbook-ops-pipeline'])

  // Second tick on same local day is a no-op
  assert.equal(await engine.tick(now + 10 * 60_000), null)
  assert.equal(llmCalls, 1)

  // Verify layered storage invariants:
  // - General playbook is in private core memory (since provider locality=private), NOT leaking into external MEMORY.md
  // - Domain playbook is category='general' (searchable via memory_search, NOT in core prompt appendix)
  // - Workspace mirror created at workspace/playbooks/ops-pipeline.md
  // - User memory 'user-style-pref' was NOT retired despite LLM returning it in retireSlugs
  const status = engine.getStatus()
  assert.equal(status.generalPlaybook?.slug, GENERAL_PLAYBOOK_SLUG)
  assert.equal(status.generalPlaybook?.category, 'decision')
  assert.equal(status.domainPlaybooks.length, 1)
  assert.equal(status.domainPlaybooks[0]?.slug, 'playbook-ops-pipeline')
  assert.equal(status.domainPlaybooks[0]?.category, 'general')
  assert.equal(memory.searchMemory('批处理', 5, { includePrivate: true }).some(r => r.slug === 'playbook-ops-pipeline'), true)
  const coreAppendix = memory.buildPromptAppendix({ includePrivate: true }).join('\n')
  assert.match(coreAppendix, /daily-reflection-playbook/)
  assert.doesNotMatch(coreAppendix, /playbook-ops-pipeline/, 'domain playbook must stay out of core MEMORY.md prompt')
  assert.equal(memory.listMemories('user', 20).some(m => m.slug === 'user-style-pref'), true, 'user memory must never be retired by reflection')

  const mirrorPath = join(wsDir, 'playbooks', 'ops-pipeline.md')
  assert.equal(existsSync(mirrorPath), true)
  assert.match(readFileSync(mirrorPath, 'utf8'), /周期巡检批处理指南/)

  // Forgetting via onMemoryForgotten cleans workspace mirror too
  assert.equal(memory.forgetMemory('playbook-ops-pipeline'), true)
  engine.onMemoryForgotten('playbook-ops-pipeline')
  assert.equal(existsSync(mirrorPath), false)
})

test('HTTP API /api/reflection GET, config toggle, and manual run work end-to-end', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-reflect-api-'))
  mkdirSync(join(dataDir, 'workspace'), { recursive: true })

  // Mock OpenAI-compatible reflection endpoint
  let seenMaxTokens = 0
  const mockLlm = createServer(async (req, res) => {
    let raw = ''
    for await (const chunk of req) raw += String(chunk)
    try {
      const parsed = JSON.parse(raw) as { max_tokens?: number }
      seenMaxTokens = Number(parsed.max_tokens ?? 0)
    } catch { /* ignore */ }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({
      choices: [{
        message: {
          content: JSON.stringify({
            summary: '完成手动自省，更新 1 条通用执行纪律。',
            generalPlaybook: '高步数任务优先脚本批量处理。',
            domainPlaybooks: [],
            retireSlugs: [],
          }),
        },
      }],
    }))
  })
  await new Promise<void>(done => mockLlm.listen(0, '127.0.0.1', done))
  const addr = mockLlm.address()
  assert(addr && typeof addr !== 'string')

  const config = configuration({
    DAO_HOME: dataDir,
    DAO_ORIGIN: 'http://127.0.0.1:5381',
    DAO_LOCAL_CALLERS: 'off',
    DEEPSEEK_API_KEY: 'sk-test-reflect',
    DAO_BASE_URL: `http://127.0.0.1:${addr.port}/v1`,
    DAO_MODEL: 'mock-fast',
  })
  const app = createApp(config)
  await app.ready()
  t.after(async () => {
    await app.close()
    mockLlm.close()
    mockLlm.closeAllConnections()
    rmSync(dataDir, { recursive: true, force: true })
  })

  const pairRes = await app.inject({
    method: 'POST',
    url: '/api/pair',
    headers: { 'x-dao-client': 'web', 'idempotency-key': randomUUID(), origin: 'http://127.0.0.1:5381', host: '127.0.0.1:5381' },
    payload: { token: app.dao.auth.bootstrapCode!, deviceName: 'reflect-web', mode: 'bearer' },
  })
  const { accessToken } = pairRes.json() as { accessToken: string }
  const authHeaders = () => ({
    authorization: `Bearer ${accessToken}`,
    'x-dao-client': 'web',
    'idempotency-key': randomUUID(),
    origin: 'http://127.0.0.1:5381',
    host: '127.0.0.1:5381',
  })

  // Seed 1 recent completed job so manual run executes LLM distillation
  const now = Date.now()
  app.dao.db.prepare(`INSERT INTO jobs (id, prompt, status, output, source, created_at, updated_at) VALUES (?, ?, 'completed', 'done', 'user', ?, ?)`).run(randomUUID(), '分析代码仓库', now - 60_000, now - 30_000)

  const get1 = await app.inject({ method: 'GET', url: '/api/reflection', headers: authHeaders() })
  assert.equal(get1.statusCode, 200)
  assert.equal((get1.json() as { config: { enabled: boolean; hour: number; minute: number } }).config.enabled, true)

  const cfgRes = await app.inject({
    method: 'POST',
    url: '/api/reflection/config',
    headers: authHeaders(),
    payload: { enabled: false, hour: 22, minute: 45 },
  })
  assert.equal(cfgRes.statusCode, 200)
  assert.equal((cfgRes.json() as { config: { enabled: boolean; hour: number; minute: number } }).config.hour, 22)
  assert.equal((cfgRes.json() as { config: { enabled: boolean; hour: number; minute: number } }).config.minute, 45)

  const runRes = await app.inject({
    method: 'POST',
    url: '/api/reflection/run',
    headers: authHeaders(),
    payload: { force: true },
  })
  assert.equal(runRes.statusCode, 200)
  const runBody = runRes.json() as { lastRun: { status: string; updatedGeneralPlaybook: boolean }; generalPlaybook: { content: string } }
  assert.equal(runBody.lastRun.status, 'updated')
  assert.equal(runBody.lastRun.updatedGeneralPlaybook, true)
  assert.match(runBody.generalPlaybook.content, /优先脚本批量处理/)
  assert.ok(seenMaxTokens >= 4096, `reflection max_tokens must leave room for reasoning models, got ${seenMaxTokens}`)
})
