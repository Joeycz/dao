export type ActionKind =
  | 'file.write'
  | 'file.edit'
  | 'shell.exec'
  | 'http.request'
  | 'mcp.call'
  | 'connector.action'
  | 'browser.action'
  | 'computer.action'

export type ExecutionMode = 'autonomous' | 'confirm-writes'
export type DeployProfile = 'native-local' | 'docker-local' | 'private-mesh'
export type IsolationLevel = 'container-sandbox' | 'sandbox-unavailable' | 'native-local'

export type AccessLevel = 'auto' | 'ask' | 'never'

export type ProviderRole = 'primary' | 'fast' | 'vision'
export type ProviderLocality = 'private' | 'external'
export type ProviderApi = 'openai-completions' | 'anthropic-messages' | 'openai-codex-responses' | 'openai-responses'
export type ProviderAuthType = 'api_key' | 'oauth'
export type OAuthProviderId = 'anthropic' | 'openai-codex' | 'github-copilot' | 'kimi-coding'

export type DiscoveredModel = {
  id: string
  name?: string
  ownedBy?: string
  supportsImage?: boolean
}

export type OAuthMethodInfo = {
  id: string
  label: string
  description: string
}

export type OAuthProviderSummary = {
  id: OAuthProviderId
  title: string
  subtitle: string
  badge: string
  defaultMethod: string
  methods: OAuthMethodInfo[]
  defaultModel: string
  models: DiscoveredModel[]
}

export type OAuthFlowState = {
  flowId: string
  providerId: OAuthProviderId
  status: 'starting' | 'waiting_auth' | 'waiting_input' | 'exchanging' | 'completed' | 'failed' | 'cancelled'
  authUrl?: string | null
  instructions?: string | null
  userCode?: string | null
  verificationUri?: string | null
  promptType?: 'manual_code' | 'text' | null
  promptMessage?: string | null
  promptPlaceholder?: string | null
  progressMessage?: string | null
  error?: string | null
  entry?: ProviderEntry | null
  providerStatus?: ProviderStatus | null
  models?: DiscoveredModel[]
  expiresAt: number
}

export type ProviderEntry = {
  id: string
  name: string
  baseUrl: string
  model: string
  api: ProviderApi
  authType?: ProviderAuthType
  oauthProvider?: OAuthProviderId | null
  accountHint?: string | null
  oauthExpiresAt?: number | null
  keyHint: string | null
  roles: ProviderRole[]
  locality: ProviderLocality
  priority: number
  enabled: boolean
  createdAt: number
  updatedAt: number
}

export type SecretEntry = {
  name: string
  level: AccessLevel
  keyHint: string
  description: string
  updatedAt: number
}

export type LiveGrant = {
  id: string
  kind: 'secret' | 'mcp' | 'computer'
  target: string
  scope?: string | null
  grantedBy: string
  createdAt: number
  expiresAt: number
}

export type McpTransport = 'stdio' | 'http'

export type McpToolSummary = {
  name: string
  description: string
}

export type McpServerEntry = {
  id: string
  name: string
  transport: McpTransport
  command?: string
  args?: string[]
  url?: string
  headers?: Record<string, string>
  env?: Record<string, string>
  level: AccessLevel
  enabled: boolean
  connected: boolean
  tools: McpToolSummary[]
  lastError: string | null
  updatedAt: number
}

export type ConnectorKind = 'github'
export type ConnectorAuthMode = 'github_app' | 'pat'

export type GitHubConnectorConfig = {
  apiBaseUrl?: string
  gitBaseUrl?: string
  oauthBaseUrl?: string
  appSlug?: string
  appClientId?: string
  allowedRepos?: string[]
  defaultOwner?: string
}

export type ConnectorEntry = {
  id: string
  kind: ConnectorKind
  name: string
  enabled: boolean
  authMode: ConnectorAuthMode
  readLevel: AccessLevel
  writeLevel: AccessLevel
  hasSecret: boolean
  keyHint: string
  accountLogin: string | null
  accountName: string | null
  scopes: string[]
  tokenExpiresAt?: number | null
  installUrl?: string | null
  manageInstallationsUrl?: string | null
  installedReposCount?: number | null
  config: GitHubConnectorConfig
  lastCheckedAt: number | null
  lastStatus: 'ok' | 'error' | null
  lastError: string | null
  updatedAt: number
}

