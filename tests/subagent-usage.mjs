import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SubagentBudget, SubagentBudgetError, SubagentUsage } from '../dist/subagent-usage.js';
import { runSubagentModelAttempt } from '../dist/subagent-request.js';

const prompt = [{ role: 'user', content: 'a fixture request' }];

test('peer release wakes a heavy child without charging a blocked request or exceeding root caps',async()=>{
  const signal=new AbortController().signal;
  for(const kind of ['requests','input','output']){
    const root=new SubagentBudget(kind==='requests'?120:1000,kind==='input'?120:10000,10000,kind==='output'?120:10000);
    const [a,b,c]=root.parallel(3);
    for(const m of [a,b,c])m.open();
    const take=m=>{m.checkOutput(1);m.reserve(1);m.reserveOutput(1)(1)};
    for(let i=0;i<60;i++)take(a);
    let done=false;
    const wait=a.admit(()=>take(a),signal).then(()=>done=true);
    await Promise.resolve();assert.equal(done,false);
    for(const m of [b,c]){for(let i=0;i<5;i++)take(m);m.close()}
    await wait;assert(done);
    for(let i=61;i<110;i++)take(a);
    await assert.rejects(a.admit(()=>take(a),signal),SubagentBudgetError);a.close();
  }
});

test('admission wakes on a smaller peer meter without waiting for the peer to exit',async()=>{
  for (const kind of ['input','full','output']) {
    const root=new SubagentBudget(8,800,3000,800);
    const [a,b]=root.parallel(2); a.open(); b.open();
    const input=kind!=='output';
    if (kind==='full') { b.reserve(300); b.reconcileInput(0,true); }
    if (input) a.reserve(500);
    const settle=input ? () => a.reconcileInput(-300,true) : a.reserveOutput(500);
    if (kind==='full') {
      assert.equal(root.reason(),'cumulative input');
      assert.equal(b.reason(),undefined,'kernel must reach admission before deciding to stop');
      assert.equal(a.reason(),'cumulative input','own estimate is not available to borrow');
    }
    let admitted=false;
    const wait=b.admit(()=>{ if(input) b.reserve(kind==='full'?100:400); else b.reserveOutput(400)(400); admitted=true; },AbortSignal.timeout(1000));
    assert(!admitted);
    settle(200);
    await wait;
    assert(admitted);
    assert.throws(()=>input ? b.reserve(201) : b.checkOutput(201),SubagentBudgetError);
    a.close(); b.close();
  }
});

test('a settled unmetered request stays charged but no longer leaves its peer waiting', async () => {
  const root=new SubagentBudget(10,100), [a,b]=root.parallel(2);
  const usage=new SubagentUsage(a); b.open();
  try {
    usage.begin([{role:'user',content:'x'.repeat(160)}]);
    const estimate=a.snapshot().input;
    b.reserve(100-estimate); b.reconcileInput(0,true);
    assert.equal(b.reason(),undefined);
    const wait=b.admit(()=>b.reserve(1),AbortSignal.timeout(1500));
    usage.report({prompt_tokens:0,completion_tokens:1});
    await assert.rejects(wait,/cumulative input/);
    assert.equal(root.snapshot().input,100);
    assert.equal(root.snapshot().estimatedRequests,1);
  } finally { usage.finish(); b.close(); }
});

test('concurrent admission waits for actual output before taking a transport slot', async () => {
  const root = new SubagentBudget(4, 5000, 3000, 100);
  const peers = root.parallel(2).map(b => new SubagentUsage(b));
  const signal = AbortSignal.timeout(2000);
  await Promise.all(peers.map(async usage => {
    await usage.admitAttempt(60, signal, () => usage.begin(prompt));
    await drain(runSubagentModelAttempt(usage, 60, signal, async () =>
      (async function* () { yield {usage:{completion_tokens:1}}; })(), ignoreBudgetStop));
  }));
  const queued = new AbortController();
  await peers[0].admitAttempt(60,queued.signal);
  assert.equal(root.snapshot().outputReserved,60);
  queued.abort(); // A cancelled retry doesn't occupy the slot until finish().
  assert.equal(root.snapshot().outputReserved,0);
  await peers[0].admitAttempt(60,signal);
  peers.forEach(u => u.finish());
  const totals = root.snapshot();
  assert.deepEqual([totals.requests,totals.clientAttempts,totals.outputCharged,totals.outputReserved],[2,2,2,0]);
});

