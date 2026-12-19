import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getPluginConfig, savePluginConfig, pluginCatalog } from '../dist/plugins.js';
import { pluginDataDirectory } from '../dist/extensions/data-directory.js';
import { DesktopService } from '../examples/extensions/desktop-control/dist/service.js';
import { desktopStateFile, readDesktopState, writeDesktopSettings } from '../examples/extensions/desktop-control/dist/settings.js';
import { desktopSettingsResource } from '../examples/extensions/desktop-control/dist/configuration.js';
import { bindDesktopApplication, desktopApplicationSignal, leaseService } from '../examples/extensions/desktop-control/dist/leases.js';

const namespace='desktop-control', name='ashub-desktop-control', a='org.example.A', b='org.example.B';
const config={enabled:true,allowedApps:[a,b]};
function fixture(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'desktop-settings-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const file=path.join(dir,'settings.json');
  fs.writeFileSync(file,JSON.stringify({[namespace]:{...config,approvedApps:[a,b]}}));
  const stage=(id,manifest)=>{
    const root=path.join(dir,'extensions',id);
    fs.mkdirSync(root,{recursive:true});
    fs.writeFileSync(path.join(root,'package.json'),JSON.stringify({name:id,version:'1.0.0'}));
    fs.writeFileSync(path.join(root,'index.js'),'');
    fs.writeFileSync(path.join(root,'app.mjs'),'');
    fs.writeFileSync(path.join(root,'ashub-plugin.json'),JSON.stringify({id,...manifest}));
  };
  const catalog=()=>pluginCatalog(file).find(p=>p.manifest?.id===name&&!p.bundled);
  return {file,stage,catalog};
}

test('legacy package rejected; new desktop policy is not an editable host namespace',t=>{
  const {file,stage,catalog}=fixture(t);
  stage(name,{schemaVersion:1,defaults:{[namespace]:config}});
  assert.equal(catalog().sessionEnabled,false);
  assert.match(catalog().compatibilityError,/Upgrade the Desktop Control/);
  stage(name,{schemaVersion:2,entries:{session:'index.js',application:'app.mjs'},configNamespaces:[]});
  assert.equal(catalog().sessionEnabled,true);
  const {id}=catalog(), policy=desktopStateFile(pluginDataDirectory(file,id));
  assert.deepEqual(readDesktopState(policy).grants,[]);
  assert.equal(readDesktopState(policy).config.enabled,false);
  assert.throws(()=>getPluginConfig(file,id,namespace),/not declared/);
  assert.throws(()=>savePluginConfig(file,id,namespace,{...config,approvedApps:[a]},'initial'),/not declared/);
  assert(!fs.existsSync(policy));
});

