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
  // Browser navigation can activate a saved tab before the startup inventory resolves.
  await js(`sessionStorage.setItem('ash.open-tabs', '${JSON.stringify([id, empty])}')`);
  hold = '/sessions';
  await win.loadURL(base);
  await wait('!!window.__ash && !!customElements.get("session-view")');
  await js(`history.replaceState({sessionId:'${id}'}, '', '/${id}/'); history.pushState({}, '', '/'); history.back()`);
  await wait(`window.__ash.activeSessionId.value === '${id}'`);
  await js(`window.__ash.closeTab('${id}')`);
  release('');
  await wait(`import('/js/session-manager.js').then(m => m.startupReady.peek())`);
  assert.deepEqual(await js(`window.__ash.openTabs.peek()`), [empty], 'late startup inventory must not reopen a closed tab');
  assert.equal(await js(`window.__ash.sessions.has('${id}')`),false);
  console.log('PASS startup: back and close before inventory keeps only the unaffected saved tab');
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

  // Closing a tab keeps its live session accessible through Back. Archiving it does not.
  await js(`window.__ash.openTab('${empty}')`);
  await wait(`!!${streamEmpty}`);
  const back = () => js(`new Promise(resolve => {
    window.addEventListener('popstate', () => requestAnimationFrame(() => resolve(true)), { once: true });
    history.back();
  })`);
  const state = () => js(`({active: window.__ash.activeSessionId.peek(), path: location.pathname,
    tabs: window.__ash.openTabs.peek(), view: window.__ash.sessions.has('${empty}')})`);
  const neighbor = { active: id, path: `/${id}/`, tabs: [id], view: false };
  await js(`window.__ash.closeTab('${empty}')`);
  assert.deepEqual(await state(), neighbor);
  await back();
  await wait(`!!${streamEmpty}`);
  assert.deepEqual(await state(), {active: empty, path: `/${empty}/`, tabs: [id, empty], view: true});
  const archive = `document.querySelector('#sessions [data-session-id="${empty}"] .session-archive-btn')`;
  await wait(`!!${archive}`);
  await js(`${archive}.click(); ${archive}.click()`);
  await wait(`!${archive} && window.__ash.activeSessionId.peek() === '${id}'`);
  assert.ok((await (await fetch(base + '/api/sessions/archived')).json()).some(row => row.id === empty));
  assert.deepEqual(await state(), neighbor);
  await back();
  await wait(`location.pathname === '/${id}/' || window.__ash.sessions.has('${empty}')`);
  assert.deepEqual(await state(), neighbor, 'Back must not recreate an archived tab');
  console.log('PASS startup: Back reopens live but not archived tabs');
}).catch(error => { console.error(error); process.exitCode = 1; }).finally(async () => {
  win?.destroy();
  await hub?.shutdown();
  clearTimeout(timeout);
  app.exit(process.exitCode || 0);
});
