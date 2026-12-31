const test = require('node:test');
const assert = require('node:assert/strict');
const {once, EventEmitter} = require('node:events');
const {env, Bridge, root, path} = require('./harness.cjs');
const {createDebugHost} = require('../electron/self-debug.cjs');
const notes = {reason:'rebuild', next:'check the saved workflow'};

test('desktop debug: real Hub flush, restore same history and consume once', {timeout:12000}, async t => {
  const fixture = env({globals:{setInterval,clearInterval,setTimeout,clearTimeout}});
  const {startHub} = fixture.hub();
  let hub, url, ticket, builds=0;
  const turns=[];
  const host={local:req=>req.headers['x-fixture']==='main',workspace:cwd=>cwd===fixture.dir,
    async build(){builds++},cancel(){},async restart(receipt){ticket=receipt}};
  let snapshotMode;
  class Agent extends Bridge {
    async snapshot(){
      if (!snapshotMode) return super.snapshot();
      assert(this.before>1,'a previous non-root history is present');
      if (snapshotMode==='prefix') return {messages:this.messages.slice(0,2)};
      return {messages:snapshotMode==='stale'?this.messages.slice(0,this.before):[{role:'user',content:'unrelated'}]};
    }
    async submit(text){
      const debug=this.opts.selfDebug;
      turns.push({text, available:debug?.available(), resuming:debug?.resuming?.(), previous:this.messages.map(m=>m.content)});
      this.before=this.messages.length;
      this.messages.push({role:'user',content:text});
      if(text==='local') {
        // The provider may reuse the same call ID and identical input on the next turn.
        this.messages.push({role:'assistant',tool_calls:[{id:'call',type:'function',function:{name:'alpha_restart',arguments:JSON.stringify(notes)}}]});
        const content=await debug.prepare(notes,new AbortController().signal);
        this.messages.push({role:'tool',tool_call_id:'call',content});
      }
      this.messages.push({role:'assistant',content:'test reply'});
      return {stopReason:'end_turn'};
    }
  }
  async function boot(){
    hub=startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:opts=>new Agent(opts),selfDebug:host});
    await once(hub.server,'listening');url=`http://127.0.0.1:${hub.server.address().port}`;
  }
  const post=async(route,body,local=false)=>{const r=await fetch(url+route,{method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json','x-fixture':local?'main':'remote'}});assert.equal(r.status,200);return r.json()};
  await boot();t.after(()=>hub.shutdown());
  const {instanceId:id}=await post('/sessions',{cwd:fixture.dir});
  await post(`/${id}/submit`,{query:'remote'});
  assert.equal(turns[0].available,false);
  await post(`/${id}/submit`,{query:'local'},true);
  for(let n=0;!ticket&&n<100;n++)await new Promise(r=>setTimeout(r,10));
  assert.equal(turns[1].available,true);assert.equal(builds,1);assert.equal(ticket?.session,id);
  await hub.shutdown();await boot();
  await hub.resumeDebug(ticket,false);
  await assert.rejects(hub.resumeDebug(ticket,false),/consumed/);
  assert.equal(turns.length,3);assert.match(turns[2].text,/check the saved workflow/);
  assert(turns[2].previous.includes('local'));assert.equal(turns[2].available,true);
  assert.deepEqual(turns.map(turn=>turn.resuming),[false,false,true]);
  await post(`/${id}/submit`,{query:turns[2].text},true);
  assert.equal(turns[3].resuming,false,'pasted restart text is not a host resume');
  ticket=undefined;
  await post(`/${id}/submit`,{query:'local'},true);
  for(let n=0;!ticket&&n<100;n++)await new Promise(r=>setTimeout(r,10));
  assert.equal(ticket?.session,id);
  await hub.shutdown();await boot();
  await hub.resumeDebug(ticket,true);
  assert.equal(turns.at(-1).resuming,false,'rollback requires diagnosis rather than unattended workflow advancement');
  const outcomes=[];
  host.restart=async()=>outcomes.push('restart');host.cancel=()=>outcomes.push('cancel');
  for(const mode of ['stale','stale','prefix','desynced']) {
    snapshotMode=mode;
    const count=outcomes.length;
    await post(`/${id}/submit`,{query:'local'},true);
    for(let n=0;outcomes.length===count&&n<100;n++)await new Promise(r=>setTimeout(r,10));
  }
  assert.deepEqual(outcomes,['cancel','cancel','cancel','cancel'],'repeated stale, shortened and desynced captures must not restart from an old leaf');
});

test('cancel, busy peer, mismatched history and failed capture never authorize restart',async()=>{
  const {createSelfDebug}=env().load('src/services/self-debug.ts');
  const session={id:'aaaaaa',cwd:'repo',kind:'agent',bridge:{},store:{getActiveLeaf:()=> 'leaf',getRootId:()=> 'root'}};
  const sessions=new Map([[session.id,session]]), signal=new AbortController().signal;
  const events=[];const host={workspace:()=>true,build:async()=>events.push('build'),cancel:()=>events.push('cancel'),restart:async()=>events.push('restart')};
  const turn={local:true};const create=()=>createSelfDebug(host,sessions,signal,()=>turn,s=>!!s.busy,async()=>events.push('submit'));
  const debug=create(),tool=debug.tool(session.id,()=>session.bridge);
  sessions.set('peer',{busy:true});await assert.rejects(tool.prepare(notes,signal),/other work/);sessions.delete('peer');
  await tool.prepare(notes,signal);turn.finish(false);
  const peer={...session,id:'bbbbbb',bridge:{}};
  sessions.set(peer.id,peer);
  assert(debug.tool(peer.id,()=>peer.bridge).available(),'cancelled restart must release the reservation');
  await tool.prepare(notes,signal);turn.local=false;turn.finish(false);
  turn.local=true;
  await tool.prepare(notes,signal);
  session.busy=true;turn.finish(true);session.busy=false;
  assert.deepEqual(events.slice(-2),['build','cancel'],'current session became busy during checkpoint');
  assert(debug.tool(peer.id,()=>peer.bridge).available(),'busy restart must release the reservation');
  const recovery=create(),ticket={session:session.id,cwd:'repo',leaf:'wrong',id:'r'};
  await assert.rejects(recovery.resume(ticket,false),/changed/);
  assert(recovery.tool(peer.id,()=>peer.bridge).available(),'failed resume must release the reservation');
  await assert.rejects(recovery.resume(ticket,false),/consumed/);
  assert.deepEqual(events,['build','cancel','build','cancel','build','cancel']);
  const resumed=create(),other=resumed.tool(peer.id,()=>peer.bridge);
  await resumed.resume({...ticket,leaf:'leaf'},false);
  assert(!other.available(),'the original debug session still owns the handoff');
  sessions.delete(session.id);
  assert(other.available(),'a removed owner cannot permanently block a fresh local debug turn');
  assert(!other.resuming(),'a different session cannot inherit a resume');
  turn.local=false;assert(!other.available(),'a remote turn remains ineligible');
});

test('a live Hub error cannot send a startup failure that disables subsequent builds', async t => {
  const channel=new EventEmitter(), sent=[];
  channel.connected=true;channel.send=m=>sent.push(m.type);
  const host=createDebugHost({quit:()=>assert.fail('unexpected quit')},channel);
  t.mock.method(console,'error',()=>{});
  host.bind(async()=>{});host.ready();host.failed(Error('runtime error'));
  const build=host.build('next',new AbortController().signal);
  channel.emit('message',{type:'built',id:'next'});await build;
  assert.deepEqual(sent,['ready','build']);
});

test('desktop will not hand off on failed save, ordinary quit or a second resume',async()=>{
  const channel=new EventEmitter(),sent=[];channel.connected=true;channel.send=(m,cb)=>{sent.push(m.type);cb?.()};
  let resumed=0,recovered=0;
  const host=createDebugHost({window:()=>null,shutdown:async()=>{throw Error('disk full')},recover:()=>recovered++,quit:()=>assert.fail('unexpected quit')},channel);
  host.bind(async()=>resumed++);host.ready();
  channel.emit('message',{type:'resume'});channel.emit('message',{type:'resume'});
  await assert.rejects(host.restart({id:'one'}),/disk full/);assert.equal(recovered,1);
  host.beforeQuit();await assert.rejects(host.restart({id:'two'}),/closed/);
  assert.deepEqual(sent,['ready','quit']);assert.equal(resumed,1);
});
