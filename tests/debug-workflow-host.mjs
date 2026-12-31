import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

const modules = process.env.DEBUG_WORKFLOW_TEST_DIST
  ? pathToFileURL(path.resolve(process.env.DEBUG_WORKFLOW_TEST_DIST) + path.sep)
  : new URL('../dist/workflows/', import.meta.url);
const { createDebugWorkflowTool, runRestrictedDebugTests } = await import(new URL('debug-tool.js', modules));

const input = { action: 'start', goal: 'Check synthetic functionality', scopes: ['src'], tests: ['tests/small.test.mjs'], rounds: 2 };
const finding = { path: 'src/demo.js', summary: 'fixture issue', evidence: 'fixture mismatch' };
const execute = async (tool, args = input, signal) => JSON.parse((await tool.execute(args, undefined, signal && { signal })).content);
const clean = { status: 'clean', rounds: 1 };
const sha = text => createHash('sha256').update(text).digest('hex');
const success = (...ids) => ({ passed:true, summary:'Synthetic independent test result',
  receipt:{ exitCode:0, cases:new Map(ids.map(id=>[id,{state:'pass'}])) } });
function fixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-workflow-host-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'src'));
  fs.mkdirSync(path.join(root, 'tests'));
  fs.writeFileSync(path.join(root, finding.path), 'export const example = true;\n');
  fs.writeFileSync(path.join(root, input.tests[0]), "import test from 'node:test';\ntest('fixture', () => {});\n");
  const verdicts = [];
  const host = { session: 'session-fixture', cwd: () => root, model: () => 'fixture/model', mayInvoke: () => true,
    catalog: async () => ({ currentId: 'session-fixture', currentProjectId: 'project-fixture',
      projects: [{ id: 'project-fixture', cwd: root, sessionIds: ['session-fixture'] }] }),
    approve: async preview => { verdicts.push(preview); return true; },
    runChild: async () => JSON.stringify({ findings: [finding] }),
    test: async () => success('fixture'),
  };
  return { host, root, verdicts };
}
const dispatch = (hooks, options, phase, input, id = phase) => hooks.stage({ id, phase, round: 1, input }, options.signal);
const checkpoint = async (hooks, options, phase, input, id = phase) => {
  const value = await dispatch(hooks, options, phase, input, id);
  options.onCheckpoint(id, value);
  return value;
};

test('an unresolved fix reports its scope and reason without replaying the stage on status', async t => {
  const {host}=fixture(t);
  let calls=0;
  host.runChild=async()=>{calls++;return {fixed:false,summary:'missing fixture'};};
  const {tool}=createDebugWorkflowTool(host,async (_,hooks,options)=>{
    await checkpoint(hooks,options,'fix',{finding});
    return {status:'unresolved',rounds:1,reason:'a confirmed finding was not fixed'};
  });
  const result=await execute(tool);
  assert.deepEqual(result.unresolvedFix,{path:finding.path,issue:finding.summary,report:'missing fixture'},JSON.stringify(result));
  assert.deepEqual((await execute(tool,{action:'status',runId:result.runId})).unresolvedFix,result.unresolvedFix);
  assert.equal(calls,1);
});

test('explicit debug extension covers only one resume, never a new start', async t => {
  const {host}=fixture(t);
  let asks=0;
  host.approveDebug=async (_,signal,grant)=>{ if (++asks===1) grant(); return true; };
  const {tool}=createDebugWorkflowTool(host,async()=>({status:'unresolved',rounds:1,reason:'fixture'}));
  const {runId}=await execute(tool);
  const resume={action:'resume',runId};
  await execute(tool);
  assert.equal(asks,2);
  await execute(tool,resume);
  assert.equal(asks,2);
  await execute(tool,resume);
  assert.equal(asks,3);
  await execute(tool,resume);
  assert.equal(asks,4);
});

test('post-approval project validation cannot extend the ten-minute resume grant', async t => {
  const {host}=fixture(t);
  let now=Date.now(), asks=0, starts=0, validating=false;
  const approvedAt=now, catalog=host.catalog;
  t.mock.method(Date,'now',()=>now);
  host.approveDebug=async (_,signal,grant)=>{
    if (++asks!==1) return false;
    grant(); validating=true; return true;
  };
  host.catalog=async()=>{
    if (validating) { now+=1000; validating=false; }
    return catalog();
  };
  const {tool}=createDebugWorkflowTool(host,async()=>{
    starts++; return {status:'unresolved',rounds:1,reason:'fixture'};
  });
  const {runId}=await execute(tool);
  assert.equal(starts,1);
  now=approvedAt+600_000;
  const resumed=await execute(tool,{action:'resume',runId});
  assert.deepEqual({asks,starts,state:resumed.state},{asks:2,starts:1,state:'denied'});
});

