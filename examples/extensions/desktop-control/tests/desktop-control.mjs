import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DesktopService } from '../dist/service.js';
import { DesktopRuntime } from '../dist/runtime.js';
import { StdioDriver } from '../dist/mcp.js';
import { activateDesktopControl, isDesktopControlTool } from '../dist/plugin.js';
import { writeDesktopSettings, readDesktopSettings, readDesktopState } from '../dist/settings.js';
const tick = () => new Promise(r => setImmediate(r));
const reply = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data });
const imageReply = screenshot => ({ ...reply({screenshot}), content:[{type:'image',data:'iVBORw0KGgo=',mimeType:'image/png'}] });
function fixture(t, options = {}) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ashub-desktop-'));const file=path.join(dir,'settings.json');
 writeDesktopSettings(file,{enabled:true,allowedApps:['com.test.App','com.test.Other']},readDesktopState(file).revision);
 let sequence=0;const calls=[];
 const app={pid:10,name:'Test app',bundle_id:'com.test.App'};
 const window={window_id:100,title:'Window',on_screen:true,bounds:{x:0,y:0,width:500,height:300}};
 const driver={async call(name,args={},signal){
  calls.push({name,args,signal});
  if(signal?.aborted)throw Error('aborted');
  if(options.call){const r=await options.call(name,args,signal);if(r!==undefined)return r;}
  if(name==='status')return reply({permissions:{accessibility:true,screen_recording:true},background_input:true});
  if(name==='apps')return reply({apps:[app,{pid:20,name:'Other',bundle_id:'com.test.Other'},{pid:30,name:'Private',bundle_id:'com.private.App'}]});
  if(name==='windows')return reply({windows:[window]});
  if(name==='observe')return reply({snapshot:'s'+ ++sequence,window_id:100,elements:[{id:'button1',name:'Test',actions:['CLICK']}]});
  if(['act','click_at','drag','scroll_at','press'].includes(name))return reply({status:'done',fresh:{snapshot:'s'+ ++sequence,window_id:100,elements:[]}});
  if(name==='release')return reply({released:[args.pid]});
  if(name==='screenshot')return imageReply({width:2*(window.bounds?.width??500),height:2*(window.bounds?.height??300),scale:2,window_id:100});
  throw Error('unexpected '+name);
 },async close(){calls.push({name:'close'});}};
 const service=new DesktopService(file,{platform:'darwin',factory:()=>driver,...options});
 t.after(async()=>{await service.close();fs.rmSync(dir,{recursive:true,force:true});});
 return {service,file,calls,app,window};
}
test('native title decoration refresh permits only the verified edit on the fresh snapshot',async t=>{
 // TextEdit s4 → s5, after first input and before clearing the test document.
 const rows=[{id:'ax_1',role:'Window',name:'未命名'},
  {id:'ax_3',role:'TextArea',value:'中文冷启动测试 019',actions:['CLICK','RIGHT_CLICK','TYPE_TEXT','SET_VALUE'],focused:true,parent:'ax_1'},
  {id:'ax_44',role:'MenuButton',name:'已编辑',actions:['CLICK','RIGHT_CLICK'],enabled:false,parent:'ax_1'},
  {id:'ax_47',role:'StaticText',value:'—',enabled:false,parent:'ax_1'},
  {id:'ax_48',role:'StaticText',value:'未命名',parent:'ax_1'}];
 for(const mode of ['text','focus','title','icon','click','duplicate','modal','rename','other','refresh']){
  const fresh=structuredClone(rows);
  fresh.splice(-1,1,{id:'ax_49',role:'Image',name:'未命名',parent:'ax_1'},{id:'ax_50',role:'StaticText',value:'未命名',parent:'ax_1'});
  if(mode==='text')fresh[1].value+='!';
  if(mode==='focus')fresh[1].focused=false;
  if(mode==='title')fresh.at(-1).value='其他';
  if(mode==='icon')fresh.at(-2).name='其他';
  if(mode==='click')fresh.at(-2).actions=['CLICK'];
  if(mode==='duplicate')fresh.at(-1).id='ax_3';
  if(mode==='modal')fresh.push({id:'sheet',role:'Sheet',parent:'ax_1'});
  if(mode==='other')fresh[2].enabled=true;
  let n=0;
  const f=await session(t,{call:name=>name==='observe'?reply({...view(++n===1?'old':'new',n===1?rows:fresh),window:n>1&&mode==='rename'?'其他':'未命名'}):undefined});
  await f.invoke('act',{snapshot:f.snapshot,action:'SET_VALUE',element:'ax_3',value:''});
  const sent=f.calls.filter(c=>c.name==='act');
  assert.deepEqual(sent.map(c=>[c.args.snapshot,c.args.element,c.args.value]),mode==='refresh'?[['new','ax_3','']]:[],mode);
 }
});
test('native edit tolerance is limited to independent passive progress values',async()=>{
 const {nativeChange}=await import('../dist/window-loop.js');
 const before={title:'Edit',controls:[{id:'w',role:'Window'},
  {id:'f',parent:'w',role:'TextField',actions:['SET_VALUE'],focused:true,value:'a'},
  {id:'p',parent:'w',role:'AXProgressIndicator',value:1}]};
 const after=structuredClone(before);after.controls[2].value=2;
 assert.equal(nativeChange(before,after,'SET_VALUE','f'),'decoration');
 for(const [i,delta] of [[1,{value:'b'}],[1,{focused:false}],[2,{actions:['CLICK']}],[2,{value:'done'}],[2,{role:'Sheet'}],[2,{id:'f'}]]){
  const changed=structuredClone(after);Object.assign(changed.controls[i],delta);
  assert.equal(nativeChange(before,changed,'SET_VALUE','f'),'value' in delta?'content':'risk');
 }
});
for(const action of ['CLICK','SET_VALUE']) test(`native chrome decoration does not interrupt ${action} or bypass changes`,async t=>{
 const edit=action==='SET_VALUE';
 // Reduced AX excerpts from TextEdit s11→s12 and Finder s3→s4; omit personal file rows.
 const elements=edit?[
  {id:'ax_1',role:'Window',name:'未命名'},
  {id:'ax_3',role:'TextArea',actions:['CLICK','RIGHT_CLICK','TYPE_TEXT','SET_VALUE'],focused:true,parent:'ax_1'},
  {id:'ax_41',role:'Button',name:'此按钮也可以执行缩放窗口的操作',actions:['CLICK','RIGHT_CLICK'],parent:'ax_1'},
  {id:'ax_42',role:'Group',parent:'ax_41'},{id:'ax_43',role:'Button',actions:['CLICK'],parent:'ax_1'}
 ]:[
  {id:'ax_1',role:'Window',name:'最近使用'},
  {id:'ax_4',role:'Outline',name:'边栏',actions:['RIGHT_CLICK'],parent:'ax_1'},
  {id:'ax_6',role:'Cell',actions:['CLICK','DOUBLE_CLICK'],focused:true,selected:true,parent:'ax_4'},
  {id:'ax_17',role:'Cell',actions:['CLICK','DOUBLE_CLICK'],focused:true,parent:'ax_4'},
  {id:'ax_18',role:'StaticText',value:'应用程序',actions:['CLICK'],parent:'ax_17'},
  {id:'ax_124',role:'Button',name:'此按钮也可以执行缩放窗口的操作',actions:['CLICK','RIGHT_CLICK'],parent:'ax_1'},
  {id:'ax_125',role:'Group',parent:'ax_124'},{id:'ax_126',role:'Button',actions:['CLICK'],parent:'ax_1'}
 ];
 const target=edit?'ax_3':'ax_18';
 for(const mode of ['focus','target','modal','interactive','duplicate','buttonChanged','targetBranch','named','cycle','missing','direct','single','empty']){
  elements.at(-3).parent=mode==='cycle'?elements.at(-2).id:mode==='missing'?'missing':'ax_1';
  elements.at(-3).actions=mode==='single'?['CLICK']:['CLICK','RIGHT_CLICK'];
  elements.at(-2).parent=mode==='direct'?'ax_1':elements.at(-3).id;
  const fresh=structuredClone(elements),leaf={id:edit?'ax_46':'ax_128',role:'Group',parent:elements.at(-2).id};
  fresh.splice(-1,0,leaf);
  if(mode==='focus')fresh[1].focused=!fresh[1].focused;
  if(mode==='target')fresh.find(e=>e.id===target).value='changed';
  if(mode==='modal')leaf.role='Sheet';
  if(mode==='interactive')leaf.actions=['CLICK'];
  if(mode==='duplicate')leaf.id=target;
  if(mode==='buttonChanged')fresh.at(-4).enabled=false;
  if(mode==='targetBranch')leaf.parent=edit?target:'ax_17';
  if(mode==='named')leaf.name='confirmation';
  let n=0;
  const f=await session(t,{elements,call:name=>name==='observe'?reply(view(++n===1?'old':'new',n===1?elements:fresh)):undefined});
  const r=await f.invoke('act',{snapshot:f.snapshot,action,element:target,...(edit?{value:'中文'}:{})});
  const sent=f.calls.filter(c=>c.name==='act');
  assert.equal(sent.length,['empty','single','direct'].includes(mode)?1:0,mode+': '+r.content.slice(0,100));
  if(sent.length)assert.equal(sent[0].args.snapshot,'new');
 }
});
test('unsupported desktop platforms do not start the mac driver',async t=>{
 for(const platform of ['linux','win32']){
  const {service,calls}=fixture(t,{platform});
  assert.equal((await service.status()).supported,false);
  await assert.rejects(service.apps(),/macOS only/);assert.equal(calls.length,0);
 }
});
test('settings validate scope, preserve unrelated settings, and reject conflicting writes',t=>{
 const {file}=fixture(t);const original=fs.readFileSync(file,'utf8');
 assert.throws(()=>writeDesktopSettings(file,{enabled:true,allowedApps:['*']},readDesktopState(file).revision));
 assert.throws(()=>writeDesktopSettings(file,{enabled:true,allowedApps:[]},'stale'),/changed/);
 assert.equal(fs.readFileSync(file,'utf8'),original);
 writeDesktopSettings(file,{enabled:false,allowedApps:['com.test.App']},readDesktopState(file).revision);assert.equal(readDesktopSettings(file).enabled,false);
});
test('editable service configuration does not create persistent approval',async t=>{
 const {file,service}=fixture(t), old=readDesktopSettings(file);
 await assert.rejects(service.save({...old,approvedApps:['com.test.App']},readDesktopState(file).revision),/Invalid desktop-control settings/);
 assert.equal(service.desktopApproval('com.test.App').approved,false);
});
test('driver and tools remain lazy; allowlist filters apps and prevents unauthorized windows',async t=>{
 const {service,calls}=fixture(t);await service.status();assert.equal(calls.length,0);
 assert.equal((await service.apps()).apps.length,2);
 await assert.rejects(service.windows('com.private.App'),/not allowed/);
 assert.equal(calls.filter(c=>c.name==='windows').length,0);
});
test('discovery does not publish a result revoked while its RPC is pending',async t=>{
 for(const op of ['apps','windows']){
  const {service,file}=fixture(t,{call:name=>{
   if(name===op)writeDesktopSettings(file,{enabled:false,allowedApps:['com.test.App']},readDesktopState(file).revision);
  }});
  await assert.rejects(op==='apps'?service.apps():service.windows('com.test.App'),/cancel|settings|allowed/i);
 }
});
test('a new lease from the same owner queues behind an already releasing lease',async t=>{
 const {service,calls}=fixture(t),owner=Symbol();
 const old=await service.acquireLease(owner,'com.test.App',100);
 await assert.rejects(service.acquire(owner,'com.test.App',100),/already/);
 const releasing=old.release();const next=await service.acquireLease(owner,'com.test.App',100);await releasing;
 assert(!next.signal.aborted);assert.deepEqual(calls.filter(c=>['observe','release'].includes(c.name)).map(c=>c.name),['observe','release','observe']);
 await old.release();assert(!next.signal.aborted);
});
test('whole tasks queue across conversations; release happens before next observation',async t=>{
 const {service,calls}=fixture(t);const a=Symbol(),b=Symbol();
 await service.acquire(a,'com.test.App',100);let started=false;
 const waiting=service.acquire(b,'com.test.Other',100).then(x=>{started=true;return x;});await tick();assert.equal(started,false);
 await service.finish(a);await waiting;
 const release=calls.findIndex(c=>c.name==='release');const observations=calls.map((c,i)=>c.name==='observe'?i:-1).filter(i=>i>=0);
 assert(observations[1]>release);await service.finish(b);
});
test('requests syncing edited settings wait for the same release and acquire in order',async t=>{
 let unblockRelease, releaseStarted;
 const blocked=new Promise(r=>{unblockRelease=r;});
 const started=new Promise(r=>{releaseStarted=r;});
 const {service,file,calls}=fixture(t,{async call(name){
  if(name==='release'){releaseStarted();await blocked;}
 }});
 const old=await service.acquireLease(Symbol(),'com.test.App',100);
 const oldSignal=service.cancellationSignal;
 const oldQueued=assert.rejects(service.acquire(Symbol(),'com.test.App',100),{name:'AbortError'});
 writeDesktopSettings(file,{enabled:true,allowedApps:['com.test.Other']},readDesktopState(file).revision);
 const order=[];
 async function request(name,signal){
  const syncing=service.syncSettings();
  const settingsSignal=service.cancellationSignal;
  await syncing;
  const lease=await service.acquireLease(Symbol(),'com.test.Other',100,signal ? AbortSignal.any([signal,settingsSignal]) : settingsSignal);
  order.push(name);
  await lease.release();
 }
 const a=request('A');
 const cancelled=new AbortController();
 const skipped=assert.rejects(request('cancelled',cancelled.signal),{name:'AbortError'});
 const b=request('B');
 try {
  await started;
  assert(oldSignal.aborted);
  assert(old.signal.aborted);
  cancelled.abort();
  await oldQueued;
  await tick();
  assert.equal(calls.filter(c=>c.name==='observe').length,1);
 } finally {unblockRelease();await Promise.all([a,skipped,b]);}
 assert.deepEqual(order,['A','B']);
});
 test('cancelled queued task never operates; closing another conversation leaves current task intact',async t=>{
 const {service,calls}=fixture(t);const a=Symbol(),b=Symbol(),c=new AbortController();
 const state=await service.acquire(a,'com.test.App',100);
 const queued=service.acquire(b,'com.test.Other',100,c.signal);const rejected=assert.rejects(queued,/cancelled/);c.abort();await rejected;await service.finish(b);
 await service.call(a,'act',{snapshot:state.snapshot,element:'button1',action:'CLICK'});
 assert.equal(calls.filter(c=>c.name==='observe').length,1);
});
test('snapshots are task scoped, foreign target IDs are rejected, and release expires ownership',async t=>{
 const {service,calls}=fixture(t);const a=Symbol(),b=Symbol();const state=await service.acquire(a,'com.test.App',100);
 await assert.rejects(service.call(b,'act',{snapshot:state.snapshot}),/No active/);
 await assert.rejects(service.call(a,'act',{snapshot:'other'}),/snapshot/);
 await assert.rejects(service.call(a,'act',{snapshot:state.snapshot,pid:99}),/fixed/);
 await service.finish(a);await assert.rejects(service.call(a,'observe',{}),/No active/);assert.equal(calls.filter(c=>c.name==='act').length,0);
});
test('permission scope changes cancel active and queued tasks immediately',async t=>{
 const {service,file,calls}=fixture(t);const a=Symbol(),b=Symbol();await service.acquire(a,'com.test.App',100);
 const queued=service.acquire(b,'com.test.Other',100);const rejected=assert.rejects(queued,/cancelled/);
 await service.save({enabled:false,allowedApps:[]},readDesktopState(file).revision);await rejected;
 assert(calls.some(c=>c.name==='release'));assert.equal((await service.status()).busy,false);
 await assert.rejects(service.apps(),/save the allowed apps/);
});
test('an app relaunch refreshes window discovery without migrating an existing lease',async t=>{
 const {service,app,calls}=fixture(t);const owner=Symbol();
 const s=await service.acquire(owner,app.bundle_id,100);
 app.pid=99;
 await assert.rejects(service.call(owner,'act',{snapshot:s.snapshot,action:'CLICK',element:'button1'}),/changed/);
 assert.equal(calls.some(c=>c.name==='act'),false);
 await service.windows(app.bundle_id);
 assert.equal(calls.filter(c=>c.name==='windows').at(-1).args.pid,99);
});
test('app PID reuse is rejected before operating the replacement application',async t=>{
 const {service,app,calls}=fixture(t);const a=Symbol();const s=await service.acquire(a,'com.test.App',100);app.bundle_id='com.private.App';
 await assert.rejects(service.call(a,'act',{snapshot:s.snapshot,action:'CLICK',element:'button1'}),/changed/);
 assert.equal(calls.filter(c=>c.name==='act').length,0);
});
test('screenshots remain images, coordinate input scales pixels and requires a fresh capture',async t=>{
 const {service,calls}=fixture(t);const a=Symbol();const s=await service.acquire(a,'com.test.App',100);
 await assert.rejects(service.call(a,'click_at',{snapshot:s.snapshot,x:200,y:100}),/screenshot/);
 const shot=await service.call(a,'screenshot',{snapshot:s.snapshot});assert.equal(shot.content[0].type,'image');
 await assert.rejects(service.call(a,'click_at',{snapshot:s.snapshot,x:1001,y:100}),/outside/);
 await service.call(a,'click_at',{snapshot:s.snapshot,x:200,y:100});
 const input=calls.find(c=>c.name==='click_at');assert.equal(input.args.x,100);assert.equal(input.args.y,50);assert.equal(input.args.window_id,100);
 await assert.rejects(service.call(a,'click_at',{snapshot:s.snapshot,x:200,y:100}),/screenshot/);
});
test('a resize invalidates screenshot coordinates and a new capture permits same-size window moves',async t=>{
 const {service,calls,window}=fixture(t);
 const owner=Symbol();const {snapshot}=await service.acquire(owner,'com.test.App',100);
 await service.call(owner,'screenshot',{snapshot});
 window.bounds.width=250;
 await assert.rejects(service.call(owner,'click_at',{snapshot,x:700,y:100}),/Window size changed/);
 assert(!calls.some(c=>c.name==='click_at'));
 await assert.rejects(service.call(owner,'click_at',{snapshot,x:200,y:100}),/Take a screenshot/);

 await service.call(owner,'screenshot',{snapshot});
 const {structuredContent}=await service.call(owner,'observe',{});
 assert.deepEqual(structuredContent.lastScreenshot,{snapshot,scale:2,width:500,height:600});
 window.bounds.x=400;
 window.bounds.y=120;
 await service.call(owner,'click_at',{snapshot,x:200,y:100});
 const {args}=calls.find(c=>c.name==='click_at');
 assert.deepEqual([args.x,args.y,args.window_id],[100,50,100]);
});
test('a height change prevents drag and coordinate scroll on the old image',async t=>{
 const {service,calls,window}=fixture(t);
 const owner=Symbol();const {snapshot}=await service.acquire(owner,'com.test.App',100);
 await service.call(owner,'screenshot',{snapshot});
 window.bounds.height=250;
 await assert.rejects(service.call(owner,'drag',{snapshot,points:[[10,20],[20,40]]}),/Window size changed/);
 await service.call(owner,'screenshot',{snapshot});
 window.bounds.height=200;
 await assert.rejects(service.call(owner,'scroll_at',{snapshot,x:20,y:40,dx:0,dy:20}),/Window size changed/);
 assert(!calls.some(c=>c.name==='drag'||c.name==='scroll_at'));
});
test('unavailable window size preserves read-only screenshots and blocks coordinate input',async t=>{
 const {service,calls,window}=fixture(t);
 const owner=Symbol();const {snapshot}=await service.acquire(owner,'com.test.App',100);
 const bounds=window.bounds;
 delete window.bounds;
 assert.equal((await service.call(owner,'screenshot',{snapshot})).content[0].type,'image');
 window.bounds=bounds;
 await assert.rejects(service.call(owner,'click_at',{snapshot,x:20,y:20}),/could not be verified/);

 await service.call(owner,'screenshot',{snapshot});
 delete window.bounds;
 await assert.rejects(service.call(owner,'click_at',{snapshot,x:20,y:20}),/could not be verified/);
 assert(!calls.some(c=>c.name==='click_at'));
});
for(const backend of ['legacy','modern']){
 test(`${backend} capture remains readable if the visible window resizes before capture returns`,async t=>{
  let firstCapture=true;
  function capture(){
   const {width,height}=window.bounds;
   const image=imageReply({width:width*2,height:height*2,scale:2,window_id:100});
   if(firstCapture){firstCapture=false;window.bounds.width=250;}
   return image;
  }
  const options=backend==='modern'?{capture}:{call:name=>name==='screenshot'?capture():undefined};
  const {service,calls,window}=fixture(t,options);
  const owner=Symbol();const {snapshot}=await service.acquire(owner,'com.test.App',100);
  const screenshot=await service.call(owner,'screenshot',{snapshot});
  assert.equal(screenshot.content[0].type,'image');
  assert.equal(screenshot.structuredContent.screenshot.width,1000);
  await assert.rejects(service.call(owner,'click_at',{snapshot,x:700,y:100}),/screenshot/);
  assert(!calls.some(c=>c.name==='click_at'));

  const fresh=await service.call(owner,'screenshot',{snapshot});
  assert.equal(fresh.structuredContent.screenshot.width,500);
  await service.call(owner,'click_at',{snapshot,x:200,y:100});
  assert.equal(calls.filter(c=>c.name==='click_at').length,1);
 });
}
test('legacy capture of a hidden window permits input using the parked window geometry',async t=>{
 const {service,calls,window}=fixture(t,{call(name){
  if(name==='screenshot'){
   window.on_screen=true;
   window.bounds={x:1280,y:0,width:500,height:300};
  }
 }});
 window.on_screen=false;
 window.bounds={x:0,y:0,width:400,height:250};
 const owner=Symbol();const {snapshot}=await service.acquire(owner,'com.test.App',100);
 const screenshot=await service.call(owner,'screenshot',{snapshot});
 assert.equal(screenshot.structuredContent.screenshot.width,1000);
 await service.call(owner,'click_at',{snapshot,x:900,y:100});
 const {args}=calls.find(c=>c.name==='click_at');
 assert.deepEqual([args.x,args.y,args.window_id],[450,50,100]);
});
test('a stalled task expires and hands control to the next conversation',async t=>{
 const {service}=fixture(t,{taskMs:35});const a=Symbol(),b=Symbol();await service.acquire(a,'com.test.App',100);
 const timer=setTimeout(()=>{},200);
 try{await service.acquire(b,'com.test.Other',100);await assert.rejects(service.call(a,'observe',{}),/No active/);}finally{clearTimeout(timer);}
});
test('cancellation releases an in-flight operation and prevents queued input after stop',async t=>{
 let entered;const started=new Promise(r=>entered=r);
 const {service,calls}=fixture(t,{call:(name,_args,signal)=>name==='act'?new Promise((_resolve,reject)=>{entered();signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true});}):undefined});
 const a=Symbol();const s=await service.acquire(a,'com.test.App',100);
 const work=service.call(a,'act',{snapshot:s.snapshot,action:'CLICK',element:'button1'});const rejected=assert.rejects(work,/cancelled/);
 await started;await service.stop();await rejected;assert(calls.some(c=>c.name==='release'));
});
function pluginContext(service,approved=true,image=true,hostApprove,canAutoApprove,openPlanner){
 const tools=new Map(),events=new Map(),disposers=[];let approvals=0;
 const registerTool=t=>tools.set(t.name,t);
 const ctx={agent:{registerTool,registerInstruction(){}},bus:{on:(e,f)=>events.set(e,f),emitPipeAsync:async (_event,payload)=>{approvals++;return typeof approved==='function'?approved(payload):{decision:{outcome:approved?'approved':'denied'}};}},onDispose:f=>disposers.push(f),call:name=>name==='agent:get-model'?{model:'test',provider:'fixture'}:[{id:'test',provider:'fixture',modalities:image?['text','image']:['text']}]};
 if(hostApprove)ctx.services={desktopControl:{registerTool,canAutoApprove,openPlanner,approve:async request=>{approvals++;return hostApprove(request);}}};
 activateDesktopControl(ctx,service);return {tools,events,disposers,approvals:()=>approvals};
}

test('lease release is published before abort listeners can reenter finish',async t=>{
 const {service,calls}=fixture(t), owner=Symbol();
 const lease=await service.acquireLease(owner,'com.test.App',100);
 let reentrant;
 lease.signal.addEventListener('abort',()=>{reentrant=service.finish(owner);},{once:true});
 const releasing=lease.release();
 assert.equal(reentrant,releasing);
 await releasing;
 await service.acquire(owner,'com.test.App',100);
 await lease.release();
 assert.equal((await service.status()).busy,true);
 assert.equal(calls.filter(c=>c.name==='release').length,1);
});

test('an editor write revokes old approvals and queued work but spares a start before the next poll', {timeout:2000}, async t=>{
 const {service,file,calls}=fixture(t);
 const owner=Symbol();await service.acquire(owner,'com.test.App',100);
 const oldQueue=assert.rejects(service.acquire(Symbol(),'com.test.Other',100),/cancelled/);
 let entered,approveLate;
 const ready=new Promise(r=>entered=r);
 const startArgs={bundleId:'com.test.App',windowId:100,goal:'Test'};
 const p=pluginContext(service,()=>{
  if(p.approvals()>1)return {decision:{outcome:'approved'}};
  entered();return new Promise(r=>approveLate=r);
 });
 const start=()=>p.tools.get('desktop_start').execute(startArgs);
 const oldApproval=start();await ready;
 writeDesktopSettings(file,{enabled:true,allowedApps:['com.test.App']},readDesktopState(file).revision);
 assert.equal((await start()).isError,false);
 await service.syncSettings();await oldQueue;
 assert.equal((await oldApproval).isError,true);
 approveLate({decision:{outcome:'approved'}});
 assert.equal((await p.tools.get('desktop_observe').execute({})).isError,false);
 assert.equal(calls.filter(c=>c.name==='release').length,1);
});

test('missing screenshot is recoverable without replaying input; invalid coordinates still release',async t=>{
 const {service,calls}=fixture(t), p=pluginContext(service);
 const execute=(name,args)=>p.tools.get(`desktop_${name}`).execute(args);
 const start=await execute('start',{bundleId:'com.test.App',windowId:100,goal:'Test'});
 assert.equal(start.isError,false);
 const {snapshot}=JSON.parse(start.content), input={snapshot,operation:'click_at',x:20,y:20};
 const missing=await execute('pointer',input);
 assert.equal(missing.isError,true);assert.match(missing.content,/Take a screenshot/);
 assert(!calls.some(c=>c.name==='click_at'||c.name==='release'));
 assert.equal((await execute('screenshot',{snapshot})).isError,false);
 assert.equal((await execute('pointer',input)).isError,false);
 assert.equal((await execute('screenshot',{snapshot})).isError,false);
 const invalid=await execute('pointer',{...input,x:-1});
 assert.equal(invalid.isError,true);assert.match(invalid.content,/outside/);
 assert.equal(p.approvals(),1);
 assert.equal(calls.filter(c=>c.name==='click_at').length,1);
 assert.equal(calls.filter(c=>c.name==='release').length,1);
});

test('desktop consent persists across conversations and service restart, but not across apps or revocation',async t=>{
 const {service,file,calls}=fixture(t);
 const app='com.test.App', other='com.test.Other';
 const start=(ctx,bundleId=app)=>ctx.tools.get('desktop_start').execute({bundleId,windowId:100,goal:'Test task'});
 const finish=ctx=>ctx.tools.get('desktop_finish').execute({});
 const once=pluginContext(service,false,true,()=>true);
 assert.equal((await start(once)).isError,false);await finish(once);
 assert.equal(service.desktopApproval(app).approved,false);
 const grant=pluginContext(service,false,true,request=>{
  assert.equal(request.application,app);assert.match(request.description,/Window 100/);
  request.remember();return true;
 });
 assert.equal((await start(grant)).isError,false);await service.syncSettings();
 assert.equal((await service.status()).busy,true);await finish(grant);
 const next=pluginContext(service,false,true,()=>false);
 assert.equal((await start(next)).isError,false);await finish(next);
 assert.equal(next.approvals(),0);
 assert.equal((await start(next,other)).isError,true);assert.equal(next.approvals(),1);
 const restarted=new DesktopService(file);t.after(()=>restarted.close());
 assert.equal(restarted.desktopApproval(app).approved,true);
 assert.equal(restarted.desktopApproval(other).approved,false);
 assert.equal((await start(next)).isError,false);
 await service.revoke('all',readDesktopState(file).revision);
 assert.equal((await service.status()).busy,false);
 const observations=calls.filter(c=>c.name==='observe').length;
 assert.equal((await start(next)).isError,true);
 assert.equal(calls.filter(c=>c.name==='observe').length,observations);
 assert.equal(restarted.desktopApproval(app).approved,false);
});

test('concurrent permanent approvals for two allowed apps both persist',t=>{
 const {service,file}=fixture(t);
 const first=service.desktopApproval('com.test.App');
 const second=service.desktopApproval('com.test.Other');
 first.remember();second.remember();
 assert.deepEqual(readDesktopState(file).grants,['com.test.App','com.test.Other']);
});

