import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModelAdmission, modelCapacityKey, withModelSlot } from '../dist/model-admission.js';

const turn = () => new Promise(resolve => setImmediate(resolve));

test('child saturation reserves foreground capacity, rotates conversations, and skips cancelled waiters', async () => {
  const queue = new ModelAdmission(3, 2), seen = [];
  const a = await queue.acquire('same', 'a', 'child');
  const b = await queue.acquire('same', 'a', 'child');
  const add = (key, owner, name, signal) => queue.acquire(key, owner, 'child', signal).then(release => { seen.push(name); return release; });
  const a1 = add('same', 'a', 'a1');
  const a2 = add('same', 'a', 'a2');
  const b1 = add('same', 'b', 'b1');
  const stop = new AbortController();
  const cancelled = add('same', 'c', 'cancelled', stop.signal);
  stop.abort(new Error('stop queued child'));
  await assert.rejects(cancelled, /stop queued child/);
  const user = await queue.acquire('same', 'user', 'foreground');
  const independent = await add('other', 'a', 'other');
  assert.deepEqual(seen, ['other']);
  a(); a();
  const first = await a1;
  await turn();
  assert.deepEqual(seen, ['other', 'a1']);
  b();
  const second = await b1;
  first();
  const third = await a2;
  assert.deepEqual(seen, ['other', 'a1', 'b1', 'a2']);
  second(); third(); user(); independent();

  // An earlier listener can release a slot during the same abort dispatch.
  const shared = new AbortController();
  const full = await Promise.all(['a', 'b'].map(id => queue.acquire('same', id, 'child')));
  shared.signal.addEventListener('abort', full[0], { once: true });
  const stopped = queue.acquire('same', 'queued', 'child', shared.signal);
  const next = queue.acquire('same', 'live', 'child');
  shared.abort(new Error('shared stop'));
  await assert.rejects(stopped, /shared stop/);
  (await next)(); full[1]();
});

test('children are not starved when both lanes have eligible demand', async () => {
  const queue = new ModelAdmission(1, 1), seen = [];
  const start = await queue.acquire('same', 'holding', 'foreground');
  const add = (lane, name) => queue.acquire('same', name, lane).then(release => { seen.push(name); release(); });
  const promises = [add('child', 'child'), ...Array.from({ length: 5 }, (_, i) => add('foreground', `f${i}`))];
  start(); await Promise.all(promises);
  assert.deepEqual(seen, ['f0', 'f1', 'f2', 'child', 'f3', 'f4']);
});

test('capacity aliases share an endpoint/account, without exposing credentials', () => {
  const key = (baseURL, apiKey, codex) => modelCapacityKey({ baseURL, apiKey }, codex);
  assert.equal(key('https://api.example/v1', 'fixture'), key('https://api.example/v2/', 'fixture'));
  assert.notEqual(key('https://api.example', 'fixture'), key('https://api.example', 'other'));
  assert.equal(key('http://127.0.0.1:1234', 'one', { account: 'a' }), key('http://127.0.0.1:7777', 'two', { account: 'a' }));
  assert.notEqual(key('', '', { account: 'a' }), key('', '', { account: 'b' }));
  assert.match(key('https://api.example', 'fixture'), /^[0-9a-f]{64}$/);
});

for (const [managedCodex, limit] of [[true, 20], [false, 12]]) {
  const pool = managedCodex ? 'Codex' : 'ordinary providers';
  test(`${pool} allows ${limit} streams and queues the next without opening it`, async () => {
    const opened = [];
    const stop = new AbortController();
    const streams = Array.from({ length: limit + 1 }, (_, i) => {
      // Codex bridges use different local proxy ports and secrets for one account.
      const key = managedCodex
        ? modelCapacityKey({ baseURL: `http://127.0.0.1:${9000 + i}/v1`, apiKey: `local-${i}` }, { account: 'test-account' })
        : modelCapacityKey({ baseURL: 'https://api.example/v1', apiKey: 'test-api-key' });
      return withModelSlot(key, `owner-${i}`, 'foreground', stop.signal, async () => {
        opened.push(i);
        return (async function* () { yield i; })();
      }, managedCodex);
    });
    const pending = streams.map(stream => stream.next());
    const settled = Promise.allSettled(pending);
    try {
      await turn();
      assert.deepEqual(opened, Array.from({ length: limit }, (_, i) => i));
      await streams[0].return();
      assert.deepEqual(await pending[limit], { value: limit, done: false });
      assert.equal(opened.length, limit + 1);
    } finally {
      stop.abort();
      await settled;
      await Promise.all(streams.map(stream => stream.return()));
    }
  });

  test(`${pool} retains the 10-child cap and frees slots on close or failed open`, async () => {
    const key = 'unit-stream-lifecycle';
    const streams = Array.from({ length: 10 }, (_, i) => withModelSlot(key, `owner-${i}`, 'child', undefined, async () => (async function* () { yield i; })(), managedCodex));
    await Promise.all(streams.map(stream => stream.next()));
    const error = withModelSlot(key, 'other', 'child', undefined, async () => { throw Error('failed open'); }, managedCodex);
    let finished = false;
    const wait = assert.rejects(error.next(), /failed open/).then(() => { finished = true; });
    await turn(); assert.equal(finished, false);
    await streams[0].return();
    await wait;
    const last = withModelSlot(key, 'other', 'child', undefined, async () => (async function* () { yield 'reused'; })(), managedCodex);
    assert.deepEqual(await last.next(), { value: 'reused', done: false });
    await last.return();
    await Promise.all(streams.slice(1).map(stream => stream.return()));
  });
}
