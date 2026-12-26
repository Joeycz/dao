// Pure Desktop connection & cloud-onboarding logic (no Electron dependency, unit-testable in Node).

const CLOUD_PROVIDERS = [
  {
    id: 'aliyun',
    name: '阿里云 ECS',
    badge: '国内常用',
    consoleUrl: 'https://ecs.console.aliyun.com/',
    spec: '推荐 2 vCPU / 4 GB 起步（长期多任务建议 4C8G），系统选 Ubuntu 24.04 LTS',
    ports: '私网直连：安全组入方向放行 443/tcp 与 3478/udp；国内未备案或已有 Nginx 证书请选下方「国内反代模式」',
    notes: '购买完成后登录服务器终端，执行下方一键命令即可拉起 Dao 云端与自建私网。',
  },
  {
    id: 'tencent',
    name: '腾讯云 CVM / 轻量',
    badge: '国内常用',
    consoleUrl: 'https://console.cloud.tencent.com/lighthouse/instance/index',
    spec: '推荐轻量应用服务器或 CVM（2C4G 起步），镜像选 Ubuntu 24.04 LTS',
    ports: '在控制台「防火墙」放行 443/tcp 与 3478/udp；若无备案 443 请选「国内反代模式」',
    notes: '支持直接通过腾讯云网页终端粘贴命令，无需本机额外配 SSH 工具。',
  },
  {
    id: 'volcengine',
    name: '火山引擎 ECS',
    badge: '国内常用',
    consoleUrl: 'https://console.volcengine.com/ecs/',
    spec: '推荐通用型 2C4G / 4C8G，操作系统选 Ubuntu 24.04 LTS',
    ports: '安全组入方向放行 443/tcp 与 3478/udp（或反代模式由自有网关终止 TLS）',
    notes: '部署后可在第 3 步直接选用「火山方舟」接入 DeepSeek / 豆包模型，同地域延迟更低。',
  },
  {
    id: 'huawei',
    name: '华为云 ECS',
    badge: '国内常用',
    consoleUrl: 'https://console.huaweicloud.com/ecm/',
    spec: '推荐通用计算型 2C4G / 4C8G，镜像选 Ubuntu 24.04 LTS',
    ports: '安全组入方向放行 443/tcp 与 3478/udp（或按企业内网使用反代模式）',
    notes: '适合企业私有化单细胞（Single-Cell）及后续多单元 Multi-Cell 隔离部署。',
  },
  {
    id: 'custom',
    name: '自有 Linux / Docker',
    badge: '任意主机',
    consoleUrl: '',
    spec: '任意已安装 Docker Compose 或 Node.js 24.12+ 的 Linux / macOS 服务器',
    ports: '仅本机/内网体验只需 5370 端口；自建 Headscale 私网需 443/tcp + 3478/udp',
    notes: '也适用于公司内网虚拟机、家庭 NAS 或本地开发测试环境。',
  },
  {
    id: 'dao-cloud',
    name: 'Dao 托管云',
    badge: '即将开放',
    comingSoon: true,
    consoleUrl: '',
    spec: '每人专属隔离云端 Cell · 免买机免配置域名 · 一键开通即用',
    ports: '自动托管零信任私网与证书，扫码或粘贴连接串即可多端接入',
    notes: '当前版本聚焦完全开源自部署；托管云入口已在客户端预留，后续开放后可一键接入。',
  },
]

