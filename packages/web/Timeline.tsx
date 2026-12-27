import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown, Check, ChevronDown, ChevronUp, CircleStop, Code2, CornerDownRight, Download, ExternalLink, Eye, FileText, Globe, History, ShieldQuestion, X,
} from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Approval, Job, JobMediaArtifact, ToolActivity } from '../shared/protocol.ts'
import {
  computeTimelineBrowserPlan,
  extractHost,
  formatBrowserSummaryLabel,
  isJobActive,
  MAX_ACTIVE_LIVE_CARDS,
  type AggregatedBrowserCard,
  type TurnBrowserPlan,
} from './browser-cards.ts'
import type { LiveBrowserFrame } from './BrowserModals.tsx'
import { requestId, type GetArtifact, type Post, type SteerNote } from './client.ts'
import { InkOrb, InkStaticMark } from './InkOrb.tsx'

const statusLabels = {
  queued: '排队中', running: '正在处理', waiting: '等待确认',
  completed: '已完成', failed: '执行失败', cancelled: '已停止',
}

const waitingReasonLabels = {
  approval: '等待你确认',
  takeover: '等待你操作浏览器',
  blind_input: '等待安全输入',
  device: '等待电脑端响应',
} as const

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split(/(?<!\\)\|/)
}

const TABLE_DELIM_CELL = /^\s*:?-{2,}:?\s*$/

/**
 * Tolerates a common LLM off-by-one bug where a Markdown table's separator row
 * (`|---|---|...|`) has a different column count than its header row, which causes
 * strict GFM parsers to reject the entire table as raw pipe text.
 */
function normalizeMarkdownTables(md: string): string {
  const lines = md.split('\n')
  let inFence = false
  let fenceMarker = ''
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/)
    if (fenceMatch) {
      if (!inFence) {
        inFence = true
        fenceMarker = fenceMatch[1]![0]!
      } else if (fenceMatch[1]![0] === fenceMarker) {
        inFence = false
        fenceMarker = ''
      }
      continue
    }
    if (inFence) continue
    const next = lines[i + 1]!
    if (!line.includes('|') || !next.includes('|')) continue
    const delimCells = splitTableRow(next)
    if (delimCells.length < 2 || !delimCells.every(c => TABLE_DELIM_CELL.test(c))) continue
    const headerCells = splitTableRow(line)
    if (headerCells.length < 2) continue
    if (delimCells.length !== headerCells.length) {
      const normalized = headerCells.map((_, idx) => {
        const existing = delimCells[idx]?.trim()
        return existing && TABLE_DELIM_CELL.test(existing) ? existing : '---'
      })
      lines[i + 1] = `| ${normalized.join(' | ')} |`
    }
  }
  return lines.join('\n')
}

const Reply = memo(function Reply({ text }: { text: string }) {
  const normalized = normalizeMarkdownTables(text)
  return <div className="reply">
    <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
      img: ({ alt }) => alt,
      a: ({ href, children }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
        : <>{children}</>,
      table: ({ children }) => <div className="table-wrap"><table>{children}</table></div>,
    }}>{normalized}</Markdown>
  </div>
})

export type OpenBrowserTarget = {
  tabId?: string | null
  url?: string | null
}

