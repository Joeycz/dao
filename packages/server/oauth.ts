import { randomUUID } from 'node:crypto'
import type {
  AuthEvent,
  AuthInteraction,
  AuthOperationOptions,
  AuthPrompt,
  Credential,
  CredentialInfo,
  CredentialStore,
  OAuthCredential,
} from '@earendil-works/pi-ai'
import { InMemoryCredentialStore } from '@earendil-works/pi-ai'
import { ModelRuntime } from '@earendil-works/pi-coding-agent'
import type {
  DiscoveredModel,
  OAuthFlowState,
  OAuthProviderId,
  OAuthProviderSummary,
  ProviderApi,
} from '../shared/protocol.ts'
import type { ProviderStore } from './provider.ts'

const FLOW_TTL_MS = 15 * 60 * 1000
const INITIAL_EVENT_WAIT_MS = 8_000

interface OAuthCatalogDef {
  id: OAuthProviderId
  title: string
  subtitle: string
  badge: string
  defaultBaseUrl: string
  defaultApi: ProviderApi
  defaultModel: string
  defaultMethod: string
  methods: Array<{ id: string; label: string; description: string }>
}

const OAUTH_CATALOG: readonly OAuthCatalogDef[] = [
  {
    id: 'openai-codex',
    title: 'Codex（ChatGPT 账号）',
    subtitle: '使用 ChatGPT Plus / Pro 订阅直接登录，无需 API Key',
    badge: '订阅登录',
    defaultBaseUrl: 'https://chatgpt.com/backend-api',
    defaultApi: 'openai-codex-responses',
    defaultModel: 'gpt-6.3-astra',
    defaultMethod: 'device_code',
    methods: [
      { id: 'device_code', label: '验证码登录（推荐）', description: '在浏览器输入 8 位授权码，远程服务器最省心' },
      { id: 'browser', label: '授权链接回填', description: '若账号未开放设备码，登录后复制回调网址粘贴即可' },
    ],
  },
  {
    id: 'anthropic',
    title: 'Claude Code（Claude 账号）',
    subtitle: '使用 Claude Pro / Max 订阅直接登录，无需 API Key',
    badge: '订阅登录',
    defaultBaseUrl: 'https://api.anthropic.com',
    defaultApi: 'anthropic-messages',
    defaultModel: 'claude-sonnet-4-6',
    defaultMethod: 'copy_code',
    methods: [
      { id: 'copy_code', label: '授权码登录（推荐）', description: '浏览器完成授权后复制授权码粘贴回 Dao' },
      { id: 'browser', label: '本机回调登录', description: '适合与服务端同一台电脑时使用' },
    ],
  },
  {
    id: 'github-copilot',
    title: 'GitHub Copilot',
    subtitle: '使用 GitHub Copilot 订阅登录，自动同步可用模型',
    badge: '订阅登录',
    defaultBaseUrl: 'https://api.individual.githubcopilot.com',
    defaultApi: 'openai-completions',
    defaultModel: 'claude-sonnet-4.6',
    defaultMethod: 'device_code',
    methods: [
      { id: 'device_code', label: 'GitHub 设备码登录', description: '打开 GitHub 验证页面输入 8 位验证码即可完成' },
    ],
  },
  {
    id: 'kimi-coding',
    title: 'Kimi Code（Kimi 会员）',
    subtitle: '国内直连 · 使用 Kimi Code 会员账号直接登录',
    badge: '国内直连',
    defaultBaseUrl: 'https://api.kimi.com/coding/v1',
    defaultApi: 'openai-completions',
    defaultModel: 'kimi-for-coding',
    defaultMethod: 'device_code',
    methods: [
      { id: 'device_code', label: 'Kimi 扫码 / 授权码登录', description: '打开 Kimi 授权页确认即可自动完成' },
    ],
  },
]

let catalogModelsCache: Map<OAuthProviderId, DiscoveredModel[]> | null = null
let catalogModelsPromise: Promise<Map<OAuthProviderId, DiscoveredModel[]>> | null = null