test('denial and project changes during approval do not start the runner', async t => {
  const { host, verdicts } = fixture(t);
  let ran = 0;
  const { tool } = createDebugWorkflowTool(host, async () => { ran++; return clean; });
  const approve = host.approve;
  host.approve = async preview => { await approve(preview); return false; };
  assert.deepEqual(await execute(tool), { state: 'denied' });
  assert.equal(verdicts[0].manualOnly, true);
  assert.equal(verdicts[0].scope, 'once');
  assert.match(JSON.stringify(verdicts[0]), /tests\/small.test.mjs/);
  host.approve = async () => { host.model = () => 'different-provider/model'; return true; };
  assert.match((await execute(tool)).reason, /changed/);
  assert.equal(ran, 0);
});

test('real runner and host launch four verifiers for sixteen decisions, then fix serially and recheck', { timeout: 10_000 }, async t => {
  const { host, root, verdicts } = fixture(t);
  const files = Array.from({ length: 4 }, (_, i) => `src/fixture${i}.js`);
  for (const file of files) fs.writeFileSync(path.join(root, file), '// synthetic fixture\n');
  const launches = [], decided = new Map(), fixes = [], scans = [], tests = [];
  let fixing = false;
  host.runChild = async (task, stage, signal) => {
    const payload = JSON.parse(task.split('\n')[1]);
    assert.equal(verdicts.length, 1, 'host approval precedes every child');
    assert.equal(payload.scope, stage.scope);
    if (stage.phase === 'scan') {
      scans.push(stage.scope);
      return { findings: tests.length ? [] : Array.from({ length: 4 }, (_, i) => ({
        path: stage.scope, summary: `Issue ${i}`, evidence: `Observation ${i}`,
      })) };
    }
    if (stage.phase === 'verify') {
      launches.push(stage.scope);
      assert.equal(scans.length, 4, 'all independent scans finish first');
      assert.equal(payload.findings.length, 4);
      const receipts = payload.findings.map(({ id, path: file, summary }, i) => {
        assert.equal(file, stage.scope);
        assert(!decided.has(id));
        const confirmed = i % 2 === 0, evidence = `Independent check: ${file} ${summary}`;
        decided.set(id, { id, confirmed, evidence });
        return { id, confirmed, evidence };
      });
      assert.equal(await stage.guard('read_file', {}, signal), path.join(root, stage.scope));
      await assert.rejects(stage.guard('read_file', { path: files.find(f => f !== stage.scope) }, signal), /outside/);
      await assert.rejects(stage.guard('edit_file', { path: stage.scope }, signal), /not authorized/);
      const normalized = stage.normalizeOutput({ verdicts: receipts.slice().reverse() });
      assert.deepEqual(normalized.verdicts, receipts);
      return { verdicts: receipts.reverse() }; // The host must normalize the returned value as well.
    }
    assert.equal(stage.phase, 'fix');
    assert.equal(decided.size, 16, 'validate all decisions before any repair');
    assert(!fixing, 'fixes must not overlap');
    fixing = true;
    await new Promise(resolve => setImmediate(resolve));
    fixes.push(stage.finding.evidence);
    fixing = false;
    return { fixed: true, summary: 'Synthetic repair receipt' };
  };
  host.test = async (_root, approved) => {
    assert(!fixing);
    assert.equal(fixes.length, tests.length ? 8 : 0);
    tests.push([...approved]);
    return success('fixture');
  };
  const { tool } = createDebugWorkflowTool(host);
  const result = await execute(tool, { ...input, scopes: files });
  assert.equal(result.state, 'clean', JSON.stringify(result));
  assert.equal(result.rounds, 2);
  assert.deepEqual(launches.slice().sort(), files);
  assert.equal(decided.size, 16);
  assert.deepEqual(fixes, files.flatMap(file => [0, 2].map(i => `Independent check: ${file} Issue ${i}`)));
  assert.deepEqual(scans.slice(0, 4).sort(), files);
  assert.deepEqual(scans.slice(4).sort(), files);
  assert.deepEqual(tests, [input.tests, input.tests, input.tests]); // one baseline, two round checks
  assert.equal(result.testEvidence.observations[0].stage, 'baseline');
});

