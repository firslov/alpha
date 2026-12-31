process.env.ASHUB_TEST_ROOT=process.env.ASHUB_TEST_ROOT || require('path').resolve(__dirname,'..');
const {env,Res,req,Bridge,assert,ts,vm,fs,path,root}=require('./harness.cjs');
const {ui,El,signal}=require('./ui-harness.cjs');const {EventEmitter}=require('events');
const tick=()=>new Promise(r=>setImmediate(r));const findings=[];
function ast(file){return ts.createSourceFile(file,fs.readFileSync(path.join(root,file),'utf8'),ts.ScriptTarget.Latest,true)}
function find(sf,p){let out;function walk(n){if(!out&&p(n))out=n;if(!out)ts.forEachChild(n,walk)}walk(sf);assert(out,'AST missing');return out;}
function variable(file,name,ctx){let sf=ast(file),n=find(sf,n=>ts.isVariableDeclaration(n)&&n.name?.text===name);return vm.runInContext('('+n.initializer.getText(sf)+')',ctx)}
function method(file,name,ctx){const sf=ast(file),n=find(sf,n=>ts.isMethodDeclaration(n)&&n.name?.text===name);return vm.runInContext(ts.transpileModule('({'+n.getText(sf)+'})['+JSON.stringify(name)+']',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,ctx)}
function hub(e){return e.load('src/hub.ts','export const audit={createSession,closeSession,saveSessionMeta,archiveSession,unarchiveSession,shutdownHub,_flushBuf,persistReplayFile,routeEvent,submit,openSseMulti,setCwdEndpoint,updateConfig,setAutoApprove,uploadImage,serveUpload,readBody,updateTitle,rewindToTurn,rewindToEntry,loadPersistedSessions,loadArchivedSessions,contextTransaction,contextRevision};').audit}
async function create(extra={}){const e=env(extra),h=hub(e),ss=new Map(),s=await h.createSession(ss,{makeBridge:o=>new Bridge(o)},e.dir);return{e,h,ss,s}}
const frame=f=>JSON.parse(f.split('data: ')[1]);
async function check(id,fn){try{const detail=await fn();findings.push({id,passed:true,detail});console.log('PASS',id,JSON.stringify(detail))}catch(e){findings.push({id,passed:false,error:e.stack});console.log('FAIL',id,e.stack)}}
function acp(){const calls=[],child=new EventEmitter();child.stdout=new EventEmitter();child.stdout.setEncoding=()=>{};child.kill=()=>{};child.stdin={writable:true,end(){},write:raw=>{const m=JSON.parse(raw);calls.push(m);if(m.method==='initialize'||m.method==='session/new')queueMicrotask(()=>child.stdout.emit('data',JSON.stringify({jsonrpc:'2.0',id:m.id,result:m.method==='initialize'?{protocolVersion:1,agentCapabilities:{loadSession:true}}:{sessionId:'remote'}})+'\n'));}};const e=env({modules:{'node:child_process':{spawn:()=>child}}}),A=e.load('src/bridges/acp.ts').AcpBridge;return{e,A,calls,child}}
const watchdog=setTimeout(()=>{console.error('AUDIT TIMEOUT');process.exit(1)},30000);
(async()=>{
await check('T01 malformed ACP options are cancelled without timer exceptions',async()=>{
 const {e,A,calls}=acp(),b=new A({extra:{command:'fake'}});await b.ready();b.onChunk(JSON.stringify({jsonrpc:'2.0',id:'bad',method:'session/request_permission',params:{options:[{optionId:'x',name:'x',kind:123}]}})+'\n');assert(![...e.timers.values()].some(t=>t.ms===30000),'invalid options must not start an approval timer');assert(calls.at(-1).result?.outcome?.outcome==='cancelled','malformed permission was not cancelled');
 b.onChunk(JSON.stringify({jsonrpc:'2.0',id:'valid',method:'session/request_permission',params:{options:[{optionId:'once',name:'Allow',kind:'allow_once'}]}})+'\n');
 const timer=[...e.timers.values()].find(t=>t.ms===30000);assert(timer,'valid permission timer missing');timer.fn();assert(calls.at(-1).id==='valid'&&calls.at(-1).result?.outcome?.outcome==='cancelled','unanswered permission not cancelled');
});
await check('T02 failed leaf commit rolls back kernel and capture',async()=>{
 let fail=false;const real=require('fs');const {e,h,s}=await create({modules:{'node:fs':{...real,appendFileSync:(file,...args)=>{if(fail&&String(file).endsWith('.jsonl'))throw Error('ENOSPC leaf commit');return real.appendFileSync(file,...args)}}}});s.bridge.messages=[{role:'user',content:'one'},{role:'assistant',content:'two'},{role:'user',content:'three'}];await s.capture.flush();const first=s.store.buildBranchWithIds().entryIds[1];fail=true;const r=new Res();await h.rewindToTurn(req({entryId:first}),r,s);fail=false;assert(r.statusCode===500&&s.bridge.messages.length===3&&s.store.buildMessages().length===3,'failed rewind left split history');s.bridge.messages.push({role:'user',content:'new branch'});await s.capture.flush();assert(s.store.buildMessages().map(m=>m.content).join('|')===s.bridge.messages.map(m=>m.content).join('|'),'next append diverged');return{status:r.statusCode,liveMessages:s.bridge.messages.map(m=>m.content),diskBranch:s.store.buildMessages().map(m=>m.content)};
});
await check('T03 failed replay save recovers complete history from the tree',async()=>{
 let fail=false;const real=require('fs');const {e,h,s,ss}=await create({modules:{'node:fs':{...real,promises:{...real.promises,writeFile:async(file,...args)=>{if(fail&&String(file).endsWith('.replay.jsonl.tmp'))throw Error('ENOSPC');return real.promises.writeFile(file,...args)}}}}});
 await h.submit(req({query:'kept'}),new Res(),s);await tick();await s.contextLock;await h.shutdownHub(undefined,ss);
 const s2=await h.createSession(ss,{makeBridge:o=>new Bridge(o)},e.dir,{id:s.id,title:'restored',replay:[],startedAt:1});await s2._ensureBridge();fail=true;await h.submit(req({query:'lost replay'}),new Res(),s2);await tick();await s2.contextLock;await h.shutdownHub(undefined,ss);fail=false;
 const s3=await h.createSession(ss,{makeBridge:o=>new Bridge(o)},e.dir,{id:s.id,title:'restored',replay:[],startedAt:1});await s3._ensureBridge();const queries=s3.replay.map(frame).filter(f=>f.meta.name==='agent:query').map(f=>f.payload.query);assert(s3.store.buildMessages().length===2&&queries.includes('lost replay'),'history not repaired');return{treeMessages:s3.store.buildMessages().map(m=>m.content),visibleQueries:queries};
});
await check('T03 shutdown offers to retry dirty replay after storage recovers',async()=>{
 const real=require('fs');let full=true,asked=0;
 const {e,h,s,ss}=await create({modules:{'node:fs':{...real,promises:{...real.promises,writeFile:async(file,...args)=>{
   if(full&&String(file).endsWith('.replay.jsonl.tmp'))throw Error('ENOSPC');return real.promises.writeFile(file,...args);
 }}}}});
 await h.submit(req({query:'[Project skills available: example] keep this turn'}),new Res(),s);await tick();await s.contextLock;
 const failures=await h.shutdownHub(undefined,ss,undefined,async()=>{asked++;full=false;return asked===1});
 assert(asked===1&&!failures.length,'missing storage retry');
 assert(fs.readFileSync(path.join(e.dir,'hub-sessions',s.id+'.replay.jsonl'),'utf8').includes('keep this turn'),'replay not saved');
 assert(s.store.buildMessages().some(m=>m.content.includes('keep this turn')),'user text mistaken for system note');
});
await check('T04 failed deletion is visible, excluded from restore and retryable',async()=>{
 let fail=false;const real=require('fs');const {e,h,s,ss}=await create({modules:{'node:fs':{...real,promises:{...real.promises,unlink:async(file)=>{if(fail&&String(file).endsWith('.meta.json'))throw Error('EACCES');return real.promises.unlink(file)}}}}});fail=true;const r=new Res();await h.closeSession(r,ss,s.id);assert(r.statusCode===500&&fs.existsSync(path.join(e.dir,'hub-sessions',s.id+'.meta.json')),'deletion falsely succeeded');assert((await h.loadPersistedSessions()).length===0,'deleted session resurrected');fail=false;const retry=new Res();await h.closeSession(retry,ss,s.id);assert(retry.statusCode===200&&!fs.existsSync(path.join(e.dir,'hub-sessions',s.id+'.meta.json')),'delete retry failed');return{status:r.statusCode,retry:retry.statusCode};
});
await check('T05 rewind completion stays bound to its originating session',async()=>{
 const u=ui(),a=u.active.peek();let release;const response=new Promise(r=>release=r),resynced=[],texts=[];Object.assign(u.e.context,{state:a.state,currentSessionId:()=>u.active.peek().id,activeSession:u.active,rewindInFlightFor:new Set(),rewindToTurn:()=>response,toast(){},t:x=>x,setComposerTextForSession:(sid,text)=>texts.push({sid,text}),CustomEvent:class{constructor(type){this.type=type}}});a.resync=()=>resynced.push('A');const fn=variable('web/js/actions.js','rewindFromBox',u.e.context),box=new El();box.dataset.entryId='entry';box._queryText='A private query';const p=fn(box);u.active.value={id:'bbbbbb',state:{},resync:()=>resynced.push('B')};release({stats:{leafId:'x'}});await p;assert(texts[0]?.sid==='aaaaaa'&&resynced[0]==='A','rewind crossed sessions');return{texts,resynced};
});
await check('T06 concurrent settings updates preserve approval, models and budgets',async()=>{
 const {e,h,ss}=await create(),file=path.join(e.dir,'settings.json');fs.writeFileSync(file,JSON.stringify({'ashub.permissions.autoApprove':true,subagentModels:{coder:'old'},providers:{A:{apiKey:'secret'}}}));
 const settings=e.load('src/settings-store.ts');
 const edit=h.updateConfig(req({marker:'editor',providers:{A:{apiKey:'••••'}}}),new Res(),ss);
 const toggle=new Res(),approval=h.setAutoApprove(req({autoApprove:false}),toggle,ss);
 settings.updateSettingsFile(file,d=>({...d,subagentModels:{coder:'new'},subagentBudgets:{coder:{budgetTokens:5000}}}));
 await Promise.all([edit,approval]);const stored=JSON.parse(fs.readFileSync(file));
 assert(stored['ashub.permissions.autoApprove']===false&&stored.marker==='editor'&&stored.subagentModels.coder==='new'&&stored.subagentBudgets.coder.budgetTokens===5000,'settings update lost another writer');return{autoApprove:stored['ashub.permissions.autoApprove'],marker:stored.marker};
});
await check('T07 branch reset retains cwd and context capacity',async()=>{
 const u=ui(),s={state:{cwd:'/project',contextWindow:128000,replaying:false},streamEl:new El()};Object.assign(u.e.context,{STATE_DEFAULTS:{cwd:'',contextWindow:0,replaying:false},hideUsage(){},discardPendingThinking(){},resetActivity(){},createLiveOutputState:u.e.load('web/js/stream/live-output.js').createLiveOutputState});s.releaseStreamCards=method('web/js/session-view.js','releaseStreamCards',u.e.context);s.clearConversationHistory=method('web/js/session-view.js','clearConversationHistory',u.e.context);method('web/js/session-view.js','resetForBranchSwitch',u.e.context).call(s);assert(s.state.cwd==='/project'&&s.state.contextWindow===128000,'static state lost');return{cwd:s.state.cwd,contextWindow:s.state.contextWindow};
});
await check('T08 ACP replay uses readable saved history',async()=>{
 const {e,A}=acp(),h=hub(e),ss=new Map(),s=await h.createSession(ss,{makeBridge:o=>new A({...o,extra:{command:'fake'}})},e.dir);
 s.replay.push('data: '+JSON.stringify({meta:{source:s.id,name:'agent:query'},payload:{query:'persisted ACP query'}})+'\n\n');
 const r=new Res();await h.openSseMulti(req(),r,ss,s.id+':all','');r.emit('close');
 assert(r.statusCode===200&&r.body.includes('hub:replay-done')&&r.body.includes('"query":"persisted ACP query"'),'read-only history missing');
});
await check('T09 uploads for deleted sessions are rejected',async()=>{
 const {e,h,s,ss}=await create();await h.closeSession(new Res(),ss,s.id);const r=new Res();await h.uploadImage(req({sessionId:s.id,data:Buffer.from('private image').toString('base64'),mimeType:'image/png'}),r,ss);assert(r.statusCode===404,'orphan accepted');return{status:r.statusCode};
});
await check('T10 backend cwd changes update Hub and persisted metadata',async()=>{
 const {e,h,s}=await create();const original=s.cwd;h.routeEvent(s,{name:'shell:cwd-change',payload:{cwd:'/new/project'}});await h.saveSessionMeta(s);const meta=JSON.parse(fs.readFileSync(path.join(e.dir,'hub-sessions',s.id+'.meta.json')));assert(s.cwd==='/new/project'&&meta.cwd==='/new/project','cwd not synchronized');return{eventCwd:'/new/project',hubCwd:s.cwd,persistedCwd:meta.cwd};
});
await check('T11 late API key reveals cannot cross providers',async()=>{
 const u=ui();u.e.context.CustomEvent=u.e.context.Event;u.doc.getElementById('config-auto-approve').closest=()=>null;u.modules['./sse.js']={invalidateModelCache(){},getModelCacheGeneration(){},setModelCache(){}};
 u.e.context.fetch=async url=>({ok:true,json:async()=>url==='/api/models'?{providers:[{name:'A',models:[]},{name:'B',models:[]}]}:{defaultProvider:'A',providers:{A:{apiKey:'masked'},B:{apiKey:'masked'}}}});
 const m=u.e.load('web/js/config-panel.js');await m.setConfigOpen(true);const key=u.doc.getElementById('config-apikey'),provider=u.doc.getElementById('config-provider'),pendingRequests=new Map();
 u.e.context.fetch=url=>new Promise(resolve=>pendingRequests.set(url,resolve));const reveal=u.doc.getElementById('config-apikey-toggle').events.click[0];
 const pendingA=reveal();provider.value='B';provider.events.change[0]();const pendingB=reveal();
 const finish=([...pendingRequests.keys()].find(url=>url.includes('B')));assert(finish,'provider B reveal request missing');pendingRequests.get(finish)({ok:true,json:async()=>({apiKey:'FAKE-B-KEY'})});await pendingB;
 const first=[...pendingRequests.keys()].find(url=>url!==finish);pendingRequests.get(first)({ok:true,json:async()=>({apiKey:'FAKE-A-KEY'})});await pendingA;
 assert(provider.value==='B'&&key.value==='FAKE-B-KEY'&&key.type==='text','late provider A key overwrote provider B reveal');return{provider:provider.value,key:key.value};
});
await check('T12 failed initialization closes the new bridge',async()=>{
 const e=env(),h=hub(e),ss=new Map();let closed=0;const b=new Bridge();b.ready=async()=>{throw Error('failed after starting backend')};b.close=()=>closed++;let error;try{await h.createSession(ss,{makeBridge:()=>b},e.dir)}catch(e){error=e.message}assert(error&&closed===1&&ss.size===0,'failed bridge leaked');return{error,closeCalls:closed,registeredSessions:ss.size};
});
await check('T14 unsupported cwd changes return conflict without changing metadata',async()=>{
 const {e,A,calls}=acp(),h=hub(e),ss=new Map(),s=await h.createSession(ss,{makeBridge:o=>new A({...o,extra:{command:'fake'}})},e.dir);const initial=calls.find(c=>c.method==='session/new').params.cwd;const r=new Res();await h.setCwdEndpoint(req({cwd:'/other/project'}),r,s);assert(r.statusCode===409&&s.cwd===initial&&!calls.some(c=>c.params?.cwd==='/other/project'),'unsupported cwd acknowledged');return{status:r.statusCode,displayedCwd:s.cwd,backendInitializedCwd:initial,protocolMethods:calls.map(c=>c.method)};
});
await check('T15 lazy rename wins over an obsolete replay title',async()=>{
 const {e,h,s,ss}=await create();await h.submit(req({query:'hello'}),new Res(),s);await tick();await s.contextLock;await h.updateTitle(req({title:'old title'}),new Res(),s);await h.shutdownHub(undefined,ss);
 const restored=await h.createSession(ss,{makeBridge:o=>new Bridge(o)},e.dir,{id:s.id,title:'old title',startedAt:1,replay:[]});await h.updateTitle(req({title:'new title'}),new Res(),restored);const r=new Res();await h.openSseMulti(Object.assign(new EventEmitter(),{headers:{}}),r,ss,s.id+':all','').catch(e=>{throw e});
 const titles=r.body.split('\n').filter(l=>l.startsWith('data: ')).map(l=>JSON.parse(l.slice(6))).filter(f=>f.meta.name==='session:title').map(f=>f.payload.title);assert(restored.title==='new title'&&titles.at(-1)==='new title','replay used obsolete title');return{metadataTitle:restored.title,replayedTitles:titles};
});

await check('T02 rewind by entry and turn both roll back failed commits',async()=>{
 for(const kind of ['entry','turn']){
  let fail=false;const real=require('fs');const {e,h,s}=await create({modules:{'node:fs':{...real,appendFileSync:(f,...args)=>{if(fail&&String(f).endsWith('.jsonl'))throw Error('ENOSPC');return real.appendFileSync(f,...args)}}}});
  s.bridge.messages=[{role:'user',content:'one'},{role:'assistant',content:'two'},{role:'user',content:'three'}];await s.capture.flush();const ids=s.store.buildBranchWithIds().entryIds;fail=true;const response=new Res();
  if(kind==='entry')await h.rewindToEntry(response,s,ids[2]);else await h.rewindToTurn(req({turn:1,revision:h.contextRevision(s,s.bridge.messages)}),response,s);
  assert(response.statusCode===500&&s.bridge.messages.length===3&&s.capture.length()===3&&s.store.getActiveLeaf()===ids[2],'rewind failed to roll back '+kind);
 }
});
await check('T02 a partially written leaf commit is rolled back on disk',async()=>{
 let fail=false;const real=require('fs'),e=env({modules:{'node:fs':{...real,appendFileSync:(file,data,...args)=>{if(fail&&String(file).endsWith('.jsonl')){real.appendFileSync(file,data.slice(0,10));throw Error('partial write')}return real.appendFileSync(file,data,...args)}}}}),Store=e.load('src/history/session-store.ts').SessionStore,file=path.join(e.dir,'tree.jsonl'),store=new Store(file,{create:{cwd:e.dir,sessionId:'aaaaaa'}});const ids=await store.appendMessages([{role:'user',content:'one'},{role:'assistant',content:'two'}]);const before=fs.readFileSync(file,'utf8');fail=true;try{store.setActiveLeaf(ids[0])}catch{}fail=false;assert(fs.readFileSync(file,'utf8')===before,'partial commit survived');assert(new Store(file).getActiveLeaf()===ids[1],'reloaded wrong leaf');await store.appendMessages([{role:'user',content:'three'}]);assert(new Store(file).buildMessages().length===3,'next append damaged');
});
await check('T02 failed rollback blocks subsequent submits and context edits',async()=>{
 let fail=false;const real=require('fs'),{h,s}=await create({modules:{'node:fs':{...real,appendFileSync:(f,...args)=>{if(fail&&String(f).endsWith('.jsonl'))throw Error('ENOSPC');return real.appendFileSync(f,...args)}}}});s.bridge.messages=[{role:'user',content:'one'},{role:'user',content:'two'}];await s.capture.flush();let edits=0;const compact=s.bridge.compact.bind(s.bridge);s.bridge.compact=async strategy=>{if(++edits===2)throw Error('backend rollback unavailable');return compact(strategy)};fail=true;await h.rewindToTurn(req({entryId:s.store.buildBranchWithIds().entryIds[1]}),new Res(),s);assert(s._contextBroken,'unsafe context not blocked');const response=new Res();await h.submit(req({query:'must not run'}),response,s);assert(response.statusCode===409&&s.bridge.messages.length===1,'unsafe submit accepted');
});
await check('T03 failed atomic replay replacement keeps previous file and retries',async()=>{
 let fail=false;const real=require('fs'),{e,h,s}=await create({modules:{'node:fs':{...real,promises:{...real.promises,rename:async(from,to)=>{if(fail&&String(to).endsWith('.replay.jsonl'))throw Error('ENOSPC rename');return real.promises.rename(from,to)}}}}});h.routeEvent(s,{name:'agent:query',payload:{query:'before'}});await h.persistReplayFile(s.id,s.replay);const file=path.join(e.dir,'hub-sessions',s.id+'.replay.jsonl'),before=fs.readFileSync(file,'utf8');h.routeEvent(s,{name:'agent:query',payload:{query:'after'}});s.replay=s.replay.map(frame=>frame.replace('\"query\":\"before\"','\"query\":\"before edited\"'));fail=true;await h.persistReplayFile(s.id,s.replay);assert(fs.readFileSync(file,'utf8')===before,'failed replacement truncated history');const retry=[...e.timers.values()].find(t=>t.ms===5000);assert(retry,'missing retry');fail=false;retry.fn();await h.persistReplayFile(s.id,s.replay);assert(fs.readFileSync(file,'utf8').includes('after'),'retry lost new frame');
});
await check('T03 archive refuses to discard unsaved replay',async()=>{
 let fail=false;const real=require('fs'),{e,h,s,ss}=await create({modules:{'node:fs':{...real,promises:{...real.promises,writeFile:async(file,...args)=>{if(fail&&String(file).endsWith('.replay.jsonl.tmp'))throw Error('ENOSPC');return real.promises.writeFile(file,...args)}}}}});h.routeEvent(s,{name:'agent:query',payload:{query:'unsaved'}});fail=true;let error;try{await h.archiveSession(req({id:s.id}),new Res(),ss)}catch(e){error=e}assert(error&&ss.get(s.id)===s&&!s._closed&&!s._closing,'archive discarded live unsaved state');fail=false;await h.archiveSession(req({id:s.id}),new Res(),ss);assert(!ss.has(s.id)&&fs.readFileSync(path.join(e.dir,'hub-sessions',s.id+'.replay.jsonl'),'utf8').includes('unsaved'),'archive retry lost data');
});
await check('T06 general settings cannot create or replace retired subagent overrides',async()=>{
 const {e,h,ss}=await create(),file=path.join(e.dir,'settings.json');
 const legacy={subagentModels:{review:'old'},subagentBudgets:{review:{budgetTokens:7000,maxIterations:3,reasoning:'high'}}};
 for(const original of [{},legacy]){
  fs.writeFileSync(file,JSON.stringify(original));
  const res=new Res();
  await h.updateConfig(req({marker:'edited',subagentModels:{review:'new'},subagentBudgets:{review:{budgetTokens:1}}}),res,ss);
  const stored=JSON.parse(fs.readFileSync(file));
  assert(res.statusCode===200&&stored.marker==='edited','ordinary settings edit failed');
  for(const key of Object.keys(legacy))assert(JSON.stringify(stored[key])===JSON.stringify(original[key]),'settings edit changed '+key);
 }
});
await check('T06 failed settings rename preserves valid original',async()=>{
 const real=require('fs'),e=env({modules:{'node:fs':{...real,renameSync:()=>{throw Error('EACCES')}}}}),file=path.join(e.dir,'settings.json');fs.writeFileSync(file,'{"keep":true}');let failed=false;try{e.load('src/settings-store.ts').updateSettingsFile(file,()=>({keep:false}))}catch{failed=true}assert(failed&&JSON.parse(fs.readFileSync(file)).keep&&fs.readdirSync(e.dir).filter(f=>f.endsWith('.tmp')).length===0,'failed config write damaged original');
});
await check('T09 concurrent delete drains image upload before success',async()=>{
 let started,release,block=false;const ready=new Promise(r=>started=r),gate=new Promise(r=>release=r),real=require('fs');const {e,h,s,ss}=await create({modules:{'node:fs':{...real,promises:{...real.promises,open:async(file,...args)=>{if(block&&path.basename(path.dirname(file))==='uploads'){started();await gate}return real.promises.open(file,...args)}}}}});block=true;const uploaded=new Res(),writing=h.uploadImage(req({sessionId:s.id,data:'YQ==',mimeType:'image/png'}),uploaded,ss);await ready;const deleted=new Res(),second=new Res(),closing=h.closeSession(deleted,ss,s.id),again=h.closeSession(second,ss,s.id);await tick();assert(!deleted.writableEnded&&!second.writableEnded,'delete returned while upload pending');release();await Promise.all([writing,closing,again]);assert(deleted.statusCode===200&&second.statusCode===200&&fs.readdirSync(path.join(e.dir,'hub-sessions','uploads')).length===0,'upload resurrected private data');
});
await check('T09 supported uploads succeed and invalid mime types never write',async()=>{
 const {e,h,s,ss}=await create();const ok=new Res();await h.uploadImage(req({sessionId:s.id,data:'YQ==',mimeType:'image/png'}),ok,ss);assert(ok.statusCode===200&&ok.json().id.startsWith(s.id+'_'),'valid upload failed');const bad=new Res();await h.uploadImage(req({sessionId:s.id,data:'YQ==',mimeType:'../../evil'}),bad,ss);assert(bad.statusCode===400&&fs.readdirSync(path.join(e.dir,'hub-sessions','uploads')).length===1,'invalid upload wrote file');
});
await check('T14 supported cwd change reaches backend; busy changes are refused',async()=>{
 const {e,h,s}=await create();const cwd=path.join(e.dir,'new');fs.mkdirSync(cwd);let backendCwd;s.bridge.supportsCwdChange=true;s.bridge.relayEvent=(name,p)=>{backendCwd=p.cwd;h.routeEvent(s,{name,payload:p})};const response=new Res();await h.setCwdEndpoint(req({cwd}),response,s);assert(response.statusCode===200&&backendCwd===cwd&&s.cwd===cwd,'cwd change was not applied');s.isProcessing=true;const busy=new Res();await h.setCwdEndpoint(req({cwd:e.dir}),busy,s);assert(busy.statusCode===409&&s.cwd===cwd,'busy cwd changed');
});
await check('T05 background composer draft is restored only when its session activates',async()=>{
 const u=ui();u.composer();const m=u.e.load('web/js/composer.js'),input=u.ids.get('query');u.active.value={id:'bbbbbb',state:{}};input.value='B draft';m.setComposerTextForSession('aaaaaa','A rewind');assert(input.value==='B draft','background rewind changed current composer');u.active.value={id:'aaaaaa',state:{}};assert(input.value==='A rewind','origin draft not restored');
});

function gitFixture(){
 const calls=[];let executable='/fixture/git',resolutions=0,throwOnExec=false;
 const e=env({modules:{'./services/runtime-environment.js':{RuntimeEnvironment:class{gitCandidates(){resolutions++;return {candidates:executable?[executable]:[]};}}},
  'node:child_process':{execFile(file,args,opts,done){assert(file===executable&&opts.timeout===1000&&args[0]==='-C'&&args.slice(2).join(' ')==='rev-parse --abbrev-ref HEAD');calls.push({cwd:args[1],done});if(throwOnExec)throw Error('fixture launch failure');}}}});
 const {gitBranchEndpoint}=e.load('src/hub.ts','export const gitAudit={gitBranchEndpoint};').gitAudit;
 const probe=session=>{const res=new Res();let count=0;const result=new Promise(resolve=>res.on('finish',()=>{count++;resolve(res.json().branch);}));
  const request=gitBranchEndpoint(res,session);return {result,get count(){return count;},request};};
 return {calls,e,probe,get resolutions(){return resolutions;},disable(){executable=undefined;},enable(){executable='/fixture/git';},throwNext(flag){throwOnExec=flag;}};
}
await check('Git branch result is cached under its original working directory',async()=>{
 const f=gitFixture(),x={cwd:'/fixture/old'},y={cwd:'/fixture/new'};
 const old=f.probe(x);x.cwd=y.cwd;
 f.calls[0].done(null,'old-branch\n');assert(await old.result==='old-branch');
 const next=f.probe(y),spawned=f.calls.length;
 if(spawned===2)f.calls[1].done(null,'new-branch\n');
 const received=await next.result;
 console.log('Git directory metric:',JSON.stringify({spawned,received}));
 assert(spawned===2&&received==='new-branch','old request polluted the new directory cache');
 const warm=f.probe({cwd:'/fixture/old'});assert(await warm.result==='old-branch'&&f.calls.length===2);
});
await check('Git branch: sixteen cold requests share one process, distinct keys proceed independently',async()=>{
 const f=gitFixture(),batch=Array.from({length:16},()=>f.probe({cwd:'/fixture/group'}));
 const sameKey=f.calls.length,other=f.probe({cwd:'/fixture/other'});
 f.calls.at(-1).done(null,'other\n');assert(await other.result==='other'&&other.count===1);
 assert(batch.every(b=>b.count===0),'other directory settled the cold group');
 for(const call of f.calls.slice(0,sameKey))call.done(null,'group\n');
 assert((await Promise.all(batch.map(p=>p.result))).every(b=>b==='group'));
 assert(batch.every(b=>b.count===1),'a waiter did not get exactly one response');
 console.log('Git concurrency metric:',JSON.stringify({sameKey,waiters:batch.length,independent:f.calls.length-sameKey}));
 assert(sameKey===1,'the cold key launched duplicate Git processes');
});
await check('Git branch: no Git, detached HEAD, spawn rejection and timeout remain bounded and retryable',async()=>{
 const f=gitFixture(),cwd='/fixture/retry',probe=()=>f.probe({cwd});
 f.disable();assert(await probe().result===null&&f.calls.length===0);
 f.enable();f.e.clock(104999);assert(await probe().result===null&&f.resolutions===1);
 f.e.clock(105000);const head=probe();f.calls.at(-1).done(null,'HEAD\n');assert(await head.result===null);
 f.e.clock(110000);const failure=probe();f.calls.at(-1).done(Error('fixture timeout'),'incomplete');assert(await failure.result===null);
 f.e.clock(115000);f.throwNext(true);assert(await probe().result===null);
 f.e.clock(120000);f.throwNext(false);const recovered=probe();f.calls.at(-1).done(null,'recovered\n');assert(await recovered.result==='recovered');
 assert(f.calls.length===4&&[head,failure,recovered].every(p=>p.count===1));
});

function restoreFixture(){
 const real=require('node:fs'),enumerated=[],bodyReads=[];let active=0,peak=0,resourceFailures=0,metadataReads=0;
 function watchBody(file){const name=path.basename(String(file));if(/\.(?:jsonl|messages\.json|log)$/.test(name))bodyReads.push(name);}
 const e=env({modules:{'node:fs':{...real,readFileSync(file,...args){watchBody(file);return real.readFileSync(file,...args);},promises:{...real.promises,
  async readdir(dir,...args){const files=await real.promises.readdir(dir,...args);return String(dir)===directory?files.sort().reverse():files;},
  async readFile(file,...args){
   watchBody(file);if(!String(file).endsWith('.meta.json'))return real.promises.readFile(file,...args);
   const name=path.basename(String(file));enumerated.push(name);metadataReads++;
   const admitted=++active;peak=Math.max(peak,active);
   try{
    // Capture admission before yielding to reproduce a finite open-file budget deterministically.
    await new Promise(resolve=>setTimeout(resolve,1+Number.parseInt(name.slice(-12,-10),16)%4));
    if(admitted>8){resourceFailures++;throw Object.assign(Error('mock read capacity'),{code:'EMFILE'});}
    if(name==='eeee01.meta.json')throw Object.assign(Error('persistent fixture read error'),{code:'EIO'});
    return await real.promises.readFile(file,...args);
   } finally {active--;}
  }}}}});
 const directory=path.join(e.dir,'hub-sessions');real.mkdirSync(directory);
 const write=(id,data)=>{real.writeFileSync(path.join(directory,id+'.meta.json'),typeof data==='string'?data:JSON.stringify({kind:'agent',cwd:e.dir,...data}));
  real.writeFileSync(path.join(directory,id+'.jsonl'),'');}; // Existing tree: no legacy migration needed.
 const stats=()=>({peak,resourceFailures,metadataReads,bodyReads:[...bodyReads]});
 return {e,directory,write,enumerated,stats};
}
await check('restore keeps explicit dynamic and custom providers despite a static model collision',async()=>{
 const f=restoreFixture(),providers={
  openrouter:{models:['default-only'],modelsExplicit:false},
  custom:{models:['other'],modelsExplicit:true},
  deepseek:{models:['shared'],modelsExplicit:true},
 };
 f.e.settings.getProviderNames=()=>Object.keys(providers);
 f.e.settings.resolveProvider=id=>providers[id]??null;
 f.e.auth.listAllProviders=()=>Object.keys(providers).map(id=>({id,custom:id==='custom'}));
 f.write('aaaa01',{provider:'openrouter',model:'shared'});
 f.write('aaaa02',{provider:'custom',model:'shared'});
 f.write('aaaa03',{provider:'removed',model:'shared'});
 f.write('aaaa04',{provider:'openrouter',model:'dynamic-shared'});
 f.write('aaaa05',{provider:'custom',model:'dynamic-shared'});
 f.write('aaaa06',{model:'dynamic-shared'});
 const {loadPersistedSessions}=f.e.load('src/hub.ts','export const restoreAudit={loadPersistedSessions};').restoreAudit;
 const restored=new Map((await loadPersistedSessions()).map(s=>[s.id,s.provider]));
 assert(restored.get('aaaa01')==='openrouter','dynamic provider replaced by static match');
 assert(restored.get('aaaa02')==='custom','custom endpoint replaced by static match');
 assert(restored.get('aaaa03')==='deepseek','stale provider correction lost');
 assert(restored.has('aaaa06')&&!restored.get('aaaa06'),'restore guessed between conflicting dynamic providers');
});
await check('startup restores all 48 valid sessions under an eight-read budget and creates no bridges',async()=>{
 const f=restoreFixture();for(let i=0;i<48;i++)f.write((0x100000+i).toString(16),{title:`Fixture ${i}`,lastModified:i+1});
 const {startHub}=f.e.load('src/hub.ts','export const restoreAudit={startHub};').restoreAudit;
 f.e.context.process.env.ASHUB_TOKEN='local-restore-fixture';let bridges=0;
 const {server,shutdown}=startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>{bridges++;return new Bridge(o);}});
 try{
  if(!server.listening)await require('node:events').once(server,'listening');
  const response=await fetch(`http://127.0.0.1:${server.address().port}/sessions`,{headers:{Authorization:'Bearer local-restore-fixture'},signal:AbortSignal.timeout(3000)});
  if(!response.ok)throw Error(await response.text());
  const rows=await response.json(), detail={...f.stats(),restored:rows.length,bridges};
  console.log('Restore fanout metric:',JSON.stringify(detail));
  assert(detail.peak<=8&&detail.resourceFailures===0&&detail.metadataReads===48,'metadata read fanout exceeded budget');
  assert(rows.length===48&&rows.every((row,i)=>row.title===`Fixture ${47-i}`),'first listing incomplete or out of order');
  assert(bridges===0&&detail.bodyReads.length===0,'startup opened a bridge or read history');
 } finally{await shutdown();}
});
await check('startup isolates corrupt, removed, unreadable and archived entries without changing metadata compatibility',async()=>{
 const f=restoreFixture();f.write('aaaa01',{title:'Normal',model:'dynamic-fixture',provider:'fixture',lastModified:9});
 f.write('aaaa02',{title:'Legacy provider absent',model:'dynamic-fixture',projectAccess:'read-only',lastModified:8});
 f.write('aaaa03',{title:'Removed'});fs.writeFileSync(path.join(f.directory,'aaaa03.deleted'),'');
 f.write('aaaa04',{title:'Archived'});fs.writeFileSync(path.join(f.directory,'archived.json'),JSON.stringify({aaaa04:1}));
 f.write('aaaa05','{broken');f.write('eeee01',{title:'Unreadable'});
 const {startHub,loadPersistedSessions}=f.e.load('src/hub.ts','export const restoreAudit={startHub,loadPersistedSessions};').restoreAudit;
 const persisted=await loadPersistedSessions();
 assert(persisted.map(p=>p.id).join(',')==='aaaa04,aaaa02,aaaa01','discovery order or per-file failure isolation changed');
 assert(persisted.find(p=>p.id==='aaaa02')?.provider==='fixture','legacy dynamic provider backfill changed');
 assert(!f.enumerated.includes('aaaa03.meta.json'),'deleted metadata was read');
 f.e.context.process.env.ASHUB_TOKEN='local-restore-fixture';let bridges=0;
 const {server,shutdown}=startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>{bridges++;return new Bridge(o);}});
 try{
  if(!server.listening)await require('node:events').once(server,'listening');
  const response=await fetch(`http://127.0.0.1:${server.address().port}/sessions`,{headers:{Authorization:'Bearer local-restore-fixture'},signal:AbortSignal.timeout(3000)});
  assert(response.ok,'mixed restore list failed');const rows=await response.json();
  assert(rows.map(row=>row.instanceId).join(',')==='aaaa01,aaaa02','archive or invalid record escaped filtering');
  assert(bridges===0&&f.stats().bodyReads.length===0,'mixed startup loaded history');
 } finally{await shutdown();}
});

