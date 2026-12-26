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

function execCapture(bin, argv, timeoutMs = 8_000) {
  return new Promise(resolve => {
    execFile(bin, argv, { timeout: timeoutMs, maxBuffer: 1024 * 1024, env: process.env }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        stdout: String(stdout || '').trim(),
        stderr: String(stderr || '').trim(),
        error: err ? err.message : null,
      })
    })
  })
}

/**
 * Probes local cua-driver CLI installation, daemon state, and macOS TCC permissions (read-only).
 */
async function probeDriver(cuaBin = process.env.CUA_DRIVER_PATH || 'cua-driver', execFn = execCapture) {
  const platform = process.platform
  const platformVerified = platform === 'darwin'
  const ver = await execFn(cuaBin, ['--version'], 4_000)
  if (!ver.ok || !ver.stdout) {
    return {
      installed: false,
      version: null,
      daemonRunning: false,
      accessibility: null,
      screenRecording: null,
      platform,
      platformVerified,
      ready: false,
      detail: '未检测到 cua-driver 可执行文件（请先安装 cua-driver 或设置 CUA_DRIVER_PATH）',
    }
  }
  const version = ver.stdout.split('\n')[0].trim()
  const perm = await execFn(cuaBin, ['permissions', 'status', '--json'], 5_000)
  let accessibility = null
  let screenRecording = null
  let daemonRunning = false
  if (perm.ok && perm.stdout) {
    try {
      const parsed = JSON.parse(perm.stdout)
      if (typeof parsed.accessibility === 'boolean') accessibility = parsed.accessibility
      if (typeof parsed.screen_recording === 'boolean') screenRecording = parsed.screen_recording
      if (typeof parsed.daemon_running === 'boolean') daemonRunning = parsed.daemon_running
    } catch { /* non-JSON output on non-macOS builds */ }
  }
  const permsOk = platform === 'darwin' ? (accessibility === true && screenRecording === true) : true
  const ready = permsOk && daemonRunning
  let detail = `${version}`
  if (!platformVerified) {
    detail += ` · ${platform} 平台尚未真机实测`
  } else if (accessibility === false || screenRecording === false) {
    detail += ' · 缺少 macOS 辅助功能或屏幕录制权限'
  } else if (accessibility === null || screenRecording === null) {
    detail += daemonRunning
      ? ' · 权限状态未知，请确认已授予 macOS 辅助功能与屏幕录制权限'
      : ' · 权限状态未知且守护进程未启动（请先运行 cua-driver start 并检查权限）'
  } else if (!daemonRunning) {
    detail += ' · 权限已就绪，但 Cua Driver 守护进程未启动（请先运行 cua-driver start）'
  } else {
    detail += ' · 驱动与权限均已就绪'
  }
  return {
    installed: true,
    version,
    daemonRunning,
    accessibility,
    screenRecording,
    platform,
    platformVerified,
    ready,
    detail,
  }
}

function defaultRunCua(bin, tool, args, signal) {
  return new Promise((resolve, reject) => {
    // Real cua-driver >= 0.49 CLI invokes MCP tools via `cua-driver call <tool-name> <json-args>`.
    const argv = ['call', tool, JSON.stringify(args || {})]
    const child = execFile(
      bin,
      argv,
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
    probeDriver: () => probeDriver(cuaBin),
  }
}

module.exports = {
  ALLOWED_CUA_TOOLS,
  DEFAULT_LEASE_MS,
  MAX_LEASE_MS,
  probeDriver,
  createComputerGuard,
}
