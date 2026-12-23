import assert from 'node:assert/strict';
import { once } from 'node:events';
import * as fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-custom-child-')));
const home = path.join(root, 'home');
const fetchOriginal = globalThis.fetch;
const requests = [];
const defaultReply = () => ({ content: 'FIXTURE_DONE' });
let reply = defaultReply;
let AshBridge, withPluginIdentity, server;
const role = { id: '00000000-0000-4000-8000-000000000001', name: 'Fixture reviewer', description: 'Check specimen count',
  systemPrompt: 'Saved role instruction: count specimens.', tools: ['read_file'] };
const overrides = [{ model: 'fixture-fast' }, { maxIterations: 4 }, { budgetTokens: 1000 }];
const model = 'fixture-model';

before(async () => {
  fs.mkdirSync(home);
  process.env.AGENT_SH_HOME = home;
  process.env.HISTFILE = path.join(home, 'shell-history');
  for (const key of Object.keys(process.env)) if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key)) delete process.env[key];
  if (process.platform !== 'win32') {
    process.env.SHELL = path.join(home, 'clean-bash');
    fs.writeFileSync(process.env.SHELL, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o755 });
  }
  server = http.createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const c of req) raw += c;
      const body = JSON.parse(raw);
      requests.push({ url: req.url, body });
      const delta = await reply(body);
      if (res.destroyed) return;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const chunk = (part, finish_reason) => 'data: ' + JSON.stringify({ id: 'role-fixture', object: 'chat.completion.chunk', created: 1,
        model: body.model, choices: [{ index: 0, delta: part, finish_reason }] }) + '\n\n';
      res.end(chunk(delta, null) + chunk({}, delta.tool_calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
    } catch { res.writeHead(400).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  globalThis.fetch = (input, init) => {
    if (new URL(typeof input === 'string' || input instanceof URL ? input : input.url).origin !== origin) throw Error('Only fixture loopback allowed');
    return fetchOriginal(input, init);
  };
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', startupBanner: false,
    providers: { fixture: { apiKey: 'fixture-key', baseURL: `${origin}/fixture/v1`, defaultModel: model, models: [model, 'fixture-fast'] } } }));
  ({ AshBridge } = await import('../dist/bridges/ash.js'));
  ({ withPluginIdentity } = await import('../dist/plugin-approvals.js'));
});

after(async () => {
  globalThis.fetch = fetchOriginal;
  if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  fs.rmSync(root, { recursive: true, force: true });
});

