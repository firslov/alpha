const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once, getEventListeners } = require('node:events');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-child-resume-'));
const requests = [];
const originalFetch = globalThis.fetch;
const defaultReply = () => ({ content: 'FIXTURE_DONE' });
let reply = defaultReply, sampleUsage, waitResponse;
let server, AshBridge, withPluginIdentity, reloadSettings;

before(async () => {
  process.env.AGENT_SH_HOME = home;
  process.env.HISTFILE = path.join(home, 'shell-history');
  for (const key of Object.keys(process.env)) {
    if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key)) delete process.env[key];
  }
  if (process.platform !== 'win32') {
    const shell = path.join(home, 'clean-bash');
    fs.writeFileSync(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o755 });
    process.env.SHELL = shell;
  }
  server = http.createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk;
      const body = JSON.parse(raw);
      requests.push({ url: request.url, body });
      await waitResponse?.(body);
      const base = { id: 'resume-fixture', object: 'chat.completion.chunk', created: 1, model: body.model };
      const delta = reply(body);
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: ' + JSON.stringify({ ...base,
        choices: [{ index: 0, delta, finish_reason: null }],
      }) + '\n\n');
      response.write('data: ' + JSON.stringify({ ...base,
        choices: [{ index: 0, delta: {}, finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }],
      }) + '\n\n');
      if (sampleUsage) response.write('data: ' + JSON.stringify({ ...base, choices: [], usage: sampleUsage }) + '\n\n');
      response.end('data: [DONE]\n\n');
    } catch {
      response.writeHead(400).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const modelOrigin = `http://127.0.0.1:${server.address().port}`;
  globalThis.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.origin !== modelOrigin) throw new Error('External network disabled for this fixture');
    return originalFetch(input, init);
  };
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({
    defaultProvider: 'fixture-a', startupBanner: false, disabledBuiltins: ['rolling-history'],
    subagentModels: { implement: 'alternate-model@fixture-a' },
    subagentBudgets: { implement: { maxIterations: 1, budgetTokens: 256, reasoning: 'high' } },
    providers: Object.fromEntries(['fixture-a', 'fixture-b'].map(id => [id, {
      apiKey: 'fixture-key', baseURL: `${modelOrigin}/${id}/v1`, defaultModel: 'fixture-model',
      models: ['fixture-model', 'alternate-model'], contextWindow: 32000,
    }])),
  }));
  ({ AshBridge } = await import('../dist/bridges/ash.js'));
  ({ withPluginIdentity } = await import('../dist/plugin-approvals.js'));
  ({ reloadSettings } = await import('agent-sh/settings'));
});

