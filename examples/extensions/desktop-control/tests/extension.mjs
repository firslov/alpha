import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { DesktopService } from '../dist/service.js';
import { leaseService } from '../dist/leases.js';
import { activateDesktopControl, isDesktopControlTool } from '../dist/plugin.js';
import { isolateDesktopTools } from '../dist/isolation.js';
import { writeDesktopSettings, readDesktopState, readDesktopSettings, desktopStateFile } from '../dist/settings.js';
const run=promisify(execFile);
const home=fs.mkdtempSync(path.join(os.tmpdir(),'desktop-extension-'));
process.env.AGENT_SH_HOME=home;
const {createCore}=await import('agent-sh');
const {activateAgent}=await import('agent-sh/agent');
const {loadBuiltinExtensions}=await import('agent-sh/extensions');
const host=process.env.ASHUB_TEST_ROOT;
const hostModule=async name=>import(pathToFileURL(path.join(host,'dist',name)).href);
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const reply=data=>({content:[{type:'text',text:JSON.stringify(data)}],structuredContent:data});
function makeService(file){
 writeDesktopSettings(file,{enabled:true,allowedApps:['com.test.App']},readDesktopState(file).revision);
 const calls=[];
 const service=new DesktopService(file,{platform:'darwin',factory:()=>({async call(name,args){
  calls.push(name);
  if(name==='status')return reply({permissions:{accessibility:true},background_input:true});
  if(name==='apps')return reply({apps:[{bundle_id:'com.test.App',pid:1}]});
  if(name==='windows')return reply({windows:[{window_id:100}]});
  if(name==='observe')return reply({snapshot:'s1',window_id:100,elements:[]});
  if(name==='release')return reply({});
  throw Error(name);
 },async close(){calls.push('closed');}})});
 return {service,calls};
}
test.after(()=>fs.rmSync(home,{recursive:true,force:true}));

test('installer produces a dependency-free, importable extension and preserves unrelated settings',async t=>{
 const targetHome=path.join(home,'install');fs.mkdirSync(targetHome);
 const settings=path.join(targetHome,'settings.json');fs.writeFileSync(settings,'{"unchanged":true}');
 const before=fs.readFileSync(settings,'utf8');
 const install=new URL('../scripts/install.mjs',import.meta.url).pathname;
 const uninstall=new URL('../scripts/uninstall.mjs',import.meta.url).pathname;
 await run(process.execPath,[install,'--home',targetHome]);
 const dir=path.join(targetHome,'extensions/ashub-desktop-control');
 assert(!fs.existsSync(path.join(dir,'node_modules')));
 fs.accessSync(path.join(dir,'native/capture'),fs.constants.X_OK);
 const entry=pathToFileURL(path.join(dir,'index.js')).href;
 const imported=await run(process.execPath,['--input-type=module','-e',`const m=await import(${JSON.stringify(entry)});if(typeof m.default!=='function')throw Error('missing activation');console.log('ok')`],{cwd:os.tmpdir()});
 assert.match(imported.stdout,/ok/);
 for(const script of [install,uninstall])for(const bad of ['', '  ']){
  await assert.rejects(run(process.execPath,[script,'--home',bad],{cwd:home,env:{...process.env,AGENT_SH_HOME:targetHome}}),/Usage/);
  assert(fs.existsSync(dir));
 }
 await run(process.execPath,[install,'--home',targetHome]); // upgrade/reinstall
 assert.equal(fs.readFileSync(settings,'utf8'),before);
 fs.mkdirSync(path.join(targetHome,'extensions/other'));fs.writeFileSync(path.join(targetHome,'extensions/other/index.js'),'untouched');
 await run(process.execPath,[uninstall,'--home',targetHome]);assert(!fs.existsSync(dir));
 assert(fs.existsSync(path.join(targetHome,'extensions/other/index.js')));assert.equal(fs.readFileSync(settings,'utf8'),before);
 fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'index.js'),'unknown');
 await assert.rejects(run(process.execPath,[install,'--home',targetHome]));assert.equal(fs.readFileSync(path.join(dir,'index.js'),'utf8'),'unknown');
 await assert.rejects(run(process.execPath,[uninstall,'--home',targetHome]));
});

