import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-codex-owner-'));
process.env.AGENT_SH_HOME = dir;
process.on('exit', () => fs.rmSync(dir, { recursive: true, force: true }));
const upstream = 'https://codex.invalid/responses';
const oauth = 'https://auth.openai.com/oauth/token';
const authFile = path.join(dir, 'codex-provider', 'auth.json');
fs.mkdirSync(path.dirname(authFile));
fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
  'codex-provider': { models: ['fixture-model'], upstreamURL: upstream },
}));
const { createCore } = await import('agent-sh');
const { CodexProviderHost } = await import('../dist/providers/codex.js');
const { createPolicyFetch, withNetworkSession } = await import('../dist/network-policy.js');

test('Codex selection is session-local, survives restore, and is used for both model and balance', async t => {
  const nativeFetch = globalThis.fetch, calls = [];
  const folder = path.dirname(authFile), pointer = path.join(folder,'active.json');
  const named = path.join(folder,'profiles','research.json');
  fs.mkdirSync(path.dirname(named),{recursive:true});
  for (const [file,id] of [[authFile,'alpha'],[named,'beta']]) fs.writeFileSync(file,JSON.stringify({
    access:`access-${id}`,refresh:`refresh-${id}`,expires:Date.now()+3600000,accountId:id,
  }));
  const {codexLogin} = await import('../dist/services/codex-quota.js');
  const {AshBridge} = await import('../dist/bridges/ash.js');
  const bridges=[];
  t.after(()=>{ for(const b of bridges) b.close(); globalThis.fetch=nativeFetch;
    for (const file of [pointer,authFile,named]) fs.rmSync(file,{force:true}); });
  globalThis.fetch=async (input,init)=>{
    const req = new Request(input,init);
    if(new URL(req.url).hostname==='127.0.0.1') return nativeFetch(req);
    if(req.url!==upstream) throw Error('Unexpected upstream');
    calls.push(req.headers.get('authorization'));
    return new Response('data: {"type":"response.output_text.delta","delta":"OK"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
      {headers:{'content-type':'text/event-stream'}});
  };
  const open=async (sessionId,restoreState)=>{
    const b=new AshBridge({sessionId,model:'fixture-model',provider:'codex',cwd:dir,restoreState});
    bridges.push(b); await b.ready(); return b;
  };
  const a=await open('aaaa'), b=await open('bbbb');
  await a.execCommand('/codex-switch','research');
  const state=a.getRestoreState();
  assert.equal(state.codexProfile,'research'); assert.doesNotMatch(JSON.stringify(state),/access-beta|refresh-beta/);
  assert.equal(codexLogin(state.codexProfile).accountId,'beta');
  assert.equal(codexLogin().accountId,'alpha'); assert.equal(fs.existsSync(pointer),false);
  await assert.rejects(a.execCommand('/codex-switch','../invalid'),/invalid/);
  await a.submit('a'); await b.submit('b'); a.close();
  const restored=await open('cccc',state); await restored.submit('again');
  assert.deepEqual(calls,['Bearer access-beta','Bearer access-alpha','Bearer access-beta']);
  fs.writeFileSync(pointer,JSON.stringify({profile:'research'}));
  assert.equal(codexLogin().accountId,'beta');
  await t.test('external selection only affects new conversations and never moves a running account', async () => {
    const next=await open('eeee');
    await b.submit('old conversation'); await next.submit('new conversation');
    assert.deepEqual(calls.slice(-2),['Bearer access-alpha','Bearer access-beta']);
    assert.equal(codexLogin(b.getRestoreState()?.codexProfile).accountId,'alpha');
    assert.equal(next.getRestoreState()?.codexProfile,'research');
    const reopened=await open('ffff',b.getRestoreState());
    await reopened.submit('after restart'); assert.equal(calls.at(-1),'Bearer access-alpha');
  });
  fs.writeFileSync(pointer,'{'); assert.equal(codexLogin(),null);
  assert.equal(codexLogin('research').accountId,'beta');
  fs.rmSync(pointer);
  await t.test('explicitly reselecting a replaced profile renews its account binding', async () => {
    fs.writeFileSync(named,JSON.stringify({access:'access-gamma',refresh:'refresh-gamma',accountId:'gamma',expires:Date.now()+3600000}));
    await restored.execCommand('/codex-switch','research');
    await restored.submit('after explicit reselect'); assert.equal(calls.at(-1),'Bearer access-gamma');
  });
  const beforeFailure = calls.length;
  const {updateSettings}=await import('agent-sh/settings');
  updateSettings({defaultProvider:'fallback',providers:{fallback:{apiKey:'fixture-fallback',baseURL:'https://fallback.invalid/v1',models:['other'],defaultModel:'other'}}});
  await restored.core.handlers.call('command:/codex-logout','');
  assert.equal(fs.existsSync(named),false);
  assert.equal(codexLogin().accountId,'alpha','logout must not touch another selected profile');
  assert.equal((await restored.getModels()).models.some(m=>m.provider==='codex'),false);
  assert.equal(restored.getRestoreState().codexProfile,'research');
  assert.equal(restored.getThinking().provider,'codex','logging out must not silently divert the next turn to the global API model');
  await assert.rejects(restored.submit('while signed out'), /Provider unavailable|not configured|not signed in|Authentication failed/i);
  await restored.execCommand('/model','other@fallback');
  assert.equal(restored.getThinking().provider,'fallback','an explicit model change is still allowed');
  await assert.rejects(open('dddd',state), /Codex profile.*not signed in|Codex profile.*unavailable/);
  assert.equal(calls.length,beforeFailure,'restoration must not fall back to the default account');
});

