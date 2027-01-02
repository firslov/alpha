import type { AgentShellCore, ToolDefinition } from 'agent-sh';
import type { TaskIntent } from '../task-routing.js';

export const LOAD_CAPABILITIES = 'load_capabilities';

// Explicit membership: an extension does not opt in just by choosing a prefix.
// Recall, delivery, member assignment/blockers and result lookup stay resident.
const groups = {
  team: ['conversation_list', 'conversation_read', 'conversation_send', 'conversation_send_batch', 'conversation_task', 'conversation_wait',
    'project_management_catalog', 'project_management_create_project', 'project_management_create_members',
    'project_management_update_conversation', 'project_management_detach_conversation', 'project_management_archive_conversation',
    'project_management_delete_conversation', 'project_management_supplement', 'project_management_supplement_status'],
  work: ['project_work_plan', 'project_work_status', 'project_work_brief', 'project_work_dispatch', 'project_work_link',
    'project_work_checkpoint', 'project_work_preflight', 'project_work_run_local', 'project_work_review'],
  agents: ['spawn_agent', 'subagent_custom'],
  workflow: ['workflow_python', 'workflow_debug'],
  web: ['browser_open', 'browser_observe', 'browser_act', 'browser_write', 'browser_upload', 'browser_download', 'browser_screenshot', 'browser_pointer', 'browser_save_screenshot'],
  desktop: ['desktop_apps', 'desktop_windows', 'desktop_start', 'desktop_observe', 'desktop_act', 'desktop_screenshot', 'desktop_pointer', 'desktop_finish'],
  schedule: ['scheduled_task_list', 'scheduled_task_update', 'scheduled_task_delete', 'scheduled_task_create'],
};
type Group = keyof typeof groups;
const keys = Object.keys(groups) as Group[];
const groupOf = new Map(keys.flatMap(key => groups[key].map(name => [name, key] as const)));
const hints: Record<Group, string> = {
  team: 'team: project/member management & conversations; catalog first',
  work: 'work: formal plans, dispatch, acceptance & iterations (includes team)',
  agents: 'agents: spawn/resume & custom roles', workflow: 'workflow: Python & debug',
  web: 'web: built-in browser; respect designated external sessions, never substitute',
  desktop: 'desktop: allowlisted macOS apps, main conversation only', schedule: 'schedule: scheduled tasks',
};
const rules = new Map<string, Group>([
  ['project-management', 'team'], ['project-management-supplements', 'team'], ['project-member-capabilities', 'team'],
  ['project-continuation', 'work'], ['project-work-local', 'work'], ['project-work', 'work'],
  ['browser-automation', 'web'], ['desktop-control', 'desktop'],
]);
type Rule = { name: string; text: string };
type Surface = { getTools(): ToolDefinition[]; registerTool(t: ToolDefinition): void };
const error = (content: string) => ({ isError: true, exitCode: 1, content });

/** Session-local schema visibility, never a second execution or permission path.
 * Append groups until reset. A new request always intersects the live plugin view. */
export class ToolCatalog {
  private loaded = new Set<Group>();
  private enabled = false;
  private offered?: Set<string>;
  private offeredGroups: Group[] = [];
  private rows: Rule[] = [];
  private deferred = new Set<Group>();
  private readonly loader: ToolDefinition;
  private readonly live: () => ToolDefinition[];

  constructor(core: AgentShellCore, agent: Surface, restored: unknown,
    private eligible: () => boolean, private owns: (name: string, text: string) => boolean) {
    if (Array.isArray(restored)) this.add(keys.filter(k => restored.includes(k)));
    this.live = () => core.bus.emitPipe('agent:tools:visible', { tools: agent.getTools() }).tools;
    this.loader = {
      name: LOAD_CAPABILITIES, description: 'Show optional native tool groups.',
      input_schema: { type: 'object', properties: { groups: { type: 'array', items: { type: 'string' } } }, required: ['groups'] },
      modifiesFiles: false,
      execute: async (args, _chunk, ctx) => {
        if (!ctx?.signal || ctx.signal.aborted || !this.offered?.has(LOAD_CAPABILITIES) || !this.eligible())
          return error('Capability loading unavailable.');
        const want = args?.groups;
        if (!Array.isArray(want) || !want.length || want.length > keys.length || new Set(want).size !== want.length ||
            Object.keys(args).length !== 1 || !want.every(k => this.offeredGroups.includes(k)))
          return error('Choose distinct groups from the current list. No tools loaded.');
        const current = this.live().find(t => t.execute === this.loader.execute);
        const remaining = this.remaining(current?.input_schema);
        if (ctx.signal.aborted || !want.every(k => remaining.includes(k))) return error('Tool availability changed. No tools loaded.');
        this.add(want);
        return { exitCode: 0, isError: false, content: `Loaded ${want.join(', ')}. Follow the current instructions and use the newly listed tools directly. No action executed.` };
      },
    };
    agent.registerTool(this.loader);
    // The loader must not be exposed on another provider or in a paused view.
    core.bus.onPipe('agent:tools', view => this.enabled ? view :
      { ...view, tools: view.tools.filter(t => t.execute !== this.loader.execute) });
    core.bus.onPipe('agent:tools:visible', view => {
      if (!this.enabled) return view;
      const tools = view.tools.filter(t => t.execute !== this.loader.execute);
      if (!this.eligible() || tools.length === view.tools.length) return { ...view, tools };
      const available = new Set(tools.map(t => groupOf.get(t.name)));
      const rest = keys.filter(k => available.has(k) && !this.loaded.has(k));
      if (!rest.length) return { ...view, tools };
      const visible = tools.filter(t => !rest.includes(groupOf.get(t.name)!));
      visible.push({ ...this.loader,
        description: `Before using an omitted capability, load its group(s) together, then call the native tools next turn. No authorization or execution. ${rest.map(k => hints[k]).join('; ')}.`,
        input_schema: { type: 'object', additionalProperties: false, required: ['groups'], properties: {
          groups: { type: 'array', minItems: 1, maxItems: rest.length, items: { type: 'string', enum: rest } },
        } },
      });
      return { ...view, tools: visible };
    });
    // The kernel caches system-prompt:build within a turn. Keep that original
    // intact; project its structured extension section anew on each preparation.
    core.bus.onPipe('agent:instructions', view => {
      if (this.enabled) this.rows = view.instructions.filter(r => r.name !== 'recall-guidance');
      return view;
    });
    // Only a real model request fixes the offered set. Budget probes, nested
    // visibility checks and a loader in this same parallel batch cannot change it.
    core.bus.on('llm:request', ({ tools }) => {
      // The API protocol omits `tools` for an empty view. Do not reuse the
      // preceding request's offers when a read pause or plugin hid everything.
      const current = this.enabled && Array.isArray(tools) ? tools : [];
      this.offered = this.enabled ? new Set(current.map(t => t.function?.name)) : undefined;
      this.offeredGroups = this.remaining(current.find(t => t.function?.name === LOAD_CAPABILITIES)?.function.parameters);
    });
    const clear = () => {
      this.enabled = false; this.offered = undefined; this.offeredGroups = []; this.rows = []; this.deferred.clear();
    };
    core.bus.on('agent:processing-done', clear);
    core.bus.on('agent:reset-session', () => { clear(); this.loaded.clear(); });
  }

