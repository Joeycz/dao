import { lookup } from 'node:dns/promises'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { basename, extname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { BlindInputField, BrowserTabInfo } from '../../shared/protocol.ts'
import { recordAudit } from '../db.ts'
import { scrubSecrets, sliceSafeChars } from '../scrub.ts'
import { classifySensitiveUrl } from './sensitive-sites.ts'

export interface AriaRefEntry {
  ref: string
  role: string
  name: string
  value?: string
  backendDOMNodeId?: number
}

export interface BrowserSnapshot {
  tabId: string | null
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
  activeTabId: string | null
  tabs: BrowserTabInfo[]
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
  tabId: string | null
  tabs: BrowserTabInfo[]
  timestamp: number
}

export interface BrowserOpenOptions {
  tabId?: string
  newTab?: boolean
  reload?: boolean
  pinnedTabIds?: Set<string>
  ownerJobId?: string
  preferredTabId?: string
}

export type HumanBrowserInput =
  | { kind: 'mouse'; action: 'move' | 'down' | 'up' | 'click' | 'wheel'; x: number; y: number; button?: 'left' | 'right' | 'middle'; deltaX?: number; deltaY?: number }
  | { kind: 'key'; action: 'down' | 'up' | 'press'; key: string; code?: string; modifiers?: number }
  | { kind: 'text'; text: string }
  | { kind: 'nav'; action: 'goto' | 'back' | 'forward' | 'reload'; url?: string }
  | { kind: 'tab'; action: 'activate' | 'new' | 'close'; tabId?: string; url?: string }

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

export function formatAxTree(
  nodes: AxNode[],
  maxLines = 180,
  secrets: string[] = [],
): { treeText: string; refs: AriaRefEntry[] } {
  const byId = new Map<string, AxNode>()
  for (const n of nodes) byId.set(n.nodeId, n)
  const root = nodes[0]
  if (!root) return { treeText: '（页面无无障碍树节点）', refs: [] }

  const lines: string[] = []
  const refs: AriaRefEntry[] = []
  let refCounter = 0
  let lastPureTextDedupKey = ''

  function visit(nodeId: string, depth: number, parentName = '') {
    if (lines.length >= maxLines) return
    const node = byId.get(nodeId)
    if (!node) return
    const role = String(node.role?.value || '')
    const rawName = String(node.name?.value || '').replace(/\s+/g, ' ').trim()
    const rawVal = node.value?.value !== undefined ? String(node.value.value).replace(/\s+/g, ' ').trim() : undefined

    // Scrub secrets BEFORE truncating so long vault/blind-fill values never escape full-string matching.
    const name = rawName ? scrubSecrets(rawName, secrets) : ''
    const val = rawVal !== undefined ? scrubSecrets(rawVal, secrets) : undefined

    const isInteractive = INTERACTIVE_ROLES.has(role)
    const isRedundantStaticText = !isInteractive && role === 'StaticText' && !val && name !== '' && name === parentName
    const isMeaningful = !node.ignored && !isRedundantStaticText && MEANINGFUL_ROLES.has(role) && (name || val || isInteractive)

    if (isMeaningful) {
      let refTag = ''
      if (isInteractive) {
        const ref = `@e${++refCounter}`
        refs.push({ ref, role, name, value: val, backendDOMNodeId: node.backendDOMNodeId })
        refTag = `[${ref}] `
      }
      const indent = '  '.repeat(Math.min(depth, 8))
      const labelPart = name ? ` "${sliceSafeChars(name, 120)}"` : ''
      const valPart = val ? ` value="${sliceSafeChars(val, 80)}"` : ''
      const line = `${indent}${refTag}${role}${labelPart}${valPart}`
      const isPureTextRole = role === 'StaticText' || role === 'paragraph'
      if (isPureTextRole) {
        const dedupKey = `${depth}|${role}|${name}|${val ?? ''}`
        if (dedupKey !== lastPureTextDedupKey) {
          lines.push(line)
          lastPureTextDedupKey = dedupKey
        }
      } else {
        // Never collapse semantically distinct structural nodes such as adjacent equal table cells.
        lines.push(line)
        lastPureTextDedupKey = ''
      }
    }

    const nextParentName = isMeaningful ? name : parentName
    for (const childId of node.childIds ?? []) {
      visit(childId, isMeaningful ? depth + 1 : depth, nextParentName)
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

interface TabSession {
  id: string
  wsUrl: string
  ws: WebSocket | null
  connectPromise: Promise<void> | null
  inflight: Map<number, { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>
  refMap: Map<string, AriaRefEntry>
  loadWaiters: Set<() => void>
  url: string
  title: string
  createdAt: number
  lastActivityAt: number
  screencastActive: boolean
}

function isBlankUrl(url: string | null | undefined): boolean {
  if (!url) return true
  const lower = url.trim().toLowerCase()
  return !lower || lower === 'about:blank' || lower.startsWith('chrome://newtab') || lower.startsWith('edge://newtab')
}

function normalizeUrlForMatch(url: string): { exact: string; origin: string } | null {
  if (!/^https?:\/\//i.test(url)) return null
  try {
    const u = new URL(url)
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, '') : u.pathname
    return { exact: `${u.origin}${path}${u.search}`, origin: u.origin }
  } catch {
    return null
  }
}

function extractTargetIdFromWsUrl(wsUrl: string): string | null {
  try {
    const u = new URL(wsUrl)
    const seg = u.pathname.split('/').filter(Boolean).pop()
    return seg || null
  } catch {
    return null
  }
}

function isDisplayablePageTarget(t: { type?: string; url?: string; webSocketDebuggerUrl?: string }): boolean {
  if (t.type !== 'page' || !t.webSocketDebuggerUrl) return false
  const url = (t.url || '').toLowerCase()
  if (url.startsWith('devtools://') || url.startsWith('chrome-extension://')) return false
  return true
}

export function createCdpBrowserManager(options: {
  endpoint?: string
  downloadPath?: string
  hostDownloadDir?: string
  db?: DatabaseSync
  sensitiveSites?: string[]
  idleScrubMs?: number
  autoScrubMode?: 'critical' | 'all' | 'off'
  autoScrubSensitive?: boolean
  maxTabs?: number
  reuseNoReloadMs?: number
}) {
  const endpoint = options.endpoint?.trim() || ''
  const downloadPath = options.downloadPath?.trim() || ''
  const hostDownloadDir = options.hostDownloadDir?.trim() || ''
  const sensitiveSites = options.sensitiveSites ?? []
  const idleScrubMs = options.idleScrubMs ?? 30 * 60 * 1000
  const maxTabs = Math.max(2, Math.min(20, options.maxTabs ?? 8))
  const reuseNoReloadMs = Math.max(0, options.reuseNoReloadMs ?? 30_000)
  const autoScrubMode: 'critical' | 'all' | 'off' = options.autoScrubMode
    ?? (options.autoScrubSensitive === true ? 'all' : options.autoScrubSensitive === false ? 'off' : 'critical')

  let nextId = 1
  const tabPool = new Map<string, TabSession>()
  const tabLeases = new Map<string, string>() // tabId -> active jobId
  let activeTabId: string | null = null
  let lastActivityAt: number | null = null
  let retainUntil: number | null = null
  let downloadConfigured = false
  let downloadError: string | null = null
  const sensitiveOrigins = new Set<string>()
  const criticalOrigins = new Set<string>()
  const ephemeralSecrets = new Set<string>()
  const recentDownloads: BrowserDownloadItem[] = []
  const screencastListeners = new Set<(frame: ScreencastFrameEvent) => void>()
  const tabListeners = new Set<(tabs: BrowserTabInfo[], activeId: string | null) => void>()
  let lastFrameAt = 0
  let snapshotInFlight: Promise<void> | null = null
  const refreshTimers = new Set<NodeJS.Timeout>()
  const popupOpenerByTabId = new Map<string, string>() // popup tabId -> opener tabId
  let lastHumanInputAt = 0

  function getActiveTab(): TabSession | null {
    if (activeTabId && tabPool.has(activeTabId)) return tabPool.get(activeTabId)!
    const first = tabPool.values().next().value as TabSession | undefined
    if (first) activeTabId = first.id
    return first ?? null
  }

  function getAnyConnectedTab(): TabSession | null {
    const active = getActiveTab()
    if (active?.ws && active.ws.readyState === WebSocket.OPEN) return active
    for (const tab of tabPool.values()) {
      if (tab.ws && tab.ws.readyState === WebSocket.OPEN) return tab
    }
    return null
  }

  function listTabsSnapshot(): BrowserTabInfo[] {
    return Array.from(tabPool.values()).map(t => ({
      id: t.id,
      url: t.url || 'about:blank',
      title: t.title || '',
      active: t.id === activeTabId,
    }))
  }

  function broadcastTabs() {
    if (tabListeners.size === 0) return
    const snap = listTabsSnapshot()
    for (const fn of tabListeners) {
      try { fn(snap, activeTabId) } catch { /* ignore */ }
    }
  }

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
    if (autoScrubMode === 'off' || !lastActivityAt || !getAnyConnectedTab()) return
    if (retainUntil && Date.now() < retainUntil) return
    const targetSet = autoScrubMode === 'all' ? sensitiveOrigins : criticalOrigins
    if (Date.now() - lastActivityAt >= idleScrubMs && targetSet.size > 0) {
      void scrubSensitiveState('idle-timeout', autoScrubMode === 'all' ? 'all' : 'critical').catch(() => {})
    }
  }, Math.min(60_000, Math.max(5_000, Math.floor(idleScrubMs / 4))))
  idleTimer.unref?.()

  async function resolveHttpBase(): Promise<{ base: string; resolvedHost: string; port: string } | null> {
    if (!endpoint) throw new Error('未配置云端浏览器（DAO_BROWSER_WS_ENDPOINT）')
    if (endpoint.startsWith('ws://') || endpoint.startsWith('wss://')) return null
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
    return {
      base: parsed.toString().replace(/\/+$/, ''),
      resolvedHost,
      port: parsed.port,
    }
  }

  function normalizeReturnedWs(wsUrl: string, httpInfo: { resolvedHost: string; port: string } | null): string {
    if (!httpInfo) return wsUrl
    try {
      const u = new URL(wsUrl)
      if (httpInfo.resolvedHost && httpInfo.resolvedHost !== '127.0.0.1' && httpInfo.resolvedHost !== 'localhost') {
        u.hostname = httpInfo.resolvedHost.includes(':') ? `[${httpInfo.resolvedHost}]` : httpInfo.resolvedHost
        if (httpInfo.port) u.port = httpInfo.port
      }
      return u.toString()
    } catch {
      return wsUrl
    }
  }

  function createTabEntry(id: string, wsUrl: string, url = 'about:blank', title = ''): TabSession {
    const now = Date.now()
    return {
      id,
      wsUrl,
      ws: null,
      connectPromise: null,
      inflight: new Map(),
      refMap: new Map(),
      loadWaiters: new Set(),
      url: url || 'about:blank',
      title: title || '',
      createdAt: now,
      lastActivityAt: now,
      screencastActive: false,
    }
  }

  function rejectTabInflight(tab: TabSession, reason: string) {
    for (const [id, entry] of tab.inflight.entries()) {
      clearTimeout(entry.timer)
      entry.reject(new Error(reason))
      tab.inflight.delete(id)
    }
  }

  function sendFireAndForgetOnTab(tab: TabSession, method: string, params: Record<string, unknown> = {}) {
    if (!tab.ws || tab.ws.readyState !== WebSocket.OPEN) return
    const id = nextId++
    tab.ws.send(JSON.stringify({ id, method, params }))
  }

  async function syncTargetsFromHttp(createIfEmpty = true): Promise<{ addedIds: string[]; removedIds: string[] }> {
    const addedIds: string[] = []
    const removedIds: string[] = []
    const httpInfo = await resolveHttpBase()
    if (!httpInfo) {
      if (tabPool.size === 0) {
        const entry = createTabEntry('default', endpoint)
        tabPool.set('default', entry)
        activeTabId = 'default'
        addedIds.push('default')
      }
      return { addedIds, removedIds }
    }
    let changed = false
    const listRes = await fetch(`${httpInfo.base}/json/list`, { signal: AbortSignal.timeout(5_000) })
    if (listRes.ok) {
      const targets = await listRes.json() as Array<{ id?: string; type?: string; title?: string; url?: string; webSocketDebuggerUrl?: string }>
      const pages = targets.filter(isDisplayablePageTarget)
      const seen = new Set<string>()
      let fallbackIdx = 1
      for (const t of pages) {
        const id = t.id || extractTargetIdFromWsUrl(t.webSocketDebuggerUrl!) || `page-${fallbackIdx++}`
        const wsUrl = normalizeReturnedWs(t.webSocketDebuggerUrl!, httpInfo)
        seen.add(id)
        const existing = tabPool.get(id)
        if (existing) {
          existing.wsUrl = wsUrl
          if (!existing.ws || existing.ws.readyState !== WebSocket.OPEN) {
            if (t.url) existing.url = t.url
            if (t.title !== undefined) existing.title = t.title
          } else if (isBlankUrl(existing.url) && t.url && !isBlankUrl(t.url)) {
            existing.url = t.url
            if (t.title) existing.title = t.title
          }
        } else {
          const entry = createTabEntry(id, wsUrl, t.url || 'about:blank', t.title || '')
          tabPool.set(id, entry)
          trackUrlOrigin(entry.url)
          addedIds.push(id)
          changed = true
        }
      }
      if (seen.size > 0) {
        for (const [id, tab] of Array.from(tabPool.entries())) {
          if (!seen.has(id)) {
            rejectTabInflight(tab, '标签页已关闭')
            try { tab.ws?.close() } catch { /* ignore */ }
            tabPool.delete(id)
            removedIds.push(id)
            changed = true
          }
        }
      }
    }
    if (tabPool.size === 0 && createIfEmpty) {
      const created = await createRawTab('about:blank')
      if (!created) throw new Error('无法从 Chrome DevTools 接口获取页面 WebSocket 地址')
      addedIds.push(created.id)
      changed = true
    }
    if (!activeTabId || !tabPool.has(activeTabId)) {
      const preferredOpener = activeTabId ? popupOpenerByTabId.get(activeTabId) : undefined
      const fallback = (preferredOpener ? tabPool.get(preferredOpener) : undefined)
        ?? (tabPool.values().next().value as TabSession | undefined)
      activeTabId = fallback?.id ?? null
      changed = true
    }
    for (const id of removedIds) {
      popupOpenerByTabId.delete(id)
    }
    if (changed) broadcastTabs()
    return { addedIds, removedIds }
  }

  async function followHumanOpenedPopup(
    beforeIds: Set<string>,
    openerId: string,
    expectedUrl?: string,
  ): Promise<string | null> {
    const { addedIds } = await syncTargetsFromHttp(false).catch(() => ({ addedIds: [] as string[], removedIds: [] as string[] }))
    const freshIds = addedIds.filter(id => !beforeIds.has(id) && tabPool.has(id))
    if (freshIds.length === 0) return null
    const preferred = (expectedUrl && freshIds.find(id => {
      const u = tabPool.get(id)?.url || ''
      return u === expectedUrl || (expectedUrl.length > 12 && u.startsWith(expectedUrl.slice(0, 40)))
    })) || freshIds[0]!
    popupOpenerByTabId.set(preferred, openerId)
    await activateTab(preferred).catch(() => {})
    schedulePostInputFrames([150, 550, 1200])
    return preferred
  }

  async function recoverClosedActiveTab(closedTabId: string): Promise<void> {
    await new Promise(r => setTimeout(r, 80))
    if (activeTabId !== closedTabId && activeTabId && tabPool.has(activeTabId)) return
    const openerId = popupOpenerByTabId.get(closedTabId)
    await syncTargetsFromHttp(false).catch(() => {})
    if (tabPool.has(closedTabId)) return
    const targetId = (openerId && tabPool.has(openerId))
      ? openerId
      : (activeTabId && tabPool.has(activeTabId)
          ? activeTabId
          : (tabPool.keys().next().value as string | undefined))
    if (targetId) {
      await activateTab(targetId).catch(() => {})
      schedulePostInputFrames([150, 600, 1400])
    }
  }

  async function createRawTab(initialUrl = 'about:blank'): Promise<TabSession | null> {
    const httpInfo = await resolveHttpBase()
    if (httpInfo) {
      const encoded = initialUrl && initialUrl !== 'about:blank' ? `?${encodeURIComponent(initialUrl)}` : ''
      const tryCreate = async (method: 'PUT' | 'GET') => {
        try {
          const res = await fetch(`${httpInfo.base}/json/new${encoded}`, { method, signal: AbortSignal.timeout(5_000) })
          if (!res.ok) return { status: res.status, data: null }
          const data = await res.json() as { id?: string; url?: string; title?: string; webSocketDebuggerUrl?: string }
          return { status: res.status, data }
        } catch {
          return { status: 0, data: null }
        }
      }
      let resp = await tryCreate('PUT')
      if (!resp.data && resp.status === 405) {
        resp = await tryCreate('GET')
      }
      if (resp.data?.webSocketDebuggerUrl) {
        const id = resp.data.id || extractTargetIdFromWsUrl(resp.data.webSocketDebuggerUrl) || `page-${Date.now()}`
        const wsUrl = normalizeReturnedWs(resp.data.webSocketDebuggerUrl, httpInfo)
        const existing = tabPool.get(id)
        if (existing) {
          existing.wsUrl = wsUrl
          return existing
        }
        const entry = createTabEntry(id, wsUrl, resp.data.url || initialUrl, resp.data.title || '')
        tabPool.set(id, entry)
        broadcastTabs()
        return entry
      }
    }
    // Fallback: Target.createTarget via any connected tab + re-sync /json/list.
    const anchor = getAnyConnectedTab()
    if (anchor) {
      try {
        const res = await sendOnTab(anchor, 'Target.createTarget', { url: initialUrl })
        const createdId = typeof res.targetId === 'string' && res.targetId ? res.targetId : null
        if (createdId) {
          await syncTargetsFromHttp(false).catch(() => {})
          const found = tabPool.get(createdId)
          if (found) return found
        }
      } catch { /* single-tab mock fallback */ }
    }
    return null
  }

  async function connectTab(tab: TabSession): Promise<void> {
    if (tab.ws && tab.ws.readyState === WebSocket.OPEN) return
    if (tab.connectPromise) return await tab.connectPromise
    const promise = (async () => {
      await new Promise<void>((resolve, reject) => {
        const socket = new WebSocket(tab.wsUrl)
        const timeout = setTimeout(() => {
          socket.close()
          reject(new Error('连接浏览器 CDP 超时'))
        }, 10_000)

        socket.addEventListener('open', () => {
          clearTimeout(timeout)
          tab.ws = socket
          resolve()
        }, { once: true })

        socket.addEventListener('error', () => {
          clearTimeout(timeout)
          reject(new Error('无法连接到浏览器 CDP 服务'))
        }, { once: true })

        socket.addEventListener('close', () => {
          const wasActive = activeTabId === tab.id
          if (tab.ws === socket) {
            tab.ws = null
            tab.screencastActive = false
          }
          rejectTabInflight(tab, '浏览器 CDP 连接已关闭')
          if (wasActive && screencastListeners.size > 0) {
            void recoverClosedActiveTab(tab.id)
          }
        })

        socket.addEventListener('message', ev => {
          try {
            const msg = JSON.parse(String(ev.data)) as CdpMessage
            if (msg.id !== undefined) {
              const pending = tab.inflight.get(msg.id)
              if (!pending) return
              clearTimeout(pending.timer)
              tab.inflight.delete(msg.id)
              if (msg.error) {
                pending.reject(new Error(msg.error.message || `CDP 错误 ${msg.error.code ?? ''}`))
              } else {
                pending.resolve(msg.result ?? {})
              }
              return
            }
            if (msg.method === 'Page.loadEventFired' || msg.method === 'Page.frameStoppedLoading') {
              for (const fn of tab.loadWaiters) {
                try { fn() } catch { /* ignore */ }
              }
              tab.loadWaiters.clear()
              return
            }
            if (msg.method === 'Page.frameNavigated' && msg.params) {
              const frame = msg.params.frame as { parentId?: string; url?: string } | undefined
              if (frame && !frame.parentId && frame.url) {
                tab.url = frame.url
                tab.lastActivityAt = Date.now()
                trackUrlOrigin(frame.url)
                broadcastTabs()
              }
              return
            }
            if (msg.method === 'Page.navigatedWithinDocument' && msg.params) {
              const navUrl = msg.params.url as string | undefined
              if (navUrl) {
                tab.url = navUrl
                tab.lastActivityAt = Date.now()
                trackUrlOrigin(navUrl)
                broadcastTabs()
              }
              return
            }
            if (msg.method === 'Page.windowOpen' && msg.params) {
              const openUrl = typeof msg.params.url === 'string' ? msg.params.url : ''
              if (tab.id === activeTabId && screencastListeners.size > 0 && Date.now() - lastHumanInputAt < 5_000) {
                const beforeIds = new Set(tabPool.keys())
                const openerId = tab.id
                for (const delay of [120, 450]) {
                  const timer = setTimeout(() => {
                    refreshTimers.delete(timer)
                    if (activeTabId !== openerId) return
                    void followHumanOpenedPopup(beforeIds, openerId, openUrl || undefined)
                  }, delay)
                  timer.unref?.()
                  refreshTimers.add(timer)
                }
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
              sendFireAndForgetOnTab(tab, 'Page.screencastFrameAck', { sessionId })
              if (data && tab.id === activeTabId && screencastListeners.size > 0) {
                lastFrameAt = Date.now()
                const frame: ScreencastFrameEvent = {
                  data,
                  width: Number(meta.deviceWidth || 1280),
                  height: Number(meta.deviceHeight || 800),
                  url: tab.url || 'about:blank',
                  title: tab.title || '',
                  tabId: tab.id,
                  tabs: listTabsSnapshot(),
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
      await sendRawOnTab(tab, 'Page.enable').catch(() => {})
      await sendRawOnTab(tab, 'Accessibility.enable').catch(() => {})
      await sendRawOnTab(tab, 'DOM.enable').catch(() => {})
      if (downloadPath && !downloadConfigured) {
        try {
          await sendRawOnTab(tab, 'Browser.setDownloadBehavior', {
            behavior: 'allow',
            downloadPath,
            eventsEnabled: true,
          })
          downloadConfigured = true
          downloadError = null
        } catch (err1) {
          try {
            await sendRawOnTab(tab, 'Page.setDownloadBehavior', { behavior: 'allow', downloadPath })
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
      await sendRawOnTab(tab, 'Emulation.setDeviceMetricsOverride', {
        width: 1280,
        height: 800,
        deviceScaleFactor: 1,
        mobile: false,
      }).catch(() => {})
    })()
    tab.connectPromise = promise.finally(() => { tab.connectPromise = null })
    await tab.connectPromise
  }

  async function sendRawOnTab(tab: TabSession, method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    if (!tab.ws || tab.ws.readyState !== WebSocket.OPEN) throw new Error('浏览器 CDP 未连接')
    const now = Date.now()
    tab.lastActivityAt = now
    lastActivityAt = now
    const id = nextId++
    return await new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        tab.inflight.delete(id)
        reject(new Error(`CDP 调用 ${method} 超时`))
      }, timeoutMs)
      tab.inflight.set(id, { resolve, reject, timer })
      tab.ws!.send(JSON.stringify({ id, method, params }))
    })
  }

  async function resolveTab(tabId?: string): Promise<TabSession> {
    if (tabId) {
      let found = tabPool.get(tabId)
      if (!found) {
        await syncTargetsFromHttp(false).catch(() => {})
        found = tabPool.get(tabId)
      }
      if (!found) throw new Error(`标签页 ${tabId} 不存在或已关闭`)
      return found
    }
    let active = getActiveTab()
    if (!active) {
      await syncTargetsFromHttp(true)
      active = getActiveTab()
    }
    if (!active) throw new Error('浏览器没有可用标签页')
    return active
  }

  async function sendOnTab(tab: TabSession, method: string, params: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown>> {
    await connectTab(tab)
    return await sendRawOnTab(tab, method, params, timeoutMs)
  }

  async function ensureActiveConnected(): Promise<TabSession> {
    const tab = await resolveTab()
    await connectTab(tab)
    return tab
  }

  async function activateTab(tabId: string): Promise<{ tabId: string; url: string; title: string; tabs: BrowserTabInfo[] }> {
    const tab = await resolveTab(tabId)
    await connectTab(tab)
    const prevId = activeTabId
    if (prevId && prevId !== tab.id) {
      const prevTab = tabPool.get(prevId)
      if (prevTab?.screencastActive) {
        prevTab.screencastActive = false
        void sendRawOnTab(prevTab, 'Page.stopScreencast').catch(() => {})
      }
    }
    activeTabId = tab.id
    tab.lastActivityAt = Date.now()
    lastActivityAt = tab.lastActivityAt

    const httpInfo = await resolveHttpBase().catch(() => null)
    if (httpInfo) {
      await fetch(`${httpInfo.base}/json/activate/${encodeURIComponent(tab.id)}`, { signal: AbortSignal.timeout(3_000) }).catch(() => {})
    }
    await sendOnTab(tab, 'Target.activateTarget', { targetId: tab.id }).catch(() => {})
    await getPageMeta(tab.id).catch(() => {})

    if (screencastListeners.size > 0) {
      if (!tab.screencastActive) {
        tab.screencastActive = true
        await sendOnTab(tab, 'Page.startScreencast', {
          format: 'jpeg',
          quality: 68,
          maxWidth: 1280,
          maxHeight: 800,
          everyNthFrame: 1,
        }).catch(() => {})
      }
      void pushSnapshotFrame()
    }
    broadcastTabs()
    return { tabId: tab.id, url: tab.url, title: tab.title, tabs: listTabsSnapshot() }
  }

  async function closeTab(tabId: string): Promise<{ closed: string; activeTabId: string | null; resetToBlank?: boolean; tabs: BrowserTabInfo[] }> {
    const tab = await resolveTab(tabId)
    if (tabPool.size <= 1) {
      // Keep the last remaining page alive on about:blank so headless Chromium never exits.
      await connectTab(tab).catch(() => {})
      await sendRawOnTab(tab, 'Page.navigate', { url: 'about:blank' }).catch(() => {})
      tab.url = 'about:blank'
      tab.title = ''
      tab.refMap.clear()
      tab.lastActivityAt = Date.now()
      broadcastTabs()
      if (screencastListeners.size > 0) schedulePostInputFrames([80, 300])
      return { closed: tab.id, activeTabId: tab.id, resetToBlank: true, tabs: listTabsSnapshot() }
    }

    const wasActive = activeTabId === tab.id
    if (tab.screencastActive) {
      tab.screencastActive = false
      void sendRawOnTab(tab, 'Page.stopScreencast').catch(() => {})
    }
    const httpInfo = await resolveHttpBase().catch(() => null)
    let closedViaHttp = false
    if (httpInfo) {
      const r = await fetch(`${httpInfo.base}/json/close/${encodeURIComponent(tab.id)}`, { signal: AbortSignal.timeout(3_000) }).catch(() => null)
      if (r?.ok) closedViaHttp = true
    }
    if (!closedViaHttp && tab.ws && tab.ws.readyState === WebSocket.OPEN) {
      await sendRawOnTab(tab, 'Target.closeTarget', { targetId: tab.id }).catch(() => {})
    }
    rejectTabInflight(tab, '标签页已关闭')
    try { tab.ws?.close() } catch { /* ignore */ }
    tab.ws = null
    tabPool.delete(tab.id)
    tabLeases.delete(tab.id)

    if (wasActive) {
      const remaining = Array.from(tabPool.values()).sort((a, b) => b.lastActivityAt - a.lastActivityAt)
      if (remaining[0]) {
        await activateTab(remaining[0].id).catch(() => {
          activeTabId = remaining[0]!.id
        })
      } else {
        activeTabId = null
      }
    }
    broadcastTabs()
    return { closed: tab.id, activeTabId, tabs: listTabsSnapshot() }
  }

  async function getPageMeta(tabId?: string): Promise<{ tabId: string; url: string; origin: string; title: string; readyState: string; isHtml: boolean; textLen: number }> {
    const tab = await resolveTab(tabId)
    const evalRes = await sendOnTab(tab, 'Runtime.evaluate', {
      expression: 'JSON.stringify({ url: location.href, origin: location.origin || "", title: document.title || "", readyState: document.readyState || "complete", isHtml: /html/i.test(document.contentType || "text/html"), textLen: (document.body && document.body.innerText ? document.body.innerText.trim().length : 0) })',
      returnByValue: true,
    })
    const raw = (evalRes.result as { value?: string } | undefined)?.value
    let url = tab.url || 'about:blank'
    let origin = ''
    let title = tab.title || ''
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
    const metaChanged = tab.url !== url || tab.title !== title
    tab.url = url
    tab.title = title
    trackUrlOrigin(url)
    if (metaChanged) broadcastTabs()
    return { tabId: tab.id, url, origin, title, readyState, isHtml, textLen }
  }

  function waitForLoadEvent(tab: TabSession, timeoutMs: number): { promise: Promise<void>; cancel: () => void } {
    let cancelFn = () => {}
    const promise = new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer)
        tab.loadWaiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, timeoutMs)
      timer.unref?.()
      cancelFn = done
      tab.loadWaiters.add(done)
    })
    return { promise, cancel: cancelFn }
  }

  async function open(
    url: string,
    openOpts: BrowserOpenOptions = {},
  ): Promise<{ tabId: string; url: string; title: string; sensitive: boolean; reused: boolean; reloaded: boolean; tabs: BrowserTabInfo[] }> {
    await syncTargetsFromHttp(true).catch(async () => {
      if (tabPool.size === 0) await ensureActiveConnected()
    })

    let targetTab: TabSession | null = null
    let reused = false
    let skipReload = false
    const wanted = normalizeUrlForMatch(url)
    const ownerJobId = openOpts.ownerJobId
    const isOwnedByOther = (id: string) => {
      const leaseOwner = tabLeases.get(id)
      return !!leaseOwner && (!ownerJobId || leaseOwner !== ownerJobId)
    }
    const preferOwn = (a: TabSession, b: TabSession) => {
      const aOwn = ownerJobId && tabLeases.get(a.id) === ownerJobId ? 1 : 0
      const bOwn = ownerJobId && tabLeases.get(b.id) === ownerJobId ? 1 : 0
      if (bOwn !== aOwn) return bOwn - aOwn
      const aPref = openOpts.preferredTabId && a.id === openOpts.preferredTabId ? 1 : 0
      const bPref = openOpts.preferredTabId && b.id === openOpts.preferredTabId ? 1 : 0
      if (bPref !== aPref) return bPref - aPref
      return (b.id === activeTabId ? 1 : 0) - (a.id === activeTabId ? 1 : 0) || b.lastActivityAt - a.lastActivityAt
    }

    if (openOpts.tabId) {
      targetTab = await resolveTab(openOpts.tabId)
      reused = true
      if (
        wanted
        && openOpts.reload !== true
        && normalizeUrlForMatch(targetTab.url)?.exact === wanted.exact
        && !isBlankUrl(targetTab.url)
        && Date.now() - targetTab.lastActivityAt < reuseNoReloadMs
      ) {
        skipReload = true
      }
    } else if (isBlankUrl(url) && !openOpts.newTab) {
      const available = Array.from(tabPool.values()).filter(t => !isOwnedByOther(t.id)).sort(preferOwn)
      if (available[0]) {
        targetTab = available[0]
        reused = true
      }
    } else {
      const allTabs = Array.from(tabPool.values())
      const availableTabs = allTabs.filter(t => !isOwnedByOther(t.id))
      // 1. Exact URL match among non-contended tabs: ALWAYS reuse idle/own tab directly.
      if (wanted) {
        const exactMatches = availableTabs
          .filter(t => normalizeUrlForMatch(t.url)?.exact === wanted.exact)
          .sort(preferOwn)
        if (exactMatches[0]) {
          targetTab = exactMatches[0]
          reused = true
          if (openOpts.reload !== true && Date.now() - targetTab.lastActivityAt < reuseNoReloadMs) {
            skipReload = true
          }
        }
      }
      // 2. Same-origin reuse among non-contended tabs:
      if (!targetTab && wanted) {
        const originMatches = availableTabs
          .filter(t => normalizeUrlForMatch(t.url)?.origin === wanted.origin)
          .sort(preferOwn)
        if (!openOpts.newTab && originMatches[0]) {
          targetTab = originMatches[0]
          reused = true
        } else if (openOpts.newTab && originMatches.length >= 2) {
          const oldestSameOrigin = [...originMatches].sort((a, b) => a.lastActivityAt - b.lastActivityAt)
          targetTab = oldestSameOrigin.find(t => t.id !== activeTabId) ?? oldestSameOrigin[0]!
          reused = true
        }
      }
      // 3. Idle about:blank tab (unowned or owned by same job):
      if (!targetTab && !openOpts.newTab) {
        const blankMatches = availableTabs
          .filter(t => isBlankUrl(t.url) && !openOpts.pinnedTabIds?.has(t.id))
          .sort(preferOwn)
        if (blankMatches[0]) {
          targetTab = blankMatches[0]
          reused = true
        }
      }
      // 4. Default sequential browsing reuses this job's own tab (or an unleased idle tab) in place.
      //    If every open tab is currently leased by other parallel jobs, fall through to step 5 to open a fresh tab!
      if (!targetTab && !openOpts.newTab && availableTabs.length > 0) {
        const sortedAvail = [...availableTabs].sort(preferOwn)
        targetTab = sortedAvail[0]!
        reused = true
      }
    }

    // 5. Open a fresh tab (explicit newTab=true, 0 tabs, or all existing tabs leased by other parallel jobs).
    if (!targetTab) {
      if (tabPool.size >= maxTabs) {
        const candidates = Array.from(tabPool.values())
          .filter(t => !isOwnedByOther(t.id) && !openOpts.pinnedTabIds?.has(t.id))
          .sort((a, b) => a.lastActivityAt - b.lastActivityAt)
        const evict = candidates[0]
          ?? Array.from(tabPool.values()).filter(t => !isOwnedByOther(t.id) && t.id !== activeTabId).sort((a, b) => a.lastActivityAt - b.lastActivityAt)[0]
          ?? Array.from(tabPool.values()).find(t => t.id !== activeTabId)
        if (evict) {
          await closeTab(evict.id).catch(() => {})
        }
      }
      const created = await createRawTab('about:blank')
      if (created) {
        targetTab = created
        reused = false
      } else {
        // Graceful fallback for single-tab mock CDP servers that do not support /json/new or Target.createTarget.
        targetTab = await resolveTab()
        reused = true
      }
    }

    if (ownerJobId && !isOwnedByOther(targetTab.id)) {
      tabLeases.set(targetTab.id, ownerJobId)
    }

    await activateTab(targetTab.id)

    const check = classifySensitiveUrl(url, sensitiveSites)
    if (check.sensitive) {
      sensitiveOrigins.add(check.origin)
      if (check.tier === 'critical') criticalOrigins.add(check.origin)
    }

    if (skipReload) {
      const meta = await getPageMeta(targetTab.id).catch(() => ({
        tabId: targetTab!.id,
        url: targetTab!.url || url,
        origin: '',
        title: targetTab!.title || '',
        readyState: 'complete',
        isHtml: true,
        textLen: 1,
      }))
      const afterCheck = /^https?:\/\//i.test(meta.url)
        ? classifySensitiveUrl(meta.url, sensitiveSites)
        : { sensitive: false, tier: 'normal' as const, origin: '' }
      if (screencastListeners.size > 0) void pushSnapshotFrame()
      return {
        tabId: targetTab.id,
        url: meta.url || url,
        title: meta.title,
        sensitive: check.sensitive || afterCheck.sensitive,
        reused: true,
        reloaded: false,
        tabs: listTabsSnapshot(),
      }
    }

    const prevUrl = targetTab.url
    const loadWait = waitForLoadEvent(targetTab, 10_000)
    await sendOnTab(targetTab, 'Page.navigate', { url })

    // On real Chromium, Page.navigate returns BEFORE the new document starts loading,
    // so getPageMeta() may still reflect the previous page (e.g. about:blank with readyState=complete).
    let meta = await getPageMeta(targetTab.id)
    const targetNorm = url.replace(/\/+$/, '')
    const alreadyLanded = meta.url.replace(/\/+$/, '') === targetNorm && meta.readyState === 'complete' && prevUrl !== url
    if (!alreadyLanded) {
      let settled = false
      const pollPromise = (async () => {
        const deadline = Date.now() + 8_000
        while (!settled && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 200))
          meta = await getPageMeta(targetTab!.id).catch(() => meta)
          const leftPrev = meta.url !== 'about:blank' && (meta.url !== prevUrl || prevUrl === url)
          if (leftPrev && meta.readyState === 'complete') break
        }
      })()
      await Promise.race([loadWait.promise, pollPromise])
      settled = true
      meta = await getPageMeta(targetTab.id).catch(() => meta)
    }
    loadWait.cancel()

    // Give SPA frameworks (React/X/Next) up to 2.5s to hydrate visible text when initial shell is empty.
    if (meta.isHtml && meta.textLen === 0 && /^https?:\/\//i.test(meta.url)) {
      const hydrateDeadline = Date.now() + 2_500
      while (Date.now() < hydrateDeadline) {
        await new Promise(r => setTimeout(r, 250))
        meta = await getPageMeta(targetTab.id).catch(() => meta)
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
    targetTab.refMap.clear()
    broadcastTabs()
    if (screencastListeners.size > 0) schedulePostInputFrames([80, 450])
    return {
      tabId: targetTab.id,
      url: finalUrl,
      title: meta.title,
      sensitive: check.sensitive || afterCheck.sensitive,
      reused,
      reloaded: true,
      tabs: listTabsSnapshot(),
    }
  }

  async function snapshot(tabId?: string, opts?: { secrets?: string[] }): Promise<BrowserSnapshot> {
    const tab = await resolveTab(tabId)
    const meta = await getPageMeta(tab.id)
    const ax = await sendOnTab(tab, 'Accessibility.getFullAXTree')
    const nodes = Array.isArray(ax.nodes) ? ax.nodes as AxNode[] : []
    const combinedSecrets = opts?.secrets?.length
      ? [...ephemeralSecrets, ...opts.secrets]
      : Array.from(ephemeralSecrets)
    const formatted = formatAxTree(nodes, 180, combinedSecrets)
    tab.refMap.clear()
    for (const r of formatted.refs) tab.refMap.set(r.ref, r)
    return { tabId: tab.id, url: meta.url, title: meta.title, treeText: formatted.treeText, refs: formatted.refs }
  }

  function clearTabRefs(tabId?: string) {
    const tab = tabId ? tabPool.get(tabId) : (activeTabId ? tabPool.get(activeTabId) : undefined)
    tab?.refMap.clear()
  }

  async function click(target: string, tabId?: string): Promise<{ clicked: string; tabId: string }> {
    const tab = await resolveTab(tabId)
    const entry = tab.refMap.get(target)
    if (entry?.backendDOMNodeId) {
      const resolved = await sendOnTab(tab, 'DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId })
      const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId
      if (objectId) {
        await sendOnTab(tab, 'Runtime.callFunctionOn', {
          objectId,
          functionDeclaration: 'function() { this.scrollIntoView?.({ block: "center" }); this.click(); }',
          returnByValue: true,
        })
        if (screencastListeners.size > 0 && tab.id === activeTabId) schedulePostInputFrames([80, 450, 1100])
        return { clicked: `${target} (${entry.role} "${entry.name}")`, tabId: tab.id }
      }
    }
    const res = await sendOnTab(tab, 'Runtime.evaluate', {
      expression: `(() => { const el = document.querySelector(${JSON.stringify(target)}); if (!el) return "NOT_FOUND"; el.scrollIntoView?.({ block: "center" }); el.click(); return "OK"; })()`,
      returnByValue: true,
    })
    if ((res.result as { value?: string } | undefined)?.value === 'NOT_FOUND') {
      throw new Error(`找不到目标元素：${target}`)
    }
    if (screencastListeners.size > 0 && tab.id === activeTabId) schedulePostInputFrames([80, 450, 1100])
    return { clicked: target, tabId: tab.id }
  }

  async function fill(target: string, value: string, markSecret = false, tabId?: string): Promise<{ filled: string; tabId: string }> {
    const tab = await resolveTab(tabId)
    const entry = tab.refMap.get(target)
    if (entry?.backendDOMNodeId) {
      const resolved = await sendOnTab(tab, 'DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId })
      const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId
      if (objectId) {
        const callRes = await sendOnTab(tab, 'Runtime.callFunctionOn', {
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
        return { filled: `${target} (${entry.role} "${entry.name}")`, tabId: tab.id }
      }
    }
    const res = await sendOnTab(tab, 'Runtime.evaluate', {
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
    return { filled: target, tabId: tab.id }
  }

  async function uploadFiles(
    target: string | undefined,
    files: string[],
    opts: { expectedOrigin?: string; tabId?: string } = {},
  ): Promise<{ matched: string; filesCount: number; tabId: string }> {
    if (files.length === 0) throw new Error('至少需要提供一个待上传文件路径')
    const tab = await resolveTab(opts.tabId)
    if (opts.expectedOrigin) {
      const meta = await getPageMeta(tab.id)
      if (meta.origin && meta.origin !== opts.expectedOrigin) {
        throw new Error(`页面已跳转至 ${meta.origin}，与上传确认时的来源 ${opts.expectedOrigin} 不一致，已中止上传`)
      }
    }

    const inspectInputEl = async (objectId: string): Promise<{ label: string; multiple: boolean; accept: string; disabled: boolean } | null> => {
      const info = await sendOnTab(tab, 'Runtime.callFunctionOn', {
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
      const desc = await sendOnTab(tab, 'DOM.describeNode', { objectId }).catch(() => null)
      const bid = (desc?.node as { backendNodeId?: number } | undefined)?.backendNodeId
      return typeof bid === 'number' ? bid : undefined
    }

    let targetObjectId: string | undefined
    let targetBackendNodeId: number | undefined
    let matchedLabel = target || 'input[type="file"]'

    if (target) {
      const entry = tab.refMap.get(target)
      if (entry?.backendDOMNodeId) {
        const resolved = await sendOnTab(tab, 'DOM.resolveNode', { backendNodeId: entry.backendDOMNodeId })
        const resolvedObjId = (resolved.object as { objectId?: string } | undefined)?.objectId
        if (resolvedObjId) {
          const located = await sendOnTab(tab, 'Runtime.callFunctionOn', {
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
        const evalRes = await sendOnTab(tab, 'Runtime.evaluate', {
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
      const evalRes = await sendOnTab(tab, 'Runtime.evaluate', {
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

    await sendOnTab(tab, 'DOM.setFileInputFiles', setParams)

    let actualFilesCount = files.length
    if (targetObjectId) {
      const readback = await sendOnTab(tab, 'Runtime.callFunctionOn', {
        objectId: targetObjectId,
        functionDeclaration: 'function() { return this.files ? this.files.length : -1; }',
        returnByValue: true,
      }).catch(() => null)
      const countVal = (readback?.result as { value?: unknown } | undefined)?.value
      if (typeof countVal === 'number' && countVal >= 0) actualFilesCount = countVal
    }
    if (screencastListeners.size > 0 && tab.id === activeTabId) schedulePostInputFrames([200, 800, 1600])
    return { matched: matchedLabel, filesCount: actualFilesCount, tabId: tab.id }
  }

  function getDownloadStatus() {
    return { configured: downloadConfigured, path: downloadPath || null, error: downloadError }
  }

  function getRecentDownloads(): BrowserDownloadItem[] {
    return recentDownloads.slice()
  }

  async function pressKey(key: string, tabId?: string): Promise<void> {
    const tab = await resolveTab(tabId)
    const spec = KEY_CODE_MAP[key] ?? { code: key.length === 1 ? `Key${key.toUpperCase()}` : key, keyCode: key.length === 1 ? key.charCodeAt(0) : 0, text: key.length === 1 ? key : undefined }
    await sendOnTab(tab, 'Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: key === 'Space' ? ' ' : key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
      ...(spec.text ? { text: spec.text } : {}),
    })
    await sendOnTab(tab, 'Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: key === 'Space' ? ' ' : key,
      code: spec.code,
      windowsVirtualKeyCode: spec.keyCode,
    })
    if (screencastListeners.size > 0 && tab.id === activeTabId) schedulePostInputFrames([80, 350])
  }

  async function scroll(direction: 'up' | 'down' | 'top' | 'bottom', pixels = 600, tabId?: string): Promise<void> {
    const tab = await resolveTab(tabId)
    const expr = direction === 'top'
      ? 'window.scrollTo(0, 0)'
      : direction === 'bottom'
        ? 'window.scrollTo(0, document.body.scrollHeight || 99999)'
        : `window.scrollBy(0, ${direction === 'up' ? -Math.abs(pixels) : Math.abs(pixels)})`
    await sendOnTab(tab, 'Runtime.evaluate', { expression: expr, returnByValue: true })
    if (screencastListeners.size > 0 && tab.id === activeTabId) schedulePostInputFrames([80, 300])
  }

  async function waitFor(opts: { ms?: number; text?: string; urlContains?: string; timeoutMs?: number; tabId?: string }): Promise<{ matched: boolean; tabId: string; url: string; title: string }> {
    const tab = await resolveTab(opts.tabId)
    if (opts.ms && !opts.text && !opts.urlContains) {
      await new Promise(r => setTimeout(r, Math.min(10_000, Math.max(50, opts.ms!))))
      const meta = await getPageMeta(tab.id)
      return { matched: true, tabId: tab.id, url: meta.url, title: meta.title }
    }
    const deadline = Date.now() + Math.min(15_000, Math.max(500, opts.timeoutMs ?? 6_000))
    while (Date.now() <= deadline) {
      const meta = await getPageMeta(tab.id)
      const urlOk = !opts.urlContains || meta.url.includes(opts.urlContains)
      let textOk = true
      if (opts.text) {
        const ext = await extract(undefined, tab.id)
        textOk = ext.text.includes(opts.text)
      }
      if (urlOk && textOk) return { matched: true, tabId: tab.id, url: meta.url, title: meta.title }
      await new Promise(r => setTimeout(r, 250))
    }
    const meta = await getPageMeta(tab.id)
    return { matched: false, tabId: tab.id, url: meta.url, title: meta.title }
  }

  async function tabs(action: 'list' | 'new' | 'activate' | 'close', arg?: string): Promise<Record<string, unknown>> {
    if (action === 'list') {
      await syncTargetsFromHttp(false).catch(() => {})
      if (tabPool.size === 0) {
        const tab = await ensureActiveConnected().catch(() => null)
        if (tab) {
          const res = await sendOnTab(tab, 'Target.getTargets').catch(() => ({} as Record<string, unknown>))
          const infos = Array.isArray(res.targetInfos)
            ? (res.targetInfos as Array<{ targetId?: string; type?: string; title?: string; url?: string }>).filter(t => t.type === 'page')
            : []
          if (infos.length > 0) {
            return { tabs: infos.map(t => ({ id: t.targetId, title: t.title || '', url: t.url || '', active: t.targetId === activeTabId })) }
          }
        }
      }
      return { activeTabId, tabs: listTabsSnapshot() }
    }
    if (action === 'new') {
      const url = arg && /^https?:\/\//i.test(arg) ? arg : 'about:blank'
      const opened = await open(url, { newTab: true })
      return { createdTargetId: opened.tabId, tabId: opened.tabId, url: opened.url, title: opened.title, tabs: opened.tabs }
    }
    if (action === 'activate') {
      if (!arg) throw new Error('切换标签页需要 targetId')
      const res = await activateTab(arg)
      return { activated: res.tabId, ...res }
    }
    if (!arg) throw new Error('关闭标签页需要 targetId')
    return await closeTab(arg)
  }

  async function extract(selector?: string, tabId?: string): Promise<{ tabId: string; url: string; title: string; text: string }> {
    const tab = await resolveTab(tabId)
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
    const res = await sendOnTab(tab, 'Runtime.evaluate', { expression: expr, returnByValue: true })
    const raw = (res.result as { value?: string } | undefined)?.value || '{}'
    const parsed = JSON.parse(raw) as { url?: string; title?: string; text?: string }
    const url = parsed.url || tab.url || ''
    const title = parsed.title || tab.title || ''
    if (url) tab.url = url
    if (title) tab.title = title
    return {
      tabId: tab.id,
      url,
      title,
      text: (parsed.text || '').replace(/\s+/g, ' ').trim(),
    }
  }

  async function screenshot(
    tabId?: string,
    opts?: { format?: 'png' | 'jpeg'; quality?: number },
  ): Promise<{ base64: string; base64Png: string; mimeType: 'image/png' | 'image/jpeg'; tabId: string; url: string; title: string }> {
    const tab = await resolveTab(tabId)
    await connectTab(tab)
    // Background tabs in Chromium may throttle compositor frames; activate target briefly when capturing another tab.
    if (tabId && tab.id !== activeTabId) {
      await sendOnTab(tab, 'Target.activateTarget', { targetId: tab.id }).catch(() => {})
    }
    const meta = await getPageMeta(tab.id).catch(() => ({ tabId: tab.id, url: tab.url, title: tab.title }))
    // Mask any blind-filled secret fields visually right before capturing screenshot so secret pixels cannot leak.
    await sendOnTab(tab, 'Runtime.evaluate', {
      expression: '(() => { document.querySelectorAll("[data-dao-blind-filled], input[type=password]").forEach(el => { el.dataset.daoPrevFilter = el.style.filter || ""; el.style.filter = "blur(8px)"; }); })()',
      returnByValue: true,
    }).catch(() => {})
    const format = opts?.format === 'jpeg' ? 'jpeg' : 'png'
    const cdpParams: Record<string, unknown> = format === 'jpeg'
      ? { format: 'jpeg', quality: Math.max(30, Math.min(95, opts?.quality ?? 60)) }
      : { format: 'png' }
    try {
      const res = await sendOnTab(tab, 'Page.captureScreenshot', cdpParams)
      const data = String(res.data || '')
      if (!data) throw new Error('页面截图失败')
      const mimeType: 'image/png' | 'image/jpeg' = format === 'jpeg' ? 'image/jpeg' : 'image/png'
      return { base64: data, base64Png: data, mimeType, tabId: tab.id, url: meta.url || tab.url, title: meta.title || tab.title }
    } finally {
      await sendOnTab(tab, 'Runtime.evaluate', {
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
    tabId?: string
  }): Promise<BlindFillResult> {
    const tab = await resolveTab(input.tabId)
    const meta = await getPageMeta(tab.id)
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
      const tree = await sendOnTab(tab, 'Page.getFrameTree')
      const frameId = (tree.frameTree as { frame?: { id?: string } } | undefined)?.frame?.id
      if (!frameId) {
        isolatedErr = '未获取到主页面 Frame ID'
      } else {
        const world = await sendOnTab(tab, 'Page.createIsolatedWorld', {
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
      const refEntry = field.target ? tab.refMap.get(field.target) : undefined
      if (refEntry?.backendDOMNodeId) {
        try {
          const resolved = await sendOnTab(tab, 'DOM.resolveNode', {
            backendNodeId: refEntry.backendDOMNodeId,
            executionContextId,
          })
          const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId
          if (objectId) {
            const callRes = await sendOnTab(tab, 'Runtime.callFunctionOn', {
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

    const submitRefEntry = input.submitTarget ? tab.refMap.get(input.submitTarget) : undefined
    if (remainingEntries.length > 0 || (input.submit && !submitRefEntry)) {
      const payload = {
        expectedOrigin: input.expectedOrigin,
        entries: remainingEntries,
        submit: !!input.submit && !submitRefEntry,
        submitSelector: input.submitTarget && !input.submitTarget.startsWith('@e') ? input.submitTarget : undefined,
      }
      const evalRes = await sendOnTab(tab, 'Runtime.evaluate', {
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
      const resolved = await sendOnTab(tab, 'DOM.resolveNode', {
        backendNodeId: submitRefEntry.backendDOMNodeId,
        executionContextId,
      })
      const objectId = (resolved.object as { objectId?: string } | undefined)?.objectId
      if (objectId) {
        const subRes = await sendOnTab(tab, 'Runtime.callFunctionOn', {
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
    const tab = getActiveTab()
    if (!tab || !tab.ws || tab.ws.readyState !== WebSocket.OPEN) return
    if (!onlyListener && screencastListeners.size === 0) return
    if (snapshotInFlight && !onlyListener) return snapshotInFlight
    const task = (async () => {
      try {
        const meta = await getPageMeta(tab.id).catch(() => ({ url: tab.url || 'about:blank', title: tab.title || '' }))
        const res = await sendRawOnTab(tab, 'Page.captureScreenshot', { format: 'jpeg', quality: 68 }, 6_000)
        const data = String(res.data || '')
        if (!data) return
        lastFrameAt = Date.now()
        const frame: ScreencastFrameEvent = {
          data,
          width: 1280,
          height: 800,
          url: meta.url || tab.url || 'about:blank',
          title: meta.title ?? tab.title ?? '',
          tabId: tab.id,
          tabs: listTabsSnapshot(),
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

  async function subscribeScreencast(
    listener: ((frame: ScreencastFrameEvent) => void) | {
      onFrame: (frame: ScreencastFrameEvent) => void
      onTabs?: (tabs: BrowserTabInfo[], activeId: string | null) => void
    },
  ): Promise<() => void> {
    const onFrame = typeof listener === 'function' ? listener : listener.onFrame
    const onTabs = typeof listener === 'function' ? undefined : listener.onTabs
    await syncTargetsFromHttp(true).catch(() => {})
    const tab = await ensureActiveConnected()
    screencastListeners.add(onFrame)
    if (onTabs) tabListeners.add(onTabs)
    if (!tab.screencastActive) {
      tab.screencastActive = true
      await sendOnTab(tab, 'Page.startScreencast', {
        format: 'jpeg',
        quality: 68,
        maxWidth: 1280,
        maxHeight: 800,
        everyNthFrame: 1,
      }).catch(() => {})
    }
    if (onTabs) {
      try { onTabs(listTabsSnapshot(), activeTabId) } catch { /* ignore */ }
    }
    // Always push an immediate snapshot frame for EVERY viewer (not just the first),
    // so re-opening the drawer or switching views never hangs on a blank stage.
    void pushSnapshotFrame(onFrame)
    return () => {
      screencastListeners.delete(onFrame)
      if (onTabs) tabListeners.delete(onTabs)
      if (screencastListeners.size === 0) {
        for (const t of tabPool.values()) {
          if (t.screencastActive) {
            t.screencastActive = false
            void sendRawOnTab(t, 'Page.stopScreencast').catch(() => {})
          }
        }
      }
    }
  }

  async function dispatchHumanInput(input: HumanBrowserInput): Promise<{ tabId: string | null; url: string; title: string; tabs: BrowserTabInfo[] }> {
    if (input.kind === 'tab') {
      await syncTargetsFromHttp(true).catch(() => {})
      if (input.action === 'activate') {
        if (input.tabId && tabPool.has(input.tabId)) {
          const res = await activateTab(input.tabId)
          schedulePostInputFrames([60, 300])
          return res
        }
        // Historical tab was already closed (e.g. after browser restart); reopen its URL smartly if provided.
        if (input.url && /^https?:\/\//i.test(input.url)) {
          const opened = await open(input.url)
          schedulePostInputFrames([80, 450])
          return { tabId: opened.tabId, url: opened.url, title: opened.title, tabs: opened.tabs }
        }
        const tab = await ensureActiveConnected()
        const meta = await getPageMeta(tab.id).catch(() => ({ url: tab.url, title: tab.title }))
        schedulePostInputFrames([60, 260])
        return { tabId: tab.id, url: meta.url, title: meta.title, tabs: listTabsSnapshot() }
      }
      if (input.action === 'new') {
        const targetUrl = input.url && /^https?:\/\//i.test(input.url) ? input.url : 'about:blank'
        const opened = await open(targetUrl, { newTab: true })
        schedulePostInputFrames([80, 350])
        return { tabId: opened.tabId, url: opened.url, title: opened.title, tabs: opened.tabs }
      }
      const targetCloseId = input.tabId || activeTabId
      if (targetCloseId) {
        await closeTab(targetCloseId)
      }
      const current = getActiveTab()
      schedulePostInputFrames([60, 260])
      return {
        tabId: current?.id ?? null,
        url: current?.url ?? 'about:blank',
        title: current?.title ?? '',
        tabs: listTabsSnapshot(),
      }
    }

    const tab = await ensureActiveConnected()
    lastHumanInputAt = Date.now()
    const mayOpenPopup = (input.kind === 'mouse' && (input.action === 'click' || input.action === 'up'))
      || (input.kind === 'key' && input.key === 'Enter')
    const beforeTabIds = mayOpenPopup ? new Set(tabPool.keys()) : null
    if (input.kind === 'mouse') {
      const button = input.button ?? 'left'
      if (input.action === 'move') {
        await sendOnTab(tab, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: input.x, y: input.y })
      } else if (input.action === 'down') {
        await sendOnTab(tab, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: input.x, y: input.y, button, clickCount: 1 })
      } else if (input.action === 'up') {
        await sendOnTab(tab, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: input.x, y: input.y, button, clickCount: 1 })
      } else if (input.action === 'click') {
        await sendOnTab(tab, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: input.x, y: input.y })
        await sendOnTab(tab, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: input.x, y: input.y, button, clickCount: 1 })
        await sendOnTab(tab, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: input.x, y: input.y, button, clickCount: 1 })
      } else if (input.action === 'wheel') {
        await sendOnTab(tab, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: input.x, y: input.y, deltaX: input.deltaX ?? 0, deltaY: input.deltaY ?? 0 })
      }
    } else if (input.kind === 'key') {
      if (input.action === 'press') {
        await pressKey(input.key, tab.id)
      } else {
        const spec = KEY_CODE_MAP[input.key]
        await sendOnTab(tab, 'Input.dispatchKeyEvent', {
          type: input.action === 'down' ? 'keyDown' : 'keyUp',
          key: input.key,
          code: input.code ?? spec?.code ?? input.key,
          windowsVirtualKeyCode: spec?.keyCode ?? 0,
          modifiers: input.modifiers ?? 0,
        })
      }
    } else if (input.kind === 'text') {
      if (input.text) {
        await sendOnTab(tab, 'Input.insertText', { text: input.text })
        // Verify active input received text (some headless builds drop CJK insertText if focus wasn't editable);
        // fallback cleanly via native value setter without duplicating already-inserted text.
        await sendOnTab(tab, 'Runtime.evaluate', {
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
        await open(input.url, { tabId: tab.id, reload: true })
      } else if (input.action === 'back') {
        await sendOnTab(tab, 'Runtime.evaluate', { expression: 'history.back()', returnByValue: true })
        await new Promise(r => setTimeout(r, 300))
      } else if (input.action === 'forward') {
        await sendOnTab(tab, 'Runtime.evaluate', { expression: 'history.forward()', returnByValue: true })
        await new Promise(r => setTimeout(r, 300))
      } else if (input.action === 'reload') {
        await sendOnTab(tab, 'Page.reload', {})
        await new Promise(r => setTimeout(r, 350))
      }
    }
    if (mayOpenPopup && beforeTabIds) {
      await new Promise(r => setTimeout(r, 150))
      const switchedTo = await followHumanOpenedPopup(beforeTabIds, tab.id)
      if (!switchedTo && screencastListeners.size > 0) {
        const openerId = tab.id
        const delayedCheck = setTimeout(() => {
          refreshTimers.delete(delayedCheck)
          if (activeTabId !== openerId) return
          void followHumanOpenedPopup(beforeTabIds, openerId)
        }, 450)
        delayedCheck.unref?.()
        refreshTimers.add(delayedCheck)
      }
    }
    const active = getActiveTab() ?? tab
    const meta = await getPageMeta(active.id).catch(() => ({ url: active.url || 'about:blank', title: active.title || '' }))
    // Headless Chromium often skips Page.screencastFrame after clicks, scrolls, or static navigations;
    // push fresh frames so the human takeover canvas responds immediately.
    if (input.kind === 'nav' || (input.kind === 'mouse' && input.action === 'click') || (input.kind === 'key' && input.key === 'Enter')) {
      schedulePostInputFrames([60, 450, 1200])
    } else {
      schedulePostInputFrames([60, 260])
    }
    return { tabId: active.id, url: meta.url, title: meta.title, tabs: listTabsSnapshot() }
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

    let tab = getAnyConnectedTab()
    if (!tab && isManual && endpoint) {
      try {
        tab = await ensureActiveConnected()
      } catch {
        // Handled below as disconnected failure.
      }
    }

    if (!tab || !tab.ws || tab.ws.readyState !== WebSocket.OPEN) {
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
    // - `all` or manual wipe clears all browser cookies + all tracked origins (plus open tabs' origins if any).
    let cookiesCleared = false
    if (scope === 'critical' && !isManual) {
      if (targetOrigins.length === 0) {
        cookiesCleared = true
      } else {
        try {
          const res = await sendOnTab(tab, 'Network.getCookies', { urls: targetOrigins })
          if (!Array.isArray(res.cookies)) {
            throw new Error('CDP 未返回有效的按源 Cookie 列表')
          }
          const cookies = res.cookies as Array<{ name?: string; domain?: string; path?: string }>
          for (const c of cookies) {
            if (!c.name) continue
            await sendOnTab(tab, 'Network.deleteCookies', {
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
        await sendOnTab(tab, 'Network.clearBrowserCookies')
        cookiesCleared = true
      } catch (err) {
        errors.push(`cookies: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    const originsToClear = new Set(targetOrigins)
    if (isManual) {
      for (const openTab of tabPool.values()) {
        if (openTab.url && /^https?:\/\//i.test(openTab.url)) {
          try { originsToClear.add(new URL(openTab.url).origin) } catch { /* ignore */ }
        }
      }
    }

    for (const origin of originsToClear) {
      try {
        await sendOnTab(tab, 'Storage.clearDataForOrigin', { origin, storageTypes: 'all' })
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
    const active = getActiveTab()
    return {
      configured: !!endpoint,
      connected: !!getAnyConnectedTab(),
      currentUrl: active?.url ?? null,
      currentTitle: active?.title ?? null,
      activeTabId,
      tabs: listTabsSnapshot(),
      sensitiveOriginsCount: sensitiveOrigins.size,
      retainUntil: retainUntil && retainUntil > Date.now() ? retainUntil : null,
      screencastViewers: screencastListeners.size,
      lastActivityAt,
    }
  }

  function getRef(ref: string, tabId?: string): AriaRefEntry | undefined {
    const tab = tabId ? tabPool.get(tabId) : getActiveTab()
    return tab?.refMap.get(ref)
  }

  function getTabInfo(tabId?: string): BrowserTabInfo | null {
    const tab = tabId ? tabPool.get(tabId) : getActiveTab()
    if (!tab) return null
    return { id: tab.id, url: tab.url || 'about:blank', title: tab.title || '', active: tab.id === activeTabId }
  }

  function leaseTab(tabId: string, jobId: string) {
    if (!tabId || !jobId) return
    const existing = tabLeases.get(tabId)
    if (!existing || existing === jobId) {
      tabLeases.set(tabId, jobId)
    }
  }

  function releaseJobTabs(jobId: string) {
    for (const [tid, owner] of Array.from(tabLeases.entries())) {
      if (owner === jobId) tabLeases.delete(tid)
    }
  }

  function hasActiveLeases(): boolean {
    return tabLeases.size > 0
  }

  async function close() {
    clearInterval(idleTimer)
    for (const t of refreshTimers) clearTimeout(t)
    refreshTimers.clear()
    screencastListeners.clear()
    tabListeners.clear()
    tabLeases.clear()
    ephemeralSecrets.clear()
    if (autoScrubMode === 'all' && sensitiveOrigins.size > 0) {
      await scrubSensitiveState('shutdown', 'all').catch(() => {})
    } else if (autoScrubMode === 'critical' && criticalOrigins.size > 0) {
      await scrubSensitiveState('shutdown', 'critical').catch(() => {})
    }
    for (const tab of tabPool.values()) {
      tab.loadWaiters.clear()
      tab.screencastActive = false
      rejectTabInflight(tab, '浏览器管理器已关闭')
      if (tab.ws) {
        const s = tab.ws
        tab.ws = null
        try { s.close() } catch { /* ignore */ }
      }
    }
    tabPool.clear()
    popupOpenerByTabId.clear()
    activeTabId = null
  }

  return {
    configured: () => !!endpoint,
    status,
    listTabs: listTabsSnapshot,
    getTabInfo,
    activateTab,
    closeTab,
    getPageMeta,
    getRef,
    open,
    snapshot,
    clearTabRefs,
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
    leaseTab,
    releaseJobTabs,
    hasActiveLeases,
    close,
  }
}

export type CdpBrowserManager = ReturnType<typeof createCdpBrowserManager>