test('reference-counted lifecycle shares a driver and config changes revoke live ownership',async t=>{
 const file=path.join(home,'lease-settings.json');const {service,calls}=makeService(file);
 const a=await leaseService(file,()=>service),b=await leaseService(file,()=>{throw Error('must share driver');});
 t.after(async()=>{await a.release();await b.release();});
 const owner=Symbol();await service.acquire(owner,'com.test.App',100);
 await a.release();assert.equal((await service.status()).busy,true);assert(!calls.includes('closed'));
 writeDesktopSettings(file,{enabled:false,allowedApps:[]},readDesktopState(file).revision);
 for(let i=0;i<100&&(await service.status()).busy;i++)await wait(10);
 assert.equal((await service.status()).busy,false);assert(calls.includes('release'));
 await b.release();assert(calls.includes('closed'));
});

test('saving via a command does not let the settings watcher cancel a later new task',async t=>{
 const file=path.join(home,'command-settings.json');const {service}=makeService(file);
 const lease=await leaseService(file,()=>service);t.after(()=>lease.release());
 await service.save({enabled:true,allowedApps:['com.test.App','com.test.Other']},readDesktopState(file).revision);
 await service.acquire(Symbol(),'com.test.App',100);await wait(600);
 assert.equal((await service.status()).busy,true);
});

async function stagedDesktop(t, approve, driver, planner) {
 const {PluginRuntime,preparePluginRegistrations}=await hostModule('plugin-runtime.js');
 const {pluginCatalog}=await hostModule('plugins.js');
 const {pluginDataDirectory}=await hostModule('extensions/data-directory.js');
 const {ApplicationExtensionRegistry}=await hostModule('extensions/application.js');
 const {installedApplicationDefinitions}=await hostModule('extensions/installed.js');
 const profile=fs.mkdtempSync(path.join(home,'profile-'));
 const staged=path.join(profile,'extensions','ashub-desktop-control');fs.mkdirSync(staged,{recursive:true});
 for(const entry of ['package.json','ashub-plugin.json','index.js','dist','scripts'])fs.cpSync(new URL('../'+entry,import.meta.url),path.join(staged,entry),{recursive:true});
 const file=path.join(profile,'settings.json');fs.writeFileSync(file,'{}');
 const registry=new ApplicationExtensionRegistry({settingsFile:file,definitions:[],discover:()=>installedApplicationDefinitions(file,{services:{interactions:{register:()=>()=>{}}}})});
 t.after(()=>registry.close());await registry.start();
 const core=createCore({});t.after(()=>core.kill());const ctx=core.extensionContext({quit(){}});
 preparePluginRegistrations(ctx);activateAgent(ctx);preparePluginRegistrations(ctx);
 await loadBuiltinExtensions(ctx,['codex-provider','file-autocomplete']);
 const installed=pluginCatalog(file).filter(entry=>entry.manifest?.id==='ashub-desktop-control');
 assert.equal(installed.length,1);
 const [plugin]=installed;
 assert.equal(plugin.packageRoot,staged);
 const policy=desktopStateFile(pluginDataDirectory(file,plugin.id));
 if(driver){
  const {leaseService,desktopApplicationSignal}=await import(pathToFileURL(path.join(staged,'dist/leases.js')).href);
  const lease=await leaseService(policy,()=>new DesktopService(policy,{platform:'darwin',applicationSignal:()=>desktopApplicationSignal(policy),factory:()=>driver}));
  t.after(()=>lease.release());
 }
 const runtime=new PluginRuntime(file,undefined,undefined,undefined,undefined,undefined,approve,planner);t.after(()=>runtime.close());
 const loaded=await runtime.load(ctx);
 assert.deepEqual(loaded,['桌面控制','项目管理','定时任务'],JSON.stringify(runtime.status));
 const status=runtime.status.find(p=>p.id===plugin.id);assert.equal(status?.state,'loaded');assert.deepEqual(status.configNamespaces,[]);
 return {file,policy,plugin,registry,runtime,ctx};
}

