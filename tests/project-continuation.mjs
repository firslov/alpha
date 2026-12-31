import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Continuation } from '../examples/extensions/project-management/continuation.mjs';
import activate from '../examples/extensions/project-management/index.mjs';
import { EventEmitter } from 'node:events';
import { recordPlan, workflow } from '../examples/extensions/project-management/work.mjs';
import { ExtensionMessages } from '../dist/services/extension-messages.js';
import { sharedActivities } from '../dist/services/plugin-activities.js';
function fixture(t, projectPolicy=false, seed=true) {
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'continuation-'));let now=100000,busy=false;const sent=[];let control=new AbortController();
 const host={sessions:[{instanceId:'owner',kind:'agent',title:'Coordinator',isProcessing:false},{instanceId:'member',kind:'agent',title:'Member'}],projects:[{id:'p',name:'Project',sessionIds:['owner','member']}]};
 const tasks=[{id:'task',sourceId:'owner',recipientId:'member',state:'running',revision:1}];
 const messageFile=path.join(dir,'messages.json');const port={target:id=>id==='owner'?{title:'Coordinator',binding:'one',projectId:host.projects[0]?.id}:undefined,
 busy:()=>busy,dispatch:async(d,before,settled)=>{before();sent.push({d,settled});}};
 if(projectPolicy){
  port.canManageWorkflows=id=>id==='plugin';
  port.workflowTarget=(id,projectId)=>id==='owner'&&host.projects.find(p=>p.id===projectId&&p.sessionIds.includes(id)) ? JSON.stringify(['one',host.projects[0].cwd]) : undefined;
 }
 let messages=new ExtensionMessages(messageFile,port,()=>now),api=messages.bind('plugin',control.signal,projectPolicy),hints=[];
 const services={dataDirectory:dir,messages:api,host:{snapshot:()=>structuredClone(host)},collaboration:{snapshot:()=>structuredClone(tasks),subscribe:()=>()=>{}},activities:{replace:v=>hints=v}};
 let app=new Continuation(services,{now:()=>now,delay:100});
 const plan={spec:{goal:'Test exact scope'},goal:'Test exact scope',steps:[{id:'build',member:'member',output:'file',criteria:'test',dependsOn:[],attempts:[{id:'attempt',taskId:'task'}]},{id:'check',member:'member',dependsOn:['build'],attempts:[]}]};
 const save=()=>app.db.prepare('INSERT INTO work VALUES(?,?,?,?) ON CONFLICT(project,owner,name) DO UPDATE SET data=excluded.data').run('p','owner','work',JSON.stringify(plan));if(seed)save();
 const authorize=(name='work')=>{const row=app.view().rows.find(row=>row.title===name),a=row.actions[0];const p=app.prepare(a.id,a.values);const id=messages.approve('plugin',messages.prepare('plugin',p.authorization));p.execute(id);return id;};
 const advance=(ms=31000)=>{now+=ms;app.tick();};
 t.after(()=>{app.stop();messages.close();control.abort();fs.rmSync(dir,{recursive:true,force:true});});
 const hostRestart=(checkpoint,{faulted=false}={})=>{
  app.stop();messages.prepareShutdown();control.abort();
  if(faulted)assert.throws(()=>messages.close(),/persistence/);
  else {messages.close();messages.finishShutdown();}
  if(checkpoint)fs.writeFileSync(messageFile,checkpoint.store);
  control=new AbortController();messages=new ExtensionMessages(messageFile,port,()=>now);api=messages.bind('plugin',control.signal,projectPolicy);services.messages=api;
  app=new Continuation(services,{now:()=>now,delay:100});if(checkpoint)app.save(checkpoint.record);app.tick();
 };
 return {get app(){return app},host,tasks,plan,save,authorize,advance,get messages(){return messages},get api(){return api},get signal(){return control.signal},services,messageFile,sent,hostRestart,get hints(){return hints},busy:v=>{busy=v;host.sessions[0].isProcessing=v},restart:()=>{app.stop();app=new Continuation(services,{now:()=>now,delay:100});app.tick();}};
}
test('only an approved current wake gets a fresh evidence snapshot; it never accepts a step',async t=>{
 const f=fixture(t),dispose=[],handlers=new Map();
 activate({services:f.services,bus:new EventEmitter(),onDispose:fn=>dispose.push(fn),define:(k,v)=>handlers.set(k,v),
  agent:{registerInstruction(){},registerTool(){}},list:()=>['ashub:catalog','ashub:execute','ashub:collaboration:wait','ashub:collaboration:deliver'],
  call:async(name,args)=>{
   if(name==='ashub:catalog')return {currentId:'owner',currentProjectId:'p',conversations:[{id:'member',projectId:'p'}]};
   assert.equal(name,'ashub:collaboration:wait');assert.equal(args.waitMs,0);
   return {statuses:f.tasks,results:[{...f.tasks[0],delivery:{summary:'Evidence only',artifacts:[],unresolved:[]}}]};
  }});
 t.after(()=>dispose.forEach(fn=>fn()));
 const load=handlers.get('project:continuation-snapshot');
 const frontier=handlers.get('project:task-frontier');
 const links=[{work:'work',attempt:'attempt'}];
 assert.deepEqual(await frontier({links}),[{work:'work',state:'active',round:undefined,steps:[['build','dispatched'],['check','waiting']]}]);
 assert.deepEqual(await frontier({links:[{work:'work',attempt:'stale'}]}),[]);
 // The last settlement remains the sole current receipt until round 2 starts dispatching.
 const original=structuredClone(f.plan);
 f.plan.spec.iteration={reviewStep:'check',maxRounds:3,confirmations:2};
 f.plan.iteration={round:2,streak:1,state:'active',history:[{round:1,outcome:'met',attempt:'settle'}]};
 f.plan.steps[0].attempts=[];f.save();
 const settled={links:[{work:'work',attempt:'settle'}]};
 assert.deepEqual(await frontier(settled),[{work:'work',state:'active',round:2,steps:[['build','ready'],['check','waiting']]}]);
 f.plan.steps=original.steps;f.save();assert.deepEqual(await frontier(settled),[]);
 delete f.plan.iteration;f.plan.spec=original.spec;f.save();
 assert.equal(f.sent.length,0);
 await assert.rejects(frontier({links,signal:AbortSignal.abort()}),/abort/i);
 f.authorize();Object.assign(f.tasks[0],{state:'completed',terminal:true,revision:2});f.advance();f.advance();await f.messages.pump();
 const {d}=f.sent[0];
 assert.equal(await load({...d,message:'工作流 work 有待处理状态。先用 project_work_status'}),undefined);
 assert.equal(await load({...d,key:d.key+'x'}),undefined);
 f.tasks[0].revision=3;
 const result=await load(d);
 assert.equal(result.evidence[0].taskRevision,3);assert.equal(result.evidence[0].material.summary,'Evidence only');
 assert.deepEqual(result.ready,[]);assert.equal(f.plan.steps[0].attempts[0].review,undefined);
 f.tasks[0].receiptPersisted=false;assert.equal(await load(d),undefined);
 delete f.tasks[0].receiptPersisted;f.app.save({...f.app.records()[0],enabled:false});assert.equal(await load(d),undefined);
});
test('new plans follow their coordinator without switches, and a stop cannot re-arm them',async t=>{
 const f=fixture(t,true),scope={projectId:'p'},board=()=>f.app.view(0,scope,false,true);
 assert(!board().actions.some(a=>a.id.startsWith('policy-')));
 for(const id of ['policy-setup','policy-confirm','policy-off','enable','pause'])assert.throws(()=>f.app.prepare(id,{owner:'owner'},scope));
 assert.deepEqual(f.api.workflowPolicies(),[]);assert.deepEqual(f.app.records(),[]);
 const insert=f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)');
 const plan=(label,part)=>({ ...structuredClone(f.plan),autoContinue:true,generation:randomUUID(),createdAt:100001,
  steps:[{...structuredClone(f.plan.steps[0]),...part}],goal:label });
 insert.run('p','owner','draft',JSON.stringify(plan('draft',{attempts:[]})));
 insert.run('p','owner','local',JSON.stringify(plan('local',{executor:{kind:'python'}})));
 insert.run('p','owner','ordinary',JSON.stringify(plan('ordinary',{})));
 const fresh=f.app.db.prepare('SELECT data FROM work WHERE name=?'),grant=()=>f.app.records()[0];
 f.advance();assert.equal(f.app.records().length,1);assert(grant());
 f.tasks[0].state='completed';f.advance();f.advance();
 const wake=grant().pending.key;
 assert.match(f.api.lookup(wake).message,/工作流 ordinary/);
 assert.equal(f.api.lookup(wake).state,'queued');
 assert(board().rows.every(row=>row.actions.every(a=>a.id==='stop-work')));
 f.messages.stopTarget('owner');
 await f.messages.pump();assert.equal(f.sent.length,0);assert.equal(f.api.lookup(wake).state,'cancelled');
 f.advance();f.advance();
 assert.equal(f.app.records().length,1);assert.equal(grant().enabled,false);
 assert.equal(JSON.parse(fresh.get('ordinary').data).steps[0].attempts[0].review,undefined);
});

test('default enrollment respects stops before the first tick and only wakes for successful local receipts',async t=>{
 const f=fixture(t,true,false);
 const insert=f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)');
 const local=(name,createdAt,state)=>insert.run('p','owner',name,JSON.stringify({
  ...f.plan,autoContinue:true,generation:randomUUID(),createdAt,
  steps:[{id:'review',executor:{kind:'subagent'},dependsOn:[],attempts:[{id:name,localReceipt:{state,result:'fixture'}}]},
   ...(name==='verified-receipt'?[{id:'sibling',member:'member',dependsOn:[],attempts:[{id:'done',taskId:'task',review:{decision:'blocked',block:{scope:'step'}}}]}]:[])]}));
 local('before-stop',99999,'completed');f.messages.stopTarget('owner');
 f.advance();assert.deepEqual(f.app.records(),[]);
 local('failed',100001,'failed');f.advance();assert.deepEqual(f.app.records(),[]);
 local('verified-receipt',100002,'completed');f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,1);assert.match(f.sent[0].d.message,/工作流 verified-receipt.*不启动本地步骤/);
});

test('default enrollment recovers an already admitted receipt without enrolling a prepared draft or resending',async t=>{
 const f=fixture(t,true),scope={projectId:'p'};
 assert.equal(f.app.records().length,0);
 const d=dispatchFixture(f);Object.assign(f.plan,{autoContinue:true,createdAt:100001,generation:randomUUID()});f.save();
 f.advance();assert.equal(f.app.records().length,0,'a prepared key by itself is not a started workflow');
 d.accept('completed');d.lookup({state:'accepted',receipt:{...d.receipt,projectId:'another'}});
 f.advance();assert.equal(f.app.records().length,0,'a differently scoped receipt must not arm a workflow');
 d.lookup({state:'accepted',receipt:d.receipt});
 f.advance();assert.equal(d.stored().taskId,d.receipt.taskId);
 assert.equal(f.api.authorization(f.app.records()[0].grantId).revoked,false);assert.equal(d.stored().review,undefined);
 f.advance();await f.messages.pump();await f.messages.pump();
 assert.equal(f.tasks.length,1);assert.equal(f.sent.length,1);assert.match(f.sent[0].d.message,/1 项待验收/);
});

test('a confirmed rate-limit rejection keeps the original wake intent and approval',async t=>{
 const f=fixture(t),grant=f.authorize();f.tasks[0].state='completed';f.advance();f.advance();
 await f.messages.pump();assert.equal(f.sent.length,1);
 const {d:previous,settled}=f.sent[0];settled('completed');
 f.plan.steps[0].attempts[0].review={decision:'accepted'};f.save();f.advance(0);
 // An older ledger wrote the clock before the host durably admitted the wake.
 const stale=f.app.records()[0];stale.lastAt=previous.createdAt-5;f.app.save(stale);
 f.advance(29995);
 const {pending,enabled}=f.app.records()[0];
 assert.equal(enabled,true);assert.equal(pending.retryAt,previous.createdAt+30000);
 assert.equal(f.api.lookup(pending.key),undefined);assert.equal(f.api.authorization(grant).used,1);
 f.hostRestart();assert.equal(f.app.records()[0].pending.key,pending.key);
 f.advance(4);assert.equal(f.api.lookup(pending.key),undefined);
 f.advance(1);await f.messages.pump();await f.messages.pump();
 assert.equal(f.sent.length,2);assert.equal(f.sent[1].d.key,pending.key);assert.equal(f.api.authorization(grant).used,2);
 assert.equal(f.api.authorization(grant).revoked,false);
});

test('a default project wake is delivered once and distinguishes queued from running',async t=>{
 const f=fixture(t,true),scope={projectId:'p'};
 assert.equal(f.app.records().length,0);
 const plan={...structuredClone(f.plan),autoContinue:true,generation:randomUUID(),createdAt:100001};
 f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p','owner','fresh',JSON.stringify(plan));
 f.tasks[0].state='completed';f.advance();f.advance();
 const row=()=>f.app.view(0,scope,false,true).rows.find(r=>r.title==='fresh');
 assert.equal(row().status,'等待协调者空闲');assert.equal(row().primaryAction,'stop-work');
 await f.messages.pump();await f.messages.pump();
 assert.equal(f.sent.length,1);assert.match(f.sent[0].d.message,/工作流 fresh/);
 assert.equal(row().status,'正在协调处理');
 f.sent[0].settled('completed');f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,1,'no progress is not a reason to wake again');
 assert.equal(f.app.records()[0].state,'stalled');
});

test('stop durably flags an outstanding task before cancellation and clears it only on confirmation',t=>{
 const f=fixture(t),scope={projectId:'p'};
 f.plan.steps[0].attempts[0].requestKey='original-key';f.save();
 const read=()=>JSON.parse(f.app.db.prepare("SELECT data FROM work WHERE name='work'").get().data);
 let during;
 f.services.collaboration.stopWorkflowTask=()=>{during=read();return 'ended';};
 const stop=f.app.view(0,scope,false,true).rows[0].actions.find(a=>a.id==='stop-work');
 f.app.prepare(stop.id,stop.values,scope).execute(undefined,scope);
 assert.equal(during.closure.state,'stopped');
 assert.equal(during.closure.unconfirmedStops,1,'a restart here must warn that the task may still run');
 assert.equal(read().closure.unconfirmedStops,undefined);
});

