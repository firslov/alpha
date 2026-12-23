const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { env } = require('./harness.cjs');
const { load } = env();
const example = '进行全面完整的debug，一旦发现问题并确认，则进行修正；修正后进行迭代检查，直到连续两轮不再发现问题为止；迭代修复过程充分利用对话、subagent并行。';
test('named receipt reminders wait for evidence and consume only a visible, sent hint', () => {
  const { ToolReceipts } = load('src/tool-receipts.ts');
  const turn = new ToolReceipts('只调用一次 read_files');
  const visible = new Set(['read_files']);
  assert.equal(turn.hint(visible), '');
  assert.match(turn.missing(), /read_files/);
  turn.record('read_file', undefined, false);
  const hint = turn.hint(visible);
  assert.match(hint, /read_files.*授权.*失败不重试/);
  assert.equal(turn.hint(new Set()), '');
  turn.sent();
  assert.equal(turn.hint(visible), hint);
  turn.sent();
  turn.record('ls', {}, false);
  assert.equal(turn.hint(visible), '');
  assert.match(turn.missing(), /read_files/);
  turn.record('read_files', undefined, true);
  assert.equal(turn.missing(), '');
});

test('a named todo completion needs a matching single update, without echoing its title', () => {
  const { ToolReceipts } = load('src/tool-receipts.ts');
  const visible = new Set(['todolist', 'read_files']);
  const query = '再用一次 todolist 将唯一任务“读取”标记 done';
  const turn = new ToolReceipts(query);
  const done = { title: '读取', status: 'done' };
  for (const args of [{}, {todos:[{...done,status:'in_progress'}]}, {todos:[{...done,title:'其他'}]}, {todos:[done,done]}]) {
    turn.record('todolist', args, false);
    assert.match(turn.hint(visible), /todolist/);
    assert.doesNotMatch(turn.hint(visible) + turn.missing(), /读取/);
  }
  turn.record('todolist', {todos:[done]}, false);
  assert.equal(turn.hint(visible) + turn.missing(), '');
  for (const [expected, title] of [['读取', ' 读取\t'], [' 读取 ', '读取']]) {
    const padded = new ToolReceipts(query.replace('读取', expected));
    assert.match(padded.missing(), /todolist/);
    padded.record('todolist', {todos:[{...done, title}]}, false);
    assert.equal(padded.hint(visible) + padded.missing(), '');
  }
  assert.equal(new ToolReceipts(query.replace('读取', '  ')).missing(), '');
  const failed = new ToolReceipts(`只调用一次 read_files，${query}`);
  failed.record('todolist', undefined, true);
  assert.match(failed.hint(visible), /read_files/);
  assert.doesNotMatch(failed.hint(visible) + failed.missing(), /todolist/);
  failed.record('read_files', {}, false);
  assert.equal(failed.missing(), '');
});

test('check remaining independent obligations without nudging a failed tool', () => {
  const { ToolReceipts } = load('src/tool-receipts.ts');
  const pair = new ToolReceipts('用 read_file 读取 a.ts，再用 read_file 读取 b.ts');
  pair.record('read_file',{path:'a.ts'},true);
  assert.match(pair.missing(),/read_file/);
  assert.equal(pair.hint(new Set(['read_file'])), '');
  const flow = new ToolReceipts('只调用一次 read_files 同时读取 x 和 y。再用一次 todolist 将唯一任务“核对”标记 done。只输出 JSON 数组。');
  flow.record('read_files',{},false);
  assert.match(flow.hint(new Set(['todolist'])),/todolist/);
  assert.equal(new ToolReceipts('用 read_file 读取 README.md 前先征得我的同意').missing(),'');
});

test('mentions, questions, quotations, conditions and code are not receipt requests', () => {
  const { ToolReceipts } = load('src/tool-receipts.ts');
  for (const query of ['不要调用 read_files', '为什么不调用 read_files？', '只调用一次 read_files 可以吗',
    '“只调用一次 read_files”', '如果只调用一次 read_files', '调用 read_files，假设成功',
    '调用 read_files()','```\n只调用一次 read_files\n```', '调用 read_files_backup',
    '请分析 todolist', '调用 read_files' + ' '.repeat(250) + '一次']) {
    const turn = new ToolReceipts(query);
    turn.record('ls', {}, false);
    assert.equal(turn.hint(new Set(['read_files','todolist'])) + turn.missing(), '', query);
  }
});

