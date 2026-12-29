const { app, BrowserWindow, Menu, Notification, dialog, clipboard, globalShortcut, ipcMain, nativeImage, net, powerMonitor, session, shell } = require('electron')
const { randomUUID } = require('node:crypto')
const os = require('node:os')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const {
  CLOUD_PROVIDERS,
  parseConnectInput,
  buildInstallCommand,
  buildAgentDeployPrompt,
  isAllowedAppRequestUrl,
  isAllowedDownloadUrl,
  classifyProbeFailure,
  canInvokeSetupIpc,
  reconnectBackoff,
  networkSignature,
} = require('./connect.cjs')
const { createComputerGuard } = require('./computer-guard.cjs')
const mesh = require('./mesh.cjs')

const devPort = Number(process.env.DAO_PORT || 5370)
const devOrigin = new URL(`http://127.0.0.1:${devPort}`).origin
const debugMode = process.env.DAO_DEBUG === '1' || process.env.DAO_DEBUG === 'true'
const onboardingFileUrl = pathToFileURL(join(__dirname, 'onboarding.html')).href
const iconPngPath = join(__dirname, 'assets', 'icon.png')
const appIcon = existsSync(iconPngPath) ? nativeImage.createFromPath(iconPngPath) : null
const macTitleBarOpts = process.platform === 'darwin'
  ? { titleBarStyle: 'hiddenInset', trafficLightPosition: { x: 14, y: 16 } }
  : {}

app.setName('Dao')
if (process.platform === 'darwin') {
  try {
    app.setAboutPanelOptions({
      applicationName: 'Dao',
      applicationVersion: '0.9.0',
      copyright: 'Dao · 私人自主助理',
      ...(appIcon && !appIcon.isEmpty() ? { iconPath: iconPngPath } : {}),
    })
  } catch { /* ignore */ }
}
const configPath = () => join(app.getPath('userData'), 'server-url.json')

function loadSavedConfig() {
  if (process.env.DAO_SERVER_URL) {
    const parsed = parseConnectInput(process.env.DAO_SERVER_URL)
    if (parsed.ok && parsed.origin) return { mode: 'direct', origin: parsed.origin, mesh: null }
  }
  try {
    if (!existsSync(configPath())) return { mode: null, origin: null, mesh: null }
    const raw = JSON.parse(readFileSync(configPath(), 'utf8'))
    if (raw?.mode === 'mesh' && raw?.mesh?.control && raw?.mesh?.target && Number(raw?.mesh?.port) > 0) {
      return {
        mode: 'mesh',
        origin: `http://127.0.0.1:${Number(raw.mesh.port)}`,
        mesh: {
          control: String(raw.mesh.control),
          target: String(raw.mesh.target),
          port: Number(raw.mesh.port),
        },
      }
    }
    const parsed = parseConnectInput(raw?.serverOrigin || raw?.meshOrigin || '')
    return parsed.ok && parsed.origin
      ? { mode: 'direct', origin: parsed.origin, mesh: null }
      : { mode: null, origin: null, mesh: null }
  } catch {
    return { mode: null, origin: null, mesh: null }
  }
}

function saveDirectOrigin(origin) {
  writeFileSync(configPath(), JSON.stringify({ mode: 'direct', serverOrigin: origin }, null, 2) + '\n', { mode: 0o600 })
}

function saveMeshConfig(meshCfg) {
  writeFileSync(configPath(), JSON.stringify({ mode: 'mesh', mesh: meshCfg }, null, 2) + '\n', { mode: 0o600 })
}

async function probeServer(origin, extraHeaders = {}) {
  try {
    const res = await fetch(`${origin}/api/health`, {
      headers: extraHeaders,
      signal: AbortSignal.timeout(6000),
      cache: 'no-store',
    })
    if (res.status === 502 && res.headers.get(mesh.ERROR_HEADER)) {
      const kind = res.headers.get(mesh.ERROR_HEADER)
      if (kind === 'removed') {
        return { ok: false, stage: 'removed', removed: true, error: '这台设备已从私网中被移除，请粘贴新的 dao://join 邀请链接重新接入。' }
      }
      return { ok: false, stage: 'mesh_unreachable', error: '私网隧道暂时无法连到 Dao 服务端，请确认服务器在线且网络通畅。' }
    }
    if (res.status === 401 || res.status === 403) {
      return { ok: false, stage: 'auth', error: `访问被拒绝（HTTP ${res.status}）：请确认当前设备已接入你的私网，且服务器地址正确。` }
    }
    if (!res.ok) {
      return { ok: false, stage: 'http', error: `服务器暂时无响应（HTTP ${res.status}），请确认 Dao 服务正在运行。` }
    }
    const data = await res.json()
    if (!data || data.service !== 'dao' || !data.ok) {
      return { ok: false, stage: 'not_dao', error: '这个地址似乎不是 Dao 服务，请核对后重试。' }
    }
    return { ok: true, stage: 'ok', health: data }
  } catch (err) {
    const classified = classifyProbeFailure(origin, err)
    return { ok: false, ...classified }
  }
}

