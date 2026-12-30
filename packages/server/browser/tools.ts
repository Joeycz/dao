import { createHash, randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, rmSync, writeSync } from 'node:fs'
import { basename, join, posix, relative, resolve, sep } from 'node:path'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { BlindInputField, BlindInputFieldKind, ExecutionMode } from '../../shared/protocol.ts'
import type { PiExtraToolContext } from '../executors/pi.ts'
import { computeActionHash } from '../executors/types.ts'
import { compressImageBufferForModel } from '../executors/workspace-tools.ts'
import { scrubSecrets } from '../memory.ts'
import { assertSafeOutboundUrl } from '../net-guard.ts'
import { sliceSafeChars } from '../scrub.ts'
import type { SecretsVault } from '../secrets.ts'
import type { CdpBrowserManager } from './cdp.ts'
import { normalizeTakeoverSiteKey, type BrowserInteractions } from './interactions.ts'
import { classifySensitiveUrl, isHighRiskBrowserAction } from './sensitive-sites.ts'

export type BrowserLoginWallKind = 'login_wall' | 'logged_out_ui' | null

const LOGIN_HOST_PREFIX_RE = /^(?:passport|login|signin|sign-in|accounts|sso|auth|id)\./i
const LOGIN_PATH_SEGMENT_RE = /(?:^|\/)(?:newlogin|login|signin|sign-in|passport|visitor\/visitor|oauth2?\/authorize)(?:$|[/?#.])/i
const LOGIN_TITLE_RE = /^(?:登录|登陆|账号登录|用户登录|扫码登录|微博登录|Sign\s*in|Log\s*in)\b|请先登录|登录后(?:继续|查看|使用)|登录验证/i
const LOGIN_WALL_TEXT_RE = /前方拥堵[，,\s]*请登录后使用|请登录后(?:使用|继续|查看|操作)|请先登录后|请使用.{0,12}扫码|手机扫码安全登录|扫码登录|安全验证后登录|Sign in to continue|Log in to continue/i
const LOGGED_OUT_UI_RE = /登录\s*\/\s*注册|立即登录/i

export function detectBrowserLoginWall(input: {
  url?: string
  title?: string
  snapshotText?: string
}): { kind: BrowserLoginWallKind; site: string | null } {
  const url = input.url || ''
  const title = input.title || ''
  const snapshotText = input.snapshotText || ''
  const site = normalizeTakeoverSiteKey(url)

  if (/^https?:\/\//i.test(url)) {
    try {
      const parsed = new URL(url)
      if (LOGIN_HOST_PREFIX_RE.test(parsed.hostname) || LOGIN_PATH_SEGMENT_RE.test(parsed.pathname)) {
        return { kind: 'login_wall', site }
      }
    } catch { /* ignore malformed URL */ }
  }
  if (title && LOGIN_TITLE_RE.test(title)) {
    return { kind: 'login_wall', site }
  }
  if (snapshotText && LOGIN_WALL_TEXT_RE.test(snapshotText)) {
    return { kind: 'login_wall', site }
  }
  if (snapshotText && LOGGED_OUT_UI_RE.test(snapshotText)) {
    return { kind: 'logged_out_ui', site }
  }
  return { kind: null, site }
}

function formatLoginWallNote(
  detection: { kind: BrowserLoginWallKind; site: string | null },
  cooldownActive: boolean,
): string {
  if (!detection.kind) return ''
  const siteLabel = detection.site || '当前站点'
  if (cooldownActive) {
    if (detection.kind === 'login_wall') {
      return `\n[登录态失效提示（冷却中）：${siteLabel} 仍处于登录拦截/未登录状态，且此前定时任务等待人工登录已超时。请勿重复调用 browser_request_takeover、勿做耗时前置工作、严禁清空浏览器 Cookie，直接用简洁中文告知用户「${siteLabel} 登录态仍未恢复，请登录后点击重试」并立即结束本轮任务。]`
    }
    return `\n[未登录状态提示（冷却中）：页面出现登录入口，且 ${siteLabel} 此前等待人工登录已超时。若本任务需要已登录身份操作，请勿重复弹窗、勿做耗时前置工作、严禁清空浏览器 Cookie，直接告知用户「${siteLabel} 登录态仍未恢复，请登录后点击重试」并立即结束本轮任务。]`
  }
  if (detection.kind === 'login_wall') {
    return `\n[登录态失效提示：当前页面已跳转登录页或触发登录拦截（${siteLabel}）。若任务需要登录态，请立即优先调用 browser_request_takeover（扫码/人工校验）或 browser_request_secret_input（账密/短信）通知用户重新登录，不要先做画图/搜集等耗时前置工作、不要反复刷新探测，且严禁清空浏览器 Cookie 或尝试绕过登录。]`
  }
  return `\n[未登录状态提示：页面出现「登录/注册」入口，${siteLabel} 当前可能处于未登录态。若后续操作需要已登录身份（如发帖、评论、转发、私信或查看个人数据），请立即先调用 browser_request_takeover 通知用户扫码登录，不要先做耗时前置工作，严禁清空浏览器 Cookie。]`
}

const MAX_BROWSER_UPLOAD_BYTES = 500 * 1024 * 1024 // 500 MB (covers images, PDFs, and HD short videos)
const STAGE_CLEANUP_MS = 10 * 60 * 1000
const SENSITIVE_UPLOAD_BASENAME_RE = /^(\.env(\..+)?|id_rsa|id_ed25519|id_ecdsa|dao\.db(-wal|-shm)?|credentials\.json|secrets\.json)$/i
const SENSITIVE_UPLOAD_EXT_RE = /\.(pem|key|p12|pfx|kdbx)$/i
const SENSITIVE_UPLOAD_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.kube'])

interface StagedUploadFile {
  relPosix: string
  browserPath: string
  hostStageDir: string
  sizeBytes: number
  sha256: string
  name: string
}

/**
 * Validates and snapshots a workspace file through an O_NOFOLLOW file descriptor into a hidden,
 * immutable per-upload staging folder so TOCTOU swaps or symlinks during approval cannot leak host files.
 * Shares workspace-tools path discipline: normalized blocked prefixes, hidden-segment ban,
 * segment-by-segment non-symlink directory walk, and nlink === 1 hardlink rejection.
 */
function stageSafeUploadFile(
  rawInput: string,
  workspaceRoot: string,
  browserWorkspaceRoot: string | undefined,
  rawBlockedPrefixes: string[] = [],
): StagedUploadFile {
  const trimmed = rawInput.trim()
  if (!trimmed || /^(~|@)|[:\\]/.test(trimmed)) {
    throw new Error(`上传路径不合法（仅允许 /workspace 工作区内非隐藏文件）：${rawInput}`)
  }
  const normalizedInput = trimmed === '/workspace'
    ? ''
    : trimmed.startsWith('/workspace/')
      ? trimmed.slice('/workspace/'.length)
      : trimmed
  if (!normalizedInput) {
    throw new Error('请指定工作区内的具体文件路径，不能上传整个目录')
  }
  const realRoot = realpathSync(workspaceRoot)
  const candidate = resolve(realRoot, normalizedInput)
  if (candidate === realRoot || !candidate.startsWith(realRoot + sep)) {
    throw new Error(`拒绝上传工作区外的文件：${rawInput}`)
  }

  const relParts = relative(realRoot, candidate).split(sep)
  if (relParts.some(seg => SENSITIVE_UPLOAD_SEGMENTS.has(seg.toLowerCase()))) {
    throw new Error(`拒绝上传敏感目录内的文件：${relParts.join('/')}`)
  }
  const candidateName = relParts[relParts.length - 1] || ''
  if (SENSITIVE_UPLOAD_BASENAME_RE.test(candidateName) || SENSITIVE_UPLOAD_EXT_RE.test(candidateName)) {
    throw new Error(`拒绝上传疑似密钥或敏感配置文件：${relParts.join('/')}`)
  }
  if (relParts.some(seg => !seg || seg.startsWith('.') || /[:\p{Cc}]/u.test(seg))) {
    throw new Error(`仅允许上传工作区内的非隐藏文件：${relParts.join('/')}`)
  }

  const relPosix = relParts.join('/')
  const blockedPrefixes = rawBlockedPrefixes.map(p => p.replace(/^\/+|\/+$/g, '')).filter(Boolean)
  if (blockedPrefixes.some(p => relPosix === p || relPosix.startsWith(p + '/'))) {
    throw new Error(`组织安全策略禁止访问该路径：${relPosix}`)
  }

  // Walk every parent directory segment to reject intermediate symlinks or non-directories.
  let cur = realRoot
  for (let i = 0; i < relParts.length - 1; i++) {
    cur = join(cur, relParts[i]!)
    const dirSt = lstatSync(cur, { throwIfNoEntry: false })
    if (!dirSt) throw new Error(`待上传文件不存在：${rawInput}`)
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      throw new Error(`出于安全隔离，拒绝上传符号链接或特殊路径文件：${rawInput}`)
    }
  }

  const lst = lstatSync(candidate, { throwIfNoEntry: false })
  if (!lst) throw new Error(`待上传文件不存在：${rawInput}`)
  if (lst.isSymbolicLink()) throw new Error(`出于安全隔离，拒绝上传符号链接文件：${rawInput}`)
  if (!lst.isFile()) throw new Error(`待上传目标不是普通文件：${rawInput}`)
  if (lst.nlink !== 1) throw new Error(`出于安全隔离，拒绝上传硬链接文件：${relPosix}`)

  const realFile = realpathSync(candidate)
  if (!realFile.startsWith(realRoot + sep)) {
    throw new Error(`拒绝上传逃逸工作区的文件：${rawInput}`)
  }

  // Open via O_NOFOLLOW and snapshot bytes directly from the verified FD to eliminate TOCTOU races.
  const srcFd = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW)
  const stageId = randomUUID()
  const stageRelDir = `.dao-uploads/${stageId}`
  const hostStageDir = join(realRoot, '.dao-uploads', stageId)
  const safeName = basename(realFile)
  const hostStageFile = join(hostStageDir, safeName)
  let dstFd = -1
  try {
    const fst = fstatSync(srcFd)
    if (!fst.isFile() || fst.nlink !== 1) throw new Error(`出于安全隔离，拒绝上传链接或特殊文件：${relPosix}`)
    if (fst.size <= 0) throw new Error(`待上传文件为空（0 字节）：${relPosix}`)
    if (fst.size > MAX_BROWSER_UPLOAD_BYTES) {
      throw new Error(`待上传文件超过 500 MB 上限（当前 ${(fst.size / (1024 * 1024)).toFixed(1)} MB）：${relPosix}`)
    }
    mkdirSync(hostStageDir, { recursive: true, mode: 0o700 })
    dstFd = openSync(hostStageFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600)
    const hash = createHash('sha256')
    const buf = Buffer.allocUnsafe(64 * 1024)
    let totalRead = 0
    while (true) {
      const n = readSync(srcFd, buf, 0, buf.length, null)
      if (n <= 0) break
      totalRead += n
      if (totalRead > MAX_BROWSER_UPLOAD_BYTES) {
        throw new Error(`待上传文件超过 500 MB 上限：${relPosix}`)
      }
      const chunk = buf.subarray(0, n)
      hash.update(chunk)
      writeSync(dstFd, chunk)
    }
    if (totalRead <= 0) throw new Error(`待上传文件为空（0 字节）：${relPosix}`)
    const stageRelPosix = `${stageRelDir}/${safeName}`
    const browserPath = browserWorkspaceRoot
      ? (browserWorkspaceRoot.startsWith('/') ? posix.join(browserWorkspaceRoot, stageRelPosix) : join(browserWorkspaceRoot, stageRelPosix))
      : hostStageFile
    setTimeout(() => { try { rmSync(hostStageDir, { recursive: true, force: true }) } catch { /* ignore */ } }, STAGE_CLEANUP_MS).unref?.()
    return {
      relPosix,
      browserPath,
      hostStageDir,
      sizeBytes: totalRead,
      sha256: hash.digest('hex'),
      name: safeName,
    }
  } catch (err) {
    try { rmSync(hostStageDir, { recursive: true, force: true }) } catch { /* ignore */ }
    throw err
  } finally {
    if (dstFd >= 0) try { closeSync(dstFd) } catch { /* ignore */ }
    try { closeSync(srcFd) } catch { /* ignore */ }
  }
}

