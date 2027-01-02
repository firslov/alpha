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

test('journal restore never decodes a whole file and repairs only a torn final record',async()=>{
  let file,failAfter=Infinity;
  const io={...fs,readFileSync(name,...args){
    if(name===file)throw Error('whole-journal read');
    return fs.readFileSync(name,...args);
  },readSync(fd,buf,offset,length,pos){
    // Split even the UTF-8 bytes of one code point across reads.
    if(failAfter--===0)throw Error('read interrupted');
    return fs.readSync(fd,buf,offset,Math.min(3,length),pos);
  }};
  const e=env({modules:{'node:fs':io}}),Store=e.load('src/history/session-store.ts').SessionStore;
  file=path.join(e.dir,'journal.jsonl');
  const s=new Store(file,{create:{sessionId:'abc123',cwd:e.dir}});
  const [first]=await s.appendMessages([{role:'user',content:'中文😀'}]);
  fs.appendFileSync(file,'malformed middle\n');
  await s.appendMessages([{role:'assistant',content:'第二条'}]);
  const leaf=JSON.stringify({type:'leaf',leafId:first});
  fs.appendFileSync(file,leaf);
  const before=fs.readFileSync(file);
  failAfter=Math.floor(before.length/3)-1;
  assert.throws(()=>new Store(file),/read interrupted/);
  assert.deepEqual(fs.readFileSync(file),before);
  failAfter=Infinity;
  assert.equal(new Store(file,{readOnly:true}).getActiveLeaf(),first);
  assert.deepEqual(fs.readFileSync(file),before);
  const restored=new Store(file);
  assert.equal(restored.buildMessages()[0].content,'中文😀');
  assert.equal(restored.buildMessages().length,1);
  const good=Buffer.concat([before,Buffer.from('\n')]);
  assert.deepEqual(fs.readFileSync(file),good);
  for(const suffix of [Buffer.from([123,34,240,159]),Buffer.from('{bad\n')]){
    fs.appendFileSync(file,suffix);
    assert.equal(new Store(file,{readOnly:true}).getActiveLeaf(),first);
    assert.deepEqual(fs.readFileSync(file),Buffer.concat([good,suffix]));
    assert.equal(new Store(file).getActiveLeaf(),first);
    assert.deepEqual(fs.readFileSync(file),good);
  }
});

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

for(const fork of [true,false]) test(fork ? 'a missing checkpoint cannot bind a prior branch to the new leaf on cold restore' : 'a missing checkpoint cannot bind an old replay after linear growth',async t=>{
  const {e,restored:s,file,saved}=await prepareTaggedRestore(t,o=>new Bridge(o));
  const Store=e.load('src/history/session-store.ts').SessionStore;
  const tree=new Store(file.replace('.replay.jsonl','.jsonl'));
  if(fork)tree.setActiveLeaf(tree.getRootId());
  const [leaf]=await tree.appendMessages([{role:'user',content:'active fork'}]);
  await tree.seal();
  fs.unlinkSync(file.replace('.replay.jsonl','.replay-state.json'));
  await s._ensureBridge();
  const replay=s.replay.join('');
  assert.match(replay,/active fork/);
  if(fork)assert.doesNotMatch(replay,/saved question|saved answer/);
  else assert.match(replay,/saved answer/);
  assertSavedReplay(file,replay,leaf);
  const backup=fs.readdirSync(path.dirname(file)).find(name=>name.startsWith(path.basename(file)+'.recovery-'));
  assert.equal(fs.readFileSync(path.join(path.dirname(file),backup),'utf8'),saved);
});

