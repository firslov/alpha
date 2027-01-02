const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { env, Bridge, fs, path, root } = require('./harness.cjs');
const { createHash } = require('node:crypto');
const tick = () => new Promise(resolve => setImmediate(resolve));
const readReplay = require('./replay-fixture.cjs');
async function recentRows(base,id) {
  const events = await readReplay(await fetch(`${base}/events?subs=${id}:recent`));
  return events.find(e => e.meta.name === 'hub:conversation-history').payload.context;
}

async function fixture(t, onResponse = () => {}) {
  const e = env();
  const h = e.load('src/hub.ts', 'export const replayAudit = {createSession,openSseMulti,routeEvent,sseFrame,rebuildReplay,shutdownHub,archiveSession,getSseWriter};').replayAudit;
  const sessions = new Map(), s = await h.createSession(sessions, {makeBridge:o=>new Bridge(o)}, e.dir);
  const responses = new Map(), clients = [];
  s.replay = Array.from({length:1200}, (_, index) => h.sseFrame({source:s.id,name:'agent:tool-completed',ts:1},
    {toolCallId:'history-'+index,success:true,marker:index,text:'history '+index+' '+'x'.repeat(300)}));
  const server = http.createServer((req,res) => {
    responses.set(req.url,res);onResponse(req,res);
    void h.openSseMulti(req,res,sessions,s.id+':all','',req.url.startsWith('/mobile')).catch(error=>res.destroy(error));
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  t.after(async()=>{for(const client of clients)client.close();server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await h.shutdownHub(undefined,sessions);});
  const connect = name => new Promise((resolve,reject) => {
    const request = http.get(`http://127.0.0.1:${server.address().port}/${name}`, response => {
      const events=[];let tail='',failure;const waits=new Set();
      const notify=()=>{for(const check of [...waits])check();};
      response.setEncoding('utf8');
      response.on('data', chunk=>{tail+=chunk;let end;while((end=tail.indexOf('\n\n'))>=0){const raw=tail.slice(0,end);tail=tail.slice(end+2);const data=raw.split('\n').find(line=>line.startsWith('data: '));if(data)events.push(JSON.parse(data.slice(6)));}notify();});
      response.on('error',error=>{failure=error;notify();});
      const client={events,close(){request.destroy();response.destroy();},until(predicate){
        if(predicate(events))return Promise.resolve();
        return new Promise((done,fail)=>{const timeout=setTimeout(()=>finish(Error('SSE predicate timed out')),5000);
          const finish=error=>{clearTimeout(timeout);waits.delete(check);error?fail(error):done();};
          const check=()=>{if(failure)finish(failure);else if(predicate(events))finish();};waits.add(check);check();});
      }};
      clients.push(client);resolve(client);
    });request.on('error',reject);
  });
  const attached = async name => {for(let n=0;n<100;n++){if(s.sseClients.has(responses.get('/'+name)))return;await tick();}throw Error('SSE subscription did not attach');};
  return {h,s,sessions,responses,connect,attached};
}

async function queueReplayFixture(t, onResponse = () => {}) {
  const e=env();
  const h=e.load('src/hub.ts','export const queueAudit={startHub,sseFrame,routeEvent,rebuildReplay,owners:_replayOwners};').queueAudit;
  class QueueBridge extends Bridge {
    withdrawQueued() { return true; }
    updateQueued(_, _query, promote) { return promote ? 'steer' : 'queue'; }
  }
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new QueueBridge(o)});
  t.after(()=>hub.shutdown());
  if(!hub.server.listening)await once(hub.server,'listening');
  const address=hub.server.address(), base=`http://127.0.0.1:${address.port}`;
  const post=async (url,body)=>fetch(base+url,{method:'POST',body:JSON.stringify(body)});
  const create=await post('/sessions',{cwd:e.dir,kind:'agent'});
  assert.equal(create.status,200);
  const {instanceId:id}=await create.json(), s=h.owners.get(id);
  hub.server.prependListener('request',(req,res)=>{if(req.url?.startsWith('/events?'))onResponse(req,res);});
  const connect=async (mode)=>{
    const response=await fetch(`${base}/events?subs=${id}:${mode}`,{signal:AbortSignal.timeout(8000)});
    assert.equal(response.status,200);
    const reader=response.body.getReader(), decoder=new TextDecoder();
    t.after(()=>reader.cancel());
    let tail='';
    return async predicate=>{
      const events=[];
      for(;;){
        const end=tail.indexOf('\n\n');
        if(end===-1){const {value,done}=await reader.read();assert(!done,'stream ended before frame');tail+=decoder.decode(value,{stream:true});continue;}
        const raw=tail.slice(0,end);tail=tail.slice(end+2);
        const data=raw.split('\n').find(line=>line.startsWith('data: '));
        if(data){const event=JSON.parse(data.slice(6));events.push(event);if(predicate(event))return events;}
      }
    };
  };
  const frame=(name,payload)=>h.sseFrame({source:id,name,ts:1},payload);
  const queue=async()=>{const response=await fetch(`${base}/${id}/queue`);assert.equal(response.status,200);return response.json();};
  return {h,s,id,base,post,connect,frame,queue,clock:e.clock,timers:e.timers,load:e.load};
}
const replayEnding=event=>event.meta.name==='hub:replay-done';
const queuedControls=events=>events.filter(e=>['agent:queued','agent:queue-updated'].includes(e.meta.name));

// Exercise the native queue (including the order in which it reports a
// rejected turn), substituting only the model and provider preparation.
async function nativeQueue(t) {
  const fixture=await queueReplayFixture(t);
  const {load,s,id,post}=fixture, bridge=s.bridge, sent=[];
  const ash=load('src/bridges/ash.ts').AshBridge.prototype;
  for(const key of ['submit','isProcessing','assertCanSubmit','parseSubmission','withdrawQueued','drainQueue'])bridge[key]=ash[key];
  Object.assign(bridge,{backendId:'ash',backendRegistered:true,supportsQueue:true,queryQueue:[],queuedIds:[],
    assertOpen(){},assertCodexAvailable(){},async syncCodex(){},core:{bus:{emit(name,payload){
      if(name!=='agent:submit')return;
      sent.push(payload);bridge.messages.push({role:'user',content:payload.query});
    }}}});
  const submit=async(query,images)=>{
    const r=await post(`/${id}/submit`,{query,images});assert.equal(r.status,200);return r.json();
  };
  const settle=async error=>{
    const turn=bridge.pendingTurn;bridge.pendingTurn=null;
    if(error)turn.reject(error);else turn.resolve({stopReason:'end_turn'});
    await tick();await s.contextLock;
  };
  return {...fixture,bridge,sent,submit,settle};
}

test('active reconnect shows saved queries once across a compaction, same-text steer and rolling reply', async t=>{
  const {s,h,submit,settle,bridge,connect,clock,frame}=await nativeQueue(t);
  const read=async mode=>{
    const events=await (await connect(mode))(replayEnding);
    assert.equal(events.at(-1).payload.activity,s.isProcessing);
    const context=events.find(e=>e.meta.name==='hub:conversation-history').payload.context;
    const live=name=>events.filter(e=>e.meta.name===name).map(e=>e.payload);
    return {users:context.filter(r=>r.role==='user'),queries:live('agent:query'),
      replies:[...context.filter(r=>r.role==='assistant').map(r=>r.text),...live('agent:response-segment').map(p=>p.text)]};
  };
  const text='same prompt';clock(11000);await submit(text);
  const emit=(name,payload)=>h.routeEvent(s,{name,payload});
  const chunk=value=>emit('agent:response-chunk',{blocks:[{type:'text',text:value}]});
  const flood=()=>s.replay.push(...Array.from({length:420},()=>frame('agent:usage',{})));
  flood(); assert.deepEqual((await read('recent')).queries.map(q=>q.query),[text]);
  clock(22000);await s.capture.flush();
  const first=(await read('recent'));
  assert.deepEqual(first.queries,[],'do not resend an opening that is already in the transcript');
  assert.deepEqual(first.users.map(r=>r.ts),[11000]);
  bridge.messages.push({role:'user',content:text});emit('agent:steer-submit',{query:text,queueId:'extra'});
  const steering=await read('recent');
  assert.deepEqual(steering.queries.map(q=>[q.query,q.steering]),[[text,true]],'same-text steer is not the saved original');
  chunk('saved reply');emit('agent:tool-started',{name:'read_file',toolCallId:'read'});
  bridge.messages.push({role:'assistant',content:'saved reply'});
  clock(33000);await s.capture.flush();
  const kept=s.capture.getEntryIdAt(1);await s.store.appendCompaction(kept,10000);
  const view=s.store.buildBranchWithIds();s.capture.resetTo(view.entryIds);bridge.messages=view.messages;
  flood();chunk('live tail');
  for(const mode of ['recent','recent&view=mobile-paged','recent']) {
    const page=await read(mode);
    assert.deepEqual(page.users.map(r=>[r.text,r.ts]),[[text,11000],[text,22000]]);
    assert.notEqual(page.users[0].id,page.users[1].id);
    assert.deepEqual(page.queries,[]);assert.deepEqual(page.replies,['saved reply','live tail']);
  }
  bridge.messages.push({role:'assistant',content:'live tail'});await settle();
  const tags=s.replay.map(f=>JSON.parse(f.split('\ndata: ')[1])).filter(e=>e.meta.name==='agent:query-tagged');
  assert.deepEqual(Array.from(tags,e=>e.payload.entryId),[first.users[0].id,kept]);
  assert.equal(tags[1].payload.bindings.at(-1).entryId,s.store.getActiveLeaf(),'final receipt still covers the tail');
  assert.deepEqual((await read('recent')).replies,['saved reply','live tail']);
});

test('oversized new query replaces the previous failed turn in the active replay fallback',async t=>{
  const {s,h,submit,bridge,connect,settle}=await nativeQueue(t);
  s.isProcessing=true;h.routeEvent(s,{name:'agent:query',payload:{query:'previous failed request'}});
  h.routeEvent(s,{name:'agent:error',payload:{message:'not captured'}});s.isProcessing=false;
  const long='current '+'𠮷'.repeat(26000);await submit(long,[{data:'aW1hZ2U=',mimeType:'image/png'}]);
  assert.equal(bridge.messages.at(-1).content,long);
  const events=await (await connect('recent'))(replayEnding);
  const queries=events.filter(e=>e.meta.name==='agent:query');assert.equal(queries.length,1);
  assert(queries[0].payload.query.startsWith('current '),'must not resurrect the previous query');
  assert(long.startsWith(queries[0].payload.query) && queries[0].payload.query.length<=2048);
  assert(!/[\uD800-\uDBFF]$/.test(queries[0].payload.query));
  assert.equal(queries[0].payload.previewOnly,true,'a truncated query is not a retry payload');
  const full=await (await connect('all'))(replayEnding);
  const original=full.find(e=>e.meta.name==='agent:query'&&e.payload.query===long).payload;
  assert(original.images[0].id && !original.images[0].data);
  assert.deepEqual(queries[0].payload.images,original.images,'truncating the text must not hide a small uploaded image reference');
  h.routeEvent(s,{name:'agent:response-chunk',payload:{blocks:[{type:'text',text:'uncommitted answer'}]}});
  await settle(Error('interrupted'));
  const interrupted=await (await connect('recent'))(replayEnding);
  assert.deepEqual(interrupted.filter(e=>e.meta.name==='agent:response-segment').map(e=>e.payload.text),['uncommitted answer']);
  assert.equal(interrupted.filter(e=>e.meta.name==='agent:error').length,1);
});

test('a stamped saved answer is not repeated when a large query or a long tool gap exceeds the proof window',async t=>{
  const {s,h,submit,settle,bridge,connect,frame}=await nativeQueue(t);
  for(const query of ['𠮷'.repeat(26000),'ordinary']) {
    await submit(query);
    if(query==='ordinary')s.replay.push(...Array(2500).fill(frame('agent:usage',{})));
    const chunk=text=>h.routeEvent(s,{name:'agent:response-chunk',payload:{blocks:[{type:'text',text}]}});
    chunk('saved');h.routeEvent(s,{name:'agent:tool-started',payload:{toolCallId:'lookup',name:'read_file'}});
    bridge.messages.push({role:'assistant',content:'saved'});await s.capture.flush();
    chunk('saved'); // Identical bytes at a different offset are a live continuation.
    for (const mode of ['recent','recent&view=mobile-paged']) {
      const events=await (await connect(mode))(replayEnding);
      assert.equal(events.find(e=>e.meta.name==='hub:conversation-history').payload.context.at(-1).text,'saved');
      assert.deepEqual(events.filter(e=>e.meta.name==='agent:response-segment').map(e=>[e.meta.timeline.offset,e.payload.text]),[[5,'saved']]);
    }
    bridge.messages.push({role:'assistant',content:'saved'});await settle();
  }
});

