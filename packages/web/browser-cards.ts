import type { Job, JobMediaArtifact } from '../shared/protocol.ts'

export const NEARBY_BROWSER_WINDOW_MS = 30 * 60 * 1000
export const CONSECUTIVE_BROWSER_WINDOW_MS = 2 * 60 * 60 * 1000
export const MAX_INTERVENING_NON_BROWSER_TURNS = 3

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
 * Aggregates browser activity into ONE clean browser card per session cluster,
 * always kept in its exact chronological position (before the turn's reply):
 * - Consecutive browser turns (0 intervening turns) within 2 hours merge into ONE card.
 * - Nearby browser turns (<= 3 intervening non-browser turns) within 30 minutes merge into ONE card.
 * - Earlier turns in a merged cluster render no duplicate card ('superseded').
 */
export function computeTimelineBrowserPlan(
  jobs: Job[],
  activeBrowserJobIds?: string | ReadonlySet<string> | null,
  options?: { nearbyWindowMs?: number; consecutiveWindowMs?: number },
): Map<string, TurnBrowserPlan> {
  const nearbyWindowMs = options?.nearbyWindowMs ?? NEARBY_BROWSER_WINDOW_MS
  const consecutiveWindowMs = options?.consecutiveWindowMs ?? CONSECUTIVE_BROWSER_WINDOW_MS
  const activeSet = activeBrowserJobIds instanceof Set
    ? activeBrowserJobIds
    : (typeof activeBrowserJobIds === 'string' && activeBrowserJobIds ? new Set([activeBrowserJobIds]) : new Set<string>())
  const plans = new Map<string, TurnBrowserPlan>()
  type Cluster = {
    indices: number[]
    artifacts: JobMediaArtifact[]
    lastUpdatedAt: number
    hasActive: boolean
    source: 'user' | 'schedule'
  }
  const clusters: Cluster[] = []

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

    const source: 'user' | 'schedule' = job.source === 'schedule' ? 'schedule' : 'user'
    const prevCluster = clusters[clusters.length - 1]
    const prevIdx = prevCluster ? prevCluster.indices[prevCluster.indices.length - 1]! : -1
    const gapTurns = prevIdx >= 0 ? (i - prevIdx - 1) : Number.POSITIVE_INFINITY
    const gapMs = prevCluster ? Math.max(0, job.createdAt - prevCluster.lastUpdatedAt) : Number.POSITIVE_INFINITY
    const canMerge = !!prevCluster
      && !active
      && !prevCluster.hasActive
      && prevCluster.source === source
      && (
        (gapTurns === 0 && gapMs <= consecutiveWindowMs)
        || (gapTurns <= MAX_INTERVENING_NON_BROWSER_TURNS && gapMs <= nearbyWindowMs)
      )

    if (canMerge) {
      prevCluster.indices.push(i)
      prevCluster.artifacts.push(...previews)
      prevCluster.lastUpdatedAt = Math.max(prevCluster.lastUpdatedAt, job.updatedAt || job.createdAt)
    } else {
      clusters.push({
        indices: [i],
        artifacts: [...previews],
        lastUpdatedAt: job.updatedAt || job.createdAt,
        hasActive: active,
        source,
      })
    }
  }

  for (const cluster of clusters) {
    const tailIdx = cluster.indices[cluster.indices.length - 1]!
    for (let k = 0; k < cluster.indices.length - 1; k++) {
      const earlier = jobs[cluster.indices[k]!]!
      plans.set(earlier.id, { mode: 'superseded', cards: [], totalVisits: 0, mergedTurns: 0 })
    }
    const tailJob = jobs[tailIdx]!
    const tailActive = isJobActive(tailJob.status)
    const sourceArtifacts = tailActive ? getPreviewArtifacts(tailJob) : cluster.artifacts
    const agg = aggregateArtifacts(sourceArtifacts, !tailActive)
    plans.set(tailJob.id, {
      mode: 'card',
      cards: agg.cards,
      totalVisits: agg.totalVisits,
      mergedTurns: cluster.indices.length,
    })
  }

  return plans
}
