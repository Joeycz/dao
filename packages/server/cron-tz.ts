/**
 * Wall-clock IANA timezone & standard crontab(5) scheduling engine (zero external dependencies).
 * Combines proven patterns from Dreamshift (`cronzone.ts` / `wallclock.ts`) and Orca (`ScheduleCalendar`):
 * - 15-minute bucketed UTC offset cache per IANA zone (fast multi-year scans)
 * - Strict crontab(5) semantics: Sunday 0 & 7, lexical dom/dow OR-vs-AND, 9-year leap-day scan
 * - Deterministic DST rules:
 *   - Fixed times (e.g. "0 9 * * *", "30 2 * * *"): spring-forward skipped time shifts to first valid
 *     instant after the gap; fall-back repeated time fires ONCE on the earlier offset (never double-fires).
 *   - Cadence/interval crons (e.g. "*\/15 * * * *"): fire on every real interval across fall-back.
 */

const MINUTE_MS = 60_000
const DAY_MS = 86_400_000
const OFFSET_BUCKET_MS = 15 * MINUTE_MS
const OFFSET_CACHE_SIZE = 1024
const MAX_CRON_SCAN_ITERATIONS = 250_000

const ZONE_NAME_RE = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)*$/

const formatterCache = new Map<string, Intl.DateTimeFormat>()
const offsetCaches = new Map<string, Map<number, number>>()

function getFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(tz)
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
    formatterCache.set(tz, fmt)
  }
  return fmt
}

/** Validates an IANA timezone name via Intl and ensures POSIX env.TZ compatibility (rejects raw numeric offsets like "+05:30"). */
export function zoneOrNull(tz: unknown): string | null {
  if (typeof tz !== 'string') return null
  const trimmed = tz.trim()
  if (!trimmed || trimmed.length > 64 || !ZONE_NAME_RE.test(trimmed)) return null
  try {
    const resolved = new Intl.DateTimeFormat('en-US', { timeZone: trimmed }).resolvedOptions().timeZone
    if (!resolved || !ZONE_NAME_RE.test(resolved)) return null
    return resolved
  } catch {
    return null
  }
}

/** Checks whether a timezone string is safe to inject into POSIX child-process `env.TZ`. */
export function isSafeTzEnv(tz: string | null | undefined): tz is string {
  return typeof tz === 'string' && tz.length > 0 && tz.length <= 64 && ZONE_NAME_RE.test(tz)
}

export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

/** Wall-clock timestamp of `tz` at UTC instant `t`, encoded as a UTC timestamp whose UTC fields equal the local wall clock. */
export function wallOf(t: number, tz: string | undefined): number {
  const date = new Date(t)
  if (!Number.isFinite(date.getTime())) return Number.NaN
  if (!tz) {
    return Date.UTC(
      date.getFullYear(),
      date.getMonth(),
      date.getDate(),
      date.getHours(),
      date.getMinutes(),
      date.getSeconds(),
    )
  }
  const p: Record<string, number> = {}
  for (const part of getFormatter(tz).formatToParts(date)) {
    if (part.type !== 'literal') p[part.type] = Number(part.value)
  }
  // Intl hourCycle h23 can rarely emit 24 on midnight in old ICU builds; normalize defensively.
  const hour = p.hour === 24 ? 0 : (p.hour ?? 0)
  return Date.UTC(p.year!, p.month! - 1, p.day!, hour, p.minute!, p.second!)
}

/** Offset (wall - utc) in ms at instant `t`, cached in 15-minute buckets per IANA zone. */
function offsetAt(t: number, tz: string | undefined): number {
  const floored = t - (((t % 1000) + 1000) % 1000)
  if (!tz) {
    return wallOf(floored, undefined) - floored
  }
  let cache = offsetCaches.get(tz)
  if (!cache) {
    cache = new Map()
    offsetCaches.set(tz, cache)
  }
  const bucket = Math.floor(floored / OFFSET_BUCKET_MS)
  let offset = cache.get(bucket)
  if (offset === undefined) {
    const sample = bucket * OFFSET_BUCKET_MS
    offset = wallOf(sample, tz) - sample
    if (cache.size >= OFFSET_CACHE_SIZE) cache.clear()
    cache.set(bucket, offset)
  }
  return offset
}

