import { spawn } from 'node:child_process'
import { chmodSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { createConnection, createServer, type Server, type Socket } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BashOperations } from '@earendil-works/pi-coding-agent'
import { scrubSecrets } from './scrub.ts'

const DEFAULT_PATH = '/home/node/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'
const MAX_CMD_TIMEOUT_MS = 600_000
const SAFE_TZ_RE = /^[A-Za-z0-9_+-]+(\/[A-Za-z0-9_+-]+)*$/

function sanitizeTz(tz: string | null | undefined): string | undefined {
  if (typeof tz !== 'string') return undefined
  const clean = tz.trim()
  return clean.length > 0 && clean.length <= 64 && SAFE_TZ_RE.test(clean) ? clean : undefined
}

export function buildCleanBashEnv(workspaceRoot: string, jobId: string, tz?: string): NodeJS.ProcessEnv {
  const homeDir = process.env.DAO_SANDBOX_HOME ? resolve(process.env.DAO_SANDBOX_HOME) : workspaceRoot
  const localBin = resolve(homeDir, '.local', 'bin')
  const tmpDir = resolve(workspaceRoot, '.dao-tmp')
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  mkdirSync(localBin, { recursive: true, mode: 0o700 })
  mkdirSync(tmpDir, { recursive: true, mode: 0o700 })
  // Strictly construct minimal allowlisted environment; never inherit host secrets or DAO_* keys.
  const basePath = process.env.PATH || DEFAULT_PATH
  const safeTz = sanitizeTz(tz)
  return {
    PATH: basePath.includes(localBin) ? basePath : `${localBin}:${basePath}`,
    HOME: homeDir,
    TMPDIR: tmpDir,
    NPM_CONFIG_PREFIX: resolve(homeDir, '.local'),
    PIP_USER: '1',
    PYTHONUSERBASE: resolve(homeDir, '.local'),
    LANG: process.env.LANG || 'C.UTF-8',
    LC_ALL: process.env.LC_ALL || 'C.UTF-8',
    ...(safeTz ? { TZ: safeTz } : {}),
    TERM: 'dumb',
    NO_COLOR: '1',
    DAO_AGENT_RUN: jobId,
  }
}

function killProcessGroup(pid: number | undefined, signal: NodeJS.Signals) {
  if (!pid) return
  try {
    process.kill(-pid, signal)
  } catch {
    try {
      process.kill(pid, signal)
    } catch { /* process already exited */ }
  }
}

