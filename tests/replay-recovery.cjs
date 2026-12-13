const test = require('node:test');
const assert = require('node:assert/strict');
const {env,Bridge,fs,path}=require('./harness.cjs');
const {createHash}=require('node:crypto');
const frame=(id,name,payload)=>`id: ${id}\ndata: ${JSON.stringify({meta:{name,source:'abcdef',ts:1},payload})}\n\n`;
async function restore(t, {tail='', badHash=false, legacy=false, subagentFrames=''}={}) {
  const e=env(),h=e.hub(),sessions=new Map();
  const s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  t.after(()=>h.shutdownHub(undefined,sessions));
  s.bridge.messages=[{role:'user',content:'saved question'},{role:'assistant',content:'saved answer'}];
  await s.capture.flush();const leaf=s.store.getActiveLeaf(),id=s.id;
  await h.shutdownHub(undefined,sessions);
  const file=path.join(e.dir,'hub-sessions',id+'.replay.jsonl');
  const saved=frame(10,'agent:query',{query:'saved question',entryId:s.store.buildBranchWithIds().entryIds[0]})+frame(11,'agent:response-segment',{text:'saved answer'})+frame(12,'agent:processing-done',{})+subagentFrames;
  fs.writeFileSync(file,saved+tail);
  fs.writeFileSync(file.replace('.replay.jsonl','.replay-state.json'),JSON.stringify(legacy?{leaf}:{leaf,bytes:Buffer.byteLength(saved),sha256:badHash?'0'.repeat(64):createHash('sha256').update(saved).digest('hex')}));
  const restored=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir,{id,cwd:e.dir,title:'test',startedAt:1,replay:[],backendId:'ash'});
  await restored._ensureBridge();
  return {e,h,s:restored,file,saved};
}
async function prepareTaggedRestore(t, makeBridge) {
  const e=env(),h=e.hub(),sessions=new Map();
  t.after(()=>h.shutdownHub(undefined,sessions));
  const original=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  const messages=[{role:'user',content:[{type:'text',text:'saved question'}]},
    {role:'assistant',content:'',tool_calls:[{id:'tool-a',function:{name:'read_file',arguments:'{"path":"fixture"}'}}]},
    {role:'tool',tool_call_id:'tool-a',content:'saved tool output'}, {role:'assistant',content:'saved answer'}];
  original.bridge.messages=messages;
  await original.capture.flush();
  const leaf=original.store.getActiveLeaf(), id=original.id, ids=original.store.buildBranchWithIds().entryIds;
  await h.shutdownHub(undefined,sessions);
  const file=path.join(e.dir,'hub-sessions',id+'.replay.jsonl');
  const saved=frame(10,'agent:query',{query:'saved question',entryId:ids[0]})+frame(11,'agent:response-segment',{text:'saved answer',entryId:ids[3]})+frame(12,'agent:processing-done',{});
  fs.writeFileSync(file,saved);
  fs.writeFileSync(file.replace('.replay.jsonl','.replay-state.json'),JSON.stringify({leaf,bytes:Buffer.byteLength(saved),sha256:createHash('sha256').update(saved).digest('hex')}));
  let restored;
  restored=await h.createSession(sessions,{makeBridge:o=>makeBridge(o,restored,ids)},e.dir,{id,cwd:e.dir,title:'test',startedAt:1,replay:[],backendId:'ash'});
  return {e,restored,messages,ids,file,saved};
}

test('concurrent tagged cold restore keeps capture aligned with isolated bridge messages',async t=>{
  let bridges=0;
  const {restored:s,messages,ids,file,saved}=await prepareTaggedRestore(t,opts=>{bridges++;return new Bridge(opts);});
  const ensure=s._ensureBridge;
  await Promise.all([ensure(),ensure()]);
  assert.equal(bridges,1);
  assert.equal(s.capture.length(),ids.length);
  for(let i=0;i<ids.length;i++)assert.equal(s.capture.getEntryIdAt(i),ids[i]);
  assert.equal(JSON.stringify(s.bridge.messages),JSON.stringify(messages));
  assert.equal(s.replay.join(''),saved);
  assert.equal(fs.readFileSync(file,'utf8'),saved);
  const branch=s.store.readBranchContext();
  assert.notEqual(s.bridge.messages[0].content[0],branch.messages[0].content[0]);
  assert.notEqual(s.bridge.messages[1].tool_calls[0].function,branch.messages[1].tool_calls[0].function);
  s.bridge.messages.push({role:'user',content:'next'});
  await s.capture.flush();
  const latest=s.store.readBranchContext();
  assert.equal(latest.entryIds.length,ids.length+1);
  assert.equal(JSON.stringify(latest.entryIds.slice(0,-1)),JSON.stringify(ids));
  assert.equal(latest.messages.at(-1).content,'next');
});