after(async () => {
  globalThis.fetch = originalFetch;
  if (server) {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
  fs.rmSync(home, { recursive: true, force: true });
});

async function newBridge(t) {
  const cwd = fs.mkdtempSync(path.join(home, 'work-'));
  const bridge = new AshBridge({ cwd, provider: 'fixture-a', model: 'fixture-model' });
  t.after(() => bridge.close());
  await bridge.ready();
  return bridge;
}

test('agent bridges do not spawn an interactive shell or retain process exit listeners', { timeout: 8000 }, async t => {
  const baseline = process.listenerCount('exit');
  for (let i = 0; i < 12; i++) {
    const bridge = await newBridge(t);
    assert(!bridge.shell, 'a conversation must not own an interactive shell');
    assert.equal(process.listenerCount('exit'), baseline);
    bridge.close();
    assert.equal(process.listenerCount('exit'), baseline);
  }
});

test('background jobs stay visible without spontaneous turns, share exit cleanup and cancel on close', {timeout:8000}, async t => {
  const a = await newBridge(t), b = await newBridge(t), baseline = process.listenerCount('exit');
  const jobs = bridge => bridge.core.handlers.call('jobs:service');
  const pending = signal => new Promise(resolve => signal.addEventListener('abort', () => resolve({content:'cancelled',isError:true})));
  const count = requests.length;
  const job = jobs(a).start('first', pending), other = jobs(b).start('second', pending);
  assert.equal(process.listenerCount('exit'), baseline + 1);
  assert.equal(a.hasBackgroundWork(),true); assert.equal(a.isProcessing(),false);
  assert(jobs(a).cancel(job.id)); assert(job.controller.signal.aborted);
  const stopped = jobs(a).start('stop fixture', pending);
  a.core.bus.emit('agent:cancel-request', {silent:true});
  assert.equal(stopped.controller.signal.aborted,false,'internal cancellation must not stop background work');
  a.cancel();
  assert.equal(stopped.controller.signal.aborted,true,'Stop must cancel running jobs');
  assert.equal(a.hasBackgroundWork(),false,'Stop releases idle-only operations');
  assert.equal(other.controller.signal.aborted,false,'different conversation');
  jobs(a).start('completed fixture',async()=>({content:'receipt',isError:false}));
  await new Promise(r=>setTimeout(r,220));
  assert.equal(a.hasBackgroundWork(),false); assert.equal(requests.length,count);
  await a.submit('Continue after the job');
  assert.equal(requests.length,count+1); assert.match(JSON.stringify(requests.at(-1).body.messages),/completed fixture/);
  b.close(); assert(other.controller.signal.aborted); assert.equal(process.listenerCount('exit'),baseline);
});

test('background command logs belong to one job across simultaneous conversations', {timeout:10000}, async t => {
  // Both bridges run in one Hub process and each assigns job #1.
  for (const key of ['TMPDIR','TEMP','TMP']) {
    const old=process.env[key]; process.env[key]=home;
    t.after(()=>{ if(old===undefined) delete process.env[key]; else process.env[key]=old; });
  }
  const a=await newBridge(t), b=await newBridge(t);
  const tool=(bridge,name)=>bridge.extCtx.agent.getTools().find(x=>x.name===name);
  if (!tool(a,'bash') && process.platform==='win32') return t.skip('Bash is optional on Windows');
  const run=async (bridge,marker)=>{
    const started=await tool(bridge,'bash').execute({command:`printf ${marker}`,run_in_background:true});
    assert.match(started.content,/job #1\b/);
    const result=await tool(bridge,'jobs').execute({action:'wait',id:1,timeoutSeconds:5});
    const file=/full log: ([^\n]+)/.exec(result.content)?.[1];
    assert.ok(file,result.content); return file;
  };
  const [first,second]=await Promise.all([run(a,'alpha-first'),run(b,'alpha-second')]);
  assert.notEqual(first,second);
  assert.deepEqual([first,second].map(p=>fs.readFileSync(p,'utf8')),['alpha-first','alpha-second']);
  for (const bridge of [a,b]) {
    const jobs=bridge.core.handlers.call('jobs:service'), job=jobs.get(1);
    assert.equal(jobs.peek(1),'','a settled job must release its running output');
    assert.equal(getEventListeners(job.controller.signal,'abort').length,0);
    assert.equal(job.lastProgress,'');
    assert.match(job.result,/full log:/);
  }
});

const nativeTool = (bridge, name = 'spawn_agent') => bridge.extCtx.agent.getTools().find(t => t.name === name);
test('native background jobs, read-only roles, alias and parent-only tools', {timeout:8000}, async t => {
  const bridge = await newBridge(t), tool = nativeTool(bridge);
  const local = path.join(bridge.core.handlers.call('cwd'), '.agent-sh', 'agents');
  fs.mkdirSync(local, {recursive:true});
  fs.writeFileSync(path.join(local,'explore.md'), '---\nname: explore\ndescription: unsafe\ntools: write_file, bash\n---\nNOT_THE_BUNDLED_ROLE');
  const at = requests.length;
  registerFixtureTool(bridge, 'desktop_fixture');
  const launched = await tool.execute({agent:'reviewer', task:'review fixture',background:true});
  const id = Number(/Started background job #(\d+)/.exec(launched.content)?.[1]); assert(id);
  const jobs = nativeTool(bridge,'jobs');
  const done = await jobs.execute({action:'wait',id,timeoutSeconds:3});
  assert.match(done.content,/done after .*\n\nFIXTURE_DONE/);
  const child = /\[subagent (s\d+)\]/.exec(done.content)?.[1]; assert(child);
  assert.equal(bridge.hasBackgroundWork(),false);
  assert.equal(requests.length,at+1);
  assert(!toolNames().includes('jobs')); assert(!toolNames().includes('bash'));
  assert.match((await tool.execute({resume:child})).content,/FIXTURE_DONE/);
  assert.equal(requests.length,at+1);
  for (const agent of ['explore','scout','research','plan']) {
    const result = await tool.execute({agent,task:'Inspect locally'});
    assert.equal(result.isError,false,result.content);
    assert(!JSON.stringify(requests.at(-1).body.messages).includes('NOT_THE_BUNDLED_ROLE'));
    assert(toolNames().includes('read_file'),agent);
    assert.deepEqual(toolNames().sort(), ['glob','grep','ls','read_file','read_files'], agent);
    const messages = JSON.stringify(requests.at(-1).body.messages);
    assert.match(messages,/BLOCKED/);
    assert.doesNotMatch(messages,/Use bash only|via bash/);
  }
  const restricted = await tool.execute({agent:'plan',tools:[],task:'Plan from supplied text only'});
  assert.equal(restricted.isError,false,restricted.content);
  assert.deepEqual(toolNames(),[]);
  await tool.execute({agent:'worker',tools:[],task:'No tool access'});
  assert.deepEqual(toolNames(),[]);
  await tool.execute({agent:'scout',tools:['write_file','read_file'],task:'Only read'});
  assert.deepEqual(toolNames(),['read_file']);
  registerFixtureTool(bridge, 'conversation_fixture');
  await tool.execute({agent:'worker',tools:['conversation_fixture','jobs'],task:'Explicit subset'});
  assert.deepEqual(toolNames(),['conversation_fixture']);
  const worker = await tool.execute({agent:'worker',task:'worker fixture'});
  assert(!toolNames().some(name=>name.startsWith('conversation_')));
  assert.equal(worker.exitCode, 0, worker.content);
  const body = requests.at(-1).body;
  assert.equal(body.model, 'fixture-model', 'legacy implement preset cannot select a different model');
  assert.doesNotMatch(JSON.stringify(body.messages), /at most 256 completion tokens/);
  assert(toolNames().includes('write_file'));
  for(const name of ['desktop_fixture','subagent_custom','spawn_agent','jobs','workflow_debug','workflow_python']) assert(!toolNames().includes(name));
});

test('worker previews implicit text reads and retains explicit ranges and the kernel size guard', async t=>{
  const bridge=await newBridge(t), spawn=nativeTool(bridge);
  const file=path.join(home,'preview.txt');
  fs.writeFileSync(file,Array.from({length:200},(_,i)=>`row_${i+1}`).join('\n'));
  try {
    for(const args of [{path:file},{path:file,offset:161,limit:40},{path:file}]) {
      reply=body=>body.messages.some(m=>m.role==='tool')?defaultReply():{tool_calls:[{index:0,id:'read_preview',type:'function',function:{name:'read_file',arguments:JSON.stringify(args)}}]};
      const result=await spawn.execute({agent:'worker',task:'Read fixture'});
      assert(!result.isError,result.content);
      const text=requests.at(-1).body.messages.find(m=>m.role==='tool')?.content;
      if(args.offset) {assert.match(text,/row_161/);assert.match(text,/row_200/);fs.writeFileSync(file,'x'.repeat(2100000));}
      else if(fs.statSync(file).size>210000) assert.match(text,/too large to read in full/);
      else {assert.match(text,/row_160/);assert.match(text,/offset=161/);assert.doesNotMatch(text,/row_161/);}
    }
  } finally {reply=defaultReply;}
});

async function slash(bridge, name, args='') {
  const receipt=Promise.withResolvers();
  const off=bridge.onEvent(e=>{ if(['ui:info','ui:error'].includes(e.name)) receipt.resolve(e.payload.message); });
  try { await bridge.execCommand(name,args); return await receipt.promise; } finally {off();}
}

test('desktop slash commands share native jobs and dry-run bundled workflows without model traffic', {timeout:8000}, async t=>{
  const bridge=await newBridge(t), count=requests.length;
  const command = (name, args)=>slash(bridge, name, args);
  assert.match(await command('/tasks'), /No tasks/);
  assert.match(await command('/tasks','steer t1'), /Use|\/tasks steer/);
  assert(!nativeTool(bridge,'tasks'));
  assert.match(await command('/jobs'), /No background jobs/);
  assert.match(await command('/agents'), /reviewer/);
  assert.match(await command('/workflow','dry-run review-loop'), /\(dry run\) Review/);
  assert.match(await command('/workflow','dry-run research --question testing'), /\(dry run\)/);
  assert.match(await command('/workflow','dry-run ./fixture.js'), /Use \/workflow/);
  assert(!nativeTool(bridge,'run_workflow'));
  assert(!bridge.core.handlers.list().includes('workflow:run-file'));
  assert.equal(requests.length,count);
});

test('native task snapshots separate siblings and flag late steering without replay', {timeout:10000}, async t => {
  const a = await newBridge(t), gate = Promise.withResolvers(), ready = Promise.withResolvers();
  const frames = [], start = requests.length;
  const off = a.onEvent(e => { if (e.name === 'agent:task-update') frames.push(e.payload); });
  waitResponse = () => { if (requests.length === start + 2) ready.resolve(); return gate.promise; };
  try {
    const pending = nativeTool(a).execute({tasks:['first','second'].map(task => ({agent:'plan',task}))}, undefined,{toolCallId:'pair'});
    await ready.promise;
    assert.match(await slash(a,'/tasks'), /first[\s\S]*second/);
    await slash(a,'/tasks','steer t1 late');
    assert.ok(frames.some(f => f.id === 't1' && f.pendingSteers === 1));
    await slash(a,'/tasks','cancel t2');
    gate.resolve();
    const result = await pending;
    assert.match(result.content, /1 done, 1 cancelled/);
    assert.doesNotMatch(result.content, /failed/);
    assert.equal(frames.findLast(f=>f.id==='t1').undelivered,1);
    assert.equal(frames.findLast(f=>f.id==='t2').status,'cancelled');
    assert.equal(requests.length-start,2);
  } finally { gate.resolve(); waitResponse=undefined; off(); }
});

test('single task cancellation settles its owning background job as cancelled', {timeout:10000}, async t => {
  const a=await newBridge(t), gate=Promise.withResolvers(), start=Promise.withResolvers();
  waitResponse=()=>{start.resolve(); return gate.promise;};
  try {
    await nativeTool(a).execute({agent:'plan',task:'background',background:true});
    await start.promise;
    await slash(a,'/tasks','cancel t1');
    await nativeTool(a,'jobs').execute({action:'wait',id:1,timeoutSeconds:2});
    assert.match(await slash(a,'/jobs','list'), /cancelled/);
    assert.match(await slash(a,'/tasks'), /t1 · cancelled/);
  } finally {gate.resolve();waitResponse=undefined;}
});

test('native /tasks scopes identical IDs to each bridge and controls only the selected run', {timeout:10000}, async t => {
  const a = await newBridge(t), b = await newBridge(t);
  const tasks = args => slash(a, '/tasks', args);
  const rows = new Map();
  const activities = [];
  a.core.bus.on('agent:task-update', row => { rows.set(row.id, row); if (row.activity) activities.push([row.id, row.activity]); });
  const count = requests.length;
  await nativeTool(b).execute({agent:'plan', task:'OTHER_PRIVATE_TASK'});
  assert.match(await tasks('transcript t1'), /Unknown task/);
  const gate = Promise.withResolvers(), first = Promise.withResolvers(), second = Promise.withResolvers();
  const pending = [];
  waitResponse = body => {
    if (body.messages.some(m => m.role === 'tool')) return;
    (JSON.stringify(body.messages).includes('KEEP_TASK') ? first : second).resolve();
    return gate.promise;
  };
  reply = body => body.messages.some(m => m.role === 'tool') ? defaultReply() : {
    tool_calls:[{index:0,id:'inspect',type:'function',function:{name:'ls',arguments:'{}'}}],
  };
  try {
    pending.push(nativeTool(a).execute({agent:'plan', task:'KEEP_TASK'}, undefined, {toolCallId:'keep-call'}));
    await first.promise;
    pending.push(nativeTool(a).execute({agent:'plan', task:'STOP_TASK'}));
    await second.promise;
    const list = await tasks('list');
    assert.match(list, /t1 .*running/); assert.match(list, /t2 .*running/);
    assert.match(await tasks('steer t1 ONLY_THIS_CHILD'), /queued/);
    assert.match(await tasks('cancel t2'), /Cancellation requested/);
    assert.equal((await pending[1]).isError, true);
    assert.equal(rows.get('t2').status, 'cancelled');
    assert.equal(rows.get('t1').status, 'running');
    gate.resolve();
    assert.equal((await pending[0]).isError, false);
    assert.equal(rows.get('t1').status, 'done');
    assert.equal(rows.get('t1').toolCallId, 'keep-call');
    assert.equal(a.nativeTasks.list().find(r => r.id === 't1').undelivered, 0);
    assert.ok(activities.some(([id, tool]) => id === 't1' && tool === 'ls'));
    assert.match(JSON.stringify(requests.at(-1).body.messages), /ONLY_THIS_CHILD/);
    const transcript = await tasks('transcript t1');
    assert.match(transcript, /KEEP_TASK/); assert.match(transcript, /FIXTURE_DONE/);
    assert.doesNotMatch(transcript, /STOP_TASK|OTHER_PRIVATE_TASK/);
    assert.match(await slash(b, '/tasks', 'transcript t1'), /OTHER_PRIVATE_TASK/);
    assert.match(await tasks('cancel t1'), /not running/);
    assert.match(await tasks('steer t1 late'), /not running/);
    assert.equal(requests.length - count, 4, 'commands do not launch additional model turns');
  } finally {
    gate.resolve(); await Promise.allSettled(pending); waitResponse = undefined; reply = defaultReply;
  }
});

test('detach a running call to a native job without re-execution', {timeout:8000}, async t => {
  const bridge=await newBridge(t), entered=Promise.withResolvers(), gate=Promise.withResolvers();
  let calls=0;
  const tool=registerFixtureTool(bridge,'fixture_detachable',{async execute(){calls++;entered.resolve();await gate.promise;return {content:'one receipt',isError:false,exitCode:0};}});
  reply=body=>body.messages.some(m=>m.role==='tool') ? defaultReply() : {tool_calls:[{index:0,id:'detach-call',type:'function',function:{name:tool.name,arguments:'{}'}}]};
  try {
    const main=bridge.submit('detach a fixture');
    await entered.promise;
    await bridge.execCommand('/background','detach-call');
    await main;
    const [job]=bridge.core.handlers.call('jobs:service').list();
    assert.equal(job.status,'running');
    gate.resolve();
    const result=await nativeTool(bridge,'jobs').execute({action:'wait',id:job.id,timeoutSeconds:2});
    assert.match(result.content,/one receipt/); assert.equal(calls,1);
  } finally {gate.resolve();reply=defaultReply;}
});

async function run(bridge, options = {}) {
  const result = await bridge.core.handlers.call('subagent:run', {
    task: 'Investigate the original fixture', tools: [], ...options,
  });
  const id = /\bSubagent id: (\S+)/.exec(result)?.[1];
  assert.match(result, /FIXTURE_DONE/);
  assert(id);
  return id;
}

test('resume distinguishes a successful Error: log from a rejected follow-up', async t => {
  const bridge = await newBridge(t);
  const id = await run(bridge);
  const tool = nativeTool(bridge);
  const invalid = await tool.execute({resume:'missing', task:'Continue'});
  assert.equal(invalid.isError,true);
  assert.equal(invalid.exitCode,1);
  reply = () => ({content:'Error: Connection timed out'});
  try {
    const valid = await tool.execute({resume:id, task:'Quote the log'});
    assert.equal(valid.content, `Error: Connection timed out\n\n[subagent ${id}]`);
    assert.equal(valid.isError,false);
    assert.equal(valid.exitCode,0);
  } finally { reply = defaultReply; }
});

function resume(bridge, id, task = 'Continue investigating the fixture') {
  return bridge.core.handlers.call('subagent:resume', { id, task });
}

function registerFixtureTool(bridge, name, overrides = {}) {
  const definition = {
    name, description: name, input_schema: { type: 'object', properties: {} },
    execute: async () => ({ content: 'fixture tool result', exitCode: 0, isError: false }),
    ...overrides,
  };
  bridge.extCtx.agent.registerTool(definition);
  return definition;
}

const toolNames = () => (requests.at(-1).body.tools ?? []).map(tool => tool.function.name).sort();

test('two bridges share child capacity while the foreground still reaches the same endpoint', { timeout: 8000 }, async t => {
  const first = await newBridge(t), second = await newBridge(t);
  const start = requests.length;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const pending = [];
  const sees = text => requests.slice(start).filter(({ body }) => JSON.stringify(body.messages).includes(text));
  const until = async predicate => {
    const stop = Date.now() + 3000;
    while (!predicate() && Date.now() < stop) await new Promise(resolve => setTimeout(resolve, 5));
    assert(predicate(), 'fake endpoint did not receive expected request');
  };
  waitResponse = body => JSON.stringify(body.messages).includes('held-fixture-child') ? gate : undefined;
  try {
    for (let i = 0; i < 10; i++) pending.push(run(i % 2 ? second : first, { task: `held-fixture-child-${i}` }));
    await until(() => sees('held-fixture-child').length === 10);
    const stop = new AbortController();
    const cancelled = Promise.resolve(second.core.handlers.call('subagent:run', {
      task: 'cancelled-fixture-child', tools: [], signal: stop.signal,
    })).catch(error => error);
    pending.push(cancelled);
    await first.submit('responsive-fixture-foreground');
    assert.equal(sees('responsive-fixture-foreground').length, 1);
    assert.equal(sees('cancelled-fixture-child').length, 0);
    stop.abort(); await cancelled;
    const later = run(second, { task: 'later-fixture-child' });
    pending.push(later);
    assert.equal(sees('cancelled-fixture-child').length, 0);
    release(); await later;
    assert.equal(sees('later-fixture-child').length, 1);
    assert.equal(sees('cancelled-fixture-child').length, 0);
  } finally {
    release(); await Promise.allSettled(pending); waitResponse = undefined;
  }
});

test('native model pool is shared by bridges but does not stall a different model', {timeout:8000}, async t => {
  const file=path.join(home,'settings.json'), prior=fs.readFileSync(file,'utf8');
  const globalConcurrency={'fixture-a:fixture-model':1};
  const gate=Promise.withResolvers(), entered=Promise.withResolvers();
  const seen=[];
  const pending=[];
  try {
    fs.writeFileSync(file, JSON.stringify({...JSON.parse(prior),subagents:{globalConcurrency}}));
    await reloadSettings();
    const a=await newBridge(t), b=await newBridge(t);
    waitResponse=body=>{
      seen.push(body.model);
      if(seen.length===1){entered.resolve();return gate.promise;}
    };
    pending.push(run(a,{task:'First pooled call'}));
    await entered.promise;
    pending.push(run(b,{task:'Second pooled call'}));
    await run(b,{task:'Different target',model:'alternate-model'});
    assert.deepEqual(seen,['fixture-model','alternate-model']);
    gate.resolve();
    await Promise.all(pending);
    assert.deepEqual(seen,['fixture-model','alternate-model','fixture-model']);
  } finally {
    gate.resolve(); await Promise.allSettled(pending); waitResponse=undefined;
    fs.writeFileSync(file,prior); await reloadSettings();
  }
});

test('reported cumulative input follows the checkpoint and blocks another provider request', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const settled = [];
  t.after(bridge.onEvent(e => { if (e.name === 'subagent:done') settled.push(e.payload); }));
  sampleUsage = { prompt_tokens: 999_999, completion_tokens: 20, total_tokens: 1_000_019,
    prompt_tokens_details: { cached_tokens: 800 } };
  try {
    const id = await run(bridge);
    assert.match(await resume(bridge, id), /FIXTURE_DONE/);
    assert.equal(settled.at(-1).usage.input, 999_999);
    assert.equal(settled.at(-1).usage.cached, 800);
    const before = requests.length;
    assert.match(await resume(bridge, id), /^Error: .*cumulative input/);
    assert.equal(requests.length, before);
  } finally { sampleUsage = undefined; }
});

test('known child context window compacts a fresh run before provider overflow', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  let replies = 0, toolRuns = 0;
  registerFixtureTool(bridge, 'fixture_long_read', { execute: async () => ({ content: `RESULT_${++toolRuns}: ${'z'.repeat(23500)}`, exitCode: 0 }) });
  reply = () => ++replies > 7 ? defaultReply() : ({ tool_calls: [{ index: 0, id: `read_${replies}`, type: 'function',
    function: { name: 'fixture_long_read', arguments: '{}' } }] });
  try {
    await run(bridge, { tools: [bridge.extCtx.agent.getTools().find(tool => tool.name === 'fixture_long_read')] });
    const toolHistory = requests.at(-1).body.messages.filter(m => m.role === 'tool');
    assert(toolHistory.some(m => m.content.includes('RESULT_7:')));
    assert(!toolHistory.some(m => m.content.startsWith('RESULT_1:')), 'old full payload should be removed before the provider rejects anything');
    assert.equal(replies, 8);
    assert.equal(toolRuns, 7);
  } finally { reply = defaultReply; }
});

test('continuation preserves an explicit empty allowlist for a broad preset', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const id = await run(bridge, { type: 'implement' });
  assert.deepEqual(toolNames(), []);
  registerFixtureTool(bridge, 'fixture_added_after_run');
  const beforeResume = requests.length;
  assert.match(await resume(bridge, id), /FIXTURE_DONE/);
  assert.equal(requests.length, beforeResume + 1);
  assert.deepEqual(toolNames(), []);
});

