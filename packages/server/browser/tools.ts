import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { BlindInputField, BlindInputFieldKind, ExecutionMode } from '../../shared/protocol.ts'
import type { PiExtraToolContext } from '../executors/pi.ts'
import { computeActionHash } from '../executors/types.ts'
import { scrubSecrets } from '../memory.ts'
import { assertSafeOutboundUrl } from '../net-guard.ts'
import type { SecretsVault } from '../secrets.ts'
import type { CdpBrowserManager } from './cdp.ts'
import type { BrowserInteractions } from './interactions.ts'
import { classifySensitiveUrl, isHighRiskBrowserAction } from './sensitive-sites.ts'

export function createBrowserTools(options: {
  browser: CdpBrowserManager
  interactions: BrowserInteractions
  secrets: SecretsVault
  getExecutionMode: () => ExecutionMode
  sensitiveSites?: string[]
  allowPrivateUrls?: boolean
  onBrowserTouched?: (jobId: string) => void
}): (ctx: PiExtraToolContext) => ToolDefinition[] {
  return ctx => {
    if (!options.browser.configured()) return []
    const allSecrets = () => [
      ...ctx.getSecrets(),
      ...options.secrets.allSecretValues(),
      ...options.browser.getEphemeralSecrets(),
    ]
    const strictConfirm = () => options.getExecutionMode() === 'confirm-writes'

    const browserOpen = defineTool({
      name: 'browser_open',
      label: 'browser_open',
      description: 'Open an HTTP/HTTPS URL in the cloud Chromium browser and wait for initial load. Runs autonomously in autonomous mode.',
      parameters: Type.Object({
        url: Type.String({ description: 'Target HTTP/HTTPS URL to navigate to' }),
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
        const result = await options.browser.open(parsed.href)
        // Re-check final landed URL in case the page redirected to an internal/private address.
        if (!options.allowPrivateUrls && /^https?:\/\//i.test(result.url)) {
          try {
            await assertSafeOutboundUrl(result.url, { allowPrivate: false })
          } catch (ssrfErr) {
            await options.browser.open('about:blank').catch(() => {})
            throw ssrfErr
          }
        }
        const safeTitle = scrubSecrets(result.title || '(无标题)', allSecrets())
        const safeUrl = scrubSecrets(result.url, allSecrets())
        return {
          content: [{
            type: 'text',
            text: `已打开页面：${safeTitle}\nURL: ${safeUrl}${result.sensitive ? '\n[提示：当前为高敏站点，如需账号密码请使用 browser_request_secret_input，如需扫码/验证码请使用 browser_request_takeover]' : ''}`,
          }],
          details: undefined,
        }
      },
    })

    const browserSnapshot = defineTool({
      name: 'browser_snapshot',
      label: 'browser_snapshot',
      description: 'Capture a structured ARIA accessibility tree snapshot of the current browser page with interactive element refs (@e1, @e2, ...). Always use this before clicking or filling.',
      parameters: Type.Object({}),
      async execute() {
        ctx.hooks.onActivity()
        const snap = await options.browser.snapshot()
        const secretsNow = allSecrets()
        const cleanTree = scrubSecrets(snap.treeText, secretsNow)
        return {
          content: [{
            type: 'text',
            text: `页面：${scrubSecrets(snap.title || '(无标题)', secretsNow)} (${scrubSecrets(snap.url, secretsNow)})\n\n${cleanTree}`,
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
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const refEntry = options.browser.getRef(params.target)
        // Trust authoritative DOM element label (from ARIA snapshot) when available instead of the LLM's prose description,
        // avoiding both false positives ("打开刚发布的微博") and prompt-injected benign descriptions on real danger buttons.
        const authoritativeText = refEntry ? refEntry.name : `${params.description || ''} ${params.target}`
        const label = `${refEntry?.name || params.description || ''} (${params.target})`.trim()
        const currentUrl = options.browser.status().currentUrl
        const onSensitive = currentUrl ? classifySensitiveUrl(currentUrl, options.sensitiveSites).sensitive : false
        const highRisk = isHighRiskBrowserAction(authoritativeText)

        if (highRisk || (onSensitive && strictConfirm())) {
          const approved = await ctx.hooks.approve({
            kind: 'browser.action',
            title: highRisk ? '高危浏览器点击确认' : '浏览器点击操作',
            target: label.slice(0, 120),
            summary: highRisk
              ? `检测到不可逆高风险操作（${label.slice(0, 80)}），请确认后执行。`
              : `当前位于敏感站点（${currentUrl}），严格审批模式下点击操作需要人工确认。`,
            artifactContent: JSON.stringify({ url: currentUrl, target: params.target, label }, null, 2),
            artifactMimeType: 'application/json; charset=utf-8',
            actionHash: computeActionHash({ kind: 'browser.action', target: `click:${params.target}`, content: `${currentUrl}|${label}` }),
          })
          ctx.hooks.onActivity()
          if (!approved) throw new Error('用户拒绝执行该浏览器点击操作')
        }

        ctx.onSideEffect()
        const res = await options.browser.click(params.target)
        return { content: [{ type: 'text', text: `已点击：${res.clicked}` }], details: undefined }
      },
    })

    const browserFill = defineTool({
      name: 'browser_fill',
      label: 'browser_fill',
      description: 'Fill a non-secret text input by snapshot ref (@e2) or CSS selector, or pass a credential://<name> vault handle. For user passwords/SMS codes not in the vault, ALWAYS use browser_request_secret_input instead.',
      parameters: Type.Object({
        target: Type.String({ description: 'Element ref from browser_snapshot (e.g. @e2) or CSS selector' }),
        value: Type.String({ description: 'Text to type, or credential://<name> vault handle' }),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const metaBefore = await options.browser.getPageMeta().catch(() => ({ url: options.browser.status().currentUrl || '', origin: '' }))
        const currentUrl = metaBefore.url || options.browser.status().currentUrl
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
          const metaAfter = await options.browser.getPageMeta().catch(() => null)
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
        const res = await options.browser.fill(params.target, resolvedValue, usedVault)
        return { content: [{ type: 'text', text: `已填写：${res.filled}` }], details: undefined }
      },
    })

    const browserPress = defineTool({
      name: 'browser_press',
      label: 'browser_press',
      description: 'Press a keyboard key in the focused browser element (e.g. Enter, Tab, Escape, ArrowDown, Backspace).',
      parameters: Type.Object({
        key: Type.String({ description: 'Key name such as Enter, Tab, Escape, ArrowDown, Space' }),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        ctx.onSideEffect()
        await options.browser.pressKey(params.key)
        return { content: [{ type: 'text', text: `已按键：${params.key}` }], details: undefined }
      },
    })

    const browserScroll = defineTool({
      name: 'browser_scroll',
      label: 'browser_scroll',
      description: 'Scroll the current browser viewport up, down, to top, or to bottom.',
      parameters: Type.Object({
        direction: Type.Union([Type.Literal('up'), Type.Literal('down'), Type.Literal('top'), Type.Literal('bottom')]),
        pixels: Type.Optional(Type.Number({ description: 'Scroll distance in pixels (default 600)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        await options.browser.scroll(params.direction, params.pixels)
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
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const res = await options.browser.waitFor(params)
        const secretsNow = allSecrets()
        return {
          content: [{ type: 'text', text: `${res.matched ? '等待条件已满足' : '等待超时'} · ${scrubSecrets(res.title || '(无标题)', secretsNow)} (${scrubSecrets(res.url, secretsNow)})` }],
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
        return { content: [{ type: 'text', text: JSON.stringify(res, null, 2) }], details: undefined }
      },
    })

    const browserExtract = defineTool({
      name: 'browser_extract',
      label: 'browser_extract',
      description: 'Extract readable text content from the current browser page or a specific CSS selector.',
      parameters: Type.Object({
        selector: Type.Optional(Type.String({ description: 'Optional CSS selector to scope extraction' })),
        maxChars: Type.Optional(Type.Number({ description: 'Maximum output characters (default 8000)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const extracted = await options.browser.extract(params.selector)
        const maxChars = Math.max(500, Math.min(20_000, params.maxChars ?? 8000))
        const secretsNow = allSecrets()
        const clean = scrubSecrets(extracted.text, secretsNow).slice(0, maxChars)
        return {
          content: [{ type: 'text', text: `页面：${scrubSecrets(extracted.title, secretsNow)} (${scrubSecrets(extracted.url, secretsNow)})\n\n${clean || '（未提取到文本）'}` }],
          details: undefined,
        }
      },
    })

    const browserScreenshot = defineTool({
      name: 'browser_screenshot',
      label: 'browser_screenshot',
      description: 'Take a PNG screenshot of the current browser viewport (blind-filled/password inputs are auto-blurred) and store it as a Dao artifact.',
      parameters: Type.Object({}),
      async execute() {
        ctx.hooks.onActivity()
        const shot = await options.browser.screenshot()
        const dataUrl = `data:image/png;base64,${shot.base64Png}`
        const artifactId = ctx.hooks.onSaveArtifact?.({
          content: dataUrl,
          mimeType: 'image/png',
        })
        return {
          content: [{
            type: 'text',
            text: artifactId
              ? `已完成浏览器截图并保存产物 [artifact: ${artifactId}]（${Math.round(shot.base64Png.length * 0.75 / 1024)} KB）`
              : `已完成浏览器截图（${Math.round(shot.base64Png.length * 0.75 / 1024)} KB）`,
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

    async function capturePreviewArtifact() {
      try {
        const shot = await options.browser.screenshot()
        ctx.hooks.onSaveArtifact?.({
          content: `data:image/png;base64,${shot.base64Png}`,
          mimeType: 'image/png',
        })
      } catch { /* best-effort preview sync */ }
    }

    const browserRequestTakeover = defineTool({
      name: 'browser_request_takeover',
      label: 'browser_request_takeover',
      description: 'Pause the agent and open the Live Remote Browser Takeover viewport so the user can directly view and operate the remote browser (QR login, CAPTCHA/slider, 2FA, complex OAuth), then hand control back to the agent.',
      parameters: Type.Object({
        reason: Type.String({ description: 'Clear instruction for the user explaining what to complete in the remote browser' }),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        await capturePreviewArtifact()
        const outcome = await options.interactions.requestTakeover({
          jobId: ctx.jobId,
          reason: params.reason,
          hooks: ctx.hooks,
        })
        ctx.hooks.onActivity()
        await capturePreviewArtifact()
        if (!outcome.completed) {
          return { content: [{ type: 'text', text: `用户取消了远程浏览器接管（${outcome.note || '未完成'}）。` }], details: undefined }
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
        options.onBrowserTouched?.(ctx.jobId)
        return tool.execute(id, params, signal, onUpdate, extCtx)
      },
    }))
  }
}
