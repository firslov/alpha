const test = require('node:test');
const assert = require('node:assert/strict');
const { env } = require('./harness.cjs');
const { ui, El, signal } = require('./ui-harness.cjs');

async function inventory(size) {
  const {e,doc,modules}=ui(), list=doc.getElementById('sessions'), active=signal('');
  const data=Array.from({length:size},(_,i)=>({instanceId:(0x100000+i).toString(16),title:String(i),startedAt:100000-i}));
  const rows=()=>list.children.filter(n=>n.dataset.sessionId);
  const scrolls=[];
  list.querySelectorAll=selector=>selector==='li[data-session-id]'||selector==='li'?rows():[];
  list.querySelector=selector=>rows().find(n=>selector.includes(n.dataset.sessionId));
  list.insertBefore=(node,before)=>{list.children=list.children.filter(n=>n!==node);list.children.splice(before?list.children.indexOf(before):list.children.length,0,node);};
  doc.createElement=()=>{const n=new El();n.scrollIntoView=()=>scrolls.push(n.dataset.sessionId);
    n.remove=()=>{El.prototype.remove.call(n);list.children=list.children.filter(child=>child!==n);};
    n.append=(...nodes)=>nodes.forEach(child=>n.appendChild(typeof child==='string'?Object.assign(new El(),{textContent:child}):child));
    return n;};
  const all=signal([]);
  Object.assign(modules,{
    './store.js':{getSession:id=>all.peek().find(s=>s.instanceId===id),allSessions:all,setSessions:v=>{all.value=v;},bump:()=>{all.value=[...all.peek()];},pinnedIds:signal(new Set())},
    './state.js':{homeDir:signal('/'),headerTopic:signal(''),headerCwd:signal('')},
    './projects.js':{showProjects(){},sidebarProjects:signal([])},'./network-settings.js':{networkPolicy:signal(null)},
    './extensions/entry-state.js':{conversationEntries:signal([])},'./directory-labels.js':{directoryLabels:()=>new Map()},
    './sidebar-unified-search.js':{initUnifiedSidebarSearch:()=>null},'./project-status.js':{sessionAttention:()=>null},
    './session-manager.js':{startupReady:signal(true),activeSessionId:active,activeSession:signal(null),sessions:new Map(),setSessionKind(){},openTab:id=>{active.value=id;},spaEnabled:()=>true},
    './config-panel.js':{},
  });
  modules['./i18n.js'].lang=signal('zh');
  e.context.window.location={href:'/'};
  let release;
  e.context.CSS={escape:id=>id};
  e.context.fetch=async(url,options)=>{
    if(url==='/100001/pin'&&options?.method==='POST')return {ok:true,json:async()=>({pinned:true})};
    if(url==='/api/sessions/pinned')return {ok:false,status:500};
    if(url==='/sessions'&&options?.method==='POST'){
      data.unshift({instanceId:'ffffff',title:'new',startedAt:100001});return {ok:true,json:async()=>data[0]};
    }
    if(url==='/sessions'&&data[0]?.instanceId==='ffffff') await new Promise(resolve=>{release=resolve;});
    return {ok:true,json:async()=>url==='/sessions'?[...data]:{anyProviderConfigured:true}};
  };
  const tick=()=>new Promise(setImmediate);
  // Only the entry-state effect mounts the inventory; no push or interval.
  modules['../vendor/signals-core.js'].effect=f=>{f();return ()=>{};};
  let lookups=0;
  e.context.Map=class extends Map { get(id){lookups++;return super.get(id);} };
  modules['./sidebar.js']=e.load('web/js/sidebar.js','export { renderSessions };');
  await tick();
  doc.getElementById('welcome-setup').hidden=true;
  e.load('web/js/no-session.js');
  return {delayPins(){const pending=[],orig=e.context.fetch;e.context.fetch=(url,...args)=>url==='/api/sessions/pinned'?new Promise(resolve=>pending.push(pinned=>resolve({ok:true,json:async()=>({pinned})}))):orig(url,...args);return pending;},pins:modules['./store.js'].pinnedIds,rows,active,scrolls,data,list,all,sidebar:modules['./sidebar.js'],lookups:()=>lookups,async create(buttonId){
    doc.getElementById(buttonId).dispatchEvent({type:'click'});await tick();
    assert.equal(active.peek(),'ffffff');assert(release,'expected immediate inventory refresh');
  },async finish(){release();await tick();assert(rows().some(n=>n.dataset.sessionId==='ffffff'));}};
}

