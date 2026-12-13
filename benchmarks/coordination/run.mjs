// Run against a compiled asHub checkout. No real providers, projects or workers.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { once, EventEmitter } from 'node:events';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';

const [directory, revision, samplesArg = '7'] = process.argv.slice(2);
const samples = Number(samplesArg);
assert(directory && ['baseline','candidate'].includes(revision) && Number.isInteger(samples) && samples > 0 && samples <= 20,
  'Usage: node benchmarks/coordination/run.mjs <built-checkout> baseline|candidate [samples]');
const root = path.resolve(directory), profile = await fs.mkdtemp(path.join(os.tmpdir(), 'ashub-coordinate-bench-'));
process.env.AGENT_SH_HOME = profile;
const imp = name => import(pathToFileURL(path.join(root,name)).href);
const nativeFetch = globalThis.fetch;
let origin, arm;
globalThis.fetch = (input, init) => {
  const url=new URL(input instanceof Request?input.url:input);
  if (url.origin !== origin) throw Error('Only the isolated local model fixture is allowed');
  return nativeFetch(input,init);
};
const names=Array.from({length:10},(_,i)=>`worker-${i+1}`);
const common = [
  'Inspect only the assigned synthetic fixture, under the same frozen input revision. Treat existing file data as reference; do not make edits or start additional work.',
  'Use the given case identifier without substituting a similar one. Compare the expected and observed values exactly; return an explicit incomplete result if either is unavailable.',
  'Return a brief observation, the stable evidence reference, and any unresolved item. Do not claim that a local observation proves another configuration.',
  'Read only your assigned specimen. Preserve all existing approvals, reporting boundaries, shared directory ownership, and final validation constraints.',
].join(' ');
const items=names.map((id,i)=>({id,requestKey:`independent-case-${i+1}`,message:`Check case ${i+1} and return the specific evidence reference.`}));
const calls=items.map(item=>({name:'conversation_send',args:{...item,message:common+'\n\n'+item.message}}));
const schedule={serial:calls.map(c=>[c]), parallel:[calls], batch:[[{name:'conversation_send_batch',args:{common,items}}]]};
const modelDelayMs=25;
const server=http.createServer(async(req,res)=>{
  try {
    let raw='';for await(const chunk of req) raw+=chunk;
    const payload=JSON.parse(raw);
    assert(arm && payload.model==='coord-fixture');
    const index=arm.bytes.length;
    arm.bytes.push(Buffer.byteLength(raw));
    const next=schedule[arm.mode][index];
    const delta=next?{tool_calls:next.map(({name,args},i)=>({index:i,id:`call-${index}-${i}`,type:'function',function:{name,arguments:JSON.stringify(args)}}))}:{content:'FIXTURE_DONE'};
    if (!payload.stream) throw Error('Fixture unexpected completion');
    await wait(modelDelayMs);
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    const base={id:'fixture',object:'chat.completion.chunk',created:1,model:'coord-fixture'};
    res.write(`data: ${JSON.stringify({...base,choices:[{index:0,delta,finish_reason:null}]})}\n\n`);
    res.end(`data: ${JSON.stringify({...base,choices:[{index:0,delta:{},finish_reason:next?'tool_calls':'stop'}]})}\n\ndata: [DONE]\n\n`);
  } catch(error) {
    if (arm) arm.error=error;
    if (!res.headersSent) res.writeHead(500);
    res.end('Unexpected fixture request');
  }
});
const json=value=>JSON.stringify(value);
const length=value=>Buffer.byteLength(json(value));
const sum=values=>values.reduce((a,b)=>a+b,0);
const latency=values=>{
  const sorted=[...values].sort((a,b)=>a-b), at=p=>Math.round(sorted[Math.max(0,Math.ceil(sorted.length*p)-1)]*100)/100;
  return {p50:at(.5),p95:at(.95)};
};
try {
  server.listen(0,'127.0.0.1');await once(server,'listening');
  origin=`http://127.0.0.1:${server.address().port}`;
  await fs.writeFile(path.join(profile,'settings.json'),json({defaultProvider:'fixture',providers:{fixture:{apiKey:'not-a-real-key',baseURL:origin+'/v1',defaultModel:'coord-fixture',models:['coord-fixture'],contextWindow:128000}},startupBanner:false}));
  const {AshBridge}=await imp('dist/bridges/ash.js');
  const {createConversationAccess}=await imp('dist/services/conversation-service.js');
  const {CollaborationTasks}=await imp('dist/collaboration.js');
  const {createHostAccess}=await imp('dist/services/host-service.js');
  const activate=(await imp('examples/extensions/project-management/index.mjs')).default;
  const modes=revision==='candidate'?['serial','parallel','batch']:['serial','parallel'];
  const results=Object.fromEntries(modes.map(mode=>[mode,[]]));
  const project={id:'project',name:'Fixture',cwd:profile,sessionIds:['lead',...names]};
  const projects={list:()=>[project]};
  const sessions=new Map(project.sessionIds.map(id=>[id,{id,kind:'agent',title:id,cwd:profile,bridge:{}}]));
  for(let i=0;i<=samples;i++)for(let j=0;j<modes.length;j++){
    const mode=modes[(i+j)%modes.length];
    arm={mode,bytes:[]};
    const tasksDirectory=path.join(profile,`${mode}-${i}`), tasks=new CollaborationTasks(tasksDirectory);
    const access=createConversationAccess('lead',{sessions,projects,tasks,tasksDirectory,withContextLock:async(_s,fn)=>fn(),
      submitQuery:async(_s,_q,_i,_r,before,taskId)=>{before();tasks.start(taskId);tasks.finish(taskId,'completed');return {queued:false};}});
    const bridge=new AshBridge({cwd:profile,provider:'fixture',model:'coord-fixture',conversationAccess:access,sessionId:`${mode}-${i}`});
    try {
      await bridge.ready();
      const start=performance.now();
      await bridge.submit('Send the ten independent fixture checks; do not run them again.');
      const ms=performance.now()-start;
      if (arm.error) throw arm.error;
      const input=(await bridge.snapshot()).messages;
      assert(input.some(m=>m.role==='assistant'&&json(m.content).includes('FIXTURE_DONE')));
      assert.equal(arm.bytes.length,schedule[mode].length+1);
      assert.deepEqual(tasks.list().map(s=>[s.recipientId,s.message,s.state]).sort(),calls.map(({args})=>[args.id,args.message,'completed']).sort());
      if(i)results[mode].push({ms,requests:arm.bytes.length,requestBytes:sum(arm.bytes),toolCalls:sum(schedule[mode].map(s=>s.length))});
    } finally {bridge.close();}
  }
  const roster=[project,{id:'outside',name:'Other fixture',cwd:profile,sessionIds:Array.from({length:45},(_,i)=>`other-${i}`)}];
  for(const id of roster[1].sessionIds)sessions.set(id,{id,title:id,kind:'agent',cwd:profile});
  let providerReads=0;
  sessions.get('lead').bridge.getModels=async()=>{providerReads++;return {models:Array.from({length:100},(_,i)=>({model:`fixture-model-${i}`,provider:'fixture',contextWindow:128000,thinkingLevels:['low','medium','high']}))};};
  const host=createHostAccess('lead',{sessions,projects:{list:()=>roster},describe:(s,groups)=>({id:s.id,title:s.title,cwd:s.cwd,busy:false,projectId:groups.find(p=>p.sessionIds.includes(s.id))?.id}),version:()=>({epoch:'fixture',revision:1})});
  const evidenceTasks=new CollaborationTasks(path.join(profile,'evidence-receipts')), bus=new EventEmitter(), tools=new Map(), disposals=[];
  let hostWaits=0;
  activate({services:{dataDirectory:path.join(profile,'workdb')},agent:{registerTool:t=>tools.set(t.name,t),registerInstruction(){}},bus,onDispose:f=>disposals.push(f),
    list:()=>['ashub:catalog','ashub:execute','ashub:collaboration:wait','ashub:collaboration:deliver'],
    call:(n,p)=>{if(n==='ashub:catalog')return host.catalog(p?.signal,p?.view);if(n==='ashub:collaboration:wait'){hostWaits++;return evidenceTasks.waitMany(p.targets,0,p.signal);}throw Error('Unexpected host call');}});
  const tool=async(name,args)=>{const r=await tools.get(name).execute(args,undefined,{signal:new AbortController().signal});assert.equal(r.exitCode,0,r.content);return JSON.parse(r.content);};
  const catalog=async args=>{const first=providerReads,v=await tool('project_management_catalog',args);return {value:v,bytes:length(v),providerReads:providerReads-first};};
  try {
    const full=await catalog({});
    let narrow, unchanged;
    if(revision==='candidate'){
      narrow=await catalog({view:'project'}); unchanged=await catalog({view:'project',ifRevision:narrow.value.revision});
      assert.deepEqual(narrow.value.conversations.map(m=>m.id),names);assert(unchanged.value.unchanged);
    }
    const work='evidence-fixture', steps=names.slice(0,4).map((member,i)=>({id:`s${i+1}`,member,output:`Evidence output ${i+1}`,criteria:`Check fixture ${i+1} source and exact field`}));
    await tool('project_work_plan',{work,goal:'Compare receipt collection without changing review decisions.',steps});
    for(const step of steps){
      const brief=await tool('project_work_brief',{work,step:step.id});
      const task=evidenceTasks.create('lead',step.member,brief.send.message,brief.send.message);
      bus.emit('agent:tool-started',{name:'conversation_send',toolCallId:step.id,rawInput:brief.send});
      bus.emit('agent:tool-completed',{toolCallId:step.id,exitCode:0,rawOutput:json({taskId:task.id,recipientId:step.member})});
      evidenceTasks.start(task.id);evidenceTasks.deliver(task.id,step.member,{summary:`Fixture ${step.id} has the expected field.`,artifacts:[{label:'evidence',path:`reports/${step.id}.json`}],unresolved:[]});
      evidenceTasks.finish(task.id,'completed');
    }
    const started=performance.now();hostWaits=0;
    let reads, statuses;
    if(revision==='candidate'){
      const view=await tool('project_work_status',{work,view:'evidence'});reads=[view];
      statuses=view.evidence.map(x=>{assert.equal(x.materialState,'provided');return {step:x.step,revision:x.taskRevision,summary:x.material.summary,artifacts:x.material.artifacts};});
    }else{
      reads=[];for(const step of steps)reads.push(await tool('project_work_status',{work,step:step.id}));
      statuses=reads.map(x=>({step:x.step.id,revision:x.host.status.revision,summary:x.host.result.delivery.summary,artifacts:x.host.result.delivery.artifacts}));
    }
    const evidence={toolCalls:reads.length,hostWaits,bytes:sum(reads.map(length)),ms:Math.round((performance.now()-started)*100)/100};
    assert.deepEqual(statuses,steps.map(s=>{const task=evidenceTasks.list().find(t=>t.recipientId===s.member);return {step:s.id,revision:task.revision,summary:`Fixture ${s.id} has the expected field.`,artifacts:[{label:'evidence',path:`reports/${s.id}.json`}]};}));
    for (const step of (await tool('project_work_status',{work})).steps)assert.equal(step.state,'awaiting_review');
    const compact=entry=>entry&&{bytes:entry.bytes,providerReads:entry.providerReads};
    const dispatch=Object.fromEntries(Object.entries(results).map(([k,v])=>[k,{
      requests:v[0].requests,toolCalls:v[0].toolCalls,requestBytesP50:latency(v.map(x=>x.requestBytes)).p50,ms:latency(v.map(x=>x.ms)),
    }]));
    console.log(json({revision,samples,modelDelayMs,fixtureResults:'all exact; no auto-accept',dispatch,
      catalog:{full:compact(full),project:compact(narrow),unchanged:compact(unchanged)},evidence}));
  } finally {for(const f of disposals)f();}
} finally {
  globalThis.fetch=nativeFetch;
  server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
  await fs.rm(profile,{recursive:true,force:true});
}
