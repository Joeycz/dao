import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join, relative, resolve, sep } from 'node:path'
import { InMemoryCredentialStore, type ImageContent } from '@earendil-works/pi-ai'
import {
  createAgentSession,
  createExtensionRuntime,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
  type ResourceLoader,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ExecutionMode, JobAttachment, ProviderApi, ProviderRole } from '../../shared/protocol.ts'
import type { OrgPolicy } from '../config.ts'
import { formatLocalClock } from '../cron-tz.ts'
import type { LlmProxy, LlmProxyLease } from '../llm-proxy.ts'
import { scrubSecrets, type MemoryStore } from '../memory.ts'
import { createScopedOAuthCredentialStore } from '../oauth.ts'
import { inferModelSupportsImage, type ProviderStore, type ResolvedProvider } from '../provider.ts'
import { isSafeInlineImageMime } from '../uploads.ts'
import { createMemoryTools } from './memory-tools.ts'
import { assessShellCommand, classifyError, formatToolSummary, sleepAbortable } from './retry-policy.ts'
import type { ExecutorAdapter, ExecutorHooks, ExecutorRunInput } from './types.ts'
import { createWorkspaceTools, enforcePathGuard, WORKSPACE_CWD } from './workspace-tools.ts'

export { assessShellCommand }

// Detects raw model control / tool-call XML delimiters that leak into assistant text when an upstream
// reasoning model or gateway mismatches opening/closing tags (e.g. `</arg_value:6124c78e></tool_call:6124c78e>`).
const LEAKED_CONTROL_MARKUP_RE =
  /<\/?(?:tool_calls?|arg_key|arg_value|function_calls?|think)(?::[0-9a-f]{4,16})?\s*>|<\/?(?:invoke|parameter)(?::[0-9a-f]{4,16})?(?:\s+name=["'][^"'\n]{1,80}["'])?\s*>|<\|(?:DSML|tool_calls_section|tool_call|im_end)[^|]*\|>/i
const LEAKED_CONTROL_MARKUP_GLOBAL_RE =
  /<\/?(?:tool_calls?|arg_key|arg_value|function_calls?|think)(?::[0-9a-f]{4,16})?\s*>|<\/?(?:invoke|parameter)(?::[0-9a-f]{4,16})?(?:\s+name=["'][^"'\n]{1,80}["'])?\s*>|<\|(?:DSML|tool_calls_section|tool_call|im_end)[^|]*\|>/gi
const MAX_MALFORMED_TOOL_RECOVERIES = 2

export function containsLeakedControlMarkup(text: string): boolean {
  const outsideCode = text.replace(/```[\s\S]*?```/g, '')
  return LEAKED_CONTROL_MARKUP_RE.test(outsideCode)
}

export function stripLeakedControlMarkup(text: string): string {
  return text.replace(LEAKED_CONTROL_MARKUP_GLOBAL_RE, '').replace(/\n{3,}/g, '\n\n').trim()
}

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
  api?: ProviderApi
  executionMode?: ExecutionMode
  sandboxSocket?: string
  llmProxy?: LlmProxy
  providerStore?: ProviderStore
  getProvider?: () => { id?: string; apiKey: string; baseUrl: string; model: string; api?: ProviderApi; executionMode?: ExecutionMode }
  resolveProviders?: (role: ProviderRole, overrideId?: string, opts?: { allowFailover?: boolean; restrictToPrivate?: boolean }) => ResolvedProvider[]
  getExecutionMode?: () => ExecutionMode
  getTimeZone?: () => string | null
  getAllSecrets?: () => string[]
  extraTools?: (ctx: PiExtraToolContext) => ToolDefinition[] | Promise<ToolDefinition[]>
  compactThresholdBytes?: number
  silenceTimeoutMs?: number
  retryDelaysMs?: number[]
  orgPolicy?: OrgPolicy
  memory?: MemoryStore
  logError?: (entry: Record<string, unknown>) => void
}

