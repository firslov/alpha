const fs = require('node:fs');
const path = require('node:path');
const { createDesktopFetch } = require('./network.cjs');

// Keep both existing formats and locations. No unencrypted fallback on Linux.
function secretStores(profile, storage, platform = process.platform) {
  if (!storage.isEncryptionAvailable() ||
      (platform === 'linux' && storage.getSelectedStorageBackend() === 'basic_text')) return {};
  const remote = path.join(profile, 'mobile-access.bin');
  const plugins = path.join(profile, 'plugin-secrets');
  function pluginFile(key) {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) throw Error('Invalid credential key');
    return path.join(plugins, key + '.bin');
  }
  const read = file => fs.existsSync(file) ? storage.decryptString(fs.readFileSync(file)) : null;
  function write(file, value) {
    if (value === null) { fs.rmSync(file, { force: true }); return; }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + '.tmp';
    try {
      fs.writeFileSync(temp, storage.encryptString(value), { mode: 0o600 });
      fs.renameSync(temp, file);
    } catch (error) {
      try { fs.rmSync(temp, { force: true }); } catch {}
      throw error;
    }
  }
  return {
    remoteSecretStore: { read: () => read(remote), write: value => write(remote, value) },
    pluginSecretStore: { read: key => read(pluginFile(key)), write: (key, value) => write(pluginFile(key), value) },
  };
}

/** @returns {import('../dist/host-runtime.js').DesktopServices} */
function desktopServices({ app, safeStorage, net, session, BrowserWindow, nativeTheme, shell },
  { port, browser, revealPluginResource }) {
  const windows = new Map();
  const resolveProxy = url => session.defaultSession?.resolveProxy?.(url);
  let tsReady;
  return {
    ...secretStores(app.getPath('userData'), safeStorage),
    // The first ESM TypeScript loader starts a worker that can race Chromium
    // initialization. Only hosts with a real TS plugin need this grace period.
    beforeTypeScript: () => tsReady ??= new Promise(resolve => setTimeout(resolve, 200)),
    transport: nodeFetch => createDesktopFetch(net.fetch.bind(net), nodeFetch, process.env, resolveProxy),
    resolveProxy,
    revealPluginResource, browser,
    async openBackendWorkspace(id, label) {
      if (!/^[a-f0-9]{32}$/.test(id)) throw Error('Invalid backend');
      const old = windows.get(id);
      if (old && !old.isDestroyed()) {
        if (old.isMinimized()) old.restore();
        old.show(); old.focus(); return;
      }
      // Trusted local UI only, without the native file/browser/admin preload.
      const win = new BrowserWindow({ width: 1280, height: 860, minWidth: 760, minHeight: 560,
        title: label + ' · alpha', backgroundColor: nativeTheme.shouldUseDarkColors ? '#272824' : '#f3f0e8',
        webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true } });
      windows.set(id, win);
      win.on('closed', () => { if (windows.get(id) === win) windows.delete(id); });
      const url = `http://127.0.0.1:${port}/backend.html?connection=${id}`;
      win.webContents.on('will-navigate', (event, target) => { if (target !== url) event.preventDefault(); });
      win.webContents.setWindowOpenHandler(({ url: target }) => {
        try {
          const parsed = new URL(target);
          if (['http:', 'https:'].includes(parsed.protocol) && !['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)) {
            void shell.openExternal(target);
          }
        } catch {}
        return { action: 'deny' };
      });
      try { await win.loadURL(url); }
      catch (error) { if (!win.isDestroyed()) win.destroy(); throw error; }
    },
  };
}
module.exports = { desktopServices, secretStores };
