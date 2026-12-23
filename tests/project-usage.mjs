import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

test('usage attribution: verified receipts across closed rounds, retries and live work only', async t => {
  const e=env(); t.after(()=>fs.rmSync(e.dir,{recursive:true,force:true}));
  const {projectUsage}=e.load('src/services/project-usage.ts');
  const {dispatchId}=e.load('src/services/conversation-service.ts');
  const file=path.join(e.dir,'work.sqlite'), db=new DatabaseSync(file);
  db.exec('CREATE TABLE work(project,owner,name,data); CREATE TABLE work_rounds(project,owner,name,round,data)');
  const attempts=['first000','retry000','second00'].map(requestKey=>({requestKey,taskId:dispatchId('a',requestKey)}));
  const steps=attempts=>[{id:'review',member:'b',attempts}];
  db.prepare('INSERT INTO work_rounds VALUES(?,?,?,?,?)').run('p','a','plan',1,JSON.stringify(steps(attempts.slice(0,2))));
  db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p','a','plan',JSON.stringify({iteration:{round:2},steps:steps(attempts.slice(2))}));db.close();
  const frame=(taskId,projectId='p')=>`id: 1\ndata: ${JSON.stringify({meta:{source:'b',name:'agent:usage',usageBinding:{taskId,projectId}},payload:main})}\n\n`;
  const replay=[...attempts.map(a=>frame(a.taskId)),frame(attempts[0].taskId,'other'),frame('missing')];
  const collaboration={get(id){const dispatch=attempts.find(a=>a.taskId===id);if(!dispatch)throw Error();return {id,projectId:'p',sourceId:'a',recipientId:'b',startedAt:1,dispatch:{...dispatch,projectId:'p'}}}};
  const result=await projectUsage(['a','b'],new Map([['b',{replay}]]),e.dir,{projectId:'p',collaboration,workLedger:()=>file});
  assert.equal(result.members[1].main.input,60);
  assert.deepEqual(Array.from(result.tasks,x=>[x.owner,x.work,x.round,x.step,x.input]),[1,1,2].map(n=>['a','plan',n,'review',12]));
});
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import harness from './harness.cjs';
const { env, Bridge, fs, path, root } = harness;

const main = { prompt_tokens: 12, completion_tokens: 3, cached_prompt_tokens: 4, prompt_cache_hit_tokens: 4, total_tokens: 15 };
const child = { requests: 1, estimatedRequests: 0, input: 8, output: 2, cached: 3 };

test('an unreported ACP prompt stays partial across replay rewrites without a zero-token sample', async t => {
  const e = env(); t.after(()=>fs.rmSync(e.dir,{recursive:true,force:true}));
  const {projectUsage,recordUsageFrame}=e.load('src/services/project-usage.ts');
  const frame=(name,payload)=>`id: 4\ndata: ${JSON.stringify({meta:{source:'b',name},payload})}\n\n`;
  const sample=frame('agent:usage',main), missing=frame('agent:usage-unreported',{});
  const read=async replay=>(await projectUsage(['b'],new Map([['b',{replay}]]),e.dir,{projectId:'p'})).members[0];
  recordUsageFrame(e.dir,'b',missing);
  const first=await read([]);
  assert.equal(first.main,null);assert(first.partial && first.reasons.includes('unreported'));
  for(const replay of [[sample,missing],[]]){
    const row=await read(replay);
    assert(row.partial && row.reasons.includes('unreported'));
    assert.equal(row.main.input,12);assert.equal(row.main.output,3);
  }
});

