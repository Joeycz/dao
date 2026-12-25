const { app, BrowserWindow, Menu, dialog, clipboard } = require('electron')
const { join } = require('node:path')
const { existsSync, writeFileSync, rmSync } = require('node:fs')

const port = Number(process.env.DAO_PORT || 5370)
const local = new URL(`http://127.0.0.1:${port}`).origin
const mesh = 'http://dao.mesh.internal'
const preference = join(app.getPath('userData'), 'use-mesh')

function createWindow() {
  const window = new BrowserWindow({
    width: 1000, height: 780, minWidth: 400, minHeight: 480,
    title: 'Dao', backgroundColor: '#f9f8f4',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  const contents = window.webContents
  let origin = existsSync(preference) ? mesh : local
  contents.session.setPermissionCheckHandler(() => false)
  contents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  contents.session.on('will-download', event => event.preventDefault())
  contents.session.webRequest.onBeforeRequest((details, done) => {
    done({ cancel: new URL(details.url).origin !== origin })
  })
  contents.on('will-navigate', event => event.preventDefault())
  contents.on('will-redirect', event => event.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      dialog.showMessageBox(window, {
        message: '外部链接', detail: url, buttons: ['取消', '复制地址'], cancelId: 0,
      }).then(({ response }) => { if (response === 1) clipboard.writeText(url) })
    }
    return { action: 'deny' }
  })

  async function connect(target) {
    origin = target
    if (target === mesh) writeFileSync(preference, '', { mode: 0o600 })
    else rmSync(preference, { force: true })
    try {
      await window.loadURL(target)
    } catch {
      if (window.isDestroyed() || target !== origin) return
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning', message: '无法连接 Dao', detail: target === mesh
          ? '请确认本机已加入自建网络，并检查服务器状态。'
          : `请确认 Dao 服务已启动，地址为 ${target}。`,
        buttons: ['重试', target === mesh ? '连接本机' : '连接自建网络', '退出'], cancelId: 2,
      })
      if (response === 2) return app.quit()
      void connect(response === 0 ? target : target === mesh ? local : mesh)
    }
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
    { label: '连接', submenu: [
      { label: '本机服务', click: () => connect(local) },
      { label: '自建网络', click: () => connect(mesh) },
      { type: 'separator' },
      { label: '重新连接', accelerator: 'CmdOrCtrl+R', click: () => connect(origin) },
      { role: 'quit' },
    ] },
    { role: 'editMenu' }, { role: 'windowMenu' },
  ]))
  void connect(origin)
}

app.whenReady().then(createWindow)
app.on('window-all-closed', () => app.quit())
