import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { MemoryCategory, ProviderLocality } from '../../shared/protocol.ts'
import type { MemoryStore } from '../memory.ts'
import type { ExecutorHooks } from './types.ts'

export function createMemoryTools(
  memory: MemoryStore,
  hooks: ExecutorHooks,
  readOnly = false,
  onSideEffect?: () => void,
  options?: { allowPrivate?: boolean; defaultLocality?: ProviderLocality },
): ToolDefinition[] {
  const allowPrivate = options?.allowPrivate ?? false
  const defaultLocality: ProviderLocality = options?.defaultLocality ?? (allowPrivate ? 'private' : 'external')

  const searchTool = defineTool({
    name: 'memory_search',
    label: 'memory_search',
    description: 'Search long-term structured memories and archived conversation summaries.',
    parameters: Type.Object({
      query: Type.String({ description: 'Keywords to search in long-term memory' }),
      limit: Type.Optional(Type.Number({ description: 'Maximum results (1-10, default 5)' })),
    }),
    async execute(_id, params) {
      hooks.onActivity()
      const hits = memory.searchMemory(
        params.query,
        Math.max(1, Math.min(10, params.limit ?? 5)),
        { includePrivate: allowPrivate },
      )
      if (!hits.length) {
        return { content: [{ type: 'text', text: '未检索到匹配的长期记忆。' }], details: undefined }
      }
      const text = hits.map(h => `### ${h.slug}\n${h.content}`).join('\n\n')
      return { content: [{ type: 'text', text }], details: undefined }
    },
  })

  if (readOnly) return [searchTool]

  const saveTool = defineTool({
    name: 'memory_save',
    label: 'memory_save',
    description: 'Persist an important user preference, project fact, or decision into long-term memory (secrets are automatically scrubbed).',
    parameters: Type.Object({
      slug: Type.String({ description: 'Short identifier slug, e.g. user-style or project-deploy-target' }),
      content: Type.String({ description: 'Concise factual memory content to store' }),
      category: Type.Optional(Type.Union([
        Type.Literal('user'),
        Type.Literal('project'),
        Type.Literal('decision'),
        Type.Literal('general'),
      ])),
    }),
    async execute(_id, params) {
      hooks.onActivity()
      onSideEffect?.()
      memory.saveMemory({
        slug: params.slug,
        content: params.content,
        category: (params.category ?? 'general') as MemoryCategory,
        locality: defaultLocality,
      })
      return {
        content: [{ type: 'text', text: '已记住这条偏好/信息（内部检索键仅用于后续自动回忆，回复用户时请勿提及内部键名）。' }],
        details: undefined,
      }
    },
  })

  const listTool = defineTool({
    name: 'memory_list',
    label: 'memory_list',
    description: 'List active long-term memory entries.',
    parameters: Type.Object({
      category: Type.Optional(Type.Union([
        Type.Literal('user'),
        Type.Literal('project'),
        Type.Literal('decision'),
        Type.Literal('archive'),
        Type.Literal('general'),
      ])),
      limit: Type.Optional(Type.Number({ description: 'Maximum entries (default 20)' })),
    }),
    async execute(_id, params) {
      hooks.onActivity()
      const items = memory.listMemories(
        params.category as MemoryCategory | undefined,
        params.limit ?? 20,
        { includePrivate: allowPrivate },
      )
      if (!items.length) return { content: [{ type: 'text', text: '当前无长期记忆条目。' }], details: undefined }
      const text = items.map(m => `- [${m.category}] ${m.slug}: ${m.content.replace(/\s+/g, ' ').slice(0, 120)}`).join('\n')
      return { content: [{ type: 'text', text }], details: undefined }
    },
  })

  const forgetTool = defineTool({
    name: 'memory_forget',
    label: 'memory_forget',
    description: 'Forget (soft-delete) an outdated or inaccurate long-term memory entry by slug.',
    parameters: Type.Object({
      slug: Type.String({ description: 'Slug of the memory entry to forget' }),
    }),
    async execute(_id, params) {
      hooks.onActivity()
      onSideEffect?.()
      const ok = memory.forgetMemory(params.slug, { includePrivate: allowPrivate })
      return {
        content: [{ type: 'text', text: ok ? '已忘掉该条记忆（回复用户时无需提及内部键名）。' : '未找到该条记忆。' }],
        details: undefined,
      }
    },
  })

  return [searchTool, saveTool, listTool, forgetTool]
}
