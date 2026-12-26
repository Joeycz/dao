import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type {
  Job,
  ScheduleEntry,
  ScheduleKind,
  ScheduleMisfirePolicy,
  ScheduleRunEntry,
  ScheduleRunStatus,
} from '../shared/protocol.ts'
import type { OrgPolicy } from './config.ts'
import {
  computeNextCron,
  parseCronExpression,
  parseOneShotTime,
  previewNextCronRuns,
  serverTimeZone,
  wallOf,
  zoneOrNull,
} from './cron-tz.ts'
import { recordAudit } from './db.ts'
import type { NotificationSink } from './notify.ts'
import { createLocalSandboxedBashOperations, createRemoteSandboxBashOperations } from './sandbox-worker.ts'
import type { Timeline } from './timeline.ts'

export { parseCronExpression }

const TICK_INTERVAL_MS = 15_000
const SKIP_MISFIRE_GRACE_MS = 15 * 60 * 1000
const MAX_CONSECUTIVE_FAILURES_BEFORE_PAUSE = 2
const MAX_RECENT_RUNS_PER_SCHEDULE = 8

interface ScheduleRow {
  id: string
  name: string
  kind: ScheduleKind
  cron_expr: string
  run_at: number | null
  time_zone: string | null
  misfire_policy: ScheduleMisfirePolicy
  gate_command: string | null
  prompt: string
  enabled: number
  consecutive_failures: number
  paused_reason: string | null
  running_job_id: string | null
  last_scheduled_for: number | null
  last_run_at: number | null
  last_status: string | null
  last_gate_skipped: number
  next_run_at: number | null
  updated_at: number
}

interface ScheduleRunRow {
  id: number
  schedule_id: string
  scheduled_for: number
  started_at: number
  finished_at: number | null
  trigger: 'scheduled' | 'manual'
  status: ScheduleRunStatus
  job_id: string | null
  error: string | null
}

/** Backward-compatible wall-clock match helper (supports explicit IANA timezone or host local time). */
export function matchesCron(expr: string, date: Date, tz?: string | null): boolean {
  const parsed = parseCronExpression(expr)
  const zone = zoneOrNull(tz) ?? undefined
  const wall = new Date(wallOf(date.getTime(), zone))
  if (!Number.isFinite(wall.getTime())) return false
  const domMatch = parsed.daysOfMonth.has(wall.getUTCDate())
  const dowMatch = parsed.daysOfWeek.has(wall.getUTCDay())
  const dayOk = (parsed.domRestricted && parsed.dowRestricted)
    ? (domMatch || dowMatch)
    : (domMatch && dowMatch)
  return (
    parsed.months.has(wall.getUTCMonth() + 1)
    && dayOk
    && parsed.hours.has(wall.getUTCHours())
    && parsed.minutes.has(wall.getUTCMinutes())
  )
}

/** Backward-compatible next-run helper backed by wall-clock IANA timezone engine. */
export function computeNextRun(expr: string, fromMs = Date.now(), tz?: string | null): number | null {
  return computeNextCron(expr, fromMs, tz)
}

function rowToRun(row: ScheduleRunRow): ScheduleRunEntry {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    scheduledFor: row.scheduled_for,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    trigger: row.trigger,
    status: row.status,
    jobId: row.job_id,
    error: row.error,
  }
}