test('stop and automatic replacement are durable, plan-specific and preserve existing reviews',t=>{
 const f=fixture(t),scope={projectId:'p'},board=()=>f.app.view(0,scope,false,true);
 f.plan.steps[0].attempts[0].requestKey='original-key';f.plan.generation=randomUUID();f.save();
 const other=structuredClone(f.plan);other.generation=randomUUID();other.steps[0].attempts=[{id:'other-attempt',taskId:'other-task',requestKey:'other-key'}];
 f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p','owner','other',JSON.stringify(other));
 f.tasks.push({id:'other-task',sourceId:'owner',recipientId:'member',state:'running'});
 const stopped=[];f.services.collaboration.stopWorkflowTask=({taskId})=>{stopped.push(taskId);return 'unconfirmed';};
 const quick={...scope,viewKey:'quick-current-0'},list=f.app.readProjectView(quick);
 assert.equal(list.viewKey,quick.viewKey);assert.equal(list.selection,undefined);
 const clear=list.rows.find(r=>r.title==='work').actions.find(a=>a.id==='clear-work');
 const pending=f.app.prepare(clear.id,clear.values,quick);
 assert.equal(pending.preview.fields[0].value,'work');assert.deepEqual(stopped,[]);
 assert.throws(()=>f.app.prepare(clear.id,clear.values,{projectId:'another'}),/变化/);
 f.plan.steps[0].attempts[0].updated=true;f.save();
 assert.throws(()=>pending.execute(),/变化/);assert.deepEqual(stopped,[]);
 const stop=board().rows.find(r=>r.title==='work');assert.equal(stop.primaryAction,'stop-work');
 const a=stop.actions.find(a=>a.id==='stop-work');
 assert.throws(()=>f.app.prepare(a.id,a.values,{projectId:'another'}),/变化/);
 const stoppedView=f.app.prepare(clear.id,clear.values,quick).execute(undefined,quick);
 assert.equal(stoppedView.viewKey,'quick-current-0');
 assert.deepEqual(stoppedView.rows.map(r=>r.title),['other']);
 assert.match(stoppedView.note,/已停止 · work\n有 1 项已提交工作未能确认中断/);
 assert.deepEqual(stopped,['task']);assert.equal(f.tasks[1].state,'running');
 assert.deepEqual(board().rows.map(r=>r.title),['other']);
 const old=()=>f.app.view(0,scope,true,true).rows.find(r=>r.title==='work');
 assert.equal(old().status,'已停止');assert.match(old().detail,/未能确认中断/);
 f.restart();assert.equal(old().status,'已停止');
 other.steps[0].attempts[0].review={decision:'blocked',reason:'original scope'};
 f.app.db.prepare('UPDATE work SET data=? WHERE name=?').run(JSON.stringify(other),'other');
 assert.deepEqual(f.app.readProjectView(quick).rows[0].actions.map(a=>a.id),['clear-work']);
 const spec={goal:'replacement',steps:[{id:'check',executor:{kind:'subagent'},dependsOn:[]}]};
 recordPlan(f.app.db,['p','owner','replacement'],spec,new Map());
 assert.deepEqual(board().rows.map(r=>r.title),['replacement']);
 const data=JSON.parse(f.app.db.prepare('SELECT data FROM work WHERE name=?').get('other').data);
 assert.deepEqual(data.steps[0].attempts[0].review,{decision:'blocked',reason:'original scope'});
 const end=f.app.view(0,scope,true,true).rows.find(r=>r.title==='other');
 assert.equal(end.status,'已被接替');assert.match(end.detail,/接替计划：replacement/);
});

test('workflow progress counts each started plan once; precisely bound approvals take priority',async t=>{
 const f=fixture(t),db=f.app.db,insert=db.prepare('INSERT INTO work VALUES(?,?,?,?)');
 const step=f.plan.steps[0],copy=plan=>structuredClone(plan);
 const ready=copy(f.plan);ready.steps.forEach(s=>s.attempts=[]);
 insert.run('p','owner','optional',JSON.stringify(ready));
 const another=copy(f.plan);another.steps[0].attempts=[{id:'other-attempt',taskId:'other-task'}];
 insert.run('p','owner','active',JSON.stringify(another));
 f.tasks.push({id:'other-task',sourceId:'owner',recipientId:'member',state:'queued'});
 const history=copy(f.plan);history.steps.forEach(s=>s.attempts=[{id:'approved',review:{decision:'accepted'}}]);
 insert.run('p','owner','historical',JSON.stringify(history));
 const blocked=copy(f.plan);blocked.steps[0].attempts=[{id:'blocked-attempt',taskId:'blocked-task',review:{decision:'blocked'}}];
 insert.run('p','owner','blocked',JSON.stringify(blocked));
 let pending=[{conversationId:'member',requestId:'request-correct',taskId:'task',expiresAt:1_000_000},
  {conversationId:'member',requestId:'second-on-same-task',taskId:'task',expiresAt:2_000_000},
  {conversationId:'owner',requestId:'wrong-recipient',taskId:'task',expiresAt:1_000_000},
  {conversationId:'member',requestId:'different-task',taskId:'unrelated',expiresAt:1_000_000},
  {conversationId:'member',requestId:'not-running',taskId:'other-task',expiresAt:1_000_000},
  {conversationId:'member',requestId:'expired',taskId:'task',expiresAt:1},
  {conversationId:'member',requestId:'blocked-request',taskId:'blocked-task',expiresAt:1_000_000}];
 f.services.collaboration.workflowRequests=({projectId,owner})=>{assert.equal(projectId,'p');assert.equal(owner,'owner');return pending;};
 f.advance();
 const summary=()=>f.hints.find(x=>x.progress)?.progress;
 assert.deepEqual(summary(),{resourceId:'ashub-project-progress',running:1,confirmation:1,approvalSessions:[{sessionId:'member',count:1}]});
 assert.doesNotMatch(JSON.stringify(f.hints),/request-correct/);
 const hint=f.hints.find(h=>h.progress);
 assert.equal(hint.state,'confirmation');
 assert.match(hint.label,/work .*待确认\nblocked .*已阻塞\nactive .*运行中/);
 const view=f.app.view(0,{projectId:'p',locale:'en'},null,true);
 assert.equal(view.title,'Workflows');assert.equal(view.subtitle,'Project');
 assert.equal(view.rows[0].title,'work');assert.equal(view.rows[0].status,'Needs your confirmation');
 assert.equal(view.rows[0].conversationId,'member');assert.equal(view.rows[0].approvalRequestId,'request-correct');
 assert.equal(view.rows.filter(r=>r.approvalRequestId).length,1);
 assert.equal(f.sent.length,0);assert.deepEqual(f.app.records(),[]);
 pending=[];f.advance();assert.deepEqual(summary(),{resourceId:'ashub-project-progress',running:2,confirmation:0});
 f.tasks[0].state='completed';f.advance();assert.equal(summary().running,2,'completed but not accepted is still awaiting coordination');
 delete f.services.collaboration.workflowRequests;
 f.tasks[1].state='failed';step.attempts[0].review={decision:'accepted'};f.save();f.advance();
 assert.deepEqual(summary(),{resourceId:'ashub-project-progress',running:0,confirmation:0});
 assert.equal(f.hints.find(h=>h.progress).state,'blocked');
 assert.match(f.hints.find(h=>h.progress).label,/work · 已验收 1\/2 步/);
 assert.equal(f.sent.length,0);
});

test('remote projection has no approval identifier and reports only requests for its shared coordinator',t=>{
 const f=fixture(t), owner='a1b2c3';
 f.host.sessions.push({instanceId:owner,kind:'agent'});f.host.projects[0].sessionIds.push(owner);
 const plan=structuredClone(f.plan);
 plan.steps[0].attempts=[{id:'send',taskId:'remote-task'}];
 plan.steps.push({id:'local',executor:{kind:'python'},dependsOn:[],attempts:[{id:'local-attempt'}]});
 f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p',owner,'remote-plan',JSON.stringify(plan));
 f.tasks.push({id:'remote-task',sourceId:owner,recipientId:'member',state:'running'});
 const member={conversationId:'member',requestId:'hidden-member-request',taskId:'remote-task',expiresAt:500_000};
 const local={conversationId:owner,requestId:'owner-request',attemptId:'local-attempt',expiresAt:600_000};
 let requests=[member];
 f.services.collaboration.workflowRequests=()=>requests;
 const remote=()=>f.app.mobileProgress('p',owner);
 f.app.tick=()=>assert.fail('reading remote progress must not run the scheduler');
 assert.equal(remote().rows[0].status,'成员正在执行');
 const task=f.tasks.at(-1);
 task.state='queued';assert.equal(remote().rows[0].status,'成员任务排队中');
 task.state='completed';assert.equal(remote().rows[0].status,'待协调验收');
 task.receiptPersisted=false;assert.equal(remote().rows[0].status,'任务结果待核对');
 delete task.receiptPersisted;
 task.state='interrupted';assert.equal(remote().rows[0].status,'任务结果待核对');
 task.recipientId='other';assert.equal(remote().rows[0].status,'当前计划');
 task.recipientId='member';task.state='running';
 requests=[member,local];
 const v=remote();assert.equal(v.rows[0].status,'需在桌面确认');
 f.app.publish(new Map(),[]);
 const hints=f.hints.filter(h=>h.sessionId===owner);
 for(const members of [[owner],[owner,'member']]) {
  const visible=sharedActivities(hints,new Set(members));
  assert.equal(visible[0]?.progress.confirmation,1,'one plan is visible once even when its earliest approval is private');
  if(members.length===1)assert.doesNotMatch(JSON.stringify(visible),/member/);
 }
 assert.doesNotMatch(JSON.stringify(v),/hidden-member-request|owner-request|approvalRequestId|conversationId|delete-plans/);
 assert.deepEqual(v.rows[0].actions,[]);

 plan.steps=plan.steps.filter(step=>step.executor);
 const update=f.app.db.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=?');
 requests=[];update.run(JSON.stringify(plan),'p',owner,'remote-plan');
 assert.equal(remote().rows[0].status,'当前计划','an unconfirmed local attempt is not a result');
 plan.steps[0].attempts[0].localReceipt={state:'completed',result:'private-local-result'};
 const saved=JSON.stringify(plan);
 update.run(saved,'p',owner,'remote-plan');
 requests=[member,local];
 const ready=remote();
 assert.deepEqual(ready.progressPage,{current:1,ended:0});
 assert.deepEqual(ready.rows.map(({title,status,statusTone,actions})=>({title,status,statusTone,actions})),
   [{title:'remote-plan',status:'待协调验收',statusTone:'neutral',actions:[]}]);
 assert(ready.actions.every(a=>a.id==='browse'));
 assert.doesNotMatch(JSON.stringify(ready),/private-local-result|owner-request|hidden-member-request/);
 assert.equal(f.app.db.prepare('SELECT data FROM work WHERE project=? AND owner=? AND name=?').get('p',owner,'remote-plan').data,saved);
 assert.throws(()=>f.app.mobileProgress('another-project',owner),/协调对话已不可用/);
});

test('poll discovers other connections and reuses the idle plan cache; history-only panel is passive',t=>{
 const f=fixture(t),writer=new DatabaseSync(path.join(f.services.dataDirectory,'work.sqlite'));
 t.after(()=>writer.close());
 f.app.start();
 assert.equal(f.hints.find(h=>h.progress)?.progress.running,1,'first activation publishes without a panel read');
 f.plan.steps.forEach(s=>s.attempts=[]);f.save();
 f.advance();const cached=f.app.ledgerRows();
 const history=structuredClone(f.plan);
 history.steps.forEach(s=>s.attempts=[{id:'old',review:{decision:'accepted'}}]);
 const insert=writer.prepare('INSERT INTO work VALUES(?,?,?,?)');
 for(let i=0;i<75;i++)insert.run('p','owner',`history-${i}`,JSON.stringify(history));
 const parseRow=f.app.row.bind(f.app),parsed=[];
 f.app.row=row=>{parsed.push(row.name);return parseRow(row);};
 const afterHistory=f.app.ledgerRows();assert.notEqual(afterHistory,cached);assert.deepEqual(parsed,[]);
 f.app.save({id:'unrelated-checkpoint',retired:true});
 writer.exec("INSERT INTO receipts VALUES ('unrelated','receipt')");
 f.advance();assert.equal(f.app.ledgerRows(),afterHistory);assert.deepEqual(f.hints,[]);
 assert.deepEqual(parsed,[],'no historical row is hydrated on unrelated writes');
 const live=structuredClone(f.plan);live.steps[0].attempts=[{id:'submitted',taskId:'task'}];
 writer.prepare('UPDATE work SET data=? WHERE name=?').run(JSON.stringify(live),'work');
 f.advance();assert.equal(f.hints.find(h=>h.progress)?.progress.running,1);assert.notEqual(f.app.ledgerRows(),cached);
 live.steps.forEach(s=>s.attempts=[{id:'reviewed',review:{decision:'accepted'}}]);
 writer.prepare('UPDATE work SET data=? WHERE name=?').run(JSON.stringify(live),'work');
 f.advance();assert.deepEqual(f.hints,[]);
 f.app.tick=()=>assert.fail('project details must not run the scheduler');
 const pane=f.app.view(0,{projectId:'p'},null,true);
 assert.equal(pane.filters[1].active,true);assert(pane.rows.some(r=>r.title==='work'));assert.equal(pane.refresh,false);
});

test('passive views immediately reflect durable stop without changing the ledger or deletion key',async t=>{
 const f=fixture(t),grant=f.authorize();
 f.tasks[0].state='completed';f.advance();f.advance();await f.messages.pump();f.advance();
 const project={projectId:'p'},before=f.app.view(0,project,false,true).rows[0];
 assert.doesNotMatch(before.detail,/自动接续：/);assert.equal(before.status,'正在协调处理');
 const saved=JSON.stringify(f.app.records());
 f.messages.stopTarget('owner');
 assert.equal(f.api.authorization(grant).revoked,true);
 f.app.tick=()=>assert.fail('passive reading must not run the scheduler');
 assert.equal(f.app.view(0,{},false,true).rows[0].status,'已暂停');
 const row=f.app.view(0,project,false,true).rows[0];
 assert.doesNotMatch(row.detail,/自动接续：/);assert(!row.actions.some(a=>a.id==='pause'));
 assert.equal(row.selectionKey,before.selectionKey);
 assert.equal(JSON.stringify(f.app.records()),saved);
 assert.equal(f.sent.length,1);
});

test('paused automation does not hide a running sibling or label failed work as successful review',t=>{
 const f=fixture(t),grant=f.authorize();f.messages.stopTarget('owner');
 f.plan.steps[1].dependsOn=[];f.plan.steps[1].attempts=[{id:'sibling-attempt',taskId:'sibling'}];f.save();
 f.tasks[0].state='completed';
 f.tasks.push({id:'sibling',sourceId:'owner',recipientId:'member',state:'running'});
 const view=()=>f.app.view(0,{projectId:'p'},false,true).rows[0];
 assert.equal(view().status,'成员正在执行');assert.match(view().detail,/1 项待协调验收/);
 assert.doesNotMatch(view().detail,/自动接续：/);
 f.tasks[0].state='failed';assert.doesNotMatch(view().detail,/待协调验收/);
 f.tasks[1].state='cancelled';assert.equal(view().status,'任务结果待核对');
 assert.equal(f.api.authorization(grant).revoked,true);
});

test('idle continuation skips untracked plans and a panel refresh reuses one host snapshot',t=>{
 const f=fixture(t),read=f.services.host.snapshot, collaboration=f.services.collaboration.snapshot;
 let snapshots=0,tasks=0;
 f.services.host.snapshot=()=>{snapshots++;return read();};
 f.services.collaboration.snapshot=id=>{tasks++;return collaboration(id);};
 f.plan.steps[0].attempts=[];f.save();
 f.advance();assert.equal(snapshots,0);
 assert.equal(f.app.view(0,{projectId:'p'}).rows[0].status,'待派发');
 assert.equal(snapshots,1);assert.equal(tasks,0);
 f.authorize();snapshots=0;
 assert.equal(f.app.view(0,{projectId:'p'}).rows.length,1);
 assert.equal(snapshots,1);assert.equal(tasks,0);
});

