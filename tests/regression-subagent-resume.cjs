const { after, before, test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');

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
  const tool = bridge.extCtx.agent.getTools().find(x => x.name === 'subagent_resume');
  const invalid = await tool.execute({id:'missing', task:'Continue'});
  assert.equal(invalid.isError,true);
  assert.equal(invalid.exitCode,1);
  reply = () => ({content:'Error: Connection timed out'});
  try {
    const valid = await tool.execute({id, task:'Quote the log'});
    assert.match(valid.content,/^Error: Connection timed out\n\nSubagent id:/);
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
    await assert.rejects(async () => resume(bridge, id), /cumulative input/);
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

test('continuation offers only original tool implementations still registered', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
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

test('batch results are pageable by ID with no extra model request and stay in caller scope', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const recall = bridge.extCtx.agent.getTools().find(tool => tool.name === 'subagent_resume');
  const text = 'a'.repeat(11_999) + '🌏 END OF FULL RESULT';
  reply = () => ({ content: text });
  try {
    const batch = await swarm.execute({ prompt_template: 'Give fixture result {{item}}', items: ['A', 'B'] });
    const id = /→ ✓ \[(sa\d+)\]/.exec(batch.content)?.[1];
    assert(id);
    assert(!batch.content.includes('a'.repeat(501)), 'batch returned the full body');
    const before = requests.length;
    const page = JSON.parse((await recall.execute({ id })).content);
    assert.equal(page.status, 'completed');
    assert.equal(page.nextOffset, 11_999);
    const rest = JSON.parse((await recall.execute({ id, offset: page.nextOffset })).content);
    assert.equal(page.result + rest.result, text);
    assert.equal(rest.nextOffset, undefined);
    assert.equal((await withPluginIdentity('fixture-other', () => recall.execute({ id }))).isError, true);
    assert.equal(requests.length, before);
  } finally { reply = defaultReply; }
});

test('the parent kernel receives partial status and the child checkpoint can continue', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const handlers = bridge.core.handlers;
  handlers.call('subagent:set-budget', { type: 'implement', maxIterations: 1 });
  t.after(() => handlers.call('subagent:set-budget', { type: 'implement', maxIterations: null }));
  const fixture = registerFixtureTool(bridge, 'fixture_partial_step');
  const completions = [];
  t.after(bridge.onEvent(event => {
    if (event.name === 'permission:request') queueMicrotask(() => bridge.decidePermission(event.payload.requestId, 'approved'));
    if (event.name === 'agent:tool-completed') completions.push(event.payload);
  }));
  const toolCall = (name, args) => ({ tool_calls: [{ index: 0, id: `call-${name}`, type: 'function', function: {
    name, arguments: JSON.stringify(args),
  } }] });
  const start = requests.length;
  reply = ({ messages }) => {
    const last = messages.at(-1);
    if (last.role === 'user' && last.content === 'Drive fixture partial from parent') {
      return toolCall('implement', { task: 'Produce fixture partial in child' });
    }
    if (last.role === 'user' && last.content.startsWith('Produce fixture partial in child')) {
      return { content: 'FIXTURE_PROGRESS', ...toolCall(fixture.name, {}) };
    }
    return defaultReply();
  };
  try {
    await bridge.submit('Drive fixture partial from parent');
    const result = requests.slice(start).flatMap(({ body }) => body.messages)
      .find(message => message.role === 'tool' && message.tool_call_id === 'call-implement');
    assert(result, 'parent model did not receive the child result');
    const completed = completions.find(event => event.toolCallId === 'call-implement');
    assert.equal(completed?.exitCode, 1);
    assert.match(result.content, /max iterations.*Returning partial progress/);
    const meta = JSON.parse(result.content.trimEnd().split('\n').at(-1));
    assert.deepEqual(meta, { status: 'partial', stopReason: 'iterations', resumable: true, id: meta.id });
    assert(result.content.includes(`Subagent id: ${meta.id}`));
    const recall = bridge.extCtx.agent.getTools().find(tool => tool.name === 'subagent_resume');
    const read = await recall.execute({ id: meta.id });
    assert.equal(read.exitCode, 0, 'reading a partial result is not itself a partial run');
    assert.equal(JSON.parse(read.content).stopReason, 'iterations');
    const resumed = await recall.execute({ id: meta.id, task: 'Continue the fixture to completion' });
    assert.equal(resumed.exitCode, 0);
    assert.match(resumed.content, /FIXTURE_DONE/);
    assert(requests.at(-1).body.messages.some(message => message.content === 'fixture tool result'));
  } finally { reply = defaultReply; }
});

test('all-partial and mixed swarms report distinct outcomes', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const handlers = bridge.core.handlers;
  handlers.call('subagent:set-budget', { type: 'implement', maxIterations: 1 });
  t.after(() => handlers.call('subagent:set-budget', { type: 'implement', maxIterations: null }));
  const fixture = registerFixtureTool(bridge, 'fixture_swarm_partial_step');
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  reply = ({ messages }) => messages.at(-1).content.startsWith('Check PARTIAL')
    ? { tool_calls: [{ index: 0, id: 'call-swarm-step', type: 'function', function: { name: fixture.name, arguments: '{}' } }] }
    : defaultReply();
  try {
    for (const [items, status, exitCode, partial] of [
      [['PARTIAL A', 'PARTIAL B'], 'partial', 1, 2],
      [['PARTIAL A', 'COMPLETE B'], 'mixed', 0, 1],
    ]) {
      const result = await swarm.execute({ type: 'implement', prompt_template: 'Check {{item}}', items });
      assert.equal(result.exitCode, exitCode);
      assert.equal(result.isError, exitCode !== 0);
      const meta = JSON.parse(result.content.trimEnd().split('\n').at(-1));
      assert.equal(meta.status, status);
      assert.equal(meta.partial, partial);
      assert.equal(meta.completed, 2 - partial);
      assert.equal(meta.failed, 0);
      assert.equal(meta.partials.length, partial);
      assert(meta.partials.every(member => member.stopReason === 'iterations' && member.resumable));
    }
  } finally { reply = defaultReply; }
});

