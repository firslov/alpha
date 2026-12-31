import path from 'node:path';
import { canAutoApprovePlugin, withPluginIdentity } from './plugin-approvals.js';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ensureTsSupport } from 'agent-sh/extension-loader';
import type { AgentShellCore } from 'agent-sh';
import { pluginDataDirectory } from './extensions/data-directory.js';
import { pluginCatalog, pluginHost, readPluginSettings, type PluginStatus } from './plugins.js';
type Context = ReturnType<AgentShellCore['extensionContext']>;
type Tool = Parameters<NonNullable<Context['agent']>['registerTool']>[0];
// Optional, per-tool planner. No client, endpoint, credentials, chat history or
// executable tools cross the host boundary.
export type DesktopPlanner = (selection:string, lifetime:AbortSignal, instruction:string) =>
  (context:string, signal:AbortSignal, delta:(text:string)=>void) => Promise<void>;
export type RequestDesktopApproval = (request: {
  application: string; description: string; signal: AbortSignal; remember(): void;
}) => Promise<boolean>;

type Register = (...args: any[]) => () => void;
const registrations = new WeakMap<Context, Map<string, Register>>();
const providerHookKeys = ['reasoningParams', 'cacheTokens', 'requestHeaders'] as const;
type ProviderHookKey = typeof providerHookKeys[number];
type ProviderOptions = Parameters<NonNullable<Context['agent']>['providers']['configure']>[1];
type HookEntry = { value: unknown; previous?: HookEntry; released: boolean };
const providerConfigurations = new WeakMap<Context, (id: string, options: ProviderOptions) => () => void>();

function prepareProviderConfigurations(ctx: Context) {
  const ready = providerConfigurations.get(ctx);
  if (ready) return ready;
  const active = new Map<string, Map<ProviderHookKey, HookEntry>>();
  const internalEvents = new WeakSet<object>();
  // Observe before activateAgent: native providers configure their hooks inside
  // activation, before ctx.agent is available to the registration wrapper.
  ctx.bus.on('provider:configure', payload => {
    if (internalEvents.has(payload)) return;
    let entries = active.get(payload.id);
    if (!entries) { entries = new Map(); active.set(payload.id, entries); }
    for (const key of providerHookKeys) {
      if (payload[key] !== undefined) entries.set(key, { value: payload[key], released: false });
    }
  });
  const emit = (payload: Record<string, unknown> & { id: string }) => {
    internalEvents.add(payload);
    try { ctx.bus.emit('provider:configure', payload as any); }
    finally { internalEvents.delete(payload); }
  };
  const configure = (id: string, options: ProviderOptions) => {
    let entries = active.get(id);
    if (!entries) { entries = new Map(); active.set(id, entries); }
    const owned = new Map<ProviderHookKey, HookEntry>();
    for (const key of providerHookKeys) {
      if (options[key] === undefined) continue;
      const entry = { value: options[key], previous: entries.get(key), released: false };
      entries.set(key, entry); owned.set(key, entry);
    }
    emit({ id, ...options });
    return () => {
      const restore: Record<string, unknown> & { id: string } = { id };
      for (const [key, entry] of owned) {
        if (entry.released) continue;
        entry.released = true;
        if (entries.get(key) !== entry) continue;
        let previous = entry.previous;
        while (previous?.released) previous = previous.previous;
        if (previous) entries.set(key, previous); else entries.delete(key);
        // The kernel ignores undefined updates; null clears an optional hook
        // and restores its default via the kernel's nullish/falsy fallback.
        restore[key] = previous?.value ?? null;
      }
      if (Object.keys(restore).length > 1) emit(restore);
    };
  };
  providerConfigurations.set(ctx, configure);
  return configure;
}

/** Call before activateAgent, then again before built-in extensions so rollback retains raw arguments,
 * rather than snapshotting values that already include instruction/skill advice. */
