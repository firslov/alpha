// Capture the actual desktop shell and native browser for the website. Demo data only.
// Build first, then SHOWCASE_OUTPUT=/tmp/ashub-assets npx --no-install electron scripts/capture-browser-showcase.cjs
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const electron = require('electron');
const { app, BrowserWindow, ipcMain, nativeImage, session } = electron;
const { env, Bridge, root, fs, path } = require('../tests/harness.cjs');
const { createBrowserPages } = require('../electron/browser-pages.cjs');
const { isTrustedDesktopEvent } = require('../electron/background.cjs');
const output = process.env.SHOWCASE_OUTPUT && path.resolve(process.env.SHOWCASE_OUTPUT);
assert(output, 'Set SHOWCASE_OUTPUT to a staging directory');
const version = require('../package.json').version;
const site = 'https://atlas.example';
const demoURL = site + '/releases/1.8';
const demoHTML = fs.readFileSync(path.join(__dirname, 'showcase-browser-page.html'));
const modules = {}, e = env({ modules, globals: { setTimeout, clearTimeout, setInterval, clearInterval, Date } });
process.env.AGENT_SH_HOME = e.dir;
app.setPath('userData', path.join(e.dir, 'profile'));
app.on('window-all-closed', () => {});
const watchdog = setTimeout(() => { console.error('Browser showcase timed out'); app.exit(1); }, 35000);
const model = 'DeepSeek V4 Flash';
e.settings.getSettings = () => ({ providers: { demo: { models: [model] } }, defaultProvider: 'demo' });
e.auth.listAllProviders = () => [{ id: 'demo', name: 'Demo', configured: true }];
fs.writeFileSync(path.join(e.dir, 'settings.json'), JSON.stringify(e.settings.getSettings()));
const workspace = path.join(e.dir, 'Atlas');
fs.mkdirSync(workspace);

async function until(check, label) {
  for (let i = 0; i < 160; i++) { const value = await check(); if (value) return value; await delay(25); }
  throw Error('Timed out: ' + label);
}
class DemoBridge extends Bridge {
  constructor(options) { super(options); this.backendId = 'ash'; }
  frame(name, payload = {}) { this.emit('event', { name, payload }); }
  async ready() { this.frame('agent:info', { name: 'ash', provider: 'demo', model, contextWindow: 128000, modalities: ['text','image'] }); }
  getModels() { return { models: [{ model, provider: 'demo', modalities: ['text','image'] }], active: null }; }
  getProviderCatalog() { return { providers: [{ name: 'demo', models: [{ id: model }] }] }; }
  async submit() { throw Error('This capture fixture does not submit model requests'); }
}
async function capture(win, child) {
  // WebContents captures only its renderer. Combine the real guest pixels at
  // its native bounds (no DOM replacement, no fabricated browser chrome).
  const rect = child.getBounds();
  const { width, height } = await win.webContents.executeJavaScript('({width:innerWidth,height:innerHeight})');
  assert(rect.x > 0 && rect.y >= 0 && rect.x + rect.width <= width && rect.y + rect.height <= height);
  const pixels = async (wc, w, h) => {
    const image = await wc.capturePage();
    assert(!image.isEmpty(), 'Empty renderer image');
    return image.resize({ width: w, height: h }).toBitmap({ scaleFactor: 1 });
  };
  const base = await pixels(win.webContents, width, height);
  const guest = await pixels(child.webContents, rect.width, rect.height);
  const row = rect.width * 4;
  assert.equal(guest.length, row * rect.height);
  assert.equal(base.length, width * height * 4);
  for (let y = 0; y < rect.height; y++) guest.copy(base, ((rect.y + y) * width + rect.x) * 4, y * row, (y + 1) * row);
  return nativeImage.createFromBitmap(base, { width, height });
}
function write(name, image) {
  const file = path.join(output, `showcase-browser-${name}-v${version}-zh.jpg`);
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(file, image.toJPEG(92), { flag: 'wx' });
  console.log(`${file} ${JSON.stringify(image.getSize())}`);
}

