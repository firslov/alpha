const test = require('node:test');
const assert = require('node:assert/strict');
const { env, req, Res, fs, path, root, vm, ts } = require('./harness.cjs');
const { ui, El } = require('./ui-harness.cjs');
const plain = v => JSON.parse(JSON.stringify(v));
const model = (id, provider = 'openai') => ({id,provider});
// Include the production lock predicate in isolated picker excerpts.
const pickerLock = source => source.match(/^const selectionLocked = .*;$/m)[0] + '\n';

function thinkingUi() {
  const u=ui(), session=u.active.peek();
  const control=u.e.load('web/js/thinking-control.js');
  const source=ts.createSourceFile('sse.js',fs.readFileSync(path.join(root,'web/js/sse.js'),'utf8'),ts.ScriptTarget.Latest,true);
  let code;
  function visit(n) {
    if(ts.isMethodDeclaration(n)&&n.name?.text==='agent:info')code=n.getText(source);
    ts.forEachChild(n,visit);
  }
  visit(source);
  Object.assign(u.e.context,{activeSession:u.active,refreshModelChip(){},renderUsage(){},renderInstanceLabel(){},syncAllBalanceChips(){}});
  const handler=vm.runInContext('({'+code+'})["agent:info"]',u.e.context);
  const update=p=>handler.call(session,p);
  update({model:'gpt-5.2',provider:'openai',thinkingLevel:'low',thinkingLevels:['none','low','medium','high','xhigh'],thinkingSupported:true});
  return {...u,session,control,update};
}

function modelSwitchUi() {
  const u=thinkingUi();
  const source=ts.createSourceFile('sse.js',fs.readFileSync(path.join(root,'web/js/sse.js'),'utf8'),ts.ScriptTarget.Latest,true);
  let code;
  function visit(n) {
    if(ts.isVariableDeclaration(n)&&n.name?.text==='selectModel')code=n.initializer.getText(source);
    ts.forEachChild(n,visit);
  }
  visit(source);
  Object.assign(u.e.context,{BALANCE_PROVIDERS:new Set(),toast:(...args)=>u.toasts.push(args),t:s=>s});
  const selectModel=vm.runInContext('('+code+')',u.e.context);
  return {...u,selectModel};
}

for(const target of [{model:'gpt-5.1',provider:'openai'},{model:'gpt-5.2',provider:'codex'}]) {
  test(`late model PUT cannot overwrite newer live identity ${target.model}@${target.provider}`,async()=>{
    const {e,session,selectModel,update}=modelSwitchUi();let finish;
    e.context.fetch=()=>new Promise(resolve=>finish=resolve);
    const selecting=selectModel(session,'gpt-5.2','openai');
    // The original switch succeeds, then another client or command changes it.
    update({model:'gpt-5.2',provider:'openai',thinkingLevel:'high',thinkingLevels:['none','low','medium','high','xhigh']});
    update({...target,thinkingLevel:'low',thinkingLevels:['low','medium','high'],modalities:['text','image']});
    finish({ok:true});await selecting;
    assert.equal(session.agentInfo.model,target.model);assert.equal(session.agentInfo.provider,target.provider);
    assert.deepEqual(plain(session.agentInfo.thinkingLevels),['low','medium','high']);
    assert.deepEqual(plain(session.agentInfo.modalities),['text','image']);
  });
}

test('model PUT retains live capabilities and unchanged identity/status do not cancel its fallback',async()=>{
  const {e,session,selectModel,update}=modelSwitchUi();let finish;
  e.context.fetch=()=>new Promise(resolve=>finish=resolve);
  const confirmed=selectModel(session,'gpt-5.1','openai');
  update({model:'gpt-5.1',provider:'openai',thinkingLevel:'high',thinkingLevels:['none','low','medium','high']});
  finish({ok:true});await confirmed;
  assert.deepEqual(plain(session.agentInfo.thinkingLevels),['none','low','medium','high']);
  const fallback=selectModel(session,'gpt-5.2','openai');
  update({thinkingLevel:'low'});
  update({model:'gpt-5.1',provider:'openai'});
  finish({ok:true});await fallback;
  assert.equal(session.agentInfo.model,'gpt-5.2');assert.equal(session.agentInfo.thinkingLevels,undefined);
});

test('Fast survives same-model metadata, but not a model or provider change', () => {
  const {session,update}=thinkingUi();
  const identity={provider:'codex',model:'fast-fixture'};
  update({...identity,codexFast:true});
  update({...identity,modalities:['image']});
  assert.equal(session.agentInfo.codexFast,true);
  update({codexFast:false});
  assert.equal(session.agentInfo.codexFast,false);
  for (const change of [{model:'other'},{provider:'other'}]) {
    update({...identity,codexFast:true});
    update(change);
    assert.equal(session.agentInfo.codexFast,undefined);
  }
});

test('newer live thinking state supersedes an older GET and notifies the open picker', async () => {
  const {e,doc,session,control,update}=thinkingUi();let finish,notifications=0;
  doc.addEventListener('ash:thinking-changed',()=>notifications++);
  e.context.fetch=()=>new Promise(resolve=>finish=resolve);
  const loading=control.loadThinking(session);
  update({thinkingLevel:'high',thinkingSupported:true,thinkingLevels:['none','low','medium','high','xhigh']});
  assert.equal(notifications,1,'command/other-client changes must refresh the open menu');
  finish({ok:true,json:async()=>({model:'gpt-5.2',provider:'openai',level:'low',levels:['none','low','medium','high','xhigh'],supported:true})});
  assert.equal(await loading,false);
  assert.equal(session.agentInfo.thinkingLevel,'high');
});

