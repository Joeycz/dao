import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ActionKind,
  Approval,
  ApprovalDecision,
  ArtifactPayload,
  Job,
  JobStatus,
  JobUsage,
  StreamEventPayload,
  WaitingReason,
} from '../shared/protocol.ts'
import type { Config } from './config.ts'
import { recordAudit } from './db.ts'
import type { ActionRequest, ExecutorAdapter } from './executors/types.ts'
import type { MemoryStore } from './memory.ts'
import type { NotificationSink } from './notify.ts'

const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000
const MAX_RING_EVENTS = 1000
const DELTA_FLUSH_MS = 120
const OUTPUT_PERSIST_MS = 2000

export class RequestError extends Error {
  statusCode: number
  constructor(statusCode: number, message: string) {
    super(message)
    this.statusCode = statusCode
  }
}

export interface NumberedStreamEvent {
  id: number
  type: StreamEventPayload['type']
  data: StreamEventPayload['data']
}

interface JobRow {
  seq: number
  id: string
  prompt: string
  status: JobStatus
  output: string
  error: string | null
  executor: string
  created_at: number
  updated_at: number
}

interface ApprovalRow {
  id: string
  job_id: string
  kind: ActionKind
  title: string
  target: string
  summary: string
  action_hash: string
  artifact_id: string | null
  decision: ApprovalDecision | null
  created_at: number
  decided_at: number | null
  expires_at: number
}

interface UsageRow {
  provider_id: string | null
  model: string | null
  input_tokens: number
  output_tokens: number
  duration_ms: number
}

interface PendingApproval {
  approval: Approval
  resolve: (allow: boolean) => void
  timer: NodeJS.Timeout
}

function rowToApproval(row: ApprovalRow): Approval {
  return {
    id: row.id,
    jobId: row.job_id,
    kind: row.kind,
    title: row.title,
    target: row.target,
    summary: row.summary,
    actionHash: row.action_hash,
    artifactId: row.artifact_id,
    decision: row.decision,
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    expiresAt: row.expires_at,
  }
}

