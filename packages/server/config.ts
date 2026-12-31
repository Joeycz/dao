import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import type { ActionKind, DeployProfile, ExecutionMode } from '../shared/protocol.ts'

const orgPolicySchema = z.object({
  maxFileBytes: z.number().int().positive().max(2 * 1024 * 1024).optional(),
  blockedPathPrefixes: z.array(z.string().min(1)).optional(),
  denyActionKinds: z.array(z.enum(['file.write', 'file.edit', 'shell.exec', 'http.request', 'mcp.call', 'connector.action', 'browser.action', 'computer.action'])).optional(),
  requireWriteApproval: z.boolean().optional(),
}).strict()

export interface OrgPolicy {
  maxFileBytes: number
  blockedPathPrefixes: string[]
  denyActionKinds: ActionKind[]
  requireWriteApproval: boolean
}

function positiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) throw new Error(`${name} 必须为正整数`)
  return n
}

function loadOrgPolicy(path?: string): OrgPolicy {
  const defaults: OrgPolicy = {
    maxFileBytes: 2 * 1024 * 1024,
    blockedPathPrefixes: [],
    denyActionKinds: [],
    requireWriteApproval: false,
  }
  if (!path) return defaults
  const resolved = resolve(path)
  if (!existsSync(resolved)) throw new Error(`组织策略文件不存在: ${resolved}`)
  const parsed = orgPolicySchema.parse(JSON.parse(readFileSync(resolved, 'utf8')))
  return {
    // Enterprise policy can only tighten, never loosen baselines.
    maxFileBytes: Math.min(defaults.maxFileBytes, parsed.maxFileBytes ?? defaults.maxFileBytes),
    blockedPathPrefixes: parsed.blockedPathPrefixes ?? [],
    denyActionKinds: Array.from(new Set([...defaults.denyActionKinds, ...(parsed.denyActionKinds ?? [])])),
    requireWriteApproval: parsed.requireWriteApproval ?? false,
  }
}