test('alpha discovers and loads the v2 desktop extension through PluginRuntime',{skip:!host},async t=>{
 const {PluginRuntime}=await hostModule('plugin-runtime.js');
 const {getPluginConfig,savePluginConfig}=await hostModule('plugins.js');
 const {file,policy,plugin,registry,runtime,ctx}=await stagedDesktop(t,async()=>false);
 const tools=ctx.agent.getTools().filter(t=>t.name.startsWith('desktop_'));assert.equal(tools.length,8);
 const schema=tools.find(t=>t.name==='desktop_act').input_schema.properties;
 const lookup=tools.find(t=>t.name==='desktop_start').input_schema.properties.lookup;
 assert.deepEqual(lookup.required,['searchHost','query','route']);assert.equal(lookup.additionalProperties,false);
 assert.deepEqual(lookup.properties.route,schema.route);assert.deepEqual(lookup.properties.section,schema.section);
 assert(schema.action.enum.includes('LOOKUP'));assert.equal(schema.searchHost.type,'string');
 assert.deepEqual(schema.section.required,['from','until']);assert.equal(schema.route.items.properties.alternatives.maxItems,3);
 for(const tool of tools) {
  assert(runtime.ownsDesktopTool(tool));
  assert(!runtime.ownsDesktopTool({...tool,execute:async()=>({content:'unrelated',exitCode:0})}));
 }
 const info=[];ctx.bus.on('ui:info',p=>info.push(p.message));
 await ctx.call('command:/desktop','status');assert.match(info.at(-1),/"enabled": false/);
 await ctx.call('command:/desktop','allow com.apple.TextEdit');
 assert.deepEqual(readDesktopSettings(policy).allowedApps,['com.apple.TextEdit']);
 assert.throws(()=>getPluginConfig(file,plugin.id,'desktop-control'),/not declared/);
 assert.throws(()=>savePluginConfig(file,plugin.id,'desktop-control',{enabled:false,allowedApps:[]},'stale'),/not declared/);
 assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{});
 await registry.setPluginEnabled(plugin.id,false);
 const result=await tools.find(t=>t.name==='desktop_apps').execute({});
 assert.equal(result.isError,true);assert.match(result.content,/Enable the plugin/);
 runtime.close();assert(!ctx.agent.getTools().some(t=>t.name.startsWith('desktop_')));
 const saved=info.length;await ctx.call('command:/desktop','status');assert.equal(info.length,saved);
 // Release the previous kernel's registrations before loading the new settings.
 const disabled=new PluginRuntime(file);t.after(()=>disabled.close());
 assert.deepEqual(await disabled.load(ctx),['项目管理','定时任务'],JSON.stringify(disabled.status));
 assert(!ctx.agent.getTools().some(t=>t.name.startsWith('desktop_')));
});