export function runLocalShellCommand(input: {
  command: string
  workspaceRoot: string
  jobId: string
  tz?: string
  timeoutMs?: number
  signal?: AbortSignal
  onData: (chunk: Buffer) => void
  scrub?: (text: string) => string
}): Promise<{ exitCode: number | null }> {
  const { command, workspaceRoot, jobId, tz, signal, onData, scrub } = input
  const timeoutMs = Math.min(MAX_CMD_TIMEOUT_MS, Math.max(1000, input.timeoutMs ?? 120_000))
  mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 })

  return new Promise((resolvePromise, reject) => {
    if (signal?.aborted) {
      return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const child = spawn('/bin/bash', ['-lc', command], {
      cwd: workspaceRoot,
      env: buildCleanBashEnv(workspaceRoot, jobId, tz),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    let settled = false
    let killEscalation: NodeJS.Timeout | undefined

    const terminate = () => {
      killProcessGroup(child.pid, 'SIGTERM')
      killEscalation ??= setTimeout(() => killProcessGroup(child.pid, 'SIGKILL'), 1500)
      killEscalation.unref?.()
    }

    const timeoutTimer = setTimeout(() => {
      onData(Buffer.from(`\n[dao: 命令执行超过 ${Math.round(timeoutMs / 1000)} 秒，已自动终止]\n`))
      terminate()
    }, timeoutMs)
    timeoutTimer.unref?.()

    const onAbort = () => terminate()
    signal?.addEventListener('abort', onAbort, { once: true })

    const emitChunk = (buf: Buffer) => {
      if (!scrub) return onData(buf)
      onData(Buffer.from(scrub(buf.toString('utf8')), 'utf8'))
    }

    child.stdout.on('data', emitChunk)
    child.stderr.on('data', emitChunk)

    child.on('error', err => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (killEscalation) clearTimeout(killEscalation)
      signal?.removeEventListener('abort', onAbort)
      reject(err)
    })

    child.on('close', (code, sig) => {
      if (settled) return
      settled = true
      clearTimeout(timeoutTimer)
      if (killEscalation) clearTimeout(killEscalation)
      signal?.removeEventListener('abort', onAbort)
      if (signal?.aborted) {
        return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
      }
      if (code !== null) return resolvePromise({ exitCode: code })
      resolvePromise({ exitCode: sig ? 128 : 1 })
    })
  })
}

export function createLocalSandboxedBashOperations(options: {
  workspaceRoot: string
  jobId: string
  tz?: string
  getSecrets?: () => string[]
}): BashOperations {
  return {
    exec(command, _logicalCwd, execOpts) {
      return runLocalShellCommand({
        command,
        workspaceRoot: options.workspaceRoot,
        jobId: options.jobId,
        tz: options.tz,
        timeoutMs: execOpts.timeout ? execOpts.timeout * 1000 : undefined,
        signal: execOpts.signal,
        onData: execOpts.onData,
        scrub: text => scrubSecrets(text, options.getSecrets?.() ?? []),
      })
    },
  }
}

export function createRemoteSandboxBashOperations(options: {
  socketPath: string
  jobId: string
  tz?: string
  getSecrets?: () => string[]
}): BashOperations {
  return {
    exec(command, _logicalCwd, execOpts) {
      return new Promise((resolvePromise, reject) => {
        if (execOpts.signal?.aborted) {
          return reject(execOpts.signal.reason ?? new DOMException('Aborted', 'AbortError'))
        }
        const socket = createConnection({ path: options.socketPath })
        const requestedTimeoutMs = Math.min(MAX_CMD_TIMEOUT_MS, Math.max(1000, execOpts.timeout ? execOpts.timeout * 1000 : 120_000))
        let buffer = ''
        let settled = false

        const finish = (fn: () => void) => {
          if (settled) return
          settled = true
          clearTimeout(clientSafetyTimer)
          execOpts.signal?.removeEventListener('abort', onAbort)
          fn()
        }

        // Client-side hard cap so a wedged remote sandbox socket can never outlive the command timeout.
        const clientSafetyTimer = setTimeout(() => {
          socket.destroy()
          finish(() => reject(new Error(`命令执行超过 ${Math.round(requestedTimeoutMs / 1000)} 秒，沙箱未按时返回结果`)))
        }, requestedTimeoutMs + 15_000)
        clientSafetyTimer.unref?.()

        const onAbort = () => {
          socket.destroy()
          finish(() => reject(execOpts.signal?.reason ?? new DOMException('Aborted', 'AbortError')))
        }
        execOpts.signal?.addEventListener('abort', onAbort, { once: true })

        socket.on('connect', () => {
          const safeTz = sanitizeTz(options.tz)
          const req = JSON.stringify({
            command,
            jobId: options.jobId,
            ...(safeTz ? { tz: safeTz } : {}),
            timeoutMs: requestedTimeoutMs,
          })
          socket.write(req + '\n')
        })

        socket.on('data', chunk => {
          buffer += chunk.toString('utf8')
          let idx = buffer.indexOf('\n')
          while (idx >= 0) {
            const line = buffer.slice(0, idx).trim()
            buffer = buffer.slice(idx + 1)
            if (line) {
              try {
                const msg = JSON.parse(line) as { type: 'data'; b64: string } | { type: 'exit'; code: number | null } | { type: 'error'; message: string }
                if (msg.type === 'data') {
                  const raw = Buffer.from(msg.b64, 'base64').toString('utf8')
                  const safe = scrubSecrets(raw, options.getSecrets?.() ?? [])
                  execOpts.onData(Buffer.from(safe, 'utf8'))
                } else if (msg.type === 'exit') {
                  socket.end()
                  return finish(() => resolvePromise({ exitCode: msg.code }))
                } else if (msg.type === 'error') {
                  socket.end()
                  return finish(() => reject(new Error(msg.message)))
                }
              } catch { /* ignore malformed frame */ }
            }
            idx = buffer.indexOf('\n')
          }
        })

        socket.on('error', err => finish(() => reject(new Error(`独立执行沙箱不可用，已拒绝退回本机执行：${err.message}`))))
        socket.on('close', () => finish(() => reject(new Error('独立执行沙箱连接异常中断'))))
      })
    },
  }
}

export function probeSandboxHealth(socketPath: string, timeoutMs = 1500): Promise<{ healthy: boolean; error?: string }> {
  return new Promise(resolvePromise => {
    let settled = false
    const done = (res: { healthy: boolean; error?: string }) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolvePromise(res)
    }
    const socket = createConnection({ path: socketPath })
    let buffer = ''
    const timer = setTimeout(() => done({ healthy: false, error: '沙箱健康检查超时' }), timeoutMs)
    timer.unref?.()

    socket.on('connect', () => {
      socket.write(JSON.stringify({ type: 'ping' }) + '\n')
    })
    socket.on('data', chunk => {
      buffer += chunk.toString('utf8')
      const nl = buffer.indexOf('\n')
      if (nl < 0) return
      try {
        const msg = JSON.parse(buffer.slice(0, nl).trim()) as { type?: string }
        if (msg.type === 'pong') return done({ healthy: true })
      } catch { /* ignore */ }
      done({ healthy: false, error: '沙箱返回无效健康响应' })
    })
    socket.on('error', err => done({ healthy: false, error: err.message }))
    socket.on('close', () => done({ healthy: false, error: '沙箱连接提前关闭' }))
  })
}

