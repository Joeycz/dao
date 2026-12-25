import { Fragment, memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Archive, ArrowDown, Check, CircleStop, Code2, CornerDownRight, Eye, FileText, History, ShieldQuestion, Terminal, X,
} from 'lucide-react'
import Markdown from 'react-markdown'
import remarkGfm from 'remark-gfm'
import type { Approval, CompactionRecord, Job, ToolActivity } from '../shared/protocol.ts'
import { requestId, type GetArtifact, type Post, type SteerNote } from './client.ts'

const statusLabels = {
  queued: '排队中', running: '正在处理', waiting: '等待确认',
  completed: '已完成', failed: '执行失败', cancelled: '已停止',
}

const Reply = memo(function Reply({ text }: { text: string }) {
  return <div className="reply">
    <Markdown skipHtml remarkPlugins={[remarkGfm]} components={{
      img: ({ alt }) => alt,
      a: ({ href, children }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
        : <>{children}</>,
    }}>{text}</Markdown>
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

const Turn = memo(function Turn({ job, activities, steers, post, getArtifact }: {
  job: Job
  activities: ToolActivity[]
  steers: SteerNote[]
  post: Post
  getArtifact: GetArtifact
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
  return <article>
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
      <span className={job.status}>{statusLabels[job.status]}</span>
      {active && <button disabled={busy} onClick={cancel}><CircleStop size={15} />停止</button>}
    </div>
    {activities.length > 0 && <div className="tool-strip" aria-label="工具执行步骤">
      {activities.map(step => (
        <span key={step.id} className={`tool-pill ${step.status}`}>
          <Terminal size={12} />
          <b>{step.tool}</b>
          <span>{step.summary}</span>
        </span>
      ))}
    </div>}
    {job.output && <Reply text={job.output} />}
    {job.approvals.map(item =>
      <Permission key={item.id} item={item} waiting={job.status === 'waiting'} post={post} getArtifact={getArtifact} />,
    )}
    {job.usage && (job.usage.inputTokens > 0 || job.usage.outputTokens > 0 || job.usage.model) && (
      <div className="usage-line">
        {job.usage.model && <span>{job.usage.model}</span>}
        {(job.usage.inputTokens > 0 || job.usage.outputTokens > 0) && (
          <span>↑{job.usage.inputTokens} / ↓{job.usage.outputTokens} tokens</span>
        )}
        {job.usage.durationMs > 0 && <span>{(job.usage.durationMs / 1000).toFixed(1)}s</span>}
      </div>
    )}
    {job.error && <p role="alert">{job.error}</p>}
  </article>
})

export function Timeline({ jobs, activities, steers, compactions, hasMore, loadingMore, loadMore, post, getArtifact }: {
  jobs: Job[]
  activities: Record<string, ToolActivity[]>
  steers: Record<string, SteerNote[]>
  compactions: CompactionRecord[]
  hasMore: boolean
  loadingMore: boolean
  loadMore: () => void
  post: Post
  getArtifact: GetArtifact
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
            />
            {(compactionsBySeq.get(job.seq) ?? []).map(c => <CompactionDivider key={c.id} record={c} />)}
          </Fragment>
        ))}
      </div>
    </div>
    {paused && <button className="latest" onClick={() => setPaused(false)}><ArrowDown size={16} />回到最新</button>}
  </div>
}
