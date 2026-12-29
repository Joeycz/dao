import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, lstatSync, mkdirSync, openSync, readdirSync, realpathSync, unlinkSync, writeSync } from 'node:fs'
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
const MAX_BASH_CAPTURE_BYTES = 2 * 1024 * 1024

export interface ReadDedupEntry {
  sha256: string
  isImage: boolean
}

export interface ReadDedupCache {
  entries: Map<string, ReadDedupEntry>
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
  return {
    entries,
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
    },
  }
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
  options: { maxBytes?: number; maxLines?: number; fullLogHintPath?: string } = {},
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
    ? `；完整输出已保存至 ${options.fullLogHintPath}，可用 sed/tail/grep 查看所需片段，无需重新执行命令`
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

    // Best-effort prune old command logs strictly inside realTmpDir using lstat (never following symlinks).
    const existing = readdirSync(realTmpDir)
      .filter(f => f.startsWith('cmd-') && f.endsWith('.log'))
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
    for (const stale of existing.slice(40)) {
      try {
        const st = lstatSync(stale.p)
        if (st.isFile() && !st.isSymbolicLink() && st.nlink === 1 && dirname(realpathSync(stale.p)) === realTmpDir) {
          unlinkSync(stale.p)
        }
      } catch { /* ignore */ }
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

  const read = {
    async access(path: string) {
      hooks.onActivity()
      if (inspectFile(path).version === undefined) throw new Error('找不到文件')
    },
    readFile: (path: string) => {
      hooks.onActivity()
      return readFile(inspectFile(path).file, { flag: constants.O_RDONLY | constants.O_NOFOLLOW })
    },
    async detectImageMimeType(path: string): Promise<string | null> {
      hooks.onActivity()
      const info = inspectFile(path)
      const fh = await open(info.file, constants.O_RDONLY | constants.O_NOFOLLOW)
      try {
        const header = Buffer.alloc(16)
        const { bytesRead } = await fh.read(header, 0, 16, 0)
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
      const risk = assessShellCommand(command, dataDir)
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
      const chunks: Buffer[] = []
      let capturedBytes = 0
      let captureOverflow = false
      try {
        const res = await baseBashOps.exec(command, logicalCwd, {
          ...execOpts,
          onData(chunk) {
            hooks.onActivity()
            if (capturedBytes < MAX_BASH_CAPTURE_BYTES) {
              const remaining = MAX_BASH_CAPTURE_BYTES - capturedBytes
              if (chunk.length <= remaining) {
                chunks.push(chunk)
                capturedBytes += chunk.length
              } else {
                chunks.push(chunk.subarray(0, remaining))
                capturedBytes += remaining
                captureOverflow = true
              }
            } else {
              captureOverflow = true
            }
          },
        })
        hooks.onActivity()
        return res
      } finally {
        clearInterval(heartbeat)
        if (chunks.length > 0) {
          const rawCombined = Buffer.concat(chunks).toString('utf8')
            + (captureOverflow ? '\n[dao: 命令原始输出超过 2 MB 捕获上限，后续字节已丢弃]\n' : '')
          const overLimit = Buffer.byteLength(rawCombined, 'utf8') > DEFAULT_BASH_MAX_BYTES
            || rawCombined.split('\n').length > DEFAULT_BASH_MAX_LINES
          const fullLogHintPath = overLimit ? saveTruncatedBashLog(root, jobId, rawCombined, getSecrets()) : undefined
          const compacted = compactBashOutput(rawCombined, { fullLogHintPath })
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
      // Always execute security & path guard checks before consulting any deduplication cache.
      const info = inspectFile(rawPath)
      if (info.version === undefined) throw new Error('找不到文件')
      const mime = await read.detectImageMimeType(rawPath)
      const isImage = Boolean(mime)
      let sha256: string | null = null
      if (readDedup) {
        const fh = await open(info.file, constants.O_RDONLY | constants.O_NOFOLLOW)
        try {
          const fst = await fh.stat()
          if (!fst.isFile() || fst.nlink !== 1) throw new Error('工作区禁止链接或特殊文件')
          if (fst.size > maxFileBytes) throw new Error(`文件超过允许上限 (${maxFileBytes} B)`)
          const buf = await fh.readFile()
          sha256 = createHash('sha256').update(buf).digest('hex')
        } finally {
          await fh.close()
        }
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

      const explicitLimit = typeof params.limit === 'number' && params.limit > 0
      const effectiveParams = (!isImage && !explicitLimit)
        ? { ...params, limit: DEFAULT_READ_TEXT_MAX_LINES }
        : params
      const result = await baseReadTool.execute(toolCallId, effectiveParams, signal, onUpdate, extCtx)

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
