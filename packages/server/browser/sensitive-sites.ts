const DEFAULT_SENSITIVE_PATTERNS: { pattern: RegExp; reason: string }[] = [
  // Cloud & infrastructure consoles
  { pattern: /(^|\.)(console\.aws\.amazon\.com|signin\.aws\.amazon\.com)$/i, reason: 'AWS 生产云控制台' },
  { pattern: /(^|\.)(console\.cloud\.google\.com|accounts\.google\.com)$/i, reason: 'Google 账号与云控制台' },
  { pattern: /(^|\.)(portal\.azure\.com|login\.microsoftonline\.com)$/i, reason: 'Microsoft / Azure 控制台' },
  { pattern: /(^|\.)(console\.aliyun\.com|signin\.aliyun\.com|billing\.aliyun\.com)$/i, reason: '阿里云控制台/账单中心' },
  { pattern: /(^|\.)(console\.cloud\.tencent\.com|cloud\.tencent\.com)$/i, reason: '腾讯云控制台' },
  { pattern: /(^|\.)(console\.volcengine\.com|console\.huaweicloud\.com)$/i, reason: '云服务控制台' },
  { pattern: /(^|\.)dash\.cloudflare\.com$/i, reason: 'Cloudflare 基础设施控制台' },
  // Finance & payment
  { pattern: /(^|\.)(alipay\.com|pay\.weixin\.qq\.com|stripe\.com|paypal\.com)$/i, reason: '支付与资金平台' },
  { pattern: /(^|\.)(icbc\.com\.cn|cmbchina\.com|ccb\.com|boc\.cn|abchina\.com|bankofamerica\.com|chase\.com)$/i, reason: '银行与金融站点' },
  // Password managers & identity vaults
  { pattern: /(^|\.)(1password\.com|bitwarden\.com|lastpass\.com|okta\.com|auth0\.com)$/i, reason: '密码库或身份认证中心' },
]

export type SensitivityTier = 'critical' | 'auth' | 'normal'

const CRITICAL_PATH_PATTERNS: { host: RegExp; path: RegExp; reason: string }[] = [
  { host: /(^|\.)github\.com$/i, path: /^\/settings\/(tokens|keys|security|billing)/i, reason: 'GitHub 安全与账单设置' },
  { host: /.*/, path: /\/(checkout|payment|billing|transfer|withdraw)\b/i, reason: '支付与资金结算页面' },
]

const AUTH_PATH_PATTERNS: { host: RegExp; path: RegExp; reason: string }[] = [
  { host: /(^|\.)github\.com$/i, path: /^\/(login|sessions)/i, reason: 'GitHub 账号登录与会话管理' },
  { host: /.*/, path: /\/(oauth\/authorize|login|signin)/i, reason: '账号登录或 OAuth 授权页面' },
]

const HIGH_RISK_ACTION_RE = /(支付|付款|转账|提现|确认购买|提交订单|立即购买|删除|销毁|注销账号|清空数据|生产部署|授权登录|pay\b|purchase|checkout|transfer|withdraw|delete|destroy|terminate|submit\s+order|confirm\s+payment|authorize)/i

export function classifySensitiveUrl(
  rawUrl: string,
  extraPatterns: string[] = [],
): { sensitive: boolean; tier: SensitivityTier; reason: string | null; origin: string; hostname: string } {
  const parsed = new URL(rawUrl)
  const hostname = parsed.hostname.toLowerCase()
  const origin = parsed.origin

  for (const extra of extraPatterns) {
    const clean = extra.trim().toLowerCase()
    if (!clean) continue
    if (hostname === clean || hostname.endsWith('.' + clean)) {
      return { sensitive: true, tier: 'critical', reason: `命中自定义敏感站点策略（${clean}）`, origin, hostname }
    }
  }

  for (const rule of DEFAULT_SENSITIVE_PATTERNS) {
    if (rule.pattern.test(hostname)) {
      return { sensitive: true, tier: 'critical', reason: rule.reason, origin, hostname }
    }
  }

  for (const rule of CRITICAL_PATH_PATTERNS) {
    if (rule.host.test(hostname) && rule.path.test(parsed.pathname)) {
      return { sensitive: true, tier: 'critical', reason: rule.reason, origin, hostname }
    }
  }

  for (const rule of AUTH_PATH_PATTERNS) {
    if (rule.host.test(hostname) && rule.path.test(parsed.pathname)) {
      return { sensitive: true, tier: 'auth', reason: rule.reason, origin, hostname }
    }
  }

  return { sensitive: false, tier: 'normal', reason: null, origin, hostname }
}

export function isHighRiskBrowserAction(text: string): boolean {
  return HIGH_RISK_ACTION_RE.test(text)
}
