const test = require('node:test');
const assert = require('node:assert/strict');
const {env} = require('./harness.cjs');
const {El} = require('./ui-harness.cjs');
const tick=()=>new Promise(r=>setImmediate(r));
function setup(options = {}) {
  class Node extends El {
    constructor(tag='div'){super();this.tagName=tag.toUpperCase();this.textContent='';this.disabled=false;}
    get parentElement(){return this.parentNode??null;}
    add(option){this.appendChild(option);if(this.children.length===1)this.value=option.value;}
    get selectedIndex(){return this.children.findIndex(option=>option.value===this.value);}
    get lastChild(){return this.children.at(-1);}
    get firstChild(){return this.children[0]??null;}
    get nextSibling(){return this.parentNode?.children[this.parentNode.children.indexOf(this)+1]??null;}
    insertBefore(node,before){node.remove();node.parentNode=this;node.isConnected=true;this.children.splice(before?this.children.indexOf(before):this.children.length,0,node);return node;}
    append(...nodes){for(const n of nodes)this.appendChild(typeof n==='string'?Object.assign(new Node('#text'),{textContent:n}):n);}
    appendChild(node){return this.insertBefore(node,null);}
    remove(){if(this.parentNode)this.parentNode.children.splice(this.parentNode.children.indexOf(this),1);this.parentNode=null;super.remove();}
    focus(){if(document.activeElement!==this){document.activeElement=this;document.dispatchEvent({type:'focusin'});}}
    scrollIntoView(){this.revealed=true;}
    contains(node){return node===this||this.children.some(c=>c.contains(node));}
    closest(selector){return this.matches(selector)?this:this.parentNode?.closest(selector)??null;}
    matches(selector){
      if(selector==='[hidden]')return this.hidden;
      if(selector===':popover-open')return !!this.popoverOpen;
      if(selector.startsWith('.'))return (this.className||'').split(' ').includes(selector.slice(1));
      return this.tagName===selector.toUpperCase();
    }
    querySelectorAll(selector){
      const selectors=selector.split(',').map(s=>s.trim());
      return this.children.flatMap(c=>[...(selectors.some(s=>c.matches(s))?[c]:[]),...c.querySelectorAll(selector)]);
    }
    showModal(){this.open=true;}
    close(){this.open=false;this.dispatchEvent({type:'close'});}
  }
  const root=new Node(),body=new Node(); const calls=[], roleReads=[], events=[], closed=[], snapshots=[];
  const storage=new Map(Object.entries(options.storage??{'ash.project-folded':'[]'}));
  const handlers={};
  const activeSessionId={value:options.active || ''};
  const allSessions={value:options.sessions || [{instanceId:'a',title:'Alpha',kind:'agent',cwd:'/workspace'},{instanceId:'b',title:'Beta',kind:'agent'}],peek(){return this.value;}},effects=[];
  const window=Object.assign(new Node(),{location:{}});
  const project={id:'project',name:'Existing',cwd:'/workspace',sessionIds:['a','archived']};
  let fail=false;
  const document={body,documentElement:{lang:'en'},activeElement:null,createElement:tag=>new Node(tag),getElementById:id=>id==='projects'?root:null,
    addEventListener(type,fn){(handlers[type]??=[]).push(fn);},
    removeEventListener(type,fn){handlers[type]=(handlers[type]??[]).filter(f=>f!==fn);},
    dispatchEvent(e){events.push(e.type);for(const fn of handlers[e.type]??[])fn(e);}};
  const e=env({modules:{
    './network-settings.js':{networkPolicy:{value:null,peek:()=>null},loadNetworkPolicy:async()=>{},saveNetworkPolicy:async()=>{}},
    './toast.js':{toast(){}},
    './store.js':{setSessions:v=>{snapshots.push(v);if(options.liveSessions){allSessions.value=v;effects.forEach(fn=>fn());}},allSessions},
    './session-manager.js':{activeSessionId,spaEnabled:()=>options.spa || false,openTabs:{peek:()=>options.tabs || []},closeTab:async id=>{closed.push(id);if(activeSessionId.value===id)activeSessionId.value='';},sessions:new Map()},
    '../vendor/signals-core.js':{signal:value=>({value,peek(){return this.value;}}),effect:fn=>{effects.push(fn);fn();}}, './i18n.js':options.i18n ?? {t:key=>key},
  }, globals:{document,window,Option:class extends Node{constructor(text,value){super('option');this.textContent=text;this.value=value;}},AbortSignal:options.AbortSignal ?? AbortSignal,location:{pathname:options.pathname||'/'},localStorage:{getItem:key=>storage.get(key)??null,setItem:(key,val)=>storage.set(key,val)},fetch:async(url,opts)=>{
    if (url === '/sessions') return {ok:true,json:async()=>options.sessionList ? options.sessionList(opts) : []};
    if (url === '/api/projects/workspaces') return {ok:true,json:async()=>options.workspaces ? options.workspaces(opts) : {}};
    // Project management reads its role catalog separately from membership and sidebar requests.
    const roles = /^\/api\/projects\/([^/]+)\/roles$/.exec(url);
    if (roles && (opts?.method ?? 'GET') === 'GET' && !opts?.body) {
      const projectId=decodeURIComponent(roles[1]);roleReads.push(projectId);
      return {ok:true,json:async()=>({projectId,revision:'empty',profiles:[]})};
    }
    calls.push({url,body:opts?.body?JSON.parse(opts.body):null});
    if (options.fetch) return options.fetch(url, opts);
    return {ok:!fail,json:async()=>[project]};
  }}});
  if (options.presentation) e.load('web/js/conversation-presentation.js');
  const mod=e.load('web/js/projects.js','export const audit={refresh,edit,taskHistory,newProjectChat,deleteProjectChat,pollStatus};');
  return {mod,root,body,calls,roleReads,events,closed,snapshots,project,window,activeSessionId,allSessions,document,storage,
    render:()=>effects.forEach(fn=>fn()),fail:()=>fail=true};
}
test('member filter Enter does not implicitly save the project or intercept IME confirmation',()=>{
 const s=setup();s.mod.audit.edit(s.project);
 const form=s.body.children.at(-1).children[0],search=form.querySelectorAll('input')[2];
 for(const [key,isComposing,expected] of [['Enter',false,true],['Enter',true,false],['Tab',false,false]]){
  let prevented=false;
  search.dispatchEvent({type:'keydown',key,isComposing,preventDefault(){prevented=true;}});
  assert.equal(prevented,expected,`${key} composing=${isComposing}`);
 }
});
test('project picker preserves hidden and archived selections and sends only membership deltas',async()=>{
 const s=setup();s.mod.showProjects(true);await tick();s.mod.audit.edit(s.project);
 const dialog=s.body.children.at(-1),form=dialog.children[0],inputs=form.querySelectorAll('input');
 const [name,cwd,search,a,b]=inputs;assert.equal(a.checked,true);assert.equal(b.checked,false);
 search.value='Beta';search.dispatchEvent({type:'input'});assert.equal(a.parentNode.hidden,true);
 b.checked=true;b.dispatchEvent({type:'change'});name.value='Renamed';
 form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 assert.deepEqual(s.calls.at(-1).body,{action:'edit',id:'project',name:'Renamed',add:['b'],remove:[]});
 assert.equal(dialog.open,false);
});
test('adding a conversation protects a same-size membership swap and saves only explicit deltas',async()=>{
 let finish;
 const s=setup({fetch:()=>new Promise(resolve=>finish=resolve)});s.mod.audit.edit(s.project);
 const dialog=s.body.children.at(-1),form=dialog.children[0],add=form.querySelectorAll('.project-add-conversation')[0];
 const [name,,search,a,b]=form.querySelectorAll('input');
 a.checked=false;a.dispatchEvent({type:'change'});b.checked=true;b.dispatchEvent({type:'change'});
 search.value='Alpha';search.dispatchEvent({type:'input'});assert.equal(b.parentNode.hidden,true);
 add.focus();add.dispatchEvent({type:'click'});
 assert(dialog.open);assert.equal(s.document.activeElement,add);assert.equal(s.calls.length,0);
 assert.deepEqual(s.roleReads,[s.project.id],'opening an existing project reads only its own roles once');
 assert(form.querySelectorAll('p').some(p=>p.textContent==='projects.saveBeforeAdding'));
 form.dispatchEvent({type:'submit',preventDefault(){}});assert(add.disabled);
 add.dispatchEvent({type:'click'});assert(dialog.open);assert.equal(s.calls.length,1);
 const delta={id:'project',add:['b'],remove:['a']};
 assert.deepEqual(s.calls[0].body,{action:'members',...delta});
 finish({ok:false});await tick();assert(dialog.open);assert(!add.disabled);assert(!a.checked&&b.checked);
 name.value='Retry';form.dispatchEvent({type:'submit',preventDefault(){}});
 assert.equal(s.calls.length,2);assert.deepEqual(s.calls[1].body,{action:'edit',...delta,name:'Retry'});
 finish({ok:true,json:async()=>[s.project]});await tick();assert.equal(dialog.open,false);
});

test('add shortcut checks a picked directory and cannot bypass picking or delete confirmation',async()=>{
 const s=setup();let pick;s.window.electronAPI={pickDirectory:()=>new Promise(resolve=>pick=resolve)};
 s.mod.audit.edit(s.project);
 const dialog=s.body.children.at(-1),form=dialog.children[0],add=form.querySelectorAll('.project-add-conversation')[0];
 const cwd=form.querySelectorAll('input').find(n=>n.name==='cwd');
 form.querySelectorAll('button').find(n=>n.textContent==='projects.chooseDirectory').dispatchEvent({type:'click'});
 add.dispatchEvent({type:'click'});assert(dialog.open);
 pick({cwd:'/chosen'});await tick();add.dispatchEvent({type:'click'});
 assert(dialog.open);assert.equal(cwd.value,'/chosen');assert.equal(s.calls.length,0);
 cwd.value=s.project.cwd;form.querySelectorAll('.project-delete')[0].dispatchEvent({type:'click'});
 assert(add.hidden);add.dispatchEvent({type:'click'});assert(dialog.open);assert.equal(s.calls.length,0);
 assert(!form.querySelectorAll('p').some(p=>p.textContent==='projects.saveBeforeAdding'));
});

