import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, unlinkSync, writeSync } from 'node:fs'
import { open, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import {
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  resizeImage,
  type BashOperations,
  type ToolDefinition,
} from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ExecutionMode } from '../../shared/protocol.ts'
import type { OrgPolicy } from '../config.ts'
import { scrubSecrets } from '../memory.ts'
import { createLocalSandboxedBashOperations, createRemoteSandboxBashOperations } from '../sandbox-worker.ts'
import { assessShellCommand } from './retry-policy.ts'
import { buildContentSummary, computeActionHash, type ExecutorHooks } from './types.ts'

// Pi sees a logical cwd. File operations map it strictly onto <dataDir>/workspace.
export const WORKSPACE_CWD = resolve('/workspace')
export const FILE_TOOLS = new Set(['read', 'ls', 'find', 'grep', 'edit', 'write', 'deliver_file'])

export const DEFAULT_BASH_MAX_BYTES = 8 * 1024
export const DEFAULT_BASH_MAX_LINES = 200
export const DEFAULT_READ_TEXT_MAX_LINES = 500
export const DEFAULT_READ_TEXT_MAX_BYTES = 16 * 1024
export const DEFAULT_READ_IMAGE_MAX_WIDTH = 1600
export const DEFAULT_READ_IMAGE_MAX_HEIGHT = 2000
export const DEFAULT_READ_IMAGE_MAX_BASE64_BYTES = 360 * 1024
export const DEFAULT_READ_IMAGE_JPEG_QUALITY = 82
const MAX_BASH_CAPTURE_BYTES = 2 * 1024 * 1024
const DAO_TMP_LOG_RE = /^cmd-[a-zA-Z0-9_-]{1,12}-[0-9a-f]{8}\.log$/

export interface CompressedImageResult {
  data: string
  mimeType: string
  wasResized: boolean
  dimensionNote?: string
}

/**
 * Downscale/re-encode oversized images for LLM vision context while preserving readability
 * on standard cards (up to 1600x2000) and gracefully falling back to the raw buffer if WASM
 * image processing is unavailable or returns null.
 */
export async function compressImageBufferForModel(
  buffer: Buffer,
  mimeType: string,
  options: {
    maxWidth?: number
    maxHeight?: number
    maxBytes?: number
    jpegQuality?: number
  } = {},
): Promise<CompressedImageResult> {
  const cleanMime = mimeType.split(';')[0]?.trim().toLowerCase() || 'image/png'
  const maxWidth = options.maxWidth ?? DEFAULT_READ_IMAGE_MAX_WIDTH
  const maxHeight = options.maxHeight ?? DEFAULT_READ_IMAGE_MAX_HEIGHT
  const maxBytes = options.maxBytes ?? DEFAULT_READ_IMAGE_MAX_BASE64_BYTES
  const jpegQuality = options.jpegQuality ?? DEFAULT_READ_IMAGE_JPEG_QUALITY
  const rawBase64Bytes = Math.ceil(buffer.byteLength / 3) * 4

  // Keep small animated GIFs untouched so frame data isn't flattened unnecessarily.
  if (cleanMime === 'image/gif' && rawBase64Bytes <= maxBytes) {
    return {
      data: buffer.toString('base64'),
      mimeType: cleanMime,
      wasResized: false,
    }
  }

  try {
    const resized = await resizeImage(buffer, cleanMime, {
      maxWidth,
      maxHeight,
      maxBytes,
      jpegQuality,
    })
    if (resized && resized.data) {
      const dimensionNote = resized.wasResized
        ? `[图片已优化：原始 ${resized.originalWidth}x${resized.originalHeight} -> 当前 ${resized.width}x${resized.height}（${resized.mimeType}，约 ${(resized.data.length / 1024).toFixed(0)} KB base64）；如需检查超长图局部文字细节请先裁剪局部片段]`
        : undefined
      return {
        data: resized.data,
        mimeType: resized.mimeType,
        wasResized: resized.wasResized,
        dimensionNote,
      }
    }
  } catch {
    // Graceful fallback to original image bytes so image inspection never breaks.
  }

  return {
    data: buffer.toString('base64'),
    mimeType: cleanMime,
    wasResized: false,
  }
}

function decodeUtf8HeadBuffer(buf: Buffer): string {
  if (buf.length === 0) return ''
  // Trim trailing incomplete UTF-8 multi-byte sequence if the byte cut landed mid-character.
  let end = buf.length
  let cont = 0
  while (end > 0 && cont < 3 && (buf[end - 1]! & 0xc0) === 0x80) {
    end -= 1
    cont += 1
  }
  if (end > 0) {
    const lead = buf[end - 1]!
    let expected = 1
    if ((lead & 0xe0) === 0xc0) expected = 2
    else if ((lead & 0xf0) === 0xe0) expected = 3
    else if ((lead & 0xf8) === 0xf0) expected = 4
    if (expected > cont + 1) {
      end -= 1
    } else {
      end = buf.length
    }
  }
  return buf.subarray(0, end).toString('utf8')
}

function decodeUtf8TailBuffer(buf: Buffer): string {
  if (buf.length === 0) return ''
  // Skip leading UTF-8 continuation bytes if the ring cut landed mid-character.
  let start = 0
  while (start < buf.length && start < 4 && (buf[start]! & 0xc0) === 0x80) {
    start += 1
  }
  return buf.subarray(start).toString('utf8')
}

/**
 * Capture up to `maxBytes` of shell output while preserving BOTH the opening head and the
 * real trailing tail when output exceeds the cap (critical for build/test summaries at exit).
 */
