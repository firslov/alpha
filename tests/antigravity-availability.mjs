import assert from 'node:assert/strict';
import { once } from 'node:events';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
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
