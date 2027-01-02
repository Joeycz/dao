import { existsSync, lstatSync, mkdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type {
  MemoryItem,
  ProviderApi,
  ProviderLocality,
  ReflectionConfig,
  ReflectionRunState,
  ReflectionState,
} from '../shared/protocol.ts'
import { normalizeScheduleFamily } from '../shared/timeline-episodes.ts'
import { serverTimeZone, wallOf, zoneOrNull } from './cron-tz.ts'
import { recordAudit } from './db.ts'
import type { MemoryStore } from './memory.ts'
import { resolveProviderEndpointUrl } from './provider.ts'
import { scrubSecrets } from './scrub.ts'

export const GENERAL_PLAYBOOK_SLUG = 'daily-reflection-playbook'
export const DOMAIN_PLAYBOOK_PREFIX = 'playbook-'

const META_CONFIG_KEY = 'reflection.config'
const META_LAST_RUN_KEY = 'reflection.last_run'

const MAX_DIGEST_CHARS = 3000
const MAX_GENERAL_PLAYBOOK_CHARS = 380
const MAX_DOMAIN_PLAYBOOK_CHARS = 700
const MAX_DOMAIN_UPDATES_PER_RUN = 2
const HIGH_ROUND_THRESHOLD = 45
const VARIANCE_MIN_ROUNDS = 35
const VARIANCE_MIN_RATIO = 1.4
const TICK_INTERVAL_MS = 15 * 60 * 1000
const LLM_TIMEOUT_MS = 90_000
const REFLECTION_MAX_TOKENS = 4096

export const DEFAULT_REFLECTION_CONFIG: ReflectionConfig = {
  enabled: true,
  hour: 23,
  minute: 30,
  maxDomainPlaybooks: 8,
  staleDays: 14,
}

const TRANSIENT_ERROR_RE = /(?:\b(?:429|500|502|503|504|408)\b|rate.?limit|too many requests|overloaded|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|fetch failed|socket hang up|长时间无响应|网络异常|服务暂时|超时停止|登录态|重新登录|需要登录)/i
const STEP_CAP_SIGNAL_RE = /(?:安全步数上限|步数上限|自动止损|截断|未能收敛)/

export function isTransientInfraError(errorText?: string | null): boolean {
  if (!errorText) return false
  return TRANSIENT_ERROR_RE.test(errorText)
}

export function sanitizePlaybookDomain(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/^playbook-+/, '')
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return clean
}

function localDayParts(nowMs: number, tz?: string | null): { dayKey: string; hour: number; minute: number } {
  const zone = zoneOrNull(tz) ?? zoneOrNull(serverTimeZone()) ?? 'UTC'
  const wall = new Date(wallOf(nowMs, zone))
  const y = wall.getUTCFullYear()
  const m = String(wall.getUTCMonth() + 1).padStart(2, '0')
  const d = String(wall.getUTCDate()).padStart(2, '0')
  return {
    dayKey: `${y}-${m}-${d}`,
    hour: wall.getUTCHours(),
    minute: wall.getUTCMinutes(),
  }
}

function compactLine(text: string | null | undefined, maxLen: number): string {
  const clean = (text || '').replace(/\s+/g, ' ').trim()
  if (!clean) return ''
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean
}

function summarizeThinkingCue(thinking: string | null | undefined): string {
  if (!thinking) return ''
  const chunks = thinking
    .split(/\n+/)
    .map(s => s.replace(/\s+/g, ' ').trim())
    .filter(s => s.length >= 10)
  if (chunks.length === 0) return ''
  const first = compactLine(chunks[0], 90)
  const last = chunks.length > 1 ? compactLine(chunks[chunks.length - 1], 90) : ''
  return last && last !== first ? `起手:${first} | 收尾:${last}` : `线索:${first}`
}

export interface DailyHealthDigest {
  dayKey: string
  totalJobs: number
  userJobs: number
  scheduleJobs: number
  completedJobs: number
  failedJobs: number
  transientInfraErrors: number
  actionableFailureCount: number
  highRoundOutlierCount: number
  familyContrastCount: number
  hasSignal: boolean
  text: string
}

interface DigestJobRow {
  seq: number
  id: string
  status: string
  source: string | null
  schedule_name: string | null
  prompt: string
  output: string
  thinking: string | null
  error: string | null
  created_at: number
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  request_count: number | null
  compaction_count: number | null
}