export function createScheduler(options: {
  db: DatabaseSync
  dataDir: string
  sandboxSocket?: string
  orgPolicy?: OrgPolicy
  notify?: NotificationSink
  timeline: Timeline
  getSecrets: () => string[]
  isConfigured: () => boolean
  tickIntervalMs?: number
  skipMisfireGraceMs?: number
  maxConsecutiveFailures?: number
}) {
  const { db, dataDir, sandboxSocket, orgPolicy, notify, timeline, getSecrets, isConfigured } = options
  const tickIntervalMs = options.tickIntervalMs ?? TICK_INTERVAL_MS
  const skipMisfireGraceMs = options.skipMisfireGraceMs ?? SKIP_MISFIRE_GRACE_MS
  const maxFailures = options.maxConsecutiveFailures ?? MAX_CONSECUTIVE_FAILURES_BEFORE_PAUSE
  const workspaceRoot = resolve(dataDir, 'workspace')
  let timer: NodeJS.Timeout | undefined
  let ticking = false

  function getUserTimeZone(): string | null {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'user_time_zone'").get() as { value: string } | undefined
    return row ? zoneOrNull(row.value) : null
  }

  function resolveEffectiveZone(explicitTz: string | null | undefined): string {
    return zoneOrNull(explicitTz) ?? getUserTimeZone() ?? serverTimeZone()
  }

  function computeScheduleNextRun(
    kind: ScheduleKind,
    cronExpr: string,
    runAt: number | null,
    tz: string | null,
    fromMs: number,
  ): number | null {
    if (kind === 'once') {
      return runAt !== null && runAt > fromMs ? runAt : null
    }
    return computeNextCron(cronExpr, fromMs, resolveEffectiveZone(tz))
  }

  /**
   * Records the user's current device timezone (silently reported by Web/Desktop on connect).
   * Automatically replans floating schedules (where `time_zone IS NULL`) whose next run is still in the future.
   */
  function setUserTimeZone(rawTz: string, actor = 'client'): { timeZone: string; replanned: number } {
    const tz = zoneOrNull(rawTz)
    if (!tz) throw new Error('无效的 IANA 时区名称')
    const prev = getUserTimeZone()
    if (prev === tz) return { timeZone: tz, replanned: 0 }

    db.prepare(
      "INSERT INTO meta (key, value) VALUES ('user_time_zone', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).run(tz)

    const now = Date.now()
    const rows = db.prepare("SELECT * FROM schedules WHERE enabled = 1 AND kind = 'cron' AND time_zone IS NULL").all() as unknown as ScheduleRow[]
    let replanned = 0
    for (const row of rows) {
      // Do not overwrite an already-due schedule so catch-up runs are never lost across timezone sync.
      if (row.next_run_at !== null && row.next_run_at <= now) continue
      const next = computeNextCron(row.cron_expr, now, tz)
      if (next !== null && next !== row.next_run_at) {
        db.prepare('UPDATE schedules SET next_run_at = ?, updated_at = ? WHERE id = ?').run(next, now, row.id)
        replanned++
      }
    }
    recordAudit(db, actor, 'settings.timezone_updated', { prev, next: tz, replanned })
    return { timeZone: tz, replanned }
  }

  function listRecentRuns(scheduleId: string): ScheduleRunEntry[] {
    const rows = db.prepare(
      'SELECT * FROM schedule_runs WHERE schedule_id = ? ORDER BY started_at DESC, id DESC LIMIT ?',
    ).all(scheduleId, MAX_RECENT_RUNS_PER_SCHEDULE) as unknown as ScheduleRunRow[]
    return rows.map(rowToRun)
  }

  function rowToEntry(row: ScheduleRow): ScheduleEntry {
    const kind: ScheduleKind = row.kind === 'once' ? 'once' : 'cron'
    const effectiveTimeZone = resolveEffectiveZone(row.time_zone)
    const now = Date.now()
    let nextRuns: number[] = []
    if (row.enabled === 1) {
      if (kind === 'once') {
        if (row.next_run_at !== null) nextRuns = [row.next_run_at]
      } else {
        try {
          nextRuns = previewNextCronRuns(row.cron_expr, 3, now, effectiveTimeZone)
        } catch { /* ignore malformed legacy cron */ }
      }
    }
    return {
      id: row.id,
      name: row.name,
      kind,
      cronExpr: row.cron_expr,
      runAt: row.run_at,
      timeZone: row.time_zone,
      effectiveTimeZone,
      misfirePolicy: row.misfire_policy === 'skip' ? 'skip' : 'run_once',
      gateCommand: row.gate_command,
      prompt: row.prompt,
      enabled: row.enabled === 1,
      consecutiveFailures: row.consecutive_failures ?? 0,
      pausedReason: row.paused_reason ?? null,
      runningJobId: row.running_job_id ?? null,
      lastRunAt: row.last_run_at,
      lastStatus: row.last_status,
      lastGateSkipped: row.last_gate_skipped === 1,
      nextRunAt: row.next_run_at,
      nextRuns,
      recentRuns: listRecentRuns(row.id),
      updatedAt: row.updated_at,
    }
  }

  function list(): ScheduleEntry[] {
    const rows = db.prepare('SELECT * FROM schedules ORDER BY updated_at DESC').all() as unknown as ScheduleRow[]
    return rows.map(rowToEntry)
  }

  function get(id: string): ScheduleEntry | null {
    const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as unknown as ScheduleRow | undefined
    return row ? rowToEntry(row) : null
  }

  function upsert(input: {
    id?: string
    name: string
    kind?: ScheduleKind
    cronExpr?: string
    runAt?: string | number | null
    timeZone?: string | null
    misfirePolicy?: ScheduleMisfirePolicy
    gateCommand?: string | null
    prompt: string
    enabled?: boolean
  }, actor = 'owner'): ScheduleEntry {
    const id = (input.id?.trim() || randomUUID().slice(0, 12)).slice(0, 64)
    const existing = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as unknown as ScheduleRow | undefined
    const name = input.name.trim().slice(0, 64)
    if (!name) throw new Error('定时任务名称不能为空')
    const prompt = input.prompt.trim()
    if (!prompt) throw new Error('定时任务指令不能为空')

    const kind: ScheduleKind = input.kind ?? (input.runAt !== undefined && input.runAt !== null && !input.cronExpr ? 'once' : 'cron')
    const now = Date.now()

    let explicitTz: string | null
    if (input.timeZone === undefined) {
      // Preserve existing timezone on edit; new schedules follow user's current device timezone (null -> dynamic, or explicit if provided).
      explicitTz = existing ? existing.time_zone : null
    } else if (input.timeZone === null || input.timeZone === '') {
      explicitTz = null
    } else {
      const checked = zoneOrNull(input.timeZone)
      if (!checked) throw new Error(`无效的时区：${input.timeZone}`)
      explicitTz = checked
    }
    const effectiveTz = resolveEffectiveZone(explicitTz)

    let cronExpr = ''
    let runAt: number | null = null
    let nextRunAt: number | null = null
    if (kind === 'once') {
      if (input.runAt === undefined || input.runAt === null) {
        if (existing?.run_at) {
          runAt = existing.run_at
        } else {
          throw new Error('一次性定时任务必须指定执行时间')
        }
      } else {
        runAt = parseOneShotTime(input.runAt, effectiveTz)
      }
      if (runAt <= now - 30_000 && input.enabled !== false) {
        throw new Error('一次性定时任务的执行时间必须在未来')
      }
      cronExpr = '@once'
      nextRunAt = runAt
    } else {
      cronExpr = (input.cronExpr ?? existing?.cron_expr ?? '').trim()
      parseCronExpression(cronExpr)
      nextRunAt = computeNextCron(cronExpr, now, effectiveTz)
      if (nextRunAt === null) throw new Error('该 Cron 表达式在未来 9 年内没有可执行时间')
    }

    const misfirePolicy: ScheduleMisfirePolicy = input.misfirePolicy ?? (existing?.misfire_policy === 'skip' ? 'skip' : 'run_once')
    const gateCommand = input.gateCommand?.trim() ? input.gateCommand.trim() : null
    const enabled = input.enabled === false ? 0 : 1
    // Re-enabling or updating a paused schedule clears its previous failure counter & pause reason.
    const consecutiveFailures = enabled === 1 ? 0 : (existing?.consecutive_failures ?? 0)
    const pausedReason = enabled === 1 ? null : (existing?.paused_reason ?? null)

    db.prepare(`
      INSERT INTO schedules (
        id, name, kind, cron_expr, run_at, time_zone, misfire_policy, gate_command, prompt,
        enabled, consecutive_failures, paused_reason, next_run_at, updated_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        kind = excluded.kind,
        cron_expr = excluded.cron_expr,
        run_at = excluded.run_at,
        time_zone = excluded.time_zone,
        misfire_policy = excluded.misfire_policy,
        gate_command = excluded.gate_command,
        prompt = excluded.prompt,
        enabled = excluded.enabled,
        consecutive_failures = excluded.consecutive_failures,
        paused_reason = excluded.paused_reason,
        next_run_at = excluded.next_run_at,
        updated_at = excluded.updated_at
    `).run(
      id,
      name,
      kind,
      cronExpr,
      runAt,
      explicitTz,
      misfirePolicy,
      gateCommand,
      prompt,
      enabled,
      consecutiveFailures,
      pausedReason,
      enabled === 1 ? nextRunAt : null,
      now,
    )

    recordAudit(db, actor, 'schedule.upserted', {
      id,
      name,
      kind,
      cronExpr,
      runAt,
      timeZone: effectiveTz,
      misfirePolicy,
      hasGate: !!gateCommand,
      enabled: enabled === 1,
    })
    const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as unknown as ScheduleRow
    return rowToEntry(row)
  }

  function toggle(id: string, enabled: boolean, actor = 'owner'): ScheduleEntry | null {
    const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as unknown as ScheduleRow | undefined
    if (!row) return null
    const now = Date.now()
    const nextRunAt = enabled
      ? computeScheduleNextRun(row.kind === 'once' ? 'once' : 'cron', row.cron_expr, row.run_at, row.time_zone, now)
      : null
    if (enabled && row.kind === 'once' && nextRunAt === null) {
      throw new Error('一次性定时任务已过执行时间，请先修改为新的未来时间后再开启')
    }
    db.prepare(`
      UPDATE schedules
      SET enabled = ?, consecutive_failures = ?, paused_reason = ?, next_run_at = ?, updated_at = ?
      WHERE id = ?
    `).run(
      enabled ? 1 : 0,
      enabled ? 0 : row.consecutive_failures,
      enabled ? null : row.paused_reason,
      nextRunAt,
      now,
      id,
    )
    recordAudit(db, actor, enabled ? 'schedule.enabled' : 'schedule.disabled', { id, name: row.name })
    const updated = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as unknown as ScheduleRow
    return rowToEntry(updated)
  }

  function remove(id: string, actor = 'owner'): boolean {
    const res = db.prepare('DELETE FROM schedules WHERE id = ?').run(id)
    if (res.changes > 0) {
      recordAudit(db, actor, 'schedule.removed', { id })
      return true
    }
    return false
  }

  function isJobStillActive(jobId: string | null): boolean {
    if (!jobId) return false
    const row = db.prepare('SELECT status FROM jobs WHERE id = ?').get(jobId) as { status: string } | undefined
    return row ? ['queued', 'running', 'waiting'].includes(row.status) : false
  }

  async function evaluateGate(scheduleId: string, command: string, tz: string): Promise<{ shouldTrigger: boolean; output: string; exitCode: number | null }> {
    if (orgPolicy?.denyActionKinds.includes('shell.exec')) {
      throw new Error('组织策略禁止执行 Shell Cheap Gate 命令')
    }
    const ops = sandboxSocket
      ? createRemoteSandboxBashOperations({ socketPath: sandboxSocket, jobId: `gate-${scheduleId}`, getSecrets, tz })
      : createLocalSandboxedBashOperations({ workspaceRoot, jobId: `gate-${scheduleId}`, getSecrets, tz })
    const chunks: Buffer[] = []
    const res = await ops.exec(command, '/workspace', {
      onData: buf => chunks.push(buf),
      timeout: 30,
      signal: AbortSignal.timeout(32_000),
    })
    const output = Buffer.concat(chunks).toString('utf8').trim()
    const shouldTrigger = res.exitCode !== 0 || output.length > 0
    return { shouldTrigger, output: output.slice(0, 2000), exitCode: res.exitCode }
  }

  function recordRunStatus(runId: number, status: ScheduleRunStatus, extra: { jobId?: string | null; error?: string | null; finishedAt?: number | null } = {}) {
    db.prepare(`
      UPDATE schedule_runs
      SET status = ?, job_id = COALESCE(?, job_id), error = COALESCE(?, error), finished_at = COALESCE(?, finished_at)
      WHERE id = ?
    `).run(status, extra.jobId ?? null, extra.error ?? null, extra.finishedAt ?? null, runId)
  }

  /**
   * Executes one scheduled occurrence (either claimed by tick() or triggered manually).
   * - Scheduled triggers use atomic CAS + `UNIQUE(schedule_id, scheduled_for)` ledger so a scheduled occurrence NEVER double-fires.
   * - Manual triggers preserve the existing `next_run_at` cadence and optionally bypass Cheap Gate.
   */
  async function executeOccurrence(
    row: ScheduleRow,
    opts: {
      trigger: 'scheduled' | 'manual'
      scheduledFor: number
      actor: string
      bypassGate?: boolean
      runId?: number
    },
  ): Promise<{ skipped: boolean; jobId: string | null; gateOutput?: string; reason?: string }> {
    const now = Date.now()
    const effectiveTz = resolveEffectiveZone(row.time_zone)

    let runId = opts.runId
    if (runId === undefined) {
      const inserted = db.prepare(`
        INSERT OR IGNORE INTO schedule_runs (schedule_id, scheduled_for, started_at, trigger, status)
        VALUES (?, ?, ?, ?, 'triggered')
      `).run(row.id, opts.scheduledFor, now, opts.trigger)
      if (Number(inserted.changes ?? 0) === 0) {
        return { skipped: true, jobId: null, reason: 'duplicate-occurrence' }
      }
      runId = Number(inserted.lastInsertRowid)
    }

    let gateContext = ''
    if (row.gate_command && !opts.bypassGate) {
      try {
        const gate = await evaluateGate(row.id, row.gate_command, effectiveTz)
        if (!gate.shouldTrigger) {
          recordRunStatus(runId, 'gate_skipped', { finishedAt: Date.now() })
          db.prepare('UPDATE schedules SET last_run_at = ?, last_status = ?, last_gate_skipped = 1 WHERE id = ?')
            .run(now, 'gate_skipped', row.id)
          recordAudit(db, opts.actor, 'schedule.gate_skipped', { id: row.id, name: row.name })
          return { skipped: true, jobId: null, gateOutput: '' }
        }
        gateContext = `\n\n[Cheap Gate 检测命中 | exit=${gate.exitCode ?? 'null'}]\n${gate.output || '（非零退出码，无输出）'}`
      } catch (err) {
        gateContext = `\n\n[Cheap Gate 执行异常]\n${err instanceof Error ? err.message : String(err)}`
      }
    }

    if (!isConfigured()) {
      const errText = '尚未配置模型 API Key，无法执行定时任务'
      recordRunStatus(runId, 'failed', { error: errText, finishedAt: Date.now() })
      db.prepare('UPDATE schedules SET last_run_at = ?, last_status = ?, last_gate_skipped = 0 WHERE id = ?')
        .run(now, 'unconfigured', row.id)
      void Promise.resolve(notify?.onScheduleFailed?.({
        scheduleId: row.id,
        name: row.name,
        consecutiveFailures: (row.consecutive_failures ?? 0) + 1,
        autoPaused: false,
        reason: errText,
      })).catch(() => {})
      return { skipped: true, jobId: null, reason: 'unconfigured' }
    }

    const fullPrompt = `[定时任务 · ${row.name}]\n${row.prompt}${gateContext}`
    const job = timeline.enqueue(randomUUID(), fullPrompt)
    recordRunStatus(runId, 'triggered', { jobId: job.id })
    db.prepare('UPDATE schedules SET last_run_at = ?, last_status = ?, last_gate_skipped = 0, running_job_id = ? WHERE id = ?')
      .run(now, 'triggered', job.id, row.id)
    recordAudit(db, opts.actor, 'schedule.triggered', { id: row.id, name: row.name, trigger: opts.trigger }, { jobId: job.id })
    void Promise.resolve(notify?.onScheduleTriggered?.({ scheduleId: row.id, name: row.name, jobId: job.id })).catch(() => {})
    return { skipped: false, jobId: job.id, gateOutput: gateContext }
  }

  /** Manual run: preserves `next_run_at` cadence and runs immediately. */
  async function runSchedule(
    id: string,
    actor = 'owner',
    opts: { bypassGate?: boolean } = {},
  ): Promise<{ skipped: boolean; jobId: string | null; gateOutput?: string }> {
    const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as unknown as ScheduleRow | undefined
    if (!row) throw new Error('定时任务不存在')
    // Unique negative/distinct manual timestamp ensures manual runs never collide with scheduled_for slot.
    let manualStamp = Date.now()
    while (db.prepare('SELECT 1 FROM schedule_runs WHERE schedule_id = ? AND scheduled_for = ?').get(row.id, manualStamp)) {
      manualStamp++
    }
    return await executeOccurrence(row, {
      trigger: 'manual',
      scheduledFor: manualStamp,
      actor,
      bypassGate: opts.bypassGate,
    })
  }

  /**
   * Called by timeline's `onJobDone` whenever ANY job finishes.
   * Updates the corresponding `schedule_runs` ledger row, notifies immediately on failure,
   * and auto-pauses repeating schedules after `maxFailures` consecutive failures to prevent blind retry loops.
   */
  function onJobCompleted(job: Job) {
    const runRow = db.prepare(
      'SELECT * FROM schedule_runs WHERE job_id = ? ORDER BY id DESC LIMIT 1',
    ).get(job.id) as unknown as ScheduleRunRow | undefined
    if (!runRow) return

    const schedRow = db.prepare('SELECT * FROM schedules WHERE id = ?').get(runRow.schedule_id) as unknown as ScheduleRow | undefined
    if (!schedRow) return

    const finishedAt = Date.now()
    const clearRunning = schedRow.running_job_id === job.id ? null : schedRow.running_job_id

    if (job.status === 'completed') {
      recordRunStatus(runRow.id, 'completed', { finishedAt })
      db.prepare(`
        UPDATE schedules
        SET last_status = 'completed', consecutive_failures = 0, paused_reason = NULL, running_job_id = ?, updated_at = ?
        WHERE id = ?
      `).run(clearRunning, finishedAt, schedRow.id)
      return
    }

    const errSummary = (job.error || (job.status === 'cancelled' ? '任务已被中止' : '定时任务执行失败')).slice(0, 240)
    recordRunStatus(runRow.id, 'failed', { finishedAt, error: errSummary })

    const nextFailures = (schedRow.consecutive_failures ?? 0) + 1
    const shouldAutoPause = schedRow.kind === 'once' || nextFailures >= maxFailures
    const pausedReason = shouldAutoPause
      ? (schedRow.kind === 'once'
          ? `执行失败：${errSummary}`
          : `连续失败 ${nextFailures} 次已自动暂停，请检查后手动重新开启（最近原因：${errSummary}）`)
      : null

    db.prepare(`
      UPDATE schedules
      SET last_status = 'failed',
          consecutive_failures = ?,
          enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
          paused_reason = COALESCE(?, paused_reason),
          next_run_at = CASE WHEN ? = 1 THEN NULL ELSE next_run_at END,
          running_job_id = ?,
          updated_at = ?
      WHERE id = ?
    `).run(
      nextFailures,
      shouldAutoPause ? 1 : 0,
      pausedReason,
      shouldAutoPause ? 1 : 0,
      clearRunning,
      finishedAt,
      schedRow.id,
    )

    recordAudit(db, 'system', shouldAutoPause ? 'schedule.auto_paused' : 'schedule.failed', {
      id: schedRow.id,
      name: schedRow.name,
      consecutiveFailures: nextFailures,
      autoPaused: shouldAutoPause,
      error: errSummary,
    }, { jobId: job.id })

    void Promise.resolve(notify?.onScheduleFailed?.({
      scheduleId: schedRow.id,
      name: schedRow.name,
      jobId: job.id,
      consecutiveFailures: nextFailures,
      autoPaused: shouldAutoPause,
      reason: errSummary,
    })).catch(() => {})
  }

  /**
   * Main scheduler tick driven strictly by persisted `next_run_at <= nowMs`.
   * - Oldest due schedule runs first (fairness across daily vs frequent schedules).
   * - Atomic CAS + `schedule_runs` unique key prevents duplicate execution across crashes/re-entrancy.
   * - Default `misfire_policy = 'run_once'` ensures missed runs catch up ONCE on recovery (never dropped, never replayed N times).
   * - Optional `misfire_policy = 'skip'` skips runs older than `skipMisfireGraceMs` and notifies user.
   */
  async function tick(nowInput: Date | number = Date.now()) {
    if (ticking) return
    ticking = true
    try {
      const nowMs = typeof nowInput === 'number' ? nowInput : nowInput.getTime()
      const dueRows = db.prepare(`
        SELECT * FROM schedules
        WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
        ORDER BY next_run_at ASC
      `).all(nowMs) as unknown as ScheduleRow[]

      for (const row of dueRows) {
        const scheduledFor = row.next_run_at!
        const kind: ScheduleKind = row.kind === 'once' ? 'once' : 'cron'
        const effectiveTz = resolveEffectiveZone(row.time_zone)
        const nextAfterNow = kind === 'once'
          ? null
          : computeNextCron(row.cron_expr, nowMs, effectiveTz)
        const disableAfterClaim = kind === 'once' ? 1 : 0

        // Check overlap before claiming so we log cleanly and advance next_run_at without stacking.
        const activeOverlap = isJobStillActive(row.running_job_id)
        const isStaleSkip = row.misfire_policy === 'skip' && (nowMs - scheduledFor > skipMisfireGraceMs)

        // Atomically claim this scheduled occurrence via CAS + unique run ledger inside a transaction.
        let claimedRunId: number | null = null
        db.exec('BEGIN IMMEDIATE')
        try {
          const cas = db.prepare(`
            UPDATE schedules
            SET next_run_at = ?,
                enabled = CASE WHEN ? = 1 THEN 0 ELSE enabled END,
                last_scheduled_for = ?,
                updated_at = ?
            WHERE id = ? AND enabled = 1 AND next_run_at = ?
          `).run(nextAfterNow, disableAfterClaim, scheduledFor, nowMs, row.id, scheduledFor)

          if (Number(cas.changes ?? 0) === 0) {
            db.exec('COMMIT')
            continue
          }

          const initialStatus: ScheduleRunStatus = activeOverlap
            ? 'skipped_overlap'
            : isStaleSkip
              ? 'missed'
              : 'triggered'
          const ins = db.prepare(`
            INSERT OR IGNORE INTO schedule_runs (schedule_id, scheduled_for, started_at, finished_at, trigger, status)
            VALUES (?, ?, ?, ?, 'scheduled', ?)
          `).run(
            row.id,
            scheduledFor,
            nowMs,
            initialStatus === 'triggered' ? null : nowMs,
            initialStatus,
          )
          if (Number(ins.changes ?? 0) > 0) {
            claimedRunId = Number(ins.lastInsertRowid)
          }
          if (activeOverlap) {
            db.prepare('UPDATE schedules SET last_status = ?, last_run_at = ? WHERE id = ?')
              .run('skipped_overlap', nowMs, row.id)
          } else if (isStaleSkip) {
            db.prepare('UPDATE schedules SET last_status = ? WHERE id = ?')
              .run('missed', row.id)
          }
          db.exec('COMMIT')
        } catch (err) {
          db.exec('ROLLBACK')
          throw err
        }

        if (claimedRunId === null) continue

        if (activeOverlap) {
          recordAudit(db, 'scheduler', 'schedule.skipped_overlap', {
            id: row.id,
            name: row.name,
            runningJobId: row.running_job_id,
          })
          continue
        }

        if (isStaleSkip) {
          recordAudit(db, 'scheduler', 'schedule.missed', { id: row.id, name: row.name, scheduledFor })
          void Promise.resolve(notify?.onScheduleMissed?.({ scheduleId: row.id, name: row.name, scheduledFor })).catch(() => {})
          continue
        }

        try {
          await executeOccurrence(row, {
            trigger: 'scheduled',
            scheduledFor,
            actor: 'scheduler',
            runId: claimedRunId,
          })
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          recordRunStatus(claimedRunId, 'failed', { error: msg.slice(0, 240), finishedAt: Date.now() })
        }
      }
    } finally {
      ticking = false
    }
  }

  function start() {
    if (timer) return
    // Immediate startup catch-up scan (for schedules missed during restart/downtime).
    void tick(Date.now()).catch(() => {})
    timer = setInterval(() => { void tick(Date.now()).catch(() => {}) }, tickIntervalMs)
    timer.unref?.()
  }

  function stop() {
    if (!timer) return
    clearInterval(timer)
    timer = undefined
  }

  return {
    list,
    get,
    upsert,
    toggle,
    remove,
    runSchedule,
    onJobCompleted,
    getUserTimeZone,
    setUserTimeZone,
    resolveEffectiveZone,
    tick,
    start,
    stop,
  }
}

export type Scheduler = ReturnType<typeof createScheduler>
