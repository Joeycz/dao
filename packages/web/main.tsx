import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowRight, ArrowUp, Brain, CalendarDays, Check, ChevronDown, Clock, Copy, CornerDownRight, Cpu, Eye, EyeOff,
  FilePenLine, Globe, KeyRound, Laptop, Layers, ListChecks, LogOut, Play, Plug, Plus, RefreshCw, Settings2, ShieldAlert, ShieldCheck, Trash2, WifiOff, X,
} from 'lucide-react'
import type {
  AccessLevel, LiveGrant, McpServerEntry, McpTransport, MemoryCategory, MemoryItem, ProviderRole, ProviderStatus, ScheduleEntry, SecretEntry, SessionInfo,
} from '../shared/protocol.ts'
import { BlindInputModal, RemoteBrowserModal } from './BrowserModals.tsx'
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

type Pending = { prompt: string; key: string; providerId?: string }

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
      compactions={state.compactions}
      hasMore={state.hasMore}
      loadingMore={loadingMore}
      loadMore={loadMore}
      post={post}
      getArtifact={getArtifact}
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
              : <>
                <Cpu size={16} />
                {enabledProviders.length > 1 ? (
                  <select
                    aria-label="选择模型"
                    className="provider-select"
                    value={selectedProviderId}
                    onChange={e => setSelectedProviderId(e.target.value)}
                  >
                    <option value="">自动路由（{state.model}）</option>
                    {enabledProviders.map(p => (
                      <option key={p.id} value={p.id}>{p.name} · {p.model}</option>
                    ))}
                  </select>
                ) : `${state.executor} · ${state.model}`}
                <span>· {state.executionMode === 'autonomous' ? '工位自主' : '写前审批'}</span>
              </>}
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
  const { state, phase, post, error, setError, loadMore, loadingMore, getArtifact, listSessions, listMemories, listVaultAndMcp, listSchedules, applyProvider } = useServer()
  const dialog = useRef<HTMLDialogElement>(null)
  const [dialogTab, setDialogTab] = useState<'overview' | 'providers' | 'memory' | 'connectors' | 'schedules'>('overview')
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [memories, setMemories] = useState<MemoryItem[]>([])
  const [secretsList, setSecretsList] = useState<SecretEntry[]>([])
  const [grants, setGrants] = useState<LiveGrant[]>([])
  const [mcpServers, setMcpServers] = useState<McpServerEntry[]>([])
  const [browserStatus, setBrowserStatus] = useState<{ configured: boolean; connected: boolean; currentUrl: string | null; sensitiveOriginsCount: number } | null>(null)
  const [computerDevices, setComputerDevices] = useState<Array<{ id: string; deviceName: string; platform: string; granted: boolean; expiresAt: number | null }>>([])
  const [schedules, setSchedules] = useState<ScheduleEntry[]>([])
  const [newCode, setNewCode] = useState<{ code: string; connectUrl: string; expiresAt: number } | null>(null)
  const [editingModel, setEditingModel] = useState(false)
  const [browserModalOpen, setBrowserModalOpen] = useState(false)
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle')
  // Multi-provider add form state
  const [pName, setPName] = useState('')
  const [pUrl, setPUrl] = useState('')
  const [pModel, setPModel] = useState('')
  const [pKey, setPKey] = useState('')
  const [pRole, setPRole] = useState<ProviderRole>('fast')
  const [pPriority, setPPriority] = useState(10)
  // Manual memory form state
  const [mSlug, setMSlug] = useState('')
  const [mCat, setMCat] = useState<MemoryCategory>('user')
  const [mContent, setMContent] = useState('')
  // Secret vault form state
  const [sName, setSName] = useState('')
  const [sLevel, setSLevel] = useState<AccessLevel>('ask')
  const [sValue, setSValue] = useState('')
  const [sDesc, setSDesc] = useState('')
  // MCP connector form state
  const [mcpName, setMcpName] = useState('')
  const [mcpTransport, setMcpTransport] = useState<McpTransport>('http')
  const [mcpEndpoint, setMcpEndpoint] = useState('')
  const [mcpArgs, setMcpArgs] = useState('')
  const [mcpLevel, setMcpLevel] = useState<AccessLevel>('ask')
  // Schedule form state
  const [scName, setScName] = useState('')
  const [scCron, setScCron] = useState('0 9 * * 1-5')
  const [scGate, setScGate] = useState('')
  const [scPrompt, setScPrompt] = useState('')
  const offline = phase === 'offline'

  async function openConnectionDialog() {
    setNewCode(null)
    setCopied('idle')
    setDialogTab('overview')
    dialog.current?.showModal()
    setSessions(await listSessions())
  }

  async function refreshConnectors() {
    const data = await listVaultAndMcp()
    setSecretsList(data.secrets)
    setGrants(data.grants)
    setMcpServers(data.servers)
    setBrowserStatus(data.browserStatus)
    setComputerDevices(data.computerDevices)
  }

  async function switchDialogTab(tab: 'overview' | 'providers' | 'memory' | 'connectors' | 'schedules') {
    setDialogTab(tab)
    if (tab === 'overview') setSessions(await listSessions())
    if (tab === 'memory') setMemories((await listMemories()).memories)
    if (tab === 'connectors') await refreshConnectors()
    if (tab === 'schedules') setSchedules(await listSchedules())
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

  async function handleAddProvider(event: React.FormEvent) {
    event.preventDefault()
    if (!pUrl.trim() || !pModel.trim() || !pKey.trim()) return
    const res = await post<{ ok: true; provider: ProviderStatus }>('/providers', {
      name: pName.trim() || pModel.trim(),
      baseUrl: pUrl.trim(),
      model: pModel.trim(),
      apiKey: pKey.trim(),
      roles: [pRole],
      priority: pPriority,
    })
    if (res.status === 'ok') {
      applyProvider(res.data.provider)
      setPName('')
      setPUrl('')
      setPModel('')
      setPKey('')
    }
  }

  async function handleRemoveProvider(id: string) {
    const res = await post<{ ok: true; provider: ProviderStatus }>(`/providers/${encodeURIComponent(id)}/delete`)
    if (res.status === 'ok') applyProvider(res.data.provider)
  }

  async function handleAddMemory(event: React.FormEvent) {
    event.preventDefault()
    if (!mSlug.trim() || !mContent.trim()) return
    const res = await post('/memories', { slug: mSlug.trim(), category: mCat, content: mContent.trim() })
    if (res.status === 'ok') {
      setMSlug('')
      setMContent('')
      setMemories((await listMemories()).memories)
    }
  }

  async function handleForgetMemory(slug: string) {
    const res = await post(`/memories/${encodeURIComponent(slug)}/forget`)
    if (res.status === 'ok') {
      setMemories((await listMemories()).memories)
    }
  }

  async function handleAddSecret(event: React.FormEvent) {
    event.preventDefault()
    if (!sName.trim() || !sValue.trim()) return
    const res = await post('/secrets', { name: sName.trim(), level: sLevel, value: sValue, description: sDesc.trim() })
    if (res.status === 'ok') {
      setSName('')
      setSValue('')
      setSDesc('')
      await refreshConnectors()
    }
  }

  async function handleDeleteSecret(name: string) {
    const res = await post(`/secrets/${encodeURIComponent(name)}/delete`)
    if (res.status === 'ok') await refreshConnectors()
  }

  async function handleRevokeGrant(id: string) {
    const res = await post(`/grants/${encodeURIComponent(id)}/revoke`)
    if (res.status === 'ok') await refreshConnectors()
  }

  async function handleRevokeAllGrants() {
    const res = await post('/grants/revoke-all')
    if (res.status === 'ok') await refreshConnectors()
  }

  async function handleScrubBrowser() {
    const res = await post('/browser/scrub')
    if (res.status === 'ok') await refreshConnectors()
  }

  async function handleRevokeComputer(deviceId: string) {
    const res = await post(`/devices/computer/${encodeURIComponent(deviceId)}/revoke`)
    if (res.status === 'ok') await refreshConnectors()
  }

  async function handleAddMcp(event: React.FormEvent) {
    event.preventDefault()
    if (!mcpName.trim() || !mcpEndpoint.trim()) return
    const payload = mcpTransport === 'stdio'
      ? {
          name: mcpName.trim(),
          transport: 'stdio',
          command: mcpEndpoint.trim(),
          args: mcpArgs.trim() ? mcpArgs.trim().split(/\s+/) : [],
          level: mcpLevel,
        }
      : {
          name: mcpName.trim(),
          transport: 'http',
          url: mcpEndpoint.trim(),
          level: mcpLevel,
        }
    const res = await post('/mcp', payload)
    if (res.status === 'ok') {
      setMcpName('')
      setMcpEndpoint('')
      setMcpArgs('')
      await refreshConnectors()
    }
  }

  async function handleReconnectMcp(id: string) {
    const res = await post(`/mcp/${encodeURIComponent(id)}/reconnect`)
    if (res.status === 'ok') await refreshConnectors()
  }

  async function handleDeleteMcp(id: string) {
    const res = await post(`/mcp/${encodeURIComponent(id)}/delete`)
    if (res.status === 'ok') await refreshConnectors()
  }

  async function handleAddSchedule(event: React.FormEvent) {
    event.preventDefault()
    if (!scName.trim() || !scCron.trim() || !scPrompt.trim()) return
    const res = await post('/schedules', {
      name: scName.trim(),
      cronExpr: scCron.trim(),
      gateCommand: scGate.trim() || null,
      prompt: scPrompt.trim(),
    })
    if (res.status === 'ok') {
      setScName('')
      setScGate('')
      setScPrompt('')
      setSchedules(await listSchedules())
    }
  }

  async function handleRunSchedule(id: string) {
    const res = await post(`/schedules/${encodeURIComponent(id)}/run`)
    if (res.status === 'ok') setSchedules(await listSchedules())
  }

  async function handleDeleteSchedule(id: string) {
    const res = await post(`/schedules/${encodeURIComponent(id)}/delete`)
    if (res.status === 'ok') setSchedules(await listSchedules())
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
      {state && <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        {state.browserConfigured && (
          <button type="button" className="connection" onClick={() => setBrowserModalOpen(true)} title="查看或接管云端远程浏览器">
            <Globe size={16} />远程浏览器
          </button>
        )}
        <button className="connection" onClick={() => void openConnectionDialog()}>
          {offline ? <><WifiOff size={16} />正在重连</> : <><ShieldCheck size={17} />已连接</>}<ChevronDown size={14} />
        </button>
      </div>}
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
    {state?.pendingBlindInput && (
      <BlindInputModal key={state.pendingBlindInput.id} request={state.pendingBlindInput} post={post} />
    )}
    {state && (state.pendingTakeover || browserModalOpen) && (
      <RemoteBrowserModal
        takeover={state.pendingTakeover}
        post={post}
        onClose={() => setBrowserModalOpen(false)}
      />
    )}
    <dialog ref={dialog} aria-label="连接与能力控制台">
      <div className="dialog-title">控制台<button aria-label="关闭" onClick={() => dialog.current?.close()}><X size={20} /></button></div>
      <div className="dialog-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={dialogTab === 'overview'}
          className={dialogTab === 'overview' ? 'active' : ''} onClick={() => void switchDialogTab('overview')}>
          <ShieldCheck size={14} />设备与安全
        </button>
        <button type="button" role="tab" aria-selected={dialogTab === 'providers'}
          className={dialogTab === 'providers' ? 'active' : ''} onClick={() => void switchDialogTab('providers')}>
          <Layers size={14} />多模型 ({state?.providers.length ?? 0})
        </button>
        <button type="button" role="tab" aria-selected={dialogTab === 'memory'}
          className={dialogTab === 'memory' ? 'active' : ''} onClick={() => void switchDialogTab('memory')}>
          <Brain size={14} />记忆
        </button>
        <button type="button" role="tab" aria-selected={dialogTab === 'connectors'}
          className={dialogTab === 'connectors' ? 'active' : ''} onClick={() => void switchDialogTab('connectors')}>
          <Plug size={14} />连接与金库
        </button>
        <button type="button" role="tab" aria-selected={dialogTab === 'schedules'}
          className={dialogTab === 'schedules' ? 'active' : ''} onClick={() => void switchDialogTab('schedules')}>
          <Clock size={14} />定时巡检
        </button>
      </div>

      {dialogTab === 'overview' && <>
        <dl>
          <dt>服务器</dt><dd>{location.origin}</dd>
          <dt>执行器</dt><dd>{state?.executor}</dd>
          <dt>主模型</dt><dd>{state?.model}</dd>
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
          }}><Settings2 size={15} />主模型配置</button>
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
      </>}

      {dialogTab === 'providers' && <div className="tab-pane">
        <p className="tab-hint">支持按角色路由（主推理 / 快速压缩与子任务 / 视觉）及失败自动降级。</p>
        <ul className="device-list">
          {(state?.providers ?? []).map(p => <li key={p.id}>
            <div>
              <strong>{p.name} · <code>{p.model}</code></strong>
              <small>{p.roles.join(' / ')} · 优先级 {p.priority} · {p.keyHint || '未设密钥'}</small>
            </div>
            {!state?.providerLocked && (state?.providers.length ?? 0) > 1 && (
              <button type="button" className="mini danger" onClick={() => void handleRemoveProvider(p.id)}>
                <Trash2 size={13} />删除
              </button>
            )}
          </li>)}
        </ul>
        {!state?.providerLocked && <form className="inline-form" onSubmit={e => void handleAddProvider(e)}>
          <div className="inline-grid">
            <input placeholder="名称（如 备用快模型）" value={pName} onChange={e => setPName(e.target.value)} />
            <select value={pRole} onChange={e => setPRole(e.target.value as ProviderRole)}>
              <option value="primary">primary（主推理/备援）</option>
              <option value="fast">fast（压缩/子任务）</option>
              <option value="vision">vision（视觉）</option>
            </select>
          </div>
          <input type="url" required placeholder="API Base URL（https://...）" value={pUrl} onChange={e => setPUrl(e.target.value)} />
          <div className="inline-grid">
            <input required placeholder="模型 ID" value={pModel} onChange={e => setPModel(e.target.value)} />
            <input type="number" min={0} max={999} value={pPriority} onChange={e => setPPriority(Number(e.target.value))} title="优先级（数字越小越优先）" />
          </div>
          <input type="password" required placeholder="API Key" value={pKey} onChange={e => setPKey(e.target.value)} />
          <button type="submit" className="primary full-btn"><Plus size={15} />添加模型源</button>
        </form>}
      </div>}

      {dialogTab === 'memory' && <div className="tab-pane">
        <p className="tab-hint">长期记忆随会话跨轮次持久保留，所有写入自动脱敏过滤密钥。</p>
        <ul className="device-list">
          {memories.length === 0 && <li><small>暂无结构化记忆条目，对话中可让 Dao 记住偏好，或在下方手动添加。</small></li>}
          {memories.map(m => <li key={m.slug}>
            <div>
              <strong>[{m.category}] {m.slug}</strong>
              <small>{m.content.slice(0, 90)}{m.content.length > 90 ? '…' : ''}</small>
            </div>
            <button type="button" className="mini danger" onClick={() => void handleForgetMemory(m.slug)}>
              <Trash2 size={13} />遗忘
            </button>
          </li>)}
        </ul>
        <form className="inline-form" onSubmit={e => void handleAddMemory(e)}>
          <div className="inline-grid">
            <input required placeholder="标识 slug（如 code-style）" value={mSlug} onChange={e => setMSlug(e.target.value)} />
            <select value={mCat} onChange={e => setMCat(e.target.value as MemoryCategory)}>
              <option value="user">user（用户偏好）</option>
              <option value="project">project（项目事实）</option>
              <option value="decision">decision（关键决策）</option>
              <option value="general">general（通用）</option>
            </select>
          </div>
          <textarea rows={2} required placeholder="要长期记住的事实或偏好…" value={mContent} onChange={e => setMContent(e.target.value)} />
          <button type="submit" className="primary full-btn"><Plus size={15} />保存长期记忆</button>
        </form>
      </div>}

      {dialogTab === 'connectors' && <div className="tab-pane">
        <div className="dialog-subtitle">
          <span>云端浏览器 & 本机桌面控制</span>
          {browserStatus?.configured && (
            <button type="button" className="mini" onClick={() => void handleScrubBrowser()}>清空浏览器登录态</button>
          )}
        </div>
        <ul className="device-list">
          <li>
            <div>
              <strong>云端浏览器 (Browser Use)</strong>
              <small>
                {browserStatus?.configured
                  ? `${browserStatus.connected ? '已连接 CDP' : '按需唤醒'} · 高敏站点计数 ${browserStatus.sensitiveOriginsCount}`
                  : '未挂载（使用 compose.browser.yaml 或设置 DAO_BROWSER_WS_ENDPOINT 启用）'}
              </small>
            </div>
          </li>
          {computerDevices.length === 0 ? <li>
            <div>
              <strong>本机桌面控制 (Computer Use · cua-driver)</strong>
              <small>暂无已授权的 Desktop 设备（需在桌面端菜单手动开启限时授权，服务端不可远程静默开启）</small>
            </div>
          </li> : computerDevices.map(dev => <li key={dev.id}>
            <div>
              <strong>{dev.deviceName} ({dev.platform}) · {dev.granted ? '已授权' : '已关闭'}</strong>
              <small>{dev.granted && dev.expiresAt ? `授权至 ${new Date(dev.expiresAt).toLocaleTimeString('zh-CN')}` : '默认安全关闭'}</small>
            </div>
            {dev.granted && (
              <button type="button" className="mini danger" onClick={() => void handleRevokeComputer(dev.id)}>急停</button>
            )}
          </li>)}
        </ul>

        <div className="dialog-subtitle">
          <span><ShieldAlert size={13} /> 生效中授权 ({grants.length})</span>
          {grants.length > 0 && (
            <button type="button" className="mini danger" onClick={() => void handleRevokeAllGrants()}>一键急停全部</button>
          )}
        </div>
        <ul className="device-list">
          {grants.length === 0 && <li><small>当前无生效中的限时授权租约。</small></li>}
          {grants.map(g => <li key={g.id}>
            <div>
              <strong>[{g.kind}] {g.target}</strong>
              <small>过期时间：{new Date(g.expiresAt).toLocaleTimeString('zh-CN')}</small>
            </div>
            <button type="button" className="mini danger" onClick={() => void handleRevokeGrant(g.id)}>撤销</button>
          </li>)}
        </ul>

        <div className="dialog-subtitle"><span>凭证金库（credential:// 句柄）</span></div>
        <ul className="device-list">
          {secretsList.length === 0 && <li><small>暂无已托管凭证，支持 auto / ask / never 三级策略。</small></li>}
          {secretsList.map(s => <li key={s.name}>
            <div>
              <strong><code>credential://{s.name}</code> · [{s.level}]</strong>
              <small>{s.keyHint}{s.description ? ` · ${s.description}` : ''}</small>
            </div>
            <button type="button" className="mini danger" onClick={() => void handleDeleteSecret(s.name)}><Trash2 size={13} /></button>
          </li>)}
        </ul>
        <form className="inline-form" onSubmit={e => void handleAddSecret(e)}>
          <div className="inline-grid">
            <input required placeholder="凭证名（如 github_token）" value={sName} onChange={e => setSName(e.target.value)} />
            <select value={sLevel} onChange={e => setSLevel(e.target.value as AccessLevel)}>
              <option value="ask">ask（需逐次审批+15m租约）</option>
              <option value="auto">auto（出站边界自动注入）</option>
              <option value="never">never（硬拒绝调用）</option>
            </select>
          </div>
          <div className="inline-grid">
            <input type="password" required placeholder="凭证密文值" value={sValue} onChange={e => setSValue(e.target.value)} />
            <input placeholder="备注说明（可选）" value={sDesc} onChange={e => setSDesc(e.target.value)} />
          </div>
          <button type="submit" className="secondary full-btn"><Plus size={14} />存入凭证金库</button>
        </form>

        <div className="dialog-subtitle"><span>MCP 连接器 ({mcpServers.length})</span></div>
        <ul className="device-list">
          {mcpServers.length === 0 && <li><small>暂无 MCP Server（支持 Stdio 与 Streamable HTTP）。</small></li>}
          {mcpServers.map(m => <li key={m.id}>
            <div>
              <strong>{m.name} · [{m.level}] · {m.connected ? `已连 (${m.tools.length} 工具)` : '未连接'}</strong>
              <small>{m.transport === 'http' ? m.url : `${m.command} ${(m.args ?? []).join(' ')}`}{m.lastError ? ` · 错误: ${m.lastError}` : ''}</small>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <button type="button" className="mini" onClick={() => void handleReconnectMcp(m.id)} title="重连"><RefreshCw size={12} /></button>
              <button type="button" className="mini danger" onClick={() => void handleDeleteMcp(m.id)} title="删除"><Trash2 size={12} /></button>
            </div>
          </li>)}
        </ul>
        <form className="inline-form" onSubmit={e => void handleAddMcp(e)}>
          <div className="inline-grid">
            <input required placeholder="连接器名称（如 feishu）" value={mcpName} onChange={e => setMcpName(e.target.value)} />
            <select value={mcpTransport} onChange={e => setMcpTransport(e.target.value as McpTransport)}>
              <option value="http">Streamable HTTP</option>
              <option value="stdio">本地 Stdio 命令</option>
            </select>
          </div>
          <input required placeholder={mcpTransport === 'http' ? 'https://.../mcp' : '命令路径（如 npx / node）'}
            value={mcpEndpoint} onChange={e => setMcpEndpoint(e.target.value)} />
          <div className="inline-grid">
            {mcpTransport === 'stdio'
              ? <input placeholder="参数（空格分隔）" value={mcpArgs} onChange={e => setMcpArgs(e.target.value)} />
              : <span style={{ fontSize: 12, color: 'var(--muted)', alignSelf: 'center' }}>权限分级</span>}
            <select value={mcpLevel} onChange={e => setMcpLevel(e.target.value as AccessLevel)}>
              <option value="ask">ask（需审批）</option>
              <option value="auto">auto（自动）</option>
              <option value="never">never（禁用）</option>
            </select>
          </div>
          <button type="submit" className="primary full-btn"><Plus size={14} />添加并连接 MCP</button>
        </form>
      </div>}

      {dialogTab === 'schedules' && <div className="tab-pane">
        <p className="tab-hint">标准 5 段 Cron 调度。填写「Cheap Gate 检测命令」后，仅在命令输出非空或返回非 0 时才唤醒模型（无变化 0 Token 消耗）。</p>
        <ul className="device-list">
          {schedules.length === 0 && <li><small>暂无定时巡检任务。</small></li>}
          {schedules.map(sc => <li key={sc.id}>
            <div>
              <strong>{sc.name} · <code>{sc.cronExpr}</code></strong>
              <small>
                {sc.lastStatus === 'gate_skipped' ? '上次跳过（0 Token）' : sc.lastStatus ? `上次：${sc.lastStatus}` : '尚未运行'}
                {sc.gateCommand ? ` · Gate: ${sc.gateCommand.slice(0, 40)}` : ''}
              </small>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <button type="button" className="mini" onClick={() => void handleRunSchedule(sc.id)} title="立即试跑"><Play size={12} /></button>
              <button type="button" className="mini danger" onClick={() => void handleDeleteSchedule(sc.id)} title="删除"><Trash2 size={12} /></button>
            </div>
          </li>)}
        </ul>
        <form className="inline-form" onSubmit={e => void handleAddSchedule(e)}>
          <div className="inline-grid">
            <input required placeholder="任务名称（如 每日仓库巡检）" value={scName} onChange={e => setScName(e.target.value)} />
            <input required placeholder="Cron（如 0 9 * * 1-5）" value={scCron} onChange={e => setScCron(e.target.value)} />
          </div>
          <input placeholder="Cheap Gate 命令（可选，例如 git status --porcelain）" value={scGate} onChange={e => setScGate(e.target.value)} />
          <textarea rows={2} required placeholder="触发后发送给 Dao 的任务指令…" value={scPrompt} onChange={e => setScPrompt(e.target.value)} />
          <button type="submit" className="primary full-btn"><Plus size={14} />保存定时任务</button>
        </form>
      </div>}
    </dialog>
  </>
}

createRoot(document.getElementById('root')!).render(<App />)
