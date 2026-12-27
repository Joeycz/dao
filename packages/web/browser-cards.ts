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
  /** Ordered newest-visited first so items[0] is always the latest page/site. */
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

function getPreviewArtifacts(job: Job): JobMediaArtifact[] {
  const approvalIds = new Set(job.approvals.map(a => a.artifactId).filter(Boolean))
  return (job.mediaArtifacts ?? []).filter(a => !approvalIds.has(a.id))
}

function aggregateArtifacts(artifacts: JobMediaArtifact[], groupByHost: boolean): { cards: AggregatedBrowserCard[]; totalVisits: number } {
  const map = new Map<string, AggregatedBrowserCard>()
  const seenPages = new Set<string>()
  for (const a of artifacts) {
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
  // Return newest-visited first so cards[0] always represents the most recent site/tab.
  const cards = Array.from(map.values()).reverse()
  return {
    cards,
    totalVisits: Math.max(seenPages.size, cards.length),
  }
}

/**
 * Aggregates browser activity into ONE single browser card per session cluster,
 * keeping each card in its exact chronological position (before the turn's text reply):
 * - Consecutive browser turns (0 intervening turns) within 2 hours merge into ONE card.
 * - Nearby browser turns (<= 3 intervening non-browser turns) within 30 minutes merge into ONE card.
 * - Earlier turns in a merged cluster render no duplicate card ('superseded').
 * - Multiple pages/sites visited within a turn or cluster are folded inside that single card
 *   (deduplicated by hostname, newest-visited first, with an inline site switcher).
 */
export function computeTimelineBrowserPlan(
  jobs: Job[],
  activeBrowserJobId?: string | null,
  options?: { nearbyWindowMs?: number; consecutiveWindowMs?: number },
): Map<string, TurnBrowserPlan> {
  const nearbyWindowMs = options?.nearbyWindowMs ?? NEARBY_BROWSER_WINDOW_MS
  const consecutiveWindowMs = options?.consecutiveWindowMs ?? CONSECUTIVE_BROWSER_WINDOW_MS
  const plans = new Map<string, TurnBrowserPlan>()
  type Cluster = {
    indices: number[]
    artifacts: JobMediaArtifact[]
    lastUpdatedAt: number
  }
  const clusters: Cluster[] = []

  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!
    const previews = getPreviewArtifacts(job)
    const active = isJobActive(job.status)
    const forceLive = active && job.id === activeBrowserJobId
    const usesBrowser = previews.length > 0 || forceLive
    if (!usesBrowser) {
      plans.set(job.id, { mode: 'none', cards: [], totalVisits: 0, mergedTurns: 0 })
      continue
    }

    const prevCluster = clusters[clusters.length - 1]
    const prevIdx = prevCluster ? prevCluster.indices[prevCluster.indices.length - 1]! : -1
    const gapTurns = prevIdx >= 0 ? (i - prevIdx - 1) : Number.POSITIVE_INFINITY
    const gapMs = prevCluster ? Math.max(0, job.createdAt - prevCluster.lastUpdatedAt) : Number.POSITIVE_INFINITY
    const canMerge = !!prevCluster && (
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

export function formatBrowserCardBadge(plan: TurnBrowserPlan): string {
  const parts: string[] = []
  if (plan.mergedTurns > 1) parts.push(`合并 ${plan.mergedTurns} 轮`)
  if (plan.cards.length > 1) parts.push(`${plan.cards.length} 个站点`)
  else if (plan.totalVisits > 1) parts.push(`${plan.totalVisits} 页`)
  return parts.join(' · ')
}
