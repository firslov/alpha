process.env.ASHUB_TEST_ROOT ||= require('path').resolve(__dirname,'..');
const {env,Res,req,Bridge,assert,ts,vm,fs,path,root}=require('./harness.cjs');
const {ui,El,signal}=require('./ui-harness.cjs');const {EventEmitter}=require('events');
const tick=()=>new Promise(r=>setImmediate(r));const findings=[];
function ast(file){return ts.createSourceFile(file,fs.readFileSync(path.join(root,file),'utf8'),ts.ScriptTarget.Latest,true)}
function find(sf,p){let out;function walk(n){if(!out&&p(n))out=n;if(!out)ts.forEachChild(n,walk)}walk(sf);assert(out,'AST missing');return out;}
function variable(file,name,ctx){const sf=ast(file),n=find(sf,n=>ts.isVariableDeclaration(n)&&n.name?.text===name);return vm.runInContext('('+n.initializer.getText(sf)+')',ctx)}
function method(file,name,ctx){const sf=ast(file),n=find(sf,n=>ts.isMethodDeclaration(n)&&n.name?.text===name);return vm.runInContext(ts.transpileModule('({'+n.getText(sf)+'})['+JSON.stringify(name)+']',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,ctx)}
function callback(file,expression,event,ctx){const sf=ast(file),n=find(sf,n=>ts.isCallExpression(n)&&n.expression.getText(sf)===expression&&n.arguments[0]?.text===event);return vm.runInContext(ts.transpileModule('('+n.arguments[1].getText(sf)+')',{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText,ctx)}
function hub(e){return e.load('src/hub.ts','export const audit={startHub,createSession,closeSession,saveSessionMeta,archiveSession,unarchiveSession,shutdownHub,_flushBuf,persistReplayFile,routeEvent,submit,openSseMulti,setCwdEndpoint,updateConfig,setAutoApprove,uploadImage,serveUpload,readBody,updateTitle,loadArchivedSessions,listSessions,restoreSessions,rewindToTurn,execCommand,tagLastQueryFrame,setSessionTitle,setModelEndpoint,featuresFor,_writeLocks};').audit}
async function create(extra={}){const e=env(extra),h=hub(e),ss=new Map(),s=await h.createSession(ss,{makeBridge:o=>new Bridge(o)},e.dir);return{e,h,ss,s}}
const frame=f=>JSON.parse(f.split('data: ')[1]);
async function check(id,fn){if(process.env.ONLY&&!process.env.ONLY.split(',').some(x=>id.startsWith(x)))return;try{const detail=await fn();findings.push({id,passed:true,detail});console.log('PASS',id,JSON.stringify(detail))}catch(e){findings.push({id,passed:false,error:e.stack});console.log('FAIL',id,e.stack)}}
function acp(){const calls=[],child=new EventEmitter();child.stdout=new EventEmitter();child.stdout.setEncoding=()=>{};child.kill=()=>{};child.stdin=Object.assign(new EventEmitter(),{writable:true,end(){},write:raw=>{const m=JSON.parse(raw);calls.push(m);if(m.method==='initialize'||m.method==='session/new'||m.method==='session/load'||m.method==='session/prompt')queueMicrotask(()=>child.stdout.emit('data',JSON.stringify({jsonrpc:'2.0',id:m.id,result:m.method==='initialize'?{protocolVersion:1,agentCapabilities:{loadSession:true}}:m.method==='session/new'?{sessionId:'remote'}:{stopReason:'end_turn'}})+'\n'));}});const e=env({modules:{'node:child_process':{spawn:()=>child}}}),A=e.load('src/bridges/acp.ts').AcpBridge;return{e,A,calls,child}}

function ashEnv(extra={}){
 let created=0,killed=0,shells=0,shellKilled=0;
 const noop=()=>{},core={handlers:{define:noop,advise:noop,call:noop},bus:{on:noop,emit:noop,emitPipe:(_,p)=>p},extensionContext:()=>({bus:core.bus,getExtensionSettings:(_,defaults)=>({...defaults}),registerCommand:noop,define:noop,agent:{registerInstruction:noop,removeInstruction:noop,registerTool:noop,unregisterTool:noop,registerSkill:noop,removeSkill:noop,providers:{register:noop,unregister:noop,configure:noop},registerContextProducer:()=>noop}}),activateBackend:async()=>{},kill:()=>killed++};
 const e=env({mockNativeAgents:true,...extra,modules:{'agent-sh':{createCore:()=>{created++;return core}},'agent-sh/agent':{activateAgent:noop},'agent-sh/extensions':{loadBuiltinExtensions:async()=>[]},'agent-sh/extension-loader':{loadExtensions:async()=>[]},'agent-sh/shell':{Shell:class{constructor(){shells++}onExit(){}kill(){shellKilled++}}},'agent-sh/shell/terminal':{headlessTerminal:()=>({})},...extra.modules}});const A=e.load('src/bridges/ash.ts').AshBridge;A.prototype.wire=noop;A.prototype.registerUserProviders=noop;A.prototype.gateImageToolResults=noop;return{e,A,core,stats:()=>({created,killed,shells,shellKilled})};
}
const watchdog=setTimeout(()=>{console.error('TIMEOUT');process.exit(1)},30000);
(async()=>{
await check('Y01 failed duplicate cannot steal successful retry query ID',async()=>{
 const {e,h,s}=await create();const boxes=[];const tag=method('web/js/sse.js','agent:query-tagged',e.context);
 const consumer={state:{replaying:false},streamEl:{querySelectorAll:()=>boxes.filter(b=>!b.dataset.entryId)}};

 // Deliver raw live frames at push time, before server patching can add the ID to the query.
 const client=new Res();client.write=raw=>{const f=frame(raw);if(f.meta.name==='agent:query')boxes.push({_queryText:f.payload.query,dataset:{turn:String(boxes.length+1),queryId:f.payload.queryId}});if(f.meta.name==='agent:query-tagged')tag.call(consumer,f.payload);return true};s.sseClients.add(client);
 const original=s.bridge.submit.bind(s.bridge);s.bridge.submit=async()=>{throw Error('backend unavailable')};await h.submit(req({query:'repeat me'}),new Res(),s);await tick();await s.contextLock;s.bridge.submit=original;
 await h.submit(req({query:'intervening turn'}),new Res(),s);await tick();await s.contextLock;
 await h.submit(req({query:'repeat me'}),new Res(),s);await tick();await s.contextLock;
 const queries=s.replay.map(frame).filter(x=>x.meta.name==='agent:query').map(x=>x.payload);
 assert(!queries[0].entryId&&queries[2].entryId&&!boxes[0].dataset.entryId&&boxes[2].dataset.entryId===queries[2].entryId,'regression');
 const beforeRewind=JSON.parse(JSON.stringify(boxes));s.sseClients.delete(client);const res=new Res();await h.rewindToTurn(req({entryId:boxes[2].dataset.entryId}),res,s);
 return{serverQueries:queries,displayedBoxes:beforeRewind,rewindStatus:res.statusCode,remainingMessages:s.bridge.messages};
});
await check('Y04 skill deletion invalidates earlier scans and cached results',async()=>{
 const real=require('node:fs');let release,reached,gatePath,hold=true;const gate=new Promise(r=>release=r),ready=new Promise(r=>reached=r);
 const e=env({modules:{'node:fs':{...real,promises:{...real.promises,readdir:async(p,...args)=>{if(hold&&p===gatePath){hold=false;reached();await gate}return real.promises.readdir(p,...args)}}}}}),h=hub(e);
 const skill=path.join(e.dir,'skills','sample');fs.mkdirSync(skill,{recursive:true});fs.writeFileSync(path.join(skill,'SKILL.md'),'sample');gatePath=path.join(e.os.homedir(),'.agents','skills');e.settings.getSettings=()=>({skillPaths:[gatePath]});
 const first=new Res(),loading=h.featuresFor().skills.listInstalledSkills(req({},'/api/skills/installed','GET'),first);await ready;
 const removal=new Res();await h.featuresFor().skills.uninstallSkill(req({name:'sample',path:skill}),removal);assert(removal.statusCode===200&&!fs.existsSync(skill),'delete failed');release();await loading;
 const later=new Res();await h.featuresFor().skills.listInstalledSkills(req({},'/api/skills/installed','GET'),later);
 assert(!later.json().installed.some(x=>x.name==='sample')&&!first.json().installed.length,'regression');e.clock(116000);const expired=new Res();await h.featuresFor().skills.listInstalledSkills(req({},'/api/skills/installed','GET'),expired);
 return{deleteStatus:removal.statusCode,pathExists:fs.existsSync(skill),freshGet:later.json(),afterTTL:expired.json()};
});
await check('Y05 changing cwd within same session reloads project skills',async()=>{
 const u=ui(),a={id:'aaaaaa',state:{cwd:'/projects/A'}};u.active.value=a;u.doc.getElementById('skills-overlay').hidden=true;const calls=[];
 u.e.context.fetch=async(url,opts)=>{calls.push({url,opts});return{ok:true,json:async()=>url.startsWith('/api/skills/installed')?{installed:[{name:url.includes('%2FB')?'only-B':'only-A',path:url.includes('%2FB')?'/projects/B/.agents/skills/only-B':'/projects/A/.agents/skills/only-A'}]}:{skills:[]}}};
 const mod=u.e.load('web/js/skills-panel.js','export const audit={cwd:()=>installedCwd,uninstall};');mod.setSkillsOpen(true);await tick();const originalCalls=calls.length;
 Object.assign(u.e.context,{activeSession:u.active,CustomEvent:class{constructor(type,opts){this.type=type;this.detail=opts?.detail}},refreshCwdChip(){},refreshGitBranch(view){a.branchFor=view.state.cwd;},refreshFilesIfOpen(){}});method('web/js/sse.js','shell:cwd-change',u.e.context).call(a,{cwd:'/projects/B'});await tick();
 assert(a.branchFor==='/projects/B','branch refresh should use the new directory');
 const sent=await mod.audit.uninstall('only-A',{path:'/projects/A/.agents/skills/only-A',cwd:'/projects/A'});
 assert(a.state.cwd==='/projects/B'&&mod.audit.cwd()==='/projects/B'&&calls.length===originalCalls+2&&sent===false,'regression');return{activeCwd:a.state.cwd,displayedSkillsCwd:mod.audit.cwd(),newRequests:calls.length-originalCalls,oldRowActionSent:sent,listHTML:u.doc.getElementById('skills-installed-list').innerHTML};
});

await check('Y07 failed tab title save restores confirmed state and reports error',async()=>{
 const real=require('node:fs');let fail=false;const {e,h,s}=await create({modules:{'node:fs':{...real,promises:{...real.promises,writeFile:async(p,...args)=>{if(fail&&String(p).endsWith('.meta.json.tmp'))throw Error('EACCES metadata');return real.promises.writeFile(p,...args)}}}}});await h.setSessionTitle(s,'original',true);fail=true;const u=ui(),meta={title:'original'},label=new El(),btn=new El(),notifications=[];let input,status;
 label.textContent='original';label.replaceWith=x=>input=x;btn.querySelector=()=>label;u.doc.createElement=()=>{const el=new El();el.select=()=>{};return el};
 Object.assign(u.e.context,{editingId:null,openTabs:{peek:()=>['aaaaaa']},getSession:()=>meta,render(){},toast:x=>notifications.push(x),fetch:async(url,opts)=>{const r=new Res();try{await h.updateTitle(req(JSON.parse(opts.body)),r,s)}catch(err){r.writeHead(500);r.end(String(err))}status=r.statusCode;return{ok:status===200,status,text:async()=>r.body}}});variable('web/js/tabs.js','startRename',u.e.context)(btn,'aaaaaa');input.value='unsaved name';await input.events.blur[0]();
 assert(status===500&&meta.title==='original'&&s.title==='original'&&notifications.length===1,'regression');return{httpStatus:status,persistedTitle:JSON.parse(fs.readFileSync(path.join(e.dir,'hub-sessions',s.id+'.meta.json'),'utf8')).title,serverMemoryTitle:s.title,displayedTitle:meta.title,errorNotifications:notifications.length};
});

await check('Y01 live and optimistic user boxes keep exact query correlation',async()=>{
 const u=ui(),boxes=[],rootEl={querySelector:()=>null,querySelectorAll:()=>boxes.filter(b=>b.classList.contains('pending'))};
 const session={state:{currentTurn:0,replaying:false},streamEl:rootEl};Object.assign(u.e.context,{CSS:{escape:String},closeReply(){},finalizeThinking(){},finalizeLiveOutput(){},resetCompletedTools(){},startNewSegment(){},renderTurnSep(){},createUserBox:q=>{const b=new El();b._queryText=q;return b},append:(s,b)=>boxes.push(b)});
 u.e.context.findQueued=u.e.load('web/js/queued-messages.js').findQueued;
 const query=method('web/js/sse.js','agent:query',u.e.context),tag=method('web/js/sse.js','agent:query-tagged',u.e.context);query.call(session,{query:'same',queryId:'first'});const optimistic=new El();optimistic._queryText='same';optimistic.classList.add('pending');boxes.push(optimistic);query.call(session,{query:'same',queryId:'second'});
 rootEl.querySelectorAll=()=>boxes.filter(b=>!b.dataset.entryId);tag.call(session,{query:'same',queryId:'second',entryId:'good'});assert(!boxes[0].dataset.entryId&&optimistic.dataset.entryId==='good'&&optimistic.dataset.queryId==='second','tag matched by text');tag.call(session,{query:'same',entryId:'legacy'});assert(!boxes[0].dataset.entryId,'legacy tag stole failed box');
});
await check('Y01 replay and reconnect preserve query IDs and confirmed entry IDs',async()=>{
 const {e,h,s,ss}=await create();for(const query of ['same','same']){await h.submit(req({query}),new Res(),s);await tick();await s.contextLock}const before=s.replay.map(frame).filter(f=>f.meta.name==='agent:query').map(f=>f.payload);await h.shutdownHub(undefined,ss);const restored=await h.createSession(ss,{makeBridge:o=>new Bridge(o)},e.dir,{id:s.id,title:'saved',startedAt:1,replay:[]});const res=new Res();await h.openSseMulti(Object.assign(new EventEmitter(),{headers:{}}),res,ss,s.id+':all','');const after=restored.replay.map(frame).filter(f=>f.meta.name==='agent:query').map(f=>f.payload);assert(after.length===2&&after.every((p,i)=>p.queryId===before[i].queryId&&p.entryId===before[i].entryId),'query identity changed');
});
await check('Y05 cwd changes while hidden defer loads and background changes do not refresh active skills',async()=>{
 const u=ui();u.doc.getElementById('skills-overlay').hidden=true;const calls=[];u.e.context.fetch=async url=>{calls.push(url);return{ok:true,json:async()=>({skills:[],installed:[]})}};const mod=u.e.load('web/js/skills-panel.js');u.doc.dispatchEvent({type:'ash:cwd-change',detail:{sessionId:'bbbbbb'}});assert(!calls.length,'background event loaded active skills');u.active.peek().state.cwd='/new';u.doc.dispatchEvent({type:'ash:cwd-change',detail:{sessionId:'aaaaaa'}});assert(!calls.length,'hidden overlay loaded');mod.setSkillsOpen(true);await tick();assert(calls.some(s=>s.includes('cwd=%2Fnew')),'reopen used old cwd');const n=calls.length;u.doc.dispatchEvent({type:'ash:cwd-change',detail:{sessionId:'bbbbbb'}});assert(calls.length===n,'background cwd refreshed active panel');
});
for(const ok of [false,true])await check('Y07 sidebar title '+(ok?'success requests confirmed refresh':'failure is visible without optimistic label'),async()=>{
 const u=ui(),li=new El(),title=li.querySelector('.session-title');title.textContent='original';let input,refreshes=0;title.insertAdjacentElement=(where,el)=>input=el;u.doc.createElement=()=>{const e=new El();e.select=()=>{};return e};const warnings=[];Object.assign(u.e.context,{editingId:null,sessionList:new El(),toast:x=>warnings.push(x),renderSessions:()=>refreshes++,fetch:async()=>({ok,status:500,text:async()=> 'write failed'})});variable('web/js/sidebar.js','startTitleEdit',u.e.context)(li,'aaaaaa','original');input.value='new';await input.events.blur[0]();assert(title.textContent==='original'&&refreshes===1&&warnings.length===(ok?0:1),'title UI lied about saved state');
});
await check('Y07 title failure can retry and subsequent serialized rename wins',async()=>{
 const real=require('fs');let fail=false;const {e,h,s}=await create({modules:{'node:fs':{...real,promises:{...real.promises,writeFile:async(p,...args)=>{if(fail&&String(p).endsWith('.meta.json.tmp'))throw Error('full');return real.promises.writeFile(p,...args)}}}}});await h.setSessionTitle(s,'original',true);fail=true;await h.setSessionTitle(s,'failed',true).catch(()=>{});assert(s.title==='original'&&s.userTitle==='original','failed name stuck');fail=false;await Promise.all([h.setSessionTitle(s,'retry',true),h.setSessionTitle(s,'latest',true)]);const saved=JSON.parse(fs.readFileSync(path.join(e.dir,'hub-sessions',s.id+'.meta.json'),'utf8'));assert(saved.title==='latest'&&s.title==='latest'&&!s._titleDirty,'retry/serialized title lost');
});
await check('Y07 tab successful save requests shared title refresh',async()=>{
 const u=ui(),meta={title:'original'},label=new El(),btn=new El();let input,refreshed=0;label.textContent='original';label.replaceWith=x=>input=x;btn.querySelector=()=>label;u.doc.createElement=()=>{const e=new El();e.select=()=>{};return e};u.doc.addEventListener('sse:title',()=>refreshed++);Object.assign(u.e.context,{editingId:null,openTabs:{peek:()=>['aaaaaa']},getSession:()=>meta,render(){},toast(){throw Error('unexpected failure')},fetch:async()=>({ok:true})});variable('web/js/tabs.js','startRename',u.e.context)(btn,'aaaaaa');input.value='new';await input.events.blur[0]();assert(refreshed===1&&meta.title==='original','title refresh missing');
});


clearTimeout(watchdog);console.log(JSON.stringify({checks:findings.length,passed:findings.filter(x=>x.passed).length,failed:findings.filter(x=>!x.passed).length}));if(findings.some(x=>!x.passed))process.exitCode=1;
})().catch(e=>{clearTimeout(watchdog);console.error(e);process.exitCode=1});
