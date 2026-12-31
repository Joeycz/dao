import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { defineTool, type ToolDefinition } from '@earendil-works/pi-coding-agent'
import { Type } from 'typebox'
import type { AccessLevel, McpServerEntry, McpToolSummary, McpTransport } from '../shared/protocol.ts'
import { recordAudit } from './db.ts'
import type { PiExtraToolContext } from './executors/pi.ts'
import { computeActionHash } from './executors/types.ts'
import { scrubSecrets } from './memory.ts'
import { assertSafeOutboundUrl } from './net-guard.ts'
import type { SecretsVault } from './secrets.ts'

interface McpServerRow {
  id: string
  name: string
  transport: McpTransport
  config_json: string
  level: AccessLevel
  enabled: number
  updated_at: number
}

interface McpConfigBlob {
  command?: string
  args?: string[]
  env?: Record<string, string>
  url?: string
  headers?: Record<string, string>
}

interface ActiveConnection {
  client: Client
  transport: StdioClientTransport | StreamableHTTPClientTransport
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>
}

function slugify(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 32) || 'mcp'
}

export function createMcpHost(
  db: DatabaseSync,
  secrets: SecretsVault,
  options: { allowStdio?: boolean; allowPrivateHttp?: boolean } = {},
) {
  const allowStdio = options.allowStdio !== false
  const allowPrivateHttp = options.allowPrivateHttp === true
  const connections = new Map<string, ActiveConnection>()
  const lastErrors = new Map<string, string>()

  function loadRows(): McpServerRow[] {
    return db.prepare('SELECT * FROM mcp_servers ORDER BY updated_at ASC').all() as unknown as McpServerRow[]
  }

  function rowToEntry(row: McpServerRow): McpServerEntry {
    const cfg = JSON.parse(row.config_json) as McpConfigBlob
    const conn = connections.get(row.id)
    const tools: McpToolSummary[] = conn
      ? conn.tools.map(t => ({ name: t.name, description: t.description }))
      : []
    return {
      id: row.id,
      name: row.name,
      transport: row.transport,
      command: cfg.command,
      args: cfg.args,
      url: cfg.url,
      headers: cfg.headers,
      env: cfg.env,
      level: row.level,
      enabled: row.enabled === 1,
      connected: !!conn,
      tools,
      lastError: lastErrors.get(row.id) ?? null,
      updatedAt: row.updated_at,
    }
  }

  function list(): McpServerEntry[] {
    return loadRows().map(rowToEntry)
  }

  async function disconnect(id: string): Promise<void> {
    const conn = connections.get(id)
    if (!conn) return
    connections.delete(id)
    try {
      await conn.client.close()
    } catch { /* ignore */ }
    try {
      await conn.transport.close()
    } catch { /* ignore */ }
  }

  async function connect(id: string): Promise<McpServerEntry> {
    const row = db.prepare('SELECT * FROM mcp_servers WHERE id = ?').get(id) as McpServerRow | undefined
    if (!row) throw new Error('MCP 连接器不存在')
    await disconnect(id)
    lastErrors.delete(id)
    if (row.enabled !== 1) return rowToEntry(row)

    const cfg = JSON.parse(row.config_json) as McpConfigBlob
    const client = new Client({ name: 'dao-mcp-host', version: '0.4.0' }, { capabilities: {} })
    let transport: StdioClientTransport | StreamableHTTPClientTransport

    try {
      if (row.transport === 'stdio') {
        if (!allowStdio) {
          throw new Error('容器控制面默认禁用 Stdio MCP（避免暴露 /data/dao.db），请改用独立 HTTP MCP 或显式配置 DAO_ALLOW_STDIO_MCP=1')
        }
        if (!cfg.command) throw new Error('Stdio MCP 缺少 command 配置')
        const env: Record<string, string> = {
          PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
          HOME: process.env.HOME || '/tmp',
        }
        for (const [k, v] of Object.entries(cfg.env ?? {})) {
          env[k] = await secrets.resolveString(v, {
            purpose: `MCP(${row.name}) 环境变量 ${k}`,
            scope: `mcp:${row.id}`,
            actionKind: 'mcp.call',
          })
        }
        transport = new StdioClientTransport({
          command: cfg.command,
          args: cfg.args ?? [],
          env,
          stderr: 'pipe',
        })
      } else {
        if (!cfg.url) throw new Error('HTTP MCP 缺少 url 配置')
        const safeUrl = await assertSafeOutboundUrl(cfg.url, { allowPrivate: allowPrivateHttp })
        const headers: Record<string, string> = {}
        for (const [k, v] of Object.entries(cfg.headers ?? {})) {
          headers[k] = await secrets.resolveString(v, {
            purpose: `MCP(${row.name}) 请求头 ${k}`,
            scope: safeUrl.origin,
            actionKind: 'mcp.call',
          })
        }
        transport = new StreamableHTTPClientTransport(safeUrl, {
          requestInit: Object.keys(headers).length ? { headers } : undefined,
        })
      }

      await client.connect(transport)
      const listed = await client.listTools()
      const tools = (listed.tools ?? []).map(t => ({
        name: t.name,
        description: t.description || `MCP tool ${t.name} from ${row.name}`,
        inputSchema: (t.inputSchema as Record<string, unknown>) ?? { type: 'object', properties: {} },
      }))

      connections.set(id, { client, transport, tools })
      recordAudit(db, 'system', 'mcp.connected', { id, name: row.name, toolCount: tools.length })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      lastErrors.set(id, msg.slice(0, 240))
      try { await client.close() } catch { /* ignore */ }
      recordAudit(db, 'system', 'mcp.connect_failed', { id, name: row.name, error: msg.slice(0, 200) })
    }

    return rowToEntry(row)
  }

  async function upsert(input: {
    id?: string
    name: string
    transport: McpTransport
    command?: string
    args?: string[]
    env?: Record<string, string>
    url?: string
    headers?: Record<string, string>
    level?: AccessLevel
    enabled?: boolean
  }, actor = 'owner'): Promise<McpServerEntry> {
    const id = (input.id?.trim() || randomUUID().slice(0, 12)).slice(0, 64)
    const name = input.name.trim().slice(0, 64)
    if (!name) throw new Error('连接器名称不能为空')
    if (input.transport === 'stdio') {
      if (!allowStdio) {
        throw new Error('容器控制面默认禁用 Stdio MCP（避免子进程直接读取控制面数据库），请改用 HTTP MCP 或设置 DAO_ALLOW_STDIO_MCP=1')
      }
      if (!input.command?.trim()) throw new Error('Stdio 模式需要填写 command')
    }
    if (input.transport === 'http') {
      if (!input.url?.trim()) throw new Error('HTTP 模式需要填写 URL')
      await assertSafeOutboundUrl(input.url.trim(), { allowPrivate: allowPrivateHttp })
    }

    const level: AccessLevel = input.level ?? 'ask'
    const enabled = input.enabled === false ? 0 : 1
    const cfg: McpConfigBlob = input.transport === 'stdio'
      ? { command: input.command!.trim(), args: input.args ?? [], env: input.env ?? {} }
      : { url: input.url!.trim(), headers: input.headers ?? {} }
    const now = Date.now()

    db.prepare(`
      INSERT INTO mcp_servers (id, name, transport, config_json, level, enabled, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        transport = excluded.transport,
        config_json = excluded.config_json,
        level = excluded.level,
        enabled = excluded.enabled,
        updated_at = excluded.updated_at
    `).run(id, name, input.transport, JSON.stringify(cfg), level, enabled, now)

    recordAudit(db, actor, 'mcp.upserted', { id, name, transport: input.transport, level, enabled: enabled === 1 })
    return enabled === 1 ? await connect(id) : (await disconnect(id), list().find(x => x.id === id)!)
  }

  async function remove(id: string, actor = 'owner'): Promise<boolean> {
    await disconnect(id)
    lastErrors.delete(id)
    const res = db.prepare('DELETE FROM mcp_servers WHERE id = ?').run(id)
    if (res.changes > 0) {
      recordAudit(db, actor, 'mcp.removed', { id })
      return true
    }
    return false
  }

  async function syncAll(): Promise<void> {
    for (const row of loadRows()) {
      if (row.enabled === 1 && !connections.has(row.id)) {
        await connect(row.id)
      }
    }
  }

  async function close(): Promise<void> {
    for (const id of Array.from(connections.keys())) {
      await disconnect(id)
    }
  }

  function buildAgentTools(ctx: PiExtraToolContext): ToolDefinition[] {
    const out: ToolDefinition[] = []
    for (const row of loadRows()) {
      if (row.enabled !== 1) continue
      const conn = connections.get(row.id)
      if (!conn) continue
      const serverSlug = slugify(row.name)
      for (const tool of conn.tools) {
        const fullName = `mcp__${serverSlug}__${slugify(tool.name)}`.slice(0, 64)
        out.push(defineTool({
          name: fullName,
          label: `${row.name}:${tool.name}`,
          description: `[MCP ${row.name} | ${row.level}] ${tool.description}`,
          parameters: Type.Record(Type.String(), Type.Any(), {
            description: `Arguments matching MCP tool ${tool.name} schema: ${JSON.stringify(tool.inputSchema).slice(0, 400)}`,
          }),
          async execute(_toolCallId, params) {
            ctx.hooks.onActivity()
            // Re-read current access level from DB in case user updated policy live.
            const liveRow = db.prepare('SELECT level, enabled FROM mcp_servers WHERE id = ?').get(row.id) as { level: AccessLevel; enabled: number } | undefined
            if (!liveRow || liveRow.enabled !== 1) {
              throw new Error(`MCP 连接器 ${row.name} 已停用`)
            }
            if (liveRow.level === 'never') {
              recordAudit(db, 'agent', 'mcp.blocked_never', { serverId: row.id, tool: tool.name }, { jobId: ctx.jobId })
              throw new Error(`MCP 连接器 ${row.name} 当前为 never 级别，禁止调用`)
            }

            const serializedArgs = JSON.stringify(params ?? {}, null, 2)
            if (liveRow.level === 'ask' && !secrets.hasActiveGrant('mcp', row.id)) {
              const approved = await ctx.hooks.approve({
                kind: 'mcp.call',
                title: `使用外部扩展「${row.name}」`,
                target: `mcp://${row.name}/${tool.name}`,
                summary: `将调用外部扩展「${row.name}」执行操作。同意后 15 分钟内可复用，随时可在「设置 → 密码本与扩展」中一键收回。`,
                artifactContent: serializedArgs,
                artifactMimeType: 'application/json; charset=utf-8',
                actionHash: computeActionHash({ kind: 'mcp.call', target: `${row.id}:${tool.name}`, content: serializedArgs }),
                alwaysAllow: {
                  scopeKey: `mcp:${row.id}:${tool.name}`,
                  label: `始终允许调用「${row.name} / ${tool.name}」`,
                  allowInSchedules: true,
                },
              })
              ctx.hooks.onActivity()
              if (!approved) {
                recordAudit(db, 'owner', 'mcp.denied', { serverId: row.id, tool: tool.name }, { jobId: ctx.jobId })
                throw new Error(`用户拒绝调用外部连接器 ${row.name} (${tool.name})`)
              }
              secrets.grant({ kind: 'mcp', target: row.id, grantedBy: 'approval' })
            }

            ctx.onSideEffect()
            const activeConn = connections.get(row.id)
            if (!activeConn) throw new Error(`MCP 连接器 ${row.name} 当前未连接`)
            const result = await activeConn.client.callTool({
              name: tool.name,
              arguments: (params ?? {}) as Record<string, unknown>,
            })
            recordAudit(db, 'agent', 'mcp.called', {
              serverId: row.id,
              serverName: row.name,
              tool: tool.name,
              isError: !!result.isError,
            }, { jobId: ctx.jobId })

            const parts = Array.isArray(result.content)
              ? result.content.map(c => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : JSON.stringify(c)))
              : [JSON.stringify(result)]
            const scrubbed = scrubSecrets(parts.join('\n'), [
              ...ctx.getSecrets(),
              ...secrets.allSecretValues(),
            ]).slice(0, 12_000)

            if (result.isError) {
              throw new Error(scrubbed || `MCP 工具 ${tool.name} 执行失败`)
            }
            return { content: [{ type: 'text', text: scrubbed || '（MCP 工具调用成功，无文本输出）' }], details: undefined }
          },
        }))
      }
    }
    return out
  }

  return {
    list,
    upsert,
    remove,
    connect,
    disconnect,
    syncAll,
    buildAgentTools,
    close,
  }
}

export type McpHost = ReturnType<typeof createMcpHost>
