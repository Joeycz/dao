import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight, ArrowUp, CalendarDays, Check, ChevronDown, Copy, Cpu, Eye, EyeOff,
  FilePenLine, KeyRound, Laptop, ListChecks, LogOut, Plus, Settings2, ShieldCheck, Trash2, WifiOff, X,
} from 'lucide-react'
import type { ProviderStatus, SessionInfo } from '../shared/protocol.ts'
import { requestId, useServer, type ClientState, type GetArtifact, type Post } from './client.ts'
import { Timeline } from './Timeline.tsx'
import './style.css'

function defaultDeviceName(): string {
  const ua = navigator.userAgent || ''
  if (/Electron/i.test(ua)) return 'Dao Desktop'
  if (/iPhone|iPad/i.test(ua)) return 'iOS 浏览器'
  if (/Android/i.test(ua)) return 'Android 浏览器'
  if (/Mac/i.test(ua)) return 'macOS 浏览器'
  if (/Win/i.test(ua)) return 'Windows 浏览器'
  return 'Web 设备'
}

function consumeHashPairCode(): string {
  try {
    const hash = location.hash || ''
    const match = hash.match(/pair=([^&]+)/)
    if (!match) return ''
    const code = decodeURIComponent(match[1]!)
    history.replaceState(null, '', location.pathname + location.search)
    return code
  } catch {
    return ''
  }
}

function extractPairToken(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.startsWith('dao://')) {
    try {
      const u = new URL(trimmed)
      const code = u.searchParams.get('code')
      if (code) return code.trim()
    } catch { /* fall through */ }
  }
  return trimmed
}

async function copyTextSafe(text: string, container?: HTMLElement | null): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch { /* Fallback to execCommand below (e.g. non-HTTPS private mesh HTTP origin). */ }
  }
  try {
    const el = document.createElement('textarea')
    el.value = text
    el.setAttribute('readonly', '')
    el.style.position = 'fixed'
    el.style.opacity = '0'
    el.style.pointerEvents = 'none'
    const host = container || document.body
    host.appendChild(el)
    el.focus()
    el.select()
    const ok = document.execCommand('copy')
    host.removeChild(el)
    return ok
  } catch {
    return false
  }
}

function StepBar({ step }: { step: 2 | 3 }) {
  const isLocal = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(location.hostname)
  return <nav className="stepbar" aria-label="初始化步骤">
    <span className="step done"><Check size={13} />{isLocal ? '1. 本机服务已连接' : '1. 云服务已连接'}</span>
    <span className="step-sep" aria-hidden="true">›</span>
    <span className={`step ${step === 2 ? 'current' : 'done'}`}>
      {step > 2 && <Check size={13} />}2. 设备配对
    </span>
    <span className="step-sep" aria-hidden="true">›</span>
    <span className={`step ${step === 3 ? 'current' : ''}`}>3. 配置模型</span>
  </nav>
}

