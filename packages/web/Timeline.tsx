import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Archive, ArrowDown, Check, ChevronDown, ChevronRight, CircleStop, Code2, CornerDownRight, Download, Eye, FileText, Globe, History, ShieldQuestion, X,
} from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Approval, CompactionRecord, Job, JobMediaArtifact, ToolActivity } from '../shared/protocol.ts'
import type { LiveBrowserFrame } from './BrowserModals.tsx'
import { requestId, type GetArtifact, type Post, type SteerNote } from './client.ts'

const statusLabels = {
  queued: '排队中', running: '正在处理', waiting: '等待确认',
  completed: '已完成', failed: '执行失败', cancelled: '已停止',
}

const waitingReasonLabels = {
  approval: '等待审批确认',
  takeover: '等待接管浏览器',
  blind_input: '等待隐私盲填',
  device: '等待本机设备响应',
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

function CompactionDivider({ record }: { record: CompactionRecord }) {
  return <details className="compaction-divider">
    <summary>
      <Archive size={14} />
      <span>已自动归档并压缩较早上下文</span>
      <small>{record.archiveFile}</small>
    </summary>
    <div className="compaction-body"><Reply text={record.summary} /></div>
  </details>
}

function BrowserPreviewCard({ artifact, active, liveFrame, isLiveStreaming, getArtifact, onOpenBrowserPreview }: {
  artifact: JobMediaArtifact | null
  active: boolean
  liveFrame?: LiveBrowserFrame | null
  isLiveStreaming?: boolean
  getArtifact: GetArtifact
  onOpenBrowserPreview?: () => void
}) {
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
  }, [artifact?.id, getArtifact])

  const useLive = !!liveFrame && (!artifact || isLiveStreaming || liveFrame.timestamp >= artifact.createdAt)
  const displaySrc = useLive ? liveFrame!.src : src
  const titleSuffix = useLive && liveFrame?.title
    ? ` · ${liveFrame.title}`
    : (artifact?.label ? ` · ${artifact.label}` : ' · 页面截图预览')
  const subtitle = active && isLiveStreaming
    ? `正在浏览${liveFrame?.title ? ` · ${liveFrame.title}` : ''}`
    : isLiveStreaming && liveFrame
      ? `实时同步${liveFrame.title ? ` · ${liveFrame.title}` : ''}`
      : `${active ? '执行中' : '已完成'}${titleSuffix}`

  return <div className="browser-card">
    <div className="browser-card-head">
      <span className="browser-card-badge" aria-hidden="true"><Globe size={16} /></span>
      <div className="browser-card-meta">
        <strong>Browser</strong>
        <span>{subtitle}</span>
      </div>
    </div>
    <div
      className={`browser-card-thumb ${expanded ? 'expanded' : ''}`}
      onClick={() => onOpenBrowserPreview ? onOpenBrowserPreview() : setExpanded(v => !v)}
      title={onOpenBrowserPreview ? '点击打开远程浏览器实时预览' : '点击切换大图'}
    >
      {displaySrc
        ? <img src={displaySrc} alt="远程浏览器页面预览" loading="lazy" />
        : <div className="browser-card-skeleton">{failed ? '预览图不可用' : (active ? '正在加载实时画面…' : '加载页面预览…')}</div>}
    </div>
    <button
      type="button"
      className="browser-card-btn"
      onClick={() => onOpenBrowserPreview ? onOpenBrowserPreview() : setExpanded(v => !v)}
    >
      {onOpenBrowserPreview ? '打开预览' : (expanded ? '收起大图' : '查看完整截图')}
    </button>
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

  return <details className="permission" open={pending}>
    <summary><ShieldQuestion size={17} />{pending ? '请求 · ' : result + ' · '}<bdi>{item.title}</bdi></summary>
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
          {rawView ? <><Eye size={14} />渲染预览</> : <><Code2 size={14} />查看原文</>}
        </button>}
      </div>
      {expanded && (
        loadingArtifact
          ? <pre dir="ltr">加载预览中…</pre>
          : mimeType.startsWith('image/') && content?.startsWith('data:image/')
            ? <img src={content} alt="预览截图" style={{ maxWidth: '100%', borderRadius: 10, marginTop: 6, border: '1px solid var(--line)' }} />
            : isMarkdown && !rawView
              ? <div className="artifact-md"><Reply text={content ?? ''} /></div>
              : <pre dir="ltr">{content}</pre>
      )}
    </div>}
    {pending && <div className="choices">
      <button disabled={busy} onClick={() => decide('deny')}><X size={15} />拒绝</button>
      <button className="primary" disabled={busy} onClick={() => decide('allow')}><Check size={15} />允许一次</button>
    </div>}
  </details>
}

