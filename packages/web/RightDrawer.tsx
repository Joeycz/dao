import { useEffect, useState } from 'react'
import {
  Activity, Globe, Lock, Maximize2, Settings2, ShieldCheck, X,
} from 'lucide-react'
import type { AuditEvent, LiveGrant } from '../shared/protocol.ts'
import { LiveBrowserViewport, type LiveBrowserStreamState } from './BrowserModals.tsx'
import type { ClientState, Post } from './client.ts'
import { InkOrb, type InkMood } from './InkOrb.tsx'

export type DrawerTab = 'browser' | 'approvals' | 'status'

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  return `${Math.floor(diffSec / 86400)} 天前`
}

function describeAuditEvent(ev: AuditEvent): { title: string; detail: string } | null {
  const d = ev.detail || {}
  switch (ev.eventType) {
    case 'approval.decided':
      return {
        title: `${d.decision === 'allow' ? (d.alwaysAllowScope ? '已始终允许' : '已允许一次') : '已拒绝'} · ${String(d.target || '操作')}`,
        detail: `由 ${ev.actor} 确认`,
      }
    case 'approval.rule_created':
      return {
        title: `已新增永久信任规则 · ${String(d.label || d.scopeKey || '')}`,
        detail: d.allowInSchedules ? `由 ${ev.actor} 授权` : `由 ${ev.actor} 授权（仅交互对话生效）`,
      }
    case 'approval.auto_allowed_by_rule':
      return {
        title: `按信任规则自动放行 · ${String(d.label || d.target || '')}`,
        detail: `作用域：${String(d.scopeKey || '')}`,
      }
    case 'approval.rule_revoked':
    case 'approval.rules_revoked_all':
      return {
        title: '永久信任规则已收回',
        detail: `操作者：${ev.actor}`,
      }
    case 'browser.blind_input_filled':
      return {
        title: `已安全填入登录信息 · ${String(d.origin || '')}`,
        detail: '输入内容未留在对话记录中',
      }
    case 'browser.takeover_resolved':
      return {
        title: `浏览器手动操作 · ${d.status === 'completed' ? '已完成并交还' : '已取消'}`,
        detail: `操作者：${ev.actor}`,
      }
    case 'browser.sensitive_scrubbed':
      return {
        title: '重要网站登录记录已自动清理',
        detail: '已退出并清空临时状态',
      }
    case 'grant.issued':
      return {
        title: `临时授权已生效 · ${String(d.target || '')}`,
        detail: '可随时在「设置」中一键收回',
      }
    case 'grant.revoked':
    case 'grant.revoked_all':
      return {
        title: '临时授权已收回',
        detail: `操作者：${ev.actor}`,
      }
    case 'computer.local_grant_enabled':
      return {
        title: '电脑操作授权已开启',
        detail: `设备：${ev.actor}`,
      }
    case 'computer.grant_revoked_remote':
      return {
        title: '电脑操作授权已立即停止',
        detail: `操作者：${ev.actor}`,
      }
    case 'mcp.called':
      return {
        title: `使用了外部扩展 · ${String(d.serverName || '')}`,
        detail: d.isError ? '未能完成' : '执行成功',
      }
    case 'schedule.gate_skipped':
      return {
        title: `定时任务无变化已跳过 · ${String(d.name || '')}`,
        detail: '内容暂无更新',
      }
    case 'schedule.triggered':
      return {
        title: `定时任务已触发 · ${String(d.name || '')}`,
        detail: '已开始处理',
      }
    case 'job.superseded':
      return {
        title: '插话已停止旧任务并合并续做',
        detail: String(d.newPrompt || ''),
      }
    case 'reflection.completed':
      return {
        title: `每日自省复盘 · ${d.status === 'updated' ? '已沉淀经验' : d.status === 'skipped_no_signal' ? '运行平稳已跳过' : '未完成'}`,
        detail: String(d.summary || ''),
      }
    case 'reflection.config_updated':
      return {
        title: `每日自省设置已更新 · ${d.enabled ? '已开启' : '已暂停'}`,
        detail: `操作者：${ev.actor}`,
      }
    default:
      return null
  }
}

