import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight, ArrowUp, Brain, Check, Clock, CornerDownRight, Cpu, Eye, EyeOff,
  FilePenLine, Globe, KeyRound, Laptop, ListChecks, MessageSquare, PanelRight, Settings, ShieldCheck, WifiOff, X,
} from 'lucide-react'
import type { ProviderApi, ProviderStatus } from '../shared/protocol.ts'
import { BlindInputModal, RemoteBrowserModal, useLiveBrowserStream, type LiveBrowserFrame } from './BrowserModals.tsx'
import { requestId, useServer, type ClientState, type GetArtifact, type Post } from './client.ts'
import { deriveInkMood, InkOrb, type InkMood } from './InkOrb.tsx'
import { RightDrawer, type DrawerTab } from './RightDrawer.tsx'
import { SettingsPage } from './SettingsPage.tsx'
import { Timeline, type OpenBrowserTarget } from './Timeline.tsx'
import { MemoryView, SchedulesView } from './WorkspaceViews.tsx'
import './style.css'

type ActiveView = 'chat' | 'memory' | 'schedules' | 'settings'

const VIEW_TITLES: Record<ActiveView, string> = {
  chat: '对话',
  memory: '长期记忆',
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
    <span className={`step ${step === 3 ? 'current' : ''}`}>3. 连接 AI 服务</span>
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
      <div className="ink-hero-stage"><InkOrb mood="working" size={146} /></div>
      <h1>正在配对设备…</h1>
      <p>正在使用连接信息自动绑定 <code>{location.host}</code>，完成后将直接进入。</p>
    </main>
  }

  return <main className="welcome">
    <StepBar step={2} />
    <div className="ink-hero-stage"><InkOrb mood="idle" size={156} interactive title="轻滑拨动水墨，点击滴入新墨" /></div>
    <h1>连接你的 Dao</h1>
    <p>已连上你的服务器，输入一次性配对码即可开始使用。</p>
    <form className="pair" onSubmit={async event => {
      event.preventDefault()
      const cleanToken = extractPairToken(token)
      if (!cleanToken || busy) return
      setBusy(true)
      await post('/pair', { token: cleanToken, deviceName: deviceName.trim() || undefined })
      setBusy(false)
    }}>
      <label htmlFor="token">一次性配对码（或连接信息）</label>
      <div className="token">
        <KeyRound size={18} />
        <input id="token" autoComplete="off" spellCheck={false} type={show ? 'text' : 'password'}
          placeholder="粘贴配对码或连接信息" value={token}
          onChange={event => setToken(extractPairToken(event.target.value))} />
        <button type="button" onClick={() => setShow(!show)} aria-label={show ? '隐藏配对码' : '显示配对码'}>
          {show ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
      </div>
      <label htmlFor="deviceName">设备名称</label>
      <div className="token">
        <Laptop size={18} />
        <input id="deviceName" maxLength={64} placeholder="例如 我的 MacBook"
          value={deviceName} onChange={event => setDeviceName(event.target.value)} />
      </div>
      <button className="primary" disabled={!token.trim() || busy}>{busy ? '连接中…' : '确认连接'} <ArrowRight size={18} /></button>
      <small>首次配对码在安装完成提示中显示；添加其他设备可在已登录设备的「设置 → 我的设备」中一键生成。</small>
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
    title: 'DeepSeek',
    note: '推荐 · 填好密钥即可直接用',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-chat',
    api: 'openai-completions',
  },
  {
    id: 'ark',
    title: '火山方舟',
    note: '国内高速 · 支持 DeepSeek / 豆包',
    baseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    model: 'deepseek-v3-250324',
    api: 'openai-completions',
  },
  {
    id: 'anthropic',
    title: 'Claude / 兼容服务',
    note: '支持官方账号或自建代理服务',
    baseUrl: 'https://api.anthropic.com',
    model: 'claude-sonnet-4-6',
    api: 'anthropic-messages',
  },
  {
    id: 'custom',
    title: '自定义 AI 服务',
    note: '填写自己的服务地址与型号',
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

  const showServiceDetails = preset === 'custom' || preset === 'anthropic'

  return <main className="welcome">
    {!onClose && <StepBar step={3} />}
    <h1>{onClose ? '修改 AI 服务' : '连接你的 AI 服务'}</h1>
    <p>密钥会加密保存在你自己的服务器上，保存后立即生效。</p>

    <div className="preset-grid" role="radiogroup" aria-label="AI 服务选择">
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
      <label htmlFor="apiKey">
        访问密钥 {state.keyHint ? <small className="inline-hint">（当前已保存 {state.keyHint}，留空保持不变）</small> : null}
      </label>
      <div className="token">
        <KeyRound size={18} />
        <input id="apiKey" autoComplete="off" spellCheck={false} type={showKey ? 'text' : 'password'}
          required={!state.configured} value={apiKey} onChange={e => setApiKey(e.target.value)}
          placeholder={state.configured ? '留空保持当前密钥，或粘贴新密钥覆盖' : '粘贴你的访问密钥'} />
        <button type="button" onClick={() => setShowKey(v => !v)} aria-label={showKey ? '隐藏密钥' : '显示密钥'}>
          {showKey ? <EyeOff size={18} /> : <Eye size={18} />}
        </button>
      </div>

      {showServiceDetails ? <>
        <label htmlFor="apiProtocol">接口类型</label>
        <div className="token">
          <select id="apiProtocol" value={apiProtocol} onChange={e => setApiProtocol(e.target.value as ProviderApi)} style={{ width: '100%', background: 'transparent', border: 0, color: 'inherit', font: 'inherit', outline: 'none' }}>
            <option value="openai-completions">标准兼容接口</option>
            <option value="anthropic-messages">Claude 兼容接口</option>
          </select>
        </div>

        <label htmlFor="baseUrl">服务地址</label>
        <div className="token">
          <input id="baseUrl" type="url" required value={baseUrl} onChange={e => setBaseUrl(e.target.value)}
            placeholder="https://..." />
        </div>

        <label htmlFor="modelName">服务型号</label>
        <div className="token">
          <Cpu size={18} />
          <input id="modelName" required value={model} onChange={e => setModel(e.target.value)}
            placeholder="填写型号名称" />
        </div>
      </> : (
        <details style={{ marginBottom: 12 }}>
          <summary style={{ cursor: 'pointer', fontSize: 13, color: 'var(--muted)' }}>自定义服务地址与型号（可选）</summary>
          <div style={{ marginTop: 10 }}>
            <label htmlFor="baseUrl">服务地址</label>
            <div className="token">
              <input id="baseUrl" type="url" required value={baseUrl} onChange={e => setBaseUrl(e.target.value)} />
            </div>
            <label htmlFor="modelName">服务型号</label>
            <div className="token">
              <Cpu size={18} />
              <input id="modelName" required value={model} onChange={e => setModel(e.target.value)} />
            </div>
          </div>
        </details>
      )}

      <label className="checkbox-row">
        <input type="checkbox" checked={testConnection} onChange={e => toggleTestConnection(e.target.checked)} />
        保存前先检查服务是否连通
      </label>

      <div className="form-actions">
        {onClose && <button type="button" className="secondary" onClick={onClose}>取消</button>}
        <button className="primary" disabled={busy || !baseUrl.trim() || !model.trim() || (!state.configured && !apiKey.trim())}>
          {busy ? '保存中…' : onClose ? '保存更改' : '保存并开始使用'} <ArrowRight size={18} />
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
  { Icon: FilePenLine, title: '整理资料生成文档', prompt: '帮我整理现有的资料，提炼核心结论并生成一份可下载的正式文档。' },
]

