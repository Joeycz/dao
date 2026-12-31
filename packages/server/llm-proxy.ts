import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { Readable } from 'node:stream'
import type { ProviderApi } from '../shared/protocol.ts'
import { resolveProviderEndpointUrl, type ProviderStore } from './provider.ts'

export interface LlmProxyTarget {
  baseUrl: string
  apiKey: string
  api?: ProviderApi
  onActivity?: () => void
}

export interface LlmProxyLease {
  baseUrl: string
  token: string
  revoke: () => void
}

export interface LlmProxy {
  issueLease(target?: LlmProxyTarget): Promise<LlmProxyLease>
  close(): Promise<void>
}

function safeTokenMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a)
  const bufB = Buffer.from(b)
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB)
}

/**
 * Out-of-band LLM egress proxy running inside Control Plane:
 * Executor / Pi only receives a short-lived dummy lease token bound to a specific provider target;
 * real provider API key is injected ONLY at the egress boundary and never enters tool or sandbox memory/env.
 */
export function createLlmProxy(provider: ProviderStore): LlmProxy {
  const activeLeases = new Map<string, LlmProxyTarget | null>()
  let server: Server | null = null
  let listenUrl: string | null = null

  async function ensureStarted(): Promise<string> {
    if (listenUrl) return listenUrl
    server = createServer(async (req, res) => {
      const authHeader = req.headers.authorization || ''
      const xApiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'].trim() : ''
      const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : xApiKey
      let matchedTarget: LlmProxyTarget | null | undefined
      for (const [token, target] of activeLeases.entries()) {
        if (provided && safeTokenMatch(provided, token)) {
          matchedTarget = target
          break
        }
      }
      if (matchedTarget === undefined) {
        res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'unauthorized-proxy-lease' }))
        return
      }

      const target: LlmProxyTarget | null = matchedTarget ?? (() => {
        const p = provider.get()
        return p.apiKey ? { baseUrl: p.baseUrl, apiKey: p.apiKey, api: p.api } : null
      })()
      if (!target || !target.apiKey) {
        res.writeHead(503, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'provider-not-configured' }))
        return
      }

      const incomingPath = req.url || '/'
      const upstreamUrl = resolveProviderEndpointUrl(target.baseUrl, incomingPath)

      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
      const bodyBuf = chunks.length ? Buffer.concat(chunks) : undefined

      const controller = new AbortController()
      req.on('close', () => {
        if (!res.writableEnded) controller.abort()
      })

      try {
        const upstreamHeaders: Record<string, string> = {
          'Content-Type': req.headers['content-type'] || 'application/json',
          Accept: req.headers.accept || '*/*',
        }
        if (target.api === 'anthropic-messages') {
          upstreamHeaders['x-api-key'] = target.apiKey
          upstreamHeaders['anthropic-version'] = typeof req.headers['anthropic-version'] === 'string'
            ? req.headers['anthropic-version']
            : '2023-06-01'
          if (typeof req.headers['anthropic-beta'] === 'string' && req.headers['anthropic-beta']) {
            upstreamHeaders['anthropic-beta'] = req.headers['anthropic-beta']
          }
        } else {
          upstreamHeaders.Authorization = `Bearer ${target.apiKey}`
        }

        const upstreamRes = await fetch(upstreamUrl, {
          method: req.method || 'POST',
          headers: upstreamHeaders,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
          redirect: 'manual',
          signal: controller.signal,
        })

        if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
          upstreamRes.body?.cancel().catch(() => {})
          res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({
            error: 'upstream-redirect-blocked',
            message: '模型上游接口返回重定向，出于凭证安全保护已拒绝跟随重定向',
          }))
          return
        }

        const outHeaders: Record<string, string> = {}
        const ct = upstreamRes.headers.get('content-type')
        if (ct) outHeaders['Content-Type'] = ct
        const cc = upstreamRes.headers.get('cache-control')
        if (cc) outHeaders['Cache-Control'] = cc
        target.onActivity?.()
        res.writeHead(upstreamRes.status, outHeaders)

        if (!upstreamRes.body) {
          res.end()
          return
        }
        const nodeStream = Readable.fromWeb(upstreamRes.body as unknown as import('node:stream/web').ReadableStream)
        nodeStream.on('data', () => target.onActivity?.())
        nodeStream.on('error', () => { if (!res.writableEnded) res.end() })
        nodeStream.pipe(res)
      } catch (err) {
        if (controller.signal.aborted || res.writableEnded) return
        const message = err instanceof Error ? err.message : 'upstream-proxy-error'
        res.writeHead(502, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: message }))
      }
    })

    await new Promise<void>((resolve, reject) => {
      server!.once('error', reject)
      server!.listen(0, '127.0.0.1', () => {
        server!.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('LLM 代理监听失败')
    listenUrl = `http://127.0.0.1:${addr.port}/v1`
    return listenUrl
  }

  return {
    async issueLease(target?: LlmProxyTarget): Promise<LlmProxyLease> {
      const baseUrl = await ensureStarted()
      const token = `dao-lease-${randomBytes(24).toString('base64url')}`
      activeLeases.set(token, target ?? null)
      return {
        baseUrl,
        token,
        revoke() {
          activeLeases.delete(token)
        },
      }
    },
    async close() {
      activeLeases.clear()
      if (!server) return
      const s = server
      server = null
      listenUrl = null
      await new Promise<void>(resolve => {
        s.closeAllConnections?.()
        s.close(() => resolve())
      })
    },
  }
}
