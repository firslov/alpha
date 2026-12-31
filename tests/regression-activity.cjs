const {env,check,assert,results,ts,vm,fs,path,root}=require('./harness.cjs');
const {Node}=require('./stream-dom.cjs');
function fixture(){
 const document=new Node();document.createElement=tag=>new Node(tag);let lang='en';
 const e=env({modules:{'../utils.js':{escape:s=>String(s??'')},'../i18n.js':{lang:{get value(){return lang}},t:(k,p)=>lang+':'+k+(p?.n??'')}},globals:{document}});
 const activity=e.load('web/js/stream/activity.js'),groups=e.load('web/js/stream/tool-group.js');
 Object.assign(e.context,{activityFrameTime:activity.activityFrameTime,finishToolRow:e.load('web/js/stream/renderers.js').finishToolRow,ensureStepInspector:e.load('web/js/stream/live-output.js').ensureStepInspector});
 const session={streamEl:new Node(),state:{replaying:true},toolGroup:{},scroll:{stickToBottom:true}};
 document.append(session.streamEl);activity.resetActivity(session);
 const node=(cls,text='')=>{const n=new Node();n.className=cls;n.textContent=text;return n};
 function tool(name='read',s=session){const row=node('tool-row',name+' technical arguments');row.dataset.toolName=name;groups.appendToGroup(s,row);groups.bumpToolCount(s);return row;}
 const box=()=>session.streamEl.querySelector('.execution-activity');
 const finish=(name='agent:processing-done')=>{groups.closeToolGroup(session);activity.activityEvent(session,name)};
 return {e,activity,groups,session,document,node,tool,box,finish,lang(){lang='zh';document.dispatchEvent({type:'langchange'});}};
}
function sseHandler(x,name){
 const sf=ts.createSourceFile('sse.js',fs.readFileSync(path.join(root,'web/js/sse.js'),'utf8'),ts.ScriptTarget.Latest,true);
 let method;function walk(n){if(ts.isMethodDeclaration(n)&&n.name?.text===name)method=n;ts.forEachChild(n,walk);}walk(sf);
 return vm.runInContext('({'+method.getText(sf)+'})['+JSON.stringify(name)+']',x.e.context);
}
function completionFixture(){
 const x=fixture();
 const {createSubagentBlock,renderSubagentCancellation}=x.e.load('web/js/stream/renderers.js');
 Object.assign(x.e.context,{refreshActivity:x.activity.refreshActivity,createSubagentBlock,renderSubagentCancellation,renderToolBody:lines=>x.node('tool-body',lines.join('\n')),t:k=>'en:'+k});
 const complete=sseHandler(x,'agent:tool-completed');
 function launch(id){
  const block=x.node('subagent-block'),head=x.node('subagent-head'),spinner=x.node('subagent-spinner'),icon=x.node('subagent-icon','initial'),result=x.node('subagent-result');
  head.append(icon,spinner);result.hidden=true;block.append(head,x.node('subagent-meta'),result);block.dataset.callId=id;
  x.groups.insertStreamNode(x.session,block);(x.session._saBlocksByCallId??=new Map()).set(id,block);
  return {block,head,spinner,icon,result};
 }
 return {...x,launch,complete:p=>complete.call(x.session,p)};
}
function swarmFixture(){
 const x=completionFixture();
 // The swarm templates contain nested div/span elements; retain their tree.
 class HtmlNode extends Node {
  set innerHTML(html){
   this.textContent='';const stack=[this];
   for(const token of html.matchAll(/<\/([\w-]+)>|<([\w-]+)([^>]*)>|([^<]+)/g)){
    if(token[1]){stack.pop();continue;}
    if(token[2]){const child=new HtmlNode(token[2]);child.className=/class="([^"]*)"/.exec(token[3])?.[1]??'';stack.at(-1).append(child);if(!token[3].endsWith('/'))stack.push(child);}
    else if(token[4])stack.at(-1)._text+=token[4];
   }
  }
 }
 x.document.createElement=tag=>new HtmlNode(tag);
 Object.assign(x.e.context,{readSwarmOutcome:x.e.load('web/js/stream/swarm-result.js').readSwarmOutcome,insertStreamNode:x.groups.insertStreamNode,escape:s=>String(s),t:(k,p)=>'en:'+k+(p?.n??''),closeReply(){},closeToolGroup:x.groups.closeToolGroup,finalizeThinking(){},startNewSegment(){},TODO_TOOL_NAME:'todolist',SWARM_TOOL_NAME:'agentswarm'});
 const start=sseHandler(x,'agent:tool-started');
 const {synthesizeBranchFrames}=x.e.load('src/hub.ts','export {synthesizeBranchFrames};');
 function rebuild(output,items=['a','b']){
  x.session._replayFrag=new Node();
  const frames=synthesizeBranchFrames({id:'test'},[
   {role:'user',content:'Review files'},
   {role:'assistant',content:'',tool_calls:[{id:'swarm-call',function:{name:'agentswarm',arguments:JSON.stringify({items})}}]},
   {role:'tool',tool_call_id:'swarm-call',content:output},
  ]);
  for(const frame of frames){
   const f=JSON.parse(frame.split('\n').find(l=>l.startsWith('data: ')).slice(6));
   if(f.meta.name==='agent:tool-started')start.call(x.session,f.payload);
   if(f.meta.name==='agent:tool-completed')x.complete(f.payload);
   x.activity.activityEvent(x.session,f.meta.name);
  }
  for(const n of [...x.session._replayFrag.children])x.session.streamEl.append(n);
  x.session._replayFrag=null;
 }
 return {...x,rebuild};
}
function nativeFixture(){
 const x=swarmFixture();
 const sf=ts.createSourceFile('sse.js',fs.readFileSync(path.join(root,'web/js/sse.js'),'utf8'),ts.ScriptTarget.Latest,true);
 for(const stmt of sf.statements)if(ts.isVariableStatement(stmt))for(const decl of stmt.declarationList.declarations){
  if(['saMaps','saIdFromToolId','SUBAGENT_TOOL_NAMES',
      'taskKey','nativeTasks','rememberTask','taskRunning','renderTask','linkTask'].includes(decl.name.text))
   x.e.context[decl.name.text]=vm.runInContext('('+decl.initializer.getText(sf)+')',x.e.context);
 }
 Object.assign(x.e.context,{buildToolRow:p=>x.node('tool-row',p.toolCallId),trackToolRow(){},appendToGroup:x.groups.appendToGroup,bumpToolCount:x.groups.bumpToolCount});
 const handler=name=>sseHandler(x,name).bind(x.session);
 return {...x,start:handler('agent:tool-started'),child:handler('subagent:started'),done:handler('subagent:done')};
}
(async()=>{
 for(const replaying of [false,true])await check('Late thinking stays before its intact reply; later tools stay after (replay='+replaying+')',()=>{
  const x=fixture(),s=x.session;s.state.replaying=replaying;s.reply={};
  if(replaying)s._replayFrag=new Node();const root=s._replayFrag||s.streamEl;
  const reply=x.node('agent-reply','**Start');x.groups.append(s,reply);s.reply.current=reply;
  const pending=x.node('agent-box pending','queued');root.append(pending);
  for(const text of ['First summary','Second summary']){const thought=x.node('thinking-block',text);thought.dataset.activityDone='1';x.groups.append(s,thought);}
  assert(root.children.length===3&&root.children[0].classList.contains('execution-activity'));
  assert(root.children[1]===reply&&root.children[2]===pending);
  assert(root.children[0].querySelectorAll('.thinking-block').length===2,'same reply summaries should remain grouped');
  reply.textContent+=' end**';s.reply.current=null;x.tool();
  assert(root.children[0].querySelectorAll('.tool-row').length===0,'subsequent tool was moved before the reply');
  assert(root.children[1]===reply&&root.children[2].querySelector('.tool-row')&&root.children[3]===pending);
  if(replaying)x.activity.activityEvent(s,'hub:replay-done');
  assert(root.children[0].dataset.state==='settled','finalized summary still spinning before the previous reply');
  assert(root.children[2].dataset.state==='running','new tool should own the live status');
  assert(reply.textContent==='**Start end**','summary insertion changed reply content');
  x.finish();
 });

 for (const replaying of [false,true]) await check('Activity replaces idle thinking across reply boundaries (replay='+replaying+')',()=>{
  const x=fixture(),s=x.session,think=x.e.load('web/js/stream/thinking.js');
  s.thinking={};s.state.replaying=replaying;
  if(replaying)s._replayFrag=new Node();
  const root=s._replayFrag||s.streamEl;
  think.showThinking(s);
  assert(root.querySelectorAll('.thinking').length===1,'initial waiting indicator missing');
  const reply=x.node('agent-reply','I will check the directory first.');x.groups.append(s,reply);
  x.tool();
  assert(root.querySelectorAll('.thinking').length===0,'idle indicator survived beside activity progress');
  assert(s.thinking.el===null,'stale thinking reference retained');
  assert(root.querySelectorAll('.execution-activity').length===1&&reply.parentNode===root);
  // Switching away/back remounts replayed nodes; it must not resurrect idle dots.
  if(replaying){for(const n of [...root.children])s.streamEl.append(n);s._replayFrag=null;s.state.replaying=false;}
  think.sweepOrphanThinking(s);
  assert(s.streamEl.querySelectorAll('.thinking').length===0);
  x.finish();x.activity.activityEvent(s,'agent:processing-start');think.showThinking(s);
  assert(s.streamEl.querySelectorAll('.thinking').length===1,'next turn lost its waiting indicator');
 });
 await check('Batch 100 replayed tool starts and results into one terminal activity scan',()=>{
  const x=fixture(),s=x.session,frag=s._replayFrag=new Node();
  let scans=0,visited=0;
  x.document.createElement=tag=>{
   const n=new Node(tag);
   n.querySelectorAll=function(selector){
    const matches=Node.prototype.querySelectorAll.call(this,selector);
    if(selector==='.tool-row'&&this.classList.contains('execution-activity-body')){scans++;visited+=matches.length;}
    return matches;
   };
   return n;
  };
  for(let i=0;i<100;i++){
   const row=x.tool();row.classList.add(i===99?'err':'ok');
   if(i%2===0)row.parentNode.append(x.node('diff-path','src/a.ts'));
   x.groups.refreshToolSummaries(row);
  }
  const ts=1700000000000;
  x.activity.beginActivityFrame(s,{ts});x.finish();
  const box=frag.children[0];
  console.log('replay 100 starts + results + done',JSON.stringify({scans,visited}));
  assert(scans===1&&visited===100);
  assert(box.dataset.state==='settled'&&box.dataset.attention==='false');
  assert(box.querySelector('.execution-activity-time').dateTime===new Date(ts).toISOString());
  assert(box.querySelector('.execution-activity-count').textContent==='en:activity.steps100');
  assert(box.querySelector('.execution-activity-changes').textContent==='en:activity.files1');
  box.querySelector('.execution-activity-head').click();
  assert(box.querySelector('.tool-row.err').parentNode.hidden);
  assert(!box.querySelector('.execution-activity-failures') && box.querySelectorAll('.tool-row.err').length===1);
  box.querySelector('.execution-activity-more').click();
  assert(!box.querySelector('.tool-row.err').parentNode.hidden);
 });
 for(const [terminal,label] of [['agent:cancelled','stopped'],['agent:error','interrupted']])await check('Replay preserves '+terminal+' across cleanup and late results',()=>{
  const x=fixture(),s=x.session,frag=s._replayFrag=new Node(),row=x.tool();
  x.finish(terminal);x.finish();row.classList.add('ok');x.groups.refreshToolSummaries(row);
  const box=frag.children[0];
  assert(box.dataset.state==='settled'&&box.dataset.attention===String(terminal==='agent:error'));
  assert(box.querySelector('.execution-activity-label').textContent==='en:activity.'+label);
  assert(x.e.timers.size===0);
 });
 await check('Unfinished replay flushes on idle or wire boundary; reset and disposal cancel it',()=>{
  for(const mode of ['idle','hub:replay-done','agent:processing-start','resetActivity','disposeActivity']){
   const x=fixture(),s=x.session,frag=s._replayFrag=new Node();
   x.tool();x.tool();const box=frag.children[0];
   assert(x.e.timers.size===1,mode);
   if(mode==='idle')[...x.e.timers.values()][0].fn();
   else if(mode.endsWith('Activity'))x.activity[mode](s);
   else x.activity.activityEvent(s,mode);
   assert(!x.e.timers.size,mode);
   if(!mode.endsWith('Activity')){
    assert(box.dataset.state==='running'&&box.querySelector('.execution-activity-count').textContent==='en:activity.steps2',mode);
   }
  }
 });
 await check('Collapsed todo follows only active work, clears at settlement and preserves the manual choice',()=>{
  const x=fixture(),s=x.session,api=x.e.load('web/js/stream/todo-block.js');
  const block=x.node('todo-block collapsed'),head=x.node('todo-head'),current=x.node('todo-current'),progress=x.node('todo-progress');
  head.append(current,progress);block.append(head,x.node('todo-list'));block._stickyWatch={};block.dataset.userToggled='1';
  s._todoBlock=block;s.streamEl.append(block);
  const update=todos=>api.updateTodoBlock(s,todos),done={title:'old',status:'done'},active=title=>({title,status:'in_progress'});
  update([done,active('  '),active('First'),{title:'Next'}]);
  assert(current.textContent==='First'&&progress.textContent==='1/3');
  update([done,done,active('Next')]);x.lang();assert(current.textContent==='Next'&&progress.textContent==='2/3');
  api.settleTodoBlock(s);assert(!current.textContent&&progress.textContent==='2/3');
  for(const items of [[{title:'Waiting'}],[done],[]]){
   update([active('Again')]);assert(current.textContent==='Again');
   update(items);assert(!current.textContent&&block.classList.contains('collapsed'));
  }
 });
 await check('Activity hides even one running tool without losing its arguments',()=>{
  const x=fixture(),row=x.tool(),box=x.box();
  assert(box.querySelector('.execution-activity-body').hidden,'tool details visible by default');
  assert(box.querySelector('.execution-activity-label').textContent==='en:activity.reading');
  assert(box.dataset.state==='running'&&box.querySelector('.tool-row')===row,'tool moved or state lost');
  const head=box.querySelector('.execution-activity-head');assert(head.tagName==='BUTTON'&&head.attrs['aria-expanded']==='false');
  head.click();assert(!box.querySelector('.execution-activity-body').hidden&&head.attrs['aria-expanded']==='true');
 });
 await check('Activity merges consecutive thoughts and tools while preserving manual disclosure',()=>{
  const x=fixture(),thought=x.node('thinking-block','full reasoning');thought.dataset.activityDone='1';x.groups.append(x.session,thought);const row=x.tool();
  const box=x.box(),head=box.querySelector('.execution-activity-head');head.click();
  x.groups.closeToolGroup(x.session);const next=x.node('thinking-block','next reasoning');next.dataset.activityDone='1';x.groups.append(x.session,next);row.classList.add('ok');x.finish();
  assert(x.session.streamEl.children.length===1&&box.querySelectorAll('.thinking-block').length===2);
  assert(!box.querySelector('.execution-activity-body').hidden&&box.dataset.state==='settled','completion changed manual disclosure');
 });
 await check('The activity preview needs a toggle only above twelve calls',()=>{
  for(const n of [12,13]){
   const x=fixture();for(let i=0;i<n;i++)x.tool().classList.add('ok');x.finish();
   x.box().querySelector('.execution-activity-head').click();
   const more=x.box().querySelector('.execution-activity-more');
   assert(more.hidden===(n===12));
   if(n===13){more.click();assert(!more.hidden);more.click();assert(!more.hidden);}
  }
 });
 for(const replaying of [false,true]) await check('One adjacent 31 + 17 call log with an inline preview (replay='+replaying+')',()=>{
  const x=fixture(),s=x.session;s.state.replaying=replaying;s.state.currentTurn=4;
  if(replaying)s._replayFrag=new Node();const root=s._replayFrag||s.streamEl;
  const batch=n=>Array.from({length:n},()=>{const row=x.tool();row.classList.add('ok');return row;});
  x.activity.activityEvent(s,'agent:processing-start');const first=batch(31);x.finish();
  const head=root.querySelector('.execution-activity-head');head.click();
  x.activity.activityEvent(s,'agent:processing-start');const second=batch(17);
  const changed=second.at(-1),diff=x.node('diff-path','src/app.ts');changed.parentNode.append(diff);
  const failed=second.at(-2);failed.classList.remove('ok');failed.classList.add('err');
  x.finish();
  const box=root.querySelector('.execution-activity');
  assert(root.children.length===1&&box.querySelector('.execution-activity-count').textContent==='en:activity.steps48');
  assert(box.querySelector('.execution-activity-changes').textContent==='en:activity.files1');
  assert(box.querySelector('.execution-activity-head')===head&&!box.querySelector('.execution-activity-body').hidden);
  assert(box.querySelectorAll('.tool-group-head').every(n=>n.hidden),'redundant nested disclosure');
  const calls=box.querySelectorAll('.activity-call'),more=box.querySelector('.execution-activity-more');
  assert(calls.length===48&&calls.every((n,i)=>n.hidden===(i>=12)));
  assert(changed.parentNode.hidden&&failed.parentNode.hidden&&diff.parentNode===changed.parentNode);
  assert(more.textContent==='en:activity.showMore36');more.click();
  assert(!changed.parentNode.hidden&&!failed.parentNode.hidden&&diff.parentNode===changed.parentNode);
  assert(calls.every(n=>!n.hidden)&&calls[0].querySelector('.tool-row')===first[0]&&calls.at(-1).querySelector('.tool-row')===changed);
  more.click();assert(calls.every((n,i)=>n.hidden===(i>=12)));
 });
 await check('Adjacent work logs never merge distinct turns or merge across a stop or visible approval',()=>{
  for(const boundary of ['query','stop','approval']){
   const x=fixture(),s=x.session;s.state.currentTurn=1;
   const a=x.tool();a.classList.add('ok');x.finish(boundary==='stop'?'agent:cancelled':'agent:processing-done');
   if(boundary==='query')s.state.currentTurn++;
   if(boundary==='approval')x.groups.append(s,x.node('permission-card','permission'));
   x.activity.activityEvent(s,'agent:processing-start');const b=x.tool();b.classList.add('ok');x.finish();
   assert(a.closest('.execution-activity')!==b.closest('.execution-activity'),'merged across '+boundary);
  }
 });
 await check('Activity replies and plans stay outside the technical disclosure',()=>{
  const x=fixture(),row=x.tool();row.classList.add('ok');const reply=x.node('agent-reply','important answer');x.groups.append(x.session,reply);
  const plan=x.node('todo-block','important plan');x.groups.insertStreamNode(x.session,plan);const row2=x.tool('write');
  assert(reply.parentNode===x.session.streamEl&&plan.parentNode===x.session.streamEl);
  assert(x.session.streamEl.querySelectorAll('.execution-activity').length===2&&row.closest('.execution-activity')!==row2.closest('.execution-activity'));
 });
 await check('Activity permission stays visible and pauses the animation until resolved',()=>{
  const x=fixture();x.tool();const card=x.node('permission-card');x.groups.append(x.session,card);x.activity.activityEvent(x.session,'permission:request');
  assert(card.parentNode===x.session.streamEl&&x.box().dataset.state==='waiting');
  card.classList.add('decided');x.activity.activityEvent(x.session,'permission:resolved');assert(x.box().dataset.state==='running');
 });
 await check('Activity failed attempts stay in details without alarming the summary',()=>{
  const x=fixture(),row=x.tool();row.classList.add('err');x.groups.refreshToolSummaries(row);x.finish();const box=x.box();
  assert(box.dataset.attention==='false'&&!box.querySelector('.execution-activity-status'));
  assert(box.querySelector('.tool-row.err')===row,'failed attempt lost from details');
  assert(!box.querySelector('.execution-activity-failures') && box.querySelectorAll('.tool-row.err').length===1);
  assert(!/read|updated|success/i.test(box.querySelector('.execution-activity-label').textContent),'failed attempt reported as successful');
  assert(box.querySelector('.execution-activity-body').hidden&&box.dataset.state==='settled');
 });
 for(const replaying of [false,true])await check('Activity recovered tool attempt stays calm while running and completed (replay='+replaying+')',()=>{
  const x=fixture();x.session.state.replaying=replaying;
  const failed=x.tool('bash');failed.classList.add('err');x.groups.refreshToolSummaries(failed);
  assert(x.box().dataset.state==='running'&&x.box().dataset.attention==='false'&&!x.box().querySelector('.execution-activity-status'));
  const retry=x.tool('read_file');retry.classList.add('ok');x.groups.refreshToolSummaries(retry);
  const reply=x.node('agent-reply','Here is the directory analysis.');x.groups.append(x.session,reply);x.finish();
  assert(x.box().dataset.state==='settled'&&x.box().querySelector('.execution-activity-label').textContent==='Read 1 file');
  assert(reply.parentNode===x.session.streamEl&&failed.classList.contains('err')&&retry.classList.contains('ok'));
  x.box().querySelector('.execution-activity-head').click();x.lang();
  assert(!x.box().querySelector('.execution-activity-body').hidden&&x.box().querySelector('.tool-row.err')===failed);
  assert(x.box().dataset.attention==='false'&&!x.box().querySelector('.execution-activity-status'),'disclosure or language switch revived warning');
 });
 await check('Activity genuine reply interruption remains visible after cleanup',()=>{
  const x=fixture();x.tool().classList.add('err');
  const error=x.node('err-card','Connection lost; retry the request');x.groups.append(x.session,error);
  x.finish('agent:error');x.finish();x.lang();
  assert(x.box().dataset.state==='settled'&&x.box().dataset.attention==='true');
  assert(x.box().querySelector('.execution-activity-label').textContent==='zh:activity.interrupted');
  assert(error.parentNode===x.session.streamEl&&!error.hidden,'terminal error card folded away');
 });
 await check('Activity exposes confirmed changed files and deduplicates their paths',()=>{
  const x=fixture(),row=x.tool('edit');row.classList.add('ok');const body=row.parentNode;
  body.append(x.node('diff-path','src/app.ts'),x.node('diff-path','src/app.ts'),x.node('diff-path','src/style.css'));
  x.activity.refreshActivity(row);const badge=x.box().querySelector('.execution-activity-changes');
  assert(!badge.hidden&&badge.textContent==='en:activity.files2');
 });
 for(const name of ['agent:cancelled','agent:error'])await check('Activity '+name+' stops incomplete tool animation',()=>{
  const x=fixture();x.tool();x.finish(name);assert(x.box().dataset.state==='settled');
  assert(x.box().querySelector('.execution-activity-label').textContent===(name==='agent:cancelled'?'en:activity.stopped':'en:activity.interrupted'));
 });
 for(const terminal of ['agent:cancelled','agent:error'])for(const mode of ['completed','pending','delegated'])await check('Activity '+terminal+' survives cleanup completion ('+mode+')',()=>{
  const x=fixture();
  if(mode==='delegated'){const block=x.node('subagent-block');block.append(x.node('subagent-spinner'));x.groups.insertStreamNode(x.session,block);}
  else{const row=x.tool();if(mode==='completed')row.classList.add('ok');}
  x.finish(terminal);x.finish();x.finish();
  assert(x.box().dataset.state==='settled','cleanup restarted animation');
  assert(x.box().querySelector('.execution-activity-label').textContent===(terminal==='agent:cancelled'?'en:activity.stopped':'en:activity.interrupted'),'terminal state overwritten');
  x.activity.activityEvent(x.session,'agent:processing-start');x.tool();
  assert(x.session.streamEl.children.at(-1).dataset.state==='running','fresh turn inherited terminal state');
 });
 for(const throws of [false,true])await check('Ordinary tool completion refreshes its activity once after result handling (throws='+throws+')',()=>{
  const x=completionFixture(),row=x.tool('edit'),box=x.box(),body=box.querySelector('.execution-activity-body');
  const sibling=x.node('fixture-sibling');row.parentNode.append(sibling);
  const failure=Error('fixture result renderer failed'),snapshots=[];
  x.session.liveOutput={rows:new Map([['edit-call',row]])};
  Object.assign(x.e.context,{
   refreshToolSummaries(owner){x.groups.refreshToolSummaries(owner);},
   absorbAsToolBody(){return false;},
   renderDiffBlock(){if(throws)throw failure;return x.node('diff-path','src/app.ts');},
   maybeScroll(){},
  });
  const query=body.querySelectorAll;
  body.querySelectorAll=function(selector){
   if(selector==='.tool-row')snapshots.push({marked:!!row.querySelector('.tool-mark'),diff:!!this.querySelector('.diff-path')});
   return query.call(this,selector);
  };
  let caught;
  try{x.complete({toolCallId:'edit-call',exitCode:throws?1:0,resultDisplay:{body:{kind:'diff',diff:{},filePath:'src/app.ts'}}});}
  catch(error){caught=error;}
  assert(caught===(throws?failure:undefined),'completion changed the rendering error contract');
  assert(JSON.stringify(snapshots)===JSON.stringify([{marked:true,diff:!throws}]),JSON.stringify(snapshots));
  assert(row.classList.contains(throws?'err':'ok')&&box.dataset.attention==='false');
  const badge=box.querySelector('.execution-activity-changes');
  assert(throws?badge.hidden:badge.textContent==='en:activity.files1','incorrect file count at callback return');
 });
 await check('Activity rebuilt subagent result settles and retains raw output',()=>{
  const x=completionFixture(),a=x.launch('call');
  x.complete({toolCallId:'call',exitCode:0,rawOutput:'Historical review result'});x.finish();
  assert(!a.block.querySelector('.subagent-spinner')&&a.head.classList.contains('subagent-done'));
  assert(!a.result.hidden&&a.result.textContent==='Historical review result','replay result lost');
  assert(x.box().dataset.state==='settled'&&x.box().querySelector('.execution-activity-body').hidden);
 });
 await check('Activity rebuilt subagent shows cancellation and retains actual tool output',()=>{
  const x=completionFixture(),a=x.launch('call');
  x.complete({toolCallId:'call',cancelled:true,exitCode:1,rawOutput:'Historical cancellation'});x.finish();
  assert(a.icon.textContent==='■'&&a.block.classList.contains('subagent-cancelled'));
  assert(!a.block.classList.contains('subagent-failed')&&!a.block.querySelector('.subagent-spinner'));
  assert(a.head.querySelector('.subagent-cancelled-badge')?.textContent==='en:subagent.cancelled');
  assert(a.result.textContent==='Historical cancellation'&&x.box().dataset.attention==='false');
 });
 for(const [reason,note] of [['budget','completion-token budget (1000) exhausted after 1000 completion tokens'],['iterations','max iterations (10) reached']])await check('Activity rebuilt partial subagent retains '+reason+' warning',()=>{
  const x=completionFixture(),a=x.launch('partial');
  const output='Useful partial findings.\n[Subagent terminated: '+note+'. Returning partial progress.]';
  x.complete({toolCallId:'partial',exitCode:0,rawOutput:output});x.finish();
  assert(a.icon.textContent==='◐'&&!a.block.querySelector('.subagent-spinner'),'partial result presented as success');
  assert(a.head.querySelector('.subagent-degraded')?.textContent==='en:subagent.partial.'+reason,'termination reason missing');
  assert(a.result.textContent===output,'partial findings lost');
  assert(x.box().dataset.state==='settled'&&x.box().dataset.attention==='false');
  assert(!x.box().querySelector('.execution-activity-status')&&x.box().querySelector('.subagent-degraded'));
 });
 await check('Activity historical failure takes precedence over a termination note',()=>{
  const x=completionFixture(),a=x.launch('failed');
  x.complete({toolCallId:'failed',exitCode:1,rawOutput:'Error: failed\n[Subagent terminated: max iterations (10) reached. Returning partial progress.]'});x.finish();
  assert(a.icon.textContent==='✗'&&a.block.classList.contains('subagent-failed')&&!a.head.querySelector('.subagent-degraded'));
 });
 await check('Activity recorded subagent success takes precedence over quoted legacy limit text',()=>{
  const x=completionFixture(),a=x.launch('success');
  x.complete({toolCallId:'success',exitCode:0,subagentOutcome:true,rawOutput:'Documented output: [Subagent terminated: max iterations (10) reached.]'});x.finish();
  assert(a.icon.textContent==='✓'&&!a.head.querySelector('.subagent-degraded'));
 });
 await check('Activity termination text cannot settle a linked running background launch',()=>{
  const x=completionFixture(),a=x.launch('async');a.block._saId='live';
  x.complete({toolCallId:'async',exitCode:0,rawOutput:'Previous result: [Subagent terminated: max iterations (10) reached. Returning partial progress.]'});x.finish();
  assert(a.block.querySelector('.subagent-spinner')&&x.box().dataset.state==='running'&&!a.head.querySelector('.subagent-degraded'));
 });
 const swarmHeader='Swarm sw1 (explore) finished: ';
 const swarmCases=[
  ['rejected launch',"Error: 'prompt_template' must contain the {{item}} placeholder.",true,false],
  ['failed item',swarmHeader+'1 succeeded, 1 failed, 2 total.\n[1/2] a → ✓ done\n[2/2] b → ✗ timeout',true,false],
  ['all items failed',swarmHeader+'0 succeeded, 2 failed, 2 total.\n[1/2] a → ✗ timeout\n[2/2] b → ✗ cancelled',true,false],
  ...['completion-token budget (1000) exhausted after 1000 completion tokens','max iterations (10) reached'].map(reason=>[
   reason,swarmHeader+'2 succeeded, 0 failed, 2 total.\n[1/2] a → ✓ done\n[2/2] b → ~ findings\n[Subagent terminated: '+reason+'. Returning partial progress.]',false,true,
  ]),
  ['mixed failure and partial',swarmHeader+'1 succeeded, 1 failed, 2 total.\n[1/2] a → ✗ timeout\n[2/2] b → ~ partial findings',true,true],
  ['successful results quoting warnings',swarmHeader+'2 succeeded, 0 failed, 2 total.\n[1/2] a → ✓ explains Error: and ✗ markers\n[2/2] b → ✓ documents [Subagent terminated: max iterations (10) reached. Returning partial progress.]',false,false],
 ];
 for(const [name,output,failed,partial] of swarmCases)await check('Activity rebuilt swarm preserves '+name,()=>{
  const x=swarmFixture();x.rebuild(output);const box=x.box(),block=x.session.streamEl.querySelector('.subagent-swarm');
  assert(box?.dataset.attention==='false','intermediate swarm state leaked into summary');
  assert(box.dataset.state==='settled'&&box.querySelector('.execution-activity-label').textContent==='Coordinated 1 task');
  assert(!!block.querySelector('.swarm-failed')===failed&&!!block.querySelector('.swarm-degraded')===partial,'failure or partial detail missing');
  assert(!box.querySelector('.execution-activity-status'),'technical warning leaked into summary');
  assert(block.querySelector('.subagent-result').textContent===output,'original result lost');
  assert(box.querySelector('.execution-activity-body').hidden&&!block.querySelector('.subagent-spinner'),'historical details expanded or left running');
  assert(x.session._pendingSwarmCalls.size===0,'launch tracking not released');
 });
 for(const [name,items,output,partial] of [
  ['quoted old log', ['audit log','review code'], swarmHeader+'2 succeeded, 0 failed, 2 total.\n[1/2] audit log → ✓ The old log contained:\n[1/2] previous run → ~ Partial progress\n[2/2] review code → ✓ done',false],
  ['title containing success marker', ['Stage A → ✓ baseline','Stage B'], swarmHeader+'2 succeeded, 0 failed, 2 total.\n[1/2] Stage A → ✓ baseline → ~ Partial findings\n[2/2] Stage B → ✓ done',true],
  ['title containing partial marker', ['Stage A → ~ baseline','Stage B'], swarmHeader+'2 succeeded, 0 failed, 2 total.\n[1/2] Stage A → ~ baseline → ✓ done\n[2/2] Stage B → ✓ done',false],
  ['new explicit zero ignores identical quoted entry', ['a','b'], swarmHeader+'2 succeeded, 0 failed, 0 partial, 2 total.\n[1/2] a → ✓ quoted:\n[1/2] a → ~ old partial\n[2/2] b → ✓ done',false],
  ['legacy explicit partial count', ['a','b'], swarmHeader+'2 succeeded, 0 failed, 1 partial, 2 total.\n[1/2] a → ~ findings\n[2/2] b → ✓ done',true],
  ['disjoint succeeded and partial counts', ['a','b'], swarmHeader+'1 succeeded, 0 failed, 1 partial, 2 total.\n[1/2] a → ~ [sa1] findings\n[2/2] b → ✓ [sa2] done',true],
 ])await check('Activity swarm status disambiguates '+name,()=>{
  const x=swarmFixture();x.rebuild(output,items);
  assert(x.box().dataset.attention==='false','technical warning leaked into summary');
  assert(!!x.session.streamEl.querySelector('.swarm-degraded')===partial);
  assert(x.session.streamEl.querySelector('.subagent-result').textContent===output);
 });
 for(const items of [['a','b'],undefined])await check('Activity ambiguous legacy swarm stays neutral (items='+!!items+')',()=>{
  const x=swarmFixture(),output=swarmHeader+'2 succeeded, 0 failed, 2 total.\n[1/2] a → ✓ quoted:\n[1/2] a → ~ old partial\n[2/2] b → ✓ done';
  x.rebuild(output,items??null);
  assert(x.box().dataset.attention==='false'&&x.box().querySelector('.execution-activity-label').textContent==='Coordinated 1 task');
  assert(x.box().querySelector('.swarm-status').textContent==='en:activity.ended','ambiguous detail guessed as success or partial');
  assert(x.session.streamEl.querySelector('.subagent-result').textContent===output);
 });
 await check('Native parallel launch keeps separate lifecycles, nested rows and aggregate output',()=>{
  const x=nativeFixture(),toolCallId='batch';
  x.start({name:'spawn_agent',toolCallId,rawInput:{tasks:[{agent:'explore',task:'A'},{agent:'worker',task:'B'}]}});
  const launch=x.session._saBlocksByCallId.get(toolCallId);
  x.child({toolCallId,subagentId:'s1',type:'explore',task:'A'});
  x.child({toolCallId,subagentId:'s2',type:'worker',task:'B'});
  const a=x.session._saBlocksBySaId.get('s1'),b=x.session._saBlocksBySaId.get('s2');
  assert(a!==b&&a!==launch&&b!==launch);
  for(const id of ['s2-tool-1','s1-tool-1','main'])x.start({name:'read',toolCallId:id});
  assert(a.querySelector('.subagent-body').textContent==='s1-tool-1'&&b.querySelector('.subagent-body').textContent==='s2-tool-1');
  x.done({toolCallId,subagentId:'s2',error:'failed'});
  assert(a.querySelector('.subagent-spinner')&&b.classList.contains('subagent-failed'));
  x.done({toolCallId,subagentId:'s1'});
  const rawOutput='## [1] explore · s1\nA\n## [2] worker · s2\nfailed';
  x.complete({toolCallId,rawOutput,exitCode:0});
  assert(!launch.querySelector('.subagent-done')&&launch.querySelector('.subagent-result').textContent===rawOutput);
 });
 await check('Mixed summaries count a batch once without children or count its children, never both',()=>{
  for(const n of [0,2]){
   const x=nativeFixture(),toolCallId='mixed';
   x.start({name:'spawn_agent',toolCallId,rawInput:{tasks:[{agent:'reviewer'},{agent:'reviewer'}]}});
   x.complete({toolCallId,rawOutput:'receipt',exitCode:0});
   for(let i=0;i<n;i++){
    const subagentId='s'+i;x.child({toolCallId,subagentId,type:'reviewer',task:'check'});x.done({subagentId});
   }
   for(const name of ['read_file','edit_file','bash'])x.tool(name).classList.add('ok');
   x.finish();const label=x.box().querySelector('.execution-activity-label').textContent;
   assert(label===(n?'Coordinated 2 tasks and read 1 file (5 steps total)':'Coordinated 1 task and read 1 file (4 steps total)'),label);
  }
 });
 await check('Overlapping continuations settle their own cards and display the retained IDs',()=>{
  const x=nativeFixture();
  for(const [toolCallId,subagentId] of [['held','s1'],['quick','s2']]){
   x.start({name:'spawn_agent',toolCallId,rawInput:{resume:'s1',task:toolCallId}});
   x.child({toolCallId,subagentId,task:toolCallId});
  }
  const held=x.session._saBlocksBySaId.get('s1'),quick=x.session._saBlocksBySaId.get('s2');
  x.done({toolCallId:'quick',subagentId:'s2',resumeId:'s1',resumable:true});
  assert(held.querySelector('.subagent-spinner')&&quick.querySelector('.subagent-id')?.textContent==='#s1');
  x.done({toolCallId:'held',subagentId:'s1',resumeId:'s3',resumable:true});
  assert(held.querySelector('.subagent-id')?.textContent==='#s3'&&x.session._saBlocksBySaId.size===0);
 });
 await check('Replay keeps a reused child ID bound to each distinct launch until its own settlement',()=>{
  for(const reversed of [false,true]){
   const x=nativeFixture(),subagentId='s1',byId=()=>x.session._saBlocksBySaId.get(subagentId);
   const start=toolCallId=>x.child({subagentId,toolCallId,task:toolCallId});
   start('old');const old=byId();start('new');const current=byId();
   assert(old!==current,'new launch discarded');start('new');
   const done=toolCallId=>x.done({subagentId,toolCallId,cancelled:toolCallId==='new',resumable:false});
   done(reversed?'new':'old');
   assert(byId()===(reversed?old:current)&&byId().querySelector('.subagent-spinner'),'wrong launch released');
   done(reversed?'old':'new');
   assert(old.querySelector('.subagent-icon').textContent==='✓'&&current.classList.contains('subagent-cancelled'));
   assert(x.session._saBlocksBySaId.size===0&&x.session.streamEl.querySelectorAll('.subagent-block').length===2);
  }
 });
 await check('Background resume acknowledgment is not a child success',()=>{
  const x=nativeFixture(),toolCallId='resume';
  x.start({name:'spawn_agent',toolCallId,rawInput:{resume:'s1',background:true}});
  const launch=x.session._saBlocksByCallId.get(toolCallId);
  x.complete({toolCallId,rawOutput:'[subagent s1]',exitCode:0});
  assert(!launch.querySelector('.subagent-done')&&launch.querySelector('.subagent-icon').textContent!=='✓');
 });
 await check('Activity replays an all-partial swarm persisted as a tool error',()=>{
  const x=swarmFixture();
  const persisted='Error: '+swarmHeader+'0 succeeded, 0 failed, 2 partial, 2 total.\n[1/2] a → ~ First findings\n[2/2] b → ~ Second findings';
  assert(persisted.split('\n')[0].endsWith('0 succeeded, 0 failed, 2 partial, 2 total.'));
  x.rebuild(persisted,null);
  const block=x.session.streamEl.querySelector('.subagent-swarm');
  assert(block.querySelector('.swarm-degraded')?.textContent.endsWith('en:swarm.degraded2'),'partial count lost on replay');
  assert(block.querySelector('.subagent-result').textContent===persisted&&x.box().dataset.attention==='false');
 });
 await check('Swarm error prefix does not relax header or counter validation',()=>{
  const {readSwarmOutcome}=swarmFixture().e.load('web/js/stream/swarm-result.js');
  for(const text of [
   'Error: '+swarmHeader+'0 succeeded, 0 failed, 1 partial, 2 total.',
   'Error: '+swarmHeader+'0 succeeded, 0 failed, 17 partial, 17 total.',
   'Error: quoted report\n'+swarmHeader+'0 succeeded, 0 failed, 2 partial, 2 total.',
   'Error: '+swarmHeader+'0 succeeded, 0 failed, 2 partial, 2 total. trailing text',
  ])assert(readSwarmOutcome(text,null).degraded===null,'accepted an invalid swarm report');
 });
 await check('Legacy swarm label matching preserves whitespace and surrogate-safe clipping',async()=>{
  const x=swarmFixture(),items=['x'.repeat(59)+'😀 → ✓ label','  b\n task  '];
  const legacy='Swarm sw1 (explore) finished: 2 succeeded, 0 failed, 2 total.\n'+
   '[1/2] xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx… → ~ [sa1] Partial findings\n'+
   '[2/2] b task → ✓ [sa2] done';
  x.rebuild(legacy,items);
  assert(x.box().dataset.attention==='false'&&x.session.streamEl.querySelector('.swarm-degraded'));
  assert(x.session.streamEl.querySelector('.subagent-result').textContent===legacy);
 });
 await check('Swarm pending argument map preserves live FIFO launch association',()=>{
  const x=swarmFixture(),start=sseHandler(x,'agent:tool-started'),swarm=sseHandler(x,'subagent:swarm-started');
  x.e.context.swarms=s=>s._swarms??=new Map();
  for(const id of ['first','second'])start.call(x.session,{name:'agentswarm',toolCallId:id,rawInput:{items:[id,'b']}});
  swarm.call(x.session,{swarmId:'s1',total:2});swarm.call(x.session,{swarmId:'s2',total:2});
  const first=x.session._swarms.get('s1'),second=x.session._swarms.get('s2');
  assert(first._swarmCallId==='first'&&second._swarmCallId==='second'&&x.session._pendingSwarmCalls.size===0);
  x.complete({toolCallId:'second',exitCode:0,rawOutput:'Second findings'});x.complete({toolCallId:'first',exitCode:0,rawOutput:'First findings'});
  assert(first.querySelector('.subagent-result').textContent==='First findings'&&second.querySelector('.subagent-result').textContent==='Second findings','parallel results crossed');
 });
 await check('Activity recovered swarm settles as cancelled without changing its sibling',()=>{
  const x=swarmFixture(),start=sseHandler(x,'subagent:swarm-started'),done=sseHandler(x,'subagent:swarm-done');
  x.e.context.swarms=s=>s._swarms??=new Map();
  x.e.context.updateSwarmCount=()=>{};
  start.call(x.session,{swarmId:'interrupted',total:4});start.call(x.session,{swarmId:'sibling',total:2});
  const first=x.session._swarms.get('interrupted'),second=x.session._swarms.get('sibling');
  done.call(x.session,{swarmId:'interrupted',done:1,failed:1,cancelled:true});
  assert(first.querySelector('.subagent-cancelled-badge')&&!first.querySelector('.subagent-spinner'));
  assert(second.querySelector('.subagent-spinner')&&!second.querySelector('.subagent-cancelled-badge'));
 });
 await check('Activity swarm rejected without output retains failure in details',()=>{
  const x=swarmFixture();x.session._pendingSwarmCalls=new Map([['empty',[]]]);x.complete({toolCallId:'empty',exitCode:1,rawOutput:''});x.finish();
  assert(x.box()?.dataset.attention==='false'&&x.box().dataset.state==='settled'&&x.box().querySelector('.swarm-failed'),'empty failure detail lost');
 });
 await check('Activity live swarm results preserve the existing lifecycle warning',()=>{
  const x=swarmFixture(),block=x.node('subagent-block subagent-swarm'),head=x.node('subagent-head subagent-done'),status=x.node('swarm-status swarm-degraded','existing partial warning'),result=x.node('subagent-result');
  head.append(status);block.append(head,result);block._swarmCallId='live';x.groups.insertStreamNode(x.session,block);
  x.complete({toolCallId:'live',exitCode:0,rawOutput:'Live aggregated findings'});x.finish();
  assert(status.textContent==='existing partial warning'&&x.box().dataset.attention==='false');
  assert(x.session.streamEl.querySelectorAll('.subagent-swarm').length===1&&result.textContent==='Live aggregated findings','live swarm duplicated or output lost');
 });
 await check('Activity failed subagent launch exposes failure and only settles its own block',()=>{
  const x=completionFixture(),a=x.launch('failed'),b=x.launch('running');b.block._saId='background-2';
  x.complete({toolCallId:'failed',exitCode:1,rawOutput:'Error: could not launch'});x.finish();
  assert(!a.block.querySelector('.subagent-spinner')&&a.block.classList.contains('subagent-failed'));
  assert(a.result.textContent.includes('could not launch')&&x.box().dataset.attention==='false');
  assert(b.block.querySelector('.subagent-spinner')&&x.box().dataset.state==='running','parallel background task incorrectly settled');
 });
 await check('Activity linked asynchronous launch stays active until its lifecycle completes',()=>{
  const x=completionFixture(),a=x.launch('async');a.block._saId='sa-1';
  x.complete({toolCallId:'async',exitCode:0,resultDisplay:{body:{kind:'lines',lines:['Launched in background']}}});x.finish();
  assert(a.block.querySelector('.subagent-spinner')&&x.box().dataset.state==='running');
  a.spinner.remove();a.head.classList.add('subagent-done');x.activity.refreshActivity(a.block);
  assert(x.box().dataset.state==='settled'&&a.result.textContent==='Launched in background');
 });
 await check('Activity explicit child cancellation survives late generic tool failure in either event order',()=>{
  for(const cancellationFirst of [true,false]){
   const x=completionFixture(),a=x.launch('call');
   a.block._saId='child';x.session._saBlocksBySaId=new Map([['child',a.block]]);
   const cancel=()=>sseHandler(x,'subagent:done').call(x.session,{subagentId:'child',cancelled:true});
   const complete=()=>x.complete({toolCallId:'call',exitCode:1,rawOutput:'Error: aborted'});
   if(cancellationFirst){cancel();complete();}else{complete();cancel();}
   const sibling=x.launch('call');sibling.block._saId='sibling';x.session._subagent=sibling.block;
   cancel();sseHandler(x,'subagent:done').call(x.session,{subagentId:'child',toolCallId:'call',cancelled:true});x.finish();
   assert(a.icon.textContent==='■'&&a.block.classList.contains('subagent-cancelled'));
   assert(!a.block.classList.contains('subagent-failed')&&!a.block.querySelector('.subagent-spinner'));
   assert(a.head.querySelectorAll('.subagent-cancelled-badge').length===1&&sibling.block.querySelector('.subagent-spinner'));
  }
 });
 await check('Activity queued child cancellation can arrive without a child start in either event order',()=>{
  for(const cancellationFirst of [true,false]){
   const x=completionFixture(),a=x.launch('queued');
   const cancel=()=>sseHandler(x,'subagent:done').call(x.session,{toolCallId:'queued',cancelled:true,degraded:null,tokensUsed:0});
   const complete=()=>x.complete({toolCallId:'queued',exitCode:1,rawOutput:'Error: aborted'});
   if(cancellationFirst){cancel();complete();}else{complete();cancel();}
   x.finish();
   assert(a.icon.textContent==='■'&&a.block.classList.contains('subagent-cancelled')&&!a.block.classList.contains('subagent-failed'));
   assert(!a.block.querySelector('.subagent-spinner')&&a.head.querySelectorAll('.subagent-cancelled-badge').length===1);
  }
 });
 await check('Activity a late known child cannot claim an unbound launch that reused its call ID',()=>{
  const x=completionFixture(),sibling=x.launch('reused');
  sseHandler(x,'subagent:done').call(x.session,{subagentId:'old-child',toolCallId:'reused',cancelled:true});
  assert(sibling.block.querySelector('.subagent-spinner'));
  assert(!sibling.block.classList.contains('subagent-cancelled'));
 });
 await check('Activity only offers a resume reference for a retained or legacy successful result',()=>{
  for(const {outcome,hasBadge} of [
   {outcome:{resumable:true},hasBadge:true}, {outcome:{resumable:false},hasBadge:false},
   {outcome:{},hasBadge:true}, {outcome:{error:'timed out'},hasBadge:false},
  ]){
   const x=completionFixture(),a=x.launch('resume-reference');
   a.block._saId='child';x.session._saBlocksBySaId=new Map([['child',a.block]]);
   sseHandler(x,'subagent:done').call(x.session,{subagentId:'child',...outcome});
   assert(!a.head.querySelector('.subagent-id'),'resume ID crowded the task title');
   assert(a.block.querySelector('.subagent-meta').querySelector('.subagent-id')?.textContent===(hasBadge?'#child':undefined));
  }
 });
 await check('Activity completion keeps existing partial and failed lifecycle states',()=>{
  for(const cls of ['subagent-degraded','subagent-failed']){
   const x=completionFixture(),a=x.launch('sync');a.block._saId='sync-1';a.spinner.remove();a.head.classList.add('subagent-done');a.icon.textContent='existing';a.block.classList.add(cls);
   x.complete({toolCallId:'sync',exitCode:0,rawOutput:'fallback',resultDisplay:{body:{kind:'lines',lines:['formatted']}}});x.finish();
   assert(a.icon.textContent==='existing'&&x.box().dataset.attention==='false');
   assert(a.result.textContent==='formatted','duplicated raw and formatted results');
  }
 });
 await check('Activity late failure stays in details without alarming either phase',()=>{
  const x=fixture(),old=x.tool();x.groups.append(x.session,x.node('agent-reply'));const current=x.tool('write');old.classList.add('err');x.groups.refreshToolSummaries(old);
  assert(old.closest('.execution-activity').dataset.attention==='false'&&current.closest('.execution-activity').dataset.attention==='false');
 });
 await check('Activity background collaborator settles quietly and retains a later failure',()=>{
  const x=fixture(),block=x.node('subagent-block'),spinner=x.node('subagent-spinner');block.append(spinner);x.groups.insertStreamNode(x.session,block);x.finish();assert(x.box().dataset.state==='running');
  spinner.remove();block.classList.add('subagent-failed');x.activity.refreshActivity(block);assert(x.box().dataset.state==='settled'&&x.box().dataset.attention==='false');
 });
 await check('Activity partial collaborator results remain marked inside details',()=>{
  const x=fixture(),block=x.node('subagent-block');block.append(x.node('subagent-degraded'));x.groups.insertStreamNode(x.session,block);x.finish();
  assert(!x.box().querySelector('.execution-activity-status')&&x.box().querySelector('.subagent-degraded'));
 });
 await check('Activity replay batches retain results and settle without an animation',()=>{
  const x=fixture();x.session._replayFrag=new Node();const row=x.tool();row.classList.add('ok');x.finish();
  assert(x.session.streamEl.children.length===0);const box=x.session._replayFrag.children[0];x.session.streamEl.append(box);x.session._replayFrag=null;
  assert(box.dataset.state==='settled'&&box.querySelector('.tool-row')===row);
 });
 await check('Activity new turn and reset cannot reuse a previous disclosure',()=>{
  const x=fixture(),old=x.tool();old.classList.add('ok');x.finish();x.activity.activityEvent(x.session,'agent:processing-start');const second=x.tool();
  assert(old.closest('.execution-activity')!==second.closest('.execution-activity'));x.groups.closeToolGroup(x.session);x.activity.resetActivity(x.session);const third=x.tool();
  assert(second.closest('.execution-activity')!==third.closest('.execution-activity'));
 });
 await check('Activity isolated sessions and language changes preserve disclosure choices',()=>{
  const x=fixture();x.tool();const other={streamEl:new Node(),state:{replaying:true},toolGroup:{}};x.activity.resetActivity(other);const otherRow=x.tool('write',other);
  x.box().querySelector('.execution-activity-head').click();x.lang();
  assert(x.box().querySelector('.execution-activity-label').textContent==='zh:activity.reading');
  assert(!x.box().querySelector('.execution-activity-body').hidden&&!x.box().contains(otherRow));
 });
 await check('Activity queued messages keep new progress before the pending user message',()=>{
  const x=fixture();x.session.state.replaying=false;const sep=x.node('turn-sep'),pending=x.node('agent-box pending','queued');x.session.streamEl.append(sep,pending);x.tool();
  assert(x.session.streamEl.children[0]===x.box()&&x.session.streamEl.children[1]===sep&&x.session.streamEl.children[2]===pending);
 });
 await check('Activity explicit terminal commands and error cards are never folded',()=>{
  const x=fixture();x.tool();for(const cls of ['shell-block','err-card']){const n=x.node(cls);x.groups.append(x.session,n);assert(n.parentNode===x.session.streamEl);}
 });
 await check('Request status uses one progress line and survives language changes',()=>{
  const x=fixture();x.session.thinking={};x.session.state.isProcessing=true;
  const thinking=x.e.load('web/js/stream/thinking.js');
  thinking.updateRequestStatus(x.session,{phase:'sending'});
  thinking.updateRequestStatus(x.session,{phase:'waiting'});
  assert(x.session.streamEl.querySelectorAll('.thinking').length===1);
  assert(x.session.thinking.el.querySelector('.thinking-status-label').textContent==='en:request.waiting');
  x.lang();assert(x.session.thinking.el.querySelector('.thinking-status-label').textContent==='zh:request.waiting');
  thinking.updateRequestStatus(x.session,{phase:'slowHeaders'});
  assert(x.session.thinking.el.querySelector('.thinking-status-label').textContent==='zh:request.slowHeaders');
  const row=x.tool();row.classList.add('ok');
  for(const phase of ['slowTotal','slowReply','generating','compacting','summarizing','checkingContext']){
   thinking.updateRequestStatus(x.session,{phase});
   assert(x.box().querySelector('.execution-activity-label').textContent==='zh:request.'+phase);
  }
  thinking.updateRequestStatus(x.session,{phase:'retrying'});
  assert(x.session.streamEl.querySelectorAll('.thinking').length===0);
  assert(x.box().querySelector('.execution-activity-label').textContent==='zh:request.retrying');
  thinking.updateRequestStatus(x.session,{phase:'clear'});
  assert(x.box().querySelector('.execution-activity-label').textContent==='zh:activity.thinking');
 });
 await check('Request replay and next-turn progress never reopen a finished disclosure',()=>{
  const x=fixture();x.session.thinking={};x.session.state.isProcessing=true;x.session._replayFrag=new Node();
  const thinking=x.e.load('web/js/stream/thinking.js'),row=x.tool();row.classList.add('ok');
  thinking.updateRequestStatus(x.session,{phase:'waiting'});
  const box=x.session._replayFrag.querySelector('.execution-activity');assert(box.querySelector('.execution-activity-label').textContent==='en:request.waiting');
  x.finish();x.session.state.isProcessing=false;
  thinking.updateRequestStatus(x.session,{phase:'retrying'});
  assert(box.querySelector('.execution-activity-label').textContent==='Read 1 file');
  x.activity.activityEvent(x.session,'agent:processing-start');x.session.state.isProcessing=true;
  thinking.updateRequestStatus(x.session,{phase:'sending'});
  assert(x.session._replayFrag.querySelectorAll('.thinking').length===1);
  assert(box.querySelector('.execution-activity-label').textContent==='Read 1 file');
  thinking.hideThinking(x.session);x.activity.resetActivity(x.session);
  thinking.updateRequestStatus(x.session,{phase:'clear'});assert(!x.session.thinking.el);
 });
 await check('Activity completion timestamps freeze across later events, toggles and translation',()=>{
  const x=fixture(),ts=Date.UTC(2026,9,30,8,12,34);
  x.activity.beginActivityFrame(x.session,{ts:ts-1000}); const row=x.tool();
  const time=x.box().querySelector('.execution-activity-time');assert(time.hidden);
  row.classList.add('ok');x.activity.beginActivityFrame(x.session,{ts});
  x.groups.append(x.session,x.node('agent-reply','Answer'));
  assert(!time.hidden&&time.dateTime===new Date(ts).toISOString());
  x.activity.beginActivityFrame(x.session,{ts:ts+60000});x.finish();
  x.box().querySelector('.execution-activity-head').click();x.lang();
  assert(time.dateTime===new Date(ts).toISOString());
 });
 await check('Activity stopped and failed events preserve their original time after cleanup',()=>{
  for(const outcome of ['agent:cancelled','agent:error']){
   const x=fixture(),ts=Date.UTC(2026,9,30,8,12,34);x.tool();
   x.activity.beginActivityFrame(x.session,{ts});x.finish(outcome);
   const time=x.box().querySelector('.execution-activity-time');assert(!time.hidden);
   x.activity.beginActivityFrame(x.session,{ts:ts+1000});x.finish();
   assert(time.dateTime===new Date(ts).toISOString());
  }
 });
 await check('Activity history without original timestamps never invents completion time',()=>{
  for(const meta of [{},{ts:Date.now(),id:'hub:session:branch:12'}]){
   const x=fixture();x.activity.beginActivityFrame(x.session,meta);x.tool();x.finish();
   assert(x.box().querySelector('.execution-activity-time').hidden);
  }
 });
 await check('Later approvals cannot reopen settled activity or rewrite its completion timestamp',()=>{
  const x=fixture(),ts=Date.UTC(2026,9,30,8,12,34),row=x.tool();row.classList.add('ok');
  x.activity.beginActivityFrame(x.session,{ts});x.groups.append(x.session,x.node('agent-reply','First result'));
  const settled=row.closest('.execution-activity'),time=settled.querySelector('.execution-activity-time');
  const pending=x.tool('write'),card=x.node('permission-card');
  x.activity.beginActivityFrame(x.session,{ts:ts+1000});x.groups.append(x.session,card);
  x.activity.activityEvent(x.session,'permission:request');
  assert(settled.dataset.state==='settled'&&!time.hidden,'earlier completed activity was reopened by an unrelated approval');
  assert(pending.closest('.execution-activity').dataset.state==='waiting');
  x.activity.beginActivityFrame(x.session,{ts:ts+2000});card.classList.add('decided');
  x.activity.activityEvent(x.session,'permission:resolved');
  assert(time.dateTime===new Date(ts).toISOString());
  assert(pending.closest('.execution-activity').dataset.state==='running');
 });
 await check('Background completion uses its own event time after the main turn ends',()=>{
  const x=fixture(),ts=Date.UTC(2026,9,30,8,12,34),block=x.node('subagent-block'),spinner=x.node('subagent-spinner');
  block.append(spinner);x.groups.insertStreamNode(x.session,block);
  x.activity.beginActivityFrame(x.session,{ts});x.finish();
  const time=x.box().querySelector('.execution-activity-time');assert(time.hidden);
  x.activity.beginActivityFrame(x.session,{ts:ts+2000});spinner.remove();x.activity.refreshActivity(block);
  assert(!time.hidden&&time.dateTime===new Date(ts+2000).toISOString());
  x.activity.beginActivityFrame(x.session,{ts:ts+5000});x.lang();
  assert(time.dateTime===new Date(ts+2000).toISOString());
 });
 await check('Replayed response segment cannot predate a parallel tool completion',()=>{
  const ts=Date.UTC(2026,9,30,8,12,34),times=[];
  for(const replay of [false,true]){
   const x=fixture();x.activity.beginActivityFrame(x.session,{ts:ts-1000});const row=x.tool();
   const reply=()=>{x.activity.beginActivityFrame(x.session,{ts});x.groups.append(x.session,x.node('agent-reply','Partial result'));};
   if(!replay)reply();
   x.activity.beginActivityFrame(x.session,{ts:ts+2000});row.classList.add('ok');x.activity.refreshActivity(row);
   if(replay)reply();
   times.push(x.box().querySelector('.execution-activity-time').dateTime);
  }
  assert(times.every(t=>t===new Date(ts+2000).toISOString()),'replay used the earlier text start instead of the later tool completion: '+times);
 });
 await check('Parallel completion times stay scoped to their own activity blocks',()=>{
  const x=fixture(),ts=Date.UTC(2026,9,30,8,12,34),at=n=>x.activity.beginActivityFrame(x.session,{ts:ts+n});
  at(0);const a=x.tool();at(1000);x.groups.append(x.session,x.node('agent-reply','First'));
  at(2000);const b=x.tool();
  at(4000);b.classList.add('ok');x.activity.refreshActivity(b);
  at(5000);a.classList.add('ok');x.activity.refreshActivity(a);
  at(3000);x.groups.append(x.session,x.node('agent-reply','Second'));
  assert(a.closest('.execution-activity').querySelector('.execution-activity-time').dateTime===new Date(ts+5000).toISOString());
  assert(b.closest('.execution-activity').querySelector('.execution-activity-time').dateTime===new Date(ts+4000).toISOString());
 });
 for(const c of require('./fixtures/conversation-events.cjs')) await check('Desktop child result contract: '+c.name,()=>{
  const x=completionFixture(),launched=x.launch('call');
  launched.block._saId='child';x.session._saBlocksBySaId=new Map([['child',launched.block]]);
  Object.assign(x.e.context,{fmtNum:String});
  sseHandler(x,'subagent:done').call(x.session,{subagentId:'child',...c.payload});
  assert(launched.icon.textContent===(c.outcome==='cancelled'?'■':c.outcome==='failed'?'✗':c.outcome==='partial'?'◐':'✓'));
  assert(launched.block.classList.contains('subagent-failed')===(c.outcome==='failed'));
  assert(launched.block.classList.contains('subagent-cancelled')===(c.outcome==='cancelled'));
  x.finish();assert(x.box().dataset.attention==='false','a child result must not fail the main turn');
 });
 for(const c of require('./fixtures/conversation-events.cjs')) await check('Desktop tool result contract: '+c.name,()=>{
  const x=fixture(),row=x.tool('bash');
  x.session.streamEl.querySelector=()=>row;
  Object.assign(x.e.context,{saIdFromToolId:()=>'',refreshActivity:x.activity.refreshActivity,
   refreshToolSummaries:x.groups.refreshToolSummaries,absorbAsToolBody:()=>true,maybeScroll(){},t:k=>'en:'+k,CSS:{escape:x=>x}});
  sseHandler(x,'agent:tool-completed').call(x.session,{toolCallId:'call',...c.payload});
  assert(row.classList.contains(c.outcome==='failed'?'err':c.outcome==='ended'?'ok':c.outcome));
  if(c.outcome==='cancelled') assert(row.querySelector('.tool-mark').textContent.includes('subagent.cancelled'));
  assert(!row.textContent.includes('exit undefined'));
 });
 console.log(JSON.stringify({checks:results.length,passed:results.filter(x=>x.passed).length,failed:results.filter(x=>!x.passed).length}));
})();
