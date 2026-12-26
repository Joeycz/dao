import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft, ArrowRight, Check, Eye, EyeOff, Globe, Lock, Maximize2, Minimize2, Plus, RefreshCw, ShieldAlert, Trash2, X,
} from 'lucide-react'
import type { BlindInputRequest, BrowserTabInfo, BrowserTakeoverRequest } from '../shared/protocol.ts'
import type { Post } from './client.ts'

export function BlindInputModal({ request, post }: {
  request: BlindInputRequest
  post: Post
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [autoSubmit, setAutoSubmit] = useState(request.autoSubmit ?? true)
  const [saveVault, setSaveVault] = useState(false)
  const [vaultPrefix, setVaultPrefix] = useState(() => {
    try {
      return new URL(request.url).hostname.replace(/^www\./, '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32)
    } catch {
      return ''
    }
  })
  const [busy, setBusy] = useState(false)

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    await post(`/browser/blind-fill/${request.id}`, {
      values,
      submit: autoSubmit,
      ...(saveVault && vaultPrefix.trim() ? { saveToVaultPrefix: vaultPrefix.trim() } : {}),
    })
    setBusy(false)
  }

  async function handleCancel() {
    if (busy) return
    setBusy(true)
    await post(`/browser/blind-fill/${request.id}`, { cancelled: true })
    setBusy(false)
  }

  return <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={request.title}>
    <div className="modal-card blind-modal">
      <div className="dialog-title">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Lock size={18} />{request.title}
        </span>
        <button type="button" aria-label="取消" onClick={() => void handleCancel()}><X size={19} /></button>
      </div>

      <div className="origin-verify">
        <Globe size={15} />
        <div>
          <strong>当前真实页面域名：{request.origin || request.url}</strong>
          <small>{request.url}</small>
        </div>
        {request.sensitive && <span className="pill-warn">高敏站点</span>}
      </div>

      <p className="privacy-banner">
        <ShieldAlert size={15} />
        <span>安全盲填说明：你输入的内容仅经控制面通过 CDP Isolated World 直接写入当前确认域名的目标输入框（页面本身会接收登录输入），<strong>绝不写入聊天记录、数据库或模型上下文</strong>，且页面回显（含短验证码）会自动脱敏。</span>
      </p>

      {request.reason && <p className="tab-hint">{request.reason}</p>}

      <form className="inline-form" onSubmit={e => void handleSubmit(e)}>
        {request.fields.map(field => {
          const isSecret = field.kind === 'password' || field.kind === 'otp'
          const show = !!revealed[field.id]
          return <div key={field.id} className="blind-field">
            <label htmlFor={`bf-${field.id}`}>{field.label}</label>
            <div className="token" style={{ margin: '4px 0 0' }}>
              <input
                id={`bf-${field.id}`}
                autoComplete="off"
                spellCheck={false}
                required={field.required !== false}
                type={isSecret && !show ? 'password' : 'text'}
                value={values[field.id] ?? ''}
                onChange={e => setValues(prev => ({ ...prev, [field.id]: e.target.value }))}
                placeholder={isSecret ? '安全输入（不进入模型上下文）' : `输入 ${field.label}`}
              />
              {isSecret && (
                <button
                  type="button"
                  onClick={() => setRevealed(prev => ({ ...prev, [field.id]: !prev[field.id] }))}
                  aria-label={show ? '隐藏' : '显示'}
                >
                  {show ? <EyeOff size={16} /> : <Eye size={16} />}
                </button>
              )}
            </div>
          </div>
        })}

        <label className="checkbox-row" style={{ margin: '6px 0 2px' }}>
          <input type="checkbox" checked={autoSubmit} onChange={e => setAutoSubmit(e.target.checked)} />
          填入后自动点击登录/提交按钮
        </label>
        {request.allowSaveToVault && <>
          <label className="checkbox-row" style={{ margin: '2px 0' }}>
            <input type="checkbox" checked={saveVault} onChange={e => setSaveVault(e.target.checked)} />
            同时加密存入 Dao 凭证金库（默认 ask 审批复用）
          </label>
          {saveVault && (
            <input
              placeholder="凭证前缀（如 aliyun_admin）"
              value={vaultPrefix}
              onChange={e => setVaultPrefix(e.target.value)}
            />
          )}
        </>}

        <div className="form-actions" style={{ marginTop: 8 }}>
          <button type="button" className="secondary" disabled={busy} onClick={() => void handleCancel()}>取消</button>
          <button type="submit" className="primary" style={{ flex: 1, height: 42 }} disabled={busy}>
            <Check size={16} />{busy ? '盲填中…' : '安全盲填到远程浏览器'}
          </button>
        </div>
      </form>
    </div>
  </div>
}

export interface LiveBrowserFrame {
  src: string
  width: number
  height: number
  url: string
  title: string
  tabId: string | null
  timestamp: number
}

export interface LiveBrowserStreamState {
  frame: LiveBrowserFrame | null
  status: 'idle' | 'connecting' | 'live' | 'error'
  currentUrl: string
  currentTitle: string
  activeTabId: string | null
  tabs: BrowserTabInfo[]
}

export function useLiveBrowserStream(enabled: boolean): LiveBrowserStreamState {
  const [frame, setFrame] = useState<LiveBrowserFrame | null>(null)
  const [status, setStatus] = useState<'idle' | 'connecting' | 'live' | 'error'>('idle')
  const [currentUrl, setCurrentUrl] = useState('')
  const [currentTitle, setCurrentTitle] = useState('')
  const [activeTabId, setActiveTabId] = useState<string | null>(null)
  const [tabs, setTabs] = useState<BrowserTabInfo[]>([])

  useEffect(() => {
    if (!enabled) {
      setStatus('idle')
      setFrame(null)
      return
    }
    let disposed = false
    let es: EventSource | null = null
    let reconnectTimer: number | null = null
    let watchdogTimer: number | null = null
    let attempt = 0

    const clearTimers = () => {
      if (reconnectTimer !== null) { window.clearTimeout(reconnectTimer); reconnectTimer = null }
      if (watchdogTimer !== null) { window.clearTimeout(watchdogTimer); watchdogTimer = null }
    }

    const scheduleReconnect = () => {
      if (disposed) return
      clearTimers()
      es?.close()
      es = null
      setStatus('error')
      const delay = Math.min(8000, 1500 * Math.pow(1.6, Math.min(attempt++, 4)))
      reconnectTimer = window.setTimeout(connect, delay)
    }

    const touchWatchdog = () => {
      if (watchdogTimer !== null) window.clearTimeout(watchdogTimer)
      watchdogTimer = window.setTimeout(scheduleReconnect, 35_000)
    }

    const applyTabsUpdate = (nextTabs?: BrowserTabInfo[], nextActiveId?: string | null) => {
      if (!Array.isArray(nextTabs)) return
      setTabs(nextTabs)
      const resolvedActive = nextActiveId ?? nextTabs.find(t => t.active)?.id ?? null
      setActiveTabId(resolvedActive)
      const activeEntry = nextTabs.find(t => t.id === resolvedActive) ?? nextTabs.find(t => t.active)
      if (activeEntry) {
        if (activeEntry.url) setCurrentUrl(activeEntry.url)
        if (activeEntry.title !== undefined) setCurrentTitle(activeEntry.title)
      }
    }

    const connect = () => {
      if (disposed) return
      clearTimers()
      setStatus('connecting')
      es = new EventSource('/api/browser/stream')
      touchWatchdog()

      es.addEventListener('ready', ev => {
        attempt = 0
        touchWatchdog()
        setStatus('live')
        try {
          const info = JSON.parse((ev as MessageEvent).data) as {
            currentUrl?: string
            currentTitle?: string
            activeTabId?: string | null
            tabs?: BrowserTabInfo[]
          }
          if (info.currentUrl) setCurrentUrl(info.currentUrl)
          if (info.currentTitle) setCurrentTitle(info.currentTitle)
          applyTabsUpdate(info.tabs, info.activeTabId)
        } catch { /* ignore */ }
      })
      es.addEventListener('tabs', ev => {
        attempt = 0
        touchWatchdog()
        try {
          const payload = JSON.parse((ev as MessageEvent).data) as {
            tabs?: BrowserTabInfo[]
            activeTabId?: string | null
          }
          applyTabsUpdate(payload.tabs, payload.activeTabId)
        } catch { /* ignore */ }
      })
      es.addEventListener('ping', () => touchWatchdog())
      es.addEventListener('frame', ev => {
        attempt = 0
        touchWatchdog()
        setStatus('live')
        try {
          const raw = JSON.parse((ev as MessageEvent).data) as {
            data: string
            width: number
            height: number
            url: string
            title: string
            tabId?: string | null
            tabs?: BrowserTabInfo[]
            timestamp?: number
          }
          const prefix = raw.data.startsWith('iVBOR') ? 'data:image/png;base64,' : 'data:image/jpeg;base64,'
          const next: LiveBrowserFrame = {
            src: prefix + raw.data,
            width: raw.width || 1280,
            height: raw.height || 800,
            url: raw.url || '',
            title: raw.title || '',
            tabId: raw.tabId ?? null,
            timestamp: raw.timestamp || Date.now(),
          }
          setFrame(next)
          if (next.url) setCurrentUrl(next.url)
          if (next.title) setCurrentTitle(next.title)
          if (next.tabId) setActiveTabId(next.tabId)
          if (Array.isArray(raw.tabs)) setTabs(raw.tabs)
        } catch { /* ignore */ }
      })
      es.addEventListener('error', () => scheduleReconnect())
    }

    connect()
    return () => {
      disposed = true
      clearTimers()
      es?.close()
    }
  }, [enabled])

  return { frame, status, currentUrl, currentTitle, activeTabId, tabs }
}

function formatTabLabel(tab: BrowserTabInfo): string {
  const title = (tab.title || '').trim()
  if (title) return title
  if (tab.url && /^https?:\/\//i.test(tab.url)) {
    try {
      return new URL(tab.url).hostname.replace(/^www\./, '')
    } catch { /* fallback */ }
  }
  return '新标签页'
}

export function LiveBrowserViewport({ takeover, post, stream, compact, onExpandToggle, expanded, onFinished }: {
  takeover: BrowserTakeoverRequest | null
  post: Post
  stream: LiveBrowserStreamState
  compact?: boolean
  expanded?: boolean
  onExpandToggle?: () => void
  onFinished?: () => void
}) {
  const [urlBar, setUrlBar] = useState(stream.currentUrl || takeover?.url || '')
  const [title, setTitle] = useState(stream.currentTitle || takeover?.title || '远程云端浏览器')
  const [localTabs, setLocalTabs] = useState<BrowserTabInfo[] | null>(null)
  const [textInput, setTextInput] = useState('')
  const [navBusy, setNavBusy] = useState(false)
  const [ripple, setRipple] = useState<{ x: number; y: number; key: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const imgRef = useRef<HTMLImageElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const urlInputRef = useRef<HTMLInputElement>(null)
  const editingUrlRef = useRef(false)
  const wheelAccRef = useRef<{ x: number; y: number; dx: number; dy: number; timer: number | null }>({
    x: 0, y: 0, dx: 0, dy: 0, timer: null,
  })

  const frameSrc = stream.frame?.src ?? ''
  const frameSize = { width: stream.frame?.width || 1280, height: stream.frame?.height || 800 }
  const streamStatus = stream.status === 'idle' ? 'connecting' : stream.status
  const displayTabs = stream.tabs.length > 0 ? stream.tabs : (localTabs ?? [])

  useEffect(() => {
    if (stream.tabs.length > 0) setLocalTabs(null)
  }, [stream.tabs])

  useEffect(() => {
    if (stream.currentUrl && !editingUrlRef.current) setUrlBar(stream.currentUrl)
  }, [stream.currentUrl])

  useEffect(() => {
    if (stream.currentTitle) setTitle(stream.currentTitle)
    else if (stream.currentUrl === 'about:blank') setTitle('新标签页')
  }, [stream.currentTitle, stream.currentUrl])

  function toViewportCoords(clientX: number, clientY: number): { x: number; y: number } {
    const img = imgRef.current
    if (!img) return { x: 0, y: 0 }
    const rect = img.getBoundingClientRect()
    const natW = img.naturalWidth || frameSize.width || 1280
    const natH = img.naturalHeight || frameSize.height || 800
    const boxRatio = rect.width / Math.max(1, rect.height)
    const imgRatio = natW / Math.max(1, natH)
    let drawW = rect.width
    let drawH = rect.height
    let offsetX = 0
    let offsetY = 0
    if (Math.abs(boxRatio - imgRatio) > 0.01) {
      if (boxRatio > imgRatio) {
        drawW = rect.height * imgRatio
        offsetX = (rect.width - drawW) / 2
      } else {
        drawH = rect.width / imgRatio
        offsetY = (rect.height - drawH) / 2
      }
    }
    const relX = (clientX - rect.left - offsetX) / Math.max(1, drawW)
    const relY = (clientY - rect.top - offsetY) / Math.max(1, drawH)
    const x = Math.round(relX * frameSize.width)
    const y = Math.round(relY * frameSize.height)
    return { x: Math.max(0, Math.min(frameSize.width, x)), y: Math.max(0, Math.min(frameSize.height, y)) }
  }

  async function sendInput(payload: object, isNav = false) {
    if (isNav) setNavBusy(true)
    const res = await post<{ ok: true; tabId?: string | null; url?: string; title?: string; tabs?: BrowserTabInfo[] }>('/browser/input', payload)
    if (isNav) setNavBusy(false)
    if (res.status === 'ok') {
      if (res.data.url && !editingUrlRef.current) setUrlBar(res.data.url)
      if (res.data.title !== undefined) setTitle(res.data.title || (res.data.url === 'about:blank' ? '新标签页' : '远程云端浏览器'))
      if (Array.isArray(res.data.tabs)) setLocalTabs(res.data.tabs)
    }
  }

  // Non-passive wheel handler so scrolling over the remote browser scrolls the remote page instead of the drawer.
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const onWheel = (e: WheelEvent) => {
      if (!imgRef.current) return
      e.preventDefault()
      const pt = toViewportCoords(e.clientX, e.clientY)
      const acc = wheelAccRef.current
      acc.x = pt.x
      acc.y = pt.y
      acc.dx += e.deltaX
      acc.dy += e.deltaY
      if (acc.timer === null) {
        acc.timer = window.setTimeout(() => {
          const { x, y, dx, dy } = acc
          acc.dx = 0
          acc.dy = 0
          acc.timer = null
          void sendInput({ kind: 'mouse', action: 'wheel', x, y, deltaX: Math.round(dx), deltaY: Math.round(dy) })
        }, 70)
      }
    }
    el.addEventListener('wheel', onWheel, { passive: false })
    return () => {
      el.removeEventListener('wheel', onWheel)
      if (wheelAccRef.current.timer !== null) {
        clearTimeout(wheelAccRef.current.timer)
        wheelAccRef.current.timer = null
      }
    }
  }, [frameSize.width, frameSize.height])

  async function handleFinishTakeover(completed: boolean) {
    if (!takeover || busy) return
    setBusy(true)
    await post(`/browser/takeover/${takeover.id}/complete`, { completed })
    setBusy(false)
    onFinished?.()
  }

  const isStaticImageUrl = /\.(jpe?g|png|gif|webp|svg|bmp)(\?.*)?$/i.test(urlBar)

  return <div className={`live-browser-wrap ${compact ? 'compact' : ''}`}>
    <div className="live-browser-status">
      <span className={`live-dot ${streamStatus}`} />
      <span>{navBusy ? '页面加载中…' : streamStatus === 'live' ? '实时交互已连接' : streamStatus === 'error' ? '连接异常' : '正在连接远程浏览器…'}</span>
      <span className="live-title" title={title}>{title}</span>
    </div>

    {takeover && <div className="takeover-banner">
      <strong>Dao 请求人工协助：</strong>{takeover.reason}
      <small>此处的点击与输入直接发往远程浏览器，不进入模型对话上下文。</small>
    </div>}

    {displayTabs.length > 0 && (
      <div className="browser-tabstrip" role="tablist" aria-label="浏览器标签页">
        {displayTabs.map(tab => {
          const label = formatTabLabel(tab)
          return (
            <div
              key={tab.id}
              role="tab"
              aria-selected={tab.active}
              className={`browser-tab ${tab.active ? 'active' : ''}`}
              title={tab.url && tab.url !== 'about:blank' ? `${label}\n${tab.url}` : label}
              onClick={() => {
                if (!tab.active) void sendInput({ kind: 'tab', action: 'activate', tabId: tab.id }, true)
              }}
            >
              <Globe size={12} className="browser-tab-ico" />
              <span className="browser-tab-title">{label}</span>
              <button
                type="button"
                className="browser-tab-close"
                aria-label={`关闭 ${label}`}
                title="关闭标签页"
                onClick={e => {
                  e.stopPropagation()
                  void sendInput({ kind: 'tab', action: 'close', tabId: tab.id }, true)
                }}
              >
                <X size={12} />
              </button>
            </div>
          )
        })}
        <button
          type="button"
          className="browser-tab-new"
          aria-label="新建标签页"
          title="新建标签页"
          disabled={navBusy}
          onClick={() => {
            void sendInput({ kind: 'tab', action: 'new' }, true).then(() => {
              urlInputRef.current?.focus()
              urlInputRef.current?.select()
            })
          }}
        >
          <Plus size={14} />
        </button>
      </div>
    )}

    <form className="browser-nav" onSubmit={e => {
      e.preventDefault()
      const raw = urlBar.trim()
      if (!raw) return
      editingUrlRef.current = false
      ;(document.activeElement as HTMLElement | null)?.blur()
      const targetUrl = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`
      setUrlBar(targetUrl)
      void sendInput({ kind: 'nav', action: 'goto', url: targetUrl }, true)
    }}>
      <button type="button" className="mini" disabled={navBusy} onClick={() => void sendInput({ kind: 'nav', action: 'back' }, true)} title="后退"><ArrowLeft size={14} /></button>
      <button type="button" className="mini" disabled={navBusy} onClick={() => void sendInput({ kind: 'nav', action: 'forward' }, true)} title="前进"><ArrowRight size={14} /></button>
      <button type="button" className="mini" disabled={navBusy} onClick={() => void sendInput({ kind: 'nav', action: 'reload' }, true)} title="刷新"><RefreshCw size={14} /></button>
      <input
        ref={urlInputRef}
        value={urlBar}
        onFocus={() => { editingUrlRef.current = true }}
        onBlur={() => { editingUrlRef.current = false }}
        onChange={e => setUrlBar(e.target.value)}
        placeholder="输入网址回车跳转，例如 https://example.com"
        aria-label="远程浏览器地址栏"
      />
      <button type="submit" className="mini" disabled={navBusy}>{navBusy ? '加载' : '前往'}</button>
      {onExpandToggle && (
        <button type="button" className="mini" onClick={onExpandToggle} title={expanded ? '收进右侧边栏' : '全屏放大窗口'}>
          {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
      )}
      <button type="button" className="mini danger" onClick={() => void post('/browser/scrub')} title="立即清空 Cookies 与存储">
        <Trash2 size={13} />
      </button>
    </form>

    {isStaticImageUrl && (
      <div className="browser-hint">当前标签页打开的是单张图片文件（非交互网页），可点「后退」或在地址栏输入网址访问任意网站。</div>
    )}

    <div
      ref={stageRef}
      className="browser-stage"
      tabIndex={0}
      onKeyDown={e => {
        const specialKeys = ['Enter', 'Backspace', 'Delete', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']
        if (specialKeys.includes(e.key)) {
          e.preventDefault()
          void sendInput({ kind: 'key', action: 'press', key: e.key })
          return
        }
        if (e.key.length === 1 && !e.metaKey && !e.ctrlKey && !e.altKey) {
          e.preventDefault()
          void sendInput({ kind: 'text', text: e.key })
        }
      }}
      onPaste={e => {
        const pasted = e.clipboardData?.getData('text/plain')
        if (pasted) {
          e.preventDefault()
          void sendInput({ kind: 'text', text: pasted })
        }
      }}
    >
      {frameSrc ? (
        <img
          ref={imgRef}
          src={frameSrc}
          alt={title}
          draggable={false}
          onClick={e => {
            stageRef.current?.focus()
            const stageRect = stageRef.current?.getBoundingClientRect()
            if (stageRect) {
              setRipple({ x: e.clientX - stageRect.left, y: e.clientY - stageRect.top, key: Date.now() })
            }
            const pt = toViewportCoords(e.clientX, e.clientY)
            void sendInput({ kind: 'mouse', action: 'click', x: pt.x, y: pt.y, button: 'left' })
          }}
        />
      ) : (
        <div className="stage-placeholder">
          {streamStatus === 'error' ? '无法连接远程浏览器，请确认云端浏览器已启动。' : '正在加载远程浏览器实时画面…'}
        </div>
      )}
      {ripple && (
        <span
          key={ripple.key}
          className="click-ripple"
          style={{ left: ripple.x, top: ripple.y }}
          onAnimationEnd={() => setRipple(null)}
        />
      )}
    </div>

    <form className="browser-ime" onSubmit={e => {
      e.preventDefault()
      if (!textInput) return
      void sendInput({ kind: 'text', text: textInput })
      setTextInput('')
    }}>
      <input
        value={textInput}
        onChange={e => setTextInput(e.target.value)}
        placeholder="中文/密码输入栏（英文可直接点画面键盘输入）"
      />
      <button type="submit" className="mini">输入</button>
      <button type="button" className="mini" onClick={() => void sendInput({ kind: 'key', action: 'press', key: 'Enter' })}>回车</button>
    </form>

    {takeover && <div className="takeover-footer" style={{ justifyContent: 'flex-end' }}>
      <button type="button" className="secondary" disabled={busy} onClick={() => void handleFinishTakeover(false)}>取消</button>
      <button type="button" className="primary" disabled={busy} onClick={() => void handleFinishTakeover(true)}>
        <Check size={15} />交还给 Dao 继续
      </button>
    </div>}
  </div>
}

export function RemoteBrowserModal({ takeover, post, stream, onClose, onDock }: {
  takeover: BrowserTakeoverRequest | null
  post: Post
  stream: LiveBrowserStreamState
  onClose: () => void
  onDock?: () => void
}) {
  return <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="远程浏览器实时接管">
    <div className="modal-card browser-modal">
      <div className="dialog-title">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Globe size={18} />{takeover ? '接管远程浏览器' : '远程云端浏览器'}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
          {onDock && (
            <button type="button" className="mini" onClick={onDock} title="收进右侧边栏并排查看对话">
              <Minimize2 size={14} />收进侧栏
            </button>
          )}
          {!takeover && <button type="button" aria-label="关闭" onClick={onClose}><X size={19} /></button>}
        </div>
      </div>
      <LiveBrowserViewport
        takeover={takeover}
        post={post}
        stream={stream}
        expanded
        onExpandToggle={onDock ?? onClose}
        onFinished={onClose}
      />
    </div>
  </div>
}
