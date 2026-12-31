import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { createPolicyFetch, withNetworkSession, registerNetworkEndpoint, readNetworkPolicy, writeNetworkPolicy } from '../dist/network-policy.js';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';

test('concurrent conversations keep separate routes across async work and global changes', async () => {
  const routes = [];
  let policy = { proxyEnabled: true, sessions: { aaaa: false, bbbb: true } };
  const proxied = async (_, init) => { routes.push(['proxy', init.body]); return new Response('proxy'); };
  const direct = async (_, init) => { assert(init.dispatcher); routes.push(['direct', init.body]); return new Response('direct'); };
  const send = createPolicyFetch(proxied, direct, () => policy);
  await assert.rejects(send('https://provider.invalid/v1', { headers: { bad: 'line\nbreak' } }), TypeError);
  await Promise.all(['aaaa', 'bbbb', 'cccc'].map(id => withNetworkSession(id, async () => {
    await new Promise(r => setImmediate(r));
    await send('https://provider.invalid/v1', { method: 'POST', body: id });
  })));
  assert.deepEqual(routes, [['direct','aaaa'],['proxy','bbbb'],['proxy','cccc']]);
  policy.proxyEnabled = false;
  assert.equal(await (await send('https://provider.invalid')).text(), 'direct');
  await withNetworkSession('bbbb', () => send('https://provider.invalid', { body: 'override' }));
  assert.deepEqual(routes.at(-1), ['proxy','override']);
});
test('Codex conversion server uses exact registered session and URL; cleanup is idempotent', async () => {
  const url = 'https://provider.invalid/responses';
  const policy = { proxyEnabled: true, sessions: { aaaa: false } };
  const send = createPolicyFetch(async () => new Response('proxy'), async () => new Response('direct'), () => policy);
  const clean = registerNetworkEndpoint(url, 'aaaa');
  const request = new Request(url, { headers: { session_id: 'aaaa' } });
  assert.equal(await (await send(request)).text(), 'direct');
  assert.equal(await (await send('https://other.invalid/responses', { headers: request.headers })).text(), 'proxy');
  const other = registerNetworkEndpoint(url, 'aaaa'); clean(); clean();
  assert.equal(await (await send(request)).text(), 'direct');
  other(); assert.equal(await (await send(request)).text(), 'proxy');
});
test('observed requests record the policy, never a guessed proxy path, including transport errors', async t => {
  const { observeCodexUsage } = await import('../dist/providers/codex-usage.js');
  const url='https://provider.invalid/responses', before=globalThis.fetch, events=[];
  const send=async()=>new Response('data: {"type":"response.completed","response":{}}\n\n');
  globalThis.fetch=createPolicyFetch(send,async()=>{throw Error('PRIVATE')},()=>({proxyEnabled:true,sessions:{aaaa:false}}));
  const unregister=registerNetworkEndpoint(url,'aaaa');
  const stops=['aaaa','bbbb'].map(id=>observeCodexUsage(url,id,()=>{},event=>events.push(event)));
  t.after(()=>{stops.forEach(stop=>stop());unregister();globalThis.fetch=before;});
  await Promise.all([assert.rejects(fetch(url,{headers:{session_id:'aaaa'}}),/PRIVATE/),fetch(url,{headers:{session_id:'bbbb'}}).then(r=>r.text())]);
  assert.equal(events.find(e=>e.phase==='error').networkPolicy,'direct');
  assert.equal(events.find(e=>e.phase==='complete').networkPolicy,'default');
  assert.doesNotMatch(JSON.stringify(events.map(({requestId,...event})=>event)),/PRIVATE|provider\.invalid|aaaa|bbbb/);
});

