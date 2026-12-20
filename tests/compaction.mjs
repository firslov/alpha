import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { SessionStore } from '../dist/history/session-store.js';
import { createCapture } from '../dist/history/capture.js';
import { createCompactionStrategy, safeCutPoints } from '../dist/history/compaction-strategy.js';
import { estimateContextTokens, emptyMemory, parseMemory, renderMemory, SUMMARY_LIMITS, summaryInput, textPage, validateCheckpointMemory } from '../dist/history/context-memory.js';
import { createHistoryReader, historyTool } from '../dist/history/history-reader.js';
import { generateSummary } from '../dist/history/summary-client.js';
import { previewToolResults } from '../dist/history/tool-result-preview.js';
import { fallbackMemory } from '../dist/history/context-memory.js';
import { ReadProgress } from '../dist/read-progress.js';

test('duplicate read images are wire-only and return after a cut or explicit recall', () => {
  const pair = (id, name='read_file', data='AAAA') => [
    {role:'assistant',tool_calls:[{id,function:{name}}]},
    {role:'tool',tool_call_id:id,content:[{type:'image_url',image_url:{url:`data:image/png;base64,${data}`}}]},
  ];
  const history = [...pair('a'),...pair('b'),...pair('c','conversation_history'),...pair('d','read_file','BBBB'),{role:'user',content:'again'},...pair('e')];
  const view = previewToolResults(history);
  assert.equal(view[3].content[0].type,'text');
  for (const i of [1,5,7,10]) assert.equal(view[i].content[0].type,'image_url');
  assert.equal(previewToolResults(history.slice(2))[1].content[0].type,'image_url');
  assert.equal(history[3].content[0].type,'image_url');
  assert.equal(previewToolResults(history.slice(0,4))[3].content[0].type,'image_url', 'the last read survives even when the first copy becomes a reference');
  const multi = pair('multi');
  multi[1].content.push(pair('different','read_file','BBBB')[1].content[0]);
  assert.equal(previewToolResults([...pair('first'),...multi])[3],multi[1]);
  const entries = [{id:'11111111',message:{role:'assistant',content:'pending review'}},{id:'22222222',message:history[1]},
    ...Array.from({length:10},(_,i)=>({id:`3333333${i}`,message:{role:'tool',content:'log'}}))];
  const memory = fallbackMemory(entries);
  assert.match(memory.history[0].text,/pending review/);
  assert.match(memory.history[1].text,/22222222/);
  assert(validateCheckpointMemory({version:1,mode:'fallback',memory},new Set(entries.map(e=>e.id))));
});

test('last available fallback slot keeps the newest update within each category', () => {
  const previous = emptyMemory();
  for (let i=0;i<23;i++) previous.state[i<12?'goal':'open'].push({text:`task ${i}`,sourceIds:['11111111']});
  const ids = new Set(['11111111','22222220','22222221']);
  for (const kind of ['assistant','tool','image']) {
    const entries = ['pending','completed'].map((text,i)=>({id:`2222222${i}`,message:kind==='image'
      ? {role:'tool',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}
      : {role:kind,content:text}}));
    const memory = fallbackMemory(entries,previous);
    assert.deepEqual(memory.history.map(item=>item.sourceIds),[['22222221']]);
    assert(validateCheckpointMemory({version:1,mode:'fallback',memory},ids));
  }
});

test('successive tool-only fallbacks keep latest progress, visual evidence and fresh logs within bounds', () => {
  const source = [
    {id:'11111111',message:{role:'assistant',content:'pending review'}},
    {id:'22222222',message:{role:'tool',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}},
  ];
  let memory = fallbackMemory(source);
  for (let round=0; round<5; round++) {
    const delta = Array.from({length:8},(_,i)=>({id:`444444${round}${i}`,message:{role:'tool',content:`log ${round}-${i}`}}));
    source.push(...delta);
    memory = fallbackMemory(delta,memory);
    const ids = memory.history.flatMap(item=>item.sourceIds);
    for (const id of ['11111111','22222222',delta.at(-1).id]) assert(ids.includes(id),id);
    assert(validateCheckpointMemory({version:1,mode:'fallback',memory},new Set(source.map(e=>e.id))));
  }
});

test('fallback retains the caption and uses the recoverable image index, not the part offset', () => {
  const content = [{type:'text',text:'frame 12'}, {type:'image_url',image_url:{url:'https://example.org/a'}},
    {type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}];
  const note = () => fallbackMemory([{id:'12345678',message:{role:'tool',content}}]).history[0].text;
  assert.match(note(), /imageIndex=1.*frame 12/);
  content.pop();
  assert.doesNotMatch(note(), /imageIndex=/);
  const original = {id:'11111111',message:{role:'tool',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}};
  const external = ['22222222','33333333'].map(id=>({id,message:{role:'tool',content}}));
  const updates = ['old','current','latest'].map((text,i)=>({id:`4444444${i}`,message:{role:'assistant',content:text}}));
  for (const result of [fallbackMemory([original,...external,...updates]),fallbackMemory([...external,...updates],fallbackMemory([original]))]) {
    const ids = result.history.flatMap(item=>item.sourceIds);
    assert(ids.includes(original.id));
    assert.deepEqual(ids.filter(id=>id.startsWith('44')),['44444441','44444442']);
  }
});

test('repeated workflow cuts retain new visual evidence instead of pinning stale images', () => {
  let prior=emptyMemory();
  for (let i=1;i<=16;i++) {
    const e={id:String(i).padStart(8,'0'),message:{role:'tool',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}};
    prior=withReceipts(fallbackMemory([e],prior),[],prior);
  }
  assert.deepEqual(prior.history.flatMap(x=>x.sourceIds),['00000015','00000016']);
});

test('new evidence clears a pending repeat warning and sparse repeats do not accumulate', () => {
  const reads = new ReadProgress();
  const read = path => { reads.record('todolist',{},'ok',false); reads.record('ls',{path},'ok',false); };
  for(let i=0;i<7;i++) read('.');
  assert.match(reads.hint,/independent gaps/);
  for(let i=0;i<12;i++) {
    read(`new-${i}`);
    assert.equal(reads.hint,'');
    read('.');
    assert.equal(reads.hint,'');
  }
});

test('interleaved repeated evidence advises without stopping reads', () => {
  const reads = new ReadProgress();
  for(let i=0;i<7;i++) {
    reads.record('todolist',{},'ok',false);
    reads.record('ls',{path:'.'},'unchanged',false);
    if(i<6) reads.sent();
  }
  assert.match(reads.hint,/independent gaps/);
  assert.equal(reads.finish,false);
  reads.sent();
  assert.equal(reads.hint,'');
});
import { estimateMessagesTokens } from 'agent-sh/utils/token-estimate.js';

const deferred = () => { let resolve; const promise = new Promise(r => resolve = r); return { resolve, promise }; };
const history = (count = 10) => Array.from({length:count}, (_,i) => [
  {role:'user',content:i === 0 ? '请实现功能。'+ '背景说明。'.repeat(35)+'验证完成前不要停止；禁止部署服务器 🟡' : `补充要求 ${i}`},
  {role:'assistant',content:`阶段 ${i} 输出\n`+'details '.repeat(1800)},
]).flat();
async function fixture(t, messages = history(), summaryPolicy) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(),'ashub-compact-'));
  t.after(() => fs.rm(dir,{recursive:true,force:true}));
  const file = path.join(dir,'tree.jsonl');
  const store = new SessionStore(file,{create:{sessionId:'fixture',cwd:dir}});
  const bridge = {messages, async snapshot(){return {messages:this.messages}}};
  const capture = createCapture(bridge,()=>store); await capture.flush();
  const warnings = [], projections = [];
  let tail = Promise.resolve();
  const lock = fn => { const pending=tail.then(fn);tail=pending.catch(()=>{});return pending; };
  const strategy = createCompactionStrategy(()=>store,()=>capture,m=>warnings.push(m),async(m,ids)=>projections.push({m,ids}),lock,summaryPolicy);
  const helpers = {getMessages:()=>bridge.messages,replaceMessages:m=>bridge.messages=m,
    estimatePromptTokens:()=>estimateContextTokens(bridge.messages)+800,contextWindow:()=>60000,contextKey:()=> 'fixture-model'};
  let fallthrough=0;
  return {store,bridge,capture,strategy,helpers,warnings,projections,file,
    run:options=>strategy(helpers,options ?? {target:7000},()=>{fallthrough++;return null}),get fallthrough(){return fallthrough}};
}
function goodSummary(input) {
  const data=JSON.parse(input[1].content), id=data.records.at(-1).id;
  return JSON.stringify({state:{goal:[],open:[{text:'移动端验证尚未执行，不能认定已完成',sourceIds:[id]}],next:[],blockers:[]},history:[{text:'已保留原始证据，需核验结果',sourceIds:[id]}]});
}

