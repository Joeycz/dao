import { randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ScheduleEntry } from '../shared/protocol.ts'
import type { OrgPolicy } from './config.ts'
import { recordAudit } from './db.ts'
import type { NotificationSink } from './notify.ts'
import { createLocalSandboxedBashOperations, createRemoteSandboxBashOperations } from './sandbox-worker.ts'
import type { Timeline } from './timeline.ts'

interface ScheduleRow {
  id: string
  name: string
  cron_expr: string
  gate_command: string | null
  prompt: string
  enabled: number
  last_run_at: number | null
  last_status: string | null
  last_gate_skipped: number
  next_run_at: number | null
  updated_at: number
}

function parseField(field: string, min: number, max: number): Set<number> {
  const values = new Set<number>()
  for (const part of field.split(',')) {
    const trimmed = part.trim()
    if (!trimmed) throw new Error(`无效的 Cron 字段：${field}`)
    const [rangePart, stepPart] = trimmed.split('/')
    const step = stepPart !== undefined ? Number(stepPart) : 1
    if (!Number.isInteger(step) || step <= 0) throw new Error(`无效的 Cron 步长：${part}`)

    let start = min
    let end = max
    if (rangePart !== '*') {
      if (rangePart!.includes('-')) {
        const [s, e] = rangePart!.split('-').map(Number)
        if (!Number.isInteger(s) || !Number.isInteger(e) || s! < min || e! > max || s! > e!) {
          throw new Error(`无效的 Cron 区间：${part}`)
        }
        start = s!
        end = e!
      } else {
        const v = Number(rangePart)
        if (!Number.isInteger(v) || v < min || v > max) {
          throw new Error(`无效的 Cron 数值：${part}`)
        }
        start = v
        end = stepPart !== undefined ? max : v
      }
    }
    for (let n = start; n <= end; n += step) values.add(n)
  }
  return values
}

export function parseCronExpression(expr: string) {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error('Cron 表达式必须包含 5 个字段（分 时 日 月 周，例如 "0 9 * * 1-5"）')
  }
  return {
    minutes: parseField(fields[0]!, 0, 59),
    hours: parseField(fields[1]!, 0, 23),
    daysOfMonth: parseField(fields[2]!, 1, 31),
    months: parseField(fields[3]!, 1, 12),
    daysOfWeek: parseField(fields[4]!, 0, 6),
  }
}

export function matchesCron(expr: string, date: Date): boolean {
  const parsed = parseCronExpression(expr)
  return (
    parsed.minutes.has(date.getMinutes())
    && parsed.hours.has(date.getHours())
    && parsed.daysOfMonth.has(date.getDate())
    && parsed.months.has(date.getMonth() + 1)
    && parsed.daysOfWeek.has(date.getDay())
  )
}

export function computeNextRun(expr: string, fromMs = Date.now()): number | null {
  const parsed = parseCronExpression(expr)
  // Start checking from the next whole minute, up to 366 days ahead.
  const startMinute = Math.floor(fromMs / 60_000) * 60_000 + 60_000
  const maxSteps = 366 * 24 * 60
  for (let i = 0; i < maxSteps; i++) {
    const d = new Date(startMinute + i * 60_000)
    if (
      parsed.months.has(d.getMonth() + 1)
      && parsed.daysOfMonth.has(d.getDate())
      && parsed.daysOfWeek.has(d.getDay())
      && parsed.hours.has(d.getHours())
      && parsed.minutes.has(d.getMinutes())
    ) {
      return d.getTime()
    }
  }
  return null
}