function BrowserPreviewCard({ card, active, liveFrame, isLiveStreaming, getArtifact, onOpenBrowserPreview }: {
  card: AggregatedBrowserCard
  active: boolean
  liveFrame?: LiveBrowserFrame | null
  isLiveStreaming?: boolean
  getArtifact: GetArtifact
  onOpenBrowserPreview?: (target?: OpenBrowserTarget) => void
}) {
  const { artifact } = card
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    if (!artifact) return
    let cancelled = false
    setFailed(false)
    void getArtifact(artifact.id).then(res => {
      if (cancelled) return
      if (res && res.content.startsWith('data:image/')) {
        setSrc(res.content)
      } else {
        setFailed(true)
      }
    })
    return () => { cancelled = true }
  }, [artifact?.id, artifact?.createdAt, getArtifact])

  // Historical completed turns ALWAYS keep their own saved screenshot and NEVER get overwritten by a later live frame or about:blank.
  const liveMatchesTab = active
    && !!liveFrame
    && !!liveFrame.src
    && liveFrame.url !== 'about:blank'
    && (!card.tabId || !liveFrame.tabId || liveFrame.tabId === card.tabId)
  const useLive = liveMatchesTab && (!artifact || isLiveStreaming || liveFrame.timestamp >= artifact.createdAt)
  const displaySrc = useLive ? liveFrame!.src : src
  const displayUrl = (useLive && liveFrame?.url) ? liveFrame.url : (card.pageUrl || artifact?.pageUrl || null)
  const displayTitle = (useLive && liveFrame?.title)
    ? liveFrame.title
    : (card.title || artifact?.title || artifact?.label || '')
  const host = extractHost(displayUrl)
  const heading = displayTitle || host || '远程浏览器'
  const pagesBadge = !active && card.visitCount > 1 ? ` · ${card.visitCount} 页` : ''
  const subtitle = useLive
    ? (host ? `实时同步 · ${host}` : '实时同步')
    : (host ? `${host}${pagesBadge}` : (active ? '正在加载页面…' : '页面预览'))

  const openTarget = () => {
    if (onOpenBrowserPreview) {
      onOpenBrowserPreview({ tabId: card.tabId ?? (useLive ? liveFrame?.tabId : null), url: displayUrl })
    } else {
      setExpanded(v => !v)
    }
  }

  return <div className="browser-card">
    <div className="browser-card-head">
      <span className="browser-card-badge" aria-hidden="true"><Globe size={16} /></span>
      <div className="browser-card-meta">
        <strong title={heading}>{heading}</strong>
        <span title={displayUrl || subtitle}>{subtitle}</span>
      </div>
    </div>
    <div
      className={`browser-card-thumb ${expanded ? 'expanded' : ''}`}
      onClick={openTarget}
      title={onOpenBrowserPreview ? '点击大屏打开并定位到此标签页' : '点击切换大图'}
    >
      {displaySrc
        ? <img src={displaySrc} alt={heading} loading="lazy" />
        : <div className="browser-card-skeleton">{failed ? '预览图不可用' : (active ? '正在加载实时画面…' : '加载页面预览…')}</div>}
    </div>
    <button
      type="button"
      className="browser-card-btn"
      onClick={openTarget}
    >
      {onOpenBrowserPreview ? '大屏查看' : (expanded ? '收起大图' : '查看完整截图')}
    </button>
  </div>
}

function CollapsedBrowserSummary({ plan, getArtifact, onOpenBrowserPreview }: {
  plan: TurnBrowserPlan
  getArtifact: GetArtifact
  onOpenBrowserPreview?: (target?: OpenBrowserTarget) => void
}) {
  const [expanded, setExpanded] = useState(false)
  const latest = plan.cards[plan.cards.length - 1]
  const summaryText = formatBrowserSummaryLabel(plan)
  const hasRealPage = plan.cards.some(c => Boolean(c.pageUrl || c.tabId))

  return <div className="browser-summary-wrap">
    <div className="browser-summary-bar">
      <span className="browser-summary-icon" aria-hidden="true"><Globe size={14} /></span>
      <span className="browser-summary-text" title={summaryText}>{summaryText}</span>
      <div className="browser-summary-actions">
        {plan.cards.length > 0 && <button
          type="button"
          className="browser-summary-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          {expanded ? <><ChevronUp size={13} />收起预览</> : <><ChevronDown size={13} />查看预览</>}
        </button>}
        {onOpenBrowserPreview && hasRealPage && <button
          type="button"
          className="browser-summary-open"
          onClick={() => onOpenBrowserPreview({ tabId: latest?.tabId ?? null, url: latest?.pageUrl ?? null })}
        >
          <ExternalLink size={12} />打开浏览器
        </button>}
      </div>
    </div>
    {expanded && plan.cards.length > 0 && <div className="browser-card-grid">
      {plan.cards.map(card => (
        <BrowserPreviewCard
          key={card.key}
          card={card}
          active={false}
          getArtifact={getArtifact}
          onOpenBrowserPreview={onOpenBrowserPreview}
        />
      ))}
    </div>}
  </div>
}

