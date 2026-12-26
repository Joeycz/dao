import { execFileSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { arch, platform, totalmem } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { Config } from './config.ts'
import { listAuditEvents, SCHEMA_VERSION } from './db.ts'
import { probeSandboxHealth } from './sandbox-worker.ts'

export interface DiagnosticCheck {
  name: string
  ok: boolean
  detail: string
}

export interface DiagnosticsReport {
  ok: boolean
  service: 'dao'
  version: string
  generatedAt: string
  deployProfile: string
  executionMode: string
  host: {
    platform: string
    arch: string
    nodeVersion: string
    totalMemoryMb: number
  }
  storage: {
    dataDirBytes: number
    freeDiskMb: number | null
    dbBytes: number
    schemaVersion: number
  }
  runtime: {
    sandboxConfigured: boolean
    sandboxHealthy: boolean
    browserConfigured: boolean
    browserReachable: boolean
    activeSessions: number
    totalJobs: number
    totalMemories: number
    totalSecrets: number
    totalSchedules: number
  }
  checks: DiagnosticCheck[]
  recentAuditTypes: Array<{ eventType: string; actor: string; createdAt: number }>
}

function dirSizeBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0
  let total = 0
  try {
    for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
      const full = join(dirPath, entry.name)
      try {
        if (entry.isSymbolicLink()) continue
        if (entry.isDirectory()) total += dirSizeBytes(full)
        else total += statSync(full).size
      } catch { /* ignore unreadable entries */ }
    }
  } catch { /* ignore */ }
  return total
}

async function probeBrowserReachable(endpoint: string | undefined): Promise<{ reachable: boolean; detail: string }> {
  if (!endpoint) return { reachable: false, detail: '未配置云端浏览器（DAO_BROWSER_WS_ENDPOINT）' }
  if (endpoint.startsWith('ws://') || endpoint.startsWith('wss://')) {
    return { reachable: true, detail: '已配置直连 CDP WebSocket 端点' }
  }
  try {
    const base = endpoint.replace(/\/+$/, '')
    const res = await fetch(`${base}/json/version`, { signal: AbortSignal.timeout(2_500) })
    if (!res.ok) return { reachable: false, detail: `CDP 返回 HTTP ${res.status}` }
    const info = await res.json() as { Browser?: string }
    return { reachable: true, detail: info.Browser || 'CDP 就绪' }
  } catch (err) {
    return { reachable: false, detail: err instanceof Error ? err.message : 'CDP 连接失败' }
  }
}