test('failed save keeps the editor and selected values available for retry',async()=>{
 const s=setup();s.mod.audit.edit(s.project);s.fail();
 const dialog=s.body.children.at(-1),form=dialog.children[0],inputs=form.querySelectorAll('input');
 inputs[0].value='Draft';form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 assert.equal(dialog.open,true);assert.equal(inputs[0].value,'Draft');assert.equal(inputs[0].disabled,false);
 assert(form.children.some(n=>n.textContent==='projects.saveFailed'));
});
test('project modal contains keyboard shortcuts so Escape cannot cancel the active turn',()=>{
 const s=setup();s.mod.audit.edit(s.project);const dialog=s.body.children.at(-1);
 let stopped=false;dialog.dispatchEvent({type:'keydown',key:'Escape',stopPropagation(){stopped=true;}});
 assert.equal(stopped,true);
});

test('failed create during initial loading does not leave the project list permanently loading',async()=>{
 let finishRead;
 const s=setup({fetch:(_url,opts)=>opts?.method==='POST'
   ? Promise.resolve({ok:false})
   : new Promise(resolve=>finishRead=resolve)});
 s.mod.showProjects(true);
 // The new-project action is available while the list request is pending.
 s.mod.audit.edit(null);
 const dialog=s.body.children.at(-1),form=dialog.children[0];
 form.querySelectorAll('input')[0].value='Draft';form.querySelectorAll('input')[1].value='/workspace';
 form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 assert.equal(dialog.open,true);
 dialog.close();
 finishRead({ok:true,json:async()=>[s.project]});await tick();
 assert(!s.root.children.some(n=>n.textContent==='projects.loading'),'initial load was invalidated by the failed save');
 assert(s.root.children.some(n=>n.className==='project-group'),'existing projects did not recover');
});
test('successful create cannot be overwritten by an older pending list response',async()=>{
 let finishRead;
 const created={id:'new-project',name:'New',sessionIds:[]};
 const s=setup({fetch:(_url,opts)=>opts?.method==='POST'
   ? Promise.resolve({ok:true,json:async()=>[created]})
   : new Promise(resolve=>finishRead=resolve)});
 s.mod.showProjects(true);s.mod.audit.edit(null);
 const form=s.body.children.at(-1).children[0];
 form.querySelectorAll('input')[0].value='New';form.querySelectorAll('input')[1].value='/workspace';
 form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 const before=s.root.children;
 finishRead({ok:true,json:async()=>[]});await tick();
 assert.equal(s.root.children,before,'stale load re-rendered over the created project');
 assert(s.root.children.some(n=>n.className==='project-group'));
});

test('history updates the same focused summary from matching pages, not errors or unknown states',async()=>{
 const task={id:'task',sourceId:'a',recipientId:'b',message:'Review',state:'queued',totalChars:0};
 const pages=[null,{id:'other',state:'completed'}, {id:'task',state:'running'},
   {id:'task'}, {id:'task',state:'future-state'}, {id:'task',state:'completed'}];
 let offset=0;
 const s=setup({fetch:async url=>{
   if(!url.includes('&taskId='))return {ok:true,json:async()=>[task]};
   const page=pages.shift();
   if(!page)return {ok:false,json:async()=>({error:'Offline'})};
   return {ok:true,json:async()=>({...page,text:'x',nextOffset:page.id===task.id?++offset:1,hasMore:pages.length>0})};
 }});
 s.mod.audit.taskHistory(s.project);await tick();
 const card=s.body.children.at(-1).querySelectorAll('details')[0];
 const title=card.querySelectorAll('summary')[0],more=card.querySelectorAll('button')[0];
 const download=card.querySelectorAll('a').find(n=>n.href.endsWith('&download=1'));
 card.open=true;title.focus();assert.equal(download.hidden,true);
 for(const state of ['queued','queued','running','running','running','completed']){
   const start=offset;more.dispatchEvent({type:'click'});await tick();
   assert(s.calls.at(-1).url.endsWith('&offset='+start));
   assert.equal(title.textContent,'projects.task.'+state+' · Review');
   assert.equal(card.querySelectorAll('summary')[0],title);assert.equal(s.document.activeElement,title);assert(card.open);
   assert.equal(card.querySelectorAll('pre')[0].textContent,'x'.repeat(offset));
   assert.equal(download.hidden,offset===0);assert.equal(more.disabled,false);
 }
 assert.equal(more.hidden,true);assert.equal(s.calls.length,7);
});

for(const state of ['cancelled','interrupted'])test(`history shows ${state} only on the current dialog generation`,async()=>{
 let release;
 const task={id:'task',sourceId:'a',recipientId:'b',message:'Review',state:'running'};
 const s=setup({fetch:async url=>({ok:true,json:async()=>url.includes('&taskId=')
   ? new Promise(resolve=>release=()=>resolve({id:task.id,state,text:'Partial',nextOffset:7,hasMore:false})) : [task]})});
 s.mod.audit.taskHistory(s.project);await tick();
 const dialog=s.body.children.at(-1),card=()=>dialog.querySelectorAll('details')[0];
 const start=async()=>{card().querySelectorAll('button')[0].dispatchEvent({type:'click'});await tick();};
 const refresh=async()=>{dialog.querySelectorAll('button').find(n=>n.textContent==='projects.refresh').dispatchEvent({type:'click'});await tick();};
 const title=node=>node.querySelectorAll('summary')[0].textContent;
 const old=card();await start();await refresh();release();await tick();
 assert.equal(title(old),'projects.task.running · Review');assert.equal(title(card()),title(old));
 await start();release();await tick();assert.equal(title(card()),`projects.task.${state} · Review`);
 await refresh();const closed=card();await start();dialog.close();release();await tick();
 assert.equal(title(closed),'projects.task.running · Review');
});

test('history reconciles replaced, withdrawn and newly submitted deliveries with the matching task page',async()=>{
 const report=summary=>({summary,artifacts:[],unresolved:[]});
 const task={id:'task',sourceId:'a',recipientId:'b',state:'running',message:'Check',delivery:report('Draft')};
 const pages=[{delivery:report('Corrected')},{},{delivery:null},{state:'completed',delivery:report('Final')}];
 const s=setup({fetch:async url=>({ok:true,json:async()=>url.includes('&taskId=')
   ? {id:task.id,state:'running',...pages.shift(),text:'x',nextOffset:4-pages.length,hasMore:!!pages.length} : [task]})});
 s.mod.audit.taskHistory(s.project);await tick();
 const card=s.body.children.at(-1).querySelectorAll('details')[0],more=card.querySelectorAll('button')[0];
 for(const expected of ['Corrected','Corrected',null,'Final']){
   more.dispatchEvent({type:'click'});await tick();
   const sections=card.querySelectorAll('.project-task-delivery');
   assert.deepEqual(sections.map(section=>section.querySelectorAll('pre')[0].textContent),expected?[expected]:[]);
 }
 assert.equal(card.querySelectorAll('summary')[0].textContent,'projects.task.completed · Check');
 assert.equal(card.children.find(n=>n.tagName==='PRE').textContent,'xxxx');
});

test('project history renders a structured delivery once without suppressing transcript download',async()=>{
 const summary=JSON.stringify({checks:[{criterion:1,outcome:'unverified',observation:'Needs a device',evidence:''}]});
 const delivery={summary,artifacts:[],unresolved:['No mobile test']};
 const s=setup({presentation:true,i18n:{t:key=>key,lang:{value:'en'}},fetch:async url=>({ok:true,json:async()=>url.includes('&taskId=')
   ? {id:'one',state:'completed',delivery,text:summary+'\n',nextOffset:summary.length+1,hasMore:false}
   : [{id:'one',sourceId:'a',recipientId:'b',message:'Check',state:'completed',delivery,totalChars:summary.length}]})});
 s.mod.audit.taskHistory(s.project);await tick();
 const card=s.body.children.at(-1).querySelectorAll('details')[0];
 card.querySelectorAll('button')[0].dispatchEvent({type:'click'});await tick();
 assert.deepEqual(card.querySelectorAll('.delivery-observation').map(n=>n.textContent),['Needs a device']);
 assert.equal(card.querySelectorAll('.delivery-original')[0].lastChild.textContent,summary);
 assert.equal(card.querySelectorAll('.delivery-outcome')[0].textContent,'Unverified');
 assert.equal(card.children.find(n=>n.tagName==='PRE').hidden,true,'same summary is already in the disclosure');
 assert.equal(card.querySelectorAll('a').find(n=>n.href.endsWith('&download=1')).hidden,false);
});

