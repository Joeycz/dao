import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { ConnectorEntry, GitHubDeviceFlowState } from '../../shared/protocol.ts'
import { recordAudit } from '../db.ts'
import { assertSafeOutboundUrl } from '../net-guard.ts'
import { githubApiRequest } from './github.ts'
import {
  DEFAULT_GITHUB_API_BASE,
  type ConnectorStore,
  type GitHubAppTokenPayload,
} from './store.ts'

export const DEFAULT_GITHUB_OAUTH_BASE = 'https://github.com'
export const GITHUB_APP_RENEW_BEFORE_MS = 60 * 60 * 1000 // renew 1 hour before 8h expiry

const CLIENT_ID_RE = /^(?:Iv1\.[0-9a-f]{16}|Iv23[A-Za-z0-9]{16})$/
const APP_SLUG_RE = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,33}$/

export interface GitHubAppIdentity {
  slug: string
  clientId: string
  isDefault: boolean
}

/**
 * Dao's official default GitHub App (https://github.com/apps/dao-agents).
 * Public identifier only — no client_secret or private key is ever needed;
 * Device Flow and refresh_token renewal work purely with the public Client ID.
 * Self-hosted deployments can override via DAO_GITHUB_APP_SLUG + DAO_GITHUB_APP_CLIENT_ID,
 * or disable the built-in default with DAO_GITHUB_APP_SLUG=off.
 */
export const DEFAULT_GITHUB_APP = Object.freeze({
  slug: 'dao-agents',
  clientId: 'Iv23liGFuq3NLnnZDKeq',
})

export function getDefaultGitHubApp(env: NodeJS.ProcessEnv = process.env): GitHubAppIdentity | null {
  const slug = (env.DAO_GITHUB_APP_SLUG || '').trim().toLowerCase()
  if (slug === 'none' || slug === 'off' || slug === 'disabled') {
    return null
  }
  const clientId = (env.DAO_GITHUB_APP_CLIENT_ID || '').trim()
  if (slug && clientId && !validateGitHubAppIdentity({ slug, clientId })) {
    return { slug, clientId, isDefault: true }
  }
  return { ...DEFAULT_GITHUB_APP, isDefault: true }
}

export function validateGitHubAppIdentity(input: { slug?: string; clientId?: string }): string | null {
  const slug = String(input.slug ?? '').trim().toLowerCase()
  const clientId = String(input.clientId ?? '').trim()
  if (!slug) return '请填写 GitHub App 的 slug（即 github.com/apps/<slug> 最后一段）'
  if (!APP_SLUG_RE.test(slug)) return 'GitHub App slug 仅允许小写字母、数字和单个连字符（最多 34 位）'
  if (!clientId) return '请填写 GitHub App 的 Client ID（以 Iv23 或 Iv1. 开头，不是数字 App ID）'
  if (!CLIENT_ID_RE.test(clientId)) {
    return 'Client ID 格式不正确（GitHub App Client ID 为 20 位，以 Iv23 或 Iv1. 开头）'
  }
  return null
}

export function buildGitHubInstallUrl(slug: string): string {
  return `https://github.com/apps/${encodeURIComponent(slug)}/installations/new`
}

export function resolveEffectiveGitHubApp(
  config: { appSlug?: string; appClientId?: string } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): GitHubAppIdentity | null {
  const customSlug = (config?.appSlug || '').trim().toLowerCase()
  const customClientId = (config?.appClientId || '').trim()
  if (customSlug && customClientId && !validateGitHubAppIdentity({ slug: customSlug, clientId: customClientId })) {
    return { slug: customSlug, clientId: customClientId, isDefault: false }
  }
  return getDefaultGitHubApp(env)
}

