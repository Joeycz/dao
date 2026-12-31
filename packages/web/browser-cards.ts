import type { Job, JobMediaArtifact } from '../shared/protocol.ts'

export interface AggregatedBrowserCard {
  key: string
  tabId: string | null
  pageUrl: string | null
  host: string
  title: string | null
  artifact: JobMediaArtifact | null
  visitCount: number
  lastVisitedAt: number
}

export interface TurnBrowserPlan {
  mode: 'none' | 'superseded' | 'card'
  /** Ordered newest-visited first so cards[0] is always the latest valid page. */
  cards: AggregatedBrowserCard[]
  totalVisits: number
  mergedTurns: number
}

export function extractHost(url?: string | null): string {
  if (!url || !/^https?:\/\//i.test(url)) return ''
  try {
    return new URL(url).hostname.replace(/^www\./, '').toLowerCase()
  } catch {
    return ''
  }
}

export function isJobActive(status: Job['status']): boolean {
  return status === 'queued' || status === 'running' || status === 'waiting'
}

/**
 * Prevents stale tabs from earlier or parallel jobs (e.g. a leftover weibo.com tab from an earlier
 * scheduled run) from bleeding into an active job's browser preview card before this job owns a tab.
 */
export function shouldUseLiveBrowserFrame(input: {
  active: boolean
  selected: Pick<AggregatedBrowserCard, 'tabId' | 'host'> | null
  liveFrame?: { src?: string | null; url?: string | null; tabId?: string | null } | null
  multiActiveBrowsers?: boolean
  allowUnboundLive?: boolean
}): boolean {
  const { active, selected, liveFrame, multiActiveBrowsers, allowUnboundLive } = input
  if (!active || !selected || !liveFrame || !liveFrame.src) return false
  if (!liveFrame.url || liveFrame.url === 'about:blank') return false
  if (allowUnboundLive) return true
  if (selected.tabId && liveFrame.tabId) {
    return selected.tabId === liveFrame.tabId
  }
  if (!multiActiveBrowsers && !selected.tabId && selected.host) {
    const liveHost = extractHost(liveFrame.url)
    return !!liveHost && liveHost === selected.host
  }
  return false
}

function isInternalErrorUrl(url?: string | null): boolean {
  return !!url && /^(chrome|chrome-error|devtools|edge):\/\//i.test(url.trim())
}

function getPreviewArtifacts(job: Job): JobMediaArtifact[] {
  const approvalIds = new Set(job.approvals.map(a => a.artifactId).filter(Boolean))
  return (job.mediaArtifacts ?? []).filter(a => !approvalIds.has(a.id))
}

function aggregateArtifacts(artifacts: JobMediaArtifact[], groupByHost: boolean): { cards: AggregatedBrowserCard[]; totalVisits: number } {
  const nonError = artifacts.filter(a => !isInternalErrorUrl(a.pageUrl))
  const list = nonError.length > 0 ? nonError : artifacts
  const map = new Map<string, AggregatedBrowserCard>()
  const seenPages = new Set<string>()
  for (const a of list) {
    const host = extractHost(a.pageUrl)
    const pageSig = a.pageUrl || a.tabId || a.id
    seenPages.add(pageSig)
    const key = groupByHost
      ? (host ? `host:${host}` : (a.tabId ? `tab:${a.tabId}` : 'legacy'))
      : (a.tabId ? `tab:${a.tabId}` : (host ? `host:${host}` : 'legacy'))
    const prev = map.get(key)
    if (prev) map.delete(key)
    map.set(key, {
      key,
      tabId: a.tabId ?? prev?.tabId ?? null,
      pageUrl: a.pageUrl ?? prev?.pageUrl ?? null,
      host: host || prev?.host || '',
      title: a.title || prev?.title || a.label || null,
      artifact: a,
      visitCount: (prev?.visitCount ?? 0) + 1,
      lastVisitedAt: Math.max(prev?.lastVisitedAt ?? 0, a.createdAt),
    })
  }
  const cards = Array.from(map.values()).reverse()
  return {
    cards,
    totalVisits: Math.max(seenPages.size, cards.length),
  }
}

/**
 * Treats the cloud browser card as a single ephemeral workspace across the timeline:
 * - While one or more browser jobs are actively running/waiting, each active browser job
 *   shows its live card and all older completed browser turns immediately retire ('superseded').
 * - When no browser job is active, ONLY the single most recent turn that used the browser
 *   retains a browser card (in its natural chronological position), regardless of elapsed time
 *   or whether turns alternated between user and scheduled runs.
 * - All earlier browser turns render no duplicate card ('superseded').
 */
export function computeTimelineBrowserPlan(
  jobs: Job[],
  activeBrowserJobIds?: string | ReadonlySet<string> | null,
): Map<string, TurnBrowserPlan> {
  const activeSet = activeBrowserJobIds instanceof Set
    ? activeBrowserJobIds
    : (typeof activeBrowserJobIds === 'string' && activeBrowserJobIds ? new Set([activeBrowserJobIds]) : new Set<string>())
  const plans = new Map<string, TurnBrowserPlan>()

  const activeBrowserIndices: number[] = []
  const allBrowserIndices: number[] = []
  const previewsByIndex = new Map<number, JobMediaArtifact[]>()

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!
    const previews = getPreviewArtifacts(job)
    const active = isJobActive(job.status)
    const forceLive = active && activeSet.has(job.id)
    const usesBrowser = previews.length > 0 || forceLive
    if (!usesBrowser) {
      plans.set(job.id, { mode: 'none', cards: [], totalVisits: 0, mergedTurns: 0 })
      continue
    }
    previewsByIndex.set(i, previews)
    allBrowserIndices.push(i)
    if (active) activeBrowserIndices.push(i)
  }

  if (allBrowserIndices.length === 0) return plans

  const visibleIndices = activeBrowserIndices.length > 0
    ? new Set(activeBrowserIndices)
    : new Set([allBrowserIndices[allBrowserIndices.length - 1]!])

  for (const idx of allBrowserIndices) {
    const job = jobs[idx]!
    if (!visibleIndices.has(idx)) {
      plans.set(job.id, { mode: 'superseded', cards: [], totalVisits: 0, mergedTurns: 0 })
      continue
    }
    const active = isJobActive(job.status)
    const agg = aggregateArtifacts(previewsByIndex.get(idx) ?? [], !active)
    plans.set(job.id, {
      mode: 'card',
      cards: agg.cards,
      totalVisits: agg.totalVisits,
      mergedTurns: 1,
    })
  }

  return plans
}
