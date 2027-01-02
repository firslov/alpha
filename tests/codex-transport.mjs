// Only local servers, a public test certificate, fake login and controlled dispatchers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { channel } from 'node:diagnostics_channel';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChildTiming } from '../dist/request-diagnostics.js';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';
import { setTimeout as wait } from 'node:timers/promises';
import { Agent, ProxyAgent } from 'undici';
import { createPolicyFetch, registerNetworkEndpoint } from '../dist/network-policy.js';
import { CodexTransport } from '../dist/providers/codex-transport.js';
import { observeCodexUsage } from '../dist/providers/codex-usage.js';
import { startProxy } from '../node_modules/agent-sh/dist/agent/extensions/codex-provider/proxy.js';

const endpoint = 'https://chatgpt.com/backend-api/codex/responses';
const native = globalThis.fetch;
const message = { type:'message', role:'assistant', content:[{ type:'output_text', text:'回执', annotations:[] }] };
const tool = { type:'function_call', call_id:'call-a', name:'fixture', arguments:'{}' };
const result = { type:'function_call_output', call_id:'call-a', output:'ok' };
const completed = (id='r1',output=[message]) => ({ type:'response.completed', response:{
  id, status:'completed', output, usage:{input_tokens:41,output_tokens:2,input_tokens_details:{cached_tokens:32}} } });
const wire = (session='aaaa',input=['private-text']) => ({ model:'fixture', stream:true, store:false,
  prompt_cache_key:session, instructions:'fixture', input, tools:[], reasoning:{effort:'high'} });
function request(payload=wire(), controller=new AbortController(), token='FAKE_TOKEN') {
  return { method:'POST', body:JSON.stringify(payload),signal:controller.signal,headers:{
    'session_id':payload.prompt_cache_key,authorization:`Bearer ${token}`,'chatgpt-account-id':'FAKE_ACCOUNT',
    'openai-beta':'responses=experimental',originator:'fixture',accept:'text/event-stream','content-type':'application/json' } };
}
async function listen(server) { server.listen(0,'127.0.0.1'); await once(server,'listening'); return server.address().port; }
async function until(fn) { for(let i=0;i<200;i++){ if(fn())return; await wait(10); } assert.fail('local fixture timed out'); }

