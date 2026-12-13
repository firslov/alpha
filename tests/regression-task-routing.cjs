const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const { env } = require('./harness.cjs');
const { load } = env();
const example = '进行全面完整的debug，一旦发现问题并确认，则进行修正；修正后进行迭代检查，直到连续两轮不再发现问题为止；迭代修复过程充分利用对话、subagent并行。';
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