test('usage attribution recovers a started dispatch only for a missing taskId and matching recipient', async t => {
  const e = env();
  t.after(() => fs.rmSync(e.dir, { recursive: true, force: true }));
  const { projectUsage } = e.load('src/services/project-usage.ts');
  const { dispatchId } = e.load('src/services/conversation-service.ts');
  const file = path.join(e.dir, 'work.sqlite');
  const db = new DatabaseSync(file);
  const pending = requestKey => ({ requestKey, dispatchPhase: 'started', dispatchRequestedAt: 1 });
  const steps = [
    { id: 'recover', member: 'b', attempts: [pending('pending1')] },
    { id: 'wrongId', member: 'b', attempts: [{ ...pending('pending2'), taskId: dispatchId('a', 'pending3') }] },
    { id: 'wrongMember', member: 'c', attempts: [pending('pending3')] },
  ];
  try {
    db.exec('CREATE TABLE work(project,owner,name,data); CREATE TABLE work_rounds(project,owner,name,round,data)');
    db.prepare('INSERT INTO work VALUES(?,?,?,?)').run('p', 'a', 'plan', JSON.stringify({ steps }));
  } finally { db.close(); }

  const receipts = new Map();
  const replay = steps.map(({ attempts: [{ requestKey }] }) => {
    const taskId = dispatchId('a', requestKey);
    receipts.set(taskId, { id: taskId, projectId: 'p', sourceId: 'a', recipientId: 'b', startedAt: 2,
      dispatch: { projectId: 'p', requestKey, taskId } });
    const meta = { source: 'b', name: 'agent:usage', usageBinding: { projectId: 'p', taskId } };
    return `id: 1\ndata: ${JSON.stringify({ meta, payload: main })}\n\n`;
  });
  const result = await projectUsage(['a', 'b', 'c'], new Map([['b', { replay }]]), e.dir,
    { projectId: 'p', collaboration: receipts, workLedger: () => file });
  const tasks = new Map(result.tasks.map(task => [task.taskId, task]));
  for (const [id, receipt] of receipts) {
    const task = tasks.get(id);
    assert.equal(task.input, 12);
    assert.deepEqual([task.owner, task.work, task.step], receipt.dispatch.requestKey === 'pending1'
      ? ['a', 'plan', 'recover'] : [undefined, undefined, undefined]);
  }
});