// A minimal server fixture for the same masked text frames as tests/remote-transport.mjs.
function accept(req,socket,onRequest) {
  const key=createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+key+'\r\n\r\n');
  const send = obj => {
    const data=Buffer.from(JSON.stringify(obj)); assert(data.length<65536);
    const head=data.length<126 ? [129,data.length] : [129,126,data.length>>8,data.length&255];
    socket.write(Buffer.concat([Buffer.from(head),data]));
  };
  let pending=Buffer.alloc(0);
  socket.on('data',chunk=>{
    pending=Buffer.concat([pending,chunk]);
    while(pending.length>=2){
      const opcode=pending[0]&15; let size=pending[1]&127,pos=2;
      if(size===126){if(pending.length<4)return;size=pending.readUInt16BE(2);pos=4;}
      if(size===127){if(pending.length<10)return;size=Number(pending.readBigUInt64BE(2));pos=10;}
      if(pending.length<pos+4+size)return;
      assert(pending[1]&128);
      const mask=pending.subarray(pos,pos+4),data=Buffer.from(pending.subarray(pos+4,pos+4+size));
      pending=pending.subarray(pos+4+size);
      for(let i=0;i<size;i++)data[i]^=mask[i%4];
      if(opcode===8)return socket.end(Buffer.from([136,0]));
      if(opcode===9)socket.write(Buffer.from([138,0]));
      if(opcode===1)onRequest(JSON.parse(data),send,socket);
    }
  });
}
async function fixture(t,opts={}) {
  const cert=fs.readFileSync(new URL('./fixtures/codex-http2/cert.pem',import.meta.url));
  const key=fs.readFileSync(new URL('./fixtures/codex-http2/key.pem',import.meta.url));
  const sockets=new Set();
  const watch=s=>{sockets.add(s);s.on('error',()=>{});s.on('close',()=>sockets.delete(s));};
  const f={ upgrades:[], posts:[], frames:[], tunnels:[], policy:{proxyEnabled:true,sessions:{}}, legacy:0,
    reply:(_body,send)=>send(completed()), code:0, events:[], usage:[] };
  const server=https.createServer({cert,key,ALPNProtocols:['http/1.1']},async(req,res)=>{
    let body=''; for await (const part of req)body+=part;
    assert.equal(req.httpVersion,'1.1'); assert.equal(req.method,'POST');
    f.posts.push(JSON.parse(body));
    res.writeHead(200,{'content-type':'text/event-stream'}).end(`data: ${JSON.stringify(completed())}\n\n`);
  });
  server.on('connection',watch);
  server.on('upgrade',(req,socket)=>{
    watch(socket);f.upgrades.push(req.headers);
    if(f.code===-1){f.pendingHandshake=socket;return;}
    if(f.code)return socket.end(`HTTP/1.1 ${f.code} Refused\r\nContent-Length: 0\r\nRetry-After: 7\r\n\r\n`);
    accept(req,socket,(body,send,s)=>{f.frames.push(body);f.reply(body,send,s);});
  });
  const port=await listen(server);
  const direct=new Agent({ allowH2:false,connect:(_opts,cb)=>{
    const s=tls.connect({host:'127.0.0.1',port,servername:'codex-fixture.invalid',ca:cert,ALPNProtocols:['http/1.1']});
    const error=e=>cb(e,null);s.once('error',error);s.once('secureConnect',()=>{s.off('error',error);cb(null,s);});
  }});
  const proxy=http.createServer();proxy.on('connection',watch);
  proxy.on('connect',(req,client)=>{
    f.tunnels.push(req.url);
    if(opts.denyProxy)return client.end('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n');
    const upstream=net.connect(port,'127.0.0.1',()=>{
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');client.pipe(upstream).pipe(client);
    });watch(upstream);
  });
  const proxyPort=await listen(proxy);
  const environmentProxy=opts.env ? new ProxyAgent({uri:`http://127.0.0.1:${proxyPort}`,
    requestTls:{ca:cert,checkServerIdentity:(_,certificate)=>tls.checkServerIdentity('codex-fixture.invalid',certificate)} }) : undefined;
  const instrumented=direct.compose(dispatch=>(options,handler)=>{
    if(options.method==='POST') f.deadlines=[options.headersTimeout,options.bodyTimeout];
    return dispatch(options,handler);
  });
  const nodeFetch=(url,init)=>{
    if(new URL(url).hostname==='127.0.0.1')return native(url,{...init,dispatcher:undefined});
    assert.equal(url,endpoint);assert(init.dispatcher);return native(url,init);
  };
  const original=(url,init)=>{
    if(new URL(url).hostname==='127.0.0.1')return native(url,init);
    f.legacy++;if(f.legacyError)throw f.legacyError;
    if(f.original)return f.original(init);
    return Promise.resolve(new Response('original'));
  };
  const transport=new CodexTransport({nodeFetch,direct:instrumented,environmentProxy,mode:opts.mode??'auto',resolveProxy:async url=>{
    assert.equal(url,endpoint);if(opts.env)assert.fail('environment must win over system');
    return opts.denyProxy?`PROXY 127.0.0.1:${proxyPort}; DIRECT`:opts.pac??'DIRECT';
  }});
  const off=registerNetworkEndpoint(endpoint,'aaaa');f.dispose=off;
  globalThis.fetch=createPolicyFetch(original,nodeFetch,()=>f.policy,transport);
  const stop=observeCodexUsage(endpoint,'aaaa',u=>f.usage.push(u),e=>f.events.push(e),opts.priority?()=>'fixture':undefined);
  t.after(async()=>{
    stop();off();globalThis.fetch=native;
    for(const s of sockets)s.destroy();proxy.close();server.close();
    await Promise.all([direct.destroy(),environmentProxy?.destroy()]);
  });
  f.run=(payload,signal,token)=>fetch(endpoint,request(payload,signal,token));
  return f;
}

