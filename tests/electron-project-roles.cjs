// Actual project menu and dialog, using only loopback and a temporary profile.
const assert = require('node:assert/strict');
const fs = require('node:fs'), http = require('node:http'), os = require('node:os'), path = require('node:path');
const { once } = require('node:events');
const { app, BrowserWindow } = require('electron');
const webRoot = path.resolve(__dirname, '../web');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-project-roles-ui-'));
app.setPath('userData', temp); app.setPath('sessionData', temp);
app.commandLine.appendSwitch('disable-background-networking');
app.on('window-all-closed', () => {});
const watchdog = setTimeout(() => { console.error('Project role fixture timed out'); app.exit(1); }, 30000);
const projects = ['empty', 'saved'].map(id => ({ id, name: id, cwd: '/fixture/' + id, sessionIds: [] }));
const role = { id: 'writer', name: 'Report writer', systemPrompt: 'Review <em>literally</em> ' + 'x'.repeat(700),
  description: 'Only this report', tools: ['read_file', 'write_file'], writeRoot: '/fixture/saved', writePaths: ['reports/out.md'] };
const catalog = { projectId: 'saved', revision: 'r1', profiles: [role] };
const writes = [], reads = [];
let serverError, gate;
async function serve(req, res) {
  const { pathname } = new URL(req.url, 'http://localhost');
  const json = (data, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  if (pathname === '/api/projects' && req.method === 'GET') return json(projects);
  if (pathname === '/api/projects/workspaces') return json({});
  if (pathname === '/sessions') return json([]);
  const match = /^\/api\/projects\/(saved|empty)\/roles$/.exec(pathname);
  if (match && req.method === 'GET') {
    const id = match[1]; reads.push(id);
    if (id === 'saved' && gate) { gate.arrived(); await gate.hold; gate = null; }
    return json(id === 'saved' ? catalog : { projectId: id, revision: 'empty', profiles: [] });
  }
  if (req.method !== 'GET') {
    let body = ''; for await (const chunk of req) body += chunk;
    const data = JSON.parse(body);
    writes.push({ path: pathname, method: req.method, data });
    assert.equal(match?.[1], 'saved');
    assert.equal(data.projectId, catalog.projectId); assert.equal(data.id, role.id);
    if (data.revision !== catalog.revision) return json({ error: 'stale revision' }, 409);
    if (req.method === 'PATCH') { delete role.writeRoot; delete role.writePaths; }
    else { assert.equal(req.method, 'DELETE'); catalog.profiles = []; }
    catalog.revision = 'updated-' + writes.length;
    return json(catalog);
  }
  const file = path.resolve(webRoot, '.' + (pathname === '/' ? '/index.html' : pathname));
  if (!file.startsWith(webRoot + path.sep) || !fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return res.writeHead(404).end();
  const ext = path.extname(file);
  let contents = fs.readFileSync(file);
  if (ext === '.html') contents = contents.toString().replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, '');
  res.writeHead(200, { 'Content-Type': ext === '.js' ? 'text/javascript' : ext === '.css' ? 'text/css' : 'text/html' }).end(contents);
}

app.whenReady().then(async () => {
  const server = http.createServer((req, res) => void serve(req, res).catch(error => { serverError = error; res.destroy(); }));
  let win;
  try {
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const origin = `http://127.0.0.1:${server.address().port}`;
    win = new BrowserWindow({ show: false, width: 760, height: 730, webPreferences: { contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (r, cb) => cb({ cancel: new URL(r.url).origin !== origin }));
    await win.loadURL(origin);
    const js = expr => win.webContents.executeJavaScript(expr);
    const wait = async expr => {
      for (let i = 0; i < 180; i++) {
        if (serverError) throw serverError;
        if (await js(expr)) return;
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      throw Error('UI timeout: ' + expr + ': ' + await js(`$('dialog')?.textContent`));
    };
    await js(`(async()=>{
      window.$ = selector => document.querySelector(selector);
      $('#page-loader')?.remove(); localStorage.setItem('ash.lang','zh');
      window.i18n = await import('/js/i18n.js');
      (await import('/js/store.js')).setSessions([]);
      (await import('/js/projects.js')).showProjects(true);
      window.manage = id => {
        const bar = $('[data-project-id="' + id + '"]').closest('.project-heading');
        bar.querySelector('.project-more').click();
      };
      window.act = label => [...document.querySelectorAll('.project-roles button')].find(b => b.textContent === label).click();
    })()`);
    await wait(`!!$('[data-project-id="saved"]')`);
    assert(!await js(`!!$('#sa-toggle,#subagent-panel,#sa-types,#sa-custom')`));
    assert.deepEqual(reads, [], 'no background role reads');
    const close = async () => { await js(`$('dialog .project-manage').click()`); await wait(`!$('dialog')`); };
    const openRoles = async () => {
      await js(`manage('saved')`); await wait(`!!$('.project-roles')`);
      assert.equal(await js(`$('.project-roles').open`), false);
      await js(`$('.project-roles > summary').click(); $('.project-roles details summary').click()`);
    };
    const arrived = Promise.withResolvers(), hold = Promise.withResolvers();
    gate = { arrived: arrived.resolve, hold: hold.promise };
    await js(`manage('saved')`); await arrived.promise; await close();
    await js(`manage('empty')`); hold.resolve();
    await wait(`performance.getEntriesByType('resource').filter(r => r.name.endsWith('/roles')).length === 2`);
    assert(await js(`!$('.project-roles') && !$('.project-saved-roles').offsetHeight`));
    await close();
    console.log('PASS no retired menu, no empty-project controls, no stale response crossing projects');
    await openRoles();
    assert.equal(await js(`$('.project-role-prompt').textContent`), role.systemPrompt);
    assert(await js(`!$('.project-roles em, .project-roles input, .project-roles select, .project-roles textarea')`));
    assert.equal(await js(`$('.project-role-files').textContent`), '/fixture/saved\nreports/out.md');
    assert(await js(`$('.project-form').scrollWidth <= $('.project-form').clientWidth && $('.project-role-prompt').clientHeight > 0`));
    await js(`act('撤销写入授权')`);
    assert.equal(await js('document.activeElement.textContent'), '取消');
    await js(`act('取消')`); assert.equal(writes.length, 0);
    const focus = [await js(`document.activeElement.matches('.project-roles button') && document.activeElement.textContent === '撤销写入授权'`)];
    await js(`act('删除角色'); act('取消')`); assert.equal(writes.length, 0);
    focus.push(await js(`document.activeElement.matches('.project-roles button') && document.activeElement.textContent === '删除角色'`));
    await js(`act('撤销写入授权'); act('确认撤销授权')`);
    await wait(`!!$('.project-roles') && !$('.project-role-files')`);
    assert.deepEqual(writes[0], { path: '/api/projects/saved/roles', method: 'PATCH', data: { projectId: 'saved', revision: 'r1', id: 'writer' } });
    assert(!await js(`$('.project-roles').textContent.includes('撤销写入授权')`));
    focus.push(await js(`document.activeElement === $('.project-roles > summary')`));
    console.log('PASS collapsed instructions and permissions, narrow layout, cancel and immediate write revocation');
    catalog.revision = 'other-window';
    await js(`$('.project-roles details summary').click(); act('删除角色'); act('确认删除角色')`);
    await wait(`$('.project-saved-roles [role=alert]')?.textContent.includes('重新打开')`);
    assert.equal(writes.length, 2); assert.equal(catalog.profiles.length, 1);
    focus.push(await js(`document.activeElement === $('.project-footer button:not(.project-delete):not(.primary)')`));
    await close(); await js(`i18n.setLang('en')`); await openRoles();
    await js(`act('Delete role'); act('Confirm deletion')`);
    await wait(`!$('.project-roles') && !$('.project-saved-roles').offsetHeight`);
    assert.equal(writes.length, 3); assert.equal(catalog.profiles.length, 0);
    assert.deepEqual(writes.at(-1), { path: '/api/projects/saved/roles', method: 'DELETE', data: { projectId: 'saved', revision: 'other-window', id: 'writer' } });
    assert.ifError(serverError);
    focus.push(await js(`document.activeElement === $('.project-footer button:not(.project-delete):not(.primary)')`));
    assert.deepEqual(focus,[true,true,true,true,true],'focus after cancelling revoke/delete, revoking, conflict and final deletion');
    console.log('PASS role focus on both cancel paths, revoke, conflict and final deletion');
    console.log('PASS stale deletion blocked without retry, fresh explicit confirmation removes last role');
  } finally {
    win?.destroy(); server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    fs.rmSync(temp, { recursive: true, force: true });
  }
}).then(() => { clearTimeout(watchdog); app.exit(0); }, error => { clearTimeout(watchdog); console.error(error); app.exit(1); });
