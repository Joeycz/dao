const { contextBridge, ipcRenderer } = require('electron')

// Exposed strictly inside the local onboarding window (never attached to remote Dao server windows).
contextBridge.exposeInMainWorld('daoSetup', {
  getState: () => ipcRenderer.invoke('dao:setup-state'),
  probeAndConnect: rawInput => ipcRenderer.invoke('dao:probe-and-connect', rawInput),
  retrySaved: () => ipcRenderer.invoke('dao:retry-saved'),
  setRetryPaused: paused => ipcRenderer.invoke('dao:retry-paused', Boolean(paused)),
  onOfflineState: cb => {
    if (typeof cb !== 'function') return () => {}
    const handler = (_event, state) => cb(state)
    ipcRenderer.on('dao:offline-state', handler)
    return () => ipcRenderer.removeListener('dao:offline-state', handler)
  },
  copyText: text => ipcRenderer.invoke('dao:copy-text', text),
  buildCommand: (mode, domain) => ipcRenderer.invoke('dao:build-command', mode, domain),
  buildPrompt: (providerName, mode) => ipcRenderer.invoke('dao:build-prompt', providerName, mode),
})
