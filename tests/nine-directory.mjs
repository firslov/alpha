import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHostAccess } from '../dist/services/host-service.js';
import { SessionService } from '../dist/services/session-service.js';

function fixture(t, groups) {
  const home = mkdtempSync(join(tmpdir(), 'nine-directory-'));
  const old = process.env.AGENT_SH_HOME;
  process.env.AGENT_SH_HOME = home;
  t.after(() => {
    if (old === undefined) delete process.env.AGENT_SH_HOME;
    else process.env.AGENT_SH_HOME = old;
    rmSync(home, {recursive:true, force:true});
  });
  const service = new SessionService({busy:s => !!s.isProcessing, thinking:() => 'default'});
  const sessions = service.sessions, calls = {lists:0, models:0};
  function add(id, options = {}) {
    sessions.set(id, {id, kind:'agent', title:id, cwd:home, ...options});
  }
  add('lead', {bridge:{getModels:async () => { calls.models++; return {models:[{model:'demo'}]}; }}});
  const host = createHostAccess('lead', {sessions, projects:{list:() => {calls.lists++; return groups;}},
    describe:service.describe, version:() => service.events.version()});
  return {host, sessions, calls, add, service};
}

test('both host catalogs inspect a linear number of roster entries', async t => {
  const n = 1000, ids = Array.from({length:n}, (_,i) => i ? `s-${i}` : 'lead');
  let reads = 0;
  const sessionIds = new Proxy(ids, { get(target, key, receiver) {
    if (typeof key === 'string' && /^\d+$/.test(key)) reads++;
    return Reflect.get(target,key,receiver);
  }});
  const {host, add, calls} = fixture(t, [{id:'home',name:'Home',sessionIds}]);
  for (const id of ids.slice(1)) add(id, {provider:'antigravity'});
  const local = await host.catalog(undefined,'project'), localReads = reads;
  assert.equal(calls.models,0);
  reads = 0;
  const full = await host.catalog(), fullReads = reads;
  assert.deepEqual(calls,{lists:2,models:1});
  assert.deepEqual(local.conversations.map(s => s.id), ids.slice(1));
  assert.deepEqual(full.conversations.map(s => s.id), ids);
  assert(full.conversations.every(s => s.projectId === 'home'));
  t.diagnostic(JSON.stringify({n,localReads,fullReads}));
  assert(localReads <= 3*n && fullReads <= 3*n);
});

test('membership is request-local, first match wins and retired workers are never offered', async t => {
  const home = {id:'home',name:'Home',sessionIds:['lead','review','reader','missing','closing','external']};
  const other = {id:'other',name:'Other',sessionIds:['outside','private','reader']};
  const {host, add, sessions, service} = fixture(t, [home,other]);
  add('reader', {projectAccess:'read-only', isProcessing:true});
  add('outside'); add('loose', {projectAccess:'read-only'}); add('closing', {_closing:true});
  add('external', {kind:'antigravity'});
  for (const id of ['review','private','detached']) add(id, {kind:'antigravity',projectWorker:true});
  const project = () => host.catalog(undefined,'project');
  const local = await project();
  assert.deepEqual(local.conversations.map(s => s.id), ['reader']);
  const [reader] = local.conversations;
  assert.equal(reader.projectAccess,'read-only');
  assert.equal(reader.busy,true);
  assert.equal(local.models,undefined);
  const full = await host.catalog();
  assert.deepEqual(full.conversations.map(s => s.id), ['lead','reader','outside','loose']);
  assert.deepEqual(full.conversations, full.conversations.map(row => service.describe(sessions.get(row.id), [home,other])));
  assert.equal(full.conversations[1].projectId,'home');
  assert.equal(full.conversations[3].projectAccess,undefined);
  assert.equal(full.conversations[3].projectId,null);
  sessions.get('lead').bridge.getModels = async () => {
    home.sessionIds.shift(); other.sessionIds.unshift('lead');
    return {models:[]};
  };
  const moved = await host.catalog();
  assert.equal(moved.currentProjectId,'other');
  assert(!moved.conversations.some(s=>s.projectWorker));
  assert.deepEqual((await project()).conversations.map(s => s.id), ['outside','reader']);
  other.sessionIds.shift();
  assert.deepEqual((await project()).conversations,[]);
  delete sessions.get('lead').bridge.getModels;
  assert(!(await host.catalog()).conversations.some(s => s.projectWorker));
  await assert.rejects(host.catalog(AbortSignal.abort(),'project'), {name:'AbortError'});
});