/**
 * Pure server-side evidence aggregator: builds a compact (<= 3 KB) health & variance digest
 * over the past 24 hours, strictly filtering transient infra glitches (429/5xx/network/login)
 * so reflection only learns from concrete, verified execution patterns.
 */
export function buildDailyHealthDigest(
  db: DatabaseSync,
  options: {
    now?: number
    timeZone?: string | null
    windowMs?: number
    getExtraSecrets?: () => string[]
  } = {},
): DailyHealthDigest {
  const now = options.now ?? Date.now()
  const windowMs = Math.max(60 * 60 * 1000, options.windowMs ?? 24 * 60 * 60 * 1000)
  const cutoff = now - windowMs
  const { dayKey } = localDayParts(now, options.timeZone)
  const secrets = options.getExtraSecrets?.() ?? []
  const scrub = (s: string) => scrubSecrets(s, secrets)

  const rows = db.prepare(`
    SELECT j.seq, j.id, j.status, j.source, j.schedule_name,
           j.prompt, j.output, j.thinking, j.error, j.created_at,
           u.input_tokens, u.output_tokens, u.cache_read_tokens,
           u.request_count, u.compaction_count
    FROM jobs j
    LEFT JOIN job_usage u ON u.job_id = j.id
    WHERE j.created_at >= ?
      AND j.status IN ('completed', 'failed', 'cancelled')
    ORDER BY j.seq ASC
  `).all(cutoff) as unknown as DigestJobRow[]

  let userJobs = 0
  let scheduleJobs = 0
  let completedJobs = 0
  let failedJobs = 0
  let transientInfraErrors = 0
  let totalReqs = 0
  let totalInp = 0
  let totalCr = 0
  let totalOut = 0

  const actionableFailures: DigestJobRow[] = []
  const highRoundOutliers: DigestJobRow[] = []
  const byFamily = new Map<string, DigestJobRow[]>()

  for (const r of rows) {
    if (r.source === 'schedule') {
      scheduleJobs += 1
      const fam = normalizeScheduleFamily(r.schedule_name || '')
      if (fam) {
        const list = byFamily.get(fam) ?? []
        list.push(r)
        byFamily.set(fam, list)
      }
    } else {
      userJobs += 1
    }

    if (r.status === 'completed') completedJobs += 1
    if (r.status === 'failed') {
      failedJobs += 1
      if (isTransientInfraError(r.error)) {
        transientInfraErrors += 1
      } else {
        actionableFailures.push(r)
      }
    }

    const reqs = Number(r.request_count ?? 0)
    totalReqs += reqs
    totalInp += Number(r.input_tokens ?? 0)
    totalCr += Number(r.cache_read_tokens ?? 0)
    totalOut += Number(r.output_tokens ?? 0)

    const hitCapCue = STEP_CAP_SIGNAL_RE.test(r.output || '') || STEP_CAP_SIGNAL_RE.test(r.error || '')
    if (reqs >= HIGH_ROUND_THRESHOLD || hitCapCue) {
      highRoundOutliers.push(r)
    }
  }

  // Same-family efficiency contrasts (fastest completed vs slowest/capped run)
  const familyContrasts: Array<{ family: string; fast: DigestJobRow; slow: DigestJobRow; count: number }> = []
  for (const [family, list] of byFamily.entries()) {
    const withReqs = list.filter(r => Number(r.request_count ?? 0) > 0)
    if (withReqs.length < 2) continue
    const completed = withReqs.filter(r => r.status === 'completed')
    if (completed.length === 0) continue
    const fast = completed.reduce((best, cur) => (Number(cur.request_count ?? 0) < Number(best.request_count ?? 0) ? cur : best))
    const slow = withReqs.reduce((worst, cur) => (Number(cur.request_count ?? 0) > Number(worst.request_count ?? 0) ? cur : worst))
    const fastReqs = Number(fast.request_count ?? 0)
    const slowReqs = Number(slow.request_count ?? 0)
    if (slow.seq !== fast.seq && slowReqs >= VARIANCE_MIN_ROUNDS && slowReqs / Math.max(1, fastReqs) >= VARIANCE_MIN_RATIO) {
      familyContrasts.push({ family, fast, slow, count: list.length })
    }
  }
  familyContrasts.sort((a, b) => Number(b.slow.request_count ?? 0) - Number(a.slow.request_count ?? 0))

  const topFailures = actionableFailures.slice(-4)
  const topHighRounds = highRoundOutliers
    .slice()
    .sort((a, b) => Number(b.request_count ?? 0) - Number(a.request_count ?? 0))
    .slice(0, 4)
  const topContrasts = familyContrasts.slice(0, 3)

  const promptDenom = totalInp + totalCr
  const cacheHit = promptDenom > 0 ? `${((totalCr / promptDenom) * 100).toFixed(1)}%` : 'n/a'
  const totalTokM = ((totalInp + totalCr + totalOut) / 1e6).toFixed(2)

  const lines: string[] = [
    `[运行体检摘要 · ${dayKey} · 近 24h]`,
    `总任务 ${rows.length}（对话 ${userJobs} / 定时 ${scheduleJobs}），成功 ${completedJobs}，失败 ${failedJobs}；总请求 ${totalReqs} 轮，总 Token ${totalTokM}M，缓存命中 ${cacheHit}。`,
  ]
  if (transientInfraErrors > 0) {
    lines.push(`偶发网络/限流/登录类异常 ${transientInfraErrors} 次（已自动排除，不纳入经验沉淀）。`)
  }

  if (topFailures.length > 0) {
    lines.push('', '## 非基础设施失败样本')
    for (const r of topFailures) {
      const tag = r.source === 'schedule' ? `定时:${normalizeScheduleFamily(r.schedule_name || '') || '未知'}` : '对话'
      const reqs = Number(r.request_count ?? 0)
      lines.push(`- #${r.seq} [${tag}, ${reqs}轮] 目标: ${scrub(compactLine(r.prompt, 70))} | 错误: ${scrub(compactLine(r.error, 110))}`)
    }
  }

  if (topHighRounds.length > 0) {
    lines.push('', '## 高步数 / 接近上限样本')
    for (const r of topHighRounds) {
      const tag = r.source === 'schedule' ? `定时:${normalizeScheduleFamily(r.schedule_name || '') || '未知'}` : '对话'
      const reqs = Number(r.request_count ?? 0)
      const capTag = STEP_CAP_SIGNAL_RE.test(r.output || '') ? ' [触顶/截断]' : ''
      const cue = summarizeThinkingCue(r.thinking)
      lines.push(`- #${r.seq} [${tag}, ${r.status}, ${reqs}轮${capTag}] 目标: ${scrub(compactLine(r.prompt, 60))}${cue ? ` | ${scrub(cue)}` : ''}`)
    }
  }

  if (topContrasts.length > 0) {
    lines.push('', '## 同类任务快慢对照')
    for (const c of topContrasts) {
      const fastCue = summarizeThinkingCue(c.fast.thinking)
      const slowCue = summarizeThinkingCue(c.slow.thinking)
      lines.push(
        `- 「${scrub(c.family)}」（共 ${c.count} 次）：最快 #${c.fast.seq}（${c.fast.request_count}轮${fastCue ? `，${scrub(fastCue)}` : ''}） vs 最慢 #${c.slow.seq}（${c.slow.request_count}轮，${c.slow.status}${slowCue ? `，${scrub(slowCue)}` : ''}）`,
      )
    }
  }

  let text = lines.join('\n')
  if (text.length > MAX_DIGEST_CHARS) {
    text = text.slice(0, MAX_DIGEST_CHARS - 1) + '…'
  }

  const hasSignal = rows.length >= 2 && (
    topFailures.length > 0
    || topHighRounds.length > 0
    || topContrasts.length > 0
  )

  return {
    dayKey,
    totalJobs: rows.length,
    userJobs,
    scheduleJobs,
    completedJobs,
    failedJobs,
    transientInfraErrors,
    actionableFailureCount: topFailures.length,
    highRoundOutlierCount: topHighRounds.length,
    familyContrastCount: topContrasts.length,
    hasSignal,
    text,
  }
}