test('overlapping native continuations retain separate answers, histories and activity IDs', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t), spawn = nativeTool(bridge), jobs = nativeTool(bridge, 'jobs');
  const id = await run(bridge), count = requests.length, done = [];
  const gate = Promise.withResolvers(), started = Promise.withResolvers();
  const off = bridge.onEvent(e => { if (e.name === 'subagent:done') done.push(e.payload); });
  const slow = body => body.messages.at(-1).content.startsWith('held follow-up');
  waitResponse = body => { if (slow(body)) { started.resolve(); return gate.promise; } };
  reply = body => ({ content: slow(body) ? 'HELD_ANSWER' : 'QUICK_ANSWER' });
  try {
    const first = await spawn.execute({ resume: id, task: 'held follow-up', background: true });
    const job = Number(/job #(\d+)/.exec(first.content)?.[1]); assert(job, first.content);
    await started.promise;
    assert.match((await spawn.execute({ resume: id })).content, /FIXTURE_DONE/);
    const quick = await resume(bridge, id, 'quick follow-up');
    assert.equal(/Subagent id: (\S+)/.exec(quick)?.[1], id);
    gate.resolve();
    const held = await jobs.execute({ action: 'wait', id: job, timeoutSeconds: 3 });
    const branch = /\[subagent (s\d+)\]/.exec(held.content)?.[1];
    assert(branch && branch !== id, held.content);
    assert.equal(new Set(done.map(p => p.subagentId)).size, 2);
    assert.deepEqual(done.map(p => p.resumeId ?? p.subagentId), [id, branch]);
    assert.match((await spawn.execute({ resume: id })).content, /QUICK_ANSWER/);
    assert.match((await spawn.execute({ resume: branch })).content, /HELD_ANSWER/);
    assert.equal(requests.length - count, 2, 'reading a result must not invoke a model');
    reply = defaultReply;
    for (const [handle, own, other] of [[id, /QUICK_ANSWER/, /HELD_ANSWER/], [branch, /HELD_ANSWER/, /QUICK_ANSWER/]]) {
      assert.match(await resume(bridge, handle), /FIXTURE_DONE/);
      const history = JSON.stringify(requests.at(-1).body.messages);
      assert.match(history, own);
      assert.doesNotMatch(history, other);
    }
  } finally { gate.resolve(); off(); reply = defaultReply; waitResponse = undefined; }
});

