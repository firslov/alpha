const {test} = require('node:test');
const assert = require('node:assert/strict');
const {env, ts, fs, path, vm, root} = require('./harness.cjs');
const {Node} = require('./stream-dom.cjs');

// Exercise the production handlers and the same post-frame hook as SessionView.
const source = ts.createSourceFile('sse.js',fs.readFileSync(path.join(root,'web/js/sse.js'),'utf8'),ts.ScriptTarget.Latest,true);
const methods = new Map();
function visit(n) {
  if (ts.isMethodDeclaration(n)) methods.set(n.name.text,n.getText(source));
  ts.forEachChild(n,visit);
}
visit(source);
function fixture() {
  const document = new Node(), lang = {value:'en'};
  document.createElement = tag => new Node(tag);
  const t = key => key;
  const e = env({modules:{'../i18n.js':{lang,t},'../utils.js':{}},globals:{document}});
  const activity = e.load('web/js/stream/activity.js');
  const group = e.load('web/js/stream/tool-group.js');
  const s = {streamEl:new Node(),state:{replaying:false},toolGroup:{},scroll:{stickToBottom:false},liveOutput:{rows:new Map()}};
  document.append(s.streamEl); activity.resetActivity(s);
  const noop = ()=>{};
  Object.assign(e.context,group,{ t, closeReply:noop, finalizeThinking:noop, startNewSegment:noop,
    activityFrameTime:activity.activityFrameTime,finishToolRow:e.load('web/js/stream/renderers.js').finishToolRow,
    TODO_TOOL_NAME:'todolist',SWARM_TOOL_NAME:'agentswarm',SUBAGENT_TOOL_NAMES:{},
    saIdFromToolId:id=>id?.split('-tool-')[0]??'',
    appendLiveOutputChunk:noop, maybeScroll:noop, absorbAsToolBody:()=>false,
    buildToolRow(p) {const row=new Node();row.className='tool-row';row.dataset.toolName=p.name;row.dataset.callId=p.toolCallId;return row;},
    trackToolRow(session,row) {session.liveOutput.rows.set(row.dataset.callId,row);} });
  const fire = (name,p) => {
    if (name.startsWith('agent:tool-')) vm.runInContext(`({${methods.get(name)}})['${name}']`,e.context).call(s,p);
    activity.activityEvent(s,name);
  };
  const start = (toolCallId,name='read_file') => fire('agent:tool-started',{toolCallId,name});
  const end = (toolCallId,rawOutput='',extra={}) => fire('agent:tool-completed',{toolCallId,rawOutput,...extra});
  const lines = () => s.streamEl.querySelectorAll('.auto-progress');
  return {s,document,lang,activity,fire,start,end,lines,text:()=>lines()[0]?.textContent??''};
}
test('simple calls stay quiet; one live line counts distinct top-level calls, not success',()=>{
  const x=fixture();x.fire('agent:processing-start');
  x.start('one');x.end('one');x.start('two','grep');x.start('two','grep');assert.equal(x.lines().length,0);
  x.start('three','edit_file');assert.equal(x.lines().length,1);assert.match(x.text(),/1 returned/);
  assert(x.lines()[0].parentNode.classList.contains('execution-activity-head'),'progress stays inside the disclosure header');
  x.end('three','',{exitCode:2});x.end('three');assert.match(x.text(),/2 returned/);assert.match(x.text(),/1 issue/);
  x.end('two');assert.match(x.text(),/3 returned/);assert.doesNotMatch(x.text(),/success|complete/i);
  x.fire('agent:todo');x.start('four');assert.equal(x.lines().length,0);
});
test('plan and review replace inferred progress with actual snapshot or decision, not input or free text',()=>{
  const x=fixture();x.fire('agent:processing-start');x.start('1','project_work_plan');
  assert.match(x.text(),/Workflow/);
  x.end('1',JSON.stringify({steps:[{id:'a',state:'accepted'},{id:'b',state:'dispatched'},{id:'c',state:'waiting'}]}));
  assert.match(x.text(),/1\/3 accepted/);assert.match(x.text(),/1 dispatched/);
  x.start('2','project_work_review');x.end('2',JSON.stringify({step:'b',decision:'revise',completed:false}));
  assert.match(x.text(),/Revision requested/);assert.doesNotMatch(x.text(),/accepted/);
  x.start('3','project_work_status');x.end('3','unstructured output: 100% accepted');
  assert.doesNotMatch(x.text(),/accepted/);assert.equal(x.lines().length,1);
  x.start('4','project_work_plan');x.end('4','{"steps":[{"id":"fake","state":"accepted"}]}',{isError:true});
  assert.doesNotMatch(x.text(),/accepted/);assert.match(x.text(),/issue/);
  x.start('5','grep');assert.doesNotMatch(x.text(),/Workflow/);
});
test('batch dispatch counts only explicit receipts, not skipped steps, notes or acceptance',()=>{
  const x=fixture();x.fire('agent:processing-start');
  const batch={work:'wave',results:[{step:'a',state:'dispatched',taskId:'t1'},
    {step:'b',state:'not_started',note:'accepted'}, {step:'c',state:'receipt_pending',attempt:'k'}],notAttempted:['d','e']};
  x.start('1','project_work_dispatch');x.end('1',JSON.stringify(batch));
  assert.equal(x.text(),'Workflow · Dispatch · 1 dispatched · 1 pending receipt · 2 not attempted · 1 not started');
  x.lang.value='zh';x.document.dispatchEvent({type:'langchange'});
  assert.equal(x.text(),'工作流 · 派发 · 已派发 1 · 回执待核 1 · 未尝试 2 · 未启动 1');
  x.start('2','conversation_send_batch');x.end('2',JSON.stringify({results:[
    {id:'a',state:'accepted',taskId:'t1',taskState:'completed'}, {id:'b',state:'busy'},
    {id:'c',state:'receipt_pending',taskId:'t2'}],notAttempted:['d']}));
  assert.equal(x.text(),'批量发送 · 已派发 1 · 回执待核 1 · 未尝试 1 · 忙碌 1');
  x.start('3','project_work_dispatch');x.end('3',JSON.stringify({work:'wave',results:[
    {step:'a',state:'dispatched',taskId:'t1'},{step:'b',state:'dispatched',taskId:'t2'}],notAttempted:[]}));
  assert.equal(x.text(),'工作流 · 派发 · 已派发 2 · 回执待核 0 · 未尝试 0');
});
test('real project dispatch through the SSE handler: prepared B stops ABC without hiding A or C',async t=>{
  const {workflow}=await import('../examples/extensions/project-management/work.mjs');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'progress-work-'));
  const disposals=[], sent=[];
  t.after(()=>{for(const dispose of disposals) dispose();fs.rmSync(dir,{recursive:true,force:true});});
  const ids=['A','B','C'], work='wave';
  const run=workflow({
    services:{dataDirectory:dir},bus:new (require('node:events').EventEmitter)(),onDispose:fn=>disposals.push(fn),
    agent:{getTools:()=>[{name:'conversation_send'}]},
    list:()=>['ashub:collaboration:dispatch-receipt','ashub:work:guard-dispatch','tool:execute','tool:conversation_send'],
    async call(name,p){
      if(name==='ashub:catalog') return {currentProjectId:'p',currentId:'lead',
        conversations:['lead',...ids].map(id=>({id,projectId:'p'}))};
      if(name==='ashub:collaboration:dispatch-receipt') return sent.find(r=>r.requestKey===p.requestKey)??null;
      assert.equal(name,'ashub:work:guard-dispatch');
      const taskId='task-'+p.id;
      p.before({projectId:'p',taskId},false);
      sent.push({recipientId:p.id,taskId,requestKey:p.requestKey,
        messageDigest:require('node:crypto').createHash('sha256').update(p.message).digest('hex')});
      return {exitCode:0,content:JSON.stringify({taskId})};
    }
  });
  await run('plan',{work,goal:'test',steps:ids.map(id=>({id,member:id,output:'fixture',criteria:'checked'}))});
  const brief=await run('brief',{work,step:'B',compact:true});
  const batch=await run('dispatch',{work,steps:ids});
  assert.deepEqual(batch.results.map(r=>[r.step,r.state]),[['A','dispatched'],['B','prepared']]);
  assert.equal(batch.results[1].attempt,brief.attempt);
  assert.deepEqual(batch.notAttempted,['C']);
  const x=fixture();x.fire('agent:processing-start');x.start('abc','project_work_dispatch');x.end('abc',JSON.stringify(batch));
  assert.equal(x.text(),'Workflow · Dispatch · 1 dispatched · 0 pending receipt · 1 not attempted · 1 prepared');
  x.lang.value='zh';x.document.dispatchEvent({type:'langchange'});
  assert.equal(x.text(),'工作流 · 派发 · 已派发 1 · 回执待核 0 · 未尝试 1 · 已准备未派发 1');
  const single=await run('dispatch',{work,step:'B'});
  assert.deepEqual(sent.map(r=>r.recipientId),['A']);
  x.start('b','project_work_dispatch');x.end('b',JSON.stringify(single));
  assert.equal(x.text(),'工作流 · 派发 · 已准备未派发');
});
test('uncertain, single and malformed dispatch receipts never synthesize a batch or a review',()=>{
  const x=fixture();x.fire('agent:processing-start');
  const batch={work:'wave',results:[{step:'a',state:'receipt_pending'}],notAttempted:['b']};
  x.start('a','project_work_dispatch');x.end('a',JSON.stringify(batch));
  assert.match(x.text(),/0 dispatched · 1 pending receipt · 1 not attempted/);
  const cases=[{taskId:'single'}, {...batch,notAttempted:['a']}, {...batch,notAttempted:null},
    {...batch,results:[{step:'a',state:'dispatched'}]}, {...batch,results:[{step:'a',state:'accepted'}]},
    {...batch,steps:[{id:'a',state:'accepted'}],results:[]}, {...batch,notAttempted:Array.from({length:12},(_,i)=>String(i))}];
  for(const [i,value] of cases.entries()) {
    x.start('c'+i,'project_work_dispatch');x.end('c'+i,JSON.stringify(value));
    assert.match(x.text(),/Call returned/);assert.doesNotMatch(x.text(),/dispatched|accepted/);
  }
  x.start('error','project_work_dispatch');x.end('error',JSON.stringify(batch),{isError:true});
  assert.match(x.text(),/Call issue/);
});
test('single dispatch and receipt lookup surface pending receipts without implying delivery or review',()=>{
  const x=fixture();x.fire('agent:processing-start');
  const pending=JSON.stringify({state:'receipt_pending',attempt:'k',note:'accepted'});
  x.start('one','project_work_dispatch');x.end('one',pending);
  assert.equal(x.text(),'Workflow · Dispatch · Pending receipt');
  x.lang.value='zh';x.document.dispatchEvent({type:'langchange'});
  assert.equal(x.text(),'工作流 · 派发 · 回执待核');
  x.start('link','project_work_link');x.end('link','{"state":"receipt_pending"}');
  assert.equal(x.text(),'工作流 · 核对回执 · 回执待核');
  x.start('other','project_work_dispatch');x.end('other','{"note":"receipt_pending"}');
  assert.equal(x.text(),'工作流 · 派发 · 调用已返回');
  x.start('failed','project_work_dispatch');x.end('failed',pending,{isError:true});
  assert.equal(x.text(),'工作流 · 派发 · 调用异常');
});
test('a busy replay boundary counts only new live calls and respects a restored active Todo',()=>{
  const x=fixture();x.s.state.replaying=true;x.fire('agent:processing-start');x.start('old','workflow_debug');
  x.s.state.isProcessing=true;x.s._replayWireDone=true;x.fire('hub:replay-done');x.s.state.replaying=false;
  x.start('1');x.start('2');assert.equal(x.lines().length,0);x.start('3');assert.match(x.text(),/3 pending/);
  x.s._todoBlock=new Node();x.s.streamEl.append(x.s._todoBlock);x.fire('hub:replay-done');
  x.start('4','workflow_debug');assert.equal(x.lines().length,0);
});
test('real debug phase belongs only to its live tool; terminal frames and reset clear progress',()=>{
  for(const terminal of ['agent:processing-done','agent:cancelled','agent:error','reset']) {
    const x=fixture();x.fire('agent:processing-start');x.start('w','workflow_debug');
    const chunk = id=>x.fire('agent:tool-output-chunk',{toolCallId:id,chunk:'Round 2: verify\n'});
    chunk('other');assert.doesNotMatch(x.text(),/Verify/);chunk('w');assert.match(x.text(),/Round 2.*Verify/);
    x.lang.value='zh';x.document.dispatchEvent({type:'langchange'});assert.match(x.text(),/第 2 轮/);
    if(terminal==='reset')x.activity.resetActivity(x.s);else x.fire(terminal);
    chunk('w');x.end('w');assert.equal(x.lines().length,0);
  }
});
test('replay and nested tools do not invent progress; turns and sessions are independent',()=>{
  const x=fixture(), y=fixture();x.s.state.replaying=true;x.fire('agent:processing-start');x.start('a','project_work_plan');
  x.start('b');x.start('c');assert.equal(x.lines().length,0);x.fire('agent:processing-done');x.s.state.replaying=false;
  x.fire('agent:processing-start');x.s._subagent=new Node();x.s._saBlocksBySaId=new Map([['s3',x.s._subagent]]);
  x.start('s3-tool-1','workflow_debug');x.start(undefined,'workflow_debug');
  x.start('d');x.start('e');assert.equal(x.lines().length,0);x.start('f');assert.equal(x.lines().length,1);
  x.s._subagent=null;
  y.fire('agent:processing-start');y.fire('agent:todo');y.start('w','workflow_debug');assert.equal(y.lines().length,0);
  assert.equal(x.lines().length,1);x.fire('agent:processing-start');assert.equal(x.lines().length,0);
});