for (const [label, corrupt] of [
  ['missing', verdicts => verdicts.slice(1)],
  ['duplicate', verdicts => [verdicts[0], verdicts[0]]],
  ['unknown', verdicts => [verdicts[0], { ...verdicts[1], id: 'f99' }]],
  ['malformed', verdicts => [verdicts[0], { ...verdicts[1], evidence: ' ' }]],
]) test(`host rejects ${label} verification verdicts before checkpoint, fixes or tests`, async t => {
  const { host } = fixture(t);
  host.runChild = async (_task, stage) => {
    const output = { verdicts: corrupt(stage.input.findings.map(({ id }) => ({ id, confirmed: true, evidence: 'Observation' }))) };
    assert.throws(() => stage.normalizeOutput(output));
    return output;
  };
  let saved = false;
  const { tool } = createDebugWorkflowTool(host, async (_input, hooks, options) => {
    await checkpoint(hooks, options, 'verify', { goal: input.goal,
      findings: [{ id: 'f0', ...finding }, { id: 'f1', ...finding, summary: 'Another issue' }] }, '1:verify:100');
    saved = true;
    return clean;
  });
  const result = await execute(tool);
  assert.equal(result.state, 'interrupted');
  assert.match(result.reason, /Invalid/);
  assert.equal(saved, false);
  assert.deepEqual(result.needsManualReview, []);
});

test('stage overrides reject malformed or unavailable selections and are start-only', async t => {
  const { host, verdicts } = fixture(t);
  host.resolveAgent = ({ role, model }) => {
    if (role !== undefined) throw Error('Unavailable saved role');
    if (model !== 'listed') throw Error('Unlisted stage model');
    return { model, isCurrent: () => true };
  };
  const { tool } = createDebugWorkflowTool(host, async () => assert.fail('workflow dispatched'));
  for (const agents of [null, [], { test: {} }, { scan: [] }, { scan: { profile: {} } },
    { scan: { role: ' ' } }, { fix: { model: 'bad\nmodel' } }, { verify: { model: 1 } },
    { scan: { role: 'missing' } }, { scan: { model: 'missing' } }]) {
    assert.equal((await execute(tool, { ...input, agents })).state, 'rejected', JSON.stringify(agents));
  }
  for (const action of ['resume', 'status']) {
    assert.match((await execute(tool, { action, runId: 'fixture', agents: {} })).reason, /Unexpected/);
  }
  assert.deepEqual(verdicts, []);
});

test('approved stage bindings reject stale models and role replacement before using receipts', async t => {
  const { host, verdicts } = fixture(t);
  const args = { ...input, agents: { scan: { role: 'Reader', model: 'listed' } } };
  let listed = true, revision = 'private-original', launches = 0, runnerCalls = 0;
  host.resolveAgent = ({ role, model }, project) => {
    assert.equal(project, 'project-fixture');
    const saved = revision;
    return { role, model, isCurrent: () => revision === saved && listed };
  };
  const approve = host.approve;
  host.approve = async preview => { await approve(preview); listed = false; return true; };
  const { tool } = createDebugWorkflowTool(host, async (_input, hooks, options) => {
    runnerCalls++;
    await checkpoint(hooks, options, 'scan', { scope: 'src' });
    assert.fail('stale child result was accepted');
  });
  assert.match((await execute(tool, args)).reason, /role or model changed/);
  assert.equal(runnerCalls, 0);
  assert.match(JSON.stringify(verdicts[0]), /Reader.*listed/);
  assert.doesNotMatch(JSON.stringify(verdicts[0]), /private-original|isCurrent/);

  listed = true;
  host.approve = approve;
  host.runChild = async (_task, stage, signal) => {
    launches++;
    assert.equal(stage.agent.model, 'listed');
    await stage.validate(signal); // The bridge also performs this check after waiting for a slot.
    revision = 'replacement';
    return '{"findings":[]}';
  };
  const stopped = await execute(tool, args);
  assert.equal(stopped.state, 'interrupted');
  assert.match(stopped.reason, /role or model changed/);
  assert.match((await execute(tool, { action: 'resume', runId: stopped.runId })).reason, /role or model changed/);
  assert.equal(runnerCalls, 1);
  assert.equal(launches, 1);
  assert.equal(verdicts.length, 2);
});