test('a branch changed during synchronous bridge setup is re-read on retry',async t=>{
  let bridges=0,closed=0;
  const {restored:s,ids}=await prepareTaggedRestore(t,(opts,session,expectedIds)=>{
    const b=new Bridge(opts);
    if(++bridges===1){
      session.store.setActiveLeaf(expectedIds[0]);
      const close=b.close.bind(b);b.close=()=>{closed++;close();};
    }
    return b;
  });
  await assert.rejects(s._ensureBridge(),/history changed during bridge setup/i);
  assert.equal(closed,1);
  assert(!s.bridge&&!s.capture);
  await s._ensureBridge();
  assert.equal(bridges,2);
  assert.equal(s.store.getActiveLeaf(),ids[0]);
  assert.equal(s.capture.length(),1);
  assert.equal(s.capture.getEntryIdAt(0),ids[0]);
  assert.equal(s.bridge.messages.length,1);
  assert(!s.replay.join('').includes('saved answer'));
});

test('restart ignores complete but uncommitted appended events',async t=>{
  const f=await restore(t,{tail:frame(13,'agent:response-segment',{text:'UNCOMMITTED'})});
  assert(!f.s.replay.join('').includes('UNCOMMITTED'));
  assert(f.s.replay.join('').includes('saved answer'));
  assert(!fs.readFileSync(f.file,'utf8').includes('UNCOMMITTED'));
});
test('restart ignores a torn tail and repairs a valid committed prefix',async t=>{
  const f=await restore(t,{tail:'id: 13\ndata: {"meta":'});
  assert(f.s.replay.join('').includes('saved answer'));assert.equal(fs.readFileSync(f.file,'utf8'),f.saved);
});
test('mismatched checkpoint preserves evidence and rebuilds the active branch',async t=>{
  const f=await restore(t,{badHash:true,tail:frame(99,'agent:response-segment',{text:'WRONG BRANCH'})});
  assert(!f.s.replay.join('').includes('WRONG BRANCH'));assert(f.s.replay.join('').includes('saved answer'));
  const names=fs.readdirSync(path.dirname(f.file));assert(names.some(n=>n.includes('.replay.jsonl.recovery-')));
  assert(names.some(n=>n.includes('.replay-state.json.recovery-')));
});
test('legacy leaf-only checkpoints continue to restore',async t=>{
  const f=await restore(t,{legacy:true});assert(f.s.replay.join('').includes('saved answer'));
});
test('a late subagent cancellation survives a complete host restart',async t=>{
  const e=env(),h=e.load('src/hub.ts','export const recoveryAudit={createSession,routeEvent,shutdownHub};').recoveryAudit;
  const sessions=new Map(),opts={makeBridge:o=>new Bridge(o)};
  const original=await h.createSession(sessions,opts,e.dir);
  t.after(()=>h.shutdownHub(undefined,sessions));
  original.bridge.messages=[{role:'user',content:'check these files'}];
  await original.capture.flush();
  const route=(name,payload)=>h.routeEvent(original,{name,payload});
  route('agent:query',{query:'check these files'});
  route('subagent:started',{subagentId:'review',task:'Review the files'});
  route('agent:cancelled',{});
  route('subagent:done',{subagentId:'review',cancelled:true,degraded:null});
  await h.shutdownHub(undefined,sessions);
  const restored=await h.createSession(sessions,opts,e.dir,{id:original.id,cwd:e.dir,title:'test',startedAt:1,replay:[],backendId:'ash'});
  await restored._ensureBridge();
  const events=Array.from(restored.replay,data=>JSON.parse(data.split('\n').find(line=>line.startsWith('data: ')).slice(6)));
  const cancelled=events.filter(event=>event.meta.name==='subagent:done');
  assert.deepEqual(cancelled.map(event=>event.payload),[{subagentId:'review',cancelled:true,degraded:null}]);
  const parentStop=events.findIndex(event=>event.meta.name==='agent:cancelled');
  assert(parentStop>=0&&parentStop<events.indexOf(cancelled[0]));
});
test('cold restore cancels interrupted children and expires only historical continuation handles',async t=>{
  const f=await restore(t,{subagentFrames:
    frame(13,'agent:tool-started',{toolCallId:'launch',name:'research',rawInput:{task:'Background review'}})+
    frame(14,'subagent:started',{toolCallId:'launch',subagentId:'active',task:'Background review'})+
    frame(15,'agent:tool-completed',{toolCallId:'launch',exitCode:0})+
    frame(16,'subagent:started',{subagentId:'previous',task:'Finished review'})+
    frame(17,'subagent:done',{subagentId:'previous',degraded:'budget',resumable:true})+
    frame(18,'agent:tool-started',{toolCallId:'queued',name:'subagent_resume',rawInput:{task:'Follow up'}})+
    frame(19,'agent:tool-started',{toolCallId:'generic',name:'read_file'})+
    frame(20,'agent:tool-started',{toolCallId:'rejected',name:'review'})+
    frame(21,'agent:tool-completed',{toolCallId:'rejected',exitCode:1})+
    frame(22,'subagent:swarm-started',{swarmId:'running-swarm',total:4})+
    frame(23,'subagent:swarm-progress',{swarmId:'running-swarm',done:1,failed:1})+
    frame(24,'subagent:swarm-started',{swarmId:'finished-swarm',total:1})+
    frame(25,'subagent:swarm-done',{swarmId:'finished-swarm',done:1,failed:0})});
  const events=Array.from(f.s.replay,data=>JSON.parse(data.split('\n').find(line=>line.startsWith('data: ')).slice(6)));
  assert.deepEqual(events.filter(event=>event.meta.name==='subagent:done').map(event=>event.payload),[
    {subagentId:'previous',degraded:'budget',resumable:false},
    {subagentId:'active',toolCallId:'launch',task:'Background review',cancelled:true,degraded:null},
    {toolCallId:'queued',task:'Follow up',cancelled:true,degraded:null},
  ]);
  assert.deepEqual(events.filter(event=>event.meta.name==='subagent:swarm-done').map(event=>event.payload),[
    {swarmId:'finished-swarm',done:1,failed:0},
    {swarmId:'running-swarm',done:1,failed:1,cancelled:true},
  ]);
  assert(events.every(event=>event.meta.name!=='agent:cancelled'),'the prior main turn already ended');
});
function assertSavedReplay(file, expected, leaf) {
  assert.equal(fs.readFileSync(file,'utf8'),expected);
  const saved=JSON.parse(fs.readFileSync(file.replace('.replay.jsonl','.replay-state.json'),'utf8'));
  assert.deepEqual(saved,{leaf,bytes:Buffer.byteLength(expected),sha256:createHash('sha256').update(expected).digest('hex')});
}