test('desktop app selection keeps scope and approval distinct across preview, save and reopen',async t=>{
  const {file}=fixture(t);
  const policy=desktopStateFile(pluginDataDirectory(file,name));
  const signal=new AbortController().signal;
  let scans=0;
  const resource=desktopSettingsResource(policy,signal,async()=>{scans++;return [{value:a,label:'Editor'}, {value:b,label:'Browser'}];});
  // Legacy users who deliberately paused their previous scope stay paused until confirmation.
  const c='org.example.Legacy';
  writeDesktopSettings(policy,{enabled:false,allowedApps:[c]},'initial');
  const initial=await resource.view({locale:'en'});
  assert.deepEqual(initial.form.fields.map(f=>[f.id,f.type]),[['allowedApps','choices'],['planner','text'],['captureBackend','select']]);
  assert.equal(initial.form.fields[1].value,'');
  await assert.rejects(resource.prepare('save',{...initial.form.values,allowedApps:a,planner:'https://other.test'}),/Invalid/);
  const plan=await resource.prepare('save',{...initial.form.values,allowedApps:c,planner:'current'},{locale:'en'});
  assert.match(plan.preview.fields.find(f=>f.label==='Quick Find').value,/current.*provider/);
  assert.deepEqual(initial.form.fields[0].options.map(o=>o.value),[a,b,c]);
  assert.match(initial.note,/inactive/);assert.equal(initial.form.fields[0].value,c);
  const set=async allowedApps=>resource.prepare('save',{allowedApps,captureBackend:'legacy',revision:(await resource.view()).form.values.revision},{locale:'en'});
  const prepared=await set(`${a}\n${b}`);
  assert.match(prepared.preview.fields[0].value,/Editor · org\.example\.A/);assert.equal(readDesktopState(policy).config.enabled,false);
  await prepared.execute();
  const prefs=await resource.view();
  await (await resource.prepare('save',{...prefs.form.values,allowedApps:`${a}\n${b}`,planner:'current'})).execute();
  assert.equal(readDesktopState(policy).config.planner,'current');
  const first=new DesktopService(policy);const old=first.desktopApproval(a);old.remember();first.desktopApproval(b).remember();
  assert.equal(Object.hasOwn((await resource.view()).form.values,'approvedApps'),false);
  await first.close(); // app edits while no session-side service is running
  const stale=await set(`${a}\n${b}`);
  await (await set(b)).execute();await (await set(`${a}\n${b}`)).execute();
  await assert.rejects(stale.execute(),/changed/);
  assert.throws(()=>old.remember(),/changed/);
  assert.deepEqual(readDesktopState(policy).grants,[b]);
  assert.equal(scans,1,'language, preview and save reuse one local catalog');
  await assert.rejects(set('org.example.Missing'),/not in the local list/);
  const current=(await resource.view()).form.values;
  const revoke=await resource.prepare('revoke',{revision:current.revision,bundle:b});
  assert.deepEqual(readDesktopState(policy).grants,[b]);
  await revoke.execute();assert.deepEqual(readDesktopState(policy).grants,[]);
  const reloaded=await (await resource.prepare('reload',{})).execute();
  assert.equal(reloaded.form.fields[0].value,`${a}\n${b}`);assert.equal(scans,2);
  // A later generic settings write, including legacy pseudo-grants, is ignored.
  fs.writeFileSync(file,JSON.stringify({[namespace]:{...config,approvedApps:[a,b]}}));
  const restarted=new DesktopService(policy);t.after(()=>restarted.close());
  assert.equal(restarted.desktopApproval(a).approved,false);
  const state=readDesktopState(policy);
  await assert.rejects(resource.prepare('save',{enabled:'on',allowedApps:a,approvedApps:[a],revision:state.revision}),/Invalid/);
  assert.throws(()=>writeDesktopSettings(policy,{...state.config,grants:[a]},state.revision),/Invalid/);
});

test('switching the package off cancels live sessions, releases the window, and invalidates old grants-in-flight',async t=>{
  const {file}=fixture(t), policy=desktopStateFile(pluginDataDirectory(file,name));
  writeDesktopSettings(policy,{enabled:true,allowedApps:[a,b]},'initial');
  const calls=[];
  const reply=data=>({structuredContent:data,content:[]});
  const lease=await leaseService(policy,()=>new DesktopService(policy,{platform:'darwin',applicationSignal:()=>desktopApplicationSignal(policy),factory:()=>({
    async call(method){calls.push(method);return reply(({status:{permissions:{accessibility:true},background_input:true},apps:{apps:[{pid:1,bundle_id:a}]},windows:{windows:[{window_id:2}]},observe:{snapshot:'s1',window_id:2},release:{}})[method]);},
    async close(){},
  })}));
  t.after(()=>lease.release());
  const service=lease.service;
  await assert.rejects(service.windows(a),/plugin in Plugins/);
  assert.deepEqual(calls,[]);
  const activation=new AbortController(), end=bindDesktopApplication(policy,activation.signal);
  t.after(end);
  const owner=Symbol(), active=await service.acquireLease(owner,a,2);
  const pending=service.desktopApproval(b);
  service.desktopApproval(a).remember();
  activation.abort();
  assert.equal(active.signal.aborted,true);
  await end();
  assert.equal(calls.at(-1),'release');
  await assert.rejects(service.windows(a),/plugin in Plugins/);
  assert.throws(()=>service.desktopApproval(a),/plugin in Plugins/);
  const next=new AbortController();t.after(bindDesktopApplication(policy,next.signal));
  assert.throws(()=>pending.remember(),/changed/);
  assert.equal(service.desktopApproval(a).approved,true,'main switch pauses, not grants or removes permission');
  assert.equal(service.desktopApproval(b).approved,false);
});
