import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { listAuditEvents, openDatabase } from '../packages/server/db.ts'
import { runStorageRetention } from '../packages/server/retention.ts'
import { pruneSandboxCaches } from '../packages/server/sandbox-worker.ts'

test('storage retention prunes expired/excess media, old archives, and stale temp dirs while preserving deliverables, active jobs, user files, and blocking symlink escapes', t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dao-retention-'))
  const sessionsDir = join(dataDir, 'sessions')
  const workspaceDir = join(dataDir, 'workspace')
  const daoTmpDir = join(workspaceDir, '.dao-tmp')
  const daoUploadsDir = join(workspaceDir, '.dao-uploads')
  const userImgDir = join(workspaceDir, 'weibo-ops', 'img')
  const memTrashDir = join(dataDir, 'memory', '.trash')
  const outsideDir = mkdtempSync(join(tmpdir(), 'dao-retention-outside-'))
  for (const d of [sessionsDir, daoTmpDir, daoUploadsDir, userImgDir, memTrashDir]) {
    mkdirSync(d, { recursive: true })
  }
  const db = openDatabase(dataDir)
  t.after(() => {
    db.close()
    rmSync(dataDir, { recursive: true, force: true })
    rmSync(outsideDir, { recursive: true, force: true })
  })

  const now = Date.UTC(2026, 11, 29, 15, 0, 0)
  const day = 24 * 60 * 60 * 1000
  const hour = 60 * 60 * 1000

  // Create one completed job and one active running job
  db.prepare(`INSERT INTO jobs (id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run('job-done', 'done job', 'completed', now - 20 * day, now - 20 * day)
  db.prepare(`INSERT INTO jobs (id, prompt, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`).run('job-active', 'active job', 'running', now - 20 * day, now)

  const insertArt = db.prepare(`
    INSERT INTO artifacts (id, job_id, mime_type, byte_size, sha256, content, kind, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)

  // 1. Media artifacts:
  // - 2 expired (> 14d) on completed job -> MUST delete
  insertArt.run('media-old-1', 'job-done', 'image/png', 200_000, 's1', 'x', 'media', now - 20 * day)
  insertArt.run('media-old-2', 'job-done', 'image/png', 200_000, 's2', 'x', 'media', now - 16 * day)
  // - 1 expired on completed job BUT referenced by an approval -> MUST preserve
  insertArt.run('media-approved', 'job-done', 'image/png', 200_000, 's3', 'x', 'media', now - 25 * day)
  db.prepare(`
    INSERT INTO approvals (id, job_id, kind, title, target, summary, action_hash, artifact_id, created_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('appr-1', 'job-done', 'browser.action', 't', 'target', 'sum', 'a'.repeat(64), 'media-approved', now - 25 * day, now + day)
  // - 1 expired on active running job -> MUST preserve
  insertArt.run('media-active-job', 'job-active', 'image/png', 200_000, 's4', 'x', 'media', now - 20 * day)
  // - 5 fresh media artifacts on completed job with mediaMaxCount=3 -> oldest 2 MUST delete, newest 3 kept
  for (let i = 1; i <= 5; i++) {
    insertArt.run(`media-fresh-${i}`, 'job-done', 'image/jpeg', 100_000, `sf${i}`, 'x', 'media', now - (6 - i) * hour)
  }
  // - 1 very old deliverable & 1 very old general artifact -> MUST NEVER delete
  insertArt.run('deliv-old', 'job-done', 'image/png', 500_000, 'sd1', 'x', 'deliverable', now - 90 * day)
  insertArt.run('gen-old', 'job-done', 'text/markdown', 10_000, 'sg1', 'x', 'general', now - 90 * day)

  // 2. Expired operational metadata rows
  db.prepare(`INSERT INTO idempotency_keys (scope_key, request_hash, status_code, response_json, expires_at) VALUES (?, ?, ?, ?, ?)`).run('k-exp', 'h', 200, '{}', now - 1000)
  db.prepare(`INSERT INTO idempotency_keys (scope_key, request_hash, status_code, response_json, expires_at) VALUES (?, ?, ?, ?, ?)`).run('k-live', 'h', 200, '{}', now + 60_000)
  db.prepare(`INSERT INTO pairing_codes (code_hash, label, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?)`).run('p-old', 'old', now - 40 * day, now - 35 * day, now - 35 * day)
  db.prepare(`INSERT INTO sessions (id, auth_type, device_name, created_at, last_seen_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run('s-old', 'cookie', 'old-dev', now - 50 * day, now - 40 * day, now - 35 * day, now - 40 * day)
  db.prepare(`INSERT INTO sessions (id, auth_type, device_name, created_at, last_seen_at, expires_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)`).run('s-live', 'cookie', 'live-dev', now - day, now, now + 10 * day, null)

  // 3. Session archives (5 archives, maxKeep=2) + live session files
  writeFileSync(join(sessionsDir, 'main.jsonl'), '{"type":"session"}\n')
  writeFileSync(join(sessionsDir, 'main.locality'), 'private\n')
  writeFileSync(join(sessionsDir, 'pending-abc.jsonl'), '{"type":"session"}\n')
  for (let i = 1; i <= 5; i++) {
    const p = join(sessionsDir, `archive-${1700000000000 + i * 1000}.jsonl`)
    writeFileSync(p, 'a'.repeat(1024))
    const ts = new Date(now - (6 - i) * day)
    utimesSync(p, ts, ts)
  }

  // 4. Stale vs fresh .dao-tmp, .dao-uploads, user files, memory/.trash, and symlink escape attempts
  const oldLog = join(daoTmpDir, 'cmd-job1-12345678.log')
  const freshLog = join(daoTmpDir, 'cmd-job2-87654321.log')
  const oldChrome = join(daoTmpDir, 'org.chromium.Chromium.abc123')
  mkdirSync(oldChrome, { recursive: true })
  writeFileSync(join(oldChrome, 'tmp.dat'), 'z'.repeat(2048))
  writeFileSync(oldLog, 'x'.repeat(2048))
  writeFileSync(freshLog, 'y'.repeat(1024))
  utimesSync(oldLog, new Date(now - 48 * hour), new Date(now - 48 * hour))
  utimesSync(oldChrome, new Date(now - 48 * hour), new Date(now - 48 * hour))
  utimesSync(freshLog, new Date(now - 1 * hour), new Date(now - 1 * hour))

  const outsideSecret = join(outsideDir, 'keep-me.txt')
  writeFileSync(outsideSecret, 'important')
  symlinkSync(outsideSecret, join(daoTmpDir, 'cmd-sym-abcdef12.log'))
  symlinkSync(outsideDir, join(daoTmpDir, 'org.chromium.Chromium.sym999'))

  const oldStage = join(daoUploadsDir, randomUUID())
  const freshStage = join(daoUploadsDir, randomUUID())
  mkdirSync(oldStage, { recursive: true })
  mkdirSync(freshStage, { recursive: true })
  writeFileSync(join(oldStage, 'a.png'), 'p'.repeat(4096))
  writeFileSync(join(freshStage, 'b.png'), 'q'.repeat(4096))
  utimesSync(oldStage, new Date(now - 4 * hour), new Date(now - 4 * hour))
  utimesSync(freshStage, new Date(now - 10 * 60 * 1000), new Date(now - 10 * 60 * 1000))

  const userImg = join(userImgDir, 'keep.png')
  writeFileSync(userImg, 'user-image-asset')
  utimesSync(userImg, new Date(now - 60 * day), new Date(now - 60 * day))

  const oldTrash = join(memTrashDir, 'old-mem-123.md')
  const freshTrash = join(memTrashDir, 'fresh-mem-456.md')
  writeFileSync(oldTrash, 'old-trash')
  writeFileSync(freshTrash, 'fresh-trash')
  utimesSync(oldTrash, new Date(now - 45 * day), new Date(now - 45 * day))
  utimesSync(freshTrash, new Date(now - 2 * day), new Date(now - 2 * day))

  const report = runStorageRetention({
    db,
    dataDir,
    now,
    policy: {
      mediaRetentionDays: 14,
      mediaMaxCount: 3,
      mediaMaxBytes: 64 * 1024 * 1024,
      sessionArchiveMaxKeep: 2,
    },
    hasActiveJobs: () => false,
    forceVacuum: true,
  })

  // Assert exact deletions & preservations
  assert.equal(report.deletedMediaArtifacts, 4, '2 expired + 2 exceeding maxCount=3 must be deleted')
  assert.equal(report.reclaimedMediaBytes, 600_000)
  const remainingIds = (db.prepare('SELECT id FROM artifacts ORDER BY id').all() as Array<{ id: string }>).map(r => r.id)
  assert.deepEqual(remainingIds, [
    'deliv-old',
    'gen-old',
    'media-active-job',
    'media-approved',
    'media-fresh-3',
    'media-fresh-4',
    'media-fresh-5',
  ])

  assert.equal(report.deletedExpiredMetaRows, 3)
  assert.equal((db.prepare('SELECT count(*) as c FROM idempotency_keys').get() as { c: number }).c, 1)
  assert.equal((db.prepare('SELECT count(*) as c FROM sessions').get() as { c: number }).c, 1)

  assert.equal(report.deletedSessionArchives, 3)
  assert.equal(existsSync(join(sessionsDir, 'main.jsonl')), true)
  assert.equal(existsSync(join(sessionsDir, 'main.locality')), true)
  assert.equal(existsSync(join(sessionsDir, 'pending-abc.jsonl')), true)

  assert.equal(report.deletedTmpEntries, 2)
  assert.equal(existsSync(oldLog), false)
  assert.equal(existsSync(oldChrome), false)
  assert.equal(existsSync(freshLog), true)
  assert.equal(existsSync(outsideSecret), true, 'symlink escape target outside workspace MUST stay untouched')

  assert.equal(report.deletedStagedUploads, 1)
  assert.equal(existsSync(oldStage), false)
  assert.equal(existsSync(freshStage), true)
  assert.equal(existsSync(userImg), true, 'user workspace assets MUST never be deleted by retention')

  assert.equal(report.deletedMemoryTrash, 1)
  assert.equal(existsSync(oldTrash), false)
  assert.equal(existsSync(freshTrash), true)

  assert.equal(report.vacuumed, true)
  assert.equal(report.walCheckpointed, true)
  assert.ok(report.totalReclaimedBytes > 600_000)

  const auditsAfterFirst = listAuditEvents(db, 10).filter(e => e.eventType === 'storage.retention_pruned')
  assert.equal(auditsAfterFirst.length, 1)

  // Immediate no-op second run should NOT emit noisy audit logs
  const noopReport = runStorageRetention({
    db,
    dataDir,
    now,
    policy: {
      mediaRetentionDays: 14,
      mediaMaxCount: 3,
      mediaMaxBytes: 64 * 1024 * 1024,
      sessionArchiveMaxKeep: 2,
    },
    hasActiveJobs: () => false,
  })
  assert.equal(noopReport.totalReclaimedBytes, 0)
  assert.equal(listAuditEvents(db, 10).filter(e => e.eventType === 'storage.retention_pruned').length, 1)
})

test('pruneSandboxCaches cleans stale cdp/chromium tmp dirs & oversized npm cache without touching fresh dirs or symlinks', t => {
  const root = mkdtempSync(join(tmpdir(), 'dao-sandbox-prune-'))
  const fakeTmp = join(root, 'tmp')
  const fakeHome = join(root, 'home')
  const outside = mkdtempSync(join(tmpdir(), 'dao-sandbox-outside-'))
  mkdirSync(fakeTmp, { recursive: true })
  mkdirSync(join(fakeHome, '.npm', '_cacache', 'content-v2'), { recursive: true })
  mkdirSync(join(fakeHome, '.npm', '_logs'), { recursive: true })
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  const now = Date.UTC(2026, 11, 31, 13, 0, 0)
  const hour = 60 * 60 * 1000
  const day = 24 * hour

  const staleCdp = join(fakeTmp, 'cdp_offline5')
  const staleChrom = join(fakeTmp, 'org.chromium.Chromium.abc999')
  const freshCdp = join(fakeTmp, 'cdp_active1')
  const userDir = join(fakeTmp, 'my-unrelated-dir')
  for (const d of [staleCdp, staleChrom, freshCdp, userDir]) {
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, 'data.bin'), 'x'.repeat(4096))
  }
  utimesSync(staleCdp, new Date(now - 5 * hour), new Date(now - 5 * hour))
  utimesSync(staleChrom, new Date(now - 3 * hour), new Date(now - 3 * hour))
  utimesSync(freshCdp, new Date(now - 15 * 60 * 1000), new Date(now - 15 * 60 * 1000))
  utimesSync(userDir, new Date(now - 48 * hour), new Date(now - 48 * hour))

  const outsideKeep = join(outside, 'keep.txt')
  writeFileSync(outsideKeep, 'do-not-delete')
  symlinkSync(outside, join(fakeTmp, 'cdp_symlink_escape'))

  // Oversized npm cache (> 1 MiB threshold in test) + 1 old / 1 fresh npm log
  writeFileSync(join(fakeHome, '.npm', '_cacache', 'content-v2', 'blob.bin'), Buffer.alloc(1_500_000, 65))
  const oldNpmLog = join(fakeHome, '.npm', '_logs', 'old-debug.log')
  const freshNpmLog = join(fakeHome, '.npm', '_logs', 'fresh-debug.log')
  writeFileSync(oldNpmLog, 'old')
  writeFileSync(freshNpmLog, 'fresh')
  utimesSync(oldNpmLog, new Date(now - 10 * day), new Date(now - 10 * day))
  utimesSync(freshNpmLog, new Date(now - 1 * day), new Date(now - 1 * day))

  const report = pruneSandboxCaches({
    tmpDir: fakeTmp,
    homeDir: fakeHome,
    now,
    tmpMaxAgeMs: 2 * hour,
    npmCacheMaxBytes: 1024 * 1024,
  })

  assert.equal(report.deletedTmpDirs, 2)
  assert.equal(existsSync(staleCdp), false)
  assert.equal(existsSync(staleChrom), false)
  assert.equal(existsSync(freshCdp), true)
  assert.equal(existsSync(userDir), true)
  assert.equal(existsSync(outsideKeep), true)
  assert.equal(report.prunedNpmCache, true)
  assert.equal(existsSync(join(fakeHome, '.npm', '_cacache')), false)
  assert.equal(report.deletedNpmLogs, 1)
  assert.equal(existsSync(oldNpmLog), false)
  assert.equal(existsSync(freshNpmLog), true)

  // Verify worker-entrypoint.sh enforces Chromium disk & media cache bounds while preserving Cookies
  const entrypoint = readFileSync(join(import.meta.dirname, '../deploy/worker-entrypoint.sh'), 'utf8')
  assert.match(entrypoint, /--disk-cache-size=/)
  assert.match(entrypoint, /--media-cache-size=/)
  assert.match(entrypoint, /Default\/Cache/)
  assert.doesNotMatch(entrypoint, /rm -rf.*Cookies/)
})
