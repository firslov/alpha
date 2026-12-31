import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-resource-session-'));
process.env.HOME = process.env.AGENT_SH_HOME = home;
for (const key of Object.keys(process.env)) if (/API_KEY|AUTH_TOKEN|ACCESS_TOKEN/.test(key)) delete process.env[key];
process.env.ASHUB_TOKEN = 'session-resource-fixture';
fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ disabledBuiltins: ['codex-provider'], 'ashub.permissions.autoApprove': true }));
const localFetch = globalThis.fetch;
globalThis.fetch = async () => { throw Error('No external requests in the session resource fixture'); };
test.after(() => { globalThis.fetch = localFetch; fs.rmSync(home, { recursive: true, force: true }); });
const { PluginInteractions } = await import('../dist/extensions/interactions.js');
const { ExtensionMessages } = await import('../dist/services/extension-messages.js');

// Invoke the real registered tool without a provider. Only far-future synthetic drafts, no run action.
test('two live native conversations follow all-conversation approval, not file consent or a cached preference', { timeout: 15000 }, async t => {
  const root = fileURLToPath(new URL('../', import.meta.url));
  fs.cpSync(path.join(root, 'examples/extensions/scheduled-tasks'), path.join(home, 'extensions/scheduled-tasks'), { recursive: true });
  const { startHub } = await import('../dist/hub.js');
  const { AshBridge } = await import('../dist/bridges/ash.js');
  const bridges = new Map();
  const hub = startHub({ host: '127.0.0.1', port: 0, webRoot: path.join(root, 'web'), makeBridge(opts) {
    const bridge = new AshBridge(opts);
    bridges.set(opts.sessionId, bridge);
    return bridge;
  } });
  t.after(() => hub.shutdown());
  if (!hub.server.listening) await once(hub.server, 'listening');
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  async function api(route, body, method = body ? 'POST' : 'GET') {
    const res = await localFetch(base + route, { method, headers: { Authorization: 'Bearer session-resource-fixture',
      'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(4000) });
    const text = await res.text(); assert.equal(res.status, 200, text); return JSON.parse(text);
  }
  const feature = (await api('/api/extensions')).features.find(p=>p.name==='定时任务');
  assert(feature?.pluginId && feature.enabled);
  const plugin = { id:feature.pluginId };
  const setAutomatic = value => api('/api/settings/auto-approve', { autoApprove: value, scope:'all' }, 'PUT');
  const rows = async () => (await api(`/api/plugin-resources/${encodeURIComponent(plugin.id)}/tasks`)).view.rows;
  const prompts = [];
  async function session() {
    const { instanceId } = await api('/sessions', { cwd: home, kind: 'agent' });
    const bridge = bridges.get(instanceId); await bridge.ready();
    const tool = bridge.extCtx.agent.getTools().find(tool => tool.name === 'scheduled_task_create');
    assert(tool, 'current bridge must advertise the session creation tool');
    let answer = 'denied';
    bridge.onEvent(event => {
      if (event.name !== 'permission:request') return;
      prompts.push({ id: instanceId, ...event.payload });
      if (answer !== 'hold') bridge.decidePermission(event.payload.requestId, answer, false);
    });
    return { id: instanceId, bridge, setAnswer: value => { answer = value; },
      create: (title, signal = new AbortController().signal) => bridge.core.handlers.call('tool:execute', {
        id: `fixture-${title}`, name: tool.name, tool, signal,
        args: { title, message: `only ${title}`, timezone: 'UTC', cadence: 'interval', intervalMinutes: 10080 },
      }) };
  }
  const a = await session(), b = await session();
  assert.notEqual(a.id, b.id);
  assert.equal((await a.create('denied')).isError, true);
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].manualOnly, true);
  assert.equal(prompts[0].explicit, true);
  assert.equal(prompts[0].scope, 'once');
  const preview = JSON.stringify(prompts[0].items);
  assert(preview.includes(a.id) && preview.includes('only denied') && preview.includes('下一次执行'));
  assert.equal((await rows()).length, 0);
  await setAutomatic(true);
  const saves = await Promise.all([a.create('alpha'), b.create('bravo')]);
  for (const save of saves) assert.equal(save.exitCode, 0, save.content);
  assert.equal(prompts.length, 1);
  const list = await rows();
  assert.equal(list.length, 2);
  for (const [title, owner] of [['alpha', a], ['bravo', b]]) {
    const edit = list.find(row => row.title === title).actions.find(item => item.id === 'edit');
    const resource = `/api/plugin-resources/${encodeURIComponent(plugin.id)}/tasks`;
    const { view } = await api(resource, { action: edit.id, values: edit.values });
    assert.equal(view.form.fields.find(field => field.id === 'targetId').value, owner.id);
  }
  await assert.rejects(async () => a.bridge.core.handlers.call('ashub:resource:invoke', { resource: 'tasks', action: 'save', values: {} }), /unavailable/);
  b.bridge.readOnlyContext = true;
  assert.equal((await b.create('readonly')).isError, true);
  b.bridge.readOnlyContext = false;
  await setAutomatic(false);
  a.setAnswer('approved');
  assert.equal((await a.create('approved')).exitCode, 0);
  assert.equal((await b.create('denied-again')).isError, true);
  assert.deepEqual(prompts.map(p => p.id), [a.id, a.id, b.id]);
  b.setAnswer('hold');
  async function hold(title, signal) {
    const before = prompts.length;
    const pending = b.create(title, signal);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(prompts.length, before + 1);
    return { pending, request: prompts.at(-1).requestId };
  }
  const controller = new AbortController();
  const aborted = await hold('abort', controller.signal);
  controller.abort();
  assert.equal((await aborted.pending).isError, true);
  const stopped = await hold('stop');
  b.bridge.cancel();
  assert.equal((await stopped.pending).isError, true);
  const stale = await hold('stale');
  b.bridge.readOnlyContext = true;
  b.bridge.decidePermission(stale.request, 'approved', false);
  assert.equal((await stale.pending).isError, true);
  b.bridge.readOnlyContext = false;
  assert.deepEqual((await rows()).map(row => row.title).sort(), ['alpha', 'approved', 'bravo']);
  let sequence = 0;
  const manage = (owner, action, args = {}) => {
    const name = `scheduled_task_${action}`;
    const tool = owner.bridge.extCtx.agent.getTools().find(t => t.name === name);
    assert(tool, name);
    return owner.bridge.core.handlers.call('tool:execute', {
      id: `manage-${++sequence}`, name, tool, args, signal: new AbortController().signal,
    });
  };
  const jobs = async owner => JSON.parse((await manage(owner, 'list')).content).records;
  const [job] = await jobs(b);
  assert.deepEqual((await jobs(b)).map(j => j.title), ['bravo']);
  const ref = {id: job.id, revision: job.revision};
  assert.equal((await manage(a, 'update', {...ref, title: 'foreign'})).isError, true);
  assert.equal((await manage(a, 'delete', ref)).isError, true);
  b.setAnswer('denied');
  assert.equal((await manage(b, 'update', {...ref, title: 'reject'})).isError, true);
  await setAutomatic(true);
  const changed = await manage(b, 'update', {...ref, cadence: 'weekdays', time: '18:00'});
  assert.equal(changed.exitCode, 0, changed.content);
  const [updated] = await jobs(b);
  assert.equal(updated.message, 'only bravo');
  assert.equal(updated.time, '18:00');
  assert.equal(updated.intervalMinutes, undefined);
  assert.notEqual(updated.revision, ref.revision);
  assert.equal((await manage(b, 'delete', ref)).isError, true);
  const fresh = {id: job.id, revision: updated.revision};
  assert.equal((await manage(b, 'delete', fresh)).isError, true);
  assert.equal(prompts.at(-1).manualOnly, true);
  assert.equal((await jobs(b)).length, 1);
  b.setAnswer('approved');
  const removed = await manage(b, 'delete', fresh);
  assert.equal(removed.exitCode, 0, removed.content);
  assert.deepEqual(await jobs(b), []);
  assert.equal((await jobs(a)).length, 2);
  await setAutomatic(false);
  b.setAnswer('hold');
  const waiting = await hold('shutdown');
  await hub.shutdown();
  assert.equal((await waiting.pending).isError, true);
  assert.equal(bridges.size, 2);
});

test('session creation admits only same-plugin, opted-in ordinary grants; rechecks consent at admission and revokes failed grants', async t => {
  const app = new AbortController(), host = new AbortController();
  const messages = new ExtensionMessages(path.join(home, 'session-resource-grants.json'), {
    target: id => ({ title: id, binding: id }), busy: () => true, dispatch: () => assert.fail('must not submit') });
  const bound = messages.bind('p', app.signal);
  t.after(() => messages.close());
  let auto = true, revokeBeforeAdmission = false, committed = 0, issued, approval = false, lastPreview;
  const ui = new PluginInteractions(messages, () => {}, host.signal, async (_plugin, run) => {
    if (revokeBeforeAdmission) auto = false;
    return run();
  }, undefined, undefined, undefined, undefined, () => auto);
  const resource = { sessionCreate: 'save', view: () => ({ rows: ['other targets'] }), prepare(action, values) {
    assert.equal(action, 'save'); assert.equal(values.targetId, 'here');
    const authorization = { targetId: 'here', template: 'exact body', label: 'fixture', minIntervalMs: 60000 };
    return { autoApproveMessage: true, authorization, ...values.plan, execute(grantId) {
      issued = grantId;
      if (values.fail) throw Error('write failed');
      committed++; return resource.view();
    } };
  } };
  const register = ui.bind('p', app.signal).register;
  const unregister = register('records', resource);
  register('not-enabled', { ...resource, sessionCreate: undefined });
  register('project', { ...resource, projectScoped: true });
  const create = (values, extra = {}, plugin = 'p') => ui.invokeSession(plugin, 'here', { resource: 'records', action: 'save', values, ...extra },
    async preview => { lastPreview = preview; return approval; }, () => {});
  for (const key of ['targetId', 'revision', 'id']) await assert.rejects(create({ [key]: 'not allowed' }));
  for (const arg of [{ action: 'edit' }, { resource: 'not-enabled' }, { resource: 'project' }, { pluginId: 'p' }]) await assert.rejects(create({}, arg));
  await assert.rejects(create({}, {}, 'other-plugin'));
  for (const plan of [{ authorization: null }, { workflowPolicy: {} }, { entryAuthorization: {} }, { sharingAuthorization: {} },
    { backgroundAuthorization: {} }, ...[{ targetId: 'elsewhere' }, { recoverQueued: true }, { projectId: 'p' }].map(change => ({
      authorization: { targetId: 'here', label: 'fixture', template: 'text', minIntervalMs: 0, ...change } }))]) await assert.rejects(create({ plan }));
  assert.equal(issued, undefined);
  assert.equal(lastPreview, undefined);
  revokeBeforeAdmission = true;
  await assert.rejects(create({}), /denied/);
  assert.equal(lastPreview.manualOnly, true);
  assert.equal(issued, undefined);
  revokeBeforeAdmission = false; auto = true;
  await assert.rejects(create({ plan: { autoApproveMessage: false } }), /denied/);
  assert.equal(lastPreview.requireInteraction,true,'manual-only edits such as reactivating a paused schedule cannot inherit global approval');
  assert.deepEqual(await create({}), { created: true });
  assert.equal(bound.authorization(issued).revoked, false);
  await assert.rejects(create({ fail: true }), /write failed/);
  assert.equal(bound.authorization(issued).revoked, true);
  const previousGrant = issued;
  auto = false;
  await assert.rejects(ui.invokeSession('p', 'here', { resource: 'records', action: 'save', values: {} }, async () => {
    unregister(); register('records', resource); return true;
  }, () => {}), /changed/);
  assert.equal(issued, previousGrant);
  assert.equal(committed, 1);
});
