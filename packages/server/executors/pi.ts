import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import {
  createAgentSession,
  createBashToolDefinition,
  createEditToolDefinition,
  createExtensionRuntime,
  createFindToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type BashOperations,
  type ResourceLoader,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ExecutionMode, MemoryCategory, ProviderRole } from '../../shared/protocol.ts'
import type { OrgPolicy } from '../config.ts'
import type { LlmProxy } from '../llm-proxy.ts'
import { scrubSecrets, type MemoryStore } from '../memory.ts'
import type { ResolvedProvider } from '../provider.ts'
import { createLocalSandboxedBashOperations, createRemoteSandboxBashOperations } from '../sandbox-worker.ts'
import {
  buildContentSummary,
  computeActionHash,
  type ExecutorAdapter,
  type ExecutorHooks,
  type ExecutorRunInput,
} from './types.ts'

export interface PiExtraToolContext {
  jobId: string
  workspaceRoot: string
  dataDir: string
  hooks: ExecutorHooks
  onSideEffect: () => void
  getSecrets: () => string[]
}

export interface PiAdapterConfig {
  dataDir: string
  apiKey?: string
  baseUrl?: string
  model?: string
  executionMode?: ExecutionMode
  sandboxSocket?: string
  llmProxy?: LlmProxy
  getProvider?: () => { id?: string; apiKey: string; baseUrl: string; model: string; executionMode?: ExecutionMode }
  resolveProviders?: (role: ProviderRole, overrideId?: string, opts?: { allowFailover?: boolean }) => ResolvedProvider[]
  getExecutionMode?: () => ExecutionMode
  getAllSecrets?: () => string[]
  extraTools?: (ctx: PiExtraToolContext) => ToolDefinition[] | Promise<ToolDefinition[]>
  compactThresholdBytes?: number
  retryDelaysMs?: number[]
  orgPolicy?: OrgPolicy
  memory?: MemoryStore
  logError?: (entry: Record<string, unknown>) => void
}

// Pi sees a logical cwd. File operations map it strictly onto <dataDir>/workspace.
const cwd = resolve('/workspace')

type ErrorCategory = 'auth' | 'rate_limit' | 'context_overflow' | 'timeout' | 'network' | 'upstream' | 'unknown'

function classifyError(err: unknown): { category: ErrorCategory; retryable: boolean; failoverEligible: boolean; userMessage: string } {
  const msg = err instanceof Error ? err.message : String(err)
  if (/\b(401|403)\b|unauthorized|invalid.?api.?key/i.test(msg)) {
    return { category: 'auth', retryable: false, failoverEligible: true, userMessage: '模型鉴权失败，请检查服务端密钥' }
  }
  if (/\b429\b|rate.?limit|too many requests/i.test(msg)) {
    return { category: 'rate_limit', retryable: true, failoverEligible: true, userMessage: '模型接口触发限流，已重试仍未恢复，请稍后再试' }
  }
  if (/context.?length|maximum context|token.?limit|too long/i.test(msg)) {
    return { category: 'context_overflow', retryable: false, failoverEligible: false, userMessage: '对话上下文过长，请稍后重试或触发压缩' }
  }
  if (/\b(500|502|503|504)\b|bad gateway|service unavailable|overloaded/i.test(msg)) {
    return { category: 'upstream', retryable: true, failoverEligible: true, userMessage: '模型上游服务暂时不可用，已重试仍未恢复' }
  }
  if (/ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|network/i.test(msg)) {
    return { category: 'network', retryable: true, failoverEligible: true, userMessage: '连接模型服务失败，请检查服务端网络与模型地址' }
  }
  if (/timeout|timed out/i.test(msg)) {
    return { category: 'timeout', retryable: true, failoverEligible: true, userMessage: '模型响应超时，请稍后再试' }
  }
  return { category: 'unknown', retryable: false, failoverEligible: false, userMessage: 'Pi 执行失败，请检查模型地址、模型名称和服务状态' }
}

const HIGH_RISK_SHELL_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /(?:^|[;&|(\s])(sudo|su|doas|pkexec)(?:\s|$)/i, reason: '涉及系统提权命令' },
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\s+(\/|\.\.|~|\$HOME)(\s|$|\/)/i, reason: '涉及高危递归删除' },
  { pattern: /\b(mkfs|fdisk|parted|shutdown|reboot|halt|poweroff)\b/i, reason: '涉及系统破坏性操作' },
  { pattern: /\bdd\s+if=/i, reason: '涉及底层块设备读写' },
  { pattern: /(\/\.ssh\b|~\/\.ssh\b|\/\.aws\b|~\/\.aws\b|\/etc\/shadow\b|\/var\/run\/docker\.sock|docker\.sock|LaunchAgents|crontab)/i, reason: '涉及宿主机敏感凭证、容器引擎或持久化目录' },
  { pattern: /(dao\.db|pairing-code|pairing-key|\/api\/approvals|\/api\/pair|\/api\/provider|\/api\/providers|\/api\/sessions|\/api\/secrets)/i, reason: '涉及 Dao 控制面数据或管理接口' },
]

export function assessShellCommand(command: string, dataDir: string): { risky: boolean; reason: string | null } {
  for (const rule of HIGH_RISK_SHELL_PATTERNS) {
    if (rule.pattern.test(command)) return { risky: true, reason: rule.reason }
  }
  if (dataDir && command.includes(dataDir)) {
    return { risky: true, reason: '涉及 Dao 服务端数据目录路径' }
  }
  return { risky: false, reason: null }
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___DOUBLE_STAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/___DOUBLE_STAR___/g, '.*')
  return new RegExp(`^${escaped}$`)
}

