const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path'), vm = require('node:vm');
const { createBackgroundController, isTrustedDesktopEvent } = require('../electron/background.cjs');
function fixture(t, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-background-'));
  const windows = [], trays = [], blocks = new Set();
  const state = { quitting: false, remote: {}, quit: 0, mobile: 0, notices: 0, errors: 0, trayFails: false, changes: [] };
  const app = { getPath: () => dir, getLocale: () => 'zh-CN', quit: () => { state.quitting = true; state.quit++; } };
  function window() {
    const win = new EventEmitter(); win.visible = true; win.destroyed = false;
    win.isVisible = () => win.visible; win.isDestroyed = () => win.destroyed;
    win.hide = () => { win.visible = false; }; win.show = () => { win.visible = true; };
    win.close = () => { const e = { prevented: false, preventDefault() { this.prevented = true; } }; win.emit('close', e); if (!e.prevented) { win.destroyed = true; win.visible = false; } return e.prevented; };
    windows.push(win); return win;
  }
  class Tray extends EventEmitter {
    constructor() { super(); if (state.trayFails) throw Error('no tray'); trays.push(this); }
    setToolTip(s) { this.tooltip = s; } setContextMenu(menu) { this.menu = menu; } destroy() { this.destroyed = true; }
  }
  const args = { app, Tray, Menu: { buildFromTemplate: v => v },
    nativeImage: { createFromPath: () => ({ isEmpty: () => false, setTemplateImage() {} }) },
    dialog: { showMessageBox: async () => { state.notices++; }, showErrorBox: () => state.errors++ },
    powerSaveBlocker: { start: type => { assert.equal(type, 'prevent-app-suspension'); blocks.add(1); return 1; }, stop: id => blocks.delete(id) },
    getWindows: () => windows, showWindow: () => windows[0]?.show(), openMobile: () => state.mobile++,
    getRemoteStatus: () => state.remote, isQuitting: () => state.quitting,
    onChange: s => state.changes.push(s), ...options };
  const controller = createBackgroundController(args);
  t.after(() => { controller.dispose(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { controller, args, dir, window, state, trays, blocks };
}
const settle = () => new Promise(resolve => setImmediate(resolve));

test('desktop TypeScript grace is lazy and shared across sessions and restarts', async t => {
  const { desktopServices } = require('../electron/host-services.cjs');
  const { args: { app } } = fixture(t);
  let waits = 0;
  t.mock.method(global, 'setTimeout', fn => { waits++; fn(); });
  const services = desktopServices({ app, safeStorage: { isEncryptionAvailable: () => false } }, {});
  assert.equal(waits, 0);
  await Promise.all([services.beforeTypeScript(), services.beforeTypeScript()]);
  await services.beforeTypeScript();
  assert.equal(waits, 1);
});

test('desktop credentials keep both layouts and never fall back to plaintext', t => {
  const { secretStores } = require('../electron/host-services.cjs');
  const { dir } = fixture(t);
  const storage = {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'basic_text',
    encryptString: value => Buffer.from('fixture:' + value),
    decryptString: bytes => { assert.match(bytes.toString(), /^fixture:/); return bytes.toString().slice(8); },
  };
  assert.deepEqual(secretStores(dir, storage, 'linux'), {});
  assert.deepEqual(secretStores(dir, { isEncryptionAvailable: () => false }, 'win32'), {});
  const key = 'a'.repeat(64), { remoteSecretStore, pluginSecretStore } = secretStores(dir, storage, 'darwin');
  fs.writeFileSync(path.join(dir, 'mobile-access.bin'), storage.encryptString('old'));
  assert.equal(remoteSecretStore.read(), 'old');
  remoteSecretStore.write('updated'); pluginSecretStore.write(key, 'one');
  assert.equal(fs.readFileSync(path.join(dir, 'plugin-secrets', key + '.bin'), 'utf8'), 'fixture:one');
  assert.throws(() => pluginSecretStore.write('../invalid', 'one'), /Invalid credential key/);
  storage.encryptString = () => { throw Error('unavailable'); };
  assert.throws(() => pluginSecretStore.write(key, 'two'), /unavailable/);
  assert.equal(pluginSecretStore.read(key), 'one'); assert.equal(remoteSecretStore.read(), 'updated');
  pluginSecretStore.write(key, null); remoteSecretStore.write(null);
  assert.equal(pluginSecretStore.read(key), null); assert.equal(remoteSecretStore.read(), null);
});

test('background polling belongs to a working tray only', t => {
  const pending = new Set();
  t.mock.method(global, 'setInterval', fn => { pending.add(fn); return fn; });
  t.mock.method(global, 'clearInterval', fn => pending.delete(fn));
  const {controller, state} = fixture(t);
  controller.start(); assert.equal(pending.size, 0);
  state.trayFails = true;
  assert.equal(controller.update({enabled:true}).ok, false); assert.equal(pending.size, 0);
  state.trayFails = false;
  controller.update({enabled:true}); controller.update({language:'en'});
  assert.equal(pending.size, 1);
  controller.update({enabled:false}); assert.equal(pending.size, 0);
  controller.update({enabled:true}); assert.equal(pending.size, 1);
  controller.dispose(); assert.equal(pending.size, 0);
});

test('default close exits normally; opting in hides without destroying; quitting bypasses hiding', async t => {
  const f = fixture(t); f.controller.start();
  assert.deepEqual(f.controller.snapshot(), { enabled: false, preventSleep: false });
  let win = f.window(); f.controller.trackWindow(win);
  assert.equal(win.close(), false); assert.equal(win.destroyed, true);
  win = f.window(); f.controller.trackWindow(win);
  assert.equal(f.controller.update({ enabled: true }).ok, true);
  assert.equal(win.close(), true); await settle();
  assert.equal(win.destroyed, false); assert.equal(win.visible, false); assert.equal(f.state.notices, 1);
  win.show(); win.close(); await settle(); assert.equal(f.state.notices, 1);
  f.state.quitting = true; assert.equal(win.close(), false); assert.equal(win.destroyed, true);
});

test('tray restores every detached window; mobile action and quit are explicit', async t => {
  const f = fixture(t); const first = f.window(), second = f.window();
  for (const win of [first, second]) f.controller.trackWindow(win);
  f.controller.update({ enabled: true }); first.close(); await settle(); second.close();
  f.trays[0].menu[0].click(); assert.equal(first.visible, true); assert.equal(second.visible, true);
  f.trays[0].menu[3].click(); assert.equal(f.state.mobile, 1);
  f.trays[0].menu[5].click(); assert.equal(first.close(), false); assert.equal(second.close(), false);
});

test('preferences persist; disabling background reveals hidden windows and stops keeping awake', async t => {
  const f = fixture(t); const win = f.window(); f.controller.trackWindow(win);
  f.state.remote = { enabled: true, status: 'online' };
  f.controller.update({ enabled: true, preventSleep: true }); win.close(); await settle();
  assert.equal(f.blocks.size, 1);
  const restarted = createBackgroundController(f.args);
  assert.deepEqual(restarted.snapshot(), { enabled: true, preventSleep: true }); restarted.dispose();
  f.controller.update({ enabled: false });
  assert.equal(win.visible, true); assert.equal(f.blocks.size, 0); assert.equal(f.trays[0].destroyed, true);
});

test('remote status is localized; sleep prevention requires opt-in and paired remote access', t => {
  const f = fixture(t); f.controller.update({ enabled: true });
  assert.match(f.trays[0].tooltip, /未开启/); assert.equal(f.blocks.size, 0);
  f.state.remote = { enabled: true, status: 'online' }; f.controller.refresh(); assert.equal(f.blocks.size, 0);
  f.controller.update({ preventSleep: true, language: 'en' }); assert.equal(f.blocks.size, 1);
  assert.match(f.trays[0].tooltip, /connected/);
  f.state.remote.status = 'connecting'; f.controller.refresh(); assert.match(f.trays[0].tooltip, /connecting/);
  f.state.remote.status = 'revoked'; f.controller.refresh(); assert.equal(f.blocks.size, 0);
  f.state.remote.status = 'connecting'; f.controller.refresh(); assert.equal(f.blocks.size, 1);
  f.state.remote.enabled = false; f.controller.refresh(); assert.equal(f.blocks.size, 0);
});

test('tray or persistence failures cannot strand an invisible window', t => {
  const f = fixture(t); const win = f.window(); f.controller.trackWindow(win);
  f.state.trayFails = true;
  assert.equal(f.controller.update({ enabled: true }).ok, false); assert.equal(f.controller.shouldHide(), false);
  f.state.trayFails = false;
  fs.mkdirSync(path.join(f.dir, 'background.json'));
  assert.equal(f.controller.update({ enabled: true }).ok, false); assert.equal(f.controller.shouldHide(), false);
  assert.equal(f.trays[0].destroyed, true); assert.equal(win.visible, true);
});

test('unavailable tray after relaunch keeps startup window accessible', t => {
  const f = fixture(t); f.controller.update({ enabled: true }); f.controller.dispose();
  f.state.trayFails = true;
  const next = createBackgroundController(f.args); next.start();
  assert.equal(next.shouldHide(), false); assert.equal(next.snapshot().enabled, false); assert.equal(f.state.errors, 1);
  next.dispose();
});

test('first-close notice resolving after disabling or quitting does not hide the window', async t => {
  let resolve; const dialog = { showMessageBox: () => new Promise(r => resolve = r) };
  const f = fixture(t, { dialog }); const win = f.window(); f.controller.trackWindow(win);
  f.controller.update({ enabled: true }); win.close();
  f.controller.update({ enabled: false }); resolve(); await settle(); assert.equal(win.visible, true);
});

test('only a local top-level desktop frame may change lifecycle preferences', () => {
  const frame = { url: 'http://127.0.0.1:7878/' }, sender = { mainFrame: frame };
  const BrowserWindow = { fromWebContents: w => w === sender ? { isDestroyed: () => false } : null };
  const trusted = event => isTrustedDesktopEvent(event, BrowserWindow, 'http://127.0.0.1:7878');
  assert.equal(trusted({ sender, senderFrame: frame }), true);
  assert.equal(trusted({ sender, senderFrame: { url: frame.url } }), false);
  frame.url = 'https://example.com/'; assert.equal(trusted({ sender, senderFrame: frame }), false);
  frame.url = 'http://127.0.0.1:7879/'; assert.equal(trusted({ sender, senderFrame: frame }), false);
  assert.equal(trusted({}), false);
});

test('main process marks explicit quits before windows close and awaits Hub shutdown once', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const block = source.slice(source.indexOf('  app.on("before-quit"'), source.lastIndexOf('\n}'));
  let count = 0, quits = 0; const app = new EventEmitter(); app.quit = () => quits++;
  const context = { app, selfDebug: undefined, mainWindow: null, _shuttingDown: false, shutdownHubRef: () => {}, prepareShutdown: async () => { count++; }, console };
  vm.runInNewContext(block, context);
  const event = { preventDefault() { this.prevented = true; } };
  app.emit('before-quit', event); assert.equal(context._shuttingDown, true); assert.equal(event.prevented, true);
  const repeat = { preventDefault() { this.prevented = true; } };
  app.emit('before-quit', repeat); assert.equal(repeat.prevented, true, 'shutdown still pending');
  await settle(); assert.equal(count, 1); assert.equal(quits, 1);
  app.emit('before-quit', { preventDefault() { assert.fail('final quit must proceed'); } });
  assert.equal(count, 1);
  context._shuttingDown = false; context.shutdownHubRef = () => {};
  context.autoUpdater = { autoInstallOnAppQuit: true };
  context.prepareShutdown = async () => { throw Error('unsaved history'); };
  context.console = { error() {} };
  app.emit('before-quit', event); await settle();
  assert.equal(context.autoUpdater.autoInstallOnAppQuit, false); assert.equal(quits, 2);
  context._shuttingDown = false; context.shutdownHubRef = null;
  app.emit('before-quit', {}); assert.equal(context._shuttingDown, true);
});

test('installer bypass is active before quitAndInstall and is cleared on failed install', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const block = source.slice(source.indexOf('  ipcMain.handle("quit-and-install"'), source.indexOf('  // Manual-install helper'));
  let handler, restarts = 0;
  const app = new EventEmitter(), native = new EventEmitter();
  const context = { ipcMain: { handle: (_, f) => handler = f }, app, hasDownloadedUpdate: () => true, isAdhocSigned: false,
    require(id) { assert.equal(id, 'electron'); return { autoUpdater: native }; },
    prepareShutdown: () => context.shutdownPromise ??= Promise.resolve(), _installOnQuit: false, restartHubRef: () => restarts++,
    autoUpdater: { quitAndInstall: () => { assert.equal(context._installOnQuit, true); } }, console: { log() {}, error() {} }, setTimeout: cb => cb() };
  context.installing = false;
  vm.runInNewContext(block, context);
  const [result,duplicate] = await Promise.all([handler(),handler()]);
  assert.equal(result.ok, false); assert.equal(context._installOnQuit, false); assert.equal(restarts, 1);
  assert.equal(duplicate.ok,false); assert.match(duplicate.error,/in progress/);
  context.shutdownPromise = Promise.resolve();
  context.restartHubRef = () => { restarts++; throw Error('failed to launch'); };
  const failed = await handler();
  assert.equal(failed.ok, false); assert.equal(restarts, 2, 'never repeat a failed launch');
  context.autoUpdater.quitAndInstall = () => { throw Error('installer unavailable'); };
  assert.equal((await handler()).ok, false);
  assert.equal(restarts, 3); assert.equal(app.listenerCount('will-quit'), 0);
  assert.equal(app.listenerCount('before-quit'), 0);
  // A busy renderer can delay will-quit well beyond the installer grace period.
  context.autoUpdater.quitAndInstall = () => app.emit('before-quit');
  assert.equal((await handler()).ok, true);
  assert.equal(restarts, 3); assert.equal(context._installOnQuit, true);
  assert.equal(native.listenerCount('before-quit-for-update'), 0);
  app.emit('will-quit');
  // Squirrel signals the handoff before the application sees before-quit.
  context.installing = false;
  context.autoUpdater.quitAndInstall = () => native.emit('before-quit-for-update');
  assert.equal((await handler()).ok, true);
  assert.equal(restarts, 3); assert.equal(app.listenerCount('before-quit'), 0);
});

for (const [platform, asset] of [['darwin', 'trayTemplate.png'], ['win32', 'tray.ico'], ['linux', 'tray.png']]) {
  test(`${platform} uses its packaged tray asset`, t => {
    let selected, template = false;
    const f = fixture(t, { platform, nativeImage: { createFromPath: file => {
      selected = file;
      return { isEmpty: () => !fs.existsSync(file), setTemplateImage: value => { template = value; } };
    } } });
    assert.equal(f.controller.update({ enabled: true }).ok, true);
    assert.equal(path.basename(selected), asset);
    assert.equal(template, platform === 'darwin');
  });
}

test('language sync and dormant preferences never reveal hidden windows', t => {
  let restored = 0;
  const f = fixture(t, { showWindow: () => restored++ });
  const win = f.window(); win.hide();
  assert.equal(f.controller.update({ language: 'en' }).ok, true);
  assert.equal(win.visible, false, 'boot-time language sync must not bypass ready-to-show');
  f.controller.update({ preventSleep: true });
  f.controller.update({ enabled: false });
  assert.equal(win.visible, false); assert.equal(restored, 0);
  f.controller.update({ enabled: true });
  f.controller.update({ language: 'zh' });
  assert.equal(win.visible, false);
  f.controller.update({ enabled: false });
  assert.equal(win.visible, true, 'explicitly leaving background mode still recovers windows');
  assert.equal(restored, 1);
});

test('tray starts after the local Hub listens, including when the fallback window exists', () => {
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const readyBlock = source.slice(source.indexOf('  app.whenReady().then'), source.indexOf('  app.on("window-all-closed"'));
  const listenBlock = source.slice(source.indexOf('  const onListening ='), source.indexOf('const gotTheLock')).trim().slice(0,-1);
  for (const listening of [false,true]) for (const hasWindow of [false, true]) for(const quitting of [false,true]) {
    const calls = [], app = new EventEmitter(), server = new EventEmitter();
    app.whenReady = () => ({ then: fn => fn() });
    const context = {
      app, server, process: { platform: 'darwin' }, isDev: true, selfDebug: undefined,
      require: id => { assert.equal(id,'./media-permissions.cjs'); return require('../electron/media-permissions.cjs'); },
      HUB_PORT: 7878, systemPreferences: {}, electronSession: {defaultSession: {setPermissionRequestHandler() {},setPermissionCheckHandler() {}}},
      Menu: { buildFromTemplate: () => [], setApplicationMenu() {} },
      Tray: {}, nativeImage: {}, dialog: {}, powerSaveBlocker: {},
      BrowserWindow: { getAllWindows: () => [] },
      createBackgroundController: () => ({ start: () => calls.push('tray'), dispose() {} }),
      background: null, showMainWindow() {}, openMobileAccess() {}, remoteStatusRef() {},
      setupIPC() {}, startServer: () => calls.push('starting-server'),
      nativeTheme: { on() {} }, powerMonitor: { on() {} },
      mainWindow: hasWindow ? {} : null, createWindow: () => calls.push('window'),
    };
    vm.runInNewContext(readyBlock, context);
    assert.deepEqual(calls, ['starting-server'], 'tray must not expose links before imports and server startup complete');
    server.listening = listening;
    context._shuttingDown = listening && quitting;
    vm.runInNewContext(listenBlock, context);
    if (!listening) assert.deepEqual(calls, ['starting-server']);
    context._shuttingDown = quitting;
    server.emit('listening');
    if (quitting) assert.deepEqual(calls,['starting-server'],'a late listening event must not reopen a quitting desktop');
    else assert.deepEqual(calls, hasWindow ? ['starting-server', 'tray'] : ['starting-server', 'tray', 'window']);
  }
});

test('temporary tray failure does not erase the saved background preference during language sync', t => {
  const f = fixture(t);
  f.controller.update({ enabled: true, preventSleep: true }); f.controller.dispose();
  f.state.trayFails = true; f.state.remote = { enabled: true, status: 'online' };
  const next = createBackgroundController(f.args); t.after(() => next.dispose()); next.start();
  assert.equal(next.snapshot().enabled, false); assert.equal(f.blocks.size, 0);
  assert.equal(next.update({ language: 'en' }).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'background.json'))).enabled, true,
    'an automatic language update must not permanently disable an opted-in background mode');
  assert.equal(next.shouldHide(), false); assert.equal(f.blocks.size, 0);
  next.dispose(); f.state.trayFails = false;
  const recovered = createBackgroundController(f.args); t.after(() => recovered.dispose()); recovered.start();
  assert.equal(recovered.snapshot().enabled, true); assert.equal(recovered.shouldHide(), true);
  assert.equal(f.blocks.size, 1);
});

