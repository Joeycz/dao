import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight, ArrowUp, Brain, Check, Clock, CornerDownRight, Cpu, Eye, EyeOff,
  FilePenLine, Globe, KeyRound, Laptop, ListChecks, MessageSquare, PanelRight, Plug, Settings, ShieldCheck, WifiOff, X,
} from 'lucide-react'
import type { ProviderApi, ProviderStatus } from '../shared/protocol.ts'
import { BlindInputModal, RemoteBrowserModal, useLiveBrowserStream, type LiveBrowserFrame } from './BrowserModals.tsx'
import { requestId, useServer, type ClientState, type GetArtifact, type Post } from './client.ts'
import { RightDrawer, type DrawerTab } from './RightDrawer.tsx'
import { SettingsPage } from './SettingsPage.tsx'
import { Timeline, type OpenBrowserTarget } from './Timeline.tsx'
import { ConnectorsView, MemoryView, SchedulesView } from './WorkspaceViews.tsx'
import './style.css'

type ActiveView = 'chat' | 'memory' | 'connectors' | 'schedules' | 'settings'

const VIEW_TITLES: Record<ActiveView, string> = {
  chat: '对话',
  memory: '长期记忆',
  connectors: '连接与金库',
  schedules: '定时任务',
  settings: '设置',
}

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

const PROVIDER_PRESETS: Array<{
  id: string
  title: string
  note: string
  baseUrl: string
  model: string
  api: ProviderApi
}> = [
  {
    id: 'deepseek',
    title: 'DeepSeek 官方',
    note: '推荐 · OpenAI 兼容协议',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    api: 'openai-completions',
  },
  {
    id: 'anthropic',
    title: 'Anthropic / 兼容网关',
    note: 'Claude 官方 · Magpie · Anthropic 代理',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-6',
    api: 'anthropic-messages',
  },
  {
    id: 'ark',
    title: '火山方舟 (Volcengine)',
    note: '国内高并发 · 支持 DeepSeek / 豆包',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'deepseek-v3-250324',
    api: 'openai-completions',
  },
  {
    id: 'custom',
    title: '自定义模型网关',
    note: '支持 OpenAI 兼容与 Anthropic 协议',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-max',
    api: 'openai-completions',
  },
]

function readSavedTestConnection(instanceId: string): boolean {
  try {
    return localStorage.getItem('dao:test-connection:' + instanceId) === '1'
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
  const [apiProtocol, setApiProtocol] = useState<ProviderApi>(state.api || 'openai-completions')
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
    } catch { /* ignore */ }
  }

  function pickPreset(id: string) {
    setPreset(id)
    const target = PROVIDER_PRESETS.find(p => p.id === id)
    if (!target) return
    if (id === 'custom') {
      const isCurrentlyNamed = namedPresets.some(p => p.baseUrl.replace(/\/+$/, '') === baseUrl.replace(/\/+$/, ''))
      if (!baseUrl.trim() || isCurrentlyNamed) {
        setBaseUrl(target.baseUrl)
        setModel(target.model)
      }
      return
    }
    setApiProtocol(target.api)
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
      api: apiProtocol,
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
    <h1>{onClose ? '更新主模型配置' : '配置你的 AI 模型'}</h1>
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
      <label htmlFor="apiProtocol">接口协议</label>
      <div className="token">
        <select id="apiProtocol" value={apiProtocol} onChange={e => setApiProtocol(e.target.value as ProviderApi)} style={{ width: '100%', background: 'transparent', border: 0, color: 'inherit', font: 'inherit', outline: 'none' }}>
          <option value="openai-completions">OpenAI 兼容（/v1/chat/completions）</option>
          <option value="anthropic-messages">Anthropic 协议（/v1/messages · Claude / Magpie）</option>
        </select>
      </div>

      <label htmlFor="baseUrl">API Base URL</label>
      <div className="token">
        <input id="baseUrl" type="url" required value={baseUrl} onChange={e => setBaseUrl(e.target.value)}
          placeholder={apiProtocol === 'anthropic-messages' ? 'https://api.anthropic.com 或 http://magpie:3425' : 'https://api.deepseek.com'} />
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
  { Icon: Clock, title: '每日关注整理', prompt: '帮我创建一个每天早上 9 点的定时任务，定期整理我关注的行业动态并汇总成简报。先问我关注哪些方向。' },
  { Icon: Globe, title: '持续监控网页', prompt: '帮我持续监控一个网页，当内容有重要变化时主动通知我。先问我需要监控的网址和关注点。' },
  { Icon: ListChecks, title: '产品对比调研', prompt: '帮我调研几个同类产品并整理成一份对比报告文档交付给我。先问我需要对比的产品和维度。' },
  { Icon: ShieldCheck, title: '协助登录业务系统', prompt: '帮我打开一个需要登录的业务系统办理事务，遇到扫码或验证码时随时通知我接管。先问我目标网站和具体任务。' },
  { Icon: FilePenLine, title: '整理资料生成文档', prompt: '帮我整理工作区里的资料，提炼核心结论并生成一份可下载的正式文档。' },
]