test('legacy untagged text cannot prove a repeated last turn is present',async t=>{
  const {e,restored:s,file}=await prepareTaggedRestore(t,o=>new Bridge(o));
  const Store=e.load('src/history/session-store.ts').SessionStore;
  const tree=new Store(file.replace('.replay.jsonl','.jsonl'));
  await tree.appendMessages([{role:'user',content:'saved question'}]);await tree.seal();
  fs.unlinkSync(file.replace('.replay.jsonl','.replay-state.json'));
  fs.writeFileSync(file,frame(10,'agent:query',{query:'saved question'})+frame(11,'agent:response-segment',{text:'saved answer'}));
  await s._ensureBridge();
  assert.equal(s.replay.filter(f=>f.includes('"name":"agent:query"')).length,2);
});

test('a missing checkpoint preserves mixed legacy shell evidence before replacing stale prose',async t=>{
  const e=env(),h=e.hub(),sessions=new Map(),id='abc123';
  t.after(()=>h.shutdownHub(undefined,sessions));
  const s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir,{id,cwd:e.dir,title:'legacy',startedAt:1,replay:[],backendId:'ash'});
  const file=path.join(e.dir,'hub-sessions',id+'.replay.jsonl');
  fs.mkdirSync(path.dirname(file),{recursive:true});
  const Store=e.load('src/history/session-store.ts').SessionStore;
  const tree=new Store(file.replace('.replay.jsonl','.jsonl'),{create:{sessionId:id,cwd:e.dir}});
  tree.setActiveLeaf(tree.getRootId());await tree.seal();
  const mixed=frame(10,'shell:command-done',{stdout:'saved command'})+frame(11,'agent:response-segment',{text:'obsolete'});
  fs.writeFileSync(file,mixed);await s._ensureBridge();
  assert.doesNotMatch(s.replay.join(''),/obsolete/);
  const backup=fs.readdirSync(path.dirname(file)).find(name=>name.startsWith(path.basename(file)+'.recovery-'));
  assert(backup,'mixed shell replay was overwritten without a backup');
  assert.equal(fs.readFileSync(path.join(path.dirname(file),backup),'utf8'),mixed);
});

test('restart ignores complete but uncommitted appended events',async t=>{
  const f=await restore(t,{tail:frame(13,'agent:response-segment',{text:'UNCOMMITTED'})});
  assert(!f.s.replay.join('').includes('UNCOMMITTED'));
  assert(f.s.replay.join('').includes('saved answer'));
  assert(!fs.readFileSync(f.file,'utf8').includes('UNCOMMITTED'));
});
test('uncommitted tails cannot advance the frame counter',async t=>{
  const f=await restore(t,{tail:frame(9007199254740992,'agent:response-segment',{text:'discarded'})});
  assert(Number.isSafeInteger(f.s.lastFrameSeq));
  assert(!f.s.replay.some(row=>row.includes('discarded')));
});

for(const [kind,backendId,leaf] of [['external','external',null],['agent','acp','old-root'],['legacy','legacy',undefined]])
 test(`${backendId} restore verifies its replay without replacing it from a native tree`,async t=>{
  const e=env(),h=e.hub(),sessions=new Map(),id='abc123';
  t.after(()=>h.shutdownHub(undefined,sessions));
  const file=path.join(e.dir,'hub-sessions',id+'.replay.jsonl'),state=file.replace('.replay.jsonl','.replay-state.json');
  const {ReplayWriter}=e.load('src/history/replay-writer.ts');
  let fail=false;
  const writer=new ReplayWriter(file,state,{...fs.promises,rename(from,to){
    if(fail&&to===state&&fs.readFileSync(file,'utf8')===replacement)throw Error('checkpoint failure');
    return fs.promises.rename(from,to);
  }},undefined,false);
  const saved=frame(10,'agent:query',{query:'saved'}), replacement=frame(99,'agent:query',{query:'uncommitted'});
  if(leaf===undefined){fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,saved);}
  else await writer.save([saved],leaf);
  fail=true;
  await assert.rejects(writer.save([replacement],leaf??null),/checkpoint failure/);
  const s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir,{id,kind,backendId,cwd:e.dir,title:'fixture',startedAt:1,replay:[]});
  const titleSeq=s.lastFrameSeq; // session creation already emitted its title
  assert(titleSeq>0&&titleSeq<10);
  await assert.rejects(s._ensureBridge(),/checkpoint does not match/);
  assert.equal(s.replay.length,0);assert.equal(s.lastFrameSeq,titleSeq);assert(!s.bridge);
  assert.equal(fs.readFileSync(file,'utf8'),replacement);
  fs.writeFileSync(file,saved+replacement);
  await s._ensureBridge();
  assert.equal(s.replay.join(''),saved);assert.equal(s.lastFrameSeq,10);
});

