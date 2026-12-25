import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft, ArrowRight, Check, Eye, EyeOff, Globe, Lock, Maximize2, Minimize2, RefreshCw, ShieldAlert, Trash2, X,
} from 'lucide-react'
import type { BlindInputRequest, BrowserTakeoverRequest } from '../shared/protocol.ts'
import type { Post } from './client.ts'

export function BlindInputModal({ request, post }: {
  request: BlindInputRequest
  post: Post
}) {
  const [values, setValues] = useState<Record<string, string>>({})
  const [revealed, setRevealed] = useState<Record<string, boolean>>({})
  const [autoSubmit, setAutoSubmit] = useState(request.autoSubmit ?? true)
  const [retainLogin, setRetainLogin] = useState(true)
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
      retainLoginMinutes: retainLogin ? 30 : 0,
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
        <span>安全盲填承诺：你输入的内容仅经控制面直接写入远程浏览器隔离环境（Isolated World），<strong>绝不写入聊天记录、数据库或模型上下文</strong>，且对本回合页面回显自动脱敏。</span>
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
        <label className="checkbox-row" style={{ margin: '2px 0' }}>
          <input type="checkbox" checked={retainLogin} onChange={e => setRetainLogin(e.target.checked)} />
          保留本次登录态 30 分钟（不勾选则本轮结束后自动清痕）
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

export function LiveBrowserViewport({ takeover, post, compact, onExpandToggle, expanded, onFinished }: {
  takeover: BrowserTakeoverRequest | null
  post: Post
  compact?: boolean
  expanded?: boolean
  onExpandToggle?: () => void
  onFinished?: () => void
}) {
  const [frameSrc, setFrameSrc] = useState<string>('')
  const [frameSize, setFrameSize] = useState({ width: 1280, height: 800 })
  const [urlBar, setUrlBar] = useState(takeover?.url || '')
  const [title, setTitle] = useState(takeover?.title || '远程云端浏览器')
  const [textInput, setTextInput] = useState('')
  const [note, setNote] = useState('')
  const [retainLogin, setRetainLogin] = useState(true)
  const [streamStatus, setStreamStatus] = useState<'connecting' | 'live' | 'error'>('connecting')
  const [navBusy, setNavBusy] = useState(false)
  const [ripple, setRipple] = useState<{ x: number; y: number; key: number } | null>(null)
  const [busy, setBusy] = useState(false)
  const imgRef = useRef<HTMLImageElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const editingUrlRef = useRef(false)
  const wheelAccRef = useRef<{ x: number; y: number; dx: number; dy: number; timer: number | null }>({
    x: 0, y: 0, dx: 0, dy: 0, timer: null,
  })

  useEffect(() => {
    const es = new EventSource('/api/browser/stream')
    es.addEventListener('ready', ev => {
      setStreamStatus('live')
      try {
        const info = JSON.parse((ev as MessageEvent).data) as { currentUrl?: string; currentTitle?: string }
        if (info.currentUrl && !editingUrlRef.current) setUrlBar(info.currentUrl)
        if (info.currentTitle) setTitle(info.currentTitle)
      } catch { /* ignore */ }
    })
    es.addEventListener('frame', ev => {
      setStreamStatus('live')
      try {
        const frame = JSON.parse((ev as MessageEvent).data) as {
          data: string; width: number; height: number; url: string; title: string
        }
        const prefix = frame.data.startsWith('iVBOR') ? 'data:image/png;base64,' : 'data:image/jpeg;base64,'
        setFrameSrc(prefix + frame.data)
        setFrameSize({ width: frame.width || 1280, height: frame.height || 800 })
        if (frame.url && !editingUrlRef.current) setUrlBar(frame.url)
        if (frame.title) setTitle(frame.title)
      } catch { /* ignore */ }
    })
    es.addEventListener('error', () => setStreamStatus('error'))
    return () => es.close()
  }, [])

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
    const res = await post<{ ok: true; url?: string; title?: string }>('/browser/input', payload)
    if (isNav) setNavBusy(false)
    if (res.status === 'ok') {
      if (res.data.url && !editingUrlRef.current) setUrlBar(res.data.url)
      if (res.data.title !== undefined && res.data.title !== '') setTitle(res.data.title)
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
    await post(`/browser/takeover/${takeover.id}/complete`, {
      completed,
      retainLoginMinutes: completed && retainLogin ? 30 : 0,
      note: note.trim() || undefined,
    })
    setBusy(false)
    onFinished?.()
  }

  const isStaticImageUrl = /\.(jpe?g|png|gif|webp|svg|bmp)(\?.*)?$/i.test(urlBar)

  return <div className={`live-browser-wrap ${compact ? 'compact' : ''}`}>
    <div className="live-browser-status">
      <span className={`live-dot ${streamStatus}`} />
      <span>{navBusy ? '页面加载中…' : streamStatus === 'live' ? '实时交互已连接' : streamStatus === 'error' ? '连接异常' : '正在连接远程浏览器…'}</span>
      <span className="live-title" title={title}>{title}</span>
      {onExpandToggle && (
        <button type="button" className="mini" onClick={onExpandToggle} title={expanded ? '回到侧边栏' : '全屏放大'}>
          {expanded ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
        </button>
      )}
    </div>

    {takeover && <div className="takeover-banner">
      <strong>Dao 请求人工协助：</strong>{takeover.reason}
      <small>此处的点击与输入直接发往远程浏览器，不进入模型对话上下文。</small>
    </div>}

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
        value={urlBar}
        onFocus={() => { editingUrlRef.current = true }}
        onBlur={() => { editingUrlRef.current = false }}
        onChange={e => setUrlBar(e.target.value)}
        placeholder="输入网址回车跳转，例如 https://example.com"
        aria-label="远程浏览器地址栏"
      />
      <button type="submit" className="mini" disabled={navBusy}>{navBusy ? '加载' : '前往'}</button>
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

    {takeover && <div className="takeover-footer">
      <label className="checkbox-row" style={{ margin: 0 }}>
        <input type="checkbox" checked={retainLogin} onChange={e => setRetainLogin(e.target.checked)} />
        保留登录态 30 分钟
      </label>
      <input
        style={{ flex: 1, minWidth: 140, border: '1px solid var(--line)', borderRadius: 8, padding: '6px 10px', fontSize: 13 }}
        placeholder="可选：交接备注"
        value={note}
        onChange={e => setNote(e.target.value)}
      />
      <button type="button" className="secondary" disabled={busy} onClick={() => void handleFinishTakeover(false)}>取消</button>
      <button type="button" className="primary" disabled={busy} onClick={() => void handleFinishTakeover(true)}>
        <Check size={15} />交还给 Dao 继续
      </button>
    </div>}
  </div>
}

export function RemoteBrowserModal({ takeover, post, onClose }: {
  takeover: BrowserTakeoverRequest | null
  post: Post
  onClose: () => void
}) {
  return <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label="远程浏览器实时接管">
    <div className="modal-card browser-modal">
      <div className="dialog-title">
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
          <Globe size={18} />{takeover ? '接管远程浏览器' : '远程云端浏览器实时视图'}
        </span>
        {!takeover && <button type="button" aria-label="关闭" onClick={onClose}><X size={19} /></button>}
      </div>
      <LiveBrowserViewport
        takeover={takeover}
        post={post}
        expanded
        onExpandToggle={!takeover ? onClose : undefined}
        onFinished={onClose}
      />
    </div>
  </div>
}
