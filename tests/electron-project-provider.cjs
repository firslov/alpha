// Exercise the real project conversation picker against a loopback-only fixture API.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const assert = require('node:assert/strict');
const { once } = require('node:events');

const root = path.resolve(__dirname, '../web');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-project-provider-'));
const userData = path.join(tmp, 'userData');
fs.mkdirSync(userData);
app.setPath('userData', userData);
app.setPath('sessionData', userData);

const project = { id: 'project', name: 'Fixture project', cwd: '/workspace/fixture', sessionIds: [] };
const backend = { id: 'google-antigravity', label: 'Google Antigravity (Experimental)', taskProfile: 'inline-review' };
const model = { id: 'fixture-model', thinkingLevels: ['high'] };
const rejection = 'Fixture: creation rejected';
const submissions = [];
let backendRequests = 0, release, hasCache = false;
let delayed = new Promise(resolve => { release = resolve; });
const removedControls = '.project-review-policy, .project-review-toggle, .project-review-setup';

async function serve(req, res) {
  const pathname = new URL(req.url, 'http://localhost').pathname;
  const json = (value, status = 200) => {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };
  if (req.method === 'GET') {
    if (pathname === '/api/projects/session-backends') {
      backendRequests++;
      return json({backends:[backend]}); // Older server; this URL must not be consulted.
    }
    if (pathname === '/api/models') {
      const cached = req.headers.prefer === 'respond-async';
      if (!cached && !req.url.includes('refresh=1')) await delayed;
      return json({localModelsRefreshAt:cached ? 0 : Date.now()+30000, providers:[{name:'codex',models:[model]},
        cached && !hasCache ? {name:'antigravity',models:[]} : cached || req.url.includes('refresh=1')
          ? {name:'antigravity',models:[{id:'antigravity/gemini-neon',thinkingLevels:['low','high']}]}
          : {name:'antigravity',models:[],unavailable:true,unavailableCode:'session_new_timeout',cachedModelIds:['antigravity/gemini-neon']}]});
    }
    if (pathname === '/api/projects') return json([project]);
    if (pathname === '/api/projects/workspaces') return json({});
    if (pathname === '/api/settings/network') return json({ proxyEnabled: true, sessions: {} });
    if (pathname === '/sessions') return json([]);
  }
  if (req.method === 'POST' && pathname === '/api/projects/session') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    submissions.push(JSON.parse(raw));
    // Stay in the dialog so switching back can be tested without opening a session.
    return json({ error: rejection }, 400);
  }
  const file = path.join(root, pathname === '/' ? 'index.html' : pathname);
  if (!file.startsWith(root + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) {
    res.writeHead(404).end();
    return;
  }
  const type = path.extname(file);
  let content = fs.readFileSync(file);
  if (type === '.html') content = content.toString().replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
  res.setHeader('Content-Type', type === '.js' ? 'text/javascript' : type === '.css' ? 'text/css' : 'text/html');
  res.end(content);
}

const watchdog = setTimeout(() => {
  console.error('Project provider fixture timed out');
  app.exit(1);
}, 30000);