const SANDBOX_STALE_TMP_DIR_RE = /^(?:cdp_[A-Za-z0-9_.-]+|org\.chromium\.Chromium\.[A-Za-z0-9_.-]+)$/
const DEFAULT_SANDBOX_TMP_MAX_AGE_MS = 2 * 60 * 60 * 1000
const DEFAULT_NPM_CACHE_MAX_BYTES = 150 * 1024 * 1024
const DEFAULT_NPM_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const SANDBOX_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000

function measureTreeBytesNoFollow(targetPath: string, depth = 0): number {
  if (depth > 8) return 0
  const st = lstatSync(targetPath, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink()) return 0
  if (st.isFile()) return st.size
  if (!st.isDirectory()) return 0
  let sum = 0
  try {
    for (const name of readdirSync(targetPath)) {
      sum += measureTreeBytesNoFollow(join(targetPath, name), depth + 1)
    }
  } catch { /* ignore transient entry races */ }
  return sum
}

export interface SandboxCachePruneReport {
  deletedTmpDirs: number
  reclaimedTmpBytes: number
  prunedNpmCache: boolean
  reclaimedNpmCacheBytes: number
  deletedNpmLogs: number
  totalReclaimedBytes: number
}

/**
 * Safely prune stale temporary Chromium/CDP profile dirs under `/tmp` and oversized
 * npm cache under sandbox `$HOME` strictly when idle. Never follows symlinks.
 */
