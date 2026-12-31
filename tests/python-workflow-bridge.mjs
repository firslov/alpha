import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { reviewFailure } from '../dist/workflows/project-review.js';

test('review classifies a socket close wrapped by fetch and the SDK, but not partial or explicitly final errors', () => {
  const socket = Object.assign(new Error('closed'), { code: 'UND_ERR_SOCKET' });
  const error = new Error('connection', { cause: new TypeError('fetch failed', { cause: socket }) });
  assert.equal(reviewFailure(error), 'transport_error');
  assert.equal(reviewFailure(Object.assign(error, { error: { partial: true } })), undefined);
  assert.equal(reviewFailure(Object.assign(error, { error: { retryable: false } })), undefined);
});

test('macOS AshBridge runs an approved project script with a fresh text-only saved role', { skip: process.platform !== 'darwin', timeout: 25000 }, async t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-python-bridge-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), cwd = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(cwd);
  fs.cpSync(new URL('../examples/extensions/project-management/', import.meta.url), path.join(home, 'extensions', 'project-management'), { recursive: true });
  const source = 'def main(input):\n    return {"answer": run("reader", input)["result"]}\n';
  fs.writeFileSync(path.join(cwd, 'check.py'), source);
  process.env.AGENT_SH_HOME = home;
  process.env.HISTFILE = path.join(home, 'shell-history');
  for (const key of Object.keys(process.env)) if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key)) delete process.env[key];
  process.env.SHELL = path.join(home, 'clean-bash');
  fs.writeFileSync(process.env.SHELL, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o755 });

  const output = '计数：三\nLocal fixture only.';
  const requests = [];
  let onLocalRequest, metricReply;
  const batchGate = Promise.withResolvers();
  const seenBatch = new Set();
  const server = http.createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const part of request.setEncoding('utf8')) raw += part;
      const body = JSON.parse(raw);
      requests.push(body);
      onLocalRequest?.();
      const batchPart = /BATCH_PART_[123]/.exec(JSON.stringify(body.messages))?.[0];
      if (batchPart) {
        seenBatch.add(batchPart);
        if (seenBatch.size === 3) batchGate.resolve();
        await batchGate.promise;
        if (batchPart === 'BATCH_PART_2') {
          response.writeHead(401, { 'Content-Type': 'application/json' });
          response.end(JSON.stringify({ error: { message: 'PRIVATE_PROVIDER_ERROR' } }));
          return;
        }
      }
      const text = metricReply ? metricReply(body) : output;
      if (text?.unavailable) {
        response.writeHead(503, { 'Content-Type':'application/json', 'retry-after-ms':'1',
          ...(text.noRetry ? {'x-should-retry':'false'} : {}) });
        response.end(JSON.stringify({error:{message:'PRIVATE_FIXTURE_ERROR'}}));
        return;
      }
      if (text === null) {
        response.writeHead(401, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ error: { message: 'Synthetic first-tier provider failure' } }));
        return;
      }
      const chunk = (delta, finish_reason) => `data: ${JSON.stringify({ id: 'python-fixture', object: 'chat.completion.chunk',
        created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (text?.read || text?.submit) {
        const fn = text.submit ? {name:'submit_result',arguments:text.submit} : {name:'read_file', arguments:JSON.stringify({path:text.read,offset:text.offset,limit:text.limit})};
        const tool_calls=[{index:0,id:'read1',type:'function',function:fn}];
        if(text.duplicate)tool_calls.push({index:1,id:'other',type:'function',function:{name:'submit_result',arguments:text.duplicate}});
        response.end(chunk({tool_calls},null)+chunk({},'tool_calls')+'data: [DONE]\n\n');
      } else response.end(chunk({ content: text }, null) + chunk({}, 'stop') + 'data: [DONE]\n\n');
    } catch { response.writeHead(400).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    assert.equal(new URL(typeof input === 'string' || input instanceof URL ? input : input.url).origin, origin);
    return fetchOriginal(input, init);
  };
  t.after(() => { globalThis.fetch = fetchOriginal; });
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', startupBanner: false,
    providers: { fixture: { apiKey: 'fixture-secret', baseURL: `${origin}/v1`, defaultModel: 'fixture-main', models: ['fixture-main', 'fixture-reader', 'fixture-escalation'] } } }));

  const { AshBridge } = await import('../dist/bridges/ash.js');
  const role = { id: '00000000-0000-4000-8000-000000000001', name: '计数审阅员', systemPrompt: 'PRIVATE_SAVED_PROFILE',
    tools: ['read_file', 'edit_file'], budgetTokens: 1000, maxIterations: 4 };
  const live = { projectId: 'fixture-project', profiles: [role] };
  const sessionId = 'fixture-session';
  const member = 'fixture-member';
  let localScopeCheck, resuming=false;
  const bridge = new AshBridge({ cwd, sessionId, provider: 'fixture', model: 'fixture-main',
    selfDebug:{available:()=>false,resuming:()=>resuming,prepare:()=>assert.fail('unexpected restart')},
    customSubagents: () => live, customSubagentWriteAllowed: () => assert.fail('saved grant consulted'),
    conversationAccess: { waitTasks: async () => assert.fail('no peer task should run'), deliver: async () => assert.fail('no peer delivery'),
      dispatchReceipt: async () => assert.fail('local iteration must not query peer receipts') },
    hostAccess: { catalog: async () => ({ currentId: sessionId, currentProjectId: live.projectId,
      conversations: [{ id: member, projectId: live.projectId, cwd }],
      projects: [{ id: live.projectId, cwd, sessionIds: [sessionId, member] }] }),
      workflowScope: async signal => {
        await localScopeCheck?.(signal);
        return { currentId: sessionId, currentProjectId: live.projectId,
          projects: [{ id: live.projectId, cwd, sessionIds: [sessionId, member] }] };
      } } });
  t.after(() => bridge.close());
  await bridge.ready();
  const tools = bridge.extCtx.agent.getTools();
  const tool = tools.find(tool => tool.name === 'workflow_python');
  assert(tool);
  assert(tools.some(tool => tool.name === 'workflow_debug'));
  const approvals = [], starts = [];
  let decision = 'denied', mutate = false;
  t.after(bridge.onEvent(event => {
    if (event.name === 'subagent:started') starts.push(event.payload);
    if (event.name !== 'permission:request' || !event.payload.explicit) return;
    approvals.push(event.payload);
    queueMicrotask(() => {
      if (mutate) live.profiles = [{ ...role, systemPrompt: 'REPLACEMENT_PROFILE' }];
      bridge.decidePermission(event.payload.requestId, decision);
    });
  }));
  const args = { script: 'check.py', input: 'Count the synthetic fixture', roles: [{ role: role.name, alias: 'reader', model: 'fixture-reader' }] };
  const execute = () => tool.execute(args, undefined, { signal: new AbortController().signal });
  const denied = await execute();
  assert.deepEqual(JSON.parse(denied.content), { state: 'denied' });
  assert.equal(requests.length, 0);
  decision = 'approved';
  mutate = true;
  const stale = await execute();
  assert.match(JSON.parse(stale.content).error, /saved role or effective model changed/);
  assert.equal(requests.length, 0);
  mutate = false;
  live.profiles = [role];
  const result = await execute();
  assert.equal(result.isError, false, result.content);
  const { usage, ...receipt } = JSON.parse(result.content);
  assert.deepEqual(receipt, { state: 'completed', result: { answer: output } });
  assert.equal(usage.requests, 1);
  assert.equal(usage.estimatedRequests, 1);
  assert(usage.input > 0);
  assert.equal(approvals.length, 3);
  const preview = JSON.stringify(approvals.at(-1));
  assert.match(preview, /reader.*计数审阅员.*fixture-reader/);
  assert.match(preview, /child models receive task text supplied by the script/);
  assert.doesNotMatch(preview, /fingerprint|PRIVATE_SAVED_PROFILE|fixture-secret|127\.0\.0\.1/);
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.equal(request.model, 'fixture-reader');
  assert.deepEqual(request.tools ?? [], []);
  assert.match(JSON.stringify(request.messages), /PRIVATE_SAVED_PROFILE/);
  assert.match(JSON.stringify(request.messages), /Count the synthetic fixture/);
  assert.equal(starts.length, 1);
  assert.match(await bridge.core.handlers.call('subagent:resume', { id: starts[0].subagentId, task: 'Continue' }), /no completed subagent/);

  fs.writeFileSync(path.join(cwd, 'check.py'), `def main(input):
    results = run_many([('reader', 'BATCH_PART_' + str(i)) for i in range(1, 4)])
    if results[1]['status'] == 'failed':
        results.append(run('reader', 'Summarise the remaining results'))
    return results