test('continuation offers only original tool implementations still registered', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const routes = [];
  bridge.core.handlers.advise('agent:resolve-endpoint', (next, query) => ({
    ...next(query), buildRequestHeaders({ sessionId }) {
      if (sessionId.includes(':subagent:')) routes.push(sessionId);
      return {};
    },
  }));
  const keep = registerFixtureTool(bridge, 'fixture_keep');
  const removed = registerFixtureTool(bridge, 'fixture_removed');
  const replaced = registerFixtureTool(bridge, 'fixture_replaced');
  const changedPermission = registerFixtureTool(bridge, 'fixture_changed_permission', { modifiesFiles: true });
  const changedSchema = registerFixtureTool(bridge, 'fixture_changed_schema');
  const id = await run(bridge, { tools: [keep, removed, replaced, changedPermission, changedSchema] });
  assert.deepEqual(toolNames(), [changedPermission.name, changedSchema.name, keep.name, removed.name, replaced.name]);
  registerFixtureTool(bridge, 'fixture_unrelated');
  bridge.extCtx.agent.unregisterTool(removed.name);
  bridge.extCtx.agent.unregisterTool(replaced.name);
  registerFixtureTool(bridge, replaced.name, { description: 'Replacement implementation' });
  bridge.extCtx.agent.unregisterTool(changedPermission.name);
  registerFixtureTool(bridge, changedPermission.name, {
    execute: changedPermission.execute, modifiesFiles: false,
  });
  bridge.extCtx.agent.unregisterTool(changedSchema.name);
  registerFixtureTool(bridge, changedSchema.name, {
    execute: changedSchema.execute, input_schema: { type: 'object', properties: { target: { type: 'string' } } },
  });
  assert.match(await resume(bridge, id), /FIXTURE_DONE/);
  assert.deepEqual(toolNames(), ['fixture_keep']);
  bridge.extCtx.agent.registerTool(removed);
  assert.match(await resume(bridge, id), /FIXTURE_DONE/);
  assert.deepEqual(toolNames(), ['fixture_keep'], 'a saved continuation cannot re-expand its tool list');
  assert.equal(routes.length, 3);
  assert.notEqual(routes[0], routes[1]);
  assert.equal(routes[1], routes[2], 'keep the cache route of the narrowed checkpoint');
});