test('authenticated project usage reads only current members, terminal children and exclusive workflow samples', async t => {
  const e = env();
  e.context.process.env.ASHUB_TOKEN = 'integration-test-token';
  const bridges = [];
  const hub = e.hub().startHub({ host: '127.0.0.1', port: 0, webRoot: path.join(root, 'web'), makeBridge: opts => {
    const bridge = new Bridge(opts); bridges.push(bridge); return bridge;
  } });
  t.after(async () => { await hub.shutdown(); fs.rmSync(e.dir, { recursive: true, force: true }); });
  await once(hub.server, 'listening');
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  const headers = { Authorization: 'Bearer integration-test-token', 'Content-Type': 'application/json' };
  async function api(url, body) {
    const r = await fetch(base + url, { headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
    const text = await r.text();
    assert.equal(r.status, 200, text);
    if (!body) assert.equal(r.headers.get('cache-control'), 'no-store');
    return JSON.parse(text);
  }
  const spawn = async () => (await api('/sessions', { cwd: e.dir })).instanceId;
  const a = await spawn(), b = await spawn(), c = await spawn(), other = await spawn();
  const [{id: projectId}] = await api('/api/projects', { action: 'create', name: 'Usage', cwd: e.dir, add: [a,b,c] });
  const url = `/api/projects/${projectId}/usage`;
  assert.equal((await fetch(base + url)).status, 401);
  assert.equal((await fetch(base + '/api/projects/missing/usage', { headers })).status, 404);
  const send = (i, name, payload) => bridges[i].emit('event', { name, payload });
  assert.deepEqual((await api(url)).models, []);
  send(0, 'agent:info', { provider: 'one', model: 'shared' });
  send(0, 'agent:usage', { ...main, secret: 'private message' });
  send(0, 'agent:info', { provider: 'two', model: 'shared' });
  send(0, 'agent:usage', { ...main, prompt_cache_hit_tokens: 0, cached_prompt_tokens: 0 });
  send(0, 'subagent:usage', main);
  send(0, 'subagent:done', { usage: child, task: 'private message\u2028line\u2029paragraph', tokensUsed: 55 });
  send(0, 'subagent:done', { workflow: true, cacheReported: true, usage: { ...child, cached: 0 } });
  send(0, 'subagent:swarm-done', { usage: child });
  send(0, 'agent:info', { provider: 'two', model: 'later' });
  send(1, 'agent:info', { provider: 'one', model: 'shared' });
  send(1, 'agent:usage', main);
  send(1, 'agent:usage', { ...main, cache_reported: false });
  send(1, 'subagent:done', { usage: { ...child, estimatedRequests: 1, input: 999 } });
  send(1, 'subagent:done', { workflow: true, usage: { ...child, estimatedRequests: 1 } });
  send(1, 'subagent:done', { tokensUsed: 400 });
  send(1, 'agent:usage', { prompt_tokens: -1, completion_tokens: 9 });
  send(3, 'agent:usage', main);
  assert.deepEqual(await api(url + '?sessionId=' + other), { projectId, tasks: [], members: [
    { id: a, main: { input: 24, output: 6, cached: 4 }, subagent: { input: 8, output: 2, cached: 3 }, workflow: { input: 8, output: 2, cached: 0 }, partial: false },
    { id: b, main: { input: 24, output: 6, cached: null, cachedMin: 4 }, subagent: null, workflow: null, partial: true, reasons: ['estimated','invalid'] },
    { id: c, main: null, subagent: null, workflow: null, partial: false },
  ], models: [
    { provider: 'one', model: 'shared', input: 36, output: 9, cached: null, cachedMin: 8 },
    { provider: 'two', model: 'shared', input: 12, output: 3, cached: 0 },
    { provider: null, model: null, input: 16, output: 4, cached: 3 },
  ] });
  await api('/api/projects', { action: 'members', id: projectId, remove: [a] });
  assert.deepEqual((await api(url)).members.map(m => m.id), [b,c]);
});

test('cross-member model totals keep the safe boundary and stay omitted after overflow', async t => {
  const e = env();
  t.after(() => fs.rmSync(e.dir, { recursive: true, force: true }));
  const { projectUsage } = e.load('src/services/project-usage.ts');
  const max = Number.MAX_SAFE_INTEGER;
  function frame(source, prompt_tokens, model = 'shared') {
    const meta = { source, name: 'agent:usage', usageModel: { provider: 'one', model } };
    return `data: ${JSON.stringify({ meta, payload: { prompt_tokens, completion_tokens: 0 } })}\n\n`;
  }
  const replay = [frame('b', 1)];
  const sessions = new Map([['a', { replay: [frame('a', max - 1)] }], ['b', { replay }]]);
  const read = () => projectUsage(['a', 'b'], sessions, e.dir, { projectId: 'p' });
  const safe = await read();
  assert.equal(safe.models[0].input, max);
  assert.equal(safe.members[1].partial, false);
  replay.push(frame('b', 2), frame('b', 1), frame('b', 3, 'other'));
  const result = await read();
  assert.deepEqual(Array.from(result.models, m => [m.model, m.input]), [['other', 3]]);
  assert.deepEqual(Array.from(result.members, m => [m.main.input, m.partial]), [[max - 1, false], [7, true]]);
});

test('project usage keeps reasoning inside output and cache reads inside input across mixed history',async t=>{
  const e=env();t.after(()=>fs.rmSync(e.dir,{recursive:true,force:true}));
  const {projectUsage}=e.load('src/services/project-usage.ts');
  const usageModel={provider:'antigravity',model:'auto'};
  const replay=[];
  const emit=(name,payload)=>replay.push(`id: ${replay.length+1}\ndata: ${JSON.stringify({meta:{name,source:'a',usageModel},payload})}\n\n`);
  const read=async()=>JSON.parse(JSON.stringify(await projectUsage(['a'],new Map([['a',{replay}]]),e.dir,{projectId:'p',collaboration:{}})));
  emit('agent:usage',{...main,reasoning_tokens:2,cache_write_tokens:1});
  emit('subagent:done',{usageModel,cacheReported:true,usage:{...child,reasoning:1,cacheWrite:0}});
  const first=await read();
  assert.deepEqual(first.models[0],{...usageModel,input:20,output:5,cached:7,reasoning:3,cacheWrite:1});
  emit('agent:usage',main);
  const next=await read();
  assert.deepEqual(next.models[0],{...usageModel,input:32,output:8,cached:11,reasoningMin:3,cacheWriteMin:1});
});

test('mixed cache reports preserve only observed hits across buckets, models and bound tasks', async t => {
  const e = env();
  t.after(() => fs.rmSync(e.dir, { recursive: true, force: true }));
  const { projectUsage } = e.load('src/services/project-usage.ts');
  const collaboration = { get: id => ({ id, projectId: 'p', sourceId: 'a', recipientId: 'b', startedAt: 1 }) };
  const replay = [];
  function send(name, payload, taskId) {
    const meta = { name, source: 'b', usageBinding: taskId && { projectId: 'p', taskId } };
    replay.push(`id: ${replay.length + 1}\ndata: ${JSON.stringify({ meta, payload })}\n\n`);
  }
  const read = async () => JSON.parse(JSON.stringify(await projectUsage(['a','b','b'],
    new Map([['b', { replay }]]), e.dir, { projectId: 'p', collaboration })));
  const done = (usage, flags = {}) => send('subagent:done', { usage, tokensUsed: 999, ...flags });
  done({ ...child, cached: 0 });
  done({ ...child, requests: 2, cached: 0 }, { cacheReported: false });
  assert.deepEqual((await read()).members[1].subagent, { input: 16, output: 4, cached: null });
  done({ ...child, cached: 0 }, { cacheReported: true });
  assert.deepEqual((await read()).members[1].subagent, { input: 24, output: 6, cached: null, cachedMin: 0 });
  done({ ...child, requests: 2 });
  done({ ...child, requests: 3 }, { cacheReported: false });
  done(child);
  done({ ...child, requests: 2 }, { workflow: true, cacheReported: false });
  send('subagent:usage', main);
  send('subagent:swarm-done', { usage: child });
  send('agent:usage', { ...main, cache_reported: false }, 'mixed');
  send('agent:usage', main, 'mixed');
  send('agent:usage', main, 'mixed');
  send('agent:usage', { ...main, cache_reported: false }, 'unknown');
  const result = await read();
  assert.deepEqual(result.members[1], { id: 'b', partial: false,
    main: { input: 48, output: 12, cached: null, cachedMin: 8 },
    subagent: { input: 48, output: 12, cached: null, cachedMin: 9 },
    workflow: { input: 8, output: 2, cached: null, cachedMin: 3 } });
  assert.deepEqual(result.models, [{ provider: null, model: null, input: 104, output: 26, cached: null, cachedMin: 20 }]);
  assert.deepEqual(result.tasks, [
    { taskId: 'mixed', memberId: 'b', input: 36, output: 9, cached: null, cachedMin: 8 },
    { taskId: 'unknown', memberId: 'b', input: 12, output: 3, cached: null },
  ]);
  done({ ...child, requests: 2, cached: 9 });
  const invalid = (await read()).members[1];
  assert.equal(invalid.partial, true);
  assert.equal(invalid.subagent.cachedMin, 9);
});

test('ledger deduplicates live and disk, keeps pre-compaction usage and removes deleted members', async t => {
  const e = env();
  t.after(() => fs.rmSync(e.dir, { recursive:true, force:true }));
  const {projectUsage, recordUsageFrame, deleteUsageLedger} = e.load('src/services/project-usage.ts');
  const frame = `id: 73\ndata: ${JSON.stringify({meta:{name:'subagent:done',source:'a'},payload:{subagentId:'x',usageModel:{provider:'demo',model:'actual'},usage:{input:123,output:4,cached:0,requests:1,estimatedRequests:0}}})}\n\n`;
  const read = session => projectUsage(['a'],new Map([['a',session]]),e.dir,{projectId:'p'});
  for (let i=0;i<2;i++) recordUsageFrame(e.dir,'a',frame);
  // The old projection did not include details. Reprojecting them must not double the charge.
  recordUsageFrame(e.dir,'a',frame.replace('"input":123', '"input":123,"reasoning":2,"cacheWrite":1'));
  const start = 'id: 72\ndata: {"meta":{"source":"a","name":"subagent:started"},"payload":{"subagentId":"x"}}\n\n';
  const live = await read({replay:[start,frame]});
  assert.equal(live.members[0].partial,false);
  const resumed = await read({replay:[start,frame,start.replace('72','74')]});
  assert.ok(resumed.members[0].reasons.includes('pending'));
  assert.equal(live.models[0].model,'actual');
  assert.equal(live.members[0].subagent.input,123);
  const file = path.join(e.dir,'a.replay.jsonl');
  fs.writeFileSync(file,frame);
  assert.equal((await read({_needsRestore:true})).members[0].subagent.input,123);
  fs.writeFileSync(file,'data: {"meta":{"name":"hub:compaction-marker"}}\n\n');
  assert.equal((await read({_needsRestore:true})).members[0].subagent.input,123);
  deleteUsageLedger(e.dir,'a');
  assert.equal((await read({replay:[]})).members[0].subagent,null);
});

test('live replay keeps usage beyond the former member and project UTF-8 limits', async t => {
  const e = env();
  t.after(() => fs.rmSync(e.dir, { recursive: true, force: true }));
  const { projectUsage } = e.load('src/services/project-usage.ts');
  const frame = `data: {"meta":{"name":"agent:text"},"payload":"${'中文'.repeat(10000)}"}\n\n`;
  const replay = Array(Math.floor(16 * 1024 * 1024 / Buffer.byteLength(frame))).fill(frame);
  const usage = `data: ${JSON.stringify({ meta: { name: 'agent:usage' }, payload: main })}\n\n`;
  const sessions = new Map(['a','b','c','d'].map(id => [id, { replay }]));
  sessions.set('a', { replay: [...replay, frame, usage] });
  sessions.set('e', { replay: [frame, frame, frame, frame, usage] });
  const result = await projectUsage([...sessions.keys()], sessions, e.dir, { projectId: 'p' });
  assert.deepEqual(Array.from(result.members, m => [m.partial, m.main && {...m.main}]), [
    [false, {input:12,output:3,cached:4}], [false, null], [false, null], [false, null], [false, {input:12,output:3,cached:4}],
  ]);
});

test('lazy projection respects commit boundary, limits, malformed data and membership change', async t => {
  const e = env();
  t.after(() => fs.rmSync(e.dir, { recursive: true, force: true }));
  const { handleProjectRequest } = e.load('src/transport/project-http.ts');
  const ids = ['lazy','bad','large','missing'];
  const sessions = new Map(ids.slice(0,3).map(id => [id, { id, _needsRestore: true, replay: [] }]));
  const frame = [undefined, { provider: 'old', model: 'saved' }].map((usageModel, i) =>
    `id: ${i+1}\ndata: ${JSON.stringify({meta:{name:'agent:usage',source:'lazy',usageModel},payload:main})}\n\n`).join('');
  const checkpoint = { leaf: null, bytes: Buffer.byteLength(frame), sha256: createHash('sha256').update(frame).digest('hex') };
  for (const id of ['lazy','bad']) {
    fs.writeFileSync(path.join(e.dir, id + '.replay.jsonl'), (id === 'bad' ? 'private' : frame) + frame);
    fs.writeFileSync(path.join(e.dir, id + '.replay-state.json'), JSON.stringify(checkpoint));
  }
  const large = path.join(e.dir, 'large.replay.jsonl');
  fs.writeFileSync(large, frame); fs.truncateSync(large, 17 * 1024 * 1024);
  let reads = 0;
  const runtime = { sessions, worktreesDirectory: path.join(e.dir, 'worktrees'), projects: { list: () => [{id:'p', sessionIds: ++reads === 4 ? [] : ids}] } };
  const request = async () => {
    const res = new harness.Res();
    await handleProjectRequest({ method:'GET', url:'/api/projects/p/usage' }, res, runtime);
    return res;
  };
  Object.assign(sessions.get('lazy'), { provider: 'current', model: 'not-historical' });
  const response = await request();
  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.json().models, [
    { provider: null, model: null, input: 12, output: 3, cached: 4 },
    { provider: 'old', model: 'saved', input: 12, output: 3, cached: 4 },
  ]);
  assert.deepEqual(response.json().members, [
    { id:'lazy', main:{input:24,output:6,cached:8}, subagent:null, workflow:null, partial:false },
    ...ids.slice(1).map(id => ({ id, main:null, subagent:null, workflow:null, partial:true, reasons:[id === 'missing' ? 'unavailable' : 'invalid'] })),
  ]);
  assert.equal((await request()).statusCode, 409);
  assert.equal(sessions.get('lazy')._needsRestore, true);
});
