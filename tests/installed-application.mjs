import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { zip } = require('./plugin-zip-fixture.cjs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-installed-app-'));
process.env.AGENT_SH_HOME = home;
const { PluginInstaller } = await import('../dist/plugin-installer.js');
const { pluginCatalog, setPluginEnabled } = await import('../dist/plugins.js');
const { ApplicationExtensionRegistry } = await import('../dist/extensions/application.js');
const { installedApplicationDefinitions } = await import('../dist/extensions/installed.js');
const { PluginRuntime, preparePluginRegistrations } = await import('../dist/plugin-runtime.js');
const { createCore } = await import('agent-sh');
const { activateAgent } = await import('agent-sh/agent');
test.after(() => fs.rmSync(home, {recursive:true,force:true}));
async function installed(t, manifest, code) {
  const dir=fs.mkdtempSync(path.join(home,'fixture-')),file=path.join(dir,'settings.json');fs.writeFileSync(file,'{}');
  const installer=new PluginInstaller(file);
  t.after(()=>installer.close());
  const preview=await installer.preview(zip({
    'release/package.json':JSON.stringify({name:manifest.id,version:'1.0.0',type:'module'}),
    'release/ashub-plugin.json':JSON.stringify(manifest),
    ...Object.fromEntries(Object.entries(code).map(([name,value])=>['release/'+name,value])),
  }));
  assert(preview.canInstall);
  const job=installer.confirm(preview.token);
  for(let i=0;i<200&&installer.status(job.id).state==='running';i++) await new Promise(r=>setTimeout(r,5));
  assert.equal(installer.status(job.id).state,'succeeded',installer.status(job.id).error);
  return {file,dir};
}
function kernel(t){
  const core=createCore({}),ctx=core.extensionContext({quit(){}});preparePluginRegistrations(ctx);activateAgent(ctx);preparePluginRegistrations(ctx);t.after(()=>core.kill());return ctx;
}

test('built-in scheduled tasks and voice input start automatically with toolbar panels', async t => {
  const profile = fs.mkdtempSync(path.join(home, 'included-'));
  const file = path.join(profile, 'settings.json');
  fs.writeFileSync(file, '{}');
  const registrations = new Map();
  const register = (id, definition) => {
    assert(!registrations.has(id));
    registrations.set(id, definition);
    return () => registrations.delete(id);
  };
  const services = {
    host: { snapshot: () => ({ sessions: [] }) },
    messages: {},
    interactions: { register },
    composerInputs: { supportsPcmWav: true, register },
    secrets: { read: () => undefined },
  };
  const registry = new ApplicationExtensionRegistry({
    settingsFile: file,
    definitions: [],
    discover: () => installedApplicationDefinitions(file, { services }),
  });
  t.after(() => registry.close());
  await registry.start();
  const entries = pluginCatalog(file);
  const packages = ['ashub-scheduled-tasks', 'ashub-voice-input'].map(id => entries.find(entry => entry.packageName === id));
  for (const entry of packages) {
    assert(entry?.bundled && entry.appManaged && entry.enabled);
    const feature = registry.snapshot().features.find(feature => feature.pluginId === entry.id);
    assert.equal(feature?.state, 'active');
    assert.equal(feature.ui.panels.length,1);
    await assert.rejects(registry.setEnabled(feature.id,false),/built into alpha/i);
  }
  assert.deepEqual([...registrations.keys()].sort(), ['dictation', 'settings', 'tasks']);
  assert.equal(registrations.get('dictation').audioFormat, 'pcm-wav');
  assert(!fs.existsSync(path.join(profile, 'extensions')));
});