export function preparePluginRegistrations(ctx: Context): Map<string, Register> {
  prepareProviderConfigurations(ctx);
  const ready = registrations.get(ctx);
  if (ready) return ready;
  const methods = new Map<string, Register>();
  if (!ctx.agent) return methods;
  registrations.set(ctx, methods);
  for (const [target, add, remove, field] of [
    [ctx.agent, 'registerTool', 'unregisterTool', 'name'],
    [ctx.agent, 'registerInstruction', 'removeInstruction', ''],
    [ctx.agent, 'registerSkill', 'removeSkill', ''],
    [ctx.agent.providers, 'register', 'unregister', 'id'],
  ] as const) {
    const surface = target as any;
    const rawAdd = surface[add].bind(target), rawRemove = surface[remove].bind(target);
    type Entry = { args: any[]; previous?: Entry; released: boolean; bases?: Array<() => void> };
    const releaseBases = (entry: Entry) => {
      for (const off of entry.bases?.splice(0).reverse() ?? []) off();
    };
    const retire = (entry?: Entry) => {
      while (entry) {
        entry.released = true;
        releaseBases(entry);
        entry = entry.previous;
      }
    };
    const active = new Map<string, Entry>();
    // The native instruction/skill register methods remove their previous
    // contribution through the public method before replacing it.
    const removesDuringRegister = add === 'registerInstruction' || add === 'registerSkill';
    let replacing: string | undefined;
    const replaceRaw = (key: string, entry: Entry) => {
      if (add === 'register') return rawAdd(...entry.args);
      const outer = replacing, define: HostDefine = ctx.define;
      if (removesDuringRegister) replacing = key;
      // The synchronous surface drops define disposers and removes only pipe
      // contributions. On rollback restore just the pipe: the original bases
      // are still in their native positions, possibly below newer definitions.
      const replay = !!entry.bases?.length;
      const base = add === 'registerTool' ? `tool:${key}`
        : add === 'registerInstruction' ? `instruction:${key}` : `skill:${key}:view`;
      ctx.define = (name, fn) => {
        if (name !== base && !(add === 'registerTool' && name === `${base}:schema`)) return define(name, fn);
        if (replay) return;
        const off = define(name, fn);
        if (typeof off === 'function') (entry.bases ??= []).push(off);
      };
      try { rawAdd(...entry.args); }
      finally { ctx.define = define; replacing = outer; }
    };
    // activateAgent registers native providers before this wrapper can attach.
    // Their pipe contributions are raw registrations (unlike advised tool,
    // instruction and skill views), so retain them as the initial baseline.
    if (add === 'register') {
      for (const provider of ctx.bus.emitPipe('agent:providers', { providers: [] }).providers) {
        active.set(provider.id, { args: [provider], released: false });
      }
    }
    const register = (args: any[], owned: boolean): (() => void) => {
      const key = field ? args[0][field] : args[0];
      const prior = active.get(key);
      const entry: Entry = { args, previous: owned ? prior : undefined, released: false };
      active.set(key, entry);
      try { replaceRaw(key, entry); }
      catch (e) {
        releaseBases(entry);
        if (active.get(key) === entry) {
          // Rejection is not a replacement, including for host registrations.
          if (prior) active.set(key, prior); else active.delete(key);
        }
        throw e;
      }
      if (!owned) retire(prior);
      return () => {
        if (entry.released) return;
        entry.released = true;
        releaseBases(entry);
        if (active.get(key) !== entry) return;
        let previous = entry.previous;
        while (previous?.released) previous = previous.previous;
        if (previous) {
          active.set(key, previous);
          replaceRaw(key, previous);
        } else {
          active.delete(key);
          rawRemove(key);
        }
      };
    };
    methods.set(add, (...args) => register(args, true));
    surface[add] = (...args: any[]) => {
      // Host updates replace the baseline; only plugin overrides are reversible.
      const release = register(args, false);
      // Only provider registration exposes a disposer in the kernel API.
      return add === 'register' ? release : undefined;
    };
    surface[remove] = (key: string) => {
      if (key !== replacing) {
        retire(active.get(key));
        active.delete(key);
      }
      rawRemove(key);
    };
  }
  return methods;
}

type Handler = Parameters<Context['define']>[1];
type ScopedDefine = (name: string, fn: Handler) => () => void;

/** Compatibility adapter. The kernel owns base stacking and advice order. */
export function prepareScopedHandlers(registry: AgentShellCore['handlers']): ScopedDefine {
  return (name, handler) => registry.define(name, handler);
}

// agent-sh 0.17 forwards HandlerRegistry.define's disposer from the host
// context, although ExtensionContext declares the plugin-facing return as void.
type HostDefine = (name: string, fn: Handler) => void | (() => void);