test('real agent-sh loopback → Responses WS → SSE, prior tool output and usage are preserved', {timeout:10000}, async t=>{
  const f=await fixture(t,{priority:true});
  const proxy=await startProxy({secret:'local',upstreamURL:endpoint,originator:'fixture',getCredentials:async()=>({access:'FAKE_TOKEN',accountId:'FAKE_ACCOUNT'})});
  t.after(()=>proxy.close());
  const messages=[{role:'user',content:'private-text'.repeat(10000)}];
  const run=async()=> (await native(proxy.baseURL+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local','x-agent-sh-session':'aaaa'},
    body:JSON.stringify({stream:true,model:'fixture',messages})})).text();
  f.reply=(_,send)=>{
    send({type:'response.output_item.added',item:tool,output_index:0});
    send({type:'response.output_item.done',item:tool,output_index:0});
    send(completed('r1',[tool]));
  };
  const first=await run();assert.match(first,/call-a/);assert.match(first,/\[DONE\]/);
  messages.push({role:'assistant',tool_calls:[{id:'call-a',function:{name:'fixture',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'call-a',content:'ok'});
  f.reply=(_,send)=>{send({type:'response.output_text.delta',delta:'回执'});send(completed('r2'));};
  const second=await run();assert.match(second,/回执/);assert.match(second,/\[DONE\]/);
  assert.equal(f.upgrades.length,1);assert.equal(f.posts.length,0);
  assert.equal(f.upgrades[0]['openai-beta'],'responses_websockets=2026-02-06');
  assert.equal(f.upgrades[0].authorization,'Bearer FAKE_TOKEN');assert.equal(f.upgrades[0].cookie,undefined);
  assert.equal(f.frames[0].type,'response.create');assert.equal(f.frames[0].service_tier,'priority');
  assert.deepEqual(f.frames[1].input,[result]);assert.equal(f.frames[1].previous_response_id,'r1');
  const completedEvents=f.events.filter(e=>e.phase==='complete');
  assert.equal(completedEvents.length,2);assert.equal(f.usage.length,2);
  const [a,b]=completedEvents;assert.equal(a.transport,'websocket');assert.equal(a.upgradeStatus,101);
  assert.equal(a.activeHeaders,0);assert.equal(a.headerLimit,4);
  assert.equal(b.incremental,true);assert.equal(b.wsReused,true);assert(b.wireBytes<b.requestBytes/100);
  assert.equal(b.cachedTokens,32);assert(b.firstTextMs>=0);assert.doesNotMatch(JSON.stringify(f.events),/FAKE|private-text|call-a|回执/);
  t.diagnostic(`JSON bytes (second request): full=${b.requestBytes} incremental=${b.wireBytes}`);
});

test('encrypted reasoning and image items survive continuation; changed reasoning forces a full request',async t=>{
  const f=await fixture(t);
  const reasoning={type:'reasoning',id:'reason',encrypted_content:'opaque-fixture',summary:[]};
  const image={type:'message',role:'user',content:[{type:'input_image',image_url:'data:image/png;base64,AAAA',detail:'auto'}]};
  f.reply=(_,send)=>{send({type:'response.output_item.done',output_index:0,item:reasoning});
    send({type:'response.output_item.done',output_index:1,item:message});send(completed('r1',[]));};
  await (await f.run()).text();
  await (await f.run(wire('aaaa',['private-text',reasoning,message,image]))).text();
  assert.equal(f.frames[1].previous_response_id,'r1');assert.deepEqual(f.frames[1].input,[image]);
  await (await f.run()).text();
  const changed=wire('aaaa',['private-text',{...reasoning,encrypted_content:'changed'},message,image]);
  await (await f.run(changed)).text();assert.equal(f.frames[3].previous_response_id,undefined);
  assert.deepEqual(f.frames[3].input,changed.input);assert.doesNotMatch(JSON.stringify(f.events),/opaque-fixture|image\/png/);
});

test('HTTP/1.1 CONNECT on upgrade rejection, 426 disables future upgrades; direct policy and child are isolated',async t=>{
  const f=await fixture(t,{env:true});f.code=426;
  for(let i=0;i<2;i++)assert.match(await (await f.run()).text(),/completed/);
  assert.equal(f.upgrades.length,1);assert.equal(f.posts.length,2);assert.equal(f.legacy,0);
  assert.equal(f.events.at(-1).fallback,'upgrade');assert.equal(f.events.at(-1).transport,'undici');
  assert(f.tunnels.length>=2 && f.tunnels.every(s=>s==='chatgpt.com:443'));
  const n=f.tunnels.length;f.code=0;f.policy.sessions.aaaa=false;
  await (await f.run()).text();await (await f.run(wire('aaaa:subagent:s1'))).text();
  assert.equal(f.tunnels.length,n);assert.equal(f.upgrades.length,3);assert.equal(f.upgrades[2].session_id,'aaaa:subagent:s1');
  await (await f.run(wire(),undefined,'TOKEN_CHANGED')).text();assert.equal(f.upgrades.length,4);
  assert.equal(f.frames.at(-1).previous_response_id,undefined);
});

test('426 retains an active child fallback but releases idle child entries without resetting the owner',async t=>{
  const f=await fixture(t);f.code=426;
  t.mock.timers.enable({apis:['setTimeout']});
  const send=async id=>assert.match(await (await f.run(wire(id))).text(),/response.completed/);
  const ids=['aaaa','aaaa:subagent:sa1','aaaa:subagent:s2','aaaa:subagent:sync-3'];
  for(const id of ids)await send(id);
  t.mock.timers.tick(240_000);
  await send(ids[1]);assert.equal(f.upgrades.length,4);
  t.mock.timers.tick(121_000);f.code=0;
  for(const id of ids)await send(id);
  assert.deepEqual(f.upgrades.slice(4).map(h=>h.session_id),ids.slice(2));
  assert.deepEqual(f.frames.map(frame=>frame.prompt_cache_key),ids.slice(2));
  assert.equal(f.posts.length,7);
});

test('missing previous_response_id explicitly rejected before output falls back once with entire input',async t=>{
  const f=await fixture(t);await (await f.run()).text();
  f.reply=(_,send)=>send({type:'error',status:400,error:{code:'previous_response_not_found'}});
  const next=wire('aaaa',['private-text',message,'next']);
  assert.match(await (await f.run(next)).text(),/completed/);assert.equal(f.frames[1].previous_response_id,'r1');
  assert.deepEqual(f.posts,[next]);assert.equal(f.events.at(-1).fallback,'previous');assert.equal(f.events.at(-1).transport,'undici');
});

test('ambiguous disconnect does not inline-replay and cools down; partial tool stream is terminal',async t=>{
  const f=await fixture(t);
  f.reply=(_,send,socket)=>{send({type:'response.output_item.added',item:tool,output_index:0});f.active=socket;};
  const reader=(await f.run()).body.getReader();assert.match(Buffer.from((await reader.read()).value).toString(),/call-a/);
  f.active.destroy();await assert.rejects(reader.read(),/before completion/);
  assert.equal(f.events.at(-1).phase,'error');assert.equal(f.posts.length,0);
  await (await f.run()).text();assert.equal(f.frames.length,1);assert.equal(f.posts.length,1);assert.equal(f.events.at(-1).fallback,'cooldown');
  f.reply=(_,__,s)=>s.destroy();await assert.rejects(f.run(wire('aaaa:subagent:s1')),/before completion/);
  assert.equal(f.posts.length,1);
});

test('parallel requests use separate lanes; cancelling or retiring the owner closes only its active socket',async t=>{
  const f=await fixture(t);const ac=new AbortController();f.reply=()=>{};
  const active=f.run(wire(),ac);await until(()=>f.frames.length===1);
  await (await f.run()).text();assert.equal(f.posts.length,1);assert.equal(f.events.at(-1).fallback,'busy');
  ac.abort();await assert.rejects(active,{name:'AbortError'});
  const second=f.run();await until(()=>f.frames.length===2);f.dispose();await assert.rejects(second);
  assert.equal(await (await f.run()).text(),'original');assert.equal(f.posts.length,1);
});

test('auth and rate-limit upgrade rejections do not create another POST; handshake cancellation stops immediately',async t=>{
  const f=await fixture(t);
  for(const code of [401,429]){
    const before=f.upgrades.length;
    f.code=code;const r=await f.run();assert.equal(r.status,code);assert.equal(r.headers.get('retry-after'),'7');
    assert.equal(f.upgrades.length,before+1,`no transparent repeat of a ${code} handshake`);
  }
  f.code=-1;const ac=new AbortController();const blocked=f.run(wire('aaaa:compact'),ac);
  await until(()=>f.pendingHandshake);
  assert.equal(f.upgrades.length,3);assert.equal(f.upgrades.at(-1).session_id,'aaaa:compact');
  ac.abort();await assert.rejects(blocked,{name:'AbortError'});
  await until(()=>f.pendingHandshake.destroyed);
  assert.equal(f.posts.length,0);assert.equal(f.legacy,0);
});

test('child timing reflects the refreshed WS request, not the original 401', {timeout:10000}, async t=>{
  const f=await fixture(t);f.code=401;
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'alpha-child-refresh-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const timing=new ChildTiming(dir,'aaaa','s1',()=>{}), session='aaaa:subagent:s1';
  timing.queue();const attempt=timing.start();
  t.after(observeCodexUsage(endpoint,session,()=>{},timing.observe()));
  const proxy=await startProxy({secret:'local',upstreamURL:endpoint,originator:'fixture',
    getCredentials:async()=>({access:'old',accountId:'fixture'}),
    refreshCredentials:async()=>{f.code=0;return {access:'new',accountId:'fixture'};}});
  t.after(()=>proxy.close());
  const r=await native(proxy.baseURL+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local','x-agent-sh-session':session},
    body:JSON.stringify({stream:true,model:'fixture',messages:[{role:'user',content:'hello'}]})});
  assert.match(await r.text(),/\[DONE\]/);timing.end(attempt,'ended');timing.finish();
  assert.deepEqual(f.upgrades.map(h=>h.authorization),['Bearer old','Bearer new']);
  assert.equal(f.posts.length,0);assert.equal(f.frames.length,1);
  const row=JSON.parse(fs.readFileSync(path.join(dir,'child-timing.jsonl'),'utf8'));
  assert.deepEqual([row.outcome,row.transport,row.status,row.code],['ended','websocket',200,undefined]);
});

test('PAC rejection never bypasses a proxy; unknown route retains the original transport',async t=>{
  const f=await fixture(t,{denyProxy:true});await assert.rejects(f.run());assert(f.tunnels.length>0);
  assert.equal(f.upgrades.length+f.posts.length,0);assert.equal(f.legacy,0);
  assert.equal(await (await f.run()).text(),'original');
  const before=f.tunnels.length;
  f.legacyError=Error('net::ERR_HTTP2_PROTOCOL_ERROR');
  await assert.rejects(f.run(),/ERR_HTTP2_PROTOCOL_ERROR/);assert.equal(f.tunnels.length,before);
  await assert.rejects(f.run(),/fetch failed/);assert.equal(f.tunnels.length,before+1);
  assert.equal(f.legacy,2);assert.equal(f.upgrades.length+f.posts.length,0);
});

test('unsupported PAC and unregistered, custom, or unauthenticated requests retain original fetch',async t=>{
  const f=await fixture(t,{pac:'SOCKS4 127.0.0.1:1; DIRECT'});
  assert.equal(await (await f.run()).text(),'original');assert.equal(f.events.at(-1).fallback,'policy');
  await f.run(wire('other'));const init=request();delete init.headers.authorization;
  await fetch(endpoint,init);await fetch(endpoint+'?custom',request());
  assert.equal(f.legacy,4);assert.equal(f.upgrades.length+f.posts.length,0);
});

test('rotate an aging Responses socket between turns only, with a full first frame and no replay',async t=>{
  const f=await fixture(t);
  let now=100;
  t.mock.method(performance,'now',()=>now);
  await (await f.run()).text();
  now+=44*60_000;
  let finish;
  f.reply=(_,send)=>{send({type:'response.created',response:{id:'r2'}});finish=()=>send(completed('r2'));};
  const input=['private-text',message,'next'];
  const active=await f.run(wire('aaaa',input));
  assert.equal(f.upgrades.length,1);assert.equal(f.frames[1].previous_response_id,'r1');
  now+=60_000; // The threshold passes while a response is still active.
  finish();assert.match(await active.text(),/response.completed/);
  f.reply=(_,send)=>send(completed('r3'));
  const next=wire('aaaa',[...input,message,'after']);
  await (await f.run(next)).text();
  assert.equal(f.upgrades.length,2);assert.equal(f.frames.length,3);assert.equal(f.posts.length,0);
  assert.deepEqual(f.frames[2],{type:'response.create',...next});
  assert.equal(f.events.at(-1).wsReconnect,true);assert.equal(f.events.at(-1).wsReused,false);
  await (await f.run(wire('aaaa',[...next.input,message,'later']))).text();
  assert.equal(f.frames.length,4);assert.equal(f.frames[3].previous_response_id,'r3');
  assert.equal(f.upgrades.length,2);assert.equal(f.posts.length,0);
});

test('a server WS connection limit is retryable by the kernel; no direct replay or reopening during cooldown',async t=>{
  const f=await fixture(t);
  f.reply=(_,send)=>send({type:'error',error:{code:'websocket_connection_limit_reached'},headers:{'retry-after':5}});
  const rejected=await f.run();assert.equal(rejected.status,503);assert.equal(rejected.headers.get('retry-after'),'5');
  assert.equal(f.posts.length,0);assert.equal(f.frames.length,1);
  await (await f.run()).text();assert.equal(f.upgrades.length,1);assert.deepEqual(f.posts,[wire()]);
  assert.equal(f.events.at(-1).fallback,'cooldown');
});

test('rate-limit telemetry after completion never becomes output or invalidates the connection',async t=>{
  const f=await fixture(t);
  const opened=channel('undici:websocket:open');
  let notices=0;
  const listen=({websocket})=>websocket.addEventListener('message',e=>{if(JSON.parse(e.data).type==='codex.rate_limits')notices++;});
  opened.subscribe(listen);t.after(()=>{opened.unsubscribe(listen);});
  f.reply=(_,send)=>{send(completed());send({type:'codex.rate_limits',rate_limits:{}});};
  const first=await (await f.run()).text();assert.doesNotMatch(first,/rate_limits/);
  await until(()=>notices===1);
  const second=await (await f.run(wire('aaaa',['private-text',message,'next']))).text();
  assert.match(second,/response.completed/);assert.equal(f.upgrades.length,1);assert.equal(f.frames[1].previous_response_id,'r1');
});

test('consumer cancellation releases a live WS without penalizing the next request',async t=>{
  const f=await fixture(t);
  f.reply=(_,send)=>send({type:'response.output_text.delta',delta:'partial'});
  const active=await f.run();await active.body.cancel();
  assert.equal(f.events.at(-1).phase,'cancelled');
  f.reply=(_,send)=>send(completed());
  await (await f.run()).text();assert.equal(f.posts.length,0);assert.equal(f.upgrades.length,2);
  assert.equal(f.events.at(-1).wsReconnect,true);
});

test('a connection limit after streaming starts cools down WS without replaying partial output',async t=>{
  const f=await fixture(t);
  f.reply=(_,send)=>{
    send({type:'response.created',response:{id:'r1',status:'in_progress'}});
    send({type:'response.output_text.delta',delta:'partial'});
    send({type:'error',error:{code:'websocket_connection_limit_reached'}});
  };
  const text=await (await f.run()).text();assert.match(text,/partial/);assert.match(text,/websocket_connection_limit_reached/);
  assert.equal(f.events.at(-1).phase,'error');assert.equal(f.posts.length,0);
  await (await f.run()).text();assert.equal(f.upgrades.length,1);assert.deepEqual(f.posts,[wire()]);
  assert.equal(f.events.at(-1).fallback,'cooldown');
});

test('legacy keeps the original route and honours final owner disposal without cancelling a shared registration',async t=>{
  const f=await fixture(t,{mode:'legacy'});
  const other=registerNetworkEndpoint(endpoint,'aaaa');t.after(other);
  const ac=new AbortController();let seen;
  f.original=({signal})=>new Promise((_,reject)=>{seen=signal;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});});
  const pending=f.run(wire(),ac);assert.equal(f.legacy,1);
  f.dispose();assert.equal(seen.aborted,false);other();assert.equal(seen.aborted,true);assert.equal(ac.signal.aborted,false);
  await assert.rejects(pending,{name:'AbortError'});assert.equal(f.posts.length+f.upgrades.length,0);
});