test('live per-plugin consent covers desktop start and inputs without saving a permanent grant',{skip:!host},async t=>{
 const {setPluginAutoApproval}=await hostModule('plugin-approvals.js');
 const {bundledPluginId}=await hostModule('plugins.js');
 const app='com.example.Browser', prompts=[], sent=[], calls=[];
 let seq=0;
 const view=()=>({snapshot:`s${++seq}`,window_id:100,elements:[{id:'submit',role:'Button',name:'提交',actions:['CLICK']}]});
 const {file,policy,plugin,ctx}=await stagedDesktop(t,async()=>{prompts.push('start');return false;},{
  async call(name,args){
   calls.push(name);
   if(name==='status')return reply({permissions:{accessibility:true},background_input:true});
   if(name==='apps')return reply({apps:[{bundle_id:app,pid:1}]});
   if(name==='windows')return reply({windows:[{window_id:100}]});
   if(name==='observe')return reply(view());
   if(name==='act'){sent.push(args.hotkey??args.key??args.element);return reply({status:'done',fresh:view()});}
   if(name==='release')return reply({});
   throw Error(name);
  },async close(){},
 });
 ctx.bus.onPipeAsync('permission:request',p=>{prompts.push(p.kind);p.decision={outcome:'denied'};return p;});
 writeDesktopSettings(policy,{enabled:true,allowedApps:[app]},'initial');
 const invoke=(tool,args)=>ctx.agent.getTools().find(t=>t.name===`desktop_${tool}`).execute(args);
 const start=(bundleId=app)=>invoke('start',{bundleId,windowId:100,goal:'Search in a new tab'});
 // Neither file auto-approval nor the shadowed bundled copy can approve this installation.
 fs.writeFileSync(file,JSON.stringify({'ashub.permissions.autoApprove':true,'ashub.plugins.autoApprove':[bundledPluginId(plugin.packageName)]}));
 assert((await start()).isError);assert.deepEqual(prompts,['start']);
 setPluginAutoApproval(file,plugin.id,true);
 // The policy now rejects before even attempting window discovery, not in windows().
 const before=calls.length, refused=await start('com.example.Other');
 assert.equal(refused.isError,true);assert.equal(refused.content,'Desktop access is no longer allowed for this app');
 assert.equal(calls.length,before);assert.equal(sent.length,0);
 const started=await start();assert(!started.isError,started.content);
 let {snapshot}=JSON.parse(started.content);
 for(const action of [{action:'HOTKEY',hotkey:'MOD+T'},{action:'PRESS_KEY',key:'ENTER'},{action:'CLICK',element:'submit'}]){
  const result=await invoke('act',{snapshot,...action});assert(!result.isError,result.content);
  snapshot=JSON.parse(result.content).fresh.snapshot;
 }
 assert.deepEqual(prompts,['start']);assert.deepEqual(sent,['MOD+T','ENTER','submit']);
 assert.deepEqual(readDesktopState(policy).grants,[]);
 setPluginAutoApproval(file,plugin.id,false);
 assert.match((await invoke('act',{action:'HOTKEY',hotkey:'MOD+S',snapshot})).content,/not approved/);
 assert((await start()).isError);
 assert.deepEqual(prompts,['start',`desktop-action:${app}`,'start']);assert.equal(sent.length,3);
});

test('installed Quick Find uses only its host-bound planner, rechecks the chosen label and closes on disable',{skip:!host},async t=>{
 const bundleId='com.example.Browser', requests=[];let lifetime,seq=0;
 const {policy,plugin,registry,ctx}=await stagedDesktop(t,async()=>true,{
  async call(name){
   if(name==='status')return reply({permissions:{accessibility:true},background_input:true});
   if(name==='apps')return reply({apps:[{bundle_id:bundleId,pid:1}]});
   if(name==='windows')return reply({windows:[{window_id:100}]});
   if(name==='observe')return reply({snapshot:`s${++seq}`,window_id:100,elements:[{id:'sports',role:'Link',name:'Sports',actions:['CLICK']}]});
   if(name==='release')return reply({});
   throw Error(name);
  },async close(){},
 },(model,signal,instruction)=>async(input,_,emit)=>{lifetime=signal;requests.push({model,instruction,context:JSON.parse(input)});emit('SHOW 1');});
 writeDesktopSettings(policy,{enabled:true,allowedApps:[bundleId],planner:'fast'},'initial');
 const invoke=(tool,args)=>ctx.agent.getTools().find(t=>t.name===`desktop_${tool}`).execute(args);
 const {snapshot,quickFind,timing}=JSON.parse((await invoke('start',{bundleId,windowId:100,goal:'Find the scores'})).content);
 assert(quickFind);assert(timing.acquire_ms>=0);
 const r=await invoke('act',{snapshot,action:'FIND',query:'scores'});assert(!r.isError,r.content);
 const data=JSON.parse(r.content);assert.equal(data.status,'candidate');assert.equal(data.id,'sports');assert.equal(seq,3);
 assert.equal(requests.length,1);assert.equal(requests[0].model,'fast');assert.match(requests[0].instruction,/SHOW/);
 assert.deepEqual(requests[0].context,{query:'scores',labels:['Sports'],history:[],remaining:3});
 assert.equal(lifetime.aborted,false);await registry.setPluginEnabled(plugin.id,false);
 assert((await invoke('act',{snapshot:data.fresh.snapshot,action:'FIND',query:'News'})).isError);assert.equal(requests.length,1);
});

