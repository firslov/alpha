import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CollaborationTasks } from '../dist/collaboration.js';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'nine-notify-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  return { dir, tasks:new CollaborationTasks(dir) };
}
const notice = (key, mode = 'steer') => ({ requestKey:key, message:key, text:key, queueId:key, mode, state:'pending', createdAt:1000 });

test('notification preparation, attention and consumption skip 1,000 quiet same-source receipts', async t => {
  const { tasks } = fixture(t);
  const quiet = new Set();
  for (let i = 0; i < 1000; ++i) {
    const task = tasks.create('lead','past','past','past');
    tasks.finish(task.id, 'completed');
    quiet.add(task.id);
  }
  const watched = tasks.create('lead','watch','watch','watch');
  const worker = tasks.create('lead','worker','work','work');
  const get = tasks.get.bind(tasks);
  let phase, reads = {};
  tasks.get = id => {
    if (quiet.has(id)) reads[phase] = (reads[phase] ?? 0) + 1;
    return get(id);
  };
  phase = 'quiet';
  tasks.event('lead','agent:query',{query:'ordinary'});
  phase = 'prepare';
  tasks.prepareSignal(worker.id, notice('decision'));
  tasks.finish(worker.id, 'completed');
  phase = 'attention';
  const result = await tasks.waitMany([{id:watched.id}],0,undefined,undefined,undefined,'lead');
  assert.deepEqual(result.attention.map(row => row.taskId), [worker.id]);
  phase = 'consume';
  tasks.event('lead','agent:steer-submit',{queueId:'decision',query:'decision'});
  assert.equal(tasks.signalReceipt(worker.id,'decision').state,'consumed');
  phase = 'after';
  tasks.event('lead','agent:cancelled',{});
  t.diagnostic(`Quiet receipt lookups by phase: ${JSON.stringify(reads)}`);
  assert.deepEqual(reads, {});
});

test('uncertain, queue and turn notices settle only for their own source, even after task completion', async t => {
  const { tasks } = fixture(t);
  const make = (source, key, mode) => {
    const {id} = tasks.create(source,'worker','work','work');
    tasks.prepareSignal(id, notice(key, mode));
    tasks.finish(id,'completed');
    return id;
  };
  const turn = make('lead','turn','turn'), queued = make('lead','queue','queue');
  const steer = make('lead','steer','steer'), other = make('other','steer','steer');
  tasks.updateSignal(steer,'steer',{state:'uncertain'});
  const watched = tasks.create('lead','watch','watch','watch');
  assert.equal((await tasks.waitMany([{id:watched.id}],0,undefined,undefined,undefined,'lead')).reason,'timeout');
  tasks.event('lead','agent:error',{});
  assert.equal(tasks.signalReceipt(steer,'steer').state,'dropped');
  assert.equal(tasks.signalReceipt(other,'steer').state,'pending');
  tasks.event('lead','agent:queued-submit',{queueId:'foreign',query:'prefix turn'});
  assert.equal(tasks.signalReceipt(turn,'turn').state,'pending');
  tasks.event('lead','agent:query',{query:'prefix turn'});
  tasks.event('lead','agent:queued-submit',{queueId:'queue',query:'edited'});
  assert.equal(tasks.signalReceipt(turn,'turn').state,'consumed');
  assert.equal(tasks.signalReceipt(queued,'queue').state,'modified');
  const appended = make('lead','original','turn');
  tasks.event('lead','agent:query',{query:'original with edits'});
  assert.equal(tasks.signalReceipt(appended,'original').state,'modified');
  const get = tasks.get.bind(tasks);
  tasks.get = id => { assert.fail(`settled event revisited ${id}`); };
  tasks.event('lead','agent:cancelled',{});
  tasks.get = get;
});

test('new notices do not repeatedly scan expired tasks; a clock rollback still enforces the limit', t => {
  const {tasks}=fixture(t), past=new Set();
  const send=(i,createdAt)=>{
    const {id}=tasks.create('lead','worker','work','work');
    tasks.prepareSignal(id,{...notice(`decision-${i}`),createdAt,state:'consumed'});
    return id;
  };
  for(let i=0;i<6;i++)past.add(send(i,1000));
  send(6,61000);
  const get=tasks.get.bind(tasks);let oldReads=0;
  tasks.get=id=>{if(past.has(id))oldReads++;return get(id);};
  send(7,61000);assert.equal(oldReads,0);
  assert.throws(()=>send(8,60000),/6 per minute/);
});

test('restart interrupts pending notices but preserves coordinator rate limits; replacement forgets old ownership', t => {
  const { tasks, dir } = fixture(t);
  const ids = Array.from({length:6}, (_, i) => {
    const {id} = tasks.create('lead',`worker-${i}`,'work','work');
    tasks.prepareSignal(id,notice(`key-${i}`));
    if (i === 0) tasks.updateSignal(id,'key-0',{state:'consumed'});
    tasks.finish(id,'completed');
    return id;
  });
  const fresh = new CollaborationTasks(dir);
  assert.equal(fresh.signalReceipt(ids[1],'key-1').state,'interrupted');
  const current = fresh.create('lead','current','work','work');
  assert.throws(() => fresh.prepareSignal(current.id,notice('next')), /6 per minute/);
  fresh.create('other','peer','new','new',ids[0]);
  fresh.prepareSignal(current.id,notice('next'));
  fresh.create('other','peer','new','new',current.id);
  fresh.get = id => { assert.fail(`interrupted or replaced receipt revisited ${id}`); };
  fresh.event('lead','agent:cancelled',{});
  fresh.event('other','agent:cancelled',{});
});
