import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-installed-compat-'));
process.env.AGENT_SH_HOME = home;
const { installedApplicationDefinitions } = await import('../dist/extensions/installed.js');
const { bundledPluginId, pluginCatalog, pluginHost, restorableApps } = await import('../dist/plugins.js');
const { canAutoApprovePlugin, setPluginAutoApproval } = await import('../dist/plugin-approvals.js');
test.after(() => fs.rmSync(home, { recursive: true, force: true }));

test('old browser shortcuts and consent cannot override the native browser or unrelated panels', async () => {
  const settings = path.join(home, 'settings.json'), browser = 'ashub-browser-automation', id = bundledPluginId(browser);
  const panels = [{ id: 'browser', title: '会话浏览器', components: [
    { type: 'action', label: '打开网页', action: 'composer.insert', value: '打开网页 https://' },
  ] }, { id: 'other', title: 'Additional tools', components: [{ type: 'text', text: 'Keep this panel' }] }];
  function install(folder, name) {
    const root = path.join(home, 'extensions', folder);
    fs.mkdirSync(root, { recursive: true });
    const manifest = { schemaVersion: 2, id: name, entries: { session: 'index.mjs' }, ui: { version: 1, panels } };
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module' }));
    fs.writeFileSync(path.join(root, 'index.mjs'), 'throw Error("must not import")');
    const file = path.join(root, 'ashub-plugin.json');
    fs.writeFileSync(file, JSON.stringify(manifest));
    return file;
  }
  const file = install('legacy-browser', browser), before = fs.readFileSync(file, 'utf8');
  install('second-copy', browser);
  install('another-browser', 'another-browser');
  const old = JSON.stringify({'ashub.plugins.bundledRemoved':[browser], 'ashub.plugins.disabled':[id],
    'ashub.plugins.autoApprove':[id], 'ashub.permissions.autoApprove':true, 'ashub.permissions.autoApproveScope':'files'});
  fs.writeFileSync(settings, old);
  const host = pluginHost(true), calls = [];
  const copies = pluginCatalog(settings,host).filter(p=>p.packageName===browser);
  assert.equal(copies.length,1);
  assert(copies[0].appManaged && copies[0].enabled && copies[0].sessionEnabled && copies[0].id===id);
  assert.deepEqual(restorableApps(settings),[]);
  assert(!canAutoApprovePlugin(settings,id,host));
  assert.throws(()=>setPluginAutoApproval(settings,id,true));
  const definitions = installedApplicationDefinitions(settings, { enableBrowserPages: (id, signal, vision) => {
    assert.equal(vision, true, 'the built-in browser receives capture capability automatically');
    calls.push({ id, signal });
  } });
  const definition = definitions.find(entry => entry.pluginId===id);
  assert(definition.appManaged && definition.initiallyEnabled && !definition.compatibilityError);
  assert.equal(definition.ui, undefined);
  assert.deepEqual(definitions.find(d=>d.ui?.panels.some(p=>p.id==='other')).ui.panels.map(p=>p.id),['browser','other']);
  const withoutBrowser = installedApplicationDefinitions(settings).find(d => d.pluginId === id);
  assert.match(withoutBrowser.compatibilityError, /Unsupported host capability: browser-pages/);
  assert.equal(withoutBrowser.create, undefined);
  assert.equal(withoutBrowser.initiallyEnabled,false);
  const controller = new AbortController();
  await definition.create({ signal: controller.signal, onDispose() {} });
  assert.deepEqual(calls, [{ id, signal: controller.signal }]);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(fs.readFileSync(settings, 'utf8'), old);
});