test('unavailable test runtime rejects before approval or dispatch', async t => {
  const { host, verdicts } = fixture(t);
  host.preflight = async () => 'No restricted test runtime';
  const { tool } = createDebugWorkflowTool(host, async () => { assert.fail('workflow dispatched'); });
  assert.equal((await execute(tool)).reason, 'No restricted test runtime');
  assert.deepEqual(verdicts, []);
});

test('only approved files reach stage tools, and clean status requires the host test result', async t => {
  const { host, root } = fixture(t);
  host.runChild = async (_task, stage, signal) => {
    assert.equal(await stage.guard('read_file', { path: finding.path }, signal), path.join(root, finding.path));
    await assert.rejects(stage.guard('grep', { path: 'src' }, signal), /outside/);
    await assert.rejects(stage.guard('glob', { path: 'src', pattern: '../*.js' }, signal), /relative/);
    await assert.rejects(stage.guard('workflow_debug', { path: finding.path }, signal), /authorized/);
    await assert.rejects(stage.guard('write_file', { path: input.tests[0] }, signal), /authorized/);
    return '{"findings":[]}';
  };
  const runner = async (_input, hooks, options) => {
    await checkpoint(hooks, options, 'scan', { scope: 'src' });
    await checkpoint(hooks, options, 'test', {});
    return clean;
  };
  host.test = async () => ({ passed: false, summary: 'No test passed' });
  const { tool } = createDebugWorkflowTool(host, runner);
  const missing=await execute(tool);
  assert.deepEqual(missing.lastTest, { passed: false, summary: 'No test passed' });
  assert.deepEqual(missing.needsManualReview,['test']);
  assert.match((await execute(tool,{action:'resume',runId:missing.runId})).reason,/manual/);
  host.test = async () => ({ passed: true, summary: 'Unsubstantiated pass' });
  assert.equal((await execute(tool)).state,'unresolved');
  host.test = async () => success('fixture');
  const outcome = await execute(tool);
  assert.equal(outcome.state, 'clean');
  assert.equal((await execute(tool, { action: 'status', runId: outcome.runId })).state, 'clean');
});

test('clean resume with default roles revalidates the binding before returning cached success', async t => {
  const { host, root, verdicts } = fixture(t);
  let runs = 0;
  const { tool } = createDebugWorkflowTool(host, async (_input, hooks, options) => {
    runs++;
    await checkpoint(hooks, options, 'test', {});
    return clean;
  });
  const started = await execute(tool);
  assert.equal(started.state, 'clean');
  const resume = { action: 'resume', runId: started.runId };
  assert.deepEqual(await execute(tool, resume), started);
  // A concurrent call must not label an unvalidated receipt clean or stale.
  const first = execute(tool, resume);
  const busy = await execute(tool, resume);
  assert.equal(busy.state, 'rejected');
  assert.equal(busy.status, undefined);
  assert.deepEqual(await first, started);

  const model = host.model;
  host.model = () => 'other/model';
  assert.match((await execute(tool, resume)).reason, /changed/);
  host.model = model;
  fs.appendFileSync(path.join(root, input.tests[0]), '\n// changed test bytes\n');
  const rejected = await tool.execute(resume);
  assert.equal(rejected.isError, true);
  assert.match(JSON.parse(rejected.content).reason, /changed/);
  const status = await execute(tool, {action:'status'});
  assert.equal(status.state, 'stale');
  assert.equal(status.lastTest, undefined);
  assert.equal(runs, 1);
  assert.equal(verdicts.length, 1);
});