export interface ReflectionLlmTarget {
  baseUrl: string
  apiKey: string
  model: string
  api?: ProviderApi
  locality?: ProviderLocality
}

const reflectionOutputSchema = z.object({
  summary: z.string().trim().min(1).max(300),
  generalPlaybook: z.string().trim().max(MAX_GENERAL_PLAYBOOK_CHARS + 120).nullable().optional(),
  domainPlaybooks: z.array(z.object({
    domain: z.string().trim().min(1).max(48),
    title: z.string().trim().min(1).max(60),
    content: z.string().trim().min(1).max(MAX_DOMAIN_PLAYBOOK_CHARS + 200),
  })).max(MAX_DOMAIN_UPDATES_PER_RUN + 2).optional().default([]),
  retireSlugs: z.array(z.string().trim().min(1).max(64)).max(6).optional().default([]),
})

type ReflectionLlmOutput = z.infer<typeof reflectionOutputSchema>

function parseJsonFromLlm(raw: string): unknown {
  const trimmed = raw.trim()
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const candidate = fenced ? fenced[1]!.trim() : trimmed
  const firstBrace = candidate.indexOf('{')
  const lastBrace = candidate.lastIndexOf('}')
  if (firstBrace < 0 || lastBrace <= firstBrace) {
    throw new Error('自省模型未返回有效 JSON')
  }
  return JSON.parse(candidate.slice(firstBrace, lastBrace + 1))
}