test('switching away and back invalidates an old request even when the final model matches', async () => {
  const {e,session,control,update}=thinkingUi();let finish;
  e.context.fetch=()=>new Promise(resolve=>finish=resolve);
  const loading=control.loadThinking(session);
  update({model:'gpt-5.1',provider:'openai',thinkingLevel:'medium',thinkingLevels:['none','low','medium','high']});
  update({model:'gpt-5.2',provider:'openai',thinkingLevel:'xhigh',thinkingLevels:['none','low','medium','high','xhigh']});
  finish({ok:true,json:async()=>({model:'gpt-5.2',provider:'openai',level:'low',levels:['low'],supported:true})});
  assert.equal(await loading,false);assert.equal(session.agentInfo.thinkingLevel,'xhigh');
});

for (const failure of ['http','network','json']) test(`obsolete ${failure} failure cannot replace a newer live thinking state with an error`, async () => {
  const {e,session,control,update}=thinkingUi();let finish,fail;
  e.context.fetch=()=>new Promise((resolve,reject)=>{finish=resolve;fail=reject;});
  const loading=control.loadThinking(session);
  update({thinkingLevel:'high'});
  if(failure==='network')fail(new Error('connection interrupted'));
  else finish(failure==='http'?{ok:false,status:500}:{ok:true,json:async()=>{throw new Error('invalid JSON');}});
  assert.equal(await loading,false);assert.equal(session.agentInfo.thinkingLevel,'high');
  // Genuine current-request failures still reach the retry UI.
  e.context.fetch=async()=>{throw new Error('current failure');};
  await assert.rejects(control.loadThinking(session),/current failure/);
});

for (const changedModel of [false,true]) test(`a pending shortcut does not change thinking after ${changedModel?'model switching':'a newer live update'}`, async () => {
  const u=thinkingUi(),{e,session,update}=u;u.composer();
  session.agentInfo.thinkingLevels=undefined;
  let finish;const writes=[];
  e.context.fetch=async(url,opts)=>{
    if(!opts)return new Promise(resolve=>finish=resolve);
    writes.push(JSON.parse(opts.body));
    return {ok:true,json:async()=>({model:session.agentInfo.model,provider:'openai',level:JSON.parse(opts.body).level,
      levels:session.agentInfo.thinkingLevels,supported:true})};
  };
  const press=Promise.all(u.ids.get('query').events.keydown.map(h=>h({key:'Tab',shiftKey:true,preventDefault(){}})));
  update({model:changedModel?'gpt-5.1':'gpt-5.2',provider:'openai',thinkingLevel:'high',thinkingLevels:['none','low','medium','high']});
  finish({ok:true,json:async()=>({model:'gpt-5.2',provider:'openai',level:'low',levels:['none','low','medium','high','xhigh'],supported:true})});
  await press;
  assert.equal(writes.length,0,'the cancelled shortcut must not submit a new selection');
  assert.equal(session.agentInfo.thinkingLevel,'high');assert.equal(session._thinkingCycleLoading,false);
});

test('shortcut still loads missing capabilities and submits the next supported level when current', async () => {
  const u=thinkingUi(),{e,session}=u;u.composer();session.agentInfo.thinkingLevels=undefined;
  const writes=[];
  e.context.fetch=async(url,opts)=>{
    const level=opts?JSON.parse(opts.body).level:'high';
    if(opts)writes.push(level);
    return {ok:true,json:async()=>({model:'gpt-5.2',provider:'openai',level,levels:['none','low','medium','high','xhigh'],supported:true})};
  };
  const shortcut=isComposing=>Promise.all(u.ids.get('query').events.keydown.map(h=>h({key:'Tab',shiftKey:true,isComposing,preventDefault(){}})));
  await shortcut(true);assert.deepEqual(writes,[],'IME navigation does not change thinking');
  await shortcut(false);
  assert.deepEqual(writes,['xhigh']);assert.equal(session.agentInfo.thinkingLevel,'xhigh');
});

test('save succeeds when confirmed by SSE, but an older POST cannot overwrite a later change', async () => {
  const {e,session,control,update}=thinkingUi();let finish;
  e.context.fetch=()=>new Promise(resolve=>finish=resolve);
  const first=control.saveThinking(session,'high');
  update({thinkingLevel:'high'});
  finish({ok:true,json:async()=>({model:'gpt-5.2',provider:'openai',level:'high',levels:['none','low','medium','high','xhigh'],supported:true})});
  assert.equal(await first,true);assert.equal(session._thinkingPending,false);
  const second=control.saveThinking(session,'xhigh');
  update({thinkingLevel:'xhigh'});update({thinkingLevel:'medium'});
  finish({ok:true,json:async()=>({model:'gpt-5.2',provider:'openai',level:'xhigh',levels:['none','low','medium','high','xhigh'],supported:true})});
  assert.equal(await second,false);assert.equal(session.agentInfo.thinkingLevel,'medium');
});

for (const fast of [false,true]) test(`only live ${fast?'Fast':'level'} confirmation can recover a dropped POST`, async () => {
  const {e,session,control,update}=thinkingUi();
  const target=fast?{codexFast:true}:{thinkingLevel:'high'};
  const other=fast?{thinkingLevel:'medium'}:{codexFast:false};
  const opposite=fast?{codexFast:false}:{thinkingLevel:'low'};
  const start=()=>fast?control.saveCodexFast(session,true):control.saveThinking(session,'high');
  const identity={model:'gpt-5.2',provider:'codex',thinkingLevels:['low','medium','high']};
  update({...identity,...opposite});
  let finish,drop;
  e.context.fetch=()=>new Promise((resolve,reject)=>{finish=resolve;drop=()=>reject(new TypeError('connection lost'));});
  const lost=async (events,confirmed=false)=>{
    const pending=start();events();drop();
    if(confirmed)assert.equal(await pending,true);
    else await assert.rejects(pending,/connection lost/);
    assert.equal(session._thinkingPending,false);
  };
  await lost(()=>{update(target);update(other);},true);
  await lost(()=>{}); // Already equal before this request, no live acknowledgement.
  await lost(()=>update(other));
  await lost(()=>{session.state.replaying=true;update(target);session.state.replaying=false;});
  await lost(()=>{update(target);update({model:'elsewhere'});update({...identity,...target});});
  await lost(()=>{update(target);update(opposite);});
  const rejected=start();update(target);finish({ok:false,status:403,text:async()=>'denied'});
  await assert.rejects(rejected,/denied/);
  const interrupted=start();update(target);finish({ok:true,json:async()=>{throw new TypeError('body lost');}});
  assert.equal(await interrupted,true);
});