test('native queue: a cross-midnight wait keeps admission time through rebuild and history pagination',async t=>{
  const {h,s,id,base,clock,submit,settle,bridge,connect}=await nativeQueue(t);
  const sent=Date.UTC(2026,11,30,14,56,57,968), started=sent+6252158;
  clock(sent-1000);await submit('first');clock(sent);await submit('queued');
  clock(started);await settle();bridge.drainQueue();await tick();
  clock(started+146000);await settle();
  const event=s.replay.map(f=>JSON.parse(f.split('\ndata: ')[1])).find(e=>e.meta.name==='agent:query'&&e.payload.query==='queued');
  assert.equal(event.meta.ts,started,'event still marks dispatch');
  assert.equal(event.payload.submittedAt,sent);
  const rows=async()=> (await (await connect('recent'))(replayEnding)).find(e=>e.meta.name==='hub:conversation-history').payload;
  assert.equal((await rows()).context.find(m=>m.text==='queued').ts,sent);
  const {messages,entryIds}=s.store.buildBranchWithIds();
  await h.rebuildReplay(s,messages,entryIds);
  assert.equal((await rows()).context.find(m=>m.text==='queued').ts,sent);
  await s.store.appendMessages(Array.from({length:24},()=>({role:'assistant',content:'later'})));
  const page=await fetch(`${base}/${id}/conversation-history?before=${encodeURIComponent((await rows()).before)}`);
  assert.equal(page.status,200);
  assert.equal((await page.json()).messages.find(m=>m.text==='queued').ts,sent);
});

test('native queue: a profile switch rejects input before recording a turn, then accepts exactly once',async t=>{
  const {s,id,bridge,post,load,submit,settle,sent}=await nativeQueue(t);
  const ash=load('src/bridges/ash.ts').AshBridge.prototype, gate=Promise.withResolvers();
  Object.assign(bridge,{execCommand:ash.execCommand,hasBackgroundWork:ash.hasBackgroundWork,
    childLifetime:new AbortController(),backgroundControllers:new Set(),specifiedBackgroundControllers:new Set(),
    compactionControllers:new Set(),codexHost:{switchProfile:()=>gate.promise}});
  const switching=bridge.execCommand('/codex-switch','work');
  const start=s.replay.length;
  const during=await post(`/${id}/submit`,{query:'held'});
  gate.resolve(); await switching;
  assert.equal(during.status,409);
  assert.equal(s.replay.length,start);assert.equal(sent.length,0);
  await submit('held');await settle();assert.deepEqual(sent.map(x=>x.query),['held']);
});

test('native queue: stop between turns prevents the scheduled drain from executing pending work', async t=>{
  const {s,id,bridge,submit,settle,post,load,sent}=await nativeQueue(t);
  const ash=load('src/bridges/ash.ts').AshBridge.prototype;
  Object.assign(bridge,{cancel:ash.cancel,dropQueued:ash.dropQueued,resourceCalls:new AbortController(),pendingPermissions:new Map()});
  await submit('first');await submit('queued');await submit('also queued');await settle();
  assert.equal(bridge.pendingTurn,null);
  assert.equal((await post(`/${id}/cancel`,{})).status,200);
  bridge.drainQueue();
  assert.deepEqual(sent.map(p=>p.query),['first']);
  assert.equal(s.queuedItems.size,0);assert.equal(bridge.isProcessing(),false);
  await submit('new');await settle();
  assert.deepEqual(sent.map(p=>p.query),['first','new']);
});

for (const queued of [false,true]) test(`native queue: watchdog rejects new work until delayed ${queued?'queued':'direct'} cancellation settles`,async t=>{
  const {s,id,bridge,submit,settle,post,load,clock,timers}=await nativeQueue(t);
  const ash=load('src/bridges/ash.ts').AshBridge.prototype;
  Object.assign(bridge,{cancel:ash.cancel,dropQueued:ash.dropQueued,resourceCalls:new AbortController(),pendingPermissions:new Map()});
  await submit('first');
  if(queued){await submit('queued');await settle();bridge.drainQueue();}
  const start=s.lastActivity;
  for(const minutes of [4,35]){clock(start+minutes*60000);timers.get(s._idleTimer).fn();await tick();}
  assert.equal(s.isProcessing,false);assert.ok(bridge.pendingTurn);
  const during=await post(`/${id}/submit`,{query:'retry'});
  bridge.emit('event',{name:'agent:cancelled',payload:{}});
  const turn=bridge.pendingTurn;bridge.pendingTurn=null;turn.resolve({stopReason:'cancelled'});bridge.dropQueued();
  assert.equal(during.status,409);
  await submit('after stop');await settle();
});

test('native queue: delayed cancellation blocks admission until settled without a second terminal frame', async t=>{
  const {s,id,bridge,submit,settle,post,load}=await nativeQueue(t);
  await submit('first');await submit('queued');await settle();bridge.drainQueue();
  bridge.cancel=()=>{}; // The kernel acknowledges the stop asynchronously.
  assert.equal((await post(`/${id}/cancel`,{})).status,200);
  const during=await post(`/${id}/submit`,{query:'during stop'});
  const start=s.replay.length;
  bridge.emit('event',{name:'agent:cancelled',payload:{}});
  const turn=bridge.pendingTurn;bridge.pendingTurn=null;turn.resolve({stopReason:'cancelled'});
  load('src/bridges/ash.ts').AshBridge.prototype.dropQueued.call(bridge);
  const names=s.replay.slice(start).map(f=>JSON.parse(f.split('\ndata: ')[1]).meta.name);
  assert.deepEqual([during.status,...names.filter(n=>['agent:cancelled','agent:processing-done','agent:queued-done'].includes(n))],[409,'agent:cancelled']);
  await submit('after stop');await settle();
});

test('native queue: a withdrawn draft never replaces the first turn in the title request or metadata', async t=>{
  const {s,id,post,bridge,submit,settle,connect,sent}=await nativeQueue(t);
  const live=await connect('all');await live(replayEnding);
  const titles=[];bridge.complete=async messages=>{titles.push(messages.at(-1).content);return 'Fixture title';};
  await submit('real first question');
  const draft=await submit('withdrawn draft');
  assert.equal((await post(`/${id}/queue/withdraw`,{id:draft.queueId,requestId:'withdraw-title-message'})).status,200);
  await settle();await live(e=>e.meta.name==='session:title');
  assert.deepEqual(sent.map(p=>p.query),['real first question']);
  assert.equal(titles.length,1);assert.match(titles[0],/real first question/);assert.doesNotMatch(titles[0],/withdrawn draft/);
  const metadata=JSON.parse(fs.readFileSync(path.join(s.cwd,'hub-sessions',id+'.meta.json'),'utf8'));
  assert.equal(metadata.firstQuery,'real first question');
});

test('native queue: failed stream seals its partial text before the error on live SSE and replay', async t=>{
  const {bridge,submit,settle,connect,post,s,id}=await nativeQueue(t);
  await submit('first');await submit('queued');await settle();
  const live=await connect('all');await live(replayEnding);
  bridge.drainQueue();
  bridge.emit('event',{name:'agent:response-chunk',payload:{blocks:[{type:'text',text:'partial'}]}});
  await settle('stream interrupted');
  const wire=await live(e=>e.meta.name==='agent:processing-done');
  const replay=await (await connect('all'))(replayEnding);
  await submit('remove only this prompt');await settle();
  const undo=await post(`/${id}/context/rewind-to-turn`,{entryId:s.store.getActiveLeaf()});
  assert.equal(undo.status,200);
  const rebuilt=await (await connect('all'))(replayEnding);
  for(const events of [wire,replay,rebuilt]){
    const tail=events.slice(events.findIndex(e=>e.meta.name==='agent:query'&&e.payload.query==='queued'));
    assert.deepEqual(tail.filter(e=>['agent:response-segment','agent:error','agent:processing-done'].includes(e.meta.name))
      .map(e=>[e.meta.name,e.payload.text??e.payload.message]),[
        ['agent:response-segment','partial'],['agent:error','stream interrupted'],['agent:processing-done',undefined]]);
  }
});

test('native queue: submitted image bytes go to the model but replay keeps only the original reference', async t=>{
  const {bridge,submit,settle,connect,sent,queue}=await nativeQueue(t);
  await submit('first');const image={data:'aW1hZ2U=',mimeType:'image/png'};
  const {queueId}=await submit('queued',[image]);const ref=(await queue())[0].images[0];assert.ok(ref.id);
  await settle();bridge.drainQueue();await settle();
  assert.equal(sent[1].images[0].data,image.data);
  const replay=await (await connect('all'))(replayEnding);
  const prompt=replay.find(e=>e.meta.name==='agent:query'&&e.payload.queueId===queueId);
  assert.deepEqual(prompt.payload.images,[ref]);
});

test('native queue: literal JSON examples stay text on direct and queued turns',async t=>{
  const {sent,bridge,submit,settle,queue}=await nativeQueue(t);
  const example='  {"query":"example","images":[]}';
  await submit(example);await submit(example);await settle();bridge.drainQueue();await settle();
  assert.deepEqual(sent.map(p=>p.query),[example,example]);
  assert.equal((await queue()).length,0);
});

test('HTTP stop puts buffered reply text before the terminal, with or without a bridge cancellation event', async t => {
  const {h,s,id,post,connect}=await queueReplayFixture(t);
  for(const running of [true,false]) {
    const text=running?'partial from the active bridge':'partial from an idle bridge';
    s.replay=[];
    s.bridge.isProcessing=()=>running;
    s.bridge.cancel=()=>{if(running)h.routeEvent(s,{name:'agent:cancelled',payload:{}});};
    h.routeEvent(s,{name:'agent:response-chunk',payload:{blocks:[{type:'text',text}]}});
    const stopped=await post(`/${id}/cancel`,{});assert.equal(stopped.status,200);await stopped.json();
    const saved=s.replay.map(f=>JSON.parse(f.split('\ndata: ')[1]));
    assert.deepEqual(saved.map(e=>e.meta.name),['agent:response-segment','agent:cancelled'],'buffered Markdown must be published before the stop');
    assert.equal(saved[0].payload.text,text);assert.equal(s.segmentText,'');
    const ids=s.replay.map(f=>Number(/^id: (\d+)/.exec(f)[1]));assert(ids[0]<ids[1],'incremental replay IDs remain ordered');
    const reread=await (await connect('recent'))(replayEnding);
    assert.deepEqual(reread.filter(e=>['agent:response-segment','agent:cancelled'].includes(e.meta.name)).map(e=>e.meta.name),saved.map(e=>e.meta.name));
  }
});