export function createBashOutputCapture(maxBytes = MAX_BASH_CAPTURE_BYTES) {
  const safeMax = Math.max(1024, maxBytes)
  const headLimit = Math.floor(safeMax / 2)
  const tailLimit = safeMax - headLimit
  const headChunks: Buffer[] = []
  let headBytes = 0
  const tailChunks: Buffer[] = []
  let tailBytes = 0
  let totalRawBytes = 0
  let overflowed = false

  return {
    push(chunk: Buffer) {
      if (chunk.length === 0) return
      totalRawBytes += chunk.length
      let rest = chunk
      if (headBytes < headLimit) {
        const take = Math.min(rest.length, headLimit - headBytes)
        headChunks.push(rest.subarray(0, take))
        headBytes += take
        rest = rest.subarray(take)
      }
      if (rest.length === 0) return
      if (rest.length >= tailLimit) {
        overflowed = overflowed || tailBytes > 0 || rest.length > tailLimit
        tailChunks.length = 0
        tailChunks.push(rest.subarray(rest.length - tailLimit))
        tailBytes = tailLimit
        return
      }
      tailChunks.push(rest)
      tailBytes += rest.length
      while (tailBytes > tailLimit && tailChunks.length > 0) {
        overflowed = true
        const excess = tailBytes - tailLimit
        const first = tailChunks[0]!
        if (first.length <= excess) {
          tailChunks.shift()
          tailBytes -= first.length
        } else {
          tailChunks[0] = first.subarray(excess)
          tailBytes -= excess
        }
      }
    },
    finalize(): { text: string; overflowed: boolean; totalRawBytes: number } {
      if (totalRawBytes === 0) return { text: '', overflowed: false, totalRawBytes: 0 }
      if (!overflowed) {
        return {
          text: Buffer.concat([...headChunks, ...tailChunks]).toString('utf8'),
          overflowed: false,
          totalRawBytes,
        }
      }
      const headText = decodeUtf8HeadBuffer(Buffer.concat(headChunks))
      const tailText = decodeUtf8TailBuffer(Buffer.concat(tailChunks))
      const omittedKb = Math.max(0, (totalRawBytes - headBytes - tailBytes) / 1024).toFixed(1)
      return {
        text: `${headText}\n[dao: 命令原始输出超过 ${(safeMax / (1024 * 1024)).toFixed(1)} MB 捕获上限，已保留前部与尾部输出，中间约 ${omittedKb} KB 已省略]\n${tailText}`,
        overflowed: true,
        totalRawBytes,
      }
    },
  }
}

function detectImageMimeFromBuffer(header: Buffer): string | null {
  const bytesRead = header.length
  if (bytesRead >= 8 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47
    && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) {
    return 'image/png'
  }
  if (bytesRead >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytesRead >= 6 && header.subarray(0, 4).toString('ascii') === 'GIF8'
    && (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61) {
    return 'image/gif'
  }
  if (bytesRead >= 12 && header.subarray(0, 4).toString('ascii') === 'RIFF'
    && header.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  if (bytesRead >= 2 && header[0] === 0x42 && header[1] === 0x4d) {
    return 'image/bmp'
  }
  return null
}

function mapSafeWorkspaceFsError(err: unknown, rootPath?: string): Error {
  const code = (err as NodeJS.ErrnoException | null | undefined)?.code
  if (code === 'ENOENT' || code === 'ENOTDIR') return new Error('找不到文件')
  if (code === 'ELOOP') return new Error('工作区禁止链接或特殊文件')
  if (code === 'EISDIR') return new Error('目标为目录，不是文件')
  if (code === 'EACCES' || code === 'EPERM') return new Error('无权限读取该文件')
  if (err instanceof Error) {
    if (!code && (!rootPath || !err.message.includes(rootPath))) {
      return err
    }
  }
  return new Error('读取文件失败')
}

export interface ReadDedupEntry {
  sha256: string
  isImage: boolean
}

export interface ReadDedupCache {
  entries: Map<string, ReadDedupEntry>
  imagesReadCount: number
  seedInlineFile(relOrWorkspacePath: string, sha256: string, isImage: boolean): void
  invalidateFile(relPosix: string): void
  clear(): void
}

export function createReadDedupCache(): ReadDedupCache {
  const entries = new Map<string, ReadDedupEntry>()
  const normalizeKeyPath = (raw: string) => {
    const trimmed = raw.trim()
    const stripped = trimmed === '/workspace'
      ? ''
      : trimmed.startsWith('/workspace/')
        ? trimmed.slice('/workspace/'.length)
        : trimmed.replace(/^\.\//, '')
    return stripped.replace(/\\/g, '/')
  }
  const cache: ReadDedupCache = {
    entries,
    imagesReadCount: 0,
    seedInlineFile(rawPath: string, sha256: string, isImage: boolean) {
      const rel = normalizeKeyPath(rawPath)
      if (!rel || !sha256) return
      entries.set(isImage ? `${rel}|img` : `${rel}|1|default`, { sha256, isImage })
    },
    invalidateFile(relPosix: string) {
      const prefix = `${relPosix}|`
      for (const k of Array.from(entries.keys())) {
        if (k.startsWith(prefix)) entries.delete(k)
      }
    },
    clear() {
      entries.clear()
      cache.imagesReadCount = 0
    },
  }
  return cache
}

function sliceUtf8Head(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) lo = mid
    else hi = mid - 1
  }
  // Never end on a lone high surrogate (0xD800–0xDBFF).
  if (lo > 0) {
    const code = text.charCodeAt(lo - 1)
    if (code >= 0xd800 && code <= 0xdbff) lo -= 1
  }
  return text.slice(0, lo)
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (Buffer.byteLength(text.slice(mid), 'utf8') <= maxBytes) hi = mid
    else lo = mid + 1
  }
  // Never start on a lone low surrogate (0xDC00–0xDFFF).
  if (lo < text.length) {
    const code = text.charCodeAt(lo)
    if (code >= 0xdc00 && code <= 0xdfff) lo += 1
  }
  return text.slice(lo)
}