test('existing workflows stay off; only user-confirmed grant enables continuation',t=>{
 const f=fixture(t);f.tasks[0].state='completed';f.advance();assert.equal(f.app.records().length,0);assert.equal(f.app.view().rows[0].status,'当前计划');
 f.authorize();f.advance();assert.equal(f.app.records()[0].state,'queued');assert.equal(f.sent.length,0);
});
test('retired review steps cannot be continued, even if the member ID now appears native',async t=>{
 const f=fixture(t);
 f.host.sessions[1].projectTaskProfile='inline-review';
 assert.equal(f.app.works()[0].membersValid,false);
 delete f.host.sessions[1].projectTaskProfile;
 assert.equal(f.app.works()[0].membersValid,true);
 f.plan.steps[1].mode='inline-review';f.plan.steps[1].autoReviewMaterial='old material';f.save();
 assert.equal(f.app.view().rows[0].actions.some(a=>a.id==='enable'),false);
 f.tasks[0].state='completed';f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,0);assert.equal(f.app.works()[0].plan.steps[1].attempts.length,0);
 // A completed receipt for a retired channel is not a pending review.
 f.plan.steps[0].attempts[0].reviewOnly=true;f.save();
 const progress=f.app.inspect(f.app.works()[0]);
 assert.deepEqual(progress.review,[]);assert.equal(progress.problem,null);
 f.advance();
 assert.deepEqual({badge:f.hints.find(h=>h.progress)?.progress,remote:f.app.mobileProgress('p','owner').rows[0].status},
   {badge:undefined,remote:'当前计划'});
 // An independent ordinary task still contributes its actual live status.
 f.plan.steps.push({id:'live',member:'member',dependsOn:[],attempts:[{id:'ordinary',taskId:'live-task'}]});
 f.tasks.push({id:'live-task',sourceId:'owner',recipientId:'member',state:'running'});f.save();f.advance();
 const mobile=f.app.mobileProgress('p','owner').rows[0];
 assert.equal(f.hints.find(h=>h.progress)?.progress.running,1);
 assert.equal(mobile.status,'成员正在执行');assert.doesNotMatch(mobile.detail,/待协调验收/);
});
test('combined review grants are rejected at preview and cancelled even after a clean restart',async t=>{
 const f=fixture(t),a=f.app.view().rows[0].actions[0],p=f.app.prepare(a.id,a.values);
 const inlineReviews=[{recipientId:'member',message:'legacy',requestKey:'legacy-key'}];
 assert.throws(()=>f.messages.prepare('plugin',{...p.authorization,inlineReviews}));
 const grant=f.authorize();f.tasks[0].state='completed';f.advance();f.advance();
 const record=f.app.records()[0],key=record.pending.key,store=JSON.parse(fs.readFileSync(f.messageFile));
 assert.equal(f.api.lookup(key).state,'queued');
 store.cleanShutdown=true;store.grants[grant].inlineReviews=inlineReviews;
 f.hostRestart({record,store:JSON.stringify(store)});await f.messages.pump();
 assert.equal(f.api.authorization(grant).revoked,true);assert.equal(f.api.lookup(key).state,'cancelled');
 assert.equal(f.sent.length,0);
});

test('project progress distinguishes a live local request from a lost sibling receipt and preserves approval priority',async t=>{
 const f=fixture(t,false,false),entered=Promise.withResolvers(),finish=Promise.withResolvers(),dispose=[];
 const work='parallel-local',signal=new AbortController().signal;
 let calls=0,requests=[];
 f.services.collaboration.workflowRequests=()=>requests;
 const run=workflow({services:f.services,bus:new EventEmitter(),onDispose:fn=>dispose.push(fn),
  list:()=>['ashub:catalog','ashub:work:run-local'],call:async(name,p)=>{
   if(name==='ashub:catalog')return {currentId:'owner',currentProjectId:'p',conversations:[{id:'owner',projectId:'p'}]};
   assert.equal(name,'ashub:work:run-local');calls++;
   if(p.executor.task==='lost')throw Error('missing synthetic receipt');
   entered.resolve(p.attemptId);return finish.promise;
  }});
 t.after(()=>dispose.forEach(fn=>fn()));
 await run('plan',{work,goal:'Compare local attempts',steps:['live','lost'].map(id=>({id,output:'summary',criteria:'verified',executor:{kind:'subagent',task:id}}))},signal);
 const lost=await run('run_local',{work,step:'lost'},signal);assert.equal(lost.state,'local_unconfirmed');
 const pending=run('run_local',{work,step:'live'},signal),id=await entered.promise;
 const row=locale=>f.app.readProjectView({projectId:'p',locale,viewKey:'current-0'}).rows.find(r=>r.title===work);
 try {
  const zh=row('zh'),en=row('en');
  assert.equal(zh.status,'本地请求处理中 · live');assert.match(zh.detail,/等待宿主返回/);
  assert.match(zh.detail,/本地执行未确认 · lost/);assert.equal(zh.primaryAction,'stop-work');
  assert.equal(en.status,'Local step in progress · live');assert.match(en.detail,/Local run not confirmed · lost/);
  requests=[{attemptId:id,conversationId:'owner',requestId:'approval-live',expiresAt:500000}];
  const prompt=row('en');assert.equal(prompt.status,'Needs your confirmation');
  assert.equal(prompt.approvalRequestId,'approval-live');assert.equal(prompt.conversationId,'owner');
  assert.match(prompt.detail,/original approval request/);assert.doesNotMatch(prompt.detail,/Wait for the host|not confirmed · live/);
 } finally {requests=[];finish.resolve({state:'completed',result:'private synthetic result'});await pending;}
 const after=row('zh');assert.equal(after.status,'本地步骤待验收 · live');
 assert.doesNotMatch(JSON.stringify(after),/private synthetic result/);
 await assert.rejects(run('run_local',{work,step:'lost',previousAttempt:lost.attempt},signal),/已确认未开始/);
 assert.equal(calls,2);assert.equal(f.sent.length,0);
});

test('automation does not wake the coordinator to start or review local steps',async t=>{
 const f=fixture(t);
 const step=f.plan.steps[0];delete step.member;step.executor={kind:'python',script:'local.py',roles:[]};step.attempts=[];f.save();
 f.authorize();f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,0);
 assert.equal(f.app.works()[0].membersValid,true);
 const row=()=>f.app.view(0,{projectId:'p'}).rows[0], rowId=row().rowId;
 assert.equal(row().status,'本地步骤待手动执行 · build');
 const check=async (attempt,status,hint)=>{
  step.attempts=[attempt];f.save();f.advance();f.advance();await f.messages.pump();
  assert.equal(f.sent.length,0);assert.equal(f.app.records()[0].pending,null);
  assert.equal(row().rowId,rowId);assert.equal(row().conversationId,'owner');
  assert.equal(row().status,`${status} · build`);assert.match(row().detail,hint);
 };
 await check({id:'local'},'本地执行未确认',/核查原尝试.*不要重跑/);
 f.restart();assert.equal(row().status,'本地执行未确认 · build');
 for(const [state,status,hint] of [
  ['not_started','本地步骤未开始',/明确请求重试.*仍需原有审批/],
  ['denied','本地执行审批未通过',/核查原审批/],
  ['unavailable','本地执行不可用',/检查宿主能力/],
  ['failed','本地执行失败',/检查失败回执/],
  ['timed_out','本地执行超时',/核查超时回执.*不要重跑/],
  ['cancelled','本地执行已取消',/可能的部分结果/],
  ['completed','本地步骤待验收',/按尝试编号验收/],
 ])await check({id:'local',localReceipt:{state}},status,hint);
 await check({id:'local',localReceipt:{state:'completed',result:'fixture'},review:{decision:'revise'}},'本地步骤需返工',/查看验收意见/);
 step.attempts.push({id:'successful-attempt',localReceipt:{state:'completed',result:'fixture'},review:{decision:'accepted'}});f.save();
 f.advance();f.advance();await f.messages.pump();assert.equal(f.sent.length,1);
});

test('project progress respects local dependencies and keeps regular dispatch status in a mixed plan',t=>{
 const f=fixture(t),local=f.plan.steps[1];
 delete local.member;local.executor={kind:'python'};f.save();
 const row=()=>f.app.view(0,{projectId:'p'}).rows[0];
 assert.equal(row().status,'成员正在执行');assert.doesNotMatch(row().detail,/本地步骤待手动执行/);
 f.plan.steps[0].attempts[0].review={decision:'accepted'};
 f.plan.steps.push({id:'member-check',member:'member',dependsOn:['build'],attempts:[]});f.save();
 assert.equal(row().status,'待派发');assert.match(row().detail,/本地步骤待手动执行 · check/);
});

test('changing the registered write root removes continuation controls and cancels a queued notice', async t=>{
 const f=fixture(t), group=f.host.projects[0], member=f.host.sessions[1];
 const root=path.resolve(f.services.dataDirectory,'project');
 group.cwd=member.cwd=root;f.plan.spec.writeRoot=root;
 f.plan.steps[0].writePaths=['src/file.js'];f.plan.steps[0].attempts=[];f.save();
 const grant=f.authorize();f.advance();f.advance();
 const key=f.app.records()[0].pending.key;
 group.cwd=member.cwd=path.join(root,'other');f.advance();
 assert.equal(f.api.lookup(key).state,'cancelled');
 assert.equal(f.api.authorization(grant).revoked,true);
 const row=f.app.view().rows[0];
 assert.deepEqual(row.actions,[]);assert.match(row.detail,/根目录/);
 await f.messages.pump();assert.equal(f.sent.length,0);
});

test('a declared read-only duty cancels queued continuation of write work', async t=>{
 const f=fixture(t), group=f.host.projects[0], member=f.host.sessions[1];
 const root=path.resolve(f.services.dataDirectory,'project');
 group.cwd=member.cwd=root;f.plan.spec.writeRoot=root;
 f.plan.steps[0].requiresWrite=true;f.plan.steps[0].attempts=[];f.save();
 f.authorize();f.advance();f.advance();
 const key=f.app.records()[0].pending.key;
 member.projectAccess='read-only';f.advance();
 assert.equal(f.api.lookup(key).state,'cancelled');
 await f.messages.pump();assert.equal(f.sent.length,0);
});

test('an old running workflow stays at the top and all SQLite workflows are pageable',async t=>{
 const f=fixture(t),grant=f.authorize();f.tasks[0].state='completed';f.advance();f.advance();await f.messages.pump();
 const insert=f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)');
 for(let i=1;i<=201;i++)insert.run('p','owner',`new-${i}`,JSON.stringify(f.plan));
 const navigate=a=>f.app.prepare(a.id,a.values).execute();
 const first=f.app.view();
 assert.equal(first.refresh,true);assert.equal(first.rows[0].title,'work');assert.equal(first.rows[0].status,'正在协调处理');
 assert.equal(first.rows[0].actions[0].id,'pause');
 const second=navigate(first.actions[0]),third=navigate(second.actions[1]);
 assert.deepEqual([first,second,third].map(v=>v.rows.length),[100,100,2]);
 assert.equal(new Set([first,second,third].flatMap(v=>v.rows.map(r=>r.title))).size,202);
 assert.equal(second.refresh,false);assert.equal(third.refresh,false);
 assert.deepEqual(navigate(third.actions[0]),second);
 assert.deepEqual(navigate(second.actions[0]),first);
 // Confirmation cancellation reuses the cached view; preparing an action must
 // not change the page or rely on a subsequent default (first-page) read.
 const a=third.rows[0].actions[0],preview=f.app.prepare(a.id,a.values);
 assert(preview.authorization);assert.equal(third.refresh,false);
 assert.deepEqual(f.app.view(),first);assert.deepEqual(navigate(second.actions[1]),third);
 const id=f.messages.approve('plugin',f.messages.prepare('plugin',preview.authorization));
 const after=preview.execute(id);
 assert.equal(after.refresh,false);assert.match(after.note,/3\/3/);
 assert.equal(f.app.view().rows[0].title,'new-2');
 f.app.prepare('pause',first.rows[0].actions[0].values).execute();
 assert.equal(f.api.authorization(grant).revoked,true);
 assert.equal(f.api.lookup(f.app.records().find(r=>r.grantId===grant).pending.key).state,'running');
});

function navigate(f,view,label,scope={}) {
 const ids=view.actions.map(a=>a.id);assert.equal(new Set(ids).size,ids.length);
 assert(ids.every(id=>/^[a-z][a-z0-9-]{0,79}$/.test(id)));
 const a=view.actions.find(a=>a.label===label);assert(a,`missing ${label}`);
 const prepared=f.app.prepare(a.id,a.values,scope);assert.equal(prepared.authorization,undefined);
 return prepared.execute();
}
function history(f,scope={}) {
 const view=f.app.view(0,scope);
 return navigate(f,view,view.actions.find(a=>a.label.startsWith('已结束（')).label,scope);
}

// Produce the closed ledger through the ordinary plan, receipt, settlement and
// replacement paths. Only the host responses and the project are synthetic.
async function restoreFixture(t,{legacy=false,wake=false}={}) {
 const f=fixture(t,!legacy,false),cwd=f.services.dataDirectory,dispose=[],calls=[];
 f.host.projects[0].cwd=cwd;
 for(const s of f.host.sessions)Object.assign(s,{cwd,projectId:'p'});
 const work='original',step='settle',scope={projectId:'p',viewKey:'quick-ended-0'},current={projectId:'p',viewKey:'current-0'};
 const signal=new AbortController().signal,roundResult={outcome:'progress',progressKey:'verified.input'};
 const run=workflow({services:f.services,bus:new EventEmitter(),onDispose:fn=>dispose.push(fn),agent:{getTools:()=>[]},
  list:()=>['ashub:catalog','ashub:work:run-local','ashub:work:reviewer','ashub:work:guard-dispatch','ashub:collaboration:dispatch-receipt','tool:execute','tool:conversation_send'],
  call:async(name,p)=>{
   if(name==='ashub:catalog')return {currentId:'owner',currentProjectId:'p',projects:f.host.projects,conversations:[]};
   assert.equal(name,'ashub:work:run-local');calls.push(p.attemptId);
   if(calls.length===4)return {state:'completed',result:JSON.stringify({roundResult:{outcome:'met'},
    checks:[{criterion:1,outcome:'met',observation:'reviewed',evidence:'original fixture'}]})};
   if(calls.length===1)return {state:'completed',result:JSON.stringify({roundResult,
    checks:[{criterion:1,outcome:'met',observation:'private observation',evidence:'private evidence'}]})};
   if(calls.length===2)return {state:'not_started',reason:'preflight'};
   return {state:'failed',diagnostic:{code:'subagent_failed',failed:[1]},usage:{calls:1}};
  }});
 t.after(()=>dispose.forEach(fn=>fn()));
 await run('plan',{work,goal:'Synthetic review',iteration:{reviewStep:step,maxRounds:2,confirmations:1},steps:[{
  id:step,executor:{kind:'subagent',agent:'reviewer',task:'Check synthetic input'},output:'evidence',
  criteria:[{initialState:'fixture',action:'inspect',expected:'verified'}]}]},signal);
 const initial=f.app.readProjectView(current).rows[0];
 const stop=initial.actions.find(a=>a.id==='stop-work'),enable=initial.actions.find(a=>a.id==='enable');
 if(wake)f.authorize(work);
 const first=await run('run_local',{work,step,round:1},signal);
 if(wake){f.advance();f.advance();await f.messages.pump();assert.equal(f.sent.length,1);}
 await run('review',{work,step,round:1,attempt:first.attempt,decision:'accepted',reason:'verified',roundResult,
  checks:[{criterion:1,outcome:'met',evidence:'private check'}],result:{key:'verified',version:'v1',evidence:'private index',replaces:null}},signal);
 const args={work,step,round:2};
 const early=await run('run_local',args,signal);
 const failed=await run('run_local',{...args,previousAttempt:early.attempt},signal);
 assert.equal(failed.state,'failed');
 await run('review',{...args,attempt:failed.attempt,decision:'blocked',reason:'private reason',block:{resumeWhen:'verify recovery'}},signal);
 const read=()=>JSON.parse(f.app.db.prepare('SELECT data FROM work WHERE project=? AND owner=? AND name=?').get('p','owner',work).data);
 const write=p=>f.app.db.prepare('UPDATE work SET data=? WHERE project=? AND owner=? AND name=?').run(JSON.stringify(p),'p','owner',work);
 const replace=(name,db=f.app.db)=>recordPlan(db,['p','member',name],read().spec,new Map([['owner',f.host.sessions[0]]]));
 const close=name=>{
  const a=f.app.readProjectView(current).rows.find(r=>r.title===name).actions.find(a=>a.id==='stop-work');
  f.app.prepare(a.id,a.values,current).execute(undefined,current);
 };
 const action=(s=scope,app=f.app)=>app.readProjectView(s).rows.find(r=>r.title===work)?.actions.find(a=>a.id==='restore-work');
 const prepare=(a=action(),s=scope,app=f.app)=>app.prepare(a.id,a.values,s);
 const oldStop=f.app.prepare(stop.id,stop.values,current);
 replace('successor');
 assert.equal(read().closure.state,'superseded');assert.equal(action(),undefined);
 close('successor');
 return {f,work,scope,current,read,write,replace,close,action,prepare,oldStop,stop,enable,run,args,calls};
}