async function fixture(t, profiles = [role], enable = true) {
  const cwd = fs.mkdtempSync(path.join(root, 'work-'));
  const live = { projectId: 'project-a', profiles };
  const bridge = new AshBridge({ cwd, provider: 'fixture', model, ...(enable ? { customSubagents: () => live.projectId ? live : undefined } : {}) });
  t.after(() => { bridge.close(); reply = defaultReply; });
  await bridge.ready();
  const events = [];
  const off = bridge.onEvent(e => events.push(e));
  t.after(off);
  return { bridge, cwd, live, events, tool: bridge.extCtx.agent.getTools().find(t => t.name === 'subagent_custom') };
}
function execute(tool, args, signal = new AbortController().signal) { return tool.execute(args, undefined, { signal }); }
const getId = result => /Subagent id: (\S+)/.exec(result.content ?? result)?.[1];
const names = () => (requests.at(-1).body.tools ?? []).map(t => t.function.name).sort();
const resume = (bridge, id) => bridge.core.handlers.call('subagent:resume', { id, task: 'Continue the synthetic task' });
const launch = { action: 'run', role: 'fixture reviewer', task: 'Inspect the synthetic specimens' };
const call = (name, args) => ({ tool_calls: [{ index: 0, id: 'fixture-tool', type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

test('saved role uses kernel tools and original model; inline roles have fresh context and are never saved', async t => {
  const { bridge, tool, events, cwd } = await fixture(t);
  fs.writeFileSync(path.join(cwd, 'specimens.txt'), 'APPROVED_LOCAL_SPECIMENS\n');
  const listed = JSON.parse((await execute(tool, { action: 'list' })).content);
  assert.deepEqual(listed, [{ id: role.id, name: role.name, description: role.description, tools: ['read_file'] }]);
  assert(!events.some(e => e.name === 'subagent:started'));
  reply = body => body.messages.some(m => m.role === 'tool') ? defaultReply() : call('read_file', { path: 'specimens.txt' });
  const saved = await bridge.core.handlers.call('tool:execute', { name: 'subagent_custom', tool, id: 'parent-call-1', args: launch, signal: new AbortController().signal });
  assert.equal(saved.isError, false, saved.content);
  assert(getId(saved));
  assert.deepEqual(names(), ['read_file']);
  assert.equal(requests.at(-1).body.model, model);
  assert.match(requests.at(-1).url, /^\/fixture\//);
  assert(requests.at(-1).body.messages.some(m => m.role === 'tool' && String(m.content).includes('APPROVED_LOCAL_SPECIMENS')));
  assert(requests.at(-1).body.messages.some(m => m.role === 'system' && String(m.content).includes(role.systemPrompt)));
  const started = events.find(e => e.name === 'subagent:started').payload;
  assert.equal(started.label, role.name);
  assert.equal(started.type, 'custom');
  assert.equal(started.toolCallId, 'parent-call-1');
  assert(!Object.hasOwn(started, 'systemPrompt'));
  assert(events.some(e => e.name === 'subagent:done' && e.payload.toolCallId === 'parent-call-1'));
  reply = defaultReply;
  const { id, ...rest } = role;
  const inline = { ...rest, name: 'Inline reader', systemPrompt: 'ONE_OFF_ROLE_INSTRUCTIONS', tools: [] };
  const temporary = await execute(tool, { action: 'run', profile: inline, task: 'Fresh context fixture' });
  assert.equal(temporary.isError, false, temporary.content);
  assert(getId(temporary));
  assert.deepEqual(names(), []);
  assert.match(JSON.stringify(requests.at(-1).body.messages), /ONE_OFF_ROLE_INSTRUCTIONS/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).body.messages), /APPROVED_LOCAL_SPECIMENS|Saved role instruction/);
  assert.deepEqual(JSON.parse((await execute(tool, { action: 'list' })).content), listed);
  assert.match(await resume(bridge, getId(temporary)), /FIXTURE_DONE/);
  assert.equal(events.filter(e => e.name === 'subagent:started').at(-1).payload.label, 'Inline reader');
  assert.deepEqual(names(), []);
  const before = requests.length;
  for (const extra of [...overrides, { id: role.id }]) {
    assert.equal((await execute(tool, { ...launch, ...extra })).isError, true);
    assert.equal((await execute(tool, { action: 'run', profile: { ...inline, ...extra }, task: launch.task })).isError, true);
  }
  assert.equal(requests.length, before);
  const blocked = await execute(tool, { action: 'run', profile: { ...inline, tools: ['bash'] }, task: 'Invalid tool scope' });
  assert.equal(blocked.isError, true);
  assert.equal((await execute(tool, { action: 'run', profile: { ...inline, tools: ['subagent_custom'] }, task: 'Invalid recursive tool' })).isError, true);
});

test('desktop planner shares the current provider, never sends history or tools, meters calls and stops at its cap',async t=>{
  const {bridge,events}=await fixture(t);
  const lifetime=new AbortController();
  const open=selection=>bridge.plugins.desktopPlanner(selection,lifetime.signal,'Choose one scroll command.');
  assert.throws(()=>open('unknown-model'),/unavailable/);
  const run=open('current');
  const context='{"query":"scoreboard","labels":["Sports"]}';
  const deltas=[];
  reply=()=>({content:'DOWN\n'});
  const before=requests.length;
  for(let i=0;i<3;i++)await run(context,lifetime.signal,text=>deltas.push(text));
  const {body}=requests.at(-1);
  assert.equal(body.model,model);assert.equal(body.max_tokens,384);assert.deepEqual(names(),[]);
  assert.equal(body.messages.length,2);assert.equal(body.messages[1].content,context);
  assert.deepEqual(deltas,Array(3).fill('DOWN\n'));
  await assert.rejects(run(context,lifetime.signal,()=>{}),/budget/);
  const done=events.filter(e=>e.name==='subagent:done');assert.equal(done.length,3);
  for(const {payload} of done){
    assert.deepEqual(payload.usageModel,{provider:'fixture',model});assert.equal(payload.usage.requests,1);
    assert.equal(payload.usage.clientAttempts,1);assert(!payload.error);
  }
  await open('fixture-fast')(context,lifetime.signal,()=>{});
  assert.equal(requests.at(-1).body.model,'fixture-fast');
  assert.deepEqual(events.filter(e=>e.name==='subagent:done').at(-1).payload.usageModel,{provider:'fixture',model:'fixture-fast'});
  const cancelled=open(model),old=open('current');
  bridge.core.bus.emit('config:switch-model',{id:'fixture-fast',provider:'fixture'});
  try { await assert.rejects(old(context,lifetime.signal,()=>{}),/changed/); }
  finally { bridge.core.bus.emit('config:switch-model',{id:model,provider:'fixture'}); }
  lifetime.abort();
  await assert.rejects(cancelled(context,new AbortController().signal,()=>{}));
  assert.equal(requests.length-before,4);
});

test('legacy caps still apply and cannot be raised by a run or checkpoint resume', async t => {
  const legacy = { ...role, maxIterations: 4, budgetTokens: 800 };
  const { tool, bridge, live } = await fixture(t, [legacy]);
  const run = await execute(tool, launch);
  const id = getId(run);
  assert(id, run.content);
  assert.match(JSON.stringify(requests.at(-1).body.messages), /at most 800 completion tokens/);
  const before = requests.length;
  for (const larger of [{ maxIterations: 5 }, { budgetTokens: 900 }]) {
    assert.equal((await execute(tool, { ...launch, ...larger })).isError, true);
    live.profiles = [{ ...legacy, ...larger }];
    assert.match(await resume(bridge, id), /^Error: .*saved role/);
    live.profiles = [legacy];
  }
  assert.equal(requests.length, before);
});

test('checkpoint stays in its originating conversation, role, project, and real directory', async t => {
  const a = await fixture(t), other = await fixture(t);
  const run = await execute(a.tool, launch), id = getId(run);
  assert(id, run.content);
  let n = requests.length;
  assert.match(await resume(other.bridge, id), /^Error:/);
  assert.match(await withPluginIdentity('fixture-other', () => resume(a.bridge, id)), /^Error:/);
  a.live.projectId = 'project-b';
  assert.match(await resume(a.bridge, id), /^Error: .*project/);
  a.live.projectId = null;
  assert.equal((await execute(a.tool, { action: 'list' })).isError, true);
  a.live.projectId = 'project-a';
  a.live.profiles = [{ ...role, description: 'Changed definition' }];
  assert.match(await resume(a.bridge, id), /^Error: .*saved role/);
  a.live.profiles = [];
  assert.match(await resume(a.bridge, id), /^Error: .*saved role/);
  assert.equal(requests.length, n);
  a.live.profiles = [role];
  assert.match(await resume(a.bridge, id), /FIXTURE_DONE/);
  assert.equal(requests.length, ++n);
  fs.renameSync(a.cwd, a.cwd + '-old');
  fs.mkdirSync(a.cwd); // Same path spelling, new real directory identity.
  assert.match(await resume(a.bridge, id), /^Error: .*workspace/);
  assert.equal(requests.length, n);
});

test('file write still needs ordinary approval and project changes while waiting prevent dispatch', async t => {
  const { bridge, tool, live, cwd } = await fixture(t, [{ ...role, tools: ['edit_file'] }]);
  const file = path.join(cwd, 'sample.txt');
  fs.writeFileSync(file, 'old count\n');
  let approve = false, invalidate = false, approvals = 0;
  const off = bridge.onEvent(event => {
    if (event.name !== 'permission:request' || event.payload.kind !== 'file-write') return;
    approvals++;
    assert.equal(event.payload.metadata.filePath, file);
    if (invalidate) live.projectId = 'project-b';
    queueMicrotask(() => bridge.decidePermission(event.payload.requestId, approve ? 'approved' : 'denied'));
  });
  t.after(off);
  reply = body => body.messages.some(m => m.role === 'tool') ? defaultReply() : call('edit_file', { path: 'sample.txt', old_text: 'old count', new_text: 'new count' });
  const denied = await execute(tool, launch);
  assert.equal(denied.isError, false, denied.content);
  assert.match(JSON.stringify(requests.at(-1).body.messages), /Permission denied/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'old count\n');
  approve = true; invalidate = true;
  const stale = await execute(tool, launch);
  assert.equal(stale.isError, true);
  assert.match(stale.content, /project/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'old count\n');
  live.projectId = 'project-a'; invalidate = false;
  assert.equal((await execute(tool, launch)).isError, false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'new count\n');
  assert.equal(approvals, 3);
});

test('project admission is rechecked after waiting and a cancelled queued call settles its own parent card', { timeout: 12000 }, async t => {
  const { bridge, tool, live, events } = await fixture(t);
  let markOccupied, release;
  const occupied = new Promise(resolve => { markOccupied = resolve; });
  const hold = new Promise(resolve => { release = resolve; });
  let running = 0;
  t.after(release);
  reply = async body => {
    if (body.messages.some(m => m.role === 'user' && String(m.content).startsWith('Occupy synthetic slot'))) {
      if (++running === 10) markOccupied();
      await hold;
    }
    return defaultReply();
  };
  await Promise.all(Array.from({ length: 10 }, (_, index) => bridge.core.handlers.call('subagent:run', {
    task: `Occupy synthetic slot ${index}`, tools: [], async: true,
  })));
  await occupied;
  const before = requests.length;
  const request = (id, signal) => bridge.core.handlers.call('tool:execute', { name: 'subagent_custom', tool, id, args: launch, signal });
  const cancelled = new AbortController();
  const waiting = request('queued-cancel', cancelled.signal);
  await new Promise(resolve => setImmediate(resolve));
  cancelled.abort();
  await waiting;
  const settled = events.filter(e => e.name === 'subagent:done' && e.payload.toolCallId === 'queued-cancel');
  assert.equal(settled.length, 1);
  assert.equal(settled[0].payload.cancelled, true);
  assert(!Object.hasOwn(settled[0].payload, 'subagentId'));
  const stale = request('queued-stale-project', new AbortController().signal);
  await new Promise(resolve => setImmediate(resolve));
  live.projectId = 'project-b';
  release();
  const result = await stale;
  assert.equal(result.isError, true);
  assert.match(result.content, /project/);
  assert(!events.some(e => e.name === 'subagent:started' && e.payload.type === 'custom'));
  assert.equal(requests.slice(before).filter(r => r.body.messages.some(m => m.role === 'user' && String(m.content).startsWith(launch.task))).length, 0);
});

test('replaced tool names are not delegated and existing preset remains callable', async t => {
  const { bridge, tool } = await fixture(t);
  let replacement = 0;
  bridge.extCtx.agent.unregisterTool('read_file');
  bridge.extCtx.agent.registerTool({ name: 'read_file', description: 'Fixture replacement', input_schema: { type: 'object' },
    execute: async () => { replacement++; return { content: 'fixture', exitCode: 0, isError: false }; } });
  assert.equal((await execute(tool, launch)).isError, false);
  assert.deepEqual(names(), []);
  assert.equal(replacement, 0);
  const withAdvice = await fixture(t);
  let advised = 0;
  withAdvice.bridge.extCtx.agent.adviseTool('read_file', (next, ...args) => { advised++; return next(...args); });
  assert.equal((await execute(withAdvice.tool, launch)).isError, false);
  assert.deepEqual(names(), []);
  assert.equal(advised, 0);
  const noCatalog = await fixture(t, [], false);
  assert.equal(noCatalog.tool, undefined);
  const ordinary = await noCatalog.bridge.core.handlers.call('subagent:run', { task: 'Ordinary preset fixture', type: 'plan', tools: [] });
  assert.match(ordinary, /FIXTURE_DONE/);
  const tools = noCatalog.bridge.extCtx.agent.getTools().map(t => t.name);
  assert.equal(tools.filter(name => name === 'spawn_agent').length, 1);
  for (const old of ['plan', 'explore', 'review', 'research', 'implement', 'agentswarm', 'subagent_resume']) {
    assert(!tools.includes(old), `Legacy tool still registered: ${old}`);
  }
});

test('model-generated role requires explicit approval, then appears in the real Hub catalog without launching a child', { timeout: 12000 }, async () => {
  const { startHub } = await import('../dist/hub.js');
  process.env.ASHUB_TOKEN = 'fixture-generated-role-token';
  let bridge, saveGenerated;
  const hub = startHub({ host: '127.0.0.1', port: 0, webRoot: path.resolve('web'), makeBridge: opts => {
    saveGenerated = opts.saveGeneratedSubagent;
    return (bridge = new AshBridge({ ...opts, provider: 'fixture', model }));
  } });
  await once(hub.server, 'listening');
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  async function api(url, body, status = 200, method = body ? 'POST' : 'GET') {
    const res = await fetchOriginal(base + url, { method, headers: {
      Authorization: 'Bearer fixture-generated-role-token', 'Content-Type': 'application/json' }, body: body && JSON.stringify(body), signal: AbortSignal.timeout(4000) });
    const text = await res.text(); assert.equal(res.status, status, text); return res.ok ? JSON.parse(text) : text;
  }
  try {
    const { instanceId } = await api('/sessions', { cwd: root });
    await bridge.ready();
    const [{ id: projectId }] = await api('/api/projects', { action: 'create', name: 'Generated roles fixture', cwd: root, add: [instanceId] });
    const catalog = `/api/projects/${projectId}/roles`;
    const { id: _id, ...fields } = role;
    const draft = { ...fields, name: 'AI translation reviewer', systemPrompt: 'Inspect the translation.\nPreserve uncertain readings.' };
    const tool = bridge.extCtx.agent.getTools().find(t => t.name === 'subagent_custom');
    const schema = tool.input_schema.properties.profile;
    assert.deepEqual(Object.keys(schema.properties).sort(), ['description', 'name', 'systemPrompt', 'tools']);
    assert.deepEqual([...schema.required].sort(), ['name', 'systemPrompt', 'tools']);
    const events = [];
    const remove = bridge.onEvent(e => events.push(e));
    const waitApproval = () => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(Error('No role approval request')); }, 2500);
      const off = bridge.onEvent(e => {
        if (e.name !== 'permission:request') return;
        clearTimeout(timer); off(); resolve(e.payload);
      });
    });
    const decide = (p, outcome, status = 200) => api('/api/permission/decide', { sessionId: instanceId, requestId: p.requestId, outcome }, status);
    const save = { action: 'save', profile: draft };
    let awaiting = waitApproval();
    let saving = execute(tool, save);
    let pending = await awaiting;
    assert.equal(pending.explicit, true);
    assert.equal(pending.manualOnly, true);
    assert.equal(pending.scope, 'once');
    assert.deepEqual(pending.items[0].fields.map(field => field.value), [draft.name, 'Generated roles fixture', draft.description, 'read_file', draft.systemPrompt]);
    assert.deepEqual((await api(catalog)).profiles, []);
    assert.equal((await execute(tool, save)).isError, true, 'only one proposal at once');
    await decide(pending, 'denied');
    assert.equal((await saving).isError, true);
    assert.deepEqual((await api(catalog)).profiles, []);

    const abort = new AbortController();
    awaiting = waitApproval(); saving = execute(tool, save, abort.signal);
    pending = await awaiting;
    abort.abort(); assert.equal((await saving).isError, true);
    await decide(pending, 'approved', 409);
    assert.deepEqual((await api(catalog)).profiles, []);

    // Authorization for A must not land in B after moving the source.
    const other = (await api('/api/projects', { action: 'create', name: 'Other fixture', cwd: root })).find(p => p.id !== projectId);
    awaiting = waitApproval(); saving = execute(tool, save);
    pending = await awaiting;
    await api('/api/projects', { action: 'members', id: other.id, add: [instanceId] });
    await decide(pending, 'approved');
    assert.match((await saving).content, /Project or conversation changed/);
    assert.deepEqual((await api(catalog)).profiles, []);
    await api('/api/projects', { action: 'members', id: projectId, add: [instanceId] });
    assert.deepEqual((await api(catalog)).profiles, []);

    assert.deepEqual((await api(`/api/projects/${other.id}/roles`)).profiles, []);

    // Another approved save invalidates the preview instead of merging or retrying it.
    awaiting = waitApproval(); saving = execute(tool, save);
    pending = await awaiting;
    const concurrent = await saveGenerated({ ...draft, name: 'Concurrent fixture' }, async () => true, new AbortController().signal);
    const winner = await api(catalog);
    assert.deepEqual(winner.profiles.map(p => p.id), [concurrent.id]);
    await decide(pending, 'approved');
    const stale = await saving;
    assert.equal(stale.isError, true);
    assert.match(stale.content, /changed/);
    assert.deepEqual(await api(catalog), winner);
    await api(catalog, { projectId, revision: winner.revision, id: concurrent.id }, 200, 'DELETE');

    // Drive the actual model turn and its kernel ToolContext, not just a direct call.
    let called = false;
    reply = () => called ? defaultReply() : (called = true, call('subagent_custom', save));
    awaiting = waitApproval();
    const turn = bridge.submit('Create and save a reusable translation reviewer.');
    pending = await awaiting;
    assert.deepEqual((await api(catalog)).profiles, []);
    await decide(pending, 'approved');
    await turn;
    assert.equal(events.some(e => e.name === 'subagent:started'), false);
    const state = await api(catalog);
    assert.equal(state.projectId, projectId);
    assert.equal(state.profiles.length, 1);
    assert.deepEqual(state.profiles[0], { ...draft, id: state.profiles[0].id });
    assert.equal((await execute(tool, save)).isError, true, 'duplicate names cannot overwrite an existing role');
    for (const extra of [...overrides, { id: state.profiles[0].id }]) {
      assert.equal((await execute(tool, { action: 'save', profile: { ...draft, name: 'Invalid override', ...extra } })).isError, true);
    }
    assert.equal((await execute(tool, { action: 'save', profile: { ...draft, name: 'Bad draft', tools: ['bash'] } })).isError, true);
    await decide(pending, 'approved', 409);
    assert.equal(events.filter(e => e.name === 'permission:request').length, 5);
    assert.deepEqual(await api(catalog), state);
    reply = defaultReply;
    assert.equal((await execute(tool, { action: 'run', role: draft.name, task: 'Check the given text.' })).isError, false);

    const file = 'approved-review.txt';
    const writer = { action: 'save', profile: { ...draft, name: 'Report writer', tools: ['write_file'] }, writePaths: [file] };
    for (const bad of ['../invalid.txt', '*.txt', 'home/settings.json', 'does-not-exist/file.txt']) {
      assert.equal((await execute(tool, { ...writer, writePaths: [bad] })).isError, true, bad);
    }
    assert.equal((await execute(tool, { ...writer, profile: { ...writer.profile, tools: ['read_file'] } })).isError, true);
    awaiting = waitApproval(); saving = execute(tool, writer);
    pending = await awaiting;
    assert.equal(pending.items[0].fields.find(f => f.label.includes('Preapproved')).value, file);
    assert(!fs.existsSync(path.join(root, file)));
    await decide(pending, 'denied');
    assert.equal((await saving).isError, true);
    assert.equal((await api(catalog)).profiles.length, 1);
    awaiting = waitApproval(); saving = execute(tool, writer);
    pending = await awaiting;
    await decide(pending, 'approved');
    assert.equal((await saving).isError, false);
    const granted = await api(catalog);
    const entry = granted.profiles.find(p => p.name === 'Report writer');
    assert.deepEqual(entry, { ...writer.profile, id: entry.id, writePaths: [file], writeRoot: root });
    const run = { action: 'run', role: 'Report writer', task: 'Write the requested fixture output.' };
    const write = (filename, content) => {
      reply = body => body.messages.some(m => m.role === 'tool') ? defaultReply() : call('write_file', { path: filename, content });
      return execute(tool, run, AbortSignal.timeout(3000));
    };
    const approvalCount = events.filter(e => e.name === 'permission:request').length;
    assert.equal((await write(file, 'first')).isError, false);
    assert.equal((await write(file, 'second')).isError, false);
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'second');
    assert.equal(events.filter(e => e.name === 'permission:request').length, approvalCount, 'approved file causes no repeated popup');

    awaiting = waitApproval(); let writing = write('unapproved-review.txt', 'must not persist');
    pending = await awaiting;
    assert.equal(pending.kind, 'file-write');
    assert.equal(pending.manualOnly, true, 'outside the file grant must be explicitly decided');
    bridge.setAutoApprove(true);
    await new Promise(resolve => setImmediate(resolve));
    assert(!events.some(e => e.name === 'permission:resolved' && e.payload.requestId === pending.requestId));
    bridge.setAutoApprove(false);
    await decide(pending, 'denied'); await writing;
    assert(!fs.existsSync(path.join(root, 'unapproved-review.txt')));
    const revoked = await api(catalog, { projectId, revision: granted.revision, id: entry.id }, 200, 'PATCH');
    assert.deepEqual(revoked.profiles.find(p => p.id === entry.id), { ...writer.profile, id: entry.id });
    assert.deepEqual(await api(catalog), revoked);
    awaiting = waitApproval(); writing = write(file, 'must not overwrite');
    pending = await awaiting;
    assert.equal(pending.kind, 'file-write');
    await decide(pending, 'denied'); await writing;
    assert.equal(fs.readFileSync(path.join(root, file), 'utf8'), 'second');
    remove();
  } finally {
    reply = defaultReply;
    await hub.shutdown();
    delete process.env.ASHUB_TOKEN;
  }
});