function expireCredentials() {
  fs.writeFileSync(authFile, JSON.stringify({
    access: 'expired-fixture', refresh: 'fixture-refresh', accountId: 'fixture-account', expires: 1,
  }));
}

function createHost(t, owner) {
  const core = createCore({});
  if (owner) core.handlers.define('session:current-id', () => owner);
  let provider;
  const host = new CodexProviderHost({
    ...core.extensionContext({ quit() {} }),
    agent: { providers: {
      configure() {},
      register(reg) { provider = reg; return () => { provider = undefined; }; },
    } },
  });
  t.after(() => host.close());
  return { host, provider: () => provider };
}

for (const proxyEnabled of [true, false]) {
  test(`Codex refresh from catalog activation uses the owner instead of global ${proxyEnabled ? 'proxy' : 'direct'}`, { timeout: 10000 }, async t => {
    fs.rmSync(authFile, { force: true });
    const nativeFetch = globalThis.fetch;
    t.after(() => { globalThis.fetch = nativeFetch; });
    const calls = [];
    const policy = { proxyEnabled, sessions: { aaaa: proxyEnabled, bbbb: proxyEnabled, eeee: !proxyEnabled } };
    const transport = route => async (input, init) => {
      const url = String(input);
      const sessionId = new Headers(init?.headers).get('session_id');
      calls.push({ url, route, sessionId });
      if (url === oauth) {
        assert.equal(init.body.get('grant_type'), 'refresh_token');
        const claims = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } })).toString('base64url');
        return Response.json({ access_token: `fixture.${claims}.fixture`, refresh_token: 'fixture-refreshed', expires_in: 3600 });
      }
      assert.equal(url, upstream, 'all outbound requests must be handled by the fixture');
      return new Response('data: {"type":"response.output_text.delta","delta":"FIXTURE_OK"}\n\n' +
        'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
    };
    globalThis.fetch = createPolicyFetch(transport('proxy'), transport('direct'), () => policy);
    const first = createHost(t, 'aaaa');
    const second = createHost(t, 'bbbb');
    await withNetworkSession('ffff', () => first.host.sync()); // The timer can inherit an unrelated session.
    await second.host.sync();
    assert.equal(first.provider(), undefined, 'signed-out activation must not start the loopback server');
    assert.equal(second.provider(), undefined);
    expireCredentials();
    // Exercise the production catalog timer, not an explicit sync after sign-in.
    for (let attempts = 0; attempts < 250 && !(first.provider() && second.provider()); attempts++) await delay(20);
    assert(first.provider() && second.provider(), 'catalog polling did not activate both owners');

    const ownerless = createHost(t);
    await withNetworkSession('eeee', () => ownerless.host.sync());
    const normal = createHost(t, 'aaaa');
    await withNetworkSession('aaaa', () => normal.host.sync());

    const other = proxyEnabled ? 'direct' : 'proxy';
    const global = proxyEnabled ? 'proxy' : 'direct';
    const observations = [];
    for (const [host, owner, header] of [[first, 'aaaa', 'aaaa:compact'], [second, 'bbbb', 'bbbb'], [ownerless], [normal, 'aaaa', 'aaaa']]) {
      policy.sessions.aaaa = owner === 'aaaa' ? !proxyEnabled : proxyEnabled;
      policy.sessions.bbbb = owner === 'bbbb' ? !proxyEnabled : proxyEnabled;
      expireCredentials();
      calls.length = 0;
      const provider = host.provider();
      assert.equal(new URL(provider.baseURL).hostname, '127.0.0.1');
      const response = await nativeFetch(`${provider.baseURL}/chat/completions`, {
        method: 'POST',
        headers: { authorization: `Bearer ${provider.apiKey}`, 'content-type': 'application/json', ...(header ? { 'x-agent-sh-session': header } : {}) },
        body: JSON.stringify({ model: 'fixture-model', stream: false, messages: [{ role: 'user', content: 'fixture' }] }),
        signal: AbortSignal.timeout(1500),
      });
      assert.equal(response.status, 200);
      assert.equal((await response.json()).choices[0].message.content, 'FIXTURE_OK');
      observations.push([...calls]);
    }
    assert.deepEqual(observations, [[other, 'aaaa:compact'], [other, 'bbbb'], [global, null], [other, 'aaaa']].map(([route, sessionId]) => [
      { url: oauth, route, sessionId: null }, { url: upstream, route, sessionId },
    ]));
    calls.length = 0;
    await globalThis.fetch(oauth, { body: new URLSearchParams({ grant_type: 'refresh_token' }) });
    assert.deepEqual(calls, [{ url: oauth, route: global, sessionId: null }], 'OAuth URL alone must not identify an owner');
  });
}
