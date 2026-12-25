import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import {
  createAgentSession, createEditToolDefinition, createExtensionRuntime, createReadToolDefinition,
  createWriteToolDefinition, defineTool, ModelRuntime, SessionManager, SettingsManager, type ResourceLoader,
} from '@earendil-works/pi-coding-agent'
import type { OrgPolicy } from '../config.ts'
import { scrubSecrets, type MemoryStore } from '../memory.ts'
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
  getProvider?: () => { apiKey: string; baseUrl: string; model: string }
  compactThresholdBytes?: number
  retryDelaysMs?: number[]
  orgPolicy?: OrgPolicy
  memory?: MemoryStore
  logError?: (entry: Record<string, unknown>) => void
}

// Pi sees a logical cwd. Only the file operations below know the host path.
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

function workspaceTools(root: string, hooks: ExecutorHooks, orgPolicy: OrgPolicy | undefined, onSideEffect: () => void) {
  const maxFileBytes = orgPolicy?.maxFileBytes ?? 2 * 1024 * 1024
  const blockedPrefixes = (orgPolicy?.blockedPathPrefixes ?? []).map(p => p.replace(/^\/+|\/+$/g, ''))
  const deniedKinds = new Set(orgPolicy?.denyActionKinds ?? [])
  mkdirSync(root, { recursive: true, mode: 0o700 })

  function inspect(path: string) {
    hooks.signal.throwIfAborted()
    const name = relative(cwd, path)
    const parts = name.split(sep)
    if (!path.startsWith(cwd + sep) || parts.some(p => p.startsWith('.') || /[:\p{Cc}]/u.test(p))) {
      throw new Error('仅可访问工作区内的非隐藏文件')
    }
    const posixName = parts.join('/')
    if (blockedPrefixes.some(prefix => posixName === prefix || posixName.startsWith(prefix + '/'))) {
      throw new Error('组织策略禁止访问该路径')
    }
    let file = root
    for (const part of parts) {
      const dir = lstatSync(file, { throwIfNoEntry: false })
      if (dir && !dir.isDirectory()) throw new Error('工作区禁止链接或特殊文件')
      file = join(file, part)
    }
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('工作区禁止链接或特殊文件')
    if (stat && stat.size > maxFileBytes) throw new Error(`文件超过允许上限 (${maxFileBytes} B)`)
    return { name: posixName, file, version: stat?.ctimeMs }
  }

  const read = {
    async access(path: string) {
      hooks.onActivity()
      if (inspect(path).version === undefined) throw new Error('找不到文件')
    },
    readFile: (path: string) => {
      hooks.onActivity()
      return readFile(inspect(path).file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
    },
  }

  const save = (tool: 'edit' | 'write') => async (path: string, content: string) => {
    hooks.onActivity()
    const kind = tool === 'write' ? 'file.write' as const : 'file.edit' as const
    if (deniedKinds.has(kind)) throw new Error('组织策略禁止该修改动作')
    const { name, file, version } = inspect(path)
    const byteSize = Buffer.byteLength(content, 'utf8')
    if (byteSize > maxFileBytes) throw new Error(`文件超过允许上限 (${maxFileBytes} B)`)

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
    if (inspect(path).version !== version) throw new Error('审批期间文件已更改')

    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, content, {
      flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      mode: 0o600,
    })
    onSideEffect()
    hooks.onCheckpoint(`${new Date().toISOString()} 已${tool === 'write' ? '写入' : '编辑'} ${name} (${byteSize} B)`)
  }

  return [
    defineTool(createReadToolDefinition(cwd, { operations: read })),
    defineTool(createEditToolDefinition(cwd, { operations: { ...read, writeFile: save('edit') } })),
    // Defer directory creation until the actual, approved write.
    defineTool(createWriteToolDefinition(cwd, { operations: { mkdir: async () => {}, writeFile: save('write') } })),
  ]
}

// No local Pi extensions, instructions, MCP configuration or prompt templates.
function resources(appendPrompt: string[]): ResourceLoader {
  const runtime = createExtensionRuntime()
  return {
    getExtensions: () => ({ runtime, extensions: [], errors: [] }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => '你是道，用户的个人助理。默认中文回复。仅可读写工作区内的文本文件，修改需用户审批。尊重拒绝决定，如实报告执行结果。',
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

  const resolveProvider = () => config.getProvider
    ? config.getProvider()
    : { apiKey: config.apiKey ?? '', baseUrl: config.baseUrl ?? 'https://api.deepseek.com', model: config.model ?? 'deepseek-flash' }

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

    const modelRuntime = await ModelRuntime.create({
      modelsPath: null, credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
    })
    try {
      rmSync(pending, { force: true })
      if (existsSync(main)) copyFileSync(main, pending)
      const customTools = workspaceTools(resolve(config.dataDir, 'workspace'), hooks, config.orgPolicy, onSideEffect)
      const tools = customTools.map(tool => tool.name)
      const appendPrompt = config.memory?.buildPromptAppendix() ?? []

      const { session } = await createAgentSession({
        cwd, agentDir: dir, modelRuntime, model: await configure(modelRuntime, providerCfg),
        sessionManager: SessionManager.open(pending, dir, cwd),
        settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } }),
        resourceLoader: resources(appendPrompt), customTools, tools,
      })
      session.agent.toolExecution = 'sequential'
      session.agent.beforeToolCall = async ({ toolCall, args }) => {
        hooks.onActivity()
        const path = args && typeof args === 'object' && 'path' in args && args.path
        if (!tools.includes(toolCall.name) || typeof path !== 'string' || /^(~|@)|[:\\]/.test(path)
          || !resolve(cwd, path).startsWith(cwd + sep)) {
          return { block: true, reason: '仅可访问工作区内的文件' }
        }
      }
      const abort = () => { void session.abort() }
      signal.addEventListener('abort', abort, { once: true })
      try {
        signal.throwIfAborted()
        session.subscribe(event => {
          hooks.onActivity()
          if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta' && !signal.aborted) {
            hooks.onText(event.assistantMessageEvent.delta)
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