test('desktop restores the same failed settlement for manual review, never a new plan or grant',async t=>{
 const {f,work,scope,read,action,prepare,run,args,calls}=await restoreFixture(t);
 const preserved=()=>['work_rounds','work_results','receipts','continuation'].map(table=>f.app.db.prepare(`SELECT * FROM ${table}`).all())
  .concat(f.app.db.prepare('SELECT * FROM work WHERE name<>?').all(work));
 const before=read(),other=preserved(),a=action();
 assert.equal(other[0].length,1);assert.equal(other[1].length,1);
 assert.match(a.label,/恢复/);assert.deepEqual(Object.keys(a.values).sort(),['id','token']);
 const en={projectId:'p',viewKey:'ended-0',locale:'en'};
 assert.match(action(en).label,/Restore/);
 assert(!f.app.view(0,{},true,true).rows.flatMap(r=>r.actions).some(a=>a.id==='restore-work'));
 assert(f.app.mobileProgress('p','owner','ended').rows.every(r=>!r.actions.length));
 const preview=prepare(a),english=prepare(action(en),en);
 assert.match(preview.preview.title,/补审/);assert.match(JSON.stringify(preview.preview),/第 2\/2 轮.*已用 2\/3.*不启动任务/);
 assert.match(english.preview.title,/manual review/);assert.match(JSON.stringify(english.preview),/Round 2\/2.*2\/3 attempts/);
 assert.deepEqual(Object.keys(preview).sort(),['execute','preview']);
 assert.doesNotMatch(JSON.stringify(preview),/private/);assert.deepEqual(read(),before);assert.deepEqual(preserved(),other);
 const result=preview.execute(undefined,scope);
 assert.equal(result.viewKey,'quick-current-0');assert.match(result.note,/未启动任务/);
 assert.equal(result.rows[0].title,work);assert.match(result.rows[0].status,/等待确认补审/);
 assert.deepEqual(result.rows[0].actions.map(a=>a.id),['clear-work']);
 const restored=read(),{closure,...prior}=before;
 const [{id,restoredAt,attempt,round,...archived}]=restored.restoredFrom;
 assert(id&&restoredAt);assert.equal(attempt,calls.at(-1));assert.equal(round,2);assert.deepEqual(archived,closure);
 assert.deepEqual(restored,{...prior,autoContinue:false,restoredFrom:restored.restoredFrom});
 assert.deepEqual(preserved(),other);assert.throws(()=>english.execute(undefined,en));assert.throws(()=>prepare(a));
 f.hostRestart();f.advance();f.advance();await f.messages.pump();
 assert.deepEqual(read(),restored);assert.deepEqual(preserved(),other);assert.equal(calls.length,3);assert.deepEqual(f.sent,[]);
 assert.match(f.app.readProjectView({...en,viewKey:'current-0'}).rows[0].status,/manual review/);
 const status=await run('status',{work});assert.equal(status.iteration.round,2);assert.deepEqual(status.steps.map(s=>s.state),['blocked']);
 assert.deepEqual((await run('status',args)).history,prior.steps[0].attempts);
 assert.match((await run('status',{...args,round:1})).history[0].localReceipt.result,/private evidence/);
 assert.equal(action(),undefined);
 const signal=new AbortController().signal;
 const final=await run('run_local',{...args,supplement:{attempt,resolution:'verified against original fixture'}},signal);
 assert.equal(final.state,'completed');assert.equal(calls.length,4);
 const review={...args,attempt:final.attempt,decision:'accepted',reason:'verified recovery',roundResult:{outcome:'met'},
  checks:[{criterion:1,outcome:'met',evidence:'original fixture'}]};
 const settled=await run('review',review,signal);assert.equal(settled.completed,true);
 assert.deepEqual(await run('review',review,signal),settled);
 assert.deepEqual(read().steps[0].attempts.slice(0,2),prior.steps[0].attempts);
 assert.equal(read().iteration.history.length,2);assert.equal(read().steps[0].attempts.length,3);
 assert.equal(read().steps[0].attempts[2].supplement.attempt,attempt);
 assert.deepEqual(f.sent,[]);
});

test('restore waits for the superseded workflow’s last admitted wake to settle',async t=>{
 const {f,action}=await restoreFixture(t,{legacy:true,wake:true});
 f.advance();assert.equal(action(),undefined);
 f.sent[0].settled('completed');f.advance();assert(action());
 assert.equal(f.sent.length,1);
});

test('restore is scoped to an idle project and rechecks the exact history card under the write lock',async t=>{
 const {f,scope,read,write,work,action,prepare,replace,close}=await restoreFixture(t);
 const a=action(),before=read(),owner=f.host.sessions[0],project=f.host.projects[0];
 for(const invalid of [{},{projectId:'other'},{...scope,viewKey:'quick-current-0'}]) {
  assert.throws(()=>prepare(a,invalid));assert.throws(()=>prepare(a).execute(undefined,invalid));
 }
 for(const values of [{...a.values,token:'bad'},{...a.values,autoContinue:true},{id:a.values.id}])assert.throws(()=>prepare({...a,values}));
 for(const patch of [{backendUnavailable:true},{projectWorker:true},{readOnlyContext:true},{projectAccess:'read-only'},
  {isProcessing:true},{projectId:'other'},{projectExternal:true},{cwd:path.join(project.cwd,'other')},{kind:'terminal'}]) {
  const pending=prepare(a),prior=structuredClone(owner);
  Object.assign(owner,patch);assert.equal(action(),undefined);assert.throws(()=>pending.execute(undefined,scope));
  for(const k of Object.keys(patch))delete owner[k];Object.assign(owner,prior);
 }
 const moved=prepare(a),cwd=project.cwd;
 owner.cwd=project.cwd=path.join(cwd,'new');assert.throws(()=>moved.execute(undefined,scope));owner.cwd=project.cwd=cwd;
 const detached=prepare(a);project.sessionIds.shift();assert.throws(()=>detached.execute(undefined,scope));project.sessionIds.unshift('owner');
 const other=new Continuation(f.services);t.after(()=>other.stop());
 const race=prepare(a);replace('racing',other.db);
 const rows=()=>other.db.prepare('SELECT * FROM work ORDER BY rowid').all();
 const concurrent=rows();assert.equal(action(),undefined);assert.throws(()=>race.execute(undefined,scope));
 assert.deepEqual(rows(),concurrent);assert.deepEqual(read(),before);
 // Leaving hides the successor but does not close it. Restoration promises not to change it.
 project.sessionIds.pop();
 assert.equal(action(),undefined);
 assert.throws(()=>race.execute(undefined,scope));assert.deepEqual(rows(),concurrent);
 project.sessionIds.push('member');close('racing');
 for(const change of [p=>p.generation=randomUUID(),p=>p.steps[0].attempts.at(-1).review.reason='changed']) {
  const pending=prepare(a),p=read();change(p);write(p);
  assert.throws(()=>pending.execute(undefined,scope));assert.deepEqual(read(),p);write(before);
 }
 const pending=prepare(a);
 f.app.db.exec(`CREATE TEMP TRIGGER fail_restore AFTER UPDATE ON work BEGIN SELECT RAISE(ABORT,'rollback restore'); END`);
 assert.throws(()=>pending.execute(undefined,scope),/rollback restore/);assert.deepEqual(read(),before);
 f.app.db.exec('DROP TRIGGER fail_restore');
 const parallel=prepare(action(scope,other),scope,other),old=prepare(a);
 f.restart();assert.throws(()=>old.execute(undefined,scope));assert.throws(()=>prepare(a));
 prepare().execute(undefined,scope);const restored=rows();assert.throws(()=>parallel.execute(undefined,scope));assert.deepEqual(rows(),restored);
 assert.equal(restored.filter(r=>r.name===work).length,1);
});

test('restore rejects anything except a reviewed, original single-reviewer failure within the existing limits',async t=>{
 const {f,scope,read,write,action,prepare}=await restoreFixture(t);
 const original=read(),a=action();assert(a);
 for(const mutate of [
  p=>delete p.generation,p=>p.closure.state='stopped',p=>delete p.closure,p=>p.closure.unconfirmedStops=1,
  p=>p.iteration.state='limited',p=>p.iteration.state='stalled',p=>p.iteration.state='completed',
  p=>p.iteration.round=3,p=>p.iteration.history=[],p=>p.iteration.history[0].repeated=true,
  p=>p.spec.iteration.reviewStep='another',p=>p.spec.goal='different',p=>p.steps.push(structuredClone(p.steps[0])),
  (p,s)=>s.executor.task='changed', (p,s)=>s.member='member',(p,s)=>s.reviewOnly=true,
  (p,s)=>{s.executor.parallel=p.spec.steps[0].executor.parallel=2;},
  (p,s)=>{s.criteria=p.spec.steps[0].criteria='text only';},
  (p,s)=>{delete s.executor.agent;delete p.spec.steps[0].executor.agent;},
  (p,s)=>s.attempts.unshift({id:'extra',localReceipt:{state:'not_started'}}),
  (p,s)=>delete s.attempts[0].localReceipt,(p,s)=>s.attempts.push({id:'later'}),
  (p,s,last)=>last.supplement={attempt:'previous'},(p,s,last)=>last.taskId='not-local',
  (p,s,last)=>delete last.review,(p,s,last)=>last.review.decision='accepted',(p,s,last)=>delete last.localReceipt,
  (p,s,last,r)=>r.partial=null,(p,s,last,r)=>r.partial=[null],(p,s,last,r)=>r.result='unexpected',
  (p,s,last,r)=>delete r.diagnostic,(p,s,last,r)=>r.diagnostic.failed=[2],(p,s,last,r)=>r.diagnostic.code='result_too_large',
  ...['not_started','denied','unavailable','completed','timed_out','cancelled'].map(state=>(p,s,last,r)=>r.state=state),
 ]) {
  const p=structuredClone(original),s=p.steps[0],last=s.attempts.at(-1);mutate(p,s,last,last.localReceipt);write(p);
  assert.equal(action(),undefined,String(mutate));assert.throws(()=>prepare(a));assert.deepEqual(read(),p);
 }
 write(original);const pending=prepare(a);f.app.fault='fixture outage';assert.equal(action(),undefined);
 assert.throws(()=>pending.execute(undefined,scope));assert.deepEqual(read(),original);
});

test('the project card and handoff use the current revised snapshot, not the original empty pin list',async t=>{
 const {f,read,write,work,current,run}=await restoreFixture(t);
 const p=read(),s=p.steps[0],a=s.attempts.at(-1);delete p.closure;
 a.recheck={attempt:s.attempts[0].id,inputs:['before','after'].map((stage,i)=>({stage,path:stage+'.txt',sha256:String(i).repeat(64)}))};
 write(p);
 const handoff=await run('status',{work,view:'handoff'});
 assert.equal(handoff.steps[0].checkpoints.length,2);assert.equal(handoff.steps[0].execution.remaining,1);
 assert.match(f.app.readProjectView(current).rows[0].disclosure.detail,/输入 2 份 · 尝试 2\/3/);
});

test('stop during the gap between failed review and recovery retires the handoff action',async t=>{
 const {f,read,write,run,work,current,close,calls,args}=await restoreFixture(t);
 const p=read(),s=p.steps[0],a=s.attempts.at(-1),pin='a'.repeat(64);
 // Simulate restart after the first failure committed but before its recovery claim.
 delete p.closure;delete a.review;delete a.reviewedAt;s.attempts=[a];a.recoverOnce=true;
 s.checkpoints=[{stage:'research',path:'research.md',sha256:pin}];
 a.localReceipt.binding=pin;a.localReceipt.diagnostic.causes=['iteration_limit'];write(p);
 const execution=async()=> (await run('status',{work,view:'handoff'})).steps[0].execution;
 assert.equal((await execution()).resumeAttempt,a.id);
 assert.equal(f.app.readProjectView(current).rows[0].status,'可接续补审');
 close(work);
 assert.equal((await execution()).resumeAttempt,undefined);
 assert.equal((await run('status',args)).step.execution.state,'failed');
 await assert.rejects(run('run_local',{...args,resumeAttempt:a.id},new AbortController().signal),/已停止/);
 assert.equal(calls.length,3);
});

test('restore invalidates pre-replacement controls and never re-enables legacy reminders, including on revise',async t=>{
 const {f,scope,current,read,write,action,prepare,oldStop,stop,enable,replace,close}=await restoreFixture(t,{legacy:true});
 const first=action();prepare(first).execute(undefined,scope);
 const restored=read();assert.throws(()=>oldStop.execute(undefined,current));assert.throws(()=>prepare(stop,current));
 assert.deepEqual(read(),restored);assert.throws(()=>prepare(first));
 replace('again');close('again');
 const p=read();p.steps[0].attempts.at(-1).review={decision:'revise',reason:'verify recovery'};
 p.steps[0].executor.parallel=p.spec.steps[0].executor.parallel=1;write(p);
 assert.throws(()=>prepare(first));const next=action();assert.notEqual(next.values.token,first.values.token);
 prepare(next).execute(undefined,scope);f.restart();
 assert.equal(read().restoredFrom.length,2);assert.deepEqual(read().restoredFrom[0],restored.restoredFrom[0]);
 assert.deepEqual(read().steps,p.steps);assert.throws(()=>prepare(enable,current));
 const row=f.app.readProjectView(current).rows[0];assert.deepEqual(row.actions.map(a=>a.id),['stop-work']);
 assert.match(row.status,/等待确认补审/);assert.deepEqual(f.app.records(),[]);assert.deepEqual(f.sent,[]);
});

test('history is scoped, read-only and pageable without inspecting terminal rows',t=>{
 const f=fixture(t),scope={projectId:'p'},insert=f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)');
 const done=structuredClone(f.plan);done.steps.forEach(s=>s.attempts=[{id:'a',review:{decision:'accepted'}}]);
 for(let i=0;i<100;i++)insert.run('p','owner',`done-${i}`,JSON.stringify(done));
 const iter=structuredClone(done);iter.spec.iteration={reviewStep:'check',maxRounds:3,confirmations:1};
 for(const state of ['completed','stalled']) {
  iter.iteration={round:1,state,streak:Number(state==='completed'),history:[{round:1,outcome:state==='completed'?'met':'stalled'}]};
  insert.run('p','owner',state,JSON.stringify(iter));
 }
 f.host.sessions.push({instanceId:'other',kind:'agent'});
 f.host.projects.push({id:'q',name:'Q',sessionIds:['other']});insert.run('q','other','foreign',JSON.stringify(done));
 const inspect=f.app.inspect.bind(f.app);f.app.inspect=(w,...args)=>{assert.equal(w.name,'work');return inspect(w,...args);};
 for(const [s,n] of [[scope,102],[{},103],[{projectId:'q'},1]]) {
  const current=f.app.view(0,s);assert.deepEqual(current.rows.map(r=>r.title),s.projectId==='q'?[]:['work']);
  const first=navigate(f,current,`已结束（${n}）`,s);assert.equal(first.refresh,false);
  const pages=[first];if(n>100){const next=navigate(f,first,'下一页',s);pages.push(next);assert.equal(next.refresh,false);assert.deepEqual(navigate(f,next,'上一页',s),first);}
  const rows=pages.flatMap(p=>p.rows);assert.equal(new Set(rows.map(r=>r.rowId)).size,n);assert(rows.every(r=>!r.actions.length));
  assert.deepEqual(navigate(f,first,'返回当前计划',s),current);
  if(s.projectId==='p'){assert(!rows.some(r=>r.title==='foreign'));assert.equal(rows[0].title,'stalled');assert.match(rows[0].detail,/第 1 轮：无进展/);}
 }
});