test('resumed siblings wait for outstanding reservations on the original budget',async()=>{
  const root=new SubagentBudget(4,5000,3000,100), members=root.parallel(2);
  const signal=AbortSignal.timeout(2000);
  for(let run=1;run<=2;run++){
    const peers=members.map(member=>new SubagentUsage(member));
    try {
      if(run===2) members[0].checkOutput(80); // Original 37-token peer share stays released.
      await Promise.all(peers.map(async usage=>{
        await usage.admitAttempt(60,signal,()=>usage.begin(prompt));
        assert.equal(root.snapshot().outputReserved,60);
        await drain(runSubagentModelAttempt(usage,60,signal,async()=>
          (async function*(){yield {usage:{completion_tokens:1}};})(),ignoreBudgetStop));
      }));
    } finally { peers.forEach(usage=>usage.finish()); }
    const totals=root.snapshot();
    assert.deepEqual([totals.requests,totals.outputCharged,totals.outputReserved],[2*run,2*run,0]);
  }
  assert.equal(root.reason(),'model requests');
});

test('peer waits respect cancellation and elapsed limit',async()=>{
  for(const cancel of [true,false]){
    const [a,b]=new SubagentBudget(8,1000,cancel?1000:30).parallel(2);a.open();b.open();
    for(let i=0;i<5;i++)a.reserve(1);
    const ctl=new AbortController();const wait=a.admit(()=>a.reserve(1),ctl.signal);
    if(cancel)ctl.abort();
    await assert.rejects(wait,cancel?{name:'AbortError'}:SubagentBudgetError);
    b.close();a.close();
  }
});

test('child raw cache: explicit zero, native hits, missing fields and Codex proxy placeholders', async () => {
  const usage = new SubagentUsage(new SubagentBudget(5, 10000));
  async function sample(fields, codex) {
    usage.begin(prompt);
    const settle = usage.reserveAttempt(20, undefined, () => ({prompt_tokens:100, cached_tokens:fields.prompt_tokens_details?.cached_tokens}));
    const stream = await usage.observeResponse(async () => (async function*(){yield {usage:fields};})(), codex);
    for await (const chunk of stream) assert.equal(chunk.usage, fields);
    settle(); usage.report({prompt_tokens:100,completion_tokens:1,cached_tokens:0});
  }
  await sample({prompt_tokens_details:{cached_tokens:0}});
  assert.equal(usage.cacheReported,true);
  await sample({prompt_cache_hit_tokens:40});
  assert.equal(usage.cacheReported,true);
  await sample({prompt_tokens_details:{cached_tokens:0}},{url:'https://example.invalid'});
  assert.equal(usage.cacheReported,false);
  await sample({}); usage.finish();
  assert.equal(usage.snapshot().cached,40);
});

test('parallel budgets reserve peer capacity, return unused shares and keep hard caps on resume', () => {
  const total = new SubagentBudget(8, 800, 60000, 800);
  const [fast, slow] = total.parallel(2);
  fast.open();
  fast.reserve(500);
  assert.throws(() => fast.reserve(1), /reserved for peers/);
  const settle = fast.reserveOutput(500);
  assert.throws(() => fast.reserveOutput(1), /reserved for peers/);
  settle(400);
  fast.reconcileInput(-100, true);
  fast.close();
  slow.open();
  slow.reserve(400);
  slow.reserveOutput(400)(400);
  slow.close();
  assert.equal(total.snapshot().input, 800);
  assert.equal(total.snapshot().requests, 2);
  assert.throws(() => fast.reserve(1), /cumulative input/);
  const [a, b] = new SubagentBudget(8).parallel(2);
  a.open(); b.open();
  for (let i=0;i<5;i++) a.reserve(1);
  assert.throws(() => a.reserve(1), /reserved for peers/);
  b.reserve(1); b.close();
  a.reserve(1); a.reserve(1);
  assert.throws(() => a.reserve(1), /model requests/);
  a.close();
});