test('live picker refresh preserves keyboard focus without stealing focus from the composer', () => {
  const u=ui(),session=u.active.peek(),rootEl=new El(),oldButton=new El(),newButton=new El();
  oldButton.dataset.level='high';u.doc.activeElement=oldButton;
  rootEl.contains=node=>node===oldButton;
  let html='';Object.defineProperty(rootEl,'innerHTML',{get:()=>html,set:v=>{html=v;if(u.doc.activeElement===oldButton)u.doc.activeElement=u.doc.body;}});
  rootEl.querySelector=()=>newButton;newButton.focus=()=>{u.doc.activeElement=newButton;};
  const source=fs.readFileSync(path.join(root,'web/js/sse.js'),'utf8');
  const start=source.indexOf('const renderThinkingDropdown ='),end=source.indexOf('\n};',start)+3;
  Object.assign(u.e.context,{_dropdownOwner:session,_sharedDropdown:{querySelector:()=>rootEl},
    thinkingChoices:()=>['default','low','high'],thinkingLabel:s=>s,escapeAttr:String,t:s=>s});
  vm.runInContext(pickerLock(source)+source.slice(start,end)+'\nglobalThis.renderTestThinking=renderThinkingDropdown;',u.e.context);
  u.e.context.renderTestThinking(session);assert.equal(u.doc.activeElement,newButton);
  u.doc.activeElement=u.doc.getElementById('query');
  u.e.context.renderTestThinking(session);assert.equal(u.doc.activeElement,u.doc.getElementById('query'));
});

test('model profiles expose native levels, forced thinking, and no invented ladder', () => {
  const {reasoningProfile:p} = env().load('src/providers/reasoning.ts');
  assert.deepEqual(plain(p(model('gpt-5')).levels), ['minimal','low','medium','high']);
  assert.deepEqual(plain(p(model('gpt-5.1')).levels), ['none','low','medium','high']);
  assert.deepEqual(plain(p(model('gpt-5.2-2025-12-11')).levels), ['none','low','medium','high','xhigh']);
  assert.deepEqual(plain(p(model('deepseek-v4-flash','deepseek')).levels), ['off','low','high','max']);
  assert.deepEqual(plain(p(model('glm-5.3','zai-coding-plan')).levels), ['low','high','max']);
  assert.deepEqual(plain(p(model('glm-4.7','zai-coding-plan')).levels), ['off','on']);
  for (const m of [model('unknown'), model('gpt-5','private-provider'), {...model('gpt-5'),reasoning:false}]) assert.equal(p(m),null);
});

test('subscription choices survive a missing or reduced catalog without leaking global effort into Auto', () => {
  const e = env();
  const { SessionThinking } = e.load('src/providers/reasoning.ts');
  const { optionalProvider } = e.load('src/integrations.ts');
  const provider = optionalProvider('antigravity');
  const thinking = new SessionThinking();
  const { thinkingChoices } = ui().e.load('web/js/thinking-control.js');
  const auto = model('antigravity-auto','antigravity');
  const family = model('antigravity/test-model','antigravity');
  const request = { reasoning_effort: 'medium' };
  thinking.apply(request,auto,'medium');
  assert.deepEqual(request,{});
  const entry = { id:family.id, reasoningLevels:['low','xhigh','adaptive','extra-high'] };
  provider.models.push(entry);
  for (const level of ['adaptive','extra-high']) {
    thinking.set(family,level);
    assert.equal(new SessionThinking(thinking.restoreState()).state(family).level,level);
  }
  thinking.set(family,'xhigh');
  for (const remaining of [['low'], []]) {
    entry.reasoningLevels = remaining;
    const state = thinking.state(family);
    assert.deepEqual(plain(state.levels),remaining);
    assert.equal(state.level,'xhigh');
    assert.equal(state.supported,true,'user must be able to clear the saved choice');
    assert.deepEqual(plain(thinkingChoices({thinkingSupported:state.supported,thinkingLevels:state.levels})), ['default',...remaining]);
    thinking.apply(request,family,'medium');
    assert.deepEqual(request,{reasoning_effort:'xhigh'});
    assert.throws(()=>thinking.set(family,'xhigh'),/Unsupported/);
  }
  thinking.set(family,'default');
  thinking.apply(request,family,'medium');
  assert.deepEqual(request,{});
  assert.equal(thinking.state(family).supported,false);
});

function declaredThinkingFixture(modules = {}) {
  const e = env({ globals: { structuredClone }, modules });
  const config = { providers: { fixture: {
    apiKey: 'fixture-only', baseURL: 'https://provider.invalid/v1', reasoningShape: 'openai-compatible',
    models: [{ id: 'vendor-reasoner', reasoning: true, reasoningLevels: ['off', 'low', 'max'] },
      { id: 'undeclared-model', reasoning: true }],
  } } };
  assert.equal(e.load('src/config-validation.ts').settingsValidationError(config), null);
  const kernel = e.load('node_modules/agent-sh/src/core/settings.ts');
  const settings = kernel.createSettingsService(config);
  e.settings.getSettings = () => settings.get();
  e.settings.resolveProvider = id => settings.resolveProvider(id);
  e.settings.REASONING_LEVELS = kernel.REASONING_LEVELS;
  e.auth.listAllProviders = () => [{ id: 'fixture' }];
  return { e, config, settings };
}