test('a failed checkpoint read never publishes unchecked frames, even on retry',async t=>{
  const {e,restored:s,file,saved}=await prepareTaggedRestore(t,o=>new Bridge(o));
  fs.appendFileSync(file,frame(13,'agent:response-segment',{text:'uncommitted'}));
  const state=file.replace('.replay.jsonl','.replay-state.json');
  fs.renameSync(state,state+'.saved');fs.mkdirSync(state);
  await assert.rejects(s._ensureBridge(),{code:'EISDIR'});
  assert.equal(s.replay.length,0);
  fs.rmdirSync(state);fs.renameSync(state+'.saved',state);
  await s._ensureBridge();assert.equal(s.replay.join(''),saved);
});

test('cold archive uses the current branch even if the old replay hash is valid',async()=>{
  const e=env(),{read}=e.load('src/hub.ts','export const read=readArchivedMessages;');
  const Store=e.load('src/history/session-store.ts').SessionStore;
  const base=path.join(e.dir,'hub-sessions','abc123');
  const s=new Store(base+'.jsonl',{create:{sessionId:'abc123',cwd:e.dir}});
  const [leaf]=await s.appendMessages([{role:'user',content:'old branch'}]);
  const old=frame(2,'agent:query',{query:'old branch'});
  fs.writeFileSync(base+'.replay.jsonl',old);
  fs.writeFileSync(base+'.replay-state.json',JSON.stringify({leaf,bytes:Buffer.byteLength(old),sha256:createHash('sha256').update(old).digest('hex')}));
  assert.equal((await read('abc123'))[0].text,'old branch');
  s.setActiveLeaf(s.getRootId());assert.equal((await read('abc123')).length,0);
  await s.appendMessages([{role:'user',content:'current branch'}]);
  assert.equal((await read('abc123'))[0].text,'current branch');
  const state=base+'.replay-state.json', damaged=JSON.parse(fs.readFileSync(state,'utf8'));
  delete damaged.leaf;fs.writeFileSync(state,JSON.stringify(damaged));
  assert.equal((await read('abc123'))[0].text,'current branch');
  damaged.leaf=null;fs.writeFileSync(state,JSON.stringify(damaged));
  fs.writeFileSync(base+'.meta.json',JSON.stringify({kind:'agent',backendId:'ash'}));
  assert.equal((await read('abc123'))[0].text,'current branch');
  fs.unlinkSync(state);
  assert.equal((await read('abc123'))[0].text,'current branch','a missing checkpoint must not revive a stale branch');
  fs.writeFileSync(base+'.meta.json',JSON.stringify({backendId:'ash'}));
  assert.equal((await read('abc123'))[0].text,'current branch','native backend without kind must still respect the active branch');
  fs.writeFileSync(state,JSON.stringify(damaged));
  fs.writeFileSync(base+'.meta.json',JSON.stringify({kind:'agent',backendId:'acp'}));
  assert.equal((await read('abc123'))[0].text,'old branch');
  for (const invalid of [{...damaged,leaf:undefined},{...damaged,sha256:'0'.repeat(64)}]) {
    fs.writeFileSync(state,JSON.stringify(invalid));
    await assert.rejects(read('abc123'),/Invalid archived replay/);
  }
  fs.unlinkSync(state);fs.unlinkSync(base+'.replay.jsonl');
  assert.equal((await read('abc123')).length,0,'an external archive must not display an unrelated native tree');
});