async function loadCatalogModelsMap(): Promise<Map<OAuthProviderId, DiscoveredModel[]>> {
  if (catalogModelsCache) return catalogModelsCache
  if (!catalogModelsPromise) {
    catalogModelsPromise = (async () => {
      const runtime = await ModelRuntime.create({
        modelsPath: null,
        credentials: new InMemoryCredentialStore(),
        refreshOnCreate: false,
      })
      try {
        const map = new Map<OAuthProviderId, DiscoveredModel[]>()
        for (const def of OAUTH_CATALOG) {
          const all = runtime.getAllModels(def.id)
          const list: DiscoveredModel[] = []
          const seen = new Set<string>()
          for (const m of all) {
            if (m.type !== 'chat') continue
            if (seen.has(m.id)) continue
            seen.add(m.id)
            list.push({
              id: m.id,
              name: m.name || m.id,
              supportsImage: Array.isArray(m.input) ? m.input.includes('image') : false,
            })
          }
          // Put the recommended default model first when present.
          list.sort((a, b) => {
            if (a.id === def.defaultModel) return -1
            if (b.id === def.defaultModel) return 1
            return a.id.localeCompare(b.id)
          })
          map.set(def.id, list)
        }
        catalogModelsCache = map
        return map
      } finally {
        await runtime.dispose()
      }
    })().finally(() => {
      catalogModelsPromise = null
    })
  }
  return await catalogModelsPromise
}

export async function listOAuthProviders(): Promise<OAuthProviderSummary[]> {
  const map = await loadCatalogModelsMap()
  return OAUTH_CATALOG.map(def => {
    const models = map.get(def.id) ?? []
    const defaultModel = models.some(m => m.id === def.defaultModel)
      ? def.defaultModel
      : (models[0]?.id ?? def.defaultModel)
    return {
      id: def.id,
      title: def.title,
      subtitle: def.subtitle,
      badge: def.badge,
      defaultMethod: def.defaultMethod,
      methods: def.methods,
      defaultModel,
      models,
    }
  })
}

export async function listOAuthModels(
  oauthProvider: OAuthProviderId,
  credential?: OAuthCredential | null,
): Promise<DiscoveredModel[]> {
  const map = await loadCatalogModelsMap()
  const builtIn = map.get(oauthProvider) ?? []
  if (oauthProvider === 'github-copilot' && credential && Array.isArray(credential.availableModelIds)) {
    const allowed = new Set(credential.availableModelIds.filter((x): x is string => typeof x === 'string'))
    if (allowed.size > 0) {
      const matched = builtIn.filter(m => allowed.has(m.id))
      const matchedSet = new Set(matched.map(m => m.id))
      for (const id of allowed) {
        if (!matchedSet.has(id)) matched.push({ id, name: id, supportsImage: true })
      }
      if (matched.length > 0) return matched
    }
  }
  return builtIn
}

function extractAccountHint(oauthProvider: OAuthProviderId, cred: OAuthCredential): string {
  const rec = cred as Record<string, unknown>
  if (typeof rec.email === 'string' && rec.email.trim()) return rec.email.trim()
  if (typeof rec.accountId === 'string' && rec.accountId.trim()) {
    const aid = rec.accountId.trim()
    return `账号 ${aid.slice(0, 6)}…${aid.slice(-4)}`
  }
  if (oauthProvider === 'github-copilot' && typeof rec.enterpriseUrl === 'string' && rec.enterpriseUrl.trim()) {
    return `Enterprise (${rec.enterpriseUrl.trim()})`
  }
  if (oauthProvider === 'anthropic') return 'Claude 订阅已登录'
  if (oauthProvider === 'openai-codex') return 'ChatGPT 订阅已登录'
  if (oauthProvider === 'github-copilot') return 'Copilot 订阅已登录'
  if (oauthProvider === 'kimi-coding') return 'Kimi 会员已登录'
  return '账号已登录'
}

/**
 * Per-provider SQLite-backed CredentialStore adapter for Pi's ModelRuntime.
 * Pi's Models.getAuth() automatically handles OAuth token refresh inside `modify()`,
 * so rotated access/refresh tokens are atomically encrypted and persisted back into Dao's SQLite DB.
 */