function Pair({ post }: { post: Post }) {
  const [initialCode] = useState(() => consumeHashPairCode())
  const [token, setToken] = useState(initialCode)
  const [deviceName, setDeviceName] = useState(defaultDeviceName)
  const [show, setShow] = useState(false)
  const [busy, setBusy] = useState(!!initialCode)
  const autoSubmitted = useRef(false)

  useEffect(() => {
    if (!initialCode || autoSubmitted.current) return
    autoSubmitted.current = true
    void post('/pair', { token: initialCode, deviceName: defaultDeviceName() }).then(res => {
      if (res.status !== 'ok') setBusy(false)
    })
  }, [initialCode, post])

  if (busy && initialCode) {
    return <main className="welcome" role="status">
      <StepBar step={2} />
      <img className="art" src="/landscape.svg" alt="" />
      <h1>正在配对设备…</h1>
      <p>正在使用连接串自动绑定 <code>{location.host}</code>，完成后将直接进入。</p>
    </main>
  }

  return <main className="welcome">
    <StepBar step={2} />
    <img className="art" src="/landscape.svg" alt="" />
    <h1>连接你的 Dao</h1>
    <p>已连通服务器 <code>{location.host}</code>，输入一次性配对码或连接串完成设备绑定。</p>
    <form className="pair" onSubmit={async event => {
      event.preventDefault()
      const cleanToken = extractPairToken(token)
      if (!cleanToken || busy) return
      setBusy(true)
      await post('/pair', { token: cleanToken, deviceName: deviceName.trim() || undefined })
      setBusy(false)
    }}>
      <label htmlFor="token">一次性配对码（或完整 <code>dao://connect?...</code> 连接串）</label>
      <div className="token">
        <KeyRound size={18} />
        <input id="token" autoComplete="off" spellCheck={false} type={show ? 'text' : 'password'}
          placeholder="粘贴配对码或 dao://connect?..." value={token}
          onChange={event => setToken(extractPairToken(event.target.value))} />
        <button type="button" onClick={() => setShow(!show)} aria-label={show ? '隐藏配对码' : '显示配对码'}>
          {show ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
      </div>
      <label htmlFor="deviceName">设备名称（用于多端管理与单设备吊销）</label>
      <div className="token">
        <Laptop size={18} />
        <input id="deviceName" maxLength={64} placeholder="例如 MacBook Pro"
          value={deviceName} onChange={event => setDeviceName(event.target.value)} />
      </div>
      <button className="primary" disabled={!token.trim() || busy}>{busy ? '配对中…' : '配对并继续'} <ArrowRight size={18} /></button>
      <small>首次启动可在服务器终端或 <code>.dao/pairing-code</code> 获取配对码；新增设备请运行 <code>deploy/mesh/mesh.sh pair</code> 或 <code>node packages/server/main.ts pair</code>。</small>
    </form>
  </main>
}

const PROVIDER_PRESETS = [
  {
    id: 'deepseek',
    title: 'DeepSeek 官方',
    note: '推荐 · 原生兼容 Pi 执行器',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
  },
  {
    id: 'ark',
    title: '火山方舟 (Volcengine)',
    note: '国内高并发 · 支持 DeepSeek / 豆包',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'deepseek-v3-250324',
  },
  {
    id: 'siliconflow',
    title: '硅基流动 (SiliconFlow)',
    note: '一站式国产开源模型 API',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'deepseek-ai/DeepSeek-V3',
  },
  {
    id: 'custom',
    title: '自定义 OpenAI 兼容',
    note: '阿里云百炼 / 腾讯云 / 华为云 / 本地 Ollama',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-max',
  },
] as const

function readSavedTestConnection(instanceId: string): boolean {
  try {
    const raw = localStorage.getItem('dao:test-connection:' + instanceId)
    return raw === '1'
  } catch {
    return false
  }
}

function ModelSetup({ state, post, applyProvider, onClose }: {
  state: ClientState
  post: Post
  applyProvider: (p: ProviderStatus) => void
  onClose?: () => void
}) {
  const normalizedUrl = (state.baseUrl || '').replace(/\/+$/, '')
  const namedPresets = PROVIDER_PRESETS.filter(p => p.id !== 'custom')
  const matchedPreset = namedPresets.find(p => p.baseUrl.replace(/\/+$/, '') === normalizedUrl)?.id
  const initialPreset = matchedPreset ?? (state.configured || (normalizedUrl && normalizedUrl !== 'https://api.deepseek.com') ? 'custom' : 'deepseek')
  const [preset, setPreset] = useState<string>(initialPreset)
  const [baseUrl, setBaseUrl] = useState(state.baseUrl || 'https://api.deepseek.com')
  const [model, setModel] = useState(state.model || 'deepseek-chat')
  const [apiKey, setApiKey] = useState('')
  const [showKey, setShowKey] = useState(false)
  const [testConnection, setTestConnection] = useState(() => readSavedTestConnection(state.instanceId))
  const [busy, setBusy] = useState(false)

  function toggleTestConnection(checked: boolean) {
    setTestConnection(checked)
    try {
      localStorage.setItem('dao:test-connection:' + state.instanceId, checked ? '1' : '0')
    } catch { /* ignore storage errors */ }
  }

  function pickPreset(id: string) {
    setPreset(id)
    const target = PROVIDER_PRESETS.find(p => p.id === id)
    if (!target) return
    if (id === 'custom') {
      // Preserve user's existing custom endpoint if already non-preset.
      const isCurrentlyNamed = namedPresets.some(p => p.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, ''))
      if (!baseUrl.trim() || isCurrentlyNamed) {
        setBaseUrl(target.baseUrl)
        setModel(target.model)
      }
      return
    }
    setBaseUrl(target.baseUrl)
    setModel(target.model)
  }

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault()
    if (!baseUrl.trim() || !model.trim() || (!state.configured && !apiKey.trim()) || busy) return
    try {
      localStorage.setItem('dao:test-connection:' + state.instanceId, testConnection ? '1' : '0')
    } catch { /* ignore */ }
    setBusy(true)
    const res = await post<{ ok: true; provider: ProviderStatus }>('/provider', {
      baseUrl: baseUrl.trim(),
      model: model.trim(),
      apiKey: apiKey.trim() || undefined,
      testConnection,
    })
    setBusy(false)
    if (res.status === 'ok') {
      applyProvider(res.data.provider)
      onClose?.()
    }
  }

  return <main className="welcome">
    {!onClose && <StepBar step={3} />}
    <h1>{onClose ? '更新模型配置' : '配置你的 AI 模型'}</h1>
    <p>密钥经服务端 AES-256-GCM 加密保存且只写不回显，保存后立即热生效，无需重启服务。</p>

    <div className="preset-grid" role="radiogroup" aria-label="模型服务商预设">
      {PROVIDER_PRESETS.map(item => (
        <button
          key={item.id}
          type="button"
          role="radio"
          aria-checked={preset === item.id}
          className={`preset-card ${preset === item.id ? 'selected' : ''}`}
          onClick={() => pickPreset(item.id)}
        >
          <strong>{item.title}</strong>
          <span>{item.note}</span>
        </button>
      ))}
    </div>

    <form className="pair setup-form" onSubmit={event => void handleSubmit(event)}>
      <label htmlFor="baseUrl">API Base URL</label>
      <div className="token">
        <input id="baseUrl" type="url" required value={baseUrl} onChange={e => setBaseUrl(e.target.value)}
          placeholder="https://api.deepseek.com" />
      </div>

      <label htmlFor="modelName">模型名称</label>
      <div className="token">
        <Cpu size={18} />
        <input id="modelName" required value={model} onChange={e => setModel(e.target.value)}
          placeholder="deepseek-chat" />
      </div>

      <label htmlFor="apiKey">
        API Key {state.keyHint ? <small className="inline-hint">（当前已配置 {state.keyHint}，留空保持不变）</small> : null}
      </label>
      <div className="token">
        <KeyRound size={18} />
        <input id="apiKey" autoComplete="off" spellCheck={false} type={showKey ? 'text' : 'password'}
          required={!state.configured} value={apiKey} onChange={e => setApiKey(e.target.value)}
          placeholder={state.configured ? '留空保持当前密钥，或输入新密钥覆盖' : '粘贴你的模型 API Key'} />
        <button type="button" onClick={() => setShowKey(v => !v)} aria-label={showKey ? '隐藏密钥' : '显示密钥'}>
          {showKey ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
      </div>

      <label className="checkbox-row">
        <input type="checkbox" checked={testConnection} onChange={e => toggleTestConnection(e.target.checked)} />
        保存前测试模型接口连通性（发送轻量 /models 校验）
      </label>

      <div className="form-actions">
        {onClose && <button type="button" className="secondary" onClick={onClose}>取消</button>}
        <button className="primary" disabled={busy || !baseUrl.trim() || !model.trim() || (!state.configured && !apiKey.trim())}>
          {busy ? '保存中…' : onClose ? '保存更改' : '保存并进入对话'} <ArrowRight size={18} />
        </button>
      </div>
    </form>
  </main>
}