test('extension hooks isolate async subagents and swarms without altering main tools or approvals',{skip:!host},async t=>{
 const {pluginScope,preparePluginRegistrations}=await hostModule('plugin-runtime.js');
 const core=createCore({});t.after(()=>core.kill());const ctx=core.extensionContext({quit(){}});
 preparePluginRegistrations(ctx);activateAgent(ctx);preparePluginRegistrations(ctx);
 const file=path.join(home,'isolation.json');const {service,calls}=makeService(file);t.after(()=>service.close());
 const scope=pluginScope(ctx);t.after(()=>scope.dispose());activateDesktopControl(scope.ctx,service);isolateDesktopTools(scope.ctx,isDesktopControlTool);
 ctx.agent.registerTool({name:'ordinary',description:'fixture',input_schema:{type:'object',properties:{}},execute:async()=>({content:'ok',exitCode:0})});
 let approvals=0;ctx.bus.onPipeAsync('permission:request',p=>{approvals++;p.decision={outcome:'approved'};return p;});
 const native=ctx.agent.getTools().find(t=>t.name==='desktop_start');
 assert.equal((await native.execute({bundleId:'com.test.App',windowId:100,goal:'Main task'})).isError,false);assert.equal(approvals,1);
 const finish=ctx.agent.getTools().find(t=>t.name==='desktop_finish');
 for(const name of ['subagent:run','subagent:resume','tool:spawn_agent']){
  // alpha defines these handlers AFTER plugins load; advice must survive.
  core.handlers.define(name,async()=>{
   await wait(1);
   const tools=ctx.agent.getTools();assert(!tools.some(t=>t.name.startsWith('desktop_')));assert(tools.some(t=>t.name==='ordinary'));
   assert.equal((await finish.execute({})).isError,true,'a borrowed parent tool must not release its window');
  });
  await core.handlers.call(name,{});
 }
 assert.equal((await service.status()).busy,true);assert(!calls.includes('release'));
 // Existing host gates still apply; the plugin must not bypass them.
 let hostChecks=0;
 core.handlers.define('tool:execute',p=>p.tool.execute(p.args));
 core.handlers.advise('tool:execute',(next,p)=>{hostChecks++;return {content:'denied by host',exitCode:1,isError:true};});
 assert.equal((await core.handlers.call('tool:execute',{tool:finish,args:{}})).isError,true);assert.equal(hostChecks,1);
 assert.equal((await service.status()).busy,true);
 await finish.execute({});assert.equal((await service.status()).busy,false);
 scope.dispose();assert(!ctx.agent.getTools().some(t=>t.name.startsWith('desktop_')));
});

test('a new activation waits for the last driver to close before creating another',async()=>{
 const file=path.join(home,'overlap.json');let finishClose,created=0,reentrant;
 const activate=()=>leaseService(file,()=>{created++;return {syncSettings:async()=>{},close:async()=>{}};});
 const first=await leaseService(file,()=>({syncSettings:async()=>{},close:()=>new Promise(r=>{
  finishClose=r;reentrant=activate(); // synchronous abort listener inside service.close()
 })}));
 const release=first.release(),pending=activate();
 await wait(5);const early=created;
 finishClose();await release;const [next,nested]=await Promise.all([pending,reentrant]);
 await next.release();await nested.release();assert.equal(early,0);assert.equal(created,1);
});
