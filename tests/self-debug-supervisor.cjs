const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: tick } = require('node:timers/promises');
const { launch } = require('../scripts/self-debug.cjs');

class Child extends EventEmitter {
  connected = true;
  sent = [];
  killed = [];
  send(msg) { this.sent.push(msg); }
  say(type, fields) { this.emit('message', { type, ...fields }); }
  kill(signal = 'SIGTERM') { this.killed.push(signal); }
  exit(code = 0, signal = null) {
    this.connected = false;
    this.emit('exit', code, signal);
    this.emit('close', code, signal);
    return tick();
  }
}

const ticket = { conversation: 'memory-only', revision: 4 };
const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');
function fixture(t, args = ['--self-debug']) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-supervisor-test-'));
  function write(file, data = 'old') {
    const dest = path.join(root, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, data);
  }
  for (const file of ['package.json', 'dist/host-runtime.js', 'electron/main.cjs', 'web/index.html',
    'examples/extensions/desktop-control/native/capture', 'web/.git/config', 'web/.env',
    'examples/extensions/plugin/node_modules/nested/index.js', 'src/source.ts']) write(file);
  write('node_modules/electron/index.js', "module.exports = 'fake-electron'");
  const signals = new EventEmitter();
  const apps = [], builds = [];
  function spawn(file, argv, options) {
    const child = Object.assign(new Child(), { file, argv, options, dir: argv[0] });
    (path.basename(file) === 'fake-electron' ? apps : builds).push(child);
    return child;
  }
  const done = launch(args, { root, spawn, signals, env: { PATH: '/bin', SECRET: 'no', NODE_OPTIONS: 'no' } });
  t.after(() => {
    signals.emit('SIGTERM', 'SIGTERM');
    for (const child of [...apps, ...builds]) if (child.connected) child.exit();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function prepare(app = apps.at(-1)) {
    app.say('ready');
    app.say('build', { id: 'a' });
    await builds.at(-1).exit();
    assert.deepEqual(app.sent.at(-1), { type: 'built', id: 'a' });
    app.say('restart', { id: 'a', ticket });
    return app;
  }
  return { apps, builds, signals, root, write, done, prepare };
}

test('normal launch forwards arguments without IPC or snapshots', async t => {
  const args = ['--other', 'two words'];
  const { apps: [app], root, done } = fixture(t, args);
  assert.deepEqual(app.argv, ['.', ...args]);
  assert.equal(app.options.cwd, root);
  assert.equal(app.options.stdio, 'inherit');
  await app.exit(7);
  assert.equal(await done, 7);
});

test('private snapshots, fixed build, clean exit barrier and one ready-gated resume', async t => {
  const { apps, builds, root, write, done, prepare, signals } = fixture(t);
  const [first] = apps;
  const temp = path.dirname(first.dir);
  assert.deepEqual(first.argv, [first.dir, '--self-debug']);
  assert.equal(first.options.stdio[3], 'ipc');
  assert.equal(first.options.cwd, root);
  assert.deepEqual(first.options.env, { PATH: '/bin' });
  if (process.platform !== 'win32') assert.equal(fs.statSync(first.dir).mode & 0o077, 0);
  assert.equal(read(first.dir, 'examples/extensions/desktop-control/native/capture'), 'old');
  assert.equal(fs.realpathSync(path.join(first.dir, 'node_modules')), fs.realpathSync(path.join(root, 'node_modules')));
  for (const file of ['web/.git', 'web/.env', 'src', 'examples/extensions/plugin/node_modules']) {
    assert.equal(fs.existsSync(path.join(first.dir, file)), false);
  }
  first.say('ready');
  assert.deepEqual(first.sent, []);
  write('dist/host-runtime.js', 'new');
  await prepare();
  assert.equal(apps.length, 1);
  assert.equal(read(first.dir, 'dist/host-runtime.js'), 'old');
  const [npm] = builds;
  assert.deepEqual([npm.file, ...npm.argv], process.platform === 'win32'
    ? ['cmd.exe', '/d', '/s', '/c', 'npm run build:dev'] : ['npm', 'run', 'build:dev']);
  assert.equal(npm.options.cwd, root);
  assert.deepEqual(npm.options.env, first.options.env);
  first.say('restart', { id: 'a', ticket: 'replacement' });
  write('dist/host-runtime.js', 'later');
  await first.exit();
  const second = apps[1];
  assert.notEqual(second.dir, first.dir);
  assert.equal(read(second.dir, 'dist/host-runtime.js'), 'new');
  assert.deepEqual(second.sent, []);
  second.say('ready');
  second.say('ready');
  assert.deepEqual(second.sent, [{ type: 'resume', ticket, rollback: false }]);
  await second.exit(2);
  assert.equal(await done, 2);
  assert.equal(apps.length, 2);
  assert.equal(fs.existsSync(temp), false);
  assert.equal(read(root, 'dist/host-runtime.js'), 'later');
  assert.equal(read(root, 'node_modules/electron/index.js'), "module.exports = 'fake-electron'");
  assert.deepEqual(signals.eventNames(), []);
});

test('invalid, cancelled, failed and mismatched builds cannot authorize restart', async t => {
  const { apps, builds, root, done } = fixture(t);
  const [app] = apps;
  app.say('build', { id: 'early' });
  app.say('ready');
  app.say('build', { id: 17 });
  assert.equal(builds.length, 0);
  const id = 'a; not a command';
  app.say('build', { id });
  app.say('restart', { id, ticket });
  app.say('cancel', { id });
  assert.equal(builds[0].killed.length, 1, 'cancel stops a stuck builder');
  await builds[0].exit();
  assert.deepEqual(app.sent, []);
  app.say('build', { id });
  await builds[1].exit(1);
  assert.ok(app.sent.at(-1).error);
  app.say('restart', { id, ticket });
  app.say('build', { id });
  await builds[2].exit();
  app.say('cancel', { id });
  app.say('restart', { id, ticket });
  app.say('build', { id });
  fs.unlinkSync(path.join(root, 'package.json'));
  await builds[3].exit();
  assert.ok(app.sent.at(-1).error);
  app.say('restart', { id, ticket });
  await app.exit();
  assert.equal(apps.length, 1);
  assert.equal(await done, 0);
});

test('a successful build needs a matching, uncancelled restart after built', async t => {
  const { apps, builds, done } = fixture(t);
  const [app] = apps;
  app.say('ready');
  app.say('build', { id: 'a' });
  app.say('restart', { id: 'a', ticket });
  await builds[0].exit();
  app.say('restart', { id: 'b', ticket });
  app.say('restart', { id: 'a' });
  await app.exit();
  assert.equal(apps.length, 1);
  assert.equal(await done, 0);
});

for (const reason of ['nonzero', 'failed', 'timeout', 'SIGABRT', 'SIGFPE']) {
  test(`pre-ready ${reason}: wait for termination, then resume only the prior runtime`, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { apps, prepare, write, root, done } = fixture(t);
    write('web/index.html', 'candidate');
    const first = await prepare();
    await first.exit();
    const candidate = apps[1];
    if (reason === 'failed') candidate.say('failed');
    if (reason === 'timeout') t.mock.timers.tick(60_000);
    if (reason === 'failed' || reason === 'timeout') {
      assert.deepEqual(candidate.killed, ['SIGTERM']);
      candidate.say('ready');
      assert.deepEqual(candidate.sent, []);
      assert.equal(apps.length, 2);
    }
    if (reason === 'timeout') {
      t.mock.timers.tick(5_000);
      assert.equal(candidate.killed.at(-1), 'SIGKILL');
      await candidate.exit(null, 'SIGKILL');
    } else if (reason.startsWith('SIG')) await candidate.exit(null, reason);
    else await candidate.exit(reason === 'nonzero' ? 3 : 0);
    const fallback = apps[2];
    assert(fallback,'startup failure must relaunch the previous runtime');
    assert.equal(fallback.dir, first.dir);
    assert.equal(read(fallback.dir, 'web/index.html'), 'old');
    assert.equal(read(root, 'web/index.html'), 'candidate');
    assert.deepEqual(fallback.sent, []);
    fallback.say('ready');
    fallback.say('ready');
    assert.deepEqual(fallback.sent, [{ type: 'resume', ticket, rollback: true }]);
    await fallback.exit();
    assert.equal(await done, 0);
  });
}