app.whenReady().then(async () => {
  let server, win, serverError;
  try {
    server = http.createServer((req, res) => {
      serve(req, res).catch(error => {
        serverError = error;
        res.writeHead(500).end();
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    win = new BrowserWindow({ show: false, width: 1180, height: 850,
      webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    await win.loadURL(`http://127.0.0.1:${server.address().port}`);
    const js = source => win.webContents.executeJavaScript(source);
    const wait = async condition => {
      for (let i = 0; i < 150; i++) {
        if (serverError) throw serverError;
        if (await js(condition)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw new Error(`UI timeout: ${condition}`);
    };
    const query = selector => `document.querySelector(${JSON.stringify(selector)})`;
    const click = selector => js(`${query(selector)}.click()`);
    const toggle = 'dialog .project-model-toggle';
    const hint = '#project-task-backend-hint';
    const checkout = 'dialog input[type=checkbox]';
    const primary = 'dialog .primary';
    const option = label => `[...document.querySelectorAll('dialog .project-model-option')].find(b => b.textContent.trim() === ${JSON.stringify(label)})`;
    const visible = selector => `!!${query(selector)}?.getClientRects().length`;
    const choiceVisibility = `[...document.querySelectorAll('dialog .project-choices')].map(el => !!el.getClientRects().length)`;
    const openCreate = async () => {
      await click('.project-heading .project-more');
      await click('dialog .project-add-conversation');
      await wait(`!!${query(toggle)}`);
    };
    const submit = async () => {
      await click(primary);
      await wait(`${query('dialog .project-error')}?.textContent === ${JSON.stringify(rejection)} && !${query(primary)}.disabled`);
    };

    await js(`(async () => {
      document.getElementById('page-loader')?.remove();
      localStorage.setItem('ash.lang', 'en');
      (await import('/js/projects.js')).showProjects(true);
    })()`);
    await wait(`!!${query('.project-toggle')}`);
    await click('.project-toggle');
    await wait(`!!${query('.project-heading .project-more')}`);
    await openCreate();
    await click(toggle);
    await wait(`!!${option(model.id + 'codex')}`);
    assert.equal(await js(`!!${option('Gemini Neonantigravity')}`),false);
    await js(`${option(model.id + 'codex')}.click();document.querySelector('dialog [data-choice=high]').click()`);
    await click(toggle);
    release();
    await wait(`!!document.querySelector('dialog [data-choice="retry:antigravity"]:enabled')`);
    assert.match(await js(`document.querySelector('dialog .project-model-option:disabled').textContent`),/Gemini Neon/);
    await js(`document.querySelector('dialog [data-choice="retry:antigravity"]').click()`);
    await wait(`!!${option('Gemini Neonantigravity')} && !!${option(model.id + 'codex')}`);
    assert.equal(await js(`document.querySelector('dialog [data-choice=high]').ariaPressed`),'true');
    assert.equal(await js(`${option(model.id + 'codex')}.ariaPressed`),'true');
    assert.equal(backendRequests,0);
    assert.equal(await js(`!!${option(backend.label)}`),false);
    await js(`${option(model.id + 'codex')}.click()`);
    const retained = await js(`document.querySelector('dialog [data-choice=high]').ariaPressed`);
    await submit();
    assert.deepEqual([retained, submissions[0].provider, submissions[0].model, submissions[0].thinking],
      ['true', 'codex', model.id, 'high'], 'reselecting the current model preserves effort in the UI and POST');
    await click(checkout);
    await js(`document.querySelectorAll('dialog .project-choices').forEach(group => group.lastElementChild.click())`);
    await click(toggle);
    assert.equal(await js(`!!${option(backend.label)}`), false);
    await js(`${option('Gemini Neonantigravity')}.click()`);
    assert.equal(await js(`!!${query(hint)}`),false);
    assert.deepEqual(await js(choiceVisibility), [true,true]);
    await js(`document.querySelector('dialog [data-choice=low]').click()`);
    await submit();
    assert.deepEqual(submissions[1], {projectId:project.id,cwd:project.cwd,isolated:true,
      model:'antigravity/gemini-neon',provider:'antigravity',thinking:'low',proxyEnabled:false});
    await click(toggle);
    await js(`${option(model.id + 'codex')}.click()`);
    assert.equal(await js(visible(hint)), false);
    assert.equal(await js(`!!${query(removedControls)}`), false);
    assert.equal(await js(`${query(toggle)}.hasAttribute('aria-describedby')`), false);
    assert.equal(await js(visible(checkout)), true);
    assert.equal(await js(`${query(checkout)}.disabled`), false);
    assert.deepEqual(await js(choiceVisibility), [true, true]);
    await submit();
    assert.deepEqual(submissions[2], { projectId: project.id, cwd: project.cwd, isolated: true,
      model: model.id, provider: 'codex', thinking: 'default', proxyEnabled: false });

    await js(`${query('dialog')}.close()`);
    await wait(`!${query('dialog')}`);
    await click('.project-heading .project-more');
    assert.equal(await js(`!!${query(removedControls)}`), false);
    await js(`${query('dialog')}.close()`);
    await wait(`!${query('dialog')}`);
    hasCache = true;
    delayed = new Promise(resolve => { release = resolve; });
    await openCreate();
    await click(toggle);
    await wait(`!!${option(model.id + 'codex')}`);
    await js(`${option('Gemini Neonantigravity')}.click()`);
    release();
    await wait(`document.querySelector('dialog .primary').disabled && document.querySelector('dialog .project-model-toggle').textContent.includes('Gemini Neon')`);
    await click(toggle);
    await js(`document.querySelector('dialog [data-choice=default]').click()`);
    assert.equal(await js(`document.querySelector('dialog .primary').disabled`),false);
    assert.equal(await js(`!!${option(backend.label)}`), false);
    assert.equal(await js(visible(hint)), false);
    await submit();
    assert.deepEqual(submissions[3], { projectId: project.id, cwd: project.cwd, isolated: false });
    assert.equal(submissions.length, 4);
    assert.equal(backendRequests, 0);
    // A provider removal invalidates the previous list even if the replacement GET fails.
    await click(toggle);
    await js(`${option(model.id + 'codex')}.click();
      const priorFetch=window.fetch;
      window.fetch=(url,options)=>url==='/api/models'?Promise.resolve(new Response('',{status:503})):priorFetch(url,options);
      document.dispatchEvent(new CustomEvent('ash:models-changed'));
      window.fetch=priorFetch; void 0;`);
    await click(toggle);
    await wait(`!!document.querySelector('dialog [data-choice=retry]')`);
    assert.equal(await js(`${query(primary)}.disabled`),true,'invalidated selection cannot be submitted');
    assert.equal(await js(`!!${option(model.id + 'codex')}`),false,'invalidated models are not selectable');
    console.log('PASS only ordinary models, full provider settings and default model creation');
  } finally {
    win?.destroy();
    server?.closeAllConnections();
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    clearTimeout(watchdog);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
