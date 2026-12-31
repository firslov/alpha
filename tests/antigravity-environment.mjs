import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { once } from 'node:events';

const credentials = ['AGY_ADC_AUTH', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_APPLICATION_CREDENTIALS'];

test('agy probes preserve arguments in spaced Unicode paths and reject overflow', async t => {
  const {probeAgy} = await import('../dist/builtin-plugins/google-antigravity/probe.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'alpha 中文 CLI '));
  t.after(() => fs.rm(dir, {recursive:true, force:true, maxRetries:5, retryDelay:100}));
  for (const ext of process.platform === 'win32' ? ['.cmd','.bat'] : ['']) {
    const exe = path.join(dir, 'agy' + ext);
    await fs.writeFile(exe, ext ? '@echo off\r\necho %*\r\n' : '#!/bin/sh\necho "$@"\n', {mode:0o755});
    const opts = {cwd:dir,timeout:3000,maxBuffer:4096};
    for (const args of [['--version'],['usage','--json']]) {
      const r = await probeAgy(exe,args,opts);
      assert.equal(r.ok,true); assert.equal(r.stdout.trim().replaceAll('"',''),args.join(' '));
    }
    for (let i=0; i<3; i++) {
      assert.equal((await probeAgy(exe,['--version'],{...opts,maxBuffer:2})).ok,false);
    }
    // Keep the shell itself alive, without starting any grandchildren.
    await fs.writeFile(exe, ext ? '@echo off\r\n:wait\r\ngoto wait\r\n' : '#!/bin/sh\nwhile :; do :; done\n');
    assert.equal((await probeAgy(exe,['--version'],{...opts,timeout:80})).ok,false);
    const controller = new AbortController();
    const pending = probeAgy(exe,['--version'],{...opts,signal:controller.signal});
    controller.abort();
    assert.equal((await pending).ok,false);
    await fs.unlink(exe);
    assert.equal((await probeAgy(exe,['--version'],opts)).ok,false);
    assert.equal((await probeAgy(exe,['--version'],{...opts,signal:controller.signal})).ok,false);
  }
});

test('cancelling a CLI probe stops work started by its launcher', async t => {
  const {probeAgy} = await import('../dist/builtin-plugins/google-antigravity/probe.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'alpha-probe-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true, maxRetries:5, retryDelay:100}));
  const win = process.platform === 'win32', exe = path.join(dir, win ? 'agy.cmd' : 'agy');
  await fs.writeFile(path.join(dir, 'worker.cjs'), `require('fs').writeFileSync('started', 'yes');
    setTimeout(() => require('fs').writeFileSync('late', 'unexpected'), 700);`);
  await fs.writeFile(exe, win ? '@echo off\r\n"%NODE_PROBE%" worker.cjs\r\n' : '#!/bin/sh\n"$NODE_PROBE" worker.cjs &\nwait\n', { mode:0o755 });
  const controller = new AbortController(), env = { ...process.env, NODE_PROBE:process.execPath };
  const pending = probeAgy(exe, ['usage','--json'], {env, cwd:dir, signal:controller.signal, timeout:5000, maxBuffer:4096});
  for (let i=0; i<150 && !await fs.stat(path.join(dir,'started')).catch(()=>false); i++) await new Promise(r=>setTimeout(r,20));
  controller.abort();
  assert.equal((await pending).ok,false);
  await fs.access(path.join(dir,'started'));
  await new Promise(r=>setTimeout(r,800));
  await assert.rejects(fs.access(path.join(dir,'late')), {code:'ENOENT'});
});

