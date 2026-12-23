// Run with node_modules/.bin/electron tests/electron-startup.cjs
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { env, Bridge, root, path } = require('./harness.cjs');
const e = env();
process.env.AGENT_SH_HOME = e.dir;
app.setPath('userData', path.join(e.dir, 'browser'));
app.on('window-all-closed', () => {});
let win, hub;
const timeout = setTimeout(() => { console.error('Startup test timed out'); app.exit(1); }, 30000);

app.whenReady().then(async () => {
  const h = e.load('src/hub.ts', 'export const fixture={startHub,owners:_replayOwners,rebuildReplay,routeEvent};').fixture;
  const profile = process.env.ALPHA_PROFILE_UI === '1';
  const webRoot = (profile && process.env.ALPHA_PROFILE_WEB_ROOT) || path.join(root, 'web');
  hub = h.startHub({ host: '127.0.0.1', port: 0, webRoot, makeBridge: o => new Bridge(o) });
  if (!hub.server.listening) await once(hub.server, 'listening');
  const base = 'http://127.0.0.1:' + hub.server.address().port;
  const create = async () => (await (await fetch(base + '/sessions', {
    method: 'POST', body: JSON.stringify({ cwd: e.dir, kind: 'agent' }),
  })).json()).instanceId;
  const id = await create(), empty = await create();
  const s = h.owners.get(id);
  const messages = [{ role: 'user', content: 'startup fixture' }, { role: 'assistant', content: 'saved answer' }];
  await h.rebuildReplay(s, messages, await s.store.appendMessages(messages));

  win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  const js = code => win.webContents.executeJavaScript(code);
  const wait = async code => {
    for (let i = 0; i < 160; i++) {
      if (await js(code)) return;
      await delay(25);
    }
    throw Error('Timed out: ' + code);
  };
  let hold = '', fail = false;
  const pending = [];
  win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, ({ url }, done) => {
    const u = new URL(url);
    if (u.origin !== base || (fail && u.pathname === '/sessions')) return done({ cancel: true });
    if (hold === u.pathname) pending.push(done);
    else done({});
  });
  const release = next => {
    hold = next;
    assert.ok(pending.length, 'expected held requests');
    for (const done of pending.splice(0)) done({});
  };
  const loader = `document.querySelector('#page-loader:not(.hidden)')`;
  const welcome = `document.querySelector('#no-session-empty:not([hidden])')`;
  const streamEmpty = `document.querySelector('session-view:not([hidden]) .stream-empty:not([hidden])')`;
  if (profile) {
    // Warm Hub, real Chromium, synthetic turns only. No platform-dependent thresholds in CI.
    const results = {};
    const sample = (metric, value) => (results[metric] ??= []).push(Math.round(value));
    for (const [name, route] of [['home', '/'], ['restore', `/${id}/`]]) {
      for (let i = 0; i < 6; i++) {
        const begin = performance.now();
        await win.loadURL(base + route);
        await js(`new Promise(resolve => {
          const el=document.getElementById('page-loader');
          function check(){
            if(getComputedStyle(el).visibility==='hidden' && ${name === 'home' ? `!!${welcome}` : `document.querySelector('session-view')?.innerText.includes('saved answer')`}) resolve(true);
            else requestAnimationFrame(check);
          }
          check();
        })`);
        if (i) sample(name + 'Ms', performance.now() - begin);
      }
    }
    const emit = (name,payload={}) => h.routeEvent(s,{name,payload});
    for(let i=0;i<6;i++) {
      const start = performance.now();
      emit('agent:query',{query:'profile'}); emit('agent:processing-start');
      for(let n=0;n<100;n++) emit('agent:response-chunk',{blocks:[{type:'text',text:`sample-${i}-${n} `}]});
      emit('agent:processing-done');
      await js(`new Promise(resolve => {
        const view=document.querySelector('session-view'), observer=new MutationObserver(check);
        function check(){ if(view.textContent.includes('sample-${i}-99')){observer.disconnect();resolve(true);} }
        observer.observe(view,{childList:true,subtree:true,characterData:true});check();
      })`);
      if(i) sample('streamMs', performance.now()-start);
      await delay(80);
    }
    const measure = () => app.getAppMetrics().find(p=>p.pid===win.webContents.getOSProcessId());
    await delay(1500);
    for(let i=0;i<5;i++) {
      const first = measure(); await delay(1000); const last = measure();
      sample('workingSetKiB', last.memory.workingSetSize);
      sample('idleCpuMsPerSec', 1000*(last.cpu.cumulativeCPUUsage-first.cpu.cumulativeCPUUsage));
    }
    const medians = Object.fromEntries(Object.entries(results).map(([k,v])=>[k,[...v].sort((a,b)=>a-b)[2]]));
    console.log(JSON.stringify({results,medians}));
    return;
  }
  await win.loadURL(base);
  await wait(`!${loader} && !!${welcome}`); // inventory alone must not select a session
  await js(`sessionStorage.setItem('ash.open-tabs', '${JSON.stringify([id])}')`);
  for (const route of ['/', `/${id}/`]) {
    hold = '/sessions';
    await win.loadURL(base + route);
    await wait('!!window.__ash');
    await delay(450); // past the old loader dismissal
    assert.ok(await js(`!!${loader} && !${welcome} && !${streamEmpty} && ${loader}.offsetHeight > 0`));
    release('/events');
    await wait(`window.__ash.activeSessionId.value === '${id}'`);
    await delay(950); // past the empty replay fallback and loader dismissal
    assert.ok(await js(`!!${loader} && !${welcome} && !${streamEmpty}`));
    release('');
    await wait(`!${loader} && document.querySelector('session-view:not([hidden])').innerText.includes('saved answer')`);
    assert.ok(await js(`!${welcome} && !${streamEmpty}`));
    await js(`sessionStorage.removeItem('ash.open-tabs')`);
  }
  await win.loadURL(base + `/${empty}/`);
  await wait(`!${loader} && !${welcome} && !!${streamEmpty}`);
  await js(`sessionStorage.removeItem('ash.open-tabs')`);
  fail = true;
  await win.loadURL(base);
  await wait(`!${loader} && !!${welcome} && !!document.querySelector('#no-session-cta').offsetHeight`);
  fail = false;
  hold = '/events';
  await win.loadURL(base + `/${id}/`);
  await wait(`window.__ash?.activeSessionId.value === '${id}'`);
  // Simulate retry exhaustion without waiting through exponential backoff.
  await js(`import('/js/session-manager.js').then(m => { m.globalConnState.value = 'failed'; })`);
  await wait(`!${loader} && !${welcome} && !!document.querySelector('#connection-retry').offsetHeight`);
  hold = '';
  await js(`document.querySelector('#connection-retry').click()`);
  for (const done of pending.splice(0)) done({ cancel: true });
  await wait(`document.querySelector('session-view').innerText.includes('saved answer')`);
  // Drop the established SSE stream and delay the next replay after its
  // starting frame. A quiet gap must not turn saved history into a new chat.
  const view = `document.querySelector('session-view:not([hidden])')`;
  await wait(`${view}._replayWireDone && !${view}.state.replaying`);
  const resume = Promise.withResolvers();
  const ensure = s._ensureBridge;
  s._ensureBridge = () => resume.promise;
  try {
    assert.equal(s.sseClients.size, 1);
    for (const client of s.sseClients) client.end();
    await wait(`!${view}._replayWireDone && ${view}.state.replaying`);
    await delay(850);
    const state = await js(`({ empty: !!${streamEmpty}, replaying: ${view}.state.replaying, loading: !${view}.loadingEl.hidden })`);
    console.log('Delayed reconnect:', state);
    assert.deepEqual(state, { empty: false, replaying: true, loading: true });
  } finally {
    s._ensureBridge = ensure;
    resume.resolve();
  }
  await wait(`${view}._replayWireDone && !${view}.state.replaying && ${view}.innerText.includes('saved answer')`);
  assert.equal(await js(`${view}.innerText.split('saved answer').length - 1`), 1);
  assert.ok(await js(`!${streamEmpty} && ${view}.loadingEl.hidden`));
  console.log('PASS startup: empty root, delayed tab and URL restore, empty replay, failed inventory, connection retry, slow reconnect');
}).catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  win?.destroy();
  await hub?.shutdown();
  clearTimeout(timeout);
  app.exit(process.exitCode || 0);
});
