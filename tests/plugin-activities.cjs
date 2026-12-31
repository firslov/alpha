const test=require('node:test');
const assert=require('node:assert/strict');
const {once}=require('node:events');
const {env,Bridge,fs,path,root}=require('./harness.cjs');
test('activity hints are bounded, scoped, immutable and removed on disable',()=>{
 const {PluginActivities}=env().load('src/services/plugin-activities.ts');let valid=true,changes=0;
 const service=new PluginActivities((p,s)=>valid&&p==='p'&&s==='owner',()=>changes++),control=new AbortController(),api=service.bind('plugin',control.signal);
 const hint={id:'work',projectId:'p',sessionId:'owner',label:'验收中',state:'running'};
 api.replace([hint]);assert.equal(changes,1);api.replace([hint]);assert.equal(changes,1);
 hint.label='changed';assert.equal(service.list('p')[0].label,'验收中');
 service.list('p')[0].label='changed';assert.equal(service.list('p')[0].label,'验收中');
 assert.equal(service.list('other').length,0);assert.throws(()=>api.replace([{...hint,label:'x'.repeat(201)}]));
 valid=false;assert.equal(service.list('p').length,0);valid=true;
 const scoped=new PluginActivities((p,s)=>s===p+'-owner',()=>changes++);
 const both=scoped.bind('plugin',control.signal), hints=['p','q'].map(p=>({...hint,projectId:p,sessionId:p+'-owner'}));
 both.replace(hints);both.replace(hints);
 for(const h of hints)assert.equal(scoped.list(h.projectId)[0]?.sessionId,h.sessionId);
 assert.equal(changes,2,'an identical two-project snapshot must not cause another invalidation');
 control.abort();assert.equal(service.list('p').length,0);assert.throws(()=>api.replace([hint]));
});
test('desktop hints retain the publisher through collisions without adding it to shared text hints',()=>{
 const {PluginActivities,sharedActivities}=env().load('src/services/plugin-activities.ts');
 const service=new PluginActivities(()=>true,()=>{}),first=new AbortController();
 const hint={id:'a'.repeat(64),projectId:'p',sessionId:'owner',label:'build · 编译',state:'running'};
 for(const [id,controller] of [['one',first],['two',new AbortController()]]){
  service.bind(id,controller.signal).replace([{...hint,pluginId:'spoof'}]);
 }
 const list=()=>structuredClone(service.list('p'));
 assert.deepEqual(list(),['one','two'].map(pluginId=>({...hint,pluginId})));
 first.abort();assert.deepEqual(list(),[{...hint,pluginId:'two'}]);
 assert.deepEqual(structuredClone(sharedActivities(list(),new Set(['owner']))),[hint]);
});

test('resource summaries are attributed by the host, immutable and narrowed before sharing',()=>{
 const {PluginActivities,sharedActivities}=env().load('src/services/plugin-activities.ts');
 const h=new PluginActivities(()=>true,()=>{}),api=h.bind('my-plugin',new AbortController().signal);
 const v={id:'board',projectId:'p',sessionId:'owner',state:'progress',label:'private totals',pluginId:'other',progress:{resourceId:'board',running:2,confirmation:2,approvalSessions:[{sessionId:'owner',count:1},{sessionId:'private',count:1}]}};
 api.replace([v]);v.progress.approvalSessions[0].count=8;const [a]=h.list('p');assert.equal(a.pluginId,'my-plugin');assert.equal(a.progress.approvalSessions[0].count,1);a.progress.approvalSessions[0].count=3;assert.equal(h.list('p')[0].progress.approvalSessions[0].count,1);
 const [visible]=sharedActivities(h.list('p'),new Set(['owner']));assert.equal(visible.progress.confirmation,1);assert.equal(visible.progress.running,2);assert.doesNotMatch(JSON.stringify(visible),/private/);
 assert.throws(()=>api.replace([v]));assert.throws(()=>api.replace([{...v,progress:{resourceId:'board',running:0,confirmation:-1}}]));assert.equal(h.list('p').length,1);
 const progress={...h.list('p')[0].progress,approvalAlternatives:[['private','owner']]};
 api.replace([{...v,progress}]);progress.approvalAlternatives[0].pop();
 const [fallback]=sharedActivities(h.list('p'),new Set(['owner']));
 assert.deepEqual(structuredClone(fallback.progress.approvalSessions),[{sessionId:'owner',count:2}]);
 assert.doesNotMatch(JSON.stringify(fallback),/private|approvalAlternatives/);
 assert.throws(()=>api.replace([{...v,progress}]));
});