test('mobile progress remains read-only and discoverable during a scheduler outage',t=>{
 const f=fixture(t),owner='a1b2c3',id=`progress-p-${owner}`,entries=new Map();
 f.host.sessions.push({instanceId:owner,kind:'agent',title:'Mobile coordinator'});
 f.host.projects[0].sessionIds.push(owner);
 f.services.interactions={register(key,resource){assert(!entries.has(key));entries.set(key,resource);return ()=>entries.delete(key);}};
 const writer=new DatabaseSync(path.join(f.services.dataDirectory,'work.sqlite'));
 t.after(()=>writer.close());
 f.app.syncMobileResources();assert.equal(entries.size,0);
 const put=writer.prepare('INSERT INTO work VALUES(?,?,?,?)');
 const active=structuredClone(f.plan),done=structuredClone(f.plan);
 active.goal='PRIVATE_GOAL';active.steps[0].attempts=[{id:'pending',requestKey:'private-key',message:'PRIVATE_MESSAGE'}];
 done.steps.forEach(s=>s.attempts=[{id:'done',review:{decision:'accepted',reason:'PRIVATE_REVIEW'}}]);
 for(let i=0;i<25;i++)put.run('p',owner,`mobile-${i}`,JSON.stringify(i===0?done:active));
 put.run('p',owner,'mobile-25',JSON.stringify(active));
 f.app.syncMobileResources();f.app.syncMobileResources();
 const first=entries.get(id);assert(first);assert.equal(entries.size,1);
 assert.equal(first.remote.conversationId(),owner);assert.deepEqual(first.remote.actions,['browse']);
 const grant=f.authorize();
 f.services.collaboration.snapshot=()=>{throw Error('fixture host task snapshots unavailable');};
 f.advance();assert.match(f.app.fault,/snapshots unavailable/);
 assert.equal(f.api.authorization(grant).revoked,true);
 const before=writer.prepare('SELECT data FROM work ORDER BY rowid').all();
 f.app.inspect=()=>assert.fail('remote browse must not inspect or recover host receipts');
 f.app.tick=()=>assert.fail('remote browse must not run the scheduler');
 assert.equal(first.remote.conversationId(),owner,'scheduler failure must not remove readable ledger from the remote catalog');
 const current=first.view();assert.equal(current.rows.length,24);
 assert.match(current.note,/自动接续不可用/);assert(current.rows.every(row=>!row.actions.length));
 const browse=(view,label)=>{const a=view.actions.find(a=>a.label===label);assert(a);const plan=first.prepare(a.id,a.values);assert.equal(plan.authorization,undefined);return plan.execute();};
 assert.deepEqual(browse(current,'下一页').rows.map(r=>r.title),['mobile-1']);
 assert.deepEqual(browse(current,'已结束（1）').rows.map(r=>[r.title,r.status]),[['mobile-0','已完成']]);
 assert.doesNotMatch(JSON.stringify(current),/PRIVATE_|private-key|fixture host task snapshots/);
 assert.deepEqual(writer.prepare('SELECT data FROM work ORDER BY rowid').all(),before);
 assert.throws(()=>first.prepare('enable',{}),/仅支持浏览/);
 const added='c3d4e5';
 f.host.sessions.push({instanceId:added,kind:'agent'});f.host.projects[0].sessionIds.push(added);
 put.run('p',added,'late-plan',JSON.stringify(active));
 f.app.syncMobileResources();f.app.syncMobileResources();
 const later=entries.get(`progress-p-${added}`);
 assert.equal(later.remote.conversationId(),added);
 assert.deepEqual(later.view().rows.map(r=>r.title),['late-plan']);
 assert(!first.view().rows.some(row=>row.title==='late-plan'));
 writer.exec('DROP TABLE continuation'); // Work is still readable independently of automation storage.
 assert.doesNotMatch(later.view().rows[0].detail,/自动接续：/);assert.match(later.view().note,/自动接续不可用/);
 f.host.projects[0].sessionIds=f.host.projects[0].sessionIds.filter(s=>s!==owner);
 assert.equal(first.remote.conversationId(),null);assert.throws(()=>first.view(),/协调对话已不可用/);
});

const deletionScope={projectId:'p'};
function deletePlan(f,view,...titles) {
 const {action,values}=view.selection;
 return f.app.prepare(action,{...values,keys:titles.map(title=>{const key=view.rows.find(r=>r.title===title)?.selectionKey;assert.match(key,/^[a-f0-9]{64}$/);return key;})},deletionScope);
}

test('only desktop project scope lists selectable plans; batch removes records and clamps history page',t=>{
 const f=fixture(t),db=f.app.db,insert=db.prepare('INSERT INTO work VALUES(?,?,?,?)');
 const done=structuredClone(f.plan);done.steps.forEach(s=>s.attempts=[{id:'a',taskId:'task',review:{decision:'accepted'}}]);
 f.tasks[0].state='completed';
 for(let i=0;i<=100;i++)insert.run('p','owner',`done-${i}`,JSON.stringify(done));
 const capped=structuredClone(done);
 capped.spec.iteration={reviewStep:'check',maxRounds:3,confirmations:2};
 capped.iteration={round:2,state:'stalled',streak:0,history:[{round:1,outcome:'progress'},{round:2,outcome:'stalled'}]};
 db.prepare('UPDATE work SET data=? WHERE name=?').run(JSON.stringify(capped),'done-0');
 db.prepare('INSERT INTO work_rounds VALUES(?,?,?,?,?)').run('p','owner','done-0',1,JSON.stringify(done.steps));
 db.prepare('INSERT INTO receipts VALUES(?,?)').run('task','a');
 assert.equal(history(f).selection,undefined);
 assert.throws(()=>f.app.prepare('delete-plans',{page:'0',list:'history',keys:['a'.repeat(64)]}),/桌面项目/);
 const first=history(f,deletionScope),last=navigate(f,first,'下一页',deletionScope),plan=deletePlan(f,last,'done-0');
 assert.deepEqual(last.selection,{action:'delete-plans',values:{page:'1',list:'history'}});
 assert.match(JSON.stringify(plan.preview),/永久删除 1 个.*done-0.*不会删除/);
 assert.throws(()=>plan.execute(undefined,{projectId:'other'}),/范围/);
 const clamped=plan.execute(undefined,deletionScope);
 assert.equal(clamped.selection.values.page,'0');assert.equal(clamped.rows.length,100);
 assert.equal(db.prepare('SELECT count(*) AS n FROM work_rounds').get().n,0);
 const batch=deletePlan(f,clamped,'done-100','done-99');
 assert.match(JSON.stringify(batch.preview),/永久删除 2 个.*done-100.*done-99/);
 batch.execute(undefined,deletionScope);
 assert.equal(db.prepare('SELECT count(*) AS n FROM work WHERE name LIKE ?').get('done-%').n,98);
 assert.equal(db.prepare('SELECT attempt FROM receipts WHERE id=?').get('task').attempt,'a');
 assert.equal(f.tasks[0].state,'completed');assert.equal(f.sent.length,0);
});

test('deletion and the keyed view agree on page membership during a queued coordinator wake',t=>{
 const f=fixture(t),scope={...deletionScope,viewKey:'current-0'};
 f.plan.steps[0].attempts[0].review={decision:'accepted'};f.save();
 f.authorize();f.advance();f.advance();
 const record=f.app.records()[0];assert.equal(f.api.lookup(record.pending.key).state,'queued');
 // Same owner, separately executing ordinary work: the queued coordinator
 // wake is the only reason the older plan appears above the other live rows.
 const insert=f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)');
 for(let i=0;i<100;i++) {
  const plan=structuredClone(f.plan),id=`busy-${i}`;
  plan.steps[0].attempts=[{id,taskId:id}];
  insert.run('p','owner',id,JSON.stringify(plan));
  f.tasks.push({id,sourceId:'owner',recipientId:'member',state:'running'});
 }
 const view=f.app.readProjectView(scope);
 assert.equal(view.rows[0].title,'work');assert.equal(view.rows.length,100);
 const {action,values}=view.selection;
 const result=f.app.prepare(action,{...values,keys:[view.rows[0].selectionKey]},scope).execute(undefined,scope);
 assert.equal(result.viewKey,'current-0');assert.equal(result.rows.length,100);
 assert.equal(f.api.lookup(record.pending.key).state,'cancelled');
});

test('mixed selection never partly deletes after record, task, or scope changes; SQL failure rolls back',t=>{
 const f=fixture(t),db=f.app.db,insert=db.prepare('INSERT INTO work VALUES(?,?,?,?)');
 const fresh=structuredClone(f.plan);fresh.steps.forEach(s=>s.attempts=[]);
 insert.run('p','owner','a',JSON.stringify(fresh));insert.run('p','owner','b',JSON.stringify(fresh));
 const read=()=>f.app.view(0,deletionScope);
 let batch=deletePlan(f,read(),'a','b');
 db.prepare('UPDATE work SET data=? WHERE name=?').run(JSON.stringify({...fresh,goal:'Changed'}),'b');
 assert.throws(()=>batch.execute(undefined,deletionScope),/已变化/);
 assert.equal(db.prepare('SELECT count(*) AS n FROM work').get().n,3);
 batch=deletePlan(f,read(),'a','b');
 f.host.projects[0].sessionIds=f.host.projects[0].sessionIds.filter(id=>id!=='owner');
 assert.throws(()=>batch.execute(undefined,deletionScope),/已变化/);f.host.projects[0].sessionIds.push('owner');
 db.exec("CREATE TRIGGER fixture_failure BEFORE DELETE ON work WHEN old.name = 'b' BEGIN SELECT RAISE(ABORT, 'fixture rollback'); END;");
 assert.throws(()=>batch.execute(undefined,deletionScope),/fixture rollback/);
 assert.equal(db.prepare('SELECT count(*) AS n FROM work').get().n,3);
 db.exec('DROP TRIGGER fixture_failure');batch.execute(undefined,deletionScope);
 assert.equal(db.prepare('SELECT count(*) AS n FROM work').get().n,1);
});

test('desktop cleanup removes only selected result versions, does not reinstate an old current, and rolls back with the plan',t=>{
 const f=fixture(t),db=f.app.db,insert=db.prepare('INSERT INTO work VALUES(?,?,?,?)');
 insert.run('p','owner','previous',JSON.stringify(f.plan));insert.run('p2','owner','work',JSON.stringify(f.plan));
 const add=db.prepare('INSERT INTO work_results(project,owner,name,subject,version,current,data) VALUES(?,?,?,?,?,?,?)');
 add.run('p','owner','previous','ci','A',0,'{}');add.run('p','owner','work','ci','B',1,'{}');add.run('p2','owner','work','ci','B',1,'{}');
 const remove=()=>deletePlan(f,f.app.view(0,deletionScope),'work').execute(undefined,deletionScope);
 db.exec("CREATE TRIGGER abort_result_delete BEFORE DELETE ON work_results BEGIN SELECT RAISE(ABORT,'fixture index failure'); END");
 assert.throws(remove,/fixture index failure/); assert.equal(db.prepare('SELECT count(*) n FROM work_results').get().n,3);
 assert.equal(db.prepare('SELECT count(*) n FROM work').get().n,3);
 db.exec('DROP TRIGGER abort_result_delete');remove();
 const seen=()=>db.prepare('SELECT project,version,current FROM work_results ORDER BY project').all().map(r=>[r.project,r.version,r.current]);
 assert.deepEqual(seen(),[['p','A',0],['p2','B',1]]);
 insert.run('p','owner','work',JSON.stringify({...f.plan,generation:'replacement'}));assert.deepEqual(seen(),[['p','A',0],['p2','B',1]]);
 assert.equal(f.tasks[0].state,'running');assert.equal(f.sent.length,0);
});

test('legacy unbound, local-unknown and running attempts can be removed without touching host tasks',t=>{
 const f=fixture(t),db=f.app.db;
 f.plan.steps.push({id:'local',executor:{kind:'subagent'},dependsOn:[],attempts:[{id:'unconfirmed'}]});
 f.plan.steps[1].attempts=[{id:'ambiguous',dispatchPhase:'started'}];f.save();
 const view=f.app.view(0,{...deletionScope,locale:'en'});
 assert.deepEqual(view.filters,[{action:'page-current',label:'Current',count:1,active:true},{action:'page-history',label:'Ended',count:0,active:false}]);
 assert.equal(view.note,'');assert.equal(f.app.view().filters,undefined);
 const pinned=deletePlan(f,view,'work');
 f.tasks[0].receiptPersisted=false; // Unknown host evidence does not change the stored plan version.
 const result=pinned.execute(undefined,deletionScope);
 assert.equal(result.filters,undefined);assert.equal(result.selection,undefined);
 assert.equal(db.prepare('SELECT count(*) AS n FROM work').get().n,0);
 assert.deepEqual(f.tasks,[{id:'task',sourceId:'owner',recipientId:'member',state:'running',revision:1,receiptPersisted:false}]);
 assert.equal(f.sent.length,0);
});

test('manual plans awaiting review can be cleaned without granting automation',t=>{
 const f=fixture(t);f.tasks[0].state='completed';
 const read=()=>f.app.view(0,deletionScope);
 const removal=deletePlan(f,read(),'work');
 assert.match(JSON.stringify(removal.preview),/Project.*work.*Coordinator/);
 removal.execute(undefined,deletionScope);
 assert.equal(read().rows.length,0);assert.equal(f.app.records().length,0);assert.equal(f.sent.length,0);
});

test('one unavailable history receipt does not block deleting a different eligible record',t=>{
 const f=fixture(t),db=f.app.db;
 const ended={spec:{goal:'done'},goal:'done',steps:[{id:'done',executor:{kind:'python'},dependsOn:[],attempts:[{id:'local',localReceipt:{state:'completed'},review:{decision:'accepted'}}]}]};
 db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p','owner','independent',JSON.stringify(ended));
 f.plan.steps.splice(1);f.plan.steps[0].attempts[0].review={decision:'accepted'};f.save();
 f.services.collaboration.snapshot=()=>{throw Error('fixture: receipt store offline');};
 const list=history(f,deletionScope);
 assert.deepEqual(list.filters.map(({count,active})=>({count,active})),[{count:0,active:false},{count:2,active:true}]);
 const result=deletePlan(f,list,'work','independent').execute(undefined,deletionScope);
 assert.deepEqual(result.rows,[]);assert.equal(result.refresh,true,'once the ledger is empty, observe new plans again');
 assert.equal(result.filters,undefined);assert.deepEqual(result.actions,[]);assert.match(result.note,/还没有协作计划/);
});