  private remaining(schema?: ToolDefinition['input_schema']): Group[] {
    const props = schema?.properties as {groups?: {items?: {enum?: unknown}}} | undefined;
    const list = props?.groups?.items?.enum;
    return Array.isArray(list) ? keys.filter(k => list.includes(k)) : [];
  }
  private add(names: Group[]) {
    for (const k of names) {
      this.loaded.add(k);
      if (k === 'work') this.loaded.add('team');
    }
  }
  snapshot() { return this.loaded.size ? keys.filter(k => this.loaded.has(k)) : undefined; }

  // Preload obvious routes before the first model request, never call a tool.
  // Unclassified requests retain the explicit loader; no transcript rescans.
  query(query: string, intent: TaskIntent | undefined, resumeWork: boolean) {
    this.enabled = this.eligible();
    if (!this.enabled) return;
    if (resumeWork || (intent && intent.kind !== 'direct' && (intent.collaboration ||
        (intent.kind === 'iteration' && intent.iterationScope !== 'local')))) this.add(['work']);
    if (intent?.kind === 'iteration' && (intent.debug || intent.calculation)) this.add(['workflow']);
    if (intent?.handoff || /^\[Task notification \//.test(query)) this.add(['team']);
    if (query.length > 8192 || /^\[(?:Cross-conversation message|Task supplement|Compacted conversation|Context checkpoint)/.test(query)) return;
    if (/project_work_|项目工作流|工作流(?:状态|进度|接续)/i.test(query)) this.add(['work']);
    if (/project_management_|conversation_(?:send|read|list|task|wait)|项目成员|项目组|创建项目|团队协作/i.test(query)) this.add(['team']);
    if (/子代理|子智能体|自定义角色|\b(?:spawn_agent|subagent_custom|sub[ -]?agents?)\b/i.test(query)) this.add(['agents']);
    if (/workflow_(?:python|debug)|(?:python|调试)\s*工作流/i.test(query)) this.add(['workflow']);
    if (/browser_|https?:\/\/|浏览器|网页|上网|联网搜|\b(?:browse|browser|website)\b/i.test(query)) this.add(['web']);
    if (/desktop_|桌面(?:控制|操作)|\b(?:safari|desktop control)\b/i.test(query)) this.add(['desktop']);
    if (/scheduled_task_|定时任务|定时提醒|每天.{0,15}提醒|\bschedul(?:e|ed)\b/i.test(query)) this.add(['schedule']);
  }

  prepare(tools: ToolDefinition[]) {
    this.deferred = new Set(this.remaining(tools.find(t => t.execute === this.loader.execute)?.input_schema));
  }

  project(text: string) {
    if (!this.enabled || !this.deferred.size || !this.rows.length) return text;
    const kept = this.rows.filter(r => {
      const group = rules.get(r.name);
      return !group || !this.deferred.has(group) || !this.owns(r.name, r.text);
    });
    if (kept.length === this.rows.length) return text;
    // Never search for individual instructions or parse untrusted delimiters.
    // A modified template, duplicate copy or unknown registration stays intact.
    const section = (rows: Rule[]) => '### Instructions\n' + rows.map(r => r.text).join('\n\n');
    const original = section(this.rows), at = text.indexOf(original);
    if (at < 0 || text.lastIndexOf(original) !== at) return text;
    return text.slice(0, at) + section(kept) + text.slice(at + original.length);
  }

  // findTool() uses the full registry, including tools omitted from the API.
  blocked(name: string, dispatch?: ToolDefinition) {
    if (!this.offered) return;
    const group = groupOf.get(name);
    if (!group && name !== LOAD_CAPABILITIES) return;
    if (!this.offered.has(name)) return error(group && this.offeredGroups.includes(group)
      ? `Not executed. First use ${LOAD_CAPABILITIES} for ${group}, then consult the new tools.`
      : 'Tool not offered on this request. Not executed.');
    // Check both what was advertised and what remains visible after waiting
    // for the model or approval. The loader revalidates its own group list.
    if (group && dispatch && (!this.eligible() || !this.live().some(t => t.name === name && t.execute === dispatch.execute)))
      return error('Tool availability changed. Not executed.');
  }
}