/** Registrations belong to this activation, never to a process-global plugin name. */
export function pluginScope(ctx: Context, defineOwned?: ScopedDefine) {
  let disposed = false, disposing = false;
  const cleanups: Array<() => void> = [];
  const remember = (fn: () => void) => { if (disposed) fn(); else cleanups.push(fn); };
  const guard = (fn: (...args: any[]) => any) => (...args: any[]) => {
    if (disposed && !disposing) throw new Error('Plugin activation has ended');
    return fn(...args);
  };
  const tracked = (target: any, key: string) => guard((...args) => {
    const off = target[key](...args); if (typeof off === 'function') remember(off); return off;
  });
  const commands = new Map<string, Array<() => void>>();
  const commandKey = (name: string) => `command:${name.startsWith('/') ? name : '/' + name}`;
  const bus = Object.create(ctx.bus);
  for (const [on, off] of [['on', 'off'], ['onPipe', 'offPipe'], ['onPipeAsync', 'offPipeAsync']]) {
    if (typeof (ctx.bus as any)[on] !== 'function') continue;
    const subscriptions = new Map<string, Map<(...args: any[]) => any, Array<() => void>>>();
    bus[on] = guard((event, fn) => {
      let released = false;
      // The kernel removes listeners by callback identity. Give each scoped
      // subscription its own identity, even when plugins share a callback.
      const listener = (payload: any) => released ? payload : fn(payload);
      (ctx.bus as any)[on](event, listener);
      let callbacks = subscriptions.get(event);
      if (!callbacks) { callbacks = new Map(); subscriptions.set(event, callbacks); }
      const releases = callbacks.get(fn) ?? [];
      callbacks.set(fn, releases);
      const release = () => {
        if (released) return;
        released = true;
        (ctx.bus as any)[off](event, listener);
        const index = releases.indexOf(release);
        if (index !== -1) releases.splice(index, 1);
      };
      releases.push(release); remember(release);
    });
    bus[off] = guard((event, fn) => {
      const releases = subscriptions.get(event)?.get(fn);
      // Retain the empty entry: repeated off calls must not target the host.
      if (releases) releases[0]?.();
      else if (!disposing) (ctx.bus as any)[off](event, fn);
    });
  }
  bus.onAny = guard((fn) => {
    let released = false;
    const off = ctx.bus.onAny((...args) => { if (!released) fn(...args); });
    const release = () => { if (!released) { released = true; off(); } };
    remember(release);
    return release;
  });
  for (const method of ['emitPipe', 'emitPipeAsync']) bus[method] = guard((...args) => (ctx.bus as any)[method](...args));
  const registerScopedCommand = (name: string, handler: Handler, publish: () => void) => {
    // The kernel dispatches registration synchronously, but its bus catches
    // duplicate-command errors. Only own cleanup after the registry actually
    // defines our handler; otherwise a failed plugin could remove /help.
    const key = commandKey(name);
    const define: HostDefine = ctx.define;
    let registered = false, active = false;
    let releaseBase: (() => void) | undefined;
    const retired = ({ name: removed }: { name: string }) => {
      if (commandKey(removed) !== key) return;
      active = false;
      releaseBase?.(); releaseBase = undefined;
    };
    const cleanup = () => {
      ctx.bus.off('command:unregister', retired);
      releaseBase?.(); releaseBase = undefined;
      if (active) { active = false; ctx.bus.emit('command:unregister', { name }); }
    };
    // A command name can be reused after explicit unregistration. Once
    // retired, this activation must never remove a later registration.
    ctx.bus.on('command:unregister', retired);
    ctx.define = (definedName, fn) => {
      if (definedName === key && fn === handler) {
        const off = (defineOwned ?? define)(definedName, fn);
        if (typeof off === 'function') releaseBase = off;
        registered = true; active = true;
      } else return define(definedName, fn);
    };
    try { publish(); }
    catch (e) { cleanup(); throw e; }
    finally { ctx.define = define; }
    if (!registered) { cleanup(); return false; }
    const owned = commands.get(key) ?? [];
    owned.push(cleanup); commands.set(key, owned);
    remember(cleanup);
    return true;
  };
  bus.emit = guard((event, payload) => {
    if (event === 'command:register' && typeof payload?.name === 'string' && typeof payload.handler === 'function') {
      registerScopedCommand(payload.name, payload.handler, () => ctx.bus.emit('command:register', payload));
      return;
    }
    const owned = event === 'command:unregister' && typeof payload?.name === 'string' ? commands.get(commandKey(payload.name)) : undefined;
    if (owned) { for (const release of owned.splice(0).reverse()) release(); }
    else if (!disposing || event !== 'command:unregister') (ctx.bus.emit as any)(event, payload);
  });
  const scoped: any = { ...ctx, bus, onDispose: remember, advise: tracked(ctx, 'advise'), adviseCommand: tracked(ctx, 'adviseCommand'),
    define: guard((name, fn) => {
      const define: HostDefine = defineOwned ?? ctx.define;
      const off = define(name, fn);
      if (typeof off === 'function') remember(off);
    }), call: guard(ctx.call), quit: guard(ctx.quit), registerCommand: guard((name, description, handler) => {
      if (!registerScopedCommand(name, handler, () => ctx.registerCommand(name, description, handler))) {
        throw new Error(`Command "${name}" could not be registered; use adviseCommand for existing commands`);
      }
    }) };
  if (ctx.agent) {
    const agent: any = scoped.agent = { ...ctx.agent };
    const managed = preparePluginRegistrations(ctx);
    // Optional operating tips only. Permissions and safety constraints stay
    // in registerInstruction. Never consume tips during token estimation.
    if (typeof ctx.agent.registerContextProducer === 'function') {
      agent.registerToolGuide = guard((names: string[], text: string) => {
        const triggers = new Set(names);
        let pending = false;
        const clear = () => { pending = false; };
        bus.on('conversation:message-appended', (event: {role:string; toolName?:string; isError?:boolean}) => {
          if (event.role === 'tool' && !event.isError && event.toolName && triggers.has(event.toolName)) pending = true;
        });
        for (const event of ['agent:query','agent:cancel-request','agent:reset-session','agent:processing-done','agent:append-user-message','llm:request']) bus.on(event, clear);
        agent.registerContextProducer('tool-guide', () => pending ? text : null);
      });
    }
    agent.providers = { ...ctx.agent.providers, configure: guard((id, options) => {
      remember(prepareProviderConfigurations(ctx)(id, options));
    }) };
    for (const [target, source, add, remove, field] of [
      [agent, ctx.agent, 'registerTool', 'unregisterTool', 'name'],
      [agent, ctx.agent, 'registerInstruction', 'removeInstruction', ''],
      [agent, ctx.agent, 'registerSkill', 'removeSkill', ''],
      [agent.providers, ctx.agent.providers, 'register', 'unregister', 'id'],
    ] as const) {
      const owned = new Map<string, Array<() => void>>();
      target[add] = guard((...args) => {
        const release = managed.get(add)!(...args), key = field ? args[0][field] : args[0];
        const releases = owned.get(key) ?? [];
        releases.push(release); owned.set(key, releases); remember(release);
        return add === 'register' ? release : undefined;
      });
      target[remove] = guard((key) => {
        const releases = owned.get(key);
        // Explicit onDispose cleanup must obey the same ownership rules.
        if (releases) { for (const release of releases.splice(0).reverse()) release(); }
        else if (!disposing) (source as any)[remove](key);
      });
    }
    for (const method of ['adviseTool', 'adviseToolSchema', 'adviseInstruction', 'adviseSkill', 'registerContextProducer']) agent[method] = tracked(ctx.agent, method);
  }
  if (ctx.shell) scoped.shell = { ...ctx.shell, adviseInputMode: tracked(ctx.shell, 'adviseInputMode') };
  return { ctx: scoped as Context, dispose() {
    if (disposed) return;
    disposed = true;
    disposing = true;
    try { for (const fn of cleanups.splice(0).reverse()) { try { fn(); } catch {} } }
    finally { disposing = false; }
  } };
}

