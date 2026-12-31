import { randomBytes } from 'node:crypto';
import type { AgentShellCore, ToolDefinition, runSubagent } from 'agent-sh';
import type { ExtensionContext } from 'agent-sh/types';
import type { TaskMessage, TaskSnapshot } from 'agent-sh/agent';

export interface NativeRole {
  name: string; description: string; systemPrompt: string; tools?: string[];
  maxIterations?: number; thinking?: string;
}
export interface NativeSpec {
  agent?: string; task: string; resume?: string; tools?: string[];
  model?: string; system?: string; thinking?: string; fast?: boolean; maxSteps?: number;
  schema?: ToolDefinition['input_schema']; // Host-only; never accepted in spawn_agent input.
}
export type NativeRun = typeof runSubagent;
export type LiveTask = TaskSnapshot & {epoch: string; pendingSteers: number; undelivered: number};
export interface NativeTasks {
  epoch: string;
  list(): LiveTask[];
  command(input: string): string;
}
interface Hooks {
  tasksReady(tasks: NativeTasks): void;
  taskChanged(task: LiveTask): void;
  bind(spec: NativeSpec, id: string, role?: NativeRole, prior?: unknown): void;
  check(spec: NativeSpec, continueRun: boolean): void;
  withPolicy<T>(signal: AbortSignal | undefined, specs: NativeSpec[], execute: (scope: AbortSignal) => Promise<T>): Promise<T>;
  invoke(run: NativeRun, spec: NativeSpec, nextId: () => string, options: Parameters<NativeRun>[0] & {reportActivity: (tool: string) => void; nativeTaskId: string}): Promise<string>;
  capacity(spec: NativeSpec): {provider?: string; model?: string};
  retainedId(spec: NativeSpec): string | undefined;
  failed(error: unknown): void;
  accept(value: unknown, signal: AbortSignal): string | null;
}

// Compatibility for host callers of subagent:run, not additional model-facing roles.
export const nativeRole = (type?: string) => type === 'implement' ? 'worker' : type === 'review' ? 'reviewer' : type;
const specKeys = new Set(['task', 'tools', 'agent', 'resume', 'thinking', 'fast']);
function validate(specs: NativeSpec[]) {
  if (specs.length > 16) throw Error('At most 16 parallel tasks.');
  const resumes = new Set<string>();
  for (const spec of specs) {
    if (!spec || typeof spec !== 'object' || Array.isArray(spec) || Object.keys(spec).some(k => !specKeys.has(k)) ||
        (spec.tools !== undefined && (!Array.isArray(spec.tools) || spec.tools.some(t => typeof t !== 'string'))) ||
        (spec.agent !== undefined && typeof spec.agent !== 'string') ||
        (spec.task !== undefined && typeof spec.task !== 'string') ||
        (spec.thinking !== undefined && (typeof spec.thinking !== 'string' || !/^[a-zA-Z0-9_.-]{1,64}$/.test(spec.thinking))) ||
        (spec.fast !== undefined && typeof spec.fast !== 'boolean') ||
        (spec.resume !== undefined && (typeof spec.resume !== 'string' || !spec.resume || spec.tools || spec.agent ||
          spec.thinking !== undefined || spec.fast !== undefined))) throw Error('Invalid spawn_agent task.');
    if (spec.resume && resumes.has(spec.resume)) throw Error('Cannot resume one child twice in a batch.');
    if (spec.resume) resumes.add(spec.resume);
  }
}

declare module 'agent-sh/event-bus' {
  interface BusEvents { 'alpha:steer-consumed': {id: string; count: number} }
}
const taskHandlers = new Set(['agent:task-transcript', 'agent:task-cancel', 'agent:task-steer']);
const taskUsage = '/tasks [list] | /tasks transcript <id> | /tasks cancel <id> | /tasks steer <id> <text>';