test('estimator matches the installed kernel for images, metadata and tool arguments',()=>{
  for(const size of [100,1000000]) {
    const messages=[{role:'user',content:[{type:'text',text:'image'},{type:'image_url',image_url:{url:'data:image/png;base64,'+'A'.repeat(size)}}],meta:{private:'x'.repeat(9000)}},
      {role:'assistant',tool_calls:[{id:'1',function:{name:'test',arguments:'{"x":"🟡"}'}}]}];
    assert.equal(estimateContextTokens(messages),estimateMessagesTokens(messages));
  }
});

test('safe boundaries never split interleaved parallel tool batches',()=>{
  const m=[{role:'user',content:'work'}, {role:'assistant',tool_calls:[{id:'a'},{id:'b'}]},
    {role:'tool',tool_call_id:'a'},{role:'user',content:'steer'},{role:'tool',tool_call_id:'b'},
    {role:'assistant',content:'done'},{role:'user',content:'next'}];
  assert.deepEqual(safeCutPoints(m),[1,5,6]);
  assert.deepEqual(safeCutPoints([{role:'user'}, {role:'assistant',tool_calls:[{}]}, {role:'assistant'}]),[1]);
});

const missingCall = (id = 'missing') => ({id,type:'function',function:{name:'fixture',arguments:'{}'}});

test('completed legacy cancellation compacts without restart and preserves raw evidence',async t=>{
  for (const partial of [false,true]) {
    const pending = {role:'assistant',content:partial?'Keep this assistant text':null,
      tool_calls:partial?[missingCall('finished'),missingCall()]:[missingCall()]};
    const f=await fixture(t,[{role:'user',content:'Original user input'},pending,
      ...(partial?[{role:'tool',tool_call_id:'finished',content:'real result'}]:[]),...history()]);
    f.helpers.toolCallsSettled=()=>true;
    assert(await f.run());
    const raw=f.store.getHistoryEntries().map(e=>e.message);
    assert.deepEqual(raw[1],pending);
    if(partial)assert.equal(raw[2].content,'real result');
    assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
  }
});

test('restart and compaction keep reused tool IDs scoped to the assistant batch that produced the result',async t=>{
  const oldCall={role:'assistant',tool_calls:[missingCall('inline_1')]};
  const newCall={role:'assistant',tool_calls:[missingCall('inline_1'),missingCall('inline_2')]};
  const results=[{role:'tool',tool_call_id:'inline_1',content:'result from the new batch only'},
    {role:'user',content:'steer between parallel results'},
    {role:'tool',tool_call_id:'inline_2',content:'real parallel result'}];
  const f=await fixture(t,[{role:'user',content:'Earlier interrupted turn'},oldCall,...history(),
    {role:'user',content:'New turn after restart'},newCall,...results]);
  const restarted=new SessionStore(f.file);
  const projected=restarted.buildMessages();
  assert.equal(projected[1].content,'[interrupted]');
  assert.equal(projected[1].tool_calls,undefined,'a later receipt must not revive a prior unexecuted tool call');
  assert.deepEqual(projected.slice(-4),[newCall,...results],'preserve the complete new batch, including interleaved steer');
  assert.deepEqual(restarted.getHistoryEntries()[1].message,oldCall,'retain raw evidence for the interrupted turn');
  f.helpers.toolCallsSettled=()=>true;
  assert(await f.run(),'same reused IDs must not block live compaction');
  assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
  assert.deepEqual(f.bridge.messages.slice(-4),[newCall,...results]);
});

test('retained partial batch keeps its genuine result and capture mapping',async t=>{
  const pending={role:'assistant',content:'Partial batch',tool_calls:[missingCall('finished'),missingCall()]};
  const f=await fixture(t,[...history(),{role:'user',content:'Latest task'},pending,
    {role:'tool',tool_call_id:'finished',content:'real result'}]);
  f.helpers.toolCallsSettled=()=>true;
  const callIndex=f.bridge.messages.length-2,id=f.capture.getEntryIdAt(callIndex);
  f.bridge.messages[callIndex]={...pending,meta:{treeEntryId:id}};
  assert(await f.run());
  const saved=f.bridge.messages.at(-2);
  assert.deepEqual(saved.tool_calls,[missingCall('finished')]);
  assert.equal(saved.content,'Partial batch');
  assert.equal(f.bridge.messages.at(-1).content,'real result');
  assert.equal(f.capture.getEntryIdAt(f.bridge.messages.length-2),id);
  saved.tool_calls[0].function.arguments='{"changed":true}';
  assert.deepEqual(f.store.getEntry(id).message,pending,'restored nested data cannot change the durable index');
  assert.equal(await f.run(),null,'a nested mutation on a projected message is a genuine mismatch');
});

test('explicit bridge target wins over the kernel default sentinel',async t=>{
  const f=await fixture(t),events=[];f.helpers.diagnostic=e=>events.push(e);
  assert(await f.run({target:0,strategy:{kind:'two-tier-pin',target:8000}}));
  assert.equal(events.at(-1).target,8000);
});

test('active or ambiguous calls are not projected, and repeated automatic skips are quiet',async t=>{
  const f=await fixture(t,[...history(8),{role:'assistant',content:null,tool_calls:[missingCall()]}]);
  let settled=false;
  f.helpers.toolCallsSettled=()=>settled;
  const diagnostics=[];f.helpers.diagnostic=e=>diagnostics.push(e);
  assert.equal(await f.run(),null);
  assert.equal(await f.run(),null);
  assert.equal(diagnostics.length,1);
  assert.equal(await f.run({target:7000,force:true}),null);
  assert.equal(diagnostics.length,2,'manual compact checks again');
  settled=true;
  assert(await f.run(),'a fresh safe boundary can recover the same live messages');
  for(const calls of [[{}],[missingCall(),missingCall()]]) {
    const ambiguous=await fixture(t,[...history(8),{role:'assistant',tool_calls:calls}]);
    ambiguous.helpers.toolCallsSettled=()=>true;
    assert.equal(await ambiguous.run(),null);
  }
});

test('projection cannot mask a different raw call or incorrect capture entry IDs',async t=>{
  for (const change of ['call','ids','nested']) {
    const f=await fixture(t,[{role:'user',content:'Original'},{role:'assistant',tool_calls:[missingCall()]},...history()]);
    f.helpers.toolCallsSettled=()=>true;
    if(change==='ids'){
      const ids=f.bridge.messages.map((_,i)=>f.capture.getEntryIdAt(i));
      [ids[0],ids[1]]=[ids[1],ids[0]];f.capture.resetTo(ids);
    }else if(change==='nested')f.bridge.messages[1].tool_calls[0].meta={changed:true};
    else f.bridge.messages[1].tool_calls[0].function.arguments='{"changed":true}';
    assert.equal(await f.run(),null);
    assert.equal(f.projections.length,0);
    assert.equal(new SessionStore(f.file).getHistoryEntries()[1].message.tool_calls[0].function.arguments,'{}');
  }
});

test('late real result invalidates a projected checkpoint and is kept on retry',async t=>{
  const f=await fixture(t,[...history(),{role:'assistant',tool_calls:[missingCall()]}]);
  f.helpers.toolCallsSettled=()=>true;
  const gate=deferred(),entered=deferred();
  f.helpers.summarize=async input=>{entered.resolve();await gate.promise;return goodSummary(input)};
  const leaf=f.store.getActiveLeaf(),running=f.run();await entered.promise;
  f.bridge.messages.push({role:'tool',tool_call_id:'missing',content:'late actual result'});
  gate.resolve();assert.equal(await running,null);
  assert.equal(f.store.getActiveLeaf(),leaf);assert.equal(f.projections.length,0);
  await f.capture.flush();assert(await f.run());
  assert.equal(f.bridge.messages.at(-1).content,'late actual result');
  assert.equal(f.bridge.messages.at(-2).tool_calls[0].id,'missing');
});