function startDesktop() {
  const initial = loadSavedConfig()
  let savedOrigin = initial.mode === 'direct' ? initial.origin : null
  let savedMesh = initial.mode === 'mesh' ? initial.mesh : null
  let activeOrigin = initial.origin
  let meshNode = null
  let meshStarting = null
  let meshRestarting = null
  let meshWakeCheck = null
  let meshRecoveryTimer = null
  let meshRecoveryAttempt = 0
  const meshStuck = mesh.createStuckTracker()
  let suspended = false
  let joiningMesh = false
  let quitting = false
  let offlineInfo = null
  let setupWindow = null
  let appWindow = null
  let channelAbort = null
  let channelReconnectTimer = null
  let channelOnline = false
  let pairedOnline = false
  let killSwitchHotkeyRegistered = false
  let driverState = { installed: false, ready: false, detail: '尚未检测本机操作支持' }
  let offlineRetryTimer = null
  let offlineRetryAttempt = 0
  let offlineRetryPaused = false
  let connectingNow = false
  let networkWatchTimer = null

  function meshHeaders() {
    return meshNode ? { [mesh.HEADER]: meshNode.secret } : {}
  }

  function displayTargetLabel() {
    if (savedMesh) {
      let host = savedMesh.control
      try { host = new URL(savedMesh.control).host } catch { /* ignore */ }
      return `${mesh.serverDisplayName(savedMesh.target)} (${host})`
    }
    return savedOrigin || ''
  }

  function clearMeshRecovery() {
    if (meshRecoveryTimer) {
      clearTimeout(meshRecoveryTimer)
      meshRecoveryTimer = null
    }
  }

  async function resolveHelperEnv(controlUrl) {
    try {
      const resolved = await session.defaultSession.resolveProxy(controlUrl)
      return mesh.proxyEnvFromResolved(resolved, process.env)
    } catch {
      return process.env
    }
  }

  function scheduleMeshRecovery(why, { immediate = false } = {}) {
    if (!savedMesh || quitting || joiningMesh || suspended || meshNode || meshStarting || meshRestarting) return
    clearMeshRecovery()
    const delay = immediate ? 0 : mesh.recoveryBackoff(meshRecoveryAttempt)
    meshRecoveryAttempt += 1
    if (debugMode) console.log(`[mesh] scheduling recovery (${why}) in ${delay}ms (attempt ${meshRecoveryAttempt})`)
    meshRecoveryTimer = setTimeout(() => {
      meshRecoveryTimer = null
      void restartMesh(why, null)
    }, delay)
    meshRecoveryTimer.unref?.()
  }

  async function stopMeshAndWait() {
    const node = meshNode
    meshNode = null
    if (!node) return
    const child = node.child
    const exited = child && child.exitCode === null && child.signalCode === null
      ? new Promise(r => child.once('exit', r))
      : null
    try { node.stop() } catch { /* ignore */ }
    if (exited) await Promise.race([exited, new Promise(r => setTimeout(r, 4000))])
  }

  async function ensureMesh(cfg) {
    if (!cfg || quitting) return null
    if (meshNode && savedMesh && savedMesh.control === cfg.control && savedMesh.port === cfg.port) {
      return meshNode
    }
    if (meshStarting) return await meshStarting
    meshStarting = (async () => {
      try {
        await stopMeshAndWait()
        const bin = mesh.helperPath(__dirname)
        const free = await mesh.waitPortFree(cfg.port, 8000)
        if (quitting) return null
        let port = cfg.port
        if (!free) {
          port = await mesh.freePort(0)
          cfg = { ...cfg, port }
          savedMesh = cfg
          saveMeshConfig(cfg)
        }
        const state = mesh.stateDir(app.getPath('userData'), cfg.control)
        const env = await resolveHelperEnv(cfg.control)
        const node = await mesh.start({
          bin,
          control: cfg.control,
          target: cfg.target,
          state,
          port,
          env,
          log: line => { if (debugMode) console.log('[mesh]', line) },
        })
        if (quitting) {
          node.stop()
          return null
        }
        node.child.on('exit', () => {
          if (meshNode === node) {
            meshNode = null
            // Unexpected helper exit (not intentional stopMeshAndWait): auto-revive with backoff.
            if (!quitting && !joiningMesh && savedMesh) {
              scheduleMeshRecovery('helper-exit', { immediate: false })
            }
          }
        })
        const prevOrigin = activeOrigin
        meshNode = node
        activeOrigin = `http://${node.listen}`
        meshRecoveryAttempt = 0
        clearMeshRecovery()
        meshStuck.noteRestart()
        if (appWindow && !appWindow.isDestroyed() && prevOrigin && prevOrigin !== activeOrigin) {
          void appWindow.loadURL(activeOrigin).catch(() => {})
        }
        return node
      } finally {
        meshStarting = null
      }
    })()
    return await meshStarting
  }

  async function restartMesh(why, expectNode = meshNode) {
    if (!savedMesh || quitting || joiningMesh || meshRestarting) return
    if (expectNode !== null && meshNode !== expectNode) return
    let needsRetry = false
    meshRestarting = (async () => {
      try {
        clearMeshRecovery()
        meshStuck.noteRestart()
        if (debugMode) console.log(`[mesh] restarting helper (${why})`)
        await stopMeshAndWait()
        await session.defaultSession.closeAllConnections().catch(() => {})
        const node = await ensureMesh(savedMesh)
        if (!node || quitting) return
        await session.defaultSession.closeAllConnections().catch(() => {})
        if (appWindow && !appWindow.isDestroyed()) {
          startDeviceChannel(0)
        } else if (setupWindow && !setupWindow.isDestroyed() && offlineInfo && !offlineRetryPaused) {
          void retryOfflineNow(why)
        }
      } catch (err) {
        if (debugMode) console.log(`[mesh] restart failed (${why}):`, err?.message || err)
        if (err?.removed) {
          clearMeshRecovery()
          offlineRetryPaused = true
          stopOfflineRetry()
          openOnboarding({ origin: displayTargetLabel(), reason: err.message, mode: 'mesh', removed: true })
        } else {
          needsRetry = true
        }
      } finally {
        meshRestarting = null
      }
    })()
    await meshRestarting
    if (needsRetry && savedMesh && !meshNode && !quitting && !joiningMesh) {
      scheduleMeshRecovery(`${why}-retry`, { immediate: false })
    }
  }

  function recoverMesh(why = 'wake') {
    if (!savedMesh || meshWakeCheck || meshRestarting || joiningMesh || quitting) return
    const node = meshNode
    const origin = node ? `http://${node.listen}` : null
    meshWakeCheck = (async () => {
      try {
        const verdict = await mesh.afterWake({
          online: () => net.isOnline(),
          probe: async () => {
            if (!node || meshNode !== node || !origin) return false
            const res = await fetch(`${origin}/api/health`, {
              headers: { [mesh.HEADER]: node.secret },
              cache: 'no-store',
              signal: AbortSignal.timeout(4000),
            })
            return mesh.probeAnswered(res)
          },
          probes: node ? 2 : 1,
          gapMs: node ? 1000 : 0,
        })
        if (quitting || joiningMesh) return
        if (verdict === 'restart') {
          if (node) {
            if (meshNode === node) await restartMesh(why, node)
          } else if (!meshNode) {
            await restartMesh(why, null)
          }
        } else if (verdict === 'offline' && !meshNode) {
          scheduleMeshRecovery(`${why}-offline`, { immediate: false })
        }
      } catch { /* ignore */ } finally {
        meshWakeCheck = null
      }
    })()
  }

  function stopOfflineRetry() {
    if (offlineRetryTimer) {
      clearTimeout(offlineRetryTimer)
      offlineRetryTimer = null
    }
  }

  function pushOfflineState() {
    if (setupWindow && !setupWindow.isDestroyed() && offlineInfo) {
      try { setupWindow.webContents.send('dao:offline-state', offlineInfo) } catch { /* ignore */ }
    }
  }

  function scheduleOfflineRetry(origin, reason) {
    stopOfflineRetry()
    if (!origin || offlineRetryPaused) {
      offlineInfo = { origin, reason, attempt: offlineRetryAttempt, nextRetryAt: null, retrying: false, paused: offlineRetryPaused }
      pushOfflineState()
      return
    }
    const wait = reconnectBackoff(offlineRetryAttempt)
    offlineRetryAttempt += 1
    offlineInfo = {
      origin,
      reason,
      attempt: offlineRetryAttempt,
      nextRetryAt: Date.now() + wait,
      retrying: false,
      paused: false,
    }
    pushOfflineState()
    offlineRetryTimer = setTimeout(() => {
      offlineRetryTimer = null
      void retryOfflineNow('timer')
    }, wait)
  }

  async function retryOfflineNow(why = 'manual') {
    if (connectingNow || joiningMesh || (why !== 'manual' && offlineRetryPaused)) {
      return { ok: false, error: '当前未等待重连' }
    }
    if (why === 'manual' || why === 'wake' || why === 'network') {
      offlineRetryPaused = false
      offlineRetryAttempt = Math.min(offlineRetryAttempt, 1)
    }
    stopOfflineRetry()
    if (offlineInfo) {
      offlineInfo = { ...offlineInfo, nextRetryAt: null, retrying: true, paused: false }
      pushOfflineState()
    }
    if (savedMesh && (!offlineInfo?.mode || offlineInfo.mode === 'mesh')) {
      return await openMeshServer(savedMesh, null, { fromAutoRetry: why !== 'manual' })
    }
    const target = offlineInfo?.origin || savedOrigin
    if (!target) return { ok: false, error: '尚未配置服务器地址' }
    return await openServer(target, null, { fromAutoRetry: why !== 'manual' })
  }

  function syncKillSwitchHotkey(granted) {
    try { globalShortcut.unregister('CommandOrControl+Shift+K') } catch { /* ignore */ }
    killSwitchHotkeyRegistered = false
    if (granted) {
      try {
        killSwitchHotkeyRegistered = Boolean(
          globalShortcut.register('CommandOrControl+Shift+K', () => {
            computerGuard.revoke('global-hotkey-kill-switch')
          }),
        )
      } catch {
        killSwitchHotkeyRegistered = false
      }
    }
  }

  const computerGuard = createComputerGuard({
    onChange(st) {
      syncKillSwitchHotkey(st.granted)
      rebuildMenu()
      void syncGuardStatus(st)
      if (st.granted && !channelOnline) startDeviceChannel()
    },
  })

  async function refreshDriverProbe() {
    try {
      driverState = await computerGuard.probeDriver()
    } catch {
      driverState = { installed: false, ready: false, detail: '驱动探测失败' }
    }
    rebuildMenu()
    if (channelOnline) void syncGuardStatus(computerGuard.status())
    return driverState
  }

  async function getSessionCookieHeader(origin) {
    if (!origin) return ''
    try {
      // Server issues dao_session with Path=/api; query ${origin}/api so Electron's cookie store matches it!
      const cookies = await session.defaultSession.cookies.get({ url: `${origin}/api`, name: 'dao_session' })
      if (!cookies.length) return ''
      return `dao_session=${cookies[0].value}`
    } catch {
      return ''
    }
  }

  async function syncGuardStatus(st, targetOrigin = activeOrigin) {
    if (!targetOrigin) return
    const cookie = await getSessionCookieHeader(targetOrigin)
    // Drop stale async sync if user switched servers while reading cookie!
    if (!cookie || activeOrigin !== targetOrigin) return
    try {
      await fetch(`${targetOrigin}/api/device/status`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Dao-Client': 'desktop',
          'Idempotency-Key': randomUUID(),
          Cookie: cookie,
          ...meshHeaders(),
        },
        body: JSON.stringify({
          granted: st.granted,
          expiresAt: st.expiresAt,
          platform: process.platform,
          driverReady: !!driverState.ready,
          driverDetail: driverState.detail || null,
        }),
        signal: AbortSignal.timeout(5000),
      })
    } catch { /* ignore when offline */ }
  }

  function stopDeviceChannel() {
    if (channelReconnectTimer) {
      clearTimeout(channelReconnectTimer)
      channelReconnectTimer = null
    }
    if (channelAbort) {
      channelAbort.abort()
      channelAbort = null
    }
    if (channelOnline) {
      channelOnline = false
      rebuildMenu()
    }
  }

  function showDesktopNotification(payload) {
    if (!Notification.isSupported()) return
    try {
      const n = new Notification({
        title: String(payload?.title || 'Dao 通知'),
        body: String(payload?.body || ''),
      })
      n.on('click', () => {
        if (appWindow && !appWindow.isDestroyed()) {
          if (appWindow.isMinimized()) appWindow.restore()
          appWindow.show()
          appWindow.focus()
        }
      })
      n.show()
    } catch { /* ignore OS notification error */ }
  }

  function startDeviceChannel(attempt = 0) {
    if (channelReconnectTimer) {
      clearTimeout(channelReconnectTimer)
      channelReconnectTimer = null
    }
    if (channelAbort) {
      channelAbort.abort()
      channelAbort = null
    }
    if (!activeOrigin) return
    const controller = new AbortController()
    channelAbort = controller
    const origin = activeOrigin

    const scheduleReconnect = (nextAttempt) => {
      if (controller.signal.aborted || activeOrigin !== origin) return
      const delay = Math.min(15_000, 2000 * Math.pow(1.6, Math.min(nextAttempt, 4)))
      channelReconnectTimer = setTimeout(() => {
        channelReconnectTimer = null
        if (!controller.signal.aborted && activeOrigin === origin) startDeviceChannel(nextAttempt + 1)
      }, delay)
    }

    ;(async () => {
      if (savedMesh && !meshNode && !quitting && !joiningMesh) {
        scheduleMeshRecovery('channel-missing-helper', { immediate: net.isOnline() })
      }
      const cookie = await getSessionCookieHeader(origin)
      pairedOnline = Boolean(cookie)
      if (!cookie || controller.signal.aborted) {
        channelOnline = false
        rebuildMenu()
        // Re-check periodically in case user just completed pairing inside appWindow.
        scheduleReconnect(Math.min(attempt + 1, 3))
        return
      }
      try {
        const res = await fetch(`${origin}/api/device/channel?platform=${encodeURIComponent(process.platform)}`, {
          headers: { Cookie: cookie, Accept: 'text/event-stream', ...meshHeaders() },
          signal: controller.signal,
        })
        const proxyErr = res.status === 502 ? res.headers.get(mesh.ERROR_HEADER) : null
        if (proxyErr === 'removed') {
          channelOnline = false
          rebuildMenu()
          clearMeshRecovery()
          offlineRetryPaused = true
          stopOfflineRetry()
          openOnboarding({
            origin: displayTargetLabel(),
            reason: '这台设备已从私网中被移除，请粘贴新的 dao://join 邀请链接重新接入。',
            mode: 'mesh',
            removed: true,
          })
          return
        }
        if (proxyErr) {
          channelOnline = false
          rebuildMenu()
          if (savedMesh && meshNode && net.isOnline() && meshStuck.noteUnreachable()) {
            void restartMesh('stuck', meshNode)
          }
          scheduleReconnect(attempt)
          return
        }
        meshStuck.noteHealthy()
        if (res.status === 401 || res.status === 403) {
          pairedOnline = false
          channelOnline = false
          if (computerGuard.isGranted()) computerGuard.revoke('session-unauthorized')
          rebuildMenu()
          scheduleReconnect(3)
          return
        }
        if (!res.ok || !res.body) {
          channelOnline = false
          rebuildMenu()
          scheduleReconnect(attempt)
          return
        }
        channelOnline = true
        rebuildMenu()
        await syncGuardStatus(computerGuard.status())
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
        // Execute computer commands sequentially on a background promise chain so the SSE reader loop
        // NEVER blocks and can immediately process `computer.revoke` to kill an in-flight cua-driver child!
        let cmdQueue = Promise.resolve()
        // Server heartbeats every 20s; abort half-open pre-sleep TCP streams after 55s of total silence.
        let readWatchdog = null
        const resetReadWatchdog = () => {
          if (readWatchdog) clearTimeout(readWatchdog)
          readWatchdog = setTimeout(() => controller.abort(), 55_000)
        }
        resetReadWatchdog()
        try {
          while (!controller.signal.aborted) {
            const { done, value } = await reader.read()
            if (done) break
            resetReadWatchdog()
            buf += decoder.decode(value, { stream: true })
            const frames = buf.split('\n\n')
            buf = frames.pop() || ''
            for (const frame of frames) {
              let evType = 'message'
              let dataStr = ''
              for (const line of frame.split('\n')) {
                if (line.startsWith('event:')) evType = line.slice(6).trim()
                else if (line.startsWith('data:')) dataStr += line.slice(5).trim()
              }
              if (evType === 'notification' && dataStr) {
                try { showDesktopNotification(JSON.parse(dataStr)) } catch { /* ignore */ }
                continue
              }
              if (evType === 'computer.revoke') {
                computerGuard.revoke('remote-kill-switch')
                continue
              }
              if (evType === 'computer.command' && dataStr) {
                let cmd
                try { cmd = JSON.parse(dataStr) } catch { continue }
                cmdQueue = cmdQueue.then(async () => {
                  if (controller.signal.aborted || activeOrigin !== origin) return
                  let payload
                  try {
                    payload = await computerGuard.execute(cmd.tool, cmd.args)
                  } catch (err) {
                    payload = { ok: false, error: err instanceof Error ? err.message : String(err) }
                  }
                  if (controller.signal.aborted || activeOrigin !== origin) return
                  await fetch(`${origin}/api/device/results/${encodeURIComponent(cmd.commandId)}`, {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      'X-Dao-Client': 'desktop',
                      'Idempotency-Key': randomUUID(),
                      Cookie: cookie,
                      ...meshHeaders(),
                    },
                    body: JSON.stringify(payload),
                    signal: AbortSignal.timeout(10_000),
                  }).catch(() => {})
                })
              }
            }
          }
        } finally {
          if (readWatchdog) clearTimeout(readWatchdog)
        }
        channelOnline = false
        rebuildMenu()
        scheduleReconnect(0)
      } catch {
        channelOnline = false
        rebuildMenu()
        if (!controller.signal.aborted && savedMesh && !quitting && !joiningMesh) {
          if (!meshNode) {
            scheduleMeshRecovery('channel-refused', { immediate: false })
          } else if (net.isOnline() && meshStuck.noteUnreachable()) {
            void restartMesh('channel-stuck', meshNode)
          }
        }
        scheduleReconnect(attempt)
      }
    })()
  }

  async function confirmAndGrantLocal(minutes) {
    if (!activeOrigin) {
      await dialog.showMessageBox({ message: '请先连接并登录你的 Dao 服务', buttons: ['确定'] })
      return
    }
    const probe = await refreshDriverProbe()
    if (!probe.installed) {
      await dialog.showMessageBox(appWindow || setupWindow || undefined, {
        type: 'error',
        title: '尚未安装桌面操作组件',
        message: '本机还未安装桌面操作组件，暂时无法授权',
        detail: `${probe.detail}\n\n请先安装桌面操作组件（cua-driver），然后点击「重新检测本机能力」再开启授权。`,
        buttons: ['知道了'],
      })
      return
    }
    if (process.platform === 'darwin' && (probe.accessibility === false || probe.screenRecording === false)) {
      await dialog.showMessageBox(appWindow || setupWindow || undefined, {
        type: 'warning',
        title: '需要开启系统权限',
        message: '请先授予辅助功能与屏幕录制权限',
        detail: `${probe.detail}\n\n请前往「系统设置 → 隐私与安全性 → 辅助功能 / 屏幕录制」勾选授权后再试。`,
        buttons: ['知道了'],
      })
      return
    }
    const warnLine = !probe.ready ? `\n\n注意：${probe.detail}` : ''
    const { response } = await dialog.showMessageBox(appWindow || setupWindow || undefined, {
      type: 'warning',
      title: '授权 Dao 操作这台电脑',
      message: `确认允许 Dao 协助操作这台电脑（${minutes} 分钟）？`,
      detail: `授权期间，Dao 可以帮你查看和操作当前电脑窗口。到期后会自动失效，你随时可按快捷键 Cmd/Ctrl+Shift+K 或从菜单中一键紧急停止。云端无法自行开启此权限。${warnLine}`,
      buttons: ['取消', `确认允许 ${minutes} 分钟`],
      defaultId: 0,
      cancelId: 0,
    })
    if (response === 1) {
      computerGuard.grant(minutes * 60 * 1000)
      if (!channelOnline) startDeviceChannel()
    }
  }

  // Register strict request isolation once on the default session for both onboarding and remote app windows.
  // Allow sanitized clipboard write & same-origin notifications; deny all other permissions.
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write' || permission === 'notifications')
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'clipboard-sanitized-write' || permission === 'notifications'))
  // Allow explicit task deliverable downloads strictly from same-origin /api/artifacts/<uuid>/download; block all other downloads.
  session.defaultSession.on('will-download', (event, item) => {
    if (!isAllowedDownloadUrl(item?.getURL?.(), activeOrigin)) {
      event.preventDefault()
    }
  })
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    if (setupWindow && !setupWindow.isDestroyed() && details.webContentsId === setupWindow.webContents.id) {
      return done({ cancel: !canInvokeSetupIpc(details.url, onboardingFileUrl) && !details.url.startsWith('data:') })
    }
    if (appWindow && !appWindow.isDestroyed() && details.webContentsId === appWindow.webContents.id) {
      return done({ cancel: !isAllowedAppRequestUrl(details.url, activeOrigin) })
    }
    done({ cancel: true })
  })
  // Attach per-start loopback proxy secret STRICTLY on requests targeting the active built-in mesh proxy.
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: ['http://127.0.0.1/*', 'ws://127.0.0.1/*'] }, (details, cb) => {
    cb({ requestHeaders: mesh.withSecret(details.requestHeaders, details.url, activeOrigin, meshNode?.secret) })
  })

  function rebuildMenu() {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{
        label: 'Dao',
        submenu: [
          { label: '关于 Dao', role: 'about' },
          { type: 'separator' },
          { label: '隐藏 Dao', role: 'hide' },
          { label: '隐藏其他', role: 'hideOthers' },
          { label: '全部显示', role: 'unhide' },
          { type: 'separator' },
          { label: '退出 Dao', role: 'quit' },
        ],
      }] : []),
      {
        label: '连接',
        submenu: [
          ...(savedMesh
            ? [{ label: `连接私网服务 (${displayTargetLabel()})`, click: () => void openMeshServer(savedMesh) }]
            : savedOrigin
              ? [{ label: `连接上次的服务器 (${savedOrigin})`, click: () => void openServer(savedOrigin) }]
              : []),
          { label: '部署引导 / 切换服务器…', click: () => openOnboarding(null) },
          { type: 'separator' },
          {
            label: '重新连接',
            accelerator: 'CmdOrCtrl+R',
            click: () => {
              if (appWindow && !appWindow.isDestroyed() && activeOrigin) {
                void reloadAppInPlace()
              } else if (offlineInfo?.origin || savedMesh || activeOrigin) {
                void retryOfflineNow('manual')
              } else {
                openOnboarding(null)
              }
            },
          },
          ...(debugMode ? [{ label: `连接本机服务 (${devOrigin})`, click: () => void openServer(devOrigin) }] : []),
          { type: 'separator' },
          { role: 'quit', label: '退出 Dao' },
        ],
      },
      {
        label: '电脑操作',
        submenu: [
          {
            label: `1. 登录状态：${pairedOnline ? '已登录' : '未登录（请先在窗口内完成配对）'}`,
            enabled: false,
          },
          {
            label: `2. 实时通知：${channelOnline ? '已连接' : '未连接'}`,
            enabled: false,
          },
          {
            label: computerGuard.isGranted()
              ? `3. 操作授权：已开启，至 ${new Date(computerGuard.status().expiresAt).toLocaleTimeString('zh-CN')} 自动关闭`
              : '3. 操作授权：已关闭（默认安全，云端无法远程开启）',
            enabled: false,
          },
          {
            label: `4. 本机支持：${driverState.ready ? '已就绪' : '未就绪'}${driverState.detail ? ` · ${driverState.detail}` : ''}`,
            enabled: false,
          },
          { type: 'separator' },
          { label: '重新检测本机能力', click: () => void refreshDriverProbe() },
          { label: '允许操作电脑（30 分钟）…', click: () => void confirmAndGrantLocal(30) },
          { label: '允许操作电脑（2 小时）…', click: () => void confirmAndGrantLocal(120) },
          { type: 'separator' },
          {
            label: computerGuard.isGranted() && !killSwitchHotkeyRegistered
              ? '紧急停止操作（快捷键被占用，请点此停止）'
              : '紧急停止操作（立即撤销授权）',
            accelerator: 'CmdOrCtrl+Shift+K',
            enabled: computerGuard.isGranted(),
            click: () => computerGuard.revoke('menu-kill-switch'),
          },
        ],
      },
      { role: 'editMenu' },
      ...(debugMode ? [{ label: '调试', submenu: [{ role: 'toggleDevTools', label: '开发者工具' }, { role: 'forceReload', label: '强制刷新' }] }] : []),
      { role: 'windowMenu' },
    ]))
  }

  async function reloadAppInPlace() {
    if (!appWindow || appWindow.isDestroyed() || !activeOrigin) return
    suspended = false
    if (savedMesh && !meshNode) {
      clearMeshRecovery()
      meshRecoveryAttempt = 0
      try { await ensureMesh(savedMesh) } catch { /* fall through */ }
    }
    const probe = await probeServer(activeOrigin, meshHeaders())
    if (probe.ok) {
      await session.defaultSession.closeAllConnections().catch(() => {})
      try {
        appWindow.webContents.reloadIgnoringCache()
      } catch { /* ignore */ }
      startDeviceChannel(0)
      return
    }
    if (probe.removed) {
      openOnboarding({ origin: displayTargetLabel(), reason: probe.error, mode: 'mesh', removed: true })
      offlineRetryPaused = true
      stopOfflineRetry()
      return
    }
    if (savedMesh && probe.stage === 'mesh_unreachable') {
      void restartMesh('manual-reload')
    }
    // Keep the chat window open while transiently offline (the web client retries every 3s automatically)
    // instead of tearing down the conversation on a brief sleep/Wi-Fi hiccup.
    if (!channelOnline) startDeviceChannel(0)
  }

  function openOnboarding(offline = null) {
    if (computerGuard.isGranted()) computerGuard.revoke('server-switched')
    stopDeviceChannel()
    stopOfflineRetry()
    offlineRetryPaused = !offline
    if (!offline) {
      offlineRetryAttempt = 0
      offlineInfo = null
    }
    if (appWindow && !appWindow.isDestroyed()) {
      appWindow.close()
      appWindow = null
    }
    if (setupWindow && !setupWindow.isDestroyed()) {
      if (offline) {
        scheduleOfflineRetry(offline.origin, offline.reason)
      } else {
        setupWindow.focus()
        void setupWindow.loadURL(onboardingFileUrl)
      }
      return
    }
    if (offline) {
      offlineInfo = { origin: offline.origin, reason: offline.reason, attempt: offlineRetryAttempt, nextRetryAt: null, retrying: false, paused: false }
    }
    setupWindow = new BrowserWindow({
      width: 880,
      height: 760,
      minWidth: 640,
      minHeight: 560,
      title: 'Dao — 云服务引导',
      backgroundColor: '#faf7f0',
      ...(appIcon && !appIcon.isEmpty() ? { icon: appIcon } : {}),
      ...macTitleBarOpts,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: join(__dirname, 'config-preload.cjs'),
      },
    })
    const wc = setupWindow.webContents
    wc.on('will-navigate', event => event.preventDefault())
    wc.setWindowOpenHandler(() => ({ action: 'deny' }))
    setupWindow.on('closed', () => {
      stopOfflineRetry()
      setupWindow = null
    })
    void setupWindow.loadURL(onboardingFileUrl).then(() => {
      if (offline) scheduleOfflineRetry(offline.origin, offline.reason)
    })
  }

  async function loadAppWindow(origin, pairCode = null, displayLabel = origin) {
    if (setupWindow && !setupWindow.isDestroyed()) {
      setupWindow.close()
      setupWindow = null
    }
    if (!appWindow || appWindow.isDestroyed()) {
      // Remote Dao server window carries ZERO preload script for strict isolation.
      appWindow = new BrowserWindow({
        width: 1040,
        height: 780,
        minWidth: 420,
        minHeight: 480,
        title: 'Dao',
        backgroundColor: '#faf7f0',
        ...(appIcon && !appIcon.isEmpty() ? { icon: appIcon } : {}),
        ...macTitleBarOpts,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      })
      const wc = appWindow.webContents
      if (process.platform === 'darwin') {
        wc.on('did-finish-load', () => {
          void wc.insertCSS(`
            @media (min-width: 641px) {
              .rail { width: 89px !important; padding-top: 48px !important; -webkit-app-region: drag; }
            }
            @media (max-width: 640px) {
              .stage-header { padding-left: 88px !important; }
            }
            .rail button, .stage-header button, header button { -webkit-app-region: no-drag; }
            .stage-header { height: 48px; -webkit-app-region: drag; }
            header { padding-top: 38px !important; -webkit-app-region: drag; }
          `).catch(() => {})
        })
      }
      wc.on('will-navigate', event => event.preventDefault())
      wc.on('will-redirect', event => event.preventDefault())
      wc.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) {
          dialog.showMessageBox(appWindow, {
            message: '外部链接',
            detail: url,
            buttons: ['在浏览器中打开', '复制地址', '取消'],
            defaultId: 0,
            cancelId: 2,
          }).then(({ response }) => {
            if (response === 0) void shell.openExternal(url)
            else if (response === 1) clipboard.writeText(url)
          })
        }
        return { action: 'deny' }
      })
      appWindow.on('closed', () => { appWindow = null })
    }
    // Pass one-time pairing code via URL fragment (#pair=...) so it never hits HTTP GET logs.
    const targetUrl = pairCode ? `${origin}/#pair=${encodeURIComponent(pairCode)}` : origin
    try {
      await appWindow.loadURL(targetUrl)
    } catch {
      // Stale Chromium connection pool after server restart or OS sleep (Dreamshift #1422): flush and retry once.
      await session.defaultSession.closeAllConnections().catch(() => {})
      try {
        await appWindow.loadURL(targetUrl)
      } catch {
        const reason = `加载 ${displayLabel} 失败，请检查网络连接或服务状态。`
        openOnboarding({ origin: displayLabel, reason, mode: savedMesh ? 'mesh' : 'direct' })
        return { ok: false, error: reason }
      }
    }
    void refreshDriverProbe()
    startDeviceChannel(0)
    return { ok: true }
  }

  async function openServer(origin, pairCode = null, opts = {}) {
    if (connectingNow) return { ok: false, error: '正在连接中…' }
    connectingNow = true
    stopOfflineRetry()
    try {
      if (savedMesh || (activeOrigin && activeOrigin !== origin)) {
        if (computerGuard.isGranted()) computerGuard.revoke('server-switched')
        stopDeviceChannel()
        clearMeshRecovery()
        await stopMeshAndWait()
      }
      savedMesh = null
      activeOrigin = origin
      const probe = await probeServer(origin)
      if (!probe.ok) {
        if (!opts.fromAutoRetry) offlineRetryAttempt = 0
        openOnboarding({ origin, reason: probe.error, mode: 'direct' })
        return probe
      }
      offlineRetryAttempt = 0
      offlineRetryPaused = false
      offlineInfo = null
      savedOrigin = origin
      saveDirectOrigin(origin)
      rebuildMenu()
      return await loadAppWindow(origin, pairCode, origin)
    } finally {
      connectingNow = false
    }
  }

  async function openMeshServer(meshCfg, pairCode = null, opts = {}) {
    if (connectingNow) return { ok: false, error: '正在连接私网…' }
    connectingNow = true
    stopOfflineRetry()
    try {
      const label = `${mesh.serverDisplayName(meshCfg.target)} (${new URL(meshCfg.control).host})`
      let node
      try {
        node = await ensureMesh(meshCfg)
      } catch (err) {
        const reason = err instanceof Error ? err.message : '无法启动内置私网组件'
        if (err?.removed) {
          openOnboarding({ origin: label, reason, mode: 'mesh', removed: true })
          offlineRetryPaused = true
          stopOfflineRetry()
        } else {
          if (!opts.fromAutoRetry) offlineRetryAttempt = 0
          openOnboarding({ origin: label, reason, mode: 'mesh' })
        }
        return { ok: false, error: reason }
      }
      if (!node) return { ok: false, error: '私网服务已停止' }
      const origin = `http://${node.listen}`
      activeOrigin = origin
      const probe = await probeServer(origin, meshHeaders())
      if (!probe.ok) {
        if (probe.removed) {
          openOnboarding({ origin: label, reason: probe.error, mode: 'mesh', removed: true })
          offlineRetryPaused = true
          stopOfflineRetry()
        } else {
          if (!opts.fromAutoRetry) offlineRetryAttempt = 0
          openOnboarding({ origin: label, reason: probe.error, mode: 'mesh' })
        }
        return probe
      }
      offlineRetryAttempt = 0
      offlineRetryPaused = false
      offlineInfo = null
      savedOrigin = null
      savedMesh = { ...meshCfg, port: Number(node.listen.split(':')[1]) }
      saveMeshConfig(savedMesh)
      rebuildMenu()
      return await loadAppWindow(origin, pairCode, label)
    } finally {
      connectingNow = false
    }
  }

  async function joinMeshServer(parsedJoin) {
    if (joiningMesh) return { ok: false, error: '正在加入私网中，请稍候…' }
    const bin = mesh.helperPath(__dirname)
    if (!bin) {
      return { ok: false, error: '当前客户端缺少内置私网组件（dao-net），请先运行 scripts/build-mesh-helper.sh 编译。' }
    }
    joiningMesh = true
    stopOfflineRetry()
    clearMeshRecovery()
    const state = mesh.stateDir(app.getPath('userData'), parsedJoin.control)
    const fresh = mesh.freshJoinDir(state)
    let tempNode = null
    try {
      const sameControl = Boolean(savedMesh && savedMesh.control === parsedJoin.control)
      const preferredPort = sameControl ? savedMesh.port : 0
      const tempPort = await mesh.freePort(0)
      const env = await resolveHelperEnv(parsedJoin.control)
      tempNode = await mesh.start({
        bin,
        control: parsedJoin.control,
        target: parsedJoin.target,
        state: fresh,
        port: tempPort,
        key: parsedJoin.key,
        env,
        log: line => { if (debugMode) console.log('[mesh-join]', line) },
      })
      const probe = await probeServer(`http://${tempNode.listen}`, { [mesh.HEADER]: tempNode.secret })
      if (!probe.ok) {
        throw new Error(probe.error || '已加入私网，但无法连接到 Dao 服务端。')
      }
      // Stage succeeded: stop temporary node, cleanly retire old node (best-effort), and atomically swap state.
      const tempChild = tempNode.child
      const tempEnded = tempChild && tempChild.exitCode === null ? new Promise(r => tempChild.once('exit', r)) : null
      tempNode.stop()
      tempNode = null
      if (tempEnded) await Promise.race([tempEnded, new Promise(r => setTimeout(r, 4000))])

      if (computerGuard.isGranted()) computerGuard.revoke('server-switched')
      stopDeviceChannel()
      await stopMeshAndWait()
      if (mesh.hasNode(state)) {
        await mesh.logout({ bin, control: parsedJoin.control, state, env })
      }
      mesh.replaceState(state)

      const finalPort = await mesh.freePort(preferredPort || mesh.randomPort())
      const nextMesh = { control: parsedJoin.control, target: parsedJoin.target, port: finalPort }
      savedMesh = nextMesh
      savedOrigin = null
      saveMeshConfig(nextMesh)
      joiningMesh = false
      return await openMeshServer(nextMesh, parsedJoin.code)
    } catch (err) {
      if (tempNode) {
        try { tempNode.stop() } catch { /* ignore */ }
      }
      setTimeout(() => { try { mesh.removeDir(fresh) } catch { /* ignore */ } }, 2000).unref?.()
      joiningMesh = false
      return { ok: false, error: err instanceof Error ? err.message : '加入私网失败' }
    }
  }

  function handleSystemWakeOrNetwork(why) {
    suspended = false
    // Drop half-open pre-sleep sockets so Chromium & Node fetch immediately establish clean TCP streams.
    void session.defaultSession.closeAllConnections().catch(() => {})
    if (savedMesh) {
      if (setupWindow && !setupWindow.isDestroyed() && offlineInfo && !offlineRetryPaused) {
        void retryOfflineNow(why)
      } else {
        // Recover BOTH stuck live helpers AND helpers that died/failed during a brief DarkWake.
        meshRecoveryAttempt = 0
        recoverMesh(why)
      }
    } else if (setupWindow && !setupWindow.isDestroyed() && offlineInfo?.origin && !offlineRetryPaused) {
      void retryOfflineNow(why)
      return
    }
    if (appWindow && !appWindow.isDestroyed() && activeOrigin) {
      startDeviceChannel(0)
    }
  }

  function watchNetwork() {
    let wasOnline = net.isOnline()
    let lastSig = networkSignature(os.networkInterfaces())
    networkWatchTimer = setInterval(() => {
      const online = net.isOnline()
      const sig = networkSignature(os.networkInterfaces())
      const changed = online && (!wasOnline || (sig && sig !== lastSig))
      wasOnline = online
      if (sig) lastSig = sig
      if (changed) {
        handleSystemWakeOrNetwork('network')
      }
    }, 2000)
    networkWatchTimer.unref?.()
  }

  function assertOwnSetup(event) {
    const senderUrl = event.senderFrame?.url || ''
    if (!canInvokeSetupIpc(senderUrl, onboardingFileUrl)) {
      throw new Error('Unauthorized setup IPC call')
    }
  }

  ipcMain.handle('dao:setup-state', event => {
    assertOwnSetup(event)
    return {
      providers: CLOUD_PROVIDERS,
      savedOrigin: savedMesh ? displayTargetLabel() : savedOrigin,
      savedMode: savedMesh ? 'mesh' : (savedOrigin ? 'direct' : null),
      meshHelperReady: Boolean(mesh.helperPath(__dirname)),
      devOrigin,
      debugMode,
      offline: offlineInfo,
    }
  })

  ipcMain.handle('dao:probe-and-connect', async (event, rawInput) => {
    assertOwnSetup(event)
    const parsed = parseConnectInput(rawInput)
    if (!parsed.ok) return parsed
    if (parsed.mode === 'mesh') {
      return await joinMeshServer(parsed)
    }
    return await openServer(parsed.origin, parsed.code)
  })

  ipcMain.handle('dao:retry-saved', async event => {
    assertOwnSetup(event)
    if (!savedMesh && !offlineInfo?.origin && !savedOrigin) return { ok: false, error: '尚未配置服务器地址' }
    return await retryOfflineNow('manual')
  })

  ipcMain.handle('dao:retry-paused', (event, paused) => {
    assertOwnSetup(event)
    offlineRetryPaused = Boolean(paused)
    if (offlineRetryPaused) {
      stopOfflineRetry()
      if (offlineInfo) {
        offlineInfo = { ...offlineInfo, nextRetryAt: null, paused: true }
        pushOfflineState()
      }
    } else if (offlineInfo?.origin) {
      scheduleOfflineRetry(offlineInfo.origin, offlineInfo.reason)
    }
    return { ok: true }
  })

  ipcMain.handle('dao:copy-text', (event, text) => {
    assertOwnSetup(event)
    if (typeof text === 'string') clipboard.writeText(text)
    return { ok: true }
  })

  ipcMain.handle('dao:build-command', (event, mode, domain) => {
    assertOwnSetup(event)
    return buildInstallCommand(mode, domain)
  })

  ipcMain.handle('dao:build-prompt', (event, providerName, mode) => {
    assertOwnSetup(event)
    return buildAgentDeployPrompt(providerName, mode)
  })

  powerMonitor.on('suspend', () => {
    suspended = true
    clearMeshRecovery()
  })
  powerMonitor.on('resume', () => handleSystemWakeOrNetwork('wake'))
  powerMonitor.on('unlock-screen', () => handleSystemWakeOrNetwork('wake'))
  watchNetwork()

  app.on('before-quit', () => {
    quitting = true
    stopOfflineRetry()
    clearMeshRecovery()
    if (networkWatchTimer) clearInterval(networkWatchTimer)
    syncKillSwitchHotkey(false)
    if (computerGuard.isGranted()) computerGuard.revoke('app-quit')
    stopDeviceChannel()
    if (meshNode) {
      try { meshNode.stop() } catch { /* ignore */ }
      meshNode = null
    }
  })

  if (process.platform === 'darwin' && appIcon && !appIcon.isEmpty()) {
    try { app.dock?.setIcon(appIcon) } catch { /* ignore */ }
  }
  rebuildMenu()
  if (savedMesh) {
    void openMeshServer(savedMesh)
  } else if (savedOrigin) {
    void openServer(savedOrigin)
  } else {
    openOnboarding(null)
  }
}

app.whenReady().then(startDesktop)
app.on('window-all-closed', () => app.quit())
