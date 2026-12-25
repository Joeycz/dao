// Dreamshift-style Local Guard for Desktop Computer Use (cua-driver).
// Pure Node module (zero Electron dependency) so it can be unit-tested cleanly and embedded in main.cjs.
//
// Security Invariants:
// 1. Fail-Closed by default: enabled === false on startup.
// 2. Remote server can NEVER silently enable computer control; only explicit local human action calls grant().
// 3. Every local grant is time-limited (default 30m, max 4h) and auto-expires.
// 4. Instant Kill Switch revoke() drops the lease and kills any running cua-driver child process immediately.
// 5. Strict tool allowlist: only approved accessibility-tree / bounded GUI actions are forwarded to cua-driver.

const { execFile } = require('node:child_process')

const ALLOWED_CUA_TOOLS = new Set([
  'list_apps',
  'list_windows',
  'get_window_state',
  'click',
  'type_text',
  'hotkey',
  'press_key',
  'verify_state',
])

const MAX_LEASE_MS = 4 * 60 * 60 * 1000
const DEFAULT_LEASE_MS = 30 * 60 * 1000

function defaultRunCua(bin, tool, args, signal) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      [tool, JSON.stringify(args || {})],
      { timeout: 20_000, maxBuffer: 4 * 1024 * 1024, env: process.env },
      (err, stdout, stderr) => {
        if (err) {
          const detail = (stderr || err.message || 'cua-driver execution failed').trim()
          return reject(new Error(detail.slice(0, 600)))
        }
        resolve(String(stdout || '').trim())
      },
    )
    const onAbort = () => {
      try { child.kill('SIGTERM') } catch { /* ignore */ }
      setTimeout(() => { try { child.kill('SIGKILL') } catch { /* ignore */ } }, 400).unref?.()
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }
  })
}

function createComputerGuard(options = {}) {
  const cuaBin = options.cuaBin || process.env.CUA_DRIVER_PATH || 'cua-driver'
  const runner = options.runner || defaultRunCua
  const nowFn = options.now || (() => Date.now())
  const onChange = options.onChange || (() => {})

  let lease = null // { grantedAt, expiresAt }
  let activeAbort = null
  let expiryTimer = null

  function clearTimer() {
    if (expiryTimer) {
      clearTimeout(expiryTimer)
      expiryTimer = null
    }
  }

  function isGranted() {
    if (!lease) return false
    if (nowFn() >= lease.expiresAt) {
      lease = null
      clearTimer()
      onChange(status())
      return false
    }
    return true
  }

  function status() {
    const active = isGranted()
    return {
      granted: active,
      grantedAt: active ? lease.grantedAt : null,
      expiresAt: active ? lease.expiresAt : null,
      allowedTools: Array.from(ALLOWED_CUA_TOOLS),
    }
  }

  function grant(durationMs = DEFAULT_LEASE_MS) {
    const bounded = Math.max(1000, Math.min(MAX_LEASE_MS, Number(durationMs) || DEFAULT_LEASE_MS))
    const now = nowFn()
    lease = { grantedAt: now, expiresAt: now + bounded }
    clearTimer()
    expiryTimer = setTimeout(() => {
      if (lease && nowFn() >= lease.expiresAt) {
        revoke('lease-expired')
      }
    }, bounded + 50)
    expiryTimer.unref?.()
    const st = status()
    onChange(st)
    return st
  }

  function revoke(reason = 'manual-kill-switch') {
    clearTimer()
    lease = null
    if (activeAbort) {
      activeAbort.abort(new Error(reason))
      activeAbort = null
    }
    const st = status()
    onChange(st)
    return st
  }

  async function execute(tool, args = {}) {
    if (!isGranted()) {
      throw new Error('本机桌面控制未授权或已过期（Local Guard Fail-Closed）')
    }
    if (!ALLOWED_CUA_TOOLS.has(tool)) {
      throw new Error(`工具 ${tool} 不在本地白名单中，已拒绝执行`)
    }
    const controller = new AbortController()
    activeAbort = controller
    try {
      const output = await runner(cuaBin, tool, args, controller.signal)
      if (!isGranted()) {
        throw new Error('执行期间本机控制授权已被急停撤销')
      }
      return { ok: true, output }
    } finally {
      if (activeAbort === controller) activeAbort = null
    }
  }

  return {
    isGranted,
    status,
    grant,
    revoke,
    execute,
  }
}

module.exports = {
  ALLOWED_CUA_TOOLS,
  DEFAULT_LEASE_MS,
  MAX_LEASE_MS,
  createComputerGuard,
}
