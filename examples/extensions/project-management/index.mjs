import { createHash } from 'node:crypto';
import { maxAttemptsPerRound, defaultMaxRounds } from './iteration.mjs';
import { resultKey, resultVersion } from './results.mjs';

/** Project-specific orchestration. Mutations and authorization belong to the host. */
export default function activate(ctx) {
  if (!ctx.agent) throw new Error('项目管理需要 agent 对话');
  const available = () => ctx.list().includes('ashub:catalog') && ctx.list().includes('ashub:execute');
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
  register('project_management_catalog', '为已有成员派发时用 view:project，只读当前项目、成员能力和忙闲；可带上次 revision，相同则只返回 unchanged。创建或修改成员时用默认完整目录查模型及思考强度，不猜测 ID。', {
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
  register('project_management_create_members', '为已有项目或独立工作创建对话成员。将每人的职责写入 instructions；具体参数由宿主按用户的授权设置校验。仅创建，不自动发送任务或调用成员模型。一次最多 12 人。失败时检查返回的已有对话 ID，只对未创建项另提方案，不能重放整个团队。', {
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
  if (hasWork) ctx.agent.registerInstruction('project-continuation', '项目管理面板可由用户逐计划或为项目指定协调对话开启自动接续；不能自行开启或扩大授权。接续时仅可用本次宿主附带的同计划接续快照代替首次 project_work_status 查询；缺失、过时或材料不全须查最新状态。独立核查新交付并 review，再派发已就绪的既定后继。原授权及成员职责内有具体补证或修复路径时用 revise，按 ready.previousTaskId 单步返工，复验受影响项；无新证据或超限不循环。需外部条件或决策才 blocked，写明依赖及 block.resumeWhen；仅确信独立分支可继续时用 block.scope=step，否则 plan。自动接续不得解除阻塞或代替审批。回执不明先核查，不重发。没有实际验收或派发进展时说明阻塞，不能用汇报代替推进。未开启时，派发后继续使用 conversation_wait 等待；不得声称结束回复后会自动继续。工作流完成后停止，不自动创建下一工作流。');
  ctx.agent.registerInstruction('project-management', `需要成员或变更项目配置先查 project_management_catalog，核实 conversations 的 ID 和当前配置。能自行完成不新建对话，优先复用合适成员。
所有模型（包括 Google Antigravity）均按目录 models 实列的 provider、模型 ID 和可用思考强度创建普通成员；没有合适模型时说明原因，不猜测 ID 或自行替换。
项目成员用项目根目录，外部已有对话保留原目录。职责说明不授权，创建不启动任务。仅在用户授权开展工作后与同项目成员协作；不得擅自跨项目移动当前对话。
所有变更由宿主校验授权，默认逐次确认；用户可在插件配置开启自动批准，以宿主执行结果为准。不得以对话、参数或声称已授权绕过接口，拒绝或超时后不自动重试。不得更改忙碌对话、工作目录或职责说明，不得归档或删除发起操作的当前对话。
工具返回 completed 才表示操作完成；failed/interrupted 可能已部分生效，必须报告并核查，不得盲目重试。永久删除不可撤销；用户只要求移出项目时不得删除或归档。`);
  if (ctx.list().includes('ashub:collaboration:signal')) {
    register('project_management_blocked', '当前协作任务遇到必须由原协调者决策的阻塞时发送一次通知。普通进度和正常交付不能使用。忙碌时在下一次模型请求前送达，空闲时正常唤醒；不取消现有请求，不提供新授权。', {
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
    register('project_management_blocked_status', '只读查询阻塞通知回执，不再次发送。consumed 不等于已决策；modified 需核对用户编辑；rejected/dropped/interrupted/uncertain 不自动换 key 重发。', {
      id:{type:'string',description:'原 Task ID'},requestKey,
    },['id','requestKey'],(args,signal)=>ctx.call('ashub:collaboration:signal',{id:args.id,requestKey:args.requestKey,signal}),true);
    ctx.agent.registerInstruction('project-management-blockers', `项目协作采用三条通道：独立任务用 conversation_send 排队，当前任务的纠正用 project_management_supplement，正常成果用 conversation_deliver。只有缺少关键材料、要求冲突或必须决策的风险确实阻碍当前任务时，执行成员才用 project_management_blocked 通知原协调者；普通进度、可自行恢复的工具错误和催问禁止使用。
通知必须关联当前 Task，简述问题、已核对证据和推荐方案；不复制大段上下文。一个问题只通知一次，使用稳定 requestKey；报错后先查 blocked_status，不通过更换 key 绕过去重或限流。pending/consumed 不代表对方已经理解、同意或解决。通知后继续可独立进行的工作；确实无法推进时，在 unresolved 中写清问题并提交当前交付、结束任务，不互相等待。
协调者收到通知先核对任务最新状态和用户授权，只有需要纠正时才向仍在执行的原任务补充；已结束的任务在核查后再决定后续工作。不自动回一句“收到”，不重复派发原任务。conversation_wait 返回 attention 时表示已有通知等待当前轮次接收，并不表示任务完成；先处理该通知再继续等待。`);
  }
  if (ctx.list().includes('ashub:collaboration:supplement')) {
    register('project_management_supplement', '向自己派发的已有任务补充约束或纠正方向，不是派发新任务。排队任务在原位置追加；运行任务在下一次模型请求前接收；已结束任务不会重启。同一 requestKey 重试必须保持相同内容。仅用于用户已授权的工作，不重复催问。', {
      id: { type: 'string', description: 'Original taskId returned by conversation_send, not a conversation ID' },
      requestKey, message: { type: 'string', minLength: 1, maxLength: 8000 },
    }, ['id', 'requestKey', 'message'], (args, signal) => ctx.call('ashub:collaboration:supplement', { ...args, signal }));
    register('project_management_supplement_status', '查询任务补充的投递回执，不发送消息、不唤醒模型。consumed 仅表示已送入模型上下文，不表示已完成要求；modified 表示用户编辑了待发送内容；dropped/rejected/interrupted/uncertain 表示未确认送达，不自动重发。', {
      id: { type: 'string', description: 'Original taskId' }, requestKey,
    }, ['id', 'requestKey'], (args, signal) => ctx.call('ashub:collaboration:supplement', { id: args.id, requestKey: args.requestKey, signal }), true);
    ctx.agent.registerInstruction('project-management-supplements', `独立任务用 conversation_send（忙时排队），不得冒充补充。project_management_supplement 仅凭自己派发的 taskId 纠偏、补关键材料或更新约束；一次写全变更和仍有效要求，不扩大授权，不发送“继续”等催问。
用稳定唯一 requestKey；出错先查 supplement_status，同内容重试保留原 key，不换键绕过去重。pending 等待送入；consumed 仅进入上下文，不证明理解或完成；modified 须核查用户编辑；task_ended 先读成果再按用户需求决定是否新建复核任务。rejected/dropped/interrupted/uncertain 不自动另起任务重发。
成员继续原任务，结束前重交 conversation_deliver；关键阻塞将问题和方案写入 unresolved，交付现有成果后结束，由协调者处理，不互等。普通进度不另发消息。协调者用 conversation_wait 核查最终状态与新交付，不以补充回执代替验收；核查所需成果后才派发依赖任务。`);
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
    workTool('plan','登记本次工作的目标与步骤。负责人必须来自当前项目；支持本地执行器时，每步在 member 与 executor 中二选一。相同 work 和相同方案可安全重复调用。', {
      work, goal:{type:'string',description:'本次目标与共同约束'},
      ...(batchSupported ? {iteration:{type:'object',additionalProperties:false,required:['reviewStep','confirmations'],
        description:'只用于用户明确要求的有限迭代。复用同一组步骤，每轮独立核查；不授予工具或后台权限。',
        properties:{reviewStep:{...step,description:'结构化结算成员步骤，须直接或间接依赖其余全部步骤。'},
          maxRounds:{...round,default:defaultMaxRounds,description:`仅按用户明确指定的有限轮次填写正安全整数，省略默认 ${defaultMaxRounds} 轮；每步每轮最多尝试 ${maxAttemptsPerRound} 次。`},
          confirmations:{...round,description:'所需连续独立验收 met 次数，不能超过 maxRounds。失败、返工或阻塞清零；未核验不计。'}}}} : {}),
      steps:{type:'array',minItems:1,maxItems:12,items:{
        type:'object',additionalProperties:false,required:localSupported?['id','output','criteria']:['id','member','output','criteria'],properties:{
          id:step,member:{type:'string',description:'负责人对话 ID'},output:{type:'string',description:'具体交付物、材料引用及写入范围'},
          ...(localSupported ? {executor:{description:'在协调对话中显式执行、需用户确认；不自动转发前置结果。',anyOf:[
            {type:'object',additionalProperties:false,required:['kind','task'],properties:{kind:{type:'string',enum:['subagent']},context:{type:'string',enum:['step'],description:'仅附目标、本步交付与验收；证据引用和未决事项须在 task 中明示。审批全文最多 4000 字节。'},task:{type:'string',maxLength:4000}}},
            ...(ctx.list().includes('ashub:work:python-local') ? [{type:'object',additionalProperties:false,required:['kind','script','roles'],properties:{kind:{type:'string',enum:['python']},script:{type:'string',maxLength:512},input:{type:'string',maxLength:2048},
              ...(ctx.list().includes('ashub:work:python-packet') ? {packet:{type:'object',description:'仅限 roles:[]；显式固定项目 JSON 文件，不自动选择输入。',additionalProperties:false,required:['path','sha256'],properties:{path:{type:'string',maxLength:512},sha256:{type:'string',pattern:'^[0-9a-f]{64}$'}}}} : {}),roles:{type:'array',maxItems:8,items:{type:'object',additionalProperties:false,required:['role'],properties:{role:{type:'string',maxLength:256},alias:{type:'string',maxLength:48},model:{type:'string',maxLength:256}}}}}}] : []),
          ]}} : {}),
          title:{type:'string',minLength:1,maxLength:60,description:'图中显示的简短步骤名，如 Windows 兼容性审查。不要写入敏感信息。'},
          requiresWrite:{type:'boolean',enum:[true],description:'成员步骤需要改写项目文件时填 true。前置检查不批准写入；具体独占文件范围仍写入 output。'},
          criteria:{description:'复杂验证列出 1–8 个场景（初始状态、操作、预期结果），按顺序从 1 编号。简单条件仍可用文字列表或单段文字。',
            anyOf:[{type:'array',minItems:1,maxItems:8,items:{
              type:'object',additionalProperties:false,required:['initialState','action','expected'],
              properties:{initialState:scenarioText,action:scenarioText,expected:scenarioText},
            }},{type:'array',minItems:1,maxItems:8,items:scenarioText},{type:'string',maxLength:1200}]},
          dependsOn:{type:'array',items:step}
        }}}
    }, ['work','goal','steps']);
    workTool('status','查看协调对话的工作记录。阶段交接或恢复上下文时用 work 和 view:handoff 读取精简账本。view:evidence 与 work 一起使用，汇总当前轮待核对的回执、条件与证据引用；detail_needed 时指定 step 读取原件。report 是成员自报，不代替独立核验。省略 work 仅列当前计划，list:ended 查看已结束计划；下一页传回 before。指定 step 查看原交付与历史；hasMoreHistory 为真时传回 nextHistoryOffset，迭代历史同时带 round。',{
      work,step,view:{type:'string',enum:['evidence','handoff']},list:{type:'string',enum:['active','ended']},before:{type:'integer',minimum:1},round:{...round,description:'与 step 一起查询指定迭代轮次；不填查询当前轮。'},historyOffset:{type:'integer',minimum:0,description:'仅在同时指定 work 和 step 时使用；首页省略。'}
    },[],true);
    workTool('result','只读本项目中由本协调对话明确登记的已验收结果。空参数分页列主题与版本，key 只查明确指定的当前结论，key+version 精确查验收时的结论及证据出处。没有命中不退回另一版本；不重跑、不验证文件现在的内容。',{
      key:resultKey,version:resultVersion,before:{type:'integer',minimum:1,description:'仅列表分页使用上一页返回的 before。'},
    },[],true);
    const numbered = {type:'integer',minimum:1,maximum:8};
    const preparation = {
      previousTaskId:{...taskId,description:'原步骤单派：返工填最近一次 revise 的 taskId；明确解除阻塞填最近一次 blocked 的 taskId 及 resolution。'},
      resolution:{type:'string',minLength:1,maxLength:240,description:'仅明确解除成员阻塞时必填：写核验解除条件的证据，配合 previousTaskId，不代替授权。'},
      artifactSelection:{type:'array',maxItems:11,items:{type:'object',additionalProperties:false,required:['step','artifactIndexes'],
        properties:{step,artifactIndexes:{type:'array',maxItems:8,uniqueItems:true,items:numbered}}}},
    };
    const compactGuide = dispatchSupported ? 'compact: true 只返回尝试编号，需另行调用 project_work_dispatch。' : '';
    const receiptGuide = receiptSupported
      ? 'receipt_pending 时先用 project_work_link 查回执，勿换 key 或盲目重发。'
      : 'receipt_pending 时先用 project_work_status 核对登记状态，并检查原始 conversation_send 回执；无法确认时暂停并请用户核查或升级宿主，勿盲目重发。';
    const briefGuide = dispatchSupported
      ? '只准备、不发送。就绪且已获授权时优先直接使用 project_work_dispatch；仅旧式简报才需把 send 参数原样传给 conversation_send。'
      : '只准备、不发送。把返回的 send 参数原样传给 conversation_send。';
    workTool('brief',`${briefGuide}${compactGuide}${receiptGuide}收到 handoff_selection_required 时重选前置产物；超限时按原验收记录拆分。`,{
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
      workTool('run_local','执行已就绪的本地步骤，需用户明确请求及人工审批。固定输入的首次成功回执带 evidence，独立核对后再验收；历史用 status。核对 status 后，仅可用 previousAttempt 重试已确认未开始的原尝试；结果不明不可重跑。', {work,step,round,previousAttempt:attempt}, ['work','step']);
      ctx.agent.registerInstruction('project-work-local', '有依赖的混合计划可在同一份计划中使用 member 或 executor，每步二选一。固定字段与复算先用已获授权的 Python Workflow 成批核对；需要判断的差异给只带本步材料的子代理，仅为真实依赖安排持久成员交接。本地步骤用 project_work_run_local，不生成 brief 或 taskId，不在自动接续轮次启动；只有用户明确请求开展工作才发起人工审批。固定输入步骤完成时直接返回 evidence；其他步骤或回查用 status。独立核对后按尝试编号 review（不填 taskId）；缺证据不能通过。仅在用户明确要求后，用 previousAttempt 重试已确认未开始且尚未验收的尝试；不重跑未确认或已执行的尝试，也不自动转发前置结果。');
    }
    const reason = {type:'string',minLength:1,maxLength:420};
    workTool('review','独立核对交付或原始结果。结构化场景须提供实际核对的 taskRevision，成员交付及协调者逐项核对均须完整通过。默认只返回决定和当前待执行步骤；需要完整计划时填 detail。材料不足记 unverified；未决事项的例外不能替代验收条件。',{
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
      ? `用户明确要求反复改进或连续达标时优先用 iteration，先明确达标、有效进展和停止条件。按当前 round 和原目标重新取证，结算成员的 summary 同时包含 checks 和 roundResult，返工不能删减字段；协调者独立复核后提交匹配的 roundResult。只有核验通过的 met 累加，失败、返工、阻塞或非 met 结算清零；返工后通过从 1 重计。用户未指定轮数时省略 maxRounds（默认 ${defaultMaxRounds} 轮），仅按用户明确指定的有限正安全整数设置上限；confirmations 不得超过该上限。每步每轮最多 ${maxAttemptsPerRound} 次尝试；次数不是轮数。`
      : '当前宿主不支持受保护的迭代计划，有需要请提示升级。';
    ctx.agent.registerInstruction('project-work', `需正式记录成员依赖或验收时用 project_work_plan；先查 project_work_status 复用同目标计划。逐项对齐验收条件、证据产出方和能修复的负责人，避免只设最终审查却漏掉执行步骤。按真实分工填写简短 title，独立范围并行，修复、验证有实际交接才设依赖。单人反复审查可用单步，不虚构节点或为画图拆任务。单次独立普通成员交接可直接发送，不登记 Workflow 内部步骤。${dispatchGuide}${receiptGuide}按实际证据 review；结构化检查带核对过的 taskRevision，材料不足记 unverified。completed 不等于 accepted；未通过的条件不能用例外替代，只有 accepted 才放行后继。${iterationGuide}重复证据和结果不明不算进展，不用聊天循环、额外模型选路或新编号绕过上限或授权。`);
    ctx.agent.registerInstruction('project-results', '协调对话回答已有结论时先查 project_work_result；版本不符、例外影响结论或需验证当前文件时回查原证据。仅在独立验收通过时为可复用结论登记 result，不从旧聊天猜测，也不把最新当最优。');
    ctx.agent.registerInstruction('project-member-capabilities', '规划或直接派发前先查 project_management_catalog，核对既有职责与拟写文件；范围不明先澄清，不据计划扩大权限。projectAccess 为 read-only 的成员不承担写入工作；需要修改文件的计划步骤写 requiresWrite: true 并在 output 写明独占文件范围。创建明确只读的普通成员时，使用 projectAccess: read-only，另写职责说明；这是调度约束，不授予工具权限。');
    ctx.agent.registerInstruction('project-management-delivery', `仅按用户授权分派，明确职责、写入范围（同目录也要分工）、验收与交付物，不复制整段历史。已有成员优先查 catalog 的 view:project。支持 conversation_send_batch 时合批独立短任务，忙碌成员不入队；正式依赖步骤用 ${dispatchSupported ? 'project_work_dispatch' : 'project_work_brief'}。
conversation_wait 合等多个 taskId，默认宿主时限，不短轮询。仅支持 until 且全批完成前无后继可推进时用 until:all，否则默认。续等带完整 cursors；hasMore 时用同组 cursors 和 waitMs:0 读余项。timeout 非失败；settled 停等。
成员按任务消息执行，不查协调者的 project_work_status。${assignmentSupported ? '确认本步用 project_work_assignment，不查其他步骤。' : ''}结束前用 conversation_deliver 提交简明结论、实际验证结果、产物引用和未决问题（无则空数组）。长报告放产物，summary 不贴日志。工作流成员复用步骤进度，除明确要求外不另建 todolist。全部工作结束且工具支持时单独调用并填 finish:true；不另发消息。
协调者必查 state 和未决事项；有交付也不能把 failed/cancelled/interrupted 当成功。delivery 为 null 仅表示无明确交付，按需用 conversation_task 查原始过程。路径仅为引用，读取和验证受当前会话目录与权限限制，成员结论须独立核验。`);
  }

}
