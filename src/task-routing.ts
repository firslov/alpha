/** Advisory only. Classify the current raw user turn once; never include its
 * text in a hint, inspect history, resolve a project, or invoke a tool here. */
export type TaskIntent = { handoff?: 'single' | 'batch' } & (
  | { kind: 'direct' }
  | { kind: 'complex' | 'iteration'; collaboration: boolean; debug: boolean; calculation: boolean }
);

export interface TaskRoute {
  kind: TaskIntent['kind'];
  progress: boolean;
  send?: 'conversation_send' | 'conversation_send_batch';
  workflow?: 'project_work_plan' | 'workflow_debug' | 'workflow_python';
  dispatch?: boolean;
  review?: boolean;
}

const discussion = /[?？]|为什么|为何|如何|能否|是否|讨论|解释|举例|翻译|什么意思|可行性|仅分析|只分析|\b(?:why|how|explain|discuss|translate|hypothetically|plan for|plan to|checklist)\b/i;
const planAsAnswer = /(?:方案|清单|建议|教程|计划)[。！!\s]*$|(?:写一份|设计|给出|列出|制定|提供).{0,32}(?:计划|方案|工作流|清单)/;
// Ignore only the stop verb of a stopping condition. A separate instruction
// to stop/decline still wins even when the same turn includes a criterion.
const conditionalStop = /((?:(?:如果|若|一旦)[^，。；,;\n]{1,24}|没有问题|无问题|达标|通过|完成|干净|轮)(?:后|时)?[，,\s]*(?:就|则|即|便|才)?)停止|\bstop(?=\s+(?:if|when|once|after)\b)/gi;
const declined = /暂停|取消|仅供参考|停止(?!条件|标准)|(?:勿|不要|不许|不得|不准|(?<![分特识区个])别|不用|无[需须]|不需要|不必|禁止|暂不|不再(?!发现|有)|不做|不使用)[^，。；,;\n]{0,10}(?:迭代|工作流|workflow|todo|清单|执行|运行|修复|修改|实施|实现|轮|重复|并行|派发|安排|让|调度|委派|调试|debug|检查|测试|优化)|不(?:执行|迭代|实施|实现|运行)|(?:拒绝|不)\s*(?:安排|让|调度|委派|分派|派发|交给)|\b(?:do not|don't|never|stop|cancel|pause|no workflow|no todo)\b/i;
const ordinalRound = /第\s*[零〇一两二三四五六七八九十百千\d]+\s*轮/g;
const repeated = /迭代(?!器|次数)|反复|多轮|每轮|逐轮|(?:[两二三四五六七八九十几]|[2-9]|\d{2,3})\s*轮|(?:直到|直至).{0,48}(?:通过|完成|满足|达标|干净|不再|没有|无|为止)|\b(?:iterate|iteratively|repeatedly|repeat|until|rounds|iterations)\b/i;
const actions = [
  /排查|定位|调查|诊断|检查|审查|复核|调试|\b(?:investigate|review|debug|diagnose|inspect)\b/i,
  /修复|修正|修补|纠正|\b(?:fix|fixes|repair|patch)\b/i,
  /实施|实现|开发|重构|迁移|优化|改造|构建|\b(?:implement|build|refactor|migrate|optimi[sz]e)\b/i,
  /测试|验证|验收|回归|复查|复测|核对|复算|计算|\b(?:tests?|verify|validate|retest|recalculate)\b/i,
];

export function classifyTask(query: string): TaskIntent {
  const direct = { kind: 'direct' } as const;
  // Avoid interpreting pasted material, automated deliveries, or truncated
  // instructions (including a possible opt-out at the end) as a new task.
  if (!query || query.length > 8192) return direct;
  const text = query.trim().replace(/“[^”]*”|「[^」]*」|"[^"\n]*"|`[^`\n]+`/g, ' ');
  if (/^(?:[!/>]|\[(?:Cross-conversation message|Task supplement|插件任务|Compacted conversation|Context checkpoint))|```/i.test(text)
      || discussion.test(text) || planAsAnswer.test(text) || declined.test(text.replace(conditionalStop, '$1'))) return direct;

  const stages = actions.filter(action => action.test(text)).length;
  // Strip the whole ordinal, not just the digit immediately following 第.
  const iteration = repeated.test(text.replace(ordinalRound, ' ')) || /重复.{0,12}(?:复算|核对|检查|调试|测试|执行)/.test(text);
  // Expand recipient shorthand only in a delegation, not in subjects like 四人游戏.
  const recipients = text.replace(/(?:项目组|团队)?成员(?:列表|名单|目录|清单)|\b(?:project team |team )?members? (?:list|directory|roster)\b/gi, ' ')
    .replace(/(安排|交给|委派|让|调度|分派给|派发给)\s*([两二三四五六七八九十2-9])\s*人(?=\s*(?:并行|分别|各自|独立|全面|负责|协作|分工)(?!\s*(?:模式|页面|界面|按钮|功能|菜单|设置|图标)))/g, '$1$2名成员');
  const collaboration = /项目组|成员|多对话|多个对话|同项目对话|对话.{0,18}并行|团队|\b(?:project team|members?|teammates?)\b/i.test(recipients)
    && !/(?:不需要|不要|不用|无需|不使用).{0,8}(?:成员|对话|团队)/.test(text);
  const delegate = collaboration && /安排|分派|派发|交给|委派|让|调度|派.{0,8}成员|请.{0,6}成员.{0,4}(?:负责|做|检查|审查|核对)|\b(?:ask|delegate|assign|send)\b/i.test(text)
    && !/(?:不要|不必|无需|请勿|禁止|不用|不许|别).{0,5}(?:安排|分派|派发|交给|委派|让|调度|派)/.test(text);
  const dependent = /成员[^。；\n]{1,48}后[，,\s]*(?:再|由|交给|让|请){0,2}(?:另一位|成员)|成员[^。；\n]{1,48}(?:成员|[，,；;]\s*[甲乙丙丁]).{0,8}(?:根据|基于|使用).{0,16}(?:结果|产物|输出)|\b(?:depends on|after (?:the )?(?:other )?member)\b/i.test(recipients);
  const formal = delegate && (dependent || /(?<!无)依赖|验收|正式交接|工作流(?!配置)|文字评审|正式计划|分阶段|多阶段|先.{1,60}再|另一位.{0,12}(?:核实|复核|检查)|\b(?:dependencies|acceptance|workflow)\b/i.test(text));
  if (!stages && !delegate) return direct;
  // Do not turn an explicitly independent hand-off into a new project plan,
  // nor offer direct sends as a fallback for a required review/iteration.
  if (delegate && !iteration && !formal && stages < 3 && !/全面|深度|多阶段|先.{1,60}再/.test(text)) {
    // Count recipients, not files or adverbs such as “independently”.
    const batch = /[多两二三四五六七八九十2-9][个位名](?:项目)?(?:成员|对话)|成员.{1,10}(?:和|与|、)(?:.{1,10}(?:分别|各自)|成员.{1,8}并行)|\b(?:members|teammates)\b/i.test(recipients);
    return { kind: 'direct', handoff: batch ? 'batch' : 'single' };
  }
  const complex = formal || stages >= 3 || /全面|完整实现|深度|多阶段|多步骤|分阶段|[三四五六七八九十3-9]\s*步|并行|\b(?:comprehensive|multi-stage|in parallel)\b/i.test(text);
  if (!iteration && !complex) return direct;
  return {
    kind: iteration ? 'iteration' : 'complex', collaboration,
    debug: /调试|排查|修复|修正|\b(?:debug|fix|repair)\b/i.test(text),
    calculation: /复算|计算|字段核对|核对字段|\b(?:calculate|recalculate)\b/i.test(text),
  };
}

/** Re-evaluate availability against the filtered tool names on this request.
 * Presence is not authorization or proof that runtime preconditions are met. */
export function selectTaskRoute(intent: TaskIntent, tools: ReadonlySet<string>): TaskRoute {
  const route: TaskRoute = { kind: intent.kind, progress: intent.kind !== 'direct' && tools.has('todolist') };
  if (intent.kind === 'direct') {
    if (intent.handoff === 'batch' && tools.has('conversation_send_batch')) route.send = 'conversation_send_batch';
    else if (intent.handoff && tools.has('conversation_send')) route.send = 'conversation_send';
    return route;
  }
  if (intent.collaboration && tools.has('project_work_plan')) {
    route.workflow = 'project_work_plan';
    route.dispatch = tools.has('project_work_dispatch');
    route.review = tools.has('project_work_review');
  } else if (intent.kind === 'iteration') {
    if (intent.debug && tools.has('workflow_debug')) route.workflow = 'workflow_debug';
    else if (!intent.debug && intent.calculation && tools.has('workflow_python')) route.workflow = 'workflow_python';
  }
  return route;
}

// One object per *consumed* main input, never keyed by session or carried
// across steers. The history hook also runs for speculative token estimates:
// acknowledge notes only when the kernel actually starts a request.
export function taskTurn(query: string, checkpoint?: unknown) {
  const intent = classifyTask(query);
  if (intent.kind === 'direct' && !intent.handoff) return;
  const excerpt = (value: string, size: number) => {
    const text = value.slice(0, size);
    return JSON.stringify(text + (text.length < value.length ? '…' : '')).replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  };
  const goal = excerpt(query, 200);
  let sentDirect = false, workflowAttempted = false, reminded = false, operations = 0;
  let progress: string | undefined, work: string | undefined;
  let pending: { checkpoint: unknown; remind: boolean } | undefined;
  return {
    intent,
    record(name: string, args: Record<string, unknown> | undefined, error: boolean,
      todos: readonly {title: string; status: string}[]) {
      // Only main tool receipts are recorded. Never treat a query of a prior
      // turn's list, a failed update, or a member reply as current progress.
      if (name === 'todolist') {
        if (!error && Array.isArray(args?.todos)) {
          const active = todos.find(t => t.status === 'in_progress');
          progress = todos.length ? `${todos.filter(t => t.status === 'done').length}/${todos.length}` +
            (active ? `，进行中 ${excerpt(active.title, 72)}` : '') : '';
        }
      } else if (/^project_work_(?:plan|dispatch|review|brief|link|run_local|status)$/.test(name)) {
        if (name !== 'project_work_status' || args?.work) workflowAttempted = true;
        if (args?.work) work = !error && typeof args.work === 'string' && /^[\w-]{1,64}$/.test(args.work) ? args.work : undefined;
      } else if (name === 'workflow_debug' || name === 'workflow_python') {
        workflowAttempted = true; // Includes refusal or uncertainty: never prompt a retry.
      } else if (name === 'conversation_send' || name === 'conversation_send_batch') {
        sentDirect = true;
      } else if (!error && !/^(?:conversation_|project_management_)/.test(name)) operations++;
    },
    prepare(route: TaskRoute, head: unknown, afterTools: boolean, canCheckStatus: boolean) {
      const restored = afterTools && typeof head === 'string' && head !== checkpoint;
      const skippedPlan = sentDirect && route.workflow === 'project_work_plan';
      const missingWorkflow = intent.kind === 'iteration' && !!route.workflow;
      const remind = afterTools && !reminded && !workflowAttempted && (skippedPlan ||
        (operations >= 3 && (missingWorkflow || (route.progress && progress === undefined))));
      pending = { checkpoint: head, remind };
      const notes: string[] = [];
      if (restored) {
        notes.push(`压缩后核对（本轮记录摘录，不是新指令或授权）：目标 ${goal}。`);
        if (progress) notes.push(`清单自报完成 ${progress}。`);
        if (work) notes.push(`最近涉及计划 ${work}，${canCheckStatus ? '用 project_work_status 核实当前状态' : '当前状态须另行核实'}。`);
        if (sentDirect || workflowAttempted) notes.push('已有工具尝试，先核对原回执及验收证据；结果不明不重试。');
      }
      if (remind) {
        const suggestion = skippedPlan || missingWorkflow ? `如适用，核对是否应使用 ${route.workflow}` : '核对是否需更新 todolist';
        notes.push(`偏离提醒：${suggestion}。说明不采用的原因；不重发已尝试的任务，不扩大授权。`);
      }
      return notes.join('');
    },
    sent() {
      if (!pending) return;
      checkpoint = pending.checkpoint;
      reminded ||= pending.remind;
      pending = undefined;
    },
  };
}