test('unsettled fix cannot be repeated; checkpointed read-only steps can resume only after approval', async t => {
  const { host, verdicts } = fixture(t);
  const parent = new AbortController();
  let enter;
  const entered = new Promise(resolve => { enter = resolve; });
  host.runChild = async (_task, stage, signal) => {
    if (stage.phase !== 'fix') return JSON.stringify({ findings: [finding] });
    await assert.rejects(stage.guard('edit_file', { path: input.tests[0] }, signal), /outside/);
    enter(); await once(signal, 'abort'); return '{"fixed":true,"summary":"late"}';
  };
  const damaged = createDebugWorkflowTool(host, async (_input, hooks, options) => {
    await checkpoint(hooks, options, 'scan', { scope: 'src' });
    await dispatch(hooks, options, 'fix', { finding });
    return clean;
  });
  const pending = execute(damaged.tool, input, parent.signal);
  await entered; parent.abort();
  const stopped = await pending;
  assert.equal(stopped.state, 'interrupted');
  assert.deepEqual(stopped.needsManualReview, ['fix']);
  assert.match((await execute(damaged.tool, { action: 'resume', runId: stopped.runId })).reason, /manual/);
  assert.equal(verdicts.length, 1);

  let resumes = 0;
  const safe = createDebugWorkflowTool(host, async (_input, hooks, options) => {
    if (resumes++ === 0) { await checkpoint(hooks, options, 'scan', { scope: 'src' }); throw Error('read-only interruption'); }
    assert.deepEqual(options.completed.scan, { findings: [finding] });
    await checkpoint(hooks, options, 'test', {});
    return clean;
  });
  const paused = await execute(safe.tool);
  assert.equal(paused.state, 'interrupted');
  assert.equal((await execute(safe.tool, { action: 'resume', runId: paused.runId })).state, 'clean');
  assert.equal(verdicts.length, 3);
  safe.close();
  assert.equal((await execute(safe.tool, { action: 'status', runId: paused.runId })).state, 'rejected');
});

for (const writeDispatched of [false, true]) test(`stopped fix records uncertainty only after trusted write dispatch (${writeDispatched})`, async t => {
  const {host} = fixture(t);
  const parent = new AbortController();
  const entered = Promise.withResolvers();
  host.tracksWriteDispatch = true;
  host.runChild = async (_task, stage, signal) => {
    if (writeDispatched) stage.beforeWrite(signal);
    entered.resolve(stage);
    await once(signal, 'abort');
    return {fixed: true, summary: 'late'};
  };
  const {tool} = createDebugWorkflowTool(host, async (_input, hooks, options) => {
    await dispatch(hooks, options, 'fix', {finding});
    return clean;
  });
  const run = execute(tool,input,parent.signal);
  const stage = await entered.promise;
  parent.abort();
  const stopped = await run;
  assert.equal(stopped.state,'interrupted');
  assert.equal((await execute(tool,{action:'status'})).runId,stopped.runId);
  assert.deepEqual(stopped.needsManualReview,writeDispatched ? ['fix'] : []);
  assert.throws(() => stage.beforeWrite(new AbortController().signal));
});

test('a passing test cannot certify bytes that changed while it was running', async t => {
  const {host,root} = fixture(t);
  host.test = async () => {
    fs.appendFileSync(path.join(root,input.tests[0]),'\n// changed while running\n');
    return {passed:true,summary:'old bytes passed'};
  };
  const {tool} = createDebugWorkflowTool(host,async (_input,hooks,options) => {
    await checkpoint(hooks,options,'test',{});
    return clean;
  });
  const out = await execute(tool);
  assert.equal(out.state,'interrupted');
  assert.match(out.reason,/changed/);
});

test('clean receipts expire on in-place edits to a file scope or an inspected file; in-flight edits cannot pass', async t=>{
  for (const mode of ['scope','inspected','during']) {
    const {host,root}=fixture(t);
    const change=()=>fs.writeFileSync(path.join(root,finding.path),'export const example = false;\n');
    host.runChild=async(_,stage,signal)=>{
      if (mode==='inspected') await stage.guard('read_file',{path:finding.path},signal);
      return {findings:[]};
    };
    host.test=async()=>{if(mode==='during') change();return success('fixture');};
    const {tool}=createDebugWorkflowTool(host,async({scopes},hooks,options)=>{
      await checkpoint(hooks,options,'scan',{scope:scopes[0]});
      await checkpoint(hooks,options,'test',{});
      return clean;
    });
    const outcome=await execute(tool,{...input,scopes:mode==='inspected'?['src']:[finding.path]});
    if (mode==='during') {
      assert.equal(outcome.state,'interrupted');
      assert.deepEqual(outcome.needsManualReview,['test']);
    } else {
      assert.equal(outcome.state,'clean');
      assert.equal(outcome.testEvidence.observations.length,1);
      change();
      for(const action of ['status','resume']) assert.equal((await execute(tool,{action,runId:outcome.runId})).state,'stale');
    }
  }
});