test('late cancellation of a completed but unread body cannot close a newer request on the same socket',async t=>{
  const f=await fixture(t);
  const first=await f.run();
  f.reply=(_,send)=>{f.finish=send;};
  const second=f.run().then(r=>r.text()).catch(e=>e);
  await until(()=>f.finish);await first.body.cancel();f.finish(completed('r2'));
  assert.match(await second,/r2/);assert.equal(f.upgrades.length,1);
});

test('WS quota error preserves retry-after and a server cancellation is not a completed response',async t=>{
  const f=await fixture(t);
  f.reply=(_,send)=>send({type:'error',status:429,headers:{'Retry-After':'35'},error:{message:'limited'}});
  const limited=await f.run();assert.equal(limited.status,429);assert.equal(limited.headers.get('retry-after'),'35');
  f.reply=(_,send)=>send({type:'response.cancelled',response:{status:'cancelled'}});
  const ac=new AbortController(); const timer=setTimeout(()=>ac.abort(),1000);
  try {assert.match(await (await f.run(wire('aaaa:subagent:s2'),ac)).text(),/response.failed/);} finally {clearTimeout(timer);}
  assert.equal(f.posts.length,0);
});

test('non-append history, changed options or incompatible outputs never reuse an anchor; connection loss resets it',async t=>{
  const f=await fixture(t);
  const opened=channel('undici:websocket:open');
  let client; const remember=ev=>{client=ev.websocket;};
  opened.subscribe(remember); t.after(()=>{opened.unsubscribe(remember);});
  const next=['private-text',message,'next'];
  const changed=[wire('aaaa',['other',message,'next']),wire('aaaa',['private-text','no assistant']),
    {...wire('aaaa',next),tools:[{name:'new'}]}, {...wire('aaaa',next),service_tier:'priority'},
    {...wire('aaaa',next),instructions:'changed'}, {...wire('aaaa',next),reasoning:{effort:'low'}}];
  for(const payload of changed){
    await (await f.run()).text();await (await f.run(payload)).text();
    assert.deepEqual(f.frames.at(-1).input,payload.input);assert.equal(f.frames.at(-1).previous_response_id,undefined);
  }
  f.reply=(_,send)=>{send({type:'response.output_item.done',item:tool,output_index:0});send(completed());};
  await (await f.run()).text();await (await f.run(wire('aaaa',next))).text();assert.equal(f.frames.at(-1).previous_response_id,undefined);
  f.reply=(_,send,s)=>{send(completed('last'));f.serverSocket=s;};
  await (await f.run()).text();f.serverSocket.destroy();await until(()=>client?.readyState===3);
  await (await f.run(wire('aaaa',next))).text();assert.equal(f.frames.at(-1).previous_response_id,undefined);
  assert.equal(f.events.at(-1).wsReconnect,true);assert.equal(f.upgrades.length,2);
});