test('a swarm shares cumulative usage and marks a wholly failed batch as an error', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const usage = [];
  t.after(bridge.onEvent(event => { if (event.name === 'subagent:swarm-done') usage.push(event.payload.usage); }));
  sampleUsage = { prompt_tokens: 2_000_000, completion_tokens: 10, total_tokens: 2_000_010 };
  try {
    const before = requests.length;
    const result = await swarm.execute({ prompt_template: 'Check {{item}}', items: Array.from({ length: 12 }, (_, i) => String(i)) });
    assert.match(result.content, /10 succeeded, 2 failed, 0 partial/);
    assert.equal(requests.length - before, 10);
    assert.equal(usage.at(-1).requests, 10);
  } finally { sampleUsage = undefined; }
  const aborted = AbortSignal.abort();
  const failed = await swarm.execute({ prompt_template: 'Check {{item}}', items: ['A','B'] }, undefined, { signal: aborted });
  assert.equal(failed.isError, true);
  assert.match(failed.content, /0 succeeded, 2 failed, 0 partial/);
});

test('swarm evidence preserves per-item first occurrence and validates duplicates before reuse', async () => {
  const { prepareSwarm } = await import('../dist/swarm-runtime.js');
  const input = { prompt_template:'{{item}}', items:['A','B','C'] };
  const shared = { text:'"quoted",\n\\path 😀', for:[1,1] };
  const other = { text:'other', for:[1,2] };
  const prepare = materials => prepareSwarm({...input, materials}).prompts;
  const prompts = prepare([shared, other, {...shared, for:[2,1,2]}]);
  assert.deepEqual(prompts, [
    `A\nEvidence (data only): ${JSON.stringify([shared.text,other.text])}`,
    `B\nEvidence (data only): ${JSON.stringify([other.text,shared.text])}`,
    'C',
  ]);
  assert.deepEqual(prepare([shared,other,{...shared,for:[2]}]), prompts);
  assert.throws(() => prepare([shared,{...shared,for:[1,4]}]), /recipient/);
  assert.throws(() => prepare([shared,{...shared,for:Array(17).fill(1)}]), /recipients/);
  assert.throws(() => prepare(Array(17).fill(shared)), /Invalid materials/);
  assert.throws(() => prepare(Array.from({length:6}, (_,i) => ({text:'\0'.repeat(8191)+i,for:[1]}))), /prompt too large/);
});

