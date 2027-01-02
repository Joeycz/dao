import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { computeNextCron, parseOneShotTime, previewNextCronRuns, zoneOrNull } from '../packages/server/cron-tz.ts'
import { openDatabase, SCHEMA_VERSION } from '../packages/server/db.ts'
import { createMemoryStore } from '../packages/server/memory.ts'
import { createAuditNotificationSink } from '../packages/server/notify.ts'
import { runLocalShellCommand } from '../packages/server/sandbox-worker.ts'
import { createScheduleTools } from '../packages/server/schedule-tools.ts'
import { createScheduler } from '../packages/server/scheduler.ts'
import { createTimeline } from '../packages/server/timeline.ts'

test('cron-tz: IANA timezone wall clock, Sunday=7, crontab(5) dom/dow OR, leap day Feb 29, and DST spring-forward/fall-back', () => {
  assert.equal(zoneOrNull('Asia/Shanghai'), 'Asia/Shanghai')
  assert.equal(zoneOrNull('Invalid/Nowhere'), null)

  // 1. Asia/Shanghai 09:00 equals UTC 01:00 (regardless of server TZ)
  const fromUtc = Date.parse('2026-12-26T00:30:00Z') // 08:30 Shanghai
  const nextShanghai = computeNextCron('0 9 * * *', fromUtc, 'Asia/Shanghai')
  assert.equal(nextShanghai, Date.parse('2026-12-26T01:00:00Z'))

  // 2. Sunday=7 and weekend range "6-7"
  const satMorning = Date.parse('2026-12-26T00:00:00Z') // Sat 08:00 Shanghai
  const nextSun = computeNextCron('0 10 * * 7', satMorning, 'Asia/Shanghai')
  assert.equal(nextSun, Date.parse('2026-12-27T02:00:00Z')) // Sun 10:00 Shanghai

  // 3. crontab(5) lexical OR when both dom and dow are restricted:
  // "0 9 15 * 1" -> matches either the 15th OR any Monday!
  const dec13Sun = Date.parse('2026-12-13T00:00:00Z') // Sun 08:00 Shanghai
  const nextOr = computeNextCron('0 9 15 * 1', dec13Sun, 'Asia/Shanghai')
  assert.equal(nextOr, Date.parse('2026-12-14T01:00:00Z')) // Mon Dec 14 09:00 Shanghai (matches dow=1!)

  // 4. Leap day Feb 29 (2028 is leap year)
  const nextLeap = computeNextCron('0 9 29 2 *', Date.parse('2026-12-26T00:00:00Z'), 'Asia/Shanghai')
  assert.equal(nextLeap, Date.parse('2028-02-29T01:00:00Z'))

  // 5. DST Spring-Forward in America/New_York (2026-03-08 02:00 -> 03:00 skipped):
  // Fixed 02:30 shifts forward to 03:30 EDT (07:30Z) and runs once rather than being dropped!
  const beforeSpring = Date.parse('2026-03-08T06:00:00Z') // 01:00 EST
  const springRun = computeNextCron('30 2 * * *', beforeSpring, 'America/New_York')
  assert.equal(springRun, Date.parse('2026-03-08T07:30:00Z')) // 03:30 EDT

  // 6. DST Fall-Back in America/New_York (2026-11-01 02:00 -> 01:00 repeated):
  // Fixed 01:30 runs ONCE on the first occurrence (05:30Z EDT), and the next run after 05:30Z is Nov 2 (NOT 06:30Z EST!).
  const beforeFall = Date.parse('2026-11-01T04:00:00Z') // 00:00 EDT
  const fallFirst = computeNextCron('30 1 * * *', beforeFall, 'America/New_York')
  assert.equal(fallFirst, Date.parse('2026-11-01T05:30:00Z')) // 01:30 EDT
  const fallAfterFirst = computeNextCron('30 1 * * *', fallFirst!, 'America/New_York')
  assert.equal(fallAfterFirst, Date.parse('2026-11-02T06:30:00Z')) // Next day 01:30 EST

  // 7. One-shot local wall-clock parsing in Asia/Shanghai
  assert.equal(parseOneShotTime('2026-12-26 20:30', 'Asia/Shanghai'), Date.parse('2026-12-26T12:30:00Z'))
  assert.equal(previewNextCronRuns('0 9 * * *', 3, fromUtc, 'Asia/Shanghai').length, 3)
})