function installTaskCommand(ctx: ExtensionContext, epoch: string, hooks: Hooks) {
  // TaskStore restarts at t1 for each bridge. Never apply a stale client control
  // to a new instance or keep copies of the instruction/transcript here.
  const active = new Map<string, LiveTask>();
  const recent = new Map<string, LiveTask>();
  const list = () => [...active.values(), ...[...recent.values()].reverse()];
  let revision = 0;
  const publish = (task: TaskSnapshot, pending = active.get(task.id)?.pendingSteers ?? 0) => {
    const live = task.status === 'queued' || task.status === 'running';
    const row = {...task, epoch, revision: ++revision, pendingSteers: live ? pending : 0, undelivered: live ? 0 : pending};
    if (live) active.set(task.id, row);
    else {
      active.delete(task.id);
      recent.set(task.id, row);
      if (recent.size > 40) recent.delete(recent.keys().next().value!);
    }
    hooks.taskChanged(row);
  };
  ctx.bus.on('agent:task-update', task => publish(task));
  ctx.bus.on('alpha:steer-consumed', ({id, count}: {id: string; count: number}) => {
    const row = active.get(id);
    if (row && count > 0) publish(row, Math.max(0, row.pendingSteers - count));
  });
  function command(input: string): string {
    const info = (message: string) => message;
    const error = (message: string): never => { throw Error(message); };
    const args = input.trim();
    if (!args || args === 'list') {
      const rows = list().map(t =>
        `${t.id} · ${t.status}${t.background ? ' (background)' : ''} · ${t.label} · ${t.tokens} tokens${t.activity ? ` · ${t.activity.slice(0, 160)}` : ''}` +
        (t.undelivered ? ` · ${t.undelivered} steer(s) not consumed` : t.pendingSteers ? ` · ${t.pendingSteers} steer(s) pending` : ''));
      return info(rows.length ? [...rows, taskUsage].join('\n') : 'No tasks in this conversation.');
    }
    const match = /^(transcript|cancel|steer)\s+(t[1-9]\d*)(?:\s+([\s\S]+))?$/.exec(args);
    if (!match || (match[1] === 'steer') !== !!match[3]) return error(taskUsage);
    const [, action, id, text] = match;
    if (!active.has(id) && !recent.has(id)) return error(`Unknown task: ${id}`);
    if (action === 'transcript') {
      const messages = ctx.call('agent:task-transcript', id) as TaskMessage[] | undefined;
      if (!messages) return error(`Transcript no longer available for ${id}.`);
      // Bound the UI frame separately from TaskStore's per-message limits.
      const lines = messages.map(m => {
        const calls = m.toolCalls?.map(c => c.name).join(', ');
        return `${m.toolName || m.role}${m.isError ? ' (error)' : ''}: ${m.content}${calls ? ` [${calls}]` : ''}`;
      }).join('\n');
      return info(`${id} transcript\n${lines.length > 16000 ? '…\n' + lines.slice(-16000) : lines || '(no messages yet)'}`);
    }
    const accepted = action === 'cancel' ? ctx.call('agent:task-cancel', id) : ctx.call('agent:task-steer', id, text);
    if (!accepted) return error(`Task ${id} is not running.`);
    const row = active.get(id);
    if (action === 'steer' && row) publish(row, row.pendingSteers + 1);
    return action === 'cancel' ? `Cancellation requested for ${id}.` : `Steering queued for ${id}. Not consumed yet.`;
  }
  hooks.tasksReady({epoch, list, command});
  ctx.registerCommand('/tasks', taskUsage, input => {
    try { ctx.bus.emit('ui:info', {message: command(input)}); }
    catch (e) { ctx.bus.emit('ui:error', {message: e instanceof Error ? e.message : String(e)}); }
  });
}

