const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = process.env.ASHUB_TEST_ROOT || path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
// The separately maintained remote site is absent from a core-only checkout.
// An existing but incomplete remote directory must still fail its checks.
const remoteOptions = { skip: fs.existsSync(path.join(root, 'remote/public')) ? false : 'remote/public is not included in this core-only checkout' };
const clientOptions = client => client === 'remote' ? remoteOptions : {};

test('response watermarks reject chunk echoes and stale events without merging epochs', () => {
  const context = {};
  vm.runInNewContext(read('web/js/conversation-presentation.js'), context);
  const marks = new Map();
  const accept = (name,seq,epoch='main') => context.AsHubConversationPresentation.consumeResponse(marks,{name:`agent:response-${name}`,timeline:{seq,epoch}});
  assert.equal(accept('chunk',2),'new');
  assert.equal(accept('segment',2),'duplicate');
  assert.equal(accept('chunk',1),'duplicate');
  assert.equal(accept('done',3),'new');
  assert.equal(accept('done',3),'duplicate');
  assert.equal(accept('segment',1,'branch'),'new');
  assert.equal(accept('chunk',undefined),'legacy');
});

function between(source, start, end) {
  const first = source.indexOf(start), last = source.indexOf(end, first + start.length);
  assert(first >= 0 && last > first, `Missing source boundary: ${start}`);
  return source.slice(first, last);
}
function rules(file = 'web/js/conversation-presentation.js', globals = {}) {
  const context = vm.createContext(globals);
  vm.runInContext(read(file), context, { filename: file });
  return context;
}
function renderer(client) {
  if (client === 'desktop') {
    const source = read('web/js/stream/renderers.js');
    const element = {};
    const context = rules(undefined, { t: key => key, fmtNum: value => String(value) });
    vm.runInContext(between(source, 'const { usageMetrics }', 'export const renderTurnSep')
      .replace(/^export /gm, '') + '\nglobalThis.renderUsageForTest = renderUsage;', context);
    return {
      element,
      render(payload, contextWindow) { Object.assign(element, context.renderUsageForTest({ state: { lastUsage: payload, contextWindow } })); },
      total() { return String(element.total); },
    };
  }
  const source = read('remote/public/app.js'), element = {
    textContent: '', dataset: {}, style: { setProperty(k,v) { this[k] = v; } },
    setAttribute(k,v) { this[k] = v; }, replaceChildren(...nodes) { this.textContent = nodes.map(n => n.textContent).join(''); },
  };
  const context = rules('remote/public/conversation-presentation.js', {
    modelInfo: {}, usage: null, $: () => element, el: (tag, textContent) => ({tag, textContent}),
  });
  // Evaluate the actual binding and render function without booting account/session effects.
  vm.runInContext(source.match(/^const \{ toolActivityKey, usageMetrics \}[^\n]+/m)[0] + '\n'
    + between(source, 'let usagePanel = null;', source.includes('async function renderImage') ? 'async function renderImage' : 'function renderImage'), context);
  return {
    element,
    render(payload, contextWindow) { context.modelInfo.contextWindow = contextWindow; context.renderUsage(payload); },
  };
}

