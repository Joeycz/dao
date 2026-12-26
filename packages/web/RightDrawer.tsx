import { useEffect, useState } from 'react'
import {
  Activity, Globe, Lock, Maximize2, Settings2, ShieldCheck, X,
} from 'lucide-react'
import type { AuditEvent, LiveGrant } from '../shared/protocol.ts'
import { LiveBrowserViewport, type LiveBrowserStreamState } from './BrowserModals.tsx'
import type { ClientState, Post } from './client.ts'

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
        title: `${d.decision === 'allow' ? '已允许一次' : '已拒绝'} · ${String(d.target || '操作')}`,
        detail: `由 ${ev.actor} 确认`,
      }
    case 'browser.blind_input_filled':
      return {
        title: `隐私盲填完成 · ${String(d.origin || '')}`,
        detail: `字段：${Array.isArray(d.filledFields) ? d.filledFields.join(', ') : '凭证'}（未进入模型上下文）`,
      }
    case 'browser.takeover_resolved':
      return {
        title: `远程浏览器人工接管 · ${d.status === 'completed' ? '已交还' : '已取消'}`,
        detail: `操作者：${ev.actor}`,
      }
    case 'browser.sensitive_scrubbed':
      return {
        title: '高敏站点会话已自动清痕',
        detail: `原因：${String(d.reason || 'turn-end')}`,
      }
    case 'grant.issued':
      return {
        title: `限时授权已生效 · [${String(d.kind || '')}] ${String(d.target || '')}`,
        detail: '可随时点击急停撤销',
      }
    case 'grant.revoked':
    case 'grant.revoked_all':
      return {
        title: '限时授权已撤销',
        detail: `操作者：${ev.actor}`,
      }
    case 'computer.local_grant_enabled':
      return {
        title: '本机桌面控制本地授权已开启',
        detail: `设备：${ev.actor}`,
      }
    case 'computer.grant_revoked_remote':
      return {
        title: '本机桌面控制已急停撤销',
        detail: `操作者：${ev.actor}`,
      }
    case 'mcp.called':
      return {
        title: `调用 MCP · ${String(d.serverName || '')}:${String(d.tool || '')}`,
        detail: d.isError ? '返回错误' : '执行成功',
      }
    case 'schedule.gate_skipped':
      return {
        title: `定时巡检跳过（0 Token）· ${String(d.name || '')}`,
        detail: 'Cheap Gate 检测无变化',
      }
    case 'schedule.triggered':
      return {
        title: `定时巡检已触发 · ${String(d.name || '')}`,
        detail: '已入队执行',
      }
    default:
      return null
  }
}

export function RightDrawer({
  state,
  online,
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
        <img src="/dao.svg" width="28" height="28" alt="道" />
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
        <ShieldCheck size={14} />批准记录
      </button>
      <button type="button" role="tab" aria-selected={tab === 'browser'}
        className={tab === 'browser' ? 'active' : ''} onClick={() => onTabChange('browser')}>
        <Globe size={14} />远程浏览器
      </button>
      <button type="button" role="tab" aria-selected={tab === 'status'}
        className={tab === 'status' ? 'active' : ''} onClick={() => onTabChange('status')}>
        <Activity size={14} />运行态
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
            <strong>尚未接入云端浏览器</strong>
            <p>使用 <code>./install.sh docker</code> 启动三容器编排，或设置 <code>DAO_BROWSER_WS_ENDPOINT</code> 即可在此实时查看并接管远程浏览器。</p>
          </div>
        )
      )}

      {tab === 'approvals' && <div className="drawer-list-wrap">
        {grants.length > 0 && <div className="grant-strip">
          <div className="dialog-subtitle" style={{ marginBottom: 6 }}>
            <span>生效中租约 ({grants.length})</span>
            <button type="button" className="mini danger" onClick={async () => { await post('/grants/revoke-all'); await refreshAudit() }}>一键急停</button>
          </div>
          {grants.map(g => <div key={g.id} className="grant-chip">
            <span>[{g.kind}] {g.target}</span>
            <button type="button" className="mini danger" onClick={async () => { await post(`/grants/${encodeURIComponent(g.id)}/revoke`); await refreshAudit() }}>撤销</button>
          </div>)}
        </div>}

        <div className="dialog-subtitle">
          <span>批准与安全审计记录</span>
          <button type="button" className="mini" onClick={() => void refreshAudit()}>刷新</button>
        </div>

        <ul className="audit-list">
          {readableAudit.length === 0 && <li className="audit-empty">暂无批准或安全事件记录。</li>}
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
          <dt>主模型</dt><dd><code>{state.model}</code></dd>
          <dt>可用模型源</dt><dd>{state.providers.length} 个</dd>
          <dt>权限模式</dt><dd>{state.executionMode === 'autonomous' ? '工位全自主' : '写前逐次审批'}</dd>
          <dt>部署环境</dt><dd>{state.deployProfile === 'private-mesh' ? '自建私网' : state.deployProfile === 'docker-local' ? 'Docker 容器' : '本机模式'}</dd>
          <dt>执行隔离</dt><dd>{state.isolationLevel === 'container-sandbox' ? '独立容器沙箱（健康）' : state.isolationLevel === 'sandbox-unavailable' ? '沙箱异常（已阻断）' : '本机非隔离（写前确认）'}</dd>
          <dt>云端浏览器</dt><dd>{state.browserConfigured ? '已接入 CDP' : '未配置'}</dd>
          <dt>当前对话轮次</dt><dd>{state.jobs.length} 轮</dd>
          <dt>历史压缩归档</dt><dd>{state.compactions.length} 次</dd>
        </dl>
        <button type="button" className="secondary full-btn" onClick={onOpenSettings}>
          <Settings2 size={15} />前往完整设置页
        </button>
      </div>}
    </div>
  </aside>
}