test('last-row status uses one keyed lookup and follows the mounted ordinary row',async t=>{
  const s=await inventory(1000), rows=s.rows(), last=rows.at(-1), id=last.dataset.sessionId;
  assert.equal(rows.length,1000);
  let links=0;
  for(const row of rows){
    const query=row.querySelector.bind(row);
    row.querySelector=selector=>{
      if(selector!=='a')return query(selector);
      links++;return row.children.find(n=>n.href);
    };
  }
  last.classList.add('session-unread','current');
  const before=s.lookups();
  s.sidebar.setSessionStatus(id,'session-streaming');
  const keys=s.lookups()-before;
  t.diagnostic(`1000 rows, last status: ${links} link queries, ${keys} map lookups`);
  assert(last.classList.contains('session-streaming') && !last.classList.contains('session-unread'));
  assert(last.classList.contains('current'));
  assert(!rows[0].classList.contains('session-streaming'));
  assert.deepEqual([links,keys],[0,1]);
  s.sidebar.setSessionStatus(id,'');assert(!last.classList.contains('session-streaming'));
  const item=s.data.at(-1);
  await s.sidebar.renderSessions(true,{snapshot:[{...item,projectId:'p'}]});
  assert.equal(s.rows().length,0);
  s.sidebar.setSessionStatus(id,'session-streaming');assert(!last.classList.contains('session-streaming'));
  await s.sidebar.renderSessions(false,{snapshot:[item]});
  const [fresh]=s.rows();assert.notEqual(fresh,last);
  s.sidebar.setSessionStatus(id,'session-streaming');assert(fresh.classList.contains('session-streaming'));
  assert(!last.classList.contains('session-streaming'));
});

