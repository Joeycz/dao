import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  ActionKind,
  Approval,
  ApprovalDecision,
  ApprovalRule,
  ArtifactKind,
  ArtifactPayload,
  DailyTimelineIndex,
  ExecutionMode,
  Job,
  JobAttachment,
  JobAttempt,
  JobSource,
  JobStatus,
  JobUsage,
  PendingApprovalItem,
  StreamEventPayload,
  WaitingReason,
} from '../shared/protocol.ts'
import { buildDailyTimelineIndex, type TimelineIndexSourceItem } from '../shared/timeline-episodes.ts'
import type { Config } from './config.ts'
import { recordAudit } from './db.ts'
import type { ActionRequest, ExecutorAdapter } from './executors/types.ts'
import type { MemoryStore } from './memory.ts'
import type { NotificationSink } from './notify.ts'

const IDEMPOTENCY_TTL_MS = 15 * 60 * 1000
const MAX_RING_EVENTS = 1000
const DELTA_FLUSH_MS = 120
const OUTPUT_PERSIST_MS = 2000
const MAX_SSE_THINKING_SYNC_CHARS = 4000
const JOB_COLUMNS_WITHOUT_THINKING =
  "seq, id, prompt, effective_prompt, superseded_by_job_id, merged_from_job_id, attachments_json, source, schedule_id, schedule_name, status, '' AS thinking, output, error, executor, requested_provider_id, allow_failover, execution_mode, time_zone, created_at, updated_at"

const MERGED_INTERJECTION_HEADER = '[延续并修正上一条被用户打断的任务]'
const MERGED_ORIGINAL_PREFIX = '原任务要求：\n'
const MERGED_FOLLOWUPS_PREFIX = '\n\n用户中途插话补充/修正（按时间顺序，最新指令优先级最高）：\n'
const MERGED_FOOTER = '\n\n执行要求：上一条执行中的任务已按用户意愿立即终止。请以原任务为目标，严格结合上述全部插话补充/修正重新完整执行并给出统一回复（可复用工作区中已落盘且仍有效的素材，但严格按最新修正执行，避免重复提交或重复发布相同的外部内容）。'

/**
 * Cleanly merge one or more interrupted user tasks with a new interjection without nesting boilerplate,
 * preserving the original goal and every follow-up correction in chronological order.
 */
export function buildMergedInterjectionPrompt(previousPrompts: string[], newNote: string): string {
  const originals: string[] = []
  const followups: string[] = []

  for (const raw of previousPrompts) {
    const text = (raw || '').trim()
    if (!text) continue
    if (text.startsWith(MERGED_INTERJECTION_HEADER)) {
      const footerIdx = text.indexOf('\n\n执行要求：')
      const body = footerIdx >= 0 ? text.slice(0, footerIdx) : text
      const origIdx = body.indexOf(MERGED_ORIGINAL_PREFIX)
      const folIdx = body.indexOf(MERGED_FOLLOWUPS_PREFIX)
      if (origIdx >= 0 && folIdx > origIdx) {
        const origText = body.slice(origIdx + MERGED_ORIGINAL_PREFIX.length, folIdx).trim()
        if (origText) originals.push(origText)
        const folBlock = body.slice(folIdx + MERGED_FOLLOWUPS_PREFIX.length).trim()
        for (const line of folBlock.split('\n')) {
          const clean = line.replace(/^\d+\.\s*/, '').trim()
          if (clean) followups.push(clean)
        }
        continue
      }
    }
    originals.push(text)
  }

  const cleanNew = (newNote || '').trim()
  if (cleanNew) followups.push(cleanNew)

  if (originals.length === 0) {
    return followups.join('\n')
  }
  const origBlock = originals.join('\n\n')
  if (followups.length === 0) {
    return origBlock
  }
  const numbered = followups.map((item, idx) => `${idx + 1}. ${item}`).join('\n')
  return `${MERGED_INTERJECTION_HEADER}\n${MERGED_ORIGINAL_PREFIX}${origBlock}${MERGED_FOLLOWUPS_PREFIX}${numbered}${MERGED_FOOTER}`
}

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
  effective_prompt?: string | null
  superseded_by_job_id?: string | null
  merged_from_job_id?: string | null
  attachments_json?: string | null
  source?: JobSource
  schedule_id?: string | null
  schedule_name?: string | null
  status: JobStatus
  thinking?: string
  output: string
  error: string | null
  executor: string
  requested_provider_id: string | null
  allow_failover: number
  execution_mode: ExecutionMode | null
  time_zone?: string | null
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
  always_allow_scope?: string | null
  always_allow_label?: string | null
  always_allow_schedules?: number | null
  created_at: number
  decided_at: number | null
  expires_at: number
}

interface ApprovalRuleRow {
  id: string
  scope_key: string
  kind: ActionKind
  label: string
  allow_in_schedules: number
  created_by: string
  created_at: number
}

interface UsageRow {
  provider_id: string | null
  model: string | null
  input_tokens: number
  output_tokens: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  reasoning_tokens?: number | null
  request_count?: number
  compaction_count?: number
  duration_ms: number
}

interface AttemptRow {
  attempt: number
  provider_id: string | null
  model: string | null
  status: 'ok' | 'failed'
  error_category: string | null
  error_detail: string | null
  input_tokens: number
  output_tokens: number
  cache_read_tokens?: number
  cache_write_tokens?: number
  reasoning_tokens?: number | null
  duration_ms: number
  created_at: number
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
    ...(row.always_allow_scope ? {
      alwaysAllowScope: row.always_allow_scope,
      alwaysAllowLabel: row.always_allow_label ?? null,
      alwaysAllowSchedules: row.always_allow_schedules === 1,
    } : {}),
    createdAt: row.created_at,
    decidedAt: row.decided_at,
    expiresAt: row.expires_at,
  }
}