test('scheduler: default catch-up (run_once) with zero duplicates, overlap skip, failure notification + auto-pause, timezone replan, and agent schedule tools', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-sched-v6-'))
  mkdirSync(join(home, 'workspace'), { recursive: true })
  const db = openDatabase(home)
  assert.equal(Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION)

  try {
    const cfg = configuration({ DAO_HOME: home, DAO_LOCAL_CALLERS: '0', DAO_SILENCE_TIMEOUT_MS: '5000' })
    const failedNotices: Array<{ scheduleId: string; consecutiveFailures: number; autoPaused: boolean }> = []
    let failNext = false
    let holdJob = false
    let releaseHeld: () => void = () => {}
    const enqueuedPrompts: string[] = []

    const notify = createAuditNotificationSink(db)
    const wrappedNotify = {
      ...notify,
      onScheduleFailed(info: { scheduleId: string; name: string; jobId?: string | null; consecutiveFailures: number; autoPaused: boolean; reason?: string }) {
        failedNotices.push({ scheduleId: info.scheduleId, consecutiveFailures: info.consecutiveFailures, autoPaused: info.autoPaused })
        notify.onScheduleFailed?.(info)
      },
    }

    let schedulerRef: ReturnType<typeof createScheduler> | null = null
    const timeline = createTimeline({
      db,
      config: cfg,
      memory: createMemoryStore(db, home),
      notify: wrappedNotify,
      isConfigured: () => true,
      onEvent() {},
      executor: {
        id: 'mock',
        displayName: 'Mock',
        async run(input, hooks) {
          enqueuedPrompts.push(input.prompt)
          if (holdJob) {
            await new Promise<void>(r => {
              releaseHeld = r
              hooks.signal.addEventListener('abort', () => r(), { once: true })
            })
          }
          if (failNext) throw new Error('登录态已失效')
          hooks.onText('发布完成')
        },
      },
      onJobDone(job) {
        schedulerRef?.onJobCompleted(job)
      },
    })
    timeline.start()

    const scheduler = createScheduler({
      db,
      dataDir: home,
      notify: wrappedNotify,
      timeline,
      getSecrets: () => [],
      isConfigured: () => true,
      maxConsecutiveFailures: 2,
    })
    schedulerRef = scheduler

    // 1. Silent timezone sync + floating schedule replan
    const tzRes = scheduler.setUserTimeZone('Asia/Shanghai', 'Dao Desktop')
    assert.equal(tzRes.timeZone, 'Asia/Shanghai')
    const daily = scheduler.upsert({
      name: '每日早报推送',
      cronExpr: '0 9 * * *',
      prompt: '发布一条每日早报动态',
    })
    assert.equal(daily.effectiveTimeZone, 'Asia/Shanghai')
    assert.equal(daily.misfirePolicy, 'run_once')

    // Change user timezone -> floating schedule replans automatically!
    const replan = scheduler.setUserTimeZone('America/New_York', 'Dao Desktop')
    assert.equal(replan.replanned, 1)
    assert.equal(scheduler.get(daily.id)!.effectiveTimeZone, 'America/New_York')
    scheduler.setUserTimeZone('Asia/Shanghai', 'Dao Desktop')

    // 2. Missed schedule (2 hours late!) -> default `run_once` catches up ONCE and advances next_run_at (never duplicates!)
    const twoHoursAgo = Date.now() - 2 * 3600_000
    db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(twoHoursAgo, daily.id)
    await scheduler.tick(Date.now())
    await scheduler.tick(Date.now()) // Immediate second tick must NOT fire again!
    for (let i = 0; i < 40 && enqueuedPrompts.length < 1; i++) await new Promise(r => setTimeout(r, 20))
    for (let i = 0; i < 40 && scheduler.get(daily.id)!.lastStatus !== 'completed'; i++) await new Promise(r => setTimeout(r, 20))
    assert.equal(enqueuedPrompts.length, 1, 'missed run_once schedule must catch up exactly once')
    assert.equal(scheduler.get(daily.id)!.lastStatus, 'completed')
    assert.ok(scheduler.get(daily.id)!.nextRunAt! > Date.now())

    // 3. Overlap protection: while previous job is still running, next due tick records skipped_overlap and does NOT stack!
    holdJob = true
    const past1 = Date.now() - 10_000
    db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(past1, daily.id)
    await scheduler.tick(Date.now())
    await new Promise(r => setTimeout(r, 40))
    const past2 = Date.now() - 5_000
    db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(past2, daily.id)
    await scheduler.tick(Date.now())
    assert.equal(scheduler.get(daily.id)!.lastStatus, 'skipped_overlap')
    assert.equal(enqueuedPrompts.length, 2, 'overlap tick must not enqueue a stacked job')
    holdJob = false
    releaseHeld()
    for (let i = 0; i < 40 && scheduler.get(daily.id)!.runningJobId !== null; i++) await new Promise(r => setTimeout(r, 20))

    // 4. Consecutive failure notification + auto-pause (maxConsecutiveFailures = 2)
    failNext = true
    db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(Date.now() - 3_000, daily.id)
    await scheduler.tick(Date.now())
    for (let i = 0; i < 40 && failedNotices.length < 1; i++) await new Promise(r => setTimeout(r, 25))
    assert.equal(failedNotices[0]!.autoPaused, false)
    assert.equal(scheduler.get(daily.id)!.enabled, true)

    db.prepare('UPDATE schedules SET next_run_at = ? WHERE id = ?').run(Date.now() - 2_000, daily.id)
    await scheduler.tick(Date.now())
    for (let i = 0; i < 40 && failedNotices.length < 2; i++) await new Promise(r => setTimeout(r, 25))
    assert.equal(failedNotices[1]!.autoPaused, true)
    assert.equal(scheduler.get(daily.id)!.enabled, false, 'repeated failures must auto-pause instead of infinite retry')
    assert.match(scheduler.get(daily.id)!.pausedReason ?? '', /连续失败 2 次/)

    // Manual resume clears failure count & pausedReason
    const resumed = scheduler.toggle(daily.id, true, 'owner')!
    assert.equal(resumed.enabled, true)
    assert.equal(resumed.consecutiveFailures, 0)
    assert.equal(resumed.pausedReason, null)

    // 5. Agent schedule tools (no confirmation popup, supports one-shot & cron, blocks <5m runaway loop)
    failNext = false
    let sideEffects = 0
    const tools = createScheduleTools(() => scheduler)({
      jobId: 'j-agent',
      workspaceRoot: join(home, 'workspace'),
      dataDir: home,
      hooks: { signal: new AbortController().signal, onText() {}, onActivity() {}, onCheckpoint() {}, approve: async () => false },
      getSecrets: () => [],
      onSideEffect: () => { sideEffects++ },
    })
    const upsertTool = tools.find(t => t.name === 'schedule_upsert')!
    // Runaway every-minute cron rejected
    await assert.rejects(
      upsertTool.execute('c1', { name: '狂发', cronExpr: '* * * * *', prompt: 'spam' }, undefined, undefined, undefined as never),
      /5 分钟/,
    )
    // One-shot schedule created cleanly without approval
    const futureStr = `${new Date().getUTCFullYear() + 1}-01-01 20:30`
    const resOnce = await upsertTool.execute('c2', { name: '元旦动态', kind: 'once', runAt: futureStr, prompt: '新年快乐' }, undefined, undefined, undefined as never)
    assert.match((resOnce.content[0] as { text: string }).text, /已保存定时任务/)
    assert.equal(sideEffects, 1)

    // 6. Sandbox shell TZ propagation: `date +%z` reflects Asia/Shanghai (+0800)!
    let out = ''
    const shRes = await runLocalShellCommand({
      command: 'date +%z',
      workspaceRoot: join(home, 'workspace'),
      jobId: 'tz-check',
      tz: 'Asia/Shanghai',
      onData: buf => { out += buf.toString('utf8') },
    })
    assert.equal(shRes.exitCode, 0)
    assert.equal(out.trim(), '+0800')

    await timeline.stop()
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('HTTP API: POST /api/settings/time-zone, /api/schedules one-shot + toggle, and GET /api/jobs exposes userTimeZone', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-sched-api-'))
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

    const tzRes = await app.inject({
      method: 'POST',
      url: '/api/settings/time-zone',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { timeZone: 'Asia/Shanghai' },
    })
    assert.equal(tzRes.statusCode, 200)
    assert.equal(tzRes.json().timeZone, 'Asia/Shanghai')

    const jobsRes = await app.inject({ method: 'GET', url: '/api/jobs', headers: authHdr })
    assert.equal(jobsRes.json().userTimeZone, 'Asia/Shanghai')

    const createOnce = await app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { name: '今晚定时发布', kind: 'once', runAt: '2027-06-01 20:00', prompt: '发布内容' },
    })
    assert.equal(createOnce.statusCode, 200)
    const id = createOnce.json().schedule.id as string
    assert.equal(createOnce.json().schedule.kind, 'once')
    assert.equal(createOnce.json().schedule.effectiveTimeZone, 'Asia/Shanghai')

    const pauseRes = await app.inject({
      method: 'POST',
      url: `/api/schedules/${id}/toggle`,
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { enabled: false },
    })
    assert.equal(pauseRes.statusCode, 200)
    assert.equal(pauseRes.json().schedule.enabled, false)
  } finally {
    await app.close()
    rmSync(home, { recursive: true, force: true })
  }
})

