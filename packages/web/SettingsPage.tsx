import { useEffect, useRef, useState } from 'react'
import {
  Check, Copy, Cpu, Globe, Laptop, Layers, LogOut, Monitor, Plug, Plus, Settings2, ShieldCheck, Star, Trash2, UserCheck,
} from 'lucide-react'
import type { ApprovalRule, ConnectorEntry, ConnectorTriggerEntry, GitHubDeviceFlowState, LiveGrant, McpServerEntry, ProviderApi, ProviderEntry, ProviderLocality, ProviderRole, ProviderStatus, SecretEntry, SessionInfo } from '../shared/protocol.ts'
import type { ClientState, DiscoverModels, GetOAuthFlow, ListOAuthProviders, Post } from './client.ts'
import { ModelPicker, OAuthLoginPanel } from './ProviderTools.tsx'
import { ConnectorsView } from './WorkspaceViews.tsx'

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
  discoverModels,
  listOAuthProviders,
  getOAuthFlow,
  listSessions,
  listVaultAndMcp,
  getGitHubDeviceFlow,
  applyProvider,
  onEditPrimaryModel,
  onOpenBrowser,
}: {
  state: ClientState
  post: Post
  discoverModels: DiscoverModels
  listOAuthProviders: ListOAuthProviders
  getOAuthFlow: GetOAuthFlow
  listSessions: () => Promise<SessionInfo[]>
  listVaultAndMcp: () => Promise<{
    secrets: SecretEntry[]
    grants: LiveGrant[]
    approvalRules?: ApprovalRule[]
    servers: McpServerEntry[]
    connectors?: ConnectorEntry[]
    triggers?: ConnectorTriggerEntry[]
    defaultGitHubApp?: { slug: string; clientId: string; isDefault: boolean } | null
    browserStatus: { configured: boolean; connected: boolean; currentUrl: string | null; sensitiveOriginsCount: number } | null
    computerDevices: Array<{ id: string; deviceName: string; platform: string; granted: boolean; expiresAt: number | null }>
  }>
  getGitHubDeviceFlow?: (flowId: string) => Promise<GitHubDeviceFlowState | null>
  applyProvider: (p: ProviderStatus) => void
  onEditPrimaryModel: () => void
  onOpenBrowser: () => void
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [section, setSection] = useState<'general' | 'models' | 'devices' | 'extensions' | 'runtime'>('general')
  const [sessions, setSessions] = useState<SessionInfo[]>([])
  const [revokingIds, setRevokingIds] = useState<Record<string, boolean>>({})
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
  const [pName, setPName] = useState('')
  const [pUrl, setPUrl] = useState('')
  const [pModel, setPModel] = useState('')
  const [pApi, setPApi] = useState<ProviderApi>('openai-completions')
  const [pLocality, setPLocality] = useState<'auto' | ProviderLocality>('auto')
  const [pKey, setPKey] = useState('')
  const [pRole, setPRole] = useState<ProviderRole>('primary')
  const [pPriority, setPPriority] = useState(10)
  const [editingModelRowId, setEditingModelRowId] = useState<string | null>(null)
  const [editingModelDraft, setEditingModelDraft] = useState('')
  const [savingRowModel, setSavingRowModel] = useState(false)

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
    if (revokingIds[id]) return
    setRevokingIds(prev => ({ ...prev, [id]: true }))
    try {
      await post(`/sessions/${id}/revoke`)
      // Refresh on both success and stale-404 failure so already-removed devices disappear immediately.
      setSessions(await listSessions())
    } finally {
      setRevokingIds(prev => {
        const next = { ...prev }
        delete next[id]
        return next
      })
    }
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

  async function handleSetPrimary(id: string) {
    const res = await post<{ ok: true; provider: ProviderStatus }>(`/providers/${encodeURIComponent(id)}/primary`, {})
    if (res.status === 'ok') applyProvider(res.data.provider)
  }

  function startEditRowModel(p: ProviderEntry) {
    if (editingModelRowId === p.id) {
      setEditingModelRowId(null)
      return
    }
    setEditingModelRowId(p.id)
    setEditingModelDraft(p.model)
  }

  async function saveRowModel(id: string) {
    if (!editingModelDraft.trim() || savingRowModel) return
    setSavingRowModel(true)
    const res = await post<{ ok: true; provider: ProviderStatus }>(
      `/providers/${encodeURIComponent(id)}/model`,
      { model: editingModelDraft.trim() },
    )
    setSavingRowModel(false)
    if (res.status === 'ok') {
      applyProvider(res.data.provider)
      setEditingModelRowId(null)
    }
  }

  async function handleScrubBrowser() {
    setScrubNotice('')
    const res = await post<{ ok: boolean; scrubbedOrigins?: string[]; error?: string }>('/browser/scrub')
    if (res.status === 'ok') {
      if (!res.data.ok) {
        setScrubNotice(`清理未完成：${res.data.error || '浏览器暂未连接，请稍后重试'}`)
      } else {
        setScrubNotice('已清空云端浏览器的登录状态与缓存。')
      }
      await refreshAll()
    }
  }

  async function handleRevokeComputer(deviceId: string) {
    const res = await post(`/devices/computer/${encodeURIComponent(deviceId)}/revoke`)
    if (res.status === 'ok') await refreshAll()
  }

  const formatSessionKind = (authType: SessionInfo['authType']) => (authType === 'cookie' ? '网页/桌面端' : '移动端/接口')

  return <div className="workspace-page settings-page" ref={rootRef}>
    <div className="workspace-head">
      <div>
        <h2>设置</h2>
        <p>管理你的私人助理偏好、AI 服务、已连接设备、密码本与电脑授权。</p>
      </div>
    </div>

    <div className="settings-layout">
      <nav className="settings-nav" aria-label="设置分组">
        <button type="button" className={section === 'general' ? 'active' : ''} onClick={() => setSection('general')}>
          <ShieldCheck size={15} />常规
        </button>
        <button type="button" className={section === 'models' ? 'active' : ''} onClick={() => setSection('models')}>
          <Layers size={15} />AI 服务 ({state.providers.length})
        </button>
        <button type="button" className={section === 'devices' ? 'active' : ''} onClick={() => setSection('devices')}>
          <Laptop size={15} />我的设备 ({sessions.length})
        </button>
        <button type="button" className={section === 'extensions' ? 'active' : ''} onClick={() => setSection('extensions')}>
          <Plug size={15} />密码本与扩展
        </button>
        <button type="button" className={section === 'runtime' ? 'active' : ''} onClick={() => setSection('runtime')}>
          <Monitor size={15} />浏览器与电脑
        </button>
      </nav>

      <div className="settings-body">
        {section === 'general' && <>
          <section className="card">
            <h3>服务状态</h3>
            <dl>
              <dt>我的服务器</dt><dd>{location.origin}</dd>
              <dt>AI 服务</dt><dd>{state.configured ? '已配置并加密保存' : '待配置'}</dd>
              <dt>连接方式</dt><dd>{state.deployProfile === 'private-mesh' ? '专属私密网络' : state.deployProfile === 'docker-local' ? '私人服务器' : '本机运行'}</dd>
              <dt>运行保护</dt><dd>{state.isolationLevel === 'container-sandbox' ? '独立环境运行（正常）' : state.isolationLevel === 'sandbox-unavailable' ? '工作环境暂不可用' : '本机确认模式'}</dd>
            </dl>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <h3>操作确认方式</h3>
                <p className="tab-hint">
                  {state.executionMode === 'autonomous'
                    ? '当前为「自动完成」：日常整理、查资料和浏览网页自动执行不打断；只有涉及删除、支付、重要操作或账号密码输入时才会先问你。'
                    : '当前为「每步先问我」：涉及修改文件、执行系统操作或重要网站操作时，都会先征得你同意。'}
                </p>
              </div>
              {!state.providerLocked && (
                <button type="button" className="secondary" onClick={() => void handleToggleMode()}>
                  切换为{state.executionMode === 'autonomous' ? '每步先问我' : '自动完成'}
                </button>
              )}
            </div>
          </section>

          <section className="card">
            <div className="card-head">
              <div>
                <h3>消息提醒</h3>
                <p className="tab-hint">
                  任务完成、需要确认或需要你操作网页时，及时弹出提醒（锁屏和通知栏默认隐藏正文内容）。
                  当前状态：{notifyPerm === 'granted' ? (notifyMuted ? '已静音' : '已开启') : notifyPerm === 'denied' ? '已在浏览器中关闭' : notifyPerm === 'unsupported' ? '当前环境不支持' : '尚未开启'}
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
                  开启提醒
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
                  {notifyMuted ? '恢复提醒' : '暂时静音'}
                </button>
              )}
            </div>
          </section>

          <section className="card">
            <div className="dialog-subtitle">
              <span>已连接设备 ({sessions.length})</span>
              <button type="button" className="mini" onClick={() => void handleIssueCode()}><Plus size={14} />添加新设备</button>
            </div>
            {newCode && <div className="code-banner">
              <small>10 分钟内有效，用完即失效（粘贴到新设备即可登录）：</small>
              <code>{newCode.connectUrl}</code>
              <div className="code-actions">
                <small>或直接输入配对码：<code>{newCode.code}</code></small>
                <button type="button" className="mini" onClick={async () => {
                  const ok = await copyTextSafe(newCode.connectUrl, rootRef.current)
                  setCopied(ok ? 'ok' : 'fail')
                }}><Copy size={13} />{copied === 'ok' ? '已复制' : copied === 'fail' ? '复制失败' : '复制连接信息'}</button>
              </div>
            </div>}
            <ul className="device-list">
              {sessions.map(s => <li key={s.id}>
                <div>
                  <strong>{s.deviceName}{s.current ? '（当前设备）' : ''}</strong>
                  <small>{formatSessionKind(s.authType)} · 最近使用 {new Date(s.lastSeenAt).toLocaleString('zh-CN')}</small>
                </div>
                {!s.current && <button
                  type="button"
                  className="mini danger"
                  disabled={Boolean(revokingIds[s.id])}
                  onClick={() => void handleRevokeSession(s.id)}
                >
                  <Trash2 size={14} />{revokingIds[s.id] ? '移除中…' : '移除'}
                </button>}
              </li>)}
            </ul>
            <div style={{ marginTop: 14 }}>
              <button className="logout" onClick={() => void post('/logout')}><LogOut size={16} />退出当前设备</button>
            </div>
          </section>
        </>}

        {section === 'models' && <>
          <section className="card">
            <div className="card-head">
              <div>
                <h3>已连接的 AI 服务</h3>
                <p className="tab-hint">Dao 默认使用首选 AI 服务为你处理任务；可按需添加备用服务，主服务繁忙时自动接力。</p>
              </div>
              {!state.providerLocked && (
                <button type="button" className="secondary" onClick={onEditPrimaryModel}>
                  <Settings2 size={15} />修改主服务
                </button>
              )}
            </div>
            <ul className="device-list provider-list">
              {state.providers.map((p, idx) => {
                const isPrimary = idx === 0 && p.enabled
                const isEditingThis = editingModelRowId === p.id
                return <li key={p.id} className="provider-item">
                  <div className="provider-item-top">
                    <div className="provider-item-info">
                      <strong>
                        {p.authType === 'oauth'
                          ? <UserCheck size={13} style={{ verticalAlign: -2, marginRight: 5 }} />
                          : <Cpu size={13} style={{ verticalAlign: -2, marginRight: 5 }} />}
                        {p.name}
                        {isPrimary && <span className="provider-pill primary-pill">主服务</span>}
                        {p.authType === 'oauth' && <span className="provider-pill">账号登录</span>}
                      </strong>
                      <small>
                        型号：{p.model} · {p.authType === 'oauth' ? (p.accountHint || '已授权') : (p.locality === 'private' ? '私有服务' : '云端服务')}
                        {p.authType !== 'oauth' && p.keyHint ? ` · ${p.keyHint}` : ''}
                      </small>
                    </div>
                    {!state.providerLocked && (
                      <div className="provider-item-actions">
                        <button type="button" className="mini" onClick={() => startEditRowModel(p)}>
                          {isEditingThis ? '收起' : '换型号'}
                        </button>
                        {!isPrimary && (
                          <button type="button" className="mini" onClick={() => void handleSetPrimary(p.id)} title="设为默认首选 AI">
                            <Star size={12} />设为主服务
                          </button>
                        )}
                        {state.providers.length > 1 && (
                          <button type="button" className="mini danger" onClick={() => void handleRemoveProvider(p.id)}>
                            <Trash2 size={13} />删除
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                  {isEditingThis && !state.providerLocked && (
                    <div className="provider-inline-model">
                      <ModelPicker
                        compact
                        value={editingModelDraft}
                        onChange={setEditingModelDraft}
                        discoverModels={discoverModels}
                        providerId={p.id}
                        oauthProvider={p.oauthProvider ?? undefined}
                        baseUrl={p.baseUrl}
                        api={p.api}
                        autoFetchOnMount
                        placeholder="选择或输入新模型名称"
                      />
                      <button
                        type="button"
                        className="primary mini"
                        disabled={savingRowModel || !editingModelDraft.trim()}
                        onClick={() => void saveRowModel(p.id)}
                      >
                        <Check size={13} />{savingRowModel ? '保存中…' : '保存型号'}
                      </button>
                    </div>
                  )}
                </li>
              })}
            </ul>
            {!state.providerLocked && (
              <details style={{ marginTop: 12 }}>
                <summary style={{ cursor: 'pointer', fontSize: 13, color: 'var(--muted)' }}>添加备用或自定义 AI 服务（API Key）</summary>
                <form className="inline-form" style={{ marginTop: 10 }} onSubmit={e => void handleAddProvider(e)}>
                  <div className="inline-grid">
                    <input placeholder="服务名称（如 备用 AI）" value={pName} onChange={e => setPName(e.target.value)} />
                    <select value={pRole} onChange={e => setPRole(e.target.value as ProviderRole)}>
                      <option value="primary">主力 / 备用服务</option>
                      <option value="fast">轻量辅助任务</option>
                      <option value="vision">图片理解</option>
                    </select>
                  </div>
                  <div className="inline-grid">
                    <select value={pApi} onChange={e => setPApi(e.target.value as ProviderApi)}>
                      <option value="openai-completions">标准兼容接口</option>
                      <option value="anthropic-messages">Claude 兼容接口</option>
                    </select>
                    <select value={pLocality} onChange={e => setPLocality(e.target.value as 'auto' | ProviderLocality)}>
                      <option value="auto">数据范围：自动判断</option>
                      <option value="private">仅私有内网使用（不切公网）</option>
                      <option value="external">公网云服务</option>
                    </select>
                  </div>
                  <input type="url" required placeholder="服务地址（https://...）" value={pUrl} onChange={e => setPUrl(e.target.value)} />
                  <input type="password" required placeholder="访问密钥（加密保存）" value={pKey} onChange={e => setPKey(e.target.value)} />
                  <ModelPicker
                    compact
                    value={pModel}
                    onChange={setPModel}
                    discoverModels={discoverModels}
                    baseUrl={pUrl}
                    api={pApi}
                    apiKey={pKey}
                    placeholder="先填地址与密钥，点右侧「获取模型」或手填"
                  />
                  <div className="inline-grid">
                    <input type="number" min={0} max={999} value={pPriority} onChange={e => setPPriority(Number(e.target.value))} title="优先级（数字越小越优先）" placeholder="优先级（越小越优先）" />
                    <button type="submit" className="primary full-btn"><Plus size={15} />添加服务</button>
                  </div>
                </form>
              </details>
            )}
          </section>

          {!state.providerLocked && (
            <section className="card">
              <div className="card-head">
                <div>
                  <h3><UserCheck size={15} style={{ verticalAlign: -2, marginRight: 6 }} />账号直接登录</h3>
                  <p className="tab-hint">直接登录你的 Codex、Claude Code、GitHub Copilot 或 Kimi 订阅账号，登录凭证仅加密保存在你的服务器本地并自动续期。</p>
                </div>
              </div>
              <div style={{ marginTop: 12 }}>
                <OAuthLoginPanel
                  post={post}
                  listOAuthProviders={listOAuthProviders}
                  getOAuthFlow={getOAuthFlow}
                  applyProvider={applyProvider}
                />
              </div>
            </section>
          )}
        </>}

        {section === 'devices' && <section className="card">
          <div className="dialog-subtitle">
            <span>已连接设备 ({sessions.length})</span>
            <button type="button" className="mini" onClick={() => void handleIssueCode()}><Plus size={14} />添加新设备</button>
          </div>
          {newCode && <div className="code-banner">
            <small>10 分钟内有效，用完即失效（粘贴到新设备即可完成绑定）：</small>
            <code>{newCode.connectUrl}</code>
            <div className="code-actions">
              <small>或输入配对码：<code>{newCode.code}</code></small>
              <button type="button" className="mini" onClick={async () => {
                const ok = await copyTextSafe(newCode.connectUrl, rootRef.current)
                setCopied(ok ? 'ok' : 'fail')
              }}><Copy size={13} />{copied === 'ok' ? '已复制' : copied === 'fail' ? '复制失败' : '复制连接信息'}</button>
            </div>
          </div>}
          <ul className="device-list" style={{ maxHeight: 320 }}>
            {sessions.map(s => <li key={s.id}>
              <div>
                <strong>{s.deviceName}{s.current ? '（当前设备）' : ''}</strong>
                <small>{formatSessionKind(s.authType)} · 最近活跃 {new Date(s.lastSeenAt).toLocaleString('zh-CN')}</small>
              </div>
              {!s.current && <button type="button" className="mini danger" onClick={() => void handleRevokeSession(s.id)}>
                <Trash2 size={14} />移除
              </button>}
            </li>)}
          </ul>
          <div style={{ marginTop: 14 }}>
            <button className="logout" onClick={() => void post('/logout')}><LogOut size={16} />退出当前设备</button>
          </div>
        </section>}

        {section === 'extensions' && (
          <ConnectorsView post={post} listVaultAndMcp={listVaultAndMcp} getGitHubDeviceFlow={getGitHubDeviceFlow} embedded />
        )}

        {section === 'runtime' && <>
          <section className="card">
            <div className="card-head">
              <div>
                <h3><Globe size={15} style={{ verticalAlign: -2, marginRight: 6 }} />云端浏览器</h3>
                <p className="tab-hint">
                  {browserStatus?.configured
                    ? `${browserStatus.connected ? '运行中' : '已就绪'}${browserStatus.currentUrl && browserStatus.currentUrl !== 'about:blank' ? ` · 当前页面：${browserStatus.currentUrl}` : ''}`
                    : '当前服务器暂未开启云端浏览器。'}
                </p>
                <p className="tab-hint" style={{ marginTop: 6 }}>
                  使用建议：推荐使用独立的干净服务器部署 Dao，避免在同一浏览器中同时登录网银或核心管理后台。重要网站在任务结束后会自动退出并清理登录记录。
                </p>
              </div>
              {browserStatus?.configured && (
                <div style={{ display: 'flex', gap: 6 }}>
                  <button type="button" className="secondary" onClick={onOpenBrowser}>打开浏览器</button>
                  <button type="button" className="mini danger" onClick={() => void handleScrubBrowser()}>清空登录态</button>
                </div>
              )}
            </div>
            {scrubNotice && <p className="tab-hint" role="status" style={{ marginTop: 8 }}>{scrubNotice}</p>}
          </section>

          <section className="card">
            <h3><Monitor size={15} style={{ verticalAlign: -2, marginRight: 6 }} />电脑操作授权</h3>
            <p className="tab-hint">默认关闭。仅当你在桌面端菜单主动开启限时授权后，Dao 才可协助操作电脑界面；授权到期自动收回，也可随时一键停止。</p>
            <ul className="device-list" style={{ marginTop: 10 }}>
              {computerDevices.length === 0 ? <li><small>当前没有开启电脑操作授权的设备。</small></li> : computerDevices.map(dev => <li key={dev.id}>
                <div>
                  <strong>{dev.deviceName} · {dev.granted ? '已授权' : '已关闭'}</strong>
                  <small>{dev.granted && dev.expiresAt ? `授权至 ${new Date(dev.expiresAt).toLocaleTimeString('zh-CN')}` : '默认安全关闭'}</small>
                </div>
                {dev.granted && (
                  <button type="button" className="mini danger" onClick={() => void handleRevokeComputer(dev.id)}>立即停止</button>
                )}
              </li>)}
            </ul>
          </section>
        </>}
      </div>
    </div>
  </div>
}
