// Browser event order: click can detach its target before the trailing dblclick.
const {env,check,assert,results,root,ts,vm,fs,path}=require('./harness.cjs');
class Node {
 constructor(cls=''){this.className=cls;this.children=[];this.events={};this.dataset={};this.style={};this.classList={add(){},remove(){},contains(){return false},toggle(){}};}
 get isConnected(){return !!this.root || !!this.parentNode?.isConnected;}
 set innerHTML(html){for(const c of this.children)c.parentNode=null;this.children=[];if(html){const label=new Node('session-tab-label');label.textContent=html.match(/>(.*?)<\/span>/)?.[1]??'';this.appendChild(label)}}
 appendChild(n){n.parentNode=this;this.children.push(n);return n;}
 querySelector(s){return this.querySelectorAll(s)[0]??null;}
 querySelectorAll(s){return this.children.flatMap(c=>[...(c.className===s.slice(1)?[c]:[]),...c.querySelectorAll(s)]);}
 addEventListener(type,fn){(this.events[type]??=[]).push(fn);}
 dispatch(type,props={}){const event={type,target:this,preventDefault(){},stopPropagation(){this.stopped=true},...props};const route=[];for(let n=this;n;n=n.parentNode)route.push(n);for(const n of route){for(const f of n.events[type]??[])f(event);if(event.stopped)break}return event;}
 replaceWith(n){const p=this.parentNode;if(p){p.children.splice(p.children.indexOf(this),1,n);n.parentNode=p;this.parentNode=null}}
 remove(){const p=this.parentNode;if(p)p.children.splice(p.children.indexOf(this),1);this.parentNode=null;}
 focus(){} select(){} blur(){this.dispatch('blur');}
}
function setup(observer={}){
 const modules={},strip=new Node(),app=new Node(),posts=[];strip.root=true;app.dataset.uiTabsEnabled='true';
 const document={events:{},getElementById:()=>strip,querySelector:()=>app,createElement:()=>new Node(),addEventListener:Node.prototype.addEventListener,dispatchEvent(e){for(const f of this.events[e.type]??[])f(e);}};
 const e=env({modules,globals:{document,window:{},history:{replaceState(){}},Image:class{},ResizeObserver:class{constructor(fn){observer.resize=fn;}observe(){}},MutationObserver:class{observe(){}}, Event:class{},fetch:async(url,opts)=>{posts.push({url,...opts});return {ok:true}},toast(){}}});
 const {signal}=e.load('web/vendor/signals-core.js');
 const openTabs=signal(['aaaa','bbbb','cccc']),activeSessionId=signal('cccc'),allSessions=signal(new Map()),pinnedIds=signal(new Set());
 const switchTo=id=>activeSessionId.value=id;
 const sessionKinds=new Map(),sessions=new Map(['aaaa','bbbb','cccc'].map(id=>[id,{remove(){if(activeSessionId.peek()===id)activeSessionId.value=''}}]));
 Object.assign(e.context,{openTabs,activeSessionId,sessionKinds,sessions,switchTo});
 const sf=ts.createSourceFile('session-manager.js',fs.readFileSync(path.join(root,'web/js/session-manager.js'),'utf8'),ts.ScriptTarget.Latest,true);
 let initializer;function visit(n){if(ts.isVariableDeclaration(n)&&n.name?.text==='closeTab')initializer=n.initializer.getText(sf);ts.forEachChild(n,visit)}visit(sf);
 const closeTab=vm.runInContext('('+initializer+')',e.context);
 modules['./session-manager.js']={sessionKinds,openTabs,activeSessionId,closeTab,openTab(id){if(!openTabs.peek().includes(id))openTabs.value=[...openTabs.peek(),id];switchTo(id)}};
 const networkPolicy=signal({proxyEnabled:true,sessions:{}}),networkSaves=[];
 modules['./network-settings.js']={networkPolicy,async saveNetworkPolicy(enabled,id){networkSaves.push({enabled,id});const p=structuredClone(networkPolicy.peek());if(enabled===null)delete p.sessions[id];else p.sessions[id]=enabled;networkPolicy.value=p;}};
 modules['./store.js']={allSessions,pinnedIds,getSession:id=>({title:id})};
 modules['./i18n.js']={t:s=>s};modules['./utils.js']={escape:s=>s};modules['./toast.js']={toast(){}};
 e.load('web/js/tabs.js');
 return {networkPolicy,networkSaves,strip,openTabs,activeSessionId,allSessions,closeTab,posts,tab:id=>strip.children.find(c=>c.dataset.sessionId===id),assertSynced(){assert(JSON.stringify(strip.children.map(c=>c.dataset.sessionId))===JSON.stringify(openTabs.peek()),'visible tabs differ from open sessions')}};
}
async function recovery({count=20,url=true,missing=false,failed=false,hold=false}={}) {
 const ids=Array.from({length:200},(_,i)=>(4096+i).toString(16));
 const rows=ids.map((id,i)=>({instanceId:id,kind:'agent',model:`model-${i}`,cwd:`/fixture/${i}`,
  ...(i===1?{projectWorker:true,readOnlyContext:true}:{})}));
 const calls={gets:0,rows:0,seeds:[],shells:[],replays:[],events:[]};
 const storage=new Map([['ash.open-tabs',JSON.stringify(ids.slice(0,count))]]), registry=new Map(), modules={};
 const app=new Node();let finish, pendingSignal;
 const result=list=>({ok:true,json:async()=>{calls.rows+=list.length;return structuredClone(list);}});
 const location={pathname:url?`/${ids[0]}/`:'/'};
 class Element extends Node {
  constructor(){super();this.attrs={};}
  setAttribute(k,v){this.attrs[k]=v;} getAttribute(k){return this.attrs[k]??null;}
  remove(){this.root=false;this.disconnectedCallback?.();}
 }
 const body={insertBefore(el){el.root=true;el.connectedCallback();}};
 const document={body,activeElement:body,getElementById:()=>null,querySelector:s=>s==='.app'?app:null,
  createElement:tag=>new (registry.get(tag))(),dispatchEvent(){},querySelectorAll:()=>[],hasFocus:()=>true};
 const e=env({modules,globals:{document,window:{addEventListener(){}},location,HTMLElement:Element,localStorage:{getItem:()=>null},
  sessionStorage:{getItem:k=>storage.get(k),setItem:(k,v)=>storage.set(k,v)},history:{pushState(){},replaceState(){}},
  customElements:{define:(tag,el)=>registry.set(tag,el),whenDefined:async()=>{}},queueMicrotask,requestAnimationFrame:()=>0,cancelAnimationFrame(){},
  EventSource:class{constructor(url){calls.events.push(new URL(url,'http://fixture').searchParams.get('subs'));}close(){}},
  fetch:async (url,{signal}={})=>{
   assert(url==='/sessions',url);calls.gets++;
   if(calls.gets===1){if(failed)throw Error('fixture read failure');return result(missing?rows.slice(1):rows);}
   if(hold){pendingSignal=signal;return new Promise((resolve,reject)=>{
    const abort=()=>reject(signal.reason);
    signal?.addEventListener('abort',abort,{once:true});
    finish=list=>{signal?.removeEventListener('abort',abort);resolve(result(list));};
   });}return result(rows);
  }}});
 Object.assign(modules,{'./toast.js':{toast(){}},'./stream/activity.js':{disposeActivity(){},beginActivityFrame(){},activityEvent(){}},
  './stream/thinking.js':{discardPendingThinking(){}},'./state.js':{},'./i18n.js':{},'./stream/reply.js':{},'./stream/scroll.js':{},
  './stream/renderers.js':{},'./stream/compact.js':{},'./stream/live-output.js':{},'./conversation-history.js':{},
  './extensions/entry-state.js':{},'./sse.js':{hidePageLoader(){},handlers:{
   'hub:capabilities'(p){this.state.readOnlyContext=p.readOnlyContext;this.backendAvailability.value=p.backendUnavailable??null;},
   'shell:cwd-change'(p){this.state.cwd=p.cwd;},'agent:info'(p){this.agentInfo.model=p.model;},
  },seedSessionInfo(s,i){calls.seeds.push(s.id);s.agentInfo.model||=i.model;s.state.cwd||=i.cwd;if(i.readOnlyContext)s.state.readOnlyContext=true;}}});
 e.context.AsHubConversationPresentation={observeCompaction(){},resetCompactions(){}};
 const manager=e.load('web/js/session-manager.js');
 e.load('web/js/session-view.js');
 const View=registry.get('session-view');
 // Instrument the display/replay boundaries rather than importing unrelated panels.
 View.prototype.initStreamShell=function(){
  calls.shells.push(this.id);this.streamEl=new Node();this.controller=new AbortController();
  this.state={cwd:this.state?.cwd??'',readOnlyContext:this.state?.readOnlyContext??false};
 };
 View.prototype.enterReplayMode=function(){calls.replays.push(this.id);};
 const flush=()=>new Promise(setImmediate);
 await flush();
 return {ids,rows,calls,manager,store:e.load('web/js/store.js'),flush,finish:list=>finish(list),get pendingSignal(){return pendingSignal;}};
}

