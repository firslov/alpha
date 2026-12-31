// Independent expectations, not snapshots recomputed from the classifier.
const todo = 'todolist', debug = 'workflow_debug', python = 'workflow_python';
const plan = 'project_work_plan', dispatch = 'project_work_dispatch', review = 'project_work_review';
const send = 'conversation_send', batch = 'conversation_send_batch';
export const names = [todo, debug, python, plan, dispatch, review, send, batch];
const direct = {kind:'direct', progress:false};
const complex = {kind:'complex', progress:true};
const iteration = {kind:'iteration', progress:true};
const project = {workflow:plan, dispatch:true, review:true, runLocal:false};
const iterativeTeam = '请安排项目组成员并行排查并修复，最多三轮，连续两轮没有问题就停止。';
const handoff = '请让两名成员分别检查图例和索引，任务独立。';
const calculate = '请用 Python 重复复算表中数据并核对字段，最多三轮。';
const task = (id, text, expected, tools = names) => ({id, text, expected, tools});

export const cases = [
  task('small', '把帮助页的一个错字改掉。', direct),
  task('discussion', '为什么跑三轮检查还会有遗漏？', direct),
  task('answer-only', '给出一份全面测试和迭代修复的方案', direct),
  task('quote', '把这段内容改成粗体：“请迭代排查和修复三轮”', direct),
  task('stop', '停止后续两轮调试和修复。', direct),
  task('opt-out', 'Do not run multiple rounds of tests.', direct),
  task('incoming', '[Cross-conversation message / 来自其他对话的消息]\n' + iterativeTeam, direct),
  task('once', '先定位布局问题，再修正，最后跑回归测试。', complex),
  task('once-en', 'Investigate the regression, fix it, then verify the result.', complex),
  task('single', '请让一位成员独立核对图例一次。', {...direct, send}),
  task('independent', handoff, {...direct, send:batch}),
  task('serial-fallback', handoff, {...direct, send}, [send]),
  task('no-send', handoff, direct, [todo, plan]),
  task('dependent', '安排成员甲先迁移页面，成员乙依赖甲的结果进行验收。', {...complex, ...project}),
  task('review-only', '交给项目成员做一次限定文字评审。', {...complex, ...project}),
  task('team-loop', iterativeTeam, {...iteration, ...project}),
  task('team-en', 'Have the project team run two rounds of tests and fixes.', {...iteration, ...project}),
  task('plan-only', iterativeTeam, {...iteration, workflow:plan, dispatch:false, review:false, runLocal:false}, [todo,plan,send]),
  task('local-fallback', iterativeTeam, {...iteration, workflow:debug}, [todo,debug,send,batch]),
  task('no-direct-bypass', iterativeTeam, iteration, [todo,send,batch,python]),
  task('local-debug', '请在本地项目排查并修复三轮，不用团队。', {...iteration, workflow:debug}),
  task('debug-en', 'Run tests and fix defects until all checks pass.', {...iteration, workflow:debug}),
  task('calculation', calculate, {...iteration, workflow:python}),
  task('no-todo', calculate, {...iteration, progress:false, workflow:python}, [python]),
  task('no-tools', iterativeTeam, {...iteration, progress:false}, []),
];
