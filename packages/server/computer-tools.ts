import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { DeviceChannel } from './device-channel.ts'
import type { PiExtraToolContext } from './executors/pi.ts'
import { computeActionHash } from './executors/types.ts'
import { scrubSecrets } from './memory.ts'
import type { SecretsVault } from './secrets.ts'

const SENSITIVE_APP_RE = /(keychain|钥匙串|1password|bitwarden|system\s*settings|系统设置|terminal|iterm|密码|passwords|security|bank|银行|alipay|支付宝)/i

export function createComputerTools(options: {
  deviceChannel: DeviceChannel
  secrets: SecretsVault
}): (ctx: PiExtraToolContext) => ToolDefinition[] {
  return ctx => {
    const allSecrets = () => [...ctx.getSecrets(), ...options.secrets.allSecretValues()]

    const runDispatched = async (tool: string, args: Record<string, unknown>) => {
      ctx.hooks.onActivity()
      ctx.hooks.onWaitStateChange?.(true, 'device')
      try {
        const output = await options.deviceChannel.dispatch(tool, args, {
          jobId: ctx.jobId,
          signal: ctx.hooks.signal,
        })
        const clean = scrubSecrets(output, allSecrets()).slice(0, 12_000)
        return { content: [{ type: 'text' as const, text: clean || '（命令执行完成）' }], details: undefined }
      } finally {
        ctx.hooks.onWaitStateChange?.(false)
      }
    }

    const maybeApproveInput = async (actionTitle: string, target: string, payload: Record<string, unknown>, appHint?: string) => {
      const hint = `${appHint || ''} ${target} ${JSON.stringify(payload)}`.trim()
      if (!SENSITIVE_APP_RE.test(hint)) return
      const approved = await ctx.hooks.approve({
        kind: 'computer.action',
        title: `高敏桌面操作 · ${actionTitle}`,
        target: target.slice(0, 120),
        summary: '检测到目标涉及系统设置、终端或密码钥匙串等高敏本机应用，需二次人工确认。',
        artifactContent: JSON.stringify(payload, null, 2),
        artifactMimeType: 'application/json; charset=utf-8',
        actionHash: computeActionHash({ kind: 'computer.action', target, content: JSON.stringify(payload) }),
      })
      ctx.hooks.onActivity()
      if (!approved) throw new Error('用户拒绝执行该高敏桌面操作')
    }

    const listApps = defineTool({
      name: 'computer_list_apps',
      label: 'computer_list_apps',
      description: 'List running GUI applications on the locally authorized Dao Desktop via cua-driver.',
      parameters: Type.Object({}),
      async execute() {
        return await runDispatched('list_apps', {})
      },
    })

    const listWindows = defineTool({
      name: 'computer_list_windows',
      label: 'computer_list_windows',
      description: 'List visible windows on the locally authorized Dao Desktop via cua-driver.',
      parameters: Type.Object({
        pid: Type.Optional(Type.Number({ description: 'Optional application PID to filter windows' })),
      }),
      async execute(_id, params) {
        return await runDispatched('list_windows', params.pid !== undefined ? { pid: params.pid } : {})
      },
    })

    const windowState = defineTool({
      name: 'computer_window_state',
      label: 'computer_window_state',
      description: 'Read a bounded accessibility tree snapshot (returning element_token handles) of a specific window on the authorized Desktop.',
      parameters: Type.Object({
        pid: Type.Number({ description: 'Target application PID' }),
        window_id: Type.Optional(Type.Number({ description: 'Optional target window ID' })),
        query: Type.Optional(Type.String({ description: 'Optional filter text to keep snapshot compact' })),
        max_elements: Type.Optional(Type.Number({ description: 'Optional max element count' })),
      }),
      async execute(_id, params) {
        return await runDispatched('get_window_state', params)
      },
    })

    const click = defineTool({
      name: 'computer_click',
      label: 'computer_click',
      description: 'Click an accessibility element_token (or window coordinates) on the locally authorized Dao Desktop.',
      parameters: Type.Object({
        pid: Type.Number({ description: 'Target application PID' }),
        element_token: Type.Optional(Type.String({ description: 'Snapshot-bound element_token from computer_window_state' })),
        x: Type.Optional(Type.Number()),
        y: Type.Optional(Type.Number()),
        app_name: Type.Optional(Type.String({ description: 'Target app name for audit & sensitive-app safety check' })),
      }),
      async execute(_id, params) {
        const { app_name, ...cuaArgs } = params
        await maybeApproveInput('点击桌面控件', `${app_name || `pid:${params.pid}`} ${params.element_token || ''}`, params, app_name)
        ctx.onSideEffect()
        return await runDispatched('click', cuaArgs)
      },
    })

    const typeText = defineTool({
      name: 'computer_type',
      label: 'computer_type',
      description: 'Insert text into a target element_token on the locally authorized Dao Desktop.',
      parameters: Type.Object({
        pid: Type.Number({ description: 'Target application PID' }),
        text: Type.String({ description: 'Text to type' }),
        element_token: Type.Optional(Type.String({ description: 'Optional snapshot-bound element_token' })),
        app_name: Type.Optional(Type.String({ description: 'Target app name for audit & sensitive-app safety check' })),
      }),
      async execute(_id, params) {
        const { app_name, ...cuaArgs } = params
        await maybeApproveInput('桌面文本输入', `${app_name || `pid:${params.pid}`}`, { pid: params.pid, length: params.text.length, app_name }, app_name)
        ctx.onSideEffect()
        return await runDispatched('type_text', cuaArgs)
      },
    })

    const hotkey = defineTool({
      name: 'computer_hotkey',
      label: 'computer_hotkey',
      description: 'Press a keyboard shortcut (e.g. ["cmd", "s"]) on the locally authorized Dao Desktop.',
      parameters: Type.Object({
        pid: Type.Number({ description: 'Target application PID' }),
        keys: Type.Array(Type.String(), { minItems: 1, maxItems: 5 }),
        app_name: Type.Optional(Type.String({ description: 'Target app name for audit & sensitive-app safety check' })),
      }),
      async execute(_id, params) {
        const { app_name, ...cuaArgs } = params
        await maybeApproveInput('桌面快捷键', `${app_name || `pid:${params.pid}`} ${params.keys.join('+')}`, params, app_name)
        ctx.onSideEffect()
        return await runDispatched('hotkey', cuaArgs)
      },
    })

    return [listApps, listWindows, windowState, click, typeText, hotkey]
  }
}
