import assert from 'node:assert/strict';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
test('Antigravity catalog shares one probe, preserves startup diagnostics and clears them on recovery', {
  skip: process.platform === 'win32' || process.env.ASHUB_TEST_EXCLUDED === '1', timeout: 15000,
}, async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ashub-agy-catalog-'));
  const original = process.env;
  process.env = { PATH: dir, TMPDIR: dir, HOME: dir, AGENT_SH_HOME: dir };
  t.after(async () => { process.env = original; await fsp.rm(dir, { recursive: true, force: true }); });
  const log = path.join(dir, 'calls'), mode = path.join(dir, 'mode');
  await fsp.writeFile(path.join(dir, 'agy'), `#!${process.execPath}
const fs = require('node:fs');
const mode = fs.readFileSync(${JSON.stringify(mode)}, 'utf8');
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(log)}, method+'\\n');
  const send = body => console.log(JSON.stringify({jsonrpc:'2.0',id,...body}));
  if (method === 'initialize') return mode === 'handshake' ? undefined : send({result:{protocolVersion:1}});
  if (method !== 'session/new' || params.mcpServers.length || mode === 'stall') return;
  if (mode === 'auth') return send({error:{code:-32000,message:'Authentication required: PRIVATE'}});
  if (mode === 'offline') return send({error:{code:-32603,message:'Network lost: PRIVATE'}});
  if (mode === 'tls' || mode === 'recover') {
    if (mode === 'recover') fs.writeFileSync(${JSON.stringify(mode)}, 'ok');
    return send({error:{code:-32603,message:'net/http: TLS handshake timeout'}});
  }
  const availableModels = mode === 'ok' ? [{modelId:'fixture'}] : [];
  send({result:{sessionId:'PRIVATE',models:{availableModels}}});
});`, {mode:0o755});
  const { ACP_STARTUP_TIMEOUT_MS, ACP_CATALOG_TIMEOUT_MS } = await import('../dist/bridges/acp.js');
  const events=[], startup=(await import('node:diagnostics_channel')).channel('alpha:acp:startup');
  const observe=event=>events.push(event);
  startup.subscribe(observe);
  t.after(()=>startup.unsubscribe(observe));
  const { createDesktopIntegrations, optionalProvider, refreshLocalModels, integrationAvailabilityRevision } = await import('../dist/integrations.js');
  await createDesktopIntegrations(async () => 'DIRECT');
  const current = () => optionalProvider('antigravity');
  const refresh = () => refreshLocalModels('antigravity', true);
  const calls = async () => (await fsp.readFile(log, 'utf8')).trim().split('\n');
  const failed = code => {
    assert.equal(current().unavailable, true);
    assert.equal(current().unavailableCode, code);
    assert.deepEqual(current().models, []);
    assert.doesNotMatch(JSON.stringify(current()), /PRIVATE/);
  };
  await fsp.writeFile(mode, 'auth');
  await Promise.all([refresh(), refresh()]);
  failed('login_required');
  assert.match(current().unavailableReason, /agy acp --login/);
  const revision = integrationAvailabilityRevision();
  await fsp.writeFile(mode, 'empty');
  await refresh();
  failed('catalog_empty');
  assert(integrationAvailabilityRevision() > revision);
  assert(ACP_CATALOG_TIMEOUT_MS > ACP_STARTUP_TIMEOUT_MS && ACP_STARTUP_TIMEOUT_MS > 10000);
  await fsp.writeFile(mode, 'stall');
  const deadline = t.mock.method(AbortSignal, 'timeout');
  t.mock.timers.enable({apis:['setTimeout']});
  const pending = refresh();
  const until = Date.now() + 5000;
  while ((await calls()).length < 6 && Date.now() < until) await new Promise(setImmediate);
  assert.equal(deadline.mock.calls[0].arguments[0], ACP_CATALOG_TIMEOUT_MS);
  assert.equal(ACP_STARTUP_TIMEOUT_MS, 60000);
  t.mock.timers.tick(31000); // still pending beyond the old 30s cutoff
  await new Promise(setImmediate);
  assert.equal(current().unavailableCode,'catalog_empty','slow discovery still in flight');
  t.mock.timers.tick(ACP_STARTUP_TIMEOUT_MS-31000);
  await pending;
  failed('session_new_timeout');
  assert.match(current().unavailableReason, /session\/new timed out/);
  t.mock.timers.reset();
  await fsp.writeFile(mode, 'ok');
  await refresh();
  assert.equal(current().models[0].id, 'antigravity/fixture');
  assert.equal(current().unavailableReason, undefined);
  assert.equal(current().unavailableCode, undefined);
  assert.deepEqual(await calls(), Array(4).fill(['initialize', 'session/new']).flat());
  await fsp.writeFile(mode, 'handshake');
  t.mock.timers.enable({apis:['setTimeout']});
  const stalled = refresh();
  const stopAt=Date.now()+5000;
  while ((await calls()).length < 9 && Date.now() < stopAt) await new Promise(setImmediate);
  assert.equal((await calls()).at(-1), 'initialize');
  t.mock.timers.tick(15000);
  await stalled;
  failed('initialize_timeout');
  assert.deepEqual(events.map(e=>e.outcome),['login_required','ready','session_new_timeout','ready','initialize_timeout']);
  assert.deepEqual(events.map(e=>e.catalogSize),[undefined,0,undefined,1,undefined]);
  assert.equal(events.at(-1).sessionMs,0);
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE/);
  t.mock.timers.reset();
  // Last known IDs may inform the UI, but must not allow task routing.
  await fsp.writeFile(mode, 'offline');
  for (let i=0;i<2;i++) {
    await refresh(); failed('session_new');
    assert.deepEqual(current().cachedModelIds, ['antigravity/fixture']);
  }
  const beforeTLS=(await calls()).length;
  await fsp.writeFile(mode, 'recover');
  await Promise.all([refresh(),refresh()]);
  assert.equal(current().models[0].id,'antigravity/fixture');
  await fsp.writeFile(mode, 'tls');
  await refresh(); failed('session_new');
  assert.deepEqual((await calls()).slice(beforeTLS),Array(4).fill(['initialize','session/new']).flat());
  await fsp.writeFile(mode, 'auth'); await refresh(); failed('login_required');
  assert.equal(current().cachedModelIds, undefined);
  await fsp.writeFile(mode, 'ok'); await refresh();
  assert.equal(current().models[0].id, 'antigravity/fixture');
  assert.equal(current().cachedModelIds, undefined);
});

