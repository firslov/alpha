const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { createUsageReporter } = require('../electron/usage.cjs');

function setup(t, options = {}) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-usage-'));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  let time = Date.parse('2026-10-07T15:59:00Z'), active = false;
  const requests = [];
  const opts = {
    userData, version: '0.20.2', now: () => time, isActive: () => active,
    transport: { request(url) { requests.push(url); throw Error('offline'); } },
    ...options,
  };
  const reporter = createUsageReporter(opts);
  t.after(() => reporter.stop());
  return {
    reporter, opts, requests,
    async tick(ms = 0, foreground = true) {
      time += ms;
      active = foreground;
      reporter.tick();
      await new Promise(setImmediate);
    },
  };
}

function assertDisabled(reporter) {
  assert.equal(reporter.enabled, false);
  for (const enabled of [true, false]) {
    assert.deepEqual(reporter.setEnabled(enabled), { ok: false, enabled: false });
    assert.equal(reporter.enabled, false);
    assert.equal(reporter.getInstallId(), '');
  }
}

test('Alpha never reports in background, foreground, at Shanghai midnight or after an hour', async t => {
  const f = setup(t);
  assertDisabled(f.reporter);
  f.reporter.start();
  await f.tick(0, false);
  await f.tick();
  await f.tick(120000);
  await f.tick(3600000);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(fs.readdirSync(f.opts.userData), []);
});

test('Offline transport is never contacted, even after retry interval and stop', async t => {
  const f = setup(t, { disabled: false });
  f.reporter.start();
  await f.tick();
  await f.tick();
  await f.tick(15 * 60000);
  f.reporter.stop();
  await f.tick(3600000);
  assert.deepEqual(f.requests, []);
});

test('No transient or persisted installation ID across restarts', t => {
  const f = setup(t);
  assertDisabled(f.reporter);
  assertDisabled(createUsageReporter(f.opts));
  assert.deepEqual(fs.readdirSync(f.opts.userData), []);
});

test('Environment opt-out and unwritable storage never allow opt-in or ID generation', t => {
  assertDisabled(setup(t, { disabled: true }).reporter);
  const accesses = [];
  const deny = () => { accesses.push('access'); throw Error('permission denied'); };
  const f = setup(t, { fileSystem: { ...fs, readFileSync: deny, writeFileSync: deny } });
  assertDisabled(f.reporter);
  assert.deepEqual(accesses, []);
});

for (const contents of ['broken', '{"enabled":true}']) {
  test(`Legacy preferences (${contents}) cannot enable activity or be overwritten`, async t => {
    const f = setup(t);
    const file = path.join(f.opts.userData, 'usage-preferences.json');
    fs.writeFileSync(file, contents);
    const next = createUsageReporter(f.opts);
    t.after(() => next.stop());
    assertDisabled(next);
    next.start();
    next.tick();
    await new Promise(setImmediate);
    assert.deepEqual(f.requests, []);
    assert.equal(fs.readFileSync(file, 'utf8'), contents);
  });
}

test('Updater keeps the Alpha feed on errors, during download and after the old cooldown', () => {
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const setupCode = source.slice(source.indexOf('let availableUpdateVersion'), source.indexOf('// MRU order')) +
    source.slice(source.indexOf('function setupAutoUpdater()'), source.indexOf('function setupIPC()'));
  const [base] = source.match(/const UPDATE_BASE_URL = [^;]+;/);
  const feeds = [], errors = [], progress = [];
  let time = 1000000, checks = 0;
  const autoUpdater = Object.assign(new EventEmitter(), {
    setFeedURL: feed => feeds.push({ ...feed }),
    checkForUpdates: async () => { checks++; },
  });
  const mainWindow = {
    isDestroyed: () => false, setProgressBar: value => progress.push(value),
    webContents: { send(channel, message) { if (channel === 'update-error') errors.push(message); } },
  };
  vm.runInNewContext(`${base}\n${setupCode}\nsetupAutoUpdater();`, {
    require: id => { assert.equal(id, '../package.json'); return { updateFeed: 'https://updates.example.test/' }; },
    process: { platform: process.platform }, app: new EventEmitter(),
    autoUpdater, mainWindow, isAdhocSigned: false, Date: { now: () => time }, console: { error() {} },
  });
  assert.equal(autoUpdater.autoDownload, false);
  autoUpdater.emit('error', Error('offline'));
  autoUpdater.emit('download-progress', { percent: 50 });
  autoUpdater.emit('error', Error('interrupted'));
  time += 15 * 60000;
  autoUpdater.emit('error', Error('timeout'));
  assert.deepEqual(progress, [-1, 0.5, -1, -1]);
  assert.deepEqual(errors, ['offline', 'interrupted', 'timeout']);
  assert.deepEqual(feeds, [{ provider: 'generic', url: 'https://updates.example.test/' }]);
  assert.equal(autoUpdater.requestHeaders, undefined);
  assert.equal(checks, 0);
});
