import assert from 'node:assert/strict';
import readReplay from './replay-fixture.cjs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

const omitted = process.env.ASHUB_TEST_EXCLUDED === '1';
const gemini = 'builtin:provider:gemini';
const antigravity = 'builtin:integration:google-antigravity';
const setting = 'ashub.integrations.disabled';

// A new process per fixture exercises cold kernel caches and legacy preferences.
async function checkStartup(spec) {
  const assert = (await import('node:assert/strict')).default;
  const fs = (await import('node:fs/promises')).default;
  const { once } = await import('node:events');
  const file = `${process.env.AGENT_SH_HOME}/settings.json`;
  const localFetch = globalThis.fetch;
  globalThis.fetch = async () => assert.fail('No provider network calls during startup/onboarding');
  const { desktopConversationBackends, allowsProvider } = await import('./dist/integrations.js');
  if (spec.desktopFirst) assert.equal((await desktopConversationBackends(() => assert.fail('Unexpected proxy lookup'))).length, spec.omitted ? 0 : 1);
  const { startHub } = await import('./dist/hub.js');
  const hub = startHub({ host: '127.0.0.1', port: 0, webRoot: './web', makeBridge: () => assert.fail('No bridge needed') });
  try {
    await once(hub.server, 'listening');
    const request = (route, method = 'GET', payload) => localFetch(`http://127.0.0.1:${hub.server.address().port}${route}`, {
      method, signal: AbortSignal.timeout(3000),
      headers: { Authorization: 'Bearer optional-integration-fixture', 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const config = await request('/api/config');
    const marker = `${process.env.AGENT_SH_HOME}/fixture-app.started`;
    if (spec.restarted) {
      assert.equal(config.status, 200);
      assert.equal(allowsProvider('gemini'), !spec.omitted);
      for (let i = 0; i < 100; i++) {
        const extensions = await request('/api/extensions');
        assert.equal(extensions.status, 200);
        const { features } = await extensions.json();
        assert(features.some(f => f.id === 'quick-prompts' && !f.enabled && f.state === 'inactive'));
        if (features.some(f => f.name === 'Cold-start fixture' && f.state === 'active')) {
          assert.equal(await fs.readFile(marker, 'utf8'), 'started');
          return;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      assert.fail('Restored policy did not start the eligible fixture application');
    }
    if (spec.damaged) {
      assert.deepEqual(await (await request('/sessions')).json(), []);
      const checkExtensionsUnavailable = async () => {
        const extensions = await request('/api/extensions');
        assert.equal(extensions.status, 200);
        const { features } = await extensions.json();
        assert(features.some(f => f.id === 'quick-prompts'));
        assert(features.every(f => !f.pluginId && !f.enabled && f.state === 'inactive'));
        await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
        const rejected = await request('/api/extensions/quick-prompts/enabled', 'POST', { enabled: true });
        assert.equal(rejected.status, 503);
      };
      if (spec.registryUnavailable) await checkExtensionsUnavailable();
      assert.equal((await desktopConversationBackends(() => assert.fail('Unexpected proxy lookup'))).length, spec.omitted ? 0 : 1);
      assert.equal(config.status, spec.configStatus ?? 500);
      if (config.ok) assert.equal((await config.json()).anyProviderConfigured, false);
      else {
        assert(!config.headers.has('x-ashub-provider-revision'));
        assert(!((await config.text()).includes('FIXTURE_CONTENT_NOT_FOR_LOGS')));
      }
      assert.equal(allowsProvider('gemini'), !spec.omitted);
      if (spec.directory) assert((await fs.stat(file)).isDirectory());
      else {
        const stored = await fs.readFile(file, 'utf8');
        if (config.ok) {
          // The retired preference is opaque, not a corrupt profile. Only the
          // three managed identities may be added to this fresh installation.
          const { bundledPluginId } = await import('./dist/plugins.js');
          assert.deepEqual(JSON.parse(stored), {
            ...JSON.parse(spec.raw),
            'ashub.plugins.projectManagementId': bundledPluginId('ashub-project-management'),
            'ashub.plugins.scheduledTasksId': bundledPluginId('ashub-scheduled-tasks'),
            'ashub.plugins.voiceInputId': bundledPluginId('ashub-voice-input'),
          });
        } else {
          assert.equal(stored, spec.raw);
          const rejected = await request('/api/config', 'PUT', {});
          assert.equal(rejected.status, 500);
          assert.equal(await fs.readFile(file, 'utf8'), spec.raw);
        }
      }
      if (spec.directory) await fs.rmdir(file);
      const repaired = JSON.stringify({ 'ashub.features.disabled': ['quick-prompts'] });
      await fs.writeFile(file, repaired);
      assert.equal((await request('/api/config')).status, 200);
      if (spec.registryUnavailable) await checkExtensionsUnavailable();
      assert.equal(await fs.readFile(file, 'utf8'), repaired);
      assert.equal(allowsProvider('gemini'), !spec.omitted);
      const plugins = await request('/api/plugins');
      assert.equal(plugins.status, 200);
      const { plugins: entries } = await plugins.json();
      assert(!entries.some(p => p.builtin));
    } else {
      assert.equal(config.status, 200);
      assert.equal((await config.json()).anyProviderConfigured, spec.configured);
      assert.equal(allowsProvider('gemini'), spec.geminiAllowed);
    }
  } finally { await hub.shutdown(); }
}

// Stage synthetic failures outside the workspace; the child uses real Hub and AshBridge.
async function checkIntegrationFailures() {
  const assert = (await import('node:assert/strict')).default;
  const { once } = await import('node:events');
  const { desktopConversationBackends } = await import('./dist/integrations.js');
  const { startHub } = await import('./dist/hub.js');
  const { AshBridge } = await import('./dist/bridges/ash.js');
  const fetchLocal = globalThis.fetch;
  globalThis.fetch = async () => assert.fail('Integration fixtures must not call providers');
  const backends = await desktopConversationBackends(() => assert.fail('Unexpected proxy lookup'));
  let live;
  const hub = startHub({ host: '127.0.0.1', port: 0, webRoot: './web', conversationBackends: backends, makeBridge: opts => (live = new AshBridge(opts)) });
  try {
    await once(hub.server, 'listening');
    const request = (route, method = 'GET', body) => fetchLocal(`http://127.0.0.1:${hub.server.address().port}${route}`, {
      method, signal: AbortSignal.timeout(5000), headers: { Authorization: 'Bearer optional-integration-fixture', 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const read = async route => {
      const r = await request(route);
      assert.equal(r.status, 200, `${route}: ${await r.clone().text()}`);
      return r.json();
    };
    const catalog = async () => new Map((await read('/api/plugins')).plugins.map(p => [p.id, p]));
    assert(![...await catalog()].some(([id]) => id.startsWith("builtin:")));
    // Warm the server catalog before triggering any provider initialization.
    // A failed attempt at the affected provider must not silently select another.
    const listed = async () => (await read('/api/models')).providers.map(p => p.name);
    assert((await listed()).includes('broken-startup'));
    const selected = new AshBridge({ cwd: process.env.AGENT_SH_HOME, provider: 'broken-startup', model: 'fixture-bad' });
    try { await assert.rejects(selected.ready(), /failed to load/i); } finally { selected.close(); }
    const providers = await listed();
    assert(providers.includes('alternate'));
    assert(providers.includes('good-provider'));
    for (const provider of ['bad-models', 'broken-import', 'broken-startup']) {
      assert(!providers.includes(provider), 'settings may not re-enable a failed integration');
      assert.equal((await request(`/api/models/${provider}`)).status, 404);
    }
    const normal = await request('/sessions', 'POST', { cwd: process.env.AGENT_SH_HOME });
    assert.equal(normal.status, 200, await normal.clone().text());
    const { models } = await live.getModels();
    assert(models.some(m => m.provider === 'alternate' && m.model === 'fixture-alt'));
    assert(models.some(m => m.provider === 'good-provider' && m.model === 'fixture-good'), 'a healthy sibling after the failures must still load');
    assert(!models.some(m => ['bad-models', 'broken-import', 'broken-startup'].includes(m.provider)));
    assert.equal((await read('/sessions')).length, 1);
    assert.equal((await read('/api/config')).anyProviderConfigured, true);
    const disabled = await request('/api/plugins', 'PUT', { id: 'builtin:provider:broken-startup', enabled: false });
    assert.equal(disabled.status, 400);
  } finally { await hub.shutdown(); }
}

test('one damaged optional integration cannot take down the plugin catalog or unrelated providers', async t => {
  const project = path.resolve(import.meta.dirname, '..');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ashub-integration-failures-'));
  const home = path.join(root, 'home');
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(home);
  await fs.symlink(path.join(project, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  await fs.writeFile(path.join(root, 'package.json'), '{"type":"module"}');
  await fs.cp(path.join(project, 'dist'), path.join(root, 'dist'), { recursive: true });
  const marker = 'FIXTURE_NOT_FOR_LOGS';
  const install = async (id, descriptor, source) => {
    const dir = path.join(root, 'dist/builtin-plugins', id);
    await fs.mkdir(path.join(dir, 'assets'), { recursive: true });
    await fs.writeFile(path.join(dir, 'assets/integration.json'), typeof descriptor === 'string' ? descriptor : JSON.stringify({ name: id, description: 'Fixture', ...descriptor }));
    if (source) await fs.writeFile(path.join(dir, 'integration.js'), source);
  };
  const model = id => ({ provider: { id, models: [{ id: 'fixture-bad' }] } });
  const boom = `throw new Error('${marker}');`;
  await Promise.all([
    install('broken-json', `{ invalid=${marker}`, boom),
    install('bad-models', { provider: { id: 'bad-models', models: [null] } }, boom),
    install('missing-entry', { desktop: true }),
    install('broken-desktop', { desktop: true }, `export function createBackend() { ${boom} }`),
    install('invalid-desktop', { desktop: true }, 'export function createBackend() {}'),
    install('broken-import', model('broken-import'), boom),
    install('broken-startup', model('broken-startup'), `export function createProvider() { ${boom} }`),
    install('good-provider', { provider: { id: 'good-provider', models: [{ id: 'fixture-good' }] } },
      `export function createProvider(p) { return { id:p.id, models:p.models, baseURL:'https://good.invalid/v1', apiKey:'fixture' }; }`),
  ]);
  const providers = Object.fromEntries(['alternate', 'bad-models', 'broken-import', 'broken-startup'].map(id => [id, {
    baseURL: 'https://fixture.invalid/v1', apiKey: 'fixture', models: [id === 'alternate' ? 'fixture-alt' : 'fixture-bad'],
  }]));
  await fs.writeFile(path.join(home, 'settings.json'), JSON.stringify({ defaultProvider: 'alternate', disabledBuiltins: ['codex-provider'],
    providers, [setting]: ['broken-json', 'google-gemini', 'google-antigravity'],
  }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/KEY|TOKEN|OPENAI_BASE_URL/i.test(key)) delete env[key];
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', `await (${checkIntegrationFailures.toString()})();`], {
    cwd: root, env: { ...env, HOME: home, USERPROFILE: home, AGENT_SH_HOME: home, ASHUB_ACCESS_TOKEN: 'optional-integration-fixture' }, timeout: 20000, encoding: 'utf8',
  });
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  assert(!run.stderr.includes(marker));
  assert.equal((run.stderr.match(/broken-startup: startup failed/g) ?? []).length, 1);
});

// Reuse the real desktop integration descriptors and Hub across independent
// processes; registering an Antigravity backend must never launch its CLI.
async function checkProjectReviewStartup(spec) {
  const assert = (await import('node:assert/strict')).default;
  const fs = (await import('node:fs/promises')).default;
  const { once } = await import('node:events');
  const { createDesktopIntegrations } = await import('./dist/integrations.js');
  const { startHub } = await import('./dist/hub.js');
  const component = 'builtin:integration:google-antigravity';
  const file = `${process.env.AGENT_SH_HOME}/settings.json`;
  const localFetch = globalThis.fetch;
  globalThis.fetch = () => assert.fail('Cold registration must not call a provider');
  const desktopIntegrations = await createDesktopIntegrations(() => assert.fail('No provider proxy lookup'));
  const hub = startHub({host:'127.0.0.1',port:0,webRoot:'./web',desktopIntegrations,
    makeBridge:()=>assert.fail('Policy inspection must not start a conversation')});
  try {
    if(!hub.server.listening)await once(hub.server,'listening');
    const call = (route, method = 'GET', payload) => localFetch(`http://127.0.0.1:${hub.server.address().port}${route}`, {
      method, signal:AbortSignal.timeout(3000), headers:{Authorization:'Bearer optional-integration-fixture','Content-Type':'application/json'},
      body:JSON.stringify(payload),
    });
    const json = async (route, method, payload) => {
      const response=await call(route,method,payload),raw=await response.text();
      assert.equal(response.status,200,`${route}: ${raw}`);return JSON.parse(raw);
    };
    const catalog=async ()=>(await json('/api/plugins')).plugins.find(entry=>entry.id===component);
    const chats=async ()=>(await json('/integrations')).conversationBackends.map(row=>row.kind);
    const check = async enabled => {
      assert.equal(await catalog(), undefined);
      assert.equal((await call('/api/projects/session-backends')).status,404);
      assert(!desktopIntegrations.backends.some(b=>b.project));
      assert.equal((await chats()).includes('antigravity'), enabled);
      assert.equal(hub.antigravityReviewPolicy, undefined);
    };
    const old = await fs.readFile(file, 'utf8');
    for (const input of [{projectReview:true}, {projectReview:false,enabled:true}, {}, {enabled:'yes'}, {enabled:true}, {enabled:false}]) {
      const r = await call('/api/plugins', 'PUT', {id:component, ...input});
      assert.equal(r.status, 400, await r.text());
    }
    assert.equal(await fs.readFile(file, 'utf8'), old);
    await check(spec.enabled);
    const stale = await json('/api/config');
    assert(!Object.hasOwn(stale, "ashub.integrations.disabled"));
    assert(!Object.hasOwn(stale, "disabledBuiltins"));
    assert.equal((await call("/api/config", "PUT", stale)).status, 200);
    await check(spec.enabled);
    assert.deepEqual(await json('/sessions'),[]);
  } finally {await hub.shutdown();}
}

const reviewProject = path.resolve(import.meta.dirname, '..');
async function coldProjectReview(t, phases, initial={}) {
  const home=await fs.mkdtemp(path.join(os.tmpdir(),'ashub-project-review-cold-'));
  t.after(()=>fs.rm(home,{recursive:true,force:true}));
  await fs.writeFile(path.join(home,'settings.json'),JSON.stringify({disabledBuiltins:['codex-provider'],...initial}));
  for(const {name,legacy,...spec} of phases) {
    const env={HOME:home,USERPROFILE:home,AGENT_SH_HOME:home,PATH:process.env.PATH,ASHUB_ACCESS_TOKEN:'optional-integration-fixture',
      ...(process.env.TMPDIR?{TMPDIR:process.env.TMPDIR}:{}),...(legacy?{ASHUB_EXPERIMENTAL_ANTIGRAVITY_WORKER:'1'}:{})};
    const run=spawnSync(process.execPath,['--input-type=module','-e',`await (${checkProjectReviewStartup.toString()})(${JSON.stringify(spec)});`],
      {cwd:reviewProject,env,timeout:12000,encoding:'utf8'});
    assert.equal(run.status,0,`${name}: ${run.error?.message??run.stderr}`);
    t.diagnostic(`${name}: cold Hub exit ${run.status}`);
  }
}

test("built-in backend ignores legacy opt-outs across restarts", {skip:omitted}, async t=>{
  await coldProjectReview(t,[{name:"legacy flags",legacy:true,enabled:true},{name:"restart",enabled:true}],
    {[setting]:["google-antigravity"],"ashub.integrations.projectReview":{"google-antigravity":false}});
});

test('excluded build has no Antigravity catalog entry or backend', {skip:!omitted},async t=>{
  await coldProjectReview(t,[{name:'manifest excluded; neither env nor settings create a backend',omitted:true,legacy:true,enabled:false}],
    {'ashub.integrations.projectReview':{'google-antigravity':true}});
});

const coldFixtures = [
  { name: 'Gemini settings key only', settings: { providers: { gemini: { apiKey: 'fixture-key' } } } },
  { name: 'Gemini keys.json key only', keys: { gemini: 'fixture-key' } },
  { name: 'enabled Gemini keys.json key only', enabled: true, keys: { gemini: 'fixture-key' } },
  { name: 'enabled DeepSeek environment key', env: { DEEPSEEK_API_KEY: 'fixture-key' }, configured: true },
  { name: 'keyless OpenAI compatible endpoint', missing: true, env: { OPENAI_BASE_URL: 'http://127.0.0.1:1/v1' }, configured: true },
  { name: 'signed-in Codex', codex: true, configured: true },
  { name: 'damaged JSON, Hub first', damaged: true, raw: '{"ashub.integrations.disabled":["google-gemini"],"key":FIXTURE_CONTENT_NOT_FOR_LOGS}' },
  { name: 'damaged JSON, desktop discovery first', damaged: true, desktopFirst: true, raw: '{"key":FIXTURE_CONTENT_NOT_FOR_LOGS}' },
  { name: 'unreadable settings file', damaged: true, directory: true },
  { name: 'invalid settings object', damaged: true, raw: '[]' },
  { name: 'invalid optional integration policy', damaged: true, configStatus: 200, raw: '{"ashub.integrations.disabled":[false]}' },
];

for (const fixture of coldFixtures) test(`cold startup: ${fixture.name}`, async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ashub-integration-cold-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (/KEY|TOKEN|OPENAI_BASE_URL/i.test(key)) delete env[key];
  Object.assign(env, { HOME: home, USERPROFILE: home, AGENT_SH_HOME: home, ASHUB_ACCESS_TOKEN: 'optional-integration-fixture', ...fixture.env });
  const file = path.join(home, 'settings.json');
  const settings = { disabledBuiltins: fixture.codex ? [] : ['codex-provider'],
    ...(!fixture.enabled ? { [setting]: ['google-gemini'] } : {}), ...fixture.settings };
  if (fixture.directory) await fs.mkdir(file);
  else if (!fixture.missing) await fs.writeFile(file, fixture.raw ?? JSON.stringify(settings));
  if (fixture.keys) await fs.writeFile(path.join(home, 'keys.json'), JSON.stringify(fixture.keys));
  if (fixture.codex) {
    await fs.mkdir(path.join(home, 'codex-provider'));
    await fs.writeFile(path.join(home, 'codex-provider', 'auth.json'), JSON.stringify({ access: 'fixture', refresh: 'fixture', accountId: 'fixture', expires: 1 }));
  }
  const registryUnavailable = !!(fixture.damaged && fixture.configStatus !== 200);
  if (registryUnavailable) {
    const plugin = path.join(home, 'extensions', 'cold-fixture');
    await fs.mkdir(plugin, { recursive: true });
    await fs.writeFile(path.join(plugin, 'package.json'), JSON.stringify({ name: 'cold-fixture', version: '1.0.0', type: 'module' }));
    await fs.writeFile(path.join(plugin, 'ashub-plugin.json'), JSON.stringify({ schemaVersion: 2, id: 'cold-fixture', name: 'Cold-start fixture',
      entries: { application: 'app.mjs' }, requires: { hostApi: '^1', capabilities: ['application-lifecycle'] } }));
    await fs.writeFile(path.join(plugin, 'app.mjs'), `import { appendFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(path.join(home, 'fixture-app.started'))}, 'started');
export default () => {};`);
  }
  const geminiAllowed = !omitted;
  const spec = { geminiAllowed, configured: fixture.configured ?? geminiAllowed, ...fixture, omitted, registryUnavailable };
  const invoke = data => spawnSync(process.execPath, ['--input-type=module', '-e', `await (${checkStartup.toString()})(${JSON.stringify(data)});`], {
    cwd: path.resolve(import.meta.dirname, '..'), env, timeout: 10000, encoding: 'utf8',
  });
  const run = invoke(spec);
  assert.equal(run.status, 0, run.error?.message ?? run.stderr);
  if (fixture.damaged) {
    assert(!run.stderr.includes('FIXTURE_CONTENT_NOT_FOR_LOGS'));
  }
  if (registryUnavailable) {
    assert.match(run.stderr, /\[extensions\].*settings\.json.*restart/i);
    const restarted = invoke({ restarted: true, omitted });
    assert.equal(restarted.status, 0, restarted.error?.message ?? restarted.stderr);
  }
});

test(omitted ? 'Google-free build preserves history and runs another provider' : 'legacy opt-outs cannot hide installed integrations or retired history', async t => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'ashub-integration-runtime-'));
  const settingsFile = path.join(home, 'settings.json');
  process.env.AGENT_SH_HOME = home;
  process.env.ASHUB_ACCESS_TOKEN = 'optional-integration-fixture';
  process.env.ASHUB_EXPERIMENTAL_ANTIGRAVITY_WORKER = '1';
  delete process.env.OPENAI_BASE_URL;
  for (const key of Object.keys(process.env)) if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key) && key !== 'ASHUB_ACCESS_TOKEN') delete process.env[key];
  const settings = { disabledBuiltins: ['codex-provider'], defaultProvider: omitted ? "gemini" : "alternate",
    providers: {
      gemini: { apiKey: 'disabled-fixture-key', baseURL: 'https://disabled.invalid/v1', models: ['custom-gemini-name'] },
      alternate: { apiKey: 'fixture-key', baseURL: 'https://alternate.invalid/v1', models: ['fixture-model'] },
    },
    ...(!omitted ? { [setting]: ['google-gemini', 'google-antigravity'] } : {}),
  };
  await fs.writeFile(settingsFile, JSON.stringify(settings));
  const data = path.join(home, 'hub-sessions');
  await fs.mkdir(data);
  const saved = [['feed01', 'agent', 'gemini', 'custom-gemini-name'], ['feed02', 'antigravity'], ['feed03', 'agent', undefined, 'gemini-4-neon']];
  for (const [id, kind, provider, model] of saved) {
    if (kind === 'agent' && !omitted) await fs.writeFile(path.join(data, id + '.messages.json'), JSON.stringify([{role:'assistant',content:`saved-${id}`} ]));
    await fs.writeFile(path.join(data, id + '.meta.json'), JSON.stringify({ id, kind, provider, model, cwd: home, title: id, startedAt: 1, firstQuery: 'old query',
      ...(kind === 'antigravity' ? { projectWorker: true } : {}) }));
    await fs.writeFile(path.join(data, id + '.replay.jsonl'), `id: 11\ndata: ${JSON.stringify({ meta: { source: id, name: 'agent:response-segment', ts: 1 }, payload: { text: `saved-${id}` } })}\n\n`);
  }
  const { startHub } = await import('../dist/hub.js');
  const { AshBridge } = await import('../dist/bridges/ash.js');
  const { desktopConversationBackends } = await import('../dist/integrations.js');
  const published = await desktopConversationBackends(() => { assert.fail('registration backend queried proxy'); });
  assert.equal(published.length, omitted ? 0 : 1);
  let launches = 0;
  let live, liveOptions;
  const hub = startHub({ host: '127.0.0.1', port: 0, webRoot: path.resolve(import.meta.dirname, '../web'),
    conversationBackends: published, makeBridge: opts => { launches++; liveOptions = opts; return live = new AshBridge(opts); } });
  t.after(async () => { try { await hub.shutdown(); } finally { await fs.rm(home, { recursive: true, force: true }); } });
  await once(hub.server, 'listening');
  const localFetch = globalThis.fetch;
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    assert.equal(new URL(input instanceof Request ? input.url : input).hostname, 'alternate.invalid');
    assert.equal(JSON.parse(init.body).model, 'fixture-model');
    calls++;
    const chunks = [ { choices: [{ delta: { content: 'Alternate answer' }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: 'stop' }] } ];
    return new Response(chunks.map(x => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n');
  });
  const call = (route, method = 'GET', body, signal) => localFetch(`http://127.0.0.1:${hub.server.address().port}${route}`, {
    method, headers: { Authorization: 'Bearer optional-integration-fixture', 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal,
  });
  const json = async (...args) => {
    const r = await call(...args); assert(r.ok, `${args[0]} ${r.status}: ${await r.clone().text()}`); return r.json();
  };
  assert.equal((await json("/integrations")).conversationBackends.length, omitted ? 0 : 1);
  assert.equal((await call("/api/models/gemini")).status, omitted ? 404 : 200);
  if (omitted) assert.equal((await call("/sessions", "POST", { cwd: home, kind: "antigravity" })).status, 403);
  const sessions = await json('/sessions');
  for (const [id, kind, provider, model] of saved) {
    const row = sessions.find(s => s.instanceId === id);
    assert.equal(row.provider, provider ?? (model ? 'gemini' : undefined));
    assert.equal(row.kind, kind);
    const unavailable = omitted || kind === "antigravity";
    assert.equal(!!row.backendUnavailable, unavailable);
    if (unavailable) assert.equal(row.readOnlyContext, true);
    const events = await readReplay(await call(`/events?subs=${id}:all`));
    assert.deepEqual(events.filter(e => e.meta.name === 'agent:response-segment').map(e => e.payload.text), [`saved-${id}`]);
    if (unavailable) assert.equal((await call(`/${id}/submit`, 'POST', { query: 'do not send' })).status, 503);
  }
  const restored = omitted ? 0 : 2; // Replay opens the two installed Gemini sessions, never the retired worker.
  assert.equal(launches, restored);
  assert.equal(calls, 0, "history access must not submit model requests");
  const streamSignal = AbortSignal.timeout(3000);
  const stream = await call('/events?subs=feed02:100', 'GET', undefined, streamSignal);
  assert.equal(stream.status, 200);
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let replay = '';
  try {
    while (!replay.includes('hub:replay-done')) {
      const { value, done } = await reader.read();
      if (done) break;
      replay += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel(); }
  assert.match(replay, /saved-feed02/);
  assert.match(replay, /"backendUnavailable":/);
  const plugins = async () => (await json('/api/plugins')).plugins.filter(p => [gemini, antigravity].includes(p.id));
  assert.deepEqual(await plugins(), []);
  assert.equal((await call("/api/plugins", "PUT", {id:gemini,enabled:false})).status,400);
  assert.deepEqual(JSON.parse(await fs.readFile(settingsFile, "utf8")).providers, settings.providers);
  const { instanceId } = await json('/sessions', 'POST', { cwd: home });
  assert.equal(launches, restored + 1);
  if (omitted) assert.equal((await call(`/${instanceId}/backend`, 'POST', { kind: 'antigravity' })).status, 403);
  assert.equal((await live.getModels()).models.some(m => m.provider === 'gemini'), !omitted);
  await live.submit('Use only another provider');
  assert.equal(calls, 1);
  const [{ id: projectId }] = await json('/api/projects', 'POST', { action: 'create', name: 'Fixture', cwd: home, add: [instanceId] });
  assert.equal((await liveOptions.hostAccess.catalog()).projectSessionBackends, undefined);
  await assert.rejects(liveOptions.hostAccess.execute({ idempotencyKey: 'omitted-worker-fixture', operations: [{ type: 'conversation.createProjectWorker',
    input: { projectId, title: 'Unavailable reviewer', backend: 'google-antigravity' } }] }, () => assert.fail('Missing backend must not prompt')), /Unsupported host operation/);
  await assert.rejects(liveOptions.conversationAccess.send('feed02', 'Do not deliver'), /unavailable or outside this project/);
  assert.equal(launches, restored + 1, 'reading old records and rejecting missing workers must not launch another backend');
});
