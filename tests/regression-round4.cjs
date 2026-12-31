process.env.ASHUB_TEST_ROOT ||= require('path').resolve(__dirname,'..');
const {env,Res,req,Bridge,assert,ts,vm,fs,path,root}=require('./harness.cjs');
const {ui,El,signal}=require('./ui-harness.cjs');const {EventEmitter}=require('events');
const tick=()=>new Promise(r=>setImmediate(r));const findings=[];
function ast(file){return ts.createSourceFile(file,fs.readFileSync(path.join(root,file),'utf8'),ts.ScriptTarget.Latest,true)}
function find(sf,p){let out;function walk(n){if(!out&&p(n))out=n;if(!out)ts.forEachChild(n,walk)}walk(sf);assert(out,'AST missing');return out;}
function variable(file,name,ctx){const sf=ast(file),n=find(sf,n=>ts.isVariableDeclaration(n)&&n.name?.text===name);return vm.runInContext('('+n.initializer.getText(sf)+')',ctx)}
function method(file,name,ctx){const sf=ast(file),n=find(sf,n=>ts.isMethodDeclaration(n)&&n.name?.text===name);return vm.runInContext(ts.transpileModule('({'+n.getText(sf)+'})['+JSON.stringify(name)+']',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,ctx)}
function callback(file,expression,event,ctx){const sf=ast(file),n=find(sf,n=>ts.isCallExpression(n)&&n.expression.getText(sf)===expression&&n.arguments[0]?.text===event);return vm.runInContext(ts.transpileModule('('+n.arguments[1].getText(sf)+')',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,ctx)}
function hub(e){return e.load('src/hub.ts','export const audit={decidePermission,rewindToTurn,startHub,createSession,closeSession,saveSessionMeta,archiveSession,unarchiveSession,shutdownHub,_flushBuf,persistReplayFile,routeEvent,submit,openSseMulti,setCwdEndpoint,updateConfig,setAutoApprove,uploadImage,serveUpload,readBody,updateTitle,loadArchivedSessions,listSessions,restoreSessions,_writeLocks};').audit}
async function create(extra={}){const e=env(extra),h=hub(e),ss=new Map(),s=await h.createSession(ss,{makeBridge:o=>new Bridge(o)},e.dir);return{e,h,ss,s}}
const frame=f=>JSON.parse(f.split('data: ')[1]);
async function check(id,fn){try{const detail=await fn();findings.push({id,passed:true,detail});console.log('PASS',id,JSON.stringify(detail))}catch(e){findings.push({id,passed:false,error:e.stack});console.log('FAIL',id,e.stack)}}
function acp(){const calls=[],child=new EventEmitter();child.stdout=new EventEmitter();child.stdout.setEncoding=()=>{};child.kill=()=>{};child.stdin=Object.assign(new EventEmitter(),{writable:true,end(){},write:(raw,done)=>{const m=JSON.parse(raw);calls.push(m);done?.();if(m.method==='initialize'||m.method==='session/new'||m.method==='session/load'||m.method==='session/prompt')queueMicrotask(()=>child.stdout.emit('data',JSON.stringify({jsonrpc:'2.0',id:m.id,result:m.method==='initialize'?{protocolVersion:1,agentCapabilities:{loadSession:true}}:m.method==='session/new'?{sessionId:'remote'}:{stopReason:'end_turn'}})+'\n'));}});const e=env({modules:{'node:child_process':{spawn:()=>child}}}),A=e.load('src/bridges/acp.ts').AcpBridge;return{e,A,calls,child}}
const watchdog=setTimeout(()=>{console.error('AUDIT TIMEOUT');process.exit(1)},30000);
(async()=>{
await check('U01 empty rewind does not restore stale replay',async()=>{
 let fail=false;const real=require('fs');const {e,h,s,ss}=await create({modules:{'node:fs':{...real,promises:{...real.promises,writeFile:async(file,...args)=>{if(fail&&String(file).endsWith('.replay.jsonl.tmp'))throw Error('ENOSPC');return real.promises.writeFile(file,...args)}}}}});
 await h.submit(req({query:'removed private query'}),new Res(),s);await tick();await s.contextLock;await h.persistReplayFile(s.id,s.replay);fail=true;const r=new Res();await h.rewindToTurn(req({entryId:s.store.buildBranchWithIds().entryIds[0]}),r,s);assert(r.statusCode===200&&s.store.buildMessages().length===0,'rewind failed');await h.shutdownHub(undefined,ss);fail=false;
 const restored=await h.createSession(ss,{makeBridge:o=>new Bridge(o)},e.dir,{id:s.id,title:'saved',startedAt:1,replay:[]});await restored._ensureBridge();const queries=restored.replay.map(frame).filter(f=>f.meta.name==='agent:query').map(f=>f.payload.query);assert(restored.store.buildMessages().length===0&&!queries.includes('removed private query'),'stale replay returned');return{contextCount:restored.bridge.messages.length,visibleQueries:queries};
});
await check('U02 partial append rollback preserves retry on reload',async()=>{
 let fail=false;const real=require('fs/promises'),e=env({modules:{'node:fs/promises':{...real,appendFile:async(file,data,...args)=>{if(fail){await real.appendFile(file,data.slice(0,15),...args);throw Error('ENOSPC partial append')}return real.appendFile(file,data,...args)}}}}),Store=e.load('src/history/session-store.ts').SessionStore,file=path.join(e.dir,'tree.jsonl'),s=new Store(file,{create:{cwd:e.dir,sessionId:'aaaaaa'}});await s.appendMessages([{role:'user',content:'one'}]);fail=true;try{await s.appendMessages([{role:'assistant',content:'two'}])}catch{}fail=false;await s.appendMessages([{role:'assistant',content:'two'}]);const loaded=new Store(file);assert(s.buildMessages().length===2&&loaded.buildMessages().length===2,'partial append corrupted retry');return{live:s.buildMessages().map(m=>m.content),reloaded:loaded.buildMessages().map(m=>m.content)};
});
await check('U03 legacy upgrade preserves rich event history',async()=>{
 const {e,h,s,ss}=await create();await h.submit(req({query:'question'}),new Res(),s);await tick();await s.contextLock;h.routeEvent(s,{name:'agent:tool-started',payload:{toolName:'bash',toolCallId:'fixture',args:{command:'echo test'}}});h.routeEvent(s,{name:'agent:tool-completed',payload:{toolName:'bash',toolCallId:'fixture',result:'important output'}});await h.shutdownHub(undefined,ss);fs.unlinkSync(path.join(e.dir,'hub-sessions',s.id+'.replay-state.json'));
 const restored=await h.createSession(ss,{makeBridge:o=>new Bridge(o)},e.dir,{id:s.id,title:'legacy',startedAt:1,replay:[]});await restored._ensureBridge();assert(restored.replay.some(f=>f.includes('important output')),'legacy rich history lost');await h.updateTitle(req({title:'renamed'}),new Res(),restored);await h.shutdownHub(undefined,ss);assert(fs.readFileSync(path.join(e.dir,'hub-sessions',s.id+'.replay.jsonl'),'utf8').includes('important output'),'old replay overwritten');return{legacyToolOutputLost:false};
});
await check('U04 ACP stream errors are handled',async()=>{
 const {A,child}=acp(),b=new A({extra:{command:'fake'}});b.onError(()=>{});await b.ready();let error;try{child.stdin.emit('error',Object.assign(Error('write EPIPE'),{code:'EPIPE'}))}catch(e){error=e.message}assert(!error&&child.stdin.listenerCount('error')===1,'stdin error escaped');return{uncaught:error,stdinErrorListeners:child.stdin.listenerCount('error')};
});
await check('U05 initializing session observes disabled auto approval',async()=>{
 const e=env(),h=hub(e),ss=new Map(),file=path.join(e.dir,'settings.json');fs.writeFileSync(file,JSON.stringify({'ashub.permissions.autoApprove':true,'ashub.permissions.autoApproveScope':'all'}));let release,started,b;const gate=new Promise(r=>release=r),ready=new Promise(r=>started=r);
 Object.assign(e.context,{fs,path,CONFIG_DIR:e.dir});const sf=ast('src/bridges/ash.ts'),init=find(sf,n=>ts.isMethodDeclaration(n)&&n.name?.text==='init');const initializeApproval=vm.runInContext('(async function(){'+init.body.statements[0].getText(sf)+'})',e.context);const creating=h.createSession(ss,{makeBridge:o=>{b=new Bridge(o);b.autoApprove=false;b.explicitApprovals={autoApprove:false};b.setAutoApprove=(v,scope)=>{b.autoApprove=v;b.explicitApprovals.autoApprove=v&&scope==='all'};b.ready=async()=>{await initializeApproval.call(b);started();await gate};return b}},e.dir);await ready;assert(b.autoApprove&&b.explicitApprovals.autoApprove,'global approval not restored');const r=new Res();await h.setAutoApprove(req({autoApprove:false}),r,ss);release();await creating;assert(r.statusCode===200&&b.autoApprove===false&&!b.explicitApprovals.autoApprove&&JSON.parse(fs.readFileSync(file))['ashub.permissions.autoApprove']===false,'startup approval state synchronized');return{acknowledged:false,newSessionApproval:b.autoApprove};
});
await check('U06 shutdown prevents late startup listening',async()=>{
 let release,started,blocked=false,listens=0;
 const gate=new Promise(r=>release=r),ready=new Promise(r=>started=r),real=require('fs');
 const nodeHttp=require('node:http');
 const http={...nodeHttp,createServer(...args){
  const server=nodeHttp.createServer(...args);
  server.listen=()=>{listens++;return server;};
  return server;
 }};
 const e=env({modules:{'node:http':http,'node:fs':{...real,promises:{...real.promises,readdir:async(...a)=>{if(!blocked){blocked=true;started();await gate}return real.promises.readdir(...a)}}}}});const h=hub(e),app=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)});await ready;const shuttingDown=app.shutdown();assert(listens===0,'already listening');release();await shuttingDown;assert(listens===0,'shutdown allowed late listen');return{listensAfterShutdown:listens};
});
await check('U07 failed unarchive rolls back and can retry',async()=>{
 let fail=false;const real=require('fs'),{e,h,s,ss}=await create({modules:{'node:fs':{...real,promises:{...real.promises,rename:async(from,to)=>{if(fail&&String(to).includes('archived'))throw Error('EACCES');return real.promises.rename(from,to)}}}}});await h.archiveSession(req({id:s.id}),new Res(),ss);fail=true;const r=new Res();await h.unarchiveSession(req({id:s.id}),r,ss,{makeBridge:o=>new Bridge(o)});assert(r.statusCode===500&&!ss.has(s.id)&&(await h.loadArchivedSessions()).has(s.id),'unarchive rollback missing');fail=false;const retry=new Res();await h.unarchiveSession(req({id:s.id}),retry,ss,{makeBridge:o=>new Bridge(o)});assert(retry.statusCode===200&&ss.has(s.id)&&!(await h.loadArchivedSessions()).has(s.id),'retry failed');return{firstStatus:r.statusCode,retryStatus:retry.statusCode,activeAndArchived:false};
});
await check('U08 manual subagent routes, commands and settings handlers are absent',async()=>{
 for(const file of ['src/hub.ts','src/bridges/ash.ts']){
  function visit(node){
   if(ts.isStringLiteralLike(node))assert(!/^(?:\/sa-(?:model|budget|types)|subagent:(?:get|set)-(?:models?|budgets?|types))$/.test(node.text),file+' exposes '+node.text);
   ts.forEachChild(node,visit);
  }
  visit(ast(file));
 }
});
await check('U09 ACP image requests are explicitly rejected',async()=>{
 const {e,A,calls}=acp(),h=hub(e),s=await h.createSession(new Map(),{makeBridge:o=>new A({...o,extra:{command:'fake'}})},e.dir),r=new Res();await h.submit(req({query:'describe image',images:[{data:'YQ==',mimeType:'image/png'}]}),r,s);await tick();const prompt=calls.find(c=>c.method==='session/prompt');assert(r.statusCode===409&&!prompt,'images silently dropped');return{status:r.statusCode,remotePrompt:prompt};
});
await check('U10 auto approval rejects non-boolean input',async()=>{
 const {e,h,ss}=await create();const r=new Res();await h.setAutoApprove(req({autoApprove:'false'}),r,ss);assert(r.statusCode===400&&!fs.existsSync(path.join(e.dir,'settings.json')),'invalid boolean accepted');return{status:r.statusCode};
});
await check('U11 incompatible backend restoration is rejected',async()=>{
 const {e,A}=acp(),h=hub(e),ss=new Map(),s=await h.createSession(ss,{makeBridge:o=>new A({...o,extra:{command:'fake'}})},e.dir);await h.submit(req({query:'important earlier conversation'}),new Res(),s);await tick();await h.shutdownHub(undefined,ss);
 const meta=JSON.parse(fs.readFileSync(path.join(e.dir,'hub-sessions',s.id+'.meta.json')));const restored=await h.createSession(ss,{makeBridge:o=>Object.assign(new Bridge(o),{backendId:'ash'})},e.dir,{...meta,replay:[]});let rejected=false;try{await restored._ensureBridge()}catch{rejected=true}assert(rejected&&!restored.bridge&&restored.replay.some(f=>f.includes('important earlier conversation')),'incompatible backend migration accepted');return{rejected,oldHistoryRetained:true};
});
await check('U13 show key preserves unsaved edits',async()=>{
 const u=ui(),provider=new El(),key=new El(),toggle=new El();provider.value='A';key.value='FAKE-NEW-UNSAVED-KEY';Object.assign(u.e.context,{configProvider:provider,configApikey:key,configApikeyToggle:toggle,apiKeyVisible:false,apiKeyRequest:0,_maskedApiKey:'',_revealedApiKey:'',originalApiKey:'masked old',fetch:async()=>({ok:true,json:async()=>({apiKey:'FAKE-OLD-STORED-KEY'})})});await callback('web/js/config-panel.js','configApikeyToggle?.addEventListener','click',u.e.context)();assert(key.value==='FAKE-NEW-UNSAVED-KEY','unsaved key overwritten');return{typed:'FAKE-NEW-UNSAVED-KEY',afterReveal:key.value};
});

await check('U16 failed startup preserves history and supports retry',async()=>{
 let fail=false;const real=require('fs'),e=env({modules:{'node:fs':{...real,promises:{...real.promises,writeFile:async(file,...args)=>{if(fail&&String(file).endsWith('.meta.json.tmp'))throw Error('ENOSPC');return real.promises.writeFile(file,...args)}}}}}),h=hub(e),dir=path.join(e.dir,'hub-sessions');fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(path.join(dir,'aaaaaa.meta.json'),JSON.stringify({id:'aaaaaa',title:'',cwd:e.dir,kind:'agent',startedAt:1}));const Store=e.load('src/history/session-store.ts').SessionStore,store=new Store(path.join(dir,'aaaaaa.jsonl'),{create:{cwd:e.dir,sessionId:'aaaaaa'},metaPath:path.join(dir,'aaaaaa.meta.json')});await store.appendMessages([{role:'user',content:'valuable existing conversation'}]);fail=true;const sessions=new Map();await h.restoreSessions(sessions,{makeBridge:o=>new Bridge(o)});assert(fs.existsSync(path.join(dir,'aaaaaa.jsonl'))&&fs.existsSync(path.join(dir,'aaaaaa.meta.json')),'failed restore deleted history');fail=false;await h.restoreSessions(sessions,{makeBridge:o=>new Bridge(o)});assert(sessions.has('aaaaaa'),'restore retry failed');return{historyDeleted:false,activeSessions:sessions.size};
});
await check('U17 terminal cleanup failure does not abort other restores',async()=>{
 const real=require('fs'),e=env({modules:{'node:fs':{...real,promises:{...real.promises,unlink:async(file)=>{if(String(file).endsWith('aaaaaa.meta.json'))throw Object.assign(Error('EACCES'),{code:'EACCES'});return real.promises.unlink(file)}}}}}),h=hub(e),dir=path.join(e.dir,'hub-sessions');fs.mkdirSync(dir,{recursive:true});for(const [id,kind,time] of [['aaaaaa','terminal',2],['bbbbbb','agent',1]])fs.writeFileSync(path.join(dir,id+'.meta.json'),JSON.stringify({id,kind,title:id,cwd:e.dir,startedAt:time,lastModified:time}));const sessions=new Map();let error;try{await h.restoreSessions(sessions,{makeBridge:o=>new Bridge(o)})}catch(e){error=e.message}assert(!error&&sessions.has('bbbbbb')&&fs.existsSync(path.join(dir,'bbbbbb.meta.json')),'cleanup failure prevented restoration');return{error,agentRestored:true,agentDataStillExists:true};
});
await check('U18 late folder expansion cannot cross sessions',async()=>{
 const u=ui(),a=new Map(),b=new Map(),row=new El(),controller=new AbortController();let active=a,sid='aaaaaa',release,request;
 row.dataset.path='src';row.after=el=>row.added=el;u.doc.createDocumentFragment=()=>new El();const response=new Promise(r=>release=r);
 Object.assign(u.e.context,{expandedDirs:()=>active,currentSessionId:()=>sid,fetchAbort:controller,filesPanel:new El(),fetchSubdir:(...args)=>{request=args;return response;},makeEntryEl:()=>new El()});
 const expand=variable('web/js/files-panel.js','toggleDir',u.e.context);const p=expand(row);
 assert(request?.[0]==='aaaaaa'&&request[1]==='src'&&request[2]===controller.signal,'folder request did not start for the origin');
 active=b;sid='bbbbbb';row.isConnected=false;controller.abort();release({files:[{name:'A-private-file',kind:'file'}]});await p;
 assert(!b.has('src')&&!a.has('src')&&!row.added,'expansion crossed sessions');return{originHasExpansion:a.has('src'),otherSessionHasStaleExpansion:b.has('src')};
});

await check('U02 concurrent appends commit sequentially and survive reload',async()=>{
 const e=env(),Store=e.load('src/history/session-store.ts').SessionStore,file=path.join(e.dir,'tree.jsonl'),s=new Store(file,{create:{cwd:e.dir,sessionId:'aaaaaa'}});await Promise.all([s.appendMessages([{role:'user',content:'one'}]),s.appendMessages([{role:'assistant',content:'two'}])]);assert(new Store(file).buildMessages().map(m=>m.content).join('|')==='one|two','concurrent append lost a message');
});
await check('U02 failed compaction append rolls back and remains retryable',async()=>{
 let fail=false;const real=require('fs/promises'),e=env({modules:{'node:fs/promises':{...real,appendFile:async(file,data,...args)=>{if(fail){await real.appendFile(file,data.slice(0,20),...args);throw Error('partial')}return real.appendFile(file,data,...args)}}}}),Store=e.load('src/history/session-store.ts').SessionStore,file=path.join(e.dir,'tree.jsonl'),s=new Store(file,{create:{cwd:e.dir,sessionId:'aaaaaa'}});const ids=await s.appendMessages([{role:'user',content:'one'},{role:'assistant',content:'two'}]);const before=fs.readFileSync(file,'utf8');fail=true;try{await s.appendCompaction(ids[1])}catch{}assert(fs.readFileSync(file,'utf8')===before,'failed compaction changed durable history');fail=false;await s.appendCompaction(ids[1]);assert(JSON.stringify(s.buildMessages())===JSON.stringify(new Store(file).buildMessages()),'compaction retry diverged');
});
await check('U02 failed truncation refuses queued and subsequent writes',async()=>{
 let fail=false;const real=require('fs/promises'),e=env({modules:{'node:fs/promises':{...real,appendFile:async(file,data,...args)=>{if(fail){await real.appendFile(file,data.slice(0,20),...args);throw Error('partial')}return real.appendFile(file,data,...args)},truncate:async()=>{throw Error('cannot rollback')}}}}),Store=e.load('src/history/session-store.ts').SessionStore,file=path.join(e.dir,'tree.jsonl'),s=new Store(file,{create:{cwd:e.dir,sessionId:'aaaaaa'}});await s.appendMessages([{role:'user',content:'one'}]);fail=true;const outcomes=await Promise.allSettled([s.appendMessages([{role:'assistant',content:'two'}]),s.appendMessages([{role:'user',content:'three'}])]);assert(outcomes.every(r=>r.status==='rejected'),'queued append accepted after failed rollback');let rejected=false;try{await s.appendMessages([{role:'user',content:'four'}])}catch{rejected=true}assert(rejected,'poisoned store accepted append');
});
await check('U04 unresponsive ACP prompt cannot outlive a cancellation deadline',async()=>{
 const {A,child,e}=acp(),b=new A({extra:{command:'fake'}});await b.ready();child.stdin.write=()=>{};
 const pending=b.submit('waiting').then(()=>false,()=>true);await tick();b.cancel();b.cancel();
 const timers=[...e.timers.values()];assert(timers.length===1,'missing or duplicate cancel deadline');
 timers[0].fn();await tick();assert(!b.isProcessing()&&await pending,'cancelled prompt stayed busy');
});
await check('U04 ACP parent exit bounds inherited pipe drain and settles once',async()=>{
 const {A,child,e}=acp(),b=new A({extra:{command:'fake'}});await b.ready();let closes=0;b.onClose(()=>closes++);
 child.stdout.destroy=child.stdin.destroy=()=>{};child.stdin.write=()=>{};
 const pending=b.submit('waiting').then(()=>false,()=>true);await tick();child.emit('exit',3);
 const deadline=[...e.timers.values()][0];assert(deadline&&deadline.ms<1000,'missing drain deadline');deadline.fn();
 await tick();child.emit('close');assert(closes===1&&!b.isProcessing()&&await pending,'exit left a pending turn or double close');
 const pipe=acp(),live=new pipe.A({extra:{command:'fake'}});await live.ready();pipe.child.stdin.write=()=>{};
 const waiting=live.submit('waiting').then(()=>false,()=>true);await tick();pipe.child.stdout.emit('end');await tick();
 assert(!live.isProcessing()&&await waiting,'stdout EOF without process exit did not release the turn');
});
await check('U04 ACP updates belong to the active session and stop at the prompt reply',async()=>{
 const {A,child}=acp(),b=new A({extra:{command:'fake'}});await b.ready();const seen=[];
 b.onEvent(e=>{if(e.name==='agent:response-chunk')seen.push(e.payload.blocks[0].text)});
 const update=(sessionId,text)=>({jsonrpc:'2.0',method:'session/update',params:{sessionId,update:{sessionUpdate:'agent_message_chunk',content:{text}}}});
 child.stdin.write=raw=>child.stdout.emit('data',[update('different','foreign'),update('remote','active'),{jsonrpc:'2.0',id:JSON.parse(raw).id,result:{stopReason:'end_turn'}},update('remote','late')].map(m=>JSON.stringify(m)+'\n').join(''));
 await b.submit('test');assert(seen.join(',')==='active','incorrect output: '+seen);
});
await check('U04 excessive unterminated ACP output closes only its transport',async()=>{
 const {A,child}=acp(),b=new A({extra:{command:'fake'}});await b.ready();
 const chunk='x'.repeat(1024*1024);for(let i=0;i<18;i++)child.stdout.emit('data',chunk);
 assert(b.transportError&&b.buf.length===0,'oversized ACP line retained');
});
await check('U04 truncated ACP responses must not resolve as successful prompts',async()=>{
 const {A,child}=acp(),b=new A({extra:{command:'fake'}});await b.ready();
 for(const stopReason of ['max_tokens','max_turn_requests','refusal',undefined,'unexpected']){
  child.stdin.write=raw=>child.stdout.emit('data',JSON.stringify({jsonrpc:'2.0',id:JSON.parse(raw).id,result:{stopReason}})+'\n');
  assert(await b.submit('incomplete').then(()=>false,e=>stopReason==='max_tokens'?/max_tokens/.test(e.message):/ACP/.test(e.message)),'invalid ACP success: '+stopReason);
 }
});
await check('U04 transport failure rejects pending and future ACP requests',async()=>{
 for(const reason of ['EPIPE','close']){
  const {A,child,e}=acp(),b=new A({extra:{command:'fake'}});await b.ready();
  const kills=[];child.exitCode=child.signalCode=null;
  child.kill=signal=>{kills.push(signal||'SIGTERM');child.killed=true;return true;};
  let prompt;child.stdin.write=raw=>{prompt=JSON.parse(raw);};
  const pending=b.submit('waiting').then(()=>false,()=>true);await tick();
  assert(prompt?.method==='session/prompt','missing open prompt');
  if(reason==='close')b.close();else child.stdin.emit('error',Error('EPIPE'));
  assert(await Promise.race([pending,tick().then(()=>false)]),reason+': pending request hung');
  child.stdout.emit('data',JSON.stringify({jsonrpc:'2.0',id:prompt.id,result:{stopReason:'end_turn'}})+'\n');
  assert(!b.isProcessing()&&!b.pending.size,'late reply revived the prompt');
  assert(await Promise.race([b.submit('later').then(()=>false,()=>true),tick().then(()=>false)]),reason+': future request accepted');
  b.close();assert(kills.join()==='SIGTERM'&&e.timers.size===1,'duplicate or missing shutdown deadline');
  if(reason==='close'){
   [...e.timers.values()][0].fn();assert(kills.join()==='SIGTERM,SIGKILL','unresponsive child left alive');
  }else{
   child.emit('exit',0);child.emit('close');assert(!e.timers.size,'normal exit leaked shutdown timer');
  }
 }
});
await check('ACP cancels before dispatch without cancelling the next prompt',async()=>{
 const {A,calls}=acp(),b=new A({extra:{command:'fake'}});
 for(const phase of ['initializing','ready']){
  const pending=b.submit(phase);b.cancel();
  assert((await pending).stopReason==='cancelled'&&!calls.some(c=>c.method==='session/prompt'),`prompt sent after cancellation: ${phase}`);
 }
 assert((await b.submit('next')).stopReason==='end_turn','next prompt was cancelled');
});
await check('U09 direct ACP image submission rejects without sending prompt',async()=>{
 const {A,calls}=acp(),b=new A({extra:{command:'fake'}});await b.ready();const rejected=await b.submit(JSON.stringify({query:'image',images:[{data:'YQ==',mimeType:'image/png'}]})).then(()=>false,()=>true);assert(rejected&&!calls.some(c=>c.method==='session/prompt'),'direct submit lost images');await b.submit('ordinary text');assert(calls.at(-1).params.prompt[0].text==='ordinary text','text submit broken');
});
await check('ACP child exit settles every open approval before notifying clients',async()=>{
 const {e,A,calls,child}=acp(),b=new A({extra:{command:'fake'}});await b.ready();
 const resolutions=[],events=[];b.onEvent(v=>{if(v.name==='permission:resolved'){events.push('resolved');resolutions.push(v.payload);}});
 b.onClose(()=>events.push('closed'));
 for(const id of [81,82]) b.handleRequest({id,method:'session/request_permission',params:{options:[{optionId:'ok',kind:'allow_once',name:'OK'}]}});
 const before=calls.length;child.stdin.writable=false;child.emit('close',1);
 assert(events.join(',')==='resolved,resolved,closed','approval was still pending when the desktop removed the session');
 assert(resolutions.every(v=>v.outcome==='denied')&&b.pendingAcpPermissions.size===0,'expired approval survived the child');
 assert(![...e.timers.values()].some(t=>t.ms===30000),'approval deadlines still pending');
 for(const r of resolutions)b.decidePermission(r.requestId,'approved');
 assert(calls.length===before,'wrote a decision after process exit');
 assert(await b.submit('later').then(()=>false,()=>true),'closed transport accepted a new turn');
});
await check('ACP failed permission write cannot report approval or settle pending peers twice',async()=>{
 const {A,child}=acp(),b=new A({extra:{command:'fake'}});await b.ready();
 const requests=[],results=[];b.onEvent(v=>{
  if(v.name==='permission:request')requests.push(v.payload.requestId);
  if(v.name==='permission:resolved')results.push(v.payload);
 });
 for(const id of [83,84])b.handleRequest({id,method:'session/request_permission',params:{options:[{optionId:'ok',kind:'allow_once',name:'OK'}]}});
 child.stdin.writable=false;b.decidePermission(requests[0],'approved');
 assert(results.length===2&&new Set(results.map(v=>v.requestId)).size===2&&results.every(v=>v.outcome==='denied'),
  'an unsent approval was reported as granted or a peer was settled twice');
 child.emit('close',1);assert(results.length===2,'approval repeated on process close');
});
for (const ending of ['written','epipe','cancel','timeout','child-close']) await check('ACP queued permission write: '+ending,async()=>{
 const {e,A,child}=acp(),b=new A({extra:{command:'fake'}});await b.ready();
 let request,callback;const resolved=[];
 b.onEvent(v=>{if(v.name==='permission:request')request=v.payload.requestId;if(v.name==='permission:resolved')resolved.push(v.payload.outcome);});
 b.handleRequest({id:'buffered',method:'session/request_permission',params:{options:[{optionId:'ok',kind:'allow_once',name:'OK'}]}});
 child.stdin.write=(raw,cb)=>{if(JSON.parse(raw).id==='buffered')callback=cb;return false;};
 const receipt=b.decidePermission(request,'approved');
 assert(!resolved.length,'buffered response reported approval before the write completed');
 if(ending==='epipe')callback(Error('broken pipe'));
 if(ending==='child-close')child.emit('close',1);
 if(ending==='cancel'){b.cancel();assert(!resolved.length,'turn cancellation cannot retract a submitted pipe write');}
 if(ending==='timeout')[...e.timers.values()].find(t=>t.ms===30000).fn();
 callback();await receipt;
 const expected=['written','cancel'].includes(ending)?'approved':ending==='epipe'?'denied':'unconfirmed';
 assert(resolved.length===1&&resolved[0]===expected,'incorrect or repeated buffered decision');
 b.close();
});
for (const finish of ['archive','delete','shutdown']) await check('ACP delivery outcome survives session '+finish,async()=>{
 const {e,A,child}=acp(),h=hub(e),ss=new Map();
 const s=await h.createSession(ss,{makeBridge:o=>new A({...o,extra:{command:'fake'}})},e.dir);
 let id,writeDone;
 s.bridge.onEvent(ev=>{if(ev.name==='permission:request')id=ev.payload.requestId;});
 s.bridge.handleRequest({id:'last',method:'session/request_permission',params:{options:[{optionId:'once',kind:'allow_once',name:'One'}]}});
 child.stdin.write=(raw,done)=>{if(JSON.parse(raw).id==='last')writeDone=done;};
 const response=new Res(),decision=h.decidePermission(req({sessionId:s.id,requestId:id,outcome:'approved'}),response,ss);
 await tick();assert(writeDone,'approval was not submitted');
 if(finish==='archive')await h.archiveSession(req({id:s.id}),new Res(),ss);
 else if(finish==='delete')await h.closeSession(new Res(),ss,s.id);
 else await h.shutdownHub(undefined,ss);
 await decision;
 assert(response.json().outcome==='unconfirmed','closed-session HTTP response falsely reports approval');
 const replay=path.join(e.dir,'hub-sessions',s.id+'.replay.jsonl');
 if(finish!=='delete')assert(fs.readFileSync(replay,'utf8').includes('unconfirmed'),'saved history lost the uncertain result');
 writeDone();await tick();
 if(finish==='delete')assert(!fs.existsSync(replay),'late delivery recreated deleted history');
});
for (const finish of ['archive','shutdown']) await check('late ACP approval during final history flush is settled before '+finish,async()=>{
 const {e,A,calls}=acp(),h=hub(e),ss=new Map();
 const s=await h.createSession(ss,{makeBridge:o=>new A({...o,extra:{command:'fake'}})},e.dir);
 let requestId,injected=false,prompts=0;
 s.bridge.onEvent(ev=>{if(ev.name==='permission:request'){requestId=ev.payload.requestId;prompts++;}});
 // A visible prompt must settle in history. A new request after cancellation
 // must be cancelled on the wire without ever becoming a visible prompt.
 s.bridge.handleRequest({id:'early',method:'session/request_permission',params:{options:[{optionId:'yes',kind:'allow_once',name:'Once'}]}});
 assert(requestId&&prompts===1,'approval was not visible before cancellation');
 const seal=s.store.seal.bind(s.store);
 s.store.seal=async()=>{
  if(!injected){
   injected=true;
   s.bridge.handleRequest({id:'late',method:'session/request_permission',params:{options:[{optionId:'yes',kind:'allow_once',name:'Once'}]}});
  }
  await seal();
 };
 if(finish==='archive')await h.archiveSession(req({id:s.id}),new Res(),ss);
 else await h.shutdownHub(undefined,ss);
 const replay=path.join(e.dir,'hub-sessions',s.id+'.replay.jsonl');
 const late=calls.filter(m=>m.id==='late');
 assert(injected&&prompts===1&&late.length===1&&late[0].result.outcome.outcome==='cancelled','late approval was not cancelled before prompting');
 const frames=fs.readFileSync(replay,'utf8').split('\n').filter(row=>row.startsWith('data: ')).map(row=>JSON.parse(row.slice(6))).filter(f=>f.payload?.requestId===requestId);
 assert(frames.length===2&&frames[0].meta.name==='permission:request'&&frames[1].meta.name==='permission:resolved'&&frames[1].payload.outcome==='denied','saved history retains an unresolved approval');
 assert(s.pendingPermissions.size===0,'closed session still has pending approval');
 const before=fs.readFileSync(replay,'utf8');
 s.bridge.close();await tick();
 assert(fs.readFileSync(replay,'utf8')===before,'repeated close changed final history');
});
for(const phase of ['before','restore'])await check('approval requests cannot start during session closure '+phase,async()=>{
 const {e,h,s,ss}=await create();
 const local=e.hub();let decided=0;
 local.routeEvent(s,{name:'permission:request',payload:{requestId:'closing',expiresAt:130000}});
 s.bridge.decidePermission=()=>{decided++;};
 if(phase==='before')s._closing=true;
 else s._ensureBridge=async()=>{s._closing=true;};
 const r=new Res();await local.decidePermission(req({sessionId:s.id,requestId:'closing',outcome:'approved'}),r,ss);
 assert(r.statusCode===409&&decided===0,'new approval was delivered during closure');
});
await check('U11 compatible ACP restore retains original backend identity',async()=>{
 const {e,A}=acp(),h=hub(e),ss=new Map(),s=await h.createSession(ss,{makeBridge:o=>new A({...o,extra:{command:'fake'}})},e.dir);await h.submit(req({query:'prior'}),new Res(),s);await tick();await h.shutdownHub(undefined,ss);const meta=JSON.parse(fs.readFileSync(path.join(e.dir,'hub-sessions',s.id+'.meta.json')));assert(meta.backendId==='acp','backend identity not saved');const restored=await h.createSession(ss,{makeBridge:o=>new A({...o,extra:{command:'fake'}})},e.dir,{...meta,replay:[]});await restored._ensureBridge();assert(restored.bridge.backendId==='acp'&&restored.replay.some(f=>f.includes('prior')),'compatible history lost');
});
await check('U11 mismatched bridge constructors refuse before initialization',async()=>{
 const {A,calls}=acp();let rejected=false;try{new A({restoreBackend:'ash',extra:{command:'fake'}})}catch{rejected=true}assert(rejected&&calls.length===0,'ACP child initialized for Ash history');const e=env(),sf=ast('src/bridges/ash.ts'),ctor=find(sf,n=>ts.isConstructorDeclaration(n));const js=ts.transpileModule('(class extends Object {backendId="ash";'+ctor.getText(sf)+'})',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,C=vm.runInContext(js,e.context);rejected=false;try{new C({restoreBackend:'acp'})}catch(err){rejected=err.message.includes('another backend')}assert(rejected,'Ash initialized for ACP history');
});
await check('U13 unchanged placeholder still reveals saved key and hides it again',async()=>{
 const u=ui(),provider=new El(),key=new El(),toggle=new El();provider.value='A';key.value='masked';Object.assign(u.e.context,{configProvider:provider,configApikey:key,configApikeyToggle:toggle,apiKeyVisible:false,apiKeyRequest:0,_maskedApiKey:'',_revealedApiKey:'',originalApiKey:'masked',fetch:async()=>({ok:true,json:async()=>({apiKey:'FAKE-KEY'})})});const reveal=callback('web/js/config-panel.js','configApikeyToggle?.addEventListener','click',u.e.context);await reveal();assert(key.value==='FAKE-KEY'&&key.type==='text','saved key no longer revealed');await reveal();assert(key.value==='masked'&&key.type==='password','hide failed');
});
await check('U18 same-session folder expansion and collapse still work',async()=>{
 const u=ui(),cache=new Map(),row=new El();row.dataset.path='src';row.after=el=>row.added=el;u.doc.createDocumentFragment=()=>new El();Object.assign(u.e.context,{expandedDirs:()=>cache,currentSessionId:()=> 'aaaaaa',fetchAbort:new AbortController(),filesPanel:new El(),fetchSubdir:async()=>({files:[{name:'file',kind:'file'}]}),makeEntryEl:()=>new El()});const expand=variable('web/js/files-panel.js','toggleDir',u.e.context);await expand(row);assert(cache.has('src'),'folder not expanded');await expand(row);assert(!cache.has('src')&&row.added.removed,'folder not collapsed');
});

await check('U09 JSON literals remain valid ACP text prompts',async()=>{
 const {A,calls}=acp(),b=new A({extra:{command:'fake'}});await b.ready();for(const text of ['null','42','false','{"query":"just text"}']){await b.submit(text);assert(calls.at(-1).params.prompt[0].text===text,'JSON text was misclassified');}
});
await check('U15 closing an unopened conversation is a no-op',async()=>{
 const u=ui();let calls=0;Object.assign(u.e.context,{openTabs:signal([]),sessions:new Map(),fetch:()=>{calls++}});await variable('web/js/session-manager.js','closeTab',u.e.context)('aaaaaa');assert(calls===0,'closed an unopened conversation');
});

clearTimeout(watchdog);console.log(JSON.stringify({checks:findings.length,passed:findings.filter(f=>f.passed).length}));if(findings.some(f=>!f.passed))process.exitCode=1;
})().catch(e=>{clearTimeout(watchdog);console.error(e);process.exitCode=1});