async function defaultCallReflectionLlm(
  systemPrompt: string,
  userPrompt: string,
  target: ReflectionLlmTarget,
  extraSecrets: string[],
): Promise<string> {
  const safeUser = scrubSecrets(userPrompt, extraSecrets)
  if (target.api === 'anthropic-messages') {
    const url = resolveProviderEndpointUrl(target.baseUrl, '/v1/messages')
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': target.apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: target.model,
        max_tokens: REFLECTION_MAX_TOKENS,
        temperature: 0.15,
        system: systemPrompt,
        messages: [{ role: 'user', content: safeUser }],
      }),
      redirect: 'manual',
      signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
    })
    if (res.status >= 300 && res.status < 400) {
      res.body?.cancel().catch(() => {})
      throw new Error(`自省请求被重定向拒绝（HTTP ${res.status}）`)
    }
    if (!res.ok) {
      const txt = await res.text().catch(() => '')
      throw new Error(`自省模型调用失败（HTTP ${res.status}）：${txt.slice(0, 160)}`)
    }
    const json = await res.json() as {
      stop_reason?: string | null
      content?: Array<{ type?: string; text?: string }>
    }
    const text = (json.content ?? [])
      .filter(b => b.type === 'text' && typeof b.text === 'string')
      .map(b => b.text!)
      .join('\n')
      .trim()
    if (!text) {
      throw new Error(json.stop_reason === 'max_tokens' ? '自省模型输出达到 max_tokens 上限被截断' : '自省模型返回空内容')
    }
    if (json.stop_reason === 'max_tokens' && !text.includes('}')) {
      throw new Error('自省模型输出达到 max_tokens 上限被截断')
    }
    return scrubSecrets(text, extraSecrets)
  }

  const url = resolveProviderEndpointUrl(target.baseUrl, '/v1/chat/completions')
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${target.apiKey}`,
    },
    body: JSON.stringify({
      model: target.model,
      temperature: 0.15,
      max_tokens: REFLECTION_MAX_TOKENS,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: safeUser },
      ],
    }),
    redirect: 'manual',
    signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
  })
  if (res.status >= 300 && res.status < 400) {
    res.body?.cancel().catch(() => {})
    throw new Error(`自省请求被重定向拒绝（HTTP ${res.status}）`)
  }
  if (!res.ok) {
    const txt = await res.text().catch(() => '')
    throw new Error(`自省模型调用失败（HTTP ${res.status}）：${txt.slice(0, 160)}`)
  }
  const json = await res.json() as {
    choices?: Array<{ finish_reason?: string | null; message?: { content?: string } }>
  }
  const firstChoice = json.choices?.[0]
  const text = firstChoice?.message?.content?.trim()
  if (!text) {
    throw new Error(firstChoice?.finish_reason === 'length' ? '自省模型输出达到 max_tokens 上限被截断' : '自省模型返回空内容')
  }
  if (firstChoice?.finish_reason === 'length' && !text.includes('}')) {
    throw new Error('自省模型输出达到 max_tokens 上限被截断')
  }
  return scrubSecrets(text, extraSecrets)
}

function mirrorPlaybookFile(workspaceDir: string, domain: string, title: string, content: string): void {
  try {
    const wsStat = lstatSync(workspaceDir, { throwIfNoEntry: false })
    if (!wsStat || wsStat.isSymbolicLink() || !wsStat.isDirectory()) return
    const realWs = realpathSync(workspaceDir)
    const dir = join(realWs, 'playbooks')
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 })
    const dirStat = lstatSync(dir, { throwIfNoEntry: false })
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return
    const realDir = realpathSync(dir)
    if (dirname(realDir) !== realWs) return
    const filePath = join(realDir, `${domain}.md`)
    const existingStat = lstatSync(filePath, { throwIfNoEntry: false })
    if (existingStat && existingStat.isSymbolicLink()) return
    const md = `# ${title}\n\n> 由 Dao 每日自省自动沉淀（可按需修改或删除，最后更新：${new Date().toISOString()}）\n\n${content}\n`
    writeFileSync(filePath, md, { mode: 0o600 })
  } catch { /* best-effort workspace mirror */ }
}

