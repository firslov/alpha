const { env } = require('./harness.cjs');
const assert = require('node:assert/strict');
const test = require('node:test');

const frame = (name, payload) => `event: ${name}\ndata: ${JSON.stringify({ meta: { name }, payload })}\n\n`;

test('interrupted native batch launcher settles separately from its children, but never after a receipt', () => {
  const { recoverSubagentReplay, subagentReplayState } = env().load('src/history/replay-frame.ts');
  const toolCallId = 'native-batch', subagentId = 's1';
  const frames = [frame('agent:query', { entryId: 'turn' }),
    frame('agent:tool-started', { name: 'spawn_agent', toolCallId, rawInput: { tasks: [{ task: 'A' }, { task: 'B' }] } }),
    frame('subagent:started', { toolCallId, subagentId, task: 'A' })];
  const pending = ending => Array.from(recoverSubagentReplay([...frames, ...ending]).children, c => c.subagentId ?? c.toolCallId);
  assert.deepEqual(pending([]), [subagentId, toolCallId]);
  assert.deepEqual(pending([frame('agent:tool-completed', { toolCallId, exitCode: 0 })]), [subagentId]);
  frames.push(frame('subagent:done', { toolCallId, subagentId, cancelled: true }));
  assert.deepEqual(pending([]), [toolCallId]);
  frames.push(frame('subagent:done', { toolCallId, cancelled: true }));
  assert.deepEqual(pending([]), []);
  assert.equal(subagentReplayState(frames).outcome('turn', toolCallId)?.cancelled, true);
});

test('cold replay expires a late completion without settling a newer owner of the same child ID', () => {
  const { recoverSubagentReplay } = env().load('src/history/replay-frame.ts');
  const child = { subagentId: 's1' };
  const frames = [frame('subagent:started', { ...child, toolCallId: 'old' }),
    frame('subagent:started', { ...child, toolCallId: 'new' }),
    frame('subagent:done', { ...child, toolCallId: 'old', resumable: true })];
  const { children } = recoverSubagentReplay(frames);
  assert.deepEqual(Array.from(children, c => c.toolCallId), ['new']);
  assert.match(frames.at(-1), /"resumable":false/);
  const pending = recoverSubagentReplay(frames.slice(0, 2)).children;
  assert.deepEqual(Array.from(pending, c => c.toolCallId), ['old', 'new']);
  const cancelled = pending.map(c => frame('subagent:done', { ...c, cancelled: true }));
  assert.equal(recoverSubagentReplay([...frames.slice(0, 2), ...cancelled]).children.length, 0);
});

test('cold replay settles overlapping children even after another tool takes a launch ID', () => {
  const { recoverSubagentReplay, subagentReplayState } = env().load('src/history/replay-frame.ts');
  const frames = [frame('agent:query', { entryId: 'first' })];
  for (const toolCallId of ['old','new']) frames.push(
    frame('agent:tool-started', { name: 'review', toolCallId, rawInput: { task: toolCallId } }),
    frame('subagent:started', { subagentId: 's1', toolCallId, task: toolCallId }));
  frames.push(frame('agent:query', { entryId: 'next' }), frame('agent:tool-started', { name: 'read_file', toolCallId: 'old' }));
  const { children } = recoverSubagentReplay(frames);
  assert.equal(children.length, 2);
  assert.equal(children.find(c => c.task === 'old').toolCallId, undefined);
  for (const child of children) frames.push(frame('subagent:done', { ...child, cancelled: true }));
  assert.equal(recoverSubagentReplay(frames).children.length, 0);
  const state = subagentReplayState(frames);
  assert.equal(state.outcome('first','old')?.cancelled, true);
  assert.equal(state.outcome('first','new')?.cancelled, true);
  assert.equal(state.outcome('next','old'), undefined);
});

test('rebuilding a branch keeps separate receipts for overlapping launches with one child ID', () => {
  const { subagentReplayState } = env().load('src/history/replay-frame.ts');
  const frames = [frame('agent:query', { entryId: 'turn' })];
  for (const toolCallId of ['old', 'new']) frames.push(
    frame('agent:tool-started', { name: 'review', toolCallId, rawInput: { task: 'A' } }),
    frame('subagent:started', { toolCallId, subagentId: 's1', task: 'A' }));
  frames.push(frame('subagent:done', { toolCallId: 'old', subagentId: 's1', degraded: 'budget' }),
    frame('subagent:done', { toolCallId: 'new', subagentId: 's1', cancelled: true }));
  const state = subagentReplayState(frames);
  assert.equal(state.outcome('turn', 'old')?.degraded, 'budget');
  assert.equal(state.outcome('turn', 'new')?.cancelled, true);
});

test('only custom run launches get replay and cancellation ownership', () => {
  const { recoverSubagentReplay, subagentReplayState } = env().load('src/history/replay-frame.ts');
  const frames = [frame('agent:query', { entryId: 'turn' }),
    frame('agent:tool-started', { name: 'subagent_custom', toolCallId: 'list', rawInput: { action: 'list' } }),
    frame('agent:tool-started', { name: 'subagent_custom', toolCallId: 'run', rawInput: { action: 'run', task: '  Inspect entry.' } }),
    frame('subagent:started', { toolCallId: 'run', subagentId: 'child', task: 'Inspect entry.', type: 'custom', label: '释文核对员' }),
    frame('agent:tool-started', { name: 'subagent_custom', toolCallId: 'queued', rawInput: { action: 'run', task: 'Another entry.' } }),
  ];
  const active = subagentReplayState(frames).active('turn', 'run', 'subagent_custom', '  Inspect entry.');
  assert.equal(active?.label, '释文核对员');
  assert.equal(subagentReplayState(frames).active('other-turn', 'run', 'subagent_custom', '  Inspect entry.'), undefined);
  const recover = recoverSubagentReplay(frames);
  assert.equal(recover.children.length, 2);
  assert.equal(recover.children[0].toolCallId, 'run');
  assert.equal(recover.children[1].toolCallId, 'queued');
  frames.push(frame('subagent:done', { toolCallId: 'run', subagentId: 'child', resumable: true }));
  assert.equal(recoverSubagentReplay(frames).children.length, 1);
  assert.match(frames.at(-1), /"resumable":false/);
  assert.equal(subagentReplayState(frames).outcome('turn', 'run').subagentOutcome, true);
});
