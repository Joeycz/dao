import { lookup } from 'node:dns/promises'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { basename, extname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { BlindInputField } from '../../shared/protocol.ts'
import { recordAudit } from '../db.ts'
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
  currentTitle: string | null
  sensitiveOriginsCount: number
  retainUntil: number | null
  screencastViewers: number
  lastActivityAt: number | null
}

export interface ScreencastFrameEvent {
  data: string
  width: number
  height: number
  url: string
  title: string
  timestamp: number
}

export type HumanBrowserInput =
  | { kind: 'mouse'; action: 'move' | 'down' | 'up' | 'click' | 'wheel'; x: number; y: number; button?: 'left' | 'right' | 'middle'; deltaX?: number; deltaY?: number }
  | { kind: 'key'; action: 'down' | 'up' | 'press'; key: string; code?: string; modifiers?: number }
  | { kind: 'text'; text: string }
  | { kind: 'nav'; action: 'goto' | 'back' | 'forward' | 'reload'; url?: string }

export interface BrowserDownloadItem {
  guid: string
  filename: string
  url: string
  savedPath: string
  verified: boolean
  state: 'inProgress' | 'completed' | 'canceled'
  updatedAt: number
}

export interface FileInputCandidate {
  accept: string
  multiple: boolean
  disabled?: boolean
  visible?: boolean
  parentVisible?: boolean
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'avif', 'svg'])
const VIDEO_EXTS = new Set(['mp4', 'mov', 'webm', 'mkv', 'm4v', 'avi'])
const AUDIO_EXTS = new Set(['mp3', 'wav', 'ogg', 'm4a', 'flac', 'aac'])

function extToMimeCategory(ext: string): { category: 'image' | 'video' | 'audio' | 'other'; mime: string } {
  if (IMAGE_EXTS.has(ext)) {
    const sub = ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext
    return { category: 'image', mime: `image/${sub}` }
  }
  if (VIDEO_EXTS.has(ext)) {
    const sub = ext === 'mov' ? 'quicktime' : ext === 'mkv' ? 'x-matroska' : ext
    return { category: 'video', mime: `video/${sub}` }
  }
  if (AUDIO_EXTS.has(ext)) {
    const sub = ext === 'mp3' ? 'mpeg' : ext
    return { category: 'audio', mime: `audio/${sub}` }
  }
  if (ext === 'pdf') return { category: 'other', mime: 'application/pdf' }
  if (ext === 'zip') return { category: 'other', mime: 'application/zip' }
  if (ext === 'csv') return { category: 'other', mime: 'text/csv' }
  if (ext === 'json') return { category: 'other', mime: 'application/json' }
  return { category: 'other', mime: 'application/octet-stream' }
}

export function fileMatchesAccept(accept: string, filename: string): boolean {
  const tokens = accept.split(',').map(t => t.trim().toLowerCase()).filter(Boolean)
  if (tokens.length === 0) return true
  const ext = (filename.split('.').pop() || '').toLowerCase()
  const { category, mime } = extToMimeCategory(ext)
  for (const tok of tokens) {
    if (tok === '*/*') return true
    if (tok.startsWith('.')) {
      if (tok.slice(1) === ext) return true
    } else if (tok.endsWith('/*')) {
      if (tok.slice(0, -2) === category) return true
    } else if (tok === mime) {
      return true
    }
  }
  return false
}

/**
 * Pure file-input matcher used both by tests and (mirrored) inside Chromium DOM selection:
 * 1. Rejects disabled inputs.
 * 2. Requires `multiple === true` when uploading > 1 file.
 * 3. Requires EVERY file to match the input's `accept` attribute.
 * 4. Ranks compatible inputs by specificity and container visibility.
 */
export function selectBestFileInputIndex(candidates: FileInputCandidate[], files: string[]): number {
  const wantMulti = files.length > 1
  let bestIdx = -1
  let bestScore = Number.NEGATIVE_INFINITY
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i]!
    if (c.disabled) continue
    if (wantMulti && !c.multiple) continue
    if (!files.every(f => fileMatchesAccept(c.accept || '', f))) continue
    let score = 0
    const acc = (c.accept || '').trim()
    if (acc && acc !== '*/*') score += 30
    else score += 10
    if (wantMulti && c.multiple) score += 10
    if (c.parentVisible) score += 6
    if (c.visible) score += 4
    if (score > bestScore) {
      bestScore = score
      bestIdx = i
    }
  }
  return bestIdx
}

export interface BlindFillResult {
  ok: boolean
  origin: string
  filledFields: string[]
  submitted: boolean
  error?: string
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

const KEY_CODE_MAP: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  ' ': { code: 'Space', keyCode: 32, text: ' ' },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
}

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

// Executed inside a CDP Isolated World (invisible to page scripts). Re-checks origin before writing values,
// uses native HTMLInputElement setter for React/Vue/Angular compatibility, marks secret inputs for screenshot masking,
// and NEVER returns any entered secret value.
const ISOLATED_BLIND_FILL_SCRIPT = `function(payload) {
  var origin = location.origin || '';
  if (payload.expectedOrigin && origin !== payload.expectedOrigin) {
    return { ok: false, origin: origin, filledFields: [], submitted: false, error: '页面域名已变化，已中止盲填防钓鱼' };
  }
  var vis = function(e) {
    if (!e || e.disabled || e.readOnly) return false;
    var r = e.getBoundingClientRect ? e.getBoundingClientRect() : { width: 1, height: 1 };
    var s = typeof getComputedStyle === 'function' ? getComputedStyle(e) : { visibility: 'visible', display: 'block' };
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  var inputs = Array.prototype.slice.call(document.querySelectorAll('input, textarea')).filter(vis);
  var desc = function(e) {
    return [e.name, e.id, e.getAttribute('aria-label'), e.placeholder, e.getAttribute('autocomplete')].join(' ').toLowerCase();
  };
  var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value') && Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  var taSetter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value') && Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
  var put = function(el, val, isSecret) {
    el.focus && el.focus();
    if (el.tagName === 'TEXTAREA' && taSetter) taSetter.call(el, val);
    else if (setter) setter.call(el, val);
    else el.value = val;
    if (isSecret) el.setAttribute('data-dao-blind-filled', '1');
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };
  var filled = [];
  var lastEl = null;
  for (var i = 0; i < payload.entries.length; i++) {
    var item = payload.entries[i];
    if (item.value === undefined || item.value === null || item.value === '') continue;
    var el = null;
    if (item.selector) el = document.querySelector(item.selector);
    if (!el) {
      if (item.kind === 'password') {
        el = inputs.find(function(x) { return x.type === 'password'; }) || null;
      } else if (item.kind === 'otp') {
        el = inputs.find(function(x) { return x.autocomplete === 'one-time-code' || /otp|code|verif|captcha|短信|验证/.test(desc(x)); }) || null;
      } else if (item.kind === 'username') {
        el = inputs.find(function(x) { return x.type === 'email' || x.autocomplete === 'username' || x.autocomplete === 'email' || /user|email|phone|mobile|login|account|账号|手机|邮箱/.test(desc(x)); }) || null;
      } else {
        el = inputs.find(function(x) { return x.type !== 'password' && x.type !== 'hidden'; }) || null;
      }
    }
    if (el) {
      put(el, String(item.value), item.kind === 'password' || item.kind === 'otp');
      filled.push(item.id);
      lastEl = el;
    }
  }
  var submitted = false;
  if (payload.submit && filled.length > 0) {
    var btn = payload.submitSelector ? document.querySelector(payload.submitSelector) : null;
    var form = lastEl && lastEl.form ? lastEl.form : null;
    if (!btn) {
      btn = (form || document).querySelector('button[type="submit"], input[type="submit"]') || (form ? form.querySelector('button:not([type="button"])') : null);
    }
    var actionAttr = (btn && btn.getAttribute('formaction')) || (form && form.getAttribute('action')) || '';
    var safeAction = true;
    if (actionAttr && /^https?:\\/\\//i.test(actionAttr)) {
      try { safeAction = new URL(actionAttr).origin === origin; } catch (e) { safeAction = false; }
    }
    if (btn && safeAction) {
      btn.click();
      submitted = true;
    }
  }
  return { ok: filled.length > 0, origin: origin, filledFields: filled, submitted: submitted };
}`

