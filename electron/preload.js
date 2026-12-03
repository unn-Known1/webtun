const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,
  exitApp: () => ipcRenderer.invoke('exit-app'),
  getAutostart: () => ipcRenderer.invoke('get-autostart'),
  setAutostart: (enabled) => ipcRenderer.invoke('set-autostart', enabled),
  checkForUpdates: () => ipcRenderer.invoke('check-for-updates'),
  probeHost: (url) => ipcRenderer.invoke('hosts:probe', url),
  switchHost: (url) => ipcRenderer.invoke('hosts:switch', url),
  openHostWindow: (url) => ipcRenderer.invoke('hosts:openWindow', url),
});