test('after tray failure, explicit retry enables the tray and explicit disable remains saved', t => {
  const f = fixture(t); f.controller.update({ enabled: true, preventSleep: true }); f.controller.dispose();
  f.state.trayFails = true; f.state.remote = { enabled: true, status: 'online' };
  const next = createBackgroundController(f.args); t.after(() => next.dispose()); next.start();
  assert.equal(next.update({ enabled: true }).ok, false);
  assert.equal(next.snapshot().enabled, false); assert.equal(f.blocks.size, 0);
  f.state.trayFails = false;
  assert.equal(next.update({ enabled: true }).ok, true);
  assert.equal(next.shouldHide(), true); assert.equal(f.blocks.size, 1);
  next.dispose(); f.state.trayFails = true;
  const fallback = createBackgroundController(f.args); t.after(() => fallback.dispose()); fallback.start();
  assert.equal(fallback.update({ enabled: false }).ok, true);
  assert.equal(JSON.parse(fs.readFileSync(path.join(f.dir, 'background.json'))).enabled, false);
  assert.equal(fallback.shouldHide(), false); assert.equal(f.blocks.size, 0);
});

test('closing multiple windows while the first background notice is open preserves every close request', async t => {
  let acknowledge, notices = 0;
  const f = fixture(t, { dialog: { showMessageBox: () => { notices++; return new Promise(resolve => acknowledge = resolve); } } });
  const first = f.window(), second = f.window(), untouched = f.window();
  for (const win of [first, second, untouched]) f.controller.trackWindow(win);
  f.controller.update({ enabled: true });
  assert.equal(first.close(), true); assert.equal(second.close(), true);
  assert.equal(notices, 1);
  acknowledge(); await settle();
  assert.equal(first.visible, false);
  assert.equal(second.visible, false, 'second close must not be swallowed while the notice is pending');
  assert.equal(untouched.visible, true, 'windows the user did not close must stay visible');
  assert.equal(first.destroyed, false); assert.equal(second.destroyed, false);
});