test('deep ordinary rows have no delayed entrance during search',async()=>{
  const s=await inventory(480);assert.equal(s.rows().length,480);
  assert.equal(parseFloat(s.rows().at(-1).style.animationDelay||'0'),0);
});
test('an intermediate title pending pins cannot survive a return to the original title',async()=>{
 const s=await inventory(1),pins=s.delayPins(),original=s.data[0];s.data[0]={...original,title:'intermediate'};
 const first=s.sidebar.renderSessions();await new Promise(setImmediate);s.data[0]=original;
 const last=s.sidebar.renderSessions();await new Promise(setImmediate);for(const release of pins.reverse())release([]);
 await Promise.all([first,last]);assert.equal(s.all.peek()[0].title,original.title);
});
test('a confirmed pin survives a failed follow-up read',async()=>{
 const s=await inventory(2),button=s.rows()[1].children.flatMap(n=>n.children).find(n=>n.className==='session-pin-btn');
 button.dispatchEvent({type:'click',preventDefault(){},stopPropagation(){}});await new Promise(setImmediate);
 assert.deepEqual([...s.pins.peek()],['100001']);
});
test('a changed pin set is read once during explicit refresh',async()=>{
 const s=await inventory(2),pins=s.delayPins(),done=s.sidebar.renderSessions(false,{fromCache:true,refreshPinned:true});
 pins[0](['100001']);await new Promise(setImmediate);assert.equal(pins.length,1);await done;
});
test('an unchanged cached refresh does not swallow an outstanding pin update',async()=>{
 const s=await inventory(2),pins=s.delayPins();
 const a=s.sidebar.renderSessions(false,{fromCache:true,refreshPinned:true});
 const b=s.sidebar.renderSessions(false,{fromCache:true});pins[0](['100001']);
 await new Promise(setImmediate);for(const release of pins.slice(1))release(['100001']);
 await Promise.all([a,b]);assert.deepEqual([...s.pins.peek()],['100001']);
});
test('late pin responses cannot replace a more recent pin set',async()=>{
 const s=await inventory(2),pins=s.delayPins();
 const a=s.sidebar.renderSessions(true,{fromCache:true}),b=s.sidebar.renderSessions(true,{fromCache:true});
 pins[1](['100001']);await b;pins[0](['100000']);await a;assert.deepEqual([...s.pins.peek()],['100001']);
});
test('recency-only updates invalidate a pending project poll even with search closed',async()=>{
 const s=await inventory(2),prior=s.all.peek();
 s.data[1]={...s.data[1],lastModified:200000};await s.sidebar.renderSessions();
 assert.equal(s.all.peek()[1].lastModified,200000);assert.notEqual(s.all.peek(),prior);
 s.data[1]={...s.data[1],startedAt:12345};await s.sidebar.renderSessions();assert.equal(s.all.peek()[1].startedAt,12345);
});
test('an accepted project snapshot supersedes a slower sidebar inventory read',async()=>{
  const s=await inventory(1);await s.create('sidebar-create');
  await s.sidebar.renderSessions(false,{snapshot:[s.data[0]]});
  await s.finish();assert.deepEqual(s.rows().map(n=>n.dataset.sessionId),['ffffff']);
});
test('new session CTA publishes a refresh without waiting for push or polling',async()=>{
  const s=await inventory(0);await s.create('no-session-cta');await s.finish();assert.deepEqual(s.scrolls,['ffffff']);
});
test('new ordinary row scrolls into view only if still active after refresh',async()=>{
  for(const leave of [false,true]){
    const s=await inventory(12);await s.create('sidebar-create');if(leave)s.active.value='100004';
    await s.finish();assert.deepEqual(s.scrolls,leave?[]:['ffffff']);
  }
});

function setupUnified() {
  const input = new El(), results = Object.assign(new El(), {id:'find-results'});
  const selected = []; let dismissed = 0;
  const { findSidebarItems, initUnifiedSidebarSearch } = env({
    globals: { document: { createElement: tag => Object.assign(new El(), {tag,scrollIntoView(){}}) } },
    modules: {'./i18n.js': {lang:{value:'zh',peek:()=> 'zh'},t:key=>key}},
  }).load('web/js/sidebar-unified-search.js');
  const control = initUnifiedSidebarSearch({input, results, onSelect: hit=>selected.push(hit), onDismiss: ()=>dismissed++});
  const key = (key, isComposing=false) => {
    const event={type:'keydown',key,isComposing, stopped:false, prevented:false, stopPropagation(){this.stopped=true}, preventDefault(){this.prevented=true}};
    input.dispatchEvent(event); return event;
  };
  return { input, results, selected, dismissed:()=>dismissed, findSidebarItems, control, key };
}
const groups = [
  {id:'p1',name:'主项目',cwd:'/a/app',sessionIds:['a11111111','a22222222']},
  {id:'p2',name:'手机端',cwd:'C:\\workspace\\ios',sessionIds:['a33333333']},
];
const chats = [
  {instanceId:'a11111111',title:'发布检查',cwd:'/a/app'},
  {instanceId:'a22222222',title:'发布检查',cwd:'/a/app'},
  {instanceId:'a33333333',title:'发布检查',cwd:'C:\\workspace\\ios'},
  {instanceId:'a44444444',title:'发布检查',cwd:'/independent'},
];

