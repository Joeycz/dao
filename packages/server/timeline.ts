import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { Approval, Job } from '../shared/protocol.ts'
import type { PiConfig, runPi } from './pi.ts'

export class RequestError extends Error {
  statusCode: number
  constructor(statusCode: number, message: string) {
    super(message)
    this.statusCode = statusCode
  }
}

export function timeline(db: DatabaseSync, config: PiConfig, run: typeof runPi, publish: (job: Job) => void) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, status TEXT NOT NULL, data TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS jobs_status ON jobs(status);
  `)
  const store = db.prepare(`
    INSERT INTO jobs(id, status, data) VALUES (?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET status = excluded.status, data = excluded.data
  `)
  const lookup = db.prepare('SELECT data FROM jobs WHERE id = ?')
  const next = db.prepare("SELECT data FROM jobs WHERE status = 'queued' ORDER BY rowid LIMIT 1")
  const list = db.prepare('SELECT data FROM jobs ORDER BY rowid')
  const pending = new Map<string, (allow: boolean) => void>()
  let active: { job: Job; controller: AbortController } | undefined
  let closing = false
  let running: Promise<void> | undefined

  function save(job: Job) {
    store.run(job.id, job.status, JSON.stringify(job))
    publish(job)
  }

  function parse(row: Record<string, unknown>): Job {
    return JSON.parse(row.data as string)
  }

  function end(job: Job, status: Job['status'], error: string | null = null) {
    job.status = status
    job.error = error
    for (const approval of job.approvals) {
      if (approval.decision === null) {
        approval.decision = 'deny'
        pending.get(approval.id)?.(false)
        pending.delete(approval.id)
      }
    }
    save(job)
  }

  // An interrupted turn may already have changed files. Never replay it automatically.
  for (const row of db.prepare("SELECT data FROM jobs WHERE status IN ('running','waiting')").all()) {
    end(parse(row), 'failed', '服务已中断，任务未重试。请检查工作区后再决定是否重新发送。')
  }

  async function processQueue() {
    while (!closing && config.apiKey) {
      const row = next.get()
      if (!row) return
      const job = parse(row)
      const controller = new AbortController()
      const { signal } = controller
      active = { job, controller }
      job.status = 'running'
      save(job)
      let flush: NodeJS.Timeout | undefined
      try {
        await run(config, job.prompt, {
          signal,
          onText(delta) {
            if (signal.aborted) return
            job.output += delta
            flush ??= setTimeout(() => {
              flush = undefined
              if (!signal.aborted) save(job)
            }, 120)
          },
          approve(tool, path, preview) {
            if (signal.aborted) return Promise.resolve(false)
            const id = randomUUID()
            return new Promise<boolean>((resolve) => {
              pending.set(id, resolve)
              job.approvals.push({ id, tool, path, preview, decision: null })
              job.status = 'waiting'
              save(job)
            })
          },
        })
        if (!signal.aborted) end(job, 'completed')
      } catch (error) {
        if (!signal.aborted) end(job, 'failed', error instanceof Error ? error.message : 'Pi 执行失败')
      } finally {
        clearTimeout(flush)
        active = undefined
      }
    }
  }

  function start() {
    if (!active && !closing) running = processQueue()
  }

  return {
    start,
    all: () => list.all().map(parse),
    enqueue(id: string, prompt: string) {
      const row = lookup.get(id)
      if (row) {
        if (parse(row).prompt !== prompt) throw new RequestError(422, '同一发送标识不能用于不同消息')
        return
      }
      if (!config.apiKey) throw new RequestError(503, '请先在服务端设置 DEEPSEEK_API_KEY')
      save({ id, prompt, output: '', status: 'queued', createdAt: Date.now(), approvals: [], error: null })
      start()
    },
    cancel(id: string) {
      const row = lookup.get(id)
      if (!row) throw new RequestError(404, '任务不存在')
      if (active?.job.id === id) {
        active.controller.abort()
        end(active.job, 'cancelled')
        return
      }
      const job = parse(row)
      if (job.status === 'cancelled') return
      if (job.status !== 'queued') throw new RequestError(409, '任务已经结束')
      end(job, 'cancelled')
    },
    decide(id: string, decision: NonNullable<Approval['decision']>) {
      const job = active?.job
      const approval = job?.approvals.find(a => a.id === id)
      const resolve = pending.get(id)
      if (!job || !approval || !resolve) throw new RequestError(409, '审批已失效，请刷新后再试')
      pending.delete(id)
      approval.decision = decision
      job.status = pending.size ? 'waiting' : 'running'
      save(job)
      resolve(decision === 'allow')
    },
    async stop() {
      closing = true
      if (active && !active.controller.signal.aborted) {
        active.controller.abort()
        end(active.job, 'failed', '服务已停止，任务未重试。')
      }
      await running
    },
  }
}
