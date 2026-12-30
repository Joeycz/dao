import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type {
  Approval,
  BlindInputRequest,
  BrowserTakeoverRequest,
  Job,
  NotificationCategory,
  NotificationEvent,
  StreamEventPayload,
} from '../shared/protocol.ts'
import { recordAudit } from './db.ts'

export interface NotificationSink {
  onApprovalCreated(approval: Approval): void | Promise<void>
  onJobFinished(job: Job): void | Promise<void>
  onTakeoverRequested?(req: BrowserTakeoverRequest): void | Promise<void>
  onBlindInputRequested?(req: BlindInputRequest): void | Promise<void>
  onScheduleTriggered?(info: { scheduleId: string; name: string; jobId: string }): void | Promise<void>
  onScheduleFailed?(info: { scheduleId: string; name: string; jobId?: string | null; consecutiveFailures: number; autoPaused: boolean; reason?: string }): void | Promise<void>
  onScheduleMissed?(info: { scheduleId: string; name: string; scheduledFor: number }): void | Promise<void>
  onSecurityEvent?(info: { title: string; body: string; dedupeKey: string; jobId?: string | null }): void | Promise<void>
}

export interface NotificationSinkOptions {
  emit?: (event: StreamEventPayload) => void
  pushToDesktop?: (notification: NotificationEvent) => void
  dedupeWindowMs?: number
}

/**
 * Own-client proactive notification dispatcher (Web Notifications + Desktop native OS Notifications + future Mobile push).
 * Privacy rule: NEVER include raw credentials, user prompts, or sensitive response bodies in system notification text.
 */