test('failed collaboration shows its error alongside every page of partial output',async()=>{
 const pages=[
   {state:'failed',text:'Partial answer\n',error:'Provider unavailable',nextOffset:15,hasMore:true},
   {state:'failed',text:'Last fragment',error:'Provider unavailable',nextOffset:28,hasMore:false},
 ];
 const s=setup({fetch:async url=>({ok:true,json:async()=>url.includes('&taskId=')
   ? pages.shift()
   : [{id:'task',sourceId:'a',recipientId:'b',message:'Review',state:'failed'}]})});
 s.mod.audit.taskHistory(s.project);await tick();
 const dialog=s.body.children.at(-1),card=dialog.querySelectorAll('details')[0];
 const result=card.querySelectorAll('pre')[0],error=card.querySelectorAll('p').find(n=>n.className==='project-error');
 const more=card.querySelectorAll('button')[0];
 more.dispatchEvent({type:'click'});await tick();
 assert.equal(result.textContent,'Partial answer\n');
 assert.equal(error.textContent,'Provider unavailable','partial output must not hide the failure reason');
 assert.equal(more.hidden,false);
 more.dispatchEvent({type:'click'});await tick();
 assert.equal(result.textContent,'Partial answer\nLast fragment','diagnostics must not contaminate paginated output');
 assert.equal(error.textContent,'Provider unavailable');assert.equal(more.hidden,true);
 assert(s.calls.at(-1).url.endsWith('&offset=15'));
});

for (const text of ['', 'Chat transcript']) test(`external task history displays delivery ${text ? 'alongside transcript' : 'without transcript'}`,async()=>{
 const delivery={summary:'Review finished\n<em>Member report</em>',
   artifacts:[{label:'<img src=x>',path:'javascript:alert(1)'},{label:'Report',path:'/private/report.txt'}],
   unresolved:['Second check still pending']};
 const i18n=env({modules:{'../vendor/signals-core.js':{signal:value=>({value})}},
   globals:{document:{documentElement:new El(),readyState:'loading',addEventListener(){}}}}).load('web/js/i18n.js');
 const s=setup({i18n,fetch:async url=>({ok:true,json:async()=>url.includes('&taskId=')
   ? {state:'completed',text,nextOffset:text.length,hasMore:false}
   : [{id:'external-task',sourceId:'a',recipientId:'b',message:'Review',state:'completed',totalChars:text.length,delivery}]})});
 s.mod.audit.taskHistory(s.project);await tick();
 const card=s.body.children.at(-1).querySelectorAll('details')[0];
 card.open=true;
 card.children.find(n=>n.tagName==='BUTTON').dispatchEvent({type:'click'});await tick();
 const section=card.querySelectorAll('.project-task-delivery')[0];
 assert.deepEqual(section.querySelectorAll('strong').map(n=>n.textContent),[
   'Member-reported delivery','References (not verified)','Unresolved issues']);
 assert.equal(section.querySelectorAll('pre')[0].textContent,delivery.summary);
 const [references,unresolved]=section.querySelectorAll('ul');
 // The mock stores direct text separately from the path and copy controls.
 assert.deepEqual(references.children.map(n=>n.textContent),['<img src=x>: ','Report: ']);
 for(const [i,item] of references.children.entries()){
   assert.deepEqual(item.querySelectorAll('code').map(n=>n.textContent),[delivery.artifacts[i].path]);
   assert.deepEqual(item.querySelectorAll('button').map(n=>n.textContent),['Copy path']);
 }
 assert.deepEqual(unresolved.children.map(n=>n.textContent),delivery.unresolved);
 assert.equal(section.querySelectorAll('a,img,em').length,0,'delivery must render as literal text');
 const result=card.children.find(n=>n.tagName==='PRE');
 assert.equal(result.textContent,text,'empty transcript must not report no output when a delivery exists');
 assert.equal(result.hidden,!text);
 const download=card.querySelectorAll('a').find(n=>n.href.endsWith('&download=1'));
 assert.equal(download.textContent,'Download task transcript');
 assert.equal(download.hidden,!text);
 assert.deepEqual(s.calls.map(c=>c.url),[
   '/api/projects/tasks?projectId=project','/api/projects/tasks?projectId=project&taskId=external-task&offset=0']);
});

test('failed collaboration without output keeps the diagnostic separate from the result',async()=>{
 const s=setup({fetch:async url=>({ok:true,json:async()=>url.includes('&taskId=')
   ? {state:'failed',text:'',error:'Provider unavailable',nextOffset:0,hasMore:false}
   : [{id:'task',sourceId:'a',recipientId:'b',message:'Review',state:'failed'}]})});
 s.mod.audit.taskHistory(s.project);await tick();
 const card=s.body.children.at(-1).querySelectorAll('details')[0];
 card.querySelectorAll('button')[0].dispatchEvent({type:'click'});await tick();
 assert.equal(card.querySelectorAll('pre')[0].textContent,'projects.noResult');
 assert.equal(card.querySelectorAll('p').find(n=>n.className==='project-error').textContent,'Provider unavailable');
});


test('project new conversation defaults to shared directory and joins its project in one request', async()=>{
 const s=setup({fetch:async(url)=>({ok:true,json:async()=>url==='/api/projects/session'?{instanceId:'new-chat'}:[]})});
 s.mod.audit.newProjectChat(s.project);
 const dialog=s.body.children.at(-1), content=dialog.children[0], inputs=content.querySelectorAll('input');
 assert(!inputs.some(n=>n.name==='cwd')); assert.equal(inputs[2].checked,false);
 content.lastChild.dispatchEvent({type:'click'}); await tick(); await tick();
 assert.deepEqual(s.calls.find(c=>c.url==='/api/projects/session').body,{projectId:'project',cwd:'/workspace',isolated:false});
 assert.equal(dialog.open,false);
});
test('opening a confirmed project conversation does not wait for superseding sidebar reads',async()=>{
 const pending=[];
 let hold=false;
 const s=setup({fetch:async(url,opts)=>{
   if(url==='/api/projects/session')return {ok:true,json:async()=>({instanceId:'abc123'})};
   if(url!=='/api/projects'||!hold)return {ok:true,json:async()=>[]};
   return {ok:true,json:()=>new Promise((resolve,reject)=>{
     pending.push(()=>resolve([s.project]));
     opts.signal.addEventListener('abort',()=>reject(opts.signal.reason),{once:true});
   })};
 }});
 s.mod.showProjects(true);await tick();
 s.mod.audit.newProjectChat(s.project);await tick();hold=true;
 const dialog=s.body.children.at(-1),create=dialog.children[0].lastChild;
 create.dispatchEvent({type:'click'});await tick();assert.equal(pending.length,1);
 for(let i=0;i<4;i++){
   s.document.dispatchEvent({type:'ash:host-state-changed',detail:{domains:['sessions']}});
   pending[i]();await tick();
 }
 assert.equal(s.calls.filter(c=>c.url==='/api/projects/session').length,1);
 assert.equal(dialog.open,false,'already-created dialog stays locked until an unrelated read finishes');
 pending.at(-1)();await tick();
});

test('empty project can create a first conversation and optionally request an isolated directory', async()=>{
 const s=setup();s.mod.audit.newProjectChat({id:'empty',cwd:'/repo',sessionIds:[]});
 const dialog=s.body.children.at(-1),content=dialog.children[0],inputs=content.querySelectorAll('input');
 assert.equal(content.lastChild.disabled,false);
 inputs[2].checked=true;inputs[2].dispatchEvent({type:'change'});assert.equal(content.lastChild.disabled,false);
 s.fail(); content.lastChild.dispatchEvent({type:'click'});await tick();
 assert.deepEqual(s.calls.at(-1).body,{projectId:'empty',cwd:'/repo',isolated:true});
 assert.equal(dialog.open,true);assert.equal(inputs[2].disabled,false);assert.equal(inputs[2].checked,true);
 const files=content.querySelectorAll('textarea').at(-1);assert.equal(files.hidden,false);
 files.value='src/index.ts\n\nnew file.txt';s.fail();content.lastChild.dispatchEvent({type:'click'});await tick();
 assert.deepEqual(s.calls.at(-1).body.candidatePaths,['src/index.ts','new file.txt']);
 inputs[2].checked=false;inputs[2].dispatchEvent({type:'change'});assert.equal(files.hidden,true);
 s.fail();content.lastChild.dispatchEvent({type:'click'});await tick();assert.equal(s.calls.at(-1).body.candidatePaths,undefined);
});
test('project creation blocks duplicate submits and Escape while request is pending',async()=>{
 let finish;
 const s=setup({fetch:(url)=>url==='/api/projects/session'?new Promise(resolve=>finish=resolve):Promise.resolve({ok:true,json:async()=>[]})});
 s.mod.audit.newProjectChat(s.project);const dialog=s.body.children.at(-1),content=dialog.children[0];
 content.lastChild.dispatchEvent({type:'click'});content.lastChild.dispatchEvent({type:'click'});
 assert.equal(s.calls.filter(c=>c.url==='/api/projects/session').length,1);
 let blocked=false;dialog.dispatchEvent({type:'cancel',preventDefault(){blocked=true;}});assert(blocked);
 finish({ok:false,json:async()=>({error:'fixture failure'})});await tick();assert.equal(content.lastChild.disabled,false);
});

test('partial project creation opens the retained conversation instead of creating a duplicate',async()=>{
 const s=setup({fetch:async()=>({ok:false,json:async()=>({error:'Project no longer exists',instanceId:'abc123',cwd:'/workspace'})})});
 s.mod.audit.newProjectChat(s.project);
 const dialog=s.body.children.at(-1),content=dialog.children[0],create=content.lastChild;
 create.dispatchEvent({type:'click'});await tick();
 assert.equal(create.textContent,'projects.openCreatedChat');
 assert.equal(content.querySelectorAll('input')[0].disabled,true);
 create.dispatchEvent({type:'click'});await tick();
 assert.equal(s.calls.filter(c=>c.url==='/api/projects/session').length,1);
 assert.equal(dialog.open,false);
});

