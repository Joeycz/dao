export type ActionKind =
  | 'file.write'
  | 'file.edit'
  | 'shell.exec'
  | 'http.request'
  | 'mcp.call'
  | 'browser.action'

export type ExecutionMode = 'autonomous' | 'confirm-writes'

export type ToolActivity = {
  id: string
  tool: string
  summary: string
  status: 'running' | 'done' | 'error'
  at: number
}

export type ApprovalDecision = 'allow' | 'deny' | 'expired'

export type Approval = {
  id: string
  jobId: string
  kind: ActionKind
  title: string
  target: string
  summary: string
  actionHash: string
  artifactId: string | null
  decision: ApprovalDecision | null
  createdAt: number
  decidedAt: number | null
  expiresAt: number
}

export type JobStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'cancelled' | 'failed'

export type Job = {
  seq: number
  id: string
  prompt: string
  status: JobStatus
  output: string
  error: string | null
  executor: string
  createdAt: number
  updatedAt: number
  approvals: Approval[]
}

export type JobsPage = {
  instanceId: string
  executor: string
  model: string
  baseUrl: string
  configured: boolean
  providerLocked: boolean
  executionMode: ExecutionMode
  sandboxIsolated: boolean
  keyHint: string | null
  lastEventId: number
  hasMore: boolean
  nextBefore: number | null
  jobs: Job[]
}

export type ProviderStatus = {
  executor: string
  baseUrl: string
  model: string
  configured: boolean
  locked: boolean
  executionMode: ExecutionMode
  sandboxIsolated: boolean
  keyHint: string | null
}

export type HealthStatus = {
  ok: true
  service: 'dao'
  version: string
  instanceId: string
  executor: string
  configured: boolean
  providerLocked: boolean
  executionMode: ExecutionMode
}

export type ArtifactPayload = {
  id: string
  jobId: string
  mimeType: string
  byteSize: number
  sha256: string
  content: string
}

export type SessionInfo = {
  id: string
  authType: 'cookie' | 'bearer'
  deviceName: string
  createdAt: number
  lastSeenAt: number
  expiresAt: number
  current: boolean
}

export type AuditEvent = {
  id: number
  actor: string
  eventType: string
  jobId: string | null
  approvalId: string | null
  detail: Record<string, unknown>
  createdAt: number
}

export type StreamEventPayload =
  | { type: 'ready'; data: { lastEventId: number } }
  | { type: 'resync'; data: { lastEventId: number } }
  | { type: 'job.created'; data: Job }
  | { type: 'job.delta'; data: { jobId: string; delta: string; updatedAt: number } }
  | { type: 'job.tool'; data: { jobId: string; activity: ToolActivity } }
  | { type: 'job.status'; data: { jobId: string; status: JobStatus; error: string | null; updatedAt: number } }
  | { type: 'approval.created'; data: Approval }
  | { type: 'approval.decided'; data: { jobId: string; approvalId: string; decision: ApprovalDecision; decidedAt: number } }
