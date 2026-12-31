import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {BackendConnections} from '../dist/extensions/backends.js';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function fixture(t){
 const host=new AbortController(),plugin=new AbortController(),vault=new Map(),opened=[];
 const registry=new BackendConnections({signal:host.signal,secrets:{read:k=>vault.get(k)||null,write:(k,v)=>v===null?vault.delete(k):vault.set(k,v)},open:(...v)=>opened.push(v)});
 const scoped=registry.bind('test-plugin',plugin.signal);
 const server=http.createServer(async(req,res)=>{if(!await registry.handle(req,res,async r=>{let text='';for await(const c of r)text+=c;return text;})){res.writeHead(404).end();}});
 await new Promise(r=>server.listen(0,'127.0.0.1',r));const url='http://127.0.0.1:'+server.address().port;
 t.after(()=>{host.abort();server.closeAllConnections();server.close();});
 const request=(id,op,args={})=>fetch(url+'/api/backends/'+id+'/request',{method:'POST',body:JSON.stringify({op,args})});
 return {host,plugin,vault,opened,registry,scoped,url,request};
}
const adapter=(extra={})=>({label:'Work computer',online:()=>true,request:async(op,args)=>({op,args}),subscribe:async()=>{},...extra});
test('backend registration and secrets are plugin scoped; open is explicit; arbitrary local/admin operations denied',async t=>{
 const f=await fixture(t),a=f.scoped.register('machine',adapter()),other=f.registry.bind('another-plugin',new AbortController().signal),b=other.register('machine',adapter());
 assert.notEqual(a.id,b.id);f.scoped.secrets.write('login','secret');assert.equal(other.secrets.read('login'),null);assert.equal(f.scoped.secrets.read('login'),'secret');assert.match([...f.vault.keys()][0],/^[a-f0-9]{64}$/);
 assert.throws(()=>f.scoped.secrets.write('../escape','x'));assert.throws(()=>f.scoped.register('machine',adapter()),/already/);
 assert.equal((await (await fetch(f.url+'/api/backends')).json()).length,2);assert.equal(f.opened.length,0);
 assert.equal((await fetch(f.url+'/api/backends/'+a.id+'/open',{method:'POST'})).status,404);assert.equal(f.opened.length,0);
 await a.open();assert.equal(f.opened[0][0],a.id);
 for(const op of ['shell','settings','install-plugin','artifact'])assert.equal((await f.request(a.id,op)).status,400);
 assert.equal((await f.request(a.id,'permission',{sessionWide:true})).status,403);
 assert.equal((await f.request(a.id,'permission',{onceOnly:false})).status,403);
 assert.equal((await f.request(a.id,'submit',{session:'abc',query:'hello'})).status,200);
 f.plugin.abort();assert.equal((await f.request(a.id,'sessions')).status,410);assert.equal(f.registry.list().length,1);
 await assert.rejects(a.open());assert.equal(f.opened.length,1,'disabled plugin cannot open windows');
});
test('info and serialization stop at adapter revocation',async t=>{
 const f=await fixture(t);let calls=0,h;
 const a=adapter({status(){calls++;return 'online';}});Object.defineProperty(a,'label',{get(){h?.dispose();return 'name';}});
 h=f.scoped.register('first',a);const info=await fetch(`${f.url}/api/backends/${h.id}/info`);
 const second=f.scoped.register('second',adapter({async request(){return {toJSON(){second.dispose();return 'obsolete';}};}}));
 const result=await f.request(second.id,'sessions');
 assert.deepEqual([info.ok,calls,result.ok,(await result.text()).includes('obsolete')],[false,0,false,false]);
});
test('reading the request method can revoke it before dispatch',async t=>{
 const f=await fixture(t),a=adapter();let h,calls=0;
 Object.defineProperty(a,'request',{get(){h?.dispose();return async()=>{calls++;};}});
 h=f.scoped.register('machine',a);assert.equal((await f.request(h.id,'sessions')).status,410);assert.equal(calls,0);
});
test('adapter failures never return a successful status',async t=>{
 const f=await fixture(t),h=f.scoped.register('machine',adapter({async request(_,args){throw Object.assign(Error('failure'),args);}}));
 for(const status of [200,204,403,undefined])assert.equal((await f.request(h.id,'sessions',{status})).status,status===403?403:502);
});
test('revocation settles HTTP even if an adapter ignores cancellation',async t=>{
 const f=await fixture(t),started=deferred(),late=deferred();
 const entry=f.scoped.register('machine',adapter({request:()=>{started.resolve();return late.promise;}}));
 const pending=f.request(entry.id,'sessions');await started.promise;entry.dispose();let timer;
 try{const r=await Promise.race([pending,new Promise(resolve=>{timer=setTimeout(()=>resolve(null),1000);})]);assert(r && !r.ok);}
 finally{clearTimeout(timer);late.resolve([]);await pending;}
});
test('invalid backend request bodies are rejected before dispatch',async t=>{
 const f=await fixture(t),a=f.scoped.register('machine',adapter());
 for(const body of ['null','{'])assert.equal((await fetch(`${f.url}/api/backends/${a.id}/request`,{method:'POST',body})).status,400);
});
test('revocation cancels pending requests and late results cannot become successful responses',async t=>{
 const f=await fixture(t),started=deferred(),late=deferred();let signal;
 const entry=f.scoped.register('machine',adapter({request:async(_o,_a,s)=>{signal=s;started.resolve();return late.promise;}}));
 const pending=f.request(entry.id,'sessions');await started.promise;entry.dispose();assert(signal.aborted);late.resolve([{instanceId:'bad'}]);const r=await pending;assert.notEqual(r.status,200);assert(!JSON.stringify(await r.json()).includes('bad'));
 const next=f.scoped.register('machine',adapter());assert.equal(next.id,entry.id);assert.equal((await f.request(next.id,'sessions')).status,200);
});
test('disconnect and host shutdown cancel streams; bounded resources preserve preview metadata and force safe MIME',async t=>{
 const f=await fixture(t),started=deferred();let streamSignal;
 const e=f.scoped.register('machine',adapter({subscribe:async(sid,emit,signal)=>{streamSignal=signal;emit({meta:{name:'hub:replay-done'},payload:{session:sid}});started.resolve();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));},resource:async args=>({data:args.method==='HEAD'?new Uint8Array():Buffer.from('abc'),type:'text/html',size:3,version:'abc123'})}));
 const controller=new AbortController(),r=await fetch(f.url+'/api/backends/'+e.id+'/events?session=abc',{signal:controller.signal});await started.promise;const reader=r.body.getReader();let received='';while(!received.includes('replay-done')){const chunk=await reader.read();assert(!chunk.done);received+=new TextDecoder().decode(chunk.value);}assert.match(received,/replay-done/);controller.abort();await new Promise(r=>setTimeout(r,25));assert(streamSignal.aborted);
 const url=f.url+'/api/backends/'+e.id+'/resource?kind=artifact&session=abc&path=x';
 const head=await fetch(url,{method:'HEAD'});assert.equal(head.headers.get('content-length'),'3');assert.equal(head.headers.get('x-artifact-version'),'abc123');assert.match(head.headers.get('content-disposition'),/^attachment;/);assert.equal(head.headers.get('content-type'),'application/octet-stream');
 assert.equal(await (await fetch(url)).text(),'abc');f.host.abort();assert.equal(f.registry.list().length,0);assert.throws(()=>f.scoped.register('later',adapter()));
});
test('a cancelled stream releases its heartbeat before a stalled subscription returns',async t=>{
 const f=await fixture(t),late=deferred(),timers=new Set();
 const start=setInterval,stop=clearInterval;
 t.mock.method(globalThis,'setInterval',(fn,ms,...args)=>{const id=start(fn,ms,...args);if(ms===15000)timers.add(id);return id;});
 t.mock.method(globalThis,'clearInterval',id=>{timers.delete(id);stop(id);});
 let cancelled;
 const entry=f.scoped.register('machine',adapter({subscribe:async(_sid,emit,signal)=>{
  emit({text:'x'.repeat(6*1024*1024)});cancelled=signal.aborted;await late.promise;
 }}));
 try{
  const response=await fetch(f.url+'/api/backends/'+entry.id+'/events?session=abc');
  assert.equal(await response.text(),': connected\n\n');assert.equal(cancelled,true);
  assert.equal(timers.size,0,'cancel must release the live heartbeat immediately');
 }finally{late.resolve();for(const id of timers)stop(id);}
});
test('late event callbacks after disposal are harmless and cannot leak into a replacement connection',async t=>{
 const f=await fixture(t),started=deferred();let emitOld;
 const old=f.scoped.register('machine',adapter({subscribe:async(_sid,emit,signal)=>{emitOld=emit;emit({meta:{name:'old:ready'}});started.resolve();await new Promise(r=>signal.addEventListener('abort',r,{once:true}));}}));
 const stream=await fetch(f.url+'/api/backends/'+old.id+'/events?session=abc');await started.promise;const reader=stream.body.getReader();await reader.read();old.dispose();
 const replacement=f.scoped.register('machine',adapter());assert.equal(replacement.id,old.id);
 assert.doesNotThrow(()=>emitOld({meta:{name:'late:old-account'}}),'a late plugin callback must not crash the host');
 let rest='';while(true){const {value,done}=await reader.read();if(done)break;rest+=new TextDecoder().decode(value);}assert(!rest.includes('late:old-account'));assert.equal((await f.request(replacement.id,'sessions')).status,200);
});