test('upgrading a disabled scheduler pauses old jobs once, before catch-up; active schedules survive',async()=>{
  const {pluginDataDirectory}=await import('../dist/extensions/data-directory.js');
  const file=path.join(fs.mkdtempSync(path.join(home,'scheduler-')),'settings.json');
  const services={host:{snapshot:()=>({sessions:[{kind:'agent',instanceId:'here'}]})},messages:{},interactions:{register:()=>()=>{}}};
  const definition=()=>installedApplicationDefinitions(file,{services}).find(d=>d.name==='定时任务');
  const id=definition().pluginId,dir=pluginDataDirectory(file,id),store=path.join(dir,'tasks.json');
  fs.mkdirSync(dir,{recursive:true});
  const start=async()=>{
    const instance=await definition().create({signal:new AbortController().signal,onDispose(){}});
    instance.stop();return JSON.parse(fs.readFileSync(store));
  };
  const legacy={version:1,jobs:[{revision:'old',enabled:true,nextAt:Date.now()+3600000,runs:[]}]};
  const due={...legacy.jobs[0],nextAt:Date.now()-1000,config:{targetId:'here',cadence:'interval',intervalMinutes:5,timezone:'UTC',missed:'catchup',graceMinutes:30}};
  let submissions=0;services.messages.submit=()=>{submissions++;};
  fs.writeFileSync(store,JSON.stringify({version:1,jobs:[due]}));
  const paused=await start();assert.equal(paused.jobs[0].enabled,false);assert.notEqual(paused.jobs[0].revision,'old');
  assert.equal(submissions,0);assert.equal(paused.jobs[0].nextAt,due.nextAt);
  paused.jobs[0].enabled=true;paused.jobs[0].nextAt=legacy.jobs[0].nextAt;fs.writeFileSync(store,JSON.stringify(paused));
  assert.equal((await start()).jobs[0].enabled,true,'explicitly resumed tasks remain enabled');
  fs.writeFileSync(file,JSON.stringify({'ashub.plugins.bundledEnabled':[id]}));
  fs.writeFileSync(store,JSON.stringify(legacy));
  assert.deepEqual((await start()).jobs,legacy.jobs);
});

test('removing a legacy scheduler after pinning preserves its switch through first activation', async()=>{
  const {pinManagedPlugins}=await import('../dist/plugins.js');
  const {pluginDataDirectory}=await import('../dist/extensions/data-directory.js');
  for(const enabled of [false,true]) {
    const profile=fs.mkdtempSync(path.join(home,'migration-')),file=path.join(profile,'settings.json');
    const old=path.join(profile,'extensions','old-scheduler'),name='ashub-scheduled-tasks';
    fs.mkdirSync(old,{recursive:true});fs.writeFileSync(file,JSON.stringify({disabledExtensions:enabled?[]:['old-scheduler']}));
    fs.writeFileSync(path.join(old,'package.json'),JSON.stringify({name,version:'1.0.0'}));
    fs.writeFileSync(path.join(old,'ashub-plugin.json'),JSON.stringify({id:name,schemaVersion:1}));
    fs.writeFileSync(path.join(old,'index.mjs'),'export default () => {}');
    const entry=pluginCatalog(file).find(p=>p.packageName===name);
    assert.equal(entry.legacyDisabled,!enabled);
    const dir=pluginDataDirectory(file,entry.id),store=path.join(dir,'tasks.json');
    fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(store,JSON.stringify({version:1,jobs:[{enabled:true,nextAt:Date.now()+3600000,runs:[]}]}));
    pinManagedPlugins(file);fs.rmSync(old,{recursive:true});
    const services={host:{snapshot:()=>({sessions:[]})},messages:{},interactions:{register:()=>()=>{}}};
    const definition=installedApplicationDefinitions(file,{services}).find(d=>d.pluginId===entry.id);
    const instance=await definition.create({signal:new AbortController().signal,onDispose(){}});instance.stop();
    const data=JSON.parse(fs.readFileSync(store));assert.equal(data.builtIn,true);assert.equal(data.jobs[0].enabled,enabled,'legacy scheduler switch after directory cleanup');
  }
});