for (const terminal of ['rejected-after-stop','returned-cancelled','event-then-rejected','kernel-finally']) {
  test(`HTTP stop seals the reply and exposes one cancellation (${terminal})`, async t => {
    const {s,id,post,connect}=await queueReplayFixture(t);
    const bridge=s.bridge, live=await connect('all');
    await live(replayEnding);
    let turn, stops=0;
    const output=text=>bridge.emit('event',{name:'agent:response-chunk',payload:{blocks:[{type:'text',text}]}});
    bridge.isProcessing=()=>!!turn;
    bridge.submit=()=>{turn=Promise.withResolvers();return turn.promise;};
    bridge.cancel=()=>{stops++;};
    const settled=async value=>{const old=turn;turn=undefined;value(old);await tick();};
    assert.equal((await post(`/${id}/submit`,{query:'first question'})).status,200);
    output('before stop ');
    assert.equal((await post(`/${id}/cancel`,{})).status,200);
    assert.equal(stops,1);
    output('final buffer');
    if(terminal==='event-then-rejected'||terminal==='kernel-finally')bridge.emit('event',{name:'agent:cancelled',payload:{}});
    if(terminal==='kernel-finally') {
      output('\n');
      bridge.emit('event',{name:'agent:response-done',payload:{response:'before stop final buffer'}});
    }
    await settled(['returned-cancelled','kernel-finally'].includes(terminal)?old=>old.resolve({stopReason:'cancelled'}):old=>old.reject(Error('backend stopped the pending turn')));
    const significant=events=>Array.from(events).filter(e=>['agent:response-segment','agent:cancelled','agent:processing-done','agent:error'].includes(e.meta.name))
      .map(e=>[e.meta.name,e.payload.text]);
    const first=significant(s.replay.map(f=>JSON.parse(f.split('\ndata: ')[1])));
    assert.deepEqual(first.slice(0,2),[['agent:response-segment','before stop final buffer'],['agent:cancelled',undefined]]);
    assert.equal(first.filter(([name])=>name==='agent:cancelled').length,1);
    assert(!first.some(([name])=>name==='agent:error'));
    assert.deepEqual(first.filter(([name])=>name==='agent:response-segment'),[['agent:response-segment','before stop final buffer']]);
    if(terminal==='kernel-finally')assert(!s.replay.some(frame=>JSON.parse(frame.split('\ndata: ')[1]).meta.name==='agent:response-done'));
    assert.equal((await post(`/${id}/submit`,{query:'second question'})).status,200);
    output('only the second turn');
    await settled(old=>old.resolve({stopReason:'end_turn'}));
    let secondStarted=false;
    const onWire=await live(e=>{
      if(e.meta.name==='agent:query'&&e.payload.query==='second question')secondStarted=true;
      return secondStarted&&e.meta.name==='agent:processing-done';
    });
    const replay=await (await connect('all'))(replayEnding);
    assert.deepEqual(significant(replay).slice(-2),[['agent:response-segment','only the second turn'],['agent:processing-done',undefined]]);
    assert.deepEqual(significant(onWire).slice(0,2),first.slice(0,2));
  });
}

test('a stopping direct turn keeps ownership until settlement, even if its bridge already reports idle', async t => {
  const {s,id,post,connect}=await queueReplayFixture(t);
  const bridge=s.bridge, pending=[], next='message after stop'; let busy=false, stops=0;
  bridge.isProcessing=()=>busy;
  bridge.supportsQueue=true;
  bridge.submit=()=>{busy=true;const d=Promise.withResolvers();pending.push(d);return d.promise;};
  bridge.cancel=()=>{stops++;busy=false;}; // The terminal event and submit promise arrive separately.
  const send=query=>post(`/${id}/submit`,{query}), stop=()=>post(`/${id}/cancel`,{});
  const emit=(name,payload={})=>bridge.emit('event',{name,payload});
  const saved=()=>s.replay.map(f=>JSON.parse(f.split('\ndata: ')[1]));
  assert.equal((await send('first message')).status,200);
  assert.equal((await stop()).status,200);
  // The client can retry a conflict; do not dispatch or record the new text before the old boundary.
  assert.equal((await send(next)).status,409);
  assert.equal((await stop()).status,200);
  assert.equal(stops,1);
  assert.equal(pending.length,1);
  assert(!saved().some(e=>e.payload.query===next));
  emit('agent:cancelled');
  assert.equal((await send(next)).status,409,'late cleanup still owns the old submission');
  pending[0].reject(Error('old turn was cancelled')); await tick();
  assert.equal((await stop()).status,200,'a repeated stop after settlement is harmless');
  assert.equal((await send(next)).status,200);
  emit('agent:response-chunk',{blocks:[{type:'text',text:'second answer'}]});
  busy=false; pending[1].resolve({stopReason:'end_turn'}); await tick();
  const replay=await (await connect('all'))(replayEnding);
  const relevant=replay.filter(e=>['agent:query','agent:response-segment','agent:cancelled','agent:error','agent:processing-done'].includes(e.meta.name));
  assert.deepEqual(relevant.map(e=>[e.meta.name,e.payload.query??e.payload.text]),[
    ['agent:query','first message'],['agent:cancelled',undefined],['agent:query',next],['agent:response-segment','second answer'],['agent:processing-done',undefined],
  ]);
  assert.equal(s._cancelled,false);
});

test('stop then rewind preserves earlier replies and does not put their rebuilt tool groups after the transcript', async t => {
  const {h,s,id,base,post,connect}=await queueReplayFixture(t);
  const turns=Array.from({length:18}, (_,i)=>{
    const call={id:`fixture-${i}`,function:{name:'write_file',arguments:'{"path":"fixture.txt"}'}};
    return [{role:'user',content:`prior question ${i}`},{role:'assistant',tool_calls:[call]},
      {role:'tool',tool_call_id:call.id,content:`journal result ${i}`},{role:'assistant',content:`**prior answer ${i}**`}];
  }).flat();
  s.bridge.messages=turns;
  await s.capture.flush();
  const before=s.store.getActiveLeaf(), prior=s.store.getHistoryEntries();
  const bridge=s.bridge;
  let running=false, response;
  bridge.submit=query=>{running=true;bridge.messages.push({role:'user',content:query});response=Promise.withResolvers();return response.promise;};
  bridge.isProcessing=()=>running;
  bridge.cancel=()=>{running=false;h.routeEvent(s,{name:'agent:cancelled',payload:{}});response.resolve({stopReason:'cancelled'});};
  const desktop=await connect('recent'); await desktop(replayEnding);
  assert.equal((await post(`/${id}/submit`,{query:'withdraw this exact prompt'})).status,200);
  h.routeEvent(s,{name:'agent:response-chunk',payload:{blocks:[{type:'text',text:'only the withdrawn turn'}]}});
  assert.equal((await post(`/${id}/cancel`,{})).status,200);
  const stopped=await desktop(e=>e.meta.name==='agent:processing-done');
  assert(stopped.some(e=>e.meta.name==='agent:cancelled'));
  await s.contextLock;
  const target=s.store.getActiveLeaf();
  assert.notEqual(target,before);
  assert.equal(s.store.getEntry(target).message.content,'withdraw this exact prompt');
  // Rebuild from the sanitized snapshot captured before publishing the leaf.
  const snapshot=bridge.snapshot.bind(bridge);
  bridge.snapshot=async()=>{
    if(s.store.getActiveLeaf()===before)throw Error('snapshot unavailable after commit');
    return snapshot();
  };
  const undo=await post(`/${id}/context/rewind-to-turn`,{entryId:target}).finally(()=>{bridge.snapshot=snapshot;});
  assert.equal(undo.status,200);
  assert.equal((await undo.json()).stats.leafId,before);
  const wire=await desktop(replayEnding);
  const reset=wire.findIndex(e=>e.meta.name==='hub:branch-switched');
  assert(reset>=0);
  const rebuilt=wire.slice(reset), fresh=await (await connect('recent'))(replayEnding);
  assert.equal(s.store.getEntry(target).message.content,'withdraw this exact prompt','rewind changes the active branch without erasing the original journal entry');
  assert.deepEqual(s.store.getHistoryEntries().map(m=>m.id),prior.map(m=>m.id));
  const history=async (param,cursor)=>{
    const r=await fetch(`${base}/${id}/conversation-history?${param}=${encodeURIComponent(cursor)}`);
    assert.equal(r.status,200);return r.json();
  };
  for(const window of [rebuilt,fresh]) {
    const metadata=window.find(e=>e.meta.name==='hub:conversation-history').payload;
    assert.equal(metadata.context.at(-1).text,'**prior answer 17**');
    assert(!window.some(e=>e.payload?.query==='withdraw this exact prompt'||e.payload?.text==='only the withdrawn turn'));
    assert(!window.some(e=>e.meta.name==='agent:tool-started'),'old groups are read from history, not appended after the last reply');
    assert.equal((await history('detail',metadata.context.at(-1).activity.cursor)).records[0].output.text,'journal result 17');
    const older=await history('before',metadata.before);
    const answer=older.messages.find(m=>m.text==='**prior answer 0**');
    assert(answer);
    assert.equal((await history('detail',answer.activity.cursor)).records[0].output.text,'journal result 0');
  }
});