function Permission({ item, waiting, post, getArtifact }: {
  item: Approval
  waiting: boolean
  post: Post
  getArtifact: GetArtifact
}) {
  const isMarkdown = /\.(md|markdown)$/i.test(item.target)
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [rawView, setRawView] = useState(!isMarkdown)
  const [content, setContent] = useState<string | null>(null)
  const [mimeType, setMimeType] = useState<string>('')
  const [loadingArtifact, setLoadingArtifact] = useState(false)
  const decisionKeyRef = useRef<{ decision: 'allow' | 'deny'; key: string } | null>(null)

  const pending = waiting && !item.decision
  const result = item.decision === 'allow'
    ? '已允许'
    : item.decision === 'deny'
      ? '已拒绝'
      : item.decision === 'expired'
        ? '已超时'
        : '已失效'

  useEffect(() => {
    if (!expanded || !item.artifactId || content !== null) return
    let cancelled = false
    setLoadingArtifact(true)
    void getArtifact(item.artifactId).then(artifact => {
      if (cancelled) return
      setContent(artifact ? artifact.content : '无法加载完整预览内容')
      setMimeType(artifact ? artifact.mimeType : '')
      setLoadingArtifact(false)
    })
    return () => { cancelled = true }
  }, [expanded, item.artifactId, content, getArtifact])

  const decide = async (decision: 'allow' | 'deny') => {
    setBusy(true)
    if (!decisionKeyRef.current || decisionKeyRef.current.decision !== decision) {
      decisionKeyRef.current = { decision, key: requestId() }
    }
    await post(
      '/approvals/' + item.id,
      { decision, actionHash: item.actionHash },
      decisionKeyRef.current.key,
    )
    setBusy(false)
  }

  const isTimedGrant = item.kind === 'mcp.call'
    || item.target.startsWith('credential://')
    || item.summary.includes('15 分钟')
  const allowLabel = isTimedGrant ? '允许 15 分钟' : '仅允许本次'

  return <details className="permission" open={pending}>
    <summary><ShieldQuestion size={17} />{pending ? '请确认 · ' : result + ' · '}<bdi>{item.title}</bdi></summary>
    <p className="summary-line">{item.summary}</p>
    {item.artifactId && <div className="artifact-box">
      <div className="artifact-bar">
        <button type="button" className="artifact-toggle" onClick={() => setExpanded(v => !v)}>
          <FileText size={15} />{expanded ? '收起完整内容' : '查看完整内容'}
        </button>
        {expanded && isMarkdown && !loadingArtifact && <button
          type="button"
          className="artifact-mode"
          onClick={() => setRawView(v => !v)}
        >
          {rawView ? <><Eye size={14} />排版预览</> : <><Code2 size={14} />查看原文</>}
        </button>}
      </div>
      {expanded && (
        loadingArtifact
          ? <pre dir="ltr">加载中…</pre>
          : mimeType.startsWith('image/') && content?.startsWith('data:image/')
            ? <img src={content} alt="预览截图" style={{ maxWidth: '100%', borderRadius: 10, marginTop: 6, border: '1px solid var(--line)' }} />
            : isMarkdown && !rawView
              ? <div className="artifact-md"><Reply text={content ?? ''} /></div>
              : <pre dir="ltr">{content}</pre>
      )}
    </div>}
    {pending && <div className="choices">
      <button disabled={busy} onClick={() => decide('deny')}><X size={15} />拒绝</button>
      <button className="primary" disabled={busy} onClick={() => decide('allow')}><Check size={15} />{allowLabel}</button>
    </div>}
  </details>
}

