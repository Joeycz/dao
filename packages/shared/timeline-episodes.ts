import type {
  DailyTimelineIndex,
  Job,
  JobSource,
  JobStatus,
  TimelineDayGroup,
  TimelineDirectoryEntry,
  TimelineEpisodeEntry,
  TimelineScheduleGroupEntry,
  TimelineScheduleRunRef,
} from './protocol.ts'

export const SAME_SOURCE_TIME_GAP_MS = 5 * 60 * 1000
export const CROSS_SOURCE_TIME_GAP_MS = 2 * 60 * 1000
export const EPISODE_BASE_GAP_MS = 25 * 60 * 1000
export const EPISODE_CONTINUATION_MAX_GAP_MS = 60 * 60 * 1000

const CONTINUATION_CUE_RE = /^(?:那|这个|那个|这|它|上面|刚才|刚刚|前面|继续|再|还有|另外|但是|不过|可是|如果|对|是的|嗯|好|行|ok|and|but|also|then|it|that|this)/i
const VAGUE_PROMPT_RE = /^(?:看一下|看看|看下|帮我看|帮我看看|查一下|查下|试一下|试试|好的|嗯|继续|行|ok|hi|hello)$/i
const URL_RE = /https?:\/\/[^\s<>()]+/gi
const WEEKDAYS_ZH = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

export type TimelineTurnAnnotation = {
  dayKey: string
  dayLabel: string
  showDayDivider: boolean
  showTime: boolean
  timeLabel: string
}

export type TimelineIndexSourceItem = {
  seq: number
  id: string
  prompt: string
  outputPreview: string
  source: JobSource
  scheduleId: string | null
  scheduleName: string | null
  status: JobStatus
  createdAt: number
  updatedAt: number
  attachmentCount: number
  firstAttachmentName?: string | null
}

type DateParts = {
  year: number
  month: number
  day: number
  hour: string
  minute: string
  weekday: number
  dayKey: string
}

function resolveTimeZone(tz?: string | null): string {
  if (tz && tz.trim()) {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz.trim() }).format(0)
      return tz.trim()
    } catch { /* fall through */ }
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  } catch {
    return 'UTC'
  }
}

function createDatePartsExtractor(timeZone: string) {
  const fmt = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  })
  const weekdayMap: Record<string, number> = {
    Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
  }
  return (ts: number): DateParts => {
    const parts = fmt.formatToParts(ts)
    let year = 1970
    let month = 1
    let day = 1
    let hour = '00'
    let minute = '00'
    let weekday = 0
    for (const p of parts) {
      if (p.type === 'year') year = Number(p.value)
      else if (p.type === 'month') month = Number(p.value)
      else if (p.type === 'day') day = Number(p.value)
      else if (p.type === 'hour') hour = p.value === '24' ? '00' : p.value.padStart(2, '0')
      else if (p.type === 'minute') minute = p.value.padStart(2, '0')
      else if (p.type === 'weekday') weekday = weekdayMap[p.value] ?? 0
    }
    const dayKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
    return { year, month, day, hour, minute, weekday, dayKey }
  }
}

function formatDayLabel(parts: DateParts, today: DateParts, yesterdayKey: string): string {
  if (parts.dayKey === today.dayKey) return '今天'
  if (parts.dayKey === yesterdayKey) return '昨天'
  const wd = WEEKDAYS_ZH[parts.weekday] ?? ''
  if (parts.year === today.year) {
    return `${parts.month}月${parts.day}日 ${wd}`.trim()
  }
  return `${parts.year}年${parts.month}月${parts.day}日`
}