export async function runDiagnostics(
  config: Config,
  db: DatabaseSync,
  options: { providerConfigured?: boolean; model?: string } = {},
): Promise<DiagnosticsReport> {
  const checks: DiagnosticCheck[] = []

  // 1. SQLite integrity
  let dbOk = false
  let dbDetail = ''
  let schemaVersion = 0
  try {
    const quick = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
    schemaVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
    dbOk = quick?.quick_check === 'ok'
    dbDetail = dbOk ? `SQLite WAL 正常 (schema v${schemaVersion})` : `SQLite 检查异常: ${quick?.quick_check ?? 'unknown'}`
  } catch (err) {
    dbDetail = `SQLite 读取失败: ${err instanceof Error ? err.message : String(err)}`
  }
  checks.push({ name: 'sqlite', ok: dbOk, detail: dbDetail })

  // 2. Sandbox health
  let sandboxHealthy = false
  if (config.sandboxSocket) {
    const probe = await probeSandboxHealth(config.sandboxSocket, 1500)
    sandboxHealthy = probe.healthy
    checks.push({
      name: 'sandbox',
      ok: probe.healthy,
      detail: probe.healthy ? '独立容器沙箱健康' : `沙箱不可用: ${probe.error || '连接失败'}`,
    })
  } else {
    checks.push({
      name: 'sandbox',
      ok: true,
      detail: `本机模式（无容器沙箱，当前执行模式：${config.executionMode}）`,
    })
  }

  // 3. Browser reachability
  const browserProbe = await probeBrowserReachable(config.browserWsEndpoint)
  if (config.browserWsEndpoint) {
    checks.push({ name: 'browser', ok: browserProbe.reachable, detail: browserProbe.detail })
  } else {
    checks.push({ name: 'browser', ok: true, detail: browserProbe.detail })
  }

  // 4. Provider configuration
  const providerCount = Number((db.prepare('SELECT COUNT(*) AS c FROM providers WHERE enabled = 1').get() as { c: number }).c)
  const providerConfigured = options.providerConfigured ?? (providerCount > 0 || Boolean(config.apiKey))
  checks.push({
    name: 'provider',
    ok: providerConfigured,
    detail: providerConfigured
      ? `模型已配置（${options.model || config.model}，启用的模型源 ${Math.max(providerCount, config.apiKey ? 1 : 0)} 个）`
      : '尚未配置模型 API Key',
  })

  // 5. Storage & disk usage
  let freeDiskMb: number | null = null
  try {
    const fsStats = statfsSync(config.dataDir)
    freeDiskMb = Math.round((Number(fsStats.bavail) * Number(fsStats.bsize)) / (1024 * 1024))
  } catch { /* statfsSync may fail on virtual filesystems */ }
  const dbPath = join(config.dataDir, 'dao.db')
  const dbBytes = existsSync(dbPath) ? statSync(dbPath).size : 0
  const dataDirBytes = dirSizeBytes(config.dataDir)
  checks.push({
    name: 'disk',
    ok: freeDiskMb === null || freeDiskMb >= 256,
    detail: freeDiskMb !== null
      ? `数据目录 ${(dataDirBytes / (1024 * 1024)).toFixed(1)} MB · 可用磁盘 ${freeDiskMb} MB`
      : `数据目录 ${(dataDirBytes / (1024 * 1024)).toFixed(1)} MB`,
  })

  const now = Date.now()
  const activeSessions = Number((db.prepare('SELECT COUNT(*) AS c FROM sessions WHERE revoked_at IS NULL AND expires_at > ?').get(now) as { c: number }).c)
  const totalJobs = Number((db.prepare('SELECT COUNT(*) AS c FROM jobs').get() as { c: number }).c)
  const totalMemories = Number((db.prepare('SELECT COUNT(*) AS c FROM memory_entries WHERE deleted_at IS NULL').get() as { c: number }).c)
  const totalSecrets = Number((db.prepare('SELECT COUNT(*) AS c FROM secrets').get() as { c: number }).c)
  const totalSchedules = Number((db.prepare('SELECT COUNT(*) AS c FROM schedules').get() as { c: number }).c)

  // Strictly redacted audit metadata ONLY (never export raw detail payloads that could contain paths/hosts/user strings).
  const recentAuditTypes = listAuditEvents(db, 20).map(ev => ({
    eventType: ev.eventType,
    actor: ev.actor,
    createdAt: ev.createdAt,
  }))

  const criticalOk = checks.filter(c => c.name === 'sqlite' || (c.name === 'sandbox' && !!config.sandboxSocket)).every(c => c.ok)

  return {
    ok: criticalOk,
    service: 'dao',
    version: '0.9.0',
    generatedAt: new Date().toISOString(),
    deployProfile: config.deployProfile,
    executionMode: config.executionMode,
    host: {
      platform: platform(),
      arch: arch(),
      nodeVersion: process.version,
      totalMemoryMb: Math.round(totalmem() / (1024 * 1024)),
    },
    storage: {
      dataDirBytes,
      freeDiskMb,
      dbBytes,
      schemaVersion,
    },
    runtime: {
      sandboxConfigured: !!config.sandboxSocket,
      sandboxHealthy,
      browserConfigured: !!config.browserWsEndpoint,
      browserReachable: browserProbe.reachable,
      activeSessions,
      totalJobs,
      totalMemories,
      totalSecrets,
      totalSchedules,
    },
    checks,
    recentAuditTypes,
  }
}

/**
 * Online-safe atomic backup using SQLite VACUUM INTO + workspace/memory/sessions snapshot into a 0600 .tar.gz archive.
 */