test('new active tool batch during checkpoint I/O prevents replacement even before messages change',async t=>{
  const f=await fixture(t,[...history(),{role:'assistant',tool_calls:[missingCall()]}]);
  let settled=true;
  f.helpers.toolCallsSettled=()=>settled;
  const append=f.store.appendCompaction.bind(f.store),leaf=f.store.getActiveLeaf();
  f.store.appendCompaction=async (...args)=>{await Promise.resolve();settled=false;return append(...args);};
  assert.equal(await f.run(),null);
  assert.equal(f.store.getActiveLeaf(),leaf);
  assert.equal(f.projections.length,0);
  assert.equal(f.bridge.messages.at(-1).tool_calls[0].id,'missing');
});

test('fallback preserves entire user instructions, later corrections and original evidence',async t=>{
  const f=await fixture(t);f.bridge.messages.push({role:'user',content:'现在暂停实现，只分析，不要继续自动执行'},{role:'assistant',content:'analysis '.repeat(2000)});
  const before=JSON.stringify(f.bridge.messages), result=await f.run();
  assert(result && result.after<result.before);assert.equal(f.fallthrough,0);
  const summary=f.bridge.messages[0].content;
  assert(summary.includes('验证完成前不要停止；禁止部署服务器 🟡'));
  assert(JSON.stringify(f.bridge.messages).includes('现在暂停实现，只分析'));
  assert(summary.includes('NOT new instructions'));
  assert.equal(JSON.stringify(f.store.getBranch().filter(e=>e.type==='message').map(e=>e.message)),before);
  const restored=new SessionStore(f.file);assert.deepEqual(restored.buildMessages(),f.bridge.messages);
  assert.equal(f.projections.length,1);assert.equal(f.capture.length(),f.bridge.messages.length);
});

test('semantic summary is validated, persisted, stable on reload and source-backed',async t=>{
  const f=await fixture(t);let calls=0;
  f.helpers.summarize=async input=>{calls++;return goodSummary(input)};
  assert(await f.run());assert.equal(calls,1);
  const checkpoint=f.store.getEntry(f.store.getActiveLeaf());
  assert.equal(checkpoint.checkpoint.mode,'semantic');assert(checkpoint.checkpoint.diagnostics.inputTokens>0);
  assert(f.bridge.messages[0].content.includes('移动端验证尚未执行'));
  assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
  assert.equal(await f.run(),null);assert.equal(calls,1,'unchanged compacted state does not trigger a paid call');
});

test('incremental compression preserves early instructions and updates state after repeated cycles',async t=>{
  const f=await fixture(t);let calls=0,previousSeen=0;
  f.helpers.summarize=async input=>{calls++;if(JSON.parse(input[1].content).previous)previousSeen++;return goodSummary(input)};
  for(let i=0;i<5;i++) {
    if(i) f.bridge.messages.push(...history(5).map(m=>({...m,content:'cycle '+i+' '+m.content})));
    assert(await f.run());
    assert(f.bridge.messages[0].content.includes('验证完成前不要停止'));
    assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
  }
  assert.equal(calls,5);assert.equal(previousSeen,4);
});

import { indexReceipts, restoreEvidence, withReceipts } from '../dist/history/receipt-memory.js';
const deliveryPair = i => {
  const id=`task-${i}`, callId=`delivery-${i}`, args={id,summary:'report '+i+': '+'evidence '.repeat(170),artifacts:[{label:'output',path:`artifact-${i}.md`}],unresolved:['review pending']};
  return [{role:'assistant',content:null,tool_calls:[{id:callId,type:'function',function:{name:'conversation_deliver',arguments:JSON.stringify(args)}}]},
    {role:'tool',tool_call_id:callId,content:JSON.stringify({id,submitted:true})}];
};
test('complete workflow receipts compact locally, remain unverified and restore from their own branch',async t=>{
  const pairs=Array.from({length:28},(_,i)=>deliveryPair(i)).flat();
  const f=await fixture(t,[{role:'user',content:'Verify before accepting'},...pairs,...history(1)]);
  let calls=0;f.helpers.summarize=async input=>{calls++;return goodSummary(input)};
  assert(await f.run({target:9000}));assert.equal(calls,0);
  const checkpoint=f.store.getEntry(f.store.getActiveLeaf()).checkpoint;
  assert.equal(checkpoint.diagnostics.reason,'structured-history');assert.equal(checkpoint.diagnostics.inputTokens,0);
  const notes=checkpoint.memory.history.filter(x=>x.text.startsWith('Workflow history'));
  assert(notes.length>0 && notes.length<=3);assert.match(notes[0].text,/artifact-.*\.md/);assert.match(notes[0].text,/review pending/);
  assert.equal(notes[0].sourceIds.length,2);
  assert.match(createHistoryReader(()=>f.store)({id:notes[0].sourceIds[0]}).text,/conversation_deliver/);
  assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
});
test('a confirmed delivery and exact final echo fold once; edits and structured evidence survive',()=>{
  const pair = deliveryPair(0);
  const call = pair[0].tool_calls[0].function, args = JSON.parse(call.arguments);
  const fold = (summary, echo=summary) => {
    call.arguments=JSON.stringify({...args,summary,finish:true});
    const entries=[...pair,{role:'assistant',content:echo}].map((message,i)=>({id:`1111111${i}`,message}));
    return indexReceipts(entries)(entries);
  };
  const report=JSON.stringify({checks:[{criterion:1,observation:'x'.repeat(365),outcome:'unverified',evidence:'missing'}],roundResult:{outcome:'stalled'}});
  const folded=fold(report);
  assert.deepEqual(folded.residual,[]);
  assert.match(folded.notes[0].text,/unverified/);
  assert(!folded.notes[0].text.includes('truncated'));
  assert.deepEqual(folded.notes[0].sourceIds,['11111110','11111111','11111112']);
  assert.equal(fold('report','corrected').residual[0].message.content,'corrected');
  const oversized=JSON.stringify({checks:[{observation:'a'.repeat(1200)}]});
  assert.equal(fold(oversized).residual.length,3,'a long structured report is not a prose excerpt');
});

test('mixed history summarizes the residual only; an unconfirmed delivery cannot become a checkpoint fact',async t=>{
  const bad=deliveryPair(40);bad[1].content='{"id":"another-task","submitted":true}';
  const f=await fixture(t,[...deliveryPair(1),...bad,...history(8)]);let input;
  f.helpers.summarize=async messages=>{input=JSON.parse(messages[1].content);return goodSummary(messages)};
  assert(await f.run());assert(!JSON.stringify(input).includes('artifact-1.md'));
  assert.match(JSON.stringify(input),/another-task/);
  const cp=f.store.getEntry(f.store.getActiveLeaf()).checkpoint;
  assert(cp.diagnostics.inputTokens<=8192);assert.equal(cp.mode,'semantic');
  assert.match(JSON.stringify(cp.memory),/artifact-1.md/);
});

