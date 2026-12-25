import type { ServerResponse } from 'node:http'
import { resolve } from 'node:path'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import serveStatic from '@fastify/static'
import { z } from 'zod'
import type { HealthStatus, JobsPage, MemoryCategory, ProviderRole } from '../shared/protocol.ts'
import { AuthError, createAuthService, SESSION_COOKIE_NAME, SESSION_TTL_SECONDS } from './auth.ts'
import type { Config } from './config.ts'
import { listAuditEvents, openDatabase, recordAudit } from './db.ts'
import { createPiAdapter } from './executors/pi.ts'
import type { ExecutorAdapter } from './executors/types.ts'
import { createLlmProxy } from './llm-proxy.ts'
import { createLocalCallerInspector, type LocalCallerInspector } from './localcaller.ts'
import { createMemoryStore } from './memory.ts'
import { createAuditNotificationSink, type NotificationSink } from './notify.ts'
import { createProviderStore } from './provider.ts'
import { createTimeline, RequestError, type NumberedStreamEvent } from './timeline.ts'

const ok = { ok: true }
const SSE_DRAIN_TIMEOUT_MS = 5_000
const SSE_HEARTBEAT_MS = 20_000

interface StreamClient {
  stream: ServerResponse
  sessionId: string
  expiresAt: number
  backlog: NumberedStreamEvent[]
  draining: boolean
  drainTimer?: NodeJS.Timeout
  heartbeat: NodeJS.Timeout
  closed: boolean
}

export interface CreateAppOptions {
  executor?: ExecutorAdapter
  notify?: NotificationSink
  localCaller?: LocalCallerInspector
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
  /^\/api\/providers\/[^/]+\/delete$/,
  /^\/api\/execution-mode$/,
  /^\/api\/approvals\/[^/]+$/,
  /^\/api\/memories$/,
  /^\/api\/memories\/[^/]+\/forget$/,
]