function parseConnectInput(raw) {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { ok: false, error: '请输入服务器地址或 dao://connect 连接串' }
  }
  const trimmed = raw.trim()

  if (trimmed.startsWith('dao://')) {
    try {
      const parsed = new URL(trimmed)
      if (parsed.hostname !== 'connect') {
        return { ok: false, error: '无法识别的 Dao 链接，请使用 dao://connect?... 格式' }
      }
      const targetRaw = parsed.searchParams.get('url') || ''
      const code = (parsed.searchParams.get('code') || '').trim() || null
      const inner = parseConnectInput(targetRaw)
      if (!inner.ok) return { ok: false, error: '连接串中的服务器地址无效' }
      return { ok: true, origin: inner.origin, code }
    } catch {
      return { ok: false, error: '连接串格式无效，请重新复制' }
    }
  }

  try {
    const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`
    const u = new URL(withProto)
    if (!['http:', 'https:'].includes(u.protocol) || !u.hostname) {
      return { ok: false, error: '仅支持 http:// 或 https:// 服务器地址' }
    }
    return { ok: true, origin: u.origin, code: null }
  } catch {
    return { ok: false, error: '服务器地址格式无效，例如 http://dao.mesh.internal 或 https://dao.example.com' }
  }
}

function buildInstallCommand(mode, domain = 'mesh.example.com') {
  const safeDomain = String(domain || 'mesh.example.com').trim().replace(/[^a-zA-Z0-9.-]/g, '') || 'mesh.example.com'
  const clonePrefix = 'git clone https://github.com/Joeycz/dao.git && cd dao'
  if (mode === 'docker') {
    return `${clonePrefix}\n./install.sh docker`
  }
  if (mode === 'mesh-proxy') {
    return `${clonePrefix}\nDAO_MESH_TLS=proxy ./deploy/mesh/mesh.sh up ${safeDomain}\n./deploy/mesh/mesh.sh invite\n./deploy/mesh/mesh.sh pair`
  }
  return `${clonePrefix}\n./deploy/mesh/mesh.sh up ${safeDomain}\n./deploy/mesh/mesh.sh invite\n./deploy/mesh/mesh.sh pair`
}

function buildAgentDeployPrompt(providerName, mode = 'mesh-acme') {
  const modeHint = mode === 'docker'
    ? '使用 ./install.sh docker 启动单机容器版'
    : mode === 'mesh-proxy'
      ? '使用 DAO_MESH_TLS=proxy ./deploy/mesh/mesh.sh up <我的域名> 启动国内反代私网版'
      : '使用 ./deploy/mesh/mesh.sh up <我的域名> 启动自建 Headscale 私网版'
  return [
    `请帮我在一台 ${providerName} Ubuntu 24.04 服务器上部署开源自部署 AI 助理 Dao（https://github.com/Joeycz/dao）。`,
    `部署方式：${modeHint}。`,
    '要求：',
    '1. 先检查并安装 Docker 与 Docker Compose、jq；',
    '2. 拉取仓库并启动服务，不要在日志或聊天中回显我的真实 API Key；',
    '3. 部署完成后执行配对码签发命令，只把最终的 dao://connect?... 一键连接串告诉我。',
  ].join('\n')
}

function isAllowedAppRequestUrl(rawUrl, activeOrigin) {
  if (typeof rawUrl !== 'string') return false
  if (rawUrl.startsWith('data:')) return true
  try {
    return new URL(rawUrl).origin === activeOrigin
  } catch {
    return false
  }
}

function isAllowedDownloadUrl(rawUrl, activeOrigin) {
  if (typeof rawUrl !== 'string' || !activeOrigin) return false
  try {
    const u = new URL(rawUrl)
    return u.origin === activeOrigin && /^\/api\/artifacts\/[a-f0-9-]{36}\/download$/i.test(u.pathname)
  } catch {
    return false
  }
}

function classifyProbeFailure(origin, err) {
  const code = err?.cause?.code || err?.code || ''
  const msg = String(err?.cause?.message || err?.message || '')
  let host = origin
  try { host = new URL(origin).hostname } catch { /* ignore */ }
  const isMeshHost = host.endsWith('.mesh.internal') || host.endsWith('.internal')
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || /getaddrinfo|ENOTFOUND/i.test(msg)) {
    return {
      stage: 'dns',
      error: isMeshHost
        ? `无法解析私网域名 ${host}：本机尚未加入自建私网。请先运行 deploy/mesh/mesh.sh join 加入私网后再连接。`
        : `无法解析域名 ${host}（DNS 解析失败），请检查域名解析或本机网络。`,
    }
  }
  if (/CERT|TLS|SSL|self.?signed/i.test(`${code} ${msg}`)) {
    return {
      stage: 'tls',
      error: `TLS 证书校验失败（${origin}）。若使用自建反代，请确认证书链完整且域名匹配。`,
    }
  }
  if (code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || err?.name === 'TimeoutError' || /ECONNREFUSED|timeout/i.test(msg)) {
    return {
      stage: 'network',
      error: isMeshHost
        ? `私网地址 ${origin} 连接超时或被拒绝：请确认服务器 gateway/dao 容器在线且已执行 tailscale serve。`
        : `无法连接 ${origin}（连接被拒绝或超时）。请确认 Dao 服务已启动且防火墙已放行端口。`,
    }
  }
  return {
    stage: 'network',
    error: `无法连接 ${origin}。请确认本机已接入自建私网（或本机服务已启动），且服务器防火墙已放行对应端口。`,
  }
}

function canInvokeSetupIpc(senderUrl, onboardingFileUrl) {
  if (typeof senderUrl !== 'string' || typeof onboardingFileUrl !== 'string') return false
  try {
    const a = new URL(senderUrl)
    const b = new URL(onboardingFileUrl)
    return a.protocol === 'file:' && b.protocol === 'file:' && a.pathname === b.pathname
  } catch {
    return false
  }
}

module.exports = {
  CLOUD_PROVIDERS,
  parseConnectInput,
  buildInstallCommand,
  buildAgentDeployPrompt,
  isAllowedAppRequestUrl,
  isAllowedDownloadUrl,
  classifyProbeFailure,
  canInvokeSetupIpc,
}
