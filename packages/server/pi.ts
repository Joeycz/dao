import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, renameSync, rmSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import {
  createAgentSession, createEditToolDefinition, createExtensionRuntime, createReadToolDefinition,
  createWriteToolDefinition, defineTool, ModelRuntime, SessionManager, SettingsManager, type ResourceLoader,
} from '@earendil-works/pi-coding-agent'

export interface PiConfig {
  dataDir: string
  apiKey: string
  baseUrl: string
  model: string
}

interface Hooks {
  signal: AbortSignal
  onText: (delta: string) => void
  approve: (tool: 'write' | 'edit', path: string, preview: string) => Promise<boolean>
}

// Pi sees a logical cwd. Only the file operations below know the host path.
const cwd = resolve('/workspace')

function workspaceTools(root: string, hooks: Hooks) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  function inspect(path: string) {
    hooks.signal.throwIfAborted()
    const name = relative(cwd, path)
    const parts = name.split(sep)
    if (!path.startsWith(cwd + sep) || parts.some(p => p.startsWith('.') || /[:\p{Cc}]/u.test(p))) {
      throw new Error('仅可访问工作区内的非隐藏文件')
    }
    let file = root
    for (const part of parts) {
      const dir = lstatSync(file, { throwIfNoEntry: false })
      if (dir && !dir.isDirectory()) throw new Error('工作区禁止链接或特殊文件')
      file = join(file, part)
    }
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('工作区禁止链接或特殊文件')
    if (stat && stat.size > 2 * 1024 * 1024) throw new Error('文件超过 2 MiB')
    return { name, file, version: stat?.ctimeMs }
  }

  const read = {
    async access(path: string) {
      if (inspect(path).version === undefined) throw new Error('找不到文件')
    },
    readFile: (path: string) => readFile(inspect(path).file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW }),
  }
  const save = (tool: 'edit' | 'write') => async (path: string, content: string) => {
    const { name, file, version } = inspect(path)
    if (Buffer.byteLength(content) > 2 * 1024 * 1024) throw new Error('文件超过 2 MiB')
    if (!await hooks.approve(tool, name, content)) throw new Error('用户拒绝本次修改，请勿重试')
    if (inspect(path).version !== version) throw new Error('审批期间文件已更改')
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, content, {
      flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      mode: 0o600,
    })
  }
  return [
    defineTool(createReadToolDefinition(cwd, { operations: read })),
    defineTool(createEditToolDefinition(cwd, { operations: { ...read, writeFile: save('edit') } })),
    // Defer directory creation until the actual, approved write.
    defineTool(createWriteToolDefinition(cwd, { operations: { mkdir: async () => {}, writeFile: save('write') } })),
  ]
}

// No local Pi extensions, instructions, MCP configuration or prompt templates.
function resources(): ResourceLoader {
  const runtime = createExtensionRuntime()
  return {
    getExtensions: () => ({ runtime, extensions: [], errors: [] }),
    getSkills: () => ({ skills: [], diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => '你是道，用户的个人助理。默认中文回复。仅可读写工作区内的文本文件，修改需用户审批。尊重拒绝决定，如实报告执行结果。',
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources() {},
    async reload() {},
  }
}

async function configure(runtime: ModelRuntime, { model, apiKey, baseUrl }: PiConfig) {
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

export async function runPi(config: PiConfig, prompt: string, hooks: Hooks): Promise<void> {
  const { signal } = hooks
  signal.throwIfAborted()
  if (!config.apiKey) throw new Error('请在服务端配置模型密钥')
  const dir = resolve(config.dataDir, 'sessions')
  const main = join(dir, 'main.jsonl')
  const pending = join(dir, 'pending.jsonl')
  const modelRuntime = await ModelRuntime.create({
    modelsPath: null, credentials: new InMemoryCredentialStore(), refreshOnCreate: false,
  })
  try {
    // Only successful turns replace the previous Pi transcript. Ignore a crashed turn on restart.
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    rmSync(pending, { force: true })
    if (existsSync(main)) copyFileSync(main, pending)
    const customTools = workspaceTools(resolve(config.dataDir, 'workspace'), hooks)
    const tools = customTools.map(tool => tool.name)
    const { session } = await createAgentSession({
      cwd, agentDir: dir, modelRuntime, model: await configure(modelRuntime, config),
      sessionManager: SessionManager.open(pending, dir, cwd),
      settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false } }),
      resourceLoader: resources(), customTools, tools,
    })
    session.agent.toolExecution = 'sequential'
    // Pi resolves mutation queue keys with realpath before calling our file operations.
    session.agent.beforeToolCall = async ({ toolCall, args }) => {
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
        if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta' && !signal.aborted) {
          hooks.onText(event.assistantMessageEvent.delta)
        }
      })
      await session.prompt(prompt, { expandPromptTemplates: false })
      signal.throwIfAborted()
      const last = session.state.messages.findLast(message => message.role === 'assistant')
      if (last?.stopReason !== 'stop') throw new Error(last?.errorMessage)
      renameSync(pending, main)
    } finally {
      signal.removeEventListener('abort', abort)
      session.dispose()
    }
  } catch (err) {
    signal.throwIfAborted()
    // Never relay provider response bodies, request headers or local filesystem errors.
    if (err instanceof Error && /\b(401|403)\b/.test(err.message)) throw new Error('模型鉴权失败，请检查服务端密钥')
    throw new Error('Pi 执行失败，请检查模型地址、模型名称和服务状态')
  } finally {
    await modelRuntime.dispose()
    rmSync(pending, { force: true })
  }
}
