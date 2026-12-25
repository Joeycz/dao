import { useEffect, useState } from 'react'
import {
  Archive, Brain, Clock, Play, Plug, Plus, RefreshCw, ShieldAlert, Trash2,
} from 'lucide-react'
import type {
  AccessLevel, CompactionRecord, LiveGrant, McpServerEntry, McpTransport, MemoryCategory, MemoryItem, ScheduleEntry, SecretEntry,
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

export function SchedulesView({ post, listSchedules }: {
  post: Post
  listSchedules: () => Promise<ScheduleEntry[]>
}) {
  const [schedules, setSchedules] = useState<ScheduleEntry[]>([])
  const [name, setName] = useState('')
  const [cronExpr, setCronExpr] = useState('0 9 * * 1-5')
  const [gateCommand, setGateCommand] = useState('')
  const [prompt, setPrompt] = useState('')

  async function load() {
    setSchedules(await listSchedules())
  }

  useEffect(() => { void load() }, [])

  async function handleSave(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim() || !cronExpr.trim() || !prompt.trim()) return
    const res = await post('/schedules', {
      name: name.trim(),
      cronExpr: cronExpr.trim(),
      gateCommand: gateCommand.trim() || null,
      prompt: prompt.trim(),
    })
    if (res.status === 'ok') {
      setName('')
      setGateCommand('')
      setPrompt('')
      await load()
    }
  }

  return <div className="workspace-page">
    <div className="workspace-head">
      <div>
        <h2><Clock size={20} style={{ verticalAlign: -3, marginRight: 7 }} />定时巡检（Cron + Cheap Gate）</h2>
        <p>支持标准 5 段 Cron；填写「Cheap Gate 确定性检测命令」后，命令返回 0 且无输出时 0 Token 直接跳过，仅在命中变化时唤醒模型。</p>
      </div>
    </div>

    <div className="workspace-grid">
      <section className="card">
        <h3>已配置定时任务 ({schedules.length})</h3>
        <ul className="device-list" style={{ maxHeight: 360 }}>
          {schedules.length === 0 && <li><small>暂无定时巡检任务。</small></li>}
          {schedules.map(sc => <li key={sc.id}>
            <div>
              <strong>{sc.name} · <code>{sc.cronExpr}</code></strong>
              <small>
                {sc.lastStatus === 'gate_skipped' ? '上次跳过（0 Token）' : sc.lastStatus ? `上次：${sc.lastStatus}` : '尚未运行'}
                {sc.gateCommand ? ` · Gate: ${sc.gateCommand.slice(0, 48)}` : ''}
              </small>
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              <button type="button" className="mini" onClick={async () => { await post(`/schedules/${encodeURIComponent(sc.id)}/run`); await load() }} title="立即试跑"><Play size={12} /></button>
              <button type="button" className="mini danger" onClick={async () => { await post(`/schedules/${encodeURIComponent(sc.id)}/delete`); await load() }} title="删除"><Trash2 size={12} /></button>
            </div>
          </li>)}
        </ul>
      </section>

      <section className="card">
        <h3>新增定时巡检</h3>
        <form className="inline-form" style={{ borderTop: 0, paddingTop: 4 }} onSubmit={e => void handleSave(e)}>
          <div className="inline-grid">
            <input required placeholder="任务名称（如 每日仓库巡检）" value={name} onChange={e => setName(e.target.value)} />
            <input required placeholder="Cron（如 0 9 * * 1-5）" value={cronExpr} onChange={e => setCronExpr(e.target.value)} />
          </div>
          <input placeholder="Cheap Gate 命令（可选，如 git status --porcelain）" value={gateCommand} onChange={e => setGateCommand(e.target.value)} />
          <textarea rows={3} required placeholder="触发后发送给 Dao 的任务指令…" value={prompt} onChange={e => setPrompt(e.target.value)} />
          <button type="submit" className="primary full-btn"><Plus size={14} />保存定时任务</button>
        </form>
      </section>
    </div>
  </div>
}