test('compatible declarations are visible in both the settings-only and active bridge model catalogs', async () => {
  const { e } = declaredThinkingFixture();
  const { AshBridge } = e.load('src/bridges/ash.ts');
  const { getModels } = e.load('src/hub.ts', 'export { getModels };');
  const resolved = e.settings.resolveProvider('fixture');
  const modes = resolved.models.map(id => ({ id, provider: 'fixture', ...resolved.modelCapabilities.get(id) }));
  assert.deepEqual(plain(modes[0].reasoningLevels), ['off', 'low', 'max']);
  const bridge = Object.assign(Object.create(AshBridge.prototype), {
    initPromise: Promise.resolve(), syncCodex: async () => {},
    core: { handlers: { call(name) { assert.equal(name, 'agent:get-models'); return modes; } } },
  });
  for (const sessions of [new Map(), new Map([['s', { kind: 'agent', bridge }]])]) {
    const res = new Res();
    await getModels(req({}, '/api/models/fixture', 'GET'), res, sessions);
    assert.equal(res.statusCode, 200, res.body);
    assert.deepEqual(res.json().models, [
      { id: 'vendor-reasoner', thinkingLevels: ['off', 'low', 'max'] },
      { id: 'undeclared-model', thinkingLevels: [] },
    ]);
  }
});

test('a compatible model selection survives a JSON round trip and reaches the mock SDK with the native request shape', () => {
  const bodies = [];
  const { e } = declaredThinkingFixture({ openai: class {
    chat = { completions: { create: body => bodies.push(plain(body)) } };
  } });
  const active = { id: 'vendor-reasoner', provider: 'fixture' };
  const { EventEmitter } = require('node:events');
  const { AshBridge } = e.load('src/bridges/ash.ts');
  const { SessionThinking } = e.load('src/providers/reasoning.ts');
  const { LlmClient } = e.load('node_modules/agent-sh/src/agent/llm-client.ts');
  const { default: activateCompatible } = e.load('node_modules/agent-sh/src/agent/providers/openai-compatible.ts');
  const resolved = e.settings.resolveProvider('fixture');
  const client = new LlmClient({ apiKey: resolved.apiKey, baseURL: resolved.baseURL, model: active.id });
  const bus = Object.assign(new EventEmitter(), { emitPipe: () => ({ level: 'high' }), onPipeAsync() {} });
  const bridge = Object.assign(Object.create(AshBridge.prototype), { opts: {}, core: { bus, handlers: { call(name) {
    if (name === 'agent:get-model') return { model: active.id, provider: active.provider };
    if (name === 'agent:get-models') return [{ ...active, ...resolved.modelCapabilities.get(active.id) }];
    throw new Error(`Unexpected handler: ${name}`);
  } } } });
  EventEmitter.call(bridge);
  bridge.wire(bridge.core);
  assert.throws(() => bridge.setThinking('high'), /Unsupported thinking level/);
  const send = (level, effort) => {
    bridge.setThinking(level);
    const { thinkingSelections } = plain(bridge.getRestoreState());
    bridge.thinking = new SessionThinking(thinkingSelections);
    assert.equal(bridge.getThinking().level, level);
    const request = { messages: [], reasoning_effort: 'high', reasoning: { effort: 'high' }, thinking: { type: 'enabled' } };
    bus.emit('llm:request', request);
    client.stream(request);
    const body = bodies.at(-1);
    assert.equal(body.model, active.id);
    assert.equal(Object.hasOwn(body, 'reasoning_effort'), effort !== undefined);
    assert.equal(body.reasoning_effort, effort);
    assert.equal(Object.hasOwn(body, 'reasoning'), false);
    assert.equal(Object.hasOwn(body, 'thinking'), false);
  };
  for (const [level, effort] of [['max', 'max'], ['low', 'low'], ['off', undefined], ['default', undefined]]) send(level, effort);
  // Exercise the actual kernel hook as a control. The harness cannot fetch
  // the model catalog; only registration and its request mapper are needed.
  e.context.process.env.OPENAI_BASE_URL = resolved.baseURL;
  let hook;
  activateCompatible({ agent: { providers: { register() {}, configure(_id, value) { hook = value.reasoningParams; } } } });
  assert.deepEqual(plain(hook('off')), { reasoning_effort: 'none' });
  send('off', 'none');
  send('default', undefined);
});

test('compatible profiles use validated declarations only, preferring model overrides over provider defaults', () => {
  const { e, config, settings } = declaredThinkingFixture();
  config.providers.fixture.reasoningLevels = ['high', 'minimal'];
  config.providers.fixture.models.push({ id: 'disabled', reasoning: false, reasoningLevels: ['max'] });
  settings.update(config);
  const { reasoningProfile } = e.load('src/providers/reasoning.ts');
  const fixture = id => model(id, 'fixture');
  assert.deepEqual(plain(reasoningProfile(fixture('vendor-reasoner'))?.levels), ['off', 'low', 'max']);
  assert.deepEqual(plain(reasoningProfile(fixture('undeclared-model'))?.levels), ['minimal', 'high']);
  assert.equal(reasoningProfile(fixture('disabled')), null);
  assert.equal(reasoningProfile({ ...fixture('undeclared-model'), supportsReasoningEffort: false }), null);
  assert.equal(reasoningProfile({ ...fixture('undeclared-model'), reasoningLevels: ['on', 'none', 'ultra'] }), null);
  assert.equal(reasoningProfile({ ...model('vendor-reasoner', 'unknown-shape'), reasoningLevels: ['max'] }), null);
  assert.deepEqual(plain(reasoningProfile({ ...fixture('gpt-5.1'), reasoningLevels: ['max'] })?.levels), ['none', 'low', 'medium', 'high']);
});