function rowToEntry(row: ScheduleRow): ScheduleEntry {
  return {
    id: row.id,
    name: row.name,
    cronExpr: row.cron_expr,
    gateCommand: row.gate_command,
    prompt: row.prompt,
    enabled: row.enabled === 1,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    lastGateSkipped: row.last_gate_skipped === 1,
    nextRunAt: row.next_run_at,
    updatedAt: row.updated_at,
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
}) {
  const { db, dataDir, sandboxSocket, orgPolicy, notify, timeline, getSecrets, isConfigured } = options
  const workspaceRoot = resolve(dataDir, 'workspace')
  let timer: NodeJS.Timeout | undefined
  let lastCheckedMinute = -1

  function list(): ScheduleEntry[] {
    const rows = db.prepare('SELECT * FROM schedules ORDER BY updated_at DESC').all() as unknown as ScheduleRow[]
    return rows.map(rowToEntry)
  }

  function upsert(input: {
    id?: string
    name: string
    cronExpr: string
    gateCommand?: string | null
    prompt: string
    enabled?: boolean
  }, actor = 'owner'): ScheduleEntry {
    const id = (input.id?.trim() || randomUUID().slice(0, 12)).slice(0, 64)
    const name = input.name.trim().slice(0, 64)
    if (!name) throw new Error('定时任务名称不能为空')
    const cronExpr = input.cronExpr.trim()
    const nextRunAt = computeNextRun(cronExpr)
    const prompt = input.prompt.trim()
    if (!prompt) throw new Error('定时任务指令不能为空')
    const gateCommand = input.gateCommand?.trim() ? input.gateCommand.trim() : null
    const enabled = input.enabled === false ? 0 : 1
    const now = Date.now()

    db.prepare(`
      INSERT INTO schedules (id, name, cron_expr, gate_command, prompt, enabled, next_run_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        cron_expr = excluded.cron_expr,
        gate_command = excluded.gate_command,
        prompt = excluded.prompt,
        enabled = excluded.enabled,
        next_run_at = excluded.next_run_at,
        updated_at = excluded.updated_at
    `).run(id, name, cronExpr, gateCommand, prompt, enabled, enabled === 1 ? nextRunAt : null, now)

    recordAudit(db, actor, 'schedule.upserted', { id, name, cronExpr, hasGate: !!gateCommand, enabled: enabled === 1 })
    const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as unknown as ScheduleRow
    return rowToEntry(row)
  }

  function remove(id: string, actor = 'owner'): boolean {
    const res = db.prepare('DELETE FROM schedules WHERE id = ?').run(id)
    if (res.changes > 0) {
      recordAudit(db, actor, 'schedule.removed', { id })
      return true
    }
    return false
  }

  async function evaluateGate(scheduleId: string, command: string): Promise<{ shouldTrigger: boolean; output: string; exitCode: number | null }> {
    if (orgPolicy?.denyActionKinds.includes('shell.exec')) {
      throw new Error('组织策略禁止执行 Shell Cheap Gate 命令')
    }
    const ops = sandboxSocket
      ? createRemoteSandboxBashOperations({ socketPath: sandboxSocket, jobId: `gate-${scheduleId}`, getSecrets })
      : createLocalSandboxedBashOperations({ workspaceRoot, jobId: `gate-${scheduleId}`, getSecrets })
    const chunks: Buffer[] = []
    const res = await ops.exec(command, '/workspace', {
      onData: buf => chunks.push(buf),
      timeout: 30,
      signal: AbortSignal.timeout(32_000),
    })
    const output = Buffer.concat(chunks).toString('utf8').trim()
    // Deterministic Cheap Gate: exit 0 with empty stdout means "no change / healthy" -> 0 LLM tokens!
    const shouldTrigger = res.exitCode !== 0 || output.length > 0
    return { shouldTrigger, output: output.slice(0, 2000), exitCode: res.exitCode }
  }

  async function runSchedule(id: string, actor = 'scheduler'): Promise<{ skipped: boolean; jobId: string | null; gateOutput?: string }> {
    const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(id) as unknown as ScheduleRow | undefined
    if (!row) throw new Error('定时任务不存在')
    const now = Date.now()
    const nextRunAt = row.enabled === 1 ? computeNextRun(row.cron_expr, now) : null

    let gateContext = ''
    if (row.gate_command) {
      try {
        const gate = await evaluateGate(row.id, row.gate_command)
        if (!gate.shouldTrigger) {
          db.prepare(
            'UPDATE schedules SET last_run_at = ?, last_status = ?, last_gate_skipped = 1, next_run_at = ? WHERE id = ?',
          ).run(now, 'gate_skipped', nextRunAt, row.id)
          recordAudit(db, actor, 'schedule.gate_skipped', { id: row.id, name: row.name })
          return { skipped: true, jobId: null, gateOutput: '' }
        }
        gateContext = `\n\n[Cheap Gate 检测命中 | exit=${gate.exitCode ?? 'null'}]\n${gate.output || '（非零退出码，无输出）'}`
      } catch (err) {
        gateContext = `\n\n[Cheap Gate 执行异常]\n${err instanceof Error ? err.message : String(err)}`
      }
    }

    if (!isConfigured()) {
      db.prepare(
        'UPDATE schedules SET last_run_at = ?, last_status = ?, last_gate_skipped = 0, next_run_at = ? WHERE id = ?',
      ).run(now, 'unconfigured', nextRunAt, row.id)
      return { skipped: true, jobId: null }
    }

    const fullPrompt = `[定时任务 · ${row.name}]\n${row.prompt}${gateContext}`
    const job = timeline.enqueue(randomUUID(), fullPrompt)
    db.prepare(
      'UPDATE schedules SET last_run_at = ?, last_status = ?, last_gate_skipped = 0, next_run_at = ? WHERE id = ?',
    ).run(now, 'triggered', nextRunAt, row.id)
    recordAudit(db, actor, 'schedule.triggered', { id: row.id, name: row.name }, { jobId: job.id })
    void Promise.resolve(notify?.onScheduleTriggered?.({ scheduleId: row.id, name: row.name, jobId: job.id })).catch(() => {})
    return { skipped: false, jobId: job.id, gateOutput: gateContext }
  }

  async function tick(now = new Date()) {
    const minuteBucket = Math.floor(now.getTime() / 60_000)
    if (minuteBucket === lastCheckedMinute) return
    lastCheckedMinute = minuteBucket
    const enabledRows = db.prepare('SELECT * FROM schedules WHERE enabled = 1').all() as unknown as ScheduleRow[]
    for (const row of enabledRows) {
      try {
        if (matchesCron(row.cron_expr, now)) {
          await runSchedule(row.id, 'scheduler')
        }
      } catch { /* keep ticker alive */ }
    }
  }

  function start() {
    if (timer) return
    timer = setInterval(() => { void tick(new Date()) }, 30_000)
    timer.unref?.()
  }

  function stop() {
    if (!timer) return
    clearInterval(timer)
    timer = undefined
  }

  return {
    list,
    upsert,
    remove,
    runSchedule,
    tick,
    start,
    stop,
  }
}

export type Scheduler = ReturnType<typeof createScheduler>