test('listing skips a later adapter revoked by an earlier online callback',async t=>{
 const f=await fixture(t);let calls=0;
 const first=f.scoped.register('first',adapter({online(){second.dispose();return true;}}));
 const second=f.scoped.register('second',adapter({online(){calls++;throw Error('disposed');}}));
 const res=await fetch(f.url+'/api/backends');assert.equal(res.status,200);assert.equal(calls,0);
 assert.deepEqual((await res.json()).map(row=>row.id),[first.id]);
});
test('a backend revoked by its own online check cannot be listed, inspected or subscribed',async t=>{
 const f=await fixture(t);let calls=0;
 function register(){const h=f.scoped.register('machine',adapter({online(){h.dispose();return true;},async subscribe(){calls++;}}));return h.id;}
 register();const list=await (await fetch(f.url+'/api/backends')).json();
 const info=await fetch(`${f.url}/api/backends/${register()}/info`);
 const events=await fetch(`${f.url}/api/backends/${register()}/events?session=abc`);
 assert.deepEqual([list.length,info.ok,events.ok,calls],[0,false,false,0]);
});
test('revocation while reading registration metadata leaves no backend',async t=>{
 const f=await fixture(t),a=adapter();Object.defineProperty(a,'label',{get(){f.plugin.abort();return 'retired';}});
 assert.throws(()=>f.scoped.register('machine',a),{name:'AbortError'});assert.deepEqual(f.registry.list(),[]);
});
test('workspace handles cannot retarget or reopen disposed registrations',async t=>{
 const f=await fixture(t);
 const stale=f.scoped.register('retired',adapter({online(){stale.dispose();return true;}}));
 await assert.rejects(stale.open(),/unavailable/);
 assert.equal(f.opened.length,0,'revocation during online() must prevent opening a window');
 const old=f.scoped.register('machine',adapter());old.dispose();
 const replacement=f.scoped.register('machine',adapter());assert.equal(replacement.id,old.id);
 await assert.rejects(old.open(),/unavailable/);assert.equal(f.opened.length,0);
 await replacement.open();assert.equal(f.opened[0][0],replacement.id);
 const offline=f.scoped.register('offline',adapter({online:()=>false}));await assert.rejects(offline.open(),/offline/);assert.equal(f.opened.length,1);
 const other=f.registry.bind('other-plugin',new AbortController().signal).register('machine',adapter());
 await replacement.open(other.id);assert.equal(f.opened[1][0],replacement.id,'extra arguments cannot retarget a scoped handle');
});

