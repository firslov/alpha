import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { SessionStore } from '../dist/history/session-store.js';
import { createCapture } from '../dist/history/capture.js';
import { createCompactionStrategy, requestBudget, safeCutPoints } from '../dist/history/compaction-strategy.js';
import { estimateContextTokens, measureContext, emptyMemory, parseMemory, recoverMemory, renderMemory, SUMMARY_LIMITS, summaryInput, textPage, validateCheckpointMemory } from '../dist/history/context-memory.js';
import { createHistoryReader, historyTool } from '../dist/history/history-reader.js';
import { generateSummary } from '../dist/history/summary-client.js';
import { previewToolResults } from '../dist/history/tool-result-preview.js';
import { fallbackMemory } from '../dist/history/context-memory.js';
import { ReadProgress } from '../dist/read-progress.js';
import { assignmentHistory, projectAssignments } from '../dist/history/assignment-context.js';

test('assignment projection folds closed calls only; preserve current inputs, restrictions, checkpoints and evidence', () => {
  const user = content => ({role:'user',content});
  const prev = text => text==='old task' ? 'old-id' : undefined;
  const checkpoint = {...user('Retain prior restrictions'),meta:{ashubCheckpoint:'abc'}};
  const restriction = user('No uploads'), correction = user('old task with an actual edit');
  const call = n => ({role:'assistant',tool_calls:[{id:'call'+n,function:{name:'conversation_deliver',arguments:'old-id: failed'.repeat(120)}}]});
  const pairs = Array.from({length:6},(_,i)=>[call(i),{role:'tool',tool_call_id:'call'+i,content:'error'}]).flat();
  const latest = [user('old task'),{role:'assistant',tool_calls:[{id:'read',function:{name:'read_file'}}]},
    {role:'tool',tool_call_id:'read',content:'fresh evidence'},user('actual steer')];
  const history = [checkpoint,restriction,user('<query_context>\npast\n</query_context>\n\nold task'),...pairs,
    {role:'assistant',content:'old-id: reported result; wrong task 22faaa87-1234-4567-890a-13579bdef012'},correction,...latest];
  const context={inputs:2,previous:prev};
  const copy=structuredClone(history), view=projectAssignments(history,context);
  assert.deepEqual(history,copy);
  assert.deepEqual(view.slice(0,2),[checkpoint,restriction]);
  assert.equal(view.length,4+latest.length);
  assert.match(view[2].content,/reported result/);
  assert.doesNotMatch(JSON.stringify(view),/old-id|failed|22faaa87/);
  assert.deepEqual(view.slice(3),[correction,...latest]);
  assert.equal(projectAssignments(history,{...context,inputs:0}),history);
  assert.equal(projectAssignments(latest,context),latest);
  const compact=[checkpoint,...latest.slice(1)];
  assert.equal(projectAssignments(compact,context),compact);
});

test('manual continuation restores branch receipts and corrections across a checkpoint, never the stale Todo',async t=>{
  const {continuity}=await import('../dist/task-continuity.js');
  const pair=(name,args,content)=>[{role:'assistant',tool_calls:[{id:name,type:'function',function:{name,arguments:JSON.stringify(args)}}]},
    {role:'tool',tool_call_id:name,content}];
  const rows=[{role:'user',content:'核实交付并修正客户端'},...pair('project_work_dispatch',{work:'review'},'{"results":[{"attempt":"a"}]}'),
    {role:'user',content:'不用重新设计'},...pair('todolist',{todos:[{title:'旧设计',status:'in_progress'}]},'1. [in_progress] 旧设计'),{role:'assistant',content:'待核实'}];
  const f=await fixture(t,rows),entries=f.store.getHistoryEntries();
  assert(safeCutPoints(rows).includes(4));
  await f.store.appendCompaction(entries[4].id,10000,{version:1,sourceLeaf:f.store.getActiveLeaf(),mode:'fallback',
    memory:fallbackMemory(entries.slice(0,4)),diagnostics:{target:2048,estimatedAfter:1000,inputTokens:0,elapsedMs:1,omittedRecords:0}});
  const store=new SessionStore(f.file),live=store.buildMessages(),reader=createHistoryReader(()=>store);
  const resume=()=>continuity(live,'继续',reader.checkpointSources);
  assert.deepEqual(resume().links,[{work:'review',attempt:'a'}]);
  assert.match(resume().opening(true),/核实交付.*不用重新设计/);
  assert.doesNotMatch(resume().opening(true),/旧设计/);
  const waiting=[...live,...pair('conversation_send',{id:'worker',message:'verify'},'{"ok":true,"recipientId":"worker","taskId":"pending"}'),
    ...pair('conversation_wait',{targets:[{id:'pending'}]},'Error: Tool execution was interrupted; result not confirmed.')];
  assert.match(continuity(waiting,'继续等待，不要重新派发',reader.checkpointSources).opening(true),/核实交付.*不用重新设计.*pending.*不重派/);
  const replacement='停止旧任务，改为整理文档';
  assert.equal(continuity(waiting,replacement,reader.checkpointSources),undefined);
  assert.equal(continuity(waiting,'停止旧任务，改做文档整理',reader.checkpointSources),undefined);
  assert.equal(continuity(waiting,'请停止当前工作流。',reader.checkpointSources),undefined);
  assert.deepEqual(continuity(waiting,'停止当前工作流的第二步',reader.checkpointSources).links,resume().links);
  assert.equal(continuity(waiting,'Stop the previous workflow and switch to documentation',reader.checkpointSources),undefined);
  assert.deepEqual(continuity(waiting,'停止运行测试，改为只读核查',reader.checkpointSources).links,resume().links);
  const next=continuity([...waiting,{role:'user',content:replacement}],'继续',reader.checkpointSources);
  assert.deepEqual(next.links,[]);
  assert.match(next.opening(true),/整理文档/);
  assert.doesNotMatch(next.opening(true),/核实交付|pending|project_work_status/);
  const original=live[0].content;live[0].content='forged';
  assert.equal(resume().links.length,0);assert.doesNotMatch(resume().opening(true),/旧设计/);
  live[0].content=original;
  await store.appendMessages([{role:'user',content:'other branch'}],store.getRootId());
  assert.equal(resume().links.length,0);
});

for (const legacy of [false,true]) test(`a ${legacy?'legacy cut':'checkpoint'} splitting an old task cannot revive its instructions or tail on the next assignment`,async t=>{
  const user=content=>({role:'user',content}), previous=text=>text==='retired assignment'?'past-id':undefined;
  const rows=[user('Do not deploy'),{role:'assistant',content:'Understood'},user('retired assignment'),
    {role:'assistant',content:'past-id: stale note'},
    {role:'assistant',tool_calls:[{id:'attempt',type:'function',function:{name:'conversation_deliver',arguments:'{"id":"past-id"}'}}]},
    {role:'tool',tool_call_id:'attempt',content:'failed submission'}, {role:'assistant',content:'prior conclusion'},
    user('Current assignment'),{role:'assistant',content:'new evidence'},user('current correction')];
  const f=await fixture(t,rows), entries=f.store.getHistoryEntries();
  await f.store.appendCompaction(entries[4].id,10000,legacy?undefined:{version:1,sourceLeaf:f.store.getActiveLeaf(),mode:'fallback',
    memory:fallbackMemory(entries.slice(0,4)),diagnostics:{target:2048,estimatedAfter:1000,inputTokens:0,elapsedMs:1,omittedRecords:0}});
  const store=new SessionStore(f.file), raw=store.buildMessages(), copy=structuredClone(raw);
  const context={inputs:2,...assignmentHistory(previous,store)};
  const view=projectAssignments(raw,context);
  assert.doesNotMatch(JSON.stringify(view),/retired assignment|past-id|stale note|failed submission/);
  assert.match(view[0].content,/Do not deploy/);
  assert.match(JSON.stringify(view),/prior conclusion/);
  assert.deepEqual(view.slice(-3),rows.slice(-3));
  assert.deepEqual(raw,copy);
  assert.deepEqual(projectAssignments(raw,{inputs:2,...assignmentHistory(()=>undefined,store)}),raw);
  assert.equal(createHistoryReader(()=>store)({id:entries[5].id}).text,'failed submission');
});