test('independent runs share request and reported input budgets without resetting on continuation', () => {
  const group = new SubagentBudget(2, 500);
  const first = new SubagentUsage(group);
  first.begin(prompt);
  first.recordClientAttempt();
  first.recordClientAttempt(); // e.g. a retry inside the managed Codex transport
  first.report({ prompt_tokens: 100, cached_tokens: 75, completion_tokens: 9 });
  first.finish();
  const second = new SubagentUsage(group);
  second.begin(prompt);
  second.recordClientAttempt();
  second.report({ prompt_tokens: 160, completion_tokens: 15 });
  second.finish();
  const denied = new SubagentUsage(group);
  assert.throws(() => denied.begin(prompt), /model requests/);
  denied.finish();
  const { elapsedMs, ...totals } = group.snapshot();
  assert.equal(first.snapshot().clientAttempts, 2);
  assert.equal(denied.snapshot().clientAttempts, 0);
  assert.deepEqual(totals, { requests: 2, clientAttempts: 3, input: 260, cached: 75, output: 24, estimatedRequests: 0,
    outputCharged: 0, outputReserved: 0, unreportedOutputAttempts: 0, outputLimit: 640_000 });
  assert(elapsedMs >= 0);
});

test('subagent admission counts a tool property named meta as wire schema, not message metadata', () => {
  const tools=[{type:'function',function:{name:'example',parameters:{type:'object',properties:{meta:{type:'string',description:'m'.repeat(2048)}}}}}];
  const expected=Math.ceil(JSON.stringify(prompt).length/4)+Math.ceil(JSON.stringify(tools).length/4);
  const limited=new SubagentUsage(new SubagentBudget(10,120));
  assert.throws(()=>limited.begin(prompt,tools),SubagentBudgetError);
  assert.equal(limited.snapshot().requests,0);limited.finish();
  const exact=new SubagentUsage(new SubagentBudget(10,expected));
  exact.begin(prompt,tools);assert.equal(exact.snapshot().input,expected);exact.finish();
});

test('missing usage retains input estimates; a blocked request is not added to totals', () => {
  const group = new SubagentBudget(100, 120);
  const first = new SubagentUsage(group);
  first.begin(prompt);
  first.report({ prompt_tokens: 0, completion_tokens: 0 });
  const estimate = first.snapshot().input;
  assert(estimate > 0);
  assert.equal(first.snapshot().estimatedRequests, 1);
  first.finish();
  const second = new SubagentUsage(group);
  assert.throws(() => second.begin([{ content: 'large'.repeat(200) }]), SubagentBudgetError);
  assert.equal(second.snapshot().requests, 0);
  assert.equal(group.snapshot().input, estimate);
  second.finish();
});

test('parallel attempts reserve a common output allowance, settle actuals and keep missing usage charged', async () => {
  const group = new SubagentBudget(100, 10000, 60000, 100);
  const first = new SubagentUsage(group), second = new SubagentUsage(group);
  let opened = 0, stopped;
  const attempt = (usage, limit, report, signal) => runSubagentModelAttempt(usage, limit, signal, async () => {
    opened++;
    return (async function* () {
      yield { choices: [] };
      if (report !== undefined) yield { usage: { completion_tokens: report } };
    })();
  }, error => { stopped = error; });
  const drain = async stream => { for await (const _ of stream) {} };
  const active = attempt(first, 65, 10);
  await active.next();
  assert.equal(group.snapshot().outputReserved, 65);
  await assert.rejects(drain(attempt(second, 40, 1)), /cumulative output including/);
  assert(stopped instanceof SubagentBudgetError);
  assert.equal(opened, 1);
  await drain(active);
  assert.equal(group.snapshot().outputCharged, 10);
  await drain(attempt(second, 60));
  assert.equal(group.snapshot().outputCharged, 70);
  await drain(attempt(second, 30, 0));
  assert.equal(group.snapshot().outputCharged, 70);
  assert.equal(group.snapshot().unreportedOutputAttempts, 1);
  const cancelled = new AbortController();
  const partial = attempt(first, 30, 0, cancelled.signal);
  await partial.next();
  cancelled.abort(); await partial.return();
  assert.equal(group.snapshot().outputReserved, 0);
  assert.equal(group.snapshot().outputCharged, 100);
  assert.equal(group.snapshot().unreportedOutputAttempts, 2);
  assert.equal(group.reason(), 'cumulative output');
  assert.equal(group.snapshot().clientAttempts, 4);
  first.finish(); second.finish();
});

