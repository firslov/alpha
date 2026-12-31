const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { env, Bridge, fs, path, root } = require('./harness.cjs');

const fixture = env();
app.setPath('userData', path.join(fixture.dir, 'browser'));
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => app.exit(1), 30000);

app.whenReady().then(async () => {
  let hub, win;
  try {
    let starts = 0, firstBridge;
    hub = fixture.hub().startHub({
      host: '127.0.0.1', port: 0, webRoot: path.join(root, 'web'),
      makeBridge: opts => {
        const bridge = Object.assign(new Bridge(opts), { backendId: 'ash' });
        firstBridge ??= bridge;
        return bridge;
      },
      makeAntigravityBridge: opts => {
        if (++starts === 1) throw Error('Fixture: Google sign-in required');
        return Object.assign(new Bridge(opts), { backendId: 'acp', readOnlyContext: true });
      },
    });
    await once(hub.server, 'listening');
    const base = 'http://127.0.0.1:' + hub.server.address().port;
    const api = async (route, body) => {
      const res = await fetch(base + route, {
        method: body ? 'POST' : 'GET',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      assert(res.ok, route + ': ' + res.status);
      return res.json();
    };
    const empty = await api('/sessions', { cwd: fixture.dir });
    const existing = await api('/sessions', { cwd: fixture.dir });
    await api('/api/projects', { action: 'create', name: 'Fixture', cwd: fixture.dir, add: [existing.instanceId] });
    const preload = path.join(fixture.dir, 'preload.cjs');
    fs.writeFileSync(preload, `
      const ignore = () => {};
      require('electron').contextBridge.exposeInMainWorld('electronAPI', {
        pickDirectory: async () => ({ cancelled: true }),
        onUpdateAvailable: ignore, onUpdateDownloadProgress: ignore, onUpdateDownloaded: ignore, onUpdateError: ignore,
      });
    `);
    win = new BrowserWindow({
      show: false, width: 1180, height: 850,
      webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false, preload },
    });
    win.webContents.on('console-message', event => { if (event.level === 'error') console.error('renderer:', event.message); });
    const js = expression => win.webContents.executeJavaScript(expression);
    const wait = async expression => {
      for (let i = 0; i < 160; i++) {
        if (await js(expression)) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      const state = await js(`[...window.__ash.sessions.values()].map(s=>({id:s.id,kind:s.kind,hasHistory:s.hasHistory,replaying:s.state.replaying}))`);
      throw Error('UI timeout: ' + expression + ' ' + JSON.stringify(state));
    };
    const identity = {provider:'codex', model:'fast-fixture'};
    const info = payload => firstBridge.emit('event', {name:'agent:info', payload});
    info({...identity, codexFast:true});
    info({...identity, modalities:['text']});
    await win.loadURL(base + '/' + empty.instanceId + '/');
    const fastIcon = "document.querySelector('#form .cm-fast svg')?.getBoundingClientRect().width > 0";
    await wait(`window.__ash?.sessions.get('${empty.instanceId}')?.state.replaying === false`);
    assert(await js(fastIcon), 'Fast is visible on restore before opening the picker');
    info({...identity, modalities:['text','image']});
    await wait(`window.__ash.sessions.get('${empty.instanceId}').agentInfo.modalities.includes('image')`);
    assert(await js(fastIcon), 'same-model capability refresh retains Fast');
    info({provider:'gemini',model:'gemini-fixture'});
    await wait(`!(${fastIcon})`);
    await js(`(async () => {
      (await import('/js/i18n.js')).setLang('zh');
      const original = window.fetch;
      const catalog = () => ({providers:[{name:'gemini',models:[{id:'gemini-fixture'}]},
        ...(window.fastFixture ? [{name:'codex',models:[{id:'fast-fixture'}]}] : []),
        window.discoveryFailed ? {name:'antigravity',models:[],unavailable:true,unavailableCode:window.failureCode || 'login_required',
          cachedModelIds:window.failureCode ? ['antigravity/gemini-4-hydrogen'] : []} :
          {name:'antigravity',defaultModel:'antigravity/gemini-flash',models:[
            {id:'antigravity/gemini-4-hydrogen',modalities:['text','image'],thinkingLevels:['low','medium','high','xhigh']},
            {id:'antigravity/gemini-flash',modalities:['text','image']}]}]});
      window.retiredRequests = [];
      window.fetch = (url, options) => {
        const path = new URL(url.url ?? url, location.href).pathname;
        if (/[/]sa-(types|model|budget|custom)([/]|$)/.test(path)) window.retiredRequests.push(path);
        if (url === '/api/models?refresh=1') {
          if (window.discoveryFailed && !window.failureCode) window.failureCode = 'session_new_timeout';
          else window.discoveryFailed = false;
        }
        else if (url !== '/api/models') return original(url, options);
        return Promise.resolve(Response.json(catalog()));
      };
      window.restoreModelFetch = () => { window.fetch = original; };
      (await import('/js/sse.js')).setModelCache(catalog());
    })()`);
    const shown = selector => `!!document.querySelector(${JSON.stringify(selector)})?.getClientRects().length`;
    for (const [selector, label] of [['#project-create', '新建项目'], ['#sidebar-create', '新建会话']]) {
      assert(await js(shown(selector)));
      assert.equal(await js(`document.querySelector('${selector}').getAttribute('aria-label')`), label);
      assert.equal(await js(`document.querySelector('${selector}').title`), label);
    }
    assert(await js(shown('#sidebar-search-toggle')));
    await js("document.querySelector('#project-create').click()");
    await wait("document.querySelector('dialog[open] h2')?.textContent==='新建项目'");
    await js("document.querySelector('dialog[open]').close()");
    await wait("!document.querySelector('dialog')");
    assert(await js(`(() => {
      const picker = document.querySelector('#ordinary-toggle').getBoundingClientRect();
      const plus = document.querySelector('#sidebar-create').getBoundingClientRect();
      const search = document.querySelector('#sidebar-search-toggle').getBoundingClientRect();
      return picker.right <= search.left && search.right <= plus.left && plus.width === search.width && plus.height === search.height;
    })()`));

    win.setContentSize(390, 850);
    // A new innerWidth can be visible before the overlay media-query listener runs.
    await wait("innerWidth === 390 && document.querySelector('.app').classList.contains('sidebar-collapsed')");
    await js("document.getElementById('sidebar-toggle').click()");
    await wait("!document.querySelector('.app').classList.contains('sidebar-collapsed')");
    await js(`(() => {
      const originalFetch = window.fetch;
      window.restoreCreationFetch = () => { window.fetch = originalFetch; };
      window.fetch = (url, options) => {
        if (url !== '/sessions' || options?.method !== 'POST') return originalFetch(url, options);
        window.creationFailed = true;
        return Promise.resolve(new Response('Fixture: creation failed', { status: 503 }));
      };
      document.getElementById('sidebar-create').click();
    })()`);
    await wait("window.creationFailed && !document.getElementById('sidebar-create').disabled");
    assert(await js("!document.querySelector('.app').classList.contains('sidebar-collapsed')"),
      'failed creation leaves the narrow sidebar open for retry');
    await js('window.restoreCreationFetch()');
    win.setContentSize(1180, 850);
    await wait('innerWidth === 1180');

    const chip = "document.querySelector('#form .usage-model-balance')";
    const picker = '.model-dropdown:not([hidden])';
    const special = picker + ' .model-antigravity';
    const agentModel = picker + ' [data-provider=antigravity][data-model="antigravity/gemini-flash"]';
    const legacy = picker + ' [data-model=antigravity-auto]';
    const retry = picker + ' .model-antigravity-retry';
    assert.deepEqual(await js(`(async () => {
      const config = await import('/js/config-panel.js');
      const keys = await config.loadProviderCatalog({ force: true });
      return keys.providers.map(p => p.name);
    })()`), ['gemini'], 'API key forms must exclude the Google sign-in provider');
    const searchStatus = () => js(`document.querySelector('${picker} .model-search-empty').textContent`);
    const openPicker = async id => {
      await wait(`window.__ash.sessions.get('${id}')?.hasHistory === false && !window.__ash.sessions.get('${id}')?.state.replaying`);
      await wait(`${chip} && !${chip}.hidden && !${chip}.disabled`);
      // HTMLElement.click() skips focus; model the focused button activation so
      // a pending composer refocus from the tab switch cannot cancel this open.
      await js(`(() => { const button = ${chip}; button.focus(); button.click(); })()`);
      await wait(shown(picker));
    };
    // Sample a visibly painted frame, not just the geometry after the menu
    // animation has finished. A transform animation must not undo anchoring.
    win.setContentSize(390, 850);
    await wait('innerWidth === 390');
    await js(`(() => {
      if (!document.querySelector('.app').classList.contains('sidebar-collapsed')) document.getElementById('sidebar-toggle').click();
      const style = document.createElement('style');
      style.id = 'fixture-sample-model-animation';
      style.textContent = '.model-dropdown { animation-play-state: paused !important }';
      document.head.append(style);
    })()`);
    await openPicker(empty.instanceId);
    const midpoint = await js(`(() => {
      const menu = document.querySelector('${picker}');
      const animation = menu.getAnimations().find(item => item.animationName === 'composer-menu-in');
      animation.currentTime = animation.effect.getTiming().duration * 0.6;
      const bounds = menu.getBoundingClientRect();
      return { top:bounds.top, bottom:bounds.bottom, anchorTop:${chip}.getBoundingClientRect().top,
        opacity:Number(getComputedStyle(menu).opacity), height:innerHeight };
    })()`);
    assert(midpoint.opacity > 0.5, 'inspect a visible frame');
    assert(midpoint.top >= 0 && midpoint.bottom <= Math.min(midpoint.anchorTop, midpoint.height), JSON.stringify(midpoint));
    await js(`document.body.dispatchEvent(new MouseEvent('click',{bubbles:true}));document.getElementById('fixture-sample-model-animation').remove();`);
    await wait(`!(${shown(picker)})`);
    win.setContentSize(1180, 850);
    await wait('innerWidth === 1180');
    console.log('PASS visible narrow picker stays anchored above the model chip throughout entry');

    // Hold the account lookup until after the first paint and close/reopen.
    await js(`(async()=>{
      const pickerModule = await import('/js/sse.js');
      const original = window.fetch;
      const cached = await (await original('/api/models')).json();
      const provider = cached.providers.find(p=>p.name==='antigravity');
      provider.models = [{id:'antigravity-auto'}];
      delete provider.defaultModel;
      window.discoveryFailed = true;
      window.pendingSnapshot = {...cached, localModelsRefreshAt:0};
      pickerModule.setModelCache(window.pendingSnapshot);
      window.fetch=(url,options)=>url==='/api/models' ? new Promise(resolve=>{
        window.finishCatalog=()=>{window.fetch=original;resolve(original(url,options));};
      }) : original(url,options);
    })()`);
    await openPicker(empty.instanceId);
    assert(!await js(`!!document.querySelector('${legacy}')`));
    assert(!await js(shown(retry)), 'pending discovery is not failure');
    await js(`document.body.dispatchEvent(new MouseEvent('click',{bubbles:true}))`);
    await openPicker(empty.instanceId);
    await js(`(async()=>{
      const mod = await import('/js/sse.js');
      const finishOld = window.finishCatalog;
      window.finishCatalog = undefined;
      mod.invalidateModelCache();
      document.dispatchEvent(new CustomEvent('ash:models-changed'));
      mod.setModelCache(window.pendingSnapshot);
      delete window.pendingSnapshot;
      window.finishOld = finishOld;
      document.body.dispatchEvent(new MouseEvent('click',{bubbles:true}));
    })()`);
    await openPicker(empty.instanceId);
    assert.equal(await js(`typeof window.finishCatalog`),'function','invalidated in-flight lookup must not block new discovery');
    await js(`window.finishOld(); window.finishCatalog()`);
    await wait(shown(retry));
    assert.match(await js(`document.querySelector('${retry}').textContent`), /agy acp --login.*重试/);
    assert(!await js(`!!document.querySelector('${picker} [data-provider=antigravity][data-model]')`));
    await js(`document.querySelector('${retry}').click()`);
    await wait(`document.querySelector('${retry}')?.textContent.includes('VPN')`);
    assert.doesNotMatch(await js(`document.querySelector('${retry}').textContent`), /login/);
    assert(await js(`document.querySelector('${picker} [data-stale]').disabled`));
    await js(`document.querySelector('${retry}').click()`);
    await wait(shown(picker + ' [data-model="antigravity/gemini-4-hydrogen"]'));
    assert(await js(shown(special)));
    assert.match(await js(`document.querySelector('${special}').textContent`), /不支持 alpha 插件/);
    assert(await js(shown(picker + ' [data-provider=gemini][data-model]')));
    assert(await js(shown(agentModel)));
    const family = picker + ' [data-provider=antigravity][data-model="antigravity/gemini-4-hydrogen"]';
    assert(await js(shown(family)));
    assert.equal(await js(`document.querySelector('${family}').textContent`), 'Gemini 4 Hydrogen');
    assert.match(await js(`document.querySelector('${agentModel}').textContent`), /CLI 当前模型.*agy acp --login.*alpha 工具.*工作流/);
    assert(await js(`document.querySelector('${picker} .model-recommended [data-model]') === document.querySelector('${agentModel}')`));
    assert(!await js(`!!document.querySelector('${legacy}')`));
    assert(await js(`(async () => (await import('/js/sse.js')).modelSupportsImages('antigravity-auto','antigravity'))()`));
    await js(`
      const search = document.querySelector('.model-search-input');
      search.value = 'gemini-fixture';
      search.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    assert(!await js(shown(special)));
    // Hold the tab switch's composer refocus until the reused picker search
    // is focused again. A slow renderer can naturally deliver this ordering.
    assert.equal(await js(`(() => {
      const request = window.requestAnimationFrame;
      const search = document.querySelector('${picker} .model-search-input');
      search.focus();
      const frames = [];
      window.requestAnimationFrame = callback => {
        // Nested signal effects can schedule their own layout frames during openTab.
        const scheduler = new Error().stack.split(String.fromCharCode(10))[2];
        if (!scheduler?.includes('/js/session-manager.js')) return request.call(window, callback);
        return frames.push(callback);
      };
      try { window.__ash.openTab('${existing.instanceId}'); }
      finally { window.requestAnimationFrame = request; }
      window.flushTabFocus = () => frames.splice(0).forEach(frame => frame(performance.now()));
      return frames.length;
    })()`), 1, 'captured one tab-switch focus frame');
    await openPicker(existing.instanceId);
    assert(!await js(shown(special)), 'the shared picker must hide Antigravity in a project conversation');
    await js(`window.currentPicker = document.querySelector('${picker}');`);
    const searchModels = query => js(`(() => {
      const search = document.querySelector('.model-search-input');
      search.focus();
      search.value = ${JSON.stringify(query)};
      search.setSelectionRange(0, 1);
      search.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    const checkSearch = async (query, message) => {
      const state = await js(`(() => {
        const menu = document.querySelector('${picker}');
        const search = menu?.querySelector('.model-search-input');
        return { samePicker: menu === window.currentPicker, focused: document.activeElement === search,
          value: search?.value, selection: [search?.selectionStart, search?.selectionEnd] };
      })()`);
      assert.deepEqual(state, { samePicker: true, focused: true, value: query, selection: [0, 1] }, message);
    };
    const [project] = await api('/api/projects');
    const setProjectMember = async (attached) => {
      await api('/api/projects', {
        action: 'edit', id: project.id, name: project.name, [attached ? 'add' : 'remove']: [existing.instanceId],
      });
      await wait(`(async () => (await import('/js/store.js')).getSession('${existing.instanceId}')?.projectId === ${JSON.stringify(attached ? project.id : null)})()`);
    };
    await searchModels('acp');
    assert.equal(await searchStatus(), '未找到匹配的模型或后端。', 'ineligible backend does not count as a match');
    await checkSearch('acp', 'the reopened search is focused before the delayed frame');
    await js('window.flushTabFocus()');
    await checkSearch('acp', 'a delayed tab-switch frame must not take focus from the reopened search');
    await setProjectMember(false);
    assert(await js(shown(special)), 'detaching a project member updates the open picker');
    await checkSearch('acp', 'detaching preserves the focused search and selection');
    await setProjectMember(true);
    assert(!await js(shown(special)), 'attaching a project member hides the open picker option');
    await checkSearch('acp', 'attaching preserves the focused search and selection');
    await searchModels('gemini-fixture');
    await setProjectMember(false);
    assert(!await js(shown(special)), 'a non-matching search still hides the eligible option');
    await checkSearch('gemini-fixture', 'refresh keeps a non-matching search and its focus');
    await searchModels('acp');
    assert(await js(shown(special)));
    await js(`document.querySelector('${special}').focus()`);
    await setProjectMember(true);
    assert(!await js(shown(special)));
    await checkSearch('acp', 'focus returns to the search when the focused option becomes ineligible');

    await searchModels('gemini 4 hydrogen');
    assert(await js(shown(family)));
    assert(!await js(shown(agentModel)));
    await checkSearch('gemini 4 hydrogen','search by family display name');
    await js(`(() => {
      const session = window.__ash.sessions.get('${existing.instanceId}');
      Object.assign(session.agentInfo, {provider:'antigravity', model:'antigravity-auto'});
      document.dispatchEvent(new CustomEvent('ash:busy-change'));
    })()`);
    await searchModels('谷歌');
    assert(!await js(`!!document.querySelector('${legacy}')`), 'a legacy chat cannot reselect auto');
    assert(!await js(`!!document.querySelector('${picker} .model-recommended .selected')`), 'CLI current is not the legacy chat selection');
    assert(await js(shown(agentModel)), 'ordinary model remains available in project conversations');
    assert(!await js(shown(special)));
    await js(`(() => {
      const original = window.fetch;
      window.fetch = (url, options) => {
        if (url !== '/${existing.instanceId}/model' || options?.method !== 'PUT') return original(url, options);
        window.modelRequest = JSON.parse(options.body);
        return Promise.resolve(Response.json({}));
      };
      try { document.querySelector('${agentModel}').click(); }
      finally { window.fetch = original; }
    })()`);
    assert.deepEqual(await js('window.modelRequest'), { provider: 'antigravity', model: 'antigravity/gemini-flash' });
    assert.equal(await js(`window.__ash.sessions.get('${existing.instanceId}').kind`), 'agent');
    await wait(`!document.querySelector('${family}').disabled`);
    await js(`(() => {
      const original = window.fetch;
      window.fetch = (url, options) => {
        if (url === '/${existing.instanceId}/model' && options?.method === 'PUT') {
          window.modelRequest = JSON.parse(options.body);
          return Promise.resolve(Response.json({}));
        }
        if (url === '/${existing.instanceId}/thinking') {
          if (options?.method === 'POST') window.levelRequest = JSON.parse(options.body);
          return Promise.resolve(Response.json({...window.modelRequest, level:window.levelRequest?.level ?? 'default',
            codexFast: window.modelRequest?.provider === 'codex' ? window.levelRequest?.codexFast ?? false : undefined,
            levels:['low','medium','high','xhigh'], supported:true}));
        }
        return original(url,options);
      };
      document.querySelector('${family}').click();
    })()`);
    const levels = picker+' .model-thinking-option';
    await wait(shown(levels+'[data-level=xhigh]:enabled'));
    const picked = {provider:'antigravity', model:'antigravity/gemini-4-hydrogen'};
    assert.deepEqual(await js('window.modelRequest'),picked);
    assert.deepEqual(await js(`[...document.querySelectorAll('${levels}')].map(b=>b.dataset.level)`),['default','low','medium','high','xhigh']);
    const busy = state => js(`(async()=>{
      const {setBusy} = await import('/js/state.js');
      setBusy(window.__ash.sessions.get('${existing.instanceId}'),${state});
    })()`);
    await busy(true);
    assert(await js(`document.querySelector('${agentModel}').disabled`),'do not switch transports during a tool pause');
    await js(`document.querySelector('${levels}[data-level=xhigh]').click()`);
    await wait(`${chip}.title.includes('Gemini 4 Hydrogen@antigravity [xhigh]')`);
    assert.deepEqual(await js('window.levelRequest'),{...picked,level:'xhigh'});
    await busy(false);
    await wait(`!document.querySelector('${agentModel}').disabled`);
    console.log('PASS search by family label and switch ordinary model and thinking effort');
    const fast = picker + ' .model-fast input';
    assert(!await js(`document.querySelector('${fast}') !== null`));
    await js(`(async()=>{
      document.body.dispatchEvent(new MouseEvent('click',{bubbles:true}));
      window.fastFixture=true;
      (await import('/js/sse.js')).setModelCache(await (await fetch('/api/models')).json());
    })()`);
    await openPicker(existing.instanceId);
    await searchModels('fast-fixture');
    await wait(shown(picker+' [data-model="fast-fixture"]'));
    await js(`document.querySelector('${picker} [data-model="fast-fixture"]').click()`);
    await wait(shown(fast+':enabled'));
    assert(await js(`(()=>{const el=document.querySelector('${fast}'),r=el.getBoundingClientRect();
      const row=el.closest('label'), box=row.getBoundingClientRect();
      return !el.checked && document.elementFromPoint(r.x+r.width/2,r.y+r.height/2)===el && row.textContent.includes('额度') &&
        row.title.includes('本会话') && r.width>r.height && Math.abs(box.right-r.right)<1 &&
        box.top>=document.querySelector('${picker} .model-thinking-options').getBoundingClientRect().bottom && row.scrollWidth<=row.clientWidth;
    })()`), 'Fast switch is reachable below effort options, right aligned and discloses quota cost');
    await busy(true);
    assert(await js(`document.querySelector('${fast}').disabled`));
    await busy(false);
    await js(`(() => {
      const original = window.fetch, q = document.querySelector('#query');
      window.unexpectedSubmit = false;
      window.fetch = (url, options) => {
        if (String(url).endsWith('/submit')) { window.unexpectedSubmit = true; return Promise.resolve(Response.json({})); }
        if (String(url).endsWith('/thinking') && options?.method === 'POST') return new Promise(resolve => {
          window.releaseSave = () => { window.fetch = original; resolve(original(url, options)); };
        });
        return original(url, options);
      };
      q.value='not yet'; q.dispatchEvent(new Event('input',{bubbles:true}));
      document.querySelector('${fast}').closest('label').querySelector('strong').click();
      document.querySelector('#form').requestSubmit();
    })()`);
    assert(await js(`!window.unexpectedSubmit && document.querySelector('#send-btn').disabled && document.querySelector('#query').value==='not yet'`));
    await js('window.releaseSave()');
    await wait(`${chip}.title.includes('Fast') && (${fastIcon}) && document.querySelector('${fast}').checked`);
    assert.deepEqual(await js('window.levelRequest'),{provider:'codex',model:'fast-fixture',codexFast:true});
    assert(await js(`!document.querySelector('#send-btn').disabled && document.querySelector('#query').value==='not yet'`));
    await js(`(() => {
      const original = window.fetch;
      window.fetch = (url, options) => String(url).endsWith('/submit') ? new Promise(resolve => {
        window.releaseSubmit = () => { window.fetch = original; resolve(Response.json({})); };
      }) : original(url, options);
      document.querySelector('#form').requestSubmit();
    })()`);
    await wait('!!window.releaseSubmit');
    const lockedControls = [fast, levels, picker+' .model-option'];
    for (const selector of lockedControls) {
      assert(await js(`document.querySelector('${selector}') && !document.querySelector('${selector}:enabled')`), selector);
    }
    await js('window.releaseSubmit()');
    await wait(shown(fast+':enabled'));
    await js(`document.querySelector('${fast}').click()`);
    await wait(`!${chip}.title.includes('Fast') && !(${fastIcon}) && !document.querySelector('${fast}').checked`);
    console.log('PASS Codex Fast toggle, busy lock and model chip');
    assert.equal(starts, 0, 'ordinary selection never starts the independent backend');
    await js("window.restoreModelFetch()");
    assert(!await js(`!!document.querySelector("#sa-toggle,#subagent-panel,#sa-custom")`));
    assert.deepEqual(await js("window.retiredRequests"), []);
    console.log("PASS no retired subagent controls or settings requests during model selection");

    await js(`window.__ash.switchTo('${empty.instanceId}'); document.getElementById('query').value = '保留这段草稿';`);
    await openPicker(empty.instanceId);
    await js(`document.querySelector('${special}').click()`);
    await wait("document.body.textContent.includes('Google sign-in required')");
    assert.equal(await js('window.__ash.activeSessionId.peek()'), empty.instanceId);
    assert.equal(await js("document.getElementById('query').value"), '保留这段草稿');

    await openPicker(empty.instanceId);
    // The replacement tab knows its backend before its authoritative role is loaded.
    // Keep those two events separate to exercise a slow session-list request.
    const visibleView = "document.querySelector('session-view:not([hidden])')";
    await js(`(() => {
      const original = window.fetch;
      let release;
      const ready = new Promise(resolve => { release = resolve; });
      window.releaseReplacementMetadata = () => { window.fetch = original; release(); };
      window.fetch = async (url, options) => {
        if (url === '/sessions' && (options?.method ?? 'GET') === 'GET') await ready;
        return original(url, options);
      };
      document.querySelector('${special}').click();
    })()`);
    try {
      await wait(`${visibleView}?.kind === 'antigravity'`);
      assert.equal(await js(`${visibleView}.projectWorkerPending`), true);
      assert.equal(await js("document.getElementById('query').disabled"), true, 'do not enable direct input before the session role is known');
      assert.equal(await js("document.getElementById('query').value"), '保留这段草稿');
    } finally {
      await js('window.releaseReplacementMetadata()');
    }
    await wait(`${visibleView}?.kind === 'antigravity' && ${visibleView}.projectWorkerPending === false`);
    assert.equal(await js("document.getElementById('query').disabled"), false);
    assert.equal(await js("document.getElementById('query').value"), '保留这段草稿');
    assert.match(await js(`${visibleView}.querySelector('.welcome-description').textContent`), /不支持 alpha 插件/);
    assert.match(await js("document.getElementById('composer-help').textContent"), /不支持 alpha 插件/);
    assert.equal(await js(chip + '.disabled'), true);
    const active = await js('window.__ash.activeSessionId.peek()');
    assert.deepEqual(await js('window.__ash.openTabs.peek()'), [active, existing.instanceId]);
    assert.equal(await js('location.pathname'), '/' + active + '/');
    const sessions = await api('/sessions');
    assert(!sessions.some(session => session.instanceId === empty.instanceId));
    assert.equal(sessions.find(session => session.instanceId === active).kind, 'antigravity');
    // A session-scoped alpha proxy policy cannot change the independent ACP route.
    const ordinaryProxyFixture = await api('/sessions', {cwd: fixture.dir});
    await wait(`!!document.querySelector('#sessions li[data-session-id="${active}"]') && !!document.querySelector('#sessions li[data-session-id="${ordinaryProxyFixture.instanceId}"]')`);
    assert(await js(`!!document.querySelector('#sessions li[data-session-id="${ordinaryProxyFixture.instanceId}"] .session-proxy')`), 'ordinary conversations retain the proxy action');
    await wait(`!document.querySelector('#sessions li[data-session-id="${ordinaryProxyFixture.instanceId}"] .session-proxy').disabled`);
    const originalPolicy=await api('/api/settings/network');
    const expectedProxy=!(originalPolicy.sessions[ordinaryProxyFixture.instanceId] ?? originalPolicy.proxyEnabled);
    await js(`document.querySelector('#sessions li[data-session-id="${ordinaryProxyFixture.instanceId}"] .session-proxy').click()`);
    for(let n=0;n<100;n++) {const policy=await api('/api/settings/network');if(policy.sessions[ordinaryProxyFixture.instanceId]===expectedProxy)break;await new Promise(resolve=>setTimeout(resolve,20));}
    assert.equal((await api('/api/settings/network')).sessions[ordinaryProxyFixture.instanceId],expectedProxy,'ordinary conversation proxy action still saves');

    assert(!await js(`!!document.querySelector('#sessions li[data-session-id="${active}"] .session-proxy')`), 'ACP conversations must not expose an ineffective proxy action');
    assert.match(await js("document.querySelector('session-view:not([hidden]) .welcome-description').textContent"), /代理.*(?:CLI|系统|环境)/);
    // Reconciliation updates an existing row if its authoritative kind changes.
    await js(`(()=>{const native=window.fetch;window.proxyAuditKind='antigravity';window.restoreProxyAudit=()=>window.fetch=native;window.fetch=async(url,opts)=>{const response=await native(url,opts);if(String(url)!=='/sessions'||opts?.method)return response;const list=await response.json();return new Response(JSON.stringify(list.map(s=>s.instanceId===${JSON.stringify(ordinaryProxyFixture.instanceId)}?{...s,kind:window.proxyAuditKind}:s)),{status:200,headers:{'Content-Type':'application/json'}})};document.dispatchEvent(new CustomEvent('ash:host-state-changed',{detail:{domains:['sessions']}}));})()`);
    await wait(`!document.querySelector('#sessions li[data-session-id="${ordinaryProxyFixture.instanceId}"] .session-proxy')`);
    await js(`window.proxyAuditKind='agent';document.dispatchEvent(new CustomEvent('ash:host-state-changed',{detail:{domains:['sessions']}}))`);
    await wait(`!!document.querySelector('#sessions li[data-session-id="${ordinaryProxyFixture.instanceId}"] .session-proxy')`);
    await js('window.restoreProxyAudit();void 0');



    await js('history.back()');
    await wait(`location.pathname === '/${existing.instanceId}/'`);
    await js('history.back()');
    await wait(`location.pathname === '/${active}/'`);
    assert.equal(await js('window.__ash.activeSessionId.peek()'), active);
    await js('history.forward()');
    await wait(`location.pathname === '/${existing.instanceId}/'`);
    await js('history.forward()');
    await wait(`location.pathname === '/${active}/'`);
    assert.equal(await js("document.getElementById('query').value"), '保留这段草稿');

    // Complete a second replacement while another tab is active.
    const deferred = await api('/sessions', { cwd: fixture.dir });
    await js(`window.__ash.openTab('${deferred.instanceId}')`);
    await wait(`window.__ash.activeSessionId.peek() === '${deferred.instanceId}'`);
    await js("document.getElementById('query').value='延迟会话草稿'");
    await openPicker(deferred.instanceId);
    await js(`(()=>{const native=window.fetch;window.restoreDeferred=()=>window.fetch=native;window.fetch=(url,opts)=>{const response=native(url,opts);if(String(url).endsWith('/backend'))return new Promise((resolve,reject)=>window.releaseDeferred=()=>response.then(resolve,reject));return response;};document.querySelector('${special}').click();})()`);
    await wait('typeof window.releaseDeferred === "function"');
    await js(`window.__ash.switchTo('${existing.instanceId}'); document.getElementById('query').value='另一个标签草稿';window.releaseDeferred();window.restoreDeferred();void 0`);
    await wait(`!window.__ash.sessions.has('${deferred.instanceId}')`);
    assert.equal(await js('window.__ash.activeSessionId.peek()'), existing.instanceId);
    assert.equal(await js("document.getElementById('query').value"), '另一个标签草稿');
    const replacement = (await api('/sessions')).find(s => s.kind === 'antigravity' && s.instanceId !== active).instanceId;
    await js('history.back()');
    await wait(`location.pathname === '/${replacement}/'`);
    assert.equal(await js('window.__ash.activeSessionId.peek()'), replacement);
    assert.equal(await js("document.getElementById('query').value"), '延迟会话草稿');
    await js('history.forward()');
    await wait(`location.pathname === '/${existing.instanceId}/'`);
    assert.equal(await js("document.getElementById('query').value"), '另一个标签草稿');
    win.webContents.reload();
    await once(win.webContents, 'did-finish-load');
    await wait('!!window.__ash?.activeSessionId');
    await js('history.back()');
    await wait(`location.pathname === '/${replacement}/'`);
    assert.equal(await js('window.__ash.activeSessionId.peek()'), replacement);

    const createOrdinary = async () => {
      const previous = win.webContents.getURL();
      await js("document.querySelector('#sidebar-create').click()");
      for (let i = 0; i < 160 && (win.webContents.getURL() === previous || win.webContents.isLoading()); i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.notEqual(win.webContents.getURL(), previous, await js("document.querySelector('.toast-stack')?.textContent ?? document.querySelector('#sidebar-create').title"));
      const id = new URL(win.webContents.getURL()).pathname.split('/')[1];
      return (await api('/sessions')).find(session => session.instanceId === id);
    };
    await js(`localStorage.setItem('ash.default-cwd', ${JSON.stringify(fixture.dir)})`);
    const ordinary = await createOrdinary();
    assert.equal(ordinary.kind, 'agent');
    assert.equal(ordinary.cwd, fixture.dir);
    console.log('PASS independent chat/project creation buttons and draft-preserving Google switch');
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await hub?.shutdown();
    fs.rmSync(fixture.dir, { recursive: true, force: true });
  }
}).then(() => { clearTimeout(deadline); app.exit(0); }, error => {
  clearTimeout(deadline); console.error(error); app.exit(1);
});