test('a desktop authorization from an outdated configuration cannot persist',async t=>{
 const {service,file}=fixture(t);
 const approval=service.desktopApproval('com.test.App');
 const old=readDesktopSettings(file);
 await service.save({...old,allowedApps:['com.test.Other']},readDesktopState(file).revision);
 assert.throws(approval.remember,/changed/);
 assert.throws(()=>service.desktopApproval('com.test.App'),/no longer allowed/);
});
test('plugin requires approval before reading window contents and preserves screenshots',async t=>{
 const {service,calls}=fixture(t);const denied=pluginContext(service,false);
 assert.equal((await denied.tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'Test'})).isError,true);
 assert.equal(calls.filter(c=>c.name==='observe').length,0);
 const p=pluginContext(service);const start=await p.tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'Test'});
 assert.equal(start.isError,false);const s=JSON.parse(start.content).snapshot;
 const image=await p.tools.get('desktop_screenshot').execute({snapshot:s});assert.equal(image.content[0].type,'image');
 p.events.get('agent:processing-done')();await tick();assert.equal((await service.status()).busy,false);
});
test('desktop approval identifies the selected window before reading it',async t=>{
 const approvals=[];
 const {service,calls}=fixture(t,{call:name=>name==='windows'?reply({windows:[
  {window_id:100,title:'First sample'},
  {window_id:200,title:'<Second sample>\n\t\u202e selected '+'x'.repeat(220)},
  {window_id:300,title:'\r\t'},
 ]}):undefined});
 const p=pluginContext(service,payload=>{
  approvals.push(payload);
  return {decision:{outcome:'denied'}};
 });
 for(const windowId of [200,300]){
  const result=await p.tools.get('desktop_start').execute({bundleId:'com.test.App',windowId,goal:'Read the selected window'});
  assert.equal(result.isError,true);
  assert.match(result.content,/not approved/);
 }
 assert.deepEqual(approvals.map(payload=>payload.metadata.windowId),[200,300]);
 assert.equal(approvals[0].description.split('\n')[0],'Window 200 · '+('<Second sample> selected '+'x'.repeat(220)).slice(0,160));
 assert.equal(approvals[0].description.split('\n')[1],'Read the selected window');
 assert.equal(approvals[1].description.split('\n')[0],'Window 300 · Untitled window');
 assert(!calls.some(c=>c.name==='observe'||c.name==='screenshot'));
});
test('desktop pointer can retake a stale screenshot without reopening approval',async t=>{
 const {service,calls,window}=fixture(t);
 const p=pluginContext(service);
 const start=await p.tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'Test'});
 assert.equal(start.isError,false);
 const {snapshot}=JSON.parse(start.content);
 const screenshot=p.tools.get('desktop_screenshot');
 const pointer=p.tools.get('desktop_pointer');
 assert.equal((await screenshot.execute({snapshot})).isError,false);
 window.bounds.width=250;
 const stale=await pointer.execute({snapshot,operation:'click_at',x:700,y:100});
 assert.equal(stale.isError,true);
 assert.match(stale.content,/fresh screenshot/);
 assert(!calls.some(c=>c.name==='click_at'));
 assert.equal((await screenshot.execute({snapshot})).isError,false);
 assert.equal((await pointer.execute({snapshot,operation:'click_at',x:200,y:100})).isError,false);
 assert.equal(p.approvals(),1);
});
test('text-only models preserve the active task while declining screenshots',async t=>{
 const {service,calls}=fixture(t);const p=pluginContext(service,true,false);
 const start=await p.tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'Test'});
 assert.equal(start.isError,false);
 const r=await p.tools.get('desktop_screenshot').execute({snapshot:JSON.parse(start.content).snapshot});assert.equal(r.isError,true);
 assert.match(r.content,/image input/);
 const observation=await p.tools.get('desktop_observe').execute({});
 assert.equal(observation.isError,false);
 assert.equal(JSON.parse(observation.content).window_id,100);
 assert.equal(p.approvals(),1);
 assert.equal(calls.filter(c=>c.name==='screenshot').length,0);
 assert.equal(calls.filter(c=>c.name==='release').length,0);
});
test('screenshot execution failures still release the active task',async t=>{
 const {service,calls}=fixture(t,{call:name=>name==='screenshot'
  ?{...reply({message:'Screenshot execution failed'}),isError:true}
  :undefined});
 const p=pluginContext(service);
 const start=await p.tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'Test'});
 assert.equal(start.isError,false);
 const result=await p.tools.get('desktop_screenshot').execute({snapshot:JSON.parse(start.content).snapshot});
 assert.equal(result.isError,true);
 assert.match(result.content,/Screenshot execution failed/);
 assert.equal((await service.status()).busy,false);
 assert.equal(calls.filter(c=>c.name==='release').length,1);
});
test('MCP stdio negotiates, cancels promptly and shuts down on EOF',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ashub-mcp-fixture-'));const script=path.join(dir,'server.cjs'),log=path.join(dir,'calls');
 fs.writeFileSync(script,`const fs=require('node:fs');require('node:readline').createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);fs.appendFileSync(process.argv[2],m.method+'\\n');if(m.method==='initialize')console.log(JSON.stringify({id:m.id,result:{capabilities:{tools:{}}}}));else if(m.method==='tools/call'&&m.params.name!=='wait')console.log(JSON.stringify({id:m.id,result:{content:[{type:'text',text:'{}'}],structuredContent:{ok:true}}}));});`);
 const driver=new StdioDriver(process.execPath,[script,log],1000);t.after(async()=>{await driver.close();fs.rmSync(dir,{recursive:true,force:true});});
 assert.equal((await driver.call('status')).structuredContent.ok,true);
 const signal=new AbortController();const waiting=driver.call('wait',{},signal.signal);const rejection=assert.rejects(waiting,/cancelled/);
 await tick();signal.abort();await rejection;await driver.close();assert.match(fs.readFileSync(log,'utf8'),/notifications\/cancelled/);
});
test('MCP close does not wait for unrelated inherited pipes after driver exit',async()=>{
 const driver=new StdioDriver(process.execPath,['-e',`
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
   const m=JSON.parse(line);if(m.method==='initialize')console.log(JSON.stringify({id:m.id,result:{capabilities:{tools:{}}}}));
   if(m.method==='tools/call'){
    require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},1800)'],{stdio:['ignore','inherit','inherit']}).unref();
    console.log(JSON.stringify({id:m.id,result:{content:[]}}));
   }
  });`]);
 try{await driver.call('status');}finally{
  const started=performance.now();await driver.close();assert(performance.now()-started<1200,'close waited for descendant EOF');
 }
});
test('missing driver executable fails promptly and remains closeable',async()=>{
 const driver=new StdioDriver('/nonexistent/ashub-desktop-component',[],200);
 await assert.rejects(driver.call('status'),/Could not start|closed|exited/);await driver.close();
});
test('dead driver is discarded so the next request can start a fresh one',async t=>{
 let count=0;const {service}=fixture(t,{factory:()=>({call:async()=>{if(++count===1)throw Error('driver died');return reply({apps:[]});},close:async()=>{}})});
 await assert.rejects(service.apps(),/driver died/);assert.deepEqual(await service.apps(),{apps:[]});
});
test('shutdown cancels queued and active tasks without starting another app',async t=>{
 const {service,calls}=fixture(t);const a=Symbol(),b=Symbol();await service.acquire(a,'com.test.App',100);
 const waiting=service.acquire(b,'com.test.Other',100);const rejected=assert.rejects(waiting,/cancelled/);
 await service.close();await rejected;assert.equal(calls.filter(c=>c.name==='observe').length,1);assert.equal(calls.at(-1).name,'close');
});

test('closing during component installation terminates the installer and removes staging files',async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ashub-desktop-install-'));
 const fake=path.join(dir,'python'),marker=path.join(dir,'started');
 fs.writeFileSync(fake,`#!${process.execPath}
const fs=require('node:fs');if(process.argv.includes('venv')){
 fs.mkdirSync(process.argv.at(-1));
 const helper=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},3000)'],{stdio:'ignore'});
 fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify([process.pid,helper.pid]));setInterval(()=>{},1000);
}
`,{mode:0o700});
 const previous=process.env.ASHUB_RUNTIME_PYTHON;process.env.ASHUB_RUNTIME_PYTHON=fake;
 const runtime=new DesktopRuntime(path.join(dir,'settings.json'),'darwin');
 t.after(async()=>{await runtime.close();if(previous===undefined)delete process.env.ASHUB_RUNTIME_PYTHON;else process.env.ASHUB_RUNTIME_PYTHON=previous;fs.rmSync(dir,{recursive:true,force:true});});
 runtime.install();
 for(let i=0;i<500&&!fs.existsSync(marker);i++)await new Promise(r=>setTimeout(r,10));
 assert(fs.existsSync(marker),'installation should have started');const [pid,helper]=JSON.parse(fs.readFileSync(marker));
 await runtime.close();assert.equal(runtime.state.installing,false);assert.equal(runtime.state.installed,false);assert.equal(runtime.state.installError,'');
 assert.throws(()=>process.kill(pid,0));assert.deepEqual(fs.readdirSync(path.join(dir,'desktop-control','runtimes')),[]);
 // A pip build helper in the same job must not outlive its cancelled stage.
 for(let i=0;i<40;i++){try{process.kill(helper,0);}catch{break;}await new Promise(r=>setTimeout(r,10));}
 assert.throws(()=>process.kill(helper,0),{code:'ESRCH'});
 assert.throws(()=>runtime.install(),/closed/);
});

test('unsupported platforms never start or install a desktop driver',async t=>{
 const {service,calls}=fixture(t,{platform:'win32'});
 assert.equal((await service.status(true)).supported,false);
 assert.throws(()=>service.runtime.install(),/macOS only/);
 await assert.rejects(service.apps(),/macOS only/);
 assert.equal(calls.length,0);
});

for(const outcome of ['success','prepare-failure','commit-failure']) test(`incomplete runtime recovery: ${outcome}`,async t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ashub-runtime-repair-')),fake=path.join(dir,'python');
 fs.writeFileSync(fake,`#!${process.execPath}
const fs=require('node:fs'),path=require('node:path');
if(process.argv.includes('pip')&&${JSON.stringify(outcome)}==='prepare-failure')process.exit(1);
if(process.argv.includes('venv')){const bin=path.join(process.argv.at(-1),'bin');fs.mkdirSync(bin,{recursive:true});const exe=path.join(bin,'python3');fs.copyFileSync(__filename,exe);fs.chmodSync(exe,0o700);}
`,{mode:0o700});
 const previous=process.env.ASHUB_RUNTIME_PYTHON;process.env.ASHUB_RUNTIME_PYTHON=fake;
 const runtime=new DesktopRuntime(path.join(dir,'settings.json'),'darwin');
 t.after(async()=>{await runtime.close();if(previous===undefined)delete process.env.ASHUB_RUNTIME_PYTHON;else process.env.ASHUB_RUNTIME_PYTHON=previous;fs.rmSync(dir,{recursive:true,force:true});});
 const target=path.dirname(path.dirname(runtime.python));fs.mkdirSync(target,{recursive:true});fs.writeFileSync(path.join(target,'incomplete'),'leftover');
 if(outcome==='commit-failure'){
  const rename=fs.renameSync;
  t.mock.method(fs,'renameSync',(source,destination)=>{if(destination===target&&String(source).includes('.install-'))throw Error('Simulated final rename failure');return rename(source,destination);});
 }
 assert.equal(runtime.installed,false);runtime.install();await runtime.waitForInstall();
 if(outcome==='success'){
  assert.equal(runtime.error,'');assert.equal(runtime.installed,true);assert(!fs.existsSync(path.join(target,'incomplete')));
  const installed=fs.readFileSync(runtime.python);runtime.install();await runtime.waitForInstall();assert.deepEqual(fs.readFileSync(runtime.python),installed);
 }else{
  assert.match(runtime.error,/installation failed|Simulated final rename failure/);assert.equal(runtime.installed,false);
  assert.equal(fs.readFileSync(path.join(target,'incomplete'),'utf8'),'leftover');
 }
 assert.deepEqual(fs.readdirSync(path.dirname(target)),[path.basename(target)]);
});

test('stop invalidates a permission request before its late approval can acquire control',async t=>{
 const {service,calls}=fixture(t);let approve,permissionSignal;const p=pluginContext(service,payload=>{permissionSignal=payload.signal;return new Promise(r=>approve=r);});
 const start=p.tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'Test'});
 while(!approve)await tick();
 await service.stop();assert.equal(permissionSignal.aborted,true);approve({decision:{outcome:'approved'}});
 assert.equal((await start).isError,true);
 assert.equal(calls.filter(c=>c.name==='observe').length,0);
 const next=pluginContext(service);assert.equal((await next.tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'New explicit task'})).isError,false);
});
test('cancelling desktop_start settles without waiting for the permission dialog',async t=>{
 const {service,calls}=fixture(t);let approve;const p=pluginContext(service,()=>new Promise(r=>approve=r));
 const start=p.tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'Test cancellation'});
 while(!approve)await tick();
 await service.stop();
 let timer;const timeout=new Promise(resolve=>timer=setTimeout(()=>resolve('still waiting'),200));
 try{const result=await Promise.race([start,timeout]);assert.notEqual(result,'still waiting');assert.equal(result.isError,true);}
 finally{clearTimeout(timer);approve({decision:{outcome:'approved'}});await start;}
 assert.equal(calls.filter(c=>c.name==='observe').length,0);
});
test('a cancelled initialization cannot poison the next independent discovery when its driver exits',async t=>{
 let attempt=0,driver;
 const cancel=new AbortController();
 const {service}=fixture(t,{factory(){
  if(++attempt>1)return {call:async()=>reply({apps:[]}),close:async()=>{}};
  driver=new StdioDriver(process.execPath,['-e','process.stdin.once("data",()=>process.exit(1))'],2000);
  queueMicrotask(()=>cancel.abort());return driver;
 }});
 await assert.rejects(service.apps(cancel.signal),{name:'AbortError'});
 await assert.rejects(driver.call('status'),/exited|closed/);
 assert.deepEqual(await service.apps(),{apps:[]});assert.equal(attempt,2);
});
test('cancelling during MCP initialization does not wait for the initialization deadline',async t=>{
 const driver=new StdioDriver(process.execPath,['-e',"process.stdin.resume();process.stdin.on('end',()=>process.exit());"],1000);
 t.after(()=>driver.close());const controller=new AbortController();
 const result=driver.call('status',{},controller.signal).then(()=> 'resolved',e=>e.name);
 controller.abort();let timer;
 const state=await Promise.race([result,new Promise(r=>timer=setTimeout(()=>r('still waiting'),100))]);clearTimeout(timer);
 assert.equal(state,'AbortError');
});
test('a closing action never exposes a different window returned by driver settle',async t=>{
 const {service,calls}=fixture(t,{call:name=>name==='act'?reply({status:'done',fresh:{snapshot:'other-window',window_id:200,elements:[{name:'PRIVATE WINDOW CONTENT'}]}}):undefined});
 const p=pluginContext(service);const start=await p.tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'Close this window'});
 const result=await p.tools.get('desktop_act').execute({snapshot:JSON.parse(start.content).snapshot,action:'CLICK',element:'button1'});
 assert.equal(result.isError,true);assert.doesNotMatch(result.content,/PRIVATE WINDOW CONTENT/);
 assert.match(result.content,/window.*changed|window.*closed/i);assert(calls.some(c=>c.name==='release'));
});

test('stop interrupts a pending inspection so it cannot block release',async t=>{
 let statusCalls=0,entered;const started=new Promise(r=>entered=r);
 const {service,calls}=fixture(t,{call:(name,_args,signal)=>name==='status'&&++statusCalls===2?new Promise((_r,reject)=>{entered();signal.addEventListener('abort',()=>reject(Error('cancelled')),{once:true});}):undefined});
 await service.acquire(Symbol(),'com.test.App',100);
 const inspection=service.status(true);await started;await service.stop();
 const state=await inspection;assert.equal((await service.status()).busy,false);assert.equal(state.driverError,undefined);
 assert(calls.some(c=>c.name==='release'));
});

test('driver loss only interrupts a lease already using that process',async t=>{
 for(const idle of [false,true]){
  const disconnected=new AbortController();let enter,fail,generation=0;
  const pending=new Promise(r=>enter=r);
  const {service}=fixture(t,{factory:()=>{
   const n=++generation;
   return {disconnected:n===1?disconnected.signal:undefined,async close(){},async call(name){
    if(!idle && n===1){enter();return new Promise((_,reject)=>fail=reject);}
    if(name==='status')return reply({permissions:{accessibility:true},background_input:true});
    if(name==='apps')return reply({apps:[{pid:10,bundle_id:'com.test.App'}]});
    if(name==='windows')return reply({windows:[{window_id:100}]});
    return reply({snapshot:'s'+n,window_id:100,elements:[]});
   }};
  }});
  const first=idle?await service.acquireLease(Symbol(),'com.test.App',100):assert.rejects(service.apps(),/offline/);
  if(!idle)await pending;
  const queued=service.acquireLease(Symbol(),'com.test.App',100);queued.catch(()=>{});
  if(idle){disconnected.abort();await new Promise(r=>setImmediate(r));assert(first.signal.aborted);}
  else {fail(Error('offline'));await first;}
  assert.equal((await queued).observation.snapshot,'s2');assert.equal(generation,2);
 }
});
test('a driver failure during inspection invalidates the active task and its cached screenshot',async t=>{
 let generation=0;const inputs=[];
 const {service}=fixture(t,{factory:()=>{
  const current=++generation;let checks=0;
  return {async call(name,args){
   if(name==='status'){if(current===1&&++checks>1)throw Error('driver crashed during inspection');return reply({permissions:{accessibility:true},background_input:true});}
   if(name==='apps')return reply({apps:[{pid:10,bundle_id:'com.test.App'}]});
   if(name==='windows')return reply({windows:[{window_id:100}]});
   if(name==='observe')return reply({snapshot:'s1',window_id:100,elements:[]});
   if(name==='screenshot')return {...reply({screenshot:{width:1000,height:600,scale:2,window_id:100}}),content:[{type:'image',data:'image',mimeType:'image/png'}]};
   if(name==='click_at'){inputs.push(args);return reply({status:'done'});}
   if(name==='release')return reply({});
   throw Error(name);
  },async close(){}};
 }});
 const owner=Symbol();await service.acquire(owner,'com.test.App',100);await service.call(owner,'screenshot',{snapshot:'s1'});
 const next=service.acquire(Symbol(),'com.test.App',100);
 assert.match((await service.status(true)).driverError,/driver crashed/);
 // A replacement driver starts snapshot numbering at s1 again. An old screenshot
 // must not become a valid basis for input simply because that ID is reused.
 await assert.rejects(service.call(owner,'observe',{}),/No active/);
 await assert.rejects(service.call(owner,'click_at',{snapshot:'s1',x:20,y:20}),/No active/);
 assert.equal(inputs.length,0);
 await next;assert.equal(generation,2);
});
test('non-object MCP output rejects the request instead of crashing the host',async t=>{
 const {execFile}=await import('node:child_process');const {promisify}=await import('node:util');
 const moduleURL=new URL('../dist/mcp.js',import.meta.url).href;
 const driverSource="process.stdin.once('data',()=>console.log('null'));process.stdin.on('end',()=>process.exit());";
 const caller=`import assert from 'node:assert/strict';import {StdioDriver} from ${JSON.stringify(moduleURL)};const d=new StdioDriver(process.execPath,['-e',${JSON.stringify(driverSource)}],1000);try{await assert.rejects(d.call('status'),/Invalid desktop driver response/);}finally{await d.close();}`;
 await promisify(execFile)(process.execPath,['--input-type=module','-e',caller],{timeout:4000});
});

for (const mode of ['api', 'deferred']) test(`kernel ${mode} executes a desktop batch in order without caching observations`, async t => {
 const { ashEngine, createAgentHost } = await import('agent-sh/runtime');
 const {service,calls,file}=fixture(t);const {tools}=pluginContext(service);
 const batch=[['desktop_start',{bundleId:'com.test.App',windowId:100,goal:'Inspect window'}],['desktop_observe',{}],['desktop_observe',{}],['desktop_finish',{}]];
 const modelCalls=batch.map(([name,args],index)=>({
  index,id:`call_${index}`,type:'function',
  function:{name:mode==='deferred'?'use_extension':name,arguments:JSON.stringify(mode==='deferred'?{name,args}:args)},
 }));
 let rounds=0;
 // Use the public turn path and real tool protocol with an in-memory model
 // stream and the desktop fixtures above. Leave scheduling at its default.
 const host=await createAgentHost({cwd:path.dirname(file),settings:{toolMode:mode},extensions:[ashEngine({
  tools:[...tools.values()],
  client:{model:'desktop-fixture',async *stream({tools:offered}){
   if(++rounds===1){
    const names=offered.map(t=>t.function.name);
    assert.deepEqual(names,mode==='deferred'?['use_extension']:[...tools.keys()]);
    yield {choices:[{delta:{tool_calls:modelCalls},finish_reason:'tool_calls'}]};
   }else{
    yield {choices:[{delta:{content:'Done.'},finish_reason:'stop'}]};
   }
  }},
 })]});
 t.after(()=>host.dispose());
 const results=[];
 const turn=await host.run('Inspect and release the fixture window.',{maxIterations:2,rawErrors:true,onMessage(message){
  if(message.role==='tool')results.push(message);
 }});
 assert.equal(turn.status,'completed',turn.error);
 assert.equal(turn.text,'Done.');
 assert.equal(rounds,2);
 assert.deepEqual(results.map(r=>r.toolName),batch.map(([name])=>name));
 assert(results.every(r=>!r.isError),JSON.stringify(results));
 assert.deepEqual(results.slice(0,3).map(r=>JSON.parse(r.content).snapshot),['s1','s2','s3']);
 assert.deepEqual(calls.filter(c=>['observe','release'].includes(c.name)).map(c=>c.name),['observe','observe','observe','release']);
 assert.equal((await service.status()).busy,false);
});

for (const [action,fields] of [['WAIT',{}],['PRESS_KEY',{key:'ESCAPE'}],['HOTKEY',{hotkey:'MOD+S'}],['SCROLL',{direction:'DOWN'}]]) {
 test(`window-level ${action} works with an empty accessibility snapshot`,async t=>{
  const {service,calls}=fixture(t,{call:name=>name==='observe'?reply({snapshot:'empty-window',window_id:100,elements:[]}):undefined});
  const {tools}=pluginContext(service);
  const start=await tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'Operate selected window'});
  assert.equal(start.isError,false);
  const act=tools.get('desktop_act');
  const result=await act.execute({snapshot:JSON.parse(start.content).snapshot,action,...fields});
  assert.equal(result.isError,false,result.content);
  assert(!act.input_schema.required.includes('element'),'schema must allow window-level actions');
  const sent=calls.find(c=>c.name==='act');assert(sent);
  assert.equal(sent.args.element,undefined);assert.equal(sent.args.action,action);
  for(const [key,value] of Object.entries(fields))assert.equal(sent.args[key],value);
  assert.equal((await service.status()).busy,true);
 });
}
for (const action of ['CLICK','DOUBLE_CLICK','RIGHT_CLICK','SET_VALUE','TYPE_TEXT']) {
 test(`targeted ${action} still rejects a missing element before contacting driver`,async t=>{
  const {service,calls}=fixture(t);const {tools}=pluginContext(service);
  const start=await tools.get('desktop_start').execute({bundleId:'com.test.App',windowId:100,goal:'Operate a control'});
  const result=await tools.get('desktop_act').execute({snapshot:JSON.parse(start.content).snapshot,action,value:'Test'});
  assert.equal(result.isError,true);assert.equal(calls.filter(c=>c.name==='act').length,0);
 });
}

test('modern capture stays task-scoped and its scale is used for coordinate input',async t=>{
 const captures=[];const {service,calls}=fixture(t,{capture:async(pid,id,signal)=>{
  assert(!signal.aborted);captures.push([pid,id]);return {...reply({screenshot:{pid,window_id:id,width:800,height:600,scale:2,backend:'ScreenCaptureKit'}}),content:[{type:'image',mimeType:'image/png',data:'iVBORw0KGgo='}]};
 }});
 const owner=Symbol(),state=await service.acquire(owner,'com.test.App',100);
 await assert.rejects(service.call(owner,'screenshot',{snapshot:'foreign'}),/snapshot/);assert.equal(captures.length,0);
 const shot=await service.call(owner,'screenshot',{snapshot:state.snapshot});assert.equal(shot.structuredContent.screenshot.backend,'ScreenCaptureKit');assert.deepEqual(captures,[[10,100]]);assert(!calls.some(c=>c.name==='screenshot'));
 await service.call(owner,'click_at',{snapshot:state.snapshot,x:200,y:100});const action=calls.find(c=>c.name==='click_at');assert.equal(action.args.x,100);assert.equal(action.args.y,50);
});
test('modern capture maps rounded dimensions independently, including zoomed edge and scroll',async t=>{
 const scaleY=902/1803;
 const {service,window,calls}=fixture(t,{capture:async()=>imageReply({window_id:100,width:1568,height:902,scale:.5,scaleY})});
 Object.assign(window.bounds,{width:3136,height:1803});
 const owner=Symbol(),{snapshot}=await service.acquire(owner,'com.test.App',100);
 await service.call(owner,'screenshot',{snapshot});
 await service.call(owner,'scroll_at',{snapshot,x:101,y:901.75,dx:1,dy:2});
 const {args}=calls.find(c=>c.name==='scroll_at');
 assert.equal(args.x,202);assert.equal(args.dx,2);assert(args.y<1803);assert.equal(args.dy,2/scaleY);
});
test('a failed modern capture invalidates the previous coordinate frame and does not fall back',async t=>{
 let count=0;const {service,calls}=fixture(t,{capture:async(pid,id)=>{
  if(count++)throw Error('Window capture [empty_capture]: black image');
  return reply({screenshot:{pid,window_id:id,width:800,height:600,scale:1}});
 }});const owner=Symbol(),state=await service.acquire(owner,'com.test.App',100);
 await service.call(owner,'screenshot',{snapshot:state.snapshot});await assert.rejects(service.call(owner,'screenshot',{snapshot:state.snapshot}),/empty_capture/);
 await assert.rejects(service.call(owner,'click_at',{snapshot:state.snapshot,x:20,y:20}),/screenshot/);assert(!calls.some(c=>c.name==='screenshot'||c.name==='click_at'));
});
test('cancelling a modern capture discards its late result and releases the task',async t=>{
 let ready,done,captureSignal;const entered=new Promise(r=>ready=r);const {service,calls}=fixture(t,{capture:async(_p,_w,signal)=>{captureSignal=signal;ready();return new Promise(r=>done=r);}});
 const owner=Symbol(),state=await service.acquire(owner,'com.test.App',100),pending=service.call(owner,'screenshot',{snapshot:state.snapshot});const rejected=assert.rejects(pending);
 await entered;const stopping=service.stop();assert(captureSignal.aborted);done(reply({screenshot:{window_id:100,width:1,height:1,scale:1}}));await rejected;await stopping;
 assert.equal((await service.status()).busy,false);assert(!calls.some(c=>c.name==='click_at'));
});

const button = {id:'run', role:'Button', name:'Preview', actions:['CLICK']};
const click = {action:'CLICK',element:button.id};
const view = (snapshot,elements=[button]) => ({pid:10,window_id:100,window:'Fixture',snapshot,elements});
async function session(t, {elements=[button], call, approve, hostApprove, canAutoApprove}={}) {
 let seq=0;
 const {service,calls}=fixture(t,{call:async(name,args,signal)=>{
  const value=await call?.(name,args,signal);
  if(value!==undefined)return value;
  if(name==='observe')return reply(view(`a${++seq}`,elements));
 }});
 const p=pluginContext(service,approve,true,hostApprove,canAutoApprove);
 const invoke=(name,args={})=>p.tools.get(`desktop_${name}`).execute(args);
 const start=await invoke('start',{bundleId:'com.test.App',windowId:100,goal:'Review the fixture'});
 assert.equal(start.isError,false,start.content);
 const initial=JSON.parse(start.content);
 return {service,calls,invoke,initial,snapshot:initial.snapshot,approvals:p.approvals};
}

const addressField = {id:'url',role:'TextField',name:'智能搜索栏',actions:['SET_VALUE','CLICK'],parent:'bar'};
const typeAndEnter = [{action:'SET_VALUE',element:'url',value:'https://example.org/'},{action:'PRESS_KEY',key:'ENTER'}];
const navigate = [{action:'HOTKEY',hotkey:'MOD+T'},...typeAndEnter];
async function plannedWindow(t,{respond,approve,auto=()=>true,planner,observe,settle}={}) {
 let seq=0;
 const rows=Array.from({length:120},(_,i)=>({id:`row${i}`,role:'Link',name:`Sample link ${i}`,actions:['CLICK'],parent:'page'}));
 const field={...addressField};
 const tabs=[{id:'strip',role:'OpaqueProviderGroup',name:'标签页栏，1个标签页'},{id:'tab1',role:'RadioButton',parent:'strip',value:true}];
 let extra=[];
 const current=()=>view('v'+ ++seq,[{...field},...tabs.map(e=>({...e})),...extra,...rows]);
 const bundleId='com.apple.Safari';
 const f=fixture(t,{call(name,a){
  if(name==='observe'){observe?.(field,extra);return reply(current());}
  if(name==='act'){
   if(a.hotkey)field.focused=true;
   if(a.value!==undefined)field.value=a.value;
   if(a.key)extra=[{id:'result',name:'New page'}];
   if(a.hotkey==='MOD+T'){
    tabs[0].name='标签页栏，2个标签页';tabs[1].value=false;
    tabs.push({id:'tab2',role:'RadioButton',parent:'strip',value:true});
   }
   const result=respond?.(a,field,extra,tabs);
   // Match arc's unsettled act: no implicit snapshot until tool_settle.
   return reply({status:'done',...(a.settle ? {fresh:current()} : {}),...result});
  }
  if(name==='settle'){
   return reply({...current(),settled:{reacted:true,timed_out:false,elapsed_ms:80},...settle});
  }
 }});
 f.app.bundle_id=bundleId;
 await f.service.save({enabled:true,allowedApps:[bundleId],...(planner?{planner:'current'}:{})},readDesktopState(f.file).revision);
 const p=pluginContext(f.service,approve,true,async()=>true,auto,planner);
 const invoke=(name,args={},signal)=>p.tools.get('desktop_'+name).execute(args,undefined,{signal});
 const start=await invoke('start',{bundleId,windowId:100,goal:'Open example'});
 assert(!start.isError,start.content);
 const {snapshot}=JSON.parse(start.content);
 const plan=(steps=navigate)=>invoke('act',{snapshot,action:'PLAN',steps});
 return {...f,plan,invoke,snapshot,actions:()=>f.calls.filter(c=>c.name==='act').map(c=>c.args)};
}

