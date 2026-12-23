const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict'), {once}=require('node:events');
const {env,Bridge,root,path}=require('./harness.cjs');
const e=env();process.env.AGENT_SH_HOME=e.dir;app.setPath('userData',path.join(e.dir,'browser'));
app.on('window-all-closed',()=>{});
let win,hub;const timer=setTimeout(()=>{console.error('Transcript UI timeout');app.exit(1);},30000);
app.whenReady().then(async()=>{try{
 const h=e.load('src/hub.ts','export const verify={startHub,owners:_replayOwners,rebuildReplay,publishCompaction,sseFrame,routeEvent,flushSegment};').verify;
 hub=h.startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>new Bridge(o)});
 if(!hub.server.listening)await once(hub.server,'listening');const base='http://127.0.0.1:'+hub.server.address().port;
 const {instanceId:id}=await (await fetch(base+'/sessions',{method:'POST',body:JSON.stringify({cwd:e.dir,kind:'agent'})})).json();
 const s=h.owners.get(id);
 const data=Array.from({length:52},(_,i)=>({role:i%2?'assistant':'user',content:`正文 ${i}\n\n`+'原文段落\n\n'.repeat(8)}));
 const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/hZkAAAAASUVORK5CYII=';
 data[48].content=[{type:'image_url',image_url:{url:'data:image/png;base64,'+png}}];
 data[44].content=data[46].content='这两条独立提问内容相同';
 const resultPath='实验报告/2022/净值.csv', encoded=encodeURI(resultPath);
 data[49].content=`### 结果曲线\n\n**累计收益** · [逐日净值 CSV](${encoded}) · ![高清图](${encodeURI('实验报告/曲线.png')}) · [外站](https://example.invalid/info) · ![外部图片](https://example.invalid/image.png)`;
 const preview='正文 51\n\n'+('这是一段长度超过预览下限的完整正文。'.repeat(65))+'\n\n';
 const detailPath='实验报告/2022/净值 Q4 (终稿).csv';
 data[51].content=preview+'正文从下一段接续。'.repeat(125)+
  '**展开后可见的加粗**\n\n历史公式 $x_1^2$，行内代码 `$x_1^2$`。\n\n~~~tex\n$x_1^2$\n~~~\n\n'+
  `<b>HTML 作为文字</b>\n\n[**最终** \`净值 Q4 (终稿).csv\`](<${detailPath}> "CSV 明细") · ![**高清** \`曲线.png\`](${encodeURI('实验报告/曲线.png')} "日终图")`;
 // A genuine tree/replay with known stable IDs, no real model or user data.
 const call={id:'saved-old-tool',type:'function',function:{name:'read_file',arguments:'{"path":"fixture.txt"}'}};
 const output='STORE ONLY '+ 'z'.repeat(54_000) + ' TOOL TAIL';
 const extraTools=[{role:'assistant',tool_calls:[call]}, {role:'tool',tool_call_id:call.id,content:output}];
 const allIds=await s.store.appendMessages([...data.slice(0,3),...extraTools,...data.slice(3)]);
 const ids=[...allIds.slice(0,3),...allIds.slice(5)];
 // No old SSE frames: the first reply must get the full record by journal cursor.
 await h.rebuildReplay(s,data,ids);
 const expectedFrom=i=>Array.from(ids).slice(i);
 win=new BrowserWindow({show:true,width:1280,height:800,webPreferences:{contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 let failFirst=true;
 const implicitResources=[];
 win.webContents.session.webRequest.onBeforeRequest({urls:['http://*/*','https://*/*']},({url},done)=>{
  const request=new URL(url);
  if (request.hostname==='example.invalid' || request.pathname===`/${id}/artifacts`) implicitResources.push(url);
  if (request.origin!==base) return done({cancel:true});
  const cancel=failFirst && request.searchParams.get('detail')?.startsWith(`${ids[51]}.`);
  if(cancel)failFirst=false;
  done({cancel:!!cancel});
 });
 await win.loadURL(base);const js=code=>win.webContents.executeJavaScript(code);
 await js(`window.fixtureCopies=[];Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>fixtureCopies.push(text)}});`);
 const wait=async code=>{for(let i=0;i<160;i++){if(await js(code))return;await new Promise(r=>setTimeout(r,25));}throw Error('Timed out: '+code);};
 await js(`(async()=>{(await import('/js/i18n.js')).setLang('zh');(await import('/js/session-manager.js')).openTab(${JSON.stringify(id)})})()`);
 await wait('document.querySelectorAll(".conversation-history-message").length===24 && document.querySelector(".conversation-history-button")?.textContent==="查看更早消息"');
 assert.equal(await js('document.querySelectorAll(".conversation-history-message.agent-box").length'),12);
 assert.equal(await js('document.querySelectorAll(".conversation-history-role:not([hidden])").length'),0);
 await wait('document.querySelector(".stream-loading").hidden && getComputedStyle(document.querySelector("#page-loader")).visibility === "hidden" && Number(getComputedStyle(document.querySelector(".chat-wrap")).opacity) > .99');
 await js(`document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))`);
 if(process.env.CHAT_UI_SCREENSHOTS){
  await js(`document.querySelector('.session-stream').scrollTop=0; new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));`);
  const screenshot=await win.webContents.capturePage();
  require('node:fs').writeFileSync(path.join(process.env.CHAT_UI_SCREENSHOTS,'desktop.png'),screenshot.toPNG());
 }
 assert((await js('document.querySelector(".session-stream").textContent')).includes('正文 51'));
 const rows=()=>js('[...document.querySelectorAll(".conversation-history-messages > .conversation-history-message")].map(n=>n.dataset.historyId)');
 assert.deepEqual(await rows(),expectedFrom(28));
 const reply=`[data-history-id="${ids[51]}"]`;
 const expand=`${reply} .conversation-history-expand`;
 const withinReply=code=>js(`(()=>{const row=document.querySelector(${JSON.stringify(reply)}),button=row.querySelector('.conversation-history-expand');return (${code});})()`);
 const historyResult = `[data-history-id="${ids[49]}"] .conversation-history-prose`;
 const resultInfo=()=>js(`(()=>{const n=document.querySelector(${JSON.stringify(historyResult)});return {heading:n.querySelector('h3')?.textContent,links:[...n.querySelectorAll('a[href]')].map(a=>[a.textContent,new URL(a.href).pathname,new URL(a.href).searchParams.get('path')]),inert:!n.querySelector('img,iframe'),encoded:n.textContent.includes('%E')};})()`);
 const expectedResult={heading:'结果曲线',links:[['逐日净值 CSV',`/${id}/artifacts`,resultPath],['高清图',`/${id}/artifacts`,'实验报告/曲线.png']],inert:true,encoded:false};
 assert.deepEqual(await resultInfo(),expectedResult,'replayed assistant prose must retain headings and readable session-bound file links');
 const shortCopy=`[data-history-id="${ids[49]}"] .reply-copy-btn`;
 await js(`document.querySelector('${historyResult}').scrollIntoView({block:'end'})`);
 await wait(`document.querySelector('${shortCopy}')`);
 assert.deepEqual(await js(`(()=>{const btn=document.querySelector(${JSON.stringify(shortCopy)});return [btn.title,btn.getAttribute('aria-label')];})()`),
  ['复制整条回复','复制整条回复'],'complete saved reply identifies whole-reply copy by tooltip and accessible name');
 await js(`document.querySelector(${JSON.stringify(shortCopy)}).click()`);
 assert.deepEqual(await js('fixtureCopies'),[data[49].content],'copy uses the original Markdown, not rendered HTML or time');
 const actions = `[data-history-id="${ids[49]}"] .reply-actions`;
 assert.equal(await js(`document.querySelector('${actions}').querySelectorAll('button').length`),3);
 assert.equal(await js(`(()=>{const q=document.getElementById('query');q.value='草稿';document.querySelector('${actions} .reply-quote-btn').click();return q.value})()`),'草稿\n\n'+data[49].content.split('\n').map(s=>'> '+s).join('\n')+'\n\n');
 const usersVisible = `(()=>{const rows=[...document.querySelectorAll('session-view:not([hidden]) .agent-box:not(.pending) .q-text')];return rows.filter(n=>n.textContent.trim()&&n.getBoundingClientRect().height>0&&n.checkVisibility({opacityProperty:true,visibilityProperty:true})).length})()`;
 const originalUsers = await js(usersVisible);
 assert(originalUsers>0,'history must show user messages');
 await js(`document.querySelector('${actions} .reply-share-btn').click()`);
 await wait(`document.querySelector('.reply-preview img')?.naturalWidth===1080`);
 assert(await js(`document.querySelector('.reply-preview a').href.startsWith('blob:')`));
 const position=await js(`(()=>{const r=document.querySelector('.reply-preview').getBoundingClientRect();return [r.x+r.width/2-innerWidth/2,r.y+r.height/2-innerHeight/2,r.top]})()`);
 assert(Math.abs(position[0])<1 && Math.abs(position[1])<1 && position[2]>=32,`preview offset and top: ${position}`);
 await js(`document.querySelector('.reply-preview header button').click()`);
 await wait(`!document.querySelector('.reply-preview')`);
 assert.equal(await js(usersVisible),originalUsers,'sharing must preserve user messages');
 // Hidden BrowserWindows otherwise suppress native focusout on blur().
 win.webContents.debugger.attach();
 await win.webContents.debugger.sendCommand('Emulation.setFocusEmulationEnabled',{enabled:true});
 const lifecycle=await js(`(async()=>{
   const {ConversationHistory}=await import('/js/conversation-history.js');
   const host=document.createElement('div');host.className='live-wrap session-stream';
   host.style.cssText='position:fixed;inset:0 auto auto 0;width:360px;height:250px;overflow:auto;z-index:99999';document.body.append(host);
   const h=new ConversationHistory({id:'test',streamEl:host},{});host.append(h.root);
   const settle=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(r))));
   try {
     h.addMessages([{id:'deadbeef',role:'assistant',text:'Start of answer. '+ 'long reply text '.repeat(320)}]);
     const bar=host.querySelector('.conversation-history-copy'); await settle();
     const lazy=!bar.querySelector('.reply-actions');
     const text=host.querySelector('.agent-reply p').firstChild;
     getSelection().setBaseAndExtent(text,0,text,5);await settle();
     const excerpt=bar.querySelector('.reply-excerpt-btn')?.style.visibility==='visible';getSelection().removeAllRanges();
     host.scrollTop=host.scrollHeight;await settle();
     const btn=bar.querySelector('.reply-copy-btn');btn.focus();host.scrollTop=0;await settle();
     const retained=document.activeElement===btn&&btn.isConnected;
     btn.blur();await settle();const released=!btn.isConnected;
     host.scrollTop=host.scrollHeight;await settle();
     return {lazy,excerpt,retained,released,buttons:bar.querySelectorAll('.reply-actions button').length};
   }finally{h.dispose();host.remove();}
 })()`);
 win.webContents.debugger.detach();
 assert.deepEqual(lifecycle,{lazy:true,excerpt:true,retained:true,released:true,buttons:3});
 assert(await js(`(async()=>{
   const body=document.createElement('article'),img=new Image(),c=document.createElement('canvas');
   body.className='agent-reply';img.setAttribute('role','button');body.append(img);
   const g=c.getContext('2d');g.fillStyle='#ff00ff';g.fillRect(0,0,c.width,c.height);
   img.src=c.toDataURL();await img.decode();
   const [png]=await window.renderReplyPages(body);
   const bitmap=await createImageBitmap(png);g.clearRect(0,0,c.width,c.height);g.drawImage(bitmap,0,0,300,150);bitmap.close();
   const pixels=g.getImageData(0,0,300,150).data;
   return pixels.some((r,i)=>i%4===0&&r===255&&pixels[i+1]===0&&pixels[i+2]===255);
 })()`),'clickable reply image must appear in the exported pixels');
 assert.equal(await withinReply("row.querySelectorAll('.reply-copy-btn').length"),0,'partial prose must not expose whole-reply copy');
 const opened=await js(`(()=>{let captured;const old=globalThis.AsHubFilePreview;try{globalThis.AsHubFilePreview={open:x=>{captured=x.url}};document.querySelector(${JSON.stringify(historyResult+' a')}).click();return captured?new URL(captured).searchParams.get('path'):null}finally{globalThis.AsHubFilePreview=old}})()`);
 assert.equal(opened,resultPath,'activating a saved result uses the ordinary file preview');
 assert.match(await withinReply("row.querySelector('.conversation-history-prose').textContent"), /完整正文。\s*$/);
 assert.equal(await withinReply('button.textContent'),'展开此回复');
 assert(await withinReply("document.getElementById(button.getAttribute('aria-controls'))===row.querySelector('.conversation-history-prose')"));
 // Assert the layout size; the real pointer assertion below checks actual hit-testing.
 const buttonSize=await withinReply(`({height:button.offsetHeight,border:getComputedStyle(button).borderTopWidth})`);
 assert(buttonSize.height>=32 && buttonSize.border==='0px',JSON.stringify(buttonSize));
 const clickExpand=async()=>{
  const {x,y,hit}=await js(`(()=>{const b=document.querySelector(${JSON.stringify(expand)});b.scrollIntoView({block:'center'});const r=b.getBoundingClientRect();const x=Math.round(r.x+r.width/2),y=Math.round(r.y+r.height/2);return {x,y,hit:document.elementFromPoint(x,y)===b};})()`);
  assert(hit,'the visible disclosure can be hit with a real mouse event');
  for(const type of ['mouseDown','mouseUp']) win.webContents.sendInputEvent({type,x,y,button:'left',clickCount:1});
 };
 await wait('getComputedStyle(document.querySelector("#page-loader")).visibility==="hidden" && Number(getComputedStyle(document.querySelector(".chat-wrap")).opacity)>.99');
 if(process.env.CHAT_UI_SCREENSHOTS){
  await withinReply("(button.scrollIntoView({block:'center'}),new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))");
  require('node:fs').writeFileSync(path.join(process.env.CHAT_UI_SCREENSHOTS,'expand-desktop.png'),(await win.webContents.capturePage()).toPNG());
 }
 await clickExpand();
 await wait(`document.querySelector(${JSON.stringify(reply+' .conversation-history-detail [role="status"]')}).textContent==='未能展开这条消息，请重试。'`);
 assert.equal(await withinReply("button.getAttribute('aria-disabled')"),null);
 assert.equal(await withinReply("row.querySelectorAll('.reply-copy-btn').length"),0,'a failed expansion cannot present a copy control');
 await withinReply('(button.focus({preventScroll:true}), button.click())');
 await wait(`document.querySelector(${JSON.stringify(reply+' strong')})?.textContent==='展开后可见的加粗'`);
 const markup = await withinReply(`({math:row.querySelectorAll('.katex').length,
   literal:[...row.querySelectorAll('code')].slice(0,2).map(code=>code.textContent.trim()),
   raw:row.querySelector('.conversation-history-prose').textContent.includes('<b>HTML 作为文字</b>') && !row.querySelector('b'),
   links:[...row.querySelectorAll('a[href]')].map(a=>[a.querySelector('strong')?.textContent,a.querySelector('code')?.textContent,a.title,new URL(a.href).searchParams.get('path')])})`);
 assert.deepEqual(markup,{math:1,literal:['$x_1^2$','$x_1^2$'],raw:true,
   links:[['最终','净值 Q4 (终稿).csv','CSV 明细',detailPath],['高清','曲线.png','日终图','实验报告/曲线.png']]},
   'expanded history renders prose math and formatted file references, not code or raw HTML');
 assert.equal(await withinReply("getComputedStyle(button).display"),'none');
 assert(await withinReply('document.activeElement === row'),'the completed disclosure moves focus to its reply');
 await withinReply("row.querySelector('.conversation-history-copy').scrollIntoView({block:'center'})");
 await wait(`document.querySelector('[data-history-id="${ids[51]}"] .reply-copy-btn')`);
 assert.equal(await withinReply("row.querySelectorAll('.reply-copy-btn').length"),1,'the complete reply adds exactly one copy control');
 await withinReply("row.querySelector('.reply-copy-btn').click()");
 assert.deepEqual(await js('fixtureCopies'),[data[49].content,data[51].content],'expanded copy includes every original Markdown chunk');
 assert.deepEqual(await rows(),expectedFrom(28),'expanding text does not load more messages');
 const imageRow=`[data-history-id="${ids[48]}"]`;
 await js(`{const button=document.querySelector('${imageRow} [data-i18n="history.image"]');button.focus({preventScroll:true});button.click();}`);
 await wait(`document.querySelector('${imageRow} img')?.naturalWidth===1`);
 assert(await js(`document.activeElement === document.querySelector('${imageRow}')`),'the loaded image returns focus to its message');
 const extra=[{role:'user',content:'重连间隔内的提问'},{role:'assistant',content:'重连间隔内的答复'}];
 const newer=await s.store.appendMessages(extra); data.push(...extra); ids.push(...newer);
 const reconnect=()=>js(`import('/js/session-manager.js').then(m=>m.forceReconnect())`);
 await reconnect();
 await wait(`!!document.querySelector('[data-history-id="${newer[1]}"]')`);
 assert.deepEqual(await rows(),expectedFrom(30),'an unexpanded reconnect still mounts only the latest 24');
 await js(`(()=>{const el=document.querySelector('.session-stream'); const node=el.querySelectorAll('.agent-box')[2]; el.scrollTop+=node.getBoundingClientRect().top-el.getBoundingClientRect().top-20;window.beforeNode=node;window.rel=()=>beforeNode.getBoundingClientRect().top-el.getBoundingClientRect().top;})()`);
 const pageButton='document.querySelector(".conversation-history-controls button")';
 const loadEarlier=async()=>{
  win.focus();win.webContents.focus();
  await js(`(${pageButton}).focus({preventScroll:true})`);
  for(const type of ['keyDown','char','keyUp'])win.webContents.sendInputEvent({type,keyCode:type==='char'?'\r':'Enter'});
 };
 await loadEarlier();
 await wait('document.querySelectorAll(".conversation-history-message").length===40');
 assert(await js(`document.activeElement===${pageButton}`),'a nonfinal page keeps the focused button');
 assert.equal(await js(`${pageButton}.getAttribute('aria-disabled')`),null);
 assert(Math.abs(await js('rel()')-20)<3,'prepend preserves the reading position');
 assert((await js('document.querySelector(".conversation-history-messages").textContent')).includes('正文 31'));
 const before=await js('document.querySelector(".session-stream").scrollTop');
 await s.store.appendCompaction(ids[50],4400);
 await h.publishCompaction(s,s.store.buildMessages());
 await wait('Boolean(document.querySelector(".compaction-marker"))');
 assert(await js('beforeNode.isConnected'),'compaction does not replace the transcript DOM');
 assert.equal(await js('document.querySelector(".session-stream").scrollTop'),before);
 assert.equal(await js('document.querySelectorAll(".conversation-history-message").length'),40);
 const next=await s.store.appendMessages([{role:'user',content:'保留旧页之后的新消息'}]); ids.push(...next);
 await reconnect();
 await wait(`!!document.querySelector('[data-history-id="${next[0]}"]')`);
 assert.deepEqual(await rows(),expectedFrom(14),'refresh appends new original rows without discarding pages');
 assert(await js('beforeNode.isConnected'),'same-branch reconnect preserves already visible paragraphs');
 for(const width of [390,320]){
  win.setContentSize(width,800);await wait('innerWidth==='+width);
  await js("document.querySelector('.app').classList.add('sidebar-collapsed');document.documentElement.dataset.theme='dark'");
  await wait('document.querySelector(".session-stream").clientWidth>'+Math.floor(width*.6));
  const layout=await js(`(()=>{const h=document.querySelector('.conversation-history');const b=h.querySelector('button');return [h.clientWidth,h.scrollWidth,b.clientWidth,b.scrollWidth,...['.session-stream','.chat-wrap','.app'].map(s=>{const e=document.querySelector(s);return [e?.clientWidth, getComputedStyle(e).gridTemplateColumns,getComputedStyle(e).paddingInline]})];})()`);
  assert(layout[0]>60 && layout[1]<=layout[0]+1 && layout[3]<=layout[2]+1,JSON.stringify({width,layout}));
 }
 await loadEarlier();
 await wait(`${pageButton}.hidden`);
 assert.deepEqual(await rows(),expectedFrom(0));
 assert.equal(await js('document.activeElement.dataset.historyId'),ids[0],'when paging ends, focus moves to the oldest row');
 const saved=`[data-history-id="${ids[3]}"] .history-activity`;
 assert(await js(`document.querySelector(${JSON.stringify(saved)}).open===false`));
 assert(!(await js('document.querySelector(".session-stream").textContent')).includes('STORE ONLY'));
 await js(`document.querySelector(${JSON.stringify(saved+' summary')}).click()`);
 await wait(`document.querySelector(${JSON.stringify(saved+' .history-activity-list')})?.textContent.includes('STORE ONLY')`);
 const more=saved+' .history-activity-field .history-activity-more';
 for(let i=0;i<8;i++) {
   if(await js(`document.querySelector(${JSON.stringify(more)}).hidden`))break;
   await js(`document.querySelector(${JSON.stringify(more)}).click()`);
   await wait(`!document.querySelector(${JSON.stringify(more)}).hasAttribute('aria-disabled')`);
 }
 assert.equal(await js(`document.querySelectorAll(${JSON.stringify(saved+' pre')})[1].textContent`),output);
 if(process.env.CHAT_UI_SCREENSHOTS){
   await js(`new Promise(resolve=>requestAnimationFrame(()=>{
     document.querySelector(${JSON.stringify(saved+' summary')}).scrollIntoView({block:'start'});
     requestAnimationFrame(resolve);
   }))`);
   require('node:fs').writeFileSync(path.join(process.env.CHAT_UI_SCREENSHOTS,'activity-desktop.png'),(await win.webContents.capturePage()).toPNG());
 }
 // The durable transcript already displays the consumed message. Retained
 // queue frames must not revive its controls, even beside the same text queued
 // under a different ID. A reconnect must not consume the composer's draft.
 const body='相同正文的两条消息', consumed='queue-consumed', live='queue-live';
 const [entryId]=await s.store.appendMessages([{role:'user',content:body}]);
 const frame=(name,p)=>h.sseFrame({source:id,name,ts:Date.now()},p);
 s.queuedItems=new Map([[live,{id:live,query:body,delivery:'queue',revision:0}]]);
 s.replay.push(frame('agent:queued',{query:body,queueId:consumed,delivery:'steer'}),
   frame('agent:query',{query:body,entryId,queueId:consumed,steering:true}),frame('agent:processing-done',{}),
   frame('agent:queued',{query:body,queueId:live,delivery:'queue'}));
 await js(`document.getElementById('query').value='保持此草稿';`);
 await reconnect();
 await wait(`!!document.querySelector('[data-history-id="${entryId}"]') && document.querySelector('session-view:not([hidden])')._replayWireDone && !document.querySelector('session-view:not([hidden])').state.replaying`);
 const queued=await js(`[...document.querySelectorAll('.agent-box.pending')].map(box=>box.dataset.queueId)`);
 assert.deepEqual(queued,[live],'bounded replay keeps the live queue entry, not the already-consumed one');
 assert.equal(await js(`document.getElementById('query').value`),'保持此草稿');
 const partial='尚未写入历史的 **中止片段**';
 const emit=(name,payload={})=>h.routeEvent(s,{name,payload}); let stops=0;
 s.bridge.isProcessing=()=>s.isProcessing; s.isProcessing=true;
 s.bridge.cancel=()=>{stops++;emit('agent:cancelled');emit('agent:processing-done');};
 await js(`{const q=document.querySelector('#query');q.value='';q.dispatchEvent(new Event('input',{bubbles:true}));}`);
 emit('agent:query',{query:'中止样本'});emit('agent:processing-start');emit('agent:response-chunk',{blocks:[{type:'text',text:partial}]});
 await wait(`!!document.querySelector('#send-btn.busy:not(:disabled)') && !!document.querySelector('.agent-reply.streaming strong')`);
 await js(`document.querySelector('#send-btn').click()`);
 await wait(`!!document.querySelector('.agent-reply.cancelled .cancelled-stamp')`);
 assert.equal(stops,1,'the real stop control reaches the owning bridge once');
 assert.equal(await js(`document.querySelector('.agent-reply.cancelled strong')?.textContent`),'中止片段');
 assert.deepEqual(await resultInfo(),expectedResult,'stopping a live turn preserves earlier result links');
 await reconnect();
 await wait(`!![...document.querySelectorAll('.agent-reply strong')].find(n=>n.textContent==='中止片段') && !document.querySelector('session-view:not([hidden])').state.replaying`);
 assert.equal(await js(`document.querySelector('.agent-reply.cancelled strong')?.textContent`),'中止片段','a replay fragment keeps the interrupted partial reply and its stop label');
 assert.deepEqual(await resultInfo(),expectedResult,'stopping a later turn does not downgrade an older reply');
 if(process.env.CHAT_UI_SCREENSHOTS){
   win.setContentSize(1050,780);await wait('innerWidth===1050');
   const rect=await js(`(async()=>{const n=document.querySelector(${JSON.stringify(historyResult)});n.scrollIntoView({block:'center'});await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));const b=n.getBoundingClientRect();return {x:Math.floor(b.left),y:Math.floor(b.top),width:Math.ceil(b.width),height:Math.ceil(b.height)};})()`);
   require('node:fs').writeFileSync(path.join(process.env.CHAT_UI_SCREENSHOTS,'stopped-history-links.png'),(await win.webContents.capturePage(rect)).toPNG());
 }
 assert.deepEqual(implicitResources,[],'loading, expanding and reconnecting historical markup never requests its images or result files');

 // Exercise the real stop and rewind controls in an independent temporary tab.
 const post=async (url,body)=>{
  const result=await fetch(base+url,{method:'POST',body:JSON.stringify(body)});
  assert.equal(result.status,200);return result.json();
 };
 const {instanceId:undoId}=await post('/sessions',{cwd:e.dir,kind:'agent'});
 const undo=h.owners.get(undoId), bridge=undo.bridge;
 bridge.messages=[{role:'user',content:'已完成的提问'},{role:'assistant',content:'已保存的 **完整答复**'}];
 await undo.capture.flush();
 let liveTurn, busy=false;
 bridge.submit=query=>{bridge.messages.push({role:'user',content:query});busy=true;liveTurn=Promise.withResolvers();return liveTurn.promise;};
 bridge.isProcessing=()=>busy;
 const sendReply=text=>h.routeEvent(undo,{name:'agent:response-chunk',payload:{blocks:[{type:'text',text}]}});
 bridge.cancel=()=>{busy=false;h.routeEvent(undo,{name:'agent:cancelled',payload:{}});liveTurn.resolve({stopReason:'cancelled'});};
 await js(`import('/js/session-manager.js').then(m=>{m.setSessionKind(${JSON.stringify(undoId)},'agent');m.openTab(${JSON.stringify(undoId)});})`);
 const view=`session-view[session-id="${undoId}"]:not([hidden])`;
 const visibleView=`document.querySelector(${JSON.stringify(view)})`;
 const within=selector=>`document.querySelector(${JSON.stringify(view+' '+selector)})`;
 await wait(`${within('.history-assistant strong')}?.textContent==='完整答复'`);
 await post(`/${undoId}/submit`,{query:'早先断流的提问'});
 sendReply('仍可阅读的 **断流正文**'); busy=false; liveTurn.reject(Error('fixture disconnected after text'));
 const interruptedProse='.agent-reply:not(.conversation-history-prose):not(.cancelled) strong';
 await wait(`${within('.err-card')} && ${within(interruptedProse)}?.textContent==='断流正文'`);
 await undo.contextLock;
 const keep=undo.store.getActiveLeaf();
 await post(`/${undoId}/submit`,{query:'仅撤回这一轮'});
 sendReply('不应保留的 **本轮片段**');
 await wait(`!!document.querySelector('#send-btn.busy:not(:disabled)')`);
 await js(`document.querySelector('#send-btn').click()`);
 const lastPrompt=`[...document.querySelectorAll(${JSON.stringify(view+' .agent-box[data-entry-id]')})].at(-1)`;
 await wait(`${lastPrompt}?._queryText==='仅撤回这一轮' && !!document.querySelector('#send-btn:not(.busy)')`);
 assert.equal(undo.store.getEntry(undo.store.getActiveLeaf())?.message?.content,'仅撤回这一轮');
 await js(`${lastPrompt}.querySelector('[data-action="rewind"]').click()`);
 const rewound=`document.querySelector('#query').value==='仅撤回这一轮' && !${visibleView}.state.replaying &&
   ${within('.history-assistant strong')}?.textContent==='完整答复' && ${within(interruptedProse)}?.textContent==='断流正文' &&
   !${visibleView}.streamEl.textContent.includes('本轮片段') && ${lastPrompt}?._queryText!=='仅撤回这一轮'`;
 await wait(rewound);
 assert.equal(undo.store.getActiveLeaf(),keep);
 const oldReplay=await js(`${visibleView}._replayInsertToken`);
 await reconnect();
 await wait(`${visibleView}._replayInsertToken>${oldReplay} && ${visibleView}._replayWireDone && (${rewound})`);
 if (process.env.CHAT_UI_SCREENSHOTS) {
   await js('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
   require('node:fs').writeFileSync(path.join(process.env.CHAT_UI_SCREENSHOTS,'rewind-history.png'),(await win.webContents.capturePage()).toPNG());
 }
 // Recall updates the button without pretending to be a user input event.
 await js(`(async()=>{
   const {queryHistory,setBusy}=await import('/js/state.js'),input=document.querySelector('#query');
   queryHistory.push('复核 @reports 目录');input.value='';input.dispatchEvent(new Event('input',{bubbles:true}));
   input.focus();window.recallInputs=0;input.addEventListener('input',()=>window.recallInputs++);
   setBusy(${visibleView},true);
 })()`);
 const press=keyCode=>{for(const type of ['keyDown','keyUp'])win.webContents.sendInputEvent({type,keyCode});};
 press('Up');await wait(`document.querySelector('#query').value==='复核 @reports 目录'`);
 assert(await js(`(()=>{const q=document.querySelector('#query'),b=document.querySelector('#send-btn');return document.activeElement===q&&q.selectionStart===q.value.length&&q.selectionEnd===q.value.length&&!b.disabled&&!b.classList.contains('busy')&&recallInputs===0;})()`),'busy recalled draft must present Send, not Stop');
 press('Down');await wait(`document.querySelector('#query').value===''`);
 assert(await js(`document.querySelector('#send-btn').classList.contains('busy')&&recallInputs===0`),'returning to an empty draft restores Stop without an input event');
 // Defer the composer HTTP result. The archive search owns the keyboard once
 // opened, regardless of whether the original message succeeds or is restored.
 await js(`(async()=>{
   (await import('/js/state.js')).setBusy(${visibleView},false);
   const original=window.fetch;
   window.submitReceipts=[];
   window.fetch=(url,...args)=>url===${JSON.stringify(`/${undoId}/submit`)}
     ?new Promise(resolve=>submitReceipts.push({body:JSON.parse(args[0].body),resolve}))
     :original(url,...args);
 })()`);
 for(const status of [200,503]) {
   const ordinal=status===200?1:2;
   await js(`{const q=document.querySelector('#query');q.value='复核等待回执';q.dispatchEvent(new Event('input',{bubbles:true}));q.focus();}`);
   press('Enter');await wait(`submitReceipts.length===${ordinal}`);
   await js(`document.querySelector('#archive-toggle').click()`);
   await wait(`!document.querySelector('#archive-panel').hidden`);
   await js(`{const search=document.querySelector('#archive-filter');search.focus();search.value='季度';search.setSelectionRange(2,2);}`);
   await js(`submitReceipts[${ordinal-1}].resolve(new Response('Fixture result',{status:${status}}))`);
   await wait(`!${visibleView}.state.isSubmitting`);
   assert.equal(await js('document.activeElement.id'),'archive-filter','the response must not steal archive-search focus');
   win.webContents.insertText('预算');await wait(`document.querySelector('#archive-filter').value==='季度预算'`);press('Enter');
   assert.equal(await js('submitReceipts.length'),ordinal,'Enter in archive search must not send another message');
   assert.equal(await js(`document.querySelector('#query').value`),status===200?'':'复核等待回执');
   await js(`document.querySelector('#archive-close').click()`);
   await wait(`document.querySelector('#archive-panel').hidden`);
 }
 // Same prose and provider call IDs in different turns must not join a different reply.
 const {instanceId:orderId}=await post('/sessions',{cwd:e.dir,kind:'agent'});
 const orderSession=h.owners.get(orderId), orderView=`document.querySelector('session-view[session-id="${orderId}"]')`;
 await js(`import('/js/session-manager.js').then(m=>{m.setSessionKind('${orderId}','agent');m.openTab('${orderId}')})`);
 await wait(`${orderView}?._replayWireDone && !${orderView}.state.replaying`);
 const fire=(name,payload={})=>h.routeEvent(orderSession,{name,payload});
 const answers=[];
 for(const n of [117,3]) {
   const calls=Array.from({length:n},(_,i)=>({id:'local-'+i,type:'function',function:{name:i===n-1?'review':i===n-2?'edit_file':'read_file',arguments:'{}'}}));
   const stored=await orderSession.store.appendMessages([{role:'user',content:'相同提问'}, {role:'assistant',tool_calls:calls},
     ...calls.map(call=>({role:'tool',tool_call_id:call.id,content:'原始结果 '+n+' '+call.id})),{role:'assistant',content:'相同回复'}]);
   answers.push(stored.at(-1));
   fire('agent:query',{query:'相同提问',entryId:stored[0]});fire('agent:processing-start');
   for(const status of ['pending','in_progress']) fire('agent:todo',{todos:[{title:`任务${n}`,status}]});
   await wait(`${orderView}.streamEl.querySelector('.todo-block:not(.settled) .is-active')?.textContent==='任务${n}'`);
   assert.deepEqual(await js(`[...${orderView}.streamEl.querySelectorAll('.agent-box,.todo-block')].map(el=>el.matches('.agent-box')?'user':el.querySelector('.todo-text').textContent+':'+getComputedStyle(el).position)`),n===117?['user','任务117:sticky']:['user','任务117:relative','user','任务3:sticky']);
   for (const [i,call] of calls.entries()) {
     const name=call.function.name;
     fire('agent:tool-started',{name,kind:'execute',toolCallId:call.id,rawInput:{}});
     const body=name==='edit_file'?{kind:'diff',filePath:`change-${n}.txt`,diff:'-old\n+new'}:{kind:'lines',lines:[`detail-${n}-${i}`]};
     fire('agent:tool-completed',{name,kind:'execute',toolCallId:call.id,exitCode:i===0?1:0,rawOutput:`原始结果 ${n} ${call.id}\n`,resultDisplay:{body}});
   }
   fire('agent:response-chunk',{blocks:[{type:'text',text:'相同回复'}]});
   fire('agent:response-done',{response:'相同回复'});h.flushSegment(orderSession);fire('agent:processing-done');
 }
 await wait(`${orderView}.streamEl.querySelectorAll('.agent-reply .reply-copy-btn').length===2`);
 const topOrder=`[...${orderView}.streamEl.querySelectorAll('.execution-activity-head,.history-activity-title,.agent-reply')].map(n=>n.matches('.agent-reply')?'reply':'activity')`;
 const expectedOrder=['activity','reply','activity','reply'];
 assert.deepEqual(await js(topOrder),expectedOrder,'live order');
 assert.equal(await js(usersVisible),2,'both live prompts visible');
 const replayOrder=async()=>{
   const token=await js(`${orderView}._replayInsertToken`);await reconnect();
   await wait(`${orderView}._replayInsertToken>${token} && ${orderView}._replayWireDone && !${orderView}.state.replaying && ${orderView}.streamEl.querySelectorAll('.history-assistant').length===2`);
   assert.deepEqual(await js(topOrder),expectedOrder,'only one activity before each saved reply, none after');
   assert.equal(await js(usersVisible),2,'both replayed prompts visible');
   assert.deepEqual(await js(`[...${orderView}.streamEl.querySelectorAll('.history-user,.todo-block,.history-assistant')].map(n=>n.matches('.todo-block')?n.querySelector('.todo-text').textContent:n.matches('.history-user')?'user':'reply')`),['user','任务117','reply','user','任务3','reply'],'replayed plans belong to their own prompts');
 };
 await replayOrder();
 for (const [j,n] of [117,3].entries()) {
   const row=`${orderView}.streamEl.querySelector('[data-history-id="${answers[j]}"]')`;
   assert(await js(`(()=>{const r=${row},h=r.querySelector('.history-activity-title');return h.textContent.includes('${n}') && h.getBoundingClientRect().bottom<=r.querySelector('.agent-reply').getBoundingClientRect().top})()`));
   await js(`${row}.querySelector('.history-activity-title').click()`);
   await wait(`${row}.textContent.includes('原始结果 ${n} local-${n-1}')`);
   assert(await js(`${row}.querySelector('.diff-path')?.textContent.includes('change-${n}.txt') && ${row}.querySelector('.subagent-result')?.textContent.includes('detail-${n}-${n-1}')`),'rich records stay in their own turn');
   assert.equal(await js(`${row}.querySelectorAll('.tool-row.err').length`),1);
   assert.equal(await js(`${row}.querySelectorAll('.history-activity-list > .history-activity-item').length`),0,'no duplicate calls underneath the rich details');
   const diff=`${row}.querySelector('.diff-path').closest('.activity-call')`;
   await js(`${diff}.querySelector('.history-original-title').click()`);
   assert(await js(`[...${diff}.querySelectorAll('pre')].some(p=>p.getBoundingClientRect().height>0 && p.textContent==='原始结果 ${n} local-${n-2}')`),'the matching original remains readable');
 }
 for (const width of [440,1100]) {
   win.setContentSize(width,780);await wait(`innerWidth===${width}`);
   assert(await js(`[...${orderView}.streamEl.querySelectorAll('.history-assistant')].every(r=>r.clientWidth>0 && r.scrollWidth<=r.clientWidth+1 && r.querySelector('.history-activity').getBoundingClientRect().bottom<=r.querySelector('.agent-reply').getBoundingClientRect().top+1)`),`expanded records fit above replies at ${width}px`);
 }
 await replayOrder();
 assert.equal(await js(`${orderView}.streamEl.querySelectorAll('.diff-path').length`),2,'reconnect does not duplicate loaded details');
 assert.equal(await js(`${orderView}.streamEl.querySelectorAll('.history-original').length`),15,'reused history preserves both loaded pages');
 assert.deepEqual(await js(`(()=>{const v=${orderView};const emit=(name,payload)=>v.receiveFrame({meta:{name},payload});emit('hub:compaction-gap',{query:true});emit('agent:todo',{todos:[{title:'下一轮',status:'in_progress'}]});return [...v.streamEl.querySelectorAll('.todo-text')].map(n=>n.textContent)})()`),['任务117','任务3','下一轮']);
 // Advance the journal but keep the older diagnostic frames. They must not
 // attach to later answers, or merge while waiting for the earlier page.
 const later=await orderSession.store.appendMessages(Array.from({length:24},(_,i)=>({role:i%2?'assistant':'user',content:`later ${i}`})));
 await reconnect();
 await wait(`${orderView}.streamEl.querySelector('[data-history-id="${later.at(-1)}"]') && !${orderView}.state.replaying`);
 assert.deepEqual((await js(topOrder)).slice(0,3),['activity','activity','reply']);
 await js(`${orderView}.streamEl.querySelector('.conversation-history-button').click()`);
 await wait(`!!${orderView}.streamEl.querySelector('[data-history-id="${answers[0]}"] .diff-path')`);
 assert.deepEqual(await js(topOrder),[...expectedOrder,...Array(12).fill('reply')]);
 console.log('PASS saved tool activity before replies: 117 calls, failure, diff, child, reused IDs, repeated reconnect, 440/1100px and older pages');
 console.log('PASS desktop history: bounded transcript, paging/focus, queue, stop and rewind, inert resources, math, code literals, session-owned result links, recall and late submit focus');
 // Seed old, untagged reply frames directly so changes to live capture cannot
 // hide a regression when reopening an existing journal.
 const {instanceId:legacyId}=await post('/sessions',{cwd:e.dir,kind:'agent'});
 const legacy=h.owners.get(legacyId), legacyView=`document.querySelector('session-view[session-id="${legacyId}"]')`;
 const retain=(name,payload={})=>legacy.replay.push(h.sseFrame({source:legacyId,name,ts:Date.now()},payload));
 const prompt='普通旧版提问', answer='普通旧版回复';
 const [u1,a1]=await legacy.store.appendMessages([{role:'user',content:prompt},{role:'assistant',content:answer}]);
 retain('agent:query',{query:prompt,entryId:u1});retain('agent:processing-start');
 retain('agent:response-done',{response:answer});retain('agent:response-segment',{text:answer+'\n'});retain('agent:processing-done');
 const snapshots=[], expected=[[u1,prompt],[a1,answer]];
 const snapshot=async(token,last)=>{
   await wait(`${legacyView}?._replayInsertToken>${token} && ${legacyView}._replayWireDone && !${legacyView}.state.replaying && !!${legacyView}.streamEl.querySelector('[data-history-id="${last}"]')`);
   // Include non-history bubbles too: checking durable IDs alone misses duplicates.
   snapshots.push(await js(`[...${legacyView}.streamEl.querySelectorAll('.q-text,.agent-reply')].map(n=>{
     const body=n.cloneNode(true);body.querySelectorAll('.reply-actions,.cancelled-stamp').forEach(el=>el.remove());
     return [n.closest('[data-history-id]')?.dataset.historyId??null,body.textContent.trim()];
   })`));
 };
 await js(`import('/js/session-manager.js').then(m=>{m.setSessionKind('${legacyId}','agent');m.openTab('${legacyId}')})`);
 await snapshot(-1,a1);
 // The first segment falls outside the diagnostic window. The second is
 // saved too, but the interrupted suffix after the last tool is not.
 const question='跨工具提问', first='已保存第一段', second='已保存第二段', tail='仅在回放中的尾段';
 const batch=Array.from({length:1000},(_,i)=>({...call,id:`batch-${i}`}));
 const finalTool={...call,id:'after-second'};
 const records=calls=>[{role:'assistant',tool_calls:calls},...calls.map(c=>({role:'tool',tool_call_id:c.id,content:'ok'}))];
 const savedIds=await legacy.store.appendMessages([{role:'user',content:question},{role:'assistant',content:first},
   ...records(batch),{role:'assistant',content:second},...records([finalTool])]);
 const a2=savedIds.at(-3);
 const retainTool=c=>{
   const tool={name:c.function.name,kind:'execute',toolCallId:c.id};
   retain('agent:tool-started',{...tool,rawInput:{path:'fixture.txt'}});
   retain('agent:tool-completed',{...tool,exitCode:0,rawOutput:'ok'});
 };
 retain('agent:query',{query:question,entryId:savedIds[0]});retain('agent:processing-start');
 retain('agent:response-segment',{text:first});batch.forEach(retainTool);
 retain('agent:response-segment',{text:second});retainTool(finalTool);
 retain('agent:response-segment',{text:tail});retain('agent:cancelled');retain('agent:processing-done');
 const full=[...expected,[savedIds[0],question],[savedIds[1],first],[a2,second],[null,tail]];
 for(let i=0;i<2;i++){
   const token=await js(`${legacyView}._replayInsertToken`);await reconnect();await snapshot(token,a2);
 }
 assert.deepEqual(await js(`[...document.querySelectorAll('session-view .history-assistant')].filter(n=>['${savedIds[1]}','${a2}'].includes(n.dataset.historyId)).map(n=>getComputedStyle(n.querySelector('.reply-actions')).display!=='none')`),[false,true]);
 assert.deepEqual(snapshots,[expected,full,full],'legacy LF and 1000-tool replay: each message once, in order, including the unsaved tail');
 win.destroy();await hub.shutdown();clearTimeout(timer);app.exit(0);
}catch(error){console.error(error);win?.destroy();try{await hub?.shutdown();}catch{}clearTimeout(timer);app.exit(1);}});