const time = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
})

function runningStatusText(activities: ToolActivity[]): string {
  const latest = activities.findLast(a => a.status === 'running') ?? activities.at(-1)
  if (!latest) return '正在思考'
  const name = latest.tool.toLowerCase()
  if (name === 'browser_open') return '正在打开网页'
  if (name === 'browser_upload') return '正在上传文件'
  if (name === 'browser_screenshot') return '正在截取页面'
  if (name.startsWith('browser_')) return '正在查看网页'
  if (name === 'web_search' || name === 'web_fetch') return '正在查找资料'
  if (name.startsWith('computer_')) return '正在协助操作电脑'
  if (name.startsWith('memory_')) return '正在整理记忆'
  if (name.startsWith('schedule_')) return '正在安排定时任务'
  if (name === 'deliver_file') return '正在准备文件'
  if (name === 'write' || name === 'edit') return '正在整理内容'
  if (name === 'read' || name === 'ls' || name === 'find' || name === 'grep') return '正在查看资料'
  if (name === 'sub_run') return '正在并行分析'
  return statusLabels.running
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

function DeliverableCard({ item, getArtifact }: { item: JobMediaArtifact; getArtifact: GetArtifact }) {
  const [expanded, setExpanded] = useState(false)
  const [content, setContent] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const canPreview = item.mimeType.startsWith('text/') || item.mimeType.startsWith('image/') || item.mimeType.startsWith('application/json')
  const isMarkdown = item.mimeType.includes('markdown') || (item.filename || '').toLowerCase().endsWith('.md')

  useEffect(() => {
    if (!expanded || content !== null || !canPreview) return
    let cancelled = false
    setLoading(true)
    void getArtifact(item.id).then(res => {
      if (cancelled) return
      setLoading(false)
      setContent(res?.content ?? '无法加载预览')
    })
    return () => { cancelled = true }
  }, [expanded, content, canPreview, getArtifact, item.id])

  return <div className="deliverable-card">
    <div className="deliverable-head">
      <div className="deliverable-icon"><FileText size={17} /></div>
      <div className="deliverable-meta">
        <strong>{item.title || item.filename || '任务交付物'}</strong>
        <small>
          {item.filename ? `${item.filename} · ` : ''}
          {formatBytes(item.byteSize)}
          {item.byteSize ? ' · ' : ''}
          {time.format(item.createdAt)}
        </small>
      </div>
      <div className="deliverable-actions">
        {canPreview && (
          <button type="button" className="mini" onClick={() => setExpanded(v => !v)}>
            <Eye size={13} />{expanded ? '收起' : '预览'}
          </button>
        )}
        <a className="mini primary-link" href={`/api/artifacts/${item.id}/download`} download={item.filename || undefined}>
          <Download size={13} />下载
        </a>
      </div>
    </div>
    {expanded && canPreview && <div className="deliverable-preview">
      {loading
        ? <pre dir="ltr">加载预览中…</pre>
        : item.mimeType.startsWith('image/') && content?.startsWith('data:image/')
          ? <img src={content} alt={item.title || '交付图片'} style={{ maxWidth: '100%', borderRadius: 8 }} />
          : isMarkdown
            ? <div className="artifact-md"><Reply text={content ?? ''} /></div>
            : <pre dir="ltr">{content}</pre>}
    </div>}
  </div>
}

const Turn = memo(function Turn({ job, activities, steers, browserPlan, post, getArtifact, onOpenBrowserPreview, liveBrowserFrame, isLiveStreaming, forceShowBrowserCard }: {
  job: Job
  activities: ToolActivity[]
  steers: SteerNote[]
  browserPlan: TurnBrowserPlan
  post: Post
  getArtifact: GetArtifact
  onOpenBrowserPreview?: (target?: OpenBrowserTarget) => void
  liveBrowserFrame?: LiveBrowserFrame | null
  isLiveStreaming?: boolean
  forceShowBrowserCard?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [showAllActiveCards, setShowAllActiveCards] = useState(false)
  const cancelKeyRef = useRef<string | null>(null)
  const active = isJobActive(job.status)
  const cancel = async () => {
    setBusy(true)
    cancelKeyRef.current ??= requestId()
    await post('/jobs/' + job.id + '/cancel', {}, cancelKeyRef.current)
    setBusy(false)
  }

  // Build active live cards only while the turn is running/waiting; completed turns use CollapsedBrowserSummary below reply.
  let activeCards: AggregatedBrowserCard[] = []
  if (browserPlan.mode === 'active') {
    activeCards = [...browserPlan.cards]
    if (forceShowBrowserCard) {
      if (liveBrowserFrame && liveBrowserFrame.url && liveBrowserFrame.url !== 'about:blank') {
        const liveTabId = liveBrowserFrame.tabId ?? null
        const alreadyTracked = activeCards.some(c =>
          (liveTabId && c.tabId === liveTabId)
          || (!c.tabId && activeCards.length === 1),
        )
        if (!alreadyTracked) {
          activeCards.push({
            key: `live:${liveTabId || job.id}`,
            tabId: liveTabId,
            pageUrl: liveBrowserFrame.url,
            host: extractHost(liveBrowserFrame.url),
            title: liveBrowserFrame.title || null,
            artifact: null,
            visitCount: 1,
          })
        }
      } else if (activeCards.length === 0) {
        activeCards.push({
          key: `live-init:${job.id}`,
          tabId: null,
          pageUrl: null,
          host: '',
          title: null,
          artifact: null,
          visitCount: 1,
        })
      }
    }
  }

  // Keep live view clean: prioritize the active/latest cards (max 2 by default) so multi-page research never floods the chat.
  let visibleActiveCards = activeCards
  let hiddenActiveCount = 0
  if (activeCards.length > MAX_ACTIVE_LIVE_CARDS && !showAllActiveCards) {
    const liveTabId = liveBrowserFrame?.tabId ?? null
    const prioritized: AggregatedBrowserCard[] = []
    const liveCard = liveTabId ? activeCards.find(c => c.tabId === liveTabId) : null
    if (liveCard) prioritized.push(liveCard)
    for (let i = activeCards.length - 1; i >= 0 && prioritized.length < MAX_ACTIVE_LIVE_CARDS; i--) {
      const candidate = activeCards[i]!
      if (!prioritized.includes(candidate)) prioritized.push(candidate)
    }
    visibleActiveCards = prioritized
    hiddenActiveCount = activeCards.length - visibleActiveCards.length
  }

  const statusText = job.status === 'running'
    ? runningStatusText(activities)
    : job.status === 'waiting' && job.waitingReason
      ? waitingReasonLabels[job.waitingReason]
      : statusLabels[job.status]

  return <article data-job-id={job.id}>
    <time dateTime={new Date(job.createdAt).toISOString()}>{time.format(job.createdAt)}</time>
    <div className="question">{job.prompt}</div>
    {steers.length > 0 && <div className="steer-list" aria-label="实时插话纠偏">
      {steers.map((s, idx) => (
        <div key={idx} className="steer-note"><CornerDownRight size={13} /><span>插话：{s.note}</span></div>
      ))}
    </div>}
    <div className="turn-head">
      {active
        ? <InkOrb mood={job.status === 'waiting' ? 'waiting' : 'working'} size={28} />
        : <InkStaticMark size={24} mood={job.status === 'failed' ? 'error' : 'idle'} />}
      <strong>Dao</strong>
      <span className={job.status}>{statusText}</span>
      {active && <button disabled={busy} onClick={cancel}><CircleStop size={15} />停止</button>}
    </div>
    {visibleActiveCards.length > 0 && <div className="browser-active-section">
      <div className="browser-card-grid">
        {visibleActiveCards.map(card => (
          <BrowserPreviewCard
            key={card.key}
            card={card}
            active={active}
            liveFrame={liveBrowserFrame}
            isLiveStreaming={isLiveStreaming}
            getArtifact={getArtifact}
            onOpenBrowserPreview={onOpenBrowserPreview}
          />
        ))}
      </div>
      {(hiddenActiveCount > 0 || (showAllActiveCards && activeCards.length > MAX_ACTIVE_LIVE_CARDS)) && (
        <button
          type="button"
          className="browser-overflow-btn"
          onClick={() => setShowAllActiveCards(v => !v)}
        >
          {showAllActiveCards
            ? <><ChevronUp size={13} />收起其余标签页</>
            : <><ChevronDown size={13} />还有 {hiddenActiveCount} 个浏览中的页面</>}
        </button>
      )}
    </div>}
    {job.output && <Reply text={job.output} />}
    {(job.deliverables?.length ?? 0) > 0 && <div className="deliverable-list">
      {job.deliverables!.map(d => <DeliverableCard key={d.id} item={d} getArtifact={getArtifact} />)}
    </div>}
    {browserPlan.mode === 'collapsed' && (
      <CollapsedBrowserSummary
        plan={browserPlan}
        getArtifact={getArtifact}
        onOpenBrowserPreview={onOpenBrowserPreview}
      />
    )}
    {job.approvals.map(item =>
      <Permission key={item.id} item={item} waiting={job.status === 'waiting'} post={post} getArtifact={getArtifact} />,
    )}
    {job.error && <p role="alert">{job.error}</p>}
  </article>
})

const EMPTY_BROWSER_PLAN: TurnBrowserPlan = { mode: 'none', cards: [], totalVisits: 0, mergedTurns: 0 }

export function Timeline({ jobs, activities, steers, hasMore, loadingMore, loadMore, post, getArtifact, onOpenBrowserPreview, liveBrowserFrame, browserStreaming, activeBrowserJobId }: {
  jobs: Job[]
  activities: Record<string, ToolActivity[]>
  steers: Record<string, SteerNote[]>
  hasMore: boolean
  loadingMore: boolean
  loadMore: () => void
  post: Post
  getArtifact: GetArtifact
  onOpenBrowserPreview?: (target?: OpenBrowserTarget) => void
  liveBrowserFrame?: LiveBrowserFrame | null
  browserStreaming?: boolean
  activeBrowserJobId?: string | null
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const [paused, setPaused] = useState(false)
  const browserPlans = useMemo(
    () => computeTimelineBrowserPlan(jobs, activeBrowserJobId),
    [jobs, activeBrowserJobId],
  )
  useLayoutEffect(() => {
    const el = scroll.current!
    if (!paused) el.scrollTop = el.scrollHeight
  }, [jobs, activities, steers, paused])

  return <div className="history">
    <div className="scroller" ref={scroll} onScroll={({ currentTarget: el }) => {
      setPaused(el.scrollHeight - el.scrollTop - el.clientHeight > 60)
    }}>
      <div className="column" role="log" aria-label="对话">
        {hasMore && <div className="load-more">
          <button disabled={loadingMore} onClick={loadMore}>
            <History size={15} />{loadingMore ? '加载中…' : '加载更早对话'}
          </button>
        </div>}
        {jobs.map(job => (
          <Turn
            key={job.id}
            job={job}
            activities={activities[job.id] ?? []}
            steers={steers[job.id] ?? []}
            browserPlan={browserPlans.get(job.id) ?? EMPTY_BROWSER_PLAN}
            post={post}
            getArtifact={getArtifact}
            onOpenBrowserPreview={onOpenBrowserPreview}
            liveBrowserFrame={job.id === activeBrowserJobId ? liveBrowserFrame : null}
            isLiveStreaming={job.id === activeBrowserJobId && !!browserStreaming}
            forceShowBrowserCard={job.id === activeBrowserJobId}
          />
        ))}
      </div>
    </div>
    {paused && <button className="latest" onClick={() => setPaused(false)}><ArrowDown size={16} />回到最新</button>}
  </div>
}
