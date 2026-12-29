import { lstatSync, readdirSync, realpathSync, rmSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { recordAudit } from './db.ts'

export interface StorageRetentionPolicy {
  /** Retain browser media preview artifacts (`kind = 'media'`) up to this many days (default 14). */
  mediaRetentionDays: number
  /** Hard cap on retained `kind = 'media'` preview artifacts (default 120). */
  mediaMaxCount: number
  /** Hard cap on cumulative `byte_size` of `kind = 'media'` preview artifacts (default 64 MiB). */
  mediaMaxBytes: number
  /** Number of newest `archive-*.jsonl` files to keep under `<dataDir>/sessions` (default 10). */
  sessionArchiveMaxKeep: number
  /** Age threshold for stale Dao-owned temp logs & Chromium dirs inside `.dao-tmp` (default 24h). */
  tmpRetentionMs: number
  /** Age threshold for orphaned `.dao-uploads/<uuid>` staging dirs (default 2h). */
  stagedUploadRetentionMs: number
  /** Age threshold for deleted memory/checkpoint files in `<dataDir>/memory/.trash` (default 30d). */
  memoryTrashRetentionMs: number
  /** Age threshold for expired/revoked auth sessions and used/expired pairing codes (default 30d). */
  expiredAuthRetentionMs: number
  /** Trigger SQLite VACUUM automatically when idle and freelist exceeds this threshold (default 32 MiB). */
  vacuumFreelistThresholdBytes: number
}

export const DEFAULT_STORAGE_RETENTION_POLICY: StorageRetentionPolicy = {
  mediaRetentionDays: 14,
  mediaMaxCount: 120,
  mediaMaxBytes: 64 * 1024 * 1024,
  sessionArchiveMaxKeep: 10,
  tmpRetentionMs: 24 * 60 * 60 * 1000,
  stagedUploadRetentionMs: 2 * 60 * 60 * 1000,
  memoryTrashRetentionMs: 30 * 24 * 60 * 60 * 1000,
  expiredAuthRetentionMs: 30 * 24 * 60 * 60 * 1000,
  vacuumFreelistThresholdBytes: 32 * 1024 * 1024,
}

export interface StorageRetentionReport {
  deletedMediaArtifacts: number
  reclaimedMediaBytes: number
  deletedSessionArchives: number
  reclaimedArchiveBytes: number
  deletedTmpEntries: number
  reclaimedTmpBytes: number
  deletedStagedUploads: number
  reclaimedStagedBytes: number
  deletedMemoryTrash: number
  reclaimedTrashBytes: number
  deletedExpiredMetaRows: number
  walCheckpointed: boolean
  vacuumed: boolean
  totalReclaimedBytes: number
}

const SESSION_ARCHIVE_RE = /^archive-(?:rotated-|private-)?\d+(?:-[0-9a-f]{6,12})?\.jsonl$/
const DAO_TMP_LOG_RE = /^cmd-[a-zA-Z0-9_-]{1,12}-[0-9a-f]{8}\.log$/
const CHROMIUM_TMP_DIR_RE = /^org\.chromium\.Chromium\.[a-zA-Z0-9_.-]+$/
const STAGE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function measureEntryBytesNoFollow(targetPath: string, depth = 0): number {
  if (depth > 8) return 0
  const st = lstatSync(targetPath, { throwIfNoEntry: false })
  if (!st || st.isSymbolicLink()) return 0
  if (st.isFile()) return st.size
  if (!st.isDirectory()) return 0
  let sum = 0
  try {
    for (const name of readdirSync(targetPath)) {
      sum += measureEntryBytesNoFollow(join(targetPath, name), depth + 1)
    }
  } catch { /* ignore */ }
  return sum
}

function resolveSafeSubdir(parentDir: string, subdirName: string): string | null {
  try {
    const parentStat = lstatSync(parentDir, { throwIfNoEntry: false })
    if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) return null
    const realParent = realpathSync(parentDir)
    const candidate = join(realParent, subdirName)
    const st = lstatSync(candidate, { throwIfNoEntry: false })
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null
    const realCandidate = realpathSync(candidate)
    if (realCandidate !== candidate) return null
    return realCandidate
  } catch {
    return null
  }
}

