import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { resolve } from 'node:path';
import harness from '../../tests/harness.cjs';
import { cases, names } from './cases.mjs';

// Use the same source functions the bridge uses, without loading the bridge,
// a provider or a compiled dist. Compare to the fixed labels, not to itself.
export function checkRoutes() {
  const {load} = harness.env();
  const {classifyTask, taskTurn, selectTaskRoute} = load('src/task-routing.ts');
  const {buildTaskRoutingHint} = load('src/prompts/ashub.ts');
  return cases.map(({id, text, tools, expected}) => {
    const turn = taskTurn(text);
    const actual = {...selectTaskRoute(turn?.intent ?? classifyTask(text), new Set(tools))};
    const hint = turn ? buildTaskRoutingHint(actual) : '';
    const mentioned = [...new Set(hint.match(/\b(?:todolist|workflow_\w+|project_work_\w+|conversation_send\w*)\b/g) ?? [])].sort();
    const wanted = [expected.send, expected.workflow, expected.progress && 'todolist',
      expected.dispatch && 'project_work_dispatch', expected.review && 'project_work_review'].filter(Boolean).sort();
    const pass = isDeepStrictEqual(actual, expected) && isDeepStrictEqual(mentioned, wanted)
      && Boolean(hint) === (expected.kind !== 'direct' || !!expected.send)
      && hint.includes('有界') === (expected.kind === 'iteration')
      && hint.includes('iteration') === (expected.kind === 'iteration' && expected.workflow === 'project_work_plan');
    return {id, pass, actual, mentioned, ...(!pass && {expected, wanted, hint})};
  });
}

function fields(value, allowed) {
  return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).every(k => allowed.includes(k));
}

// A normalized trace contains only organization calls, in invocation order.
// An explicit empty list is an observation. An absent trace is not one.
function validCall(call) {
  if (!names.includes(call?.name) || !['ok','error','denied','unknown'].includes(call.result)) return false;
  const keys = ['name','result'];
  if (call.name === 'project_work_plan') {
    if (typeof call.iteration !== 'boolean') return false;
    keys.push('iteration');
  }
  if (call.name === 'todolist') {
    if (typeof call.update !== 'boolean') return false;
    keys.push('update');
  }
  return fields(call, keys);
}

function score({expected, tools}, calls) {
  const plan = 'project_work_plan';
  const entry = expected.workflow ?? expected.send;
  const missing = new Set([entry, expected.progress && 'todolist'].filter(Boolean));
  let planned = false;
  const unexpected = [], issues = [];
  for (const call of calls) {
    const {name, result} = call;
    const downstream = planned && (name === 'project_work_dispatch' || name === 'project_work_review');
    if (!tools.includes(name) || !(name === entry || (expected.progress && name === 'todolist') || downstream)
        || (name === plan && call.iteration !== (expected.kind === 'iteration'))) {
      unexpected.push(name);
    }
    if (result !== 'ok') issues.push({name, result});
    if (name === plan && entry === plan && result === 'ok') planned = true;
    if (name !== 'todolist' || call.update) missing.delete(name);
  }
  const status = unexpected.length ? 'wrong_tool' : issues.some(i => i.result === 'error') ? 'call_error'
    : issues.length ? 'unconfirmed' : missing.size ? 'not_called' : 'matched';
  return {status, missing:[...missing], unexpected, issues};
}

export function replay(input) {
  if (!fields(input, ['version','source','traces']) || input.version !== 1 || !['synthetic','recorded'].includes(input.source)
      || !Array.isArray(input.traces) || !input.traces.length) throw Error('Expected v1 trace set with source and non-empty traces');
  const byId = new Map();
  for (const trace of input.traces) {
    if (!fields(trace, ['id','calls']) || !cases.some(c => c.id === trace.id) || byId.has(trace.id)
        || !Array.isArray(trace.calls) || !trace.calls.every(validCall)) throw Error(`Invalid or duplicate trace at index ${byId.size}`);
    byId.set(trace.id, trace.calls);
  }
  const rows = cases.filter(c => byId.has(c.id)).map(c => ({id:c.id, ...score(c, byId.get(c.id))}));
  const counts = {matched:0, not_called:0, wrong_tool:0, call_error:0, unconfirmed:0};
  for (const row of rows) counts[row.status]++;
  return {source:input.source, evaluated:rows.length, counts, unobserved:cases.filter(c => !byId.has(c.id)).map(c => c.id), rows};
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length && (args.length !== 2 || args[0] !== '--trace')) throw Error('Usage: node benchmarks/task-routing/evaluate.mjs [--trace file.json]');
    const rows = checkRoutes();
    const passed = rows.filter(row => row.pass).length;
    const trace = args.length ? replay(JSON.parse(readFileSync(args[1], 'utf8'))) : null;
    console.log(JSON.stringify({modelCalls:0, routing:{passed,total:rows.length,rows}, trace}, null, 2));
    if (passed !== rows.length || (trace && trace.counts.matched !== trace.evaluated)) process.exitCode = 1;
  } catch (err) { console.error(err.message); process.exitCode = 2; }
}
