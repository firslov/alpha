const test = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const http = require('node:http');
const { env, Bridge, path, fs } = require('./harness.cjs');
const plain = value => JSON.parse(JSON.stringify(value));
const tick = () => new Promise(resolve => setImmediate(resolve));
async function waitFor(read, message) {
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline) { const value = read(); if (value) return value; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail(message);
}
async function fixture(options = {}) {
  const e = env(), bridges = [];
  const { startHub } = e.load('src/hub.ts');
  const app = startHub({ host: '127.0.0.1', port: 0, webRoot: path.join(__dirname, '..', 'web'), ...options, makeBridge: options => {
    const bridge = new Bridge(options); bridges.push(bridge); return bridge;
  } });
  if (!app.server.listening) await once(app.server, 'listening');
  await tick();
  const base = 'http://127.0.0.1:' + app.server.address().port;
  const api = async (route, body, method) => {
    const response = await fetch(base + route, { method: method ?? (body === undefined ? 'GET' : 'POST'),
      headers: { Origin: base, 'Content-Type': 'application/json', 'x-ashub-local': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await response.text(); let value; try { value = JSON.parse(text); } catch { value = text; }
    return { status: response.status, value };
  };
  let stream, connection;
  const events = [], frames = [];
  const subscribe = async () => {
    await new Promise((resolve, reject) => {
      let buffer = '';
      connection = http.get(base + '/api/host/events', response => {
        stream = response; response.setEncoding('utf8');
        response.on('data', chunk => {
          frames.push(chunk); buffer += chunk;
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) !== -1) {
            const packet = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
            const event = packet.split('\n').find(line => line.startsWith('event: '))?.slice(7);
            const data = packet.split('\n').find(line => line.startsWith('data: '))?.slice(6);
            if (event && data) { events.push({ event, data: JSON.parse(data) }); if (event === 'snapshot') resolve(); }
          }
        });
      });
      connection.on('error', reject);
    });
  };
  return { e, bridges, app, api, base, events, frames, subscribe,
    async close() { stream?.destroy(); connection?.destroy(); await app.shutdown(); } };
}

test('shared network commit port publishes only after persistence and does not announce failed writes', () => {
  const e = env(), { HostEvents } = e.load('src/services/host-events.ts');
  const { SessionService } = e.load('src/services/session-service.ts');
  const { readNetworkPolicy } = e.load('src/network-policy.ts');
  const events = new HostEvents(), received = [];
  const service = new SessionService({ events, busy: () => false, thinking: () => 'default' });
  events.subscribe(event => received.push({ ...plain(event), policy: plain(readNetworkPolicy()) }));
  service.writeNetworkPolicy(false, 'abc123');
  assert.equal(received.length, 1); assert.equal(received[0].kind, 'network'); assert.equal(received[0].id, 'abc123');
  assert.equal(received[0].policy.sessions.abc123, false, 'observers see the committed policy');
  service.writeNetworkPolicy(null, 'abc123'); assert.equal(received[1].policy.sessions.abc123, undefined);
  service.writeNetworkPolicy(false); assert.equal(received[2].policy.proxyEnabled, false); assert.equal(received[2].id, undefined);
  const failing = new SessionService({ events, busy: () => false, thinking: () => 'default', writeNetworkPolicy() { throw Error('fixture persistence failure'); } });
  assert.throws(() => failing.writeNetworkPolicy(true, 'abc123'), /persistence failure/);
  assert.equal(received.length, 3); assert.equal(readNetworkPolicy().proxyEnabled, false);
});

test('approved source-bound conversation network updates emit network invalidation without bypassing approval or replaying receipts', { timeout: 8000 }, async () => {
  const f = await fixture();
  try {
    const source = await f.api('/sessions', { cwd: f.e.dir }), target = await f.api('/sessions', { cwd: f.e.dir });
    assert.equal(source.status, 200); assert.equal(target.status, 200);
    const id = target.value.instanceId, access = f.bridges[0].opts.hostAccess;
    await f.subscribe();
    const operation = { type: 'conversation.update', input: { id, proxyEnabled: false } };
    const denied = await access.execute({ idempotencyKey: 'network-event-denied', operations: [operation] }, async () => false);
    assert.equal(denied.status, 'denied'); await tick();
    assert(!f.events.some(event => event.data.kind === 'network'));
    assert.equal((await f.api('/api/settings/network')).value.sessions[id], undefined);
    let approvals = 0;
    const request = { idempotencyKey: 'network-event-committed', operations: [operation] };
    const committed = await access.execute(request, async () => { approvals++; return true; });
    assert.equal(committed.status, 'completed', committed.error);
    const networkEvent = await waitFor(() => f.events.find(event => event.event === 'invalidation' && event.data.kind === 'network' && event.data.id === id), 'approved proxy update did not publish a network invalidation');
    const snapshot = (await f.api('/api/host/snapshot')).value;
    assert(snapshot.revision >= networkEvent.data.revision); assert.equal(snapshot.epoch, networkEvent.data.epoch);
    assert.equal((await f.api('/api/settings/network')).value.sessions[id], false);
    assert(f.events.some(event => event.data.kind === 'sessions'));
    const beforeReplay = f.events.filter(event => event.data.kind === 'network').length;
    assert.equal((await access.execute(request, async () => { approvals++; return true; })).status, 'completed');
    await tick(); assert.equal(approvals, 1);
    assert.equal(f.events.filter(event => event.data.kind === 'network').length, beforeReplay, 'durable receipt replay does not rewrite or re-announce policy');
  } finally { await f.close(); }
});

test('legacy network settings route uses the same commit port without duplicate invalidations', { timeout: 8000 }, async () => {
  const f = await fixture();
  try {
    const created = await f.api('/sessions', { cwd: f.e.dir }); assert.equal(created.status, 200);
    await f.subscribe();
    const id = created.value.instanceId;
    const changed = await f.api('/api/settings/network', { enabled: false, session: id }, 'PUT');
    assert.equal(changed.status, 200); assert.equal(changed.value.sessions[id], false);
    await waitFor(() => f.events.find(event => event.data.kind === 'network'), 'legacy settings route did not invalidate network');
    await tick(); assert.equal(f.events.filter(event => event.data.kind === 'network').length, 1);
    assert.equal(f.events.find(event => event.data.kind === 'network').data.id, id);
    const invalid = await f.api('/api/settings/network', { enabled: 'invalid', session: id }, 'PUT');
    assert.equal(invalid.status, 400); await tick();
    assert.equal(f.events.filter(event => event.data.kind === 'network').length, 1);
  } finally { await f.close(); }
});

test('retired session types and input routes do not spawn bridges or invalidate host ordering', async () => {
  const f = await fixture();
  try {
    const { value: { instanceId: id } } = await f.api('/sessions', { cwd: f.e.dir });
    await tick(); await f.subscribe();
    const before = (await f.api('/api/host/snapshot')).value;
    const count = f.events.filter(event => event.data.kind === 'sessions').length;
    f.e.clock(200000);
    for (const kind of ['terminal', 'ash-terminal']) {
      assert.equal((await f.api('/sessions', { cwd: f.e.dir, kind })).status, 400);
    }
    for (const path of ['pty-input', 'pty-resize']) {
      assert.equal((await f.api('/' + id + '/' + path, { data: 'unused' })).status, 404);
    }
    await tick(); const after = (await f.api('/api/host/snapshot')).value;
    assert.equal(f.bridges.length, 1);
    assert.equal(after.revision, before.revision);
    assert.deepEqual(after.sessions, before.sessions);
    assert.equal(f.events.filter(event => event.data.kind === 'sessions').length, count);
  } finally { await f.close(); }
});

test('restore ignores retired metadata, preserves old files and still publishes a normal conversation', async () => {
  const e = env(), sessions = new Map(), dir = path.join(e.dir, 'hub-sessions');
  const { restoreSessions } = e.load('src/hub.ts', 'export {restoreSessions};');
  fs.mkdirSync(dir, { recursive: true });
  const files = new Map();
  for (const [id, kind] of [['aaaaaa','terminal'], ['bbbbbb','ash-terminal'], ['cccccc','agent']]) {
    files.set(path.join(dir, id + '.meta.json'), JSON.stringify({id, kind, cwd:e.dir, startedAt:1000}));
    files.set(path.join(dir, id + '.replay.jsonl'), '');
  }
  for (const [file, text] of files) fs.writeFileSync(file, text);
  let starts = 0;
  await restoreSessions(sessions, { makeBridge:opts=>{ starts++; return new Bridge(opts); } });
  assert.deepEqual([...sessions.keys()], ['cccccc']);
  assert.equal(starts, 0);
  // Ordinary chat metadata is upgraded on restore; retired records must
  // remain byte-for-byte untouched, including their previous replay.
  for (const [file, text] of files) {
    if (file.endsWith('cccccc.meta.json')) assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).backendId,'ash');
    else assert.equal(fs.readFileSync(file, 'utf8'), text);
  }
});