test('compacted archive preserves only the interrupted suffix of a matching user turn',async()=>{
  const e=env(),{read}=e.load('src/hub.ts','export const read=readArchivedMessages;');
  const Store=e.load('src/history/session-store.ts').SessionStore;
  const base=path.join(e.dir,'hub-sessions','abc123');
  const s=new Store(base+'.jsonl',{create:{sessionId:'abc123',cwd:e.dir}});
  const [,keep]=await s.appendMessages([{role:'user',content:'first'},{role:'user',content:'second'}]);
  await s.appendCompaction(keep,100);
  const [entryId]=await s.appendMessages([{role:'user',content:'later'},{role:'assistant',content:'prefix'},{role:'user',content:'last'}]);
  const {ReplayWriter}=e.load('src/history/replay-writer.ts');
  const writer=new ReplayWriter(base+'.replay.jsonl',base+'.replay-state.json');
  for(const [answer,suffix] of [['prefix and more',[' and more']],['prefix',[]],['other',[]]]){
    await writer.save([frame(1,'hub:compaction-marker',{}),frame(2,'agent:query',{entryId,query:'later'}),
      frame(3,'agent:response-segment',{text:answer}),frame(4,'agent:cancelled',{}),frame(5,'agent:query',{query:'last'})],s.getActiveLeaf());
    assert.deepEqual(Array.from(await read('abc123'),m=>m.text),['first','second','later','prefix',...suffix,'last']);
  }
});