for(const running of [false,true])test(`deletion revokes only selected automation and preserves admitted work (${running?'running':'queued'})`,async t=>{
 const f=fixture(t),db=f.app.db,grant=f.authorize();
 db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p','owner','unrelated',JSON.stringify(f.plan));
 const unrelated=f.authorize('unrelated');
 f.tasks[0].state='completed';f.advance();f.advance();
 const selected=f.app.records().find(r=>r.grantId===grant).pending.key;
 const other=f.app.records().find(r=>r.grantId===unrelated).pending.key;
 if(running)await f.messages.pump();
 assert.equal(f.api.lookup(selected).state,running?'running':'queued');
 const plan=deletePlan(f,f.app.view(0,deletionScope),'work');
 plan.execute(undefined,deletionScope);
 assert.deepEqual(db.prepare('SELECT name FROM work').all().map(r=>r.name),['unrelated']);
 assert.equal(f.api.authorization(grant).revoked,true);
 assert.equal(f.api.authorization(unrelated).revoked,false);
 assert.equal(f.api.lookup(selected).state,running?'running':'cancelled');
 assert.equal(f.api.lookup(other).state,running?'running':'queued');
 assert.equal(f.hints.length,1);
 assert.equal(f.hints[0].progress.running,1);
 assert.match(f.hints[0].label,/^unrelated · /);
 if(running) {
  f.sent.find(s=>s.d.key===selected).settled('completed');
  assert.equal(f.api.lookup(selected).state,'completed');
  assert.equal(f.sent.length,2);
 } else assert.equal(f.sent.length,0);
});

test('an incomplete external revoke retains the whole batch and committed revocations stay stopped after restart',async t=>{
 const f=fixture(t),db=f.app.db;
 db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p','owner','other',JSON.stringify(f.plan));
 const first=f.authorize(),second=f.authorize('other');
 f.tasks[0].state='completed';f.advance();f.advance();
 const old=f.app.records().find(r=>r.grantId===first).pending.key;
 const removal=deletePlan(f,f.app.view(0,deletionScope),'work','other');
 f.services.messages={...f.api,revoke:id=>{if(id===second)throw Error('fixture persistence unavailable');f.api.revoke(id);}};
 assert.throws(()=>removal.execute(undefined,deletionScope),/整批未删除/);
 assert.equal(db.prepare('SELECT count(*) AS n FROM work').get().n,2);
 assert.equal(f.api.authorization(first).revoked,true);assert.equal(f.api.lookup(old).state,'cancelled');
 assert.equal(f.api.authorization(second).revoked,false);
 f.services.messages=f.api;f.restart();
 assert.equal(f.app.records().find(r=>r.grantId===first).enabled,false);
 const retry=deletePlan(f,f.app.view(0,deletionScope),'work','other');
 f.app.db.exec("CREATE TRIGGER fixture_batch_failure BEFORE DELETE ON work WHEN old.name='other' BEGIN SELECT RAISE(ABORT,'fixture rollback'); END;");
 assert.throws(()=>retry.execute(undefined,deletionScope),/已撤销的接续保持停止/);
 assert.equal(f.app.db.prepare('SELECT count(*) AS n FROM work').get().n,2);
 assert.equal(f.api.authorization(second).revoked,true);
 f.app.db.exec('DROP TRIGGER fixture_batch_failure');
 deletePlan(f,f.app.view(0,deletionScope),'work','other').execute(undefined,deletionScope);
 await f.messages.pump();assert.equal(f.sent.length,0);
});

test('deleting the last plan unregisters its remote browse directory without providing remote deletion',t=>{
 const f=fixture(t),db=f.app.db,owner='a1b2c3',entries=new Map(),id=`progress-p-${owner}`;
 f.host.sessions.push({instanceId:owner,kind:'agent'});f.host.projects[0].sessionIds.push(owner);
 f.services.interactions={register(key,resource){assert(!entries.has(key));entries.set(key,resource);return ()=>entries.delete(key);}};
 const fresh=structuredClone(f.plan);fresh.steps.forEach(s=>s.attempts=[]);
 db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p',owner,'remote-visible',JSON.stringify(fresh));
 f.app.syncMobileResources();
 const remote=entries.get(id);assert(remote);
 assert.equal(remote.view().selection,undefined);assert.equal(remote.view().rows[0].selectionKey,undefined);
 assert.throws(()=>remote.prepare('delete-plans',{}),/仅支持浏览/);
 deletePlan(f,f.app.view(0,deletionScope),'remote-visible').execute(undefined,deletionScope);
 assert.equal(entries.has(id),false);
});

test('a legacy send entering admission after preview only delays deletion until its call returns',async t=>{
 const f=fixture(t,false,false),db=f.app.db,bus=new EventEmitter(),entered=Promise.withResolvers(),release=Promise.withResolvers();
 let advise;const dispose=[];
 const run=workflow({bus,services:{dataDirectory:f.services.dataDirectory},onDispose:fn=>dispose.push(fn),
  list:()=>[],agent:{adviseTool:(name,fn)=>{if(name==='conversation_send')advise=fn;}},
  call:async()=>({currentProjectId:'p',currentId:'owner',conversations:[{id:'member',projectId:'p'}]})});
 t.after(()=>dispose.forEach(fn=>fn()));
 await run('plan',{work:'legacy',goal:'Fixture',steps:[{id:'send',member:'member',criteria:'Check receipt',output:'Fixture'}]});
 const {send}=await run('brief',{work:'legacy',step:'send'});
 const prepare=()=>deletePlan(f,f.app.view(0,deletionScope),'legacy');
 const previous=prepare();
 const inFlight=advise(async()=>{entered.resolve();await release.promise;return {exitCode:0};},send);
 await entered.promise;
 try{
  assert.throws(()=>previous.execute(undefined,deletionScope),/旧式派发正在提交/);
  assert(db.prepare('SELECT name FROM work WHERE name=?').get('legacy'));
 } finally {release.resolve();}
 await inFlight;
 prepare().execute(undefined,deletionScope);
 assert.equal(db.prepare('SELECT name FROM work WHERE name=?').get('legacy'),undefined);
 const rejected=await advise(()=>assert.fail('old direct brief should not be sent'),send);
 assert.equal(rejected.isError,true);
});

test('deleting and recreating the same name invalidates confirmations',t=>{
 const f=fixture(t,false,false),db=f.app.db;
 const member=f.host.sessions[1];
 const spec={goal:'Synthetic scope',steps:[{id:'check',member:'member',dependsOn:[]}]};
 const scope=['p','owner','reused'],members=new Map([['member',member]]);
 recordPlan(db,scope,spec,members);
 const before=f.app.view(0,deletionScope),old=before.rows.find(r=>r.title==='reused');
 const {id,values}=old.actions[0],staleEnable=f.app.prepare(id,values,deletionScope);
 const staleDelete=deletePlan(f,before,'reused');
 staleDelete.execute(undefined,deletionScope);recordPlan(db,scope,spec,members);
 assert.throws(()=>staleDelete.execute(undefined,deletionScope),/已变化/);
 assert.throws(()=>staleEnable.execute('old-grant',deletionScope),/已变化/);
 const current=f.app.view(0,deletionScope).rows.find(r=>r.title==='reused');
 assert.notEqual(current.selectionKey,old.selectionKey);
 assert(!('inlineReviews' in f.app.prepare(id,current.actions[0].values,deletionScope).authorization));
});

test('first-round attempt cap revokes the grant without treating three tries as settled rounds',t=>{
 const f=fixture(t);f.plan.spec.iteration={reviewStep:'check',maxRounds:3,confirmations:1};
 f.plan.iteration={round:1,streak:0,state:'active',history:[]};f.save();const grant=f.authorize();
 const record=f.app.records()[0];assert.equal(f.hints.length,1);assert.equal(f.hints[0].state,'running');
 assert.equal(f.app.view().rows[0].rowId,record.id);
 f.plan.steps[0].attempts=[{id:'a'},{id:'b'},{id:'c',review:{decision:'revise'}}];f.save();
 f.app.inspect=()=>assert.fail('terminal plan should not inspect or recover dispatch');f.advance();
 assert.equal(f.api.authorization(grant).revoked,true);assert.deepEqual(f.hints,[]);
 const reason='第 1 轮 · build 步骤已用尽 3 次尝试';assert.equal(f.app.records()[0].reason,reason);
 for(const scope of [{},{projectId:'p'}]){const row=history(f,scope).rows[0];assert.equal(row.status,reason);assert.match(row.detail,/实际结算 0 轮 · 上限 3 轮/);assert(row.detail.includes(reason));assert.deepEqual(row.actions,[]);}
 assert.throws(()=>f.app.prepare('enable',{id:record.id,epoch:f.app.records()[0].epoch}),/迭代已停止/);
 f.restart();assert.deepEqual(f.app.records(true),[]);assert.equal(f.app.records().length,1,'keep the historical grant receipt');
 f.services.host.snapshot=()=>assert.fail('ended work must not be rehydrated on each tick');f.advance();assert.equal(f.app.fault,null);
});

test('completed workflows have no enable or resume action, including after a stale preview',t=>{
 const f=fixture(t),a=f.app.view().rows[0].actions[0],preview=f.app.prepare(a.id,a.values);
 f.plan.steps.forEach(s=>s.attempts=[{id:'a',review:{decision:'accepted'}}]);f.save();
 assert.deepEqual(f.app.view().rows,[]);assert.deepEqual(history(f).rows[0].actions,[]);
 assert.throws(()=>f.app.prepare(a.id,a.values),/已全部验收/);
 assert.throws(()=>preview.execute('unused'),/已全部验收/);
 assert.equal(f.app.records().length,0);
});

test('a pending pause can still revoke an enabled workflow after member availability changes',async t=>{
 const f=fixture(t),member=f.host.sessions[1];
 const grant=f.authorize();f.tasks[0].state='completed';f.advance();f.advance();
 const key=f.app.records()[0].pending.key,a=f.app.view().rows[0].actions[0];
 member.backendUnavailable='Provider disabled';
 const paused=f.app.prepare(a.id,a.values).execute();
 assert.deepEqual(paused.rows[0].actions,[]);
 assert.equal(f.app.records()[0].state,'paused');assert.equal(f.api.authorization(grant).revoked,true);
 assert.equal(f.api.lookup(key).state,'cancelled');await f.messages.pump();assert.equal(f.sent.length,0);
 assert.throws(()=>f.app.prepare(a.id,a.values),/已变化/);
});

test('terminal completion wakes idle coordinator once and preserves pending receipt across plugin restart',async t=>{
 const f=fixture(t);f.authorize();f.advance();assert.equal(f.app.records()[0].state,'waiting');
 f.tasks[0].state='completed';f.tasks[0].revision=3;f.advance();f.advance();const key=f.app.records()[0].pending.key;
 f.restart();assert.equal(f.app.records()[0].pending.key,key);await f.messages.pump();await f.messages.pump();assert.equal(f.sent.length,1);assert.match(f.sent[0].d.message,/project_work_status/);
 f.app.tick();assert.equal(f.app.records()[0].state,'running');
});
test('active coordinator consumes deliveries without an extra wakeup when it reviews them',async t=>{
 const f=fixture(t);f.authorize();f.busy(true);f.tasks[0].state='completed';f.advance();f.advance();assert.equal(f.app.records()[0].pending,null);
 f.plan.steps.forEach(s=>s.attempts=[{id:'a',review:{decision:'accepted'}}]);f.save();f.busy(false);f.advance();await f.messages.pump();assert.equal(f.sent.length,0);assert.equal(f.app.records()[0].state,'completed');
 assert.deepEqual(f.app.view().rows,[]);assert.deepEqual(history(f).rows[0].actions,[]);
});
test('coalesces multiple completions into one compact message',async t=>{
 const f=fixture(t);f.plan.steps[1].dependsOn=[];f.plan.steps[1].attempts=[{id:'b',taskId:'other'}];f.save();f.tasks.push({id:'other',sourceId:'owner',recipientId:'member',state:'running',revision:1});f.authorize();
 f.tasks.forEach(s=>{s.state='completed';s.revision++});f.advance();f.advance();await f.messages.pump();assert.equal(f.sent.length,1,JSON.stringify({records:f.app.records(),fault:f.app.fault}));assert.match(f.sent[0].d.message,/2 项待验收/);
});
for (const recovery of [false,true]) test(`a rejected submission pauses only its own workflow (${recovery?'recovery':'new'})`,async t=>{
 const f=fixture(t);f.tasks[0].state='completed';
 f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p','owner','other',JSON.stringify(f.plan));
 const ids=Object.fromEntries(f.app.view().rows.map(row=>[row.title,row.actions[0].values.id]));
 const grantFor=name=>{
  const plan=f.app.prepare('enable',{id:ids[name],epoch:''});
  const grant=f.messages.approve('plugin',f.messages.prepare('plugin',plan.authorization));
  plan.execute(grant);return grant;
 };
 const bad=grantFor('other'),healthy=grantFor('work');
 const submit=f.api.submit;
 // The real message service rejects only the malformed request before changing its grant or queue.
 f.services.messages={...f.api,submit:request=>request.grantId===bad
  ? (recovery?{state:'queued'}:submit({...request,values:{unexpected:'value'}}))
  : submit(request)};
 f.advance();
 if(recovery){
  assert(f.app.records().find(r=>r.id===ids.other).pending);
  f.services.messages={...f.api,submit:request=>request.grantId===bad
   ? submit({...request,values:{unexpected:'value'}}):submit(request)};
  f.advance();
 }
 await f.messages.pump();
 assert.equal(f.app.fault,null);
 assert.equal(f.app.records().find(r=>r.id===ids.other).state,'error');
 assert.equal(f.api.authorization(bad).revoked,true);
 assert.equal(f.api.authorization(healthy).revoked,false);
 assert.equal(f.sent.length,1);
 assert.equal(f.sent[0].d.grantId,healthy);
});
test('an uncertain message service failure suspends every related grant', t=>{
 const f=fixture(t),first=f.authorize();
 f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p','owner','other',JSON.stringify(f.plan));
 const other=f.app.view().rows.find(row=>row.title==='other').actions[0];
 const p=f.app.prepare(other.id,other.values),second=f.messages.approve('plugin',f.messages.prepare('plugin',p.authorization));
 p.execute(second);
 f.services.messages={...f.api,submit:()=>{throw Error('unclassified storage error');}};
 f.tasks[0].state='completed';f.advance();f.advance();
 assert.match(f.app.fault,/storage error/);
 assert.equal(f.api.authorization(first).revoked,true);
 assert.equal(f.api.authorization(second).revoked,true);
});
test('a failed host storage commit cannot restart stale continuation grants',async t=>{
 const f=fixture(t);f.tasks[0].state='completed';const existing=f.authorize();f.advance();
 const key=f.app.records()[0].pending.key;
 assert.equal(f.api.lookup(key).state,'queued');
 f.app.db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p','owner','other',JSON.stringify(f.plan));
 const newGrant=f.authorize('other');
 const originalRename=fs.renameSync;
 fs.renameSync=(source,target)=>{
  if(target===f.messageFile)throw Object.assign(Error('injected host receipt I/O failure'),{code:'EIO'});
  return originalRename(source,target);
 };
 try{f.advance();}finally{fs.renameSync=originalRename;}
 assert.match(f.app.fault,/I\/O failure/);
 assert(f.app.records().every(r=>!r.enabled));
 await f.messages.pump();assert.equal(f.sent.length,0);
 f.hostRestart(undefined,{faulted:true});
 await f.messages.pump();
 assert.equal(f.api.lookup(key).state,'cancelled');
 assert.equal(f.api.authorization(existing).revoked,true);
 assert.equal(f.api.authorization(newGrant).revoked,true);
 assert.equal(f.sent.length,0);
});
test('a continuation ledger read failure durably revokes its queued authorization in the host',async t=>{
 const f=fixture(t);f.tasks[0].state='completed';const grant=f.authorize();f.advance();
 const pending=f.app.records()[0].pending;
 assert.equal(f.api.lookup(pending.key).state,'queued');
 f.app.records=()=>{throw Object.assign(Error('injected plugin ledger read failure'),{code:'SQLITE_IOERR'});};
 f.advance();
 assert.match(f.app.fault,/plugin ledger read failure/);
 assert.deepEqual(f.hints,[]);assert.match(f.app.view(0,{projectId:'p'}).note,/plugin ledger read failure/);
 assert.equal(f.api.authorization(grant).revoked,true);
 f.hostRestart();
 await f.messages.pump();
 assert.equal(f.app.records()[0].enabled,false);
 assert.equal(f.api.lookup(pending.key).state,'cancelled');
 assert.equal(f.sent.length,0);
});
test('a dual ledger outage does not restore old queued continuation after restart',async t=>{
 const f=fixture(t);f.tasks[0].state='completed';const grant=f.authorize();f.advance();
 const pending=f.app.records()[0].pending;
 const oldStore=fs.readFileSync(f.messageFile,'utf8');
 assert.equal(JSON.parse(oldStore).cleanShutdown,false);
 f.app.records=()=>{throw Object.assign(Error('plugin read failure'),{code:'SQLITE_IOERR'});};
 const rename=fs.renameSync;
 fs.renameSync=(source,target)=>{
  if(target===f.messageFile)throw Object.assign(Error('message write failure'),{code:'EIO'});
  return rename(source,target);
 };
 try{f.advance();}finally{fs.renameSync=rename;}
 assert.equal(fs.readFileSync(f.messageFile,'utf8'),oldStore);
 f.hostRestart(undefined,{faulted:true});
 await f.messages.pump();
 assert.equal(f.app.records()[0].enabled,false);
 assert.equal(f.api.authorization(grant).revoked,true);
 assert.equal(f.api.lookup(pending.key).state,'cancelled');
 assert.equal(f.sent.length,0);
});
test('restart at an in-progress submit checkpoint pauses instead of replaying an unknown commit',async t=>{
 const f=fixture(t);f.tasks[0].state='completed';const grant=f.authorize();
 const submit=f.api.submit;let checkpoint;
 f.services.messages={...f.api,submit:request=>{
  checkpoint={record:f.app.records()[0],store:fs.readFileSync(f.messageFile,'utf8')};
  return submit(request);
 }};
 f.advance();
 assert.equal(checkpoint.record.pending.submitting,true);
 checkpoint.store=JSON.stringify({...JSON.parse(checkpoint.store),cleanShutdown:true});
 f.hostRestart(checkpoint);
 await f.messages.pump();
 assert.equal(f.app.records()[0].state,'error');
 assert.equal(f.api.authorization(grant).revoked,true);
 assert.equal(f.sent.length,0);
});
test('restart reconciles the exact admission receipt between the two commits without another send',async t=>{
 const f=fixture(t);f.tasks[0].state='completed';const grant=f.authorize();
 const submit=f.api.submit;let record;
 f.services.messages={...f.api,submit:request=>{record=f.app.records()[0];return submit(request);}};
 f.advance();assert.equal(record.pending.submitting,true);
 f.app.save(record);f.hostRestart();
 assert.equal(f.app.records()[0].pending.submitting,undefined);
 await f.messages.pump();assert.equal(f.api.authorization(grant).used,1);
 assert.deepEqual(f.sent.map(s=>s.d.key),[record.pending.key]);
});
test('an admitted wake with a missing receipt is never submitted again after restart',t=>{
 const f=fixture(t);f.tasks[0].state='completed';const grant=f.authorize();f.advance();
 const key=f.app.records()[0].pending.key;
 assert.equal(f.api.lookup(key).state,'queued');
 let calls=0;
 f.services.messages={...f.api,lookup:()=>undefined,submit:request=>{calls++;return f.api.submit(request);}};
 f.restart();f.advance();
 assert.equal(calls,0);assert.equal(f.app.records()[0].state,'error');
 assert.equal(f.api.authorization(grant).revoked,true);
});