for (const reason of ['crash', 'signal', 'quit', 'cancel', 'stop', 'normal exit', 'user quit', 'rollback fails']) {
  test(`no relaunch loop: ${reason}`, async t => {
    const { apps, prepare, signals, done } = fixture(t);
    const first = await prepare();
    if (reason === 'stop') signals.emit('SIGINT', 'SIGINT');
    if (reason === 'quit') first.say('quit');
    if (reason === 'cancel') first.say('cancel', { id: 'a' });
    await first.exit(reason === 'crash' ? 1 : 0, reason === 'signal' ? 'SIGTERM' : null);
    if (reason === 'normal exit') await apps[1].exit();
    if (reason === 'user quit') {
      apps[1].say('quit');
      await apps[1].exit(1);
    }
    if (reason === 'rollback fails') {
      await apps[1].exit(1);
      await apps[2].exit(1);
    }
    assert.equal(apps.length, ({ 'normal exit': 2, 'user quit': 2, 'rollback fails': 3 })[reason] ?? 1);
    await done;
  });
}

test('stop terminates build and child; late build cannot publish a candidate', async t => {
  const { apps: [app], builds, signals, done } = fixture(t);
  app.say('ready');
  app.say('build', { id: 'a' });
  signals.emit('SIGTERM', 'SIGTERM');
  assert.deepEqual(app.killed, ['SIGTERM']);
  assert.equal(builds[0].killed.length, 1);
  await app.exit();
  await builds[0].exit();
  assert.deepEqual(app.sent, []);
  assert.equal(await done, 143);
});

test('sixth handoff refused before build or shutdown', async t => {
  const { apps, builds, prepare, done } = fixture(t);
  for (let i = 0; i < 5; i++) await (await prepare()).exit();
  const last = apps.at(-1);
  last.say('ready');
  last.say('build', { id: 'extra' });
  assert.match(last.sent.at(-1).error, /limit/i);
  assert.equal(builds.length, 5);
  await last.exit();
  assert.equal(await done, 0);
});