async function probeProviderConnection(baseUrl: string, apiKey: string) {
  const probeBase = baseUrl.replace(/\/+$/, '')
  const probeUrl = probeBase.endsWith('/v1') ? `${probeBase}/models` : `${probeBase}/v1/models`
  try {
    const probe = await fetch(probeUrl, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(8_000),
    })
    if (probe.status === 401 || probe.status === 403) {
      throw new RequestError(400, '模型密钥校验失败（401/403），请检查 API Key')
    }
    if (probe.status >= 500) {
      throw new RequestError(400, `模型上游服务返回 ${probe.status}，请稍后再试`)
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
  const provider = createProviderStore(db, config, auth.sessionSecret)
  const llmProxy = createLlmProxy(provider)
  const localCaller = options.localCaller ?? createLocalCallerInspector({ enabled: config.localCallerGuard })
  const memory = createMemoryStore(db, dataDir, () => provider.allSecrets())
  const notify = options.notify ?? createAuditNotificationSink(db)
  const executor = options.executor ?? createPiAdapter({
    dataDir,
    sandboxSocket: config.sandboxSocket,
    llmProxy,
    resolveProviders: (role, overrideId) => provider.resolveRole(role, overrideId),
    getExecutionMode: () => provider.get().executionMode,
    getAllSecrets: () => provider.allSecrets(),
    compactThresholdBytes: config.compactThresholdBytes,
    retryDelaysMs: config.retryDelaysMs,
    orgPolicy: config.orgPolicy,
    memory,
  })

  const clients = new Set<StreamClient>()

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

  function pushToClient(client: StreamClient, event: NumberedStreamEvent) {
    if (client.closed) return
    if (client.expiresAt <= Date.now()) return closeClient(client)

    // Coalesce consecutive job.delta events while waiting for slow-client drain.
    if (client.draining || client.stream.writableNeedDrain) {
      const prev = client.backlog.at(-1)
      if (
        prev && prev.type === 'job.delta' && event.type === 'job.delta'
        && (prev.data as { jobId: string }).jobId === (event.data as { jobId: string }).jobId
      ) {
        const prevData = prev.data as { jobId: string; delta: string; updatedAt: number }
        const nextData = event.data as { jobId: string; delta: string; updatedAt: number }
        prev.id = event.id
        prev.data = { jobId: prevData.jobId, delta: prevData.delta + nextData.delta, updatedAt: nextData.updatedAt }
      } else {
        client.backlog.push(event)
        if (client.backlog.length > 200) {
          return closeClient(client)
        }
      }
      if (!client.draining) {
        client.draining = true
        client.drainTimer = setTimeout(() => closeClient(client), SSE_DRAIN_TIMEOUT_MS)
        client.drainTimer.unref?.()
        client.stream.once('drain', () => {
          if (client.closed) return
          if (client.drainTimer) {
            clearTimeout(client.drainTimer)
            client.drainTimer = undefined
          }
          client.draining = false
          while (client.backlog.length && !client.closed) {
            const next = client.backlog.shift()!
            const canContinue = client.stream.write(formatSse(next))
            if (!canContinue) {
              client.draining = true
              client.drainTimer = setTimeout(() => closeClient(client), SSE_DRAIN_TIMEOUT_MS)
              client.drainTimer.unref?.()
              return
            }
          }
        })
      }
      return
    }

    const canContinue = client.stream.write(formatSse(event))
    if (!canContinue) {
      client.draining = true
      client.drainTimer = setTimeout(() => closeClient(client), SSE_DRAIN_TIMEOUT_MS)
      client.drainTimer.unref?.()
      client.stream.once('drain', () => {
        if (client.closed) return
        if (client.drainTimer) {
          clearTimeout(client.drainTimer)
          client.drainTimer = undefined
        }
        client.draining = false
        while (client.backlog.length && !client.closed) {
          const next = client.backlog.shift()!
          if (!client.stream.write(formatSse(next))) break
        }
      })
    }
  }

  function closeSessionStreams(sessionId: string) {
    for (const client of Array.from(clients)) {
      if (client.sessionId === sessionId) closeClient(client)
    }
  }

  const timeline = createTimeline({
    db,
    config,
    executor,
    memory,
    notify,
    isConfigured: () => provider.get().configured,
    onEvent(event) {
      for (const client of Array.from(clients)) {
        pushToClient(client, event)
      }
    },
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
      'Content-Security-Policy': "default-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:",
    })
    const h = req.headers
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
      if (!socket && HUMAN_ONLY_POST_PATHS.some(re => re.test(pathOnly))) {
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

  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof RequestError || error instanceof AuthError) {
      return reply.code(error.statusCode).send({ error: error.message })
    }
    if (error instanceof z.ZodError) return reply.code(400).send({ error: '请求参数无效' })
    const code = (error as { statusCode?: number }).statusCode ?? 500
    return reply.code(code).send({ error: code < 500 ? '请求格式无效' : '服务端操作失败' })
  })

  // Unauthenticated connectivity probe for Desktop / Mobile onboarding (never exposes business data or secrets).
  app.get('/api/health', async () => {
    const p = provider.get()
    const payload: HealthStatus = {
      ok: true,
      service: 'dao',
      version: '0.3.0',
      instanceId: auth.instanceId,
      executor: executor.displayName,
      configured: p.configured,
      providerLocked: p.locked,
      executionMode: p.executionMode,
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
      closeSessionStreams(session.id)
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
      closeSessionStreams(revokedFullId)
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
        apiKey: z.string().trim().max(512).optional(),
        executionMode: z.enum(['autonomous', 'confirm-writes']).optional(),
        testConnection: z.boolean().optional(),
      }).parse(req.body)

      if (provider.get().locked) {
        throw new RequestError(403, '服务端已锁定模型配置，请联系管理员通过环境变量调整')
      }

      const effectiveKey = body.apiKey && body.apiKey.trim() !== '' ? body.apiKey.trim() : provider.get().apiKey
      if (!effectiveKey) {
        throw new RequestError(400, '请填写有效的 API Key')
      }

      if (body.testConnection) {
        await probeProviderConnection(body.baseUrl, effectiveKey)
      }

      try {
        provider.update(
          { baseUrl: body.baseUrl, model: body.model, apiKey: body.apiKey, executionMode: body.executionMode },
          session.deviceName,
        )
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
        apiKey: z.string().trim().max(512).optional(),
        roles: z.array(z.enum(['primary', 'fast', 'vision'])).min(1).max(3).optional(),
        priority: z.number().int().min(0).max(999).optional(),
        enabled: z.boolean().optional(),
        testConnection: z.boolean().optional(),
      }).parse(req.body)

      if (provider.get().locked) {
        throw new RequestError(403, '服务端已锁定模型配置')
      }

      const existingMatch = body.id ? provider.resolveRole('primary', body.id).find(p => p.id === body.id) : undefined
      const effectiveKey = body.apiKey && body.apiKey.trim() !== ''
        ? body.apiKey.trim()
        : (existingMatch?.apiKey || provider.get().apiKey)
      if (!effectiveKey) throw new RequestError(400, '请填写有效的 API Key')

      if (body.testConnection) {
        await probeProviderConnection(body.baseUrl, effectiveKey)
      }

      try {
        const saved = provider.upsert({
          id: body.id,
          name: body.name,
          baseUrl: body.baseUrl,
          model: body.model,
          apiKey: body.apiKey,
          roles: body.roles as ProviderRole[] | undefined,
          priority: body.priority,
          enabled: body.enabled,
        }, session.deviceName)
        timeline.start()
        return { ok: true, entry: saved, provider: provider.status(executor.displayName) }
      } catch (err) {
        if (err instanceof Error && err.message === 'LOCKED') {
          throw new RequestError(403, '服务端已锁定模型配置')
        }
        throw new RequestError(400, err instanceof Error ? err.message : '模型配置无效')
      }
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
      const removed = memory.forgetMemory(slug)
      if (!removed) throw new RequestError(404, '记忆条目不存在')
      return ok
    })

    api.get('/jobs', async req => {
      const query = z.object({
        before: z.coerce.number().int().positive().optional(),
        limit: z.coerce.number().int().min(1).max(100).optional(),
      }).parse(req.query)
      const paged = timeline.page({ before: query.before, limit: query.limit })
      const p = provider.get()
      const response: JobsPage = {
        instanceId: auth.instanceId,
        executor: executor.displayName,
        model: p.model,
        baseUrl: p.baseUrl,
        configured: p.configured,
        providerLocked: p.locked,
        executionMode: p.executionMode,
        sandboxIsolated: p.sandboxIsolated,
        keyHint: p.keyHint,
        providers: provider.list(),
        compactions: memory.listCompactions(50),
        lastEventId: timeline.lastEventId(),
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

    api.get('/audit', async req => {
      const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(200).optional() }).parse(req.query)
      return { events: listAuditEvents(db, limit ?? 50) }
    })

    api.get('/events', async (req, reply) => {
      const session = reqSessions.get(req)!
      const query = z.object({ after: z.coerce.number().int().min(0).optional() }).parse(req.query)
      const headerLastId = typeof req.headers['last-event-id'] === 'string' && /^\d+$/.test(req.headers['last-event-id'])
        ? Number(req.headers['last-event-id'])
        : undefined
      const afterId = headerLastId ?? query.after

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
          if (client.expiresAt <= Date.now()) return closeClient(client)
          if (!client.draining && !stream.writableNeedDrain) {
            stream.write('event: ping\ndata: {}\n\n')
          }
        }, SSE_HEARTBEAT_MS),
      }
      client.heartbeat.unref?.()
      clients.add(client)
      stream.on('close', () => closeClient(client))

      const currentEventId = timeline.lastEventId()
      if (afterId !== undefined) {
        const missed = timeline.eventsSince(afterId)
        if (missed === null) {
          stream.write(`id: ${currentEventId}\nevent: resync\ndata: ${JSON.stringify({ lastEventId: currentEventId })}\n\n`)
          return
        }
        for (const ev of missed) {
          pushToClient(client, ev)
        }
      }
      stream.write(`id: ${currentEventId}\nevent: ready\ndata: ${JSON.stringify({ lastEventId: currentEventId })}\n\n`)
    })

    api.post('/jobs', async req => {
      const key = req.headers['idempotency-key'] as string
      const body = z.object({
        prompt: z.string().trim().min(1).max(16000),
        providerId: z.string().trim().min(1).max(64).optional(),
      }).parse(req.body)
      const result = timeline.runIdempotent('jobs:create', key, body, () => {
        const job = timeline.enqueue(key, body.prompt, body.providerId)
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

    api.post('/approvals/:id', async req => {
      const session = reqSessions.get(req)!
      const key = req.headers['idempotency-key'] as string
      const { id } = z.object({ id: z.uuidv4() }).parse(req.params)
      const body = z.object({
        decision: z.enum(['allow', 'deny']),
        actionHash: z.string().regex(/^[a-f0-9]{64}$/),
      }).parse(req.body)
      const result = timeline.runIdempotent(`approvals:decide:${id}`, key, { id, ...body }, () => {
        timeline.decide(id, body.decision, body.actionHash, session.deviceName)
        return ok
      })
      return result.body
    })
  }, { prefix: '/api' })

  app.register(serveStatic, { root: resolve(import.meta.dirname, '../web/dist') })
  app.addHook('onListen', async () => timeline.start())
  app.addHook('preClose', async () => {
    for (const client of Array.from(clients)) closeClient(client)
    await timeline.stop()
  })
  app.addHook('onClose', async () => {
    await llmProxy.close()
    db.close()
  })

  return Object.assign(app, { dao: { auth, db, llmProxy, memory, provider, timeline } })
}