test('real ZIP application entry activates once per Hub, session entry once per kernel, shared install disable applies to both',async t=>{
  const f=await installed(t,{schemaVersion:2,id:'dual-example',entries:{session:'session.mjs',application:'application.mjs'},configNamespaces:['example'],defaults:{example:{greeting:'hello'}},requires:{hostApi:'^1',capabilities:['application-lifecycle','session-extensions']}},{
    'application.mjs':`export default ctx=>{ctx.services.record('application:'+ctx.getExtensionSettings('example',{}).greeting);ctx.onDispose(()=>ctx.services.record('cleanup'));return {stop(){ctx.services.record('stop')}}}`,
    'session.mjs':`export default ctx=>{ctx.agent.registerTool({name:'dual_probe',description:'probe',parameters:{type:'object',properties:{}},execute:async()=>({output:'ok'})})}`,
  });
  const events=[];
  const registry=new ApplicationExtensionRegistry({settingsFile:f.file,definitions:[],discover:()=>installedApplicationDefinitions(f.file,{services:{record:value=>events.push(value)}})});
  t.after(()=>registry.close());
  await registry.start();await registry.refresh();assert.deepEqual(events,['application:hello']);
  const feature=registry.snapshot().features[0],entry=pluginCatalog(f.file)[0];assert.equal(feature.pluginId,entry.id);
  const a=kernel(t),b=kernel(t),ra=new PluginRuntime(f.file),rb=new PluginRuntime(f.file);t.after(()=>{ra.close();rb.close()});
  await ra.load(a);await rb.load(b);assert(a.agent.getTools().some(t=>t.name==='dual_probe'));assert(b.agent.getTools().some(t=>t.name==='dual_probe'));
  assert.deepEqual(events,['application:hello'],'session kernels never activate application entry');
  await registry.setEnabled(feature.id,false);assert.deepEqual(events,['application:hello','stop','cleanup']);
  await registry.setEnabled(feature.id,true);assert.equal(events.filter(x=>x==='application:hello').length,2);
  setPluginEnabled(f.file,entry.id,false);await registry.refresh();assert.equal(registry.snapshot().features.find(p=>p.pluginId===entry.id).enabled,false);
  const disabled=new PluginRuntime(f.file),c=kernel(t);t.after(()=>disabled.close());assert.deepEqual(await disabled.load(c),['项目管理','定时任务']);assert(!c.agent.getTools().some(t=>t.name==='dual_probe'));
  assert(a.agent.getTools().some(t=>t.name==='dual_probe'),'running session kernel retains its snapshot');
});

test('application-only packages never import into a session; discovery exposes UI and bound namespaces',async t=>{
  const f=await installed(t,{schemaVersion:2,id:'app-ui-example',entries:{application:'app.mjs'},configNamespaces:['preferences'],defaults:{preferences:{label:'Hi'}},ui:{version:1,panels:[{id:'overview',title:'Example',components:[{type:'form',id:'settings',mode:'config',namespace:'preferences',fields:[{id:'label',label:'Label',type:'text'}]}]}]}},{
    'app.mjs':`import {writeFileSync} from 'node:fs';
      writeFileSync(new URL('./imported',import.meta.url),'yes');
      export default ctx=>{ctx.services.record(ctx.pluginId);try{ctx.getExtensionSettings('providers',{})}catch(e){ctx.services.record('namespace-rejected')}}`,
  });
  const calls=[],registry=new ApplicationExtensionRegistry({settingsFile:f.file,definitions:[],discover:()=>installedApplicationDefinitions(f.file,{services:{record:v=>calls.push(v)}})});t.after(()=>registry.close());
  const ctx=kernel(t),runtime=new PluginRuntime(f.file);t.after(()=>runtime.close());
  const marker=path.join(f.dir,'extensions','app-ui-example','imported');
  assert.deepEqual(await runtime.load(ctx),['项目管理','定时任务']);assert.deepEqual(calls,[]);
  assert(!fs.existsSync(marker),'session loading must not evaluate the application module');
  await registry.start();
  assert.equal(fs.readFileSync(marker,'utf8'),'yes');
  const snapshot=registry.snapshot(),feature=snapshot.features[0];assert.deepEqual(feature.configNamespaces,['preferences']);assert.equal(feature.ui.panels[0].components[0].namespace,'preferences');assert.deepEqual(calls,[feature.pluginId,'namespace-rejected']);
});

test('manually copied unsupported application capability remains visible and never imports code',async t=>{
  const dir=fs.mkdtempSync(path.join(home,'incompatible-')),root=path.join(dir,'extensions','bad-example');fs.mkdirSync(root,{recursive:true});const file=path.join(dir,'settings.json');fs.writeFileSync(file,'{}');
  fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:'bad-example',version:'1.0.0',type:'module'}));
  fs.writeFileSync(path.join(root,'ashub-plugin.json'),JSON.stringify({schemaVersion:2,id:'bad-example',entries:{application:'app.mjs'},requires:{capabilities:['unknown-capability']}}));
  fs.writeFileSync(path.join(root,'app.mjs'),'throw Error("must never import")');
  const registry=new ApplicationExtensionRegistry({settingsFile:file,definitions:[],discover:()=>installedApplicationDefinitions(file)});t.after(()=>registry.close());
  await registry.start();assert.equal(registry.snapshot().features[0].state,'error');assert.match(registry.snapshot().features[0].error,/unknown-capability/);assert(!registry.snapshot().features[0].error.includes('must never import'));
});

