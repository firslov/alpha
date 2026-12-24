import { setTimeout as delay } from 'node:timers/promises';
import { desktopBackend, unsupportedDesktop } from './platform.js';
import { dataOf, type DriverClient, type McpResult } from './mcp.js';
import { DesktopRuntime } from './runtime.js';
import { readDesktopSettings, readDesktopState, rememberDesktopGrant, revokeDesktopGrant, writeDesktopSettings } from './settings.js';
export interface DesktopApp { pid: number; name: string; bundle_id: string }
type DesktopTaskLease = { observation: any; signal: AbortSignal; release(): Promise<void> };
type Ticket = { owner: symbol; bundle: string; window: number; signal: AbortSignal; task?: Task; resolve: (r: DesktopTaskLease) => void; reject: (e: unknown) => void; cleanup: () => void };
type WindowSize = { width: number; height: number };
type Capture = { metadata: WindowSize & { snapshot: string; scale: number; scaleY?: number }; windowSize?: WindowSize };
type Task = { owner: symbol; bundle: string; pid: number; window: number; controller: AbortController; snapshots: Set<string>; timer: ReturnType<typeof setTimeout>; finish?: Promise<void>; capture?: Capture };
const abortError = () => Object.assign(Error('Desktop task cancelled'), { name: 'AbortError' });
export class PostInputError extends Error {
  constructor(action:unknown,cause:unknown) {
    super(`Result read failed. Never replay. ${JSON.stringify({action,input:'sent',outcome:'unverified'})}`,{cause});
  }
}
export class MissingWindowCaptureError extends Error {
  constructor() {
    super('Take a screenshot with this snapshot before coordinate input');
  }
}
export class StaleWindowCaptureError extends Error {
  constructor() {
    super('Window size changed or could not be verified. Take a fresh screenshot before coordinate input.');
  }
}
export class DesktopService {
  readonly runtime: DesktopRuntime;
  private driver?: DriverClient;
  private serial: Promise<unknown> = Promise.resolve();
  private queue: Ticket[] = [];
  private active?: Task;
  private closed = false;
  private configuration = '';
  private configurationTransition?: Promise<void>;
  private currentConfiguration(): string {
    try { return readDesktopState(this.file).revision; } catch { return 'invalid'; }
  }
  private transitionConfiguration(revision: string): Promise<void> {
    this.configuration = revision;
    // Publish the shared wait before stop synchronously notifies abort listeners.
    let stopped: Promise<void>;
    const transition = Promise.resolve().then(() => stopped).finally(() => {
      if (this.configurationTransition === transition) this.configurationTransition = undefined;
    });
    this.configurationTransition = transition;
    stopped = this.stop();
    return transition;
  }
  private refreshSettings(): Promise<void> | undefined {
    const revision = this.currentConfiguration();
    return revision !== this.configuration ? this.transitionConfiguration(revision) : this.configurationTransition;
  }
  async syncSettings(): Promise<void> { await this.refreshSettings(); }
  private cancellation = new AbortController();
  get cancellationSignal(): AbortSignal {
    const application = this.options.applicationSignal?.();
    return application ? AbortSignal.any([this.cancellation.signal, application]) : this.cancellation.signal;
  }
  requireActiveApplication(): void {
    if (this.options.applicationSignal?.().aborted) throw Error('Desktop control is off. Enable the plugin in Plugins first.');
  }
  constructor(readonly file: string, private options: { platform?: NodeJS.Platform; runtimeSettingsFile?: string; applicationSignal?: () => AbortSignal; factory?: () => DriverClient; taskMs?: number; queueMs?: number; capture?: NonNullable<ReturnType<typeof desktopBackend>>['capture'] } = {}) {
    this.runtime = new DesktopRuntime(options.runtimeSettingsFile ?? file, options.platform ?? process.platform);
    this.configuration = this.currentConfiguration();
  }
  private get backend() { return desktopBackend(this.options.platform); }
  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.serial.then(fn); this.serial = next.catch(() => {}); return next;
  }
  private client(): DriverClient {
    if (this.closed) throw Error('Desktop service is closed');
    if (!this.backend) throw Error(unsupportedDesktop);
    if (!this.driver) {
      if (!this.options.factory && !this.runtime.installed) throw Error('Run /desktop install first');
      const driver = this.driver = this.options.factory?.() ?? this.backend.connect(this.runtime.python);
      // Also release the queue if a driver exits while the owner is idle.
      driver.disconnected?.addEventListener('abort', () => {
        if (this.driver === driver) this.invalidateLease();
      }, { once: true });
    }
    return this.driver;
  }
  private policy() {
    this.requireActiveApplication();
    const state = readDesktopState(this.file);
    if (!state.config.enabled) throw Error('Review and save the allowed apps in Desktop Control settings first');
    return state;
  }
  private allowed(bundle: string) {
    const {config,revision} = this.policy();
    if (!config.allowedApps.includes(bundle)) throw Error('This app is not allowed. Select it in Desktop Control settings.');
    return revision;
  }
  desktopApproval(bundle: string): { approved: boolean; remember(): void } {
    this.requireActiveApplication();
    const {config, grants, revision} = readDesktopState(this.file);
    const signal = this.cancellationSignal;
    if (!config.enabled || !config.allowedApps.includes(bundle)) throw Error('Desktop access is no longer allowed for this app');
    return { approved: grants.includes(bundle), remember: () => {
      if (signal.aborted || this.configuration !== revision) throw Error('Desktop configuration changed before approval');
      rememberDesktopGrant(this.file, bundle, revision);
    } };
  }
  private invalidateLease() {
    const task = this.active;
    // A queued acquire may already be active before its first RPC runs.
    // Only an owner bound to this process can have snapshots or parked windows.
    if (!task?.pid || task.finish) return;
    task.snapshots.clear(); task.capture = undefined;
    // Queue cleanup after any pending RPC; awaiting it here would deadlock serial.
    void this.finishTask(task).catch(() => {});
  }
  private async rpc(name: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<McpResult> {
    // Initialization can fail after a cancelled discovery has returned. Never
    // move a live lease (and its snapshot IDs) onto a new driver process.
    if (this.driver?.disconnected?.aborted && !this.active?.pid) {
      await this.resetDriver();
      signal?.throwIfAborted();
    }
    const driver = this.client();
    try { return await driver.call(name, args, signal); }
    catch (e) {
      if (!signal?.aborted && this.driver === driver) {
        this.driver = undefined;
        this.invalidateLease();
        await driver.close();
      }
      throw e;
    }
  }
  async status(inspect = false): Promise<any> {
    if (inspect) this.requireActiveApplication();
    const {config, revision, grants} = readDesktopState(this.file);
    const signal = this.cancellationSignal;
    const runtime = await this.runtime.health();
    const result: any = { ...runtime, supported: !!this.backend, config, revision, approvedApps: grants, busy: !!this.active, application: this.active?.bundle, queued: this.queue.length, captureBackend: this.backend?.captureLabel(config.captureBackend === 'screencapturekit') ?? 'Unavailable' };
    if (inspect && !signal.aborted && result.supported && (runtime.healthy || this.options.factory)) {
      try {
        await this.exclusive(async () => {
          result.driver = dataOf(await this.rpc('status', {}, signal));
          result.apps = dataOf(await this.rpc('apps', {}, signal)).apps;
        });
      } catch (e) {
        if (!signal.aborted) { result.driverError = (e as Error).message; if (!this.active) await this.resetDriver(); }
      }
    }
    result.busy = !!this.active; result.application = this.active?.bundle; result.queued = this.queue.length;
    return result;
  }
  async save(config: unknown, revision: unknown): Promise<any> {
    writeDesktopSettings(this.file, config, revision);
    // Revoke immediately, including tasks already queued under earlier settings.
    await this.transitionConfiguration(this.currentConfiguration());
    return this.status();
  }
  async revoke(bundle: string, revision: string): Promise<void> {
    revokeDesktopGrant(this.file, bundle, revision);
    await this.transitionConfiguration(this.currentConfiguration());
  }
  async apps(signal?: AbortSignal): Promise<any> {
    const {config,revision} = this.policy();
    return this.exclusive(async () => {
      const check = () => { if (signal?.aborted || this.policy().revision !== revision) throw abortError(); };
      check();
      const apps: DesktopApp[] = dataOf(await this.rpc('apps', {}, signal)).apps;
      check();
      return { apps: apps.filter(a => config.allowedApps.includes(a.bundle_id)) };
    });
  }
  async windows(bundle: string, signal?: AbortSignal): Promise<any> {
    const revision = this.allowed(bundle);
    return this.exclusive(async () => {
      const check = () => { if (signal?.aborted || this.allowed(bundle) !== revision) throw abortError(); };
      check();
      const apps: DesktopApp[] = dataOf(await this.rpc('apps', {}, signal)).apps;
      check();
      const app = apps.find(a => a.bundle_id === bundle); if (!app) throw Error('Open the allowed app first');
      const result = dataOf(await this.rpc('windows', { pid: app.pid }, signal));
      check();
      return result;
    });
  }
  async acquire(owner: symbol, bundle: string, window: number, signal?: AbortSignal): Promise<any> {
    return (await this.acquireLease(owner, bundle, window, signal)).observation;
  }
  async acquireLease(owner: symbol, bundle: string, window: number, signal?: AbortSignal): Promise<DesktopTaskLease> {
    // Refresh before admitting new work even when the settings watcher has not fired.
    const syncing = this.refreshSettings();
    signal = signal ? AbortSignal.any([signal, this.cancellationSignal]) : this.cancellationSignal;
    if (syncing) await syncing;
    this.allowed(bundle);
    if (!Number.isSafeInteger(window) || window <= 0) return Promise.reject(Error('Choose a window_id from desktop_windows'));
    if (signal?.aborted || this.closed) return Promise.reject(abortError());
    if ((this.active?.owner === owner && !this.active.finish) || this.queue.some(t => t.owner === owner)) return Promise.reject(Error('This conversation already has a desktop task. Finish it before starting another.'));
    if (this.queue.length >= 32) return Promise.reject(Error('Desktop task queue is full'));
    return new Promise((resolve, reject) => {
      const abort = () => {
        this.queue = this.queue.filter(t => t !== ticket);
        cleanup();
        if (ticket.task) void this.finishTask(ticket.task).then(() => reject(abortError()), reject);
        else reject(abortError());
      };
      const timer = setTimeout(abort, this.options.queueMs ?? 600_000); timer.unref();
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); };
      const ticket: Ticket = { owner, bundle, window, signal, resolve, reject, cleanup };
      this.queue.push(ticket); signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort(); else this.pump();
    });
  }
  private pump(): void {
    if (this.active || this.closed) return;
    const ticket = this.queue.shift(); if (!ticket) return;
    const controller = new AbortController();
    const timer = setTimeout(() => { void this.finishTask(task); }, this.options.taskMs ?? 300_000); timer.unref();
    const task: Task = { owner: ticket.owner, bundle: ticket.bundle, pid: 0, window: ticket.window, controller, snapshots: new Set(), timer };
    this.active = ticket.task = task;
    const signal = AbortSignal.any([ticket.signal, controller.signal]);
    void this.exclusive(async () => {
      if (signal.aborted || this.task(task.owner) !== task) throw abortError();
      const state = dataOf(await this.rpc('status', {}, signal));
      if (!state.permissions?.accessibility) throw Error('Grant Accessibility permission to alpha in macOS System Settings, then retry');
      if (!state.background_input) throw Error('Background control is unavailable on this macOS version');
      const apps: DesktopApp[] = dataOf(await this.rpc('apps', {}, signal)).apps;
      const app = apps.find(a => a.bundle_id === task.bundle); if (!app) throw Error('Target app has closed');
      task.pid = app.pid;
      const windows = dataOf(await this.rpc('windows', { pid: task.pid }, signal)).windows;
      if (!windows.some((w: any) => w.window_id === task.window)) throw Error('Target window has closed; list windows again');
      if (signal.aborted || this.task(task.owner) !== task) throw abortError();
      const result = dataOf(await this.rpc('observe', { pid: task.pid, window_id: task.window }, signal));
      if (signal.aborted) throw abortError();
      this.checkView(task, result);
      this.remember(task, result); return result;
    }).then(result => {
      if (signal.aborted || this.task(task.owner) !== task) throw abortError();
      ticket.cleanup();
      ticket.resolve({ observation: result, signal: controller.signal, release: () => this.finishTask(task) });
    }).catch(async error => {
      ticket.cleanup();
      try { await this.finishTask(task); }
      catch (releaseError) { ticket.reject(new AggregateError([error, releaseError], 'Desktop acquisition and release failed')); return; }
      ticket.reject(error);
    });
  }
  private task(owner: symbol): Task {
    const task = this.active;
    if (!task || task.owner !== owner || task.finish || task.controller.signal.aborted) throw Error('No active desktop task in this conversation. Start a new task and observe again.');
    this.requireActiveApplication();
    const {config,revision}=readDesktopState(this.file);
    if (revision!==this.configuration || !config.enabled || !config.allowedApps.includes(task.bundle)) throw abortError();
    return task;
  }
  plannerFor(owner:symbol):string|undefined {
    this.task(owner);
    const {config,revision}=readDesktopState(this.file);
    if (revision!==this.configuration) throw abortError();
    return config.planner;
  }
  private checkView(task: Task, view: any): void {
    if (!view || view.window_id !== task.window || (view.pid !== undefined && view.pid !== task.pid) ||
        typeof view.snapshot !== 'string' || !view.snapshot)
      throw Error('Target window changed or closed. An action may have completed; choose a window and start a new task before continuing.');
  }
  private remember(task: Task, value: any): void {
    const snapshot = value.fresh ?? value;
    // A settled action can open a new window. Do not silently adopt that target.
    if (snapshot.snapshot && snapshot.window_id === task.window) {
      task.snapshots.add(snapshot.snapshot);
      if (task.snapshots.size > 64) task.snapshots.delete(task.snapshots.values().next().value!);
    }
  }
  private async windowSize(task: Task, signal: AbortSignal, onScreenOnly = false): Promise<WindowSize | undefined> {
    const result = await this.rpc('windows', { pid: task.pid }, signal);
    if (result.isError) return;
    const { windows } = dataOf(result) ?? {};
    const window = Array.isArray(windows) ? windows.find(window => window?.window_id === task.window) : undefined;
    if (onScreenOnly && window?.on_screen !== true) return;
    const bounds = window?.bounds;
    if (!bounds) return;
    const { width, height } = bounds;
    if (Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0) return { width, height };
  }
  async call(owner: symbol, name: 'observe' | 'settle' | 'act' | 'screenshot' | 'click_at' | 'drag' | 'scroll_at' | 'press' | 'type_text', args: Record<string, unknown>, signal?: AbortSignal,
    preflight?: { verify?(observation: any): boolean | 'pending'; settle?: 'edit' | 'target'; onDispatch?:()=>void; deadline?:number }): Promise<McpResult> {
    const task = this.task(owner);
    return this.exclusive(async () => {
      if (this.task(owner) !== task) throw abortError();
      const combined = signal ? AbortSignal.any([signal, task.controller.signal]) : task.controller.signal;
      if (combined.aborted) throw abortError();
      if (name !== 'observe' && (typeof args.snapshot !== 'string' || !task.snapshots.has(args.snapshot))) throw Error('Use a snapshot returned to this task by desktop_start or desktop_observe');
      if (Object.keys(args).some(k => ['pid', 'window_id', 'screenshot'].includes(k))) throw Error('Targets are fixed by desktop_start');
      const apps: DesktopApp[] = dataOf(await this.rpc('apps', {}, combined)).apps;
      if (!apps.some(a => a.pid === task.pid && a.bundle_id === task.bundle)) throw Error('Target application changed; start a new task');
      args = { ...args };
      // Keep the preflight and act in one exclusive section. Never reuse this
      // check across an approval, a queued action, or another window.
      const verify = preflight?.verify;
      if ((name === 'act' || name === 'type_text' || name === 'click_at') && verify) {
        const observe=async()=>{
          combined.throwIfAborted();
          const fresh = dataOf(await this.rpc('observe', { pid: task.pid, window_id: task.window }, combined));
          combined.throwIfAborted();
          this.checkView(task, fresh);
          this.remember(task, fresh);
          return {fresh,ok:verify(fresh)};
        };
        let check=await observe();
        // One bounded read for a transition, never a retry of an input.
        if (check.ok==='pending') {
          await delay(60,undefined,{signal:combined});
          this.task(owner);
          check=await observe();
        }
        if (check.ok!==true) {
          this.task(owner);
          return {content:[], structuredContent:{status:'changed', fresh:check.fresh}};
        }
        // Coordinate inputs stay bound to the exact capture, not the AX recheck.
        if (name !== 'click_at') args.snapshot = check.fresh.snapshot;
      }
      if (['click_at', 'drag', 'scroll_at'].includes(name)) {
        const capture = task.capture;
        if (!capture || capture.metadata.snapshot !== args.snapshot) throw new MissingWindowCaptureError();
        const { metadata, windowSize: capturedSize } = capture;
        const scaleY = metadata.scaleY ?? metadata.scale;
        const point = (x: unknown, y: unknown) => {
          if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= metadata.width || y >= metadata.height) throw Error('Point is outside the captured image');
          return [x / metadata.scale, y / scaleY];
        };
        if (name === 'drag') args.points = (args.points as number[][]).map(p => point(p[0], p[1]));
        else [args.x, args.y] = point(args.x, args.y);
        if (name === 'scroll_at') { args.dx = Number(args.dx) / metadata.scale; args.dy = Number(args.dy) / scaleY; }
        // Inputs are window-relative and still valid after a move without resizing.
        const currentSize = capturedSize && await this.windowSize(task, combined);
        combined.throwIfAborted();
        if (!capturedSize || !currentSize || currentSize.width !== capturedSize.width || currentSize.height !== capturedSize.height) {
          task.capture = undefined;
          throw new StaleWindowCaptureError();
        }
      }
      // One bounded, read-only follow-up on a delayed postcondition. The
      // driver binds settle to the same task snapshot; it never sends an input.
      if (name === 'settle') {
        combined.throwIfAborted();
        const result = await this.rpc('settle', { snapshot: args.snapshot, reaction_s: 0.65, quiet_s: 0.12, timeout_s: 0.9 }, combined);
        combined.throwIfAborted();
        this.task(owner);
        const view = dataOf(result);
        this.checkView(task, view);
        this.remember(task, view);
        return result;
      }
      const target = name === 'act' ? {} : { pid: task.pid, window_id: task.window };
      const mode = name === 'act' ? preflight?.settle : undefined;
      const input = { ...args, ...target, ...(!['observe', 'screenshot'].includes(name) ? { settle: !mode } : {}) };
      if (!['observe', 'screenshot'].includes(name)) task.capture = undefined;
      // New capture stays inside the same authorized task and serialized queue.
      // Native input continues to validate the original driver snapshot.
      if (name === 'screenshot') task.capture = undefined;
      const configuredModern = name === 'screenshot' && readDesktopSettings(this.file).captureBackend === 'screencapturekit';
      if (name === 'screenshot' && configuredModern && !this.options.capture && !this.backend?.supportsModernCapture()) throw Error('ScreenCaptureKit capture requires macOS 14 or newer');
      const modern = name === 'screenshot' && (this.options.capture || configuredModern);
      // A hidden window may be parked by the legacy capture driver, changing the reported bounds.
      const initialSize = name === 'screenshot' ? await this.windowSize(task, combined, true) : undefined;
      combined.throwIfAborted();
      if (this.task(owner) !== task) throw abortError();
      // The caller's frame can expire in the queue or during window discovery.
      if (preflight?.deadline !== undefined && performance.now() > preflight.deadline) throw new MissingWindowCaptureError();
      // Timestamp the actual capture request, after queueing and initial
      // discovery but before the post-capture bounds check can age the PNG.
      if (name==='act' || name==='screenshot') preflight?.onDispatch?.();
      const result = modern
        ? await (this.options.capture ?? this.backend!.capture)(task.pid, task.window, combined)
        : await this.rpc(name, input, combined);
      combined.throwIfAborted();
      this.task(owner); // in-flight RPC can outlive an external policy edit
      const data = dataOf(result);
      // arc may observe another window after an action closes the chosen one.
      // That window has not been selected by this task: do not expose its contents.
      if (name === 'observe') this.checkView(task, data);
      if (data.fresh !== undefined && data.fresh !== null) this.checkView(task, data.fresh);
      // arc's unsettled act has no observation. Read from the preflight marker
      // including events during input. For verified page transitions wait only
      // for first reaction; WindowLoop checks the actual destination, not quiet.
      if (mode && data.status === 'done' && !data.fresh && !data.settled) {
        try {
          const fresh = dataOf(await this.rpc('settle', { snapshot:args.snapshot, reaction_s:0.3, quiet_s:mode==='target'?0:0.08, timeout_s:1 }, combined));
          combined.throwIfAborted();
          this.task(owner);
          this.checkView(task, fresh);
          this.remember(task, fresh);
          return { content:[], structuredContent:{ ...data, fresh, settled:fresh.settled } };
        } catch (error) { throw new PostInputError(args.action,error); }
      }
      if (name === 'screenshot') {
        const c = data.screenshot;
        if (!c || c.window_id !== task.window || (c.pid !== undefined && c.pid !== task.pid) || !Number.isFinite(c.scale) || c.scale <= 0 ||
            (c.scaleY !== undefined && (!Number.isFinite(c.scaleY) || c.scaleY <= 0)) ||
            ![c.width,c.height].every(n => Number.isSafeInteger(n) && n > 0)) throw Error('Invalid screenshot geometry');
        const windowSize = await this.windowSize(task, combined);
        combined.throwIfAborted();
        this.task(owner);
        const resized = initialSize && windowSize && (initialSize.width !== windowSize.width || initialSize.height !== windowSize.height);
        task.capture = {
          metadata: { snapshot: String(args.snapshot), scale: c.scale, ...(c.scaleY !== undefined && {scaleY:c.scaleY}), width: c.width, height: c.height },
          windowSize: resized ? undefined : windowSize,
        };
      }
      if (name === 'observe' && task.capture) {
        data.lastScreenshot = task.capture.metadata;
        result.structuredContent = data;
      }
      this.remember(task, data); return result;
    });
  }
  finish(owner: symbol): Promise<void> {
    for (const ticket of this.queue.filter(t => t.owner === owner)) { ticket.cleanup(); ticket.reject(abortError()); }
    this.queue = this.queue.filter(t => t.owner !== owner);
    const task = this.active;
    return task?.owner === owner ? this.finishTask(task) : Promise.resolve();
  }
  private finishTask(task: Task): Promise<void> {
    if (task.finish) return task.finish;
    clearTimeout(task.timer);
    task.finish = this.exclusive(async () => {
      try { if (task.pid && this.driver) dataOf(await this.driver.call('release', { pid: task.pid })); }
      catch { await this.resetDriver(); }
      finally { if (this.active === task) this.active = undefined; this.pump(); }
    });
    // Publish the release promise before notifying synchronous abort listeners.
    task.controller.abort();
    return task.finish;
  }
  async stop(): Promise<void> {
    // Detach old work before abort listeners can synchronously submit new work.
    const previous = this.cancellation; this.cancellation = new AbortController();
    const tickets = this.queue.splice(0);
    for (const t of tickets) { t.cleanup(); t.reject(abortError()); }
    const releasing = this.active && this.finishTask(this.active);
    previous.abort();
    await releasing;
  }
  private async resetDriver(): Promise<void> { const driver = this.driver; this.driver = undefined; await driver?.close(); }
  async close(): Promise<void> { this.closed = true; await Promise.all([this.runtime.close(), this.stop()]); await this.exclusive(() => this.resetDriver()); }
}