export function createBrowserTools(options: {
  browser: CdpBrowserManager
  interactions: BrowserInteractions
  secrets: SecretsVault
  getExecutionMode: () => ExecutionMode
  browserWorkspaceRoot?: string
  blockedPathPrefixes?: string[]
  sensitiveSites?: string[]
  allowPrivateUrls?: boolean
  onBrowserTouched?: (jobId: string, tabId?: string) => void
}): (ctx: PiExtraToolContext) => ToolDefinition[] {
  return ctx => {
    if (!options.browser.configured()) return []
    const jobTabs = new Set<string>()
    let jobDefaultTabId: string | undefined
    let consecutiveErrorPages = 0
    const rememberTab = (tabId?: string | null) => {
      if (!tabId) return
      jobTabs.add(tabId)
      jobDefaultTabId = tabId
      options.browser.leaseTab(tabId, ctx.jobId)
      options.onBrowserTouched?.(ctx.jobId, tabId)
    }
    const resolveJobTabId = (explicit?: string) => explicit || jobDefaultTabId
    const allSecrets = () => [
      ...ctx.getSecrets(),
      ...options.secrets.allSecretValues(),
      ...options.browser.getEphemeralSecrets(),
    ]
    const strictConfirm = () => options.getExecutionMode() === 'confirm-writes'

    async function capturePreviewArtifact(tabId?: string) {
      try {
        const shot = await options.browser.screenshot(tabId, { format: 'jpeg', quality: 60 })
        if (!shot.url || shot.url === 'about:blank' || /^(chrome|chrome-error|devtools|edge):\/\//i.test(shot.url)) return
        const secretsNow = allSecrets()
        ctx.hooks.onSaveArtifact?.({
          content: `data:${shot.mimeType};base64,${shot.base64}`,
          mimeType: shot.mimeType,
          title: scrubSecrets(shot.title || '', secretsNow) || undefined,
          tabId: shot.tabId,
          pageUrl: scrubSecrets(shot.url, secretsNow),
        })
      } catch { /* best-effort preview sync */ }
    }

    const browserOpen = defineTool({
      name: 'browser_open',
      label: 'browser_open',
      description: 'Open an HTTP/HTTPS URL in the cloud Chromium browser. Reuses the existing/active tab in place by default so sequential browsing across sites stays in one clean tab. Only set newTab=true when you genuinely need two pages open simultaneously side-by-side. Set includeSnapshot=true when you intend to click/fill right after opening to save an extra round-trip.',
      parameters: Type.Object({
        url: Type.String({ description: 'Target HTTP/HTTPS URL to navigate to' }),
        tabId: Type.Optional(Type.String({ description: 'Optional existing tabId to navigate in place' })),
        newTab: Type.Optional(Type.Boolean({ description: 'Leave omitted/false for sequential browsing or searches. ONLY set true when you genuinely need two pages open simultaneously side-by-side.' })),
        reload: Type.Optional(Type.Boolean({ description: 'Set true to force reloading even if the exact same URL was just loaded' })),
        includeSnapshot: Type.Optional(Type.Boolean({ description: 'Set true to return the page ARIA snapshot (@eN refs) in the same call when you need to interact immediately' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const parsed = await assertSafeOutboundUrl(params.url, { allowPrivate: options.allowPrivateUrls })
        const check = classifySensitiveUrl(parsed.href, options.sensitiveSites)
        // In autonomous mode, open pages freely without interrupting the user; only prompt in strict confirm-writes mode.
        if (check.sensitive && strictConfirm()) {
          const approved = await ctx.hooks.approve({
            kind: 'browser.action',
            title: `访问敏感站点 ${check.hostname}`,
            target: parsed.href.slice(0, 140),
            summary: `命中敏感站点防护（${check.reason}）。放行后仅在本轮访问，本轮结束后将自动清空 Cookies 与 Storage。`,
            artifactContent: parsed.href,
            actionHash: computeActionHash({ kind: 'browser.action', target: 'open', content: parsed.href }),
          })
          ctx.hooks.onActivity()
          if (!approved) throw new Error('用户拒绝打开该敏感站点')
        }
        ctx.onSideEffect()
        const result = await options.browser.open(parsed.href, {
          tabId: params.tabId,
          newTab: params.newTab,
          reload: params.reload,
          pinnedTabIds: jobTabs,
          ownerJobId: ctx.jobId,
          preferredTabId: jobDefaultTabId,
        })
        // Re-check final landed URL in case the page redirected to an internal/private address.
        if (!options.allowPrivateUrls && /^https?:\/\//i.test(result.url)) {
          try {
            await assertSafeOutboundUrl(result.url, { allowPrivate: false })
          } catch (ssrfErr) {
            await options.browser.open('about:blank', { tabId: result.tabId }).catch(() => {})
            throw ssrfErr
          }
        }
        rememberTab(result.tabId)
        await capturePreviewArtifact(result.tabId)
        const safeTitle = scrubSecrets(result.title || '(无标题)', allSecrets())
        const safeUrl = scrubSecrets(result.url, allSecrets())
        const tabNote = result.reused
          ? (result.reloaded ? '复用已有标签页并刷新' : '直接复用已有标签页')
          : '新建标签页'
        let snapshotSection = ''
        let cleanSnapshotTree = ''
        if (params.includeSnapshot) {
          // Re-check human control state after async navigation & preview screenshot before capturing ARIA tree.
          if (!options.interactions.isHumanControlActive().active) {
            let snap: Awaited<ReturnType<CdpBrowserManager['snapshot']>> | null = null
            try {
              snap = await options.browser.snapshot(result.tabId, { secrets: allSecrets() })
            } catch {
              snap = null
            }
            if (snap) {
              if (options.interactions.isHumanControlActive().active) {
                options.browser.clearTabRefs?.(result.tabId)
              } else {
                const snapUrl = snap.url || ''
                if (!options.allowPrivateUrls && /^https?:\/\//i.test(snapUrl)) {
                  try {
                    await assertSafeOutboundUrl(snapUrl, { allowPrivate: false })
                  } catch (ssrfErr) {
                    options.browser.clearTabRefs?.(result.tabId)
                    await options.browser.open('about:blank', { tabId: result.tabId }).catch(() => {})
                    throw ssrfErr
                  }
                }
                if (snapUrl && result.url && snapUrl !== result.url) {
                  // Page navigated away during screenshot/snapshot: drop mismatched inline snapshot & refs.
                  options.browser.clearTabRefs?.(result.tabId)
                } else {
                  cleanSnapshotTree = scrubSecrets(snap.treeText, allSecrets())
                  snapshotSection = `\n\n[页面交互快照]\n${cleanSnapshotTree}`
                }
              }
            }
          }
        }
        const isErrorPage = /^(chrome-error|about:neterror):/i.test(result.url || '')
          || /\b(418|429)\b|访问过于频繁|请求过于频繁|操作过于频繁/i.test(result.title || '')
        if (isErrorPage) {
          consecutiveErrorPages += 1
        } else {
          consecutiveErrorPages = 0
        }
        const rateLimitNote = isErrorPage
          ? (consecutiveErrorPages >= 2
              ? '\n[风控熔断提示：已连续多次遇到站点加载失败或限流拦截，严禁继续重试、轮询或尝试接口绕过，请立即停止对该站点的操作并如实向用户汇报现状。]'
              : '\n[站点访问受限提示：当前页面未能正常加载（可能触发站点限流、反爬拦截或网络异常）。如再次受限请立即停手并如实汇报，避免加重风控或浪费步骤。]')
          : ''
        const loginDetection = isErrorPage
          ? { kind: null as BrowserLoginWallKind, site: null }
          : detectBrowserLoginWall({ url: result.url, title: result.title, snapshotText: cleanSnapshotTree })
        const loginCooldownActive = Boolean(
          ctx.source === 'schedule'
          && loginDetection.site
          && options.interactions.isTakeoverCooldownActive?.(loginDetection.site),
        )
        const loginNote = formatLoginWallNote(loginDetection, loginCooldownActive)
        return {
          content: [{
            type: 'text',
            text: `已打开页面：${safeTitle}\nTab ID: ${result.tabId}（${tabNote}，当前共 ${result.tabs.length} 个标签页）\nURL: ${safeUrl}${result.sensitive ? '\n[提示：当前为高敏站点，如需账号密码请使用 browser_request_secret_input，如需扫码/验证码请使用 browser_request_takeover]' : ''}${rateLimitNote}${loginNote}${snapshotSection}`,
          }],
          details: undefined,
        }
      },
    })

    const browserSnapshot = defineTool({
      name: 'browser_snapshot',
      label: 'browser_snapshot',
      description: 'Capture a structured ARIA accessibility tree snapshot of the active or specified browser tab with interactive element refs (@e1, @e2, ...). Always use this before clicking or filling.',
      parameters: Type.Object({
        tabId: Type.Optional(Type.String({ description: 'Optional tabId to snapshot (defaults to active tab)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const targetTabId = resolveJobTabId(params.tabId)
        const secretsNow = allSecrets()
        const snap = await options.browser.snapshot(targetTabId, { secrets: secretsNow })
        rememberTab(snap.tabId)
        const cleanTree = scrubSecrets(snap.treeText, secretsNow)
        const loginDetection = detectBrowserLoginWall({ url: snap.url, title: snap.title, snapshotText: cleanTree })
        const loginCooldownActive = Boolean(
          ctx.source === 'schedule'
          && loginDetection.site
          && options.interactions.isTakeoverCooldownActive?.(loginDetection.site),
        )
        const loginNote = formatLoginWallNote(loginDetection, loginCooldownActive)
        return {
          content: [{
            type: 'text',
            text: `页面 [Tab ${snap.tabId ?? 'active'}]：${scrubSecrets(snap.title || '(无标题)', secretsNow)} (${scrubSecrets(snap.url, secretsNow)})${loginNote}\n\n${cleanTree}`,
          }],
          details: undefined,
        }
      },
    })

    const browserClick = defineTool({
      name: 'browser_click',
      label: 'browser_click',
      description: 'Click an interactive element by snapshot ref (@e1) or CSS selector. Only irreversible/financial/destructive clicks require confirmation in autonomous mode.',
      parameters: Type.Object({
        target: Type.String({ description: 'Element ref from browser_snapshot (e.g. @e3) or CSS selector' }),
        description: Type.Optional(Type.String({ description: 'Human-readable description of the element being clicked' })),
        tabId: Type.Optional(Type.String({ description: 'Optional tabId to operate on (defaults to active tab)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const targetTabId = resolveJobTabId(params.tabId)
        const refEntry = options.browser.getRef(params.target, targetTabId)
        // Trust authoritative DOM element label (from ARIA snapshot) when available instead of the LLM's prose description,
        // avoiding both false positives and prompt-injected benign descriptions on real danger buttons.
        const authoritativeText = refEntry ? refEntry.name : `${params.description || ''} ${params.target}`
        const humanLabel = (refEntry?.name || params.description || '页面按钮').trim()
        const tabInfo = options.browser.getTabInfo(targetTabId)
        const currentUrl = tabInfo?.url ?? options.browser.status().currentUrl
        let hostText = ''
        if (currentUrl && /^https?:\/\//i.test(currentUrl)) {
          try { hostText = new URL(currentUrl).hostname } catch { /* ignore */ }
        }
        const onSensitive = currentUrl ? classifySensitiveUrl(currentUrl, options.sensitiveSites).sensitive : false
        const highRisk = isHighRiskBrowserAction(authoritativeText)

        if (highRisk || (onSensitive && strictConfirm())) {
          const approved = await ctx.hooks.approve({
            kind: 'browser.action',
            title: highRisk ? `确认点击「${humanLabel.slice(0, 32)}」` : `确认操作网页「${humanLabel.slice(0, 32)}」`,
            target: humanLabel.slice(0, 120),
            summary: highRisk
              ? `即将在${hostText ? ` ${hostText} ` : '当前网页'}点击「${humanLabel.slice(0, 60)}」，该操作可能无法撤销，请确认后再执行。`
              : `当前位于重要网站（${hostText || currentUrl}），点击「${humanLabel.slice(0, 60)}」需要你的确认。`,
            artifactContent: `目标网站：${currentUrl || '未知'}\n准备点击：${humanLabel}`,
            artifactMimeType: 'text/plain; charset=utf-8',
            actionHash: computeActionHash({ kind: 'browser.action', target: `click:${params.target}`, content: `${currentUrl}|${humanLabel}` }),
          })
          ctx.hooks.onActivity()
          if (!approved) throw new Error('用户拒绝执行该浏览器点击操作')
        }

        ctx.onSideEffect()
        const res = await options.browser.click(params.target, targetTabId)
        rememberTab(res.tabId)
        return { content: [{ type: 'text', text: `已点击 [Tab ${res.tabId}]：${scrubSecrets(res.clicked, allSecrets())}` }], details: undefined }
      },
    })

    const browserFill = defineTool({
      name: 'browser_fill',
      label: 'browser_fill',
      description: 'Fill a non-secret text input by snapshot ref (@e2) or CSS selector, or pass a credential://<name> vault handle. For user passwords/SMS codes not in the vault, ALWAYS use browser_request_secret_input instead.',
      parameters: Type.Object({
        target: Type.String({ description: 'Element ref from browser_snapshot (e.g. @e2) or CSS selector' }),
        value: Type.String({ description: 'Text to type, or credential://<name> vault handle' }),
        tabId: Type.Optional(Type.String({ description: 'Optional tabId to operate on (defaults to active tab)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const targetTabId = resolveJobTabId(params.tabId)
        const tabInfo = options.browser.getTabInfo(targetTabId)
        const metaBefore = await options.browser.getPageMeta(targetTabId).catch(() => ({ url: tabInfo?.url || options.browser.status().currentUrl || '', origin: '' }))
        const currentUrl = metaBefore.url || tabInfo?.url || options.browser.status().currentUrl
        const onSensitive = currentUrl && /^https?:\/\//i.test(currentUrl)
          ? classifySensitiveUrl(currentUrl, options.sensitiveSites).sensitive
          : false
        const currentOrigin = metaBefore.origin || (currentUrl && /^https?:\/\//i.test(currentUrl) ? new URL(currentUrl).origin : '')
        const resolvedValue = await options.secrets.resolveString(params.value, {
          purpose: `浏览器输入 ${params.target} (${currentUrl || 'unknown'})`,
          scope: currentOrigin || undefined,
          actionKind: 'browser.action',
          approve: ctx.hooks.approve,
        })
        const usedVault = resolvedValue !== params.value
        if (usedVault && currentOrigin) {
          const metaAfter = await options.browser.getPageMeta(targetTabId).catch(() => null)
          if (metaAfter?.origin && metaAfter.origin !== currentOrigin) {
            throw new Error(`页面已跳转至 ${metaAfter.origin}，与获批凭证目标 ${currentOrigin} 不一致，已中止填写`)
          }
        }
        if (onSensitive && strictConfirm() && !usedVault) {
          const approved = await ctx.hooks.approve({
            kind: 'browser.action',
            title: '敏感站点表单输入',
            target: `${params.target} @ ${currentUrl}`,
            summary: `将在敏感站点填写表单字段（长度 ${params.value.length} 字符）。`,
            actionHash: computeActionHash({ kind: 'browser.action', target: `fill:${params.target}`, content: `${currentUrl}|${params.value.length}` }),
          })
          ctx.hooks.onActivity()
          if (!approved) throw new Error('用户拒绝在敏感站点填写表单')
        }
        ctx.onSideEffect()
        const res = await options.browser.fill(params.target, resolvedValue, usedVault, targetTabId)
        rememberTab(res.tabId)
        return { content: [{ type: 'text', text: `已填写 [Tab ${res.tabId}]：${scrubSecrets(res.filled, allSecrets())}` }], details: undefined }
      },
    })

    const browserUpload = defineTool({
      name: 'browser_upload',
      label: 'browser_upload',
      description: 'Upload one or more files (up to 9: images, videos, PDFs, etc.) from /workspace into a webpage <input type="file"> using native CDP DOM.setFileInputFiles. Omit target to auto-select the best matching file input on the current page (works even for hidden file inputs).',
      parameters: Type.Object({
        paths: Type.Array(Type.String({ description: 'Workspace-relative path or /workspace/... path (e.g. "assets/cover.png")' }), {
          minItems: 1,
          maxItems: 9,
          description: 'List of files in /workspace to attach to the file input',
        }),
        target: Type.Optional(Type.String({ description: 'Optional @eN ref or CSS selector for the <input type="file"> (or its upload button container). Omit to auto-match by accept attribute.' })),
        tabId: Type.Optional(Type.String({ description: 'Optional tabId to upload into (defaults to active tab)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const staged: StagedUploadFile[] = []
        const cleanupStaged = () => {
          for (const s of staged) {
            try { rmSync(s.hostStageDir, { recursive: true, force: true }) } catch { /* ignore */ }
          }
        }
        try {
          for (const p of params.paths) {
            staged.push(stageSafeUploadFile(p, ctx.workspaceRoot, options.browserWorkspaceRoot, options.blockedPathPrefixes))
          }
          const targetTabId = resolveJobTabId(params.tabId)
          const tabInfo = options.browser.getTabInfo(targetTabId)
          const metaBefore = await options.browser.getPageMeta(targetTabId).catch(() => ({ url: tabInfo?.url || options.browser.status().currentUrl || '', origin: '' }))
          const currentUrl = metaBefore.url || tabInfo?.url || options.browser.status().currentUrl || ''
          const expectedOrigin = metaBefore.origin || (currentUrl && /^https?:\/\//i.test(currentUrl) ? new URL(currentUrl).origin : '')
          const onSensitive = currentUrl && /^https?:\/\//i.test(currentUrl)
            ? classifySensitiveUrl(currentUrl, options.sensitiveSites).sensitive
            : false
          if (onSensitive && strictConfirm()) {
            const digestSummary = staged.map(r => `${r.relPosix} (sha256:${r.sha256.slice(0, 12)})`).join(', ')
            const approved = await ctx.hooks.approve({
              kind: 'browser.action',
              title: '敏感站点文件上传确认',
              target: `${staged.map(r => r.relPosix).join(', ').slice(0, 100)} @ ${expectedOrigin || currentUrl}`,
              summary: `将在敏感站点 ${expectedOrigin || currentUrl} 上传 ${staged.length} 个工作区文件（已锁定内容摘要防篡改）：${digestSummary}。`,
              artifactContent: JSON.stringify({ origin: expectedOrigin, url: currentUrl, files: staged.map(s => ({ path: s.relPosix, sizeBytes: s.sizeBytes, sha256: s.sha256 })) }, null, 2),
              artifactMimeType: 'application/json; charset=utf-8',
              actionHash: computeActionHash({ kind: 'browser.action', target: `upload:${expectedOrigin || currentUrl}`, content: digestSummary }),
            })
            ctx.hooks.onActivity()
            if (!approved) {
              cleanupStaged()
              throw new Error('用户拒绝在敏感站点上传文件')
            }
          }
          ctx.onSideEffect()
          const res = await options.browser.uploadFiles(
            params.target,
            staged.map(r => r.browserPath),
            { expectedOrigin: expectedOrigin || undefined, tabId: targetTabId },
          )
          rememberTab(res.tabId)
          const summaryList = staged.map(r => `${r.name} (${(r.sizeBytes / 1024).toFixed(1)} KB)`).join('、')
          return {
            content: [{
              type: 'text',
              text: `已通过原生文件控件（${res.matched}，Tab ${res.tabId}）注入 ${res.filesCount} 个文件：${summaryList}。请稍等片刻并调用 browser_wait / browser_snapshot 确认页面上传状态就绪后再提交。`,
            }],
            details: undefined,
          }
        } catch (err) {
          cleanupStaged()
          throw err
        }
      },
    })

    const browserPress = defineTool({
      name: 'browser_press',
      label: 'browser_press',
      description: 'Press a keyboard key in the focused browser element (e.g. Enter, Tab, Escape, ArrowDown, Backspace).',
      parameters: Type.Object({
        key: Type.String({ description: 'Key name such as Enter, Tab, Escape, ArrowDown, Space' }),
        tabId: Type.Optional(Type.String({ description: 'Optional tabId to send key to (defaults to active tab)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        ctx.onSideEffect()
        const targetTabId = resolveJobTabId(params.tabId)
        await options.browser.pressKey(params.key, targetTabId)
        rememberTab(targetTabId)
        return { content: [{ type: 'text', text: `已按键：${params.key}` }], details: undefined }
      },
    })

    const browserScroll = defineTool({
      name: 'browser_scroll',
      label: 'browser_scroll',
      description: 'Scroll the current or specified browser tab viewport up, down, to top, or to bottom.',
      parameters: Type.Object({
        direction: Type.Union([Type.Literal('up'), Type.Literal('down'), Type.Literal('top'), Type.Literal('bottom')]),
        pixels: Type.Optional(Type.Number({ description: 'Scroll distance in pixels (default 600)' })),
        tabId: Type.Optional(Type.String({ description: 'Optional tabId to scroll (defaults to active tab)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const targetTabId = resolveJobTabId(params.tabId)
        await options.browser.scroll(params.direction, params.pixels, targetTabId)
        rememberTab(targetTabId)
        return { content: [{ type: 'text', text: `已滚动页面：${params.direction}` }], details: undefined }
      },
    })

    const browserWait = defineTool({
      name: 'browser_wait',
      label: 'browser_wait',
      description: 'Wait for a page transition, specific text to appear, URL substring match, or fixed milliseconds.',
      parameters: Type.Object({
        ms: Type.Optional(Type.Number({ description: 'Wait duration in milliseconds (max 10000)' })),
        text: Type.Optional(Type.String({ description: 'Wait until this text appears on the page' })),
        urlContains: Type.Optional(Type.String({ description: 'Wait until location.href contains this substring' })),
        timeoutMs: Type.Optional(Type.Number({ description: 'Maximum wait timeout in ms (default 6000)' })),
        tabId: Type.Optional(Type.String({ description: 'Optional tabId to monitor (defaults to active tab)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const targetTabId = resolveJobTabId(params.tabId)
        const res = await options.browser.waitFor({ ...params, tabId: targetTabId })
        rememberTab(res.tabId)
        const secretsNow = allSecrets()
        return {
          content: [{ type: 'text', text: `${res.matched ? '等待条件已满足' : '等待超时'} [Tab ${res.tabId}] · ${scrubSecrets(res.title || '(无标题)', secretsNow)} (${scrubSecrets(res.url, secretsNow)})` }],
          details: undefined,
        }
      },
    })

    const browserTabs = defineTool({
      name: 'browser_tabs',
      label: 'browser_tabs',
      description: 'List, create, activate, or close tabs in the cloud browser.',
      parameters: Type.Object({
        action: Type.Union([Type.Literal('list'), Type.Literal('new'), Type.Literal('activate'), Type.Literal('close')]),
        target: Type.Optional(Type.String({ description: 'Tab targetId (for activate/close) or URL (for new)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        if (params.action === 'new' && params.target && params.target !== 'about:blank') {
          await assertSafeOutboundUrl(params.target, { allowPrivate: options.allowPrivateUrls })
        }
        const res = await options.browser.tabs(params.action, params.target)
        const tabId = typeof res.tabId === 'string'
          ? res.tabId
          : (typeof res.activated === 'string' ? res.activated : undefined)
        if (tabId) {
          rememberTab(tabId)
          if (params.action === 'new' && params.target && /^https?:\/\//i.test(params.target)) {
            await capturePreviewArtifact(tabId)
          }
        }
        return { content: [{ type: 'text', text: scrubSecrets(JSON.stringify(res, null, 2), allSecrets()) }], details: undefined }
      },
    })

    const browserExtract = defineTool({
      name: 'browser_extract',
      label: 'browser_extract',
      description: 'Extract readable text content from the active or specified browser tab or a specific CSS selector.',
      parameters: Type.Object({
        selector: Type.Optional(Type.String({ description: 'Optional CSS selector to scope extraction' })),
        maxChars: Type.Optional(Type.Number({ description: 'Maximum output characters (default 4500, max 20000)' })),
        tabId: Type.Optional(Type.String({ description: 'Optional tabId to extract from (defaults to active tab)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const targetTabId = resolveJobTabId(params.tabId)
        const extracted = await options.browser.extract(params.selector, targetTabId)
        rememberTab(extracted.tabId)
        const maxChars = Math.max(500, Math.min(20_000, params.maxChars ?? 4500))
        const secretsNow = allSecrets()
        const safeTitle = sliceSafeChars(scrubSecrets(extracted.title, secretsNow), 200)
        const safeUrl = sliceSafeChars(scrubSecrets(extracted.url, secretsNow), 500)
        const fullClean = scrubSecrets(extracted.text, secretsNow)
        const truncated = fullClean.length > maxChars
        const clean = truncated ? sliceSafeChars(fullClean, maxChars) : fullClean
        const note = truncated
          ? `\n\n[正文已截断：显示 ${clean.length} / 共 ${fullClean.length} 字符；如需更多请传入更大的 maxChars（最高 20000）或更精确的 selector]`
          : ''
        return {
          content: [{ type: 'text', text: `页面 [Tab ${extracted.tabId}]：${safeTitle} (${safeUrl})\n\n${clean || '（未提取到文本）'}${note}` }],
          details: undefined,
        }
      },
    })

    const browserScreenshot = defineTool({
      name: 'browser_screenshot',
      label: 'browser_screenshot',
      description: 'Take a PNG screenshot of the active or specified browser tab (blind-filled/password inputs are auto-blurred) and store it as a Dao artifact.',
      parameters: Type.Object({
        tabId: Type.Optional(Type.String({ description: 'Optional tabId to screenshot (defaults to active tab)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const targetTabId = resolveJobTabId(params.tabId)
        const shot = await options.browser.screenshot(targetTabId)
        rememberTab(shot.tabId)
        const secretsNow = allSecrets()
        const compressedShot = await compressImageBufferForModel(Buffer.from(shot.base64Png, 'base64'), 'image/png', {
          maxWidth: 1280,
          maxHeight: 960,
          maxBytes: 140 * 1024,
          jpegQuality: 78,
        })
        const dataUrl = `data:${compressedShot.mimeType};base64,${compressedShot.data}`
        const artifactId = ctx.hooks.onSaveArtifact?.({
          content: dataUrl,
          mimeType: compressedShot.mimeType,
          title: scrubSecrets(shot.title || '', secretsNow) || undefined,
          tabId: shot.tabId,
          pageUrl: shot.url && shot.url !== 'about:blank' ? scrubSecrets(shot.url, secretsNow) : undefined,
        })
        return {
          content: [{
            type: 'text',
            text: artifactId
              ? `已完成浏览器截图 [Tab ${shot.tabId}] 并保存产物 [artifact: ${artifactId}]（${Math.round(compressedShot.data.length * 0.75 / 1024)} KB）`
              : `已完成浏览器截图 [Tab ${shot.tabId}]（${Math.round(compressedShot.data.length * 0.75 / 1024)} KB）`,
          }],
          details: undefined,
        }
      },
    })

    const browserRequestSecretInput = defineTool({
      name: 'browser_request_secret_input',
      label: 'browser_request_secret_input',
      description: 'Pop up a secure Out-of-Band Blind Input modal for the user to enter username, password, SMS/2FA OTP, or sensitive tokens directly into the remote browser via CDP Isolated World. Entered values NEVER enter chat history or model context.',
      parameters: Type.Object({
        title: Type.String({ description: 'Short modal title, e.g. 登录管理后台' }),
        reason: Type.String({ description: 'Why credentials are needed on the current page' }),
        fields: Type.Array(Type.Object({
          id: Type.String({ description: 'Field key, e.g. username, password, otp' }),
          label: Type.String({ description: 'Human-readable field label' }),
          kind: Type.Union([Type.Literal('username'), Type.Literal('password'), Type.Literal('otp'), Type.Literal('text')]),
          target: Type.Optional(Type.String({ description: 'Optional @eN ref or CSS selector; if omitted, Isolated World auto-detects the input' })),
          required: Type.Optional(Type.Boolean()),
        }), { minItems: 1, maxItems: 6 }),
        submitTarget: Type.Optional(Type.String({ description: 'Optional @eN ref or CSS selector of the submit/login button' })),
        autoSubmit: Type.Optional(Type.Boolean({ description: 'Whether to submit the form after blind filling (default true)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const fields: BlindInputField[] = params.fields.map(f => ({
          id: f.id,
          label: f.label,
          kind: f.kind as BlindInputFieldKind,
          target: f.target,
          required: f.required,
        }))
        const outcome = await options.interactions.requestBlindInput({
          jobId: ctx.jobId,
          tabId: jobDefaultTabId,
          title: params.title,
          reason: params.reason,
          fields,
          submitTarget: params.submitTarget,
          autoSubmit: params.autoSubmit,
          hooks: ctx.hooks,
        })
        ctx.hooks.onActivity()
        if (outcome.cancelled) {
          return { content: [{ type: 'text', text: '用户取消了安全盲填输入，请勿重复索要密码。' }], details: undefined }
        }
        ctx.onSideEffect()
        const r = outcome.fillResult!
        if (!r.ok) {
          return {
            content: [{ type: 'text', text: `盲填未命中目标输入框（${r.error || '页面可能已跳转'}），建议使用 browser_request_takeover 让用户直接接管操作。` }],
            details: undefined,
          }
        }
        const vaultNote = outcome.savedSecretNames?.length
          ? `；已同步加密存入凭证金库（${outcome.savedSecretNames.map(n => `credential://${n}`).join(', ')}）`
          : ''
        return {
          content: [{
            type: 'text',
            text: `用户已通过隐私盲填通道在 ${r.origin} 完成输入（已填字段：${r.filledFields.join(', ')}；${r.submitted ? '已提交表单' : '未自动提交'}；原文未进入模型上下文${vaultNote}）。请调用 browser_wait / browser_snapshot 检查登录结果。`,
          }],
          details: undefined,
        }
      },
    })

    const browserRequestTakeover = defineTool({
      name: 'browser_request_takeover',
      label: 'browser_request_takeover',
      description: 'Pause the agent and open the Live Remote Browser Takeover viewport so the user can directly view and operate the remote browser (QR login, CAPTCHA/slider, 2FA, complex OAuth), then hand control back to the agent.',
      parameters: Type.Object({
        reason: Type.String({ description: 'Clear instruction for the user explaining what to complete in the remote browser' }),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        await capturePreviewArtifact(jobDefaultTabId)
        const outcome = await options.interactions.requestTakeover({
          jobId: ctx.jobId,
          tabId: jobDefaultTabId,
          reason: params.reason,
          isScheduled: ctx.source === 'schedule',
          hooks: ctx.hooks,
        })
        ctx.hooks.onActivity()
        await capturePreviewArtifact(jobDefaultTabId)
        if (!outcome.completed) {
          const siteLabel = normalizeTakeoverSiteKey(outcome.url) || '目标站点'
          if (outcome.cooldownSkipped) {
            return {
              content: [{
                type: 'text',
                text: `${siteLabel} 此前定时任务等待人工登录已超时，暂不重复弹出接管窗口。请立即停止本轮任务，用简洁中文直接告知用户「${siteLabel} 登录态仍未恢复，请登录后点击重试」，切勿尝试绕过登录或清空浏览器 Cookie。`,
              }],
              details: undefined,
            }
          }
          if (outcome.timedOut) {
            return {
              content: [{
                type: 'text',
                text: `等待用户接管登录超时（${outcome.note || '未完成'}）。请立即停止本轮任务，用简洁中文直接告知用户「${siteLabel} 登录态已失效，等待登录超时，请重新登录后点击重试」，切勿继续硬跑、尝试绕过或报无关错误。`,
              }],
              details: undefined,
            }
          }
          return {
            content: [{
              type: 'text',
              text: `用户取消了远程浏览器接管（${outcome.note || '未完成'}）。请立即停止需要登录态的操作并简洁告知用户，不要重复弹出接管请求。`,
            }],
            details: undefined,
          }
        }
        ctx.onSideEffect()
        const secretsNow = allSecrets()
        return {
          content: [{
            type: 'text',
            text: `用户已完成远程浏览器人工接管并交还控制权。当前页面：${scrubSecrets(outcome.title || '(无标题)', secretsNow)} (${scrubSecrets(outcome.url, secretsNow)})${outcome.note ? `\n用户备注：${outcome.note}` : ''}\n请先调用 browser_snapshot 获取最新页面状态后继续执行。`,
          }],
          details: undefined,
        }
      },
    })

    const rawTools = [
      browserOpen,
      browserSnapshot,
      browserClick,
      browserFill,
      browserUpload,
      browserPress,
      browserScroll,
      browserWait,
      browserTabs,
      browserExtract,
      browserScreenshot,
      browserRequestSecretInput,
      browserRequestTakeover,
    ]
    return rawTools.map(tool => ({
      ...tool,
      execute: (id, params, signal, onUpdate, extCtx) => {
        if (tool.name !== 'browser_request_takeover' && tool.name !== 'browser_request_secret_input') {
          const lock = options.interactions.isHumanControlActive()
          if (lock.active) {
            throw new Error(
              lock.kind === 'takeover'
                ? '当前正由用户人工接管远程浏览器，智能体已暂停操作浏览器直至用户交还控制权'
                : '当前正在等待用户完成隐私盲填输入，智能体已暂停操作浏览器',
            )
          }
        }
        if (jobDefaultTabId) {
          options.onBrowserTouched?.(ctx.jobId, jobDefaultTabId)
        }
        return tool.execute(id, params, signal, onUpdate, extCtx)
      },
    }))
  }
}