test('focused questions converge by evidence and rounds, not number of files', () => {
  const { ReadProgress } = load('src/read-progress.ts');
  const question = '请分析本项目的“桌面控制”插件的实现，判断是否有功能设计缺陷，是否可以很好的适应windows';
  const p = new ReadProgress(question);
  assert.match(p.opening, /Locate the entry point/);
  assert.doesNotMatch(p.opening, /read_files?/, 'the focused hint must not re-weight file readers');
  const updates=[];
  for(let round=0;round<13;round++) {
    assert.equal(p.finish,false);
    for(let i=0;i<3;i++) p.record('read_file',{path:`${round}-${i}`},'x'.repeat(3000),false);
    if(round===7) assert.match(p.hint,/preliminary/);
    updates.push(p.sent());
  }
  assert.equal(p.finish,true);
  assert.equal(updates.filter(Boolean).length,3);
  for(const query of ['请分析原因并修复', '请分析所有模块是否兼容', '执行完整审查', 'Why is this broken? Fix it.']) {
    const work = new ReadProgress(query);
    for(let i=0;i<100;i++) { work.record('read_file',{path:String(i)},'x'.repeat(5000),false); work.sent(); }
    assert.equal(work.finish,false);
  }
  const sparse = new ReadProgress(question);
  for(let i=0;i<30;i++) { sparse.record('ls',{path:String(i)},'files',false); sparse.sent(); }
  assert.equal(sparse.finish,false);
});

test('batch evidence uses actual content, ordered ranges and explicit defaults, not paths alone', () => {
  const { ReadProgress } = load('src/read-progress.ts');
  const p = new ReadProgress();
  const files = [{path:'a'},{path:'b'}];
  const record = (ranges, text) => p.record('read_files',{files:ranges},text,false);
  record(files,'one'); p.sent();
  record([{limit:60,path:'a',offset:1},{path:'b'}],'one');
  assert.match(p.hint,/Reuse the evidence/); p.sent();
  record(files,'two'); assert.equal(p.hint,''); p.sent();
  record([...files].reverse(),'two'); assert.equal(p.hint,'');
  p.record('edit_file',{},'ok',false);
  record(files,'two'); assert.equal(p.hint,'');
});

test('paths-only searches and overlapping excerpts get advice, not an access restriction', () => {
  const { ReadProgress } = load('src/read-progress.ts');
  const p = new ReadProgress('跨会话任务：请复审');
  p.record('grep',{pattern:'entry'},'a\nb\n',false);
  assert.match(p.hint,/output_mode:"content"/);
  p.sent(); assert.equal(p.hint,'');
  p.record('grep',{pattern:'entry',output_mode:'content'},'a:1:entry\nb:2:entry',false);
  assert.equal(p.hint,''); p.sent();
  const lines = (from,count,s='code') => Array.from({length:count},(_,i)=>`${from+i}\t${s}`).join('\n');
  const batch = (limit, text) => p.record('read_files',{files:[{path:'a',limit},{path:'b',limit}]},
    JSON.stringify(['a','b'].map(path=>({path,ok:true,text}))),false);
  batch(120,lines(1,65)+'\n[Excerpt truncated; continue at offset=66 if needed.]');
  assert.equal(p.hint,''); p.sent();
  batch(60,lines(1,60)); assert.match(p.hint,/match earlier reads/); p.sent();
  p.record('read_file',{path:'a',offset:10,limit:40},lines(10,40),false);
  assert.match(p.hint,/match earlier reads/); p.sent();
  p.record('read_file',{path:'a',offset:66,limit:40},lines(66,40),false);
  assert.equal(p.hint,'','undelivered lines are new'); p.sent();
  batch(40,lines(1,40,'changed')); assert.equal(p.hint,''); p.sent();
  p.record('edit_file',{},'ok',false);
  batch(39,lines(1,39,'changed')); assert.equal(p.hint,''); p.sent();
  for(let i=38;i>=10;i--) { batch(i,lines(1,i,'changed')); p.sent(); }
  assert.equal(p.finish,false,'overlap alone cannot remove tools or prevent delivery');
});

test('batch truncation identifies the first missing line and preserves Unicode', async () => {
  const { readFiles } = load('src/read-files.ts');
  const first='55\t'+'a'.repeat(4200);
  const tool=readFiles(async ({path})=>({content:path==='a' ? first+'\n56\t'+'b'.repeat(800) : '1\t'+'x'.repeat(4797)+'🟢more'}));
  const result=await tool.execute({files:[{path:'a',offset:55},{path:'b'}]},undefined,{signal:new AbortController().signal});
  const [a,b]=JSON.parse(result.content);
  assert(a.text.startsWith(first+'\n[')); assert.match(a.text,/offset=56/);
  assert.match(b.text,/truncated within a line/); assert.doesNotMatch(b.text,/[\uD800-\uDFFF]/u);
});