await check('legacy migration rechecks missing trees and tombstones after enumeration',async()=>{
 const real=require('node:fs'), reads=[];let directory,enumerations=0;
 const lateTree='newly present tree: leave unchanged\n';
 const e=env({modules:{'node:fs':{...real,promises:{...real.promises,
  async readdir(dir,...args){
   const files=await real.promises.readdir(dir,...args);
   if(String(dir)===directory&&++enumerations===1){
    real.writeFileSync(path.join(directory,'cafe02.deleted'),'');
    real.writeFileSync(path.join(directory,'cafe03.jsonl'),lateTree);
   }
   return files;
  },
  async readFile(file,...args){
   if(path.dirname(String(file))===directory)reads.push(path.basename(String(file)));
   return real.promises.readFile(file,...args);
  }
 }}}});
 directory=path.join(e.dir,'hub-sessions');real.mkdirSync(directory);
 for(const id of ['cafe01','cafe02','cafe03','cafe04']){
  real.writeFileSync(path.join(directory,id+'.meta.json'),JSON.stringify({id,kind:'agent',cwd:e.dir}));
  real.writeFileSync(path.join(directory,id+'.messages.json'),JSON.stringify([{role:'user',content:'legacy '+id}]));
 }
 // These neighboring files don't count as the chat tree or its deletion marker.
 real.writeFileSync(path.join(directory,'cafe01.replay.jsonl'),'old replay');
 real.writeFileSync(path.join(directory,'cafe01.deleted.bak'),'backup only');
 real.writeFileSync(path.join(directory,'cafe04.jsonl'),'original tree');
 const {migrateLegacySessions,loadPersistedSessions}=e.load('src/hub.ts','export const inventoryAudit={migrateLegacySessions,loadPersistedSessions};').inventoryAudit;
 await migrateLegacySessions();
 assert(reads.join(',')==='cafe01.meta.json,cafe01.messages.json','a late or existing file did not prevent migration');
 assert(!real.existsSync(path.join(directory,'cafe02.jsonl')),'late tombstone did not prevent migration');
 assert(real.readFileSync(path.join(directory,'cafe03.jsonl'),'utf8')===lateTree,'late tree was overwritten');
 assert(real.readFileSync(path.join(directory,'cafe04.jsonl'),'utf8')==='original tree','existing tree was overwritten');
 const migrated=real.readFileSync(path.join(directory,'cafe01.jsonl'),'utf8');
 assert(migrated.includes('legacy cafe01'),'missing tree was not migrated');
 reads.length=0;
 await migrateLegacySessions();
 assert(reads.length===0&&real.readFileSync(path.join(directory,'cafe01.jsonl'),'utf8')===migrated,'legacy tree migrated twice');
 assert((await loadPersistedSessions()).some(session=>session.id==='cafe03'),'existing tree was not listed');
 real.writeFileSync(path.join(directory,'cafe03.deleted'),'');
 reads.length=0;
 const later=await loadPersistedSessions();
 assert(later.map(session=>session.id).sort().join(',')==='cafe01,cafe04','metadata inventory did not observe fresh tombstones');
 assert(!reads.includes('cafe02.meta.json')&&!reads.includes('cafe03.meta.json'),'a tombstoned record was read');
});

console.log('Round 3:',findings.filter(f=>f.passed).length+'/'+findings.length+' passed');clearTimeout(watchdog);if(findings.some(f=>!f.passed))process.exitCode=1;
})().catch(e=>{clearTimeout(watchdog);console.error(e);process.exitCode=1});