export function pruneSandboxCaches(options: {
  tmpDir?: string
  homeDir?: string
  now?: number
  tmpMaxAgeMs?: number
  npmCacheMaxBytes?: number
} = {}): SandboxCachePruneReport {
  const now = options.now ?? Date.now()
  const tmpMaxAgeMs = Math.max(60_000, options.tmpMaxAgeMs ?? DEFAULT_SANDBOX_TMP_MAX_AGE_MS)
  const npmCacheMaxBytes = Math.max(1024 * 1024, options.npmCacheMaxBytes ?? DEFAULT_NPM_CACHE_MAX_BYTES)
  const report: SandboxCachePruneReport = {
    deletedTmpDirs: 0,
    reclaimedTmpBytes: 0,
    prunedNpmCache: false,
    reclaimedNpmCacheBytes: 0,
    deletedNpmLogs: 0,
    totalReclaimedBytes: 0,
  }

  const tmpRoot = options.tmpDir ?? '/tmp'
  const tmpStat = lstatSync(tmpRoot, { throwIfNoEntry: false })
  if (tmpStat && !tmpStat.isSymbolicLink() && tmpStat.isDirectory()) {
    try {
      const realTmp = realpathSync(tmpRoot)
      const cutoff = now - tmpMaxAgeMs
      for (const name of readdirSync(realTmp)) {
        if (!SANDBOX_STALE_TMP_DIR_RE.test(name)) continue
        const full = join(realTmp, name)
        const st = lstatSync(full, { throwIfNoEntry: false })
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
        if (st.mtimeMs >= cutoff) continue
        try {
          if (dirname(realpathSync(full)) !== realTmp) continue
          const bytes = measureTreeBytesNoFollow(full)
          rmSync(full, { recursive: true, force: true })
          report.deletedTmpDirs += 1
          report.reclaimedTmpBytes += bytes
        } catch { /* ignore individual dir race */ }
      }
    } catch { /* ignore unreadable tmpDir */ }
  }

  const homeRoot = options.homeDir ?? process.env.DAO_SANDBOX_HOME ?? process.env.HOME ?? '/home/node'
  const homeStat = lstatSync(homeRoot, { throwIfNoEntry: false })
  if (homeStat && !homeStat.isSymbolicLink() && homeStat.isDirectory()) {
    try {
      const realHome = realpathSync(homeRoot)
      const npmDir = join(realHome, '.npm')
      const npmStat = lstatSync(npmDir, { throwIfNoEntry: false })
      if (npmStat && !npmStat.isSymbolicLink() && npmStat.isDirectory() && dirname(realpathSync(npmDir)) === realHome) {
        const realNpm = realpathSync(npmDir)
        const cacacheDir = join(realNpm, '_cacache')
        const cacacheStat = lstatSync(cacacheDir, { throwIfNoEntry: false })
        if (cacacheStat && !cacacheStat.isSymbolicLink() && cacacheStat.isDirectory() && dirname(realpathSync(cacacheDir)) === realNpm) {
          const bytes = measureTreeBytesNoFollow(cacacheDir)
          if (bytes > npmCacheMaxBytes) {
            rmSync(cacacheDir, { recursive: true, force: true })
            report.prunedNpmCache = true
            report.reclaimedNpmCacheBytes = bytes
          }
        }
        const logsDir = join(realNpm, '_logs')
        const logsStat = lstatSync(logsDir, { throwIfNoEntry: false })
        if (logsStat && !logsStat.isSymbolicLink() && logsStat.isDirectory() && dirname(realpathSync(logsDir)) === realNpm) {
          const realLogs = realpathSync(logsDir)
          const logCutoff = now - DEFAULT_NPM_LOG_MAX_AGE_MS
          for (const name of readdirSync(realLogs)) {
            const full = join(realLogs, name)
            const st = lstatSync(full, { throwIfNoEntry: false })
            if (!st || st.isSymbolicLink() || !st.isFile() || st.mtimeMs >= logCutoff) continue
            try {
              if (dirname(realpathSync(full)) !== realLogs) continue
              unlinkSync(full)
              report.deletedNpmLogs += 1
            } catch { /* ignore */ }
          }
        }
      }
    } catch { /* ignore unreadable homeDir */ }
  }

  report.totalReclaimedBytes = report.reclaimedTmpBytes + report.reclaimedNpmCacheBytes
  return report
}