test('batch reads validate before dispatch, preserve order, cap excerpts and propagate cancellation', async () => {
  const { readFiles } = load('src/read-files.ts');
  const control = new AbortController();
  const seen=[];
  const tool=readFiles(async ({path},signal)=>{
    assert.equal(signal,control.signal);
    seen.push(path);
    if(path==='a') await new Promise(resolve=>setImmediate(resolve));
    return {content:path.repeat(6000),isError:path==='b'};
  });
  const run=files=>tool.execute({files},undefined,{signal:control.signal});
  assert((await run([{path:'a'},{path:'b',limit:121}])).isError);
  assert((await run([{path:'a',offest:2},{path:'b'}])).isError);
  assert((await tool.execute({files:[{path:'a'},{path:'b'}],limit:2},undefined,{signal:control.signal})).isError);
  assert.equal(seen.length,0);
  const pending=run([{path:'a'},{path:'b'}]);
  assert.deepEqual(seen,['a','b']);
  const result=await pending;
  assert(result.isError);
  const values=JSON.parse(result.content);
  assert.deepEqual(values.map(v=>[v.path,v.ok]),[['a',true],['b',false]]);
  assert.match(values[0].text,/truncated/);
  control.abort();
  await assert.rejects(run([{path:'a'},{path:'b'}]),{name:'AbortError'});
  assert.equal(seen.length,2);
});

const project = ['project_work_plan', 'project_work_dispatch', 'project_work_review'];
const all = ['todolist', 'workflow_debug', 'workflow_python', ...project];
function route(text, tools = all) {
  const { classifyTask, selectTaskRoute } = load('src/task-routing.ts');
  return selectTaskRoute(classifyTask(text), new Set(tools));
}

test('only explicit iterative execution gets an iteration route; project and local workflows are not interchangeable', () => {
  for (const text of [example, '请安排项目组成员对界面连续优化五轮，每轮独立验收。', 'Have the project team run three rounds of tests and fixes.']) {
    assert.equal(route(text).kind, 'iteration', text);
    assert.equal(route(text).workflow, 'project_work_plan', text);
    assert.equal(route(text).progress, true);
  }
  for (const text of ['请进行三轮 debug 并修复确认的问题，不提交。', 'Run tests and fix bugs until all checks pass.']) {
    assert.equal(route(text).workflow, 'workflow_debug', text);
  }
  assert.equal(route('请用 Python 重复复算这些指标并核对字段，最多三轮。').workflow, 'workflow_python');
  assert.equal(route('反复计算总金额').workflow, 'workflow_python');
  assert.equal(route(example, ['todolist', 'workflow_debug']).workflow, 'workflow_debug');
  assert.equal(route('请全面检查并修复，直到没有问题').kind, 'iteration');
  assert.equal(route('连续两轮 debug，不需要项目成员。').workflow, 'workflow_debug');
  assert.equal(route(example, ['workflow_python']).workflow, undefined);
  assert.equal(route(example, ['project_work_dispatch']).workflow, undefined);
  assert.equal(route(example, []).progress, false);
});

test('routing names only the matching visible tools across all tool subsets', () => {
  const { buildTaskRoutingHint } = load('src/prompts/ashub.ts');
  for (let mask = 0; mask < 2 ** all.length; mask++) {
    const tools = all.filter((_, index) => mask & (1 << index));
    for (const text of [example, '请重复复算这些指标，最多三轮。']) {
      const hint = buildTaskRoutingHint(route(text, tools));
      for (const name of all) if (!tools.includes(name)) assert.ok(!hint.includes(name), name);
      assert.ok(!hint.includes(text));
    }
  }
  assert.match(buildTaskRoutingHint(route(example)), /todolist.*有界.*project_work_plan.*iteration.*project_work_dispatch.*project_work_review/);
});

test('complex one-off work needs visible progress, not an invented loop', () => {
  for (const text of ['先定位问题，再实施修复，最后运行回归测试。', '请全面重构这个项目并补充测试。',
    '请分三步迁移数据并核对结果。', 'Investigate the problem, implement the fix, then test it.']) {
    const result = route(text);
    assert.equal(result.kind, 'complex', text);
    assert.equal(result.workflow, undefined, text);
    assert.equal(result.progress, true, text);
  }
});

