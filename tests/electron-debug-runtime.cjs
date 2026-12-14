// macOS: npm run build && ELECTRON_RUN_AS_NODE=1 node_modules/.bin/electron tests/electron-debug-runtime.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
(async () => {
  assert.ok(process.versions.electron);
  const {preflightRestrictedDebugTests: probe, runRestrictedDebugTests: run} = await import('../dist/workflows/debug-tool.js');
  const root = fs.realpathSync(path.resolve(__dirname, '..'));
  const signal = new AbortController().signal;
  assert.equal(await probe(root, signal), undefined);
  const dir = fs.mkdtempSync(path.join(__dirname, 'runtime-check-'));
  try {
    const file = path.join(dir, 'check.cjs');
    fs.writeFileSync(file, `require('node:test')('restricted', () => {
      const assert = require('node:assert/strict');
      assert.ok(process.versions.electron);
      for (const scope of ['fs.write', 'child', 'worker', 'addons']) assert.equal(process.permission.has(scope), false);
      assert.equal(process.permission.has('fs.read', '/private/etc/hosts'), false);
    });`);
    const test = [path.relative(root, file)];
    const result = await run(root, test, signal);
    assert.equal(result.passed, true, result.summary);
    fs.writeFileSync(file, `require('node:test')('must fail', () => { throw Error('expected'); });`);
    assert.equal((await run(root, test, signal)).passed, false);
  } finally { fs.rmSync(dir, {recursive:true, force:true}); }
  if (process.execPath.startsWith('/Users/')) {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-outside-'));
    try { assert.match(await probe(fs.realpathSync(outside), signal), /Electron could not verify/); }
    finally { fs.rmdirSync(outside); }
  }
  console.log('PASS Electron restricted runtime');
})().catch(e => { console.error(e); process.exitCode = 1; });