test('closing ACP stops the agent behind a launcher even when it ignores stdin EOF', {timeout:10000}, async t => {
  const {AcpBridge} = await import('../dist/bridges/acp.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'alpha ACP 测试 '));
  t.after(() => fs.rm(dir, {recursive:true, force:true, maxRetries:5, retryDelay:100}));
  const win = process.platform === 'win32', exe = path.join(dir, win ? 'agent.cmd' : 'agent');
  await fs.writeFile(exe, win ? '@echo off\r\n"%NODE_AGENT%" worker.cjs\r\n' : '#!/bin/sh\n"$NODE_AGENT" worker.cjs\nexit $?\n', {mode:0o755});
  await fs.writeFile(path.join(dir,'worker.cjs'), `
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method} = JSON.parse(line);
      const result = method === 'initialize' ? {protocolVersion:1} : {sessionId:'worker'};
      process.stdout.write(JSON.stringify({jsonrpc:'2.0',id,result})+'\\n');
      if (method === 'session/new') setTimeout(() => { require('fs').writeFileSync('late','unexpected'); process.exit(0); },1200);
    });`);
  const bridge = new AcpBridge({cwd:dir, extra:{command:exe,env:{...process.env,NODE_AGENT:process.execPath}}});
  try { await bridge.ready(); } finally { bridge.close(); }
  await new Promise(r=>setTimeout(r,1350));
  await assert.rejects(fs.access(path.join(dir,'late')), {code:'ENOENT'});
});

if (process.platform !== 'win32') test('ACP launcher exiting before close cannot leave a live worker behind', {timeout:10000}, async t => {
  const {AcpBridge} = await import('../dist/bridges/acp.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'alpha-acp-exit-'));
  t.after(() => fs.rm(dir, {recursive:true, force:true}));
  await fs.writeFile(path.join(dir,'launcher.cjs'), `
    const worker = require('node:child_process').fork('worker.cjs', [], {stdio:['inherit','inherit','ignore','ipc']});
    worker.once('message', () => process.exit(0));`);
  await fs.writeFile(path.join(dir,'worker.cjs'), `
    require('node:readline').createInterface({input:process.stdin}).on('line', line => {
      const {id,method} = JSON.parse(line);
      const result = method === 'initialize' ? {protocolVersion:1} : {sessionId:'worker'};
      console.log(JSON.stringify({jsonrpc:'2.0',id,result}));
      if (method === 'session/new') {
        process.send('ready');
        setTimeout(() => { require('fs').writeFileSync('late','unexpected'); process.exit(); },1200);
      }
    });`);
  const bridge = new AcpBridge({cwd:dir, extra:{command:process.execPath,args:['launcher.cjs']}});
  const closed = new Promise(resolve => bridge.onClose(resolve));
  try { await bridge.ready(); await closed; } finally { bridge.close(); }
  await new Promise(r=>setTimeout(r,1350));
  await assert.rejects(fs.access(path.join(dir,'late')), {code:'ENOENT'});
});

const testOptions = {
  skip: process.platform === 'win32' ? 'The fake CLI uses a POSIX executable script' : false,
  timeout: 20000,
};

test('Antigravity quota exposes only valid fractions and future resets, with independent cache and refresh', async t => {
  const {normalizeUsage} = await import('../dist/builtin-plugins/google-antigravity/quota.js');
  const {createProviderBalanceService} = await import('../dist/services/provider-balance.js');
  let now=1000, reads=0;
  const parse = (...buckets) => normalizeUsage({status:'SUCCESS',command:{data:{groups:[{name:'private',buckets}]}}},now);
  const weekly = n=>({window:'weekly',remaining_fraction:n,reset_time:new Date(12000).toISOString(),name:'private'});
  assert.equal(parse(weekly(1.1),weekly(-1),weekly(null),weekly('0.4'),{...weekly(1),reset_time:'invalid'}).is_available,false);
  assert.deepEqual(parse(weekly(0)).windows,[{seconds:604800,remaining:0,resetAt:12000}]);
  assert.deepEqual(parse({...weekly(.00004),window:'hourly'},{...weekly(.00003),window:'daily'},weekly(0))
    .windows.map(w=>w.seconds),[86400,604800],'rounding must not hide the exhausted window');
  assert.deepEqual(parse({...weekly(.8),window:'hourly'},{...weekly(.6),window:'daily'},weekly(1),weekly(0))
    .windows.map(w=>[w.seconds,w.remaining]),[[86400,60],[604800,0]]);
  const service=createProviderBalanceService({now:()=>now,localQuota:async p=>{assert.equal(p,'antigravity');reads++;return parse(weekly(.7654));}});
  t.after(()=>service.close());
  const query = force=>service.query('antigravity',force);
  const both = await Promise.all([query(),query(true)]);
  assert.equal(reads,1);assert.deepEqual(both[0],both[1]);
  assert.deepEqual(both[0],{is_available:true,updatedAt:1000,windows:[{seconds:604800,remaining:76.54,resetAt:12000}],credits:null});
  await query();assert.equal(reads,1);await query(true);assert.equal(reads,2);
  service.invalidate();await query();assert.equal(reads,3);
  now=12000;assert.equal((await query()).is_available,false);assert.equal(reads,4);
});

test('Antigravity keeps family quotas separate through shared cache and scoped HTTP reads', async t => {
  const {normalizeUsage} = await import('../dist/builtin-plugins/google-antigravity/quota.js');
  const {createProviderBalanceService} = await import('../dist/services/provider-balance.js');
  let now=1000, reads=0;
  const group=(name,h,w)=>({name,description:'private',buckets:[{window:'5h',remaining_fraction:h,reset_time:new Date(3000).toISOString()},{window:'weekly',remaining_fraction:w}]});
  const gem=group('Gemini Models',.49,.62), other=group('Claude and GPT models',0,.07);
  const parse=(...groups)=>normalizeUsage({status:'SUCCESS',command:{data:{groups}}},now);
  assert.deepEqual(parse(gem,other),parse(other,gem));
  assert.equal(parse(other).pools.gemini,undefined);
  assert.equal(parse(gem,gem).is_available,false);
  assert.equal(parse(group('Gemini',1,.67)).pools.gemini[0].remaining,100);
  assert.equal(parse({ ...gem,buckets:[{window:'five_hour',remaining_fraction:0}] }).pools.gemini[0].seconds,18000);
  const service=createProviderBalanceService({now:()=>now,localQuota:async()=>{reads++;return parse(gem,other);}});
  t.after(()=>service.close());
  const read=async model=>{
    let data;
    await service.getBalance({url:'/api/balance?provider=antigravity&model='+encodeURIComponent(model)},{writeHead(){},end(text){data=JSON.parse(text);}});
    assert(!data.pools && !JSON.stringify(data).includes('private'));
    return data.windows?.map(w=>w.remaining);
  };
  assert.deepEqual(await Promise.all(['antigravity/gemini-4-neon','claude-opus-5-5','antigravity/gpt-oss','antigravity-auto'].map(read)),[[49,62],[0,7],[0,7],undefined]);
  assert.equal(reads,1); now=3000; assert.deepEqual(await read('gemini'),[62]); assert.equal(reads,2);
});

async function proxyFixture(t, beforeCleanup) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ashub-agy-env-test-'));
  const report = path.join(dir, 'environment.jsonl');
  const agy = path.join(dir, 'agy');
  // The extensionless launcher uses require even when TMPDIR is under an ESM package.
  await fs.writeFile(path.join(dir, 'package.json'), '{"type":"commonjs"}');
  await fs.writeFile(agy, `#!${process.execPath}\n` + `
const fs = require('node:fs');
const readline = require('node:readline');
const keys = ${JSON.stringify(credentials)};
fs.appendFileSync(${JSON.stringify(report)}, JSON.stringify({
  args: process.argv.slice(2),
  inherited: keys.filter(key => Object.hasOwn(process.env, key)),
  marker: process.env.ASHUB_FIXTURE_MARKER,
  proxy: process.env.HTTPS_PROXY ?? null,
  lowercaseProxy: process.env.https_proxy ?? null,
}) + '\\n');
readline.createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line);
  const fail = process.env.ASHUB_FIXTURE_FAIL;
  if (fail === message.method) {
    const text = process.env.ASHUB_FIXTURE_ERROR || 'Authentication service unreachable';
    console.log(JSON.stringify({jsonrpc:'2.0',id:message.id,error:{code:-32000,message:text+' PRIVATE',data:'PRIVATE'}}));
    return;
  }
  const result = message.method === 'initialize'
    ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
    : { sessionId: 'fake-session' };
  console.log(JSON.stringify({jsonrpc:'2.0',id:message.id,result}));
});
`, { mode: 0o755 });
  const oldEnv = process.env;
  process.env = { PATH: dir, AGENT_SH_HOME: dir, ASHUB_TOKEN: 'fixture', ASHUB_FIXTURE_MARKER: 'present', ...Object.fromEntries(credentials.map(key => [key, key === 'AGY_ADC_AUTH' ? 'true' : 'fixture'])) };
  t.after(async () => {
    try { await beforeCleanup?.(); }
    finally { process.env = oldEnv; await fs.rm(dir, { recursive: true, force: true }); }
  });
  const { createAntigravityBridge } = await import('../dist/builtin-plugins/google-antigravity/bridge.js');
  return {
    dir, createAntigravityBridge,
    reports: async () => (await fs.readFile(report, 'utf8')).trim().split('\n').map(line => JSON.parse(line)),
  };
}

test('Antigravity resolves the current route per launch and preserves explicit HTTPS proxies and account login', testOptions, async t => {
  const { dir, createAntigravityBridge, reports } = await proxyFixture(t);
  let lookups = 0;
  let route = 'PROXY 127.0.0.1:7897';
  const resolveProxy = async () => { lookups++; return route; };
  const launch = async (resolve = resolveProxy) => {
    const bridge = createAntigravityBridge({ cwd: dir }, resolve);
    try { await bridge.ready(); } finally { bridge.close(); }
    return (await reports()).at(-1);
  };
  assert.deepEqual(await launch(), {
    args: ['acp'], inherited: [], marker: 'present', proxy: 'http://127.0.0.1:7897/', lowercaseProxy: null,
  });
  route = 'DIRECT';
  assert.equal((await launch()).proxy, null);
  assert.equal(lookups, 2);

  process.env.HTTPS_PROXY = 'http://127.0.0.1:7101';
  assert.equal((await launch()).proxy, process.env.HTTPS_PROXY);
  delete process.env.HTTPS_PROXY;
  process.env.https_proxy = 'http://127.0.0.1:7102';
  assert.equal((await launch()).lowercaseProxy, process.env.https_proxy);
  delete process.env.https_proxy;
  assert.equal(lookups, 2, 'explicit environment proxies do not need a system lookup');

  const late = Promise.withResolvers();
  assert.equal((await launch(() => late.promise)).proxy, null, 'lookup timeout must still start the CLI');
  late.reject(Error('late proxy lookup failure'));
});

test('Antigravity startup distinguishes login, RPC stage and proxy observations without exposing subprocess data', testOptions, async t => {
  const { dir, createAntigravityBridge, reports } = await proxyFixture(t);
  const check = async (resolve, code, pattern, restoreState) => {
    const bridge = createAntigravityBridge({ cwd: dir, restoreState }, resolve);
    try {
      await assert.rejects(bridge.ready(), error => {
        assert.equal(error.code, code);
        assert.match(error.message, pattern);
        assert(!error.message.includes(dir));
        assert.doesNotMatch(error.message, /PRIVATE|unreachable/);
        if (code !== 'login_required') assert.doesNotMatch(error.message, /login|sign in/i);
        return true;
      });
    } finally { bridge.terminate(); }
  };
  process.env.ASHUB_FIXTURE_FAIL = 'initialize';
  await check(async () => { throw Error('PRIVATE'); }, 'initialize', /initialize failed\. System proxy lookup failed/);
  process.env.ASHUB_FIXTURE_FAIL = 'session/new';
  await check(async () => 'PROXY name:PRIVATE@localhost:80', 'session_new', /session\/new failed\. The system proxy route/);
  await check(() => new Promise(() => {}), 'session_new', /System proxy lookup timed out/);
  process.env.ASHUB_FIXTURE_FAIL = 'session/load';
  await check(async () => 'DIRECT', 'session_load', /session\/load failed\.$/, { acpSessionId: 'PRIVATE' });
  process.env.ASHUB_FIXTURE_ERROR = 'Authentication required';
  await check(async () => 'DIRECT', 'login_required', /agy acp --login/, { acpSessionId: 'PRIVATE' });
  assert.equal((await reports()).length, 5, 'no automatic retry');
});

test('Antigravity restores with the current proxy and a cancelled preparation never launches the CLI', testOptions, async t => {
  let hub;
  const { dir, createAntigravityBridge, reports } = await proxyFixture(t, () => hub?.shutdown());
  const { startHub } = await import('../dist/hub.js');
  let route = 'PROXY 127.0.0.1:7897';
  let pending;
  const start = async () => {
    hub = startHub({
      host: '127.0.0.1', port: 0, webRoot: path.resolve(import.meta.dirname, '../web'),
      makeBridge: () => { throw Error('Expected only Antigravity sessions'); },
      makeAntigravityBridge: opts => {
        const bridge = createAntigravityBridge(opts, () => {
          if (!pending) return Promise.resolve(route);
          pending.entered.resolve(bridge);
          return pending.release.promise;
        });
        return bridge;
      },
    });
    await once(hub.server, 'listening');
  };
  const request = (endpoint, body, method = body ? 'POST' : 'GET') => fetch(`http://127.0.0.1:${hub.server.address().port}${endpoint}`, {
    method, body: JSON.stringify(body), headers: { authorization: 'Bearer fixture', 'content-type': 'application/json' },
  });
  const create = async () => {
    const result = await request('/sessions', { cwd: dir, kind: 'antigravity' });
    assert.equal(result.status, 200);
    return (await result.json()).instanceId;
  };
  const holdProxyLookup = () => pending = { entered: Promise.withResolvers(), release: Promise.withResolvers() };

  await start();
  const id = await create();
  const deleteId = await create();
  assert.equal((await reports()).at(-1).proxy, 'http://127.0.0.1:7897/');
  await hub.shutdown();
  route = 'DIRECT';
  await start();
  const restore = await request(`/${id}/autocomplete`);
  assert.equal(restore.status, 200);
  assert.deepEqual(await restore.json(), { items: [] });
  assert.equal((await reports()).at(-1).proxy, null, 'restoration must resolve the current proxy');
  const starts = (await reports()).length;

  const deleting = holdProxyLookup();
  const abandonedRestore = request(`/${deleteId}/autocomplete`);
  const restoring = await deleting.entered.promise;
  const restoreCancelled = assert.rejects(restoring.ready(), /ACP bridge closed/);
  assert.equal((await request(`/${deleteId}/`, undefined, 'DELETE')).status, 200);
  await restoreCancelled;
  deleting.release.resolve('PROXY 127.0.0.1:7101');
  await (await abandonedRestore).text();
  assert.equal((await request(`/${deleteId}/autocomplete`)).status, 404);

  const stopping = holdProxyLookup();
  const abandonedCreate = request('/sessions', { cwd: dir, kind: 'antigravity' }).then(response => response.status, () => 0);
  const creating = await stopping.entered.promise;
  const createCancelled = assert.rejects(creating.ready(), /ACP bridge closed/);
  await hub.shutdown();
  await createCancelled;
  stopping.release.resolve('PROXY 127.0.0.1:7101');
  assert.notEqual(await abandonedCreate, 200);
  assert.equal((await reports()).length, starts);
});
