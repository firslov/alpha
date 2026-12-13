import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Continuation } from '../continuation.mjs';

function fixture(t) {
  const dataDirectory=fs.mkdtempSync(path.join(os.tmpdir(),'workflow-display-'));
  const tasks=[],requests=[];
  const host={projects:[{id:'p',name:'Test project',sessionIds:['owner','member']}],
    sessions:[{instanceId:'owner',kind:'agent',title:'Coordinator'},{instanceId:'member',kind:'agent'}]};
  const app=new Continuation({dataDirectory,host:{snapshot:()=>host},messages:{lookup:()=>undefined},
    collaboration:{snapshot:()=>tasks,workflowRequests:()=>requests}},{now:()=>1000});
  t.after(()=>{app.stop();fs.rmSync(dataDirectory,{recursive:true,force:true});});
  const put=(name,data)=>app.db.prepare('INSERT INTO work VALUES (?,?,?,?)').run('p','owner',name,JSON.stringify(data));
  const read=(name,locale,viewKey='current-0')=>{
    const view=app.readProjectView({projectId:'p',viewKey,locale});
    const row=view.rows.find(row=>row.title===name);assert.ok(row,`Missing row ${name}`);return row;
  };
  return {app,tasks,requests,put,read};
}
const step=(id,dependsOn=[],attempts=[])=>({id,member:'member',dependsOn,attempts});

test('mixed member work, review and dispatch stay visible alongside a verified approval',t=>{
  const {tasks,requests,put,read}=fixture(t);
  const steps=[step('run',[],[{id:'a',taskId:'run'}]),step('queue',[],[{id:'b',taskId:'queue'}]),
    step('review',[],[{id:'c',taskId:'review'}]),step('failed',[],[{id:'d',taskId:'failed'}]),
    step('next'),step('not-ready',['review']),step('unknown',[],[{id:'e',taskId:'unknown'}]),step('other-run',[],[{id:'f',taskId:'other-run'}])];
  for(const [id,state] of [['run','running'],['queue','queued'],['review','completed'],['failed','failed']])
    tasks.push({id,state,sourceId:'owner',recipientId:'member'});
  put('parallel',{goal:'Fixture goal',spec:{goal:'Fixture goal'},steps});
  requests.push({taskId:'run',conversationId:'member',requestId:'expired',expiresAt:1000},
    {taskId:'queue',conversationId:'member',requestId:'wrong-state',expiresAt:3000});
  const zh=read('parallel','zh');
  assert.equal(zh.status,'成员正在执行');assert.equal(zh.approvalRequestId,undefined);
  for(const text of ['1 项成员正在执行','1 项成员任务排队中','1 项待协调验收','1 项任务结果待核对','1 项待派发'])
    assert.ok(zh.detail.includes(text),`${text} missing from ${zh.detail}`);
  tasks.push({id:'other-run',state:'running',sourceId:'owner',recipientId:'member'});
  requests.push({taskId:'run',conversationId:'member',requestId:'confirmed-origin',expiresAt:3000});
  const en=read('parallel','en');
  assert.equal(en.status,'Needs your confirmation');assert.equal(en.approvalRequestId,'confirmed-origin');
  assert.equal(en.conversationId,'member');
  for(const text of ['1 member task running','1 member task queued','1 awaiting coordinator review','1 task result to check','1 ready to dispatch'])
    assert.ok(en.detail.includes(text),`${text} missing from ${en.detail}`);
});

test('a missing receipt or a dependency alone never implies waiting for a member or the user',t=>{
  const {put,read}=fixture(t);
  put('blocked',{goal:'Fixture',spec:{goal:'Fixture'},steps:[step('first',[],[{id:'x',taskId:'unknown'}]),step('second',['first'])]});
  const row=read('blocked','en');
  assert.equal(row.status,'Receipt needs review');assert.equal(row.approvalRequestId,undefined);
  assert.doesNotMatch(row.detail,/ready to dispatch|your approval/i);
});

