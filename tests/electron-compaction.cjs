const {app,BrowserWindow}=require('electron');
const assert=require('node:assert/strict'),{once}=require('node:events');
const {env,Bridge,root,path,fs}=require('./harness.cjs');
const e=env(),bridges=[];process.env.AGENT_SH_HOME=e.dir;app.setPath('userData',path.join(e.dir,'browser'));
app.on('window-all-closed',()=>{});
let win,hub;const timer=setTimeout(()=>{console.error('Compaction UI timeout');app.exit(1);},30000);
app.whenReady().then(async()=>{try{
 hub=e.hub().startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:o=>{const b=new Bridge(o);bridges.push(b);return b;}});
 if(!hub.server.listening)await once(hub.server,'listening');const base='http://127.0.0.1:'+hub.server.address().port;
 const {instanceId}=await (await fetch(base+'/sessions',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({cwd:e.dir,kind:'agent'})})).json();
 win=new BrowserWindow({show:true,width:1280,height:800,webPreferences:{contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 await win.loadURL(base);const js=code=>win.webContents.executeJavaScript(code);
 const wait=async code=>{for(let i=0;i<160;i++){if(await js(code))return;await new Promise(r=>setTimeout(r,25));}throw Error('Timed out: '+code);};
 await js(`(async()=>{(await import('/js/i18n.js')).setLang('zh');(await import('/js/session-manager.js')).openTab(${JSON.stringify(instanceId)})})()`);
 await wait(`(async()=>{const s=(await import('/js/session-manager.js')).activeSession.value;return s?.id===${JSON.stringify(instanceId)}&&!s.state.replaying})()`);
 const send=(name,payload)=>bridges[0].emit('event',{name,payload});
 send('agent:query',{query:'继续刚才的讨论'});
 send('hub:compaction-marker',{evictedCount:21,checkpointId:'fixture',beforeTokens:34168,afterTokens:19570,mode:'semantic',elapsedMs:40168,summary:'PRIVATE RAW HISTORY <img src=x onerror=alert(1)>'});
 await wait('document.querySelectorAll(".compaction-marker").length===1');
 await js('document.querySelector(".compaction-marker").open=true;document.querySelector(".cm-summary").focus()');
 send('ui:info',{message:'(compacted: ~34,168 → ~19,570 tokens)'});
 await wait('document.querySelector(".cm-metrics")?.textContent.includes("19.6k")');
 assert.equal(await js('document.querySelectorAll(".compaction-marker").length'),1);
 const second={evictedCount:29,checkpointId:'second',compactedAt:Date.UTC(2026,11,2,10,17),beforeTokens:34168,afterTokens:19570,mode:'fallback',elapsedMs:400};
 send('agent:tool-started',{name:'fixture',toolCallId:'1'});
 send('agent:tool-completed',{name:'fixture',toolCallId:'1'});
 send('hub:compaction-marker',second);
 send('hub:compaction-marker',{...second,evictedCount:99});
 await wait('document.querySelector(".cm-title")?.textContent==="本轮已整理 2 次"');
 assert(await js('document.querySelector(".compaction-marker").open && document.activeElement===document.querySelector(".cm-summary")'));
 assert(!await js('document.querySelector(".compaction-marker").textContent.includes("PRIVATE RAW")'));
 assert.equal(await js('document.querySelectorAll(".cm-details dl").length'),2);
 send('agent:response-chunk',{blocks:[{type:'text',text:'可见正文'}]});
 send('agent:response-done',{});
 // The actual publisher flushes pending response segments before a checkpoint.
 send('agent:tool-started',{name:'fixture',toolCallId:'flush'});
 send('agent:tool-completed',{name:'fixture',toolCallId:'flush'});
 send('hub:compaction-marker',{...second,checkpointId:'third'});
 await wait('document.querySelectorAll(".compaction-marker").length===2');
 send('agent:tool-started',{name:'fixture',toolCallId:'after'});
 send('agent:tool-completed',{name:'fixture',toolCallId:'after'});
 const inline = `document.querySelector('.execution-compaction')?.closest('.execution-activity')`;
 await wait(`${inline}?.querySelectorAll('.tool-row').length===2`);
 assert(await js(`(()=>{const box=${inline};return box.querySelector('.execution-activity-body').hidden && box.querySelector('.execution-compaction').title.includes('19.6k') && box.querySelector('.execution-activity-count').textContent==='2 次调用'})()`));
 await js(`${inline}.querySelector('.execution-activity-head').click()`);
 assert.deepEqual(await js(`[...${inline}.querySelectorAll('.tool-row,.compaction-marker')].map(n=>n.matches('.tool-row')?'tool':'context')`),['tool','context','tool']);
 send('ui:info',{message:'(nothing to compact)'});await wait('[...document.querySelectorAll(".ui-info")].some(n=>n.textContent.includes("nothing to compact"))');
 send('ui:info',{message:'(compacted: ~50,000 → ~10,000 tokens)'});await wait('document.querySelectorAll(".compaction-marker").length===3');
 await wait('getComputedStyle(document.getElementById("page-loader")).visibility==="hidden"&&Number(getComputedStyle(document.querySelector(".chat-wrap")).opacity)>.99');
 const query='请按补充要求继续'; // Neither a steering correction nor a replay needs the original task header.
 const lead='已修复批量任务取消后状态未更新的问题，重新打开对话也能看到正确结果。';
 const report=JSON.stringify({checks:[{criterion:1,outcome:'met',observation:'**已修复**'+lead.slice(3)+'已核对界面与重连记录。'.repeat(30),evidence:'log <img src=x> '+ 'x'.repeat(300)}],roundResult:{outcome:'progress',progressKey:'batch'}});
 send('agent:query',{query});send('agent:processing-start',{});
 for (const [id,label,state] of [[1,'2 parallel: worker, worker','done'],[2,'resume s0062105057033871','done'],[3,'3 parallel: test, task (<img src=x>) '+'x'.repeat(256),'failed']])
   send('ui:info',{message:`Background job #${id} (${label}) ${state}; the agent sees it on your next message.`});
 send('agent:response-chunk',{blocks:[{type:'text',text:report}],delivery:true});
 send('agent:response-chunk',{blocks:[{type:'text',text:'\n'}]});send('agent:response-done',{response:report});send('agent:processing-done',{});
 await wait('document.querySelectorAll(".job-note").length===3 && document.querySelector(".delivery-report")');
 assert.equal(await js('document.querySelector(".delivery-observation").innerText'),lead);
 assert.equal(await js('document.querySelector(".delivery-observation strong")?.textContent'),'已修复');
 assert.equal(await js('document.querySelector(".delivery-original div").textContent'),report);
 assert(await js(`document.querySelector('.job-name').textContent==='2 项并行' && document.querySelectorAll('.job-name')[1].textContent==='续跑子代理' && !document.querySelector('.delivery-report img,.job-note img,.delivery-detail[open]')`));
 await js(`document.querySelector('.job-note[data-status=failed] summary').click();document.querySelector('.delivery-detail summary').click()`);
 assert(await js(`document.querySelector('.job-note[open] .job-label').textContent.includes('<img') && document.querySelector('.delivery-detail[open]').textContent.includes('log <img')`));
 for(const theme of ['light','dark','blue'])for(const width of [1280,390,320]){
  win.setContentSize(width,800);await wait('innerWidth==='+width);
  await js(`document.documentElement.dataset.theme=${JSON.stringify(theme)};document.querySelector('.app').classList.toggle('sidebar-collapsed',${width<600})`);
  await js('document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))))');
  await wait('document.querySelector(".compaction-marker").clientWidth>='+Math.min(width-150,400));
  const bounds=await js('[...document.querySelectorAll(".compaction-marker,.job-note,.job-summary,.delivery-report,.delivery-detail[open]")].map(n=>({name:n.className,scroll:n.scrollWidth,client:n.clientWidth,display:getComputedStyle(n).display}))');
  assert(bounds.every(n=>n.client>0&&n.scroll<=n.client+1),JSON.stringify({theme,width,bounds}));
  if(process.env.ASHUB_UI_SCREENSHOTS){
   fs.mkdirSync(process.env.ASHUB_UI_SCREENSHOTS,{recursive:true});
   for(const [name,selector] of [['compaction','.compaction-marker'],['reports','.job-note']]){
    await js(`document.querySelector('.job-note[data-status=failed]').open=false;document.querySelector('.delivery-detail').open=false;document.querySelector('${selector}').scrollIntoView({block:'start'})`);
    await new Promise(r=>setTimeout(r,250));
    fs.writeFileSync(path.join(process.env.ASHUB_UI_SCREENSHOTS,`${name}-${theme}-${width}.png`),(await win.webContents.capturePage()).toPNG());
   }
   await js(`document.querySelector('.job-note[data-status=failed]').open=true;document.querySelector('.delivery-detail').open=true`);
  }
 }
 timer.refresh(); // Reconnect and branch replay have their own 30s watchdog.
 await win.loadURL(base);await js(`(async()=>{(await import('/js/session-manager.js')).openTab(${JSON.stringify(instanceId)})})()`);
 await wait('document.querySelectorAll(".compaction-marker").length===3');
 assert.equal(await js('document.querySelector(".cm-metrics").textContent'),'累计覆盖 29 条记录 · ~34.2k → ~19.6k');
 await wait('document.querySelectorAll(".delivery-report").length===1');
 assert.equal(await js('document.querySelector(".delivery-original div").textContent'),report);
 assert.equal(await js('document.querySelectorAll(".job-note").length'),3,'in-memory reconnect restores each transient notice once');
 send('agent:query',{query:'[Cross-conversation message / 来自其他对话的消息]\nTask: example'});
 send('agent:processing-start',{});send('agent:response-chunk',{blocks:[{type:'text',text:report}]});send('agent:processing-done',{});
 await wait(`Array.from(document.querySelectorAll('.agent-reply:not(.streaming)')).some(n=>!n.querySelector('.delivery-report') && n.textContent.includes('"checks"'))`);
 assert.equal(await js('document.querySelectorAll(".delivery-report").length'),1,'a query header alone is not a receipt');
 // Exercise real visibility, not just textContent of a CSS-hidden status.
 const entered=Promise.withResolvers(),live=Promise.withResolvers();
 bridges[0].submit=query=>{bridges[0].messages.push({role:'user',content:query});entered.resolve();return live.promise};
 const posted=fetch(base+'/'+instanceId+'/submit',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({query:'核查处理中状态'})});
 await entered.promise;
 const visible=text=>`[...document.querySelectorAll('.execution-activity-label,.thinking-status-label')].some(n=>n.getClientRects().length&&n.innerText===${JSON.stringify(text)})`;
 const status=phase=>send('agent:request-status',{phase});
 send('agent:tool-started',{name:'workflow_python',toolCallId:'wf'});
 send('agent:tool-completed',{name:'workflow_python',toolCallId:'wf',rawOutput:'OK'});
 status('slowTotal');await wait(visible('累计等待已达 10 秒，正在等模型输出'));status('clear');
 send('agent:tool-started',{name:'spawn_agent',toolCallId:'bg',rawInput:{background:true,task:'test'}});
 send('subagent:started',{toolCallId:'bg',subagentId:'child',type:'explore'});
 send('agent:tool-completed',{name:'spawn_agent',toolCallId:'bg'});
 status('summarizing');await wait(visible('正在生成对话摘要'));status('clear');
 send('subagent:done',{subagentId:'child'});
 // This frame exceeds the bounded replay limit, clipping processing-start.
 send('agent:tool-started',{name:'fixture',toolCallId:'big',rawInput:{x:'x'.repeat(60000)}});
 send('agent:tool-completed',{name:'fixture',toolCallId:'big'});
 status('checkingContext');await wait(visible('正在核验上下文和来源'));
 await win.loadURL(base);await js(`import('/js/session-manager.js').then(m=>{m.openTab(${JSON.stringify(instanceId)})})`);
 await wait(visible('正在核验上下文和来源'));
 status('clear');live.resolve({stopReason:'end_turn'});assert((await posted).ok);
 await wait('!'+visible('正在核验上下文和来源'));
 // Rebuild a branch after the old wire sentinel but before its remaining DOM batches.
 await js(`(async()=>{
   const s=(await import('/js/session-manager.js')).activeSession.value;
   const emit=(name,payload={})=>s.receiveFrame({meta:{name},payload});
   s.beginReconnectReplay();
   const checkpoint={checkpointId:'shared',evictedCount:42};
   emit('hub:compaction-marker',checkpoint);
   for(let i=0;i<28;i++) emit('agent:query',{query:'旧分支正文 '+i});
   emit('hub:replay-done',{activity:false});
   if(!s.state.replaying) throw Error('Fixture did not leave an older DOM batch pending');
   emit('hub:branch-switched');
   emit('hub:compaction-marker',checkpoint);
   emit('agent:query',{query:'新分支正文'});
   emit('hub:replay-done',{activity:false});
 })()`);
 await wait('document.querySelector(".stream")?.textContent.includes("新分支正文") || [...document.querySelectorAll(".q-text")].some(n=>n.textContent==="新分支正文")');
 assert.equal(await js('document.querySelectorAll(".compaction-marker").length'), 1);
 assert.equal(await js('[...document.querySelectorAll(".q-text")].some(n=>n.textContent.startsWith("旧分支正文"))'), false);
 timer.refresh(); // Bound shutdown separately from rendering and replay.
 win.destroy();await hub.shutdown();clearTimeout(timer);
 console.log('PASS compaction UI: real HTTP/SSE, receipt merge, unrelated info, replay, details and 320/390/1280 themes');
 app.exit(0);
}catch(error){console.error(error);win?.destroy();try{await hub?.shutdown();}catch{}clearTimeout(timer);app.exit(1);}});
