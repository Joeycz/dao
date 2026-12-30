export type ErrorCategory =
  | 'auth'
  | 'rate_limit'
  | 'context_overflow'
  | 'timeout'
  | 'network'
  | 'upstream'
  | 'unknown'

export function classifyError(err: unknown): {
  category: ErrorCategory
  retryable: boolean
  failoverEligible: boolean
  userMessage: string
} {
  const msg = err instanceof Error ? err.message : String(err)
  if (/\b(401|403)\b|unauthorized|invalid.?api.?key/i.test(msg)) {
    return { category: 'auth', retryable: false, failoverEligible: true, userMessage: 'AI 服务密钥验证未通过，请到「设置 → AI 服务」检查' }
  }
  if (/\b429\b|rate.?limit|too many requests/i.test(msg)) {
    return { category: 'rate_limit', retryable: true, failoverEligible: true, userMessage: 'AI 服务当前请求过多，请稍后再试' }
  }
  if (/context.?length|maximum context|token.?limit|too long/i.test(msg)) {
    return { category: 'context_overflow', retryable: false, failoverEligible: false, userMessage: '本次对话内容过长，请稍后重试' }
  }
  if (/\b(500|502|503|504)\b|bad gateway|service unavailable|overloaded/i.test(msg)) {
    return { category: 'upstream', retryable: true, failoverEligible: true, userMessage: 'AI 服务暂时不可用，已自动重试仍未恢复，请稍后再试' }
  }
  if (/ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|fetch failed|socket hang up|network/i.test(msg)) {
    return { category: 'network', retryable: true, failoverEligible: true, userMessage: '暂时连不上 AI 服务，请检查网络或服务地址' }
  }
  if (/timeout|timed out/i.test(msg)) {
    return { category: 'timeout', retryable: true, failoverEligible: true, userMessage: 'AI 服务响应超时，请稍后再试' }
  }
  if (/定时任务步骤过多未能收敛/.test(msg)) {
    return { category: 'unknown', retryable: false, failoverEligible: false, userMessage: msg }
  }
  return { category: 'unknown', retryable: false, failoverEligible: false, userMessage: '处理这次请求时遇到异常，请检查 AI 服务设置或稍后再试' }
}

export const HIGH_RISK_SHELL_PATTERNS: { pattern: RegExp; reason: string }[] = [
  { pattern: /(?:^|[;&|(\s])(sudo|su|doas|pkexec)(?:\s|$)/i, reason: '涉及系统提权命令' },
  { pattern: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f?\s+(\/|\.\.|~|\$HOME)(\s|$|\/)/i, reason: '涉及高危递归删除' },
  { pattern: /\b(mkfs|fdisk|parted|shutdown|reboot|halt|poweroff)\b/i, reason: '涉及系统破坏性操作' },
  { pattern: /\bdd\s+if=/i, reason: '涉及底层块设备读写' },
  { pattern: /(\/\.ssh\b|~\/\.ssh\b|\/\.aws\b|~\/\.aws\b|\/etc\/shadow\b|\/var\/run\/docker\.sock|docker\.sock|LaunchAgents|crontab)/i, reason: '涉及宿主机敏感凭证、容器引擎或持久化目录' },
  { pattern: /(dao\.db|pairing-code|pairing-key|\/api\/approvals|\/api\/pair|\/api\/provider|\/api\/providers|\/api\/sessions|\/api\/secrets|\/api\/connectors|\/api\/triggers)/i, reason: '涉及 Dao 控制面数据或管理接口' },
  { pattern: /(Network\.clearBrowserCookies|Storage\.clearDataForOrigin|Network\.deleteCookies|clearBrowserCookies|deleteAllCookies)/i, reason: '涉及清空浏览器登录态与 Cookie' },
]

export function assessShellCommand(command: string, dataDir: string): { risky: boolean; reason: string | null } {
  for (const rule of HIGH_RISK_SHELL_PATTERNS) {
    if (rule.pattern.test(command)) return { risky: true, reason: rule.reason }
  }
  if (dataDir && command.includes(dataDir)) {
    return { risky: true, reason: '涉及 Dao 服务端数据目录路径' }
  }
  return { risky: false, reason: null }
}

export function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolvePromise, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolvePromise()
    }, ms)
    function onAbort() {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export function formatToolSummary(toolName: string, args: unknown): string {
  if (!args || typeof args !== 'object') return toolName
  const obj = args as Record<string, unknown>
  if (toolName === 'bash' && typeof obj.command === 'string') {
    const cmd = obj.command.replace(/\s+/g, ' ').trim()
    return cmd.length > 90 ? cmd.slice(0, 90) + '…' : cmd
  }
  if (toolName === 'sub_run' && typeof obj.task === 'string') {
    const task = obj.task.replace(/\s+/g, ' ').trim()
    return task.length > 70 ? task.slice(0, 70) + '…' : task
  }
  if (toolName.startsWith('memory_')) {
    if (typeof obj.query === 'string') return obj.query.slice(0, 60)
    if (typeof obj.slug === 'string') return obj.slug.slice(0, 60)
  }
  if (toolName === 'github_read' || toolName === 'github_write' || toolName === 'github_git') {
    const act = typeof obj.action === 'string' ? obj.action : ''
    const repo = typeof obj.repo === 'string' ? obj.repo : ''
    const ref = typeof obj.number === 'number' ? ` #${obj.number}` : (typeof obj.branch === 'string' ? ` (${obj.branch})` : '')
    return [act, repo].filter(Boolean).join(' ') + ref || toolName
  }
  if (typeof obj.path === 'string') return obj.path
  if (typeof obj.url === 'string') return obj.url.slice(0, 80)
  if (typeof obj.pattern === 'string') return obj.pattern
  return toolName
}
