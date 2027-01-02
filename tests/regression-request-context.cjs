const test = require('node:test');
const assert = require('node:assert/strict');
const { env, fs, path, Res, Bridge } = require('./harness.cjs');
const { EventEmitter } = require('node:events');
const tools = [{ type: 'function', function: { name: 'read_file' } }];
const image = (size, fill = 1) => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + Buffer.alloc(size, fill).toString('base64'), detail: 'high' } });
const reference = part => JSON.parse(part.text.match(/preserved at (".*?")\. To/s)[1]);
function fixture() { const e = env(); return { e, uploads: path.join(e.dir, 'uploads'), ...e.load('src/image-context.ts') }; }

test('within a turn historical images are bounded newest first, with lossless references and unchanged history', () => {
  const x = fixture(), older = image(300, 1), recent = image(300, 2);
  const input = { tools, messages: [
    { role: 'user', content: 'inspect' },
    { role: 'tool', tool_call_id: 'old', content: [{ type: 'text', text: 'useful caption' }, older] },
    { role: 'assistant', content: 'inspected' },
    { role: 'tool', tool_call_id: 'recent', content: [recent] },
    { role: 'assistant', content: 'inspected again' },

  ] };
  const before = JSON.stringify(input), out = x.imageContext(input, x.uploads, 'session-a', 450);
  assert.equal(JSON.stringify(input), before);
  assert.equal(out.messages[3].content[0], recent);
  assert.equal(out.messages[1].content[0].text, 'useful caption');
  assert.equal(out.messages[1].tool_call_id, 'old');
  const file = reference(out.messages[1].content[1]);
  assert.deepEqual(fs.readFileSync(file), Buffer.alloc(300, 1));
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.readdirSync(x.uploads).length, 1);
  assert.equal(JSON.stringify(x.imageContext(input, x.uploads, 'session-a', 450)), JSON.stringify(out));
  assert.equal(fs.readdirSync(x.uploads).length, 1, 'repeated sends reuse the same file');
});

test('fresh input, fresh tool images and current user attachments are never removed', () => {
  const x = fixture(), img = image(500), messages = [
    { role: 'user', content: [img] }, { role: 'assistant', content: 'reading' },
    { role: 'tool', content: [img] },
  ];
  const input = { tools, messages };
  assert.equal(x.imageContext(input, x.uploads, 'a', 0), input);
  assert.equal(x.imageContext({ tools, messages: [{ role: 'user', content: [img] }] }, x.uploads, 'a', 0).messages[0].content[0], img);
  assert(!fs.existsSync(x.uploads));
});

test('unreadable images and requests without read_file retain their original input', () => {
  const x = fixture();
  for (const img of [image(5 * 1024 * 1024 + 1), { type: 'image_url', image_url: 'https://example.invalid/image.png' }, { type: 'image_url', image_url: 'data:image/png;base64,broken!' }]) {
    const input = { tools, messages: [{ role: 'tool', content: [img] }, { role: 'assistant', content: 'ok' }] };
    assert.equal(x.imageContext(input, x.uploads, 'a', 0), input);
  }
  const input = { messages: [{ role: 'tool', content: [image(50)] }, { role: 'assistant', content: 'ok' }] };
  assert.equal(x.imageContext(input, x.uploads, 'a', 0), input);
  assert.equal(x.imageContext({ ...input, tools }, x.uploads, '../escape', 0).messages, input.messages);
});

test('storage failures or corrupt cached references preserve the original image', () => {
  const x = fixture(), input = { tools, messages: [{ role: 'tool', content: [image(50)] }, { role: 'assistant', content: 'ok' }] };
  const out = x.imageContext(input, x.uploads, 'a', 0), file = reference(out.messages[0].content[0]);
  fs.writeFileSync(file, 'corrupt');
  assert.equal(x.imageContext(input, x.uploads, 'a', 0), input);
  const blocked = path.join(x.e.dir, 'not-a-directory'); fs.writeFileSync(blocked, 'x');
  assert.equal(x.imageContext(input, blocked, 'a', 0), input);
});

