// Built-in userspace WireGuard/tsnet helper manager for Dao Desktop (no system Tailscale required).
// Pure functions are exported for direct unit testing in Node without Electron.
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const os = require('node:os')
const path = require('node:path')

const HEADER = 'X-Dao-Net'
const ERROR_HEADER = 'x-dao-net-error'
const PORT_MIN = 20000
const PORT_MAX = 39999
const STUCK_MS = 20_000
const RESTART_COOLDOWN_MS = 60_000

const binName = (platform = process.platform) => (platform === 'win32' ? 'dao-net.exe' : 'dao-net')

function helperPath(dir, { platform = process.platform, exists = fs.existsSync } = {}) {
  const name = binName(platform)
  const candidates = [
    path.join(dir, 'bin', name),
    path.join(dir, name),
  ]
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'bin', name))
    candidates.push(path.join(process.resourcesPath, name))
  }
  for (const p of candidates) {
    if (exists(p)) return p
  }
  return null
}

const looksLikeJoin = text => /^\s*dao:\/\/join\?/i.test(String(text || ''))

function parseJoin(text) {
  const raw = String(text || '').trim()
  if (!looksLikeJoin(raw)) {
    throw new Error('这不是有效的私网邀请链接，应以 dao://join? 开头。')
  }
  let q
  try {
    q = new URL(raw).searchParams
  } catch {
    throw new Error('私网邀请链接不完整，请从服务器重新复制。')
  }
  const controlRaw = (q.get('control') || '').trim()
  const targetRaw = (q.get('target') || 'dao.mesh.internal:80').trim()
  const key = (q.get('key') || '').trim()
  const code = (q.get('code') || '').trim() || null

  let c = null
  try { c = new URL(controlRaw) } catch { /* handled below */ }
  const isLoopbackHttp = Boolean(c && c.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(c.hostname))
  if (!c || !(c.protocol === 'https:' || isLoopbackHttp) || c.username || c.password || c.pathname !== '/' || c.search || c.hash) {
    throw new Error('邀请链接中的私网控制地址无效（需为 https:// 域名地址）。')
  }
  const m = /^([a-z0-9][a-z0-9.-]*):(\d{1,5})$/i.exec(targetRaw)
  if (!m || Number(m[2]) < 1 || Number(m[2]) > 65535) {
    throw new Error('邀请链接中的服务端目标地址无效。')
  }
  if (!/^[\w-]{8,200}$/.test(key)) {
    throw new Error('邀请链接中的一次性入网密钥格式无效。')
  }
  return {
    control: c.origin,
    target: targetRaw.toLowerCase(),
    key,
    code,
  }
}

const serverDisplayName = target => String(target || 'dao.mesh.internal').replace(/:80$/, '')

function stateDir(userData, control) {
  const host = new URL(control).host.toLowerCase().replace(/[^a-z0-9.-]/g, '_')
  return path.join(userData, 'mesh', host)
}

const joinDir = state => `${state}.join`

function hasNode(state, { exists = fs.existsSync } = {}) {
  return exists(path.join(state, 'tailscaled.state'))
}

function removeDir(dir) {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}

function freshJoinDir(state) {
  const dir = joinDir(state)
  removeDir(dir)
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

function replaceState(state) {
  removeDir(state)
  fs.renameSync(joinDir(state), state)
}

function deviceName(host = os.hostname()) {
  const n = String(host || '')
    .toLowerCase()
    .replace(/\.(local|lan|home)$/, '')
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 63)
  return n || 'dao-desktop'
}

const randomPort = (random = Math.random) => PORT_MIN + Math.floor(random() * (PORT_MAX - PORT_MIN + 1))

function portFree(port) {
  return new Promise(resolve => {
    const s = net.createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
  })
}

async function waitPortFree(port, ms = 8_000, { isFree = portFree, sleep = t => new Promise(r => setTimeout(r, t)), now = Date.now } = {}) {
  const until = now() + ms
  for (;;) {
    if (await isFree(port)) return true
    if (now() >= until) return false
    await sleep(200)
  }
}

async function freePort(preferred, { random = Math.random, isFree = portFree } = {}) {
  if (preferred && (await isFree(preferred))) return preferred
  for (let i = 0; i < 20; i++) {
    const p = randomPort(random)
    if (await isFree(p)) return p
  }
  throw new Error('本机暂无可用回环端口用于启动私网代理。')
}

function helperArgs({ control, target, state, hostname, port, key }) {
  const args = [
    '--control', control,
    '--state', state,
    '--target', target,
    '--hostname', hostname,
    '--listen', `127.0.0.1:${port}`,
  ]
  if (key) args.push('--authkey-stdin')
  return args
}

const logoutArgs = ({ control, state, hostname }) => ['--control', control, '--state', state, '--hostname', hostname, '--logout']