const time = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
})

function runningStatusText(activities: ToolActivity[]): string {
  const latest = activities.findLast(a => a.status === 'running') ?? activities.at(-1)
  if (!latest) return statusLabels.running
  const name = latest.tool.toLowerCase()
  if (name.startsWith('browser_')) return '正在浏览网页'
  if (name === 'web_search' || name === 'web_fetch') return '正在检索资料'
  if (name.startsWith('computer_')) return '正在操作桌面'
  if (name.startsWith('memory_')) return '正在整理记忆'
  if (name === 'sub_run') return '正在处理子任务'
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

function ThinkingPanel({ thinking, active }: { thinking: string; active: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const paragraphs = thinking
    .split(/\n{2,}/)
    .map(p => p.trim())
    .filter(Boolean)
  if (paragraphs.length === 0) return null
  const latestLine = (paragraphs.at(-1) ?? '').replace(/\s+/g, ' ').trim()
  const preview = latestLine.length > 52 ? `${latestLine.slice(0, 52)}…` : latestLine

  return <div className={`thinking-panel ${expanded ? 'open' : ''}`}>
    <button
      type="button"
      className="thinking-toggle"
      aria-expanded={expanded}
      onClick={() => setExpanded(v => !v)}
    >
      {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
      <span className="thinking-label">
        {active ? '思考与执行过程' : `思考过程（${paragraphs.length} 步）`}
      </span>
      {!expanded && preview && <span className="thinking-preview">{preview}</span>}
    </button>
    {expanded && (
      <div className="thinking-body">
        {paragraphs.map((p, idx) => <p key={idx}>{p}</p>)}
      </div>
    )}
  </div>
}

const Turn = memo(function Turn({ job, activities, steers, post, getArtifact, onOpenBrowserPreview, liveBrowserFrame, isLiveStreaming, forceShowBrowserCard }: {
  job: Job
  activities: ToolActivity[]
  steers: SteerNote[]
  post: Post
  getArtifact: GetArtifact
  onOpenBrowserPreview?: () => void
  liveBrowserFrame?: LiveBrowserFrame | null
  isLiveStreaming?: boolean
  forceShowBrowserCard?: boolean
}) {
  const [busy, setBusy] = useState(false)
  const cancelKeyRef = useRef<string | null>(null)
  const active = ['queued', 'running', 'waiting'].includes(job.status)
  const cancel = async () => {
    setBusy(true)
    cancelKeyRef.current ??= requestId()
    await post('/jobs/' + job.id + '/cancel', {}, cancelKeyRef.current)
    setBusy(false)
  }
  const approvalArtifactIds = new Set(job.approvals.map(a => a.artifactId).filter(Boolean))
  const previewArtifacts = (job.mediaArtifacts ?? []).filter(a => !approvalArtifactIds.has(a.id))
  const latestPreview = previewArtifacts.at(-1) ?? null
  const showBrowserCard = latestPreview !== null || !!forceShowBrowserCard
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
      <img src="/dao.svg" width="24" height="24" alt="道" />
      <strong>Dao</strong>
      <span className={job.status}>{statusText}</span>
      {active && <button disabled={busy} onClick={cancel}><CircleStop size={15} />停止</button>}
    </div>
    {job.thinking && <ThinkingPanel thinking={job.thinking} active={active} />}
    {job.output && <Reply text={job.output} />}
    {showBrowserCard && <div className="browser-card-grid">
      <BrowserPreviewCard
        key={latestPreview?.id ?? `live-${job.id}`}
        artifact={latestPreview}
        active={active}
        liveFrame={liveBrowserFrame}
        isLiveStreaming={isLiveStreaming}
        getArtifact={getArtifact}
        onOpenBrowserPreview={onOpenBrowserPreview}
      />
    </div>}
    {(job.deliverables?.length ?? 0) > 0 && <div className="deliverable-list">
      {job.deliverables!.map(d => <DeliverableCard key={d.id} item={d} getArtifact={getArtifact} />)}
    </div>}
    {job.approvals.map(item =>
      <Permission key={item.id} item={item} waiting={job.status === 'waiting'} post={post} getArtifact={getArtifact} />,
    )}
    {job.error && <p role="alert">{job.error}</p>}
  </article>
})

export function Timeline({ jobs, activities, steers, compactions, hasMore, loadingMore, loadMore, post, getArtifact, onOpenBrowserPreview, liveBrowserFrame, browserStreaming, activeBrowserJobId }: {
  jobs: Job[]
  activities: Record<string, ToolActivity[]>
  steers: Record<string, SteerNote[]>
  compactions: CompactionRecord[]
  hasMore: boolean
  loadingMore: boolean
  loadMore: () => void
  post: Post
  getArtifact: GetArtifact
  onOpenBrowserPreview?: () => void
  liveBrowserFrame?: LiveBrowserFrame | null
  browserStreaming?: boolean
  activeBrowserJobId?: string | null
}) {
  const scroll = useRef<HTMLDivElement>(null)
  const [paused, setPaused] = useState(false)
  useLayoutEffect(() => {
    const el = scroll.current!
    if (!paused) el.scrollTop = el.scrollHeight
  }, [jobs, activities, steers, compactions, paused])

  const compactionsBySeq = new Map<number, CompactionRecord[]>()
  for (const c of compactions) {
    const bucket = compactionsBySeq.get(c.afterJobSeq) ?? []
    bucket.push(c)
    compactionsBySeq.set(c.afterJobSeq, bucket)
  }

  let latestBrowserJobId: string | null = activeBrowserJobId ?? null
  if (!latestBrowserJobId) {
    for (let i = jobs.length - 1; i >= 0; i--) {
      const j = jobs[i]!
      const approvalIds = new Set(j.approvals.map(a => a.artifactId).filter(Boolean))
      const hasMedia = (j.mediaArtifacts ?? []).some(a => !approvalIds.has(a.id))
      const hasBrowserAct = (activities[j.id] ?? []).some(a => a.tool.startsWith('browser_'))
      if (hasMedia || hasBrowserAct) {
        latestBrowserJobId = j.id
        break
      }
    }
  }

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
          <Fragment key={job.id}>
            <Turn
              job={job}
              activities={activities[job.id] ?? []}
              steers={steers[job.id] ?? []}
              post={post}
              getArtifact={getArtifact}
              onOpenBrowserPreview={onOpenBrowserPreview}
              liveBrowserFrame={job.id === latestBrowserJobId ? liveBrowserFrame : null}
              isLiveStreaming={job.id === latestBrowserJobId && !!browserStreaming}
              forceShowBrowserCard={job.id === activeBrowserJobId}
            />
            {(compactionsBySeq.get(job.seq) ?? []).map(c => <CompactionDivider key={c.id} record={c} />)}
          </Fragment>
        ))}
      </div>
    </div>
    {paused && <button className="latest" onClick={() => setPaused(false)}><ArrowDown size={16} />回到最新</button>}
  </div>
}