test('questions, plans as answers, quoted instructions, negatives and small edits get no routing hint', () => {
  for (const text of ['', '修复一个错字', '给我一份三步旅行清单', '写一个迭代器', '把循环次数改成 3 次',
    '为什么以前多轮 debug 没有使用工作流？', '能否分析一下该如何迭代修复这些问题',
    '讨论一下连续两轮不再发现问题的验收方案', '请给出三轮迭代修复方案', '不要迭代，只修复一次',
    '暂停全面 debug，停止后续三轮检查', '先不要执行，先分析三轮调试策略', '不要使用工作流，直接执行三轮 debug',
    '请翻译：“进行三轮 debug 并修复问题”', '示例：\n```\n进行三轮 debug 并修复\n```',
    '请分析多轮 debug 的可行性', '看看这句话：“进行三轮 debug 并修复问题”', '请检查这个函数的迭代次数',
    '改一下第三轮检查时标题的颜色', '不要进行三轮优化', '不需要多轮测试', '无需进行三轮检查',
    '请详细设计一个三轮 debug 工作流', '请写一份三轮调试计划，供我参考',
    '[Cross-conversation message / 来自其他对话的消息]\n' + example, '[Task supplement / 任务补充]\n' + example,
    '[插件任务 / Plugin task: fixture]\n' + example, 'Explain how to debug in three rounds.',
    'Do not run three rounds of tests.', 'Give me a plan to test and fix until clean.', 'Fix typo in the word workflow.',
    example + 'x'.repeat(9000) + '不要执行']) {
    const result = route(text);
    assert.equal(result.kind, 'direct', text.slice(0, 80));
    assert.equal(load('src/prompts/ashub.ts').buildTaskRoutingHint(result), '');
  }
});

test('single or independent hand-offs are not a substitute for dependencies, reviews or iterations', () => {
  const { buildTaskRoutingHint } = load('src/prompts/ashub.ts');
  const tools = [...all, 'conversation_send', 'conversation_send_batch'];
  const hint = (text, visible = tools) => buildTaskRoutingHint(route(text, visible));
  const single = '请让项目成员甲独立核对这个字段一次。';
  const batch = '请分派给两名成员分别并行检查两个独立文件。';
  assert.match(hint(single), /conversation_send(?!_batch)/);
  assert.doesNotMatch(hint(single), /todolist|project_work|conversation_send_batch/);
  assert.match(hint(batch), /conversation_send_batch/);
  for (const text of ['安排两名成员分别检查文件，无依赖', '安排成员甲和成员乙并行检查文件']) {
    assert.equal(route(text, tools).send, 'conversation_send_batch', text);
  }
  assert.doesNotMatch(hint(batch), /project_work/);
  assert.doesNotMatch(hint(batch, all), /conversation_send|project_work/);
  assert.equal(hint('请不要让其他成员并行检查这些文件'), '');
  for (const text of ['请列出当前项目成员', '请检查这位成员的权限', '请告诉我项目组当前做了什么', '请不要让成员检查文件', '请勿派发给项目成员']) {
    assert.equal(hint(text), '', text);
  }
  assert.match(hint('交给一个成员做一次独立交接。'), /conversation_send(?!_batch)/);
  assert.match(hint('请派两个成员独立检查模块'), /conversation_send_batch/);
  for (const formal of [example, '安排成员甲先实施，成员乙依赖其结果进行验收。', '请项目成员做限定文字评审。',
    '请调度项目成员逐步开发并分阶段测试', '请让一位成员完成这次修复，并让另一位核实']) {
    assert.match(hint(formal), /project_work_plan/);
    assert.doesNotMatch(hint(formal), /conversation_send/);
    assert.doesNotMatch(hint(formal, ['conversation_send', 'conversation_send_batch']), /conversation_send/);
  }
});

test('explicit headcounts route like members, not a headcount in the task subject or an opt-out', () => {
  const tools = [...all, 'conversation_send', 'conversation_send_batch'];
  const text = '安排四人并行全面调试、修复后独立验收';
  const expected = route(text.replace('四人','四名成员'), tools);
  assert.equal(expected.workflow, 'project_work_plan');
  for (const task of [text, text.replace('四人',' 4 人')]) {
    assert.deepEqual(route(task, tools), expected);
    assert.equal(route(task, tools.slice(-2)).send, undefined);
  }
  assert.equal(route('让两人分别检查文件，无依赖', tools).send, 'conversation_send_batch');
  assert.equal(route('全面调试四人游戏、修复后独立验收', tools).workflow, undefined);
  for (const refusal of ['不要','拒绝','请勿','不','停止']) {
    assert.equal(load('src/task-routing.ts').taskTurn(refusal + text), undefined, refusal);
  }
});