function parseReady(line) {
  try {
    const j = JSON.parse(String(line).trim())
    if (!/^127\.0\.0\.1:\d+$/.test(j.listen) || !/^[0-9a-f]{32,128}$/i.test(j.secret)) return null
    return { listen: j.listen, secret: j.secret, ip: typeof j.ip === 'string' ? j.ip : '' }
  } catch {
    return null
  }
}

function errorText(stderr, code) {
  const lines = String(stderr || '')
    .split('\n')
    .map(l => l.replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d /, '').trim())
    .filter(Boolean)
  const last = lines.pop() || `内置私网组件意外退出（exit ${code}）。`
  const timedOut = /joining the mesh timed out: (.*?)(?::\s*tsnet\.Up: .*)?$/.exec(last)
  if (timedOut) return `无法连上私网控制节点：${timedOut[1]}`
  if (/device removed from the network/i.test(last)) {
    return '这台设备已从私网中被移除，请重新获取 dao://join 邀请链接接入。'
  }
  if (/context deadline exceeded/i.test(last)) {
    return '连接私网超时，请检查本机网络与服务器端口是否畅通。'
  }
  if (/invalid key|authkey|auth key|expired|not valid|key.*(used|unknown)/i.test(last)) {
    return '一次性入网密钥无效或已过期，请在服务器上重新生成邀请链接。'
  }
  if (/address already in use|bind/i.test(last)) {
    return '本机私网代理端口已被占用，请重试。'
  }
  return last.length > 260 ? `${last.slice(0, 260)}…` : last
}

function start({ bin, control, target, state, hostname = deviceName(), port, key = '', env, timeoutMs = 75_000, spawnImpl = spawn, log = () => {} }) {
  return new Promise((resolve, reject) => {
    if (!bin) return reject(new Error('当前客户端未包含内置私网组件（dao-net），请先运行 scripts/build-mesh-helper.sh 编译。'))
    fs.mkdirSync(state, { recursive: true, mode: 0o700 })
    const child = spawnImpl(bin, helperArgs({ control, target, state, hostname, port, key }), {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...(env ? { env } : {}),
    })
    let out = ''
    let err = ''
    let done = false
    const timer = setTimeout(() => finish(new Error('私网连接超时，请检查网络或服务器防火墙。')), timeoutMs)
    const stop = () => {
      try { child.stdin.end() } catch { /* ignore */ }
      const t = setTimeout(() => { try { child.kill() } catch { /* ignore */ } }, 3000)
      t.unref?.()
    }
    function finish(e, ready) {
      if (done) return
      done = true
      clearTimeout(timer)
      if (e) {
        stop()
        reject(e)
      } else {
        resolve({ ...ready, child, stop })
      }
    }
    child.on('error', e => finish(new Error(`无法启动私网组件：${e.message}`)))
    child.stderr?.on('data', d => {
      err = (err + d).slice(-8000)
      for (const l of String(d).split('\n')) if (l.trim()) log(l.trim())
    })
    child.stdout?.on('data', d => {
      out += d
      const nl = out.indexOf('\n')
      if (nl < 0 || done) return
      const ready = parseReady(out.slice(0, nl))
      if (ready) finish(null, ready)
      else finish(new Error('内置私网组件返回了无法识别的就绪信息。'))
    })
    child.on('exit', code => {
      const e = new Error(errorText(err, code))
      if (/device removed from the network/i.test(err)) e.removed = true
      finish(e)
    })
    child.stdin.on('error', () => {})
    if (key) child.stdin.write(`${key}\n`)
  })
}

function logout({ bin, control, state, hostname = deviceName(), env, timeoutMs = 20_000, spawnImpl = spawn }) {
  return new Promise(resolve => {
    if (!bin) return resolve({ ok: false, why: 'no helper' })
    let err = ''
    let done = false
    let child
    const finish = r => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve(r)
    }
    const timer = setTimeout(() => {
      finish({ ok: false, why: 'timed out' })
      try { child?.kill() } catch { /* ignore */ }
    }, timeoutMs)
    try {
      child = spawnImpl(bin, logoutArgs({ control, state, hostname }), {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        ...(env ? { env } : {}),
      })
    } catch (e) {
      return finish({ ok: false, why: e.message })
    }
    child.on('error', e => finish({ ok: false, why: e.message }))
    child.stderr?.on('data', d => { err = (err + d).slice(-2000) })
    child.on('exit', code => finish(code === 0 ? { ok: true, why: '' } : { ok: false, why: errorText(err, code) }))
  })
}

function probeAnswered(res) {
  if (!res || typeof res.status !== 'number') return false
  return !(res.status === 502 && res.headers?.get?.(ERROR_HEADER))
}

