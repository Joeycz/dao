import { useEffect, useState } from 'react'
import {
  Archive, Brain, Check, Clock, Copy, ExternalLink, GitBranch, Loader2, Pause, Play, Plug, Plus, RefreshCw, ShieldAlert, ShieldCheck, Sparkles, Trash2, Zap,
} from 'lucide-react'
import type {
  AccessLevel, ApprovalRule, CompactionRecord, ConnectorEntry, ConnectorTriggerEntry, GitHubDeviceFlowState, GitHubTriggerEventKind, LiveGrant, McpServerEntry, McpTransport, MemoryCategory, MemoryItem, ReflectionState, ScheduleEntry, ScheduleKind, ScheduleMisfirePolicy, SecretEntry,
} from '../shared/protocol.ts'
import type { Post } from './client.ts'

const MEMORY_CATEGORY_LABELS: Record<MemoryCategory, string> = {
  user: '偏好习惯',
  project: '常用事项',
  decision: '重要约定',
  archive: '历史摘要',
  general: '其他',
}

const ACCESS_LEVEL_LABELS: Record<AccessLevel, string> = {
  ask: '每次使用前问我',
  auto: '允许自动使用',
  never: '禁止自动使用',
}

const GRANT_KIND_LABELS: Record<LiveGrant['kind'], string> = {
  secret: '密码本',
  mcp: '外部扩展',
  computer: '电脑操作',
}

const GITHUB_TRIGGER_LABELS: Record<GitHubTriggerEventKind, string> = {
  issue_labeled: 'Issue 打标签',
  issue_opened: '新 Issue',
  pr_opened: '新 Pull Request',
  workflow_failed: 'CI 运行失败',
}

const WEEKDAY_NAMES: Record<string, string> = {
  '0': '周日',
  '1': '周一',
  '2': '周二',
  '3': '周三',
  '4': '周四',
  '5': '周五',
  '6': '周六',
  '7': '周日',
}

function pad2(n: number): string {
  return String(n).padStart(2, '0')
}

export function describeScheduleCadence(sc: ScheduleEntry): string {
  if (sc.kind === 'once') {
    return sc.runAt ? `单次 · ${formatShortLocal(sc.runAt)}` : '仅执行一次'
  }
  const parts = (sc.cronExpr || '').trim().split(/\s+/)
  if (parts.length !== 5) return '周期执行'
  const [min, hour, dom, mon, dow] = parts as [string, string, string, string, string]
  if (hour === '*' && dom === '*' && mon === '*' && dow === '*') {
    const step = min.match(/^\*\/(\d+)$/)
    if (step) return `每 ${step[1]} 分钟`
    if (min === '*') return '每分钟'
  }
  if (/^\d+$/.test(min) && dom === '*' && mon === '*' && dow === '*') {
    const stepH = hour.match(/^\*\/(\d+)$/)
    if (stepH) return `每 ${stepH[1]} 小时`
  }
  if (/^\d+$/.test(min) && /^\d+$/.test(hour) && mon === '*') {
    const hhmm = `${pad2(Number(hour))}:${pad2(Number(min))}`
    if (dom === '*' && dow === '*') return `每天 ${hhmm}`
    if (dom === '*' && dow === '1-5') return `工作日 ${hhmm}`
    if (dom === '*' && (dow === '0,6' || dow === '6,0' || dow === '6-7')) return `周末 ${hhmm}`
    if (dom === '*' && WEEKDAY_NAMES[dow]) return `每${WEEKDAY_NAMES[dow]} ${hhmm}`
    if (/^\d+$/.test(dom) && dow === '*') return `每月 ${dom} 日 ${hhmm}`
  }
  return '自定义周期'
}

function memoryHeading(m: MemoryItem): string {
  const firstLine = m.content.split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? ''
  return firstLine.length > 42 ? `${firstLine.slice(0, 42)}…` : (firstLine || '已保存的记忆')
}

const REFLECTION_STATUS_LABELS: Record<string, string> = {
  updated: '已提炼更新',
  skipped_no_signal: '运行平稳 · 无需更新',
  skipped_unconfigured: '未连接 AI 服务',
  failed: '本次未完成',
}