test('compaction retains a report at the cut and a current steer quoting a past assignment verbatim', async t=>{
  const user=content=>({role:'user',content}), previous=text=>text==='old dispatch'?'old-id':undefined;
  const rows=[user('old dispatch'),{role:'assistant',content:'previous final report'},user('new task'),
    {role:'assistant',content:'fresh results'},user('old dispatch'),{role:'assistant',content:'current evidence'},user('latest steer')];
  const f=await fixture(t,rows), entries=f.store.getHistoryEntries();
  const context={inputs:3,...assignmentHistory(previous,f.store)};
  for (const cut of [2,6]) {
    await f.store.appendCompaction(entries[cut].id,10000,{version:1,sourceLeaf:f.store.getActiveLeaf(),mode:'fallback',
      memory:fallbackMemory(entries.slice(0,cut)),diagnostics:{target:2048,estimatedAfter:1000,inputTokens:0,elapsedMs:1,omittedRecords:0}});
    const view=projectAssignments(f.store.buildMessages(),context);
    assert.match(view[0].content,/previous final report/);
    assert.equal(JSON.stringify(view).split('old dispatch').length,2,'only the current quote survives');
    assert.match(JSON.stringify(view),/current evidence/);
    assert.match(JSON.stringify(view),/latest steer/);
  }
});

test('dataset glob projects only a shared directory; every filename and position round trips', () => {
  const pair=(prefix,ext='csv')=>[
    {role:'assistant',tool_calls:[{id:'g',function:{name:'glob',arguments:JSON.stringify({path:prefix.slice(0,-1),pattern:'*'})}}]},
    {role:'tool',tool_call_id:'g',content:Array.from({length:40},(_,i)=>prefix+(i===0?'规则.md':`file ${i}.${ext}`)).join('\n')}];
  for(const prefix of ['/workspace/报告 2026/quarter 1/', 'C:\\project\\data files\\table\\']) {
    const messages=pair(prefix), copy=structuredClone(messages);
    const view=previewToolResults(messages), text=view[1].content;
    assert(text.length<messages[1].content.length*.65);
    const {directoryPrefix,filenames}=JSON.parse(text);
    assert.equal(directoryPrefix,prefix);
    assert.equal(filenames.map(n=>directoryPrefix+n).join('\n'),messages[1].content);
    assert.deepEqual(messages,copy); assert.equal(previewToolResults(view),view);
    assert.deepEqual(previewToolResults([...messages,{role:'assistant',content:'next'}])[1],view[1]);
  }
  const base='/long/path/to/an/authorized/table/';
  for(const change of [m=>m[1].meta={isError:true},m=>m[1].meta={tool:{isError:true}},
    m=>m[1].content+='\n[Results capped at 200 files, 1 more matched]',m=>m[1].content+='\n/outside/d.csv',
    m=>m[1].content+='\n'+base+'../other.csv',m=>m[0].tool_calls[0].function.arguments='bad',
    m=>m[0].tool_calls.push(m[0].tool_calls[0]),m=>m[0].tool_calls[0].function.name='grep']) {
    const m=pair(base);change(m);assert.equal(previewToolResults(m),m);
  }
  const source=pair(base,'ts');assert.equal(previewToolResults(source),source);
  const nested=pair(base);nested[1].content+='\n'+base+'sub/in.csv';assert.equal(previewToolResults(nested),nested);
  const small=pair(base);small[1].content=small[1].content.split('\n').slice(0,4).join('\n');assert.equal(previewToolResults(small),small);
  const two=[...pair(base),...pair(base)];const view=previewToolResults(two);
  assert.equal(JSON.parse(view[1].content).filenames.length,40);
  assert.match(view[3].content,/identical glob/);assert.deepEqual(previewToolResults(two.slice(2))[1],view[1]);
});

test('only identical successful reads fold while their first result remains visible', t => {
  const value='1\t'+'v'.repeat(4200);
  const pair=(id,path='a',content=value,name='read_file')=>[
    {role:'assistant',tool_calls:[{id,function:{name,arguments:JSON.stringify({path})}}]},
    {role:'tool',tool_call_id:id,content}];
  const rows=[...pair('a'),...pair('b'),...pair('c','c'),...pair('d','a',value+'changed'),...pair('e'),...pair('f')];
  const view=previewToolResults(rows);
  assert.deepEqual(view.map((m,i)=>m===rows[i]?null:i).filter(i=>i!==null),[3,11]);
  assert.match(view[3].content,/identical read_file.*2 messages/);
  assert.equal(rows[3].content,value);
  assert.equal(previewToolResults(rows.slice(2))[1].content,value);
  assert.equal(previewToolResults([...pair('x'),{role:'user',content:'new task'},...pair('y')]).at(-1).content,value);
  for(const name of ['grep','glob','ls','locate_read','bash']) {
    const matches=[...pair('x','a',value,name),...pair('y','a',value,name)];
    const last=previewToolResults(matches).at(-1);
    if(name==='bash')assert.equal(last.content,value);
    else assert.match(last.content,new RegExp(`identical ${name} request and result`));
    assert.equal(previewToolResults(matches.slice(2))[1].content,value);
    assert.equal(previewToolResults([...matches.slice(0,2),{role:'user',content:'repeat'},...matches.slice(2)]).at(-1).content,value);
  }
  for(const name of ['read_file','read_files','grep','glob','ls','bash']) {
    const failed=pair('err','a',value,name); failed[1].meta={tool:{isError:true}};
    assert.equal(previewToolResults([...pair('x','a',value,name),...failed]).at(-1),failed[1]);
  }
  const same=Array.from({length:12},(_,i)=>pair('r'+i)).flat();
  t.diagnostic(`12 identical results, wire tokens: ${estimateContextTokens(same)} -> ${estimateContextTokens(previewToolResults(same))}`);
});

test('100 chart observations keep a comparison pair on the wire, without losing history or fresh images', () => {
  const pair = (i,name='browser_screenshot') => [
    {role:'assistant',tool_calls:[{id:String(i),function:{name}}]},
    {role:'tool',tool_call_id:String(i),content:[{type:'text',text:'frame '+i},{type:'image_url',image_url:{url:`data:image/png;base64,${Buffer.from([i]).toString('base64')}`}}]},
  ];
  const series=Array.from({length:100},(_,i)=>pair(i)).flat();
  const count=rows=>rows.filter(m=>Array.isArray(m.content) && m.content.some(p=>p.type==='image_url')).length;
  const view=previewToolResults(series);
  assert.equal(count(view),2);assert.equal(count(series),100);
  assert.deepEqual(view.slice(-4),series.slice(-4));
  assert.match(view[1].content[1].text,/conversation_history/);
  assert.equal(view[1].content[0].text,'frame 0');
  assert.equal(count(previewToolResults([...series,...pair(100,'conversation_history'),...pair(101,'read_file')])),4);
  const fresh=pair(100);fresh[0].tool_calls.push(...pair(101)[0].tool_calls,...pair(102)[0].tool_calls);
  fresh.push(pair(101)[1],pair(102)[1]);
  assert.deepEqual(previewToolResults([...series,...fresh]).slice(-4),fresh);
  assert.equal(count(previewToolResults(series.slice(0,8))),2);
});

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
    const recent = source.slice(2, -delta.length).slice(-3).concat(delta.slice(-5));
    assert.deepEqual(ids.slice(2), recent.map(e=>e.id), 'retain the newest previous logs before the current batch');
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