type Pending = { prompt: string; key: string; providerId?: string }

function readPending(name: string): Pending | null {
  try {
    return JSON.parse(localStorage.getItem(name) || 'null')
  } catch {
    return null
  }
}

function Chat({ state, online, post, loadMore, loadingMore, getArtifact, onOpenBrowserPreview, liveBrowserFrame, browserStreaming, activeBrowserJobId }: {
  state: ClientState
  online: boolean
  post: Post
  loadMore: () => void
  loadingMore: boolean
  getArtifact: GetArtifact
  onOpenBrowserPreview?: (target?: OpenBrowserTarget) => void
  liveBrowserFrame?: LiveBrowserFrame | null
  browserStreaming?: boolean
  activeBrowserJobId?: string | null
}) {
  const storageKey = 'dao:pending:' + state.instanceId
  const [pending, setPending] = useState(() => readPending(storageKey))
  const [draft, setDraft] = useState(pending?.prompt ?? '')
  const [selectedProviderId, setSelectedProviderId] = useState('')
  const [retrying, setRetrying] = useState(false)
  const [steering, setSteering] = useState(false)
  const input = useRef<HTMLTextAreaElement>(null)
  const empty = !state.jobs.length
  const runningJob = state.jobs.findLast(j => j.status === 'running')

  function submit() {
    if (!draft.trim() || pending || !state.configured) return
    const message: Pending = {
      prompt: draft.trim(),
      key: requestId(),
      ...(selectedProviderId ? { providerId: selectedProviderId } : {}),
    }
    try {
      localStorage.setItem(storageKey, JSON.stringify(message))
    } catch { /* Keep the in-memory copy if persistent storage is disabled. */ }
    setPending(message)
  }

  async function submitSteer() {
    if (!runningJob || !draft.trim() || steering) return
    setSteering(true)
    const res = await post(`/jobs/${runningJob.id}/steer`, { note: draft.trim() })
    setSteering(false)
    if (res.status === 'ok') setDraft('')
  }

  useEffect(() => {
    if (!pending || !online) return
    let closed = false
    let timer: number
    const send = async () => {
      const payload = pending.providerId
        ? { prompt: pending.prompt, providerId: pending.providerId }
        : { prompt: pending.prompt }
      const result = await post('/jobs', payload, pending.key)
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

  const enabledProviders = state.providers.filter(p => p.enabled)

  return <main className={empty ? 'welcome' : 'chat'}>
    {empty ? <>
      <img className="art" src="/landscape.svg" alt="" />
      <h1>今天想做点什么？</h1>
    </> : <Timeline
      jobs={state.jobs}
      activities={state.activities}
      steers={state.steers}
      hasMore={state.hasMore}
      loadingMore={loadingMore}
      loadMore={loadMore}
      post={post}
      getArtifact={getArtifact}
      onOpenBrowserPreview={onOpenBrowserPreview}
      liveBrowserFrame={liveBrowserFrame}
      browserStreaming={browserStreaming}
      activeBrowserJobId={activeBrowserJobId}
    />}
    <div className="column compose-area">
      {!state.configured && <p className="notice">服务端已锁定模型配置且未提供 API Key，请联系管理员配置 <code>DEEPSEEK_API_KEY</code>。</p>}
      <form className="composer" onSubmit={event => { event.preventDefault(); submit() }}>
        <textarea aria-label="消息" ref={input} rows={2} readOnly={!!pending} maxLength={16000}
          value={draft} placeholder={runningJob ? '任务执行中：点「插话」实时纠偏，或回车排队新任务…' : empty ? '把任务交给 Dao…' : '继续对话…'}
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
              : enabledProviders.length > 1 ? (
                <select
                  aria-label="选择模型"
                  className="provider-select"
                  value={selectedProviderId}
                  onChange={e => setSelectedProviderId(e.target.value)}
                >
                  <option value="">智能选择模型</option>
                  {enabledProviders.map(p => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              ) : (state.executionMode === 'confirm-writes' ? '写前确认已开启' : '准备就绪')}
          </span>
          <div className="toolbar-actions">
            {runningJob && (
              <button
                type="button"
                className="steer-btn"
                disabled={!draft.trim() || steering}
                onClick={() => void submitSteer()}
                title="在不中断当前任务的前提下注入纠偏指令"
              >
                <CornerDownRight size={14} />{steering ? '发送中' : '插话'}
              </button>
            )}
            <button className="primary send-btn" aria-label="发送" title="发送" disabled={!draft.trim() || !!pending || !state.configured}>
              <ArrowUp size={22} />
            </button>
          </div>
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
  const {
    state, phase, post, error, setError, loadMore, loadingMore, getArtifact,
    listSessions, listMemories, listVaultAndMcp, listSchedules, listAudit, applyProvider,
  } = useServer()

  const [activeView, setActiveView] = useState<ActiveView>('chat')
  const [drawerOpen, setDrawerOpen] = useState(false)
  const [drawerTab, setDrawerTab] = useState<DrawerTab>('approvals')
  const [browserModalOpen, setBrowserModalOpen] = useState(false)
  const [editingModel, setEditingModel] = useState(false)
  const handledTakeoverIdRef = useRef<string | null>(null)

  const offline = phase === 'offline'
  const needsModelSetup = !!state && !state.configured && !state.providerLocked

  // Detect whether the currently running/waiting turn is actively using the cloud browser,
  // so the inline chat Browser Card streams live even while the right sidebar is closed!
  const activeJob = state?.jobs.findLast(j => ['running', 'waiting'].includes(j.status)) ?? null
  const activeJobUsesBrowser = !!activeJob && (
    (state?.activities[activeJob.id] ?? []).some(a => a.tool.startsWith('browser_'))
    || (activeJob.mediaArtifacts?.length ?? 0) > 0
    || state?.pendingTakeover?.jobId === activeJob.id
    || state?.pendingBlindInput?.jobId === activeJob.id
  )
  const activeBrowserJobId = activeJobUsesBrowser ? activeJob!.id : null
  const browserStreamActive = !!state?.browserConfigured && (
    browserModalOpen
    || (drawerOpen && drawerTab === 'browser')
    || activeBrowserJobId !== null
  )
  const browserStream = useLiveBrowserStream(browserStreamActive)

  useEffect(() => {
    if (state && location.hash.includes('pair=')) {
      consumeHashPairCode()
    }
  }, [state])

  // Auto-open large modal once per new takeover request so QR codes / captchas are crisp and easy to click;
  // user can still dock into the resizable side drawer anytime.
  useEffect(() => {
    const id = state?.pendingTakeover?.id ?? null
    if (!id) {
      handledTakeoverIdRef.current = null
      return
    }
    if (handledTakeoverIdRef.current !== id) {
      handledTakeoverIdRef.current = id
      setDrawerOpen(false)
      setBrowserModalOpen(true)
    }
  }, [state?.pendingTakeover?.id])

  const openDrawer = useCallback((tab: DrawerTab) => {
    setBrowserModalOpen(false)
    setDrawerTab(tab)
    setDrawerOpen(true)
  }, [])

  const openBrowserFullscreen = useCallback((target?: OpenBrowserTarget) => {
    setDrawerOpen(false)
    setBrowserModalOpen(true)
    if (target?.tabId || target?.url) {
      void post('/browser/input', {
        kind: 'tab',
        action: 'activate',
        ...(target.tabId ? { tabId: target.tabId } : {}),
        ...(target.url ? { url: target.url } : {}),
      })
    }
  }, [post])

  const toggleDrawerTab = useCallback((tab: DrawerTab) => {
    setBrowserModalOpen(false)
    if (drawerOpen && drawerTab === tab && !state?.pendingTakeover) {
      setDrawerOpen(false)
    } else {
      setDrawerTab(tab)
      setDrawerOpen(true)
    }
  }, [drawerOpen, drawerTab, state?.pendingTakeover])

  const navigate = useCallback((view: ActiveView) => {
    setEditingModel(false)
    setActiveView(view)
  }, [])

  // Pre-auth & first-run onboarding stay clean single-column without workspace chrome.
  if (!state || needsModelSetup) {
    return <>
      <header>
        <div className="brand"><img src="/dao.svg" width="33" height="33" alt="道" />Dao</div>
      </header>
      {state && needsModelSetup
        ? <ModelSetup state={state} post={post} applyProvider={applyProvider} />
        : phase === 'pair' ? <Pair post={post} />
        : <main className="welcome" role="status">{offline ? '无法连接服务器，正在重试…' : '正在连接…'}</main>}
      {error && <div className="toast" role="alert">{error}<button aria-label="关闭提示" onClick={() => setError('')}><X size={17} /></button></div>}
    </>
  }

  return <>
    <div className="shell">
      <nav className="rail" aria-label="主导航">
        <button
          type="button"
          className="rail-brand"
          onClick={() => navigate('chat')}
          title="Dao 对话"
          aria-label="Dao 主页"
        >
          <img src="/dao.svg" width="28" height="28" alt="道" />
        </button>

        <div className="rail-group">
          <button
            type="button"
            className={`rail-btn ${activeView === 'chat' && !editingModel ? 'active' : ''}`}
            onClick={() => navigate('chat')}
            title="对话"
            aria-label="对话"
          >
            <MessageSquare size={19} />
          </button>
          <button
            type="button"
            className={`rail-btn ${(drawerOpen && drawerTab === 'browser') || browserModalOpen ? 'active' : ''}`}
            onClick={() => toggleDrawerTab('browser')}
            title={state.browserConfigured ? '远程浏览器' : '远程浏览器（未配置）'}
            aria-label="远程浏览器"
          >
            <Globe size={19} />
            {state.pendingTakeover && <span className="rail-dot warn" aria-hidden="true" />}
          </button>
          <button
            type="button"
            className={`rail-btn ${activeView === 'memory' && !editingModel ? 'active' : ''}`}
            onClick={() => navigate('memory')}
            title="长期记忆"
            aria-label="长期记忆"
          >
            <Brain size={19} />
          </button>
          <button
            type="button"
            className={`rail-btn ${activeView === 'connectors' && !editingModel ? 'active' : ''}`}
            onClick={() => navigate('connectors')}
            title="连接与金库"
            aria-label="连接与金库"
          >
            <Plug size={19} />
          </button>
          <button
            type="button"
            className={`rail-btn ${activeView === 'schedules' && !editingModel ? 'active' : ''}`}
            onClick={() => navigate('schedules')}
            title="定时巡检"
            aria-label="定时巡检"
          >
            <Clock size={19} />
          </button>
        </div>

        <div className="rail-bottom">
          <button
            type="button"
            className={`rail-btn ${drawerOpen && drawerTab === 'approvals' ? 'active' : ''}`}
            onClick={() => toggleDrawerTab('approvals')}
            title="批准记录与授权"
            aria-label="批准记录"
          >
            <ShieldCheck size={19} />
          </button>
          <button
            type="button"
            className={`rail-btn ${activeView === 'settings' || editingModel ? 'active' : ''}`}
            onClick={() => navigate('settings')}
            title="设置"
            aria-label="设置"
          >
            <Settings size={19} />
          </button>
        </div>
      </nav>

      <div className="stage">
        <div className="stage-header">
          <div className="stage-title">
            <strong>{editingModel ? '主模型配置' : VIEW_TITLES[activeView]}</strong>
          </div>
          <div className="stage-actions">
            {state.browserConfigured && (
              <button
                type="button"
                className="stage-chip"
                onClick={() => toggleDrawerTab('browser')}
                title="侧栏展开/收起远程浏览器"
              >
                <Globe size={15} /><span>浏览器</span>
              </button>
            )}
            <button
              type="button"
              className="connection"
              onClick={() => navigate('settings')}
              title="打开设置与设备管理"
            >
              {offline ? <><WifiOff size={15} />正在重连</> : <><ShieldCheck size={16} />已连接</>}
            </button>
            <button
              type="button"
              className={`drawer-toggle ${drawerOpen ? 'active' : ''}`}
              onClick={() => {
                if (drawerOpen && !state.pendingTakeover) setDrawerOpen(false)
                else setDrawerOpen(true)
              }}
              aria-label={drawerOpen ? '收起右侧面板' : '展开右侧面板'}
              title={drawerOpen ? '收起右侧面板' : '展开右侧面板（批准记录 / 远程浏览器 / 运行态）'}
            >
              <PanelRight size={17} />
            </button>
          </div>
        </div>

        <div className="stage-body">
          {editingModel ? (
            <ModelSetup
              state={state}
              post={post}
              applyProvider={applyProvider}
              onClose={() => setEditingModel(false)}
            />
          ) : activeView === 'chat' ? (
            <Chat
              key={state.instanceId}
              state={state}
              online={!offline}
              post={post}
              loadMore={loadMore}
              loadingMore={loadingMore}
              getArtifact={getArtifact}
              onOpenBrowserPreview={state.browserConfigured ? openBrowserFullscreen : undefined}
              liveBrowserFrame={browserStream.frame}
              browserStreaming={browserStreamActive}
              activeBrowserJobId={activeBrowserJobId}
            />
          ) : activeView === 'memory' ? (
            <MemoryView post={post} listMemories={listMemories} />
          ) : activeView === 'connectors' ? (
            <ConnectorsView post={post} listVaultAndMcp={listVaultAndMcp} />
          ) : activeView === 'schedules' ? (
            <SchedulesView post={post} listSchedules={listSchedules} />
          ) : (
            <SettingsPage
              state={state}
              post={post}
              listSessions={listSessions}
              listVaultAndMcp={listVaultAndMcp}
              applyProvider={applyProvider}
              onEditPrimaryModel={() => setEditingModel(true)}
              onOpenBrowser={() => openDrawer('browser')}
            />
          )}
        </div>
      </div>

      {drawerOpen && !browserModalOpen && (
        <RightDrawer
          state={state}
          online={!offline}
          tab={drawerTab}
          onTabChange={setDrawerTab}
          onClose={() => setDrawerOpen(false)}
          onExpandBrowser={() => {
            setDrawerOpen(false)
            setBrowserModalOpen(true)
          }}
          onOpenSettings={() => navigate('settings')}
          browserStream={browserStream}
          post={post}
          listAudit={listAudit}
          listVaultAndMcp={listVaultAndMcp}
        />
      )}
    </div>

    {error && <div className="toast" role="alert">{error}<button aria-label="关闭提示" onClick={() => setError('')}><X size={17} /></button></div>}
    {state.pendingBlindInput && (
      <BlindInputModal key={state.pendingBlindInput.id} request={state.pendingBlindInput} post={post} />
    )}
    {browserModalOpen && (
      <RemoteBrowserModal
        takeover={state.pendingTakeover}
        post={post}
        stream={browserStream}
        onDock={() => {
          setBrowserModalOpen(false)
          setDrawerTab('browser')
          setDrawerOpen(true)
        }}
        onClose={() => {
          setBrowserModalOpen(false)
          if (state.pendingTakeover) {
            setDrawerTab('browser')
            setDrawerOpen(true)
          }
        }}
      />
    )}
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