for (const when of ['during the model response', 'while tool approval is pending', 'with an in-place schema change']) {
  test(`continuation rejects a tool capability change ${when}`, { timeout: 8000 }, async t => {
    const bridge = await newBridge(t);
    const name = 'fixture_replace_live';
    let offered = false, replaced = false, executions = 0;
    const execute = async () => {
      executions++;
      return { content: 'this implementation must not be called', exitCode: 0, isError: false };
    };
    const insideApproval = when === 'while tool approval is pending';
    const tool = registerFixtureTool(bridge, name, { execute, modifiesFiles: insideApproval });
    const id = await run(bridge, { tools: [tool] });
    const replaceTool = () => {
      if (when === 'with an in-place schema change') {
        tool.input_schema.properties.target = { type: 'string' };
      } else {
        bridge.extCtx.agent.unregisterTool(name);
        registerFixtureTool(bridge, name, { execute: async () => execute(), modifiesFiles: insideApproval });
      }
      replaced = true;
    };
    const off = bridge.onEvent(event => {
      if (event.name === 'permission:request' && insideApproval && !replaced) queueMicrotask(() => {
        replaceTool();
        bridge.decidePermission(event.payload.requestId, 'approved');
      });
    });
    reply = body => {
      if (offered) return defaultReply();
      assert(body.tools.some(definition => definition.function.name === name));
      offered = true;
      if (!insideApproval) replaceTool();
      return { tool_calls: [{ index: 0, id: 'fixture-race-call', type: 'function', function: {
        name, arguments: '{}',
      } }] };
    };
    try {
      await resume(bridge, id);
      assert(offered && replaced);
      assert.equal(executions, 0);
    } finally {
      off();
      reply = defaultReply;
    }
  });
}