test('dataset advice survives a rebuilt retry tail, but not changed evidence or a later reused call ID', () => {
  const reads = new ReadProgress();
  const row = {role:'tool',tool_call_id:'same',content:'a.csv\nb.csv'};
  const project = rows => reads.projectDatasetAdvice(rows,rows);
  reads.record('glob',{pattern:'*'},row.content,false);
  const first = project([row])[0];
  reads.sent();
  const rebuilt = structuredClone(row);
  assert.deepEqual(project([rebuilt])[0], first);
  assert.match(first.content,/全量.*独立/);
  assert.equal(project([{...row,content:'different'}])[0].content,'different');
  reads.record('read_file',{path:'a.csv'},'next',false);
  const later = project([rebuilt,structuredClone(row)]);
  assert.deepEqual(later,[first,row]);
  assert.equal(row.content,'a.csv\nb.csv');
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

test('only managed Codex reasoning bytes are excluded from the kernel estimate',()=>{
  const bytes='未计入的内容 🧪'.repeat(100);
  const item={type:'reasoning',summary:['visible'],encrypted_content:bytes};
  const messages=[{role:'assistant',reasoning_details:[{type:'codex.reasoning',item},{type:'other',item}]},
    {role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}],meta:{note:bytes}}];
  const visible=structuredClone(messages);
  const detail=visible[0].reasoning_details[0];
  detail.item={type:'reasoning',summary:['visible']};
  assert.deepEqual(measureContext(messages,true,true),{tokens:estimateMessagesTokens(visible),opaqueReasoningBytes:Buffer.byteLength(bytes)});
  assert.deepEqual(measureContext(messages,false,true),{tokens:estimateMessagesTokens(messages),opaqueReasoningBytes:0});
  assert.equal(item.encrypted_content,bytes);
});

