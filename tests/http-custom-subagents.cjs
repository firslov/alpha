const { env, Bridge, fs, path, root } = require('./harness.cjs');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');

test('custom roles stay project-local, survive restart, and guard stale writes', async () => {
  const e = env();
  e.context.process.env.ASHUB_TOKEN = 'roles-fixture';
  const bridges = new Map();
  const opts = { host: '127.0.0.1', port: 0, webRoot: path.join(root, 'web'), makeBridge: input => {
    bridges.set(input.sessionId, input);
    return new Bridge(input);
  } };
  let hub, base;
  const start = async () => {
    hub = e.hub().startHub(opts);
    await once(hub.server, 'listening');
    base = `http://127.0.0.1:${hub.server.address().port}`;
  };
  const headers = { Authorization: 'Bearer roles-fixture', 'Content-Type': 'application/json' };
  async function api(url, body, status = 200, method = body === undefined ? 'GET' : 'POST', more = {}) {
    const res = await fetch(base + url, { method, headers: { ...headers, ...more }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });
    const raw = await res.text();
    assert.equal(res.status, status, `${method} ${url}: ${raw}`);
    return res.ok ? JSON.parse(raw) : raw;
  }
  await start();
  try {
    const session = (await api('/sessions', { cwd: e.dir })).instanceId;
    const teammate = (await api('/sessions', { cwd: e.dir })).instanceId;
    const other = (await api('/sessions', { cwd: e.dir })).instanceId;
    const endpoint = id => `/api/projects/${id}/roles`;
    const makeGroup = async (name, add) => (await api('/api/projects', { action: 'create', name, add, cwd: e.dir })).find(p => p.name === name).id;
    const a = await makeGroup('Fixture A', [session, teammate]);
    const b = await makeGroup('Fixture B', [other]);
    const first = endpoint(a), second = endpoint(b);
    assert.equal((await fetch(base + first)).status, 401);
    await api(endpoint('missing'), undefined, 404);
    await api(`/api/sessions/${session}/sa-custom`, undefined, 404);
    await api(`/${session}/sa-types`, undefined, 404);
    for (const path of ['sa-model', 'sa-budget']) await api(`/${session}/${path}`, { type: 'review' }, 404, 'PUT');
    const settings = path.join(e.dir, 'settings.json');
    const old = fs.existsSync(settings) ? JSON.parse(fs.readFileSync(settings)) : {};
    fs.writeFileSync(settings, JSON.stringify({ ...old, subagentModels: { review: 'obsolete' }, subagentBudgets: { review: { maxIterations: 1 } } }));
    const config = await api('/api/config');
    assert(!('subagentModels' in config || 'subagentBudgets' in config), 'retired overrides stay off the wire');
    assert.doesNotMatch(fs.readFileSync(path.join(opts.webRoot, 'index.html'), 'utf8'), /sa-custom|sa-types|subagent-panel/);
    const empty = await api(first);
    assert.deepEqual(empty, { projectId: a, revision: 'empty', profiles: [] });
    const profile = { name: '甲骨文审校员', description: 'Check line references', systemPrompt: 'Keep uncertain readings marked.', tools: ['read_file'] };
    await api(first, { projectId: a, revision: empty.revision, profile }, 405);
    const save = (sid, draft, approve) => bridges.get(sid).saveGeneratedSubagent(draft, approve, new AbortController().signal);
    assert.equal(await save(session, profile, async () => false), undefined);
    assert.deepEqual(await api(first), empty);

    // Another approved proposal wins while the first preview is open.
    await assert.rejects(save(session, { ...profile, name: 'Stale draft' }, async preview => {
      assert.equal(preview.manualOnly, true);
      await save(teammate, profile, async () => true);
      return true;
    }), { status: 409 });
    const saved = await api(first);
    const id = saved.profiles[0].id;
    assert.match(id, /^[a-f0-9-]+$/);
    assert.deepEqual(saved, { projectId: a, revision: saved.revision, profiles: [{ ...profile, id }] });
    assert.equal(bridges.get(session).customSubagents().profiles[0].name, profile.name);
    // The run tool accepts either a normalized name or an exact role ID.
    for (const name of [id, id.toUpperCase()]) {
      await assert.rejects(save(session, { ...profile, name }, async () => true), /already exists|conflict/i);
    }
    assert.deepEqual(await api(first), saved, 'a new name must not shadow a saved ID');
    assert.equal(bridges.get(other).customSubagents().profiles.length, 0);
    assert(!JSON.stringify(await api('/api/projects')).includes(profile.systemPrompt));
    const body = { projectId: a, revision: saved.revision, id };
    for (const method of ['PATCH', 'DELETE']) {
      await api(first, body, 403, method, { Origin: 'https://foreign.invalid' });
      await api(second, { ...body, revision: 'empty' }, 409, method);
      await api(first, { ...body, projectId: b }, 409, method);
      await api(first, { ...body, profile }, 400, method);
      await api(first, { ...body, id: 'invalid' }, 400, method);
      await api(first, { ...body, revision: 'empty' }, 409, method);
    }
    await api(first, body, 409, 'PATCH'); // No grant to revoke.
    await assert.rejects(save(session, { ...profile, name: 'Moved draft' }, async () => {
      await api('/api/projects', { action: 'members', id: b, add: [session] });
      return true;
    }), { status: 409 });
    assert.equal(bridges.get(session).customSubagents().projectId, b);
    assert.deepEqual(await api(second), { projectId: b, revision: 'empty', profiles: [] });
    assert.deepEqual(await api(first), saved);
    await hub.shutdown();
    await start();
    assert.deepEqual(await api(first), saved);
    await api(`/${teammate}/autocomplete`);
    assert.equal(bridges.get(teammate).customSubagents().profiles[0].name, profile.name);
    const deleted = await api(first, body, 200, 'DELETE');
    assert.deepEqual(deleted.profiles, []);
    assert.equal(bridges.get(teammate).customSubagents().profiles.length, 0);
    await api(first, body, 409, 'DELETE');
    assert.equal((await api(second)).projectId, b);
  } finally { await hub.shutdown(); }
});