export async function startSandboxWorker(options: {
  socketPath: string
  workspaceRoot: string
  socketMode?: number
  enablePeriodicCleanup?: boolean
}): Promise<{ server: Server; close: () => Promise<void> }> {
  const { socketPath, workspaceRoot, socketMode = 0o660, enablePeriodicCleanup = false } = options
  mkdirSync(workspaceRoot, { recursive: true, mode: 0o700 })
  mkdirSync(dirname(socketPath), { recursive: true, mode: 0o750 })
  if (lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socketPath)

  const activeConnections = new Map<Socket, AbortController>()

  const server = createServer(socket => {
    let raw = ''
    let started = false
    const controller = new AbortController()
    activeConnections.set(socket, controller)

    const release = () => {
      controller.abort()
      activeConnections.delete(socket)
    }
    socket.on('close', release)
    socket.on('error', release)
    socket.on('data', chunk => {
      if (started) return
      raw += chunk.toString('utf8')
      const nl = raw.indexOf('\n')
      if (nl < 0) return
      started = true
      const line = raw.slice(0, nl).trim()
      void (async () => {
        try {
          const req = JSON.parse(line) as { type?: string; command?: string; jobId?: string; tz?: string; timeoutMs?: number }
          if (req.type === 'ping') {
            if (!socket.destroyed) {
              socket.end(JSON.stringify({ type: 'pong', workspace: workspaceRoot, pid: process.pid }) + '\n')
            }
            return
          }
          if (typeof req.command !== 'string' || !req.command.trim()) {
            socket.end(JSON.stringify({ type: 'error', message: 'empty-command' }) + '\n')
            return
          }
          const result = await runLocalShellCommand({
            command: req.command,
            workspaceRoot,
            jobId: typeof req.jobId === 'string' ? req.jobId : 'sandbox',
            tz: sanitizeTz(req.tz),
            timeoutMs: typeof req.timeoutMs === 'number' ? req.timeoutMs : 120_000,
            signal: controller.signal,
            onData(buf) {
              if (!socket.destroyed) {
                socket.write(JSON.stringify({ type: 'data', b64: buf.toString('base64') }) + '\n')
              }
            },
          })
          if (!socket.destroyed) {
            socket.end(JSON.stringify({ type: 'exit', code: result.exitCode }) + '\n')
          }
        } catch (err) {
          if (!socket.destroyed) {
            socket.end(JSON.stringify({ type: 'error', message: err instanceof Error ? err.message : 'sandbox-failed' }) + '\n')
          }
        }
      })()
    })
  })

  await new Promise<void>((resolvePromise, reject) => {
    server.once('error', reject)
    server.listen(socketPath, () => {
      server.off('error', reject)
      resolvePromise()
    })
  })
  chmodSync(socketPath, socketMode)

  let cleanupStartupTimer: NodeJS.Timeout | null = null
  let cleanupIntervalTimer: NodeJS.Timeout | null = null
  if (enablePeriodicCleanup) {
    const runIdleCleanup = () => {
      if (activeConnections.size > 0) return
      try {
        const res = pruneSandboxCaches()
        if (res.totalReclaimedBytes > 0 || res.deletedTmpDirs > 0 || res.deletedNpmLogs > 0) {
          console.log(`[dao-sandbox] pruned caches: tmpDirs=${res.deletedTmpDirs} npmCache=${res.prunedNpmCache} reclaimed=${Math.round(res.totalReclaimedBytes / 1024 / 1024)}MB`)
        }
      } catch { /* non-fatal periodic cleanup */ }
    }
    cleanupStartupTimer = setTimeout(() => {
      cleanupStartupTimer = null
      runIdleCleanup()
    }, 60_000)
    cleanupStartupTimer.unref?.()
    cleanupIntervalTimer = setInterval(runIdleCleanup, SANDBOX_CLEANUP_INTERVAL_MS)
    cleanupIntervalTimer.unref?.()
  }

  return {
    server,
    async close() {
      if (cleanupStartupTimer) {
        clearTimeout(cleanupStartupTimer)
        cleanupStartupTimer = null
      }
      if (cleanupIntervalTimer) {
        clearInterval(cleanupIntervalTimer)
        cleanupIntervalTimer = null
      }
      for (const [sock, ctrl] of Array.from(activeConnections.entries())) {
        ctrl.abort(new Error('sandbox-worker-shutdown'))
        sock.end()
      }
      await new Promise<void>(resolvePromise => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(forceTimer)
          resolvePromise()
        }
        const forceTimer = setTimeout(() => {
          for (const sock of Array.from(activeConnections.keys())) {
            try { sock.destroy() } catch { /* ignore */ }
          }
          finish()
        }, 2_000)
        forceTimer.unref?.()
        server.close(finish)
      })
      if (lstatSync(socketPath, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socketPath)
    },
  }
}

// Standalone container entrypoint for dao-sandbox.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o007)
  const socketPath = process.env.DAO_SANDBOX_SOCKET || '/run/sandbox/exec.sock'
  const workspaceRoot = resolve(process.env.DAO_WORKSPACE || '/workspace')
  const worker = await startSandboxWorker({ socketPath, workspaceRoot, enablePeriodicCleanup: true })
  console.log(`dao-sandbox listening on ${socketPath} (workspace=${workspaceRoot})`)
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => {
      void worker.close().finally(() => process.exit(0))
    })
  }
}