(async()=>{
 for(const count of [1,20])await check(`RESTORE 200 rows / ${count} tabs`,async()=>{
  const {ids,calls,manager}=await recovery({count});
  console.log('RESTORE metrics',JSON.stringify({tabs:count,...calls}));
  const active=manager.sessions.get(ids[0]);
  assert(active.agentInfo.model==='model-0'&&active.state.cwd==='/fixture/0','current metadata');
  assert(calls.gets===1&&calls.rows===200,'restore must consume one inventory');
  assert(calls.shells.join()===ids[0]&&calls.seeds.join()===ids[0]&&calls.replays.join()===ids[0],'hidden chats must not initialize');
  assert(calls.events.join()===`${ids[0]}:recent`,'only active chat may subscribe');
 });
 await check('RESTORE synchronous first activation, repeat switches, hidden close and replacement',async()=>{
  const {ids,calls,manager,flush}=await recovery({count:5,url:false});
  assert(calls.shells.join()===ids[0]&&calls.replays.join()===ids[0],'synchronous activation must initialize only once');
  await manager.closeTab(ids[3]);manager.replaceSessionTab(ids[4],ids[5],'agent');await flush();
  assert(calls.shells.join()===ids[0],'closing/replacing a hidden tab must not initialize it');
  manager.switchTo(ids[2]);await flush();const events=calls.events.length;
  manager.switchTo(ids[0]);manager.switchTo(ids[2]);await flush();
  assert(calls.shells.join()===`${ids[0]},${ids[2]}`&&calls.replays.join()===calls.shells.join(),'first switch initializes and enters replay exactly once');
  assert(calls.events.length===events&&calls.gets===1,'repeat switches must not read or resubscribe');
 });
 for(const mode of ['failed','missing'])await check(`RESTORE ${mode} listing: only active fallback, unknown role and fresh store`,async()=>{
  const {ids,rows,calls,manager,store,flush,finish}=await recovery({count:3,[mode]:true,hold:true});
  const current=manager.sessions.get(ids[0]);
  assert(calls.gets===2&&current.projectWorkerPending,'missing role remains pending and only active tab may read');
  store.setSessions([{...rows[0],projectWorker:true,readOnlyContext:true,model:'fresh',cwd:'/fresh'}]);
  finish(rows);await flush();
  assert(current.projectWorker&&!current.projectWorkerPending&&current.state.readOnlyContext,'the fresh worker role wins');
  assert(current.agentInfo.model==='fresh'&&current.state.cwd==='/fresh','stale reply did not replace fresh model/CWD');
  store.setSessions([rows[2]]);manager.switchTo(ids[2]);await flush();
  assert(!manager.sessions.get(ids[2]).projectWorkerPending&&!manager.sessions.get(ids[2]).projectWorker,'known ordinary entry retained');
  assert(calls.gets===2,'current list row reused without another request');
 });
 await check('RESTORE live capabilities win over a late inventory and closed fallbacks cannot seed',async()=>{
  const fixture=await recovery({count:3,failed:true,hold:true});
  const {ids,rows,calls,manager,flush,finish}=fixture;
  const current=manager.sessions.get(ids[0]);
  const live=(name,payload)=>current.receiveFrame({meta:{name},payload});
  live('hub:capabilities',{readOnlyContext:false});live('agent:info',{model:'live'});live('shell:cwd-change',{cwd:'/live'});
  finish([{...rows[0],readOnlyContext:true,backendUnavailable:'obsolete'}]);await flush();
  assert(current.state.readOnlyContext===false&&current.backendAvailability.peek()===null,'live capability cannot be reset by stale read');
  assert(current.agentInfo.model==='live'&&current.state.cwd==='/live','live model and directory win');
  assert(!current.projectWorkerPending&&!current.projectWorker,'matched ordinary role survives');
  manager.switchTo(ids[1]);await flush();assert(calls.gets===3,'activation begins one needed fallback');
  const complete=finish;const target=manager.sessions.get(ids[1]);assert(target.projectWorkerPending,'role remains unknown before the response');
  const pending=fixture.pendingSignal;
  await manager.closeTab(ids[1]);complete(rows);await flush();
  assert(pending?.aborted,'closing cancels the metadata read');
  assert(!calls.seeds.includes(ids[1])&&target.projectWorkerPending,'detached view ignores the late response');
 });
 await check('RESTORE same-view resync rebuilds the stream without aborting or repeating metadata lookup',async()=>{
  const fixture=await recovery({count:3,failed:true,hold:true});
  const {ids,rows,calls,manager,flush,finish}=fixture;
  const current=manager.sessions.get(ids[0]),stream=current.streamEl,streamSignal=current.controller.signal;
  const pending=fixture.pendingSignal;
  assert(calls.gets===2&&current.projectWorkerPending&&pending&&!pending.aborted,'one active fallback must be pending');
  current._todoBlock={};current.resync({force:true});await flush();
  assert(current.streamEl!==stream&&streamSignal.aborted&&current._todoBlock===null,'resync must clean old stream state');
  assert(calls.replays.length===2&&manager.sessions.get(ids[0])===current,'resync replays on the same attached view');
  assert(!pending.aborted&&calls.gets===2,'stream rebuild must not abort or restart the inventory read');
  current.receiveFrame({meta:{name:'hub:capabilities'},payload:{readOnlyContext:false}});
  finish([{...rows[0],readOnlyContext:true}]);await flush();
  assert(!current.projectWorkerPending&&!current.projectWorker&&current.state.readOnlyContext===false,'original read resolves role without resetting live capability');
  assert(calls.seeds.join()===ids[0]&&calls.gets===2,'one exact seed and no extra inventory');
 });
 await check('TAB overflow fades track only hidden edges and clear on resize',async()=>{
  const observer={}, {strip}=setup(observer);
  strip.style.setProperty=(name,value)=>{strip.style[name]=value;};
  Object.assign(strip,{clientWidth:240,scrollWidth:640,scrollLeft:0});
  const edges=(left,right)=>assert(strip.style['--tab-fade-left']===`${left}px`&&strip.style['--tab-fade-right']===`${right}px`,'unexpected overflow fade');
  observer.resize();edges(0,18);
  strip.scrollLeft=200;strip.dispatch('scroll');edges(18,18);
  strip.scrollLeft=394;strip.dispatch('scroll');edges(18,6);
  strip.scrollLeft=399.75;strip.dispatch('scroll');edges(18,0);
  strip.clientWidth=640;observer.resize();edges(0,0);
 });
 await check('TAB aligned title stays under both clicks at the faded left edge',async()=>{
  for(const offset of [3,5]){
   const s=setup(), {strip}=s;
   s.openTabs.value=Array.from({length:12},(_,i)=>`abc${i}`);
   s.activeSessionId.value='abc0';
   const tab=s.tab('abc3'), label=tab.querySelector('.session-tab-label');
   Object.assign(strip,{clientWidth:750,clientLeft:0,scrollLeft:608,getBoundingClientRect:()=>({left:173})});
   const query=strip.querySelector.bind(strip);
   strip.querySelector=sel=>sel==='.session-tab.active'?s.tab(s.activeSessionId.peek()):query(sel);
   label.getBoundingClientRect=()=>({left:173+608-strip.scrollLeft,right:173+608-strip.scrollLeft+158,width:158});
   label.dispatch('click');
   const rect=label.getBoundingClientRect();
   assert(strip.scrollLeft===608&&rect.left<=173+offset&&rect.right>173+offset,'activation shifted the second click off the title');
   label.dispatch('click');label.dispatch('dblclick');
   assert(tab.querySelector('.session-tab-rename')&&s.openTabs.peek().length===12,'wrong rename target');
  }
 });
 await check('TAB activation retains existing buttons and updates selection through reorder and double-click',async()=>{
  const s=setup();const initial=s.strip.children.slice();
  for(const id of ['aaaa','bbbb','cccc','aaaa']){
   s.tab(id).querySelector('.session-tab-label').dispatch('click');
   assert(s.strip.children.every((tab,i)=>tab===initial[i]),'pure activation rebuilt a tab');
   assert(s.strip.children.filter(tab=>tab.ariaSelected==='true').length===1&&s.tab(id).ariaSelected==='true','exactly one selected tab');
  }
  s.openTabs.value=s.openTabs.peek().slice().reverse();s.assertSynced();
  const target=s.tab('bbbb'),label=target.querySelector('.session-tab-label');
  label.dispatch('click');label.dispatch('click');label.dispatch('dblclick');
  assert(s.tab('bbbb')===target&&target.querySelector('.session-tab-rename'),'activation detached the double-click rename target');
  await s.closeTab('bbbb',{backendClosed:true});
  s.assertSynced();assert(!s.strip.querySelector('.session-tab-rename')&&s.tab('aaaa').ariaSelected==='true','closing did not clear rename and select its surviving neighbor');
 });
 await check('TAB proxy toggles only its conversation and resets to global without opening or closing tabs',async()=>{
  const s=setup();const tab=s.tab('aaaa');
  assert(tab.children.map(c=>c.className).join(',').includes('session-tab-edit,session-tab-action session-tab-proxy,session-tab-close'),'tab action order');
  const proxy=tab.children.find(c=>c.className.includes('session-tab-proxy'));
  proxy.dispatch('click'); await new Promise(r=>setImmediate(r));
  assert(s.networkPolicy.peek().sessions.aaaa===false && s.networkPolicy.peek().sessions.bbbb===undefined);
  assert(s.activeSessionId.peek()==='cccc' && s.openTabs.peek().length===3);
  const updated=s.tab('aaaa').children.find(c=>c.className.includes('session-tab-proxy'));
  updated.dispatch('contextmenu'); await new Promise(r=>setImmediate(r));
  assert(s.networkPolicy.peek().sessions.aaaa===undefined);
 });

 await check('TAB rapid close plus trailing dblclick never freezes remaining tabs',async()=>{
  const s=setup();
  const first=s.tab('aaaa').querySelector('.session-tab-close');first.dispatch('click');
  const second=s.tab('bbbb').querySelector('.session-tab-close');second.dispatch('click');second.dispatch('dblclick');
  await s.closeTab('cccc');s.assertSynced();assert(s.strip.hidden&&s.activeSessionId.peek()==='','last tab did not close');
 });
 await check('TAB stale detached label cannot enter rename mode',async()=>{
  const s=setup(),old=s.tab('aaaa');s.allSessions.value=new Map([['aaaa',{}]]);
  await s.closeTab('aaaa');old.querySelector('.session-tab-label').dispatch('dblclick');await s.closeTab('bbbb');s.assertSynced();
 });
 await check('TAB external closure of a renamed tab clears its editor and continues rendering',async()=>{
  const s=setup();s.tab('aaaa').querySelector('.session-tab-label').dispatch('dblclick');
  assert(s.strip.querySelector('.session-tab-rename'),'rename did not open');
  await s.closeTab('aaaa',{backendClosed:true});await s.closeTab('bbbb');s.assertSynced();assert(!s.strip.querySelector('.session-tab-rename'),'closed editor remains');
 });
 await check('TAB detached rename input cannot block later tab updates',async()=>{
  const s=setup();s.tab('aaaa').querySelector('.session-tab-label').dispatch('dblclick');s.strip.querySelector('.session-tab-rename').remove();
  await s.closeTab('bbbb');s.assertSynced();
 });
 await check('TAB ordinary rename survives metadata refresh and saves on Enter',async()=>{
  const s=setup();s.tab('cccc').querySelector('.session-tab-label').dispatch('dblclick');const input=s.strip.querySelector('.session-tab-rename');
  input.value='Updated title';s.allSessions.value=new Map();assert(s.strip.querySelector('.session-tab-rename')===input,'refresh discarded editor');
  input.dispatch('keydown',{key:'Enter'});await new Promise(setImmediate);
  assert(s.posts.length===1&&s.posts[0].url==='/cccc/title'&&JSON.parse(s.posts[0].body).title==='Updated title','rename not saved');
  await s.closeTab('cccc');s.assertSynced();assert(s.activeSessionId.peek()==='bbbb','active tab did not select neighbor');
 });
 for(const closeId of ['aaaa','cccc'])await check('TAB first close click during rename closes '+closeId,async()=>{
  const s=setup();s.tab('cccc').querySelector('.session-tab-label').dispatch('dblclick');
  const input=s.strip.querySelector('.session-tab-rename'),close=s.tab(closeId).querySelector('.session-tab-close');
  input.value='Updated title';let prevented=false;
  close.dispatch('mousedown',{button:0,preventDefault(){prevented=true}});
  if(!prevented)input.blur();
  assert(close.isConnected,'blur detached the pending close target');close.dispatch('click');await new Promise(setImmediate);
  assert(!s.openTabs.peek().includes(closeId),'first click did not close tab');s.assertSynced();
  assert(s.posts.some(p=>p.url==='/cccc/title'),'closing dropped pending rename');
 });
 await check('TAB blur restores the label without detaching other close targets',async()=>{
  const s=setup();s.tab('cccc').querySelector('.session-tab-label').dispatch('dblclick');
  const close=s.tab('aaaa').querySelector('.session-tab-close');s.strip.querySelector('.session-tab-rename').blur();
  assert(close.isConnected,'blur replaced the tab strip');close.dispatch('click');s.assertSynced();
 });
 await check('TAB Escape cancels rename and subsequent closes remain functional',async()=>{
  const s=setup();s.tab('cccc').querySelector('.session-tab-label').dispatch('dblclick');const input=s.strip.querySelector('.session-tab-rename');input.value='Canceled';input.dispatch('keydown',{key:'Escape'});
  assert(!s.strip.querySelector('.session-tab-rename')&&!s.posts.length,'cancel saved title or left editor');
  await s.closeTab('cccc');await s.closeTab('bbbb');await s.closeTab('aaaa');s.assertSynced();assert(s.strip.hidden);
 });
 console.log(JSON.stringify({checks:results.length,passed:results.filter(x=>x.passed).length,failed:results.filter(x=>!x.passed).length}));
})();
