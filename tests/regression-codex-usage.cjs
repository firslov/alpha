const test=require('node:test');
const assert=require('node:assert/strict');
const {env}=require('./harness.cjs');
const {El,ui}=require('./ui-harness.cjs');
function fixture(fetch=async()=>new Response('unchanged')) {
 const e=env({globals:{fetch,Request,Headers,Response,TextDecoder,TransformStream,ReadableStream}});
 return {e,mod:e.load('src/providers/codex-usage.ts')};
}
const frame=usage=>'data: '+JSON.stringify({type:'response.completed',response:{usage}})+'\r\n\r\n';
test('request durations and stream milestones ignore wall clock jumps',async()=>{
 const events=[],url='https://codex.test/responses';let tick=100;
 const {e,mod}=fixture(async()=>{
  tick+=12;e.clock(99793);
  return new Response('data: {"type":"response.output_text.delta","delta":"hi"}\n\n'+frame({input_tokens:1}));
 });
 e.context.performance={now:()=>tick};
 const off=mod.observeCodexUsage(url,'a',()=>{},ev=>events.push(ev));
 try {
  const res=await e.context.fetch(url,{headers:{session_id:'a'}});
  e.clock(120000);tick+=5;await res.text();
  const end=events.at(-1);assert.equal(end.phase,'complete');
  assert.deepEqual([end.headersMs,end.firstEventMs,end.firstTextMs,end.elapsedMs],[12,17,17,17]);
 }finally{off()}
});
test('first SSE milestones ignore keepalives and empty deltas without retaining content',async()=>{
 const events=[],wire=': ping\n\ndata: bad\n\n'+['','private','later'].map(delta=>'data: '+JSON.stringify({type:'response.function_call_arguments.delta',delta})+'\n\n').join('')+frame({input_tokens:1});
 const {e,mod}=fixture(async()=>new Response(wire));
 const close=mod.observeCodexUsage('https://codex.test/responses','a',()=>{},ev=>events.push(ev));
 try {
  assert.equal(await (await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'}})).text(),wire);
  const end=events.at(-1);assert.equal(end.phase,'complete');
  assert(end.firstEventMs>=0 && end.firstArgsMs>=end.firstEventMs && end.elapsedMs>=end.firstArgsMs);
  assert.equal(end.firstTextMs,undefined);assert(!JSON.stringify(events).includes('private'));
 } finally {close();}
});
test('wire cache diagnostics compare only completed requests within one observer, never log content or digests',async()=>{
 const events=[], url='https://codex.test/responses';let fail=false;
 const {e,mod}=fixture(async()=>fail?new Response('',{status:503}):new Response(frame({input_tokens:12,input_tokens_details:{cached_tokens:0}})));
 const close=mod.observeCodexUsage(url,'a',()=>{},ev=>events.push(ev));
 const run=async body=>{await (await e.context.fetch(url,{headers:{session_id:'a'},body:typeof body==='string'?body:JSON.stringify(body)})).text();return events.at(-1)};
 const a={model:'secret',instructions:'secret',input:['secret',2],tools:[{name:'secret'}]};
 try {
  const first=await run(a);assert.equal(first.cachedTokens,0);assert.equal(first.inputTokens,12);assert.equal(first.commonInputItems,undefined);
  fail=true;await run({...a,input:[1]});fail=false;
  const next=await run({...a,input:['secret',3]});assert.equal(next.previousInputItems,2);assert.equal(next.commonInputItems,1);
  assert.equal(next.instructionsChanged,false);assert.equal(next.toolsChanged,false);assert.equal(next.routeChanged,false);
  const change=await run({...a,model:'B',instructions:'B',tools:[],input:['secret',3,4]});
  assert.equal(change.commonInputItems,2);assert(change.instructionsChanged && change.toolsChanged && change.routeChanged);
  const cached=text=>({...a,instructions:'',input:[{type:'message',role:'developer',content:[{type:'input_text',text}]},'secret']});
  await run(cached('secret'));
  const same=await run({...cached('secret'),input:[...cached('secret').input,3]});
  assert.equal(same.commonInputItems,2);assert.equal(same.instructionsChanged,false);
  const changed=await run(cached('secret2'));
  assert.equal(changed.commonInputItems,0);assert.equal(changed.instructionsChanged,true);
  for(const body of ['invalid',JSON.stringify({...a,input:['x'.repeat(2100000)]})]){
   assert.equal((await run(body)).commonInputItems,undefined);assert.equal((await run(a)).commonInputItems,undefined);
  }
  assert(!/secret|[a-f0-9]{64}/i.test(JSON.stringify(events)));
 }finally{close()}
});
test('raw Codex diagnostics keep only valid numeric counters and preserve missing versus zero',()=>{
 const {mod}=fixture();
 const clean=mod.usageCounters({input_tokens:10,input_tokens_details:{cached_tokens:0,cache_write_tokens:10,secret:'hidden'},output_tokens:NaN,total_tokens:-1,credential:'hidden'});
 assert.equal(JSON.stringify(clean),'{"input_tokens":10,"input_tokens_details":{"cached_tokens":0,"cache_write_tokens":10}}');
 assert.equal(mod.usageCounters({}).input_tokens_details,undefined);
 for(const reasoning_tokens of [0,1,2]) assert.equal(mod.usageCounters({output_tokens:1,output_tokens_details:{reasoning_tokens}}).output_tokens_details?.reasoning_tokens,reasoning_tokens<=1?reasoning_tokens:undefined);
 assert.equal(mod.usageCounters({input_tokens_details:{cached_tokens:null}}).input_tokens_details,undefined);
 for(const cached_tokens of [11,1.5,Number.MAX_SAFE_INTEGER+1]) assert.equal(mod.usageCounters({input_tokens:10,input_tokens_details:{cached_tokens}}).input_tokens_details,undefined);
});
test('usage observer handles fragmented UTF-8 and CRLF, malformed frames and final data without a separator',()=>{
 const {mod}=fixture(),seen=[];const consume=mod.usageObserver(u=>seen.push(u));
 const bytes=new TextEncoder().encode('data: {bad}\r\n\r\n'+frame({input_tokens:10,input_tokens_details:{cached_tokens:0},text:'秘密😀'})+frame({input_tokens:20}).trimEnd());
 for(const byte of bytes)consume(Uint8Array.of(byte));consume();
 assert.equal(seen.length,2);assert.equal(seen[0].input_tokens_details.cached_tokens,0);
 assert.equal(seen[1].input_tokens,20);assert.equal(seen[1].input_tokens_details,undefined);
 assert(!JSON.stringify(seen).includes('秘密'));
});
test('transport observation preserves response bytes, isolates sessions and unregisters cleanly',async()=>{
 const wire=frame({input_tokens:10,input_tokens_details:{cached_tokens:5}});
 const original=async()=>new Response(wire,{headers:{'content-type':'text/event-stream'}});
 const {e,mod}=fixture(original),a=[],b=[];
 const closeA=mod.observeCodexUsage('https://codex.test/responses','a',u=>a.push(u));
 const closeB=mod.observeCodexUsage('https://codex.test/responses','b',u=>b.push(u));
 try {
  for(const [url,id] of [['https://codex.test/responses','a'],['https://other.test/responses','a'],['https://codex.test/responses','unknown']]) {
   const res=await e.context.fetch(url,{headers:{session_id:id}});assert.equal(await res.text(),wire);
  }
  assert.equal(a.length,1);assert.equal(b.length,0);
  // A completion already in flight cannot report to a closed session.
  const late=await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'}});
  closeA();await late.text();assert.equal(a.length,1);
  const res=await e.context.fetch(new Request('https://codex.test/responses',{headers:{session_id:'b'}}));
  await res.text();assert.equal(b.length,1);
 } finally {closeA();closeB();}
 assert.equal(e.context.fetch,original);
});
test('a second terminal in one fetch cannot replace the usage of the completed response',async()=>{
 const wire=frame({input_tokens:10,input_tokens_details:{cached_tokens:5}})+frame({input_tokens:20});
 const url='https://codex.test/responses',events=[],samples=[];
 const {e,mod}=fixture(async()=>new Response(wire));
 const close=mod.observeCodexUsage(url,'a',u=>samples.push(u.input_tokens),ev=>events.push(ev));
 try {
  assert.equal(await (await e.context.fetch(url,{headers:{session_id:'a'}})).text(),wire);
  assert.deepEqual(events.filter(ev=>ev.phase==='complete').map(ev=>ev.inputTokens),[10]);
  assert.deepEqual(samples,[10]);
 } finally {close();}
});
test('Fast requires a matching main session, model, Responses body and cache key',async()=>{
 const url='https://codex.test/responses';
 const {e,mod}=fixture(async(_,init)=>new Response(init.body));
 const close=mod.observeCodexUsage(url,'a',()=>{},undefined,()=> 'm');
 const body={model:'m',prompt_cache_key:'a',input:[]};
 const send=async(id,raw)=> (await e.context.fetch(url,{method:'POST',headers:{session_id:id},body:raw})).text();
 try {
  const raw=JSON.stringify(body);
  assert.deepEqual(JSON.parse(await send('a',raw)),{...body,service_tier:'priority'});
  for(const id of ['b','a:subagent:s1','a:compact','a:background']) assert.equal(await send(id,raw),raw);
  for(const original of ['not JSON',JSON.stringify({...body,model:'other'}),JSON.stringify({...body,prompt_cache_key:'b'})])
    assert.equal(await send('a',original),original);
 } finally {close();}
});
test('unrelated URLs pass one-shot request headers untouched to fetch',async()=>{
 const {e,mod}=fixture(async(input,init)=>new Response(new Headers(init.headers).get('x-test')));
 const close=mod.observeCodexUsage('https://codex.test/responses','a',()=>{});
 try {
  for (const [host,id] of [['other','a'],['codex','b'],['codex','a']]) {
   const headers=[['session_id',id],['x-test','preserved']].values();
   const res=await e.context.fetch(`https://${host}.test/responses`,{headers});
   assert.equal(await res.text(),'preserved');
  }
 } finally {close();}
});
test('duplicate terminal events without usage do not overwrite counters; oversized diagnostics are bounded',()=>{
 const {mod}=fixture(),seen=[];const consume=mod.usageObserver(u=>seen.push(u));
 const usage={input_tokens:10,input_tokens_details:{cached_tokens:5,cache_write_tokens:2},output_tokens_details:{reasoning_tokens:3}};
 consume(new TextEncoder().encode(frame(usage)+'data: {"type":"response.done","response":{}}\n\n'
   +'data: {"type":"response.done","response":{"usage":{}}}\n\n'));consume();
 assert.equal(JSON.stringify(seen),JSON.stringify([usage]));
 // Observer exceptions are isolated by the parser, so assert outside the callback.
 const limits=[];
 const large=mod.usageObserver(u=>seen.push(u),undefined,terminal=>limits.push(terminal));
 large(new Uint8Array(4*1024*1024+1));large();
 assert.deepEqual(limits,[true]);assert.equal(seen.length,1,'oversized event should not be retained');
});

test('large batches and oversized individual events do not hide later completion or usage',async()=>{
 const encoder=new TextEncoder(),limit=4*1024*1024;
 const small='data: '+JSON.stringify({type:'response.output_text.delta',delta:'x'.repeat(1000)})+'\r\n\r\n';
 const large='data: '+JSON.stringify({type:'response.output_text.done',text:'x'.repeat(limit)})+'\r\n\r\n';
 const nested=large.slice(0,-5)+',\r\n: comment {\r\ndata: "item":{"type":"response.completed"}}\r\n\r\n';
 for(const prefix of [small.repeat(4200),large,nested])for(const fragmented of [false,true]){
  const wire=prefix+frame({input_tokens:10}),events=[],usage=[];
  const bytes=encoder.encode(wire);
  const upstream=new ReadableStream({start(c){
   if(fragmented){
    // Split the oversized event's CRLF boundary across reads as well.
    c.enqueue(bytes.subarray(0,prefix.length-3));
    for(let i=prefix.length-3;i<prefix.length;i++)c.enqueue(bytes.subarray(i,i+1));
    c.enqueue(bytes.subarray(prefix.length));
   }else c.enqueue(bytes);
   c.close();
  }});
  const {e,mod}=fixture(async()=>new Response(upstream));
  const close=mod.observeCodexUsage('https://codex.test/responses','a',u=>usage.push(u),ev=>events.push(ev));
  try{
   const response=await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'}});
   assert.equal(await response.text(),wire,'the observer must preserve every response byte');
   assert.equal(events.at(-1).phase,'complete');assert.equal(usage[0]?.input_tokens,10);
  }finally{close();}
 }
});

for(const exit of ['eof','cancel'])test(`oversized nonterminal preserves ${exit} diagnostics`,async()=>{
 const url='https://codex.test/responses',events=[];
 const wire='data: '+JSON.stringify({type:'response.output_text.done',text:'x'.repeat(4*1024*1024)})+'\n\n';
 const {e,mod}=fixture(async()=>new Response(new ReadableStream({start(c){
  c.enqueue(new TextEncoder().encode(wire));if(exit==='eof')c.close();
 }})));
 const close=mod.observeCodexUsage(url,'a',()=>{},ev=>events.push(ev));
 try {
  const reader=(await e.context.fetch(url,{headers:{session_id:'a'}})).body.getReader();
  assert.equal(Buffer.from((await reader.read()).value).toString(),wire);
  if(exit==='eof'){assert((await reader.read()).done);assert.equal(events.at(-1).code,'STREAM_ENDED');}
  else {await reader.cancel();assert.equal(events.at(-1).phase,'cancelled');}
 }finally{close();}
});

test('a trailing completion cannot settle an oversized or ambiguous terminal',async()=>{
 const url='https://codex.test/responses',padding='x'.repeat(4*1024*1024);
 for (const event of [{type:'response.failed',error:{message:padding}},{padding,type:'response.completed'}]) {
  const wire='data: '+JSON.stringify(event)+'\n\n'+frame({input_tokens:12,input_tokens_details:{cached_tokens:5}});
  const events=[],usage=[], {e,mod}=fixture(async()=>new Response(wire));
  const close=mod.observeCodexUsage(url,'a',u=>usage.push(u),ev=>events.push(ev));
  try {
   assert.equal(await (await e.context.fetch(url,{headers:{session_id:'a'}})).text(),wire);
   assert.equal(events.at(-1).phase,'unobserved');assert.equal(events.at(-1).code,'OBSERVATION_LIMIT');
   assert.deepEqual(usage,[]);
  } finally {close();}
 }
});

test('an oversized terminal reports limited observation instead of inventing a stream failure or cancellation',async()=>{
 const wire='data: '+JSON.stringify({type:'response.completed',response:{output:'x'.repeat(4*1024*1024),usage:{input_tokens:10}}})+'\n\n';
 for(const exit of ['eof','cancel','abort','timeout','error']){
  const events=[],usage=[],abort=new AbortController();let upstream;
  const {e,mod}=fixture(async()=>new Response(new ReadableStream({start(c){upstream=c;c.enqueue(new TextEncoder().encode(wire));}})));
  const close=mod.observeCodexUsage('https://codex.test/responses','a',u=>usage.push(u),ev=>events.push(ev));
  try{
   const reader=(await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'},signal:abort.signal})).body.getReader();
   assert.equal(Buffer.from((await reader.read()).value).toString(),wire);
   if(exit==='eof'){upstream.close();assert((await reader.read()).done);}
   else if(exit==='error'){upstream.error(Object.assign(new Error('reset'),{code:'ECONNRESET'}));await assert.rejects(reader.read());}
   else{
    if(exit==='abort')abort.abort();
    if(exit==='timeout')abort.abort(new Error('Codex upstream timed out waiting for stream data after 1800s'));
    await reader.cancel();
   }
   const outcome=events.at(-1);
   assert.equal(usage.length,0,'oversized JSON must stay bounded');
   assert.equal(outcome.phase,exit==='abort'?'cancelled':['timeout','error'].includes(exit)?'error':'unobserved',exit);
   if(exit==='timeout')assert.equal(outcome.code,'UPSTREAM_IDLE_TIMEOUT');
   else if(exit==='error')assert.equal(outcome.code,'ECONNRESET');
   else if(exit!=='abort')assert.equal(outcome.code,'OBSERVATION_LIMIT');
  }finally{close();}
 }
});
test('cancelling an observed response cancels upstream consumption',async()=>{
 let cancelled=false;
 const {e,mod}=fixture(async()=>new Response(new ReadableStream({cancel(){cancelled=true}}),{headers:{'content-type':'text/event-stream'}}));
 const close=mod.observeCodexUsage('https://codex.test/responses','a',()=>{});
 try {
  const res=await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'}});
  await res.body.cancel();assert.equal(cancelled,true);
 } finally {close();}
});
test('usage display distinguishes unreported, zero and positive cache counts',()=>{
 const e=env({modules:{'../utils.js':{fmtNum:String},'./tool-group.js':{},'../i18n.js':{t:k=>k}}});
 const {renderUsage}=e.load('web/js/stream/renderers.js');
 const session={state:{contextWindow:100,lastUsage:{prompt_tokens:10,prompt_cache_hit_tokens:5,prompt_cache_miss_tokens:5}}};
 assert.equal(renderUsage(session).cachePercent,50);
 session.state.lastUsage={prompt_tokens:10,cache_reported:false};
 assert.equal(renderUsage(session).cacheReported,false);
 session.state.lastUsage={prompt_tokens:10,cache_reported:true,prompt_cache_hit_tokens:0,prompt_cache_miss_tokens:10};
 assert.equal(renderUsage(session).cachePercent,0);assert.equal(renderUsage(session).cacheReported,true);
});

test('desktop quotas share requests by provider and ignore late results after switching or invalidation',async()=>{
 const {e,doc}=ui(),pending=[],changes=[];
 let now=1700000000000,delay;
 e.context.Date=class extends Date {static now(){return now;}};
 e.context.setTimeout=(_fn,ms)=>{delay=ms;};
 doc.documentElement.lang='en';
 doc.addEventListener('codex-quota-change',event=>changes.push(event.type));
 e.context.fetch=(url,{signal})=>new Promise(resolve=>pending.push({url,signal,
  grouped:pools=>resolve({ok:true,json:()=>({is_available:true,updatedAt:now,windows:[],pools})}),
  reply:(remaining,updatedAt=now,resetAt=null)=>resolve({ok:true,json:()=>({is_available:true,updatedAt,credits:null,windows:[{seconds:604800,remaining,resetAt}]})})
 }));
 const {syncQuota,cachedQuotaWindows,invalidateQuota,getQuotaAlertLevel,renderQuotaSection,hasQuota}=e.load('web/js/extensions/codex-quota.js');
 const panel = new El();
 function chat(provider,kind='agent',id){
  const session={id,kind,agentInfo:{provider}};
  syncQuota(session);return session;
 }
 const summary=s=>cachedQuotaWindows(s.id ? 'codex:'+s.id : s.agentInfo.provider,s.agentInfo.model);
 const status=s=>{renderQuotaSection(panel,s);return panel.children[0].children[1].textContent;};
 const tick=()=>new Promise(resolve=>setImmediate(resolve));
 assert.equal(hasQuota(chat('antigravity','antigravity')),false);
 const a=chat('codex'),b=chat('antigravity'),c=chat('codex');
 assert.deepEqual(pending.map(p=>p.url),['/api/balance?provider=codex','/api/balance?provider=antigravity']);
 pending[1].reply(76.5);await tick();
 assert.equal(cachedQuotaWindows(),'');assert.equal(cachedQuotaWindows('antigravity'),'7d 76.5%');
 renderQuotaSection(panel,a);assert.match(panel.children[0].children[0].textContent,/Codex/);
 a.agentInfo.provider='antigravity';syncQuota(a);
 renderQuotaSection(panel,a);assert.match(panel.children[0].children[0].textContent,/Antigravity/);
 pending[0].reply(8);await tick();
 assert.equal(summary(a),'7d 76.5%');assert.equal(summary(b),summary(a));
 assert.equal(summary(c),'7d 8%');assert.equal(getQuotaAlertLevel(c),'hot');assert.equal(getQuotaAlertLevel(a),'normal');
 const refresh=panel.children[1].children[1];refresh.onclick();
 assert.equal(pending[2].url,'/api/balance?provider=antigravity&refresh=1');
 const updated=now;now+=300000;
 assert.equal(status(a),'Checking…');assert.equal(cachedQuotaWindows('antigravity'),'');
 pending[2].reply(99,updated);await tick();
 assert.equal(status(b),'Quota unavailable');assert.equal(delay,60000);
 refresh.onclick();pending[3].reply(32,now,now+500);await tick();
 assert.equal(summary(a),'7d 32%');assert.equal(delay,500);
 refresh.onclick();now+=500;
 assert.equal(status(b),'Checking…');
 pending[4].reply(32,now-500,now);await tick();
 assert.equal(status(a),'Quota unavailable');assert.equal(delay,60000);
 refresh.onclick();
 a.agentInfo.model='antigravity/gemini-4-neon';syncQuota(a);
 b.agentInfo.model='antigravity/claude-opus-5-5';syncQuota(b);
 const rows=(h,w)=>[{seconds:18000,remaining:h},{seconds:604800,remaining:w}];
 pending[5].grouped({gemini:rows(49,62),claude:rows(0,7),gpt:rows(0,7)});await tick();
 assert.equal(summary(a),'5h 49% · 7d 62%');assert.equal(summary(b),'5h 0% · 7d 7%');
 a.agentInfo.model='antigravity/gpt-oss';syncQuota(a);assert.equal(summary(a),summary(b));
 assert.equal(cachedQuotaWindows('antigravity','gemini-4-neon'),'5h 49% · 7d 62%');
 a.agentInfo.model='antigravity-auto';syncQuota(a);assert.equal(status(a),'No quota for this model');assert.equal(pending.length,6);
 refresh.onclick();
 invalidateQuota();assert(pending[6].signal.aborted);pending[6].reply(99);await tick();
 assert.equal(cachedQuotaWindows('antigravity'),'');assert.equal(cachedQuotaWindows(),'');assert(changes.length>0);
 const x=chat('codex','agent','aaaa'),y=chat('codex','agent','bbbb');
 assert.deepEqual(pending.slice(7).map(p=>p.url),['/api/balance?provider=codex&session=aaaa','/api/balance?provider=codex&session=bbbb']);
 pending[8].reply(27); pending[7].reply(91); await tick();
 assert.equal(summary(x),'7d 91%'); assert.equal(summary(y),'7d 27%');
 renderQuotaSection(panel,y);assert.equal(panel.children[0].children[1].children[0].children[0].textContent,'27%');
 assert.equal(cachedQuotaWindows(),'','no implicit profile for project-wide usage');
 invalidateQuota();
});

test('request diagnostics measure UTF-8 JSON bytes and phases without inspecting content',async()=>{
 const wire=frame({input_tokens:5}),events=[];
 const {e,mod}=fixture(async()=>new Response(wire,{headers:{'content-type':'text/event-stream'}}));
 const close=mod.observeCodexUsage('https://codex.test/responses','a',()=>{},ev=>events.push(ev));
 try {
  const body=JSON.stringify({input:'私密😀'});
  const res=await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a',authorization:'SECRET'},body,method:'POST'});
  assert.equal(await res.text(),wire);
  assert.deepEqual(events.map(e=>e.phase),['request','headers','streaming','complete']);
  assert.equal(events[0].requestBytes,Buffer.byteLength(body));
  assert.equal(events.at(-1).responseBytes,Buffer.byteLength(wire));
  assert(!JSON.stringify(events).includes('私密'));assert(!JSON.stringify(events).includes('SECRET'));
 }finally{close();}
});

test('pending headers count distinct observed fetches, not streams, retries or unrelated calls',async()=>{
 const url='https://codex.test/responses',calls=[],events=[];
 const {e,mod}=fixture(()=>new Promise((resolve,reject)=>calls.push({resolve,reject})));
 const off=['a','b'].map(id=>mod.observeCodexUsage(url,id,()=>{},ev=>events.push([id,ev])));
 const send=id=>e.context.fetch(url,{headers:{session_id:id}});
 try {
  const unrelated=send('other'),a=send('a'),b=send('b');
  e.clock(112345);calls[1].resolve(new Response(frame({})));const open=await a;
  const c=send('a');calls[2].reject(Error('offline'));await assert.rejects(b,/offline/);
  calls[3].resolve(new Response(frame({})));await (await c).text();
  const d=send('b');calls[4].resolve(new Response(frame({})));await (await d).text();
  calls[0].resolve(new Response('ok'));await unrelated;await open.text();
  const phase=k=>events.filter(([,v])=>v.phase===k).map(([,v])=>v);
  assert.deepEqual(phase('request').map(v=>v.pendingHeaders),[0,1,1,0]);
  assert.deepEqual(phase('complete').map(v=>v.headersMs),[0,0,12345]);
  assert.equal(phase('error')[0].headersMs,undefined);
  assert.equal(phase('complete').at(-1).pendingHeaders,0);
 } finally {off.forEach(fn=>fn());}
});

test('diagnostic callback failures cannot affect usage, stream output or other sessions',async()=>{
 const seen=[],wire=frame({input_tokens:5});
 const {e,mod}=fixture(async()=>new Response(wire,{headers:{'content-type':'text/event-stream'}}));
 const a=mod.observeCodexUsage('https://codex.test/responses','a',()=>{throw Error('observer');},()=>{throw Error('observer');});
 const diagnostics=[];
 const b=mod.observeCodexUsage('https://codex.test/responses','b',u=>seen.push(u),event=>diagnostics.push(event.phase));
 try {
  assert.equal(await(await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'}})).text(),wire);
  assert.equal(seen.length,0);assert.deepEqual(diagnostics,[],'wrong session');
 }
 finally{a();b();}
});

test('fetch rejection and non-200 responses remain errors with sanitized diagnostic codes',async()=>{
 const original=Object.assign(new Error('net::ERR_HTTP2_PROTOCOL_ERROR PRIVATE'),{code:'UNKNOWN'}),events=[];
 let fail=true;
 const {e,mod}=fixture(async()=>{if(fail)throw original;return new Response('PRIVATE',{status:504});});
 const close=mod.observeCodexUsage('https://codex.test/responses','a',()=>{},e=>events.push(e));
 try {
  await assert.rejects(e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'}}),e=>e===original);
  assert.equal(events.at(-1).code,'ERR_HTTP2_PROTOCOL_ERROR');fail=false;
  const res=await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'}});
  assert.equal(res.status,504);assert.equal(await res.text(),'PRIVATE');assert.equal(events.at(-1).status,504);
  assert(!JSON.stringify(events).includes('PRIVATE'));
 }finally{close();}
});

test('EOF, mid-stream errors and cancellation retain transport behavior and correct outcome',async()=>{
 for(const mode of ['eof','error','cancel','terminal']){
  const events=[];let cancelled=false,controller;
  const upstream=new ReadableStream({start(c){controller=c;},cancel(){cancelled=true;}});
  const {e,mod}=fixture(async()=>new Response(upstream,{headers:{'content-type':'text/event-stream'}}));
  const close=mod.observeCodexUsage('https://codex.test/responses','a',()=>{},e=>events.push(e));
  try{
   const res=await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'}});
   const reader=res.body.getReader();
   if(mode==='cancel'){await reader.cancel();assert(cancelled);assert.equal(events.at(-1).phase,'cancelled');}
   else if(mode==='error'){const error=new Error('socket PRIVATE');controller.error(error);await assert.rejects(reader.read(),e=>e===error);assert.equal(events.at(-1).phase,'error');}
   else if(mode==='eof'){controller.close();assert((await reader.read()).done);assert.equal(events.at(-1).code,'STREAM_ENDED');}
   else{controller.enqueue(new TextEncoder().encode(frame({})));await reader.read();await reader.cancel();assert(cancelled);assert.equal(events.at(-1).phase,'complete');}
  }finally{close();}
 }
});

test('abort before response headers remains cancellation and unregister stops late diagnostics',async()=>{
 const controller=new AbortController(),events=[];let release;
 const {e,mod}=fixture(()=>new Promise((resolve,reject)=>{release=()=>reject(controller.signal.reason);}));
 const close=mod.observeCodexUsage('https://codex.test/responses','a',()=>{},e=>events.push(e));
 const pending=e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'},signal:controller.signal});
 controller.abort();release();await assert.rejects(pending);assert.equal(events.at(-1).phase,'cancelled');
 close();assert.equal(events.length,2);
});

test('a DONE marker, empty body or HTTP 200 error page cannot masquerade as Codex completion',async()=>{
 for(const [wire,headers,status] of [
  ['data: [DONE]\n\n',{'content-type':'text/event-stream'},200],
  ['<html>gateway error</html>',{'content-type':'text/html'},200],
  [null,{},204],
 ]){
  const events=[];
  const {e,mod}=fixture(async()=>new Response(wire,{headers,status}));
  const close=mod.observeCodexUsage('https://codex.test/responses','a',()=>{},ev=>events.push(ev));
  try{
   const response=await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'}});
   assert.equal(await response.text(),wire??'');
   assert.equal(events.at(-1).phase,'error');
   assert.equal(events.at(-1).code,'STREAM_ENDED');
   assert(!events.some(ev=>ev.phase==='complete'));
  }finally{close();}
 }
});

test('Codex completion is recognized from the stream even if a gateway changes its content type',async()=>{
 const wire=frame({input_tokens:5})+'data: [DONE]\n\n',events=[];
 const {e,mod}=fixture(async()=>new Response(wire,{headers:{'content-type':'text/plain'}}));
 const usage=[];
 const close=mod.observeCodexUsage('https://codex.test/responses','a',u=>usage.push(u),ev=>events.push(ev));
 try{
  const response=await e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'}});
  assert.equal(events.at(-1).phase,'headers','must wait for a terminal event before reporting success');
  assert.equal(await response.text(),wire);
  assert.equal(events.at(-1).phase,'complete');assert.equal(usage[0].input_tokens,5);
 }finally{close();}
});

test('header and idle deadlines are errors, distinct from user cancellation at every transport exit',async()=>{
 for(const [reason,code] of [
  [new Error('Codex upstream timed out waiting for response headers after 600s'),'UPSTREAM_HEADERS_TIMEOUT'],
  [new Error('Codex upstream timed out waiting for stream data after 1800s'),'UPSTREAM_IDLE_TIMEOUT'],
  [new DOMException('The operation timed out','TimeoutError'),'REQUEST_TIMEOUT'],
 ])for(const exit of ['fetch','read','eof','cancel']){
  const events=[],abort=new AbortController();let controller;
  const upstream=new ReadableStream({start(c){controller=c;}});
  const {e,mod}=fixture(async()=>{
   if(exit==='fetch'){abort.abort(reason);throw new DOMException('aborted','AbortError');}
   return new Response(upstream,{headers:{'content-type':'text/event-stream'}});
  });
  const close=mod.observeCodexUsage('https://codex.test/responses','a',()=>{},ev=>events.push(ev));
  try{
   const response=e.context.fetch('https://codex.test/responses',{headers:{session_id:'a'},signal:abort.signal});
   if(exit==='fetch')await assert.rejects(response);
   else{
    const reader=(await response).body.getReader();abort.abort(reason);
    if(exit==='cancel')await reader.cancel();
    else if(exit==='eof'){controller.close();assert((await reader.read()).done);}
    else {controller.error(new DOMException('aborted','AbortError'));await assert.rejects(reader.read());}
   }
   assert.equal(events.at(-1).phase,'error',exit);
   assert.equal(events.at(-1).code,code,exit);
  }finally{close();}
 }
});