function walkWorkspaceFiles(root: string, baseRel = '', limit = 500, out: string[] = []): string[] {
  if (out.length >= limit) return out
  const dir = baseRel ? join(root, baseRel) : root
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (out.length >= limit) break
    if (name.startsWith('.')) continue
    const full = join(dir, name)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink()) continue
    const rel = baseRel ? `${baseRel}/${name}` : name
    if (stat.isDirectory()) {
      walkWorkspaceFiles(root, rel, limit, out)
    } else if (stat.isFile() && stat.nlink === 1) {
      out.push(rel)
    }
  }
  return out
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function formatToolSummary(toolName: string, args: unknown): string {
  if (!args || typeof args !== 'object') return toolName
  const obj = args as Record<string, unknown>
  if (toolName === 'bash' && typeof obj.command === 'string') {
    const cmd = obj.command.replace(/\s+/g, ' ').trim()
    return cmd.length > 90 ? cmd.slice(0, 90) + '…' : cmd
  }
  if (toolName === 'sub_run' && typeof obj.task === 'string') {
    const task = obj.task.replace(/\s+/g, ' ').trim()
    return task.length > 70 ? task.slice(0, 70) + '…' : task
  }
  if (toolName.startsWith('memory_')) {
    if (typeof obj.query === 'string') return obj.query.slice(0, 60)
    if (typeof obj.slug === 'string') return obj.slug.slice(0, 60)
  }
  if (typeof obj.path === 'string') return obj.path
  if (typeof obj.url === 'string') return obj.url.slice(0, 80)
  if (typeof obj.pattern === 'string') return obj.pattern
  return toolName
}

const FILE_TOOLS = new Set(['read', 'ls', 'find', 'grep', 'edit', 'write', 'deliver_file'])

