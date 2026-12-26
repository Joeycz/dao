import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createApp } from '../packages/server/app.ts'
import { configuration } from '../packages/server/config.ts'
import { backupDataDir, restoreDataDir } from '../packages/server/ops.ts'

const require = createRequire(import.meta.url)
const { isAllowedDownloadUrl, classifyProbeFailure } = require('../packages/desktop/connect.cjs') as {
  isAllowedDownloadUrl: (rawUrl: string, activeOrigin: string) => boolean
  classifyProbeFailure: (origin: string, err: unknown) => { stage: string; error: string }
}

test('P2-01: install.sh passes bash syntax check and exposes unified deploy & lifecycle commands', () => {
  const scriptPath = resolve(import.meta.dirname, '../install.sh')
  execFileSync('bash', ['-n', scriptPath], { stdio: 'pipe' })
  const src = readFileSync(scriptPath, 'utf8')
  for (const cmd of ['local', 'docker', 'mesh', 'status', 'start', 'stop', 'update', 'backup', 'restore', 'doctor', 'uninstall']) {
    assert.ok(src.includes(cmd), `install.sh must support ${cmd}`)
  }
  assert.match(src, /registry\.npmmirror\.com/)
  assert.match(src, /npmmirror\.com\/mirrors\/electron/)
})

test('P2-02 & P2-04: Desktop download allowlist permits only same-origin artifact downloads and probe classifies Mesh DNS vs TLS failures', () => {
  const origin = 'http://dao.mesh.internal'
  const validId = randomUUID()
  assert.equal(isAllowedDownloadUrl(`${origin}/api/artifacts/${validId}/download`, origin), true)
  assert.equal(isAllowedDownloadUrl(`${origin}/api/jobs`, origin), false)
  assert.equal(isAllowedDownloadUrl(`https://evil.example.com/api/artifacts/${validId}/download`, origin), false)

  const meshDns = classifyProbeFailure('http://dao.mesh.internal', { cause: { code: 'ENOTFOUND', message: 'getaddrinfo ENOTFOUND' } })
  assert.equal(meshDns.stage, 'dns')
  assert.match(meshDns.error, /尚未加入自建私网/)

  const tlsErr = classifyProbeFailure('https://dao.example.com', { cause: { code: 'DEPTH_ZERO_SELF_SIGNED_CERT', message: 'self-signed certificate' } })
  assert.equal(tlsErr.stage, 'tls')
  assert.match(tlsErr.error, /TLS/)
})