test('invalid whitespace, excess scope count and linked test paths fail before approval', async t => {
  const { host, root, verdicts } = fixture(t);
  const { tool } = createDebugWorkflowTool(host, async () => { throw Error('must not start'); });
  fs.symlinkSync(path.join(root, input.tests[0]), path.join(root, 'tests/link.test.mjs'));
  for (const invalid of [ { scopes: [' src'] }, { scopes: ['a','b','c','d','e'] }, { tests: ['tests/link.test.mjs'] }, { tests: ['-test.test.mjs'] } ]) {
    const reply = await execute(tool, { ...input, ...invalid });
    assert.equal(reply.state, 'rejected');
  }
  assert.deepEqual(verdicts, []);
});

test('external test comparison is pinned, data-only and never an acceptance decision', async t => {
  const {host,root,verdicts}=fixture(t);
  let launches=0;
  host.preflight=host.test=host.runChild=async()=>{launches++; throw Error('unexpected launch');};
  const {tool}=createDebugWorkflowTool(host, async()=>{launches++; throw Error('no script allowed');});
  const packetPath='tests/results.json', file=path.join(root,packetPath);
  const args = pair => {
    const text=typeof pair === 'string' ? pair : JSON.stringify(pair);
    fs.writeFileSync(file,text);
    return {action:'compare',packet:{path:packetPath,sha256:sha(text)}};
  };
  const fail=id=>[id,'fail',sha('reason')];
  const sample=(version,rows)=>[version,sha('suite'),sha('environment+inputs'),1,rows];
  const a=sample('v1',[fail('a'),fail('b'),fail('private case'),['c','pass'],['lost','pass']]);
  const b=sample('v2',[['a','pass'],['b','fail',sha('other')],fail('private case'),fail('c'),['new','skip']]);
  const input=args([a,b]);
  const outcome=await execute(tool,input);
  assert.equal(outcome.state,'compared');
  assert.equal(outcome.acceptance,'not_evaluated');
  assert.equal(outcome.baseline.fail,outcome.candidate.fail);
  for (const key of ['missing','added','newFailure','changedFailure','recurringFailure','nowPassing','unverified']) assert.equal(outcome.delta[key],1,key);
  assert.equal(verdicts[0].manualOnly,true);
  assert.equal(verdicts[0].scope,'once');
  assert.doesNotMatch(JSON.stringify([outcome,verdicts]),/private case/);
  const allOld=await execute(tool,args([a,a]));
  assert.equal(allOld.delta.recurringFailure,3);
  assert.equal(allOld.acceptance,'not_evaluated');
  assert.deepEqual(allOld.blockers,['nonzero_exit','failed']);
  assert.deepEqual(outcome.blockers,['nonzero_exit','failed','incomplete','missing']);
  const otherInputs=await execute(tool,args([a,['v3',sha('suite'),sha('different input'),0,[['a','pass']]]]));
  assert.equal(otherInputs.comparable,false);
  assert.equal(otherInputs.sameSuite,true);
  assert.equal(otherInputs.delta,undefined);
  const other=await execute(tool,args([a,['v3',sha('new suite'),...b.slice(2)]]));
  assert.equal(other.state,'incomparable');
  assert.equal(other.delta,undefined);
  assert.equal((await execute(tool,args([a,sample('v3',[fail('x'),fail('x')])]))).state,'rejected');
  const passing=sample('v3',[['a','pass']]);
  const underflow=JSON.stringify([a,passing]).replace(',1,[["a","pass"]]',',1e-400,[["a","pass"]]');
  assert.equal((await execute(tool,args(underflow))).state,'rejected');
  assert.equal((await execute(tool,args([a,sample('v3',[['x','fail']])]))).state,'rejected');
  assert.match((await execute(tool,input)).reason,/SHA-256/);
  assert.equal((await execute(tool,{...input,goal:'mix'})).state,'rejected');
  fs.unlinkSync(file);
  host.approve=async()=>false;
  assert.equal((await execute(tool,input)).state,'denied','no file read before approval');
  assert.equal(launches,0);
});

test('lost cases cannot be replaced by an equal count, and status never reruns tests', async t=>{
  const {host}=fixture(t);
  let calls=0;
  host.test=async()=>++calls===1 ? success('A','B') : success('A','C');
  host.runChild=async()=>({fixed:true,summary:'fixture'});
  const {tool}=createDebugWorkflowTool(host,async(_,hooks,options)=>{
    await checkpoint(hooks,options,'fix',{finding});
    await checkpoint(hooks,options,'test',{});
    return clean;
  });
  const outcome=await execute(tool);
  assert.equal(outcome.state,'unresolved');
  assert.equal(outcome.lastTest.passed,false);
  const {delta}=outcome.testEvidence.observations[1];
  assert.equal(delta.missing,1);
  assert.equal(delta.added,1);
  assert.deepEqual((await execute(tool,{action:'status'})).testEvidence,outcome.testEvidence);
  assert.equal(calls,2);
});