// Safari exposes native tab titles beside, not inside, the active WebArea.
// Keep the captured AX relationships, without any personal tab contents.
function webPage(url='https://nba.hupu.com',body=[],page='web') {
 return [
  {id:'win',role:'Window'},{id:'toolbar',role:'Toolbar',parent:'win'},{id:'bar',role:'Group',parent:'toolbar'},
  {...addressField,value:url},{id:'strip',role:'OpaqueProviderGroup',name:'标签页栏，2个标签页',parent:'win'},
  {id:'old',role:'RadioButton',parent:'strip',value:false,name:'虎扑体育-虎扑网'},
  {id:'selected',role:'RadioButton',parent:'strip',value:true},
  {id:page,role:'WebArea',parent:'win',name:'Sports'},
  ...body.map(e=>({parent:page,...e})),
 ];
}
test('Safari recognizes native compact and localized strips but rejects web and ambiguous strips',async()=>{
 const {chrome,page}=await import('../dist/safari.js');
 const active=controls=>page({controls})?.tab.id;
 const controls=webPage(), strip=controls.find(e=>e.id==='strip');
 strip.parent='toolbar';
 assert.equal(chrome({controls})?.tab.id,'selected');
 assert.equal(active(controls),'selected');
 strip.name='タブバー、2個のタブ';
 controls.find(e=>e.role==='TextField').name='スマート検索フィールド';
 assert.equal(chrome({controls})?.tab.id,'selected');
 assert.equal(active(controls),'selected');
 assert.equal(chrome({controls:[...controls,{...strip,id:'other',parent:'win'}]}),undefined);
 strip.role='AXTabBar';strip.name='Barre d’onglets';
 assert.equal(active(controls),'selected');
 strip.parent='web';
 assert.equal(chrome({controls}),undefined);
 assert.equal(active(controls),undefined);
});
const menu={id:'schedule',role:'MenuItem',name:'赛程表',actions:['CLICK']};
const news=n=>({id:'news',role:'StaticText',value:`滚动新闻 ${n}`});
const searchBox={id:'box',role:'TextArea',focused:true,actions:['CLICK','SET_VALUE','TYPE_TEXT']};
const searchButton={id:'submit',role:'Button',name:'百度一下',actions:['CLICK']};
const searchPlan=[{action:'SET_VALUE',element:'box',value:'虎扑china'},{action:'PRESS_KEY',key:'ENTER',expect:'虎扑体育-虎扑网'}];
async function safari(t,{elements=webPage(),change,act,planner,auto=()=>true,approve,continuous=false,defer=false}={}) {
 let rows=structuredClone(elements), n=0,reads=0;
 const snapshot=()=>view(`web${++n}`,structuredClone(rows));
 const f=fixture(t,{call(name,a){
  if(name==='observe' || name==='settle'){
   rows=change?.(rows,++reads,name)??rows;
   if(continuous && name==='settle')return reply({...snapshot(),settled:{reacted:true,timed_out:a.quiet_s>0 && a.quiet_s!==0.08}});
   return reply(snapshot());
  }
  if(name==='act'){
   rows=act?.(rows,a)??rows;
   if(continuous===true || (continuous==='target' && !a.settle))return reply({status:'done',...(a.settle?{fresh:snapshot(),settled:{reacted:true,timed_out:true}}:{})});
   return reply({status:'done',fresh:snapshot()});
  }
 }});
 const bundleId=f.app.bundle_id='com.apple.Safari';
 await f.service.save({enabled:true,allowedApps:[bundleId],planner:planner?'current':undefined},readDesktopState(f.file).revision);
 const p=pluginContext(f.service,approve,true,async()=>true,auto,planner);
 const invoke=(name,args,signal)=>p.tools.get('desktop_'+name).execute(args,undefined,{signal});
 const start=(lookup,signal)=>invoke('start',{bundleId,windowId:100,goal:'Check the public schedule',lookup},signal);
 const api={...f,invoke,start,actions:()=>f.calls.filter(c=>c.name==='act').map(c=>c.args)};
 if(defer)return api;
 const result=await start();assert(!result.isError,result.content);
 const initial=JSON.parse(result.content);
 return {...api,initial,run:(args,signal)=>invoke('act',{snapshot:initial.snapshot,...args},signal)};
}

test('Safari accepts an unchanged navigation target amid carousel updates, not a different target, page or focus',async t=>{
 for(const mutate of [null,rows=>rows.find(e=>e.id==='schedule').name='另一个菜单',rows=>rows.push({...menu,id:'other',parent:'web'}),
  rows=>rows.find(e=>e.id==='url').value='https://other.example',rows=>rows.push({id:'sheet',role:'Sheet'}),
  rows=>rows.find(e=>e.id==='old').value=true,rows=>rows.find(e=>e.id==='web').name='Other',rows=>rows.find(e=>e.id==='url').focused=true]) {
  const f=await safari(t,{elements:webPage(undefined,[menu,news(0)]),change(rows,n){if(n===2){rows[rows.length-1]={...news(n),parent:'web'};mutate?.(rows);}}});
  const r=await f.run({action:'CLICK',element:menu.id});assert(!r.isError,r.content);
  assert.equal(f.actions().length,mutate?0:1,String(mutate));
  if(!mutate)assert.equal(f.actions()[0].snapshot,'web2');
 }
});

test('Safari search PLAN ignores iframe matches before and after ENTER until the main result appears',async t=>{
 let entered=false,probes=0;
 const embedded=[{id:'iframe',role:'WebArea'},{id:'ad',role:'StaticText',parent:'iframe',value:searchPlan[1].expect}];
 const f=await safari(t,{elements:webPage('https://www.baidu.com',[searchBox,searchButton]),
  act(rows,a){if(a.value)return webPage('https://www.baidu.com',[{...searchBox,value:a.value},searchButton,...embedded]);entered=true;},
  change(){if(entered && ++probes===2)return webPage('虎扑china',[{id:'hit',role:'Link',name:searchPlan[1].expect}],'results');}});
 const r=await f.run({action:'PLAN',steps:searchPlan});assert(!r.isError,r.content);
 const data=JSON.parse(r.content);assert.equal(data.status,'dispatched',r.content);
 assert.equal(probes,2);assert.equal(data.receipts[1].feedback.expect,'appeared');
 assert.deepEqual(f.actions().map(a=>a.action),['SET_VALUE','PRESS_KEY']);
});

test('Safari search PLAN submits the verified multiline search once and waits for the active result, not another tab',async t=>{
 let entered=false,probes=0;
 const found={id:'hit',role:'Link',name:'虎扑体育-虎扑网',actions:['CLICK']};
 const f=await safari(t,{elements:webPage('https://www.baidu.com',[searchBox,searchButton,news(0)]),
  change(rows,n){if(entered && ++probes===2)return webPage('虎扑china',[found],'results');rows.find(e=>e.id==='news').value=String(n);},
  act(rows,a){if(a.value)return webPage('https://www.baidu.com',[{...searchBox,value:a.value},{id:'hint',role:'StaticText',value:'请按“回车”键发起检索'},news(0)]);
   entered=true;rows.push({id:'iframe',role:'WebArea',parent:'web'},{...found,id:'ad',parent:'iframe'});}});
 const r=await f.run({action:'PLAN',steps:searchPlan});assert(!r.isError,r.content);
 const data=JSON.parse(r.content);assert.equal(data.status,'dispatched',r.content);
 assert.equal(data.receipts[1].feedback.expect,'appeared');assert.equal(probes,2);
 assert(data.fresh.elements.some(e=>e.id==='hit'));assert.deepEqual(f.actions().map(a=>a.action),['SET_VALUE','PRESS_KEY']);
});

test('Safari does not submit arbitrary textareas, a replaced search box, redirected origin or lost focus',async t=>{
 for(const mode of ['no-button','untrusted','ambiguous','renamed','moved','blurred','replaced','redirected','modal']){
  const fields=[searchBox,...(mode==='no-button'?[]:[searchButton]),...(mode==='ambiguous'?[{...searchBox,id:'other',focused:false}]:[])];
  const f=await safari(t,{elements:webPage(mode==='untrusted'?'https://www.baidu.com.invalid':'https://www.baidu.com',fields),act(rows,a){
   const field=rows.find(e=>e.id==='box');field.value=a.value;
   if(mode==='renamed')field.name='评论';if(mode==='moved')field.parent='win';if(mode==='blurred')field.focused=false;
   if(mode==='replaced')field.value='changed';if(mode==='redirected')rows.find(e=>e.id==='url').value='https://example.org';
   if(mode==='modal')rows.push({id:'dialog',role:'Dialog'});
  }});
  const r=await f.run({action:'PLAN',steps:searchPlan});assert(r.isError || JSON.parse(r.content).status==='stopped',mode);
  assert.equal(f.actions().length,['no-button','untrusted','ambiguous'].includes(mode)?0:1,mode);
 }
});

const siteLink={id:'hupu',role:'Link',name:'虎扑体育-虎扑网',actions:['CLICK']};
const channel={id:'basketball',role:'StaticText',value:'NBA',actions:['CLICK']};
const results=()=>webPage('虎扑china',[siteLink],'results');
const home=(extra=[channel])=>webPage('https://www.hupu.com/',[{id:'welcome',role:'Heading',name:'虎扑首页'},...extra],'home');
const basketball=()=>webPage('https://nba.hupu.com',[menu,news(0)],'basketballPage');
const schedule=()=>webPage('https://nba.hupu.com/schedule',[{id:'date',role:'StaticText',value:'12-17至12-23'}],'table');
const publicRoute={action:'NAVIGATE',element:'hupu',route:[
 {label:siteLink.name,host:'www.hupu.com',expect:'虎扑首页'},
 {label:'NBA',host:'nba.hupu.com',expect:'赛程表'},
 {label:'赛程表',host:'nba.hupu.com',expect:'12-17'},
]};

const section={from:'12月17日 星期四',until:'12月18日 星期五'};
const games=[section.from,...Array.from({length:12},(_,i)=>`对阵 ${i+1}`),'10:30 湖人 vs 森林狼',section.until,'08:00 次日'];
const table=(first=0,end=13,items=games)=>webPage('https://nba.hupu.com/schedule',[
 {id:'date',role:'StaticText',value:'12-17至12-23'},{id:'grid',role:'AXTable'},
 ...items.flatMap((value,i)=>i>=first && i<end?[
  {id:'r'+i,parent:'grid',role:'Row'},{id:'c'+i,parent:'r'+i,role:'Cell'},
  {id:'t'+i,parent:'c'+i,role:'StaticText',value}]:[])
],'scores');
const lookupRequest={action:'LOOKUP',element:'url',searchHost:'www.baidu.com',query:'虎扑china',route:publicRoute.route,section,assist:true};
const searchResult=()=>webPage('虎扑china',[{...searchBox,focused:false,value:'虎扑china'},
 {id:'title',role:'Heading',name:siteLink.name},{...siteLink,parent:'title'}],'doc').map(e=>e.id==='doc'?{...e,name:'虎扑china_百度搜索'}:e);
function lookupStep(rows,a) {
 if(a.hotkey){const tab=newTab(webPage('about:blank'));Object.assign(tab.find(e=>e.id==='url'),{value:'',focused:true});return tab;}
 if(a.element==='url'){rows.find(e=>e.id==='url').value=a.value;return rows;}
 if(a.element==='box'){rows.find(e=>e.id==='box').value=a.value;return rows;}
 if(a.key==='ENTER')return newTab(rows.some(e=>e.id==='box')?searchResult():webPage('https://www.baidu.com',[searchBox,searchButton],'doc'));
 return newTab(a.element==='hupu'?home():a.element==='basketball'?basketball():a.element==='schedule'?table():table(11,16));
}
const oneShot={searchHost:'www.baidu.com',query:'虎扑china',route:publicRoute.route,section,assist:true};
test('Safari single-call lookup binds the native field, verifies the section and releases without a second tool turn',async t=>{
 const f=await safari(t,{defer:true,act:lookupStep,planner:()=>{throw Error('unexpected planner');}});
 const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);
 assert.equal(data.verified,3);assert.equal(data.status,'dispatched');assert.equal(data.released,true);
 assert.equal(data.section.status,'bounded');assert.deepEqual(data.section.lines,games.slice(0,-1));
 assert(data.timing.total_ms>=data.elapsed_ms);assert(!data.fresh && !data.snapshot && !data.resume);
 assert.deepEqual(f.actions().map(a=>a.element??a.key??a.hotkey??a.direction),['MOD+T','url','ENTER','box','ENTER','hupu','basketball','schedule','DOWN']);
 assert.equal(f.calls.filter(c=>c.name==='release').length,1);assert.equal((await f.service.status()).busy,false);
});

test('Safari single-call lookup cannot smuggle steps, choose a field or evade action denial or cancellation',async t=>{
 for(const mode of ['invalid','foreign-field','denied','cancel','wrong-host']){
  const abort=new AbortController();let approvals=0;
  const f=await safari(t,{defer:true,auto:()=>false,approve:()=>({decision:{outcome:++approvals===2 && mode==='denied'?'denied':'approved'}}),
   elements:webPage().map(e=>mode==='foreign-field'&&e.id==='url'?{...e,parent:'web'}:e),
   act(rows,a){if(mode==='cancel' && a.element==='hupu')abort.abort();
    if(mode==='wrong-host' && a.element==='hupu')return newTab(webPage('https://other.org',[channel],'other'));return lookupStep(rows,a);}});
  if(mode==='invalid'){
   const invalid=[{element:'url'},{action:'LOOKUP'},{snapshot:'s1'},{steps:[]},{query:'bad\ntext'},{query:'sudo echo'},{section:{from:'x',until:'x'}},
    {route:[...oneShot.route.slice(0,2),{...oneShot.route[2],label:'登录'}]}];
   for(const lookup of [null,[],{},'yes',...invalid.map(x=>({...oneShot,...x}))]){
    const r=await f.start(lookup);assert(r.isError,r.content);
   }
  }else{
   const r=await f.start(oneShot,abort.signal);
   if(mode==='wrong-host'){const data=JSON.parse(r.content);assert.equal(data.status,'stopped');assert.equal(data.verified,0);assert(data.released);}
   else assert(r.isError,r.content);
  }
  const count={denied:2,cancel:6,'wrong-host':6}[mode]??0;
  assert.equal(f.actions().length,count,mode);assert.equal(approvals,count===2?2:count?3:0,mode);
  assert.equal((await f.service.status()).busy,false,mode);
 }
});

test('Safari handoff rechecks late page titles locally; never changes document, target, selected tab or authority',async t=>{
 for(const mode of ['title','tab-title','id','focus','otherTab','backgroundTab','url','modal','second-change','disabled','duplicate']){
  let changes=0;
  const f=await safari(t,{act:lookupStep,change(rows){if(!rows.some(e=>e.id==='basketballPage'))return;
   changes++;const get=id=>rows.find(e=>e.id===id);
   if(mode==='tab-title')get('new').name='NBA';else get('basketballPage').name='NBA';
   if(mode==='id')get('schedule').id='newId';if(mode==='focus')get('schedule').focused=true;
   if(mode==='otherTab'){get('new').value=false;get('old').value=true;}
   if(mode==='backgroundTab')rows.push({id:'pop',role:'Tab',value:false,parent:'strip'});
   if(mode==='url')get('url').value+='/other';if(mode==='modal')rows.push({role:'Sheet',id:'sheet'});
   if(mode==='second-change' && changes>1)get('schedule').name='确认支付';
   if(mode==='disabled')get('schedule').enabled=false;
   if(mode==='duplicate')rows.push({...get('schedule'),id:'duplicate'});
  }});
  const r=await f.run(lookupRequest);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  const ok=['title','tab-title'].includes(mode);assert.equal(data.status,ok?'dispatched':'stopped',mode);
  if(ok)assert.equal(data.receipts[2].rechecked,true);
  assert.equal(f.actions().length,ok?9:7,mode);assert.equal(f.actions().filter(a=>a.element==='schedule').length,ok?1:0,mode);
 }
});

test('Safari section handles delayed scroll, pinned headers and rebuilt row wrappers without guessing across gaps',async t=>{
 for(const mode of ['late','sticky','remount','changed-cell','detached','partial','unrelated','remount-first','recycled-cell']){
  let down=false;
  const f=await safari(t,{act(rows,a){let next=lookupStep(rows,a);if(!next.some(e=>e.id==='scores'))return next;
   down=a.action==='SCROLL';
   if(mode==='sticky')next.splice(next.findIndex(e=>e.id==='grid')+1,0,{id:'hdr',role:'Row',parent:'grid'},{id:'hc',role:'Cell',parent:'hdr',name:'Time Teams'});
   if(!down)return next;
   if(mode==='late')return rows;
   if(mode==='partial')return newTab(table(11,13));
   if(mode==='remount-first')next=newTab(table());
   if(['remount','changed-cell','detached','remount-first','recycled-cell'].includes(mode))for(const e of next){
    if(mode!=='recycled-cell'){
     if(e.role==='Row')e.id='new-'+e.id;if(e.role==='Cell')e.parent='new-'+e.parent;
    }
    if(mode==='detached'||mode==='recycled-cell'){if(e.role==='Cell')e.id='new-'+e.id;if(e.parent?.startsWith('c'))e.parent='new-'+e.parent;}
    if(mode==='changed-cell' && e.id==='t11')e.value='updated';
   }
   if(mode==='unrelated')next.find(e=>e.id==='r11').actions=['SET_VALUE'];
   return next;
  },change(){if(down && ['late','partial','remount-first'].includes(mode))return newTab(table(11,16));}});
  const r=await f.run(lookupRequest);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  const ok=['late','sticky','remount','partial','remount-first'].includes(mode);
  assert.equal(data.section.status,ok?'bounded':'incomplete',mode);
  if(ok)assert.deepEqual(data.section.lines,games.slice(0,-1));else assert(!data.section.lines);
  if(mode==='detached')assert.deepEqual(data.section.observations,[games.slice(0,13),games.slice(11,15)]);
  else assert(!data.section.observations);
  assert.equal(f.actions().filter(a=>a.action==='SCROLL').length,1,mode);
 }
});

// The AX viewport can intersect a Row and all three Cells without including
// their text children. A clipped edge is not an arbitrary empty data row.
function scheduleEdge(first,end,clip=[],items=games){
 const rows=table(first,end,items);
 for(let i=first;i<end;i++){
  if(i===0||i===14)continue;
  const at=rows.findIndex(e=>e.id==='t'+i);
  if(clip.includes(i))rows.splice(at,1);
  rows.splice(at+Number(!clip.includes(i)),0,...['x','y'].map(id=>({id:id+i,role:'Cell',parent:'r'+i})));
 }
 return newTab(rows);
}

test('Safari clipped table recovers only a proven edge, keeping ordered rows across multiple screens',async t=>{
 const failures=[];
 for(const mode of ['first','last','both','sticky','multiple','repeat','wrappers','delayed','final-drift']){
  let down=0,reads=0;
  const tail=['last','both','multiple'].includes(mode),first=mode!=='last';
  const items=mode==='repeat'?games.map((v,i)=>i===11?games[10]:v):games;
  const show=()=>{
   const start=mode==='multiple'?[0,4,9][down]:down?10:0;
   const end=mode==='multiple'?[7,12,16][down]:down?16:13;
   const clip=[...(first&&down?[start]:[]),...(tail&&end<16?[end-1]:[])];
   const next=scheduleEdge(start,end,clip,items);
   if(mode==='sticky')next.splice(next.findIndex(e=>e.id==='grid')+1,0,{id:'head',role:'Row',parent:'grid'},{id:'label',role:'Cell',parent:'head',name:'Time Teams'});
   if(mode==='wrappers' && down)for(const e of next){if(e.role==='Row')e.id='new-'+e.id;if(e.role==='Cell')e.parent='new-'+e.parent;}
   return next;
  };
  const f=await safari(t,{defer:true,act(rows,a){
   if(a.element==='schedule')return show();if(a.action!=='SCROLL')return lookupStep(rows,a);
   down++;if(mode==='delayed')return scheduleEdge(10,14,[10,13]);return show();
  },change(rows){if(down){reads++;if(mode==='delayed')return show();if(mode==='final-drift')rows.find(e=>e.id==='t13').value='edited';}}});
  const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);assert(data.released);
  if(mode==='final-drift'){
   assert.equal(data.section.status,'incomplete');assert(!data.section.lines);
   if(!reads)failures.push([mode,'final frame not reached']);continue;
  }
  if(data.status!=='dispatched'||data.section.status!=='bounded'){failures.push([mode,data.section.reason]);continue;}
  assert.deepEqual(data.section.lines,items.slice(0,-1),mode);assert.equal(down,mode==='multiple'?2:1);assert.equal(data.verified,3);
  assert.equal(data.section.scrolls,down);assert.equal(f.actions().length,8+down);assert(reads>0);
 }
 assert.deepEqual(failures,[]);
});

test('Safari clipped table never credits a gap, conflicting cell, missing anchor or edited edge',async t=>{
 for(const mode of ['missing','unreadable','nested','changed','no-anchor','header','replaced','reused','hidden','blank','trailing-gap','lost-tail','focus','late-id']){
  let down=0,read=0;
  const f=await safari(t,{defer:true,act(rows,a){
   if(a.element==='schedule')return scheduleEdge(0,13,['lost-tail','trailing-gap'].includes(mode)?[12]:[]);
   if(a.action!=='SCROLL')return lookupStep(rows,a);
   down++;const next=scheduleEdge(mode==='no-anchor'?12:10,16,[mode==='no-anchor'?12:10,...(mode==='trailing-gap'?[12]:[])]);
   const get=id=>next.find(e=>e.id===id);
   if(mode==='unreadable')get('x10').actions=['SET_VALUE'];
   if(mode==='nested')next.push({id:'inner',role:'Table',parent:'x10'});
   if(mode==='changed')get('t11').value='edited';
   if(mode==='missing')get('r11').parent='missing';
   if(mode==='header')get('t11').value=section.from;
   if(mode==='replaced')get('x10').id='other';
   if(mode==='reused')get('x13').id='x3';
   if(mode==='hidden')next.push({id:'other',role:'Button',name:'score',parent:'x10'});
   if(mode==='blank')get('t11').value='';
   if(mode==='lost-tail')get('x12').id='other';
   if(mode==='focus')get('x10').focused=true;
   return next;
  },change(rows){if(down && mode==='late-id'){read++;rows.find(e=>e.id==='x10').id='other';}}});
  const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert(data.released);assert.equal(data.section.status,'incomplete',mode);assert(!data.section.lines);assert(down<=1,mode);
  if(mode==='late-id')assert(read>0);
 }
});

test('Safari table cannot bridge a known internal gap during scroll, even if a later frame overlaps',async t=>{
 let down=false;
 const f=await safari(t,{defer:true,act(rows,a){
  if(a.action!=='SCROLL')return lookupStep(rows,a);
  down=true;return newTab(table(9,13).filter(e=>!['r10','c10','t10'].includes(e.id)));
 },change(){if(down)return newTab(table(11,16));}});
 const result=await f.start(oneShot);assert(!result.isError,result.content);
 const {section}=JSON.parse(result.content);assert.equal(section.status,'incomplete');assert(!section.lines);
});
test('Safari table rejects an inserted row between known rows during a same-text repaint',async t=>{
 const items=[section.from,'X','X',section.until];
 for(const mode of ['insert','replace']){
  let down=false;
  const f=await safari(t,{defer:true,act(rows,a){
   if(a.element==='schedule')return newTab(table(0,3,items));
   if(a.action!=='SCROLL')return lookupStep(rows,a);
   down=true;const page=table(0,3,items);
   for(const e of page)for(const key of ['id','parent'])if(/^[rct][12]$/.test(e[key])){
    if(e[key][1]==='1')e[key]=e[key][0]+'9';
    else if(mode==='insert')e[key]=e[key][0]+'1';
   }
   return newTab(page);
  },change(){if(down)return newTab(table(1,4,items));}});
  const result=await f.start(oneShot);assert(!result.isError,result.content);
  assert.equal(JSON.parse(result.content).section.status,'incomplete',mode);
 }
});
test('Safari table verifies progress across text-identical screens by ordered row identity',async t=>{
 let i=0;const items=[section.from,'X','X','X','X',section.until];
 const f=await safari(t,{defer:true,act(rows,a){
  if(a.element==='schedule')return newTab(table(0,3,items));
  if(a.action==='SCROLL')return newTab(table(++i,i+3,items));
  return lookupStep(rows,a);
 }});
 const result=await f.start(oneShot);assert(!result.isError,result.content);
 assert.deepEqual(JSON.parse(result.content).section.lines,items);assert.equal(i,3);
});
test('Safari clipped table keeps intermediate row evidence through a delayed scroll or cancellation',async t=>{
 const failures=[];
 for(const mode of ['lost','changed','reused','middle-blank','early-tail','restored','cancel']){
  const abort=new AbortController();let down=false,reads=0;
  const f=await safari(t,{defer:true,act(rows,a){
   if(a.element==='schedule')return scheduleEdge(0,13);
   if(a.action!=='SCROLL')return lookupStep(rows,a);
   down=true;if(mode==='middle-blank')return scheduleEdge(9,13,[10]);
   const partial=scheduleEdge(10,14,[10,13]);
   if(mode==='early-tail')return partial.filter(e=>!['r12','c12','x12','y12','t12'].includes(e.id));
   if(mode==='changed')partial.find(e=>e.id==='t11').value='edited';
   if(mode==='reused')partial.find(e=>e.id==='x13').id='x3';
   return partial;
  },change(){if(down){
   reads++;if(mode==='cancel')abort.abort();
   const final=scheduleEdge(11,16,[11]);
   return mode==='lost'||mode==='reused'?final.filter(e=>!['r13','c13','x13','y13','t13'].includes(e.id)):final;
  }}});
  const r=await f.start(oneShot,abort.signal);assert.deepEqual(inputNames(f),lookupInputs);
  assert.equal((await f.service.status()).busy,false);
  if(mode==='cancel'){assert(r.isError);continue;}
  assert(!r.isError,r.content);const data=JSON.parse(r.content);assert(data.released);
  if(mode==='restored'){assert.deepEqual(data.section.lines,games.slice(0,-1));continue;}
  if(data.section.status!=='incomplete'||data.section.lines)failures.push([mode,reads]);
 }
 assert.deepEqual(failures,[]);
});

test('A table of direct AX labels can repaint without cells before the scroll takes effect',async t=>{
 const direct=rows=>rows.filter(e=>e.role!=='Cell').map(e=>e.parent?.startsWith('c')?{...e,parent:'r'+e.parent.slice(1)}:e);
 let down=false;
 const f=await safari(t,{act(rows,a){
  if(a.action!=='SCROLL')return direct(lookupStep(rows,a));
  down=true;return rows.map(e=>e.role==='Row'?{...e,id:'new-'+e.id}:e.parent?.startsWith('r')?{...e,parent:'new-'+e.parent}:e);
 },change(){if(down)return direct(newTab(table(11,16)));}});
 const r=await f.run(lookupRequest);assert(!r.isError,r.content);
 assert.deepEqual(JSON.parse(r.content).section.lines,games.slice(0,-1));assert.equal(f.actions().length,9);
});

test('LOOKUP opens a new tab, verifies two Enter actions and three exact links, reads overlapping rows in one call',async t=>{
 const f=await safari(t,{act:lookupStep,planner:()=>{throw Error('unneeded planner');}});
 const r=await f.run(lookupRequest);assert(!r.isError,r.content);const data=JSON.parse(r.content);
 assert.equal(data.status,'dispatched',r.content);assert.equal(data.verified,3);assert.equal(data.remaining,0);
 assert.equal(data.section.status,'bounded');assert.equal(data.section.scrolls,1);assert.deepEqual(data.section.lines,games.slice(0,-1));
 assert.deepEqual(data.fresh.elements,[]);assert.equal(data.stages.length,2);
 assert.deepEqual(f.actions().map(a=>a.element??a.key??a.hotkey??a.direction),['MOD+T','url','ENTER','box','ENTER','hupu','basketball','schedule','DOWN']);
 assert(!f.calls.some(c=>c.name==='screenshot'));assert.equal(data.assistance,undefined);
});

test('LOOKUP validates the whole request up front, never accepts forged host, invalid section, unchecked alternatives or dangling suffix',async t=>{
 const f=await safari(t,{act:lookupStep});
 for(const extra of [{element:'other'},{host:'bad'},{searchHost:'http://www.baidu.com'},{searchHost:'localhost'},
  {searchHost:'www.baidu.com/login'},{query:'验证码'},{query:'a\nb'},{query:' '},{section:{from:'x',until:'x'}},
  {section:{...section,extra:true}},{query:'abc',steps:[]},{route:[{...publicRoute.route[0],alternatives:['other']}]},
  {route:[publicRoute.route[0],{...publicRoute.route[1],alternatives:['下载']}]},{route:[publicRoute.route[0],{...publicRoute.route[1],alternatives:['NBA']}]},
  {route:publicRoute.route.concat(publicRoute.route[1])}])assert((await f.run({...lookupRequest,...extra})).isError,JSON.stringify(extra));
 assert.equal(f.actions().length,0);
});

test('LOOKUP stops on unexpected tab, home, field, query, search result or last-minute change',async t=>{
 for(const [mode,count] of Object.entries({tab:3,foreign:3,filled:3,modal:3,echo:5,title:5,heading:5,duplicate:5,preflight:5})){
  let searching=false;
  const f=await safari(t,{act(rows,a){const next=lookupStep(rows,a);
   if(a.key==='ENTER'){
    if(!rows.some(e=>e.id==='box')){
     if(mode==='tab')next.find(e=>e.id==='new').id='replacement';
     if(mode==='foreign')next.find(e=>e.id==='url').value='https://www.baidu.com.other.org';
     if(mode==='filled')next.find(e=>e.id==='box').value='draft';
     if(mode==='modal')next.push({id:'modal',role:'Dialog'});
    }else{
     searching=true;
     if(mode==='echo')next.find(e=>e.id==='box').value='other';
     if(mode==='title')next.find(e=>e.id==='doc').name='other';
     if(mode==='heading')next.find(e=>e.id==='title').name='other';
     if(mode==='duplicate')next.push({...siteLink,id:'ad',parent:'doc'});
    }
   }return next;
  },change(rows){if(searching && mode==='preflight')rows.find(e=>e.id==='box').value='other';}});
  const r=await f.run(lookupRequest);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.status,'stopped',mode);assert.equal(data.verified,0);assert.equal(f.actions().length,count,mode);
 }
});

