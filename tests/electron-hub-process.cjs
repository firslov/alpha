// After npm run build: electron tests/electron-hub-process.cjs
// Exercise the real desktop runtime without granting native shell capabilities
// to a child. Only readiness and graceful shutdown cross the private channel.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

async function worker() {
  const { parentPort } = process;
  const dir = process.env.AGENT_SH_HOME;
  assert(dir && path.basename(dir).startsWith('alpha-hub-process-') && fs.existsSync(path.join(dir, 'fixture')));
  const { prepareDesktopHub } = await import('../dist/host-runtime.js');
  const launch = await prepareDesktopHub({ webRoot: path.resolve(__dirname, '../web'), port: 0 }, {
    async beforeTypeScript() { fs.appendFileSync(path.join(dir, 'loader-events'), 'prepare\n'); },
  });
  const hub = launch();
  if (!hub.server.listening) await once(hub.server, 'listening');
  const { address, port } = hub.server.address();
  assert.equal(address, '127.0.0.1');
  parentPort.once('message', async ({ data }) => {
    try {
      assert.equal(data, 'shutdown');
      await hub.shutdown();
      process.exit(0);
    } catch (error) { console.error(error); process.exit(1); }
  });
  parentPort.postMessage({ port, pid: process.pid });
}

async function test() {
  const { app, BrowserWindow, utilityProcess } = require('electron');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-hub-process-'));
  fs.writeFileSync(path.join(dir, 'fixture'), '');
  app.setPath('userData', path.join(dir, 'app'));
  app.on('window-all-closed', () => {});
  await app.whenReady();
  let child, exited, win;
  const watchdog = setTimeout(() => { console.error('Hub process timed out'); child?.kill(); app.exit(1); }, 35000);
  async function start() {
    assert(!child);
    const env = { HOME: dir, USERPROFILE: dir, AGENT_SH_HOME: dir, ASHUB_UNDER: '1', AGENT_SH_UNDER_HUB: '1' };
    for (const k of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'PATH']) if (process.env[k]) env[k] = process.env[k];
    const begin = performance.now();
    child = utilityProcess.fork(__filename, [], { env, cwd: dir });
    exited = once(child, 'exit').then(([code]) => code);
    const ready = await Promise.race([once(child, 'message').then(([msg]) => msg),
      exited.then(code => { throw Error('Premature worker exit ' + code); })]);
    assert.equal(ready.pid, child.pid); assert.notEqual(ready.pid, process.pid);
    assert(Number.isInteger(ready.port) && ready.port > 0);
    console.log('Hub fork to listening (ms):', Math.round(performance.now() - begin));
    return `http://127.0.0.1:${ready.port}`;
  }
  async function stop(crash = false) {
    if (crash) assert(child.kill()); else child.postMessage('shutdown');
    const code = await exited;
    child = null;
    if (!crash) assert.equal(code, 0);
  }
  async function sessions(base, options) {
    const response = await fetch(base + '/sessions', options);
    assert(response.ok, `sessions: HTTP ${response.status}`);
    return response.json();
  }
  try {
    const base = await start();
    assert.deepEqual(await sessions(base), []);
    const catalog = await fetch(`${base}/api/plugins`);
    assert.equal(catalog.status, 200);
    assert(!(await catalog.json()).plugins.some(p => p.manifest?.id === 'ashub-browser-automation'));
    const features = await fetch(`${base}/api/extensions`);
    const browser = (await features.json()).features.find(f=>f.capabilities?.includes('browser-pages'));
    assert(browser && !browser.enabled && browser.state !== 'active');
    const enable = await fetch(`${base}/api/plugins`, { method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Ashub-Local': '1' },
      body: JSON.stringify({ id: browser.pluginId, enabled: true }) });
    assert.equal(enable.status, 400);
    assert.match(await enable.text(), /Unsupported host capability: browser-pages/);
    const { instanceId } = await sessions(base, { method: 'POST', body: JSON.stringify({ cwd: dir, kind: 'agent' }) });
    assert.match(instanceId, /^[0-9a-f]+$/);
    win = new BrowserWindow({ show: false, webPreferences: { sandbox: true, nodeIntegration: false } });
    await win.loadURL(base);
    assert(await win.webContents.executeJavaScript('!!document.querySelector("#page-loader")'));
    win.destroy(); win = null;
    assert.deepEqual((await sessions(base)).map(x => x.instanceId), [instanceId]);
    await stop();
    // Seed the durable tree only while there is no writer. No live provider calls.
    const { SessionStore } = await import('../dist/history/session-store.js');
    const file = path.join(dir, 'hub-sessions', `${instanceId}.jsonl`);
    const store = new SessionStore(file, fs.existsSync(file) ? {} : { create: { sessionId: instanceId, cwd: dir } });
    const [entryId] = await store.appendMessages([{role:'user', content:'fixture question'}, {role:'assistant', content:'fixture answer'}]);
    await store.seal();
    async function replay() {
      const url = await start();
      assert.deepEqual((await sessions(url)).map(x => x.instanceId), [instanceId]);
      const begin = performance.now();
      const stream = await fetch(`${url}/events?subs=${instanceId}:all`, {signal:AbortSignal.timeout(8000)});
      assert.equal(stream.status, 200);
      let frames = '';
      for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
        frames += chunk;
        if (frames.includes('hub:replay-done')) break;
      }
      assert.match(frames, /fixture question.*fixture answer.*hub:replay-done/s);
      console.log('First session: subscribe to SSE replay (ms):', Math.round(performance.now() - begin));
      // An unconfigured provider must not accept a rewind on a detached tree.
      const rewind = await fetch(`${url}/${instanceId}/context/rewind-to-turn`, {
        method: 'POST', body: JSON.stringify({ entryId }),
      });
      assert.equal(rewind.status, 409);
      assert.match(await rewind.text(), /read-only until a model is available/);
    }
    await replay();
    await stop(true); // terminate only our isolated utility; parent must remain responsive
    await replay();
    await stop();
    const events = path.join(dir, 'loader-events');
    assert(!fs.existsSync(events), 'ordinary history replay must not start a TS loader');
    const extensions = path.join(dir, 'extensions');
    fs.mkdirSync(extensions, { recursive: true });
    fs.writeFileSync(path.join(extensions, 'check.ts'), `
      import fs from 'node:fs';
      export default function activate(ctx: any) {
        fs.appendFileSync(new URL('../loader-events', import.meta.url), 'active\\n');
      }`);
    await replay();
    await stop();
    assert.equal(fs.readFileSync(events, 'utf8'), 'prepare\nactive\n');
    console.log('PASS independent Hub: isolated PID, windowless operation, graceful restart, forced exit, SSE replay and lazy TS plugin');
  } finally {
    clearTimeout(watchdog);
    win?.destroy();
    if (child) { child.kill(); await exited; }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

if (process.parentPort) worker().catch(error => { console.error(error); process.exit(1); });
else test().then(() => require('electron').app.exit(0), error => { console.error(error); require('electron').app.exit(1); });