export type GitHubDeviceFlowState = {
  flowId: string
  connectorId: string
  status: 'starting' | 'waiting_auth' | 'completed' | 'failed' | 'cancelled'
  userCode?: string | null
  verificationUri?: string | null
  installUrl?: string | null
  installedReposCount?: number | null
  appSlug?: string | null
  accountLogin?: string | null
  progressMessage?: string | null
  error?: string | null
  connector?: ConnectorEntry | null
  expiresAt: number
}

export type GitHubTriggerEventKind = 'issue_opened' | 'issue_labeled' | 'pr_opened' | 'workflow_failed'

export type ConnectorTriggerFilter = {
  label?: string
  branch?: string
  workflowName?: string
  author?: string
  titleContains?: string
}

export type ConnectorTriggerEntry = {
  id: string
  connectorId: string
  name: string
  eventKind: GitHubTriggerEventKind
  repo: string
  filter: ConnectorTriggerFilter
  prompt: string
  pollIntervalSec: number
  enabled: boolean
  lastPolledAt: number | null
  lastTriggeredAt: number | null
  lastError: string | null
  consecutiveErrors: number
  updatedAt: number
}

export type ScheduleKind = 'cron' | 'once'
export type ScheduleMisfirePolicy = 'run_once' | 'skip'
export type ScheduleRunStatus =
  | 'triggered'
  | 'gate_skipped'
  | 'skipped_overlap'
  | 'missed'
  | 'completed'
  | 'failed'

export type ScheduleRunEntry = {
  id: number
  scheduleId: string
  scheduledFor: number
  startedAt: number
  finishedAt: number | null
  trigger: 'scheduled' | 'manual'
  status: ScheduleRunStatus
  jobId: string | null
  error: string | null
}

export type ScheduleEntry = {
  id: string
  name: string
  kind: ScheduleKind
  cronExpr: string
  runAt: number | null
  timeZone: string | null
  effectiveTimeZone: string
  misfirePolicy: ScheduleMisfirePolicy
  gateCommand: string | null
  prompt: string
  enabled: boolean
  consecutiveFailures: number
  pausedReason: string | null
  runningJobId: string | null
  lastRunAt: number | null
  lastStatus: string | null
  lastGateSkipped: boolean
  nextRunAt: number | null
  nextRuns: number[]
  recentRuns: ScheduleRunEntry[]
  updatedAt: number
}

export type ToolActivity = {
  id: string
  tool: string
  summary: string
  status: 'running' | 'done' | 'error'
  at: number
}

export type ApprovalDecision = 'allow' | 'deny' | 'expired'

export type ApprovalRule = {
  id: string
  scopeKey: string
  kind: ActionKind
  label: string
  allowInSchedules: boolean
  createdBy: string
  createdAt: number
}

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
  alwaysAllowScope?: string | null
  alwaysAllowLabel?: string | null
  alwaysAllowSchedules?: boolean
  createdAt: number
  decidedAt: number | null
  expiresAt: number
}

export type PendingApprovalItem = Approval & {
  jobSeq?: number
  jobPrompt?: string
  jobSource?: JobSource
  scheduleName?: string | null
}

export type JobStatus = 'queued' | 'running' | 'waiting' | 'completed' | 'cancelled' | 'failed'
export type WaitingReason = 'approval' | 'takeover' | 'blind_input' | 'device'

export type JobUsage = {
  providerId: string | null
  model: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number | null
  requestCount?: number
  compactionCount?: number
  durationMs: number
}

export type JobAttempt = {
  attempt: number
  providerId: string | null
  model: string | null
  status: 'ok' | 'failed'
  errorCategory: string | null
  errorDetail: string | null
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  reasoningTokens?: number | null
  durationMs: number
  createdAt: number
}

export type ArtifactKind = 'general' | 'approval' | 'media' | 'deliverable'

export type BrowserTabInfo = {
  id: string
  url: string
  title: string
  active: boolean
}

export type JobMediaArtifact = {
  id: string
  mimeType: string
  createdAt: number
  label?: string
  filename?: string | null
  title?: string | null
  byteSize?: number
  kind?: ArtifactKind
  tabId?: string | null
  pageUrl?: string | null
}

export type JobSource = 'user' | 'schedule'

export type JobAttachment = {
  id: string
  filename: string
  mimeType: string
  byteSize: number
  workspacePath: string
  isImage: boolean
  createdAt: number
}