function getYesterdayKey(today: DateParts): string {
  const d = new Date(Date.UTC(today.year, today.month - 1, today.day))
  d.setUTCDate(d.getUTCDate() - 1)
  return `${String(d.getUTCFullYear()).padStart(4, '0')}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

/**
 * Computes per-turn day dividers and converged HH:mm timestamps for the main chat timeline.
 * Suppresses repetitive timestamps for consecutive same-source turns within 5 minutes.
 */
export function computeTimelineAnnotations(
  jobs: ReadonlyArray<Pick<Job, 'id' | 'createdAt' | 'source'>>,
  timeZone?: string | null,
  now = Date.now(),
): Map<string, TimelineTurnAnnotation> {
  const tz = resolveTimeZone(timeZone)
  const extract = createDatePartsExtractor(tz)
  const today = extract(now)
  const yesterdayKey = getYesterdayKey(today)
  const result = new Map<string, TimelineTurnAnnotation>()

  let prevDayKey = ''
  let prevCreatedAt = 0
  let prevSource: JobSource | null = null

  for (const job of jobs) {
    const parts = extract(job.createdAt)
    const source: JobSource = job.source === 'schedule' ? 'schedule' : 'user'
    const showDayDivider = parts.dayKey !== prevDayKey
    const gap = prevCreatedAt > 0 ? Math.abs(job.createdAt - prevCreatedAt) : Number.POSITIVE_INFINITY
    const sameSource = prevSource === source
    const showTime = showDayDivider
      || (sameSource ? gap >= SAME_SOURCE_TIME_GAP_MS : gap >= CROSS_SOURCE_TIME_GAP_MS)

    result.set(job.id, {
      dayKey: parts.dayKey,
      dayLabel: formatDayLabel(parts, today, yesterdayKey),
      showDayDivider,
      showTime,
      timeLabel: `${parts.hour}:${parts.minute}`,
    })

    prevDayKey = parts.dayKey
    prevCreatedAt = job.createdAt
    prevSource = source
  }

  return result
}

/**
 * Collapses timestamped/variant schedule names into a clean daily family label.
 * Examples:
 * - "内容运营·随机档 11:57" -> "内容运营·随机档"
 * - "内容运营·每日随机排期（00:01 生成当天随机发布时间）" -> "内容运营·每日随机排期"
 * - "社媒互动·巡场找帖" -> "社媒互动·巡场找帖"
 */
export function normalizeScheduleFamily(name?: string | null): string {
  const raw = (name ?? '').trim()
  if (!raw) return '定时任务'
  let cleaned = raw
    .replace(/\s*[（(][^（()）]*[）)]\s*$/u, '')
    .replace(/[\s·\-_/]+(?:\d{1,2}:\d{2}(?::\d{2})?|\d{1,2}[-/]\d{1,2})\s*$/u, '')
    .trim()
  if (!cleaned) cleaned = raw
  return cleaned
}

function extractUrlHosts(text: string): Set<string> {
  const hosts = new Set<string>()
  const matches = text.match(URL_RE)
  if (!matches) return hosts
  for (const raw of matches) {
    try {
      const h = new URL(raw).hostname.replace(/^www\./i, '').toLowerCase()
      if (h) hosts.add(h)
    } catch { /* ignore invalid URL */ }
  }
  return hosts
}

const ZH_STOPWORDS = new Set([
  '一下', '一个', '可以', '这个', '那个', '什么', '怎么', '我们', '你们', '他们',
  '没有', '不是', '就是', '还是', '如果', '已经', '现在', '今天', '明天', '昨天',
  '这里', '那里', '这样', '那样', '比较', '非常', '应该', '需要', '进行', '问题',
])

function extractContentTokens(text: string): Set<string> {
  const tokens = new Set<string>()
  const plain = text.replace(URL_RE, ' ').toLowerCase()
  const ascii = plain.match(/[a-z0-9][a-z0-9._-]{2,}/g) ?? []
  for (const word of ascii) tokens.add(word)
  const zhRuns = plain.match(/[\u4e00-\u9fff]{2,}/g) ?? []
  for (const run of zhRuns) {
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2)
      if (!ZH_STOPWORDS.has(bg)) tokens.add(bg)
    }
  }
  return tokens
}

function isSemanticContinuation(episode: TimelineIndexSourceItem[], candidate: TimelineIndexSourceItem): boolean {
  const prompt = candidate.prompt.trim()
  if (!prompt) return true
  if (CONTINUATION_CUE_RE.test(prompt)) return true

  const candHosts = extractUrlHosts(prompt)
  if (candHosts.size > 0) {
    for (const item of episode) {
      const prevHosts = extractUrlHosts(`${item.prompt} ${item.outputPreview}`)
      for (const h of candHosts) {
        if (prevHosts.has(h)) return true
      }
    }
  }

  const candTokens = extractContentTokens(prompt)
  if (candTokens.size === 0) return false
  const epTokens = new Set<string>()
  for (const item of episode.slice(-3)) {
    for (const t of extractContentTokens(`${item.prompt} ${item.outputPreview}`)) epTokens.add(t)
  }
  let overlap = 0
  for (const t of candTokens) {
    if (epTokens.has(t)) {
      overlap++
      if (overlap >= 2) return true
    }
  }
  return false
}

function truncateClean(text: string, maxLen: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  if (normalized.length <= maxLen) return normalized
  return normalized.slice(0, maxLen - 1).trimEnd() + '…'
}

function stripMarkdownNoise(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(URL_RE, ' ')
    .replace(/[#>*_`~[\]]+/g, '')
    .replace(/^\s*[-+•]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function firstMeaningfulClause(text: string, maxLen = 28): string {
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  // Take the first sentence/line when concise, otherwise truncate cleanly.
  const firstLine = text.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? cleaned
  if (firstLine.length <= maxLen) return firstLine
  const sentenceMatch = firstLine.match(/^[^。！？!?]{6,28}[。！？!?]?/)
  if (sentenceMatch && sentenceMatch[0].trim().length >= 8) {
    return truncateClean(sentenceMatch[0], maxLen)
  }
  return truncateClean(firstLine, maxLen)
}

function extractTitleFromOutput(outputPreview: string): string {
  if (!outputPreview.trim()) return ''
  const lines = outputPreview
    .split(/\r?\n/)
    .map(l => stripMarkdownNoise(l))
    .filter(l => l.length >= 4)
  for (const line of lines) {
    // Strip conversational filler openers like "看完了，..." or "好的，..."
    const trimmed = line
      .replace(/^(?:好的|明白|收到|当然|没问题|看完了|查完了)[，,。！!\s]+/u, '')
      .trim()
    if (trimmed.length >= 5) return firstMeaningfulClause(trimmed, 26)
  }
  return lines[0] ? firstMeaningfulClause(lines[0], 26) : ''
}

export function extractEpisodeTitle(turns: TimelineIndexSourceItem[]): { title: string; preview: string } {
  const first = turns[0]!
  const last = turns[turns.length - 1]!

  const firstPromptRaw = first.prompt.trim()
  const firstWithoutUrls = firstPromptRaw
    .replace(URL_RE, ' ')
    .replace(/^[\s，。！？、：；,.!?:;]+|[\s，。！？、：；,.!?:;]+$/g, '')
    .trim()

  let title = ''
  if (firstWithoutUrls.length >= 6 || (firstWithoutUrls.length >= 3 && !VAGUE_PROMPT_RE.test(firstWithoutUrls))) {
    title = firstMeaningfulClause(firstWithoutUrls, 26)
  }

  // Fallback for bare URLs / vague prompts / attachment-only messages
  if (!title) {
    for (let i = 1; i < turns.length; i++) {
      const p = turns[i]!.prompt.replace(URL_RE, ' ').trim()
      if (p.length >= 6 && !VAGUE_PROMPT_RE.test(p)) {
        title = firstMeaningfulClause(p, 26)
        break
      }
    }
  }
  if (!title) {
    title = extractTitleFromOutput(first.outputPreview)
  }
  if (!title && first.firstAttachmentName) {
    title = truncateClean(`附件 · ${first.firstAttachmentName}`, 26)
  }
  if (!title) {
    const hosts = Array.from(extractUrlHosts(firstPromptRaw))
    if (hosts[0]) title = `${hosts[0]} 链接讨论`
  }
  if (!title) {
    title = firstPromptRaw ? truncateClean(firstPromptRaw, 26) : '对话记录'
  }

  let preview = ''
  if (turns.length > 1) {
    const lastClean = last.prompt.replace(URL_RE, ' ').trim() || last.prompt.trim()
    preview = truncateClean(lastClean, 42)
  } else if (first.outputPreview.trim()) {
    preview = truncateClean(stripMarkdownNoise(first.outputPreview), 42)
  }

  return { title, preview }
}

function matchesSearch(haystacks: string[], terms: string[]): boolean {
  if (terms.length === 0) return true
  const joined = haystacks.join('\n').toLowerCase()
  return terms.every(term => joined.includes(term))
}

function isActiveStatus(status: JobStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'waiting'
}

/**
 * Multi-dimensional rule-based daily timeline aggregation (zero LLM cost):
 * 1. Bucket by natural day in the user's timezone (newest day first).
 * 2. Separate user conversations from scheduled tasks so schedules never split/pollute chat episodes.
 * 3. Segment user turns into Episodes using a 25-min base gap + 60-min semantic/anaphoric continuation window.
 * 4. Fold scheduled runs within each day by normalized schedule family name.
 * 5. Support case-insensitive multi-term search across titles, prompts, outputs, and schedule families.
 */
export function buildDailyTimelineIndex(
  items: ReadonlyArray<TimelineIndexSourceItem>,
  options: { timeZone?: string | null; now?: number; query?: string } = {},
): DailyTimelineIndex {
  const tz = resolveTimeZone(options.timeZone)
  const extract = createDatePartsExtractor(tz)
  const now = options.now ?? Date.now()
  const today = extract(now)
  const yesterdayKey = getYesterdayKey(today)
  const searchTerms = (options.query ?? '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)

  // Group chronologically sorted items by natural day key
  const sorted = [...items].sort((a, b) => a.seq - b.seq)
  const byDay = new Map<string, { parts: DateParts; items: TimelineIndexSourceItem[] }>()
  for (const item of sorted) {
    const parts = extract(item.createdAt)
    let bucket = byDay.get(parts.dayKey)
    if (!bucket) {
      bucket = { parts, items: [] }
      byDay.set(parts.dayKey, bucket)
    }
    bucket.items.push(item)
  }

  const dayEntries = Array.from(byDay.values()).sort((a, b) => b.parts.dayKey.localeCompare(a.parts.dayKey))
  const days: TimelineDayGroup[] = []

  for (const bucket of dayEntries) {
    const userTurns = bucket.items.filter(it => it.source !== 'schedule')
    const schedTurns = bucket.items.filter(it => it.source === 'schedule')
    const entries: TimelineDirectoryEntry[] = []

    // 1. Segment user turns into Episodes
    const rawEpisodes: TimelineIndexSourceItem[][] = []
    for (const turn of userTurns) {
      const current = rawEpisodes[rawEpisodes.length - 1]
      if (!current) {
        rawEpisodes.push([turn])
        continue
      }
      const prev = current[current.length - 1]!
      const gap = Math.max(0, turn.createdAt - prev.createdAt)
      if (gap <= EPISODE_BASE_GAP_MS || (gap <= EPISODE_CONTINUATION_MAX_GAP_MS && isSemanticContinuation(current, turn))) {
        current.push(turn)
      } else {
        rawEpisodes.push([turn])
      }
    }

    let episodeCount = 0
    for (const turns of rawEpisodes) {
      const first = turns[0]!
      const last = turns[turns.length - 1]!
      const { title, preview } = extractEpisodeTitle(turns)
      const haystack = [
        title,
        preview,
        ...turns.map(t => t.prompt),
        ...turns.map(t => t.outputPreview),
        ...turns.map(t => t.firstAttachmentName ?? ''),
      ]
      if (!matchesSearch(haystack, searchTerms)) continue

      const startParts = extract(first.createdAt)
      const ep: TimelineEpisodeEntry = {
        kind: 'episode',
        key: `ep:${bucket.parts.dayKey}:${first.seq}`,
        dayKey: bucket.parts.dayKey,
        title,
        preview,
        turnCount: turns.length,
        firstSeq: first.seq,
        lastSeq: last.seq,
        firstJobId: first.id,
        lastJobId: last.id,
        startedAt: first.createdAt,
        endedAt: last.createdAt,
        timeLabel: `${startParts.hour}:${startParts.minute}`,
        hasActive: turns.some(t => isActiveStatus(t.status)),
        hasError: turns.some(t => t.status === 'failed'),
      }
      entries.push(ep)
      episodeCount++
    }

    // 2. Fold scheduled runs by normalized family name
    const familyMap = new Map<string, TimelineIndexSourceItem[]>()
    for (const run of schedTurns) {
      const family = normalizeScheduleFamily(run.scheduleName)
      let list = familyMap.get(family)
      if (!list) {
        list = []
        familyMap.set(family, list)
      }
      list.push(run)
    }

    let scheduleRunCount = 0
    for (const [familyName, runs] of familyMap.entries()) {
      const haystack = [
        familyName,
        ...runs.map(r => r.scheduleName ?? ''),
        ...runs.map(r => r.outputPreview),
      ]
      if (!matchesSearch(haystack, searchTerms)) continue

      const first = runs[0]!
      const last = runs[runs.length - 1]!
      const endParts = extract(last.createdAt)
      const runRefs: TimelineScheduleRunRef[] = [...runs]
        .reverse()
        .map(r => {
          const rp = extract(r.createdAt)
          return {
            seq: r.seq,
            jobId: r.id,
            createdAt: r.createdAt,
            timeLabel: `${rp.hour}:${rp.minute}`,
            status: r.status,
            scheduleName: r.scheduleName?.trim() || familyName,
          }
        })

      const group: TimelineScheduleGroupEntry = {
        kind: 'schedule_group',
        key: `sg:${bucket.parts.dayKey}:${familyName}`,
        dayKey: bucket.parts.dayKey,
        familyName,
        runCount: runs.length,
        failedCount: runs.filter(r => r.status === 'failed').length,
        firstSeq: first.seq,
        lastSeq: last.seq,
        firstJobId: first.id,
        lastJobId: last.id,
        startedAt: first.createdAt,
        endedAt: last.createdAt,
        timeLabel: `${endParts.hour}:${endParts.minute}`,
        hasActive: runs.some(r => isActiveStatus(r.status)),
        runs: runRefs,
      }
      entries.push(group)
      scheduleRunCount += runs.length
    }

    if (entries.length === 0) continue

    entries.sort((a, b) => (b.endedAt - a.endedAt) || (b.lastSeq - a.lastSeq))

    days.push({
      dayKey: bucket.parts.dayKey,
      dayLabel: formatDayLabel(bucket.parts, today, yesterdayKey),
      episodeCount,
      scheduleRunCount,
      entries,
    })
  }

  return {
    timeZone: tz,
    totalJobs: items.length,
    days,
  }
}