test('HTTP/1.1 keeps kernel deadlines, bypasses WS and transmits the complete body',async t=>{
  const f=await fixture(t,{mode:'http1'});
  await (await f.run()).text();assert.deepEqual(f.posts,[wire()]);assert.equal(f.upgrades.length,0);
  assert.equal(f.events.at(-1).alpn,'http/1.1');assert.deepEqual(f.deadlines,[0,0]);
});

test('a kernel header deadline cools down WS, unlike user cancellation',async t=>{
  const f=await fixture(t);f.reply=()=>{};
  const ac=new AbortController();const active=f.run(wire(),ac);
  await until(()=>f.frames.length===1);ac.abort(Error('Codex upstream timed out waiting for response headers after 1s'));
  await assert.rejects(active,/timed out/);assert.equal(f.events.at(-1).code,'UPSTREAM_HEADERS_TIMEOUT');
  f.reply=(_,send)=>send(completed());await (await f.run()).text();
  assert.equal(f.frames.length,1);assert.equal(f.posts.length,1);assert.equal(f.events.at(-1).fallback,'cooldown');
});

test('actual proxy only marks a disconnect retryable before any text or tool chunks', {timeout:10000}, async t=>{
  const f=await fixture(t);
  const proxy=await startProxy({secret:'local',upstreamURL:endpoint,originator:'fixture',getCredentials:async()=>({access:'FAKE_TOKEN',accountId:'FAKE_ACCOUNT'})});
  t.after(()=>proxy.close());
  for(const [i,event] of [null,{type:'response.output_text.delta',delta:'some text'},
    {type:'response.output_item.added',output_index:0,item:tool}].entries()){
    f.reply=(_,send,socket)=>{if(event)send(event);f.current=socket;if(!event)socket.destroy();};
    const r=await native(proxy.baseURL+'/chat/completions',{method:'POST',headers:{authorization:'Bearer local','x-agent-sh-session':`aaaa:subagent:s${i}`},
      body:JSON.stringify({stream:true,model:'fixture',messages:[{role:'user',content:'hello'}]})});
    let text='';
    for await(const chunk of r.body){
      text+=Buffer.from(chunk).toString();
      if(event && text.includes(i===1?'some text':'call-a'))f.current.destroy();
    }
    const error=text.split('\n').filter(s=>s.startsWith('data: {')).map(s=>JSON.parse(s.slice(6))).find(e=>e.error)?.error;
    assert.equal(error?.retryable,!event);assert.equal(error.partial,!!event);assert.doesNotMatch(text,/\[DONE\]/);
  }
  assert.equal(f.posts.length,0);assert.equal(f.frames.length,3);
});