test('owner navigation stays scoped and works after revocation without restoring remote authority',async t=>{
 const controller=new AbortController(),revealed=[];
 const registry=new BackendConnections({signal:controller.signal,reveal:(...args)=>revealed.push(args)});
 const server=http.createServer((req,res)=>registry.handle(req,res,async()=>''));await new Promise(r=>server.listen(0,'127.0.0.1',r));
 t.after(()=>{controller.abort();server.closeAllConnections();server.close();});
 const entry=registry.bind('owner-plugin',controller.signal).register('machine',adapter({managementResource:'connections',status:()=> 'unknown'}));
 const base='http://127.0.0.1:'+server.address().port+'/api/backends/'+entry.id;
 assert.equal((await(await fetch(base+'/info')).json()).status,'unknown');
 assert.equal((await fetch(base+'/owner',{method:'POST',body:JSON.stringify({plugin:'other-plugin',resource:'admin'})})).status,200);assert.deepEqual(revealed,[['owner-plugin','connections']]);
 entry.dispose();assert.equal((await fetch(base+'/owner',{method:'POST'})).status,200);assert.equal((await fetch(base+'/info')).status,410);
 assert.equal((await fetch(base.replace(entry.id,'f'.repeat(32))+'/owner',{method:'POST'})).status,410);
 const replacement=registry.bind('owner-plugin',controller.signal).register('machine',adapter());
 assert.equal(replacement.id,entry.id);
 assert.equal((await fetch(base+'/owner',{method:'POST'})).status,410);
 assert.equal(revealed.length,2,'registration without a management resource cannot inherit the old link');
});