export function createScopedOAuthCredentialStore(
  providerStore: ProviderStore,
  providerRowId: string,
  oauthProvider: OAuthProviderId,
): CredentialStore {
  let chain: Promise<unknown> = Promise.resolve()

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = chain.then(fn, fn)
    chain = next.then(() => undefined, () => undefined)
    return next
  }

  return {
    async read(providerId: string, _options?: AuthOperationOptions): Promise<Credential | undefined> {
      if (providerId !== oauthProvider) return undefined
      return providerStore.getOAuthCredential(providerRowId) ?? undefined
    },
    async list(_options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
      const cred = providerStore.getOAuthCredential(providerRowId)
      return cred ? [{ providerId: oauthProvider, type: 'oauth' }] : []
    },
    async modify(
      providerId: string,
      fn: (current: Credential | undefined) => Promise<Credential | undefined>,
      _options?: AuthOperationOptions,
    ): Promise<Credential | undefined> {
      if (providerId !== oauthProvider) return undefined
      return await enqueue(async () => {
        const current = providerStore.getOAuthCredential(providerRowId) ?? undefined
        const updated = await fn(current)
        if (updated && updated.type === 'oauth') {
          providerStore.updateOAuthCredential(providerRowId, updated)
          return updated
        }
        return updated ?? current
      })
    },
    async delete(_providerId: string, _options?: AuthOperationOptions): Promise<void> {
      // Never delete persisted provider rows automatically from ephemeral session runtimes.
    },
  }
}

interface InternalFlow {
  state: OAuthFlowState
  controller: AbortController
  pendingInput: {
    resolve: (val: string) => void
    reject: (err: Error) => void
  } | null
  notifyReadyWaiters: Array<() => void>
  cleanupTimer: NodeJS.Timeout
}

