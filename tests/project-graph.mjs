import test from 'node:test';
import assert from 'node:assert/strict';
import harness from './harness.cjs';

const { env, fs, Res } = harness;

test('retired project reports fall through without reading membership or workflow data', async t => {
  const e = env();
  t.after(() => fs.rmSync(e.dir, { recursive: true, force: true }));
  const { handleProjectRequest } = e.load('src/transport/project-http.ts');
  const runtime = {
    projects: { list: t.mock.fn(() => [{ id: 'p', sessionIds: [] }]) },
    workLedger: t.mock.fn(),
  };
  for (const report of ['graph', 'usage']) {
    const req = { method: 'GET', url: `/api/projects/p/${report}?sessionId=a`, socket: { remoteAddress: '127.0.0.1' } };
    const res = new Res();
    assert.equal(await handleProjectRequest(req, res, runtime), false, report);
    assert.equal(res.writableEnded, false);
  }
  assert.equal(runtime.projects.list.mock.callCount(), 0);
  assert.equal(runtime.workLedger.mock.callCount(), 0);
});