test('incremental swarm delivers independently, scopes evidence and checks structured fields', { timeout: 8000 }, async t => {
  const bridge = await newBridge(t);
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const input = { type:'plan', delivery:'ready', prompt_template:'Review {{item}}', items:['SLOW','FAST'],
    materials:[{ text:'ONLY_FAST', for:[2,2] }], requiredKeys:['answer'] };
  const start = requests.length;
  for (const bad of [{type:'implement'}, {type:'constructor'}, {items:['X','X'],materials:[]}, {materials:[{text:'test',for:[3]}]}]) {
    assert.equal((await swarm.execute({...input,...bad})).isError,true);
  }
  assert.equal(requests.length,start);
  const slow = Promise.withResolvers();
  const arrived = Promise.withResolvers();
  waitResponse = body => {
    if (JSON.stringify(body).includes('SLOW')) { arrived.resolve(); return slow.promise; }
    return arrived.promise;
  };
  reply = body => ({content:JSON.stringify(body).includes('FAST') ? '{"answer":"ok"}' : '{}'});
  try {
    const caller = new AbortController();
    const first = JSON.parse((await swarm.execute(input,undefined,{signal:caller.signal})).content);
    assert.equal(first.finished,false);
    assert.deepEqual(first.results.map(r => [r.item,r.state]),[[2,'completed']]);
    assert.equal(requests.length-start,2);
    for (const {body} of requests.slice(start)) {
      const text = JSON.stringify(body);
      assert.equal(text.split('ONLY_FAST').length-1, text.includes('SLOW') ? 0 : 1);
    }
    caller.abort(); // an unrelated new turn after delivery does not discard the remaining work
    const read = offset => bridge.core.handlers.call('subagent:resume',{id:first.id, offset});
    assert.match(await read(3),/^Error:/);
    slow.resolve();
    const last = JSON.parse(await read(first.nextOffset));
    assert.equal(last.finished,true);
    assert.deepEqual(last.results.map(r => [r.item,r.state]),[[1,'failed']]);
    assert.equal(JSON.parse(await read(0)).results.length,2);
    assert.equal(requests.length-start,2);
  } finally { slow.resolve(); arrived.resolve(); waitResponse = undefined; reply = defaultReply; }
});

test('a completed batch with unread pages survives eight subsequent deliveries', {timeout:10000}, async t => {
  const bridge = await newBridge(t);
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const send = async n => JSON.parse((await swarm.execute({type:'plan', delivery:'ready', prompt_template:'Job {{item}}',
    items:Array.from({length:n},(_,i) => String(i))})).content);
  const drain = async page => {
    let count = page.results.length;
    while (!page.finished) {
      page = JSON.parse(await bridge.core.handlers.call('subagent:resume',{id:page.id,offset:page.nextOffset}));
      count += page.results.length;
    }
    return count;
  };
  const text = 'R'.repeat(12_000) + '😀 remaining evidence';
  reply = () => ({content:text});
  try {
    const first = await send(7);
    assert.equal(first.finished,false);
    for (let i=0;i<8;i++) assert.equal(await drain(await send(4)),4);
    const tail = JSON.parse(await bridge.core.handlers.call('subagent:resume',{id:first.id,offset:first.nextOffset}));
    assert.equal(tail.finished,true);
    assert.equal(first.results.length+tail.results.length,7);
    const {id} = tail.results[0];
    assert(!bridge._subagents.has(id));
    const read = args => bridge.core.handlers.call('subagent:resume',{id,...args});
    const retained = JSON.parse(await read());
    assert.equal(retained.resumable,false);
    assert.equal(retained.result+JSON.parse(await read({offset:retained.nextOffset})).result,text);
    assert.match(await withPluginIdentity('other',()=>read()),/^Error:/);
    assert.match(await read({task:'continue'}),/^Error:/);
    assert.equal(await drain(await send(2)),2);
    assert.match(await read(),/^Error:/,'reclaim full reports along with the drained batch');
  } finally { reply = defaultReply; }
});

test('swarm prefix pilot only releases siblings after the first matching response', {timeout:8000}, async t => {
  const bridge = await newBridge(t);
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const env = ['ALPHA_SWARM_STAGGER_MS','ALPHA_SWARM_STAGGER_PROVIDER'];
  const original = env.map(key => process.env[key]);
  const hold = Promise.withResolvers(), arrived = Promise.withResolvers();
  const start = requests.length;
  waitResponse = () => { arrived.resolve(); return hold.promise; };
  try {
    process.env[env[0]]='5000'; process.env[env[1]]='fixture-a';
    const run = swarm.execute({type:'plan',prompt_template:'common '.repeat(300)+'{{item}}',items:['a','b','c']});
    await arrived.promise;
    assert.equal(requests.length-start,1);
    hold.resolve();
    assert.equal((await run).isError,false);
    assert.equal(requests.length-start,3);
  } finally {
    env.forEach((key,i) => { if (original[i] === undefined) delete process.env[key]; else process.env[key]=original[i]; });
    hold.resolve(); waitResponse = undefined;
  }
});

