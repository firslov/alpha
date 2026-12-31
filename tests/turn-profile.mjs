import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {channel} from 'node:diagnostics_channel';
import {profileTurn} from '../scripts/turn-profile.mjs';
function fixture(run) {
  const bus=new EventEmitter();
  return {core:{bus},onEvent(fn){bus.on('e',fn);return ()=>bus.off('e',fn)},submit(){return run(bus,(name,payload)=>bus.emit('e',{name,payload}))}};
}
test('concurrent profiles isolate transports, retain only metrics and distinguish missing cache counts',async()=>{
  const make=n=>fixture(async(bus,emit)=>{
    bus.emit('llm:request',{});
    bus.emit('llm:chunk',{text:'secret'});
    bus.emit('llm:request',{});
    await new Promise(r=>setImmediate(r));
    channel('alpha:acp:connection').publish({ms:n,reused:false});
    channel('undici:request:create').publish({request:{origin:'http://127.0.0.2'}});
    const request={origin:n===1?'https://127.private.invalid':'https://private.invalid',path:'/secret'};
    for(const phase of ['create','headers','trailers']) channel('undici:request:'+phase).publish({request});
    emit('agent:usage',{prompt_tokens:10,prompt_cache_hit_tokens:n===1?0:undefined});
    emit('agent:response-chunk',{blocks:[{text:'secret'}]});
    for(const action of ['started','started','completed','completed'])emit('agent:tool-'+action,{rawInput:'secret'});
  });
  const rows=await Promise.all([1,2].map(n=>profileTurn(make(n),'secret')));
  rows.forEach(({report:r},i)=>{
    assert.equal(r.acp.length,1);assert.equal(r.acp[0].setupMs,i+1);assert.equal(r.http.length,1);assert(r.http[0].complete);
    assert.equal(r.usage[0].uncached,i?null:10);assert.equal(r.tools,2);assert.equal(r.incompleteTools,0);
    assert.equal(r.modelRounds,2);assert.equal(r.rounds.length,2);
    assert.notEqual(r.rounds[0].firstChunkMs,null);assert.equal(r.rounds[1].firstChunkMs,null);
    assert.notEqual(r.firstTextMs,null);assert.doesNotMatch(JSON.stringify(r),/private|secret/);
  });
});
test('release all subscriptions on rejection and reject overlapping submissions',async()=>{
  const b=fixture(async()=>{await assert.rejects(profileTurn(b,'nested'),/idle/);throw Error('cancel')});
  await assert.rejects(profileTurn(b,'test'),/cancel/);assert.deepEqual(b.core.bus.eventNames(),[]);
  await assert.rejects(profileTurn(b,'next'),/cancel/);
});
test('failure diagnostics retain status and phase without payloads or masking the rejection',async()=>{
  const error=Error('private');let report;
  const bridge=fixture((bus,emit)=>{
    const request={origin:'https://private.invalid'};
    channel('undici:request:create').publish({request});
    channel('undici:request:headers').publish({request,response:{statusCode:200}});
    channel('undici:request:error').publish({request,error});
    emit('agent:usage',{prompt_tokens:10});throw error;
  });
  await assert.rejects(profileTurn(bridge,'secret',{onFailure:r=>{report=r;throw Error('sink')}}),e=>e===error);
  assert.equal(report.stage,'usage-received');assert.equal(report.http[0].status,200);
  assert.equal(report.http[0].transportError,true);assert.doesNotMatch(JSON.stringify(report),/private|secret/);
  assert.deepEqual(bridge.core.bus.eventNames(),[]);
});
test('a delayed failure callback cannot collect events from the next turn',async()=>{
  const cancel=Error('cancel'),sink=Promise.withResolvers(),entered=Promise.withResolvers();
  let calls=0;
  const b=fixture(bus=>{bus.emit('llm:request');if(!calls++)throw cancel;});
  const first=assert.rejects(profileTurn(b,'first',{onFailure:report=>{entered.resolve(report);return sink.promise;}}),e=>e===cancel);
  const report=await entered.promise;
  try {
    const next=await profileTurn(b,'second');
    assert.equal(next.report.modelRounds,1);
    assert.equal(report.modelRounds,1);
  } finally {sink.resolve();await first;}
});
test('guard teardown reentry and preserve cancellation',async()=>{
  const cancel=Error('cancel');
  let calls=0, nested, timings=0;
  const b=fixture(()=>{if (++calls===1) throw cancel});
  b.requests={onTiming(){timings++;return ()=>timings--}};
  b.core.bus.once('removeListener',()=>{
    nested=assert.rejects(profileTurn(b,'nested'),/idle/);
    throw Error('cleanup');
  });
  await assert.rejects(profileTurn(b,'first'),err=>err===cancel);
  await nested;
  assert.equal(calls,1);
  assert.equal(timings,0);
  assert.deepEqual(b.core.bus.eventNames(),[]);
  await profileTurn(b,'next');
  assert.equal(calls,2);
});