/**
 * Keep both opening context/first errors (head) and final results/exit details (tail) when
 * shell output exceeds the default budget, avoiding 50 KiB log dumps from inflating subsequent turns.
 */
export function compactBashOutput(
  rawOutput: string,
  options: { maxBytes?: number; maxLines?: number; fullLogHintPath?: string; partialCapture?: boolean } = {},
): { text: string; truncated: boolean } {
  const maxBytes = options.maxBytes ?? DEFAULT_BASH_MAX_BYTES
  const maxLines = options.maxLines ?? DEFAULT_BASH_MAX_LINES
  const totalBytes = Buffer.byteLength(rawOutput, 'utf8')
  const lines = rawOutput.split('\n')
  if (totalBytes <= maxBytes && lines.length <= maxLines) {
    return { text: rawOutput, truncated: false }
  }

  const headMaxLines = Math.max(15, Math.floor(maxLines * 0.3))
  const tailMaxLines = Math.max(25, maxLines - headMaxLines)
  const headMaxBytes = Math.max(1024, Math.floor(maxBytes * 0.32))
  const tailMaxBytes = Math.max(1536, maxBytes - headMaxBytes)

  let headText = lines.slice(0, headMaxLines).join('\n')
  if (Buffer.byteLength(headText, 'utf8') > headMaxBytes) {
    headText = sliceUtf8Head(headText, headMaxBytes)
  }
  let tailText = lines.slice(-tailMaxLines).join('\n')
  if (Buffer.byteLength(tailText, 'utf8') > tailMaxBytes) {
    tailText = sliceUtf8Tail(tailText, tailMaxBytes)
  }

  const keptBytes = Buffer.byteLength(headText, 'utf8') + Buffer.byteLength(tailText, 'utf8')
  const omittedBytes = Math.max(0, totalBytes - keptBytes)
  const headLineCount = headText ? headText.split('\n').length : 0
  const tailLineCount = tailText ? tailText.split('\n').length : 0
  const omittedLines = Math.max(0, lines.length - headLineCount - tailLineCount)
  const totalKb = (totalBytes / 1024).toFixed(1)
  const omittedKb = (omittedBytes / 1024).toFixed(1)
  const logHint = options.fullLogHintPath
    ? (options.partialCapture
        ? `；首尾捕获片段已保存至 ${options.fullLogHintPath}（原始输出超过捕获上限，中间部分未保留），可用 sed/tail/grep 查看`
        : `；完整输出已保存至 ${options.fullLogHintPath}，可用 sed/tail/grep 查看所需片段，无需重新执行命令`)
    : ''
  const marker = `\n\n... [输出已截断：省略中间 ${omittedLines} 行 / 约 ${omittedKb} KB，总计 ${lines.length} 行 / ${totalKb} KB${logHint}] ...\n\n`
  return {
    text: `${headText}${marker}${tailText}`,
    truncated: true,
  }
}

function saveTruncatedBashLog(
  workspaceRoot: string,
  jobId: string,
  fullText: string,
  secrets: string[] = [],
): string | undefined {
  try {
    const realRoot = realpathSync(workspaceRoot)
    const tmpDir = join(realRoot, '.dao-tmp')
    const existingDirStat = lstatSync(tmpDir, { throwIfNoEntry: false })
    if (existingDirStat) {
      // Refuse to touch .dao-tmp if sandbox replaced it with a symlink or non-directory.
      if (existingDirStat.isSymbolicLink() || !existingDirStat.isDirectory()) return undefined
    } else {
      mkdirSync(tmpDir, { mode: 0o700 })
    }
    const verifiedDirStat = lstatSync(tmpDir, { throwIfNoEntry: false })
    if (!verifiedDirStat || verifiedDirStat.isSymbolicLink() || !verifiedDirStat.isDirectory()) return undefined
    const realTmpDir = realpathSync(tmpDir)
    if (realTmpDir !== join(realRoot, '.dao-tmp')) return undefined

    const safeJob = jobId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'job'
    const filename = `cmd-${safeJob}-${randomUUID().slice(0, 8)}.log`
    const fullPath = join(realTmpDir, filename)
    const scrubbed = scrubSecrets(fullText, secrets)
    const fd = openSync(fullPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
    try {
      const payload = Buffer.from(scrubbed, 'utf8')
      let offset = 0
      while (offset < payload.length) {
        offset += writeSync(fd, payload, offset, payload.length - offset)
      }
    } finally {
      closeSync(fd)
    }

    // Best-effort prune old Dao-owned command logs strictly inside realTmpDir using lstat (never deleting the file just written).
    const candidates = readdirSync(realTmpDir)
      .filter(f => f !== filename && DAO_TMP_LOG_RE.test(f))
      .slice(0, 200)
    if (candidates.length > 39) {
      const existing = candidates
        .map(f => {
          const p = join(realTmpDir, f)
          try {
            const st = lstatSync(p)
            if (!st.isFile() || st.isSymbolicLink() || st.nlink !== 1) return null
            return { p, mtime: st.mtimeMs }
          } catch {
            return null
          }
        })
        .filter((x): x is { p: string; mtime: number } => Boolean(x))
        .sort((a, b) => b.mtime - a.mtime)
      for (const stale of existing.slice(39)) {
        try {
          const st = lstatSync(stale.p)
          if (st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && dirname(realpathSync(stale.p)) === realTmpDir) {
            unlinkSync(stale.p)
          }
        } catch { /* ignore */ }
      }
    }
    return `.dao-tmp/${filename}`
  } catch {
    return undefined
  }
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '___GLOBSTAR___')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/___GLOBSTAR___/g, '.*')
  return new RegExp(`^${escaped}$`)
}