export function MemoryView({ post, listMemories, getReflection }: {
  post: Post
  listMemories: () => Promise<{ memories: MemoryItem[]; compactions: CompactionRecord[] }>
  getReflection?: () => Promise<ReflectionState | null>
}) {
  const [memories, setMemories] = useState<MemoryItem[]>([])
  const [compactions, setCompactions] = useState<CompactionRecord[]>([])
  const [reflection, setReflection] = useState<ReflectionState | null>(null)
  const [reflectBusy, setReflectBusy] = useState(false)
  const [reflectTime, setReflectTime] = useState('23:30')
  const [filter, setFilter] = useState<MemoryCategory | 'all'>('all')
  const [cat, setCat] = useState<MemoryCategory>('user')
  const [content, setContent] = useState('')

  async function load() {
    const [data, refState] = await Promise.all([
      listMemories(),
      getReflection ? getReflection() : Promise.resolve(null),
    ])
    setMemories(data.memories)
    setCompactions(data.compactions)
    if (refState) {
      setReflection(refState)
      setReflectTime(`${pad2(refState.config.hour)}:${pad2(refState.config.minute)}`)
    }
  }

  useEffect(() => { void load() }, [])

  async function handleToggleReflection() {
    if (!reflection || reflectBusy) return
    setReflectBusy(true)
    const res = await post('/reflection/config', { enabled: !reflection.config.enabled })
    if (res.status === 'ok') await load()
    setReflectBusy(false)
  }

  async function handleReflectionTimeChange(nextVal: string) {
    setReflectTime(nextVal)
    const [hRaw, mRaw] = nextVal.split(':')
    const hour = Math.max(0, Math.min(23, Number(hRaw) || 0))
    const minute = Math.max(0, Math.min(59, Number(mRaw) || 0))
    await post('/reflection/config', { hour, minute })
    await load()
  }

  async function handleRunReflection() {
    if (reflectBusy) return
    setReflectBusy(true)
    await post('/reflection/run', { force: true })
    await load()
    setReflectBusy(false)
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!content.trim()) return
    const autoSlug = `note-${Date.now().toString(36)}`
    const res = await post('/memories', { slug: autoSlug, category: cat, content: content.trim() })
    if (res.status === 'ok') {
      setContent('')
      await load()
    }
  }

  async function handleForget(targetSlug: string) {
    const res = await post(`/memories/${encodeURIComponent(targetSlug)}/forget`)
    if (res.status === 'ok') await load()
  }

  const shown = filter === 'all' ? memories : memories.filter(m => m.category === filter)

  return <div className="workspace-page">
    <div className="workspace-head">
      <div>
        <h2><Brain size={20} style={{ verticalAlign: -3, marginRight: 7 }} />长期记忆</h2>
        <p>Dao 跨对话记住的你的偏好、常用信息和重要约定，随时可以查看或删除。</p>
      </div>
    </div>

    <div className="workspace-grid">
      <section className="card">
        <div className="card-head">
          <h3>已记住的内容 ({shown.length})</h3>
          <select className="provider-select" value={filter} onChange={e => setFilter(e.target.value as MemoryCategory | 'all')}>
            <option value="all">全部分类</option>
            <option value="user">偏好习惯</option>
            <option value="project">常用事项</option>
            <option value="decision">重要约定</option>
            <option value="archive">历史摘要</option>
            <option value="general">其他</option>
          </select>
        </div>
        <ul className="device-list" style={{ maxHeight: 380 }}>
          {shown.length === 0 && <li><small>还没有记住任何内容。可以在对话里直接让 Dao 记住，或在右侧手动添加。</small></li>}
          {shown.map(m => <li key={m.slug}>
            <div>
              <strong>{MEMORY_CATEGORY_LABELS[m.category] ?? '其他'} · {memoryHeading(m)}</strong>
              <small>{m.content}</small>
            </div>
            <button type="button" className="mini danger" onClick={() => void handleForget(m.slug)}>
              <Trash2 size={13} />删除
            </button>
          </li>)}
        </ul>
      </section>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <section className="card">
          <h3>手动让 Dao 记住</h3>
          <form className="inline-form" style={{ borderTop: 0, paddingTop: 4 }} onSubmit={e => void handleSave(e)}>
            <select value={cat} onChange={e => setCat(e.target.value as MemoryCategory)}>
              <option value="user">偏好习惯</option>
              <option value="project">常用事项</option>
              <option value="decision">重要约定</option>
              <option value="general">其他</option>
            </select>
            <textarea rows={4} required placeholder="写下希望 Dao 一直记住的偏好、习惯或要求…" value={content} onChange={e => setContent(e.target.value)} />
            <button type="submit" className="primary full-btn"><Plus size={15} />记住这条信息</button>
          </form>
        </section>

        {reflection && (
          <section className="card">
            <div className="card-head">
              <h3><Sparkles size={15} style={{ verticalAlign: -2, marginRight: 6 }} />每日自省与经验沉淀</h3>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <button
                  type="button"
                  className="mini"
                  disabled={reflectBusy}
                  onClick={() => void handleToggleReflection()}
                >
                  {reflection.config.enabled ? <><Pause size={12} />暂停</> : <><Play size={12} />开启</>}
                </button>
                <button
                  type="button"
                  className="mini primary"
                  disabled={reflectBusy || reflection.running}
                  onClick={() => void handleRunReflection()}
                >
                  {reflectBusy || reflection.running ? <><Loader2 size={12} className="spin" />复盘中…</> : <><RefreshCw size={12} />立即自省</>}
                </button>
              </div>
            </div>
            <p className="tab-hint" style={{ marginTop: 4 }}>
              每天定时复盘近 24 小时失败、高步数与同类任务快慢对照，覆写精炼通用执行纪律，并按领域沉淀可检索经验（自动排除偶发网络限流，{reflection.config.staleDays} 天无更新自动清理）。
            </p>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 8, flexWrap: 'wrap', fontSize: 12.5, color: 'var(--muted)' }}>
              <span>状态：<strong style={{ color: 'var(--ink)' }}>{reflection.config.enabled ? '已开启' : '已暂停'}</strong></span>
              <label style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                每日复盘时间
                <input
                  type="time"
                  value={reflectTime}
                  disabled={reflectBusy}
                  onChange={e => void handleReflectionTimeChange(e.target.value)}
                  style={{ border: '1px solid var(--line)', borderRadius: 6, padding: '2px 6px', fontSize: 12.5, background: 'var(--paper)', color: 'var(--ink)' }}
                />
              </label>
            </div>
            {reflection.lastRun && (
              <div style={{ marginTop: 10, padding: '9px 11px', borderRadius: 10, background: 'var(--paper)', border: '1px solid var(--line)', fontSize: 12.5, lineHeight: 1.55 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                  <strong>上次复盘：{REFLECTION_STATUS_LABELS[reflection.lastRun.status] ?? reflection.lastRun.status}</strong>
                  <span style={{ color: 'var(--muted)' }}>
                    {formatShortLocal(reflection.lastRun.ranAt)} · 样本 {reflection.lastRun.analyzedJobs}（异常/对照 {reflection.lastRun.outlierCount}）
                  </span>
                </div>
                <p style={{ marginTop: 4, color: 'var(--ink)' }}>{reflection.lastRun.summary}</p>
                {reflection.lastRun.error && (
                  <p style={{ marginTop: 3, color: 'var(--warning)' }}>{reflection.lastRun.error}</p>
                )}
                {reflection.lastRun.digestPreview && (
                  <details style={{ marginTop: 6 }}>
                    <summary style={{ fontSize: 12, color: 'var(--primary)' }}>查看当日体检摘要</summary>
                    <pre style={{ marginTop: 6, fontSize: 11.5, maxHeight: 180, whiteSpace: 'pre-wrap' }}>{reflection.lastRun.digestPreview}</pre>
                  </details>
                )}
              </div>
            )}
            {(reflection.generalPlaybook || reflection.domainPlaybooks.length > 0) && (
              <ul className="device-list" style={{ marginTop: 10, maxHeight: 200 }}>
                {reflection.generalPlaybook && (
                  <li>
                    <div>
                      <strong>通用执行纪律（常驻核心）</strong>
                      <small>{reflection.generalPlaybook.content}</small>
                    </div>
                    <button type="button" className="mini danger" onClick={() => void handleForget(reflection.generalPlaybook!.slug)}>
                      <Trash2 size={13} />清除
                    </button>
                  </li>
                )}
                {reflection.domainPlaybooks.map(dp => (
                  <li key={dp.slug}>
                    <div>
                      <strong>领域经验 · {dp.slug.replace(/^playbook-/, '')}</strong>
                      <small>{dp.content}</small>
                    </div>
                    <button type="button" className="mini danger" onClick={() => void handleForget(dp.slug)}>
                      <Trash2 size={13} />删除
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}

        {compactions.length > 0 && (
          <section className="card">
            <h3><Archive size={15} style={{ verticalAlign: -2, marginRight: 6 }} />较早对话摘要 ({compactions.length})</h3>
            <ul className="device-list" style={{ maxHeight: 200 }}>
              {compactions.map(c => <li key={c.id}>
                <div>
                  <strong>{formatShortLocal(c.createdAt)} 的对话摘要</strong>
                  <small>{c.summary.slice(0, 140)}{c.summary.length > 140 ? '…' : ''}</small>
                </div>
              </li>)}
            </ul>
          </section>
        )}
      </div>
    </div>
  </div>
}

export function ConnectorsView({ post, listVaultAndMcp, getGitHubDeviceFlow, embedded }: {
  post: Post
  listVaultAndMcp: () => Promise<{
    secrets: SecretEntry[]
    grants: LiveGrant[]
    approvalRules?: ApprovalRule[]
    servers: McpServerEntry[]
    connectors?: ConnectorEntry[]
    triggers?: ConnectorTriggerEntry[]
    defaultGitHubApp?: { slug: string; clientId: string; isDefault: boolean } | null
  }>
  getGitHubDeviceFlow?: (flowId: string) => Promise<GitHubDeviceFlowState | null>
  embedded?: boolean
}) {
  const [secretsList, setSecretsList] = useState<SecretEntry[]>([])
  const [grants, setGrants] = useState<LiveGrant[]>([])
  const [approvalRules, setApprovalRules] = useState<ApprovalRule[]>([])
  const [servers, setServers] = useState<McpServerEntry[]>([])
  const [connectorsList, setConnectorsList] = useState<ConnectorEntry[]>([])
  const [triggersList, setTriggersList] = useState<ConnectorTriggerEntry[]>([])
  const [defaultGitHubApp, setDefaultGitHubApp] = useState<{ slug: string; clientId: string; isDefault: boolean } | null>(null)

  // GitHub connector state (1-click Device Flow primary, PAT collapsed in Advanced)
  const [ghToken, setGhToken] = useState('')
  const [ghAppSlug, setGhAppSlug] = useState('')
  const [ghAppClientId, setGhAppClientId] = useState('')
  const [ghReadLevel, setGhReadLevel] = useState<AccessLevel>('auto')
  const [ghWriteLevel, setGhWriteLevel] = useState<AccessLevel>('ask')
  const [ghAllowedRepos, setGhAllowedRepos] = useState('')
  const [ghBusy, setGhBusy] = useState(false)
  const [ghNotice, setGhNotice] = useState('')
  const [ghFlow, setGhFlow] = useState<GitHubDeviceFlowState | null>(null)
  const [ghCopied, setGhCopied] = useState(false)
  const [ghInstalledCount, setGhInstalledCount] = useState<number | null>(null)

  // GitHub event trigger form state
  const [trName, setTrName] = useState('')
  const [trRepo, setTrRepo] = useState('')
  const [trKind, setTrKind] = useState<GitHubTriggerEventKind>('issue_labeled')
  const [trLabel, setTrLabel] = useState('dao-fix')
  const [trBranch, setTrBranch] = useState('')
  const [trWorkflow, setTrWorkflow] = useState('')
  const [trIntervalSec, setTrIntervalSec] = useState(300)
  const [trPrompt, setTrPrompt] = useState('')
  const [trBusy, setTrBusy] = useState(false)
  const [trNotices, setTrNotices] = useState<Record<string, string>>({})

  const [sName, setSName] = useState('')
  const [sLevel, setSLevel] = useState<AccessLevel>('ask')
  const [sValue, setSValue] = useState('')
  const [sDesc, setSDesc] = useState('')
  const [mcpName, setMcpName] = useState('')
  const [mcpTransport, setMcpTransport] = useState<McpTransport>('http')
  const [mcpEndpoint, setMcpEndpoint] = useState('')
  const [mcpArgs, setMcpArgs] = useState('')
  const [mcpLevel, setMcpLevel] = useState<AccessLevel>('ask')

  const ghConnector = connectorsList.find(c => c.kind === 'github') ?? null
  const hasSavedAppIdentity = Boolean(
    defaultGitHubApp || (ghConnector?.config.appSlug && ghConnector?.config.appClientId),
  )
  const hasAppIdentity = Boolean(
    hasSavedAppIdentity || (ghAppSlug.trim() && ghAppClientId.trim()),
  )

  async function load() {
    const data = await listVaultAndMcp()
    setSecretsList(data.secrets)
    setGrants(data.grants)
    setApprovalRules(data.approvalRules ?? [])
    setServers(data.servers)
    const nextConns = data.connectors ?? []
    setConnectorsList(nextConns)
    setTriggersList(data.triggers ?? [])
    setDefaultGitHubApp(data.defaultGitHubApp ?? null)
    const gh = nextConns.find(c => c.kind === 'github')
    if (gh) {
      setGhReadLevel(gh.readLevel)
      setGhWriteLevel(gh.writeLevel)
      setGhAllowedRepos((gh.config.allowedRepos ?? []).join(', '))
      if (gh.config.appSlug) setGhAppSlug(prev => prev || gh.config.appSlug || '')
      if (gh.config.appClientId) setGhAppClientId(prev => prev || gh.config.appClientId || '')
    }
  }

  useEffect(() => { void load() }, [])

  // Poll active GitHub Device Flow until completed/failed/cancelled
  useEffect(() => {
    if (!ghFlow || !getGitHubDeviceFlow) return
    if (ghFlow.status !== 'starting' && ghFlow.status !== 'waiting_auth') return
    let stopped = false
    const timer = window.setInterval(async () => {
      if (stopped) return
      const next = await getGitHubDeviceFlow(ghFlow.flowId)
      if (!next || stopped) return
      setGhFlow(next)
      if (next.status === 'completed') {
        window.clearInterval(timer)
        if (typeof next.installedReposCount === 'number') setGhInstalledCount(next.installedReposCount)
        setGhNotice(next.progressMessage || `已连接 @${next.accountLogin || 'GitHub'}`)
        void load()
      } else if (next.status === 'failed' || next.status === 'cancelled') {
        window.clearInterval(timer)
      }
    }, 2000)
    return () => {
      stopped = true
      window.clearInterval(timer)
    }
  }, [ghFlow?.flowId, ghFlow?.status, getGitHubDeviceFlow])

  async function handleStartGitHubDeviceFlow(e?: React.FormEvent) {
    e?.preventDefault()
    if (ghBusy) return
    setGhBusy(true)
    setGhNotice('')
    setGhCopied(false)
    const allowedRepos = ghAllowedRepos.split(/[\n,;]+/).map(s => s.trim()).filter(Boolean)
    const res = await post<{ ok: boolean; flow?: GitHubDeviceFlowState }>('/connectors/github/device/start', {
      connectorId: ghConnector?.id || 'github',
      ...(ghAppSlug.trim() ? { appSlug: ghAppSlug.trim() } : {}),
      ...(ghAppClientId.trim() ? { appClientId: ghAppClientId.trim() } : {}),
      readLevel: ghReadLevel,
      writeLevel: ghWriteLevel,
      ...(allowedRepos.length ? { allowedRepos } : {}),
    })
    setGhBusy(false)
    if (res.status === 'ok' && res.data.flow) {
      setGhFlow(res.data.flow)
    } else if (res.status === 'failed') {
      setGhNotice('启动设备码登录失败，请检查 GitHub App slug 与 Client ID（需开启 Device Flow）')
    }
  }

  async function handleCancelDeviceFlow() {
    if (!ghFlow) return
    await post(`/connectors/github/device/${encodeURIComponent(ghFlow.flowId)}/cancel`)
    setGhFlow(null)
  }

  async function handleSaveGitHubPolicies(e: React.FormEvent) {
    e.preventDefault()
    if (!ghConnector && !ghToken.trim()) return
    setGhBusy(true)
    setGhNotice('')
    const allowedRepos = ghAllowedRepos.split(/[\n,;]+/).map(s => s.trim()).filter(Boolean)
    const res = await post<{ ok: boolean; connector?: ConnectorEntry }>('/connectors', {
      id: ghConnector?.id || 'github',
      kind: 'github',
      name: 'GitHub',
      readLevel: ghReadLevel,
      writeLevel: ghWriteLevel,
      ...(ghToken.trim() ? { token: ghToken.trim() } : {}),
      config: {
        allowedRepos,
        ...(ghAppSlug.trim() ? { appSlug: ghAppSlug.trim() } : {}),
        ...(ghAppClientId.trim() ? { appClientId: ghAppClientId.trim() } : {}),
      },
      verify: true,
    })
    setGhBusy(false)
    if (res.status === 'ok') {
      setGhToken('')
      const c = res.data.connector
      setGhNotice(c?.lastStatus === 'ok'
        ? `已保存并验证（@${c.accountLogin || 'ok'}）`
        : `已保存，但验证失败：${c?.lastError || '请检查凭据或重新登录'}`)
      await load()
    } else if (res.status === 'failed') {
      setGhNotice('保存失败，请检查格式或仓库名称')
    }
  }

  async function handleTestGitHub() {
    if (!ghConnector || ghBusy) return
    setGhBusy(true)
    setGhNotice('')
    const res = await post<{ ok: boolean; connector?: ConnectorEntry; error?: string | null }>(`/connectors/${encodeURIComponent(ghConnector.id)}/test`)
    setGhBusy(false)
    if (res.status === 'ok') {
      if (typeof res.data.connector?.installedReposCount === 'number') {
        setGhInstalledCount(res.data.connector.installedReposCount)
      }
      setGhNotice(res.data.ok
        ? `连接正常（@${res.data.connector?.accountLogin || 'ok'}${typeof res.data.connector?.installedReposCount === 'number' ? ` · 已授权 ${res.data.connector.installedReposCount} 个仓库` : ''}）`
        : `验证失败：${res.data.error || '登录已过期，请重新连接'}`)
      await load()
    }
  }

  async function handleAddTrigger(e: React.FormEvent) {
    e.preventDefault()
    if (!ghConnector || !trName.trim() || !trRepo.trim() || !trPrompt.trim()) return
    setTrBusy(true)
    const filter: Record<string, string> = {}
    if ((trKind === 'issue_labeled' || trKind === 'issue_opened') && trLabel.trim()) filter.label = trLabel.trim()
    if ((trKind === 'pr_opened' || trKind === 'workflow_failed') && trBranch.trim()) filter.branch = trBranch.trim()
    if (trKind === 'workflow_failed' && trWorkflow.trim()) filter.workflowName = trWorkflow.trim()
    const res = await post('/triggers', {
      connectorId: ghConnector.id,
      name: trName.trim(),
      eventKind: trKind,
      repo: trRepo.trim(),
      filter,
      pollIntervalSec: trIntervalSec,
      prompt: trPrompt.trim(),
    })
    setTrBusy(false)
    if (res.status === 'ok') {
      setTrName('')
      setTrPrompt('')
      await load()
    }
  }

  async function handlePollTrigger(id: string) {
    setTrNotices(prev => ({ ...prev, [id]: '检测中…' }))
    const res = await post<{ ok: boolean; outcome?: { message: string } }>(`/triggers/${encodeURIComponent(id)}/poll`)
    if (res.status === 'ok') {
      setTrNotices(prev => ({ ...prev, [id]: res.data.outcome?.message || '检测完成' }))
      await load()
    } else if (res.status === 'failed') {
      setTrNotices(prev => ({ ...prev, [id]: '检测失败' }))
    }
  }

  async function handleAddSecret(e: React.FormEvent) {
    e.preventDefault()
    if (!sName.trim() || !sValue.trim()) return
    const res = await post('/secrets', { name: sName.trim(), level: sLevel, value: sValue, description: sDesc.trim() })
    if (res.status === 'ok') {
      setSName('')
      setSValue('')
      setSDesc('')
      await load()
    }
  }

  async function handleAddMcp(e: React.FormEvent) {
    e.preventDefault()
    if (!mcpName.trim() || !mcpEndpoint.trim()) return
    const payload = mcpTransport === 'stdio'
      ? { name: mcpName.trim(), transport: 'stdio', command: mcpEndpoint.trim(), args: mcpArgs.trim() ? mcpArgs.trim().split(/\s+/) : [], level: mcpLevel }
      : { name: mcpName.trim(), transport: 'http', url: mcpEndpoint.trim(), level: mcpLevel }
    const res = await post('/mcp', payload)
    if (res.status === 'ok') {
      setMcpName('')
      setMcpEndpoint('')
      setMcpArgs('')
      await load()
    }
  }

  const content = <>
    <section className="card" style={{ marginBottom: embedded ? 0 : 14 }}>
      <div className="card-head">
        <div>
          <h3><GitBranch size={15} style={{ verticalAlign: -2, marginRight: 6 }} />GitHub 连接器</h3>
          <p className="tab-hint">
            {ghConnector
              ? `${ghConnector.enabled ? (ghConnector.lastStatus === 'ok' ? `已连接 @${ghConnector.accountLogin || 'GitHub'}` : '连接异常') : '已停用'} · ${ghConnector.authMode === 'github_app' ? 'GitHub App 自动续期' : `PAT · ${ghConnector.keyHint}`}${ghInstalledCount !== null ? ` · 已授权 ${ghInstalledCount} 个仓库` : ''}${ghConnector.config.allowedRepos?.length ? ` · 白名单 ${ghConnector.config.allowedRepos.length} 个仓库` : ''}`
              : '一键通过 GitHub 设备授权码登录，无需手动复制粘贴令牌；登录后直接在 GitHub 页面勾选允许 Dao 访问的仓库，支持读写 Issue/PR/CI 及安全拉取代码提 PR。'}
          </p>
          {ghConnector?.lastError && (
            <p className="tab-hint" style={{ color: 'var(--danger, #b54708)', marginTop: 4 }}>{ghConnector.lastError}</p>
          )}
        </div>
        {ghConnector && (
          <div style={{ display: 'flex', gap: 6, flexShrink: 0 }}>
            <button type="button" className="mini" disabled={ghBusy} onClick={() => void handleTestGitHub()}>
              <RefreshCw size={12} />测试
            </button>
            <button
              type="button"
              className="mini"
              disabled={ghBusy}
              onClick={async () => { await post(`/connectors/${encodeURIComponent(ghConnector.id)}/toggle`, { enabled: !ghConnector.enabled }); await load() }}
            >
              {ghConnector.enabled ? '停用' : '启用'}
            </button>
            <button
              type="button"
              className="mini danger"
              disabled={ghBusy}
              onClick={async () => { await post(`/connectors/${encodeURIComponent(ghConnector.id)}/delete`); setGhNotice(''); setGhFlow(null); setGhInstalledCount(null); await load() }}
              title="断开 GitHub 连接"
            >
              <Trash2 size={12} />
            </button>
          </div>
        )}
      </div>

      {/* Primary 1-click Device Flow panel */}
      {ghFlow && (ghFlow.status === 'starting' || ghFlow.status === 'waiting_auth') && (
        <div className="gh-device-box">
          <div className="gh-device-head">
            <Loader2 size={15} className="spin" />
            <strong>等待 GitHub 授权确认</strong>
          </div>
          {ghFlow.userCode && (
            <div className="gh-device-code-row">
              <code className="gh-device-code">{ghFlow.userCode}</code>
              <button
                type="button"
                className="mini"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(ghFlow.userCode || '')
                    setGhCopied(true)
                    window.setTimeout(() => setGhCopied(false), 1800)
                  } catch { /* ignore */ }
                }}
              >
                {ghCopied ? <><Check size={12} />已复制</> : <><Copy size={12} />复制授权码</>}
              </button>
              {ghFlow.verificationUri && (
                <a
                  href={ghFlow.verificationUri}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="mini primary-link"
                >
                  打开 GitHub 输入 <ExternalLink size={12} />
                </a>
              )}
            </div>
          )}
          <small className="tab-hint">{ghFlow.progressMessage}</small>
          <div style={{ marginTop: 8 }}>
            <button type="button" className="mini" onClick={() => void handleCancelDeviceFlow()}>取消登录</button>
          </div>
        </div>
      )}

      {ghFlow && ghFlow.status === 'completed' && ghFlow.installUrl && (
        <div className="gh-device-box done">
          <div className="gh-device-head">
            <Check size={15} />
            <strong>{ghFlow.progressMessage || `已连接 @${ghFlow.accountLogin}`}</strong>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
            <a href={ghFlow.installUrl} target="_blank" rel="noreferrer noopener" className="mini primary-link">
              去 GitHub 选择授权仓库 <ExternalLink size={12} />
            </a>
            <button type="button" className="mini" onClick={() => setGhFlow(null)}>知道了</button>
          </div>
        </div>
      )}

      {ghFlow && (ghFlow.status === 'failed' || ghFlow.status === 'cancelled') && (
        <p className="tab-hint" style={{ color: 'var(--danger, #b54708)', marginTop: 8 }}>
          {ghFlow.error || ghFlow.progressMessage}
        </p>
      )}

      {!ghConnector && (!ghFlow || ghFlow.status === 'failed' || ghFlow.status === 'cancelled') && (
        hasSavedAppIdentity ? (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginTop: 12, flexWrap: 'wrap' }}>
            <button type="button" className="primary" disabled={ghBusy} onClick={() => void handleStartGitHubDeviceFlow()}>
              <GitBranch size={14} />{ghBusy ? '正在获取授权码…' : '连接 GitHub'}
            </button>
            <small className="tab-hint">
              使用 GitHub App（{defaultGitHubApp?.slug}）设备码登录 · 8 小时自动续期
            </small>
            {ghNotice && <small className="tab-hint" role="status">{ghNotice}</small>}
          </div>
        ) : (
          <form className="inline-form" style={{ marginTop: 10 }} onSubmit={e => void handleStartGitHubDeviceFlow(e)}>
            <p className="tab-hint">
              首次使用需填写一次你的 GitHub App 公开标识（无需 Secret、回调地址或 Webhook）：
              {' '}
              <a href="https://github.com/settings/apps/new" target="_blank" rel="noreferrer noopener">
                前往 GitHub 创建 App <ExternalLink size={11} style={{ verticalAlign: -1 }} />
              </a>
              （勾选 Enable Device Flow + Expire user authorization tokens + Contents/Issues/PRs/Actions 读写）。
            </p>
            <div className="inline-grid">
              <input required placeholder="App slug（如 dao-agents）" value={ghAppSlug} onChange={e => setGhAppSlug(e.target.value)} />
              <input required placeholder="Client ID（Iv23...，20位）" value={ghAppClientId} onChange={e => setGhAppClientId(e.target.value)} />
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <button type="submit" className="primary" disabled={ghBusy}>
                <GitBranch size={14} />{ghBusy ? '正在获取授权码…' : '连接 GitHub'}
              </button>
              {ghNotice && <small className="tab-hint" role="status">{ghNotice}</small>}
            </div>
          </form>
        )
      )}

      {ghConnector && (
        <div style={{ marginTop: 12, display: 'grid', gap: 10 }}>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            {ghConnector.authMode === 'github_app' && (ghConnector.installUrl || ghConnector.manageInstallationsUrl) && (
              <a
                href={ghConnector.installUrl || ghConnector.manageInstallationsUrl || 'https://github.com/settings/installations'}
                target="_blank"
                rel="noreferrer noopener"
                className="mini primary-link"
              >
                在 GitHub 管理授权仓库 <ExternalLink size={12} />
              </a>
            )}
            {hasAppIdentity && (
              <button type="button" className="mini" disabled={ghBusy} onClick={() => void handleStartGitHubDeviceFlow()}>
                重新登录 GitHub
              </button>
            )}
            {ghNotice && <small className="tab-hint" role="status">{ghNotice}</small>}
          </div>

          <form className="inline-form" style={{ borderTop: '1px solid var(--line)', paddingTop: 10 }} onSubmit={e => void handleSaveGitHubPolicies(e)}>
            <div className="inline-grid">
              <label className="connector-field">
                <span>只读权限（查询 / 克隆）</span>
                <select value={ghReadLevel} onChange={e => setGhReadLevel(e.target.value as AccessLevel)}>
                  <option value="auto">允许自动（推荐）</option>
                  <option value="ask">每次问我</option>
                  <option value="never">禁止</option>
                </select>
              </label>
              <label className="connector-field">
                <span>写入权限（PR / 评论 / 推送）</span>
                <select value={ghWriteLevel} onChange={e => setGhWriteLevel(e.target.value as AccessLevel)}>
                  <option value="ask">每次确认（推荐）</option>
                  <option value="auto">允许自动（合并/主干仍需确认）</option>
                  <option value="never">禁止写入</option>
                </select>
              </label>
            </div>
            <div>
              <button type="submit" className="secondary" disabled={ghBusy}>保存权限设置</button>
            </div>
          </form>
        </div>
      )}

      <details style={{ marginTop: 10, fontSize: 12.5, color: 'var(--muted)' }}>
        <summary style={{ cursor: 'pointer' }}>高级选项（自定义 GitHub App / 仓库白名单 / 手动 PAT 兜底）</summary>
        <form className="inline-form" style={{ borderTop: 0, paddingTop: 8 }} onSubmit={e => void handleSaveGitHubPolicies(e)}>
          <div className="inline-grid">
            <input placeholder="自定义 GitHub App slug（可选，如 dao-agents）" value={ghAppSlug} onChange={e => setGhAppSlug(e.target.value)} />
            <input placeholder="自定义 Client ID（Iv23...，可选）" value={ghAppClientId} onChange={e => setGhAppClientId(e.target.value)} />
          </div>
          <input
            placeholder="额外仓库白名单（可选，逗号分隔，如 Joeycz/dao, Joeycz/zhi）"
            value={ghAllowedRepos}
            onChange={e => setGhAllowedRepos(e.target.value)}
          />
          <input
            type="password"
            placeholder="手动粘贴 Fine-grained PAT（仅不使用设备码登录时填写）"
            value={ghToken}
            onChange={e => setGhToken(e.target.value)}
          />
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            {ghAppSlug.trim() && ghAppClientId.trim() && (
              <button type="button" className="primary" disabled={ghBusy} onClick={() => void handleStartGitHubDeviceFlow()}>
                用此 App 设备码登录
              </button>
            )}
            <button type="submit" className="secondary" disabled={ghBusy || (!ghConnector && !ghToken.trim())}>
              保存高级配置
            </button>
          </div>
        </form>
      </details>
    </section>

    {ghConnector && (
      <section className="card" style={{ marginBottom: embedded ? 0 : 14 }}>
        <div className="card-head">
          <div>
            <h3><Zap size={15} style={{ verticalAlign: -2, marginRight: 6 }} />GitHub 事件触发器 ({triggersList.length})</h3>
            <p className="tab-hint">后台按 ETag 条件轮询（无变化 0 Token、不耗 GitHub 额度），捕获新事件时自动在后台唤醒 Dao 执行。</p>
          </div>
          <button type="button" className="mini" onClick={() => void load()} title="刷新"><RefreshCw size={12} />刷新</button>
        </div>
        <ul className="device-list" style={{ maxHeight: 280, marginTop: 8 }}>
          {triggersList.length === 0 && <li><small>暂无事件触发器，可在下方添加（例如监控 `dao-fix` 标签或 CI 失败）。</small></li>}
          {triggersList.map(tr => {
            const filterParts = [
              tr.filter.label ? `标签: ${tr.filter.label}` : '',
              tr.filter.branch ? `分支: ${tr.filter.branch}` : '',
              tr.filter.workflowName ? `工作流: ${tr.filter.workflowName}` : '',
            ].filter(Boolean).join(' · ')
            return <li key={tr.id} style={{ alignItems: 'flex-start' }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <strong>
                  {tr.name} · <span style={{ fontWeight: 500 }}>{tr.repo}</span>
                </strong>
                <small style={{ display: 'block', marginTop: 2 }}>
                  {GITHUB_TRIGGER_LABELS[tr.eventKind] ?? tr.eventKind}
                  {filterParts ? `（${filterParts}）` : ''}
                  {' · '}每 {Math.max(1, Math.round(tr.pollIntervalSec / 60))} 分钟检测
                  {' · '}{tr.enabled ? '监听中' : '已暂停'}
                  {tr.lastPolledAt ? ` · 上次检测 ${formatShortLocal(tr.lastPolledAt)}` : ' · 待建立基线'}
                  {tr.lastTriggeredAt ? ` · 上次触发 ${formatShortLocal(tr.lastTriggeredAt)}` : ''}
                </small>
                {tr.lastError && (
                  <small style={{ display: 'block', marginTop: 2, color: 'var(--danger, #b54708)' }}>{tr.lastError}</small>
                )}
                {trNotices[tr.id] && (
                  <small style={{ display: 'block', marginTop: 2, color: 'var(--accent)' }}>{trNotices[tr.id]}</small>
                )}
                <small style={{ display: 'block', marginTop: 2, opacity: 0.8 }}>
                  {tr.prompt.slice(0, 120)}{tr.prompt.length > 120 ? '…' : ''}
                </small>
              </div>
              <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="mini"
                  onClick={async () => { await post(`/triggers/${encodeURIComponent(tr.id)}/toggle`, { enabled: !tr.enabled }); await load() }}
                  title={tr.enabled ? '暂停监听' : '恢复监听'}
                >
                  {tr.enabled ? <Pause size={12} /> : <Play size={12} />}
                </button>
                <button
                  type="button"
                  className="mini"
                  onClick={() => void handlePollTrigger(tr.id)}
                  title="立即检测一次"
                >
                  检测
                </button>
                <button
                  type="button"
                  className="mini danger"
                  onClick={async () => { await post(`/triggers/${encodeURIComponent(tr.id)}/delete`); await load() }}
                  title="删除"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </li>
          })}
        </ul>
        <form className="inline-form" style={{ marginTop: 10 }} onSubmit={e => void handleAddTrigger(e)}>
          <div className="inline-grid">
            <input required placeholder="触发器名称（如 自动排查 dao-fix）" value={trName} onChange={e => setTrName(e.target.value)} />
            <input
              required
              placeholder={ghConnector.accountLogin ? `目标仓库（如 ${ghConnector.accountLogin}/dao）` : '目标仓库（owner/repo）'}
              value={trRepo}
              onChange={e => setTrRepo(e.target.value)}
            />
          </div>
          <div className="inline-grid">
            <select value={trKind} onChange={e => setTrKind(e.target.value as GitHubTriggerEventKind)}>
              <option value="issue_labeled">Issue 打上指定标签</option>
              <option value="issue_opened">新建 Issue</option>
              <option value="pr_opened">新建 Pull Request</option>
              <option value="workflow_failed">GitHub Actions CI 失败</option>
            </select>
            <select value={trIntervalSec} onChange={e => setTrIntervalSec(Number(e.target.value))}>
              <option value={120}>每 2 分钟检测</option>
              <option value={300}>每 5 分钟检测（推荐）</option>
              <option value={900}>每 15 分钟检测</option>
              <option value={1800}>每 30 分钟检测</option>
            </select>
          </div>
          {(trKind === 'issue_labeled' || trKind === 'issue_opened') && (
            <input
              required={trKind === 'issue_labeled'}
              placeholder={trKind === 'issue_labeled' ? '必填标签名（如 dao-fix）' : '可选标签过滤（留空监听全部新 Issue）'}
              value={trLabel}
              onChange={e => setTrLabel(e.target.value)}
            />
          )}
          {(trKind === 'pr_opened' || trKind === 'workflow_failed') && (
            <div className="inline-grid">
              <input placeholder="分支过滤（可选，如 main）" value={trBranch} onChange={e => setTrBranch(e.target.value)} />
              {trKind === 'workflow_failed'
                ? <input placeholder="Workflow 名称包含（可选，如 CI）" value={trWorkflow} onChange={e => setTrWorkflow(e.target.value)} />
                : <span style={{ fontSize: 12, color: 'var(--muted)', alignSelf: 'center' }}>留空监听所有目标分支</span>}
            </div>
          )}
          <textarea
            rows={2}
            required
            placeholder="事件触发后让 Dao 做什么（例如：阅读 Issue 详情，克隆仓库开新分支修复并跑通测试，推分支提 PR 并汇报链接）"
            value={trPrompt}
            onChange={e => setTrPrompt(e.target.value)}
          />
          <button type="submit" className="secondary full-btn" disabled={trBusy}>
            <Plus size={14} />{trBusy ? '保存中…' : '添加事件触发器'}
          </button>
        </form>
      </section>
    )}

    <section className="card" style={{ marginBottom: embedded ? 0 : 14 }}>
      <div className="card-head">
        <div>
          <h3><ShieldCheck size={15} style={{ verticalAlign: -2, marginRight: 6 }} />永久信任规则（始终允许 · {approvalRules.length}）</h3>
          <p className="tab-hint">在审批弹窗中点选「始终允许」后生效，仅覆盖精确作用域，可随时一键收回。</p>
        </div>
        {approvalRules.length > 0 && (
          <button type="button" className="mini danger" onClick={async () => { await post('/approval-rules/revoke-all'); await load() }}>一键收回全部</button>
        )}
      </div>
      <ul className="device-list" style={{ marginTop: 8 }}>
        {approvalRules.length === 0 && <li><small>暂无永久信任规则。</small></li>}
        {approvalRules.map(r => <li key={r.id}>
          <div style={{ minWidth: 0 }}>
            <strong>{r.label}</strong>
            <small>
              {r.scopeKey} · {r.allowInSchedules ? '对话与定时任务生效' : '仅交互对话生效（定时任务不继承）'} · {formatShortLocal(r.createdAt)}
            </small>
          </div>
          <button type="button" className="mini danger" onClick={async () => { await post(`/approval-rules/${encodeURIComponent(r.id)}/delete`); await load() }}>收回</button>
        </li>)}
      </ul>
    </section>

    <section className="card" style={{ marginBottom: embedded ? 0 : 14 }}>
      <div className="card-head">
        <h3><ShieldAlert size={15} style={{ verticalAlign: -2, marginRight: 6 }} />当前临时授权 ({grants.length})</h3>
        {grants.length > 0 && (
          <button type="button" className="mini danger" onClick={async () => { await post('/grants/revoke-all'); await load() }}>一键收回全部</button>
        )}
      </div>
      <ul className="device-list">
        {grants.length === 0 && <li><small>当前没有生效中的临时授权。</small></li>}
        {grants.map(g => <li key={g.id}>
          <div>
            <strong>{GRANT_KIND_LABELS[g.kind] ?? '扩展'} · {g.target}</strong>
            <small>有效期至 {new Date(g.expiresAt).toLocaleTimeString('zh-CN')}</small>
          </div>
          <button type="button" className="mini danger" onClick={async () => { await post(`/grants/${encodeURIComponent(g.id)}/revoke`); await load() }}>收回</button>
        </li>)}
      </ul>
    </section>

    <div className={embedded ? 'settings-body' : 'workspace-grid'}>
      <section className="card">
        <h3>密码本</h3>
        <p className="tab-hint" style={{ marginBottom: 8 }}>保存常用账号密钥或令牌，仅在需要登录或访问外部服务时安全填入，不会出现在对话中。</p>
        <ul className="device-list" style={{ maxHeight: 220 }}>
          {secretsList.length === 0 && <li><small>密码本还是空的。</small></li>}
          {secretsList.map(s => <li key={s.name}>
            <div>
              <strong>{s.name} · {ACCESS_LEVEL_LABELS[s.level]}</strong>
              <small>{s.keyHint}{s.description ? ` · ${s.description}` : ''}</small>
            </div>
            <button type="button" className="mini danger" onClick={async () => { await post(`/secrets/${encodeURIComponent(s.name)}/delete`); await load() }}>
              <Trash2 size={13} />
            </button>
          </li>)}
        </ul>
        <form className="inline-form" style={{ marginTop: 10 }} onSubmit={e => void handleAddSecret(e)}>
          <div className="inline-grid">
            <input required placeholder="名称（字母/数字，如 work_mail）" value={sName} onChange={e => setSName(e.target.value)} />
            <select value={sLevel} onChange={e => setSLevel(e.target.value as AccessLevel)}>
              <option value="ask">每次使用前问我</option>
              <option value="auto">允许自动使用</option>
              <option value="never">禁止自动使用</option>
            </select>
          </div>
          <div className="inline-grid">
            <input type="password" required placeholder="密码或密钥内容" value={sValue} onChange={e => setSValue(e.target.value)} />
            <input placeholder="备注说明（可选）" value={sDesc} onChange={e => setSDesc(e.target.value)} />
          </div>
          <button type="submit" className="secondary full-btn"><Plus size={14} />保存到密码本</button>
        </form>
      </section>

      <section className="card">
        <h3>外部扩展服务 ({servers.length})</h3>
        <p className="tab-hint" style={{ marginBottom: 8 }}>接入第三方应用或工作流工具，扩展 Dao 的办事能力。</p>
        <ul className="device-list" style={{ maxHeight: 220 }}>
          {servers.length === 0 && <li><small>暂未添加外部扩展服务。</small></li>}
          {servers.map(m => <li key={m.id}>
            <div>
              <strong>{m.name} · {ACCESS_LEVEL_LABELS[m.level]} · {m.connected ? `已连接（${m.tools.length} 项能力）` : '未连接'}</strong>
              <small>{m.transport === 'http' ? m.url : `${m.command} ${(m.args ?? []).join(' ')}`}{m.lastError ? ` · 连接异常：${m.lastError}` : ''}</small>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <button type="button" className="mini" onClick={async () => { await post(`/mcp/${encodeURIComponent(m.id)}/reconnect`); await load() }} title="重连"><RefreshCw size={12} /></button>
              <button type="button" className="mini danger" onClick={async () => { await post(`/mcp/${encodeURIComponent(m.id)}/delete`); await load() }} title="删除"><Trash2 size={12} /></button>
            </div>
          </li>)}
        </ul>
        <form className="inline-form" style={{ marginTop: 10 }} onSubmit={e => void handleAddMcp(e)}>
          <div className="inline-grid">
            <input required placeholder="名称（如 飞书 / 邮箱工具）" value={mcpName} onChange={e => setMcpName(e.target.value)} />
            <select value={mcpTransport} onChange={e => setMcpTransport(e.target.value as McpTransport)}>
              <option value="http">在线服务地址</option>
              <option value="stdio">本机程序</option>
            </select>
          </div>
          <input required placeholder={mcpTransport === 'http' ? '扩展服务地址（https://...）' : '本机程序路径'}
            value={mcpEndpoint} onChange={e => setMcpEndpoint(e.target.value)} />
          <div className="inline-grid">
            {mcpTransport === 'stdio'
              ? <input placeholder="启动参数（空格分隔）" value={mcpArgs} onChange={e => setMcpArgs(e.target.value)} />
              : <span style={{ fontSize: 12, color: 'var(--muted)', alignSelf: 'center' }}>使用权限</span>}
            <select value={mcpLevel} onChange={e => setMcpLevel(e.target.value as AccessLevel)}>
              <option value="ask">每次使用前问我</option>
              <option value="auto">允许自动使用</option>
              <option value="never">暂时禁用</option>
            </select>
          </div>
          <button type="submit" className="primary full-btn"><Plus size={14} />添加并连接</button>
        </form>
      </section>
    </div>
  </>

  if (embedded) return content

  return <div className="workspace-page">
    <div className="workspace-head">
      <div>
        <h2><Plug size={20} style={{ verticalAlign: -3, marginRight: 7 }} />密码本与扩展</h2>
        <p>统一管理保存的账号密码、外部扩展服务与当前生效的临时授权。</p>
      </div>
    </div>
    {content}
  </div>
}

function formatShortLocal(ts: number | null | undefined): string {
  if (!ts) return '—'
  return new Date(ts).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
}

const RUN_STATUS_LABELS: Record<string, string> = {
  completed: '已完成',
  failed: '执行失败',
  triggered: '执行中',
  gate_skipped: '无变化（已跳过）',
  skipped_overlap: '上轮未结束（已跳过）',
  missed: '已跳过过期计划',
  unconfigured: '未连接 AI 服务',
}

export function SchedulesView({ post, listSchedules }: {
  post: Post
  listSchedules: () => Promise<ScheduleEntry[]>
}) {
  const [schedules, setSchedules] = useState<ScheduleEntry[]>([])
  const [name, setName] = useState('')
  const [kind, setKind] = useState<ScheduleKind>('cron')
  const [preset, setPreset] = useState<'daily' | 'weekdays' | 'weekly' | 'custom'>('daily')
  const [timeStr, setTimeStr] = useState('09:00')
  const [weekday, setWeekday] = useState('1')
  const [cronExpr, setCronExpr] = useState('0 9 * * *')
  const [runAtLocal, setRunAtLocal] = useState('')
  const [misfirePolicy, setMisfirePolicy] = useState<ScheduleMisfirePolicy>('run_once')
  const [gateCommand, setGateCommand] = useState('')
  const [prompt, setPrompt] = useState('')

  async function load() {
    setSchedules(await listSchedules())
  }

  useEffect(() => { void load() }, [])

  function buildCronFromPreset(nextPreset: 'daily' | 'weekdays' | 'weekly' | 'custom', nextTime: string, nextWeekday: string): string {
    if (nextPreset === 'custom') return cronExpr
    const [hRaw, mRaw] = nextTime.split(':')
    const h = Math.max(0, Math.min(23, Number(hRaw) || 0))
    const m = Math.max(0, Math.min(59, Number(mRaw) || 0))
    if (nextPreset === 'daily') return `${m} ${h} * * *`
    if (nextPreset === 'weekdays') return `${m} ${h} * * 1-5`
    return `${m} ${h} * * ${nextWeekday}`
  }

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim() || !prompt.trim()) return
    if (kind === 'once' && !runAtLocal.trim()) return
    const onceIso = kind === 'once'
      ? (() => {
          const d = new Date(runAtLocal)
          return Number.isFinite(d.getTime()) ? d.toISOString() : runAtLocal.replace('T', ' ')
        })()
      : undefined
    const payload = kind === 'once'
      ? {
          name: name.trim(),
          kind: 'once' as const,
          runAt: onceIso!,
          misfirePolicy,
          gateCommand: gateCommand.trim() || null,
          prompt: prompt.trim(),
        }
      : {
          name: name.trim(),
          kind: 'cron' as const,
          cronExpr: buildCronFromPreset(preset, timeStr, weekday).trim(),
          misfirePolicy,
          gateCommand: gateCommand.trim() || null,
          prompt: prompt.trim(),
        }
    const res = await post('/schedules', payload)
    if (res.status === 'ok') {
      setName('')
      setRunAtLocal('')
      setGateCommand('')
      setPrompt('')
      await load()
    }
  }

  async function handleToggle(sc: ScheduleEntry) {
    await post(`/schedules/${encodeURIComponent(sc.id)}/toggle`, { enabled: !sc.enabled })
    await load()
  }

  return <div className="workspace-page">
    <div className="workspace-head">
      <div>
        <h2><Clock size={20} style={{ verticalAlign: -3, marginRight: 7 }} />定时任务</h2>
        <p>集中查看与管理所有定时任务（也支持在对话里直接让 Dao 创建）；未按时发出的任务会在恢复后自动补发一次，连续失败则暂停并主动通知。</p>
      </div>
      <button type="button" className="mini" onClick={() => void load()} title="刷新列表"><RefreshCw size={13} />刷新</button>
    </div>

    <div className="workspace-grid">
      <section className="card">
        <h3>定时任务列表 ({schedules.length})</h3>
        <ul className="device-list" style={{ maxHeight: 440 }}>
          {schedules.length === 0 && <li><small>暂无定时任务，可在右侧新建，或在对话中直接吩咐 Dao 创建。</small></li>}
          {schedules.map(sc => {
            const statusText = sc.lastStatus ? (RUN_STATUS_LABELS[sc.lastStatus] ?? sc.lastStatus) : '尚未运行'
            const nextText = sc.enabled && sc.nextRunAt
              ? `下次：${formatShortLocal(sc.nextRunAt)}`
              : sc.pausedReason
                ? '已自动暂停'
                : sc.kind === 'once' && sc.lastRunAt
                  ? '已执行'
                  : '已暂停'
            return <li key={sc.id} style={{ alignItems: 'flex-start' }}>
              <div style={{ minWidth: 0, flex: 1 }}>
                <strong>
                  {sc.name}
                  {' '}
                  <small style={{ fontWeight: 400, marginLeft: 4 }}>{describeScheduleCadence(sc)}</small>
                </strong>
                <small style={{ display: 'block', marginTop: 2 }}>
                  {nextText} · 上次：{statusText}
                  {sc.lastRunAt ? `（${formatShortLocal(sc.lastRunAt)}）` : ''}
                </small>
                {sc.pausedReason && (
                  <small style={{ display: 'block', marginTop: 3, color: 'var(--danger, #b54708)' }}>
                    {sc.pausedReason}
                  </small>
                )}
                <small style={{ display: 'block', marginTop: 3, opacity: 0.8 }}>
                  {sc.prompt.slice(0, 120)}{sc.prompt.length > 120 ? '…' : ''}
                </small>
              </div>
              <div style={{ display: 'flex', gap: 4, flexShrink: 0 }}>
                <button
                  type="button"
                  className="mini"
                  onClick={() => void handleToggle(sc)}
                  title={sc.enabled ? '暂停任务' : '恢复开启'}
                >
                  {sc.enabled ? <Pause size={12} /> : <Play size={12} />}
                </button>
                <button
                  type="button"
                  className="mini"
                  onClick={async () => { await post(`/schedules/${encodeURIComponent(sc.id)}/run`, { bypassGate: Boolean(sc.pausedReason || sc.lastStatus === 'failed') }); await load() }}
                  title={sc.pausedReason || sc.lastStatus === 'failed' ? '立即重试一次' : '立即运行一次'}
                >
                  {sc.pausedReason || sc.lastStatus === 'failed' ? '重试' : '运行'}
                </button>
                <button
                  type="button"
                  className="mini danger"
                  onClick={async () => { await post(`/schedules/${encodeURIComponent(sc.id)}/delete`); await load() }}
                  title="删除"
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </li>
          })}
        </ul>
      </section>

      <section className="card">
        <h3>新建定时任务</h3>
        <form className="inline-form" style={{ borderTop: 0, paddingTop: 4 }} onSubmit={e => void handleSave(e)}>
          <div className="inline-grid">
            <input required placeholder="任务名称（如 每日早报整理）" value={name} onChange={e => setName(e.target.value)} />
            <select value={kind} onChange={e => setKind(e.target.value as ScheduleKind)}>
              <option value="cron">周期重复</option>
              <option value="once">一次性定时</option>
            </select>
          </div>

          {kind === 'cron' ? (
            <>
              <div className="inline-grid">
                <select value={preset} onChange={e => {
                  const next = e.target.value as 'daily' | 'weekdays' | 'weekly' | 'custom'
                  setPreset(next)
                  if (next !== 'custom') setCronExpr(buildCronFromPreset(next, timeStr, weekday))
                }}>
                  <option value="daily">每天</option>
                  <option value="weekdays">每个工作日（周一至周五）</option>
                  <option value="weekly">每周指定一天</option>
                  <option value="custom">自定义周期规则</option>
                </select>
                {preset === 'custom' ? (
                  <input required placeholder="如 0 9 * * *（分 时 日 月 周）" value={cronExpr} onChange={e => setCronExpr(e.target.value)} />
                ) : (
                  <input type="time" required value={timeStr} onChange={e => {
                    setTimeStr(e.target.value)
                    setCronExpr(buildCronFromPreset(preset, e.target.value, weekday))
                  }} />
                )}
              </div>
              {preset === 'weekly' && (
                <select value={weekday} onChange={e => {
                  setWeekday(e.target.value)
                  setCronExpr(buildCronFromPreset('weekly', timeStr, e.target.value))
                }}>
                  <option value="1">每周一</option>
                  <option value="2">每周二</option>
                  <option value="3">每周三</option>
                  <option value="4">每周四</option>
                  <option value="5">每周五</option>
                  <option value="6">每周六</option>
                  <option value="0">每周日</option>
                </select>
              )}
            </>
          ) : (
            <input type="datetime-local" required value={runAtLocal} onChange={e => setRunAtLocal(e.target.value)} />
          )}

          <textarea rows={3} required placeholder="到时间后让 Dao 执行的具体内容…" value={prompt} onChange={e => setPrompt(e.target.value)} />

          <details style={{ fontSize: 12, color: 'var(--muted)' }}>
            <summary style={{ cursor: 'pointer', marginBottom: 6 }}>更多选项（可选）</summary>
            <div style={{ display: 'grid', gap: 8, marginTop: 6 }}>
              <select value={misfirePolicy} onChange={e => setMisfirePolicy(e.target.value as ScheduleMisfirePolicy)}>
                <option value="run_once">错过时间后补发一次（默认）</option>
                <option value="skip">超过 15 分钟跳过不补发</option>
              </select>
              <input placeholder="变更检测条件（可选，无变化时自动跳过执行）" value={gateCommand} onChange={e => setGateCommand(e.target.value)} />
            </div>
          </details>

          <button type="submit" className="primary full-btn"><Plus size={14} />保存定时任务</button>
        </form>
      </section>
    </div>
  </div>
}