export function createAuditNotificationSink(db: DatabaseSync, options: NotificationSinkOptions = {}): NotificationSink {
  const dedupeWindowMs = options.dedupeWindowMs ?? 30_000
  const recentKeys = new Map<string, number>()

  function dispatch(input: {
    dedupeKey: string
    category: NotificationCategory
    title: string
    body: string
    jobId?: string | null
    requiresAction?: boolean
  }) {
    const now = Date.now()
    for (const [k, ts] of recentKeys.entries()) {
      if (now - ts > dedupeWindowMs) recentKeys.delete(k)
    }
    const last = recentKeys.get(input.dedupeKey)
    if (last && now - last < dedupeWindowMs) return
    recentKeys.set(input.dedupeKey, now)

    const notification: NotificationEvent = {
      id: randomUUID(),
      dedupeKey: input.dedupeKey,
      category: input.category,
      title: input.title.slice(0, 80),
      body: input.body.slice(0, 180),
      jobId: input.jobId ?? null,
      requiresAction: !!input.requiresAction,
      createdAt: now,
    }
    try { options.emit?.({ type: 'notification', data: notification }) } catch { /* non-fatal */ }
    try { options.pushToDesktop?.(notification) } catch { /* non-fatal */ }
  }

  const approvalKindLabels: Record<string, string> = {
    'file.write': '有一项保存文件的操作正在等待你的确认',
    'file.edit': '有一项修改文件的操作正在等待你的确认',
    'shell.exec': '有一项系统操作正在等待你的确认',
    'browser.action': '有一项重要网页操作正在等待你的确认',
    'http.request': '有一项外部请求正在等待你的确认',
    'mcp.call': '有一项外部扩展操作正在等待你的确认',
    'connector.action': '有一项连接器外部写入操作正在等待你的确认',
    'secret.use': '有一项密码本使用请求正在等待你的确认',
    'computer.action': '有一项电脑操作正在等待你的确认',
  }

  return {
    onApprovalCreated(approval) {
      recordAudit(db, 'system', 'notify.approval_pending', {
        kind: approval.kind,
        title: approval.title,
        target: approval.target,
      }, { jobId: approval.jobId, approvalId: approval.id })
      dispatch({
        dedupeKey: `approval:${approval.id}`,
        category: 'approval.pending',
        title: 'Dao 需要你确认操作',
        // Never leak raw file paths, URLs, or prompt details into OS/Web lock-screen notifications!
        body: approvalKindLabels[approval.kind] ?? '有一项重要操作正在等待确认，请打开 Dao 查看',
        jobId: approval.jobId,
        requiresAction: true,
      })
    },
    onJobFinished(job) {
      recordAudit(db, 'system', 'notify.job_finished', {
        status: job.status,
        hasError: !!job.error,
      }, { jobId: job.id })
      if (job.status === 'cancelled') return
      const isFailed = job.status === 'failed'
      dispatch({
        dedupeKey: `job:${job.id}:${job.status}`,
        category: isFailed ? 'job.failed' : 'job.completed',
        title: isFailed ? 'Dao 任务未完成' : 'Dao 已完成任务',
        body: isFailed ? '后台任务未能完成，请打开 Dao 查看详情' : '点击查看最新结果',
        jobId: job.id,
        requiresAction: isFailed,
      })
    },
    onTakeoverRequested(req) {
      recordAudit(db, 'system', 'notify.browser_takeover', { origin: req.origin }, { jobId: req.jobId })
      dispatch({
        dedupeKey: `takeover:${req.id}`,
        category: 'browser.takeover',
        title: 'Dao 需要你操作一下浏览器',
        body: req.origin ? `请在 ${req.origin} 完成扫码或验证后交还给 Dao` : '请打开浏览器完成验证',
        jobId: req.jobId,
        requiresAction: true,
      })
    },
    onBlindInputRequested(req) {
      recordAudit(db, 'system', 'notify.browser_blind_input', { origin: req.origin }, { jobId: req.jobId })
      dispatch({
        dedupeKey: `blind:${req.id}`,
        category: 'browser.blind_input',
        title: 'Dao 需要你安全输入账号或验证码',
        body: req.origin ? `当前网站：${req.origin}（输入内容不会留在对话记录里）` : '请通过安全窗口输入账号或验证码',
        jobId: req.jobId,
        requiresAction: true,
      })
    },
    onScheduleTriggered(info) {
      recordAudit(db, 'system', 'notify.schedule_triggered', { scheduleId: info.scheduleId, name: info.name }, { jobId: info.jobId })
      dispatch({
        dedupeKey: `schedule:${info.scheduleId}:${info.jobId}`,
        category: 'schedule.triggered',
        title: 'Dao 定时任务已触发',
        body: '后台定时任务已开始执行，请打开 Dao 查看进展',
        jobId: info.jobId,
        requiresAction: false,
      })
    },
    onScheduleFailed(info) {
      recordAudit(db, 'system', 'notify.schedule_failed', {
        scheduleId: info.scheduleId,
        name: info.name,
        consecutiveFailures: info.consecutiveFailures,
        autoPaused: info.autoPaused,
      }, { jobId: info.jobId ?? undefined })
      dispatch({
        dedupeKey: `schedule:failed:${info.scheduleId}:${info.jobId || info.consecutiveFailures}`,
        category: 'schedule.failed',
        title: info.autoPaused ? 'Dao 定时任务已自动暂停' : 'Dao 定时任务执行失败',
        body: info.autoPaused
          ? `任务已连续失败 ${info.consecutiveFailures} 次并自动暂停，请打开「定时任务」检查后重新开启`
          : '本次定时执行失败，请打开 Dao 查看失败原因（如登录态过期或网络异常）',
        jobId: info.jobId ?? null,
        requiresAction: true,
      })
    },
    onScheduleMissed(info) {
      recordAudit(db, 'system', 'notify.schedule_missed', {
        scheduleId: info.scheduleId,
        name: info.name,
        scheduledFor: info.scheduledFor,
      })
      dispatch({
        dedupeKey: `schedule:missed:${info.scheduleId}:${info.scheduledFor}`,
        category: 'schedule.missed',
        title: 'Dao 定时任务已跳过过期计划',
        body: '服务恢复时已超过计划窗口，已自动顺延至下一次计划时间',
        jobId: null,
        requiresAction: false,
      })
    },
    onSecurityEvent(info) {
      recordAudit(db, 'system', 'notify.security_alert', { title: info.title }, { jobId: info.jobId ?? undefined })
      dispatch({
        dedupeKey: info.dedupeKey,
        category: 'security.alert',
        title: info.title,
        body: info.body,
        jobId: info.jobId ?? null,
        requiresAction: true,
      })
    },
  }
}
