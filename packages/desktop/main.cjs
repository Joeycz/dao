const { app, BrowserWindow, Menu, Notification, dialog, clipboard, globalShortcut, ipcMain, session } = require('electron')
const { randomUUID } = require('node:crypto')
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
} = require('./connect.cjs')
const { createComputerGuard } = require('./computer-guard.cjs')

const devPort = Number(process.env.DAO_PORT || 5370)
const devOrigin = new URL(`http://127.0.0.1:${devPort}`).origin
const debugMode = process.env.DAO_DEBUG === '1' || process.env.DAO_DEBUG === 'true'
const onboardingFileUrl = pathToFileURL(join(__dirname, 'onboarding.html')).href
const configPath = () => join(app.getPath('userData'), 'server-url.json')

function loadSavedOrigin() {
  if (process.env.DAO_SERVER_URL) {
    const parsed = parseConnectInput(process.env.DAO_SERVER_URL)
    if (parsed.ok) return parsed.origin
  }
  try {
    if (!existsSync(configPath())) return null
    const raw = JSON.parse(readFileSync(configPath(), 'utf8'))
    const parsed = parseConnectInput(raw?.serverOrigin || raw?.meshOrigin || '')
    return parsed.ok ? parsed.origin : null
  } catch {
    return null
  }
}

function saveOrigin(origin) {
  writeFileSync(configPath(), JSON.stringify({ serverOrigin: origin }, null, 2) + '\n', { mode: 0o600 })
}

async function probeServer(origin) {
  try {
    const res = await fetch(`${origin}/api/health`, {
      signal: AbortSignal.timeout(6000),
      cache: 'no-store',
    })
    if (res.status === 401 || res.status === 403) {
      return { ok: false, stage: 'auth', error: `访问被拒绝（HTTP ${res.status}）：私网身份未授权或 Host/Origin 不匹配。` }
    }
    if (!res.ok) {
      return { ok: false, stage: 'http', error: `服务器返回异常状态 HTTP ${res.status}，请确认 Dao 服务正常运行。` }
    }
    const data = await res.json()
    if (!data || data.service !== 'dao' || !data.ok) {
      return { ok: false, stage: 'not_dao', error: '目标地址不是有效的 Dao 服务端（/api/health 校验未通过）。' }
    }
    return { ok: true, stage: 'ok', health: data }
  } catch (err) {
    const classified = classifyProbeFailure(origin, err)
    return { ok: false, ...classified }
  }
}