test('unified search finds Chinese titles, memberships, and independent conversations',()=>{
  const {findSidebarItems}=setupUnified();
  const hits=findSidebarItems(groups,chats,' 发布检查 ');
  assert.equal(hits.projects.length,0); assert.equal(hits.sessions.length,4);
  assert.equal(new Set(hits.sessions.map(h=>h.detail)).size,4);
  assert(hits.sessions.some(h=>h.detail.includes('主项目') && h.projectId==='p1'));
  assert(hits.sessions.some(h=>h.detail.includes('sidebar.find.independent') && !h.projectId));
});
test('unified search ranks exact names and matches normalized Windows directories and project context',()=>{
  const {findSidebarItems}=setupUnified();
  const hits=findSidebarItems(groups.concat({id:'p3',name:'手机端备份',cwd:'/backup',sessionIds:[]}),chats,'手机端');
  assert.equal(hits.projects[0].id,'p2'); assert.equal(hits.sessions[0].id,'a33333333');
  assert.equal(findSidebarItems(groups,chats,'Ｃ:/WORKSPACE/IOS').projects[0].id,'p2');
});
test('unified search preserves literal backslashes in titles and project names',()=>{
  const {findSidebarItems}=setupUnified();
  const name='Parser\\UI', title='Fix src\\parser';
  const projects=[{id:'p',name,cwd:'/fixture',sessionIds:['s']}];
  const sessions=[{instanceId:'s',title,cwd:'/fixture'}];
  assert.equal(findSidebarItems(projects,sessions,title).sessions[0]?.id,'s');
  const hits=findSidebarItems(projects,sessions,name);
  assert.equal(hits.projects[0]?.id,'p');
  assert.equal(hits.sessions[0]?.id,'s');
});
test('an open search disambiguates a newly colliding directory and removes stale detail',()=>{
  const r=setupUnified();
  const one={instanceId:'aaaaaaa1',title:'周报',cwd:'/team-one/shared/notes'};
  const two={instanceId:'aaaaaaa2',title:'周报',cwd:'/team-two/shared/notes'};
  r.control.update([],[one]);r.control.open();r.control.setQuery('周报');
  const options=()=>r.results.children[1].children[0].children.slice(1);
  const detail=()=>options().map(row=>row.children[1].textContent);
  assert.deepEqual(detail(),['sidebar.find.independent']);
  r.control.update([],[one,two]);
  assert(detail()[0].includes(one.cwd)&&detail()[1].includes(two.cwd));
  r.control.update([],[one]);
  assert.deepEqual(detail(),['sidebar.find.independent']);
  r.key('Enter');assert.equal(r.selected[0].id,one.instanceId);
});
test('unified search prefers accepted project membership over an older session assignment',()=>{
  const {findSidebarItems}=setupUnified();
  const hits=findSidebarItems(groups,[{...chats[2],projectId:'p1'}],'发布');
  assert.equal(hits.sessions[0].projectId,'p2');
});
test('unified search Enter opens the selected ID after result ordering updates',()=>{
  const r=setupUnified(); r.control.update(groups,chats); r.control.open(); r.control.setQuery('发布');
  r.key('ArrowDown'); const firstId=r.input.getAttribute('aria-activedescendant');
  r.control.update(groups,chats.map((s,i)=>({...s,lastModified:1000*i})));
  assert.notEqual(r.input.getAttribute('aria-activedescendant'),firstId);
  r.key('Enter'); assert.equal(r.selected[0].id,'a22222222');
});
test('unified search reuses identical options, resets new queries, and activates fresh hit data',()=>{
  const r=setupUnified(), rows=chats.slice(0,4).map(s=>({...s,cwd:`/worktrees/${s.instanceId}`}));
  const options=()=>r.results.children[1].children[0].children.slice(1);
  const active=()=>options().filter(option=>option.getAttribute('aria-selected')==='true');
  r.control.update([],rows);r.control.open();r.control.setQuery('/w');
  const initial=options();r.key('ArrowDown');r.results.scrollTop=50;
  r.control.setQuery('/wo');
  assert(options().every((node,i)=>node===initial[i]),'same ordered presentation must keep its option nodes');
  assert.equal(r.results.scrollTop,0);assert.deepEqual(active(),[initial[0]]);
  let writes=0;
  for(const option of initial){const set=option.setAttribute;option.setAttribute=function(name,value){if(name==='aria-selected')writes++;return set.call(this,name,value);};}
  r.key('ArrowDown');assert.equal(writes,2);assert.deepEqual(active(),[initial[1]]);
  r.control.update([],rows.map(s=>({...s,lastModified:1234}))); // Same displayed order and path, changed hit payload.
  assert.deepEqual(active(),[initial[1]]);assert.equal(writes,2);
  r.key('Enter');initial[1].dispatchEvent({type:'click'});
  assert.deepEqual(r.selected.map(hit=>[hit.id,hit.timestamp]),[[rows[1].instanceId,1234],[rows[1].instanceId,1234]]);
  r.control.setQuery('no matches');initial[1].dispatchEvent({type:'click'});
  assert.equal(r.selected.length,2,'detached options must not open stale hits');
  assert.equal(r.input.getAttribute('aria-activedescendant'),null);
});