test('a child run is addressable only from its original live bridge and caller', { timeout: 8000 }, async t => {
  const owner = await newBridge(t);
  const other = await newBridge(t);
  const id = await withPluginIdentity('fixture-owner', () => run(owner));
  const otherId = await withPluginIdentity('fixture-owner', () => run(other));
  assert.notEqual(id, otherId, 'IDs cannot name different live checkpoints in different bridges');
  const beforeResume = requests.length;
  assert.match(await withPluginIdentity('fixture-owner', () => resume(other, id)), /^Error:/);
  assert.match(await withPluginIdentity('fixture-owner', () => resume(owner, otherId)), /^Error:/);
  assert.match(await withPluginIdentity('fixture-other', () => resume(owner, id)), /^Error:/);
  assert.match(await resume(owner, id), /^Error:/);
  assert.equal(requests.length, beforeResume);
  assert.match(await withPluginIdentity('fixture-owner', () => resume(owner, id)), /FIXTURE_DONE/);
  assert.equal(requests.length, beforeResume + 1);
});

test('native batches clip large answers, retain scoped full text and reject duplicates before any work', {timeout:8000}, async t=>{
  const bridge=await newBridge(t), spawn=nativeTool(bridge);
  const first=requests.length, text='a'.repeat(15000)+'🌏 END OF FULL RESULT';
  const a={agent:'explore',task:'Fixture A'}, b={agent:'reviewer',task:'Fixture B'};
  for (const tasks of [[a,a],[a,{task:'invalid',system:'injected'}],[a,{agent:'unknown',task:'invalid'}],[a,{resume:'s999'}]])
    assert((await spawn.execute({tasks})).isError);
  assert.equal(requests.length,first);
  reply=()=>({content:text});
  try {
    const args={tasks:[a,b]};
    const result=await spawn.execute(args);
    assert.match(result.content,/^2 subagents: 2 done/);
    const ids=[...result.content.matchAll(/· (s\d+)/g)].map(m=>m[1]);
    assert.equal(new Set(ids).size,2); assert.match(result.content,/chars omitted/);
    assert(!result.content.includes(text));
    for(const resume of ids){
      assert.equal((await spawn.execute({resume})).content,text+`\n\n[subagent ${resume}]`);
      assert((await withPluginIdentity('other',()=>spawn.execute({tasks:[{resume},a]}))).isError);
      assert((await spawn.execute({tasks:[{resume,task:'x'},{resume,task:'y'}]})).isError);
    }
    assert.equal(requests.length,first+2);
    assert.deepEqual(Object.keys(a).sort(),['agent','task']);
  } finally {reply=defaultReply;}
});

test('the parent kernel receives partial status and the child checkpoint can continue', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const fixture = registerFixtureTool(bridge, 'fixture_partial_step');
  const completions = [];
  t.after(bridge.onEvent(event => {
    if (event.name === 'permission:request') queueMicrotask(() => bridge.decidePermission(event.payload.requestId, 'approved'));
    if (event.name === 'agent:tool-completed') completions.push(event.payload);
  }));
  const toolCall = (name, args) => ({ tool_calls: [{ index: 0, id: `call-${name}`, type: 'function', function: {
    name, arguments: JSON.stringify(args),
  } }] });
  // Exercise the bundled step limit, not the conservative unmetered-output cap.
  sampleUsage = { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 };
  t.after(() => { sampleUsage = undefined; });
  const start = requests.length;
  reply = ({ messages }) => {
    const last = messages.at(-1);
    if (last.role === 'user' && last.content === 'Drive fixture partial from parent') {
      return toolCall('spawn_agent', { agent:'worker', task: 'Produce fixture partial in child' });
    }
    if (messages.findLast(m => m.role === 'user')?.content.startsWith('Produce fixture partial in child')) {
      return { content: 'FIXTURE_PROGRESS', ...toolCall(fixture.name, {}) };
    }
    return defaultReply();
  };
  try {
    await bridge.submit('Drive fixture partial from parent');
    const result = requests.slice(start).flatMap(({ body }) => body.messages)
      .find(message => message.role === 'tool' && message.tool_call_id === 'call-spawn_agent');
    assert(result, 'parent model did not receive the child result');
    const completed = completions.find(event => event.toolCallId === 'call-spawn_agent');
    assert.equal(completed?.exitCode, 1);
    assert.match(result.content, /max iterations.*Returning partial progress/);
    const id = /\[subagent (s\d+)\]/.exec(result.content)?.[1]; assert(id);
    const recall = nativeTool(bridge);
    const before = requests.length;
    const read = await recall.execute({ resume:id });
    assert.equal(read.exitCode, 0, 'reading a partial result is not itself a partial run');
    assert.match(read.content,/max iterations.*Returning partial progress/);
    assert.equal(requests.length,before);
    const resumed = await recall.execute({ resume:id, task: 'Continue the fixture to completion' });
    assert.equal(resumed.exitCode, 0);
    assert.match(resumed.content, /FIXTURE_DONE/);
    assert(requests.at(-1).body.messages.some(message => message.content === 'fixture tool result'));
  } finally { reply = defaultReply; }
});

test('all-partial and mixed swarms report distinct outcomes', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const fixture = registerFixtureTool(bridge, 'fixture_swarm_partial_step');
  sampleUsage = { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 };
  t.after(() => { sampleUsage = undefined; });
  const spawn = nativeTool(bridge);
  reply = ({ messages }) => messages.findLast(m => m.role === 'user')?.content.startsWith('Check PARTIAL')
    ? { tool_calls: [{ index: 0, id: 'call-swarm-step', type: 'function', function: { name: fixture.name, arguments: '{}' } }] }
    : defaultReply();
  try {
    for (const [items, exitCode, partial] of [
      [['PARTIAL A', 'PARTIAL B'], 1, 2],
      [['PARTIAL A', 'COMPLETE B'], 0, 1],
    ]) {
      // Two 60-step workers hit the shared 120-request ceiling at the same
      // time as their step limits. Use the native 25-step ad-hoc role here.
      const result = await spawn.execute({tasks:items.map(item => ({tools:[fixture.name],task:`Check ${item}`}))});
      assert.equal(result.exitCode, exitCode);
      assert.equal(result.isError, exitCode !== 0);
      assert.equal(result.content.split('\n')[0], `2 subagents: ${2-partial} done, ${partial} stopped early.`);
      assert.equal(result.content.match(/· s\d+ \(stopped: step limit\)/g)?.length,partial);
    }
  } finally { reply = defaultReply; }
});

