const { app, BrowserWindow, Menu, dialog, clipboard, ipcMain, session } = require('electron')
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
    if (!res.ok) {
      return { ok: false, error: `服务器返回异常状态 HTTP ${res.status}，请确认 Dao 服务正常运行或私网身份已授权。` }
    }
    const data = await res.json()
    if (!data || data.service !== 'dao' || !data.ok) {
      return { ok: false, error: '目标地址不是有效的 Dao 服务端（/api/health 校验未通过）。' }
    }
    return { ok: true, health: data }
  } catch {
    return {
      ok: false,
      error: `无法连接 ${origin}。请确认本机已接入自建私网（或本机服务已启动），且服务器防火墙已放行对应端口。`,
    }
  }
}

function startDesktop() {
  let savedOrigin = loadSavedOrigin()
  let activeOrigin = savedOrigin
  let offlineInfo = null
  let setupWindow = null
  let appWindow = null
  let channelAbort = null

  const computerGuard = createComputerGuard({
    onChange(st) {
      rebuildMenu()
      void syncGuardStatus(st)
      if (st.granted) startDeviceChannel()
      else stopDeviceChannel()
    },
  })

  async function getSessionCookieHeader(origin) {
    if (!origin) return ''
    try {
      const cookies = await session.defaultSession.cookies.get({ url: origin, name: 'dao_session' })
      if (!cookies.length) return ''
      return `dao_session=${cookies[0].value}`
    } catch {
      return ''
    }
  }

  async function syncGuardStatus(st) {
    if (!activeOrigin) return
    const cookie = await getSessionCookieHeader(activeOrigin)
    if (!cookie) return
    try {
      await fetch(`${activeOrigin}/api/device/status`, {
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
        }),
        signal: AbortSignal.timeout(5000),
      })
    } catch { /* ignore when offline */ }
  }

  function stopDeviceChannel() {
    if (channelAbort) {
      channelAbort.abort()
      channelAbort = null
    }
  }

  function startDeviceChannel() {
    stopDeviceChannel()
    if (!activeOrigin || !computerGuard.isGranted()) return
    const controller = new AbortController()
    channelAbort = controller
    const origin = activeOrigin

    ;(async () => {
      const cookie = await getSessionCookieHeader(origin)
      if (!cookie || controller.signal.aborted) return
      try {
        const res = await fetch(`${origin}/api/device/channel?platform=${encodeURIComponent(process.platform)}`, {
          headers: { Cookie: cookie, Accept: 'text/event-stream' },
          signal: controller.signal,
        })
        if (!res.ok || !res.body) return
        await syncGuardStatus(computerGuard.status())
        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buf = ''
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
            if (evType === 'computer.revoke') {
              computerGuard.revoke('remote-kill-switch')
              return
            }
            if (evType === 'computer.command' && dataStr) {
              const cmd = JSON.parse(dataStr)
              let payload
              try {
                payload = await computerGuard.execute(cmd.tool, cmd.args)
              } catch (err) {
                payload = { ok: false, error: err instanceof Error ? err.message : String(err) }
              }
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
            }
          }
        }
      } catch { /* channel closed */ }
    })()
  }

  async function confirmAndGrantLocal(minutes) {
    if (!activeOrigin) {
      await dialog.showMessageBox({ message: '请先连接并配对 Dao 服务端', buttons: ['确定'] })
      return
    }
    const { response } = await dialog.showMessageBox(appWindow || setupWindow || undefined, {
      type: 'warning',
      title: '开启本机桌面控制授权 (Local Guard)',
      message: `确认授予 Dao 本机桌面控制权限（${minutes} 分钟）？`,
      detail: 'Dao 将可通过本地 cua-driver 无障碍树协助操作桌面窗口。授权到期自动失效，你随时可按 Cmd/Ctrl+Shift+K 或从菜单一键急停。服务端无法自行开启此权限。',
      buttons: ['取消', `确认授权 ${minutes} 分钟`],
      defaultId: 0,
      cancelId: 0,
    })
    if (response === 1) {
      computerGuard.grant(minutes * 60 * 1000)
    }
  }

  // Register strict request isolation once on the default session for both onboarding and remote app windows.
  // Only allow sanitized clipboard write so user-initiated "Copy" buttons work; deny all other permissions.
  session.defaultSession.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write')
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'clipboard-sanitized-write'))
  session.defaultSession.on('will-download', event => event.preventDefault())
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
            label: computerGuard.isGranted()
              ? `状态：已授权至 ${new Date(computerGuard.status().expiresAt).toLocaleTimeString('zh-CN')}`
              : '状态：已关闭（默认安全，服务端不可远程开启）',
            enabled: false,
          },
          { type: 'separator' },
          { label: '开启限时授权（30 分钟）…', click: () => void confirmAndGrantLocal(30) },
          { label: '开启限时授权（2 小时）…', click: () => void confirmAndGrantLocal(120) },
          { type: 'separator' },
          {
            label: '立即急停并撤销本机控制',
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
