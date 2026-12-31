import assert from 'node:assert/strict';
import test from 'node:test';
import harness from './harness.cjs';

const {env, fs, path, req, Res} = harness;

function fixture(t) {
  const e = env();
  t.after(() => fs.rmSync(e.dir, {recursive: true, force: true}));
  const {ProjectStore} = e.load('src/projects.ts');
  const {CollaborationTasks} = e.load('src/collaboration.ts');
  const {handleProjectRequest} = e.load('src/transport/project-http.ts');
  const projects = new ProjectStore(path.join(e.dir, 'projects.json'));
  const [project] = projects.update({action: 'create', name: 'Team', cwd: e.dir, add: ['lead', 'worker']}, () => true);
  const dir = path.join(e.dir, 'tasks');
  const runtime = {projects, collaboration: new CollaborationTasks(dir), sessions: new Map()};
  const read = async (params = {}, status = 200) => {
    const url = '/api/projects/tasks?' + new URLSearchParams({projectId: project.id, ...params});
    const res = new Res();
    assert.equal(await handleProjectRequest(req({}, url, 'GET'), res, runtime), true);
    assert.equal(res.statusCode, status);
    return res;
  };
  const members = change => projects.update({action: 'members', id: project.id, ...change}, () => true);
  const reload = () => runtime.collaboration = new CollaborationTasks(dir);
  const move = () => projects.update({action: 'create', name: 'New team', cwd: e.dir, add: ['lead', 'worker']}, () => true)
    .find(p => p.id !== project.id).id;
  return {e, tasks: runtime.collaboration, read, members, reload, projectId: project.id, move};
}

test('a known task beyond the 100-row overview pages and downloads without listing receipts', async t => {
  const {e, tasks, read, reload} = fixture(t);
  const text = 'A'.repeat(7999) + '📎 partial reply';
  const {id: taskId} = tasks.create('lead', 'worker', 'review', 'private query');
  tasks.start(taskId);
  tasks.event('worker', 'agent:response-chunk', {blocks: [{type: 'text', text}]});
  tasks.finish(taskId, 'failed', 'fixture failure');
  const newer = [];
  for (let i = 0; i < 101; i++) {
    e.clock(200000 + i);
    const task = tasks.create('lead', 'worker', 'newer ' + i, 'query');
    tasks.finish(task.id, 'completed');
    newer.push(task.id);
  }
  const outside = tasks.create('lead', 'nonmember', 'other', 'other');
  tasks.finish(outside.id, 'cancelled');
  const restored = reload();
  const overview = (await read()).json();
  assert.deepEqual(overview.map(row => row.id), newer.reverse().slice(0, 100));
  assert(overview.every(row => !('text' in row) && !('query' in row)));

  const listing = t.mock.method(restored, 'list');
  const first = (await read({taskId})).json();
  assert.equal(first.delivery, null);
  assert.equal(first.nextOffset, 7999);
  assert.equal(first.hasMore, true);
  const last = (await read({taskId, offset: first.nextOffset})).json();
  assert.equal(last.hasMore, false);
  assert.equal(last.state, 'failed');
  assert.equal(last.error, 'fixture failure');
  assert.equal(first.text + last.text, text);
  const download = await read({taskId, download: 1});
  assert.equal(download.body, text);
  assert.equal(download.headers['Content-Disposition'], `attachment; filename="task-${taskId}.txt"`);
  assert.match((await read({taskId, offset: 8000}, 400)).body, /Invalid result offset/);
  assert.equal(listing.mock.callCount(), 0);
});

test('each page and download requires both participants to remain in the requested project', async t => {
  const {tasks, read, members, projectId, move} = fixture(t);
  const {id: taskId} = tasks.create('lead', 'worker', 'check', 'check', undefined, undefined, projectId);
  tasks.start(taskId);
  tasks.event('worker', 'agent:response-chunk', {blocks: [{type: 'text', text: 'partial output'}]});
  tasks.finish(taskId, 'cancelled');
  const missing = (await read({taskId: 'missing'}, 400)).body;
  assert.equal(missing, 'Error: Task unavailable');
  for (const id of ['lead', 'worker']) {
    assert.equal((await read({taskId})).json().state, 'cancelled');
    members({remove: [id]});
    assert.equal((await read({taskId, offset: 1}, 400)).body, missing);
    assert.equal((await read({taskId, download: 1}, 400)).body, missing);
    assert.deepEqual((await read()).json(), []);
    members({add: [id]});
    assert.equal((await read({taskId, download: 1})).body, 'partial output');
  }
  const moved = {projectId: move()};
  assert.deepEqual((await read(moved)).json(), []);
  assert.equal((await read({...moved, taskId, offset: 1}, 400)).body, missing);
  assert.equal((await read({...moved, taskId, download: 1}, 400)).body, missing);
});
