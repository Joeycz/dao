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
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ExecutionMode } from '../../shared/protocol.ts'
import type { OrgPolicy } from '../config.ts'
import type { LlmProxy } from '../llm-proxy.ts'
import { scrubSecrets, type MemoryStore } from '../memory.ts'
import { createLocalSandboxedBashOperations, createRemoteSandboxBashOperations } from '../sandbox-worker.ts'
import {
  buildContentSummary,
  computeActionHash,
  type ExecutorAdapter,
  type ExecutorHooks,
  type ExecutorRunInput,
} from './types.ts'

export interface PiAdapterConfig {
  dataDir: string
  apiKey?: string
  baseUrl?: string
  model?: string
  executionMode?: ExecutionMode
  sandboxSocket?: string
  llmProxy?: LlmProxy
  getProvider?: () => { apiKey: string; baseUrl: string; model: string; executionMode?: ExecutionMode }
  compactThresholdBytes?: number
  retryDelaysMs?: number[]
  orgPolicy?: OrgPolicy
  memory?: MemoryStore
  logError?: (entry: Record<string, unknown>) => void
}

// Pi sees a logical cwd. File operations map it strictly onto <dataDir>/workspace.
const cwd = resolve('/workspace')

type ErrorCategory = 'auth' | 'rate_limit' | 'context_overflow' | 'timeout' | 'network' | 'upstream' | 'unknown'

function classifyError(err: unknown): { category: ErrorCategory; retryable: boolean; userMessage: string } {
  const msg = err instanceof Error ? err.message : String(err)
  if (/\b(401|403)\b|unauthorized|invalid.?api.?key/i.test(msg)) {
    return { category: 'auth', retryable: false, userMessage: '模型鉴权失败，请检查服务端密钥' }
  }
  if (/\b429\b|rate.?limit|too many requests/i.test(msg)) {
    return { category: 'rate_limit', retryable: true, userMessage: '模型接口触发限流，已重试仍未恢复，请稍后再试' }
  }
  if (/context.?length|maximum context|token.?limit|too long/i.test(msg)) {
    return { category: 'context_overflow', retryable: false, userMessage: '对话上下文过长，请稍后重试或触发压缩' }
  }
  if (/\b(500|502|503|504)\b|bad gateway|service unavailable|overloaded/i.test(msg)) {
    return { category: 'upstream', retryable: true, userMessage: '模型上游服务暂时不可用，已重试仍未恢复' }
  }
  if (/ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|network/i.test(msg)) {
    return { category: 'network', retryable: true, userMessage: '连接模型服务失败，请检查服务端网络与模型地址' }
  }
  if (/timeout|timed out/i.test(msg)) {
    return { category: 'timeout', retryable: true, userMessage: '模型响应超时，请稍后再试' }
  }
  return { category: 'unknown', retryable: false, userMessage: 'Pi 执行失败，请检查模型地址、模型名称和服务状态' }
}

const HIGH_RISK_SHELL_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /(?:^|[;&|(\s])(sudo|su|doas|pkexec)(?:\s|$)/i, reason: '涉及系统提权命令' },
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\s+(\/|\.\.|~|\$HOME)(\s|$|\/)/i, reason: '涉及高危递归删除' },
  { pattern: /\b(mkfs|fdisk|parted|shutdown|reboot|halt|poweroff)\b/i, reason: '涉及系统破坏性操作' },
  { pattern: /\bdd\s+if=/i, reason: '涉及底层块设备读写' },
  { pattern: /(\/\.ssh\b|~\/\.ssh\b|\/\.aws\b|~\/\.aws\b|\/etc\/shadow\b|LaunchAgents|crontab)/i, reason: '涉及宿主机敏感凭证或持久化目录' },
  { pattern: /(dao\.db|pairing-code|pairing-key|\/api\/approvals|\/api\/pair|\/api\/provider|\/api\/sessions)/i, reason: '涉及 Dao 控制面数据或管理接口' },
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
  if (typeof obj.path === 'string') return obj.path
  if (typeof obj.pattern === 'string') return obj.pattern
  return toolName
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
}) {
  const { root, dataDir, jobId, mode, sandboxSocket, hooks, orgPolicy, getSecrets, onSideEffect } = options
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

  // Pure Node workspace grep tool (works identically on macOS, Linux, and slim Docker images without ripgrep).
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

  const toolsList = [
    defineTool(createReadToolDefinition(cwd, { operations: read })),
    defineTool(createLsToolDefinition(cwd, { operations: lsOps })),
    defineTool(createFindToolDefinition(cwd, { operations: findOps })),
    grepTool,
    defineTool(createEditToolDefinition(cwd, { operations: { ...read, writeFile: save('edit') } })),
    // Defer directory creation until the actual write.
    defineTool(createWriteToolDefinition(cwd, { operations: { mkdir: async () => {}, writeFile: save('write') } })),
  ]

  if (!deniedKinds.has('shell.exec')) {
    toolsList.push(
      defineTool(createBashToolDefinition(cwd, {
        operations: gatedBashOps,
        exposeSessionEnvironment: false,
      })),
    )
  }

  return toolsList
}