test('Codex cache filters client-only ultra while preserving model-specific backend choices', () => {
  const e=env(); e.settings.getSettings=()=>({'codex-provider':{providerId:'subscription'}});
  const cache=path.join(e.os.homedir(),'.codex','models_cache.json'); fs.mkdirSync(path.dirname(cache),{recursive:true});
  fs.writeFileSync(cache,JSON.stringify({models:[
    {slug:'gpt-6.1-sol',supported_reasoning_levels:['low','medium','high','xhigh','max','ultra'].map(effort=>({effort})),default_reasoning_level:'low'},
    {slug:'gpt-6-luna',supported_reasoning_levels:[{effort:'low'},{effort:'high'},{effort:'max'}]},
  ]}));
  const {reasoningProfile:p}=e.load('src/providers/reasoning.ts');
  assert.deepEqual(plain(p(model('gpt-6.1-sol','subscription')).levels),['low','medium','high','xhigh','max']);
  assert.deepEqual(plain(p(model('gpt-6-luna','subscription')).levels),['low','high','max']);
  assert.equal(p(model('unlisted-codex-model','subscription')),null);
});

test('selection persists per model/provider and native request values bypass legacy clamping', () => {
  const {SessionThinking}=env().load('src/providers/reasoning.ts');
  const s=new SessionThinking(), deep=model('deepseek-v4-flash','deepseek'), gpt=model('gpt-5.2');
  assert.equal(s.state(deep,'xhigh').level,'max');
  assert.equal(s.state(model('glm-4.7','zai-coding-plan'),'off').level,'off');
  assert.equal(s.state(model('gpt-5'),'off').level,'minimal');
  assert.equal(s.state(model('gpt-5.1'),'off').level,'none');
  s.set(deep,'max'); s.set(gpt,'xhigh');
  const restored=new SessionThinking(s.restoreState());
  assert.equal(restored.state(deep).level,'max'); assert.equal(restored.state(gpt).level,'xhigh');
  assert.equal(restored.state(model('gpt-5.1')).level,'none');
  assert.throws(()=>s.set(deep,'medium')); assert.throws(()=>s.set(model('glm-5.3','zai-coding-plan'),'off'));
  const request={model:deep.id,messages:[],reasoning_effort:'high',reasoning:{effort:'low'}};
  restored.apply(request,deep,'off');
  assert.deepEqual(plain(request),{model:deep.id,messages:[],thinking:{type:'enabled'},reasoning_effort:'max'});
  restored.apply(request,gpt,'off'); assert.equal(request.reasoning_effort,'xhigh'); assert.equal(request.thinking,undefined);
  restored.set(gpt,'default');restored.apply(request,gpt,'high');assert.equal(request.reasoning_effort,undefined);
});

test('Hub rejects stale model identities and invalid choices before mutating a session', async () => {
  const e=env(), {setThinking}=e.load('src/hub.ts','export {setThinking};');
  let level='high',writes=0;
  const session={id:'aaaaaa',bridge:{getThinking:()=>({model:'deepseek-v4-flash',provider:'deepseek',supported:true,levels:['off','low','high','max'],level}),setThinking:v=>{level=v;writes++;}}};
  for (const [body,status] of [[{level:'max',model:'old-model'},409],[{level:'medium'},400],[{level:'max',model:'deepseek-v4-flash',provider:'deepseek'},200]]) {
    const res=new Res();await setThinking(req(body),res,session);assert.equal(res.statusCode,status);
  }
  assert.equal(writes,1);assert.equal(level,'max');
});

test('UI waits for successful saves, rejects stale responses, and blocks duplicate writes', async () => {
  const u=ui(), {saveThinking,loadThinking}=u.e.load('web/js/thinking-control.js');
  const session=u.active.peek();session.agentInfo={model:'gpt-5.2',provider:'openai',thinkingLevel:'high',thinkingLevels:['none','low','medium','high','xhigh']};
  u.e.context.fetch=async()=>({ok:false,status:400,text:async()=>'unsupported'});
  await assert.rejects(saveThinking(session,'xhigh'));assert.equal(session.agentInfo.thinkingLevel,'high');assert.equal(session._thinkingPending,false);
  let finish;u.e.context.fetch=()=>new Promise(resolve=>finish=resolve);
  const pending=saveThinking(session,'xhigh');assert.equal(session.agentInfo.thinkingLevel,'high');
  const sequence=session._thinkingRequestSeq;
  assert.equal(await loadThinking(session),false,'reopening cannot supersede a pending write');
  assert.equal(session._thinkingRequestSeq,sequence);
  assert.equal(await saveThinking(session,'low'),false);
  session.agentInfo={model:'gpt-5.1',provider:'openai',thinkingLevel:'low'};
  finish({ok:true,json:async()=>({model:'gpt-5.2',provider:'openai',level:'xhigh',levels:['xhigh'],supported:true})});
  assert.equal(await pending,false);assert.equal(session.agentInfo.thinkingLevel,'low');
  const loading=loadThinking(session);session.agentInfo.provider='other-provider';
  finish({ok:true,json:async()=>({model:'gpt-5.1',provider:'openai',level:'high',levels:['high'],supported:true})});
  assert.equal(await loading,false);assert.equal(session.agentInfo.thinkingLevel,'low');
});

