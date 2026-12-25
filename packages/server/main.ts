import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createApp } from './app.ts'
import { configuration } from './config.ts'
import { runPi } from './pi.ts'

process.umask(0o077)
const config = configuration(process.env)
const app = createApp(config, runPi)
const { socket, port, origin, dataDir } = config

if (socket) {
  mkdirSync(dirname(socket), { recursive: true, mode: 0o700 })
  // This instance already holds the exclusive lock for its data directory.
  if (lstatSync(socket, { throwIfNoEntry: false })?.isSocket()) unlinkSync(socket)
  await app.listen({ path: socket })
  chmodSync(socket, 0o600)
} else {
  const host = process.argv.includes('--container') ? '0.0.0.0' : '127.0.0.1'
  await app.listen({ host, port })
}
console.log(`道 · ${origin.origin}  配对密钥文件 ${join(dataDir, 'pairing-key')}`)
if (!config.apiKey) console.log('尚未配置 DEEPSEEK_API_KEY，配置后重启即可发送。')
if (process.stdout.isTTY) console.log('本机配对密钥', config.token)
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => void app.close())
}