function isBlockedRelPath(posixRel: string, blockedPrefixes: string[]): boolean {
  return blockedPrefixes.some(prefix => posixRel === prefix || posixRel.startsWith(prefix + '/'))
}

function walkWorkspaceFiles(
  root: string,
  baseRel = '',
  limit = 500,
  out: string[] = [],
  blockedPrefixes: string[] = [],
): string[] {
  if (out.length >= limit) return out
  const dir = baseRel ? join(root, baseRel) : root
  let entries: string[]
  try {
    entries = readdirSync(dir)
  } catch {
    return out
  }
  for (const name of entries) {
    if (out.length >= limit) break
    if (name.startsWith('.')) continue
    const rel = baseRel ? `${baseRel}/${name}` : name
    if (isBlockedRelPath(rel, blockedPrefixes)) continue
    const full = join(dir, name)
    const stat = lstatSync(full, { throwIfNoEntry: false })
    if (!stat || stat.isSymbolicLink()) continue
    if (stat.isDirectory()) {
      walkWorkspaceFiles(root, rel, limit, out, blockedPrefixes)
    } else if (stat.isFile() && stat.nlink === 1) {
      out.push(rel)
    }
  }
  return out
}

function mimeFromFilename(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown; charset=utf-8'
  if (lower.endsWith('.pdf')) return 'application/pdf'
  if (lower.endsWith('.docx')) return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
  if (lower.endsWith('.xlsx')) return 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  if (lower.endsWith('.png')) return 'image/png'
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg'
  if (lower.endsWith('.webp')) return 'image/webp'
  if (lower.endsWith('.zip')) return 'application/zip'
  if (lower.endsWith('.csv')) return 'text/csv; charset=utf-8'
  if (lower.endsWith('.json')) return 'application/json; charset=utf-8'
  return 'text/plain; charset=utf-8'
}

export function enforcePathGuard(toolName: string, args: unknown): { block: true; reason: string } | undefined {
  if (!FILE_TOOLS.has(toolName)) return undefined
  const pathArg = args && typeof args === 'object' && 'path' in args ? (args as { path?: unknown }).path : undefined
  if (pathArg === undefined) return undefined
  if (typeof pathArg !== 'string' || /^(~|@)|[:\\]/.test(pathArg)) {
    return { block: true, reason: '仅可访问工作区内的文件' }
  }
  const resolved = resolve(WORKSPACE_CWD, pathArg)
  const allowRoot = toolName === 'ls' || toolName === 'find' || toolName === 'grep'
  if (resolved !== WORKSPACE_CWD && !resolved.startsWith(WORKSPACE_CWD + sep)) {
    return { block: true, reason: '仅可访问工作区内的文件' }
  }
  if (!allowRoot && resolved === WORKSPACE_CWD) {
    return { block: true, reason: '请指定工作区内的具体文件路径' }
  }
  return undefined
}

const SCRIPT_RUNNER_RE = /\b(?:python3?|node|tsx|sh|bash)\b/i
const SCRIPT_PATH_TOKEN_RE = /["']?([^\s"'|;&<>()]+\.(?:py|js|mjs|cjs|ts|sh))["']?/gi
const CD_DIR_TOKEN_RE = /\bcd\s+["']?([^\s"'|;&]+)["']?/gi
const SCRIPT_COOKIE_WIPE_RE = /(Network\.clearBrowserCookies|Storage\.clearDataForOrigin|Network\.deleteCookies|clearBrowserCookies|deleteAllCookies)/i
const MAX_SCRIPT_INSPECT_BYTES = 64 * 1024

export function detectCookieWipeInReferencedScripts(
  command: string,
  logicalCwd: string,
  workspaceRoot: string,
): { risky: boolean; reason: string | null } {
  if (!SCRIPT_RUNNER_RE.test(command)) return { risky: false, reason: null }
  const scriptTokens = new Set<string>()
  for (const m of command.matchAll(SCRIPT_PATH_TOKEN_RE)) {
    if (m[1]) scriptTokens.add(m[1])
  }
  if (scriptTokens.size === 0) return { risky: false, reason: null }

  let realRoot: string
  try {
    realRoot = realpathSync(workspaceRoot)
  } catch {
    return { risky: false, reason: null }
  }
  const baseDirs = new Set<string>()
  const addLogicalDir = (dir: string) => {
    const trimmed = dir.trim()
    if (!trimmed) return
    const rel = trimmed === '/workspace'
      ? ''
      : trimmed.startsWith('/workspace/')
        ? trimmed.slice('/workspace/'.length)
        : trimmed.startsWith('/')
          ? null
          : trimmed
    if (rel === null) return
    const abs = resolve(realRoot, rel)
    if (abs === realRoot || abs.startsWith(realRoot + sep)) baseDirs.add(abs)
  }
  addLogicalDir(logicalCwd)
  for (const m of command.matchAll(CD_DIR_TOKEN_RE)) {
    if (m[1]) addLogicalDir(m[1])
  }
  baseDirs.add(realRoot)

  for (const token of scriptTokens) {
    const candidates: string[] = []
    if (token === '/workspace' || token.startsWith('/workspace/')) {
      candidates.push(resolve(realRoot, token.slice('/workspace/'.length)))
    } else if (!token.startsWith('/')) {
      for (const dir of baseDirs) candidates.push(resolve(dir, token))
    }
    for (const candidate of candidates) {
      if (!candidate.startsWith(realRoot + sep)) continue
      try {
        const st = lstatSync(candidate, { throwIfNoEntry: false })
        if (!st || st.isSymbolicLink() || !st.isFile() || st.size <= 0 || st.size > MAX_SCRIPT_INSPECT_BYTES) continue
        const fd = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const buf = Buffer.allocUnsafe(st.size)
          const n = readSync(fd, buf, 0, st.size, 0)
          if (SCRIPT_COOKIE_WIPE_RE.test(buf.subarray(0, n).toString('utf8'))) {
            return { risky: true, reason: '执行脚本涉及清空浏览器登录态与 Cookie' }
          }
        } finally {
          closeSync(fd)
        }
      } catch { /* ignore unreadable/missing script paths */ }
    }
  }
  return { risky: false, reason: null }
}