export function runStorageRetention(options: {
  db: DatabaseSync
  dataDir: string
  policy?: Partial<StorageRetentionPolicy>
  now?: number
  hasActiveJobs?: () => boolean
  forceVacuum?: boolean
}): StorageRetentionReport {
  const policy: StorageRetentionPolicy = {
    ...DEFAULT_STORAGE_RETENTION_POLICY,
    ...options.policy,
  }
  const now = options.now ?? Date.now()
  const { db, dataDir } = options
  const report: StorageRetentionReport = {
    deletedMediaArtifacts: 0,
    reclaimedMediaBytes: 0,
    deletedSessionArchives: 0,
    reclaimedArchiveBytes: 0,
    deletedTmpEntries: 0,
    reclaimedTmpBytes: 0,
    deletedStagedUploads: 0,
    reclaimedStagedBytes: 0,
    deletedMemoryTrash: 0,
    reclaimedTrashBytes: 0,
    deletedExpiredMetaRows: 0,
    walCheckpointed: false,
    vacuumed: false,
    totalReclaimedBytes: 0,
  }

  // 1. Prune browser preview media artifacts (`kind = 'media'`) strictly preserving:
  //    - all deliverables (`kind = 'deliverable'`), approvals, and general artifacts
  //    - any artifact referenced by an approval row or belonging to an active job
  //    - at least the newest `minKeep` recent media previews (up to 20)
  const mediaRows = db.prepare(`
    SELECT a.id, a.byte_size, a.created_at
    FROM artifacts a
    WHERE a.kind = 'media'
      AND a.id NOT IN (SELECT artifact_id FROM approvals WHERE artifact_id IS NOT NULL)
      AND a.job_id NOT IN (SELECT id FROM jobs WHERE status IN ('running', 'queued', 'waiting_approval'))
    ORDER BY a.created_at DESC, a.rowid DESC
  `).all() as Array<{ id: string; byte_size: number; created_at: number }>

  const mediaCutoff = now - Math.max(1, policy.mediaRetentionDays) * 24 * 60 * 60 * 1000
  const maxCount = Math.max(1, policy.mediaMaxCount)
  const maxBytes = Math.max(1024 * 1024, policy.mediaMaxBytes)
  const minKeep = Math.min(20, maxCount)

  const deleteIds: string[] = []
  let keptCount = 0
  let keptBytes = 0
  for (const row of mediaRows) {
    const size = Math.max(0, Number(row.byte_size) || 0)
    const expiredByAge = row.created_at < mediaCutoff
    const exceedsCount = keptCount >= maxCount
    const exceedsBytes = keptCount >= minKeep && keptBytes + size > maxBytes
    if (expiredByAge || exceedsCount || exceedsBytes) {
      deleteIds.push(row.id)
      report.reclaimedMediaBytes += size
    } else {
      keptCount += 1
      keptBytes += size
    }
  }
  if (deleteIds.length > 0) {
    const delStmt = db.prepare('DELETE FROM artifacts WHERE id = ?')
    db.exec('BEGIN IMMEDIATE')
    try {
      for (const id of deleteIds) {
        const res = delStmt.run(id)
        report.deletedMediaArtifacts += Number(res.changes)
      }
      db.exec('COMMIT')
    } catch (err) {
      try { db.exec('ROLLBACK') } catch { /* ignore */ }
      throw err
    }
  }

  // 2. Clean expired operational metadata rows (idempotency keys, old pairing codes, old revoked/expired sessions).
  const authCutoff = now - Math.max(24 * 60 * 60 * 1000, policy.expiredAuthRetentionMs)
  const rIdem = db.prepare('DELETE FROM idempotency_keys WHERE expires_at < ?').run(now)
  const rPair = db.prepare('DELETE FROM pairing_codes WHERE expires_at < ? AND (used_at IS NOT NULL OR revoked_at IS NOT NULL OR expires_at < ?)').run(authCutoff, authCutoff)
  const rSess = db.prepare('DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ?').run(authCutoff, authCutoff)
  report.deletedExpiredMetaRows = Number(rIdem.changes) + Number(rPair.changes) + Number(rSess.changes)

  // 3. Prune old session archive files (`archive-*.jsonl`), keeping newest N.
  //    Never touches `main.jsonl`, `main.locality`, or active `pending-*.jsonl`.
  const sessionsDir = resolveSafeSubdir(dataDir, 'sessions')
  if (sessionsDir) {
    const archives = readdirSync(sessionsDir)
      .filter(name => SESSION_ARCHIVE_RE.test(name))
      .map(name => {
        const full = join(sessionsDir, name)
        const st = lstatSync(full, { throwIfNoEntry: false })
        if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) return null
        return { full, mtime: st.mtimeMs, size: st.size }
      })
      .filter((x): x is { full: string; mtime: number; size: number } => Boolean(x))
      .sort((a, b) => b.mtime - a.mtime)

    const keep = Math.max(1, policy.sessionArchiveMaxKeep)
    for (const stale of archives.slice(keep)) {
      try {
        if (dirname(realpathSync(stale.full)) !== sessionsDir) continue
        unlinkSync(stale.full)
        report.deletedSessionArchives += 1
        report.reclaimedArchiveBytes += stale.size
      } catch { /* ignore individual unlink race */ }
    }
  }

  // 4. Prune stale Dao-owned temp logs & Chromium dirs inside `<dataDir>/workspace/.dao-tmp`.
  const workspaceDir = resolveSafeSubdir(dataDir, 'workspace')
  if (workspaceDir) {
    const daoTmpDir = resolveSafeSubdir(workspaceDir, '.dao-tmp')
    if (daoTmpDir) {
      const tmpCutoff = now - Math.max(60_000, policy.tmpRetentionMs)
      for (const name of readdirSync(daoTmpDir)) {
        const full = join(daoTmpDir, name)
        const st = lstatSync(full, { throwIfNoEntry: false })
        if (!st || st.isSymbolicLink()) continue
        if (st.mtimeMs >= tmpCutoff) continue
        if (DAO_TMP_LOG_RE.test(name) && st.isFile() && st.nlink === 1) {
          try {
            if (dirname(realpathSync(full)) !== daoTmpDir) continue
            unlinkSync(full)
            report.deletedTmpEntries += 1
            report.reclaimedTmpBytes += st.size
          } catch { /* ignore */ }
        } else if (CHROMIUM_TMP_DIR_RE.test(name) && st.isDirectory()) {
          try {
            if (dirname(realpathSync(full)) !== daoTmpDir) continue
            const bytes = measureEntryBytesNoFollow(full)
            rmSync(full, { recursive: true, force: true })
            report.deletedTmpEntries += 1
            report.reclaimedTmpBytes += bytes
          } catch { /* ignore */ }
        }
      }
    }

    // 5. Prune orphaned browser upload staging directories inside `<dataDir>/workspace/.dao-uploads`.
    const uploadsStageDir = resolveSafeSubdir(workspaceDir, '.dao-uploads')
    if (uploadsStageDir) {
      const stageCutoff = now - Math.max(60_000, policy.stagedUploadRetentionMs)
      for (const name of readdirSync(uploadsStageDir)) {
        if (!STAGE_UUID_RE.test(name)) continue
        const full = join(uploadsStageDir, name)
        const st = lstatSync(full, { throwIfNoEntry: false })
        if (!st || st.isSymbolicLink() || !st.isDirectory()) continue
        if (st.mtimeMs >= stageCutoff) continue
        try {
          if (dirname(realpathSync(full)) !== uploadsStageDir) continue
          const bytes = measureEntryBytesNoFollow(full)
          rmSync(full, { recursive: true, force: true })
          report.deletedStagedUploads += 1
          report.reclaimedStagedBytes += bytes
        } catch { /* ignore */ }
      }
    }
  }

  // 6. Prune old trash files inside `<dataDir>/memory/.trash`.
  const memoryDir = resolveSafeSubdir(dataDir, 'memory')
  if (memoryDir) {
    const trashDir = resolveSafeSubdir(memoryDir, '.trash')
    if (trashDir) {
      const trashCutoff = now - Math.max(24 * 60 * 60 * 1000, policy.memoryTrashRetentionMs)
      for (const name of readdirSync(trashDir)) {
        const full = join(trashDir, name)
        const st = lstatSync(full, { throwIfNoEntry: false })
        if (!st || st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) continue
        if (st.mtimeMs >= trashCutoff) continue
        try {
          if (dirname(realpathSync(full)) !== trashDir) continue
          unlinkSync(full)
          report.deletedMemoryTrash += 1
          report.reclaimedTrashBytes += st.size
        } catch { /* ignore */ }
      }
    }
  }

  // 7. Gently checkpoint WAL and VACUUM when idle and SQLite freelist is significant.
  const isIdle = !(options.hasActiveJobs?.() ?? false)
  const dbMutated = report.deletedMediaArtifacts > 0 || report.deletedExpiredMetaRows > 0
  if (isIdle && (dbMutated || options.forceVacuum)) {
    try {
      const freelistCount = Number((db.prepare('PRAGMA freelist_count').get() as { freelist_count?: number } | undefined)?.freelist_count ?? 0)
      const pageSize = Number((db.prepare('PRAGMA page_size').get() as { page_size?: number } | undefined)?.page_size ?? 4096)
      const freelistBytes = freelistCount * pageSize
      if (options.forceVacuum || freelistBytes >= policy.vacuumFreelistThresholdBytes) {
        db.exec('VACUUM')
        report.vacuumed = true
      }
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      report.walCheckpointed = true
    } catch { /* non-fatal maintenance step */ }
  }

  report.totalReclaimedBytes =
    report.reclaimedMediaBytes
    + report.reclaimedArchiveBytes
    + report.reclaimedTmpBytes
    + report.reclaimedStagedBytes
    + report.reclaimedTrashBytes

  const totalActions =
    report.deletedMediaArtifacts
    + report.deletedSessionArchives
    + report.deletedTmpEntries
    + report.deletedStagedUploads
    + report.deletedMemoryTrash
    + report.deletedExpiredMetaRows
  if (totalActions > 0 || report.vacuumed) {
    try {
      recordAudit(db, 'system', 'storage.retention_pruned', {
        deletedMediaArtifacts: report.deletedMediaArtifacts,
        reclaimedMediaBytes: report.reclaimedMediaBytes,
        deletedSessionArchives: report.deletedSessionArchives,
        deletedTmpEntries: report.deletedTmpEntries,
        deletedStagedUploads: report.deletedStagedUploads,
        deletedMemoryTrash: report.deletedMemoryTrash,
        deletedExpiredMetaRows: report.deletedExpiredMetaRows,
        vacuumed: report.vacuumed,
        totalReclaimedBytes: report.totalReclaimedBytes,
      })
    } catch { /* ignore audit write failure */ }
  }

  return report
}