export function configuration(env: NodeJS.ProcessEnv, argv: string[] = []) {
  const socket = env.DAO_SOCKET || undefined
  const sandboxSocket = env.DAO_SANDBOX_SOCKET || undefined
  if (sandboxSocket && !isAbsolute(sandboxSocket)) {
    throw new Error('DAO_SANDBOX_SOCKET 必须为绝对路径')
  }
  const rawProfile = env.DAO_DEPLOY_PROFILE?.trim()
  let deployProfile: DeployProfile
  if (rawProfile) {
    if (rawProfile !== 'native-local' && rawProfile !== 'docker-local' && rawProfile !== 'private-mesh') {
      throw new Error('DAO_DEPLOY_PROFILE 必须为 native-local、docker-local 或 private-mesh')
    }
    deployProfile = rawProfile
  } else if (socket) {
    deployProfile = 'private-mesh'
  } else if (env.DAO_CONTAINER === '1' || env.DAO_CONTAINER === 'true' || argv.includes('--container')) {
    deployProfile = 'docker-local'
  } else {
    deployProfile = 'native-local'
  }
  if (deployProfile === 'private-mesh' && !socket) {
    throw new Error('private-mesh 部署模式必须配置绝对路径 DAO_SOCKET')
  }

  const port = Number(env.DAO_PORT || 5370)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DAO_PORT 无效')
  const rawOrigin = env.DAO_ORIGIN?.trim()
  const origin = new URL(socket ? (rawOrigin || '') : (rawOrigin || `http://127.0.0.1:${port}`))
  if (socket && (!isAbsolute(socket) || !['http:', 'https:'].includes(origin.protocol) || origin.origin !== rawOrigin)) {
    throw new Error('私网模式需要绝对路径 DAO_SOCKET 和完整来源 DAO_ORIGIN')
  }
  if (!socket && rawOrigin && (!['http:', 'https:'].includes(origin.protocol) || origin.origin !== rawOrigin)) {
    throw new Error('DAO_ORIGIN 必须为完整的 http:// 或 https:// 来源地址')
  }
  const dataDir = resolve(env.DAO_HOME || '.dao')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const ownerLogin = (env.DAO_OWNER_LOGIN || 'owner@dao.invalid').trim()
  if (!ownerLogin) throw new Error('DAO_OWNER_LOGIN 不能为空')

  const orgPolicy = loadOrgPolicy(env.DAO_ORG_POLICY_PATH)
  // Native local installs without an isolated container sandbox default to confirm-writes so fresh installs
  // never silently run unconfirmed host shell commands. Container-sandboxed deployments default to autonomous.
  const defaultMode: ExecutionMode = sandboxSocket ? 'autonomous' : 'confirm-writes'
  const rawMode = (env.DAO_EXECUTION_MODE || defaultMode).trim()
  if (rawMode !== 'autonomous' && rawMode !== 'confirm-writes') {
    throw new Error('DAO_EXECUTION_MODE 必须为 autonomous 或 confirm-writes')
  }
  const executionMode: ExecutionMode = orgPolicy.requireWriteApproval ? 'confirm-writes' : rawMode

  // Kernel PID caller verification is only meaningful in shared-PID native-local deployments;
  // docker-local relies on control-plane network isolation (workstation runs on worker-net only, never host-net,
  // and dao:5370 actively blocks internal worker-net peers by resolved IP + subnet plus Host/Origin/session checks);
  // private-mesh relies on the trusted Unix socket + mesh identity header.
  const localCallerGuard = deployProfile === 'native-local' && env.DAO_LOCAL_CALLERS !== 'off' && env.DAO_LOCAL_CALLERS !== '0'
  // Inside Docker containers, spawning arbitrary Stdio MCP binaries inside the control plane would expose /data/dao.db;
  // disable Stdio MCP in container profiles by default unless explicitly opted in via DAO_ALLOW_STDIO_MCP=1.
  const allowControlPlaneStdioMcp = deployProfile === 'native-local'
    ? env.DAO_ALLOW_STDIO_MCP !== '0' && env.DAO_ALLOW_STDIO_MCP !== 'false'
    : env.DAO_ALLOW_STDIO_MCP === '1' || env.DAO_ALLOW_STDIO_MCP === 'true'

  const maxConcurrentJobs = Math.min(16, positiveInt(env.DAO_MAX_CONCURRENT_JOBS, 4, 'DAO_MAX_CONCURRENT_JOBS'))
  const maxConcurrentUserJobs = Math.min(maxConcurrentJobs, positiveInt(env.DAO_MAX_CONCURRENT_USER_JOBS, 3, 'DAO_MAX_CONCURRENT_USER_JOBS'))
  const rawScheduleCap = positiveInt(env.DAO_MAX_CONCURRENT_SCHEDULE_JOBS, 2, 'DAO_MAX_CONCURRENT_SCHEDULE_JOBS')
  const maxConcurrentScheduleJobs = maxConcurrentJobs >= 2
    ? Math.min(maxConcurrentJobs - 1, rawScheduleCap)
    : 1

  return {
    dataDir,
    socket,
    sandboxSocket,
    deployProfile,
    origin,
    port,
    ownerLogin,
    executionMode,
    localCallerGuard,
    allowControlPlaneStdioMcp,
    maxConcurrentJobs,
    maxConcurrentUserJobs,
    maxConcurrentScheduleJobs,
    providerLocked: env.DAO_LOCK_PROVIDER === '1' || env.DAO_LOCK_PROVIDER === 'true',
    apiKey: env.DEEPSEEK_API_KEY?.trim() || '',
    model: env.DAO_MODEL || 'deepseek-flash',
    baseUrl: env.DAO_BASE_URL || 'https://api.deepseek.com',
    apiProtocol: (env.DAO_API_PROTOCOL?.trim() === 'anthropic-messages' ? 'anthropic-messages' : 'openai-completions') as 'openai-completions' | 'anthropic-messages',
    silenceTimeoutMs: positiveInt(env.DAO_SILENCE_TIMEOUT_MS, 90_000, 'DAO_SILENCE_TIMEOUT_MS'),
    approvalTtlMs: positiveInt(env.DAO_APPROVAL_TTL_MS, 24 * 60 * 60 * 1000, 'DAO_APPROVAL_TTL_MS'),
    takeoverTimeoutMs: positiveInt(env.DAO_TAKEOVER_TIMEOUT_MS, 15 * 60 * 1000, 'DAO_TAKEOVER_TIMEOUT_MS'),
    blindInputTimeoutMs: positiveInt(env.DAO_BLIND_INPUT_TIMEOUT_MS, 10 * 60 * 1000, 'DAO_BLIND_INPUT_TIMEOUT_MS'),
    shutdownGraceMs: positiveInt(env.DAO_SHUTDOWN_GRACE_MS, 5_000, 'DAO_SHUTDOWN_GRACE_MS'),
    maxSsePerSession: positiveInt(env.DAO_MAX_SSE_PER_SESSION, 5, 'DAO_MAX_SSE_PER_SESSION'),
    // Disabled by default so Pi SDK's token-based autoCompaction owns session continuity without
    // wiping main.jsonl after a single image or heavy turn; still honors explicit legacy overrides.
    compactThresholdBytes: env.DAO_COMPACT_THRESHOLD_BYTES?.trim()
      ? positiveInt(env.DAO_COMPACT_THRESHOLD_BYTES, 180 * 1024, 'DAO_COMPACT_THRESHOLD_BYTES')
      : undefined,
    // Physical safety cap for append-only main.jsonl: trims pre-compaction dead entries and older
    // base64 image payloads once exceeded, preserving active context & Prompt Cache continuity.
    maxSessionFileBytes: positiveInt(env.DAO_MAX_SESSION_FILE_BYTES, 8 * 1024 * 1024, 'DAO_MAX_SESSION_FILE_BYTES'),
    maxScheduledToolRounds: positiveInt(env.DAO_MAX_SCHEDULED_TOOL_ROUNDS, 100, 'DAO_MAX_SCHEDULED_TOOL_ROUNDS'),
    maxUploadBytes: positiveInt(env.DAO_MAX_UPLOAD_BYTES, 25 * 1024 * 1024, 'DAO_MAX_UPLOAD_BYTES'),
    storageRetention: {
      mediaRetentionDays: positiveInt(env.DAO_MEDIA_RETENTION_DAYS, 14, 'DAO_MEDIA_RETENTION_DAYS'),
      mediaMaxCount: positiveInt(env.DAO_MEDIA_MAX_COUNT, 120, 'DAO_MEDIA_MAX_COUNT'),
      mediaMaxBytes: positiveInt(env.DAO_MEDIA_MAX_BYTES, 64 * 1024 * 1024, 'DAO_MEDIA_MAX_BYTES'),
      sessionArchiveMaxKeep: positiveInt(env.DAO_SESSION_ARCHIVE_MAX_KEEP, 10, 'DAO_SESSION_ARCHIVE_MAX_KEEP'),
    },
    retryDelaysMs: [2000, 5000, 10000],
    searchEndpoint: env.DAO_SEARCH_URL?.trim() || undefined,
    browserWsEndpoint: env.DAO_BROWSER_WS_ENDPOINT?.trim() || undefined,
    browserWorkspaceRoot: env.DAO_BROWSER_WORKSPACE_ROOT?.trim() || undefined,
    browserDownloadDir: env.DAO_BROWSER_DOWNLOAD_DIR?.trim() || undefined,
    browserAutoScrubMode: (() => {
      const raw = (env.DAO_BROWSER_AUTO_SCRUB ?? 'critical').trim().toLowerCase()
      if (raw === '0' || raw === 'false' || raw === 'off') return 'off' as const
      if (raw === '1' || raw === 'true' || raw === 'all') return 'all' as const
      return 'critical' as const
    })(),
    browserAutoScrub: !['0', 'false', 'off'].includes((env.DAO_BROWSER_AUTO_SCRUB ?? 'critical').trim().toLowerCase()),
    sensitiveSites: (env.DAO_SENSITIVE_SITES || '').split(',').map(s => s.trim()).filter(Boolean),
    orgPolicy,
  }
}

export type Config = ReturnType<typeof configuration>
