const {env,check,assert,results}=require('./harness.cjs');
const {El}=require('./ui-harness.cjs');
const notice='[Output truncated: only the last 2000 lines are retained]';
const lines=n=>Array.from({length:n},(_,i)=>'line '+i).join('\n');
function setup(){
 const frames=[],copies=[];
 class Node extends El {
  set textContent(v){this._text=String(v);this.children=[];}
  get textContent(){return this._text??'';}
  insertBefore(n){return this.appendChild(n);}
  closest(selector){return this.parentNode?.classList.contains(selector.slice(1)) ? this.parentNode : null;}
 }
 const document={createElement:()=>new Node()},parent=new Node(),row=new Node();row.dataset.callId='tool';parent.appendChild(row);
 const e=env({modules:{'./scroll.js':{maybeScroll(){}},'../i18n.js':{t:(k,p)=>k==='output.truncated'?notice:k==='show.n.more'?`show ${p.n} more`:k}},globals:{document,requestAnimationFrame:f=>frames.push(f),navigator:{clipboard:{writeText:async v=>copies.push(v)}}}});
 const api=e.load('web/js/stream/live-output.js'),session={liveOutput:api.createLiveOutputState()};api.trackToolRow(session,row);
 return {api,session,row,copies,block:()=>parent.children[1],buffer:()=>session.liveOutput.buffers.get('tool'),flush:()=>{while(frames.length)frames.shift()();},append:text=>api.appendLiveOutputChunk(session,text),finish:()=>api.absorbAsToolBody(session,'tool')};
}
(async()=>{
 await check('Parallel output stays with its tool, including after the other tool completes',()=>{
  const x=setup(),first=x.row;
  const second=new first.constructor(),parent=new first.constructor();second.dataset.callId='other';parent.appendChild(second);
  x.api.trackToolRow(x.session,second);
  x.api.appendLiveOutputChunk(x.session,'alpha','tool');
  x.api.appendLiveOutputChunk(x.session,'beta','other');
  assert(x.api.absorbAsToolBody(x.session,'other'),'second output was not finalized');
  x.api.appendLiveOutputChunk(x.session,' + tail','tool');
  x.api.appendLiveOutputChunk(x.session,'late','other');
  x.api.appendLiveOutputChunk(x.session,'unknown','missing');
  x.flush();
  assert(x.block()?.textContent==='alpha + tail','first call misplaced or lost output');
  assert(parent.children[1].children[0].textContent==='beta','second call received another tool’s output');
  assert(x.finish(),'first output was not finalized');
 });
 await check('Ending a parent reply preserves an identified background call; reset discards its queued render',()=>{
  const x=setup(),childParent=new x.row.constructor(),child=new x.row.constructor();
  childParent.classList.add('subagent-block');child.dataset.callId='child-tool-1';childParent.appendChild(child);
  x.api.trackToolRow(x.session,child);
  x.append('ambiguous');assert(!x.block()&&childParent.children.length===1);
  x.api.appendLiveOutputChunk(x.session,'child start',child.dataset.callId);
  x.api.finalizeLiveOutput(x.session);
  x.api.appendLiveOutputChunk(x.session,' and tail',child.dataset.callId);x.flush();
  assert(childParent.children[1].textContent==='child start and tail');
  x.api.appendLiveOutputChunk(x.session,' must not draw on reset',child.dataset.callId);
  x.session.liveOutput=x.api.createLiveOutputState();x.flush();
  assert(childParent.children[1].textContent==='child start and tail');
 });
 await check('Output below and at the limit remains unchanged without a notice',()=>{
  for(const count of [1,6,2000]){const x=setup(),text=lines(count);x.append(text);x.flush();assert(x.block().textContent===text);assert(x.buffer().lines.length===count);}
 });
 await check('Output over the limit retains a notice and exactly the latest 2000 log lines',()=>{
  const x=setup();x.append(lines(2005));x.flush();const text=x.block().textContent.split('\n');assert(text.length===2001&&text[0]===notice&&text[1]==='line 5'&&text.at(-1)==='line 2004');assert(x.buffer().lines.length===2000);
 });
 await check('Output keeps one notice across successive trims and partial-line chunks',()=>{
  const x=setup();x.append(lines(2005));x.flush();x.append(' suffix');x.append('\nline 2005\nline 2006');x.flush();const text=x.block().textContent.split('\n');assert(text.filter(s=>s===notice).length===1&&text[1]==='line 7'&&text.at(-3)==='line 2004 suffix'&&text.at(-1)==='line 2006');assert(x.buffer().lines.length===2000);
 });
 await check('A thousand single-line appends at capacity reuse the bounded buffer',()=>{
  const x=setup();x.append(lines(2000));x.flush();
  const initial=x.buffer().lines;
  // Instrument only the fixture VM's array prototype during the append burst.
  const proto=Object.getPrototypeOf(initial),slice=proto.slice;
  let slices=0,copied=0;
  proto.slice=function(...args){const result=slice.apply(this,args);slices++;copied+=result.length;return result;};
  try{
   for(let i=2000;i<3000;i++)x.append('\nline '+i);
  }finally{proto.slice=slice;}
  console.log('1000 single-line appends after 2000 lines',JSON.stringify({slices,copied}));
  assert(!slices&&initial===x.buffer().lines&&initial.length===2000,'append copied or replaced the log buffer');
  x.flush();assert(x.block().textContent===notice+'\n'+lines(3000).split('\n').slice(-2000).join('\n'));
 });
 await check('Long unbroken output and wrapped lines share a per-call text limit',async()=>{
  const x=setup(),limit=256*1024,chunk='x'.repeat(65536);
  for(let i=0;i<4;i++)x.append(chunk);
  x.flush();assert(x.block().textContent===chunk.repeat(4));
  for(let i=0;i<12;i++)x.append(chunk);
  x.flush();const long=x.block().textContent.split('\n');
  console.log('single-line input/retained',16*chunk.length,long.at(-1).length);
  assert(long.length===2&&long[0]==='output.truncatedSize'&&long[1]===chunk.repeat(4));
  const tail='🧭'+'z'.repeat(limit-6)+'\nend\n';
  x.append('\n'+lines(2200)+'\n');x.append(tail);x.flush();
  const expected='output.truncatedSize\n'+tail.slice(2);
  assert(x.block().textContent===expected,'trimmed within a surrogate pair or kept stale lines');
  x.finish();const [text,actions]=x.block().children;await actions.children.at(-1).events.click[0]();
  assert(text.textContent===expected&&x.copies[0]===expected);
 });
 await check('Wrapped preview, copy and pending final flush preserve partial and blank lines',async()=>{
  const x=setup(),chunks=[lines(5995),' tail','\n','\nlast',' part'];
  for(const chunk of chunks){x.append(chunk);x.flush();}
  const tail=chunks.join('').split('\n').slice(-2000),expected=notice+'\n'+tail.join('\n');
  assert(x.block().textContent===expected);
  x.append('\nnext\n');assert(x.finish());x.flush();
  const finalTail=tail.slice(2).concat('next','');
  const [text,actions]=x.block().children,[toggle,copy]=actions.children;
  assert(text.textContent===notice+'\n'+finalTail.slice(0,6).join('\n'));
  toggle.dispatchEvent({type:'click'});await copy.events.click[0]();
  assert(text.textContent===notice+'\n'+finalTail.join('\n')&&x.copies[0]===text.textContent);
 });
 await check('Output folding, expansion and copying all disclose truncation',async()=>{
  const x=setup();x.append(lines(2005));assert(x.finish());const block=x.block(),text=block.children[0],actions=block.children[1],toggle=actions.children[0],copy=actions.children[1];
  assert(text.textContent.split('\n').length===7&&text.textContent.startsWith(notice+'\nline 5'));assert(toggle.textContent==='show 1994 more');
  toggle.dispatchEvent({type:'click'});assert(text.textContent.split('\n').length===2001&&text.textContent.endsWith('line 2004'));
  await copy.events.click[0]();assert(x.copies[0]===text.textContent);
  toggle.dispatchEvent({type:'click'});assert(text.textContent.startsWith(notice)&&text.textContent.split('\n').length===7);
  x.flush();assert(block.children.length===2,'queued frame erased final controls');x.append('\nlate output');assert(block.children.length===2,'late chunk reopened completed output');
 });
 await check('Output finalization retains the notice without a tool-completed event',()=>{
  const x=setup();x.append(lines(2001));x.api.finalizeLiveOutput(x.session);x.flush();assert(x.block().textContent.startsWith(notice+'\nline 1')&&x.block().textContent.endsWith('line 2000'));assert(!x.buffer());
 });
 await check('Output copying at the exact limit preserves original text',async()=>{
  const x=setup(),text=lines(2000);x.append(text);x.finish();const actions=x.block().children[1];await actions.children.at(-1).events.click[0]();assert(x.copies[0]===text);
 });
 console.log(JSON.stringify({checks:results.length,passed:results.filter(x=>x.passed).length,failed:results.filter(x=>!x.passed).length}));
})();