function mimeFromFilename(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown; charset=utf-8'
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  if (lower.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.zip')) return 'application/zip'
  if (lower.endsWith('.csv')) return 'text/csv; charset=utf-8'
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8'
  return 'text/plain; charset=utf-8'
}

function workspaceTools(options: {
  root: string
  dataDir: string
  jobId: string
  mode: ExecutionMode
  sandboxSocket?: string
  hooks: ExecutorHooks
  orgPolicy?: OrgPolicy
  getSecrets: () => string[]
  onSideEffect: () => void
  readOnly?: boolean
}): ToolDefinition[] {
  const { root, dataDir, jobId, mode, sandboxSocket, hooks, orgPolicy, getSecrets, onSideEffect, readOnly } = options
  const maxFileBytes = orgPolicy?.maxFileBytes ?? 2 * 1024 * 1024
  const blockedPrefixes = (orgPolicy?.blockedPathPrefixes ?? []).map(p => p.replace(/^\/+|\/+$/g, ''))
  const deniedKinds = new Set(orgPolicy?.denyActionKinds ?? [])
  const requireWriteApproval = mode === 'confirm-writes' || !!orgPolicy?.requireWriteApproval
  mkdirSync(root, { recursive: true, mode: 0o700 })

  function inspectPath(logicalPath: string, allowRootDir = false) {
    hooks.signal.throwIfAborted()
    const resolvedLogical = resolve(cwd, logicalPath)
    if (allowRootDir && resolvedLogical === cwd) {
      return { name: '', file: root, version: lstatSync(root, { throwIfNoEntry: false })?.ctimeMs, isDir: true }
    }
    const name = relative(cwd, resolvedLogical)
    const parts = name.split(sep)
    if (!resolvedLogical.startsWith(cwd + sep) || parts.some(p => p.startsWith('.') || /[:\p{Cc}]/u.test(p))) {
      throw new Error('仅可访问工作区内的非隐藏文件')
    }
    const posixName = parts.join('/')
    if (blockedPrefixes.some(prefix => posixName === prefix || posixName.startsWith(prefix + '/'))) {
      throw new Error('组织策略禁止访问该路径')
    }
    let file = root
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      const dir = lstatSync(file, { throwIfNoEntry: false })
      if (dir && !dir.isDirectory()) throw new Error('工作区禁止链接或特殊文件')
      file = join(file, part)
    }
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && stat.isSymbolicLink()) throw new Error('工作区禁止链接或特殊文件')
    if (stat && stat.isFile()) {
      if (stat.nlink !== 1) throw new Error('工作区禁止链接或特殊文件')
      if (stat.size > maxFileBytes) throw new Error(`文件超过允许上限 (${maxFileBytes} B)`)
    } else if (stat && !stat.isDirectory()) {
      throw new Error('工作区禁止链接或特殊文件')
    }
    return { name: posixName, file, version: stat?.ctimeMs, isDir: !!stat?.isDirectory() }
  }

  function inspectFile(logicalPath: string) {
    const info = inspectPath(logicalPath, false)
    if (info.isDir) throw new Error('目标为目录，不是文件')
    return info
  }

  const read = {
    async access(path: string) {
      hooks.onActivity()
      if (inspectFile(path).version === undefined) throw new Error('找不到文件')
    },
    readFile: (path: string) => {
      hooks.onActivity()
      return readFile(inspectFile(path).file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
    },
  }

  const save = (tool: 'edit' | 'write') => async (path: string, content: string) => {
    hooks.onActivity()
    const kind = tool === 'write' ? 'file.write' as const : 'file.edit' as const
    if (deniedKinds.has(kind)) throw new Error('组织策略禁止该修改动作')
    const { name, file, version } = inspectFile(path)
    const byteSize = Buffer.byteLength(content, 'utf8')
    if (byteSize > maxFileBytes) throw new Error(`文件超过允许上限 (${maxFileBytes} B)`)

    if (requireWriteApproval) {
      const approved = await hooks.approve({
        kind,
        title: `${tool === 'write' ? '写入' : '编辑'}文件 ${name}`,
        target: name,
        summary: buildContentSummary(content),
        artifactContent: content,
        artifactMimeType: 'text/plain; charset=utf-8',
        actionHash: computeActionHash({ kind, target: name, content }),
      })
      hooks.onActivity()
      if (!approved) throw new Error('用户拒绝本次修改，请勿重试')
      if (inspectFile(path).version !== version) throw new Error('审批期间文件已更改')
    }

    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, content, {
      flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      mode: 0o600,
    })
    onSideEffect()
    hooks.onCheckpoint(`${new Date().toISOString()} 已${tool === 'write' ? '写入' : '编辑'} ${name} (${byteSize} B)`)
  }

  const lsOps = {
    exists(logicalPath: string) {
      hooks.onActivity()
      try {
        return inspectPath(logicalPath, true).version !== undefined
      } catch {
        return false
      }
    },
    stat(logicalPath: string) {
      const info = inspectPath(logicalPath, true)
      if (info.version === undefined) throw new Error('找不到路径')
      return { isDirectory: () => info.isDir }
    },
    readdir(logicalPath: string) {
      hooks.onActivity()
      const info = inspectPath(logicalPath, true)
      if (!info.isDir) throw new Error('目标不是目录')
      return readdirSync(info.file).filter(name => !name.startsWith('.')).sort()
    },
  }

  const findOps = {
    exists(logicalPath: string) {
      return lsOps.exists(logicalPath)
    },
    glob(pattern: string, logicalSearchRoot: string, opts: { ignore: string[]; limit: number }) {
      hooks.onActivity()
      const info = inspectPath(logicalSearchRoot, true)
      if (!info.isDir) return []
      const regex = globToRegExp(pattern)
      const files = walkWorkspaceFiles(info.file, '', Math.max(opts.limit * 2, 500))
      const matched: string[] = []
      for (const rel of files) {
        if (regex.test(rel) || regex.test(rel.split('/').at(-1) || '')) {
          matched.push(rel)
          if (matched.length >= opts.limit) break
        }
      }
      return matched
    },
  }

  const grepTool = defineTool({
    name: 'grep',
    label: 'grep',
    description: 'Search text or regex patterns across non-hidden workspace files.',
    parameters: Type.Object({
      pattern: Type.String({ description: 'Search text or JavaScript regular expression' }),
      path: Type.Optional(Type.String({ description: 'Optional relative path inside /workspace' })),
      ignoreCase: Type.Optional(Type.Boolean({ description: 'Case-insensitive search' })),
      literal: Type.Optional(Type.Boolean({ description: 'Treat pattern as literal text' })),
      limit: Type.Optional(Type.Number({ description: 'Maximum matching lines (default 50)' })),
    }),
    async execute(_toolCallId, params) {
      hooks.onActivity()
      const searchTarget = inspectPath(params.path ?? cwd, true)
      const limit = Math.max(1, Math.min(200, params.limit ?? 50))
      const flags = params.ignoreCase ? 'i' : ''
      const regex = params.literal
        ? new RegExp(params.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)
        : new RegExp(params.pattern, flags)

      const files = searchTarget.isDir
        ? walkWorkspaceFiles(searchTarget.file, '', 500).map(rel => ({
          rel: searchTarget.name ? `${searchTarget.name}/${rel}` : rel,
          abs: join(searchTarget.file, rel),
        }))
        : [{ rel: searchTarget.name, abs: searchTarget.file }]

      const matches: string[] = []
      for (const f of files) {
        if (matches.length >= limit) break
        const stat = lstatSync(f.abs, { throwIfNoEntry: false })
        if (!stat || !stat.isFile() || stat.size > maxFileBytes) continue
        try {
          const text = await readFile(f.abs, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW })
          const lines = text.split('\n')
          for (let i = 0; i < lines.length && matches.length < limit; i++) {
            if (regex.test(lines[i]!)) {
              matches.push(`${f.rel}:${i + 1}: ${lines[i]!.slice(0, 240)}`)
            }
          }
        } catch { /* skip unreadable file */ }
      }
      const out = matches.length ? matches.join('\n') : '未找到匹配内容'
      return { content: [{ type: 'text', text: out }], details: undefined }
    },
  })

  const baseBashOps: BashOperations = sandboxSocket
    ? createRemoteSandboxBashOperations({ socketPath: sandboxSocket, jobId, getSecrets })
    : createLocalSandboxedBashOperations({ workspaceRoot: root, jobId, getSecrets })

  const gatedBashOps: BashOperations = {
    async exec(command, logicalCwd, execOpts) {
      hooks.onActivity()
      if (deniedKinds.has('shell.exec')) {
        throw new Error('组织策略禁止执行 Shell 命令')
      }
      const risk = assessShellCommand(command, dataDir)
      if (requireWriteApproval || risk.risky) {
        const reasonPrefix = risk.risky && risk.reason ? `高风险拦截（${risk.reason}）· ` : ''
        const approved = await hooks.approve({
          kind: 'shell.exec',
          title: `${reasonPrefix}执行命令`,
          target: command.replace(/\s+/g, ' ').trim().slice(0, 120),
          summary: risk.reason
            ? `命中安全策略：${risk.reason}。请确认命令内容后再放行。`
            : `在工作区执行 Shell 命令（长度 ${command.length} 字符）`,
          artifactContent: command,
          artifactMimeType: 'text/plain; charset=utf-8',
          actionHash: computeActionHash({ kind: 'shell.exec', target: 'bash', content: command }),
        })
        hooks.onActivity()
        if (!approved) throw new Error('用户拒绝执行该命令，请勿重试')
      }
      onSideEffect()
      const res = await baseBashOps.exec(command, logicalCwd, execOpts)
      hooks.onActivity()
      return res
    },
  }

  const toolsList: ToolDefinition[] = [
    defineTool(createReadToolDefinition(cwd, { operations: read })),
    defineTool(createLsToolDefinition(cwd, { operations: lsOps })),
    defineTool(createFindToolDefinition(cwd, { operations: findOps })),
    grepTool,
  ]

  const deliverFileTool = defineTool({
    name: 'deliver_file',
    label: 'deliver_file',
    description: 'Package a generated workspace file (Markdown, PDF, DOCX, XLSX, PNG/JPEG/WEBP, ZIP, CSV, JSON, or text up to 15 MB) as an official deliverable card in the conversation so the user can preview and download it from Web or Desktop.',
    parameters: Type.Object({
      path: Type.String({ description: 'Relative path inside /workspace to deliver, e.g. report.md or exports/summary.pdf' }),
      title: Type.Optional(Type.String({ description: 'Optional human-friendly title for the deliverable card' })),
    }),
    async execute(_id, params) {
      hooks.onActivity()
      const target = inspectPath(params.path)
      const stat = lstatSync(target.file, { throwIfNoEntry: false })
      if (!stat || !stat.isFile()) throw new Error('待交付的文件不存在')
      const maxDeliverBytes = 15 * 1024 * 1024
      if (stat.size > maxDeliverBytes) throw new Error('单个交付物不能超过 15 MB')
      const rawBuf = await readFile(target.file)
      const filename = target.name.split(sep).at(-1) || 'deliverable.txt'
      const mimeType = mimeFromFilename(filename)
      const isText = mimeType.startsWith('text/') || mimeType.startsWith('application/json')
      const content = isText
        ? scrubSecrets(rawBuf.toString('utf8'), getSecrets())
        : `data:${mimeType};base64,${rawBuf.toString('base64')}`
      const artifactId = hooks.onSaveArtifact?.({
        content,
        mimeType,
        filename,
        title: params.title?.trim() || filename,
        kind: 'deliverable',
      })
      if (!artifactId) throw new Error('当前执行上下文不支持保存交付物')
      return {
        content: [{
          type: 'text',
          text: `已将 ${target.name} 打包为正式交付物（${filename}，${(stat.size / 1024).toFixed(1)} KB，[deliverable: ${artifactId}]），用户可直接在对话中预览或下载。`,
        }],
        details: undefined,
      }
    },
  })

  if (!readOnly) {
    toolsList.push(
      defineTool(createEditToolDefinition(cwd, { operations: { ...read, writeFile: save('edit') } })),
      defineTool(createWriteToolDefinition(cwd, { operations: { mkdir: async () => {}, writeFile: save('write') } })),
      deliverFileTool,
    )
    if (!deniedKinds.has('shell.exec')) {
      toolsList.push(
        defineTool(createBashToolDefinition(cwd, {
          operations: gatedBashOps,
          exposeSessionEnvironment: false,
        })),
      )
    }
  }

  return toolsList
}