test('unchanged workflow after successful model turn pauses rather than looping',async t=>{
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();f.advance();await f.messages.pump();f.sent[0].settled('completed');f.advance();assert.equal(f.app.records()[0].state,'stalled');f.advance();await f.messages.pump();assert.equal(f.sent.length,1);
});
function parallelWake(t) {
 const f=fixture(t);
 f.plan.steps.push({id:'parallel',member:'member',dependsOn:[],attempts:[{id:'other',taskId:'parallel-task'}]});
 f.tasks.push({...f.tasks[0],id:'parallel-task'});f.save();
 const grant=f.authorize();f.tasks[0].state='completed';f.advance();f.advance();
 const record=f.app.records()[0];assert.equal(f.api.lookup(record.pending.key).state,'queued');
 // Old ordinary checkpoints included every task revision in this field order.
 const old=f.plan.steps.map(s=>{
  const a=s.attempts.at(-1),task=f.tasks.find(t=>t.id===a?.taskId);
  return {id:s.id,member:s.member,dependsOn:s.dependsOn,attempt:a?.id,taskId:a?.taskId,
   taskState:task?.state,revision:task?.revision};
 });
 const legacy=createHash('sha256').update(JSON.stringify(old)).digest('hex');
 return {f,grant,record,legacy};
}
for(const upgrade of [false,true])test(`ordinary queued wake survives parallel draft revisions and restart (legacy=${upgrade})`,async t=>{
 const {f,grant,record,legacy}=parallelWake(t),{key,request}=record.pending;
 if(upgrade){record.pending.fingerprint=legacy;f.app.save(record);}
 f.restart();assert.equal(f.api.lookup(key).state,'queued');
 const parallel=f.tasks[1];parallel.deliverySubmitted=true;parallel.revision++;
 f.advance();f.restart();
 const restored=f.app.records()[0];assert.equal(restored.pending?.key,key);assert.deepEqual(restored.pending.request,request);
 assert.equal(f.api.lookup(key).state,'queued');assert.equal(restored.seq,record.seq);
 await f.messages.pump();assert.equal(f.sent.length,1);parallel.revision++;
 f.sent[0].settled('completed');f.restart();
 assert.equal(f.app.records()[0].state,'stalled');assert.equal(f.api.authorization(grant).revoked,true);
 parallel.state='completed';f.advance();f.advance();await f.messages.pump();assert.equal(f.sent.length,1);
 const next=f.authorize();assert.notEqual(next,grant);f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,2);assert.match(f.sent[1].d.message,/2 项待验收/);
});
test('an unsaved parallel completion does not count as progress or repeat the same wake',async t=>{
 const {f}=parallelWake(t);await f.messages.pump();assert.equal(f.sent.length,1);
 Object.assign(f.tasks[1],{state:'completed',receiptPersisted:false,revision:2});
 f.sent[0].settled('completed');f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,1);assert.equal(f.app.records()[0].state,'stalled');
});

test('a legacy queued checkpoint must still yield to a real failure before restart',async t=>{
 const {f,record,legacy}=parallelWake(t);record.pending.fingerprint=legacy;f.app.save(record);
 f.tasks[1].state='failed';f.tasks[1].revision++;f.restart();
 assert.equal(f.api.lookup(record.pending.key).state,'cancelled');
 f.advance();f.advance();await f.messages.pump();assert.equal(f.sent.length,1);
 assert.match(f.sent[0].d.message,/2 项待验收.*failed/);
});
test('iterative wakeups ignore revision churn and stop when a queued round hits its limit',async t=>{
 const f=fixture(t);
 f.plan.spec.iteration={reviewStep:'check',maxRounds:2,confirmations:2};
 f.plan.iteration={round:1,streak:0,state:'active',history:[]};f.save();
 assert.match(f.app.view(0,{projectId:'p'}).rows[0].detail,/第 1 轮.*连续达标 0\/2/);
 assert.equal(f.hints.find(h=>h.progress).label,'work · 第 1 轮 · 已验收 0/2 步');
 const grant=f.authorize();f.tasks[0].state='completed';f.advance();
 f.tasks[0].revision++;f.advance();await f.messages.pump();
 assert.equal(f.sent.length,1);assert.match(f.sent[0].d.message,/第 1 轮/);
 f.tasks[0].revision++;f.sent[0].settled('completed');f.advance();
 assert.equal(f.app.records()[0].state,'stalled');
 assert.equal(f.api.authorization(grant).revoked,true);
 f.advance();await f.messages.pump();assert.equal(f.sent.length,1);
 const retry=f.authorize();f.advance();
 const key=f.app.records()[0].pending.key;
 Object.assign(f.plan.iteration,{round:2,state:'limited',history:[{round:1,outcome:'progress'},{round:2,outcome:'progress'}]});f.save();f.advance();
 assert.equal(f.api.authorization(retry).revoked,true);
 assert.equal(f.api.lookup(key).state,'cancelled');
 for(const scope of [{},{projectId:'p'}]) {
  const row=history(f,scope).rows[0];assert.match(row.status,/已结算 2\/2 轮.*轮次上限/);
  assert.match(row.detail,/实际结算 2 轮 · 上限 2 轮/);assert.deepEqual(row.actions,[]);
 }
 assert.match(f.app.records()[0].reason,/轮次上限/);assert.deepEqual(f.hints,[]);
 await f.messages.pump();assert.equal(f.sent.length,1);
});

test('accepted delivery releases successor; new real progress permits another wake',async t=>{
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();f.advance();await f.messages.pump();f.plan.steps[0].attempts[0].review={decision:'accepted'};f.save();f.sent[0].settled('completed');f.advance();f.advance();await f.messages.pump();assert.equal(f.sent.length,2);assert.match(f.sent[1].d.message,/1 项 ready/);
});
test('stop revokes continuation but not unrelated scheduled grants',async t=>{
 const f=fixture(t);f.authorize();const scheduled=f.messages.approve('plugin',f.messages.prepare('plugin',{targetId:'owner',label:'Calendar',template:'scheduled',minIntervalMs:0}));
 f.tasks[0].state='completed';f.advance();f.advance();f.messages.stopTarget('owner');f.advance();await f.messages.pump();assert.equal(f.sent.length,0);assert.equal(f.app.records()[0].state,'paused');assert.equal(f.api.authorization(scheduled).revoked,false);
});
test('scope changes and departed members revoke grants before admission',async t=>{
 for(const mode of ['member','scope','owner']){
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();f.advance();
 if(mode==='member')f.host.projects[0].sessionIds=['owner'];else if(mode==='owner')f.host.projects[0].sessionIds=['member'];else{f.plan.spec.goal='Expanded';f.save();}
 f.advance();await f.messages.pump();assert.equal(f.sent.length,0);assert.equal(f.app.records()[0].state,'blocked');}
});
test('partial delivery does not wake until task is terminal; failures wake for assessment, never auto-reexecute',async t=>{
 const f=fixture(t);f.authorize();f.tasks[0].deliverySubmitted=true;f.tasks[0].revision++;f.advance();assert.equal(f.app.records()[0].state,'waiting');
 f.tasks[0].state='failed';f.advance();f.advance();await f.messages.pump();assert.equal(f.sent.length,1);assert.match(f.sent[0].d.message,/failed/);f.sent[0].settled('failed');f.advance();assert.equal(f.app.records()[0].state,'error');
});
test('a failed wake stays recorded but renewed progress and idle time change only its presentation',async t=>{
 const f=fixture(t);f.plan.spec.iteration={reviewStep:'check',maxRounds:20,confirmations:2};
 f.plan.iteration={round:1,streak:0,state:'active',history:[]};f.save();f.authorize();
 f.tasks[0].state='completed';f.advance();f.advance();await f.messages.pump();f.sent[0].settled('failed');f.advance();
 const record=f.app.records()[0];assert.equal(record.enabled,false);assert.equal(record.state,'error');
 assert.equal(f.app.view().rows[0].status,'接续异常，已暂停');assert.equal(f.hints[0].state,'paused');
 const finished=f.api.lookup(record.pending.key).finishedAt;
 delete record.pausedAt;f.app.save(record); // existing installations have only the message receipt
 f.plan.steps[0].attempts[0].review={decision:'accepted'};f.plan.steps[0].attempts[0].reviewedAt=finished;f.save();
 assert.equal(f.app.view().rows[0].status,'接续异常，已暂停');
 f.plan.steps[0].attempts[0].reviewedAt=finished+1;f.save();
 assert.equal(f.app.view().rows[0].status,'已暂停');
 f.plan.steps[0].attempts=[];Object.assign(f.plan.iteration,{round:2,openedAt:finished+2,history:[{round:1,outcome:'progress'}]});f.save();f.restart();
 assert.doesNotMatch(f.app.view(0,{projectId:'p'}).rows[0].detail,/接续未确认完成/);
 assert.equal(f.hints[0].state,'waiting');assert.match(f.hints[0].label,/第 2 轮/);
 f.advance(86400000);assert.deepEqual(f.hints,[]);assert.deepEqual(f.app.records()[0],record);
 f.plan.steps[0].attempts=[{id:'new',taskId:'task'}];f.tasks[0].state='running';f.save();f.advance();
 assert.equal(f.hints[0].state,'running');assert.equal(f.sent.length,1);
});
test('stale approval cannot widen scope or enable after dispatch becomes uncertain',t=>{
 const f=fixture(t);const values=f.app.view().rows[0].actions[0].values;const preview=f.app.prepare('enable',values);f.plan.spec.goal='Changed';f.save();assert.throws(()=>preview.execute('grant'),/范围/);
 f.plan.spec.goal='Test exact scope';f.plan.steps[0].attempts=[{id:'uncertain'}];f.save();
 assert.throws(()=>preview.execute('grant'),/派发结果未确认/);
 const row=f.app.view(0,{projectId:'p'}).rows[0];assert.equal(row.status,'派发待核对');assert.deepEqual(row.actions.map(a=>a.id),['stop-work']);
 assert.equal(f.app.records().length,0);
});

function dispatchFixture(f,{phase='prepared'}={}) {
 const attempt={id:'attempt-12345678',requestKey:'attempt-12345678',message:'Check this exact fixture: 零。',dispatchPhase:phase};
 f.plan.steps[0].attempts=[attempt];f.tasks.length=0;f.save();
 const key={owner:'owner',projectId:'p',requestKey:attempt.requestKey};
 const receipt={sourceId:'owner',projectId:'p',recipientId:'member',taskId:'task-one',requestKey:attempt.requestKey,
   messageDigest:createHash('sha256').update(attempt.message).digest('hex')};
 let lookup={state:'not_found'};
 f.services.collaboration.lookupDispatchReceipt=input=>{assert.deepEqual(input,key);return lookup;};
 return {attempt,receipt,row:()=>f.app.view(0,{projectId:'p'}).rows[0],stored:()=>f.app.works()[0].plan.steps[0].attempts[0],
   lookup:value=>{lookup=value;},accept:(state='running')=>{
    f.tasks.push({id:receipt.taskId,sourceId:'owner',recipientId:'member',state,revision:1});lookup={state:'accepted',receipt};
   }};
}

test('passive views show exact terminal tasks before the dispatch receipt is linked',async t=>{
 for(const [state,status] of [['interrupted','Task result needs review'],['failed','Task result needs review'],['completed','Awaiting coordinator review']]) {
  const f=fixture(t),d=dispatchFixture(f,{phase:'started'});
  d.accept(state);
  const changes=()=>f.app.db.prepare('SELECT total_changes() AS n').get().n;
  const before=changes();
  f.app.tick=()=>assert.fail('passive view must not run the scheduler');
  const read=()=>f.app.readProjectView({projectId:'p',viewKey:'current-0',locale:'en'}).rows[0];
  const row=read();
  assert.equal(row.status,status);
  assert.equal(row.approvalRequestId,undefined);
  f.tasks[0].id='other-task';assert.equal(read().status,'Receipt needs review');
  f.tasks[0].id=d.receipt.taskId;
  if(state==='completed') {
   f.tasks[0].receiptPersisted=false;assert.equal(read().status,'Task result needs review');
   delete f.tasks[0].receiptPersisted;
  }
  f.tasks[0].sourceId='other';assert.equal(read().status,'Receipt needs review');
  f.tasks[0].sourceId='owner';f.tasks[0].recipientId='other';assert.equal(read().status,'Receipt needs review');
  f.tasks[0].recipientId='member';
  d.lookup({state:'accepted',receipt:{...d.receipt,messageDigest:'wrong'}});
  assert.equal(read().status,'Dispatch needs review');
  d.lookup({state:'accepted',receipt:d.receipt});
  f.app.db.prepare('INSERT INTO receipts VALUES(?,?)').run(d.receipt.taskId,'another-attempt');
  assert.equal(read().status,'Dispatch needs review');
  assert.equal(changes(),before+1); // Only the fixture's competing receipt was written.
  assert.deepEqual(d.stored(),d.attempt);
  await f.messages.pump();assert.equal(f.sent.length,0);
 }
});

