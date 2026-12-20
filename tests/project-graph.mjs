import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { once } from 'node:events';
import harness from './harness.cjs';
const { env, fs, path, root, Bridge } = harness;

test('graph joins only current, verified receipts and projects no work or task text', t => {
  const e = env();
  const { projectGraph } = e.load('src/services/project-graph.ts');
  const { dispatchId } = e.load('src/services/conversation-service.ts');
  const file = path.join(e.dir, 'work.sqlite');
  const db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    fs.rmSync(e.dir, {recursive:true, force:true});
  });
  db.exec('CREATE TABLE work(project,owner,name,data,PRIMARY KEY(project,owner,name)); CREATE TABLE work_rounds(project,owner,name,round,data)');
  const receipts = new Map();
  function attempt(requestKey, state) {
    const id = dispatchId('a', requestKey);
    receipts.set(id, {id, state, sourceId:'a', recipientId:'b', projectId:'p', text:'SECRET', dispatch:{projectId:'p',requestKey}});
    return {requestKey,taskId:id,message:'SECRET'};
  }
  const old = attempt('archived', 'completed');
  const first = attempt('firstKey', 'failed'), retry = attempt('retryKey', 'completed');
  const steps = [{id:'build',member:'b',dependsOn:[],output:'SECRET',attempts:[first,retry]},
    {id:'check',member:'b',dependsOn:['build'],attempts:[]},
    {id:'local',executor:{kind:'python',script:'SECRET'},dependsOn:[],attempts:[]}];
  const raw = {goal:'SECRET',spec:{iteration:{maxRounds:4}},iteration:{round:2,history:[old]},steps};
  const put = db.prepare('INSERT OR REPLACE INTO work VALUES(?,?,?,?)');
  const save = () => put.run('p','a','plan',JSON.stringify(raw));
  save();
  put.run('other','a','SECRET',JSON.stringify(raw));
  db.prepare('INSERT INTO work_rounds VALUES(?,?,?,?,?)').run('p','a','plan',1,JSON.stringify([{...steps[0],attempts:[old]}]));
  const read = () => JSON.parse(JSON.stringify(projectGraph('p',['a','b'],receipts,()=>file)));
  assert.deepEqual(read(), {projectId:'p',partial:false,plans:[{work:'plan',owner:'a',round:2,maxRounds:4,steps:[
    {id:'build',member:'b',dependsOn:[],attempts:2,state:'review',taskIds:[first.taskId,retry.taskId]},
    {id:'check',member:'b',dependsOn:['build'],attempts:0,state:'waiting',taskIds:[]},
    {id:'local',member:null,dependsOn:[],attempts:0,state:'ready',taskIds:[]},
  ]}]});
  raw.iteration.history.push({round:1,outcome:'progress',reason:'Checked',verified:[old]});
  steps[0].title='Build artifacts'; save();
  const graph=read().plans[0];
  assert.equal(graph.steps[0].title,'Build artifacts');
  assert.deepEqual(graph.timeline,[{round:1,outcome:'progress',reason:'Checked'}]);
  raw.iteration.history.pop(); delete steps[0].title;
  // Old plans can contain a never-dispatched review and an unreviewed receipt.
  steps.push({id:'old',member:'b',mode:'inline-review',attempts:[]});
  retry.reviewOnly=true; save();
  assert.deepEqual(read().plans[0].steps.map(s=>s.state),['unavailable','waiting','ready','unavailable']);
  retry.review={decision:'accepted'}; save();
  assert.deepEqual(read().plans[0].steps.map(s=>s.state),['accepted','ready','ready','unavailable']);
  steps.at(-1).member='removed'; save();
  const retired=read().plans[0].steps.at(-1);
  assert.equal(retired.member,null); assert.equal(retired.state,'unavailable');
  steps.pop(); delete retry.reviewOnly; delete retry.review;
  for (const state of ['timed_out', 'denied', 'unavailable']) {
    steps.at(-1).attempts = [{localReceipt:{state}}];
    save();
    assert.equal(read().plans[0].steps.at(-1).state, 'failed');
  }
  steps.at(-1).attempts = [];
  raw.iteration.round = 9;
  raw.spec.iteration.maxRounds = Number.MAX_SAFE_INTEGER;
  save();
  const high = read();
  assert.equal(high.partial,false);
  assert.equal(high.plans[0].round,9);
  assert.equal(high.plans[0].maxRounds,Number.MAX_SAFE_INTEGER);
  for (const invalid of [0,9.5,'9',Number.MAX_SAFE_INTEGER + 1]) {
    raw.iteration.round = invalid; save();
    assert.deepEqual(read(),{projectId:'p',partial:true,plans:[]});
  }
  raw.iteration.round = 9;
  raw.spec.iteration.maxRounds = Number.MAX_SAFE_INTEGER + 1; save();
  const badMax = read();
  assert.equal(badMax.partial,true);
  assert.equal(badMax.plans[0].maxRounds,undefined);
  raw.spec.iteration.maxRounds = 12; save();
  const task = receipts.get(retry.taskId);
  for (const state of ['queued','running','failed','completed']) {
    task.state = state;
    assert.equal(read().plans[0].steps[0].state,state === 'completed' ? 'review' : state);
  }
  raw.iteration.state = 'active';
  first.review = retry.review = {decision:'revise'}; save();
  assert.equal(read().plans[0].steps[2].state,'ready');
  const third = attempt('thirdKey','completed');
  steps[0].attempts.push(third); save();
  assert.equal(read().plans[0].steps[2].state,'ready');
  third.review = {decision:'revise'}; save();
  assert.deepEqual(read().plans[0].steps.map(s=>s.state),['revise','blocked','blocked']);
  steps[0].attempts.pop();
  for (const scope of [undefined,'plan','step']) {
    retry.review = {decision:'blocked',...(scope ? {block:{scope,resumeWhen:'SECRET'}} : {})}; save();
    const projection=read();
    assert.deepEqual(projection.plans[0].steps.map(s=>s.state),
      scope==='step'?['blocked','waiting','ready']:['blocked','blocked','blocked']);
    assert.ok(!JSON.stringify(projection).includes('SECRET'));
  }
  retry.review = {decision:'accepted',reason:'SECRET'}; save();
  assert.deepEqual(read().plans[0].steps.map(s=>s.state),['accepted','ready','ready']);
  for (const patch of [{projectId:'other'},{sourceId:'b'},{recipientId:'a'},{dispatch:{projectId:'p',requestKey:'forgedKey'}}]) {
    receipts.set(task.id,{...task,...patch});
    const result = read();
    assert.equal(result.partial,true);
    assert.deepEqual(result.plans[0].steps[0].taskIds,[first.taskId]);
    assert.equal(result.plans[0].steps[0].state,'unknown');
  }
  steps[0].member = 'SECRET'; save();
  put.run('p','SECRET','hidden',JSON.stringify(raw));
  put.run('p','a','broken','{');
  put.run('p','a','huge',JSON.stringify({...raw,goal:'x'.repeat(1000001)}));
  const degraded = read();
  assert.equal(degraded.partial,true);
  assert.equal(degraded.plans.length,1);
  assert.equal(degraded.plans[0].steps[0].member,null);
  assert.doesNotMatch(JSON.stringify(degraded),/SECRET/);
});