function createMemoryTools(memory: MemoryStore, hooks: ExecutorHooks, readOnly = false): ToolDefinition[] {
  const searchTool = defineTool({
    name: 'memory_search',
    label: 'memory_search',
    description: 'Search long-term structured memories and archived conversation summaries.',
    parameters: Type.Object({
      query: Type.String({ description: 'Keywords to search in long-term memory' }),
      limit: Type.Optional(Type.Number({ description: 'Maximum results (1-10, default 5)' })),
    }),
    async execute(_id, params) {
      hooks.onActivity()
      const hits = memory.searchMemory(params.query, Math.max(1, Math.min(10, params.limit ?? 5)))
      if (!hits.length) {
        return { content: [{ type: 'text', text: '未检索到匹配的长期记忆。' }], details: undefined }
      }
      const text = hits.map(h => `### ${h.slug}\n${h.content}`).join('\n\n')
      return { content: [{ type: 'text', text }], details: undefined }
    },
  })

  if (readOnly) return [searchTool]

  const saveTool = defineTool({
    name: 'memory_save',
    label: 'memory_save',
    description: 'Persist an important user preference, project fact, or decision into long-term memory (secrets are automatically scrubbed).',
    parameters: Type.Object({
      slug: Type.String({ description: 'Short identifier slug, e.g. user-style or project-deploy-target' }),
      content: Type.String({ description: 'Concise factual memory content to store' }),
      category: Type.Optional(Type.Union([
        Type.Literal('user'),
        Type.Literal('project'),
        Type.Literal('decision'),
        Type.Literal('general'),
      ])),
    }),
    async execute(_id, params) {
      hooks.onActivity()
      const saved = memory.saveMemory({
        slug: params.slug,
        content: params.content,
        category: (params.category ?? 'general') as MemoryCategory,
      })
      return {
        content: [{ type: 'text', text: `已保存长期记忆 [${saved.category}] ${saved.slug}` }],
        details: undefined,
      }
    },
  })

  const listTool = defineTool({
    name: 'memory_list',
    label: 'memory_list',
    description: 'List active long-term memory entries.',
    parameters: Type.Object({
      category: Type.Optional(Type.Union([
        Type.Literal('user'),
        Type.Literal('project'),
        Type.Literal('decision'),
        Type.Literal('archive'),
        Type.Literal('general'),
      ])),
      limit: Type.Optional(Type.Number({ description: 'Maximum entries (default 20)' })),
    }),
    async execute(_id, params) {
      hooks.onActivity()
      const items = memory.listMemories(params.category as MemoryCategory | undefined, params.limit ?? 20)
      if (!items.length) return { content: [{ type: 'text', text: '当前无长期记忆条目。' }], details: undefined }
      const text = items.map(m => `- [${m.category}] ${m.slug}: ${m.content.replace(/\s+/g, ' ').slice(0, 120)}`).join('\n')
      return { content: [{ type: 'text', text }], details: undefined }
    },
  })

  const forgetTool = defineTool({
    name: 'memory_forget',
    label: 'memory_forget',
    description: 'Forget (soft-delete) an outdated or inaccurate long-term memory entry by slug.',
    parameters: Type.Object({
      slug: Type.String({ description: 'Slug of the memory entry to forget' }),
    }),
    async execute(_id, params) {
      hooks.onActivity()
      const ok = memory.forgetMemory(params.slug)
      return {
        content: [{ type: 'text', text: ok ? `已遗忘长期记忆 ${params.slug}` : `未找到名为 ${params.slug} 的活跃记忆` }],
        details: undefined,
      }
    },
  })

  return [searchTool, saveTool, listTool, forgetTool]
}

