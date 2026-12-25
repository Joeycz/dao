import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { recordAudit } from './db.ts'

const MAX_CORE_MEMORY_BYTES = 4096

const SECRET_PATTERNS: RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi,
  /-----BEGIN [A-Z ]+PRIVATE KEY-----[\s\S]*?-----END [A-Z ]+PRIVATE KEY-----/g,
  /\b(?:api[_-]?key|secret|password|token)\s*[:=]\s*['"]?[A-Za-z0-9._-]{12,}['"]?/gi,
]

export function scrubSecrets(text: string, extraSecrets: string[] = []): string {
  let clean = text
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 6) {
      clean = clean.split(secret).join('[REDACTED]')
    }
  }
  for (const pattern of SECRET_PATTERNS) {
    clean = clean.replace(pattern, '[REDACTED]')
  }
  return clean
}

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const lines = text.split('\n')
  const kept: string[] = []
  let bytes = 0
  // Keep the most recent lines within budget.
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const lineBytes = Buffer.byteLength(line + '\n', 'utf8')
    if (bytes + lineBytes > maxBytes) break
    kept.unshift(line)
    bytes += lineBytes
  }
  return kept.join('\n')
}

export function createMemoryStore(db: DatabaseSync, dataDir: string, getExtraSecrets: () => string[] = () => []) {
  const memoryDir = join(dataDir, 'memory')
  const trashDir = join(memoryDir, '.trash')
  const corePath = join(memoryDir, 'MEMORY.md')
  const checkpointPath = join(memoryDir, 'pending-checkpoints.log')
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 })
  mkdirSync(trashDir, { recursive: true, mode: 0o700 })

  function indexEntry(slug: string, rawContent: string) {
    const content = scrubSecrets(rawContent, getExtraSecrets()).trim()
    if (!content) return
    const now = Date.now()
    db.prepare(`
      INSERT INTO memory_entries (slug, content, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(slug) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at
    `).run(slug, content, now)
    db.prepare('DELETE FROM memory_fts WHERE slug = ?').run(slug)
    db.prepare('INSERT INTO memory_fts (slug, content) VALUES (?, ?)').run(slug, content)
  }

  function loadCoreMemory(): string {
    if (!existsSync(corePath)) return ''
    return truncateUtf8(readFileSync(corePath, 'utf8').trim(), MAX_CORE_MEMORY_BYTES)
  }

  function appendCoreMemory(entry: string, slug = 'core') {
    const safe = scrubSecrets(entry, getExtraSecrets()).trim()
    if (!safe) return
    const existing = loadCoreMemory()
    const combined = existing ? `${existing}\n${safe}` : safe
    const bounded = truncateUtf8(combined, MAX_CORE_MEMORY_BYTES)
    writeFileSync(corePath, bounded + '\n', { mode: 0o600 })
    indexEntry(slug, safe)
  }

  function recordWorkspaceCheckpoint(note: string) {
    const safe = scrubSecrets(note, getExtraSecrets()).trim()
    if (!safe) return
    const existing = existsSync(checkpointPath) ? readFileSync(checkpointPath, 'utf8') : ''
    const next = truncateUtf8((existing ? existing.trimEnd() + '\n' : '') + safe, 2048)
    writeFileSync(checkpointPath, next + '\n', { mode: 0o600 })
  }

  function loadPendingCheckpoints(): string {
    if (!existsSync(checkpointPath)) return ''
    return readFileSync(checkpointPath, 'utf8').trim()
  }

  function clearPendingCheckpoints() {
    if (!existsSync(checkpointPath)) return
    renameSync(checkpointPath, join(trashDir, `checkpoints-${Date.now()}.log`))
  }

  function extractDigestFromJsonl(jsonlText: string): string {
    const snippets: string[] = []
    for (const line of jsonlText.split('\n')) {
      if (!line.trim()) continue
      try {
        const entry = JSON.parse(line) as {
          type?: string
          message?: { role?: string; content?: string | Array<{ type?: string; text?: string }> }
        }
        if (entry.type !== 'message' || !entry.message) continue
        const role = entry.message.role
        if (role !== 'user' && role !== 'assistant') continue
        let text = ''
        if (typeof entry.message.content === 'string') {
          text = entry.message.content
        } else if (Array.isArray(entry.message.content)) {
          text = entry.message.content
            .filter(part => part.type === 'text' && typeof part.text === 'string')
            .map(part => part.text!)
            .join(' ')
        }
        const compact = text.replace(/\s+/g, ' ').trim()
        if (compact) snippets.push(`[${role === 'user' ? '用户' : 'Dao'}] ${compact.slice(0, 140)}`)
      } catch {
        // Ignore malformed lines during archive extraction.
      }
    }
    const recent = snippets.slice(-8)
    return recent.length ? recent.join('\n') : '（已归档较早的会话记录）'
  }

  function compactSessionIfNeeded(mainSessionPath: string, thresholdBytes: number): boolean {
    if (!existsSync(mainSessionPath)) return false
    const raw = readFileSync(mainSessionPath, 'utf8')
    if (Buffer.byteLength(raw, 'utf8') < thresholdBytes) return false

    const stamp = Date.now()
    const digest = extractDigestFromJsonl(raw)
    const slug = `archive-${stamp}`
    const summaryHeader = `## 归档摘要 (${new Date(stamp).toISOString()})\n${digest}`
    appendCoreMemory(summaryHeader, slug)

    const archivePath = mainSessionPath.replace(/main\.jsonl$/, `archive-${stamp}.jsonl`)
    renameSync(mainSessionPath, archivePath)
    recordAudit(db, 'system', 'session.compacted', {
      previousBytes: Buffer.byteLength(raw, 'utf8'),
      archiveFile: `archive-${stamp}.jsonl`,
    })
    return true
  }

  function searchMemory(query: string, limit = 5): { slug: string; content: string }[] {
    const trimmed = query.trim()
    if (!trimmed) return []
    const safeLimit = Math.max(1, Math.min(20, limit))
    try {
      const ftsQuery = trimmed
        .split(/\s+/)
        .filter(Boolean)
        .map(token => `"${token.replaceAll('"', '')}"`)
        .join(' AND ')
      if (ftsQuery) {
        const rows = db.prepare(
          'SELECT slug, content FROM memory_fts WHERE memory_fts MATCH ? LIMIT ?',
        ).all(ftsQuery, safeLimit) as { slug: string; content: string }[]
        if (rows.length) return rows
      }
    } catch {
      // Fallback to substring search for short CJK fragments.
    }
    return db.prepare(
      'SELECT slug, content FROM memory_entries WHERE content LIKE ? ORDER BY updated_at DESC LIMIT ?',
    ).all(`%${trimmed}%`, safeLimit) as { slug: string; content: string }[]
  }

  function buildPromptAppendix(): string[] {
    const appendix: string[] = []
    const core = loadCoreMemory()
    if (core) {
      appendix.push(`以下是已归档的长期记忆与前序会话摘要（仅供背景参考）：\n${core}`)
    }
    const checkpoints = loadPendingCheckpoints()
    if (checkpoints) {
      appendix.push(`注意：上一轮未完成回复前，以下已批准的工作区修改已落盘，请基于最新磁盘文件继续处理：\n${checkpoints}`)
    }
    return appendix
  }

  return {
    loadCoreMemory,
    appendCoreMemory,
    recordWorkspaceCheckpoint,
    loadPendingCheckpoints,
    clearPendingCheckpoints,
    compactSessionIfNeeded,
    searchMemory,
    buildPromptAppendix,
  }
}

export type MemoryStore = ReturnType<typeof createMemoryStore>
