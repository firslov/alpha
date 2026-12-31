// Isolated loopback regression for a second desktop conversation backend.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { env, Bridge, fs, path } = require('./harness.cjs');

test('unarchiving publishes backend availability at commit, not before registry changes', async () => {
  for (const initiallyEnabled of [false,true]) {
    const e=env(),{createSession}=e.hub(), sessions=new Map();
    const kind='fixture-chat', backend={label:'Fixture'};
    let enabled=initiallyEnabled;
    const pending=Promise.withResolvers(),commit=Promise.withResolvers();
    const restore=createSession(sessions,{
      makeBridge:()=>assert.fail('unarchive must not start a lazy backend'),
      backendIdentity:()=>enabled?backend:undefined,
      backendUnavailable:()=>enabled?undefined:'Fixture backend unavailable',
      beforeRestorePublication:()=>{pending.resolve();return commit.promise;},
    }, e.dir, {id:'abc123',kind,replay:[],startedAt:1});
    try {
      await pending.promise;
      assert.equal(sessions.size,0,'archive index publication must still precede registry publication');
      enabled=!initiallyEnabled;commit.resolve();
      const session=await restore;assert.equal(sessions.get(session.id),session);
      assert.equal(session.backendUnavailable,enabled?undefined:'Fixture backend unavailable');
    } finally {commit.resolve();await restore;}
  }
});

test('reconnected external sessions ignore events, errors and repeated close from older bridges', async () => {
  const e=env(), {createSession,shutdownHub}=e.hub(), sessions=new Map();
  const s=await createSession(sessions,{makeBridge:opts=>new Bridge(opts)},e.dir,undefined,'fixture-chat');
  try {
    for (let i=0;i<2;i++) {
      const old=s.bridge;
      old.close(); await s._ensureBridge();
      const live=s.bridge;
      assert.notEqual(live,old);
      live.emit('event',{name:'agent:info',payload:{model:'current'}});
      const before=s.replay.length;
      old.emit('event',{name:'agent:info',payload:{model:'stale'}});
      old.emit('error',new Error('late error')); old.close();
      assert.equal(s.lastAgentInfo.model,'current');
      assert.equal(s.replay.length,before);
      assert.equal(s.bridge,live);
    }
  } finally { await shutdownHub(undefined,sessions); }
});

test('ordinary external conversations keep their first successful title on cold reopen, including legacy metadata', async () => {
  const e=env({globals:{Date,setTimeout,clearTimeout,setInterval,clearInterval}}), {startHub}=e.hub();
  const kind='fixture-chat'; let hub,base;
  const registration={kind,label:'Fixture Chat',providerLabel:'Fixture',makeBridge(options){
    return Object.assign(new Bridge(options),{backendId:'fixture-bridge',async submit(query){
      this.messages.push({role:'user',content:query});return {stopReason:'done'};
    }});
  }};
  const boot=async()=>{
    hub=startHub({host:'127.0.0.1',port:0,conversationBackends:[registration],makeBridge:()=>assert.fail('unexpected main Agent')});
    if(!hub.server.listening)await once(hub.server,'listening');base=`http://127.0.0.1:${hub.server.address().port}`;
  };
  const api=async(route,body)=>{const r=await fetch(base+route,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});
    const text=await r.text();assert(r.ok,text);return JSON.parse(text);};
  const row=async id=>(await api('/sessions')).find(item=>item.instanceId===id);
  const idle=async id=>{for(let i=0;i<120;i++){
    const r=await row(id);if(r&&!r.isProcessing&&r.title!==registration.label)return r;
    await new Promise(resolve=>setTimeout(resolve,15));
  }throw Error('external conversation did not settle and name itself');};
  const close=async()=>{await hub.shutdown();hub=undefined;};
  const meta=id=>path.join(e.dir,'hub-sessions',id+'.meta.json');let id;
  try {
    await boot();({instanceId:id}=await api('/sessions',{cwd:e.dir,kind}));
    await api(`/${id}/submit`,{query:'First fixture title'});
    assert.equal((await idle(id)).title,'First fixture title');await close();
    const saved=JSON.parse(fs.readFileSync(meta(id),'utf8'));
    // Also cover legacy clients that did not record an explicit completion bit.
    delete saved.firstTurnDone;fs.writeFileSync(meta(id),JSON.stringify(saved));
    for (const query of ['Second fixture query','Third fixture query']) {
      await boot();await idle(id);await api(`/${id}/submit`,{query});await idle(id);await close();
      const current=JSON.parse(fs.readFileSync(meta(id),'utf8'));
      assert.equal(current.title,'First fixture title');assert.equal(current.firstQuery,'First fixture title');assert.equal(current.firstTurnDone,true);
    }
  } finally {await hub?.shutdown();}
});