// No local Pi extensions, instructions, MCP configuration or prompt templates.
function resources(appendPrompt: string[], mode: ExecutionMode, isSubRun = false, hasBrowser = false): ResourceLoader {
  const runtime = createExtensionRuntime()
  const browserGuide = hasBrowser
    ? '你已接入云端远程浏览器（browser_open / snapshot / click / fill / press / scroll / wait / tabs / extract / screenshot / browser_request_secret_input / browser_request_takeover）。浏览网页请先 browser_open 再 browser_snapshot 获取 @eN 元素引用操作；遇到登录账号密码/短信验证码时严禁让用户在聊天框发密码，必须调用 browser_request_secret_input 弹出隐私盲填框（输入内容绝不进入上下文）；遇到扫码登录、滑块验证码或复杂人工校验时调用 browser_request_takeover 让用户直接接管远程浏览器。'
    : ''
  const systemPrompt = isSubRun
    ? '你是道（Dao）派生的子任务研究代理（独立临时上下文）。请高效检索、分析并返回结构化精简结论（不超过 800 字），避免冗余过程输出。'
    : `你是道（Dao），用户的自部署个人与企业自主助理。默认中文回复。${
      mode === 'autonomous'
        ? '你在工作区 /workspace 与隔离开发沙箱内拥有充分自主执行权限，可直接使用 ls、find、grep、read、write、edit、bash（可自由安装用户态依赖、编译、测试、运行脚本）、memory_*、web_search/web_fetch 与 sub_run 完成任务；仅涉及不可逆高危/资金/越权操作时才需用户审批。'
        : '你可以在工作区 /workspace 内自由使用 ls、find、grep、read、memory_* 与 sub_run；文件修改和 bash 命令需经用户审批后执行。'
    }${browserGuide}遇到值得跨轮次记住的用户偏好、项目约定或关键决策时，主动使用 memory_save 持久化。尊重用户的拒绝决定，如实报告执行结果。`
  return {
    getExtensions: () => ({ runtime, extensions: [], errors: [] }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => appendPrompt,
    getAppendSystemPromptSources: () => [],
    extendResources() {},
    async reload() {},
  }
}

async function configure(runtime: ModelRuntime, { model, apiKey, baseUrl }: { model: string; apiKey: string; baseUrl: string }) {
  const known = runtime.getModel('deepseek', model)
  const provider = known ? 'deepseek' : 'dao'
  runtime.registerProvider(provider, known ? { baseUrl } : {
    baseUrl, api: 'openai-completions',
    models: [{
      id: model, name: model, input: ['text'], reasoning: false,
      contextWindow: 65536, maxTokens: 8192,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsStore: false, maxTokensField: 'max_tokens' },
    }],
  })
  await runtime.setRuntimeApiKey(provider, apiKey)
  const selected = runtime.getModel(provider, model)
  if (!selected) throw new Error('模型不可用')
  return selected
}

function enforcePathGuard(toolName: string, args: unknown): { block: true; reason: string } | undefined {
  if (!FILE_TOOLS.has(toolName)) return undefined
  const pathArg = args && typeof args === 'object' && 'path' in args ? (args as { path?: unknown }).path : undefined
  if (pathArg === undefined) return undefined
  if (typeof pathArg !== 'string' || /^(~|@)|[:\\]/.test(pathArg)) {
    return { block: true, reason: '仅可访问工作区内的文件' }
  }
  const resolved = resolve(cwd, pathArg)
  const allowRoot = toolName === 'ls' || toolName === 'find' || toolName === 'grep'
  if (resolved !== cwd && !resolved.startsWith(cwd + sep)) {
    return { block: true, reason: '仅可访问工作区内的文件' }
  }
  if (!allowRoot && resolved === cwd) {
    return { block: true, reason: '请指定工作区内的具体文件路径' }
  }
  return undefined
}