function removePlaybookMirror(workspaceDir: string, slug: string): void {
  if (!slug.startsWith(DOMAIN_PLAYBOOK_PREFIX)) return
  const domain = sanitizePlaybookDomain(slug.slice(DOMAIN_PLAYBOOK_PREFIX.length))
  if (!domain) return
  try {
    const realWs = realpathSync(workspaceDir)
    const dir = join(realWs, 'playbooks')
    const dirStat = lstatSync(dir, { throwIfNoEntry: false })
    if (!dirStat || dirStat.isSymbolicLink() || !dirStat.isDirectory()) return
    const realDir = realpathSync(dir)
    const filePath = join(realDir, `${domain}.md`)
    const st = lstatSync(filePath, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || !st.isFile()) return
    if (dirname(realpathSync(filePath)) !== realDir) return
    unlinkSync(filePath)
  } catch { /* ignore */ }
}

const REFLECTION_SYSTEM_PROMPT = [
  '你是 Dao 的执行复盘与经验提炼模块。目标是基于当天真实的运行体检数据，沉淀可复用的高质量执行经验，帮助未来所有复杂任务（定时或对话）更稳、更省步数地完成。',
  '严格约束（必须遵守）：',
  '1. 只输出一个合法 JSON 对象，字段：{"summary":"1-2句中文总结","generalPlaybook":string|null,"domainPlaybooks":[{"domain":"短英文或中文标识","title":"简短标题","content":"可执行SOP"}],"retireSlugs":["playbook-..."]}。',
  '2. 证据驱动：每条经验必须直接对应体检摘要中的真实对比或反复出现的问题，严禁编造或臆测。',
  '3. 严禁把偶发 429/5xx/网络超时/登录失效固化为长期规则。',
  '4. 极度克制与覆写合并：',
  '   - generalPlaybook（跨领域通用执行纪律）总长严禁超过 380 字；若现有版本已足够好且今天无新通用规律，必须返回 null（不覆写）。',
  '   - domainPlaybooks（领域/任务族专属高效做法，如优先复用批处理脚本而非逐页点击、固定检查顺序等）单次最多返回 2 条，每条不超过 650 字；如果对应 domain 已存在旧条目，请返回精炼合并后的完整新版。',
  '   - retireSlugs 仅可填写已过时或被合并的旧 "playbook-*" slug，绝不可包含用户记忆。',
  '5. 不要在文本中泄露任何密钥、Token 或敏感凭据。',
].join('\n')