function pickerClick(u, bindings) {
  const source=fs.readFileSync(path.join(root,'web/js/sse.js'),'utf8');
  const start=source.indexOf('const getSharedDropdown =');
  const end=source.indexOf('\n};',start)+3;
  Object.assign(u.e.context,{_sharedDropdown:null,_dropdownOwner:u.active.peek(),activeSession:u.active,
    toast:(...args)=>u.toasts.push(args),t:s=>s,...bindings});
  return vm.runInContext(pickerLock(source)+source.slice(start,end)+'\ngetSharedDropdown().events.click[0]',u.e.context);
}

test('picker selection stops the outside-click listener before replacing its target', async () => {
  const u=ui(); let stopped=false,saved=false;
  const click=pickerClick(u,{
    saveThinking:async()=>{saved=true;return true;},
    renderThinkingDropdown:()=>assert(stopped,'target replacement must happen after stopping propagation'),
  });
  const effort=new El();effort.dataset.level='high';
  await click({stopPropagation(){stopped=true;},target:{closest:selector=>selector==='.model-thinking-option'?effort:null}});
  assert(saved);
});

for(const action of ['shortcut','thinking','fast','model']) test(`late ${action} failure is shown only in its owning conversation`,async()=>{
  const u=modelSwitchUi(),{e,session,active,control,toasts}=u;
  session.agentInfo.codexFast=false;
  const click=pickerClick(u,{...control,renderThinkingDropdown(){}});
  if(action==='shortcut')u.composer();
  const target=action==='fast'?'.model-fast input':'.model-thinking-option';
  for(const switched of [false,true]){
    let fail;
    e.context.fetch=()=>new Promise((resolve,reject)=>{fail=()=>action==='shortcut'?reject(Error('offline')):resolve({ok:false,status:400,text:async()=>'rejected'});});
    const pending=action==='shortcut'?Promise.all(u.ids.get('query').events.keydown.map(h=>h({key:'Tab',shiftKey:true,preventDefault(){}})))
      :action==='model'?u.selectModel(session,'gpt-5.1','openai')
      :click({stopPropagation(){},target:{closest:s=>s===target?{checked:true,dataset:{level:'high'}}:null}});
    if(switched)active.value={id:'bbbbbb',state:{},agentInfo:{}};
    fail();await pending;
    assert(!session._thinkingPending && !session._thinkingCycleLoading);
    assert.deepEqual(toasts.splice(0).map(([msg])=>msg),switched?[]:[action==='model'?'model.switch.failed':action==='fast'?'model.fast.failed':'model.thinking.failed']);
  }
});


test('persisted Codex ultra selections migrate to max and never reach the request', () => {
  const e=env(); e.settings.getSettings=()=>({'codex-provider':{providerId:'subscription'}});
  const {SessionThinking,reasoningProfile}=e.load('src/providers/reasoning.ts');
  const m=model('gpt-6-astra','subscription'), key=JSON.stringify([m.provider,m.id]);
  const state=new SessionThinking([[key,'ultra']]);
  assert.deepEqual(plain(reasoningProfile(m).levels),['low','medium','high','xhigh','max']);
  assert.equal(state.state(m).level,'max');
  const request={reasoning_effort:'ultra'}; state.apply(request,m,'high');
  assert.deepEqual(plain(request),{reasoning_effort:'max'});
  assert.deepEqual(plain(state.restoreState()),[[key,'max']]);
  assert.throws(()=>state.set(m,'ultra'),/Unsupported thinking level/);
  assert.equal(reasoningProfile(model('gpt-6.9-unknown','subscription')),null);
});

test('model picker remains actionable before the first model is known and respects the visibility preference', () => {
  const source = ts.createSourceFile('sse.js', fs.readFileSync(path.join(root, 'web/js/sse.js'), 'utf8'), ts.ScriptTarget.Latest, true);
  const declarations = source.statements.flatMap(statement => statement.declarationList?.declarations ?? []);
  const chip = declarations.find(declaration => declaration.name.text === 'refreshModelChip');
  const wrap = {dataset:{uiUsageModelShow:'true'}};
  let click, opened;
  const session = {agentInfo:{provider:'openai'}, modelPickerEl:{}, modelEl:{
    closest:()=>wrap, addEventListener:(name, listener)=>{if(name==='click') click=listener;}
  }};
  const catalog = new Map();
  const parts = {};
  Object.assign(session.modelEl, { setAttribute(){}, querySelector: key => parts[key] ??= {} });
  const listener = source.statements.find(s => s.getText(source).startsWith('composerModelBtn?.addEventListener'));
  const refresh = vm.runInNewContext('const refresh='+chip.initializer.getText(source)+';'+listener.getText(source)+';refresh', {
    activeSession:{peek:()=>session},composerModelBtn:session.modelEl,composerPrefs:wrap,
    _dropdownOwner:null,_pendingModelMenu:null,telemetry:{paint(){},close(){}},getCachedProviderBalance:()=>'',
    displayModel: env().load('web/js/reasoning.js').displayModel,
    syncQuota:s=>assert.equal(s,session), t:key=>key, getSession:id=>catalog.get(id), toggleModelDropdown:s=>{opened=s;}
  });
  refresh(session);
  assert.equal(session.modelEl.hidden,false);
  assert.equal(parts['.cm-name'].textContent,'model.choose');
  click({stopPropagation(){}});
  assert.equal(opened,session);
  session.agentInfo = {model:'deepseek-flash',provider:'deepseek'};
  refresh(session);
  assert.equal(parts['.cm-name'].textContent,'deepseek-flash');
  assert.equal(session.modelEl.title,'deepseek-flash@deepseek');
  session.agentInfo = { model:'antigravity/gemini-4-hydrogen', provider:'antigravity' };
  refresh(session);
  assert.equal(parts['.cm-name'].textContent, 'Gemini 4 Hydrogen');
  assert.equal(session.modelEl.title,'Gemini 4 Hydrogen@antigravity');
  refresh({agentInfo:{model:'stale'}});
  assert.equal(parts['.cm-name'].textContent, 'Gemini 4 Hydrogen');
  session.kind = 'antigravity';
  opened = null;
  refresh(session);
  assert.equal(parts['.cm-name'].textContent, 'new.antigravity');
  click({ stopPropagation() {} });
  assert.equal(opened, null);
  session.kind='fixture-reviewer';session.id='review';catalog.set('review',{backendLabel:'Fixture Reviewer'});
  refresh(session);
  assert.equal(parts['.cm-name'].textContent,'Fixture Reviewer');assert.equal(session.modelEl.disabled,true);
  wrap.dataset.uiUsageModelShow='false';
  refresh(session);
  assert.equal(session.modelEl.hidden,true);
});

