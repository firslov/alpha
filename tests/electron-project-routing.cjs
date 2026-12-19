// Run with node_modules/.bin/electron tests/electron-project-routing.cjs
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const http = require('node:http');
const { once } = require('node:events');
const root = path.resolve(__dirname, '../web');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ash-routing-'));
app.setPath('userData', tmp);
const timeout = setTimeout(() => app.exit(1), 30000);
app.whenReady().then(async () => {
  const providers = [
    { name: 'codex', models: [{ id: 'deep', thinkingLevels: ['high', 'max'] }] },
    { name: 'local', models: ['costly', 'cheap'].map(id => ({ id, thinkingLevels: ['low', 'medium', 'high'] })) },
    { name: 'other', models: [{ id: 'plain', thinkingLevels: [] }] }
  ];
  const writes = [];
  let win, hold = false, release;
  const server = http.createServer(async (req, res) => {
    const json = value => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(value)); };
    if (req.method !== 'GET') {
      let raw = ''; for await (const chunk of req) raw += chunk;
      writes.push([req.url, JSON.parse(raw)]); res.statusCode = 400; return json({ error: 'fixture' });
    }
    if (req.url === '/api/models') {
      if (hold) await hold;
      return json({ providers });
    }
    if (req.url === '/api/projects/session-backends') return json({ backends: [{ id: 'special', label: 'Special' }] });
    const file = path.join(root, new URL(req.url, 'http://localhost').pathname === '/' ? 'index.html' : req.url);
    if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) { res.writeHead(404); return res.end(); }
    let data = fs.readFileSync(file);
    if (file.endsWith('.html')) data = data.toString().replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
    if (path.basename(file) === 'projects.js') data = data.toString() + '\nexport { newProjectChat, modelPrices };';
    if (path.basename(file) === 'codex-quota.js') data = data.toString() + `
      window.setQuota = remaining => {
        const state = quotas.get('codex');
        state.snapshot = { is_available: true, windows: [{ seconds: 18000, remaining }] };
        state.expires = Date.now() + 300000;
        update();
      };`;
    res.setHeader('Content-Type', file.endsWith('.js') ? 'text/javascript' : file.endsWith('.css') ? 'text/css' : 'text/html');
    res.end(data);
  });
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false, nodeIntegration: false, contextIsolation: true } });
    await win.loadURL(`http://127.0.0.1:${server.address().port}`);
    const js = code => win.webContents.executeJavaScript(code);
    await js(`(async () => {
      const { newProjectChat, modelPrices } = await import('/js/projects.js');
      const { recommendRoute } = await import('/js/project-routing.js');
      document.documentElement.lang = 'en';
      const catalog = ${JSON.stringify(providers)}.flatMap(p => p.models.map(m => ({ ...m, provider: p.name })));
      window.route = opts => recommendRoute({ catalog, title: 'architecture', ...opts });
      window.checkPrices = raw => {
        localStorage.setItem('project-usage.prices.v1:["other","plain"]', raw);
        const card = document.createElement('div');
        modelPrices(card, { provider: 'other', model: 'plain', input: 1e6, cached: 0, output: 0 });
        const values = Array.from(card.querySelectorAll('input'), field => field.value);
        return [values, route({ mode: 'auto', provider: 'other' }).reason];
      };
      window.q = sel => document.querySelector('dialog ' + sel);
      window.set = (name, value) => {
        const field = q('[name=' + name + ']'); field.value = value;
        field.dispatchEvent(new Event(name === 'title' ? 'input' : 'change', { bubbles: true }));
      };
      window.start = async id => {
        const dialog = document.querySelector('dialog');
        if (dialog) await new Promise(resolve => { dialog.addEventListener('close', resolve, {once:true}); dialog.close(); });
        newProjectChat({ id, cwd: '/fixture' });
      };
      window.model = () => q('.project-model-toggle').textContent;
      localStorage.setItem('project-usage.prices.v1:["local","costly"]', '["10","1","5"]');
      localStorage.setItem('project-usage.prices.v1:["local","cheap"]', '["1","0","2"]');
    })()`);
    const wait = async code => {
      for (let i = 0; i < 150; i++) { if (await js(code)) return; await new Promise(r => setTimeout(r, 20)); }
      throw Error('Timeout: ' + code);
    };
    const ready = `q('[name=routingProvider]').options.length === 4`;
    const checkPrices = raw => js(`checkPrices(${JSON.stringify(raw)})`);
    for (const bad of ['', ' ', '0x10', '0b10', '0o10', '-1', '1e999', null, 0]) {
      const [values, reason] = await checkPrices(JSON.stringify([bad, '0', '2']));
      assert.deepEqual(values, ['', '0', '2']);
      assert.match(reason, /Local price unknown/);
    }
    for (const raw of ['{', '["1","2"]', '["1","2","3","4"]']) {
      const [values, reason] = await checkPrices(raw);
      assert.deepEqual(values, ['', '', '']);
      assert.match(reason, /Local price unknown/);
    }
    const [values, reason] = await checkPrices('[".5","0","1.25e-1"]');
    assert.deepEqual(values, ['.5', '0', '1.25e-1']);
    assert.match(reason, /\$0\.625 /);
    await js(`localStorage.removeItem('project-usage.prices.v1:["other","plain"]')`);
    assert.deepEqual(await js(`['查找定义','fix bug','架构迁移','independent review'].map(title => route({ title }).type)`), ['lookup','development','architecture','review']);
    assert.equal(await js(`route({quota:'5h 8% · 7d 85%'}).choice.model.id`), 'cheap');
    assert.equal(await js(`route({mode:'auto', provider:'codex', quota:'5h 0%'}).choice`), null);
    assert.equal(await js(`route({mode:'auto', provider:'missing'}).choice`), null);
    assert.equal(await js(`route({mode:'auto', provider:'other'}).choice.thinking`), 'default');
    await js(`start('a')`); await wait(ready);
    const initial = await js('model()');
    assert.equal(await js(`q('[name=routingMode]').value`), 'recommend');
    assert.match(await js(`set('title','复杂架构'); q('[aria-live=polite]').textContent`), /deep · codex · max/);
    assert.equal(await js(`set('routingMode','auto'); model()`), initial);
    assert.equal(await js(`set('routingProvider','local'); model()`), 'cheap · local');
    assert.match(await js(`set('routingTask','lookup'); q('[aria-live=polite]').textContent`), /\$3.*cheap · local · low/);
    assert.equal(await js(`set('routingMode','manual'); model()`), initial);
    await js(`set('routingMode','auto'); q('[data-choice=medium]').click(); set('title','review'); set('routingTask','review')`);
    assert.equal(writes.length, 0);
    await js(`q('.primary').click()`); await wait(`q('.project-error').textContent.includes('fixture')`);
    assert.deepEqual(writes.shift(), ['/api/projects/session', { projectId:'a', cwd:'/fixture', title:'review', isolated:false, provider:'local', model:'cheap', thinking:'medium' }]);
    await js(`start('b')`); await wait(ready);
    assert.equal(await js(`q('[name=routingMode]').value`), 'recommend');
    await js(`set('routingMode','manual'); start('a')`); await wait(ready);
    assert.equal(await js('model()'), 'cheap · local');
    assert.equal(await js(`q('.project-model-toggle').click(); q('.project-model-option[data-choice=default]').click(); set('title','lookup'); model()`), initial);
    await js(`start('b')`); await wait(ready);
    assert.equal(await js(`q('[name=routingMode]').value`), 'manual');
    await js(`start('quota')`); await wait(ready);
    assert.equal(await js(`setQuota(80); set('title','architecture'); set('routingMode','auto'); set('routingProvider','codex'); model()`), 'deep · codex');
    assert.deepEqual(await js(`setQuota(0); [model(), q('[name=routingProvider]').value, !!q('[data-choice=max]')]`), [initial, 'codex', false]);
    assert.equal(await js(`setQuota(80); model()`), 'deep · codex');
    assert.deepEqual(await js(`q('[data-choice=high]').click(); setQuota(0); [model(), q('[data-choice=high]').ariaPressed]`), ['deep · codex', 'true']);
    assert.equal(writes.length, 0);
    hold = new Promise(resolve => { release = resolve; });
    await js(`start('a')`);
    assert.equal(await js(`set('routingMode','manual'); q('.primary').disabled`), false);
    assert.equal(await js(`set('routingMode','auto'); set('title','lookup'); q('.primary').disabled`), true);
    await js(`q('.primary').dispatchEvent(new MouseEvent('click'))`);
    assert.equal(await js(`q('[name=title]').disabled`), false);
    release(); await wait(ready);
    assert.equal(writes.length, 0);
    await js(`q('.primary').click()`); await wait(`q('.project-error').textContent.includes('fixture')`);
    assert.deepEqual(writes.shift(), ['/api/projects/session', { projectId:'a', cwd:'/fixture', title:'lookup', isolated:false, provider:'local', model:'cheap', thinking:'low' }]);
    // Keep the catalog pending through manual submission; only the renderer timeout can unblock loading.
    hold = new Promise(resolve => { release = resolve; });
    try {
      assert.equal(await js(`(async () => {
        const timeout = AbortSignal.timeout;
        AbortSignal.timeout = ms => timeout.call(AbortSignal, Math.min(ms, 200));
        try {
          await start('a');
          set('title','timeout');
          return q('.primary').disabled;
        } finally { AbortSignal.timeout = timeout; }
      })()`), true);
      await wait(`!q('.primary').disabled && q('[aria-live=polite]').textContent.includes('Catalog unavailable')`);
      // The closed picker redraws its choices only when opened.
      await js(`q('.project-model-toggle').click()`);
      assert.equal(await js(`!!q('[data-choice=retry]')`), true);
      assert.equal(writes.length, 0);
      assert.equal(await js(`q('.project-model-option[data-choice=default]').click(); q('.primary').disabled`), false);
      await js(`q('.primary').click()`); await wait(`q('.project-error').textContent.includes('fixture')`);
      assert.deepEqual(writes.shift(), ['/api/projects/session', { projectId:'a', cwd:'/fixture', title:'timeout', isolated:false }]);
    } finally { release(); }
    hold = new Promise(resolve => { release = resolve; });
    await js(`start('a')`);
    assert.equal(await js(`q('.primary').disabled`), true);
    assert.equal(await js(`q('.project-model-toggle').click(); q('.project-model-option[data-choice=default]').click(); q('.primary').disabled`), false);
    await js(`document.documentElement.lang='zh'; start('a')`);
    await wait(`!!q('[data-choice="backend:special"]')`);
    await js(`q('.project-model-toggle').click(); q('[data-choice="backend:special"]').click(); set('title','独立审查')`);
    assert.equal(await js(`q('.primary').disabled`), false);
    release(); await wait(ready);
    assert.equal(await js('model()'), 'Special');
    await js(`q('.primary').click()`); await wait(`q('.project-error').textContent.includes('fixture')`);
    assert.deepEqual(writes, [['/api/projects/session', { projectId:'a', cwd:'/fixture', title:'独立审查', backend:'special' }]]);
    console.log('PASS isolated routing, prices/quota, consent, preferences, explicit choices and delayed catalog/backend');
  } finally {
    clearTimeout(timeout); win?.destroy(); server.close(); server.closeAllConnections();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}).then(() => app.exit(0), e => { console.error(e); app.exit(1); });
