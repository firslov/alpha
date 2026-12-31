// Isolated project creation UI; all API calls use local fixture data.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const root = path.resolve(__dirname, '../web');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-project-create-ui-'));
app.setPath('userData', tmp);
let phase = 'creation';
const watchdog = setTimeout(() => { console.error('Project UI timeout:', phase); app.exit(1); }, 30000);
const beginPhase = name => { phase = name; watchdog.refresh(); };
app.whenReady().then(async () => {
 let server, win;
 const sessions = [{ instanceId:'fixture',title:'资料整理',kind:'agent',cwd:'/workspace/research',model:'gpt-6-astra',thinkingLevel:'high' }];
 const projects = [{ id:'project',name:'论文审阅',cwd:'/workspace/research',sessionIds:['fixture'] }];
 let policy={proxyEnabled:true,sessions:{}};
 let workflowFeature = null;
 const submissions = []; let deletes=0, failDelete=true; let pinned=[];
 let archived = [{id:'a9ab01',title:'历史草稿',cwd:'/archive/papers'}, {id:'a9ab02',title:'项目旧记录',cwd:'/archive/projects'}];
 let holdArchive = false, releaseArchive, rejectRestore = true, restoreCalls = 0;
 try {
  server=http.createServer(async(req,res)=>{
   const json = value => {res.setHeader('Content-Type','application/json');res.end(JSON.stringify(value));};
   if(req.url==='/fixture/' && req.method==='DELETE'){deletes++;if(failDelete){res.statusCode=500;return json({error:'delete failed'});}await new Promise(r=>setTimeout(r,60));sessions.splice(0,1);return json({ok:true});}
   if(req.url==='/api/extensions' && workflowFeature)return json({version:1,features:[workflowFeature]});
   if(req.url==='/api/plugin-resources/fixture/fixture-progress?projectId=scale-0&view=quick-current-0') {
    let raw=''; for await(const c of req)raw+=c;
    if(raw && JSON.parse(raw).action==='clear-work') return json({confirmation:{id:'confirm-one',preview:{title:'清除当前工作流？',fields:[{label:'工作流',value:'review'}]}}});
    return json({view:{actions:[],rows:raw?[]:[{title:'review',status:'验收阻塞',inlineActions:true,actions:[{id:'clear-work',label:'清除',values:{id:'one'}}]}],refresh:false}});
   }
   if(req.url==='/api/sessions/pinned')return json({pinned});
   if(req.url==='/api/models')return json({providers:[{name:'codex',models:[{id:'gpt-6-astra',thinkingLevels:['low','high','max']},{id:'plain',thinkingLevels:[]}]}]});
   if(req.url==='/fixture/title') {let raw='';for await(const c of req)raw+=c;sessions[0].title=JSON.parse(raw).title;return json({ok:true,title:sessions[0].title});}
   if(req.url==='/api/settings/network'){if(req.method==='PUT'){let raw='';for await(const c of req)raw+=c;const b=JSON.parse(raw);if(b.enabled===null)delete policy.sessions[b.session];else policy.sessions[b.session]=b.enabled;}return json(policy);}
   if(req.url==='/api/projects' && req.method==='POST'){
    let raw='';for await(const c of req)raw+=c;
    const change=JSON.parse(raw);
    if(change.action==='pin'){
     assert.equal(change.id,'project');assert.equal(change.sessionId,'external');
     projects[0].pinnedSessionIds=change.pinned?['external']:[];
    }
    return json(projects);
   }
   if(req.url==='/api/projects')return json(projects);
   if(req.url.endsWith('/roles'))return json({projectId:req.url.split('/')[3],profiles:[]});
   if(req.url==='/sessions')return json(sessions);
   if(req.url==='/api/projects/workspaces')return json({});
   if(req.url==='/api/projects/session'){
    let raw='';for await(const c of req)raw+=c;submissions.push(JSON.parse(raw));
    res.statusCode=400;return json({error:'Fixture: creation rejected for UI test'});
   }
   const f=path.join(root, new URL(req.url,'http://localhost').pathname==='/'?'index.html':new URL(req.url,'http://localhost').pathname);
   if(!f.startsWith(root+path.sep)||!fs.existsSync(f)||!fs.statSync(f).isFile()){res.writeHead(404);res.end();return;}
   let content=fs.readFileSync(f);
   if(path.basename(f)==='sidebar.js')content=content.toString()+'\nexport { renderSessions as auditRenderSessions };';
   if(f.endsWith('.html'))content=content.toString().replace(/<script\b[^>]*>[\s\S]*?<\/script>/g,'');
   res.setHeader('Content-Type',f.endsWith('.js')?'text/javascript':f.endsWith('.css')?'text/css':'text/html');res.end(content);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  win=new BrowserWindow({show:false,width:1180,height:850,webPreferences:{contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
  await win.loadURL(`http://127.0.0.1:${server.address().port}`);
  const js=async s=>{try{return await win.webContents.executeJavaScript(s)}catch(e){console.error('Failed script:',s);throw e;}};
  win.webContents.on('console-message',event=>{if(event.level==='error')console.log('renderer:',event.message);});
  const wait=async (s,attempts=100)=>{for(let i=0;i<attempts;i++){if(await js(s))return;await new Promise(r=>setTimeout(r,20));}throw Error('UI timeout: '+s);};
  // The isolated window stays hidden, but exercise foreground polling as in
  // the desktop app while the user is viewing a project.
  await js(`Object.defineProperty(document,'hidden',{get:()=>false});document.getElementById('page-loader').remove();localStorage.setItem('ash.lang','zh');(async()=>{const s=await import('/js/store.js');s.setSessions(${JSON.stringify(sessions)});const p=await import('/js/projects.js');p.showProjects(true);})()`);
  await wait(`!!document.querySelector('.project-toggle')`);
  assert.equal(await js(`document.querySelector('.project-toggle').getAttribute('aria-expanded')`),'false');
  await js(`document.querySelector('.project-toggle').click()`);
  const manage = `document.querySelector('.project-heading .project-more')`;
  const openChatMenu = `document.querySelector('.project-chat-row .project-more').click();`;
  await js(`${manage}.focus();${manage}.click()`);
  await wait(`document.querySelector('dialog[open] .project-add-conversation')?.textContent==='新建对话'`);
  assert(await js(`${manage}.getAttribute('aria-haspopup')==='dialog' && document.activeElement===document.querySelector('dialog input') && !document.querySelector('.project-group-actions,.project-new-chat')`));
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
  win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
  await wait(`!document.querySelector('dialog') && document.activeElement===${manage}`);
  assert.equal(await js(`document.querySelector('#projects .project-directory').textContent`),'research');
  assert.equal(await js(`document.querySelector('#projects .project-directory').title`),'/workspace/research');
  assert.equal(await js(`document.querySelector('.project-chat-location').textContent.includes('/workspace')`),false);
  assert.equal(await js(`document.querySelector('.project-chat-location').textContent.includes('high')`),true);
  await js(`${openChatMenu}document.querySelector('.project-chat-action').click();document.querySelector('dialog input').value='研究计划';document.querySelector('dialog .primary').click()`);
  await wait(`!document.querySelector('dialog')`);assert.equal(sessions[0].title,'研究计划');
  await wait(`!document.querySelector('.project-chat-proxy').disabled`);
  await js(`${openChatMenu}document.querySelector('.project-chat-proxy').click()`);
  await wait(`document.querySelector('.project-chat-proxy').getAttribute('aria-pressed')==='false'`);assert.equal(policy.sessions.fixture,false);
  const pickerInputs=`document.querySelectorAll('dialog .project-picker input')`;
  const filter=`document.querySelector('dialog input[type=search]')`;
  await js(`${manage}.click();${pickerInputs}[0].click();${filter}.value='补充';${filter}.dispatchEvent(new Event('input'));${filter}.focus()`);
  sessions.push({instanceId:'external',title:'补充资料',kind:'agent',cwd:'/workspace/references/外部文献',model:'gpt-6-astra',projectExternal:true});projects[0].sessionIds.push('external');
  // Simulate creation through a plugin/another client. No local store update,
  // tab switch or management dialog should be needed to see the new member.
  await wait(`!!document.querySelector('.project-chat-directory:not([hidden])')`,350);
  assert.deepEqual(await js(`Array.from(${pickerInputs},c=>[c.checked,c.closest('label').hidden])`),[[false,true],[true,false]],'live membership and unsaved changes must coexist');
  assert(await js(`document.activeElement===${filter} && ${filter}.value==='补充'`));
  projects[0].sessionIds.pop();projects.push({id:'other',name:'移入项目',sessionIds:['external']});
  const refreshPicker=()=>js(`import('/js/projects.js').then(m=>m.loadSidebarProjects()).then(()=>true)`);
  await refreshPicker();
  assert(await js(`!${pickerInputs}[1].checked && ${pickerInputs}[1].closest('label').textContent.includes('移入项目')`),'source project did not update');
  projects.pop();projects[0].sessionIds.push('external');await refreshPicker();
  await js(`document.querySelector('dialog').close()`);await wait(`!document.querySelector('dialog')`);
  assert.equal(await js(`document.querySelector('.project-chat-directory:not([hidden])').textContent`),'其他目录 · 外部文献');
  assert.equal(await js(`document.querySelector('.project-chat-directory:not([hidden])').title`),'/workspace/references/外部文献');
  await fs.promises.writeFile(path.join(tmp,'ashub-project-directory.png'),(await win.webContents.capturePage()).toPNG());
  const initialOrder=await js(`Array.from(document.querySelectorAll('.project-chat'),a=>a.pathname)`);
  assert.deepEqual(initialOrder,['/fixture/','/external/']);
  const externalPin=`document.querySelector('.project-chat[href="/external/"]').closest('.project-chat-row').querySelector('.project-chat-pin')`;
  await js(externalPin+`.closest('.project-chat-row').querySelector('.project-more').click();`+externalPin+'.click()');
  await wait(`document.querySelector('.project-chat').pathname==='/external/' && ${externalPin}.getAttribute('aria-pressed')==='true'`);
  await js(externalPin+`.closest('.project-chat-row').querySelector('.project-more').click();`+externalPin+'.click()');
  await wait(`document.querySelector('.project-chat').pathname==='/fixture/' && ${externalPin}.getAttribute('aria-pressed')==='false'`);
  sessions.pop();projects[0].sessionIds.pop();
  await wait(`!document.querySelector('.project-chat-directory:not([hidden])') && !${manage}.hidden`,350);
  await js(`${manage}.click();document.querySelector('dialog .project-add-conversation').click()`);
  await wait(`!!document.querySelector('dialog input[name=title]')`);
  assert.equal(await js(`document.querySelector('dialog .project-directory').textContent`),'/workspace/research');
  assert.equal(await js(`document.querySelector('dialog input[name=cwd]')===null`),true);
  assert.equal(await js(`document.querySelector('dialog input[type=checkbox]').checked`),false);
  await js(`document.querySelector('dialog .primary').click()`);
  await wait(`document.querySelector('dialog .project-error').textContent.includes('Fixture')`);
  assert.deepEqual(submissions[0],{projectId:'project',cwd:'/workspace/research',isolated:false});
  await js(`document.querySelector('dialog input[type=checkbox]').click();document.querySelector('dialog .primary').click()`);
  await wait(`!document.querySelector('dialog .primary').disabled`);
  assert.equal(submissions[1].isolated,true);
  await js(`document.querySelector('dialog input[name=title]').value='文献复核';document.querySelector('.project-model-toggle').click()`);
  await wait(`document.querySelectorAll('.project-model-option').length===3`);
  await js(`document.querySelectorAll('.project-model-option')[1].click()`);
  assert.deepEqual(await js(`Array.from(document.querySelectorAll('.project-choices')[0].children,b=>b.textContent)`),['默认','low','high','max']);
  for (const group of [0, 1]) {
   await js(`document.querySelectorAll('.project-choices')[${group}].lastChild.focus()`);
   win.webContents.sendInputEvent({type:'keyDown',keyCode:'Space'});
   win.webContents.sendInputEvent({type:'keyUp',keyCode:'Space'});
   await wait(`document.activeElement===document.querySelectorAll('.project-choices')[${group}].lastChild && document.activeElement.getAttribute('aria-pressed')==='true'`);
  }
  await js(`document.querySelector('dialog .primary').click()`);
  await wait(`!document.querySelector('dialog .primary').disabled`);
  assert.deepEqual(submissions[2],{projectId:'project',cwd:'/workspace/research',isolated:true,title:'文献复核',model:'gpt-6-astra',provider:'codex',thinking:'max',proxyEnabled:false});
  await js(`document.querySelector('.project-model-toggle').click();document.querySelectorAll('.project-model-option')[2].click()`);
  assert.deepEqual(await js(`Array.from(document.querySelectorAll('.project-choices')[0].children,b=>b.textContent)`),['默认']);
  for(const width of [1180,390]){
   win.setContentSize(width,850);await new Promise(r=>setTimeout(r,80));
   const bounds=await js(`(()=>{const d=document.querySelector('dialog'),r=d.getBoundingClientRect();return {left:r.left,right:r.right,screen:innerWidth,overflow:d.scrollWidth-d.clientWidth};})()`);
   assert(bounds.left>=0&&bounds.right<=bounds.screen&&bounds.overflow<=1,JSON.stringify(bounds));
   await fs.promises.writeFile(path.join(tmp,`ashub-project-create-${width}.png`),(await win.webContents.capturePage()).toPNG());
  }
  await js(`document.querySelector('dialog').close()`);
  await wait(`!document.querySelector('dialog')`);
  await js(`(async()=>{(await import('/js/projects.js')).createProject();document.querySelector('dialog input').value='新项目'})()`);
  assert.equal(await js(`document.querySelector('dialog input[name=cwd]').required`),true);
  assert.equal(await js(`document.querySelector('dialog form').checkValidity()`),false);
  await js(`document.querySelector('dialog input[name=cwd]').value='/workspace/new-project'`);
  assert.equal(await js(`document.querySelector('dialog form').checkValidity()`),true);
  for(const width of [1180,390]) {
    win.setContentSize(width,850);await new Promise(r=>setTimeout(r,80));
    const bounds=await js(`(()=>{const d=document.querySelector('dialog'),r=d.getBoundingClientRect();return {left:r.left,right:r.right,screen:innerWidth,overflow:d.scrollWidth-d.clientWidth};})()`);
    assert(bounds.left>=0&&bounds.right<=bounds.screen&&bounds.overflow<=1,JSON.stringify(bounds));
    await fs.promises.writeFile(path.join(tmp,'ashub-project-root-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
  }
  await js(`document.querySelector('dialog').close()`);await wait(`!document.querySelector('dialog')`);
  await js(`${manage}.click();document.querySelector('dialog .project-delete').click()`);
  assert.equal(await js(`document.querySelector('.project-delete-options').hidden`),false);
  assert.equal(await js(`document.querySelector('.project-delete-options input').checked`),true);
  for (const width of [1180,390]) {
    win.setContentSize(width,850);await new Promise(r=>setTimeout(r,80));
    const bounds=await js(`(()=>{const d=document.querySelector('dialog'),r=d.getBoundingClientRect();return {left:r.left,right:r.right,screen:innerWidth,overflow:d.scrollWidth-d.clientWidth};})()`);
    assert(bounds.left>=0&&bounds.right<=bounds.screen&&bounds.overflow<=1,JSON.stringify(bounds));
    await fs.promises.writeFile(path.join(tmp,'ashub-project-delete-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
  }
  await js(`document.querySelector('dialog').close()`);
  await wait(`!document.querySelector('dialog')`);
  await js(`${openChatMenu}document.querySelector('.project-chat-delete').click()`);
  assert.equal(deletes,0,'opening confirmation deleted the conversation');
  assert.equal(await js(`document.querySelector('dialog input[value=keep]').checked`),true);
  for(const width of [1180,390]) {
    win.setContentSize(width,850);await new Promise(r=>setTimeout(r,80));
    const bounds=await js(`(()=>{const d=document.querySelector('dialog'),r=d.getBoundingClientRect();return {left:r.left,right:r.right,screen:innerWidth,overflow:d.scrollWidth-d.clientWidth};})()`);
    assert(bounds.left>=0&&bounds.right<=bounds.screen&&bounds.overflow<=1,JSON.stringify(bounds));
    await fs.promises.writeFile(path.join(tmp,'ashub-project-remove-'+width+'.png'),(await win.webContents.capturePage()).toPNG());
  }

  await js(`document.querySelector('dialog').close()`);
  await wait(`!document.querySelector('dialog')`);
  assert.equal(deletes,0,'cancel deleted the conversation');
  await js(`${openChatMenu}document.querySelector('.project-chat-delete').click();document.querySelector('dialog input[value=delete]').click();document.querySelector('dialog .project-chat-confirm').click()`);
  await wait(`document.querySelector('dialog .project-error').textContent.includes('delete failed')`);
  assert.equal(await js(`!!document.querySelector('.project-chat')`),true,'failed delete hid the conversation');
  failDelete=false;
  await js(`(async()=>{const m=await import('/js/session-manager.js');m.openTabs.value=['fixture'];m.activeSessionId.value='fixture';document.querySelector('dialog .project-chat-confirm').click();document.querySelector('dialog .project-chat-confirm').click();})()`);
  await wait(`!document.querySelector('dialog') && !document.querySelector('.project-chat')`);
  assert.equal(deletes,2,'duplicate delete while pending');
  assert.deepEqual(await js(`(async()=>{const m=await import('/js/session-manager.js');return [m.activeSessionId.value,m.openTabs.value]})()`),['',[]]);
  // Exercise the real sidebar reconciliation, including rows already in the DOM.
  const now=Date.now();
  sessions.push({instanceId:'aaaaaa',title:'Older',kind:'agent',cwd:'/workspace',lastModified:now-2000}, {instanceId:'bbbbbb',title:'Recent',kind:'agent',cwd:'/workspace',lastModified:now-1000});
  win.setContentSize(1180,850);
  await js(`import('/js/sidebar.js').then(()=>true)`);
  const order=`Array.from(document.querySelectorAll('#sessions li[data-session-id]'),n=>n.dataset.sessionId).join(',')`;
  await wait(`${order}==='bbbbbb,aaaaaa'`);
  const refresh=async expected=>{await js(`document.dispatchEvent(new CustomEvent('ash:sessions-changed'))`);await wait(`${order}===${JSON.stringify(expected)}`);};
  sessions.push({instanceId:'cccccc',title:'New',kind:'agent',cwd:'/workspace',startedAt:now});
  await refresh('cccccc,bbbbbb,aaaaaa');
  sessions[0].lastModified=now+1000;
  await refresh('aaaaaa,cccccc,bbbbbb');
  pinned=['bbbbbb'];sessions[1].title='Pinned';
  await refresh('bbbbbb,aaaaaa,cccccc');
  await js(`document.querySelector('#sessions [data-session-id="bbbbbb"] .session-edit').click()`);
  assert.equal(await js(`document.querySelector('#sessions .session-title-edit').value`),'Pinned','reused row opened a stale title');
  await js(`document.querySelector('#sessions .session-title-edit').dispatchEvent(new Event('blur'))`);
  for (const control of ['session-close', 'session-archive-btn']) {
   const button = `document.querySelector('#sessions [data-session-id="bbbbbb"] .${control}')`;
   await js(`${button}.closest('li').querySelector('.session-more').click();${button}.focus()`);
   win.webContents.sendInputEvent({type:'keyDown',keyCode:'Enter'});
   win.webContents.sendInputEvent({type:'char',keyCode:'\r'});
   await wait(`${button}.hasAttribute('data-confirm')`);
   assert.match(await js(`${button}.title`), /Pinned/);
   assert(await js(`!document.querySelector('.sidebar-action-dialog[open]') && document.activeElement===${button}`));
   await js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',repeat:true,bubbles:true,cancelable:true}))`);
   assert(await js(`${button}.hasAttribute('data-confirm')`),'held Enter leaves confirmation armed');
   win.webContents.sendInputEvent({type:'keyUp',keyCode:'Enter'});
   win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
   win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
   await wait(`!${button}.hasAttribute('data-confirm') && document.activeElement===${button}`);
   await js(`${button}.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}))`);
   assert(await js(`document.activeElement===${button}.closest('li').querySelector('.session-more')`));
  }
  sessions[1].title='Live title';
  await js(`import('/js/sidebar.js').then(m=>m.updateSessionTitle('bbbbbb','Live title'))`);
  await js(`document.querySelector('#sessions [data-session-id="bbbbbb"] .session-edit').click()`);
  assert.equal(await js(`document.querySelector('#sessions .session-title-edit').value`),'Live title','live title was stale before the list fetch');
  await js(`document.querySelector('#sessions .session-title-edit').dispatchEvent(new Event('blur'))`);
  sessions[0].lastModified=now-3*86400000;
  await refresh('bbbbbb,cccccc,aaaaaa');
  // A refresh during an inline rename must not blur, commit, or lose the input.
  await js(`document.querySelector('#sessions [data-session-id="aaaaaa"] .session-edit').click()`);
  sessions[0].lastModified=now+2000;
  await js(`document.dispatchEvent(new CustomEvent('ash:sessions-changed'))`);
  await new Promise(r=>setTimeout(r,100));
  assert.equal(await js(`!!document.querySelector('#sessions .session-title-edit')`),true);
  assert.equal(await js(order),'bbbbbb,cccccc,aaaaaa');
  const imeKeys = await js(`(() => {
    const input = document.querySelector('#sessions .session-title-edit');
    const original = input.value;
    const count = { bubbles:0 };
    const onKey = () => count.bubbles++;
    document.addEventListener('keydown', onKey);
    try {
      input.value = '五月yusuan';
      const key = (key, metadata = {}) => input.dispatchEvent(new KeyboardEvent('keydown', {key,bubbles:true,cancelable:true,...metadata}));
      input.dispatchEvent(new CompositionEvent('compositionstart'));
      const lifecycle = key('Enter');
      input.dispatchEvent(new CompositionEvent('compositionend'));
      const legacy = key('Enter',{keyCode:229});
      const marked = key('Escape',{isComposing:true});
      return { lifecycle, legacy, marked, ...count, same: input === document.querySelector('#sessions .session-title-edit'),
        focus: input === document.activeElement, value: input.value };
    } finally { document.removeEventListener('keydown', onKey); input.value = original; }
  })()`);
  assert.deepEqual(imeKeys, {lifecycle:true,legacy:true,marked:true,bubbles:0,same:true,focus:true,value:'五月yusuan'});
  await js(`document.querySelector('#sessions .session-title-edit').dispatchEvent(new Event('blur'))`);
  await wait(`${order}==='bbbbbb,aaaaaa,cccccc'`);
  await js(`document.querySelector('#sessions [data-session-id="aaaaaa"] .session-edit').click()`);
  pinned=['cccccc'];
  await js(`import('/js/sidebar.js').then(m=>m.auditRenderSessions(false,{refreshPinned:true}))`);
  assert.equal(await js(order),'bbbbbb,aaaaaa,cccccc','pin refresh moved a live editor');
  await js(`document.querySelector('#sessions .session-title-edit').dispatchEvent(new Event('blur'))`);
  await wait(`${order}==='cccccc,aaaaaa,bbbbbb'`);
  pinned=['bbbbbb'];
  await js(`import('/js/sidebar.js').then(m=>m.auditRenderSessions(false,{refreshPinned:true}))`);
  await js(`document.querySelector('#sessions [data-session-id="aaaaaa"] .session-edit').click()`);
  sessions.splice(0,1);
  await refresh('bbbbbb,cccccc');
  assert.equal(await js(`!!document.querySelector('#sessions .session-title-edit')`),false,'removed rename row stranded reconciliation');
  // Project membership changes must invalidate both sidebar and store caches.
  sessions[0].projectId='project'; await refresh('cccccc');
  assert(await js(`import('/js/store.js').then(m=>m.allSessions.value.some(s=>s.instanceId==='bbbbbb'&&s.projectId==='project'))`));
  sessions.push({instanceId:'dddddd',title:'Created in project',kind:'agent',cwd:'/workspace',startedAt:now,projectId:'project'});
  await js(`import('/js/sidebar.js').then(m=>m.auditRenderSessions())`);
  assert.equal(await js(order),'cccccc');
  sessions[0].projectId=null; await refresh('bbbbbb,cccccc');
  // A row moved into a project while being renamed must not remain stuck here.
  await js(`document.querySelector('#sessions [data-session-id="cccccc"] .session-edit').click()`);
  sessions[1].projectId='project'; await refresh('bbbbbb');
  assert.equal(await js(`!!document.querySelector('#sessions .session-title-edit')`),false);
  console.log('PASS project creation, confirmed deletion/failure/retry/tab cleanup, sidebar creation/activity/buckets/pinning/rename order');

  beginPhase('directory search and navigation');
  const refreshedSelection = await js(`(async()=>{
    const {initUnifiedSidebarSearch}=await import('/js/sidebar-unified-search.js');
    const host=document.createElement('div'), input=document.createElement('input'), results=document.createElement('div');
    Object.assign(host.style,{position:'fixed',inset:'80px auto auto 0',width:'240px',zIndex:'999'});
    Object.assign(results.style,{height:'96px',overflow:'auto'});
    results.id='fixture-search-results'; host.append(input,results); document.body.append(host);
    try {
      const chosen=[];
      const search=initUnifiedSidebarSearch({input,results,onSelect:hit=>chosen.push(hit.id),onDismiss:()=>{}});
      const rows=Array.from({length:24},(_,i)=>({instanceId:'live-'+i,title:'Entry '+i,lastModified:100-i}));
      const option=()=>document.getElementById(input.getAttribute('aria-activedescendant'));
      const visible=()=>{const row=option().getBoundingClientRect(),box=results.getBoundingClientRect();return row.top>=box.top && row.bottom<=box.bottom;};
      input.focus(); search.update([],rows); search.open(); search.setQuery('Entry');
      const before=visible();
      search.update([],rows.map((row,i)=>i?row:{...row,lastModified:1}));
      const after=visible();
      input.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
      return {before,after,chosen,focused:document.activeElement===input};
    } finally {host.remove();}
  })()`);
  assert.deepEqual(refreshedSelection,{before:true,after:true,chosen:['live-0'],focused:true},'live sidebar search keeps the keyboard selection visible across reordering');

  const countBefore = sessions.length;
  for (let p = 0; p < 40; p++) {
    const id = `scale-${p}`, cwd = `/fixture/group-${p}`, sessionIds = [];
    for (let s = 0; s < (!p ? 120 : 8); s++) {
      const instanceId = (0x40000 + p*120 + s).toString(16);
      sessionIds.push(instanceId);
      const title = p===0 && s===0 ? '调度中枢' : p===29 && s===1 ? '发布检查' : `用于检查窄栏标题显示的长对话 ${s}`;
      sessions.push({instanceId,projectId:id,title,cwd,kind:'agent'});
    }
    projects.push({id,cwd,name:p===0 ? '发布准备' : `项目 ${p}`,sessionIds,...(p===0 || p===29 ? {pinnedSessionIds:[sessionIds[0]]} : {})});
  }
  sessions.push({instanceId:'abc999',title:'发布检查',cwd:'/standalone',kind:'agent'});
  assert.equal(sessions.length-countBefore,433);
  const target = projects.find(p=>p.id==='scale-29').sessionIds[1];
  await js(`(async()=>{await import('/js/prefs.js');localStorage.setItem('ash.sidebar-width','260');document.querySelector('.app').style.setProperty('--sidebar-w','260px');await (await import('/js/projects.js')).loadSidebarProjects();document.dispatchEvent(new CustomEvent('ash:sessions-changed'))})()`);
  await wait(`document.querySelectorAll('.project-toggle').length===41`);
  const result = await js(`(()=>{const list=document.querySelector('#projects');const headings=[...list.querySelectorAll('.project-toggle')];return {first:headings.filter(el=>el.getBoundingClientRect().bottom<=list.getBoundingClientRect().bottom).length,expanded:headings.filter(el=>el.getAttribute('aria-expanded')==='true').length};})()`);
  assert(result.first>=10,JSON.stringify(result));assert.equal(result.expanded,1,'only the previously expanded fixture project should be open');
  await js(`window.projectList=document.querySelector('#projects');projectList.scrollTop=projectList.scrollHeight;window.previousTop=projectList.scrollTop;document.querySelector('#sidebar-search-toggle').click()`);
  await wait(`document.activeElement?.id==='sidebar-find-input'`);
  const findKey = key => js(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{bubbles:true,cancelable:true,key:${JSON.stringify(key)}}))`);
  await findKey('Escape');
  assert.equal(await js(`document.querySelector('#sidebar-find').hidden && projectList.scrollTop===previousTop && document.activeElement.id==='sidebar-search-toggle'`),true);
  const search = () => js(`(()=>{document.querySelector('#sidebar-search-toggle').click();const field=document.querySelector('#sidebar-find-input');field.value='发布检查';field.dispatchEvent(new Event('input',{bubbles:true}));})()`);
  await search();
  await wait(`document.querySelectorAll('#sidebar-find [role=option]').length===2`);
  const options=await js(`Array.from(document.querySelectorAll('#sidebar-find [role=option]'), el=>el.textContent)`);
  assert(options.some(s=>s.includes('项目 29')) && options.some(s=>s.includes('未归入项目')));
  if (!options[0].includes('项目 29')) await findKey('ArrowDown');
  await findKey('Enter');
  await wait(`location.pathname==='/'+${JSON.stringify(target)}+'/' && document.activeElement.classList.contains('project-chat')`);
  assert(await js(`document.activeElement.getAttribute('aria-current')==='page'`));
  assert(await js(`document.querySelector('[data-project-id="scale-29"]').getAttribute('aria-expanded')==='true'`));
  assert(await js(`(() => {
    const toggle = document.querySelector('[data-project-id="scale-29"]');
    return toggle.getAttribute('aria-current') === 'true' &&
      getComputedStyle(toggle).backgroundColor === 'rgba(0, 0, 0, 0)' &&
      getComputedStyle(document.querySelector('.project-chat.current')).backgroundColor !== 'rgba(0, 0, 0, 0)';
  })()`), 'expanded project is a location cue, not a second selected row');
  await js(`window.focusedBefore=document.activeElement;window.topBefore=focusedBefore.getBoundingClientRect().top;`);
  sessions.find(s=>s.projectId==='scale-10').waitingApproval=true;
  await js(`document.dispatchEvent(new CustomEvent('ash:sessions-changed'))`);
  await wait(`document.querySelector('[data-project-group="scale-10"] .project-heading .project-summary:not([hidden])')!==null`);
  assert(await js(`document.activeElement===focusedBefore && Math.abs(focusedBefore.getBoundingClientRect().top-topBefore)<=2`));
  await js(`document.querySelector('.app').style.setProperty('--sidebar-w','200px');document.activeElement.closest('.project-chat-row').querySelector('.project-more').focus()`);
  // The grid transition can still be at its initial width immediately after focus.
  await wait(`document.querySelector('.sidebar').getBoundingClientRect().width === 200 &&
    !document.querySelector('.app').getAnimations().some(a => a.transitionProperty === 'grid-template-columns' && a.playState === 'running')`);
  const measureNarrow=()=>js(`(() => {
    const title=document.querySelector('[data-project-group="scale-29"] .project-other-list .project-chat:not(.current) .project-chat-name');
    const nested=title.closest('.project-other-list');
    return {sidebar:document.querySelector('.sidebar').getBoundingClientRect().width,
      nested:nested.clientWidth, indent:getComputedStyle(nested).paddingInlineStart,
      row:title.closest('.project-chat-row').clientWidth, title:title.getBoundingClientRect().width};
  })()`);
  // The grid can finish before nested list indents and scrollbar gutters settle.
  // Sample the final row, not a transient title width during the container change.
  await wait(`(() => {
    const row=document.querySelector('[data-project-group="scale-29"] .project-other-list .project-chat:not(.current) .project-chat-name');
    if (!row) return false;
    for(let el=row;el;el=el.parentElement) {
      if(el.getAnimations().some(a=>a instanceof CSSTransition && (a.pending || a.playState==='running')))return false;
    }
    return true;
  })()`);
  await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
  const layout=await measureNarrow();
  assert(layout.sidebar===200 && layout.title>100,`Unexpected narrow sidebar layout: ${JSON.stringify(layout)}`);
  // Exercise a constrained content box independently of OS scrollbar settings.
  await js(`(() => {const list=document.querySelector('#projects');
    list.style.paddingInlineEnd='0px';
    const width=list.clientWidth-parseFloat(getComputedStyle(list).paddingInlineStart);
    list.style.paddingInlineEnd=Math.max(0,width-150)+'px'; })()`);
  await wait(`(() => {const list=document.querySelector('#projects'), css=getComputedStyle(list);
    const delta=list.clientWidth-parseFloat(css.paddingInlineStart)-parseFloat(css.paddingInlineEnd)-150;
    if(Math.abs(delta)<1)return true;
    list.style.paddingInlineEnd=Math.max(0,parseFloat(css.paddingInlineEnd)+delta)+'px';return false;})()`);
  const gutter=await measureNarrow();
  console.log('Narrow sidebar',layout,gutter);
  assert(gutter.sidebar===200 && gutter.title>100,JSON.stringify(gutter));
  await js(`document.querySelector('#projects').style.paddingInlineEnd=''`);
  // The nested row can have less room than the outer query container reports.
  const cap = await win.webContents.insertCSS('#projects [data-project-group="scale-29"] .project-details { max-inline-size: 150px; box-sizing: border-box; }');
  try {
    const narrow = await measureNarrow();
    assert(narrow.nested<=150 && narrow.title>100,JSON.stringify(narrow));
  } finally { await win.webContents.removeInsertedCSS(cap); }
  await js(`document.activeElement.click()`);
  assert(await js(`!!document.activeElement.closest('.project-menu:popover-open')`));
  await findKey('Escape');
  assert(await js(`!document.querySelector('.project-menu:popover-open') && document.activeElement.classList.contains('project-more')`));
  win.setContentSize(390,850);
  await wait(`innerWidth<=700 && document.querySelector('.app').classList.contains('sidebar-collapsed')`);
  await js(`document.querySelector('#sidebar-toggle').click()`);
  for (const control of ['session-close','session-archive-btn']) {
    const target = `document.querySelector('#sessions li[data-session-id] .${control}')`;
    await js(`${target}.closest('li').querySelector('.session-more').click()`);
    await wait(`!document.querySelector('.app').classList.contains('sidebar-collapsed') && ${target}.getClientRects().length>0`);
    await js(`${target}.focus();${target}.click()`);
    assert(await js(`document.activeElement===${target}`));
    await wait(`${target}.hasAttribute('data-confirm')`);
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
    win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
    await wait(`!${target}.hasAttribute('data-confirm') || document.querySelector('.app').classList.contains('sidebar-collapsed')`);
    assert(await js(`document.activeElement===${target} && !document.querySelector('.app').classList.contains('sidebar-collapsed')`),'Escape should cancel only the pending row action, not close the drawer');
    win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
    win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
    await wait(`document.activeElement===${target}.closest('li').querySelector('.session-more') && !document.querySelector('.session-menu:popover-open')`);
  }
  win.webContents.sendInputEvent({type:'keyDown',keyCode:'Escape'});
  win.webContents.sendInputEvent({type:'keyUp',keyCode:'Escape'});
  await wait(`document.querySelector('.app').classList.contains('sidebar-collapsed')`);
  await js(`document.querySelector('#sidebar-toggle').click()`);
  await search();
  await wait(`document.activeElement?.id==='sidebar-find-input'`);
  await findKey('Escape');
  assert(await js(`document.querySelector('#sidebar-find').hidden && !document.querySelector('.app').classList.contains('sidebar-collapsed')`));
  await search();
  await wait(`document.querySelectorAll('#sidebar-find [role=option]').length===2`);
  await js(`Array.from(document.querySelectorAll('#sidebar-find [role=option]')).find(o=>o.textContent.includes('未归入项目')).click()`);
  await wait(`location.pathname==='/abc999/' && document.querySelector('.app').classList.contains('sidebar-collapsed')`);
  await js(`document.querySelector('#sidebar-toggle').click()`);
  await search();
  await wait(`document.querySelectorAll('#sidebar-find [role=option]').length===2`);
  await js(`Array.from(document.querySelectorAll('#sidebar-find [role=option]')).find(o=>o.textContent.includes('项目 29')).click()`);
  await wait(`location.pathname==='/'+${JSON.stringify(target)}+'/' && document.querySelector('.app').classList.contains('sidebar-collapsed')`);
  await js(`document.querySelector('#sidebar-toggle').click()`);
  assert(await js(`document.querySelector('[data-project-id="scale-29"]').getAttribute('aria-expanded')==='true' && document.querySelector('.project-chat.current')?.pathname===location.pathname`));
  console.log('PASS 40-project / 432-conversation directory, same-name navigation, Escape and scroll restoration, live focus, 200px and narrow layouts', JSON.stringify(result));

  beginPhase('pinned conversations and workflow layouts');
  win.setContentSize(1180,850);
  await wait(`innerWidth>700`);
  assert(await js(`document.querySelector('[data-project-group="scale-29"] .project-other-toggle').getAttribute('aria-expanded')==='true'`), 'search must expand a folded match');
  assert(await js(`!localStorage.getItem('ash.project-others-expanded')`), 'search must not change the saved disclosure');
  const large = projects.find(p=>p.id==='scale-0'), [coordinator, approver, done, runner] = large.sessionIds;
  const pinnedChat = sessions.find(s=>s.instanceId===coordinator);
  pinnedChat.isProcessing=true;
  await js(`document.dispatchEvent(new CustomEvent('ash:sessions-changed'));document.querySelector('[data-project-id="scale-0"]').click()`);
  const group = `document.querySelector('[data-project-group="scale-0"]')`;
  const disclosure = `${group}.querySelector('.project-other-toggle')`;
  const metrics = `${group}.querySelector('.project-other-status')`;
  const summary = `${group}.querySelector('.project-summary')`;
  const visibleRows = `Array.from(${group}.querySelectorAll('.project-chat')).filter(n=>n.getClientRects().length).length`;
  await wait(`${summary}.title==='1 项执行中' && ${group}.querySelector('.project-chat-dot.running')`);
  assert(await js(`${metrics}.hidden && !${metrics}.textContent && ${disclosure}.title==='暂无待处理活动'`), 'a running pin is not activity in other conversations');
  pinnedChat.queuedCount=3;
  Object.assign(sessions.find(s=>s.instanceId===approver),{waitingApproval:true,isProcessing:true});
  Object.assign(sessions.find(s=>s.instanceId===done),{hasUnread:true});
  Object.assign(sessions.find(s=>s.instanceId===runner),{isProcessing:true,queuedCount:2});
  await js(`document.dispatchEvent(new CustomEvent('ash:sessions-changed'))`);
  await wait(`${summary}.title.includes('2 项执行中')`);
  assert.equal(await js(`${summary}.title`),'1 项待处理 · 2 项执行中 · 2 个对话有排队 · 1 项新结果');
  assert.equal(await js(`${disclosure}.getAttribute('aria-label')`),'其他对话 · 119 · 1 项待处理 · 1 项执行中 · 1 个对话有排队 · 1 项新结果');
  assert.equal(await js(`${disclosure}.getAttribute('aria-expanded')`),'false');
  assert.equal(await js(`${metrics}.hidden`),false);
  assert.equal(await js(`${group}.querySelector('.project-other-count').textContent`),'119');
  assert.equal(await js(visibleRows),1);
  assert.deepEqual(await js(`Array.from(${metrics}.querySelectorAll('.project-other-metric:not([hidden])'), n=>n.textContent)`),['1 项待处理','1 项执行中','1 个对话有排队','1 项新结果']);
  assert(await js(`(() => {const button=${disclosure}, bounds=button.getBoundingClientRect();return bounds.width>120 && [...button.querySelectorAll('span:not([hidden])')].every(n=>n.getBoundingClientRect().right<=bounds.right+1);})()`), 'status must fit at the 200px sidebar width');
  await js(`${disclosure}.scrollIntoView({block:'center'});${disclosure}.focus()`);
  const debug = win.webContents.debugger;
  debug.attach('1.3');
  try {
    const press = async (key, code, n) => {
      await debug.sendCommand('Input.dispatchKeyEvent',{type:'keyDown',key,code,windowsVirtualKeyCode:n,text:key==='Enter'?'\r':key});
      await debug.sendCommand('Input.dispatchKeyEvent',{type:'keyUp',key,code,windowsVirtualKeyCode:n});
    };
    await press('Enter','Enter',13);
    assert.equal(await js(visibleRows),120);
    assert.equal(await js(`${metrics}.hidden`),true,'expanded list does not repeat the visual status summary');
    assert.equal(await js(`localStorage.getItem('ash.project-others-expanded')`),'["scale-0"]');
    await js(`${group}.querySelector('.project-other-list .project-chat').focus()`);
    assert(await js(`document.activeElement.pathname==='/${approver}/'`));
    large.sessionIds.splice(1,1);
    await js(`import('/js/projects.js').then(m=>m.loadSidebarProjects()).then(()=>true)`);
    assert.equal(await js(visibleRows),119);
    assert(await js(`document.activeElement===${disclosure}`),'a removed member must leave keyboard focus on its disclosure');
    large.sessionIds.splice(1,0,approver);
    await js(`import('/js/projects.js').then(m=>m.loadSidebarProjects()).then(()=>true)`);
    assert.equal(await js(visibleRows),120);
    await press(' ','Space',32);
    assert.equal(await js(visibleRows),1);
    assert(await js(`document.activeElement===${disclosure}`));
  } finally { debug.detach(); }
  if (process.env.ASHUB_PROJECT_PREVIEW) {
    const clip = await js(`(async () => {
      ${disclosure}.blur(); ${group}.scrollIntoView({block:'center'});
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const {left,top,right,bottom}=${group}.getBoundingClientRect();
      return {x:Math.floor(left-8),y:Math.floor(top-8),width:Math.ceil(right-left+16),height:Math.ceil(bottom-top+16)};
    })()`);
    fs.writeFileSync(process.env.ASHUB_PROJECT_PREVIEW,(await win.webContents.capturePage(clip)).toPNG());
  }
  if (process.env.ASHUB_PROJECT_SIDEBAR_PREVIEW_DIR) {
    await js(`(async () => {
      const { switchTo } = await import('/js/session-manager.js');
      await switchTo(${JSON.stringify(coordinator)});
      document.activeElement?.blur();
    })()`);
    await wait(`${group}.querySelector('.project-chat.current')`);
  }
  const setSidebarWidth = async width => {
    await js(`document.querySelector('.app').style.setProperty('--sidebar-w', '${width}px')`);
    // --sidebar-w is the target, not the current width while the app grid animates.
    await wait(`Math.abs(document.querySelector('.sidebar').getBoundingClientRect().width - ${width}) < 0.05`);
  };
  const checkNarrowLayout = async (theme, withWorkflow) => {
    await js(`document.documentElement.dataset.theme = ${JSON.stringify(theme)}; document.fonts.ready.then(() => true)`);
    await setSidebarWidth(145);
    for (const gutter of [null, 11, 17]) {
      // Exercise a classic scrollbar even if the test host uses overlay scrollbars.
      const css = gutter === null ? null : await win.webContents.insertCSS(
        `#projects { scrollbar-width: auto; scrollbar-color: auto; overflow-y: scroll; }
         #projects::-webkit-scrollbar { width: ${gutter}px; }`);
      try {
        const {first, layout} = await js(`(async () => {
          const measure = () => {
            const list = document.querySelector('#projects'), group = ${group};
            const header = group.querySelector('.project-labels'), title = group.querySelector('.project-name');
            const controls = group.querySelector('.project-heading .project-more'), progress = header.querySelector('.project-workflow-icon:not([hidden])');
            const row = group.querySelector('.project-chat'), rowControls = row.closest('.project-chat-row').querySelector('.project-more');
            const count = group.querySelector('.project-count'), bounds = n => n.getBoundingClientRect();
            return { client: list.clientWidth, scroll: list.scrollWidth, gutter: list.offsetWidth - list.clientWidth,
              title: title.clientWidth, row: row.querySelector('.project-chat-name').clientWidth,
              countFits: count.textContent === '120' && count.clientWidth > 0 && count.scrollWidth <= count.clientWidth + 1,
              progress: !!progress && bounds(progress).width >= 12 && bounds(progress).height >= 12 && bounds(progress).right <= bounds(header).right,
              headingGap: bounds(controls).left - bounds(header).right,
              rowGap: bounds(rowControls).left - bounds(row).right, headingControl: bounds(controls).width, rowControl: bounds(rowControls).width,
              border: getComputedStyle(group.querySelector('.project-details')).borderInlineStartWidth };
          };
          const first = measure();
          // Measure a painted layout, not the first synchronous reflow after resizing or changing scrollbars.
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          return {first, layout:measure()};
        })()`);
        if (gutter !== null) assert.equal(layout.gutter, gutter, 'fixture must reserve a real scrollbar gutter');
        assert(layout.scroll <= layout.client + 1 && layout.title >= 46 && layout.row >= 48 && layout.countFits &&
          layout.headingGap > 0 && layout.rowGap > 0 && layout.headingControl >= 24 && layout.rowControl >= 24 &&
          layout.progress === withWorkflow && layout.border === '1px',
          `145px sidebar, ${theme}, ${gutter ?? 'native'}px scrollbar, workflow=${withWorkflow}: ${JSON.stringify({first,layout})}`);
      } finally {
        if (css !== null) await win.webContents.removeInsertedCSS(css);
      }
    }
  };
  const checkSidebar = async withWorkflow => {
   for (const theme of ['light', 'dark']) {
    await checkNarrowLayout(theme, withWorkflow);
    if (process.env.ASHUB_PROJECT_SIDEBAR_PREVIEW_DIR) {
      await setSidebarWidth(256);
      const bounds = await js(`(async () => {
        document.querySelector('#projects').scrollTop = 0;
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        await Promise.allSettled(document.querySelector('.sidebar').getAnimations({subtree:true})
          .filter(animation => Number.isFinite(animation.effect?.getComputedTiming().endTime)).map(animation => animation.finished));
        const {left, top, right, bottom} = document.querySelector('.sidebar').getBoundingClientRect();
        return {x: Math.ceil(left), y: Math.ceil(top), width: Math.floor(right-left), height: Math.min(520, Math.floor(bottom-top))};
      })()`);
      fs.writeFileSync(path.join(process.env.ASHUB_PROJECT_SIDEBAR_PREVIEW_DIR, `project-sidebar-${theme}${withWorkflow?'-active':''}.png`), (await win.webContents.capturePage(bounds)).toPNG());
    }
   }
  };
  await checkSidebar(false);
  workflowFeature = {id:'fixture-progress',name:'Fixture progress',scope:'application',state:'active',enabled:true,
    pluginId:'fixture',projectResources:[{id:'fixture-progress',placement:'project-progress'}]};
  large.activities = [{sessionId:coordinator,pluginId:'fixture',state:'running',label:'review · 第 3 轮 · 已验收 1/2 步',progress:{resourceId:'fixture-progress',running:1,confirmation:0}}];
  // Fixture writes bypass the host. Invalidate reads taken before each change,
  // or loadSidebarProjects() can join an older in-flight foreground poll.
  const reload = () => js(`import('/js/projects.js').then(async m => {
    document.dispatchEvent(new CustomEvent('ash:host-state-changed',{detail:{domains:['projects']}}));
    await m.loadSidebarProjects(); return true;
  })`);
  await js(`import('/js/extensions/feature-state.js').then(m=>m.refreshFeaturesForNavigation())`);
  await reload();
  await js(`${group}.querySelector('.project-heading .project-more').click()`);
  assert(await js(`!!document.querySelector('dialog[open] .project-section-head .project-add-conversation')`));
  assert.equal(await js(`!!${group}.querySelector('.project-group-actions,.project-sidebar-progress,.project-workflows,.project-usage,.project-history,.project-graph')`),false);
  const entry = `document.querySelector('dialog[open] .project-dialog-head .project-workflow-icon')`;
  const rename = `document.querySelector('dialog[open] .project-editor input')`;
  const updateCatalog = () => js(`import('/js/extensions/feature-state.js').then(m=>m.refreshFeaturesForNavigation())`);
  await js(`${rename}.value='unsaved draft'; ${rename}.focus()`);
  const liveFeature=workflowFeature; workflowFeature=null; await updateCatalog();
  assert(await js(`!${entry}?.getClientRects().length`),'retired workflow entry is not actionable');
  workflowFeature=liveFeature; await updateCatalog();
  assert(await js(`!!${entry}?.getClientRects().length && ${rename}.value==='unsaved draft' && document.activeElement===${rename}`),'catalog recovery preserves editor focus and unsaved draft');
  await js(`document.querySelector('dialog').close()`);
  await wait(`!document.querySelector('dialog')`);
  const flow = `${group}.querySelector('.project-workflow-icon')`;
  assert(await js(`${flow}.matches('.running') && ${flow}.title.includes('第 3 轮') && ${flow}.closest('button').getAttribute('aria-label').includes('1/2')`));
  await checkSidebar(true);
  await js(`${flow}.click()`);
  const quick = 'dialog.project-flow-dialog[open]';
  await wait(`document.querySelector('${quick} [data-resource-action="clear-work"]')`);
  assert(await js(`${group}.querySelector('.project-toggle').getAttribute('aria-expanded')==='true' && ${flow}.matches('button')`));
  await js(`document.querySelector('${quick} [data-resource-action="clear-work"]').click()`);
  await wait(`document.querySelector('${quick} .extension-resource-confirm')`);
  await js(`document.querySelector('${quick} .extension-resource-confirm .p-btn').click()`);
  await wait(`document.querySelector('${quick} [data-resource-action="clear-work"]')`);
  await js(`document.querySelector('${quick}').close()`); await wait(`!document.querySelector('dialog')`);
  large.activities[0].state='paused'; large.activities[0].progress.running=0;
  await reload();
  assert(await js(`${flow}.matches('.paused:not([hidden])')`), 'pause must be visible on refresh');
  // Under reduced motion even inherited colors can transition for 0.01ms
  // on successive frames. Only let these tiny transitions settle.
  if (await js(`matchMedia('(prefers-reduced-motion: reduce)').matches`)) {
    await wait(`!${flow}.getAnimations({subtree:true}).some(a => a instanceof CSSTransition && a.effect.getTiming().duration <= 0.01)`);
  }
  assert(await js(`${flow}.matches('.paused:not([hidden])') && !${flow}.getAnimations({subtree:true}).length`));
  large.activities=[{id:'a'.repeat(64),sessionId:coordinator,state:'error',label:'BZ-P16-20 · 接续异常，已暂停'},
    {id:'build',sessionId:coordinator,state:'running',label:'正在构建'}]; await reload();
  assert.equal(await js(`${group}.querySelector('.project-activity').textContent`),'正在构建');
  large.activities.pop(); await reload();
  assert(await js(`${group}.querySelector('.project-activity').hidden && !${group}.textContent.includes('接续异常')`));
  // Exercise the actual host projection: a normal activity can have the same
  // shape as an old workflow card, even while another plugin owns the board.
  const {PluginActivities}=require('../dist/services/plugin-activities.js');
  const hints=new PluginActivities(()=>true,()=>{}), build=new AbortController();
  const hint={id:'b'.repeat(64),projectId:large.id,sessionId:coordinator,state:'running',label:'build · 编译'};
  hints.bind('compiler',build.signal).replace([hint]);
  large.activities.push(...hints.list(large.id));await reload();
  assert.equal(await js(`${group}.querySelector('.project-activity').textContent`),hint.label);
  build.abort();large.activities=hints.list(large.id);await reload();
  assert(await js(`${group}.querySelector('.project-activity').hidden`));
  assert(await js(`${flow}.hidden && !${flow}.title && !${flow}.closest('button').getAttribute('aria-label').includes('review')`));
  console.log('PASS pinned project folds 119 conversations, keyboard disclosure and 12 narrow layouts with/without an active workflow');
  await js(`${disclosure}.focus()`);
  assert(await js(`document.activeElement===${disclosure}`));
  projects.splice(projects.indexOf(large),1); await reload();
  assert.equal(await js(`document.activeElement.dataset.projectId`),'scale-1','removing a focused project moves focus to its next heading');
  await js(`document.getElementById('sidebar-search-toggle').focus()`);
  projects.splice(0,projects.length-1); await reload();
  assert.equal(await js(`document.activeElement.id`),'sidebar-search-toggle','background removal must not steal focus');
  await js(`document.querySelector('.project-toggle').focus()`);
  assert(await js(`document.activeElement.matches('.project-toggle')`));
  projects.length=0; await reload();
  assert.equal(await js(`document.activeElement.id`),'project-create','removing the last focused project leaves a keyboard target');
  console.log('PASS removing a focused project moves focus to its next heading or create, without stealing outside focus');
 }finally{win?.destroy();server?.closeAllConnections();await new Promise(r=>server?server.close(r):r());clearTimeout(watchdog);fs.rmSync(tmp,{recursive:true,force:true});}
}).then(()=>app.exit(0),e=>{console.error(e);app.exit(1);});
