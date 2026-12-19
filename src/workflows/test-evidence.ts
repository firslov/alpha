import { createHash } from 'node:crypto';

// A failure signature describes an observation, never its cause or an exemption.
// The same comparison is used for live Node receipts and pinned external data.
type State = 'pass' | 'fail' | 'skip' | 'todo' | 'cancelled' | 'unknown';
type Observation = { state: State; signature?: string };
export type TestReceipt = { exitCode: number; cases: Map<string, Observation> };
export type TestResult = { passed: boolean; summary: string; receipt?: TestReceipt };
const digest = (s: unknown) => createHash('sha256').update(JSON.stringify(s)).digest('hex');
const sha = (s: unknown): s is string => typeof s === 'string' && /^[0-9a-f]{64}$/u.test(s);
const label = (s: unknown): s is string => typeof s === 'string' && s.length > 0 && s.length <= 1024 && s.trim() === s &&
  !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(s);

function receipt(exitCode: unknown, rows: unknown): TestReceipt {
  if (typeof exitCode !== 'number' || !Number.isInteger(exitCode) || exitCode < 0 || exitCode > 255 ||
      !Array.isArray(rows) || !rows.length || rows.length > 2048) throw Error('Missing or invalid test receipt.');
  const cases = new Map<string, Observation>();
  for (const row of rows) {
    if (!Array.isArray(row) || !label(row[0]) || cases.has(row[0]) ||
        !['pass','fail','skip','todo','cancelled','unknown'].includes(row[1]) ||
        (row[1] === 'fail' ? row.length !== 3 || !sha(row[2]) : row.length !== 2))
      throw Error('Invalid or duplicate test identity, outcome or failure signature.');
    cases.set(row[0], { state:row[1], signature:row[2] });
  }
  return { exitCode, cases };
}

export function summarizeTests({ cases, exitCode }: TestReceipt) {
  const counts = { pass:0, fail:0, skip:0, todo:0, cancelled:0, unknown:0 };
  for (const item of cases.values()) counts[item.state]++;
  return { exitCode, total:cases.size, ...counts, sha256:digest([exitCode, [...cases]]) };
}

export function compareTests(before: TestReceipt, after: TestReceipt) {
  const counts = { added:0, missing:0, newFailure:0, changedFailure:0, recurringFailure:0, nowPassing:0, unverified:0 };
  // Row numbers refer to the supplied observations, not necessarily source lines.
  // Do not copy names, stack traces, assertion values or raw logs into model input.
  const examples: { kind:keyof typeof counts; row:number }[] = [];
  function mark(kind: keyof typeof counts, row:number) {
    if (++counts[kind] <= 3) examples.push({ kind, row });
  }
  let row = 0;
  for (const id of before.cases.keys()) {
    row++;
    if (!after.cases.has(id)) mark('missing',row);
  }
  row = 0;
  for (const [id, current] of after.cases) {
    row++;
    const old = before.cases.get(id);
    if (!old) mark('added',row);
    if (current.state === 'fail') {
      if (!old || old.state === 'pass') mark('newFailure',row);
      else if (old.state !== 'fail') mark('unverified',row);
      else mark(current.signature === old.signature ? 'recurringFailure' : 'changedFailure',row);
    } else if (current.state !== 'pass') mark('unverified',row);
    else if (old?.state === 'fail') mark('nowPassing',row);
  }
  return { ...counts, examples };
}

// Array-only JSON avoids silently overwritten duplicate property names. Both
// snapshots carry a candidate version and separate suite and input digests.
export function compareTestPacket(bytes: Buffer) {
  let pair: unknown;
  try {
    pair = JSON.parse(new TextDecoder('utf-8',{ fatal:true }).decode(bytes), (_key, value, ctx?: {source?: string}) => {
      // Exit codes are the only numbers in a packet. Validate the original
      // integer token before rounding can turn e.g. 1e-400 into success.
      if (typeof value === 'number' && !/^\d{1,3}$/.test(ctx?.source ?? '')) throw Error();
      return value;
    });
  }
  catch { throw Error('Expected UTF-8 test comparison JSON.'); }
  function parse(item: unknown) {
    if (!Array.isArray(item) || item.length !== 5 || !label(item[0]) || !sha(item[1]) || !sha(item[2]))
      throw Error('Expected [version, suiteSHA256, inputsSHA256, exitCode, cases].');
    return { version:item[0], suite:item[1], inputs:item[2], tests:receipt(item[3],item[4]) };
  }
  if (!Array.isArray(pair) || pair.length !== 2) throw Error('Expected baseline and candidate test snapshots.');
  const a = parse(pair[0]), b = parse(pair[1]);
  const sameSuite = a.suite === b.suite, sameInputs = a.inputs === b.inputs;
  const comparable = sameSuite && sameInputs;
  const baseline = summarizeTests(a.tests), candidate = summarizeTests(b.tests);
  const delta = comparable ? compareTests(a.tests,b.tests) : undefined;
  const blockers: string[] = [];
  if (!comparable) blockers.push('incomparable');
  if (candidate.exitCode !== 0) blockers.push('nonzero_exit');
  if (candidate.fail) blockers.push('failed');
  if (candidate.total > candidate.pass + candidate.fail) blockers.push('incomplete');
  if (delta?.missing) blockers.push('missing');
  return { comparable, sameSuite, sameInputs, sameVersion:a.version === b.version,
    baseline, candidate, delta, blockers, acceptance:'not_evaluated' };
}

