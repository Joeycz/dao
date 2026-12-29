import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { PiExtraToolContext } from './executors/pi.ts'
import { scrubSecrets } from './memory.ts'
import { assertSafeOutboundUrl, safeFetchWithRedirects } from './net-guard.ts'
import { sliceSafeChars } from './scrub.ts'
import type { SecretsVault } from './secrets.ts'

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
        maxChars: Type.Optional(Type.Number({ description: 'Maximum output characters (default 5000, max 20000)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const parsed = await assertSafeOutboundUrl(params.url, { allowPrivate: options.allowPrivateUrls })

        const resolvedHeaders: Record<string, string> = {
          'User-Agent': 'DaoAgent/0.9',
        }
        let carriedCredentials = false
        for (const [k, v] of Object.entries(params.headers ?? {})) {
          const resolved = await options.secrets.resolveString(v, {
            purpose: `${params.method ?? 'GET'} ${parsed.origin}${parsed.pathname}`,
            scope: parsed.origin,
            actionKind: 'http.request',
            approve: ctx.hooks.approve,
          })
          if (resolved !== v || /^(authorization|cookie|proxy-authorization|x-api-key)$/i.test(k)) {
            carriedCredentials = true
          }
          resolvedHeaders[k] = resolved
        }

        const method = (params.method ?? 'GET').toUpperCase()
        if (method !== 'GET') {
          ctx.onSideEffect()
        }

        const res = await safeFetchWithRedirects(parsed.href, {
          method,
          headers: resolvedHeaders,
          body: method === 'POST' ? params.body : undefined,
          signal: AbortSignal.any([ctx.hooks.signal, AbortSignal.timeout(15_000)]),
        }, {
          allowPrivate: options.allowPrivateUrls,
          blockCrossOriginWithCredentials: carriedCredentials,
        })
        const contentType = sliceSafeChars(res.headers.get('content-type') || '', 120)
        const rawText = await res.text()
        const cleaned = /text\/html/i.test(contentType) ? stripHtml(rawText) : rawText
        const maxChars = Math.max(500, Math.min(20_000, params.maxChars ?? 5000))
        const fullSafeText = scrubSecrets(cleaned, [
          ...ctx.getSecrets(),
          ...options.secrets.allSecretValues(),
        ])
        const truncated = fullSafeText.length > maxChars
        const safeText = truncated ? sliceSafeChars(fullSafeText, maxChars) : fullSafeText
        const note = truncated
          ? `\n\n[内容已截断：显示 ${safeText.length} / 共 ${fullSafeText.length} 字符；如需更多可传入更大 maxChars（最高 20000）]`
          : ''

        return {
          content: [{ type: 'text', text: `HTTP ${res.status} (${contentType || 'unknown'})\n\n${safeText}${note}` }],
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