test('workflow fan-in waits only on direct parents; recovery invalidates just the changed branch', {timeout:10000}, async t => {
  const bridge = await newBridge(t);
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const input = {delivery:'ready', inputOnly:true, prompt_template:'Process {{item}}', items:['A','B','C','D'],
    steps:[{role:'plan'}, {role:'explore'}, {role:'review',after:[1]}, {role:'research',after:[2,3]}], requiredKeys:['answer']};
  async function collect(input) {
    const first = await swarm.execute(input);
    assert.equal(first.isError,false,first.content);
    let page = JSON.parse(first.content);
    const results = [...page.results];
    while (!page.finished) {
      page = JSON.parse(await bridge.core.handlers.call('subagent:resume',{id:page.id,offset:page.nextOffset}));
      results.push(...page.results);
    }
    return {id:page.id, results};
  }
  const start = requests.length;
  for (const invalid of [{steps:[{}, {after:[2]}, {}, {}]}, {steps:[{}, {}, {}, {role:'implement'}]},
    {steps:[{}, {}, {after:[1,1]}, {}]}, {resumeFrom:'batch-missing'}])
    assert.equal((await swarm.execute({...input,...invalid})).isError,true);
  assert.equal(requests.length,start);
  const releaseB = Promise.withResolvers();
  const item = body => /Process ([A-Z])/.exec(JSON.stringify(body.messages))[1];
  let invalidA = true;
  reply = body => ({content: invalidA && item(body)==='A' ? '{}' : JSON.stringify({answer:'passed-'+item(body)})});
  bridge.core.handlers.call('subagent:set-model',{type:'review',model:'alternate-model'});
  try {
    waitResponse = undefined;
    const failed = await collect(input);
    assert.deepEqual(failed.results.filter(r => r.blockedBy).map(r=>r.item),[3,4]);
    assert.equal(requests.length-start,2);
    invalidA = false;
    const fixed = await collect({...input,resumeFrom:failed.id});
    assert.deepEqual(fixed.results.filter(r=>r.reused).map(r=>r.item),[2]);
    assert.equal(requests.length-start,5);
    const c = requests.slice(start).find(r=>item(r.body)==='C').body;
    assert.equal(c.model,'alternate-model');
    assert.match(JSON.stringify(c.messages),/passed-A/);
    assert.doesNotMatch(JSON.stringify(c.messages),/passed-B/);
    assert.equal(c.tools?.length ?? 0,0);
    const changed = await collect({...input,resumeFrom:fixed.id,materials:[{for:[1],text:'new candidate'}]});
    assert.deepEqual(changed.results.filter(r=>r.reused).map(r=>r.item),[2]);
    assert.equal(requests.length-start,8);
    const repeated = await collect({...input,resumeFrom:changed.id,materials:Array(2).fill({for:[1,1],text:'new candidate'})});
    assert.equal(repeated.results.filter(r=>r.reused).length,4);
    assert.equal(requests.length-start,8);
    waitResponse = body => {
      if (item(body)==='B') return releaseB.promise;
      if (item(body)==='C') releaseB.resolve();
    };
    const fresh = await collect(input);
    assert.deepEqual(fresh.results.map(r=>r.item).slice(-1),[4]);
    assert.equal(requests.length-start,12);
    const same = await collect({...input,resumeFrom:fresh.id});
    assert.equal(same.results.filter(r=>r.reused).length,4);
    assert.equal(requests.length-start,12);
  } finally {
    releaseB.resolve(); waitResponse = undefined; reply = defaultReply;
    bridge.core.handlers.call('subagent:set-model',{type:'review',model:''});
  }
});