const ignoreBudgetStop = error => { throw error; };
const drain = async stream => { for await (const _ of stream) {} };
const streamChunks = (usage, ...chunks) => runSubagentModelAttempt(usage, 50, undefined, async () => (async function* () {
  yield* chunks;
})(), ignoreBudgetStop);

test('ACP zero input settles only the matching paused request; absent counts stay estimated',async()=>{
  const budget=new SubagentBudget(10,10000,60000,100), usage=new SubagentUsage(budget), usageGroup={};
  for(const chunk of [{usageGroup,choices:[{finish_reason:'tool_calls'}]},
    {usageGroup,usage:{prompt_tokens:0,completion_tokens:12,prompt_tokens_details:{cached_tokens:0},completion_tokens_details:{reasoning_tokens:3}}}]) {
    usage.begin(prompt);
    await drain(runSubagentModelAttempt(usage,50,undefined,()=>usage.observeResponse(async()=> (async function*(){yield chunk;})()),ignoreBudgetStop));
    usage.report({prompt_tokens:0,completion_tokens:chunk.usage?.completion_tokens??0});
  }
  usage.finish();const {input,output,reasoning,estimatedRequests}=usage.snapshot();
  assert.deepEqual({input,output,reasoning,estimatedRequests},{input:0,output:12,reasoning:3,estimatedRequests:0});
  assert.equal(usage.cacheReported,true);assert.equal(budget.snapshot().input,0);
  assert.equal(budget.snapshot().outputCharged,12);
  assert.equal(budget.snapshot().unreportedOutputAttempts,0);
  const sibling=budget.reserveOutput(88);sibling(1);assert.equal(budget.snapshot().outputCharged,13);
});

test('peer admission waits for the cumulative ACP meter across paused requests', async () => {
  const root=new SubagentBudget(10,800),[a,b]=root.parallel(2),usage=new SubagentUsage(a),usageGroup={};
  b.open();
  try {
    const send=async chunk=>{
      await drain(runSubagentModelAttempt(usage,50,undefined,()=>usage.observeResponse(async()=> (async function*(){yield {usageGroup,...chunk};})()),ignoreBudgetStop));
      usage.report(chunk.usage??{prompt_tokens:0,completion_tokens:0});
    };
    usage.begin([{role:'user',content:'x'.repeat(1360)}]);
    await send({choices:[{finish_reason:'tool_calls'}]});
    usage.begin([{role:'user',content:'y'.repeat(360)}]);
    const wait=b.admit(()=>b.reserve(500),AbortSignal.timeout(1500));
    assert.equal(b.snapshot().requests,0,'must never borrow an estimate');
    await send({usage:{prompt_tokens:200,completion_tokens:2}});
    await wait;
    assert.equal(root.snapshot().input,700);assert.equal(a.snapshot().estimatedRequests,0);
  } finally { usage.finish(); b.close(); }
});