test('an interrupted scan cannot be reused against a later source revision before the first test', async t=>{
  const {host,root,verdicts}=fixture(t);
  let visits=0;
  host.runChild=async (_,stage,signal)=>{
    await stage.guard('read_file',{path:finding.path},signal);
    return {findings:[]};
  };
  const {tool}=createDebugWorkflowTool(host,async (_,hooks,options)=>{
    if (!visits++) { await checkpoint(hooks,options,'scan',{scope:'src'}); throw Error('interrupted'); }
    await checkpoint(hooks,options,'test',{});
    return clean;
  });
  const stopped=await execute(tool);
  assert.equal(stopped.state,'interrupted');
  fs.appendFileSync(path.join(root,finding.path),'// new revision');
  const attempt=await execute(tool,{action:'resume',runId:stopped.runId});
  assert.match(attempt.reason,/source changed/i);
  assert.equal(visits,1);
  assert.equal(verdicts.length,1);
});

test('a failed suite contradicting a successful summary is not a pass', async ()=>{
  const {nodeTestResult}=await import(new URL('test-evidence.js',modules));
  const file=input.tests[0];
  const lines=[[file,1,'suite',sha('suite'),'fail',sha('setup')],[file,2,'test',sha('test'),'pass'],
    [true,{tests:1,suites:1,passed:1,failed:0,skipped:0,cancelled:0,todo:0}]];
  assert.equal(nodeTestResult(Buffer.from(lines.map(line=>JSON.stringify(line)).join('\n')),0,[file]).passed,false);
});

test('an interrupted baseline blocks repairs, replay and unapproved work', async t=>{
  const {host}=fixture(t);
  let calls=0, fixes=0;
  host.test=async()=>{calls++;throw Error('interrupted baseline');};
  host.runChild=async()=>{fixes++; return {fixed:true,summary:'fixture'};};
  const {tool}=createDebugWorkflowTool(host,async(_,hooks,options)=>{
    await checkpoint(hooks,options,'fix',{finding});
    return clean;
  });
  const outcome=await execute(tool);
  assert.equal(outcome.state,'interrupted');
  assert.deepEqual(outcome.needsManualReview,['baseline']);
  assert.match((await execute(tool,{action:'resume',runId:outcome.runId})).reason,/manual/);
  assert.deepEqual([calls,fixes],[1,0]);
});

test('restricted Node CLI requires an actual passing test', { skip: process.platform !== 'darwin' || !!process.versions.electron }, async t => {
  const { root } = fixture(t);
  const run = () => runRestrictedDebugTests(root, input.tests, new AbortController().signal);
  const passed = await run();
  assert.equal(passed.passed,true);
  assert.equal(passed.summary,'1 approved Node test(s) passed.');
  assert.equal(passed.receipt.cases.size,1);
  const file = path.join(root,input.tests[0]);
  const prefix = `import test from 'node:test'; test('works',()=>console.log('non-receipt stdout')); `;
  for (const call of ["test.skip('incomplete',()=>{})", "test.todo('later')", "test.describe.skip('suite',()=>{})"]) {
    fs.writeFileSync(file,prefix+call);
    const incomplete = await run();
    assert.equal(incomplete.passed,false,call);
    assert.match(incomplete.summary,/skip|todo/,call);
  }
  fs.writeFileSync(file,prefix+`test.describe('nest',()=>test('ok',()=>{}))`);
  assert.equal((await run()).passed,true);
  fs.writeFileSync(path.join(root,'tests/empty.mjs'),'// no tests');
  assert.equal((await runRestrictedDebugTests(root,[...input.tests,'tests/empty.mjs'],new AbortController().signal)).passed,false);
  fs.writeFileSync(path.join(root, input.tests[0]), "import test from 'node:test';\ntest.skip('nothing ran', () => {});\n");
  assert.equal((await run()).passed, false);
  fs.writeFileSync(path.join(root, input.tests[0]), "import test from 'node:test';\ntest('failure', () => { throw Error('synthetic'); });\n");
  assert.equal((await run()).passed, false);
});
