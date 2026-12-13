import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { cases } from '../benchmarks/task-routing/cases.mjs';
import { checkRoutes, replay } from '../benchmarks/task-routing/evaluate.mjs';

const demo = JSON.parse(readFileSync(new URL('../benchmarks/task-routing/demo.json', import.meta.url), 'utf8'));
const set = (...traces) => ({version:1, source:'synthetic', traces});
const score = (id, ...calls) => replay(set({id, calls})).rows[0];
const call = (name, result='ok') => ({name, result});
const todo = {...call('todolist'), update:true};
const plan = {...call('project_work_plan'), iteration:true};

test('fixed bilingual tasks use actual source routing, exact hint tools, and visible-only fallbacks', () => {
  assert.equal(new Set(cases.map(c => c.id)).size, 25);
  const rows = checkRoutes();
  assert.equal(rows.length, cases.length);
  assert.deepEqual(rows.filter(row => !row.pass), []);
});

test('synthetic replay distinguishes omission, wrong route, failed attempt and refusal; absent rows are not empty traces', () => {
  const report = replay(demo);
  assert.deepEqual(report.counts, {matched:3, not_called:2, wrong_tool:1, call_error:1, unconfirmed:1});
  assert.equal(report.evaluated, 8);
  assert.equal(report.unobserved.length, 17);
  assert.ok(report.unobserved.includes('quote'));
  assert.deepEqual(Object.fromEntries(report.rows.map(r => [r.id,r.status])), {
    small:'matched', stop:'wrong_tool', once:'not_called', single:'not_called', independent:'matched',
    'team-loop':'matched', 'local-debug':'call_error', calculation:'unconfirmed',
  });
  assert.deepEqual(replay(demo), report);
});

test('a query is not a Todo update; a plan is not inferred from direct sends or later dispatches', () => {
  assert.deepEqual(score('once', {...todo,update:false}).missing, ['todolist']);
  assert.deepEqual(score('team-loop', todo).missing, ['project_work_plan']);
  assert.equal(score('team-loop', todo, call('conversation_send'), plan).status, 'wrong_tool');
  assert.equal(score('team-loop', todo, call('project_work_dispatch'), plan).status, 'wrong_tool');
  assert.equal(score('team-loop', todo, {...plan,iteration:false}).status, 'wrong_tool');
  assert.equal(score('dependent', todo, plan).status, 'wrong_tool');
  assert.equal(score('dependent', todo, {...plan,iteration:false}).status, 'matched');
  assert.equal(score('plan-only', todo, plan, call('project_work_review')).status, 'wrong_tool');
});

test('no unexpected organization on direct/opt-out or hidden routes, even alongside an expected call', () => {
  for (const id of ['small','discussion','quote','incoming','stop','opt-out','answer-only','no-tools']) {
    assert.equal(score(id).status, 'matched');
    assert.equal(score(id, todo).status, 'wrong_tool');
  }
  assert.equal(score('no-direct-bypass', todo, call('conversation_send_batch')).status, 'wrong_tool');
  assert.equal(score('serial-fallback',call('conversation_send')).status, 'matched');
  assert.equal(score('local-fallback', todo, call('workflow_debug')).status, 'matched');
  assert.equal(score('no-todo',call('workflow_python')).status, 'matched');
  assert.equal(score('calculation',todo,call('workflow_python'),call('workflow_debug')).status, 'wrong_tool');
});

test('a later OK never erases an error, denial or uncertain receipt', () => {
  for (const result of ['error','denied','unknown']) {
    const row = score('single',call('conversation_send',result),call('conversation_send'));
    assert.equal(row.status, result === 'error' ? 'call_error' : 'unconfirmed');
    assert.equal(row.issues[0].result, result);
  }
});

test('malformed or incomplete records fail validation instead of improving the score', () => {
  const empty = {id:'small',calls:[]};
  for (const bad of [set(), set(empty,empty), set({id:'missing',calls:[]}), set({id:'small'}),
    {...set(empty),source:'other'}, {...set(empty),version:0}, set({...empty,answer:'yes'})]) assert.throws(()=>replay(bad));
  for (const bad of [null, 'todolist', call('unknown'), call('todolist'),call('project_work_plan'),
    {...todo,update:'true'}, {...plan,iteration:1}, {...todo,rawInput:{}}, call('workflow_debug','done')]) {
    assert.throws(()=>score('once',bad));
  }
});