test('Hub replay projection follows complete frame content across transient changes and branch edits',async()=>{
  const e=env(),id='dabcde';
  const h=e.load('src/hub.ts','export const projectionAudit={persistReplayFile,_replayOwners};').projectionAudit;
  const file=path.join(e.dir,'hub-sessions',id+'.replay.jsonl');
  let leaf='leaf-a';
  const owner={kind:'agent',backendId:'ash',store:{getActiveLeaf:()=>leaf}};
  h._replayOwners.set(id,owner);
  const query=frame(1,'agent:query',{query:'中文 🙂'}), tagged=frame(1,'agent:query',{query:'中文 🙂',entryId:'aaaa2222'});
  const reply=frame(2,'agent:response-segment',{text:'A'}), edited=frame(2,'agent:response-segment',{text:'B'});
  assert.equal(reply.length,edited.length);
  const temporary=frame(3,'shell:pty-data',{raw:'transient'}), another=frame(4,'ui:info',{message:'transient'});
  const marker=frame(5,'hub:branch-switched',{entryId:'aaaa2222'}), done=frame(6,'agent:processing-done',{});
  let frames=[query,temporary,reply];
  const save=async(...expected)=>{await h.persistReplayFile(id,frames);assertSavedReplay(file,expected.join(''),leaf);};
  await save(query,reply);
  frames.push(done);await save(query,reply,done);
  frames[0]=tagged;frames[2]=edited;await save(tagged,edited,done);
  frames.splice(1,1);frames.unshift(another);await save(tagged,edited,done);
  leaf='leaf-b';frames=[marker,temporary,tagged,edited,done];await save(marker,tagged,edited,done);
  leaf='leaf-c';frames.splice(0,frames.length,another,done);await save(done);
});