test('shared client guard preserves binding, streaming, cancellation, options and complete calls', async () => {
  const x = fixture(), calls = [], stream = { [Symbol.asyncIterator]: async function* () {} };
  const client = { id: 1, stream(o) { calls.push([this.id, o]); return stream; }, complete(o) { calls.push([this.id, o]); return Promise.resolve('ok'); } };
  const controller = new AbortController();
  const input = { tools, signal: controller.signal, max_tokens: 32, headers: { session_id: 'a' }, messages: [
    { role: 'tool', content: [image(2 * 1024 * 1024)] }, { role: 'assistant', content: 'ok' },
  ] };
  x.guardImageContext(client, x.uploads, 'a'); const wrapped = client.stream; x.guardImageContext(client, x.uploads, 'a');
  assert.equal(client.stream, wrapped); assert.equal(client.stream(input), stream);
  client.id = 2; assert.equal(await client.complete(input), 'ok');
  assert.equal(calls[1][0], 2); assert.equal(calls[0][1].signal, controller.signal);
  controller.abort(); assert(calls[0][1].signal.aborted);
  assert.equal(calls[0][1].max_tokens, 32); assert.equal(calls[0][1].headers, input.headers);
  assert.equal(calls[0][1].messages[0].content[0].type, 'text');
  assert.equal(input.messages[0].content[0].type, 'image_url');
});

test('the installed kernel can reread an omitted image byte-for-byte, including images over 2 MiB', async () => {
  const x = fixture(), img = image(3 * 1024 * 1024);
  const input = { tools, messages: [{ role: 'tool', content: [img] }, { role: 'assistant', content: 'ok' }] };
  const out = x.imageContext(input, x.uploads, 'a', 0), file = reference(out.messages[0].content[0]);
  const { createReadFileTool } = await import('../node_modules/agent-sh/dist/agent/tools/read-file.js');
  const tool = createReadFileTool(() => x.e.dir, new Map());
  for (let i = 0; i < 2; i++) {
    const result = await tool.execute({ path: file, offset: 1 });
    assert.equal(result.isError, false);
    assert.equal(result.content[0].data, img.image_url.url.split(',')[1]);
  }
});

