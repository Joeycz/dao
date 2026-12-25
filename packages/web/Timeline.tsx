import { memo, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, Check, CircleStop, ShieldQuestion, X } from 'lucide-react'
import Markdown from 'react-markdown'
import type { Approval, Job } from '../shared/protocol.ts'
import type { Post } from './client.ts'

const statusLabels = {
  queued: '排队中', running: '正在处理', waiting: '等待确认',
  completed: '已完成', failed: '执行失败', cancelled: '已停止',
}

const Reply = memo(function Reply({ text }: { text: string }) {
  return <div className="reply">
    <Markdown skipHtml components={{
      img: ({ alt }) => alt,
      a: ({ href, children }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} target="_blank" rel="noreferrer noopener">{children}</a>
        : <>{children}</>,
    }}>{text}</Markdown>
  </div>
})

function Permission({ item, waiting, post }: { item: Approval, waiting: boolean, post: Post }) {
  const [busy, setBusy] = useState(false)
  const decide = async (decision: 'allow' | 'deny') => {
    setBusy(true)
    await post('/approvals/' + item.id, { decision })
    setBusy(false)
  }
  const pending = waiting && !item.decision
  const action = item.tool === 'write' ? '写入' : '编辑'
  const result = item.decision === 'allow' ? '已允许' : item.decision === 'deny' ? '已拒绝' : '已失效'
  return <details className="permission" open={pending}>
    <summary><ShieldQuestion size={17} />{pending ? '请求' : result + ' · '}{action}文件 <bdi>{item.path}</bdi></summary>
    <p>写入后的完整内容</p>
    <pre dir="ltr">{item.preview}</pre>
    {pending && <div className="choices">
      <button disabled={busy} onClick={() => decide('deny')}><X size={15} />拒绝</button>
      <button className="primary" disabled={busy} onClick={() => decide('allow')}><Check size={15} />允许一次</button>
    </div>}
  </details>
}

const time = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
})

const Turn = memo(function Turn({ job, post }: { job: Job, post: Post }) {
  const [busy, setBusy] = useState(false)
  const active = ['queued', 'running', 'waiting'].includes(job.status)
  const cancel = async () => {
    setBusy(true)
    await post('/jobs/' + job.id + '/cancel')
    setBusy(false)
  }
  return <article>
    <time dateTime={new Date(job.createdAt).toISOString()}>{time.format(job.createdAt)}</time>
    <div className="question">{job.prompt}</div>
    <div className="turn-head">
      <img src="/dao.svg" width="24" height="24" alt="道" />
      <strong>Dao</strong>
      <span className={job.status}>{statusLabels[job.status]}</span>
      {active && <button disabled={busy} onClick={cancel}><CircleStop size={15} />停止</button>}
    </div>
    {job.output && <Reply text={job.output} />}
    {job.approvals.map(item => <Permission key={item.id} item={item} waiting={job.status === 'waiting'} post={post} />)}
    {job.error && <p role="alert">{job.error}</p>}
  </article>
})

export function Timeline({ jobs, post }: { jobs: Job[], post: Post }) {
  const scroll = useRef<HTMLDivElement>(null)
  const [paused, setPaused] = useState(false)
  useLayoutEffect(() => {
    const el = scroll.current!
    if (!paused) el.scrollTop = el.scrollHeight
  }, [jobs, paused])

  return <div className="history">
    <div className="scroller" ref={scroll} onScroll={({ currentTarget: el }) => {
      setPaused(el.scrollHeight - el.scrollTop - el.clientHeight > 60)
    }}>
      <div className="column" role="log" aria-label="对话">
        {jobs.map(job => <Turn key={job.id} job={job} post={post} />)}
      </div>
    </div>
    {paused && <button className="latest" onClick={() => setPaused(false)}><ArrowDown size={16} />回到最新</button>}
  </div>
}