test('Antigravity availability follows the desktop build, not plugin preferences', {timeout:30000}, async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ashub-agy-avail-'));
  const home = path.join(dir, 'home'), cwd = path.join(dir, 'project');
  // Keep Windows' case-insensitive environment and normal shell discovery.
  // The fake backend below already prevents launching an actual CLI.
  const overrides = { TMPDIR: dir, AGENT_SH_HOME: home, ASHUB_TOKEN: 'agy-project-test' };
  const savedEnv = Object.keys(overrides).map(key => [key, process.env[key]]);
  let hub;
  t.after(async () => {
    try { await hub?.shutdown(); }
    finally {
      for (const [key,value] of savedEnv) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
  await Promise.all([fsp.mkdir(home), fsp.mkdir(cwd)]);
  const omitted = process.env.ASHUB_TEST_EXCLUDED === '1';
  await fsp.writeFile(path.join(home, 'settings.json'), JSON.stringify({
    disabledBuiltins: ['codex-provider'], 'ashub.integrations.disabled': ['google-antigravity'],
  }));
  Object.assign(process.env, overrides);
  const { startHub } = await import('../dist/hub.js');
  const { AshBridge } = await import('../dist/bridges/ash.js');
  const { createDesktopIntegrations } = await import('../dist/integrations.js');
  const registry = await createDesktopIntegrations(() => Promise.resolve('DIRECT'));
  // Distinguish a registered backend failing to launch from an omitted backend, without running a real CLI.
  const backends = registry.backends.map(b => b.kind === 'antigravity'
    ? { ...b, makeBridge() { throw Error('fixture CLI unavailable'); } } : b);
  let failInit = false;
  class FailingBridge extends AshBridge {
    async init() { throw Error('fixture initialization failed'); }
  }
  hub = startHub({ host: '127.0.0.1', port: 0, webRoot: path.resolve(import.meta.dirname, '../web'),
    desktopIntegrations: { ...registry, backends }, makeBridge: opts => failInit ? new FailingBridge(opts) : new AshBridge(opts),
  });
  if (!hub.server.listening) await once(hub.server, 'listening');
  const request = async (route, body, status = 200, method = body === undefined ? 'GET' : 'POST') => {
    const r = await fetch(`http://127.0.0.1:${hub.server.address().port}${route}`, {
      method, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer agy-project-test', 'content-type': 'application/json' },
    });
    const text = await r.text();
    assert.equal(r.status, status, `${route}: ${text}`);
    return status === 200 ? JSON.parse(text) : text;
  };
  const available = async () => (await request('/integrations')).conversationBackends.some(b => b.kind === 'antigravity');
  assert.equal(await available(), !omitted);
  assert(!(await request('/api/plugins')).plugins.some(p => p.id.startsWith('builtin:')));
  for (const id of ['builtin:integration:google-antigravity', 'builtin:provider:gemini']) {
    for (const enabled of [false, true]) {
      await request('/api/plugins', { id, enabled }, 400, 'PUT');
      assert.equal(await available(), !omitted);
    }
  }
  failInit = true;
  assert.match(await request('/sessions', { cwd }, 500), /fixture initialization failed/);
  assert.deepEqual(await request('/sessions'), []);
  failInit = false;
  const { instanceId } = await request('/sessions', { cwd });
  for (const route of ['/sessions', `/${instanceId}/backend`]) {
    const error = await request(route, { kind: 'antigravity', cwd }, omitted ? 403 : 422);
    if (!omitted) assert.match(error, /fixture CLI unavailable/);
    assert.deepEqual((await request('/sessions')).map(s => [s.instanceId, s.kind]), [[instanceId, 'agent']]);
  }
});
