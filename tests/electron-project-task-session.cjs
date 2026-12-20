// Real renderer and loopback Hub; mocked Antigravity bridge, no login or CLI.
const { app, BrowserWindow } = require('electron');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { env, Bridge, root, path } = require('./harness.cjs');
const fixture = env({ globals: { console, setTimeout, clearTimeout, setInterval, clearInterval } });
fixture.clock(Date.now());
app.setPath('userData', path.join(fixture.dir, 'project-task-profile'));
app.on('window-all-closed', () => {});
const watchdog = setTimeout(() => { console.error('Project task UI watchdog'); app.exit(1); }, 35000);

app.whenReady().then(async () => {
  const coordinators = new Map(), direct = [];
  let win;
  const fs=require('node:fs'),data=path.join(fixture.dir,'hub-sessions'),worker='aeae12';
  const project={id:'old-project',name:'Fixture project',cwd:fixture.dir,sessionIds:[worker]};
  fs.mkdirSync(data,{recursive:true});
  fs.writeFileSync(path.join(data,`${worker}.meta.json`),JSON.stringify({kind:'antigravity',id:worker,title:'Historical review',cwd:fixture.dir,startedAt:1,projectWorker:true}));
  fs.writeFileSync(path.join(data,`${worker}.replay.jsonl`),`id: 1\ndata: ${JSON.stringify({meta:{name:'agent:response-segment',source:worker,ts:1},payload:{text:'Fixture task history'}})}\n\n`);
  fs.writeFileSync(path.join(data,'projects.json'),JSON.stringify([project]));
  const registry = await fixture.load('src/integrations.ts').createDesktopIntegrations(()=>assert.fail('No Google network'));
  const makeFakeAcp = opts => {
    const bridge=Object.assign(new Bridge(opts),{backendId:'acp',readOnlyContext:true});
    bridge.submit=async query=>{direct.push([opts.sessionId,query]);return Bridge.prototype.submit.call(bridge,query);};
    return bridge;
  };
  const hub = fixture.hub().startHub({
    host:'127.0.0.1', port:0, webRoot:path.join(root, 'web'),
    desktopIntegrations:{...registry,get backends(){return registry.backends.map(b=>({...b,makeBridge:makeFakeAcp}));}},
    makeBridge:opts=>{coordinators.set(opts.sessionId,opts.conversationAccess);return Object.assign(new Bridge(opts),{backendId:'ash'});},
  });
  try {
    await once(hub.server,'listening');
    const base=`http://127.0.0.1:${hub.server.address().port}`;
    const toggle = enabled => api('/api/plugins',{id:'builtin:integration:google-antigravity',enabled},'PUT');
    async function api(route,body,method=body?'POST':'GET') {
      const res=await fetch(base+route,{method,headers:{'Content-Type':'application/json'},body:body&&JSON.stringify(body)});
      const raw=await res.text();assert(res.ok,`${route}: ${res.status} ${raw}`);return JSON.parse(raw);
    }
    const {instanceId:owner}=await api('/sessions',{cwd:fixture.dir});
    await api('/api/projects',{action:'members',id:project.id,add:[owner]});
    const {instanceId:standalone}=await api('/sessions',{cwd:fixture.dir,kind:'antigravity'});
    win=new BrowserWindow({show:false,width:1180,height:850,webPreferences:{contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
    win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},(request,callback)=>callback({cancel:new URL(request.url).origin!==base}));
    win.webContents.on('console-message',event=>{if(event.level==='error')console.error('renderer:',event.message);});
    const js=async script=>{try{return await win.webContents.executeJavaScript(script);}catch(error){console.error('Failed renderer script:',script);throw error;}};
    async function wait(script) {
      for(let i=0;i<180;i++){if(await js(script))return;await new Promise(resolve=>setTimeout(resolve,25));}
      throw Error('UI timeout: '+script);
    }
    const active=id=>`window.__ash?.activeSessionId.peek()===${JSON.stringify(id)} && window.__ash?.sessions.get(${JSON.stringify(id)})?.state.replaying===false`;
    const turn=code=>js(`(() => {const q=document.getElementById('query');${code}})()`);
    const modelChip=()=>js(`(()=>{const chip=document.querySelector('session-view:not([hidden]) .usage-model-balance');return {label:chip.textContent,disabled:chip.disabled,hidden:chip.hidden}})()`);
    const antigravityChip={label:'Google Antigravity',disabled:true,hidden:false};
    const list=await api('/sessions');
    assert.match(list.find(s=>s.instanceId===worker).backendUnavailable,/read-only history/i);
    await win.loadURL(`${base}/${owner}/`);await wait(active(owner));
    await js(`window.__ash.openTab(${JSON.stringify(worker)})`);
    await wait(active(worker));
    assert.deepEqual(await modelChip(),antigravityChip);
    await js(`(()=>{const real=window.fetch;window.workerWrites=[];window.fetch=(url,opts)=>{if(opts?.method==='POST'&&['submit','command','pty-input','cancel'].some(action=>String(url)==='/${worker}/'+action))workerWrites.push(String(url));return real(url,opts);}})()`);
    const first=await js(`(()=>{const v=document.querySelector('session-view:not([hidden])'),q=document.getElementById('query'),b=document.getElementById('send-btn');return {title:v.querySelector('.welcome-title').textContent,description:v.querySelector('.welcome-description').textContent,key:v.querySelector('.welcome-description').getAttribute('data-i18n'),inputDisabled:q.disabled,sendHidden:b.hidden,promptHidden:v.querySelector('.stream-empty-prompt').hidden}})()`);
    await turn(`q.value='Fixture blocked direct text';q.dispatchEvent(new Event('input',{bubbles:true}));q.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));document.querySelector('#form').dispatchEvent(new Event('submit',{bubbles:true,cancelable:true}));document.querySelector('session-view:not([hidden]) .hint-chip').click();`);
    await js('new Promise(resolve=>setTimeout(resolve,60))');
    console.log('Idle UI / attempt evidence', JSON.stringify({first,writes:await js('workerWrites'),workerFlag:list.find(s=>s.instanceId===worker)?.projectWorker??null}));
    assert.equal(list.find(s=>s.instanceId===worker)?.projectWorker,true);
    assert.notEqual(list.find(s=>s.instanceId===standalone)?.projectWorker,true);
    assert.equal(first.key,'project.worker.description');
    assert.deepEqual({inputDisabled:first.inputDisabled,sendHidden:first.sendHidden,promptHidden:first.promptHidden},{inputDisabled:true,sendHidden:true,promptHidden:true});
    assert.deepEqual(await js('workerWrites'),[]);
    assert.equal(await js(`['#send-btn','session-view:not([hidden]) .stream-empty-prompt','#composer-help .composer-keyboard'].every(selector=>getComputedStyle(document.querySelector(selector)).display==='none')`),true,'Direct-send controls must actually be hidden by layout');
    await js(`import('/js/i18n.js').then(({setLang})=>setLang('zh'))`);
    assert.equal(await js(`document.querySelector('session-view:not([hidden]) .welcome-title').textContent`),'历史评审（只读）');
    assert.match(await js(`document.getElementById('query').placeholder`),/只能查看历史/);
    await js(`import('/js/i18n.js').then(({setLang})=>setLang('en'))`);
    // The synthetic test above assigned to the disabled textarea via JS;
    // clear that synthetic value before testing actual tab draft behavior.
    await turn(`q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));`);

    await js(`window.__ash.openTab(${JSON.stringify(standalone)})`);
    await wait(active(standalone));
    await turn(`q.value='Independent draft to keep';q.dispatchEvent(new Event('input',{bubbles:true}));`);
    assert.equal(await js(`document.querySelector('session-view:not([hidden]) .welcome-description').getAttribute('data-i18n')`),'antigravity.session.hint');
    assert.equal(await js(`document.getElementById('query').disabled || document.getElementById('send-btn').hidden || document.getElementById('send-btn').disabled`),false);
    await wait(`document.querySelector('#project-create').getClientRects().length > 0`);
    const projectToggle=`document.querySelector('[data-project-id="${project.id}"]')`;
    await wait(`${projectToggle}?.querySelector('.project-count')?.textContent==='2'`);
    await js(`if(${projectToggle}.getAttribute('aria-expanded')==='false') ${projectToggle}.click()`);
    const workerLink=`document.querySelector('.project-chat[href="/${worker}/"]')`;
    try {await wait(workerLink);} catch(error) {
      console.error('Project navigation state',await js(`(async()=>({expanded:${projectToggle}?.getAttribute('aria-expanded'),projects:(await import('/js/projects.js')).sidebarProjects.peek(),sessions:(await import('/js/store.js')).allSessions.peek().map(s=>[s.instanceId,s.kind,s.projectWorker]),visible:document.querySelector('#projects')?.innerText,links:[...document.querySelectorAll('.project-chat')].map(a=>a.getAttribute('href'))}))()`));
      throw error;
    }
    await js(`${workerLink}.click()`);
    await wait(active(worker));
    assert.deepEqual(await modelChip(),antigravityChip,'switching back should keep the Antigravity label');
    assert.equal(await js('document.getElementById("query").value'),'');
    await assert.rejects(coordinators.get(owner).send(worker,'Do not start a review'),/unavailable or outside this project/);
    await toggle(false);await toggle(true);
    assert.match((await api('/sessions')).find(s=>s.instanceId===worker).backendUnavailable,/read-only history/i);
    assert.deepEqual(await js('workerWrites'),[]);
    await js(`window.__ash.switchTo(${JSON.stringify(standalone)})`);
    await wait(active(standalone));
    assert.equal(await js('document.getElementById("query").value'),'Independent draft to keep');
    await win.loadURL(`${base}/${worker}/`);
    await wait(active(worker));
    assert.deepEqual(await modelChip(),antigravityChip,'reloading an existing worker should keep the Antigravity label');
    await wait(`document.querySelector('session-view:not([hidden]) .session-stream').textContent.includes('Fixture task history')`);
    assert.equal(await js(`document.getElementById('query').disabled`),true);

    // Drafts belong to the original view, and remain editable and sendable.
    // Repeat the round trip after reload, since in-memory drafts do not persist across reload.
    await js(`window.__ash.switchTo(${JSON.stringify(standalone)})`);
    await wait(active(standalone));
    await turn(`q.value='Independent final draft';q.dispatchEvent(new Event('input',{bubbles:true}));`);
    await js(`window.__ash.switchTo(${JSON.stringify(worker)});window.__ash.switchTo(${JSON.stringify(standalone)})`);
    await wait(active(standalone));
    assert.equal(await js('document.getElementById("query").value'),'Independent final draft');
    await js(`document.getElementById('send-btn').click()`);
    await wait(`document.querySelector('session-view:not([hidden]) .session-stream').textContent.includes('Independent final draft')`);
    for(let i=0;i<100&&!direct.length;i++) await new Promise(resolve=>setTimeout(resolve,20));
    assert.deepEqual(direct,[[standalone,'Independent final draft']]);
    // Disable via the actual settings route; both already-open sessions receive
    // capabilities, reject a fresh submit, and retain the original replay.
    await toggle(false);
    await wait(`!!window.__ash.sessions.get(${JSON.stringify(standalone)}).backendUnavailable && document.querySelector('#query').disabled`);
    const rejected=await fetch(`${base}/${standalone}/submit`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query:'must not send'})});
    assert.equal(rejected.status,503);assert.equal(direct.length,1);
    await js(`window.__ash.switchTo(${JSON.stringify(worker)})`);
    await wait(active(worker));
    await wait(`!!window.__ash.sessions.get(${JSON.stringify(worker)}).backendUnavailable && document.querySelector('session-view:not([hidden]) .session-stream').textContent.includes('Fixture task history') && document.querySelector('#query').disabled`);
    assert.equal(await js(`document.querySelector('#send-btn').hidden`),true);
    assert.deepEqual(await modelChip(),antigravityChip);
    console.log('PASS disabled worker retains read-only rendered history without a direct send control');
    console.log('PASS retired history, no reactivation, independent Antigravity draft and send');
  } finally {win?.destroy();await hub.shutdown();}
}).then(()=>{clearTimeout(watchdog);app.exit(0);},err=>{clearTimeout(watchdog);console.error(err);app.exit(1);});