for (const action of ['disable-and-enable', 'dispose', 'destroy-first', 'dialog-failure']) {
  test(`queued background closes handle ${action} without hiding unrelated windows`, async t => {
    let acknowledge, reject;
    const f = fixture(t, { dialog: { showMessageBox: () => new Promise((resolve, fail) => { acknowledge = resolve; reject = fail; }) } });
    const first = f.window(), second = f.window();
    for (const win of [first, second]) f.controller.trackWindow(win);
    f.controller.update({ enabled: true }); first.close(); second.close();
    if (action === 'disable-and-enable') { f.controller.update({ enabled: false }); f.controller.update({ enabled: true }); }
    if (action === 'dispose') f.controller.dispose();
    if (action === 'destroy-first') first.destroyed = true;
    if (action === 'dialog-failure') reject(Error('dialog unavailable')); else acknowledge();
    await settle();
    assert.equal(second.visible, action !== 'destroy-first');
    if (action === 'dialog-failure') {
      second.close(); acknowledge(); await settle();
      assert.equal(second.visible, false); assert.equal(first.visible, true, 'a failed notice must clear its old close requests');
    }
  });
}

test('desktop readiness survives in-page and child-frame navigation but resets on full main-frame navigation', () => {
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const block = source.slice(source.indexOf('function trackWindow(win)'), source.indexOf('function resolveWebRoot()'));
  const win = new EventEmitter(); win.webContents = new EventEmitter();
  const ready = new WeakSet([win.webContents]);
  const context = { background: { trackWindow() {} }, desktopReady: ready, windowZOrder: [], mainWindow: win, updaterReady: true };
  vm.runInNewContext(block + '; globalThis.track = trackWindow;', context); context.track(win);
  win.webContents.emit('did-start-navigation', {}, 'http://127.0.0.1:7878/abcdef/', true, true);
  assert.equal(ready.has(win.webContents), true, 'pushState/popstate keeps the renderer and its listeners');
  win.webContents.emit('did-start-navigation', {}, 'http://127.0.0.1:7878/frame', false, false);
  assert.equal(ready.has(win.webContents), true, 'child-frame loading does not replace the desktop renderer');
  const detached = new EventEmitter(); detached.webContents = new EventEmitter(); context.track(detached);
  detached.webContents.emit('did-start-navigation', {}, 'http://127.0.0.1:7878/', false, true);
  assert.equal(context.updaterReady, true, 'only a new main window document resets the update subscription');
  win.webContents.emit('did-start-navigation', {}, 'http://127.0.0.1:7878/', false, true);
  assert.equal(ready.has(win.webContents), false, 'a fresh page must register its desktop listeners again');
  assert.equal(context.updaterReady, false);
});