// A page opened before the upgrade may still hold an old revision. Neither
// the new export nor the current client issues mutable index credentials.
const legacyRevision=s=>createHash('sha256').update(JSON.stringify([s.store.getActiveLeaf(),s.bridge.messages])).digest('hex');
for (const mode of ['prompt', 'legacy turn', 'assistant entry', 'compacted prefix']) {
 test(`rewinding a later message preserves the earlier visible broken-stream reply (${mode})`, async t => {
  const {h,s,id,base,post,connect}=await queueReplayFixture(t);
  const bridge=s.bridge;
  let turn, running=false;
  bridge.submit=query=>{
    bridge.messages.push({role:'user',content:query});
    running=true;turn=Promise.withResolvers();return turn.promise;
  };
  bridge.isProcessing=()=>running;
  bridge.cancel=()=>{running=false;h.routeEvent(s,{name:'agent:cancelled',payload:{}});turn.resolve({stopReason:'cancelled'});};
  const submit=query=>post(`/${id}/submit`,{query});
  const text=value=>h.routeEvent(s,{name:'agent:response-chunk',payload:{blocks:[{type:'text',text:value}]}});
  const earlier='Earlier **visible** text before a broken stream.';
  const earlierQuery='Same prompt on two distinct turns';
  const desktop=await connect('recent'); await desktop(replayEnding);
  assert.equal((await submit(earlierQuery)).status,200);
  text(earlier); running=false;turn.reject(Error('Fixture connection ended after prose'));
  await desktop(e=>e.meta.name==='agent:query-tagged');
  const earlierLeaf=s.store.getActiveLeaf();
  assert.deepEqual(Array.from(bridge.messages,m=>m.content),[earlierQuery],'earlier reply is visible, not in the model context');
  if (mode==='compacted prefix') {
    assert.equal((await submit('first prompt retained by compaction')).status,200);
    text('complete retained answer');
    bridge.messages.push({role:'assistant',content:'complete retained answer'});
    running=false;turn.resolve({stopReason:'end_turn'});
    const events=await desktop(e=>e.meta.name==='agent:query-tagged');
    await s.store.appendCompaction(events.at(-1).payload.entryId,10_000);
    const view=s.store.buildBranchWithIds();
    bridge.messages=view.messages;s.capture.resetTo(view.entryIds);
  }
  const beforeTarget=s.store.getActiveLeaf();
  assert.equal((await submit(earlierQuery)).status,200);
  const removed='Remove this stopped reply only';
  text(removed);
  const cutInside=mode==='assistant entry';
  if (cutInside) bridge.messages.push({role:'assistant',content:removed});
  assert.equal((await post(`/${id}/cancel`,{})).status,200);
  const tagged=await desktop(e=>e.meta.name==='agent:query-tagged');
  const secondUserId=tagged.at(-1).payload.entryId;
  assert.notEqual(earlierLeaf,secondUserId);
  const undo=await post(`/${id}/context/rewind-to-turn`,mode==='legacy turn'?{turn:1,revision:legacyRevision(s)}:
    {entryId:cutInside?s.store.getActiveLeaf():secondUserId});
  assert.equal(undo.status,200,undo.status===200?'':await undo.text());
  assert((await undo.json()).stats);
  assert.equal(s.store.getActiveLeaf(),cutInside?secondUserId:beforeTarget);
  const switched=await desktop(replayEnding);
  const reconnected=await (await connect('recent'))(replayEnding);
  const full=await (await connect('all'))(replayEnding);
  for (const events of [switched,reconnected,full]) {
    const replies=events.filter(e=>e.meta.name==='agent:response-segment').map(e=>e.payload.text);
    assert.equal(replies.filter(value=>value===earlier).length,1,
      'the older reply survives once, although both user prompts have the same wording');
    assert(!replies.includes(removed));
    assert(events.some(e=>e.meta.name==='agent:error'&&e.payload.message.includes('Fixture connection ended')));
  }
  const nextContext=Array.from(bridge.messages,m=>m.content);
  if (mode==='compacted prefix') {
    assert.match(nextContext[0],/^\[Compacted conversation/);
    assert.deepEqual(nextContext.slice(1),['first prompt retained by compaction','complete retained answer']);
  } else {
    assert.deepEqual(nextContext,cutInside?[earlierQuery,earlierQuery]:[earlierQuery],
      'display-only prose is not injected into model context');
  }
  const disk=fs.readFileSync(path.join(s.cwd,'hub-sessions',id+'.replay.jsonl'),'utf8');
  assert(disk.includes(earlier));
  assert(!disk.includes(removed));
  const ids=Array.from(disk.matchAll(/^id: (\d+)$/gm),m=>Number(m[1]));
  assert(ids.every((value,i)=>i===0||value>ids[i-1]),'the replacement stream has increasing cursors');
 });
}

test('rewind cannot mutate history between the stop event and the turn settling', async t => {
  const {h,s,id,post}=await queueReplayFixture(t);
  const bridge=s.bridge;
  const turn=Promise.withResolvers();
  let processing=false;
  bridge.submit=query=>{bridge.messages.push({role:'user',content:query});processing=true;return turn.promise;};
  bridge.isProcessing=()=>processing;
  bridge.cancel=()=>{processing=false;h.routeEvent(s,{name:'agent:cancelled',payload:{}});};
  try {
    bridge.messages=[{role:'user',content:'first question'},{role:'assistant',content:'first answer'}, {role:'user',content:'rewind point'}];
    await s.capture.flush();
    const anchor=s.store.getActiveLeaf();
    assert.equal((await post(`/${id}/submit`,{query:'still settling'})).status,200);
    assert.equal((await post(`/${id}/cancel`,{})).status,200);
    const rewind=()=>post(`/${id}/context/rewind-to-turn`,{entryId:anchor});
    const rejected=await rewind();
    assert.equal(rejected.status,409,await rejected.text());
    assert.equal(s.store.getActiveLeaf(),anchor);
    assert(bridge.messages.some(m=>m.content==='still settling'));
    turn.resolve({stopReason:'cancelled'});
    await tick();await s.contextLock;
    const done=await rewind();
    assert.equal(done.status,200);
    assert.equal((await done.json()).stats.leafId,s.store.getEntry(anchor).parentId);
    assert.deepEqual(Array.from(bridge.messages,m=>m.content),['first question','first answer']);
  } finally {turn.resolve({stopReason:'cancelled'});}
});

test('an out-of-range legacy rewind does not truncate visible history after compaction', async t => {
  const {s,id,base,post,connect,frame}=await queueReplayFixture(t);
  const rows=Array.from({length:4}, (_,i)=>({role:i%2?'assistant':'user',content:`original message ${i}`}));
  s.bridge.messages=rows;
  await s.capture.flush();
  const ids=s.store.buildBranchWithIds().entryIds;
  const checkpoint=await s.store.appendCompaction(ids[2],10_000);
  const context=s.store.buildBranchWithIds();
  s.bridge.messages=context.messages;
  s.capture.resetTo(context.entryIds);
  s.replay=[frame('agent:query',{query:rows[0].content,entryId:ids[0]}),frame('agent:response-segment',{text:rows[1].content}),frame('agent:processing-done',{}),
    frame('agent:query',{query:rows[2].content,entryId:ids[2]}),frame('agent:response-segment',{text:rows[3].content}),frame('agent:processing-done',{})];
  const original=s.replay.slice();
  const revision=legacyRevision(s);
  for (const [route, body, status] of [['rewind-to-turn',{turn:1,revision},200], ['rewind-to-turn',{turn:0,revision:'old'},409], ['rewind',{toIndex:99,revision},404]]) {
    const result=await post(`/${id}/context/${route}`,body);
    assert.equal(result.status,status);
    if (status===200) assert.equal((await result.json()).stats,null);
    assert.equal(s.store.getActiveLeaf(),checkpoint);
    assert.deepEqual(s.replay,original);
  }
  const events=await (await connect('all'))(replayEnding);
  assert(events.some(e=>e.payload?.text===rows[3].content));
});

test('a bridge that signals cancellation but never settles cannot lock out the next direct submit forever', async t => {
  const {s,id,post,clock,timers}=await queueReplayFixture(t);
  let busy=false, resolveNext;
  s.bridge.isProcessing=()=>busy;
  s.bridge.submit=()=>{busy=true;return new Promise(resolve=>{resolveNext=resolve;});};
  s.bridge.cancel=()=>{busy=false;s.bridge.emit('event',{name:'agent:cancelled',payload:{}});};
  const send=query=>post(`/${id}/submit`,{query});
  assert.equal((await send('never settles')).status,200);
  assert.equal((await post(`/${id}/cancel`,{})).status,200);
  assert.equal((await send('retry')).status,409);
  const watchdog=timers.get(s._idleTimer);
  assert.ok(watchdog,'the original deadline still bounds settlement');
  clock(s.lastActivity+watchdog.ms+1);watchdog.fn();await tick();
  assert.equal((await send('retry')).status,200);
  busy=false;resolveNext({stopReason:'end_turn'});await tick();
  assert.equal(s.replay.filter(f=>JSON.parse(f.split('\ndata: ')[1]).meta.name==='agent:cancelled').length,1);
});

test('bounded replay does not resurrect a consumed queued prompt when its durable row replaces the query frame', async t => {
  const {s,id,post,connect,frame,queue}=await queueReplayFixture(t);
  const query='isolated enqueued note', queueId='consumed', answer='isolated reply after dequeue';
  const [first,entryId]=await s.store.appendMessages([{role:'user',content:'first question'},{role:'user',content:query},{role:'assistant',content:answer}]);
  s.replay=[frame('agent:query',{query:'first question',entryId:first}),frame('agent:processing-start',{}),
    frame('agent:queued',{query,queueId,delivery:'queue'}),frame('agent:queue-updated',{query,queueId,delivery:'steer',revision:1}),
    frame('agent:query',{query,queueId,entryId,steering:true}),frame('agent:response-segment',{text:answer}),frame('agent:processing-done',{})];
  assert.deepEqual(await queue(),[]);
  const withdraw=await post(`/${id}/queue/withdraw`,{id:queueId,requestId:'fixture-consumed-withdraw'});
  assert.equal(withdraw.status,409);await withdraw.text();
  const full=await (await connect('all'))(replayEnding);
  assert.deepEqual(queuedControls(full).map(e=>e.meta.name),['agent:queued','agent:queue-updated']);
  assert(full.some(e=>e.meta.name==='agent:query'&&e.payload.queueId===queueId));
  const recent=await (await connect('recent'))(replayEnding);
  assert(!recent.some(e=>e.meta.name==='agent:query'&&e.payload.queueId===queueId),'durable overlap is projected only once');
  assert(recent.find(e=>e.meta.name==='hub:conversation-history').payload.context.some(row=>row.id===entryId&&row.text===query));
  assert.deepEqual(queuedControls(recent),[],'history cannot restore a queue card that is not in the server queue');
});

test('bounded replay snapshots live queue controls in order and emits later edits after replay', async t => {
  let release;
  const {h,s,id,post,connect,frame,queue}=await queueReplayFixture(t,(_req,res)=>{
    const write=res.write.bind(res);let blocked=true;
    res.write=(...args)=>{const ok=write(...args);return blocked?false:ok;};
    release=()=>{blocked=false;res.emit('drain');};
  });
  const prompt='same edited prompt', image={id:'fixture-ref',mimeType:'image/png'};
  const first={id:'live-first',query:prompt,images:[image],delivery:'steer',revision:2,queuedAt:1234};
  const second={id:'live-second',query:prompt,delivery:'queue',revision:1,queuedAt:5678};
  const long={id:'long',query:'😀'.repeat(32_000),delivery:'queue'};
  const withdrawn={id:'withdrawn',query:'not pending',delivery:'queue'};
  s.queuedItems=new Map([first,second,long,withdrawn].map(item=>[item.id,{...item}]));
  s.replay=[frame('agent:queued',{query:'outside the window',queueId:first.id}),
    ...Array.from({length:330},(_,i)=>frame('ui:info',{message:`note ${i}`})),
    frame('agent:queued',{query:'legacy no-ID frame'}),frame('agent:queued',{query:'before edits',queueId:second.id}),
    frame('agent:queued',{...withdrawn,queueId:withdrawn.id})];
  const drop=await post(`/${id}/queue/withdraw`,{id:withdrawn.id,requestId:'fixture-withdraw-pending'});
  assert.equal(drop.status,200);await drop.json();
  assert.deepEqual(await queue(),[first,second,long]);
  const until=await connect('recent');
  try{
    for(let n=0;!s.sseClients.size;n++){assert(n<100,'recent subscriber did not attach');await tick();}
    const changed=await post(`/${id}/queue/update`,{id:first.id,action:'edit',revision:2,query:'new live edit',requestId:'fixture-pending-queue-update'});
    assert.equal(changed.status,200);assert.equal((await changed.json()).revision,3);
  }finally{release();}
  const initial=await until(replayEnding);
  assert.deepEqual(queuedControls(initial).map(({meta,payload})=>[meta.name,payload]),
    [first,second,long].map(item=>['agent:queued',{...item,queueId:item.id}]),'snapshot must not inherit old evidence or observe later mutable queue state');
  assert.deepEqual(queuedControls(initial).slice(0,2).map(e=>e.meta.ts),[first.queuedAt,second.queuedAt],
    'reconnect keeps the original time for each queued item, even outside the history window');
  const live=await until(e=>e.meta.name==='agent:queue-updated');
  assert.equal(live.at(-1).payload.query,'new live edit');assert.equal(live.at(-1).payload.revision,3);
  const branch=[{role:'user',content:'rebuilt branch text'}], ids=await s.store.appendMessages(branch);
  await h.rebuildReplay(s,branch,ids);
  const rebuilt=await until(replayEnding);
  assert.equal(rebuilt[0].meta.name,'hub:branch-switched');
  assert.deepEqual(queuedControls(rebuilt).map(({payload})=>[payload.queueId,payload.query,payload.revision]),
    [[first.id,'new live edit',3],[second.id,prompt,1],[long.id,long.query,undefined]],'branch rebuild keeps the current queue even without old add/update frames');
});

test('archived HTTP history does not mistake missing committed replay for an empty archive', async t => {
  const e=env(), h=e.hub(), id='abcdef';
  const dir=path.join(e.dir,'hub-sessions');
  const replayPath=path.join(dir,`${id}.replay.jsonl`);
  const checkpointPath=path.join(dir,`${id}.replay-state.json`);
  const text='committed answer';
  const frame='data: '+JSON.stringify({meta:{name:'agent:response-segment'},payload:{text}})+'\n\n';
  const checkpoint=bytes=>JSON.stringify({leaf:null,bytes:Buffer.byteLength(bytes),sha256:createHash('sha256').update(bytes).digest('hex')});
  await h.saveArchivedSession(id,1);
  fs.writeFileSync(checkpointPath,checkpoint(frame));
  let bridgeStarts=0;
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:()=>{bridgeStarts++;return new Bridge();}});
  t.after(()=>hub.shutdown());
  await once(hub.server,'listening');
  const get=()=>fetch(`http://127.0.0.1:${hub.server.address().port}/api/sessions/archived/${id}/history`);
  const missing=await get();
  assert.equal(missing.status,500,'a checkpoint proving committed bytes is not an empty history');
  await missing.text();
  assert(!fs.existsSync(replayPath),'read-only view must not create or repair replay data');
  assert.equal(fs.readFileSync(checkpointPath,'utf8'),checkpoint(frame));
  const {SessionStore}=e.load('src/history/session-store.ts');
  const treePath=path.join(dir,`${id}.jsonl`);
  const tree=new SessionStore(treePath,{create:{sessionId:id,cwd:e.dir}});
  const saved=[{role:'user',content:'<query_context>Fixture working directory</query_context>\n\ntree question'},
    {role:'assistant',content:'tree answer'}];
  await tree.appendMessages(saved);
  const treeBytes=fs.readFileSync(treePath);
  assert.deepEqual(await (await get()).json(),{messages:[{role:'user',text:'tree question'},{role:'assistant',text:'tree answer'}]},
    'read-only tree fallback shows the original question without model context');
  assert(fs.readFileSync(treePath).equals(treeBytes));
  fs.writeFileSync(replayPath,frame);
  assert.deepEqual(await (await get()).json(),{ messages:[{role:'assistant',text}] },'reappearing committed data is retryable');
  fs.unlinkSync(replayPath);
  fs.unlinkSync(treePath);
  for (const empty of [checkpoint(''), JSON.stringify({leaf:null})]) {
    fs.writeFileSync(checkpointPath,empty);
    assert.deepEqual(await (await get()).json(),{messages:[]},'explicitly empty and legacy leaf-only checkpoints can still be empty');
  }
  assert.equal(bridgeStarts,0);
});