type Pending = { prompt: string; key: string; providerId?: string }

function readPending(name: string): Pending | null {
  try {
    return JSON.parse(localStorage.getItem(name) || 'null')
  } catch {
    return null
  }
}

function Chat({ state, online, inkMood, post, loadMore, loadingMore, getArtifact, onOpenBrowserPreview, liveBrowserFrame, browserStreaming, activeBrowserJobId }: {
  state: ClientState
  online: boolean
  inkMood: InkMood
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
      <div className="ink-hero-stage">
        <InkOrb mood={inkMood} size={172} interactive title="轻滑拨动水墨，点击滴入新墨" />
      </div>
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
      {!state.configured && <p className="notice">尚未完成 AI 服务配置，请联系管理员完成设置。</p>}
      <form className="composer" onSubmit={event => { event.preventDefault(); submit() }}>
        <textarea aria-label="消息" ref={input} rows={2} readOnly={!!pending} maxLength={16000}
          value={draft} placeholder={runningJob ? '任务进行中：点「插话」中途补充，或回车发送下一条…' : empty ? '把任务交给 Dao…' : '继续对话…'}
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
                  aria-label="选择 AI 服务"
                  className="provider-select"
                  value={selectedProviderId}
                  onChange={e => setSelectedProviderId(e.target.value)}
                >
                  <option value="">自动选择 AI</option>
                  {enabledProviders.map(p => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </select>
              ) : (state.executionMode === 'confirm-writes' ? '每步执行前先确认' : '准备就绪')}
          </span>
          <div className="toolbar-actions">
            {runningJob && (
              <button
                type="button"
                className="steer-btn"
                disabled={!draft.trim() || steering}
                onClick={() => void submitSteer()}
                title="中途补充要求，不用打断当前任务"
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
  const [doneBurstAt, setDoneBurstAt] = useState<number | null>(null)
  const handledTakeoverIdRef = useRef<string | null>(null)
  const prevActiveJobIdRef = useRef<string | null>(null)

  const offline = phase === 'offline'
  const needsModelSetup = !!state && !state.configured && !state.providerLocked

  // Detect whether the currently running/waiting turn is actively using the cloud browser,
  // so the inline chat Browser Card streams live even while the right sidebar is closed!
  const activeJob = state?.jobs.findLast(j => ['queued', 'running', 'waiting'].includes(j.status)) ?? null

  useEffect(() => {
    const prevId = prevActiveJobIdRef.current
    const curId = activeJob?.id ?? null
    prevActiveJobIdRef.current = curId
    if (prevId && !curId) {
      const finished = state?.jobs.find(j => j.id === prevId)
      if (finished?.status === 'completed') {
        setDoneBurstAt(Date.now())
        const timer = window.setTimeout(() => setDoneBurstAt(null), 4200)
        return () => clearTimeout(timer)
      }
    }
  }, [activeJob?.id, state?.jobs])

  const inkMood: InkMood = deriveInkMood({
    online: !offline,
    activeStatus: activeJob?.status ?? null,
    hasPendingAction: Boolean(state?.pendingTakeover || state?.pendingBlindInput),
    lastCompletedAt: doneBurstAt,
  })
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
    if (target?.openInNewTab && target.url && /^https?:\/\//i.test(target.url)) {
      void post('/browser/input', {
        kind: 'tab',
        action: 'new',
        url: target.url,
      })
    } else if (target?.tabId || target?.url) {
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
        <div className="brand"><InkOrb mood={offline ? 'error' : 'idle'} size={34} />Dao</div>
      </header>
      {state && needsModelSetup
        ? <ModelSetup state={state} post={post} applyProvider={applyProvider} />
        : phase === 'pair' ? <Pair post={post} />
        : <main className="welcome" role="status">
            <div className="ink-hero-stage"><InkOrb mood={offline ? 'error' : 'working'} size={136} /></div>
            <p>{offline ? '暂时无法连接服务器，正在自动重连…' : '正在连接你的 Dao…'}</p>
          </main>}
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
          <InkOrb mood={inkMood} size={34} />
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
            className={`rail-btn ${activeView === 'schedules' && !editingModel ? 'active' : ''}`}
            onClick={() => navigate('schedules')}
            title="定时任务"
            aria-label="定时任务"
          >
            <Clock size={19} />
          </button>
        </div>

        <div className="rail-bottom">
          <button
            type="button"
            className={`rail-btn ${drawerOpen && drawerTab === 'approvals' ? 'active' : ''}`}
            onClick={() => toggleDrawerTab('approvals')}
            title="操作记录"
            aria-label="操作记录"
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
            <strong>{editingModel ? 'AI 服务设置' : VIEW_TITLES[activeView]}</strong>
          </div>
          <div className="stage-actions">
            {state.browserConfigured && (
              <button
                type="button"
                className="stage-chip"
                onClick={() => toggleDrawerTab('browser')}
                title="展开/收起云端浏览器"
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
              title={drawerOpen ? '收起右侧面板' : '展开右侧面板'}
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
              inkMood={inkMood}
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
          inkMood={inkMood}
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