function startDesktop() {
  let savedOrigin = loadSavedOrigin()
  let activeOrigin = savedOrigin
  let offlineInfo = null
  let setupWindow = null
  let appWindow = null
  let channelAbort = null
  let channelReconnectTimer = null
  let channelOnline = false
  let pairedOnline = false
  let killSwitchHotkeyRegistered = false
  let driverState = { installed: false, ready: false, detail: '尚未检测 cua-driver 驱动' }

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
          headers: { Cookie: cookie, Accept: 'text/event-stream' },
          signal: controller.signal,
        })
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
        while (!controller.signal.aborted) {
          const { done, value } = await reader.read()
          if (done) break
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
                  },
                  body: JSON.stringify(payload),
                  signal: AbortSignal.timeout(10_000),
                }).catch(() => {})
              })
            }
          }
        }
        channelOnline = false
        rebuildMenu()
        scheduleReconnect(0)
      } catch {
        channelOnline = false
        rebuildMenu()
        scheduleReconnect(attempt)
      }
    })()
  }

  async function confirmAndGrantLocal(minutes) {
    if (!activeOrigin) {
      await dialog.showMessageBox({ message: '请先连接并配对 Dao 服务端', buttons: ['确定'] })
      return
    }
    const probe = await refreshDriverProbe()
    if (!probe.installed) {
      await dialog.showMessageBox(appWindow || setupWindow || undefined, {
        type: 'error',
        title: '未检测到 cua-driver 驱动',
        message: '本机尚未安装 cua-driver，无法开启桌面控制',
        detail: `${probe.detail}\n\n请先安装 cua-driver CLI，然后点击「重新检测本机驱动」再授权。`,
        buttons: ['知道了'],
      })
      return
    }
    if (process.platform === 'darwin' && (probe.accessibility === false || probe.screenRecording === false)) {
      await dialog.showMessageBox(appWindow || setupWindow || undefined, {
        type: 'warning',
        title: '缺少 macOS 系统权限',
        message: '请先授予 CuaDriver 辅助功能与屏幕录制权限',
        detail: `${probe.detail}\n\n请前往「系统设置 → 隐私与安全性 → 辅助功能 / 屏幕录制」授权后再试。`,
        buttons: ['知道了'],
      })
      return
    }
    const warnLine = !probe.ready ? `\n\n注意：${probe.detail}` : ''
    const { response } = await dialog.showMessageBox(appWindow || setupWindow || undefined, {
      type: 'warning',
      title: '开启本机桌面控制授权 (Local Guard)',
      message: `确认授予 Dao 本机桌面控制权限（${minutes} 分钟）？`,
      detail: `Dao 将可通过本地 cua-driver 无障碍树协助操作桌面窗口。授权到期自动失效，你随时可按全局快捷键 Cmd/Ctrl+Shift+K 或从菜单一键急停。服务端无法自行开启此权限。${warnLine}`,
      buttons: ['取消', `确认授权 ${minutes} 分钟`],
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

  function rebuildMenu() {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
      {
        label: '连接',
        submenu: [
          ...(savedOrigin ? [{ label: `连接已保存服务器 (${savedOrigin})`, click: () => void openServer(savedOrigin) }] : []),
          { label: '部署引导 / 切换服务器…', click: () => openOnboarding(null) },
          { type: 'separator' },
          { label: '重新连接', accelerator: 'CmdOrCtrl+R', click: () => void (activeOrigin ? openServer(activeOrigin) : openOnboarding(null)) },
          { label: `开发模式 · 本机服务 (${devOrigin})`, click: () => void openServer(devOrigin) },
          { type: 'separator' },
          { role: 'quit', label: '退出 Dao' },
        ],
      },
      {
        label: '本机控制',
        submenu: [
          {
            label: `1. 配对会话：${pairedOnline ? '已配对' : '未配对（请先在窗口内完成配对）'}`,
            enabled: false,
          },
          {
            label: `2. 反向通道：${channelOnline ? '已在线（可接收系统通知与指令）' : '未连接'}`,
            enabled: false,
          },
          {
            label: computerGuard.isGranted()
              ? `3. 本机授权：已授权至 ${new Date(computerGuard.status().expiresAt).toLocaleTimeString('zh-CN')}`
              : '3. 本机授权：已关闭（默认安全，服务端不可远程开启）',
            enabled: false,
          },
          {
            label: `4. 驱动能力：${driverState.ready ? '就绪' : '未就绪'} · ${driverState.detail}`,
            enabled: false,
          },
          { type: 'separator' },
          { label: '重新检测本机驱动', click: () => void refreshDriverProbe() },
          { label: '开启限时授权（30 分钟）…', click: () => void confirmAndGrantLocal(30) },
          { label: '开启限时授权（2 小时）…', click: () => void confirmAndGrantLocal(120) },
          { type: 'separator' },
          {
            label: computerGuard.isGranted() && !killSwitchHotkeyRegistered
              ? '立即急停并撤销本机控制（注意：全局快捷键被系统占用，请用菜单急停）'
              : '立即急停并撤销本机控制（全局快捷键）',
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

  function openOnboarding(offline = null) {
    if (computerGuard.isGranted()) computerGuard.revoke('server-switched')
    stopDeviceChannel()
    offlineInfo = offline
    if (appWindow && !appWindow.isDestroyed()) {
      appWindow.close()
      appWindow = null
    }
    if (setupWindow && !setupWindow.isDestroyed()) {
      setupWindow.focus()
      void setupWindow.loadURL(onboardingFileUrl)
      return
    }
    setupWindow = new BrowserWindow({
      width: 880,
      height: 760,
      minWidth: 640,
      minHeight: 560,
      title: 'Dao — 云服务引导',
      backgroundColor: '#f9f8f4',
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
    setupWindow.on('closed', () => { setupWindow = null })
    void setupWindow.loadURL(onboardingFileUrl)
  }

  async function openServer(origin, pairCode = null) {
    if (activeOrigin && activeOrigin !== origin) {
      if (computerGuard.isGranted()) computerGuard.revoke('server-switched')
      stopDeviceChannel()
    }
    activeOrigin = origin
    const probe = await probeServer(origin)
    if (!probe.ok) {
      openOnboarding({ origin, reason: probe.error })
      return probe
    }

    savedOrigin = origin
    saveOrigin(origin)
    rebuildMenu()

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
        backgroundColor: '#f9f8f4',
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
      })
      const wc = appWindow.webContents
      wc.on('will-navigate', event => event.preventDefault())
      wc.on('will-redirect', event => event.preventDefault())
      wc.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) {
          dialog.showMessageBox(appWindow, {
            message: '外部链接',
            detail: url,
            buttons: ['取消', '复制地址'],
            cancelId: 0,
          }).then(({ response }) => { if (response === 1) clipboard.writeText(url) })
        }
        return { action: 'deny' }
      })
      appWindow.on('closed', () => { appWindow = null })
    }

    // Pass one-time pairing code via URL fragment (#pair=...) so it never hits HTTP GET logs.
    const targetUrl = pairCode ? `${origin}/#pair=${encodeURIComponent(pairCode)}` : origin
    try {
      await appWindow.loadURL(targetUrl)
      void refreshDriverProbe()
      startDeviceChannel()
      return { ok: true }
    } catch {
      const reason = `加载 ${origin} 失败，请检查网络连接或服务状态。`
      openOnboarding({ origin, reason })
      return { ok: false, error: reason }
    }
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
      savedOrigin,
      devOrigin,
      offline: offlineInfo,
    }
  })

  ipcMain.handle('dao:probe-and-connect', async (event, rawInput) => {
    assertOwnSetup(event)
    const parsed = parseConnectInput(rawInput)
    if (!parsed.ok) return parsed
    return await openServer(parsed.origin, parsed.code)
  })

  ipcMain.handle('dao:retry-saved', async event => {
    assertOwnSetup(event)
    const target = offlineInfo?.origin || savedOrigin
    if (!target) return { ok: false, error: '尚未配置服务器地址' }
    return await openServer(target)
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

  app.on('before-quit', () => {
    syncKillSwitchHotkey(false)
    if (computerGuard.isGranted()) computerGuard.revoke('app-quit')
    stopDeviceChannel()
  })

  rebuildMenu()
  if (savedOrigin) {
    void openServer(savedOrigin)
  } else {
    openOnboarding(null)
  }
}

app.whenReady().then(startDesktop)
app.on('window-all-closed', () => app.quit())