for(const mode of ['auto','http1','refused']) test(`four concurrent children keep isolated histories and diagnostics: ${mode}`,async t=>{
  const f=await fixture(t,{mode:mode==='refused'?'auto':mode});
  if(mode==='refused')f.code=426;
  f.reply=(body,send)=>send(completed(body.prompt_cache_key));
  const rows=[];
  const sessions=Array.from({length:4},(_,i)=>`aaaa:subagent:s${i+1}`);
  for(const id of sessions) t.after(observeCodexUsage(endpoint,id,()=>{},e=>{if(e.phase==='complete')rows.push(e);}));
  for(const tail of [[],[message,'next']]) await Promise.all(sessions.map(async id=>{
    const r=await f.run(wire(id,[id.repeat(6000),...tail]));assert.match(await r.text(),/response.completed/);
  }));
  assert.equal(f.events.length,0);assert.equal(rows.length,8);assert.equal(f.legacy,0);
  assert.equal(f.upgrades.length,mode==='http1'?0:4);assert.equal(f.posts.length,mode==='auto'?0:8);
  assert.equal(rows.filter(e=>e.fallback==='upgrade').length,mode==='refused'?8:0);
  assert.equal(rows.filter(e=>e.wsReused&&e.incremental).length,mode==='auto'?4:0);
  for(const frame of f.frames.slice(4)){
    assert.equal(frame.previous_response_id,frame.prompt_cache_key);assert.deepEqual(frame.input,['next']);
  }
  assert.deepEqual(rows.slice(0,4).map(e=>e.activeHeaders).sort(),[0,1,2,3]);
  const bytes=rows.reduce((n,e)=>n+e.wireBytes,0);
  const times=rows.map(e=>e.headersMs).sort((a,b)=>a-b);assert(times.every(Number.isFinite));
  t.diagnostic(`${mode}: ${rows.length}/8 completed, JSON bytes=${bytes}, local median headers/first event=${(times[3]+times[4])/2}ms`);
});