function rowToApprovalRule(row: ApprovalRuleRow): ApprovalRule {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    kind: row.kind,
    label: row.label,
    allowInSchedules: row.allow_in_schedules === 1,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

function parseArtifactMeta(raw: string | null | undefined): { tabId: string | null; pageUrl: string | null } {
  if (!raw) return { tabId: null, pageUrl: null }
  try {
    const parsed = JSON.parse(raw) as { tabId?: unknown; pageUrl?: unknown }
    return {
      tabId: typeof parsed.tabId === 'string' && parsed.tabId ? parsed.tabId : null,
      pageUrl: typeof parsed.pageUrl === 'string' && parsed.pageUrl ? parsed.pageUrl : null,
    }
  } catch {
    return { tabId: null, pageUrl: null }
  }
}

function parseAttachments(raw: string | null | undefined): JobAttachment[] {
  if (!raw) return []
  try {
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed as JobAttachment[] : []
  } catch {
    return []
  }
}

export function createTimeline(options: {
  db: DatabaseSync
  config: Config
  executor: ExecutorAdapter
  memory: MemoryStore
  notify: NotificationSink
  isConfigured: () => boolean
  getExecutionMode?: () => ExecutionMode
  onEvent: (event: NumberedStreamEvent) => void
  onJobDone?: (job: Job) => void | Promise<void>
}) {
  const { db, config, executor, memory, notify, isConfigured, getExecutionMode, onEvent, onJobDone } = options

  const insertJob = db.prepare(`
    INSERT INTO jobs (id, prompt, effective_prompt, superseded_by_job_id, merged_from_job_id, attachments_json, source, schedule_id, schedule_name, status, output, error, executor, requested_provider_id, allow_failover, execution_mode, time_zone, created_at, updated_at)
    VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, '', NULL, ?, ?, ?, ?, ?, ?, ?)
  `)
  const markJobSuperseded = db.prepare('UPDATE jobs SET superseded_by_job_id = ?, updated_at = ? WHERE id = ?')
  const selectActiveOrQueuedUserJobs = db.prepare(
    "SELECT * FROM jobs WHERE source != 'schedule' AND status IN ('running', 'waiting', 'queued') ORDER BY seq ASC",
  )
  const selectJobById = db.prepare('SELECT * FROM jobs WHERE id = ?')
  const selectNextQueuedUser = db.prepare("SELECT * FROM jobs WHERE status = 'queued' AND source != 'schedule' ORDER BY seq ASC LIMIT 1")
  const selectNextQueuedSchedule = db.prepare("SELECT * FROM jobs WHERE status = 'queued' AND source = 'schedule' ORDER BY seq ASC LIMIT 1")
  const updateJobState = db.prepare('UPDATE jobs SET status = ?, output = ?, thinking = ?, error = ?, updated_at = ? WHERE id = ?')
  const updateJobOutput = db.prepare('UPDATE jobs SET output = ?, thinking = ?, updated_at = ? WHERE id = ?')
  const selectApprovalsByJob = db.prepare('SELECT * FROM approvals WHERE job_id = ? ORDER BY created_at ASC')
  const selectPendingApprovals = db.prepare(`
    SELECT a.*, j.seq AS job_seq, j.prompt AS job_prompt, j.source AS job_source, j.schedule_name AS schedule_name
    FROM approvals a
    JOIN jobs j ON j.id = a.job_id
    WHERE a.decision IS NULL AND j.status = 'waiting'
    ORDER BY a.created_at ASC
  `)
  const selectImageArtifactsByJob = db.prepare("SELECT id, mime_type, filename, title, byte_size, kind, meta_json, created_at FROM artifacts WHERE job_id = ? AND mime_type LIKE 'image/%' AND kind != 'deliverable' ORDER BY created_at ASC")
  const selectDeliverablesByJob = db.prepare("SELECT id, mime_type, filename, title, byte_size, kind, meta_json, created_at FROM artifacts WHERE job_id = ? AND kind = 'deliverable' ORDER BY created_at ASC")
  const selectUsageByJob = db.prepare('SELECT provider_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, request_count, compaction_count, duration_ms FROM job_usage WHERE job_id = ?')
  const selectAttemptsByJob = db.prepare('SELECT attempt, provider_id, model, status, error_category, error_detail, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, duration_ms, created_at FROM job_attempts WHERE job_id = ? ORDER BY attempt ASC')
  const insertAttempt = db.prepare(`
    INSERT INTO job_attempts (job_id, attempt, provider_id, model, status, error_category, error_detail, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, duration_ms, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const upsertUsage = db.prepare(`
    INSERT INTO job_usage (job_id, provider_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens, request_count, compaction_count, duration_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(job_id) DO UPDATE SET
      provider_id = excluded.provider_id,
      model = excluded.model,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      cache_write_tokens = excluded.cache_write_tokens,
      reasoning_tokens = excluded.reasoning_tokens,
      request_count = excluded.request_count,
      compaction_count = excluded.compaction_count,
      duration_ms = excluded.duration_ms
  `)
  const insertArtifact = db.prepare(`
    INSERT INTO artifacts (id, job_id, mime_type, byte_size, sha256, content, filename, title, kind, meta_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const updateArtifactById = db.prepare(`
    UPDATE artifacts
    SET mime_type = ?, byte_size = ?, sha256 = ?, content = ?, filename = ?, title = ?, meta_json = ?, created_at = ?
    WHERE id = ?
  `)
  const insertApproval = db.prepare(`
    INSERT INTO approvals (id, job_id, kind, title, target, summary, action_hash, artifact_id, decision, always_allow_scope, always_allow_label, always_allow_schedules, created_at, decided_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?)
  `)
  const updateApprovalDecision = db.prepare('UPDATE approvals SET decision = ?, decided_at = ? WHERE id = ?')
  const selectApprovalRuleByScope = db.prepare('SELECT * FROM approval_rules WHERE scope_key = ?')
  const listApprovalRulesStmt = db.prepare('SELECT * FROM approval_rules ORDER BY created_at DESC')
  const upsertApprovalRuleStmt = db.prepare(`
    INSERT INTO approval_rules (id, scope_key, kind, label, allow_in_schedules, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(scope_key) DO UPDATE SET
      kind = excluded.kind,
      label = excluded.label,
      allow_in_schedules = excluded.allow_in_schedules,
      created_by = excluded.created_by,
      created_at = excluded.created_at
  `)
  const deleteApprovalRuleStmt = db.prepare('DELETE FROM approval_rules WHERE id = ?')
  const deleteAllApprovalRulesStmt = db.prepare('DELETE FROM approval_rules')

  interface ActiveJobState {
    job: Job
    source: JobSource
    emittedOutput: string
    emittedThinking: string
    controller: AbortController
    lastActivityAt: number
    watchdog: NodeJS.Timeout
    steerFn: ((note: string) => Promise<void>) | null
    flushFinal?: () => void
    promise?: Promise<void>
  }

  const bootId = randomUUID()
  let eventSeq = 0
  const ring: NumberedStreamEvent[] = []
  const pending = new Map<string, PendingApproval>()
  const inFlightAsync = new Map<string, { requestHash: string; promise: Promise<{ statusCode: number; body: unknown }> }>()
  const activeJobs = new Map<string, ActiveJobState>()
  let closing = false

  function hasPendingApprovalsForJob(jobId: string): boolean {
    for (const entry of pending.values()) {
      if (entry.approval.jobId === jobId) return true
    }
    return false
  }

  function emit(payload: StreamEventPayload) {
    const numbered: NumberedStreamEvent = { id: ++eventSeq, type: payload.type, data: payload.data }
    ring.push(numbered)
    if (ring.length > MAX_RING_EVENTS) ring.shift()
    onEvent(numbered)
  }

  function saveArtifact(
    jobId: string,
    content: string,
    mimeType = 'text/plain; charset=utf-8',
    meta: { filename?: string; title?: string; kind?: ArtifactKind; tabId?: string | null; pageUrl?: string | null } = {},
  ): string {
    const sha = createHash('sha256').update(content, 'utf8').digest('hex')
    const bytes = Buffer.byteLength(content, 'utf8')
    const now = Date.now()
    const kind: ArtifactKind = meta.kind ?? (mimeType.startsWith('image/') ? 'media' : 'general')
    const tabId = meta.tabId?.trim() || null
    const pageUrl = meta.pageUrl?.trim() || null
    const metaJson = tabId || pageUrl ? JSON.stringify({ ...(tabId ? { tabId } : {}), ...(pageUrl ? { pageUrl } : {}) }) : null

    // Upsert browser preview screenshots in place per (jobId, tabId) so repeated navigations
    // on the same tab overwrite the stale preview instead of bloating SQLite with dozens of images.
    let artifactId: string | null = null
    if (kind === 'media' && tabId) {
      const existingRows = selectImageArtifactsByJob.all(jobId) as Array<{ id: string; meta_json: string | null }>
      const match = existingRows.find(r => parseArtifactMeta(r.meta_json).tabId === tabId)
      if (match) {
        artifactId = match.id
        updateArtifactById.run(mimeType, bytes, sha, content, meta.filename ?? null, meta.title ?? null, metaJson, now, artifactId)
      }
    }
    if (!artifactId) {
      artifactId = randomUUID()
      insertArtifact.run(artifactId, jobId, mimeType, bytes, sha, content, meta.filename ?? null, meta.title ?? null, kind, metaJson, now)
    }

    if (mimeType.startsWith('image/') || kind === 'deliverable') {
      emit({
        type: 'job.artifact',
        data: {
          jobId,
          artifact: {
            id: artifactId,
            mimeType,
            createdAt: now,
            filename: meta.filename ?? null,
            title: meta.title ?? null,
            byteSize: bytes,
            kind,
            tabId,
            pageUrl,
          },
        },
      })
    }
    return artifactId
  }

  function hydrateJob(row: JobRow, includeThinking = true): Job {
    const approvals = (selectApprovalsByJob.all(row.id) as unknown as ApprovalRow[]).map(rowToApproval)
    const mediaRows = selectImageArtifactsByJob.all(row.id) as Array<{
      id: string; mime_type: string; filename: string | null; title: string | null; byte_size: number; kind: ArtifactKind; meta_json: string | null; created_at: number
    }>
    const mediaArtifacts = mediaRows.map(m => {
      const extra = parseArtifactMeta(m.meta_json)
      return {
        id: m.id, mimeType: m.mime_type, filename: m.filename, title: m.title, byteSize: m.byte_size, kind: m.kind, tabId: extra.tabId, pageUrl: extra.pageUrl, createdAt: m.created_at,
      }
    })
    const delivRows = selectDeliverablesByJob.all(row.id) as Array<{
      id: string; mime_type: string; filename: string | null; title: string | null; byte_size: number; kind: ArtifactKind; meta_json: string | null; created_at: number
    }>
    const deliverables = delivRows.map(m => {
      const extra = parseArtifactMeta(m.meta_json)
      return {
        id: m.id, mimeType: m.mime_type, filename: m.filename, title: m.title, byteSize: m.byte_size, kind: m.kind, tabId: extra.tabId, pageUrl: extra.pageUrl, createdAt: m.created_at,
      }
    })
    const usageRow = selectUsageByJob.get(row.id) as unknown as UsageRow | undefined
    const usage: JobUsage | null = usageRow
      ? {
          providerId: usageRow.provider_id,
          model: usageRow.model,
          inputTokens: usageRow.input_tokens,
          outputTokens: usageRow.output_tokens,
          cacheReadTokens: usageRow.cache_read_tokens ?? 0,
          cacheWriteTokens: usageRow.cache_write_tokens ?? 0,
          reasoningTokens: usageRow.reasoning_tokens ?? null,
          requestCount: usageRow.request_count ?? 0,
          compactionCount: usageRow.compaction_count ?? 0,
          durationMs: usageRow.duration_ms,
        }
      : null
    const attempts: JobAttempt[] = (selectAttemptsByJob.all(row.id) as unknown as AttemptRow[]).map(a => ({
      attempt: a.attempt,
      providerId: a.provider_id,
      model: a.model,
      status: a.status,
      errorCategory: a.error_category,
      errorDetail: a.error_detail,
      inputTokens: a.input_tokens,
      outputTokens: a.output_tokens,
      cacheReadTokens: a.cache_read_tokens ?? 0,
      cacheWriteTokens: a.cache_write_tokens ?? 0,
      reasoningTokens: a.reasoning_tokens ?? null,
      durationMs: a.duration_ms,
      createdAt: a.created_at,
    }))
    const attachments = parseAttachments(row.attachments_json)
    const activeState = activeJobs.get(row.id)
    return {
      seq: row.seq,
      id: row.id,
      prompt: row.prompt,
      ...(attachments.length > 0 ? { attachments } : {}),
      source: row.source === 'schedule' ? 'schedule' : 'user',
      scheduleId: row.schedule_id ?? null,
      scheduleName: row.schedule_name ?? null,
      supersededByJobId: row.superseded_by_job_id ?? null,
      mergedFromJobId: row.merged_from_job_id ?? null,
      status: row.status,
      waitingReason: activeState ? (activeState.job.waitingReason ?? null) : null,
      thinking: includeThinking
        ? (activeState ? activeState.emittedThinking : (row.thinking ?? ''))
        : '',
      output: activeState ? activeState.emittedOutput : row.output,
      error: row.error,
      executor: row.executor,
      requestedProviderId: row.requested_provider_id ?? null,
      allowFailover: row.allow_failover !== 0,
      executionMode: row.execution_mode ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      approvals,
      mediaArtifacts,
      deliverables,
      usage,
      attempts,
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
    updateJobState.run(job.status, job.output, job.thinking ?? '', job.error, now, job.id)
    emit({
      type: 'job.status',
      data: {
        jobId: job.id,
        status: job.status,
        waitingReason: job.waitingReason ?? null,
        ...(job.supersededByJobId ? { supersededByJobId: job.supersededByJobId } : {}),
        error: job.error,
        updatedAt: now,
      },
    })
    if (status === 'completed' || status === 'failed' || status === 'cancelled') {
      void Promise.resolve(notify.onJobFinished(job)).catch(() => {})
    }
  }

  // Startup recovery: interrupted turns may already have touched /workspace. Never auto-replay.
  const interruptedRows = db.prepare("SELECT * FROM jobs WHERE status IN ('running', 'waiting') ORDER BY seq").all() as unknown as JobRow[]
  for (const row of interruptedRows) {
    const job = hydrateJob(row)
    transition(job, 'failed', '服务已中断，这次任务未自动重试。请确认现状后再决定是否重新发送。')
    recordAudit(db, 'system', 'job.interrupted_on_restart', {}, { jobId: job.id })
  }

  function createApproval(job: Job, request: ActionRequest): Promise<boolean> {
    const scopeKey = request.alwaysAllow?.scopeKey?.trim() || null
    const scopeLabel = request.alwaysAllow?.label?.trim() || null
    const allowInSchedules = request.alwaysAllow?.allowInSchedules === true

    if (scopeKey) {
      const rule = selectApprovalRuleByScope.get(scopeKey) as unknown as ApprovalRuleRow | undefined
      if (rule && (job.source !== 'schedule' || rule.allow_in_schedules === 1)) {
        recordAudit(db, 'system', 'approval.auto_allowed_by_rule', {
          ruleId: rule.id,
          scopeKey: rule.scope_key,
          label: rule.label,
          target: request.target,
          source: job.source ?? 'user',
        }, { jobId: job.id })
        return Promise.resolve(true)
      }
    }

    const now = Date.now()
    const approvalId = randomUUID()
    let artifactId: string | null = null

    if (request.artifactContent !== undefined) {
      artifactId = saveArtifact(job.id, request.artifactContent, request.artifactMimeType ?? 'text/plain; charset=utf-8', { kind: 'approval' })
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
      scopeKey,
      scopeLabel,
      allowInSchedules ? 1 : 0,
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
      ...(scopeKey && scopeLabel ? {
        alwaysAllowScope: scopeKey,
        alwaysAllowLabel: scopeLabel,
        alwaysAllowSchedules: allowInSchedules,
      } : {}),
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
        const act = activeJobs.get(job.id)
        if (act) {
          act.lastActivityAt = decidedAt
          if (!hasPendingApprovalsForJob(job.id) && !act.controller.signal.aborted) {
            transition(job, 'running', null)
          }
        }
        resolve(false)
      }, config.approvalTtlMs)
      timer.unref?.()

      pending.set(approvalId, { approval, resolve, timer })
      const pendingEvent: PendingApprovalItem = {
        ...approval,
        jobSeq: job.seq,
        jobPrompt: job.source === 'schedule' ? '' : job.prompt.slice(0, 140),
        jobSource: job.source,
        scheduleName: job.scheduleName ?? null,
      }
      emit({ type: 'approval.created', data: pendingEvent })
      transition(job, 'waiting', null, 'approval')
      void Promise.resolve(notify.onApprovalCreated(approval)).catch(() => {})
    })
  }

  function countActiveBySource() {
    let users = 0
    let schedules = 0
    for (const act of activeJobs.values()) {
      if (act.source === 'schedule') schedules++
      else users++
    }
    return { total: activeJobs.size, users, schedules }
  }

  function launchJob(row: JobRow) {
    const job = hydrateJob(row)
    const source: JobSource = row.source === 'schedule' ? 'schedule' : 'user'
    const providerId = row.requested_provider_id ?? undefined
    const allowFailover = row.allow_failover !== 0
    const jobTimeZone = row.time_zone ?? undefined
    const controller = new AbortController()
    const { signal } = controller
    const checkIntervalMs = Math.min(1000, Math.max(25, Math.floor(config.silenceTimeoutMs / 4)))

    let timedOut = false
    let deltaBuf = ''
    let thinkingBuf = ''
    let deltaTimer: NodeJS.Timeout | undefined
    let lastPersistAt = Date.now()

    const state: ActiveJobState = {
      job,
      source,
      emittedOutput: job.output,
      emittedThinking: job.thinking ?? '',
      controller,
      lastActivityAt: Date.now(),
      steerFn: null,
      watchdog: setInterval(() => {
        if (signal.aborted || job.status === 'waiting') return
        if (Date.now() - state.lastActivityAt >= config.silenceTimeoutMs) {
          timedOut = true
          state.flushFinal?.()
          recordAudit(db, 'system', 'job.silence_timeout', { silenceTimeoutMs: config.silenceTimeoutMs }, { jobId: job.id })
          controller.abort(new Error('silence-timeout'))
          transition(job, 'failed', '任务长时间无响应已超时停止，请检查网络或稍后重试。')
        }
      }, checkIntervalMs),
    }
    state.watchdog.unref?.()

    const flushDelta = (forcePersist = false, allowWhenAborted = false) => {
      if (deltaTimer) {
        clearTimeout(deltaTimer)
        deltaTimer = undefined
      }
      const now = Date.now()
      if (thinkingBuf && (allowWhenAborted || !signal.aborted)) {
        const chunk = thinkingBuf
        thinkingBuf = ''
        state.emittedThinking += chunk
        job.updatedAt = now
        emit({ type: 'job.thinking', data: { jobId: job.id, delta: chunk, updatedAt: now } })
      }
      if (deltaBuf && (allowWhenAborted || !signal.aborted)) {
        const chunk = deltaBuf
        deltaBuf = ''
        state.emittedOutput += chunk
        job.updatedAt = now
        emit({ type: 'job.delta', data: { jobId: job.id, delta: chunk, updatedAt: now } })
      }
      if (forcePersist || now - lastPersistAt >= OUTPUT_PERSIST_MS) {
        updateJobOutput.run(job.output, job.thinking ?? '', now, job.id)
        lastPersistAt = now
      }
    }
    state.flushFinal = () => flushDelta(true, true)

    // Synchronously claim slot & persist 'running' before yielding so concurrent start() calls never double-launch.
    activeJobs.set(job.id, state)
    transition(job, 'running', null)

    const effectivePrompt = (row.effective_prompt && row.effective_prompt.trim()) ? row.effective_prompt : job.prompt

    state.promise = (async () => {
      try {
        await executor.run({
          jobId: job.id,
          prompt: effectivePrompt,
          source,
          scheduleName: job.scheduleName ?? null,
          attachments: job.attachments,
          providerId,
          allowFailover,
          timeZone: jobTimeZone,
        }, {
          signal,
          onActivity() {
            state.lastActivityAt = Date.now()
          },
          onThinking(delta) {
            if (signal.aborted || !delta) return
            state.lastActivityAt = Date.now()
            job.thinking = (job.thinking ?? '') + delta
            thinkingBuf += delta
            if (!deltaTimer) {
              deltaTimer = setTimeout(() => flushDelta(false), DELTA_FLUSH_MS)
            }
          },
          onPromoteOutputToThinking() {
            if (signal.aborted) return
            state.lastActivityAt = Date.now()
            if (deltaTimer) {
              clearTimeout(deltaTimer)
              deltaTimer = undefined
            }
            const moved = job.output.trim()
            deltaBuf = ''
            thinkingBuf = ''
            job.output = ''
            if (moved) {
              const prev = (job.thinking ?? '').trim()
              job.thinking = prev ? `${prev}\n\n${moved}` : moved
            }
            state.emittedOutput = ''
            state.emittedThinking = job.thinking ?? ''
            const now = Date.now()
            job.updatedAt = now
            updateJobOutput.run(job.output, job.thinking ?? '', now, job.id)
            lastPersistAt = now
            const fullThinking = job.thinking ?? ''
            const sseThinking = fullThinking.length > MAX_SSE_THINKING_SYNC_CHARS
              ? fullThinking.slice(-MAX_SSE_THINKING_SYNC_CHARS)
              : fullThinking
            emit({
              type: 'job.thinking.sync',
              data: { jobId: job.id, thinking: sseThinking, output: job.output, updatedAt: now },
            })
          },
          onOutputReset() {
            if (signal.aborted) return
            if (deltaTimer) {
              clearTimeout(deltaTimer)
              deltaTimer = undefined
            }
            deltaBuf = ''
            thinkingBuf = ''
            job.output = ''
            job.thinking = ''
            state.emittedOutput = ''
            state.emittedThinking = ''
            const now = Date.now()
            job.updatedAt = now
            updateJobOutput.run('', '', now, job.id)
            emit({ type: 'job.output.reset', data: { jobId: job.id, updatedAt: now } })
          },
          onToolEvent(activity) {
            if (signal.aborted) return
            state.lastActivityAt = Date.now()
            emit({ type: 'job.tool', data: { jobId: job.id, activity } })
          },
          onUsage(usage) {
            job.usage = usage
            upsertUsage.run(
              job.id,
              usage.providerId,
              usage.model,
              usage.inputTokens,
              usage.outputTokens,
              usage.cacheReadTokens ?? 0,
              usage.cacheWriteTokens ?? 0,
              usage.reasoningTokens ?? null,
              usage.requestCount ?? 0,
              usage.compactionCount ?? 0,
              usage.durationMs,
            )
            emit({ type: 'job.usage', data: { jobId: job.id, usage } })
          },
          onAttempt(attempt) {
            insertAttempt.run(
              job.id,
              attempt.attempt,
              attempt.providerId,
              attempt.model,
              attempt.status,
              attempt.errorCategory,
              attempt.errorDetail,
              attempt.inputTokens,
              attempt.outputTokens,
              attempt.cacheReadTokens ?? 0,
              attempt.cacheWriteTokens ?? 0,
              attempt.reasoningTokens ?? null,
              attempt.durationMs,
              attempt.createdAt,
            )
            job.attempts = [...(job.attempts ?? []), attempt]
          },
          onCompaction(record) {
            emit({ type: 'compaction.created', data: record })
          },
          onSaveArtifact(artifact) {
            return saveArtifact(job.id, artifact.content, artifact.mimeType, {
              filename: artifact.filename,
              title: artifact.title,
              kind: artifact.kind,
              tabId: artifact.tabId,
              pageUrl: artifact.pageUrl,
            })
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
            } else if (!hasPendingApprovalsForJob(job.id) && job.status === 'waiting') {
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
        try {
          if (onJobDone) {
            await Promise.resolve(onJobDone(job)).catch(() => {})
          }
        } finally {
          activeJobs.delete(job.id)
          if (!closing) scheduleMore()
        }
      }
    })()
  }

  function scheduleMore() {
    if (closing || !isConfigured()) return
    while (!closing && isConfigured()) {
      const counts = countActiveBySource()
      if (counts.total >= config.maxConcurrentJobs) return

      let nextRow: JobRow | undefined
      // Priority 1: Dispatch queued interactive user jobs up to maxConcurrentUserJobs.
      if (counts.users < config.maxConcurrentUserJobs) {
        nextRow = selectNextQueuedUser.get() as unknown as JobRow | undefined
      }
      // Priority 2: Dispatch queued schedule jobs up to maxConcurrentScheduleJobs,
      // reserving at least 1 slot for instant user chat whenever maxConcurrentJobs >= 2.
      if (!nextRow && counts.schedules < config.maxConcurrentScheduleJobs) {
        const scheduleTotalHeadroom = config.maxConcurrentJobs >= 2
          ? counts.total < config.maxConcurrentJobs - (counts.users === 0 ? 1 : 0)
          : counts.total < config.maxConcurrentJobs
        if (scheduleTotalHeadroom) {
          nextRow = selectNextQueuedSchedule.get() as unknown as JobRow | undefined
        }
      }
      if (!nextRow) return
      launchJob(nextRow)
    }
  }

  function start() {
    if (!closing) scheduleMore()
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

  function toClientJob(job: Job): Job {
    // Never ship internal scheduled-task prompt instructions over the user chat timeline API.
    if (job.source === 'schedule') return { ...job, prompt: '' }
    return job
  }

  function page(options: { before?: number; untilSeq?: number; around?: number; limit?: number; includeThinking?: boolean } = {}): {
    jobs: Job[]
    hasMore: boolean
    nextBefore: number | null
  } {
    const includeThinking = options.includeThinking !== false
    const cols = includeThinking ? '*' : JOB_COLUMNS_WITHOUT_THINKING

    let slice: JobRow[]
    let hasMore: boolean

    if (options.before !== undefined && options.untilSeq !== undefined) {
      const cap = 200
      const rows = db.prepare(`SELECT ${cols} FROM jobs WHERE seq < ? AND seq >= ? ORDER BY seq DESC LIMIT ?`).all(options.before, options.untilSeq, cap) as unknown as JobRow[]
      rows.reverse()
      slice = rows
      const oldestSeq = slice[0]?.seq ?? options.before
      const olderExists = db.prepare('SELECT 1 FROM jobs WHERE seq < ? LIMIT 1').get(oldestSeq)
      hasMore = !!olderExists
    } else if (options.before === undefined && options.around !== undefined) {
      const limit = Math.max(10, Math.min(100, options.limit ?? 60))
      const halfBefore = Math.floor(limit / 3)
      const prevRows = db.prepare(`SELECT ${cols} FROM jobs WHERE seq < ? ORDER BY seq DESC LIMIT ?`).all(options.around, halfBefore) as unknown as JobRow[]
      prevRows.reverse()
      const afterLimit = Math.max(1, limit - prevRows.length)
      const afterRows = db.prepare(`SELECT ${cols} FROM jobs WHERE seq >= ? ORDER BY seq ASC LIMIT ?`).all(options.around, afterLimit) as unknown as JobRow[]
      slice = [...prevRows, ...afterRows]
      const oldestSeq = slice[0]?.seq
      hasMore = oldestSeq !== undefined ? !!db.prepare('SELECT 1 FROM jobs WHERE seq < ? LIMIT 1').get(oldestSeq) : false
    } else {
      const limit = Math.max(1, Math.min(100, options.limit ?? 30))
      const rows = options.before !== undefined
        ? db.prepare(`SELECT ${cols} FROM jobs WHERE seq < ? ORDER BY seq DESC LIMIT ?`).all(options.before, limit + 1) as unknown as JobRow[]
        : db.prepare(`SELECT ${cols} FROM jobs ORDER BY seq DESC LIMIT ?`).all(limit + 1) as unknown as JobRow[]
      hasMore = rows.length > limit
      slice = hasMore ? rows.slice(0, limit) : rows
      slice.reverse()
    }

    const jobs = slice.map(r => toClientJob(hydrateJob(r, includeThinking)))
    const nextBefore = hasMore && jobs.length > 0 ? jobs[0]!.seq : null

    // On initial/reconnect page load (latest tail), always include active running/waiting jobs even if > `limit` newer jobs are queued,
    // so live SSE deltas and approval cards for the active job are never dropped by the client.
    if (options.before === undefined && options.around === undefined) {
      const presentIds = new Set(jobs.map(j => j.id))
      const activeRows = db.prepare(`SELECT ${cols} FROM jobs WHERE status IN ('running', 'waiting') ORDER BY seq ASC`).all() as unknown as JobRow[]
      let merged = false
      for (const r of activeRows) {
        if (!presentIds.has(r.id)) {
          jobs.push(toClientJob(hydrateJob(r, includeThinking)))
          presentIds.add(r.id)
          merged = true
        }
      }
      if (merged) jobs.sort((a, b) => a.seq - b.seq)
    }

    return {
      jobs,
      hasMore,
      nextBefore,
    }
  }

  function dailyIndex(options: { days?: number; timeZone?: string | null; query?: string } = {}): DailyTimelineIndex {
    const windowDays = Math.max(1, Math.min(365, options.days ?? 90))
    const sinceMs = Date.now() - windowDays * 86_400_000
    const rows = db.prepare(`
      SELECT
        seq,
        id,
        CASE WHEN source = 'schedule' THEN '' ELSE substr(prompt, 1, 240) END AS prompt,
        substr(output, 1, 280) AS output_preview,
        source,
        schedule_id,
        schedule_name,
        status,
        created_at,
        updated_at,
        attachments_json
      FROM jobs
      WHERE created_at >= ?
      ORDER BY seq ASC
    `).all(sinceMs) as Array<{
      seq: number
      id: string
      prompt: string
      output_preview: string
      source: JobSource | null
      schedule_id: string | null
      schedule_name: string | null
      status: JobStatus
      created_at: number
      updated_at: number
      attachments_json: string | null
    }>

    const items: TimelineIndexSourceItem[] = rows.map(r => {
      const atts = parseAttachments(r.attachments_json)
      return {
        seq: r.seq,
        id: r.id,
        prompt: r.prompt ?? '',
        outputPreview: r.output_preview ?? '',
        source: r.source === 'schedule' ? 'schedule' : 'user',
        scheduleId: r.schedule_id ?? null,
        scheduleName: r.schedule_name ?? null,
        status: r.status,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        attachmentCount: atts.length,
        firstAttachmentName: atts[0]?.filename ?? null,
      }
    })

    return buildDailyTimelineIndex(items, {
      timeZone: options.timeZone,
      query: options.query,
    })
  }

  function getArtifact(id: string): ArtifactPayload | null {
    const row = db.prepare(
      'SELECT id, job_id, mime_type, byte_size, sha256, content, filename, title, kind, meta_json, created_at FROM artifacts WHERE id = ?',
    ).get(id) as {
      id: string
      job_id: string
      mime_type: string
      byte_size: number
      sha256: string
      content: string
      filename: string | null
      title: string | null
      kind: ArtifactKind
      meta_json: string | null
      created_at: number
    } | undefined
    if (!row) return null
    const extra = parseArtifactMeta(row.meta_json)
    return {
      id: row.id,
      jobId: row.job_id,
      mimeType: row.mime_type,
      byteSize: row.byte_size,
      sha256: row.sha256,
      content: row.content,
      filename: row.filename,
      title: row.title,
      kind: row.kind,
      tabId: extra.tabId,
      pageUrl: extra.pageUrl,
      createdAt: row.created_at,
    }
  }

  function enqueue(
    id: string,
    prompt: string,
    providerId?: string,
    opts: {
      allowFailover?: boolean
      timeZone?: string
      source?: JobSource
      scheduleId?: string | null
      scheduleName?: string | null
      attachments?: JobAttachment[]
      effectivePrompt?: string | null
      mergedFromJobId?: string | null
    } = {},
  ) {
    const existing = selectJobById.get(id) as unknown as JobRow | undefined
    if (existing) {
      if (existing.prompt !== prompt) throw new RequestError(422, '同一发送标识不能用于不同消息')
      return toClientJob(hydrateJob(existing))
    }
    if (!isConfigured()) throw new RequestError(503, '请先配置模型 API Key')
    const now = Date.now()
    const allowFailover = opts.allowFailover === false ? 0 : 1
    const execMode = getExecutionMode ? getExecutionMode() : config.executionMode
    const source: JobSource = opts.source === 'schedule' ? 'schedule' : 'user'
    const scheduleId = source === 'schedule' ? (opts.scheduleId ?? null) : null
    const scheduleName = source === 'schedule' ? (opts.scheduleName ?? null) : null
    const attachmentsJson = opts.attachments && opts.attachments.length > 0 ? JSON.stringify(opts.attachments) : null
    const effectivePrompt = opts.effectivePrompt?.trim() || null
    const mergedFromJobId = opts.mergedFromJobId ?? null
    insertJob.run(id, prompt, effectivePrompt, mergedFromJobId, attachmentsJson, source, scheduleId, scheduleName, 'queued', executor.id, providerId ?? null, allowFailover, execMode, opts.timeZone ?? null, now, now)
    const created = toClientJob(hydrateJob(selectJobById.get(id) as unknown as JobRow))
    emit({ type: 'job.created', data: created })
    start()
    return created
  }

  /**
   * Atomically stop all currently active/queued user chat jobs (never touching background schedules),
   * await brief clean teardown so browser/session locks release, and enqueue a single merged task
   * carrying the full original intent + interjection chain + attachments.
   */
  async function supersedeAndEnqueue(
    id: string,
    prompt: string,
    providerId?: string,
    opts: {
      allowFailover?: boolean
      timeZone?: string
      attachments?: JobAttachment[]
      actor?: string
      teardownGraceMs?: number
    } = {},
  ): Promise<{ job: Job; supersededJobIds: string[] }> {
    const existing = selectJobById.get(id) as unknown as JobRow | undefined
    if (existing) {
      if (existing.prompt !== prompt) throw new RequestError(422, '同一发送标识不能用于不同消息')
      return { job: toClientJob(hydrateJob(existing)), supersededJobIds: existing.merged_from_job_id ? [existing.merged_from_job_id] : [] }
    }
    if (!isConfigured()) throw new RequestError(503, '请先配置模型 API Key')

    const actor = opts.actor ?? 'owner'
    const activeUserRows = selectActiveOrQueuedUserJobs.all() as unknown as JobRow[]
    if (activeUserRows.length === 0) {
      const created = enqueue(id, prompt, providerId, {
        allowFailover: opts.allowFailover,
        timeZone: opts.timeZone,
        attachments: opts.attachments,
      })
      return { job: created, supersededJobIds: [] }
    }

    const previousPrompts: string[] = []
    const mergedAttachments: JobAttachment[] = []
    const seenAttIds = new Set<string>()
    const appendAttachments = (list: JobAttachment[] | undefined) => {
      if (!list) return
      for (const att of list) {
        if (!att?.id || seenAttIds.has(att.id) || mergedAttachments.length >= 10) continue
        seenAttIds.add(att.id)
        mergedAttachments.push(att)
      }
    }

    const supersededJobIds: string[] = []
    const settlePromises: Promise<unknown>[] = []
    const now = Date.now()

    for (const row of activeUserRows) {
      const chainText = (row.effective_prompt && row.effective_prompt.trim()) ? row.effective_prompt : row.prompt
      if (chainText.trim()) previousPrompts.push(chainText)
      appendAttachments(parseAttachments(row.attachments_json))
      supersededJobIds.push(row.id)

      markJobSuperseded.run(id, now, row.id)
      const current = activeJobs.get(row.id)
      if (current) {
        current.job.supersededByJobId = id
        current.flushFinal?.()
        current.controller.abort(new Error('user-superseded'))
        transition(current.job, 'cancelled', null)
        recordAudit(db, actor, 'job.superseded', { supersededByJobId: id, newPrompt: prompt.slice(0, 200) }, { jobId: row.id })
        if (current.promise) settlePromises.push(current.promise)
      } else {
        const queuedJob = hydrateJob(row)
        queuedJob.supersededByJobId = id
        transition(queuedJob, 'cancelled', null)
        recordAudit(db, actor, 'job.superseded', { supersededByJobId: id, newPrompt: prompt.slice(0, 200) }, { jobId: row.id })
        if (onJobDone) {
          void Promise.resolve(onJobDone(queuedJob)).catch(() => {})
        }
      }
    }

    appendAttachments(opts.attachments)

    if (settlePromises.length > 0) {
      const graceMs = Math.max(50, Math.min(5_000, opts.teardownGraceMs ?? 2_500))
      await Promise.race([
        Promise.allSettled(settlePromises),
        new Promise<void>(resolve => {
          const t = setTimeout(resolve, graceMs)
          t.unref?.()
        }),
      ])
    }

    const effectivePrompt = buildMergedInterjectionPrompt(previousPrompts, prompt)
    const lastSupersededId = supersededJobIds[supersededJobIds.length - 1] ?? null
    const created = enqueue(id, prompt, providerId, {
      allowFailover: opts.allowFailover,
      timeZone: opts.timeZone,
      attachments: mergedAttachments.length > 0 ? mergedAttachments : undefined,
      effectivePrompt,
      mergedFromJobId: lastSupersededId,
    })
    return { job: created, supersededJobIds }
  }

  async function steer(id: string, note: string, actor = 'owner') {
    const current = activeJobs.get(id)
    if (!current || (current.job.status !== 'running' && current.job.status !== 'waiting')) {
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
    const current = activeJobs.get(id)
    if (current) {
      // Flush buffered 120ms text/thinking deltas BEFORE aborting so SSE stream matches DB snapshot cleanly.
      current.flushFinal?.()
      current.controller.abort(new Error('user-cancelled'))
      transition(current.job, 'cancelled', null)
      recordAudit(db, actor, 'job.cancelled', {}, { jobId: id })
      return
    }
    const job = hydrateJob(row)
    if (job.status === 'cancelled') return
    if (job.status !== 'queued') throw new RequestError(409, '任务已经结束')
    transition(job, 'cancelled', null)
    recordAudit(db, actor, 'job.cancelled', {}, { jobId: id })
    if (onJobDone) {
      void Promise.resolve(onJobDone(job)).catch(() => {})
    }
  }

  function decide(approvalId: string, decision: 'allow' | 'deny', actionHash: string, actor = 'owner', alwaysAllow = false) {
    const entry = pending.get(approvalId)
    const current = entry ? activeJobs.get(entry.approval.jobId) : undefined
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
    let savedRuleScope: string | null = null
    if (decision === 'allow' && alwaysAllow && entry.approval.alwaysAllowScope && entry.approval.alwaysAllowLabel) {
      upsertApprovalRuleStmt.run(
        randomUUID(),
        entry.approval.alwaysAllowScope,
        entry.approval.kind,
        entry.approval.alwaysAllowLabel,
        entry.approval.alwaysAllowSchedules ? 1 : 0,
        actor,
        now,
      )
      savedRuleScope = entry.approval.alwaysAllowScope
      recordAudit(db, actor, 'approval.rule_created', {
        scopeKey: entry.approval.alwaysAllowScope,
        label: entry.approval.alwaysAllowLabel,
        allowInSchedules: Boolean(entry.approval.alwaysAllowSchedules),
      }, { jobId: job.id, approvalId })
    }
    recordAudit(db, actor, 'approval.decided', {
      decision,
      target: entry.approval.target,
      ...(savedRuleScope ? { alwaysAllowScope: savedRuleScope } : {}),
    }, { jobId: job.id, approvalId })
    emit({
      type: 'approval.decided',
      data: { jobId: job.id, approvalId, decision, decidedAt: now },
    })
    current.lastActivityAt = now
    if (!hasPendingApprovalsForJob(job.id) && !current.controller.signal.aborted) {
      transition(job, 'running', null)
    }
    entry.resolve(decision === 'allow')
  }

  function listApprovalRules(): ApprovalRule[] {
    return (listApprovalRulesStmt.all() as unknown as ApprovalRuleRow[]).map(rowToApprovalRule)
  }

  function deleteApprovalRule(id: string, actor = 'owner'): boolean {
    const info = deleteApprovalRuleStmt.run(id)
    if (info.changes > 0) {
      recordAudit(db, actor, 'approval.rule_revoked', { id })
      return true
    }
    return false
  }

  function revokeAllApprovalRules(actor = 'owner'): number {
    const info = deleteAllApprovalRulesStmt.run()
    const count = Number(info.changes ?? 0)
    if (count > 0) {
      recordAudit(db, actor, 'approval.rules_revoked_all', { count })
    }
    return count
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
    const promises: Promise<void>[] = []
    for (const current of Array.from(activeJobs.values())) {
      if (!current.controller.signal.aborted) {
        clearInterval(current.watchdog)
        current.controller.abort(new Error('server-stopping'))
        transition(current.job, 'failed', '服务已停止，任务未重试。')
      }
      if (current.promise) promises.push(current.promise)
    }
    if (promises.length === 0) return
    await Promise.race([
      Promise.allSettled(promises),
      new Promise<void>(resolve => {
        const timer = setTimeout(resolve, config.shutdownGraceMs)
        timer.unref?.()
      }),
    ])
  }

  function listPendingApprovals(): PendingApprovalItem[] {
    const rows = selectPendingApprovals.all() as unknown as Array<ApprovalRow & {
      job_seq: number
      job_prompt: string
      job_source: string | null
      schedule_name: string | null
    }>
    return rows.map(row => {
      const source: JobSource = row.job_source === 'schedule' ? 'schedule' : 'user'
      return {
        ...rowToApproval(row),
        jobSeq: row.job_seq,
        jobPrompt: source === 'schedule' ? '' : (row.job_prompt ?? '').slice(0, 140),
        jobSource: source,
        scheduleName: row.schedule_name ?? null,
      }
    })
  }

  return {
    bootId,
    start,
    page,
    dailyIndex,
    listPendingApprovals,
    listApprovalRules,
    deleteApprovalRule,
    revokeAllApprovalRules,
    getArtifact,
    saveMediaArtifact: (
      jobId: string,
      content: string,
      mimeType = 'image/png',
      meta: { title?: string; tabId?: string | null; pageUrl?: string | null } = {},
    ) => saveArtifact(jobId, content, mimeType, meta),
    enqueue,
    supersedeAndEnqueue,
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