export type Job = {
  seq: number
  id: string
  prompt: string
  attachments?: JobAttachment[]
  source?: JobSource
  scheduleId?: string | null
  scheduleName?: string | null
  supersededByJobId?: string | null
  mergedFromJobId?: string | null
  status: JobStatus
  waitingReason?: WaitingReason | null
  thinking?: string
  output: string
  error: string | null
  executor: string
  requestedProviderId?: string | null
  allowFailover?: boolean
  executionMode?: ExecutionMode | null
  createdAt: number
  updatedAt: number
  approvals: Approval[]
  mediaArtifacts?: JobMediaArtifact[]
  deliverables?: JobMediaArtifact[]
  usage?: JobUsage | null
  attempts?: JobAttempt[]
}

export type CompactionRecord = {
  id: number
  afterJobSeq: number
  summary: string
  archiveFile: string
  createdAt: number
}

export type MemoryCategory = 'user' | 'project' | 'decision' | 'archive' | 'general'

export type MemoryItem = {
  slug: string
  category: MemoryCategory
  content: string
  updatedAt: number
}

export type ReflectionConfig = {
  enabled: boolean
  hour: number
  minute: number
  maxDomainPlaybooks: number
  staleDays: number
}

export type ReflectionRunStatus = 'updated' | 'skipped_no_signal' | 'skipped_unconfigured' | 'failed'

export type ReflectionRunState = {
  dayKey: string
  ranAt: number
  trigger: 'daily' | 'manual'
  status: ReflectionRunStatus
  analyzedJobs: number
  outlierCount: number
  updatedGeneralPlaybook: boolean
  updatedDomainSlugs: string[]
  prunedSlugs: string[]
  digestPreview: string
  summary: string
  error?: string | null
}

export type ReflectionState = {
  config: ReflectionConfig
  lastRun: ReflectionRunState | null
  generalPlaybook: MemoryItem | null
  domainPlaybooks: MemoryItem[]
  running: boolean
}

export type BlindInputFieldKind = 'username' | 'password' | 'otp' | 'text'

export type BlindInputField = {
  id: string
  label: string
  target?: string
  kind: BlindInputFieldKind
  required?: boolean
}

export type BlindInputRequest = {
  id: string
  jobId: string
  title: string
  reason: string
  url: string
  origin: string
  sensitive: boolean
  fields: BlindInputField[]
  submitTarget?: string | null
  autoSubmit?: boolean
  allowSaveToVault?: boolean
  createdAt: number
  expiresAt?: number
}

export type BrowserTakeoverRequest = {
  id: string
  jobId: string
  reason: string
  url: string
  origin: string
  title: string
  sensitive: boolean
  createdAt: number
  expiresAt?: number
}

export type JobsPage = {
  instanceId: string
  executor: string
  model: string
  baseUrl: string
  api: ProviderApi
  userTimeZone?: string | null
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
  pendingApprovals?: PendingApprovalItem[]
  lastEventId: number
  bootId?: string
  hasMore: boolean
  nextBefore: number | null
  jobs: Job[]
}

export type TimelineEpisodeEntry = {
  kind: 'episode'
  key: string
  dayKey: string
  title: string
  preview: string
  turnCount: number
  firstSeq: number
  lastSeq: number
  firstJobId: string
  lastJobId: string
  startedAt: number
  endedAt: number
  timeLabel: string
  hasActive: boolean
  hasError: boolean
}

export type TimelineScheduleRunRef = {
  seq: number
  jobId: string
  createdAt: number
  timeLabel: string
  status: JobStatus
  scheduleName: string
}

export type TimelineScheduleGroupEntry = {
  kind: 'schedule_group'
  key: string
  dayKey: string
  familyName: string
  runCount: number
  failedCount: number
  firstSeq: number
  lastSeq: number
  firstJobId: string
  lastJobId: string
  startedAt: number
  endedAt: number
  timeLabel: string
  hasActive: boolean
  runs: TimelineScheduleRunRef[]
}

export type TimelineDirectoryEntry = TimelineEpisodeEntry | TimelineScheduleGroupEntry

export type TimelineDayGroup = {
  dayKey: string
  dayLabel: string
  episodeCount: number
  scheduleRunCount: number
  entries: TimelineDirectoryEntry[]
}

export type DailyTimelineIndex = {
  timeZone: string
  totalJobs: number
  days: TimelineDayGroup[]
}