const starters = [
  { Icon: CalendarDays, title: '规划一周', prompt: '帮我制定一份可执行的周计划。先问我本周的重点和时间安排。' },
  { Icon: ListChecks, title: '整理会议纪要', prompt: '请将以下会议记录整理成结论和待办清单，标注负责人和截止时间。\n' },
  { Icon: FilePenLine, title: '起草工作总结', prompt: '帮我起草一份工作总结，并保存为工作总结.md。以下是我的工作内容。\n' },
]

type Pending = { prompt: string; key: string }

function readPending(name: string): Pending | null {
  try {
    return JSON.parse(localStorage.getItem(name) || 'null')
  } catch {
    return null
  }
}

function Chat({ state, online, post, loadMore, loadingMore, getArtifact }: {
  state: ClientState
  online: boolean
  post: Post
  loadMore: () => void
  loadingMore: boolean
  getArtifact: GetArtifact
}) {
  const storageKey = 'dao:pending:' + state.instanceId
  const [pending, setPending] = useState(() => readPending(storageKey))
  const [draft, setDraft] = useState(pending?.prompt ?? '')
  const [retrying, setRetrying] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const empty = !state.jobs.length

  function submit() {
    if (!draft.trim() || pending || !state.configured) return
    const message = { prompt: draft.trim(), key: requestId() }
    try {
      localStorage.setItem(storageKey, JSON.stringify(message))
    } catch { /* Keep the in-memory copy if persistent storage is disabled. */ }
    setPending(message)
  }

  useEffect(() => {
    if (!pending || !online) return
    let closed = false
    let timer: number
    const send = async () => {
      const result = await post('/jobs', { prompt: pending.prompt }, pending.key)
      if (closed) return
      if (result.status === 'offline') {
        setRetrying(true)
        timer = window.setTimeout(send, 3000)
        return
      }
      if (readPending(storageKey)?.key === pending.key) localStorage.removeItem(storageKey)
      setRetrying(false)
      setPending(null)
      if (result.status === 'ok') setDraft('')
    }
    void send()
    return () => {
      closed = true
      clearTimeout(timer)
    }
  }, [pending, online, post, storageKey])

  useLayoutEffect(() => {
    const el = input.current!
    el.style.height = 'auto'
    el.style.height = el.scrollHeight + 'px'
  }, [draft])

  return <main className={empty ? 'welcome' : 'chat'}>
    {empty ? <>
      <img className="art" src="/landscape.svg" alt="" />
      <h1>今天想做点什么？</h1>
    </> : <Timeline jobs={state.jobs} activities={state.activities} hasMore={state.hasMore} loadingMore={loadingMore}
      loadMore={loadMore} post={post} getArtifact={getArtifact} />}
    <div className="column compose-area">
      {!state.configured && <p className="notice">服务端已锁定模型配置且未提供 API Key，请联系管理员配置 <code>DEEPSEEK_API_KEY</code>。</p>}
      <form className="composer" onSubmit={event => { event.preventDefault(); submit() }}>
        <textarea aria-label="消息" ref={input} rows={2} readOnly={!!pending} maxLength={16000}
          value={draft} placeholder={empty ? '把任务交给 Dao…' : '继续对话…'}
          onChange={event => setDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing && event.keyCode !== 229
              && matchMedia('(pointer: fine)').matches) {
              event.preventDefault()
              submit()
            }
          }} />
        <div className="toolbar">
          <span role="status">
            {pending ? (!online || retrying ? '待发送 · 恢复连接后自动重试' : '发送中…')
              : <><Cpu size={16} />{state.executor} · {state.model} · {state.executionMode === 'autonomous' ? '工位自主' : '写前审批'}</>}
          </span>
          <button className="primary" aria-label="发送" title="发送" disabled={!draft.trim() || !!pending || !state.configured}>
            <ArrowUp size={22} />
          </button>
        </div>
      </form>
      {empty && <div className="starters">
        {starters.map(({ Icon, title, prompt }) => <button key={title} disabled={!!pending} onClick={() => {
          setDraft(prompt)
          input.current?.focus()
        }}><Icon size={16} />{title}</button>)}
      </div>}
    </div>
  </main>
}