async function postOAuthForm(
  oauthBaseUrl: string,
  path: string,
  params: Record<string, string>,
  options: { allowPrivateHttp?: boolean; signal?: AbortSignal } = {},
): Promise<Record<string, unknown>> {
  const base = (oauthBaseUrl || DEFAULT_GITHUB_OAUTH_BASE).replace(/\/+$/, '')
  const url = `${base}${path.startsWith('/') ? path : `/${path}`}`
  await assertSafeOutboundUrl(url, { allowPrivate: options.allowPrivateHttp === true })
  const timeout = AbortSignal.timeout(25_000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'dao-github-connector/1.0',
    },
    body: new URLSearchParams(params).toString(),
    signal,
  })
  const body = await res.json().catch(() => ({})) as Record<string, unknown>
  if (!res.ok && typeof body.error !== 'string') {
    throw new Error(`GitHub 授权服务返回 HTTP ${res.status}`)
  }
  return body
}

export async function fetchInstalledReposCount(
  token: string,
  apiBaseUrl: string,
  options: { allowPrivateHttp?: boolean; signal?: AbortSignal } = {},
): Promise<number | null> {
  try {
    const instRes = await githubApiRequest<{ installations?: Array<{ id: number }> }>({
      apiBaseUrl,
      token,
      path: '/user/installations?per_page=30',
      allowPrivateHttp: options.allowPrivateHttp,
      signal: options.signal,
    })
    if (!instRes.ok || !Array.isArray(instRes.data?.installations)) return null
    let total = 0
    for (const inst of instRes.data.installations) {
      const reposRes = await githubApiRequest<{ total_count?: number; repositories?: unknown[] }>({
        apiBaseUrl,
        token,
        path: `/user/installations/${inst.id}/repositories?per_page=1`,
        allowPrivateHttp: options.allowPrivateHttp,
        signal: options.signal,
      })
      if (reposRes.ok && reposRes.data) {
        total += typeof reposRes.data.total_count === 'number'
          ? reposRes.data.total_count
          : (Array.isArray(reposRes.data.repositories) ? reposRes.data.repositories.length : 0)
      }
    }
    return total
  } catch {
    return null
  }
}