test('LOOKUP rejects switched native hierarchy before typing, fragment-only results and unrelated search URLs',async t=>{
 for(const mode of ['root','strip','fragment','wrong-query']){
  const f=await safari(t,{act(rows,a){const next=lookupStep(rows,a);
   if(mode==='root'||mode==='strip'){
    const name=mode==='root'?'win':'strip';
    for(const e of next){if(e.id===name)e.id='other';if(e.parent===name)e.parent='other';}
   }else if(next.some(e=>e.id==='hupu')) next.find(e=>e.id==='url').value='https://www.baidu.com/'+(mode==='fragment'?'#news':'s?wd=wrong');
   return next;
  }});
  const r=await f.run(lookupRequest);assert(!r.isError,r.content);assert.equal(JSON.parse(r.content).status,'stopped',mode);
  assert.equal(f.actions().length,mode==='root'||mode==='strip'?1:5,mode);
 }
});

test('LOOKUP waits for verified form and result link, not a static label; never replays Enter',async t=>{
 let late;
 const f=await safari(t,{act(rows,a){const next=lookupStep(rows,a);
  if(a.key!=='ENTER')return next;
  late=next;
  return next.filter(e=>!['hupu','box'].includes(e.id));
 },change(){if(late){const next=late;late=undefined;return next;}}});
 const r=await f.run(lookupRequest);assert(!r.isError,r.content);const data=JSON.parse(r.content);
 assert.equal(data.status,'dispatched',r.content);assert(data.stages.every(s=>s.receipts.at(-1).feedback.delayed));
 assert.equal(f.actions().filter(a=>a.key==='ENTER').length,2);
});

test('Safari table rejects partial, edited, skipped, recycled or ambiguous rows and changed documents',async t=>{
 for(const mode of ['hidden','omitted-button','reuse','no-overlap','changed','other-page','changed-end','repeated','other-table','budget','blank','extra-after','no-start','no-progress']){
  let scrolled=false;
  const f=await safari(t,{elements:results(),act(rows,a){
   if(a.element==='hupu')return home();if(a.element==='basketball')return basketball();
   scrolled=a.action==='SCROLL';
   let page=scrolled?table(11,16):table();
   if(!scrolled){
    if(mode==='hidden')page.find(e=>e.id==='r3').actions=['SET_VALUE'];
    if(mode==='omitted-button'){page.find(e=>e.id==='t5').value=section.until;page.push({id:'extra',role:'Button',name:'加时',parent:'c5'});}
    if(mode==='reuse')page.splice(page.findIndex(e=>e.id==='r0'),0,{id:'r13',role:'Row',parent:'grid'},{id:'item',role:'StaticText',parent:'r13',value:'before'});
    if(mode==='budget')page.find(e=>e.id==='t1').value='a'.repeat(8192);
    if(mode==='repeated')page.find(e=>e.id==='t9').value=section.from;
    if(mode==='blank')page.find(e=>e.id==='t3').value='';
    if(mode==='no-start')page.find(e=>e.id==='t0').value='unrelated';
   }else{
    if(mode==='no-overlap')page=table(13,16);
    if(mode==='no-progress')page=table();
    if(mode==='changed')page.find(e=>e.id==='t11').value='edited';
    if(mode==='other-page')page.find(e=>e.id==='url').value='https://other.org';
    if(mode==='other-table')for(const e of page){if(e.id==='grid')e.id='other';if(e.parent==='grid')e.parent='other';}
    if(mode==='extra-after')page.find(e=>e.id==='t15').value=section.until;
   }return page;
  },change(rows){if(scrolled && mode==='changed-end')rows.find(e=>e.id==='t13').value='changed';}});
  const r=await f.run({...publicRoute,section});assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.status,'stopped',mode);assert.equal(data.verified,3);assert.equal(data.section.status,'incomplete');assert.equal(data.section.lines,undefined);
  assert(f.actions().length<=4);
 }
});

test('Quick Find may select only an explicitly authorized, unique, revalidated equivalent; never step past it',async t=>{
 for(const mode of ['allowed','static','queued','wrong','duplicate','late-duplicate','late-primary','off','replaced','partial','login']){
  const labels=['篮球频道','职业篮球'], calls=[];let moves=0,checks=0;
  const alias={id:'alias',role:mode==='static'?'AXStaticText':'Link',name:labels[0],actions:['CLICK']};
  const list=()=>home([{id:'subhead',role:'Heading',name:labels[0]},alias,...(mode==='duplicate'?[{...alias,id:'alias2',name:labels[1]}]:[])]);
  const f=await safari(t,{elements:results(),planner:()=>async(ctx,s,emit)=>{
   const q=JSON.parse(ctx);calls.push(q);
   if(mode==='queued' && !moves)return emit('DOWN\nDOWN');
   const index=q.labels.indexOf(labels[0]);
   emit(mode==='wrong'?'SHOW 1':mode==='partial'?'SHOW 2\nCLICK 2':`SHOW ${index+1}`);
  },act(rows,a){
    if(a.action==='SCROLL'){moves++;return moves===1?list():home([]);}
    if(a.element==='hupu')return mode==='queued'?home([]):list();
    return a.element==='alias'?basketball():schedule();
  },change(rows){if(!rows.some(e=>e.id==='alias'))return;
    if(++checks!==2)return;
    if(mode==='late-duplicate')rows.push({...alias,id:'second',name:labels[1],parent:'home'});
    if(mode==='late-primary')rows.push({...channel,parent:'home'});
    if(mode==='login')rows.find(e=>e.id==='alias').value='登录';
    if(mode==='replaced')rows.find(e=>e.id==='alias').id='new-id';
  }});
  const route=publicRoute.route.map((h,i)=>i===1&&mode!=='off'?{...h,alternatives:labels}:h);
  const r=await f.run({...publicRoute,route,assist:true});assert(!r.isError,r.content);const data=JSON.parse(r.content);
  const ok=['allowed','static','queued'].includes(mode);
  assert.equal(data.status,ok?'dispatched':'stopped',mode);assert.equal(moves,mode==='queued'?1:0,mode);
  if(ok){assert.equal(data.receipts[1].alternative,labels[0]);assert.equal(calls.at(-1).labels.filter(s=>s===labels[0]).length,1);}
  assert.deepEqual(f.actions().filter(a=>a.action==='CLICK').map(a=>a.element),ok?['hupu','alias','schedule']:['hupu'],mode);
  assert(!JSON.stringify(calls).includes('12-17'));
 }
});

test('LOOKUP respects disabled auto-approval at every shortcut and Enter; interrupting the task stops the suffix',async t=>{
 for(const mode of [1,2,3,'abort']){
  const controller=new AbortController();let approvals=0;
  const f=await safari(t,{auto:()=>false,approve:()=>({decision:{outcome:++approvals===mode?'denied':'approved'}}),
   act(rows,a){if(mode==='abort' && a.element==='hupu')controller.abort();return lookupStep(rows,a);}});
  const r=await f.run(lookupRequest,controller.signal);assert(r.isError,r.content);assert.match(r.content,/Never replay/);
  assert.equal(approvals,mode==='abort'?3:mode);assert.equal(f.actions().length,mode==='abort'?6:(mode-1)*2);
  assert((await f.invoke('observe',{})).isError);
 }
});

test('LOOKUP accepts the same query and result name only with independent search and destination evidence',async t=>{
 const query=siteLink.name;
 const f=await safari(t,{act(rows,a){const next=lookupStep(rows,a);
  if(next.some(e=>e.id==='hupu')){
   next.find(e=>e.id==='url').value='https://www.baidu.com/s?wd='+encodeURIComponent(query);
   next.find(e=>e.id==='box').value=query;
   next.find(e=>e.id==='doc').name='搜索结果';
  }return next;
 }});
 const r=await f.run({...lookupRequest,query});assert(!r.isError,r.content);assert.equal(JSON.parse(r.content).verified,3);
});

test('Safari table verifies delayed rows, clamps scrolling, preserves repeated text and never returns invisible targets',async t=>{
 for(const mode of ['delayed','limit','one','changed-before','repeated']){
  let active=false,scrolls=0;
  const f=await safari(t,{elements:results(),act(rows,a){
   if(a.element==='hupu')return home();if(a.element==='basketball')return basketball();
   active=true;
   if(a.action==='SCROLL')scrolls++;
   if(mode==='limit')return table(scrolls,4+scrolls);
   if(mode==='one')return table(0,16);
   if(mode==='delayed' && !scrolls)return table(0,0);
   if(mode==='repeated')return table(0,16,games.map((x,i)=>i===2?games[1]:x));
   return scrolls?table(11,16):table();
  },change(rows){
    if(active && !scrolls && mode==='delayed')return table();
    if(active && !scrolls && mode==='changed-before')rows.find(e=>e.id==='t12').value='changed';
  }});
  const r=await f.run({...publicRoute,section});assert(!r.isError,r.content);const data=JSON.parse(r.content);
  const ok=!['limit','changed-before'].includes(mode);
  assert.equal(data.section.status,ok?'bounded':'incomplete',mode);
  assert.equal(scrolls,mode==='limit'?3:mode==='delayed'?1:0,mode);
  if(ok){assert.equal(data.section.lines.length,15);assert.equal(data.section.lines[2],mode==='repeated'?games[1]:games[2]);}
  const old=await f.run({action:'SET_VALUE',snapshot:data.fresh.snapshot,element:'url',value:'should not be offered'});
  assert(old.isError);assert.equal(f.actions().length,3+scrolls);
 }
});

test('Safari table refuses nested rows and late duplicate headings; Quick Find never passes a late AXStaticText alias',async t=>{
 const wrong=[];
 for(const mode of ['inner','late','alias']){
  let final=false;
  const f=await safari(t,{elements:results(),planner:()=>async(ctx,s,emit)=>emit('DOWN'),act(rows,a){
   if(a.element==='hupu')return home(mode==='alias'?[]:[channel]);
   if(a.element==='basketball')return basketball();
   final=true;const data=table(0,16);
   if(mode==='inner')data.push({id:'inner',parent:'c2',role:'AXTable'},{id:'row',parent:'inner',role:'AXRow'},{id:'text',parent:'row',role:'Cell',name:'extra'});
   return data;
  },change(rows){
   if(final && mode==='late')rows.push({id:'other',role:'Table',parent:'scores'},{id:'extra',role:'Row',parent:'other'},{id:'cell',role:'Cell',name:section.from,parent:'extra'});
   if(mode==='alias' && rows.some(e=>e.id==='home') && !rows.some(e=>e.id==='alt'))rows.push({id:'alt',role:'AXStaticText',name:'篮球频道',actions:['CLICK'],parent:'home'});
  }});
  const route=publicRoute.route.map((h,i)=>i===1?{...h,alternatives:['篮球频道']}:h);
  const r=await f.run({...publicRoute,route,assist:true,section});assert(!r.isError,r.content);
  if(JSON.parse(r.content).status!=='stopped'||f.actions().some(a=>a.action==='SCROLL'))wrong.push(mode);
 }
 assert.deepEqual(wrong,[]);
});

// Real Safari briefly selected a new tab at www.baidu.com/link before the
// public destination. An intermediate view must never authorize a click.
function newTab(rows,id='new') {
 rows.find(e=>e.id==='selected').value=false;
 rows.push({id,role:'RadioButton',parent:'strip',value:true});return rows;
}
const redirect=(url='https://www.baidu.com/link?url=opaque')=>newTab(webPage(url,[channel],'redirect'));
test('Safari follows a bounded Baidu transit in the newly selected tab without replaying a click',async t=>{
 let reads=0,landing=false;
 const f=await safari(t,{elements:results(),act(rows,a){
  if(a.element==='hupu'){landing=true;return redirect();}
  return newTab(a.element==='basketball'?basketball():schedule());
 },change(){if(landing && ++reads===2){landing=false;return newTab(home());}}});
 const r=await f.run(publicRoute);assert(!r.isError,r.content);
 const data=JSON.parse(r.content);assert.equal(data.status,'dispatched',r.content);
 assert.equal(data.receipts[0].feedback.delayed,true);assert.equal(data.verified,3);
 assert.deepEqual(f.actions().map(a=>a.element),['hupu','basketball','schedule']);
});

// Safari updates the native tab strip, smart search field and main WebArea
// separately. The early settle may report only one of those changes.
const withoutWeb=rows=>rows.filter(e=>e.role!=='WebArea');
test('Safari single-call lookup waits through a partial first frame, once per input, then reads the verified route',async t=>{
 const failures=[];
 for(const mode of ['no-document','empty-address','source-echo','opening','destination-first','same-tab']){
  let frames,reads=0;
  const target=rows=>{
   const tab=newTab(rows);
   if(mode==='same-tab')return tab;
   tab.find(e=>e.id==='new').value=false;
   return newTab(tab,'landing');
  };
  const pending=url=>withoutWeb(target(webPage(url,[],'missing')));
  const f=await safari(t,{defer:true,continuous:'target',act(rows,a){
   if(a.element==='hupu'){
    const transit='https://www.baidu.com/link?url=opaque';
    const opening=structuredClone(rows);opening.push({id:'landing',role:'RadioButton',parent:'strip',value:false});
    const early={
     'no-document':pending(transit),'empty-address':pending(''),'source-echo':target(searchResult()),
     opening,'destination-first':pending('https://www.hupu.com/'),'same-tab':pending(transit),
    }[mode];
    frames=[early,...(mode==='destination-first'?[]:[target(webPage(transit,[channel],'redirect'))]),target(home())];
   }else if(a.element==='basketball')return target(basketball());
   else if(a.element==='schedule')return target(table());
   else if(a.action==='SCROLL')return target(table(11,16));
   else return lookupStep(rows,a);
  },change(rows,n,name){if(frames?.length){reads++;return frames.shift();}}});
  const r=await f.start({...oneShot,route:[{...oneShot.route[0],expect:'NBA'},...oneShot.route.slice(1)]});
  assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert(data.released);assert.equal(f.actions().filter(a=>a.element==='hupu').length,1,mode);
  if(data.status!=='dispatched'){failures.push([mode,data.reason,reads]);continue;}
  assert.equal(data.verified,3,mode);assert.deepEqual(data.section.lines,games.slice(0,-1));
  assert.equal(data.receipts[0].feedback.delayed,true);assert.equal(reads,mode==='destination-first'?2:3);
  assert.deepEqual(f.actions().map(a=>a.element??a.key??a.hotkey??a.direction),['MOD+T','url','ENTER','box','ENTER','hupu','basketball','schedule','DOWN']);
 }
 assert.deepEqual(failures,[]);
});

// Every incomplete frame below already contains the expected marker. Only
// a later complete observation may qualify, never the marker on its own.
function handoff(rows,kind,retiring='results') {
 if(kind==='selection_gap')for(const e of rows.filter(e=>e.role==='RadioButton'))e.value=false;
 if(kind==='document_overlap')rows.push({id:retiring,role:'AXWebArea',parent:'win',name:'private outgoing'});
 if(kind==='container_focus')markSearch(rows,'AX');
 return rows;
}
const transitions=['selection_gap','document_overlap','container_focus'];
const singleHop={...publicRoute,route:publicRoute.route.slice(0,1)};

test('Safari arrival frames recover across all three LOOKUP clicks without extra input or normal-path reads',async t=>{
 let baseline;
 for(const partial of [false,true]){
  let pending;
  const f=await safari(t,{defer:true,continuous:'target',act(rows,a){
   const next=lookupStep(rows,a),index=['hupu','basketball','schedule'].indexOf(a.element);
   if(!partial || index<0)return next;
   pending=structuredClone(next);
   return handoff(next,transitions[index],rows.find(e=>e.role==='WebArea').id);
  },change(rows,n,op){if(pending && op==='observe'){const settled=pending;pending=undefined;return settled;}}});
  const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.status,'dispatched',r.content);assert.equal(data.verified,3);assert(data.released);
  assert.deepEqual(data.section.lines,games.slice(0,-1));assert.deepEqual(inputNames(f),lookupInputs);
  const reads=f.calls.filter(c=>c.name==='observe').length;baseline??=reads;
  assert.equal(reads,baseline+(partial?3:0));assert.equal(f.calls.filter(c=>c.name==='release').length,1);
  const feedback=data.receipts.slice(0,3).map(r=>r.feedback);
  assert.deepEqual(feedback.map(e=>e.frame),partial?transitions:[undefined,undefined,undefined]);
  assert(feedback.every(e=>!!e.delayed===partial && e.expect==='appeared'));
  assert.doesNotMatch(JSON.stringify(feedback),/private|虎扑|https:|basketball|scroll/);
 }
});

test('Safari arrival frames follow a new tab through redirect, outgoing document and passive focus, never replaying',async t=>{
 const frames=[handoff(redirect(),'selection_gap'),handoff(newTab(home()),'document_overlap','redirect'),
  handoff(newTab(home()),'container_focus'),newTab(home())];
 let clicked=false,reads=0;
 const f=await safari(t,{elements:results(),act(){clicked=true;return frames.shift();},change(){if(clicked){reads++;return frames.shift();}}});
 const r=await f.run(singleHop);assert(!r.isError,r.content);const data=JSON.parse(r.content);
 assert.equal(data.verified,1,r.content);assert.equal(reads,3);assert.deepEqual(inputNames(f),['hupu']);
 assert.equal(data.receipts[0].feedback.tabs.active,'none');assert.equal(data.receipts[0].feedback.frame,'container_focus');
});

test('Safari arrival frames allow consecutive handoffs but never a lone passive document as proof',async t=>{
 for(const kind of ['overlap','repeated','url-lag','passive']){
  const provisional=home();Object.assign(provisional.find(e=>e.id==='home'),{focused:true,actions:['RIGHT_CLICK']});
  const frames=kind==='passive'?[provisional,home()]:[handoff(redirect(),'document_overlap'),handoff(newTab(home()),'document_overlap','redirect'),newTab(home())];
  if(kind==='repeated')frames.unshift(handoff(redirect(),'document_overlap'));
  if(kind==='url-lag')frames.unshift(handoff(redirect(results().find(e=>e.id==='url').value),'document_overlap'));
  let clicked=false;
  const f=await safari(t,{elements:results(),act(){clicked=true;return frames.shift();},change(){if(clicked)return frames.shift();}});
  const r=await f.run(singleHop);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.verified,1,kind);assert.equal(frames.length,0,kind);assert.deepEqual(inputNames(f),['hupu']);
 }
});
test('Safari binds the destination URL before a placeholder becomes a real page, without replaying LOOKUP',async t=>{
 const task={...oneShot,route:[{...oneShot.route[0],expect:'NBA'},...oneShot.route.slice(1)]};
 const root='https://www.hupu.com',scaffold=()=>webPage(root,[{id:'shell',role:'AXGroup',actions:['RIGHT_CLICK']}],'loading');
 const overlap=body=>handoff(body,'document_overlap','loading');
 const embedded=()=>home([channel,{id:'frame',role:'AXWebArea',parent:'home'}]);
 const query=home();query.find(e=>e.id==='url').value=root+'/?ref=private#start';
 for(const [mode,frames] of [
  ['placeholder',[webPage(root,[],'loading'),home()]],
  ['overlap',[scaffold(),overlap(home()),home()]],
  ['missing',[home([]),withoutWeb(webPage(root)),home()]],
  ['root-query',[webPage(root+'?ref=private#start',[],'home'),query]],
  ['overlap-empty',[scaffold(),overlap(webPage(root,[],'home')),overlap(home()),home()]],
  ['overlap-embedded',[scaffold(),overlap(embedded()),embedded()]],
  ['overlap-chain',[scaffold(),overlap(webPage(root,[],'second')),handoff(home(),'document_overlap','second'),home()]],
  ['overlap-repeat',[scaffold(),overlap(webPage(root,[],'second')),overlap(webPage(root,[],'second')).reverse(),overlap(home()),home()]],
  ['overlap-recedes',[scaffold(),overlap(home()),scaffold(),home()]],
 ])await t.test(mode,async t=>{
  const landing=rows=>{newTab(rows);rows.find(e=>e.id==='new').value=false;return newTab(rows,'landing');};
  let clicked=false;
  const f=await safari(t,{defer:true,continuous:'target',act(rows,a){
   if(!clicked && a.element!=='hupu')return lookupStep(rows,a);
   if(!clicked){clicked=true;return landing(frames.shift());}
   assert.equal(frames.length,0,'must observe a complete page before the next input');
   return landing(a.element==='basketball'?basketball():a.element==='schedule'?table():table(11,16));
  },change(rows,n,op){if(clicked && op==='observe' && frames.length)return landing(frames.shift());}});
  const r=await f.start(task);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  const info=data.receipts[0].feedback;
  assert.equal(data.verified,3,JSON.stringify(info));assert.equal(info.delayed,true);
  assert.equal(info.frame,mode==='missing'?'document_missing':
   mode.startsWith('overlap') && mode!=='overlap-recedes'?'document_overlap':'document_shell');
  assert.equal(data.section.status,'bounded');assert.deepEqual(data.section.lines,games.slice(0,-1));
  assert.deepEqual(inputNames(f),lookupInputs);assert.equal(f.calls.filter(c=>c.name==='release').length,1);
  assert.doesNotMatch(JSON.stringify(info),/private|loading|虎扑|https:|landing/);
 });
});

test('Safari provisional arrivals preserve exact URL, original content and tab pins even across empty frames',async t=>{
 const origin='https://www.hupu.com', partial=()=>webPage(origin,[],'private');
 for(const [reason,make] of [
  ['destination_origin',()=>[partial(),webPage('https://other.invalid/')]],
  ['destination_path',()=>[partial(),webPage(origin+'/private')]],
  ['destination_query',()=>[webPage(origin+'?a=1'),webPage(origin+'/?a=2')]],
  ['destination_fragment',()=>[webPage(origin+'#private'),webPage(origin+'/#second')]],
  ['document_replaced',()=>[webPage(origin,[news(0)],'private'),withoutWeb(webPage(origin)),home()]],
  ['document_replaced',()=>[webPage(origin,[searchBox],'private'),home()]],
  ['document_reused',()=>[redirect(),newTab(webPage(origin,[news(0)],'home')),newTab(webPage(origin,[channel],'redirect'))]],
  ['ambiguous_documents',()=>[partial(),home([{...channel},{id:'private',role:'WebArea',parent:'win'},
   {id:'occupied',parent:'private',role:'StaticText',value:'unrelated'}])]],
  ['ambiguous_documents',()=>[partial(),home([{id:'private',role:'WebArea',parent:'win'},
   {id:'nested',parent:'private',role:'WebArea'}])]],
  ['document_replaced',()=>[partial(),handoff(home(),'document_overlap','private'),partial(),
   webPage(origin,[{id:'text',role:'Heading',name:'虎扑首页'}],'other')]],
  ['tab_changed',()=>[newTab(partial()),newTab(home(),'other')]],
 ]){
  const frames=make();let clicked=false;
  const f=await safari(t,{elements:results(),act(){clicked=true;return frames.shift();},
   change(){if(clicked){assert(frames.length,'must stop on the conflicting observation');return frames.shift();}}});
  const r=await f.run(singleHop);assert(!r.isError,r.content);const data=JSON.parse(r.content),info=data.receipts[0].feedback;
  assert.equal(data.verified,0,reason);assert(!data.resume);assert.equal(frames.length,0,reason);
  assert.equal(info.arrival,reason==='tab_changed'?reason:reason==='ambiguous_documents'?'invalid_frame':'destination_changed');
  if(reason!=='tab_changed')assert.equal(info.frame,reason);assert.deepEqual(inputNames(f),['hupu']);
  assert.doesNotMatch(JSON.stringify(info),/private|https:|unrelated|虎扑|a=2/);
 }
});

test('Safari arrival frames reject conflicting native, focus and document evidence immediately with private diagnostics',async t=>{
 for(const [reason,mutate] of [
  ['multiple_selections',(rows,get)=>{get('old').value=true;get('selected').value=true;}],
  ['modal',rows=>rows.push({id:'private',role:'Sheet'})],
  ['address_changed',(rows,get)=>get('url').id='private'],
  ['address_focus',(rows,get)=>get('url').focused=true],
  ['ambiguous_documents',rows=>handoff(rows,'document_overlap','unrelated')],
  ['invalid_ids',rows=>rows.push({...rows[0]})],
  ['sensitive_focus',rows=>rows.push({id:'private',role:'SecureTextField',focused:true,parent:'home'})],
  ['focus_conflict',rows=>{handoff(rows,'container_focus');rows.push({id:'private',role:'Group',parent:'win',focused:true});}],
  ['focus_conflict',(rows,get)=>{handoff(rows,'container_focus');get('scroll').actions=['CLICK'];}],
 ]){
  let sent=false,reads=0;
  const f=await safari(t,{elements:results(),act(){sent=true;const rows=handoff(home(),'selection_gap');
   mutate(rows,id=>rows.find(e=>e.id===id));return rows;
  },change(){if(sent){reads++;return home();}}});
  const r=await f.run(publicRoute);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(reads,0,reason);assert.equal(data.verified,0);assert.deepEqual(inputNames(f),['hupu']);
  const info=data.receipts[0].feedback;assert.equal(info.arrival,'invalid_frame');assert.equal(info.frame,reason);
  assert.doesNotMatch(JSON.stringify(data.receipts),/private|虎扑|https:|unrelated|scroll|selected/);
 }
});

test('Safari arrival frames pin candidates and check origins even when the tab, document or focus is incomplete',async t=>{
 for(const [mode,arrival,count] of [['host','unexpected_host',0],['blank','unexpected_host',0],['candidate','tab_changed',1],
   ['source','tab_changed',0],['previous','tab_changed',1],['location','destination_changed',1],['document','destination_changed',1]]){
  let sent=false,reads=0;
  const f=await safari(t,{elements:results(),act(){sent=true;
   const rows=handoff(mode==='candidate'?newTab(home()):home(),mode==='document'?'document_overlap':mode==='location'?'container_focus':'selection_gap');
   if(mode==='host'||mode==='blank')rows.find(e=>e.id==='url').value=mode==='host'?'https://private.invalid':'about:blank';
   if(mode==='source')rows.find(e=>e.id==='selected').id='lost';
   return rows;
  },change(){if(!sent)return;reads++;const rows=home();
   if(mode==='previous')for(const e of rows.filter(e=>e.role==='RadioButton'))e.value=!e.value;
   if(mode==='candidate')return newTab(rows,'changed');
   if(mode==='location')rows.find(e=>e.id==='url').value='https://www.hupu.com/other';
   if(mode==='document')for(const e of rows){if(e.id==='home')e.id='changed';if(e.parent==='home')e.parent='changed';}
   return rows;
  }});
  const r=await f.run(singleHop);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.receipts[0].feedback.arrival,arrival,mode);assert.equal(reads,count,mode);
  assert.equal(data.verified,0);assert.deepEqual(inputNames(f),['hupu']);
 }
});

test('Safari arrival frames share one bounded read budget, time out without proof and release on cancellation',async t=>{
 await Promise.all([...transitions,'cancel'].map(async kind=>{
  const abort=new AbortController();let sent=false,reads=0;
  const f=await safari(t,{defer:true,act(rows,a){
   const next=lookupStep(rows,a);if(a.element!=='hupu')return next;sent=true;
   return handoff(next,kind==='cancel'?'selection_gap':kind,'doc');
  },change(){if(sent){reads++;if(kind==='cancel')abort.abort();}}});
  const r=await f.start(oneShot,abort.signal);
  if(kind==='cancel'){assert(r.isError);assert.equal(reads,1);}
  else {
   assert(!r.isError,r.content);const data=JSON.parse(r.content),feedback=data.receipts[0].feedback;
   assert.equal(data.verified,0);assert.equal(data.status,'stopped');assert(data.released && !data.document && !data.resume);
   assert.equal(feedback.frame,kind);assert.equal(feedback.arrival,'timeout_'+(kind==='selection_gap'?'selection':kind));
   assert(reads>0 && reads<=5);assert.equal(feedback.input,'sent');
  }
  assert.deepEqual(inputNames(f),lookupInputs.slice(0,6));assert.equal(f.calls.filter(c=>c.name==='release').length,1);
 }));
});

// The driver can visit a focused WebArea separately from the window walk.
// Model both a detached primary document and a stray additional subtree.
function detached(rows,kind='extra') {
 if(kind==='main')delete rows.find(e=>e.role==='WebArea').parent;
 else if(kind==='ancestor'){
  markSearch(rows,'AX').find(e=>e.id==='scroll').parent='missing';
 }else rows.push({id:'floating',role:'AXWebArea',name:'private',focused:true,actions:['RIGHT_CLICK']});
 return rows;
}
test('Safari document paths recover the public search route at each hop, without extra actions or normal-path reads',async t=>{
 const request={searchHost:oneShot.searchHost,query:oneShot.query,route:[publicRoute.route[0],
  {...publicRoute.route[1],expect:'今日比赛'},{label:'今日比赛',host:'nba.hupu.com',expect:'比赛中心'}]};
 let baseline;
 for(const partial of [false,true]){
  let pending,reads=0;
  const f=await safari(t,{defer:true,continuous:'target',act(rows,a){
   assert(!pending,'input during handoff');
   const next=a.element==='basketball'?newTab(webPage('https://nba.hupu.com/',[{...menu,name:'今日比赛'}],'nba')):
    a.element==='schedule'?newTab(webPage('https://nba.hupu.com/games',[{id:'games',role:'Heading',name:'比赛中心'}],'gamesPage')):lookupStep(rows,a);
   if(!partial || a.action!=='CLICK')return next;
   pending=structuredClone(next);
   return detached(next,{hupu:'extra',basketball:'main',schedule:'ancestor'}[a.element]);
  },change(rows,n,op){if(op==='observe'){reads++;const next=pending;pending=undefined;return next;}}});
  const r=await f.start(request);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.status,'dispatched',r.content);assert.equal(data.verified,3);assert(data.released);
  assert.deepEqual(data.document.lines,['比赛中心']);assert.deepEqual(inputNames(f),lookupInputs.slice(0,-1));
  baseline??=reads;assert.equal(reads,baseline+(partial?3:0));
  assert.deepEqual(data.receipts.map(r=>r.feedback.frame),partial?
   ['document_parent_missing','document_parent_missing','document_ancestor_missing']:[undefined,undefined,undefined]);
  assert.doesNotMatch(JSON.stringify(data.receipts),/private|floating|虎扑|https:|gamesPage/);
 }
});