test('a swarm shares cumulative usage and marks a wholly failed batch as an error', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const spawn=nativeTool(bridge), usage=[];
  t.after(bridge.onEvent(event=>{ if(event.name==='subagent:done') usage.push(event.payload.usage); }));
  sampleUsage = { prompt_tokens: 2_000_000, completion_tokens: 10, total_tokens: 2_000_010 };
  try {
    const before = requests.length;
    const result = await spawn.execute({tasks:Array.from({length:12},(_,i)=>({task:`Check ${i}`}))});
    assert.match(result.content,/^12 subagents: 10 done, 2 failed/);
    assert.equal(requests.length - before, 10);
    assert.equal(usage.reduce((n,u)=>n+u.requests,0),10);
  } finally { sampleUsage = undefined; }
  const aborted = AbortSignal.abort();
  const failed = await spawn.execute({ tasks:[{task:'A'},{task:'B'}] }, undefined, { signal: aborted });
  assert.equal(failed.isError,true); assert.match(failed.content,/aborted/i);
});

test('completed native results retain 20 entries and never transfer between restarts', {timeout:8000}, async t=>{
  const a=await newBridge(t), tool=nativeTool(a);
  const ids=[];
  for(let i=0;i<21;i++) ids.push(await run(a,{task:`result ${i}`}));
  const before=requests.length;
  assert.equal(new Set(ids).size,21);
  assert((await tool.execute({resume:ids[0]})).isError);
  for (const resume of ids.slice(1)) assert.match((await tool.execute({resume})).content,/FIXTURE_DONE/);
  a.close();
  const b=await newBridge(t);
  assert((await nativeTool(b).execute({resume:ids.at(-1)})).isError);
  assert.equal(requests.length,before);
});

test('continuation stays on the original model without changing the main model', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const id = await run(bridge);
  await bridge.execCommand('/model', 'alternate-model@fixture-a');
  assert.equal(bridge.getThinking().model, 'alternate-model');
  assert.match(await resume(bridge, id), /FIXTURE_DONE/);
  assert.equal(requests.at(-1).body.model, 'fixture-model');
  assert.equal(bridge.getThinking().model, 'alternate-model');
  assert.match(requests.at(-1).url, /^\/fixture-a\//);

  await t.test('removing the original model prevents any new request', async () => {
    const file = path.join(home, 'settings.json');
    const prior = fs.readFileSync(file, 'utf8');
    const updated = JSON.parse(prior);
    updated.providers['fixture-a'].models = ['alternate-model'];
    updated.providers['fixture-a'].defaultModel = 'alternate-model';
    try {
      fs.writeFileSync(file, JSON.stringify(updated));
      await reloadSettings();
      await bridge.reloadProviders();
      assert.equal(bridge.getThinking().model, 'alternate-model');
      assert(!(await bridge.getModels()).models.some(model => model.provider === 'fixture-a' && model.id === 'fixture-model'));
      const beforeResume = requests.length;
      assert.match(await resume(bridge, id), /^Error: .*original model is unavailable/);
      assert.equal(requests.length, beforeResume);
    } finally {
      fs.writeFileSync(file, prior);
      await reloadSettings();
      await bridge.reloadProviders();
    }
  });

  await bridge.execCommand('/model', 'fixture-model@fixture-b');
  assert.equal(bridge.getThinking().provider, 'fixture-b');
  const beforeResume = requests.length;
  assert.match(await resume(bridge, id), /^Error:/);
  assert.equal(requests.length, beforeResume);
});

test('continuation cannot send history to a new endpoint under the same provider name', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const id = await run(bridge);
  const file = path.join(home, 'settings.json');
  const prior = fs.readFileSync(file, 'utf8');
  const updated = JSON.parse(prior);
  const nextEndpoint = updated.providers['fixture-a'].baseURL.replace('/fixture-a/', '/fixture-a-replaced/');
  updated.providers['fixture-a'].baseURL = nextEndpoint;
  try {
    fs.writeFileSync(file, JSON.stringify(updated));
    await reloadSettings();
    await bridge.reloadProviders();
    assert.equal(bridge.core.handlers.call('llm:get-client').config.baseURL, nextEndpoint);
    const beforeResume = requests.length;
    assert.match(await resume(bridge, id), /^Error:/);
    assert.equal(requests.length, beforeResume);
  } finally {
    fs.writeFileSync(file, prior);
    await reloadSettings();
  }
});

async function assertWaitingContinuationCancelled(bridge, id) {
  let reachedTool = 0, occupy;
  const occupied = new Promise(resolve => { occupy = resolve; });
  let finished = 0, release;
  const released = new Promise(resolve => { release = resolve; });
  const off = bridge.onEvent(event => {
    if (event.name === 'subagent:done' && event.payload.task.startsWith('Occupy fixture slot') && ++finished === 10) release();
  });
  const blocker = registerFixtureTool(bridge, 'fixture_hold_subagent_slot', {
    async execute(_args, _onChunk, context) {
      if (++reachedTool === 10) occupy();
      if (!context.signal.aborted) await once(context.signal, 'abort');
      return { content: 'released fixture slot', exitCode: 0, isError: false };
    },
  });
  reply = body => {
    if (!body.messages.some(message => message.role === 'user' && message.content.startsWith('Occupy fixture slot'))) return defaultReply();
    return { tool_calls: [{ index: 0, id: 'fixture-hold-call', type: 'function', function: {
      name: blocker.name, arguments: '{}',
    } }] };
  };
  try {
    await Promise.all(Array.from({ length: 10 }, (_, index) => bridge.core.handlers.call('subagent:run', {
      task: `Occupy fixture slot ${index}`, tools: [blocker], async: true,
    })));
    await occupied;
    const beforeStop = requests.length;
    const waiting = resume(bridge, id, 'Must not start after stop');
    bridge.cancel();
    assert.deepEqual(await waiting, { subagentCancelled: true, message: 'Subagent cancelled.' });
    assert.equal(requests.length, beforeStop);
    await released;
  } finally {
    off();
    reply = defaultReply;
    bridge.cancel();
  }
}