test('request logs are bounded, redact arbitrary fields and tolerate storage failures', () => {
  const e = env(), { logRequest, requestErrorCode } = e.load('src/request-diagnostics.ts');
  const dir = path.join(e.dir, 'logs'), file = path.join(dir, 'requests.jsonl');
  const event = { requestId: 'r1', phase: 'error', elapsedMs: 123, requestBytes: 5, code: 'ERR_HTTP2_PROTOCOL_ERROR', body: 'SECRET', url: 'SECRET', headers: 'SECRET', message: 'SECRET' };
  logRequest(dir, 'a', 2, event);
  const row = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(row.attempt, 2); assert.equal(row.requestBytes, 5); assert(!JSON.stringify(row).includes('SECRET'));
  logRequest(dir,'a',1,{...event,phase:'complete',cachedTokens:0,inputTokens:12,commonInputItems:1,previousInputItems:2,
    instructionsChanged:false,toolsChanged:true,routeChanged:'SECRET',hash:'SECRET',socketSeen:false,sendHeadersMs:3.1,socket:'SECRET',
    projectCacheActive:true,peerRouteMatched:false,peerToolsMatched:'SECRET',peerDeveloperBytes:0,peerDeveloperItems:-2,peerAgeMs:1.5});
  const peer=JSON.parse(fs.readFileSync(file,'utf8').trim().split('\n').at(-1));
  assert(!Object.keys(peer).some(k=>k==='projectCacheActive'||k.startsWith('peer')));
  const line=fs.readFileSync(file,'utf8').trim().split('\n').at(-1);assert(!line.includes('SECRET'));
  const details=JSON.parse(line);assert.equal(details.cachedTokens,0);assert.equal(details.inputTokens,12);
  assert.equal(details.socketSeen,false);assert.equal(details.sendHeadersMs,3);
  logRequest(dir,'a',1,{...event,pendingHeaders:0,headersMs:42,bodySentMs:3,alpn:'h2'});
  const safe=JSON.parse(fs.readFileSync(file,'utf8').trim().split('\n').at(-1));
  assert.deepEqual([safe.pendingHeaders,safe.headersMs,safe.bodySentMs,safe.alpn],[0,42,3,'h2']);
  logRequest(dir,'a',1,{...event,pendingHeaders:1.1,headersMs:-1,bodySentMs:NaN,alpn:'SECRET'});
  assert.doesNotMatch(fs.readFileSync(file,'utf8').trim().split('\n').at(-1),/pendingHeaders|headersMs|bodySentMs|alpn|SECRET/);
  logRequest(dir,'a',1,{...event,phase:'complete',socketSeen:'SECRET',sendHeadersMs:-1,transport:'SECRET',dispatchMs:Infinity});
  assert.doesNotMatch(fs.readFileSync(file,'utf8').trim().split('\n').at(-1),/socketSeen|sendHeadersMs|SECRET|transport|dispatchMs/);
  logRequest(dir,'a',1,{...event,transport:'chromium',dispatchMs:0});
  const chromium=JSON.parse(fs.readFileSync(file,'utf8').trim().split('\n').at(-1));
  assert.equal(chromium.transport,'chromium'); assert.equal(chromium.dispatchMs,0);
  assert(!('socketSeen' in chromium) && !('sendHeadersMs' in chromium));
  assert.equal(details.instructionsChanged,false);assert.equal(details.toolsChanged,true);assert.equal(details.commonInputItems,1);
  assert.equal(requestErrorCode(new Error('net::ERR_HTTP2_PROTOCOL_ERROR https://SECRET')), 'ERR_HTTP2_PROTOCOL_ERROR');
  assert.equal(requestErrorCode(new Error('SECRET')), 'NETWORK_ERROR');
  for (const code of ['ENOTFOUND','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT','ERR_PROXY_CONNECTION_FAILED','ERR_TLS_CERT_ALTNAME_INVALID']) {
    const cause = Object.assign(new Error('SECRET'), {code});
    assert.equal(requestErrorCode(new TypeError('fetch failed',{cause})),code);
  }
  assert.equal(requestErrorCode(new Error('net::ERR_TUNNEL_CONNECTION_FAILED https://SECRET')), 'ERR_TUNNEL_CONNECTION_FAILED');
  fs.writeFileSync(file, 'x'.repeat(2 * 1024 * 1024)); logRequest(dir, 'a', 1, event);
  assert(fs.existsSync(file + '.1')); assert(fs.statSync(file).size < 1024);
  fs.writeFileSync(file, 'x'.repeat(2 * 1024 * 1024)); logRequest(dir, 'a', 1, event);
  assert.equal(fs.readdirSync(dir).length, 2);
  assert.doesNotThrow(() => logRequest(file, 'a', 1, event));
});

