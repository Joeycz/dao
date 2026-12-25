import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import Fastify from 'fastify'
import cookie from '@fastify/cookie'
import serveStatic from '@fastify/static'
import { z } from 'zod'
import type { Snapshot } from '../shared/protocol.ts'
import type { Config } from './config.ts'
import type { runPi } from './pi.ts'
import { RequestError, timeline } from './timeline.ts'

const hash = (value: string) => createHash('sha256').update(value).digest()
const sessionSeconds = 30 * 86400
const sessionName = 'dao_session'
const ok = { ok: true }

export function createApp(config: Config, run: typeof runPi) {
  const app = Fastify({ bodyLimit: 128 * 1024, exposeHeadRoutes: false })
  const { origin, socket, token, model, apiKey, dataDir } = config
  const db = new DatabaseSync(join(dataDir, 'dao.db'))
  db.exec(`
    PRAGMA locking_mode=EXCLUSIVE;
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, expires INTEGER NOT NULL);
  `)
  const sessionId = (value: string) => hash(token + value).toString('hex')
  const sessionExpiry = db.prepare('SELECT expires FROM sessions WHERE id = ?')
  const streams = new Map<ServerResponse, { id: string; expires: number }>()
  const queue = timeline(db, config, run, job => {
    if (!streams.size) return
    const event = 'event: job\ndata: ' + JSON.stringify(job) + '\n\n'
    for (const [stream, session] of streams) {
      if (session.expires <= Date.now() || stream.writableNeedDrain) stream.end()
      else stream.write(event)
    }
  })
  const instanceId = hash('instance:' + token).toString('hex')
  const snapshot = (): Snapshot => ({ instanceId, model, configured: !!apiKey, jobs: queue.all() })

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
      ? h.host === 'localhost' && h['x-forwarded-host'] === origin.host && h['tailscale-user-login'] === 'owner@dao.invalid'
      : h.host === origin.host && !h['tailscale-user-login'] && !h['x-forwarded-host']
    if (!validHost || (h.origin !== undefined && h.origin !== origin.origin)) {
      throw new RequestError(403, '访问来源未获授权')
    }
    if (req.method === 'POST') {
      if (!h['x-dao-client'] || h['sec-fetch-site'] === 'cross-site') throw new RequestError(403, '请求来源无效')
      if (!z.uuidv4().safeParse(h['idempotency-key']).success) throw new RequestError(400, '缺少有效的请求标识')
    }
  })
  app.setErrorHandler((error, _req, reply) => {
    if (error instanceof RequestError) return reply.code(error.statusCode).send({ error: error.message })
    if (error instanceof z.ZodError) return reply.code(400).send({ error: '请求参数无效' })
    const code = (error as { statusCode?: number }).statusCode ?? 500
    return reply.code(code).send({ error: code < 500 ? '请求格式无效' : '服务端操作失败' })
  })

  app.post('/api/pair', async (req, reply) => {
    const body = z.object({ token: z.string() }).parse(req.body)
    if (!timingSafeEqual(hash(body.token), hash(token))) throw new RequestError(401, '配对密钥错误')
    const value = randomBytes(32).toString('base64url')
    db.prepare('DELETE FROM sessions WHERE expires <= ?').run(Date.now())
    db.prepare('INSERT INTO sessions VALUES (?, ?)').run(sessionId(value), Date.now() + sessionSeconds * 1000)
    reply.setCookie(sessionName, value, {
      httpOnly: true, sameSite: 'strict', secure: origin.protocol === 'https:', path: '/api', maxAge: sessionSeconds,
    })
    return ok
  })

  app.register(async api => {
    api.addHook('onRequest', async req => {
      const id = sessionId(req.cookies[sessionName] ?? '')
      if (!(Number(sessionExpiry.get(id)?.expires) > Date.now())) throw new RequestError(401, '请先配对')
    })
    api.post('/logout', async (req, reply) => {
      const id = sessionId(req.cookies[sessionName]!)
      db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
      for (const [stream, session] of streams) if (session.id === id) stream.end()
      reply.clearCookie(sessionName, { path: '/api' })
      return ok
    })
    api.get('/state', async () => snapshot())
    api.get('/events', async (req, reply) => {
      const id = sessionId(req.cookies[sessionName]!)
      const expires = Number(sessionExpiry.get(id)?.expires)
      reply.hijack()
      const stream = reply.raw
      stream.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, no-transform',
        'X-Accel-Buffering': 'no',
      })
      stream.write('data: ' + JSON.stringify(snapshot()) + '\n\n')
      streams.set(stream, { id, expires })
      const heartbeat = setInterval(() => {
        if (expires <= Date.now() || stream.writableNeedDrain) stream.end()
        else stream.write('event: ping\ndata: {}\n\n')
      }, 20_000)
      stream.on('close', () => {
        clearInterval(heartbeat)
        streams.delete(stream)
      })
    })
    api.post('/jobs', async req => {
      const { prompt } = z.object({ prompt: z.string().trim().min(1).max(16000) }).parse(req.body)
      queue.enqueue(req.headers['idempotency-key'] as string, prompt)
      return ok
    })
    api.post('/jobs/:id/cancel', async req => {
      queue.cancel(z.object({ id: z.uuidv4() }).parse(req.params).id)
      return ok
    })
    api.post('/approvals/:id', async req => {
      const { decision } = z.object({ decision: z.enum(['allow', 'deny']) }).parse(req.body)
      queue.decide(z.object({ id: z.uuidv4() }).parse(req.params).id, decision)
      return ok
    })
  }, { prefix: '/api' })
  app.register(serveStatic, { root: resolve(import.meta.dirname, '../web/dist') })
  app.addHook('onListen', async () => queue.start())
  app.addHook('preClose', async () => {
    for (const stream of streams.keys()) stream.end()
    await queue.stop()
  })
  app.addHook('onClose', async () => db.close())
  return app
}
