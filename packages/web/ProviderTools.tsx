import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, Copy, Cpu, ExternalLink, Loader2, RefreshCw, Sparkles, UserCheck, X } from 'lucide-react'
import type {
  DiscoveredModel,
  OAuthFlowState,
  OAuthProviderId,
  OAuthProviderSummary,
  ProviderApi,
  ProviderStatus,
} from '../shared/protocol.ts'
import type { DiscoverModels, GetOAuthFlow, ListOAuthProviders, Post } from './client.ts'

async function copyText(text: string): Promise<boolean> {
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
    document.body.appendChild(el)
    el.focus()
    el.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(el)
    return ok
  } catch {
    return false
  }
}

export function ModelPicker({
  id,
  value,
  onChange,
  discoverModels,
  baseUrl,
  api,
  apiKey,
  providerId,
  oauthProvider,
  useCurrentPrimary,
  placeholder = '输入或自动获取型号名称',
  autoFetchOnMount = false,
  compact = false,
}: {
  id?: string
  value: string
  onChange: (next: string) => void
  discoverModels: DiscoverModels
  baseUrl?: string
  api?: ProviderApi
  apiKey?: string
  providerId?: string
  oauthProvider?: OAuthProviderId
  useCurrentPrimary?: boolean
  placeholder?: string
  autoFetchOnMount?: boolean
  compact?: boolean
}) {
  const [models, setModels] = useState<DiscoveredModel[]>([])
  const [loading, setLoading] = useState(false)
  const [statusText, setStatusText] = useState('')
  const [errorText, setErrorText] = useState('')
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState('')
  const wrapRef = useRef<HTMLDivElement>(null)
  const autoFetchedRef = useRef(false)

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setOpen(false)
      }
    }
    document.addEventListener('mousedown', onDocClick)
    return () => document.removeEventListener('mousedown', onDocClick)
  }, [])

  // Reset fetched list when target endpoint/protocol changes significantly.
  useEffect(() => {
    setModels([])
    setStatusText('')
    setErrorText('')
    setOpen(false)
  }, [baseUrl, api, oauthProvider])

  const fetchList = useCallback(async (silent = false) => {
    if (loading) return
    setLoading(true)
    if (!silent) {
      setErrorText('')
      setStatusText('')
    }
    const res = await discoverModels({
      baseUrl: baseUrl?.trim() || undefined,
      api,
      apiKey: apiKey?.trim() || undefined,
      providerId,
      oauthProvider,
      useCurrentPrimary,
    })
    setLoading(false)
    if (!res.ok) {
      if (!silent) setErrorText(res.error)
      return
    }
    setModels(res.models)
    if (res.models.length === 0) {
      if (!silent) setStatusText('接口未返回模型，可手动输入型号')
    } else {
      setStatusText(`已获取 ${res.models.length} 个可用型号`)
      if (!silent) {
        setFilter('')
        setOpen(true)
      }
      if (!value.trim() && res.models[0]) {
        onChange(res.models[0].id)
      }
    }
  }, [loading, discoverModels, baseUrl, api, apiKey, providerId, oauthProvider, useCurrentPrimary, value, onChange])

  useEffect(() => {
    if (!autoFetchOnMount || autoFetchedRef.current) return
    autoFetchedRef.current = true
    void fetchList(true)
  }, [autoFetchOnMount, fetchList])

  const filteredModels = useMemo(() => {
    const q = filter.trim().toLowerCase()
    if (!q) return models
    return models.filter(m =>
      m.id.toLowerCase().includes(q) || (m.name && m.name.toLowerCase().includes(q)),
    )
  }, [models, filter])

  return <div className={`model-picker ${compact ? 'compact' : ''}`} ref={wrapRef}>
    <div className="token model-picker-bar">
      {!compact && <Cpu size={18} />}
      <input
        id={id}
        required
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        spellCheck={false}
        onFocus={() => {
          if (models.length > 0) setOpen(true)
        }}
        onKeyDown={e => {
          if (e.key === 'Escape') setOpen(false)
        }}
        onChange={e => {
          onChange(e.target.value)
          if (models.length > 0) {
            setFilter(e.target.value)
            setOpen(true)
          }
        }}
      />
      {models.length > 0 && (
        <button
          type="button"
          className="model-picker-toggle"
          onClick={() => { setFilter(''); setOpen(v => !v) }}
          aria-label={open ? '收起模型列表' : '展开模型列表'}
          title={open ? '收起模型列表' : '展开模型列表'}
        >
          <ChevronDown size={15} style={open ? { transform: 'rotate(180deg)', transition: 'transform .15s' } : { transition: 'transform .15s' }} />
        </button>
      )}
      <button
        type="button"
        className="mini model-fetch-btn"
        disabled={loading || (!oauthProvider && !providerId && !baseUrl?.trim())}
        onClick={() => void fetchList(false)}
        title="从当前服务自动拉取可用模型列表"
      >
        {loading ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />}
        {loading ? '获取中' : '获取模型'}
      </button>
    </div>

    {(statusText || errorText) && (
      <div className={`model-picker-hint ${errorText ? 'error' : ''}`}>
        {errorText || statusText}
      </div>
    )}

    {open && models.length > 0 && (
      <div className="model-dropdown" role="listbox" aria-label="可用模型列表">
        <div className="model-dropdown-search">
          <input
            type="text"
            value={filter}
            onChange={e => setFilter(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                e.preventDefault()
                setOpen(false)
              } else if (e.key === 'Enter') {
                e.preventDefault()
                if (filteredModels.length > 0) {
                  onChange(filteredModels[0]!.id)
                  setOpen(false)
                  setFilter('')
                }
              }
            }}
            placeholder={`筛选 ${models.length} 个型号（回车选首项）…`}
          />
          <button
            type="button"
            className="model-dropdown-close"
            onClick={() => setOpen(false)}
            aria-label="收起模型列表"
            title="收起"
          >
            <X size={14} />
          </button>
        </div>
        <div className="model-dropdown-list">
          {filteredModels.length === 0 ? (
            <div className="model-dropdown-empty">未匹配到型号，可直接手动输入任意型号名称</div>
          ) : filteredModels.slice(0, 120).map(item => (
            <button
              key={item.id}
              type="button"
              role="option"
              aria-selected={item.id === value}
              className={`model-dropdown-item ${item.id === value ? 'selected' : ''}`}
              onClick={() => {
                onChange(item.id)
                setOpen(false)
                setFilter('')
              }}
            >
              <span className="model-dropdown-main">
                <strong>{item.id}</strong>
                {item.name && item.name !== item.id && <small>{item.name}</small>}
              </span>
              <span className="model-dropdown-tags">
                {item.supportsImage && <span className="model-tag">识图</span>}
                {item.id === value && <Check size={14} />}
              </span>
            </button>
          ))}
        </div>
      </div>
    )}
  </div>
}

