// Cross-layer acceptance: real ZIP installer -> host catalog -> Chromium UI -> persisted config.
const { app, BrowserWindow } = require('electron');
const { env, Bridge, fs, path, root } = require('./harness.cjs');
const { zip } = require('./plugin-zip-fixture.cjs');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const editorId = 'org.example.TextEditor', browserId = 'org.example.Browser';
const e = env({ globals: { setTimeout, clearTimeout, setInterval, clearInterval }, modules: {
  './applications.js': { installedApplications: async () => [
    { value: editorId, label: '文本编辑器', detail: editorId }, { value: browserId, label: '演示浏览器', detail: browserId },
  ] },
} });
app.setPath('userData', path.join(e.dir, 'browser'));
let hub, win;
// Keep Electron alive through async cleanup so failures determine the exit code.
app.on('window-all-closed', () => {});
const watchdog = setTimeout(() => { console.error('Installed-extension test timed out'); app.exit(1); }, 40000);
app.whenReady().then(async () => {
  try {
    hub = e.hub().startHub({ host: '127.0.0.1', port: 0, webRoot: path.join(root, 'web'), makeBridge: options => new Bridge(options) });
    await once(hub.server, 'listening');
    const base = `http://127.0.0.1:${hub.server.address().port}`;
    const call = async (route, init = {}) => {
      const response = await fetch(base + route, init);
      const raw = await response.text(); assert.equal(response.status, 200, raw); return JSON.parse(raw);
    };
    const manifest = {
      schemaVersion: 2, id: 'delivery-ui', name: 'Delivery UI', configNamespaces: ['delivery'],
      defaults: { delivery: { label: 'Review', retained: 'keep' } },
      configSchema: { delivery: { type: 'object', properties: { label: { type: 'string', maxLength: 80 } } } },
      ui: { version: 1, panels: [{ id: 'settings', title: 'Delivery preferences', icon: 'browser', components: [
        { type: 'text', text: 'Installed from a real ZIP' },
        { type: 'form', id: 'config', mode: 'config', namespace: 'delivery', fields: [{ id: 'label', label: 'Name', type: 'text', value: 'Review' }] },
        { type: 'action', label: 'Prepare review', action: 'composer.insert', value: 'Review this project' },
      ] }] },
    };
    const archive = zip({ 'package.json': JSON.stringify({ name: manifest.id, version: '1.0.0', type: 'module' }), 'ashub-plugin.json': JSON.stringify(manifest) });
    const preview = await call('/api/plugins/install?action=preview', { method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: archive });
    assert.equal(preview.canInstall, true);
    const job = await call('/api/plugins/install?action=confirm', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: preview.token }) });
    let outcome;
    for (let n = 0; n < 100; n++) { outcome = await call('/api/plugins/install?id=' + job.id); if (outcome.state !== 'running') break; await new Promise(r => setTimeout(r, 20)); }
    assert.equal(outcome.state, 'succeeded', JSON.stringify(outcome));
    const catalog = await call('/api/extensions');
    const feature = catalog.features.find(f => f.name === 'Delivery UI'); assert(feature?.pluginId); assert.equal(feature.state, 'active');
    win = new BrowserWindow({ show: false, width: 1180, height: 900, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    await win.loadURL(base);
    const js = code => win.webContents.executeJavaScript(code);
    // Built-ins mount their own menus and forms before this fixture.
    const { panelKey } = await import('../web/js/extensions/declarative-schema.js');
    const key = panelKey(feature.id, manifest.ui.panels[0].id);
    const menu = `.extension-menu#${key}-toggle`, panelSelector = `.extension-panel#${key}-panel`;
    const wait = async code => { for (let n = 0; n < 150; n++) { if (await js(code)) return; await new Promise(r => setTimeout(r, 25)); } throw Error('Timed out: ' + code); };
    await wait(`!!document.querySelector('${menu}')`);
    await js(`document.querySelector('${menu}').click()`);
    await wait(`(()=>{const input=document.querySelector('${panelSelector} input'),save=document.querySelector('${panelSelector} .p-btn-primary');return input?.value==='Review'&&!input.disabled&&save&&!save.disabled})()`);
    await js(`(()=>{const input=document.querySelector('${panelSelector} input');input.value='Verified';input.dispatchEvent(new Event('input',{bubbles:true}));document.querySelector('${panelSelector} .p-btn-primary').click()})()`);
    await wait(`(()=>{const panel=document.querySelector('${panelSelector}'),save=panel?.querySelector('.p-btn-primary'),message=panel?.querySelector('.plugins-message')?.textContent;return save&&!save.disabled&&['Configuration saved','配置已保存'].includes(message)&&panel.querySelector('input').value==='Verified'})()`);
    const settingsFile = path.join(e.dir, 'settings.json');
    const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8')); assert.deepEqual(saved.delivery, { label: 'Verified', retained: 'keep' });
    await js(`document.querySelector('${panelSelector} .extension-action').click()`);
    assert.equal(await js(`document.getElementById('query').value`), 'Review this project');
    assert.deepEqual(await call('/sessions'), [], 'composer insertion must never create or submit a conversation');
    const toggle = enabled => call(`/api/extensions/${feature.id}/enabled`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Ashub-Local': '1' }, body: JSON.stringify({ enabled }) });
    await toggle(false); await js(`document.dispatchEvent(new CustomEvent('ash:extensions-changed'))`);
    await wait(`!document.querySelector('${menu}') && !document.querySelector('${panelSelector}')`);
    await toggle(true); await js(`document.dispatchEvent(new CustomEvent('ash:extensions-changed'))`);
    await wait(`!!document.querySelector('${menu}')`);
    await js(`document.querySelector('${menu}').click()`);
    await wait(`document.querySelector('${panelSelector} input')?.value === 'Verified'`);
    await js(`document.getElementById('plugins-toggle').click()`);
    const row = `.plugin-item:has(#plugin-toggle-${feature.pluginId})`;
    await wait(`!!document.querySelector('${row} .plugin-configure')`);
    await js(`document.querySelector('${row} .plugin-configure').click()`);
    await wait(`!document.querySelector('${row} .plugin-config').hidden`);
    assert.equal(await js(`document.querySelector('${row} .plugin-approval-toggle').getAttribute('aria-checked')`),'false');
    await js(`document.querySelector('${row} .plugin-approval-toggle').click()`);
    await wait(`document.querySelector('${row} .plugin-approval-toggle')?.getAttribute('aria-checked')==='true' && !document.querySelector('${row} .plugin-approval-toggle').disabled`);
    assert(JSON.parse(fs.readFileSync(settingsFile,'utf8'))['ashub.plugins.autoApprove'].includes(feature.pluginId));
    await js(`document.querySelector('${row} .plugin-approval-toggle').click()`);
    await wait(`document.querySelector('${row} .plugin-approval-toggle')?.getAttribute('aria-checked')==='false' && !document.querySelector('${row} .plugin-approval-toggle').disabled`);
    assert(!JSON.parse(fs.readFileSync(settingsFile,'utf8'))['ashub.plugins.autoApprove'].includes(feature.pluginId));
    assert.deepEqual(await js(`Array.from(document.querySelectorAll('${row} .plugin-config > :is(section,details)'), e => e.classList[1])`),
      ['plugin-entry-section', 'plugin-permission-section', 'plugin-config-disclosure', 'plugin-config-disclosure']);
    await js(`document.querySelector('${row} .plugin-entry-toggle').click()`);
    await wait(`document.querySelector('${menu}.rail-unpinned') && !document.querySelector('.rail-more').hidden`);
    const openSettings = () => js(`{ const open=document.querySelector('${row} .plugin-panel-open'); open.focus(); open.click(); }`);
    const settingsOpen = `document.getElementById('plugins-overlay').hidden && !document.querySelector('${panelSelector}').hidden && document.querySelector('${panelSelector} input')?.value === 'Verified'`;
    for (const close of [
      `document.querySelector('${panelSelector} .p-icon-btn').click()`,
      `document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`,
    ]) {
      await openSettings();
      await wait(settingsOpen);
      await js(close);
      assert(await js(`document.querySelector('${panelSelector}').hidden`), 'both close routes dismiss the installed panel');
      assert(await js(`document.activeElement.matches('.rail-more')`), 'closing settings opened from Plugins must return focus to the visible More tools entry when unpinned');
      await js(`document.getElementById('plugins-toggle').click()`);
      await wait(`document.querySelector('${row} .plugin-panel-open:not([hidden])') && !document.querySelector('${row} .plugin-config').hidden`);
    }
    await js(`document.querySelector('${row} .plugin-entry-toggle').click()`);
    await wait(`document.querySelector('${menu}:not(.rail-unpinned)')`);
    await openSettings();
    await wait(settingsOpen);
    for (const width of [390, 320]) {
      win.setContentSize(width, 850);
      // Native resize and Chromium layout are asynchronous on CI. Do not sample
      // a fixed 80ms into the resize or the panel's entrance animation.
      await wait(`innerWidth === ${width}`);
      const layout = await js(`(async () => {
        await document.fonts.ready;
        const p = document.querySelector('${panelSelector}');
        await Promise.all(p.getAnimations({subtree:true}).map(a => a.finished.catch(() => {})));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const r = p.getBoundingClientRect();
        return { viewport:innerWidth, left:r.left, right:r.right, scrollWidth:p.scrollWidth, clientWidth:p.clientWidth,
          overflowing:[...p.querySelectorAll('*')].filter(el => el.scrollWidth > el.clientWidth + 1)
            .map(el => ({tag:el.tagName, className:el.className, scrollWidth:el.scrollWidth, clientWidth:el.clientWidth})) };
      })()`);
      assert.equal(layout.viewport, width);
      assert(layout.left >= -1 && layout.right <= width + 1 && layout.scrollWidth <= layout.clientWidth + 1,
        'panel overflow at ' + width + ': ' + JSON.stringify(layout));
    }
    const glyph = await js(`document.querySelector('${menu} path').getAttribute('d')`);
    const icons = await js(`(async () => {
      const { mountDeclarativeUI } = await import('/js/extensions/declarative-ui.js');
      return [[], ['browser-pages']].map(capabilities => {
        const menuHost = document.createElement('div'), panelHost = document.createElement('div');
        const dispose = mountDeclarativeUI({id:'fixture',name:'Fixture',capabilities,ui:{
          version:1,panels:[{id:'panel',title:'Panel',icon:'panel',components:[]}]}}, {menuHost,panelHost});
        const path = menuHost.querySelector('path').getAttribute('d'); dispose(); return path;
      });
    })()`);
    assert.notEqual(glyph, icons[0], 'generic assistant panel differs from browser');
    assert.equal(glyph, icons[1], 'earlier browser packages use the new browser glyph');
    await js(`document.getElementById('plugins-toggle').click()`);
    await wait(`!!document.querySelector('${row} .plugin-configure')`);
    await js(`(()=>{const item=document.querySelector('${row}');if(item.querySelector('.plugin-config').hidden)item.querySelector('.plugin-configure').click();item.querySelector('.plugin-management > summary').click();item.querySelector('.plugin-uninstall-open').click()})()`);
    await js(`document.querySelector('${row} .plugin-uninstall-confirm button').click()`);
    assert((await call('/api/plugins')).plugins.some(p=>p.id===feature.pluginId));
    await js(`document.querySelector('${row} .plugin-uninstall-open').click();document.querySelector('${row} .plugin-uninstall-submit').click()`);
    await wait(`!document.querySelector('${menu}') && !document.querySelector('${row} .plugin-uninstall-open')`);
    assert(!(await call('/api/plugins')).plugins.some(p=>p.id===feature.pluginId));
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile,'utf8')).delivery,saved.delivery);
    console.log('PASS real installed UI: ZIP confirmation, host discovery, full app mount, durable form save, draft-only action, disable/reenable and 320/390px layout');
    if (process.platform === 'darwin') {
      const desktop=(await call('/api/plugins')).plugins.find(p=>p.manifest?.id==='ashub-desktop-control');
      assert(desktop && !desktop.compatibilityError, desktop?.compatibilityError);
      const card=`.plugin-item:has(#plugin-toggle-${desktop.id})`;
      const desktopPanel='.extension-panel:has(.resource-choices)';
      await js(`document.querySelector('${card} .plugin-toggle').click()`);
      await wait(`document.querySelector('${card} .plugin-toggle')?.getAttribute('aria-checked')==='true'`);
      await js(`document.querySelector('${card} .plugin-configure').click()`);
      await wait(`document.querySelector('${card} .plugin-panel-open:not([hidden])')`);
      assert(await js(`document.querySelector('${card} .feature-toggle').closest('[hidden]') !== null`),'no duplicate feature switch');
      assert.equal(await js(`!!document.querySelector('${card} .plugin-config-editor')`),false,'private settings have no JSON editor');
      const auto=`document.getElementById('plugin-approval-toggle-${desktop.id}')`;
      assert.match(await js(`document.getElementById(${auto}.getAttribute('aria-describedby')).textContent`),/发送和删除|sending and deleting/);
      for (const enabled of [true,false]) {
        await js(`${auto}.click()`);
        await wait(`${auto}?.getAttribute('aria-checked')==='${enabled}' && !${auto}.disabled`);
        assert.equal(JSON.parse(fs.readFileSync(settingsFile,'utf8'))['ashub.plugins.autoApprove'].includes(desktop.id),enabled);
      }
      const shots=process.env.ASHUB_PLUGIN_TEST_SCREENSHOTS;
      if (shots) {
        win.setContentSize(1140, 900);
        await wait('innerWidth===1140');
        await js(`${auto}.scrollIntoView({block:'center',behavior:'instant'}); new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))`);
        await fs.promises.writeFile(path.join(shots,'plugin-editor.png'),(await win.webContents.capturePage()).toPNG());
      }
      await js(`document.querySelector('${card} .plugin-panel-open').click()`);
      await wait(`document.querySelector('${desktopPanel}:not([hidden]) .resource-choice-toggle')`);
      assert.equal(await js(`document.querySelector('${desktopPanel} .extension-resource-form').querySelectorAll('select').length`),1,'only screenshot backend is a select');
      assert.equal(await js(`document.querySelector('${desktopPanel} .extension-resource-advanced').open`),false);
      const planner=`document.querySelector('${desktopPanel} .extension-resource-advanced input[type=text]')`;
      assert.equal(await js(`${planner}.value`),'');
      await js(`{const e=${planner};e.closest('details').open=true;e.value='current';e.dispatchEvent(new Event('input',{bubbles:true}))}`);
      await js(`{const toggle=document.querySelector('.resource-choice-toggle');toggle.focus();toggle.click()}`);
      await wait(`document.activeElement?.matches('.resource-choice-search')`);
      const search = text => js(`{const e=document.querySelector('.resource-choice-search');e.value=${JSON.stringify(text)};e.dispatchEvent(new Event('input',{bubbles:true}))}`);
      await search(browserId.toLowerCase());
      assert.deepEqual(await js(`Array.from(document.querySelectorAll('.resource-choice-results .resource-choice-name'),e=>e.textContent)`),['演示浏览器']);
      await js(`document.querySelector('.resource-choice-add').click()`);
      await search('文本'); await js(`document.querySelector('.resource-choice-add').click()`);
      await search(''); assert.equal(await js(`document.querySelectorAll('.resource-choice-add').length`),0,'no duplicate choices');
      await js(`document.querySelector('.resource-choice-remove').click()`);
      await search('演示');
      await js(`document.querySelector('.resource-choice-search').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`);
      assert.equal(await js(`document.querySelector('.resource-choice-picker').open`),false);
      assert.equal(await js(`document.querySelector('${desktopPanel}').hidden`),false);
      const resource='/api/plugin-resources/'+desktop.id+'/desktop-settings';
      const stored=async()=> (await call(resource)).view.form.fields.find(f=>f.id==='allowedApps').value;
      assert.equal(await stored(),'','choosing and removing only edits a draft');
      await js(`document.querySelector('${desktopPanel} button[type=submit]').click()`);
      await wait(`document.querySelector('.extension-resource-review')?.textContent.includes(${JSON.stringify(editorId)})`);
      assert.equal(await stored(),'','preview does not save');
      await js(`document.querySelector('.extension-resource-confirm .p-btn').click()`);
      await wait(`document.querySelector('.resource-choice-list')?.textContent.includes('文本编辑器')`);
      await js(`document.querySelector('${desktopPanel} button[type=submit]').click()`);
      await wait(`document.querySelector('.extension-resource-confirm .p-btn-primary')`);
      await js(`document.querySelector('.extension-resource-confirm .p-btn-primary').click()`);
      await wait(`document.querySelector('.resource-choice-list')?.textContent.includes('文本编辑器')`);
      assert.equal(await stored(),editorId);
      assert.equal((await call(resource)).view.form.fields.find(f=>f.id==='planner').value,'current');
      await js(`${planner}.closest('details').open=true`);
      await js(`document.querySelector('.resource-choice-toggle').click()`);
      for (const width of [390, 320]) {
        win.setContentSize(width,850); await wait(`innerWidth===${width}`);
        assert(await js(`{const p=document.querySelector('${desktopPanel}');p.scrollWidth<=p.clientWidth+1}`),'desktop app picker does not overflow at '+width);
      }
      if (shots) {
        // Resizing can start shell transitions on the next frame. Capture the
        // settled panel, not the outgoing sidebar underneath it.
        await js(`new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))`);
        await wait(`!document.getAnimations().some(a=>a.playState==='running' && Number.isFinite(a.effect?.getComputedTiming().endTime))`);
        await js(`${planner}.scrollIntoView({block:'center',behavior:'instant'}); new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))`);
        await fs.promises.writeFile(path.join(shots,'desktop-picker-320.png'),(await win.webContents.capturePage()).toPNG());
      }
      const updatePolicy = async (allowedApps) => {
        const form = (await call(resource)).view.form;
        const post = body => call(resource,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
        const {confirmation} = await post({action:'save',values:{...form.values,allowedApps,captureBackend:'legacy'}});
        await post({confirm:confirmation.id});
      };
      await updatePolicy(browserId); // A different settings window replaces the saved scope.
      await search('no matching app');
      await js(`{const input=document.querySelector('.resource-choice-search');input.focus();input.setSelectionRange(3,11,'backward');}`);
      const nextLang = await js(`import('/js/i18n.js').then(({lang,setLang})=>{const next=lang.value==='en'?'zh':'en';setLang(next);return next;})`);
      await wait(`document.querySelector('${desktopPanel} .p-title')?.textContent===${JSON.stringify(nextLang === 'en' ? 'Desktop Control settings' : '桌面控制设置')}`);
      assert.match(await js(`document.querySelector('${desktopPanel} .resource-choice-list').textContent`),/文本编辑器/,'locale change keeps the draft');
      assert.deepEqual(await js(`(()=>{const input=document.querySelector('.resource-choice-search');return [input.value,input===document.activeElement,input.selectionStart,input.selectionEnd,input.selectionDirection,input.closest('details').open,document.querySelectorAll('.resource-choice-add').length]})()`),
        ['no matching app',true,3,11,'backward',true,0],'locale change keeps the active search, caret, and filtered results');
      await js(`document.querySelector('${desktopPanel} button[type=submit]').click()`);
      await wait(`document.querySelector('.extension-resource-review') || /Configuration changed|配置已更改/.test(document.querySelector('${desktopPanel} .plugins-message')?.textContent||'')`);
      assert(await js(`!document.querySelector('.extension-resource-review')`),'a language refresh must not rebase the stale draft onto a new policy revision');
      assert.equal(await stored(),browserId);
      await js(`document.querySelector('${desktopPanel} [data-resource-action="reload"]').click()`);
      await wait(`document.querySelector('${desktopPanel} .resource-choice-list')?.textContent.includes('演示浏览器')`);
      await js(`document.getElementById('plugins-toggle').click()`);
      await wait(`document.querySelector('${card} .plugin-toggle:not(:disabled)')`);
      await js(`document.querySelector('${card} .plugin-toggle').click()`);
      await wait(`document.querySelector('${card} .plugin-toggle')?.getAttribute('aria-checked')==='false'`);
      assert.equal((await fetch(base+resource)).ok,false,'switch off deactivates the private resource');
      console.log('PASS Desktop Control UI: grouped entry, one enable switch, name/ID search, draft, confirmation, narrow layout, disable');
    }
  } catch (error) { console.error(error); process.exitCode = 1; }
  finally { win?.destroy(); await hub?.shutdown(); clearTimeout(watchdog); app.exit(process.exitCode || 0); }
});