test('headcount UI labels are not recipients; named task dependencies require a plan', () => {
  const tools = [...all, 'conversation_send', 'conversation_send_batch'];
  for (const label of ['让两人协作模式的按钮居中', '让两人分工页面的标题居中']) {
    assert.equal(load('src/task-routing.ts').taskTurn(label), undefined, label);
  }
  const dependent = '让两人分工，甲生成数据，乙根据甲的结果测试';
  assert.equal(route(dependent, tools).workflow, 'project_work_plan');
  assert.equal(route(dependent, tools.slice(-2)).send, undefined);
  assert.equal(route('让两人分工，甲检查数据，乙检查图例', tools).send, 'conversation_send_batch');
});

test('an ordinal, list label or immediate refusal does not imply iterations or delegation', () => {
  const tools = [...all, 'conversation_send', 'conversation_send_batch'];
  for (const text of ['请检查第十二轮回归测试日志', '请检查第 123 轮测试日志', '请勿让项目成员分别核对文档',
    '请停止执行三轮调试，如果正常就停止。', '请立即停止三轮调试', '无须进行三轮调试。',
    '请让项目成员名单按名称排序', 'Sort the team member list by name.']) {
    assert.equal(load('src/task-routing.ts').taskTurn(text), undefined, text);
  }
  for (const text of ['请调试十二轮', '请进行12轮调试，若测试通过则停止执行', 'Run three rounds of debug; stop if clean.']) {
    assert.equal(route(text, tools).workflow, 'workflow_debug', text);
  }
  for (const text of ['让一名成员分别检查多个文件', 'Ask one member to verify multiple files separately.']) {
    assert.equal(route(text, tools).send, 'conversation_send', text);
    assert.equal(route(text, ['conversation_send_batch']).send, undefined, text);
  }
  assert.equal(route('Ask two members to independently check the files.', tools).send, 'conversation_send_batch');
  const dependent = '安排成员甲完成迁移后，由成员乙检查迁移结果。';
  assert.equal(route(dependent, tools).workflow, 'project_work_plan');
  assert.equal(route(dependent, tools.slice(-2)).send, undefined);
});

test('measurement, failed work, list queries and user rejection do not fabricate progress or prompt retries', () => {
  const { taskTurn } = load('src/task-routing.ts');
  const turn = taskTurn(example,'previous');
  const choice = route(example);
  for (let i=0; i<3; i++) turn.record('read_file',{},false,[]);
  const speculative = turn.prepare(choice,'previous',true,false);
  assert.match(speculative,/偏离提醒.*project_work_plan/);
  assert.equal(turn.prepare(choice,'previous',true,false),speculative);
  assert.equal(turn.prepare(route(example,[]),'previous',true,false),'');
  turn.sent();
  assert.equal(turn.prepare(choice,'previous',true,false),speculative,'hidden tools did not consume the reminder');
  turn.sent();
  assert.equal(turn.prepare(choice,'previous',true,false),'');
  const staleList = [{status:'in_progress',title:'OLD_GOAL'}];
  const refused = taskTurn(example,'previous');
  refused.record('todolist',{},false,staleList);
  refused.record('todolist',{todos:staleList},true,staleList);
  refused.record('project_work_plan',{work:'OLD_PLAN'},true,[]);
  refused.record('conversation_send',{},true,[]);
  const state = refused.prepare(choice,'new',true,false);
  assert.match(state,/压缩后核对.*不重试/);
  assert.doesNotMatch(state,/OLD_|偏离提醒|project_work_status/);
  refused.sent();
  assert.equal(refused.prepare(choice,'new',true,false),'');
  assert.match(refused.prepare(choice,'newer',true,false),/压缩后核对/);
});