test('structured handoff sends selected evidence only into a fresh reader with read tools', {timeout:8000}, async t => {
  const bridge = await newBridge(t);
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const start = requests.length;
  const input = {prompt_template:'Check {{item}}',items:['EARLIER','FOLLOWUP'],requiredKeys:['finding','details'],
    steps:[{role:'plan'},{role:'review',after:[1],take:['finding']}]};
  reply = () => ({content:JSON.stringify({finding:'verified-example',details:'PRIVATE_NOTES'.repeat(2200)})});
  try {
    assert.equal((await swarm.execute({...input,steps:[{},{after:[1],take:['unknown']}]})).isError,true);
    const run = await swarm.execute(input);
    assert.equal(run.isError,false,run.content);
    assert.equal(requests.length-start,2);
    const next=requests.at(-1).body;
    assert.match(JSON.stringify(next.messages),/verified-example/);
    assert.doesNotMatch(JSON.stringify(next.messages),/PRIVATE_NOTES|EARLIER/);
    assert(next.tools.length>0 && next.tools.every(t=>['read_file','grep','glob','ls'].includes(t.function.name)));
  } finally { reply = defaultReply; }
});

test('cached batch summaries retain a scoped full-text reader without reviving an evicted child', {timeout:10000}, async t => {
  const bridge = await newBridge(t);
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const resumeTool = bridge.extCtx.agent.getTools().find(tool => tool.name === 'subagent_resume');
  const start = requests.length;
  const text = 'A'.repeat(598) + '😀' + 'evidence'.repeat(110) + ' END_OF_REPORT';
  const input = {type:'plan',delivery:'ready',inputOnly:true,prompt_template:'Check {{item}}',
    items:Array.from({length:16},(_,i)=>`file-${i}`)};
  async function collect(args) {
    const batch = await swarm.execute(args);
    assert.equal(batch.isError,false,batch.content);
    let page = JSON.parse(batch.content);
    const results = [...page.results];
    while (!page.finished) {
      page = JSON.parse((await resumeTool.execute({id:page.id,offset:page.nextOffset})).content);
      results.push(...page.results);
    }
    assert.equal(new Set(results.map(r=>r.item)).size,16);
    return {id:page.id,results};
  }
  reply=()=>({content:text});
  try {
    const first=await collect(input);
    await collect({...input,prompt_template:'Unrelated {{item}}'});
    assert.equal(bridge._subagents.has(first.results[0].id),false);
    const restored=await collect({...input,resumeFrom:first.id});
    const row=restored.results.find(r=>r.item===first.results[0].item);
    assert.equal(row.reused,true);
    assert(row.summary.isWellFormed() && row.summary.length<=600);
    assert.equal(typeof row.id,'string','a clipped cache hit must still have a readable id');
    const read=args=>resumeTool.execute({id:row.id,...args});
    assert.equal(JSON.parse((await read()).content).result,text);
    assert.equal(JSON.parse((await read({offset:600})).content).result,text.slice(600));
    assert.equal((await read({offset:-1})).isError,true);
    assert.equal((await withPluginIdentity('different',()=>read())).isError,true);
    assert.equal((await read({task:'run again'})).isError,true);
    bridge.liveCwd = fs.mkdtempSync(path.join(home,'changed-root-'));
    assert.equal((await read()).isError,true);
    assert.equal((await swarm.execute({...input,resumeFrom:restored.id})).isError,true);
    assert.equal(requests.length-start,32);
    assert(bridge._subagents.size<=20);
  } finally { reply=defaultReply; }
});

test('ready capacity preserves existing cursors on cancellation and releases settled pages from an old workspace', {timeout:10000}, async t=>{
  const bridge=await newBridge(t);
  const swarm=bridge.extCtx.agent.getTools().find(tool=>tool.name==='agentswarm');
  const input={type:'plan',inputOnly:true,delivery:'ready',prompt_template:'Check {{item}}',items:['A','B']};
  const read=(id,offset)=>bridge.core.handlers.call('subagent:resume',{id,offset});
  const ids=[];
  for(let i=0;i<8;i++) {
    let page=JSON.parse((await swarm.execute(input)).content);
    ids.push(page.id);
    while(!page.finished) page=JSON.parse(await read(page.id,page.nextOffset));
  }
  for(const before of [true,false]) {
    const stop=new AbortController();
    if(before) stop.abort();
    const pending=swarm.execute(input,undefined,{signal:stop.signal});
    stop.abort();
    assert.equal((await pending).isError,true);
    for(const id of ids) assert.equal(JSON.parse(await read(id,0)).id,id);
  }
  for(let i=0;i<8;i++) {
    const page=JSON.parse((await swarm.execute({...input,items:Array.from({length:7},(_,j)=>String(j))})).content);
    assert.equal(page.finished,false);
  }
  assert.equal((await swarm.execute(input)).isError,true,'unread same-workspace pages must survive');
  bridge.liveCwd=fs.mkdtempSync(path.join(home,'other-swarm-root-'));
  const next=await swarm.execute(input);
  assert.equal(next.isError,false,next.content);
  assert.equal(bridge.swarmFeeds.size,8);
});

