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
    'file.write': '有一项文件写入操作正在等待确认',
    'file.edit': '有一项文件修改操作正在等待确认',
    'shell.exec': '有一项终端命令正在等待确认',
    'browser.action': '有一项高风险网页操作正在等待确认',
    'http.request': '有一项外部网络凭证请求正在等待确认',
    'mcp.call': '有一项外部连接器调用正在等待确认',
    'secret.use': '有一项凭证使用请求正在等待确认',
    'computer.action': '有一项本机桌面操作正在等待确认',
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
        body: approvalKindLabels[approval.kind] ?? '有一项高风险操作正在等待批准，请打开 Dao 查看详情',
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
        title: isFailed ? 'Dao 任务执行失败' : 'Dao 已完成任务',
        body: isFailed ? '后台任务未能完成，请打开 Dao 查看详情' : '点击查看最新结果与交付物',
        jobId: job.id,
        requiresAction: isFailed,
      })
    },
    onTakeoverRequested(req) {
      recordAudit(db, 'system', 'notify.browser_takeover', { origin: req.origin }, { jobId: req.jobId })
      dispatch({
        dedupeKey: `takeover:${req.id}`,
        category: 'browser.takeover',
        title: 'Dao 需要你接管远程浏览器',
        body: req.origin ? `请在 ${req.origin} 完成扫码或验证后交还控制` : '请打开远程浏览器完成人工操作',
        jobId: req.jobId,
        requiresAction: true,
      })
    },
    onBlindInputRequested(req) {
      recordAudit(db, 'system', 'notify.browser_blind_input', { origin: req.origin }, { jobId: req.jobId })
      dispatch({
        dedupeKey: `blind:${req.id}`,
        category: 'browser.blind_input',
        title: 'Dao 需要安全输入账号/验证码',
        body: req.origin ? `目标站点：${req.origin}（输入内容不进入模型上下文）` : '请通过隐私盲填框输入凭证',
        jobId: req.jobId,
        requiresAction: true,
      })
    },
    onScheduleTriggered(info) {
      recordAudit(db, 'system', 'notify.schedule_triggered', { scheduleId: info.scheduleId, name: info.name }, { jobId: info.jobId })
      dispatch({
        dedupeKey: `schedule:${info.scheduleId}:${info.jobId}`,
        category: 'schedule.triggered',
        title: `定时任务已触发 · ${info.name}`,
        body: '已自动开始执行，请留意后续结果',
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
        title: info.autoPaused ? `定时任务已自动暂停 · ${info.name}` : `定时任务执行失败 · ${info.name}`,
        body: info.autoPaused
          ? `已连续失败 ${info.consecutiveFailures} 次，为避免无效重试已自动暂停，请打开定时任务列表检查后重新开启`
          : '本次定时执行失败，请打开 Dao 查看失败原因（如登录状态过期或网络异常）',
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
        title: `定时任务已跳过过期计划 · ${info.name}`,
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
