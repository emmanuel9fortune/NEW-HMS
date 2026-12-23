const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('carepointDesktop', {
  connect: (url) => ipcRenderer.invoke('server:connect', url),
  discover: () => ipcRenderer.invoke('server:discover'),
  open: (url) => ipcRenderer.invoke('server:open', url),
  onInitialUrl: (callback) => ipcRenderer.once('server:initial', (_event, url) => callback(url)),
});