// No local Pi extensions, instructions, MCP configuration or prompt templates.
function resources(appendPrompt: string[], mode: ExecutionMode, isSubRun = false, hasBrowser = false, hasScheduler = false, localTimeLabel?: string): ResourceLoader {
  const runtime = createExtensionRuntime()
  const timePrefix = localTimeLabel ? `当前本地时间：${localTimeLabel}。` : ''
  const browserGuide = hasBrowser
    ? '你已接入云端远程浏览器（browser_open / snapshot / click / fill / upload / press / scroll / wait / tabs / extract / screenshot / browser_request_secret_input / browser_request_takeover），且浏览器与沙箱共享 /workspace 文件系统。浏览器默认在当前标签页内复用跳转：常规搜索、翻页、跨站连续调研请直接调用 browser_open（不要传 newTab: true），系统会自动复用现有标签页避免堆积冗余标签页；仅在确实需要同时并排保持两个页面对照操作时才传 newTab: true 并用 tabId 区分。浏览网页请先 browser_open 再 browser_snapshot 获取 @eN 元素引用操作；上传本地图片、视频或文档到网页请务必使用 browser_upload（传入 /workspace 下的路径，可省略 target 自动匹配页面隐藏的文件上传控件，支持一次最多 9 个文件），严禁用 browser_fill 填文件路径，上传后请等待并用 snapshot/screenshot 确认预览就绪再提交；严禁将本地图片或文件私自上传到第三方公共临时图床或网盘（如 tmpfiles、0x0.st、catbox 等）做预览或中转，如需查看自己生成的图片请直接调用 read 工具读取，如需交给用户预览下载请调用 deliver_file；浏览器中下载的文件会自动落盘到 /workspace/downloads/ 可直接读取或交付；遇到登录账号密码/短信验证码时严禁让用户在聊天框发密码，必须调用 browser_request_secret_input 弹出隐私盲填框（输入内容绝不进入上下文）；遇到扫码登录、滑块验证码或复杂人工校验时调用 browser_request_takeover 让用户直接接管远程浏览器。'
    : ''
  const scheduleGuide = hasScheduler
    ? '你已接入定时任务工具（schedule_list / schedule_upsert / schedule_toggle / schedule_delete），当用户要求定时或预约执行某项任务时，可直接按用户本地时间创建周期或一次性定时任务并告知可在「定时任务」页面查看管理；除非用户主动询问或指定其他时区，无需刻意强调时区概念。'
    : ''
  const consumerStyleGuide =
    '面向用户的沟通规范（极其重要）：默认将用户视为普通日常用户，只用自然、简洁、易懂的中文汇报结果和后续约定。'
    + '除非用户主动询问代码、脚本、文件路径或排障细节，否则回复正文中严禁主动提及：'
    + '① 内部记忆标识/slug（如 user-pref、xhs-style-infographic-pref）；'
    + '② 工作区目录、日志文件或脚本文件名（如 /workspace、log.md、.py、.sh）；'
    + '③ 工具或函数名（如 memory_save、browser_open、browser_upload、bash、sub_run、deliver_file）；'
    + '④ 底层技术名词（如 DOM、CDP、input[type=file]、@e1、Tab ID、Cron 表达式、容器、沙箱、SQLite、JSON）。'
    + '用自然人话代替，例如「已记住你的配图风格偏好，后续会自动沿用」「已整理好内容并生成配图」「已为你设好每天晚上 8 点的定时任务」。'
  const systemPrompt = isSubRun
    ? `${timePrefix}你是 Dao 派生的子任务研究代理（独立临时上下文）。请高效检索、分析并返回结构化精简结论（不超过 800 字），避免冗余过程输出。`
    : `${timePrefix}你是 Dao，用户的私人自主助理。默认中文回复。${
      mode === 'autonomous'
        ? '你在工作区 /workspace 与隔离开发沙箱内拥有充分自主执行权限，可直接使用 ls、find、grep、read、write、edit、deliver_file、bash（可自由安装用户态依赖、编译、测试、运行脚本）、memory_*、web_search/web_fetch 与 sub_run 完成任务；仅涉及不可逆高危/资金/越权操作时才需用户审批。生成正式报告、图片或文档后请调用 deliver_file 交付给用户直接预览下载。'
        : '你可以在工作区 /workspace 内自由使用 ls、find、grep、read、memory_* 与 sub_run；文件修改和 bash 命令需经用户审批后执行。生成正式文档后可调用 deliver_file 交付。'
    }${browserGuide}${scheduleGuide}${consumerStyleGuide}执行多步骤工具调用期间保持简洁，无需逐句播报中间过程；所有步骤完成后直接给出结构清晰、排版整洁的中文最终结论。遇到值得跨轮次记住的用户偏好、常用事实或关键约定时，主动使用 memory_save 记住。尊重用户的拒绝决定，如实报告执行结果。`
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

async function configureApiKeyModel(
  runtime: ModelRuntime,
  { model, apiKey, baseUrl, api, supportsImage }: {
    model: string
    apiKey: string
    baseUrl: string
    api?: ProviderApi
    supportsImage?: boolean
  },
) {
  if (api === 'anthropic-messages') {
    const provider = 'dao-anthropic'
    // Anthropic SDK always appends /v1/messages to baseUrl; strip trailing /v1 so both http://host and http://host/v1 work cleanly.
    const cleanBase = baseUrl.replace(/\/+$/, '').replace(/\/v1$/, '')
    runtime.registerProvider(provider, {
      baseUrl: cleanBase,
      api: 'anthropic-messages',
      models: [{
        id: model, name: model, input: ['text', 'image'], reasoning: true,
        contextWindow: 200000, maxTokens: 16384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }],
    })
    await runtime.setRuntimeApiKey(provider, apiKey)
    const selected = runtime.getModel(provider, model)
    if (!selected) throw new Error('模型不可用')
    return selected
  }
  const known = runtime.getModel('deepseek', model)
  const provider = known ? 'deepseek' : 'dao'
  const allowImg = supportsImage ?? inferModelSupportsImage(model, api)
  runtime.registerProvider(provider, known ? { baseUrl } : {
    baseUrl, api: 'openai-completions',
    models: [{
      id: model, name: model, input: allowImg ? ['text', 'image'] : ['text'], reasoning: false,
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

function formatAttachmentSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

async function preparePromptWithAttachments(
  rawPrompt: string,
  attachments: JobAttachment[] | undefined,
  workspaceRoot: string,
  modelSupportsImage: boolean,
): Promise<{ text: string; images: ImageContent[] }> {
  const baseText = rawPrompt.trim()
  if (!attachments || attachments.length === 0) {
    return { text: baseText, images: [] }
  }
  const uploadsRoot = resolve(workspaceRoot, 'uploads')
  const lines: string[] = []
  const images: ImageContent[] = []
  const MAX_INLINE_IMAGES = 4
  // 3.5 MB raw (~4.66 MB base64) keeps inline images safely under Anthropic's 5 MB base64 cap without requiring Photon WASM.
  const MAX_INLINE_IMAGE_BYTES = Math.floor(3.5 * 1024 * 1024)

  for (const att of attachments) {
    lines.push(`- ${att.filename} (${att.mimeType}, ${formatAttachmentSize(att.byteSize)}) -> ${att.workspacePath}`)
    if (
      modelSupportsImage
      && images.length < MAX_INLINE_IMAGES
      && att.isImage
      && isSafeInlineImageMime(att.mimeType)
      && att.byteSize > 0
      && att.byteSize <= MAX_INLINE_IMAGE_BYTES
      && att.workspacePath.startsWith('/workspace/uploads/')
    ) {
      const rel = att.workspacePath.slice('/workspace/uploads/'.length)
      const full = resolve(uploadsRoot, rel)
      const relBack = relative(uploadsRoot, full)
      if (relBack && !relBack.startsWith('..') && !relBack.includes(`..${sep}`)) {
        try {
          const stat = lstatSync(full, { throwIfNoEntry: false })
          if (stat && stat.isFile() && !stat.isSymbolicLink() && stat.size <= MAX_INLINE_IMAGE_BYTES) {
            const buf = await readFile(full, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
            images.push({
              type: 'image',
              data: buf.toString('base64'),
              mimeType: att.mimeType.split(';')[0]!.trim(),
            })
          }
        } catch { /* fall back to workspace file path only */ }
      }
    }
  }

  const header = baseText || '用户发送了以下附件，请查看内容并根据需要回复或处理。'
  const text = `${header}\n\n[用户随消息上传的附件（已保存到工作区，可直接读取、分析或上传）]\n${lines.join('\n')}`
  return { text, images }
}

export function createPiAdapter(config: PiAdapterConfig): ExecutorAdapter {
  const retryDelays = config.retryDelaysMs ?? [2000, 5000, 10000]
  const compactThreshold = config.compactThresholdBytes ?? 180 * 1024
  const logError = config.logError ?? (entry => {
    process.stderr.write(`[dao:pi] ${JSON.stringify(entry)}\n`)
  })
  let mainSessionLock: Promise<void> = Promise.resolve()
  let mainSessionRevision = 0
  let activePiRuns = 0

  async function withMainSessionLock<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void
    const prev = mainSessionLock
    mainSessionLock = new Promise<void>(resolve => { release = resolve })
    await prev
    try {
      return await fn()
    } finally {
      release()
    }
  }

  function resolveMode(): ExecutionMode {
    if (config.orgPolicy?.requireWriteApproval) return 'confirm-writes'
    if (config.getExecutionMode) return config.getExecutionMode()
    const legacy = config.getProvider?.()
    return legacy?.executionMode ?? config.executionMode ?? 'autonomous'
  }

  function resolveCandidates(role: ProviderRole, overrideId?: string, opts?: { allowFailover?: boolean; restrictToPrivate?: boolean }): ResolvedProvider[] {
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
          api: config.api ?? 'openai-completions',
        }
    if (!p.apiKey) return []
    return [{
      id: p.id ?? 'default',
      name: p.model,
      apiKey: p.apiKey,
      baseUrl: p.baseUrl,
      model: p.model,
      api: p.api ?? 'openai-completions',
      authType: 'api_key',
      oauthProvider: null,
      oauthCredential: null,
      roles: ['primary', 'fast', 'vision'],
      locality: 'external',
      priority: 0,
    }]
  }

  function collectSecrets(extra: Array<string | null | undefined> = []): string[] {
    const out = new Set<string>(extra.filter((s): s is string => typeof s === 'string' && s.length > 0))
    out.add(config.dataDir)
    for (const s of config.getAllSecrets?.() ?? []) {
      if (s) out.add(s)
    }
    return Array.from(out)
  }

  async function buildRuntimeForCandidate(candidate: ResolvedProvider) {
    if (candidate.authType === 'oauth' && candidate.oauthProvider) {
      let creds
      if (config.providerStore) {
        creds = createScopedOAuthCredentialStore(config.providerStore, candidate.id, candidate.oauthProvider)
      } else {
        const mem = new InMemoryCredentialStore()
        if (candidate.oauthCredential) {
          await mem.modify(candidate.oauthProvider, async () => candidate.oauthCredential!)
        }
        creds = mem
      }
      const runtime = await ModelRuntime.create({
        modelsPath: null,
        credentials: creds,
        refreshOnCreate: false,
      })
      const model = runtime.getModel(candidate.oauthProvider, candidate.model)
      if (!model) {
        await runtime.dispose().catch(() => {})
        throw new Error(`当前账号暂不支持模型「${candidate.model}」，请在设置中重新选择可用模型`)
      }
      return { runtime, model, lease: null as LlmProxyLease | null }
    }

    const lease = config.llmProxy
      ? await config.llmProxy.issueLease({ baseUrl: candidate.baseUrl, apiKey: candidate.apiKey, api: candidate.api })
      : null
    const runtime = await ModelRuntime.create({
      modelsPath: null,
      credentials: new InMemoryCredentialStore(),
      refreshOnCreate: false,
    })
    try {
      const model = await configureApiKeyModel(runtime, {
        model: candidate.model,
        baseUrl: lease ? lease.baseUrl : candidate.baseUrl,
        apiKey: lease ? lease.token : candidate.apiKey,
        api: candidate.api,
        supportsImage: (candidate.roles.length === 1 && candidate.roles[0] === 'vision')
          || inferModelSupportsImage(candidate.model, candidate.api),
      })
      return { runtime, model, lease }
    } catch (err) {
      lease?.revoke()
      await runtime.dispose().catch(() => {})
      throw err
    }
  }

  function createSubRunTool(options: {
    workspaceRoot: string
    sessionsDir: string
    jobId: string
    mode: ExecutionMode
    parentCandidate: ResolvedProvider
    timeZone?: string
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
        const restrictToPrivate = options.parentCandidate.locality === 'private'
        const candidate = resolveCandidates(role, undefined, { restrictToPrivate })[0]
          ?? resolveCandidates('primary', undefined, { restrictToPrivate })[0]
          ?? options.parentCandidate
        if (!candidate) throw new Error('未找到可用的子任务模型')

        const { runtime: subRuntime, model: subModel, lease } = await buildRuntimeForCandidate(candidate)
        let outputText = ''
        try {
          const activeTz = options.timeZone ?? config.getTimeZone?.() ?? undefined
          const subTools: ToolDefinition[] = [
            ...createWorkspaceTools({
              root: options.workspaceRoot,
              dataDir: config.dataDir,
              jobId: options.jobId,
              mode: options.mode,
              sandboxSocket: config.sandboxSocket,
              tz: activeTz,
              hooks: options.hooks,
              orgPolicy: config.orgPolicy,
              getSecrets: () => collectSecrets([candidate.apiKey, candidate.oauthCredential?.access, candidate.oauthCredential?.refresh]),
              onSideEffect: options.onSideEffect,
              readOnly: true,
            }),
            ...(config.memory ? createMemoryTools(config.memory, options.hooks, true) : []),
          ]
          const subToolNames = subTools.map(t => t.name)
          const { session } = await createAgentSession({
            cwd: WORKSPACE_CWD,
            agentDir: options.sessionsDir,
            modelRuntime: subRuntime,
            model: subModel,
            sessionManager: SessionManager.inMemory(WORKSPACE_CWD),
            settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false }, images: { autoResize: false } }),
            resourceLoader: resources([], options.mode, true, false, false, formatLocalClock(Date.now(), activeTz)),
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
    const isScheduled = input.source === 'schedule'
    const pending = join(dir, `pending-${input.jobId.replace(/[^a-zA-Z0-9_-]/g, '')}-${randomUUID().slice(0, 8)}.jsonl`)
    const localityMarker = join(dir, 'main.locality')
    mkdirSync(dir, { recursive: true, mode: 0o700 })

    // Serialize main.jsonl snapshot/compaction/locality transitions so parallel runs never corrupt main.jsonl or collide on pending files.
    const { isolatedPrivateHistory, startRevision } = await withMainSessionLock(async () => {
      const sessionLocality = existsSync(localityMarker) ? readFileSync(localityMarker, 'utf8').trim() : 'external'
      let isolated = false
      if (sessionLocality === 'private' && candidate.locality === 'external') {
        // Cross-turn private boundary protection: never replay private session transcripts to an external public provider.
        if (!isScheduled) {
          if (existsSync(main)) {
            renameSync(main, join(dir, `archive-private-${Date.now()}.jsonl`))
            mainSessionRevision++
          }
          rmSync(localityMarker, { force: true })
        }
        isolated = true
        logError({ event: 'private_session_isolated', jobId: input.jobId, toProvider: candidate.id, toModel: candidate.model })
      }

      // Pre-compaction flush (only needed for user turns touching main.jsonl; scheduled jobs use isolated in-memory sessions).
      if (!isScheduled && config.memory && existsSync(main)) {
        const restrictToPrivate = candidate.locality === 'private' || sessionLocality === 'private'
        const rawFastTarget = resolveCandidates('fast', undefined, { restrictToPrivate })[0]
          ?? (restrictToPrivate && candidate.locality !== 'private' ? undefined : candidate)
        // Direct fetch compaction helper supports standard API-key endpoints; OAuth providers fall back to local digest.
        const fastTarget = rawFastTarget && rawFastTarget.authType !== 'oauth' ? rawFastTarget : undefined
        const compactLease = fastTarget && config.llmProxy
          ? await config.llmProxy.issueLease({ baseUrl: fastTarget.baseUrl, apiKey: fastTarget.apiKey, api: fastTarget.api })
          : null
        try {
          const compacted = await config.memory.compactSessionIfNeeded(main, compactThreshold, {
            llmTarget: fastTarget
              ? {
                  baseUrl: compactLease ? compactLease.baseUrl : fastTarget.baseUrl,
                  apiKey: compactLease ? compactLease.token : fastTarget.apiKey,
                  model: fastTarget.model,
                  api: fastTarget.api,
                }
              : null,
          })
          if (compacted) {
            mainSessionRevision++
            hooks.onCompaction?.(compacted)
          }
        } finally {
          compactLease?.revoke()
        }
      }

      if (!isScheduled) {
        rmSync(pending, { force: true })
        if (existsSync(main)) copyFileSync(main, pending)
      }
      return { isolatedPrivateHistory: isolated, startRevision: mainSessionRevision }
    })

    const { runtime: modelRuntime, model: selectedModel, lease } = await buildRuntimeForCandidate(candidate)
    activePiRuns++
    try {
      const getSecrets = () => collectSecrets([candidate.apiKey, candidate.oauthCredential?.access, candidate.oauthCredential?.refresh])
      const activeTz = input.timeZone ?? config.getTimeZone?.() ?? undefined
      const customTools: ToolDefinition[] = [
        ...createWorkspaceTools({
          root: workspaceRoot,
          dataDir: config.dataDir,
          jobId: input.jobId,
          mode,
          sandboxSocket: config.sandboxSocket,
          tz: activeTz,
          bashHeartbeatMs: config.silenceTimeoutMs ? Math.max(25, Math.min(15_000, Math.floor(config.silenceTimeoutMs / 3))) : 15_000,
          hooks,
          orgPolicy: config.orgPolicy,
          getSecrets,
          onSideEffect,
        }),
        ...(config.memory ? createMemoryTools(config.memory, hooks, false, onSideEffect) : []),
        createSubRunTool({ workspaceRoot, sessionsDir: dir, jobId: input.jobId, mode, parentCandidate: candidate, timeZone: activeTz, hooks, onSideEffect }),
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
      const hasScheduler = tools.includes('schedule_upsert')
      const appendPrompt = isolatedPrivateHistory ? [] : (config.memory?.buildPromptAppendix() ?? [])

      const { session } = await createAgentSession({
        cwd: WORKSPACE_CWD,
        agentDir: dir,
        modelRuntime,
        model: selectedModel,
        sessionManager: isScheduled
          ? SessionManager.inMemory(WORKSPACE_CWD)
          : SessionManager.open(pending, dir, WORKSPACE_CWD),
        settingsManager: SettingsManager.inMemory({ cacheWarming: 'off', retry: { enabled: false }, images: { autoResize: false } }),
        resourceLoader: resources(appendPrompt, mode, false, hasBrowser, hasScheduler, formatLocalClock(Date.now(), activeTz)),
        customTools,
        tools,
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
      const STREAM_LOOKAHEAD_CHARS = 80
      const STREAM_LOOKAHEAD_STRUCT_MIN_CHARS = 24
      const STREAM_STRUCT_MARKER_RE = /\n\s*\n|\n\s*(?:[-*+]|\d+\.|#{1,6}\s|\||```)/
      let pendingTextChunks: string[] = []
      let textInCurrentMsg = ''
      let hasToolCallInMsg = false
      let streamingToOutput = false
      let promotedCurrentMsg = false
      let hasAnyThinking = false
      let pendingThinkingSep = false
      let lastPromotedText = ''
      const shouldCommitLiveOutput = (text: string): boolean => {
        if (containsLeakedControlMarkup(text)) return false
        const trimmedLen = text.trim().length
        if (trimmedLen >= STREAM_LOOKAHEAD_CHARS) return true
        if (trimmedLen >= STREAM_LOOKAHEAD_STRUCT_MIN_CHARS && STREAM_STRUCT_MARKER_RE.test(text)) return true
        return false
      }
      const demoteToThinking = () => {
        if (!streamingToOutput) {
          if (pendingTextChunks.length === 0) return
          const joined = pendingTextChunks.join('').trim()
          pendingTextChunks = []
          textInCurrentMsg = ''
          if (!joined) return
          lastPromotedText = joined
          if (hasAnyThinking) {
            hooks.onThinking?.('\n\n')
            pendingThinkingSep = false
          }
          hasAnyThinking = true
          hooks.onThinking?.(joined)
          return
        }
        if (promotedCurrentMsg) return
        promotedCurrentMsg = true
        const trimmed = textInCurrentMsg.trim()
        if (trimmed) lastPromotedText = trimmed
        pendingTextChunks = []
        textInCurrentMsg = ''
        hasAnyThinking = true
        hooks.onPromoteOutputToThinking?.()
      }
      const commitLiveOutput = () => {
        if (streamingToOutput || hasToolCallInMsg) return
        // Hold back un-streamed text containing leaked XML tool tags so the post-prompt
        // recovery loop can demote & retry without flashing raw markup into the chat UI.
        if (containsLeakedControlMarkup(textInCurrentMsg)) return
        streamingToOutput = true
        const chunks = pendingTextChunks
        pendingTextChunks = []
        for (const chunk of chunks) {
          hooks.onText(chunk)
        }
      }
      try {
        signal.throwIfAborted()
        session.subscribe(event => {
          hooks.onActivity()
          if (event.type === 'message_start' && !signal.aborted) {
            if (event.message.role === 'assistant') {
              pendingTextChunks = []
              textInCurrentMsg = ''
              hasToolCallInMsg = false
              streamingToOutput = false
              promotedCurrentMsg = false
            }
          } else if (event.type === 'message_update' && !signal.aborted) {
            const ev = event.assistantMessageEvent
            if (ev.type === 'thinking_start') {
              if (hasAnyThinking) pendingThinkingSep = true
            } else if (ev.type === 'thinking_delta' && ev.delta) {
              onTextEmitted()
              if (pendingThinkingSep) {
                hooks.onThinking?.('\n\n')
                pendingThinkingSep = false
              }
              hasAnyThinking = true
              hooks.onThinking?.(ev.delta)
            } else if (ev.type === 'toolcall_start') {
              hasToolCallInMsg = true
              demoteToThinking()
            } else if (ev.type === 'text_delta' && ev.delta) {
              if (hasToolCallInMsg) {
                if (pendingThinkingSep) {
                  hooks.onThinking?.('\n\n')
                  pendingThinkingSep = false
                }
                hasAnyThinking = true
                hooks.onThinking?.(ev.delta)
              } else if (streamingToOutput) {
                onTextEmitted()
                textInCurrentMsg += ev.delta
                if (!containsLeakedControlMarkup(textInCurrentMsg)) {
                  hooks.onText(ev.delta)
                }
              } else {
                // Short lookahead prevents brief pre-tool narration (10–60 chars) from flashing,
                // while committing to real-time token streaming once length/structure confirms a real reply.
                onTextEmitted()
                textInCurrentMsg += ev.delta
                pendingTextChunks.push(ev.delta)
                if (shouldCommitLiveOutput(textInCurrentMsg)) {
                  commitLiveOutput()
                }
              }
            } else if (ev.type === 'done') {
              if (ev.reason === 'toolUse') {
                hasToolCallInMsg = true
                demoteToThinking()
              } else {
                commitLiveOutput()
              }
            } else if (ev.type === 'error') {
              pendingTextChunks = []
            }
          } else if (event.type === 'message_end' && !signal.aborted) {
            if (event.message.role === 'assistant') {
              const stopReason = 'stopReason' in event.message ? event.message.stopReason : undefined
              if (stopReason === 'toolUse' || hasToolCallInMsg) {
                hasToolCallInMsg = true
                demoteToThinking()
              } else if (stopReason === 'stop' || stopReason === 'length') {
                commitLiveOutput()
              }
            }
          } else if (event.type === 'tool_execution_start' && !signal.aborted) {
            hasToolCallInMsg = true
            demoteToThinking()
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
        const preparedPrompt = await preparePromptWithAttachments(
          input.prompt,
          input.attachments,
          workspaceRoot,
          Array.isArray(selectedModel.input) && selectedModel.input.includes('image'),
        )
        await session.prompt(preparedPrompt.text, {
          expandPromptTemplates: false,
          ...(preparedPrompt.images.length > 0 ? { images: preparedPrompt.images } : {}),
        })
        signal.throwIfAborted()

        // Self-heal when an upstream model/gateway leaks raw XML tool-call or </think:...> delimiters
        // into the visible text channel and stops prematurely without executing the intended tool call.
        for (let recovery = 0; recovery < MAX_MALFORMED_TOOL_RECOVERIES; recovery++) {
          const lastMsg = session.state.messages.findLast(message => message.role === 'assistant')
          if (lastMsg?.stopReason !== 'stop' || !containsLeakedControlMarkup(textInCurrentMsg)) break
          logError({
            event: 'malformed_tool_markup_recovery',
            jobId: input.jobId,
            providerId: candidate.id,
            model: candidate.model,
            recovery: recovery + 1,
          })
          // Move the garbled turn out of visible chat into thinking before nudging the model to continue cleanly.
          demoteToThinking()
          pendingTextChunks = []
          textInCurrentMsg = ''
          hasToolCallInMsg = false
          streamingToOutput = false
          promotedCurrentMsg = false
          await session.prompt(
            '系统提示：你刚才的输出混入了未正确解析的工具调用标签，目标工具并未执行。请改用标准工具调用继续完成任务；若任务已完成，请直接输出干净自然的中文最终结果，切勿输出任何 XML/内部标签。',
            { expandPromptTemplates: false },
          )
          signal.throwIfAborted()
        }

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

        // Final safety net: if leaked control markup still remains after recovery retries, scrub it
        // out of visible output rather than showing raw XML tags to the user.
        let finalVisibleText = textInCurrentMsg.trim()
        if (finalVisibleText && containsLeakedControlMarkup(finalVisibleText)) {
          const cleaned = stripLeakedControlMarkup(finalVisibleText)
          if (streamingToOutput) {
            hooks.onPromoteOutputToThinking?.()
          } else {
            demoteToThinking()
          }
          if (cleaned) {
            onTextEmitted()
            hooks.onText(cleaned)
          }
          finalVisibleText = cleaned
        }

        // Only synthesize fallback visible text AFTER confirming stopReason === 'stop',
        // covering both trailing-tool-call narration and pure-thinking / silent tool completion.
        if (!finalVisibleText) {
          const safeFallback = stripLeakedControlMarkup(lastPromotedText)
          const fallbackText = (safeFallback && !containsLeakedControlMarkup(lastPromotedText))
            ? safeFallback
            : '已完成处理。'
          finalVisibleText = fallbackText
          onTextEmitted()
          hooks.onText(fallbackText)
        }

        hooks.onUsage?.({
          providerId: candidate.id,
          model: candidate.model,
          inputTokens,
          outputTokens,
          durationMs: Math.max(0, Date.now() - turnStartedAt),
        })

        // Commit session atomically under lock:
        // - User turn with no concurrent commits: lossless atomic rename of pending-<jobId>.jsonl -> main.jsonl.
        // - Concurrent user turn (main.jsonl advanced while running) or scheduled background run:
        //   append a clean turn pair to main.jsonl so parallel conversations NEVER overwrite each other.
        const commitNow = Date.now()
        const secretsToScrub = getSecrets()
        await withMainSessionLock(async () => {
          const appendMergedTurn = (userText: string, assistantText: string) => {
            const mainSm = SessionManager.open(main, dir, WORKSPACE_CWD)
            mainSm.appendMessage({
              role: 'user',
              content: userText,
              timestamp: turnStartedAt,
            })
            mainSm.appendMessage({
              role: 'assistant',
              content: [{ type: 'text', text: assistantText }],
              api: selectedModel.api,
              provider: selectedModel.provider,
              model: selectedModel.id,
              usage: {
                input: inputTokens,
                output: outputTokens,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: inputTokens + outputTokens,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: 'stop',
              timestamp: commitNow,
            })
            mainSessionRevision++
          }

          if (isScheduled) {
            const cleanOut = scrubSecrets(finalVisibleText, secretsToScrub).slice(0, 1400)
            if (cleanOut) {
              const label = input.scheduleName?.trim() || '定时任务'
              appendMergedTurn(`[后台定时任务完成 · ${label}]`, cleanOut)
            }
          } else if (mainSessionRevision === startRevision && existsSync(pending)) {
            renameSync(pending, main)
            mainSessionRevision++
          } else {
            const cleanPrompt = scrubSecrets(preparedPrompt.text, secretsToScrub).slice(0, 6000)
            const cleanOut = scrubSecrets(finalVisibleText, secretsToScrub).slice(0, 8000)
            appendMergedTurn(cleanPrompt, cleanOut)
          }

          if (candidate.locality === 'private') {
            writeFileSync(localityMarker, 'private\n', { mode: 0o600 })
          }
          if (activePiRuns <= 1) {
            config.memory?.clearPendingCheckpoints()
          }
        })
        return { inputTokens, outputTokens }
      } finally {
        hooks.onSteerReady?.(null)
        signal.removeEventListener('abort', abort)
        session.dispose()
      }
    } finally {
      activePiRuns = Math.max(0, activePiRuns - 1)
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
      let lastErrorMessage = '处理这次请求时遇到异常，请检查 AI 服务设置或稍后再试'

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

            if (classified.retryable && !hadSideEffect && attempt < retryDelays.length) {
              if (emittedTextInAttempt) hooks.onOutputReset?.()
              const delay = retryDelays[attempt++]!
              hooks.onActivity()
              await sleepAbortable(delay, hooks.signal)
              continue
            }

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