// No local Pi extensions, instructions, MCP configuration or prompt templates.
function resources(appendPrompt: string[], mode: ExecutionMode): ResourceLoader {
  const runtime = createExtensionRuntime()
  const policyNote = mode === 'autonomous'
    ? '你可以在工作区 /workspace 内自主使用 ls、find、grep、read、write、edit 和 bash 完成任务；仅涉及高危或跨边界命令时才需等待用户审批。'
    : '你可以在工作区 /workspace 内自由使用 ls、find、grep、read；文件修改和 bash 命令需经用户审批后执行。'
  return {
    getExtensions: () => ({ runtime, extensions: [], errors: [] }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => `你是道（Dao），用户的自部署个人与企业自主助理。默认中文回复。${policyNote}尊重用户的拒绝决定，如实报告执行结果。`,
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

export function createPiAdapter(config: PiAdapterConfig): ExecutorAdapter {
  const retryDelays = config.retryDelaysMs ?? [2000, 5000, 10000]
  const compactThreshold = config.compactThresholdBytes ?? 180 * 1024
  const logError = config.logError ?? (entry => {
    process.stderr.write(`[dao:pi] ${JSON.stringify(entry)}\n`)
  })

  const resolveProvider = () => {
    const p = config.getProvider
      ? config.getProvider()
      : {
          apiKey: config.apiKey ?? '',
          baseUrl: config.baseUrl ?? 'https://api.deepseek.com',
          model: config.model ?? 'deepseek-flash',
          executionMode: config.executionMode,
        }
    const mode: ExecutionMode = config.orgPolicy?.requireWriteApproval
      ? 'confirm-writes'
      : (p.executionMode ?? config.executionMode ?? 'autonomous')
    return { apiKey: p.apiKey, baseUrl: p.baseUrl, model: p.model, executionMode: mode }
  }

  async function runAttempt(input: ExecutorRunInput, hooks: ExecutorHooks, onSideEffect: () => void): Promise<void> {
    const { signal } = hooks
    signal.throwIfAborted()
    const providerCfg = resolveProvider()
    if (!providerCfg.apiKey) throw new Error('请在服务端配置模型密钥')

    const dir = resolve(config.dataDir, 'sessions')
    const main = join(dir, 'main.jsonl')
    const pending = join(dir, 'pending.jsonl')
    mkdirSync(dir, { recursive: true, mode: 0o700 })

    // Compact long single-session history before starting a new turn.
    config.memory?.compactSessionIfNeeded(main, compactThreshold)

    // When LLM egress proxy is configured, issue a short-lived dummy lease so real API key never enters Pi runtime.
    const lease = config.llmProxy ? await config.llmProxy.issueLease() : null
    const runtimeModelCfg = lease
      ? { model: providerCfg.model, baseUrl: lease.baseUrl, apiKey: lease.token }
      : { model: providerCfg.model, baseUrl: providerCfg.baseUrl, apiKey: providerCfg.apiKey }

    const modelRuntime = await ModelRuntime.create({
      modelsPath: null, credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    })
    try {
      rmSync(pending, { force: true })
      if (existsSync(main)) copyFileSync(main, pending)
      const customTools = workspaceTools({
        root: resolve(config.dataDir, 'workspace'),
        dataDir: config.dataDir,
        jobId: input.jobId,
        mode: providerCfg.executionMode,
        sandboxSocket: config.sandboxSocket,
        hooks,
        orgPolicy: config.orgPolicy,
        getSecrets: () => [providerCfg.apiKey, config.dataDir].filter(Boolean),
        onSideEffect,
      })
      const tools = customTools.map(tool => tool.name)
      const appendPrompt = config.memory?.buildPromptAppendix() ?? []

      const { session } = await createAgentSession({
        cwd, agentDir: dir, modelRuntime, model: await configure(modelRuntime, runtimeModelCfg),
        sessionManager: SessionManager.open(pending, dir, cwd),
        settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } }),
        resourceLoader: resources(appendPrompt, providerCfg.executionMode), customTools, tools,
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
        const pathArg = args && typeof args === 'object' && 'path' in args ? args.path : undefined
        if (pathArg !== undefined) {
          if (typeof pathArg !== 'string' || /^(~|@)|[:\\]/.test(pathArg)) {
            return { block: true, reason: '仅可访问工作区内的文件' }
          }
          const resolved = resolve(cwd, pathArg)
          const allowRoot = toolCall.name === 'ls' || toolCall.name === 'find' || toolCall.name === 'grep'
          if (resolved !== cwd && !resolved.startsWith(cwd + sep)) {
            return { block: true, reason: '仅可访问工作区内的文件' }
          }
          if (!allowRoot && resolved === cwd) {
            return { block: true, reason: '请指定工作区内的具体文件路径' }
          }
        }
      }

      const abort = () => { void session.abort() }
      signal.addEventListener('abort', abort, { once: true })
      const toolSummaries = new Map<string, string>()
      try {
        signal.throwIfAborted()
        session.subscribe(event => {
          hooks.onActivity()
          if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta' && !signal.aborted) {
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
        const last = session.state.messages.findLast(message => message.role === 'assistant')
        if (last?.stopReason !== 'stop') throw new Error(last?.errorMessage || '模型未正常结束回复')
        renameSync(pending, main)
        config.memory?.clearPendingCheckpoints()
      } finally {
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
      let hadSideEffect = false
      let attempt = 0

      while (true) {
        try {
          await runAttempt(input, hooks, () => { hadSideEffect = true })
          return
        } catch (err) {
          hooks.signal.throwIfAborted()
          const classified = classifyError(err)
          const currentKey = resolveProvider().apiKey
          logError({
            jobId: input.jobId,
            attempt: attempt + 1,
            category: classified.category,
            hadSideEffect,
            elapsedMs: Date.now() - startedAt,
            detail: scrubSecrets(err instanceof Error ? err.message : String(err), [currentKey, config.dataDir]).slice(0, 240),
          })

          // Never blindly retry a turn that already committed side effects to /workspace.
          if (classified.retryable && !hadSideEffect && attempt < retryDelays.length) {
            const delay = retryDelays[attempt++]!
            hooks.onActivity()
            await sleepAbortable(delay, hooks.signal)
            continue
          }
          throw new Error(classified.userMessage)
        }
      }
    },
  }
}