test('search highlights original text and updates reused options without changing selection identity',()=>{
  const r=setupUnified(),title='详细报告'.repeat(16)+' e\u0301 ﬃ Ｄｅｓｋ版 📚';
  r.control.update([],[{instanceId:'desk',title}]);r.control.open();
  const first=()=>r.results.children[1].children[0].children[1];
  let option;
  for(const [query,expected] of [['desk','Ｄｅｓｋ'],['de','Ｄｅ'],['ffi','ﬃ'],['É','e\u0301'],['详细','详细']]){
    r.control.setQuery(query);option??=first();assert.equal(first(),option);
    const parts=option.children[0].children;
    assert.deepEqual(parts.filter(n=>n.tag==='mark').map(n=>n.textContent),[expected]);
    assert.equal(parts.map(n=>n.textContent).join(''),title);
    assert(option.getAttribute('aria-label').startsWith(title));
    assert.equal(r.input.getAttribute('aria-activedescendant'),option.id);
  }
  r.key('Enter');assert.equal(r.selected[0].title,title);
});

test('search exposes matching project context and directories outside the normal path tail',()=>{
  const r=setupUnified();
  r.control.update([{id:'p',name:'开发小组',cwd:'C:\\Build\\work\\notes',sessionIds:['a']}],
    [{instanceId:'a',title:'笔记',cwd:'/team/Release/docs/zh'}]);r.control.open();
  const matches=()=>r.results.children[1].children.flatMap(g=>g.children.slice(1)).map(option=>
    option.children.flatMap(line=>line.children).find(n=>n.tag==='mark')?.textContent);
  r.control.setQuery('开发');assert.deepEqual(matches(),['开发','开发']);
  r.control.setQuery('build/work');assert.deepEqual(matches(),['Build\\work','Build\\work']);
  r.control.setQuery('release');assert.deepEqual(matches(),['Release']);
});

test('unified search consumes keyboard navigation while letting Chinese IME handle composition keys',()=>{
  const r=setupUnified(); r.control.update(groups,chats); r.control.open();
  r.input.dispatchEvent({type:'compositionstart'}); r.input.value='发布'; r.input.dispatchEvent({type:'input'});
  assert.equal(r.input.getAttribute('aria-expanded'),'false');
  assert.deepEqual([r.key('Enter',true).prevented,r.key('Escape',true).stopped,r.dismissed(),r.selected.length],[false,true,0,0]);
  r.input.dispatchEvent({type:'compositionend'}); assert.equal(r.input.getAttribute('aria-expanded'),'true');
  r.key('Escape'); assert.equal(r.dismissed(),1);
});
test('unified search clears accessibility selection and does not navigate while closed or with no matches',()=>{
  const r=setupUnified(); r.control.update(groups,chats); r.control.open(); r.control.setQuery('not present');
  assert.equal(r.input.getAttribute('aria-expanded'),'false'); r.key('Enter'); assert.equal(r.selected.length,0);
  r.control.setQuery('发布'); r.control.close(); assert.equal(r.input.getAttribute('aria-activedescendant'),null);
  assert.equal(r.key('Escape').stopped,false); assert.equal(r.dismissed(),0);
});
