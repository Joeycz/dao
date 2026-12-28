import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, Clock, MessageSquare, Search, X } from 'lucide-react'
import type { DailyTimelineIndex, TimelineDirectoryEntry } from '../shared/protocol.ts'
import type { GetTimelineIndex } from './client.ts'

type FilterMode = 'all' | 'user'

export function TimelineDirectory({
  getTimelineIndex,
  refreshKey,
  activeJobId,
  onSelectJob,
  onClose,
}: {
  getTimelineIndex: GetTimelineIndex
  refreshKey: string
  activeJobId?: string | null
  onSelectJob: (seq: number, jobId: string) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [filter, setFilter] = useState<FilterMode>('all')
  const [index, setIndex] = useState<DailyTimelineIndex | null>(null)
  const [loading, setLoading] = useState(true)
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({})

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 200)
    return () => clearTimeout(timer)
  }, [query])

  useEffect(() => {
    let cancelled = false
    setLoading(prev => prev || !index)
    void getTimelineIndex(debouncedQuery, 90).then(data => {
      if (cancelled) return
      if (data) setIndex(data)
      setLoading(false)
    })
    return () => { cancelled = true }
  }, [getTimelineIndex, debouncedQuery, refreshKey])

  const filteredDays = useMemo(() => {
    if (!index) return []
    return index.days
      .map(day => {
        const entries: TimelineDirectoryEntry[] = filter === 'user'
          ? day.entries.filter(e => e.kind === 'episode')
          : day.entries
        return { ...day, entries }
      })
      .filter(day => day.entries.length > 0)
  }, [index, filter])

  const toggleGroup = (key: string) => {
    setExpandedGroups(prev => ({ ...prev, [key]: !prev[key] }))
  }

  return <>
    <div className="timeline-dir-backdrop" onClick={onClose} aria-hidden="true" />
    <aside className="timeline-dir" aria-label="按天对话目录">
      <div className="timeline-dir-head">
        <strong>对话目录</strong>
        <button type="button" className="timeline-dir-close" onClick={onClose} aria-label="收起对话目录" title="收起对话目录">
          <X size={15} />
        </button>
      </div>

      <div className="timeline-dir-controls">
        <div className="timeline-dir-search">
          <Search size={14} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="搜索对话或任务…"
            aria-label="搜索历史对话"
          />
          {query && (
            <button type="button" className="timeline-dir-clear" onClick={() => setQuery('')} aria-label="清除搜索">
              <X size={13} />
            </button>
          )}
        </div>

        <div className="timeline-dir-filter" role="tablist" aria-label="记录筛选">
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'all'}
            className={filter === 'all' ? 'active' : ''}
            onClick={() => setFilter('all')}
          >
            全部
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={filter === 'user'}
            className={filter === 'user' ? 'active' : ''}
            onClick={() => setFilter('user')}
          >
            仅我的对话
          </button>
        </div>
      </div>

      <div className="timeline-dir-list">
        {loading && !index ? (
          <div className="timeline-dir-empty">正在整理对话目录…</div>
        ) : filteredDays.length === 0 ? (
          <div className="timeline-dir-empty">
            {debouncedQuery ? '没有找到匹配的记录' : (filter === 'user' ? '还没有主动发起的对话' : '暂无历史对话')}
          </div>
        ) : (
          filteredDays.map(day => (
            <section key={day.dayKey} className="dir-day">
              <header className="dir-day-head">
                <span>{day.dayLabel}</span>
                <small>
                  {filter === 'user'
                    ? `${day.entries.length} 段`
                    : `${day.episodeCount > 0 ? `${day.episodeCount} 段对话` : ''}${day.episodeCount > 0 && day.scheduleRunCount > 0 ? ' · ' : ''}${day.scheduleRunCount > 0 ? `${day.scheduleRunCount} 次定时` : ''}`}
                </small>
              </header>
              <ul className="dir-entries">
                {day.entries.map(entry => {
                  if (entry.kind === 'episode') {
                    const isFocused = activeJobId === entry.firstJobId || activeJobId === entry.lastJobId
                    return (
                      <li key={entry.key}>
                        <button
                          type="button"
                          className={`dir-item ${isFocused ? 'active' : ''}`}
                          onClick={() => onSelectJob(entry.firstSeq, entry.firstJobId)}
                        >
                          <div className="dir-item-top">
                            <MessageSquare size={13} className="dir-item-ico" aria-hidden="true" />
                            <strong title={entry.title}>{entry.title}</strong>
                            <span className="dir-item-time">{entry.timeLabel}</span>
                          </div>
                          {(entry.turnCount > 1 || entry.preview || entry.hasActive) && (
                            <div className="dir-item-meta">
                              {entry.hasActive && <span className="dir-active-dot" aria-label="进行中" />}
                              {entry.turnCount > 1 && <span className="dir-pill">{entry.turnCount} 轮</span>}
                              {entry.preview && <span className="dir-preview">{entry.preview}</span>}
                            </div>
                          )}
                        </button>
                      </li>
                    )
                  }

                  const expanded = !!expandedGroups[entry.key]
                  const isFocused = entry.runs.some(r => r.jobId === activeJobId)
                  return (
                    <li key={entry.key} className="dir-schedule-wrap">
                      <div className={`dir-schedule-row ${isFocused ? 'active' : ''}`}>
                        <button
                          type="button"
                          className="dir-schedule-main"
                          onClick={() => onSelectJob(entry.lastSeq, entry.lastJobId)}
                          title={`${entry.familyName}（当天共 ${entry.runCount} 次，点击定位最近一次）`}
                        >
                          <Clock size={13} className="dir-sched-ico" aria-hidden="true" />
                          <span className="dir-sched-name">{entry.familyName}</span>
                          <span className={`dir-sched-count ${entry.failedCount > 0 ? 'warn' : ''}`}>
                            {entry.runCount}次
                          </span>
                          <span className="dir-item-time">{entry.timeLabel}</span>
                        </button>
                        {entry.runs.length > 1 && (
                          <button
                            type="button"
                            className="dir-schedule-expand"
                            onClick={() => toggleGroup(entry.key)}
                            aria-expanded={expanded}
                            aria-label={expanded ? '收起各次执行' : '展开各次执行'}
                            title={expanded ? '收起各次执行' : '展开当天全部执行时间'}
                          >
                            {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                          </button>
                        )}
                      </div>
                      {expanded && (
                        <div className="dir-runs">
                          {entry.runs.map(run => (
                            <button
                              key={run.jobId}
                              type="button"
                              className={`dir-run-chip ${activeJobId === run.jobId ? 'active' : ''} ${run.status === 'failed' ? 'warn' : ''}`}
                              onClick={() => onSelectJob(run.seq, run.jobId)}
                              title={`${run.scheduleName} (${run.timeLabel})`}
                            >
                              {run.timeLabel}
                            </button>
                          ))}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          ))
        )}
      </div>
    </aside>
  </>
}