export function createGitHubDeviceAuthManager(options: {
  db: DatabaseSync
  store: ConnectorStore
  allowPrivateHttp?: boolean
  env?: NodeJS.ProcessEnv
  pollMinDelayMs?: number
  renewIntervalMs?: number
}) {
  const { db, store, allowPrivateHttp } = options
  const env = options.env ?? process.env
  const renewIntervalMs = options.renewIntervalMs ?? 30 * 60 * 1000
  const flows = new Map<string, { state: GitHubDeviceFlowState; controller: AbortController }>()
  const renewLocks = new Map<string, Promise<string | null>>()
  let renewTimer: NodeJS.Timeout | null = null

  function pruneOldFlows() {
    const now = Date.now()
    for (const [id, entry] of flows.entries()) {
      if (entry.state.expiresAt + 5 * 60_000 < now) {
        entry.controller.abort()
        flows.delete(id)
      }
    }
  }

  function getFlow(flowId: string): GitHubDeviceFlowState | null {
    pruneOldFlows()
    const f = flows.get(flowId)
    return f ? { ...f.state } : null
  }

  function cancelFlow(flowId: string): boolean {
    const f = flows.get(flowId)
    if (!f) return false
    if (f.state.status === 'starting' || f.state.status === 'waiting_auth') {
      f.state.status = 'cancelled'
      f.state.progressMessage = '已取消 GitHub 登录'
      f.controller.abort(new Error('cancelled'))
    }
    return true
  }

  async function refreshGitHubAppToken(connectorId: string, force = false): Promise<string | null> {
    const existingLock = renewLocks.get(connectorId)
    if (existingLock) return await existingLock

    const run = (async () => {
      const conn = store.get(connectorId)
      if (!conn) return null
      const secret = store.getParsedSecret(connectorId)
      if (!secret) return null
      if (secret.kind === 'pat') return secret.token

      const payload = secret.payload
      const now = Date.now()
      const needsRefresh = force || (payload.expiresAt !== null && payload.expiresAt - now < GITHUB_APP_RENEW_BEFORE_MS)
      if (!needsRefresh) return payload.accessToken

      if (!payload.refreshToken) {
        if (payload.expiresAt !== null && payload.expiresAt <= now) {
          store.updateCheckStatus(connectorId, { status: 'error', error: 'GitHub 登录已过期，请重新登录' })
          return null
        }
        return payload.accessToken
      }
      if (payload.refreshExpiresAt !== null && payload.refreshExpiresAt <= now) {
        store.updateCheckStatus(connectorId, { status: 'error', error: 'GitHub 刷新令牌已过期，请重新登录' })
        return null
      }

      const oauthBaseUrl = conn.config.oauthBaseUrl || DEFAULT_GITHUB_OAUTH_BASE
      try {
        const answer = await postOAuthForm(oauthBaseUrl, '/login/oauth/access_token', {
          client_id: payload.clientId,
          grant_type: 'refresh_token',
          refresh_token: payload.refreshToken,
        }, { allowPrivateHttp })
        if (typeof answer.access_token !== 'string' || !answer.access_token) {
          const errCode = String(answer.error || 'refresh_failed')
          const errDesc = String(answer.error_description || errCode)
          store.updateCheckStatus(connectorId, {
            status: 'error',
            error: `GitHub 登录续期失败（${errDesc}），请重新登录`,
          })
          recordAudit(db, 'system', 'connector.github_refresh_failed', { id: connectorId, error: errCode })
          return payload.expiresAt && payload.expiresAt > now ? payload.accessToken : null
        }
        const refreshedAt = Date.now()
        const expiresIn = typeof answer.expires_in === 'number' ? answer.expires_in : Number(answer.expires_in || 0)
        const refreshExpiresIn = typeof answer.refresh_token_expires_in === 'number'
          ? answer.refresh_token_expires_in
          : Number(answer.refresh_token_expires_in || 0)
        const updatedPayload: GitHubAppTokenPayload = {
          type: 'github_app',
          clientId: payload.clientId,
          accessToken: answer.access_token,
          expiresAt: expiresIn > 0 ? refreshedAt + expiresIn * 1000 : null,
          refreshToken: typeof answer.refresh_token === 'string' && answer.refresh_token ? answer.refresh_token : payload.refreshToken,
          refreshExpiresAt: refreshExpiresIn > 0 ? refreshedAt + refreshExpiresIn * 1000 : payload.refreshExpiresAt,
        }
        store.saveGitHubAppToken(connectorId, updatedPayload)
        store.updateCheckStatus(connectorId, { status: 'ok', error: null })
        recordAudit(db, 'system', 'connector.github_refreshed', { id: connectorId, expiresAt: updatedPayload.expiresAt })
        return updatedPayload.accessToken
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'GitHub 令牌续期网络异常'
        if (payload.expiresAt && payload.expiresAt > now) {
          return payload.accessToken
        }
        store.updateCheckStatus(connectorId, { status: 'error', error: msg })
        return null
      }
    })()

    renewLocks.set(connectorId, run)
    try {
      return await run
    } finally {
      renewLocks.delete(connectorId)
    }
  }

  async function startDeviceLogin(input: {
    connectorId?: string
    appSlug?: string
    appClientId?: string
    readLevel?: 'auto' | 'ask' | 'never'
    writeLevel?: 'auto' | 'ask' | 'never'
    allowedRepos?: string[]
    apiBaseUrl?: string
    gitBaseUrl?: string
    oauthBaseUrl?: string
  }, actor = 'owner'): Promise<GitHubDeviceFlowState> {
    pruneOldFlows()
    const connectorId = (input.connectorId?.trim().toLowerCase() || 'github')
    const existing = store.get(connectorId)
    const effectiveConfig = {
      ...(existing?.config ?? {}),
      ...(input.appSlug ? { appSlug: input.appSlug.trim().toLowerCase() } : {}),
      ...(input.appClientId ? { appClientId: input.appClientId.trim() } : {}),
      ...(input.apiBaseUrl ? { apiBaseUrl: input.apiBaseUrl.trim() } : {}),
      ...(input.gitBaseUrl ? { gitBaseUrl: input.gitBaseUrl.trim() } : {}),
      ...(input.oauthBaseUrl ? { oauthBaseUrl: input.oauthBaseUrl.trim() } : {}),
      ...(input.allowedRepos !== undefined ? { allowedRepos: input.allowedRepos } : {}),
    }

    const app = resolveEffectiveGitHubApp(effectiveConfig, env)
    if (!app) {
      throw new Error('尚未配置 GitHub App（请填入你的 GitHub App slug 与 Client ID，或由管理员配置默认 App）')
    }

    const oauthBaseUrl = effectiveConfig.oauthBaseUrl || DEFAULT_GITHUB_OAUTH_BASE
    const apiBaseUrl = effectiveConfig.apiBaseUrl || DEFAULT_GITHUB_API_BASE
    const startRes = await postOAuthForm(oauthBaseUrl, '/login/device/code', {
      client_id: app.clientId,
    }, { allowPrivateHttp })

    const deviceCode = typeof startRes.device_code === 'string' ? startRes.device_code : ''
    const userCode = typeof startRes.user_code === 'string' ? startRes.user_code : ''
    const verificationUri = typeof startRes.verification_uri === 'string' ? startRes.verification_uri : `${oauthBaseUrl}/login/device`
    const expiresInSec = Math.max(60, Number(startRes.expires_in || 900))
    let intervalMs = options.pollMinDelayMs ?? Math.max(2_000, Number(startRes.interval || 5) * 1000)

    if (!deviceCode || !userCode) {
      const desc = String(startRes.error_description || startRes.error || 'GitHub 未返回设备授权码（请确认该 GitHub App 已开启 Device Flow）')
      throw new Error(desc)
    }

    // Cancel any previous in-flight flow for the same connector
    for (const [oldId, entry] of flows.entries()) {
      if (entry.state.connectorId === connectorId && (entry.state.status === 'starting' || entry.state.status === 'waiting_auth')) {
        cancelFlow(oldId)
      }
    }

    const flowId = randomUUID()
    const expiresAt = Date.now() + expiresInSec * 1000
    const controller = new AbortController()
    const installUrl = buildGitHubInstallUrl(app.slug)
    const state: GitHubDeviceFlowState = {
      flowId,
      connectorId,
      status: 'waiting_auth',
      userCode,
      verificationUri,
      installUrl,
      appSlug: app.slug,
      progressMessage: '请在 GitHub 页面输入上方 8 位授权码并点击确认，Dao 会自动完成连接。',
      expiresAt,
    }
    flows.set(flowId, { state, controller })
    recordAudit(db, actor, 'connector.github_device_login_started', { connectorId, appSlug: app.slug })

    // Poll GitHub in background until approved, denied, expired, or cancelled.
    void (async () => {
      try {
        while (!controller.signal.aborted && Date.now() < expiresAt) {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => {
              controller.signal.removeEventListener('abort', onAbort)
              resolve()
            }, intervalMs)
            t.unref?.()
            const onAbort = () => {
              clearTimeout(t)
              reject(new Error('cancelled'))
            }
            controller.signal.addEventListener('abort', onAbort, { once: true })
          })
          if (controller.signal.aborted) return

          const answer = await postOAuthForm(oauthBaseUrl, '/login/oauth/access_token', {
            client_id: app.clientId,
            device_code: deviceCode,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
          }, { allowPrivateHttp, signal: controller.signal })

          if (typeof answer.access_token === 'string' && answer.access_token) {
            const now = Date.now()
            const expiresIn = Number(answer.expires_in || 0)
            const refreshExpiresIn = Number(answer.refresh_token_expires_in || 0)
            const tokenPayload: GitHubAppTokenPayload = {
              type: 'github_app',
              clientId: app.clientId,
              accessToken: answer.access_token,
              expiresAt: expiresIn > 0 ? now + expiresIn * 1000 : null,
              refreshToken: typeof answer.refresh_token === 'string' && answer.refresh_token ? answer.refresh_token : null,
              refreshExpiresAt: refreshExpiresIn > 0 ? now + refreshExpiresIn * 1000 : null,
            }

            const userRes = await githubApiRequest<{ login?: string; name?: string }>({
              apiBaseUrl,
              token: tokenPayload.accessToken,
              path: '/user',
              allowPrivateHttp,
              signal: controller.signal,
            })
            if (!userRes.ok || !userRes.data?.login) {
              throw new Error(userRes.errorText || '获取 GitHub 账号信息失败')
            }

            const installedReposCount = await fetchInstalledReposCount(tokenPayload.accessToken, apiBaseUrl, {
              allowPrivateHttp,
              signal: controller.signal,
            })

            const saved: ConnectorEntry = await store.upsertGitHubApp({
              id: connectorId,
              name: existing?.name || 'GitHub',
              enabled: true,
              readLevel: input.readLevel ?? existing?.readLevel ?? 'auto',
              writeLevel: input.writeLevel ?? existing?.writeLevel ?? 'ask',
              tokenPayload,
              accountLogin: userRes.data.login,
              accountName: userRes.data.name || userRes.data.login,
              scopes: userRes.scopes,
              config: {
                ...effectiveConfig,
                appSlug: app.slug,
                appClientId: app.clientId,
                defaultOwner: effectiveConfig.defaultOwner || userRes.data.login,
              },
            }, actor)

            state.status = 'completed'
            state.accountLogin = userRes.data.login
            state.installedReposCount = installedReposCount
            state.connector = {
              ...saved,
              installUrl,
              manageInstallationsUrl: 'https://github.com/settings/installations',
              installedReposCount,
            }
            state.progressMessage = installedReposCount === 0
              ? `已登录 @${userRes.data.login}。下一步请点击下方按钮在 GitHub 挑选允许 Dao 访问的仓库。`
              : `已成功连接 GitHub 账号 @${userRes.data.login}${installedReposCount !== null ? `（已授权 ${installedReposCount} 个仓库）` : ''}。`
            recordAudit(db, actor, 'connector.github_device_login_completed', {
              connectorId,
              accountLogin: userRes.data.login,
              installedReposCount,
            })
            return
          }

          const errCode = typeof answer.error === 'string' ? answer.error : ''
          if (errCode === 'authorization_pending') continue
          if (errCode === 'slow_down') {
            const nextSec = Number(answer.interval || 0)
            intervalMs = nextSec > 0 ? nextSec * 1000 : intervalMs + 5_000
            continue
          }
          if (errCode === 'access_denied') {
            state.status = 'cancelled'
            state.error = '你在 GitHub 页面取消了本次授权'
            state.progressMessage = state.error
            return
          }
          if (errCode === 'expired_token') {
            state.status = 'failed'
            state.error = '设备授权码已过期，请重新点击连接 GitHub'
            state.progressMessage = state.error
            return
          }
          throw new Error(String(answer.error_description || errCode || 'GitHub 授权失败'))
        }
        if (!controller.signal.aborted && state.status === 'waiting_auth') {
          state.status = 'failed'
          state.error = '设备授权码已超时，请重新点击连接 GitHub'
          state.progressMessage = state.error
        }
      } catch (err) {
        if (controller.signal.aborted || state.status === 'cancelled') return
        state.status = 'failed'
        state.error = err instanceof Error ? err.message : 'GitHub 设备登录失败'
        state.progressMessage = state.error
      }
    })()

    return { ...state }
  }

  async function renewAllDue(): Promise<void> {
    const list = store.list()
    for (const conn of list) {
      if (conn.kind === 'github' && conn.enabled && conn.authMode === 'github_app') {
        await refreshGitHubAppToken(conn.id, false).catch(() => {})
      }
    }
  }

  function start() {
    if (renewTimer) return
    renewTimer = setInterval(() => {
      void renewAllDue()
    }, renewIntervalMs)
    renewTimer.unref?.()
    const warmup = setTimeout(() => {
      void renewAllDue()
    }, Math.min(15_000, renewIntervalMs))
    warmup.unref?.()
  }

  function stop() {
    if (renewTimer) {
      clearInterval(renewTimer)
      renewTimer = null
    }
    for (const [, entry] of flows.entries()) {
      entry.controller.abort()
    }
    flows.clear()
  }

  return {
    start,
    stop,
    startDeviceLogin,
    getFlow,
    cancelFlow,
    refreshGitHubAppToken,
    renewAllDue,
  }
}

export type GitHubDeviceAuthManager = ReturnType<typeof createGitHubDeviceAuthManager>