test('receipt compaction preserves unresolved work across cuts and excludes partial or urgent waits',()=>{
  const rows = Array.from({length:4},(_,i)=>deliveryPair(i)).flat().map((message,i)=>({id:`1111111${i}`,message}));
  const fn = rows[0].message.tool_calls[0].function;
  fn.arguments = JSON.stringify({...JSON.parse(fn.arguments),unresolved:['EARLY-BLOCKER']});
  const {notes}=indexReceipts(rows)(rows);
  assert.match(JSON.stringify(notes),/EARLY-BLOCKER/);
  const prior=withReceipts(emptyMemory(),notes);
  const later=withReceipts(emptyMemory(),notes.slice(-1),prior);
  assert.match(JSON.stringify(later),/EARLY-BLOCKER/);
  const full=emptyMemory();
  for(let i=0;i<24;i++)full.state[i<12?'goal':'open'].push({text:`state ${i}`,sourceIds:['11111111']});
  assert.equal(restoreEvidence(full,later),undefined,'a full semantic result cannot silently discard the withheld receipts');
  assert.match(JSON.stringify(restoreEvidence(emptyMemory(),later)),/EARLY-BLOCKER/);
  fn.arguments=JSON.stringify({...JSON.parse(fn.arguments),unresolved:['a'.repeat(290),'b'.repeat(290),'c'.repeat(290)]});
  assert.equal(indexReceipts(rows)(rows).residual.length,2,'do not truncate a long blocker list into a workflow fact');
  const t={id:'T',revision:1,state:'completed'},d={summary:'ready',artifacts:[],unresolved:[]};
  const wait = (targets,extra={})=>{
    const pair=[{id:'a',message:{role:'assistant',tool_calls:[{id:'q',function:{name:'conversation_wait',arguments:JSON.stringify({targets})}}]}},
      {id:'b',message:{role:'tool',tool_call_id:'q',content:JSON.stringify({reason:'changed',results:[{...t,delivery:d}],statuses:[t],...extra})}}];
    return indexReceipts(pair)(pair).residual.length;
  };
  assert.equal(wait([t]),0);assert.equal(wait([t,{id:'other'}]),2);assert.equal(wait([t],{attention:[{id:'urgent'}]}),2);
});
test('semantic checkpoints keep the recoverable tool image index without sending image bytes to the summary model',async t=>{
  const f=await fixture(t,[{role:'user',content:'inspect'}, {role:'assistant',tool_calls:[{id:'id',function:{name:'read_file'}}]},
    {role:'tool',tool_call_id:'id',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}]}, ...history()]);
  f.helpers.summarize=async messages=>{assert(!JSON.stringify(messages).includes('base64'));return goodSummary(messages)};
  assert(await f.run());const cp=f.store.getEntry(f.store.getActiveLeaf()).checkpoint;
  assert.equal(cp.mode,'semantic');assert.match(JSON.stringify(cp.memory),/imageIndex=0/);
});

test('invalid JSON, invented sources and unavailable summaries use bounded fallback',async t=>{
  for(const bad of ['not json',JSON.stringify({state:{goal:[{text:'done',sourceIds:['invented']}],open:[],next:[],blockers:[]},history:[]}),null]) {
    const f=await fixture(t);f.helpers.summarize=async()=>{if(bad===null)throw Error('offline');return bad};
    assert(await f.run());assert.equal(f.store.getEntry(f.store.getActiveLeaf()).checkpoint.mode,'fallback');
    assert(f.bridge.messages[0].content.includes('验证完成前不要停止'));
  }
});

test('oversized semantic result falls back instead of losing compression savings',async t=>{
  const f=await fixture(t);f.helpers.summarize=async input=>{
    const id=JSON.parse(input[1].content).records[0].id;
    return JSON.stringify({state:{goal:[],open:[],next:[],blockers:[]},history:Array.from({length:8},()=>({text:'x'.repeat(900),sourceIds:[id]}))});
  };
  const result=await f.run();assert(result && result.after<result.before);
});

test('semantic deadline aborts a noncooperative summary and commits only verified fallback',async t=>{
  const f=await fixture(t,history(),{timeoutMs:20}), gate=deferred(), diagnostics=[];
  let child;
  f.helpers.diagnostic=e=>diagnostics.push(e);
  f.helpers.summarize=async (input,_max,signal)=>{child=signal;await gate.promise;return goodSummary(input);};
  let timer;
  try {
    assert(await Promise.race([f.run(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('summary blocked the turn')),400);})]));
    const leaf=f.store.getActiveLeaf();
    assert.equal(child.aborted,true);
    assert.equal(diagnostics.at(-1).reason,'summary-timeout');
    const checkpoint=f.store.getEntry(leaf).checkpoint;
    assert.equal(checkpoint.mode,'fallback');
    assert.equal(checkpoint.diagnostics.reason,'summary-timeout');
    assert.equal(checkpoint.diagnostics.deadlineMs,20);
    assert(checkpoint.diagnostics.inputTokens>0,'the attempted request still counts toward input cost');
    assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
    assert(f.bridge.messages[0].content.includes('验证完成前不要停止'));
    f.bridge.messages.push(...history(6));
    await f.capture.flush();
    const current=f.store.getActiveLeaf();
    assert.equal(await f.run({target:7000,force:true}),null,'manual compaction must not silently use fallback while the helper is still active');
    assert.equal(f.store.getActiveLeaf(),current);
    assert.equal(diagnostics.at(-1).reason,'summary-backoff');
    assert(f.warnings.some(w=>w.includes('no manual checkpoint applied')));
    gate.resolve();await new Promise(resolve=>setImmediate(resolve));assert.equal(f.store.getActiveLeaf(),current);
  } finally {clearTimeout(timer);gate.resolve();}
});

test('semantic failure budget backs off automatic calls only and recovers on manual success or model change',async t=>{
  const f=await fixture(t,history(),{timeoutMs:1000,cooldownMs:60000}), diagnostics=[];
  let calls=0,good=false;
  const add=()=>f.bridge.messages.push(...history(6));
  f.helpers.diagnostic=e=>diagnostics.push(e);
  f.helpers.summarize=async input=>{calls++;return good?goodSummary(input):'not JSON';};
  assert(await f.run());add();assert(await f.run());
  assert.equal(calls,2);assert.equal(diagnostics.at(-1).reason,'summary-invalid');
  add();assert(await f.run());assert.equal(calls,2);
  assert.equal(diagnostics.at(-1).reason,'summary-backoff');
  assert.equal(diagnostics.at(-1).inputTokens,0);
  good=true;add();assert(await f.run({target:7000,force:true}));
  assert.equal(calls,3);assert.equal(diagnostics.at(-1).mode,'semantic');
  good=false;add();assert(await f.run());add();assert(await f.run());assert.equal(calls,5);
  f.helpers.contextKey=()=> 'other fixture model';good=true;add();assert(await f.run());
  assert.equal(calls,6);assert.equal(diagnostics.at(-1).mode,'semantic');
});

test('pending summary is discarded on cancellation without changing history',async t=>{
  const f=await fixture(t), gate=deferred(), entered=deferred(), controller=new AbortController();
  f.helpers.signal=controller.signal;f.helpers.summarize=async input=>{entered.resolve();await gate.promise;return goodSummary(input)};
  const leaf=f.store.getActiveLeaf(), original=JSON.stringify(f.bridge.messages), running=f.run();await entered.promise;
  let timer;
  try {
    controller.abort();
    const result=await Promise.race([running,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('cancel did not release summary')),400);})]);
    assert.equal(result,null);
    assert.equal(f.store.getActiveLeaf(),leaf);assert.equal(JSON.stringify(f.bridge.messages),original);assert.equal(f.projections.length,0);
  } finally {clearTimeout(timer);gate.resolve();}
});

test('a discarded invalid summary does not consume the failure budget',async t=>{
  const f=await fixture(t), entered=deferred(),gate=deferred(), diagnostics=[];
  let calls=0;
  f.helpers.diagnostic=e=>diagnostics.push(e);
  f.helpers.summarize=async input=>{
    calls++;
    if(calls===2){entered.resolve();await gate.promise;}
    return calls<3?'invalid':goodSummary(input);
  };
  assert(await f.run());
  f.bridge.messages.push(...history(6));
  const pending=f.run();await entered.promise;
  f.bridge.messages.push({role:'user',content:'New synthetic requirement'});
  gate.resolve();assert.equal(await pending,null);
  assert.equal(diagnostics.at(-1).outcome,'stale');assert.equal(diagnostics.at(-1).reason,undefined);
  assert(await f.run());assert.equal(calls,3);assert.equal(diagnostics.at(-1).mode,'semantic');
});

