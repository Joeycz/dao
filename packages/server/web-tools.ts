import { isIP } from 'node:net'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { PiExtraToolContext } from './executors/pi.ts'
import { scrubSecrets } from './memory.ts'
import type { SecretsVault } from './secrets.ts'

function isPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) return true
  const ipType = isIP(lower)
  if (ipType === 4) {
    const parts = lower.split('.').map(Number)
    const [a, b] = parts
    if (a === 127 || a === 10 || a === 0) return true
    if (a === 169 && b === 254) return true
    if (a === 172 && b! >= 16 && b! <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b! >= 64 && b! <= 127) return true
  }
  if (ipType === 6) {
    if (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80')) return true
  }
  return false
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
}

export function createWebTools(options: {
  secrets: SecretsVault
  allowPrivateUrls?: boolean
  searchEndpoint?: string
}): (ctx: PiExtraToolContext) => ToolDefinition[] {
  return ctx => {
    const webFetch = defineTool({
      name: 'web_fetch',
      label: 'web_fetch',
      description: 'Fetch content from an HTTP/HTTPS URL. Supports credential://<name> handles inside request headers (injected out-of-band by the vault without exposing raw secrets).',
      parameters: Type.Object({
        url: Type.String({ description: 'Target HTTP or HTTPS URL' }),
        method: Type.Optional(Type.Union([Type.Literal('GET'), Type.Literal('POST')])),
        headers: Type.Optional(Type.Record(Type.String(), Type.String())),
        body: Type.Optional(Type.String()),
        maxChars: Type.Optional(Type.Number({ description: 'Maximum output characters (default 8000)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const parsed = new URL(params.url)
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          throw new Error('仅支持 http:// 或 https:// 协议')
        }
        if (!options.allowPrivateUrls && isPrivateHost(parsed.hostname)) {
          throw new Error('出于 SSRF 防护策略，禁止直接访问内网或本机地址')
        }

        const resolvedHeaders: Record<string, string> = {
          'User-Agent': 'DaoAgent/0.4',
        }
        for (const [k, v] of Object.entries(params.headers ?? {})) {
          resolvedHeaders[k] = await options.secrets.resolveString(v, {
            purpose: `${params.method ?? 'GET'} ${parsed.origin}${parsed.pathname}`,
            approve: ctx.hooks.approve,
          })
        }

        const res = await fetch(parsed.href, {
          method: params.method ?? 'GET',
          headers: resolvedHeaders,
          body: params.method === 'POST' ? params.body : undefined,
          signal: AbortSignal.any([ctx.hooks.signal, AbortSignal.timeout(15_000)]),
        })
        const contentType = res.headers.get('content-type') || ''
        const rawText = await res.text()
        const cleaned = /text\/html/i.test(contentType) ? stripHtml(rawText) : rawText
        const maxChars = Math.max(500, Math.min(20_000, params.maxChars ?? 8000))
        const safeText = scrubSecrets(cleaned, [
          ...ctx.getSecrets(),
          ...options.secrets.allSecretValues(),
        ]).slice(0, maxChars)

        return {
          content: [{ type: 'text', text: `HTTP ${res.status} (${contentType || 'unknown'})\n\n${safeText}` }],
          details: undefined,
        }
      },
    })

    const webSearch = defineTool({
      name: 'web_search',
      label: 'web_search',
      description: 'Search the public web for up-to-date facts, documentation, or news.',
      parameters: Type.Object({
        query: Type.String({ description: 'Search query keywords' }),
        limit: Type.Optional(Type.Number({ description: 'Number of results (1-10, default 5)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const limit = Math.max(1, Math.min(10, params.limit ?? 5))
        const endpoint = options.searchEndpoint?.trim()

        if (endpoint) {
          const url = new URL(endpoint)
          url.searchParams.set('q', params.query)
          url.searchParams.set('format', 'json')
          const res = await fetch(url.href, {
            headers: { 'User-Agent': 'DaoAgent/0.4' },
            signal: AbortSignal.any([ctx.hooks.signal, AbortSignal.timeout(12_000)]),
          })
          if (!res.ok) throw new Error(`搜索接口返回 ${res.status}`)
          const data = await res.json() as { results?: Array<{ title?: string; url?: string; content?: string; snippet?: string }> }
          const items = (data.results ?? []).slice(0, limit)
          if (!items.length) return { content: [{ type: 'text', text: '未检索到相关网页结果。' }], details: undefined }
          const formatted = items.map((r, i) => `${i + 1}. ${r.title || '无标题'}\n   URL: ${r.url || ''}\n   ${(r.content || r.snippet || '').slice(0, 220)}`).join('\n\n')
          return { content: [{ type: 'text', text: formatted }], details: undefined }
        }

        // Lightweight HTML search fallback (DuckDuckGo Lite)
        const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(params.query)}`
        const res = await fetch(url, {
          headers: { 'User-Agent': 'Mozilla/5.0 (compatible; DaoAgent/0.4)' },
          signal: AbortSignal.any([ctx.hooks.signal, AbortSignal.timeout(12_000)]),
        })
        if (!res.ok) throw new Error(`公网搜索失败（HTTP ${res.status}）`)
        const html = await res.text()
        const links = Array.from(html.matchAll(/<a[^>]+class="result-link"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi))
        const snippets = Array.from(html.matchAll(/<td[^>]+class="result-snippet"[^>]*>([\s\S]*?)<\/td>/gi))
        const results = links.slice(0, limit).map((m, i) => {
          const href = m[1] || ''
          const title = stripHtml(m[2] || '')
          const snippet = snippets[i] ? stripHtml(snippets[i]![1] || '') : ''
          return `${i + 1}. ${title}\n   URL: ${href}\n   ${snippet.slice(0, 220)}`
        })
        return {
          content: [{ type: 'text', text: results.length ? results.join('\n\n') : '未解析到搜索结果，可配置 DAO_SEARCH_URL 指向自建 SearXNG。' }],
          details: undefined,
        }
      },
    })

    return [webFetch, webSearch]
  }
}
