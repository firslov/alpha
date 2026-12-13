import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const home = mkdtempSync(join(tmpdir(), 'nine-peer-page-'));
const previous = process.env.AGENT_SH_HOME;
process.env.AGENT_SH_HOME = home;
test.after(() => {
  if (previous === undefined) delete process.env.AGENT_SH_HOME;
  else process.env.AGENT_SH_HOME = previous;
  rmSync(home,{recursive:true,force:true});
});
const { createConversationAccess } = await import('../dist/services/conversation-service.js');

function fixture(messages) {
  const project = {id:'project', sessionIds:['lead','peer']};
  const peer = {id:'peer',title:'Peer',kind:'agent',bridge:{snapshot:async options => {
    assert.equal(options.skipTokens,true);
    return {messages};
  }}};
  const access = createConversationAccess('lead', {
    projects:{list:() => [project]}, sessions:new Map([['lead',{id:'lead',kind:'agent'}],['peer',peer]]),
    withContextLock:async (target,fn) => {assert.equal(target,peer); return fn();},
  });
  return {access,peer,project};
}

test('peer read keeps the requested tail, not a full array of matching history', async t => {
  const maxima = [];
  for (const n of [10_000,2_200_000]) {
    const messages = new Array(n).fill({role:'assistant',content:'past'});
    const tail = Array.from({length:10},(_,i) => `line ${i}`);
    tail.forEach((content,i) => { messages[n-10+i] = {role:'user',content}; });
    // Measure materialized filter and output rows, excluding the supplied snapshot.
    let filtered = 0;
    messages.filter = function(...args) {
      const result = Array.prototype.filter.apply(this,args);
      filtered = Math.max(filtered,result.length);
      return result;
    };
    const {access} = fixture(messages);
    const page = await access.read('peer',10);
    assert.deepEqual(page.messages.map(m => m.text),tail);
    assert.equal(page.total,n);
    const maxRows = Math.max(filtered,page.messages.length);
    t.diagnostic(JSON.stringify({total:page.total,filtered,returned:page.messages.length,maxRows}));
    maxima.push(maxRows);
  }
  assert.deepEqual(maxima,[10,10]);
});

test('total counts only visible text, retaining original order, formatting and Unicode bounds', async () => {
  const messages = Object.freeze([
    {role:'user',content:'before'}, null, {role:'system',content:'skip'}, {role:'assistant',content:' \t '},
    {role:'user',content:'[Project skills available: hidden]'}, {role:'assistant',content:null,tool_calls:[]},
    {role:'user',content:[{text:' a'}, {type:'image_url'}, {text:'b\n'}]}, {role:'tool',content:'skip'},
    {role:'assistant',content:'x'.repeat(1999)+'😀tail'}, {role:'user',content:[{type:'image_url'}]},
  ]);
  const {access} = fixture(messages);
  const expected = [{role:'user',text:'before',truncated:false}, {role:'user',text:' a  b\n',truncated:false},
    {role:'assistant',text:'x'.repeat(1999),truncated:true}];
  for (const limit of [1,2,3,40]) {
    assert.deepEqual(await access.read('peer',limit), {id:'peer',title:'Peer',messages:expected.slice(-limit),total:3});
  }
  for (const limit of [0,1.1,41]) await assert.rejects(access.read('peer',limit),/limit/);
  assert.equal((await fixture([]).access.read('peer',10)).total,0);
});

test('after a snapshot await, cancellation and removal still reject before reading messages', async () => {
  for (const scenario of ['cancel','detach']) {
    const {access,peer,project} = fixture([]), controller = new AbortController();
    peer.bridge.snapshot = async () => {
      if (scenario === 'cancel') controller.abort();
      else project.sessionIds.pop();
      return {get messages() { assert.fail('stale snapshot was inspected'); }};
    };
    await assert.rejects(access.read('peer',10,controller.signal),scenario === 'cancel' ? {name:'AbortError'} : /outside this project/);
  }
});