test('archive reopened after compaction still shows original turns omitted from live replay', async t => {
  const e=env();
  const h=e.load('src/hub.ts','export const archiveAudit={startHub,createSession,rebuildReplay,archiveSession};').archiveAudit;
  const {req,Res}=require('./harness.cjs');
  const sessions=new Map();
  const original=[{role:'user',content:'Earlier original question 🌱'},{role:'assistant',content:'Earlier original answer 🔎'},
    {role:'user',content:'Latest user question'},{role:'assistant',content:'Latest answer'}];
  const session=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  session.bridge.messages=original;
  await session.capture.flush();
  await session.store.appendCompaction(session.store.getHistoryEntries()[2].id,1000);
  const view=session.store.buildBranchWithIds();
  session.bridge.messages=view.messages;
  session.capture.resetTo(view.entryIds);
  await h.rebuildReplay(session,view.messages,view.entryIds);
  assert(session.replay.some(frame=>frame.includes('hub:compaction-marker')),'fixture used live compaction projection');
  assert(!session.replay.some(frame=>frame.includes('"text":"Earlier original answer 🔎"')));
  const archived=new Res();
  await h.archiveSession(req({id:session.id}),archived,sessions);
  assert.equal(archived.statusCode,200);
  let bridgeStarts=0;
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:()=>{bridgeStarts++;return new Bridge();}});
  t.after(()=>hub.shutdown());
  await once(hub.server,'listening');
  const dir=path.join(e.dir,'hub-sessions');
  const files=['.jsonl','.replay.jsonl','.replay-state.json'].map(suffix=>path.join(dir,session.id+suffix));
  const before=files.map(file=>fs.readFileSync(file));
  const url=`http://127.0.0.1:${hub.server.address().port}/api/sessions/archived/${session.id}/history`;
  const responses=await Promise.all([fetch(url),fetch(url)]);
  for (const response of responses) {
    assert.equal(response.status,200);
    assert.deepEqual(await response.json(),{messages:original.map(({role,content:text})=>({role,text}))});
  }
  for (const [i,file] of files.entries()) assert(fs.readFileSync(file).equals(before[i]),'reading must not rewrite archive data');
  assert.equal(bridgeStarts,0,'reading must not restore the archived kernel');
});

test('desktop recent history bounds tool-heavy replay and pages original text through a compaction', async t => {
  const e=env();
  const h=e.load('src/hub.ts','export const desktopAudit={startHub,rebuildReplay,publishCompaction,sseFrame,routeEvent,owners:_replayOwners};').desktopAudit;
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)});
  t.after(()=>hub.shutdown());
  if(!hub.server.listening)await once(hub.server,'listening');
  const base=`http://127.0.0.1:${hub.server.address().port}`;
  const {instanceId:id}=await (await fetch(base+'/sessions',{method:'POST',body:JSON.stringify({cwd:e.dir,kind:'agent'})})).json();
  const s=h.owners.get(id);
  const rows=Array.from({length:35},(_,i)=>({role:i%2?'assistant':'user',content:`visible-${i}`}));
  rows.push({role:'assistant',content:'high-content '+ '😃'.repeat(7000)});
  const ids=await s.store.appendMessages([...rows,...Array(23_542).fill({role:'tool',content:'tool journal entry'})]);
  const frame=(name,payload)=>h.sseFrame({source:id,name,ts:1},payload);
  const oldestReplay=frame('agent:query',{query:'visible-0'});
  h.routeEvent(s,{name:'permission:request',payload:{requestId:'approval-outside-window',action:'Review\u2028fixture\u2029terms'}});
  const pendingFrame=s.pendingPermissions.get('approval-outside-window').replayFrame;
  const tools=Array.from({length:23_542},(_,i)=>frame('agent:tool-started',{toolCallId:'tool-'+i,name:'fixture'}));
  s.replay=[oldestReplay,pendingFrame,...tools.slice(0,-400),
    frame('agent:query',{query:'visible-34',entryId:ids[34]}),...tools.slice(-400),
    frame('agent:response-segment',{text:rows.at(-1).content}),frame('agent:response-segment',{text:'unpersisted tail'})];
  const stream=await fetch(`${base}/events?subs=${id}:recent`, {headers:{accept:'text/event-stream'}});
  assert.equal(stream.status,200,stream.ok?'':await stream.text());
  assert.match(stream.headers.get('content-type'),/text\/event-stream/);
  const reader=stream.body.getReader();
  t.after(()=>reader.cancel());
  const decoder=new TextDecoder();let pending='',wireBytes=0;
  const until=async name=>{
    const out=[];
    for(;;){
      const end=pending.indexOf('\n\n');
      if(end<0){const {value,done}=await reader.read(); assert.equal(done,false,JSON.stringify(out.map(f=>f.meta.name))+pending.slice(0,300)); wireBytes+=value.byteLength;pending+=decoder.decode(value,{stream:true});continue;}
      const raw=pending.slice(0,end);pending=pending.slice(end+2);
      const line=raw.split('\n').find(l=>l.startsWith('data: '));
      if(line){const event=JSON.parse(line.slice(6));out.push(event);if(event.meta.name===name)return out;}
    }
  };
  const first=await until('hub:replay-done');
  const window=first.find(f=>f.meta.name==='hub:conversation-history').payload;
  assert(first.length<=330 && wireBytes<256*1024,`unexpected first paint: ${first.length} frames, ${wireBytes} bytes`);
  assert.equal(window.context.length,24,'tool volume must not decide visible message count');
  assert.equal(window.context[0].text,'visible-12');
  assert(window.context.some(m=>m.text==='visible-34'));
  assert(window.context.some(m=>m.text.startsWith('high-content')));
  assert.deepEqual(first.filter(f=>f.meta.name==='agent:response-segment').map(f=>f.payload.text), ['unpersisted tail']);
  assert(!first.some(f=>f.meta.name==='agent:query'),'the recovered owner is a proof, not another displayed message');
  assert(first.some(f=>f.meta.name==='agent:processing-done'),'the inactive replay suffix is not left running');
  assert.equal(first.find(f=>f.meta.name==='permission:request').payload.pending,true,'a live approval must not disappear behind history bounds');
  h.routeEvent(s,{name:'permission:resolved',payload:{requestId:'approval-outside-window',outcome:'denied'}});
  const get=(key,token)=>fetch(`${base}/${id}/conversation-history?${key}=${encodeURIComponent(token)}`);
  const savedTools=await (await get('detail',window.activity.cursor)).json();
  assert.equal(window.activity.count,23542);
  assert.equal(savedTools.records.length,12);
  assert(savedTools.records.every(record=>record.output.text==='tool journal entry'));
  assert(savedTools.more);
  const long=window.context.at(-1);
  let complete=long.text, token=long.more;
  while(token){const result=await (await get('detail',token)).json();complete+=result.text;token=result.more;}
  assert.equal(complete,rows.at(-1).content);
  const firstPage=await (await get('before',window.before)).json();
  assert.equal(firstPage.messages.length,12);
  assert.equal(firstPage.messages.at(-1).text,'visible-11');
  assert.equal((await get('before',window.before+'x')).status,409);
  const leaf=s.store.getActiveLeaf(), currentFrames=s.replay.slice();
  const cut=s.store.getTranscript().latest;
  await s.store.appendCompaction(cut,50_000);
  await h.publishCompaction(s,s.store.buildMessages());
  const notice=await until('hub:compaction-marker');
  assert(!notice.some(f=>f.meta.name==='hub:branch-switched'));
  assert.equal(s.replay[0],currentFrames[0]);
  assert.equal((await get('before',window.before)).status,200,'model compaction does not expire a display cursor');
  s.store.setActiveLeaf(leaf);
  const view=s.store.buildBranchWithIds();
  await h.rebuildReplay(s,view.messages,view.entryIds);
  const switched=await until('hub:replay-done');
  assert(switched.length<=326,'explicit branch replacement is bounded for desktop');
  assert.equal(switched[0].meta.name,'hub:branch-switched');
  assert.equal((await get('before',window.before)).status,409);
  assert.equal((await get('detail',long.more)).status,409);
  assert.equal((await get('detail',window.activity.cursor)).status,409,'tools use the same branch isolation as prose');
  await reader.cancel();
});

test('cold paged remote history reads the newest eight before replay and backend startup finish', {timeout:12000}, async t => {
  const realFs = require('node:fs'), backend = Promise.withResolvers(), starting = Promise.withResolvers();
  const disk = Promise.withResolvers(), reading = Promise.withResolvers();
  let id, holdReplay=false, starts=0;
  const e = env({modules:{'node:fs':{...realFs,promises:{...realFs.promises,async readFile(file,...args){
    if (holdReplay && path.basename(String(file))===`${id}.replay.jsonl`) { reading.resolve(); await disk.promise; }
    return realFs.promises.readFile(file,...args);
  }}}}});
  const h=e.hub(), originals=new Map(), opts={host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)};
  const saved=await h.createSession(originals,opts,e.dir);id=saved.id;
  const messages=Array.from({length:50},(_,i)=>({role:i%2?'assistant':'user',content:`stored-${i}`}));
  saved.bridge.messages=messages;
  await saved.capture.flush();
  assert.equal((await h.shutdownHub(undefined,originals)).length,0);
  const reqAbort=new AbortController(); holdReplay=true;
  const hub=h.startHub({...opts,makeBridge:o=>{
    starts++;const bridge=new Bridge(o);
    bridge.ready=()=>{ starting.resolve();return backend.promise; };
    return bridge;
  }});
  t.after(()=>{ disk.resolve();backend.resolve();reqAbort.abort();return hub.shutdown(); });
  await once(hub.server,'listening');
  const base=`http://127.0.0.1:${hub.server.address().port}`;
  const connect=async()=>{
    const response=await fetch(`${base}/events?subs=${id}:recent&view=mobile-paged`,{signal:AbortSignal.any([reqAbort.signal,AbortSignal.timeout(5000)])});
    assert.equal(response.status,200);
    return frames(response.body);
  };
  async function* frames(body) {
    const decoder=new TextDecoder();let buffer='';
    for await (const chunk of body) {
      buffer+=decoder.decode(chunk,{stream:true});let end;
      while((end=buffer.indexOf('\n\n'))>=0){const raw=buffer.slice(0,end);buffer=buffer.slice(end+2);
        const line=raw.split('\n').find(line=>line.startsWith('data: '));if(line)yield JSON.parse(line.slice(6));}
    }
  }
  const first=await connect();await reading.promise;
  const preview=async stream=>{
    assert.equal((await stream.next()).value.meta.name,'hub:replay-starting');
    const {value:event}=await stream.next();
    assert.equal(event.meta.name,'hub:conversation-history');
    assert.deepEqual(event.payload.context.map(row=>row.text),messages.slice(-8).map(row=>row.content));
    const older=await fetch(`${base}/${id}/conversation-history?before=${encodeURIComponent(event.payload.before)}`);
    assert.equal(older.status,200);
    const page=await older.json();assert.deepEqual(page.messages.map(row=>row.text),messages.slice(-24,-8).map(row=>row.content));
    return event.payload.before;
  };
  const before=await preview(first);
  assert.equal(starts,0,'history is visible before loading the replay or starting the backend');
  holdReplay=false;disk.resolve();await starting.promise;
  const reconnect=await connect();
  assert.equal(await preview(reconnect),before,'a reconnect while the bridge starts can still page through the same store');
  backend.resolve();
  const finish=async stream=>{
    const startup=[];
    for await (const event of stream) { startup.push(event); if(event.meta.name==='hub:replay-done')break; }
    assert.equal(startup.at(-1).meta.name,'hub:replay-done');
    assert(!startup.some(event=>event.meta.name==='hub:conversation-history' && event.payload.context?.length),'an unchanged page is not sent a second time');
    assert(!startup.some(event=>event.meta.name==='agent:query'),'persisted prose is not replayed after the transcript');
  };
  await Promise.all([finish(first),finish(reconnect)]);
  assert.equal(starts,1);
});