test('model switch while capture flush is blocked invalidates the existing request budget before summary', {timeout:5000}, async t=>{
  const f=await fixture(t), entered=deferred(), gate=deferred(), diagnostics=[];
  const flush=f.capture.flush.bind(f.capture);
  let model='original', calls=0;
  f.helpers.contextKey=()=>model;
  f.helpers.summarize=async input=>{calls++;return goodSummary(input)};
  f.helpers.diagnostic=e=>diagnostics.push(e);
  f.capture.flush=async()=>{entered.resolve();await gate.promise;await flush()};
  const leaf=f.store.getActiveLeaf(), revision=f.store.getRevision();
  const {requestBudget}=await import('../dist/history/compaction-strategy.js');
  const budget=requestBudget({messages:f.bridge.messages,contextWindow:60000,maxTokens:8192});
  const pending=f.run({target:7000,force:true,request:{reason:'manual',budget}});
  await entered.promise;
  model='replacement';gate.resolve();
  const result=await pending;
  assert.equal(calls,0,'the old budget must not reach a summary on the replacement model');
  assert.equal(result,null);assert.equal(diagnostics.at(-1).outcome,'stale');
  assert.equal(f.store.getActiveLeaf(),leaf);assert.equal(f.store.getRevision(),revision);
  assert.equal(f.projections.length,0);
});

test('snapshot change, provider switch and rewind ABA invalidate pending checkpoint',async t=>{
  for(const mutation of ['append','provider','rewind']) {
    const f=await fixture(t),gate=deferred(),entered=deferred();
    f.helpers.summarize=async input=>{entered.resolve();await gate.promise;return goodSummary(input)};
    const leaf=f.store.getActiveLeaf(), running=f.run();await entered.promise;
    if(mutation==='append')f.bridge.messages.push({role:'user',content:'changed requirement'});
    if(mutation==='provider')f.helpers.contextKey=()=> 'different';
    if(mutation==='rewind'){f.store.setActiveLeaf(f.store.getRootId());f.store.setActiveLeaf(leaf)}
    gate.resolve();assert.equal(await running,null);assert.equal(f.store.getActiveLeaf(),leaf);assert.equal(f.projections.length,0);
  }
});

test('concurrent compactions produce one checkpoint',async t=>{
  const f=await fixture(t),gate=deferred(),entered=deferred();
  f.helpers.summarize=async input=>{entered.resolve();await gate.promise;return goodSummary(input)};
  const first=f.run();await entered.promise;assert.equal(await f.run(),null);gate.resolve();assert(await first);
  assert.equal(f.store.getBranch().filter(e=>e.type==='compaction').length,1);
});

test('disk failure leaves live messages, leaf and capture unchanged; no kernel fallback',async t=>{
  const f=await fixture(t);const before=JSON.stringify(f.bridge.messages),leaf=f.store.getActiveLeaf(),n=f.capture.length();
  f.store.appendCompaction=async()=>{throw Error('ENOSPC')};assert.equal(await f.run(),null);
  assert.equal(JSON.stringify(f.bridge.messages),before);assert.equal(f.store.getActiveLeaf(),leaf);assert.equal(f.capture.length(),n);assert.equal(f.fallthrough,0);
});

test('uncompactable protected user text does not trigger repeated summary calls',async t=>{
  const f=await fixture(t,Array.from({length:5},()=>[{role:'user',content:'rule '.repeat(10000)},{role:'assistant',content:'ok'}]).flat());
  let calls=0;f.helpers.summarize=async()=>{calls++;throw Error('should not run')};
  assert.equal(await f.run(),null);assert.equal(await f.run(),null);assert.equal(calls,0);assert.equal(f.fallthrough,0);
});

test('rewind removes future memory and history reader cannot cross branch boundaries',async t=>{
  const f=await fixture(t);const oldLeaf=f.store.getActiveLeaf(),source=f.store.getBranch().find(e=>e.type==='message').id;
  await f.run();const compactLeaf=f.store.getActiveLeaf();
  const reader=createHistoryReader(()=>f.store);assert(reader({id:source}).text.includes('验证完成前不要停止'));
  f.store.setActiveLeaf(oldLeaf);assert(!f.store.buildMessages()[0].content.startsWith('[Compacted conversation'));
  f.store.setActiveLeaf(f.store.getRootId());await f.store.appendMessages([{role:'user',content:'new branch'}]);
  assert.throws(()=>reader({id:source}),/active branch/);
  await assert.rejects(f.store.appendCompaction(source),/active branch/);
  f.store.setActiveLeaf(compactLeaf);assert(f.store.buildMessages()[0].content.includes('验证完成前不要停止'));
});

test('history search and pagination return bounded original text and tool arguments',async t=>{
  const f=await fixture(t);const ids=await f.store.appendMessages([{role:'assistant',content:'hello 🟡 world',tool_calls:[{
    id:'c',function:{name:'bash',arguments:'{"command":"echo source"}'},
    googleThoughtSignature:'opaque-signature',
  }]}]);
  const reader=createHistoryReader(()=>f.store),tool=historyTool(reader);
  assert.equal(reader({query:'验证完成',limit:1}).entries.length,1);
  assert.equal(reader({query:'echo source',limit:1}).entries[0].id,ids[0]);
  const one=reader({id:ids[0],limit:7}),two=reader({id:ids[0],offset:one.nextOffset,limit:12000});
  assert((one.text+two.text).includes('hello 🟡 world'));assert(two.text.includes('echo source'));
  assert(!two.text.includes('opaque-signature'));
  assert.equal(reader({query:'opaque-signature'}).total,0);
  assert.throws(()=>reader({offset:-1}));assert.throws(()=>reader({limit:100}));
  assert.equal((await tool.execute({id:ids[0]},undefined,{})).isError,false);
});

test('summary input is bounded and only references supplied records',()=>{
  const entries=Array.from({length:30},(_,i)=>({type:'message',id:String(i),message:{role:'assistant',content:'x'.repeat(9000)}}));
  const input=summaryInput(entries,undefined,2500);assert(input.inputTokens<=2500);assert(input.omittedRecords>0);
  assert.deepEqual(parseMemory(JSON.stringify({state:{goal:[],open:[],next:[],blockers:[]},history:[{text:'claim',sourceIds:['missing']}]}),input.allowedIds),{reason:'unknown-source'});
});

test('summary suffix selection matches the linear reference at exact budgets and omission digit changes',()=>{
  const system=summaryInput([],undefined,0).messages[0];
  const fromRecord=({id,role,text,calls})=>({id,type:'message',message:{role,content:text,
    ...(calls ? {tool_calls:calls.map(({name,arguments:args})=>({function:{name,arguments:args}}))} : {})}});
  const records=Array.from({length:105},(_,i)=>({id:String(i),role:['user','assistant','tool'][i%3],
    text:`条目 ${i}: escaped \\path\n"quote" and emoji 📑`,
    ...(i%3===1 ? {calls:[{name:'fixture',arguments:'{"value":"nested \\\\ path"}'}]} : {})}));
  const previous=emptyMemory();
  previous.state.goal.push({text:'Earlier goal "原文"',sourceIds:['older','104']});
  previous.history.push({text:'Earlier note',sourceIds:['100','history']});
  const measure=(all,start,prev)=>{
    const messages=[system,{role:'user',content:JSON.stringify({previous:prev,earlierRecordsOmitted:start,records:all.slice(start)})}];
    return {messages,inputTokens:estimateContextTokens(messages),omittedRecords:start};
  };
  const compare=(all,entries,prev,budget)=>{
    let expected=measure(all,all.length,prev);
    for(let start=all.length-1;start>=0;start--){
      const candidate=measure(all,start,prev);
      if(candidate.inputTokens>budget)break;
      expected=candidate;
    }
    const allowedIds=new Set(all.slice(expected.omittedRecords).map(record=>record.id));
    if(prev)for(const item of [...Object.values(prev.state).flat(),...prev.history])for(const id of item.sourceIds)allowedIds.add(id);
    const actual=summaryInput(entries,prev,budget);
    assert.deepEqual(actual,{...expected,allowedIds,usable:expected.omittedRecords<all.length&&expected.inputTokens<=budget});
    assert.deepEqual([...actual.allowedIds],[...allowedIds],'source iteration order changed');
    return actual;
  };
  for(const prev of [undefined,previous]){
    const entries=records.map(fromRecord);
    for(const omitted of [0,1,9,10,99,100,104,105]){
      const boundary=measure(records,omitted,prev).inputTokens;
      for(const delta of [-1,0,1]){
        const result=compare(records,entries,prev,boundary+delta);
        if(delta===0)assert.equal(result.omittedRecords,omitted);
      }
    }
    compare([],[],prev,0);
    const oversized=[records[0],{id:'latest',role:'user',text:'完整用户输入\\\n'.repeat(30000)}];
    const blocked=compare(oversized,oversized.map(fromRecord),prev,2500);
    assert.equal(blocked.omittedRecords,2,'must not skip the oversized latest record to pick an older one');
    assert.equal(blocked.usable,false);
  }
});