export type ProviderStatus = {
  executor: string
  baseUrl: string
  model: string
  api: ProviderApi
  configured: boolean
  locked: boolean
  executionMode: ExecutionMode
  deployProfile: DeployProfile
  sandboxIsolated: boolean
  sandboxHealthy: boolean
  isolationLevel: IsolationLevel
  keyHint: string | null
  providers: ProviderEntry[]
}

export type ApiErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAYLOAD_MISMATCH'
  | 'RATE_LIMITED'
  | 'SERVICE_UNAVAILABLE'
  | 'INTERNAL_ERROR'

export type CapabilitiesResponse = {
  apiVersion: '1.0'
  serviceVersion: string
  instanceId: string
  deployProfile: DeployProfile
  isolationLevel: IsolationLevel
  executionMode: ExecutionMode
  authModes: Array<'cookie' | 'bearer'>
  sse: {
    bootId: string
    heartbeatMs: number
    supportsCursorReplay: boolean
    supportsBootResync: boolean
  }
  features: {
    browser: boolean
    browserTakeover: boolean
    browserBlindInput: boolean
    desktopComputerUse: boolean
    deliverables: boolean
    attachments?: boolean
    oauthProviders?: boolean
    modelDiscovery?: boolean
    pushTokens: boolean
    liveSteering: boolean
    schedules: boolean
    mcp: boolean
    secretsVault: boolean
  }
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
  deployProfile: DeployProfile
  sandboxIsolated: boolean
  sandboxHealthy: boolean
  isolationLevel: IsolationLevel
}

export type ArtifactPayload = {
  id: string
  jobId: string
  mimeType: string
  byteSize: number
  sha256: string
  content: string
  filename?: string | null
  title?: string | null
  kind?: ArtifactKind
  tabId?: string | null
  pageUrl?: string | null
  createdAt?: number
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

export type NotificationCategory =
  | 'job.completed'
  | 'job.failed'
  | 'approval.pending'
  | 'browser.takeover'
  | 'browser.blind_input'
  | 'schedule.triggered'
  | 'schedule.failed'
  | 'schedule.missed'
  | 'device.grant_expiring'
  | 'security.alert'

export type NotificationEvent = {
  id: string
  dedupeKey: string
  category: NotificationCategory
  title: string
  body: string
  jobId?: string | null
  requiresAction?: boolean
  createdAt: number
}

export type StreamEventPayload =
  | { type: 'ready'; data: { lastEventId: number; bootId?: string } }
  | { type: 'resync'; data: { lastEventId: number; bootId?: string } }
  | { type: 'job.created'; data: Job }
  | { type: 'job.delta'; data: { jobId: string; delta: string; updatedAt: number } }
  | { type: 'job.thinking'; data: { jobId: string; delta: string; updatedAt: number } }
  | { type: 'job.thinking.sync'; data: { jobId: string; thinking: string; output: string; updatedAt: number } }
  | { type: 'job.output.reset'; data: { jobId: string; updatedAt: number } }
  | { type: 'job.tool'; data: { jobId: string; activity: ToolActivity } }
  | { type: 'job.steered'; data: { jobId: string; note: string; at: number } }
  | { type: 'job.usage'; data: { jobId: string; usage: JobUsage } }
  | { type: 'job.artifact'; data: { jobId: string; artifact: JobMediaArtifact } }
  | { type: 'job.status'; data: { jobId: string; status: JobStatus; waitingReason?: WaitingReason | null; supersededByJobId?: string | null; error: string | null; updatedAt: number } }
  | { type: 'approval.created'; data: PendingApprovalItem }
  | { type: 'approval.decided'; data: { jobId: string; approvalId: string; decision: ApprovalDecision; decidedAt: number } }
  | { type: 'compaction.created'; data: CompactionRecord }
  | { type: 'grants.updated'; data: { count: number } }
  | { type: 'browser.takeover.requested'; data: BrowserTakeoverRequest }
  | { type: 'browser.takeover.resolved'; data: { id: string; jobId: string; status: 'completed' | 'cancelled' | 'timeout' } }
  | { type: 'browser.blind_input.requested'; data: BlindInputRequest }
  | { type: 'browser.blind_input.resolved'; data: { id: string; jobId: string; status: 'filled' | 'cancelled' | 'failed' | 'timeout' } }
  | { type: 'notification'; data: NotificationEvent }