async function afterWake({
  online,
  probe,
  sleep = t => new Promise(r => setTimeout(r, t)),
  now = Date.now,
  onlineMs = 15_000,
  probes = 2,
  gapMs = 1000,
} = {}) {
  const until = now() + onlineMs
  while (!online()) {
    if (now() >= until) return 'offline'
    await sleep(500)
  }
  for (let i = 0; i < probes; i++) {
    if (i) await sleep(gapMs)
    if (await probe().catch(() => false)) return 'ok'
  }
  return 'restart'
}

/**
 * Backoff (2s -> 4s -> 8s -> 15s -> 30s, ±20% jitter) for reviving an exited or
 * failed-to-restart dao-net helper without spinning aggressively during DarkWake or outages.
 */
function recoveryBackoff(attempt, random = Math.random) {
  const base = Math.min(30_000, 2000 * Math.pow(2, Math.max(0, attempt)))
  return Math.round(base * (0.8 + 0.4 * random()))
}

/**
 * General stuck-helper recovery (modeled after Dreamshift's mesh.cjs): when the host is
 * online but the helper keeps returning proxy 502 unreachable/broken for `stuckMs`,
 * request one restart per `cooldownMs`. Any healthy server response resets the timer.
 */
function createStuckTracker({ stuckMs = STUCK_MS, cooldownMs = RESTART_COOLDOWN_MS, now = Date.now } = {}) {
  let stuckSince = 0
  let lastRestart = -Infinity
  return {
    noteUnreachable(t = now()) {
      if (!stuckSince) {
        stuckSince = t
        return false
      }
      if (t - stuckSince >= stuckMs && t - lastRestart >= cooldownMs) {
        lastRestart = t
        stuckSince = 0
        return true
      }
      return false
    },
    noteHealthy() {
      stuckSince = 0
    },
    noteRestart(t = now()) {
      lastRestart = t
      stuckSince = 0
    },
  }
}

/**
 * Translate Electron's `session.resolveProxy(controlUrl)` PAC string (e.g.
 * "PROXY 127.0.0.1:7897; DIRECT" or "SOCKS5 127.0.0.1:7897") into standard Go proxy
 * environment variables for `dao-net`. On macOS, Tailscale's tshttpproxy reads env vars
 * rather than SystemConfiguration, so this keeps Finder/Dock launches working behind
 * system proxies and picks up live proxy toggles on helper restart.
 */
function proxyEnvFromResolved(resolved, baseEnv = process.env) {
  const env = { ...baseEnv }
  const first = String(resolved || '')
    .split(';')
    .map(part => part.trim())
    .find(Boolean)
  if (!first || /^DIRECT$/i.test(first)) {
    return env
  }
  const m = /^(PROXY|HTTP|HTTPS|SOCKS5|SOCKS4|SOCKS)\s+([^\s;]+)$/i.exec(first)
  if (!m) return env
  const kind = m[1].toUpperCase()
  const hostPort = m[2]
  const noProxy = '127.0.0.1,localhost,::1'
  env.NO_PROXY = noProxy
  env.no_proxy = noProxy
  if (kind === 'PROXY' || kind === 'HTTP' || kind === 'HTTPS') {
    const scheme = kind === 'HTTPS' ? 'https' : 'http'
    const proxyUrl = `${scheme}://${hostPort}`
    env.HTTP_PROXY = proxyUrl
    env.HTTPS_PROXY = proxyUrl
    env.http_proxy = proxyUrl
    env.https_proxy = proxyUrl
    delete env.ALL_PROXY
    delete env.all_proxy
  } else {
    const proxyUrl = `socks5://${hostPort}`
    env.ALL_PROXY = proxyUrl
    env.all_proxy = proxyUrl
    delete env.HTTP_PROXY
    delete env.HTTPS_PROXY
    delete env.http_proxy
    delete env.https_proxy
  }
  return env
}

function withSecret(requestHeaders, reqUrl, origin, secret) {
  if (!secret || !origin) return requestHeaders
  try {
    const u = new URL(reqUrl)
    const o = `${u.protocol.replace(/^ws/, 'http')}//${u.host}`
    if (o !== origin) return requestHeaders
  } catch {
    return requestHeaders
  }
  return { ...requestHeaders, [HEADER]: secret }
}

module.exports = {
  HEADER,
  ERROR_HEADER,
  PORT_MIN,
  PORT_MAX,
  STUCK_MS,
  RESTART_COOLDOWN_MS,
  binName,
  helperPath,
  looksLikeJoin,
  parseJoin,
  serverDisplayName,
  stateDir,
  joinDir,
  hasNode,
  removeDir,
  freshJoinDir,
  replaceState,
  deviceName,
  randomPort,
  portFree,
  waitPortFree,
  freePort,
  helperArgs,
  logoutArgs,
  parseReady,
  errorText,
  start,
  logout,
  probeAnswered,
  afterWake,
  recoveryBackoff,
  createStuckTracker,
  proxyEnvFromResolved,
  withSecret,
}