test('a restored compacted branch archives original turns without context-drop placeholder rows', async t => {
  const e=env();
  const h=e.hub();
  const {req,Res}=require('./harness.cjs');
  const {emptyMemory}=e.load('src/history/context-memory.ts');
  const sessions=new Map();
  const s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  const row=(role,content)=>({role,content});
  const earlier=[row('user','Original earlier question 🌱'),row('assistant','Original earlier answer')];
  const dropped=[row('user','A question removed from the active branch'),row('assistant','A removed reply')];
  const kept=[row('user','Active latest question'),row('assistant','Active latest answer 🧰')];
  s.bridge.messages=[...earlier,...dropped,...kept];
  await s.capture.flush();
  const sourceLeaf=s.store.getActiveLeaf();
  const firstKeptId=s.store.getHistoryEntries()[2].id;
  const checkpoint=await s.store.appendCompaction(firstKeptId,2000,{version:1,sourceLeaf,mode:'fallback',memory:emptyMemory(),
    diagnostics:{target:1000,estimatedAfter:800,elapsedMs:0,inputTokens:0,omittedRecords:0}});
  // Reproduce a legacy journal, including a detached alternate path and the
  // checkpoint reference copied into a root rewrite by the old panel.
  await s.store.appendMessages([row('user','Unselected branch')],s.store.getRootId());
  s.store.setActiveLeaf(checkpoint);
  const [summary]=s.store.buildBranchWithIds().messages;
  assert.equal(summary.meta.ashubCheckpoint,checkpoint);
  s.bridge.messages=[summary,{...row('user','[2 message(s) elided]'),meta:{hubPlaceholder:true}},...kept];
  s.capture.resetTo(await s.store.appendMessages(s.bridge.messages,s.store.getRootId()));
  assert(s.bridge.messages.some(m=>m.meta?.hubPlaceholder===true),'fixture preserves the internal context placeholder');
  const archived=new Res();await h.archiveSession(req({id:s.id}),archived,sessions);
  assert.equal(archived.statusCode,200,archived.body);

  let bridgeStarts=0;
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>{bridgeStarts++;return new Bridge(o);}});
  t.after(()=>hub.shutdown());await once(hub.server,'listening');
  const base=`http://127.0.0.1:${hub.server.address().port}`;
  const getArchive=async()=>{
    const res=await fetch(`${base}/api/sessions/archived/${s.id}/history`);
    assert.equal(res.status,200);return res.json();
  };
  const expected={messages:[...earlier,...kept].map(({role,content:text})=>({role,text}))};
  assert.deepEqual(await getArchive(),expected);
  assert.equal(bridgeStarts,0);
  const post=async (endpoint,body)=>{
    const res=await fetch(`${base}${endpoint}`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)});
    assert.equal(res.status,200,await res.text());
  };
  await post('/api/sessions/unarchive',{id:s.id});
  assert.deepEqual((await recentRows(base,s.id)).map(({role,text})=>({role,text})),expected.messages,
    'expand copied checkpoint sources without dropped or detached rows');
  const missing=await fetch(`${base}/api/sessions/archived/${s.id}/history`);
  assert.equal(missing.status,404);await missing.text();
  await post('/api/sessions/archive',{id:s.id});
  assert.deepEqual(await getArchive(),expected,'restore then rearchive keeps the same transcript');
});

test('paged and rebuilt history include visible content parts only, leaving original records intact', async t => {
  const {s,id,base,post,connect}=await queueReplayFixture(t);
  const photo={type:'image_url',image_url:{url:'data:image/png;base64,AA=='}};
  const query={role:'user',content:[{type:'text',text:'Caption'},photo]};
  const answer={role:'assistant',content:[{type:'thinking',text:'non-visible'}, {type:'text',thought:true,text:'internal'},
    {type:'output_text',text:'First line',signature:'internal'},{text:'Second line'}]};
  s.bridge.messages=[query,answer,{role:'user',content:'Rewind here'}];
  await s.capture.flush();
  const [,,cut]=s.store.getHistoryEntries();
  const rewind=await post(`/${id}/context/rewind-to-turn`,{entryId:cut.id});
  assert.equal(rewind.status,200,await rewind.text());
  const rows=await recentRows(base,id);
  assert.deepEqual(rows.map(r=>[r.role,r.text.trim()]),[['user','Caption'],['assistant','First line Second line']]);
  assert.doesNotMatch(JSON.stringify(rows),/non-visible|internal/);
  assert.deepEqual(JSON.parse(JSON.stringify(s.store.getHistoryEntries()[0].message)),query);
  assert.deepEqual(JSON.parse(JSON.stringify(s.store.getHistoryEntries()[1].message)),answer);
  const events=await (await connect('all'))(replayEnding);
  const segments=events.filter(e=>e.meta.name==='agent:response-segment');
  assert.deepEqual(segments.map(e=>e.payload.text.trim()),['First line Second line']);
});

test('cold replay of a copied checkpoint without a drop placeholder preserves the original archive', async t => {
  const e=env(),h=e.hub(),sessions=new Map();
  const {emptyMemory}=e.load('src/history/context-memory.ts');
  const opts={host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)};
  const s=await h.createSession(sessions,opts,e.dir);
  const rows=[{role:'user',content:'Original question'},{role:'assistant',content:'First answer'},
    {role:'user',content:'[Compacted conversation — user-authored title]'}, {role:'assistant',content:'Last answer'}];
  s.bridge.messages=rows;
  await s.capture.flush();
  const checkpoint=await s.store.appendCompaction(s.store.getHistoryEntries()[2].id,2000,{version:1,
    sourceLeaf:s.store.getActiveLeaf(),mode:'fallback',memory:emptyMemory(),
    diagnostics:{target:1000,estimatedAfter:800,elapsedMs:0,inputTokens:0,omittedRecords:0}});
  // An old root rewrite gave the summary a real ID. No other marker can
  // signal that this replay is compacted, so the archive needs this one.
  s.bridge.messages=s.store.buildMessages();
  s.capture.resetTo(await s.store.appendMessages(s.bridge.messages,s.store.getRootId()));
  assert.equal((await h.shutdownHub(undefined,sessions)).length,0);
  const dir=path.join(e.dir,'hub-sessions'),journal=path.join(dir,s.id+'.jsonl');
  fs.rmSync(path.join(dir,s.id+'.replay.jsonl'),{force:true});
  const original=fs.readFileSync(journal);
  const hub=h.startHub(opts);t.after(()=>hub.shutdown());await once(hub.server,'listening');
  const base=`http://127.0.0.1:${hub.server.address().port}`;
  assert.deepEqual((await recentRows(base,s.id)).map(({role,text})=>({role,content:text})),rows);
  const archived=await fetch(base+'/api/sessions/archive',{method:'POST',body:JSON.stringify({id:s.id})});
  assert.equal(archived.status,200,await archived.text());
  const history=await fetch(`${base}/api/sessions/archived/${s.id}/history`);
  assert.deepEqual(await history.json(),{messages:rows.map(({role,content:text})=>({role,text}))});
  const events=fs.readFileSync(path.join(dir,s.id+'.replay.jsonl'),'utf8').split('\n')
    .filter(line=>line.startsWith('data: ')).map(line=>JSON.parse(line.slice(6)));
  assert.deepEqual(events.filter(e=>e.meta.name==='agent:query').map(e=>e.payload.query),[rows[2].content]);
  assert.equal(events.find(e=>e.meta.name==='hub:compaction-marker')?.payload.checkpointId,checkpoint);
  assert(fs.readFileSync(journal).equals(original));
});

test('upgraded archive expands a copied checkpoint previously persisted as an ordinary query, not a lookalike', async t => {
  const e=env(),h=e.hub(),id='abcdef',dir=path.join(e.dir,'hub-sessions');
  const {SessionStore}=e.load('src/history/session-store.ts');
  const {emptyMemory}=e.load('src/history/context-memory.ts');
  await h.saveArchivedSession(id,1);
  const tree=path.join(dir,id+'.jsonl'),replay=path.join(dir,id+'.replay.jsonl'),state=path.join(dir,id+'.replay-state.json');
  const store=new SessionStore(tree,{create:{sessionId:id,cwd:e.dir}});
  const original=[{role:'user',content:'First question'},{role:'assistant',content:'First answer'}];
  const [, ,keep]=await store.appendMessages([...original,{role:'user',content:'Later question'}]);
  await store.appendCompaction(keep,2000,{version:1,sourceLeaf:store.getActiveLeaf(),mode:'fallback',memory:emptyMemory(),
    diagnostics:{target:1000,estimatedAfter:800,elapsedMs:0,inputTokens:0,omittedRecords:0}});
  const [marker]=store.buildMessages();
  // The second query deliberately quotes the entire checkpoint, but has no marker metadata.
  const [copy,quote]=await store.appendMessages([marker,{role:'user',content:marker.content}],store.getRootId());
  const query={role:'user',text:marker.content},tail={role:'assistant',text:'Interrupted reply only in replay'};
  const save=ids=>{
    const events=[['hub:branch-switched',{}],...ids.map(entryId=>['agent:query',{entryId,query:marker.content}]),
      ['agent:response-segment',{text:tail.text}],['agent:cancelled',{}]];
    const raw=events.map(([name,payload],i)=>`id: ${i+1}\ndata: ${JSON.stringify({meta:{name,source:id,id:`hub:${id}:branch:${i}`},payload})}\n\n`).join('');
    fs.writeFileSync(replay,raw);
    fs.writeFileSync(state,JSON.stringify({leaf:quote,bytes:Buffer.byteLength(raw),sha256:createHash('sha256').update(raw).digest('hex')}));
  };
  let starts=0;
  const hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>{starts++;return new Bridge(o);}});
  t.after(()=>hub.shutdown());await once(hub.server,'listening');
  const check=async expected=>{
    const files=[tree,replay,state],before=files.map(file=>fs.readFileSync(file));
    const res=await fetch(`http://127.0.0.1:${hub.server.address().port}/api/sessions/archived/${id}/history`);
    assert.equal(res.status,200);assert.deepEqual(await res.json(),{messages:expected});
    for(const [i,file] of files.entries())assert(fs.readFileSync(file).equals(before[i]));
    assert.equal(starts,0);
  };
  save([quote]);await check([query,tail]);
  save([copy,quote]);await check([...original.map(({role,content:text})=>({role,text})),query,tail]);
});

test('history follows original turns through compaction, cold recovery and rewind without persisting the live tail', async t => {
  const e=env(),h=e.load('src/hub.ts','export const historyAudit={createSession,shutdownHub,startHub,owners:_replayOwners};').historyAudit,sessions=new Map();
  const {emptyMemory}=e.load('src/history/context-memory.ts');
  let bridge;
  const opts={host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>(bridge=new Bridge(o))};
  const s=await h.createSession(sessions,opts,e.dir);
  const earlier=[{role:'user',content:[{type:'text',text:'First question'},{type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}]},
    {role:'assistant',content:'First reply'}];
  const kept=[{role:'user',content:'Repeated question'},{role:'assistant',content:'Second reply'}];
  const later=[{role:'user',content:'Repeated question'},{role:'assistant',content:'Later reply'}];
  bridge.messages=[...earlier,...kept];
  await s.capture.flush();
  const keptId=s.store.getHistoryEntries()[2].id;
  const checkpoint=await s.store.appendCompaction(keptId,2000,{version:1,sourceLeaf:s.store.getActiveLeaf(),mode:'fallback',memory:emptyMemory(),
    diagnostics:{target:1000,estimatedAfter:800,elapsedMs:0,inputTokens:0,omittedRecords:0}});
  const view=s.store.buildBranchWithIds();
  bridge.messages=[...view.messages,...later];s.capture.resetTo(view.entryIds);
  await s.capture.flush();
  const cut=s.store.getHistoryEntries()[4].id;
  assert.equal((await h.shutdownHub(undefined,sessions)).length,0);
  const dir=path.join(e.dir,'hub-sessions'),journal=path.join(dir,s.id+'.jsonl');
  fs.rmSync(path.join(dir,s.id+'.replay.jsonl'),{force:true});
  const original=fs.readFileSync(journal);
  const hub=h.startHub(opts);
  t.after(()=>hub.shutdown());await once(hub.server,'listening');
  const base=`http://127.0.0.1:${hub.server.address().port}/${s.id}`;
  const checkHistory=async messages=>{
    const rows=await recentRows(new URL(base).origin,s.id);
    assert.deepEqual(rows.map(r=>r.text.trim()),messages.map(m=>Array.isArray(m.content)?m.content[0].text:m.content));
    const entries=h.owners.get(s.id).store.getHistoryEntries();
    assert.deepEqual(JSON.parse(JSON.stringify(entries.map(entry=>entry.message))),messages);
  };
  await checkHistory([...earlier,...kept,...later]);
  assert.equal(bridge.messages[0].meta.ashubCheckpoint,checkpoint);
  const tail={role:'user',content:'An uncaptured question'};
  bridge.messages.push(tail);
  await checkHistory([...earlier,...kept,...later]);
  assert.equal(bridge.messages.at(-1),tail,'reading history must not discard the uncaptured tail');
  assert(fs.readFileSync(journal).equals(original),'opening history must not flush or rewrite the journal');
  for(const [entryId,expected] of [[cut,[...earlier,...kept]],[keptId,earlier]]){
    const res=await fetch(base+'/context/rewind-to-turn',{method:'POST',body:JSON.stringify({entryId})});
    assert.equal(res.status,200,await res.text());
    await checkHistory(expected);
  }
});