for (const keep of [true,false]) test(`project deletion explicitly ${keep ? 'keeps' : 'deletes'} conversations`,async()=>{
 const s=setup();s.mod.audit.edit(s.project);
 const dialog=s.body.children.at(-1),form=dialog.children[0];
 const remove=form.querySelectorAll('button').find(n=>n.textContent==='projects.delete');
 remove.dispatchEvent({type:'click'});
 assert.equal(s.calls.length,0,'first click must only reveal confirmation');
 const options=form.children.find(n=>n.className==='project-delete-options');
 assert.equal(options.hidden,false);
 assert.equal(form.querySelectorAll('input')[0].readOnly,true);
 assert.equal(form.querySelectorAll('button').find(n=>n.textContent==='projects.save').hidden,true);
 form.dispatchEvent({type:'submit',preventDefault(){}});await tick();assert.equal(s.calls.length,0);
 const checkbox=options.querySelectorAll('input')[0]; assert.equal(checkbox.checked,true);
 checkbox.checked=keep;checkbox.dispatchEvent({type:'change'});
 assert.equal(options.children[1].textContent,keep?'projects.deleteHint':'projects.deleteAllHint');
 remove.dispatchEvent({type:'click'});await tick();
 assert.deepEqual(s.calls.at(-1).body,{action:'delete',id:'project',deleteConversations:!keep});
 assert.equal(dialog.open,false); assert(s.events.includes('ash:sessions-changed'));
});

test('project deletion closes only the conversations actually deleted by the server',async()=>{
 const s=setup({tabs:['a','b'],fetch:async()=>({ok:true,json:async()=>({projects:[],deletedSessionIds:['b']})})});
 s.mod.audit.edit(s.project);const form=s.body.children.at(-1).children[0];
 const remove=form.querySelectorAll('button').find(n=>n.textContent==='projects.delete');
 remove.dispatchEvent({type:'click'});
 form.children.find(n=>n.className==='project-delete-options').querySelectorAll('input')[0].checked=false;
 remove.dispatchEvent({type:'click'});await tick();
 assert.deepEqual(s.closed,['b'],'a conversation moved out since opening the dialog must retain its tab');
});

for (const spa of [false,true]) test(`deleting the active project conversation returns home with SPA ${spa}`,async()=>{
 const s=setup({active:'a',tabs:['a'],spa,fetch:async()=>({ok:true,json:async()=>({projects:[],deletedSessionIds:['a']})})});
 s.mod.audit.edit(s.project);const form=s.body.children.at(-1).children[0];
 const remove=form.querySelectorAll('button').find(n=>n.textContent==='projects.delete');
 remove.dispatchEvent({type:'click'});
 form.children.find(n=>n.className==='project-delete-options').querySelectorAll('input')[0].checked=false;
 remove.dispatchEvent({type:'click'});await tick();
 if(spa){assert.deepEqual(s.closed,['a']);assert.equal(s.activeSessionId.value,'');assert.equal(s.window.location.href,undefined);}
 else assert.equal(s.window.location.href,'/');
});

for (const mode of ['keep','archive','delete']) test(`removing one project conversation supports ${mode}`,async()=>{
 const operations=[];
 const s=setup({active:'a',tabs:['a'],spa:true,fetch:async(url,opts)=>{operations.push([url,opts?.method]);return {ok:true,json:async()=>url==='/api/projects'?[s.project]:{ok:true}};}});
 s.mod.audit.deleteProjectChat({instanceId:'a',title:'Alpha'},s.project);
 const dialog=s.body.children.at(-1),form=dialog.children[0],inputs=form.querySelectorAll('input');
 assert.equal(inputs[0].checked,true);assert.equal(operations.length,0);
 const option=inputs.find(n=>n.value===mode);option.checked=true;option.dispatchEvent({type:'change'});
 form.lastChild.dispatchEvent({type:'click'});form.lastChild.dispatchEvent({type:'click'});await tick();await tick();
 assert.equal(dialog.open,false);
 assert.equal(operations.filter(([u,m])=>u==='/a/'&&m==='DELETE').length,mode==='delete'?1:0);
 assert.equal(operations.filter(([u])=>u==='/api/sessions/archive').length,mode==='archive'?1:0);
 const membership=s.calls.find(c=>c.body?.action==='members');
 if(mode!=='delete')assert.deepEqual(membership.body,{action:'members',id:'project',remove:['a']});
 assert.deepEqual(s.closed,mode==='keep'?[]:['a']);
 assert.equal(s.activeSessionId.value,mode==='keep'?'a':'');
 assert(s.events.includes('ash:sessions-changed'));
});
test('archive removal retry does not archive twice or enable a destructive mode',async()=>{
 let failMembership=true,archives=0;
 const s=setup({fetch:async(url,opts)=>{
   if(url==='/api/sessions/archive')archives++;
   if(url==='/api/projects'&&opts?.method==='POST'&&failMembership)return {ok:false};
   return {ok:true,json:async()=>url==='/api/projects'?[s.project]:{ok:true}};
 }});
 s.mod.audit.deleteProjectChat({instanceId:'a'},s.project);
 const form=s.body.children.at(-1).children[0],radio=form.querySelectorAll('input').find(n=>n.value==='archive');radio.checked=true;radio.dispatchEvent({type:'change'});
 form.lastChild.dispatchEvent({type:'click'});await tick();
 assert.equal(archives,1);assert.equal(s.body.children.at(-1).open,true);
 assert(form.querySelectorAll('input').every(n=>n.disabled));
 failMembership=false;form.lastChild.dispatchEvent({type:'click'});await tick();
 assert.equal(archives,1);assert.equal(s.body.children.length,0);
});
test('failed archive leaves membership intact and allows retry',async()=>{
 const s=setup({fetch:async()=>({ok:false,json:async()=>({error:'archive failed'})})});
 s.mod.audit.deleteProjectChat({instanceId:'a'},s.project);const form=s.body.children.at(-1).children[0];
 const option=form.querySelectorAll('input').find(n=>n.value==='archive');option.checked=true;option.dispatchEvent({type:'change'});
 form.lastChild.dispatchEvent({type:'click'});await tick();
 assert.equal(s.calls.length,1);assert.equal(s.calls[0].url,'/api/sessions/archive');
 assert.equal(s.body.children.at(-1).open,true);assert.equal(option.disabled,false);assert.deepEqual(s.closed,[]);
});

test('project creation keeps the reference directory when an external chat was modified more recently',()=>{
 const s=setup({sessions:[{instanceId:'b',title:'External',cwd:'/external',kind:'agent'},{instanceId:'a',title:'Main',cwd:'/main',kind:'agent'}]});
 s.mod.audit.newProjectChat({id:'project',cwd:'/root',sessionIds:['a','b']});
 const fields=s.body.children.at(-1).querySelectorAll('input');
 assert(!fields.some(n=>n.name==='cwd'));
 assert(s.body.children.at(-1).querySelectorAll('p').some(n=>n.textContent==='/root'));
});

test('new project requires a root and sends it once with creation',async()=>{
 const s=setup();s.mod.audit.edit(null);const form=s.body.children.at(-1).children[0],inputs=form.querySelectorAll('input');
 inputs[0].value='New';form.dispatchEvent({type:'submit',preventDefault(){}});await tick();assert.equal(s.calls.length,0);
 inputs.find(n=>n.name==='cwd').value='/chosen';form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 assert.equal(s.calls[0].body.cwd,'/chosen');assert.equal(s.calls[0].body.action,'create');
});
test('legacy project opens root configuration instead of guessing from a member conversation',()=>{
 const s=setup();s.mod.audit.newProjectChat({id:'legacy',name:'Legacy',sessionIds:['a']});
 const form=s.body.children.at(-1).children[0];assert.equal(form.querySelectorAll('input').find(n=>n.name==='cwd').value,'');
 assert(form.querySelectorAll('p').some(n=>n.textContent==='projects.rootRequired'));assert.equal(s.calls.length,0);
});
test('root directory picker blocks save and ignores results after closing the project editor',async()=>{
 const s=setup();let resolve;s.window.electronAPI={pickDirectory:()=>new Promise(r=>resolve=r)};s.mod.audit.edit(null);
 const dialog=s.body.children.at(-1),form=dialog.children[0],inputs=form.querySelectorAll('input');inputs[0].value='Project';inputs[1].value='/before';
 form.querySelectorAll('button').find(b=>b.textContent==='projects.chooseDirectory').dispatchEvent({type:'click'});
 form.dispatchEvent({type:'submit',preventDefault(){}});await tick();assert.equal(s.calls.length,0);
 dialog.close();resolve({cwd:'/late'});await tick();assert.equal(inputs[1].value,'/before');
});


test('stale conversation dialog rejects a changed project root before creating a session',async()=>{
 let currentRoot='/workspace',created=0;
 const s=setup({fetch:async(url,opts)=>{
   if(url==='/api/projects/session') {
     const input=JSON.parse(opts.body);
     if(input.cwd!==undefined && input.cwd!==currentRoot)return {ok:false,json:async()=>({error:'Project directory changed'})};
     created++;return {ok:true,json:async()=>({instanceId:'new-chat'})};
   }
   return {ok:true,json:async()=>[]};
 }});
 s.mod.audit.newProjectChat(s.project);
 const dialog=s.body.children.at(-1),content=dialog.children[0];
 currentRoot='/changed-elsewhere';
 content.lastChild.dispatchEvent({type:'click'});await tick();await tick();
 assert.equal(created,0,'must not silently create in a different directory from the displayed root');
 assert.equal(dialog.open,true);
 assert(content.querySelectorAll('p').some(n=>n.textContent==='Project directory changed'));
});

test('stale project editor does not overwrite a concurrent root change when renaming',async()=>{
 let currentRoot='/workspace';
 const s=setup({fetch:async(_url,opts)=>{
   const input=JSON.parse(opts.body);
   if(input.cwd!==undefined)currentRoot=input.cwd;
   return {ok:true,json:async()=>[{...s.project,name:input.name,cwd:currentRoot}]};
 }});
 s.mod.audit.edit(s.project);
 const dialog=s.body.children.at(-1),form=dialog.children[0];
 currentRoot='/changed-elsewhere';form.querySelectorAll('input')[0].value='Renamed';
 form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 assert.equal(currentRoot,'/changed-elsewhere','renaming must preserve the latest project root');
 assert.equal(dialog.open,false);
});

