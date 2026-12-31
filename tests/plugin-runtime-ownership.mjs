import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-ownership-'));
process.env.AGENT_SH_HOME = home;
for (const key of Object.keys(process.env)) if (/(API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key)) delete process.env[key];
globalThis.fetch = async () => { throw Error('External network disabled'); };
test.after(() => fs.rmSync(home, { recursive: true, force: true }));
const { createCore } = await import('agent-sh');
const { activateAgent } = await import('agent-sh/agent');
const { pluginScope, preparePluginRegistrations, prepareScopedHandlers } = await import('../dist/plugin-runtime.js');

function kernel(t) {
  const core = createCore({});
  t.after(() => core.kill());
  const owned = prepareScopedHandlers(core.handlers);
  const ctx = core.extensionContext({ quit() {} });
  preparePluginRegistrations(ctx);
  activateAgent(ctx);
  preparePluginRegistrations(ctx);
  return { ctx, handlers: core.handlers, a: pluginScope(ctx, owned), b: pluginScope(ctx) };
}

test('uninstall retires the desktop ownership marker on retained tool snapshots', async t => {
  const { ctx } = kernel(t);
  const dir = fs.mkdtempSync(path.join(home, 'desktop-'));
  const id = 'ashub-desktop-control', root = path.join(dir, 'extensions', id);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: id, type: 'module', version: '1.0.0' }));
  fs.writeFileSync(path.join(root, 'ashub-plugin.json'), JSON.stringify({ id, schemaVersion: 2,
    entries: { session: 'index.js', application: 'app.mjs' }, configNamespaces: [] }));
  fs.writeFileSync(path.join(root, 'app.mjs'), '');
  fs.writeFileSync(path.join(root, 'index.js'), `export default ctx => ctx.services.desktopControl.registerTool({
    name: 'desktop_fixture', description: 'fixture', input_schema: { type: 'object' }, execute() {} });`);
  const { PluginRuntime } = await import('../dist/plugin-runtime.js');
  const runtime = new PluginRuntime(path.join(dir, 'settings.json'), undefined, undefined, undefined, undefined, undefined, async () => false);
  t.after(() => runtime.close());
  await runtime.load(ctx);
  const tool = ctx.agent.getTools().find(item => item.name === 'desktop_fixture');
  assert(tool && runtime.ownsDesktopTool(tool));
  const plugin = runtime.status.find(entry => entry.name === id);
  assert.equal(plugin?.state, 'loaded');
  runtime.uninstall(plugin.id);
  assert(!ctx.agent.getTools().some(item => item.name === tool.name));
  assert.equal(runtime.ownsDesktopTool(tool), false);
});

function absent(handlers, ...keys) {
  for (const key of keys) {
    assert.equal(handlers.hasBase(key), false, key);
    assert.equal(handlers.has(key), false, key);
    assert.equal(handlers.list().includes(key), false, key);
    assert.equal(handlers.call(key), undefined, key);
  }
}

test('native bases unwind independently of advice, including scopes without an adapter', t => {
  const { ctx, handlers, a, b } = kernel(t);
  const key = 'ownership:probe';
  const off = handlers.define(key, () => 'host');
  a.ctx.advise(key, next => `a(${next()})`);
  a.ctx.define(key, () => 'first');
  b.ctx.define(key, () => 'second');
  b.ctx.advise(key, next => `b(${next()})`);
  b.ctx.advise('ownership:advice-only', next => next());
  assert.equal(ctx.call(key), 'b(a(second))');
  a.dispose();
  assert.equal(ctx.call(key), 'b(second)');
  b.dispose();
  assert.equal(ctx.call(key), 'host');
  off();
  absent(handlers, key, 'ownership:advice-only');
});

test('explicit tool removal and unload release execution and schema without deleting other bases', t => {
  const { ctx, handlers, a, b } = kernel(t);
  const tool = { name: 'ownership_probe', description: 'plugin', input_schema: { type: 'object' }, execute: () => 'plugin' };
  const key = `tool:${tool.name}`, schema = `${key}:schema`;
  const off = handlers.define(key, () => 'host');
  a.ctx.agent.registerTool(tool);
  assert.equal(ctx.call(key), 'plugin');
  assert.equal(ctx.call(schema).description, 'plugin');
  a.ctx.agent.unregisterTool(tool.name);
  assert.equal(ctx.call(key), 'host');
  absent(handlers, schema);
  off();
  b.ctx.agent.registerTool(tool);
  b.ctx.agent.registerTool({...tool,name:'other_probe'});
  a.ctx.onDispose(()=>a.ctx.agent.unregisterTool('other_probe'));
  const removed=[];
  ctx.bus.on('command:unregister',({name})=>removed.push(name));
  a.ctx.onDispose(()=>a.ctx.bus.emit('command:unregister',{name:'other_probe'}));
  a.dispose();
  assert.deepEqual(removed,[]);
  assert.equal(ctx.call('tool:other_probe'), 'plugin');
  assert.equal(ctx.call(key), 'plugin');
  const newer = handlers.define(key, () => 'newer');
  b.dispose();
  assert.equal(ctx.agent.getTools().some(item => item.name === tool.name), false);
  assert.equal(ctx.call(key), 'newer');
  newer();
  absent(handlers, key, schema);
});

test('unloading a plugin cannot unregister host callbacks it never acquired', async t => {
  const { ctx, a } = kernel(t);
  const calls = [];
  for (const suffix of ['', 'Pipe', 'PipeAsync']) {
    const event = 'ownership:host' + suffix;
    const fn = value => { calls.push(suffix); return value; };
    ctx.bus['on' + suffix](event, fn);
    a.ctx.onDispose(() => a.ctx.bus['off' + suffix](event, fn));
  }
  a.dispose();
  ctx.bus.emit('ownership:host', {});
  ctx.bus.emitPipe('ownership:hostPipe', {});
  await ctx.bus.emitPipeAsync('ownership:hostPipeAsync', {});
  assert.deepEqual(calls, ['', 'Pipe', 'PipeAsync']);
});

test('pipe restoration preserves interleaved definitions and does not revive disposed skills', t => {
  const { ctx, handlers, a, b } = kernel(t);
  const key = 'instruction:ownership', skill = 'skill:ownership:view';
  ctx.agent.registerInstruction('ownership', 'host');
  a.ctx.define(key, () => 'middle');
  a.ctx.agent.registerSkill('ownership', 'first', '/first');
  b.ctx.agent.registerInstruction('ownership', 'last');
  b.ctx.agent.registerSkill('ownership', 'last', '/last');
  b.ctx.agent.removeInstruction('ownership');
  const current = () => ctx.bus.emitPipe('agent:instructions', { instructions: [] }).instructions.filter(i => i.name === 'ownership').map(i => i.text);
  assert.deepEqual(current(), ['middle']);
  a.dispose();
  assert.deepEqual(current(), ['host']);
  assert.equal(ctx.call(skill).description, 'last');
  b.dispose();
  ctx.agent.removeInstruction('ownership');
  absent(handlers, key, skill);
});