test('Safari document paths distinguish post-Enter passive gaps from cycles before any further input',async t=>{
 for(const stage of [3,5])for(const mode of ['passive','overlap','cycle',...(stage===3?['editor']:[])]){
  const cycle=mode==='cycle';let pending,steps=0,reads=0;
  const f=await safari(t,{defer:true,act(rows,a){
   const next=lookupStep(rows,a);if(++steps!==stage)return next;
   pending=structuredClone(next);
   if(cycle)next.find(e=>e.id==='doc').parent='doc';
   if(mode==='passive'){next.find(e=>e.id==='box').focused=false;detached(next,'ancestor');}
   if(mode==='editor')detached(next,'main');
   if(mode==='overlap'){
    if(stage===5)for(const e of next){if(e.id==='doc')e.id='fresh';if(e.parent==='doc')e.parent='fresh';}
    handoff(next,'document_overlap',stage===3?'web':'doc');
    pending=structuredClone(next.slice(0,-1));
   }
   return next;
  },change(){if(pending){reads++;const next=pending;pending=undefined;return next;}}});
  const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  const info=data.stages[stage===3?0:1].receipts.at(-1).feedback;
  assert.equal(data.status,cycle?'stopped':'dispatched',r.content);assert(data.released);
  assert.equal(reads,cycle?0:1);assert.deepEqual(inputNames(f),cycle?lookupInputs.slice(0,stage):lookupInputs);
  if(cycle)assert.equal(info.frame,'document_cycle');else assert(info.delayed);
 }
});

test('Safari document paths never let a gap hide a structural conflict, a wrong host or an unsafe focus',async t=>{
 for(const [issue,mutate] of [
  ['document_cycle',(rows,get)=>get('home').parent='welcome'],
  ['document_depth',(rows,get)=>{let parent=get('home');for(let i=0;i<65;i++){
   parent.parent='deep'+i;parent={id:parent.parent,parent:'win',role:'Group'};rows.push(parent);
  }}],
  ['document_toolbar',(rows,get)=>get('home').parent='toolbar'],
  ['document_tab_strip',(rows,get)=>get('home').parent='strip'],
  ['ambiguous_documents',rows=>handoff(rows,'document_overlap','unknown')],
  ['modal',rows=>rows.push({id:'prompt',role:'Sheet'})],
  ['focus_conflict',(rows,get)=>get('floating').actions=['CLICK']],
  ['sensitive_focus',(rows,get)=>get('floating').name='Password'],
  ['unexpected_host',(rows,get)=>get('url').value='https://private.invalid/'],
  ['tab_changed',(rows,get)=>{get('selected').value=false;get('old').value=true;}],
 ]){
  let clicked=false,reads=0;
  const f=await safari(t,{elements:results(),act(){clicked=true;const rows=detached(home()).reverse();
   mutate(rows,id=>rows.find(e=>e.id===id));return rows;
  },change(){if(clicked){reads++;return home();}}});
  const r=await f.run(singleHop);assert(!r.isError,r.content);const data=JSON.parse(r.content),info=data.receipts[0].feedback;
  assert.equal(info.arrival==='invalid_frame'?info.frame:info.arrival,issue);assert.equal(reads,0,issue);
  assert.equal(data.verified,0);assert.deepEqual(inputNames(f),['hupu']);assert.doesNotMatch(JSON.stringify(info),/private|floating|https:|deep\d/);
 }
});

test('Safari document paths keep target pins across gaps and reject recovered redirect evidence',async t=>{
 for(const mode of ['recover','document','address','stale','persistent']){
  const unmarked=()=>home().filter(e=>e.id!=='welcome');
  const frames=mode==='stale'?[detached(redirect(),'main'),newTab(webPage('https://www.hupu.com/',[{id:'title',role:'Heading',name:'虎扑首页'}],'redirect'))]:
   mode==='persistent'?[detached(home())]:[unmarked(),detached(home(),'main'),home()];
  if(mode==='address')frames[1].find(e=>e.id==='url').value='https://www.hupu.com/other';
  if(mode==='document')for(const e of frames[2]){if(e.id==='home')e.id='changed';if(e.parent==='home')e.parent='changed';}
  let clicked=false,reads=0;
  const f=await safari(t,{elements:results(),act(){clicked=true;return frames.shift();},change(){if(clicked){reads++;return frames.shift();}}});
  const r=await f.run(singleHop);assert(!r.isError,r.content);const data=JSON.parse(r.content),info=data.receipts[0].feedback;
  assert.equal(data.verified,Number(mode==='recover'),mode);assert(!data.resume);assert.deepEqual(inputNames(f),['hupu']);
  if(mode==='persistent'||mode==='stale'){
   assert(reads>0 && reads<=5);assert.equal(info.arrival,mode==='persistent'?'timeout_document_parent_missing':'timeout_document');
  }else{
   assert.equal(reads,mode==='address'?1:2);assert.equal(info.arrival,mode==='recover'?undefined:'destination_changed');
  }
 }
});

// Reproduce a crowded Safari strip without retaining any actual tab titles or IDs.
function crowded(rows,active='source',background='intact') {
 const strip=rows.find(e=>e.id==='strip');
 const tabs=Array.from({length:41},(_,i)=>({id:`bg-${i}`,role:'RadioButton',parent:strip.id,name:'private tab',value:false}));
 const added=active!=='source';
 if(background==='missing')tabs.shift();
 if(background==='recreated')tabs[0].id='remounted';
 if(background==='reordered')tabs.reverse();
 tabs.push({id:'source',role:'RadioButton',parent:strip.id,value:active!=='new'});
 if(added)tabs.push({id:'candidate',role:'RadioButton',parent:strip.id,value:active==='new'});
 strip.name=`标签页栏，${added?43:42}个标签页`;
 return [...rows.filter(e=>e.parent!==strip.id),...tabs];
}

// Model the entire chain, not just a successful MOD+T followed by delayed links.
// Only a subsequent observe can expose the next frame; inputs cannot repair it.
const lookupInputs=['MOD+T','url','ENTER','box','ENTER','hupu','basketball','schedule','DOWN'];
const inputNames=f=>f.actions().map(a=>a.element??a.key??a.hotkey??a.direction);
// Safari can report all three marks on one search field. Preserve the
// original hierarchy, without replaying a user's window or browser history.
function markSearch(rows,ax='') {
 const web=rows.find(e=>e.role==='WebArea');
 rows.push({id:'scroll',parent:web.parent,role:ax+'ScrollArea',actions:['RIGHT_CLICK'],focused:true});
 Object.assign(web,{parent:'scroll',role:ax+'WebArea',actions:['RIGHT_CLICK'],focused:true});
 return rows;
}
const searchPage=()=>webPage('https://www.baidu.com',[searchBox,searchButton,news(0)]);

test('Safari focus chain accepts the same editor in PLAN and a standalone edit across unrelated refreshes',async t=>{
 for(const plan of [true,false]){
  const f=await safari(t,{elements:markSearch(searchPage()).reverse(),change(rows,n){
   if(n>1)rows.find(e=>e.id==='news').value=String(n);
  },act(rows,a){if(a.key)return searchResult();rows.find(e=>e.id==='box').value=a.value;}});
  const r=await f.run(plan?{action:'PLAN',steps:searchPlan}:searchPlan[0]);assert(!r.isError,r.content);
  const data=JSON.parse(r.content);assert.equal(data.status,plan?'dispatched':'done',r.content);
  assert.deepEqual(inputNames(f),plan?['box','ENTER']:['box']);
  if(plan)assert.equal(data.receipts[1].feedback.expect,'appeared');
  else assert.equal(data.feedback.check,undefined);
 }
});

test('Safari focus chain handles changing ancestor marks throughout a single lookup without extra calls',async t=>{
 let baseline;
 for(const chain of [false,true]){
  const f=await safari(t,{defer:true,act(rows,a){
   const next=lookupStep(rows,a);
   if(chain && a.key && next.some(e=>e.id==='submit'))markSearch(next,'AX');
   return next;
  },change(rows,n,op){
   const scroll=rows.find(e=>e.id==='scroll');if(scroll && op==='observe')scroll.focused=!scroll.focused;
  }});
  const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.status,'dispatched',r.content);assert.equal(data.verified,3);assert(data.released);
  assert.deepEqual(data.section.lines,games.slice(0,-1));assert.deepEqual(inputNames(f),lookupInputs);
  const calls=f.calls.map(c=>c.name);baseline??=calls;assert.deepEqual(calls,baseline);
 }
});

test('Safari focus chain distinguishes syntax, absent focus and competing or unverifiable focus before input',async t=>{
 for(const mode of ['syntax','blur','button','address','sibling','active-parent','nested','orphan','cycle','duplicate','no-editor']){
  const rows=searchPage(), get=id=>rows.find(e=>e.id===id);
  if(mode==='blur')get('box').focused=false;
  if(mode==='button')get('submit').name='Other';
  if(mode==='address')get('url').focused=true;
  if(mode==='sibling')rows.push({...get('box'),id:'other'});
  if(mode==='active-parent'){markSearch(rows);get('scroll').actions=['CLICK'];}
  if(mode==='nested'){markSearch(rows);rows.push({id:'inner',role:'WebArea',parent:'web'});get('box').parent='inner';}
  if(mode==='orphan'){markSearch(rows);get('scroll').parent='missing';}
  if(mode==='cycle'){markSearch(rows);get('scroll').parent='web';}
  if(mode==='duplicate'){markSearch(rows);rows.push({...get('scroll')});}
  if(mode==='no-editor'){markSearch(rows);get('box').focused=false;}
  const f=await safari(t,{elements:rows});
  const steps=mode==='syntax'?[searchPlan[0],{action:'PRESS_KEY',key:'ENTER'}]:searchPlan;
  const r=await f.run({action:'PLAN',steps});assert(r.isError,mode);
  assert.match(r.content,({syntax:/Invalid PLAN.*expect/,blur:/focus_changed/,button:/search_unverified/})[mode]??/focus_conflict/,mode);
  assert.match(r.content,/No input sent/);assert.deepEqual(f.actions(),[]);
 }
});

test('Safari focus chain stops at a real conflict during edit or submission and rejects split input on unchanged snapshots',async t=>{
 for(const at of ['preflight','echo','enter','address']){
  let step=0;
  const f=await safari(t,{elements:searchPage(),act(rows,a){
   step++;if(a.value)rows.find(e=>e.id==='box').value=a.value;
   if(at==='address'||at==='echo')rows.find(e=>e.id==='url').focused=true;
  },change(rows,n,op){
   if(op==='observe' && ((at==='preflight' && n===2)||(at==='enter' && step===1)))rows.find(e=>e.id==='url').focused=true;
  }});
  const steps=at==='address'?[{action:'HOTKEY',hotkey:'MOD+L'},...typeAndEnter]:searchPlan;
  const r=await f.run({action:'PLAN',steps});assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.status,'stopped');const last=data.receipts.at(-1).feedback;
  assert.equal(at==='address'?data.reason:last.arrival,'focus_conflict',at);
  assert.equal(last.input,at==='preflight'||at==='enter'?'not_sent':'sent');
  for(const input of typeAndEnter){
   const split=await f.run({snapshot:data.fresh.snapshot,...input});assert(split.isError,at);assert.match(split.content,/focus_conflict/);
  }
  assert.deepEqual(inputNames(f),at==='preflight'?[]:at==='address'?['MOD+L']:['box']);
 }
});

test('Safari focus chain routing hint is limited to available Safari windows and does not start a task',async t=>{
 const f=await safari(t,{defer:true}), start=f.calls.length;
 const answer=await f.invoke('windows',{bundleId:'com.apple.Safari'});
 assert(!answer.isError,answer.content);const data=JSON.parse(answer.content);
 assert.equal(data.windows[0].window_id,100);assert.match(data.lookupHint,/public read-only.*lookup:.*desktop_start/);
 assert.deepEqual(f.calls.slice(start).map(c=>c.name),['apps','windows']);
 const {service}=fixture(t);const {tools}=pluginContext(service);
 const other=await tools.get('desktop_windows').execute({bundleId:'com.test.App'});
 assert(!other.isError,other.content);assert.equal(JSON.parse(other.content).lookupHint,undefined);
});

// Crowded native strips may replace several background controls while the
// insertion itself is taking place. Model the 44→45, +3/-2 receipt without
// making an existing selected ID, title, count or index an input target.
function busyStrip(rows,mode='new') {
 const all=crowded(rows,mode==='base'?'source':'new');
 const get=id=>all.find(e=>e.id===id);
 all.splice(all.indexOf(get('bg-0')),0,...['a','b'].map(id=>({...get('bg-0'),id})));
 get('strip').name=`标签页栏，${mode==='base'?44:45}个标签页`;
 if(mode!=='base' && mode!=='restored'){
  get('bg-5').id='mount-1';get('bg-19').id='mount-2';
  if(mode==='stale'){get('candidate').value=false;get('bg-3').value=true;}
 }
 return all;
}

test('Safari busy strip verifies the new selection independently of multiple remounted backgrounds',async t=>{
 for(const mode of ['new','stale','restored','count-first','click']){
  let reads=0,checking=false,pending;
  const f=await safari(t,{defer:mode!=='click',elements:busyStrip(mode==='click'?results():webPage(),'base'),act(rows,a){
   checking=a.hotkey==='MOD+T' || mode==='click';
   if(!checking)return busyStrip(lookupStep(rows,a),mode==='restored'?'restored':'new');
   const next=busyStrip(mode==='click'?home():lookupStep(rows,a),mode==='stale'||mode==='restored'?'stale':'new');
   if(mode==='count-first'){pending=next.pop();next.at(-1).value=true;}
   return next;
  },change(rows){if(checking){reads++;
   if(pending){rows.at(-1).value=false;rows.push(pending);pending=undefined;}
   if(mode==='restored' && reads===1){rows.find(e=>e.id==='mount-1').id='bg-5';rows.find(e=>e.id==='mount-2').id='bg-19';}
   rows.find(e=>e.id==='candidate').value=true;rows.find(e=>e.id==='bg-3').value=false;
  }}});
  const r=mode==='click'?await f.run({...publicRoute,route:publicRoute.route.slice(0,1)}):await f.start(oneShot);
  assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.status,'dispatched',mode);assert.equal(data.verified,mode==='click'?1:3);
  if(mode==='click')assert.equal(reads,1);
  else {
   assert(data.released);assert.deepEqual(inputNames(f),lookupInputs);assert.deepEqual(data.section.lines,games.slice(0,-1));
   const result=data.stages[0].receipts[0].feedback;assert(result.delayed,mode);
   assert.equal(result.tabs.before,44);assert.equal(result.tabs.after,45);
   assert.doesNotMatch(JSON.stringify(result),/mount-|bg-|private|虎扑|https:/);
  }
 }
});

test('Safari busy strip never upgrades a known or moving background into the new input target',async t=>{
 for(const mode of ['persistent','switch','reorder','promote','newer','count','draft','changed','source','lost','focus','active-click','preflight']){
  let sent=false,reads=0;
  const f=await safari(t,{defer:mode!=='active-click',elements:busyStrip(mode==='active-click'?results():webPage(),'base'),act(rows,a){
   sent=true;const next=busyStrip(mode==='active-click'?home():lookupStep(rows,a),mode==='preflight'?'new':'stale');
   const get=id=>next.find(e=>e.id===id);
   if(mode==='count')get('strip').name='标签页栏，46个标签页';
   if(mode==='lost')get('source').id='other';
   if(mode==='changed')get('mount-2').name='unrelated';
   if(mode==='reorder'){const a=get('bg-8'),b=get('bg-7');[a.id,b.id]=[b.id,a.id];}
   if(mode==='draft')get('url').value='unrelated';
   if(mode==='focus'){get('url').focused=false;get('web').focused=true;}
   return next;
  },change(rows){if(sent){
   reads++;const get=id=>rows.find(e=>e.id===id);
   if(mode==='persistent'||(mode==='preflight' && reads===1))return;
   get('bg-3').value=false;get('candidate').value=true;
   if(mode==='source'||mode==='preflight'||mode==='switch'){
    get('candidate').value=false;get(mode==='source'?'source':'bg-7').value=true;
   }
   if(mode==='newer')get('candidate').id='different';
   if(mode==='promote'){const a=get('candidate'),b=get('mount-1');[a.id,b.id]=[b.id,a.id];}
   if(mode==='changed')get('mount-2').name='private tab';
  }}});
  const r=mode==='active-click'?await f.run({...publicRoute,route:publicRoute.route.slice(0,1)}):await f.start(oneShot);
  assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.status,'stopped',mode);assert.equal(data.verified,0,mode);
  assert.deepEqual(inputNames(f),[mode==='active-click'?'hupu':'MOD+T'],mode);
  if(mode==='persistent')assert(reads>0 && reads<=5);
  if(mode==='preflight')assert.equal(data.stages[0].receipts.at(-1).feedback.input,'not_sent');
  if(mode==='active-click')assert.equal(reads,0);
 }
});

test('Safari target checks finish the same lookup across refreshes without extra input or observation',async t=>{
 let baseline;const failures=[];
 for(const mode of ['stable','write','echo','enter','shortcut','result','table','all']){
  let step=0;
  const f=await safari(t,{defer:true,act(rows,a){
   const next=lookupStep(rows,a);step++;
   if(step===4 && ['echo','all'].includes(mode)){
    next.find(e=>e.id==='doc').name='Home';next.find(e=>e.id==='box').actions=['SET_VALUE'];
   }
   return next;
  },change(rows,n,op){
   if(n===1 || op!=='observe')return;
   const get=id=>rows.find(e=>e.id===id);
   if(!['all',({0:'shortcut',3:'write',4:'enter',5:'result',8:'table',9:'table'})[step]].includes(mode))return;
   get('old').name='news '+n;
   if(step===3 || step===4){
    get('doc').name='Search '+n;get('new').name='Home '+n;get('url').value='https://www.baidu.com/';
    if(step===3)get('box').value='';
    get('box').actions=get('box').actions.toReversed();get('box').enabled=true;
    rows[rows.indexOf(get('submit'))]=Object.fromEntries(Object.entries(get('submit')).reverse());
   }
   if(step===5)get('win').name='Search results';
   if(step>=8)get('scores').name='Scores '+n;
  }});
  const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);assert(data.released);
  if(data.status!=='dispatched'){failures.push([mode,step,data.stages.at(-1).receipts.at(-1).feedback.arrival]);continue;}
  assert.equal(data.verified,3);assert.equal(data.section.status,'bounded');assert.deepEqual(data.section.lines,games.slice(0,-1));
  assert.deepEqual(inputNames(f),lookupInputs);const reads=f.calls.filter(c=>c.name==='observe').length;
  baseline??=reads;assert.equal(reads,baseline,mode);assert(!f.calls.some(c=>c.name==='screenshot'));
 }
 assert.deepEqual(failures,[]);
});

test('Safari target checks give only missing search focus one read, rejecting a real change before writing or submitting',async t=>{
 for(const at of [3,4])for(const mode of ['returns','absent','manual','switched','action','page','focus','lost-submit','ambiguous','cancel']){
  const abort=new AbortController();let step=0,reads=0;
  const f=await safari(t,{defer:true,act(rows,a){step++;return lookupStep(rows,a);},change(rows,n,op){
   if(step!==at || op!=='observe')return;
   const get=id=>rows.find(e=>e.id===id);reads++;
   if(mode==='returns'||mode==='absent'||mode==='cancel')get('box').focused=mode==='returns' && reads===2;
   if(mode==='cancel')abort.abort();
   if(mode==='manual')get('box').value='private draft';
   if(mode==='switched'){get('new').value=false;get('old').value=true;}
   if(mode==='action')get('box').actions=['CLICK'];
   if(mode==='page')get('url').value='https://www.baidu.com/?private';
   if(mode==='focus'){get('box').focused=false;get('submit').focused=true;}
   if(mode==='lost-submit'){get('box').focused=false;get('submit').id='private';}
   if(mode==='ambiguous')rows.push({...get('submit'),id:'duplicate'});
  }});
  const r=await f.start(oneShot,abort.signal);assert.equal((await f.service.status()).busy,false);
  assert.deepEqual(inputNames(f),mode==='returns'?lookupInputs:lookupInputs.slice(0,at),mode);
  if(mode==='cancel'){assert(r.isError);continue;}
  assert(!r.isError,r.content);const data=JSON.parse(r.content);assert(data.released);
  const feedback=data.stages[1].receipts[at-3].feedback;
  assert.equal(reads,['returns','absent'].includes(mode)?2:1,mode);
  if(mode==='returns'){assert(feedback.delayed);assert.equal(data.verified,3);continue;}
  assert.equal(data.reason,at===3?'Search edit not sent':'Search submission not sent');
  assert.equal(feedback.input,'not_sent');assert.equal(feedback.phase,at===3?'form_edit':'search_result');
  assert.equal(feedback.arrival,({absent:'timeout_form_focus',focus:'focus_changed',manual:'target_changed',action:'target_changed',
   'lost-submit':'submit_changed',ambiguous:'submit_changed'})[mode]??'page_changed',mode);
  assert.doesNotMatch(JSON.stringify(feedback),/private|虎扑|https?:/);
 }
});

test('Safari target checks never credit a feed refresh as a standalone edit echo',async t=>{
 const f=await safari(t,{elements:webPage('https://www.baidu.com',[searchBox,searchButton,news(0)]),act(rows){rows.at(-1).value='Changed score';}});
 const r=await f.run(searchPlan[0]);assert(!r.isError,r.content);const data=JSON.parse(r.content);
 assert.equal(data.feedback.input,'sent');assert.equal(data.feedback.ax,'changed');assert.match(data.feedback.check,/unverified/i);
 const again=await f.run({...searchPlan[0],snapshot:data.fresh.snapshot});assert(again.isError);assert.match(again.content,/unverified/i);
 assert.deepEqual(inputNames(f),['box']);
});

test('Safari target checks keep the search action through focus even when the editor drops CLICK',async t=>{
 for(const mode of ['same','send','moved','replacement']){
  const box={...searchBox,role:'SearchField',name:'Search',focused:false};
  const f=await safari(t,{elements:webPage('https://www.baidu.com',[box,searchButton,news(0)]),act(rows,a){
   const get=id=>rows.find(e=>e.id===id);
   if(a.key)return results();
   if(a.action==='CLICK'){
    Object.assign(get('box'),{focused:true,actions:['SET_VALUE']});
    if(mode==='send')get('submit').name='发送';
    if(mode==='moved')get('box').parent='win';
    if(mode==='replacement')get('submit').id='replacement';
   }else get('box').value=a.value;
  }});
  const r=await f.run({action:'PLAN',steps:[{action:'CLICK',element:'box'},...searchPlan]});assert(!r.isError,r.content);
  assert.equal(JSON.parse(r.content).status,mode==='same'?'dispatched':'stopped',mode);
  assert.deepEqual(inputNames(f),mode==='same'?['box','box','ENTER']:['box'],mode);
 }
});

test('Safari FIND ignores inactive tab titles for local and assisted selection',async t=>{
 const rows=basketball();rows.find(e=>e.id==='old').name='BACKGROUND';
 rows.push({id:'hidden',name:'BACKGROUND',role:'Button',parent:'old',actions:['CLICK']});
 let labels;const f=await safari(t,{elements:rows,planner:()=>async(context,_s,delta)=>{labels=JSON.parse(context).labels;delta('STOP');}});
 const r=await f.run({action:'FIND',query:'BACKGROUND'});assert(!r.isError,r.content);
 assert(!JSON.parse(r.content).id);assert(labels?.length);assert(!labels.includes('BACKGROUND'));
});
test('Safari target checks scope FIND and planned scrolling to a single live document',async t=>{
 for(const mode of ['feed','page','moved','ambiguous']){
  const f=await safari(t,{elements:basketball(),change(rows,n){if(n!==2)return;
   rows.at(-1).value='Another score';
   if(mode==='page')rows.find(e=>e.id==='url').value+='?other';
   if(mode==='moved')rows.find(e=>e.id==='schedule').parent='win';
   if(mode==='ambiguous')rows.push({...menu,id:'duplicate',parent:'basketballPage'});
  }});
  const r=await f.run({action:'FIND',query:menu.name});assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.id,mode==='feed'?'schedule':undefined);assert.equal(f.actions().length,0);
 }
 for(const redirect of [false,true]){
  let n=0;const f=await safari(t,{elements:basketball(),change(rows){rows.at(-1).value='Score '+ ++n;},
   act(rows){rows.at(-1).value='Moved '+n;if(redirect)rows.find(e=>e.id==='url').value+='/other';}});
  const r=await f.run({action:'PLAN',steps:Array(2).fill({action:'SCROLL',direction:'DOWN'})});assert(!r.isError,r.content);
  assert.equal(JSON.parse(r.content).status,redirect?'stopped':'dispatched');assert.equal(f.actions().length,redirect?1:2);
 }
});

test('Safari address preflight ignores unrelated refreshes without extra reads or dispatches',async t=>{
 const failures=[];let baseline;
 for(const mode of ['stable','before-write','before-enter','start-page','crowded']){
  let step=0;
  const busy=mode==='crowded';
  const f=await safari(t,{defer:true,elements:busy?busyStrip(webPage(),'base'):webPage(),act(rows,a){
   step++;const next=lookupStep(rows,a);return busy?busyStrip(next):next;
  },change(rows,n,op){
   if(op!=='observe'||step<1||step>2)return;
   if(mode===(step===1?'before-write':'before-enter'))rows.find(e=>e.id==='old').name='background update';
   if(busy)rows.find(e=>e.id==='mount-1').name='background '+n;
   if(mode==='start-page'){
    rows.find(e=>e.id==='win').name='Start Page '+n;
    rows.push({id:'feed'+n,role:'StaticText',parent:'web',value:'Start Page'});
    if(step===1)delete rows.find(e=>e.id==='url').value;
   }
  }});
  const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);assert(data.released);
  if(data.status!=='dispatched'){failures.push([mode,step,data.stages[0].receipts.at(-1).feedback.arrival]);continue;}
  assert.deepEqual(inputNames(f),lookupInputs);assert.deepEqual(data.section.lines,games.slice(0,-1));
  assert.equal(data.verified,3);const reads=f.calls.filter(c=>c.name==='observe').length;
  baseline??=reads;assert.equal(reads,baseline+Number(busy),mode); // busy strip requires a second opening frame
 }
 assert.deepEqual(failures,[]);
});

test('Safari reordering nested documents never releases an uncertain Enter or proves a new destination',async t=>{
 const f=await safari(t,{elements:webPage(),act(rows){rows.unshift({id:'inner',role:'WebArea',parent:'web'});return rows;}});
 const first=await f.run({action:'PRESS_KEY',key:'ENTER',expect:'not present'});
 const second=await f.run({snapshot:JSON.parse(first.content).fresh.snapshot,action:'PRESS_KEY',key:'ENTER'});
 assert(second.isError);assert.deepEqual(inputNames(f),['ENTER']);
 const g=await safari(t,{elements:[...results(),{id:'home',role:'WebArea',parent:'results'}],
  change(rows,n){if(n===2)return results();},act(){return home();}});
 const r=await g.run(singleHop);assert(!r.isError,r.content);assert.equal(JSON.parse(r.content).verified,0);
});
test('Safari address preflight binds document evidence and duplicate protection to the last observation before Enter',async t=>{
 for(const mode of ['lookup','MOD+T','MOD+L']){
  let step=0,observed=false;
  const f=await safari(t,{defer:mode==='lookup',act(rows,a){
   step++;
   if(a.hotkey==='MOD+L'){rows.find(e=>e.id==='url').focused=true;return rows;}
   if(a.key && mode!=='lookup')return rows; // no reaction to Enter
   return lookupStep(rows,a);
  },change(rows){
   if(step===2)rows.find(e=>e.id==='web').id='doc'; // attached during approval
   if(step===3 && mode==='lookup'){
    observed=true;for(const e of rows){if(e.id==='doc')e.id='home';if(e.parent==='doc')e.parent='home';}
   }
  }});
  if(mode==='lookup'){
   const r=await f.start(oneShot);assert(!r.isError,r.content);assert(observed);
   const data=JSON.parse(r.content);assert.equal(data.verified,3);assert(data.stages[0].receipts[2].feedback.delayed);
   assert.deepEqual(inputNames(f),lookupInputs);continue;
  }
  const r=await f.run({action:'PLAN',steps:[{action:'HOTKEY',hotkey:mode},...typeAndEnter]});
  assert(!r.isError,r.content);const data=JSON.parse(r.content);assert.equal(data.status,'stopped');
  assert.equal(data.receipts[2].feedback.input,'sent');assert.equal(data.receipts[2].feedback.ax,'unchanged');
  const again=await f.run({snapshot:data.fresh.snapshot,action:'PRESS_KEY',key:'ENTER'});
  assert(again.isError,mode);assert.match(again.content,/unverified/i);assert.deepEqual(inputNames(f),[mode,'url','ENTER']);
 }
});

test('Safari address preflight gives an absent focus one read, never waits through a conflict or replays input',async t=>{
 for(const at of [1,2])for(const mode of ['returns','absent','other','manual','switched','modal','toolbar','duplicate','cancel']){
  const cancel=new AbortController();let step=0,reads=0;
  const f=await safari(t,{defer:true,act(rows,a){step++;return lookupStep(rows,a);},change(rows,n,op){
   if(step!==at || op!=='observe')return;
   const get=id=>rows.find(e=>e.id===id);reads++;
   if(mode==='cancel')cancel.abort();
   if(['returns','absent','cancel'].includes(mode))get('url').focused=mode==='returns' && reads===2;
   if(mode==='other'){get('url').focused=false;get('web').focused=true;}
   if(mode==='manual')get('url').value='private draft';
   if(mode==='switched'){get('new').value=false;get('old').value=true;}
   if(mode==='modal')rows.push({id:'dialog',role:'Sheet'});
   if(mode==='toolbar'){get('toolbar').id='replacement';get('bar').parent='replacement';}
   if(mode==='duplicate')rows.push({...get('url'),id:'other',focused:false});
  }});
  const r=await f.start(oneShot,cancel.signal);assert.equal((await f.service.status()).busy,false);
  assert.deepEqual(inputNames(f),mode==='returns'?lookupInputs:lookupInputs.slice(0,at),mode);
  if(mode==='cancel'){assert(r.isError);continue;}
  assert(!r.isError,r.content);const data=JSON.parse(r.content);assert(data.released);
  const feedback=data.stages[0].receipts[at].feedback;
  assert.equal(reads,['returns','absent'].includes(mode)?2:1,mode);
  if(mode==='returns'){assert(feedback.delayed);assert.equal(data.verified,3);continue;}
  assert.equal(feedback.input,'not_sent',mode);assert.equal(data.status,'stopped');
  assert.doesNotMatch(JSON.stringify(feedback),/private|https?:|replacement/);
 }
});

