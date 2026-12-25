import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import type { ActionKind } from '../shared/protocol.ts'

const orgPolicySchema = z.object({
  maxFileBytes: z.number().int().positive().max(2 * 1024 * 1024).optional(),
  blockedPathPrefixes: z.array(z.string().min(1)).optional(),
  denyActionKinds: z.array(z.enum(['file.write', 'file.edit', 'shell.exec', 'http.request', 'mcp.call', 'browser.action'])).optional(),
}).strict()

export interface OrgPolicy {
  maxFileBytes: number
  blockedPathPrefixes: string[]
  denyActionKinds: ActionKind[]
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
    denyActionKinds: ['shell.exec', 'http.request', 'mcp.call', 'browser.action'],
  }
  if (!path) return defaults
  const resolved = resolve(path)
  if (!existsSync(resolved)) throw new Error(`组织策略文件不存在: ${resolved}`)
  const parsed = orgPolicySchema.parse(JSON.parse(readFileSync(resolved, 'utf8')))
  return {
    // Enterprise policy can only tighten, never loosen Phase 1 baselines.
    maxFileBytes: Math.min(defaults.maxFileBytes, parsed.maxFileBytes ?? defaults.maxFileBytes),
    blockedPathPrefixes: parsed.blockedPathPrefixes ?? [],
    denyActionKinds: Array.from(new Set([...defaults.denyActionKinds, ...(parsed.denyActionKinds ?? [])])),
  }
}

export function configuration(env: NodeJS.ProcessEnv) {
  const socket = env.DAO_SOCKET || undefined
  const port = Number(env.DAO_PORT || 5370)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DAO_PORT 无效')
  const origin = new URL(socket ? env.DAO_ORIGIN || '' : `http://127.0.0.1:${port}`)
  if (socket && (!isAbsolute(socket) || !['http:', 'https:'].includes(origin.protocol) || origin.origin !== env.DAO_ORIGIN)) {
    throw new Error('私网模式需要绝对路径 DAO_SOCKET 和完整来源 DAO_ORIGIN')
  }
  const dataDir = resolve(env.DAO_HOME || '.dao')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const ownerLogin = (env.DAO_OWNER_LOGIN || 'owner@dao.invalid').trim()
  if (!ownerLogin) throw new Error('DAO_OWNER_LOGIN 不能为空')

  return {
    dataDir,
    socket,
    origin,
    port,
    ownerLogin,
    providerLocked: env.DAO_LOCK_PROVIDER === '1' || env.DAO_LOCK_PROVIDER === 'true',
    apiKey: env.DEEPSEEK_API_KEY?.trim() || '',
    model: env.DAO_MODEL || 'deepseek-flash',
    baseUrl: env.DAO_BASE_URL || 'https://api.deepseek.com',
    silenceTimeoutMs: positiveInt(env.DAO_SILENCE_TIMEOUT_MS, 90_000, 'DAO_SILENCE_TIMEOUT_MS'),
    approvalTtlMs: positiveInt(env.DAO_APPROVAL_TTL_MS, 24 * 60 * 60 * 1000, 'DAO_APPROVAL_TTL_MS'),
    shutdownGraceMs: positiveInt(env.DAO_SHUTDOWN_GRACE_MS, 5_000, 'DAO_SHUTDOWN_GRACE_MS'),
    maxSsePerSession: positiveInt(env.DAO_MAX_SSE_PER_SESSION, 5, 'DAO_MAX_SSE_PER_SESSION'),
    compactThresholdBytes: positiveInt(env.DAO_COMPACT_THRESHOLD_BYTES, 180 * 1024, 'DAO_COMPACT_THRESHOLD_BYTES'),
    retryDelaysMs: [2000, 5000, 10000],
    orgPolicy: loadOrgPolicy(env.DAO_ORG_POLICY_PATH),
  }
}

export type Config = ReturnType<typeof configuration>