test('membership-only save omits stale metadata after a concurrent rename and root change', async()=>{
 const latest={id:'project',name:'Updated',cwd:'/changed',sessionIds:['a','archived','joined']};
 const s=setup({fetch:async()=>({ok:true,json:async()=>[latest]})});
 s.mod.audit.edit(s.project);
 const dialog=s.body.children.at(-1),form=dialog.children[0];
 const [name,cwd,,,b]=form.querySelectorAll('input');
 b.checked=true;b.dispatchEvent({type:'change'});
 await s.mod.audit.refresh();assert.equal(s.mod.sidebarProjects.value[0],latest);
 assert.equal(name.value,'Existing');assert.equal(cwd.value,'/workspace');
 name.value=' Existing '; // Names are trimmed, but whitespace in a directory path is significant.
 form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 assert.equal(s.calls.length,2,'only the simulated refresh and one save');
 assert.deepEqual(s.calls[1].body,{action:'members',id:'project',add:['b'],remove:[]});
 assert.equal(dialog.open,false);
});

test('project editor preserves whitespace changes to the root when adding members',async()=>{
 const s=setup();s.mod.audit.edit(s.project);
 const form=s.body.children.at(-1).children[0];
 const [,cwd,,,b]=form.querySelectorAll('input');
 b.checked=true;b.dispatchEvent({type:'change'});
 cwd.value=' /workspace ';
 form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 assert.deepEqual(s.calls.at(-1).body,{action:'edit',id:'project',name:'Existing',cwd:' /workspace ',add:['b'],remove:[]});
});

test('project editor still sends an intentionally changed root',async()=>{
 const s=setup();s.mod.audit.edit(s.project);
 const form=s.body.children.at(-1).children[0];
 form.querySelectorAll('input')[1].value='/new-root';
 form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 assert.deepEqual(s.calls.at(-1).body,{action:'edit',id:'project',name:'Existing',cwd:'/new-root',add:[],remove:[]});
});

const descendants=node=>node.children.flatMap(child=>[child,...descendants(child)]);
const foldFixture=[{id:'p',name:'One',cwd:'/one',sessionIds:['abcd']},{id:'q',name:'Two',cwd:'/two',sessionIds:['abcd2']}];
const foldSessions=foldFixture.map(p=>({instanceId:p.sessionIds[0],kind:'agent',cwd:p.cwd,title:p.name}));
const toggles=s=>s.root.querySelectorAll('.project-toggle');
const opened=s=>toggles(s).filter(n=>n.getAttribute('aria-expanded')==='true').map(n=>n.dataset.projectId);

test('route-based startup, explicit folding, and active changes do not fight user choices', async()=>{
 const s=setup({storage:{},pathname:'/abcd/',sessions:foldSessions,fetch:async()=>({ok:true,json:async()=>foldFixture})});
 s.mod.showProjects(true);await tick();assert.deepEqual(opened(s),['p']);
 const [one,two]=toggles(s);one.dispatchEvent({type:'click'});
 assert.deepEqual(opened(s),[]);assert.equal(s.storage.get('ash.project-expanded'),'[]');
 assert(s.root.querySelectorAll('.project-details').every(n=>n.hidden));
 assert(s.root.querySelectorAll('.project-heading').every(n=>n.querySelectorAll('.project-more')[0].hidden));
 s.activeSessionId.value='abcd2';s.render();assert.equal(two.getAttribute('aria-current'),'true');
 s.mod.showProjects(false);s.mod.showProjects(true);await tick();
 assert.deepEqual(opened(s),[]);assert.equal(toggles(s)[1],two);
});

for(const [storage,expected] of [[{},[]],[{'ash.project-folded':'["q"]'},['p']],[{'ash.project-folded':'[]','ash.project-expanded':'["q"]'},['q']]]) {
 test(`project expansion preference ${JSON.stringify(storage)}`,async()=>{
  const s=setup({storage,sessions:foldSessions,fetch:async()=>({ok:true,json:async()=>foldFixture})});
  s.mod.showProjects(true);await tick();assert.deepEqual(opened(s),expected);
 });
}

test('pinned project folds the remainder and summarizes live whole-project status', async()=>{
 const groups=[{id:'p',name:'Pinned',sessionIds:['a','b','c','d','archived'],pinnedSessionIds:['c','a','archived']}];
 let sessions=[{instanceId:'a',isProcessing:true,queuedCount:2},{instanceId:'b',waitingApproval:true,isProcessing:true},
   {instanceId:'c'},{instanceId:'d',lastTurnError:'Failed',hasUnread:true}].map(s=>({...s,kind:'agent'}));
 const s=setup({sessions,active:'b',liveSessions:true,sessionList:()=>sessions,fetch:async()=>({ok:true,json:async()=>groups})});
 s.mod.showProjects(true);await tick();
 const [toggle]=s.root.querySelectorAll('.project-other-toggle'),[list]=s.root.querySelectorAll('.project-other-list');
 const visibleLinks=()=>s.root.querySelectorAll('a').filter(a=>!a.closest('[hidden]')).map(a=>a.href);
 assert.deepEqual(visibleLinks(),['/c/','/a/']);
 assert.equal(toggle.getAttribute('aria-controls'),list.id);
 assert.equal(toggle.getAttribute('aria-expanded'),'false');
 assert.equal(toggle.querySelectorAll('.project-other-count')[0].textContent,'2');
 assert.match(toggle.getAttribute('aria-label'),/projects.currentInOthers/);
 const metric=()=>toggle.querySelectorAll('.project-other-metric').filter(n=>!n.hidden).map(n=>n.textContent);
 assert.deepEqual(metric(),['projects.attentionCount','projects.runningCount','projects.queuedChats','projects.unreadCount']);
 toggle.focus();sessions=sessions.map(({instanceId,kind})=>({instanceId,kind}));
 await s.mod.audit.pollStatus();
 assert.deepEqual(metric(),[]);
 assert.equal(toggle.querySelectorAll('.project-other-status')[0].hidden,true);
 assert.match(toggle.getAttribute('aria-label'),/projects.quiet/);
 assert.equal(s.document.activeElement,toggle);
 assert.deepEqual(visibleLinks(),['/c/','/a/']);
 toggle.dispatchEvent({type:'click'});
 assert.deepEqual(visibleLinks(),['/c/','/a/','/b/','/d/']);
 const saved=Object.fromEntries(s.storage);assert.equal(saved['ash.project-others-expanded'],'["p"]');
 const restored=setup({storage:saved,sessions,fetch:async()=>({ok:true,json:async()=>groups})});
 restored.mod.showProjects(true);await tick();
 assert.equal(restored.root.querySelectorAll('.project-other-toggle')[0].getAttribute('aria-expanded'),'true');
 toggle.dispatchEvent({type:'click'});
 assert.equal(s.mod.revealSidebarProject('p','b'),true);
 assert.equal(s.document.activeElement.href,'/b/');assert.equal(s.storage.get('ash.project-others-expanded'),'[]');
 s.mod.showProjects(false);s.mod.showProjects(true);await tick();
 assert.deepEqual(visibleLinks(),['/c/','/a/']);
 groups[0].pinnedSessionIds=[];await s.mod.audit.refresh();
 assert.equal(s.root.querySelectorAll('.project-other-toggle').length,0);
 assert.deepEqual(visibleLinks(),['/a/','/b/','/c/','/d/']);
});

test('search reads are shared in the hidden and visible views and retry after failure', async()=>{
 let release,fail=false,calls=0,groups=foldFixture;
 const s=setup({storage:{},sessions:foldSessions,fetch:async()=>{
  if(++calls===1)await new Promise(done=>{release=done;});
  return {ok:!fail,json:async()=>groups};
 }});
 const pending=s.mod.loadSidebarProjects();assert.equal(pending,s.mod.loadSidebarProjects());
 s.mod.showProjects(true);assert.equal(calls,1);release();
 assert.equal(await pending,foldFixture);assert.equal(s.mod.sidebarProjects.value,foldFixture);
 assert.equal(s.mod.revealSidebarProject('q'),true);assert.equal(s.document.activeElement,toggles(s)[1]);
 assert.deepEqual(opened(s),[]);
 assert.equal(s.mod.revealSidebarProject('q','abcd2'),true);
 assert.equal(s.document.activeElement.href,'/abcd2/');assert.deepEqual(opened(s),['q']);
 assert(!s.storage.has('ash.project-expanded'),'search must not persist temporary expansion');
 s.mod.showProjects(false);fail=true;await assert.rejects(s.mod.loadSidebarProjects(),/projects.loadFailed/);
 assert.equal(s.mod.sidebarProjects.value,foldFixture);
 fail=false;groups=[{...foldFixture[0],name:'Updated off-screen'}];
 assert.equal(await s.mod.loadSidebarProjects(),groups);assert.equal(s.mod.sidebarProjects.value,groups);
 s.mod.showProjects(true);await tick();assert.deepEqual(opened(s),[]);
});

test('a late search reveal cannot scroll or steal focus after a new search interaction', async()=>{
 let release;const s=setup({storage:{},sessions:foldSessions,fetch:async()=>{
  await new Promise(done=>{release=done;});return {ok:true,json:async()=>foldFixture};
 }});
 const picker=s.document.createElement('button'),search=s.document.createElement('input');
 s.mod.showProjects(true);picker.focus();const delayed=s.mod.revealSidebarProject('p','abcd');
 search.focus();picker.focus();release();assert.equal(await delayed,false);
 assert.equal(s.document.activeElement,picker);assert.deepEqual(opened(s),[]);
});