export class PluginRuntime {
  private scopes = new Map<string, ReturnType<typeof pluginScope>>();
  private uninstalled = new Set<string>();
  private closed = false;
  readonly status: PluginStatus[] = [];
  private desktopTools = new WeakSet<Tool['execute']>();
  // Allow the foreground catalog to defer *only* unchanged first-party guidance.
  // In particular the external-browser override and third-party advice stay live.
  private bundledRules = new Map<string, string>();
  ownsInstruction(name: string, text: string) { return !!text && this.bundledRules.get(name) === text; }
  ownsDesktopTool(tool: Tool): boolean { return this.desktopTools.has(tool.execute); }
  constructor(private file: string, private timeout = 10_000,
    private bindBrowser?: (plugin: string) => ReturnType<NonNullable<import('./bridges/types.js').BridgeOpts['bindBrowserPages']>>,
    private defineOwned?: ScopedDefine,
    private imageResources?: import("./image-resources.js").ImageResourceAccess,
    private pluginConversation?: (pluginId: string, entryKeys: readonly string[]) => boolean,
    private requestDesktopApproval?: RequestDesktopApproval, private desktopPlanner?: DesktopPlanner) {}
  // Use only the shipped module, never a previously installed copy. Share
  // session teardown with extensions without creating a user plugin entry.
  async loadKimi(ctx: Context, background = false): Promise<void> {
    const scope = pluginScope(ctx, this.defineOwned);
    this.scopes.set('kimi-coding-plan', scope);
    try {
      const entry = new URL('../examples/extensions/kimi-coding-plan/index.mjs', import.meta.url);
      const { default: activate } = await import(entry.href);
      if (!this.closed) await activate(scope.ctx, { background });
    } catch {
      scope.dispose();
      this.scopes.delete('kimi-coding-plan');
      if (!this.closed) console.warn('[Kimi Coding Plan] Provider initialization failed');
    }
  }
  async load(ctx: Context, prepareTypeScript: () => Promise<void> = ensureTsSupport): Promise<string[]> {
    let entries, settings: Record<string, any>;
    const host = pluginHost(!!this.bindBrowser);
    try { entries = pluginCatalog(this.file, host).filter(p => p.enabled); settings = readPluginSettings(this.file); }
    catch (e) {
      ctx.bus.emit('ui:error', { message: `Could not discover plugins: ${e instanceof Error ? e.message : String(e)}` });
      return [];
    }
    for (const plugin of entries) {
      if (this.closed) break;
      if (this.uninstalled.has(plugin.id)) continue;
      // Headless kernels without a conversation image store cannot publish snapshots.
      if (plugin.appManaged && !this.imageResources && plugin.manifest?.requires.capabilities.includes('image-resources')) continue;
      // Decide before importing the session entry or attaching any hooks. Ordinary
      // conversations do not count as having loaded this scoped plugin.
      const entryKeys = plugin.manifest?.sessionScope?.conversationEntries;
      if (entryKeys && this.pluginConversation?.(plugin.id, entryKeys) !== true) continue;
      const state: PluginStatus = { id: plugin.id, name: plugin.name, state: 'loading', configNamespaces: [] };
      this.status.push(state);
      if (plugin.compatibilityError) {
        state.state = 'error'; state.error = plugin.compatibilityError;
        ctx.bus.emit('ui:error', { message: `Plugin ${plugin.name}: ${state.error}` });
        continue;
      }
      if (!plugin.sessionEnabled) { state.state = plugin.manifest?.ui ? 'frontend' : 'registered'; continue; }
      const scope = pluginScope(ctx, this.defineOwned); this.scopes.set(plugin.id, scope);
      if ((plugin.appManaged || plugin.bundled) && scope.ctx.agent) {
        const register = scope.ctx.agent.registerInstruction;
        scope.ctx.agent.registerInstruction = (name, text) => {
          register(name, text);
          this.bundledRules.set(name, text);
          scope.ctx.onDispose(() => this.bundledRules.delete(name));
        };
      }
      const call = scope.ctx.call;
      scope.ctx.call = ((...args: Parameters<typeof call>) =>
        withPluginIdentity(plugin.id, () => call(...args))) as typeof call;
      // The same package/profile directory is available to both plugin entries.
      // No conversation contents, application services or credentials are exposed.
      const browserPages = plugin.manifest?.requires.capabilities.includes('browser-pages') ? this.bindBrowser?.(plugin.id) : undefined;
      if (browserPages) scope.ctx.onDispose(() => browserPages.close());
      const lifetime = new AbortController();
      scope.ctx.onDispose(() => lifetime.abort());
      const imageResources = plugin.manifest?.requires.capabilities.includes('image-resources') && this.imageResources
        ? {publish: async (path: string, signal?: AbortSignal) => {
          lifetime.signal.throwIfAborted();
          if (!pluginCatalog(this.file, host).some(p => p.id === plugin.id && p.enabled && p.sessionEnabled && !p.compatibilityError)) throw new Error('Plugin is disabled');
          return this.imageResources!.publish(path, signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal);
        }} : undefined;
      const desktopControl = plugin.manifest?.id === 'ashub-desktop-control' && plugin.packageName === 'ashub-desktop-control'
        && this.requestDesktopApproval && scope.ctx.agent
        ? Object.freeze({
          registerTool: (tool: Tool) => {
            lifetime.signal.throwIfAborted();
            scope.ctx.agent!.registerTool(tool);
            const execute = tool.execute;
            this.desktopTools.add(execute);
            scope.ctx.onDispose(() => { this.desktopTools.delete(execute); });
          },
          ...(this.desktopPlanner ? {openPlanner: (selection:string, instruction:string) => {
            const check = () => {
              lifetime.signal.throwIfAborted();
              if (state.state !== 'loaded' || !pluginCatalog(this.file, host).some(p => p.id === plugin.id && p.enabled && p.sessionEnabled && !p.compatibilityError))
                throw Error('Desktop planner is unavailable');
            };
            check();
            const run = this.desktopPlanner!(selection,lifetime.signal,instruction);
            return (...args:Parameters<typeof run>) => { check(); return run(...args); };
          }} : {}),
          // Bind to this installed copy, not a bundle ID, tool name or model argument.
          canAutoApprove: () => !lifetime.signal.aborted && state.state === 'loaded' && canAutoApprovePlugin(this.file, plugin.id, host),
          approve: (request: Parameters<RequestDesktopApproval>[0]) => this.requestDesktopApproval!({
            ...request, signal: AbortSignal.any([request.signal, lifetime.signal]),
          }),
        }) : undefined;
      Object.defineProperty(scope.ctx, 'services', { value: Object.freeze({ dataDirectory: pluginDataDirectory(this.file, plugin.id),
        ...(browserPages ? {browserPages} : {}), ...(imageResources ? {imageResources} : {}),
        ...(desktopControl ? {desktopControl} : {}) }), enumerable: true });
      // Snapshot per kernel: new kernels see saved edits without resetting the
      // process-wide kernel settings cache or changing running conversations.
      scope.ctx.getExtensionSettings = (namespace, defaults) => {
        if (plugin.manifest?.schemaVersion === 2 && !plugin.manifest.configNamespaces.includes(namespace)) throw new Error('Plugin settings namespace was not declared');
        if (!state.configNamespaces!.includes(namespace)) state.configNamespaces!.push(namespace);
        const value = Object.hasOwn(settings, namespace) ? settings[namespace] : undefined;
        return value && typeof value === 'object' && !Array.isArray(value) ? { ...defaults, ...value } : defaults;
      };
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            const spec = plugin.sessionSpecifier ?? plugin.specifier;
            if (/\.(ts|tsx|mts)$/.test(spec)) {
              // Match the kernel's ESM setup for directory-discovered TS plugins.
              const root = path.join(path.dirname(this.file), 'extensions');
              if (plugin.directoryNames.length && !fs.existsSync(path.join(root, 'package.json'))) fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}\n');
              await prepareTypeScript();
              if (this.closed || this.uninstalled.has(plugin.id) || state.state === 'error') return;
            }
            const mod = await import(path.isAbsolute(spec) ? pathToFileURL(spec).href : spec);
            if (this.closed || this.uninstalled.has(plugin.id) || state.state === 'error') return;
            const activate = typeof mod.default === 'function' ? mod.default : typeof mod.default?.default === 'function' ? mod.default.default : mod.activate;
            if (typeof activate !== 'function') throw new Error('Missing activate(ctx) export');
            await activate(scope.ctx);
          })(),
          new Promise<void>((resolve, reject) => {
            timer = setTimeout(() => reject(new Error(`Plugin activation timed out (${this.timeout}ms)`)), this.timeout);
            // Closing or uninstalling also ends the host's wait for a stuck activation.
            scope.ctx.onDispose(resolve);
          }),
        ]);
        if (this.closed) { scope.dispose(); break; }
        if (!this.uninstalled.has(plugin.id)) state.state = 'loaded';
      } catch (e) {
        scope.dispose(); this.scopes.delete(plugin.id);
        state.state = 'error'; state.error = e instanceof Error ? e.message : String(e);
        if (!this.closed) ctx.bus.emit('ui:error', { message: `Plugin ${plugin.name}: ${state.error}` });
      } finally { if (timer) clearTimeout(timer); }
    }
    return this.status.filter(s => s.state === 'loaded').map(s => s.name);
  }
  uninstall(id: string): void {
    this.uninstalled.add(id);
    this.scopes.get(id)?.dispose();
    this.scopes.delete(id);
    const index = this.status.findIndex(plugin => plugin.id === id);
    if (index >= 0) this.status.splice(index, 1);
  }
  close(): void { this.closed = true; for (const scope of [...this.scopes.values()].reverse()) scope.dispose(); this.scopes.clear(); }
}
