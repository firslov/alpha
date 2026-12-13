import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';

const route = '/strict/v1/chat/completions';
const toolName = 'conversation_task';
const forbidden = ['oneOf', 'anyOf', 'allOf', 'enum', 'const', 'not'];
const lookup = tools => tools.find(tool => tool.type === 'function' && tool.function.name === toolName)?.function;
const reply = { content: 'FIXTURE_REPLY' };

// Real AshBridge, tool execution and SDK serialization; the strict provider is
// a local fixture with the observed OpenAI-compatible schema restriction.
test('StepThesis / step-5 projects only the outgoing task schema and retains both secure lookup paths', { timeout: 20_000 }, async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ashub-step-schema-'));
  for (const key of Object.keys(process.env)) {
    if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key) || key === 'OPENAI_BASE_URL') delete process.env[key];
  }
  process.env.AGENT_SH_HOME = process.env.HOME = process.env.USERPROFILE = dir;
  const requests = [];
  let next = () => reply;
  const server = http.createServer(async (req, res) => {
    try {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const data = JSON.parse(raw);
      requests.push({ path: req.url, data });
      const bad = req.url === route && data.model === 'step-5' && data.tools?.find(tool =>
        tool.type !== 'function' || tool.function.parameters?.type !== 'object' ||
        forbidden.some(key => Object.hasOwn(tool.function.parameters, key)));
      if (bad) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { type: 'invalid_request_error', message:
          `Invalid schema for function '${bad.function?.name}': expected an object without a top-level union` } }));
        return;
      }
      const delta = next();
      const base = { id: 'step-schema', object: 'chat.completion.chunk', created: 1, model: data.model };
      const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(chunk(delta, null) + chunk({}, delta.tool_calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
    } catch (error) {
      res.writeHead(500).end(String(error));
    }
  });
  let bridge;
  const originalFetch = globalThis.fetch;
  t.after(async () => {
    bridge?.close();
    server.closeAllConnections();
    if (server.listening) await new Promise(resolve => server.close(resolve));
    globalThis.fetch = originalFetch;
    await fs.rm(dir, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  globalThis.fetch = (input, init) => {
    const url = new URL(input.url ?? input);
    if (url.origin !== origin) throw new Error('Only the local model fixture is allowed');
    return originalFetch(input, init);
  };
  const provider = (endpoint, models = ['step-5']) => ({ apiKey: 'fixture-key', baseURL: origin + endpoint, models, defaultModel: models[0] });
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({
    defaultProvider: 'CompatibleFixture', autoCompact: false, disabledBuiltins: ['rolling-history'],
    providers: { CompatibleFixture: provider('/plain/v1'), StrictUnadapted: provider('/strict/v1'),
      StepThesis: provider('/strict/v1', ['step-5', 'step-other']) },
  }));
  const { AshBridge } = await import('../dist/bridges/ash.js');
  const { CollaborationTasks } = await import('../dist/collaboration.js');
  const { ProjectStore } = await import('../dist/projects.js');
  const { createConversationAccess } = await import('../dist/services/conversation-service.js');
  const tasksDirectory = path.join(dir, 'tasks');
  const tasks = new CollaborationTasks(tasksDirectory);
  const projects = new ProjectStore(path.join(dir, 'projects.json'));
  const ids = ['caller', 'member', 'observer'];
  projects.update({ action: 'create', name: 'Strict schema fixture', cwd: dir, add: ids }, () => true);
  const sessions = new Map(ids.map(id => [id, { id, kind: 'agent', title: id, cwd: dir, bridge: {} }]));
  let dispatches = 0;
  const access = createConversationAccess('caller', { sessions, projects, tasks, tasksDirectory,
    withContextLock: async (_session, fn) => fn(), submitQuery: async (_session, _query, _images, _parent, before, taskId) => {
      dispatches++;
      before();
      tasks.start(taskId);
      return { queued: false };
    } });
  const requestKey = 'step-saved-receipt';
  const receipt = await access.send('member', 'Synthetic task', undefined, requestKey);
  tasks.event('member', 'agent:response-chunk', { blocks: [{ type: 'text', text: 'PREFIX transcript page' }] });
  tasks.finish(receipt.taskId, 'completed');
  const notOwned = tasks.create('member', 'observer', 'Private fixture', 'Private fixture');
  tasks.finish(notOwned.id, 'completed');
  bridge = new AshBridge({ cwd: dir, sessionId: 'caller', provider: 'CompatibleFixture', model: 'step-5', conversationAccess: access });
  await bridge.ready();
  const canonical = structuredClone(bridge.core.handlers.call(`tool:${toolName}:schema`));
  assert.deepEqual(canonical.parameters.oneOf, [{ required: ['id'] }, { required: ['requestKey'] }]);
  const run = async label => {
    assert.equal((await bridge.submit(label)).stopReason, 'end_turn');
    return requests.at(-1);
  };
  const switchTo = (model, provider) => bridge.execCommand('/model', `${model}@${provider}`);
  const plain = await run('Plain provider using the same model name');
  assert.equal(plain.path, '/plain/v1/chat/completions');
  assert.deepEqual(lookup(plain.data.tools), { name: toolName, ...canonical });

  // Same model and same endpoint as StepThesis, but a different provider ID.
  // This is also the negative control: the fixture must really reject oneOf.
  await switchTo('step-5', 'StrictUnadapted');
  const pre = requests.length;
  await assert.rejects(bridge.submit('Unadapted request at strict endpoint'), /400.*Invalid schema for function 'conversation_task'/);
  assert.equal(requests.length, pre + 1, 'do not retry a schema rejection');
  assert.equal(requests.at(-1).path, route);
  assert.deepEqual(requests.at(-1).data.tools, plain.data.tools);

  await switchTo('step-5', 'StepThesis');
  const calls = [
    ['transcript', { id: receipt.taskId, offset: 7, waitMs: 1 }],
    ['receipt', { requestKey }],
    ['missing', { requestKey: 'step-unknown-receipt' }],
    ['both', { id: receipt.taskId, requestKey }], ['neither', {}],
    ['key-offset', { requestKey, offset: 0 }], ['key-wait', { requestKey, waitMs: 0 }],
    ['invalid-key', { requestKey: 'short' }],
    ['invalid-offset', { id: receipt.taskId, offset: -1 }],
    ['invalid-wait', { id: receipt.taskId, waitMs: 30001 }],
    ['unauthorized', { id: notOwned.id }],
  ];
  let suppliedTools = false;
  next = () => {
    if (suppliedTools) return reply;
    suppliedTools = true;
    return { tool_calls: calls.map(([id, args], index) => ({ index, id, type: 'function',
      function: { name: toolName, arguments: JSON.stringify(args) } })) };
  };
  const strictStart = requests.length;
  const strict = await run('Read the synthetic task and its dispatch receipt');
  const transmitted = requests.slice(strictStart);
  assert.equal(transmitted.length, 2, 'one tool round and a normal response, no retries');
  const { oneOf: _union, ...flatParameters } = canonical.parameters;
  for (const { path: requestPath, data } of transmitted) {
    assert.equal(requestPath, route);
    assert.equal(data.model, 'step-5');
    const projected = lookup(data.tools);
    assert.deepEqual(projected.parameters, flatParameters);
    assert.match(projected.description, /exactly one of id or requestKey/i);
    assert.deepEqual(data.tools.map(tool => tool.function?.name), plain.data.tools.map(tool => tool.function?.name));
    assert.deepEqual(data.tools.filter(t => t.function?.name !== toolName), plain.data.tools.filter(t => t.function?.name !== toolName));
  }
  const results = new Map(strict.data.messages.filter(m => m.role === 'tool').map(m => [m.tool_call_id, m.content]));
  const page = JSON.parse(results.get('transcript'));
  assert.equal(page.id, receipt.taskId);
  assert.equal(page.text, 'transcript page');
  assert.deepEqual(JSON.parse(results.get('receipt')), { taskId: receipt.taskId, recipientId: 'member', state: 'completed' });
  assert.deepEqual(JSON.parse(results.get('missing')), { state: 'not_found' });
  for (const id of ['both', 'key-offset', 'key-wait', 'invalid-key']) assert.match(results.get(id), /Specify only the original requestKey/);
  assert.match(results.get('neither'), /Specify a task ID/);
  assert.match(results.get('invalid-offset'), /Invalid result offset/);
  assert.match(results.get('invalid-wait'), /waitMs must be 0/);
  assert.match(results.get('unauthorized'), /Task outside this conversation/);
  assert.equal(dispatches, 1, 'lookups must not dispatch or retry any task');
  assert.equal(tasks.list().length, 2);
  assert.deepEqual(bridge.core.handlers.call(`tool:${toolName}:schema`), canonical);

  next = () => reply;
  await switchTo('step-other', 'StepThesis');
  const anotherModel = await run('Same provider but a different model');
  assert.equal(anotherModel.data.model, 'step-other');
  assert.deepEqual(anotherModel.data.tools, plain.data.tools);
  await switchTo('step-5', 'CompatibleFixture');
  assert.deepEqual((await run('Return to unmodified provider')).data.tools, plain.data.tools);

  await t.test('a child can resume with a cloned host tool without losing compatibility', async () => {
    await switchTo('step-5', 'StepThesis');
    const tool = bridge.extCtx.agent.getTools().find(tool => tool.name === toolName);
    assert(tool);
    const before = requests.length;
    const initial = await bridge.core.handlers.call('subagent:run', { task: 'Initial child task', tools: [tool] });
    const id = /Subagent id: ([\w-]+)/.exec(initial)?.[1];
    assert.match(initial, /FIXTURE_REPLY/);
    assert(id);
    assert.deepEqual(lookup(requests[before].data.tools).parameters, flatParameters);
    const resumed = await bridge.core.handlers.call('subagent:resume', { id, task: 'Continue the same child task' });
    assert.match(resumed, /FIXTURE_REPLY/);
    assert.equal(requests.length, before + 2);
    assert.deepEqual(lookup(requests[before + 1].data.tools).parameters, flatParameters);
    assert.deepEqual(bridge.core.handlers.call(`tool:${toolName}:schema`), canonical);

    // Identical-looking input by a different registration is not a host schema.
    const lookalike = { ...tool, input_schema: structuredClone(tool.input_schema) };
    await assert.rejects(bridge.core.handlers.call('subagent:run', { task: 'Unrecognized tool definition', tools: [lookalike] }),
      /400.*Invalid schema for function 'conversation_task'/);
    assert.equal(requests.length, before + 3, 'do not retry or normalize unrecognized schemas after a 400');
    assert.deepEqual(lookup(requests.at(-1).data.tools).parameters, canonical.parameters);
  });

  await t.test('a queued request uses the actual provider when two aliases share endpoint and credentials', async sub => {
    const { modelAdmission } = await import('../dist/model-admission.js');
    const acquire = modelAdmission.acquire.bind(modelAdmission);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const latch = sub.mock.method(modelAdmission, 'acquire', async (...args) => {
      entered.resolve();
      await release.promise;
      return acquire(...args);
    });
    const before = requests.length;
    // The selected model is still StepThesis / step-5 when the request is built.
    const pending = bridge.submit('Queued synthetic request').then(() => null, error => error);
    try {
      await Promise.race([entered.promise, pending.then(() => assert.fail('request never reached admission'))]);
      assert.equal(requests.length, before);
      await switchTo('step-5', 'StrictUnadapted');
    } finally {
      latch.mock.restore();
      release.resolve();
    }
    assert.match((await pending)?.message ?? '', /400.*Invalid schema for function 'conversation_task'/);
    assert.equal(requests.length, before + 1);
    assert.equal(requests.at(-1).path, route);
    assert.deepEqual(requests.at(-1).data.tools, plain.data.tools);
  });
});