test('P2-04 & P2-05: deliverable download enforces auth & binary decoding, diagnostics redacts all secrets, and online backup/restore round-trips cleanly', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dao-p2-ops-'))
  const restoreTarget = mkdtempSync(join(tmpdir(), 'dao-p2-restore-'))
  const archivePath = join(tmpdir(), `dao-p2-backup-${randomUUID().slice(0, 8)}.tar.gz`)

  const pdfBytes = Buffer.from('%PDF-1.4\n%Dao Deliverable Test\n', 'utf8')
  let deliverableId = ''

  const app = createApp(configuration({
    DAO_HOME: home,
    DAO_LOCAL_CALLERS: '0',
    DEEPSEEK_API_KEY: 'sk-never-leak-into-diagnostics-99999',
  }), {
    executor: {
      id: 'mock',
      displayName: 'Mock',
      async run(_input, hooks) {
        deliverableId = hooks.onSaveArtifact?.({
          content: `data:application/pdf;base64,${pdfBytes.toString('base64')}`,
          mimeType: 'application/pdf',
          filename: '调研报告.pdf',
          title: '产品调研报告',
          kind: 'deliverable',
        }) || ''
        hooks.onText('报告已生成并交付。')
      },
    },
  })

  try {
    const host = '127.0.0.1:5370'
    const pair = await app.inject({
      method: 'POST',
      url: '/api/pair',
      headers: { host, 'x-dao-client': 'test', 'idempotency-key': randomUUID() },
      payload: { token: app.dao.auth.bootstrapCode!, mode: 'bearer' },
    })
    const authHdr = { host, authorization: `Bearer ${pair.json().accessToken}` }

    // Seed workspace file + long-term memory + vault secret
    mkdirSync(join(home, 'workspace'), { recursive: true })
    writeFileSync(join(home, 'workspace/notes.md'), '# Important Workspace Note\n', 'utf8')
    app.dao.memory.saveMemory({ slug: 'user-pref', content: '喜欢简洁中文汇报', category: 'user' })
    app.dao.secrets.upsert({ name: 'billing_key', value: 'vault-secret-must-not-leak-88888', level: 'ask' })

    // Run job that emits a PDF deliverable
    await app.inject({
      method: 'POST',
      url: '/api/jobs',
      headers: { ...authHdr, 'x-dao-client': 'web', 'idempotency-key': randomUUID() },
      payload: { prompt: '请生成报告（含私密口令 prompt-secret-77777）' },
    })
    for (let i = 0; i < 40 && !deliverableId; i++) {
      await new Promise(r => setTimeout(r, 25))
    }
    assert.ok(deliverableId)

    // 1. Unauthenticated download MUST return 401
    const unauthDl = await app.inject({ method: 'GET', url: `/api/artifacts/${deliverableId}/download`, headers: { host } })
    assert.equal(unauthDl.statusCode, 401)

    // 2. Authenticated download returns exact decoded PDF bytes & attachment header
    const authDl = await app.inject({ method: 'GET', url: `/api/artifacts/${deliverableId}/download`, headers: authHdr })
    assert.equal(authDl.statusCode, 200)
    assert.equal(authDl.headers['content-type'], 'application/pdf')
    assert.match(String(authDl.headers['content-disposition']), /attachment;/)
    assert.deepEqual(authDl.rawPayload, pdfBytes)

    // 3. GET /api/diagnostics returns health summary and NEVER leaks API key, vault secret, or raw prompt!
    const diagRes = await app.inject({ method: 'GET', url: '/api/diagnostics', headers: authHdr })
    assert.equal(diagRes.statusCode, 200)
    const diagRaw = diagRes.body
    assert.doesNotMatch(diagRaw, /sk-never-leak-into-diagnostics-99999/)
    assert.doesNotMatch(diagRaw, /vault-secret-must-not-leak-88888/)
    assert.doesNotMatch(diagRaw, /prompt-secret-77777/)
    const diag = diagRes.json()
    assert.equal(diag.ok, true)
    assert.equal(diag.runtime.totalJobs, 1)
    assert.equal(diag.runtime.totalMemories, 1)
    assert.equal(diag.runtime.totalSecrets, 1)

    // 4. Online consistent backup (while app & WAL SQLite are LIVE!) -> restore into fresh target!
    const backup = backupDataDir(home, archivePath)
    assert.ok(backup.bytes > 0)
    assert.ok(existsSync(archivePath))

    // Seed sentinel file in restoreTarget to verify pre-restore backup preservation!
    writeFileSync(join(restoreTarget, 'old-sentinel.txt'), 'keep-me-for-rollback')
    const restored = restoreDataDir(archivePath, restoreTarget)
    assert.ok(restored.previousBackupDir && existsSync(join(restored.previousBackupDir, 'old-sentinel.txt')))
    assert.equal(readFileSync(join(restoreTarget, 'workspace/notes.md'), 'utf8'), '# Important Workspace Note\n')

    // Boot a brand-new Dao instance from the restored directory and verify jobs, memory, deliverables, and secrets survived!
    const appRestored = createApp(configuration({ DAO_HOME: restoreTarget, DAO_LOCAL_CALLERS: '0' }))
    try {
      const jobs = appRestored.dao.timeline.page().jobs
      assert.equal(jobs.length, 1)
      assert.equal(jobs[0]!.deliverables?.length, 1)
      assert.equal(jobs[0]!.deliverables![0]!.filename, '调研报告.pdf')
      assert.equal(appRestored.dao.memory.listMemories().length, 1)
      assert.equal(appRestored.dao.secrets.list().length, 1)
    } finally {
      await appRestored.close()
    }
    if (restored.previousBackupDir) rmSync(restored.previousBackupDir, { recursive: true, force: true })
  } finally {
    await app.close()
    rmSync(archivePath, { force: true })
    rmSync(home, { recursive: true, force: true })
    rmSync(restoreTarget, { recursive: true, force: true })
  }
})
