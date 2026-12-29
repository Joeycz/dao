import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { CompactionRecord, MemoryCategory, MemoryItem, ProviderApi } from '../shared/protocol.ts'
import { recordAudit } from './db.ts'
import { resolveProviderEndpointUrl } from './provider.ts'
import { scrubSecrets } from './scrub.ts'

export { scrubSecrets }

const MAX_CORE_MEMORY_BYTES = 4096

function truncateUtf8(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  const lines = text.split('\n')
  const kept: string[] = []
  let bytes = 0
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!
    const lineBytes = Buffer.byteLength(line + '\n', 'utf8')
    if (bytes + lineBytes > maxBytes) break
    kept.unshift(line)
    bytes += lineBytes
  }
  return kept.join('\n')
}

function sanitizeSlug(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
  if (!clean || clean === 'memory' || clean === 'pending-checkpoints') {
    return `note-${Date.now()}`
  }
  return clean
}

export interface CompactionLlmTarget {
  baseUrl: string
  apiKey: string
  model: string
  api?: ProviderApi
}

export function createMemoryStore(db: DatabaseSync, dataDir: string, getExtraSecrets: () => string[] = () => []) {
  const memoryDir = join(dataDir, 'memory')
  const trashDir = join(memoryDir, '.trash')
  const corePath = join(memoryDir, 'MEMORY.md')
  const checkpointPath = join(memoryDir, 'pending-checkpoints.log')
  mkdirSync(memoryDir, { recursive: true, mode: 0o700 })
  mkdirSync(trashDir, { recursive: true, mode: 0o700 })

  function indexEntry(slug: string, rawContent: string, category: MemoryCategory = 'general') {
    const content = scrubSecrets(rawContent, getExtraSecrets()).trim()
    if (!content) return
    const now = Date.now()
    db.prepare(`
      INSERT INTO memory_entries (slug, content, category, updated_at, deleted_at) VALUES (?, ?, ?, ?, NULL)
      ON CONFLICT(slug) DO UPDATE SET
        content = excluded.content,
        category = excluded.category,
        updated_at = excluded.updated_at,
        deleted_at = NULL
    `).run(slug, content, category, now)
    db.prepare('DELETE FROM memory_fts WHERE slug = ?').run(slug)
    db.prepare('INSERT INTO memory_fts (slug, content) VALUES (?, ?)').run(slug, content)
  }

  function rebuildCoreMemory() {
    const rows = db.prepare(`
      SELECT slug, category, content
      FROM memory_entries
      WHERE deleted_at IS NULL
        AND category IN ('user', 'decision', 'project', 'archive')
        AND NOT (category = 'archive' AND slug LIKE 'compaction-%')
      ORDER BY updated_at ASC
    `).all() as Array<{ slug: string; category: MemoryCategory; content: string }>
    const blocks = rows
      .map(r => {
        const clean = scrubSecrets(r.content, getExtraSecrets()).trim()
        if (!clean) return ''
        if (r.category === 'archive') return clean
        return `- [${r.category}] (${r.slug}) ${clean.replace(/\s+/g, ' ').slice(0, 220)}`
      })
      .filter(Boolean)
    if (blocks.length === 0) {
      writeFileSync(corePath, '', { mode: 0o600 })
      return
    }
    const bounded = truncateUtf8(blocks.join('\n'), MAX_CORE_MEMORY_BYTES)
    writeFileSync(corePath, bounded + '\n', { mode: 0o600 })
  }

  function loadCoreMemory(): string {
    if (!existsSync(corePath)) return ''
    return truncateUtf8(readFileSync(corePath, 'utf8').trim(), MAX_CORE_MEMORY_BYTES)
  }

  function appendCoreMemory(entry: string, slug = 'core', category: MemoryCategory = 'archive') {
    const safe = scrubSecrets(entry, getExtraSecrets()).trim()
    if (!safe) return
    indexEntry(slug, safe, category)
    rebuildCoreMemory()
  }

  function saveMemory(input: { slug: string; content: string; category?: MemoryCategory }): MemoryItem {
    const slug = sanitizeSlug(input.slug)
    const category: MemoryCategory = input.category ?? 'general'
    const safe = scrubSecrets(input.content, getExtraSecrets()).trim()
    if (!safe) throw new Error('记忆内容不能为空')
    const filePath = join(memoryDir, `${slug}.md`)
    const md = `---\nslug: ${slug}\ncategory: ${category}\nupdated: ${new Date().toISOString()}\n---\n\n${safe}\n`
    writeFileSync(filePath, md, { mode: 0o600 })
    indexEntry(slug, safe, category)
    if (category === 'user' || category === 'decision' || category === 'project' || category === 'archive') {
      rebuildCoreMemory()
    }
    recordAudit(db, 'memory', 'memory.saved', { slug, category, bytes: Buffer.byteLength(safe, 'utf8') })
    return { slug, category, content: safe, updatedAt: Date.now() }
  }

  function forgetMemory(rawSlug: string): boolean {
    const slug = sanitizeSlug(rawSlug)
    const now = Date.now()
    const res = db.prepare('UPDATE memory_entries SET deleted_at = ? WHERE slug = ? AND deleted_at IS NULL').run(now, slug)
    db.prepare('DELETE FROM memory_fts WHERE slug = ?').run(slug)
    const filePath = join(memoryDir, `${slug}.md`)
    if (existsSync(filePath)) {
      renameSync(filePath, join(trashDir, `${slug}-${now}.md`))
    }
    if (res.changes > 0) {
      // Rebuild MEMORY.md from active entries so forgotten facts & archives NEVER leak back into prompts!
      rebuildCoreMemory()
      recordAudit(db, 'memory', 'memory.forgotten', { slug })
      return true
    }
    return false
  }

  function listMemories(category?: MemoryCategory, limit = 50): MemoryItem[] {
    const safeLimit = Math.max(1, Math.min(200, limit))
    const rows = category
      ? db.prepare('SELECT slug, category, content, updated_at FROM memory_entries WHERE deleted_at IS NULL AND category = ? ORDER BY updated_at DESC LIMIT ?').all(category, safeLimit)
      : db.prepare('SELECT slug, category, content, updated_at FROM memory_entries WHERE deleted_at IS NULL ORDER BY updated_at DESC LIMIT ?').all(safeLimit)
    return (rows as { slug: string; category: MemoryCategory; content: string; updated_at: number }[]).map(r => ({
      slug: r.slug,
      category: r.category,
      content: r.content,
      updatedAt: r.updated_at,
    }))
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
        if (compact) snippets.push(`[${role === 'user' ? '用户' : 'Dao'}] ${compact.slice(0, 180)}`)
      } catch {
        // Ignore malformed lines during archive extraction.
      }
    }
    const recent = snippets.slice(-12)
    return recent.length ? recent.join('\n') : '（已归档较早的会话记录）'
  }

  async function summarizeWithFastLlm(transcript: string, target: CompactionLlmTarget): Promise<string | null> {
    const systemPrompt = '你是记忆压缩助手。请将对话记录提炼为简洁的中文要点（不超过 300 字），按「用户偏好 / 关键进展与文件 / 待办与决策」分条输出；绝不要包含任何密钥、Token 或密码。'
    const userContent = scrubSecrets(transcript, getExtraSecrets()).slice(0, 6000)
    try {
      if (target.api === 'anthropic-messages') {
        const url = resolveProviderEndpointUrl(target.baseUrl, '/v1/messages')
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-api-key': target.apiKey,
            'anthropic-version': '2023-06-01',
          },
          body: JSON.stringify({
            model: target.model,
            max_tokens: 450,
            temperature: 0.1,
            system: systemPrompt,
            messages: [{ role: 'user', content: userContent }],
          }),
          redirect: 'manual',
          signal: AbortSignal.timeout(8_000),
        })
        if (res.status >= 300 && res.status < 400) {
          res.body?.cancel().catch(() => {})
          return null
        }
        if (!res.ok) return null
        const json = await res.json() as { content?: Array<{ type?: string; text?: string }> }
        const text = (json.content ?? [])
          .filter(b => b.type === 'text' && typeof b.text === 'string')
          .map(b => b.text!)
          .join('\n')
          .trim()
        return text ? scrubSecrets(text, getExtraSecrets()) : null
      }

      const url = resolveProviderEndpointUrl(target.baseUrl, '/v1/chat/completions')
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${target.apiKey}`,
        },
        body: JSON.stringify({
          model: target.model,
          temperature: 0.1,
          max_tokens: 450,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent },
          ],
        }),
        redirect: 'manual',
        signal: AbortSignal.timeout(8_000),
      })
      if (res.status >= 300 && res.status < 400) {
        res.body?.cancel().catch(() => {})
        return null
      }
      if (!res.ok) return null
      const json = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
      const text = json.choices?.[0]?.message?.content?.trim()
      return text ? scrubSecrets(text, getExtraSecrets()) : null
    } catch {
      return null
    }
  }

  async function compactSessionIfNeeded(
    mainSessionPath: string,
    thresholdBytes: number,
    options: { llmTarget?: CompactionLlmTarget | null; afterJobSeq?: number } = {},
  ): Promise<CompactionRecord | null> {
    if (!existsSync(mainSessionPath)) return null
    const raw = readFileSync(mainSessionPath, 'utf8')
    const previousBytes = Buffer.byteLength(raw, 'utf8')
    if (previousBytes < thresholdBytes) return null

    const stamp = Date.now()
    const rawDigest = extractDigestFromJsonl(raw)
    const llmSummary = options.llmTarget ? await summarizeWithFastLlm(rawDigest, options.llmTarget) : null
    const finalSummary = scrubSecrets(llmSummary || rawDigest, getExtraSecrets()).trim()

    const slug = `archive-${stamp}`
    const archiveFile = `archive-${stamp}.jsonl`
    const summaryHeader = `## 归档摘要 (${new Date(stamp).toISOString()})\n${finalSummary}`
    appendCoreMemory(summaryHeader, slug, 'archive')

    const archivePath = mainSessionPath.replace(/main\.jsonl$/, archiveFile)
    renameSync(mainSessionPath, archivePath)

    const seqRow = db.prepare(
      "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM jobs WHERE status IN ('completed', 'failed', 'cancelled')",
    ).get() as { max_seq: number }
    const afterJobSeq = options.afterJobSeq ?? Number(seqRow.max_seq)
    const inserted = db.prepare(
      'INSERT INTO compactions (after_job_seq, summary, archive_file, created_at) VALUES (?, ?, ?, ?)',
    ).run(afterJobSeq, finalSummary, archiveFile, stamp)

    recordAudit(db, 'system', 'session.compacted', {
      previousBytes,
      archiveFile,
      usedLlm: !!llmSummary,
    })

    return {
      id: Number(inserted.lastInsertRowid),
      afterJobSeq,
      summary: finalSummary,
      archiveFile,
      createdAt: stamp,
    }
  }

  /**
   * Persist a Pi SDK native compaction summary into FTS search + compactions timeline
   * WITHOUT duplicating it into MEMORY.md (Pi already injects its own compaction summary
   * into active context; duplicating it into system prompt breaks cross-turn cache and
   * crowds out core user preferences).
   */
  function recordNativeCompaction(input: {
    summary: string
    archiveFile?: string
    tokensBefore?: number
    estimatedTokensAfter?: number
    afterJobSeq?: number
  }): CompactionRecord | null {
    const cleanSummary = scrubSecrets(input.summary, getExtraSecrets()).trim()
    if (!cleanSummary) return null
    const stamp = Date.now()
    const slug = `compaction-${stamp}`
    const archiveFile = input.archiveFile?.trim() || `pi-compaction-${stamp}`
    indexEntry(slug, `## 会话阶段摘要 (${new Date(stamp).toISOString()})\n${cleanSummary}`, 'archive')

    const seqRow = db.prepare(
      "SELECT COALESCE(MAX(seq), 0) AS max_seq FROM jobs WHERE status IN ('completed', 'failed', 'cancelled')",
    ).get() as { max_seq: number }
    const afterJobSeq = input.afterJobSeq ?? Number(seqRow.max_seq)
    const inserted = db.prepare(
      'INSERT INTO compactions (after_job_seq, summary, archive_file, created_at) VALUES (?, ?, ?, ?)',
    ).run(afterJobSeq, cleanSummary, archiveFile, stamp)

    recordAudit(db, 'system', 'session.compacted', {
      mode: 'pi-native',
      archiveFile,
      tokensBefore: input.tokensBefore ?? null,
      estimatedTokensAfter: input.estimatedTokensAfter ?? null,
    })

    return {
      id: Number(inserted.lastInsertRowid),
      afterJobSeq,
      summary: cleanSummary,
      archiveFile,
      createdAt: stamp,
    }
  }

  function listCompactions(limit = 50): CompactionRecord[] {
    const rows = db.prepare(
      'SELECT id, after_job_seq, summary, archive_file, created_at FROM compactions ORDER BY id DESC LIMIT ?',
    ).all(Math.max(1, Math.min(200, limit))) as {
      id: number
      after_job_seq: number
      summary: string
      archive_file: string
      created_at: number
    }[]
    return rows.reverse().map(r => ({
      id: r.id,
      afterJobSeq: r.after_job_seq,
      summary: r.summary,
      archiveFile: r.archive_file,
      createdAt: r.created_at,
    }))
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
      'SELECT slug, content FROM memory_entries WHERE deleted_at IS NULL AND content LIKE ? ORDER BY updated_at DESC LIMIT ?',
    ).all(`%${trimmed}%`, safeLimit) as { slug: string; content: string }[]
  }

  function buildPromptAppendix(): string[] {
    const appendix: string[] = []
    const core = loadCoreMemory()
    if (core) {
      appendix.push(`以下是已归档的长期记忆与前序会话摘要（可使用 memory_search 检索更多细节，使用 memory_save 记录重要事实）：\n${core}`)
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
    saveMemory,
    forgetMemory,
    listMemories,
    recordWorkspaceCheckpoint,
    loadPendingCheckpoints,
    clearPendingCheckpoints,
    compactSessionIfNeeded,
    recordNativeCompaction,
    listCompactions,
    searchMemory,
    buildPromptAppendix,
  }
}

export type MemoryStore = ReturnType<typeof createMemoryStore>
