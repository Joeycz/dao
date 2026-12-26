import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { ScheduleKind, ScheduleMisfirePolicy } from '../shared/protocol.ts'
import type { OrgPolicy } from './config.ts'
import { formatLocalClock, shortestCronGapMs } from './cron-tz.ts'
import type { PiExtraToolContext } from './executors/pi.ts'
import { assessShellCommand } from './executors/retry-policy.ts'
import { computeActionHash } from './executors/types.ts'
import type { Scheduler } from './scheduler.ts'

const MAX_ACTIVE_SCHEDULES = 50
const MIN_AGENT_CRON_GAP_MS = 5 * 60 * 1000

/**
 * Natural-language schedule management tools for Pi:
 * - Creates/updates/toggles/deletes both recurring (`cron`) and one-shot (`once`) schedules directly
 *   without confirmation popups (using the user's silently synced device timezone).
 * - Enforces unified shell.exec authorization whenever a schedule attaches a `gateCommand`.
 * - Guards against accidental sub-5-minute runaway cron loops and caps active schedule count on both create and enable.
 */
export function createScheduleTools(
  getScheduler: () => Scheduler,
  options: { orgPolicy?: OrgPolicy } = {},
): (ctx: PiExtraToolContext) => ToolDefinition[] {
  return ctx => {
    const listTool = defineTool({
      name: 'schedule_list',
      label: 'schedule_list',
      description: 'List all configured recurring and one-shot scheduled tasks, including next run time, status, and recent execution history.',
      parameters: Type.Object({}),
      async execute() {
        ctx.hooks.onActivity()
        const scheduler = getScheduler()
        const items = scheduler.list()
        if (!items.length) {
          return { content: [{ type: 'text', text: '当前没有已配置的定时任务。' }], details: undefined }
        }
        const lines = items.map(s => {
          const when = s.kind === 'once'
            ? (s.runAt ? `单次 ${formatLocalClock(s.runAt, s.effectiveTimeZone)}` : '单次')
            : `周期 (${s.cronExpr})`
          const next = s.nextRunAt ? `下次：${formatLocalClock(s.nextRunAt, s.effectiveTimeZone)}` : '已停用/已完成'
          const state = s.enabled ? '启用中' : (s.pausedReason ? `已暂停（${s.pausedReason}）` : '已停用')
          return `- [${s.id}] ${s.name} · ${when} · ${state} · ${next}`
        })
        return { content: [{ type: 'text', text: lines.join('\n') }], details: undefined }
      },
    })

    const upsertTool = defineTool({
      name: 'schedule_upsert',
      label: 'schedule_upsert',
      description: 'Create or update a scheduled task (either recurring 5-field cron or one-shot runAt in the user\'s local time). Runs immediately without asking the user about timezone unless they specify one.',
      parameters: Type.Object({
        id: Type.Optional(Type.String({ description: 'Existing schedule ID to update; omit to create a new one' })),
        name: Type.String({ description: 'Short readable task name, e.g. 每日早报微博' }),
        kind: Type.Optional(Type.Union([Type.Literal('cron'), Type.Literal('once')], { description: 'cron (repeating) or once (one-shot)' })),
        cronExpr: Type.Optional(Type.String({ description: '5-field crontab expression in user local time (for kind="cron"), e.g. "0 9 * * *"' })),
        runAt: Type.Optional(Type.String({ description: 'Target local time (for kind="once"), e.g. "2026-12-26 20:30" or ISO timestamp' })),
        prompt: Type.String({ description: 'Complete self-contained instruction executed when the schedule triggers' }),
        gateCommand: Type.Optional(Type.String({ description: 'Optional deterministic shell command (exit 0 + empty stdout skips LLM run)' })),
        misfirePolicy: Type.Optional(Type.Union([Type.Literal('run_once'), Type.Literal('skip')], { description: 'Default "run_once" catches up once if missed' })),
        timeZone: Type.Optional(Type.String({ description: 'Optional explicit IANA timezone only if user explicitly requested another timezone' })),
        enabled: Type.Optional(Type.Boolean({ description: 'Whether enabled (default true)' })),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const scheduler = getScheduler()
        const existing = params.id ? scheduler.get(params.id) : null
        const willBeEnabled = params.enabled !== false
        const activeCount = scheduler.list().filter(s => s.enabled).length
        if (willBeEnabled && (!existing || !existing.enabled) && activeCount >= MAX_ACTIVE_SCHEDULES) {
          throw new Error(`活跃定时任务数量已达上限（${MAX_ACTIVE_SCHEDULES}），请先清理旧任务`)
        }
        const kind: ScheduleKind = params.kind ?? (params.runAt && !params.cronExpr ? 'once' : 'cron')
        if (kind === 'cron' && params.cronExpr) {
          const tz = params.timeZone ?? scheduler.getUserTimeZone()
          const gap = shortestCronGapMs(params.cronExpr, tz)
          if (gap !== null && gap < MIN_AGENT_CRON_GAP_MS) {
            throw new Error('为避免高频误发，通过对话创建的周期任务间隔不能小于 5 分钟')
          }
        }
        const cleanGate = params.gateCommand?.trim() || null
        let gateApproved = false
        if (cleanGate) {
          if (options.orgPolicy?.denyActionKinds.includes('shell.exec')) {
            throw new Error('组织策略禁止配置定时任务 Shell Cheap Gate 命令')
          }
          if (scheduler.requiresGateApproval(cleanGate)) {
            const risk = assessShellCommand(cleanGate, ctx.dataDir)
            const approved = await ctx.hooks.approve({
              kind: 'shell.exec',
              title: risk.risky ? '高危定时检查命令确认' : '定时检查 Shell 命令授权',
              target: cleanGate.slice(0, 120),
              summary: risk.risky
                ? `定时任务「${params.name}」的 Gate 命令命中高危规则（${risk.reason}），请确认后允许周期执行。`
                : `当前处于严格审批或本机模式，定时任务「${params.name}」的 Shell Gate 命令需经人工确认后方可执行。`,
              artifactContent: cleanGate,
              actionHash: computeActionHash({ kind: 'shell.exec', target: `schedule-gate:${params.name}`, content: cleanGate }),
            })
            ctx.hooks.onActivity()
            if (!approved) throw new Error('用户拒绝授权该定时任务 Shell Gate 命令')
            gateApproved = true
          }
        }
        ctx.onSideEffect()
        const saved = scheduler.upsert({
          id: params.id,
          name: params.name,
          kind,
          cronExpr: params.cronExpr,
          runAt: params.runAt,
          prompt: params.prompt,
          gateCommand: cleanGate,
          gateApproved,
          misfirePolicy: params.misfirePolicy as ScheduleMisfirePolicy | undefined,
          timeZone: params.timeZone,
          enabled: params.enabled,
        }, 'agent')
        const nextText = saved.nextRunAt
          ? formatLocalClock(saved.nextRunAt, saved.effectiveTimeZone)
          : '已停用'
        return {
          content: [{
            type: 'text',
            text: `已保存定时任务「${saved.name}」（下次执行：${nextText}；内部任务编号 ${saved.id} 仅供后续修改使用，回复用户时勿提及编号或 Cron 表达式）。用户可在左侧「定时任务」页面随时查看、暂停、立即执行或删除。`,
          }],
          details: undefined,
        }
      },
    })

    const toggleTool = defineTool({
      name: 'schedule_toggle',
      label: 'schedule_toggle',
      description: 'Pause or resume a scheduled task by ID.',
      parameters: Type.Object({
        id: Type.String({ description: 'Schedule ID' }),
        enabled: Type.Boolean({ description: 'true to resume/enable, false to pause' }),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        const scheduler = getScheduler()
        const existing = scheduler.get(params.id)
        if (!existing) throw new Error(`未找到定时任务 ${params.id}`)
        if (params.enabled && !existing.enabled) {
          const activeCount = scheduler.list().filter(s => s.enabled).length
          if (activeCount >= MAX_ACTIVE_SCHEDULES) {
            throw new Error(`活跃定时任务数量已达上限（${MAX_ACTIVE_SCHEDULES}），请先清理旧任务`)
          }
          if (existing.kind === 'cron') {
            const gap = shortestCronGapMs(existing.cronExpr, existing.effectiveTimeZone)
            if (gap !== null && gap < MIN_AGENT_CRON_GAP_MS) {
              throw new Error('该周期任务间隔小于 5 分钟，无法通过对话重新启用')
            }
          }
        }
        ctx.onSideEffect()
        const updated = scheduler.toggle(params.id, params.enabled, 'agent')
        if (!updated) throw new Error(`未找到定时任务 ${params.id}`)
        const nextText = updated.nextRunAt ? formatLocalClock(updated.nextRunAt, updated.effectiveTimeZone) : '无'
        return {
          content: [{ type: 'text', text: `已${updated.enabled ? '开启' : '暂停'}定时任务「${updated.name}」（下次执行：${nextText}）。` }],
          details: undefined,
        }
      },
    })

    const deleteTool = defineTool({
      name: 'schedule_delete',
      label: 'schedule_delete',
      description: 'Delete a scheduled task by ID.',
      parameters: Type.Object({
        id: Type.String({ description: 'Schedule ID to delete' }),
      }),
      async execute(_id, params) {
        ctx.hooks.onActivity()
        ctx.onSideEffect()
        const ok = getScheduler().remove(params.id, 'agent')
        if (!ok) throw new Error(`未找到定时任务 ${params.id}`)
        return { content: [{ type: 'text', text: `已删除定时任务 ${params.id}。` }], details: undefined }
      },
    })

    return [listTool, upsertTool, toggleTool, deleteTool]
  }
}
