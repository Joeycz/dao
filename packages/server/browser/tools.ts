import { isIP } from 'node:net'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { PiExtraToolContext } from '../executors/pi.ts'
import { computeActionHash } from '../executors/types.ts'
import { scrubSecrets } from '../memory.ts'
import type { SecretsVault } from '../secrets.ts'
import type { CdpBrowserManager } from './cdp.ts'
import { classifySensitiveUrl, isHighRiskBrowserAction } from './sensitive-sites.ts'

function isPrivateHost(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (lower === 'localhost' || lower.endsWith('.local') || lower.endsWith('.internal')) return true
  const ipType = isIP(lower)
  if (ipType === 4) {
    const [a, b] = lower.split('.').map(Number)
    if (a === 127 || a === 10 || a === 0 || (a === 169 && b === 254)) return true
    if (a === 172 && b! >= 16 && b! <= 31) return true
    if (a === 192 && b === 168) return true
  }
  if (ipType === 6 && (lower === '::1' || lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80'))) {
    return true
  }
  return false
}

export function createBrowserTools(options: {
  browser: CdpBrowserManager
  secrets: SecretsVault
  sensitiveSites?: string[]
  allowPrivateUrls?: boolean
}): (ctx: PiExtraToolContext) => ToolDefinition[] {
  return ctx => {
    if (!options.browser.configured()) return []
    const allSecrets = () => [...ctx.getSecrets(), ...options.secrets.allSecretValues()]

    const browserOpen = defineTool({
      name: 'browser_open',
      label: 'browser_open',
      description: 'Open a URL in the isolated cloud Chromium browser. Sensitive sites (cloud consoles, banking, login/payment) require explicit user approval and auto-scrub cookies/storage on turn end.',
      parameters: Type.Object({
        url: Type.String({ description: 'Target HTTP/HTTPS URL to navigate to' }),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const parsed = new URL(params.url)
        if (!['http:', 'https:'].includes(parsed.protocol)) {
          throw new Error('仅允许打开 http:// 或 https:// 网页')
        }
        if (!options.allowPrivateUrls && isPrivateHost(parsed.hostname)) {
          throw new Error('出于安全边界限制，云端浏览器禁止访问内网或本机地址')
        }
        const check = classifySensitiveUrl(parsed.href, options.sensitiveSites)
        if (check.sensitive) {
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
        return {
          content: [{
            type: 'text',
            text: `已打开页面：${result.title || '(无标题)'}\nURL: ${result.url}${result.sensitive ? '\n[敏感站点保护已开启：本轮结束后将自动清除登录态]' : ''}`,
          }],
          details: undefined,
        }
      },
    })

    const browserSnapshot = defineTool({
      name: 'browser_snapshot',
      label: 'browser_snapshot',
      description: 'Capture a structured ARIA accessibility tree snapshot of the current browser page with interactive element refs (@e1, @e2, ...).',
      parameters: Type.Object({}),
      async execute() {
        ctx.hooks.onActivity()
        const snap = await options.browser.snapshot()
        const cleanTree = scrubSecrets(snap.treeText, allSecrets())
        return {
          content: [{
            type: 'text',
            text: `页面：${snap.title || '(无标题)'} (${snap.url})\n\n${cleanTree}`,
          }],
          details: undefined,
        }
      },
    })

    const browserClick = defineTool({
      name: 'browser_click',
      label: 'browser_click',
      description: 'Click an interactive element by snapshot ref (@e1) or CSS selector.',
      parameters: Type.Object({
        target: Type.String({ description: 'Element ref from browser_snapshot (e.g. @e3) or CSS selector' }),
        description: Type.Optional(Type.String({ description: 'Human-readable description of the button/link being clicked' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const refEntry = options.browser.getRef(params.target)
        const label = `${params.description || ''} ${refEntry?.name || ''} ${params.target}`.trim()
        const currentUrl = options.browser.status().currentUrl
        const onSensitive = currentUrl ? classifySensitiveUrl(currentUrl, options.sensitiveSites).sensitive : false

        if (onSensitive || isHighRiskBrowserAction(label)) {
          const approved = await ctx.hooks.approve({
            kind: 'browser.action',
            title: `浏览器点击操作`,
            target: label.slice(0, 120),
            summary: onSensitive
              ? `当前位于敏感站点（${currentUrl}），点击操作需要人工确认。`
              : `检测到高风险提交/支付/删除类点击操作，请确认后执行。`,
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
      description: 'Fill a form input by snapshot ref (@e2) or CSS selector. Supports credential://<name> handles resolved at egress without exposing plaintext secrets.',
      parameters: Type.Object({
        target: Type.String({ description: 'Element ref from browser_snapshot (e.g. @e2) or CSS selector' }),
        value: Type.String({ description: 'Text to type, or credential://<name> handle' }),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const currentUrl = options.browser.status().currentUrl
        const onSensitive = currentUrl ? classifySensitiveUrl(currentUrl, options.sensitiveSites).sensitive : false
        const resolvedValue = await options.secrets.resolveString(params.value, {
          purpose: `浏览器输入 ${params.target} (${currentUrl || 'unknown'})`,
          approve: ctx.hooks.approve,
        })
        if (onSensitive && resolvedValue === params.value) {
          const approved = await ctx.hooks.approve({
            kind: 'browser.action',
            title: `敏感站点表单输入`,
            target: `${params.target} @ ${currentUrl}`,
            summary: `将在敏感站点填写表单字段（长度 ${params.value.length} 字符）。`,
            actionHash: computeActionHash({ kind: 'browser.action', target: `fill:${params.target}`, content: `${currentUrl}|${params.value.length}` }),
          })
          ctx.hooks.onActivity()
          if (!approved) throw new Error('用户拒绝在敏感站点填写表单')
        }
        ctx.onSideEffect()
        const res = await options.browser.fill(params.target, resolvedValue)
        return { content: [{ type: 'text', text: `已填写：${res.filled}` }], details: undefined }
      },
    })

    const browserExtract = defineTool({
      name: 'browser_extract',
      label: 'browser_extract',
      description: 'Extract readable text content from the current browser page or a specific CSS selector.',
      parameters: Type.Object({
        selector: Type.Optional(Type.String({ description: 'Optional CSS selector to scope extraction' })),
        maxChars: Type.Optional(Type.Number({ description: 'Maximum output characters (default 6000)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const extracted = await options.browser.extract(params.selector)
        const maxChars = Math.max(500, Math.min(20_000, params.maxChars ?? 6000))
        const clean = scrubSecrets(extracted.text, allSecrets()).slice(0, maxChars)
        return {
          content: [{ type: 'text', text: `页面：${extracted.title} (${extracted.url})\n\n${clean || '（未提取到文本）'}` }],
          details: undefined,
        }
      },
    })

    const browserScreenshot = defineTool({
      name: 'browser_screenshot',
      label: 'browser_screenshot',
      description: 'Take a PNG screenshot of the current browser viewport and store it as a Dao artifact for visual verification.',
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

    return [browserOpen, browserSnapshot, browserClick, browserFill, browserExtract, browserScreenshot]
  }
}