test('peer output admission waits for the cumulative ACP meter without borrowing a pause', async () => {
  const root=new SubagentBudget(10,5000,3000,800),[a,b]=root.parallel(2),usage=new SubagentUsage(a),usageGroup={};
  b.open();
  const step=async (limit,chunk)=>{
    usage.begin(prompt);
    await drain(runSubagentModelAttempt(usage,limit,undefined,()=>usage.observeResponse(async()=> (async function*(){yield {usageGroup,...chunk};})()),ignoreBudgetStop));
    usage.report(chunk.usage??{prompt_tokens:0,completion_tokens:0});
  };
  try {
    await step(400,{choices:[{finish_reason:'tool_calls'}]});
    const wait=b.admit(()=>b.reserveOutput(500)(500),AbortSignal.timeout(1500));
    assert.equal(root.snapshot().outputCharged,400);
    await step(100,{usage:{prompt_tokens:20,completion_tokens:12}});
    await wait;
    assert.equal(root.snapshot().outputCharged,512);
    assert.throws(()=>b.checkOutput(289),SubagentBudgetError);
  } finally {usage.finish();b.close();}
});

test('ACP repeated clean tool pauses share one allowance per group; failed streams stay charged', async () => {
  const budget = new SubagentBudget(), usage = new SubagentUsage(budget);
  const a = {}, b = {}, limit = 65_536;
  async function step(usageGroup, meter, fail = false) {
    usage.begin(prompt);
    await drain(runSubagentModelAttempt(usage, limit, undefined, () => usage.observeResponse(async () => (async function* () {
      yield meter ? { usageGroup, usage: meter } : { usageGroup, choices: [{ finish_reason: 'tool_calls' }] };
      if (fail) throw Error('failed after tool chunk');
    })()), ignoreBudgetStop));
    usage.report(meter ?? { prompt_tokens: 0, completion_tokens: 0 });
  }
  for (let i = 0; i < 12; i++) await step(a);
  assert.equal(budget.snapshot().outputCharged, limit);
  assert.equal(budget.snapshot().unreportedOutputAttempts, 1);
  await step(b);
  assert.equal(budget.snapshot().outputCharged, 2 * limit);
  await assert.rejects(step(a, undefined, true), /failed after tool chunk/);
  assert.equal(budget.snapshot().outputCharged, 3 * limit);
  await step(a, { prompt_tokens: 100, completion_tokens: 12 });
  assert.equal(budget.snapshot().outputCharged, 2 * limit + 12);
  await step(b, { prompt_tokens: 50, completion_tokens: 7 });
  usage.finish();
  assert.equal(budget.snapshot().outputCharged, limit + 19);
  assert.equal(budget.snapshot().unreportedOutputAttempts, 1);
  assert.equal(budget.snapshot().outputReserved, 0);
});

test('unrelated streams do not reconcile a pause or report partial detail as exact', async () => {
  const group = new SubagentBudget(), usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { choices: [{ finish_reason: 'tool_calls' }] }));
  usage.report({ prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 });
  assert.equal('reasoning' in usage.snapshot(), false);
  assert.equal('cacheWrite' in usage.snapshot(), false);
  const terminal = { usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112,
    prompt_tokens_details: { cached_tokens: 40, cache_write_tokens: 20 },
    completion_tokens_details: { reasoning_tokens: 7 } } };
  usage.begin(prompt);
  await drain(streamChunks(usage, terminal, terminal, { usage: {} }));
  usage.report({ prompt_tokens: 100, completion_tokens: 12, cached_tokens: 40 });
  usage.finish();
  const { cached, output, reasoningMin, cacheWriteMin, estimatedRequests } = usage.snapshot();
  assert.deepEqual({ cached, output, reasoningMin, cacheWriteMin, estimatedRequests },
    { cached: 40, output: 12, reasoningMin: 7, cacheWriteMin: 20, estimatedRequests: 1 });
  assert.equal('reasoning' in usage.snapshot(),false);
  assert.equal('cacheWrite' in usage.snapshot(),false);
  assert.equal(usage.cacheReported, false);
  assert.equal(group.snapshot().outputCharged, 50 + 12);
});