test('adaptive gate shrinks after network failure, removes a cancelled waiter and grows after healthy headers',async t=>{
  const pending=[];const network=()=>new Promise((resolve,reject)=>pending.push({resolve,reject}));
  const direct=new Agent();t.after(()=>direct.destroy());
  const client=new CodexTransport({mode:'http1',nodeFetch:network,direct});
  const off=registerNetworkEndpoint(endpoint,'aaaa');t.after(off);
  const run=createPolicyFetch(network,network,()=>({proxyEnabled:false,sessions:{}}),client);
  const controls=Array.from({length:16},()=>new AbortController());
  const tasks=controls.map(c=>run(endpoint,request(wire(),c)).then(r=>r.status,err=>err.name));
  await until(()=>pending.length===4);controls[5].abort();assert.equal(await tasks[5],'AbortError');
  pending[0].reject(Error('fixture'));assert.equal(await tasks[0],'Error');
  for(let i=1;i<3;i++){pending[i].resolve(new Response('ok'));await tasks[i];}
  await until(()=>pending.length===5);await wait(5);assert.equal(pending.length,5); // two active
  pending[3].resolve(new Response('',{status:429}));assert.equal(await tasks[3],429);
  await wait(5);assert.equal(pending.length,5); // one active, no new grant
  for(let i=4;i<8;i++){
    await until(()=>pending[i]);assert.equal(pending.length,i+1);pending[i].resolve(new Response('ok'));
  }
  await until(()=>pending.length===10); // four healthy admissions restore two grants
  for(let i=8;i<15;i++){await until(()=>pending[i]);pending[i].resolve(new Response('ok'));}
  assert.equal((await Promise.all(tasks)).filter(x=>x===200).length,13);
});
