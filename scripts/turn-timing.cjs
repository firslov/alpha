// node scripts/turn-timing.cjs [--rounds] <session.replay.jsonl> [...]
// Offline only. Do not print raw events, identifiers, arguments, paths or parse errors.
const fs = require('node:fs');
const readline = require('node:readline');

// Optional, aggregate only. A short successful follow-up is a review candidate,
// never proof it was redundant. Never parse commands or store arguments.
function roundAudit() {
  const counts = { singleToolRounds:0, checkedRuns:0, shortShellFollowups:0, jsonWriteFollowups:0, candidateGapMs:0 };
  let previous, round;
  function flush() {
    if (!round || round.calls !== 1 || !round.ok || round.approval) { previous = undefined; return; }
    counts.singleToolRounds++;
    if (round.kind === 'checked_run') counts.checkedRuns++;
    if (previous && round.start >= previous.end && round.short && (round.kind === 'bash' || round.kind === 'json')) {
      if (round.kind === 'bash') counts.shortShellFollowups++;
      else counts.jsonWriteFollowups++;
      counts.candidateGapMs += round.start - previous.end;
    }
    previous = round.kind === 'bash' ? round : undefined;
  }
  return { record(name, ts, p) {
    if (name === 'agent:usage') {
      flush();
      round = { calls:0, short:Number.isSafeInteger(p?.completion_tokens) && p.completion_tokens > 0 && p.completion_tokens <= 96 };
    } else if (name === 'agent:query' || name === 'permission:request') {
      previous = undefined;
      if (round) round.approval = true;
    } else if (round && name === 'agent:tool-started') {
      round.calls++; round.start = ts;
      round.kind = p?.name === 'write_file' && typeof p.rawInput?.path === 'string' && p.rawInput.path.endsWith('.json') ? 'json' :
        p?.name === 'bash' && !p.rawInput?.run_in_background ? 'bash' : p?.name === 'checked_run' ? 'checked_run' : 'other';
    } else if (round && name === 'agent:tool-completed') {
      round.end = ts; round.ok = p?.exitCode === 0 && !p.cancelled && !p.degraded && !p.isError;
    }
  }, finish() { flush(); return counts; } };
}

// Charge each interval once: permission > active tools > other processing.
async function* summarize(lines, {rounds=false}={}) {
  let turn, awaitingData = false, source;
  const incomplete = { complete: false };
  for await (const line of lines) {
    if (!awaitingData && line === '') continue;
    if (!awaitingData && /^id: \d+$/.test(line)) { awaitingData = true; continue; }
    if (!awaitingData || !line.startsWith('data:')) throw Error('Invalid replay frame');
    awaitingData = false;
    const { meta: { name, ts, source: id }, payload } = JSON.parse(line.slice(5));
    source ??= id;
    if (!source || source !== id || typeof name !== 'string' || !name || !Number.isSafeInteger(ts) || ts < 0) throw Error('Invalid replay metadata');
    if (name === 'agent:processing-start') {
      if (turn) yield incomplete;
      turn = { start: ts, last: ts, audit: rounds ? roundAudit() : undefined, tools: new Set(), approvals: new Set(),
        permissionMs: 0, toolMs: 0, calls: 0, usageEvents: 0, invalid: false };
      continue;
    }
    if (!turn) {
      if (name === 'agent:processing-done') yield incomplete;
      continue;
    }
    if (name === 'agent:error' || name === 'agent:cancelled') turn.invalid = true;
    turn.audit?.record(name,ts,payload);
    if (name === 'agent:usage') { turn.usageEvents++; continue; }
    const permission = name === 'permission:request' || name === 'permission:resolved';
    const tool = name === 'agent:tool-started' || name === 'agent:tool-completed';
    if (!permission && !tool && name !== 'agent:processing-done') continue;
    if (!Number.isSafeInteger(ts) || ts < turn.last) turn.invalid = true;
    if (turn.approvals.size) turn.permissionMs += ts - turn.last;
    else if (turn.tools.size) turn.toolMs += ts - turn.last;
    turn.last = ts;
    if (permission || tool) {
      const pending = permission ? turn.approvals : turn.tools;
      const id = permission ? payload?.requestId : payload?.toolCallId;
      const opening = name === 'permission:request' || name === 'agent:tool-started';
      if (typeof id !== 'string' || !id || pending.has(id) === opening) turn.invalid = true;
      else if (opening) { pending.add(id); if (tool) turn.calls++; }
      else pending.delete(id);
      continue;
    }
    const { permissionMs, toolMs, calls, usageEvents } = turn;
    const elapsedMs = ts - turn.start;
    yield turn.invalid || turn.tools.size || turn.approvals.size ? incomplete : {
      complete: true, elapsedMs, permissionMs, netMs: elapsedMs - permissionMs,
      toolMs, otherMs: elapsedMs - permissionMs - toolMs, calls, usageEvents,
      ...(turn.audit ? {rounds: turn.audit.finish()} : {}),
    };
    turn = undefined;
  }
  if (turn || awaitingData) yield incomplete;
}
module.exports = { summarize };

if (require.main === module) (async () => {
  const files = process.argv.slice(2);
  const rounds = files[0] === '--rounds';
  if (rounds) files.shift();
  if (!files.length) throw Error();
  for (const [fileIndex, file] of files.entries()) {
    const lines = readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity });
    let count = 0;
    for await (const row of summarize(lines, {rounds})) {
      console.log(JSON.stringify({ fileIndex, turn: ++count, ...row }));
      if (!row.complete) process.exitCode = 2;
    }
    if (!count) process.exitCode = 2;
  }
})().catch(() => { console.error('Cannot read timing data. Expected session replay files.'); process.exitCode = 1; });