test('raw detail fallback preserves explicit zeros and sums only reported values', async () => {
  const usage = new SubagentUsage(new SubagentBudget());
  for (const n of [0, 2, 3]) {
    usage.begin(prompt);
    await drain(streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: 10,
      prompt_tokens_details: { cache_write_tokens: n }, completion_tokens_details: { reasoning_tokens: n } } }));
    if (!n) {
      usage.report({ prompt_tokens: 100, completion_tokens: 10 });
      assert.equal(usage.snapshot().cacheWrite, 0);
      assert.equal(usage.snapshot().reasoning, 0);
    }
  }
  usage.finish();
  const { input, output, reasoning, cacheWrite } = usage.snapshot();
  assert.deepEqual({ input, output, reasoning, cacheWrite }, { input: 300, output: 30, reasoning: 5, cacheWrite: 5 });
});

test('cancellation during open or a terminal empty read cannot finish successfully', async () => {
  for (const duringOpen of [true, false]) {
    const group = new SubagentBudget(), usage = new SubagentUsage(group);
    usage.begin(prompt);
    const controller = new AbortController();
    let reads = 0, closed = 0;
    const stream = runSubagentModelAttempt(usage, 50, controller.signal, () => usage.observeResponse(async () => {
      if (duringOpen) controller.abort();
      return { [Symbol.asyncIterator]() { return this; },
        async next() { reads++; controller.abort(); return { done:true }; },
        async return() { closed++; return { done:true }; } };
    }), ignoreBudgetStop);
    await assert.rejects(stream.next(), { name:'AbortError' });
    assert.equal(reads, duringOpen ? 0 : 1);
    if (duringOpen) assert.equal(closed, 1);
    assert.equal(group.snapshot().outputReserved, 0);
    usage.finish();
  }
});

test('a rejected late stream sample cannot change cache accounting', async () => {
  for (const initial of [undefined, 5]) for (const duringDelivery of [false,true]) {
    const usage = new SubagentUsage(new SubagentBudget()), controller = new AbortController();
    usage.begin(prompt);
    const stream = runSubagentModelAttempt(usage, 50, controller.signal, () => usage.observeResponse(async () => (async function* () {
      if (initial) yield { usage: { prompt_tokens: 100, prompt_cache_hit_tokens: initial } };
      if (duringDelivery) queueMicrotask(() => queueMicrotask(() => queueMicrotask(() => controller.abort())));
      else controller.abort();
      yield { usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 20 } };
    })(), undefined, {signal: controller.signal}), ignoreBudgetStop);
    if (initial) await stream.next();
    await assert.rejects(stream.next(), {name:'AbortError'});
    usage.finish();assert.equal(usage.snapshot().cached,initial ?? 0);assert.equal(usage.cacheReported,!!initial);
  }
});
test('abort releases the reservation while iterator.return is queued behind next', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  const controller = new AbortController();
  let unblock, entered;
  const blocked = new Promise(resolve => { unblock = resolve; });
  const waiting = new Promise(resolve => { entered = resolve; });
  const stream = runSubagentModelAttempt(usage, 50, controller.signal, async () => (async function* () {
    entered();
    await blocked;
    yield { usage: { prompt_tokens: 100, completion_tokens: 1 } }; // too late
  })(), ignoreBudgetStop);
  const next = stream.next();
  // Attach the rejection handler before unblocking the source.
  const aborted = assert.rejects(next, { name: 'AbortError' });
  await waiting;
  const closing = stream.return();
  try {
    assert.equal(group.snapshot().outputReserved, 50);
    controller.abort();
    assert.equal(group.snapshot().outputReserved, 0);
    usage.finish();
    assert.equal(group.snapshot().outputCharged, 50);
    assert.equal(group.snapshot().unreportedOutputAttempts, 1);
    assert.equal(group.snapshot().estimatedRequests, 1);
  } finally {
    unblock();
    await closing;
  }
  await aborted;
  assert.equal(group.snapshot().outputCharged, 50);
  assert.equal(group.snapshot().output, 0);
});