test('registered chat cannot create a project backend or run a legacy review on restart', async () => {
  const e = env({ globals: { console, Date, setTimeout, clearTimeout, setInterval, clearInterval } });
  const { startHub } = e.hub();
  const kind = 'fixture-reviewer';
  let external = 0, native = 0;
  const nativePorts = new Map();
  const registration = { kind, label:'Fixture Reviewer', providerLabel:'Fixture', switchFromAgent:true,
    makeBridge(options){
      external++;
      assert.equal(options.hostAccess,undefined); assert.equal(options.conversationAccess,undefined);
      return Object.assign(new Bridge(options),{backendId:'fixture-bridge',readOnlyContext:true});
    } };
  const makeBridge = options => { native++; assert.equal(options.kind, 'agent'); nativePorts.set(options.sessionId,options); return new Bridge(options); };
  let hub, base;
  const start = async backends => {
    hub = startHub({ host:'127.0.0.1', port:0,webRoot:path.join(e.dir,'web'), makeBridge, conversationBackends:backends });
    if (!hub.server.listening) await once(hub.server,'listening');
    base = `http://127.0.0.1:${hub.server.address().port}`;
  };
  const request = (route,body) => fetch(base+route,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
  const json = async (route,body) => {
    const response=await request(route,body),text=await response.text();
    assert(response.ok,`${route} ${response.status}: ${text}`);return JSON.parse(text);
  };
  try {
    await start([registration]);
    const {instanceId:standalone}=await json('/sessions',{cwd:e.dir,kind});
    assert.equal(external,1,'a registered external kind selects its own factory');
    assert.equal(native,0);
    const {instanceId:owner}=await json('/sessions',{cwd:e.dir});
    const [project]=await json('/api/projects',{action:'create',name:'Fixture project',cwd:e.dir,add:[owner]});
    assert.equal((await request('/api/projects/session-backends')).status,404);
    for(const backend of ['google-antigravity',null,'']) {
      const r=await request('/api/projects/session',{projectId:project.id,cwd:e.dir,backend});
      assert.equal(r.status,400);assert.match(await r.text(),/provider model/);
    }
    assert.equal((await json('/sessions')).length,2,'no silent fallback to the default provider');
    const catalog=await nativePorts.get(owner).hostAccess.catalog();
    assert(!('projectSessionBackends' in catalog));
    assert(!catalog.operations.includes('conversation.createProjectWorker'));
    assert(!(await request('/sessions',{cwd:e.dir,kind:'unregistered-fixture'})).ok);
    assert(!(await request('/api/projects',{action:'members',id:project.id,add:[standalone]})).ok,'standalone sessions are not project workers');
    await hub.shutdown(); hub=undefined;
    // Seed a durable replay fixture; cold Hub must render it without a bridge.
    const dir=path.join(e.dir,'hub-sessions');
    const worker='ccba12';
    fs.writeFileSync(path.join(dir,`${worker}.meta.json`),JSON.stringify({id:worker,cwd:e.dir,title:'Prior review',startedAt:1,kind,projectWorker:true}));
    fs.writeFileSync(path.join(dir,'projects.json'),JSON.stringify([{...project,sessionIds:[owner,worker]}]));
    fs.writeFileSync(path.join(dir,`${worker}.replay.jsonl`),
      `id: 7\ndata: ${JSON.stringify({meta:{name:'agent:response-segment',source:worker},payload:{text:'Prior fixture review'}})}\n\n`);
    await start([registration]);
    const row=(await json('/sessions')).find(s=>s.instanceId===worker);
    assert.equal(row.kind,kind);assert.equal(row.projectId,project.id);assert.equal(row.projectWorker,true);
    assert.equal(row.readOnlyContext,true);assert.match(row.backendUnavailable,/read-only history/i);
    const [pinned]=await json('/api/projects',{action:'pin',id:project.id,sessionId:worker,pinned:true});
    assert.deepEqual(pinned.pinnedSessionIds,[worker]);
    assert.equal((await request('/api/projects',{action:'create',name:'Other',cwd:e.dir,add:[worker]})).status,400);
    await json('/api/projects',{action:'pin',id:project.id,sessionId:worker,pinned:false});
    const response=await request(`/events?subs=${worker}:all`);
    assert.equal(response.status,200);
    const reader=response.body.getReader();let seen='';
    try {
      const deadline=setTimeout(()=>void reader.cancel(),2500);
      try{while(!seen.includes('Prior fixture review')){const part=await reader.read();if(part.done)break;seen+=Buffer.from(part.value).toString();}}
      finally{clearTimeout(deadline);}
    } finally { await reader.cancel(); }
    assert.match(seen,/Prior fixture review/);
    assert(!(await request(`/${worker}/submit`,{query:'should not run'})).ok);
    assert.equal(external,1);assert.equal(native,1,'no fallback to the native factory');
    assert.equal(fs.existsSync(path.join(dir,`${worker}.jsonl`)),false,'external history stays outside the native tree');
  } finally { await hub?.shutdown(); }
});