test('SQLite v10 structured schedule metadata: persists source/scheduleName, strips schedule prompt from client API, and backfills v9 via schedule_runs + audit_events', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-sched-v10-'))
  try {
    // 1. Live scheduled run stores structured source='schedule', scheduleId, scheduleName and redacts internal prompt on GET /api/jobs.
    let executedPrompt = ''
    const app = createApp(configuration({ DAO_HOME: home, DEEPSEEK_API_KEY: 'test-key', DAO_LOCAL_CALLERS: '0' }), {
      executor: {
        id: 'stub',
        displayName: 'Stub',
        async run(input, hooks) {
          executedPrompt = input.prompt
          hooks.onText('定时执行完成')
        },
      },
    })
    const host = '127.0.0.1:5370'
    const pair = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
    })
    const authHdr = { host, authorization: `Bearer ${pair.json().accessToken}`, 'x-dao-client': 'test' }

    const created = await app.inject({
      method: 'POST',
      url: '/api/schedules',
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: { name: '早报巡检', cronExpr: '0 9 * * *', prompt: '内部执行规则：读取 /workspace/secret-plan.md' },
    })
    const schedId = created.json().schedule.id as string

    const runRes = await app.inject({
      method: 'POST',
      url: `/api/schedules/${schedId}/run`,
      headers: { ...authHdr, 'idempotency-key': randomUUID() },
      payload: {},
    })
    assert.equal(runRes.statusCode, 200)
    await new Promise(r => setTimeout(r, 80))

    assert.match(executedPrompt, /内部执行规则/, 'executor must still receive the full schedule prompt')
    const jobsRes = await app.inject({ method: 'GET', url: '/api/jobs', headers: authHdr })
    const job = jobsRes.json().jobs[0]
    assert.equal(job.source, 'schedule')
    assert.equal(job.scheduleId, schedId)
    assert.equal(job.scheduleName, '早报巡检')
    assert.equal(job.prompt, '', 'GET /api/jobs must not ship internal schedule prompt instructions to client UI')
    await app.close()

    // 2. Simulate v9 database backfill from BOTH schedule_runs AND audit_events (for deleted schedules) without prefix regex.
    const db = openDatabase(home)
    // Add a second job representing a deleted schedule whose only authoritative trace is audit_events.
    const deletedJobId = randomUUID()
    db.prepare(`
      INSERT INTO jobs (id, prompt, source, schedule_id, schedule_name, status, output, executor, created_at, updated_at)
      VALUES (?, 'legacy prompt', 'user', NULL, NULL, 'completed', 'ok', 'pi', 1000, 1000)
    `).run(deletedJobId)
    db.prepare(`
      INSERT INTO audit_events (actor, event_type, job_id, approval_id, detail_json, created_at)
      VALUES ('scheduler', 'schedule.triggered', ?, NULL, ?, 1000)
    `).run(deletedJobId, JSON.stringify({ id: 'deleted-sched-1', name: '已删除的旧定时任务' }))
    // Reset first job's v10 columns + user_version=9 to re-run migrateToV10 cleanly.
    db.exec("UPDATE jobs SET source = 'user', schedule_id = NULL, schedule_name = NULL; PRAGMA user_version = 9;")
    db.close()

    const migrated = openDatabase(home)
    assert.equal(Number((migrated.prepare('PRAGMA user_version').get() as { user_version: number }).user_version), SCHEMA_VERSION)
    const rows = migrated.prepare('SELECT id, source, schedule_id, schedule_name FROM jobs ORDER BY seq ASC').all() as Array<{
      id: string; source: string; schedule_id: string | null; schedule_name: string | null
    }>
    assert.equal(rows[0]?.source, 'schedule')
    assert.equal(rows[0]?.schedule_id, schedId)
    assert.equal(rows[0]?.schedule_name, '早报巡检')
    assert.equal(rows[1]?.id, deletedJobId)
    assert.equal(rows[1]?.source, 'schedule')
    assert.equal(rows[1]?.schedule_id, 'deleted-sched-1')
    assert.equal(rows[1]?.schedule_name, '已删除的旧定时任务')
    migrated.close()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