export function backupDataDir(dataDir: string, outArchivePath: string): { archivePath: string; bytes: number; manifest: Record<string, unknown> } {
  const absData = resolve(dataDir)
  const absOut = resolve(outArchivePath)
  const dbPath = join(absData, 'dao.db')
  if (!existsSync(dbPath)) {
    throw new Error(`未找到 Dao 数据库：${dbPath}`)
  }

  const stageParent = mkdtempSync(join(resolve(absData, '..'), '.dao-backup-stage-'))
  const stageDir = join(stageParent, 'dao-backup')
  mkdirSync(stageDir, { recursive: true, mode: 0o700 })

  try {
    // Online consistent snapshot via SQLite VACUUM INTO (safe even while server writes under WAL!).
    const db = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const destSqlPath = join(stageDir, 'dao.db').replace(/'/g, "''")
      db.exec(`VACUUM INTO '${destSqlPath}'`)
    } finally {
      db.close()
    }

    const copiedDirs: string[] = []
    for (const sub of ['workspace', 'memory', 'sessions']) {
      const src = join(absData, sub)
      if (existsSync(src)) {
        cpSync(src, join(stageDir, sub), { recursive: true })
        copiedDirs.push(sub)
      }
    }

    const manifest = {
      service: 'dao',
      version: '0.9.0',
      schemaVersion: SCHEMA_VERSION,
      createdAt: new Date().toISOString(),
      included: ['dao.db', ...copiedDirs],
      encryptionNote: '模型密钥与凭证金库均在 dao.db 内以 AES-256-GCM 加密保存；请妥善以 0600 权限保管备份文件。',
    }
    writeFileSync(join(stageDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })

    mkdirSync(resolve(absOut, '..'), { recursive: true, mode: 0o700 })
    execFileSync('tar', ['-czf', absOut, '-C', stageParent, 'dao-backup'], { stdio: 'pipe' })
    const bytes = statSync(absOut).size
    return { archivePath: absOut, bytes, manifest }
  } finally {
    rmSync(stageParent, { recursive: true, force: true })
  }
}

/**
 * Validated restore with automatic pre-restore rollback backup of existing dataDir.
 */
export function restoreDataDir(archivePath: string, targetDataDir: string): {
  restoredDir: string
  previousBackupDir: string | null
  manifest: Record<string, unknown>
} {
  const absArchive = resolve(archivePath)
  const absTarget = resolve(targetDataDir)
  if (!existsSync(absArchive)) {
    throw new Error(`备份文件不存在：${absArchive}`)
  }

  const unpackParent = mkdtempSync(join(resolve(absTarget, '..'), '.dao-restore-stage-'))
  try {
    execFileSync('tar', ['-xzf', absArchive, '-C', unpackParent], { stdio: 'pipe' })
    const unpackedRoot = join(unpackParent, 'dao-backup')
    const manifestPath = join(unpackedRoot, 'manifest.json')
    const dbPath = join(unpackedRoot, 'dao.db')
    if (!existsSync(manifestPath) || !existsSync(dbPath)) {
      throw new Error('备份包校验失败：缺少 manifest.json 或 dao.db')
    }
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>

    // Verify SQLite integrity BEFORE touching existing target directory!
    const testDb = new DatabaseSync(dbPath, { readOnly: true })
    try {
      const check = testDb.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined
      if (check?.quick_check !== 'ok') {
        throw new Error(`备份数据库完整性校验失败: ${check?.quick_check ?? 'unknown'}`)
      }
    } finally {
      testDb.close()
    }

    let previousBackupDir: string | null = null
    if (existsSync(absTarget)) {
      previousBackupDir = `${absTarget}.pre-restore-${Date.now()}`
      renameSync(absTarget, previousBackupDir)
    }

    try {
      mkdirSync(absTarget, { recursive: true, mode: 0o700 })
      cpSync(dbPath, join(absTarget, 'dao.db'))
      for (const sub of ['workspace', 'memory', 'sessions']) {
        const src = join(unpackedRoot, sub)
        if (existsSync(src)) {
          cpSync(src, join(absTarget, sub), { recursive: true })
        }
      }
      return { restoredDir: absTarget, previousBackupDir, manifest }
    } catch (err) {
      // Roll back automatically if anything failed mid-copy.
      rmSync(absTarget, { recursive: true, force: true })
      if (previousBackupDir && existsSync(previousBackupDir)) {
        renameSync(previousBackupDir, absTarget)
      }
      throw new Error(`恢复失败并已自动回滚原数据：${err instanceof Error ? err.message : basename(absArchive)}`)
    }
  } finally {
    rmSync(unpackParent, { recursive: true, force: true })
  }
}