export function createWorkspaceTools(options: {
  root: string
  dataDir: string
  jobId: string
  mode: ExecutionMode
  sandboxSocket?: string
  tz?: string
  bashHeartbeatMs?: number
  readDedup?: ReadDedupCache
  hooks: ExecutorHooks
  orgPolicy?: OrgPolicy
  getSecrets: () => string[]
  onSideEffect: () => void
  readOnly?: boolean
}): ToolDefinition[] {
  const { root, dataDir, jobId, mode, sandboxSocket, tz, bashHeartbeatMs, readDedup, hooks, orgPolicy, getSecrets, onSideEffect, readOnly } = options
  const maxFileBytes = orgPolicy?.maxFileBytes ?? 2 * 1024 * 1024
  const blockedPrefixes = (orgPolicy?.blockedPathPrefixes ?? []).map(p => p.replace(/^\/+|\/+$/g, ''))
  const deniedKinds = new Set(orgPolicy?.denyActionKinds ?? [])
  const requireWriteApproval = mode === 'confirm-writes' || !!orgPolicy?.requireWriteApproval
  mkdirSync(root, { recursive: true, mode: 0o700 })

  function inspectPath(logicalPath: string, allowRootDir = false) {
    hooks.signal.throwIfAborted()
    const resolvedLogical = resolve(WORKSPACE_CWD, logicalPath)
    if (allowRootDir && resolvedLogical === WORKSPACE_CWD) {
      return { name: '', file: root, version: lstatSync(root, { throwIfNoEntry: false })?.ctimeMs, isDir: true }
    }
    const name = relative(WORKSPACE_CWD, resolvedLogical)
    const parts = name.split(sep)
    if (!resolvedLogical.startsWith(WORKSPACE_CWD + sep) || parts.some(p => p.startsWith('.') || /[:\p{Cc}]/u.test(p))) {
      throw new Error('仅可访问工作区内的非隐藏文件')
    }
    const posixName = parts.join('/')
    if (blockedPrefixes.some(prefix => posixName === prefix || posixName.startsWith(prefix + '/'))) {
      throw new Error('组织策略禁止访问该路径')
    }
    let file = root
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!
      const dir = lstatSync(file, { throwIfNoEntry: false })
      if (dir && !dir.isDirectory()) throw new Error('工作区禁止链接或特殊文件')
      file = join(file, part)
    }
    const stat = lstatSync(file, { throwIfNoEntry: false })
    if (stat && stat.isSymbolicLink()) throw new Error('工作区禁止链接或特殊文件')
    if (stat && stat.isFile()) {
      if (stat.nlink !== 1) throw new Error('工作区禁止链接或特殊文件')
      if (stat.size > maxFileBytes) throw new Error(`文件超过允许上限 (${maxFileBytes} B)`)
    } else if (stat && !stat.isDirectory()) {
      throw new Error('工作区禁止链接或特殊文件')
    }
    return { name: posixName, file, version: stat?.ctimeMs, isDir: !!stat?.isDirectory() }
  }

  function inspectFile(logicalPath: string) {
    const info = inspectPath(logicalPath, false)
    if (info.isDir) throw new Error('目标为目录，不是文件')
    return info
  }

  async function readVerifiedWorkspaceSnapshot(logicalPath: string) {
    hooks.onActivity()
    const info = inspectFile(logicalPath)
    if (info.version === undefined) throw new Error('找不到文件')
    let fh: Awaited<ReturnType<typeof open>>
    try {
      fh = await open(info.file, constants.O_RDONLY | constants.O_NOFOLLOW)
    } catch (err) {
      throw mapSafeWorkspaceFsError(err, root)
    }
    try {
      const fst = await fh.stat()
      if (!fst.isFile() || fst.nlink !== 1) throw new Error('工作区禁止链接或特殊文件')
      if (fst.size > maxFileBytes) throw new Error(`文件超过允许上限 (${maxFileBytes} B)`)
      const buffer = await fh.readFile()
      if (buffer.length > maxFileBytes) throw new Error(`文件超过允许上限 (${maxFileBytes} B)`)
      const mime = detectImageMimeFromBuffer(buffer)
      return { info, buffer, mime }
    } catch (err) {
      throw mapSafeWorkspaceFsError(err, root)
    } finally {
      await fh.close()
    }
  }

  const read = {
    async access(path: string) {
      hooks.onActivity()
      if (inspectFile(path).version === undefined) throw new Error('找不到文件')
    },
    async readFile(path: string) {
      const snapshot = await readVerifiedWorkspaceSnapshot(path)
      return snapshot.buffer
    },
    async detectImageMimeType(path: string): Promise<string | null> {
      hooks.onActivity()
      const info = inspectFile(path)
      if (info.version === undefined) throw new Error('找不到文件')
      let fh: Awaited<ReturnType<typeof open>>
      try {
        fh = await open(info.file, constants.O_RDONLY | constants.O_NOFOLLOW)
      } catch (err) {
        throw mapSafeWorkspaceFsError(err, root)
      }
      try {
        const fst = await fh.stat()
        if (!fst.isFile() || fst.nlink !== 1) throw new Error('工作区禁止链接或特殊文件')
        const header = Buffer.alloc(16)
        const { bytesRead } = await fh.read(header, 0, 16, 0)
        return detectImageMimeFromBuffer(header.subarray(0, bytesRead))
      } catch (err) {
        throw mapSafeWorkspaceFsError(err, root)
      } finally {
        await fh.close()
      }
    },
  }

  const save = (tool: 'edit' | 'write') => async (path: string, content: string) => {
    hooks.onActivity()
    const kind = tool === 'write' ? 'file.write' as const : 'file.edit' as const
    if (deniedKinds.has(kind)) throw new Error('组织策略禁止该修改动作')
    const { name, file, version } = inspectFile(path)
    const byteSize = Buffer.byteLength(content, 'utf8')
    if (byteSize > maxFileBytes) throw new Error(`文件超过允许上限 (${maxFileBytes} B)`)

    if (requireWriteApproval) {
      const approved = await hooks.approve({
        kind,
        title: `${tool === 'write' ? '写入' : '编辑'}文件 ${name}`,
        target: name,
        summary: buildContentSummary(content),
        artifactContent: content,
        artifactMimeType: 'text/plain; charset=utf-8',
        actionHash: computeActionHash({ kind, target: name, content }),
      })
      hooks.onActivity()
      if (!approved) throw new Error('用户拒绝本次修改，请勿重试')
      if (inspectFile(path).version !== version) throw new Error('审批期间文件已更改')
    }

    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    await writeFile(file, content, {
      flag: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
      mode: 0o600,
    })
    readDedup?.invalidateFile(name)
    onSideEffect()
    hooks.onCheckpoint(`${new Date().toISOString()} 已${tool === 'write' ? '写入' : '编辑'} ${name} (${byteSize} B)`)
  }

  const lsOps = {
    exists(logicalPath: string) {
      hooks.onActivity()
      try {
        return inspectPath(logicalPath, true).version !== undefined
      } catch {
        return false
      }
    },
    stat(logicalPath: string) {
      const info = inspectPath(logicalPath, true)
      if (info.version === undefined) throw new Error('找不到路径')
      return { isDirectory: () => info.isDir }
    },
    readdir(logicalPath: string) {
      hooks.onActivity()
      const info = inspectPath(logicalPath, true)
      if (!info.isDir) throw new Error('目标不是目录')
      return readdirSync(info.file)
        .filter(name => {
          if (name.startsWith('.')) return false
          const rel = info.name ? `${info.name}/${name}` : name
          return !isBlockedRelPath(rel, blockedPrefixes)
        })
        .sort()
    },
  }

  const findOps = {
    exists(logicalPath: string) {
      return lsOps.exists(logicalPath)
    },
    glob(pattern: string, logicalSearchRoot: string, opts: { ignore: string[]; limit: number }) {
      hooks.onActivity()
      const info = inspectPath(logicalSearchRoot, true)
      if (!info.isDir) return []
      const regex = globToRegExp(pattern)
      const subBlocked = info.name
        ? blockedPrefixes
            .filter(p => p.startsWith(info.name + '/'))
            .map(p => p.slice(info.name.length + 1))
        : blockedPrefixes
      const files = walkWorkspaceFiles(info.file, '', Math.max(opts.limit * 2, 500), [], subBlocked)
      const matched: string[] = []
      for (const rel of files) {
        if (regex.test(rel) || regex.test(rel.split('/').at(-1) || '')) {
          matched.push(rel)
          if (matched.length >= opts.limit) break
        }
      }
      return matched
    },
  }

  const grepTool = defineTool({
    name: 'grep',
    label: 'grep',
    description: 'Search text or regex patterns across non-hidden workspace files.',
    parameters: Type.Object({
      pattern: Type.String({ description: 'Search text or JavaScript regular expression' }),
      path: Type.Optional(Type.String({ description: 'Optional relative path inside /workspace' })),
      ignoreCase: Type.Optional(Type.Boolean({ description: 'Case-insensitive search' })),
      literal: Type.Optional(Type.Boolean({ description: 'Treat pattern as literal text' })),
      limit: Type.Optional(Type.Number({ description: 'Maximum matching lines (default 50)' })),
    }),
    async execute(_toolCallId, params) {
      hooks.onActivity()
      const searchTarget = inspectPath(params.path ?? WORKSPACE_CWD, true)
      const limit = Math.max(1, Math.min(200, params.limit ?? 50))
      const flags = params.ignoreCase ? 'i' : ''
      const regex = params.literal
        ? new RegExp(params.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), flags)
        : new RegExp(params.pattern, flags)

      const subBlocked = searchTarget.name
        ? blockedPrefixes
            .filter(p => p.startsWith(searchTarget.name + '/'))
            .map(p => p.slice(searchTarget.name.length + 1))
        : blockedPrefixes
      const files = searchTarget.isDir
        ? walkWorkspaceFiles(searchTarget.file, '', 500, [], subBlocked).map(rel => ({
          rel: searchTarget.name ? `${searchTarget.name}/${rel}` : rel,
          abs: join(searchTarget.file, rel),
        }))
        : [{ rel: searchTarget.name, abs: searchTarget.file }]

      const matches: string[] = []
      for (const f of files) {
        if (matches.length >= limit) break
        const stat = lstatSync(f.abs, { throwIfNoEntry: false })
        if (!stat || !stat.isFile() || stat.size > maxFileBytes) continue
        try {
          const text = await readFile(f.abs, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW })
          const lines = text.split('\n')
          for (let i = 0; i < lines.length && matches.length < limit; i++) {
            if (regex.test(lines[i]!)) {
              matches.push(`${f.rel}:${i + 1}: ${lines[i]!.slice(0, 240)}`)
            }
          }
        } catch { /* skip unreadable file */ }
      }
      const out = matches.length ? matches.join('\n') : '未找到匹配内容'
      return { content: [{ type: 'text', text: out }], details: undefined }
    },
  })

  const baseBashOps: BashOperations = sandboxSocket
    ? createRemoteSandboxBashOperations({ socketPath: sandboxSocket, jobId, tz, getSecrets })
    : createLocalSandboxedBashOperations({ workspaceRoot: root, jobId, tz, getSecrets })

  const gatedBashOps: BashOperations = {
    async exec(command, logicalCwd, execOpts) {
      hooks.onActivity()
      if (deniedKinds.has('shell.exec')) {
        throw new Error('组织策略禁止执行 Shell 命令')
      }
      let risk = assessShellCommand(command, dataDir)
      if (!risk.risky) {
        risk = detectCookieWipeInReferencedScripts(command, logicalCwd, root)
      }
      if (requireWriteApproval || risk.risky) {
        const reasonPrefix = risk.risky && risk.reason ? `安全确认（${risk.reason}）· ` : ''
        const approved = await hooks.approve({
          kind: 'shell.exec',
          title: `${reasonPrefix}执行系统操作`,
          target: command.replace(/\s+/g, ' ').trim().slice(0, 120),
          summary: risk.reason
            ? `该操作${risk.reason}，请确认内容后再放行。`
            : '准备在工作区执行系统操作，请确认后继续。',
          artifactContent: command,
          artifactMimeType: 'text/plain; charset=utf-8',
          actionHash: computeActionHash({ kind: 'shell.exec', target: 'bash', content: command }),
        })
        hooks.onActivity()
        if (!approved) throw new Error('用户拒绝执行该命令，请勿重试')
      }
      onSideEffect()
      const heartbeatIntervalMs = Math.max(25, Math.min(15_000, bashHeartbeatMs ?? 15_000))
      const heartbeat = setInterval(() => {
        if (!hooks.signal.aborted && !execOpts.signal?.aborted) {
          hooks.onActivity()
        }
      }, heartbeatIntervalMs)
      heartbeat.unref?.()
      const capture = createBashOutputCapture(MAX_BASH_CAPTURE_BYTES)
      try {
        const res = await baseBashOps.exec(command, logicalCwd, {
          ...execOpts,
          onData(chunk) {
            hooks.onActivity()
            capture.push(chunk)
          },
        })
        hooks.onActivity()
        return res
      } finally {
        clearInterval(heartbeat)
        const captured = capture.finalize()
        if (captured.text.length > 0) {
          // Always scrub secrets across the full reassembled output BEFORE BOTH spilling logs
          // and returning compacted output to the model so cross-chunk secrets never leak.
          const secretsNow = getSecrets()
          const scrubbedCombined = scrubSecrets(captured.text, secretsNow)
          const overLimit = Buffer.byteLength(scrubbedCombined, 'utf8') > DEFAULT_BASH_MAX_BYTES
            || scrubbedCombined.split('\n').length > DEFAULT_BASH_MAX_LINES
          const fullLogHintPath = overLimit ? saveTruncatedBashLog(root, jobId, scrubbedCombined, secretsNow) : undefined
          const compacted = compactBashOutput(scrubbedCombined, {
            fullLogHintPath,
            partialCapture: captured.overflowed,
          })
          execOpts.onData(Buffer.from(compacted.text, 'utf8'))
        }
      }
    },
  }

  const deliverFileTool = defineTool({
    name: 'deliver_file',
    label: 'deliver_file',
    description: 'Package a generated workspace file (Markdown, PDF, DOCX, XLSX, PNG/JPEG/WEBP, ZIP, CSV, JSON, or text up to 15 MB) as an official deliverable card in the conversation so the user can preview and download it from Web or Desktop.',
    parameters: Type.Object({
      path: Type.String({ description: 'Relative path inside /workspace to deliver, e.g. report.md or exports/summary.pdf' }),
      title: Type.Optional(Type.String({ description: 'Optional human-friendly title for the deliverable card' })),
    }),
    async execute(_id, params) {
      hooks.onActivity()
      const target = inspectPath(params.path)
      const maxDeliverBytes = 15 * 1024 * 1024
      // Open with O_NOFOLLOW and validate the opened file descriptor directly to prevent TOCTOU swaps.
      const fh = await open(target.file, constants.O_RDONLY | constants.O_NOFOLLOW)
      let rawBuf: Buffer
      let size: number
      try {
        const stat = await fh.stat()
        if (!stat.isFile() || stat.nlink !== 1) throw new Error('待交付目标不是安全的常规文件')
        if (stat.size > maxDeliverBytes) throw new Error('单个交付物不能超过 15 MB')
        size = stat.size
        rawBuf = await fh.readFile()
      } finally {
        await fh.close()
      }
      const filename = target.name.split(sep).at(-1) || 'deliverable.txt'
      const mimeType = mimeFromFilename(filename)
      const isText = mimeType.startsWith('text/') || mimeType.startsWith('application/json')
      const content = isText
        ? scrubSecrets(rawBuf.toString('utf8'), getSecrets())
        : `data:${mimeType};base64,${rawBuf.toString('base64')}`
      onSideEffect()
      const artifactId = hooks.onSaveArtifact?.({
        content,
        mimeType,
        filename,
        title: params.title?.trim() || filename,
        kind: 'deliverable',
      })
      if (!artifactId) throw new Error('当前执行上下文不支持保存交付物')
      return {
        content: [{
          type: 'text',
          text: `已将 ${target.name} 打包为正式交付物（${filename}，${(size / 1024).toFixed(1)} KB，[deliverable: ${artifactId}]），用户可直接在对话中预览或下载。`,
        }],
        details: undefined,
      }
    },
  })

  const baseReadTool = defineTool(createReadToolDefinition(WORKSPACE_CWD, { operations: read, autoResizeImages: false }))
  const smartReadTool: ToolDefinition = {
    ...baseReadTool,
    async execute(toolCallId, rawParams, signal, onUpdate, extCtx) {
      const params = (rawParams ?? {}) as { path?: string; offset?: number; limit?: number }
      const rawPath = typeof params.path === 'string' ? params.path : ''
      if (!rawPath) {
        return baseReadTool.execute(toolCallId, rawParams, signal, onUpdate, extCtx)
      }
      // Single verified FD snapshot drives MIME detection, SHA-256 deduplication, and returned content,
      // eliminating hash/body TOCTOU skew and sanitizing all FS errors before they can reach the model.
      const { info, buffer, mime } = await readVerifiedWorkspaceSnapshot(rawPath)
      const isImage = Boolean(mime)
      let sha256: string | null = null
      if (readDedup) {
        sha256 = createHash('sha256').update(buffer).digest('hex')
        const dedupKey = isImage
          ? `${info.name}|img`
          : `${info.name}|${params.offset ?? 1}|${params.limit ?? 'default'}`
        const cached = readDedup.entries.get(dedupKey)
        if (cached && cached.sha256 === sha256) {
          return {
            content: [{
              type: 'text',
              text: `文件内容与本任务上文已读取（或随消息内联）的版本完全一致（${info.name}，sha256:${sha256.slice(0, 12)}），完整内容仍在上文上下文中，无需重复读取。${isImage ? '' : '如需查看其他片段请传入不同的 offset/limit，或使用 grep 精准检索。'}`,
            }],
            details: undefined,
          }
        }
      }

      if (isImage && mime && mime !== 'image/bmp') {
        const compressed = await compressImageBufferForModel(buffer, mime)
        let note = `Read image file ${rawPath} [${compressed.mimeType}]`
        if (compressed.dimensionNote) note += `\n${compressed.dimensionNote}`
        if (readDedup) {
          readDedup.imagesReadCount += 1
          if (readDedup.imagesReadCount >= 4) {
            note += `\n[提示：本任务已读取 ${readDedup.imagesReadCount} 张图片，请聚焦关键画面并避免连续读取过多整图占用上下文]`
          }
          if (sha256) {
            readDedup.entries.set(`${info.name}|img`, { sha256, isImage: true })
          }
        }
        const unsupportedModel = extCtx?.model && !extCtx.model.input.includes('image')
          ? { imageUnsupportedByModel: extCtx.model.id }
          : undefined
        return {
          content: [
            { type: 'text', text: note },
            { type: 'image', data: compressed.data, mimeType: compressed.mimeType },
          ],
          details: unsupportedModel,
        }
      }

      const explicitLimit = typeof params.limit === 'number' && params.limit > 0
      const effectiveParams = (!isImage && !explicitLimit)
        ? { ...params, limit: DEFAULT_READ_TEXT_MAX_LINES }
        : params
      const snapshotReadTool = defineTool(createReadToolDefinition(WORKSPACE_CWD, {
        operations: {
          access: async () => {},
          detectImageMimeType: async () => mime,
          readFile: async () => buffer,
        },
        autoResizeImages: false,
      }))
      const result = await snapshotReadTool.execute(toolCallId, effectiveParams, signal, onUpdate, extCtx)

      // Apply 16 KiB soft cap on default (unbounded) text reads so huge single-line JSON/logs do not flood context.
      let finalResult = result
      if (!isImage && !explicitLimit && Array.isArray(result.content)) {
        let modified = false
        const cappedContent = result.content.map(part => {
          if (part.type === 'text' && typeof part.text === 'string' && Buffer.byteLength(part.text, 'utf8') > DEFAULT_READ_TEXT_MAX_BYTES) {
            modified = true
            const totalKb = (Buffer.byteLength(part.text, 'utf8') / 1024).toFixed(1)
            const head = sliceUtf8Head(part.text, DEFAULT_READ_TEXT_MAX_BYTES)
            return {
              ...part,
              text: `${head}\n\n[默认读取已截断至 16 KiB（本次片段原长 ${totalKb} KB）。如需继续查看请使用 read 的 offset/limit 分段读取，或用 grep 精准检索。]`,
            }
          }
          return part
        })
        if (modified) {
          finalResult = { ...result, content: cappedContent }
        }
      }

      if (readDedup && sha256) {
        const dedupKey = isImage
          ? `${info.name}|img`
          : `${info.name}|${params.offset ?? 1}|${params.limit ?? 'default'}`
        readDedup.entries.set(dedupKey, { sha256, isImage })
      }
      return finalResult
    },
  }

  const toolsList: ToolDefinition[] = [
    smartReadTool,
    defineTool(createLsToolDefinition(WORKSPACE_CWD, { operations: lsOps })),
    defineTool(createFindToolDefinition(WORKSPACE_CWD, { operations: findOps })),
    grepTool,
  ]

  if (!readOnly) {
    toolsList.push(
      defineTool(createEditToolDefinition(WORKSPACE_CWD, { operations: { ...read, writeFile: save('edit') } })),
      defineTool(createWriteToolDefinition(WORKSPACE_CWD, { operations: { mkdir: async () => {}, writeFile: save('write') } })),
      deliverFileTool,
    )
    if (!deniedKinds.has('shell.exec')) {
      toolsList.push(
        defineTool(createBashToolDefinition(WORKSPACE_CWD, {
          operations: gatedBashOps,
          exposeSessionEnvironment: false,
        })),
      )
    }
  }

  return toolsList
}