test('generated roles reject overrides and preserve legacy limits without overwriting corrupt data', () => {
  const e = env();
  const dir = path.join(e.dir, 'roles');
  const {CustomSubagentStore,prepareCustomWriteGrant}=e.load('src/custom-subagents.ts');
  const store = new CustomSubagentStore(dir);
  fs.mkdirSync(dir,{recursive:true});
  assert.throws(()=>prepareCustomWriteGrant(['NUL .txt'],e.dir,dir), /exact project-relative/);
  assert.deepEqual([...prepareCustomWriteGrant(['NUL notes.txt'],e.dir,dir).paths],['NUL notes.txt']);
  const profile = { name: 'Reviewer', systemPrompt: 'Check terms.', tools: [] };
  const prepare = draft => store.prepareGenerated('project A', draft);
  const pending = prepare(profile);
  assert.equal(store.read('project A').profiles.length, 0);
  const snapshot = pending.commit();
  assert.throws(() => pending.commit(), { status: 409 });
  assert.throws(() => prepare({ ...profile, name: 'Ｒｅｖｉｅｗｅｒ' }), { status: 400 });
  for (const extra of [{ id: snapshot.profiles[0].id }, { tools: ['bash'] }, { model: 'fixture-fast' }, { maxIterations: 4 }, { budgetTokens: 1000 }]) {
    assert.throws(() => prepare({ ...profile, name: 'Other', ...extra }), { status: 400 });
  }
  const [file] = fs.readdirSync(dir).map(name => path.join(dir, name));
  const legacy = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert(!Object.hasOwn(legacy.profiles[0], 'maxIterations'));
  assert(!Object.hasOwn(legacy.profiles[0], 'budgetTokens'));
  Object.assign(legacy.profiles[0], { maxIterations: 4, budgetTokens: 1000 });
  fs.writeFileSync(file, JSON.stringify(legacy));
  prepare({ ...profile, name: 'Other' }).commit();
  const [old] = store.read('project A').profiles;
  assert.equal(old.maxIterations, 4);
  assert.equal(old.budgetTokens, 1000);
  const waiting = prepare({ ...profile, name: 'Pending' });
  fs.writeFileSync(file, 'corrupt');
  assert.throws(() => store.read('project A'), { status: 503 });
  assert.throws(() => waiting.commit(), { status: 503 });
  assert.throws(() => prepare(profile), { status: 503 });
  assert.equal(fs.readFileSync(file, 'utf8'), 'corrupt');
  assert.equal(store.read('project B').profiles.length, 0);
});