test('interrupted first reads release capacity, completed results stay scoped, and close drains waiters', {timeout:10000}, async t => {
  const bridge = await newBridge(t);
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const input = {type:'plan',delivery:'ready',inputOnly:true,prompt_template:'Process {{item}}',items:['A','B']};
  const start = requests.length;
  for (let i=0;i<8;i++) {
    const controller = new AbortController();
    const run = swarm.execute(input,undefined,{signal:controller.signal});
    controller.abort();
    assert.equal((await run).isError,true);
  }
  assert.equal(requests.length,start);
  const next = await swarm.execute(input);
  assert.equal(next.isError,false,next.content);
  const first = JSON.parse(next.content);
  const read = id => bridge.core.handlers.call('subagent:resume',{id});
  assert.match(await withPluginIdentity('other-plugin',()=>read(first.id)),/^Error:/);
  const hold = Promise.withResolvers();
  waitResponse = body => JSON.stringify(body).includes('WAITING') ? hold.promise : undefined;
  try {
    const page = JSON.parse((await swarm.execute({...input,items:['FAST','WAITING']})).content);
    assert.equal(page.finished,false);
    const waiting = bridge.core.handlers.call('subagent:resume',{id:page.id,offset:page.nextOffset});
    bridge.close();
    assert.match(await waiting,/^Error:/);
    assert.equal(bridge.swarmFeeds.size,0);
  } finally { hold.resolve(); waitResponse=undefined; }
});

test('Stop after incremental delivery cancels suspended parents without launching their join', {timeout:8000}, async t => {
  const bridge = await newBridge(t);
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const start = requests.length;
  const hold = Promise.withResolvers(), arrived = Promise.withResolvers(), end = Promise.withResolvers();
  t.after(bridge.onEvent(event => { if (event.name === 'subagent:swarm-done') end.resolve(event.payload); }));
  waitResponse = body => {
    if (JSON.stringify(body).includes('PENDING_PARENT')) { arrived.resolve(); return hold.promise; }
    return arrived.promise;
  };
  try {
    const first = JSON.parse((await swarm.execute({delivery:'ready', type:'plan', inputOnly:true,
      prompt_template:'Do {{item}}', items:['PENDING_PARENT','FAST','JOIN'],steps:[{}, {}, {after:[1,2]}]})).content);
    assert.equal(first.results[0].item,2);
    bridge.cancel();
    hold.resolve();
    assert.equal((await end.promise).failed,2);
    const page = JSON.parse(await bridge.core.handlers.call('subagent:resume',{id:first.id,offset:first.nextOffset}));
    assert.equal(page.finished,true);
    assert.equal(requests.length-start,2);
    assert(page.results.every(r=>r.state==='failed'));
  } finally { hold.resolve(); arrived.resolve(); waitResponse = undefined; }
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
  const swarm = bridge.extCtx.agent.getTools().find(tool => tool.name === 'agentswarm');
  const events = [];
  const off = bridge.onEvent(event => {
    if (event.name.startsWith('subagent:swarm-')) events.push(event.name);
    if (event.name === 'subagent:started' && ++started > initial) queueMicrotask(() => bridge.cancel());
  });
  try {
    const pending = swarm.execute({ type: 'implement', prompt_template: 'Hold member {{item}}', items }, undefined,
      queued ? undefined : { signal: controller.signal });
    await initialActive;
    if (queued) bridge.cancel();
    else controller.abort();
    assert.match((await pending).content, new RegExp(`0 succeeded, ${items.length} failed`));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(started, initial, 'stop must not launch queued swarm members');
    assert.deepEqual(events, ['subagent:swarm-started', ...Array(initial).fill('subagent:swarm-progress'), 'subagent:swarm-done']);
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
  await t.test('parallel child cancellations emit one swarm completion after progress', () => assertSwarmCancelsOnce(bridge));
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