test('policy routing forwards one-shot headers intact to both transports', async t => {
  const url = 'https://provider.invalid/responses';
  t.after(registerNetworkEndpoint(url, 'aaaa'));
  const transport = route => async (input, init) => {
    const headers = new Request(input, init).headers;
    return Response.json([route, headers.get('session_id'), headers.get('x-test')]);
  };
  const send = createPolicyFetch(transport('proxy'), transport('direct'), () => ({proxyEnabled:true,sessions:{aaaa:false}}));
  for (const [id, route] of [['aaaa','direct'],['bbbb','proxy']]) {
    const headers = [['session_id',id],['x-test','preserved']].values();
    assert.deepEqual(await (await send(url, {headers})).json(), [route,id,'preserved']);
  }
});
test('preferences persist overrides, reset inheritance and preserve unrelated settings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-policy-')), file = path.join(dir, 'settings.json');
  try {
    fs.writeFileSync(file, JSON.stringify({ custom: { keep: true } }));
    writeNetworkPolicy(false, undefined, file); writeNetworkPolicy(true, 'aaaa', file);
    assert.deepEqual(readNetworkPolicy(file), { proxyEnabled: false, sessions: { aaaa: true } });
    writeNetworkPolicy(null, 'aaaa', file);
    assert.deepEqual(readNetworkPolicy(file), { proxyEnabled: false, sessions: {} });
    assert.deepEqual(JSON.parse(fs.readFileSync(file)).custom, { keep: true });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('policy commit and response use the transaction snapshot even if later reads fail', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-policy-')), file = path.join(dir, 'settings.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const before = { proxyEnabled: false, sessions: { aaaa: true } };
  fs.writeFileSync(file, JSON.stringify({ 'ashub.network': before }));
  const read = fs.readFileSync;
  let reads = 0;
  const mock = t.mock.method(fs, 'readFileSync', (name, ...args) => {
    if (name === file && ++reads > 1) throw Error('fixture: read unavailable');
    return read(name, ...args);
  });
  syncBuiltinESMExports();
  try {
    const saved = writeNetworkPolicy(false, 'bbbb', file);
    const expected = { proxyEnabled: false, sessions: { aaaa: true, bbbb: false } };
    assert.deepEqual({ disk: JSON.parse(read(file, 'utf8'))['ashub.network'], saved }, { disk: expected, saved: expected });
    assert.throws(() => writeNetworkPolicy(true, undefined, file), /read unavailable/);
    assert.deepEqual(JSON.parse(read(file, 'utf8'))['ashub.network'], expected);
  } finally { mock.mock.restore(); syncBuiltinESMExports(); }
});
test('direct mode really bypasses a broken environment proxy without changing the global dispatcher', async () => {
  const server = http.createServer((_, res) => res.end('direct')); server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const previous = getGlobalDispatcher();
  // Force even loopback through an unreachable proxy in the default transport.
  const { ProxyAgent } = await import('undici');
  const broken = new ProxyAgent('http://127.0.0.1:1'); setGlobalDispatcher(broken);
  try {
    const send = createPolicyFetch(() => { throw Error('proxy selected'); }, fetch, () => ({proxyEnabled:false,sessions:{}}));
    const response = await send(`http://127.0.0.1:${server.address().port}`, { signal: AbortSignal.timeout(3000) });
    assert.equal(await response.text(), 'direct'); assert.equal(getGlobalDispatcher(), broken);
  } finally { setGlobalDispatcher(previous); await broken.destroy(); server.closeAllConnections(); await new Promise(r => server.close(r)); }
});

test('Codex background HTTP requests inherit only the registered owner VPN policy',async()=>{
 const stop=registerNetworkEndpoint('https://codex.invalid/responses','owner');
 const send=createPolicyFetch(async()=>new Response('proxy'),async()=>new Response('direct'),()=>({proxyEnabled:true,sessions:{owner:false}}));
 try{
  assert.equal(await (await send('https://codex.invalid/responses',{headers:{session_id:'owner:background'}})).text(),'direct');
  assert.equal(await (await send('https://other.invalid/responses',{headers:{session_id:'owner:background'}})).text(),'proxy');
  assert.equal(await (await send('https://codex.invalid/responses',{headers:{session_id:'unknown:background'}})).text(),'proxy');
 }finally{stop();}
 assert.equal(await (await send('https://codex.invalid/responses',{headers:{session_id:'owner:background'}})).text(),'proxy');
});

for (const proxyEnabled of [true, false]) {
  test(`Codex compaction honors the registered owner when global proxy is ${proxyEnabled ? 'on' : 'off'}`, async () => {
    const url = 'https://codex.invalid/responses';
    const stop = registerNetworkEndpoint(url, 'aaaa');
    const overridden = proxyEnabled ? 'direct' : 'proxy';
    const inherited = proxyEnabled ? 'proxy' : 'direct';
    const send = createPolicyFetch(async () => new Response('proxy'), async () => new Response('direct'),
      () => ({ proxyEnabled, sessions: { aaaa: !proxyEnabled, bbbb: !proxyEnabled } }));
    const route = async (id, endpoint = url) => (await send(endpoint, { headers: { session_id: id } })).text();
    try {
      assert.equal(await route('aaaa'), overridden);
      assert.equal(await route('aaaa:compact'), overridden);
      assert.equal(await route('bbbb:compact'), inherited);
      assert.equal(await route('aaaa:compact:other'), inherited);
      assert.equal(await route('aaaa:compact', 'https://codex.invalid/other'), inherited);
    } finally { stop(); }
    assert.equal(await route('aaaa:compact'), inherited);
  });
}

test('isolated Codex child headers inherit only the registered owner VPN policy', async () => {
 const url='https://codex.invalid/responses';
 const stop=registerNetworkEndpoint(url,'owner');
 const send=createPolicyFetch(async()=>new Response('proxy'),async()=>new Response('direct'),()=>({proxyEnabled:true,sessions:{owner:false}}));
 const route=async (id, endpoint=url) => (await send(endpoint, { headers: { session_id:id } })).text();
 try {
  assert.equal(await route('owner:subagent:sync-4'),'direct');
  assert.equal(await route('owner:subagent:sa2'),'direct');
  assert.equal(await route('owner:subagent:s1234567890123451'),'direct');
  assert.equal(await route('other:subagent:s1234567890123451'),'proxy');
  assert.equal(await route('other:subagent:sa2'),'proxy');
  assert.equal(await route('owner:subagent:foreign'),'proxy');
  assert.equal(await route('owner:subagent:sa2','https://other.invalid/responses'),'proxy');
 } finally { stop(); }
 assert.equal(await route('owner:subagent:sa2'),'proxy');
});
