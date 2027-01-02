import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { mkdirSync } from 'node:fs'
import type { ServerResponse } from 'node:http'
import { isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { createGzip, gzipSync } from 'node:zlib'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import serveStatic from '@fastify/static'
import { z } from 'zod'
import type { AccessLevel, ApiErrorCode, CapabilitiesResponse, HealthStatus, JobAttachment, JobsPage, MemoryCategory, ProviderApi, ProviderRole } from '../shared/protocol.ts'
import { AuthError, createAuthService, SESSION_COOKIE_NAME, SESSION_TTL_SECONDS } from './auth.ts'
import type { Config } from './config.ts'
import { listAuditEvents, openDatabase, recordAudit } from './db.ts'
import { createPiAdapter } from './executors/pi.ts'
import type { ExecutorAdapter } from './executors/types.ts'
import { compressImageBufferForModel } from './executors/workspace-tools.ts'
import { createCdpBrowserManager } from './browser/cdp.ts'
import { createBrowserInteractions } from './browser/interactions.ts'
import { createBrowserTools } from './browser/tools.ts'
import { createGitHubToolsFactory, verifyGitHubConnector } from './connectors/github.ts'
import { createGitHubDeviceAuthManager, fetchInstalledReposCount, getDefaultGitHubApp } from './connectors/github-auth.ts'
import { createConnectorStore } from './connectors/store.ts'
import { createConnectorTriggerEngine } from './connectors/triggers.ts'
import { createComputerTools } from './computer-tools.ts'
import { createDeviceChannel } from './device-channel.ts'
import { createLlmProxy } from './llm-proxy.ts'
import { createLocalCallerInspector, type LocalCallerInspector } from './localcaller.ts'
import { createMcpHost } from './mcp.ts'
import { createMemoryStore } from './memory.ts'
import { assertSafeOutboundUrl } from './net-guard.ts'
import { createAuditNotificationSink, type NotificationSink } from './notify.ts'
import { createOAuthManager } from './oauth.ts'
import { runDiagnostics } from './ops.ts'
import {
  createProviderStore,
  discoverModelsFromEndpoint,
  inferProviderApi,
  isValidOAuthProviderId,
  normalizeProviderBaseUrl,
  resolveProviderEndpointUrl,
} from './provider.ts'
import { probeSandboxHealth } from './sandbox-worker.ts'
import { createReflectionEngine, type ReflectionLlmTarget } from './reflection.ts'
import { runStorageRetention } from './retention.ts'
import { scrubSecrets } from './scrub.ts'
import { createScheduleTools } from './schedule-tools.ts'
import { createScheduler, type Scheduler } from './scheduler.ts'
import { createSecretsVault } from './secrets.ts'
import { createTimeline, RequestError, type NumberedStreamEvent } from './timeline.ts'
import { createUploadStore, isSafeInlineImageMime } from './uploads.ts'
import { createWebTools } from './web-tools.ts'

const ok = { ok: true }
const SSE_DRAIN_TIMEOUT_MS = 5_000
const SSE_HEARTBEAT_MS = 20_000

type QueuedSseItem =
  | { kind: 'event'; event: NumberedStreamEvent }
  | { kind: 'raw'; raw: string }

interface StreamClient {
  stream: ServerResponse
  sessionId: string
  expiresAt: number
  backlog: QueuedSseItem[]
  draining: boolean
  drainTimer?: NodeJS.Timeout
  heartbeat: NodeJS.Timeout
  closed: boolean
}

interface BrowserStreamClient {
  sessionId: string
  expiresAt: number
  close: () => void
}

export interface CreateAppOptions {
  executor?: ExecutorAdapter
  notify?: NotificationSink
  localCaller?: LocalCallerInspector
  allowPrivateWebFetch?: boolean
  githubDevicePollDelayMs?: number
  sessionCheckIntervalMs?: number
  rateLimit?: {
    rateWindowMs?: number
    maxAttemptsPerWindow?: number
    baseLockoutMs?: number
  }
}

const HUMAN_ONLY_POST_PATHS = [
  /^\/api\/pair$/,
  /^\/api\/pairing-codes$/,
  /^\/api\/sessions\/[^/]+\/revoke$/,
  /^\/api\/provider$/,
  /^\/api\/providers$/,
  /^\/api\/providers\/models$/,
  /^\/api\/providers\/[^/]+\/(delete|model|primary)$/,
  /^\/api\/oauth\/start$/,
  /^\/api\/oauth\/flows\/[^/]+\/(input|cancel)$/,
  /^\/api\/execution-mode$/,
  /^\/api\/approvals\/[^/]+$/,
  /^\/api\/approval-rules\/[^/]+\/delete$/,
  /^\/api\/approval-rules\/revoke-all$/,
  /^\/api\/memories$/,
  /^\/api\/memories\/[^/]+\/forget$/,
  /^\/api\/reflection\/config$/,
  /^\/api\/reflection\/run$/,
  /^\/api\/secrets$/,
  /^\/api\/secrets\/[^/]+\/delete$/,
  /^\/api\/grants\/[^/]+\/revoke$/,
  /^\/api\/grants\/revoke-all$/,
  /^\/api\/mcp$/,
  /^\/api\/mcp\/[^/]+\/(delete|reconnect)$/,
  /^\/api\/connectors$/,
  /^\/api\/connectors\/[^/]+\/(test|toggle|delete)$/,
  /^\/api\/connectors\/github\/device\/start$/,
  /^\/api\/connectors\/github\/device\/[^/]+\/cancel$/,
  /^\/api\/triggers$/,
  /^\/api\/triggers\/[^/]+\/(toggle|poll|delete)$/,
  /^\/api\/schedules$/,
  /^\/api\/schedules\/[^/]+\/(delete|run|toggle)$/,
  /^\/api\/settings\/time-zone$/,
  /^\/api\/browser\/scrub$/,
  /^\/api\/browser\/input$/,
  /^\/api\/browser\/retention$/,
  /^\/api\/browser\/takeover\/[^/]+\/complete$/,
  /^\/api\/browser\/blind-fill\/[^/]+$/,
  /^\/api\/devices\/computer\/[^/]+\/revoke$/,
]

async function probeProviderConnection(baseUrl: string, apiKey: string, api: ProviderApi = 'openai-completions') {
  let probeUrl: string
  try {
    probeUrl = resolveProviderEndpointUrl(baseUrl, '/v1/models')
  } catch (err) {
    throw new RequestError(400, err instanceof Error ? err.message : '模型接口 Base URL 无效')
  }
  const probeHeaders: Record<string, string> = api === 'anthropic-messages'
    ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' }
    : { Authorization: `Bearer ${apiKey}` }
  try {
    const probe = await fetch(probeUrl, {
      headers: probeHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(8_000),
    })
    if (probe.status >= 300 && probe.status < 400) {
      probe.body?.cancel().catch(() => {})
      throw new RequestError(400, '模型接口返回重定向（HTTP 3xx），出于凭证保护已拒绝跟随重定向，请填写最终直连 Base URL')
    }
    if (probe.status === 401 || probe.status === 403) {
      throw new RequestError(400, '模型密钥校验失败（401/403），请检查 API Key')
    }
    if (!probe.ok) {
      throw new RequestError(400, `模型接口探测返回 HTTP ${probe.status}，请检查 Base URL 是否正确`)
    }
  } catch (err) {
    if (err instanceof RequestError) throw err
    throw new RequestError(400, '无法连接模型接口，请检查 Base URL 与服务端网络')
  }
}

export function createApp(config: Config, options: CreateAppOptions = {}) {
  const app = Fastify({ bodyLimit: 128 * 1024, exposeHeadRoutes: false })
  const { origin, socket, dataDir, ownerLogin } = config

  const db = openDatabase(dataDir)
  const auth = createAuthService(db, dataDir, options.rateLimit)
  let sandboxHealthy = false
  let sandboxLastCheckAt = 0
  let sandboxProbePromise: Promise<boolean> | null = null
  async function refreshSandboxHealth(force = false): Promise<boolean> {
    if (!config.sandboxSocket) {
      sandboxHealthy = false
      return false
    }
    if (!force && Date.now() - sandboxLastCheckAt < 3_000) return sandboxHealthy
    if (!sandboxProbePromise) {
      sandboxProbePromise = probeSandboxHealth(config.sandboxSocket, 1500)
        .then(res => {
          sandboxHealthy = res.healthy
          sandboxLastCheckAt = Date.now()
          return sandboxHealthy
        })
        .catch(() => {
          sandboxHealthy = false
          sandboxLastCheckAt = Date.now()
          return false
        })
        .finally(() => { sandboxProbePromise = null })
    }
    return await sandboxProbePromise
  }
  const blockedInternalPeers = new Set<string>()
  const blockedWorkerSubnets: Array<{ net: number; mask: number }> = []
  let browserPeerLastResolveAt = 0
  let browserPeerLastFailedAt = 0
  let browserPeerResolvePromise: Promise<void> | null = null
  function normalizeRemoteIp(addr: string | undefined): string {
    if (!addr) return ''
    return addr.startsWith('::ffff:') ? addr.slice(7) : addr
  }
  function ipv4ToInt(ip: string): number | null {
    if (isIP(ip) !== 4) return null
    const parts = ip.split('.').map(Number)
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null
    return (((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0)
  }
  function recordWorkerSubnetForPeer(peerIp: string) {
    const peerInt = ipv4ToInt(peerIp)
    if (peerInt === null) return
    const ifaces = networkInterfaces()
    for (const list of Object.values(ifaces)) {
      for (const info of list ?? []) {
        if (info.family !== 'IPv4' || info.internal) continue
        const ifaceInt = ipv4ToInt(info.address)
        const maskInt = ipv4ToInt(info.netmask)
        if (ifaceInt === null || maskInt === null) continue
        const net = (ifaceInt & maskInt) >>> 0
        if (((peerInt & maskInt) >>> 0) === net) {
          if (!blockedWorkerSubnets.some(s => s.net === net && s.mask === maskInt)) {
            blockedWorkerSubnets.push({ net, mask: maskInt })
          }
        }
      }
    }
  }
  function isBlockedInternalPeerIp(remoteIp: string): boolean {
    if (!remoteIp) return false
    if (blockedInternalPeers.has(remoteIp)) return true
    const ipInt = ipv4ToInt(remoteIp)
    if (ipInt !== null) {
      for (const sub of blockedWorkerSubnets) {
        if (((ipInt & sub.mask) >>> 0) === sub.net) return true
      }
    }
    return false
  }
  async function refreshBlockedInternalPeers(force = false): Promise<void> {
    if (config.deployProfile !== 'docker-local' || !config.browserWsEndpoint) return
    const now = Date.now()
    if (!force && browserPeerLastResolveAt > 0 && now - browserPeerLastResolveAt < 10_000) return
    if (!force && browserPeerLastResolveAt === 0 && now - browserPeerLastFailedAt < 1_000) return
    if (!browserPeerResolvePromise) {
      browserPeerResolvePromise = (async () => {
        try {
          const host = new URL(config.browserWsEndpoint!).hostname.replace(/^\[|\]$/g, '')
          if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1') {
            browserPeerLastResolveAt = Date.now()
            return
          }
          if (isIP(host)) {
            blockedInternalPeers.clear()
            blockedInternalPeers.add(host)
            recordWorkerSubnetForPeer(host)
            browserPeerLastResolveAt = Date.now()
            return
          }
          const resolved = await lookup(host, { all: true })
          blockedInternalPeers.clear()
          for (const r of resolved) {
            const norm = normalizeRemoteIp(r.address)
            if (norm && norm !== '127.0.0.1' && norm !== '::1') {
              blockedInternalPeers.add(norm)
              recordWorkerSubnetForPeer(norm)
            }
          }
          if (blockedInternalPeers.size > 0) {
            browserPeerLastResolveAt = Date.now()
          } else {
            browserPeerLastFailedAt = Date.now()
          }
        } catch {
          browserPeerLastFailedAt = Date.now()
        } finally {
          browserPeerResolvePromise = null
        }
      })()
    }
    await browserPeerResolvePromise
  }
  const provider = createProviderStore(db, config, auth.sessionSecret, {
    isSandboxHealthy: () => sandboxHealthy,
  })
  const llmProxy = createLlmProxy(provider)
  const localCaller = options.localCaller ?? createLocalCallerInspector({ enabled: config.localCallerGuard })

  const clients = new Set<StreamClient>()
  const browserStreams = new Set<BrowserStreamClient>()
  let broadcastGrants: ((count: number) => void) | undefined
  let emitStreamEvent: ((ev: import('../shared/protocol.ts').StreamEventPayload) => void) | undefined
  const secrets = createSecretsVault(db, auth.sessionSecret, count => broadcastGrants?.(count))
  const connectors = createConnectorStore(db, auth.sessionSecret, {
    allowPrivateHttp: options.allowPrivateWebFetch,
  })
  const githubAuth = createGitHubDeviceAuthManager({
    db,
    store: connectors,
    allowPrivateHttp: options.allowPrivateWebFetch,
    pollMinDelayMs: options.githubDevicePollDelayMs,
  })
  const resolveGitHubToken = (id: string) => githubAuth.refreshGitHubAppToken(id)
  const githubToolsFactory = createGitHubToolsFactory({
    db,
    store: connectors,
    resolveToken: resolveGitHubToken,
    allowPrivateHttp: options.allowPrivateWebFetch,
  })
  const mcpHost = createMcpHost(db, secrets, {
    allowStdio: config.allowControlPlaneStdioMcp,
    allowPrivateHttp: options.allowPrivateWebFetch,
  })
  const workspaceDownloadsDir = join(dataDir, 'workspace', 'downloads')
  mkdirSync(workspaceDownloadsDir, { recursive: true })
  const browser = createCdpBrowserManager({
    endpoint: config.browserWsEndpoint,
    downloadPath: config.browserDownloadDir ?? (config.browserWsEndpoint ? workspaceDownloadsDir : undefined),
    hostDownloadDir: workspaceDownloadsDir,
    db,
    sensitiveSites: config.sensitiveSites,
    autoScrubMode: config.browserAutoScrubMode,
  })
  const allSecrets = () => [
    ...provider.allSecrets(),
    ...secrets.allSecretValues(),
    ...connectors.allSecretValues(),
    ...browser.getEphemeralSecrets(),
  ]

  const deviceChannel = createDeviceChannel(db, {
    isSessionActive: sessionId => auth.isSessionActive(sessionId),
  })
  const memory = createMemoryStore(db, dataDir, allSecrets)
  const notify = options.notify ?? createAuditNotificationSink(db, {
    emit: ev => emitStreamEvent?.(ev),
    pushToDesktop: n => deviceChannel.broadcastNotification(n),
  })
  const webToolsFactory = createWebTools({
    secrets,
    allowPrivateUrls: options.allowPrivateWebFetch,
    searchEndpoint: config.searchEndpoint,
  })
  const browserInteractions = createBrowserInteractions({
    db,
    browser,
    secrets,
    sensitiveSites: config.sensitiveSites,
    takeoverTimeoutMs: config.takeoverTimeoutMs,
    blindInputTimeoutMs: config.blindInputTimeoutMs,
    notify,
    emit: ev => emitStreamEvent?.(ev),
  })
  const browserTouchedTabs = new Map<string, Set<string>>()
  const browserToolsFactory = createBrowserTools({
    browser,
    interactions: browserInteractions,
    secrets,
    getExecutionMode: () => provider.get().executionMode,
    browserWorkspaceRoot: config.browserWorkspaceRoot,
    blockedPathPrefixes: config.orgPolicy.blockedPathPrefixes,
    sensitiveSites: config.sensitiveSites,
    allowPrivateUrls: options.allowPrivateWebFetch,
    onBrowserTouched: (jobId, tabId) => {
      let set = browserTouchedTabs.get(jobId)
      if (!set) {
        set = new Set<string>()
        browserTouchedTabs.set(jobId, set)
      }
      if (tabId) set.add(tabId)
      else set.add('__active__')
    },
  })
  const computerToolsFactory = createComputerTools({ deviceChannel, secrets })
  let schedulerRef: Scheduler | null = null
  const scheduleToolsFactory = createScheduleTools(() => {
    if (!schedulerRef) throw new Error('调度器尚未初始化')
    return schedulerRef
  }, { orgPolicy: config.orgPolicy })

  const executor = options.executor ?? createPiAdapter({
    dataDir,
    sandboxSocket: config.sandboxSocket,
    llmProxy,
    providerStore: provider,
    resolveProviders: (role, overrideId, opts) => provider.resolveRole(role, overrideId, opts),
    getExecutionMode: () => provider.get().executionMode,
    getTimeZone: () => schedulerRef?.getUserTimeZone() ?? null,
    getAllSecrets: allSecrets,
    extraTools: ctx => [
      ...(config.orgPolicy.denyActionKinds.includes('http.request') ? [] : webToolsFactory(ctx)),
      ...(config.orgPolicy.denyActionKinds.includes('mcp.call') ? [] : mcpHost.buildAgentTools(ctx)),
      ...(config.orgPolicy.denyActionKinds.includes('connector.action') ? [] : githubToolsFactory(ctx)),
      ...(config.orgPolicy.denyActionKinds.includes('browser.action') ? [] : browserToolsFactory(ctx)),
      ...(config.orgPolicy.denyActionKinds.includes('computer.action') ? [] : computerToolsFactory(ctx)),
      ...scheduleToolsFactory(ctx),
    ],
    compactThresholdBytes: config.compactThresholdBytes,
    maxSessionFileBytes: config.maxSessionFileBytes,
    maxScheduledToolRounds: config.maxScheduledToolRounds,
    silenceTimeoutMs: config.silenceTimeoutMs,
    retryDelaysMs: config.retryDelaysMs,
    orgPolicy: config.orgPolicy,
    memory,
  })

  function formatSse(event: NumberedStreamEvent): string {
    return `id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event.data)}\n\n`
  }

  function closeClient(client: StreamClient) {
    if (client.closed) return
    client.closed = true
    clearInterval(client.heartbeat)
    if (client.drainTimer) clearTimeout(client.drainTimer)
    clients.delete(client)
    try {
      client.stream.end()
    } catch {
      // Ignore socket errors on teardown.
    }
  }

  function scheduleDrain(client: StreamClient) {
    if (client.closed || client.draining) return
    client.draining = true
    client.drainTimer = setTimeout(() => closeClient(client), SSE_DRAIN_TIMEOUT_MS)
    client.drainTimer.unref?.()
    client.stream.once('drain', () => drainClient(client))
  }

  function drainClient(client: StreamClient) {
    if (client.closed) return
    if (client.drainTimer) {
      clearTimeout(client.drainTimer)
      client.drainTimer = undefined
    }
    client.draining = false
    while (client.backlog.length > 0 && !client.closed) {
      const next = client.backlog.shift()!
      const wire = next.kind === 'event' ? formatSse(next.event) : next.raw
      const canContinue = client.stream.write(wire)
      if (!canContinue) {
        scheduleDrain(client)
        return
      }
    }
  }

  function pushRawSse(client: StreamClient, raw: string) {
    if (client.closed) return
    if (client.expiresAt <= Date.now()) return closeClient(client)
    if (client.draining || client.backlog.length > 0 || client.stream.writableNeedDrain) {
      client.backlog.push({ kind: 'raw', raw })
      if (client.backlog.length > 200) return closeClient(client)
      scheduleDrain(client)
      return
    }
    if (!client.stream.write(raw)) {
      scheduleDrain(client)
    }
  }

  function pushToClient(client: StreamClient, event: NumberedStreamEvent) {
    if (client.closed) return
    if (client.expiresAt <= Date.now()) return closeClient(client)

    if (client.draining || client.backlog.length > 0 || client.stream.writableNeedDrain) {
      const prevItem = client.backlog.at(-1)
      const prev = prevItem?.kind === 'event' ? prevItem.event : undefined
      if (
        prev
        && (prev.type === 'job.delta' || prev.type === 'job.thinking')
        && prev.type === event.type
        && (prev.data as { jobId: string }).jobId === (event.data as { jobId: string }).jobId
      ) {
        const prevData = prev.data as { jobId: string; delta: string; updatedAt: number }
        const nextData = event.data as { jobId: string; delta: string; updatedAt: number }
        // Clone rather than mutating prev in place so the shared timeline ring buffer is never corrupted for other clients.
        client.backlog[client.backlog.length - 1] = {
          kind: 'event',
          event: {
            id: event.id,
            type: event.type,
            data: { jobId: prevData.jobId, delta: prevData.delta + nextData.delta, updatedAt: nextData.updatedAt },
          },
        }
      } else {
        client.backlog.push({ kind: 'event', event })
        if (client.backlog.length > 200) {
          return closeClient(client)
        }
      }
      scheduleDrain(client)
      return
    }

    if (!client.stream.write(formatSse(event))) {
      scheduleDrain(client)
    }
  }

  function closeSessionStreams(sessionId: string, actor = 'owner') {
    for (const client of Array.from(clients)) {
      if (client.sessionId === sessionId) closeClient(client)
    }
    for (const bs of Array.from(browserStreams)) {
      if (bs.sessionId === sessionId) bs.close()
    }
    deviceChannel.terminateSession(sessionId, actor)
  }

  function sweepRevokedOrExpiredSessions() {
    const now = Date.now()
    for (const client of Array.from(clients)) {
      if (client.expiresAt <= now || !auth.isSessionActive(client.sessionId)) {
        closeClient(client)
      }
    }
    for (const bs of Array.from(browserStreams)) {
      if (bs.expiresAt <= now || !auth.isSessionActive(bs.sessionId)) {
        bs.close()
      }
    }
    deviceChannel.sweepInvalidSessions()
  }

  const sessionSweepTimer = setInterval(sweepRevokedOrExpiredSessions, options.sessionCheckIntervalMs ?? 5_000)
  sessionSweepTimer.unref?.()

  let retentionStartupTimer: NodeJS.Timeout | null = null
  let retentionIntervalTimer: NodeJS.Timeout | null = null
  const runRetentionSweep = (forceVacuum = false) => {
    try {
      return runStorageRetention({
        db,
        dataDir,
        policy: config.storageRetention,
        forceVacuum,
        hasActiveJobs: () => Boolean(
          db.prepare("SELECT 1 FROM jobs WHERE status IN ('running', 'queued', 'waiting_approval') LIMIT 1").get(),
        ),
      })
    } catch {
      return null
    }
  }

  const timeline = createTimeline({
    db,
    config,
    executor,
    memory,
    notify,
    isConfigured: () => provider.get().configured,
    getExecutionMode: () => provider.get().executionMode,
    onEvent(event) {
      for (const client of Array.from(clients)) {
        pushToClient(client, event)
      }
    },
    async onJobDone(job) {
      const touched = browserTouchedTabs.get(job.id)
      browserTouchedTabs.delete(job.id)
      if (touched && touched.size > 0 && browser.configured()) {
        const prevActiveId = browser.status().activeTabId
        const explicitTabIds = Array.from(touched).filter(id => id !== '__active__')
        const targetIds: Array<string | undefined> = explicitTabIds.length > 0
          ? explicitTabIds.slice(0, 6)
          : [prevActiveId ?? undefined]
        const secretsNow = allSecrets()
        for (const tid of targetIds) {
          try {
            const info = tid ? browser.getTabInfo(tid) : null
            if (tid && !info) continue
            if (info && (!info.url || info.url === 'about:blank' || /^(chrome|chrome-error|devtools|edge):\/\//i.test(info.url))) continue
            const shot = await browser.screenshot(tid)
            if (!shot.url || shot.url === 'about:blank' || /^(chrome|chrome-error|devtools|edge):\/\//i.test(shot.url)) continue
            const compressedShot = await compressImageBufferForModel(Buffer.from(shot.base64Png, 'base64'), 'image/png', {
              maxWidth: 1280,
              maxHeight: 960,
              maxBytes: 140 * 1024,
              jpegQuality: 78,
            })
            timeline.saveMediaArtifact(job.id, `data:${compressedShot.mimeType};base64,${compressedShot.data}`, compressedShot.mimeType, {
              title: scrubSecrets(shot.title || '', secretsNow) || undefined,
              tabId: shot.tabId,
              pageUrl: scrubSecrets(shot.url, secretsNow),
            })
          } catch { /* best-effort final per-tab card snapshot */ }
        }
        if (prevActiveId && browser.getTabInfo(prevActiveId) && browser.status().activeTabId !== prevActiveId) {
          await browser.activateTab(prevActiveId).catch(() => {})
        }
      }
      browser.releaseJobTabs(job.id)
      if (!browser.hasActiveLeases()) {
        await browser.onTurnFinished()
      }
      try { schedulerRef?.onJobCompleted(job) } catch { /* non-fatal */ }
    },
  })

  emitStreamEvent = ev => timeline.emit(ev)
  broadcastGrants = count => {
    const ev: NumberedStreamEvent = { id: timeline.lastEventId(), type: 'grants.updated', data: { count } }
    for (const client of Array.from(clients)) {
      pushToClient(client, ev)
    }
  }

  const scheduler = createScheduler({
    db,
    dataDir,
    sandboxSocket: config.sandboxSocket,
    orgPolicy: config.orgPolicy,
    notify,
    timeline,
    getSecrets: allSecrets,
    isConfigured: () => provider.get().configured,
    getExecutionMode: () => provider.get().executionMode,
    isSandboxHealthy: () => (config.sandboxSocket ? sandboxHealthy : false),
  })
  schedulerRef = scheduler

  const reflection = createReflectionEngine({
    db,
    dataDir,
    memory,
    resolveProvider: (): ReflectionLlmTarget | null => {
      const candidates = [
        ...provider.resolveRole('fast'),
        ...provider.resolveRole('primary'),
      ]
      const picked = candidates.find(c =>
        c.authType !== 'oauth'
        && Boolean(c.apiKey)
        && (c.api === 'anthropic-messages' || c.api === 'openai-completions'),
      )
      if (!picked) return null
      return {
        baseUrl: picked.baseUrl,
        apiKey: picked.apiKey,
        model: picked.model,
        api: picked.api,
        locality: picked.locality,
      }
    },
    getTimeZone: () => scheduler.getUserTimeZone(),
    hasActiveJobs: () => Boolean(
      db.prepare("SELECT 1 FROM jobs WHERE status IN ('running', 'queued', 'waiting_approval') LIMIT 1").get(),
    ),
    getExtraSecrets: allSecrets,
  })

  const triggerEngine = createConnectorTriggerEngine({
    db,
    store: connectors,
    timeline,
    notify,
    resolveToken: resolveGitHubToken,
    allowPrivateHttp: options.allowPrivateWebFetch,
  })

  const uploads = createUploadStore(db, dataDir, { maxUploadBytes: config.maxUploadBytes })
  const oauth = createOAuthManager({
    provider,
    executorDisplayName: executor.displayName,
    onProviderConfigured: () => timeline.start(),
  })

  function extractToken(req: { headers: Record<string, string | string[] | undefined>; cookies: Record<string, string | undefined> }): string | undefined {
    const authHeader = typeof req.headers.authorization === 'string' ? req.headers.authorization : ''
    if (authHeader.startsWith('Bearer ')) return authHeader.slice(7).trim()
    return req.cookies[SESSION_COOKIE_NAME]
  }

  app.register(cookie)
  app.addHook('onRequest', async (req, reply) => {
    reply.headers({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:",
    })
    const h = req.headers
    if (config.deployProfile === 'docker-local') {
      const remoteIp = normalizeRemoteIp(req.socket?.remoteAddress)
      await refreshBlockedInternalPeers(blockedInternalPeers.size === 0)
      if (remoteIp && isBlockedInternalPeerIp(remoteIp)) {
        recordAudit(db, 'agent', 'security.internal_peer_blocked', { remoteIp, path: req.url })
        throw new RequestError(403, '禁止内部隔离容器访问控制面接口')
      }
    }
    const validHost = socket
      ? h.host === 'localhost' && h['x-forwarded-host'] === origin.host && h['tailscale-user-login'] === ownerLogin
      : h.host === origin.host && !h['tailscale-user-login'] && !h['x-forwarded-host']
    if (!validHost || (h.origin !== undefined && h.origin !== origin.origin)) {
      throw new RequestError(403, '访问来源未获授权')
    }
    if (req.method === 'POST') {
      if (!h['x-dao-client'] || h['sec-fetch-site'] === 'cross-site') throw new RequestError(403, '请求来源无效')
      if (!z.uuidv4().safeParse(h['idempotency-key']).success) throw new RequestError(400, '缺少有效的请求标识')

      const pathOnly = (req.url || '').split('?')[0] || ''
      if (config.deployProfile === 'native-local' && config.localCallerGuard && HUMAN_ONLY_POST_PATHS.some(re => re.test(pathOnly))) {
        const remotePort = req.socket?.remotePort
        const localPort = req.socket?.localPort
        if (remotePort && localPort) {
          const verdict = await localCaller.classifyTcpCaller(remotePort, localPort)
          if (verdict.role !== 'human') {
            recordAudit(db, 'agent', 'security.agent_caller_blocked', {
              path: pathOnly,
              reason: verdict.reason,
              pid: verdict.pid ?? null,
            })
            throw new RequestError(403, '该操作仅限人类在客户端执行，禁止智能体进程调用')
          }
        }
      }
    }
  })

  const COMPRESSIBLE_CONTENT_TYPE_RE = /^(?:application\/(?:json|javascript|xml)|text\/(?:html|css|plain|javascript|xml)|image\/svg\+xml)/i
  const ACCEPTS_GZIP_RE = /(?:^|,)\s*gzip\s*(?:;(?!\s*q=0(?:\.0+)?(?:\s*,|\s*$))[^,]*)?(?:,|$)/i
  app.addHook('onSend', async (req, reply, payload) => {
    if (payload == null || req.method === 'HEAD') return payload
    if (reply.statusCode < 200 || reply.statusCode >= 300 || reply.statusCode === 204 || reply.statusCode === 206) return payload
    if (req.headers.range || reply.getHeader('content-encoding')) return payload

    const acceptEncoding = typeof req.headers['accept-encoding'] === 'string' ? req.headers['accept-encoding'] : ''
    if (!ACCEPTS_GZIP_RE.test(acceptEncoding)) return payload

    const rawCt = reply.getHeader('content-type')
    const contentType = Array.isArray(rawCt) ? rawCt.join('; ') : String(rawCt ?? '')
    if (!contentType || /text\/event-stream/i.test(contentType) || !COMPRESSIBLE_CONTENT_TYPE_RE.test(contentType)) {
      return payload
    }

    const markCompressedHeaders = () => {
      reply.removeHeader('content-length')
      reply.header('content-encoding', 'gzip')
      const existingVary = reply.getHeader('vary')
      const varyStr = Array.isArray(existingVary) ? existingVary.join(', ') : String(existingVary ?? '')
      if (!/\baccept-encoding\b/i.test(varyStr)) {
        reply.header('vary', varyStr ? `${varyStr}, Accept-Encoding` : 'Accept-Encoding')
      }
      const etag = reply.getHeader('etag')
      if (typeof etag === 'string' && etag.startsWith('"')) {
        reply.header('etag', `W/${etag}`)
      }
    }

    if (typeof payload === 'string' || Buffer.isBuffer(payload)) {
      const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload
      if (buf.byteLength < 1024) return payload
      const gz = gzipSync(buf, { level: 6 })
      if (gz.byteLength >= buf.byteLength) return payload
      markCompressedHeaders()
      return gz
    }

    if (payload instanceof Readable) {
      const cl = Number(reply.getHeader('content-length') ?? 0)
      if (Number.isFinite(cl) && cl > 0 && cl < 1024) return payload
      markCompressedHeaders()
      const gz = createGzip({ level: 6 })
      payload.on('error', err => gz.destroy(err))
      return payload.pipe(gz)
    }

    return payload
  })

  function statusToErrorCode(status: number): ApiErrorCode {
    if (status === 400) return 'BAD_REQUEST'
    if (status === 401) return 'UNAUTHORIZED'
    if (status === 403) return 'FORBIDDEN'
    if (status === 404) return 'NOT_FOUND'
    if (status === 409) return 'CONFLICT'
    if (status === 422) return 'PAYLOAD_MISMATCH'
    if (status === 429) return 'RATE_LIMITED'
    if (status === 503) return 'SERVICE_UNAVAILABLE'
    return 'INTERNAL_ERROR'
  }

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof RequestError || error instanceof AuthError) {
      return reply.code(error.statusCode).send({ error: error.message, code: statusToErrorCode(error.statusCode) })
    }
    if (error instanceof z.ZodError) return reply.code(400).send({ error: '请求参数无效', code: 'BAD_REQUEST' as ApiErrorCode })
    const code = (error as { statusCode?: number }).statusCode ?? 500
    return reply.code(code).send({
      error: code < 500 ? '请求格式无效' : '服务端操作失败',
      code: statusToErrorCode(code),
    })
  })

  app.get('/api/health', async () => {
    await refreshSandboxHealth()
    const p = provider.get()
    const payload: HealthStatus = {
      ok: true,
      service: 'dao',
      version: '0.9.0',
      instanceId: auth.instanceId,
      executor: executor.displayName,
      configured: p.configured,
      providerLocked: p.locked,
      executionMode: p.executionMode,
      deployProfile: p.deployProfile,
      sandboxIsolated: p.sandboxIsolated,
      sandboxHealthy: p.sandboxHealthy,
      isolationLevel: p.isolationLevel,
    }
    return payload
  })

  app.post('/api/pair', async (req, reply) => {
    const body = z.object({
      token: z.string().trim().min(1),
      deviceName: z.string().trim().max(64).optional(),
      mode: z.enum(['cookie', 'bearer']).optional(),
    }).parse(req.body)

    const callerKey = String(req.headers['tailscale-user-login'] || req.ip || 'local')
    const mode = body.mode ?? 'cookie'
    const paired = auth.pair({
      code: body.token,
      callerKey,
      deviceName: body.deviceName,
      authType: mode,
    })

    if (mode === 'bearer') {
      return { ok: true, sessionId: paired.sessionId.slice(0, 12), accessToken: paired.rawToken, expiresAt: paired.expiresAt }
    }
    reply.setCookie(SESSION_COOKIE_NAME, paired.rawToken, {
      httpOnly: true,
      sameSite: 'strict',
      secure: origin.protocol === 'https:',
      path: '/api',
      maxAge: SESSION_TTL_SECONDS,
    })
    return { ok: true, sessionId: paired.sessionId.slice(0, 12) }
  })

  app.register(async api => {
    const reqSessions = new WeakMap<object, { id: string; expiresAt: number; authType: 'cookie' | 'bearer'; deviceName: string }>()

    api.addHook('onRequest', async req => {
      const session = auth.authenticate(extractToken(req))
      if (!session) throw new RequestError(401, '请先配对')
      reqSessions.set(req, session)
    })

    api.post('/logout', async (req, reply) => {
      const session = reqSessions.get(req)!
      auth.revokeSession(session.id, session.deviceName)
      closeSessionStreams(session.id, session.deviceName)
      reply.clearCookie(SESSION_COOKIE_NAME, { path: '/api' })
      return ok
    })

    api.get('/sessions', async req => {
      const session = reqSessions.get(req)!
      return { sessions: auth.listSessions(session.id) }
    })

    api.post('/sessions/:id/revoke', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().regex(/^[a-f0-9]{12,64}$/) }).parse(req.params)
      const revokedFullId = auth.revokeSession(id, session.deviceName)
      if (!revokedFullId) throw new RequestError(404, '设备会话不存在或已失效')
      closeSessionStreams(revokedFullId, session.deviceName)
      return ok
    })

    api.post('/pairing-codes', async req => {
      const body = z.object({
        label: z.string().trim().min(1).max(64).optional(),
        ttlMinutes: z.number().int().min(1).max(60).optional(),
      }).parse(req.body ?? {})
      const issued = auth.issuePairingCode(body.label ?? 'web-invite', (body.ttlMinutes ?? 10) * 60 * 1000)
      const connectUrl = `dao://connect?url=${encodeURIComponent(origin.origin)}&code=${encodeURIComponent(issued.code)}`
      return { ...issued, connectUrl }
    })

    api.get('/provider', async () => provider.status(executor.displayName))

    api.post('/provider', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        baseUrl: z.string().trim().url(),
        model: z.string().trim().min(1).max(128),
        api: z.enum(['openai-completions', 'anthropic-messages']).optional(),
        apiKey: z.string().trim().max(512).optional(),
        locality: z.enum(['private', 'external']).optional(),
        executionMode: z.enum(['autonomous', 'confirm-writes']).optional(),
        testConnection: z.boolean().optional(),
      }).parse(req.body)

      if (provider.get().locked) {
        throw new RequestError(403, '服务端已锁定模型配置，请联系管理员通过环境变量调整')
      }

      let normalizedUrl: string
      try {
        normalizedUrl = normalizeProviderBaseUrl(body.baseUrl)
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '模型接口 Base URL 无效')
      }

      const currentProv = provider.get()
      const currentRow = currentProv.id !== 'unconfigured' && currentProv.id !== 'env-default' && currentProv.id !== 'env-locked'
        ? provider.getById(currentProv.id)
        : undefined
      // If current primary is an OAuth subscription account, preserve it as an entry and bind API-key config to an api_key row (e.g. 'default').
      const boundRow = currentRow?.authType === 'oauth'
        ? provider.getById('default')
        : currentRow
      const boundTargetId = currentRow?.authType === 'oauth' ? 'default' : boundRow?.id
      const nextOrigin = new URL(normalizedUrl).origin
      const prevOrigin = boundRow && boundRow.authType !== 'oauth'
        ? (() => { try { return new URL(boundRow.baseUrl).origin } catch { return '' } })()
        : (currentProv.configured && currentProv.authType !== 'oauth'
          ? (() => { try { return new URL(currentProv.baseUrl).origin } catch { return '' } })()
          : '')
      const suppliedKey = body.apiKey?.trim() || ''
      if (!suppliedKey && prevOrigin && nextOrigin !== prevOrigin) {
        throw new RequestError(400, '变更模型服务地址后请重新填写对应服务的 API Key，禁止将旧密钥发送至新域名')
      }
      const fallbackApiKey = boundRow && boundRow.authType !== 'oauth'
        ? boundRow.apiKey
        : (currentProv.authType !== 'oauth' ? currentProv.apiKey : '')
      const effectiveKey = suppliedKey || fallbackApiKey
      if (!effectiveKey) throw new RequestError(400, '请填写有效的 API Key')
      const effectiveApi = body.api
        ?? (boundRow && boundRow.authType !== 'oauth' && boundRow.baseUrl === normalizedUrl ? boundRow.api : inferProviderApi(normalizedUrl))
      if (body.testConnection) await probeProviderConnection(normalizedUrl, effectiveKey, effectiveApi)

      try {
        provider.update(
          { targetId: boundTargetId, baseUrl: normalizedUrl, model: body.model, api: effectiveApi, apiKey: body.apiKey, locality: body.locality, executionMode: body.executionMode },
          session.deviceName,
        )
        if (currentRow?.authType === 'oauth') {
          provider.setPrimary('default', session.deviceName)
        }
      } catch (err) {
        if (err instanceof Error && err.message === 'LOCKED') {
          throw new RequestError(403, '服务端已锁定模型配置，请联系管理员通过环境变量调整')
        }
        throw new RequestError(400, err instanceof Error ? err.message : '模型配置无效')
      }
      timeline.start()
      return { ok: true, provider: provider.status(executor.displayName) }
    })

    api.get('/providers', async () => ({
      providers: provider.list(),
      locked: provider.get().locked,
    }))

    api.post('/providers', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        id: z.string().trim().min(1).max(64).optional(),
        name: z.string().trim().min(1).max(64).optional(),
        baseUrl: z.string().trim().url(),
        model: z.string().trim().min(1).max(128),
        api: z.enum(['openai-completions', 'anthropic-messages']).optional(),
        apiKey: z.string().trim().max(512).optional(),
        roles: z.array(z.enum(['primary', 'fast', 'vision'])).min(1).max(3).optional(),
        locality: z.enum(['private', 'external']).optional(),
        priority: z.number().int().min(0).max(999).optional(),
        enabled: z.boolean().optional(),
        testConnection: z.boolean().optional(),
      }).parse(req.body)

      if (provider.get().locked) throw new RequestError(403, '服务端已锁定模型配置')

      let normalizedUrl: string
      try {
        normalizedUrl = normalizeProviderBaseUrl(body.baseUrl)
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '模型接口 Base URL 无效')
      }

      const existingMatch = body.id ? provider.getById(body.id) : undefined
      const nextOrigin = new URL(normalizedUrl).origin
      const suppliedKey = body.apiKey?.trim() || ''
      if (!suppliedKey) {
        const reuseSource = existingMatch
        const sourceOrigin = reuseSource ? (() => { try { return new URL(reuseSource.baseUrl).origin } catch { return '' } })() : ''
        if (!reuseSource || (sourceOrigin && nextOrigin !== sourceOrigin)) {
          throw new RequestError(400, '新增模型源或变更接口域名时必须显式填写 API Key，禁止复用其他服务商密钥')
        }
      }
      const effectiveKey = suppliedKey || existingMatch!.apiKey
      if (!effectiveKey) throw new RequestError(400, '请填写有效的 API Key')
      const effectiveApi = body.api
        ?? (existingMatch && existingMatch.baseUrl === normalizedUrl ? existingMatch.api : inferProviderApi(normalizedUrl))
      if (body.testConnection) await probeProviderConnection(normalizedUrl, effectiveKey, effectiveApi)

      try {
        const saved = provider.upsert({
          id: body.id,
          name: body.name,
          baseUrl: normalizedUrl,
          model: body.model,
          api: effectiveApi,
          apiKey: body.apiKey,
          roles: body.roles as ProviderRole[] | undefined,
          locality: body.locality,
          priority: body.priority,
          enabled: body.enabled,
        }, session.deviceName)
        timeline.start()
        return { ok: true, entry: saved, provider: provider.status(executor.displayName) }
      } catch (err) {
        if (err instanceof Error && err.message === 'LOCKED') throw new RequestError(403, '服务端已锁定模型配置')
        throw new RequestError(400, err instanceof Error ? err.message : '模型配置无效')
      }
    })

    api.post('/providers/models', async req => {
      const body = z.object({
        baseUrl: z.string().trim().url().optional(),
        api: z.enum(['openai-completions', 'anthropic-messages', 'openai-codex-responses', 'openai-responses']).optional(),
        apiKey: z.string().trim().max(512).optional(),
        providerId: z.string().trim().min(1).max(64).optional(),
        oauthProvider: z.enum(['anthropic', 'openai-codex', 'github-copilot', 'kimi-coding']).optional(),
        useCurrentPrimary: z.boolean().optional(),
      }).parse(req.body ?? {})

      if (body.oauthProvider) {
        const saved = body.providerId ? provider.getById(body.providerId) : undefined
        const models = await oauth.listModels(body.oauthProvider, saved?.oauthCredential ?? null)
        return { ok: true, source: 'oauth-catalog', models }
      }

      if (body.providerId) {
        const existing = provider.getById(body.providerId)
        if (existing?.authType === 'oauth' && existing.oauthProvider) {
          const models = await oauth.listModels(existing.oauthProvider, existing.oauthCredential ?? null)
          return { ok: true, source: 'oauth-catalog', models }
        }
      }

      if (!body.baseUrl) {
        throw new RequestError(400, '请先填写服务地址')
      }

      let normalizedUrl: string
      try {
        normalizedUrl = normalizeProviderBaseUrl(body.baseUrl)
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '模型接口地址无效')
      }

      const nextOrigin = new URL(normalizedUrl).origin
      const suppliedKey = body.apiKey?.trim() || ''
      let effectiveKey = suppliedKey
      let fallbackApi = inferProviderApi(normalizedUrl)

      if (!effectiveKey) {
        const lookupId = body.providerId || (body.useCurrentPrimary ? provider.get().id : undefined)
        const saved = lookupId ? provider.getById(lookupId) : undefined
        if (saved && saved.authType === 'oauth' && saved.oauthProvider) {
          const models = await oauth.listModels(saved.oauthProvider, saved.oauthCredential ?? null)
          return { ok: true, source: 'oauth-catalog', models }
        }
        const savedUrl = saved?.baseUrl ?? (body.useCurrentPrimary ? provider.get().baseUrl : '')
        const savedKey = saved?.apiKey ?? (body.useCurrentPrimary ? provider.get().apiKey : '')
        const savedOrigin = savedUrl ? (() => { try { return new URL(savedUrl).origin } catch { return '' } })() : ''
        if (savedKey && savedOrigin && savedOrigin === nextOrigin) {
          effectiveKey = savedKey
          if (saved) fallbackApi = saved.api
        } else if (savedKey && savedOrigin && savedOrigin !== nextOrigin) {
          throw new RequestError(400, '服务地址域名已变更，请先输入该服务的访问密钥后再获取模型列表')
        }
      }

      if (!effectiveKey) {
        throw new RequestError(400, '请先填写访问密钥后再获取模型列表')
      }

      const effectiveApi = body.api ?? fallbackApi
      try {
        const result = await discoverModelsFromEndpoint(normalizedUrl, effectiveKey, effectiveApi)
        return { ok: true, source: 'remote', models: result.models }
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '获取模型列表失败')
      }
    })

    api.post('/providers/:id/model', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      const { model } = z.object({ model: z.string().trim().min(1).max(128) }).parse(req.body)
      try {
        const updated = provider.updateModel(id, model, session.deviceName)
        if (!updated) throw new RequestError(404, 'AI 服务不存在')
        timeline.start()
        return { ok: true, entry: updated, provider: provider.status(executor.displayName) }
      } catch (err) {
        if (err instanceof RequestError) throw err
        if (err instanceof Error && err.message === 'LOCKED') throw new RequestError(403, '服务端已锁定模型配置')
        throw new RequestError(400, err instanceof Error ? err.message : '更新模型失败')
      }
    })

    api.post('/providers/:id/primary', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      try {
        const updated = provider.setPrimary(id, session.deviceName)
        if (!updated) throw new RequestError(404, 'AI 服务不存在')
        timeline.start()
        return { ok: true, entry: updated, provider: provider.status(executor.displayName) }
      } catch (err) {
        if (err instanceof RequestError) throw err
        if (err instanceof Error && err.message === 'LOCKED') throw new RequestError(403, '服务端已锁定模型配置')
        throw new RequestError(400, err instanceof Error ? err.message : '切换主服务失败')
      }
    })

    // --- Subscription Account OAuth Login (Codex, Claude Code, GitHub Copilot, Kimi Code) ---
    api.get('/oauth/providers', async () => ({
      providers: await oauth.listProviders(),
      locked: provider.get().locked,
    }))

    api.post('/oauth/start', async req => {
      const session = reqSessions.get(req)!
      if (provider.get().locked) throw new RequestError(403, '服务端已锁定模型配置')
      const body = z.object({
        oauthProvider: z.enum(['anthropic', 'openai-codex', 'github-copilot', 'kimi-coding']),
        method: z.string().trim().max(32).optional(),
        enterpriseDomain: z.string().trim().max(128).optional(),
        name: z.string().trim().max(64).optional(),
        model: z.string().trim().max(128).optional(),
        makePrimary: z.boolean().optional(),
      }).parse(req.body)
      if (!isValidOAuthProviderId(body.oauthProvider)) {
        throw new RequestError(400, '不支持的账号类型')
      }
      try {
        const flow = await oauth.startFlow({ ...body, actor: session.deviceName })
        return { ok: true, flow }
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '发起账号登录失败')
      }
    })

    api.get('/oauth/flows/:id', async req => {
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const flow = oauth.getFlow(id)
      if (!flow) throw new RequestError(404, '登录会话不存在或已过期')
      return { ok: true, flow }
    })

    api.post('/oauth/flows/:id/input', async req => {
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const body = z.object({ value: z.string().trim().min(1).max(4096) }).parse(req.body)
      try {
        const flow = await oauth.submitInput(id, body.value)
        if (!flow) throw new RequestError(404, '登录会话不存在或已过期')
        return { ok: true, flow }
      } catch (err) {
        if (err instanceof RequestError) throw err
        throw new RequestError(400, err instanceof Error ? err.message : '提交授权码失败')
      }
    })

    api.post('/oauth/flows/:id/cancel', async req => {
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      oauth.cancelFlow(id)
      return ok
    })

    api.post('/providers/:id/delete', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      try {
        const removed = provider.remove(id, session.deviceName)
        if (!removed) throw new RequestError(404, '模型配置不存在')
      } catch (err) {
        if (err instanceof RequestError) throw err
        throw new RequestError(403, '服务端已锁定模型配置')
      }
      return { ok: true, provider: provider.status(executor.displayName) }
    })

    api.post('/execution-mode', async req => {
      const session = reqSessions.get(req)!
      const { mode } = z.object({ mode: z.enum(['autonomous', 'confirm-writes']) }).parse(req.body)
      try {
        provider.setExecutionMode(mode, session.deviceName)
      } catch {
        throw new RequestError(403, '当前服务器策略已锁定运行模式')
      }
      return { ok: true, provider: provider.status(executor.displayName) }
    })

    // --- 3-Tier Secrets Vault & Live Accesses ---
    api.get('/secrets', async () => ({
      secrets: secrets.list(),
      grants: secrets.listGrants(),
    }))

    api.post('/secrets', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        name: z.string().trim().min(1).max(64),
        value: z.string().max(4096).optional(),
        level: z.enum(['auto', 'ask', 'never']),
        description: z.string().max(200).optional(),
      }).parse(req.body)
      try {
        const saved = secrets.upsert({
          name: body.name,
          value: body.value,
          level: body.level as AccessLevel,
          description: body.description,
        }, session.deviceName)
        return { ok: true, secret: saved }
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '凭证保存失败')
      }
    })

    api.post('/secrets/:name/delete', async req => {
      const session = reqSessions.get(req)!
      const { name } = z.object({ name: z.string().trim().min(1).max(64) }).parse(req.params)
      if (!secrets.remove(name, session.deviceName)) throw new RequestError(404, '凭证不存在')
      return ok
    })

    api.get('/grants', async () => ({ grants: secrets.listGrants() }))

    api.post('/grants/:id/revoke', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      if (!secrets.revokeGrant(id, session.deviceName)) throw new RequestError(404, '授权租约不存在或已过期')
      return ok
    })

    api.post('/grants/revoke-all', async req => {
      const session = reqSessions.get(req)!
      const revoked = secrets.revokeAllGrants(session.deviceName)
      return { ok: true, revoked }
    })

    api.get('/approval-rules', async () => ({
      rules: timeline.listApprovalRules(),
    }))

    api.post('/approval-rules/:id/delete', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      if (!timeline.deleteApprovalRule(id, session.deviceName)) {
        throw new RequestError(404, '信任规则不存在')
      }
      return ok
    })

    api.post('/approval-rules/revoke-all', async req => {
      const session = reqSessions.get(req)!
      const revoked = timeline.revokeAllApprovalRules(session.deviceName)
      return { ok: true, revoked }
    })

    // --- Standard MCP Host ---
    api.get('/mcp', async () => ({ servers: mcpHost.list() }))

    api.post('/mcp', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        id: z.string().trim().min(1).max(64).optional(),
        name: z.string().trim().min(1).max(64),
        transport: z.enum(['stdio', 'http']),
        command: z.string().trim().max(256).optional(),
        args: z.array(z.string().max(256)).max(32).optional(),
        env: z.record(z.string(), z.string()).optional(),
        url: z.string().trim().url().optional(),
        headers: z.record(z.string(), z.string()).optional(),
        level: z.enum(['auto', 'ask', 'never']).optional(),
        enabled: z.boolean().optional(),
      }).parse(req.body)
      try {
        const entry = await mcpHost.upsert(body, session.deviceName)
        return { ok: true, server: entry }
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : 'MCP 连接器保存失败')
      }
    })

    api.post('/mcp/:id/reconnect', async req => {
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      try {
        const entry = await mcpHost.connect(id)
        return { ok: true, server: entry }
      } catch (err) {
        throw new RequestError(404, err instanceof Error ? err.message : '重连失败')
      }
    })

    api.post('/mcp/:id/delete', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      const removed = await mcpHost.remove(id, session.deviceName)
      if (!removed) throw new RequestError(404, 'MCP 连接器不存在')
      return ok
    })

    // --- Native Connectors & 0-Token Event Triggers ---
    api.get('/connectors', async () => ({
      connectors: connectors.list(),
      triggers: connectors.listTriggers(),
      defaultGitHubApp: getDefaultGitHubApp(),
    }))

    api.post('/connectors/github/device/start', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        connectorId: z.string().trim().min(1).max(64).optional(),
        appSlug: z.string().trim().max(64).optional(),
        appClientId: z.string().trim().max(64).optional(),
        readLevel: z.enum(['auto', 'ask', 'never']).optional(),
        writeLevel: z.enum(['auto', 'ask', 'never']).optional(),
        allowedRepos: z.array(z.string().max(200)).max(100).optional(),
        apiBaseUrl: z.string().max(256).optional(),
        gitBaseUrl: z.string().max(256).optional(),
        oauthBaseUrl: z.string().max(256).optional(),
      }).parse(req.body ?? {})
      try {
        const flow = await githubAuth.startDeviceLogin(body, session.deviceName)
        return { ok: true, flow }
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '启动 GitHub 设备登录失败')
      }
    })

    api.get('/connectors/github/device/:flowId', async req => {
      const { flowId } = z.object({ flowId: z.string().trim().min(1).max(80) }).parse(req.params)
      const flow = githubAuth.getFlow(flowId)
      if (!flow) throw new RequestError(404, '登录会话不存在或已过期')
      return { ok: true, flow }
    })

    api.post('/connectors/github/device/:flowId/cancel', async req => {
      const { flowId } = z.object({ flowId: z.string().trim().min(1).max(80) }).parse(req.params)
      githubAuth.cancelFlow(flowId)
      return ok
    })

    api.post('/connectors', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        id: z.string().trim().min(1).max(64).optional(),
        kind: z.enum(['github']),
        name: z.string().trim().min(1).max(64).optional(),
        enabled: z.boolean().optional(),
        readLevel: z.enum(['auto', 'ask', 'never']).optional(),
        writeLevel: z.enum(['auto', 'ask', 'never']).optional(),
        token: z.string().max(512).optional(),
        verify: z.boolean().optional(),
        config: z.object({
          apiBaseUrl: z.string().max(256).optional(),
          gitBaseUrl: z.string().max(256).optional(),
          oauthBaseUrl: z.string().max(256).optional(),
          appSlug: z.string().max(64).optional(),
          appClientId: z.string().max(64).optional(),
          allowedRepos: z.array(z.string().max(200)).max(100).optional(),
          defaultOwner: z.string().max(100).optional(),
        }).optional(),
      }).parse(req.body)
      try {
        let entry = await connectors.upsert({
          id: body.id,
          kind: body.kind,
          name: body.name,
          enabled: body.enabled,
          readLevel: body.readLevel,
          writeLevel: body.writeLevel,
          token: body.token,
          config: body.config,
        }, session.deviceName)
        if (body.verify !== false && (body.token?.trim() || entry.lastStatus !== 'ok')) {
          entry = await verifyGitHubConnector(connectors, entry.id, {
            allowPrivateHttp: options.allowPrivateWebFetch,
            resolveToken: resolveGitHubToken,
          })
        }
        return { ok: true, connector: entry }
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '连接器保存失败')
      }
    })

    api.post('/connectors/:id/test', async req => {
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      const existing = connectors.get(id)
      if (!existing) throw new RequestError(404, '连接器不存在')
      const entry = await verifyGitHubConnector(connectors, id, {
        allowPrivateHttp: options.allowPrivateWebFetch,
        resolveToken: resolveGitHubToken,
      })
      let installedReposCount: number | null = null
      if (entry.lastStatus === 'ok' && entry.authMode === 'github_app') {
        const tok = await resolveGitHubToken(id)
        if (tok) {
          installedReposCount = await fetchInstalledReposCount(tok, entry.config.apiBaseUrl || 'https://api.github.com', {
            allowPrivateHttp: options.allowPrivateWebFetch,
          })
        }
      }
      return { ok: entry.lastStatus === 'ok', connector: { ...entry, installedReposCount }, error: entry.lastError }
    })

    api.post('/connectors/:id/toggle', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      const body = z.object({ enabled: z.boolean() }).parse(req.body)
      const entry = connectors.setEnabled(id, body.enabled, session.deviceName)
      if (!entry) throw new RequestError(404, '连接器不存在')
      return { ok: true, connector: entry }
    })

    api.post('/connectors/:id/delete', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      if (!connectors.remove(id, session.deviceName)) throw new RequestError(404, '连接器不存在')
      return ok
    })

    api.get('/triggers', async () => ({ triggers: connectors.listTriggers() }))

    api.post('/triggers', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        id: z.string().trim().min(1).max(64).optional(),
        connectorId: z.string().trim().min(1).max(64).default('github'),
        name: z.string().trim().min(1).max(80),
        eventKind: z.enum(['issue_opened', 'issue_labeled', 'pr_opened', 'workflow_failed']),
        repo: z.string().trim().min(3).max(200),
        filter: z.object({
          label: z.string().max(80).optional(),
          branch: z.string().max(120).optional(),
          workflowName: z.string().max(120).optional(),
          author: z.string().max(80).optional(),
          titleContains: z.string().max(120).optional(),
        }).optional(),
        prompt: z.string().trim().min(1).max(4000),
        pollIntervalSec: z.number().int().min(1).max(86400).optional(),
        enabled: z.boolean().optional(),
      }).parse(req.body)
      try {
        const trigger = connectors.upsertTrigger(body, session.deviceName)
        return { ok: true, trigger }
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '触发器保存失败')
      }
    })

    api.post('/triggers/:id/toggle', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      const body = z.object({ enabled: z.boolean() }).parse(req.body)
      const trigger = connectors.setTriggerEnabled(id, body.enabled, session.deviceName)
      if (!trigger) throw new RequestError(404, '触发器不存在')
      return { ok: true, trigger }
    })

    api.post('/triggers/:id/poll', async req => {
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      try {
        const outcome = await triggerEngine.pollTriggerNow(id)
        return { ok: outcome.status !== 'error', outcome, trigger: connectors.getTrigger(id) }
      } catch (err) {
        const msg = err instanceof Error ? err.message : '立即检测失败'
        throw new RequestError(msg.includes('不存在') ? 404 : 400, msg)
      }
    })

    api.post('/triggers/:id/delete', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      if (!connectors.removeTrigger(id, session.deviceName)) throw new RequestError(404, '触发器不存在')
      return ok
    })

    // --- Silent Client Timezone Sync (Dreamshift cronzone pattern) ---
    api.post('/settings/time-zone', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        timeZone: z.string().trim().min(1).max(64),
      }).parse(req.body)
      try {
        const result = scheduler.setUserTimeZone(body.timeZone, session.deviceName)
        return { ok: true, ...result }
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '时区设置失败')
      }
    })

    // --- Proactive Cron & One-Shot Scheduler with Cheap Gate ---
    api.get('/schedules', async () => ({
      schedules: scheduler.list(),
      userTimeZone: scheduler.getUserTimeZone(),
    }))

    api.post('/schedules', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        id: z.string().trim().min(1).max(64).optional(),
        name: z.string().trim().min(1).max(64),
        kind: z.enum(['cron', 'once']).optional(),
        cronExpr: z.string().trim().max(64).optional(),
        runAt: z.union([z.string().trim().min(1).max(64), z.number().int().positive()]).nullable().optional(),
        timeZone: z.string().trim().max(64).nullable().optional(),
        misfirePolicy: z.enum(['run_once', 'skip']).optional(),
        gateCommand: z.string().max(1000).nullable().optional(),
        prompt: z.string().trim().min(1).max(4000),
        enabled: z.boolean().optional(),
      }).parse(req.body)
      try {
        const entry = scheduler.upsert(body, session.deviceName)
        return { ok: true, schedule: entry }
      } catch (err) {
        throw new RequestError(400, err instanceof Error ? err.message : '定时任务保存失败')
      }
    })

    api.post('/schedules/:id/toggle', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      const body = z.object({ enabled: z.boolean() }).parse(req.body)
      try {
        const entry = scheduler.toggle(id, body.enabled, session.deviceName)
        if (!entry) throw new RequestError(404, '定时任务不存在')
        return { ok: true, schedule: entry }
      } catch (err) {
        if (err instanceof RequestError) throw err
        throw new RequestError(400, err instanceof Error ? err.message : '状态切换失败')
      }
    })

    api.post('/schedules/:id/run', async req => {
      const session = reqSessions.get(req)!
      const key = req.headers['idempotency-key'] as string
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      const body = z.object({ bypassGate: z.boolean().optional() }).parse(req.body ?? {})
      const result = await timeline.runIdempotentAsync(`schedules:run:${id}`, key, { id, ...body }, async () => {
        try {
          browserInteractions.clearTakeoverCooldown()
          const outcome = await scheduler.runSchedule(id, session.deviceName, { bypassGate: body.bypassGate })
          return { ok: true, ...outcome }
        } catch (err) {
          const msg = err instanceof Error ? err.message : '定时任务执行失败'
          if (msg.includes('不存在')) throw new RequestError(404, msg)
          throw new RequestError(409, msg)
        }
      })
      return result.body
    })

    api.post('/schedules/:id/delete', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().trim().min(1).max(64) }).parse(req.params)
      if (!scheduler.remove(id, session.deviceName)) throw new RequestError(404, '定时任务不存在')
      return ok
    })

    // --- Cloud Browser Use Status, Live Takeover Stream, Blind Secret Fill & Manual Wipe ---
    api.get('/browser/status', async () => ({
      ...browser.status(),
      pendingTakeover: browserInteractions.getPendingTakeover(),
      pendingBlindInput: browserInteractions.getPendingBlindInput(),
    }))

    api.get('/browser/stream', async (req, reply) => {
      if (!browser.configured()) throw new RequestError(503, '未配置云端浏览器')
      const session = reqSessions.get(req)!
      reply.hijack()
      const stream = reply.raw
      stream.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no',
      })
      let closed = false
      let unsubscribe: (() => void) | null = null
      let entry: BrowserStreamClient
      const cleanup = () => {
        if (closed) return
        closed = true
        clearInterval(heartbeat)
        browserStreams.delete(entry)
        unsubscribe?.()
        try { stream.end() } catch { /* ignore */ }
      }
      const heartbeat = setInterval(() => {
        if (closed) return
        if (session.expiresAt <= Date.now() || !auth.isSessionActive(session.id)) {
          cleanup()
          return
        }
        if (!stream.writableNeedDrain) stream.write('event: ping\ndata: {}\n\n')
      }, 15_000)
      heartbeat.unref?.()
      entry = { sessionId: session.id, expiresAt: session.expiresAt, close: cleanup }
      browserStreams.add(entry)
      stream.on('close', cleanup)
      try {
        unsubscribe = await browser.subscribeScreencast({
          onFrame: frame => {
            if (closed || stream.writableNeedDrain) return
            stream.write(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`)
          },
          onTabs: (tabs, activeTabId) => {
            if (closed || stream.writableNeedDrain) return
            stream.write(`event: tabs\ndata: ${JSON.stringify({ tabs, activeTabId })}\n\n`)
          },
        })
        if (!closed) {
          stream.write(`event: ready\ndata: ${JSON.stringify(browser.status())}\n\n`)
        }
      } catch (err) {
        if (!closed) {
          stream.write(`event: error\ndata: ${JSON.stringify({ error: err instanceof Error ? err.message : '浏览器流连接失败' })}\n\n`)
          cleanup()
        }
      }
    })

    api.post('/browser/input', async req => {
      if (!browser.configured()) throw new RequestError(503, '未配置云端浏览器')
      const body = z.discriminatedUnion('kind', [
        z.object({
          kind: z.literal('mouse'),
          action: z.enum(['move', 'down', 'up', 'click', 'wheel']),
          x: z.number().min(0).max(4000),
          y: z.number().min(0).max(4000),
          button: z.enum(['left', 'right', 'middle']).optional(),
          deltaX: z.number().optional(),
          deltaY: z.number().optional(),
        }),
        z.object({
          kind: z.literal('key'),
          action: z.enum(['down', 'up', 'press']),
          key: z.string().min(1).max(32),
          code: z.string().max(32).optional(),
          modifiers: z.number().int().min(0).max(15).optional(),
        }),
        z.object({
          kind: z.literal('text'),
          text: z.string().max(2000),
        }),
        z.object({
          kind: z.literal('nav'),
          action: z.enum(['goto', 'back', 'forward', 'reload']),
          url: z.string().url().optional(),
        }),
        z.object({
          kind: z.literal('tab'),
          action: z.enum(['activate', 'new', 'close']),
          tabId: z.string().min(1).max(128).optional(),
          url: z.string().url().optional(),
        }),
      ]).parse(req.body)
      if ((body.kind === 'nav' || body.kind === 'tab') && body.url && body.url !== 'about:blank') {
        try {
          await assertSafeOutboundUrl(body.url, { allowPrivate: options.allowPrivateWebFetch })
        } catch (err) {
          throw new RequestError(400, err instanceof Error ? err.message : '不允许访问该目标地址')
        }
      }
      const state = await browser.dispatchHumanInput(body)
      if (state.url && /^https?:\/\//i.test(state.url)) {
        browserInteractions.clearTakeoverCooldown(state.url)
      }
      return { ok: true, ...state }
    })

    api.post('/browser/retention', async req => {
      const body = z.object({ minutes: z.number().int().min(0).max(240) }).parse(req.body)
      browser.setSensitiveRetention(body.minutes * 60 * 1000)
      return { ok: true, status: browser.status() }
    })

    api.post('/browser/takeover/:id/complete', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const body = z.object({
        completed: z.boolean().default(true),
        retainLoginMinutes: z.number().int().min(0).max(240).optional(),
        note: z.string().max(1000).optional(),
      }).parse(req.body ?? {})
      const found = await browserInteractions.resolveTakeover(id, body, session.deviceName)
      if (!found) throw new RequestError(404, '接管请求不存在或已结束')
      return ok
    })

    api.post('/browser/blind-fill/:id', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const body = z.object({
        cancelled: z.boolean().optional(),
        values: z.record(z.string(), z.string().max(2048)).optional(),
        submit: z.boolean().optional(),
        retainLoginMinutes: z.number().int().min(0).max(240).optional(),
        saveToVaultPrefix: z.string().max(40).optional(),
      }).parse(req.body ?? {})
      const res = await browserInteractions.submitBlindInput(id, body, session.deviceName)
      if (!res.ok) throw new RequestError(404, '盲填请求不存在或已结束')
      return { ok: true, result: res.result }
    })

    api.post('/browser/scrub', async req => {
      const session = reqSessions.get(req)!
      const result = await browser.scrubSensitiveState(`manual:${session.deviceName}`, 'all')
      return result
    })

    // --- Desktop Computer Use Reverse Channel & Remote Kill Switch ---
    api.get('/device/channel', async (req, reply) => {
      const session = reqSessions.get(req)!
      const query = z.object({ platform: z.string().trim().max(32).optional() }).parse(req.query)
      reply.hijack()
      const stream = reply.raw
      stream.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no',
      })
      deviceChannel.attach({
        sessionId: session.id,
        deviceName: session.deviceName,
        platform: query.platform || 'desktop',
        stream,
        sessionExpiresAt: session.expiresAt,
      })
    })

    api.post('/device/status', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        granted: z.boolean(),
        expiresAt: z.number().int().nullable(),
        platform: z.string().trim().max(32).optional(),
        driverReady: z.boolean().optional(),
        driverDetail: z.string().trim().max(200).nullable().optional(),
      }).parse(req.body)
      const updated = deviceChannel.updateDeviceStatus(session.id, body)
      if (!updated) throw new RequestError(409, '设备控制通道尚未连接')
      return { ok: true, device: updated }
    })

    api.post('/device/results/:commandId', async req => {
      const session = reqSessions.get(req)!
      const { commandId } = z.object({ commandId: z.uuidv4() }).parse(req.params)
      const body = z.object({
        ok: z.boolean(),
        output: z.string().max(100_000).optional(),
        error: z.string().max(2000).optional(),
      }).parse(req.body)
      if (!deviceChannel.submitResult(session.id, commandId, body)) {
        throw new RequestError(404, '指令不存在或已完成')
      }
      return ok
    })

    api.get('/devices/computer', async () => ({
      devices: deviceChannel.listDevices(),
    }))

    api.post('/devices/computer/:id/revoke', async req => {
      const session = reqSessions.get(req)!
      const { id } = z.object({ id: z.string().regex(/^[a-f0-9]{12,64}$/) }).parse(req.params)
      if (!deviceChannel.revokeDevice(id, session.deviceName)) {
        throw new RequestError(404, '桌面设备未在线')
      }
      return ok
    })

    // --- Mobile / Web Push Token Registration (P1-02 / P3-02) ---
    api.post('/devices/push-token', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        platform: z.enum(['ios', 'android', 'harmonyos', 'web']),
        token: z.string().trim().min(8).max(4096),
      }).parse(req.body)
      db.prepare(`
        INSERT INTO push_tokens (session_id, platform, token, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET
          platform = excluded.platform,
          token = excluded.token,
          updated_at = excluded.updated_at
      `).run(session.id, body.platform, body.token, Date.now())
      recordAudit(db, session.deviceName, 'push_token.registered', { platform: body.platform })
      return ok
    })

    api.post('/devices/push-token/delete', async req => {
      const session = reqSessions.get(req)!
      db.prepare('DELETE FROM push_tokens WHERE session_id = ?').run(session.id)
      return ok
    })

    // --- Long-Term Memories ---
    api.get('/memories', async req => {
      const query = z.object({
        category: z.enum(['user', 'project', 'decision', 'archive', 'general']).optional(),
        limit: z.coerce.number().int().min(1).max(200).optional(),
      }).parse(req.query)
      return {
        memories: memory.listMemories(query.category as MemoryCategory | undefined, query.limit ?? 50),
        compactions: memory.listCompactions(50),
        core: memory.loadCoreMemory(),
      }
    })

    api.post('/memories', async req => {
      const body = z.object({
        slug: z.string().trim().min(1).max(64),
        content: z.string().trim().min(1).max(4000),
        category: z.enum(['user', 'project', 'decision', 'general']).optional(),
      }).parse(req.body)
      const saved = memory.saveMemory({
        slug: body.slug,
        content: body.content,
        category: body.category as MemoryCategory | undefined,
      })
      return { ok: true, memory: saved }
    })

    api.post('/memories/:slug/forget', async req => {
      const { slug } = z.object({ slug: z.string().trim().min(1).max(64) }).parse(req.params)
      if (!memory.forgetMemory(slug)) throw new RequestError(404, '记忆条目不存在')
      reflection.onMemoryForgotten(slug)
      return ok
    })

    // --- Evidence-Based Daily Self-Reflection & Experience Distillation ---
    api.get('/reflection', async () => reflection.getStatus())

    api.post('/reflection/config', async req => {
      const session = reqSessions.get(req)!
      const body = z.object({
        enabled: z.boolean().optional(),
        hour: z.number().int().min(0).max(23).optional(),
        minute: z.number().int().min(0).max(59).optional(),
        maxDomainPlaybooks: z.number().int().min(1).max(20).optional(),
        staleDays: z.number().int().min(3).max(90).optional(),
      }).parse(req.body ?? {})
      const next = reflection.updateConfig(body, session.deviceName)
      return { ok: true, config: next }
    })

    api.post('/reflection/run', async req => {
      const session = reqSessions.get(req)!
      const key = req.headers['idempotency-key'] as string
      const body = z.object({ force: z.boolean().optional() }).parse(req.body ?? {})
      const result = await timeline.runIdempotentAsync('reflection:run', key, body, async () => {
        const lastRun = await reflection.runNow({
          trigger: 'manual',
          actor: session.deviceName,
          force: body.force ?? true,
        })
        return { ok: true, ...reflection.getStatus(), lastRun }
      })
      return result.body
    })

    api.get('/timeline/index', async req => {
      const query = z.object({
        days: z.coerce.number().int().min(1).max(365).optional(),
        q: z.string().max(120).optional(),
        tz: z.string().max(64).optional(),
      }).parse(req.query)
      return timeline.dailyIndex({
        days: query.days,
        query: query.q,
        timeZone: query.tz || scheduler.getUserTimeZone(),
      })
    })

    api.get('/jobs', async req => {
      await refreshSandboxHealth()
      const query = z.object({
        before: z.coerce.number().int().positive().optional(),
        untilSeq: z.coerce.number().int().positive().optional(),
        around: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
        includeThinking: z.enum(['0', '1', 'false', 'true']).optional(),
      }).parse(req.query)
      const includeThinking = query.includeThinking !== '0' && query.includeThinking !== 'false'
      const paged = timeline.page({
        before: query.before,
        untilSeq: query.untilSeq,
        around: query.around,
        limit: query.limit,
        includeThinking,
      })
      const p = provider.get()
      const response: JobsPage = {
        instanceId: auth.instanceId,
        executor: executor.displayName,
        model: p.model,
        baseUrl: p.baseUrl,
        api: p.api,
        userTimeZone: scheduler.getUserTimeZone(),
        configured: p.configured,
        providerLocked: p.locked,
        executionMode: p.executionMode,
        deployProfile: p.deployProfile,
        sandboxIsolated: p.sandboxIsolated,
        sandboxHealthy: p.sandboxHealthy,
        isolationLevel: p.isolationLevel,
        keyHint: p.keyHint,
        providers: provider.list(),
        compactions: memory.listCompactions(50),
        browserConfigured: browser.configured(),
        pendingTakeover: browserInteractions.getPendingTakeover(),
        pendingBlindInput: browserInteractions.getPendingBlindInput(),
        pendingApprovals: timeline.listPendingApprovals(),
        lastEventId: timeline.lastEventId(),
        bootId: timeline.bootId,
        hasMore: paged.hasMore,
        nextBefore: paged.nextBefore,
        jobs: paged.jobs,
      }
      return response
    })

    api.get('/artifacts/:id', async req => {
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const artifact = timeline.getArtifact(id)
      if (!artifact) throw new RequestError(404, '产物不存在')
      return artifact
    })

    api.get('/artifacts/:id/download', async (req, reply) => {
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const artifact = timeline.getArtifact(id)
      if (!artifact) throw new RequestError(404, '交付物不存在')
      const extFromMime = (mime: string): string => {
        if (mime.includes('markdown')) return '.md'
        if (mime.includes('pdf')) return '.pdf'
        if (mime.includes('wordprocessingml')) return '.docx'
        if (mime.includes('spreadsheetml')) return '.xlsx'
        if (mime.includes('png')) return '.png'
        if (mime.includes('jpeg')) return '.jpg'
        if (mime.includes('webp')) return '.webp'
        if (mime.includes('zip')) return '.zip'
        if (mime.includes('json')) return '.json'
        if (mime.includes('csv')) return '.csv'
        return '.txt'
      }
      const rawName = (artifact.filename || `dao-deliverable-${artifact.id.slice(0, 8)}${extFromMime(artifact.mimeType)}`)
        .replace(/[/\\\r\n"]/g, '_')
        .slice(0, 120)
      const asciiFallback = rawName.replace(/[^\x20-\x7E]/g, '_') || `deliverable-${artifact.id.slice(0, 8)}`
      const encodedName = encodeURIComponent(rawName)
      let buf: Buffer
      const dataUrlMatch = artifact.content.match(/^data:[^;]+;base64,([\s\S]+)$/)
      if (dataUrlMatch) {
        buf = Buffer.from(dataUrlMatch[1]!, 'base64')
      } else {
        buf = Buffer.from(artifact.content, 'utf8')
      }
      reply
        .header('Content-Type', artifact.mimeType || 'application/octet-stream')
        .header('Content-Disposition', `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`)
        .header('X-Content-Type-Options', 'nosniff')
      return reply.send(buf)
    })

    api.get('/diagnostics', async () => {
      await refreshSandboxHealth(true)
      const p = provider.get()
      return await runDiagnostics(config, db, { providerConfigured: p.configured, model: p.model })
    })

    api.get('/capabilities', async () => {
      await refreshSandboxHealth()
      const p = provider.get()
      const payload: CapabilitiesResponse = {
        apiVersion: '1.0',
        serviceVersion: '0.9.0',
        instanceId: auth.instanceId,
        deployProfile: p.deployProfile,
        isolationLevel: p.isolationLevel,
        executionMode: p.executionMode,
        authModes: ['cookie', 'bearer'],
        sse: {
          bootId: timeline.bootId,
          heartbeatMs: SSE_HEARTBEAT_MS,
          supportsCursorReplay: true,
          supportsBootResync: true,
        },
        features: {
          browser: browser.configured(),
          browserTakeover: browser.configured(),
          browserBlindInput: browser.configured(),
          desktopComputerUse: deviceChannel.listDevices().length > 0,
          deliverables: true,
          attachments: true,
          oauthProviders: true,
          modelDiscovery: true,
          pushTokens: true,
          liveSteering: true,
          schedules: true,
          mcp: true,
          secretsVault: true,
        },
      }
      return payload
    })

    api.get('/audit', async req => {
      const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }).parse(req.query)
      return { events: listAuditEvents(db, limit ?? 50) }
    })

    api.get('/events', async (req, reply) => {
      const session = reqSessions.get(req)!
      const query = z.object({
        after: z.coerce.number().int().min(0).optional(),
        boot: z.string().trim().max(64).optional(),
      }).parse(req.query)
      const headerLastId = typeof req.headers['last-event-id'] === 'string' && /^\d+$/.test(req.headers['last-event-id'])
        ? Number(req.headers['last-event-id'])
        : undefined
      const afterId = headerLastId ?? query.after
      const bootMismatch = Boolean(query.boot && query.boot !== timeline.bootId)

      const existingForSession = Array.from(clients).filter(c => c.sessionId === session.id)
      while (existingForSession.length >= config.maxSsePerSession) {
        const oldest = existingForSession.shift()!
        closeClient(oldest)
      }

      reply.hijack()
      const stream = reply.raw
      stream.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no',
      })

      const client: StreamClient = {
        stream,
        sessionId: session.id,
        expiresAt: session.expiresAt,
        backlog: [],
        draining: false,
        closed: false,
        heartbeat: setInterval(() => {
          if (client.closed) return
          if (client.expiresAt <= Date.now() || !auth.isSessionActive(client.sessionId)) return closeClient(client)
          if (!client.draining && client.backlog.length === 0 && !stream.writableNeedDrain) {
            pushRawSse(client, 'event: ping\ndata: {}\n\n')
          }
        }, SSE_HEARTBEAT_MS),
      }
      client.heartbeat.unref?.()
      clients.add(client)
      stream.on('close', () => closeClient(client))

      const currentEventId = timeline.lastEventId()
      if (bootMismatch) {
        pushRawSse(client, `id: ${currentEventId}\nevent: resync\ndata: ${JSON.stringify({ lastEventId: currentEventId, bootId: timeline.bootId })}\n\n`)
        return
      }
      if (afterId !== undefined) {
        const missed = timeline.eventsSince(afterId)
        if (missed === null) {
          pushRawSse(client, `id: ${currentEventId}\nevent: resync\ndata: ${JSON.stringify({ lastEventId: currentEventId, bootId: timeline.bootId })}\n\n`)
          return
        }
        for (const ev of missed) {
          pushToClient(client, ev)
        }
      }
      pushRawSse(client, `id: ${currentEventId}\nevent: ready\ndata: ${JSON.stringify({ lastEventId: currentEventId, bootId: timeline.bootId })}\n\n`)
    })

    // --- Chat Attachment Uploads (scoped binary parser keeps global 128 KB JSON limit tight) ---
    api.register(async uploadApi => {
      uploadApi.addContentTypeParser(
        'application/octet-stream',
        { parseAs: 'buffer', bodyLimit: config.maxUploadBytes },
        (_req, body, done) => done(null, body),
      )

      uploadApi.post('/uploads', { bodyLimit: config.maxUploadBytes }, async req => {
        const session = reqSessions.get(req)!
        const rawBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
        const rawHeaderName = typeof req.headers['x-upload-filename'] === 'string' ? req.headers['x-upload-filename'] : ''
        let filename = 'attachment.bin'
        if (rawHeaderName) {
          try { filename = decodeURIComponent(rawHeaderName) } catch { filename = rawHeaderName }
        }
        const mimeHint = typeof req.headers['x-upload-mime'] === 'string' ? req.headers['x-upload-mime'] : undefined
        try {
          const attachment = await uploads.save({
            filename,
            mimeHint,
            data: rawBuf,
            actor: session.deviceName,
          })
          return { ok: true, attachment }
        } catch (err) {
          throw new RequestError(400, err instanceof Error ? err.message : '附件上传失败')
        }
      })
    })

    api.get('/uploads/:id/download', async (req, reply) => {
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const query = z.object({ inline: z.string().optional() }).parse(req.query)
      const loaded = await uploads.readUpload(id)
      if (!loaded) throw new RequestError(404, '附件不存在')
      const { attachment, data } = loaded
      const rawName = attachment.filename.replace(/[/\\\r\n"]/g, '_').slice(0, 120)
      const asciiFallback = rawName.replace(/[^\x20-\x7E]/g, '_') || `attachment-${id.slice(0, 8)}`
      const encodedName = encodeURIComponent(rawName)
      const allowInline = query.inline === '1' && isSafeInlineImageMime(attachment.mimeType)
      reply
        .header('Content-Type', allowInline ? attachment.mimeType : (attachment.mimeType || 'application/octet-stream'))
        .header(
          'Content-Disposition',
          allowInline
            ? `inline; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`
            : `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
        )
        .header('X-Content-Type-Options', 'nosniff')
      return reply.send(data)
    })

    api.post('/jobs', async req => {
      const session = reqSessions.get(req)!
      const key = req.headers['idempotency-key'] as string
      const body = z.object({
        prompt: z.string().trim().max(16000).optional().default(''),
        attachmentIds: z.array(z.uuidv4()).max(10).optional(),
        providerId: z.string().trim().min(1).max(64).optional(),
        allowFailover: z.boolean().optional(),
        interruptActiveUserJob: z.boolean().optional(),
      }).parse(req.body)
      if (!body.prompt && (!body.attachmentIds || body.attachmentIds.length === 0)) {
        throw new RequestError(400, '请输入内容或添加附件')
      }
      let attachments: JobAttachment[] | undefined
      if (body.attachmentIds && body.attachmentIds.length > 0) {
        try {
          attachments = uploads.resolveByIds(body.attachmentIds)
        } catch (err) {
          throw new RequestError(400, err instanceof Error ? err.message : '附件校验失败')
        }
      }
      if (body.interruptActiveUserJob) {
        const result = await timeline.runIdempotentAsync('jobs:create', key, body, async () => {
          const { job, supersededJobIds } = await timeline.supersedeAndEnqueue(key, body.prompt, body.providerId, {
            allowFailover: body.allowFailover,
            attachments,
            actor: session.deviceName,
          })
          return { ok: true, id: job.id, supersededJobIds }
        })
        return result.body
      }
      const result = timeline.runIdempotent('jobs:create', key, body, () => {
        const job = timeline.enqueue(key, body.prompt, body.providerId, {
          allowFailover: body.allowFailover,
          attachments,
        })
        return { ok: true, id: job.id }
      })
      return result.body
    })

    api.post('/jobs/:id/steer', async req => {
      const session = reqSessions.get(req)!
      const key = req.headers['idempotency-key'] as string
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const body = z.object({ note: z.string().trim().min(1).max(4000) }).parse(req.body)
      const result = await timeline.runIdempotentAsync(`jobs:steer:${id}`, key, { id, ...body }, async () => {
        await timeline.steer(id, body.note, session.deviceName)
        return ok
      })
      return result.body
    })

    api.post('/jobs/:id/cancel', async req => {
      const session = reqSessions.get(req)!
      const key = req.headers['idempotency-key'] as string
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const result = timeline.runIdempotent(`jobs:cancel:${id}`, key, { id }, () => {
        timeline.cancel(id, session.deviceName)
        return ok
      })
      return result.body
    })

    api.post('/jobs/:id/retry', async req => {
      const session = reqSessions.get(req)!
      const key = req.headers['idempotency-key'] as string
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const result = await timeline.runIdempotentAsync(`jobs:retry:${id}`, key, { id }, async () => {
        const row = db.prepare(`
          SELECT id, prompt, effective_prompt, attachments_json, source, schedule_id, schedule_name, status,
                 requested_provider_id, allow_failover, time_zone
          FROM jobs
          WHERE id = ?
        `).get(id) as {
          id: string
          prompt: string
          effective_prompt?: string | null
          attachments_json: string | null
          source: 'user' | 'schedule' | null
          schedule_id: string | null
          schedule_name: string | null
          status: string
          requested_provider_id: string | null
          allow_failover: number
          time_zone: string | null
        } | undefined
        if (!row) throw new RequestError(404, '任务不存在')
        if (row.status === 'queued' || row.status === 'running' || row.status === 'waiting') {
          throw new RequestError(409, '任务仍在执行中，无需重试')
        }
        browserInteractions.clearTakeoverCooldown()

        if (row.source === 'schedule' && row.schedule_id) {
          const schedExists = db.prepare('SELECT id FROM schedules WHERE id = ?').get(row.schedule_id) as { id: string } | undefined
          if (schedExists) {
            try {
              const outcome = await scheduler.runSchedule(row.schedule_id, session.deviceName, { bypassGate: true })
              recordAudit(db, session.deviceName, 'job.retried', { fromJobId: id, newJobId: outcome.jobId, source: 'schedule', scheduleId: row.schedule_id }, { jobId: outcome.jobId ?? id })
              return { ok: true, id: outcome.jobId, retriedFromJobId: id }
            } catch (err) {
              const msg = err instanceof Error ? err.message : '定时任务重试失败'
              throw new RequestError(409, msg)
            }
          }
        }

        let attachments: JobAttachment[] | undefined
        if (row.attachments_json) {
          try {
            const parsed = JSON.parse(row.attachments_json)
            if (Array.isArray(parsed) && parsed.length > 0) attachments = parsed as JobAttachment[]
          } catch { /* ignore malformed historical attachment metadata */ }
        }

        const retriedJob = timeline.enqueue(randomUUID(), row.prompt, row.requested_provider_id ?? undefined, {
          allowFailover: row.allow_failover !== 0,
          attachments,
          effectivePrompt: row.effective_prompt ?? null,
          timeZone: row.time_zone ?? undefined,
          source: row.source === 'schedule' ? 'schedule' : 'user',
          scheduleId: row.schedule_id ?? null,
          scheduleName: row.schedule_name ?? null,
        })
        recordAudit(db, session.deviceName, 'job.retried', { fromJobId: id, newJobId: retriedJob.id, source: row.source ?? 'user' }, { jobId: retriedJob.id })
        return { ok: true, id: retriedJob.id, retriedFromJobId: id }
      })
      return result.body
    })

    api.post('/approvals/:id', async req => {
      const session = reqSessions.get(req)!
      const key = req.headers['idempotency-key'] as string
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const body = z.object({
        decision: z.enum(['allow', 'deny']),
        actionHash: z.string().regex(/^[a-f0-9]{64}$/),
        alwaysAllow: z.boolean().optional(),
      }).parse(req.body)
      const result = timeline.runIdempotent(`approvals:decide:${id}`, key, { id, ...body }, () => {
        timeline.decide(id, body.decision, body.actionHash, session.deviceName, body.alwaysAllow === true)
        return ok
      })
      return result.body
    })
  }, { prefix: '/api' })

  app.register(serveStatic, {
    root: resolve(import.meta.dirname, '../web/dist'),
    setHeaders(reply, filePath) {
      if (filePath.includes('/assets/') || filePath.includes('\\assets\\')) {
        reply.header('Cache-Control', 'public, max-age=31536000, immutable')
      } else {
        reply.header('Cache-Control', 'no-store')
      }
    },
  })
  app.setNotFoundHandler((req, reply) => {
    const pathname = (req.url || '').split('?')[0] || ''
    if (pathname.startsWith('/api/')) {
      return reply.code(404).send({ code: 'NOT_FOUND', error: '接口不存在' })
    }
    return reply.code(404).send({ error: 'Not Found' })
  })
  app.addHook('onListen', async () => {
    await refreshSandboxHealth(true)
    void mcpHost.syncAll().catch(() => {})
    scheduler.start()
    reflection.start()
    githubAuth.start()
    triggerEngine.start()
    timeline.start()
    retentionStartupTimer = setTimeout(() => {
      retentionStartupTimer = null
      runRetentionSweep(false)
    }, 60_000)
    retentionStartupTimer.unref?.()
    retentionIntervalTimer = setInterval(() => {
      runRetentionSweep(false)
    }, 6 * 60 * 60 * 1000)
    retentionIntervalTimer.unref?.()
  })
  app.addHook('preClose', async () => {
    clearInterval(sessionSweepTimer)
    if (retentionStartupTimer) {
      clearTimeout(retentionStartupTimer)
      retentionStartupTimer = null
    }
    if (retentionIntervalTimer) {
      clearInterval(retentionIntervalTimer)
      retentionIntervalTimer = null
    }
    scheduler.stop()
    reflection.stop()
    githubAuth.stop()
    triggerEngine.stop()
    for (const client of Array.from(clients)) closeClient(client)
    for (const bs of Array.from(browserStreams)) bs.close()
    await timeline.stop()
  })
  app.addHook('onClose', async () => {
    oauth.close()
    deviceChannel.close()
    await browser.close()
    await mcpHost.close()
    await llmProxy.close()
    db.close()
  })

  return Object.assign(app, { dao: { auth, browser, browserInteractions, connectors, db, deviceChannel, githubAuth, llmProxy, mcpHost, memory, oauth, provider, reflection, runRetentionSweep, scheduler, secrets, timeline, triggerEngine, uploads } })
}