test('retired export returns 404 without reading or leaking any live conversation state', async () => {
  const f = await fixture();
  try {
    const { value: { instanceId:id } } = await f.api('/sessions', { cwd: f.e.dir });
    const messages = [
      { role:'system', content:'internal' }, { role:'user', content:'[Project skills available: internal]' },
      { role:'user', content:'old placeholder', meta:{hubPlaceholder:true} },
      { role:'user', content:'hello', meta:{treeEntryId:'hidden'} },
      { role:'assistant', content:'reply', reasoning_content:'hidden', tool_calls:[{ id:'hidden', function:{name:'test', arguments:'{}'}, googleThoughtSignature:'hidden' }] },
      { role:'tool', content:'internal', name:'test' },
    ];
    f.bridges[0].messages = messages;
    const snapshot = structuredClone(messages);
    let reads = 0;
    f.bridges[0].snapshot = async () => { reads++; return { messages }; };
    const retired = await f.api('/' + id + '/export');
    assert.equal(retired.status,404);
    assert.doesNotMatch(JSON.stringify(retired.value),/internal|hidden|hello|reply|messages/);
    assert.equal(reads,0);
    assert.deepEqual(f.bridges[0].messages, snapshot);
  } finally { await f.close(); }
});

test('embedding gets live settlement of completed, cancelled and failed turns even without a conversation stream', async () => {
  const settled = [];
  const f = await fixture({ onConversationTurnSettled: id => settled.push(id) });
  try {
    const { value: first } = await f.api('/sessions', { cwd: f.e.dir });
    const { value: second } = await f.api('/sessions', { cwd: f.e.dir });
    const a = first.instanceId, b = second.instanceId;
    let finish;
    f.bridges[0].submit = () => new Promise(resolve => { finish = resolve; });
    assert.equal((await f.api(`/${a}/submit`, { query: 'fixture success' })).status, 200);
    assert.deepEqual(settled, []);
    finish({ stopReason: 'end_turn' });
    await waitFor(() => settled.length === 1, 'completion was not observed');
    f.bridges[1].submit = async () => { throw Error('fixture error'); };
    assert.equal((await f.api(`/${b}/submit`, { query: 'fixture failure' })).status, 200);
    await waitFor(() => settled.length === 2, 'failure was not observed');
    assert.equal((await f.api(`/${b}/cancel`, {})).status, 200);
    assert.deepEqual(settled, [a, b, b]);
    f.bridges[0].emit('event', {name: 'agent:queued-submit', payload: {query: 'queued fixture', queueId: 'queued'}});
    f.bridges[0].emit('event', {name: 'agent:queued-done', payload: {dropped: true, queueId: 'withdrawn'}});
    assert.deepEqual(settled, [a, b, b], 'withdrawing a queued message is not a turn boundary');
    f.bridges[0].emit('event', {name: 'agent:queued-done', payload: {queueId: 'queued'}});
    assert.deepEqual(settled, [a, b, b, a]);
  } finally { await f.close(); }
});

test('session-only app changes and approval revocation invalidate other windows', async () => {
  const f=await fixture();
  try {
    const dir=path.join(f.e.dir,'extensions');fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'session-only.mjs'),'export default () => {};');
    const app=(await f.api('/api/plugins')).value.plugins.find(p=>p.name==='session-only');
    assert.equal((await f.api('/api/plugins',{id:app.id,enabled:false},'PUT')).status,200);
    await f.subscribe();
    for(const change of [{enabled:true},{autoApprove:true},{autoApprove:false},{enabled:false}]) {
      const before=f.events.filter(e=>e.data.kind==='extensions').length;
      assert.equal((await f.api('/api/plugins',{id:app.id,...change},'PUT')).status,200);
      await waitFor(()=>f.events.filter(e=>e.data.kind==='extensions').length>before,'missing plugin change event for '+JSON.stringify(change));
    }
  } finally {await f.close();}
});
