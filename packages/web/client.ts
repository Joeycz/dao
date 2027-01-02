import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ApprovalDecision,
  ApprovalRule,
  ArtifactPayload,
  AuditEvent,
  BlindInputRequest,
  BrowserTakeoverRequest,
  CompactionRecord,
  ConnectorEntry,
  ConnectorTriggerEntry,
  DailyTimelineIndex,
  DeployProfile,
  DiscoveredModel,
  ExecutionMode,
  GitHubDeviceFlowState,
  IsolationLevel,
  Job,
  JobAttachment,
  JobMediaArtifact,
  JobsPage,
  JobStatus,
  JobUsage,
  LiveGrant,
  McpServerEntry,
  MemoryItem,
  NotificationEvent,
  OAuthFlowState,
  OAuthProviderId,
  OAuthProviderSummary,
  PendingApprovalItem,
  ProviderApi,
  ProviderEntry,
  ProviderStatus,
  ReflectionState,
  ScheduleEntry,
  SecretEntry,
  SessionInfo,
  ToolActivity,
  WaitingReason,
} from '../shared/protocol.ts'

// Private HTTP origins may not expose crypto.randomUUID().
export function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

const headers = { 'X-Dao-Client': 'web' }

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  parentSignal?: AbortSignal,
): Promise<Response> {
  const ac = new AbortController()
  const onParentAbort = () => ac.abort(parentSignal?.reason)
  if (parentSignal) {
    if (parentSignal.aborted) ac.abort(parentSignal.reason)
    else parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }
  const timer = window.setTimeout(() => ac.abort(new Error('timeout')), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: ac.signal })
  } finally {
    window.clearTimeout(timer)
    parentSignal?.removeEventListener('abort', onParentAbort)
  }
}

export interface SteerNote {
  note: string
  at: number
}

export interface ClientState {
  instanceId: string
  executor: string
  model: string
  baseUrl: string
  api: ProviderApi
  userTimeZone: string | null
  configured: boolean
  providerLocked: boolean
  executionMode: ExecutionMode
  deployProfile: DeployProfile
  sandboxIsolated: boolean
  sandboxHealthy: boolean
  isolationLevel: IsolationLevel
  keyHint: string | null
  providers: ProviderEntry[]
  compactions: CompactionRecord[]
  browserConfigured: boolean
  pendingTakeover: BrowserTakeoverRequest | null
  pendingBlindInput: BlindInputRequest | null
  pendingApprovals: PendingApprovalItem[]
  hasMore: boolean
  nextBefore: number | null
  jobs: Job[]
  activities: Record<string, ToolActivity[]>
  steers: Record<string, SteerNote[]>
}

export type PostResult<T = unknown> =
  | { status: 'ok'; data: T }
  | { status: 'failed' }
  | { status: 'offline' }

function upsertJob(list: Job[], job: Job): Job[] {
  const index = list.findIndex(item => item.id === job.id)
  return index < 0 ? [...list, job] : list.with(index, job)
}

function enrichPendingApproval(approval: PendingApprovalItem, job?: Job): PendingApprovalItem {
  if (!job) return approval
  return {
    ...approval,
    jobSeq: approval.jobSeq ?? job.seq,
    jobPrompt: approval.jobPrompt !== undefined
      ? approval.jobPrompt
      : (job.source === 'schedule' ? '' : job.prompt.slice(0, 140)),
    jobSource: approval.jobSource ?? job.source,
    scheduleName: approval.scheduleName !== undefined ? approval.scheduleName : (job.scheduleName ?? null),
  }
}

function upsertPendingApproval(list: PendingApprovalItem[], item: PendingApprovalItem): PendingApprovalItem[] {
  if (item.decision !== null) return list.filter(a => a.id !== item.id)
  const index = list.findIndex(a => a.id === item.id)
  return index < 0 ? [...list, item] : list.with(index, { ...list[index]!, ...item })
}

function derivePendingApprovalsFromJobs(jobs: Job[]): PendingApprovalItem[] {
  const result: PendingApprovalItem[] = []
  for (const job of jobs) {
    if (job.status !== 'waiting') continue
    for (const approval of job.approvals) {
      if (approval.decision !== null) continue
      result.push(enrichPendingApproval(approval, job))
    }
  }
  return result
}

