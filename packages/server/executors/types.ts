import { createHash } from 'node:crypto'
import type { ActionKind, ArtifactKind, CompactionRecord, JobAttachment, JobAttempt, JobSource, JobUsage, ToolActivity, WaitingReason } from '../../shared/protocol.ts'

export interface ActionRequest {
  kind: ActionKind
  title: string
  target: string
  summary: string
  artifactContent?: string
  artifactMimeType?: string
  actionHash: string
  /** Optional server-defined scoped Always-Allow offer; client can never forge a scope. */
  alwaysAllow?: {
    scopeKey: string
    label: string
    allowInSchedules?: boolean
  }
}

export interface ExecutorHooks {
  signal: AbortSignal
  onText: (delta: string) => void
  onThinking?: (delta: string) => void
  onPromoteOutputToThinking?: () => void
  onOutputReset?: () => void
  onActivity: () => void
  onToolEvent?: (activity: ToolActivity) => void
  onUsage?: (usage: JobUsage) => void
  onAttempt?: (attempt: JobAttempt) => void
  onCompaction?: (record: CompactionRecord) => void
  onSaveArtifact?: (artifact: {
    content: string
    mimeType?: string
    filename?: string
    title?: string
    kind?: ArtifactKind
    tabId?: string | null
    pageUrl?: string | null
  }) => string
  onSteerReady?: (steerFn: ((note: string) => Promise<void>) | null) => void
  onWaitStateChange?: (waiting: boolean, reason?: WaitingReason) => void
  approve: (request: ActionRequest) => Promise<boolean>
  onCheckpoint: (note: string) => void
}

export interface ExecutorRunInput {
  jobId: string
  prompt: string
  source?: JobSource
  scheduleName?: string | null
  attachments?: JobAttachment[]
  providerId?: string
  allowFailover?: boolean
  timeZone?: string
}

export interface ExecutorAdapter {
  readonly id: string
  readonly displayName: string
  run(input: ExecutorRunInput, hooks: ExecutorHooks): Promise<void>
}

export function computeActionHash(parts: { kind: ActionKind; target: string; content: string }): string {
  return createHash('sha256')
    .update(JSON.stringify([parts.kind, parts.target, parts.content]))
    .digest('hex')
}

export function buildContentSummary(content: string): string {
  const bytes = Buffer.byteLength(content, 'utf8')
  const lines = content === '' ? 0 : content.split('\n').length
  const firstLine = content.replace(/\s+/g, ' ').trim().slice(0, 180)
  const preview = firstLine ? `预览：${firstLine}${content.length > 180 ? '…' : ''}` : '空文件'
  return `${lines} 行 · ${bytes} B · ${preview}`.slice(0, 512)
}