test('desktop uses frozen presentation rules and imports them before its actual consumers', () => {
  assert(Object.isFrozen(rules().AsHubConversationPresentation));
  for (const file of ['web/js/stream/activity.js', 'web/js/stream/renderers.js']) {
    assert.match(read(file), /import ["']\.\.\/conversation-presentation\.js["'];/);
  }
});

test('remote shares the desktop rules and loads them before its actual consumer', remoteOptions, () => {
  assert.equal(read('web/js/conversation-presentation.js'), read('remote/public/conversation-presentation.js'));
  const html = read('remote/public/index.html');
  const scripts = [...html.matchAll(/<script\b([^>]*)><\/script>/g)].map(match => match[1]);
  const shared = scripts.findIndex(attrs => attrs.includes('src="./conversation-presentation.js"'));
  const app = scripts.findIndex(attrs => attrs.includes('src="./app.js"'));
  assert(shared >= 0 && shared < app, 'remote helper must precede its app consumer');
  assert.match(scripts[shared], /\bdefer\b/); assert.match(scripts[app], /\bdefer\b/);
  new vm.Script(read('remote/public/app.js'));
});

for (const client of ['desktop', 'remote']) {
  test(`${client} actual activity call sites retain exact tool labels and unknown-tool fallback`, clientOptions(client), () => {
    let labelFor;
    if (client === 'desktop') {
      const source = read('web/js/stream/activity.js');
      const context = rules(undefined, { document: { addEventListener() {} } });
      vm.runInContext(source.slice(source.indexOf('const { toolActivityKey,')).replace(/^export /gm, '')
        + '\nglobalThis.toolLabelForTest = toolLabel;', context);
      labelFor = tool => context.toolLabelForTest({ dataset: tool });
    } else {
      const source = read('remote/public/app.js'), context = rules('remote/public/conversation-presentation.js');
      vm.runInContext(source.match(/^const \{ toolActivityKey, usageMetrics \}[^\n]+/m)[0] + '\n'
        + between(source, 'function toolProgress(tool)', 'function refreshProgress'), context);
      labelFor = tool => context.toolProgress(tool);
    }
    const groups = [
      [['read', 'read_file', 'read_files', 'locate_read', 'ls', 'list_files'], 'activity.reading', '正在查阅资料'],
      [['grep', 'glob', 'search', 'web_search', 'web_fetch'], 'activity.searching', '正在查找资料'],
      [['write', 'edit', 'write_file', 'edit_file', 'apply_patch'], 'activity.writing', '正在更新文件'],
      [['bash', 'workflow_python', 'workflow_debug'], 'activity.executing', '正在处理任务'],
      [['desktop_click'], 'activity.desktop', '正在处理任务'],
      [['browser_open'], 'activity.browser', '正在处理任务'],
      [['spawn_agent', 'project_work_plan'], 'activity.delegating', '正在处理任务'],
      [['read_and_delete', '<script>', ''], 'activity.working', '正在处理任务'],
    ];
    for (const [names, key, label] of groups) for (const name of names) {
      assert.equal(labelFor({ toolName: name }), client === 'desktop' ? key : label);
    }
    for (const [kind, key, label] of [['read', 'activity.reading', '正在查阅资料'],
      ['search', 'activity.searching', '正在查找资料'], ['edit', 'activity.writing', '正在更新文件'],
      ['write', 'activity.writing', '正在更新文件']]) {
      assert.equal(labelFor(client === 'desktop' ? { kind, toolName: 'custom' } : { kind, name: 'custom' }), client === 'desktop' ? key : label);
    }
  });

  test(`${client} actual usage renderer honors provider totals, explicit zero and missing-total fallback`, clientOptions(client), () => {
    const f = renderer(client);
    for (const [total, expected, mobile] of [[3000, '3000', '3.0k'], [0, '0', '0.0k'], [undefined, '1500', '1.5k']]) {
      f.render({ prompt_tokens: 1000, completion_tokens: 500, total_tokens: total }, 10000);
      if (client === 'desktop') {
        assert.equal(f.total(), expected); assert.equal(f.element.contextPercent,10);
      } else {
        assert.match(f.element.textContent, new RegExp('^' + mobile.replace('.', '\\.') + ' tokens'));
        assert.match(f.element.textContent, /上下文 10%/);
      }
    }
  });

  test(`${client} separates group totals from estimated context, including missing estimates`, clientOptions(client), () => {
    const f = renderer(client);
    const usage = { prompt_tokens: 90000, completion_tokens: 1000, prompt_cache_hit_tokens: 72000, prompt_cache_miss_tokens: 18000 };
    f.render({ ...usage, estimated_context_tokens: 15000 }, 60000);
    if (client === 'desktop') {
      assert.equal(f.total(), '91000');
      assert.equal(f.element.cachePercent,80); assert.equal(f.element.contextPercent,25);
      assert.equal(f.element.ctxText,'≈15.0k / 60k');
    } else assert.equal(f.element.textContent, '91.0k tokens · 缓存 80% · 上下文 ≈25%');
    for (const missing of [null, -1, '15000']) {
      f.render({ ...usage, estimated_context_tokens: missing }, 60000);
      if (client === 'desktop') assert.equal(f.element.ctxText,'');
      else assert.equal(f.element.textContent, '91.0k tokens · 缓存 80%');
    }
  });

  test(`${client} distinguishes unreported cache, measured zero hits and absent counters`, clientOptions(client), () => {
    const f = renderer(client);
    f.render({ prompt_tokens: 100, cache_reported: false }, 1000);
    if (client === 'desktop') assert.equal(f.element.cacheReported,false);
    else assert.match(f.element.textContent, /缓存未提供/);
    f.render({ prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 }, 0);
    if (client === 'desktop') { assert(f.element.hasCache); assert.equal(f.element.cachePercent,0); }
    else assert.match(f.element.textContent, /缓存 0%/);
    f.render({}, 0);
    if (client === 'desktop') assert.equal(f.element.hasCache,false);
    else assert.doesNotMatch(f.element.textContent, /缓存/);
  });

  test(`${client} cache near misses never display a perfect hit rate on its actual renderer`, clientOptions(client), () => {
    const f = renderer(client);
    f.render({ prompt_cache_hit_tokens: 9985, prompt_cache_miss_tokens: 15 }, 0);
    if (client === 'desktop') {
      assert.equal(f.element.cachePercent,99.8);
    } else assert.match(f.element.textContent, /缓存 99\.8%/);
  });

  test(`${client} rejects invalid counters rather than producing NaN, Infinity, negative or concatenated metrics`, clientOptions(client), () => {
    const f = renderer(client);
    for (const value of [NaN, Infinity, -1, '999', null, undefined]) {
      f.render({ prompt_tokens: value, completion_tokens: value, total_tokens: value,
        prompt_cache_hit_tokens: value, prompt_cache_miss_tokens: value }, value);
      if (client === 'desktop') {
        assert.equal(f.total(),'0'); assert.equal(f.element.contextPercent,null); assert.equal(f.element.hasCache,false); assert.doesNotMatch(f.element.ctxText,/NaN|Infinity|999/);
      } else assert.equal(f.element.textContent, '0.0k tokens');
    }
  });

  test(`${client} rounds exact context half-points consistently`, clientOptions(client), () => {
    const f = renderer(client);
    for (const [prompt_tokens, pct] of [[14499,14],[14500,15],[14501,15]]) {
      f.render({prompt_tokens},100000);
      if (client === 'desktop') assert.equal(f.element.contextPercent,pct);
      else assert(f.element.textContent.endsWith(`上下文 ${pct}%`));
    }
  });

  test(`${client} retains reported utilization above the advertised context window`, clientOptions(client), () => {
    const f = renderer(client); f.render({ prompt_tokens: 1250 }, 1000);
    if (client === 'desktop') assert.equal(f.element.contextPercent,125);
    else assert.match(f.element.textContent, /上下文 125%/);
  });
}

test('shared desktop metrics preserve immutable event payloads', () => {
  const p = Object.freeze({ prompt_tokens: 80, completion_tokens: 20,
    prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 90 });
  const metrics = rules().AsHubConversationPresentation.usageMetrics(p, 200);
  assert.deepEqual(JSON.parse(JSON.stringify(metrics)), { input: 80, output: 20, total: 100, contextTokens: 80, contextEstimated: false,
    cacheHit: 10, cacheMiss: 90, cacheRatio: 0.1, cacheReported: true, hasCache: true,
    cachePercent: 10, contextPercent: 40 });
});

test('remote offline shell caches the shared dependency with the app', remoteOptions, async () => {
  const listeners = new Map(); let files, cache;
  vm.runInNewContext(read('remote/public/sw.js'), {
    self: { addEventListener: (name, handler) => listeners.set(name, handler) },
    caches: { open: async name => { cache = name; return { addAll: async paths => { files = paths; } }; } },
  });
  let install; listeners.get('install')({ waitUntil(promise) { install = promise; } }); await install;
  assert(files.includes('./conversation-presentation.js')); assert(files.includes('./app.js'));
  assert.notEqual(cache, 'ashub-mobile-shell-v34', 'old shell cache must be invalidated for the new dependency');
});

test('tool labels describe real operations with safe unknown-tool fallback', () => {
  const {toolDisplayName,toolActivityKey}=rules().AsHubConversationPresentation;
  assert.equal(toolDisplayName({name:'conversation_wait'},'zh'),'等待协作结果');
  assert.equal(toolActivityKey({name:'conversation_wait',kind:'execute'}),'activity.collaboration.wait');
  assert.equal(toolDisplayName({name:'conversation_send'},'en'),'Send collaboration message');
  for(const name of ['plugin_custom','constructor','toString']) assert.equal(toolDisplayName({name}),name);
  assert.equal(toolDisplayName({name:'custom',title:'Inspect worksheet'}),'Inspect worksheet');
});

test('tool categories prefer the named operation over generic branch replay kinds', () => {
  const { toolCategory } = rules().AsHubConversationPresentation;
  const examples = {
    desktop: ['desktop_observe', 'desktop_click'], browser: ['browser_open', 'browser_act'],
    edit: ['edit_file', 'write_file', 'apply_patch'], exec: ['bash', 'workflow_python', 'workflow_debug'],
    read: ['read_file', 'read_files', 'ls'], search: ['grep', 'glob', 'web_search', 'web_fetch'],
    collab: ['spawn_agent', 'subagent_custom', 'conversation_wait', 'conversation_send_batch', 'project_work_review'],
    mcp: ['mcp__server__read_file', 'plugin_custom'],
  };
  for (const [category, names] of Object.entries(examples)) for (const name of names) {
    assert.equal(toolCategory({ name, kind: 'execute' }), category, name);
    assert.equal(toolCategory({ toolName: name }), category, name);
  }
  for (const kind of Object.keys(examples)) assert.equal(toolCategory({ kind }), kind);
  assert.equal(toolCategory({ kind: 'write' }), 'edit');
  assert.equal(toolCategory({ kind: 'execute' }), 'exec');
  for (const name of ['constructor', '__proto__', 'read_and_delete', '']) assert.equal(toolCategory({ name }), 'mcp');
});

test('operation verbs and explicit failure verbs stay compact in both languages', () => {
  const { toolDisplayName } = rules().AsHubConversationPresentation;
  for (const [name, zh, en] of [
    ['desktop_observe', '本机应用', 'Desktop app'], ['browser_act', '浏览网页', 'Browse the web'],
    ['read_files', '读取文件', 'Read files'], ['locate_read', '定位并读取', 'Locate and read'],
    ['project_work_dispatch', '编排工作流', 'Orchestrate workflow'],
    ['workflow_debug', '调试工作流', 'Debug workflow'], ['workflow_python', '运行 Python', 'Run Python'],
    ['spawn_agent', '启动子代理', 'Start subagent'], ['bash', '运行命令', 'Run command'],
  ]) {
    const tool = Object.freeze({ name, title: 'x'.repeat(10000), kind: 'execute', failed: false });
    assert.equal(toolDisplayName(tool, 'zh'), zh);
    assert.equal(toolDisplayName(tool, 'en'), en);
    assert.match(toolDisplayName({ name, failed: true }, 'zh'), /失败$/);
    assert.match(toolDisplayName({ name, failed: true }, 'en'), /failed$/);
  }
  assert.equal(toolDisplayName({ toolName: 'bash', failed: true }, 'zh'), '命令失败');
  assert.equal(toolDisplayName({ kind: 'execute', failed: true }, 'en'), 'Command failed');
  assert.equal(toolDisplayName({ name: 'custom', kind: 'execute', title: 'Inspect worksheet' }), 'Inspect worksheet');
});

test('step durations round compactly and never show invalid timestamps or 60 seconds', () => {
  const { formatStepDuration } = rules().AsHubConversationPresentation;
  for (const [ms, text] of [[0, '<1ms'], [1, '1ms'], [49, '49ms'], [50, '50ms'], [400, '400ms'], [999, '999ms'],
    [1000, '1s'], [1234, '1.2s'], [8000, '8s'], [12424, '12.4s'],
    [59900, '59.9s'], [59999, '1m 0s'], [60000, '1m 0s'], [64000, '1m 4s'], [119900, '2m 0s']]) {
    assert.equal(formatStepDuration(ms), text);
  }
  for (const ms of [-1, NaN, Infinity, null, undefined, '400']) assert.equal(formatStepDuration(ms), '');
});

test('settled summaries order successful calls and reserve file updates for distinct diff paths', () => {
  const { summarizeActivityHeader: summary } = rules().AsHubConversationPresentation;
  const stats = Object.freeze({ exec: 2, edit: 3, files: 2, read: 2, total: 7, returned: 7, finished: 'done' });
  assert.equal(summary(stats, 'zh'), '已查阅 2 份文件、更新 2 份文件、运行 2 条命令');
  assert.equal(summary(stats, 'en'), 'Read 2 files, updated 2 files, and ran 2 commands');
  assert.equal(summary({ read: 1, files: 1, exec: 1, total: 3 }, 'en'), 'Read 1 file, updated 1 file, and ran 1 command');
  assert.equal(summary({ edit: 2, files: 0, total: 2 }, 'zh'), '已调用编辑工具 2 次');
  assert.equal(summary({ edit: 1, total: 1 }, 'en'), 'Made 1 editing tool call');
  assert.equal(summary({ search: 2, read: 1, total: 3 }, 'zh'), '已查阅 3 份资料');
  assert.equal(summary({ search: 1, total: 1 }, 'en'), 'Searched 1 source');
  assert.equal(summary({ browser: 2, mcp: 1, total: 3 }, 'zh'), '已操作网页 2 次、调用工具 1 次');
  assert.equal(summary({ desktop: 1, total: 1 }, 'zh'), '已操作本机应用');
  const mixed = { desktop: 1, app: ' Clash Verge ', exec: 5, total: 7, returned: 7, failures: 1, duration: 98000 };
  assert.equal(summary(mixed, 'zh'), '已操作 Clash Verge、运行 5 条命令');
  assert.equal(summary(mixed, 'en'), 'Used Clash Verge and ran 5 commands');
  const many = { ...mixed, collab: 1, read: 1, files: 4, edit: 1, total: 10, returned: 10 };
  assert.equal(summary(many, 'zh'), '已操作 Clash Verge、协同 1 项任务等 10 步');
  assert.equal(summary(many, 'en'), 'Used Clash Verge and coordinated 1 task (10 steps total)');
});

test('empty, failed-only and interrupted records do not invent successful work', () => {
  const { summarizeActivityHeader: summary } = rules().AsHubConversationPresentation;
  assert.equal(summary({}, 'zh'), '处理记录');
  assert.equal(summary({ thinking: true }, 'zh'), '已思考');
  assert.equal(summary({ thinking: true }, 'en'), 'Thought');
  const failed = { thinking: true, total: 3, returned: 1, app: 'Safari', files: -2, read: NaN, exec: '3' };
  assert.equal(summary(failed, 'zh'), '已返回 1 步');
  assert.equal(summary(failed, 'en'), '1 step returned');
  assert.equal(summary({ ...failed, finished: 'error' }, 'zh'), '回复中断 · 已完成 1 步');
  assert.equal(summary({ ...failed, finished: 'stopped' }, 'zh'), '已停止 · 已完成 1 步');
  assert.equal(summary({ ...failed, finished: 'stopped' }, 'en'), 'Stopped · 1 step completed');
  assert.equal(summary({ finished: 'error', total: 1, returned: 0 }, 'en'), 'Reply interrupted · 0 steps completed');
});

test('thought previews remove formatting without corrupting Unicode or mutating source', () => {
  const {thinkingPreview}=rules().AsHubConversationPresentation;
  const source='**核对口径**\n\n## Next step\n[参考资料](https://example.test) `code`';
  assert.equal(thinkingPreview(source),'核对口径 Next step 参考资料 code');
  const preview=thinkingPreview('🟡'.repeat(110));
  assert.equal(Array.from(preview).length,101);assert(preview.endsWith('…'));assert.equal(preview.toWellFormed(),preview);
});

for (const client of ['desktop', 'remote']) test(`${client} activity times use original metadata and reject reconstructed history`, clientOptions(client), () => {
  const file = client === 'desktop' ? 'web/js/conversation-presentation.js' : 'remote/public/conversation-presentation.js';
  const {activityTimestamp, renderActivityTime} = rules(file).AsHubConversationPresentation;
  const ts = Date.UTC(2026,9,30,8,12,34), date = new Date(ts), value = activityTimestamp({ts});
  assert.equal(value.iso,date.toISOString());
  assert.equal(value.label,[date.getHours(),date.getMinutes(),date.getSeconds()].map(n=>String(n).padStart(2,'0')).join(':'));
  assert.equal(activityTimestamp({ts:date.toISOString()}).iso,value.iso);
  for (const meta of [null, {}, {ts:''}, {ts:'invalid'}, {ts:Infinity}, {ts:true}, {ts,id:'hub:abc:branch:12'}]) assert.equal(activityTimestamp(meta),null);
  const day = [date.getFullYear(),date.getMonth()+1,date.getDate()].map(n=>String(n).padStart(2,'0')).join('-');
  const node={}; renderActivityTime(node,value); assert.equal(node.hidden,false); assert.equal(node.dateTime,value.iso);
  assert.equal(node.title,`${day} ${value.label}`);
  renderActivityTime(node,null); assert.equal(node.hidden,true); assert.equal(node.textContent,'');
  assert.equal(node.dateTime,''); assert.equal(node.title,'');
});

for (const client of ['desktop', 'remote']) test(`${client} common event semantics preserve terminal outcomes and child lifetimes`, clientOptions(client), () => {
  const file = client === 'desktop' ? 'web/js/conversation-presentation.js' : 'remote/public/conversation-presentation.js';
  const { diagnosticState, turnLifecycle, activityState } = rules(file).AsHubConversationPresentation;
  for (const c of require('./fixtures/conversation-events.cjs')) {
    const payload = Object.freeze({ ...c.payload });
    assert.equal(diagnosticState(payload), c.outcome, c.name);
  }
  assert.equal(diagnosticState(null), 'pending');
  for (const terminal of ['error', 'stopped']) {
    const event = terminal === 'error' ? 'agent:error' : 'agent:cancelled';
    const first = turnLifecycle(event, '');
    assert.equal(first.outcome, terminal);
    assert.equal(turnLifecycle('agent:processing-done', first.outcome).outcome, terminal);
    assert.equal(turnLifecycle('agent:processing-start', terminal).outcome, '');
    assert.equal(activityState({ finished: terminal, delegated: 1, pending: 1, waiting: true }), 'settled');
  }
  assert.equal(turnLifecycle('subagent:done', 'error'), null, 'child results cannot finish the main turn');
  assert.equal(turnLifecycle('permission:resolved', 'done'), null, 'approval resolution is not completion');
  assert.equal(activityState({ finished: 'done', delegated: 1 }), 'running');
  assert.equal(activityState({ finished: 'done', delegated: 1, waiting: true }), 'waiting');
  assert.equal(activityState({ finished: 'done', pending: 1, thinking: true, waiting: true }), 'settled');
  assert.equal(activityState({ sealed: true }), 'settled');
  assert.equal(activityState({ sealed: true, pending: 1 }), 'running');
});

for (const client of ['desktop','remote']) test(`${client} compaction notices recognize only completed compactions`,clientOptions(client),()=>{
 const {parseCompactionNotice}=rules(client==='desktop'?'web/js/conversation-presentation.js':'remote/public/conversation-presentation.js').AsHubConversationPresentation;
 for(const message of ['(compacted: ~34,168 → ~19,570 tokens)','(auto-compacted: ~34,168 → ~19,570 tokens, evicted 21)','(context overflow — compacted ~34,168 → ~19,570 tokens, retrying)']){
  assert.equal(parseCompactionNotice(message).beforeTokens,34168);assert.equal(parseCompactionNotice(message).afterTokens,19570);
 }
 for(const message of ['(nothing to compact)','(context overflow — nothing to compact; aborting retries)','error 502, retrying','a quoted (compacted: ~3 → ~2 tokens)',null,'(compacted: ~Infinity → ~0 tokens)'])assert.equal(parseCompactionNotice(message),null);
});

test('compaction presentation metadata survives persisted checkpoint replay without changing history',async()=>{
 const {env,Bridge}=require('./harness.cjs'),e=env(),sessions=new Map();
 const h=e.load('src/hub.ts','export const audit={createSession,synthesizeBranchFrames,shutdownHub};').audit;
 try{
  const s=await h.createSession(sessions,{makeBridge:o=>new Bridge(o)},e.dir);
  s.bridge.messages=[{role:'user',content:'Original principle'},{role:'assistant',content:'Earlier answer'},{role:'user',content:'Keep this turn'},{role:'assistant',content:'Latest answer'}];await s.capture.flush();
  const ids=s.store.buildBranchWithIds().entryIds;
  await s.store.appendCompaction(ids[2],34168,{version:1,sourceLeaf:s.store.getActiveLeaf(),mode:'semantic',memory:{state:{goal:[],open:[],next:[],blockers:[]},history:[{text:'Earlier answer',sourceIds:[ids[1]]}]},diagnostics:{target:20000,estimatedAfter:19570,elapsedMs:40168,inputTokens:5564,omittedRecords:0}});
  const check=()=>{const v=s.store.buildBranchWithIds(),frames=h.synthesizeBranchFrames(s,v.messages,v.entryIds);return JSON.parse(frames.find(f=>f.includes('hub:compaction-marker')).match(/^data: (.+)$/m)[1]).payload;};
  const marker=check();assert.equal(marker.evictedCount,2);assert.equal(marker.beforeTokens,34168);assert.equal(marker.afterTokens,19570);assert.equal(marker.mode,'semantic');assert.equal(marker.elapsedMs,40168);assert(marker.checkpointId);
  const Store=e.load('src/history/session-store.ts').SessionStore;s.store=new Store(path.join(e.dir,'hub-sessions',s.id+'.jsonl'));
  assert.deepEqual(JSON.parse(JSON.stringify(check())),JSON.parse(JSON.stringify(marker)));
 }finally{await h.shutdownHub(undefined,sessions);}
});