// Exercise real assembly with the installed kernel and a synthetic stream.
// No project extension, live credentials, dispatches or model are needed.
test('only the active user request gets a hint, with the exact visible tools and a stable system prefix', {timeout: 20000}, async t => {
  const home = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'alpha-routing-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  process.env.AGENT_SH_HOME = home;
  process.env.HISTFILE = path.join(home, 'history');
  if (process.platform !== 'win32') {
    process.env.SHELL = path.join(home, 'clean-bash');
    fs.writeFileSync(process.env.SHELL, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', {mode: 0o755});
  }
  fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ defaultProvider: 'fixture', startupBanner: false,
    autoCompact: false, disabledBuiltins: ['codex-provider', 'rolling-history'], providers: {fixture: {apiKey: 'fixture', baseURL: 'http://127.0.0.1:1/v1', defaultModel: 'fixture-model', models: ['fixture-model'],contextWindow:60000}} }));
  const requests = [];
  let answer = () => ({content:'ok'});
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:1/v1/chat/completions');
    requests.push(JSON.parse(init.body));
    const delta = await answer(requests.at(-1));
    if (delta === 'overflow') return Response.json({error:{code:'context_length_exceeded',message:'context length exceeded'}}, {status:400});
    const chunk = (delta, finish_reason) => 'data: ' + JSON.stringify({id:'fixture', model:'fixture-model', object:'chat.completion.chunk', choices:[{index:0,delta,finish_reason}]}) + '\n\n';
    return new Response(chunk(delta,null) + chunk({},delta.tool_calls ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n', {headers: {'Content-Type':'text/event-stream'}});
  });
  const { AshBridge } = await import('../dist/bridges/ash.js');
  const bridge = new AshBridge({cwd:home, provider:'fixture', model:'fixture-model', hostAccess:{catalog(){assert.fail('unexpected catalog query');}}});
  t.after(() => bridge.close());
  await bridge.ready();
  const bus = bridge.core.bus;
  await t.test('todo queries are explicit; malformed replacements never mutate the list', async () => {
    const tool = bridge.extCtx.agent.getTools().find(t => t.name === 'todolist');
    assert.equal(tool.input_schema.additionalProperties, false);
    assert.equal(tool.input_schema.properties.todos.items.additionalProperties, false);
    const changes=[];
    const observe = e => changes.push(e.todos);
    bus.on('agent:todo', observe);
    try {
      const valid = {todos:[{title:'keep',status:'done'}]};
      assert.equal((await tool.execute(valid)).isError,false);
      for (const args of [null,[],{items:[{content:'wrong',status:'done'}]}, {...valid,items:[]},
        {todos:[{title:'first'},{title:'oops',state:'done'}]}, {todos:[{title:'null',status:null}]}]) {
        assert.equal((await tool.execute(args)).isError,true);
      }
      assert.match((await tool.execute({})).content,/keep/);
      assert.equal(changes.length,1);
      assert.equal((await tool.execute({todos:[]})).isError,false);
      assert.deepEqual(changes.at(-1),[]);
    } finally { bus.off('agent:todo',observe); }
  });
  const hints = body => body.messages.filter(m => JSON.stringify(m.content).includes('本轮组织建议'));
  const run = async text => {
    const before = requests.length;
    await bridge.submit(text);
    assert.equal(requests.length, before + 1, 'routing itself does not run a model');
    const body = requests.at(-1);
    assert.deepEqual(body.messages[0], requests[0].messages[0]);
    return body;
  };
  await run('你好');
  const first = await run(example);
  assert.deepEqual(hints(first), [first.messages.at(-1)]);
  assert.match(first.messages.at(-1).content, /<dynamic_context>[\s\S]*todolist[\s\S]*workflow_debug/);
  assert.doesNotMatch(first.messages.at(-1).content, /project_work_plan/);
  assert.ok(first.messages.at(-1).content.endsWith(example));
  assert.deepEqual(hints(await run('请解释为什么上一轮使用了多轮 debug')), []);
  await t.test('the wire distinguishes stop conditions, ordered hand-offs and single recipients', async () => {
    for (const name of [...project, 'conversation_send','conversation_send_batch']) {
      bridge.extCtx.agent.registerTool({name,description:'inert fixture',input_schema:{type:'object',properties:{}},
        execute(){ assert.fail('no automatic dispatch'); }});
    }
    const cases = [
      ['停止后续两轮调试和修复。', null], ['停止两轮调试和修复。', null],
      ['请勿执行三轮 debug。', null], ['请勿使用工作流，直接进行三轮修复。', null],
      ['请检查第12轮回归测试日志。', null], ['请进行三轮调试，如果没有问题就停止执行。', 'workflow_debug'],
      ['请停止让两名成员分别检查图例和索引。', null], ['请让成员列表按名称排序。', null],
      ['请安排成员甲完成迁移后，成员乙根据甲的结果测试。', 'project_work_plan'],
      ['Ask one member to independently verify one file.', 'conversation_send'],
    ];
    const observed = [];
    for (const [query] of cases) {
      const [message] = hints(await run(query));
      observed.push([query, message ? message.content.match(/project_work_plan|workflow_debug|conversation_send_batch|conversation_send/)?.[0] ?? 'other' : null]);
    }
    assert.deepEqual(observed, cases);
  });
  bus.onPipe('agent:tools:visible', p => ({tools: p.tools.filter(tool => !all.includes(tool.name))}));
  const filtered = await run(example);
  assert.doesNotMatch(filtered.messages.at(-1).content, /workflow_debug|workflow_python|project_work_plan|todolist/);
  assert.doesNotMatch(JSON.stringify((await bridge.snapshot()).messages), /本轮组织建议/);

  const call = (name, args = {}) => ({tool_calls:[{index:0,id:`c${requests.length}`,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
  const register = (subject,name) => subject.extCtx.agent.registerTool({name,description:'inert local fixture',
    input_schema:{type:'object',properties:{}},execute:async()=>({content:'{}',exitCode:0,isError:false})});
  await t.test('a stalled assignment retains only host recall and delivery without resurrecting archived work',async()=>{
    const prior='RETIRED_TASK';
    const initialMessages=[{role:'user',content:prior},{role:'assistant',content:null,tool_calls:[{id:'prev',type:'function',function:{name:'read_file',arguments:'{}'}}]},
      {role:'tool',tool_call_id:'prev',content:'OLD_RESULT'+'x'.repeat(48000)},{role:'assistant',content:'Earlier findings'}];
    const conversationAccess={assignmentContext:()=>({id:'new-id',corrected:true,previous:msg=>msg===prior?'past-id':undefined}),
      deliver:async id=>({id,submitted:true})};
    const worker=new AshBridge({cwd:home,provider:'fixture',model:'fixture-model',sessionId:'paused',initialMessages,
      historyAccess:()=>({text:'original'}),conversationAccess});
    t.after(()=>worker.close());await worker.ready();
    fs.writeFileSync(path.join(home,'stalled.txt'),'one\ntwo\n');
    const start=requests.length;
    let n=0;
    answer=()=>{
      if (++n<=12) return call('read_file',{path:'stalled.txt'});
      if(n===13)return call('conversation_history',{id:'old-evidence'});
      if(n===14)return call('conversation_deliver',{id:'new-id',summary:'evidence',artifacts:[],unresolved:[]});
      return {content:'finished'};
    };
    await worker.submit('Review local files');
    const sent=requests.slice(start);
    assert.equal(sent.length,15);
    for(const body of sent){
      const raw=JSON.stringify(body.messages);
      assert.doesNotMatch(raw,/RETIRED_TASK|OLD_RESULT|past-id/);
      assert.match(raw,/Active assignment: new-id/);assert.match(raw,/Correction to new-id/);
    }
    for(const body of sent.slice(12))assert.deepEqual(body.tools.map(t=>t.function.name).sort(),['conversation_deliver','conversation_history']);
    assert.match(sent[12].messages.at(-1).content,/conversation_deliver/);
    assert(JSON.stringify(sent.at(-1).messages).includes('submitted'));
    assert(JSON.stringify((await worker.snapshot()).messages).includes('OLD_RESULT'));
  });
  const {SessionStore} = await import('../dist/history/session-store.js');
  const {createCapture} = await import('../dist/history/capture.js');
  const {createCompactionStrategy} = await import('../dist/history/compaction-strategy.js');
  const store = new SessionStore(path.join(home,'tree.jsonl'), {create:{sessionId:'subject',cwd:home}});
  const initialMessages = Array.from({length:10}, (_,i)=>[
    {role:'user',content:`old unrelated task ${i}`}, {role:'assistant',content:'evidence '.repeat(2000)}
  ]).flat();
  let capture;
  const subject = new AshBridge({cwd:home, sessionId:'subject',provider:'fixture',model:'fixture-model', initialMessages,
    compactionStrategy:createCompactionStrategy(()=>store,()=>capture)});
  t.after(()=>subject.close());
  await subject.ready();
  capture = createCapture(subject,()=>store);
  await capture.flush();
  for (const name of ['conversation_send','project_work_plan','project_work_status','probe']) register(subject,name);
  const scenario = async (text, steps) => {
    const before = requests.length;
    let i=0;
    answer = body => body.tools ? steps[i++] ?? {content:'end'} : {content:'invalid summary; use fallback'};
    await subject.submit(text);
    await capture.flush();
    assert.equal(i, steps.length + 1);
    return requests.slice(before).filter(body=>body.tools).map(body=>body.messages.at(-1));
  };
  await t.test('parallel reads of identical text in different files keep their own arguments and coverage', async () => {
    const paths = ['left.txt','right.txt'];
    for (const file of paths) fs.writeFileSync(path.join(home,file),'same line\n'.repeat(20));
    const receipts = [];
    const record = e => { if (e.toolName === 'read_file') receipts.push([e.toolArgs.path, !!e.isError]); };
    subject.core.bus.on('conversation:message-appended',record);
    try {
      const batch = {tool_calls:paths.map((path,index)=>({index,id:`read-${index}`,type:'function',
        function:{name:'read_file',arguments:JSON.stringify({path,limit:18})}}))};
      const replies = await scenario('只读检查两份文件', [batch,call('read_file',{path:paths[1],limit:10})]);
      assert.deepEqual(receipts,[[paths[0],false],[paths[1],false],[paths[1],false]]);
      assert.doesNotMatch(replies[1].content,/Same read and result|match earlier reads/);
      assert.match(replies[2].content,/match earlier reads/);
      assert.doesNotMatch(JSON.stringify((await subject.snapshot()).messages),/match earlier reads/);
    } finally { subject.core.bus.off('conversation:message-appended',record); }
  });
  await t.test('unplanned member sends get one advisory, not another model request or an automatic resend', async () => {
    const replies = await scenario(example, [call('conversation_send'),call('conversation_send'),call('probe')]);
    assert.match(replies[0].content, /project_work_plan/);
    assert.match(replies[1].content, /偏离提醒.*不.*重发/);
    assert.equal(replies.filter(m=>m.content.includes('偏离提醒')).length, 1);
    assert.equal(replies[1].role,'tool');
    assert.ok(replies[1].content.endsWith('{}'));
    assert.equal(replies[1].tool_call_id.length > 0,true);
  });
  await t.test('the first request after an actual overflow checkpoint recovers only current task facts, exactly once', async () => {
    const start=requests.length;
    const replies = await scenario('验收目标甲：'+example, [
      call('todolist',{todos:[{title:'已核对',status:'done'},{title:'检查分支乙',status:'in_progress'}]}),
      call('project_work_plan',{work:'fixture-plan',goal:'do not copy raw arguments'}),'overflow',call('probe')
    ]);
    assert.equal(requests.slice(start).filter(body=>!body.tools).length,1,'only normal summary request');
    assert.equal(store.getBranch().filter(e=>e.type==='compaction').length,1);
    const recovered=replies[3].content;
    assert.match(recovered,/压缩后核对.*验收目标甲/);
    assert.match(recovered,/1\/2.*检查分支乙/);
    assert.match(recovered,/fixture-plan.*project_work_status/);
    assert.doesNotMatch(recovered,/do not copy raw arguments|偏离提醒/);
    assert.equal(replies.filter(m=>m.content.includes('压缩后核对')).length,1);
    assert.doesNotMatch(JSON.stringify((await subject.snapshot()).messages),/压缩后核对|偏离提醒|本轮组织建议/);
    const later=await scenario('换个目标，先定位问题，再实施修复，最后测试。',[call('probe')]);
    assert.doesNotMatch(later[1].content,/压缩后核对|检查分支乙|fixture-plan|验收目标甲|偏离提醒/);
    answer=()=>({content:'end'});
    const other=await run('请继续');
    assert.doesNotMatch(JSON.stringify(other.messages),/压缩后核对|检查分支乙|fixture-plan|验收目标甲|偏离提醒/);
  });
  await t.test('consumed steering and cancellation invalidate the old turn even with pending tools', async () => {
    for (const cancel of [false,true]) {
      const entered = Promise.withResolvers(), release = Promise.withResolvers();
      const start = requests.length;
      answer = async () => {
        if (requests.length > start+1) return {content:'end'};
        entered.resolve();
        await release.promise;
        return call('conversation_send');
      };
      const active = subject.submit(example);
      await entered.promise;
      try {
        if (cancel) subject.cancel();
        else assert.equal(subject.steer('只解释这次任务，不再执行。','correction'),true);
      } finally { release.resolve(); }
      const result = await active;
      assert.equal(result.stopReason, cancel ? 'cancelled' : 'end_turn');
      assert.equal(requests.length-start,cancel ? 1 : 2);
      if (!cancel) assert.match(requests.at(-1).messages.at(-1).content,/只解释/);
      const next = await scenario('你好',[call('probe')]);
      assert.doesNotMatch(JSON.stringify(next),/本轮组织建议|压缩后核对|偏离提醒/);
      assert.doesNotMatch(JSON.stringify(requests.slice(start+1)),/偏离提醒/);
    }
  });
});