export function createPiAdapter(config: PiAdapterConfig): ExecutorAdapter {
  const retryDelays = config.retryDelaysMs ?? [2000, 5000, 10000]
  const compactThreshold = config.compactThresholdBytes ?? 180 * 1024
  const logError = config.logError ?? (entry => {
    process.stderr.write(`[dao:pi] ${JSON.stringify(entry)}\n`)
  })

  function resolveMode(): ExecutionMode {
    if (config.orgPolicy?.requireWriteApproval) return 'confirm-writes'
    if (config.getExecutionMode) return config.getExecutionMode()
    const legacy = config.getProvider?.()
    return legacy?.executionMode ?? config.executionMode ?? 'autonomous'
  }

  function resolveCandidates(role: ProviderRole, overrideId?: string, opts?: { allowFailover?: boolean }): ResolvedProvider[] {
    if (config.resolveProviders) {
      return config.resolveProviders(role, overrideId, opts)
    }
    const p = config.getProvider
      ? config.getProvider()
      : {
          id: 'default',
          apiKey: config.apiKey ?? '',
          baseUrl: config.baseUrl ?? 'https://api.deepseek.com',
          model: config.model ?? 'deepseek-flash',
        }
    if (!p.apiKey) return []
    return [{
      id: p.id ?? 'default',
      name: p.model,
      apiKey: p.apiKey,
      baseUrl: p.baseUrl,
      model: p.model,
      roles: ['primary', 'fast', 'vision'],
      locality: 'external',
      priority: 0,
    }]
  }

  function collectSecrets(extra: string[] = []): string[] {
    const out = new Set<string>(extra.filter(Boolean))
    out.add(config.dataDir)
    for (const s of config.getAllSecrets?.() ?? []) {
      if (s) out.add(s)
    }
    return Array.from(out)
  }

  function createSubRunTool(options: {
    workspaceRoot: string
    sessionsDir: string
    jobId: string
    mode: ExecutionMode
    hooks: ExecutorHooks
    onSideEffect: () => void
  }): ToolDefinition {
    return defineTool({
      name: 'sub_run',
      label: 'sub_run',
      description: 'Run a focused read-only research or analysis subtask in an isolated ephemeral context window. Full raw output is saved to artifacts and only a concise summary returns to the main conversation.',
      parameters: Type.Object({
        task: Type.String({ description: 'Concrete research, inspection, or summarization task for the sub-agent' }),
        context: Type.Optional(Type.String({ description: 'Optional brief context or file hints' })),
        role: Type.Optional(Type.Union([Type.Literal('fast'), Type.Literal('primary')])),
      }),
      async execute(_toolCallId, params) {
        options.hooks.onActivity()
        const role: ProviderRole = params.role ?? 'fast'
        const candidate = resolveCandidates(role)[0] ?? resolveCandidates('primary')[0]
        if (!candidate) throw new Error('未找到可用的子任务模型')

        const lease = config.llmProxy
          ? await config.llmProxy.issueLease({ baseUrl: candidate.baseUrl, apiKey: candidate.apiKey })
          : null
        const runtimeCfg = lease
          ? { model: candidate.model, baseUrl: lease.baseUrl, apiKey: lease.token }
          : { model: candidate.model, baseUrl: candidate.baseUrl, apiKey: candidate.apiKey }

        const subRuntime = await ModelRuntime.create({
          modelsPath: null, credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
        })
        let outputText = ''
        try {
          const subTools: ToolDefinition[] = [
            ...workspaceTools({
              root: options.workspaceRoot,
              dataDir: config.dataDir,
              jobId: options.jobId,
              mode: options.mode,
              sandboxSocket: config.sandboxSocket,
              hooks: options.hooks,
              orgPolicy: config.orgPolicy,
              getSecrets: () => collectSecrets([candidate.apiKey]),
              onSideEffect: options.onSideEffect,
              readOnly: true,
            }),
            ...(config.memory ? createMemoryTools(config.memory, options.hooks, true) : []),
          ]
          const subToolNames = subTools.map(t => t.name)
          const { session } = await createAgentSession({
            cwd,
            agentDir: options.sessionsDir,
            modelRuntime: subRuntime,
            model: await configure(subRuntime, runtimeCfg),
            sessionManager: SessionManager.inMemory(cwd),
            settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } }),
            resourceLoader: resources([], options.mode, true),
            customTools: subTools,
            tools: subToolNames,
          })
          session.agent.toolExecution = 'sequential'
          session.agent.beforeToolCall = async ({ toolCall, args }) => {
            options.hooks.onActivity()
            if (!subToolNames.includes(toolCall.name)) {
              return { block: true, reason: '子任务禁止调用未授权工具' }
            }
            return enforcePathGuard(toolCall.name, args)
          }
          const abort = () => { void session.abort() }
          options.hooks.signal.addEventListener('abort', abort, { once: true })
          try {
            session.subscribe(event => {
              options.hooks.onActivity()
              if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta') {
                outputText += event.assistantMessageEvent.delta
              }
            })
            const fullPrompt = params.context
              ? `任务：${params.task}\n\n补充上下文：${params.context}`
              : params.task
            await session.prompt(fullPrompt, { expandPromptTemplates: false })
          } finally {
            options.hooks.signal.removeEventListener('abort', abort)
            session.dispose()
          }
        } finally {
          lease?.revoke()
          await subRuntime.dispose()
        }

        const safeOutput = scrubSecrets(outputText.trim() || '（子任务未产生文本输出）', collectSecrets([candidate.apiKey]))
        const artifactId = options.hooks.onSaveArtifact?.({
          content: `# Sub-Run 任务\n\n${params.task}\n\n# 完整结果（模型：${candidate.model}）\n\n${safeOutput}\n`,
          mimeType: 'text/markdown; charset=utf-8',
        })
        const concise = safeOutput.length > 1500
          ? `${safeOutput.slice(0, 1500)}\n…（完整内容已截断，共 ${safeOutput.length} 字）`
          : safeOutput
        const footer = artifactId ? `\n\n[sub_run artifact: ${artifactId} · model: ${candidate.model}]` : ''
        return { content: [{ type: 'text', text: concise + footer }], details: undefined }
      },
    })
  }

  async function runAttempt(
    candidate: ResolvedProvider,
    input: ExecutorRunInput,
    hooks: ExecutorHooks,
    onSideEffect: () => void,
    onTextEmitted: () => void,
    turnStartedAt: number,
  ): Promise<{ inputTokens: number; outputTokens: number }> {
    const { signal } = hooks
    signal.throwIfAborted()
    const mode = resolveMode()

    const dir = resolve(config.dataDir, 'sessions')
    const workspaceRoot = resolve(config.dataDir, 'workspace')
    const main = join(dir, 'main.jsonl')
    const pending = join(dir, 'pending.jsonl')
    mkdirSync(dir, { recursive: true, mode: 0o700 })

    // Pre-compaction flush: summarize & rotate long single-session transcript using fast provider via llmProxy when available
    // so raw provider API keys never leave the control-plane egress proxy.
    if (config.memory) {
      const fastTarget = resolveCandidates('fast')[0] ?? candidate
      const compactLease = fastTarget && config.llmProxy
        ? await config.llmProxy.issueLease({ baseUrl: fastTarget.baseUrl, apiKey: fastTarget.apiKey })
        : null
      try {
        const compacted = await config.memory.compactSessionIfNeeded(main, compactThreshold, {
          llmTarget: fastTarget
            ? {
                baseUrl: compactLease ? compactLease.baseUrl : fastTarget.baseUrl,
                apiKey: compactLease ? compactLease.token : fastTarget.apiKey,
                model: fastTarget.model,
              }
            : null,
        })
        if (compacted) {
          hooks.onCompaction?.(compacted)
        }
      } finally {
        compactLease?.revoke()
      }
    }

    // Out-of-band LLM egress proxy: issue a short-lived dummy lease bound specifically to this provider target.
    const lease = config.llmProxy
      ? await config.llmProxy.issueLease({ baseUrl: candidate.baseUrl, apiKey: candidate.apiKey })
      : null
    const runtimeModelCfg = lease
      ? { model: candidate.model, baseUrl: lease.baseUrl, apiKey: lease.token }
      : { model: candidate.model, baseUrl: candidate.baseUrl, apiKey: candidate.apiKey }

    const modelRuntime = await ModelRuntime.create({
      modelsPath: null, credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    })
    try {
      rmSync(pending, { force: true })
      if (existsSync(main)) copyFileSync(main, pending)
      const getSecrets = () => collectSecrets([candidate.apiKey])
      const customTools: ToolDefinition[] = [
        ...workspaceTools({
          root: workspaceRoot,
          dataDir: config.dataDir,
          jobId: input.jobId,
          mode,
          sandboxSocket: config.sandboxSocket,
          hooks,
          orgPolicy: config.orgPolicy,
          getSecrets,
          onSideEffect,
        }),
        ...(config.memory ? createMemoryTools(config.memory, hooks, false) : []),
        createSubRunTool({ workspaceRoot, sessionsDir: dir, jobId: input.jobId, mode, hooks, onSideEffect }),
      ]
      if (config.extraTools) {
        const extras = await config.extraTools({
          jobId: input.jobId,
          workspaceRoot,
          dataDir: config.dataDir,
          hooks,
          onSideEffect,
          getSecrets,
        })
        customTools.push(...extras)
      }
      const tools = customTools.map(tool => tool.name)
      const hasBrowser = tools.includes('browser_open')
      const appendPrompt = config.memory?.buildPromptAppendix() ?? []

      const { session } = await createAgentSession({
        cwd, agentDir: dir, modelRuntime, model: await configure(modelRuntime, runtimeModelCfg),
        sessionManager: SessionManager.open(pending, dir, cwd),
        settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } }),
        resourceLoader: resources(appendPrompt, mode, false, hasBrowser), customTools, tools,
      })
      session.agent.toolExecution = 'sequential'
      session.agent.beforeToolCall = async ({ toolCall, args }) => {
        hooks.onActivity()
        if (!tools.includes(toolCall.name)) {
          return { block: true, reason: '工具未注册，禁止调用' }
        }
        if (toolCall.name === 'bash') {
          const cmd = args && typeof args === 'object' && 'command' in args ? args.command : null
          if (typeof cmd !== 'string' || !cmd.trim()) {
            return { block: true, reason: '命令不能为空' }
          }
          return
        }
        return enforcePathGuard(toolCall.name, args)
      }

      const abort = () => { void session.abort() }
      signal.addEventListener('abort', abort, { once: true })
      hooks.onSteerReady?.(async (note: string) => {
        hooks.onActivity()
        await session.steer(note)
      })
      const toolSummaries = new Map<string, string>()
      const beforeMsgCount = session.state.messages.length
      try {
        signal.throwIfAborted()
        session.subscribe(event => {
          hooks.onActivity()
          if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta' && !signal.aborted) {
            onTextEmitted()
            hooks.onText(event.assistantMessageEvent.delta)
          } else if (event.type === 'tool_execution_start' && !signal.aborted) {
            const summary = formatToolSummary(event.toolName, event.args)
            toolSummaries.set(event.toolCallId, summary)
            hooks.onToolEvent?.({
              id: event.toolCallId,
              tool: event.toolName,
              summary,
              status: 'running',
              at: Date.now(),
            })
          } else if (event.type === 'tool_execution_end' && !signal.aborted) {
            const summary = toolSummaries.get(event.toolCallId) ?? event.toolName
            hooks.onToolEvent?.({
              id: event.toolCallId,
              tool: event.toolName,
              summary,
              status: event.isError ? 'error' : 'done',
              at: Date.now(),
            })
          }
        })
        await session.prompt(input.prompt, { expandPromptTemplates: false })
        signal.throwIfAborted()

        const newMessages = session.state.messages.slice(beforeMsgCount)
        let inputTokens = 0
        let outputTokens = 0
        for (const msg of newMessages) {
          if (msg.role === 'assistant' && 'usage' in msg && msg.usage) {
            inputTokens += Number(msg.usage.input ?? 0)
            outputTokens += Number(msg.usage.output ?? 0)
          }
        }
        const last = session.state.messages.findLast(message => message.role === 'assistant')
        if (last?.stopReason !== 'stop') throw new Error(last?.errorMessage || '模型未正常结束回复')

        hooks.onUsage?.({
          providerId: candidate.id,
          model: candidate.model,
          inputTokens,
          outputTokens,
          durationMs: Math.max(0, Date.now() - turnStartedAt),
        })
        renameSync(pending, main)
        config.memory?.clearPendingCheckpoints()
        return { inputTokens, outputTokens }
      } finally {
        hooks.onSteerReady?.(null)
        signal.removeEventListener('abort', abort)
        session.dispose()
      }
    } finally {
      lease?.revoke()
      await modelRuntime.dispose()
      rmSync(pending, { force: true })
    }
  }

  return {
    id: 'pi',
    displayName: 'Pi',
    async run(input, hooks) {
      const startedAt = Date.now()
      const candidates = resolveCandidates('primary', input.providerId, { allowFailover: input.allowFailover })
      if (!candidates.length) throw new Error('请在服务端配置模型密钥')

      let hadSideEffect = false
      let totalAttempt = 0
      let lastErrorMessage = 'Pi 执行失败，请检查模型地址、模型名称和服务状态'

      for (let idx = 0; idx < candidates.length; idx++) {
        const candidate = candidates[idx]!
        let attempt = 0
        while (true) {
          totalAttempt++
          const attemptStart = Date.now()
          let emittedTextInAttempt = false
          try {
            const tokens = await runAttempt(
              candidate,
              input,
              hooks,
              () => { hadSideEffect = true },
              () => { emittedTextInAttempt = true },
              startedAt,
            )
            hooks.onAttempt?.({
              attempt: totalAttempt,
              providerId: candidate.id,
              model: candidate.model,
              status: 'ok',
              errorCategory: null,
              errorDetail: null,
              inputTokens: tokens.inputTokens,
              outputTokens: tokens.outputTokens,
              durationMs: Math.max(0, Date.now() - attemptStart),
              createdAt: Date.now(),
            })
            return
          } catch (err) {
            hooks.signal.throwIfAborted()
            const classified = classifyError(err)
            lastErrorMessage = classified.userMessage
            const safeDetail = scrubSecrets(err instanceof Error ? err.message : String(err), collectSecrets([candidate.apiKey])).slice(0, 240)
            hooks.onAttempt?.({
              attempt: totalAttempt,
              providerId: candidate.id,
              model: candidate.model,
              status: 'failed',
              errorCategory: classified.category,
              errorDetail: safeDetail,
              inputTokens: 0,
              outputTokens: 0,
              durationMs: Math.max(0, Date.now() - attemptStart),
              createdAt: Date.now(),
            })
            logError({
              jobId: input.jobId,
              providerId: candidate.id,
              model: candidate.model,
              attempt: attempt + 1,
              category: classified.category,
              hadSideEffect,
              elapsedMs: Date.now() - startedAt,
              detail: safeDetail,
            })

            // Never blindly retry a turn that already committed side effects to /workspace.
            if (classified.retryable && !hadSideEffect && attempt < retryDelays.length) {
              if (emittedTextInAttempt) hooks.onOutputReset?.()
              const delay = retryDelays[attempt++]!
              hooks.onActivity()
              await sleepAbortable(delay, hooks.signal)
              continue
            }

            // Priority failover to next enabled provider when no side effect occurred yet.
            const nextCandidate = candidates[idx + 1]
            if (classified.failoverEligible && !hadSideEffect && nextCandidate) {
              if (emittedTextInAttempt) hooks.onOutputReset?.()
              hooks.onToolEvent?.({
                id: `failover-${idx + 1}`,
                tool: 'provider.failover',
                summary: `${candidate.model} 不可用，自动切换至 ${nextCandidate.model}`,
                status: 'done',
                at: Date.now(),
              })
              break
            }

            throw new Error(classified.userMessage)
          }
        }
      }
      throw new Error(lastErrorMessage)
    },
  }
}