function pendingPickerFixture(integrations) {
  const source = fs.readFileSync(path.join(root, 'web/js/sse.js'), 'utf8');
  const lifecycle = source.slice(source.indexOf('let _sharedDropdown'), source.indexOf('const getSharedDropdown'));
  const toggle = source.slice(source.indexOf('const toggleModelDropdown'), source.indexOf('const selectModel ='));
  const chip = () => ({isConnected:true, getBoundingClientRect:()=>({left:0,top:300})});
  const session = {id:'owner',kind:'agent',hasHistory:false,state:{},modelEl:chip()};
  const backends = { contains(node) { return node === this; }, replaceChildren(...children) { assert.equal(children.length, 0); } };
  const dropdown = {hidden:true,style:{},querySelector:selector=>selector==='.model-backends' ? backends : null,querySelectorAll:()=>[],contains:()=>false};
  const document = new EventTarget();
  const requests = [];
  let opened=0, errors=0;
  const context=vm.createContext({
    document, AbortController, AbortSignal, CustomEvent, activeSession:{peek:()=>session}, get composerModelBtn(){return session.modelEl;}, window:{innerWidth:800},
    getSession:()=>undefined,pinnedIds:{value:new Set()},conversationEntries:{value:[]},
    fetch(url){
      if(url==='/integrations') return Promise.resolve({ok:true,json:async()=>{
        await integrations;
        return {conversationBackends:[]};
      }});
      assert.equal(url,'/api/models');
      return new Promise(resolve=>requests.push(resolve));
    }, toast(){errors++;},t:key=>key,
    getSharedDropdown:()=>dropdown,
    buildModelDropdown(){},updateModelDropdownSelection(){},refreshThinkingDropdown(){opened++;},
    effect(fn){fn();return ()=>{};},MutationObserver:class{observe(){} disconnect(){}},setTimeout,clearTimeout
  });
  const cache = source.slice(source.indexOf('let _allModelsCache'),source.indexOf('// Build a quick lookup')).replace(/^export /gm,'');
  const transport = fs.readFileSync(path.join(root, 'web/js/model-catalog.js'), 'utf8').replace(/^export /gm,'');
  const api=vm.runInContext(transport+cache+lifecycle+'\n_sharedDropdown=getSharedDropdown();\n'+toggle+'\n({toggleModelDropdown,hideModelDropdown,invalidateModelCache,setModelCache,getCache:()=>_allModelsCache})',context);
  const respond=(id='deepseek-flash')=>requests.shift()({ok:true,json:async()=>({providers:[{name:'deepseek',models:[{id}]}]})});
  return {api,session,dropdown,document,requests,respond,opened:()=>opened,errors:()=>errors};
}

test('a dismissed or replaced picker ignores a late catalog and releases its outside-click listener', async () => {
  const {api,session,dropdown,document,requests,respond,opened}=pendingPickerFixture();
  const first=api.toggleModelDropdown(session);
  const second=api.toggleModelDropdown(session);
  const count=requests.length;
  while(requests.length)respond();
  await Promise.all([first,second]);
  assert.equal(count,1,'second activation cancels pending open');
  assert.equal(opened(),0);
  const replaced=api.toggleModelDropdown(session);
  session.modelEl={...session.modelEl};
  respond();await replaced;
  assert.equal(opened(),0,'resync must not open on replacement chip');
  api.invalidateModelCache();
  const outside=api.toggleModelDropdown(session);
  document.dispatchEvent(new Event('click'));
  respond();await outside;
  assert.equal(opened(),0,'clicking elsewhere while loading dismisses pending open');
  api.invalidateModelCache();
  const normal=api.toggleModelDropdown(session);respond();await normal;
  assert.equal(opened(),1);assert.equal(dropdown.hidden,false);
  document.dispatchEvent(new Event('click'));
  assert.equal(dropdown.hidden,true);
});

