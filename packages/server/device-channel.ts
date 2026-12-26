import { randomUUID } from 'node:crypto'
import type { ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import type { NotificationEvent } from '../shared/protocol.ts'
import { recordAudit } from './db.ts'

/**
 * Future extension point for Skydive-class real-time WebRTC video + voice Computer Use models.
 * Kept explicitly decoupled so Dao remains model-agnostic while allowing drop-in WebRTC drivers
 * once open-source / multi-vendor real-time visual-action protocols mature.
 */
export interface RealtimeStreamDriver {
  readonly id: string
  connect(sessionToken: string): Promise<void>
  pushVideoFrame(frame: Uint8Array, mimeType: 'image/jpeg' | 'image/webp'): Promise<void>
  pushAudioChunk(pcm16: Uint8Array, sampleRate: number): Promise<void>
  steer(instruction: string): Promise<void>
  close(): Promise<void>
}

export interface ConnectedComputerDevice {
  id: string
  sessionId: string
  deviceName: string
  platform: string
  granted: boolean
  expiresAt: number | null
  driverReady: boolean | null
  driverDetail: string | null
  connectedAt: number
}

interface InternalDevice extends ConnectedComputerDevice {
  stream: ServerResponse
  sessionExpiresAt: number
  heartbeat: NodeJS.Timeout
  closed: boolean
}

interface PendingCommand {
  commandId: string
  deviceSessionId: string
  tool: string
  resolve: (output: string) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

const DEVICE_HEARTBEAT_MS = 20_000

export function createDeviceChannel(db: DatabaseSync, options: {
  isSessionActive?: (sessionId: string) => boolean
  heartbeatMs?: number
} = {}) {
  const devices = new Map<string, InternalDevice>()
  const pending = new Map<string, PendingCommand>()
  const heartbeatMs = options.heartbeatMs ?? DEVICE_HEARTBEAT_MS

  function writeSse(stream: ServerResponse, event: string, data: unknown) {
    if (stream.writableEnded || stream.destroyed) return
    try {
      stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    } catch { /* ignore closed pipe */ }
  }

  function disconnectDevice(sessionId: string, reason = '桌面设备控制通道已断开', expectedDev?: InternalDevice) {
    const dev = devices.get(sessionId)
    if (!dev || dev.closed) return
    // Guard against a stale closed stream disconnecting a newly reconnected device instance for the same session!
    if (expectedDev && dev !== expectedDev) return
    dev.closed = true
    clearInterval(dev.heartbeat)
    devices.delete(sessionId)
    for (const [cmdId, cmd] of pending.entries()) {
      if (cmd.deviceSessionId === sessionId) {
        clearTimeout(cmd.timer)
        pending.delete(cmdId)
        cmd.reject(new Error(reason))
      }
    }
    try { dev.stream.end() } catch { /* ignore */ }
  }

  function terminateSession(sessionId: string, actor = 'owner'): boolean {
    const dev = devices.get(sessionId)
    if (!dev || dev.closed) return false
    const wasGranted = dev.granted
    dev.granted = false
    dev.expiresAt = null
    writeSse(dev.stream, 'computer.revoke', { reason: `session-terminated:${actor}` })
    if (wasGranted) {
      recordAudit(db, actor, 'computer.grant_revoked_session', { deviceId: dev.id, deviceName: dev.deviceName })
    }
    disconnectDevice(sessionId, '设备会话已失效，桌面控制通道已关闭')
    return true
  }

  function sweepInvalidSessions() {
    const now = Date.now()
    for (const dev of Array.from(devices.values())) {
      if (dev.closed) continue
      const expired = dev.sessionExpiresAt > 0 && dev.sessionExpiresAt <= now
      const inactive = options.isSessionActive ? !options.isSessionActive(dev.sessionId) : false
      if (expired || inactive) {
        terminateSession(dev.sessionId, expired ? 'session-expired' : 'session-revoked')
      }
    }
  }

  function attach(input: {
    sessionId: string
    deviceName: string
    platform: string
    stream: ServerResponse
    sessionExpiresAt?: number
  }): ConnectedComputerDevice {
    disconnectDevice(input.sessionId)
    const dev: InternalDevice = {
      id: input.sessionId.slice(0, 12),
      sessionId: input.sessionId,
      deviceName: input.deviceName,
      platform: input.platform,
      granted: false, // ALWAYS starts disabled (fail-closed) until Desktop explicitly reports human local grant!
      expiresAt: null,
      driverReady: null,
      driverDetail: null,
      connectedAt: Date.now(),
      sessionExpiresAt: input.sessionExpiresAt ?? 0,
      stream: input.stream,
      closed: false,
      heartbeat: setInterval(() => {
        if (dev.closed) return
        const now = Date.now()
        if ((dev.sessionExpiresAt > 0 && dev.sessionExpiresAt <= now) || (options.isSessionActive && !options.isSessionActive(dev.sessionId))) {
          terminateSession(dev.sessionId, 'session-invalid')
          return
        }
        writeSse(dev.stream, 'ping', {})
      }, heartbeatMs),
    }
    dev.heartbeat.unref?.()
    devices.set(input.sessionId, dev)
    input.stream.on('close', () => disconnectDevice(input.sessionId, '桌面设备控制通道已断开', dev))
    writeSse(input.stream, 'ready', { deviceId: dev.id, granted: false })
    recordAudit(db, input.deviceName, 'computer.device_connected', { deviceId: dev.id, platform: input.platform })
    return {
      id: dev.id,
      sessionId: dev.sessionId,
      deviceName: dev.deviceName,
      platform: dev.platform,
      granted: dev.granted,
      expiresAt: dev.expiresAt,
      driverReady: dev.driverReady,
      driverDetail: dev.driverDetail,
      connectedAt: dev.connectedAt,
    }
  }

  /**
   * Called ONLY by the paired Desktop client itself to report its local human-controlled guard state.
   * There is intentionally NO server endpoint allowing anyone to remotely enable a Desktop's guard.
   */
  function updateDeviceStatus(
    sessionId: string,
    input: { granted: boolean; expiresAt: number | null; platform?: string; driverReady?: boolean; driverDetail?: string | null },
  ): ConnectedComputerDevice | null {
    const dev = devices.get(sessionId)
    if (!dev) return null
    const validGrant = input.granted && typeof input.expiresAt === 'number' && input.expiresAt > Date.now()
    dev.granted = validGrant
    dev.expiresAt = validGrant ? input.expiresAt : null
    if (input.platform) dev.platform = input.platform
    if (typeof input.driverReady === 'boolean') dev.driverReady = input.driverReady
    if (input.driverDetail !== undefined) dev.driverDetail = input.driverDetail
    recordAudit(db, dev.deviceName, validGrant ? 'computer.local_grant_enabled' : 'computer.local_grant_disabled', {
      deviceId: dev.id,
      expiresAt: dev.expiresAt,
      driverReady: dev.driverReady,
    })
    return {
      id: dev.id,
      sessionId: dev.sessionId,
      deviceName: dev.deviceName,
      platform: dev.platform,
      granted: dev.granted,
      expiresAt: dev.expiresAt,
      driverReady: dev.driverReady,
      driverDetail: dev.driverDetail,
      connectedAt: dev.connectedAt,
    }
  }

  function broadcastNotification(notification: NotificationEvent) {
    for (const dev of devices.values()) {
      if (dev.closed) continue
      writeSse(dev.stream, 'notification', notification)
    }
  }

  function listDevices(): ConnectedComputerDevice[] {
    const now = Date.now()
    const out: ConnectedComputerDevice[] = []
    for (const dev of devices.values()) {
      if (dev.granted && dev.expiresAt && dev.expiresAt <= now) {
        dev.granted = false
        dev.expiresAt = null
      }
      out.push({
        id: dev.id,
        sessionId: dev.sessionId,
        deviceName: dev.deviceName,
        platform: dev.platform,
        granted: dev.granted,
        expiresAt: dev.expiresAt,
        driverReady: dev.driverReady,
        driverDetail: dev.driverDetail,
        connectedAt: dev.connectedAt,
      })
    }
    return out
  }

  function getGrantedDevice(): InternalDevice | null {
    const now = Date.now()
    for (const dev of Array.from(devices.values())) {
      if (dev.closed) continue
      // Verify live session validity at dispatch time (catches out-of-process CLI revocations immediately).
      if ((dev.sessionExpiresAt > 0 && dev.sessionExpiresAt <= now) || (options.isSessionActive && !options.isSessionActive(dev.sessionId))) {
        terminateSession(dev.sessionId, 'session-invalid-at-dispatch')
        continue
      }
      if (dev.granted && dev.expiresAt && dev.expiresAt <= now) {
        dev.granted = false
        dev.expiresAt = null
        continue
      }
      // Do not dispatch commands when Desktop explicitly reported local driverReady === false.
      if (dev.granted && dev.expiresAt && dev.expiresAt > now && dev.driverReady !== false) {
        return dev
      }
    }
    return null
  }

  /**
   * Remote Kill Switch: server/Web UI can ALWAYS revoke an active Desktop grant immediately,
   * pushing `computer.revoke` down the reverse channel so Desktop drops its local lease too.
   */
  function revokeDevice(idOrPrefix: string, actor = 'owner'): boolean {
    for (const dev of devices.values()) {
      if (dev.id === idOrPrefix || dev.sessionId === idOrPrefix) {
        dev.granted = false
        dev.expiresAt = null
        writeSse(dev.stream, 'computer.revoke', { reason: `revoked-by-${actor}` })
        for (const [cmdId, cmd] of pending.entries()) {
          if (cmd.deviceSessionId === dev.sessionId) {
            clearTimeout(cmd.timer)
            pending.delete(cmdId)
            cmd.reject(new Error('桌面控制授权已被紧急撤销'))
          }
        }
        recordAudit(db, actor, 'computer.grant_revoked_remote', { deviceId: dev.id, deviceName: dev.deviceName })
        return true
      }
    }
    return false
  }

  async function dispatch(
    tool: string,
    args: Record<string, unknown>,
    opts: { jobId?: string; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<string> {
    const dev = getGrantedDevice()
    if (!dev) {
      throw new Error('当前没有已开启「本机控制授权」的 Dao Desktop 设备。请先在桌面端菜单手动开启限时授权（服务端无法远程静默开启）。')
    }
    const commandId = randomUUID()
    const timeoutMs = opts.timeoutMs ?? 25_000
    recordAudit(db, 'agent', 'computer.dispatched', { deviceId: dev.id, tool }, { jobId: opts.jobId })

    return await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(commandId)
        reject(new Error(`桌面指令 ${tool} 执行超时`))
      }, timeoutMs)

      const onAbort = () => {
        clearTimeout(timer)
        pending.delete(commandId)
        reject(new Error('桌面指令已中止'))
      }
      opts.signal?.addEventListener('abort', onAbort, { once: true })

      pending.set(commandId, {
        commandId,
        deviceSessionId: dev.sessionId,
        tool,
        resolve(output) {
          opts.signal?.removeEventListener('abort', onAbort)
          recordAudit(db, dev.deviceName, 'computer.completed', { deviceId: dev.id, tool }, { jobId: opts.jobId })
          resolve(output)
        },
        reject(err) {
          opts.signal?.removeEventListener('abort', onAbort)
          recordAudit(db, dev.deviceName, 'computer.failed', { deviceId: dev.id, tool, error: err.message.slice(0, 200) }, { jobId: opts.jobId })
          reject(err)
        },
        timer,
      })

      writeSse(dev.stream, 'computer.command', { commandId, tool, args })
    })
  }

  function submitResult(sessionId: string, commandId: string, payload: { ok: boolean; output?: string; error?: string }): boolean {
    const cmd = pending.get(commandId)
    if (!cmd || cmd.deviceSessionId !== sessionId) return false
    clearTimeout(cmd.timer)
    pending.delete(commandId)
    if (payload.ok) {
      cmd.resolve(payload.output ?? '')
    } else {
      cmd.reject(new Error(payload.error || '桌面端执行失败'))
    }
    return true
  }

  function close() {
    for (const sessionId of Array.from(devices.keys())) {
      disconnectDevice(sessionId)
    }
  }

  return {
    attach,
    disconnectDevice,
    terminateSession,
    sweepInvalidSessions,
    updateDeviceStatus,
    broadcastNotification,
    listDevices,
    hasGrantedDevice: () => getGrantedDevice() !== null,
    revokeDevice,
    dispatch,
    submitResult,
    close,
  }
}

export type DeviceChannel = ReturnType<typeof createDeviceChannel>
