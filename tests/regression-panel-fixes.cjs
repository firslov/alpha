// Regressions for failed/racing settings reads and coordinated panel navigation.
const {ui,El,signal}=require('./ui-harness.cjs');
const {check,assert,results,root,ts,vm,fs,path}=require('./harness.cjs');
const tick=()=>new Promise(setImmediate);
const response=data=>({ok:true,json:async()=>data});
function config(){
 const u=ui();u.e.context.CustomEvent=u.e.context.Event;u.doc.getElementById('config-auto-approve').closest=()=>null;
 u.modules['./sse.js']={invalidateModelCache(){},getModelCacheGeneration(){},setModelCache(){}};
 const reads=[],writes=[];
 u.e.context.fetch=(url,opts)=>{
  if(url==='/api/settings/network')return Promise.resolve(response({proxyEnabled:false,sessions:{}}));
  if(url==='/api/models')return Promise.resolve(response({providers:[{name:'preview',models:[]}]}));
  assert(url==='/api/config','unexpected settings request: '+url);
  if(opts?.method==='PUT'){writes.push(opts.body);return Promise.resolve(response({}));}
  return new Promise(resolve=>reads.push(resolve));
 };
 const mod=u.e.load('web/js/config-panel.js');
 return {...u,mod,reads,writes,el:id=>u.doc.getElementById(id)};
}
function keydown(file,context){
 const sf=ts.createSourceFile(file,fs.readFileSync(path.join(root,file),'utf8'),ts.ScriptTarget.Latest,true);
 let callback;for(const n of sf.statements){if(ts.isExpressionStatement(n)&&ts.isCallExpression(n.expression)&&n.expression.expression.getText(sf)==='document.addEventListener'&&n.expression.arguments[0]?.text==='keydown')callback=n.expression.arguments[1];}
 assert(callback,'missing key handler');return vm.runInContext('('+callback.getText(sf)+')',context);
}
// A pending mock alone does not keep Node alive. Never report a silent success.
const unfinished=()=>{throw Error('Panel regression stopped before the last check');};
process.once('beforeExit',unfinished);
(async()=>{
 for(const [label,res] of [['HTTP error',{ok:false,status:503,json:async()=>({error:'unavailable'})}],['malformed JSON',{ok:true,json:async()=>{throw Error('invalid JSON')}}],['null payload',response(null)],['array payload',response([])]]){
  await check('PANEL config '+label+' keeps both save paths locked',async()=>{
   const u=config(),pending=u.mod.setConfigOpen(true);await tick();
   assert(u.el('config-body-simple').inert&&u.el('config-save-simple').disabled,'loading form remains editable');
   u.reads[0](res);await pending;
   await u.el('config-save-simple').events.click[0]();await u.el('config-save').events.click[0]();
   assert(!u.writes.length&&u.el('config-save').disabled&&u.el('config-save-simple').disabled,'failed read allowed destructive save');
   assert(!u.el('config-load-state').hidden&&!u.el('config-load-retry').hidden,'missing recovery path');
  });
 }
 await check('PANEL retry restores editing and simple save retains unrelated settings',async()=>{
  const u=config(),first=u.mod.setConfigOpen(true);await tick();u.reads[0]({ok:false,status:503});await first;
  const retry=u.el('config-load-retry').events.click[0]();await tick();
  u.reads[1](response({defaultProvider:'preview',providers:{preview:{apiKey:'masked'},second:{apiKey:'retain'}},customSetting:'keep'}));await retry;
  assert(!u.el('config-save-simple').disabled&&!u.el('config-body-simple').inert&&u.el('config-load-state').hidden,'retry did not unlock form');
  await u.el('config-save-simple').events.click[0]();
  const saved=JSON.parse(u.writes[0]);assert(saved.customSetting==='keep'&&saved.providers.second.apiKey==='retain','save lost unrelated settings');
  assert(u.toasts.some(x=>x[0]==='config.save.done'),'successful save did not finish');
 });
 await check('PANEL old config response cannot overwrite reopened draft',async()=>{
  const u=config(),first=u.mod.setConfigOpen(true);await tick();await u.mod.setConfigOpen(false);
  const second=u.mod.setConfigOpen(true);await tick();u.reads[1](response({defaultProvider:'preview',marker:'current'}));await second;
  u.el('config-editor').value='{"marker":"unsaved draft"}';u.reads[0](response({marker:'stale'}));await first;
  assert(JSON.parse(u.el('config-editor').value).marker==='unsaved draft','old response overwrote draft');
  assert(!u.el('config-save').disabled,'old response changed current readiness');
 });
 await check('PANEL config editor indents only on plain Tab',()=>{
  const editor=config().el('config-editor');
  const press=flags=>{
   editor.value='{"a":1}';editor.selectionStart=1;editor.selectionEnd=6;
   let prevented=false;editor.dispatchEvent({type:'keydown',key:'Tab',...flags,preventDefault(){prevented=true}});
   return [prevented,editor.value,editor.selectionStart,editor.selectionEnd];
  };
  const [prevented,text,start,end]=press({});
  assert(prevented&&text==='{  }'&&start===3&&end===3,'plain Tab did not indent selection');
  for(const flag of ['shiftKey','ctrlKey','metaKey','altKey','isComposing','defaultPrevented']){
   const [handled,value,left,right]=press({[flag]:true});
   assert(!handled&&value==='{"a":1}'&&left===1&&right===6,flag+' Tab consumed or replaced selection');
  }
 });
 await check('PANEL close invalidates pending load and keeps hidden form locked',async()=>{
  const u=config(),first=u.mod.setConfigOpen(true);await tick();await u.mod.setConfigOpen(false);
  u.reads[0](response({marker:'closed'}));await first;
  assert(u.el('config-save-simple').disabled&&u.el('config-editor').value==='','closed read applied');
 });
 await check('PANEL last-tab close clears URL and history root clears active session',async()=>{
  const u=ui(),signals=u.e.load('web/vendor/signals-core.js');u.modules['../vendor/signals-core.js']=signals;u.modules['./store.js']={activeSessionId:signals.signal('aaaaaa'),openTabs:signals.signal(['aaaaaa'])};
  const history=[];u.e.context.history.replaceState=(state,title,url)=>history.push({state,url});
  const m=u.e.load('web/js/session-manager.js');m.sessions.set('aaaaaa',new El());await m.closeTab('aaaaaa');
  assert(m.activeSessionId.peek()===''&&!m.openTabs.peek().length&&history[0].url==='/'&&history[0].state.sessionId==='','last close retained URL');
  m.sessions.set('bbbbbb',new El());m.openTab('bbbbbb');u.e.context.window.dispatchEvent({type:'popstate',state:{sessionId:''}});
  assert(m.activeSessionId.peek()==='','back to root retained conversation');
  u.e.context.window.dispatchEvent({type:'popstate',state:{sessionId:'bbbbbb'}});assert(m.activeSessionId.peek()==='bbbbbb','forward did not restore explicit session');
 });
 await check('PANEL current session fallback follows navigation instead of retaining initial ID',()=>{
  const u=ui();delete u.modules['./state.js'];const activeSessionId=signal('');u.modules['./store.js']={activeSessionId};u.e.context.location.pathname='/aaaaaa/';
  const m=u.e.load('web/js/state.js');assert(m.currentSessionId()==='aaaaaa','startup URL fallback failed');
  u.e.context.location.pathname='/';assert(m.currentSessionId()==='','closed URL reused initial ID');
  activeSessionId.value='bbbbbb';assert(m.currentSessionId()==='bbbbbb','active ID ignored');
 });
 for(const mobile of [true,false])await check('PANEL '+(mobile?'mobile':'desktop')+' sidebar respects panel foreground and saved preference',async()=>{
  const u=ui(),app=u.doc.querySelector('.app'),writes=[];u.e.context.window.matchMedia=()=>({matches:mobile});
  u.e.context.localStorage={getItem:()=>null,setItem:(...x)=>writes.push(x),removeItem(){}};
  u.e.load('web/js/prefs.js');await tick();app.classList.remove('sidebar-collapsed');writes.length=0;
  delete u.modules['./panel-manager.js'];const m=u.e.load('web/js/panel-manager.js');u.e.context.MutationObserver=class{observe(){}};
  const panel=u.doc.getElementById('test-panel');panel.hidden=true;
  m.registerPanel('test',{toggleBtnId:'test-button',panelId:'test-panel',open(){panel.hidden=false},close(){panel.hidden=true}});
  await u.doc.getElementById('test-button').events.click[0]();
  assert(app.classList.contains('sidebar-collapsed')===mobile&&!panel.hidden,'panel/sidebar coordination failed');
  assert(!writes.some(x=>x[0]==='ash.sidebar-collapsed'),'mobile action changed saved desktop preference');
 });
 await check('PANEL cold Files drawer lazy-loads once and switches exclusively',async()=>{
  const u=ui();delete u.modules['./panel-manager.js'];u.e.context.MutationObserver=class{observe(){}};
  const m=u.e.load('web/js/panel-manager.js'),files=u.doc.getElementById('files-panel'),other=u.doc.getElementById('other-panel');files.hidden=true;other.hidden=false;
  const ids={toggleBtnId:'files-toggle',panelId:'files-panel'};
  let loads=0;m.registerPanel('other',{toggleBtnId:'other-toggle',panelId:'other-panel',open(){other.hidden=false},close(){other.hidden=true}});
  m.registerPanel('files',{...ids,load:async()=>{loads++;m.registerPanel('files',{...ids,open(){files.hidden=false},close(){files.hidden=true}})}});
  const click=u.doc.getElementById(ids.toggleBtnId).events.click[0];
  await click();assert(loads===1&&!files.hidden&&other.hidden,'cold drawer failed exclusivity');
  await click();assert(files.hidden&&loads===1,'repeat click failed to close');
  other.hidden=false;await click();assert(!files.hidden&&other.hidden&&loads===1,'reopen failed exclusivity');
 });
 await check('PANEL sidebar shortcut toggles on Control and Command',()=>{
  const u=ui(),app=u.doc.querySelector('.app'),button=u.doc.getElementById('sidebar-toggle');
  u.e.context.localStorage={getItem:()=>null,setItem(){},removeItem(){}};u.e.load('web/js/prefs.js');
  button.click=()=>button.dispatchEvent({type:'click'});app.classList.remove('sidebar-collapsed');
  const handler=keydown('web/js/client.js',u.e.context);
  for(const modifier of ['ctrlKey','metaKey'])for(const collapsed of [true,false]){
   let prevented=false;handler({key:'`',[modifier]:true,preventDefault(){prevented=true}});
   assert(prevented&&app.classList.contains('sidebar-collapsed')===collapsed,modifier+' toggle failed');
  }
 });
 await check('PANEL macOS tab help documents implemented Control keys',()=>{
  const html=fs.readFileSync(path.join(root,'web/index.html'),'utf8');
  const u=ui(),visited=[];
  Object.assign(u.e.context,{openTabs:signal(['a','b','c']),activeSessionId:signal('b'),switchTo:id=>visited.push(id)});
  const handler=keydown('web/js/client.js',u.e.context);
  for(const [name,shiftKey,id] of [['prev_tab',true,'a'],['next_tab',false,'c']]){
   const keys='<kbd>Ctrl</kbd>'+(shiftKey?'<kbd>⇧</kbd>':'')+'<kbd>Tab</kbd>';
   const rows=html.split('\n').filter(row=>row.includes(`data-i18n="shortcuts.${name}"`));
   assert(rows.length===1&&rows[0].includes('class="sc-row"')&&rows[0].endsWith('</span>'+keys+'</div>'),'wrong shared tab help: '+name);
   let prevented=false;handler({ctrlKey:true,shiftKey,key:'Tab',preventDefault(){prevented=true}});
   assert(prevented&&visited.pop()===id,'documented shortcut failed: '+name);
  }
 });
 for(const [mobile,target] of [[true,'.project-chat'],[false,'.project-chat'],[true,'.project-manage'],[true,'.conversation-entry-open'],[false,'.conversation-entry-open'],[true,'.conversation-entry-manage']])await check('PANEL '+(mobile?'narrow':'desktop')+' project navigation '+target+' preserves sidebar intent',()=>{
  const u=ui(),app=u.doc.querySelector('.app'),writes=[];u.e.context.window.matchMedia=()=>({matches:mobile});
  u.e.context.localStorage={getItem:()=>null,setItem:(...x)=>writes.push(x),removeItem(){}};
  u.e.load('web/js/prefs.js');app.classList.remove('sidebar-collapsed');writes.length=0;
  // A click on a label inside the link bubbles to the sidebar delegate.
  u.doc.getElementById('sidebar').dispatchEvent({type:'click',target:{closest:selector=>selector.split(',').some(s=>s.trim()===target)?{}:null}});
  assert(app.classList.contains('sidebar-collapsed')===(mobile&&['.project-chat','.conversation-entry-open'].includes(target)),'project navigation left the wrong sidebar state');
  assert(!writes.some(x=>x[0]==='ash.sidebar-collapsed'),'project navigation changed the saved desktop preference');
 });
 for(const overlay of ['[data-sidebar-action-menu]:popover-open','#sidebar-find:not([hidden])','dialog[open]'])await check('PANEL narrow Escape defers to '+overlay,()=>{
  const u=ui(),app=u.doc.querySelector('.app');u.e.context.window.matchMedia=()=>({matches:true});
  u.e.context.localStorage={getItem:()=>null,setItem(){},removeItem(){}};
  u.e.load('web/js/prefs.js');app.classList.remove('sidebar-collapsed');
  let consumed=false;
  u.doc.dispatchEvent({type:'keydown',key:'Escape',target:{closest:selector=>selector.split(',').some(s=>s.trim()===overlay)?{}:null},
   preventDefault(){consumed=true},stopImmediatePropagation(){consumed=true}});
  assert(!consumed&&!app.classList.contains('sidebar-collapsed'),'sidebar consumed Escape intended for the foreground overlay');
 });
 await check('PANEL Escape collapses the unified sidebar without consuming other keys',()=>{
  const u=ui(),app=u.doc.querySelector('.app');u.e.context.window.matchMedia=()=>({matches:true});
  u.e.context.localStorage={getItem:()=>null,setItem(){},removeItem(){}};
  u.e.load('web/js/prefs.js');app.classList.remove('sidebar-collapsed');
  let consumed=false;const event={type:'keydown',key:'Enter',target:{closest:()=>null},preventDefault(){consumed=true},stopImmediatePropagation(){consumed=true}};
  u.doc.dispatchEvent(event);assert(!consumed&&!app.classList.contains('sidebar-collapsed'),'unrelated key collapsed navigation');
  u.doc.dispatchEvent({...event,key:'Escape'});
  assert(consumed&&app.classList.contains('sidebar-collapsed'),'sidebar stayed expanded');
 });
 await check('PANEL rapid keyboard resize accumulates target widths while layout is animating',()=>{
  const u=ui(),app=u.doc.querySelector('.app'),values=new Map(),writes=[];
  app.style.setProperty=(key,value)=>values.set(key,value);
  app.style.getPropertyValue=key=>values.get(key)||'';
  // The grid transition has not caught up with the requested width yet.
  u.doc.getElementById('sidebar').getBoundingClientRect=()=>({width:260});
  u.e.context.localStorage={getItem:()=>null,setItem:(...args)=>writes.push(args),removeItem(){}};
  u.e.load('web/js/prefs.js');
  const handle=u.doc.getElementById('sidebar-resize');
  const press=key=>handle.dispatchEvent({type:'keydown',key,preventDefault(){}});
  const width=()=>Number.parseFloat(values.get('--sidebar-w'));
  press('Home');
  for(let i=0;i<4;i++)press('ArrowRight');
  assert(width()===264,'rapid presses reused an intermediate animation width');
  press('ArrowLeft');assert(width()===248,'direction reversal lost the last target');
  press('End');press('ArrowRight');assert(width()===480,'maximum width not respected');
  press('ArrowLeft');assert(width()===464,'step after End used stale layout width');
  press('Home');press('ArrowLeft');assert(width()===200,'minimum width not respected');
  assert(handle.getAttribute('aria-valuenow')==='200','accessible width is stale');
  assert(writes.filter(([key])=>key==='ash.sidebar-width').at(-1)[1]==='200','saved width differs from target');
 });
 process.off('beforeExit',unfinished);
 console.log(JSON.stringify({checks:results.length,passed:results.filter(x=>x.passed).length,failed:results.filter(x=>!x.passed).length}));
})();