test('ended iterations distinguish confirmed streak, actual settlement and upper limit; older records degrade',t=>{
  const {put,read}=fixture(t);
  const plan=(history,round)=>({goal:'Sample goal',spec:{goal:'Sample goal',iteration:{reviewStep:'close',maxRounds:6,confirmations:2}},
    steps:[step('close',[],[{id:'final',review:{decision:'accepted'}}])],iteration:{state:'completed',round,streak:2,...(history?{history}:{})}});
  const history=(...outcomes)=>outcomes.map((outcome,i)=>({round:i+1,outcome}));
  put('two',plan(history('met','met'),2));
  put('four',plan(history('progress','progress','met','met'),4));
  put('old',plan(undefined,4));
  for(const [name,rounds] of [['two',2],['four',4]]) {
    const en=read(name,'en','ended-0'), zh=read(name,'zh','ended-0');
    assert.equal(en.status,'Completed · 2 consecutive passes');
    assert.match(en.detail,new RegExp(`${rounds} rounds settled · Round limit: 6 · 2/2 consecutive passes`));
    assert.match(zh.detail,new RegExp(`实际结算 ${rounds} 轮 · 上限 6 轮 · 连续达标 2/2`));
  }
  const old=read('old','en','ended-0');
  assert.equal(old.status,'Completed · 2 consecutive passes');
  assert.match(old.detail,/Round limit: 6/);assert.doesNotMatch(old.detail,/rounds settled|undefined|NaN/);
});

test('incomplete or unordered iteration history never supplies a settlement total',t=>{
  const {put,read}=fixture(t);
  const first={round:1,outcome:'progress'},second={round:2,outcome:'progress'},third={round:3,outcome:'met'};
  for(const [name,history] of [['malformed',[first,null,{}]],['unordered',[second,first,third]],['truncated',[first,second]],['legacy',undefined]]) {
    for(const state of ['completed','limited']) {
      const title=`${name}-${state}`;
      put(title,{goal:'Fixture',spec:{goal:'Fixture',iteration:{maxRounds:3,confirmations:1}},
        steps:[step('close',[],[{id:'final',review:{decision:'accepted'}}])],iteration:{state,round:3,streak:Number(state==='completed'),history}});
      const en=read(title,'en','ended-0'),zh=read(title,'zh','ended-0');
      assert.match(en.status,state==='completed'?/^Completed · 1 consecutive pass$/:/limit/i);
      assert.match(en.detail,/Round limit: 3/);assert.match(zh.detail,/上限 3 轮/);
      assert.doesNotMatch(`${en.status}\n${en.detail}`,/rounds? settled|undefined|NaN/i);
      assert.doesNotMatch(`${zh.status}\n${zh.detail}`,/已结算|实际结算|undefined|NaN/);
    }
  }
  put('legacy-attempt-cap',{goal:'Fixture',spec:{goal:'Fixture',iteration:{maxRounds:3,confirmations:1}},
    steps:[step('close',[],[1,2,3].map(id=>({id,review:{decision:'revise'}})))],iteration:{state:'active',round:1,streak:0}});
  const capped=read('legacy-attempt-cap','en','ended-0');
  assert.equal(capped.status,'Round 1 · close used all 3 attempts');
  assert.match(capped.detail,/Round limit: 3/);
  assert.doesNotMatch(capped.detail,/rounds? settled/);
  put('legacy-attempt-cap-no-round',{goal:'Fixture',spec:{goal:'Fixture',iteration:{maxRounds:3,confirmations:1}},
    steps:[step('close',[],[1,2,3].map(id=>({id,review:{decision:'revise'}})))],iteration:{state:'active',streak:0}});
  assert.equal(read('legacy-attempt-cap-no-round','en','ended-0').status,'close used all 3 attempts');
  assert.equal(read('legacy-attempt-cap-no-round','zh','ended-0').status,'close 步骤已用尽 3 次尝试');
});