// Only expose the reviewed desktop surface. In particular, the CLI's
// workflow:run-file and /workflow trust are not plugin or model capabilities.
export async function installNativeAgents(core: AgentShellCore, ctx: ExtensionContext,
  agent: {getTools(): ToolDefinition[]; registerTool(tool: ToolDefinition): void}, hooks: Hooks) {
  const entry = '../native-subagents/index.js';
  const {default: activate} = await import(entry);
  const namespace = randomBytes(6).readUIntBE(0, 6).toString().padStart(15, '0');
  const settings = ctx.getExtensionSettings('subagents', {maxConcurrency: 10, globalConcurrency: {}, concurrency: {}});
  const limit = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? Math.min(n, 10) : 10;
  const pools = (value: unknown) => Object.fromEntries(Object.entries(value && typeof value === 'object' ? value : {})
    .filter(([,n]) => typeof n === 'number' && Number.isSafeInteger(n) && n > 0).map(([k,n]) => [k, limit(n)]));
  const config = {base: '.', concurrency: {default: limit(settings.maxConcurrency), ...pools(settings.concurrency)}, retry: {windowMin: 0}};
  let spawn: ToolDefinition | undefined;
  const surface = Object.create(agent);
  surface.registerInstruction = surface.registerSkill = () => {}; // alpha owns the prompt and skill inventory.
  surface.registerTool = (tool: ToolDefinition) => {
    if (tool.name !== 'spawn_agent') return;
    if (agent.getTools().some(t => t.name === tool.name)) throw Error('Reserved tool: spawn_agent');
    spawn = tool;
    const selection = {
      thinking: { type: 'string', description: 'New task only: explicit effort supported by the current model, e.g. low. Omit to inherit.' },
      fast: { type: 'boolean', description: 'New task only: Codex priority for this run, only when explicitly requested by the user. Approval per batch unless remembered for this conversation. Resumes use standard speed.' },
    };
    const props = tool.input_schema.properties as Record<string, { items?: { properties: object } }>;
    Object.assign(props, selection);
    Object.assign(props.tasks!.items!.properties, selection);
    const execute = tool.execute.bind(tool);
    tool.execute = async (args, chunk, context) => {
      try {
        if (args.background !== undefined && typeof args.background !== 'boolean') throw Error('Invalid background flag.');
        if (args.tasks !== undefined) {
          if (!Array.isArray(args.tasks) || !args.tasks.length || Object.keys(args).some(k => k !== 'background' && k !== 'tasks')) throw Error('Use either tasks or a single task.');
          // The native extension retains spec objects. Never attach authority to
          // the caller's input, which is also used for tool logs and replay.
          args = { ...args, tasks: args.tasks.map(spec => ({...spec})) };
        } else {
          const {background: _, ...single} = args;
          validate([single as unknown as NativeSpec]);
          // Upstream reconstructs single specs with only its original keys.
          if (single.thinking !== undefined || single.fast !== undefined)
            args = { tasks: [single], background: args.background };
        }
        context?.signal?.throwIfAborted();
        return await execute(args, chunk, context);
      } catch (error) { return {content: String(error), exitCode: 1, isError: true}; }
    };
    agent.registerTool(tool);
  };
  // Schema advice depends only on the five packaged definitions, not on cwd.
  surface.adviseToolSchema = (name: string, advice: (next: () => ToolDefinition) => ToolDefinition) => {
    if (spawn && name === spawn.name) { const tool = spawn; tool.description = advice(() => tool).description; }
  };
  let preview: ((req: Record<string, unknown>) => Promise<{content: string; isError: boolean}>) | undefined;
  const embed = Object.assign(Object.create(ctx), {
    agent: surface,
    list: () => [...ctx.list(), 'run:config'],
    define: (name: string, fn: Parameters<ExtensionContext['define']>[1]) => {
      if (name === 'workflow:run-file') preview = fn;
      else if (taskHandlers.has(name)) ctx.define(name, fn);
    },
    call: (name: string, ...args: unknown[]) => name === 'run:config' ? config : ctx.call(name, ...args),
    getExtensionSettings: (_: string, defaults: object) => ({ ...defaults, backgroundWake: false, globalConcurrency: pools(settings.globalConcurrency) }),
    registerCommand: (name: string, desc: string, handler: (input: string) => void) => {
      if (name === 'agents') ctx.registerCommand('/agents', desc, handler);
    },
  });
  activate(embed, { ...hooks, validate, namespace: (id: string) => `s${namespace}${id.slice(1)}`,
    roles(agents: Map<string, NativeRole>) {
      for (const [name, role] of agents) {
        // A shell is not a read-only tool, even for the upstream reviewer.
        if (name === 'worker') {
          role.description = 'Authorized execution, tests and batch calculations. Limit scope; shell is NOT read-only. For conversation_* include explicit tools.';
          role.systemPrompt += '\nFor authorized batch calculations use one bounded local program on the given inputs. Respect read-only instructions, avoid side effects and return compact verified results. If required tools are unavailable, report the blocker instead of manual bulk calculation.';
          continue;
        }
        role.tools = (role.tools ?? []).filter(t => ['read_file','ls','grep','glob'].includes(t));
        role.description = ({
          explore: 'Locate files and extract facts', plan: 'Plan implementation from local evidence',
          reviewer: 'Static review of local files or supplied diffs', research: 'Research local documents with citations',
        } as Record<string,string>)[name] + ' (local inspection only; no shell, programs or bulk computation)';
        // Upstream prompts assume access to bash/git, removed by this host.
        role.systemPrompt = role.systemPrompt.replace(/ For code changes in a git repository, start from `git diff` \/ `git show` via bash\.| Use bash only for read-only inspection\.|; use bash only for read-only commands \(like git\)/g, '') +
          '\nLocal inspection only. If the task needs execution, unavailable tools or bulk arithmetic, immediately return BLOCKED with the missing capability and any findings. Do not emulate programs by repeated searches or mental arithmetic.';
      }
      if (agents.size !== 5) throw Error('Incomplete agent-sh role catalog');
      return agents;
    },
  });
  if (!spawn || !preview || ![...taskHandlers].every(name => ctx.hasBase(name))) throw Error('Incomplete agent-sh subagent installation');
  installTaskCommand(ctx, namespace, hooks);
  const jobs = agent.getTools().find(t => t.name === 'jobs');
  if (!jobs) throw Error('Missing native background jobs tool');
  ctx.registerCommand('/jobs', 'List jobs, /jobs output <id> or /jobs cancel <id>', async input => {
    const match = /^(?:list|(output|cancel)\s+([1-9]\d*))?$/.exec(input.trim());
    if (!match) return void core.bus.emit('ui:error', { message: 'Use /jobs, /jobs output <id> or /jobs cancel <id>.' });
    const result = await jobs.execute(match[1] ? { action: match[1], id: Number(match[2]) } : {action: 'list'});
    core.bus.emit(result.isError ? 'ui:error' : 'ui:info', {message: String(result.content)});
  });
  ctx.registerCommand('/background', 'Move running tools into jobs', input => {
    const id = input.trim();
    core.bus.emit('agent:tool-detach', id ? {toolCallId: id} : {});
  });
  const dryRun = preview;
  ctx.registerCommand('/workflow', 'Preview a bundled workflow: /workflow dry-run review-loop|research [args]', async input => {
    const match = /^dry-run\s+(review-loop|research)(?:\s+(.{1,1024}))?$/.exec(input.trim());
    if (!match) return void core.bus.emit('ui:info', {message: 'Use /workflow dry-run review-loop or /workflow dry-run research --question "...".'});
    const file = `../native-subagents/${match[1]}.js`;
    const progress: string[] = [];
    const result = await dryRun({file: `${match[1]}.js`, module: await import(file), args: match[2] || '', dryRun: true,
      signal: AbortSignal.timeout(5000), progress: (line: string) => progress.push(line)});
    core.bus.emit(result.isError ? 'ui:error' : 'ui:info', {message: ['Dry run · 0 model calls', ...progress, result.content].join('\n')});
  });
  return spawn as ToolDefinition;
}