test('Safari LOOKUP waits for separate new-tab, focus, edit, landing and search frames without resending',async t=>{
 const failures=[];
 for(const mode of ['count','selection','focus','background','remount','echoes','combined']){
  let pending=[],observed=0;
  const source=crowded(webPage());
  const make=(rows,active='new')=>crowded(rows,active,mode==='background'?'missing':mode==='remount'?'recreated':'intact');
  const f=await safari(t,{elements:source,defer:true,continuous:'target',act(rows,a){
   assert.equal(pending.length,0,mode);
   const next=make(lookupStep(structuredClone(rows),a));
   if(a.hotkey){
    const opening=crowded(webPage(),'opening');
    if(mode==='count')opening.pop();
    if(['count','selection','combined'].includes(mode))pending.push(opening);
    if(['focus','combined'].includes(mode)){
     const blur=structuredClone(next);blur.find(e=>e.id==='url').focused=false;pending.push(blur);
    }
   }else if(mode==='combined'||mode==='echoes'){
    if(a.action==='SET_VALUE'||a.key==='ENTER')pending.push(structuredClone(rows));
    if(a.element==='hupu')pending.push(make(withoutWeb(webPage('https://www.baidu.com/link?url=opaque'))));
    if(a.action==='SCROLL')pending.push(structuredClone(rows));
   }
   pending.push(next);return pending.shift();
  },change(rows,n,op){if(op==='observe' && pending.length){observed++;return pending.shift();}}});
  const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert(data.released);assert.equal((await f.service.status()).busy,false);
  if(data.status!=='dispatched'){failures.push([mode,data.reason,inputNames(f).length]);continue;}
  assert.equal(data.verified,3);assert.equal(data.section.status,'bounded');assert.deepEqual(data.section.lines,games.slice(0,-1));
  assert.deepEqual(inputNames(f),lookupInputs);assert(observed>0 || ['background','remount'].includes(mode));
  if(mode==='combined')assert(data.stages.every(stage=>stage.receipts.every(r=>r.feedback.delayed)));
  if(['background','remount'].includes(mode))assert(data.stages[0].receipts[0].feedback.delayed);
 }
 assert.deepEqual(failures,[]);
});

test('Safari LOOKUP never writes through a missing source, restored old tab or ambiguous native field',async t=>{
 const failures=[];
 for(const mode of ['hidden-old','two-new','lost-source','address','modal','focused-other','duplicate','draft','replacement','switch-back','toolbar','abort']){
  let pending;const cancel=new AbortController();
  const f=await safari(t,{defer:true,elements:crowded(webPage(),'source',mode==='hidden-old'?'missing':'intact'),act(rows,a){
   if(!a.hotkey)return rows;
   const first=crowded(lookupStep(rows,a),'new'),get=id=>first.find(e=>e.id===id);
   pending=structuredClone(first);
   if(mode==='hidden-old'){first.pop();get('bg-0').value=true;get('strip').name='标签页栏，42个标签页';}
   if(mode==='two-new')first.push({id:'extra',role:'RadioButton',parent:'strip',value:false});
   if(mode==='lost-source')get('source').id='lost';
   if(mode==='address')get('url').id='other';
   if(mode==='modal')first.push({id:'sheet',role:'Sheet'});
   if(mode==='focused-other'){get('url').focused=false;get('web').focused=true;}
   if(mode==='duplicate')first.push({...get('url'),id:'duplicate',focused:false});
   if(mode==='draft')get('url').value='private draft';
   if(mode==='toolbar'){get('toolbar').id='another';get('bar').parent='another';}
   if(['replacement','switch-back','abort'].includes(mode)){
    get('url').focused=false;
    if(mode==='replacement')pending.at(-1).id='different';
    if(mode==='switch-back'){pending.at(-1).value=false;pending.at(-2).value=true;}
   }
   return first;
  },change(){if(pending){if(mode==='abort')cancel.abort();const r=pending;pending=undefined;return r;}}});
  const r=await f.start(oneShot,cancel.signal);
  if(inputNames(f).length!==1){failures.push([mode,inputNames(f)]);continue;}
  if(mode==='abort'){if(!r.isError)failures.push([mode,'abort not observed']);continue;}
  assert(!r.isError,r.content);const data=JSON.parse(r.content);assert(data.released);assert.equal(data.status,'stopped');
  const feedback=data.stages[0].receipts[0].feedback;
  if(!feedback.arrival||feedback.phase!=='new_tab')failures.push([mode,'missing diagnostic']);
  assert.doesNotMatch(JSON.stringify(feedback),/private|candidate|duplicate-id|虎扑|https?:|bg-\d/);
 }
 assert.deepEqual(failures,[]);
});

test('Safari LOOKUP treats identity conflicts during edits and document gaps as terminal, even before a valid frame',async t=>{
 const failures=[];
 for(const [mode,count] of Object.entries({address:2,landing:3,filled:3,gapDraft:3,query:4,results:5,switched:5})){
  let pending,step=0;
  const f=await safari(t,{defer:true,act(rows,a){const next=lookupStep(rows,a);if(++step!==count)return next;
   pending=structuredClone(next);
   if(mode==='address'||mode==='query')next.find(e=>e.id===a.element).value='private change';
   if(mode==='filled'||mode==='gapDraft')next.find(e=>e.id==='box').value='private draft';
   if(mode==='gapDraft')next.push({id:'orphan',role:'WebArea'});
   if(mode==='switched')next.find(e=>e.id==='new').id='other';
   if(['landing','results'].includes(mode)){
    next.find(e=>e.id==='url').value='https://private.invalid/';return withoutWeb(next);
   }
   return next;
  },change(){if(pending){const r=pending;pending=undefined;return r;}}});
  const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  if(!data.released || data.status!=='stopped' || step!==count || !pending)failures.push([mode,step]);
  else {const feedback=data.stages.at(-1).receipts.at(-1).feedback;
   if(!feedback.arrival||!feedback.phase)failures.push([mode,'missing diagnostic']);
   assert.doesNotMatch(JSON.stringify(feedback),/private|虎扑|https?:/);
  }
 }
 assert.deepEqual(failures,[]);
});

test('Safari LOOKUP proves a new home document, keeps the tab pinned and tolerates background title churn',async t=>{
 const failures=[];
 for(const mode of ['old-document','late-document','count-rollback','second-tab','echo-title','form-title','unfocused','competing']){
  let step=0,late,reads=0;
  const f=await safari(t,{defer:true,elements:crowded(webPage()),act(rows,a){
   const next=crowded(lookupStep(structuredClone(rows),a),'new');step++;
   if(step===2 && mode==='count-rollback')next.find(e=>e.id==='strip').name='标签页栏，42个标签页';
   if(step===4 && mode==='second-tab')next.push({id:'another',role:'Tab',parent:'strip',value:false});
   if(step===3 && mode.endsWith('document')){
    if(mode==='late-document')late=structuredClone(next);
    for(const e of next){if(e.id==='doc')e.id='web';if(e.parent==='doc')e.parent='web';}
   }
   if((step===2 && mode==='echo-title') || (step===4 && ['form-title','unfocused','competing'].includes(mode))){
    late=next;rows.find(e=>e.id==='bg-0').name='background update';
    if(mode==='unfocused')rows.find(e=>e.id==='box').focused=false;
    if(mode==='competing')rows.push({id:'other',role:'Button',name:'Send',actions:['CLICK'],parent:'doc'});
    return rows;
   }
   return next;
  },change(){if(late){const r=late;late=undefined;reads++;return r;}}});
  const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  const limit={'old-document':3,'count-rollback':2,'second-tab':4,unfocused:4,competing:4}[mode];
  if(limit){
   if(data.status!=='stopped'||step!==limit||reads)failures.push([mode,step,reads]);
  }else if(data.verified!==3 || reads!==1 || !data.stages.flatMap(s=>s.receipts).some(r=>r.feedback.delayed))failures.push([mode,step,reads]);
  assert(data.released);
 }
 assert.deepEqual(failures,[]);
});

test('Safari LOOKUP checks the whole busy-page chain on reactions, not window silence; PLAN never submits an unchanged edit',async t=>{
 const same=await safari(t,{elements:webPage('https://www.baidu.com',[{...searchBox,value:searchPlan[0].value},searchButton]),act:rows=>rows});
 const stopped=await same.run({action:'PLAN',steps:searchPlan});assert(!stopped.isError,stopped.content);
 assert.equal(JSON.parse(stopped.content).status,'stopped');assert.deepEqual(inputNames(same),['box']);
 const f=await safari(t,{defer:true,continuous:true,act:lookupStep});
 const r=await f.start(oneShot);assert(!r.isError,r.content);const data=JSON.parse(r.content);
 assert.equal(data.status,'dispatched');assert.equal(data.verified,3);assert(data.released);
 assert.deepEqual(data.section.lines,games.slice(0,-1));assert.deepEqual(inputNames(f),lookupInputs);
 assert.deepEqual(f.calls.filter(c=>c.name==='settle').map(c=>c.args.quiet_s),[0,0.08,0,0.08,0,0,0,0,0]);
 assert(![...data.stages.flatMap(s=>s.receipts),...data.receipts].some(r=>r.feedback.delayed));
});

test('Safari waits for selection even when URL or WebArea updates before the tab, without promoting old evidence',async t=>{
 const failures=[];
 for(const mode of ['no-web','empty','redirect','target','never-selected']){
  const first=mode==='no-web'?withoutWeb(webPage('虎扑china')):mode==='empty'?withoutWeb(webPage('')):
   mode==='redirect'?webPage('https://www.baidu.com/link?url=opaque',[channel],'redirect'):home();
  let sent=false,reads=0;
  const f=await safari(t,{elements:crowded(results()),act(rows,a){
   if(a.element==='hupu'){sent=true;return crowded(first,'opening');}
   return crowded(a.element==='basketball'?basketball():schedule(),'new');
  },change(){if(sent){reads++;if(mode!=='never-selected'){sent=false;return crowded(home(),'new');}}}});
  const r=await f.run(publicRoute);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(f.actions().filter(a=>a.element==='hupu').length,1);
  if(!reads){failures.push([mode,data.receipts[0].feedback.arrival]);continue;}
  if(mode==='never-selected'){
   assert(reads<=5);assert.equal(data.verified,0);assert.equal(f.actions().length,1);
   assert.equal(data.receipts[0].feedback.arrival,'timeout_selection');
  }else{
   assert.equal(reads,1);assert.equal(data.verified,3,mode);
   assert.deepEqual(f.actions().map(a=>a.element),['hupu','basketball','schedule']);
  }
  assert.deepEqual(data.receipts[0].feedback.tabs,{reason:'await_selection',before:42,after:43,added:1,missing:0,active:'source'});
 }
 assert.deepEqual(failures,[]);
});

test('Safari separates background tab omission, replacement and reordering from the selected navigation target',async t=>{
 const failures=[];
 for(const mode of ['missing','recreated','restored','reordered']){
  let sent=false,reads=0;
  const early=crowded(home(),mode==='reordered'?'source':'new',mode==='restored'?'missing':mode);
  if(mode==='restored')early.find(e=>e.id==='strip').name='Tab Bar'; // no independent count evidence
  const f=await safari(t,{elements:crowded(results()),act(){sent=true;return early;},
   change(){if(sent){reads++;if(mode==='restored')return crowded(home(),'new');}}});
  const r=await f.run({...publicRoute,route:publicRoute.route.slice(0,1)});assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(f.actions().length,1);
  if(data.verified!==1){failures.push([mode,data.receipts[0].feedback.arrival]);continue;}
  assert.equal(reads,mode==='reordered'?0:1,mode);
  if(mode!=='reordered'){
   const {tabs,delayed}=data.receipts[0].feedback;assert.equal(delayed,true);
   assert.deepEqual(tabs,{reason:'background_change',before:42,after:mode==='recreated'?43:42,added:mode==='recreated'?2:1,missing:1,active:'new'});
  }
 }
 assert.deepEqual(failures,[]);
});

test('Safari treats a native count update as an observation hint, never a new tab identity',async t=>{
 const failures=[];
 for(const mode of ['old-recovers','count-first','remount-first','promoted','count-reverts','two-opened','unknown-count','reordered-remount']){
  const source=crowded(results(),'source',mode==='old-recovers'?'missing':'intact');
  const early=crowded(home(),'new',['unknown-count','reordered-remount','remount-first','promoted'].includes(mode)?'recreated':'intact');
  const strip=early.find(e=>e.id==='strip');
  if(mode==='old-recovers'){
   strip.name='标签页栏，42个标签页';early.pop();early.find(e=>e.id==='bg-0').value=true;
  }
  if(['count-first','remount-first','promoted','count-reverts'].includes(mode)){
   early.pop();early.find(e=>e.id==='source').value=true;
  }
  if(mode==='two-opened')strip.name='标签页栏，44个标签页';
  if(mode==='unknown-count')strip.name='Tab Bar';
  if(mode==='reordered-remount'){
   const a=early.find(e=>e.id==='bg-2'),b=early.find(e=>e.id==='bg-3');[a.id,b.id]=[b.id,a.id];
  }
  let sent=false,reads=0;
  const f=await safari(t,{elements:source,act(){sent=true;return early;},change(){if(sent){
   reads++;
   if(mode==='count-first')return crowded(home(),'new');
   if(mode==='count-reverts')return crowded(home());
   if(mode==='remount-first')return crowded(home(),'new','recreated');
   if(mode==='promoted'){
    const r=crowded(home(),'new','missing');r.at(-1).id='remounted';return r;
   }
  }}});
  const r=await f.run({...publicRoute,route:[publicRoute.route[0]]});assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(f.actions().length,1,mode);
  const ok=mode==='count-first'||mode==='remount-first';
  if(data.verified!==Number(ok) || (ok && reads!==(mode==='count-first'?1:2)))failures.push([mode,reads,data.verified]);
  if(mode==='unknown-count')assert.equal(data.receipts[0].feedback.arrival,'timeout_background');
 }
 assert.deepEqual(failures,[]);
});

test('Safari one-shot lookup waits on a crowded strip, including cancellation, and does not replay input',async t=>{
 for(const cancel of [false,true]){
  const abort=new AbortController();let pending=false;
  const source=crowded(webPage());source.pop();source.at(-1).value=true;source.find(e=>e.id==='strip').name='标签页栏，41个标签页';
  const f=await safari(t,{defer:true,elements:source,continuous:'target',act(rows,a){
   if(a.element==='hupu'){pending=true;return crowded(withoutWeb(webPage('')),'opening');}
   if(a.element==='basketball')return crowded(basketball(),'new');
   if(a.element==='schedule')return crowded(table(),'new');
   if(a.action==='SCROLL')return crowded(table(11,16),'new');
   return crowded(lookupStep(rows,a));
  },change(rows,n,op){if(pending && op==='observe'){
   pending=false;if(cancel)abort.abort();return crowded(home(),'new');
  }}});
  const r=await f.start(oneShot,abort.signal);
  if(cancel)assert(r.isError,r.content);
  else{
   assert(!r.isError,r.content);const data=JSON.parse(r.content);
   assert(data.released);assert.equal(data.verified,3);assert.equal(data.section.status,'bounded');
   assert.deepEqual(data.section.lines,games.slice(0,-1));assert.equal(data.receipts[0].feedback.tabs.reason,'await_selection');
  }
  const inputs=['MOD+T','url','ENTER','box','ENTER','hupu','basketball','schedule','DOWN'];
  assert.deepEqual(f.actions().map(a=>a.element??a.key??a.hotkey??a.direction),cancel?inputs.slice(0,6):inputs);
  assert.equal(f.calls.filter(c=>c.name==='release').length,1);assert.equal((await f.service.status()).busy,false);
 }
});

test('Safari rejects ambiguous transitions and reports only tab counts and categories',async t=>{
 for(const mode of ['existing','lost-source','multiple','replaced','returned','wrong-host','different-path','modal','rebound-old']){
  const first=crowded(home(),['returned','rebound-old'].includes(mode)?'new':'opening',mode==='returned'?'missing':'intact');
  const by=id=>first.find(e=>e.id===id);
  if(mode==='existing'){by('source').value=false;by('bg-4').value=true;}
  if(mode==='lost-source'){Object.assign(by('source'),{id:'other',value:false});by('candidate').value=true;}
  if(mode==='multiple')first.push({id:'extra',role:'Tab',parent:'strip',value:false});
  if(mode==='wrong-host')by('url').value='https://private.invalid/secret';
  if(mode==='different-path')by('url').value='https://www.hupu.com/secret';
  if(mode==='modal')first.push({id:'modal',role:'Sheet'});
  if(mode==='rebound-old'){by('bg-0').id='remounted';by('remounted').value=true;by('candidate').value=false;}
  const next=crowded(home(),'new');
  if(mode==='replaced')next.find(e=>e.id==='candidate').id='other';
  if(mode==='returned'){next.find(e=>e.id==='source').value=true;next.find(e=>e.id==='candidate').value=false;}
  let sent=false;
  const f=await safari(t,{elements:crowded(results()),act(){sent=true;return first;},change(){if(sent)return next;}});
  const r=await f.run(publicRoute);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.verified,0,mode);assert.deepEqual(f.actions().map(a=>a.element),['hupu']);assert(!data.resume);
  const feedback=data.receipts[0].feedback;
  const other={'wrong-host':'unexpected_host','different-path':'destination_changed',modal:'invalid_frame'}[mode];
  assert.equal(feedback.arrival,other??'tab_changed',mode);
  if(!other){
   assert(feedback.tabs,mode);
   assert.match(feedback.tabs.reason,/^(existing_selected|source_missing|ambiguous|candidate_changed|selection_changed)$/);
  }
  assert.doesNotMatch(JSON.stringify(data.receipts),/private|opaque|虎扑|secret|bg-|remounted|https:|"candidate"/);
 }
});

test('Safari pending frames never authorize a different tab, wrong origin, ambiguous document, edit or modal',async t=>{
 for(const mode of ['swapped','back','foreign','modal','edit','duplicate','untrusted','old-tab','missing-toolbar','changed-address','extra-tab']){
  let clicked=false,reads=0;
  const f=await safari(t,{elements:results(),act(){clicked=true;
   const rows=withoutWeb(newTab(webPage('https://www.baidu.com/link?url=opaque')));
   if(mode==='foreign')rows.find(e=>e.id==='url').value='https://private.invalid/whatever';
   if(mode==='modal')rows.push({id:'modal',role:'Sheet'});
   if(mode==='edit')rows.find(e=>e.id==='url').focused=true;
   if(mode==='duplicate')rows.push({id:'web1',role:'WebArea',parent:'win'},{id:'web2',role:'WebArea',parent:'win'});
   if(mode==='missing-toolbar')return rows.filter(e=>e.id!=='toolbar');
   if(mode==='changed-address')rows.find(e=>e.id==='url').id='replacement';
   if(mode==='extra-tab')rows.push({id:'extra',role:'Tab',value:false,parent:'strip'});
   return rows;
  },change(){if(!clicked)return;
   if(++reads===1){
    if(mode==='swapped')return newTab(home(),'replacement');
    if(mode==='back')return home();
    if(mode==='old-tab'){const r=home();for(const e of r.filter(e=>e.role==='RadioButton'))e.value=!e.value;return r;}
    if(mode==='untrusted')return newTab(webPage('https://private.invalid/whatever',[channel],'foreign'));
   }
   return newTab(home());
  }});
  const r=await f.run(publicRoute);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.status,'stopped',mode);assert.equal(data.verified,0);assert.equal(data.resume,undefined);
  assert.deepEqual(f.actions().map(a=>a.element),['hupu']);
  assert.equal(reads,['swapped','back','old-tab','untrusted'].includes(mode)?1:0,mode);
  assert.match(data.receipts[0].feedback.arrival,/^(invalid_frame|tab_changed|unexpected_host)$/);
  assert.doesNotMatch(JSON.stringify(data.receipts),/private\.invalid|opaque|虎扑china/);
 }
});

test('Safari pins a newly selected tab and its first destination address even before the document arrives',async t=>{
 for(const mode of ['source-reselected','different-path','opening-replaced']){
  const opening=newTab(results());opening.find(e=>e.id==='new').value=false;opening.find(e=>e.id==='selected').value=true;
  const frames=mode==='source-reselected'?[withoutWeb(newTab(webPage(''))),opening,newTab(home())]:
   mode==='different-path'?[withoutWeb(newTab(webPage('https://www.hupu.com/other'))),newTab(home())]:[opening,newTab(home(),'other')];
  let sent=false;
  const f=await safari(t,{elements:results(),act(){sent=true;return frames.shift();},change(){if(sent)return frames.shift();}});
  const r=await f.run(publicRoute);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.verified,0,mode);assert.deepEqual(f.actions().map(a=>a.element),['hupu']);
  assert.equal(data.receipts[0].feedback.arrival,mode==='different-path'?'destination_changed':'tab_changed');
 }
});

test('Safari times out an absent document without accepting the tab title or replaying the click',async t=>{
 let clicked=false,reads=0;
 const f=await safari(t,{elements:results(),act(){clicked=true;return withoutWeb(newTab(webPage('https://www.hupu.com/')));},
  change(){if(clicked)reads++;}});
 const r=await f.run(publicRoute);assert(!r.isError,r.content);const data=JSON.parse(r.content);
 assert.equal(data.status,'stopped');assert.equal(data.verified,0);assert.equal(data.remaining,2);assert.equal(f.actions().length,1);
 assert(reads>0 && reads<=5);assert.equal(data.receipts[0].feedback.arrival,'timeout_document');
});

test('Safari cannot cross a tab swap or an untrusted redirect while observing transit',async t=>{
 for(const mode of ['new-replaced','back','old','foreign','credentials','modal','address','other-path']) {
  let clicked=false,observed=0;
  const f=await safari(t,{elements:results(),act(){clicked=true;
   const r=redirect(({foreign:'https://www.baidu.com.invalid/link?url=X',credentials:'https://u@www.baidu.com/link?url=X','other-path':'https://www.baidu.com/other?url=X'})[mode]);
   if(mode==='modal')r.push({id:'modal',role:'Dialog'});
   if(mode==='address')r.find(e=>e.id==='url').focused=true;
   return r;
  },change(){if(!clicked)return;
   if(++observed===1){
    if(mode==='new-replaced')return newTab(home(),'replacement');
    if(mode==='back')return home();
    if(mode==='old'){const r=home();for(const e of r.filter(e=>e.role==='RadioButton'))e.value=!e.value;return r;}
   }
   return newTab(home());
  }});
  const r=await f.run(publicRoute);assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert.equal(data.status,'stopped',mode);assert.equal(data.resume,undefined,mode);assert.equal(f.actions().length,1,mode);
 }
});

test('Safari does not upgrade transit content into evidence or accept a return to the source',async t=>{
 for(const mode of ['stale','return']) {
  let clicked=false,reads=0;
  const f=await safari(t,{elements:results(),act(){clicked=true;
   return webPage('https://www.baidu.com/link?url=X',[channel,{id:'tag',role:'Heading',name:'虎扑首页'}],'transit');
  },change(rows){if(!clicked)return;
   if(mode==='return')return ++reads===1?results():home();
   rows.find(e=>e.id==='url').value='https://www.hupu.com/';
  }});
  const r=await f.run(publicRoute);assert(!r.isError,r.content);assert.equal(f.actions().length,1,mode);
  assert.equal(JSON.parse(r.content).verified,0);
 }
});

test('Safari isolates embedded WebAreas from main-document navigation, evidence and focus',async t=>{
 for(const mode of ['ad','embedded-only','two-roots','focused']) {
  const embedded=[{id:'iframe',role:'WebArea',parent:mode==='two-roots'?'win':'home'},
   {id:'innerTabs',role:'TabGroup',name:'Tab Bar',parent:'iframe'},
   {...channel,id:'embedded',parent:'iframe',focused:mode==='focused'},
   {id:'text',role:'StaticText',value:'虎扑首页',parent:'iframe'}];
  const f=await safari(t,{elements:results(),act(rows,a){
   if(a.element!=='hupu')return a.element==='basketball'?basketball():schedule();
   const next=home([channel,...embedded]);return mode==='embedded-only'?next.filter(e=>e.id!=='welcome'):next;
  }});
  const r=await f.run(publicRoute);assert(!r.isError,r.content);
  assert.equal(JSON.parse(r.content).status,mode==='ad'?'dispatched':'stopped',mode);
  assert.deepEqual(f.actions().map(a=>a.element),mode==='ad'?['hupu','basketball','schedule']:['hupu']);
 }
});

test('Safari resumes only the unsent suffix once, on a fresh verified page, without accepting a replacement route',async t=>{
 await Promise.all(['ok','changed','lost-proof','observe','absent'].map(async mode=>{
  let resumed=false,read=0;
  const f=await safari(t,{elements:results(),act(rows,a){return a.element==='hupu'?home([]):a.element==='basketball'?basketball():schedule();},
   change(){if(!resumed)return;
    if(++read===1)return mode==='changed'?webPage('https://www.hupu.com/new',[channel],'home'):mode==='absent'?home([]):home();
    if(mode==='lost-proof' && read===2)return home().filter(e=>e.id!=='welcome');
   }});
  const result=JSON.parse((await f.run(publicRoute)).content);
  assert.equal(result.status,'stopped');assert.equal(result.verified,1);assert.equal(result.remaining,2);
  assert.match(result.resume,/^[a-f0-9-]{36}$/);assert.equal(f.actions().length,1);
  const continuation={action:'NAVIGATE',resume:result.resume,snapshot:result.fresh.snapshot};
  for(const extra of [{resume:'invalid'},{snapshot:f.initial.snapshot},{...publicRoute},{assist:true}])
   assert((await f.run({...continuation,...extra})).isError);
  resumed=true;
  if(mode==='observe')continuation.snapshot=JSON.parse((await f.invoke('observe',{})).content).snapshot;
  const r=await f.run(continuation);
  if(mode==='observe')assert(r.isError);
  else {assert(!r.isError,r.content);const data=JSON.parse(r.content);
   assert.equal(data.verified,mode==='ok'?3:1);assert.equal(data.resume,undefined);
   assert.equal(data.status,mode==='ok'?'dispatched':'stopped');
   assert.equal(data.remaining,mode==='ok'?0:2,mode);
   if(mode==='ok')assert.equal(data.receipts.length,2);
  }
  assert((await f.run(continuation)).isError);
  assert.deepEqual(f.actions().map(a=>a.element),mode==='ok'?['hupu','basketball','schedule']:['hupu'],mode);
 }));
});

test('Safari continuation expires during a slow preflight, and AXStaticText values can prove destination text',async t=>{
 const now=performance.now.bind(performance);let elapsed=0,reads=0;
 t.mock.method(performance,'now',()=>now()+elapsed);
 const f=await safari(t,{elements:results(),act(){return home([]).map(e=>e.id==='welcome'?{...e,role:'AXStaticText',name:'标题',value:e.name}:e);},
  change(){if(elapsed && ++reads===1)return home();if(reads>1)elapsed=31_000;}});
 const partial=JSON.parse((await f.run(publicRoute)).content);assert.equal(partial.verified,1);assert(partial.resume);
 elapsed=20_000;
 const r=await f.run({action:'NAVIGATE',snapshot:partial.fresh.snapshot,resume:partial.resume});assert(!r.isError,r.content);
 const data=JSON.parse(r.content);assert.equal(data.receipts[0].feedback.input,'not_sent');assert.equal(data.verified,1);
 assert.equal(f.actions().length,1);
});

test('Safari on a busy page waits for results and the next link, never whole-window silence or a second submission',async t=>{
 let loaded=false,readHome=0;
 const f=await safari(t,{continuous:true,elements:webPage('https://www.baidu.com',[searchBox,searchButton]),
  act(rows,a){
   if(a.value)rows.find(e=>e.id==='box').value=a.value;
   else if(a.key)return results();
   else if(a.element==='hupu'){loaded=true;return home([]);}
   else if(a.element==='basketball')return basketball();else return schedule();
  },change(rows){if(loaded && ++readHome===2)return home();}});
 const search=await f.run({action:'PLAN',steps:searchPlan});assert(!search.isError,search.content);
 const data=JSON.parse(search.content);assert.equal(data.status,'dispatched',search.content);
 const r=await f.run({...publicRoute,snapshot:data.fresh.snapshot});assert(!r.isError,r.content);
 assert.equal(JSON.parse(r.content).status,'dispatched',r.content);
 assert.deepEqual(f.actions().map(a=>a.element??a.key),['box','ENTER','hupu','basketball','schedule']);
 assert.deepEqual(f.calls.filter(c=>c.name==='settle').map(c=>c.args.quiet_s),[0.08,0,0,0,0]);
});

test('Safari applies target waiting to a verified single link, and verifies the page before filling a clicked field',async t=>{
 const f=await safari(t,{continuous:true,elements:basketball(),act:()=>schedule()});
 const r=JSON.parse((await f.run({action:'CLICK',element:'schedule',expect:'12-17'})).content);
 assert.equal(r.feedback.expect,'appeared');assert.equal(f.actions().length,1);
 for(const redirect of [true,false]){
  const field={...searchBox,role:'TextField',name:'Search',focused:false};
  const g=await safari(t,{elements:webPage('https://example.org',[field,searchButton]),act(rows,a){
   const box=rows.find(e=>e.id==='box');box.focused=true;if(a.value)box.value=a.value;
   if(redirect)rows.find(e=>e.id==='url').value='https://example.org/other';
  }});
  const data=JSON.parse((await g.run({action:'PLAN',steps:[{action:'CLICK',element:'box'},searchPlan[0]]})).content);
  assert.equal(data.status,redirect?'stopped':'dispatched');assert.equal(g.actions().length,redirect?1:2);
 }
});