test('a delayed reveal can wait for the project and its session in the existing reads', async()=>{
 let releaseProject,releaseSessions;
 const s=setup({storage:{},sessions:[],liveSessions:true,
  sessionList:()=>new Promise(done=>{releaseSessions=done;}),fetch:async()=>{
   await new Promise(done=>{releaseProject=done;});return {ok:true,json:async()=>foldFixture};
  }});
 const picker=s.document.createElement('button');s.mod.showProjects(true);picker.focus();
 const pending=s.mod.revealSidebarProject('p','abcd');releaseProject();await tick();
 assert.equal(s.document.activeElement,picker);assert.deepEqual(opened(s),[]);
 releaseSessions(foldSessions);assert.equal(await pending,true);
 assert.equal(s.document.activeElement.href,'/abcd/');assert.deepEqual(opened(s),['p']);
});

for(const status of [200,503])test(`search sharing an aborted poll follows the replacement ${status} without another GET`,async()=>{
 const pending=[];
 const s=setup({fetch:async(_url,opts)=>{
   if(s.calls.length===1)return {ok:true,json:async()=>[foldFixture[0]]};
   return new Promise((resolve,reject)=>{
     pending.push({signal:opts.signal,finish:()=>resolve({ok:status===200,status,json:async()=>[foldFixture[1]]})});
     opts.signal.addEventListener('abort',()=>reject(opts.signal.reason),{once:true});
   });
 }});
 s.mod.showProjects(true);await tick();
 await s.mod.audit.pollStatus();await tick();
 const search=s.mod.loadSidebarProjects();assert.equal(s.calls.length,2);
 let settled=false;search.then(()=>settled=true,()=>settled=true);
 for(let i=0;i<2;i++){
   s.document.dispatchEvent({type:'ash:host-state-changed',detail:{domains:['sessions']}});await tick();
   assert(pending[i].signal.aborted);assert.equal(s.calls.length,3+i);
   assert(!settled,'an obsolete request must not determine the search status');
 }
 assert(!pending[2].signal.aborted);pending[2].finish();
 if(status===200)assert.equal((await search)[0],foldFixture[1]);
 else await assert.rejects(search,/projects.loadFailed/);
 assert.equal(s.mod.sidebarProjects.value[0],foldFixture[status===200?1:0]);
 assert.equal(s.calls.length,4);
});

test('a hidden read from before host invalidation cannot replace the current search snapshot', async()=>{
 let release,reads=0;
 const s=setup({storage:{},fetch:async()=>{
  const old=++reads===1;
  if(old)await new Promise(done=>{release=done;});
  return {ok:true,headers:{get:()=>old?'old-host:99':'new-host:1'},json:async()=>old?[foldFixture[0]]:[foldFixture[1]]};
 }});
 const old=s.mod.loadSidebarProjects();
 s.document.dispatchEvent({type:'ash:host-state-changed',detail:{domains:['projects']}});
 const newer=await s.mod.loadSidebarProjects();release();
 await assert.rejects(old,/projects.loadFailed/);
 assert.equal(s.mod.sidebarProjects.value,newer);assert.equal(newer[0].id,'q');
});

for(const action of ['addition','removal']) test(`a delayed project poll cannot roll back a sidebar ${action}`,async()=>{
 const a={instanceId:'a',title:'Alpha',kind:'agent'},b={instanceId:'b',title:'Beta',kind:'agent'};
 const old=action==='removal'?[a,b]:[a],current=action==='removal'?[a]:[a,b];
 let release,reads=0;
 const s=setup({liveSessions:true,sessions:old,sessionList:()=>++reads===1
   ? new Promise(resolve=>release=()=>resolve(old)) : [{...a,isProcessing:true},...current.slice(1)]});
 s.mod.showProjects(true);await tick();assert(release);
 s.document.dispatchEvent({type:'ash:sessions-changed'});
 s.allSessions.value=current;s.render(); // Sidebar GET after a successful write.
 release();await tick();
 assert.equal(s.allSessions.value,current);
 assert(!s.events.includes('ash:project-sessions-refreshed'));
 assert.equal(reads,1);
 await s.mod.audit.pollStatus();
 assert.equal(s.allSessions.value[0].isProcessing,true);
 assert.equal(s.events.filter(e=>e==='ash:project-sessions-refreshed').length,1);
});

test('a poll started before a membership save cannot restore the old ordinary conversation',async()=>{
 const old=[{instanceId:'a',title:'Alpha',kind:'agent',projectId:'project'},{instanceId:'b',title:'Beta',kind:'agent',projectId:null}];
 const saved=[old[0],{...old[1],projectId:'project'}];
 let release,reads=0,revision=0;
 const s=setup({liveSessions:true,sessions:old,sessionList:()=>++reads===1
   ? new Promise(resolve=>release=()=>resolve(old)) : [saved[0],{...saved[1],isProcessing:true}],
   fetch:async(_,opts)=>{
     if(opts.body)revision++;
     return {ok:true,headers:{get:()=>`hub:${revision}`},json:async()=>[{...s.project,sessionIds:revision?['a','b']:['a']}]};
   }});
 s.mod.showProjects(true);await tick();assert(release);
 // Model the inventory refreshed by sidebar.js after the save, before the old poll returns.
 s.document.addEventListener('ash:sessions-changed',()=>{s.allSessions.value=saved;s.render();});
 s.mod.audit.edit(s.mod.sidebarProjects.value[0]);
 const form=s.body.children.at(-1).children[0],b=form.querySelectorAll('input')[4];
 b.checked=true;b.dispatchEvent({type:'change'});form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 assert.deepEqual(s.calls.at(-1).body,{action:'members',id:'project',add:['b'],remove:[]});
 assert.equal(s.allSessions.value,saved);
 assert.deepEqual(s.mod.sidebarProjects.value[0].sessionIds,['a','b']);
 release();await tick();
 assert.equal(s.allSessions.value[1].projectId,'project','late response put Beta back in the ordinary group');
 assert(!s.events.includes('ash:project-sessions-refreshed'),'must not re-publish stale rows to the sidebar');
 assert.equal(reads,1);
 await s.mod.audit.pollStatus();
 assert.equal(s.allSessions.value[1].isProcessing,true,'subsequent polling still updates the same member');
 assert.equal(s.events.filter(e=>e==='ash:project-sessions-refreshed').length,1);
});

test('background polling discovers plugin-created project members without reopening or editing the project',async()=>{
 let groups=[{id:'project',name:'Team',cwd:'/workspace',sessionIds:['a']}];
 let chats=[{instanceId:'a',title:'Coordinator',kind:'agent',cwd:'/workspace',projectId:'project'}];
 const s=setup({liveSessions:true,sessions:chats,sessionList:()=>chats,fetch:async()=>({ok:true,json:async()=>groups})});
 s.mod.showProjects(true);await tick();
 assert.deepEqual(descendants(s.root).filter(n=>n.className==='project-chat-name').map(n=>n.textContent),['Coordinator']);
 groups=[{...groups[0],sessionIds:['a','c']}];chats=[...chats,{instanceId:'c',title:'Researcher',kind:'agent',cwd:'/workspace',projectId:'project'}];
 await s.mod.audit.pollStatus();await tick();
 assert.deepEqual(descendants(s.root).filter(n=>n.className==='project-chat-name').map(n=>n.textContent),['Coordinator','Researcher']);
 // Projects created by another conversation/window must also appear, and moves
 // must remove the member from the old group rather than duplicating it.
 groups=[{...groups[0],sessionIds:['a']},{id:'new',name:'New team',cwd:'/other',sessionIds:['c']}];
 chats=chats.map(c=>c.instanceId==='c'?{...c,projectId:'new'}:c);
 await s.mod.audit.pollStatus();await tick();
 const rendered=s.root.children.filter(n=>n.className==='project-group');assert.equal(rendered.length,2);
 assert.deepEqual(descendants(rendered[0]).filter(n=>n.className==='project-chat-name').map(n=>n.textContent),['Coordinator']);
 assert.deepEqual(descendants(rendered[1]).filter(n=>n.className==='project-chat-name').map(n=>n.textContent),['Researcher']);
 assert.equal(s.body.children.length,0,'synchronization must not open a management dialog');
});

test('equal project, workspace and session polls avoid reconciliation while newer versions and ordered changes still apply',async()=>{
 const project={id:'project',name:'Team',cwd:'/workspace',sessionIds:['a','b']};
 let sessions=[{instanceId:'a',title:'Initial',kind:'agent',cwd:'/workspace'},{instanceId:'b',title:'Other',kind:'agent',cwd:'/workspace'}];
 const locations={'/workspace':{root:'/workspace',branch:'main',git:true}};
 let revision=1,releaseWorkspace,holdWorkspace=false,workspaceReads=0;
 const s=setup({liveSessions:true,sessions,sessionList:()=>structuredClone(sessions),workspaces:()=>{
   workspaceReads++;
   if(holdWorkspace)return new Promise(resolve=>releaseWorkspace=()=>resolve(structuredClone(locations)));
   return structuredClone(locations);
 },fetch:async()=>({ok:true,headers:{get:()=>`host:${revision}`},json:async()=>[structuredClone(project)]})});
 s.mod.showProjects(true);await tick();
 const row=s.root.querySelectorAll('a')[0];row.focus();
 const oldGroups=s.mod.sidebarProjects.value;
 let ariaReads=0;const attr=row.getAttribute.bind(row);
 row.getAttribute=key=>{if(key==='aria-current')ariaReads++;return attr(key);};
 const before=s.snapshots.length;
 revision=3;await s.mod.audit.pollStatus();await tick();
 assert.equal(ariaReads,0,'stable polling must not read the rendered row');
 assert.equal(s.snapshots.length,before,'stable session response must not publish a new store value');
 assert.equal(s.mod.sidebarProjects.value,oldGroups,'equal project data must not wake other subscribers');
 revision=2;project.name='Late and stale';await s.mod.audit.pollStatus();await tick();
 assert.equal(descendants(s.root).find(n=>n.className==='project-name').textContent,'Team');
 assert.equal(s.document.activeElement,row);
 // An unresolved workspace response cannot gate the sessions path, and an
 // ordered but otherwise identical list is not the same store snapshot.
 holdWorkspace=true;sessions=[...sessions].reverse();
 const readsBefore=workspaceReads;await s.mod.audit.pollStatus();await tick();
 assert.equal(workspaceReads,readsBefore+1);assert(releaseWorkspace);
 assert.deepEqual(s.snapshots.at(-1).map(item=>item.instanceId),['b','a']);
 holdWorkspace=false;releaseWorkspace();await tick();
 assert.equal(s.document.activeElement,row);
});