test('summary prompt and validation agree on shape, item limits and source references',()=>{
  const entries=Array.from({length:7},(_,i)=>({type:'message',id:String(i),message:{role:'assistant',content:'source'}}));
  const input=summaryInput(entries,undefined,2500), prompt=input.messages[0].content;
  assert.match(prompt,/1–24 items total and at most 12 per array/);
  assert.match(prompt,/1–6 source IDs, using only supplied IDs/);
  assert.match(prompt,/UTF-16 code units: 900 per item before trimming and 8000 across all items after trimming/);
  assert.match(prompt,/24000 code units/);
  const item={text:'working note',sourceIds:['0']};
  const mem=(open=[],history=[],next=[])=>({state:{...emptyMemory().state,open,next},history});
  const parse=value=>parseMemory(JSON.stringify(value),input.allowedIds);
  const copies=n=>Array(n).fill(item);
  assert.deepEqual(parse(mem(copies(12),copies(12))).memory,mem(copies(12),copies(12)));
  assert.deepEqual(parse(mem(copies(13))),{reason:'item-count'});
  assert.deepEqual(parse(mem(copies(12),copies(12),[item])),{reason:'item-count'});
  assert.deepEqual(parse(mem()),{reason:'empty'});
  assert.deepEqual(parse({state:{open:[]},history:[]}),{reason:'invalid-shape'});
  for(const bad of [{text:' '},{sourceIds:['0',null]}]) {
    assert.deepEqual(parse(mem([{...item,...bad}])),{reason:'invalid-shape'});
  }
  assert.deepEqual(parse(mem([{...item,sourceIds:['0','1','2','3','4','5']}])).memory.state.open[0].sourceIds,['0','1','2','3','4','5']);
  for(const sourceIds of [[],[...input.allowedIds]]) {
    assert.deepEqual(parse(mem([{...item,sourceIds}])),{reason:'source-count'});
  }
  assert.deepEqual(parse(mem([item,{...item,sourceIds:['not-supplied']}])),{reason:'unknown-source'});
  assert.equal(parse(mem([{...item,text:'🟡'.repeat(450)}])).memory.state.open[0].text.length,900);
  assert.deepEqual(parse(mem([{...item,text:'🟡'.repeat(450)+'x'}])),{reason:'text-length'});
  const long=Array(8).fill({...item,text:'x'.repeat(900)});
  assert(parse(mem([...long,{...item,text:'x'.repeat(800)}])).memory);
  assert.deepEqual(parse(mem([...long,{...item,text:'x'.repeat(801)}])),{reason:'text-length'});
  const padded={...item,text:' '+ 'x'.repeat(888)+' '.repeat(11)};
  assert.equal(parse(mem(Array(9).fill(padded))).memory.state.open[0].text.length,888);
  assert.deepEqual(parse(mem([{...padded,text:padded.text+' '}])),{reason:'text-length'});
  assert.deepEqual(parseMemory('```json\n'+JSON.stringify(mem([item]))+'\n```',input.allowedIds).memory,mem([item]));
  assert.deepEqual(parseMemory('{broken',input.allowedIds),{reason:'invalid-json'});
  const raw=JSON.stringify(mem([item])).padEnd(SUMMARY_LIMITS.maxRawText);
  assert(parseMemory(raw,input.allowedIds).memory);
  assert.deepEqual(parseMemory(raw+' ',input.allowedIds),{reason:'raw-length'});
  assert.equal(validateCheckpointMemory({version:1,mode:'semantic',memory:mem()},input.allowedIds),null);
  assert.deepEqual(validateCheckpointMemory({version:1,mode:'fallback',memory:mem()},input.allowedIds),mem());
});

test('fallback and excerpts never create lone surrogates',()=>{
  const text='x'.repeat(239)+'🟡'+'y'.repeat(600)+'🟡';
  assert(textPage(text,0,240).text.isWellFormed());
  const input=summaryInput([{id:'x',message:{role:'tool',content:text.repeat(8)}}],undefined,5000);
  assert(input.messages.every(m=>m.content.isWellFormed()));
});

test('summary transport uses current client without tools, enforces completion and forwards cancellation',async()=>{
  const parent=new AbortController();let options;
  const client={async stream(opts){options=opts;return (async function*(){yield {choices:[{delta:{content:'{}'},finish_reason:'stop'}]}})()}};
  const trailer = chunk => ({async stream(){return (async function*(){yield {choices:[{delta:{content:'ok'},finish_reason:'stop'}]};yield chunk;})();}});
  await assert.rejects(generateSummary(trailer({choices:[{delta:{content:'late'}}]}),[],parent.signal),/Unexpected text stream/);
  assert.equal(await generateSummary(trailer({choices:[],usage:{prompt_tokens:1,completion_tokens:1}}),[],parent.signal),'ok');
  assert.equal(await generateSummary(client,[{role:'user',content:'data'}],parent.signal,{model:'current',params:{reasoning_effort:'low'},headers:{'session-id':'summary'}}),'{}');
  assert.equal(options.model,'current');assert.equal(options.tools,undefined);assert.equal(options.max_tokens,8192);assert.equal(options.headers['session-id'],'summary');
  const deltas=[];
  await generateSummary(client,[],parent.signal,{onDelta:text=>deltas.push(text)});
  assert.deepEqual(deltas,['{}']);
  let drained=0;
  const truncated={async stream(){return (async function*(){yield {choices:[{delta:{content:'DOWN\n'},finish_reason:'length'}]};drained++;yield {choices:[],usage:{prompt_tokens:30,completion_tokens:5}};})()}};
  await assert.rejects(generateSummary(truncated,[],parent.signal,{onDelta:text=>deltas.push(text)}),e=>e.reason==='token-limit');
  assert.equal(drained,1,'the usage trailer reaches the metered client even after truncation');
  assert.deepEqual(deltas,['{}']);
  const hanging={stream:opts=>{options=opts;return new Promise(()=>{})}};
  await assert.rejects(generateSummary(hanging,[],parent.signal,{timeoutMs:15}),/deadline/);assert(options.signal.aborted);
  const cancel=new AbortController(),request=generateSummary(hanging,[],cancel.signal);cancel.abort();await assert.rejects(request);assert(options.signal.aborted);
  await assert.rejects(generateSummary({async stream(){return (async function*(){yield {choices:[{delta:{content:'partial'}}]}})()}},[],parent.signal),/Incomplete/);
});

test('fallback refresh retains earlier unfinished work as unverified state',async t=>{
  const f=await fixture(t);f.helpers.summarize=async input=>goodSummary(input);assert(await f.run());
  f.bridge.messages.push(...history(6));f.helpers.summarize=async()=>{throw Error('offline')};
  assert(await f.run());const summary=f.bridge.messages[0].content;
  assert(summary.includes('移动端验证尚未执行'));assert(summary.includes('Fallback notes'));
  assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
});

test('checkpoint provenance survives context drop without resurrecting removed recent messages',async t=>{
  const f=await fixture(t);await f.run();
  const source=f.store.getHistoryEntries()[0].id, checkpoint=f.bridge.messages[0];
  const droppedRecent=f.capture.getEntryIdAt(f.bridge.messages.length-1);
  // Mirror an old persisted context-drop record: retain the checkpoint, remove the tail,
  // and rewrite the chosen messages below the session root with new entry IDs.
  const kept=[checkpoint,{role:'user',content:'new scoped task'},{role:'assistant',content:'new result '.repeat(3000)}];
  const ids=await f.store.appendMessages(kept,f.store.getRootId());f.bridge.messages=kept;f.capture.resetTo(ids);
  const reader=createHistoryReader(()=>f.store);
  assert(reader({id:source}).text.includes('验证完成前不要停止'));
  assert.throws(()=>reader({id:droppedRecent}),/active branch/);
  f.bridge.messages.push(...history(5));assert(await f.run());
  assert(f.bridge.messages[0].content.includes('验证完成前不要停止'));
  assert.equal((f.bridge.messages[0].content.match(/Historical user inputs below/g)||[]).length,1,'do not nest synthetic summaries as user instructions');
  assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
  assert(createHistoryReader(()=>new SessionStore(f.file))({id:source}).text.includes('验证完成前不要停止'));
});

