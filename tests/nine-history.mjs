import test from 'node:test';
import assert from 'node:assert/strict';
import { createHistoryReader, historyTool } from '../dist/history/history-reader.js';

function history(size) {
  return Array.from({length:size}, (_,i) => ({
    id:`m${i}`, timestamp:Math.floor(i/2),
    message:{role:i%2 ? 'assistant' : 'user', content:`${i%3 ? 'record' : 'Match'} ${i}`},
  }));
}

test('default browse touches only the requested tail of the active branch projection', async t => {
  const source = Object.freeze(history(10000));
  let reads = 0;
  const entries = new Proxy(source, {get(target,key,receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
    return Reflect.get(target,key,receiver);
  }});
  const tool = historyTool(createHistoryReader(() => ({getHistoryEntries:() => entries})));
  const result = await tool.execute({});
  assert.equal(result.exitCode,0);
  const first = JSON.parse(result.content);
  assert.deepEqual(first.entries.map(e => e.id), source.slice(-10).reverse().map(e => e.id));
  assert.equal(first.total,source.length);
  assert.equal(first.nextOffset,10);
  t.diagnostic(`projected entry reads: ${reads} of ${source.length}`);
  assert.equal(reads,10);
  reads = 0;
  const second = JSON.parse((await tool.execute({query:'',offset:first.nextOffset,limit:3})).content);
  assert.deepEqual(second.entries.map(e => e.id), ['m9989','m9988','m9987']);
  assert.equal(second.nextOffset,13);
  assert.equal(reads,3);
});

test('browse and literal search keep newest-first pages, exact totals and exhausted cursors', () => {
  const entries = Object.freeze(history(23));
  const read = createHistoryReader(() => ({getHistoryEntries:() => entries}));
  for (const query of [undefined,'','mATch','missing',' ']) {
    const expected = entries.filter(e => !query || e.message.content.toLowerCase().includes(query.toLowerCase())).reverse();
    for (const limit of [1,4,10,23,30]) {
      let offset = 0;
      do {
        const page = read({offset,limit,query});
        assert.equal(page.total,expected.length);
        assert.deepEqual(page.entries,expected.slice(offset,offset+limit).map(e => ({
          id:e.id, timestamp:e.timestamp, role:e.message.role, preview:e.message.content,
        })));
        assert.equal(page.nextOffset,offset+limit < expected.length ? offset+limit : null);
        offset = page.nextOffset;
      } while (offset !== null);
    }
    for (const offset of [expected.length,expected.length+1,Number.MAX_SAFE_INTEGER]) {
      assert.deepEqual(read({query,offset}),{entries:[],nextOffset:null,total:expected.length});
    }
  }
  assert.deepEqual(createHistoryReader(() => ({getHistoryEntries:() => []}))({}),{entries:[],nextOffset:null,total:0});
  assert.throws(() => read({limit:31}), /bounds/);
  assert.throws(() => read({offset:-1}), /bounds/);
});
