import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { BlindInputField, BlindInputRequest, BrowserTakeoverRequest, StreamEventPayload } from '../../shared/protocol.ts'
import { recordAudit } from '../db.ts'
import type { ExecutorHooks } from '../executors/types.ts'
import type { NotificationSink } from '../notify.ts'
import type { SecretsVault } from '../secrets.ts'
import type { BlindFillResult, CdpBrowserManager } from './cdp.ts'
import { classifySensitiveUrl } from './sensitive-sites.ts'

interface PendingTakeover {
  request: BrowserTakeoverRequest
  tabId?: string
  submitting: boolean
  cancelTimer: () => void
  resolve: (result: { completed: boolean; timedOut?: boolean; cooldownSkipped?: boolean; note?: string; url: string; title: string }) => void
}

const MULTI_PART_TLDS = new Set([
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn',
  'co.uk', 'org.uk', 'ac.uk', 'co.jp', 'ne.jp', 'or.jp',
  'com.hk', 'com.tw', 'com.au', 'co.kr', 'com.sg',
])

export function normalizeTakeoverSiteKey(urlOrOrigin: string): string | null {
  const raw = (urlOrOrigin || '').trim()
  if (!raw) return null
  let host = ''
  try {
    host = raw.includes('://')
      ? new URL(raw).hostname.toLowerCase()
      : raw.toLowerCase().split('/')[0]!.split(':')[0]!
  } catch {
    return null
  }
  host = host.replace(/\.$/, '')
  if (!host) return null
  if (host === 'localhost' || /^\d+(?:\.\d+){3}$/.test(host) || host.includes(':')) return host
  const parts = host.split('.').filter(Boolean)
  if (parts.length <= 2) return host
  const lastTwo = parts.slice(-2).join('.')
  if (MULTI_PART_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.')
  }
  return lastTwo
}

interface PendingBlindInput {
  request: BlindInputRequest
  tabId?: string
  submitting: boolean
  cancelTimer: () => void
  resolve: (result: { cancelled: boolean; fillResult?: BlindFillResult; savedSecretNames?: string[] }) => void
}

