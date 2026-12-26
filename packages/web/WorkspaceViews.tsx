import { useEffect, useState } from 'react'
import {
  Archive, Brain, Clock, Pause, Play, Plug, Plus, RefreshCw, ShieldAlert, Trash2,
} from 'lucide-react'
import type {
  AccessLevel, CompactionRecord, LiveGrant, McpServerEntry, McpTransport, MemoryCategory, MemoryItem, ScheduleEntry, ScheduleKind, ScheduleMisfirePolicy, SecretEntry,
} from '../shared/protocol.ts'
import type { Post } from './client.ts'

export function MemoryView({ post, listMemories }: {
  post: Post
  listMemories: () => Promise<{ memories: MemoryItem[]; compactions: CompactionRecord[] }>
}) {
  const [memories, setMemories] = useState<MemoryItem[]>([])
  const [compactions, setCompactions] = useState<CompactionRecord[]>([])
  const [filter, setFilter] = useState<MemoryCategory | 'all'>('all')
  const [slug, setSlug] = useState('')
  const [cat, setCat] = useState<MemoryCategory>('user')
  const [content, setContent] = useState('')

  async function load() {
    const data = await listMemories()
    setMemories(data.memories)
    setCompactions(data.compactions)
  }

  useEffect(() => { void load() }, [])

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!slug.trim() || !content.trim()) return
    const res = await post('/memories', { slug: slug.trim(), category: cat, content: content.trim() })
    if (res.status === 'ok') {
      setSlug('')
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
        <p>跨轮次持久保留的偏好、项目事实与决策（自动执行密钥脱敏，支持 SQLite FTS5 全文检索）。</p>
      </div>
    </div>

    <div className="workspace-grid">
      <section className="card">
        <div className="card-head">
          <h3>结构化记忆 ({shown.length})</h3>
          <select className="provider-select" value={filter} onChange={e => setFilter(e.target.value as MemoryCategory | 'all')}>
            <option value="all">全部分类</option>
            <option value="user">user（偏好）</option>
            <option value="project">project（项目）</option>
            <option value="decision">decision（决策）</option>
            <option value="archive">archive（归档）</option>
            <option value="general">general（通用）</option>
          </select>
        </div>
        <ul className="device-list" style={{ maxHeight: 360 }}>
          {shown.length === 0 && <li><small>暂无记忆条目。可在对话中让 Dao 记住偏好，或在右侧手动新增。</small></li>}
          {shown.map(m => <li key={m.slug}>
            <div>
              <strong>[{m.category}] {m.slug}</strong>
              <small>{m.content}</small>
            </div>
            <button type="button" className="mini danger" onClick={() => void handleForget(m.slug)}>
              <Trash2 size={13} />遗忘
            </button>
          </li>)}
        </ul>
      </section>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
        <section className="card">
          <h3>手动写入长期记忆</h3>
          <form className="inline-form" style={{ borderTop: 0, paddingTop: 4 }} onSubmit={e => void handleSave(e)}>
            <div className="inline-grid">
              <input required placeholder="标识 slug（如 work-style）" value={slug} onChange={e => setSlug(e.target.value)} />
              <select value={cat} onChange={e => setCat(e.target.value as MemoryCategory)}>
                <option value="user">user（用户偏好）</option>
                <option value="project">project（项目事实）</option>
                <option value="decision">decision（关键决策）</option>
                <option value="general">general（通用）</option>
              </select>
            </div>
            <textarea rows={3} required placeholder="要长期记住的事实或红线要求…" value={content} onChange={e => setContent(e.target.value)} />
            <button type="submit" className="primary full-btn"><Plus size={15} />保存长期记忆</button>
          </form>
        </section>

        <section className="card">
          <h3><Archive size={15} style={{ verticalAlign: -2, marginRight: 6 }} />会话压缩归档 ({compactions.length})</h3>
          <ul className="device-list" style={{ maxHeight: 200 }}>
            {compactions.length === 0 && <li><small>单会话尚未触发上下文压缩归档。</small></li>}
            {compactions.map(c => <li key={c.id}>
              <div>
                <strong>{c.archiveFile}</strong>
                <small>{c.summary.slice(0, 140)}{c.summary.length > 140 ? '…' : ''}</small>
              </div>
            </li>)}
          </ul>
        </section>
      </div>
    </div>
  </div>
}