`);
  const parallel = await tool.execute(args, undefined, { signal: AbortSignal.timeout(7000) });
  assert.equal(parallel.isError, false, parallel.content);
  const batch = JSON.parse(parallel.content);
  assert.deepEqual(batch.result, [
    { status: 'completed', result: output }, { status: 'failed', error: 'child_failed' },
    { status: 'completed', result: output }, { status: 'completed', result: output },
  ]);
  assert.equal(batch.usage.requests, 4);
  assert.equal(seenBatch.size, 3);
  assert.equal(requests.length, 5);
  assert.equal(approvals.length, 4);
  assert.match(JSON.stringify(approvals.at(-1)), /3 in parallel per batch/);
  assert.doesNotMatch(parallel.content, /PRIVATE_PROVIDER_ERROR/);
  for (const request of requests.slice(1)) {
    assert.equal(request.model, 'fixture-reader');
    assert.deepEqual(request.tools ?? [], []);
  }
  for (const start of starts.slice(1)) {
    assert.match(await bridge.core.handlers.call('subagent:resume', { id: start.subagentId, task: 'Continue' }), /no completed subagent/);
  }

  fs.writeFileSync(path.join(cwd, 'check.py'), source);
  const invoke = async (name, args, signal = AbortSignal.timeout(7000)) => {
    // Independent scenarios leave unconfirmed and unreviewed attempts. Give
    // each its own project; retries and status reads stay on the original one.
    if (name === 'plan') live.projectId = `fixture-${args.work}`;
    const tool = tools.find(tool => tool.name === `project_work_${name}`);
    assert(tool, name);
    const result = await tool.execute(args, undefined, { signal });
    return { ...result, data: result.isError ? null : JSON.parse(result.content) };
  };
  await assert.rejects(bridge.core.handlers.call('ashub:work:run-local', { project: live.projectId,
    executor: { kind: 'subagent', task: 'unexpected' }, signal: AbortSignal.timeout(1000) }), /unavailable/);
  const work = 'mixed-plan';
  const steps = [
    { id: 'draft', executor: { kind: 'subagent', task: 'Summarise the synthetic paragraph' }, output: 'summary', criteria: ['includes count'] },
    { id: 'check', executor: { kind: 'python', ...args }, output: 'check', criteria: 'correct count', dependsOn: ['draft'] },
    { id: 'review', member, output: 'final review', criteria: 'check evidence', dependsOn: ['check'] },
  ];
  const planned = await invoke('plan', { work, goal: 'mixed fixture', steps });
  assert.equal(planned.isError, false, planned.content);
  assert.match((await invoke('run_local', { work, step: 'check' })).content, /前置步骤尚未验收/);
  assert.equal(requests.length, 5);
  const draft = await invoke('run_local', { work, step: 'draft' });
  assert.equal(draft.data?.state, 'completed', draft.content);
  const status = (await invoke('status', { work, step: 'draft' })).data;
  assert.equal(status.step.state, 'awaiting_review');
  assert.equal(status.history[0].localReceipt.result, output);
  assert.match((await invoke('run_local', { work, step: 'check' })).content, /前置步骤尚未验收/);
  const review = (step, attempt, checks) => invoke('review', { work, step, attempt, decision: 'accepted', reason: 'Verified fixture', ...(checks ? {checks} : {}) });
  assert.match((await review('draft', draft.data.attempt)).content, /逐项满足/);
  assert.equal((await review('draft', draft.data.attempt, [{ criterion: 1, outcome: 'met', evidence: 'Count is present' }])).isError, false);
  decision = 'denied';
  const declined = await invoke('run_local', { work, step: 'check' });
  assert.equal(declined.isError, true);
  const previousAttempt = JSON.parse(declined.content).attempt;
  const failed = (await invoke('status', { work, step: 'check' })).data;
  assert.equal(failed.step.state, 'local_not_started');
  assert.deepEqual(failed.history[0].localReceipt, {state:'not_started', reason:'denied'});
  assert.equal(requests.length, 6);
  assert.equal((await invoke('status', { work, step: 'draft' })).data.step.state, 'accepted');
  decision = 'approved';
  const checked = await invoke('run_local', { work, step: 'check', previousAttempt });
  assert.equal(checked.data?.state, 'completed', checked.content);
  assert.deepEqual((await invoke('status', { work, step: 'check' })).data.history.at(-1).localReceipt.result, { answer: output });
  assert.equal((await invoke('run_local', { work, step: 'check', previousAttempt })).data.attempt, checked.data.attempt);
  assert.equal((await invoke('status', { work, step: 'review' })).data.step.state, 'waiting');
  assert.equal((await review('check', checked.data.attempt)).isError, false);
  assert.equal((await invoke('status', { work, step: 'review' })).data.step.state, 'ready');
  assert.equal((await invoke('run_local', { work, step: 'check' })).data.attempt, checked.data.attempt);
  assert.equal(requests.length, 7);
  assert.equal(approvals.length, 7);
  for (const r of requests.slice(5)) assert.deepEqual(r.tools ?? [], []);

  const {modelAdmission} = await import('../dist/model-admission.js');
  const originalAcquire = modelAdmission.acquire;
  const waiting = Promise.withResolvers(), abort = new AbortController();
  const queued = 'queued-local';
  assert.equal((await invoke('plan', {work:queued,goal:'Test cancellation before dispatch',steps:[steps[0]]})).isError,false);
  modelAdmission.acquire = (key, owner, lane, signal) => {
    assert.equal(lane,'child');
    waiting.resolve();
    return new Promise((_resolve,reject)=>signal.addEventListener('abort',()=>reject(signal.reason),{once:true}));
  };
  try {
    const pending = invoke('run_local',{work:queued,step:'draft'},abort.signal);
    await Promise.race([waiting.promise, pending.then(()=>assert.fail('no admission request'))]);
    abort.abort();
    const cancelled = await pending;
    assert.equal(cancelled.isError,true);
    assert.deepEqual((await invoke('status',{work:queued,step:'draft'})).data.history[0].localReceipt,
      {state:'not_started',reason:'cancelled'});
    assert.equal(requests.length,7);
  } finally { modelAdmission.acquire = originalAcquire; }

  // Observe the actual host boundary. Persistence of cancelled receipts needs
  // the consumer's separate live-scope check, not the cancelled run signal.
  const receipts = [];
  t.after(bridge.core.handlers.advise('ashub:work:run-local', async (next, ...params) => {
    const receipt = await next(...params);
    receipts.push(receipt);
    return receipt;
  }));
  const planLocal = async work => {
    const planned = await invoke('plan', { work, goal: 'Check host receipt', steps: [steps[0]] });
    assert.equal(planned.isError, false, planned.content);
  };
  const assertEarly = async (work, reason) => {
    const expected = { state: 'not_started', reason };
    assert.deepEqual(receipts.at(-1), expected);
    assert.deepEqual((await invoke('status', { work, step: 'draft' })).data.history[0].localReceipt, expected);
    assert.equal(requests.length, 7);
  };

  await planLocal('catalog-preflight');
  localScopeCheck = () => { throw Error('Fixture catalog failure'); };
  await invoke('run_local', { work: 'catalog-preflight', step: 'draft' });
  await assertEarly('catalog-preflight', 'preflight');

  await planLocal('catalog-cancel');
  const catalogAbort = new AbortController();
  localScopeCheck = signal => { catalogAbort.abort(); signal.throwIfAborted(); };
  await invoke('run_local', { work: 'catalog-cancel', step: 'draft' }, catalogAbort.signal);
  await assertEarly('catalog-cancel', 'cancelled');
  localScopeCheck = undefined;
  assert.equal(approvals.length, 8); // Neither initial catalog failure reached approval.

  await planLocal('slot-refusal');
  const { Semaphore } = await import('../dist/native-subagents/semaphore.js');
  const originalSlotAcquire = Semaphore.prototype.acquire;
  Semaphore.prototype.acquire = async () => { throw Error('native admission unavailable'); };
  try {
    await invoke('run_local', { work: 'slot-refusal', step: 'draft' });
    await assertEarly('slot-refusal', 'preflight');
  } finally { Semaphore.prototype.acquire = originalSlotAcquire; }

  await planLocal('dispatched-cancel');
  const dispatchedAbort = new AbortController();
  onLocalRequest = () => dispatchedAbort.abort();
  await invoke('run_local', { work: 'dispatched-cancel', step: 'draft' }, dispatchedAbort.signal);
  onLocalRequest = undefined;
  assert.equal(requests.length, 8);
  const { usage: cancelledUsage, ...cancelledReceipt } = receipts.at(-1);
  assert.deepEqual(cancelledReceipt, { state: 'cancelled' });
  assert.equal(cancelledUsage.requests, 1);

  await planLocal('dispatched-stale-scope');
  const receiptCount = receipts.length;
  onLocalRequest = () => {
    // Even a transient, non-abort scope failure must not become a confirmed
    // terminal receipt after another, successful catalog lookup.
    localScopeCheck = () => {
      localScopeCheck = undefined;
      throw Error('Fixture scope changed after dispatch');
    };
  };
  await invoke('run_local', { work: 'dispatched-stale-scope', step: 'draft' });
  onLocalRequest = undefined;
  assert.equal(requests.length, 9);
  assert.equal(receipts.length, receiptCount);
  assert.equal((await invoke('status', { work: 'dispatched-stale-scope', step: 'draft' })).data.step.state, 'local_unconfirmed');
  localScopeCheck = undefined;

  await t.test('bundled metric workflow uses only explicitly approved models and verified citations', async () => {
    // No saved role or project script is needed for the new mode.
    live.profiles = [];
    const cite = { value: '12.50', unit: 'kg', quote: '合计：12.50 kg' };
    const input = { preset: 'metric-citations-v1', models: { first: 'fixture-reader', escalation: 'fixture-escalation' },
      instructions: 'SYNTHETIC_METRIC_GUIDANCE', items: [{ id: 'total', metric: '合计', source: `仅用于测试\n${cite.quote}` }] };
    const run = async (proposal = input, signal = AbortSignal.timeout(7000)) => {
      const at = requests.length;
      const result = JSON.parse((await tool.execute(proposal, undefined, { signal })).content);
      const made = requests.slice(at);
      for (const request of made) {
        assert.deepEqual(request.tools ?? [], []);
        assert.doesNotMatch(JSON.stringify(request.messages), /PRIVATE_SAVED_PROFILE/);
      }
      return { result, models: made.map(r => r.model), requests: made };
    };
    const before = approvals.length;
    const startsBefore = starts.length;
    const mixed = await run({ ...input, ...args });
    assert.equal(mixed.result.state, 'failed');
    assert.deepEqual(mixed.models, []);
    const unknown = await run({ ...input, models: { first: 'fixture-reader', escalation: 'not-listed' } });
    assert.equal(unknown.result.state, 'failed');
    assert.deepEqual(unknown.models, []);
    assert.equal(approvals.length, before);
    decision = 'denied';
    const denied = await run();
    assert.equal(denied.result.state, 'denied');
    assert.deepEqual(denied.models, []);
    decision = 'approved';

    metricReply = () => JSON.stringify(cite);
    const first = await run();
    assert.equal(first.result.state, 'completed', JSON.stringify(first.result));
    assert.equal(first.result.result.outcome, 'verified');
    assert.deepEqual(first.result.result.items[0].answer, cite);
    assert.equal(first.result.result.items[0].attempts, 1);
    assert.deepEqual(first.models, ['fixture-reader']);
    assert.equal(first.result.usage.requests, 1);
    assert.match(JSON.stringify(first.requests[0].messages), /SYNTHETIC_METRIC_GUIDANCE/);
    assert.match(JSON.stringify(approvals.at(-1)), /metric-citations-v1/);
    assert.match(JSON.stringify(approvals.at(-1)), /fixture-escalation/);
    assert.match(JSON.stringify(approvals.at(-1)), /SYNTHETIC_METRIC_GUIDANCE/);

    metricReply = request => JSON.stringify(request.model === 'fixture-reader' ? { ...cite, unit: 'g' } : cite);
    const escalated = await run();
    assert.equal(escalated.result.result.outcome, 'verified');
    assert.equal(escalated.result.result.items[0].attempts, 2);
    assert.deepEqual(escalated.models, ['fixture-reader', 'fixture-escalation']);
    assert.equal(escalated.result.usage.requests, 2);
    assert.equal(approvals.length, before + 3); // one prompt per run, not per tier

    let lastTier = 0;
    metricReply = request => {
      if (request.model === 'fixture-reader') return JSON.stringify({ ...cite, unit: 'g' });
      return ++lastTier === 4 ? null : JSON.stringify(cite);
    };
    const atLimit = await run({ ...input, items: Array.from({ length: 4 }, (_, i) => ({ ...input.items[0], id: `item-${i}` })) });
    assert.equal(atLimit.result.state, 'completed', JSON.stringify(atLimit.result));
    assert.equal(atLimit.result.result.outcome, 'partial');
    assert.deepEqual(atLimit.result.result.items.map(item => [item.status, item.attempts]),
      [['verified', 2], ['verified', 2], ['verified', 2], ['child_failed', 2]]);
    assert.deepEqual(atLimit.models, Array.from({ length: 4 }, () => ['fixture-reader', 'fixture-escalation']).flat());
    assert.equal(atLimit.result.usage.requests, 8);
    assert.match(JSON.stringify(approvals.at(-1)), /8 model requests/);

    const missing = await run({ ...input, items: [{ id: 'missing', metric: '缺失项', source: cite.quote }] });
    assert.equal(missing.result.result.outcome, 'unverified');
    assert.equal(missing.result.result.items[0].attempts, 0);
    assert.deepEqual(missing.models, []);

    // A requested metric without an excerpt is still present in the result.
    metricReply = () => JSON.stringify(cite);
    const partial = await run({ ...input, items: [...input.items, { id: 'net', metric: '净重', source: '' }] });
    assert.equal(partial.result.result.outcome, 'partial');
    assert.deepEqual(partial.result.result.items, [
      { id: 'total', status: 'verified', attempts: 1, answer: cite },
      { id: 'net', status: 'missing_evidence', attempts: 0 },
    ]);
    assert.deepEqual(partial.models, ['fixture-reader']);
    assert.equal(partial.result.usage.requests, 1);
    assert.doesNotMatch(JSON.stringify(partial.requests[0].messages), /净重/);

    metricReply = () => null;
    const unavailable = await run();
    assert.notEqual(unavailable.result.result?.outcome, 'verified');
    assert.deepEqual(unavailable.models, ['fixture-reader']);
    assert.doesNotMatch(JSON.stringify(unavailable.result), /Synthetic first-tier provider failure/);

    metricReply = () => JSON.stringify({ ...cite, value: '13' });
    onLocalRequest = () => { localScopeCheck = () => { throw Error('Fixture project scope changed'); }; };
    try {
      const stale = await run();
      assert.equal(stale.result.state, 'failed');
      assert.equal(stale.result.execution, 'unknown');
      assert.deepEqual(stale.models, ['fixture-reader']);
    } finally { onLocalRequest = undefined; localScopeCheck = undefined; }

    const cancel = new AbortController();
    onLocalRequest = () => cancel.abort();
    try {
      const stopped = await run(input, cancel.signal);
      assert.equal(stopped.result.state, 'cancelled');
      assert.deepEqual(stopped.models, ['fixture-reader']);
      assert.equal(stopped.result.execution, 'unknown');
    } finally { onLocalRequest = undefined; }
    assert.deepEqual(live.profiles, []);
    for (const start of starts.slice(startsBefore)) {
      assert.match(await bridge.core.handlers.call('subagent:resume', { id: start.subagentId, task: 'Continue' }), /no completed subagent/);
    }
  });

  await t.test('pinned project computation and scoped judgment use zero then one loopback model call; completion does not accept either step', async () => {
    metricReply = undefined;
    const at = requests.length, work = 'pinned-handoff', goal = 'Synthetic: do not interpret a corrected field as a proven gain.';
    const fileText = JSON.stringify({ names:['MA20','MA60'], sample:[2,3,4], notes:'RAW_FIXTURE_ONLY'.repeat(230) });
    const pin = { path:'evidence.json', sha256:createHash('sha256').update(fileText).digest('hex') };
    fs.writeFileSync(path.join(cwd,pin.path),fileText);
    fs.writeFileSync(path.join(cwd,'count.py'), 'import json\ndef main(i,p):\n    v=json.loads(p)\n    return {"schemaMatch":v["names"][1]=="MA60", "sum":sum(v["sample"])}\n');
    bridge.core.handlers.call('conversation:replace-messages', [{role:'user',content:'UNRELATED_PARENT_HISTORY'.repeat(1200)}]);
    const criteria = 'Distinguish field match from strategy performance';
    const plan = await invoke('plan',{work,goal,steps:[
      { id:'sum', output:'Bounded aggregate', executor:{kind:'python',script:'count.py',roles:[],packet:pin}, criteria:'Independent reference sum is 9' },
      { id:'opinion', output:'Interpretation only', executor:{kind:'subagent',context:'step',task:'Use only the explicitly supplied synthetic MA60 mapping. Missing evidence is unknown.'}, criteria, dependsOn:['sum'] },
    ]});
    assert.equal(plan.isError,false,plan.content);
    const r = await invoke('run_local',{work,step:'sum'});
    assert.equal(r.data?.state,'completed',r.content);
    assert.deepEqual(r.data.evidence,{result:{schemaMatch:true,sum:9},modelCalls:0,packet:{...pin,bytes:Buffer.byteLength(fileText)}});
    const details = (await invoke('status',{work,step:'sum'})).data;
    assert.equal(details.step.state,'awaiting_review');
    assert.deepEqual(details.history[0].localReceipt,{state:'completed',result:{schemaMatch:true,sum:9},modelCalls:0,packet:{...pin,bytes:Buffer.byteLength(fileText)}});
    assert.equal((await invoke('run_local',{work,step:'opinion'})).isError,true);
    assert.equal(requests.length,at);
    assert.equal((await invoke('review',{work,step:'sum',attempt:r.data.attempt,decision:'accepted',reason:'Checked 2+3+4 and the pinned field name'})).isError,false);
    const reviewed = await invoke('run_local',{work,step:'opinion'});
    assert.equal(reviewed.data?.state,'completed',reviewed.content);
    assert.equal(requests.length,at+1);
    const messages = requests[at].messages;
    assert.ok(JSON.stringify(messages).includes(goal) && JSON.stringify(messages).includes(criteria));
    assert.doesNotMatch(JSON.stringify(messages),/UNRELATED_PARENT_HISTORY|RAW_FIXTURE_ONLY|Bounded aggregate|PRIVATE_SAVED_PROFILE/);
    assert.deepEqual(requests[at].tools ?? [],[]);
    assert.equal((await invoke('status',{work,step:'opinion'})).data.step.state,'awaiting_review');
    assert.ok(JSON.stringify(bridge.core.handlers.call('conversation:get-messages')).includes('UNRELATED_PARENT_HISTORY'));
  });

  // Compare one batched legacy delegation (not a call per field) with one fixed
  // workflow. A deterministic loopback respondent is an ideal first-pass baseline,
  // not evidence of live model quality, pricing or provider latency.
  await t.test('same arithmetic, evidence and independent review with a model-assisted vs pure local step', async sub => {
    const data = { names:['MA20','MA60'], selected:1, outcomes:[5,null,-1], denominator:'non_missing' };
    const file = JSON.stringify(data), pin = {path:'sample.json',sha256:createHash('sha256').update(file).digest('hex')};
    fs.writeFileSync(path.join(cwd,pin.path),file);
    fs.writeFileSync(path.join(cwd,'recompute.py'),'import json\ndef main(i,p):\n    d=json.loads(p); values=[n for n in d["outcomes"] if n is not None]\n    return {"field":d["names"][d["selected"]], "count":len(values), "sum":sum(values), "basis":d["denominator"]}\n');
    const criteria='Recompute selected field, eligible count, sum and basis.';
    const gold={field:'MA60',count:2,sum:4,basis:'non_missing'};
    for (const route of ['model-assisted','pinned']) {
      const work=`compare-${route}`, at=requests.length, start=performance.now();
      const executor=route==='pinned'?{kind:'python',script:'recompute.py',packet:pin,roles:[]}:
        {kind:'subagent',task:criteria+'\nRAW_FIXTURE='+file+'\nEND_FIXTURE'};
      metricReply=body=>{ const text=body.messages.flatMap(m=>typeof m.content==='string'?[m.content]:(m.content ?? []).map(p=>p.text ?? '')).join('\n');
        const d=JSON.parse(/RAW_FIXTURE=([^\n]+)\nEND_FIXTURE/u.exec(text)[1]), observed=d.outcomes.filter(n=>n!==null);
        return JSON.stringify({field:d.names[d.selected],count:observed.length,sum:observed.reduce((a,b)=>a+b,0),basis:d.denominator}); };
      const p=await invoke('plan',{work,goal:'Synthetic recalculation',steps:[{id:'compute',output:'Four facts',criteria,executor}]});
      assert.equal(p.isError,false,p.content);
      const r=await invoke('run_local',{work,step:'compute'}); assert.equal(r.data?.state,'completed',r.content);
      const proof=r.data.evidence ?? (await invoke('status',{work,step:'compute'})).data.history.at(-1).localReceipt;
      assert.deepEqual(typeof proof.result==='string'?JSON.parse(proof.result):proof.result,gold);
      const review=await invoke('review',{work,step:'compute',attempt:r.data.attempt,decision:'accepted',reason:'Verified MA60, 2 nonmissing values, 5+(-1)=4 and basis against independent key'});
      assert.equal(review.data?.decision,'accepted',review.content);
      const calls=requests.length-at; assert.equal(calls,route==='pinned'?0:1);
      sub.diagnostic(JSON.stringify({fixtureOnly:true,route,acceptedSteps:1,modelHttpRequests:calls,revisions:0,planThroughReviewMs:+(performance.now()-start).toFixed(1)}));
    }
    metricReply=undefined;
  });
  await t.test('local reviewers share one approval, return ordered receipts and do not grant writes', async t => {
    const step='review', plan=(work,options)=>invoke('plan',{work,goal:'Read-only verification',steps:[{id:step,
      executor:{kind:'subagent',task:'Check synthetic project',agent:'reviewer',model:'fixture-reader',parallel:2,...options},output:'observations',criteria:'checked'}]});
    const before=requests.length, prior=approvals.length;
    for(const [work,options] of [['bad-model',{model:'unknown'}],['bad-fast',{fast:true}],['bad-level',{thinking:'unknown'}]]){
      assert.equal((await plan(work,options)).isError,false);
      const refused=JSON.parse((await invoke('run_local',{work,step})).content);
      assert.equal(refused.state,'not_started');
      assert.equal(refused.reason,({'bad-model':'model_unavailable','bad-fast':'fast_unavailable','bad-level':'thinking_unavailable'})[work]);
      assert.equal(refused.attempt,undefined);assert.equal((await invoke('status',{work,step})).data.totalAttempts,0);
    }
    assert.equal(requests.length,before);assert.equal(approvals.length,prior);
    const work='parallel-review';assert.equal((await plan(work,{})).isError,false);
    const run=await invoke('run_local',{work,step});assert.equal(run.data?.state,'completed',run.content);
    assert.equal(approvals.length,prior+1);assert.equal(requests.length,before+2);
    for(const body of requests.slice(before)){
      assert.equal(body.model,'fixture-reader');const names=body.tools.map(t=>t.function.name);
      assert(names.includes('read_file')&&names.every(n=>['read_file','grep','glob','ls'].includes(n)));
    }
    const receipt=(await invoke('status',{work,step})).data.history[0].localReceipt;
    assert.deepEqual(receipt.result,[output,output]);assert.equal(receipt.usage.requests,2);
    fs.writeFileSync(path.join(cwd,'audit.txt'),'PREVIEW_ONLY\n'.repeat(560)+'SYNTHETIC_READ_EVIDENCE\nAFTER_RANGE');
    metricReply=body=>body.messages.some(m=>m.role==='tool')?output:{read:'audit.txt',offset:561,limit:1};
    const readWork='verify-read';assert.equal((await plan(readWork,{parallel:1})).isError,false);
    const read=await invoke('run_local',{work:readWork,step});assert.equal(read.data?.state,'completed',read.content);
    const window=JSON.stringify(requests.at(-1).messages.find(m=>m.role==='tool'));
    assert.match(window,/SYNTHETIC_READ_EVIDENCE/);assert.doesNotMatch(window,/PREVIEW_ONLY|AFTER_RANGE/);
    fs.writeFileSync(path.join(root,'outside.txt'),'OUTSIDE_FIXTURE');
    metricReply=body=>body.messages.some(m=>m.role==='tool')?output:{read:'../outside.txt'};
    const deniedWork='verify-boundary';assert.equal((await plan(deniedWork,{parallel:1})).isError,false);
    const denied=await invoke('run_local',{work:deniedWork,step});assert.equal(denied.data?.state,'completed',denied.content);
    const blocked=JSON.stringify(requests.at(-1).messages.find(m=>m.role==='tool'));
    assert.match(blocked,/no longer available/);assert.doesNotMatch(blocked,/OUTSIDE_FIXTURE/);
    metricReply=body=>JSON.stringify(body.messages).includes('reviewer 2/2') ? null : output;
    const broken='verify-one-failure';assert.equal((await plan(broken,{})).isError,false);
    const failed=await invoke('run_local',{work:broken,step});
    assert.equal(failed.isError,true);
    const diagnostic={code:'subagent_failed',failed:[2],causes:['execution_error']};
    assert.doesNotMatch(failed.content,/Synthetic first-tier/);
    assert.deepEqual(JSON.parse(failed.content).diagnostic,diagnostic);
    const incomplete=(await invoke('status',{work:broken,step})).data.history[0].localReceipt;
    assert.deepEqual(incomplete.diagnostic,diagnostic);assert.equal(incomplete.result,undefined);
    assert.deepEqual(incomplete.partial,[output,null]);
    const attempt=JSON.parse(failed.content).attempt;
    const supplement={attempt,resolution:'Second provider available; original checkout unchanged'};
    const beforeRepair=requests.length, approvalsBefore=approvals.length;
    assert((await invoke('run_local',{work:broken,step,supplement})).isError);
    assert(!(await invoke('review',{work:broken,step,attempt,decision:'revise',reason:'missing partition 2'})).isError);
    metricReply=()=> 'second report';
    const repair=await invoke('run_local',{work:broken,step,supplement});
    assert.equal(repair.data?.state,'completed',repair.content);
    assert.equal(approvals.length,approvalsBefore+1);assert.equal(requests.length,beforeRepair+1);
    assert.match(JSON.stringify(requests.at(-1).messages),/reviewer 2\/2/);
    const repaired=(await invoke('status',{work:broken,step})).data.history;
    assert.deepEqual(repaired[1].localReceipt.result,[output,'second report']);
    assert.deepEqual(repaired[0].localReceipt,incomplete);
    assert((await invoke('run_local',{work:broken,step,supplement})).isError);
    assert.equal(requests.length,beforeRepair+1);
    // Completed but unverified reports use the same original reviewer numbers.
    const args={work:'review-gaps',step,round:1};
    const slot=body=>Number(/reviewer (\d)\/4/.exec(JSON.stringify(body.messages))?.[1]);
    const report=(id,gap=false)=>JSON.stringify({checks:[{criterion:1,observation:`slot ${id}`,
      outcome:gap?'unverified':'met',evidence:gap?'':'audit.txt:561'}],roundResult:{outcome:gap?'stalled':'met'}});
    const audit=await invoke('plan',{work:args.work,goal:'Verify fixture',iteration:{reviewStep:step,maxRounds:2,confirmations:2},
      steps:[{id:step,executor:{kind:'subagent',task:'Check the assigned slot',agent:'reviewer',model:'fixture-reader',parallel:4},
        output:'four checks',criteria:[{initialState:'fixture',action:'inspect',expected:'read'}]}]});
    assert.equal(audit.isError,false,audit.content);
    metricReply=body=>({submit:report(slot(body),[1,3].includes(slot(body)))});
    const first=await invoke('run_local',args);
    assert.equal(first.data?.state,'completed',first.content);
    const original=first.data.attempt;
    assert.equal((await invoke('review',{...args,attempt:original,decision:'revise',reason:'Missing lines'})).isError,false);
    const start=requests.length, cards=approvals.length;
    const input=[{role:'user',content:'[alpha self-debug / 自动接续]'}];
    const projection=()=>bridge.core.handlers.call('conversation:request-history',input,tools).at(-1).content;
    const resumeHint=/verified desktop restart/i;
    assert.doesNotMatch(projection(),resumeHint);
    resuming=true;
    assert.match(projection(),resumeHint);
    assert.doesNotMatch(input[0].content,resumeHint);
    bridge.setAutoApprove(true,'all');
    metricReply=body=>({submit:report(slot(body))});
    const extra=await invoke('run_local',{...args,supplement:{attempt:original,resolution:'audit.txt:561'}});
    bridge.setAutoApprove(false);resuming=false;
    assert.equal(approvals.length,cards,'existing global setting covers the local step');
    assert.doesNotMatch(projection(),resumeHint);
    assert.equal(extra.data?.state,'completed',extra.content);
    assert.deepEqual(requests.slice(start).map(slot).sort(),[1,3]);
    const entries=(await invoke('status',args)).data.history;
    assert.deepEqual(entries[1].localReceipt.result,[report(1),report(3)]);
    // P22/P23: a reviewer researches past the old 8-call cap, corrects a
    // rejected submission in the same child, and submits exactly once.
    const single=async work=>{
      const key={work,step,round:1};
      const plan=await invoke('plan',{work,goal:'Recover on the same input',iteration:{reviewStep:step,confirmations:1},
        steps:[{id:step,executor:{kind:'subagent',agent:'reviewer',task:'Review audit.txt'},output:'receipt',
          criteria:[{initialState:'file',action:'read',expected:'verified'}]}]});
      assert.equal(plan.isError,false,plan.content);
      return key;
    };
    const same=await single('same-review'), beforeSame=approvals.length;
    let reads=0;
    metricReply=()=>++reads<=9 ? {read:'audit.txt',offset:561,limit:1} : {submit:reads===10 ?
      JSON.stringify({...JSON.parse(report(1)),priority:'extra'}) : report(1)};
    const corrected=await invoke('run_local',same);
    assert.equal(corrected.data?.state,'completed',corrected.content);
    assert.equal(reads,11);assert.equal(approvals.length,beforeSame+1);
    const fixedReceipt=(await invoke('status',same)).data.history[0].localReceipt;
    assert.equal(fixedReceipt.result,report(1));assert.equal(fixedReceipt.corrections[0].length,1);
    for(const field of ['top','check','round']) await t.test(`a ${field} format correction cannot replace the vote`,async()=>{
      const invalid=await single(`locked-vote-${field}`), bad=JSON.parse(report(1,true));reads=0;
      ({top:bad,check:bad.checks[0],round:bad.roundResult})[field].priority='extra';
      metricReply=()=>({submit:++reads===1?JSON.stringify(bad):report(1)});
      const rejected=JSON.parse((await invoke('run_local',invalid)).content);
      assert.deepEqual(rejected.diagnostic?.causes,['invalid_report']);assert.equal(reads,3);
      assert.equal((await invoke('status',invalid)).data.history[0].localReceipt.result,undefined);
    });
    await t.test('late model change discards the vote but keeps completed request usage',async()=>{
      const key=await single('changed-model');let switched=false;
      const reset=bridge.core.handlers.advise('agent:get-model',(next,...args)=>{
        const current=next(...args);return switched?{...current,model:'fixture-escalation'}:current;
      });
      metricReply=()=>{switched=true;return {submit:report(1)};};
      try {await invoke('run_local',key);} finally {reset();}
      const receipt=(await invoke('status',key)).data.history[0].localReceipt;
      assert.equal(receipt?.state,'failed');assert.equal(receipt.diagnostic.code,'model_changed');
      assert.equal(receipt.usage.requests,1);assert.equal(receipt.result,undefined);
    });
    // First valid submission wins, even on the last permitted model call.
    const duplicate=await single('duplicate-vote');reads=0;
    metricReply=()=>++reads<16?{read:'audit.txt',offset:561,limit:1}:{submit:report(1,true),duplicate:report(1)};
    assert.equal((await invoke('run_local',duplicate)).data?.state,'completed');
    assert.equal((await invoke('status',duplicate)).data.history[0].localReceipt.result,report(1,true));
    const stuck=await single('review-limit'), index=requests.length;
    metricReply=()=>({read:'audit.txt',offset:561,limit:1});
    const stopped=JSON.parse((await invoke('run_local',stuck)).content);
    assert.equal(stopped.state,'failed');assert.deepEqual(stopped.diagnostic.causes,['iteration_limit']);
    assert.equal(requests.length-index,16);
    assert.deepEqual(requests.at(-1).tools.map(t=>t.function.name),['submit_result']);
    assert.deepEqual((await invoke('status',stuck)).data.history[0].localReceipt.diagnostic,stopped.diagnostic);
    const pin={stage:'source',path:'audit.txt',sha256:createHash('sha256').update(fs.readFileSync(path.join(cwd,'audit.txt'))).digest('hex')};
    await t.test('review preflight checks line coverage without a model request or a ledger attempt',async()=>{
      const key=await single('preflight-coverage'),at=requests.length;
      const files=[{stage:'source',path:'audit.txt'},{stage:'excerpt',path:'excerpt.txt'}];
      fs.writeFileSync(path.join(cwd,'excerpt.txt'),'=== code.ts 4 6\n4 A\n6 SECRET\n');
      const ranges=[{path:'audit.txt',from:561,to:561},{path:'code.ts',from:4,to:6}];
      const run=()=>invoke('preflight',{...key,files,ranges});
      const gap=await run();assert.deepEqual(gap.data?.missing,[{path:'code.ts',from:4,to:6}]);
      assert.equal(gap.data.inputs,undefined);assert.doesNotMatch(gap.content,/SECRET/);
      fs.writeFileSync(path.join(cwd,'excerpt.txt'),'=== code.ts 4 5\n4 A\n5 B\n=== code.ts 6 7\n6 SECRET\n');
      const over=await invoke('preflight',{...key,files,ranges:[{path:'code.ts',from:4,to:7}]});
      assert.equal(over.data?.missing.length,1);
      const full=await run();assert.deepEqual(full.data?.inputs[0],pin);assert.equal(full.data.inputs.length,2);
      assert.doesNotMatch(full.content,/SECRET/);assert.equal(requests.length,at);
      assert.equal((await invoke('status',key)).data.totalAttempts,0);
      assert((await invoke('preflight',{...key,files:[{stage:'bad',path:'../other'}],ranges})).isError);
      fs.symlinkSync('audit.txt',path.join(cwd,'link.txt'));
      for (const bad of [{...pin,path:'link.txt'},{...pin,sha256:'0'.repeat(64)}])
        assert((await invoke('preflight',{...key,files:[bad],ranges})).isError);
      decision='denied';try {assert((await run()).isError);} finally {decision='approved';}
      assert.equal(requests.length,at);assert.equal((await invoke('status',key)).data.totalAttempts,0);
    });
    await t.test('a rejected unpinned review requires a pinned revision and fresh approval',async()=>{
      const key=await single('fixed-source'),progress={outcome:'progress',progressKey:'fixture.source'};
      const negative=JSON.parse(report(1));negative.checks[0].outcome='unmet';negative.roundResult=progress;
      metricReply=()=>({submit:JSON.stringify(negative)});
      const {attempt}=(await invoke('run_local',key)).data;
      assert.equal((await invoke('review',{...key,attempt,decision:'revise',reason:'Wrong fixture'})).isError,false);
      const pathAfter='revised.txt',bytes='corrected fixture';fs.writeFileSync(path.join(cwd,pathAfter),bytes);
      const before={...pin,stage:'before'},after={stage:'after',path:pathAfter,sha256:createHash('sha256').update(bytes).digest('hex')};
      const run=inputs=>invoke('run_local',{...key,recheck:{attempt,resolution:'Compare line 561 to revised.txt',inputs}});
      const cards=approvals.length,at=requests.length;
      assert((await run([after])).isError);assert((await run([before,{...after,sha256:pin.sha256}])).isError);
      assert.equal(approvals.length,cards);assert.equal(requests.length,at);
      const response=JSON.parse(report(1));response.roundResult=progress;response.checks[0].evidence='audit.txt:561 vs revised.txt:1';
      const vote={submit:JSON.stringify(response)};
      // A bare positive vote is insufficient even with a valid approval and hashes.
      const sequence=[vote,{read:pin.path,offset:561,limit:1},{read:pathAfter,offset:1,limit:1},vote];
      metricReply=()=>sequence.shift();
      const fixed=await run([before,after]);assert.equal(fixed.data?.state,'completed',fixed.content);
      assert.equal(approvals.length,cards+1);assert.equal(requests.length,at+4);
      assert.match(JSON.stringify(requests[at+1].messages),/read_file.*revised\.txt/);
      assert.match(JSON.stringify(requests.at(-1).messages),/corrected fixture/);
      assert.match(JSON.stringify(requests.at(-1).messages),/revised\.txt/);
      const {history}=(await invoke('status',key)).data;
      assert.equal(history[0].review.decision,'revise');assert.equal(history[1].recheck.attempt,attempt);
      assert.match(history[1].localReceipt.binding,/^[a-f0-9]{64}$/);
      const close=await invoke('review',{...key,attempt:fixed.data.attempt,decision:'accepted',reason:'Checked changed bytes',
        checks:[{criterion:1,outcome:'met',evidence:'revised.txt:1'}],roundResult:progress});
      assert.equal(close.data?.round,2,close.content);assert.equal(close.data.streak,0);
    });
    await t.test('a revision gap preserves the approved snapshot, requires the appendix and never earns a clean round',async()=>{
      const key=await single('revision-gap'), progress={outcome:'progress',progressKey:'verified.fixture'};
      const vote=outcome=>({submit:JSON.stringify({...JSON.parse(report(1)),checks:[{criterion:1,observation:'fixture',outcome,evidence:'audit.txt:561'}],roundResult:progress})});
      const file=(stage,name)=>({stage,path:name,sha256:createHash('sha256').update(fs.readFileSync(path.join(cwd,name))).digest('hex')});
      fs.writeFileSync(path.join(cwd,'revision-original.txt'),'corrected fixture');
      const inputs=[{...pin,stage:'before'},file('after','revision-original.txt')];
      const block=attempt=>invoke('review',{...key,attempt,decision:'blocked',reason:'Check changed source',block:{resumeWhen:'New evidence'}});
      metricReply=()=>vote('unmet');const original=await invoke('run_local',key);assert(!(await block(original.data.attempt)).isError);
      metricReply=()=>vote('unverified');const fix=await invoke('run_local',{...key,recheck:{attempt:original.data.attempt,resolution:'corrected',inputs}});
      assert(!(await block(fix.data.attempt)).isError);
      fs.writeFileSync(path.join(cwd,'support.txt'),'extra source');const extra=file('support','support.txt');
      const start=requests.length,cards=approvals.length;
      const sequence=[{read:pin.path,offset:561,limit:1},{read:inputs[1].path},vote('met'),{read:'support.txt'},vote('met')];
      metricReply=()=>sequence.shift();
      const res=await invoke('run_local',{...key,supplement:{attempt:fix.data.attempt,resolution:'support.txt:1',inputs:[extra]}});
      assert.equal(res.data?.state,'completed',res.content);assert.equal(requests.length,start+5);assert.equal(approvals.length,cards+1);
      assert.match(JSON.stringify(requests.at(-2).messages),/Use read_file.*support\.txt/);
      const decision={...key,attempt:res.data.attempt,decision:'accepted',reason:'checked',checks:[{criterion:1,outcome:'met',evidence:'support.txt:1'}]};
      assert((await invoke('review',{...decision,roundResult:{outcome:'met'}})).isError);
      const settled=await invoke('review',{...decision,roundResult:progress});
      assert.equal(settled.data?.round,2,settled.content);assert.equal(settled.data.streak,0);
    });
    await t.test('adding evidence cannot replace a changed checkpoint, start another model or reset the budget',async()=>{
      const key=await single('append-changed'),file='changed.txt',hash=data=>createHash('sha256').update(data).digest('hex');
      fs.writeFileSync(path.join(cwd,file),'frozen');
      assert((await invoke('checkpoint',{...key,stage:'fixed',path:file,sha256:hash('frozen')})).data.recorded);
      metricReply=()=>({submit:report(1,true)});const {attempt}=(await invoke('run_local',key)).data;
      assert(!(await invoke('review',{...key,attempt,decision:'revise',reason:'needs more data'})).isError);
      fs.writeFileSync(path.join(cwd,file),'replacement');const start=requests.length;
      const extra=await invoke('run_local',{...key,supplement:{attempt,resolution:'read audit',inputs:[pin]}});
      assert.equal(JSON.parse(extra.content).reason,'input_changed');assert.equal(requests.length,start);
      const status=(await invoke('status',key)).data;
      assert.equal(status.step.execution.remaining,1);assert.equal(status.history[0].localReceipt.result,report(1,true));
    });
    for (const noRetry of [true,false]) await t.test(`503 before the first token: noRetry=${noRetry}`,async()=>{
      const key=await single(`outage-${noRetry}`), prior=approvals.length;
      assert((await invoke('checkpoint',{...key,...pin})).data.recorded);
      metricReply=()=>approvals.length===prior+1?{unavailable:true,noRetry}:{submit:report(1)};
      const result=await invoke('run_local',{...key,recoverOnce:true});
      const {history}=(await invoke('status',key)).data;
      assert.doesNotMatch(result.content,/PRIVATE_FIXTURE_ERROR/);
      assert.equal(history[0].localReceipt.diagnostic.causes[0],noRetry?'execution_error':'provider_unavailable');
      assert.equal(history.length,noRetry?1:2);assert.equal(approvals.length,prior+history.length);
      if(!noRetry)assert.equal(history[1].localReceipt.result,report(1));
    });
    for (const changed of [false,true]) {
      const interrupted=await single(changed?'correction-changed':'correction-outage');
      assert((await invoke('checkpoint',{...interrupted,...pin})).data.recorded);
      const file=path.join(cwd,pin.path), original=fs.readFileSync(file);
      reads=0;
      metricReply=()=>{
        if (++reads===1) return {submit:JSON.stringify({...JSON.parse(report(1,true)),priority:'extra'})};
        if (changed) fs.writeFileSync(file,'updated during correction');
        return {unavailable:true};
      };
      try { await invoke('run_local',{...interrupted,recoverOnce:true}); }
      finally { if (changed) fs.writeFileSync(file,original); }
      const outage=(await invoke('status',interrupted)).data.history;
      assert.equal(outage.length,1,'do not replace a rejected submission after an outage');
      const receipt=outage[0].localReceipt;
      if (changed) {
        assert.equal(receipt.diagnostic.code,'input_changed');
        assert.equal(receipt.binding,undefined);assert.equal(receipt.result,undefined);
      } else assert.deepEqual(receipt.diagnostic.causes,['provider_unavailable']);
      assert.equal(receipt.corrections?.[0].length,1,'keep rejected fingerprints even when the input changed');
    }
    const recover=await single('recover-once');
    assert((await invoke('checkpoint',{...recover,...pin})).data?.recorded);
    reads=0;
    metricReply=()=>++reads<=16?{read:'audit.txt',offset:561,limit:1}:{submit:report(1)};
    const recovered=await invoke('run_local',{...recover,recoverOnce:true});
    assert.equal(recovered.data?.state,'completed',recovered.content);
    assert.equal(reads,17);
    const [initial,after]= (await invoke('status',recover)).data.history;
    assert.equal(initial.id,after.recoveryOf);assert.equal(initial.id,recovered.data.recoveryOf);
    assert.equal(initial.localReceipt.diagnostic.causes[0],'iteration_limit');
    assert.equal(after.localReceipt.binding,initial.localReceipt.binding);assert.equal(after.localReceipt.result,report(1));
    assert.equal((await invoke('run_local',recover)).data.attempt,after.id);assert.equal(reads,17);
    const changed=await single('changed-source');
    assert((await invoke('checkpoint',{...changed,...pin,sha256:'0'.repeat(64)})).data.recorded);
    assert.equal(JSON.parse((await invoke('run_local',{...changed,recoverOnce:true})).content).reason,'input_changed');
    assert.equal(reads,17);
    metricReply=undefined;
  });
});