// Fixed host-owned Node reporter. No path or project text is interpolated into
// its source. fd 3 is separate from ordinary test stdout/stderr. The process
// remains subject to the existing sandbox, timeout, exit and byte limits.
const reporter = `
import { writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { relative } from 'node:path';
import { inspect } from 'node:util';
const hash = value => createHash('sha256').update(value).digest('hex');
export default async function* report(events) {
  const parents = [];
  for await (const {type,data:d} of events) {
    if (type === 'test:start') parents[d.nesting] = d.name;
    if (type === 'test:summary') writeSync(3,JSON.stringify([d.success,d.counts])+'\\n');
    if (type !== 'test:pass' && type !== 'test:fail') continue;
    const e = d.details?.error, cause = e?.cause;
    const state = d.skip ? 'skip' : d.todo ? 'todo' : type === 'test:pass' ? 'pass' :
      ['cancelledByParent','aborted'].includes(e?.failureType) ? 'cancelled' : 'fail';
    const id = hash(JSON.stringify([d.line,d.column,...parents.slice(0,d.nesting),d.name]));
    const file = relative(process.cwd(),d.file);
    // Node can report an empty module as a passing top-level test at 1:1.
    // A file-load event is not test coverage; reject ambiguous receipts too.
    const fileOnly = d.nesting === 0 && d.line === 1 && d.column === 1 &&
      (d.name === file || d.name === d.file);
    const row = [file,d.line,fileOnly ? 'file' : d.details?.type,id,state];
    if (state === 'fail') row.push(hash(inspect([e?.failureType,e?.message,cause?.name,cause?.code,
      cause?.message,cause?.operator,cause?.actual,cause?.expected],{customInspect:false,sorted:true})));
    writeSync(3, JSON.stringify(row)+'\\n');
  }
}`;
export const nodeTestReporter = `--test-reporter=data:text/javascript;base64,${Buffer.from(reporter).toString('base64')}`;

/** A missing, ambiguous or partial event stream is never evidence of success. */
export function nodeTestResult(output: Buffer, code: number, approved: string[]): TestResult {
  try {
    const lines = new TextDecoder('utf-8',{fatal:true}).decode(output).trimEnd().split('\n').map(line => JSON.parse(line));
    const [success, counts] = lines.pop();
    const received = new Set<string>();
    const rows: string[][] = [];
    let suites = 0, failedSuites = 0;
    for (const row of lines) {
      if (!Array.isArray(row)) throw Error();
      const [file, line, kind, id, state, ...signature] = row;
      if (!label(file) || !Number.isSafeInteger(line) || line < 1 || !sha(id)) throw Error();
      if (kind === 'suite') {
        suites++;
        if (state === 'skip' || state === 'todo') return { passed:false, summary:`Incomplete Node coverage: suite marked ${state}.` };
        if (state === 'fail') failedSuites++;
        else if (state !== 'pass') throw Error();
      } else if (kind === 'test') {
        received.add(file);
        rows.push([JSON.stringify([file,line,id]), state, ...signature]);
      } else throw Error();
    }
    const tests = receipt(code, rows);
    const c = summarizeTests(tests);
    if (counts.tests !== c.total || counts.suites !== suites || counts.passed !== c.pass || counts.failed !== c.fail ||
        counts.skipped !== c.skip || counts.todo !== c.todo || counts.cancelled !== c.cancelled || c.unknown ||
        success !== (code === 0) || success !== (c.fail + c.cancelled + failedSuites === 0) || approved.some(file => !received.has(file))) throw Error();
    const passed = code === 0 && c.pass === c.total;
    return { passed, receipt:tests, summary:passed ? `${c.pass} approved Node test(s) passed.` :
      `Node exit ${code}: ${c.pass} passed, ${c.fail} failed, ${c.skip} skipped, ${c.todo} todo, ${c.cancelled} cancelled.` };
  } catch {
    return { passed:false, summary:`Unverified Node test receipt (exit ${code}); check the runtime, test identities and coverage of each approved file.` };
  }
}