export function RightDrawer({
  state,
  online,
  inkMood = 'idle',
  tab,
  onTabChange,
  onClose,
  onExpandBrowser,
  onOpenSettings,
  browserStream,
  post,
  listAudit,
  listVaultAndMcp,
}: {
  state: ClientState
  online: boolean
  inkMood?: InkMood
  tab: DrawerTab
  onTabChange: (t: DrawerTab) => void
  onClose: () => void
  onExpandBrowser: () => void
  onOpenSettings: () => void
  browserStream: LiveBrowserStreamState
  post: Post
  listAudit: (limit?: number) => Promise<AuditEvent[]>
  listVaultAndMcp: () => Promise<{ grants: LiveGrant[] }>
}) {
  const [events, setEvents] = useState<AuditEvent[]>([])
  const [grants, setGrants] = useState<LiveGrant[]>([])
  const [customWidth, setCustomWidth] = useState<number | null>(null)

  function startResize(event: React.MouseEvent<HTMLDivElement>) {
    event.preventDefault()
    const startX = event.clientX
    const aside = event.currentTarget.parentElement
    const startW = aside ? aside.getBoundingClientRect().width : (tab === 'browser' ? 600 : 360)
    const onMove = (ev: MouseEvent) => {
      const maxW = Math.max(420, Math.floor(window.innerWidth * 0.84))
      const next = Math.max(340, Math.min(maxW, Math.round(startW + (startX - ev.clientX))))
      setCustomWidth(next)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  async function refreshAudit() {
    const [evs, v] = await Promise.all([listAudit(60), listVaultAndMcp()])
    setEvents(evs)
    setGrants(v.grants)
  }

  useEffect(() => {
    if (tab === 'approvals' || tab === 'status') {
      void refreshAudit()
    }
  }, [tab, state.jobs.length])

  const readableAudit = events
    .map(ev => ({ ev, info: describeAuditEvent(ev) }))
    .filter((x): x is { ev: AuditEvent; info: { title: string; detail: string } } => x.info !== null)

  return <aside
    className={`drawer ${tab === 'browser' ? 'wide' : ''}`}
    style={customWidth ? { width: `${customWidth}px` } : undefined}
    aria-label="右侧状态与浏览器面板"
  >
    <div
      className="drawer-resizer"
      onMouseDown={startResize}
      onDoubleClick={() => setCustomWidth(null)}
      title="拖动调整宽度（双击还原）"
    />
    <div className="drawer-head">
      <div className="drawer-agent">
        <InkOrb mood={inkMood} size={30} />
        <div>
          <strong>Dao</strong>
          <small className={online ? 'online-dot' : 'offline-dot'}>
            {online ? '● 已连接' : '● 正在重连'}
          </small>
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        {tab === 'browser' && state.browserConfigured && (
          <button type="button" className="mini" onClick={onExpandBrowser} title="放大为大窗口操作">
            <Maximize2 size={14} />放大
          </button>
        )}
        {!state.pendingTakeover && (
          <button type="button" aria-label="收起侧边栏" onClick={onClose}><X size={18} /></button>
        )}
      </div>
    </div>

    <div className="drawer-tabs" role="tablist">
      <button type="button" role="tab" aria-selected={tab === 'approvals'}
        className={tab === 'approvals' ? 'active' : ''} onClick={() => onTabChange('approvals')}>
        <ShieldCheck size={14} />操作记录
      </button>
      <button type="button" role="tab" aria-selected={tab === 'browser'}
        className={tab === 'browser' ? 'active' : ''} onClick={() => onTabChange('browser')}>
        <Globe size={14} />浏览器
      </button>
      <button type="button" role="tab" aria-selected={tab === 'status'}
        className={tab === 'status' ? 'active' : ''} onClick={() => onTabChange('status')}>
        <Activity size={14} />助手状态
      </button>
    </div>

    <div className="drawer-content">
      {tab === 'browser' && (
        state.browserConfigured ? (
          <LiveBrowserViewport
            takeover={state.pendingTakeover}
            post={post}
            stream={browserStream}
            compact
            onExpandToggle={onExpandBrowser}
          />
        ) : (
          <div className="drawer-empty">
            <Globe size={28} />
            <strong>尚未开启云端浏览器</strong>
            <p>当前服务器暂未开启云端浏览器，开启后可在这里实时查看和操作网页。</p>
          </div>
        )
      )}

      {tab === 'approvals' && <div className="drawer-list-wrap">
        {grants.length > 0 && <div className="grant-strip">
          <div className="dialog-subtitle" style={{ marginBottom: 6 }}>
            <span>当前临时授权 ({grants.length})</span>
            <button type="button" className="mini danger" onClick={async () => { await post('/grants/revoke-all'); await refreshAudit() }}>一键收回</button>
          </div>
          {grants.map(g => <div key={g.id} className="grant-chip">
            <span>{g.target}</span>
            <button type="button" className="mini danger" onClick={async () => { await post(`/grants/${encodeURIComponent(g.id)}/revoke`); await refreshAudit() }}>收回</button>
          </div>)}
        </div>}

        <div className="dialog-subtitle">
          <span>近期操作与确认记录</span>
          <button type="button" className="mini" onClick={() => void refreshAudit()}>刷新</button>
        </div>

        <ul className="audit-list">
          {readableAudit.length === 0 && <li className="audit-empty">暂无操作记录。</li>}
          {readableAudit.map(({ ev, info }) => <li key={ev.id}>
            <div className="audit-icon">
              {ev.eventType.startsWith('browser.blind') ? <Lock size={14} /> : ev.eventType.startsWith('browser.') ? <Globe size={14} /> : <ShieldCheck size={14} />}
            </div>
            <div className="audit-body">
              <strong>{info.title}</strong>
              <small>{info.detail} · {formatRelativeTime(ev.createdAt)}</small>
            </div>
          </li>)}
        </ul>
      </div>}

      {tab === 'status' && <div className="drawer-list-wrap">
        <dl style={{ marginTop: 4 }}>
          <dt>服务连接</dt><dd>{online ? '正常' : '正在重连'}</dd>
          <dt>AI 服务</dt><dd>{state.configured ? '已就绪' : '待配置'}</dd>
          <dt>执行方式</dt><dd>{state.executionMode === 'autonomous' ? '自动完成（高风险操作先确认）' : '每步执行前先确认'}</dd>
          <dt>云端浏览器</dt><dd>{state.browserConfigured ? '已就绪' : '未开启'}</dd>
          <dt>安全隔离</dt><dd>{state.isolationLevel === 'container-sandbox' ? '独立环境运行' : state.isolationLevel === 'sandbox-unavailable' ? '工作环境异常' : '本机确认模式'}</dd>
          <dt>近期对话</dt><dd>{state.jobs.length} 条</dd>
        </dl>
        <button type="button" className="secondary full-btn" onClick={onOpenSettings}>
          <Settings2 size={15} />打开设置
        </button>
      </div>}
    </div>
  </aside>
}
