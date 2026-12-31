// Real renderers and CSS, synthetic messages only; no account or model access.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http'),assert=require('node:assert/strict');
const root=process.env.ASHUB_TEST_ROOT||path.resolve(__dirname,'..');
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'ashub-activity-ui-'));
app.setPath('userData',profile);let win,server;
const benchmark=process.env.ASHUB_ACTIVITY_BENCH==='1';
const watchdog=setTimeout(()=>app.exit(2),benchmark?120000:30000);
const html=fs.readFileSync(path.join(root,'web/index.html'),'utf8');
const styles=[...html.matchAll(/<link\b[^>]*href="([^\"]+\.css)"[^>]*>/g)].map(m=>`<link rel="stylesheet" href="${m[1]}">`).join('');
const fixture=`<!doctype html><meta charset="utf-8">${styles}
<style>body{display:block;overflow:auto;padding:36px 24px}.live-wrap{max-width:900px;margin:auto;height:auto}.session-stream{padding:0;height:auto;overflow:visible}.sample-reply{font-size:16px;line-height:1.8;margin-bottom:22px}*{animation:none!important;transition:none!important}</style>
<script src="/vendor/marked.min.js"></script><script src="/vendor/dompurify.min.js"></script><script src="/js/markdown-compat.js"></script>
<script src="/vendor/katex/katex.min.js"></script><script src="/js/conversation-presentation.js"></script>
<div class="live-wrap"><div class="session-stream"></div></div>
<script type="module">
import * as activity from '/js/stream/activity.js';
import * as thinking from '/js/stream/thinking.js';
import * as groups from '/js/stream/tool-group.js';
import * as replyApi from '/js/stream/reply.js';
import {buildToolRow,finishToolRow,renderDiffBlock,renderSubagentCancellation,renderToolBody} from '/js/stream/renderers.js';
import * as output from '/js/stream/live-output.js';
import {lang} from '/js/i18n.js';
window.fixture={activity,thinking,groups,replyApi,output,buildToolRow,finishToolRow,renderDiffBlock,renderSubagentCancellation,renderToolBody,lang};
</script>`;
app.whenReady().then(async()=>{
 server=http.createServer((req,res)=>{
  if(req.url==='/fixture'){res.setHeader('Content-Type','text/html');res.end(fixture);return;}
  const file=path.join(root,'web',new URL(req.url,'http://localhost').pathname);
  if(!file.startsWith(path.join(root,'web')+path.sep)){res.writeHead(404);res.end();return;}
  fs.readFile(file,(err,data)=>{if(err){res.writeHead(404);res.end();return;}res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript':file.endsWith('.css')?'text/css':'application/octet-stream');res.end(data);});
 });await new Promise(r=>server.listen(0,'127.0.0.1',r));
 win=new BrowserWindow({width:1040,height:760,show:false,webPreferences:{nodeIntegration:false,contextIsolation:true}});
 await win.loadURL(`http://127.0.0.1:${server.address().port}/fixture`);
 const run=s=>win.webContents.executeJavaScript(s);
 for(let i=0;i<50&&!await run('!!window.fixture');i++)await new Promise(r=>setTimeout(r,50));
 if(benchmark){
  // Same synchronous burst before/after: include terminal flush and layout,
  // exclude session setup, IPC, network and the model. No wall-clock CI gate.
  for(const open of [false,true])for(const n of [20,100,500,1000]){
   const result=await run(`(()=>{
    const {activity,groups,buildToolRow,lang}=fixture;lang.value='zh';
    const stream=document.querySelector('.session-stream');stream.replaceChildren();
    const s={streamEl:stream,state:{replaying:false,currentTurn:1},toolGroup:{},scroll:{stickToBottom:true}};
    activity.resetActivity(s);void stream.offsetHeight;
    const query=Element.prototype.querySelectorAll;let scans=0,visited=0;
    Element.prototype.querySelectorAll=function(selector){
     const nodes=query.call(this,selector);
     if(selector==='.tool-row'&&this.classList.contains('execution-activity-body')){scans++;visited+=nodes.length;}
     return nodes;
    };
    try {
     const start=performance.now();
     for(let i=0;i<${n};i++){
      const row=buildToolRow({toolCallId:String(i),name:'read_file',kind:'read',rawInput:{path:'src/'+i+'.ts'}});
      groups.appendToGroup(s,row);groups.bumpToolCount(s);
      if(${open}&&!i)stream.querySelector('.execution-activity-head').click();
      row.classList.add(i===${n}-1?'err':'ok');groups.refreshToolSummaries(row);
     }
     groups.closeToolGroup(s);activity.activityEvent(s,'agent:processing-done');void stream.offsetHeight;
     return {ms:performance.now()-start,scans,visited,count:stream.querySelector('.execution-activity-count').textContent,
      state:stream.querySelector('.execution-activity').dataset.state,errorHidden:stream.querySelector('.tool-row.err').parentNode.hidden};
    } finally {Element.prototype.querySelectorAll=query;activity.disposeActivity(s);}
   })()`);
   assert.equal(result.count,n+' 次调用');assert.equal(result.state,'settled');assert.equal(result.errorHidden,open);
   if(n>20)console.log('activity burst',JSON.stringify({open,n,...result}));
  }
  return;
 }
 const burst=await run(`(async()=>{
  const {activity,groups,buildToolRow,lang}=fixture;lang.value='zh';
  const stream=document.querySelector('.session-stream');stream.replaceChildren();
  const s={streamEl:stream,state:{replaying:false,currentTurn:1},toolGroup:{},scroll:{stickToBottom:false}};
  activity.resetActivity(s);
  const frame=ts=>activity.beginActivityFrame(s,{ts:1700000000000+ts});
  const add=(i,status='ok')=>{
   frame(i);
   const row=buildToolRow({toolCallId:String(i),name:'read_file',kind:'read'});
   groups.appendToGroup(s,row);groups.bumpToolCount(s);
   if(status){row.classList.add(status);groups.refreshToolSummaries(row);}
   return row;
  };
  const first=add(0),box=first.closest('.execution-activity'),body=box.querySelector('.execution-activity-body');
  const count=()=>box.querySelector('.execution-activity-count').textContent;
  const query=body.querySelectorAll;let scans=0;
  body.querySelectorAll=function(selector){if(selector==='.tool-row')scans++;return query.call(this,selector);};
  for(let i=1;i<50;i++)add(i);
  const bounded=scans<15;
  box.querySelector('.execution-activity-head').click();
  const flushed=count()==='50 次调用';
  first.tabIndex=0;first.focus();scans=0;
  for(let i=50;i<60;i++)add(i,'err');
  const deferred=!scans&&box.querySelector('.tool-row.err').parentNode.hidden;
  await new Promise(resolve=>setTimeout(resolve,50));
  const ranked=scans===1&&count()==='60 次调用'&&box.querySelector('.tool-row.err').parentNode.hidden&&
    !box.querySelector('.execution-activity-failures')&&box.querySelectorAll('.tool-row.err').length===10&&
    !first.parentNode.hidden&&document.activeElement===first;
  const pending=add(60,null),more=box.querySelector('.execution-activity-more');more.click();
  const all=count()==='61 次调用'&&!box.querySelector('.activity-call[hidden]');more.click();
  add(61);frame(40);groups.append(s,document.createElement('p'));
  frame(70);pending.classList.add('partial');groups.refreshToolSummaries(pending);
  const time=box.querySelector('time'),sealed=time.dateTime===new Date(1700000000070).toISOString();
  activity.activityEvent(s,'agent:processing-done');activity.activityEvent(s,'agent:processing-start');
  for(let i=71;i<=90;i++)add(i);
  frame(80);activity.activityEvent(s,'agent:error');frame(99);activity.activityEvent(s,'agent:processing-done');
  const failed=stream.querySelectorAll('.execution-activity')[1];
  const terminal=failed.dataset.attention==='true'&&failed.querySelector('time').dateTime===new Date(1700000000090).toISOString();
  activity.disposeActivity(s);
  return {bounded,flushed,deferred,ranked,all,sealed,terminal};
 })()`);
 assert.deepEqual(burst,{bounded:true,flushed:true,deferred:true,ranked:true,all:true,sealed:true,terminal:true});
 console.log('PASS live activity batching, focus, preview, late results and terminal timestamps');
 for(const replaying of [false,true]) {
  const phases=await run(`(()=>{
   const {activity,groups,buildToolRow}=fixture;
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const s={streamEl:stream,state:{replaying:${replaying},currentTurn:1,isProcessing:true},toolGroup:{},scroll:{stickToBottom:false}};
   activity.resetActivity(s);activity.activityEvent(s,'agent:processing-start');
   const work=id=>{const row=buildToolRow({toolCallId:id,name:'read_file',kind:'read'});groups.appendToGroup(s,row);groups.bumpToolCount(s);row.classList.add('ok');groups.refreshToolSummaries(row);groups.closeToolGroup(s);};
   work('before');groups.append(s,document.createElement('p'));
   AsHubConversationPresentation.appendCompaction(s,stream,{checkpointId:'between',evictedCount:52748},'zh',null,node=>groups.append(s,node));
   work('after');groups.append(s,document.createElement('p'));
   activity.activityEvent(s,'agent:query',{steering:true});s.state.currentTurn++;work('last');
   groups.append(s,document.createElement('aside'));activity.activityEvent(s,'agent:error');activity.activityEvent(s,'agent:processing-done');
   const boxes=[...stream.querySelectorAll('.execution-activity')];
   const result={inline:!!boxes[1]?.querySelector('.execution-compaction')&&!!boxes[1]?.querySelector('.execution-activity-body[hidden] .compaction-marker'),attention:boxes.map(b=>b.dataset.attention),labels:boxes.map(b=>b.querySelector('.execution-activity-label').textContent==='回复中断')};
   activity.disposeActivity(s);return result;
  })()`);
  assert.deepEqual(phases,{inline:true,attention:['false','false','true'],labels:[false,false,true]});
 }
 for(const replaying of [false,true]) {
  const order=await run(`(()=>{
   const {activity,thinking,groups,replyApi}=fixture;
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const session={id:'fixture',streamEl:stream,state:{replaying:${replaying},currentTurn:1},thinking:{},toolGroup:{},reply:{text:''},scroll:{stickToBottom:true}};
   activity.resetActivity(session);
   replyApi.appendReplyChunk(session,'**Opening');const original=session.reply.current;
   thinking.appendThinkingChunk(session,'**First summary**\\n\\n**Second summary**');thinking.finalizeThinking(session);
   replyApi.appendReplyChunk(session,' complete**');
   replyApi.fillFinalReply(session,'**Opening complete** Final tail.');replyApi.closeReply(session);
   const first=stream.querySelector('.execution-activity');
   const tool=document.createElement('div');tool.className='tool-row';tool.dataset.toolName='read_file';groups.appendToGroup(session,tool);groups.bumpToolCount(session);
   const previous=tool.closest('.execution-activity');
   const live=[first.dataset.state,previous.dataset.state];
   tool.classList.add('ok');groups.refreshToolSummaries(tool);
   replyApi.appendReplyChunk(session,'After ');
   thinking.appendThinkingChunk(session,'Late summary');thinking.finalizeThinking(session);
   replyApi.appendReplyChunk(session,'tool.');
   thinking.appendThinkingChunk(session,' ');thinking.finalizeThinking(session);
   const folded=previous.querySelector('.execution-activity-body').hidden;
   const grouped=[...stream.querySelectorAll('.execution-activity')].map(box=>box.dataset.state);
   previous.querySelector('.execution-activity-head').click();
   const revealed=previous.querySelector('.thinking-block-head')?.checkVisibility() && previous.textContent.includes('Late summary');
   // The next event can close the reply before the browser paints the summary.
   thinking.appendThinkingChunk(session,'Last fragment');replyApi.closeReply(session,true);thinking.finalizeThinking(session);
   const owner=previous.textContent.includes('Last fragment');
   activity.activityEvent(session,'agent:processing-done');
   const replies=[...stream.querySelectorAll('.agent-reply')];
   return {live,grouped,folded,revealed,owner,order:[...stream.children].map(n=>n.className),sameNode:replies[0]===original,
    firstText:replies[0].querySelector('p').textContent,secondText:replies[1].querySelector('p').textContent,
    paragraphs:first.querySelectorAll('.thinking-block-inner p').length,
    summaries:[...first.querySelectorAll('.thinking-block-inner strong')].map(n=>n.textContent),
    toolsBeforeReply:first.querySelectorAll('.tool-row').length,
    actions:replies.map(r=>[...r.querySelectorAll('.reply-actions button')].map(b=>b.className))};
  })()`);
  assert.deepEqual({live:order.live,grouped:order.grouped,folded:order.folded,revealed:order.revealed,owner:order.owner},
    {live:['settled','running'],grouped:['settled','settled'],folded:true,revealed:true,owner:true});
  assert.deepEqual(order.order,['execution-activity','agent-reply','execution-activity','agent-reply']);
  assert(order.sameNode&&order.paragraphs===2&&order.toolsBeforeReply===0);
  assert.deepEqual(order.actions,[[],['reply-quote-btn','reply-copy-btn','reply-share-btn']]);
  assert.deepEqual(order.summaries,['First summary','Second summary']);
  assert.equal(order.firstText,'Opening complete Final tail.');assert.equal(order.secondText,'After tool.');
 }
 console.log('PASS interleaved thinking order, intact reply/final reconciliation, separated summaries and tool boundaries');
 const closing=await run(`(async()=>{
  const {activity,replyApi}=fixture;
  const stream=document.querySelector('.session-stream');stream.replaceChildren();
  const s={id:'fixture',streamEl:stream,state:{replaying:false,currentTurn:1},toolGroup:{},reply:{text:''},scroll:{stickToBottom:false}};
  activity.resetActivity(s);
  const raf=window.requestAnimationFrame,now=Date.now,frames=[];
  try {
   window.requestAnimationFrame=cb=>frames.push(cb);
   Date.now=()=>1000;
   const {mdToHtml}=await import('/js/utils.js');
   const prefix='**正文** example.\\n\\n'.repeat(200);
   for(const suffix of ['继续正文','段落\\n---','标题\\n\\n|a|b|\\n|-|-|\\n|1|2|','[链接][x]\\n\\n[x]: https://example.com']) {
    replyApi.appendReplyChunk(s,prefix);
    frames.shift()();
    if(!s.reply._paragraphPrefix)throw Error('No stable prefix');
    const node=s.reply.current,first=node.firstElementChild;
    replyApi.appendReplyChunk(s,suffix);s.reply._lastParseTime=0;frames.shift()();
    const ref=document.createElement('div');ref.innerHTML=mdToHtml(prefix+suffix);
    const markup=n=>Array.from(n.children,b=>b.outerHTML).join('');
    if(markup(node)!==markup(ref)||node.firstElementChild!==first)throw Error('Tail mismatch: '+suffix);
    replyApi.closeReply(s);
    if(markup(node)!==markup(ref))throw Error('Close mismatch: '+suffix);
   }
   const fence=String.fromCharCode(96).repeat(3);
   const mixed=prefix+'## 标题\\n\\n|a|b|\\n|-|-|\\n|1|2|\\n\\n'+fence+'js\\nconst x = 1;\\n'+fence+'\\n\\n';
   replyApi.appendReplyChunk(s,mixed);frames.shift()();
   const live=s.reply.current,table=live.querySelector('table'),code=live.querySelector('pre code');
   if(!s.reply._paragraphPrefix||!table||!code||!live.querySelector('h2'))throw Error('Missing mixed prefix');
   for(const tail of ['后续','正文','\\n\\n[x][ref]\\n\\n[ref]: https://example.com']) {
    replyApi.appendReplyChunk(s,tail);s.reply._lastParseTime=0;frames.shift()();
    if(live.querySelector('table')!==table||live.querySelector('pre code')!==code)throw Error('Mixed prefix rebuilt');
   }
   replyApi.closeReply(s);
   if(!live.querySelector('a[href]')||!code.textContent.includes('const x = 1;'))throw Error('Mixed close mismatch');
   replyApi.appendReplyChunk(s,'Formula: ');
   frames.shift()();
   const paragraph=s.reply.current.querySelector('p');
   replyApi.appendReplyChunk(s,'$x^2$');
   replyApi.closeReply(s);
   const json=JSON.stringify({checks:[{criterion:1,outcome:'met',observation:'Verified',evidence:'Test'}]});
   replyApi.appendReplyChunk(s,json,true);
   const delivery=s.reply.current;
   frames.shift()();
   const blank=!delivery.hasChildNodes();
   replyApi.closeReply(s,true);
   return {math:!!paragraph?.isConnected&&!!paragraph.querySelector('.math-tex .katex'),blank,
    report:delivery.querySelector('.delivery-observation')?.textContent,original:delivery.querySelector('.delivery-original div')?.textContent===json};
  } finally {window.requestAnimationFrame=raf;Date.now=now;}
 })()`);
 assert.deepEqual(closing,{math:true,blank:true,report:'Verified\n',original:true});
 console.log('PASS same-paragraph math on immediate close and isolated confirmed delivery');
 const review = await run(`(()=>{
  const {activity,thinking,lang}=fixture;
  const stream=document.querySelector('.session-stream');stream.replaceChildren();
  const session={streamEl:stream,state:{replaying:true},thinking:{},toolGroup:{},scroll:{stickToBottom:true}};
  activity.resetActivity(session);
  thinking.appendThinkingChunk(session,'**Keep this summary**');thinking.finalizeThinking(session);
  const block=stream.querySelector('.thinking-block'),head=block.querySelector('.thinking-block-head');
  head.click();lang.value='zh';document.dispatchEvent(new Event('langchange'));head.click();
  const probe=document.createElement('div');
  AsHubConversationPresentation.renderThinkingContent(probe,
    '[reference](https://example.test/evidence) ![chart](https://example.test/chart.png) <record>KEEP_LITERAL</record>');
  const table=document.createElement('div');
  AsHubConversationPresentation.renderThinkingContent(table,'| A | B |\\n| - | - |\\n| 10 | 20 |');
  const checklist=document.createElement('div');
  AsHubConversationPresentation.renderThinkingContent(checklist,'- [x] **Verified**\\n- [ ] Pending');
  const fallback=document.createElement('div'), originalParser=globalThis.marked;
  try {
    globalThis.marked={...originalParser,parse:()=>{throw Error('formatting unavailable')}};
    AsHubConversationPresentation.renderThinkingContent(fallback,'**Keep raw content**');
  } finally { globalThis.marked=originalParser; }
  return {tasks:[...checklist.querySelectorAll('li')].map(n=>n.textContent.trim()).join('|')==='☑ Verified|☐ Pending'&&!checklist.querySelector('input'),
    fallback:fallback.textContent==='**Keep raw content**'&&!fallback.classList.contains('thinking-formatted'),
    isolated:marked.parse('[normal reply](https://example.test)').includes('<a '),
    preview:!!block.querySelector('.thinking-preview')?.textContent.includes('Keep this summary'),
    source:probe.textContent.includes('https://example.test/evidence')&&probe.textContent.includes('chart.png')&&probe.textContent.includes('<record>KEEP_LITERAL</record>'),
    columns:table.querySelectorAll('td').length===2,
    inert:!probe.querySelector('a,img,record,script')};
 })()`);
 console.log('Review checks',review);
 assert.deepEqual(review,{tasks:true,fallback:true,isolated:true,preview:true,source:true,columns:true,inert:true});
 const live = await run(`(async()=>{
  const {activity,thinking}=fixture, stream=document.querySelector('.session-stream');
  const delay=ms=>new Promise(r=>setTimeout(r,ms));
  const wait=async(predicate)=>{for(let i=0;i<60;i++){if(predicate())return true;await delay(20);}return false;};
  const newSession=(replaying=false)=>{
   stream.replaceChildren();
   const s={streamEl:stream,state:{replaying},thinking:{},toolGroup:{},scroll:{stickToBottom:false}};
   activity.resetActivity(s);return s;
  };
  const parser=globalThis.marked;let parses=0;
  globalThis.marked={...parser,parse:(...args)=>{parses++;return parser.parse(...args);}};
  try {
   const s=newSession();
   thinking.appendThinkingChunk(s,'**Calling F4');
   await wait(()=>stream.querySelector('.thinking-block-inner'));
   const box=stream.querySelector('.execution-activity'),head=box.querySelector('.execution-activity-head');
   const inner=box.querySelector('.thinking-block-inner'),toggle=box.querySelector('.thinking-block-head');
   thinking.appendThinkingChunk(s,' review**');await delay(130);
   const hiddenWork=parses;
   head.click();const first=await wait(()=>inner.querySelector('strong')?.textContent==='Calling F4 review');
   const firstParses=parses;
   const selection=document.getSelection(), range=document.createRange();
   range.selectNodeContents(inner.querySelector('strong'));selection.addRange(range);
   for(let i=0;i<60;i++)thinking.appendThinkingChunk(s,i===0?'\\n\\nBatch ':'.');
   await delay(160);
   const selectionKept=selection.toString()==='Calling F4 review'&&parses===firstParses;
   selection.removeAllRanges();
   const batch=await wait(()=>inner.textContent.includes('Batch '+'.'.repeat(59)));
   const batchedParses=parses-firstParses;
   toggle.click();const beforeClose=parses;
   thinking.appendThinkingChunk(s,'\\n\\n**While folded**');await delay(130);
   const folded=parses===beforeClose&&toggle.getAttribute('aria-expanded')==='false';
   toggle.click();const reopened=inner.lastElementChild?.querySelector('strong')?.textContent==='While folded';
   const settlingRange=document.createRange();settlingRange.selectNodeContents(inner.querySelector('strong'));selection.addRange(settlingRange);
   thinking.appendThinkingChunk(s,'\\n\\n- **Final** tail');thinking.finalizeThinking(s);
   const settledSelection=selection.toString()==='Calling F4 review'&&!inner.querySelector('li strong')&&s.thinking.block===null;
   selection.removeAllRanges();
   const settled=toggle.getAttribute('aria-expanded')==='true'&&await wait(()=>inner.querySelector('li strong'));
   const replay=newSession(true);
   thinking.appendThinkingChunk(replay,'**Arrived during replay**');
   replay.state.replaying=false;thinking.resumeLiveThinking(replay);
   stream.querySelector('.execution-activity-head').click();
   const restored=await wait(()=>stream.querySelector('.thinking-block-inner strong')?.textContent==='Arrived during replay');
   thinking.discardPendingThinking(replay);
   const scrolling=newSession();
   stream.style.cssText='max-height: 140px; overflow: auto';
   const tall=document.createElement('div');tall.style.height='500px';stream.append(tall);
   thinking.appendThinkingChunk(scrolling,'**Follow this**');
   await wait(()=>stream.querySelector('.execution-activity-head'));
   stream.querySelector('.execution-activity-head').click();
   const scrollingText=stream.querySelector('.thinking-block-inner');
   await wait(()=>scrollingText.querySelector('strong'));
   scrolling.scroll.stickToBottom=true;stream.hidden=true;scrolling.hidden=true;
   const more='\\n\\n'+('paragraph\\n\\n'.repeat(30));
   const beforeHide=parses;
   thinking.appendThinkingChunk(scrolling,more);await delay(130);
   const skippedHidden=parses===beforeHide;
   stream.hidden=false;scrolling.hidden=false;stream.scrollTop=stream.scrollHeight;
   const follows=await wait(()=>scrollingText.textContent.includes('paragraph')&&stream.scrollHeight-stream.clientHeight-stream.scrollTop<2);
   scrolling.scroll.stickToBottom=false;stream.scrollTop=10;scrollingText.scrollTop=30;
   thinking.appendThinkingChunk(scrolling,'\\n\\n**Do not jump**');
   const leavesReader=await wait(()=>scrollingText.textContent.includes('Do not jump')&&stream.scrollTop===10&&scrollingText.scrollTop===30);
   const scrollingToggle=stream.querySelector('.thinking-block-head');scrollingToggle.click();
   scrolling.scroll.stickToBottom=true;stream.scrollTop=stream.scrollHeight;
   thinking.appendThinkingChunk(scrolling,'\\n\\n**Follow on reopen**');await delay(130);
   scrollingToggle.click();
   const followsOnReopen=scrollingText.textContent.includes('Follow on reopen')&&stream.scrollHeight-stream.clientHeight-stream.scrollTop<2;
   thinking.discardPendingThinking(scrolling);stream.removeAttribute('style');
   const long=newSession();
   thinking.appendThinkingChunk(long,'**Long block**\\n\\n'+('line\\n'.repeat(7000)));
   await wait(()=>stream.querySelector('.execution-activity-head'));
   stream.querySelector('.execution-activity-head').click();
   const largeText=stream.querySelector('.thinking-block-inner');
   const bounded=await wait(()=>largeText.textContent.startsWith('**Long block**')&&largeText.textContent.endsWith('line\\n'));
   thinking.appendThinkingChunk(long,'tail');
   const appended=await wait(()=>largeText.textContent.endsWith('line\\ntail'));
   thinking.finalizeThinking(long);
   const formattedLarge=largeText.querySelector('strong')?.textContent==='Long block'&&largeText.textContent.includes('tail');
   return {hiddenWork,first,selectionKept,batch,batchedParses,folded,reopened,settled,settledSelection,restored,
    skippedHidden,follows,leavesReader,followsOnReopen,bounded,appended,formattedLarge};
  } finally {globalThis.marked=parser;}
 })()`);
 assert.deepEqual(live,{hiddenWork:0,first:true,selectionKept:true,batch:true,batchedParses:1,folded:true,
  reopened:true,settled:true,settledSelection:true,restored:true,skippedHidden:true,follows:true,leavesReader:true,
  followsOnReopen:true,bounded:true,appended:true,formattedLarge:true});
 console.log('PASS live Markdown: hidden work, split syntax, batching, selection, reopen, settle, replay, scroll, and large-block fallback');
 const timings=await run(`(()=>{
  const {activity,buildToolRow,finishToolRow}=fixture;
  return [false,true].map(replaying=>{
   const s={state:{replaying}};activity.resetActivity(s);
   const stamp=meta=>{activity.beginActivityFrame(s,meta);return activity.activityFrameTime(s)};
   const start={ts:1700000000000},rebuilt={...start,id:'hub:fixture:branch:1'};
   return [[start,start],[start,{ts:start.ts+12}],[start,{}],[{},start],[rebuilt,rebuilt]].map(([a,b])=>{
    const row=buildToolRow({name:'read_file',kind:'read',rawInput:{path:'styles.css'}});
    const at=stamp(a);if(at!=null)row.dataset.startedAt=String(at);
    finishToolRow(row,{},'ended',stamp(b));return row.querySelector('.tool-mark').textContent;
   });
  });
 })()`);
 for(const marks of timings)assert.deepEqual(marks,['<1ms','12ms','','','']);
 const located=await run(`(()=>{
  const {buildToolRow,lang}=fixture;lang.value='zh';
  const row=buildToolRow({name:'locate_read',kind:'execute',rawInput:{path:'docs/<sub>',pattern:'*spec*.md'}});
  return [row.querySelector('.tool-label').textContent,row.querySelector('.tool-detail').textContent,!!row.querySelector('sub')];
 })()`);
 assert.deepEqual(located,['定位并读取','*spec*.md · docs/<sub>',false]);
 console.log('PASS locate_read displays pattern and directory as text');
 const diagnostics=await run(`(()=>{
  const {buildToolRow,finishToolRow,lang}=fixture;lang.value='zh';
  const show=(raw,failed=false,name='workflow_debug')=>{
   const row=buildToolRow({name});row.classList.add(failed?'err':'ok');
   finishToolRow(row,{rawOutput:JSON.stringify(raw),exitCode:failed?1:0},failed?'failed':'ended');
   const mark=row.querySelector('.tool-mark');
   if(row.dataset.diagnostic&&failed&&!mark.title.includes('退出码 1'))throw Error('lost workflow exit code');
   return mark.textContent;
  };
  const clean={runId:'a',state:'clean',lastTest:{passed:true}};
  const recovered={...clean,testEvidence:{observations:[{delta:{nowPassing:1}}]}};
  return [show(clean),show(recovered),show(recovered,true,'bash'),show({state:'compared',comparable:true,delta:{recurringFailure:1}}),
   show({state:'incomparable',comparable:false},true),show({runId:'a',state:'unresolved'},true),show({runId:'a',state:'stale'},true)];
 })()`);
 assert.deepEqual(diagnostics,['','测试已恢复','退出码 1','失败复现','未验证','未解决','未验证']);
 for(const theme of ['light','dark','blue'])for(const width of [390,1040]){
  win.setContentSize(width,760);
  const labels=await run(`(()=>{
   const {activity,thinking,lang}=fixture;lang.value='zh';
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const s={streamEl:stream,state:{isProcessing:true,replaying:false},thinking:{},toolGroup:{},scroll:{stickToBottom:false}};
   activity.resetActivity(s);
   try {
    document.documentElement.dataset.theme='${theme}';
    return ['sending','slowHeaders','waiting','slowTotal','slowReply','generating','retrying','compacting','summarizing','checkingContext'].map(phase=>{
     thinking.updateRequestStatus(s,{phase});
     const label=stream.querySelector('.thinking-status-label');
     if(stream.querySelectorAll('.thinking').length!==1 || !label.offsetWidth || label.scrollWidth>label.clientWidth+1 || label.getBoundingClientRect().right>innerWidth) throw Error('request status layout: '+phase);
     return label.textContent;
    });
   } finally {thinking.hideThinking(s);activity.disposeActivity(s);}
  })()`);
  assert.deepEqual(labels,['正在等待服务器响应','等待服务器响应已达 10 秒','已连接，正在等待模型输出','累计等待已达 10 秒，正在等模型输出',
    '等待模型输出已达 10 秒','模型正在生成','正在重试连接','正在整理对话上下文','正在生成对话摘要','正在核验上下文和来源']);
  const result=await run(`(()=>{
   document.documentElement.dataset.theme='${theme}';
   const {activity,thinking,groups,buildToolRow,lang}=fixture;lang.value='zh';
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const session={streamEl:stream,state:{replaying:true},thinking:{},toolGroup:{},scroll:{stickToBottom:true}};
   activity.resetActivity(session);window.timestampSession=session;
   const reply=document.createElement('div');reply.className='sample-reply';reply.textContent='已完成 40 / 73 张图的核对 正在等待项目成员返回下一批结果';stream.append(reply);
   thinking.appendThinkingChunk(session,'**核对统计口径**\\n\\n确认交易日与原始记录一致 再继续下一批计算');thinking.finalizeThinking(session);
   const thought=stream.querySelector('.thinking-block');
   for(let i=0;i<3;i++){
    const row=buildToolRow({toolCallId:'wait-'+i,name:'conversation_wait',title:'conversation_wait',kind:'execute',rawInput:{targets:[{id:'review-methods'}]}});
    groups.appendToGroup(session,row);groups.bumpToolCount(session);
    if(i<2){row.classList.add('ok');row.dataset.startedAt='0';fixture.finishToolRow(row,{},'ended',2100);groups.refreshToolSummaries(row);}
   }
   const box=stream.querySelector('.execution-activity');box.querySelector('.execution-activity-head').click();
   thought.querySelector('.thinking-block-head').click();
   const job=AsHubConversationPresentation.backgroundJob('Background job #7 ($ set -e; run-tests) failed; the agent sees it on your next message.');
   groups.insertStreamNode(session,job);
   if(!box.querySelector('.execution-activity-body').contains(job)||!job.matches('[data-status="failed"]')||!job.querySelector('summary').textContent.includes('失败')||job.querySelector('summary').textContent.includes('set -e')||box.querySelector('.execution-activity-head').textContent.includes('失败')) throw Error('job summary');
   job.querySelector('summary').click();
   if(!job.open||!job.querySelector('.job-label').textContent.includes('run-tests')) throw Error('missing job detail');
   job.querySelector('summary').click();
   const report={names:[...stream.querySelectorAll('.tool-label')].map(n=>n.textContent.trim()),
    preview:thought.querySelector('.thinking-preview').textContent,formatted:!!thought.querySelector('.thinking-block-inner strong'),
    label:box.querySelector('.execution-activity-label').textContent,count:box.querySelector('.execution-activity-count').textContent,
    overflow:document.documentElement.scrollWidth>innerWidth};
   const probe=document.createElement('div');AsHubConversationPresentation.renderThinkingContent(probe,'**安全文本** <img src="https://example.test/tracker" onerror="alert(1)"><script>alert(1)<\\/script><a href="javascript:alert(1)">link</a>');
   report.safe=!probe.querySelector('img,script,a,input,style')&&!!probe.querySelector('strong');
   return report;
  })()`);
  const tableLayout=await run(`(()=>{
   const target=document.createElement('div');target.className='thinking-block-inner';
   document.querySelector('.execution-activity-body').append(target);
   AsHubConversationPresentation.renderThinkingContent(target,'| Column | Value |\\n| --- | --- |\\n| key | '+ 'long-value'.repeat(25) +' |');
   const cells=target.querySelectorAll('td').length, fits=document.documentElement.scrollWidth<=innerWidth;
   target.remove();return {cells,fits};
  })()`);
  assert.equal(tableLayout.cells,2);assert(tableLayout.fits);
  assert(result.names.length===3&&result.names.every(n=>n==='等待协作结果'),JSON.stringify(result));assert(result.formatted&&result.safe);assert(!result.preview.includes('**'));assert.equal(result.label,'正在等待协作结果');assert.equal(result.count,'3 次调用');assert(!result.overflow);
  await fs.promises.writeFile(`/tmp/ashub-activity-${theme}-${width}.png`,(await win.webContents.capturePage()).toPNG());
  const interaction=await run(`(()=>{
   const {lang}=fixture;
   const group=document.querySelector('.tool-group'),head=group.querySelector('.tool-group-head');
   lang.value='en';document.dispatchEvent(new Event('langchange'));
   const names=[...group.querySelectorAll('.tool-label')].map(n=>n.textContent);
   const thought=document.querySelector('.thinking-block');thought.querySelector('.thinking-block-head').click();
   return {inline:head.hidden&&!group.classList.contains('collapsed'),names,
    thoughtLabel:thought.querySelector('.thinking-label').textContent,
    overflow:document.documentElement.scrollWidth>innerWidth,
    offscreen:[...document.querySelectorAll('.live-wrap *')].filter(el=>el.getBoundingClientRect().right>innerWidth).slice(0,10).map(el=>[el.className,el.getBoundingClientRect().right])};
  })()`);
  assert(interaction.inline&&!interaction.overflow, JSON.stringify(interaction));
  assert(interaction.names.every(n=>n==='Wait for collaborators'));
  assert(!interaction.thoughtLabel.includes('Thinking'));
  const timestamp=await run(`(()=>{
   const {activity}=fixture,session=window.timestampSession;
   activity.beginActivityFrame(session,{ts:Date.UTC(2026,9,30,8,12,34)});
   activity.activityEvent(session,'agent:processing-done');
   const head=session.streamEl.querySelector('.execution-activity-head');head.click();
   const time=head.querySelector('time'),rect=time.getBoundingClientRect();
   return {iso:time.dateTime,visible:!time.hidden,inside:rect.left>=0&&rect.right<=innerWidth,
    overflow:document.documentElement.scrollWidth>innerWidth};
  })()`);
  assert.deepEqual(timestamp,{iso:'2026-10-30T08:12:34.000Z',visible:true,inside:true,overflow:false});
  await fs.promises.writeFile(`/tmp/ashub-activity-time-${theme}-${width}.png`,(await win.webContents.capturePage()).toPNG());
  const cancellation=await run(`(()=>{
   const {renderSubagentCancellation,lang}=fixture;
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const translations=[];
   for(const language of ['zh','en']){
    lang.value=language;
    const block=document.createElement('div');block.className='subagent-block subagent-failed';
    block.innerHTML='<div class="subagent-head subagent-done"><span class="subagent-type-badge">review</span><span class="subagent-icon">✗</span><span class="subagent-label">Review the background task</span></div>';
    stream.appendChild(block);
    const head=block.firstElementChild;
    renderSubagentCancellation(block,head);
    const badge=head.querySelector('.subagent-cancelled-badge'),rect=badge.getBoundingClientRect();
    translations.push({text:badge.textContent,fits:rect.width>0&&rect.left>=0&&rect.right<=innerWidth,
     failure:block.classList.contains('subagent-failed'),icon:head.querySelector('.subagent-icon').textContent});
   }
   return translations;
  })()`);
  assert.deepEqual(cancellation,[{text:'已取消',fits:true,failure:false,icon:'■'},{text:'Cancelled',fits:true,failure:false,icon:'■'}]);
  const timeline=await run(`(()=>{
   const {activity,groups,buildToolRow,renderDiffBlock,replyApi,lang}=fixture;lang.value='zh';
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const session={id:'fixture',streamEl:stream,state:{replaying:true,currentTurn:3},thinking:{},toolGroup:{},reply:{text:''},scroll:{stickToBottom:true}};
   activity.resetActivity(session);
   let i=0;
   const batch=(n,second)=>{
    activity.activityEvent(session,'agent:processing-start');
    for(let j=0;j<n;j++){
     const id=++i,name=second&&j===n-1?'edit_file':j%3?'read_file':'grep';
     const file='src/services/conversation-presentation-'+id+'.ts';
     const row=buildToolRow({toolCallId:String(id),name,title:name,kind:name==='grep'?'search':name==='edit_file'?'write':'read',rawInput:{path:file}});
     const failed=second&&j===n-2;
     row.classList.add(failed?'err':'ok');
     const diff=name==='edit_file'?{added:1,removed:1,hunks:[{lines:[
      {type:'removed',oldNo:42,text:'renderPhase();'},{type:'added',newNo:42,text:'renderWorkLog();'}]}]}:null;
     row.dataset.startedAt='0';
     fixture.finishToolRow(row,{resultDisplay:{body:{diff}}},failed?'failed':'ended',100+(id%5)*100);
     groups.appendToGroup(session,row);groups.bumpToolCount(session);
     if(diff)fixture.output.ensureStepInspector(row).appendChild(renderDiffBlock(diff,file));
    }
    groups.closeToolGroup(session);
    activity.beginActivityFrame(session,{ts:Date.UTC(2026,9,30,12,21,second?58:55)});
    activity.activityEvent(session,'agent:processing-done');
   };
   batch(31,false);batch(17,true);
   replyApi.appendReplyChunk(session,'已核对渲染逻辑，并修复了回复内重复的执行摘要。');replyApi.closeReply(session);
   const box=stream.querySelector('.execution-activity'),head=box.querySelector('.execution-activity-head');
   const show=box.querySelector('.execution-activity-more');const visible=()=>[...box.querySelectorAll('.activity-call')].filter(e=>!e.hidden);
   const collapsed=box.querySelector('.execution-activity-body').hidden;
   head.focus();head.click();
   const preview=visible(),more=show.textContent;
   if(!preview.every(call=>{const row=call.querySelector('.tool-row');return row.offsetHeight===27 && row.querySelectorAll('.tool-mark').length===1 && !row.textContent.includes('✓') && getComputedStyle(row).borderTopWidth==='0px';})) throw Error('expected neutral single-line rows');
   show.click();const all=visible().length;
   const edit=visible().at(-1).querySelector('.tool-row');
   if(edit.ariaExpanded!=='false'||edit.querySelector('.tool-mark').textContent!=='+1 −1') throw Error('diff should start folded with totals');
   edit.click();if(!edit.nextElementSibling.querySelector('.diff-path').offsetHeight)throw Error('diff did not open');
   edit.dispatchEvent(new KeyboardEvent('keydown',{key:' ',bubbles:true,cancelable:true}));
   if(!edit.nextElementSibling.hidden)throw Error('Space did not fold diff');
   const fullDetails=visible().some(e=>e.querySelector('.diff-path'))&&visible().some(e=>e.querySelector('.tool-row.err'));
   show.click();
   const overflow=document.documentElement.scrollWidth>innerWidth;
   return {boxes:stream.querySelectorAll('.execution-activity').length,collapsed,count:head.querySelector('.execution-activity-count').textContent,
    label:head.querySelector('.execution-activity-label').textContent,files:head.querySelector('.execution-activity-changes').textContent,
    preview:preview.length,chronological:preview.every((e,i)=>e.querySelector('.tool-row').dataset.callId===String(i+1)),fullDetails,
    all,more,overflow,nested:[...box.querySelectorAll('.tool-group-head')].some(e=>!e.hidden)};
  })()`);
  assert.deepEqual(timeline,{boxes:1,collapsed:true,count:'48 次调用',label:'已查阅 46 份资料、更新 1 份文件',files:'已更新 1 个文件',preview:12,chronological:true,fullDetails:true,
   all:48,more:'展开其余 36 步',overflow:false,nested:false});
  await fs.promises.writeFile(path.join(process.env.ASHUB_ACTIVITY_OUTPUT||os.tmpdir(),`ashub-work-log-${theme}-${width}.png`),(await win.webContents.capturePage()).toPNG());
  const inspected=await run(`(()=>{
   const {activity,groups,output,buildToolRow,finishToolRow}=fixture;
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const s={streamEl:stream,state:{replaying:true,currentTurn:2},toolGroup:{},scroll:{stickToBottom:false},liveOutput:output.createLiveOutputState()};
   activity.resetActivity(s);activity.beginActivityFrame(s,{ts:1700000000000});
   const command='npm test -- '+ 'tests/stream-activity.test.js '.repeat(6)+'<test>';
   const row=buildToolRow({name:'bash',kind:'execute',toolCallId:'run',rawInput:{command}});
   groups.appendToGroup(s,row);output.trackToolRow(s,row);
   const panel=output.ensureStepInspector(row);row.dataset.startedAt=String(activity.activityFrameTime(s));
   const box=row.closest('.execution-activity');box.querySelector('.execution-activity-head').click();
   output.appendLiveOutputChunk(s,'test output','run');
   const live=panel.querySelector('.tool-body-live'),opened=!panel.hidden;
   live.dispatchEvent(new Event('pointerdown',{bubbles:true}));
   activity.beginActivityFrame(s,{ts:1700000064000});row.classList.add('err');
   finishToolRow(row,{exitCode:2},'failed',activity.activityFrameTime(s));output.absorbAsToolBody(s,'run');
   groups.closeToolGroup(s);activity.activityEvent(s,'agent:processing-done');
   return [opened,!panel.hidden,live.querySelector('.tool-body-text').textContent,panel.querySelector('code').textContent.endsWith(command),
     !row.querySelector('.hljs')&&!panel.querySelector('test'),row.querySelector('.tool-mark').textContent,box.querySelector('.execution-activity-duration').textContent,
     row.offsetHeight,document.documentElement.scrollWidth<=innerWidth];
  })()`);
  assert.deepEqual(inspected,[true,true,'test output',true,true,'退出码 2','1m 4s',27,true]);
  const outputLayout=await run(`(()=>{
   const {activity,thinking,groups,buildToolRow,renderToolBody,output,lang}=fixture;lang.value='zh';
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   const s={streamEl:stream,state:{replaying:true,currentTurn:4},thinking:{},toolGroup:{},scroll:{stickToBottom:false},liveOutput:output.createLiveOutputState()};
   activity.resetActivity(s);
   thinking.appendThinkingChunk(s,'**核对发布记录**\\n\\n- 比较 \\x60manifest.json\\x60 的版本字段\\n- 保留原始输出\\n\\n> 仅展示已核对的信息。');
   thinking.finalizeThinking(s);
   const add=(id,name,detail)=>{
    const row=buildToolRow({toolCallId:id,name,kind:'execute',rawInput:{path:detail}});
    groups.appendToGroup(s,row);groups.bumpToolCount(s);return row;
   };
   const summary=add('static','conversation_wait','review-files');summary.classList.add('ok');
   const original='**原始输出**  <notice>  logs/release.json';
   const normal=renderToolBody([original]);summary.parentNode.append(normal);
   const recorded=add('recorded','conversation_wait','review-layout');recorded.classList.add('ok');
   const long='**Verbatim** '.repeat(90)+'\\n'+Array.from({length:19},(_,i)=>'Line '+(i+1)).join('\\n');
   output.trackToolRow(s,recorded);output.appendLiveOutputChunk(s,long,'recorded');output.absorbAsToolBody(s,'recorded');
   const completed=recorded.parentNode.querySelector('.tool-body-live');
   const pending=add('pending','conversation_wait','review-last-check');pending.classList.add('cancelled');
   const unfinished=Array.from({length:160},(_,i)=>'Original output '+i).join('\\n');
   output.trackToolRow(s,pending);output.appendLiveOutputChunk(s,unfinished,'pending');output.finalizeLiveOutput(s,false);
   const cancelled=pending.parentNode.querySelector('.tool-body-live');
   if (!cancelled.parentNode.hidden) throw Error('interrupted output should be inspectable but folded');
   pending.click();cancelled.querySelector('.tool-body-btn:not(.copy-btn)').click();
   groups.closeToolGroup(s);activity.activityEvent(s,'agent:cancelled');
   stream.querySelector('.execution-activity-head').click();stream.querySelector('.thinking-block-head').click();
   if (!completed.parentNode.hidden || recorded.ariaExpanded !== 'false') throw Error('live output not collapsed');
   recorded.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}));
   if (completed.parentNode.hidden || recorded.ariaExpanded !== 'true') throw Error('keyboard disclosure');
   completed.querySelector('.tool-body-btn:not(.copy-btn)').click();
   const text=completed.querySelector('.tool-body-text'),actions=completed.querySelector('.tool-body-actions');
   const result={untouched:normal.querySelector('.tool-body-text').textContent===original&&!normal.querySelector('strong,notice'),
    full:text.textContent===long&&text.scrollHeight>text.clientHeight,
    fixedFooter:actions.getBoundingClientRect().top>=text.getBoundingClientRect().bottom&&actions.clientHeight>0,
    bounded:cancelled.querySelector('.tool-body-text').textContent===unfinished&&cancelled.querySelector('.tool-body-text').scrollHeight>cancelled.clientHeight&&cancelled.clientHeight<500,
    overflow:document.documentElement.scrollWidth>innerWidth};
   completed.querySelector('.tool-body-btn:not(.copy-btn)').click();
   result.compact=text.scrollHeight>text.clientHeight&&text.clientHeight<135;
   return result;
  })()`);
  assert.deepEqual(outputLayout,{untouched:true,full:true,fixedFooter:true,bounded:true,overflow:false,compact:true});
  await fs.promises.writeFile(path.join(process.env.ASHUB_ACTIVITY_OUTPUT||os.tmpdir(),`ashub-activity-detail-${theme}-${width}.png`),(await win.webContents.capturePage()).toPNG());
  console.log('PASS activity detail, output controls and 31 + 17 call log',theme,width,result);
 }
 const replay = await run(`(async()=>{
  const {activity,groups,buildToolRow}=fixture;
  const shell=document.createElement('div');shell.hidden=true;
  const index=new DOMParser().parseFromString(await (await fetch('/index.html')).text(),'text/html');
  shell.append(...[...index.body.children].filter(n=>n.tagName!=='SCRIPT'));document.body.append(shell);
  await import('/js/session-view.js');
  const { _insertReplayFragmentChunked: mount }=customElements.get('session-view').prototype;
  const stream=document.querySelector('.session-stream');
  const originalIdle=window.requestIdleCallback;
  try {
   const trial = (boundary) => {
    stream.replaceChildren();
    const frag=document.createDocumentFragment(), next=[], s={id:'fixture',_replayInsertToken:0,_replayFrag:frag,
      state:{replaying:true,currentTurn:12},streamEl:stream,toolGroup:{},scroll:{stickToBottom:true},_finishReplayInsert(){}};
    window.requestIdleCallback=fn=>next.push(fn);
    activity.resetActivity(s);
    for(let i=0;i<19;i++) frag.append(document.createElement('p'));
    const batch=(first,n)=>{
      activity.activityEvent(s,'agent:processing-start');
      for(let j=0;j<n;j++){
        const row=buildToolRow({toolCallId:String(first+j),name:'read_file',kind:'read'});
        row.classList.add('ok');row.dataset.fixtureId=String(first+j);groups.appendToGroup(s,row);
      }
      groups.closeToolGroup(s);
      activity.beginActivityFrame(s,{ts:Date.UTC(2026,0,1,15,31,first===1?41:45)});
      activity.activityEvent(s,'agent:processing-done');
    };
    batch(1,22);
    const pending=document.createElement('div');pending.className='agent-box pending';frag.append(pending);
    mount.call(s,frag);
    if(boundary==='reply') {
      const reply=document.createElement('p');reply.className='agent-reply';reply.textContent='Visible boundary';frag.prepend(reply);
    }
    if(boundary==='turn') s.state.currentTurn++;
    batch(23,21);
    const split=stream.querySelectorAll('.execution-activity').length===1&&frag.querySelectorAll('.execution-activity').length===1;
    const open=stream.querySelector('.execution-activity-head');open.click();
    while(next.length) next.shift()();
    const boxes=[...stream.querySelectorAll('.execution-activity')];
    return {split,counts:boxes.map(b=>b.querySelectorAll('.tool-row').length),headerRetained:open===boxes[0].querySelector('button'),
      expanded:!boxes[0].querySelector('.execution-activity-body').hidden,latest:boxes.at(-1).querySelector('time').dateTime,
      ordered:[...stream.querySelectorAll('.tool-row')].every((row,i)=>row.dataset.fixtureId===String(i+1)),pendingLast:stream.lastElementChild===pending};
   };
   const records=[trial('none'),trial('reply'),trial('turn')];
   stream.replaceChildren();
   const frag=document.createDocumentFragment(), next=[];
   const {handlers}=await import('/js/sse.js');
   const late={_replayInsertToken:0,_replayFrag:frag,state:{replaying:true,currentTurn:5},streamEl:stream,
     reply:{text:''},thinking:{},toolGroup:{},scroll:{stickToBottom:true},_finishReplayInsert(){}};
   activity.resetActivity(late);
   window.requestIdleCallback=fn=>next.push(fn);
   const fire=(name,data)=>handlers[name].call(late,data);
   const untagged=id=>{const box=document.createElement('div');box.className='agent-box';box.dataset.turn='5';box.dataset.queryId=id;box.textContent='same';frag.append(box);return box};
   const request=requestId=>fire('permission:request',{requestId,pending:true,expiresAt:Date.now()+30000});
   const mounted=untagged('earlier');
   fire('agent:todo',{todos:[{title:'before',status:'in_progress'}]});const plan=late._todoBlock;
   request('mounted');
   late._pendingSwarmCalls=new Map([['group-call',[]]]);
   fire('subagent:swarm-started',{swarmId:'group',total:2});
   for(const subagentId of ['nested-1','nested-2']){
    fire('subagent:started',{swarmId:'group',subagentId,type:'reviewer',task:subagentId});
    fire('subagent:done',{subagentId,error:'child '+subagentId});
   }
   fire('subagent:swarm-done',{swarmId:'group',total:2,done:2,failed:2});
   fire('subagent:swarm-started',{swarmId:'cancel-group',total:2});
   const cancelledGroup=late._swarms.get('cancel-group');
   cancelledGroup.querySelector('.subagent-head').click(); // no children to toggle yet
   fire('subagent:started',{swarmId:'cancel-group',subagentId:'retained',task:'keep'});
   if(cancelledGroup.querySelector('.subagent-body').hidden)throw Error('empty group click suppressed the first child');
   fire('subagent:done',{subagentId:'retained',resumable:true});
   cancelledGroup.querySelector('.subagent-head').click();
   fire('subagent:started',{swarmId:'cancel-group',subagentId:'slow',task:'later'});
   fire('subagent:done',{subagentId:'slow',cancelled:true});
   fire('subagent:swarm-done',{swarmId:'cancel-group',done:2,cancelled:true});
   while(frag.childNodes.length<20)frag.append(document.createElement('p'));
   const waiting=untagged('later');request('waiting');mount.call(late,frag);
   if(!mounted.isConnected||waiting.isConnected||!next.length)throw Error('expected split replay');
   fire('agent:query-tagged',{queryId:'earlier',entryId:'11111111'});
   fire('agent:query-tagged',{queryId:'later',entryId:'22222222'});
   fire('agent:todo',{todos:[{title:'after',status:'done'}]});
   fire('permission:resolved',{requestId:'mounted',outcome:'denied'});
   fire('permission:request-cleanup');
   fire('agent:tool-completed',{toolCallId:'group-call',rawOutput:'group result'});
   while(next.length)next.shift()();
   if(mounted.dataset.entryId!=='11111111'||waiting.dataset.entryId!=='22222222')throw Error('missed a late query receipt during chunked replay');
   const split={plan:plan===late._todoBlock&&plan.classList.contains('settled')&&stream.querySelectorAll('.todo-block').length===1,
    decision:!!stream.querySelector('[data-request-id="mounted"].blocked'),cleanup:!!stream.querySelector('[data-request-id="waiting"].decided'),
    result:stream.querySelector('.subagent-swarm > .subagent-result .tool-body-text')?.textContent==='group result'&&
     !!stream.querySelector('.subagent-swarm > .subagent-result .copy-btn')&&
     [...stream.querySelectorAll('.subagent-swarm .subagent-block .subagent-result')].filter((r,i)=>r.textContent.endsWith('child nested-'+(i+1))).length===2};
   split.kept=cancelledGroup.querySelector('.subagent-id')?.textContent==='#retained';
   split.folded=cancelledGroup.querySelector('.subagent-body').hidden;
   if(Object.values(split).includes(false))throw Error('split replay: '+JSON.stringify(split));
   stream.replaceChildren();
   const s={id:'fixture',_replayInsertToken:0,_replayFrag:frag,state:{replaying:true,currentTurn:0},streamEl:stream,
     reply:{text:''},thinking:{},toolGroup:{},scroll:{stickToBottom:true},_finishReplayInsert(){}};
   window.requestIdleCallback=fn=>next.push(fn);
   activity.resetActivity(s);
   for(let i=0;i<18;i++) frag.append(document.createElement('p'));
   const queued=id=>{
    const sep=document.createElement('div');sep.className='turn-sep';
    const box=document.createElement('div');box.className='agent-box pending';box.dataset.queueId=id;
    box.innerHTML='<span class="q-text">queued</span>';frag.append(sep,box);return box;
   };
   const first=queued('first'),second=queued('second');
   mount.call(s,frag);
   const child = {taskEpoch:'session',nativeTaskId:'t1',subagentId:'s1',type:'plan',task:'one'};
   const snap = {epoch:'session',id:'t1',status:'running',tokens:123};
   const update = x=>handlers['agent:task-update'].call(s,x);
   const report = document.createElement('div');
   s.taskReport = globalThis.AsHubConversationPresentation.taskReport(false);
   update(snap);
   s.taskReport.mount(report,{epoch:'session',tasks:[]});
   if(!report.textContent.includes('123 tokens')) throw Error('snapshot lost during list load');
   handlers['subagent:started'].call(s,child);
   const line = s._nativeTasks.active.get(JSON.stringify(['session','t1']));
   if (!line?.textContent.includes('123 tokens')) throw Error('early snapshot missing');
   const childBlock=s._saBlocksBySaId.get('s1');
   const phase=(value,id='s1')=>handlers['subagent:phase'].call(s,{phase:value,subagentId:id,reason:'429'});
   for(const value of ['queued','waiting','thinking','streaming','retrying']) {
    phase(value);phase('clear','unrelated');
    const label=childBlock.querySelector('.subagent-phase');
    if(!label.textContent||label.dataset.phase!==value||label.textContent.startsWith('subagent.'))throw Error('phase: '+value);
   }
   handlers['subagent:done'].call(s,{subagentId:'s1',resumable:false,usage:{requests:1,clientAttempts:2,input:4,output:2,elapsedMs:60},timing:{queueMs:4,avgFirstByteMs:15,retries:1,retryMs:20,lastRetry:'429'}});
   phase('waiting');
   const tip=childBlock.querySelector('.subagent-usage-badge')?.title;
   if(childBlock.querySelector('.subagent-phase')||!tip?.includes('429')||!tip.includes('15 ms'))throw Error('child settlement');
   update({...snap,status:'done',undelivered:1}); update(snap);
   if(line.dataset.status!=='done'||!line.querySelector('span')||s._nativeTasks.active.size) throw Error('late task update');
   if(!report.textContent.includes('undelivered')) throw Error('missing list warning');
   handlers['hub:task-sync'].call(s,{epoch:'next',ids:[]}); update(snap);
   if(report.textContent.includes('t1')) throw Error('stale list after reconnect');
   s.taskReport = null;
   const images=[{id:'fixture_img_a_b',mimeType:'image/png'}];
   handlers['agent:query'].call(s,{query:'first consumed',queueId:'first',images},{ts:Date.UTC(2026,0,1)});
   while(next.length) next.shift()();
   s.state.lastQuery='second queued'; s.scheduleReplayFlush=()=>{};
   handlers['agent:error'].call(s,{message:'failed turn'});
   let retried;
   document.addEventListener('ash:retry-query',e=>{retried=e.detail;},{once:true});
   handlers['hub:compaction-gap'].call(s,{query:true});
   stream.querySelector('.err-card-toggle').click();
   if(retried?.query!=='first consumed'||retried.images?.[0].id!==images[0].id||s.state.retryQuery)throw Error('wrong retry owner');
   const boxes=[...stream.querySelectorAll('.agent-box')];
   const queue={count:boxes.length,original:boxes[0]===first&&boxes[1]===second,
    pending:boxes.filter(b=>b.classList.contains('pending')).map(b=>b.dataset.queueId),separators:stream.querySelectorAll('.turn-sep').length};
   const buttons=stream.querySelectorAll('.err-card-toggle').length;
   handlers['agent:query'].call(s,{query:'[Cross-conversation message / 来自其他对话的消息]\\nTask: abc\\nFrom: {}'},{ts:Date.now()});
   handlers['agent:error'].call(s,{message:'failed assignment'});
   if(stream.querySelectorAll('.err-card-toggle').length!==buttons)throw Error('unbound task retry');
   return {records,queue};
  } finally {window.requestIdleCallback=originalIdle;shell.remove();}
 })()`);
 const expectedReplay={split:true,headerRetained:true,expanded:true,latest:'2026-01-01T15:31:45.000Z',ordered:true,pendingLast:true};
 assert.deepEqual(replay.records,[{...expectedReplay,counts:[43]},{...expectedReplay,counts:[22,21]},{...expectedReplay,counts:[22,21]}]);
 assert.deepEqual(replay.queue,{count:2,original:true,pending:['second'],separators:2});
 console.log('PASS replay mount seam: 22 + 21 merges when eligible without crossing replies or user turns');
 // Actual event handlers: a background receipt is not the result of eight children.
 for(const [theme,width,locale] of [['light',760,'zh'],['dark',390,'zh'],['blue',320,'en']]){
  win.setContentSize(width,760);
  const batch=await run(`(async()=>{
   const {handlers}=await import('/js/sse.js'),{activity,lang}=fixture;
   const {createSubagentBlock}=await import('/js/stream/renderers.js');
   const summary=task=>createSubagentBlock('reviewer',task).querySelector('.subagent-label').textContent;
   for(const text of ['1. 检查登录','e.g. check logs','x'.repeat(159)+'🔎']) {
    if(summary(text)!==text)throw Error('incomplete task summary: '+summary(text));
   }
   lang.value='${locale}';document.documentElement.dataset.theme='${theme}';
   const stream=document.querySelector('.session-stream');stream.replaceChildren();
   stream.classList.add('chat-body'); // same flex sizing as #session-view-tpl
   const s={streamEl:stream,state:{replaying:true,currentTurn:2},reply:{text:''},thinking:{},toolGroup:{},scroll:{stickToBottom:false}};
   activity.resetActivity(s);activity.activityEvent(s,'agent:processing-start');
   const fire=(name,data)=>handlers[name].call(s,data);
   const titles=['检查会话切换和历史消息的显示顺序','核对排队与撤回操作','验证长回复中的 Markdown 和公式渲染','检查归档恢复与分支切换','复核工作流验收条件','测试跨窗口状态同步','核对移动端的窄屏布局','检查断线重连后的数据一致性'];
   const tasks=titles.map((title,i)=>({agent:'reviewer',task:title+(i?'':'。核对同文提问、分支和重连后的历史记录，确保用户消息不重复。使用模拟数据覆盖分批加载、压缩期间的消息落库和异步任务结束，确认历史内容与实时内容保持一致。<end>')}));
   const toolCallId='parallel',rawOutput='Started background job #8 (8 parallel: '+tasks.map(x=>x.agent).join(', ')+').';
   fire('agent:tool-started',{name:'spawn_agent',toolCallId,rawInput:{tasks,background:true}});
   fire('agent:tool-completed',{toolCallId,exitCode:0,rawOutput});
   tasks.forEach(({task},i)=>{
    const subagentId='s18806263765509'+i,nativeTaskId='t'+(57+i);
    fire('subagent:started',{type:'reviewer',task,toolCallId,subagentId,nativeTaskId,taskEpoch:'test'});
    for(let j=0;j<3+i%3;j++){
     const id=subagentId+'-tool-'+j;
     fire('agent:tool-started',{name:'read_file',toolCallId:id,rawInput:{path:'src/history/message-'+j+'.ts'}});
     fire('agent:tool-completed',{toolCallId:id,exitCode:0});
    }
    fire('subagent:done',{subagentId,usage:{requests:5,input:9600,output:366,cached:1200,elapsedMs:[56700,41800,53500,66300,31900,54900,54900,57100][i]}});
    fire('agent:task-update',{id:nativeTaskId,epoch:'test',status:'done',background:true});
   });
   activity.activityEvent(s,'agent:processing-done');stream.querySelector('.execution-activity-head').click();
   const blocks=[...stream.querySelectorAll('.subagent-block')],heads=blocks.map(b=>b.querySelector('.subagent-head'));
   const visible=el=>el.offsetHeight>0, label=h=>h.querySelector('.subagent-label');
   return {rows:heads.length,compact:heads.every(h=>visible(h)&&h.offsetHeight<=36&&h.scrollWidth<=h.clientWidth+1&&label(h).clientWidth>=70),
     privateDetails:!blocks.some(b=>/Started background|#s1880|t57|9600/.test(b.innerText)),
     concise:!heads[0].innerText.includes('reviewer · reviewer')&&label(heads[1]).innerText===titles[0]&&
       stream.querySelector('.execution-activity-label').textContent.includes(lang.value==='zh'?'8 项任务':'8 tasks'),
     durations:heads.slice(1).every(h=>/\\ds/.test(h.innerText)),
     folded:!visible(blocks[0].querySelector('.subagent-result')),overflow:stream.scrollWidth>stream.clientWidth+1||document.documentElement.scrollWidth>innerWidth};
  })()`);
  const capture=async suffix=>{if(process.env.ASHUB_ACTIVITY_OUTPUT){await new Promise(r=>setTimeout(r,100));await fs.promises.writeFile(path.join(process.env.ASHUB_ACTIVITY_OUTPUT,`agents-${theme}-${suffix}.png`),(await win.webContents.capturePage()).toPNG());}};
  await capture('list');
  assert.deepEqual(batch,{rows:9,compact:true,privateDetails:true,concise:true,durations:true,folded:true,overflow:false});
  const expanded=await run(`(()=>{
   const [group,first,next]=document.querySelectorAll('.session-stream .subagent-block');
   const toggle=b=>b.querySelector('.subagent-head').click();toggle(group);
   const receipt=group.innerText.includes('Started background job #8')&&group.querySelector('.copy-btn')?.offsetWidth>0;
   toggle(group);toggle(first);
   return {receipt,details:['#s188062637655090','t57','9600','<end>'].every(t=>first.innerText.includes(t)),
    tools:[...first.querySelectorAll('.tool-row')].filter(r=>r.offsetHeight).length,isolated:!next.innerText.includes('t58')&&!group.innerText.includes('Started background'),
    overflow:first.scrollWidth>first.clientWidth+1};
  })()`);
  assert.deepEqual(expanded,{receipt:true,details:true,tools:3,isolated:true,overflow:false});
  await capture('open');
  const late=await run(`(async()=>{
   const {handlers}=await import('/js/sse.js'),stream=document.querySelector('.session-stream');stream.replaceChildren();
   const s={streamEl:stream,state:{replaying:true,currentTurn:3},reply:{text:''},thinking:{},toolGroup:{},scroll:{stickToBottom:false}};
   fixture.activity.resetActivity(s);
   const fire=(name,data)=>handlers[name].call(s,data);
   fire('subagent:started',{subagentId:'slow',type:'reviewer',task:'超时任务',nativeTaskId:'t1',taskEpoch:'epoch'});
   fire('subagent:phase',{subagentId:'slow',phase:'retrying'});
   stream.querySelector('.execution-activity-head').click();
   const row=stream.querySelector('.subagent-block'),head=row.querySelector('summary');
   if(!head.querySelector('.subagent-phase').offsetWidth)throw Error('retry notice hidden');
   head.click();head.click();
   fire('subagent:done',{subagentId:'slow',timedOut:true,error:'timeout detail'});
   fire('agent:task-update',{epoch:'epoch',id:'t1',status:'failed',undelivered:1});
   const warned=['.subagent-degraded','.subagent-notice'].every(c=>head.querySelector(c)?.offsetWidth>0);
   const closed=!row.open&&!row.innerText.includes('timeout detail');head.click();
   const tasks=[{task:'inspect <first>'},{task:'inspect <second>'}];
   fire('agent:tool-started',{name:'spawn_agent',toolCallId:'bad',rawInput:{tasks,task:'mixed'}});
   fire('agent:tool-completed',{toolCallId:'bad',exitCode:1,rawOutput:'Use either tasks or a single task.'});
   const rejected=stream.querySelector('.subagent-batch.subagent-failed');
   if(!rejected||rejected.open||rejected.innerText.includes('inspect'))throw Error('unexpected rejected batch disclosure');
   rejected.querySelector('summary').click();
   if(!tasks.every(t=>rejected.innerText.includes(t.task))||!rejected.innerText.includes('Use either tasks'))throw Error('lost rejected batch prompts or error');
   return {warned,closed,error:row.innerText.includes('timeout detail'),overflow:head.scrollWidth>head.clientWidth+1};
  })()`);
  assert.deepEqual(late,{warned:true,closed:true,error:true,overflow:false});
  console.log('PASS eight background subagents, disclosure, original receipt, task, statistics and nested tools',theme,width);
 }
}).then(()=>finish(0),e=>{console.error(e);finish(1)});
function finish(code){clearTimeout(watchdog);win?.destroy();server?.close();try{fs.rmSync(profile,{recursive:true,force:true})}catch{}app.exit(code);}