/**
 * First UTC instant strictly after `from` whose wall clock in `tz` matches `wall`.
 * - Spring-forward skipped wall time (e.g. 02:30 -> 03:30): maps to the first valid instant after the gap.
 * - Fall-back repeated wall time (e.g. 01:30 twice): returns the first valid instant after `from`.
 */
export function instantOf(wall: number, from: number, tz: string | undefined): number | null {
  const offsets = new Set([
    offsetAt(wall - DAY_MS, tz),
    offsetAt(wall, tz),
    offsetAt(wall + DAY_MS, tz),
  ])
  const hits = Array.from(offsets)
    .map(o => wall - o)
    .filter(t => offsetAt(t, tz) === wall - t)
    .sort((a, b) => a - b)
  const at = hits.length ? hits.find(t => t > from) : wall - offsetAt(wall - DAY_MS, tz)
  return at !== undefined && at > from ? at : null
}

export interface ParsedCron {
  expression: string
  minutes: Set<number>
  hours: Set<number>
  daysOfMonth: Set<number>
  months: Set<number>
  daysOfWeek: Set<number>
  domRestricted: boolean
  dowRestricted: boolean
  isInterval: boolean
}

function parseCronField(field: string, min: number, max: number, openMax = max, sunday7 = false): Set<number> {
  const out = new Set<number>()
  for (const rawPart of field.split(',')) {
    const part = rawPart.trim()
    const m = part.match(/^(\*|\d+(?:-\d+)?)(?:\/(\d+))?$/)
    if (!m) throw new Error(`无效的 Cron 字段：${field}`)
    const step = m[2] !== undefined ? Number(m[2]) : 1
    if (!Number.isInteger(step) || step < 1) throw new Error(`无效的 Cron 步长：${part}`)
    let lo = min
    let hi = openMax
    if (m[1] !== '*') {
      const bounds = m[1]!.split('-').map(Number)
      lo = bounds[0]!
      hi = bounds[1] ?? (m[2] !== undefined ? openMax : lo)
      // Sunday=7 starting a wrap-around range like "7-1" or "7/2" maps to 0.
      if (sunday7 && lo === 7 && hi < 7) lo = 0
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || lo > hi) {
      throw new Error(`无效的 Cron 范围：${part}`)
    }
    for (let v = lo; v <= hi; v += step) out.add(v)
  }
  if (out.size === 0) throw new Error(`无效的 Cron 字段：${field}`)
  return out
}

export function parseCronExpression(expr: string): ParsedCron {
  const fields = expr.trim().split(/\s+/)
  if (fields.length !== 5) {
    throw new Error('Cron 表达式必须包含 5 个字段（分 时 日 月 周，例如 "0 9 * * *"）')
  }
  const [fMin, fHour, fDom, fMon, fDow] = fields as [string, string, string, string, string]
  const minutes = parseCronField(fMin, 0, 59)
  const hours = parseCronField(fHour, 0, 23)
  const daysOfMonth = parseCronField(fDom, 1, 31)
  const months = parseCronField(fMon, 1, 12)
  const dow7 = parseCronField(fDow, 0, 7, 6, true)
  const daysOfWeek = new Set(Array.from(dow7, v => v % 7))

  // Standard crontab(5) lexical restriction: fields starting with `*` (including `*/n`) are unrestricted.
  const domRestricted = !fDom.startsWith('*')
  const dowRestricted = !fDow.startsWith('*')
  const isInterval = (minutes.size > 1 && /[*\/]/.test(fMin)) || (hours.size > 1 && /[*\/]/.test(fHour))

  return {
    expression: fields.join(' '),
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domRestricted,
    dowRestricted,
    isInterval,
  }
}

/**
 * Computes the next UTC instant (ms) matching a 5-field cron expression strictly after `fromMs`
 * on the wall clock of `tz` (or server local zone when `tz` is omitted/null).
 */
