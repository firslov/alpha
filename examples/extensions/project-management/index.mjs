import { createHash } from 'node:crypto';
import { maxAttemptsPerRound, defaultMaxRounds } from './iteration.mjs';
import { resultKey, resultVersion } from './results.mjs';

/** Project-specific orchestration. Mutations and authorization belong to the host. */
export default function activate(ctx) {
  if (!ctx.agent) throw new Error('项目管理需要 agent 对话');
  const available = () => ctx.list().includes('ashub:catalog') && ctx.list().includes('ashub:execute');
  // Keep registrations for late host binding, but never budget or advertise
  // management operations on a bridge that cannot execute them.
  if (!available()) ctx.bus?.onPipe?.('agent:tools:visible', view => available() ? view : {
    ...view, tools: view.tools.filter(t => !/^project_management_(?:catalog$|create_|update_|detach_|archive_|delete_)/.test(t.name)),
  });
  const call = async (name, payload) => {
    if (!available()) throw new Error('当前 alpha 不支持通用插件操作接口 v1，请升级客户端');
    return await ctx.call(name, payload);
  };
  const register = (name, description, properties, required, run, readOnly = false) => ctx.agent.registerTool({
    name, description, readOnly,
    // A single worst-case escaped review plus its host receipt must stay intact.
    ...(name === 'project_work_status' ? { maxResultBytes: 220_000 } : {}),
    // The host requests explicit approval itself. A generic file-write approval
    // would both double-prompt and permit session auto-approval to bypass intent.
    modifiesFiles: false,
    input_schema: { type: 'object', properties, required, additionalProperties: false },
    async execute(args, _onChunk, execution) {
      try {
        execution?.signal?.throwIfAborted();
        const result = await run(args, execution?.signal);
        const isError = ['failed', 'interrupted', 'denied'].includes(result?.status) || ['rejected', 'dropped', 'interrupted', 'uncertain'].includes(result?.state) ||
          (name === 'project_work_run_local' && ['failed','denied','cancelled','not_started','timed_out','unavailable'].includes(result?.state));
        return { content: JSON.stringify(result), exitCode: isError ? 1 : 0, isError };
      } catch (error) { return { content: String(error), exitCode: 1, isError: true }; }
    },
  });
  const requestKey = { type: 'string', minLength: 8, maxLength: 100, pattern: '^[\\w-]+$', description: 'Unique plan key. Reuse exactly on retries; never change it to bypass a denial or an uncertain result.' };
  register('project_management_catalog', '派发给已有成员用 view:project 查当前项目、成员能力和忙闲；可带上次 revision，未变只返回 unchanged。创建或修改成员用默认完整目录；所有模型（含 Google Antigravity）只按 models 列出的 provider、ID 和思考强度配置普通成员。无合适模型说明原因，不猜 ID 或擅自替换。', {
    view:{type:'string', enum:['project']}, ifRevision:{type:'string',pattern:'^[a-f0-9]{64}$'},
  }, [], async (args, signal) => {
    // Older hosts can retain retired members even when no backend is enabled.
    const ordinary = s => !s.projectWorker && !s.projectTaskProfile;
    if (args.view === undefined && args.ifRevision === undefined) {
      const {projectSessionBackends, ...current} = await call('ashub:catalog', {signal});
      return {...current, operations:current.operations?.filter(op=>op!=='conversation.createProjectWorker'),
        conversations:current.conversations?.filter(ordinary)};
    }
    if (args.view !== 'project' || (args.ifRevision !== undefined && (typeof args.ifRevision !== 'string' || !/^[a-f0-9]{64}$/.test(args.ifRevision))))
      throw Error('条件读取仅用于当前项目目录');
    const c = await call('ashub:catalog', {view:'project',signal});
    signal?.throwIfAborted();
    // Older hosts return the full directory even when asked for a projection.
    const project = c.projects?.find(p => p.id === c.currentProjectId);
    const view = {view:'project', currentId:c.currentId, currentProjectId:c.currentProjectId ?? null,
      projects:project ? [{id:project.id,name:project.name,cwd:project.cwd}] : [],
      conversations:c.currentProjectId ? (c.conversations ?? []).filter(s=>ordinary(s)&&s.projectId===c.currentProjectId&&s.id!==c.currentId)
        .map(({id,title,cwd,projectId,busy,readOnlyContext,backendUnavailable,projectAccess}) =>
          ({id,title,cwd,projectId,busy,readOnlyContext,backendUnavailable,projectAccess})) : []};
    const revision = createHash('sha256').update(JSON.stringify(view)).digest('hex');
    return revision===args.ifRevision ? {view:'project', revision, unchanged:true} : {...view, revision};
  }, true);
  register('project_management_create_project', '提出新建项目方案，由宿主按用户设置确认或自动批准后创建。默认将当前对话加入项目作为协调者；加入会将其移出原项目。不会启动任何成员任务。', {
    requestKey, name: { type: 'string', maxLength: 80 }, cwd: { type: 'string', description: 'Existing absolute project root directory' },
    includeCurrent: { type: 'boolean', default: true },
  }, ['requestKey', 'name', 'cwd'], async (args, signal) => {
    const catalog = await call('ashub:catalog', { signal });
    return call('ashub:execute', { signal, request: { idempotencyKey: args.requestKey, operations: [{ type: 'project.create',
      input: { name: args.name, cwd: args.cwd, members: args.includeCurrent === false ? [] : [catalog.currentId] } }] } });
  });
  register('project_management_create_members', '经宿主授权校验创建项目或独立成员，最多 12 人，不派任务或调用成员模型。职责写入 instructions；明确只读时另设 projectAccess: read-only，仅约束调度，不授权。失败先核对已创建 ID，只为未创建项另提方案，勿整批重放。', {
    requestKey,
    members: { type: 'array', minItems: 1, maxItems: 12, items: { type: 'object', additionalProperties: false, properties: {
      title: { type: 'string', maxLength: 100 }, instructions: { type: 'string', maxLength: 8000, description: '职责、交付物、协作要求。不要伪造用户授权或覆盖宿主规则。' },
      projectAccess: { type: 'string', enum: ['read-only'], description: '仅为明确只读职责指定；不改变工具授权。' },
      projectId: { type: ['string', 'null'], description: 'Project ID from catalog, or null for an independent conversation' },
      cwd: { type: 'string', description: 'Required only for independent conversations. Project members use the project root.' },
      provider: { type: 'string' }, model: { type: 'string' }, thinking: { type: 'string', description: 'default or an actual thinkingLevels value from catalog' },
      proxyEnabled: { type: ['boolean', 'null'], description: 'true: proxy on; false: direct; null: inherit global' },
    }, required: ['title', 'instructions', 'projectId', 'provider', 'model', 'thinking', 'proxyEnabled'] } },
  }, ['requestKey', 'members'], async (args, signal) => {
    if (!Array.isArray(args.members) || !args.members.length || args.members.length > 12) throw new Error('Expected 1–12 members');
    const hasDuty = args.members.some(member => member?.projectAccess !== undefined);
    if (args.members.some(member => member?.projectAccess !== undefined && member.projectAccess !== 'read-only')) throw Error('无效的项目职责');
    const structured = !hasDuty || (await call('ashub:catalog', { signal })).supportsProjectAccess === true;
    const operations = args.members.map(member => {
      if (structured || member?.projectAccess === undefined) return { type: 'conversation.create', input: member };
      const { projectAccess: _legacyDuty, instructions, ...other } = member;
      if (typeof instructions !== 'string') throw Error('项目职责需要说明');
      const marker = '[project-access: read-only]';
      const legacy = instructions.trim().split(/\r?\n/, 1)[0]?.trim() === marker ? instructions : `${marker}\n${instructions}`;
      if (legacy.length > 8000) throw Error('旧宿主的职责说明加只读标记后超过 8000 字符');
      return { type: 'conversation.create', input: { ...other, instructions: legacy } };
    });
    return call('ashub:execute', { signal, request: { idempotencyKey: args.requestKey, operations } });
  });
  const conversationId = { type: 'string', description: 'Existing conversation ID from project_management_catalog; never guess IDs' };
  const executeExisting = async (type, args, signal) => {
    const catalog = await call('ashub:catalog', { signal });
    if (!catalog.operations?.includes(type)) throw new Error('当前 alpha 尚不支持该操作，请升级客户端；不要尝试绕过授权接口');
    const { requestKey: key, ...input } = args;
    return call('ashub:execute', { signal, request: { idempotencyKey: key, operations: [{ type, input }] } });
  };
  register('project_management_update_conversation', '修改已有空闲对话的名称、模型、思考强度或 VPN，前后值由宿主按用户的授权设置校验。仅传需要修改的字段；模型和 provider 必须一起指定，切换模型时省略 thinking 将恢复模型默认值。不会更改工作目录、职责说明或启动任务。', {
    requestKey, id: conversationId, title: { type: 'string', minLength: 1, maxLength: 100 },
    provider: { type: 'string' }, model: { type: 'string' }, thinking: { type: 'string', description: 'default or an actual target model thinkingLevels value' },
    proxyEnabled: { type: ['boolean', 'null'], description: 'true: proxy on; false: direct; null: inherit global' },
  }, ['requestKey', 'id'], (args, signal) => executeExisting('conversation.update', args, signal));
  for (const [action, description] of [
    ['detach', '将空闲对话移出项目，保留历史和原目录，放回会话列表。由宿主按用户的授权设置批准。'],
    ['archive', '将空闲对话移出项目并归档，保留历史，可从归档恢复。不能归档当前发起操作的对话。由宿主按用户的授权设置批准。'],
    ['delete', '永久删除空闲对话及其历史和上传附件，不删除工作目录文件。不可撤销，不能删除当前发起操作的对话。由宿主按用户的授权设置批准，不可用来代替移出项目或归档。'],
  ]) register(`project_management_${action}_conversation`, description, { requestKey, id: conversationId }, ['requestKey', 'id'],
    (args, signal) => executeExisting(`conversation.${action}`, args, signal));
  const hasWork = ctx.list().includes('ashub:collaboration:wait') && ctx.list().includes('ashub:collaboration:deliver');
  if (hasWork) ctx.agent.registerInstruction('project-continuation', `工作流清单按账本自动区分当前与已结束，无需用户手动整理。正常执行时派发后用 conversation_wait，按回执推进至验收，不要求用户设置接续。新工作流默认跟随登记它的协调对话，成员交付、本地执行成功待核验或成员后继就绪时可自动提醒。仅推进用户已授权范围，不承诺无条件后台执行，不得代替审批、自行解阻或重跑失败步骤。
仅本次宿主附带的同计划、最新且完整的接续快照可替代首次 project_work_status，否则查最新状态。独立核验新交付并 review，再派发既定就绪后继。授权职责内可补证或修复用 revise，按 ready.previousTaskId 单步返工，复验受影响项；无新证据或超限不循环。外部阻塞写 block.resumeWhen，仅确信分支独立时用 scope=step。无实际验收或派发进展须说明阻塞，不以汇报代替推进。完成即停，不自动新建工作流。`);
  ctx.agent.registerInstruction('project-management', `用人（含规划、直派）或变更配置前先查 project_management_catalog，核实 conversations 的 ID 和当前配置。能自行完成不新建对话，优先复用合适成员。
仅在用户授权开展工作后与同项目成员协作。职责不授权，创建不启动任务。项目成员用项目根目录，外部已有对话保留原目录。勿擅自跨项目移动当前对话。
变更以宿主授权校验及执行结果为准，自动批准跟随系统设置「所有对话自动批准」。不得用对话、参数或授权声明绕过接口；拒绝或超时不自动重试。不得修改忙碌对话、工作目录或职责，不得归档或删除当前对话。永久删除不可撤销；只要求移出项目时不得归档或删除。
仅 completed 表示操作完成；failed/interrupted 可能部分生效，须报告并核查，勿盲目重试。`);
  if (ctx.list().includes('ashub:collaboration:signal')) {
    register('project_management_blocked', '仅向原协调者报告当前任务的决策阻塞。简述问题、已核对证据和建议，不贴长上下文。忙时下次模型请求前送达，空闲时正常唤醒；不取消请求、不授权。', {
      id:{type:'string',description:'当前收到的 Task ID，不是对话 ID'}, requestKey,
      question:{type:'string',minLength:1,maxLength:600,description:'需要协调者决定的具体问题'},
      evidence:{type:'string',minLength:1,maxLength:600,description:'已检查的事实、缺失材料或冲突；简短引用即可'},
      recommendation:{type:'string',minLength:1,maxLength:400,description:'推荐方案及必要的备选，不扩大用户授权'},
    }, ['id','requestKey','question','evidence','recommendation'], (args,signal)=>{
      for (const [key,max] of [['question',600],['evidence',600],['recommendation',400]])
        if(typeof args[key]!=='string'||!args[key].trim()||args[key].length>max)throw Error('Invalid '+key);
      const message=JSON.stringify({question:args.question.trim(),evidence:args.evidence.trim(),recommendation:args.recommendation.trim()});
      if(message.length>2000)throw Error('通知过长，请压缩内容');
      return ctx.call('ashub:collaboration:signal',{id:args.id,requestKey:args.requestKey,message,signal});
    });
    register('project_management_blocked_status', '只查阻塞通知回执，不发送。pending/consumed 不代表理解、同意或解决；modified 核对用户编辑；rejected/dropped/interrupted/uncertain 不自动重发。', {
      id:{type:'string',description:'原 Task ID'},requestKey,
    },['id','requestKey'],(args,signal)=>ctx.call('ashub:collaboration:signal',{id:args.id,requestKey:args.requestKey,signal}),true);
    ctx.agent.registerInstruction('project-management-blockers', `仅关键材料缺失、要求冲突或风险确实阻塞当前任务且需原协调者决策时，成员才用 project_management_blocked；禁报普通进度、可恢复错误、催问或正常交付。每个问题用稳定 requestKey 通知一次；报错先查 blocked_status，不换键绕过去重或限流。
通知后继续独立工作；无法推进则把问题写入 unresolved，交付现有成果后结束，不互等。conversation_wait 的 attention 是待接收通知，非完成；先处理再续等。协调者先核对最新状态与用户授权，仅向仍执行的原任务作必要纠正；已结束先核查再决定后续。不自动回复或重复派发。`);
  }
  if (ctx.list().includes('ashub:collaboration:supplement')) {
    register('project_management_supplement', '仅补充自己派发的已授权任务，一次写全变更和仍有效要求。排队时原位追加，运行时下次模型请求前接收；task_ended 不重启，先读成果再按用户需求决定是否另派复核。', {
      id: { type: 'string', description: 'Original taskId returned by conversation_send, not a conversation ID' },
      requestKey, message: { type: 'string', minLength: 1, maxLength: 8000 },
    }, ['id', 'requestKey', 'message'], (args, signal) => ctx.call('ashub:collaboration:supplement', { ...args, signal }));
    register('project_management_supplement_status', '只查补充回执，不发送、不唤醒。pending 等待送入；consumed 仅进入上下文；modified 须核对用户编辑；dropped/rejected/interrupted/uncertain 未确认送达，不自动重发或另起任务。', {
      id: { type: 'string', description: 'Original taskId' }, requestKey,
    }, ['id', 'requestKey'], (args, signal) => ctx.call('ashub:collaboration:supplement', { id: args.id, requestKey: args.requestKey, signal }), true);
    ctx.agent.registerInstruction('project-management-supplements', `独立任务用 conversation_send 排队，不冒充补充。project_management_supplement 仅凭自己派发的 taskId 纠偏、补关键材料或更新约束，不扩大授权，不发送“继续”等催问。用稳定唯一 requestKey；出错先查 supplement_status，重试须同键同内容，勿换键重发。
成员继续原任务，结束前用 conversation_deliver 重交；阻塞则在 unresolved 写问题和方案，交付后结束不互等，普通进度不另发。consumed 不证明理解或完成；协调者须用 conversation_wait 核查最终状态和新交付后才派发依赖任务。`);
  }
  if (hasWork) {
    const work = {type:'string', description:'本次工作的稳定编号（1–64 位字母、数字、横线或下划线）'};
    const step = {type:'string', description:'方案内的步骤编号'};
    const attempt = {type:'string', description:'由 brief 或 status 返回的派发尝试编号'};
    const taskId = {type:'string', description:'本步骤实际派发回执中的 taskId'};
    const round = {type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER,description:'迭代计划必填：status 返回的当前轮次。'};
    const scenarioText = {type:'string', minLength:1, maxLength:240};
    let workRuntime;
    const runtime = async signal => {
      const {workflow} = await import('./work.mjs');
      signal?.throwIfAborted();
      return workRuntime ??= workflow(ctx, { sendHookInstalled: true });
    };
    const executeWork = async (action,args,signal) => (await runtime(signal))(action,args,signal);
    // Advisory only: a manual follow-up cannot invoke the authorized wake path.
    ctx.define?.('project:task-frontier', ({links,signal}) => executeWork('frontier',{links},signal));
    // Fetch at admission (not enqueue), through the same scoped evidence read.
    // Previously authorized templates still require the original manual lookup.
    ctx.define?.('project:continuation-snapshot', async ({label,key,message,signal}) => {
      const work = /^项目接续 · ([\w-]{1,64})$/.exec(label)?.[1];
      if (!work || !key.startsWith('continue:') || !message.startsWith(`工作流 ${work} 有待处理状态。`) || !message.includes('本次接续快照')) return;
      const status = await (await runtime(signal))('status',{work,view:'evidence'},signal,undefined,key);
      if (status?.work !== work || status.closure || !status.ready || !status.evidence ||
          status.evidence.some(row=>row.receiptPersisted===false || row.materialState!=='provided' || row.state!=='completed') ||
          !(status.evidence.length || status.ready.length)) return;
      return status;
    });
    // A legacy send may be the first tool after restart. Install the hook now,
    // keeping SQLite and the workflow module lazy for unrelated chat traffic.
    ctx.agent.adviseTool?.('conversation_send',async (next,args,onChunk,execution)=>{
      if (!workRuntime && !args?.message?.startsWith?.('[项目协作 ') && args?.requestKey?.length!==36)
        return next(args,onChunk,execution);
      const work=workRuntime ?? await runtime(execution?.signal);
      return work.adviseSend(next,args,onChunk,execution);
    });
    const workTool = (action, description, properties, required, readOnly = false) => register(
      'project_work_' + action, description, properties, required, (args,signal)=>executeWork(action,args,signal), readOnly);
    const localSupported = ctx.list().includes('ashub:work:run-local');
    const reviewerSupported = localSupported && ctx.list().includes('ashub:work:reviewer');
    const receiptSupported = ctx.list().includes('ashub:collaboration:dispatch-receipt');
    const dispatchSupported = receiptSupported && ['tool:execute', 'tool:conversation_send']
      .every(name => ctx.list().includes(name)) && typeof ctx.agent.getTools === 'function';
    const batchSupported = dispatchSupported && ctx.list().includes('ashub:work:guard-dispatch');
    const assignmentSupported = ctx.list().includes('ashub:collaboration:assignment');
    if (assignmentSupported) {
      // Reuse the normal delivery tool. Older hosts and direct/non-plan tasks
      // retain their existing free-form delivery and independent review path.
      ctx.agent.adviseTool?.('conversation_deliver', async (next,args,onChunk,execution) => {
        try {
          const signal=execution?.signal;
          signal?.throwIfAborted();
          const receipt=await ctx.call('ashub:collaboration:assignment',{taskId:args.id,signal});
          signal?.throwIfAborted();
          if (typeof receipt?.requestKey==='string' && receipt.requestKey.startsWith('pw_'))
            await executeWork('validate_delivery',{receipt,taskId:args.id,summary:args.summary},signal);
          signal?.throwIfAborted();
        } catch (e) { return {content:String(e),exitCode:1,isError:true}; }
        return next(args,onChunk,execution);
      });
      workTool('assignment','成员按任务消息中的 taskId 和 work 查询自己正在执行的步骤，只返回本步目标、交付和验收，不读协调者计划、其他步骤或历史。普通消息以原文为准。', {work,taskId}, ['work','taskId'], true);
    }
    workTool('plan','每项目仅一个当前工作流。新计划登记即接替整份阻塞且无未结尝试的旧计划；不得借此绕过授权或预算。同 work 同方案可安全重试。成员须属当前项目。' +
      (localSupported ? '每步在 member 与 executor 中二选一。' : '') +
      '按真实分工登记，单人反复审查可用单步。', {
      work, goal:{type:'string',description:'本次目标与共同约束'},
      ...(batchSupported ? {iteration:{type:'object',additionalProperties:false,required:['reviewStep','confirmations'],
        description:'只用于用户明确要求的有限迭代。复用同一组步骤，每轮独立核查；不授予工具或后台权限。',
        properties:{reviewStep:{...step,description:`结构化结算步骤（成员${reviewerSupported ? '或本地 reviewer' : ''}），须依赖其余全部步骤（可间接）。criteria 写本步核验动作和证据要求；整轮停止条件写在 goal，用 roundResult 单独判断。`},
          maxRounds:{...round,default:defaultMaxRounds,description:`仅按用户明确指定的有限轮次填写正安全整数，省略默认 ${defaultMaxRounds} 轮；每步每轮最多尝试 ${maxAttemptsPerRound} 次。`},
          confirmations:{...round,description:'所需连续独立验收 met 次数，不能超过 maxRounds。失败、返工或阻塞清零；未核验不计。'}}}} : {}),
      steps:{type:'array',minItems:1,maxItems:12,items:{
        type:'object',additionalProperties:false,required:localSupported?['id','output','criteria']:['id','member','output','criteria'],properties:{
          id:step,member:{type:'string',description:'负责人对话 ID'},output:{type:'string',description:'具体交付物、材料引用及写入范围'},
          ...(localSupported ? {executor:{description:'在协调对话中显式执行，遵循现有审批策略；不自动转发前置结果。',anyOf:[
            {type:'object',additionalProperties:false,required:['kind','task'],properties:{kind:{type:'string',enum:['subagent']},context:{type:'string',enum:['step'],description:'仅附目标、本步交付与验收；证据引用和未决事项须在 task 中明示。审批全文最多 4000 字节。'},task:{type:'string',maxLength:4000},
              ...(reviewerSupported ? {
                agent:{type:'string',enum:['reviewer'],description:'只读审查项目文件，可做结构化迭代结算。省略则仅处理给定文本。'},
                model:{type:'string',pattern:'^[a-zA-Z0-9][a-zA-Z0-9_.:/+-]{0,127}$',description:'当前提供商已列出的模型 ID，省略用当前模型。'},
                thinking:{type:'string',pattern:'^[a-zA-Z0-9_-]{1,32}$',description:'所选模型支持的思考档位。'},
                fast:{type:'boolean',description:'仅用户明确指定时启用 Codex Fast，需审批。'},
                parallel:{type:'integer',minimum:1,maximum:4,description:'同一任务的独立复核数，共享预算，整批一次审批。'}
              } : {})}},
            ...(ctx.list().includes('ashub:work:python-local') ? [{type:'object',additionalProperties:false,required:['kind','script','roles'],properties:{kind:{type:'string',enum:['python']},script:{type:'string',maxLength:512,description:'项目相对的 ASCII .py 路径，不是脚本源码。'},input:{type:'string',maxLength:2048},
              ...(ctx.list().includes('ashub:work:python-packet') ? {packet:{type:'object',description:'仅限 roles:[]；显式固定项目相对的 ASCII .json 路径及摘要，不自动选择输入。',additionalProperties:false,required:['path','sha256'],properties:{path:{type:'string',maxLength:512},sha256:{type:'string',pattern:'^[0-9a-f]{64}$'}}}} : {}),roles:{type:'array',maxItems:8,items:{type:'object',additionalProperties:false,required:['role'],properties:{role:{type:'string',maxLength:256},alias:{type:'string',maxLength:48},model:{type:'string',maxLength:256}}}}}}] : []),
          ]}} : {}),
          requiresWrite:{type:'boolean',enum:[true],description:'成员步骤需要改写项目文件时填 true。前置检查不批准写入；具体独占文件范围仍写入 output。'},
          criteria:{description:'复杂验证列出 1–8 个场景（初始状态、操作、预期结果），按顺序从 1 编号。简单条件仍可用文字列表或单段文字。',
            anyOf:[{type:'array',minItems:1,maxItems:8,items:{
              type:'object',additionalProperties:false,required:['initialState','action','expected'],
              properties:{initialState:scenarioText,action:scenarioText,expected:scenarioText},
            }},{type:'array',minItems:1,maxItems:8,items:scenarioText},{type:'string',maxLength:1200}]},
          dependsOn:{type:'array',items:step}
        }}}
    }, ['work','goal','steps']);
    workTool('status','只查本协调对话的工作记录；空列表不代表项目内其他对话没有工作流。阶段交接或恢复上下文时用 work 和 view:handoff 读取精简账本。view:evidence 与 work 一起使用，汇总当前轮待核对的回执、条件与证据引用；detail_needed 时指定 step 读取原件。report 是成员自报，不代替独立核验。省略 work 仅列当前计划，list:ended 查看已结束计划；下一页传回 before。指定 step 查看原交付与历史；hasMoreHistory 为真时传回 nextHistoryOffset，迭代历史同时带 round。',{
      work,step,view:{type:'string',enum:['evidence','handoff']},list:{type:'string',enum:['active','ended']},before:{type:'integer',minimum:1},round:{...round,description:'与 step 一起查询指定迭代轮次；不填查询当前轮。'},historyOffset:{type:'integer',minimum:0,description:'仅在同时指定 work 和 step 时使用；首页省略。'}
    },[],true);
    workTool('result','只读本项目、本协调对话登记的已验收结论。空参数分页列主题与版本；key 查指定的当前结论，key+version 精确查结论及证据出处。不回退、不重跑、不验证现文件。版本不符、例外影响结论或需验证现状时回查原证据。',{
      key:resultKey,version:resultVersion,before:{type:'integer',minimum:1,description:'仅列表分页使用上一页返回的 before。'},
    },[],true);
    const numbered = {type:'integer',minimum:1,maximum:8};
    const preparation = {
      previousTaskId:{...taskId,description:'原步骤单派：返工填最近一次 revise 的 taskId；明确解除阻塞填最近一次 blocked 的 taskId 及 resolution。'},
      resolution:{type:'string',minLength:1,maxLength:240,description:'仅明确解除成员阻塞时必填：写核验解除条件的证据，配合 previousTaskId，不代替授权。'},
      artifactSelection:{type:'array',maxItems:11,items:{type:'object',additionalProperties:false,required:['step','artifactIndexes'],
        properties:{step,artifactIndexes:{type:'array',maxItems:8,uniqueItems:true,items:numbered}}}},
    };
    const receiptGuide = receiptSupported
      ? 'receipt_pending 或回执不明先用 project_work_link 核对，勿换键或重发。'
      : 'receipt_pending 或回执不明先查 project_work_status 和原始 conversation_send 回执；不明则暂停，请用户核查或升级宿主，勿重发。';
    const briefGuide = dispatchSupported
      ? 'compact:true 返回尝试编号，交 project_work_dispatch 派发；仅旧式简报将 send 原样传给 conversation_send。'
      : '将返回的 send 原样传给 conversation_send。';
    workTool('brief',`只准备、不发送。${briefGuide}${receiptGuide}遇 handoff_selection_required 重选前置产物；超限按原验收记录拆分。`,{
      work,step,round,...preparation,...(dispatchSupported ? {compact:{type:'boolean',description:'仅返回尝试编号，不返回派发正文，也不发送'}} : {}),
    },['work','step']);
    if (dispatchSupported)
      workTool('dispatch','发送已授权且已就绪的步骤。省略 attempt 可一次准备、发送并登记回执；已有待确认尝试不重发。指定 attempt 时只发送原 compact 简报。回执不明先用 project_work_link 核对，勿换键重发。收到 handoff_selection_required 时重选产物；超限时按原验收拆分。' +
        (batchSupported ? ' 对同一计划的普通成员首次派发可用 steps 代替 step 和其他派发选项；回执不明时批次停下，余项未尝试。返工、选择产物改用单步。' : ''),{
        work,step,round,attempt,...preparation,
        ...(batchSupported ? {steps:{type:'array',minItems:2,maxItems:12,uniqueItems:true,items:step}} : {})
      },batchSupported ? ['work'] : ['work','step']);
    workTool('link',receiptSupported
      ? '查询并补登记本次派发的真实回执。新版派发按尝试编号查询，旧派发须提供原始 taskId。不会发送消息。'
      : '仅查询已登记的派发回执。当前宿主无法核实或补登记缺失的回执；需升级宿主。不会发送消息。',{
      work,step,round,attempt,taskId
    },['work','step','attempt']);
    if (localSupported) {
      const pinnedInput={type:'object',additionalProperties:false,required:['stage','path','sha256'],properties:{
        stage:{type:'string',pattern:'^[A-Za-z0-9_-]{1,64}$'},
        path:{type:'string',maxLength:240,description:'项目内单个无链接文件，相对路径用 /，最多 8 份、单份 ≤4 MiB。'},
        sha256:{type:'string',pattern:'^[0-9a-f]{64}$'},
      }};
      const evidenceSupported=reviewerSupported && ctx.list().includes('ashub:work:evidence');
      if (evidenceSupported) workTool('preflight','核对本轮独审材料，逐文件生成完整固定引用。明确列出所需路径和行段；支持原文件或 === 路径 起行 止行 + 逐行编号的摘录。审批后只读，不派模型、不登记、不消耗尝试。缺段不给输入清单。',{
        work,step,round,
        files:{type:'array',minItems:1,maxItems:8,items:{...pinnedInput,required:['stage','path']}},
        ranges:{type:'array',minItems:1,maxItems:64,items:{type:'object',additionalProperties:false,required:['path','from','to'],properties:{
          path:pinnedInput.properties.path,from:{type:'integer',minimum:1},to:{type:'integer',minimum:1}}}},
      },['work','step','round','files','ranges'],true);
      if (reviewerSupported) workTool('checkpoint','为本轮只读结算保存阶段产物引用，不运行、不验收。首次独审前按需登记，名称和路径不可覆盖；登记后本次审核只读这些文件，审批后按摘要核验。', {
        work,step,round,...pinnedInput.properties,
      },['work','step','round',...pinnedInput.required]);
      workTool('run_local','仅执行已就绪的本地步骤，不生成 brief 或 taskId。' +
        (ctx.list().includes('ashub:work:review-admission') ? '独审预检 charged:false 未占次数、无新 attempt；查 handoff 的 preflight，核实解除且获明确授权前勿重试。' : '') +
        (ctx.list().includes('ashub:work:python-packet') ? '固定输入首次成功直接返回 evidence，其他步骤或回查用 status。' : '用 status 查结果。') +
        '独立核对后按 attempt 验收，不填 taskId。仅应用户明确要求、经 status 确认未开始且未验收，才用 previousAttempt 重试并重新审批。', {
          work,step,round,previousAttempt:attempt,
          ...(reviewerSupported ? {resumeAttempt:{...attempt,description:'仅原授权仍有效且 handoff 明示 recovery_pending：核实原回执后，按原 resumeAttempt 接续尚未启动的一次补审，重新审批。普通提醒、停止、拒绝或结果不明不得调用。'},recoverOnce:{type:'boolean',enum:[true],description:'仅用户已授权无人值守单人结算，首次执行前已登记全部输入检查点。确认步数、输出耗尽或临时服务故障后按原模型和输入自动补审一次，另计一次尝试，遵循原审批。'}} : {}),
          ...(reviewerSupported && ctx.list().includes('ashub:work:recheck') ? {recheck:{type:'object',additionalProperties:false,required:['attempt','resolution','inputs'],
            description:'仅用户明确授权修正后，独立复验最新 blocked/revise 的完整报告。存在 unmet 时（包括另有缺证）换修正版全员复验，不与补证混用。保留原票和预算，重新审批，复验轮不可计 met。原检查点同名同路径更新摘要；原未固定输入须含 before 原件及 after 修正版两个 stage。',
            properties:{attempt,resolution:scenarioText,inputs:{type:'array',minItems:1,maxItems:8,items:pinnedInput}}}} : {}),
          ...(reviewerSupported ? {supplement:{type:'object',additionalProperties:false,required:['attempt','resolution'],
            description:'仅用户明确授权、核实解除条件及输入版本后，指定最新 blocked/revise 只读尝试及新增证据。可补审无报告的单人技术失败、有 partial 的失败分区，或按原编号独立补证。保留原票，不重跑整批，计入尝试上限。',
            properties:{attempt,resolution:{type:'string',minLength:1,maxLength:240},...(evidenceSupported ? {inputs:{type:'array',minItems:1,maxItems:7,items:pinnedInput,description:'固定输入缺证时仅追加新证据，不替换原件。修正版缺证必填，沿用复验版本，合计最多8份，原分区补核，禁止计达标轮。'}} : {})}}} : {}),
        }, ['work','step']);
      ctx.agent.registerInstruction('project-work-local',
        (ctx.list().includes('ashub:work:python-local') ? '固定字段和复算先用已授权的 Python Workflow 批量核对。' : '') +
        (evidenceSupported ? '固定材料先用 project_work_preflight 核对所需行段；复验后仅缺证且 handoff 有 evidenceNeeded 时，经授权用 supplement.inputs 只追加缺失材料，不覆盖原件。' : '') +
        (reviewerSupported ? '项目只读复核用 subagent 的 agent:reviewer；按明确要求设置 model、thinking、fast 和 parallel。多份报告须逐份核对；有发现的轮次不得算 met。长任务各阶段产物可用 project_work_checkpoint 逐项固定，先查 handoff。仅获用户明确无人值守授权时用 recoverOnce；重启后只在原授权仍有效、回执明确且 handoff 给出 resumeAttempt 时用原编号接续未启动的补审；按最终 attempt 核验，不能覆盖旧票。' : '') +
        '本地步骤须用户明确授权，用 project_work_run_local 按现有审批策略执行。普通后台唤醒不启动。宿主核验的桌面重启恢复属于原任务：用户已要求无人值守接续时，先查原账本，按原授权推进就绪步骤或符合条件的补证，无需用户再回复。不得扩大权限、自动转发前置结果或重跑已执行、回执不明的尝试。');
    }
    const reason = {type:'string',minLength:1,maxLength:420};
    workTool('review','独立核对交付或原始结果。成员结构化场景须提供核对过的 taskRevision；本地步骤只用 attempt。交付及协调者逐项核对均须完整通过。默认只返回决定和当前待执行步骤；需要完整计划时填 detail。材料不足记 unverified；未决事项的例外不能替代验收条件。',{
      work,step,round,attempt,taskId,decision:{type:'string',enum:['accepted','revise','blocked'],description:'通过才 accepted；成员可在原职责和授权内补证、修复时 revise；缺外部条件、授权或必须决策才 blocked。'},reason,
      block:{type:'object',additionalProperties:false,required:['resumeWhen'],description:'仅 blocked 时必填：reason 记录外部依赖，resumeWhen 写解除条件。仅确认完成且不影响独立分支的成员步骤可选 step；默认 plan 暂停整份计划。',
        properties:{scope:{type:'string',enum:['plan','step']},resumeWhen:{type:'string',minLength:1,maxLength:240}}},
      result:{type:'object',additionalProperties:false,required:['key','version','evidence'],description:'可选，仅在独立验收通过时索引可复用结论。reason 写实际结论；version 用已核对的不可变版本，evidence 指向原件与口径。',properties:{
        key:resultKey,version:resultVersion,evidence:{...reason,description:'已核对的原件位置、区间或字段。成员结果须在外层提供实际核对的 taskRevision。'},replaces:{anyOf:[{type:'null'},resultVersion],description:'缺省只登记此版本；null 要求尚无当前结论；指定原当前版本才替换。最新不等于最优。'},
      }},
      detail:{type:'boolean',description:'只在需要完整计划快照时设置 true；默认返回轻量回执。'},
      roundResult:{type:'object',additionalProperties:false,required:['outcome'],
        description:'仅结算步骤通过时：met 已核验达标；progress 未达标但有新证据；stalled 无可核验进展。',
        properties:{outcome:{type:'string',enum:['met','progress','stalled']},progressKey:{type:'string',maxLength:96,description:'仅 progress：稳定证据编号，不用轮次或随机值代替。'}}},
      taskRevision:{type:'integer',minimum:0,description:'实际核对的任务版本，取自 conversation_wait 的结果或详细 status 的 host.status.revision；结构化场景必填。'},
      checks:{type:'array',maxItems:8,items:{type:'object',additionalProperties:false,required:['criterion','outcome','evidence'],
        properties:{criterion:numbered,outcome:{type:'string',enum:['met','unmet','unverified']},evidence:reason}}},
      unresolved:{type:'array',maxItems:8,items:{type:'object',additionalProperties:false,required:['item','disposition','reason'],
        properties:{item:numbered,disposition:{type:'string',enum:['resolved','accepted_exception','blocking']},reason}}},
      artifactIndexes:{type:'array',maxItems:8,description:'从该次交付中选择要传给下游的产物，编号从 1 开始。',items:numbered},
    },localSupported?['work','step','attempt','decision','reason']:['work','step','attempt','taskId','decision','reason']);
    const dispatchGuide = dispatchSupported
      ? `对已获授权的 ready 步骤，优先用 project_work_dispatch 准备、派发并登记；只需准备时用 compact brief。${batchSupported ? '同一计划的多个普通成员首次派发可用 steps 合并。' : ''}`
      : `对 ready 步骤生成 brief，在已授权范围内将返回的 send 参数原样传给 conversation_send${receiptSupported ? '（包含返回的 requestKey）' : ''}。`;
    const iterationGuide = batchSupported
      ? `用户明确要求多轮执行、反复审查或连续达标，默认登记 iteration，不用待办或聊天计数代替。先明确达标、有效进展和停止条件；不适用时说明限制。按当前 round 和原目标重新取证，结算报告同时包含 checks 和 roundResult，返工不能删减字段；协调者独立复核后提交匹配的 roundResult。只有核验通过的 met 累加，失败、返工、阻塞或非 met 结算清零；普通返工后通过从 1 重计，修正版 recheck 复验轮不得计 met。用户未指定轮数时省略 maxRounds（默认 ${defaultMaxRounds} 轮），仅按用户明确指定的有限正安全整数设置上限；confirmations 不得超过该上限。每步每轮最多 ${maxAttemptsPerRound} 次尝试；次数不是轮数。`
      : '当前宿主不支持受保护的迭代计划，有需要请提示升级。';
    ctx.agent.registerInstruction('project-work', `正式依赖或验收先查 project_work_status 复用同目标计划，再按需 project_work_plan。对齐执行、证据和能修复的负责人；独立范围并行，真实交接才设依赖。独立短任务可直派，不登记 Workflow 内部步骤。${dispatchGuide}${receiptGuide}据实 review，completed 不等于 accepted；例外不替代验收，只有 accepted 放行后继。${iterationGuide}重复证据或结果不明不算进展，不用聊天循环、模型选路或新编号绕过上限或授权。`);
    ctx.agent.registerInstruction('project-results', '协调对话回答已有结论先查 project_work_result，必要时回查原证据。仅独立验收通过才登记可复用 result；不猜旧聊天，不把最新当最优。');
    ctx.agent.registerInstruction('project-member-capabilities', '规划或直派先核对既有职责与拟写文件；范围不明先澄清，计划不扩权。只读成员设 projectAccess: read-only，另写职责，不派写入。写文件步骤标 requiresWrite: true，output 写明独占文件范围。');
    ctx.agent.registerInstruction('project-management-delivery', `授权内分派，写清职责、独占范围、验收和交付物，不复制整段历史。已有成员先查 view:project。独立短任务可用 conversation_send_batch，忙者不入队。
conversation_wait 合等，不短轮询；仅全批完成前无后继可推进且支持时用 until:all。续等带完整 cursors；hasMore 用原组游标和 waitMs:0，timeout 非失败，settled 停等。
成员只按任务消息执行，不查协调者状态。${assignmentSupported ? '用 project_work_assignment 确认本步。' : ''}复用步骤进度。结束前用 conversation_deliver 交结论、验证、产物引用及未决项，长报告放产物。收尾且支持时在这次完整交付中加 finish:true，不并行调用其他工具，不另发消息。
协调者查 state 和未决项；有交付也不能把 failed/cancelled/interrupted 当成功。delivery 为 null 按需查 conversation_task。路径仅为引用，在本会话目录与权限内独立核验。`);
  }

}
