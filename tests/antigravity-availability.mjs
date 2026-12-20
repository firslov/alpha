import assert from 'node:assert/strict';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
test('Antigravity chat cannot outlive the backend chosen at creation', {timeout:30000}, async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'ashub-agy-avail-'));
  const home = path.join(dir, 'home'), cwd = path.join(dir, 'project');
  const savedEnv = process.env;
  let hub;
  t.after(async () => {
    try { await hub?.shutdown(); }
    finally { process.env = savedEnv; await fsp.rm(dir, { recursive: true, force: true }); }
  });
  await Promise.all([fsp.mkdir(home), fsp.mkdir(cwd)]);
  await fsp.writeFile(path.join(home, 'settings.json'), JSON.stringify({ disabledBuiltins: ['codex-provider'] }));
  process.env = { ...savedEnv, PATH: dir, TMPDIR: dir, AGENT_SH_HOME: home, ASHUB_TOKEN: 'agy-project-test' };
  const { startHub } = await import('../dist/hub.js');
  const { AshBridge } = await import('../dist/bridges/ash.js');
  const { createDesktopIntegrations } = await import('../dist/integrations.js');
  const start = async () => {
    hub = startHub({ host: '127.0.0.1', port: 0, webRoot: path.resolve(import.meta.dirname, '../web'),
      desktopIntegrations: await createDesktopIntegrations(() => Promise.resolve('DIRECT')),
      makeBridge: opts => new AshBridge(opts),
    });
    if (!hub.server.listening) await once(hub.server, 'listening');
  };
  const request = async (route, body, status = 200, method = body === undefined ? 'GET' : 'POST') => {
    const r = await fetch(`http://127.0.0.1:${hub.server.address().port}${route}`, {
      method, body: JSON.stringify(body), signal: AbortSignal.timeout(8000),
      headers: { authorization: 'Bearer agy-project-test', 'content-type': 'application/json' },
    });
    const text = await r.text();
    assert.equal(r.status, status, `${route}: ${text}`);
    return status === 200 ? JSON.parse(text) : text;
  };
  await start();
  const toggle = enabled => request('/api/plugins', {id:'builtin:integration:google-antigravity',enabled}, 200, 'PUT');
  for (const switching of [false, true]) await t.test(`${switching ? 'switching an unused chat' : 'creating a standalone chat'} cannot cross an off/on cycle`, async t => {
    const temp = path.join(dir, 'ordinary-chat');
    await fsp.mkdir(temp, { recursive: true });
    const from = switching && (await request('/sessions', { cwd: temp })).instanceId;
    const before = (await request('/sessions')).map(s => s.instanceId).sort();
    const method = switching ? 'readFile' : 'stat', original = fsp[method];
    const target = switching ? path.join(home, 'hub-sessions', 'pinned.json') : temp;
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    let seen = false;
    const paused = t.mock.method(fsp, method, async (...args) => {
      if (!seen && args[0] === target) { seen = true; entered.resolve(); await release.promise; }
      return original(...args);
    });
    const result = fetch(`http://127.0.0.1:${hub.server.address().port}${switching ? `/${from}/backend` : '/sessions'}`, {
      method:'POST', headers:{authorization:'Bearer agy-project-test','content-type':'application/json'},
      body:JSON.stringify({kind:'antigravity', cwd:temp}), signal:AbortSignal.timeout(8000),
    });
    try { await Promise.race([entered.promise, result.then(() => assert.fail('Preflight was not held'))]); await toggle(false); await toggle(true); }
    finally { release.resolve(); paused.mock.restore(); }
    const response = await result;
    assert.equal(response.status,409,await response.text());
    assert.deepEqual((await request('/sessions')).map(s => s.instanceId).sort(), before, 'no replacement or removal');
  });
});
