import { recordAudit } from '../db.ts'
import type { DatabaseSync } from 'node:sqlite'
import { classifySensitiveUrl } from './sensitive-sites.ts'

export interface AriaRefEntry {
  ref: string
  role: string
  name: string
  value?: string
  backendDOMNodeId?: number
}

export interface BrowserSnapshot {
  url: string
  title: string
  treeText: string
  refs: AriaRefEntry[]
}

export interface BrowserStatus {
  configured: boolean
  connected: boolean
  currentUrl: string | null
  sensitiveOriginsCount: number
  lastActivityAt: number | null
}

interface CdpMessage {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: Record<string, unknown>
  error?: { code?: number; message?: string }
}

interface AxNode {
  nodeId: string
  ignored?: boolean
  role?: { value?: string }
  name?: { value?: string }
  value?: { value?: string }
  backendDOMNodeId?: number
  childIds?: string[]
}

const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'searchbox', 'combobox', 'checkbox', 'radio',
  'menuitem', 'tab', 'switch', 'option', 'slider', 'spinbutton',
])

const MEANINGFUL_ROLES = new Set([
  ...INTERACTIVE_ROLES,
  'heading', 'main', 'navigation', 'form', 'dialog', 'alert', 'status',
  'table', 'row', 'cell', 'listitem', 'article', 'region', 'StaticText', 'paragraph',
])

export function formatAxTree(nodes: AxNode[], maxLines = 180): { treeText: string; refs: AriaRefEntry[] } {
  const byId = new Map<string, AxNode>()
  for (const n of nodes) byId.set(n.nodeId, n)
  const root = nodes[0]
  if (!root) return { treeText: '（页面无无障碍树节点）', refs: [] }

  const lines: string[] = []
  const refs: AriaRefEntry[] = []
  let refCounter = 0

  function visit(nodeId: string, depth: number) {
    if (lines.length >= maxLines) return
    const node = byId.get(nodeId)
    if (!node) return
    const role = String(node.role?.value || '')
    const name = String(node.name?.value || '').replace(/\s+/g, ' ').trim()
    const val = node.value?.value !== undefined ? String(node.value.value).replace(/\s+/g, ' ').trim() : undefined

    const isInteractive = INTERACTIVE_ROLES.has(role)
    const isMeaningful = !node.ignored && MEANINGFUL_ROLES.has(role) && (name || val || isInteractive)

    if (isMeaningful) {
      let refTag = ''
      if (isInteractive) {
        const ref = `@e${++refCounter}`
        refs.push({ ref, role, name, value: val, backendDOMNodeId: node.backendDOMNodeId })
        refTag = `[${ref}] `
      }
      const indent = '  '.repeat(Math.min(depth, 8))
      const labelPart = name ? ` "${name.slice(0, 120)}"` : ''
      const valPart = val ? ` value="${val.slice(0, 80)}"` : ''
      lines.push(`${indent}${refTag}${role}${labelPart}${valPart}`)
    }

    for (const childId of node.childIds ?? []) {
      visit(childId, isMeaningful ? depth + 1 : depth)
    }
  }

  visit(root.nodeId, 0)
  return {
    treeText: lines.length ? lines.join('\n') : '（页面无可读取的无障碍元素）',
    refs,
  }
}