export function computeNextCron(expr: string, fromMs = Date.now(), tz?: string | null): number | null {
  const parsed = parseCronExpression(expr)
  const zone = zoneOrNull(tz) ?? undefined
  const wall = wallOf(fromMs, zone)
  if (!Number.isFinite(wall)) return null

  // Spring-forward jump detection: if the clock jumped forward within the last 24h, walk from before the jump
  // so skipped fixed times (e.g. 02:30 -> 03:30) still execute once instead of being silently dropped.
  const jump = wall - wallOf(fromMs - DAY_MS, zone) - DAY_MS
  // Fall-back repeat detection for cadence/interval crons so they keep firing every real interval.
  const repeat = parsed.isInterval ? Math.max(0, wall + DAY_MS - wallOf(fromMs + DAY_MS, zone)) : 0
  const d = new Date(jump > 0 ? wallOf(fromMs - jump, zone) + jump : wall - repeat)
  let beforeWall = Number.POSITIVE_INFINITY
  d.setUTCSeconds(0, 0)
  d.setUTCMinutes(d.getUTCMinutes() + 1)

  // Limit upper bound to ~9 years to handle rare leap-day schedules (Feb 29 across non-leap century boundaries).
  const maxWall = wall + 9 * 366 * DAY_MS

  for (let i = 0; i < MAX_CRON_SCAN_ITERATIONS && d.getTime() <= maxWall; i++) {
    if (!parsed.months.has(d.getUTCMonth() + 1)) {
      d.setUTCMonth(d.getUTCMonth() + 1, 1)
      d.setUTCHours(0, 0, 0, 0)
      continue
    }
    const domMatch = parsed.daysOfMonth.has(d.getUTCDate())
    const dowMatch = parsed.daysOfWeek.has(d.getUTCDay())
    const dayOk = (parsed.domRestricted && parsed.dowRestricted)
      ? (domMatch || dowMatch)
      : (domMatch && dowMatch)
    if (!dayOk) {
      d.setUTCDate(d.getUTCDate() + 1)
      d.setUTCHours(0, 0, 0, 0)
      continue
    }
    if (!parsed.hours.has(d.getUTCHours())) {
      d.setUTCHours(d.getUTCHours() + 1, 0, 0, 0)
      continue
    }
    if (!parsed.minutes.has(d.getUTCMinutes())) {
      d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0)
      continue
    }

    // Fixed times take their first occurrence across a fall-back hour; interval crons continue past `fromMs`.
    const at = instantOf(d.getTime(), !parsed.isInterval && jump < 0 ? Number.NEGATIVE_INFINITY : fromMs, zone)
    if (at !== null && at > fromMs) {
      if (d.getTime() > wall) return Math.min(at, beforeWall)
      beforeWall = Math.min(at, beforeWall)
    }
    d.setUTCMinutes(d.getUTCMinutes() + 1, 0, 0)
  }
  return Number.isFinite(beforeWall) ? beforeWall : null
}

/** Returns the next `count` upcoming UTC timestamps for a cron expression in `tz`. */
export function previewNextCronRuns(expr: string, count = 3, fromMs = Date.now(), tz?: string | null): number[] {
  const out: number[] = []
  let cursor = fromMs
  const safeCount = Math.max(0, Math.min(10, count))
  for (let i = 0; i < safeCount; i++) {
    const next = computeNextCron(expr, cursor, tz)
    if (next === null) break
    out.push(next)
    cursor = next
  }
  return out
}

/**
 * Computes the true shortest interval (ms) between consecutive firings of a cron expression.
 * Inspects both the intra-hour/adjacent-hour minute set directly and up to 64 upcoming wall-clock runs
 * so asymmetric expressions like "0,10,20,21 * * * *" (1-min gap) are deterministically caught.
 */
export function shortestCronGapMs(expr: string, tz?: string | null, fromMs = Date.now()): number | null {
  const parsed = parseCronExpression(expr)
  let minGap = Number.POSITIVE_INFINITY

  const sortedMins = Array.from(parsed.minutes).sort((a, b) => a - b)
  if (sortedMins.length >= 2) {
    for (let i = 1; i < sortedMins.length; i++) {
      minGap = Math.min(minGap, (sortedMins[i]! - sortedMins[i - 1]!) * MINUTE_MS)
    }
  }
  // Check hour-boundary wrap when consecutive hours (including 23 -> 0) are enabled.
  if (sortedMins.length >= 1 && parsed.hours.size >= 2) {
    const sortedHours = Array.from(parsed.hours).sort((a, b) => a - b)
    const hasAdjacentHour = sortedHours.some((h, idx) => {
      const next = sortedHours[(idx + 1) % sortedHours.length]!
      return (h + 1) % 24 === next
    })
    if (hasAdjacentHour) {
      const wrapMinGap = (60 - sortedMins[sortedMins.length - 1]!) + sortedMins[0]!
      minGap = Math.min(minGap, wrapMinGap * MINUTE_MS)
    }
  }

  let cursor = fromMs
  let prev: number | null = null
  for (let i = 0; i < 64; i++) {
    const next = computeNextCron(expr, cursor, tz)
    if (next === null) break
    if (prev !== null) minGap = Math.min(minGap, next - prev)
    prev = next
    cursor = next
  }
  return Number.isFinite(minGap) ? minGap : null
}

