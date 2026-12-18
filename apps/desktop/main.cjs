const { app, BrowserWindow, shell } = require('electron');
const path = require('node:path');

function getServerUrl() {
  const configured = process.env.HOSPITAL_SERVER_URL;
  if (configured) return configured;
  return app.isPackaged ? 'http://hospital.local:3000' : 'http://127.0.0.1:5173';
}

function createWindow() {
  const serverUrl = new URL(getServerUrl());
  const window = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 900,
    minHeight: 640,
    backgroundColor: '#f5f8f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    const target = new URL(url);
    if (target.protocol === 'https:') shell.openExternal(target.href);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, destination) => {
    if (new URL(destination).origin !== serverUrl.origin) event.preventDefault();
  });
  window.loadURL(serverUrl.href);
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