test('host invalidation aborts only obsolete sidebar reads, not unrelated changes or writes',async()=>{
 const held=[];let finishWrite,writeSignal;
 const hold=opts=>new Promise((resolve,reject)=>{
   const signal=opts.signal;held.push(signal);
   signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
 });
 const s=setup({sessionList:hold,workspaces:hold,fetch:async(_url,opts)=>{
   if(opts.method==='POST'){
     writeSignal=opts.signal;
     return new Promise(resolve=>finishWrite=()=>resolve({ok:true,json:async()=>[s.project]}));
   }
   return {ok:true,json:()=>hold(opts)};
 }});
 const invalidate=domain=>s.document.dispatchEvent({type:'ash:host-state-changed',detail:{domains:[domain]}});
 s.mod.showProjects(true);await tick();assert.equal(held.length,3);
 s.mod.audit.edit(s.project);const dialog=s.body.children.at(-1);
 dialog.children[0].dispatchEvent({type:'submit',preventDefault(){}});await tick();
 invalidate('extensions');await tick();assert.equal(held.length,3);assert(held.every(signal=>!signal.aborted));
 invalidate('projects');await tick();assert.equal(held.length,6);
 assert(held.slice(0,3).every(signal=>signal.aborted));assert(held.slice(3).every(signal=>!signal.aborted));
 assert(dialog.open);assert(!writeSignal?.aborted);finishWrite();await tick();assert(!dialog.open);
 // A group poll and the pending refresh in this generation must coexist.
 void s.mod.audit.pollStatus();await tick();assert.equal(held.length,7);assert(held.slice(3).every(signal=>!signal.aborted));
 s.mod.showProjects(false);invalidate('sessions');await tick();
 assert.equal(held.length,7);assert(held.every(signal=>signal.aborted));
 assert.equal(s.calls.filter(c=>c.body).length,1);
});

test('stalled project status bodies time out independently and recover on ordinary polls',async()=>{
 const deadlines=new Map(),read={members:0,branches:0},held={};
 const timeout=ms=>{const c=new AbortController();deadlines.set(c.signal,{ms,expire:()=>c.abort()});return c.signal;};
 // Simulate received headers, then a stalled body. Aborting one read must not
 // cancel or restart the other, or discard either last successful snapshot.
 function response(key,opts,value){
   if(++read[key]!==2)return value;
   held[key]=opts.signal;
   return new Promise((_,reject)=>opts.signal?.addEventListener('abort',()=>reject(opts.signal.reason),{once:true}));
 }
 function any(signals){
   const combined=AbortSignal.any(signals), deadline=signals.find(signal=>deadlines.has(signal));
   if(deadline)deadlines.set(combined,deadlines.get(deadline));
   return combined;
 }
 const s=setup({liveSessions:true,AbortSignal:{timeout,any},
   sessionList:opts=>response('members',opts,[{instanceId:'a',kind:'agent',title:'Alpha',cwd:'/workspace',isProcessing:true,waitingApproval:read.members>=2}]),
   workspaces:opts=>response('branches',opts,{'/workspace':{root:'/workspace',branch:read.branches>=2?'after':'before'}})});
 const member=()=>s.root.querySelectorAll('.project-chat-dot')[0].className;
 const branch=()=>s.root.querySelectorAll('.project-directory-label')[0].textContent;
 s.mod.showProjects(true);await tick();
 const row=s.root.querySelectorAll('a')[0];row.focus();
 void s.mod.audit.pollStatus();await tick();
 for(const signal of [held.members,held.branches])assert.equal(deadlines.get(signal)?.ms,10000);
 assert.notEqual(held.members,held.branches);
 await s.mod.audit.pollStatus();await tick();assert.deepEqual(read,{members:2,branches:2});
 deadlines.get(held.members).expire();await tick();
 assert.match(member(),/running/);assert.match(branch(),/before/);
 await s.mod.audit.pollStatus();await tick();assert.deepEqual(read,{members:3,branches:2});
 assert.match(member(),/approval/);assert.match(branch(),/before/);
 deadlines.get(held.branches).expire();await tick();assert.match(branch(),/before/);
 await s.mod.audit.pollStatus();await tick();assert.deepEqual(read,{members:4,branches:3});
 assert.match(branch(),/after/);assert.equal(s.document.activeElement,row);
 s.mod.showProjects(false);await s.mod.audit.pollStatus();assert.deepEqual(read,{members:4,branches:3});
});

test('a stale background project response cannot overwrite a successful local edit',async()=>{
 const initial={id:'project',name:'Before',cwd:'/workspace',sessionIds:['a']};
 let hold=false,release;
 const s=setup({fetch:async(_url,opts)=>{
  if(opts?.method==='POST')return {ok:true,json:async()=>[{...initial,name:'After'}]};
  if(hold)return new Promise(resolve=>{release=resolve;});
  return {ok:true,json:async()=>[initial]};
 }});
 s.mod.showProjects(true);await tick();hold=true;await s.mod.audit.pollStatus();await tick();assert(release);
 s.mod.audit.edit(initial);const form=s.body.children.at(-1).children[0];
 form.querySelectorAll('input')[0].value='After';form.dispatchEvent({type:'submit',preventDefault(){}});await tick();
 release({ok:true,json:async()=>[initial]});await tick();
 assert.equal(descendants(s.root).find(n=>n.className==='project-name').textContent,'After');
});

test('slow or failed project refresh preserves the list and does not stall conversation polling',async()=>{
 const initial={id:'project',name:'Team',cwd:'/workspace',sessionIds:['a']};
 let mode='ready',release,reads=0;
 const s=setup({fetch:async()=>{
  reads++;
  if(mode==='slow')return new Promise(resolve=>{release=resolve;});
  if(mode==='fail')return {ok:false};
  return {ok:true,json:async()=>[initial]};
 }});
 s.mod.showProjects(true);await tick();mode='slow';const before=s.snapshots.length;
 await s.mod.audit.pollStatus();await s.mod.audit.pollStatus();assert.equal(s.snapshots.length,before+2);
 assert.equal(reads,2,'only one background project request may be in flight');
 assert.equal(descendants(s.root).find(n=>n.className==='project-name').textContent,'Team');
 release({ok:false});await tick();mode='fail';await s.mod.audit.pollStatus();await tick();
 assert.equal(descendants(s.root).find(n=>n.className==='project-name').textContent,'Team');
 mode='ready';await s.mod.audit.pollStatus();await tick();assert.equal(reads,4);
});

test('project pin stays locked across status redraws until its request settles', async () => {
 const group={id:'project',name:'Test',sessionIds:['a']};
 let title='Before', release, posts=0, reject=true;
 const s=setup({liveSessions:true,sessionList:()=>[{instanceId:'a',kind:'agent',title}],
   fetch:async(_url,opts)=>{
     if(opts?.method==='POST'){
       posts++; if(reject) { await new Promise(r=>{release=r;}); return {ok:false}; }
       group.pinnedSessionIds=['a'];
     }
     return {ok:true,json:async()=>[structuredClone(group)]};
   }});
 s.mod.showProjects(true);await tick();
 const pin=()=>s.root.querySelectorAll('button').find(b=>b.className.includes('project-chat-pin'));
 const original=pin();const pending=original.events.click[0]();
 title='After';await s.mod.audit.pollStatus();await tick();
 assert.equal(pin(),original,'the status update retains the original control');
 const redraw=pin();if(!redraw.disabled)redraw.dispatchEvent({type:'click'});
 assert.equal(posts,1,'status redraw allowed a duplicate mutation while a pin request was pending');
 release();await pending;await tick();assert(!pin().disabled);
 reject=false;await pin().events.click[0]();await tick();
 assert.equal(posts,2);
 assert.equal(pin().getAttribute('aria-pressed'),'true');
});

test('a confirmed pin remains visible when subsequent project reads are unavailable', async () => {
 const project={id:'p',name:'Team',sessionIds:['a','b']};
 let offline=false;
 const s=setup({fetch:async(_url,opts)=>{
   if(opts?.method==='POST'){
     assert.equal(JSON.parse(opts.body).sessionId,'b');
     offline=true;
     return {ok:true,json:async()=>[{...project,pinnedSessionIds:['b']}]};
   }
   return {ok:!offline,json:async()=>[structuredClone(project)]};
 }});
 s.mod.showProjects(true);await tick();
 const buttons=()=>s.root.querySelectorAll('button').filter(n=>n.className.includes('project-chat-pin'));
 await buttons()[1].events.click[0]();
 await s.mod.audit.pollStatus();await tick();
 assert.deepEqual(s.root.querySelectorAll('a').map(n=>n.href),['/b/','/a/']);
 assert.equal(buttons()[0].getAttribute('aria-pressed'),'true');
});

