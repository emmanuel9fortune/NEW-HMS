const { app, BrowserWindow, ipcMain, shell } = require('electron');
const dgram = require('node:dgram');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');

const settingsPath = () => path.join(app.getPath('userData'), 'server.json');

function readSavedServer() {
  try {
    const saved = JSON.parse(fs.readFileSync(settingsPath(), 'utf8'));
    return typeof saved.url === 'string' ? saved.url : '';
  } catch {
    return '';
  }
}

function normalizeServerUrl(value) {
  const url = new URL(value.trim());
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Use an http:// or https:// server address.');
  if (url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
    throw new Error('Enter only the server address, such as http://192.168.1.20:3000.');
  }
  return url.origin;
}

async function checkServer(value) {
  const url = normalizeServerUrl(value);
  const response = await fetch(`${url}/readyz`, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error(`Server returned ${response.status}. Check the centre PC address and try again.`);
  const status = await response.json();
  if (status.status !== 'ready') throw new Error('The server is reachable, but its database is not ready. Contact the centre administrator.');
  return url;
}

function ipv4Number(address) {
  return address.split('.').reduce((value, part) => ((value << 8) | Number(part)) >>> 0, 0);
}

function broadcastAddresses() {
  const broadcasts = new Set(['255.255.255.255']);
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses || []) {
      if ((address.family !== 'IPv4' && address.family !== 4) || address.internal) continue;
      const ip = ipv4Number(address.address);
      const mask = ipv4Number(address.netmask);
      const broadcast = ((ip & mask) | (~mask >>> 0)) >>> 0;
      broadcasts.add([24, 16, 8, 0].map((shift) => (broadcast >>> shift) & 255).join('.'));
    }
  }
  return [...broadcasts];
}

function discoverServer(timeoutMs = 3500) {
  return new Promise((resolve) => {
    const socket = dgram.createSocket('udp4');
    let settled = false;
    const finish = (url = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      try { socket.close(); } catch { /* Socket may already be closed. */ }
      resolve({ url });
    };
    const timeout = setTimeout(() => finish(''), timeoutMs);
    socket.on('error', () => finish(''));
    socket.on('message', (message) => {
      try {
        const payload = JSON.parse(message.toString('utf8'));
        finish(normalizeServerUrl(payload.url));
      } catch { /* Ignore unrelated LAN broadcasts. */ }
    });
    socket.bind(0, '0.0.0.0', () => {
      try { socket.setBroadcast(true); } catch { finish(''); return; }
      const request = Buffer.from('CAREPOINT_DISCOVER_V1');
      for (const address of broadcastAddresses()) {
        socket.send(request, 32001, address, () => {});
      }
    });
  });
}

function openApp(serverUrl) {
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
    if (new URL(url).protocol === 'https:') shell.openExternal(url);
    return { action: 'deny' };
  });
  window.webContents.on('will-navigate', (event, destination) => {
    if (new URL(destination).origin !== serverUrl) event.preventDefault();
  });
  window.loadURL(serverUrl);
  return window;
}

function openServerSetup(initialUrl) {
  const window = new BrowserWindow({
    width: 540,
    height: 560,
    resizable: false,
    title: 'Connect to Carepoint server',
    backgroundColor: '#f5f8f7',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });
  window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(setupHtml)}`);
  window.webContents.once('did-finish-load', () => window.webContents.send('server:initial', initialUrl));
  return window;
}

const setupHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect to Carepoint</title><style>
*{box-sizing:border-box}body{margin:0;padding:34px;background:#f5f8f7;color:#113c3a;font:15px/1.5 "Segoe UI",sans-serif}
main{max-width:470px;margin:20px auto;background:#fff;border:1px solid #dce8e3;border-radius:20px;padding:30px;box-shadow:0 18px 48px #163d3512}
.mark{width:44px;height:44px;border-radius:14px;background:#b9e7dc;color:#075b4e;display:grid;place-items:center;font-size:24px;font-weight:800}
h1{font-size:25px;line-height:1.2;margin:20px 0 8px}p{color:#627773;margin:0 0 24px}.hint{font-size:13px;margin:8px 0 20px}
label{display:block;font-size:13px;font-weight:700;margin-bottom:8px}input{width:100%;height:48px;padding:0 14px;border:1px solid #cbdcd5;border-radius:10px;font:inherit;color:#123c38;outline:none}input:focus{border-color:#18846e;box-shadow:0 0 0 3px #18846e20}
.actions{display:flex;gap:10px;margin-top:16px}button{height:44px;border:1px solid #cbdcd5;border-radius:10px;padding:0 16px;background:#fff;color:#144d43;font-weight:700;cursor:pointer}button.primary{background:#086b58;border-color:#086b58;color:#fff;flex:1}button:disabled{opacity:.6;cursor:wait}
#status{min-height:44px;margin-top:18px;padding:11px 13px;border-radius:10px;background:#f2f7f5;color:#47615b;font-size:13px}#status.error{background:#fff1ef;color:#a53224}#status.ok{background:#eaf7f1;color:#166c4c}
</style></head><body><main><div class="mark">+</div><h1>Connect to your hospital</h1>
<p>The app is finding the centre PC on your hospital network and will open staff sign-in when the server is ready.</p>
<label for="server">Server address (optional)</label><input id="server" autocomplete="url" placeholder="Detected automatically">
<p class="hint">If automatic search is blocked by the network, enter the centre PC address provided by your administrator.</p>
<div class="actions"><button id="check" class="primary">Connect</button><button id="retry">Search again</button></div>
<div id="status" role="status">Searching for the centre server.</div></main>
<script>
const input=document.getElementById('server'),status=document.getElementById('status'),check=document.getElementById('check');
function show(message,kind=''){status.textContent=message;status.className=kind}
async function connect(address=input.value){check.disabled=true;show('Checking server and database…');try{const result=await window.carepointDesktop.connect(address);input.value=result.url;show('Server and database are ready. Opening staff sign-in…','ok');setTimeout(()=>window.carepointDesktop.open(result.url),350);return true}catch(error){show(error.message||'Could not connect to the server.','error');return false}finally{check.disabled=false}}
async function discover(){show('Finding the centre server on this network…');const result=await window.carepointDesktop.discover();if(result.url){input.value=result.url;if(await connect(result.url))return}show('The centre server is not reachable yet. Searching again…');setTimeout(discover,5000)}
window.carepointDesktop.onInitialUrl(value=>{if(value){input.value=value;show('Checking the saved centre server…');connect(value).then(ok=>{if(!ok)discover()})}else discover()});
check.addEventListener('click',()=>connect());document.getElementById('retry').addEventListener('click',discover);input.addEventListener('keydown',event=>{if(event.key==='Enter')connect()});
</script></body></html>`;

ipcMain.handle('server:connect', async (_event, rawUrl) => {
  const url = await checkServer(rawUrl);
  fs.mkdirSync(app.getPath('userData'), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify({ url }), { mode: 0o600 });
  return { url };
});
ipcMain.handle('server:discover', () => discoverServer());

ipcMain.handle('server:open', (_event, rawUrl) => {
  const url = normalizeServerUrl(rawUrl);
  openApp(url);
});

app.whenReady().then(async () => {
  const configured = process.env.HOSPITAL_SERVER_URL || readSavedServer();
  if (configured) {
    try {
      const url = await checkServer(configured);
      openApp(url);
      return;
    } catch {
      // Keep the saved address in the setup form so staff can retry or correct it.
    }
  }
  openServerSetup(configured);
});

app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
