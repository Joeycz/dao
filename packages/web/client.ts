import { useCallback, useEffect, useState } from 'react'
import type { Job, Snapshot } from '../shared/protocol.ts'

// Private HTTP origins may not expose crypto.randomUUID().
export function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

const headers = { 'X-Dao-Client': 'web' }

export function useServer() {
  const [state, setState] = useState<Snapshot>()
  const [phase, setPhase] = useState<'connecting' | 'pair' | 'online' | 'offline'>('connecting')
  const [error, setError] = useState('')
  const [revision, refresh] = useState(0)

  function unpair() {
    setState(undefined)
    setPhase('pair')
  }

  useEffect(() => {
    const controller = new AbortController()
    let events: EventSource | undefined
    let retry: number
    let heartbeat: number

    function reconnect() {
      if (controller.signal.aborted) return
      clearTimeout(heartbeat)
      events?.close()
      setPhase('offline')
      retry = window.setTimeout(() => refresh(v => v + 1), 3000)
    }

    function alive() {
      clearTimeout(heartbeat)
      heartbeat = window.setTimeout(reconnect, 50_000)
    }

    async function connect() {
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
      const response = await fetch('/api/state', { headers, signal, cache: 'no-store' })
      if (response.status === 401) return unpair()
      if (!response.ok) {
        setError((await response.json()).error)
        return reconnect()
      }
      const initial = await response.json()
      if (controller.signal.aborted) return
      setState(initial)
      setPhase('online')
      events = new EventSource('/api/events')
      heartbeat = window.setTimeout(reconnect, 15_000)
      events.addEventListener('ping', alive)
      events.onmessage = event => {
        alive()
        setState(JSON.parse(event.data))
      }
      events.addEventListener('job', event => {
        alive()
        const job: Job = JSON.parse(event.data)
        setState(current => {
          if (!current) return
          const index = current.jobs.findIndex(item => item.id === job.id)
          const jobs = index < 0 ? [...current.jobs, job] : current.jobs.with(index, job)
          return { ...current, jobs }
        })
      })
      events.onerror = reconnect
    }

    connect().catch(reconnect)
    return () => {
      controller.abort()
      events?.close()
      clearTimeout(heartbeat)
      clearTimeout(retry)
    }
  }, [revision])

  const post = useCallback(async (path: string, body: object = {}, key = requestId()) => {
    setError('')
    try {
      const response = await fetch('/api' + path, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
      if (!response.ok) {
        if (response.status === 401) refresh(v => v + 1)
        setError((await response.json()).error)
        return 'failed' as const
      }
      if (path === '/pair' || path === '/logout') refresh(v => v + 1)
      return 'ok' as const
    } catch {
      if (path !== '/jobs') setError('未收到服务器确认，请检查连接后重试。')
      return 'offline' as const
    }
  }, [])

  return { state, phase, error, setError, post }
}

export type Post = ReturnType<typeof useServer>['post']
