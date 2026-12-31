/** Classify the current raw user turn once; never include its
 * text in a hint, inspect history, resolve a project, or invoke a tool here. */
export type TaskIntent = { handoff?: 'single' | 'batch' } & (
  | { kind: 'direct' }
  | { kind: 'complex' | 'iteration'; collaboration: boolean; debug: boolean; calculation: boolean;
      iterationScope?: 'project' | 'local' }
);

export interface TaskRoute {
  kind: TaskIntent['kind'];
  progress: boolean;
  send?: 'conversation_send' | 'conversation_send_batch';
  workflow?: 'project_work_plan' | 'workflow_debug' | 'workflow_python';
  dispatch?: boolean;
  runLocal?: boolean;
  review?: boolean;
  reviewerUnavailable?: boolean;
}

// Older project plugins can execute text-only subagents under exactly the same
// tool names. Check the actual plan contract, not the package version.
export function supportsLocalReviewer(schema: unknown): boolean {
  type Branch = { properties?: { kind?: { enum?: unknown }; agent?: { enum?: unknown } } };
  const plan = schema as { properties?: { iteration?: unknown; steps?: { items?: {
    properties?: { executor?: { anyOf?: Branch[] } }
  } } } } | undefined;
  const branches = plan?.properties?.steps?.items?.properties?.executor?.anyOf;
  return !!plan?.properties?.iteration && Array.isArray(branches) && branches.some(branch => {
    const kind = branch?.properties?.kind?.enum, agent = branch?.properties?.agent?.enum;
    return Array.isArray(kind) && kind.includes('subagent') && Array.isArray(agent) && agent.includes('reviewer');
  });
}

const discussion = /[?？]|吗\s*[。！!\s]*$|为什么|为何|如何|能否|是否|请问|咨询|讨论|解释|举例|翻译|什么意思|可行性|必要性|仅分析|只分析|(?:引用|示例|原文|例句)\s*[:：]|\b(?:why|how|explain|discuss|translate|hypothetically|plan for|plan to|checklist)\b/i;
// In an execution request, an embedded check and a limit on unnecessary
// changes are not a standalone question or a refusal of the work itself.
const checkObject = /(分析|检查|排查|审查|确认|验证|核实)\s*是否(?=\s*(?:[还仍]?(?:存在|有(?!必要))|通过|达标))/g;
const limitChanges = /(?:(?:不必|无需|不用|不要|不需要)\s*(?:过度|过多|随意)地?|(?:如果|若)?(?:没有|无)(?:问题|缺陷|bug)[，,\s]*(?:则|就)?(?:不必|无需|不用))(?:修改|改动|修复|修正)/gi;
const planAsAnswer = /(?:方案|清单|建议|教程|计划)[。！!\s]*$|(?:写一份|设计|给出|列出|制定|提供).{0,32}(?:计划|方案|工作流|清单)/;
// Ignore only the stop verb of a stopping condition. A separate instruction
// to stop/decline still wins even when the same turn includes a criterion.
const conditionalStop = /((?:(?:如果|若|一旦)[^，。；,;\n]{1,24}|(?:不再发现|未发现|没有|无)\s*(?:新(?:的)?)?(?:问题|缺陷|bugs?)|达标|通过|完成|干净|轮)(?:后|时)?[，,\s]*(?:就|则|即|便|才)?)停止|\bstop(?=\s+(?:if|when|once|after)\b)/gi;
const declined = /暂停|取消|仅供参考|停止(?!条件|标准)|(?:拒绝|勿|不要|不许|不得|不准|(?<![分特识区个])别|不用|无[需须]|不需要|不必|禁止|暂不|不再(?!发现|有)|不做|不使用)[^，。；,;\n]{0,10}(?:迭代|工作流|workflow|todo|清单|执行|运行|修复|修正|修改|实施|实现|轮|重复|并行|派发|派出|子代理|subagent|安排|让|调度|委派|调试|debug|检查|审查|测试|优化)|不(?:执行|迭代|实施|实现|运行)|(?:拒绝|不)\s*(?:安排|让|调度|委派|分派|派发|交给)|\b(?:do not|don't|never|stop|cancel|pause|no workflow|no todo)\b/i;
// Ordinals and records of previous runs describe the subject, not a loop.
const withoutRoundReferences = (text: string) => text.replace(/(?:第|过去|最近|此前|之前)\s*[零〇一两二三四五六七八九十百千\d]+\s*轮/g, ' ')
  .replace(/(?:迭代|多轮|[一两二三四五六七八九十\d]{1,16}\s*轮)\s*(?:的\s*)?(?:检查|审查|调试|测试|修复)\s*(?:的\s*)?(?:日志|结果|记录|报告)/g, ' ');
const repeated = /迭代(?!器|次数|记录|历史)|反复|多轮(?!对话|会话)|每轮|逐轮|(?:[两二三四五六七八九十几]|[2-9]|\d{2,16})\s*轮|连续\s*(?:[两二三四五六七八九十几2-9]|\d{2,16})\s*次|连续达标|(?:直到|直至).{0,48}(?:通过|完成|满足|达标|干净|不再|没有|无|为止)|\b(?:iterate|iteratively|repeatedly|repeat|until|rounds|iterations|consecutive (?:passes|checks|runs))\b/i;
const singleRound = /单轮|(?:只|仅)(?:做|执行|进行|跑|检查|审查|修复)?\s*[一1]\s*[轮次]|(?<![十百千\d])[一1]\s*轮迭代|迭代\s*[一1]\s*[轮次]|\b(?:single|one) (?:round|iteration)\b/i;
const actions = [
  /排查|定位|调查|诊断|检查|审查|审计|评审|复核|调试|\b(?:investigate|review|audit|debug|diagnose|inspect)\b/i,
  /修复|修正|修补|纠正|\b(?:fix|fixes|repair|patch)\b/i,
  /实施|实现|开发|重构|迁移|优化|改造|构建|\b(?:implement|build|refactor|migrate|optimi[sz]e)\b/i,
  /测试|验证|验收|回归|复查|复测|核对|复算|计算|\b(?:tests?|verify|validate|retest|recalculate)\b/i,
];

const quoted = /“[^”]*”|‘[^’]*’|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<!\w)'[^'\n]*'(?!\w)|`[^`\n]+`/g;