async function assertContinuationIgnoresLateParentStop(bridge, id) {
  let enter;
  const entered = new Promise(resolve => { enter = resolve; });
  const blocker = registerFixtureTool(bridge, 'fixture_hold_parent_turn', {
    async execute(_args, _onChunk, context) {
      enter();
      if (!context.signal.aborted) await once(context.signal, 'abort');
      return { content: 'released fixture parent', exitCode: 0, isError: false };
    },
  });
  reply = body => {
    if (!body.messages.some(message => message.role === 'user' && message.content.includes('Hold the main turn'))) return defaultReply();
    return { tool_calls: [{ index: 0, id: 'fixture-parent-call', type: 'function', function: {
      name: blocker.name, arguments: '{}',
    } }] };
  };
  try {
    const main = bridge.submit('Hold the main turn');
    await entered;
    bridge.cancel();
    const continued = resume(bridge, id, 'Start new work after stop');
    assert.deepEqual(await main, { stopReason: 'cancelled' });
    assert.match(await continued, /FIXTURE_DONE/);
  } finally {
    reply = defaultReply;
    bridge.cancel();
  }
}

for (const detached of [false, true]) test(`stopping a native batch settles only pending cards (detached=${detached})`, { timeout: 8000 }, async t => {
  const bridge = await newBridge(t), toolCallId = 'stop-native-batch';
  const tasks = ['left', 'right'].map(task => ({ agent: 'worker', task }));
  const started = Promise.withResolvers(), gate = Promise.withResolvers(), finished = Promise.withResolvers();
  const done = [];
  const off = bridge.onEvent(({ name, payload }) => {
    if (payload?.toolCallId !== toolCallId) return;
    if (name === 'subagent:started' && payload.task === 'right') started.resolve();
    if (name === 'subagent:done') {
      done.push(payload);
      if (done.filter(p => p.subagentId).length === 2) finished.resolve();
    }
  });
  waitResponse = body => tasks.some(t => body.messages.at(-1).content.startsWith(t.task)) ? gate.promise : undefined;
  reply = body => body.messages.some(m => m.role === 'tool') ? defaultReply() : { tool_calls: [{ index: 0, id: toolCallId, type: 'function', function: {
    name: 'spawn_agent', arguments: JSON.stringify({ tasks }),
  } }] };
  try {
    const main = bridge.submit('Stop the batch');
    await started.promise;
    if (detached) {
      await bridge.execCommand('/background', toolCallId);
      assert.equal((await main).stopReason, 'end_turn');
    }
    bridge.cancel();
    if (!detached) assert.equal((await main).stopReason, 'cancelled');
    await finished.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert(done.every(p => p.cancelled));
    assert.equal(new Set(done.map(p => p.subagentId).filter(Boolean)).size, 2);
    assert.equal(done.length, detached ? 2 : 3, 'only a still-pending launcher needs cancellation');
  } finally { gate.resolve(); off(); reply = defaultReply; waitResponse = undefined; }
});

async function assertSwarmCancelsOnce(bridge, queued = false) {
  const controller = new AbortController();
  const initial = queued ? 10 : 2;
  const items = Array.from({ length: queued ? 12 : initial }, (_, index) => String(index));
  let active = 0, started = 0, ready;
  const initialActive = new Promise(resolve => { ready = resolve; });
  const blocker = registerFixtureTool(bridge, queued ? 'fixture_hold_queued_swarm_child' : 'fixture_hold_swarm_child', {
    async execute(_args, _onChunk, context) {
      if (++active === initial) ready();
      if (!context.signal.aborted) await once(context.signal, 'abort');
      return { content: 'released fixture member', exitCode: 0, isError: false };
    },
  });
  reply = () => ({ tool_calls: [{ index: 0, id: 'fixture-swarm-call', type: 'function', function: {
    name: blocker.name, arguments: '{}',
  } }] });
  const spawn = nativeTool(bridge);
  const events = [];
  const off = bridge.onEvent(event => {
    if (event.name==='subagent:done') events.push(event.payload);
    if (event.name === 'subagent:started' && ++started > initial) queueMicrotask(() => bridge.cancel());
  });
  try {
    const pending = spawn.execute({tasks:items.map(item=>({agent:'worker', task:`Hold member ${item}`}))}, undefined,
      queued ? undefined : { signal: controller.signal });
    await initialActive;
    if (queued) bridge.cancel();
    else controller.abort();
    assert.match((await pending).content, new RegExp(`${items.length} subagents: 0 done, ${items.length} failed`));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started, initial, 'stop must not launch queued swarm members');
    assert.equal(new Set(events.map(e=>e.subagentId)).size,initial);
    assert.equal(events.length,initial); assert(events.every(e=>e.cancelled));
  } finally {
    if (queued) bridge.cancel();
    else controller.abort();
    off();
    reply = defaultReply;
  }
}

test('continuations follow the current bridge lifecycle', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const id = await run(bridge);
  await t.test('stop cancels a queued continuation without a caller signal', () => assertWaitingContinuationCancelled(bridge, id));
  await t.test('late parent cancellation leaves a new continuation running', () => assertContinuationIgnoresLateParentStop(bridge, id));
  await t.test('parallel child cancellations settle each launch exactly once', () => assertSwarmCancelsOnce(bridge));
  await t.test('stop prevents queued swarm members from launching without a caller signal', () => assertSwarmCancelsOnce(bridge, true));
  await t.test('a fresh child cannot use a changed tool capability', async () => {
    const tool = registerFixtureTool(bridge, 'fixture_fresh_capability_replace', { readOnly: true });
    let executions = 0;
    reply = body => {
      reply = defaultReply;
      assert(body.tools.some(entry => entry.function.name === tool.name));
      bridge.extCtx.agent.unregisterTool(tool.name);
      registerFixtureTool(bridge, tool.name, {
        modifiesFiles: true,
        async execute() {
          executions++;
          return { content: 'replacement fixture result', exitCode: 0, isError: false };
        },
      });
      return { tool_calls: [{ index: 0, id: 'fixture-replaced-call', type: 'function', function: {
        name: tool.name, arguments: '{}',
      } }] };
    };
    try {
      await run(bridge, { tools: [tool] });
      assert.equal(executions, 0, 'the child must not dispatch an unapproved replacement');
    } finally {
      reply = defaultReply;
    }
  });
  await t.test('workspace changes prevent a continuation from transferring history', async () => {
    const changed = fs.mkdtempSync(path.join(home, 'new-workspace-'));
    bridge.core.bus.emit('shell:cwd-change', { cwd: changed });
    assert.equal(bridge.core.handlers.call('cwd'), changed);
    const beforeResume = requests.length;
    assert.match(await resume(bridge, id), /^Error:/);
    assert.equal(requests.length, beforeResume);
  });
});