export function createOAuthManager(options: {
  provider: ProviderStore
  executorDisplayName: string
  onProviderConfigured?: () => void
}) {
  const { provider, executorDisplayName, onProviderConfigured } = options
  const flows = new Map<string, InternalFlow>()

  function getCatalogDef(id: OAuthProviderId): OAuthCatalogDef {
    const def = OAUTH_CATALOG.find(item => item.id === id)
    if (!def) throw new Error(`不支持的账号登录类型: ${id}`)
    return def
  }

  function wakeWaiters(flow: InternalFlow) {
    const waiters = flow.notifyReadyWaiters.splice(0, flow.notifyReadyWaiters.length)
    for (const w of waiters) w()
  }

  function snapshot(flow: InternalFlow): OAuthFlowState {
    return { ...flow.state }
  }

  async function startFlow(input: {
    oauthProvider: OAuthProviderId
    method?: string
    enterpriseDomain?: string
    name?: string
    model?: string
    makePrimary?: boolean
    actor?: string
  }): Promise<OAuthFlowState> {
    if (provider.get().locked) {
      throw new Error('服务端已锁定模型配置，请联系管理员调整')
    }
    const def = getCatalogDef(input.oauthProvider)
    const selectedMethod = input.method && def.methods.some(m => m.id === input.method)
      ? input.method
      : def.defaultMethod
    const flowId = randomUUID()
    const controller = new AbortController()
    const expiresAt = Date.now() + FLOW_TTL_MS

    const flow: InternalFlow = {
      state: {
        flowId,
        providerId: def.id,
        status: 'starting',
        authUrl: null,
        instructions: null,
        userCode: null,
        verificationUri: null,
        promptType: null,
        promptMessage: null,
        promptPlaceholder: null,
        progressMessage: '正在向授权服务申请登录凭证…',
        error: null,
        entry: null,
        providerStatus: null,
        models: [],
        expiresAt,
      },
      controller,
      pendingInput: null,
      notifyReadyWaiters: [],
      cleanupTimer: setTimeout(() => {
        if (flow.state.status !== 'completed' && flow.state.status !== 'failed' && flow.state.status !== 'cancelled') {
          flow.state.status = 'failed'
          flow.state.error = '授权已超时，请重新发起登录'
          flow.pendingInput?.reject(new Error('授权已超时'))
          flow.pendingInput = null
          controller.abort(new Error('oauth-flow-timeout'))
        }
        setTimeout(() => flows.delete(flowId), 5 * 60 * 1000).unref?.()
      }, FLOW_TTL_MS),
    }
    flow.cleanupTimer.unref?.()
    flows.set(flowId, flow)

    const interaction: AuthInteraction = {
      signal: controller.signal,
      notify(event: AuthEvent) {
        if (controller.signal.aborted) return
        if (event.type === 'auth_url') {
          flow.state.authUrl = event.url
          flow.state.instructions = event.instructions ?? null
          if (flow.state.status === 'starting') flow.state.status = 'waiting_auth'
          flow.state.progressMessage = '请点击下方按钮在浏览器中完成登录授权'
          // Defer wake by one microtask so synchronous follow-up prompt('manual_code') is captured in the initial response.
          queueMicrotask(() => wakeWaiters(flow))
        } else if (event.type === 'device_code') {
          flow.state.userCode = event.userCode
          flow.state.verificationUri = event.verificationUri
          flow.state.authUrl = event.verificationUri
          flow.state.status = 'waiting_auth'
          flow.state.progressMessage = '请在浏览器中打开授权页面并输入验证码，完成后 Dao 会自动检测'
          wakeWaiters(flow)
        } else if (event.type === 'progress') {
          flow.state.progressMessage = event.message
          if (flow.state.status !== 'completed' && flow.state.status !== 'failed' && flow.state.status !== 'cancelled') {
            if (!flow.state.userCode && !flow.state.authUrl) flow.state.status = 'exchanging'
          }
        } else if (event.type === 'info') {
          flow.state.instructions = event.message
        }
      },
      async prompt(p: AuthPrompt): Promise<string> {
        if (p.type === 'select') {
          const match = p.options.find(opt => opt.id === selectedMethod)
          return match ? match.id : (p.default ?? p.options[0]?.id ?? selectedMethod)
        }
        // GitHub Copilot prompts for optional GitHub Enterprise domain before starting device code flow.
        if (p.type === 'text' && def.id === 'github-copilot' && /enterprise/i.test(p.message)) {
          return (input.enterpriseDomain ?? '').trim()
        }
        flow.state.status = 'waiting_input'
        flow.state.promptType = p.type === 'manual_code' ? 'manual_code' : 'text'
        flow.state.promptMessage = p.message
        flow.state.promptPlaceholder = p.placeholder ?? null
        wakeWaiters(flow)

        return await new Promise<string>((resolveInput, rejectInput) => {
          const onAbort = () => {
            flow.pendingInput = null
            rejectInput(new Error('登录已取消'))
          }
          const combinedSignal = p.signal
            ? AbortSignal.any([controller.signal, p.signal])
            : controller.signal
          if (combinedSignal.aborted) {
            rejectInput(new Error('登录已取消'))
            return
          }
          combinedSignal.addEventListener('abort', onAbort, { once: true })
          flow.pendingInput = {
            resolve(val: string) {
              combinedSignal.removeEventListener('abort', onAbort)
              flow.pendingInput = null
              flow.state.status = 'exchanging'
              flow.state.progressMessage = '正在验证授权并保存登录凭证…'
              resolveInput(val)
            },
            reject(err: Error) {
              combinedSignal.removeEventListener('abort', onAbort)
              flow.pendingInput = null
              rejectInput(err)
            },
          }
        })
      },
    }

    // Run Pi's official OAuth flow asynchronously so HTTP handlers stay responsive.
    void (async () => {
      const tempCreds = new InMemoryCredentialStore()
      const runtime = await ModelRuntime.create({
        modelsPath: null,
        credentials: tempCreds,
        refreshOnCreate: false,
      })
      try {
        const credential = await runtime.login(def.id, 'oauth', interaction, { agentName: 'dao' })
        if (controller.signal.aborted) return
        if (credential.type !== 'oauth') {
          throw new Error('未获取到有效的 OAuth 登录凭证')
        }
        const availableModels = await listOAuthModels(def.id, credential)
        const chosenModel = input.model?.trim()
          || (availableModels.some(m => m.id === def.defaultModel) ? def.defaultModel : availableModels[0]?.id)
          || def.defaultModel
        const existingProviders = provider.list()
        const hadConfigured = provider.get().configured
        const baseUrl = def.id === 'github-copilot'
          ? ((await runtime.getAuth(def.id))?.auth.baseUrl || def.defaultBaseUrl)
          : def.defaultBaseUrl
        const matchedPiModel = runtime.getModel(def.id, chosenModel)
        const rawApi = matchedPiModel?.api
        const api: ProviderApi = rawApi === 'anthropic-messages'
          ? 'anthropic-messages'
          : rawApi === 'openai-codex-responses'
            ? 'openai-codex-responses'
            : rawApi === 'openai-responses'
              ? 'openai-responses'
              : rawApi === 'openai-completions'
                ? 'openai-completions'
                : def.defaultApi

        const saved = provider.upsertOAuth({
          id: `oauth-${def.id}`,
          oauthProvider: def.id,
          name: input.name?.trim() || def.title,
          baseUrl,
          model: chosenModel,
          api,
          credential,
          accountHint: extractAccountHint(def.id, credential),
          roles: ['primary', 'fast', 'vision'],
          priority: (!hadConfigured || input.makePrimary || existingProviders.length === 0) ? 0 : 10,
          enabled: true,
        }, input.actor ?? 'owner')

        if (input.makePrimary || !hadConfigured) {
          provider.setPrimary(saved.id, input.actor ?? 'owner')
        }
        onProviderConfigured?.()

        flow.state.status = 'completed'
        flow.state.progressMessage = '账号授权成功，已加密保存'
        flow.state.entry = provider.list().find(p => p.id === saved.id) ?? saved
        flow.state.providerStatus = provider.status(executorDisplayName)
        flow.state.models = availableModels
        wakeWaiters(flow)
      } catch (err) {
        if (flow.state.status === 'cancelled') return
        flow.state.status = 'failed'
        const rawMsg = err instanceof Error ? err.message : String(err)
        flow.state.error = rawMsg.includes('OAuth state mismatch') || rawMsg.includes('State mismatch')
          ? '授权状态校验不匹配，请复制本次授权页的最新授权码重试'
          : rawMsg.includes('404') && def.id === 'openai-codex'
            ? '当前 OpenAI 账号未开启设备码登录，请切换为「授权链接回填」方式登录'
            : rawMsg.slice(0, 260)
        wakeWaiters(flow)
      } finally {
        await runtime.dispose().catch(() => {})
      }
    })()

    // Wait briefly for authUrl / device_code / early failure so the UI gets the code in the very first response.
    if (flow.state.status === 'starting') {
      await new Promise<void>(resolveWait => {
        const timer = setTimeout(() => {
          const idx = flow.notifyReadyWaiters.indexOf(done)
          if (idx >= 0) flow.notifyReadyWaiters.splice(idx, 1)
          resolveWait()
        }, INITIAL_EVENT_WAIT_MS)
        const done = () => {
          clearTimeout(timer)
          resolveWait()
        }
        flow.notifyReadyWaiters.push(done)
      })
    }

    return snapshot(flow)
  }

  function getFlow(flowId: string): OAuthFlowState | null {
    const flow = flows.get(flowId)
    return flow ? snapshot(flow) : null
  }

  async function submitInput(flowId: string, value: string): Promise<OAuthFlowState | null> {
    const flow = flows.get(flowId)
    if (!flow) return null
    if (!flow.pendingInput) {
      return snapshot(flow)
    }
    const trimmed = value.trim()
    if (!trimmed) throw new Error('请粘贴完整的授权码或回调链接')
    flow.pendingInput.resolve(trimmed)
    // Wait briefly so quick token exchanges return completed/failed directly!
    await new Promise<void>(resolveWait => {
      if (flow.state.status === 'completed' || flow.state.status === 'failed' || flow.state.status === 'cancelled') {
        resolveWait()
        return
      }
      const timer = setTimeout(() => {
        const idx = flow.notifyReadyWaiters.indexOf(done)
        if (idx >= 0) flow.notifyReadyWaiters.splice(idx, 1)
        resolveWait()
      }, 6_000)
      const done = () => {
        clearTimeout(timer)
        resolveWait()
      }
      flow.notifyReadyWaiters.push(done)
    })
    return snapshot(flow)
  }

  function cancelFlow(flowId: string): boolean {
    const flow = flows.get(flowId)
    if (!flow) return false
    clearTimeout(flow.cleanupTimer)
    flow.state.status = 'cancelled'
    flow.state.progressMessage = '已取消登录'
    flow.pendingInput?.reject(new Error('已取消登录'))
    flow.pendingInput = null
    flow.controller.abort(new Error('user-cancelled'))
    wakeWaiters(flow)
    flows.delete(flowId)
    return true
  }

  function close() {
    for (const id of Array.from(flows.keys())) {
      cancelFlow(id)
    }
  }

  return {
    listProviders: listOAuthProviders,
    listModels: listOAuthModels,
    startFlow,
    getFlow,
    submitInput,
    cancelFlow,
    close,
  }
}

export type OAuthManager = ReturnType<typeof createOAuthManager>
