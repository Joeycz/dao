import { useEffect, useRef, useState } from 'react'
import {
  Copy, Cpu, Globe, Laptop, Layers, LogOut, Monitor, Plus, Settings2, ShieldCheck, Trash2,
} from 'lucide-react'
import type { ProviderApi, ProviderLocality, ProviderRole, ProviderStatus, SessionInfo } from '../shared/protocol.ts'
import type { ClientState, Post } from './client.ts'

async function copyTextSafe(text: string, container?: HTMLElement | null): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text)
      return true
    } catch { /* fallback below */ }
  }
  try {
    const el = document.createElement('textarea')
    el.value = text
    el.setAttribute('readonly', '')
    el.style.position = 'fixed'
    el.style.opacity = '0'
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

export function SettingsPage({
  state,
  post,
  listSessions,
  listVaultAndMcp,
  applyProvider,
  onEditPrimaryModel,
  onOpenBrowser,
}: {
  state: ClientState
  post: Post
  listSessions: () => Promise<SessionInfo[]>
  listVaultAndMcp: () => Promise<{
    browserStatus: { configured: boolean; connected: boolean; currentUrl: string | null; sensitiveOriginsCount: number } | null
    computerDevices: Array<{ id: string; deviceName: string; platform: string; granted: boolean; expiresAt: number | null }>
  }>
  applyProvider: (p: ProviderStatus) => void
  onEditPrimaryModel: () => void
  onOpenBrowser: () => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [section, setSection] = useState<'general' | 'models' | 'devices' | 'runtime'>('general')
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [browserStatus, setBrowserStatus] = useState<{ configured: boolean; connected: boolean; currentUrl: string | null; sensitiveOriginsCount: number } | null>(null)
  const [computerDevices, setComputerDevices] = useState<Array<{ id: string; deviceName: string; platform: string; granted: boolean; expiresAt: number | null }>>([])
  const [newCode, setNewCode] = useState<{ code: string; connectUrl: string; expiresAt: number } | null>(null)
  const [copied, setCopied] = useState<'idle' | 'ok' | 'fail'>('idle')
  const [scrubNotice, setScrubNotice] = useState('')
  const [notifyPerm, setNotifyPerm] = useState<string>(() => (
    typeof window !== 'undefined' && 'Notification' in window ? window.Notification.permission : 'unsupported'
  ))
  const [notifyMuted, setNotifyMuted] = useState<boolean>(() => (
    typeof window !== 'undefined' ? window.localStorage?.getItem('dao_notify_enabled') === '0' : false
  ))
  // Multi-provider add form
  const [pName, setPName] = useState('')
  const [pUrl, setPUrl] = useState('')
  const [pModel, setPModel] = useState('')
  const [pApi, setPApi] = useState<ProviderApi>('openai-completions')
  const [pLocality, setPLocality] = useState<'auto' | ProviderLocality>('auto')
  const [pKey, setPKey] = useState('')
  const [pRole, setPRole] = useState<ProviderRole>('fast')
  const [pPriority, setPPriority] = useState(10)

  async function refreshAll() {
    const [sess, runtime] = await Promise.all([listSessions(), listVaultAndMcp()])
    setSessions(sess)
    setBrowserStatus(runtime.browserStatus)
    setComputerDevices(runtime.computerDevices)
  }

  useEffect(() => {
    void refreshAll()
  }, [])

  async function handleToggleMode() {
    if (state.providerLocked) return
    const next = state.executionMode === 'autonomous' ? 'confirm-writes' : 'autonomous'
    const res = await post<{ ok: true; provider: ProviderStatus }>('/execution-mode', { mode: next })
    if (res.status === 'ok') applyProvider(res.data.provider)
  }

  async function handleIssueCode() {
    const res = await post<{ code: string; connectUrl: string; expiresAt: number }>('/pairing-codes', { label: 'add-device', ttlMinutes: 10 })
    if (res.status === 'ok') {
      setNewCode(res.data)
      setCopied('idle')
    }
  }

  async function handleRevokeSession(id: string) {
    const res = await post(`/sessions/${id}/revoke`)
    if (res.status === 'ok') setSessions(await listSessions())
  }

  async function handleAddProvider(event: React.FormEvent) {
    event.preventDefault()
    if (!pUrl.trim() || !pModel.trim() || !pKey.trim()) return
    const res = await post<{ ok: true; provider: ProviderStatus }>('/providers', {
      name: pName.trim() || pModel.trim(),
      baseUrl: pUrl.trim(),
      model: pModel.trim(),
      api: pApi,
      apiKey: pKey.trim(),
      ...(pLocality !== 'auto' ? { locality: pLocality } : {}),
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

  async function handleScrubBrowser() {
    setScrubNotice('')
    const res = await post<{ ok: boolean; scrubbedOrigins?: string[]; error?: string }>('/browser/scrub')
    if (res.status === 'ok') {
      if (!res.data.ok) {
        setScrubNotice(`清理未完成：${res.data.error || '浏览器未连接或部分站点清理失败'}`)
      } else {
        setScrubNotice('已清空云端浏览器登录态与敏感存储。')
      }
      await refreshAll()
    }
  }

  async function handleRevokeComputer(deviceId: string) {
    const res = await post(`/devices/computer/${encodeURIComponent(deviceId)}/revoke`)
    if (res.status === 'ok') await refreshAll()
  }

  return <div className="workspace-page settings-page" ref={rootRef}>
    <div className="workspace-head">
      <div>
        <h2>设置</h2>
        <p>集中管理实例连接、权限策略、多模型路由、已配对设备与远程执行环境。</p>
      </div>
    </div>

    <div className="settings-layout">
      <nav className="settings-nav" aria-label="设置分组">
        <button type="button" className={section === 'general' ? 'active' : ''} onClick={() => setSection('general')}>
          <ShieldCheck size={15} />常规与权限
        </button>
        <button type="button" className={section === 'models' ? 'active' : ''} onClick={() => setSection('models')}>
          <Layers size={15} />多模型路由 ({state.providers.length})
        </button>
        <button type="button" className={section === 'devices' ? 'active' : ''} onClick={() => setSection('devices')}>
          <Laptop size={15} />设备与配对 ({sessions.length})
        </button>
        <button type="button" className={section === 'runtime' ? 'active' : ''} onClick={() => setSection('runtime')}>
          <Monitor size={15} />浏览器与桌面
        </button>
      </nav>

      <div className="settings-body">
        {section === 'general' && <>
          <section className="card">
            <h3>实例与安全状态</h3>
            <dl>
              <dt>服务端地址</dt><dd>{location.origin}</dd>
              <dt>实例标识</dt><dd><code>{state.instanceId.slice(0, 12)}</code></dd>
              <dt>执行器</dt><dd>{state.executor}</dd>
              <dt>主模型</dt><dd><code>{state.model}</code></dd>
              <dt>密钥状态</dt><dd>{state.configured ? (state.keyHint || '已加密保存') : '未配置'}</dd>
              <dt>部署模式</dt><dd>{state.deployProfile === 'private-mesh' ? '自建私网 (Private Mesh)' : state.deployProfile === 'docker-local' ? 'Docker 本地容器' : '本机开发模式'}</dd>
              <dt>沙箱隔离</dt><dd>{state.isolationLevel === 'container-sandbox' ? '独立容器沙箱（健康）' : state.isolationLevel === 'sandbox-unavailable' ? '独立容器沙箱不可用（已阻断 Shell）' : '本机非隔离模式（默认写前确认）'}</dd>
            </dl>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <h3>智能体自主权限模式</h3>
                <p className="tab-hint">
                  {state.executionMode === 'autonomous'
                    ? '当前为「工位全自主」：文件读写、开发命令与普通网页浏览自动执行不打断；仅不可逆高危操作/资金动作/密码盲填触发人工介入。'
                    : '当前为「写前逐次审批」：所有文件修改、Shell 命令与敏感站点操作均需逐次人工审批。'}
                </p>
              </div>
              {!state.providerLocked && (
                <button type="button" className="secondary" onClick={() => void handleToggleMode()}>
                  切换为{state.executionMode === 'autonomous' ? '写前审批' : '工位自主'}
                </button>
              )}
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <h3>客户端主动通知</h3>
                <p className="tab-hint">
                  任务完成、等待审批、需要人工接管或隐私盲填时，通过 Dao 客户端主动提醒（默认隐藏正文与敏感内容）。
                  当前浏览器权限：{notifyPerm === 'granted' ? (notifyMuted ? '已静音' : '已开启') : notifyPerm === 'denied' ? '已被浏览器拒绝' : notifyPerm === 'unsupported' ? '当前环境不支持' : '尚未授权'}
                </p>
              </div>
              {notifyPerm === 'default' && (
                <button
                  type="button"
                  className="secondary"
                  onClick={async () => {
                    if (typeof window !== 'undefined' && 'Notification' in window) {
                      const perm = await window.Notification.requestPermission()
                      setNotifyPerm(perm)
                    }
                  }}
                >
                  开启浏览器通知
                </button>
              )}
              {notifyPerm === 'granted' && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    const nextMuted = !notifyMuted
                    setNotifyMuted(nextMuted)
                    if (nextMuted) window.localStorage?.setItem('dao_notify_enabled', '0')
                    else window.localStorage?.removeItem('dao_notify_enabled')
                  }}
                >
                  {notifyMuted ? '恢复通知' : '静音本端通知'}
                </button>
              )}
            </div>
          </section>

          <section className="card">
            <div className="dialog-subtitle">
              <span>已配对设备 ({sessions.length})</span>
              <button type="button" className="mini" onClick={() => void handleIssueCode()}><Plus size={14} />新设备连接串</button>
            </div>
            {newCode && <div className="code-banner">
              <small>10 分钟内有效，用完即焚（可直接粘贴到桌面端或扫码）：</small>
              <code>{newCode.connectUrl}</code>
              <div className="code-actions">
                <small>纯配对码：<code>{newCode.code}</code></small>
                <button type="button" className="mini" onClick={async () => {
                  const ok = await copyTextSafe(newCode.connectUrl, rootRef.current)
                  setCopied(ok ? 'ok' : 'fail')
                }}><Copy size={13} />{copied === 'ok' ? '已复制' : copied === 'fail' ? '复制失败' : '复制连接串'}</button>
              </div>
            </div>}
            <ul className="device-list">
              {sessions.map(s => <li key={s.id}>
                <div>
                  <strong>{s.deviceName}{s.current ? '（当前）' : ''}</strong>
                  <small>{s.authType} · {s.id}</small>
                </div>
                {!s.current && <button type="button" className="mini danger" onClick={() => void handleRevokeSession(s.id)}>
                  <Trash2 size={14} />吊销
                </button>}
              </li>)}
            </ul>
            <div style={{ marginTop: 14 }}>
              <button className="logout" onClick={() => void post('/logout')}><LogOut size={16} />退出此设备</button>
            </div>
          </section>
        </>}

        {section === 'models' && <>
          <section className="card">
            <div className="card-head">
              <div>
                <h3>主模型与多角色路由</h3>
                <p className="tab-hint">支持按角色路由（primary 主推理 / fast 压缩与子任务 / vision 视觉）及无副作用自动故障降级。</p>
              </div>
              {!state.providerLocked && (
                <button type="button" className="secondary" onClick={onEditPrimaryModel}>
                  <Settings2 size={15} />向导编辑主模型
                </button>
              )}
            </div>
            <ul className="device-list" style={{ maxHeight: 260 }}>
              {state.providers.map(p => <li key={p.id}>
                <div>
                  <strong><Cpu size={13} style={{ verticalAlign: -2, marginRight: 5 }} />{p.name} · <code>{p.model}</code></strong>
                  <small>{p.api === 'anthropic-messages' ? 'Anthropic' : 'OpenAI'} · {p.locality === 'private' ? '私有内网' : '公网云端'} · {p.roles.join(' / ')} · 优先级 {p.priority} · {p.baseUrl} · {p.keyHint || '未设密钥'}</small>
                </div>
                {!state.providerLocked && state.providers.length > 1 && (
                  <button type="button" className="mini danger" onClick={() => void handleRemoveProvider(p.id)}>
                    <Trash2 size={13} />删除
                  </button>
                )}
              </li>)}
            </ul>
            {!state.providerLocked && <form className="inline-form" style={{ marginTop: 12 }} onSubmit={e => void handleAddProvider(e)}>
              <div className="inline-grid">
                <input placeholder="名称（如 Magpie Claude / 备援快模型）" value={pName} onChange={e => setPName(e.target.value)} />
                <select value={pRole} onChange={e => setPRole(e.target.value as ProviderRole)}>
                  <option value="primary">primary（主推理 / 备援）</option>
                  <option value="fast">fast（预压缩 / sub_run）</option>
                  <option value="vision">vision（视觉）</option>
                </select>
              </div>
              <div className="inline-grid">
                <select value={pApi} onChange={e => setPApi(e.target.value as ProviderApi)}>
                  <option value="openai-completions">OpenAI 兼容（/v1/chat/completions）</option>
                  <option value="anthropic-messages">Anthropic 协议（/v1/messages · Claude / Magpie）</option>
                </select>
                <select value={pLocality} onChange={e => setPLocality(e.target.value as 'auto' | ProviderLocality)}>
                  <option value="auto">数据边界：自动识别</option>
                  <option value="private">私有内网模型（禁止静默切公网）</option>
                  <option value="external">公网云模型</option>
                </select>
              </div>
              <input type="url" required placeholder={pApi === 'anthropic-messages' ? 'API Base URL（https://api.anthropic.com 或 http://magpie:3425）' : 'API Base URL（https://...）'} value={pUrl} onChange={e => setPUrl(e.target.value)} />
              <div className="inline-grid">
                <input required placeholder="模型 ID" value={pModel} onChange={e => setPModel(e.target.value)} />
                <input type="number" min={0} max={999} value={pPriority} onChange={e => setPPriority(Number(e.target.value))} title="优先级（数字越小越优先）" />
              </div>
              <input type="password" required placeholder="API Key（AES-256-GCM 加密存库）" value={pKey} onChange={e => setPKey(e.target.value)} />
              <button type="submit" className="primary full-btn"><Plus size={15} />新增模型源</button>
            </form>}
          </section>
        </>}

        {section === 'devices' && <section className="card">
          <div className="dialog-subtitle">
            <span>已配对设备管理 ({sessions.length})</span>
            <button type="button" className="mini" onClick={() => void handleIssueCode()}><Plus size={14} />生成一次性连接串</button>
          </div>
          {newCode && <div className="code-banner">
            <small>10 分钟内有效，用完即焚（粘贴至 Dao Desktop 或新浏览器）：</small>
            <code>{newCode.connectUrl}</code>
            <div className="code-actions">
              <small>纯配对码：<code>{newCode.code}</code></small>
              <button type="button" className="mini" onClick={async () => {
                const ok = await copyTextSafe(newCode.connectUrl, rootRef.current)
                setCopied(ok ? 'ok' : 'fail')
              }}><Copy size={13} />{copied === 'ok' ? '已复制' : copied === 'fail' ? '复制失败' : '复制连接串'}</button>
            </div>
          </div>}
          <ul className="device-list" style={{ maxHeight: 320 }}>
            {sessions.map(s => <li key={s.id}>
              <div>
                <strong>{s.deviceName}{s.current ? '（当前设备）' : ''}</strong>
                <small>{s.authType} · {s.id} · 最近活跃 {new Date(s.lastSeenAt).toLocaleString('zh-CN')}</small>
              </div>
              {!s.current && <button type="button" className="mini danger" onClick={() => void handleRevokeSession(s.id)}>
                <Trash2 size={14} />吊销
              </button>}
            </li>)}
          </ul>
          <div style={{ marginTop: 14 }}>
            <button className="logout" onClick={() => void post('/logout')}><LogOut size={16} />退出此设备</button>
          </div>
        </section>}

        {section === 'runtime' && <>
          <section className="card">
            <div className="card-head">
              <div>
                <h3><Globe size={15} style={{ verticalAlign: -2, marginRight: 6 }} />云端工作站浏览器（Xvfb + CDP）</h3>
                <p className="tab-hint">
                  {browserStatus?.configured
                    ? `${browserStatus.connected ? '已连接 CDP' : '按需就绪'} · 当前页：${browserStatus.currentUrl || 'about:blank'} · 高敏站点计数：${browserStatus.sensitiveOriginsCount}`
                    : '未检测到云端浏览器端点（通过 Docker compose.yaml 或 DAO_BROWSER_WS_ENDPOINT 自动接入）。'}
                </p>
                <p className="tab-hint" style={{ marginTop: 6 }}>
                  安全建议：Dao 工作站容器内沙箱与浏览器共享 <code>/workspace</code> 文件系统（便于图片/视频上传与下载直通），控制面（数据库、模型密钥、凭证金库）保持独立容器隔离。推荐部署在独立、不存放宿主机敏感数据的干净服务器上，避免在同一浏览器中同时登录核心云控制台/网银与运行不可信外部脚本。
                </p>
              </div>
              {browserStatus?.configured && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="secondary" onClick={onOpenBrowser}>打开实时视图</button>
                  <button type="button" className="mini danger" onClick={() => void handleScrubBrowser()}>清痕</button>
                </div>
              )}
            </div>
            {scrubNotice && <p className="tab-hint" role="status" style={{ marginTop: 8 }}>{scrubNotice}</p>}
          </section>

          <section className="card">
            <h3><Monitor size={15} style={{ verticalAlign: -2, marginRight: 6 }} />本机桌面控制（Desktop Computer Use · cua-driver）</h3>
            <p className="tab-hint">遵循本地硬开关原则（Local Guard）：默认关闭，仅人类在 Dao Desktop 菜单本地确认授权后生效，服务端永不可静默开启，但可随时一键急停。</p>
            <ul className="device-list" style={{ marginTop: 10 }}>
              {computerDevices.length === 0 ? <li><small>当前无已开启控制通道的 Desktop 设备。</small></li> : computerDevices.map(dev => <li key={dev.id}>
                <div>
                  <strong>{dev.deviceName} ({dev.platform}) · {dev.granted ? '已授权' : '已关闭'}</strong>
                  <small>{dev.granted && dev.expiresAt ? `授权至 ${new Date(dev.expiresAt).toLocaleTimeString('zh-CN')}` : '默认安全关闭'}</small>
                </div>
                {dev.granted && (
                  <button type="button" className="mini danger" onClick={() => void handleRevokeComputer(dev.id)}>急停</button>
                )}
              </li>)}
            </ul>
          </section>
        </>}
      </div>
    </div>
  </div>
}
