import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

const require = createRequire(import.meta.url)
const mesh = require('../packages/desktop/mesh.cjs') as {
  HEADER: string
  ERROR_HEADER: string
  looksLikeJoin: (s: string) => boolean
  parseJoin: (s: string) => { control: string; target: string; key: string; code: string | null }
  helperArgs: (opts: Record<string, unknown>) => string[]
  parseReady: (line: string) => { listen: string; secret: string; ip: string } | null
  withSecret: (hdrs: Record<string, string>, reqUrl: string, origin: string, secret: string) => Record<string, string>
  probeAnswered: (res: { status: number; headers?: { get: (k: string) => string | null } }) => boolean
  afterWake: (opts: { online: () => boolean; probe: () => Promise<boolean>; sleep?: (ms: number) => Promise<void> }) => Promise<string>
  recoveryBackoff: (attempt: number, random?: () => number) => number
  createStuckTracker: (opts?: { stuckMs?: number; cooldownMs?: number; now?: () => number }) => {
    noteUnreachable: (t?: number) => boolean
    noteHealthy: () => void
    noteRestart: (t?: number) => void
  }
  proxyEnvFromResolved: (resolved: string, baseEnv?: Record<string, string | undefined>) => Record<string, string | undefined>
  errorText: (stderr: string, code: number) => string
  freshJoinDir: (state: string) => string
  replaceState: (state: string) => void
  hasNode: (state: string) => boolean
  helperPath: (dir: string) => string | null
}
const connect = require('../packages/desktop/connect.cjs') as {
  parseConnectInput: (raw: string) => { ok: boolean; mode?: string; control?: string; target?: string; key?: string; code?: string | null; origin?: string }
}

const ROOT = resolve(import.meta.dirname, '..')