app.whenReady().then(async () => {
  let win, hub;
  let status = 1;
  const service = createBrowserPages({ electron, resolvePublic: async (_partition, host) => host === 'atlas.example',
    notify: id => { if (win && !win.isDestroyed()) win.webContents.send('desktop:browser-changed', id); } });
  try {
    modules['./extensions/installed.js'] = await import('../dist/extensions/installed.js');
    const bridges = new Map();
    hub = e.hub().startHub({ host: '127.0.0.1', port: 0, webRoot: path.join(root, 'web'),
      enableBrowserPages: service.enable,
      makeBridge: opts => { const bridge = new DemoBridge(opts); bridges.set(opts.sessionId, bridge); return bridge; } });
    if (!hub.server.listening) await once(hub.server, 'listening');
    const base = `http://127.0.0.1:${hub.server.address().port}`;
    const api = async (route, method = 'GET', value) => {
      const r = await fetch(base + route, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
      if (!r.ok) throw Error(`${route} (${r.status}): ${await r.text()}`);
      return r.json();
    };
    const plugin = (await api('/api/plugins')).plugins.find(p => p.manifest?.id === 'ashub-browser-automation');
    assert(plugin?.bundled && !plugin.enabled && !plugin.autoApprove);
    await api('/api/plugins', 'PUT', { id: plugin.id, enabled: true });
    const create = async title => {
      const { instanceId } = await api('/sessions', 'POST', { cwd: workspace, kind: 'agent' });
      await api(`/${instanceId}/title`, 'POST', { title }); return instanceId;
    };
    const id = await create('网页发布核对');
    const team = await create('发布协调');
    await api('/api/projects', 'POST', { action: 'create', name: 'Atlas 产品发布', cwd: workspace, add: [id, team] });
    const trusted = event => isTrustedDesktopEvent(event, BrowserWindow, base);
    ipcMain.handle('get-update-mode', () => ({ manual: true }));
    ipcMain.handle('check-for-update', () => ({ available: false }));
    ipcMain.handle('desktop:background:get', () => ({ enabled: false }));
    ipcMain.handle('desktop:background:set', () => ({ enabled: false }));
    ipcMain.handle('focus-window', () => {});
    ipcMain.handle('desktop:browser-status', (event, id) => trusted(event) ? service.status(id) : null);
    ipcMain.on('desktop:browser-layout', (event, id, bounds) => { if (trusted(event)) service.mount(win, id, bounds); });
    ipcMain.on('desktop:browser-control', (event, id, action, pageId) => { if (trusted(event)) service.control(id, action, pageId); });
    session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*','https://*/*'] }, ({ url }, done) => done({ cancel: new URL(url).origin !== base }));
    win = new BrowserWindow({ show: false, width: 1440, height: 760, useContentSize: true, paintWhenInitiallyHidden: true,
      webPreferences: { preload: path.join(root, 'electron/preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const js = code => win.webContents.executeJavaScript(code);
    await win.loadURL(base);
    await js(`localStorage.setItem('ash.lang', 'zh'); localStorage.setItem('ash-theme', 'light'); localStorage.setItem('ash.sidebar-width', '210'); localStorage.setItem('ash.browser.width-ratio', '.47');`);
    await win.loadURL(`${base}/${id}/`);
    win.showInactive();
    win.setContentSize(1440, 760);
    const clientState = () => js("({hidden:document.hidden,width:innerWidth,height:innerHeight,stream:!!document.querySelector('session-view:not([hidden]) .session-stream')})");
    try { await until(async () => { const state = await clientState(); return !state.hidden && state.width === 1440 && state.stream; }, 'isolated client visible'); }
    catch (error) { throw Error(error.message + ': ' + JSON.stringify(await clientState())); }

    // Only this exact synthetic HTTPS document can load in the isolated guest.
    // The in-process handler only has fixture bytes; it never proxies requests.
    const partition = 'persist:ashub-browser-' + createHash('sha256').update(id + '\0' + site).digest('hex');
    const guestSession = session.fromPartition(partition);
    guestSession.protocol.handle('https', request => request.url === demoURL
      ? new Response(demoHTML, { headers: { 'Content-Type': 'text/html; charset=utf-8' } }) : Response.error());
    const approvals = [];
    const browser = service.bind(id, plugin.id, async preview => {
      approvals.push(preview);
      return preview.browser?.action === 'open' && preview.browser.origin === site &&
        preview.items[0]?.fields[0]?.value === demoURL;
    }, workspace);
    const tools = new Map();
    const { default: activate } = await import('../examples/extensions/browser-automation/index.mjs');
    activate({ services: { browserPages: browser }, agent: { registerTool: t => tools.set(t.name, t), registerInstruction() {}, adviseInstruction() {} },
      bus: { onPipe() {} }, onDispose() {} });
    const bridge = bridges.get(id);
    const query = `打开 Atlas 1.8 的发布说明，帮我确认还有哪项没通过。\n${demoURL}`;
    const reply = '## 发布前还差一步\n\n**Atlas 1.8 暂不发布。** 页面显示两项已通过，发布审批仍待确认。\n\n- **已通过**：登录与会话恢复、未发送草稿保留。\n- **待确认**：发布审批，通过后再安排上线。\n\n我只读取了 [发布概览](' + demoURL + ')，没有提交审批。';
    bridge.messages = [{ role: 'user', content: query }];
    bridge.frame('agent:query', { query }); bridge.frame('agent:processing-start');
    const read = async (name, args) => {
      const payload = { toolCallId: name, name, kind: 'read', rawInput: args };
      bridge.frame('agent:tool-started', payload);
      const result = await tools.get(name).execute(args);
      assert.equal(result.isError, false, result.content);
      bridge.frame('agent:tool-completed', { ...payload, rawOutput: result.content, exitCode: 0 });
      return JSON.parse(result.content);
    };
    await read('browser_open', { url: demoURL });
    const observation = await read('browser_observe', { contains: '发布审批' });
    assert(observation.items.some(item => item.name.includes('发布审批'))); assert.equal(approvals.length, 1);
    const child = () => win.contentView.children.find(view => view.webContents.id === service.status(id)?.pageId);
    await until(child, 'native guest mounted');
    await js("document.querySelector('.browser-keep').click()");
    await until(() => service.status(id)?.keepOpen, 'keep page enabled in the pane');
    bridge.messages.push({ role: 'assistant', content: reply });
    bridge.frame('agent:response-segment', { text: reply }); bridge.frame('agent:response-done'); bridge.frame('agent:processing-done');
    service.turnSettled(id);
    await until(() => js(`document.querySelector('.browser-pane').dataset.layout === 'split' &&
      document.querySelector('session-view:not([hidden]) .agent-reply')?.textContent.includes('发布前还差一步') &&
      Number(getComputedStyle(document.getElementById('page-loader')).opacity) === 0 &&
      Number(getComputedStyle(document.querySelector('.live-wrap')).opacity) === 1`), 'split view and fully painted conversation');
    assert.equal(await child().webContents.executeJavaScript("document.querySelector('h1').textContent"), 'Atlas 1.8');
    const settle = async () => {
      await js('document.fonts.ready.then(()=>{document.activeElement?.blur();return true})');
      await child().webContents.executeJavaScript('document.fonts.ready.then(()=>true)');
      await js('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    };
    await settle();
    write('split', await capture(win, child()));

    // Show the real manual-control state in the narrow-screen detail crop.
    await js("document.querySelector('.browser-mode').click()");
    await until(() => js("document.querySelector('.browser-mode').textContent==='交还给助手'"), 'manual handover visible');
    assert.equal(service.status(id).manual, true);
    await settle();
    const image = await capture(win, child());
    const bounds = child().getBounds();
    const top = await js("Math.floor(document.querySelector('.browser-pane header').getBoundingClientRect().top)");
    const bottom = await child().webContents.executeJavaScript("Math.ceil(document.querySelector('footer').getBoundingClientRect().bottom + 20)");
    write('detail', image.crop({ x: bounds.x, y: top, width: bounds.width, height: Math.min(bounds.height, bottom) + bounds.y - top }));
    status = 0;
  } catch (error) { console.error(error); }
  finally {
    try { service.close(); win?.destroy(); await hub?.shutdown(); }
    catch (error) { console.error(error); status = 1; }
    clearTimeout(watchdog); app.exit(status);
  }
}).catch(error => { console.error(error); app.exit(1); });