test('Safari rechecks the Baidu button-to-hint transition during Enter approval without relaxing the field guard',async t=>{
 for(const changed of [false,true]){
  const f=await safari(t,{elements:webPage('https://www.baidu.com',[searchBox,searchButton]),
   change(rows,n){if(n!==3)return;rows.pop();rows.push({id:'hint',role:'StaticText',parent:'web',value:'请按“回车”键发起检索'});
    if(changed)rows.find(e=>e.id==='box').value='Other query';},
   act(rows,a){if(a.key)return results();rows.find(e=>e.id==='box').value=a.value;}});
  const data=JSON.parse((await f.run({action:'PLAN',steps:searchPlan})).content);
  assert.equal(data.status,changed?'stopped':'dispatched');assert.equal(f.actions().length,changed?1:2);
 }
});

test('Safari rechecks a single-line search even when it only receives focus on edit',async t=>{
 for(const replace of [false,true]){
  const box={...searchBox,role:'SearchField',name:'Search',focused:false};
  const f=await safari(t,{elements:webPage('https://www.baidu.com',[box,searchButton,news(0)]),
   change(rows,n){if(n===3)rows.at(-1).value='New headline';},
   act(rows,a){if(a.key)return results();Object.assign(rows.find(e=>e.id==='box'),{focused:true,value:a.value});
    if(replace)rows.find(e=>e.id==='submit').id='replaced';}});
  const data=JSON.parse((await f.run({action:'PLAN',steps:searchPlan})).content);
  assert.equal(data.status,replace?'stopped':'dispatched');assert.equal(f.actions().length,replace?1:2);
  if(!replace)assert.equal(f.actions()[1].settle,false);
 }
});

test('Safari retains sent receipts and releases the task if a post-input read fails',async t=>{
 for(const phase of ['settle','observe']) {
  let submitted=false;
  const f=await safari(t,{continuous:true,elements:webPage('https://www.baidu.com',[searchBox,searchButton]),
   change(rows,n,name){if(submitted && name===phase)throw Error('Driver disconnected');},
   act(rows,a){if(a.key)submitted=true;else rows.find(e=>e.id==='box').value=a.value;}});
  const r=await f.run({action:'PLAN',steps:searchPlan});assert(r.isError);
  assert.match(r.content,/step 2.*Never replay/);assert.match(r.content,/"action":"SET_VALUE"/);
  assert.match(r.content,/"action":"PRESS_KEY".*"input":"sent".*unverified/);
  assert.equal(f.actions().length,2);assert.equal((await f.service.status()).busy,false);
 }
});

test('Safari public route: three verified clicks in a single tool call despite news updates, no planner or screenshot',async t=>{
 let requests=0;
 const f=await safari(t,{elements:results(),planner:()=>{requests++;throw Error('Unnecessary');},
  change(rows,n){const item=rows.find(e=>e.id==='news');if(item)item.value=String(n);},
  act(rows,a){return {hupu:home,basketball,schedule}[a.element]();}});
 const r=await f.run({...publicRoute,assist:true});assert(!r.isError,r.content);
 const data=JSON.parse(r.content);assert.equal(data.status,'dispatched',r.content);assert.equal(data.receipts.length,3);
 assert.equal(data.fresh.window_id,100);assert(data.fresh.elements.some(e=>e.id==='date'));
 assert.deepEqual(f.actions().map(a=>[a.element,a.snapshot]),[['hupu','web2'],['basketball','web4'],['schedule','web6']]);
 assert.equal(requests,0);assert(!f.calls.some(c=>c.name==='screenshot'));
});

test('Safari navigation validates the entire route before input and never clicks a predicted ID or changed link',async t=>{
 const bad=await safari(t,{elements:results()});
 for(const tail of [{label:'发送'},{label:'下载'},{host:'*'},{element:'predicted'},{expect:''},{key:'ENTER'}]) {
  const r=await bad.run({...publicRoute,route:[publicRoute.route[0],{...publicRoute.route[1],...tail}]});assert(r.isError);
 }
 const filtered=JSON.parse((await bad.invoke('observe',{query:'no such control'})).content);
 assert((await bad.run({...publicRoute,snapshot:filtered.snapshot})).isError);assert.equal(bad.actions().length,0);
 for(const mode of ['host','http','duplicate','button','modal','old tab','stale','ancestor']) {
  const f=await safari(t,{elements:results(),act(){
   const rows=home();const url=rows.find(e=>e.id==='url');
   if(mode==='host')url.value='https://www.hupu.com.invalid/';if(mode==='http')url.value='http://www.hupu.com';
   if(mode==='duplicate')rows.push({...channel,id:'shadow',parent:'home'});
   if(mode==='button')rows.at(-1).role='Button';
   if(mode==='modal')rows.push({id:'dialog',role:'Dialog'});
   if(mode==='old tab')for(const e of rows.filter(e=>e.role==='RadioButton'))e.value=!e.value;
   if(mode==='ancestor'){rows.at(-1).parent='parent';rows.push({id:'parent',parent:'home',role:'Group',name:'确认支付'});}
   return rows;
  },change(rows,n){if(mode==='stale' && n===3)rows.at(-1).value='MOVE';}});
  const r=await f.run(publicRoute);assert(!r.isError,r.content);assert.equal(JSON.parse(r.content).status,'stopped',mode);
  assert.deepEqual(f.actions().map(a=>a.element),['hupu'],mode);
 }
});

test('Safari routes reject disabled duplicates, disguised downloads and account actions on ancestors',async t=>{
 const disguised='ＤＯＷＮＬＯＡＤ';
 const g=await safari(t,{elements:webPage('https://www.baidu.com',[{...siteLink,name:disguised}])});
 assert((await g.run({...publicRoute,route:[{...publicRoute.route[0],label:disguised}]})).isError);assert.equal(g.actions().length,0);
 for(const extra of [[channel,{id:'duplicate',role:'Link',name:'NBA',enabled:false,actions:[]}],
  [{id:'parent',role:'Link',name:'登录',actions:['CLICK']},{...channel,parent:'parent'}],
  [{id:'parent',role:'Link',name:'下载',actions:['CLICK']},{...channel,parent:'parent'}]]) {
  const f=await safari(t,{elements:results(),act:()=>home(extra)});
  const data=JSON.parse((await f.run(publicRoute)).content);assert.equal(data.status,'stopped');
  assert.equal(data.resume,undefined);assert.equal(f.actions().length,1);
 }
});

test('Quick Find can scroll to a literal route label only on explicit opt-in; no fuzzy, private or foreign clicks',async t=>{
 for(const command of ['DOWN','SHOW 1','CLICK 1','off','changed']) {
  const sent=[];
  const f=await safari(t,{elements:results(),planner:()=>async (context,s,emit)=>{sent.push(JSON.parse(context));emit(command==='changed'?'DOWN':command);},
   change(rows,n){if(rows.some(e=>e.id==='home'))rows.push({...news(n),id:'news'+n,parent:'home'});},
   act(rows,a){
    if(a.action==='SCROLL')return command==='changed'?webPage('https://example.org',[channel],'wrong'):home();
    if(a.element==='hupu')return home([{id:'private',role:'TextField',name:'hidden text',value:'secret'}]);
    if(a.element==='basketball')return basketball();return schedule();
   }});
  const r=await f.run({...publicRoute,assist:command!=='off'});assert(!r.isError,r.content);
  const ok=command==='DOWN';assert.equal(JSON.parse(r.content).status,ok?'dispatched':'stopped',r.content);
  assert.deepEqual(f.actions().filter(a=>a.action==='CLICK').map(a=>a.element),ok?['hupu','basketball','schedule']:['hupu']);
  assert.equal(sent.length,command==='off'?0:1);
  if(sent.length){assert.deepEqual(sent[0].labels,['虎扑首页']);assert.equal(sent[0].query,'NBA');}
 }
});

test('Quick Find closes two intermediate lookups with a single bounded planner, never a fourth request or a fuzzy click',async t=>{
 for(const command of ['DOWN','DOWN\nDOWN','over','reverse','ambiguous']) {
  let opens=0,screen=0,moves=0;const prompts=[];
  const channelMarker={id:'head',role:'Heading',name:'篮球频道'};
  const f=await safari(t,{elements:results(),planner:()=>{opens++;return async(ctx,s,emit)=>{
   prompts.push(JSON.parse(ctx));emit(command==='over'?'DOWN\nDOWN\nDOWN':command==='reverse'?(screen===1?'DOWN':'UP'):command==='ambiguous'?'DOWN':command);
  };},act(rows,a){
   if(a.action==='CLICK'){
    if(a.element==='hupu'){screen=1;return home([]);}
    if(a.element==='basketball'){screen=2;return webPage('https://nba.hupu.com',[channelMarker],'sports');}
    return schedule();
   }
   moves++;
   if(screen===1){
    if(command==='ambiguous')return home([channel,{...channel,id:'duplicate'}]);
    if(command==='over' && moves<2)return home([news(moves)]);
    return home();
   }
   return webPage('https://nba.hupu.com',[channelMarker,menu],'sports');
  }});
  const route=publicRoute.route.map((h,i)=>i===1?{...h,expect:'篮球频道'}:h);
  const r=await f.run({...publicRoute,route,assist:true});assert(!r.isError,r.content);
  const data=JSON.parse(r.content);const ok=['DOWN','DOWN\nDOWN'].includes(command);
  assert.equal(data.status,ok?'dispatched':'stopped',r.content);
  assert.equal(opens,1);assert.equal(prompts.length,command==='ambiguous'?1:2);
  assert.equal(data.assistance.requests,prompts.length);assert.equal(data.assistance.scrollAttempts,moves);
  assert(moves<=3);assert.deepEqual(prompts.map(p=>p.remaining),command==='ambiguous'?[3]:[3,command==='over'?1:2]);
  assert(!JSON.stringify(prompts).includes('www.'));assert(!JSON.stringify(prompts).includes('12-17'));
  assert.deepEqual(f.actions().filter(a=>a.action==='CLICK').map(a=>a.element),ok?['hupu','basketball','schedule']:['over','reverse'].includes(command)?['hupu','basketball']:['hupu']);
  assert(!f.actions().some(a=>a.direction==='UP'));
 }
});

test('Quick Find hands a late literal link back to the local route before the first model command', {timeout:5000},async t=>{
 for(const changed of [false,true]){
  let started=false,cut=false;
  const f=await safari(t,{elements:results(),planner:()=>async(_,signal)=>{
   started=true;await new Promise(r=>signal.addEventListener('abort',r,{once:true}));cut=true;signal.throwIfAborted();
  },act(_,a){return a.element==='hupu'?home([]):a.element==='basketball'?basketball():schedule();},
  change(rows){if(started && rows.some(e=>e.id==='home'))return home(changed && cut?[{...channel,id:'other'}]:[channel]);}});
  const r=await f.run({...publicRoute,assist:true});assert(!r.isError,r.content);const data=JSON.parse(r.content);
  assert(cut);assert.equal(data.assistance.requests,1);assert.equal(data.assistance.scrollAttempts,0);
  assert.equal(data.status,changed?'stopped':'dispatched');
  assert.deepEqual(f.actions().map(a=>a.element),changed?['hupu']:['hupu','basketball','schedule']);
 }
});

test('Quick Find blocks scroll when verified text changes or the planner fails during preflight',async t=>{
 for(const mode of ['lost-marker','late-error']) {
  let planning=false,fail;
  const pending=new Promise((_,reject)=>{fail=reject;});
  const f=await safari(t,{elements:results(),planner:()=>async(ctx,s,emit)=>{
   planning=true;emit('DOWN\n');if(mode==='late-error')await pending;
  },act(rows,a){if(a.element==='hupu')return home([{id:'topic',role:'Heading',name:'栏目'}]).map(e=>e.id==='welcome'?{...e,role:'StaticText'}:e);
   return a.action==='SCROLL'?home():basketball();
  },change(rows){if(!planning)return;
   if(mode==='late-error')fail(Error('Timeout'));else return rows.filter(e=>e.id!=='welcome');
  }});
  const r=await f.run({...publicRoute,assist:true});assert(!r.isError,r.content);
  assert.equal(JSON.parse(r.content).status,'stopped');assert.deepEqual(f.actions().map(a=>a.element),['hupu'],mode);
 }
});

test('Safari compares results with dispatch preflight; a carousel cannot release an unverified click or Enter',async t=>{
 for(const action of [{action:'CLICK',element:menu.id},{action:'PRESS_KEY',key:'ENTER'}]) {
  const f=await safari(t,{elements:webPage(undefined,[menu,news(0)]),change(rows,n){rows.at(-1).value=(n===2 || (n===1 && action.key))?'Done':'News '+n;}});
  const r=await f.run({...action,expect:'Done'});assert(!r.isError,r.content);
  const {feedback}=JSON.parse(r.content);assert.equal(feedback.expect,'already_visible');assert.equal(feedback.ax,'unchanged');
  const after=JSON.parse((await f.invoke('observe',{})).content);
  const again=await f.run({...action,snapshot:after.snapshot});assert(again.isError);assert.match(again.content,/unverified/i);
  assert.equal(f.actions().length,1);
 }
});

test('Safari stops an implicit submit after a competing action, replaced submit button or page change',async t=>{
 for(const mode of ['new-action','new-id','single-line']) {
  const field=mode==='single-line'?{...searchBox,name:'Search',role:'TextField'}:searchBox;
  const f=await safari(t,{elements:webPage('https://www.baidu.com',[field,searchButton]),
   change(rows,n){if(n===3){if(mode==='new-action')rows.push({id:'send',role:'Button',parent:'web',name:'Send',actions:['CLICK']});
    if(mode==='new-id')rows.at(-1).id='replacement';}},
   act(rows,a){if(a.key)return results();rows.find(e=>e.id==='box').value=a.value;
    if(mode==='single-line')rows.find(e=>e.id==='url').value='https://other.example.org';}});
  const r=await f.run({action:'PLAN',steps:searchPlan});assert(!r.isError,r.content);
  assert.equal(JSON.parse(r.content).status,'stopped',mode);assert.equal(f.actions().length,1);
 }
});

test('Safari route rejects private suffixes, ignores editable evidence, and retains receipts after a driver failure',async t=>{
 const f=await safari(t,{elements:results(),act(){return home();}});
 for(const host of ['app.localhost','admin.local'])assert((await f.run({...publicRoute,route:[{...publicRoute.route[0],host}]})).isError);
 assert.equal(f.actions().length,0);
 const g=await safari(t,{elements:results(),act(){return webPage('https://www.hupu.com/',[channel,{id:'field',role:'TextField',value:'虎扑首页',actions:['TYPE_TEXT']}],'home');}});
 const absent=await g.run(publicRoute);assert.equal(JSON.parse(absent.content).status,'stopped');assert.equal(g.actions().length,1);
 const preflight=await safari(t,{elements:results(),act:()=>home(),change(rows,n){if(n===3)throw Error('Disconnected');}});
 const stopped=await preflight.run(publicRoute);assert(stopped.isError);assert.match(stopped.content,/step 2; click not_sent/);
 assert.equal(preflight.actions().length,1);assert.match(stopped.content,/"input":"sent"/);
 const h=await safari(t,{elements:results(),act(rows,a){if(a.element==='hupu')return home();throw Error('Interrupted');}});
 const failed=await h.run(publicRoute);assert(failed.isError);assert.match(failed.content,/step 2.*unknown.*Never replay/i);
 assert.match(failed.content,/"input":"sent"/);assert.equal(h.actions().length,2);assert.equal((await h.service.status()).busy,false);
});

test('Safari never follows a preexisting tab or a label inside an editor, but accepts a verified new tab',async t=>{
 for(const mode of ['existing','editor','new']) {
  const tab={id:'third',role:'RadioButton',parent:'strip',value:false};
  const f=await safari(t,{elements:results(),change(rows,n){if(n===2 && mode==='existing')rows.push({...tab});},
   act(rows,a){
    if(a.element==='hupu'){
     if(mode==='editor')return home([{id:'edit',role:'SearchField',actions:['SET_VALUE']},{...channel,parent:'edit'}]);
     const next=home();next.find(e=>e.id==='selected').value=false;next.push({...tab,value:true});return next;
    }
    const next=basketball();next.find(e=>e.id==='selected').value=false;next.push({...tab,value:true});return next;
   }});
  const r=await f.run({...publicRoute,route:publicRoute.route.slice(0,2)});assert(!r.isError,r.content);
  assert.equal(JSON.parse(r.content).status,mode==='new'?'dispatched':'stopped',mode);
  assert.equal(f.actions().length,mode==='new'?2:1);
 }
});

test('Safari verification ignores an inactive tab subtree and does not credit post-click news as progress',async t=>{
 const f=await safari(t,{elements:webPage(undefined,[menu,news(0)]),act(rows){rows.at(-1).value='Update';}});
 const args={action:'CLICK',element:menu.id};
 const r=JSON.parse((await f.run(args)).content);assert.equal(r.feedback.ax,'changed');assert.match(r.feedback.check,/Unverified/);
 assert((await f.run({...args,snapshot:r.fresh.snapshot})).isError);assert.equal(f.actions().length,1);
 const g=await safari(t,{elements:webPage(undefined,[menu]),act(rows){rows.push({id:'g',parent:'old',role:'Group'},{id:'hidden',parent:'g',role:'StaticText',value:'12-17'});},
  change(rows,n){if(n===3)return schedule();}});
 const seen=JSON.parse((await g.run({...args,expect:'12-17'})).content);
 assert.equal(seen.feedback.delayed,true);assert(seen.fresh.elements.some(e=>e.id==='date'));assert.equal(g.actions().length,1);
});

test('Safari trims large pages, ranks the actual target above background matches, and never grants an omitted ID',async t=>{
 const clutter=Array.from({length:100},(_,i)=>({id:`link${i}`,role:'Link',name:'Very long story about 12-17 '+i,actions:['CLICK']}));
 const f=await safari(t,{elements:webPage(undefined,[menu,...clutter]),act(){
  const r=webPage('https://nba.hupu.com/schedule',[...clutter,{id:'date',role:'StaticText',value:'12-17'}],'table');
  r.find(e=>e.id==='old').name='inactive 12-17';return r;
 }});
 assert.equal(f.initial.projection,'main+fields');assert(f.initial.omitted>70);
 assert(f.initial.elements.some(e=>e.id==='url'));assert(f.initial.elements.some(e=>e.id==='schedule'));
 const r=await f.run({action:'NAVIGATE',element:'schedule',route:[publicRoute.route[2]]});assert(!r.isError,r.content);
 const {fresh,status}=JSON.parse(r.content);assert.equal(status,'dispatched');
 assert.equal(fresh.elements[0].id,'date');assert(!r.content.includes('inactive'));
 assert(Buffer.byteLength(JSON.stringify(fresh.elements))<3100);assert(!fresh.elements.some(e=>e.id==='link99'));
 assert((await f.run({action:'CLICK',element:'link99',snapshot:fresh.snapshot})).isError);
 const explicit=JSON.parse((await f.invoke('observe',{query:'story about 12-17 99'})).content);
 assert.deepEqual(explicit.elements.map(e=>e.id),['link99']);assert.equal(f.actions().length,1);
});

test('Safari-only filtering leaves other applications intact; composite headings remain searchable',async t=>{
 const tab=[button,{id:'tabs',role:'TabGroup',name:'Tab Bar'},{id:'tab',parent:'tabs',role:'Tab'}];
 const f=await session(t,{elements:tab,call(name){if(name==='act')return reply({status:'done',fresh:view('latest',tab.map(e=>e.id==='tab'?{...e,name:'导出完成'}:e))});}});
 const data=JSON.parse((await f.invoke('act',{...click,snapshot:f.snapshot,expect:'导出完成'})).content);
 assert.equal(data.feedback.expect,'appeared');
 const g=await safari(t,{elements:webPage(undefined,[{id:'title',role:'Heading',name:'NBA 赛程'},
  {id:'t1',parent:'title',role:'StaticText',value:'NBA'},{id:'t2',parent:'title',role:'StaticText',value:'赛程'}])});
 const text=JSON.parse((await g.invoke('observe',{textOnly:true,query:'NBA 赛程'})).content);
 assert.deepEqual(text.lines,['NBA 赛程']);
});

test('Safari hides inactive tabs in fallback receipts and preserves AX text and composite row contents',async t=>{
 const f=await safari(t,{elements:home(),act(){const rows=home(Array.from({length:32},(_,i)=>({...news(i),id:'n'+i})));
  rows.find(e=>e.id==='url').focused=true;rows.find(e=>e.id==='old').actions=['CLICK'];return rows;
 }});
 const data=JSON.parse((await f.run({action:'CLICK',element:channel.id})).content);
 assert(!data.fresh.elements.some(e=>e.id==='old'));
 const g=await safari(t,{elements:webPage(undefined,[{id:'row',role:'AXRow'},
  {id:'cell',role:'AXCell',name:'湖人 vs 森林狼',parent:'row'},...['湖人','vs','森林狼'].map((value,i)=>({id:`s${i}`,role:'StaticText',value,parent:'cell'})),
  {id:'score',role:'AXStaticText',name:'比分',value:'102–98',parent:'row'}])});
 const text=JSON.parse((await g.invoke('observe',{textOnly:true,query:'102–98'})).content);
 assert.deepEqual(text.lines,['湖人 vs 森林狼 102–98']);
});

test('Safari textOnly groups accessible rows, omits hidden/editable data and revokes previously offered controls',async t=>{
 const f=await safari(t,{elements:webPage(undefined,[menu,{id:'row',role:'Row'},
  {id:'time',role:'StaticText',value:'10:30',parent:'row'},
  {id:'a',role:'Link',name:'湖人',parent:'row'},{id:'dup',parent:'a',role:'StaticText',value:'湖人'},
  {id:'vs',role:'StaticText',value:' vs ',parent:'row'},{id:'b',role:'Link',name:'森林狼',parent:'row'},
  {id:'edit',role:'TextArea',actions:['TYPE_TEXT']},{id:'secret',role:'StaticText',parent:'edit',value:'private'},
  {id:'sub',role:'WebArea'},{id:'ad',parent:'sub',role:'StaticText',value:'ad'},
  {id:'huge',role:'StaticText',value:'x'.repeat(8193)},{id:'end',role:'StaticText',value:'下一天'}])});
 const data=JSON.parse((await f.invoke('observe',{textOnly:true})).content);
 assert.deepEqual(data.lines,['赛程表','10:30 湖人 vs 森林狼','下一天']);assert.equal(data.omitted,1);assert.deepEqual(data.elements,[]);
 assert((await f.run({action:'CLICK',element:'schedule',snapshot:data.snapshot})).isError);
 const filtered=JSON.parse((await f.invoke('observe',{textOnly:true,query:'湖人'})).content);
 assert.deepEqual(filtered.lines,['10:30 湖人 vs 森林狼']);assert.equal(f.actions().length,0);
 assert(!f.calls.some(c=>c.name==='screenshot'));
});

test('Safari search requires a verified initial page and rejects a competing action around a nested Enter hint',async t=>{
 for(const mode of ['redirect','unsafe','normal']){
  const fields=webPage('https://www.baidu.com',[searchBox,searchButton]);
  if(mode==='redirect'){
   Object.assign(fields.find(e=>e.id==='box'),{role:'TextField',name:'Search',focused:false});fields.find(e=>e.id==='url').focused=true;
  }
  const f=await safari(t,{elements:fields,act(rows,a){
   if(a.key)return results();
   Object.assign(rows.find(e=>e.id==='box'),{value:a.value,focused:true});
   if(mode==='redirect'){Object.assign(rows.find(e=>e.id==='url'),{value:'https://other.org',focused:false});return;}
   rows.pop();rows.push({id:'h',role:'Group',parent:'web'},{id:'hint',role:'StaticText',parent:'h',value:'请按“回车”键发起检索'});
   if(mode==='unsafe')rows.push({id:'send',role:'Button',name:'Send',parent:'h',actions:['CLICK']});
  }});
  const r=await f.run({action:'PLAN',steps:searchPlan});
  assert.equal(f.actions().some(a=>a.key==='ENTER'),mode==='normal',mode);
  if(mode==='normal')assert.equal(JSON.parse(r.content).status,'dispatched');else assert(r.isError || JSON.parse(r.content).status==='stopped');
 }
});

test('PLAN compiles the full tail, rebinds only fresh snapshots, returns a compact receipt and never grants hidden IDs',async t=>{
 const f=await plannedWindow(t);
 for(const invalid of [[...navigate,{action:'WAIT'}],[navigate[0],{...navigate[1],element:'phantom'}],[...navigate.slice(0,2),{...navigate[2],expect:' '}],Array(7).fill({action:'SCROLL',direction:'DOWN'}),[...navigate.slice(0,2),{...navigate[2],key:'DELETE'}]]){
  assert((await f.plan(invalid)).isError);
 }
 assert.equal(f.actions().length,0);
 const result=await f.plan();assert(!result.isError,result.content);
 const {receipts,status,fresh}=JSON.parse(result.content);
 assert.equal(status,'dispatched');assert.deepEqual(receipts.map(r=>r.action),navigate.map(s=>s.action));
 assert.deepEqual(f.actions().map(a=>a.snapshot),['v2','v4','v6']);
 assert.deepEqual(f.actions().map(a=>a.settle),[true,false,true]);
 assert.deepEqual(f.calls.filter(c=>c.name==='settle').map(c=>c.args),[{snapshot:'v4',reaction_s:0.3,quiet_s:0.08,timeout_s:1}]);
 assert.equal(receipts[1].timing.settle_ms,80);
 assert.equal(f.calls.filter(c=>c.name==='apps').length,4);
 assert.equal(fresh.omitted,120);assert(fresh.elements.some(e=>e.name==='New page'));
 assert(fresh.elements.some(e=>e.id==='tab2' && e.value===true));assert(result.content.length<2200);
 assert((await f.invoke('act',{action:'CLICK',element:'row20',snapshot:fresh.snapshot})).isError);
 assert.equal(f.actions().length,3);
});

test('PLAN requires a newly selected Safari tab, not just focus in an empty field',async t=>{
 for(const change of [tabs=>{tabs.pop();tabs[1].value=true;},tabs=>{tabs[2].value=false;tabs[1].value=true;}]) {
  const f=await plannedWindow(t,{respond(a,field,extra,tabs){if(a.hotkey)change(tabs);}});
  assert.equal(JSON.parse((await f.plan()).content).status,'stopped');assert.equal(f.actions().length,1);
 }
});

test('PLAN never crosses forms, but can fill two originally offered fields even in a large form',async t=>{
 for(const shared of [false,true]) {
  const fields=Array.from({length:60},(_,i)=>({...addressField,id:'f'+i,name:'Long field label '+i,parent:shared?'form':'form'+i}));
  const f=await session(t,{elements:fields,call(name,a){
   if(name==='act'){
    fields.find(e=>e.id===a.element).value=a.value;
    return reply({status:'done',fresh:view('filled',fields.map(e=>({...e})))});
   }
  }});
  const r=await f.invoke('act',{snapshot:f.snapshot,action:'PLAN',steps:['f0','f59'].map(element=>({action:'SET_VALUE',element,value:'ok'}))});
  assert.equal(f.calls.filter(c=>c.name==='act').length,shared?2:0);
  if(shared)assert.equal(JSON.parse(r.content).status,'dispatched');else assert(r.isError);
 }
});

test('a queued lease cannot expose a view under a replaced policy even before watcher notification',async t=>{
 const {service,file,calls}=fixture(t);const owner=Symbol(),next=Symbol();await service.acquire(owner,'com.test.App',100);
 const pending=service.acquire(next,'com.test.App',100);const rejected=assert.rejects(pending,/cancelled/);
 writeDesktopSettings(file,readDesktopSettings(file),readDesktopState(file).revision);
 await service.finish(owner);await rejected;
 assert.equal(calls.filter(c=>c.name==='observe').length,1);
});

test('an observation already in flight when the policy changes cannot return its controls',async t=>{
 let replace=false;
 const {service,file}=fixture(t,{call:name=>{
  if(replace && name==='observe') writeDesktopSettings(file,readDesktopSettings(file),readDesktopState(file).revision);
 }});
 const owner=Symbol();await service.acquire(owner,'com.test.App',100);replace=true;
 await assert.rejects(service.call(owner,'observe',{}),/cancelled/);
});

test('PLAN stops on unverified effects, redirection, loss of focus, changed input value or a dialog, without replay',async t=>{
 for(const [count,respond] of [[1,()=>({status:'stale'})],[1,()=>({settled:{timed_out:true}})],[1,()=>({fresh:undefined})],
   [1,(_,field)=>{field.parent='other';}],[1,(_,field,extra)=>{extra.push({id:'modal',role:'Sheet'});}],
   [2,(a,field)=>{if(a.value)field.focused=false;}],[2,(a,field)=>{if(a.value)field.value='different';}]]){
  const f=await plannedWindow(t,{respond});const result=await f.plan();assert(!result.isError,result.content);
  const data=JSON.parse(result.content);assert.equal(data.status,'stopped');assert.equal(data.remaining,3-count);assert.equal(f.actions().length,count);
 }
});

test('FIND searches locally first and offers only the rechecked selection',async t=>{
 for (const enabled of [false,true]) {
  const f=await plannedWindow(t,{planner:enabled?()=>{throw Error('Unexpected planner');}:undefined});
  const result=await f.invoke('act',{snapshot:f.snapshot,action:'FIND',query:'Sample link 20'});
  assert(!result.isError,result.content);
  const {status,requests,fresh}=JSON.parse(result.content);
  assert.equal(status,'match');assert.equal(requests,0);assert.deepEqual(fresh.elements.map(e=>e.id),['row20']);
  assert.equal(f.calls.filter(c=>c.name==='observe').length,2,'one acquisition and one recheck, no duplicate read');
  assert((await f.invoke('act',{snapshot:fresh.snapshot,action:'CLICK',element:'row1'})).isError);
  assert.equal(f.actions().length,0);
 }
});

