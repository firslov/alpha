import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('Anthropic builtin owns a session proxy, translates streaming cache usage and yields to compatible providers', { timeout: 15000 }, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'alpha-anthropic-'));
  const env = { ...process.env };
  t.after(async () => {
    for (const key of ['AGENT_SH_HOME', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL']) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
    await fs.rm(home, { recursive: true, force: true });
  });
  process.env.AGENT_SH_HOME = home;
  delete process.env.ANTHROPIC_API_KEY;
  delete process.env.ANTHROPIC_AUTH_TOKEN;
  delete process.env.ANTHROPIC_BASE_URL;

  const requests = [];
  let toolCase;
  const upstream = http.createServer(async (req, res) => {
    let body = '';
    for await (const part of req) body += part;
    requests.push({ path: req.url, headers: req.headers, body: JSON.parse(body) });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    if(toolCase) {
      const events=[{type:'message_start',message:{id:'msg_tool',usage:{input_tokens:2}}},
        {type:'content_block_start',index:0,content_block:{type:'tool_use',id:'empty',name:'fixture_optional',input:{}}}];
      if(toolCase!=='cut') events.push({type:'content_block_stop',index:0},
        {type:'message_delta',delta:{stop_reason:'tool_use'},usage:{output_tokens:1}},{type:'message_stop'});
      for(const event of events)res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      return res.end();
    }
    for (const event of [
      { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 4, cache_read_input_tokens: 20, cache_creation_input_tokens: 3 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'fixture reply' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
      { type: 'message_stop' },
    ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  t.after(() => { upstream.close(); upstream.closeAllConnections(); });
  const baseURL = `http://127.0.0.1:${upstream.address().port}`;
  const config = { models: ['claude-fixture'], baseURL };
  const save = overrides => fs.writeFile(path.join(home, 'settings.json'), JSON.stringify({
    providers: {}, disabledBuiltins: [], 'anthropic-provider': config, ...overrides,
  }));
  await save();
  const { createCore } = await import('agent-sh');
  const { reloadSettings } = await import('agent-sh/settings');
  const { AnthropicProviderHost } = await import('../dist/providers/anthropic.js');
  const { createPolicyFetch } = await import('../dist/network-policy.js');
  const localFetch = globalThis.fetch;
  const routes = [];
  let bridgeOrigin;
  const transport = route => (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (bridgeOrigin && url.origin === bridgeOrigin && url.pathname === '/v1/chat/completions')
      return localFetch(input, { ...init, redirect: 'error' });
    assert.equal(url.origin, baseURL, 'only the mock Messages server is allowed');
    routes.push(route);
    return localFetch(input, { ...init, redirect: 'error' });
  };
  t.mock.method(globalThis, 'fetch', createPolicyFetch(transport('global'), transport('owner'),
    () => ({ proxyEnabled: true, sessions: { aaaa: false } })));
  const core = createCore({});
  core.handlers.define('session:current-id', () => 'aaaa');
  let provider;
  const host = new AnthropicProviderHost({
    ...core.extensionContext({ quit() {} }),
    agent: { providers: {
      register(reg) {
        assert.equal(provider, undefined);
        provider = reg;
        return () => { provider = undefined; };
      },
    } },
  });
  t.after(() => host.close());
  const update = async overrides => { await save(overrides); await reloadSettings(); await host.sync(); };
  await host.sync();
  assert.equal(provider, undefined);
  process.env.ANTHROPIC_API_KEY = 'native-fixture-only';
  await update({ disabledBuiltins: ['anthropic-provider'] });
  assert.equal(provider.id, 'anthropic', 'legacy component flags do not disable the native provider');
  await update({ 'anthropic-provider': { ...config, providerId: 'other' } });
  assert.equal(provider, undefined);
  await update();
  const first = provider;
  assert.equal(first.id, 'anthropic');
  assert.equal(first.defaultModel, config.models[0]);
  assert.match(first.baseURL, /^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.ok(first.apiKey);
  assert.ok(!JSON.stringify(first).includes(process.env.ANTHROPIC_API_KEY));
  await Promise.all([host.sync(), host.sync()]);
  assert.equal(provider, first);
  const send = key => localFetch(`${first.baseURL}/chat/completions`, {
    method: 'POST', redirect: 'error',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: first.defaultModel, stream: true, messages: [{ role: 'user', content: 'fixture' }] }),
  });
  assert.equal((await send('wrong')).status, 401);
  assert.equal(requests.length, 0);
  const response = await send(first.apiKey);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.deepEqual(routes, ['owner']);
  assert.equal(requests.length, 1);
  assert.equal(new URL(requests[0].path, baseURL).pathname, '/v1/messages');
  // The pinned 1.24 SDK sends API keys as Bearer credentials, not x-api-key.
  assert.equal(requests[0].headers.authorization, `Bearer ${process.env.ANTHROPIC_API_KEY}`);
  assert.equal(requests[0].headers['x-api-key'], undefined);
  assert.equal(requests[0].body.stream, true);
  assert.equal(requests[0].body.model, first.defaultModel);
  assert.match(text, /data: \[DONE\]/);
  const chunks = text.split('\n').filter(line => line.startsWith('data: {')).map(line => JSON.parse(line.slice(6)));
  assert.ok(chunks.some(c => c.choices[0]?.delta.content === 'fixture reply'));
  assert.equal(chunks.at(-1).usage.prompt_tokens, 27);
  assert.equal(chunks.at(-1).usage.prompt_tokens_details.cached_tokens, 20);

  toolCase='complete';
  assert.match(await (await send(first.apiKey)).text(),/"finish_reason":"tool_calls"/);
  toolCase='cut';
  const cut=await (await send(first.apiKey)).text();
  assert.doesNotMatch(cut,/"finish_reason":"tool_calls"|\[DONE\]/);
  assert.match(cut,/"partial":true/);assert.match(cut,/"retryable":false/);
  toolCase=undefined;
  config.models.push('claude-second');
  await update();
  assert.deepEqual(provider.models.map(m => m.id), config.models);
  assert.notEqual(provider.apiKey, first.apiKey);
  await assert.rejects(send(first.apiKey));
  await update({ providers: { anthropic: { baseURL: `${baseURL}/compatible`, models: ['custom'] } } });
  assert.equal(provider, undefined);
  await update();
  assert.ok(provider);
  delete process.env.ANTHROPIC_API_KEY;
  await host.sync();
  assert.equal(provider, undefined);
  process.env.ANTHROPIC_API_KEY = 'second-fixture-only';
  await host.sync();
  assert.ok(provider);
  await update({ disabledBuiltins: ['anthropic-provider'] });
  assert.equal(provider.id, 'anthropic', 'legacy component flags do not disable the native provider');
  await update();
  assert.ok(provider);
  host.close();
  await host.sync();
  assert.equal(provider, undefined);

  // A first-run key is saved in settings; it isn't a compatible endpoint.
  delete process.env.ANTHROPIC_API_KEY;
  await save({providers:{anthropic:{apiKey:'onboarding-fixture'}}, defaultProvider:'anthropic'});
  await reloadSettings();
  const {anthropicModels} = await import('../dist/providers/anthropic.js');
  assert.deepEqual(anthropicModels(),['claude-fixture','claude-second']);
  const {AshBridge} = await import('../dist/bridges/ash.js');
  const bridge = new AshBridge({cwd:home,sessionId:'aaaa',provider:'anthropic',model:'claude-fixture'});
  t.after(()=>bridge.close()); await bridge.ready();
  assert.equal(bridge.getThinking().provider,'anthropic');
  const endpoint=bridge.core.handlers.call('llm:get-client').config;
  assert.match(endpoint.baseURL,/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  assert.notEqual(endpoint.apiKey,'onboarding-fixture','only the proxy should use the upstream key');
  bridgeOrigin=new URL(endpoint.baseURL).origin;
  bridge.setThinking('high');
  assert.equal((await bridge.submit('native first turn')).stopReason,'end_turn');
  assert.equal(requests.at(-1).headers.authorization,'Bearer onboarding-fixture');
  assert.equal(requests.at(-1).body.output_config.effort,'high');
  await bridge.execCommand('/model','claude-second@anthropic');
  assert.equal(bridge.getThinking().model,'claude-second');
  bridge.close();
  await reloadSettings();
  const restarted=new AshBridge({cwd:home,sessionId:'bbbb',provider:'anthropic',model:'claude-second'});
  t.after(()=>restarted.close()); await restarted.ready();
  assert.equal(restarted.getThinking().provider,'anthropic');
  const newEndpoint=restarted.core.handlers.call('llm:get-client').config;
  assert.match(newEndpoint.baseURL,/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
  bridgeOrigin=new URL(newEndpoint.baseURL).origin;
  assert.equal((await restarted.submit('after switch')).stopReason,'end_turn');
  assert.equal(requests.at(-1).body.model,'claude-second');
});