export function OAuthLoginPanel({
  post,
  listOAuthProviders,
  getOAuthFlow,
  applyProvider,
  makePrimaryDefault = false,
  onSuccess,
}: {
  post: Post
  listOAuthProviders: ListOAuthProviders
  getOAuthFlow: GetOAuthFlow
  applyProvider: (p: ProviderStatus) => void
  makePrimaryDefault?: boolean
  onSuccess?: () => void
}) {
  const [catalog, setCatalog] = useState<OAuthProviderSummary[]>([])
  const [loadingCatalog, setLoadingCatalog] = useState(true)
  const [activeFlow, setActiveFlow] = useState<OAuthFlowState | null>(null)
  const [startingProvider, setStartingProvider] = useState<OAuthProviderId | null>(null)
  const [methodOverrides, setMethodOverrides] = useState<Record<string, string>>({})
  const [manualInput, setManualInput] = useState('')
  const [submittingInput, setSubmittingInput] = useState(false)
  const [copiedCode, setCopiedCode] = useState(false)
  const [chosenModel, setChosenModel] = useState('')
  const [savingModel, setSavingModel] = useState(false)
  const appliedFlowIdRef = useRef<string | null>(null)

  useEffect(() => {
    let active = true
    void listOAuthProviders().then(list => {
      if (!active) return
      setCatalog(list)
      setLoadingCatalog(false)
    })
    return () => { active = false }
  }, [listOAuthProviders])

  // Poll server for device-code / exchange completion while a flow is in progress.
  useEffect(() => {
    if (!activeFlow) return
    if (activeFlow.status === 'completed' || activeFlow.status === 'failed' || activeFlow.status === 'cancelled') {
      if (activeFlow.status === 'completed' && appliedFlowIdRef.current !== activeFlow.flowId) {
        appliedFlowIdRef.current = activeFlow.flowId
        if (activeFlow.providerStatus) applyProvider(activeFlow.providerStatus)
        if (activeFlow.entry?.model) setChosenModel(activeFlow.entry.model)
      }
      return
    }
    let cancelled = false
    const timer = window.setInterval(() => {
      void getOAuthFlow(activeFlow.flowId).then(next => {
        if (cancelled || !next) return
        setActiveFlow(next)
      })
    }, 2000)
    return () => {
      cancelled = true
      clearInterval(timer)
    }
  }, [activeFlow, getOAuthFlow, applyProvider])

  async function startLogin(item: OAuthProviderSummary, overrideMethod?: string) {
    if (startingProvider) return
    setStartingProvider(item.id)
    setManualInput('')
    setCopiedCode(false)
    const method = overrideMethod || methodOverrides[item.id] || item.defaultMethod
    const res = await post<{ ok: true; flow: OAuthFlowState }>('/oauth/start', {
      oauthProvider: item.id,
      method,
      makePrimary: makePrimaryDefault,
    })
    setStartingProvider(null)
    if (res.status === 'ok') {
      setActiveFlow(res.data.flow)
    }
  }

  async function handleSubmitManual(e: React.FormEvent) {
    e.preventDefault()
    if (!activeFlow || !manualInput.trim() || submittingInput) return
    setSubmittingInput(true)
    const res = await post<{ ok: true; flow: OAuthFlowState }>(`/oauth/flows/${activeFlow.flowId}/input`, {
      value: manualInput.trim(),
    })
    setSubmittingInput(false)
    if (res.status === 'ok') {
      setActiveFlow(res.data.flow)
      if (res.data.flow.status === 'completed') {
        setManualInput('')
      }
    }
  }

  async function handleCancel() {
    if (!activeFlow) return
    const flowId = activeFlow.flowId
    setActiveFlow(null)
    setManualInput('')
    await post(`/oauth/flows/${flowId}/cancel`, {})
  }

  async function handleSwitchCompletedModel(nextModel: string) {
    setChosenModel(nextModel)
    if (!activeFlow?.entry?.id || !nextModel) return
    setSavingModel(true)
    const res = await post<{ ok: true; provider: ProviderStatus }>(
      `/providers/${encodeURIComponent(activeFlow.entry.id)}/model`,
      { model: nextModel },
    )
    setSavingModel(false)
    if (res.status === 'ok') {
      applyProvider(res.data.provider)
    }
  }

  if (loadingCatalog) {
    return <div className="oauth-loading"><Loader2 size={15} className="spin" />正在加载可用账号登录方式…</div>
  }

  const activeDef = activeFlow ? catalog.find(c => c.id === activeFlow.providerId) : null

  return <div className="oauth-panel">
    {!activeFlow ? (
      <div className="oauth-grid">
        {catalog.map(item => {
          const currentMethod = methodOverrides[item.id] || item.defaultMethod
          return <div key={item.id} className="oauth-card">
            <div className="oauth-card-head">
              <strong>{item.title}</strong>
              <span className="oauth-badge">{item.badge}</span>
            </div>
            <p className="oauth-card-sub">{item.subtitle}</p>
            {item.methods.length > 1 && (
              <div className="oauth-method-switch">
                {item.methods.map(m => (
                  <button
                    key={m.id}
                    type="button"
                    className={`oauth-method-pill ${currentMethod === m.id ? 'active' : ''}`}
                    onClick={() => setMethodOverrides(prev => ({ ...prev, [item.id]: m.id }))}
                    title={m.description}
                  >
                    {m.label}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              className="primary oauth-start-btn"
              disabled={startingProvider !== null}
              onClick={() => void startLogin(item)}
            >
              {startingProvider === item.id
                ? <><Loader2 size={15} className="spin" />正在连接授权服务…</>
                : <><UserCheck size={15} />去登录授权</>}
            </button>
          </div>
        })}
      </div>
    ) : (
      <div className="oauth-flow-box">
        <div className="oauth-flow-head">
          <div>
            <strong>{activeDef?.title || activeFlow.providerId}</strong>
            <small>{activeFlow.progressMessage || '按下方指引完成授权'}</small>
          </div>
          {activeFlow.status !== 'completed' && (
            <button type="button" className="mini" onClick={() => void handleCancel()}>
              <X size={14} />取消
            </button>
          )}
        </div>

        {activeFlow.status === 'completed' ? (
          <div className="oauth-success">
            <div className="oauth-success-line">
              <Check size={17} />
              <span>已成功连接 <strong>{activeFlow.entry?.name}</strong>（{activeFlow.entry?.accountHint || '已登录'}）</span>
            </div>
            {(activeFlow.models?.length ?? 0) > 0 && (
              <div className="oauth-model-choose">
                <label htmlFor="oauth-completed-model"><Sparkles size={14} />选择默认使用的型号</label>
                <select
                  id="oauth-completed-model"
                  value={chosenModel || activeFlow.entry?.model || ''}
                  disabled={savingModel}
                  onChange={e => void handleSwitchCompletedModel(e.target.value)}
                >
                  {activeFlow.models!.map(m => (
                    <option key={m.id} value={m.id}>
                      {m.name && m.name !== m.id ? `${m.id}（${m.name}）` : m.id}
                    </option>
                  ))}
                </select>
              </div>
            )}
            <div className="oauth-flow-actions">
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setActiveFlow(null)
                  onSuccess?.()
                }}
              >
                完成并开始使用
              </button>
            </div>
          </div>
        ) : activeFlow.status === 'failed' ? (
          <div className="oauth-error-box">
            <p>{activeFlow.error || '授权未能完成，请重试'}</p>
            <div className="oauth-flow-actions">
              {activeDef && activeDef.methods.length > 1 && (
                <button
                  type="button"
                  className="secondary"
                  onClick={() => {
                    const alt = activeDef.methods.find(m => m.id !== (methodOverrides[activeDef.id] || activeDef.defaultMethod))
                    if (alt) {
                      setMethodOverrides(prev => ({ ...prev, [activeDef.id]: alt.id }))
                      setActiveFlow(null)
                      void startLogin(activeDef, alt.id)
                    }
                  }}
                >
                  换另一种登录方式
                </button>
              )}
              <button type="button" className="primary" onClick={() => setActiveFlow(null)}>返回重试</button>
            </div>
          </div>
        ) : (
          <div className="oauth-steps">
            {activeFlow.userCode && (
              <div className="oauth-code-box">
                <small>第 1 步：复制下方一次性验证码</small>
                <div className="oauth-code-row">
                  <code>{activeFlow.userCode}</code>
                  <button
                    type="button"
                    className="secondary"
                    onClick={async () => {
                      const ok = await copyText(activeFlow.userCode!)
                      if (ok) {
                        setCopiedCode(true)
                        window.setTimeout(() => setCopiedCode(false), 2500)
                      }
                    }}
                  >
                    {copiedCode ? <><Check size={14} />已复制</> : <><Copy size={14} />复制验证码</>}
                  </button>
                </div>
              </div>
            )}

            {activeFlow.authUrl && (
              <div className="oauth-link-step">
                <small>{activeFlow.userCode ? '第 2 步：打开授权页输入上方验证码' : '第 1 步：在浏览器中打开授权页面登录'}</small>
                <div className="oauth-link-actions">
                  <a
                    className="oauth-open-link primary"
                    href={activeFlow.authUrl}
                    target="_blank"
                    rel="noreferrer noopener"
                  >
                    <ExternalLink size={15} />打开授权页面
                  </a>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => void copyText(activeFlow.authUrl!)}
                  >
                    <Copy size={14} />复制链接
                  </button>
                </div>
              </div>
            )}

            {activeFlow.status === 'waiting_input' ? (
              <form className="oauth-input-form" onSubmit={e => void handleSubmitManual(e)}>
                <small>第 2 步：完成登录后，将页面显示的授权码或跳转后的完整地址粘贴到下方</small>
                <div className="oauth-input-row">
                  <input
                    type="text"
                    required
                    autoFocus
                    spellCheck={false}
                    value={manualInput}
                    onChange={e => setManualInput(e.target.value)}
                    placeholder={activeFlow.promptPlaceholder || '粘贴授权码（code#state）或回调链接'}
                  />
                  <button type="submit" className="primary" disabled={submittingInput || !manualInput.trim()}>
                    {submittingInput ? '验证中…' : '提交授权'}
                  </button>
                </div>
              </form>
            ) : (
              <div className="oauth-waiting-line">
                <Loader2 size={15} className="spin" />
                <span>正在等待浏览器授权确认，完成后将自动保存…</span>
              </div>
            )}
          </div>
        )}
      </div>
    )}
  </div>
}