test('late pin acknowledgement cannot overwrite a newer pin order', async () => {
 const project={id:'p',name:'Team',sessionIds:['a','b'],pinnedSessionIds:[]};
 let release;
 const s=setup({fetch:async(_url,opts)=>{
   if(opts?.method==='POST'){
     const id=JSON.parse(opts.body).sessionId;
     project.pinnedSessionIds.unshift(id);
     const snapshot=structuredClone(project);
     if(id==='a')await new Promise(resolve=>{ release=resolve; });
     return {ok:true,json:async()=>[snapshot]};
   }
   return {ok:true,json:async()=>[structuredClone(project)]};
 }});
 s.mod.showProjects(true);await tick();
 const buttons=()=>s.root.querySelectorAll('button').filter(n=>n.className.includes('project-chat-pin'));
 const first=buttons()[0].events.click[0]();
 await buttons()[1].events.click[0]();
 release();await first;
 assert.deepEqual(s.root.querySelectorAll('a').map(n=>n.href),['/b/','/a/']);
 assert(buttons().every(n=>n.getAttribute('aria-pressed')==='true'));
});

test('an unchanged poll during a pin does not discard the acknowledgement while offline', async () => {
 const project={id:'p',name:'Team',sessionIds:['a','b']};
 let finish, offline=false;
 const s=setup({fetch:async(_url,opts)=>{
   if(opts?.method==='POST'){
     await new Promise(resolve=>{finish=resolve;});
     offline=true;
     return {ok:true,json:async()=>[{...project,pinnedSessionIds:['b']}]};
   }
   return {ok:!offline,json:async()=>[structuredClone(project)]};
 }});
 s.mod.showProjects(true);await tick();
 const button=s.root.querySelectorAll('button').filter(n=>n.className.includes('project-chat-pin'))[1];
 const pending=button.events.click[0]();
 await s.mod.audit.pollStatus();await tick();
 finish();await pending;
 assert.deepEqual(s.root.querySelectorAll('a').map(a=>a.href),['/b/','/a/']);
});

test('a slow pin reconciliation cannot bring back a member removed in a later poll', async () => {
 const project={id:'p',name:'Team',sessionIds:['a','b']};
 let ack, reply, hold=false;
 const s=setup({fetch:async(_url,opts)=>{
   if(opts?.method==='POST'){
     await new Promise(resolve=>{ack=resolve;});project.pinnedSessionIds=['b'];
   }
   const result=[structuredClone(project)];
   if(hold && !opts?.method){hold=false;await new Promise(resolve=>{reply=resolve;});}
   return {ok:true,json:async()=>result};
 }});
 s.mod.showProjects(true);await tick();
 const button=s.root.querySelectorAll('button').filter(n=>n.className.includes('project-chat-pin'))[1];
 const pending=button.events.click[0]();
 project.name='Renamed';await s.mod.audit.pollStatus();await tick();
 hold=true;ack();await tick();assert(reply);
 project.sessionIds=['a'];project.pinnedSessionIds=[];
 await s.mod.audit.pollStatus();await tick();
 assert.deepEqual(s.root.querySelectorAll('a').map(a=>a.href),['/a/']);
 reply();await pending;
 assert.deepEqual(s.root.querySelectorAll('a').map(a=>a.href),['/a/']);
});

for (const newerPoll of [true,false]) test(newerPoll
 ? 'a delayed pin cannot undo another window unpinning it, even when the list again looks identical'
 : 'a confirmed pin survives a preceding project rename when offline', async () => {
 const project={id:'p',name:'Team',sessionIds:['a','b'],pinnedSessionIds:[]};
 let revision=1, release, offline=false;
 const snapshot=()=>{const data=structuredClone(project),stamp='test-host:'+revision;return {
   ok:true, headers:{get:()=>stamp}, json:async()=>[data]
 };};
 const s=setup({fetch:async(_url,opts)=>{
   if(opts?.method!=='POST')return offline?{ok:false}:snapshot();
   if(!newerPoll)project.name='Renamed';
   if(!newerPoll)await new Promise(resolve=>{release=resolve;});
   project.pinnedSessionIds=['b'];revision++;
   const confirmed=snapshot();
   if(newerPoll)await new Promise(resolve=>{release=resolve;});
   offline=true;return confirmed;
 }});
 s.mod.showProjects(true);await tick();
 const buttons=()=>s.root.querySelectorAll('button').filter(n=>n.className.includes('project-chat-pin'));
 const pending=buttons()[1].events.click[0]();
 if(newerPoll)project.pinnedSessionIds=[];
 revision++;await s.mod.audit.pollStatus();await tick();
 release();await pending;
 assert.deepEqual(s.root.querySelectorAll('a').map(a=>a.href),newerPoll?['/a/','/b/']:['/b/','/a/']);
 assert.equal(buttons()[0].getAttribute('aria-pressed'),String(!newerPoll));
 if(!newerPoll)assert.equal(descendants(s.root).find(n=>n.className==='project-name').textContent,'Renamed');
});

for (const restarted of [true,false]) test(restarted
 ? 'late project edit from the previous Hub cannot roll back a pin after restart'
 : 'a project edit acknowledgement keeps a newer pending pin snapshot eligible', async () => {
 const project={id:'project',name:'Before',cwd:'/workspace',sessionIds:['a','b'],pinnedSessionIds:[]};
 let epoch='first',revision=1,releaseEdit,releaseRead,hold=false;
 const snapshot=()=>{const data=structuredClone(project),stamp=epoch+':'+revision;
   return {ok:true,headers:{get:()=>stamp},json:async()=>[data]};
 };
 const s=setup({fetch:async(_url,opts)=>{
   if(opts?.method==='POST'){
     project.name=JSON.parse(opts.body).name;revision++;const result=snapshot();
     await new Promise(resolve=>{releaseEdit=resolve;});return result;
   }
   const result=snapshot();
   if(hold){hold=false;await new Promise(resolve=>{releaseRead=resolve;});}
   return result;
 }});
 s.mod.showProjects(true);await tick();s.mod.audit.edit(project);
 const form=s.body.children.at(-1).children[0];
 form.querySelectorAll('input')[0].value='Renamed';form.dispatchEvent({type:'submit',preventDefault(){}});
 assert(releaseEdit);
 if(restarted){epoch='next';revision=0;}
 project.pinnedSessionIds=['b'];revision++;
 hold=!restarted;await s.mod.audit.pollStatus();await tick();
 releaseEdit();await tick();
 if(!restarted){assert(releaseRead);releaseRead();await tick();}
 assert.deepEqual(s.root.querySelectorAll('a').map(a=>a.href),['/b/','/a/']);
});

for (const firstPoll of [false,true]) test('the newest Hub revision wins when the earlier request was a '+(firstPoll?'poll':'refresh'), async () => {
 const project={id:'p',name:'Team',sessionIds:['a','b']};
 let hold=false,release,rev=1;
 const s=setup({fetch:async()=>{
   if(hold){hold=false;await new Promise(done=>{release=done;});}
   const data=structuredClone(project), stamp='host:'+rev;
   return {ok:true,headers:{get:()=>stamp},json:async()=>[data]};
 }});
 s.mod.showProjects(true);await tick();
 const read=poll=>poll?s.mod.audit.pollStatus({force:true}):s.mod.audit.refresh({background:true});
 hold=true;const first=read(firstPoll);await tick();assert(release);
 await read(!firstPoll);await tick();
 project.pinnedSessionIds=['b'];rev++;release();
 await first;await tick();
 assert.deepEqual(s.root.querySelectorAll('a').map(a=>a.href),['/b/','/a/']);
});

test('a failed foreground read does not hide a newer confirmed pin', async () => {
 const project={id:'p',name:'Team',sessionIds:['a','b']};
 let revision=1,finishPin,failRead,hold=false;
 const s=setup({fetch:async(_url,opts)=>{
   if(opts?.method==='POST'){
     await new Promise(done=>{finishPin=done;});
     project.pinnedSessionIds=['b'];revision++;
   } else if(hold){
     await new Promise(done=>{failRead=done;});return {ok:false};
   }
   const data=structuredClone(project),stamp='host:'+revision;
   return {ok:true,headers:{get:()=>stamp},json:async()=>[data]};
 }});
 s.mod.showProjects(true);await tick();
 const buttons=s.root.querySelectorAll('button').filter(b=>b.className.includes('project-chat-pin'));
 const write=buttons[1].events.click[0]();hold=true;
 const read=s.mod.audit.refresh();finishPin();await write;failRead();await read;
 assert.deepEqual(s.root.querySelectorAll('a').map(a=>a.href),['/b/','/a/']);
});

test('refocusing a project while offline retains its confirmed pin order and reconnect refreshes it', async () => {
 const project={id:'project',name:'Team',sessionIds:['a','b'],pinnedSessionIds:['b']};
 let offline=false,revision=1;
 const s=setup({fetch:async()=>{
   if(offline)return {ok:false};
   const snapshot=structuredClone(project),stamp='hub:'+revision;
   return {ok:true,headers:{get:()=>stamp},json:async()=>[snapshot]};
 }});
 const order=()=>s.root.querySelectorAll('a').map(a=>a.href);
 s.mod.showProjects(true);await tick();
 assert.deepEqual(order(),['/b/','/a/']);
 offline=true;s.window.dispatchEvent({type:'focus'});await tick();
 assert.deepEqual(order(),['/b/','/a/']);
 s.mod.showProjects(false);s.mod.showProjects(true);await tick();
 assert.deepEqual(order(),['/b/','/a/']);
 project.pinnedSessionIds=['a'];revision++;offline=false;
 s.window.dispatchEvent({type:'focus'});await tick();
 assert.deepEqual(order(),['/a/','/b/']);
});