test('prepared, admitting and durable dispatch are distinct; link and wake do not imply acceptance',async t=>{
 const f=fixture(t),d=dispatchFixture(f),grant=f.authorize();
 assert.equal(d.row().status,'简报已准备，待派发');assert.doesNotMatch(d.row().detail,/自动接续：/);
 d.attempt.dispatchPhase='started';f.save();d.lookup({state:'dispatching'});
 f.advance();assert.equal(d.row().status,'正在派发');assert.equal(f.app.records()[0].pending,null);
 assert.equal(f.api.authorization(grant).revoked,false);assert.equal(d.stored().taskId,undefined);
 d.accept('queued');f.advance();assert.equal(d.row().status,'成员任务排队中');
 assert.equal(d.stored().taskId,d.receipt.taskId);assert.equal(d.stored().message,undefined);
 f.tasks[0].state='running';f.advance();assert.equal(d.row().status,'成员正在执行');
 f.tasks[0].state='completed';f.advance();assert.equal(d.row().status,'待协调验收');
 assert.equal(f.app.works()[0].plan.steps[0].attempts[0].review,undefined);
 f.advance();await f.messages.pump();assert.equal(f.sent.length,1);assert.match(f.sent[0].d.message,/0 项 ready/);
 assert.equal(f.api.authorization(grant).revoked,false);
});

for(const failure of ['not_found','unavailable','different-source','different-project','different-recipient','different-key','different-message','already-bound'])test(`unsafe receipt does not bind or replay (${failure})`,async t=>{
 const f=fixture(t),d=dispatchFixture(f),grant=f.authorize();
 d.attempt.dispatchPhase='started';f.save();
 const changes={'different-source':{sourceId:'other'},'different-project':{projectId:'other'},'different-recipient':{recipientId:'other'},
   'different-key':{requestKey:'another-attempt'},'different-message':{messageDigest:'bad'}};
 if(failure==='already-bound')f.app.db.prepare('INSERT INTO receipts VALUES(?,?)').run(d.receipt.taskId,'another-attempt');
 d.lookup(['not_found','unavailable'].includes(failure)?{state:failure}:{state:'accepted',receipt:{...d.receipt,...changes[failure]}});
 f.advance();f.restart();await f.messages.pump();
 assert.equal(d.stored().taskId,undefined);assert.equal(d.stored().message,d.attempt.message);
 assert.equal(f.api.authorization(grant).revoked,true);assert.equal(f.app.records()[0].state,'blocked');
 assert.equal(d.row().status,'派发待核对');assert.deepEqual(d.row().actions.map(a=>a.id),['stop-work']);
 assert.match(d.row().detail,failure==='not_found'?/结果未确认/:failure==='unavailable'?/回执不可读取/:/回执不匹配/);
 assert.equal(f.sent.length,0);
});

test('a legacy pending attempt can recover its receipt after restart without restoring a paused grant',async t=>{
 const f=fixture(t),grant=f.authorize(),d=dispatchFixture(f);
 delete d.attempt.dispatchPhase;f.save();
 const saved=f.app.records()[0];f.app.pause(saved,'blocked','存在明确阻塞、成员回执缺失或派发结果待确认');
 d.accept('interrupted');f.hostRestart();
 const row=d.row();assert.equal(row.status,'任务结果待核对');assert.doesNotMatch(row.detail,/自动接续：/);
 assert.doesNotMatch(row.detail,/回执缺失/);assert.equal(row.actions[0].label,'恢复接续');
 assert.equal(d.stored().taskId,d.receipt.taskId);assert.equal(f.api.authorization(grant).revoked,true);
 f.advance();await f.messages.pump();assert.equal(f.sent.length,0);assert.equal(f.app.records()[0].enabled,false);
});

test('unsaved terminal state stays visible but only wakes the coordinator once durable',async t=>{
 const f=fixture(t),grant=f.authorize();
 Object.assign(f.tasks[0],{state:'completed',receiptPersisted:false});
 f.advance();f.advance();await f.messages.pump();
 assert.equal(f.app.view(0,{projectId:'p'}).rows[0].status,'任务结果待核对');
 assert.equal(f.sent.length,0);assert.equal(f.api.authorization(grant).revoked,false);
 delete f.tasks[0].receiptPersisted;
 f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,1);assert.match(f.sent[0].d.message,/1 项待验收/);
});

test('scoped block preserves an independent branch across restart, then pauses without retrying the block',async t=>{
 const f=fixture(t),grant=f.authorize();
 const hold={id:'external',member:'member',dependsOn:[],attempts:[{id:'ba',taskId:'bt',review:{decision:'blocked',block:{scope:'step',resumeWhen:'private detail'}}}]};
 f.plan.steps.push(hold,{id:'dependent',member:'member',dependsOn:['external'],attempts:[]});f.save();
 f.hostRestart();const row=()=>f.app.view(0,{projectId:'p'}).rows[0];
 assert.match(row().detail,/局部阻塞/);assert.equal(f.api.authorization(grant).revoked,false);
 const mobile=f.app.mobileProgress('p','owner').rows[0];
 assert.equal(mobile.status,'成员正在执行');assert.match(mobile.detail,/局部阻塞/);
 assert.doesNotMatch(JSON.stringify(mobile),/private detail/);
 f.plan.steps.push({id:'redo',member:'member',dependsOn:[],attempts:[{id:'ra',taskId:'rt',review:{decision:'revise'}}]});f.save();
 const mixed=f.app.mobileProgress('p','owner').rows[0];
 assert.equal(mixed.status,'成员正在执行');assert.match(mixed.detail,/1 项等待返工/);
 assert.match(row().detail,/1 项等待返工/);
 f.plan.steps.pop();f.save();
 f.tasks[0].state='completed';f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,1);assert.match(f.sent[0].d.message,/局部阻塞/);assert.doesNotMatch(f.sent[0].d.message,/private detail/);
 f.plan.steps[0].attempts[0].review={decision:'revise',reason:'missing test'};f.save();
 f.sent[0].settled('completed');f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,2);assert.match(f.sent[1].d.message,/previousTaskId/);
 f.plan.steps[0].attempts.push({id:'a2',taskId:'t2',review:{decision:'accepted'}});f.save();
 f.sent[1].settled('completed');f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,3);assert.match(f.sent[2].d.message,/1 项 ready/);
 const local={id:'local',executor:{kind:'python'},dependsOn:['check'],attempts:[]};
 f.plan.steps.push(local);
 f.plan.steps[1].attempts=[{id:'a3',taskId:'t3',review:{decision:'accepted'}}];f.save();
 f.sent[2].settled('completed');f.advance();f.advance();await f.messages.pump();
 assert.equal(row().status,'本地步骤待手动执行 · local');assert.match(row().detail,/局部阻塞/);
 const localReady=f.app.mobileProgress('p','owner').rows[0];
 assert.equal(localReady.status,'本地步骤待手动执行');assert.match(localReady.detail,/局部阻塞/);
 assert.doesNotMatch(JSON.stringify(localReady),/private detail|local/);
 assert.equal(f.sent.length,3);assert.equal(f.api.authorization(grant).revoked,false);
 local.attempts.push({id:'local1',localReceipt:{state:'completed',result:'verified'}});f.save();f.advance();
 assert.equal(row().status,'本地步骤待验收 · local');assert.match(row().detail,/局部阻塞/);
 local.attempts[0].review={decision:'accepted'};f.save();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,3);assert.equal(f.api.authorization(grant).revoked,true);assert.equal(row().status,'验收阻塞');
});

test('a missing sibling receipt takes priority over a step-only block on restart',t=>{
 const f=fixture(t),grant=f.authorize();
 f.plan.steps.push({id:'external',member:'member',dependsOn:[],attempts:[{id:'ba',taskId:'bt',review:{decision:'blocked',block:{scope:'step',resumeWhen:'manual'}}}]});
 f.save();f.tasks.splice(0);f.restart();
 assert.equal(f.api.authorization(grant).revoked,true);
 assert.match(f.app.records()[0].reason,/已登记回执不可用/);
 assert.equal(f.sent.length,0);
});

test('an explicit review block is still a task block, even with other members running',async t=>{
 const f=fixture(t);const grant=f.authorize();
 f.plan.steps[1].attempts=[{id:'blocked-attempt',taskId:'blocked-task',review:{decision:'blocked'}}];f.save();
 const row=f.app.view(0,{projectId:'p'}).rows[0];
 assert.equal(row.status,'验收阻塞');assert.match(row.detail,/步骤 check 的验收标记为阻塞/);assert.doesNotMatch(row.detail,/自动接续：/);
 assert.deepEqual(row.actions.map(a=>a.id),['stop-work']);assert.equal(f.api.authorization(grant).revoked,true);assert.equal(f.tasks[0].state,'running');
 assert.equal(f.hints.length,1);assert.equal(f.hints[0].state,'blocked');
 assert.deepEqual(f.hints.find(h=>h.progress)?.progress,{resourceId:'ashub-project-progress',running:1,confirmation:0});
 assert.equal(f.app.view().actions.length,0);
 f.plan.steps[1].attempts=[];f.save();assert.equal(f.app.view().rows[0].actions[0].label,'恢复接续');
 await f.messages.pump();assert.equal(f.sent.length,0);
});
test('queued obsolete notification is cancelled when coordinator progresses independently',async t=>{
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();f.advance();const key=f.app.records()[0].pending.key;
 f.plan.steps.forEach(s=>s.attempts=[{id:'a',review:{decision:'accepted'}}]);f.save();f.advance();await f.messages.pump();assert.equal(f.sent.length,0);assert.equal(f.api.lookup(key).state,'cancelled');f.advance();assert.equal(f.app.records()[0].state,'completed');
});

test('pause preserves an in-flight receipt; resume cannot overlap it or accept a stale approval',async t=>{
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();f.advance();await f.messages.pump();
 const row=f.app.view().rows[0];const stale=f.app.prepare('enable',row.actions[0].values);
 f.app.prepare('pause',row.actions[0].values).execute();
 assert.equal(f.app.records()[0].enabled,false);assert(f.app.records()[0].pending);
 assert.throws(()=>stale.execute('stale'),/变化/);
 assert.throws(()=>f.authorize(),/尚在运行/);
 f.sent[0].settled('completed');f.authorize();f.advance();await f.messages.pump();assert.equal(f.sent.length,2);
});

// Capture each durable plugin write together with the host receipt store. Each
// checkpoint is a possible process-loss boundary, not just a final-state assert.
test('restart at the first completion checkpoint cannot repeat a no-progress coordination turn',async t=>{
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();f.advance();await f.messages.pump();f.sent[0].settled('completed');
 const checkpoints=[],save=f.app.save.bind(f.app);f.app.save=r=>{save(r);checkpoints.push({record:structuredClone(r),store:fs.readFileSync(f.messageFile,'utf8')})};
 f.app.tick();assert(checkpoints.length);f.hostRestart(checkpoints[0]);f.advance();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,1,'a finished no-progress turn must never be re-enqueued after a crash');assert.equal(f.app.records()[0].state,'stalled');
});
test('a pause checkpoint and legacy paused record cannot resurrect a queued notice after host restart',async t=>{
 for(const legacy of [false,true]){
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();f.advance();const previousStore=fs.readFileSync(f.messageFile,'utf8');
 const checkpoints=[],save=f.app.save.bind(f.app);f.app.save=r=>{save(r);checkpoints.push({record:structuredClone(r),store:fs.readFileSync(f.messageFile,'utf8')})};
 const a=f.app.view().rows[0].actions[0];checkpoints.length=0;f.app.prepare(a.id,a.values).execute();
 const checkpoint=checkpoints.find(c=>!c.record.enabled);assert(checkpoint);
 checkpoint.store=JSON.stringify({...JSON.parse(legacy?previousStore:checkpoint.store),cleanShutdown:true});
 f.hostRestart(checkpoint);await f.messages.pump();assert.equal(f.sent.length,0,'paused work cannot recover a queued delivery');assert.equal(f.app.records()[0].enabled,false);
 }
});
test('expired authorization in the pre-submission crash window pauses only its workflow',async t=>{
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();
 // Reserve the plugin intent but emulate process loss before the host submission.
 const submit=f.services.messages.submit;f.services.messages={...f.services.messages,submit:()=>({state:'queued'})};f.advance();f.services.messages={...f.services.messages,submit};
 const r=f.app.records()[0];assert(r.pending);assert.equal(f.api.lookup(r.pending.key),undefined);
 f.advance(8*86400000);assert.equal(f.app.fault,null,'normal expiry must not disable the whole plugin');assert.equal(f.app.records()[0].enabled,false);assert.equal(f.sent.length,0);
});
test('full host restart recovers only unstarted notices and never replays a running turn',async t=>{
 for(const running of [false,true]){
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();f.advance();const key=f.app.records()[0].pending.key;
 if(running)await f.messages.pump();f.hostRestart();await f.messages.pump();await f.messages.pump();
 assert.equal(f.sent.length,1);assert.equal(f.api.lookup(key).state,running?'interrupted':'running');if(running)assert.equal(f.app.records()[0].enabled,false);
 }
});

test('clean restart after cancelling an obsolete notice continues the new ready step without repeating the old notice',async t=>{
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();f.advance();const key=f.app.records()[0].pending.key;
 f.plan.steps[0].attempts[0].review={decision:'accepted'};f.save();
 let checkpoint;const cancel=f.api.cancel;
 f.services.messages={...f.api,cancel:k=>{cancel(k);checkpoint={record:structuredClone(f.app.records()[0]),store:fs.readFileSync(f.messageFile,'utf8')}}};
 f.app.tick();assert(checkpoint);assert.equal(f.api.lookup(key).state,'cancelled');
 checkpoint.store=JSON.stringify({...JSON.parse(checkpoint.store),cleanShutdown:true});
 f.hostRestart(checkpoint);f.advance();f.advance();await f.messages.pump();await f.messages.pump();
 assert.equal(f.sent.length,1,'internal supersession must not pause the workflow as an interrupted execution');
 assert.notEqual(f.sent[0].d.key,key);assert.match(f.sent[0].d.message,/1 项 ready/);assert.equal(f.api.lookup(key).state,'cancelled');
});

test('supersession recovery never overrides user stop or replays an uncertain running notice',async t=>{
 for(const mode of ['stop','running']){
 const f=fixture(t);f.authorize();f.tasks[0].state='completed';f.advance();f.advance();
 const r=f.app.records()[0];r.pending.superseded=true;f.app.save(r);
 if(mode==='stop'){f.api.cancel(r.pending.key);f.messages.stopTarget('owner');}else await f.messages.pump();
 f.hostRestart();f.advance();await f.messages.pump();
 assert.equal(f.sent.length,mode==='stop'?0:1);assert.equal(f.app.records()[0].enabled,false);
 assert.equal(f.app.records()[0].state,mode==='stop'?'paused':'error');
 }
});