test('request monitor isolates turns, deduplicates status and ignores late old responses', () => {
  const e = env(), { RequestMonitor } = e.load('src/request-diagnostics.ts'), status = [];
  const m = new RequestMonitor(e.dir, 'a', s => status.push(s.phase));
  const event = (requestId, phase) => m.observe({ requestId, phase, elapsedMs: 1 });
  m.begin(); event('r1', 'request'); event('r1', 'error');
  assert(m.retry('(error 502, retrying in 1s — attempt 2/4)'));
  event('r2', 'request'); event('r1', 'headers'); event('r2', 'headers');
  m.output(); m.output(); event('r2', 'complete');
  assert.deepEqual(status, ['sending', 'retrying', 'sending', 'waiting', 'clear']);
  m.end(); event('r2', 'headers'); assert.equal(status.at(-1), 'clear');
  assert(!m.retry('(error 502, retrying in 1s — attempt 3/4)'));
  m.begin(); event('r3', 'request'); event('r2', 'complete'); assert.equal(status.at(-1), 'sending');
  const logs = fs.readFileSync(path.join(e.dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(logs.find(r => r.requestId === 'r2' && r.phase === 'request').attempt, 2);
});

test('long waits are one-shot per phase; stale timers, output, cancellation and retry cannot revive them', () => {
  const e=env(), {RequestMonitor}=e.load('src/request-diagnostics.ts'), states=[];
  const m=new RequestMonitor(e.dir,'a',s=>states.push(s.phase));
  const emit=(id,phase)=>m.observe({requestId:id,phase,elapsedMs:0});
  const alarm=()=>{assert.equal(e.timers.size,1);const [id,t]=[...e.timers][0];assert.equal(t.ms,10000);return ()=>{e.timers.delete(id);t.fn();};};
  m.begin();emit('a','request');const old=alarm();emit('b','request');old();assert.equal(states.at(-1),'sending');
  alarm()();assert.equal(states.at(-1),'slowHeaders');emit('a','complete');emit('b','headers');
  const wait=alarm();emit('b','streaming');wait();assert.equal(states.at(-1),'slowReply');
  m.generated();assert.equal(states.at(-1),'generating');m.output();assert.equal(states.at(-1),'clear');
  emit('b','complete');emit('c','request');emit('c','headers');const stale=alarm();m.output();stale();assert.equal(states.at(-1),'clear');
  emit('d','request');emit('d','error');assert.equal(e.timers.size,0);
  assert(m.retry('(error network, retrying in 1s — attempt 2/4)'));assert.equal(states.at(-1),'retrying');
  emit('d','headers');assert.equal(states.at(-1),'retrying');assert.equal(e.timers.size,0);
  emit('e','request');const unsubscribe=m.onTiming(()=>{throw Error('broken diagnostics sink');});
  emit('e','cancelled');unsubscribe();assert.equal(e.timers.size,0);
  emit('f','request');const late=alarm();m.end();m.begin();emit('g','request');late();assert.equal(states.at(-1),'sending');
  m.end();assert.equal(e.timers.size,0);
});

test('cumulative wait spans headers, preserves the stage reminder and never crosses attempts', () => {
  const e=env(), {RequestMonitor}=e.load('src/request-diagnostics.ts'), states=[];
  let now=0;
  const m=new RequestMonitor(e.dir,'a',s=>states.push(s.phase),()=>now);
  const emit=(requestId,phase,elapsedMs=0)=>{now=elapsedMs;m.observe({requestId,phase,elapsedMs})};
  const pop=ms=>{assert.equal(e.timers.size,1);const [id,t]=[...e.timers][0];assert.equal(t.ms,ms);e.timers.delete(id);return ()=>{now+=ms;t.fn()};};
  m.begin();emit('a','request',25);emit('a','headers',6025);pop(4000)();
  assert.equal(states.at(-1),'slowTotal');const old=pop(6000);m.generated();old();assert.equal(states.at(-1),'generating');
  emit('b','request');emit('b','headers',6000);pop(4000)();pop(6000)();assert.equal(states.at(-1),'slowReply');
  emit('c','request');emit('c','headers',10500);assert.equal(states.at(-1),'slowTotal');
  emit('c','error');assert.equal(states.at(-1),'clear');assert.equal(e.timers.size,0);
  assert(m.retry('(error network, retrying in 1s — attempt 2/4)'));
  emit('d','request');emit('d','headers',3000);const late=pop(7000);m.end();m.begin();emit('e','request');late();
  assert.equal(states.at(-1),'sending');pop(10000)();emit('e','headers',12000);
  assert.equal(states.at(-1),'slowTotal');pop(10000)();assert.equal(states.at(-1),'slowReply');m.end();
});

test('a delayed cumulative alarm does not move the post-header deadline',()=>{
  const e=env(), {RequestMonitor}=e.load('src/request-diagnostics.ts'), states=[];
  let now=0;const m=new RequestMonitor(e.dir,'a',s=>states.push(s.phase),()=>now);
  m.begin();m.observe({requestId:'r',phase:'request',elapsedMs:0});now=6000;
  m.observe({requestId:'r',phase:'headers',elapsedMs:6000});
  const [id,t]=[...e.timers][0];e.timers.delete(id);now=13000;t.fn();
  assert.equal(states.at(-1),'slowTotal');assert.equal([...e.timers.values()][0].ms,3000);m.end();
});

test('failed HTTP headers do not leave an output wait during credential refresh',()=>{
  const e=env(), {RequestMonitor}=e.load('src/request-diagnostics.ts'), states=[];
  const m=new RequestMonitor(e.dir,'a',s=>states.push(s.phase));m.begin();
  m.observe({requestId:'r',phase:'request',elapsedMs:0});
  for(const phase of ['headers','error'])m.observe({requestId:'r',phase,status:401,elapsedMs:200});
  assert.equal(states.at(-1),'clear');assert(!states.includes('waiting'));assert.equal(e.timers.size,0);
  assert(m.retry('(error 401, retrying in 1s — attempt 2/4)'));assert.equal(states.at(-1),'retrying');m.end();
});

test('limited diagnostics cannot carry a retry number into the next model round', () => {
  const e = env(), { RequestMonitor } = e.load('src/request-diagnostics.ts');
  const m = new RequestMonitor(e.dir, 'a', () => {});
  const event = (requestId, phase) => m.observe({ requestId, phase, elapsedMs: 1 });
  const retry = attempt => assert(m.retry(`(error 502, retrying in 1s — attempt ${attempt}/4)`));
  m.begin(); event('r1', 'request'); event('r1', 'error'); retry(2);
  event('r2', 'request'); event('r2', 'unobserved');
  event('r3', 'request'); // Tool execution finished; this is a fresh model round.
  event('r3', 'error'); retry(2); event('r4', 'request'); event('r4', 'unobserved');
  retry(3); event('r5', 'request'); // A real retry notice still takes precedence.
  event('r5', 'error'); retry(4); event('r4', 'unobserved'); event('r6', 'request');
  const logs = fs.readFileSync(path.join(e.dir, 'requests.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(logs.filter(r => r.phase === 'request').map(r => r.attempt), [1, 2, 1, 2, 3, 4]);
});

test('child timing separates queue, wire, SDK and actual retry wait; no stale samples or raw content',()=>{
  const e=env(), {ChildTiming}=e.load('src/request-diagnostics.ts');
  let now=0;
  const phases=[], timing=new ChildTiming(e.dir,'fixture','s1',p=>phases.push(p),()=>now);
  timing.queue(); now=15;const attempt=timing.start(), wire=timing.observe();
  wire({phase:'error',status:429,code:'HTTP_ERROR',transport:'websocket',upgradeStatus:429,headerLimit:4,
    activeHeaders:1,connectMs:1.6,wireBytes:0,wsReconnect:false,wsReused:'secret',fallback:'secret',headers:'secret'});
  now=34;timing.end(attempt,'error');
  assert(!timing.retry('secret'));assert(timing.retry('(rate limited, retrying in 2s — attempt 2/5)'));
  now=1534;timing.queue();now=1540;const next=timing.start();
  wire({phase:'streaming',elapsedMs:1000});timing.observe()({phase:'streaming',elapsedMs:31});
  now=1578;timing.chunk(next,{choices:[{delta:{reasoning_content:'secret'}}]});
  timing.chunk(next,{choices:[{delta:{content:'secret'}}]});timing.end(next,'ended');
  timing.queue();now+=4;
  assert.deepEqual({...timing.finish()},{queueMs:25,retries:1,retryMs:1500,lastRetry:'429',avgFirstByteMs:31,avgFirstChunkMs:38});
  assert.deepEqual(phases,['waiting','clear','retrying','waiting','thinking','streaming','clear']);
  const raw=fs.readFileSync(path.join(e.dir,'child-timing.jsonl'),'utf8');assert(!raw.includes('secret'));
  const attempts=raw.trim().split('\n').map(line=>JSON.parse(line));
  assert.deepEqual(attempts.map(row=>row.outcome),['error','ended','not_sent']);
  const first=attempts[0];
  assert.deepEqual([first.transport,first.upgradeStatus,first.headerLimit,first.activeHeaders,first.connectMs,first.wireBytes,first.wsReconnect],
    ['websocket',429,4,1,2,0,false]);
  assert.equal(attempts[1].transport,undefined);
  for (const [reason,code,expected] of [['503','NETWORK_ERROR','503'],['network','EAI_AGAIN','EAI_AGAIN']]) {
    const child=new ChildTiming(e.dir,'fixture','s2',()=>{},()=>now);
    child.queue(); const row=child.start(); child.observe()({phase:'error',code}); child.end(row,'error');
    assert(child.retry(`(error ${reason}, retrying in 1s — attempt 2/5)`));
    assert.equal(child.finish().lastRetry,expected);
  }
});

test('model timing separates admission, first answer text and end; cancellation before admission leaves durations unknown',async()=>{
  const e=env(),{ModelTiming}=e.load('src/request-diagnostics.ts');
  let time=100;const timing=new ModelTiming(e.dir,'fixture',()=>time);
  const events=[];
  const stream=timing.measure(async function* (admit){
    time=130;admit();time=140;yield 'transport metadata';
    time=150;yield 'SECRET CONTENT';time=180;
  });
  for await(const chunk of stream){events.push(chunk);if(events.length===2){timing.firstReply();time=170;timing.firstReply();}}
  const stop=new AbortController();
  await assert.rejects(async()=>{
    for await(const _ of timing.measure(async function* () {time=190;stop.abort();stop.signal.throwIfAborted();},stop.signal)) assert.fail();
  },/abort/i);
  for await(const _ of timing.measure(async function* (admit){time=195;admit();time=200;yield 'only a tool call';})){}
  const rows=fs.readFileSync(path.join(e.dir,'model-timing.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(({ts,...r})=>r),[
    {sessionId:'fixture',outcome:'stream_ended',elapsedMs:80,queueMs:30,streamMs:50,firstReplyMs:20},
    {sessionId:'fixture',outcome:'cancelled',elapsedMs:10},
    {sessionId:'fixture',outcome:'stream_ended',elapsedMs:10,queueMs:5,streamMs:5},
  ]);
  assert(!JSON.stringify(rows).includes('SECRET'));
});

test('offline latency handles rotation, legacy headers, exact thresholds, missing telemetry and corrupt rows without leaking content', () => {
  const {summarize}=require('../scripts/request-latency.cjs');
  const row=(requestId,phase,elapsedMs,extra={})=>JSON.stringify({sessionId:'private',requestId,phase,elapsedMs,...extra});
  const sample=(id,h,extra={})=>[row(id,'request',0),row(id,'headers',h),row(id,'complete',h+100,extra)];
  const report=summarize([...sample('a',9999),...sample('b',10000,{transport:'undici',networkPolicy:'default',bodySentMs:200,headersMs:10000,pendingHeaders:1}),
    ...sample('c',30000,{transport:'chromium',networkPolicy:'secret',pendingHeaders:0,alpn:'private'}),row('d','request',0),row('d','error',16000),
    row('partial','complete',10),row('pending','request',0),...sample('z',3,{headersMs:2}),...sample('dup',4),row('dup','complete',104),'bad PRIVATE']);
  assert.deepEqual(report.headersMs.all,{n:3,p50:10000,p95:30000,p99:30000,max:30000,from10To30s:1,atLeast30s:1});
  assert.equal(report.headersMs['policy:unknown'].n,2);assert.equal(report.headersMs['concurrent:otherPending'].n,1);
  assert.equal(report.bodySentToHeadersMs.n,1);assert.equal(report.bodySentToHeadersMs.p50,9800);
  assert.equal(report.noHeadersElapsedMs.n,1);assert.equal(report.partial,2);assert.equal(report.conflicts,2);assert.equal(report.malformed,1);
  assert.doesNotMatch(JSON.stringify(report),/private|secret/i);
});

test('turn timing subtracts overlapping approvals once, excludes failures and rejects damaged frames', async () => {
  const {summarize}=require('../scripts/turn-timing.cjs');
  const frame=(name,ts,id)=>['id: '+ts,'data: '+JSON.stringify({meta:{name,ts,source:'private'},payload:{requestId:id,toolCallId:id}}),''];
  const start=frame('agent:processing-start',0), done=frame('agent:processing-done',100);
  const run=async (...events)=>Array.fromAsync(summarize([...start,...events.flat(),...done]));
  assert.deepEqual(await run(frame('agent:tool-started',10,'a'),frame('permission:request',20,'b'),
    frame('permission:request',30,'c'),frame('agent:tool-started',40,'d'),frame('permission:resolved',50,'b'),
    frame('permission:resolved',60,'c'),frame('agent:tool-completed',70,'a'),frame('agent:tool-completed',80,'d')),
    [{complete:true,elapsedMs:100,permissionMs:40,netMs:60,toolMs:30,otherMs:30,calls:2,usageEvents:0}]);
  for (const name of ['agent:error','agent:cancelled','permission:request','agent:tool-completed'])
    assert.deepEqual(await run(frame(name,20,'secret')), [{complete:false}]);
  await assert.rejects(run(['id: 10','bad: PRIVATE']), /Invalid replay frame/);
  const rounds = [start];
  const add = (name,ts,payload) => rounds.push(['id: '+ts,'data: '+JSON.stringify({meta:{name,ts,source:'private'},payload})]);
  for (const [i,name] of ['bash','write_file','bash','bash','bash','bash','checked_run'].entries()) {
    const ts = 10*i+1;
    add('agent:usage',ts,{completion_tokens:i===2?100:54});
    add('agent:tool-started',ts+1,{name,toolCallId:'secret',rawInput:{path:'private.json',command:'SECRET'}});
    add('agent:tool-completed',ts+2,{toolCallId:'secret',exitCode:i===4?1:0});
  }
  const [audit]=await Array.fromAsync(summarize([...rounds,done].flat(),{rounds:true}));
  assert.deepEqual(audit.rounds,{singleToolRounds:6,checkedRuns:1,shortShellFollowups:1,jsonWriteFollowups:1,candidateGapMs:18});
  assert.doesNotMatch(JSON.stringify(audit),/private|secret/i);
});

test('reconnecting receives current request status even outside the replay tail; terminal and late events clear it', async () => {
  const e = env(), h = e.load('src/hub.ts', 'export const audit={createSession,routeEvent,pushFrame,openSseMulti,deleteSessionFiles};').audit;
  const sessions = new Map(), s = await h.createSession(sessions, { makeBridge: o => new Bridge(o) }, e.dir);
  s.isProcessing = true;
  for (const phase of ['slowHeaders','slowTotal','slowReply','generating','compacting','summarizing','checkingContext']) {
    h.routeEvent(s,{name:'agent:request-status',payload:{phase}});
    const stream=new Res(), client=Object.assign(new EventEmitter(),{headers:{}});
    await h.openSseMulti(client,stream,sessions,s.id+':1','');
    assert.equal(s.lastRequestStatus.phase,phase);
    assert(stream.body.includes(`"phase":"${phase}"`));client.emit('close');
  }
  h.routeEvent(s, { name: 'agent:request-status', payload: { phase: 'retrying' } });
  assert.equal(s.lastRequestStatus.phase, 'retrying');
  for (let i = 0; i < 60; i++) h.routeEvent(s, { name: 'ui:info', payload: { message: 'fixture' } });
  const res = new Res(), req = Object.assign(new EventEmitter(), { headers: {} });
  await h.openSseMulti(req, res, sessions, s.id + ':1', '');
  assert(res.body.includes('"phase":"retrying"'));
  req.emit('close');
  h.pushFrame(s, 'agent:processing-done', ''); s.isProcessing = false;
  h.routeEvent(s, { name: 'agent:request-status', payload: { phase: 'waiting' } });
  assert.equal(s.lastRequestStatus, undefined);
  const after = new Res(); await h.openSseMulti(Object.assign(new EventEmitter(), { headers: {} }), after, sessions, s.id + ':1', '');
  assert(after.body.includes('"phase":"clear"'));
  const uploads = path.join(e.dir, 'hub-sessions', 'uploads'); fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, s.id + '_context_fixture.png'), 'fixture');
  await h.deleteSessionFiles(s.id);
  assert.equal(fs.readdirSync(uploads).length, 0, 'deleting a session also removes image references');
});


test('fresh image batches consume the history allowance without changing new input or stored messages', () => {
  const x=fixture(), old=image(300,1), fresh=image(600,2);
  const input={tools,messages:[{role:'tool',content:[old]},{role:'assistant',content:'read new image'},{role:'tool',content:[fresh]}]};
  const before=JSON.stringify(input), out=x.imageContext(input,x.uploads,'a',450);
  assert.equal(out.messages[2].content[0],fresh);
  assert.equal(out.messages[0].content[0].type,'text');
  assert.deepEqual(fs.readFileSync(reference(out.messages[0].content[0])),Buffer.alloc(300,1));
  assert.equal(JSON.stringify(input),before);
});
test('current user images reserve space and unused allowance retains recent history', () => {
  const x=fixture(), old=image(150,1), fresh=image(150,2);
  const input={tools,messages:[{role:'user',content:[fresh]},{role:'tool',content:[old]},{role:'assistant',content:'done'}]};
  assert.equal(x.imageContext(input,x.uploads,'a',500),input);
  const out=x.imageContext(input,x.uploads,'a',300);
  assert.equal(out.messages[0].content[0],fresh); assert.equal(out.messages[1].content[0].type,'text');
});

test('closed turns stay byte-stable across new images; admission and recall agree with the wire', () => {
  const x = fixture(), old = image(140,1), recent = image(150,2);
  const prior = [{role:'user',content:[old]}, {role:'assistant',content:'read'}, {role:'tool',content:[recent]}, {role:'assistant',content:'done'}];
  const messages = [...prior,{role:'user',content:'next'}], base = x.imageContext({tools,messages},x.uploads,'a',500).messages;
  assert.equal(base[0].content[0].type,'text'); assert.equal(base[2].content[0].type,'text');
  for (const size of [10, 400, 1200]) {
    const fresh = image(size,3), input = [...messages,{role:'assistant',content:'read'},{role:'tool',content:[fresh]}];
    const wire=x.imageContext({tools,messages:input},x.uploads,'a',500).messages;
    assert.deepEqual(wire.slice(0,base.length),base);
    assert.deepEqual(x.imageProjector(tools,x.uploads,'a',500)(input),wire);
    assert.equal(wire.at(-1).content[0],fresh);
  }
  assert.deepEqual(fs.readFileSync(reference(base[2].content[0])), Buffer.alloc(150,2));
  assert.equal(prior[2].content[0],recent); assert.equal(x.imageProjector([],x.uploads,'a'),undefined);
});