function App() {
  const { state, phase, post, error, setError, loadMore, loadingMore, getArtifact, listSessions, applyProvider } = useServer()
  const dialog = useRef<HTMLDialogElement>(null)
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [newCode, setNewCode] = useState<{ code: string; connectUrl: string; expiresAt: number } | null>(null)
  const [editingModel, setEditingModel] = useState(false)
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle')
  const offline = phase === 'offline'

  async function openConnectionDialog() {
    setNewCode(null)
    setCopied('idle')
    dialog.current?.showModal()
    setSessions(await listSessions())
  }

  async function handleIssueCode() {
    const res = await post<{ code: string; connectUrl: string; expiresAt: number }>('/pairing-codes', { label: 'add-device', ttlMinutes: 10 })
    if (res.status === 'ok') {
      setNewCode(res.data)
      setCopied('idle')
    }
  }

  async function handleRevoke(id: string) {
    const res = await post(`/sessions/${id}/revoke`)
    if (res.status === 'ok') setSessions(await listSessions())
  }

  async function handleToggleMode() {
    if (!state || state.providerLocked) return
    const next = state.executionMode === 'autonomous' ? 'confirm-writes' : 'autonomous'
    const res = await post<{ ok: true; provider: ProviderStatus }>('/execution-mode', { mode: next })
    if (res.status === 'ok') applyProvider(res.data.provider)
  }

  const needsModelSetup = !!state && !state.configured && !state.providerLocked

  useEffect(() => {
    if (state && location.hash.includes('pair=')) {
      consumeHashPairCode()
    }
  }, [state])

  return <>
    <header>
      <div className="brand"><img src="/dao.svg" width="33" height="33" alt="道" />Dao</div>
      {state && <button className="connection" onClick={() => void openConnectionDialog()}>
        {offline ? <><WifiOff size={16} />正在重连</> : <><ShieldCheck size={17} />已连接</>}<ChevronDown size={14} />
      </button>}
    </header>
    {state ? (
      needsModelSetup || editingModel
        ? <ModelSetup state={state} post={post} applyProvider={applyProvider} onClose={editingModel ? () => setEditingModel(false) : undefined} />
        : <Chat key={state.instanceId} state={state} online={!offline} post={post}
          loadMore={loadMore} loadingMore={loadingMore} getArtifact={getArtifact} />
    )
      : phase === 'pair' ? <Pair post={post} />
      : <main className="welcome" role="status">{offline ? '无法连接服务器，正在重试…' : '正在连接…'}</main>}
    {error && <div className="toast" role="alert">{error}<button aria-label="关闭提示" onClick={() => setError('')}><X size={17} /></button></div>}
    <dialog ref={dialog} aria-label="连接详情">
      <div className="dialog-title">连接与设备管理<button aria-label="关闭" onClick={() => dialog.current?.close()}><X size={20} /></button></div>
      <dl>
        <dt>服务器</dt><dd>{location.origin}</dd>
        <dt>执行器</dt><dd>{state?.executor}</dd>
        <dt>模型</dt><dd>{state?.model}</dd>
        <dt>密钥状态</dt><dd>{state?.configured ? (state.keyHint || '已配置') : '未配置'}</dd>
        <dt>运行模式</dt><dd>{state?.executionMode === 'autonomous' ? '工位全自主（高危命令审批）' : '修改与命令均需审批'}</dd>
        <dt>执行隔离</dt><dd>{state?.sandboxIsolated ? '独立 dao-sandbox 沙箱容器' : '受限工作区 + 进程防伪校验'}</dd>
      </dl>
      {state && !state.providerLocked && <div className="dialog-actions">
        <button type="button" className="secondary" onClick={() => void handleToggleMode()}>
          切换为{state.executionMode === 'autonomous' ? '写前逐次审批' : '工位全自主'}
        </button>
        <button type="button" className="secondary" onClick={() => {
          dialog.current?.close()
          setEditingModel(true)
        }}><Settings2 size={15} />模型配置</button>
      </div>}
      <div className="dialog-section">
        <div className="dialog-subtitle">
          <span>已配对设备 ({sessions.length})</span>
          <button type="button" className="mini" onClick={() => void handleIssueCode()}><Plus size={14} />新设备连接串</button>
        </div>
        {newCode && <div className="code-banner">
          <small>10 分钟内有效，用完即焚（可直接粘贴到桌面端）：</small>
          <code>{newCode.connectUrl}</code>
          <div className="code-actions">
            <small>纯配对码：<code>{newCode.code}</code></small>
            <button type="button" className="mini" onClick={async () => {
              const ok = await copyTextSafe(newCode.connectUrl, dialog.current)
              setCopied(ok ? 'ok' : 'fail')
            }}><Copy size={13} />{copied === 'ok' ? '已复制' : copied === 'fail' ? '复制失败，请手动选中' : '复制连接串'}</button>
          </div>
        </div>}
        <ul className="device-list">
          {sessions.map(s => <li key={s.id}>
            <div>
              <strong>{s.deviceName}{s.current ? '（当前）' : ''}</strong>
              <small>{s.authType} · {s.id}</small>
            </div>
            {!s.current && <button type="button" className="mini danger" onClick={() => void handleRevoke(s.id)}>
              <Trash2 size={14} />吊销
            </button>}
          </li>)}
        </ul>
      </div>
      <button className="logout" onClick={() => { dialog.current?.close(); void post('/logout') }}><LogOut size={16} />退出此设备</button>
    </dialog>
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