test('local graph requires authentication and an existing project', async t => {
  const e = env();
  e.context.process.env.ASHUB_TOKEN = 'graph-test-token';
  const hub = e.hub().startHub({host:'127.0.0.1',port:0,webRoot:path.join(root,'web'),makeBridge:opts=>new Bridge(opts)});
  t.after(async () => { await hub.shutdown(); fs.rmSync(e.dir,{recursive:true,force:true}); });
  await once(hub.server,'listening');
  const base = `http://127.0.0.1:${hub.server.address().port}`;
  const headers = {Authorization:'Bearer graph-test-token','Content-Type':'application/json'};
  const post = async (url,body) => (await fetch(base+url,{headers,method:'POST',body:JSON.stringify(body)})).json();
  const {instanceId} = await post('/sessions',{cwd:e.dir});
  const [{id}] = await post('/api/projects',{action:'create',name:'Graph',cwd:e.dir,add:[instanceId]});
  const url = `${base}/api/projects/${id}/graph`;
  assert.equal((await fetch(url)).status,401);
  assert.equal((await fetch(`${base}/api/projects/missing/graph`,{headers})).status,404);
  const res = await fetch(url,{headers});
  assert.equal(res.status,200);
  assert.equal(res.headers.get('cache-control'),'no-store');
  assert.deepEqual(await res.json(),{projectId:id,partial:false,plans:[]});
});