test('FIND streams a complete scroll while the model is still responding and stops on a local match',async t=>{
 let release; const done=new Promise(r=>release=r);let early=false;
 const f=await plannedWindow(t,{planner:selection=>async (context,signal,emit)=>{
  assert.equal(selection,'current');assert.equal(signal.aborted,false);
  const payload=JSON.parse(context);assert.equal(payload.labels.length,64);assert(!context.includes('row20'));
  emit('DO');await tick();assert.equal(f.actions().length,0);emit('WN\n');
  await Promise.race([done,new Promise(r=>setTimeout(r,300))]);early=f.actions().length===1;
 },respond(a,field,extra){extra.push({id:'found',name:'Scoreboard',actions:['CLICK']});release();}});
 const result=await f.invoke('act',{snapshot:f.snapshot,action:'FIND',query:'Scoreboard'});
 assert(!result.isError,result.content);const data=JSON.parse(result.content);
 assert(early);assert.equal(data.requests,1);assert.equal(data.scrollAttempts,1);assert.equal(data.status,'match');
 assert.equal(data.id,'found');assert.deepEqual(f.actions().map(a=>a.direction),['DOWN']);
});

test('FIND cancels remaining model generation on a local hit, checking again before offering it', {timeout:2500},async t=>{
 for(const changed of [true,false]){
  let cut=false;
  const f=await plannedWindow(t,{planner:()=>async(_,signal,emit)=>{
   emit('DOWN\n');await new Promise(r=>signal.addEventListener('abort',r,{once:true}));cut=true;signal.throwIfAborted();
  },respond(a,field,extra){extra.push({id:'found',name:'Scoreboard',actions:['CLICK']});},
  observe:field=>{if(changed && cut)field.name='Changed';}});
  const result=await f.invoke('act',{snapshot:f.snapshot,action:'FIND',query:'Scoreboard'});
  assert(!result.isError,result.content);const data=JSON.parse(result.content);
  assert(cut);assert.equal(data.status,changed?'stopped':'match');assert.equal(data.id,changed?undefined:'found');
  assert.deepEqual(f.actions().map(a=>a.direction),['DOWN']);
 }
});

test('FIND accepts only complete navigation lines, stops a queued suffix at the match and never emits a click',async t=>{
 for(const [commands,sent,status] of [['DOWN\nDOWN\nDOWN',2,'match'],['DO',0,'stopped'],['CLICK 1',0,'stopped'],['SHOW 3',0,'candidate'],['SHOW 65',0,'stopped'],['SHOW 1\nUP',0,'stopped']]) {
  let n=0;
  let chosenLabel;
  const f=await plannedWindow(t,{planner:()=>async(context,s,emit)=>{
   chosenLabel=JSON.parse(context).labels[2];emit(commands);
  },respond(a,field,extra){
   extra.push({id:'hit'+ ++n,name:n===2?'Result page':'Moving'});
  }});
  const r=await f.invoke('act',{snapshot:f.snapshot,action:'FIND',query:'Result page'});
  assert(!r.isError,r.content);const d=JSON.parse(r.content);
  assert.equal(d.status,status,r.content);assert.equal(f.actions().length,sent);assert(f.actions().every(a=>a.action==='SCROLL'));
  if (d.status==='candidate') {
   assert.equal(chosenLabel,'Sample link 1'); // the Safari tab strip is first
   assert.equal(d.id,'row1');assert.deepEqual(d.fresh.elements.map(e=>e.name),[chosenLabel]);
  }
 }
});

test('FIND stops the planner on a changed AX view without waiting for a model command', {timeout:3500},async t=>{
 let moved=false;
 const f=await plannedWindow(t,{planner:()=>async(_,signal)=>{
  moved=true;
  await new Promise(r=>signal.addEventListener('abort',r,{once:true}));
 },observe:field=>{if(moved) field.name='Different';}});
 const r=await f.invoke('act',{snapshot:f.snapshot,action:'FIND',query:'missing'});
 assert(!r.isError,r.content);assert.match(JSON.parse(r.content).reason,/Window changed/);
 assert.equal(f.actions().length,0);assert(!f.calls.some(c=>c.name==='screenshot'));
});

test('FIND excludes labels under nested editable and sensitive containers from Quick Find',async t=>{
 let input;
 const f=await plannedWindow(t,{planner:()=>async (context,signal,delta)=>{input=context;delta('STOP');},
  observe(field,extra){if(!extra.length)extra.push({id:'group',role:'Group',parent:field.id},
   {id:'draft',parent:'group',name:'Private text',role:'StaticText'},
   {id:'secret',role:'SecureTextField'},{id:'hint',parent:'secret',role:'StaticText',name:'Private hint'});}});
 const r=await f.invoke('act',{snapshot:f.snapshot,action:'FIND',query:'News'});
 assert(!r.isError,r.content);assert.match(input,/Sample link/);assert.doesNotMatch(input,/Private/);
});

test('PLAN does not submit an unchanged native input just because it acquired focus',async t=>{
 const field={...addressField,value:typeAndEnter[0].value};
 const f=await session(t,{elements:[field],call(name,a){if(name==='act'){
  field.focused=true;return reply({status:'done',fresh:view('edited',[{...field}])});
 }}});
 const r=await f.invoke('act',{snapshot:f.snapshot,action:'PLAN',steps:typeAndEnter});
 assert(!r.isError,r.content);assert.equal(JSON.parse(r.content).status,'stopped');
 assert.deepEqual(f.calls.filter(c=>c.name==='act').map(c=>c.args.action),['SET_VALUE']);
});

test('Safari background tab changes alone cannot validate an Enter without expect',async t=>{
 for(const mode of ['background','key-order']){
  const f=await safari(t,{elements:home(),act(rows){
   if(mode==='key-order')return rows.map(row=>Object.fromEntries(Object.entries(row).reverse()));
   rows.find(e=>e.id==='old').name='background';return rows;
  }});
  const enter={action:'PRESS_KEY',key:'ENTER'},r=await f.run(enter);assert(!r.isError,r.content);
  const data=JSON.parse(r.content);assert(data.feedback.check,mode);
  const again=await f.run({...enter,snapshot:data.fresh.snapshot});assert(again.isError);assert.match(again.content,/unverified/i);
  assert.equal(f.actions().length,1);
 }
});

test('FIND rejects a quick stale selection and never exposes an editable name or value to the planning model',async t=>{
 let changed=false,context;
 const f=await plannedWindow(t,{planner:()=>async (input,signal,delta)=>{context=input;changed=true;delta('SHOW 2');},
  observe:field=>{field.name=changed?'Manual change':'Name of input';field.value='Do not forward';}});
 const r=await f.invoke('act',{snapshot:f.snapshot,action:'FIND',query:'News'});
 assert.doesNotMatch(context,/Name of input|Do not forward/);
 assert(!r.isError,r.content);const data=JSON.parse(r.content);
 assert.equal(data.status,'stopped');assert.equal(data.id,undefined);assert.equal(f.actions().length,0);
});

test('FIND cancels with the owning task and cannot issue a late scroll',async t=>{
 let ready, emit;const entered=new Promise(r=>ready=r);
 const f=await plannedWindow(t,{planner:()=>async (_context,signal,delta)=>{
  emit=delta;ready(signal);await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
 }});
 const work=f.invoke('act',{snapshot:f.snapshot,action:'FIND',query:'missing'});
 const signal=await entered;await f.invoke('finish');assert(signal.aborted);
 assert((await work).isError);assert.throws(()=>emit('DOWN\n'));assert.equal(f.actions().length,0);
});

test('PLAN never submits after an unsettled edit, redirected window or late manual change',async t=>{
 for(const settle of [{settled:{timed_out:true}},{settled:{cancelled:true}},{window_id:200,elements:[{id:'foreign',name:'PRIVATE'}]}]) {
  const f=await plannedWindow(t,{settle});const r=await f.plan();
  assert(r.isError || JSON.parse(r.content).status==='stopped');assert.doesNotMatch(r.content,/PRIVATE/);
  assert.equal(f.actions().length,2);assert.equal(f.calls.filter(c=>c.name==='settle').length,1);
 }
 let edited=false;
 const f=await plannedWindow(t,{respond:a=>{if(a.value)edited=true;},observe:field=>{if(edited)field.value='manual';}});
 const r=await f.plan();const data=JSON.parse(r.content);assert.equal(data.status,'stopped');
 assert.equal(data.receipts[2].feedback.input,'not_sent');assert.equal(f.actions().length,2);
});

test('PLAN checks live consent per step and stops at refusal with a partial receipt',async t=>{
 let enabled=true,prompts=0;
 const f=await plannedWindow(t,{respond(){enabled=false;},auto:()=>enabled,approve(){prompts++;return {decision:{outcome:'denied'}};}});
 const result=await f.plan();assert(result.isError);assert.match(result.content,/step 3; 2 previous dispatches/);assert.equal(prompts,1);
 assert.equal(f.actions().length,2);assert.equal((await f.service.status()).busy,false);
});

test('expect checks a delayed, same-window AX result exactly once without replaying input',async t=>{
 const f=await session(t,{call(name,args){
  if(name==='act')return reply({status:'done',fresh:view('post'),settled:{reacted:false,timed_out:false}});
  if(name==='settle')return reply({...view('late',[{id:'text',name:'Ready now'}]),settled:{reacted:true,timed_out:false}});
 }});
 const r=await f.invoke('act',{...click,snapshot:f.snapshot,expect:'Ready now'});
 assert(!r.isError,r.content);
 const {feedback,fresh}=JSON.parse(r.content);
 assert.deepEqual(feedback,{input:'sent',ax:'changed',expect:'appeared',delayed:true});
 assert.equal(fresh.snapshot,'late');
 assert.deepEqual(f.calls.filter(c=>c.name==='settle').map(c=>c.args),[{snapshot:'post',reaction_s:0.65,quiet_s:0.12,timeout_s:0.9}]);
 const sent=f.calls.filter(c=>c.name==='act');assert.equal(sent.length,1);assert(!('expect' in sent[0].args));
});

test('stale, pre-existing, missing, timed out and already visible results do not prove completion',async t=>{
 for(const [status,fresh,settled,expected] of [
  ['stale',view('new'),undefined,'unverified'],['changed',view('new'),undefined,'unverified'],
  ['done',view('new'),undefined,'already_visible'],['done',undefined,undefined,'unverified'],
  ['done',view('new'),{timed_out:true},'unverified'],['done',view('new',[]),undefined,'not_seen']]){
  const f=await session(t,{call:name=>name==='act'?reply({status,fresh,settled}):name==='settle'?reply(view('later',[])):undefined});
  const r=await f.invoke('act',{...click,snapshot:f.snapshot,expect:'Preview'});
  const {feedback}=JSON.parse(r.content);
  assert.equal(feedback.input,status==='done'?'sent':'not_sent');assert.equal(feedback.expect,expected);assert.ok(feedback.check);
  assert.equal(f.calls.filter(c=>c.name==='settle').length,expected==='not_seen'?1:0);
  if(!fresh){assert((await f.invoke('act',{snapshot:f.snapshot,action:'PRESS_KEY',key:'TAB'})).isError);assert.equal(f.calls.filter(c=>c.name==='act').length,1);}
 }
});

test('unverified duplicates remain blocked through query and new snapshot IDs, then release the task',async t=>{
 const f=await session(t,{call:name=>name==='act'?reply({status:'done',fresh:view('post')}):undefined});
 const r=await f.invoke('act',{...click,snapshot:f.snapshot});
 assert.equal(JSON.parse(r.content).feedback.ax,'unchanged');
 const after=JSON.parse((await f.invoke('observe',{query:'Pre'})).content);
 for(let i=0;i<2;i++){
  const blocked=await f.invoke('act',{...click,snapshot:after.snapshot,expect:'something else'});
  assert(blocked.isError);assert.match(blocked.content,/unverified/i);
 }
 assert.equal(f.calls.filter(c=>c.name==='act').length,1);
 assert.equal((await f.service.status()).busy,false);
});

test('only offered controls from the latest projection can act, even if the driver knows a hidden ID',async t=>{
 const f=await session(t,{elements:[button,{...button,id:'other',name:'Send'}]});
 const latest=JSON.parse((await f.invoke('observe',{query:'Preview'})).content);
 assert.deepEqual(latest.elements,[button]);
 for(const bad of [{...click,snapshot:f.snapshot},{...click,element:'other'}, {...click,extra:'yes'}, {...click,key:'ENTER'},
  {action:'HOTKEY',hotkey:'MOD+MOD+S'}, {action:'SCROLL',direction:'SIDEWAYS'}]){
  assert((await f.invoke('act',{snapshot:latest.snapshot,...bad})).isError);
 }
 assert(!f.calls.some(c=>c.name==='act'));assert.equal(f.approvals(),1);
 assert(!(await f.invoke('act',{...click,snapshot:latest.snapshot})).isError);
});

test('risk checks ignore permanent app grants, never expose field values, and denial releases',async t=>{
 const prompts=[];
 const f=await session(t,{elements:[{...button,name:'发\u200b送',value:'private-draft'}],hostApprove:async r=>{r.remember();return true;},
  approve:p=>{prompts.push(p);return {decision:{outcome:'denied'}};}});
 assert.equal(f.service.desktopApproval('com.test.App').approved,true);
 const denied=await f.invoke('act',{...click,snapshot:f.snapshot});
 assert(denied.isError);assert.equal(prompts.length,1);
 const prompt=prompts[0];assert.equal(prompt.manualOnly,true);assert.equal(prompt.explicit,true);
 assert.match(prompt.description,/发送/);assert.match(prompt.description,/Window 100/);assert(!JSON.stringify(prompt).includes('private-draft'));
 assert(!f.calls.some(c=>c.name==='act'));assert.equal((await f.service.status()).busy,false);
});

test('changed label or focus during review cancels dispatch even with identical AX IDs',async t=>{
 for(const name of ['Send','Preview']){
  const controls=[{...button,name}];let reads=0;
  const f=await session(t,{elements:controls,call:n=>n==='observe'&&++reads===2?reply(view('different',[{...button,name:'Delete'}])):undefined});
  const result=await f.invoke('act',{...click,snapshot:f.snapshot});
  assert.equal(JSON.parse(result.content).feedback.input,'not_sent');
  assert(!f.calls.some(c=>c.name==='act'));assert.equal(f.approvals(),name==='Send'?2:1);
 }
});

test('stop and explicit finish cancel a pending one-shot approval without waiting for a late answer',async t=>{
 for(const stop of ['stop','finish']){
  let enter,approve;const ready=new Promise(r=>enter=r);
  const f=await session(t,{elements:[{...button,name:'Delete'}],hostApprove:async()=>true,
   approve:p=>new Promise(r=>{approve=r;enter(p.signal);})});
  const pending=f.invoke('act',{...click,snapshot:f.snapshot});const signal=await ready;
  assert((await f.invoke('observe')).isError);
  if(stop==='stop')await f.service.stop();else await f.invoke('finish');
  assert(signal.aborted);assert((await pending).isError);
  approve({decision:{outcome:'approved'}});await tick();
  assert(!f.calls.some(c=>c.name==='act'));assert.equal(f.calls.filter(c=>c.name==='release').length,1);
 }
});

test('secure values stay out of AX results, control characters and unfocused raw text never reach the driver',async t=>{
 const field={id:'input',role:'TextField',name:'Password',value:'PRIVATE',actions:['TYPE_TEXT','SET_VALUE'],focused:true};
 const f=await session(t,{elements:[field]});
 assert(!JSON.stringify(f.initial).includes('PRIVATE'));
 assert((await f.invoke('act',{snapshot:f.snapshot,action:'SET_VALUE',element:field.id,value:'test'})).isError);
 assert(!f.calls.some(c=>c.name==='act'));
 for(const text of ['ok','two\nlines','line\u0000','tab\tenter']){
  const g=await session(t,{elements:[{...field,name:'Search',focused:false}]});
  await g.invoke('screenshot',{snapshot:g.snapshot});
  assert((await g.invoke('pointer',{snapshot:g.snapshot,operation:'type_text',text})).isError);
  assert(!g.calls.some(c=>c.name==='type_text'));
 }
});

test('initial and delayed observations validate PID and window before exposing anything',async t=>{
 for(const bad of [{pid:11},{window_id:200}]){
  const leaked={...view('wrong',[{id:'private',name:'SECRET'}]),...bad};
  const {service}=fixture(t,{call:name=>name==='observe'?reply(leaked):undefined});
  await assert.rejects(service.acquire(Symbol(),'com.test.App',100),/window changed/);
  const f=await session(t,{call:name=>name==='settle'?reply(leaked):undefined});
  const result=await f.invoke('act',{...click,snapshot:f.snapshot,expect:'next'});
  assert(result.isError);assert.doesNotMatch(result.content,/SECRET/);assert.equal(f.calls.filter(c=>c.name==='act').length,1);
 }
});

test('optional change watch samples only the selected window, stops at a changed frame and cancels without a late capture',async t=>{
 let captures=0;
 const f=await session(t,{call:name=>{
  if(name!=='screenshot')return;
  const image=imageReply({width:1000,height:600,scale:2,window_id:100});
  if(++captures>=3)image.content[0].data='iVBORw0KGgoA';return image;
 }});
 const shot=opts=>f.invoke('screenshot',{snapshot:f.snapshot,...opts});
 for(const bad of [{waitMs:1},{waitMs:1001,ifChanged:true}])assert((await shot(bad)).isError);
 assert.equal(captures,0);assert.equal((await shot({})).content[0].type,'image');
 const changed=await shot({waitMs:650,ifChanged:true});assert.equal(changed.content[0].data,'iVBORw0KGgoA');assert.equal(captures,3);
 const pending=shot({waitMs:1000,ifChanged:true});await tick();await f.invoke('finish');assert((await pending).isError);assert.equal(captures,4);
});

test('ifChanged compares real captures within the lease, without granting blind input',async t=>{
 const f=await session(t);const snapshot=f.snapshot;
 const shot=()=>f.invoke('screenshot',{snapshot,ifChanged:true});
 assert.equal((await shot()).content[0].type,'image');
 const same=await shot();assert.equal(JSON.parse(same.content).image,'unchanged');
 assert((await f.invoke('pointer',{snapshot,operation:'click_at',x:1,y:2})).isError);
 assert.equal(f.calls.filter(c=>c.name==='screenshot').length,2);assert(!f.calls.some(c=>c.name==='click_at'));
 await f.invoke('finish');
 const next=await f.invoke('start',{bundleId:'com.test.App',windowId:100,goal:'Again'});
 const fresh=await f.invoke('screenshot',{snapshot:JSON.parse(next.content).snapshot,ifChanged:true});
 assert.equal(fresh.content[0].type,'image');
});

test('native inspect reuses the last PNG and maps zoomed pixels back through the window scale once', {skip:process.platform!=='darwin'},async t=>{
 // 6x4 synthetic RGB grid. No screen access, even on a machine with recording enabled.
 const png='iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAIAAAAiZtkUAAAAGElEQVR4nGNkYEiRY2BARiwMRgxogDghAFqoAZ6UrINZAAAAAElFTkSuQmCC';
 const f=await session(t,{call:name=>name==='screenshot'?{...reply({screenshot:{window_id:100,width:6,height:4,scale:2}}),content:[{type:'image',mimeType:'image/png',data:png}]}:undefined});
 const {snapshot}=f;
 const region={x:2,y:1,width:3,height:2,zoom:4};
 assert((await f.invoke('screenshot',{snapshot,region})).isError);
 await f.invoke('screenshot',{snapshot});
 assert((await f.invoke('screenshot',{snapshot,region:{...region,width:5}})).isError);
 const zoom=await f.invoke('screenshot',{snapshot,region});assert(!zoom.isError,zoom.content);
 const out=Buffer.from(zoom.content[0].data,'base64');assert.deepEqual([out.readUInt32BE(16),out.readUInt32BE(20)],[12,8]);
 const meta=JSON.parse((await f.invoke('observe')).content).lastScreenshot;
 assert.deepEqual([meta.snapshot,meta.width,meta.height,meta.scale],[snapshot,12,8,8]);
 const input={snapshot,operation:'click_at',x:8,y:4};
 assert(!(await f.invoke('pointer',input)).isError);assert((await f.invoke('pointer',input)).isError);
 const points=f.calls.filter(c=>c.name==='click_at').map(c=>[c.args.x,c.args.y]);assert.deepEqual(points,[[2,1]]);
 assert.equal(f.calls.filter(c=>c.name==='screenshot').length,1);
 const {WindowLoop}=await import('../dist/window-loop.js');
 const signal=new AbortController().signal;
 const loop=new WindowLoop(signal,'crop',async()=>({...reply({screenshot:{width:6,height:4,scale:2}}),content:[{type:'image',mimeType:'image/png',data:png}]}),async()=>true,'com.test.App');
 let now=0;t.mock.method(performance,'now',()=>now);
 await loop.screenshot(snapshot,undefined,false,signal);
 now=29999;const pending=loop.screenshot(snapshot,region,false,signal);now=30001;
 await assert.rejects(pending,/screenshot/i);
});

test('editor clicks confirm unique focus, settle once on delay and never replay',async t=>{
 const field={id:'draft',role:'TextArea',name:'Draft',actions:['CLICK','TYPE_TEXT']};
 const focused={...field,focused:true};
 for(const [first,last,expected] of [[[focused],null,'verified'],[[field],[focused],'verified'],[[field],[field],'pending'],[[focused,{...focused,id:'other'}],null,'conflict'],[[{...focused,id:'other'}],null,'conflict']]){
  const f=await session(t,{elements:[field],call:name=>name==='act'?reply({status:'done',fresh:view('post',first)}):name==='settle'?reply(view('later',last)):undefined});
  const r=await f.invoke('act',{snapshot:f.snapshot,action:'CLICK',element:'draft'});
  assert(!r.isError,r.content);const info=JSON.parse(r.content).feedback;
  assert.equal(info.editorFocus,expected);assert.equal(Boolean(info.check),expected!=='verified');
  assert.equal(f.calls.filter(c=>c.name==='act').length,1);assert.equal(f.calls.filter(c=>c.name==='settle').length,last?1:0);
 }
});

test('raw typing refuses a focus change inside the dispatch lock',async t=>{
 const editor={id:'draft',role:'TextArea',focused:true,value:'',actions:['TYPE_TEXT']};
 let moved=false;
 const f=await session(t,{elements:[editor],call:name=>moved && name==='observe'?reply(view('changed',[{...editor,id:'other'}])):undefined});
 const shot=await f.invoke('screenshot',{snapshot:f.snapshot});assert(!shot.isError,shot.content);
 moved=true;
 const r=await f.invoke('pointer',{snapshot:f.snapshot,operation:'type_text',text:'hello'});
 assert(!r.isError,r.content);assert.equal(JSON.parse(r.content).feedback.input,'not_sent');
 assert(!f.calls.some(c=>c.name==='type_text'));
});

test('editor receipts require the same field, not a changed sidebar or shifted focus',async t=>{
 const editor={id:'draft',role:'TextArea',focused:true,value:'ab',actions:['TYPE_TEXT']};
 for(const [patch,expected] of [[{value:'a中文b'},'verified'],[{},'unverified'],[{value:'a中文b',focused:false},'unverified'],[{id:'other',value:'中文'},'unverified']]){
  const elements=[editor];
  const f=await session(t,{elements,call:name=>name==='type_text'?reply({status:'done',fresh:view('after',[{...editor,...patch},{id:'news',role:'StaticText',name:'中文'}])}):undefined});
  const shot=await f.invoke('screenshot',{snapshot:f.snapshot});assert(!shot.isError,shot.content);
  const r=await f.invoke('pointer',{snapshot:f.snapshot,operation:'type_text',text:'中文'});
  assert(!r.isError,r.content);assert.equal(JSON.parse(r.content).feedback.textEcho,expected);
  assert.equal(f.calls.filter(c=>c.name==='type_text').length,1);
 }
});

test('unverified text cannot be repeated in the same field by switching to raw input',async t=>{
 const elements=[{id:'search',role:'SearchField',name:'Search',actions:['TYPE_TEXT','SET_VALUE'],focused:true}];
 const f=await session(t,{elements,call:name=>name==='act'?reply({status:'done',fresh:view('after',elements)}):undefined});
 const first=await f.invoke('act',{snapshot:f.snapshot,action:'TYPE_TEXT',element:'search',value:'café'});
 assert(!first.isError,first.content);
 assert(!(await f.invoke('screenshot',{snapshot:'after'})).isError);
 const blocked=await f.invoke('pointer',{snapshot:'after',operation:'type_text',text:'cafe\u0301'});
 assert(blocked.isError);assert.match(blocked.content,/Duplicate/);assert(!f.calls.some(c=>c.name==='type_text'));
});

test('same key via a different tool cannot replay unverified input; approval uses current title',async t=>{
 const prompts=[];
 const f=await session(t,{hostApprove:async()=>true,approve:p=>{prompts.push(p);return {decision:{outcome:'approved'}};},
  call:name=>name==='act'?reply({status:'done',fresh:view('new')}):undefined});
 const sent=await f.invoke('act',{snapshot:f.snapshot,action:'PRESS_KEY',key:'ENTER'});
 assert(!sent.isError,sent.content);
 await f.invoke('screenshot',{snapshot:'new'});
 const blocked=await f.invoke('pointer',{snapshot:'new',operation:'press',keys:'ENTER'});
 assert(blocked.isError);assert(!f.calls.some(c=>c.name==='press'));
 assert.equal(prompts.length,1);assert.match(prompts[0].description,/Window 100 · Fixture/);
});

test('post-capture bounds verification counts against interactive screenshot age',async t=>{
 let now=0,pending=false;t.mock.method(performance,'now',()=>now);
 const f=await session(t,{call(name){
  if(name==='screenshot')pending=true;
  if(pending && name==='windows'){pending=false;now+=2100;}
 }});
 const shot=await f.invoke('screenshot',{snapshot:f.snapshot});assert(!shot.isError);assert.equal(now,2100);now+=28000;
 const r=await f.invoke('pointer',{snapshot:f.snapshot,operation:'scroll_at',x:20,y:20,dx:0,dy:-1});
 assert(r.isError,r.content);assert.match(r.content,/screenshot/i);assert(!f.calls.some(c=>c.name==='scroll_at'));
});
test('frame validity is checked after slow window discovery at input dispatch',async t=>{
 let now=0,armed=false;t.mock.method(performance,'now',()=>now);
 const f=await session(t,{call(name){if(armed && name==='windows')now+=200;}});
 await f.invoke('screenshot',{snapshot:f.snapshot});armed=true;now=29900;
 const r=await f.invoke('pointer',{snapshot:f.snapshot,operation:'scroll_at',x:20,y:20,dx:0,dy:-1});
 assert(r.isError,r.content);assert.match(r.content,/screenshot/i);assert(!f.calls.some(c=>c.name==='scroll_at'));
});
test('focused web canvas waits only for an exact return outside the click area',{skip:process.platform!=='darwin'},async t=>{
 // 200x32 black canvas, then one white pixel at x=180 or x=20.
 const base='iVBORw0KGgoAAAANSUhEUgAAAMgAAAAgCAIAAADYLaAmAAAAKklEQVR4nO3BMQEAAADCoPVPbQ0PoAAAAAAAAAAAAAAAAAAAAAAAAKAbA0sgAAE2Cz3IAAAAAElFTkSuQmCC';
 const far='iVBORw0KGgoAAAANSUhEUgAAAMgAAAAgCAIAAADYLaAmAAAAMElEQVR4nO3NAQkAAAwDoPUvvbcYHLSACQAAAAAAAANtFw0AAAAAAAAAAAAAAEDeO1c0Av7zAXysAAAAAElFTkSuQmCC';
 const near='iVBORw0KGgoAAAANSUhEUgAAAMgAAAAgCAIAAADYLaAmAAAAMElEQVR4nO3OMQEAAAwCIPuXdjHcAQlIAAAAAACAJ9quCwAAAAAAAAAAAAAAAJC5A/HfAv5o8vGhAAAAAElFTkSuQmCC';
 const elements=[{id:'web',role:'WebArea'},{id:'input',role:'TextArea',actions:['TYPE_TEXT'],focused:true},{id:'btn',role:'Button',name:'Delete'}];
 for(const [frames,change,clicks] of [[[base,far,base],false,1],[[base,near],false,0],[[base,far,far,far,far],false,0],[[base,far,base],true,0]]){
  let n=0;
  const f=await session(t,{elements,call(name){
   if(name==='observe'&&change&&n===3)return reply(view('changed',elements.slice(0,1)));
   if(name!=='screenshot')return;
   const r=imageReply({window_id:100,width:200,height:32,scale:2});r.content[0].data=frames[n++];return r;
  }});
  const snapshot=f.snapshot;await f.invoke('screenshot',{snapshot});
  const r=await f.invoke('pointer',{operation:'click_at',snapshot,x:20,y:10});
  assert.equal(n,frames.length,r.content);assert.equal(f.calls.filter(c=>c.name==='click_at').length,clicks,r.content);
 }
});

test('canvas consent is bound to the exact full image, even with unchanged AX and geometry',async t=>{
 for(const automatic of [false,true])for(const changed of [true,false]){
  let captures=0;
  const host=automatic?{canAutoApprove:()=>true,hostApprove:()=>assert.fail('unexpected approval')}:{};
  const f=await session(t,{...host,elements:[],call(name){
   if(name==='screenshot'){
    const r=imageReply({window_id:100,width:1000,height:600,scale:2});
    if(++captures===2 && changed)r.content[0].data='iVBORw0KGgoAAA==';return r;
   }
  }});
  const snapshot=f.snapshot;await f.invoke('screenshot',{snapshot});
  const result=await f.invoke('pointer',{operation:'click_at',snapshot,x:20,y:20});
  assert.equal(f.calls.filter(c=>c.name==='click_at').length,changed?0:1);
  assert.equal(captures,2);assert.equal(f.approvals(),automatic?0:2);
  if(changed){assert(result.isError);assert.match(result.content,/fresh screenshot/);assert(!result.content.includes('iVBOR'));}
 }
});

test('modern screenshot backend is opt-in and invalid configuration is rejected',t=>{
 const {file}=fixture(t);assert.equal(readDesktopSettings(file).captureBackend,undefined);
 const old=readDesktopSettings(file);writeDesktopSettings(file,{...old,captureBackend:'screencapturekit'},readDesktopState(file).revision);assert.equal(readDesktopSettings(file).captureBackend,'screencapturekit');
 assert.throws(()=>writeDesktopSettings(file,{...old,captureBackend:'screen'},readDesktopState(file).revision),/Invalid/);
});
