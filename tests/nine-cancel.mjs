import test from 'node:test';
import assert from 'node:assert/strict';
import { conversationBatchTool } from '../dist/conversation-tools.js';

const items = ['a','b','c'].map(id => ({id, requestKey:`fixture-${id}`, message:`Review ${id}`}));

test('cancellation after the first confirmed batch item leaves the entire suffix unattempted', async () => {
  const stop = new AbortController(), sends = [], receipts = new Map();
  const tool = conversationBatchTool({
    prepareBatch: (_ids, signal) => ({
      check: () => ({busy:false}),
      taskId: key => `task-${key}`,
      receipt({requestKey}) {
        signal.throwIfAborted();
        const receipt = receipts.get(requestKey) ?? null;
        if (signal === stop.signal && receipt) stop.abort();
        return receipt;
      },
    }),
  }, async (item, admit) => {
    admit();
    sends.push(item.id);
    receipts.set(item.requestKey, {state:'running'});
  });
  const run = async signal => {
    const result = await tool.execute({items}, undefined, {signal});
    assert.equal(result.exitCode, 0);
    return JSON.parse(result.content);
  };
  const first = await run(stop.signal);
  assert.deepEqual(sends, ['a']);
  assert.deepEqual(first.notAttempted, ['b','c']);
  assert.deepEqual(first.results, [{id:'a', requestKey:'fixture-a', taskId:'task-fixture-a', state:'accepted', taskState:'running'}]);
  // An explicit new call with the same keys must reuse the confirmed receipt.
  const retry = await run(new AbortController().signal);
  assert.deepEqual(retry.results[0], {...first.results[0], reused:true});
  assert.deepEqual(sends, ['a','b','c']);
  assert.deepEqual(retry.notAttempted, []);
});

test('a sender that completes after cancellation cannot start another item, even with a passive binding', async () => {
  const stop = new AbortController(), sends = [];
  const tool = conversationBatchTool({
    prepareBatch: () => ({
      check: () => ({busy:false}), taskId: key => key,
      receipt: ({id}) => sends.includes(id) ? {state:'running'} : null,
    }),
  }, async (item, admit) => {
    admit();
    sends.push(item.id);
    stop.abort();
  });
  const result = await tool.execute({items}, undefined, {signal:stop.signal});
  assert.deepEqual(sends, ['a']);
  assert.deepEqual(JSON.parse(result.content).notAttempted, ['b','c']);
});