export function ConnectorsView({ post, listVaultAndMcp }: {
  post: Post
  listVaultAndMcp: () => Promise<{
    secrets: SecretEntry[]
    grants: LiveGrant[]
    servers: McpServerEntry[]
  }>
}) {
  const [secretsList, setSecretsList] = useState<SecretEntry[]>([])
  const [grants, setGrants] = useState<LiveGrant[]>([])
  const [servers, setServers] = useState<McpServerEntry[]>([])
  const [sName, setSName] = useState('')
  const [sLevel, setSLevel] = useState<AccessLevel>('ask')
  const [sValue, setSValue] = useState('')
  const [sDesc, setSDesc] = useState('')
  const [mcpName, setMcpName] = useState('')
  const [mcpTransport, setMcpTransport] = useState<McpTransport>('http')
  const [mcpEndpoint, setMcpEndpoint] = useState('')
  const [mcpArgs, setMcpArgs] = useState('')
  const [mcpLevel, setMcpLevel] = useState<AccessLevel>('ask')

  async function load() {
    const data = await listVaultAndMcp()
    setSecretsList(data.secrets)
    setGrants(data.grants)
    setServers(data.servers)
  }

  useEffect(() => { void load() }, [])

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

  return <div className="workspace-page">
    <div className="workspace-head">
      <div>
        <h2><Plug size={20} style={{ verticalAlign: -3, marginRight: 7 }} />连接器与凭证金库</h2>
        <p>统一治理 MCP Server（Stdio / Streamable HTTP）、三级凭证金库（<code>credential://</code> 出站注入）与生效中授权租约。</p>
      </div>
    </div>

    <section className="card" style={{ marginBottom: 14 }}>
      <div className="card-head">
        <h3><ShieldAlert size={15} style={{ verticalAlign: -2, marginRight: 6 }} />生效中授权租约 / Live Accesses ({grants.length})</h3>
        {grants.length > 0 && (
          <button type="button" className="mini danger" onClick={async () => { await post('/grants/revoke-all'); await load() }}>一键急停全部</button>
        )}
      </div>
      <ul className="device-list">
        {grants.length === 0 && <li><small>当前无生效中的限时授权租约。</small></li>}
        {grants.map(g => <li key={g.id}>
          <div>
            <strong>[{g.kind}] {g.target}</strong>
            <small>授权方：{g.grantedBy} · 过期：{new Date(g.expiresAt).toLocaleTimeString('zh-CN')}</small>
          </div>
          <button type="button" className="mini danger" onClick={async () => { await post(`/grants/${encodeURIComponent(g.id)}/revoke`); await load() }}>撤销</button>
        </li>)}
      </ul>
    </section>

    <div className="workspace-grid">
      <section className="card">
        <h3>三级凭证金库（credential://）</h3>
        <ul className="device-list" style={{ maxHeight: 220 }}>
          {secretsList.length === 0 && <li><small>暂无托管凭证。模型永远只见句柄，真实值只在出站边界注入。</small></li>}
          {secretsList.map(s => <li key={s.name}>
            <div>
              <strong><code>credential://{s.name}</code> · [{s.level}]</strong>
              <small>{s.keyHint}{s.description ? ` · ${s.description}` : ''}</small>
            </div>
            <button type="button" className="mini danger" onClick={async () => { await post(`/secrets/${encodeURIComponent(s.name)}/delete`); await load() }}>
              <Trash2 size={13} />
            </button>
          </li>)}
        </ul>
        <form className="inline-form" style={{ marginTop: 10 }} onSubmit={e => void handleAddSecret(e)}>
          <div className="inline-grid">
            <input required placeholder="凭证名（如 github_token）" value={sName} onChange={e => setSName(e.target.value)} />
            <select value={sLevel} onChange={e => setSLevel(e.target.value as AccessLevel)}>
              <option value="ask">ask（需审批 + 15m 租约）</option>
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
      </section>

      <section className="card">
        <h3>标准 MCP 连接器 ({servers.length})</h3>
        <ul className="device-list" style={{ maxHeight: 220 }}>
          {servers.length === 0 && <li><small>暂无 MCP 连接器，支持本地 Stdio 命令与远程 Streamable HTTP。</small></li>}
          {servers.map(m => <li key={m.id}>
            <div>
              <strong>{m.name} · [{m.level}] · {m.connected ? `已连接 (${m.tools.length} 工具)` : '未连接'}</strong>
              <small>{m.transport === 'http' ? m.url : `${m.command} ${(m.args ?? []).join(' ')}`}{m.lastError ? ` · 错误: ${m.lastError}` : ''}</small>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <button type="button" className="mini" onClick={async () => { await post(`/mcp/${encodeURIComponent(m.id)}/reconnect`); await load() }} title="重连"><RefreshCw size={12} /></button>
              <button type="button" className="mini danger" onClick={async () => { await post(`/mcp/${encodeURIComponent(m.id)}/delete`); await load() }} title="删除"><Trash2 size={12} /></button>
            </div>
          </li>)}
        </ul>
        <form className="inline-form" style={{ marginTop: 10 }} onSubmit={e => void handleAddMcp(e)}>
          <div className="inline-grid">
            <input required placeholder="名称（如 feishu / github）" value={mcpName} onChange={e => setMcpName(e.target.value)} />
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
              <option value="auto">auto（自动放行）</option>
              <option value="never">never（禁用）</option>
            </select>
          </div>
          <button type="submit" className="primary full-btn"><Plus size={14} />添加并连接 MCP</button>
        </form>
      </section>
    </div>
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
  unconfigured: '未配置模型',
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
                  <code style={{ fontWeight: 400 }}>{sc.kind === 'once' ? '单次' : sc.cronExpr}</code>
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
                  onClick={async () => { await post(`/schedules/${encodeURIComponent(sc.id)}/run`, {}); await load() }}
                  title="立即运行一次"
                >
                  运行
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
                  <option value="custom">自定义 Cron</option>
                </select>
                {preset === 'custom' ? (
                  <input required placeholder="5 段 Cron（如 0 9 * * *）" value={cronExpr} onChange={e => setCronExpr(e.target.value)} />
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
            <summary style={{ cursor: 'pointer', marginBottom: 6 }}>高级选项（可选）</summary>
            <div style={{ display: 'grid', gap: 8, marginTop: 6 }}>
              <select value={misfirePolicy} onChange={e => setMisfirePolicy(e.target.value as ScheduleMisfirePolicy)}>
                <option value="run_once">错过后补发一次（默认）</option>
                <option value="skip">超过 15 分钟跳过不补发</option>
              </select>
              <input placeholder="Cheap Gate 前置检测命令（可选，退出码 0 且无输出时跳过）" value={gateCommand} onChange={e => setGateCommand(e.target.value)} />
            </div>
          </details>

          <button type="submit" className="primary full-btn"><Plus size={14} />保存定时任务</button>
        </form>
      </section>
    </div>
  </div>
}