test('failed open with a damaged header preserves every original byte',()=>{
  const e=env(),Store=e.load('src/history/session-store.ts').SessionStore,file=path.join(e.dir,'broken.jsonl');
  for(const text of ['{"type":"session","id":','{"type":"leaf","leafId":"missing"}']){
    fs.writeFileSync(file,text);assert.throws(()=>new Store(file),/lacks a session header/);
    assert.equal(fs.readFileSync(file,'utf8'),text);
  }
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
test('incremental reconnect keeps numbered messages on both sides of an unnumbered legacy frame',async t=>{
  const {req,Res}=require('./harness.cjs');
  const tail=frame(13,'agent:usage',{}).replace(/^id: 13\n/,'')+frame(18,'agent:usage',{})+frame(15,'agent:usage',{});
  const {h,s}=await restore(t,{legacy:true,tail});
  const since=async cursor=>{
    const res=new Res();
    await h.openSseMulti(req(),res,new Map([[s.id,s]]),`${s.id}:0:${cursor}`,'');
    res.emit('close');
    return res.body.split('\n\n').filter(f=>f.includes('data: ') && !f.includes('agent:request-status')).map(f=>f.split('\n')[0]);
  };
  assert.deepEqual(await since(10),['id: 11','id: 12','id: 18','id: 15']);
  assert.deepEqual(await since(15),['id: 18']);
  assert.equal(s.lastFrameSeq,18);
});
test('a legacy ID without safe successors cannot poison full or incremental replay',async t=>{
  const {req,Res}=require('./harness.cjs');
  const tail=frame(Number.MAX_SAFE_INTEGER,'agent:usage',{marker:'legacy'})+frame(15,'agent:usage',{})
    +frame(20.5,'agent:usage',{marker:'fraction'})+frame(1e21,'agent:usage',{marker:'exponent'});
  const {h,s}=await restore(t,{legacy:true,tail});
  assert.equal(s.lastFrameSeq,15,'only complete decimal integer IDs advance the counter');
  const ids=[];
  for(const marker of ['first','second']) {
    h.routeEvent(s,{name:'agent:tool-completed',payload:{toolCallId:marker,marker,success:true}});
    ids.push(s.lastFrameSeq);
  }
  assert(ids[0]>15 && ids[1]>ids[0] && ids.every(Number.isSafeInteger),`new IDs ${ids}`);
  for(const sub of ['all','0:15']) {
    const res=new Res();await h.openSseMulti(req(),res,new Map([[s.id,s]]),`${s.id}:${sub}`,'');res.emit('close');
    assert(!res.body.includes(`id: ${Number.MAX_SAFE_INTEGER}\n`));
    assert.equal(res.body.includes('"marker":"legacy"'),sub==='all');
    assert.doesNotMatch(res.body,/^id: (?:20\.5|1e\+21)$/m);
    for(const marker of ['fraction','exponent'])assert.equal(res.body.includes(`"marker":"${marker}"`),sub==='all');
    for(const id of ids)assert.equal(res.body.split(`id: ${id}\n`).length,2);
  }
});

test('invalid global and per-session counters cannot eclipse a valid saved high-water mark',async t=>{
  const e=env(),sessions=new Map(),dir=path.join(e.dir,'hub-sessions');
  const h=e.load('src/hub.ts','export const audit={restoreSessions,shutdownHub,nextFrameId};').audit;
  t.after(()=>h.shutdownHub(undefined,sessions));fs.mkdirSync(dir,{recursive:true});
  fs.writeFileSync(path.join(dir,'.frame-seq'),String(Number.MAX_SAFE_INTEGER));
  for(const [id,lastFrameSeq] of [['cafe01',75],['cafe02',Number.MAX_SAFE_INTEGER-1],['cafe03','9007199254740992']])
    fs.writeFileSync(path.join(dir,id+'.meta.json'),JSON.stringify({id,title:id,cwd:e.dir,kind:'agent',startedAt:1,lastFrameSeq}));
  await h.restoreSessions(sessions,{makeBridge:o=>new Bridge(o)});
  assert.equal(sessions.size,3);
  const first=h.nextFrameId();assert(first>75 && first<100,`restored next ID ${first}`);
  for(const s of sessions.values())assert(Number.isSafeInteger(s.lastFrameSeq) && s.lastFrameSeq<first);
});

test('a truncated legacy error cannot suppress the recovery of a dangling reply',async t=>{
  const tail=frame(13,'agent:processing-start',{})+frame(14,'agent:error',{}).slice(0,-3);
  const {s}=await restore(t,{legacy:true,tail});
  assert.match(s.replay.at(-1),/"name":"agent:cancelled"/);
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

test('unexpected bridge close retries a transient final write and releases the detached replay',async t=>{
  let fail=true;
  const e=env({modules:{'node:fs':{...fs,promises:{...fs.promises,async rename(from,to){
    if(fail && String(to).endsWith('.replay-state.json')) { fail=false; throw Error('storage busy'); }
    return fs.promises.rename(from,to);
  }}}}});
  const h=e.load('src/hub.ts','export const review={createSession,routeEvent,_writeLocks,_writeBufs,_replayOwners,_replayWriters,shutdownHub};').review;
  const sessions=new Map(),s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  t.after(()=>h.shutdownHub(undefined,sessions));
  h.routeEvent(s,{name:'agent:query',payload:{query:'last input'}});
  const saved=s.replay.join('');
  s.bridge.close();await h._writeLocks.get(s.id);
  assert(!sessions.has(s.id) && !fail && s._closed);
  const retry=e.timers.get(h._writeBufs.get(s.id)?.timer);
  assert(retry,'detached replay must retry before shutdown');
  retry.fn();await h._writeLocks.get(s.id);
  assertSavedReplay(path.join(e.dir,'hub-sessions',s.id+'.replay.jsonl'),saved,s.store.getActiveLeaf());
  for(const map of [h._writeLocks,h._writeBufs,h._replayOwners,h._replayWriters])assert(!map.has(s.id));
});

test('shutdown takes over detached replay retries before asking about storage failure',async()=>{
  const e=env({modules:{'node:fs':{...fs,promises:{...fs.promises,async rename(from,to){
    if(String(to).endsWith('.replay-state.json'))throw Error('storage busy');
    return fs.promises.rename(from,to);
  }}}}});
  const h=e.load('src/hub.ts','export const review={createSession,routeEvent,_writeLocks,_writeBufs,shutdownHub};').review;
  const sessions=new Map(),s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  h.routeEvent(s,{name:'agent:query',payload:{query:'last input'}});
  s.bridge.close();await h._writeLocks.get(s.id);
  let timer;
  const failures=await h.shutdownHub(undefined,sessions,undefined,async()=>{timer=h._writeBufs.get(s.id).timer;return false;});
  assert(failures.some(error=>/UNSAVED replay/.test(error.message)));
  assert.equal(timer,null,'retry timer raced the shutdown confirmation');
});

test('a failed coalesced checkpoint reports once and retries the latest projection',async t=>{
  let commits=0;
  const e=env({modules:{'node:fs':{...fs,promises:{...fs.promises,async rename(from,to){
    if(String(to).endsWith('.replay-state.json') && ++commits===2) throw Error('mock commit failure');
    return fs.promises.rename(from,to);
  }}}}});
  const h=e.load('src/hub.ts','export const review={createSession,persistReplayFile,_flushBuf,_writeLocks,shutdownHub};').review;
  const sessions=new Map(),s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  t.after(()=>h.shutdownHub(undefined,sessions));
  const frames=[frame(1,'agent:query',{query:'one'}),frame(2,'agent:response-segment',{text:'two'}),frame(3,'agent:processing-done',{})];
  s.replay=[];
  await Promise.all(frames.map(value=>{s.replay.push(value);return h.persistReplayFile(s.id,s.replay);}));
  assert.equal(commits,2);
  assert.equal(s.replay.filter(line=>line.includes('History could not be saved')).length,1);
  h._flushBuf(s.id);await h._writeLocks.get(s.id);
  assert.equal(commits,3);
  assertSavedReplay(path.join(e.dir,'hub-sessions',s.id+'.replay.jsonl'),frames.join(''),s.store.getActiveLeaf());
});

for (const persistent of [false,true]) test(`archive verifies its closing replay after a ${persistent?'persistent':'temporary'} checkpoint failure`,async t=>{
  const {req,Res}=require('./harness.cjs');
  let closing=false, failures=0;
  const e=env({modules:{'node:fs':{...fs,promises:{...fs.promises,async rename(from,to){
    if(closing && String(to).endsWith('.replay-state.json') && (persistent || !failures)) {
      failures++; throw Error('closing checkpoint unavailable');
    }
    return fs.promises.rename(from,to);
  }}}}});
  const h=e.hub(),sessions=new Map(),opts={makeBridge:o=>new Bridge(o)};
  const s=await h.createSession(sessions,opts,e.dir),id=s.id;
  t.after(()=>h.shutdownHub(undefined,sessions));
  const seal=s.store.seal.bind(s.store);
  s.store.seal=async()=>{
    closing=true;h.routeEvent(s,{name:'agent:error',payload:{message:'late terminal frame'}});await seal();
  };
  const archive=()=>h.archiveSession(req({id}),new Res(),sessions);
  if(persistent){
    await assert.rejects(archive(),/history could not be saved/i);
    assert(!sessions.has(id)); assert((await h.loadArchivedSessions()).has(id));
    const blocked=new Res(); await h.unarchiveSession(req({id}),blocked,sessions,opts);
    assert.equal(blocked.statusCode,500);assert(!sessions.has(id));
    closing=false;
  }
  await archive();assert(failures>0);
  const file=path.join(e.dir,'hub-sessions',id+'.replay.jsonl');
  assert.match(s.replay.join(''),/late terminal frame/);
  assertSavedReplay(file,s.replay.join(''),s.store.getActiveLeaf());
  const restored=new Res();await h.unarchiveSession(req({id}),restored,sessions,opts);
  assert.equal(restored.statusCode,200);assert(sessions.has(id));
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
