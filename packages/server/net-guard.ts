import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'

function normalizeIp(raw: string): string {
  const clean = raw.trim().toLowerCase().replace(/^\[|\]$/g, '')
  if (clean.startsWith('::ffff:')) {
    const mapped = clean.slice(7)
    if (isIP(mapped) === 4) return mapped
  }
  return clean
}

export function isPrivateIp(rawIp: string): boolean {
  const ip = normalizeIp(rawIp)
  const ver = isIP(ip)
  if (ver === 4) {
    const parts = ip.split('.').map(Number)
    if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
    const [a, b] = parts as [number, number, number, number]
    if (a === 0 || a === 10 || a === 127) return true
    if (a === 169 && b === 254) return true // Link-local & cloud metadata (169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 192 && b === 168) return true
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / Tailscale / Headscale mesh range
    if (a >= 224) return true // Multicast / reserved
    return false
  }
  if (ver === 6) {
    if (ip === '::' || ip === '::1') return true
    if (ip.startsWith('fc') || ip.startsWith('fd')) return true // Unique Local Address
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true // Link-local fe80::/10
    if (ip.startsWith('ff')) return true // Multicast
    return false
  }
  return false
}

export function isPrivateHostnameLiteral(hostname: string): boolean {
  const lower = normalizeIp(hostname)
  if (!lower) return true
  if (
    lower === 'localhost'
    || lower.endsWith('.localhost')
    || lower.endsWith('.local')
    || lower.endsWith('.internal')
    || lower.endsWith('.lan')
    || lower.endsWith('.corp')
  ) {
    return true
  }
  if (isIP(lower)) return isPrivateIp(lower)
  return false
}

export async function assertSafeOutboundUrl(
  rawUrl: string,
  options: { allowPrivate?: boolean; resolveDns?: boolean; lookupFn?: typeof lookup } = {},
): Promise<URL> {
  const parsed = new URL(rawUrl)
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('仅支持 http:// 或 https:// 协议')
  }
  if (options.allowPrivate) return parsed

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '')
  if (isPrivateHostnameLiteral(hostname)) {
    throw new Error('出于 SSRF 防护策略，禁止直接访问内网、本机或私网地址')
  }

  if (options.resolveDns !== false) {
    const doLookup = options.lookupFn ?? lookup
    let records: Array<{ address: string }>
    try {
      records = await doLookup(hostname, { all: true })
    } catch {
      // Allow real fetch to report DNS error unless hostname looked like a single-label internal service name.
      if (!hostname.includes('.')) {
        throw new Error('出于 SSRF 防护策略，禁止访问内部主机名')
      }
      return parsed
    }
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        throw new Error(`出于 SSRF 防护策略，域名 ${hostname} 解析到了内网地址，已拒绝访问`)
      }
    }
  }
  return parsed
}

export async function safeFetchWithRedirects(
  rawUrl: string,
  init: RequestInit,
  options: {
    allowPrivate?: boolean
    resolveDns?: boolean
    maxRedirects?: number
    lookupFn?: typeof lookup
    fetchFn?: typeof fetch
  } = {},
): Promise<Response> {
  const maxRedirects = options.maxRedirects ?? 5
  const doFetch = options.fetchFn ?? fetch
  let currentUrl = rawUrl
  let currentMethod = (init.method || 'GET').toUpperCase()
  let currentBody = init.body

  for (let hop = 0; hop <= maxRedirects; hop++) {
    const safeUrl = await assertSafeOutboundUrl(currentUrl, {
      allowPrivate: options.allowPrivate,
      resolveDns: options.resolveDns,
      lookupFn: options.lookupFn,
    })
    const res = await doFetch(safeUrl.href, {
      ...init,
      method: currentMethod,
      body: currentMethod === 'GET' || currentMethod === 'HEAD' ? undefined : currentBody,
      redirect: 'manual',
    })
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location')
      if (!loc) return res
      if (hop === maxRedirects) {
        throw new Error('HTTP 重定向次数过多，已中止请求')
      }
      currentUrl = new URL(loc, safeUrl).href
      if (res.status === 301 || res.status === 302 || res.status === 303) {
        currentMethod = 'GET'
        currentBody = undefined
      }
      continue
    }
    return res
  }
  throw new Error('HTTP 重定向次数过多，已中止请求')
}
