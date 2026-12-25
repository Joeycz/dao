import type { DatabaseSync } from 'node:sqlite'
import type { Approval, Job } from '../shared/protocol.ts'
import { recordAudit } from './db.ts'

export interface NotificationSink {
  onApprovalCreated(approval: Approval): void | Promise<void>
  onJobFinished(job: Job): void | Promise<void>
}

export function createAuditNotificationSink(db: DatabaseSync): NotificationSink {
  return {
    onApprovalCreated(approval) {
      recordAudit(db, 'system', 'notify.approval_pending', {
        kind: approval.kind,
        title: approval.title,
        target: approval.target,
      }, { jobId: approval.jobId, approvalId: approval.id })
    },
    onJobFinished(job) {
      recordAudit(db, 'system', 'notify.job_finished', {
        status: job.status,
        hasError: !!job.error,
      }, { jobId: job.id })
    },
  }
}