test('v2 session settings enforce declared namespaces and roll back a rejected activation',async t=>{
  const f=await installed(t,{schemaVersion:2,id:'session-config-example',entries:{session:'session.mjs'},configNamespaces:['declared']},{
    'session.mjs':`export default ctx=>{ctx.agent.registerTool({name:'must_rollback',description:'probe',parameters:{type:'object',properties:{}},execute:async()=>({output:'ok'})});ctx.getExtensionSettings('providers',{})}`,
  });
  const ctx=kernel(t),runtime=new PluginRuntime(f.file);t.after(()=>runtime.close());
  assert.deepEqual(await runtime.load(ctx),['项目管理','定时任务']);assert.match(runtime.status[0].error,/not declared/);assert(!ctx.agent.getTools().some(t=>t.name==='must_rollback'));
});

test('v2 entry-path migration is rejected before replacing a disabled package or either persisted choice',async t=>{
  const f=await installed(t,{schemaVersion:2,id:'entry-migration-example',entries:{application:'app.mjs'}},{'app.mjs':'export default()=>{}'});
  const entry=pluginCatalog(f.file)[0],registry=new ApplicationExtensionRegistry({settingsFile:f.file,definitions:[],discover:()=>installedApplicationDefinitions(f.file)});t.after(()=>registry.close());
  await registry.start();await registry.setEnabled('plugin-'+entry.id,false);setPluginEnabled(f.file,entry.id,false);
  const before=JSON.parse(fs.readFileSync(f.file));
  const installer=new PluginInstaller(f.file);t.after(()=>installer.close());
  const next={schemaVersion:2,id:'entry-migration-example',entries:{application:'app/start.mjs'}};
  await assert.rejects(installer.preview(zip({
    'release/package.json':JSON.stringify({name:next.id,version:'2.0.0',type:'module'}),
    'release/ashub-plugin.json':JSON.stringify(next),
    'release/app/start.mjs':'export default()=>{throw Error("must never activate upgraded entry")}',
  })),/entry changed; update this package manually to preserve its settings and enable state/);
  assert.deepEqual(JSON.parse(fs.readFileSync(f.file)),before);const current=pluginCatalog(f.file)[0];assert.equal(current.id,entry.id);assert.equal(current.enabled,false);assert.equal(current.version,'1.0.0');
  assert.equal(current.manifest.entries.application,'app.mjs');assert(fs.existsSync(path.join(current.packageRoot,'app.mjs')));assert(!fs.existsSync(path.join(current.packageRoot,'app/start.mjs')));
});

test('uninstall refuses dependent packages and busy work, and restores activation if removal fails',async t=>{
  const f=await installed(t,{schemaVersion:2,id:'removal-fixture',entries:{application:'app.mjs'}},{'app.mjs':'export default () => ({})'});
  const registry=new ApplicationExtensionRegistry({settingsFile:f.file,definitions:[],discover:()=>installedApplicationDefinitions(f.file)});
  t.after(()=>registry.close());await registry.start();
  const plugin=pluginCatalog(f.file)[0], featureId='plugin-'+plugin.id;
  const uninstall=(remove)=>registry.uninstallPlugin(plugin.id,()=>{},remove);
  let release;
  const pending=registry.run(featureId,()=>new Promise(r=>{release=r}));
  await assert.rejects(uninstall(()=>assert.fail()),/busy/);
  release();await pending;
  const dep=path.join(f.dir,'extensions','dependent');
  fs.mkdirSync(dep);fs.writeFileSync(path.join(dep,'index.mjs'),'export default ()=>{}');
  fs.writeFileSync(path.join(dep,'package.json'),JSON.stringify({name:'dependent',version:'1.0.0'}));
  fs.writeFileSync(path.join(dep,'ashub-plugin.json'),JSON.stringify({schemaVersion:2,id:'dependent',entries:{session:'index.mjs'},dependencies:[{id:'removal-fixture',minVersion:'1.0.0'}]}));
  await assert.rejects(uninstall(()=>assert.fail()),/Required by/);
  fs.renameSync(dep,path.join(f.dir,'unregistered-dependent'));
  await assert.rejects(uninstall(()=>{throw Error('fixture storage error')}),/fixture storage error/);
  assert.equal(registry.snapshot().features.find(entry=>entry.id===featureId).state,'active');
});
