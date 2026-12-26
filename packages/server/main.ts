import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'
import { createApp } from './app.ts'
import { createAuthService } from './auth.ts'
import { configuration } from './config.ts'
import { openDatabase } from './db.ts'

process.umask(0o077)
const config = configuration(process.env, process.argv)
const command = process.argv[2]

if (command === 'pair' || command === 'sessions' || command === 'revoke-session') {
  const db = openDatabase(config.dataDir)
  try {
    const auth = createAuthService(db, config.dataDir)
    if (command === 'pair') {
      const label = process.argv[3] || 'cli-pair'
      const ttlMinutes = Math.max(1, Math.min(1440, Number(process.argv[4] || 10) || 10))
      const issued = auth.issuePairingCode(label, ttlMinutes * 60 * 1000)
      const connectUrl = `dao://connect?url=${encodeURIComponent(config.origin.origin)}&code=${encodeURIComponent(issued.code)}`
      console.log(issued.code)
      console.error(`一次性配对码（${ttlMinutes} 分钟有效，用完即焚）`)
      console.error(`桌面端一键连接串：${connectUrl}`)
    } else if (command === 'sessions') {
      const list = auth.listSessions()
      if (!list.length) console.log('当前无活跃设备会话。')
      for (const s of list) {
        console.log(`${s.id}  ${s.authType.padEnd(6)}  ${s.deviceName}  最近活跃:${new Date(s.lastSeenAt).toISOString()}`)
      }
    } else {
      const target = process.argv[3]
      if (!target) {
        console.error('用法：node packages/server/main.ts revoke-session <会话ID前缀>')
        process.exit(1)
      }
      const revoked = auth.revokeSession(target, 'cli')
      if (!revoked) {
        console.error('未找到匹配的活跃会话。')
        process.exit(1)
      }
      console.log(`已吊销会话 ${revoked.slice(0, 12)}`)
    }
  } finally {
    db.close()
  }
  process.exit(0)
}

const app = createApp(config)
const { socket, port, origin } = config

if (socket) {
  mkdirSync(dirname(socket), { recursive: true, mode: 0o750 })
  if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket)
  await app.listen({ path: socket })
  // 0660 allows the shared-GID gateway container to connect without CAP_DAC_OVERRIDE.
  chmodSync(socket, 0o660)
} else {
  const host = process.argv.includes('--container') ? '0.0.0.0' : '127.0.0.1'
  await app.listen({ host, port })
  if (!process.argv.includes('--container')) {
    console.log('提示：当前为本机开发模式（127.0.0.1），生产部署请使用容器与私网 Socket 隔离。')
  }
}

console.log(`道 · ${origin.origin} · 实例 ${app.dao.auth.instanceId.slice(0, 8)}`)
if (!app.dao.provider.get().configured) console.log('尚未配置模型密钥，配对后可直接在页面向导中配置。')
if (app.dao.auth.bootstrapCode && process.stdout.isTTY) {
  const connectUrl = `dao://connect?url=${encodeURIComponent(origin.origin)}&code=${encodeURIComponent(app.dao.auth.bootstrapCode)}`
  console.log('首次一次性配对码', app.dao.auth.bootstrapCode)
  console.log('桌面端一键连接串', connectUrl)
} else {
  console.log('生成新设备一次性配对码：node packages/server/main.ts pair')
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => void app.close())
}
