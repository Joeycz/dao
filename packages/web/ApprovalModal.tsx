import { useEffect, useRef, useState } from 'react'
import {
  Check, ChevronLeft, ChevronRight, Clock, Code2, ExternalLink, Eye, FileText, ShieldCheck, ShieldQuestion, X,
} from 'lucide-react'
import type { ActionKind, PendingApprovalItem } from '../shared/protocol.ts'
import { requestId, type GetArtifact, type Post } from './client.ts'
import { formatAlwaysAllowScope, Reply } from './Timeline.tsx'

const ACTION_KIND_LABELS: Record<ActionKind, string> = {
  'file.write': '文件写入',
  'file.edit': '文件修改',
  'shell.exec': '命令执行',
  'http.request': '外部请求',
  'mcp.call': 'MCP 工具',
  'connector.action': '连接器操作',
  'browser.action': '浏览器操作',
  'computer.action': '桌面操作',
}

const shortTime = new Intl.DateTimeFormat('zh-CN', {
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
})

export function GlobalApprovalModal({
  items,
  post,
  getArtifact,
  onMinimize,
  onJumpToJob,
}: {
  items: PendingApprovalItem[]
  post: Post
  getArtifact: GetArtifact
  onMinimize: (approvalIds: string[]) => void
  onJumpToJob?: (seq: number, jobId: string, approvalId: string) => void
}) {
  const [index, setIndex] = useState(0)
  const safeIndex = Math.min(index, Math.max(0, items.length - 1))
  const item = items[safeIndex]

  const isMarkdown = Boolean(item && /\.(md|markdown)$/i.test(item.target))
  const [busy, setBusy] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [rawView, setRawView] = useState(!isMarkdown)
  const [content, setContent] = useState<string | null>(null)
  const [mimeType, setMimeType] = useState('')
  const [loadingArtifact, setLoadingArtifact] = useState(false)
  const decisionKeyRef = useRef<{ id: string; decision: 'allow' | 'deny'; alwaysAllow: boolean; key: string } | null>(null)

  // Reset preview state when switching between queued approvals.
  useEffect(() => {
    setExpanded(false)
    setRawView(!(item && /\.(md|markdown)$/i.test(item.target)))
    setContent(null)
    setMimeType('')
    setLoadingArtifact(false)
    setBusy(false)
  }, [item?.id])

  useEffect(() => {
    if (!item || !expanded || !item.artifactId || content !== null) return
    let cancelled = false
    setLoadingArtifact(true)
    void getArtifact(item.artifactId).then(artifact => {
      if (cancelled) return
      setContent(artifact ? artifact.content : '无法加载完整预览内容')
      setMimeType(artifact ? artifact.mimeType : '')
      setLoadingArtifact(false)
    })
    return () => { cancelled = true }
  }, [expanded, item?.artifactId, content, getArtifact])

  if (!item) return null

  const decide = async (decision: 'allow' | 'deny', alwaysAllow = false) => {
    if (busy) return
    setBusy(true)
    if (
      !decisionKeyRef.current
      || decisionKeyRef.current.id !== item.id
      || decisionKeyRef.current.decision !== decision
      || decisionKeyRef.current.alwaysAllow !== alwaysAllow
    ) {
      decisionKeyRef.current = { id: item.id, decision, alwaysAllow, key: requestId() }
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

  const sourceLabel = item.jobSource === 'schedule'
    ? `定时任务 · ${item.scheduleName || '后台执行'}`
    : item.jobPrompt
      ? `来自对话 · ${item.jobPrompt}`
      : '来自进行中的任务'

  return (
    <div className="modal-backdrop approval-backdrop" role="dialog" aria-modal="true" aria-label={`待审核确认：${item.title}`}>
      <div className="modal-card approval-modal">
        <div className="dialog-title">
          <span className="approval-modal-heading">
            <ShieldQuestion size={18} />
            <span>待你确认操作</span>
            <span className="approval-kind-tag">{ACTION_KIND_LABELS[item.kind] ?? item.kind}</span>
            {items.length > 1 && (
              <span className="approval-queue-pager">
                <button
                  type="button"
                  className="mini"
                  disabled={safeIndex <= 0}
                  onClick={() => setIndex(i => Math.max(0, i - 1))}
                  aria-label="上一条待审核"
                >
                  <ChevronLeft size={13} />
                </button>
                <span>{safeIndex + 1} / {items.length}</span>
                <button
                  type="button"
                  className="mini"
                  disabled={safeIndex >= items.length - 1}
                  onClick={() => setIndex(i => Math.min(items.length - 1, i + 1))}
                  aria-label="下一条待审核"
                >
                  <ChevronRight size={13} />
                </button>
              </span>
            )}
          </span>
          <button
            type="button"
            aria-label="暂时收起"
            title="暂时收起（不拒绝，可从顶部角标重新打开）"
            onClick={() => onMinimize(items.map(x => x.id))}
          >
            <X size={19} />
          </button>
        </div>

        <div className="approval-source-strip">
          <div className="approval-source-meta">
            <strong title={sourceLabel}>{sourceLabel}</strong>
            <small><Clock size={12} />发起于 {shortTime.format(item.createdAt)}</small>
          </div>
          {typeof item.jobSeq === 'number' && onJumpToJob && (
            <button
              type="button"
              className="mini"
              onClick={() => onJumpToJob(item.jobSeq!, item.jobId, item.id)}
            >
              查看原对话 <ExternalLink size={12} />
            </button>
          )}
        </div>

        <div className="approval-modal-body">
          <h3 className="approval-modal-title"><bdi>{item.title}</bdi></h3>
          <p className="approval-modal-summary">{item.summary}</p>
        </div>

        {item.artifactId && (
          <div className="artifact-box">
            <div className="artifact-bar">
              <button
                type="button"
                className="approval-modal-toggle"
                onClick={() => setExpanded(v => !v)}
              >
                <FileText size={15} />{expanded ? '收起完整内容' : '查看完整内容 / 截图'}
              </button>
              {expanded && isMarkdown && !loadingArtifact && (
                <button
                  type="button"
                  className="approval-modal-mode"
                  onClick={() => setRawView(v => !v)}
                >
                  {rawView ? <><Eye size={14} />排版预览</> : <><Code2 size={14} />查看原文</>}
                </button>
              )}
            </div>
            {expanded && (
              loadingArtifact
                ? <pre dir="ltr">加载中…</pre>
                : mimeType.startsWith('image/') && content?.startsWith('data:image/')
                  ? <img src={content} alt="待确认操作截图" style={{ maxWidth: '100%', borderRadius: 10, marginTop: 6, border: '1px solid var(--line)' }} />
                  : isMarkdown && !rawView
                    ? <div className="artifact-md"><Reply text={content ?? ''} /></div>
                    : <pre dir="ltr">{content}</pre>
            )}
          </div>
        )}

        <div className="approval-modal-footer">
          <div className="approval-modal-actions">
            <button
              type="button"
              className="approval-defer-btn"
              disabled={busy}
              onClick={() => onMinimize(items.map(x => x.id))}
            >
              稍后处理
            </button>
            <div className="approval-modal-decisions">
              <button
                type="button"
                className="secondary danger-outline"
                disabled={busy}
                onClick={() => void decide('deny')}
              >
                <X size={15} />拒绝
              </button>
              {canAlwaysAllow && (
                <button
                  type="button"
                  className="approval-always-btn"
                  title={item.alwaysAllowLabel ?? undefined}
                  disabled={busy}
                  onClick={() => void decide('allow', true)}
                >
                  <ShieldCheck size={15} />始终允许
                </button>
              )}
              <button
                type="button"
                className="primary"
                disabled={busy}
                onClick={() => void decide('allow')}
              >
                <Check size={15} />{busy ? '提交中…' : allowLabel}
              </button>
            </div>
          </div>
          {canAlwaysAllow && (
            <p className="approval-scope-footnote">
              「始终允许」范围：{formatAlwaysAllowScope(item.alwaysAllowLabel)}
              {item.alwaysAllowSchedules
                ? ' · 可在「设置 → 扩展」随时收回'
                : ' · 仅对你发起的对话生效（后台定时任务不继承），可在「设置 → 扩展」随时收回'}
            </p>
          )}
        </div>
      </div>
    </div>
  )
}