test('safe boundaries never split interleaved parallel tool batches',()=>{
  const m=[{role:'user',content:'work'}, {role:'assistant',tool_calls:[{id:'a'},{id:'b'}]},
    {role:'tool',tool_call_id:'a'},{role:'user',content:'steer'},{role:'tool',tool_call_id:'b'},
    {role:'assistant',content:'done'},{role:'user',content:'next'}];
  assert.deepEqual(safeCutPoints(m),[1,5,6]);
  m[1].tool_calls[1].id=m[4].tool_call_id='a';
  assert.deepEqual(safeCutPoints(m),[1,5,6],'a single receipt must not settle two calls with the same ID');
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
  const batch={role:'assistant',tool_calls:[missingCall('dup'),missingCall('dup')]};
  const answer={role:'tool',tool_call_id:'dup',content:'result'};
  for(const n of [1,2]) {
    const duplicate=await fixture(t,[...history(8),batch,...[answer,{...answer}].slice(0,n)]);
    duplicate.helpers.toolCallsSettled=()=>true;
    assert.equal(!!(await duplicate.run()),n===2,`duplicate batch with ${n} receipts`);
  }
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

test('repairing a missing latest input keeps earlier goals for recheck, not as active instructions',async t=>{
  const rows=history();rows[0].content='只在本地验证，禁止部署';
  const f=await fixture(t,rows);let original,previous;
  f.helpers.summarize=async input=>{
    const data=JSON.parse(input[1].content);previous=data.previous;
    const memory=JSON.parse(goodSummary(input));
    if(!previous){
      original=data.records.find(r=>r.role==='user').id;
      memory.state.goal=[{text:'禁止部署',sourceIds:[original]}];
    }
    return JSON.stringify(memory);
  };
  assert(await f.run());const cp=f.store.getEntry(f.store.getActiveLeaf()).checkpoint;
  assert.equal(cp.mode,'semantic');assert.equal(cp.memory.state.goal.length,1);
  assert(!cp.memory.state.goal[0].sourceIds.includes(original));
  assert(cp.memory.history.some(n=>n.text==='Earlier goal (recheck): 禁止部署'&&n.sourceIds[0]===original));
  f.bridge.messages.push(...history(5));assert(await f.run());assert.deepEqual(previous,cp.memory);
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
const deliveryPair = (i,unresolved=['review pending']) => {
  const id=`task-${i}`, callId=`delivery-${i}`, args={id,summary:'report '+i+': '+'evidence '.repeat(170),artifacts:[{label:'output',path:`artifact-${i}.md`}],unresolved};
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
test('compact delivery history only expands a confirmed matching artifact directory',()=>{
  const pair=deliveryPair(2),call=pair[0].tool_calls[0].function;
  call.arguments=JSON.stringify({...JSON.parse(call.arguments),artifactDir:'results/review'});
  const entries=pair.map((message,i)=>({id:`1111111${i}`,message}));
  assert.equal(indexReceipts(entries)(entries).notes.length,0);
  pair[1].content=JSON.stringify({id:'task-2',submitted:true,artifactDir:'results/review'});
  const folded=indexReceipts(entries)(entries);
  assert.equal(folded.notes.length,1);assert.match(folded.notes[0].text,/results\/review\/artifact-2\.md/);
  const artifactDir='x'.repeat(150),artifacts=Array.from({length:8},(_,i)=>({label:'file',path:i+'.txt'}));
  pair[1].content=JSON.stringify({id:'task-2',submitted:true,artifactDir});
  call.arguments=JSON.stringify({id:'task-2',summary:'complete',artifactDir,artifacts:JSON.stringify(artifacts.map(a=>({...a,verified:true}))),unresolved:'[]'});
  const note=indexReceipts(entries)(entries).notes[0];
  assert(note);assert(note.text.includes(artifactDir));assert(note.text.includes(JSON.stringify(artifacts)));
  assert(!note.text.includes('"verified"'));
  const valid = JSON.parse(call.arguments);
  for (const bad of [{artifacts:[{path:'a.txt'}]}, {unresolved:[{}]}, {artifacts:[{label:'test',path:'../outside'}]}]) {
    call.arguments=JSON.stringify({...valid,...bad});
    assert.deepEqual(indexReceipts(entries)(entries).residual,entries);
  }
  call.arguments=JSON.stringify({...valid,artifacts:'not JSON'});
  assert.equal(indexReceipts(entries)(entries).notes.length,0);
  const status={id:'task-2',state:'completed',revision:3};
  call.name='conversation_wait';call.arguments=JSON.stringify({targets:[{id:status.id}]});
  pair[1].content=JSON.stringify({reason:'changed',statuses:[status],results:[{...status,delivery:{summary:'complete',
    unresolved:[],artifacts:artifacts.map(a=>({...a,path:artifactDir+'/'+a.path}))}}]});
  const received=indexReceipts(entries)(entries).notes[0];
  assert(received);assert(received.text.includes(artifactDir));assert(received.text.includes(JSON.stringify(artifacts)));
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

test('identical unresolved receipts across assignments retain only current sources on restore', async t=>{
  const user=content=>({role:'user',content}), issue=['check original evidence'];
  const rows=[user('retired assignment'),...deliveryPair(0,issue),user('new assignment'),
    ...deliveryPair(1,issue),...deliveryPair(2,issue),...deliveryPair(3,[]),...deliveryPair(4,[]),...deliveryPair(5,[]),user('steer')];
  const f=await fixture(t,rows), entries=f.store.getHistoryEntries(), prefix=entries.slice(0,-1);
  const {notes,residual}=indexReceipts(prefix)(prefix);
  const memory=withReceipts(fallbackMemory(residual),notes);
  await f.store.appendCompaction(entries.at(-1).id,10000,{version:1,sourceLeaf:f.store.getActiveLeaf(),mode:'fallback',memory,
    diagnostics:{target:4000,estimatedAfter:3200,inputTokens:0,elapsedMs:0,omittedRecords:0}});
  const store=new SessionStore(f.file), context=assignmentHistory(s=>s==='retired assignment'?'task-0':undefined,store);
  const view=projectAssignments(store.buildMessages(),{inputs:2,...context});
  const issues=JSON.parse(view[0].content.split('\n')[5]).history.filter(item=>item.text.includes(issue[0]));
  assert.equal(issues.length,1,'merge repeated receipts only within the active input');
  assert.deepEqual(issues[0].sourceIds.sort(),entries.slice(4,8).map(e=>e.id).sort());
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
  const oversized=indexReceipts(rows)(rows);
  assert.equal(oversized.residual.length,2,'do not truncate a long blocker list into a workflow fact');
  const fallback=withReceipts(fallbackMemory(oversized.residual),oversized.notes);
  for(const issue of JSON.parse(fn.arguments).unresolved) {
    const note=fallback.history.find(n=>n.text.includes(issue));
    assert(note,'oversized deliveries must not silently lose unresolved items on fallback');
    assert.deepEqual(note.sourceIds,rows.slice(0,2).map(e=>e.id));
    assert(note.text.includes('task-0') && note.text.length<=900);
  }
  assert.equal(indexReceipts(rows)(rows.slice(1)).notes.length,3,'never project an orphan tool result');
  const t={id:'T',revision:1,state:'completed'},d={summary:'ready',artifacts:[],unresolved:[]};
  const wait = (targets,extra={})=>{
    const pair=[{id:'a',message:{role:'assistant',tool_calls:[{id:'q',function:{name:'conversation_wait',arguments:JSON.stringify({targets})}}]}},
      {id:'b',message:{role:'tool',tool_call_id:'q',content:JSON.stringify({reason:'changed',results:[{...t,delivery:d}],statuses:[t],...extra})}}];
    return indexReceipts(pair)(pair).residual.length;
  };
  assert.equal(wait([t]),0);assert.equal(wait([t,{id:'other'}]),2);assert.equal(wait([t],{attention:[{id:'urgent'}]}),2);
  const issues=Array.from({length:8},(_,i)=>i+'🟠'.repeat(299));
  const pair=[{id:'11111110',message:{role:'assistant',tool_calls:[{id:'q',function:{name:'conversation_wait',arguments:JSON.stringify({targets:[t]})}}]}},
    {id:'11111111',message:{role:'tool',tool_call_id:'q',content:JSON.stringify({reason:'changed',results:[{...t,delivery:{...d,unresolved:issues}}],statuses:[t]})}}];
  const received=indexReceipts(pair)(pair);
  assert.deepEqual(received.residual,pair);
  const recovery=withReceipts(fallbackMemory(received.residual),received.notes);
  for(const issue of issues) assert(recovery.history.some(n=>n.text.includes(issue) && n.text.length<=900));
  assert.equal(indexReceipts(pair)(pair.slice(0,1)).notes.length,0);
});
test('a full receipt history cannot displace open work on a correction',()=>{
  let prior=emptyMemory();
  prior.state.blockers=[{text:'check permission',sourceIds:['blocked']}];
  prior.state.open=[{text:'verify result',sourceIds:['pending']}];
  const ids=new Set(['blocked','pending','steer']);
  for(let batch=0;batch<5;batch++) {
    const rows=Array.from({length:3},(_,i)=>deliveryPair(3*batch+i, batch+i===0 ? ['first issue'] : []))
      .flat().map((message,i)=>({id:`b${batch}-${i}`,message}));
    for(const row of rows) ids.add(row.id);
    const {residual,notes}=indexReceipts(rows)(rows);
    prior=withReceipts(fallbackMemory(residual,prior),notes,prior);
  }
  assert.equal(prior.history.length,SUMMARY_LIMITS.maxItemsPerArray);
  const correction=fallbackMemory([{id:'steer',message:{role:'user',content:'Continue with staging'}}],prior);
  const memory=withReceipts(correction,[],prior);
  assert.deepEqual(memory.history.filter(h=>h.text.startsWith('Earlier ')).map(h=>h.sourceIds),[['blocked'],['pending']]);
  assert.deepEqual([...memory.state.blockers,...memory.state.open],[]);
  assert(memory.history.includes(prior.history[0]),'keep the latest receipt');
  assert.deepEqual(memory.history.find(h=>h.text.includes('first issue'))?.sourceIds,['b0-0','b0-1']);
  assert(validateCheckpointMemory({mode:'fallback',version:1,memory},ids));
  const many=emptyMemory(), last=prior.history[0];
  many.state.blockers=Array.from({length:12},(_,i)=>({text:`check ${i}`,sourceIds:[`b${Math.floor(i/3)}-${2*(i%3)}`]}));
  many.history=[last,{text:'assistant (unverified): previous',sourceIds:['blocked']}];
  const active=fallbackMemory([{id:'steer',message:{role:'user',content:'continue'}},
    {id:'pending',message:{role:'assistant',content:'in progress'}}],many);
  assert(validateCheckpointMemory({mode:'fallback',version:1,memory:active},ids));
  const merged=withReceipts(active,[],many);
  assert(merged.history.includes(last));
  assert(merged.history.some(h=>h.text.includes('in progress')));
  assert.deepEqual(merged.history.filter(h=>h.text.startsWith('Earlier blockers')).map(h=>h.sourceIds),
    many.state.blockers.slice(-9).map(h=>h.sourceIds));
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

test('a fallback rotates stale state, carries the latest input across tool-only cuts and repairs legacy notes on restore',async t=>{
  const user=content=>({role:'user',content});
  const f=await fixture(t,[user('Old unrelated scope'),{role:'assistant',content:'old plan'},user('更正：只审查新版，禁止发布'),...readRun().slice(1)]);
  const entries=f.store.getHistoryEntries(), old=emptyMemory();
  old.state.goal.push({text:'Old goal',sourceIds:[entries[0].id]});
  old.state.next.push({text:'Old next',sourceIds:[entries[1].id]});
  const now=entries[2].id;
  await f.store.appendCompaction(entries[6].id,20000,{version:1,sourceLeaf:f.store.getActiveLeaf(),mode:'fallback',memory:old,
    diagnostics:{target:4000,estimatedAfter:3200,inputTokens:0,elapsedMs:0,omittedRecords:0}});
  const reopened=new SessionStore(f.file), view=reopened.buildBranchWithIds();
  const notes=JSON.parse(view.messages[0].content.split('\n')[5]);
  assert.deepEqual(notes.state.goal[0].sourceIds,[now]);assert.deepEqual(notes.state.next,[]);
  assert.deepEqual(reopened.getEntry(reopened.getActiveLeaf()).checkpoint.memory,old,'repair does not mutate historical evidence');
  f.bridge.messages=view.messages;f.capture.resetTo(view.entryIds);
  for(let i=0;i<3;i++){
    f.bridge.messages.push(...readRun().slice(1));
    assert(await compactWithHistory(f));
    const cp=f.store.getEntry(f.store.getActiveLeaf()).checkpoint;
    assert.deepEqual(cp.memory.state.goal[0].sourceIds,[now]);assert.match(cp.memory.state.goal[0].text,/禁止发布/);
    assert.deepEqual(cp.memory.state.next,[]);
    assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
  }
  let supplied;
  f.helpers.summarize=async input=>{supplied=JSON.parse(input[1].content);return goodSummary(input)};
  f.bridge.messages.push(...history(4));assert(await compactWithHistory(f,'manual'));
  assert.deepEqual(supplied.previous.state.goal[0].sourceIds,[now]);
});

test('a copied legacy fallback is repaired on cold restore without changing its journal or reviving a closed assignment',async t=>{
  const user=content=>({role:'user',content});
  const f=await fixture(t,[user('retired assignment'),{role:'assistant',content:'old report'},user('Current correction'),{role:'assistant',content:'tail'}]);
  const entries=f.store.getHistoryEntries(), old=emptyMemory();
  old.state.goal.push({text:'Old goal',sourceIds:[entries[0].id]});
  await f.store.appendCompaction(entries[3].id,10000,{version:1,sourceLeaf:f.store.getActiveLeaf(),mode:'fallback',memory:old,
    diagnostics:{target:4000,estimatedAfter:3200,inputTokens:0,elapsedMs:0,omittedRecords:0}});
  const [summary]=f.store.buildMessages();
  const lines=summary.content.split('\n');lines[5]=JSON.stringify(old);
  const legacy={...summary,content:lines.join('\n')};
  const [stored]=await f.store.appendMessages([legacy,user('follow up')],f.store.getRootId());
  const reopened=new SessionStore(f.file), raw=reopened.buildMessages();
  assert.equal(raw[0].content,summary.content);
  assert.equal(reopened.getEntry(stored).message.content,legacy.content);
  const view=projectAssignments(raw,{inputs:1,...assignmentHistory(s=>s==='retired assignment'?'retired-id':undefined,reopened)});
  assert(!view[0].content.includes('retired assignment'));assert(view[0].content.includes('Current correction'));
});

test('archiving a mixed-source semantic goal cannot leave only a superseded one',async t=>{
  const user=content=>({role:'user',content});
  const f=await fixture(t,[user('old ordinary'),user('retired assignment'),user('current correction'),{role:'assistant',content:'tail'}]);
  const e=f.store.getHistoryEntries(), memory=emptyMemory();
  memory.state.goal=[{text:'stale goal',sourceIds:[e[0].id]},{text:'mixed',sourceIds:[e[1].id,e[2].id]}];
  await f.store.appendCompaction(e[3].id,10000,{version:1,sourceLeaf:f.store.getActiveLeaf(),mode:'semantic',memory,
    diagnostics:{target:4000,estimatedAfter:3200,inputTokens:0,elapsedMs:0,omittedRecords:0}});
  const view=projectAssignments(f.store.buildMessages(),{inputs:1,...assignmentHistory(s=>s==='retired assignment'?'retired-id':undefined,f.store)});
  const notes=JSON.parse(view[0].content.split('\n')[5]);
  assert.deepEqual(notes.state.goal.map(g=>g.sourceIds),[[e[2].id]]);
  assert(!view[0].content.includes('retired assignment'));
});

test('repeated fallbacks do not crowd a previous blocker out with ordinary logs',()=>{
  const old=emptyMemory();
  old.state.blockers=['verify access','check approval','confirm receipt'].map((text,i)=>({text,sourceIds:['before'+i]}));
  old.state.open=[{text:'verify staging',sourceIds:['staging']}];
  let notes=fallbackMemory([{id:'current',message:{role:'user',content:'check new files'}}],old);
  for(let i=0;i<3;i++) notes=fallbackMemory(Array.from({length:4},(_,j)=>({id:`log${i}-${j}`,message:{role:'tool',content:'ordinary output'}})),notes);
  assert(notes.history.some(row=>row.text.includes('verify access')));assert.equal(notes.state.blockers.length,0);
  notes=fallbackMemory([{id:'steer',message:{role:'user',content:'continue checking the same files'}}],notes);
  assert.deepEqual(notes.state.goal[0].sourceIds,['steer']);
  assert.deepEqual([...notes.state.open,...notes.state.blockers],[]);
  assert.deepEqual(notes.history.filter(h=>/^Earlier (open|blockers) /.test(h.text)).map(h=>h.sourceIds),
    [['before0'],['before1'],['before2'],['staging']]);
});

test('ambiguous read ids cannot lend a different file name to a source',()=>{
  const tool_calls=['a.ts','b.ts'].map(path=>({id:'dup',function:{name:'read_files',arguments:JSON.stringify({files:[{path}]})}}));
  const entries=[{role:'assistant',tool_calls},...['first','second'].map(content=>({role:'tool',tool_call_id:'dup',content}))]
    .map((message,i)=>({id:`item${i}`,message}));
  const body=JSON.parse(summaryInput(entries,undefined,4096,true).messages[1].content);
  assert.deepEqual(body.records.slice(1).map(r=>r.text),['first','second']);
});

test('compact input pins user corrections ahead of repetitive evidence and pairs native read digests by call id',()=>{
  const rows=readRun();
  rows.splice(1,0,{role:'user',content:'更正：禁止发布'+'文'.repeat(600)},{role:'user',content:'Proceed with analysis'});
  const entries=rows.map((message,i)=>({id:`item${i}`,message}));
  const input=summaryInput(entries,undefined,2500,true), wire=JSON.parse(input.messages[1].content);
  assert(input.usable && input.inputTokens<=2500);
  assert(input.allowedIds.has('item1') && input.allowedIds.has('item2'));
  assert(wire.records.some(r=>r.id==='item1' && r.text.includes('禁止发布')));
  const result=wire.records.at(-1);assert.equal(result.id,entries.at(-1).id);assert.match(result.text,/source-26\.js/);
  assert(!result.text.includes('source-27.js'));
  const locked=[{id:'older',message:{role:'user',content:'o'.repeat(1900)}},entries[1],{id:'recent',message:{role:'user',content:'r'.repeat(1900)}},
    {id:'latest',message:{role:'user',content:'z'.repeat(20500)}}];
  const view=renderMemory(locked,emptyMemory(),'fallback',{chars:24000,currentId:'latest'});
  assert(view.includes('禁止发布') && view.includes('z'.repeat(20500)));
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

test('visible summary progress extends the idle deadline but never the absolute limit',async t=>{
  const f=await fixture(t,history(),{timeoutMs:120});
  const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
  let endless=false,diagnostic;
  f.helpers.diagnostic=event=>diagnostic=event;
  f.helpers.summarize=async(input,max,signal,onRun,onText)=>{
    const timer=setInterval(onText,25);
    try {
      if(endless) await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}));
      else await delay(160);
      return goodSummary(input);
    } finally {clearInterval(timer)}
  };
  assert(await f.run());assert.equal(f.store.getEntry(f.store.getActiveLeaf()).checkpoint.mode,'semantic');
  endless=true;f.bridge.messages.push(...history(6));
  assert(await f.run());assert.equal(f.store.getEntry(f.store.getActiveLeaf()).checkpoint.diagnostics.reason,'summary-timeout');
  assert.equal(diagnostic.summaryWait,'hard-limit');assert(diagnostic.firstTextMs>=0 && diagnostic.firstTextMs<diagnostic.summaryMs);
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

test('shallow tool-only checkpoints coalesce in backoff, not at explicit thresholds or near the prompt limit', async t => {
  const {requestBudget} = await import('../dist/history/compaction-strategy.js');
  for (const mode of ['explicit','near-limit','manual','overflow']) {
    const f = await fixture(t, history(4));
    let attempts = 0;
    f.helpers.summarize = async () => { attempts++; throw Error('offline'); };
    assert(await f.run());
    f.bridge.messages.push(...history(3));
    assert(await f.run());
    assert.equal(attempts, 2);
    f.bridge.messages.push({role:'assistant',tool_calls:[{id:'r',type:'function',function:{name:'read_files',arguments:'{}'}}]},
      {role:'tool',tool_call_id:'r',content:'x'.repeat(14000)});
    await f.capture.flush();
    const leaf = f.store.getActiveLeaf();
    // A long fixed prefix and a single large result leave little evictable history.
    const compact = (estimate, thresholdRatio, reason='auto') => {
      const budget = requestBudget({messages:f.bridge.messages,contextWindow:60000,thresholdRatio});
      return f.run({target:budget.target,request:{reason,budget:{...budget,estimate}}});
    };
    assert.equal(await compact(39000),null);
    assert.equal(f.store.getActiveLeaf(),leaf);
    assert.equal(attempts,2);
    if (mode === 'explicit') assert(await compact(39000,0.85));
    else if (mode === 'near-limit') assert(await compact(42000));
    else assert(await compact(39000,undefined,mode));
    assert.equal(f.bridge.messages.at(-1).tool_call_id,'r');
    assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
  }
});

async function compactWithHistory(f, reason='auto', target) {
  const measure = () => requestBudget({messages:f.bridge.messages,contextWindow:32768,modelMaxTokens:8192,toolPreviews:true});
  const budget=measure();
  return f.run({target:target??budget.target,request:{reason,budget,measureAfter:()=>measure().estimate}});
}

function readRun(count=14) {
  const rows=[{role:'user',content:'Compare all source files; do not edit.'}];
  for(let i=0;i<count;i++) {
    const calls=[2*i,2*i+1].map(n=>({id:`r${n}`,type:'function',function:{name:'read_file',arguments:JSON.stringify({path:`source-${n}.js`})}}));
    rows.push({role:'assistant',content:null,tool_calls:calls},...calls.slice().reverse().map(c=>({role:'tool',tool_call_id:c.id,content:c.id+' '+ 'x'.repeat(2940)})));
  }
  return rows;
}

test('automatic cuts use projected task offsets once and preserve the latest tool batch after a restart',async t=>{
  const old=Array.from({length:24},(_,i)=>[{role:'user',content:`old dispatch ${i}`},
    {role:'assistant',content:`earlier report ${i}`}]).flat();
  const f=await fixture(t,[...old,...readRun()]);
  let calls=0;
  const previous=text=>{calls++;return text.startsWith('old dispatch ') ? 'past-id' : undefined};
  const context={inputs:1,...assignmentHistory(previous,f.store)};
  const wire=()=>previewToolResults(projectAssignments(f.bridge.messages,context));
  const measure=()=>requestBudget({messages:wire(),contextWindow:32768,modelMaxTokens:8192,toolPreviews:true});
  const budget={...measure(),assignment:context};
  const stats=await f.run({target:budget.target,request:{reason:'auto',budget,measureAfter:()=>measure().estimate}});
  assert(stats && stats.after<=budget.target);
  assert(calls<=4*24,'do not rescan older assignments for every cut');
  const projected=wire(), checkpoint=f.store.getEntry(f.store.getActiveLeaf()).checkpoint;
  assert(Math.abs(checkpoint.diagnostics.estimatedAfter-stats.after)<32,'projection and actual budget diverged');
  assert.doesNotMatch(JSON.stringify(projected),/old dispatch/);
  assert.match(projected[0].content,/earlier report 23/);
  assert.match(projected[0].content,/do not edit/);
  assert.deepEqual(projected.slice(-3),readRun().slice(-3));
  const reopened=new SessionStore(f.file);
  assert.deepEqual(projectAssignments(reopened.buildMessages(),{inputs:1,...assignmentHistory(previous,reopened)}),projected);
});

test('only default automatic summaries can use bounded slack; explicit budgets and oversized summaries stay strict',async t=>{
  for(const [reason,ratio,items,elastic] of [['auto',undefined,4,true],['manual',undefined,4,false],['overflow',undefined,4,false],['auto',.85,4,false],['auto',undefined,9,false]]){
    const rows=[{role:'user',content:'仅限本地验证，禁止发布。'}],unit={role:'assistant',content:'details '.repeat(600)};
    const overhead=15500, count=Math.ceil((178000-overhead)/estimateContextTokens([unit],true));
    for(let j=0;j<count;j++)rows.push({...unit,content:j+':'+unit.content});
    rows.push({role:'user',content:'继续前面的验证。'});
    const f=await fixture(t,rows);let log;f.helpers.diagnostic=x=>log=x;
    f.helpers.summarize=async input=>{
      const id=JSON.parse(input[1].content).records.at(-1).id, memory=emptyMemory();
      memory.state.open=Array.from({length:items},()=>({text:'检查结果待核实。'.repeat(100),sourceIds:[id]}));return JSON.stringify(memory);
    };
    const measure=()=>estimateContextTokens(f.bridge.messages,true)+overhead;
    const budget=requestBudget({messages:rows,contextWindow:272000,modelMaxTokens:65536,codex:true,toolPreviews:true,thresholdRatio:ratio});
    budget.estimate=measure();budget.shouldCompact=budget.estimate>budget.threshold;
    const result=await f.run({target:budget.target,request:{reason,budget,measureAfter:measure}});
    assert(result);assert.equal(log.summaryFit,elastic?'elastic':'budget');assert.equal(log.mode,elastic?'semantic':'fallback');
    assert(log.summaryOverTarget>0);assert(result.after<=budget.target+(elastic?1024:0));
    assert.match(f.bridge.messages[0].content,/禁止发布/);assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
  }
});

test('large default Codex read runs can reach 55% without crossing a failed read or user boundary',async t=>{
  async function run(options={},change){
    const rows=readRun(110);change?.(rows);
    const f=await fixture(t,rows);let log;f.helpers.diagnostic=x=>log=x;
    const measure=()=>requestBudget({contextWindow:200000,modelMaxTokens:40000,messages:f.bridge.messages,codex:true,toolPreviews:true,...options});
    const budget=measure();assert(budget.shouldCompact);
    const result=await f.run({target:budget.target,request:{reason:'auto',budget,measureAfter:()=>measure().estimate}});
    assert(result);assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
    assert.match(f.bridge.messages[0].content,/do not edit/);
    return {result,log};
  }
  const strict=await run({thresholdRatio:.85});assert.equal(strict.log.adaptiveTarget,undefined);
  const auto=await run();assert.equal(auto.log.adaptiveTarget,88000);
  assert(auto.result.after<=88000 && auto.result.after>=85952);assert(auto.result.evictedCount>strict.result.evictedCount);
  for(const change of [a=>a[strict.result.evictedCount+1].content='Error: failed',
    a=>a.splice(strict.result.evictedCount,0,{role:'user',content:'New restriction: stop after the current read'})]){
    const safe=await run({},change);assert.equal(safe.log.adaptiveTarget,undefined);assert(safe.result.evictedCount<=strict.result.evictedCount);
  }
});

test('automatic source-only cuts avoid a model call, preserve paired reads, source ids and original output',async t=>{
  const f=await fixture(t,readRun());let calls=0;f.helpers.summarize=async input=>{calls++;return goodSummary(input)};
  const phases=[];f.helpers.progress=phase=>{phases.push(phase);throw Error('unavailable UI')};
  const stats=await compactWithHistory(f);assert(stats && stats.after<=14745);assert.equal(calls,0);
  assert.deepEqual(phases,['compacting','checkingContext']);
  const cp=f.store.getEntry(f.store.getActiveLeaf()).checkpoint;
  assert.equal(cp.diagnostics.reason,'read-only-history');assert.equal(cp.diagnostics.inputTokens,0);
  assert.match(f.bridge.messages[0].content,/do not edit/);assert.match(f.bridge.messages[0].content,/source-\d+\.js/);
  assert.equal(f.bridge.messages[1].tool_calls.length,2);
  const reopened=new SessionStore(f.file);assert.deepEqual(reopened.buildMessages(),f.bridge.messages);
  const note=cp.memory.history.find(x=>x.text.startsWith('tool:'));
  assert.equal(createHistoryReader(()=>reopened)({id:note.sourceIds[0]}).text,reopened.getEntry(note.sourceIds[0]).message.content);
});

test('a long first request gets a semantic pass before subsequent cuts can excerpt it',async t=>{
  const rows=readRun();rows[0].content='p'.repeat(1500)+'retain our project scope'+'q'.repeat(1500);
  const f=await fixture(t,rows);let calls=0;
  f.helpers.summarize=async input=>{calls++;return goodSummary(input)};
  assert(await compactWithHistory(f));assert.equal(calls,1);
  assert.equal(f.store.getEntry(f.store.getActiveLeaf()).checkpoint.mode,'semantic');
  assert(JSON.stringify(f.bridge.messages).includes(rows[0].content));
});

test('successive local read cuts keep decisions and unresolved work from the semantic checkpoint',async t=>{
  const f=await fixture(t,[{role:'user',content:'Check without writing'},{role:'assistant',content:'Prior decision. '.repeat(6000)},...readRun().slice(1)]);
  let calls=0;
  const decisions=Array.from({length:5},(_,i)=>`Prior decision ${i}`);
  f.helpers.summarize=async input=>{
    calls++;const note=JSON.parse(goodSummary(input));
    note.history=decisions.map(text=>({text,sourceIds:note.history[0].sourceIds}));return JSON.stringify(note);
  };
  assert(await compactWithHistory(f));assert.equal(calls,1);
  for(let n=0;n<2;n++) {
    f.bridge.messages.push(...readRun().slice(1));
    assert(await compactWithHistory(f));assert.equal(calls,1);
    const cp=f.store.getEntry(f.store.getActiveLeaf()).checkpoint;
    assert.equal(cp.diagnostics.reason,'read-only-history');
    assert.deepEqual(cp.memory.history.map(it=>it.text).filter(text=>text.startsWith('Prior decision')),decisions);
    assert.match(cp.memory.state.open[0].text,/移动端验证尚未执行/);
    assert.deepEqual(new SessionStore(f.file).buildMessages(),f.bridge.messages);
  }
});

test('a local read cut rotates only its own logs, not prior actions or tool-prefixed decisions',()=>{
  const call={id:'a',message:{role:'assistant',tool_calls:[{id:'w',function:{name:'edit_file'}}]}};
  const result={id:'b',message:{role:'tool',tool_call_id:'w',content:'write declined'}};
  const literal={id:'literal',message:{role:'tool',content:'[source read] write declined'}};
  const old=emptyMemory();
  old.history.push({text:'tool: [source read] write declined',sourceIds:['literal']},
    {text:'tool: [source read] result',sourceIds:['read']});
  const recovered=recoverMemory(old,[literal,{id:'read',message:{role:'tool',content:'result'}}]);
  const rotated=fallbackMemory([],recovered,true);
  assert.deepEqual(rotated.history.map(n=>n.sourceIds),[['literal']],'check old markers against their original tool output');
  assert.equal(old.history[0].text,'tool: [source read] write declined');
  let memory=fallbackMemory([call,result,literal]);
  memory.history.push({text:'tool: pending verification',sourceIds:['b']});
  for(const cycle of ['first','second']) {
    const entries=readRun().slice(1).map((message,i)=>({id:cycle+i,message}));
    memory=fallbackMemory(entries,memory,true);
    assert(memory.history.some(note=>note.text==='tool: write declined'));
    assert(memory.history.some(note=>note.text==='tool: pending verification'));
    assert(memory.history.some(note=>note.sourceIds.includes('literal') && note.text.includes('[source read] write declined')),
      'ordinary tool output cannot mark itself as a disposable read trace');
    assert(memory.history.some(note=>note.sourceIds[0].startsWith(cycle)));
  }
  assert(!memory.history.some(note=>note.sourceIds[0].startsWith('first')));
  memory=fallbackMemory([{id:'c',message:{role:'tool',content:'next action'}}],memory);
  assert(memory.history.some(note=>note.text==='tool: write declined'));
  assert.equal(memory.history.at(-1).text,'tool: next action');
});

test('a long run of short requests is bounded with explicit gaps and prioritizes older corrections',()=>{
  const rows=Array.from({length:1000},(_,i)=>({id:'item'+i,message:{role:'user',content:`Turn ${i}: `.padEnd(600,'a')}}));
  rows[55].message.content='更正：禁止发布';
  const budget={chars:14745,currentId:'item999'};
  const result=renderMemory(rows,emptyMemory(),'fallback',budget);
  assert(result.length<18000);assert.match(result,/更正：禁止发布/);
  const records=JSON.parse(result.split('\n')[3]);
  let n=0;
  for(const r of records){
    if(r.omittedInputs){assert.equal(r.fromId,rows[n].id);n+=r.omittedInputs;assert.equal(r.throughId,rows[n-1].id);}
    else assert.equal(r.text,rows[n++].message.content);
  }
  assert.equal(n,rows.length);assert.equal(records[0].id,'item0');assert.equal(records.at(-1).id,'item999');
});

test('a tight quote budget cannot hide a short correction behind three long ordinary turns',()=>{
  const messages=['x'.repeat(1900),'更正：禁止发布','继续','y'.repeat(1900),'z'.repeat(1900)];
  const rows=messages.map((content,i)=>({id:String(i),message:{role:'user',content}}));
  const rendered=renderMemory(rows,emptyMemory(),'fallback',{chars:4096,currentId:'4'});
  assert(rendered.includes(messages[1]));assert(rendered.includes(messages[4]));
});

test('later corrections in a long specification survive dense earlier constraints',()=>{
  const content='must '.repeat(2000)+'x'.repeat(900)+'更正：禁止发布'+'z'.repeat(900);
  const rows=[{id:'prior',message:{role:'user',content}}];
  const result=renderMemory(rows,emptyMemory(),'fallback',{chars:4096});
  assert(result.includes('更正：禁止发布'));assert(result.length<5000);
  const gap='x'.repeat(1400);
  rows[0].message.content=[gap,'必须且务必检查','禁止写盘','仅限本地',gap].join(gap);
  const distinct=renderMemory(rows,emptyMemory(),'fallback',{chars:4096});
  assert.match(distinct,/必须且务必检查.*禁止写盘.*仅限本地/);
});

test('dense policy material cannot crowd out the next turn or starve the summary input',()=>{
  const text='START '+('must not deploy before confirmation. 禁止发布。'.repeat(1000))+' END';
  const rows=[{id:'11111111',message:{role:'user',content:text}}];
  assert(summaryInput(rows,undefined,2500,true).usable);
  const rendered=renderMemory(rows,emptyMemory(),'fallback',{chars:4096,currentId:'22222222'});
  assert(rendered.length<5000);assert.match(rendered,/START .* END/);assert.match(rendered,/"truncated":true/);
  assert(renderMemory(rows,emptyMemory(),'fallback',{chars:4096,currentId:'11111111'}).includes(text));
});

test('manual, corrected, mixed, error and multimodal runs still use semantic compaction',async t=>{
  for(const mode of ['manual','correction','mixed','decision','error','jsonError','image']) {
    const rows=readRun();
    if(mode==='correction')rows.splice(4,0,{role:'user',content:'Correction: do not rely on the first file.'});
    if(mode==='mixed')rows[1].tool_calls[1].function.name='bash';
    if(mode==='decision')rows[1].content='Needs manual review before proceeding';
    if(mode==='error')rows[2].content='Error: bad path';
    if(mode==='jsonError')rows[2].content='{"error":"ENOENT"}';
    if(mode==='image')rows[2].content=[{type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}];
    const f=await fixture(t,rows);let calls=0;f.helpers.summarize=async input=>{calls++;return goodSummary(input)};
    assert(await compactWithHistory(f,mode==='manual'?'manual':'auto'),mode);assert.equal(calls,1,mode);
  }
});

test('old pasted text is recoverable by id; constraint spans, corrections and current input survive reload',async t=>{
  const paste='FIRST 🧪'+'🧪'.repeat(4500)+'禁止部署或上传。'+'p'.repeat(10200)+'LAST';
  const recent='Current: '+'z'.repeat(4700)+'end';
  const src=Array.from({length:6},(_,i)=>[{role:'user',content:i===1?'更正：只允许离线检查':paste+i},{role:'assistant',content:'ok'}]).flat();
  src.push({role:'user',content:recent},...history(2).filter(m=>m.role==='assistant'));
  const f=await fixture(t,src);
  const first=f.store.getHistoryEntries()[0];
  assert.equal(summaryInput([first],undefined,2500,true).usable,true);
  let calls=0;f.helpers.summarize=async input=>{calls++;return goodSummary(input)};
  const stats=await compactWithHistory(f);
  assert(stats && stats.after<=14745);assert.equal(calls,1);
  const quote=f.bridge.messages[0].content;
  assert.match(quote,/"truncated":true/);assert.match(quote,/FIRST 🧪.*禁止部署或上传。.*LAST0/);
  assert.match(quote,/更正：只允许离线检查/);assert.doesNotMatch(quote,/[\uD800-\uDFFF]/u);
  assert(quote.includes(first.id));assert(JSON.stringify(f.bridge.messages).includes(recent));
  const reopened=new SessionStore(f.file);assert.deepEqual(reopened.buildMessages(),f.bridge.messages);
  const read=createHistoryReader(()=>reopened);
  let offset=0,original='';do {const page=read({id:first.id,offset});original+=page.text;offset=page.nextOffset;} while(offset!==null);
  assert.equal(original,paste+'0');
  assert(renderMemory([first],emptyMemory(),'fallback').includes(paste+'0'),'unchanged legacy checkpoint');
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
  const [next]=await f.store.appendMessages([{role:'user',content:'İ'.repeat(200)+'echo source again ΟΣ'}]);
  const search=reader({query:'ECHO SOURCE'});
  assert.equal(search.total,2);
  assert.match(search.entries[0].preview,/echo source again/);
  assert.equal(reader({query:'Σ'}).entries[0]?.id,next);
  f.store.setActiveLeaf(ids[0]);
  assert.equal(reader({query:'echo source'}).total,1);
  assert.throws(()=>reader({id:next}),/active branch/);
  f.store.setActiveLeaf(next);
  assert.equal(reader({query:'echo source',offset:1}).entries[0].id,ids[0]);
  const signal=AbortSignal.abort();
  assert.throws(()=>reader({query:'echo source'},undefined,{signal}),{name:'AbortError'});
  assert.equal((await tool.execute({query:'echo source'},undefined,{signal})).isError,true);
});

function largeResult() {
  const message={role:'tool',tool_call_id:'log',content:'HEAD'+'x'.repeat(15000)+'TAIL'};
  const preview=previewToolResults([{role:'assistant',tool_calls:[{id:'log',function:{name:'bash'}}]},message])[1];
  const toolResult=/"toolResult":"([a-f0-9]{64})"/.exec(preview.content)[1];
  return {message:{...message},query:{toolResult,limit:4}};
}

test('tool result recall checks newest live first and reuses only the visible history snapshot',()=>{
  const {message,query}=largeResult();
  let revision=0, reads=0;
  const older={get message(){assert.fail('must not map or inspect older entries')}};
  let entries=[older,{id:'last',message}];
  const store={getRevision:()=>revision,getHistoryEntries(){reads++;return entries}};
  const read=createHistoryReader(()=>store);
  const oldLive={role:'tool',get content(){assert.fail('must not hash older live outputs')}};
  assert.equal(read(query,[oldLive,message]).text,'HEAD');
  assert.equal(reads,0);
  assert.equal(read({limit:1}).entries[0].id,'last');
  const first=read(query,[{...message,content:'other'}]);
  assert.equal(first.text,'HEAD');
  assert.equal(read({...query,offset:first.nextOffset}).text,'xxxx');
  assert.equal(reads,1);
  entries=[{message},older,{message:{role:'assistant',content:'note'}},
    ...Array.from({length:4},()=>({message:{role:'tool',content:'other'}}))];revision++;
  assert.equal(read(query).text,'HEAD','an early source should not require hashing the whole middle');
  assert.equal(reads,2);
  entries=[{message:{...message,role:'assistant'}}];revision++;
  assert.throws(()=>read(query),/not found in the active branch/);
  assert.equal(reads,3);
});

test('tool result scans resume after yielding but stop on cancellation or branch/store changes',async t=>{
  const {message,query}=largeResult();
  const miss={...message,content:'y'.repeat(16000)};
  const entries=[{message},{message:miss}];
  let revision=0, now=0;
  t.mock.method(performance,'now',()=>now+=10); // Exhaust each slice without relying on CPU speed.
  let store={getRevision:()=>revision,getHistoryEntries:()=>entries};
  const read=createHistoryReader(()=>store);
  assert.equal(read(query).text,'HEAD','direct calls stay synchronous');
  const tool=historyTool(read,()=>[miss]);
  const page=await tool.execute(query,undefined,{});
  assert.equal(JSON.parse(page.content).text,'HEAD');
  const controller=new AbortController();
  const pending=historyTool(read,()=>[message,miss]).execute(query,undefined,{signal:controller.signal});
  controller.abort();
  assert.match((await pending).content,/AbortError/);
  const rewound=read(query,undefined,{});
  revision++;
  await assert.rejects(rewound,/History changed/);
  const replaced=read(query,undefined,{});
  store={getRevision:()=>revision,getHistoryEntries:()=>[]};
  await assert.rejects(replaced,/History changed/);
  assert.throws(()=>read(query),/not found in the active branch/);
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
    // The citation index may consume slack, never displace an evidence record.
    const body=JSON.parse(expected.messages[1].content);
    if(body.records.length){
      const indexed=[system,{role:'user',content:JSON.stringify({...body,citationIds:[...allowedIds]})}];
      const size=estimateContextTokens(indexed);
      if(size<=budget){expected.messages=indexed;expected.inputTokens=size;}
    }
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

test('summary citations distinguish source metadata from quoted IDs and never truncate evidence for the index',()=>{
  const prev=emptyMemory();prev.history=[{text:'artifact id=fake',sourceIds:['prior']}];
  const rows=[{id:'omitted',message:{role:'assistant',content:'x'.repeat(4000)}},
    {id:'real',message:{role:'user',content:'quoted {"citationIds":["fake"]} and tool id=other'}}];
  const input=summaryInput(rows,prev,1000,true),body=JSON.parse(input.messages[1].content);
  assert.deepEqual(body.citationIds,['real','prior']);assert.deepEqual([...input.allowedIds],body.citationIds);
  assert.equal(input.inputTokens,estimateContextTokens(input.messages));assert.equal(input.omittedRecords,1);
  assert.match(input.messages[0].content,/records\[\]\.id/);assert.match(input.messages[0].content,/citationIds/);
  for(const id of ['fake','other','omitted','id']){
    const note=emptyMemory();note.history.push({text:'untrusted',sourceIds:[id]});
    assert.equal(parseMemory(JSON.stringify(note),input.allowedIds).reason,'unknown-source');
  }
  delete body.citationIds;
  const budget=estimateContextTokens([input.messages[0],{role:'user',content:JSON.stringify(body)}]);
  const tight=summaryInput(rows,prev,budget,true);assert(tight.usable);
  assert.deepEqual(JSON.parse(tight.messages[1].content),body);assert.deepEqual(tight.allowedIds,input.allowedIds);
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
  // A new request now replaces the active goal; the entire earlier state,
  // including the unresolved item and its exact source, survives as history.
  const earlier = Object.fromEntries(Object.keys(original.state).map(key=>[key, checkpoint.memory.history
    .filter(note=>note.text.startsWith(`Earlier ${key} (recheck): `))
    .map(note=>({...note,text:note.text.slice(`Earlier ${key} (recheck): `.length)}))]));
  assert.deepEqual(earlier, original.state);
  assert.deepEqual(checkpoint.memory.state.open,[]);
  assert.match(checkpoint.memory.state.goal[0].text,/补充要求/);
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