export function classifyTask(query: string): TaskIntent {
  const direct = { kind: 'direct' } as const;
  // Avoid interpreting pasted material, automated deliveries, or truncated
  // instructions (including a possible opt-out at the end) as a new task.
  if (!query || query.length > 8192) return direct;
  const text = query.trim().replace(quoted, ' ');
  if (/^(?:[!/>]|\[(?:alpha self-debug|Cross-conversation message|Task supplement|插件任务|Compacted conversation|Context checkpoint))|```|\n\s*>/i.test(text)
      || planAsAnswer.test(text)) return direct;

  const rounds = withoutRoundReferences(text);
  const iteration = !singleRound.test(rounds) && (repeated.test(rounds) || /重复.{0,12}(?:复算|核对|检查|调试|测试|执行)/.test(rounds));
  const request = iteration ? text.replace(checkObject, '$1').replace(limitChanges, ' ') : text;
  if (discussion.test(request) || declined.test(request.replace(conditionalStop, '$1'))) return direct;
  const stages = actions.filter(action => action.test(text)).length;
  // Expand recipient shorthand only in a delegation, not in subjects like 四人游戏.
  const recipients = text.replace(/(?:项目组|团队)?成员(?:列表|名单|目录|清单)|\b(?:project team |team )?members? (?:list|directory|roster)\b/gi, ' ')
    .replace(/(安排|交给|委派|让|调度|分派给|派发给)\s*([两二三四五六七八九十2-9])\s*人(?=\s*(?:并行|分别|各自|独立|全面|负责|协作|分工)(?!\s*(?:模式|页面|界面|按钮|功能|菜单|设置|图标)))/g, '$1$2名成员');
  const collaboration = /项目组|成员|多对话|多个对话|同项目对话|对话.{0,18}并行|团队|\b(?:project team|members?|teammates?)\b/i.test(recipients)
    && !/(?:不需要|不要|不用|无需|不使用).{0,8}(?:成员|对话|团队)/.test(text);
  const delegate = collaboration && /安排|分派|派发|交给|委派|让|调度|派.{0,8}成员|请.{0,6}成员.{0,4}(?:负责|做|检查|审查|核对)|\b(?:ask|delegate|assign|send)\b/i.test(text)
    && !/(?:不要|不必|无需|请勿|禁止|不用|不许|别).{0,5}(?:安排|分派|派发|交给|委派|让|调度|派)/.test(text);
  const dependent = /成员[^。；\n]{1,48}后[，,\s]*(?:再|由|交给|让|请){0,2}(?:另一位|成员)|成员[^。；\n]{1,48}(?:成员|[，,；;]\s*[甲乙丙丁]).{0,8}(?:根据|基于|使用|(?:拿到|收到|等待)(?:成员)?[甲乙丙丁]).{0,16}(?:结果|产物|输出)|\b(?:depends on|after (?:the )?(?:other )?member)\b/i.test(recipients);
  const formal = delegate && (dependent || /(?<!无)依赖|验收|正式交接|工作流(?!配置)|文字评审|正式计划|分阶段|多阶段|先.{1,60}再|另一位.{0,12}(?:核实|复核|检查)|\b(?:dependencies|acceptance|workflow)\b/i.test(text));
  if (!stages && !delegate && !(iteration && /执行|运行|\b(?:execute|run)\b/i.test(text))) return direct;
  // Do not turn an explicitly independent hand-off into a new project plan,
  // nor offer direct sends as a fallback for a required review/iteration.
  if (delegate && !iteration && !formal && stages < 3 && !/全面|深度|多阶段|先.{1,60}再/.test(text)) {
    // Count recipients, not files or adverbs such as “independently”.
    const batch = /[多两二三四五六七八九十2-9][个位名](?:项目)?(?:成员|对话)|成员.{1,10}(?:和|与|、)(?:.{1,10}(?:分别|各自)|成员.{1,8}并行)|\b(?:members|teammates)\b/i.test(recipients);
    return { kind: 'direct', handoff: batch ? 'batch' : 'single' };
  }
  const complex = formal || stages >= 3 || /全面|完整实现|深度|多阶段|多步骤|分阶段|[三四五六七八九十3-9]\s*步|并行|\b(?:comprehensive|multi-stage|in parallel)\b/i.test(text);
  if (!iteration && !complex) return direct;
  // A subagent is not a project member or a direct-send recipient.
  const localOnly = /workflow_(?:debug|python)|(?:不需要|不用|无需|不使用|不要)\s*(?:项目)?(?:成员|团队)/i.test(text);
  const projectScope = /项目|迭代|多轮|子代理|子智能体|sub[ -]?agents?|连续|预算|\b(?:project|consecutive|budget)\b/i.test(text);
  return {
    kind: iteration ? 'iteration' : 'complex', collaboration,
    iterationScope: !iteration ? undefined : localOnly ? 'local' : projectScope ? 'project' : undefined,
    debug: /调试|排查|修复|修正|\b(?:workflow_debug|debug|fix|repair)\b/i.test(text),
    calculation: /复算|计算|字段核对|核对字段|\b(?:workflow_python|calculate|recalculate)\b/i.test(text),
  };
}

/** Re-evaluate availability against the filtered tool names on this request.
 * Presence is not authorization or proof that runtime preconditions are met. */
export function selectTaskRoute(intent: TaskIntent, tools: ReadonlySet<string>, requiresReviewLedger = false): TaskRoute {
  const route: TaskRoute = { kind: intent.kind, progress: intent.kind !== 'direct' && tools.has('todolist') };
  if (requiresReviewLedger && !tools.has('project_work_plan')) return { ...route, reviewerUnavailable: true };
  if (intent.kind === 'direct') {
    if (intent.handoff === 'batch' && tools.has('conversation_send_batch')) route.send = 'conversation_send_batch';
    else if (intent.handoff && tools.has('conversation_send')) route.send = 'conversation_send';
    return route;
  }
  const local = intent.debug ? 'workflow_debug' : intent.calculation ? 'workflow_python' : undefined;
  const runLocal = tools.has('project_work_run_local');
  // Member-only hosts can still plan project iterations. Keep their focused
  // debug/calculation path when no project or continuous review was requested.
  const projectIteration = intent.kind === 'iteration' && intent.iterationScope !== 'local' &&
    (intent.iterationScope === 'project' || runLocal || !local || !tools.has(local));
  if ((intent.collaboration || projectIteration) && tools.has('project_work_plan')) {
    route.workflow = 'project_work_plan';
    route.dispatch = tools.has('project_work_dispatch');
    route.runLocal = runLocal;
    route.review = tools.has('project_work_review');
  } else if (intent.kind === 'iteration' && local && tools.has(local)) {
    route.workflow = local;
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
  // Only enforce an unambiguous pair. Never infer a count from an ordinal,
  // a quoted example, a task about past rounds or a separate second budget.
  const request = query.replace(quoted, '\uFFFC');
  const bounds = intent.kind === 'iteration' && intent.iterationScope !== 'local' &&
    !/[“”‘’「」『』"`]|(?:上次|上轮|此前|之前|原来)/.test(request);
  const count = (pattern: RegExp) => {
    if (!bounds) return;
    const matches = [...request.matchAll(pattern)];
    if (matches.length !== 1) return;
    const raw = matches[0][1];
    if (/^\d+$/.test(raw)) {
      const value = Number(raw);
      return Number.isSafeInteger(value) && value > 0 ? value : undefined;
    }
    // Only unambiguous Chinese counts: 十二, 二十, 一百零二, not 一两 or 一百二.
    const digits = raw.replace(/^两(?=百|$)/, '二').replace(/^十/, '一十')
      .replace(/[一二三四五六七八九]/g, d => String('零一二三四五六七八九'.indexOf(d)));
    if (/^[1-9]$/.test(digits)) return Number(digits);
    const parts = /^(?:([1-9])百)?(?:([1-9])十([1-9])?|[零〇]([1-9]))?$/.exec(digits);
    if (!parts || (parts[4] && !parts[1])) return;
    return Number(parts[1] ?? 0) * 100 + Number(parts[2] ?? 0) * 10 + Number(parts[3] ?? parts[4] ?? 0);
  };
  const consecutive = /连续\s*([零〇一二两三四五六七八九十百]+|\d+)\s*轮(?=\s*(?:不再发现|未发现|无|没有|通过|达标|干净))/g;
  const limit = /(?:预算(?:上限)?|上限|最多|不超过|最高)\s*(?:为|是|[:：])?\s*([零〇一二两三四五六七八九十百]+|\d+)\s*轮/g;
  const transition = /(?:结束|完成|达标|通过)后[，,\s]*(?:再|然后|接着|进行|开始|开展|继续)|(?:下一|第[二三四五六七八九2-9])阶段/;
  const confirmations = count(consecutive), cap = count(limit);
  const stopAt = request.search(consecutive), capAt = request.search(limit);
  const isIteration = (part: string) => {
    const task = withoutRoundReferences(part.replace(limit, ''));
    return repeated.test(task) && actions.some(action => action.test(task));
  };
  // Locate the stopping condition among actual iterations, not preflights.
  // Both bounds can belong to B even if there is no transition between them.
  const stopPhase = confirmations && cap ? request.slice(0, stopAt).split(transition).slice(0, -1).filter(isIteration).length : 0;
  const first = Math.min(stopAt, capAt), last = Math.max(stopAt, capAt);
  const boundary = confirmations && cap ? request.slice(first, last).search(transition) : -1;
  const split = stopPhase > 0 || (boundary >= 0 && actions.some(action => action.test(request.slice(0, first + boundary))));
  // Only a standalone or explicitly joint total spans stages. A qualified
  // total such as B的总预算 belongs to its own subject instead.
  const clauses = cap ? request.slice(0, capAt).trimEnd().split(/[，,。；;！!\n]/) : [];
  const label = clauses.pop()?.trim() ?? '';
  const shared = /^(?:(?:(?:[两二三四五六七八九2-9]|所有|全部)个?阶段|全程|整体)的?\s*)?(?:总(?:预算|上限)?|合计)\s*(?:为|是|[:：])?$/.test(label);
  const maxRounds = split && !shared ? undefined : cap;
  const followups = confirmations && maxRounds ? stopPhase + request.slice(stopAt).split(transition).slice(1).filter(isIteration).length : 0;
  // Only a clear reference back to the first task makes its own cap local.
  // Keep an unqualified cap shared, including the usual debug → platform check.
  const owner = label.match(/^(.+?)\s*的\s*(?:总(?:预算|上限)?|合计)?\s*(?:为|是|[:：])?$/)?.[1];
  const firstOnly = followups > 0 && !split && !shared && !!owner &&
    clauses.some(part => part.trim().endsWith(owner) && actions.some(action => action.test(part)));
  type Policy = { reviewStep: string; confirmations: number; maxRounds: number };
  type Phase = Policy & { work: string; project: string; used?: number; defaulted?: boolean };
  const phases: Phase[] = [];
  let remaining = firstOnly ? undefined : maxRounds;
  function planMismatch(args?: Record<string,unknown>, project?: string) {
    if (!confirmations || !maxRounds) return;
    const spec = args?.iteration as Partial<Policy> | undefined;
    const current = phases.at(-1);
    if (current && project !== current.project) return '项目已变化，不能沿用原阶段的验收；计划未登记。';
    const existing = phases.find(p => p.work === args?.work);
    if (current && !existing) {
      if (!followups) return '本次单阶段迭代已登记，不能换编号重置预算；请核对原计划。';
      if (!current.used) return '前一阶段尚未验收完成，计划未登记。';
      if (phases.length > followups || remaining === 0) return '已无后续迭代阶段或剩余轮次，计划未登记。';
      if (!spec?.confirmations || !Number.isSafeInteger(spec.confirmations) || spec.confirmations < 1)
        return '后续阶段须明确连续达标次数；计划未登记。';
      if (remaining !== undefined && (!spec.maxRounds || !Number.isSafeInteger(spec.maxRounds) ||
          spec.maxRounds > remaining || spec.confirmations > spec.maxRounds))
        return `后续阶段须明确连续达标次数，maxRounds 不得超过剩余 ${remaining} 轮；计划未登记。`;
      if (phases.length === stopPhase && spec.confirmations !== confirmations)
        return `本阶段明确要求 iteration.confirmations=${confirmations}；计划未登记。`;
      return;
    }
    if (!existing && stopPhase > 0) {
      if (spec?.maxRounds !== maxRounds || !spec.confirmations || !Number.isSafeInteger(spec.confirmations) ||
          spec.confirmations < 1 || spec.confirmations > maxRounds)
        return `首阶段须明确连续达标次数，maxRounds=${maxRounds}；计划未登记。`;
      return;
    }
    const required = existing ?? { confirmations, maxRounds };
    const sameLimit = spec?.maxRounds === required.maxRounds || (existing?.defaulted && spec?.maxRounds === undefined);
    if (spec?.confirmations !== required.confirmations || !sameLimit)
      return `本次明确要求 iteration.confirmations=${required.confirmations}，maxRounds=${required.maxRounds}；参数不符，计划未登记。`;
  }
  let sentDirect = false, workflowAttempted = false, reminded = false, operations = 0;
  let progress: string | undefined, work: string | undefined;
  let pending: { checkpoint: unknown; remind: boolean } | undefined;
  // Bind every explicitly bounded plan on its direct foreground receipt, even
  // when no later stage is authorized. A failed registration consumes nothing.
  const planReceipt = !confirmations || !maxRounds ? undefined : (name: string, args: Record<string,unknown>, result: unknown, project: string) => {
    if (name !== 'project_work_plan' || typeof args.work !== 'string' || phases.some(p => p.work === args.work) || planMismatch(args, project)) return;
    const iteration = readReceipt(result, project)?.iteration;
    const spec = args.iteration as Policy;
    const defaulted = firstOnly && phases.length > 0 && spec.maxRounds === undefined;
    if (iteration?.state === 'active' && iteration.round === 1 && iteration.streak === 0 && typeof iteration.reviewStep === 'string' &&
        iteration.reviewStep === spec.reviewStep && iteration.confirmations === spec.confirmations &&
        Number.isSafeInteger(iteration.maxRounds) && iteration.maxRounds >= spec.confirmations && (defaulted || iteration.maxRounds === spec.maxRounds))
      phases.push({project,work:args.work,reviewStep:spec.reviewStep,confirmations:spec.confirmations,maxRounds:iteration.maxRounds,defaulted});
  };
  function readReceipt(result: unknown, project: string) {
    const response = result as { content?: unknown; isError?: boolean; exitCode?: number } | undefined;
    if (!project || !response || response.isError || response.exitCode !== 0 || typeof response.content !== 'string') return;
    try { return JSON.parse(response.content); } catch { return; }
  }
  return {
    intent,
    // A standalone review cannot supply a receipt for this exact iteration.
    requiresReviewLedger: !!(confirmations && maxRounds && /审查|复核|review/i.test(request) && /子代理|子智能体|sub[ -]?agents?/i.test(request)),
    planMismatch, planReceipt,
    // Only the matching final settlement can release an explicit next phase.
    workReceipt: !followups ? undefined : (name: string, args: Record<string,unknown>, result: unknown, project: string) => {
      if (name === 'project_work_plan') return planReceipt?.(name, args, result, project);
      const current = phases.at(-1);
      if (!current || current.used || current.project !== project || args.work !== current.work ||
          args.step !== current.reviewStep || args.decision !== 'accepted' || (args.roundResult as {outcome?:string})?.outcome !== 'met') return;
      const receipt = readReceipt(result, project);
      if (!receipt) return;
      const iteration = receipt.iteration;
      const round = args.round;
      if (name !== 'project_work_review' || remaining === 0 || typeof args.attempt !== 'string' || !args.attempt ||
          typeof round !== 'number' || !Number.isSafeInteger(round) || round < current.confirmations || round > current.maxRounds) return;
      if (args.detail === true) {
        const final = Array.isArray(iteration?.history) && iteration.history.at(-1);
        if (iteration?.state !== 'completed' || iteration.round !== round || iteration.streak !== current.confirmations ||
            final?.round !== round || final.attempt !== args.attempt || final.outcome !== 'met') return;
      } else if (receipt?.completed !== true || receipt.iterationState !== 'completed' || receipt.decision !== 'accepted' ||
          receipt.step !== args.step || receipt.attempt !== args.attempt || receipt.reviewedRound !== round ||
          receipt.round !== round || receipt.streak !== current.confirmations) return;
      current.used = round;
      if (remaining !== undefined) remaining -= round;
    },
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
      } else if (name === 'conversation_send' || name === 'conversation_send_batch' ||
          (intent.kind === 'iteration' && name === 'spawn_agent')) {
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
        const suggestion = route.reviewerUnavailable ? '本地 reviewer 不可用，先核对项目管理插件和宿主版本，不登记替代计划'
          : missingWorkflow && route.workflow === 'project_work_plan'
          ? '核对原计划与回执，明确多轮任务默认用 project_work_plan 的 iteration（reviewStep、maxRounds、confirmations）' +
            (route.runLocal ? '；本地只读子代理步骤须经 project_work_run_local 人工审批' : '') +
            (route.review ? '；用 project_work_review 据实结算' : '')
          : skippedPlan || missingWorkflow ? `如适用，核对是否应使用 ${route.workflow}` : '核对是否需更新 todolist';
        notes.push(`偏离提醒：${suggestion}。说明不采用的原因；不重发已尝试的任务，不扩大授权。`);
        if (intent.kind === 'iteration') notes.push('不以聊天手动循环或另建计划绕过上限。');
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