function validateCalendarParts(y: number, mo: number, d: number, h: number, mi: number, s: number, raw: string) {
  if (
    !Number.isInteger(y) || y < 1970 || y > 2200
    || !Number.isInteger(mo) || mo < 1 || mo > 12
    || !Number.isInteger(d) || d < 1 || d > 31
    || !Number.isInteger(h) || h < 0 || h > 23
    || !Number.isInteger(mi) || mi < 0 || mi > 59
    || !Number.isInteger(s) || s < 0 || s > 59
  ) {
    throw new Error(`无效的日期或时间：${raw}`)
  }
  const check = new Date(Date.UTC(y, mo - 1, d, h, mi, s))
  if (
    check.getUTCFullYear() !== y
    || check.getUTCMonth() !== mo - 1
    || check.getUTCDate() !== d
    || check.getUTCHours() !== h
    || check.getUTCMinutes() !== mi
    || check.getUTCSeconds() !== s
  ) {
    throw new Error(`不存在的日历日期：${raw}`)
  }
  return check.getTime()
}

/**
 * Parses a one-shot target time into a UTC timestamp (ms):
 * - Explicit ISO timestamp with offset or Z (e.g. "2026-12-26T20:30:00+08:00")
 * - Local wall-clock string without offset (e.g. "2026-12-26 20:30" or "2026-12-26T20:30") interpreted in `tz`!
 * Strictly rejects non-existent calendar dates such as "2027-02-29 09:00".
 */
export function parseOneShotTime(input: string | number, tz?: string | null): number {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input <= 0) throw new Error('无效的执行时间戳')
    return Math.floor(input)
  }
  const trimmed = input.trim()
  if (!trimmed) throw new Error('执行时间不能为空')

  // If explicit timezone offset / Z is provided, validate calendar date first so JS Date.parse cannot roll Feb 29 -> Mar 1.
  const isoMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i)
  if (isoMatch) {
    const [, y, mo, d, h, mi, s] = isoMatch
    validateCalendarParts(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s ?? '0'), trimmed)
    const parsed = Date.parse(trimmed)
    if (!Number.isFinite(parsed)) throw new Error(`无效的时间格式：${trimmed}`)
    return parsed
  }

  // Wall-clock date/time without offset (YYYY-MM-DD HH:mm[:ss] or YYYY-MM-DDTHH:mm[:ss]): interpret in `tz`.
  const m = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})[T\s](\d{2}):(\d{2})(?::(\d{2}))?$/)
  if (!m) {
    throw new Error(`无法解析时间：${trimmed}（请使用 YYYY-MM-DD HH:mm 或完整 ISO 时间）`)
  }
  const [, y, mo, d, h, mi, s] = m
  const wall = validateCalendarParts(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s ?? '0'), trimmed)
  const zone = zoneOrNull(tz) ?? undefined
  const instant = instantOf(wall, Number.NEGATIVE_INFINITY, zone)
  if (instant === null) throw new Error(`无效的本地时间：${trimmed}`)
  return instant
}

/** Compact local wall-clock label for system prompt & notifications, e.g. "2026-12-26 12:45（周六）". */
export function formatLocalClock(ts = Date.now(), tz?: string | null): string {
  const zone = zoneOrNull(tz) ?? serverTimeZone()
  const parts: Record<string, string> = {}
  const fmt = new Intl.DateTimeFormat('zh-CN', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
  })
  for (const p of fmt.formatToParts(new Date(ts))) {
    if (p.type !== 'literal') parts[p.type] = p.value
  }
  return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}（${parts.weekday}）`
}
