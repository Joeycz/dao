const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('daoConfig', {
  getUrl: () => ipcRenderer.invoke('dao:get-server-url'),
  saveUrl: url => ipcRenderer.invoke('dao:save-server-url', url),
  close: () => ipcRenderer.invoke('dao:close-config'),
})