export function createCdpBrowserManager(options: {
  endpoint?: string
  db?: DatabaseSync
  sensitiveSites?: string[]
  idleScrubMs?: number
}) {
  const endpoint = options.endpoint?.trim() || ''
  const sensitiveSites = options.sensitiveSites ?? []
  const idleScrubMs = options.idleScrubMs ?? 30 * 60 * 1000

  let ws: WebSocket | null = null
  let nextId = 1
  const inflight = new Map<number, { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>()
  let currentUrl: string | null = null
  let lastActivityAt: number | null = null
  const sensitiveOrigins = new Set<string>()
  const refMap = new Map<string, AriaRefEntry>()

  const idleTimer = setInterval(() => {
    if (!lastActivityAt || !ws) return
    if (Date.now() - lastActivityAt >= idleScrubMs && sensitiveOrigins.size > 0) {
      void scrubSensitiveState('idle-timeout').catch(() => {})
    }
  }, Math.min(60_000, Math.max(5_000, Math.floor(idleScrubMs / 4))))
  idleTimer.unref?.()

  async function resolveWsUrl(): Promise<string> {
    if (!endpoint) throw new Error('未配置云端浏览器（DAO_BROWSER_WS_ENDPOINT）')
    if (endpoint.startsWith('ws://') || endpoint.startsWith('wss://')) return endpoint
    // Discover page target via Chrome DevTools HTTP JSON endpoint (e.g. http://browser:9222).
    const base = endpoint.replace(/\/+$/, '')
    const listRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(5_000) })
    if (listRes.ok) {
      const targets = await listRes.json() as Array<{ type?: string; webSocketDebuggerUrl?: string }>
      const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl
    }
    const newRes = await fetch(`${base}/json/new`, { method: 'PUT', signal: AbortSignal.timeout(5_000) })
    if (newRes.ok) {
      const created = await newRes.json() as { webSocketDebuggerUrl?: string }
      if (created.webSocketDebuggerUrl) return created.webSocketDebuggerUrl
    }
    throw new Error('无法从 Chrome DevTools 接口获取页面 WebSocket 地址')
  }

  function rejectAllInflight(reason: string) {
    for (const [id, entry] of inflight.entries()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
      inflight.delete(id)
    }
  }

  async function ensureConnected(): Promise<void> {
    if (ws && ws.readyState === WebSocket.OPEN) return
    const wsUrl = await resolveWsUrl()
    await new Promise<void>((resolve, reject) => {
      const socket = new WebSocket(wsUrl)
      const timeout = setTimeout(() => {
        socket.close()
        reject(new Error('连接浏览器 CDP 超时'))
      }, 10_000)

      socket.addEventListener('open', () => {
        clearTimeout(timeout)
        ws = socket
        resolve()
      }, { once: true })

      socket.addEventListener('error', () => {
        clearTimeout(timeout)
        reject(new Error('无法连接到浏览器 CDP 服务'))
      }, { once: true })

      socket.addEventListener('close', () => {
        if (ws === socket) ws = null
        rejectAllInflight('浏览器 CDP 连接已关闭')
      })

      socket.addEventListener('message', ev => {
        try {
          const msg = JSON.parse(String(ev.data)) as CdpMessage
          if (msg.id !== undefined) {
            const pending = inflight.get(msg.id)
            if (!pending) return
            clearTimeout(pending.timer)
            inflight.delete(msg.id)
            if (msg.error) {
              pending.reject(new Error(msg.error.message || `CDP 错误 ${msg.error.code ?? ''}`))
            } else {
              pending.resolve(msg.result ?? {})
            }
          }
        } catch { /* ignore malformed frame */ }
      })
    })

    await send('Page.enable').catch(() => {})
    await send('Accessibility.enable').catch(() => {})
    await send('DOM.enable').catch(() => {})
  }

  async function send(method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    await ensureConnected()
    if (!ws || ws.readyState !== WebSocket.OPEN) throw new Error('浏览器 CDP 未连接')
    lastActivityAt = Date.now()
    const id = nextId++
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        inflight.delete(id)
        reject(new Error(`CDP 调用 ${method} 超时`))
      }, timeoutMs)
      inflight.set(id, { resolve, reject, timer })
      ws!.send(JSON.stringify({ id, method, params }))
    })
  }

  async function open(url: string): Promise<{ url: string; title: string; sensitive: boolean }> {
    const check = classifySensitiveUrl(url, sensitiveSites)
    if (check.sensitive) sensitiveOrigins.add(check.origin)
    await send('Page.navigate', { url })
    // Brief settle wait + query document title/url
    const evalRes = await send('Runtime.evaluate', {
      expression: 'JSON.stringify({ url: location.href, title: document.title || "" })',
      returnByValue: true,
    })
    const raw = (evalRes.result as { value?: string } | undefined)?.value
    let finalUrl = url
    let title = ''
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { url?: string; title?: string }
        if (parsed.url) finalUrl = parsed.url
        if (parsed.title) title = parsed.title
      } catch { /* keep defaults */ }
    }
    currentUrl = finalUrl
    const afterCheck = classifySensitiveUrl(finalUrl, sensitiveSites)
    if (afterCheck.sensitive) sensitiveOrigins.add(afterCheck.origin)
    refMap.clear()
    return { url: finalUrl, title, sensitive: check.sensitive || afterCheck.sensitive }
  }

  async function snapshot(): Promise<BrowserSnapshot> {
    const metaRes = await send('Runtime.evaluate', {
      expression: 'JSON.stringify({ url: location.href, title: document.title || "" })',
      returnByValue: true,
    })
    let url = currentUrl || ''
    let title = ''
    const raw = (metaRes.result as { value?: string } | undefined)?.value
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { url?: string; title?: string }
        url = parsed.url || url
        title = parsed.title || ''
      } catch { /* ignore */ }
    }
    currentUrl = url

    const ax = await send('Accessibility.getFullAXTree')
    const nodes = Array.isArray(ax.nodes) ? ax.nodes as AxNode[] : []
    const formatted = formatAxTree(nodes)
    refMap.clear()
    for (const r of formatted.refs) refMap.set(r.ref, r)
    return { url, title, treeText: formatted.treeText, refs: formatted.refs }
  }

  async function click(target: string): Promise<{ clicked: string }> {
    const entry = refMap.get(target)
    if (entry?.backendDOMNodeId) {
      const resolved = await send('DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId })
      const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId
      if (objectId) {
        await send('Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: 'function() { this.scrollIntoView?.({ block: "center" }); this.click(); }',
          returnByValue: true,
        })
        return { clicked: `${target} (${entry.role} "${entry.name}")` }
      }
    }
    const res = await send('Runtime.evaluate', {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(target)}); if (!el) return "NOT_FOUND"; el.scrollIntoView?.({ block: "center" }); el.click(); return "OK"; })()`,
      returnByValue: true,
    })
    if ((res.result as { value?: string } | undefined)?.value === 'NOT_FOUND') {
      throw new Error(`找不到目标元素：${target}`)
    }
    return { clicked: target }
  }

  async function fill(target: string, value: string): Promise<{ filled: string }> {
    const entry = refMap.get(target)
    if (entry?.backendDOMNodeId) {
      const resolved = await send('DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId })
      const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId
      if (objectId) {
        await send('Runtime.callFunctionOn', {
          objectId,
          arguments: [{ value }],
          functionDeclaration: 'function(v) { this.focus?.(); this.value = v; this.dispatchEvent(new Event("input", { bubbles: true })); this.dispatchEvent(new Event("change", { bubbles: true })); }',
          returnByValue: true,
        })
        return { filled: `${target} (${entry.role} "${entry.name}")` }
      }
    }
    const res = await send('Runtime.evaluate', {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(target)}); if (!el) return "NOT_FOUND"; el.focus?.(); el.value = ${JSON.stringify(value)}; el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); return "OK"; })()`,
      returnByValue: true,
    })
    if ((res.result as { value?: string } | undefined)?.value === 'NOT_FOUND') {
      throw new Error(`找不到可输入元素：${target}`)
    }
    return { filled: target }
  }

  async function extract(selector?: string): Promise<{ url: string; title: string; text: string }> {
    const expr = selector
      ? `(() => { const el = document.querySelector(${JSON.stringify(selector)}); return JSON.stringify({ url: location.href, title: document.title || "", text: el ? (el.innerText || el.textContent || "") : "" }); })()`
      : 'JSON.stringify({ url: location.href, title: document.title || "", text: (document.body && (document.body.innerText || document.body.textContent)) || "" })'
    const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true })
    const raw = (res.result as { value?: string } | undefined)?.value || '{}'
    const parsed = JSON.parse(raw) as { url?: string; title?: string; text?: string }
    return {
      url: parsed.url || currentUrl || '',
      title: parsed.title || '',
      text: (parsed.text || '').replace(/\s+/g, ' ').trim(),
    }
  }

  async function screenshot(): Promise<{ base64Png: string }> {
    const res = await send('Page.captureScreenshot', { format: 'png' })
    const data = String(res.data || '')
    if (!data) throw new Error('页面截图失败')
    return { base64Png: data }
  }

  async function scrubSensitiveState(reason = 'turn-end'): Promise<{ scrubbedOrigins: string[] }> {
    const origins = Array.from(sensitiveOrigins)
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      sensitiveOrigins.clear()
      return { scrubbedOrigins: origins }
    }
    try {
      await send('Network.clearBrowserCookies').catch(() => {})
      for (const origin of origins) {
        await send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }).catch(() => {})
      }
      sensitiveOrigins.clear()
      if (options.db) {
        recordAudit(options.db, 'system', 'browser.sensitive_scrubbed', { reason, origins })
      }
    } catch { /* ignore teardown failures */ }
    return { scrubbedOrigins: origins }
  }

  async function onTurnFinished() {
    if (sensitiveOrigins.size > 0) {
      await scrubSensitiveState('turn-end')
    }
  }

  function status(): BrowserStatus {
    return {
      configured: !!endpoint,
      connected: !!ws && ws.readyState === WebSocket.OPEN,
      currentUrl,
      sensitiveOriginsCount: sensitiveOrigins.size,
      lastActivityAt,
    }
  }

  function getRef(ref: string): AriaRefEntry | undefined {
    return refMap.get(ref)
  }

  async function close() {
    clearInterval(idleTimer)
    if (sensitiveOrigins.size > 0) {
      await scrubSensitiveState('shutdown').catch(() => {})
    }
    rejectAllInflight('浏览器管理器已关闭')
    if (ws) {
      const s = ws
      ws = null
      try { s.close() } catch { /* ignore */ }
    }
  }

  return {
    configured: () => !!endpoint,
    status,
    getRef,
    open,
    snapshot,
    click,
    fill,
    extract,
    screenshot,
    scrubSensitiveState,
    onTurnFinished,
    close,
  }
}

export type CdpBrowserManager = ReturnType<typeof createCdpBrowserManager>
