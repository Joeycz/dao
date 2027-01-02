import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ArrowDown, Check, CircleStop, Clock, Code2, CornerDownRight, Download, Eye, FileText, Globe, History, RotateCcw, ShieldCheck, ShieldQuestion, X,
} from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Approval, Job, JobAttachment, JobMediaArtifact, ToolActivity } from '../shared/protocol.ts'
import { computeTimelineAnnotations, type TimelineTurnAnnotation } from '../shared/timeline-episodes.ts'
import {
  computeTimelineBrowserPlan,
  extractHost,
  isJobActive,
  shouldUseLiveBrowserFrame,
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

export const Reply = memo(function Reply({ text }: { text: string }) {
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
  openInNewTab?: boolean
}

function AggregatedBrowserCardView({ jobId, plan, active, liveFrame, isLiveStreaming, forceShowBrowserCard, multiActiveBrowsers, allowUnboundLive, getArtifact, onOpenBrowserPreview }: {
  jobId: string
  plan: TurnBrowserPlan
  active: boolean
  liveFrame?: LiveBrowserFrame | null
  isLiveStreaming?: boolean
  forceShowBrowserCard?: boolean
  multiActiveBrowsers?: boolean
  allowUnboundLive?: boolean
  getArtifact: GetArtifact
  onOpenBrowserPreview?: (target?: OpenBrowserTarget) => void
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const [inView, setInView] = useState(() => typeof IntersectionObserver === 'undefined' || active)
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)
  const [retryTick, setRetryTick] = useState(0)
  const [expanded, setExpanded] = useState(false)

  useEffect(() => {
    if (inView || typeof IntersectionObserver === 'undefined') return
    const el = wrapRef.current
    if (!el) return
    const obs = new IntersectionObserver(entries => {
      if (entries.some(e => e.isIntersecting)) {
        setInView(true)
        obs.disconnect()
      }
    }, { rootMargin: '250px' })
    obs.observe(el)
    return () => obs.disconnect()
  }, [inView])

  const selected = useMemo<AggregatedBrowserCard | null>(() => {
    if (active && liveFrame?.tabId) {
      const liveMatch = plan.cards.find(c => c.tabId === liveFrame.tabId)
      if (liveMatch) return liveMatch
    }
    if (plan.cards[0]) return plan.cards[0]
    if (active && forceShowBrowserCard) {
      if (allowUnboundLive && liveFrame && liveFrame.url && liveFrame.url !== 'about:blank') {
        return {
          key: `live:${liveFrame.tabId || jobId}`,
          tabId: liveFrame.tabId ?? null,
          pageUrl: liveFrame.url,
          host: extractHost(liveFrame.url),
          title: liveFrame.title || null,
          artifact: null,
          visitCount: 1,
          lastVisitedAt: liveFrame.timestamp,
        }
      }
      // Do NOT hijack a pre-existing tab from an earlier/parallel job before this job creates its own tab artifact.
      return {
        key: `pending:${jobId}`,
        tabId: null,
        pageUrl: null,
        host: '',
        title: null,
        artifact: null,
        visitCount: 0,
        lastVisitedAt: 0,
      }
    }
    return null
  }, [plan.cards, active, forceShowBrowserCard, allowUnboundLive, liveFrame?.tabId, liveFrame?.url, liveFrame?.title, liveFrame?.timestamp, jobId])

  const artifact = selected?.artifact ?? null

  useEffect(() => {
    if (!artifact) {
      setSrc(null)
      setFailed(false)
      return
    }
    if (!inView && !active) return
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
  }, [artifact?.id, artifact?.createdAt, inView, active, retryTick, getArtifact])

  if (!selected) return null

  const liveMatchesTab = shouldUseLiveBrowserFrame({
    active,
    selected,
    liveFrame,
    multiActiveBrowsers,
    allowUnboundLive,
  })
  const useLive = liveMatchesTab && (!artifact || isLiveStreaming || liveFrame!.timestamp >= artifact.createdAt)
  const displaySrc = useLive ? liveFrame!.src : src
  const displayUrl = (useLive && liveFrame?.url) ? liveFrame.url : (selected.pageUrl || artifact?.pageUrl || null)
  const displayTitle = (useLive && liveFrame?.title)
    ? liveFrame.title
    : (selected.title || artifact?.title || artifact?.label || '')
  const host = extractHost(displayUrl)
  const heading = displayTitle || host || '远程浏览器'
  const subtitle = useLive
    ? (host ? `实时同步 · ${host}` : '实时同步')
    : (host || (active ? '正在加载页面…' : '页面预览'))

  const openTarget = () => {
    if (onOpenBrowserPreview) {
      if (active) {
        onOpenBrowserPreview({ tabId: selected.tabId ?? (useLive ? liveFrame?.tabId : null), url: displayUrl })
      } else if (displayUrl && /^https?:\/\//i.test(displayUrl)) {
        onOpenBrowserPreview({ url: displayUrl, openInNewTab: true })
      } else {
        onOpenBrowserPreview()
      }
    } else {
      setExpanded(v => !v)
    }
  }

  return <div className="browser-card-wrap" ref={wrapRef}>
    <div className="browser-card">
      <div className="browser-card-head">
        <span className="browser-card-badge" aria-hidden="true"><Globe size={16} /></span>
        <div className="browser-card-meta">
          <strong title={heading}>{heading}</strong>
          <span title={displayUrl || subtitle}>{subtitle}</span>
        </div>
      </div>
      <div
        className={`browser-card-thumb ${expanded ? 'expanded' : ''}`}
        onClick={() => {
          if (failed && artifact) {
            setRetryTick(v => v + 1)
          } else {
            openTarget()
          }
        }}
        title={failed ? '点击重新加载预览图' : (onOpenBrowserPreview ? '点击大屏打开云端浏览器' : '点击切换大图')}
      >
        {displaySrc
          ? <img src={displaySrc} alt={heading} loading="lazy" />
          : <div className="browser-card-skeleton">{failed ? '预览图加载失败 · 点击重试' : (active ? '正在加载实时画面…' : '加载页面预览…')}</div>}
      </div>
      <button
        type="button"
        className="browser-card-btn"
        onClick={openTarget}
      >
        {onOpenBrowserPreview ? '大屏查看' : (expanded ? '收起大图' : '查看完整截图')}
      </button>
    </div>
  </div>
}

export function formatAlwaysAllowScope(label?: string | null): string {
  const clean = (label || '').trim()
  if (!clean) return ''
  return clean.replace(/^始终允许\s*/, '') || clean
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
  const decisionKeyRef = useRef<{ decision: 'allow' | 'deny'; alwaysAllow: boolean; key: string } | null>(null)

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

  const decide = async (decision: 'allow' | 'deny', alwaysAllow = false) => {
    setBusy(true)
    if (
      !decisionKeyRef.current
      || decisionKeyRef.current.decision !== decision
      || decisionKeyRef.current.alwaysAllow !== alwaysAllow
    ) {
      decisionKeyRef.current = { decision, alwaysAllow, key: requestId() }
    }
    await post(
      '/approvals/' + item.id,
      { decision, actionHash: item.actionHash, ...(alwaysAllow ? { alwaysAllow: true } : {}) },
      decisionKeyRef.current.key,
    )
    setBusy(false)
  }

  const isTimedGrant = item.kind === 'mcp.call'
    || item.target.startsWith('credential://')
    || item.summary.includes('15 分钟')
  const allowLabel = isTimedGrant ? '允许 15 分钟' : '仅允许本次'
  const canAlwaysAllow = Boolean(item.alwaysAllowScope && item.alwaysAllowLabel)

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
    {pending && <>
      <div className="choices">
        <button type="button" className="secondary danger-outline" disabled={busy} onClick={() => decide('deny')}><X size={15} />拒绝</button>
        {canAlwaysAllow && (
          <button
            type="button"
            className="approval-always-btn"
            title={item.alwaysAllowLabel ?? undefined}
            disabled={busy}
            onClick={() => decide('allow', true)}
          >
            <ShieldCheck size={15} />始终允许
          </button>
        )}
        <button type="button" className="primary" disabled={busy} onClick={() => decide('allow')}><Check size={15} />{allowLabel}</button>
      </div>
      {canAlwaysAllow && (
        <p className="approval-scope-footnote">
          「始终允许」范围：{formatAlwaysAllowScope(item.alwaysAllowLabel)}
          {item.alwaysAllowSchedules
            ? ' · 可在「设置 → 扩展」随时收回'
            : ' · 仅对你发起的对话生效（后台定时任务不继承），可在「设置 → 扩展」随时收回'}
        </p>
      )}
    </>}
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
  if (name === 'context_compact') return '正在整理上下文'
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

function QuestionAttachments({ items }: { items: JobAttachment[] }) {
  const [expandedId, setExpandedId] = useState<string | null>(null)
  return <div className="question-attachments" aria-label="随消息发送的附件">
    {items.map(att => att.isImage ? (
      <div key={att.id} className={`q-att-img-wrap ${expandedId === att.id ? 'expanded' : ''}`}>
        <img
          src={`/api/uploads/${att.id}/download?inline=1`}
          alt={att.filename}
          loading="lazy"
          onClick={() => setExpandedId(cur => cur === att.id ? null : att.id)}
          title="点击放大/收起图片"
        />
        <a
          className="q-att-img-dl"
          href={`/api/uploads/${att.id}/download`}
          download={att.filename}
          title={`下载 ${att.filename}`}
          aria-label={`下载 ${att.filename}`}
        >
          <Download size={12} />
        </a>
      </div>
    ) : (
      <a
        key={att.id}
        className="q-att-file"
        href={`/api/uploads/${att.id}/download`}
        download={att.filename}
        title={`${att.filename} (${formatBytes(att.byteSize)})`}
      >
        <FileText size={15} aria-hidden="true" />
        <span className="q-att-file-name">{att.filename}</span>
        <small>{formatBytes(att.byteSize)}</small>
        <Download size={13} aria-hidden="true" />
      </a>
    ))}
  </div>
}

const Turn = memo(function Turn({ job, annotation, highlighted, activities, steers, browserPlan, post, getArtifact, onOpenBrowserPreview, liveBrowserFrame, isLiveStreaming, forceShowBrowserCard, multiActiveBrowsers, allowUnboundLive }: {
  job: Job
  annotation: TimelineTurnAnnotation
  highlighted: boolean
  activities: ToolActivity[]
  steers: SteerNote[]
  browserPlan: TurnBrowserPlan
  post: Post
  getArtifact: GetArtifact
  onOpenBrowserPreview?: (target?: OpenBrowserTarget) => void
  liveBrowserFrame?: LiveBrowserFrame | null
  isLiveStreaming?: boolean
  forceShowBrowserCard?: boolean
  multiActiveBrowsers?: boolean
  allowUnboundLive?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [retrying, setRetrying] = useState(false)
  const [retried, setRetried] = useState(false)
  const cancelKeyRef = useRef<string | null>(null)
  const retryKeyRef = useRef<string | null>(null)
  const active = isJobActive(job.status)
  const isSuperseded = job.status === 'cancelled' && Boolean(job.supersededByJobId)
  const retryable = job.status === 'failed' || (job.status === 'cancelled' && !isSuperseded)
  const cancel = async () => {
    setBusy(true)
    cancelKeyRef.current ??= requestId()
    await post('/jobs/' + job.id + '/cancel', {}, cancelKeyRef.current)
    setBusy(false)
  }
  const retry = async () => {
    if (retrying || retried) return
    setRetrying(true)
    retryKeyRef.current ??= requestId()
    const res = await post('/jobs/' + job.id + '/retry', {}, retryKeyRef.current)
    setRetrying(false)
    if (res.status === 'ok') {
      retryKeyRef.current = null
      setRetried(true)
    }
  }

  const statusText = isSuperseded
    ? '已合并到新任务'
    : job.status === 'running'
      ? runningStatusText(activities)
      : job.status === 'waiting' && job.waitingReason
        ? waitingReasonLabels[job.waitingReason]
        : statusLabels[job.status]

  const isScheduled = job.source === 'schedule'
  const scheduleTitle = job.scheduleName?.trim() || '定时任务'

  return <>
    {annotation.showDayDivider && (
      <div className="day-divider" role="separator" aria-label={annotation.dayLabel}>
        <span>{annotation.dayLabel}</span>
      </div>
    )}
    <article data-job-id={job.id} className={highlighted ? 'turn-highlight' : undefined}>
      {annotation.showTime && (
        <time dateTime={new Date(job.createdAt).toISOString()}>{annotation.timeLabel}</time>
      )}
      {isScheduled
        ? <div className="schedule-trigger-pill" aria-label={`定时任务：${scheduleTitle}`}>
            <Clock size={13} aria-hidden="true" />
            <span>定时执行 · {scheduleTitle}</span>
          </div>
        : <div className="question-stack">
            {job.mergedFromJobId && (
              <div className="merged-interjection-pill">
                <CornerDownRight size={12} aria-hidden="true" />
                <span>已停止上一条任务并合并继续</span>
              </div>
            )}
            {(job.attachments?.length ?? 0) > 0 && <QuestionAttachments items={job.attachments!} />}
            {job.prompt && <div className="question">{job.prompt}</div>}
          </div>}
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
        {retryable && !job.error && (
          <button type="button" className="retry-btn" disabled={retrying || retried} onClick={() => void retry()}>
            <RotateCcw size={14} />{retried ? '已重试' : (retrying ? '重试中…' : '重试')}
          </button>
        )}
      </div>
      {browserPlan.mode === 'card' && (
        <AggregatedBrowserCardView
          jobId={job.id}
          plan={browserPlan}
          active={active}
          liveFrame={liveBrowserFrame}
          isLiveStreaming={isLiveStreaming}
          forceShowBrowserCard={forceShowBrowserCard}
          multiActiveBrowsers={multiActiveBrowsers}
          allowUnboundLive={allowUnboundLive}
          getArtifact={getArtifact}
          onOpenBrowserPreview={onOpenBrowserPreview}
        />
      )}
      {job.output && <Reply text={job.output} />}
      {(job.deliverables?.length ?? 0) > 0 && <div className="deliverable-list">
        {job.deliverables!.map(d => <DeliverableCard key={d.id} item={d} getArtifact={getArtifact} />)}
      </div>}
      {job.approvals.map(item =>
        <Permission key={item.id} item={item} waiting={job.status === 'waiting'} post={post} getArtifact={getArtifact} />,
      )}
      {job.error && (
        <div className="turn-error-row" role="alert">
          <p>{job.error}</p>
          {retryable && (
            <button type="button" className="retry-btn" disabled={retrying || retried} onClick={() => void retry()}>
              <RotateCcw size={14} />{retried ? '已重试' : (retrying ? '重试中…' : '重试')}
            </button>
          )}
        </div>
      )}
    </article>
  </>
})

const EMPTY_BROWSER_PLAN: TurnBrowserPlan = { mode: 'none', cards: [], totalVisits: 0, mergedTurns: 0 }
const FALLBACK_ANNOTATION: TimelineTurnAnnotation = {
  dayKey: '',
  dayLabel: '',
  showDayDivider: false,
  showTime: true,
  timeLabel: '',
}

export function Timeline({ jobs, userTimeZone, activities, steers, hasMore, loadingMore, loadMore, post, getArtifact, onOpenBrowserPreview, liveBrowserFrame, browserStreaming, activeBrowserJobIds, interactionBrowserJobId, focusTarget, detachedHistory, onBackToLatest }: {
  jobs: Job[]
  userTimeZone?: string | null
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
  activeBrowserJobIds?: ReadonlySet<string> | null
  interactionBrowserJobId?: string | null
  focusTarget?: { jobId: string; nonce: number } | null
  detachedHistory?: boolean
  onBackToLatest?: () => void
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const [paused, setPaused] = useState(false)
  const [highlightedJobId, setHighlightedJobId] = useState<string | null>(null)
  const browserPlans = useMemo(
    () => computeTimelineBrowserPlan(jobs, activeBrowserJobIds),
    [jobs, activeBrowserJobIds],
  )
  const multiActiveBrowsers = (activeBrowserJobIds?.size ?? 0) > 1
  const annotations = useMemo(
    () => computeTimelineAnnotations(jobs, userTimeZone),
    [jobs, userTimeZone],
  )

  useEffect(() => {
    if (!focusTarget?.jobId) return
    const container = scroll.current
    if (!container) return
    const targetEl = Array.from(container.querySelectorAll<HTMLElement>('article[data-job-id]'))
      .find(el => el.dataset.jobId === focusTarget.jobId)
    if (!targetEl) return
    setPaused(true)
    if (typeof targetEl.scrollIntoView === 'function') {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
    } else {
      container.scrollTop = Math.max(0, targetEl.offsetTop - 80)
    }
    setHighlightedJobId(focusTarget.jobId)
    const timer = window.setTimeout(() => {
      setHighlightedJobId(cur => (cur === focusTarget.jobId ? null : cur))
    }, 2200)
    return () => clearTimeout(timer)
  }, [focusTarget?.jobId, focusTarget?.nonce, jobs])

  useLayoutEffect(() => {
    const el = scroll.current!
    if (!paused && !detachedHistory) el.scrollTop = el.scrollHeight
  }, [jobs, activities, steers, paused, detachedHistory])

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
            annotation={annotations.get(job.id) ?? FALLBACK_ANNOTATION}
            highlighted={highlightedJobId === job.id}
            activities={activities[job.id] ?? []}
            steers={steers[job.id] ?? []}
            browserPlan={browserPlans.get(job.id) ?? EMPTY_BROWSER_PLAN}
            post={post}
            getArtifact={getArtifact}
            onOpenBrowserPreview={onOpenBrowserPreview}
            liveBrowserFrame={activeBrowserJobIds?.has(job.id) ? liveBrowserFrame : null}
            isLiveStreaming={!!activeBrowserJobIds?.has(job.id) && !!browserStreaming}
            forceShowBrowserCard={!!activeBrowserJobIds?.has(job.id)}
            multiActiveBrowsers={multiActiveBrowsers}
            allowUnboundLive={interactionBrowserJobId === job.id}
          />
        ))}
      </div>
    </div>
    {(paused || detachedHistory) && (
      <button
        className="latest"
        onClick={() => {
          if (detachedHistory && onBackToLatest) {
            onBackToLatest()
          }
          setPaused(false)
        }}
      >
        <ArrowDown size={16} />回到最新
      </button>
    )}
  </div>
}