export function createCdpBrowserManager(options: {
  endpoint?: string
  downloadPath?: string
  hostDownloadDir?: string
  db?: DatabaseSync
  sensitiveSites?: string[]
  idleScrubMs?: number
  autoScrubMode?: 'critical' | 'all' | 'off'
  autoScrubSensitive?: boolean
}) {
  const endpoint = options.endpoint?.trim() || ''
  const downloadPath = options.downloadPath?.trim() || ''
  const hostDownloadDir = options.hostDownloadDir?.trim() || ''
  const sensitiveSites = options.sensitiveSites ?? []
  const idleScrubMs = options.idleScrubMs ?? 30 * 60 * 1000
  const autoScrubMode: 'critical' | 'all' | 'off' = options.autoScrubMode
    ?? (options.autoScrubSensitive === true ? 'all' : options.autoScrubSensitive === false ? 'off' : 'critical')

  let ws: WebSocket | null = null
  let nextId = 1
  const inflight = new Map<number, { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>()
  let currentUrl: string | null = null
  let currentTitle: string | null = null
  let lastActivityAt: number | null = null
  let retainUntil: number | null = null
  let downloadConfigured = false
  let downloadError: string | null = null
  const sensitiveOrigins = new Set<string>()
  const criticalOrigins = new Set<string>()
  const ephemeralSecrets = new Set<string>()
  const refMap = new Map<string, AriaRefEntry>()
  const recentDownloads: BrowserDownloadItem[] = []
  const screencastListeners = new Set<(frame: ScreencastFrameEvent) => void>()
  const loadWaiters = new Set<() => void>()
  let screencastActive = false
  let lastFrameAt = 0
  let snapshotInFlight: Promise<void> | null = null
  const refreshTimers = new Set<NodeJS.Timeout>()

  function trackUrlOrigin(url: string | null | undefined) {
    if (!url || !/^https?:\/\//i.test(url)) return
    try {
      const check = classifySensitiveUrl(url, sensitiveSites)
      if (check.sensitive && check.origin) {
        sensitiveOrigins.add(check.origin)
        if (check.tier === 'critical') criticalOrigins.add(check.origin)
      }
    } catch { /* ignore malformed URL */ }
  }

  const idleTimer = setInterval(() => {
    if (autoScrubMode === 'off' || !lastActivityAt || !ws) return
    if (retainUntil && Date.now() < retainUntil) return
    const targetSet = autoScrubMode === 'all' ? sensitiveOrigins : criticalOrigins
    if (Date.now() - lastActivityAt >= idleScrubMs && targetSet.size > 0) {
      void scrubSensitiveState('idle-timeout', autoScrubMode === 'all' ? 'all' : 'critical').catch(() => {})
    }
  }, Math.min(60_000, Math.max(5_000, Math.floor(idleScrubMs / 4))))
  idleTimer.unref?.()

  async function resolveWsUrl(): Promise<string> {
    if (!endpoint) throw new Error('未配置云端浏览器（DAO_BROWSER_WS_ENDPOINT）')
    if (endpoint.startsWith('ws://') || endpoint.startsWith('wss://')) return endpoint
    const parsed = new URL(endpoint.replace(/\/+$/, ''))
    const rawHost = parsed.hostname.replace(/^\[|\]$/g, '')
    let resolvedHost = rawHost
    if (rawHost !== 'localhost' && !isIP(rawHost)) {
      try {
        const addr = await lookup(rawHost, { family: 4 }).catch(() => lookup(rawHost))
        if (addr?.address) {
          resolvedHost = addr.address
          parsed.hostname = addr.address.includes(':') ? `[${addr.address}]` : addr.address
        }
      } catch {
        // Keep original hostname if DNS lookup fails; fetch will surface the real error.
      }
    }
    const base = parsed.toString().replace(/\/+$/, '')
    const normalizeReturnedWs = (wsUrl: string): string => {
      try {
        const u = new URL(wsUrl)
        if (resolvedHost && resolvedHost !== '127.0.0.1' && resolvedHost !== 'localhost') {
          u.hostname = resolvedHost.includes(':') ? `[${resolvedHost}]` : resolvedHost
          if (parsed.port) u.port = parsed.port
        }
        return u.toString()
      } catch {
        return wsUrl
      }
    }
    const listRes = await fetch(`${base}/json/list`, { signal: AbortSignal.timeout(5_000) })
    if (listRes.ok) {
      const targets = await listRes.json() as Array<{ type?: string; webSocketDebuggerUrl?: string }>
      const page = targets.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page?.webSocketDebuggerUrl) return normalizeReturnedWs(page.webSocketDebuggerUrl)
    }
    const newRes = await fetch(`${base}/json/new`, { method: 'PUT', signal: AbortSignal.timeout(5_000) })
    if (newRes.ok) {
      const created = await newRes.json() as { webSocketDebuggerUrl?: string }
      if (created.webSocketDebuggerUrl) return normalizeReturnedWs(created.webSocketDebuggerUrl)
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

  function sendFireAndForget(method: string, params: Record<string, unknown> = {}) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    const id = nextId++
    ws.send(JSON.stringify({ id, method, params }))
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
        if (ws === socket) {
          ws = null
          screencastActive = false
        }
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
            return
          }
          if (msg.method === 'Page.loadEventFired' || msg.method === 'Page.frameStoppedLoading') {
            for (const fn of loadWaiters) {
              try { fn() } catch { /* ignore */ }
            }
            loadWaiters.clear()
            return
          }
          if (msg.method === 'Page.frameNavigated' && msg.params) {
            const frame = msg.params.frame as { parentId?: string; url?: string } | undefined
            if (frame && !frame.parentId && frame.url) {
              currentUrl = frame.url
              trackUrlOrigin(frame.url)
            }
            return
          }
          if (msg.method === 'Page.navigatedWithinDocument' && msg.params) {
            const navUrl = msg.params.url as string | undefined
            if (navUrl) {
              currentUrl = navUrl
              trackUrlOrigin(navUrl)
            }
            return
          }
          if (msg.method === 'Browser.downloadWillBegin' && msg.params) {
            const guid = String(msg.params.guid || '')
            const rawName = String(msg.params.suggestedFilename || 'download')
            const safeName = basename(rawName.replace(/\\/g, '/')).replace(/[\0/\\]/g, '_') || 'download'
            const url = String(msg.params.url || '')
            if (guid) {
              const savedPath = downloadPath ? `${downloadPath.replace(/\/+$/, '')}/${safeName}` : safeName
              recentDownloads.push({ guid, filename: safeName, url, savedPath, verified: false, state: 'inProgress', updatedAt: Date.now() })
              if (recentDownloads.length > 30) recentDownloads.splice(0, recentDownloads.length - 30)
            }
            return
          }
          if (msg.method === 'Browser.downloadProgress' && msg.params) {
            const guid = String(msg.params.guid || '')
            const state = String(msg.params.state || '')
            const entry = recentDownloads.find(d => d.guid === guid)
            if (entry && (state === 'inProgress' || state === 'completed' || state === 'canceled')) {
              entry.state = state
              entry.updatedAt = Date.now()
              if (state === 'completed' && hostDownloadDir && existsSync(hostDownloadDir)) {
                try {
                  const ext = extname(entry.filename)
                  const stem = ext ? entry.filename.slice(0, -ext.length) : entry.filename
                  const candidates = readdirSync(hostDownloadDir)
                    .filter(f => f === entry.filename || (f.startsWith(`${stem} (`) && f.endsWith(`)${ext}`)))
                    .map(f => {
                      const st = statSync(join(hostDownloadDir, f))
                      return { name: f, mtimeMs: st.mtimeMs, isFile: st.isFile() }
                    })
                    .filter(c => c.isFile)
                    .sort((a, b) => b.mtimeMs - a.mtimeMs)
                  if (candidates[0]) {
                    entry.filename = candidates[0].name
                    entry.savedPath = downloadPath ? `${downloadPath.replace(/\/+$/, '')}/${candidates[0].name}` : candidates[0].name
                    entry.verified = true
                  }
                } catch { /* non-fatal disk verify */ }
              }
            }
            return
          }
          if (msg.method === 'Page.screencastFrame' && msg.params) {
            const sessionId = Number(msg.params.sessionId ?? 0)
            const data = String(msg.params.data || '')
            const meta = (msg.params.metadata ?? {}) as { deviceWidth?: number; deviceHeight?: number }
            sendFireAndForget('Page.screencastFrameAck', { sessionId })
            if (data && screencastListeners.size > 0) {
              lastFrameAt = Date.now()
              const frame: ScreencastFrameEvent = {
                data,
                width: Number(meta.deviceWidth || 1280),
                height: Number(meta.deviceHeight || 800),
                url: currentUrl || 'about:blank',
                title: currentTitle || '',
                timestamp: lastFrameAt,
              }
              for (const fn of screencastListeners) {
                try { fn(frame) } catch { /* ignore */ }
              }
            }
          }
        } catch { /* ignore malformed frame */ }
      })
    })

    // Never call Runtime.enable (bot checks detect it).
    await send('Page.enable').catch(() => {})
    await send('Accessibility.enable').catch(() => {})
    await send('DOM.enable').catch(() => {})
    if (downloadPath) {
      try {
        await send('Browser.setDownloadBehavior', {
          behavior: 'allow',
          downloadPath,
          eventsEnabled: true,
        })
        downloadConfigured = true
        downloadError = null
      } catch (err1) {
        try {
          await send('Page.setDownloadBehavior', { behavior: 'allow', downloadPath })
          downloadConfigured = true
          downloadError = null
        } catch (err2) {
          downloadConfigured = false
          downloadError = err2 instanceof Error ? err2.message : (err1 instanceof Error ? err1.message : 'download-config-failed')
          if (options.db) {
            recordAudit(options.db, 'system', 'browser.download_config_failed', { downloadPath, error: downloadError.slice(0, 200) })
          }
        }
      }
    }
    await send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 800,
      deviceScaleFactor: 1,
      mobile: false,
    }).catch(() => {})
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

  async function getPageMeta(): Promise<{ url: string; origin: string; title: string; readyState: string; isHtml: boolean; textLen: number }> {
    const evalRes = await send('Runtime.evaluate', {
      expression: 'JSON.stringify({ url: location.href, origin: location.origin || "", title: document.title || "", readyState: document.readyState || "complete", isHtml: /html/i.test(document.contentType || "text/html"), textLen: (document.body && document.body.innerText ? document.body.innerText.trim().length : 0) })',
      returnByValue: true,
    })
    const raw = (evalRes.result as { value?: string } | undefined)?.value
    let url = currentUrl || 'about:blank'
    let origin = ''
    let title = currentTitle || ''
    let readyState = 'complete'
    let isHtml = true
    let textLen = 1
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as { url?: string; origin?: string; title?: string; readyState?: string; isHtml?: boolean; textLen?: number }
        if (parsed.url) url = parsed.url
        if (parsed.origin) origin = parsed.origin
        if (parsed.title !== undefined) title = parsed.title
        if (parsed.readyState) readyState = parsed.readyState
        if (typeof parsed.isHtml === 'boolean') isHtml = parsed.isHtml
        if (typeof parsed.textLen === 'number') textLen = parsed.textLen
      } catch { /* keep defaults */ }
    }
    if (!origin && /^https?:\/\//i.test(url)) {
      try { origin = new URL(url).origin } catch { /* ignore */ }
    }
    currentUrl = url
    currentTitle = title
    trackUrlOrigin(url)
    return { url, origin, title, readyState, isHtml, textLen }
  }

  function waitForLoadEvent(timeoutMs: number): { promise: Promise<void>; cancel: () => void } {
    let cancelFn = () => {}
    const promise = new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer)
        loadWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      timer.unref?.()
      cancelFn = done
      loadWaiters.add(done)
    })
    return { promise, cancel: cancelFn }
  }

  async function open(url: string): Promise<{ url: string; title: string; sensitive: boolean }> {
    await ensureConnected()
    const prevUrl = currentUrl
    const check = classifySensitiveUrl(url, sensitiveSites)
    if (check.sensitive) {
      sensitiveOrigins.add(check.origin)
      if (check.tier === 'critical') criticalOrigins.add(check.origin)
    }

    const loadWait = waitForLoadEvent(10_000)
    await send('Page.navigate', { url })

    // On real Chromium, Page.navigate returns BEFORE the new document starts loading,
    // so getPageMeta() may still reflect the previous page (e.g. about:blank with readyState=complete).
    let meta = await getPageMeta()
    const targetNorm = url.replace(/\/+$/, '')
    const alreadyLanded = meta.url.replace(/\/+$/, '') === targetNorm && meta.readyState === 'complete' && prevUrl !== url
    if (!alreadyLanded) {
      // Wait for Page.loadEventFired or until URL & readyState settle (mock CDP resolves fast without loadEventFired).
      let settled = false
      const pollPromise = (async () => {
        const deadline = Date.now() + 8_000
        while (!settled && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 200))
          meta = await getPageMeta().catch(() => meta)
          const leftPrev = meta.url !== 'about:blank' && (meta.url !== prevUrl || prevUrl === url)
          if (leftPrev && meta.readyState === 'complete') break
        }
      })()
      await Promise.race([loadWait.promise, pollPromise])
      settled = true
      meta = await getPageMeta().catch(() => meta)
    }
    loadWait.cancel()

    // Give SPA frameworks (React/X/Next) up to 2.5s to hydrate visible text when initial shell is empty.
    if (meta.isHtml && meta.textLen === 0 && /^https?:\/\//i.test(meta.url)) {
      const hydrateDeadline = Date.now() + 2_500
      while (Date.now() < hydrateDeadline) {
        await new Promise(r => setTimeout(r, 250))
        meta = await getPageMeta().catch(() => meta)
        if (meta.textLen > 0) break
      }
    }

    const finalUrl = meta.url || url
    const afterCheck = /^https?:\/\//i.test(finalUrl)
      ? classifySensitiveUrl(finalUrl, sensitiveSites)
      : { sensitive: false, tier: 'normal' as const, origin: '' }
    if (afterCheck.sensitive && afterCheck.origin) {
      sensitiveOrigins.add(afterCheck.origin)
      if (afterCheck.tier === 'critical') criticalOrigins.add(afterCheck.origin)
    }
    refMap.clear()
    if (screencastListeners.size > 0) schedulePostInputFrames([80, 450])
    return { url: finalUrl, title: meta.title, sensitive: check.sensitive || afterCheck.sensitive }
  }

  async function snapshot(): Promise<BrowserSnapshot> {
    const meta = await getPageMeta()
    const ax = await send('Accessibility.getFullAXTree')
    const nodes = Array.isArray(ax.nodes) ? ax.nodes as AxNode[] : []
    const formatted = formatAxTree(nodes)
    refMap.clear()
    for (const r of formatted.refs) refMap.set(r.ref, r)
    return { url: meta.url, title: meta.title, treeText: formatted.treeText, refs: formatted.refs }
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
        if (screencastListeners.size > 0) schedulePostInputFrames([80, 450, 1100])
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
    if (screencastListeners.size > 0) schedulePostInputFrames([80, 450, 1100])
    return { clicked: target }
  }

  async function fill(target: string, value: string, markSecret = false): Promise<{ filled: string }> {
    const entry = refMap.get(target)
    if (entry?.backendDOMNodeId) {
      const resolved = await send('DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId })
      const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId
      if (objectId) {
        const callRes = await send('Runtime.callFunctionOn', {
          objectId,
          arguments: [{ value }, { value: markSecret }],
          functionDeclaration: `function(v, secret) {
            if (this.tagName === "INPUT" && this.type === "file") return "IS_FILE_INPUT";
            this.focus?.();
            const proto = this.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter && (this.tagName === "INPUT" || this.tagName === "TEXTAREA")) setter.call(this, v);
            else this.value = v;
            if (secret) this.setAttribute("data-dao-blind-filled", "1");
            this.dispatchEvent(new Event("input", { bubbles: true }));
            this.dispatchEvent(new Event("change", { bubbles: true }));
            return "OK";
          }`,
          returnByValue: true,
        })
        if (callRes.exceptionDetails) {
          throw new Error(`填写元素 ${target} 时页面脚本异常`)
        }
        const refOutcome = (callRes.result as { value?: string } | undefined)?.value
        if (refOutcome === 'IS_FILE_INPUT') {
          throw new Error('目标元素为文件上传控件（<input type="file">），不能用 browser_fill 填路径，请改用 browser_upload 工具传入 /workspace 文件路径')
        }
        if (refOutcome !== 'OK') {
          throw new Error(`未能确认元素 ${target} 填写成功（页面返回：${String(refOutcome ?? 'unknown')}）`)
        }
        return { filled: `${target} (${entry.role} "${entry.name}")` }
      }
    }
    const res = await send('Runtime.evaluate', {
      expression: `(() => {
        const el = document.querySelector(${JSON.stringify(target)});
        if (!el) return "NOT_FOUND";
        if (el.tagName === "INPUT" && el.type === "file") return "IS_FILE_INPUT";
        el.focus?.();
        const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        if (setter && (el.tagName === "INPUT" || el.tagName === "TEXTAREA")) setter.call(el, ${JSON.stringify(value)});
        else el.value = ${JSON.stringify(value)};
        ${markSecret ? 'el.setAttribute("data-dao-blind-filled", "1");' : ''}
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return "OK";
      })()`,
      returnByValue: true,
    })
    if (res.exceptionDetails) {
      throw new Error(`填写元素 ${target} 时页面脚本异常`)
    }
    const outcome = (res.result as { value?: string } | undefined)?.value
    if (outcome === 'NOT_FOUND') {
      throw new Error(`找不到可输入元素：${target}`)
    }
    if (outcome === 'IS_FILE_INPUT') {
      throw new Error('目标元素为文件上传控件（<input type="file">），不能用 browser_fill 填路径，请改用 browser_upload 工具传入 /workspace 文件路径')
    }
    if (outcome !== 'OK') {
      throw new Error(`未能确认元素 ${target} 填写成功（页面返回：${String(outcome ?? 'unknown')}）`)
    }
    return { filled: target }
  }

  async function uploadFiles(
    target: string | undefined,
    files: string[],
    opts: { expectedOrigin?: string } = {},
  ): Promise<{ matched: string; filesCount: number }> {
    if (files.length === 0) throw new Error('至少需要提供一个待上传文件路径')
    if (opts.expectedOrigin) {
      const meta = await getPageMeta()
      if (meta.origin && meta.origin !== opts.expectedOrigin) {
        throw new Error(`页面已跳转至 ${meta.origin}，与上传确认时的来源 ${opts.expectedOrigin} 不一致，已中止上传`)
      }
    }

    const inspectInputEl = async (objectId: string): Promise<{ label: string; multiple: boolean; accept: string; disabled: boolean } | null> => {
      const info = await send('Runtime.callFunctionOn', {
        objectId,
        functionDeclaration: `function() {
          const parts = ['input[type="file"]'];
          if (this.name) parts.push('name=' + this.name);
          if (this.id) parts.push('#' + this.id);
          if (this.accept) parts.push('accept=' + this.accept);
          if (this.multiple) parts.push('multiple');
          return JSON.stringify({
            label: parts.join(' '),
            multiple: !!this.multiple,
            accept: String(this.accept || ''),
            disabled: !!this.disabled,
          });
        }`,
        returnByValue: true,
      }).catch(() => null)
      const raw = (info?.result as { value?: string } | undefined)?.value
      if (!raw) return null
      try {
        return JSON.parse(raw) as { label: string; multiple: boolean; accept: string; disabled: boolean }
      } catch {
        return { label: String(raw), multiple: true, accept: '', disabled: false }
      }
    }

    const resolveBackendIdFromObject = async (objectId: string): Promise<number | undefined> => {
      const desc = await send('DOM.describeNode', { objectId }).catch(() => null)
      const bid = (desc?.node as { backendNodeId?: number } | undefined)?.backendNodeId
      return typeof bid === 'number' ? bid : undefined
    }

    let targetObjectId: string | undefined
    let targetBackendNodeId: number | undefined
    let matchedLabel = target || 'input[type="file"]'

    if (target) {
      const entry = refMap.get(target)
      if (entry?.backendDOMNodeId) {
        const resolved = await send('DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId })
        const resolvedObjId = (resolved.object as { objectId?: string } | undefined)?.objectId
        if (resolvedObjId) {
          const located = await send('Runtime.callFunctionOn', {
            objectId: resolvedObjId,
            functionDeclaration: `function() {
              if (this.tagName === "INPUT" && this.type === "file") return this;
              const inside = this.querySelector?.('input[type="file"]');
              if (inside) return inside;
              let p = this.parentElement;
              for (let i = 0; i < 3 && p; i++, p = p.parentElement) {
                const near = p.querySelector?.('input[type="file"]');
                if (near) return near;
              }
              return null;
            }`,
            returnByValue: false,
          })
          const foundObjId = (located.result as { objectId?: string } | undefined)?.objectId
          if (foundObjId) {
            targetObjectId = foundObjId
            targetBackendNodeId = await resolveBackendIdFromObject(foundObjId) ?? entry.backendDOMNodeId
          }
        }
      } else {
        const evalRes = await send('Runtime.evaluate', {
          expression: `(() => {
            const el = document.querySelector(${JSON.stringify(target)});
            if (!el) return null;
            if (el.tagName === "INPUT" && el.type === "file") return el;
            return el.querySelector?.('input[type="file"]') || el.parentElement?.querySelector?.('input[type="file"]') || null;
          })()`,
          returnByValue: false,
        })
        const foundObjId = (evalRes.result as { objectId?: string } | undefined)?.objectId
        if (foundObjId) {
          targetObjectId = foundObjId
          targetBackendNodeId = await resolveBackendIdFromObject(foundObjId)
        }
      }
      if (!targetObjectId && !targetBackendNodeId) {
        throw new Error(`未在 ${target} 附近找到 <input type="file"> 文件上传控件；可先点击页面的图片/视频上传按钮，或省略 target 让系统自动匹配。`)
      }
      if (targetObjectId) {
        const meta = await inspectInputEl(targetObjectId)
        if (meta) {
          if (meta.disabled) throw new Error(`目标文件上传控件（${meta.label}）已被禁用`)
          if (files.length > 1 && !meta.multiple) {
            throw new Error(`目标文件上传控件（${meta.label}）不支持多文件上传（缺少 multiple 属性），请改传单个文件或更换多图上传控件`)
          }
          if (meta.accept && !files.every(f => fileMatchesAccept(meta.accept, f))) {
            throw new Error(`目标文件上传控件（${meta.label}）不接受所选文件类型，请检查 accept 属性或更换对应上传入口`)
          }
          matchedLabel = target.startsWith('@') ? `${target} -> ${meta.label}` : meta.label
        }
      }
    } else {
      // Auto-select the best strictly compatible <input type="file"> across document + open Shadow DOMs.
      const fileNames = files.map(f => basename(f))
      const evalRes = await send('Runtime.evaluate', {
        expression: `(() => {
          const list = [];
          const walk = (root) => {
            if (!root) return;
            const els = root.querySelectorAll ? root.querySelectorAll('input[type="file"]') : [];
            for (const el of els) if (!el.disabled) list.push(el);
            const all = root.querySelectorAll ? root.querySelectorAll('*') : [];
            for (const node of all) {
              if (node.shadowRoot) walk(node.shadowRoot);
            }
          };
          walk(document);
          if (!list.length) return null;
          const imgSet = new Set(['png','jpg','jpeg','gif','webp','bmp','avif','svg']);
          const vidSet = new Set(['mp4','mov','webm','mkv','m4v','avi']);
          const audSet = new Set(['mp3','wav','ogg','m4a','flac','aac']);
          const extMime = (ext) => {
            if (imgSet.has(ext)) return { cat: 'image', mime: 'image/' + (ext === 'jpg' ? 'jpeg' : ext === 'svg' ? 'svg+xml' : ext) };
            if (vidSet.has(ext)) return { cat: 'video', mime: 'video/' + (ext === 'mov' ? 'quicktime' : ext === 'mkv' ? 'x-matroska' : ext) };
            if (audSet.has(ext)) return { cat: 'audio', mime: 'audio/' + (ext === 'mp3' ? 'mpeg' : ext) };
            if (ext === 'pdf') return { cat: 'other', mime: 'application/pdf' };
            if (ext === 'zip') return { cat: 'other', mime: 'application/zip' };
            if (ext === 'csv') return { cat: 'other', mime: 'text/csv' };
            if (ext === 'json') return { cat: 'other', mime: 'application/json' };
            return { cat: 'other', mime: 'application/octet-stream' };
          };
          const matchesAccept = (accept, fname) => {
            const toks = String(accept || '').split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
            if (!toks.length) return true;
            const ext = (fname.split('.').pop() || '').toLowerCase();
            const info = extMime(ext);
            return toks.some(t => t === '*/*' || (t.startsWith('.') ? t.slice(1) === ext : t.endsWith('/*') ? t.slice(0, -2) === info.cat : t === info.mime));
          };
          const fnames = ${JSON.stringify(fileNames)};
          const wantMulti = fnames.length > 1;
          const compatible = list.filter(el => {
            if (wantMulti && !el.multiple) return false;
            return fnames.every(fn => matchesAccept(el.accept, fn));
          });
          if (!compatible.length) return null;
          const score = (el) => {
            let s = 0;
            const acc = String(el.accept || '').trim();
            s += (acc && acc !== '*/*') ? 30 : 10;
            if (wantMulti && el.multiple) s += 10;
            const rect = el.getBoundingClientRect ? el.getBoundingClientRect() : { width: 0, height: 0 };
            if (rect.width > 0 || rect.height > 0) s += 4;
            const parentRect = el.parentElement?.getBoundingClientRect?.() || { width: 0, height: 0 };
            if (parentRect.width > 0 && parentRect.height > 0) s += 6;
            return s;
          };
          compatible.sort((a, b) => score(b) - score(a));
          return compatible[0];
        })()`,
        returnByValue: false,
      })
      const foundObjId = (evalRes.result as { objectId?: string } | undefined)?.objectId
      if (!foundObjId) {
        throw new Error(
          files.length > 1
            ? '当前页面未找到兼容所有所选文件类型且支持多选的 <input type="file"> 控件。请先点击上传按钮展开控件，或分批单次上传。'
            : '当前页面未找到兼容该文件类型的 <input type="file"> 文件上传控件。请先点击页面上的「图片 / 视频 / 上传」按钮展开控件后再调用 browser_upload。',
        )
      }
      targetObjectId = foundObjId
      targetBackendNodeId = await resolveBackendIdFromObject(foundObjId)
      const meta = await inspectInputEl(foundObjId)
      matchedLabel = meta?.label || 'input[type="file"]'
    }

    const setParams: Record<string, unknown> = { files }
    if (targetBackendNodeId !== undefined) setParams.backendNodeId = targetBackendNodeId
    else if (targetObjectId) setParams.objectId = targetObjectId

    await send('DOM.setFileInputFiles', setParams)

    let actualFilesCount = files.length
    if (targetObjectId) {
      const readback = await send('Runtime.callFunctionOn', {
        objectId: targetObjectId,
        functionDeclaration: 'function() { return this.files ? this.files.length : -1; }',
        returnByValue: true,
      }).catch(() => null)
      const countVal = (readback?.result as { value?: unknown } | undefined)?.value
      if (typeof countVal === 'number' && countVal >= 0) actualFilesCount = countVal
    }
    if (screencastListeners.size > 0) schedulePostInputFrames([200, 800, 1600])
    return { matched: matchedLabel, filesCount: actualFilesCount }
  }

  function getDownloadStatus() {
    return { configured: downloadConfigured, path: downloadPath || null, error: downloadError }
  }

  function getRecentDownloads(): BrowserDownloadItem[] {
    return recentDownloads.slice()
  }

  async function pressKey(key: string): Promise<void> {
    const spec = KEY_CODE_MAP[key] ?? { code: key.length === 1 ? `Key${key.toUpperCase()}` : key, keyCode: key.length === 1 ? key.charCodeAt(0) : 0, text: key.length === 1 ? key : undefined }
    await send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: key === 'Space' ? ' ' : key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      ...(spec.text ? { text: spec.text } : {}),
    })
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: key === 'Space' ? ' ' : key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
    })
    if (screencastListeners.size > 0) schedulePostInputFrames([80, 350])
  }

  async function scroll(direction: 'up' | 'down' | 'top' | 'bottom', pixels = 600): Promise<void> {
    const expr = direction === 'top'
      ? 'window.scrollTo(0, 0)'
      : direction === 'bottom'
        ? 'window.scrollTo(0, document.body.scrollHeight || 99999)'
        : `window.scrollBy(0, ${direction === 'up' ? -Math.abs(pixels) : Math.abs(pixels)})`
    await send('Runtime.evaluate', { expression: expr, returnByValue: true })
    if (screencastListeners.size > 0) schedulePostInputFrames([80, 300])
  }

  async function waitFor(opts: { ms?: number; text?: string; urlContains?: string; timeoutMs?: number }): Promise<{ matched: boolean; url: string; title: string }> {
    if (opts.ms && !opts.text && !opts.urlContains) {
      await new Promise(r => setTimeout(r, Math.min(10_000, Math.max(50, opts.ms!))))
      const meta = await getPageMeta()
      return { matched: true, url: meta.url, title: meta.title }
    }
    const deadline = Date.now() + Math.min(15_000, Math.max(500, opts.timeoutMs ?? 6_000))
    while (Date.now() <= deadline) {
      const meta = await getPageMeta()
      const urlOk = !opts.urlContains || meta.url.includes(opts.urlContains)
      let textOk = true
      if (opts.text) {
        const ext = await extract()
        textOk = ext.text.includes(opts.text)
      }
      if (urlOk && textOk) return { matched: true, url: meta.url, title: meta.title }
      await new Promise(r => setTimeout(r, 250))
    }
    const meta = await getPageMeta()
    return { matched: false, url: meta.url, title: meta.title }
  }

  async function tabs(action: 'list' | 'new' | 'activate' | 'close', arg?: string): Promise<Record<string, unknown>> {
    if (action === 'list') {
      const res = await send('Target.getTargets')
      const infos = Array.isArray(res.targetInfos)
        ? (res.targetInfos as Array<{ targetId?: string; type?: string; title?: string; url?: string }>).filter(t => t.type === 'page')
        : []
      return { tabs: infos.map(t => ({ id: t.targetId, title: t.title || '', url: t.url || '' })) }
    }
    if (action === 'new') {
      const url = arg && /^https?:\/\//i.test(arg) ? arg : 'about:blank'
      const res = await send('Target.createTarget', { url })
      return { createdTargetId: res.targetId ?? null, url }
    }
    if (action === 'activate') {
      if (!arg) throw new Error('切换标签页需要 targetId')
      await send('Target.activateTarget', { targetId: arg })
      return { activated: arg }
    }
    if (!arg) throw new Error('关闭标签页需要 targetId')
    await send('Target.closeTarget', { targetId: arg })
    return { closed: arg }
  }

  async function extract(selector?: string): Promise<{ url: string; title: string; text: string }> {
    const expr = selector
      ? `(() => {
          const el = document.querySelector(${JSON.stringify(selector)});
          let txt = el ? (el.innerText || "") : "";
          if (!txt && el) {
            const clone = el.cloneNode(true);
            clone.querySelectorAll && clone.querySelectorAll("script,style,noscript,template").forEach(n => n.remove());
            txt = clone.textContent || "";
          }
          return JSON.stringify({ url: location.href, title: document.title || "", text: txt });
        })()`
      : `(() => {
          let txt = (document.body && document.body.innerText) || "";
          if (!txt && document.body) {
            const clone = document.body.cloneNode(true);
            clone.querySelectorAll && clone.querySelectorAll("script,style,noscript,template").forEach(n => n.remove());
            txt = clone.textContent || "";
          }
          return JSON.stringify({ url: location.href, title: document.title || "", text: txt });
        })()`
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
    // Mask any blind-filled secret fields visually right before capturing PNG so secret pixels cannot leak.
    await send('Runtime.evaluate', {
      expression: '(() => { document.querySelectorAll("[data-dao-blind-filled], input[type=password]").forEach(el => { el.dataset.daoPrevFilter = el.style.filter || ""; el.style.filter = "blur(8px)"; }); })()',
      returnByValue: true,
    }).catch(() => {})
    try {
      const res = await send('Page.captureScreenshot', { format: 'png' })
      const data = String(res.data || '')
      if (!data) throw new Error('页面截图失败')
      return { base64Png: data }
    } finally {
      await send('Runtime.evaluate', {
        expression: '(() => { document.querySelectorAll("[data-dao-blind-filled], input[type=password]").forEach(el => { el.style.filter = el.dataset.daoPrevFilter || ""; delete el.dataset.daoPrevFilter; }); })()',
        returnByValue: true,
      }).catch(() => {})
    }
  }

  /**
   * Out-of-Band Blind Fill inside a CDP Isolated World:
   * - Never logs or returns secret values
   * - Re-checks authoritative origin before writing DOM
   * - Supports both explicit @eN refs (via DOM.resolveNode) and CSS/semantic input matching
   */
  async function blindFillInIsolatedWorld(input: {
    expectedOrigin: string
    fields: BlindInputField[]
    values: Record<string, string>
    submitTarget?: string | null
    submit?: boolean
  }): Promise<BlindFillResult> {
    const meta = await getPageMeta()
    if (input.expectedOrigin && meta.origin && meta.origin !== input.expectedOrigin) {
      return {
        ok: false,
        origin: meta.origin,
        filledFields: [],
        submitted: false,
        error: '页面域名已变更，出于防钓鱼保护已中止盲填',
      }
    }

    // Strictly establish & verify CDP Isolated World BEFORE touching any field (including @eN refs).
    // Fail closed with zero writes and zero submit if an Isolated World cannot be established.
    let executionContextId: number | undefined
    let isolatedErr = ''
    try {
      const tree = await send('Page.getFrameTree')
      const frameId = (tree.frameTree as { frame?: { id?: string } } | undefined)?.frame?.id
      if (!frameId) {
        isolatedErr = '未获取到主页面 Frame ID'
      } else {
        const world = await send('Page.createIsolatedWorld', {
          frameId,
          worldName: 'dao-blind-fill',
          grantUniveralAccess: false,
        })
        if (typeof world.executionContextId === 'number') {
          executionContextId = world.executionContextId
        } else {
          isolatedErr = '未返回有效的隔离执行上下文 ID'
        }
      }
    } catch (err) {
      isolatedErr = err instanceof Error ? err.message : String(err)
    }

    if (executionContextId === undefined) {
      if (options.db) {
        recordAudit(options.db, 'system', 'browser.blind_fill_isolated_world_failed', {
          origin: meta.origin || input.expectedOrigin,
          error: isolatedErr.slice(0, 200),
        })
      }
      return {
        ok: false,
        origin: meta.origin || input.expectedOrigin,
        filledFields: [],
        submitted: false,
        error: `无法建立可信的 CDP Isolated World 隔离环境（${isolatedErr || '未知错误'}），已中止盲填。请重试或切换人工接管。`,
      }
    }

    const filledViaRef: string[] = []
    const remainingEntries: Array<{ id: string; kind: string; selector?: string; value: string }> = []

    for (const field of input.fields) {
      const val = input.values[field.id]
      if (!val) continue
      const isSecret = field.kind === 'password' || field.kind === 'otp'
      const refEntry = field.target ? refMap.get(field.target) : undefined
      if (refEntry?.backendDOMNodeId) {
        try {
          const resolved = await send('DOM.resolveNode', {
            backendNodeId: refEntry.backendDOMNodeId,
            executionContextId,
          })
          const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId
          if (objectId) {
            const callRes = await send('Runtime.callFunctionOn', {
              objectId,
              arguments: [{ value: val }, { value: isSecret }, { value: input.expectedOrigin }],
              functionDeclaration: `function(v, secret, expectedOrigin) {
                if (expectedOrigin && location.origin && location.origin !== expectedOrigin) return "ORIGIN_MISMATCH";
                this.focus && this.focus();
                var proto = this.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
                var setter = Object.getOwnPropertyDescriptor(proto, "value") && Object.getOwnPropertyDescriptor(proto, "value").set;
                if (setter) setter.call(this, v); else this.value = v;
                if (secret) this.setAttribute("data-dao-blind-filled", "1");
                this.dispatchEvent(new Event("input", { bubbles: true }));
                this.dispatchEvent(new Event("change", { bubbles: true }));
                return "OK";
              }`,
              returnByValue: true,
            })
            const statusVal = (callRes.result as { value?: string } | undefined)?.value
            if (statusVal === 'ORIGIN_MISMATCH') {
              return {
                ok: false,
                origin: meta.origin || input.expectedOrigin,
                filledFields: [...filledViaRef],
                submitted: false,
                error: '页面域名已变更，出于防钓鱼保护已中止盲填',
              }
            }
            if (statusVal === 'OK') {
              filledViaRef.push(field.id)
              continue
            }
          }
        } catch {
          // Fall through to semantic matching still inside the SAME Isolated World.
        }
      }
      remainingEntries.push({
        id: field.id,
        kind: field.kind,
        selector: field.target && !field.target.startsWith('@e') ? field.target : undefined,
        value: val,
      })
    }

    let isolatedResult: BlindFillResult = {
      ok: filledViaRef.length > 0,
      origin: meta.origin || input.expectedOrigin,
      filledFields: [...filledViaRef],
      submitted: false,
    }

    const submitRefEntry = input.submitTarget ? refMap.get(input.submitTarget) : undefined
    if (remainingEntries.length > 0 || (input.submit && !submitRefEntry)) {
      const payload = {
        expectedOrigin: input.expectedOrigin,
        entries: remainingEntries,
        submit: !!input.submit && !submitRefEntry,
        submitSelector: input.submitTarget && !input.submitTarget.startsWith('@e') ? input.submitTarget : undefined,
      }
      const evalRes = await send('Runtime.evaluate', {
        expression: `(${ISOLATED_BLIND_FILL_SCRIPT})(${JSON.stringify(payload)})`,
        contextId: executionContextId,
        returnByValue: true,
      })
      const val = (evalRes.result as { value?: BlindFillResult } | undefined)?.value
      if (val && typeof val === 'object') {
        isolatedResult = {
          ok: val.ok || filledViaRef.length > 0,
          origin: val.origin || meta.origin || input.expectedOrigin,
          filledFields: Array.from(new Set([...filledViaRef, ...(val.filledFields ?? [])])),
          submitted: !!val.submitted,
          error: val.error,
        }
      }
    }

    if (input.submit && submitRefEntry?.backendDOMNodeId && isolatedResult.ok) {
      const resolved = await send('DOM.resolveNode', {
        backendNodeId: submitRefEntry.backendDOMNodeId,
        executionContextId,
      })
      const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId
      if (objectId) {
        const subRes = await send('Runtime.callFunctionOn', {
          objectId,
          arguments: [{ value: input.expectedOrigin }],
          functionDeclaration: `function(expectedOrigin) {
            if (expectedOrigin && location.origin && location.origin !== expectedOrigin) return "ORIGIN_MISMATCH";
            this.scrollIntoView && this.scrollIntoView({ block: "center" });
            this.click();
            return "OK";
          }`,
          returnByValue: true,
        })
        if ((subRes.result as { value?: string } | undefined)?.value === 'OK') {
          isolatedResult.submitted = true
        }
      }
    }

    return isolatedResult
  }

  async function pushSnapshotFrame(onlyListener?: (frame: ScreencastFrameEvent) => void): Promise<void> {
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    if (!onlyListener && screencastListeners.size === 0) return
    if (snapshotInFlight && !onlyListener) return snapshotInFlight
    const task = (async () => {
      try {
        const meta = await getPageMeta().catch(() => ({ url: currentUrl || 'about:blank', title: currentTitle || '' }))
        const res = await send('Page.captureScreenshot', { format: 'jpeg', quality: 68 }, 6_000)
        const data = String(res.data || '')
        if (!data) return
        lastFrameAt = Date.now()
        const frame: ScreencastFrameEvent = {
          data,
          width: 1280,
          height: 800,
          url: meta.url || currentUrl || 'about:blank',
          title: meta.title ?? currentTitle ?? '',
          timestamp: lastFrameAt,
        }
        if (onlyListener) {
          if (screencastListeners.has(onlyListener)) {
            try { onlyListener(frame) } catch { /* ignore */ }
          }
        } else {
          for (const fn of screencastListeners) {
            try { fn(frame) } catch { /* ignore */ }
          }
        }
      } catch { /* ignore transient capture failures */ }
    })()
    if (!onlyListener) {
      snapshotInFlight = task.finally(() => { snapshotInFlight = null })
    }
    await task
  }

  function schedulePostInputFrames(delaysMs: number[]) {
    if (screencastListeners.size === 0) return
    for (const delay of delaysMs) {
      const t = setTimeout(() => {
        refreshTimers.delete(t)
        void pushSnapshotFrame()
      }, delay)
      t.unref?.()
      refreshTimers.add(t)
    }
  }

  async function subscribeScreencast(listener: (frame: ScreencastFrameEvent) => void): Promise<() => void> {
    await ensureConnected()
    screencastListeners.add(listener)
    if (!screencastActive) {
      screencastActive = true
      await send('Page.startScreencast', {
        format: 'jpeg',
        quality: 68,
        maxWidth: 1280,
        maxHeight: 800,
        everyNthFrame: 1,
      }).catch(() => {})
    }
    // Always push an immediate snapshot frame for EVERY viewer (not just the first),
    // so re-opening the drawer or switching views never hangs on a blank stage.
    void pushSnapshotFrame(listener)
    return () => {
      screencastListeners.delete(listener)
      if (screencastListeners.size === 0 && screencastActive) {
        screencastActive = false
        void send('Page.stopScreencast').catch(() => {})
      }
    }
  }

  async function dispatchHumanInput(input: HumanBrowserInput): Promise<{ url: string; title: string }> {
    await ensureConnected()
    if (input.kind === 'mouse') {
      const button = input.button ?? 'left'
      if (input.action === 'move') {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: input.x, y: input.y })
      } else if (input.action === 'down') {
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: input.x, y: input.y, button, clickCount: 1 })
      } else if (input.action === 'up') {
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: input.x, y: input.y, button, clickCount: 1 })
      } else if (input.action === 'click') {
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: input.x, y: input.y })
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: input.x, y: input.y, button, clickCount: 1 })
        await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: input.x, y: input.y, button, clickCount: 1 })
      } else if (input.action === 'wheel') {
        await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: input.x, y: input.y, deltaX: input.deltaX ?? 0, deltaY: input.deltaY ?? 0 })
      }
    } else if (input.kind === 'key') {
      if (input.action === 'press') {
        await pressKey(input.key)
      } else {
        const spec = KEY_CODE_MAP[input.key]
        await send('Input.dispatchKeyEvent', {
          type: input.action === 'down' ? 'keyDown' : 'keyUp',
          key: input.key,
          code: input.code ?? spec?.code ?? input.key,
          windowsVirtualKeyCode: spec?.keyCode ?? 0,
          modifiers: input.modifiers ?? 0,
        })
      }
    } else if (input.kind === 'text') {
      if (input.text) {
        await send('Input.insertText', { text: input.text })
        // Verify active input received text (some headless builds drop CJK insertText if focus wasn't editable);
        // fallback cleanly via native value setter without duplicating already-inserted text.
        await send('Runtime.evaluate', {
          expression: `(() => {
            const el = document.activeElement;
            if (!el || (el.tagName !== "INPUT" && el.tagName !== "TEXTAREA")) return;
            const txt = ${JSON.stringify(input.text)};
            if (typeof el.value === "string" && el.value.endsWith(txt)) return;
            const start = typeof el.selectionStart === "number" ? el.selectionStart : el.value.length;
            const end = typeof el.selectionEnd === "number" ? el.selectionEnd : el.value.length;
            const next = el.value.slice(0, start) + txt + el.value.slice(end);
            const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter) setter.call(el, next); else el.value = next;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          })()`,
          returnByValue: true,
        }).catch(() => {})
      }
    } else if (input.kind === 'nav') {
      if (input.action === 'goto' && input.url) {
        await open(input.url)
      } else if (input.action === 'back') {
        await send('Runtime.evaluate', { expression: 'history.back()', returnByValue: true })
        await new Promise(r => setTimeout(r, 300))
      } else if (input.action === 'forward') {
        await send('Runtime.evaluate', { expression: 'history.forward()', returnByValue: true })
        await new Promise(r => setTimeout(r, 300))
      } else if (input.action === 'reload') {
        await send('Page.reload', {})
        await new Promise(r => setTimeout(r, 350))
      }
    }
    const meta = await getPageMeta().catch(() => ({ url: currentUrl || 'about:blank', title: currentTitle || '' }))
    // Headless Chromium often skips Page.screencastFrame after clicks, scrolls, or static navigations;
    // push fresh frames so the human takeover canvas responds immediately.
    if (input.kind === 'nav' || (input.kind === 'mouse' && input.action === 'click') || (input.kind === 'key' && input.key === 'Enter')) {
      schedulePostInputFrames([60, 450, 1200])
    } else {
      schedulePostInputFrames([60, 260])
    }
    return { url: meta.url, title: meta.title }
  }

  function registerEphemeralSecret(value: string) {
    if (value && value.length >= 4) ephemeralSecrets.add(value)
  }

  function getEphemeralSecrets(): string[] {
    return Array.from(ephemeralSecrets)
  }

  function setSensitiveRetention(retainMs: number) {
    if (retainMs <= 0) {
      retainUntil = null
    } else {
      const bounded = Math.min(4 * 60 * 60 * 1000, retainMs)
      retainUntil = Date.now() + bounded
    }
  }

  async function scrubSensitiveState(
    reason = 'turn-end',
    scope: 'all' | 'critical' = 'all',
  ): Promise<{ ok: boolean; scrubbedOrigins: string[]; failedOrigins: string[]; error?: string }> {
    const isManual = reason.startsWith('manual:')
    const targetOrigins = Array.from(scope === 'critical' ? criticalOrigins : sensitiveOrigins)
    retainUntil = null
    ephemeralSecrets.clear()

    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (isManual && endpoint) {
        try {
          await ensureConnected()
        } catch {
          // Handled below as disconnected failure.
        }
      }
    }

    if (!ws || ws.readyState !== WebSocket.OPEN) {
      if (!isManual && targetOrigins.length === 0) {
        return { ok: true, scrubbedOrigins: [], failedOrigins: [] }
      }
      const errMsg = '浏览器 CDP 未连接，无法确认敏感登录态已清理'
      if (options.db) {
        recordAudit(options.db, 'system', 'browser.sensitive_scrub_failed', { reason, scope, origins: targetOrigins, error: errMsg })
      }
      return { ok: false, scrubbedOrigins: [], failedOrigins: targetOrigins, error: errMsg }
    }

    const errors: string[] = []
    const scrubbedOrigins: string[] = []
    const failedOrigins: string[] = []

    // Clear cookies strictly by scope:
    // - `critical` non-manual mode MUST NEVER fall back to global Network.clearBrowserCookies() (preserves normal site logins!).
    // - `all` or manual wipe clears all browser cookies + all tracked origins (plus current page origin if any).
    let cookiesCleared = false
    if (scope === 'critical' && !isManual) {
      if (targetOrigins.length === 0) {
        cookiesCleared = true
      } else {
        try {
          const res = await send('Network.getCookies', { urls: targetOrigins })
          if (!Array.isArray(res.cookies)) {
            throw new Error('CDP 未返回有效的按源 Cookie 列表')
          }
          const cookies = res.cookies as Array<{ name?: string; domain?: string; path?: string }>
          for (const c of cookies) {
            if (!c.name) continue
            await send('Network.deleteCookies', {
              name: c.name,
              ...(c.domain ? { domain: c.domain } : {}),
              ...(c.path ? { path: c.path } : {}),
            })
          }
          cookiesCleared = true
        } catch (err) {
          errors.push(`scoped-cookies: ${err instanceof Error ? err.message : String(err)}`)
        }
      }
    } else {
      try {
        await send('Network.clearBrowserCookies')
        cookiesCleared = true
      } catch (err) {
        errors.push(`cookies: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const originsToClear = new Set(targetOrigins)
    if (isManual && currentUrl && /^https?:\/\//i.test(currentUrl)) {
      try { originsToClear.add(new URL(currentUrl).origin) } catch { /* ignore */ }
    }

    for (const origin of originsToClear) {
      try {
        await send('Storage.clearDataForOrigin', { origin, storageTypes: 'all' })
        // Only remove origin from pending scrub sets when BOTH cookies and storage succeeded!
        if (cookiesCleared) {
          scrubbedOrigins.push(origin)
          criticalOrigins.delete(origin)
          sensitiveOrigins.delete(origin)
        } else {
          failedOrigins.push(origin)
        }
      } catch (err) {
        failedOrigins.push(origin)
        errors.push(`storage(${origin}): ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const ok = cookiesCleared && failedOrigins.length === 0
    if (options.db) {
      recordAudit(
        options.db,
        'system',
        ok ? 'browser.sensitive_scrubbed' : 'browser.sensitive_scrub_failed',
        ok
          ? { reason, scope, origins: scrubbedOrigins }
          : { reason, scope, scrubbedOrigins, failedOrigins, error: errors.join('; ').slice(0, 300) },
      )
    }
    return {
      ok,
      scrubbedOrigins,
      failedOrigins,
      ...(errors.length ? { error: errors.join('; ') } : {}),
    }
  }

  async function onTurnFinished() {
    // Always wipe turn-scoped blind-fill ephemeral secrets from memory at end of turn!
    ephemeralSecrets.clear()
    if (autoScrubMode === 'off') return
    if (retainUntil && Date.now() < retainUntil) return
    if (autoScrubMode === 'all') {
      if (sensitiveOrigins.size > 0) await scrubSensitiveState('turn-end', 'all')
    } else if (criticalOrigins.size > 0) {
      await scrubSensitiveState('turn-end', 'critical')
    }
  }

  function status(): BrowserStatus {
    return {
      configured: !!endpoint,
      connected: !!ws && ws.readyState === WebSocket.OPEN,
      currentUrl,
      currentTitle,
      sensitiveOriginsCount: sensitiveOrigins.size,
      retainUntil: retainUntil && retainUntil > Date.now() ? retainUntil : null,
      screencastViewers: screencastListeners.size,
      lastActivityAt,
    }
  }

  function getRef(ref: string): AriaRefEntry | undefined {
    return refMap.get(ref)
  }

  async function close() {
    clearInterval(idleTimer)
    for (const t of refreshTimers) clearTimeout(t)
    refreshTimers.clear()
    loadWaiters.clear()
    screencastListeners.clear()
    screencastActive = false
    ephemeralSecrets.clear()
    if (autoScrubMode === 'all' && sensitiveOrigins.size > 0) {
      await scrubSensitiveState('shutdown', 'all').catch(() => {})
    } else if (autoScrubMode === 'critical' && criticalOrigins.size > 0) {
      await scrubSensitiveState('shutdown', 'critical').catch(() => {})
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
    getPageMeta,
    getRef,
    open,
    snapshot,
    click,
    fill,
    uploadFiles,
    getRecentDownloads,
    getDownloadStatus,
    pressKey,
    scroll,
    waitFor,
    tabs,
    extract,
    screenshot,
    blindFillInIsolatedWorld,
    subscribeScreencast,
    dispatchHumanInput,
    registerEphemeralSecret,
    getEphemeralSecrets,
    setSensitiveRetention,
    scrubSensitiveState,
    onTurnFinished,
    close,
  }
}

export type CdpBrowserManager = ReturnType<typeof createCdpBrowserManager>