export function createTimeline(options: {
  db: DatabaseSync
  config: Config
  executor: ExecutorAdapter
  memory: MemoryStore
  notify: NotificationSink
  isConfigured: () => boolean
  onEvent: (event: NumberedStreamEvent) => void
  onJobDone?: (job: Job) => void | Promise<void>
}) {
  const { db, config, executor, memory, notify, isConfigured, onEvent, onJobDone } = options

  const insertJob = db.prepare(`
    INSERT INTO jobs (id, prompt, status, output, error, executor, created_at, updated_at)
    VALUES (?, ?, ?, '', NULL, ?, ?, ?)
  `)
  const selectJobById = db.prepare('SELECT * FROM jobs WHERE id = ?')
  const selectNextQueued = db.prepare("SELECT * FROM jobs WHERE status = 'queued' ORDER BY seq LIMIT 1")
  const updateJobState = db.prepare('UPDATE jobs SET status = ?, output = ?, error = ?, updated_at = ? WHERE id = ?')
  const updateJobOutput = db.prepare('UPDATE jobs SET output = ?, updated_at = ? WHERE id = ?')
  const selectApprovalsByJob = db.prepare('SELECT * FROM approvals WHERE job_id = ? ORDER BY created_at ASC')
  const selectImageArtifactsByJob = db.prepare("SELECT id, mime_type, created_at FROM artifacts WHERE job_id = ? AND mime_type LIKE 'image/%' ORDER BY created_at ASC")
  const selectUsageByJob = db.prepare('SELECT provider_id, model, input_tokens, output_tokens, duration_ms FROM job_usage WHERE job_id = ?')
  const upsertUsage = db.prepare(`
    INSERT INTO job_usage (job_id, provider_id, model, input_tokens, output_tokens, duration_ms)
    VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(job_id) DO UPDATE SET
      provider_id = excluded.provider_id,
      model = excluded.model,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      duration_ms = excluded.duration_ms
  `)
  const insertArtifact = db.prepare(`
    INSERT INTO artifacts (id, job_id, mime_type, byte_size, sha256, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const insertApproval = db.prepare(`
    INSERT INTO approvals (id, job_id, kind, title, target, summary, action_hash, artifact_id, decision, created_at, decided_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, ?)
  `)
  const updateApprovalDecision = db.prepare('UPDATE approvals SET decision = ?, decided_at = ? WHERE id = ?')

  const bootId = randomUUID()
  let eventSeq = 0
  const ring: NumberedStreamEvent[] = []
  const pending = new Map<string, PendingApproval>()
  const queuedProviderIds = new Map<string, string>()
  const inFlightAsync = new Map<string, { requestHash: string; promise: Promise<{ statusCode: number; body: unknown }> }>()
  let active: {
    job: Job
    controller: AbortController
    lastActivityAt: number
    watchdog: NodeJS.Timeout
    steerFn: ((note: string) => Promise<void>) | null
  } | undefined
  let closing = false
  let running: Promise<void> | undefined

  function emit(payload: StreamEventPayload) {
    const numbered: NumberedStreamEvent = { id: ++eventSeq, type: payload.type, data: payload.data }
    ring.push(numbered)
    if (ring.length > MAX_RING_EVENTS) ring.shift()
    onEvent(numbered)
  }

  function saveArtifact(jobId: string, content: string, mimeType = 'text/plain; charset=utf-8'): string {
    const artifactId = randomUUID()
    const sha = createHash('sha256').update(content, 'utf8').digest('hex')
    const bytes = Buffer.byteLength(content, 'utf8')
    const now = Date.now()
    insertArtifact.run(artifactId, jobId, mimeType, bytes, sha, content, now)
    if (mimeType.startsWith('image/')) {
      emit({
        type: 'job.artifact',
        data: { jobId, artifact: { id: artifactId, mimeType, createdAt: now } },
      })
    }
    return artifactId
  }

  function hydrateJob(row: JobRow): Job {
    const approvals = (selectApprovalsByJob.all(row.id) as unknown as ApprovalRow[]).map(rowToApproval)
    const mediaRows = selectImageArtifactsByJob.all(row.id) as { id: string; mime_type: string; created_at: number }[]
    const mediaArtifacts = mediaRows.map(m => ({ id: m.id, mimeType: m.mime_type, createdAt: m.created_at }))
    const usageRow = selectUsageByJob.get(row.id) as unknown as UsageRow | undefined
    const usage: JobUsage | null = usageRow
      ? {
          providerId: usageRow.provider_id,
          model: usageRow.model,
          inputTokens: usageRow.input_tokens,
          outputTokens: usageRow.output_tokens,
          durationMs: usageRow.duration_ms,
        }
      : null
    return {
      seq: row.seq,
      id: row.id,
      prompt: row.prompt,
      status: row.status,
      waitingReason: active?.job.id === row.id ? (active.job.waitingReason ?? null) : null,
      output: row.output,
      error: row.error,
      executor: row.executor,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      approvals,
      mediaArtifacts,
      usage,
    }
  }

  function failOpenPendingApprovals(job: Job, decision: ApprovalDecision = 'deny') {
    const now = Date.now()
    for (const approval of job.approvals) {
      if (approval.decision !== null) continue
      const entry = pending.get(approval.id)
      if (entry) {
        clearTimeout(entry.timer)
        pending.delete(approval.id)
      }
      approval.decision = decision
      approval.decidedAt = now
      updateApprovalDecision.run(decision, now, approval.id)
      emit({
        type: 'approval.decided',
        data: { jobId: job.id, approvalId: approval.id, decision, decidedAt: now },
      })
      entry?.resolve(false)
    }
  }

  function transition(job: Job, status: JobStatus, error: string | null = null, waitingReason: WaitingReason | null = null) {
    const now = Date.now()
    job.status = status
    job.waitingReason = status === 'waiting' ? waitingReason : null
    job.error = error
    job.updatedAt = now
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      failOpenPendingApprovals(job, 'deny')
    }
    updateJobState.run(job.status, job.output, job.error, now, job.id)
    emit({
      type: 'job.status',
      data: { jobId: job.id, status: job.status, waitingReason: job.waitingReason ?? null, error: job.error, updatedAt: now },
    })
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      void Promise.resolve(notify.onJobFinished(job)).catch(() => {})
    }
  }

  // Startup recovery: interrupted turns may already have touched /workspace. Never auto-replay.
  const interruptedRows = db.prepare("SELECT * FROM jobs WHERE status IN ('running', 'waiting') ORDER BY seq").all() as unknown as JobRow[]
  for (const row of interruptedRows) {
    const job = hydrateJob(row)
    transition(job, 'failed', '服务已中断，任务未重试。请检查工作区后再决定是否重新发送。')
    recordAudit(db, 'system', 'job.interrupted_on_restart', {}, { jobId: job.id })
  }

  function createApproval(job: Job, request: ActionRequest): Promise<boolean> {
    const now = Date.now()
    const approvalId = randomUUID()
    let artifactId: string | null = null

    if (request.artifactContent !== undefined) {
      artifactId = saveArtifact(job.id, request.artifactContent, request.artifactMimeType ?? 'text/plain; charset=utf-8')
    }

    const expiresAt = now + config.approvalTtlMs
    insertApproval.run(
      approvalId,
      job.id,
      request.kind,
      request.title,
      request.target,
      request.summary,
      request.actionHash,
      artifactId,
      now,
      expiresAt,
    )

    const approval: Approval = {
      id: approvalId,
      jobId: job.id,
      kind: request.kind,
      title: request.title,
      target: request.target,
      summary: request.summary,
      actionHash: request.actionHash,
      artifactId,
      decision: null,
      createdAt: now,
      decidedAt: null,
      expiresAt,
    }
    job.approvals.push(approval)

    return new Promise<boolean>(resolve => {
      const timer = setTimeout(() => {
        const entry = pending.get(approvalId)
        if (!entry) return
        pending.delete(approvalId)
        const decidedAt = Date.now()
        approval.decision = 'expired'
        approval.decidedAt = decidedAt
        updateApprovalDecision.run('expired', decidedAt, approvalId)
        recordAudit(db, 'system', 'approval.expired', { target: approval.target }, { jobId: job.id, approvalId })
        emit({
          type: 'approval.decided',
          data: { jobId: job.id, approvalId, decision: 'expired', decidedAt },
        })
        if (active?.job.id === job.id) {
          active.lastActivityAt = decidedAt
          if (pending.size === 0 && !active.controller.signal.aborted) {
            transition(job, 'running', null)
          }
        }
        resolve(false)
      }, config.approvalTtlMs)
      timer.unref?.()

      pending.set(approvalId, { approval, resolve, timer })
      emit({ type: 'approval.created', data: approval })
      transition(job, 'waiting', null, 'approval')
      void Promise.resolve(notify.onApprovalCreated(approval)).catch(() => {})
    })
  }

  async function processQueue() {
    while (!closing && isConfigured()) {
      const row = selectNextQueued.get() as unknown as JobRow | undefined
      if (!row) return
      const job = hydrateJob(row)
      const providerId = queuedProviderIds.get(job.id)
      queuedProviderIds.delete(job.id)
      const controller = new AbortController()
      const { signal } = controller
      const checkIntervalMs = Math.min(1000, Math.max(25, Math.floor(config.silenceTimeoutMs / 4)))

      let timedOut = false
      const state: NonNullable<typeof active> = {
        job,
        controller,
        lastActivityAt: Date.now(),
        steerFn: null,
        watchdog: setInterval(() => {
          if (signal.aborted || job.status === 'waiting') return
          if (Date.now() - state.lastActivityAt >= config.silenceTimeoutMs) {
            timedOut = true
            recordAudit(db, 'system', 'job.silence_timeout', { silenceTimeoutMs: config.silenceTimeoutMs }, { jobId: job.id })
            controller.abort(new Error('silence-timeout'))
            transition(job, 'failed', '任务响应超时（静默看门狗已中止），请检查网络或模型状态后重试。')
          }
        }, checkIntervalMs),
      }
      state.watchdog.unref?.()
      active = state
      transition(job, 'running', null)

      let deltaBuf = ''
      let deltaTimer: NodeJS.Timeout | undefined
      let lastPersistAt = Date.now()

      const flushDelta = (forcePersist = false) => {
        if (deltaTimer) {
          clearTimeout(deltaTimer)
          deltaTimer = undefined
        }
        const now = Date.now()
        if (deltaBuf && !signal.aborted) {
          const chunk = deltaBuf
          deltaBuf = ''
          job.updatedAt = now
          emit({ type: 'job.delta', data: { jobId: job.id, delta: chunk, updatedAt: now } })
        }
        if (forcePersist || now - lastPersistAt >= OUTPUT_PERSIST_MS) {
          updateJobOutput.run(job.output, now, job.id)
          lastPersistAt = now
        }
      }

      try {
        await executor.run({ jobId: job.id, prompt: job.prompt, providerId }, {
          signal,
          onActivity() {
            state.lastActivityAt = Date.now()
          },
          onToolEvent(activity) {
            if (signal.aborted) return
            state.lastActivityAt = Date.now()
            emit({ type: 'job.tool', data: { jobId: job.id, activity } })
          },
          onUsage(usage) {
            job.usage = usage
            upsertUsage.run(job.id, usage.providerId, usage.model, usage.inputTokens, usage.outputTokens, usage.durationMs)
            emit({ type: 'job.usage', data: { jobId: job.id, usage } })
          },
          onCompaction(record) {
            emit({ type: 'compaction.created', data: record })
          },
          onSaveArtifact(artifact) {
            return saveArtifact(job.id, artifact.content, artifact.mimeType)
          },
          onSteerReady(steerFn) {
            state.steerFn = steerFn
          },
          onWaitStateChange(waiting, reason) {
            if (signal.aborted) return
            state.lastActivityAt = Date.now()
            if (waiting) {
              flushDelta(true)
              transition(job, 'waiting', null, reason ?? 'approval')
            } else if (pending.size === 0 && job.status === 'waiting') {
              transition(job, 'running', null, null)
            }
          },
          onText(delta) {
            if (signal.aborted) return
            state.lastActivityAt = Date.now()
            job.output += delta
            deltaBuf += delta
            if (!deltaTimer) {
              deltaTimer = setTimeout(() => flushDelta(false), DELTA_FLUSH_MS)
            }
          },
          approve(request) {
            if (signal.aborted) return Promise.resolve(false)
            flushDelta(true)
            return createApproval(job, request)
          },
          onCheckpoint(note) {
            memory.recordWorkspaceCheckpoint(note)
            recordAudit(db, 'executor', 'workspace.checkpoint', { note }, { jobId: job.id })
          },
        })
        flushDelta(true)
        if (!signal.aborted && !timedOut) {
          transition(job, 'completed', null)
        }
      } catch (error) {
        flushDelta(true)
        if (!signal.aborted && !timedOut) {
          transition(job, 'failed', error instanceof Error ? error.message : '执行器运行失败')
        }
      } finally {
        if (deltaTimer) clearTimeout(deltaTimer)
        clearInterval(state.watchdog)
        active = undefined
        if (onJobDone) {
          await Promise.resolve(onJobDone(job)).catch(() => {})
        }
      }
    }
  }

  function start() {
    if (!active && !closing) running = processQueue()
  }

  function runIdempotent<T>(scope: string, key: string, payload: unknown, execute: () => T): { statusCode: number; body: T } {
    const now = Date.now()
    db.prepare('DELETE FROM idempotency_keys WHERE expires_at <= ?').run(now)
    const scopeKey = `${scope}:${key}`
    const requestHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    const cached = db.prepare('SELECT request_hash, status_code, response_json FROM idempotency_keys WHERE scope_key = ?').get(scopeKey) as {
      request_hash: string
      status_code: number
      response_json: string
    } | undefined
    if (cached) {
      if (cached.request_hash !== requestHash) {
        throw new RequestError(422, '同一请求标识不能用于不同参数')
      }
      return { statusCode: cached.status_code, body: JSON.parse(cached.response_json) as T }
    }
    const body = execute()
    db.prepare(
      'INSERT OR REPLACE INTO idempotency_keys (scope_key, request_hash, status_code, response_json, expires_at) VALUES (?, ?, ?, ?, ?)',
    ).run(scopeKey, requestHash, 200, JSON.stringify(body), now + IDEMPOTENCY_TTL_MS)
    return { statusCode: 200, body }
  }

  async function runIdempotentAsync<T>(scope: string, key: string, payload: unknown, execute: () => Promise<T>): Promise<{ statusCode: number; body: T }> {
    const now = Date.now()
    db.prepare('DELETE FROM idempotency_keys WHERE expires_at <= ?').run(now)
    const scopeKey = `${scope}:${key}`
    const requestHash = createHash('sha256').update(JSON.stringify(payload)).digest('hex')
    const cached = db.prepare('SELECT request_hash, status_code, response_json FROM idempotency_keys WHERE scope_key = ?').get(scopeKey) as {
      request_hash: string
      status_code: number
      response_json: string
    } | undefined
    if (cached) {
      if (cached.request_hash !== requestHash) {
        throw new RequestError(422, '同一请求标识不能用于不同参数')
      }
      return { statusCode: cached.status_code, body: JSON.parse(cached.response_json) as T }
    }
    const existingFlight = inFlightAsync.get(scopeKey)
    if (existingFlight) {
      if (existingFlight.requestHash !== requestHash) {
        throw new RequestError(422, '同一请求标识不能用于不同参数')
      }
      return await existingFlight.promise as { statusCode: number; body: T }
    }
    const promise = (async () => {
      const body = await execute()
      db.prepare(
        'INSERT OR REPLACE INTO idempotency_keys (scope_key, request_hash, status_code, response_json, expires_at) VALUES (?, ?, ?, ?, ?)',
      ).run(scopeKey, requestHash, 200, JSON.stringify(body), Date.now() + IDEMPOTENCY_TTL_MS)
      return { statusCode: 200, body }
    })()
    inFlightAsync.set(scopeKey, { requestHash, promise })
    try {
      return await promise
    } finally {
      inFlightAsync.delete(scopeKey)
    }
  }

  function page(options: { before?: number; limit?: number } = {}): {
    jobs: Job[]
    hasMore: boolean
    nextBefore: number | null
  } {
    const limit = Math.max(1, Math.min(100, options.limit ?? 30))
    const rows = options.before !== undefined
      ? db.prepare('SELECT * FROM jobs WHERE seq < ? ORDER BY seq DESC LIMIT ?').all(options.before, limit + 1) as unknown as JobRow[]
      : db.prepare('SELECT * FROM jobs ORDER BY seq DESC LIMIT ?').all(limit + 1) as unknown as JobRow[]
    const hasMore = rows.length > limit
    const slice = hasMore ? rows.slice(0, limit) : rows
    slice.reverse()
    const jobs = slice.map(hydrateJob)
    return {
      jobs,
      hasMore,
      nextBefore: hasMore && jobs.length > 0 ? jobs[0]!.seq : null,
    }
  }

  function getArtifact(id: string): ArtifactPayload | null {
    const row = db.prepare(
      'SELECT id, job_id, mime_type, byte_size, sha256, content FROM artifacts WHERE id = ?',
    ).get(id) as {
      id: string
      job_id: string
      mime_type: string
      byte_size: number
      sha256: string
      content: string
    } | undefined
    if (!row) return null
    return {
      id: row.id,
      jobId: row.job_id,
      mimeType: row.mime_type,
      byteSize: row.byte_size,
      sha256: row.sha256,
      content: row.content,
    }
  }

  function enqueue(id: string, prompt: string, providerId?: string) {
    const existing = selectJobById.get(id) as unknown as JobRow | undefined
    if (existing) {
      if (existing.prompt !== prompt) throw new RequestError(422, '同一发送标识不能用于不同消息')
      return hydrateJob(existing)
    }
    if (!isConfigured()) throw new RequestError(503, '请先配置模型 API Key')
    if (providerId) queuedProviderIds.set(id, providerId)
    const now = Date.now()
    insertJob.run(id, prompt, 'queued', executor.id, now, now)
    const created = hydrateJob(selectJobById.get(id) as unknown as JobRow)
    emit({ type: 'job.created', data: created })
    start()
    return created
  }

  async function steer(id: string, note: string, actor = 'owner') {
    const current = active
    if (!current || current.job.id !== id || (current.job.status !== 'running' && current.job.status !== 'waiting')) {
      throw new RequestError(409, '仅可在任务执行中或等待确认时发送补充纠偏指令')
    }
    if (!current.steerFn) {
      throw new RequestError(409, '当前执行器暂不支持实时插话')
    }
    const at = Date.now()
    await current.steerFn(note)
    current.lastActivityAt = at
    recordAudit(db, actor, 'job.steered', { note: note.slice(0, 300) }, { jobId: id })
    emit({ type: 'job.steered', data: { jobId: id, note, at } })
  }

  function cancel(id: string, actor = 'owner') {
    const row = selectJobById.get(id) as unknown as JobRow | undefined
    if (!row) throw new RequestError(404, '任务不存在')
    queuedProviderIds.delete(id)
    if (active?.job.id === id) {
      active.controller.abort(new Error('user-cancelled'))
      transition(active.job, 'cancelled', null)
      recordAudit(db, actor, 'job.cancelled', {}, { jobId: id })
      return
    }
    const job = hydrateJob(row)
    if (job.status === 'cancelled') return
    if (job.status !== 'queued') throw new RequestError(409, '任务已经结束')
    transition(job, 'cancelled', null)
    recordAudit(db, actor, 'job.cancelled', {}, { jobId: id })
  }

  function decide(approvalId: string, decision: 'allow' | 'deny', actionHash: string, actor = 'owner') {
    const entry = pending.get(approvalId)
    const current = active
    const job = current?.job
    if (!entry || !current || !job || entry.approval.jobId !== job.id) {
      throw new RequestError(409, '审批已失效，请刷新后再试')
    }
    if (entry.approval.actionHash !== actionHash) {
      recordAudit(db, actor, 'approval.hash_mismatch', { approvalId }, { jobId: job.id, approvalId })
      throw new RequestError(409, '审批内容已变化，请刷新后重新确认')
    }
    clearTimeout(entry.timer)
    pending.delete(approvalId)
    const now = Date.now()
    entry.approval.decision = decision
    entry.approval.decidedAt = now
    updateApprovalDecision.run(decision, now, approvalId)
    recordAudit(db, actor, 'approval.decided', { decision, target: entry.approval.target }, { jobId: job.id, approvalId })
    emit({
      type: 'approval.decided',
      data: { jobId: job.id, approvalId, decision, decidedAt: now },
    })
    current.lastActivityAt = now
    if (pending.size === 0 && !current.controller.signal.aborted) {
      transition(job, 'running', null)
    }
    entry.resolve(decision === 'allow')
  }

  function eventsSince(afterId: number): NumberedStreamEvent[] | null {
    if (afterId === eventSeq) return []
    if (afterId > eventSeq) return null
    if (ring.length === 0) return afterId === 0 ? [] : null
    if (afterId < ring[0]!.id - 1) return null
    return ring.filter(ev => ev.id > afterId)
  }

  async function stop() {
    closing = true
    if (active && !active.controller.signal.aborted) {
      clearInterval(active.watchdog)
      active.controller.abort(new Error('server-stopping'))
      transition(active.job, 'failed', '服务已停止，任务未重试。')
    }
    if (!running) return
    await Promise.race([
      running,
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, config.shutdownGraceMs)
        timer.unref?.()
      }),
    ])
  }

  return {
    bootId,
    start,
    page,
    getArtifact,
    saveMediaArtifact: (jobId: string, content: string, mimeType = 'image/png') => saveArtifact(jobId, content, mimeType),
    enqueue,
    steer,
    cancel,
    decide,
    emit,
    runIdempotent,
    runIdempotentAsync,
    eventsSince,
    lastEventId: () => eventSeq,
    stop,
  }
}

export type Timeline = ReturnType<typeof createTimeline>