test('cold journal recovery and rewind keep model context out of chat text without reactivating detached paths', {timeout:12000}, async t => {
  const e=env(),h=e.load('src/hub.ts','export const historyAudit={createSession,shutdownHub,startHub,owners:_replayOwners};').historyAudit,sessions=new Map();
  const opts={host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)};
  const s=await h.createSession(sessions,opts,e.dir);
  const wrap=text=>`<query_context>Fixture workspace context</query_context>\n\n${text}`;
  const firstText='First visible question 🌱\nsecond line';
  const otherText='Other branch question 🧰';
  const firstContent=wrap(firstText);
  const otherContent=[{type:'text',text:wrap(otherText)},{type:'image_url',image_url:{url:'data:image/png;base64,AA=='}}];
  s.bridge.messages=[{role:'user',content:otherContent},{role:'assistant',content:'Kept answer'},
    {role:'user',content:firstContent},{role:'assistant',content:'First reply'}];
  await s.capture.flush();
  const firstLeaf=s.store.getActiveLeaf();
  const [otherLeaf,keptLeaf,cut]=s.store.buildBranchWithIds().entryIds;
  const [detached]=await s.store.appendMessages([{role:'user',content:'Inactive conversation path'}],s.store.getRootId());
  s.store.setActiveLeaf(firstLeaf);
  assert.equal((await h.shutdownHub(undefined,sessions)).length,0);
  const dir=path.join(e.dir,'hub-sessions');
  fs.rmSync(path.join(dir,`${s.id}.replay.jsonl`),{force:true});
  const tree=path.join(dir,`${s.id}.jsonl`),original=fs.readFileSync(tree);

  const hub=h.startHub(opts);
  t.after(()=>hub.shutdown());await once(hub.server,'listening');
  const base=`http://127.0.0.1:${hub.server.address().port}`;
  const queries=async()=>{
    const events=await readReplay(await fetch(`${base}/events?subs=${s.id}:all`,{signal:AbortSignal.timeout(5000)}));
    return events.filter(e=>e.meta.name==='agent:query').map(({payload:{query,images,entryId}})=>({query,entryId,...(images?{images}:{})}));
  };
  const cold=await queries();
  const saved=()=>h.owners.get(s.id).store.getHistoryEntries();
  assert.equal(saved()[2].message.content,firstContent);
  const rewind=entryId=>fetch(`${base}/${s.id}/context/rewind-to-turn`,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({entryId})});
  assert.equal((await rewind(detached)).status,409);
  assert(fs.readFileSync(tree).equals(original),'read-only projection and stale requests do not rewrite the journal');
  const undone=await rewind(cut);
  assert.equal(undone.status,200);assert.equal((await undone.json()).stats.leafId,keptLeaf);
  assert.deepEqual(JSON.parse(JSON.stringify(saved()[0].message.content)),otherContent);
  const after=await queries();
  const journal=fs.readFileSync(tree,'utf8');
  assert.equal(journal,original.toString('utf8')+JSON.stringify({type:'leaf',leafId:keptLeaf})+'\n','rewind persists only the leaf change');
  const kept={query:`${otherText} `,images:[{data:'AA==',mimeType:'image/png'}],entryId:otherLeaf};
  assert.deepEqual({cold,after},{cold:[kept,{query:firstText,entryId:cut}],after:[kept]});
});

const deletionScenarios=[
  ['deleting a lazy session during replay startup ends only its single-session HTTP stream', 'lazy-one'],
  ['deleting an attached session detaches only that tab from desktop SSE', 'attached'],
  ['deleting both sessions before lazy attachment ends desktop SSE', 'lazy-both'],
];
for (const [name,scenario] of deletionScenarios) test(name, {timeout:12000}, async t => {
  const token='local-replay-fixture';
  const e=env();
  e.context.process.env.ASHUB_TOKEN=token;
  const h=e.hub(), sessions=new Map();
  const opts={host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)};
  const doomedDir=path.join(e.dir,'doomed');
  fs.mkdirSync(doomedDir);
  const doomed=await h.createSession(sessions,opts,doomedDir);
  const survivor=await h.createSession(sessions,opts,e.dir);
  assert.equal((await h.shutdownHub(undefined,sessions)).length,0);

  let enteredReady, releaseReady;
  const readyEntered=new Promise(resolve=>{enteredReady=resolve;});
  const readyGate=new Promise(resolve=>{releaseReady=resolve;});
  let starts=0;
  const hub=h.startHub({...opts,makeBridge:o=>{
    starts++;
    const bridge=new Bridge(o);
    if(scenario==='lazy-both' || (scenario==='lazy-one' && o.cwd===doomedDir)) {
      bridge.ready=()=>{enteredReady();return readyGate;};
    }
    return bridge;
  }});
  const abort=new AbortController();
  t.after(()=>{abort.abort();releaseReady();return hub.shutdown();});
  await once(hub.server,'listening');
  assert.equal(starts,0,'restored sessions should be lazy');
  const base=`http://127.0.0.1:${hub.server.address().port}`;
  const headers={authorization:`Bearer ${token}`};
  const request=(url,init={})=>fetch(base+url,{signal:AbortSignal.any([abort.signal,AbortSignal.timeout(5000)]),headers,...init});
  async function* frames(response) {
    const decoder=new TextDecoder();
    let pending='';
    for await (const chunk of response.body) {
      pending+=decoder.decode(chunk,{stream:true});
      let index;
      while((index=pending.indexOf('\n\n'))>=0) {
        const line=pending.slice(0,index).split('\n').find(line=>line.startsWith('data: '));
        pending=pending.slice(index+2);
        if(line) yield JSON.parse(line.slice(6));
      }
    }
  }
  const subscribe=async subs=>{
    const response=await request(`/events?subs=${subs}`);
    assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/^text\/event-stream/);
    return frames(response);
  };
  const until=async (stream,source,name)=>{
    for (;;) {
      const {value,done}=await stream.next();
      assert(!done,`SSE ended before ${source}:${name}`);
      if(value.meta.source===source && value.meta.name===name) return value;
    }
  };
  const eof=async stream=>{
    try {
      for await (const frame of stream) assert.notEqual(frame.meta.name,'hub:replay-done');
    } catch (error) {
      if(error.name!=='TimeoutError') throw error;
      assert.fail('SSE did not reach EOF after DELETE');
    }
  };
  const remove=async session=>{
    const deleted=await request(`/${session.id}`,{method:'DELETE'});
    assert.equal(deleted.status,200,await deleted.text());
  };
  const single=scenario==='lazy-one' ? await subscribe(`${doomed.id}:all`) : null;
  if(single) {
    await until(single,doomed.id,'hub:replay-starting');
    await readyEntered;
  }
  const multi=await subscribe(`${doomed.id}:all,${survivor.id}:all`);
  const pending=new Map([
    [doomed.id,scenario==='attached'?'hub:replay-done':'hub:replay-starting'],
    [survivor.id,scenario==='lazy-both'?'hub:replay-starting':'hub:replay-done'],
  ]);
  while(pending.size) {
    const {value,done}=await multi.next();
    assert(!done,'SSE ended before both tabs reached the expected startup state');
    if(pending.get(value.meta.source)===value.meta.name) pending.delete(value.meta.source);
  }

  // Leave lazy bridges gated: DELETE must cancel restore without attaching.
  await remove(doomed);
  if(single) await eof(single);
  if(scenario!=='lazy-both') {
    const title='Still subscribed';
    const updated=await request(`/${survivor.id}/title`,{method:'POST',body:JSON.stringify({title})});
    assert.equal(updated.status,200,await updated.text());
    assert.equal((await until(multi,survivor.id,'session:title')).payload.title,title);
  }
  await remove(survivor);
  await eof(multi);
});

test('real HTTP replay retains each historical frame and admits concurrent live events once', async t => {
  const f=await fixture(t),client=await f.connect('stream');await f.attached('stream');
  f.h.routeEvent(f.s,{name:'agent:tool-completed',payload:{toolCallId:'live-call',success:true,marker:'LIVE'}});
  await client.until(events=>events.some(event=>event.payload?.marker==='LIVE'));
  const history=client.events.filter(event=>typeof event.payload?.marker==='number').map(event=>event.payload.marker);
  assert.deepEqual(history,Array.from({length:1200},(_,i)=>i));
  assert.equal(client.events.filter(event=>event.payload?.marker==='LIVE').length,1);
  assert(client.events.findIndex(event=>event.meta.name==='hub:replay-done')<client.events.findIndex(event=>event.payload?.marker==='LIVE'));
});

test('desktop and mobile live streams and reconnect replay keep child cancellations distinct', async t => {
  const f=await fixture(t);
  const desktop=await f.connect('desktop'),mobile=await f.connect('mobile');
  await Promise.all([f.attached('desktop'),f.attached('mobile')]);
  const route=(name,payload)=>f.h.routeEvent(f.s,{name,payload});
  const task='Long task '.repeat(200);
  for(const subagentId of ['finished','limited','stopped']) route('subagent:started',{subagentId,task});
  route('subagent:done',{subagentId:'finished',resumeId:'s3',task,degraded:null});
  route('subagent:done',{subagentId:'limited',task,degraded:'budget'});
  route('agent:cancelled',{});
  route('subagent:done',{subagentId:'stopped',task,cancelled:true,degraded:null});
  const childResults=events=>events.filter(event=>event.meta.name==='subagent:done').map(event=>event.payload);
  const check=async(client,preview)=>{
    await client.until(events=>childResults(events).length===3);
    const children=childResults(client.events);
    assert.deepEqual(children.map(({subagentId,cancelled,degraded})=>({subagentId,cancelled,degraded})),[
      {subagentId:'finished',cancelled:undefined,degraded:null},
      {subagentId:'limited',cancelled:undefined,degraded:'budget'},
      {subagentId:'stopped',cancelled:true,degraded:null},
    ]);
    assert.equal(children[0].resumeId,'s3','the retained ID must survive mobile diagnostic truncation');
    assert(children.every(result=>result.detailsOmitted===preview));
    assert(children.every(result=>preview?result.task.length<task.length:result.task===task));
  };
  await Promise.all([check(desktop,undefined),check(mobile,undefined)]);
  desktop.close();mobile.close();
  const desktopReplay=await f.connect('desktop-reconnect'),mobileReplay=await f.connect('mobile-reconnect');
  await Promise.all([check(desktopReplay,undefined),check(mobileReplay,true)]);
});

test('a rebuilt mobile window counts a tagged steering message with its original turn',async t=>{
  const {s,h,connect}=await fixture(t);
  const ids=Array.from({length:14},(_,i)=>`row-${i}`);
  const messages=ids.map(()=>({role:'user',content:'same prompt'}));
  s.replay=ids.map((entryId,i)=>h.sseFrame({name:'agent:query',source:s.id,ts:i},{entryId,query:'same prompt',steering:i===2}));
  await h.rebuildReplay(s,messages,ids);
  const mobile=await connect('mobile-branch');await mobile.until(events=>events.some(replayEnding));
  const queries=mobile.events.filter(e=>e.meta.name==='agent:query').map(e=>e.payload);
  assert.deepEqual(queries.map(p=>p.entryId),ids.slice(1));
  assert.deepEqual(queries.filter(p=>p.steering).map(p=>p.entryId),[ids[2]]);
});

