const { app, BrowserWindow, Menu, dialog, clipboard, ipcMain } = require('electron')
const { join } = require('node:path')
const { existsSync, readFileSync, writeFileSync } = require('node:fs')

const devPort = Number(process.env.DAO_PORT || 5370)
const devLocalOrigin = new URL(`http://127.0.0.1:${devPort}`).origin
const defaultMeshOrigin = parseOrigin(process.env.DAO_SERVER_URL) || 'http://dao.mesh.internal'
const configPath = () => join(app.getPath('userData'), 'server-url.json')

function parseOrigin(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return null
  try {
    const u = new URL(raw.trim())
    if (!['http:', 'https:'].includes(u.protocol)) return null
    return u.origin
  } catch {
    return null
  }
}

function loadSavedMeshOrigin() {
  try {
    if (!existsSync(configPath())) return defaultMeshOrigin
    const parsed = JSON.parse(readFileSync(configPath(), 'utf8'))
    return parseOrigin(parsed?.meshOrigin) || defaultMeshOrigin
  } catch {
    return defaultMeshOrigin
  }
}

function saveMeshOrigin(origin) {
  writeFileSync(configPath(), JSON.stringify({ meshOrigin: origin }, null, 2) + '\n', { mode: 0o600 })
}

function isAllowedRequestUrl(rawUrl, activeOrigin) {
  // Allow data: URIs permitted by CSP (e.g. inline SVG/icons) without breaking origin isolation.
  if (rawUrl.startsWith('data:')) return true
  try {
    return new URL(rawUrl).origin === activeOrigin
  } catch {
    return false
  }
}

function createWindow() {
  let meshOrigin = loadSavedMeshOrigin()
  let activeOrigin = meshOrigin
  let configWin = null

  const window = new BrowserWindow({
    width: 1020,
    height: 780,
    minWidth: 400,
    minHeight: 480,
    title: 'Dao',
    backgroundColor: '#f9f8f4',
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })

  const contents = window.webContents
  contents.session.setPermissionCheckHandler(() => false)
  contents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
  contents.session.on('will-download', event => event.preventDefault())
  contents.session.webRequest.onBeforeRequest((details, done) => {
    // Allow internal config dialog window (data: URL) and active origin only.
    if (configWin && !configWin.isDestroyed() && details.webContentsId === configWin.webContents.id) {
      return done({ cancel: !details.url.startsWith('data:') })
    }
    done({ cancel: !isAllowedRequestUrl(details.url, activeOrigin) })
  })
  contents.on('will-navigate', event => event.preventDefault())
  contents.on('will-redirect', event => event.preventDefault())
  contents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      dialog.showMessageBox(window, {
        message: '外部链接',
        detail: url,
        buttons: ['取消', '复制地址'],
        cancelId: 0,
      }).then(({ response }) => { if (response === 1) clipboard.writeText(url) })
    }
    return { action: 'deny' }
  })

  function rebuildMenu() {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      ...(process.platform === 'darwin' ? [{ role: 'appMenu' }] : []),
      {
        label: '连接',
        submenu: [
          { label: `私网服务 (${meshOrigin})`, click: () => void connect(meshOrigin) },
          { label: '配置私网地址…', click: () => openConfigDialog() },
          { type: 'separator' },
          { label: '重新连接', accelerator: 'CmdOrCtrl+R', click: () => void connect(activeOrigin) },
          { label: `开发模式 · 本机服务 (${devLocalOrigin})`, click: () => void connect(devLocalOrigin) },
          { type: 'separator' },
          { role: 'quit', label: '退出 Dao' },
        ],
      },
      { role: 'editMenu' },
      { role: 'windowMenu' },
    ]))
  }

  function openConfigDialog() {
    if (configWin && !configWin.isDestroyed()) {
      configWin.focus()
      return
    }
    configWin = new BrowserWindow({
      parent: window,
      modal: true,
      width: 440,
      height: 230,
      resizable: false,
      minimizable: false,
      maximizable: false,
      title: '配置私网服务地址',
      backgroundColor: '#f9f8f4',
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        preload: join(__dirname, 'config-preload.cjs'),
      },
    })
    configWin.setMenuBarVisibility(false)
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
      body{font-family:-apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;margin:0;padding:20px;background:#f9f8f4;color:#222d28}
      h3{margin:0 0 8px;font-size:16px}
      p{margin:0 0 12px;font-size:12.5px;color:#666f69;line-height:1.5}
      input{width:100%;box-sizing:border-box;padding:10px 12px;border:1px solid #dedfd7;border-radius:10px;font-size:14px;background:#fff}
      .err{color:#a24628;font-size:12px;min-height:18px;margin-top:6px}
      .row{display:flex;justify-content:flex-end;gap:8px;margin-top:10px}
      button{border:0;border-radius:8px;padding:8px 14px;font-size:13px;cursor:pointer;background:#e9efe9;color:#222d28}
      button.primary{background:#233e34;color:#fff}
    </style></head><body>
      <h3>私网服务地址</h3>
      <p>桌面端一期为纯私网瘦客户端，请输入你的云端 Dao 私网地址（如 https://dao.mesh.internal 或 http://dao.mesh.internal）。</p>
      <form id="f"><input id="u" type="url" required placeholder="http://dao.mesh.internal" />
      <div class="err" id="e"></div>
      <div class="row"><button type="button" id="c">取消</button><button class="primary" type="submit">保存并连接</button></div></form>
      <script>
        const u=document.getElementById('u'),e=document.getElementById('e');
        window.daoConfig.getUrl().then(v=>{u.value=v;u.select()});
        document.getElementById('c').onclick=()=>window.daoConfig.close();
        document.getElementById('f').onsubmit=async ev=>{
          ev.preventDefault();e.textContent='';
          const res=await window.daoConfig.saveUrl(u.value);
          if(!res.ok) e.textContent=res.error||'地址无效';
        };
      </script></body></html>`
    void configWin.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html))
    configWin.on('closed', () => { configWin = null })
  }

  ipcMain.handle('dao:get-server-url', () => meshOrigin)
  ipcMain.handle('dao:close-config', () => { if (configWin && !configWin.isDestroyed()) configWin.close() })
  ipcMain.handle('dao:save-server-url', (_event, raw) => {
    const parsed = parseOrigin(raw)
    if (!parsed) return { ok: false, error: '请输入完整的 http:// 或 https:// 地址' }
    meshOrigin = parsed
    saveMeshOrigin(meshOrigin)
    rebuildMenu()
    if (configWin && !configWin.isDestroyed()) configWin.close()
    void connect(meshOrigin)
    return { ok: true }
  })

  async function connect(target) {
    activeOrigin = target
    try {
      await window.loadURL(target)
    } catch {
      if (window.isDestroyed() || target !== activeOrigin) return
      const isDev = target === devLocalOrigin
      const { response } = await dialog.showMessageBox(window, {
        type: 'warning',
        message: '无法连接 Dao 服务',
        detail: isDev
          ? `请确认本机开发服务已启动：${target}`
          : `无法访问私网地址 ${target}。请确认本机已加入自建私网，并检查云端 Dao 服务状态。`,
        buttons: ['重试', '配置私网地址', isDev ? '切回私网' : '开发模式连接本机', '退出'],
        cancelId: 3,
      })
      if (response === 3) return app.quit()
      if (response === 1) return openConfigDialog()
      if (response === 2) return void connect(isDev ? meshOrigin : devLocalOrigin)
      void connect(target)
    }
  }

  rebuildMenu()
  void connect(meshOrigin)
}

app.whenReady().then(createWindow)
app.on('window-all-closed', () => app.quit())
