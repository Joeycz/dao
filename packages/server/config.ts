import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export function configuration(env: NodeJS.ProcessEnv) {
  const socket = env.DAO_SOCKET || undefined
  const port = Number(env.DAO_PORT || 5370)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DAO_PORT 无效')
  const origin = new URL(socket ? env.DAO_ORIGIN || '' : `http://127.0.0.1:${port}`)
  if (socket && (!isAbsolute(socket) || !['http:', 'https:'].includes(origin.protocol) || origin.origin !== env.DAO_ORIGIN)) {
    throw new Error('私网模式需要绝对路径 DAO_SOCKET 和完整来源 DAO_ORIGIN')
  }
  const dataDir = resolve(env.DAO_HOME || '.dao')
  mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const path = join(dataDir, 'pairing-key')
  if (!existsSync(path)) {
    writeFileSync(path, randomBytes(32).toString('base64url') + '\n', { flag: 'wx', mode: 0o600 })
  }
  const token = readFileSync(path, 'utf8').trim()
  if (!/^[a-zA-Z0-9_-]{43}$/.test(token)) throw new Error('配对密钥格式错误')
  return {
    dataDir, token, socket, origin, port,
    apiKey: env.DEEPSEEK_API_KEY?.trim() || '',
    model: env.DAO_MODEL || 'deepseek-flash',
    baseUrl: env.DAO_BASE_URL || 'https://api.deepseek.com',
  }
}

export type Config = ReturnType<typeof configuration>
