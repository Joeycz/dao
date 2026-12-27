import { createHash, randomUUID } from 'node:crypto'
import { constants, existsSync, lstatSync, mkdirSync } from 'node:fs'
import { open, readFile } from 'node:fs/promises'
import { extname, join, relative, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { JobAttachment } from '../shared/protocol.ts'
import { recordAudit } from './db.ts'

const SAFE_INLINE_IMAGES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])

interface UploadRow {
  id: string
  filename: string
  mime_type: string
  byte_size: number
  sha256: string
  workspace_path: string
  created_at: number
}

export function isSafeInlineImageMime(mimeType: string): boolean {
  return SAFE_INLINE_IMAGES.has(mimeType.split(';')[0]!.trim().toLowerCase())
}

export function sanitizeUploadFilename(rawName: string): string {
  // Strip any directory traversal components, control characters, and characters rejected by workspace path guard.
  const base = rawName.replace(/^.*[\\/]/, '').replace(/[\0\r\n\t:/\\]/g, '_').replace(/[\p{Cc}]/gu, '').trim()
  let safe = base.replace(/\s+/g, ' ').slice(0, 110).trim()
  if (!safe || safe === '.' || safe === '..') safe = 'attachment.bin'
  // Workspace path guard blocks dot-prefixed segments; prefix dotfiles so the agent can always read them.
  if (safe.startsWith('.')) safe = `file-${safe.slice(1) || 'dot'}`
  return safe
}

function detectMimeFromMagicBytes(buf: Buffer): string | null {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
    && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) {
    return 'image/png'
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg'
  }
  if (buf.length >= 6 && buf.subarray(0, 4).toString('ascii') === 'GIF8'
    && (buf[4] === 0x37 || buf[4] === 0x39) && buf[5] === 0x61) {
    return 'image/gif'
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  if (buf.length >= 5 && buf.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf'
  }
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05)) {
    return 'application/zip'
  }
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return 'application/gzip'
  }
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') {
    return 'video/mp4'
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'OggS') {
    return 'audio/ogg'
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF'
    && buf.subarray(8, 12).toString('ascii') === 'WAVE') {
    return 'audio/wav'
  }
  if (buf.length >= 3 && (buf.subarray(0, 3).toString('ascii') === 'ID3' || (buf[0] === 0xff && (buf[1]! & 0xe0) === 0xe0))) {
    return 'audio/mpeg'
  }
  return null
}

function mimeFromExtension(filename: string): string | null {
  const ext = extname(filename).toLowerCase()
  switch (ext) {
    case '.png': return 'image/png'
    case '.jpg':
    case '.jpeg': return 'image/jpeg'
    case '.webp': return 'image/webp'
    case '.gif': return 'image/gif'
    case '.bmp': return 'image/bmp'
    case '.svg': return 'image/svg+xml'
    case '.pdf': return 'application/pdf'
    case '.doc': return 'application/msword'
    case '.docx': return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    case '.xls': return 'application/vnd.ms-excel'
    case '.xlsx': return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    case '.ppt': return 'application/vnd.ms-powerpoint'
    case '.pptx': return 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    case '.zip': return 'application/zip'
    case '.gz':
    case '.tgz': return 'application/gzip'
    case '.tar': return 'application/x-tar'
    case '.7z': return 'application/x-7z-compressed'
    case '.rar': return 'application/vnd.rar'
    case '.md':
    case '.markdown': return 'text/markdown'
    case '.txt':
    case '.log':
    case '.ini':
    case '.cfg':
    case '.conf':
    case '.env': return 'text/plain'
    case '.csv': return 'text/csv'
    case '.tsv': return 'text/tab-separated-values'
    case '.json':
    case '.jsonl': return 'application/json'
    case '.yaml':
    case '.yml': return 'text/yaml'
    case '.xml': return 'application/xml'
    case '.html':
    case '.htm': return 'text/html'
    case '.css': return 'text/css'
    case '.js':
    case '.mjs':
    case '.cjs': return 'text/javascript'
    case '.ts':
    case '.tsx':
    case '.jsx':
    case '.py':
    case '.go':
    case '.rs':
    case '.java':
    case '.c':
    case '.cc':
    case '.cpp':
    case '.h':
    case '.sh':
    case '.sql': return 'text/plain'
    case '.mp3': return 'audio/mpeg'
    case '.wav': return 'audio/wav'
    case '.m4a': return 'audio/mp4'
    case '.ogg': return 'audio/ogg'
    case '.mp4': return 'video/mp4'
    case '.mov': return 'video/quicktime'
    case '.webm': return 'video/webm'
    default: return null
  }
}

function detectUploadMime(filename: string, buf: Buffer, hint?: string): string {
  const magic = detectMimeFromMagicBytes(buf)
  const extMime = mimeFromExtension(filename)
  // Office OpenXML files (.docx/.xlsx/.pptx) start with ZIP magic bytes; preserve exact Office MIME.
  if (magic === 'application/zip' && extMime && extMime.includes('openxmlformats')) {
    return extMime
  }
  if (magic) return magic
  if (extMime) return extMime
  if (hint) {
    const cleanHint = hint.split(';')[0]!.trim().toLowerCase()
    if (/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(cleanHint) && cleanHint !== 'application/octet-stream') {
      return cleanHint
    }
  }
  return 'application/octet-stream'
}

