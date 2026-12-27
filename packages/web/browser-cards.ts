import type { Job, JobMediaArtifact } from '../shared/protocol.ts'

export const NEARBY_BROWSER_WINDOW_MS = 30 * 60 * 1000
export const MAX_INTERVENING_NON_BROWSER_TURNS = 3
export const MAX_ACTIVE_LIVE_CARDS = 2

export interface AggregatedBrowserCard {
  key: string
  tabId: string | null
  pageUrl: string | null
  host: string
  title: string | null
  artifact: JobMediaArtifact | null
  visitCount: number
}

export interface TurnBrowserPlan {
  mode: 'none' | 'superseded' | 'active' | 'collapsed'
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
    })
  }
  return {
    cards: Array.from(map.values()),
    totalVisits: Math.max(seenPages.size, map.size),
  }
}

/**
 * Computes how browser activity should be presented across the timeline:
 * - Nearby browser turns within `NEARBY_BROWSER_WINDOW_MS` (and <= 3 intervening turns)
 *   are merged into one browser cluster: earlier turns render nothing ('superseded'),
 *   and the cluster's latest turn carries the aggregated summary.
 * - Active turns ('queued' | 'running' | 'waiting') render live preview cards (deduplicated per tab,
 *   UI caps visible live cards at 2 + overflow toggle).
 * - Completed/finished turns NEVER leave large screenshot cards permanently on screen;
 *   they collapse into a single compact 1-line bar deduplicated by hostname, expandable on demand.
 */
export function computeTimelineBrowserPlan(
  jobs: Job[],
  activeBrowserJobId?: string | null,
  windowMs = NEARBY_BROWSER_WINDOW_MS,
): Map<string, TurnBrowserPlan> {
  const plans = new Map<string, TurnBrowserPlan>()
  type Cluster = {
    indices: number[]
    artifacts: JobMediaArtifact[]
    lastUpdatedAt: number
    hasActive: boolean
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
    const canMerge = !!prevCluster && gapTurns <= MAX_INTERVENING_NON_BROWSER_TURNS && gapMs <= windowMs

    if (canMerge) {
      prevCluster.indices.push(i)
      prevCluster.artifacts.push(...previews)
      prevCluster.lastUpdatedAt = Math.max(prevCluster.lastUpdatedAt, job.updatedAt || job.createdAt)
      prevCluster.hasActive = prevCluster.hasActive || active
    } else {
      clusters.push({
        indices: [i],
        artifacts: [...previews],
        lastUpdatedAt: job.updatedAt || job.createdAt,
        hasActive: active,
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
    if (tailActive) {
      // Active turn shows its own live tabs (so stale screenshots from an earlier turn don't clutter live view).
      const tailPreviews = getPreviewArtifacts(tailJob)
      const agg = aggregateArtifacts(tailPreviews, false)
      plans.set(tailJob.id, {
        mode: 'active',
        cards: agg.cards,
        totalVisits: agg.totalVisits,
        mergedTurns: cluster.indices.length,
      })
    } else {
      // Completed cluster aggregates all visited sites by hostname into one compact collapsible summary bar.
      const agg = aggregateArtifacts(cluster.artifacts, true)
      plans.set(tailJob.id, {
        mode: 'collapsed',
        cards: agg.cards,
        totalVisits: agg.totalVisits,
        mergedTurns: cluster.indices.length,
      })
    }
  }

  return plans
}

export function formatBrowserSummaryLabel(plan: TurnBrowserPlan): string {
  const names: string[] = []
  for (let i = plan.cards.length - 1; i >= 0; i--) {
    const c = plan.cards[i]!
    const label = (c.title || c.host || '').trim()
    if (label && !names.includes(label)) names.push(label)
    if (names.length >= 2) break
  }
  const siteCount = plan.cards.length
  const prefix = plan.mergedTurns > 1 ? `近 ${plan.mergedTurns} 轮共用浏览器 · ` : ''
  if (siteCount === 0) return `${prefix}已使用远程浏览器`
  if (names.length === 0) return `${prefix}已保存 ${siteCount} 张页面预览`
  if (siteCount === 1) {
    const only = plan.cards[0]!
    const detail = only.host && only.title && !only.title.includes(only.host) ? `${only.title}（${only.host}）` : names[0]!
    const pagesNote = only.visitCount > 1 ? ` · ${only.visitCount} 个页面` : ''
    return `${prefix}已浏览 ${detail}${pagesNote}`
  }
  const joined = names.join('、')
  if (siteCount <= 2) return `${prefix}已浏览 ${joined}`
  return `${prefix}已浏览 ${joined} 等 ${siteCount} 个站点`
}