test('terminal finish settles an abandoned stream with already observed usage', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  const stream = streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: 7,
    prompt_tokens_details: { cached_tokens: 25 } } });
  await stream.next();
  usage.finish();
  const terminal = group.snapshot();
  assert.equal(terminal.outputReserved, 0);
  assert.equal(terminal.outputCharged, 7);
  assert.equal(terminal.unreportedOutputAttempts, 0);
  assert.equal(terminal.input, 100);
  assert.equal(terminal.cached, 25);
  assert.equal(terminal.output, 7);
  await stream.return();
  usage.finish();
  assert.deepEqual(group.snapshot(), terminal);
});

test('a kernel retry accounts for rejected raw usage separately from transport retries', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await assert.rejects(drain(runSubagentModelAttempt(usage, 50, undefined, async () => {
    throw Error('transport failed before emitting chunks');
  }, ignoreBudgetStop)), /transport failed/);
  const rejected = { choices: [{ delta: { tool_calls: [{ index: 0, id: 'fixture' }] } }],
    usage: { prompt_tokens: 100, completion_tokens: 8, prompt_tokens_details: { cached_tokens: 25 } } };
  await drain(streamChunks(usage, rejected));
  // The kernel rejects the incomplete tool call after EOF, without onUsage.
  usage.begin(prompt);
  assert.equal(group.snapshot().output, 8);
  assert.equal(group.snapshot().cached, 25);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 150, completion_tokens: 9,
    prompt_tokens_details: { cached_tokens: 24 } } }));
  usage.report({ prompt_tokens: 150, completion_tokens: 9, cached_tokens: 20 });
  usage.finish();
  const { elapsedMs, ...totals } = group.snapshot();
  assert.deepEqual(totals, { requests: 2, clientAttempts: 3, input: 250, cached: 45, output: 17,
    estimatedRequests: 0, outputCharged: 67, outputReserved: 0, unreportedOutputAttempts: 1, outputLimit: 640_000 });
});

test('failed attempts reconcile shared input before retry and block over-cap dispatch', async () => {
  const group = new SubagentBudget(100, 500);
  const usage = new SubagentUsage(group);
  const admitted = new SubagentUsage(group);
  const sibling = new SubagentUsage(group);
  usage.begin(prompt);
  admitted.begin(prompt);
  const admittedInput = admitted.snapshot().input;
  await assert.rejects(drain(runSubagentModelAttempt(usage, 50, undefined, async () => (async function* () {
    yield { usage: { prompt_tokens: 500 } };
    throw Error('failed after usage');
  })(), ignoreBudgetStop)), /failed after usage/);

  // Neither the retry nor onUsage has run yet.
  assert.equal(usage.snapshot().input, 500);
  assert.equal(group.snapshot().input, 500 + admittedInput);
  assert.equal(group.snapshot().estimatedRequests, 1);
  assert.throws(() => sibling.begin(prompt), /cumulative input/);
  let opened = false, stopped;
  await assert.rejects(drain(runSubagentModelAttempt(admitted, 50, undefined, async () => {
    opened = true;
    return [];
  }, error => { stopped = error; })), /cumulative input/);
  assert(stopped instanceof SubagentBudgetError);
  assert.equal(opened, false);
  assert.equal(group.snapshot().clientAttempts, 1);
  assert.equal(group.snapshot().outputReserved, 0);
  usage.finish(); admitted.finish(); sibling.finish();
  assert.equal(group.snapshot().input, 500 + admittedInput);
  assert.equal(group.snapshot().estimatedRequests, 1);
});

test('transport retries recheck shared elapsed time before and after waiting for a slot', async t => {
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const group = new SubagentBudget(1, 10000, 100, 200);
  const [early, late] = group.parallel(2);
  early.open(); now = 90; early.close();
  const usage = new SubagentUsage(late);
  const signal = new AbortController().signal;
  const admitRetry = () => late.admit(() => late.checkOutput(50), signal);
  usage.begin(prompt);
  await assert.rejects(drain(runSubagentModelAttempt(usage, 50, signal, async () => {
    throw Error('transport failed');
  }, ignoreBudgetStop)), /transport failed/);
  await admitRetry(); // The logical request already owns the last request slot.
  now = 100;
  await assert.rejects(drain(streamChunks(usage)), /elapsed time/);
  await assert.rejects(admitRetry(), /elapsed time/);
  usage.finish();
  assert.equal(group.snapshot().clientAttempts, 1);
  assert.equal(group.snapshot().outputCharged, 50);
  assert.equal(group.snapshot().outputReserved, 0);
});