function rowToAttachment(row: UploadRow): JobAttachment {
  return {
    id: row.id,
    filename: row.filename,
    mimeType: row.mime_type,
    byteSize: row.byte_size,
    workspacePath: row.workspace_path,
    isImage: isSafeInlineImageMime(row.mime_type),
    createdAt: row.created_at,
  }
}

export function createUploadStore(db: DatabaseSync, dataDir: string, options: { maxUploadBytes: number }) {
  const workspaceRoot = resolve(dataDir, 'workspace')
  const uploadsRoot = resolve(workspaceRoot, 'uploads')
  mkdirSync(uploadsRoot, { recursive: true, mode: 0o700 })

  const insertStmt = db.prepare(`
    INSERT INTO uploads (id, filename, mime_type, byte_size, sha256, workspace_path, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const selectByIdStmt = db.prepare('SELECT * FROM uploads WHERE id = ?')

  async function save(input: {
    filename: string
    mimeHint?: string
    data: Buffer
    actor?: string
  }): Promise<JobAttachment> {
    if (!Buffer.isBuffer(input.data) || input.data.length === 0) {
      throw new Error('不能上传空文件')
    }
    if (input.data.length > options.maxUploadBytes) {
      const limitMb = Math.max(1, Math.round(options.maxUploadBytes / (1024 * 1024)))
      throw new Error(`文件过大，单个附件上限为 ${limitMb} MB`)
    }
    const id = randomUUID()
    const safeName = sanitizeUploadFilename(input.filename || 'attachment.bin')
    const mimeType = detectUploadMime(safeName, input.data, input.mimeHint)
    const sha256 = createHash('sha256').update(input.data).digest('hex')
    const now = Date.now()
    const dayBucket = new Date(now).toISOString().slice(0, 10)
    const dayDir = join(uploadsRoot, dayBucket)
    mkdirSync(dayDir, { recursive: true, mode: 0o700 })

    const diskName = `${id.slice(0, 8)}-${safeName}`
    const fullPath = resolve(dayDir, diskName)
    if (!fullPath.startsWith(uploadsRoot + sep)) {
      throw new Error('附件路径无效')
    }

    const fh = await open(fullPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      await fh.writeFile(input.data)
    } finally {
      await fh.close()
    }

    const workspacePath = `/workspace/uploads/${dayBucket}/${diskName}`
    insertStmt.run(id, safeName, mimeType, input.data.length, sha256, workspacePath, now)
    recordAudit(db, input.actor ?? 'owner', 'upload.created', {
      uploadId: id,
      filename: safeName,
      mimeType,
      byteSize: input.data.length,
    })

    return {
      id,
      filename: safeName,
      mimeType,
      byteSize: input.data.length,
      workspacePath,
      isImage: isSafeInlineImageMime(mimeType),
      createdAt: now,
    }
  }

  function resolveHostPath(workspacePath: string): string | null {
    if (!workspacePath.startsWith('/workspace/uploads/')) return null
    const rel = workspacePath.slice('/workspace/uploads/'.length)
    if (!rel || rel.includes('..') || rel.includes('\\') || rel.includes('\0')) return null
    const full = resolve(uploadsRoot, rel)
    const relBack = relative(uploadsRoot, full)
    if (!relBack || relBack.startsWith('..') || relBack.includes(`..${sep}`)) return null
    return full
  }

  function resolveByIds(ids: string[]): JobAttachment[] {
    const out: JobAttachment[] = []
    const seen = new Set<string>()
    for (const rawId of ids) {
      const id = rawId.trim()
      if (!id || seen.has(id)) continue
      seen.add(id)
      const row = selectByIdStmt.get(id) as UploadRow | undefined
      if (!row) throw new Error('部分附件不存在或已失效，请重新上传')
      const hostPath = resolveHostPath(row.workspace_path)
      if (!hostPath || !existsSync(hostPath)) {
        throw new Error(`附件「${row.filename}」文件已缺失，请重新上传`)
      }
      out.push(rowToAttachment(row))
    }
    return out
  }

  async function readUpload(id: string): Promise<{ attachment: JobAttachment; data: Buffer } | null> {
    const row = selectByIdStmt.get(id) as UploadRow | undefined
    if (!row) return null
    const hostPath = resolveHostPath(row.workspace_path)
    if (!hostPath) return null
    const stat = lstatSync(hostPath, { throwIfNoEntry: false })
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) return null
    const data = await readFile(hostPath, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
    return { attachment: rowToAttachment(row), data }
  }

  return {
    maxUploadBytes: options.maxUploadBytes,
    save,
    resolveByIds,
    readUpload,
    resolveHostPath,
  }
}

export type UploadStore = ReturnType<typeof createUploadStore>