test('project GET reuses only its own validated snapshot; writes still check live membership',async()=>{
 let file,observed,liveSessions,failRead=false,reads=0;
 const e=env({modules:{'node:fs':{...fs,readFileSync(target,...args){
  if(target===file){reads++;if(failRead)throw Object.assign(Error('fixture read failed'),{code:'EIO'});}
  return fs.readFileSync(target,...args);
 }}}});
 file=path.join(e.dir,'hub-sessions','projects.json');
 e.context.process.env.ASHUB_TOKEN='isolated-activities-fixture';
 const activity=e.load('src/services/plugin-activities.ts'), Activity=activity.PluginActivities, readsOfHints=[];
 activity.PluginActivities=class extends Activity {
  constructor(...args){super(...args);observed=this;}
  list(id,snapshot){readsOfHints.push({id,snapshot});return super.list(id,snapshot);}
 };
 const projects=e.load('src/services/project-service.ts'), Project=projects.ProjectService;
 projects.ProjectService=class extends Project {
  constructor(p,runtime){super(p,runtime);liveSessions=runtime.sessions;}
 };
 const h=e.hub().startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)});
 try{
  if(!h.server.listening)await once(h.server,'listening');
  const request=async(route,body)=>{
   const res=await fetch(`http://127.0.0.1:${h.server.address().port}${route}`,{
    method:body?'POST':'GET',headers:{Authorization:'Bearer isolated-activities-fixture','Content-Type':'application/json'},body:body&&JSON.stringify(body)
   });
   return {status:res.status,version:res.headers.get('x-ashub-project-version'),text:await res.text()};
  };
  const call=async(route,body)=>{const result=await request(route,body);assert.equal(result.status,200,result.text);return {...result,data:JSON.parse(result.text)};};
  const id=JSON.parse((await request('/sessions',{cwd:e.dir})).text).instanceId;
  const endpoint='/api/projects';
  const from=(await call(endpoint,{action:'create',name:'Source',cwd:e.dir,add:[id]})).data.find(p=>p.name==='Source');
  const to=(await call(endpoint,{action:'create',name:'Destination',cwd:e.dir})).data.find(p=>p.name==='Destination');
  assert(liveSessions.has(id));
  const control=new AbortController(), plugin=observed.bind('fixture',control.signal);
  const original={id:'first',projectId:from.id,sessionId:id,label:'Original',state:'running'};
  const progress={...original,id:'second',state:'progress',progress:{resourceId:'board',running:1,confirmation:0}};
  plugin.replace([original,progress]);
  reads=0;readsOfHints.length=0;
  const first=await call(endpoint);
  assert.equal(reads,1,'successful GET should read the validated project file once');
  assert(first.version);assert.deepEqual(first.data.find(p=>p.id===from.id).activities,[{...original,pluginId:'fixture'},{...progress,pluginId:'fixture'}]);
  const snapshot=readsOfHints.find(p=>p.id===from.id).snapshot;
  assert.equal(snapshot.id,from.id);assert.deepEqual([...snapshot.sessionIds],[id]);
  assert.equal(observed.list(from.id,{id:to.id,sessionIds:new Set([id])}).length,0,'snapshot must belong to the same project');
  const live=liveSessions.get(id);liveSessions.delete(id);
  try{
   const gone=(await call(endpoint)).data.find(p=>p.id===from.id);
   assert.deepEqual(gone.sessionIds,[id]);assert(!gone.activities,'project member without a live session must not expose hints');
  }finally{liveSessions.set(id,live);}
  failRead=true;reads=0;
  const failed=await request(endpoint);assert.equal(failed.status,500);assert.match(failed.text,/fixture read failed/);assert.doesNotMatch(failed.text,/Original/);assert.equal(reads,1);
  failRead=false;
  assert.deepEqual((await call(endpoint)).data,first.data,'transient read failure must not change later results');
  readsOfHints.length=0;
  const removed=await call(endpoint,{action:'members',id:from.id,remove:[id]});
  assert.notEqual(removed.version,first.version);assert(removed.data.every(p=>!p.activities));
  assert(readsOfHints.length&&readsOfHints.every(p=>p.snapshot===undefined),'POST must not pass a request snapshot');
  await call(endpoint,{action:'members',id:to.id,add:[id]});
  assert((await call(endpoint)).data.every(p=>!p.activities),'old group hint cannot move with the session');
  const moved={...original,projectId:to.id,label:'Moved'};
  plugin.replace([original,moved]);
  assert.deepEqual((await call(endpoint)).data.find(p=>p.id===to.id).activities,[{...moved,pluginId:'fixture'}]);
  control.abort();assert((await call(endpoint)).data.every(p=>!p.activities));
 }finally{await h.shutdown();}
});