test('a request that reserves exactly the input cap can dispatch', async () => {
  const probe = new SubagentUsage(new SubagentBudget());
  probe.begin(prompt);
  const exact = probe.snapshot().input;
  probe.finish();
  const group = new SubagentBudget(100, exact);
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { prompt_tokens: exact, completion_tokens: 1 } }));
  usage.finish();
  assert.equal(group.snapshot().input, exact);
  assert.equal(group.snapshot().clientAttempts, 1);
  assert.equal(group.snapshot().estimatedRequests, 0);
});

test('attempts and the kernel replace the prompt count for one logical request', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: 3 } }));
  assert.equal(group.snapshot().input, 100);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 90, completion_tokens: 4 } }));
  assert.equal(group.snapshot().input, 90);
  usage.report({ prompt_tokens: 95, completion_tokens: 4 });
  usage.finish();
  assert.equal(usage.snapshot().input, 95);
  assert.equal(usage.snapshot().estimatedRequests, 0);
  const { requests, clientAttempts, input, estimatedRequests, output, outputCharged } = group.snapshot();
  assert.deepEqual({ requests, clientAttempts, input, estimatedRequests, output, outputCharged },
    { requests: 1, clientAttempts: 2, input: 95, estimatedRequests: 0, output: 4, outputCharged: 7 });
});

test('trailing absent cache does not clear a raw cache count, but explicit zero does', async () => {
  for (const [later, expected] of [[{}, 25], [{ prompt_tokens_details: { cached_tokens: 0 } }, 0]]) {
    const group = new SubagentBudget();
    const usage = new SubagentUsage(group);
    usage.begin(prompt);
    await drain(streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: 1,
      prompt_tokens_details: { cached_tokens: 25 } } }, { usage: later }, { usage: {} }));
    usage.report({ prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 });
    usage.finish();
    assert.equal(group.snapshot().cached, expected);
    assert.equal(usage.snapshot().cached, expected);
  }
});

test('fallback input is applied before admitting the next logical request', async () => {
  const group = new SubagentBudget(100, 500);
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 500 } }));
  assert.throws(() => usage.begin(prompt), /cumulative input/);
  usage.finish();
  assert.equal(group.snapshot().requests, 1);
  assert.equal(group.snapshot().input, 500);
  assert.equal(group.snapshot().estimatedRequests, 0);
  assert.equal(group.snapshot().outputCharged, 50);
});

test('kernel placeholder zeros do not erase previously observed counts', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: 3 } }, { usage: {} }));
  usage.report({ prompt_tokens: 0, completion_tokens: 0 });
  usage.finish();
  assert.equal(group.snapshot().estimatedRequests, 0);
  assert.equal(group.snapshot().input, 100);
  assert.equal(group.snapshot().output, 3);
  assert.equal(group.snapshot().outputCharged, 3);
});

test('missing completion remains conservatively charged; a real reported zero does not', async () => {
  const group = new SubagentBudget();
  const usage = new SubagentUsage(group);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { prompt_tokens: 100, completion_tokens: '0', prompt_cache_hit_tokens: 90 } }));
  usage.report({ prompt_tokens: 100, completion_tokens: 0 });
  assert.equal(group.snapshot().unreportedOutputAttempts, 1);
  assert.equal(group.snapshot().outputCharged, 50);
  usage.begin(prompt);
  await drain(streamChunks(usage, { usage: { completion_tokens: 0 } }));
  usage.finish();
  assert.equal(group.snapshot().unreportedOutputAttempts, 1);
  assert.equal(group.snapshot().outputCharged, 50);
  assert.equal(group.snapshot().estimatedRequests, 1);
  assert.equal(group.snapshot().cached, 0);
});
