const { env, Bridge, fs, path, root } = require('./harness.cjs');
const assert = require('node:assert/strict');
const { once } = require('node:events');
(async () => {
  const e = env(); e.context.process.env.ASHUB_TOKEN = 'plugin-test';
  const configDir = e.dir;
  fs.mkdirSync(path.join(configDir, 'extensions'));
  fs.writeFileSync(path.join(configDir, 'extensions', 'sample.mjs'), 'throw new Error("listing must not import")');
  const plugin = e.load('src/plugins.ts').pluginCatalog(path.join(configDir, 'settings.json'))[0];
  const hub = e.hub().startHub({ host: '127.0.0.1', port: 0, webRoot: path.join(root, 'web'), makeBridge: o => {
    const b = new Bridge(o); b.getPluginStatus = () => [{ id: plugin.id, name: 'sample', state: 'loaded' }]; return b;
  } });
  await once(hub.server, 'listening');
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  const headers = { Authorization: 'Bearer plugin-test', 'Content-Type': 'application/json' };
  try {
    assert.equal((await fetch(base + '/api/plugins')).status, 401);
    assert.equal((await fetch(base + '/api/plugins', { method: 'PUT', headers: { ...headers, Origin: 'https://foreign.invalid' }, body: '{}' })).status, 403);
    let r = await fetch(base + '/api/plugins', { headers }); let data = await r.json();
    assert.equal(data.plugins.filter(p => !p.bundled).length, 1); assert(!data.plugins.some(p => p.builtin)); assert.equal(data.plugins[0].sessions.length, 0);
    const included=data.plugins.filter(p=>p.includedApp);
    const expected=['ashub-multi-machine','ashub-personal-assistant'];
    if (process.platform === 'darwin') expected.push('ashub-desktop-control');
    assert.deepEqual(included.map(p=>p.manifest.id).sort(), expected.sort());
    const managed=e.load('src/plugins.ts').pluginCatalog(path.join(configDir,'settings.json')).find(p=>p.packageName==='ashub-project-management');
    assert(managed.enabled && !data.plugins.some(p=>p.id===managed.id));
    assert(included.every(p=>p.bundled && !p.enabled && !p.autoApprove));
    for (const change of [{enabled:false},{autoApprove:true}]) {
      const result=await fetch(base+'/api/plugins',{method:'PUT',headers,body:JSON.stringify({id:managed.id,...change})});
      assert.equal(result.status,400);
    }
    const denied=await fetch(base+'/api/plugins',{method:'DELETE',headers,body:JSON.stringify({id:managed.id})});
    assert.equal(denied.status,409);assert.match(await denied.text(),/built into alpha/i);
    const unavailable=e.load('src/plugins.ts').pluginCatalog(path.join(configDir,'settings.json')).find(p=>p.packageName==='ashub-browser-automation');
    assert(unavailable.appManaged && unavailable.compatibilityError && !unavailable.enabled);
    const invalidEnable=await fetch(base+'/api/plugins',{method:'PUT',headers,body:JSON.stringify({id:unavailable.id,enabled:true})});
    assert.equal(invalidEnable.status,400,'an unavailable bundled browser cannot be enabled');
    assert.match(await invalidEnable.text(),/browser-pages/);
    assert(!(await (await fetch(base+'/api/plugins',{headers})).json()).plugins.some(p=>p.id===unavailable.id));
    const optional=included.find(p=>p.manifest.id==='ashub-personal-assistant');
    const toggleOptional = enabled => fetch(base+'/api/plugins',{method:'PUT',headers,body:JSON.stringify({id:optional.id,enabled})});
    assert.equal((await toggleOptional(true)).status,200);
    assert.equal((await fetch(base+'/api/config',{method:'PUT',headers,body:JSON.stringify({'ashub.plugins.bundledEnabled':[],'ashub.plugins.projectManagementId':optional.id})})).status,200);
    const refreshed=(await (await fetch(base+'/api/plugins',{headers})).json()).plugins;
    assert(!refreshed.some(p=>p.appManaged));
    assert.equal(JSON.parse(fs.readFileSync(path.join(configDir,'settings.json')))['ashub.plugins.projectManagementId'],managed.id);
    let next=refreshed.find(p=>p.id===optional.id);
    assert(next.enabled && !next.autoApprove,'configuration saves cannot change opt-in or approval');
    const consent=await fetch(base+'/api/plugins',{method:'PUT',headers,body:JSON.stringify({id:optional.id,autoApprove:true})});
    assert.equal(consent.status,200);
    const deletedApp=await fetch(base+'/api/plugins',{method:'DELETE',headers,body:JSON.stringify({id:optional.id})});
    assert.equal(deletedApp.status,200);
    const afterRemove=await deletedApp.json();
    assert(!afterRemove.plugins.some(p=>p.id===optional.id));
    assert(afterRemove.restorable.some(p=>p.id===optional.manifest.id));
    assert.equal((await fetch(base+'/api/config',{method:'PUT',headers,body:JSON.stringify({'ashub.plugins.bundledRemoved':[]})})).status,200);
    assert(!(await (await fetch(base+'/api/plugins',{headers})).json()).plugins.some(p=>p.id===optional.id));
    const restore=await fetch(base+'/api/plugins/install?action=restore',{method:'POST',headers,body:JSON.stringify({id:optional.manifest.id})});
    assert.equal(restore.status,200);
    next=(await (await fetch(base+'/api/plugins',{headers})).json()).plugins.find(p=>p.id===optional.id);
    assert(next && !next.enabled && !next.autoApprove);
    assert.equal((await toggleOptional(false)).status,200);
    await fetch(base + '/sessions', { method: 'POST', headers, body: JSON.stringify({ cwd: e.dir }) });
    r = await fetch(base + '/api/plugins', { headers }); data = await r.json();
    assert.equal(data.plugins[0].sessions[0].state, 'loaded');
    r = await fetch(base + '/api/plugins', { method: 'PUT', headers, body: JSON.stringify({ id: plugin.id, enabled: false }) });
    assert.equal(r.status, 200); data = await r.json();
    assert.equal(data.plugins[0].enabled, false); assert.equal(data.plugins[0].sessions[0].state, 'loaded');
    r = await fetch(base + '/api/config', { method: 'PUT', headers, body: JSON.stringify({ test: true }) }); assert.equal(r.status, 200);
    assert.equal(JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json')))['ashub.plugins.disabled'][0], plugin.id);
    for (const body of [{ id: plugin.id, enabled: 'false' }, { id: 'missing', enabled: true }, null]) {
      assert.equal((await fetch(base + '/api/plugins', { method: 'PUT', headers, body: JSON.stringify(body) })).status, 400);
    }
    assert.equal((await fetch(base + '/api/plugins', { method: 'PUT', headers, body: JSON.stringify({ id: 'builtin:agent', enabled: false }) })).status, 400);
    const auto = async body => fetch(base + '/api/plugins', { method: 'PUT', headers, body: JSON.stringify(body) });
    assert.equal(data.plugins[0].autoApprove, false);
    for (const value of [true, false]) {
      const savedPolicy = await auto({id:plugin.id,autoApprove:value});
      assert.equal(savedPolicy.status,200);
      assert.equal((await savedPolicy.json()).plugins.find(p=>p.id===plugin.id).autoApprove,value);
    }
    await auto({id:plugin.id,autoApprove:true});
    assert.equal((await fetch(base+'/api/config',{method:'PUT',headers,body:JSON.stringify({test:true,'ashub.plugins.autoApprove':[]})})).status,200);
    assert((JSON.parse(fs.readFileSync(path.join(configDir,'settings.json'))))['ashub.plugins.autoApprove'].includes(plugin.id),'stale global config cannot reset plugin consent');
    await auto({id:plugin.id,autoApprove:false});
    for(const body of [{id:plugin.id,autoApprove:'true'},{id:plugin.id,autoApprove:true,enabled:true},{id:'builtin:agent',autoApprove:true},{id:'missing',autoApprove:true}])
      assert.equal((await auto(body)).status,400);
    assert.equal((await fetch(base+'/api/plugins',{method:'PUT',body:JSON.stringify({id:plugin.id,autoApprove:true})})).status,401);
    assert.equal((await fetch(base+'/api/plugins',{method:'PUT',headers:{...headers,Origin:'https://foreign.invalid'},body:JSON.stringify({id:plugin.id,autoApprove:true})})).status,403);
    assert(!data.plugins.some(p => p.id.startsWith('builtin:')));
    for (const [id,namespace] of [['builtin:provider:openai','providers.openai'],['builtin:codex-provider','codex-provider']]) {
      assert.equal((await fetch(`${base}/api/plugins/config?id=${id}&namespace=${namespace}`, { headers })).status, 400);
      assert.equal((await fetch(base+'/api/plugins/config',{method:'PUT',headers,body:JSON.stringify({id,namespace,config:{},revision:'old'})})).status,400);
    }
    const configURL = base + '/api/plugins/config?id=' + plugin.id + '&namespace=sample';
    assert.equal((await fetch(configURL)).status, 401);
    assert.equal((await fetch(configURL, { method: 'PUT', headers: { ...headers, Origin: 'https://foreign.invalid' }, body: '{}' })).status, 403);
    let config = await (await fetch(configURL, { headers })).json();
    assert.deepEqual(config.config, {});
    let saved = await fetch(base + '/api/plugins/config', { method: 'PUT', headers, body: JSON.stringify({ id: plugin.id, namespace: 'sample', config: { endpoint: 'https://fixture.invalid', limit: 3 }, revision: config.revision }) });
    assert.equal(saved.status, 200); assert.equal(saved.headers.get('cache-control'), 'no-store');
    const stale = await fetch(base + '/api/plugins/config', { method: 'PUT', headers, body: JSON.stringify({ id: plugin.id, namespace: 'sample', config: {}, revision: config.revision }) });
    assert.equal(stale.status, 409);
    assert.equal((await fetch(base + '/api/plugins/config?id=' + plugin.id + '&namespace=providers', { headers })).status, 400);
    assert.equal((await fetch(base + '/api/plugins/config', { method: 'PUT', headers, body: JSON.stringify({ id: plugin.id, namespace: 'sample', config: [], revision: config.revision }) })).status, 400);
    config = await (await fetch(configURL, { headers })).json(); assert.equal(config.config.limit, 3);
    const desktop=included.find(p=>p.manifest.id==='ashub-desktop-control');
    const A='dev.fixture.AppA', B='dev.fixture.AppB';
    const file=path.join(configDir,'settings.json');
    const disk=()=>JSON.parse(fs.readFileSync(file,'utf8'));
    if (desktop) {
      const namespace='desktop-control';
      const url=`${base}/api/plugins/config?id=${desktop.id}&namespace=${namespace}`;
      assert.equal((await fetch(url,{headers})).status,400);
      const before=fs.readFileSync(file,'utf8');
      const put=await fetch(base+'/api/plugins/config',{method:'PUT',headers,body:JSON.stringify({id:desktop.id,namespace,config:{enabled:true,allowedApps:[A],approvedApps:[A]},revision:'initial'})});
      assert.equal(put.status,400);
      assert.equal(fs.readFileSync(file,'utf8'),before);
      for (const [bundle,name] of [[A,'Editor Fixture'],[B,'Browser Fixture']]) {
        const contents=path.join(e.os.homedir(),'Applications',`${name}.app`,'Contents');
        fs.mkdirSync(contents,{recursive:true});
        fs.writeFileSync(path.join(contents,'Info.plist'),`<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundle}</string><key>CFBundlePackageType</key><string>APPL</string></dict></plist>`);
      }
      const toggleDesktop=enabled=>fetch(base+'/api/plugins',{method:'PUT',headers,body:JSON.stringify({id:desktop.id,enabled})});
      const enabled=await toggleDesktop(true); assert.equal(enabled.status,200,await enabled.clone().text());
      const resource=base+'/api/plugin-resources/'+encodeURIComponent(desktop.id)+'/desktop-settings';
      const view=await fetch(resource,{headers}); assert.equal(view.status,200,await view.clone().text());
      const draft=(await view.json()).view.form;
      const action=values=>fetch(resource,{method:'POST',headers:{...headers,'X-Ashub-Locale':'zh'},body:JSON.stringify(values)});
      const picker=draft.fields.find(f=>f.id==='allowedApps');
      assert.equal(picker.type,'choices');
      assert.equal(picker.options.find(o=>o.value===A)?.label,'Editor Fixture');
      assert(!draft.fields.some(f=>f.id==='enabled'));
      assert.equal(draft.fields.find(f=>f.id==='captureBackend')?.advanced,true);
      const fields={...draft.values,allowedApps:A,captureBackend:'screencapturekit'};
      const response=await action({action:draft.action,values:fields});
      assert.equal(response.status,200,await response.clone().text());
      const {confirmation}=await response.json(); assert(confirmation?.id);
      assert.equal(confirmation.preview.fields.find(f=>f.label==='截图接口')?.value,'ScreenCaptureKit');
      assert.match(confirmation.preview.fields[0].value,/Editor Fixture/);
      assert.equal((await (await fetch(resource,{headers})).json()).view.form.fields.find(f=>f.id==='allowedApps').value,'');
      const confirmed=await action({confirm:confirmation.id}); assert.equal(confirmed.status,200,await confirmed.clone().text());
      assert.equal((await confirmed.json()).view.form.fields.find(f=>f.id==='allowedApps').value,A);
      const staleDesktop=await action({action:'save',values:{...fields,allowedApps:B}});
      assert.equal(staleDesktop.status,409);
      const reloaded=await action({action:'reload',values:{}});assert.equal(reloaded.status,200,await reloaded.clone().text());
      const current=(await reloaded.json()).view.form;
      assert.notEqual(current.values.revision,draft.values.revision);
      assert.equal(current.fields.find(f=>f.id==='allowedApps').value,A,'reload does not save the stale draft');
      const newPreview=await action({action:'save',values:{...fields,...current.values,allowedApps:B}});
      assert.equal(newPreview.status,200);assert((await newPreview.json()).confirmation?.id);
      assert.equal(disk()[namespace],undefined);
      assert.equal((await toggleDesktop(false)).status,200);
      console.log('PASS desktop config HTTP: private resource confirmation, generic config blocked');
    }
    // Same field names in an ordinary plugin namespace remain ordinary plugin data.
    const ordinary = { ...config.config, enabled: false, allowedApps: [B], approvedApps: [A] };
    const ordinarySave = await fetch(base + '/api/plugins/config', { method: 'PUT', headers,
      body: JSON.stringify({ id: plugin.id, namespace: 'sample', config: ordinary, revision: config.revision }) });
    assert.equal(ordinarySave.status, 200);
    assert.deepEqual((await ordinarySave.json()).config, ordinary);
    assert.deepEqual((await (await fetch(configURL, { headers })).json()).config, ordinary);
    assert.deepEqual(disk().sample, ordinary);
    assert.equal(disk()['ashub.plugins.disabled'][0], plugin.id);
    const uninstall = (id, options = {}) => fetch(base + '/api/plugins', {
      method: 'DELETE', headers, body: JSON.stringify({ id }), ...options,
    });
    await auto({ id: plugin.id, autoApprove: true });
    assert.equal((await uninstall(plugin.id, { headers: {} })).status, 401);
    assert.equal((await uninstall(plugin.id, { headers: { ...headers, Origin: 'https://foreign.invalid' } })).status, 403);
    assert.equal((await uninstall('builtin:agent')).status, 404);
    assert.equal((await uninstall('../outside')).status, 404);
    const removed = await uninstall(plugin.id);
    assert.equal(removed.status, 200, await removed.clone().text());
    assert(!(await removed.json()).plugins.some(p => p.id === plugin.id));
    assert(!fs.existsSync(path.join(configDir, 'extensions', 'sample.mjs')));
    const remaining = JSON.parse(fs.readFileSync(path.join(configDir, 'settings.json')));
    assert(!remaining['ashub.plugins.disabled'].includes(plugin.id));
    assert(!remaining['ashub.plugins.autoApprove'].includes(plugin.id));
    assert.equal(remaining.sample.limit, 3);
    assert.equal((await uninstall(plugin.id)).status, 404);
    // An explicit reference outside the managed directory is unregistered only.
    const outside = path.join(configDir, 'source.mjs');
    fs.writeFileSync(outside, 'export default () => {}');
    const settingsFile = path.join(configDir, 'settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ ...remaining, extensions: [outside] }));
    const external = (await (await fetch(base + '/api/plugins', {headers})).json()).plugins.find(p => p.source === outside);
    assert.equal((await uninstall(external.id)).status, 200);
    assert(fs.existsSync(outside));
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile)).extensions, []);
    console.log('PASS plugin removal: authentication, source confinement, settings retention and consent revocation');
    console.log('PASS plugin config HTTP: auth, namespace isolation, JSON validation, conflict protection');
    console.log('PASS plugin HTTP: authentication, origin, status, toggle, stale config, validation');
  } finally { await hub.shutdown(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
