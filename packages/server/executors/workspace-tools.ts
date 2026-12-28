import { constants, lstatSync, mkdirSync, readdirSync } from 'node:fs'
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
  hooks: ExecutorHooks
  orgPolicy?: OrgPolicy
  getSecrets: () => string[]
  onSideEffect: () => void
  readOnly?: boolean
}): ToolDefinition[] {
  const { root, dataDir, jobId, mode, sandboxSocket, tz, bashHeartbeatMs, hooks, orgPolicy, getSecrets, onSideEffect, readOnly } = options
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
      try {
        const res = await baseBashOps.exec(command, logicalCwd, {
          ...execOpts,
          onData(chunk) {
            hooks.onActivity()
            execOpts.onData(chunk)
          },
        })
        hooks.onActivity()
        return res
      } finally {
        clearInterval(heartbeat)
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

  const toolsList: ToolDefinition[] = [
    defineTool(createReadToolDefinition(WORKSPACE_CWD, { operations: read, autoResizeImages: false })),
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