test('a model change in one chat cannot lock or prematurely unlock another chat’s picker', async () => {
  const u = ui();
  const source = fs.readFileSync(path.join(root, 'web/js/sse.js'), 'utf8');
  const definition = name => {
    const start = source.indexOf('const ' + name + ' =');
    return source.slice(start, source.indexOf('\n};', start) + 3);
  };
  const chats = ['a','b'].map(id => ({id, agentInfo:{}}));
  const pending = new Map();
  Object.assign(u.e.context, {
    t:key=>key, _sharedDropdown:null, _dropdownOwner:chats[0],cachedQuotaWindows:()=>'',getCachedProviderBalance:()=>'',
    renderThinkingDropdown(){}, refreshThinkingDropdown(){},
    selectModel:session => new Promise(resolve => pending.set(session.id, resolve)),
  });
  const {dd, render} = vm.runInContext(pickerLock(source) + definition('getSharedDropdown') + '\n' + definition('updateModelDropdownSelection') +
    '\n({dd:getSharedDropdown(),render:updateModelDropdownSelection})',u.e.context);
  const option = new El(); option.dataset = {model:'test-model', provider:'test-provider'};
  const group = new El(); group.dataset.provider = 'test-provider';
  group.querySelector = () => null; group.querySelectorAll = () => [option];
  dd.querySelectorAll = selector => selector === '.model-group' ? [group] : [option];
  const click = () => dd.events.click[0]({stopPropagation(){},target:{closest:s=>s === '.model-option' ? option : null}});
  const first = click();
  assert.equal(option.disabled,true);
  u.e.context._dropdownOwner = chats[1];
  render(dd,chats[1]);
  assert.equal(option.disabled,false,'idle second chat can select a model immediately');
  const second = click();
  assert(pending.has('b'));
  pending.get('a')(); await first;
  assert.equal(option.disabled,true,'completion from first chat must not unlock second request');
  pending.get('b')(); await second;
  assert.equal(option.disabled,false);
});

test('late replay from a background chat cannot change the active model’s image upload control', () => {
  const u = ui();
  const source = fs.readFileSync(path.join(root, 'web/js/sse.js'), 'utf8');
  const start = source.indexOf('const onReplayDone =');
  const end = source.indexOf('\n};', start) + 3;
  Object.assign(u.e.context, {
    activeSession:u.active, sweepOrphanThinking(){}, forceScrollBottom(){}, refreshGitBranch(){},
    refreshModelChip(){}, refreshCwdChip(){}, syncAllBalanceChips(){},
  });
  const done = vm.runInContext(source.slice(start,end) + '\nonReplayDone',u.e.context);
  const chat = modalities => ({agentInfo:{modalities}, streamEl:{querySelectorAll:()=>[]}});
  const image = chat(['text','image']), text = chat(['text']);
  const button = u.doc.getElementById('vision-indicator');
  for (const [active, background, expectedHidden] of [[image,text,false],[text,image,true]]) {
    u.active.value = active;
    done(active);
    assert.equal(button.hidden,expectedHidden);
    done(background);
    assert.equal(button.hidden,expectedHidden,'background replay must preserve current capability');
  }
});

test('background catalog changes preserve an active picker open but cannot revive a cancelled one', async () => {
  for (const cancel of [false,true]) {
    const f=pendingPickerFixture();
    const opening=f.api.toggleModelDropdown(f.session);
    f.api.invalidateModelCache(); // Another conversation updates the shared provider catalog.
    f.respond('stale');
    await new Promise(setImmediate);
    assert.equal(f.requests.length,1,'the current opening must retry an invalidated catalog');
    assert.equal(f.api.getCache(),null);
    if (cancel) f.api.hideModelDropdown();
    f.respond('updated');
    await opening;
    assert.equal(f.opened(),cancel ? 0 : 1);
    assert.equal(f.api.getCache()?.providers[0].models[0].id,cancel ? undefined : 'updated');
  }
});

for(const cancelled of [true,false]) test(`extension change during picker open reports ${cancelled?'no error after dismissal':'only one catalog error'}`,async()=>{
  const f=pendingPickerFixture();
  const opening=f.api.toggleModelDropdown(f.session);
  f.document.dispatchEvent(new CustomEvent('ash:host-state-changed',{detail:{domains:['extensions']}}));
  assert.equal(f.requests.length,2); // Opening snapshot and shared discovery.
  if(cancelled)f.api.hideModelDropdown();
  const fail=()=>f.requests.shift()({ok:false,status:503});
  fail();fail();await new Promise(setImmediate);
  assert.equal(f.requests.length,cancelled?0:1);
  if(!cancelled)fail();
  await opening;
  assert.equal(f.opened(),0);
  assert.equal(f.errors(),cancelled?0:1);
});

test('catalog invalidation while waiting for integrations covers both cache hits and fresh reads', async () => {
  for (const mode of ['fresh','cached','dismissed','replaced','retry spent']) {
    let release;
    const f=pendingPickerFixture(new Promise(resolve=>{release=resolve;}));
    if (mode==='cached') f.api.setModelCache({providers:[{name:'deepseek',models:[{id:'initial'}]}]});
    const opening=f.api.toggleModelDropdown(f.session);
    if (mode==='retry spent') {
      f.api.invalidateModelCache();f.respond('stale');await new Promise(setImmediate);
    }
    if (mode!=='cached') f.respond('initial');
    await new Promise(setImmediate);
    assert.equal(f.api.getCache().providers[0].models[0].id,'initial');
    assert.equal(f.opened(),0);
    f.api.invalidateModelCache();
    if (mode==='dismissed') f.api.hideModelDropdown();
    if (mode==='replaced') f.session.modelEl={...f.session.modelEl};
    release();await new Promise(setImmediate);
    const reopen=mode==='fresh'||mode==='cached';
    assert.equal(f.requests.length,Number(reopen),mode);
    if (reopen) f.respond('latest');
    await opening;
    assert.equal(f.opened(),Number(reopen),mode);
    assert.equal(f.api.getCache()?.providers[0].models[0].id,reopen?'latest':undefined);
    assert.equal(f.errors(),Number(mode==='retry spent'));
  }
});

test('continuous invalidation stops after one retry and reports how to reopen', async () => {
  const f=pendingPickerFixture();
  const opening=f.api.toggleModelDropdown(f.session);
  f.api.invalidateModelCache();
  f.requests.shift()({ok:false,status:503});
  await new Promise(setImmediate);
  assert.equal(f.requests.length,1);
  f.api.invalidateModelCache();
  f.respond('stale again');
  await opening;
  assert.equal(f.requests.length,0);
  assert.equal(f.opened(),0);
  assert.equal(f.errors(),1);
});