test('Built-in Mesh: parseJoin, connect routing, secret scoping, never-on-argv authkey, and atomic state swap', async () => {
  const link = 'dao://join?control=https%3A%2F%2Fdao.example.com%3A8443&target=dao.mesh.internal%3A80&key=hskey-test-1234567890&code=pair-abc'
  assert.equal(mesh.looksLikeJoin(link), true)
  const parsed = mesh.parseJoin(link)
  assert.deepEqual(parsed, {
    control: 'https://dao.example.com:8443',
    target: 'dao.mesh.internal:80',
    key: 'hskey-test-1234567890',
    code: 'pair-abc',
  })

  // connect.cjs dispatches dao://join? cleanly into mesh mode while preserving dao://connect?
  const routed = connect.parseConnectInput(link)
  assert.equal(routed.ok, true)
  assert.equal(routed.mode, 'mesh')
  assert.equal(routed.control, 'https://dao.example.com:8443')
  assert.equal(routed.code, 'pair-abc')

  // Rejects plaintext non-loopback control URL and short/invalid keys
  assert.throws(() => mesh.parseJoin('dao://join?control=http%3A%2F%2Fevil.example&key=hskey-12345678'))
  assert.throws(() => mesh.parseJoin('dao://join?control=https%3A%2F%2Fdao.example.com&key=short'))

  // Auth key is NEVER placed in process argv
  const args = mesh.helperArgs({
    control: parsed.control,
    target: parsed.target,
    state: '/tmp/state',
    hostname: 'macbook',
    port: 25370,
    key: parsed.key,
  })
  assert.ok(args.includes('--authkey-stdin'))
  assert.ok(!args.some(a => a.includes(parsed.key)))

  // Secret header injected strictly on exact active loopback proxy origin (http & ws)
  const origin = 'http://127.0.0.1:25370'
  const sec = '0123456789abcdef0123456789abcdef'
  assert.equal(mesh.withSecret({}, 'http://127.0.0.1:25370/api/jobs', origin, sec)[mesh.HEADER], sec)
  assert.equal(mesh.withSecret({}, 'ws://127.0.0.1:25370/ws', origin, sec)[mesh.HEADER], sec)
  assert.equal(mesh.withSecret({}, 'http://127.0.0.1:5371/api/jobs', origin, sec)[mesh.HEADER], undefined)
  assert.equal(mesh.withSecret({}, 'https://evil.example/api', origin, sec)[mesh.HEADER], undefined)

  // Ready JSON parsing & proxy error classification
  assert.deepEqual(
    mesh.parseReady(`{"listen":"127.0.0.1:25370","secret":"${sec}","ip":"100.88.0.2"}\n`),
    { listen: '127.0.0.1:25370', secret: sec, ip: '100.88.0.2' },
  )
  assert.equal(mesh.parseReady('{"listen":"0.0.0.0:25370","secret":"bad"}'), null)
  assert.equal(mesh.probeAnswered({ status: 200, headers: { get: () => null } }), true)
  assert.equal(mesh.probeAnswered({ status: 500, headers: { get: () => null } }), true)
  assert.equal(mesh.probeAnswered({ status: 502, headers: { get: k => (k === mesh.ERROR_HEADER ? 'unreachable' : null) } }), false)

  // Sleep/wake recovery: restarts helper after 2 failed probes while network is online
  let probes = 0
  const verdict = await mesh.afterWake({
    online: () => true,
    probe: async () => { probes++; return false },
    sleep: async () => {},
  })
  assert.equal(verdict, 'restart')
  assert.equal(probes, 2)

  // Friendly Chinese diagnostics
  assert.match(mesh.errorText('meshclient: device removed from the network', 1), /已从私网中被移除/)
  assert.match(mesh.errorText('invalid authkey expired', 1), /入网密钥无效或已过期/)

  // Atomic join staging preserves old state until replaceState
  const base = mkdtempSync(join(tmpdir(), 'dao-mesh-state-'))
  try {
    const state = join(base, 'dao.example.com')
    mkdirSync(state, { recursive: true })
    writeFileSync(join(state, 'tailscaled.state'), 'old-node')
    assert.equal(mesh.hasNode(state), true)

    const fresh = mesh.freshJoinDir(state)
    writeFileSync(join(fresh, 'tailscaled.state'), 'new-node')
    assert.equal(readFileSync(join(state, 'tailscaled.state'), 'utf8'), 'old-node')

    mesh.replaceState(state)
    assert.equal(readFileSync(join(state, 'tailscaled.state'), 'utf8'), 'new-node')
    assert.equal(existsSync(fresh), false)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('Built-in Mesh: shell scripts pass bash -n and compose.http01.yaml keeps isolated custom ports & mesh origin', () => {
  for (const rel of ['deploy/mesh/mesh.sh', 'scripts/deploy-remote.sh', 'scripts/build-mesh-helper.sh']) {
    execFileSync('bash', ['-n', join(ROOT, rel)], { stdio: 'pipe' })
  }
  const http01Compose = readFileSync(join(ROOT, 'deploy/mesh/compose.http01.yaml'), 'utf8')
  assert.match(http01Compose, /HEADSCALE_SERVER_URL:\s*https:\/\/\$\{DAO_MESH_HOST/)
  assert.match(http01Compose, /8080/)
  assert.match(http01Compose, /8443/)
  assert.match(http01Compose, /3479/)

  const baseMeshCompose = readFileSync(join(ROOT, 'deploy/mesh/compose.yaml'), 'utf8')
  assert.match(baseMeshCompose, /DAO_ORIGIN=\$\{DAO_MESH_ORIGIN:-http:\/\/dao\.mesh\.internal\}/)

  const mainCjs = readFileSync(join(ROOT, 'packages/desktop/main.cjs'), 'utf8')
  assert.match(mainCjs, /require\('\.\/mesh\.cjs'\)/)
  assert.match(mainCjs, /onBeforeSendHeaders/)
  assert.match(mainCjs, /joinMeshServer/)
  assert.match(mainCjs, /recoverMesh/)
  assert.match(mainCjs, /scheduleMeshRecovery/)
  assert.match(mainCjs, /powerMonitor\.on\('suspend'/)
  assert.match(mainCjs, /resolveProxy/)
})

test('Built-in Mesh: stuck tracker, dead-helper backoff recovery, OS proxy env, and link-local noise filtering', () => {
  // Exponential backoff caps at 30s for dead/failed helper revival
  assert.equal(mesh.recoveryBackoff(0, () => 0.5), 2000)
  assert.equal(mesh.recoveryBackoff(1, () => 0.5), 4000)
  assert.equal(mesh.recoveryBackoff(3, () => 0.5), 16000)
  assert.equal(mesh.recoveryBackoff(8, () => 0.5), 30000)

  // Stuck tracker fires only after continuous unreachable window and enforces cooldown
  const tracker = mesh.createStuckTracker({ stuckMs: 20_000, cooldownMs: 60_000 })
  assert.equal(tracker.noteUnreachable(1000), false)
  assert.equal(tracker.noteUnreachable(15_000), false)
  tracker.noteHealthy()
  assert.equal(tracker.noteUnreachable(25_000), false)
  assert.equal(tracker.noteUnreachable(45_000), true)
  // Inside cooldown window -> must not spam restarts
  assert.equal(tracker.noteUnreachable(50_000), false)
  assert.equal(tracker.noteUnreachable(80_000), false)
  // After cooldown expires + stuck window -> restarts again
  assert.equal(tracker.noteUnreachable(105_000), true)

  // Live macOS/OS proxy resolution maps Electron resolveProxy strings into Go proxy env vars
  const httpProxy = mesh.proxyEnvFromResolved('PROXY 127.0.0.1:7897; DIRECT', { PATH: '/usr/bin', ALL_PROXY: 'socks5://old:1' })
  assert.equal(httpProxy.HTTPS_PROXY, 'http://127.0.0.1:7897')
  assert.equal(httpProxy.HTTP_PROXY, 'http://127.0.0.1:7897')
  assert.equal(httpProxy.NO_PROXY, '127.0.0.1,localhost,::1')
  assert.equal(httpProxy.ALL_PROXY, undefined)

  const socksProxy = mesh.proxyEnvFromResolved('SOCKS5 127.0.0.1:1080', { HTTPS_PROXY: 'http://old:1' })
  assert.equal(socksProxy.ALL_PROXY, 'socks5://127.0.0.1:1080')
  assert.equal(socksProxy.HTTPS_PROXY, undefined)

  const direct = mesh.proxyEnvFromResolved('DIRECT', { PATH: '/usr/bin' })
  assert.equal(direct.HTTPS_PROXY, undefined)

  // networkSignature ignores macOS link-local churn (fe80:: / 169.254.x.x)
  const connectMod = require('../packages/desktop/connect.cjs') as {
    networkSignature: (ifaces: Record<string, Array<{ internal?: boolean; family?: string; address?: string }>>) => string
  }
  assert.equal(
    connectMod.networkSignature({
      awdl0: [{ internal: false, family: 'IPv6', address: 'fe80::1234:5678' }],
      en1: [{ internal: false, family: 'IPv4', address: '169.254.10.2' }],
      en0: [{ internal: false, family: 'IPv4', address: '10.0.0.5' }],
    }),
    'en0:IPv4:10.0.0.5',
  )
})