export function createReflectionEngine(options: {
  db: DatabaseSync
  dataDir: string
  memory: MemoryStore
  resolveProvider: () => ReflectionLlmTarget | null
  getTimeZone: () => string | null
  hasActiveJobs: () => boolean
  getExtraSecrets?: () => string[]
  callLlm?: (systemPrompt: string, userPrompt: string, target: ReflectionLlmTarget) => Promise<string>
}) {
  const { db, dataDir, memory, resolveProvider, getTimeZone, hasActiveJobs } = options
  const workspaceDir = join(dataDir, 'workspace')
  let timer: NodeJS.Timeout | null = null
  let inFlight: Promise<ReflectionRunState> | null = null

  function readMetaJson<T>(key: string): T | null {
    const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value?: string } | undefined
    if (!row?.value) return null
    try {
      return JSON.parse(row.value) as T
    } catch {
      return null
    }
  }

  function writeMetaJson(key: string, value: unknown) {
    db.prepare(`
      INSERT INTO meta (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, JSON.stringify(value))
  }

  function getConfig(): ReflectionConfig {
    const raw = readMetaJson<Partial<ReflectionConfig>>(META_CONFIG_KEY)
    return {
      enabled: typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_REFLECTION_CONFIG.enabled,
      hour: typeof raw?.hour === 'number' && Number.isInteger(raw.hour) && raw.hour >= 0 && raw.hour <= 23
        ? raw.hour
        : DEFAULT_REFLECTION_CONFIG.hour,
      minute: typeof raw?.minute === 'number' && Number.isInteger(raw.minute) && raw.minute >= 0 && raw.minute <= 59
        ? raw.minute
        : DEFAULT_REFLECTION_CONFIG.minute,
      maxDomainPlaybooks: typeof raw?.maxDomainPlaybooks === 'number' && raw.maxDomainPlaybooks >= 1 && raw.maxDomainPlaybooks <= 20
        ? Math.floor(raw.maxDomainPlaybooks)
        : DEFAULT_REFLECTION_CONFIG.maxDomainPlaybooks,
      staleDays: typeof raw?.staleDays === 'number' && raw.staleDays >= 3 && raw.staleDays <= 90
        ? Math.floor(raw.staleDays)
        : DEFAULT_REFLECTION_CONFIG.staleDays,
    }
  }

  function updateConfig(
    patch: Partial<Pick<ReflectionConfig, 'enabled' | 'hour' | 'minute' | 'maxDomainPlaybooks' | 'staleDays'>>,
    actor = 'owner',
  ): ReflectionConfig {
    const cur = getConfig()
    const next: ReflectionConfig = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : cur.enabled,
      hour: typeof patch.hour === 'number' && Number.isInteger(patch.hour) && patch.hour >= 0 && patch.hour <= 23
        ? patch.hour
        : cur.hour,
      minute: typeof patch.minute === 'number' && Number.isInteger(patch.minute) && patch.minute >= 0 && patch.minute <= 59
        ? patch.minute
        : cur.minute,
      maxDomainPlaybooks: typeof patch.maxDomainPlaybooks === 'number' && patch.maxDomainPlaybooks >= 1 && patch.maxDomainPlaybooks <= 20
        ? Math.floor(patch.maxDomainPlaybooks)
        : cur.maxDomainPlaybooks,
      staleDays: typeof patch.staleDays === 'number' && patch.staleDays >= 3 && patch.staleDays <= 90
        ? Math.floor(patch.staleDays)
        : cur.staleDays,
    }
    writeMetaJson(META_CONFIG_KEY, next)
    recordAudit(db, actor, 'reflection.config_updated', next)
    return next
  }

  function getLastRun(): ReflectionRunState | null {
    return readMetaJson<ReflectionRunState>(META_LAST_RUN_KEY)
  }

  function loadPlaybooks(): { generalPlaybook: MemoryItem | null; domainPlaybooks: MemoryItem[] } {
    const all = memory.listMemories(undefined, 200, { includePrivate: true })
    const generalPlaybook = all.find(m => m.slug === GENERAL_PLAYBOOK_SLUG) ?? null
    const domainPlaybooks = all
      .filter(m => m.slug.startsWith(DOMAIN_PLAYBOOK_PREFIX))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    return { generalPlaybook, domainPlaybooks }
  }

  function getStatus(): ReflectionState {
    const { generalPlaybook, domainPlaybooks } = loadPlaybooks()
    return {
      config: getConfig(),
      lastRun: getLastRun(),
      generalPlaybook,
      domainPlaybooks,
      running: inFlight !== null,
    }
  }

  function pruneStaleDomainPlaybooks(now: number, cfg: ReflectionConfig, protectedSlugs: Set<string>): string[] {
    const { domainPlaybooks } = loadPlaybooks()
    const pruned: string[] = []
    const cutoff = now - cfg.staleDays * 24 * 60 * 60 * 1000
    // Keep newest maxDomainPlaybooks; retire anything beyond cap OR older than staleDays when > 2 exist
    for (let i = 0; i < domainPlaybooks.length; i++) {
      const item = domainPlaybooks[i]!
      if (protectedSlugs.has(item.slug)) continue
      const overCap = i >= cfg.maxDomainPlaybooks
      const stale = item.updatedAt < cutoff
      if (overCap || stale) {
        if (memory.forgetMemory(item.slug, { includePrivate: true })) {
          removePlaybookMirror(workspaceDir, item.slug)
          pruned.push(item.slug)
        }
      }
    }
    return pruned
  }

  async function executeRun(params: {
    trigger: 'daily' | 'manual'
    actor?: string
    force?: boolean
    now?: number
  }): Promise<ReflectionRunState> {
    const now = params.now ?? Date.now()
    const cfg = getConfig()
    const tz = getTimeZone()
    const actor = params.actor ?? (params.trigger === 'daily' ? 'system' : 'owner')
    const digest = buildDailyHealthDigest(db, {
      now,
      timeZone: tz,
      getExtraSecrets: options.getExtraSecrets,
    })
    const outlierCount = digest.actionableFailureCount + digest.highRoundOutlierCount + digest.familyContrastCount

    const saveResult = (res: ReflectionRunState): ReflectionRunState => {
      writeMetaJson(META_LAST_RUN_KEY, res)
      recordAudit(db, actor, 'reflection.completed', {
        dayKey: res.dayKey,
        trigger: res.trigger,
        status: res.status,
        analyzedJobs: res.analyzedJobs,
        outlierCount: res.outlierCount,
        updatedGeneralPlaybook: res.updatedGeneralPlaybook,
        updatedDomainSlugs: res.updatedDomainSlugs,
        prunedSlugs: res.prunedSlugs,
        summary: res.summary,
        ...(res.error ? { error: res.error } : {}),
      })
      return res
    }

    if (digest.totalJobs === 0 || (!digest.hasSignal && !params.force)) {
      const pruned = pruneStaleDomainPlaybooks(now, cfg, new Set())
      return saveResult({
        dayKey: digest.dayKey,
        ranAt: now,
        trigger: params.trigger,
        status: 'skipped_no_signal',
        analyzedJobs: digest.totalJobs,
        outlierCount,
        updatedGeneralPlaybook: false,
        updatedDomainSlugs: [],
        prunedSlugs: pruned,
        digestPreview: digest.text.slice(0, 1200),
        summary: digest.totalJobs === 0
          ? '近 24 小时暂无已完成任务，跳过经验提炼。'
          : '近 24 小时任务运行平稳（无失败、无高步数异常或明显效率差异），无需更新经验。',
      })
    }

    const target = resolveProvider()
    if (!target || !target.apiKey) {
      return saveResult({
        dayKey: digest.dayKey,
        ranAt: now,
        trigger: params.trigger,
        status: 'skipped_unconfigured',
        analyzedJobs: digest.totalJobs,
        outlierCount,
        updatedGeneralPlaybook: false,
        updatedDomainSlugs: [],
        prunedSlugs: [],
        digestPreview: digest.text.slice(0, 1200),
        summary: '尚未配置可用 AI 模型，跳过本次每日自省。',
      })
    }

    const { generalPlaybook, domainPlaybooks } = loadPlaybooks()
    const existingGeneralText = generalPlaybook?.content?.trim() || '（暂无）'
    const existingDomainsText = domainPlaybooks.length > 0
      ? domainPlaybooks.map(m => `- ${m.slug}（更新于 ${new Date(m.updatedAt).toISOString().slice(0, 10)}）：${compactLine(m.content, 200)}`).join('\n')
      : '（暂无）'

    const userPrompt = [
      digest.text,
      '',
      '## 现有通用执行纪律（daily-reflection-playbook）',
      existingGeneralText,
      '',
      '## 现有领域经验（playbook-*）',
      existingDomainsText,
      '',
      '请基于上述真实证据判断是否需要提炼或更新经验，并严格按要求返回单个 JSON 对象。',
    ].join('\n')

    try {
      const secrets = options.getExtraSecrets?.() ?? []
      const rawReply = options.callLlm
        ? await options.callLlm(REFLECTION_SYSTEM_PROMPT, userPrompt, target)
        : await defaultCallReflectionLlm(REFLECTION_SYSTEM_PROMPT, userPrompt, target, secrets)
      const parsedJson = parseJsonFromLlm(rawReply)
      const parsed: ReflectionLlmOutput = reflectionOutputSchema.parse(parsedJson)

      const locality: ProviderLocality = target.locality ?? 'external'
      let updatedGeneralPlaybook = false
      const updatedDomainSlugs: string[] = []
      const retiredSlugs: string[] = []
      const protectedSlugs = new Set<string>()

      // 1. Fixed-slug upsert for universal discipline (bounded <= 500 chars so MEMORY.md stays lean)
      if (parsed.generalPlaybook && parsed.generalPlaybook.trim()) {
        const cleanGeneral = scrubSecrets(parsed.generalPlaybook, secrets).trim().slice(0, MAX_GENERAL_PLAYBOOK_CHARS)
        if (cleanGeneral && cleanGeneral !== (generalPlaybook?.content?.trim() ?? '')) {
          memory.saveMemory({
            slug: GENERAL_PLAYBOOK_SLUG,
            category: 'decision',
            locality,
            content: cleanGeneral,
          })
          updatedGeneralPlaybook = true
        }
      }

      // 2. Domain-specific SOPs stored in category='general' (indexed for memory_search, NOT polluting MEMORY.md)
      for (const item of parsed.domainPlaybooks.slice(0, MAX_DOMAIN_UPDATES_PER_RUN)) {
        const domain = sanitizePlaybookDomain(item.domain)
        if (!domain) continue
        const slug = `${DOMAIN_PLAYBOOK_PREFIX}${domain}`
        const cleanTitle = scrubSecrets(item.title, secrets).trim().slice(0, 60)
        const cleanBody = scrubSecrets(item.content, secrets).trim().slice(0, MAX_DOMAIN_PLAYBOOK_CHARS)
        if (!cleanBody) continue
        const formatted = `[${cleanTitle}] ${cleanBody}`
        const existing = domainPlaybooks.find(m => m.slug === slug)
        protectedSlugs.add(slug)
        if (existing && existing.content.trim() === formatted) continue
        memory.saveMemory({
          slug,
          category: 'general',
          locality,
          content: formatted,
        })
        mirrorPlaybookFile(workspaceDir, domain, cleanTitle, cleanBody)
        updatedDomainSlugs.push(slug)
      }

      // 3. Retire obsolete playbook-* entries only (never touches non-playbook user memories)
      for (const rawSlug of parsed.retireSlugs) {
        const slug = rawSlug.trim().toLowerCase()
        if (!slug.startsWith(DOMAIN_PLAYBOOK_PREFIX) || protectedSlugs.has(slug)) continue
        if (memory.forgetMemory(slug, { includePrivate: true })) {
          removePlaybookMirror(workspaceDir, slug)
          retiredSlugs.push(slug)
        }
      }

      // 4. Automatic stale decay + cap enforcement
      const decayed = pruneStaleDomainPlaybooks(now, cfg, protectedSlugs)
      const allPruned = Array.from(new Set([...retiredSlugs, ...decayed]))

      return saveResult({
        dayKey: digest.dayKey,
        ranAt: now,
        trigger: params.trigger,
        status: 'updated',
        analyzedJobs: digest.totalJobs,
        outlierCount,
        updatedGeneralPlaybook,
        updatedDomainSlugs,
        prunedSlugs: allPruned,
        digestPreview: digest.text.slice(0, 1200),
        summary: scrubSecrets(parsed.summary, secrets).trim().slice(0, 300),
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : '每日自省执行失败'
      return saveResult({
        dayKey: digest.dayKey,
        ranAt: now,
        trigger: params.trigger,
        status: 'failed',
        analyzedJobs: digest.totalJobs,
        outlierCount,
        updatedGeneralPlaybook: false,
        updatedDomainSlugs: [],
        prunedSlugs: [],
        digestPreview: digest.text.slice(0, 1200),
        summary: '本次自省未能完成，已保留现有经验不变。',
        error: msg.slice(0, 240),
      })
    }
  }

  async function runNow(params: {
    trigger?: 'daily' | 'manual'
    actor?: string
    force?: boolean
    now?: number
  } = {}): Promise<ReflectionRunState> {
    if (inFlight) return inFlight
    const task = executeRun({
      trigger: params.trigger ?? 'manual',
      actor: params.actor,
      force: params.force ?? true,
      now: params.now,
    })
    inFlight = task
    try {
      return await task
    } finally {
      if (inFlight === task) inFlight = null
    }
  }

  async function tick(now = Date.now()): Promise<ReflectionRunState | null> {
    if (inFlight) return null
    const cfg = getConfig()
    if (!cfg.enabled) return null
    if (hasActiveJobs()) return null
    const local = localDayParts(now, getTimeZone())
    const reachedWindow = local.hour > cfg.hour || (local.hour === cfg.hour && local.minute >= cfg.minute)
    if (!reachedWindow) return null
    const last = getLastRun()
    if (last && last.dayKey === local.dayKey) return null
    return runNow({ trigger: 'daily', actor: 'system', force: false, now })
  }

  function start() {
    if (timer) return
    timer = setInterval(() => {
      void tick().catch(() => {})
    }, TICK_INTERVAL_MS)
    timer.unref?.()
  }

  function stop() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
  }

  function onMemoryForgotten(slug: string) {
    removePlaybookMirror(workspaceDir, slug)
  }

  return {
    getConfig,
    updateConfig,
    getStatus,
    runNow,
    tick,
    start,
    stop,
    onMemoryForgotten,
  }
}

export type ReflectionEngine = ReturnType<typeof createReflectionEngine>