test('history image recall is explicit, bounded, branch-scoped and tool-compatible',async t=>{
  const f=await fixture(t);const data='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aX1cAAAAASUVORK5CYII=';
  const [id]=await f.store.appendMessages([{role:'user',content:[{type:'text',text:'看图'},{type:'image_url',image_url:{url:'data:image/png;base64,'+data}}]}]);
  const read=createHistoryReader(()=>f.store),tool=historyTool(read);
  assert.equal(read({id}).images,1);assert(!JSON.stringify(read({id})).includes(data));
  const result=await tool.execute({id,imageIndex:0},undefined,{});
  assert.deepEqual(result.content,[{type:'image',data,mimeType:'image/png'}]);assert.equal(result.isError,false);
  assert.equal((await tool.execute({id,imageIndex:1},undefined,{})).isError,true);
  assert.throws(()=>read({imageIndex:0}));
});

test('one-character pages do not loop or lose emoji',()=>{
  const text='🟡a🟡';let offset=0,joined='',iterations=0;
  while(offset!==null){const page=textPage(text,offset,1);joined+=page.text;offset=page.nextOffset;assert(++iterations<8)}
  assert.equal(joined,text);
});

test('corrupted semantic notes retain exact user inputs on recovery',async t=>{
  const f=await fixture(t);await f.run();
  const rows=(await fs.readFile(f.file,'utf8')).trim().split('\n').map(l=>JSON.parse(l));
  for(const row of rows)if(row.type==='compaction')row.checkpoint.memory={bad:true};
  await fs.writeFile(f.file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
  assert(new SessionStore(f.file).buildMessages()[0].content.includes('验证完成前不要停止'));
});

test('large Base64 payloads do not change the compaction boundary',async t=>{
  const boundaries=[];
  for(const size of [1000,1000000]) {
    const messages=history();messages[8]={role:'user',content:[{type:'text',text:'分析图片'},{type:'image_url',image_url:{url:'data:image/png;base64,'+'A'.repeat(size)}}]};
    const f=await fixture(t,messages);assert(await f.run());
    const c=f.store.getEntry(f.store.getActiveLeaf());boundaries.push(f.store.getHistoryEntries().findIndex(e=>e.id===c.firstKeptId));
  }
  assert.equal(boundaries[0],boundaries[1]);
});

test('live input arriving while the checkpoint write is queued is retained without publishing a checkpoint',async t=>{
  const f=await fixture(t), original=f.store.appendCompaction.bind(f.store), gate=deferred(),entered=deferred(),leaf=f.store.getActiveLeaf();
  f.store.appendCompaction=async(...args)=>{entered.resolve();await gate.promise;return original(...args)};
  const pending=f.run();await entered.promise;
  f.bridge.messages.push({role:'user',content:'new input during disk I/O'});gate.resolve();
  assert.equal(await pending,null);assert.equal(f.store.getActiveLeaf(),leaf);
  assert(!f.store.getAllEntries().some(e=>e.type==='compaction'),'a rejected checkpoint must not remain forkable');
  assert(!new SessionStore(f.file).getAllEntries().some(e=>e.type==='compaction'),'reopen must not recover a rejected checkpoint');
  assert.equal(f.bridge.messages.at(-1).content,'new input during disk I/O');
  await f.capture.flush();assert.equal(new SessionStore(f.file).buildMessages().at(-1).content,'new input during disk I/O');
});

test('replacement failure restores original context and branch without leaking checkpoint',async t=>{
  const f=await fixture(t),before=JSON.stringify(f.bridge.messages),leaf=f.store.getActiveLeaf();let attempts=0;
  f.helpers.replaceMessages=m=>{f.bridge.messages=m;if(++attempts===1)throw Error('extension veto')};
  assert.equal(await f.run(),null);assert.equal(attempts,2);
  assert.equal(JSON.stringify(f.bridge.messages),before);assert.equal(f.store.getActiveLeaf(),leaf);
  const restored=new SessionStore(f.file);
  assert.equal(JSON.stringify(restored.buildMessages()),before);
  assert(!restored.getAllEntries().some(e=>e.type==='compaction'));
  assert(!f.store.getAllEntries().some(e=>e.type==='compaction'));
});

test('a replacement veto without an exception cannot publish or misalign capture',async t=>{
  const f=await fixture(t),leaf=f.store.getActiveLeaf(),ids=f.store.buildBranchWithIds().entryIds;
  const before=JSON.stringify(f.bridge.messages);
  f.helpers.replaceMessages=()=>{};
  assert.equal(await f.run(),null);
  assert.equal(f.store.getActiveLeaf(),leaf);
  assert.equal(JSON.stringify(f.bridge.messages),before);
  assert.deepEqual(ids.map((_,i)=>f.capture.getEntryIdAt(i)),ids);
  await f.capture.flush();
  const reopened=new SessionStore(f.file);
  assert.equal(reopened.getActiveLeaf(),leaf);
  assert(!reopened.getAllEntries().some(e=>e.type==='compaction'));
});

test('unrecoverable replacement closes the bridge and surfaces error',async t=>{
  const f=await fixture(t);let closed=false;
  f.helpers.replaceMessages=()=>{throw Error('persistent replacement failure')};f.helpers.failClosed=()=>closed=true;
  await assert.rejects(f.run(),/replacement failure/);assert(closed);
});

test('an unconfirmed rollback closes the bridge and leaves no published checkpoint',async t=>{
  const f=await fixture(t),leaf=f.store.getActiveLeaf(),controller=new AbortController(),diagnostics=[];
  let calls=0;
  f.helpers.signal=controller.signal;
  f.helpers.diagnostic=event=>diagnostics.push(event);
  f.helpers.replaceMessages=()=>{if(++calls===1)f.bridge.messages=[]};
  f.helpers.failClosed=()=>controller.abort();
  await assert.rejects(f.run(),/live checkpoint replacement was not applied/);
  assert(controller.signal.aborted);assert.equal(calls,2);assert.equal(f.store.getActiveLeaf(),leaf);
  assert.equal(diagnostics.at(-1).outcome,'failed','bridge shutdown must not hide a recovery failure as a cancellation');
  assert(!new SessionStore(f.file).getAllEntries().some(e=>e.type==='compaction'));
});

test('same-length persistence mismatch is not silently compacted',async t=>{
  const f=await fixture(t);f.bridge.messages[2]={role:'user',content:'unpersisted mutation'};
  let calls=0;f.helpers.summarize=async()=>{calls++;return '{}'};
  assert.equal(await f.run(),null);assert.equal(calls,0);assert.equal(f.fallthrough,0);
});

test('invalid summaries use one attempt, apply fallback and log only a rejection code',async t=>{
  const {logCompaction}=await import('../dist/history/compaction-diagnostics.js');
  for(const category of ['invalid-json','unknown-source','raw-length','token-limit','unavailable']) {
    const f=await fixture(t),dir=path.dirname(f.file),secret='private-summary-fixture-do-not-log';
    let calls=0;
    f.helpers.diagnostic=event=>logCompaction(dir,'fixture',event);
    f.helpers.summarize=async input=>{
      calls++;
      if(category==='invalid-json')return 'not JSON: '+secret;
      if(category==='unknown-source')return goodSummary(input).replace(/"sourceIds":\["[^"\n]+"\]/,`"sourceIds":["${secret}"]`);
      const client={async stream(){return (async function*(){
        if(category==='unavailable')throw Error(secret);
        if(category==='token-limit') {
          // Even a syntactically valid partial reply is rejected when truncated.
          yield {choices:[{delta:{content:goodSummary(input)},finish_reason:'length'}]};
        } else {
          yield {choices:[{delta:{content:secret.padEnd(SUMMARY_LIMITS.maxRawText)}}]};
          yield {choices:[{delta:{content:'x'},finish_reason:'stop'}]};
        }
      })()}};
      return generateSummary(client,input,new AbortController().signal);
    };
    assert(await f.run());assert.equal(calls,1);
    assert(f.bridge.messages[0].content.includes('Fallback notes'));
    assert(f.bridge.messages[0].content.includes('验证完成前不要停止'));
    assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
    const raw=await fs.readFile(path.join(dir,'compaction.jsonl'),'utf8');
    assert(!raw.includes(secret));
    const {outcome,mode,reason,summaryValidation}=JSON.parse(raw);
    const unavailable=category==='unavailable';
    assert.deepEqual({outcome,mode,reason,summaryValidation},{outcome:'applied',mode:'fallback',
      reason:unavailable?'summary-unavailable':'summary-invalid',summaryValidation:unavailable?undefined:category});
  }
});

test('diagnostics are metadata-only and failure cannot change compaction result',async t=>{
  const {logCompaction}=await import('../dist/history/compaction-diagnostics.js');
  const f=await fixture(t),logs=[];f.helpers.diagnostic=event=>{logs.push(event);throw Error('diagnostic sink unavailable')};
  assert(await f.run());assert.equal(logs[0].outcome,'applied');
  const dir=path.dirname(f.file);logCompaction(dir,'fixture',{...logs[0],prompt:'SECRET',sourceLeaf:'SECRET/FILE',reason:'SECRET ERROR',elapsedMs:Infinity});
  logCompaction(dir,'fixture',{outcome:'applied',reason:'summary-invalid',summaryValidation:'SECRET ERROR'});
  logCompaction(dir,'fixture',{outcome:'applied',reason:'summary-unavailable',summaryValidation:'invalid-json'});
  const raw=await fs.readFile(path.join(dir,'compaction.jsonl'),'utf8');assert(!raw.includes('SECRET'));assert(!raw.includes('Infinity'));
  const rows=raw.trim().split('\n').map(line=>JSON.parse(line));
  assert.equal(rows[0].outcome,'applied');
  assert.equal(rows[1].reason,'summary-invalid');assert.equal(rows[1].summaryValidation,undefined);
  assert.equal(rows[2].reason,'summary-unavailable');assert.equal(rows[2].summaryValidation,undefined);
});

test('retained checkpoint notes survive context deletion and the next failed refresh', async t => {
  const f = await fixture(t);
  f.helpers.summarize = async input => goodSummary(input);
  assert(await f.run());
  const original = f.store.getEntry(f.store.getActiveLeaf()).checkpoint.memory;
  const originalSource = original.state.open[0].sourceIds[0];
  const dropped = f.capture.getEntryIdAt(f.bridge.messages.length - 1);
  // Context deletion rewrites the retained summary under the root. Repeating
  // this must retain its provenance even though no compaction entry is on branch.
  for (let i = 0; i < 2; i++) {
    const kept = [f.bridge.messages[0], {role:'user', content:'continue retained task'}];
    const ids = await f.store.appendMessages(kept, f.store.getRootId());
    f.bridge.messages = kept; f.capture.resetTo(ids);
  }
  assert(!f.store.getBranch().some(e => e.type === 'compaction'));
  assert(createHistoryReader(() => new SessionStore(f.file))({id:originalSource}));
  assert.throws(() => createHistoryReader(() => f.store)({id:dropped}), /active branch/);
  f.bridge.messages.push(...history(6));
  let input;
  f.helpers.summarize = async messages => { input = JSON.parse(messages[1].content); throw Error('offline'); };
  assert(await f.run());
  assert.deepEqual(input.previous, original, 'carry retained notes into the incremental summary');
  assert(!input.records.some(e => e.id === originalSource), 'do not re-summarize the old checkpoint sources');
  const checkpoint = f.store.getEntry(f.store.getActiveLeaf()).checkpoint;
  assert.equal(checkpoint.mode, 'fallback');
  assert.deepEqual(checkpoint.memory.state, original.state);
  assert.deepEqual(new SessionStore(f.file).buildMessages(), f.bridge.messages);
});

test('invalid or legacy checkpoints do not exclude unsummarized earlier evidence', async t => {
  for (const kind of ['invalid', 'legacy']) {
    const f = await fixture(t);
    f.helpers.summarize = async input => goodSummary(input);
    assert(await f.run());
    const source = f.store.getHistoryEntries().find(e => e.message.role === 'assistant').id;
    const entry = f.store.getEntry(f.store.getActiveLeaf());
    if (kind === 'invalid') entry.checkpoint.memory = {bad:true};
    else delete entry.checkpoint;
    const restored = f.store.buildBranchWithIds();
    f.bridge.messages = restored.messages; f.capture.resetTo(restored.entryIds);
    f.bridge.messages.push(...history(5));
    let input;
    f.helpers.summarize = async messages => { input = JSON.parse(messages[1].content); return goodSummary(messages); };
    assert(await f.run());
    assert.equal(input.previous, undefined);
    assert(input.records.some(e => e.id === source), `${kind}: earlier evidence must be reconsidered when no valid notes survive`);
  }
});

test('removing the retained summary also removes its working state and source access', async t => {
  const f = await fixture(t);
  f.helpers.summarize = async input => goodSummary(input);
  assert(await f.run());
  const source = f.store.getEntry(f.store.getActiveLeaf()).checkpoint.memory.state.open[0].sourceIds[0];
  const fresh = history(6).map(m => ({...m, content:'unrelated new task '+m.content}));
  const ids = await f.store.appendMessages(fresh, f.store.getRootId());
  f.bridge.messages = fresh; f.capture.resetTo(ids);
  let input;
  f.helpers.summarize = async messages => { input = JSON.parse(messages[1].content); throw Error('offline'); };
  assert(await f.run());
  assert.equal(input.previous, undefined);
  assert(!f.bridge.messages[0].content.includes('移动端验证尚未执行'));
  assert.throws(() => createHistoryReader(() => new SessionStore(f.file))({id:source}), /active branch/);
});

test('checkpoint notes rejected on restore cannot re-enter the next summary', async t => {
  for (const corruption of ['mode', 'source']) {
    const f = await fixture(t);
    f.helpers.summarize = async input => goodSummary(input);
    assert(await f.run());
    const checkpoint = f.store.getEntry(f.store.getActiveLeaf());
    const originalSource = f.store.getHistoryEntries().find(e => e.message.role === 'assistant').id;
    const retainedSource = f.capture.getEntryIdAt(f.bridge.messages.length - 1);
    // Simulate a persisted checkpoint that has valid JSON but fails the
    // restore validator: unknown mode or a reference outside its evicted prefix.
    const rows = (await fs.readFile(f.file, 'utf8')).trim().split('\n').map(JSON.parse);
    const row = rows.find(e => e.id === checkpoint.id);
    if (corruption === 'mode') row.checkpoint.mode = 'unsupported';
    else row.checkpoint.memory.state.open[0].sourceIds = [retainedSource];
    await fs.writeFile(f.file, rows.map(e => JSON.stringify(e)).join('\n') + '\n');
    const store = new SessionStore(f.file);
    const restored = store.buildBranchWithIds();
    assert(!restored.messages[0].content.includes('移动端验证尚未执行'));
    f.bridge.messages = restored.messages;
    const capture = createCapture(f.bridge, () => store);
    capture.resetTo(restored.entryIds);
    f.bridge.messages.push(...history(5));
    let input;
    f.helpers.summarize = async messages => { input = JSON.parse(messages[1].content); throw Error('offline'); };
    const strategy = createCompactionStrategy(() => store, () => capture);
    assert(await strategy(f.helpers, {target:7000}, () => { throw Error('unexpected kernel fallback'); }));
    assert.equal(input.previous, undefined, `${corruption}: rejected notes must not return as prior state`);
    assert(input.records.some(e => e.id === originalSource), `${corruption}: reconsider original evidence`);
    assert(!f.bridge.messages[0].content.includes('移动端验证尚未执行'));
    assert.deepEqual(new SessionStore(f.file).buildMessages(), f.bridge.messages);
  }
});