test('failed checkpoint leaves the prior commit, and Hub retry saves the latest filtered snapshot',async t=>{
  let fail=false, failures=0;
  const real=require('node:fs');
  const e=env({modules:{'node:fs':{...real,promises:{...real.promises,async writeFile(file,...args){
    if(fail&&String(file).endsWith('.replay-state.json.tmp')){fail=false;failures++;throw Error('mock checkpoint write failure');}
    return real.promises.writeFile(file,...args);
  }}}}});
  const h=e.load('src/hub.ts','export const retryAudit={createSession,persistReplayFile,_flushBuf,_writeLocks,shutdownHub};').retryAudit;
  const sessions=new Map(),s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  t.after(()=>h.shutdownHub(undefined,sessions));
  const file=path.join(e.dir,'hub-sessions',s.id+'.replay.jsonl'),state=file.replace('.replay.jsonl','.replay-state.json');
  const leaf=s.store.getActiveLeaf();
  const a=frame(1,'agent:query',{query:'first'}),b=frame(2,'agent:response-segment',{text:'before retry'});
  s.replay=[a];await h.persistReplayFile(s.id,s.replay);assertSavedReplay(file,a,leaf);
  const committed=fs.readFileSync(state,'utf8');
  fail=true;s.replay.push(b);await h.persistReplayFile(s.id,s.replay);
  assert.equal(failures,1);assert.equal(fs.readFileSync(state,'utf8'),committed);
  assert.equal(fs.readFileSync(file,'utf8'),a+b,'fixture did not reach the uncommitted append boundary');
  const replacement=frame(2,'agent:response-segment',{text:'after retry'}),done=frame(3,'agent:processing-done',{});
  s.replay[1]=replacement;s.replay.push(frame(4,'ui:info',{message:'not saved'}),done);
  h._flushBuf(s.id);const retried=h._writeLocks.get(s.id);assert(retried,'Hub did not schedule a retry');await retried;
  assertSavedReplay(file,a+replacement+done,leaf);
});

test('deletion waits for a coalesced replay write and never resurrects history',async t=>{
  let release,entered,block=false;const ready=new Promise(r=>entered=r),gate=new Promise(r=>release=r),real=require('node:fs');
  const e=env({modules:{'node:fs':{...real,promises:{...real.promises,writeFile:async(file,...args)=>{
    if(block&&String(file).endsWith('.replay.jsonl.tmp')){entered();await gate}return real.promises.writeFile(file,...args)
  }}}}});
  const h=e.load('src/hub.ts','export const review={createSession,persistReplayFile,closeSession,shutdownHub};').review,sessions=new Map();
  const s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);t.after(()=>h.shutdownHub(undefined,sessions));
  block=true;s.replay=[frame(1,'agent:query',{query:'one'})];const first=h.persistReplayFile(s.id,s.replay);await ready;
  s.replay.push(frame(2,'agent:response-segment',{text:'two'}));const second=h.persistReplayFile(s.id,s.replay);
  s.replay.push(frame(3,'agent:processing-done',{}));const third=h.persistReplayFile(s.id,s.replay);
  const {Res}=require('./harness.cjs'),response=new Res(),deleting=h.closeSession(response,sessions,s.id);
  await new Promise(r=>setImmediate(r));assert.equal(response.writableEnded,false);
  release();await Promise.all([first,second,third,deleting]);assert.equal(response.statusCode,200);
  const names=fs.readdirSync(path.join(e.dir,'hub-sessions')).filter(n=>n.startsWith(s.id)&&!n.endsWith('.deleted'));
  assert.deepEqual(names,[]);assert(!sessions.has(s.id));
});