export function useServer() {
  const [state, setState] = useState<ClientState>()
  const [phase, setPhase] = useState<'connecting' | 'pair' | 'online' | 'offline'>('connecting')
  const [error, setError] = useState('')
  const [revision, refresh] = useState(0)
  const [loadingMore, setLoadingMore] = useState(false)
  const [detachedHistory, setDetachedHistory] = useState(false)
  const stateRef = useRef<ClientState | undefined>(undefined)
  stateRef.current = state
  const detachedHistoryRef = useRef(false)
  detachedHistoryRef.current = detachedHistory
  const lastEventIdRef = useRef(0)
  const bootIdRef = useRef('')
  const lastAliveAtRef = useRef(0)
  const artifactCache = useRef(new Map<string, ArtifactPayload>())
  const artifactInflight = useRef(new Map<string, Promise<ArtifactPayload | null>>())

  function unpair() {
    artifactCache.current.clear()
    artifactInflight.current.clear()
    lastEventIdRef.current = 0
    bootIdRef.current = ''
    setState(undefined)
    setDetachedHistory(false)
    setPhase('pair')
  }

  useEffect(() => {
    const controller = new AbortController()
    let events: EventSource | undefined
    let retry: number
    let heartbeat: number
    let awaitingPair = false

    function reconnect() {
      if (controller.signal.aborted) return
      clearTimeout(heartbeat)
      events?.close()
      setPhase('offline')
      retry = window.setTimeout(() => refresh(v => v + 1), 3000)
    }

    function alive(event?: Event) {
      lastAliveAtRef.current = Date.now()
      if (event instanceof MessageEvent && event.lastEventId && /^\d+$/.test(event.lastEventId)) {
        lastEventIdRef.current = Math.max(lastEventIdRef.current, Number(event.lastEventId))
      }
      clearTimeout(heartbeat)
      heartbeat = window.setTimeout(reconnect, 50_000)
    }

    async function loadInitial(): Promise<JobsPage | null> {
      const response = await fetchWithTimeout(
        '/api/jobs?limit=30&includeThinking=0',
        { headers, cache: 'no-store' },
        30_000,
        controller.signal,
      )
      if (response.status === 401) {
        awaitingPair = true
        unpair()
        return null
      }
      if (!response.ok) {
        // Transient gateway / restart responses (502/503/504) are handled by the top-right
        // "正在重连" pill instead of stranding a sticky "加载失败" toast on screen.
        if (![502, 503, 504].includes(response.status)) {
          const errBody = await response.json().catch(() => null) as { error?: string } | null
          setError(errBody?.error || '加载失败')
        }
        reconnect()
        return null
      }
      return await response.json() as JobsPage
    }

    async function connect() {
      const page = await loadInitial()
      if (!page || controller.signal.aborted) return
      setError('')
      lastEventIdRef.current = page.lastEventId
      if (page.bootId) bootIdRef.current = page.bootId
      setState(prev => ({
        instanceId: page.instanceId,
        executor: page.executor,
        model: page.model,
        baseUrl: page.baseUrl,
        api: page.api ?? 'openai-completions',
        userTimeZone: page.userTimeZone ?? null,
        configured: page.configured,
        providerLocked: page.providerLocked,
        executionMode: page.executionMode,
        deployProfile: page.deployProfile,
        sandboxIsolated: page.sandboxIsolated,
        sandboxHealthy: page.sandboxHealthy,
        isolationLevel: page.isolationLevel,
        keyHint: page.keyHint,
        providers: page.providers ?? [],
        compactions: page.compactions ?? [],
        browserConfigured: !!page.browserConfigured,
        pendingTakeover: page.pendingTakeover ?? null,
        pendingBlindInput: page.pendingBlindInput ?? null,
        pendingApprovals: page.pendingApprovals ?? derivePendingApprovalsFromJobs(page.jobs),
        hasMore: page.hasMore,
        nextBefore: page.nextBefore,
        jobs: page.jobs,
        activities: prev?.instanceId === page.instanceId ? prev.activities : {},
        steers: prev?.instanceId === page.instanceId ? prev.steers : {},
      }))
      setPhase('online')
      lastAliveAtRef.current = Date.now()

      // Silently report user's device IANA timezone to the server so scheduled tasks run in local time
      // without requiring any manual timezone setting.
      try {
        const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone
        if (localTz && localTz !== page.userTimeZone) {
          void fetch('/api/settings/time-zone', {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': requestId() },
            body: JSON.stringify({ timeZone: localTz }),
            signal: AbortSignal.timeout(8_000),
          }).catch(() => {})
        }
      } catch { /* ignore in environments without Intl timeZone */ }

      const bootParam = bootIdRef.current ? `&boot=${encodeURIComponent(bootIdRef.current)}` : ''
      events = new EventSource(`/api/events?after=${lastEventIdRef.current}${bootParam}`)
      heartbeat = window.setTimeout(reconnect, 15_000)

      events.addEventListener('ready', event => {
        alive(event)
        try {
          const payload = JSON.parse((event as MessageEvent).data) as { lastEventId: number; bootId?: string }
          lastEventIdRef.current = Math.max(lastEventIdRef.current, payload.lastEventId)
          if (payload.bootId) bootIdRef.current = payload.bootId
        } catch { /* ignore */ }
      })

      events.addEventListener('ping', event => alive(event))

      events.addEventListener('resync', event => {
        alive(event)
        refresh(v => v + 1)
      })

      events.addEventListener('job.created', event => {
        alive(event)
        const job = JSON.parse((event as MessageEvent).data) as Job
        setState(current => {
          if (!current) return current
          let nextPending = current.pendingApprovals
          if (job.status === 'waiting') {
            for (const approval of job.approvals) {
              if (approval.decision === null) {
                nextPending = upsertPendingApproval(nextPending, enrichPendingApproval(approval, job))
              }
            }
          }
          return {
            ...current,
            jobs: upsertJob(current.jobs, job),
            pendingApprovals: nextPending,
          }
        })
      })

      let unknownResyncPending = false
      const triggerUnknownJobResync = () => {
        if (unknownResyncPending) return
        unknownResyncPending = true
        refresh(v => v + 1)
      }

      events.addEventListener('job.delta', event => {
        alive(event)
        const { jobId, delta, updatedAt } = JSON.parse((event as MessageEvent).data) as {
          jobId: string; delta: string; updatedAt: number
        }
        setState(current => {
          if (!current) return current
          const index = current.jobs.findIndex(item => item.id === jobId)
          if (index < 0) {
            triggerUnknownJobResync()
            return current
          }
          const target = current.jobs[index]!
          return {
            ...current,
            jobs: current.jobs.with(index, { ...target, output: target.output + delta, updatedAt }),
          }
        })
      })

      events.addEventListener('job.thinking', event => {
        alive(event)
        const { jobId, delta, updatedAt } = JSON.parse((event as MessageEvent).data) as {
          jobId: string; delta: string; updatedAt: number
        }
        setState(current => {
          if (!current) return current
          const index = current.jobs.findIndex(item => item.id === jobId)
          if (index < 0) {
            triggerUnknownJobResync()
            return current
          }
          const target = current.jobs[index]!
          return {
            ...current,
            jobs: current.jobs.with(index, { ...target, thinking: (target.thinking ?? '') + delta, updatedAt }),
          }
        })
      })

      events.addEventListener('job.thinking.sync', event => {
        alive(event)
        const { jobId, thinking, output, updatedAt } = JSON.parse((event as MessageEvent).data) as {
          jobId: string; thinking: string; output: string; updatedAt: number
        }
        setState(current => {
          if (!current) return current
          const index = current.jobs.findIndex(item => item.id === jobId)
          if (index < 0) {
            triggerUnknownJobResync()
            return current
          }
          const target = current.jobs[index]!
          return {
            ...current,
            jobs: current.jobs.with(index, { ...target, thinking, output, updatedAt }),
          }
        })
      })

      events.addEventListener('job.output.reset', event => {
        alive(event)
        const { jobId, updatedAt } = JSON.parse((event as MessageEvent).data) as { jobId: string; updatedAt: number }
        setState(current => {
          if (!current) return current
          const index = current.jobs.findIndex(item => item.id === jobId)
          if (index < 0) return current
          const target = current.jobs[index]!
          return {
            ...current,
            jobs: current.jobs.with(index, { ...target, output: '', thinking: '', updatedAt }),
          }
        })
      })

      events.addEventListener('job.tool', event => {
        alive(event)
        const { jobId, activity } = JSON.parse((event as MessageEvent).data) as {
          jobId: string; activity: ToolActivity
        }
        setState(current => {
          if (!current) return current
          const existing = current.activities[jobId] ?? []
          const idx = existing.findIndex(item => item.id === activity.id)
          const updated = idx < 0
            ? [...existing.slice(-19), activity]
            : existing.with(idx, activity)
          return {
            ...current,
            activities: { ...current.activities, [jobId]: updated },
          }
        })
      })

      events.addEventListener('job.steered', event => {
        alive(event)
        const { jobId, note, at } = JSON.parse((event as MessageEvent).data) as {
          jobId: string; note: string; at: number
        }
        setState(current => {
          if (!current) return current
          const existing = current.steers[jobId] ?? []
          return {
            ...current,
            steers: { ...current.steers, [jobId]: [...existing, { note, at }] },
          }
        })
      })

      events.addEventListener('job.usage', event => {
        alive(event)
        const { jobId, usage } = JSON.parse((event as MessageEvent).data) as {
          jobId: string; usage: JobUsage
        }
        setState(current => {
          if (!current) return current
          const index = current.jobs.findIndex(item => item.id === jobId)
          if (index < 0) return current
          const target = current.jobs[index]!
          return {
            ...current,
            jobs: current.jobs.with(index, { ...target, usage }),
          }
        })
      })

      events.addEventListener('job.artifact', event => {
        alive(event)
        const { jobId, artifact } = JSON.parse((event as MessageEvent).data) as {
          jobId: string; artifact: JobMediaArtifact
        }
        artifactCache.current.delete(artifact.id)
        setState(current => {
          if (!current) return current
          const index = current.jobs.findIndex(item => item.id === jobId)
          if (index < 0) return current
          const target = current.jobs[index]!
          if (artifact.kind === 'deliverable') {
            const existing = target.deliverables ?? []
            const next = existing.some(a => a.id === artifact.id)
              ? existing.map(a => (a.id === artifact.id ? artifact : a))
              : [...existing, artifact]
            return {
              ...current,
              jobs: current.jobs.with(index, { ...target, deliverables: next }),
            }
          }
          const existing = target.mediaArtifacts ?? []
          const next = existing.some(a => a.id === artifact.id)
            ? existing.map(a => (a.id === artifact.id ? artifact : a))
            : [...existing, artifact]
          return {
            ...current,
            jobs: current.jobs.with(index, { ...target, mediaArtifacts: next }),
          }
        })
      })

      events.addEventListener('compaction.created', event => {
        alive(event)
        const record = JSON.parse((event as MessageEvent).data) as CompactionRecord
        setState(current => {
          if (!current) return current
          if (current.compactions.some(c => c.id === record.id)) return current
          return { ...current, compactions: [...current.compactions, record] }
        })
      })

      events.addEventListener('browser.takeover.requested', event => {
        alive(event)
        const req = JSON.parse((event as MessageEvent).data) as BrowserTakeoverRequest
        setState(current => current ? { ...current, pendingTakeover: req } : current)
      })

      events.addEventListener('browser.takeover.resolved', event => {
        alive(event)
        const { id } = JSON.parse((event as MessageEvent).data) as { id: string }
        setState(current => current && current.pendingTakeover?.id === id ? { ...current, pendingTakeover: null } : current)
      })

      events.addEventListener('browser.blind_input.requested', event => {
        alive(event)
        const req = JSON.parse((event as MessageEvent).data) as BlindInputRequest
        setState(current => current ? { ...current, pendingBlindInput: req } : current)
      })

      events.addEventListener('browser.blind_input.resolved', event => {
        alive(event)
        const { id } = JSON.parse((event as MessageEvent).data) as { id: string }
        setState(current => current && current.pendingBlindInput?.id === id ? { ...current, pendingBlindInput: null } : current)
      })

      events.addEventListener('notification', event => {
        alive(event)
        try {
          const n = JSON.parse((event as MessageEvent).data) as NotificationEvent
          if (typeof window === 'undefined' || !('Notification' in window)) return
          if (window.Notification.permission !== 'granted') return
          if (window.localStorage?.getItem('dao_notify_enabled') === '0') return
          if (!document.hidden && !n.requiresAction) return
          const notice = new window.Notification(n.title, { body: n.body, tag: n.dedupeKey })
          notice.onclick = () => {
            window.focus()
            if (n.jobId) {
              document.querySelector(`[data-job-id="${n.jobId}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'center' })
            }
          }
        } catch { /* ignore unsupported browser notification API */ }
      })

      events.addEventListener('job.status', event => {
        alive(event)
        const { jobId, status, waitingReason, supersededByJobId, error: jobError, updatedAt } = JSON.parse((event as MessageEvent).data) as {
          jobId: string; status: JobStatus; waitingReason?: WaitingReason | null; supersededByJobId?: string | null; error: string | null; updatedAt: number
        }
        setState(current => {
          if (!current) return current
          const nextPending = status === 'waiting'
            ? current.pendingApprovals
            : current.pendingApprovals.filter(a => a.jobId !== jobId)
          const index = current.jobs.findIndex(item => item.id === jobId)
          if (index < 0) {
            return nextPending === current.pendingApprovals ? current : { ...current, pendingApprovals: nextPending }
          }
          const target = current.jobs[index]!
          return {
            ...current,
            pendingApprovals: nextPending,
            jobs: current.jobs.with(index, {
              ...target,
              status,
              waitingReason: status === 'waiting' ? (waitingReason ?? target.waitingReason ?? null) : null,
              supersededByJobId: supersededByJobId ?? target.supersededByJobId ?? null,
              error: jobError,
              updatedAt,
            }),
          }
        })
      })

      events.addEventListener('approval.created', event => {
        alive(event)
        const approval = JSON.parse((event as MessageEvent).data) as PendingApprovalItem
        setState(current => {
          if (!current) return current
          const index = current.jobs.findIndex(item => item.id === approval.jobId)
          const target = index >= 0 ? current.jobs[index]! : undefined
          const enriched = enrichPendingApproval(approval, target)
          const nextPending = upsertPendingApproval(current.pendingApprovals, enriched)
          if (!target) {
            return { ...current, pendingApprovals: nextPending }
          }
          if (target.approvals.some(a => a.id === approval.id)) {
            return { ...current, pendingApprovals: nextPending }
          }
          return {
            ...current,
            pendingApprovals: nextPending,
            jobs: current.jobs.with(index, { ...target, approvals: [...target.approvals, approval] }),
          }
        })
      })

      events.addEventListener('approval.decided', event => {
        alive(event)
        const { jobId, approvalId, decision, decidedAt } = JSON.parse((event as MessageEvent).data) as {
          jobId: string; approvalId: string; decision: ApprovalDecision; decidedAt: number
        }
        setState(current => {
          if (!current) return current
          const nextPending = current.pendingApprovals.filter(a => a.id !== approvalId)
          const index = current.jobs.findIndex(item => item.id === jobId)
          if (index < 0) {
            return { ...current, pendingApprovals: nextPending }
          }
          const target = current.jobs[index]!
          const approvals = target.approvals.map(a =>
            a.id === approvalId ? { ...a, decision, decidedAt } : a,
          )
          return {
            ...current,
            pendingApprovals: nextPending,
            jobs: current.jobs.with(index, { ...target, approvals }),
          }
        })
      })

      events.onerror = reconnect
    }

    // Dreamshift-style instant wake/focus/network-return recovery:
    // never wait 50s for a stale pre-sleep SSE heartbeat to time out when the laptop lid opens.
    let wakeRefreshQueued = false
    const wakeCheck = (forceIfOfflineOnly = false) => {
      if (controller.signal.aborted || wakeRefreshQueued || awaitingPair) return
      const isClosedOrDead = !events || events.readyState === 2
      const staleAfterSleep = lastAliveAtRef.current > 0 && (Date.now() - lastAliveAtRef.current > 28_000)
      if (isClosedOrDead || (!forceIfOfflineOnly && staleAfterSleep)) {
        wakeRefreshQueued = true
        clearTimeout(heartbeat)
        clearTimeout(retry)
        events?.close()
        refresh(v => v + 1)
      }
    }
    const onOnline = () => wakeCheck(false)
    const onFocus = () => wakeCheck(false)
    const onVisible = () => {
      if (document.visibilityState === 'visible') wakeCheck(false)
    }
    window.addEventListener('online', onOnline)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisible)

    connect().catch(reconnect)
    return () => {
      controller.abort()
      events?.close()
      clearTimeout(heartbeat)
      clearTimeout(retry)
      window.removeEventListener('online', onOnline)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisible)
    }
  }, [revision])

  const post = useCallback(async <T = unknown>(path: string, body: object = {}, key = requestId()): Promise<PostResult<T>> => {
    setError('')
    try {
      const response = await fetch('/api' + path, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
      const payload = await response.json().catch(() => null) as { error?: string } | null
      if (!response.ok) {
        if (response.status === 401) refresh(v => v + 1)
        setError(payload?.error || '操作失败')
        return { status: 'failed' }
      }
      if (path === '/pair' || path === '/logout') refresh(v => v + 1)
      else if (path === '/jobs' && detachedHistoryRef.current) {
        setDetachedHistory(false)
        refresh(v => v + 1)
      }
      return { status: 'ok', data: payload as T }
    } catch {
      if (path !== '/jobs') setError('未收到服务器确认，请检查连接后重试。')
      return { status: 'offline' }
    }
  }, [])

  const loadMore = useCallback(async () => {
    if (!state?.hasMore || !state.nextBefore || loadingMore) return
    setLoadingMore(true)
    try {
      const response = await fetchWithTimeout(
        `/api/jobs?before=${state.nextBefore}&limit=30&includeThinking=0`,
        { headers, cache: 'no-store' },
        30_000,
      )
      if (!response.ok) return
      const older = await response.json() as JobsPage
      setState(current => {
        if (!current) return current
        const seen = new Set(current.jobs.map(j => j.id))
        const prefix = older.jobs.filter(j => !seen.has(j.id))
        return {
          ...current,
          hasMore: older.hasMore,
          nextBefore: older.nextBefore,
          jobs: [...prefix, ...current.jobs],
        }
      })
    } finally {
      setLoadingMore(false)
    }
  }, [state?.hasMore, state?.nextBefore, loadingMore])

  const getArtifact = useCallback(async (id: string): Promise<ArtifactPayload | null> => {
    const cached = artifactCache.current.get(id)
    if (cached) return cached
    const pending = artifactInflight.current.get(id)
    if (pending) return pending
    const task = (async (): Promise<ArtifactPayload | null> => {
      const delays = [0, 600, 1500]
      for (let attempt = 0; attempt < delays.length; attempt++) {
        if (delays[attempt]! > 0) {
          await new Promise(resolve => setTimeout(resolve, delays[attempt]!))
        }
        try {
          const response = await fetch(`/api/artifacts/${id}`, {
            headers,
            cache: 'no-store',
            signal: AbortSignal.timeout(25_000),
          })
          if (response.ok) {
            const payload = await response.json() as ArtifactPayload
            artifactCache.current.set(id, payload)
            return payload
          }
          if (response.status < 500) return null
        } catch {
          // Transient network/DERP hiccup: retry on next attempt.
        }
      }
      return null
    })().finally(() => {
      artifactInflight.current.delete(id)
    })
    artifactInflight.current.set(id, task)
    return task
  }, [])

  const listSessions = useCallback(async (): Promise<SessionInfo[]> => {
    try {
      const response = await fetch('/api/sessions', {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) return []
      const payload = await response.json() as { sessions: SessionInfo[] }
      return payload.sessions
    } catch {
      return []
    }
  }, [])

  const listMemories = useCallback(async (): Promise<{ memories: MemoryItem[]; compactions: CompactionRecord[] }> => {
    try {
      const response = await fetch('/api/memories?limit=50', {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) return { memories: [], compactions: [] }
      return await response.json() as { memories: MemoryItem[]; compactions: CompactionRecord[] }
    } catch {
      return { memories: [], compactions: [] }
    }
  }, [])

  const getReflection = useCallback(async (): Promise<ReflectionState | null> => {
    try {
      const response = await fetch('/api/reflection', {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) return null
      return await response.json() as ReflectionState
    } catch {
      return null
    }
  }, [])

  const listVaultAndMcp = useCallback(async (): Promise<{
    secrets: SecretEntry[]
    grants: LiveGrant[]
    approvalRules: ApprovalRule[]
    servers: McpServerEntry[]
    connectors: ConnectorEntry[]
    triggers: ConnectorTriggerEntry[]
    defaultGitHubApp: { slug: string; clientId: string; isDefault: boolean } | null
    browserStatus: { configured: boolean; connected: boolean; currentUrl: string | null; sensitiveOriginsCount: number } | null
    computerDevices: Array<{ id: string; deviceName: string; platform: string; granted: boolean; expiresAt: number | null }>
  }> => {
    try {
      const [sRes, rRes, mRes, connRes, bRes, cRes] = await Promise.all([
        fetch('/api/secrets', { headers, cache: 'no-store', signal: AbortSignal.timeout(15_000) }),
        fetch('/api/approval-rules', { headers, cache: 'no-store', signal: AbortSignal.timeout(15_000) }),
        fetch('/api/mcp', { headers, cache: 'no-store', signal: AbortSignal.timeout(15_000) }),
        fetch('/api/connectors', { headers, cache: 'no-store', signal: AbortSignal.timeout(15_000) }),
        fetch('/api/browser/status', { headers, cache: 'no-store', signal: AbortSignal.timeout(15_000) }),
        fetch('/api/devices/computer', { headers, cache: 'no-store', signal: AbortSignal.timeout(15_000) }),
      ])
      const sData = sRes.ok ? await sRes.json() as { secrets: SecretEntry[]; grants: LiveGrant[] } : { secrets: [], grants: [] }
      const rData = rRes.ok ? await rRes.json() as { rules: ApprovalRule[] } : { rules: [] }
      const mData = mRes.ok ? await mRes.json() as { servers: McpServerEntry[] } : { servers: [] }
      const connData = connRes.ok
        ? await connRes.json() as { connectors: ConnectorEntry[]; triggers: ConnectorTriggerEntry[]; defaultGitHubApp?: { slug: string; clientId: string; isDefault: boolean } | null }
        : { connectors: [], triggers: [], defaultGitHubApp: null }
      const bData = bRes.ok ? await bRes.json() as { configured: boolean; connected: boolean; currentUrl: string | null; sensitiveOriginsCount: number } : null
      const cData = cRes.ok ? await cRes.json() as { devices: Array<{ id: string; deviceName: string; platform: string; granted: boolean; expiresAt: number | null }> } : { devices: [] }
      return {
        secrets: sData.secrets,
        grants: sData.grants,
        approvalRules: rData.rules ?? [],
        servers: mData.servers,
        connectors: connData.connectors,
        triggers: connData.triggers,
        defaultGitHubApp: connData.defaultGitHubApp ?? null,
        browserStatus: bData,
        computerDevices: cData.devices,
      }
    } catch {
      return { secrets: [], grants: [], approvalRules: [], servers: [], connectors: [], triggers: [], defaultGitHubApp: null, browserStatus: null, computerDevices: [] }
    }
  }, [])

  const getGitHubDeviceFlow = useCallback(async (flowId: string): Promise<GitHubDeviceFlowState | null> => {
    try {
      const response = await fetch(`/api/connectors/github/device/${encodeURIComponent(flowId)}`, {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) return null
      const data = await response.json() as { flow?: GitHubDeviceFlowState }
      return data.flow ?? null
    } catch {
      return null
    }
  }, [])

  const listSchedules = useCallback(async (): Promise<ScheduleEntry[]> => {
    try {
      const response = await fetch('/api/schedules', {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) return []
      const payload = await response.json() as { schedules: ScheduleEntry[] }
      return payload.schedules
    } catch {
      return []
    }
  }, [])

  const listAudit = useCallback(async (limit = 60): Promise<AuditEvent[]> => {
    try {
      const response = await fetch(`/api/audit?limit=${limit}`, {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) return []
      const payload = await response.json() as { events: AuditEvent[] }
      return payload.events
    } catch {
      return []
    }
  }, [])

  const uploadFile = useCallback(async (file: File): Promise<{ ok: true; attachment: JobAttachment } | { ok: false; error: string }> => {
    try {
      const response = await fetch('/api/uploads', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/octet-stream',
          'Idempotency-Key': requestId(),
          'X-Upload-Filename': encodeURIComponent(file.name || 'attachment.bin'),
          ...(file.type ? { 'X-Upload-Mime': file.type } : {}),
        },
        body: file,
        signal: AbortSignal.timeout(60_000),
      })
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; attachment?: JobAttachment; error?: string }
      if (!response.ok || !payload.attachment) {
        if (response.status === 401) refresh(v => v + 1)
        return { ok: false, error: payload.error || '附件上传失败' }
      }
      return { ok: true, attachment: payload.attachment }
    } catch {
      return { ok: false, error: '网络连接中断，附件上传失败' }
    }
  }, [])

  const discoverModels = useCallback(async (params: {
    baseUrl?: string
    api?: ProviderApi
    apiKey?: string
    providerId?: string
    oauthProvider?: OAuthProviderId
    useCurrentPrimary?: boolean
  }): Promise<{ ok: true; models: DiscoveredModel[] } | { ok: false; error: string }> => {
    try {
      const response = await fetch('/api/providers/models', {
        method: 'POST',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          'Idempotency-Key': requestId(),
        },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(15_000),
      })
      const payload = await response.json().catch(() => ({})) as { ok?: boolean; models?: DiscoveredModel[]; error?: string }
      if (!response.ok || !Array.isArray(payload.models)) {
        if (response.status === 401) refresh(v => v + 1)
        return { ok: false, error: payload.error || '无法获取模型列表' }
      }
      return { ok: true, models: payload.models }
    } catch {
      return { ok: false, error: '网络异常，暂无法获取模型列表' }
    }
  }, [])

  const listOAuthProviders = useCallback(async (): Promise<OAuthProviderSummary[]> => {
    try {
      const response = await fetch('/api/oauth/providers', {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) return []
      const payload = await response.json() as { providers?: OAuthProviderSummary[] }
      return payload.providers ?? []
    } catch {
      return []
    }
  }, [])

  const getOAuthFlow = useCallback(async (flowId: string): Promise<OAuthFlowState | null> => {
    try {
      const response = await fetch(`/api/oauth/flows/${encodeURIComponent(flowId)}`, {
        headers,
        cache: 'no-store',
        signal: AbortSignal.timeout(10_000),
      })
      if (!response.ok) return null
      const payload = await response.json() as { flow?: OAuthFlowState }
      return payload.flow ?? null
    } catch {
      return null
    }
  }, [])

  const applyProvider = useCallback((p: ProviderStatus) => {
    setState(current => current ? {
      ...current,
      executor: p.executor,
      model: p.model,
      baseUrl: p.baseUrl,
      api: p.api ?? current.api,
      configured: p.configured,
      providerLocked: p.locked,
      executionMode: p.executionMode,
      deployProfile: p.deployProfile,
      sandboxIsolated: p.sandboxIsolated,
      sandboxHealthy: p.sandboxHealthy,
      isolationLevel: p.isolationLevel,
      keyHint: p.keyHint,
      providers: p.providers ?? current.providers,
    } : current)
  }, [])

  const getTimelineIndex = useCallback(async (query = '', days = 90): Promise<DailyTimelineIndex | null> => {
    try {
      const qs = new URLSearchParams({ days: String(days) })
      if (query.trim()) qs.set('q', query.trim())
      const response = await fetchWithTimeout(
        `/api/timeline/index?${qs.toString()}`,
        { headers, cache: 'no-store' },
        20_000,
      )
      if (!response.ok) return null
      return await response.json() as DailyTimelineIndex
    } catch {
      return null
    }
  }, [])

  const jumpToJob = useCallback(async (targetSeq: number, targetJobId: string): Promise<boolean> => {
    const cur = stateRef.current
    if (!cur) return false
    if (cur.jobs.some(j => j.id === targetJobId)) return true
    const oldestSeq = cur.jobs[0]?.seq
    try {
      if (!detachedHistoryRef.current && oldestSeq !== undefined && targetSeq < oldestSeq && oldestSeq - targetSeq <= 200) {
        const untilSeq = Math.max(1, targetSeq - 2)
        const response = await fetchWithTimeout(
          `/api/jobs?before=${oldestSeq}&untilSeq=${untilSeq}&includeThinking=0`,
          { headers, cache: 'no-store' },
          30_000,
        )
        if (!response.ok) return false
        const older = await response.json() as JobsPage
        setState(current => {
          if (!current) return current
          const seen = new Set(current.jobs.map(j => j.id))
          const prefix = older.jobs.filter(j => !seen.has(j.id))
          return {
            ...current,
            hasMore: older.hasMore,
            nextBefore: older.nextBefore,
            jobs: [...prefix, ...current.jobs],
          }
        })
        return true
      }

      const response = await fetchWithTimeout(
        `/api/jobs?around=${targetSeq}&limit=60&includeThinking=0`,
        { headers, cache: 'no-store' },
        30_000,
      )
      if (!response.ok) return false
      const aroundPage = await response.json() as JobsPage
      setDetachedHistory(true)
      setState(current => current ? {
        ...current,
        hasMore: aroundPage.hasMore,
        nextBefore: aroundPage.nextBefore,
        jobs: aroundPage.jobs,
      } : current)
      return true
    } catch {
      return false
    }
  }, [])

  const reloadLatest = useCallback(async () => {
    try {
      const response = await fetchWithTimeout(
        '/api/jobs?limit=30&includeThinking=0',
        { headers, cache: 'no-store' },
        30_000,
      )
      if (!response.ok) return
      const latest = await response.json() as JobsPage
      setDetachedHistory(false)
      setState(current => current ? {
        ...current,
        pendingApprovals: latest.pendingApprovals ?? derivePendingApprovalsFromJobs(latest.jobs),
        hasMore: latest.hasMore,
        nextBefore: latest.nextBefore,
        jobs: latest.jobs,
      } : current)
    } catch { /* ignore */ }
  }, [])

  return {
    state, phase, error, setError, post, loadMore, loadingMore, getArtifact,
    detachedHistory, getTimelineIndex, jumpToJob, reloadLatest,
    uploadFile, discoverModels, listOAuthProviders, getOAuthFlow,
    listSessions, listMemories, getReflection, listVaultAndMcp, getGitHubDeviceFlow, listSchedules, listAudit, applyProvider,
  }
}

export type Post = ReturnType<typeof useServer>['post']
export type GetArtifact = ReturnType<typeof useServer>['getArtifact']
export type GetTimelineIndex = ReturnType<typeof useServer>['getTimelineIndex']
export type JumpToJob = ReturnType<typeof useServer>['jumpToJob']
export type UploadFile = ReturnType<typeof useServer>['uploadFile']
export type DiscoverModels = ReturnType<typeof useServer>['discoverModels']
export type ListOAuthProviders = ReturnType<typeof useServer>['listOAuthProviders']
export type GetOAuthFlow = ReturnType<typeof useServer>['getOAuthFlow']