test('branch replay retains child outcomes for the same history entry and tool call', async t => {
  const f=await fixture(t);
  const route=(name,payload)=>f.h.routeEvent(f.s,{name,payload});
  const outcomes=[{degraded:null},{degraded:'budget'},{cancelled:true,degraded:null},{cancelled:true,degraded:null}];
  const calls=outcomes.map((_,index)=>({id:`call-${index}`,function:{name:'review',arguments:'{"task":"review"}'}}));
  route('agent:query',{query:'review this branch',entryId:'user-entry'});
  for(const [index,outcome] of outcomes.entries()) {
    const toolCallId=calls[index].id,subagentId=`child-${index}`;
    route('agent:tool-started',{toolCallId,name:'review'});
    if(index===3) {
      route('agent:query',{query:'another turn while cancellation settles',entryId:'later-entry'});
      route('subagent:done',{toolCallId,...outcome});
    } else {
      route('subagent:started',{toolCallId,subagentId});
      route('subagent:done',{toolCallId,subagentId,...outcome});
    }
  }
  const messages=[{role:'user',content:'review this branch'},{role:'assistant',content:null,tool_calls:calls},
    ...calls.map(({id},index)=>({role:'tool',tool_call_id:id,content:index===0?'Error: a quoted log line':"Subagent 'review' launched. Results will appear in the next turn."}))];
  const readOutcomes=()=>Array.from(f.s.replay,line=>JSON.parse(line.split('\n').find(part=>part.startsWith('data: ')).slice(6)))
    .filter(event=>event.meta.name==='agent:tool-completed').map(({payload})=>({cancelled:payload.cancelled,degraded:payload.degraded,exitCode:payload.exitCode}));
  const expected=[{cancelled:undefined,degraded:null,exitCode:0},{cancelled:undefined,degraded:'budget',exitCode:0},
    {cancelled:true,degraded:null,exitCode:1},{cancelled:true,degraded:null,exitCode:1}];
  const ids=['user-entry','assistant-entry','tool-0','tool-1','tool-2','tool-3'];
  await f.h.rebuildReplay(f.s,messages,ids);
  assert.deepEqual(readOutcomes(),expected);
  await f.h.rebuildReplay(f.s,messages,ids);
  assert.deepEqual(readOutcomes(),expected);
  await f.h.rebuildReplay(f.s,messages,['other-user-entry',...ids.slice(1)]);
  assert.deepEqual(readOutcomes(),calls.map((_,index)=>({cancelled:undefined,degraded:undefined,exitCode:index===0?1:0})));
});

test('branch rebuild keeps late cancelled and partial children apart when model call IDs repeat across turns', async t => {
  const f=await fixture(t);
  const route=(name,payload)=>f.h.routeEvent(f.s,{name,payload});
  const toolCallId='reused-call';
  const launch=(entryId,subagentId)=>{
    route('agent:query',{query:entryId,entryId});
    route('agent:tool-started',{toolCallId,name:'review'});
    route('subagent:started',{toolCallId,subagentId});
    route('agent:tool-completed',{toolCallId,exitCode:0});
  };
  launch('first-entry','first-child');
  launch('second-entry','second-child');
  route('subagent:done',{toolCallId,subagentId:'second-child',degraded:'budget'});
  route('subagent:done',{toolCallId,subagentId:'first-child',cancelled:true,degraded:null});
  const entries=['first-entry','second-entry'];
  const messages=entries.flatMap(content=>[
    {role:'user',content},
    {role:'assistant',content:null,tool_calls:[{id:toolCallId,function:{name:'review',arguments:'{"task":"review"}'}}]},
    {role:'tool',tool_call_id:toolCallId,content:'Background child launched'},
  ]);
  const ids=entries.flatMap(entryId=>[entryId,entryId+'-assistant',entryId+'-tool']);
  const outcomes=()=>Array.from(f.s.replay,line=>JSON.parse(line.split('\n').find(part=>part.startsWith('data: ')).slice(6)))
    .filter(event=>event.meta.name==='agent:tool-completed').map(({payload})=>({cancelled:payload.cancelled,degraded:payload.degraded,exitCode:payload.exitCode}));
  const expected=[{cancelled:true,degraded:null,exitCode:1},{cancelled:undefined,degraded:'budget',exitCode:0}];
  await f.h.rebuildReplay(f.s,messages,ids);
  assert.deepEqual(outcomes(),expected);
  await f.h.rebuildReplay(f.s,messages,ids);
  assert.deepEqual(outcomes(),expected);
});

test('a branch rebuild retains an active child only with its retained launch and task', async t => {
  const f=await fixture(t);
  const route=(name,payload)=>f.h.routeEvent(f.s,{name,payload});
  const query='Run the review',task='Review these files',toolCallId='background-call',subagentId='running-child';
  route('agent:query',{query,entryId:'kept-entry'});
  route('agent:tool-started',{toolCallId,name:'research',rawInput:{task}});
  route('subagent:started',{toolCallId,subagentId,task,type:'research'});
  route('agent:tool-completed',{toolCallId,exitCode:0});
  route('agent:tool-started',{toolCallId:'edited-call',name:'research',rawInput:{task:'Discarded task'}});
  route('subagent:started',{toolCallId:'edited-call',subagentId:'discarded-child',task:'Discarded task',type:'research'});
  route('agent:tool-completed',{toolCallId:'edited-call',exitCode:0});
  const messages=[{role:'user',content:query},
    {role:'assistant',content:null,tool_calls:[
      {id:toolCallId,function:{name:'research',arguments:JSON.stringify({task})}},
      {id:'edited-call',function:{name:'research',arguments:JSON.stringify({task:'Edited task'})}},
    ]},
    {role:'tool',tool_call_id:toolCallId,content:'Background review launched'},
    {role:'tool',tool_call_id:'edited-call',content:'Other review launched'}];
  const ids=['kept-entry','assistant-entry','tool-entry','edited-entry'];
  const decode=()=>Array.from(f.s.replay,line=>JSON.parse(line.split('\n').find(part=>part.startsWith('data: ')).slice(6)));

  await f.h.rebuildReplay(f.s,messages,ids);
  const child=decode().filter(event=>event.meta.name==='subagent:started');
  assert.deepEqual(child.map(event=>event.payload),[{subagentId,toolCallId,task,type:'research'}]);
  const mobile=await f.connect('mobile-reconnect');await f.attached('mobile-reconnect');
  route('subagent:done',{subagentId,toolCallId,cancelled:true,degraded:null});
  await mobile.until(events=>events.some(event=>event.meta.name==='subagent:done'));
  const childIndex=mobile.events.findIndex(event=>event.meta.name==='subagent:started'&&event.payload?.subagentId===subagentId);
  const doneIndex=mobile.events.findIndex(event=>event.meta.name==='subagent:done'&&event.payload?.subagentId===subagentId);
  assert(childIndex>=0&&doneIndex>childIndex);
  assert.equal(mobile.events[doneIndex].payload.cancelled,true);
  await f.h.rebuildReplay(f.s,messages,ids);
  assert.equal(decode().find(event=>event.meta.name==='agent:tool-completed').payload.cancelled,true);
});

test('branch rebuild restores only running batch children with retained tasks and never replaces the aggregate', async t => {
  const f=await fixture(t), route=(name,payload)=>f.h.routeEvent(f.s,{name,payload});
  const toolCallId='batch', tasks=['done','kept','same','same','removed'].map(task=>({task}));
  route('agent:query',{query:'batch',entryId:'turn'});
  route('agent:tool-started',{toolCallId,name:'spawn_agent',rawInput:{tasks}});
  tasks.forEach(({task},i)=>route('subagent:started',{toolCallId,task,subagentId:task==='same'?'same'+i:task}));
  route('subagent:done',{toolCallId,subagentId:'done',cancelled:true});
  route('agent:tool-completed',{toolCallId,exitCode:0});
  const messages=[{role:'user',content:'batch'},
    {role:'assistant',content:null,tool_calls:[{id:toolCallId,function:{name:'spawn_agent',arguments:JSON.stringify({tasks:tasks.slice(0,4)})}}]},
    {role:'tool',tool_call_id:toolCallId,content:'Started background tasks'}];
  const check=async expected=>{
    await f.h.rebuildReplay(f.s,messages,['turn','call','result']);
    const events=Array.from(f.s.replay,line=>JSON.parse(line.split('\n').find(part=>part.startsWith('data: ')).slice(6)));
    assert.deepEqual(events.filter(e=>e.meta.name==='subagent:started').map(e=>e.payload.subagentId),expected);
    assert.equal(events.find(e=>e.meta.name==='agent:tool-completed').payload.exitCode,0);
  };
  await check(['kept','same2','same3']);
  // Neither of two identical prompts uniquely identifies the retained child.
  messages[1].tool_calls[0].function.arguments=JSON.stringify({tasks:tasks.slice(0,3)});
  await check(['kept']);
  route('subagent:done',{toolCallId,subagentId:'kept',cancelled:true});
  await check([]);
});

test('branch replacement during queued history follows its original snapshot without mixing branches', async t => {
  let release;
  const f=await fixture(t,(req,res)=>{
    const write=res.write.bind(res);let blocked=true;
    res.write=(...args)=>{const ok=write(...args);return blocked?false:ok;};
    release=()=>{blocked=false;res.emit('drain');};
  });
  const client=await f.connect('branch');await f.attached('branch');
  await f.h.rebuildReplay(f.s,[{role:'user',content:'new branch query'},{role:'assistant',content:'new branch answer'}]);
  release();
  await client.until(events=>events.filter(event=>event.meta.name==='hub:replay-done').length===2);
  const branch=client.events.findIndex(event=>event.meta.name==='hub:branch-switched');
  assert(branch>0);assert.equal(client.events.filter(event=>typeof event.payload?.marker==='number').length,1200);
  assert(client.events.slice(branch).every(event=>typeof event.payload?.marker!=='number'));
  assert(client.events.slice(branch).some(event=>event.payload?.query==='new branch query'));
  assert(client.events.slice(branch).some(event=>event.payload?.text==='new branch answer'));
});

test('archiving while an SSE replay is backpressured releases the writer without late frames', {timeout:10000}, async t => {
  const f=await fixture(t,(_req,res)=>{
    const write=res.write.bind(res);
    res.write=(...args)=>{write(...args);return false;};
  });
  const client=await f.connect('archive-mid-replay');await f.attached('archive-mid-replay');
  const response=f.responses.get('/archive-mid-replay');
  const writer=f.h.getSseWriter(response);
  assert(writer.pendingFrames>0);
  const flushed=writer.flush(), finished=once(response,'finish');
  f.h.routeEvent(f.s,{name:'agent:tool-completed',payload:{toolCallId:'before-close',marker:'BEFORE'}});
  const {req,Res}=require('./harness.cjs');
  const archive=new Res();await f.h.archiveSession(req({id:f.s.id}),archive,f.sessions);
  assert.equal(archive.statusCode,200,archive.body);
  await finished;
  assert.equal(await flushed,false,'closing must settle the queued replay barrier');
  assert.equal(writer.pendingFrames,0);
  assert(!f.sessions.has(f.s.id));
  assert.equal(f.s.sseClients.size,0);
  f.h.routeEvent(f.s,{name:'agent:tool-completed',payload:{toolCallId:'after-close',marker:'AFTER'}});
  response.emit('drain');await tick();
  assert(!client.events.some(event=>event.payload?.marker==='AFTER'));
  const persisted=fs.readFileSync(path.join(f.s.cwd,'hub-sessions',`${f.s.id}.replay.jsonl`),'utf8');
  assert(persisted.includes('"marker":"BEFORE"'),'accepted live frame still reaches the archive');
  assert(!persisted.includes('"marker":"AFTER"'));
});

test('a stalled HTTP consumer does not block a healthy client or lose its own queued live tail', async t => {
  let release;
  const f=await fixture(t,(req,res)=>{
    if(req.url!=='/slow')return;
    const write=res.write.bind(res);let blocked=true;
    res.write=(...args)=>{const ok=write(...args);return blocked?false:ok;};
    release=()=>{blocked=false;res.emit('drain');};
  });
  const slow=await f.connect('slow');await f.attached('slow');
  const fast=await f.connect('fast');await fast.until(events=>events.some(event=>event.meta.name==='hub:replay-done'));
  assert.equal(slow.events.length,0);
  f.h.routeEvent(f.s,{name:'agent:tool-completed',payload:{toolCallId:'shared-live',success:true,marker:'SHARED'}});
  await fast.until(events=>events.some(event=>event.payload?.marker==='SHARED'));
  assert.equal(slow.events.length,0);
  release();await slow.until(events=>events.some(event=>event.payload?.marker==='SHARED'));
  for(const client of [fast,slow]) {
    assert.equal(client.events.filter(event=>typeof event.payload?.marker==='number').length,1200);
    assert.equal(client.events.filter(event=>event.payload?.marker==='SHARED').length,1);
  }
});