export function createBrowserInteractions(options: {
  db: DatabaseSync
  browser: CdpBrowserManager
  secrets: SecretsVault
  sensitiveSites?: string[]
  takeoverTimeoutMs?: number
  takeoverCooldownMs?: number
  blindInputTimeoutMs?: number
  notify?: NotificationSink
  emit: (event: StreamEventPayload) => void
}) {
  const { db, browser, secrets, sensitiveSites, notify, emit } = options
  const takeoverTimeoutMs = options.takeoverTimeoutMs ?? 15 * 60 * 1000
  const takeoverCooldownMs = options.takeoverCooldownMs ?? 6 * 60 * 60 * 1000
  const blindInputTimeoutMs = options.blindInputTimeoutMs ?? 10 * 60 * 1000
  let activeTakeover: PendingTakeover | null = null
  let activeBlindInput: PendingBlindInput | null = null
  let takeoverBusy = false
  let blindInputBusy = false
  const takeoverWaiters: Array<() => void> = []
  const blindInputWaiters: Array<() => void> = []
  const timedOutTakeoverSites = new Map<string, { at: number; jobId: string; origin: string; url: string }>()

  function isTakeoverCooldownActive(urlOrOrigin: string): boolean {
    if (takeoverCooldownMs <= 0) return false
    const siteKey = normalizeTakeoverSiteKey(urlOrOrigin)
    if (!siteKey) return false
    const entry = timedOutTakeoverSites.get(siteKey)
    if (!entry) return false
    if (Date.now() - entry.at >= takeoverCooldownMs) {
      timedOutTakeoverSites.delete(siteKey)
      return false
    }
    return true
  }

  function clearTakeoverCooldown(urlOrOrigin?: string): void {
    if (!urlOrOrigin) {
      timedOutTakeoverSites.clear()
      return
    }
    const siteKey = normalizeTakeoverSiteKey(urlOrOrigin)
    if (siteKey) timedOutTakeoverSites.delete(siteKey)
  }

  function waitForTurn(
    isBusy: () => boolean,
    queue: Array<() => void>,
    signal: AbortSignal,
    onWait?: () => void,
  ): Promise<boolean> {
    if (!isBusy()) return Promise.resolve(true)
    onWait?.()
    return new Promise<boolean>(resolve => {
      let done = false
      const wake = () => {
        if (done) return
        done = true
        signal.removeEventListener('abort', onAbort)
        resolve(!signal.aborted)
      }
      const onAbort = () => {
        if (done) return
        done = true
        const idx = queue.indexOf(wake)
        if (idx >= 0) queue.splice(idx, 1)
        resolve(false)
      }
      if (signal.aborted) {
        done = true
        resolve(false)
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      queue.push(wake)
    })
  }

  function wakeNext(queue: Array<() => void>) {
    const next = queue.shift()
    if (next) next()
  }

  async function requestTakeover(input: {
    jobId: string
    tabId?: string
    reason: string
    isScheduled?: boolean
    hooks: ExecutorHooks
  }): Promise<{ completed: boolean; timedOut?: boolean; cooldownSkipped?: boolean; note?: string; url: string; title: string }> {
    if (input.hooks.signal.aborted) {
      return { completed: false, note: '任务已中止', url: '', title: '' }
    }
    while (takeoverBusy) {
      const ok = await waitForTurn(
        () => takeoverBusy,
        takeoverWaiters,
        input.hooks.signal,
        () => input.hooks.onWaitStateChange?.(true, 'takeover'),
      )
      if (!ok || input.hooks.signal.aborted) {
        input.hooks.onWaitStateChange?.(false)
        return { completed: false, note: '任务已中止', url: '', title: '' }
      }
    }
    takeoverBusy = true
    let meta: { url: string; origin: string; title: string }
    try {
      if (input.tabId) {
        await browser.activateTab(input.tabId).catch(() => {})
      }
      meta = await browser.getPageMeta(input.tabId)
    } catch (err) {
      takeoverBusy = false
      input.hooks.onWaitStateChange?.(false)
      wakeNext(takeoverWaiters)
      throw err
    }
    if (input.hooks.signal.aborted) {
      takeoverBusy = false
      input.hooks.onWaitStateChange?.(false)
      wakeNext(takeoverWaiters)
      return { completed: false, note: '任务已中止', url: meta.url, title: meta.title }
    }
    const check = /^https?:\/\//i.test(meta.url)
      ? classifySensitiveUrl(meta.url, sensitiveSites)
      : { sensitive: false, origin: meta.origin }

    const siteKey = normalizeTakeoverSiteKey(meta.origin || check.origin || meta.url)
    if (input.isScheduled && siteKey && isTakeoverCooldownActive(siteKey)) {
      takeoverBusy = false
      wakeNext(takeoverWaiters)
      recordAudit(db, 'system', 'browser.takeover_cooldown_skipped', { siteKey, origin: meta.origin || check.origin, url: meta.url }, { jobId: input.jobId })
      return {
        completed: false,
        timedOut: false,
        cooldownSkipped: true,
        note: '该站点此前定时任务等待人工登录已超时，暂不重复弹出接管窗口',
        url: meta.url,
        title: meta.title,
      }
    }

    const now = Date.now()
    const req: BrowserTakeoverRequest = {
      id: randomUUID(),
      jobId: input.jobId,
      reason: input.reason.slice(0, 300),
      url: meta.url,
      origin: meta.origin || check.origin,
      title: meta.title,
      sensitive: check.sensitive,
      createdAt: now,
      expiresAt: now + takeoverTimeoutMs,
    }

    input.hooks.onWaitStateChange?.(true, 'takeover')
    recordAudit(db, 'agent', 'browser.takeover_requested', { id: req.id, origin: req.origin, expiresAt: req.expiresAt }, { jobId: input.jobId })
    emit({ type: 'browser.takeover.requested', data: req })
    void Promise.resolve(notify?.onTakeoverRequested?.(req)).catch(() => {})

    return await new Promise(resolve => {
      let settled = false
      const finish = (res: { completed: boolean; timedOut?: boolean; cooldownSkipped?: boolean; note?: string; url: string; title: string }) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutTimer)
        if (activeTakeover?.request.id === req.id) activeTakeover = null
        takeoverBusy = false
        input.hooks.signal.removeEventListener('abort', onAbort)
        input.hooks.onWaitStateChange?.(false)
        wakeNext(takeoverWaiters)
        resolve(res)
      }
      const timeoutTimer = setTimeout(() => {
        if (settled || activeTakeover?.submitting) return
        if (siteKey && takeoverCooldownMs > 0) {
          timedOutTakeoverSites.set(siteKey, { at: Date.now(), jobId: req.jobId, origin: req.origin, url: req.url })
        }
        recordAudit(db, 'system', 'browser.takeover_timeout', { id: req.id, origin: req.origin, siteKey }, { jobId: req.jobId })
        emit({ type: 'browser.takeover.resolved', data: { id: req.id, jobId: req.jobId, status: 'timeout' } })
        finish({ completed: false, timedOut: true, cooldownSkipped: false, note: '等待人工接管超时，已自动释放任务队列', url: req.url, title: req.title })
      }, takeoverTimeoutMs)
      timeoutTimer.unref?.()
      const onAbort = () => {
        if (settled) return
        emit({ type: 'browser.takeover.resolved', data: { id: req.id, jobId: req.jobId, status: 'cancelled' } })
        finish({ completed: false, note: '任务已中止', url: req.url, title: req.title })
      }
      input.hooks.signal.addEventListener('abort', onAbort, { once: true })
      activeTakeover = {
        request: req,
        tabId: input.tabId,
        submitting: false,
        cancelTimer: () => clearTimeout(timeoutTimer),
        resolve: finish,
      }
    })
  }

  async function resolveTakeover(
    id: string,
    input: { completed: boolean; retainLoginMinutes?: number; note?: string },
    actor = 'owner',
  ): Promise<boolean> {
    if (!activeTakeover || activeTakeover.request.id !== id || activeTakeover.submitting) return false
    const current = activeTakeover
    // Keep exclusive control lock held & stop timeout timer BEFORE async CDP page-meta check.
    current.submitting = true
    current.cancelTimer()

    if (input.completed && input.retainLoginMinutes && input.retainLoginMinutes > 0) {
      browser.setSensitiveRetention(input.retainLoginMinutes * 60 * 1000)
    }

    let url = current.request.url
    let title = current.request.title
    try {
      const meta = await browser.getPageMeta(current.tabId)
      url = meta.url
      title = meta.title
    } catch { /* keep previous */ }

    // If aborted while awaiting metadata, do NOT emit a duplicate terminal event.
    if (activeTakeover !== current) return false

    const status = input.completed ? 'completed' : 'cancelled'
    if (input.completed) {
      clearTakeoverCooldown(current.request.origin || current.request.url)
      clearTakeoverCooldown(url)
    }
    recordAudit(db, actor, 'browser.takeover_resolved', {
      id,
      status,
      retainLoginMinutes: input.retainLoginMinutes ?? 0,
    }, { jobId: current.request.jobId })
    emit({ type: 'browser.takeover.resolved', data: { id, jobId: current.request.jobId, status } })
    current.resolve({ completed: input.completed, note: input.note, url, title })
    return true
  }

  async function requestBlindInput(input: {
    jobId: string
    tabId?: string
    title: string
    reason: string
    fields: BlindInputField[]
    submitTarget?: string | null
    autoSubmit?: boolean
    allowSaveToVault?: boolean
    hooks: ExecutorHooks
  }): Promise<{ cancelled: boolean; fillResult?: BlindFillResult; savedSecretNames?: string[] }> {
    if (input.hooks.signal.aborted) {
      return { cancelled: true }
    }
    while (blindInputBusy) {
      const ok = await waitForTurn(
        () => blindInputBusy,
        blindInputWaiters,
        input.hooks.signal,
        () => input.hooks.onWaitStateChange?.(true, 'blind_input'),
      )
      if (!ok || input.hooks.signal.aborted) {
        input.hooks.onWaitStateChange?.(false)
        return { cancelled: true }
      }
    }
    blindInputBusy = true
    let meta: { url: string; origin: string; title: string }
    try {
      if (input.tabId) {
        await browser.activateTab(input.tabId).catch(() => {})
      }
      meta = await browser.getPageMeta(input.tabId)
    } catch (err) {
      blindInputBusy = false
      input.hooks.onWaitStateChange?.(false)
      wakeNext(blindInputWaiters)
      throw err
    }
    if (input.hooks.signal.aborted) {
      blindInputBusy = false
      input.hooks.onWaitStateChange?.(false)
      wakeNext(blindInputWaiters)
      return { cancelled: true }
    }
    const check = /^https?:\/\//i.test(meta.url)
      ? classifySensitiveUrl(meta.url, sensitiveSites)
      : { sensitive: false, origin: meta.origin }

    const now = Date.now()
    const req: BlindInputRequest = {
      id: randomUUID(),
      jobId: input.jobId,
      title: input.title.slice(0, 120),
      reason: input.reason.slice(0, 300),
      url: meta.url, // Authoritative CDP URL, never trusted from LLM!
      origin: meta.origin || check.origin,
      sensitive: check.sensitive,
      fields: input.fields.slice(0, 8),
      submitTarget: input.submitTarget ?? null,
      autoSubmit: input.autoSubmit ?? true,
      allowSaveToVault: input.allowSaveToVault ?? true,
      createdAt: now,
      expiresAt: now + blindInputTimeoutMs,
    }

    input.hooks.onWaitStateChange?.(true, 'blind_input')
    recordAudit(db, 'agent', 'browser.blind_input_requested', {
      id: req.id,
      origin: req.origin,
      fieldCount: req.fields.length,
      expiresAt: req.expiresAt,
    }, { jobId: input.jobId })
    emit({ type: 'browser.blind_input.requested', data: req })
    void Promise.resolve(notify?.onBlindInputRequested?.(req)).catch(() => {})

    return await new Promise(resolve => {
      let settled = false
      const finish = (res: { cancelled: boolean; fillResult?: BlindFillResult; savedSecretNames?: string[] }) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutTimer)
        if (activeBlindInput?.request.id === req.id) activeBlindInput = null
        blindInputBusy = false
        input.hooks.signal.removeEventListener('abort', onAbort)
        input.hooks.onWaitStateChange?.(false)
        wakeNext(blindInputWaiters)
        resolve(res)
      }
      const timeoutTimer = setTimeout(() => {
        if (settled || activeBlindInput?.submitting) return
        recordAudit(db, 'system', 'browser.blind_input_timeout', { id: req.id, origin: req.origin }, { jobId: req.jobId })
        emit({ type: 'browser.blind_input.resolved', data: { id: req.id, jobId: req.jobId, status: 'timeout' } })
        finish({ cancelled: true })
      }, blindInputTimeoutMs)
      timeoutTimer.unref?.()
      const onAbort = () => {
        if (settled) return
        emit({ type: 'browser.blind_input.resolved', data: { id: req.id, jobId: req.jobId, status: 'cancelled' } })
        finish({ cancelled: true })
      }
      input.hooks.signal.addEventListener('abort', onAbort, { once: true })
      activeBlindInput = {
        request: req,
        tabId: input.tabId,
        submitting: false,
        cancelTimer: () => clearTimeout(timeoutTimer),
        resolve: finish,
      }
    })
  }

  async function submitBlindInput(
    id: string,
    input: {
      cancelled?: boolean
      values?: Record<string, string>
      submit?: boolean
      retainLoginMinutes?: number
      saveToVaultPrefix?: string
    },
    actor = 'owner',
  ): Promise<{ ok: boolean; result?: BlindFillResult }> {
    if (!activeBlindInput || activeBlindInput.request.id !== id || activeBlindInput.submitting) return { ok: false }
    const current = activeBlindInput
    // Hold exclusive human control lock & stop timeout BEFORE awaiting CDP!
    current.submitting = true
    current.cancelTimer()

    if (input.cancelled) {
      recordAudit(db, actor, 'browser.blind_input_cancelled', { id, origin: current.request.origin }, { jobId: current.request.jobId })
      emit({ type: 'browser.blind_input.resolved', data: { id, jobId: current.request.jobId, status: 'cancelled' } })
      current.resolve({ cancelled: true })
      return { ok: true }
    }

    const values = input.values ?? {}
    // Register EVERY submitted sensitive/OTP value (>=4 chars) in turn-scoped ephemeral scrubSecrets BEFORE filling,
    // so even 4-digit SMS/TOTP codes echoed into DOM / ARIA / extract / title are scrubbed to [REDACTED]!
    const savedSecretNames: string[] = []
    for (const field of current.request.fields) {
      const v = values[field.id]
      if (!v) continue
      if (field.kind === 'password' || field.kind === 'otp' || v.length >= 6) {
        browser.registerEphemeralSecret(v)
      }
      if (input.saveToVaultPrefix && (field.kind === 'password' || field.kind === 'username')) {
        const safePrefix = input.saveToVaultPrefix.trim().replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 40)
        if (safePrefix) {
          const secretName = `${safePrefix}_${field.kind}`.slice(0, 64)
          try {
            secrets.upsert({
              name: secretName,
              value: v,
              level: 'ask',
              description: `盲填保存 (${current.request.origin})`,
            }, actor)
            savedSecretNames.push(secretName)
          } catch { /* ignore invalid name */ }
        }
      }
    }

    if (input.retainLoginMinutes && input.retainLoginMinutes > 0) {
      browser.setSensitiveRetention(input.retainLoginMinutes * 60 * 1000)
    }

    let fillResult: BlindFillResult
    try {
      fillResult = await browser.blindFillInIsolatedWorld({
        expectedOrigin: current.request.origin,
        fields: current.request.fields,
        values,
        submitTarget: current.request.submitTarget,
        submit: input.submit ?? current.request.autoSubmit ?? true,
        tabId: current.tabId,
      })
    } catch (err) {
      fillResult = {
        ok: false,
        origin: current.request.origin,
        filledFields: [],
        submitted: false,
        error: err instanceof Error ? err.message : '盲填执行异常，请重试或切换人工接管',
      }
    }

    // If job was aborted while CDP was in flight, do NOT emit a second terminal event!
    if (activeBlindInput !== current) {
      return { ok: false }
    }

    // Never log plaintext values; record only field names, authoritative origin, and sanitized failure reason.
    const status = fillResult.ok ? 'filled' : 'failed'
    if (fillResult.ok) {
      clearTakeoverCooldown(fillResult.origin || current.request.origin || current.request.url)
    }
    recordAudit(db, actor, fillResult.ok ? 'browser.blind_input_filled' : 'browser.blind_input_failed', {
      id,
      origin: fillResult.origin,
      filledFields: fillResult.filledFields,
      submitted: fillResult.submitted,
      savedToVault: savedSecretNames,
      ...(fillResult.error ? { error: fillResult.error.slice(0, 200) } : {}),
    }, { jobId: current.request.jobId })
    emit({ type: 'browser.blind_input.resolved', data: { id, jobId: current.request.jobId, status } })
    current.resolve({ cancelled: false, fillResult, savedSecretNames })
    return { ok: true, result: fillResult }
  }

  return {
    getPendingTakeover: () => activeTakeover?.request ?? null,
    getPendingBlindInput: () => activeBlindInput?.request ?? null,
    isHumanControlActive: () => {
      if (activeTakeover) return { active: true as const, kind: 'takeover' as const }
      if (activeBlindInput) return { active: true as const, kind: 'blind_input' as const }
      return { active: false as const, kind: null }
    },
    requestTakeover,
    resolveTakeover,
    requestBlindInput,
    submitBlindInput,
    isTakeoverCooldownActive,
    clearTakeoverCooldown,
  }
}

export type BrowserInteractions = ReturnType<typeof createBrowserInteractions>
