/**
 * AcpBridge — spawns an ACP-speaking subprocess (e.g. agent-sh-acp,
 * Claude Code's ACP server) and translates `session/update` notifications
 * into BusEvents the hub broadcasts.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { channel } from 'node:diagnostics_channel';
import { performance } from 'node:perf_hooks';
import { Translator } from "./translator.js";
import type { Bridge, BridgeOpts, BusEvent, ContextSnapshot, ContextStrategy, PermissionOutcome } from "./types.js";
import { RuntimeEnvironment } from "../services/runtime-environment.js";
import { killProcessTree } from "../services/process-tree.js";

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** ACP permission option as sent by the child process. */
interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

/** Parsed ACP session/request_permission params. */
interface AcpPermissionRequest {
  sessionId?: string;
  kind?: string;
  description?: string;
  toolCall?: { title?: string; kind?: string };
  options?: AcpPermissionOption[];
}

/** Stored state for a pending permission request. */
interface PendingPermission {
  resolve: (optionId: string | null, approved?: boolean) => PermissionOutcome | Promise<PermissionOutcome>;
  options: AcpPermissionOption[];
}

/** Maps ACP kind strings to the normalized kind sent in BusEvents. */
const ACP_KIND_MAP: Record<string, string> = {
  file_write: "file-write",
  file_read: "file-read",
  command_execute: "command-execute",
  network: "network",
};

function mapAcpKind(raw: string | undefined): string {
  if (typeof raw !== "string" || !raw) return "file-write";
  return ACP_KIND_MAP[raw] ?? raw.replace(/_/g, "-");
}

// ── Permission option classification ──
// The ACP spec vocabulary is allow_once / allow_always / reject_once /
// reject_always, and ids usually mirror the kind (no "deny" substring).
// Classify by option.kind first, then by id prefix, and only then fall back
// to the legacy "deny"-substring heuristic.

type OptionClass = "allow" | "reject" | "unknown";

function classifyOption(o: AcpPermissionOption): OptionClass {
  const kind = typeof o.kind === "string" ? o.kind : "";
  if (kind.startsWith("allow_")) return "allow";
  if (kind.startsWith("reject_")) return "reject";
  if (/^allow([_-]|$)/.test(o.optionId)) return "allow";
  if (/^reject([_-]|$)/.test(o.optionId)) return "reject";
  if (o.optionId.includes("deny")) return "reject";
  return "unknown";
}

// Only a declared once kind (or its standard ID for older agents) proves the scope.
function onceOption(options: AcpPermissionOption[], kind: "allow_once" | "reject_once") {
  return options.find(o => (o.kind ?? o.optionId) === kind);
}

function pickRejectOption(options: AcpPermissionOption[]): string | null {
  // Cancellation declines this request even if the agent only offers a permanent denial.
  return onceOption(options, "reject_once")?.optionId ?? null;
}

/** Keep the advertised desktop choice and the wire decision in sync. */
function extendedOption(options: AcpPermissionOption[]) {
  const always = options.find(o => (o.kind ?? o.optionId) === "allow_always");
  if (always || onceOption(options, "allow_once")) return always;
  // Some older agents only expose a label. Show their actual option on desktop
  // and require explicit confirmation rather than treating it as a one-time grant.
  return options.find(o => classifyOption(o) === "allow") ?? options.find(o => classifyOption(o) === "unknown");
}

// Only the network-backed session phase needs the longer window. Bound
// preparation + local handshake separately, within the same overall cap.
const ACP_HANDSHAKE_TIMEOUT_MS = 15_000;
export const ACP_STARTUP_TIMEOUT_MS = 60_000;
// The outer deadline also covers plugin loading, the initial usage update and teardown.
export const ACP_CATALOG_TIMEOUT_MS = ACP_STARTUP_TIMEOUT_MS + 5_000;

const stages = {
  prepare: "startup preparation", spawn: "CLI launch", initialize: "ACP initialize",
  session_new: "ACP session/new", session_load: "ACP session/load", set_model: "ACP session/set_model",
  catalog: "model discovery",
};
type StartupStage = keyof typeof stages;
const failures = {
  cli_missing: "Antigravity CLI (agy) was not found. Check the installation and PATH.",
  login_required: "Sign in to Antigravity with your Google account in Terminal using agy acp --login, then try again.",
  catalog_empty: "Antigravity did not report any usable models.",
  protocol: "Antigravity did not report a supported ACP protocol version.",
  images: "This ACP server does not support images.",
  resume: "This ACP session cannot be resumed. Create a new session to continue.",
};
const proxyNotices = {
  failed: "System proxy lookup failed.", timeout: "System proxy lookup timed out.",
  unsupported: "The system proxy route was not usable by the CLI bridge.",
};
export type AcpProxyIssue = keyof typeof proxyNotices;
export type CatalogPoll = 'unknown' | 'no_failure_seen' | 'tls_timeout' | 'eof' | 'timeout' | 'failed';

/** Only fixed diagnostics cross the catalog boundary. Never retain a wire error or its cause. */
export class AcpStartupError extends Error {
  readonly code: StartupStage | `${StartupStage}_timeout` | keyof typeof failures;
  constructor(reason: StartupStage | keyof typeof failures, timedOut = false, proxy?: AcpProxyIssue) {
    const stage = Object.hasOwn(stages, reason) ? stages[reason as StartupStage] : undefined;
    const message = stage ? `Antigravity ${stage} ${timedOut ? 'timed out' : 'failed'}.` : failures[reason as keyof typeof failures];
    super(proxy ? `${message} ${proxyNotices[proxy]}` : message);
    this.code = stage && timedOut ? `${reason as StartupStage}_timeout` : reason;
  }
}

// Only an explicit network failure response to a permissionless catalog
// probe can be retried. A transport close or an expired RPC is ambiguous.
export class CatalogNetworkError extends AcpStartupError {}

// Some servers also use -32000 for generic errors. An auth service connection
// failure, for example, is not evidence that the user needs to sign in.
function loginRequired(error: NonNullable<JsonRpcMessage['error']>) {
  return error.code === -32000 && typeof error.message === 'string'
    && /^(?:(?:authentication|sign[ -]?in|log[ -]?in) (?:is )?required|not (?:authenticated|signed in|logged in)|please (?:sign|log) in)\b/i.test(error.message.trim());
}

const startupTiming = channel('alpha:acp:startup');

export type AcpMcpServer =
  | { type?: "stdio"; name: string; command: string; args: string[]; env: { name: string; value: string }[] }
  | { type: "http" | "sse"; name: string; url: string; headers: { name: string; value: string }[] };

/** Owned by one provider prompt, never carried over to a warm follow-up. */
export interface AcpPromptMeter {
  submitted?: true;
  received?: true;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number;
    cachedReadTokens?: number; cachedWriteTokens?: number; thoughtTokens?: number };
}

export interface AcpBridgeExtra {
  command: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  prepareEnv?: (signal: AbortSignal) => Promise<NodeJS.ProcessEnv>;
  mcpServers?: readonly AcpMcpServer[] | ((signal: AbortSignal) => Promise<readonly AcpMcpServer[]>);
  promptFormat?: "text" | "attachment-envelope";
  emitCancelledEvent?: boolean;
  initializeTimeoutMessage?: string;
  formatRpcError?: (error: NonNullable<JsonRpcMessage["error"]>) => string;
  denyPermissions?: boolean;
  /** Sequential provider prompts, never a restored session. */
  modelTurn?: {
    update: (update: Record<string, unknown>) => void;
    /** Catalog-only observer. No prompt, token usage or text is forwarded. */
    initialContextWindow?: (size: number) => void;
    model?: string | ((current: string | undefined, available: string[]) => string | undefined);
    requiresImages?: boolean;
    authorizeMcp?: (call: unknown) => boolean;
    permissionBlocked?: (reason: 'unrecognized' | 'no-once') => void;
  };
  /** Per-launch observation; true is retained for existing direct callers. */
  antigravity?: boolean | { proxyIssue?: AcpProxyIssue; observePoll?: (pid: number, launched: number) => Promise<CatalogPoll> };
}

export class AcpBridge extends EventEmitter implements Bridge {
  readonly readOnlyContext = true;
  readonly backendId = "acp";
  readonly supportsImages = false;
  private modelImages = false;
  get acceptsModelImages() { return this.modelImages; }
  private transportError: Error | null = null;
  private autoApproveOnce = false;
  setAutoApprove(enabled: boolean, scope?: 'files' | 'all'): void {
    this.autoApproveOnce = enabled && scope === 'all';
  }
  private child?: ChildProcess;
  private stopping?: 'graceful' | 'forced';
  private environmentPreparation?: AbortController;
  private buf = "";
  private nextId = 1;
  private pending = new Map<number | string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private pendingAcpPermissions = new Map<string, PendingPermission>();
  private approvalWrites = new Map<string, (outcome: PermissionOutcome) => void>();
  private sessionId: string | null = null;
  private initPromise: Promise<void>;
  private startupStage?: StartupStage = 'prepare';
  private sessionStarted?: number;
  private catalogSize?: number;
  private poll: CatalogPoll = 'unknown';
  get catalogPoll() { return this.poll; }
  private startupFailure(timedOut = false) {
    const agy = this.config.antigravity;
    return new AcpStartupError(this.startupStage ?? 'prepare', timedOut, typeof agy === 'object' ? agy.proxyIssue : undefined);
  }
  private loading = false;
  private processing = false;
  private cancelGeneration = 0;
  private cancelDeadline?: ReturnType<typeof setTimeout>;
  private permissionsSealed = false;
  private config: Partial<AcpBridgeExtra>;
  private translator = new Translator();

  constructor(opts: BridgeOpts) {
    super();
    if (opts.restoreBackend && opts.restoreBackend !== this.backendId) throw new Error("This session belongs to another backend; restart with its original backend.");
    const extra = (opts.extra ?? {}) as Partial<AcpBridgeExtra>;
    this.config = extra.antigravity ? { promptFormat: 'text', emitCancelledEvent: true, ...extra } : extra;
    const { command, args = [], env, prepareEnv, mcpServers, initializeTimeoutMessage } = this.config;
    if (!command) throw new Error("AcpBridge requires extra.command");

    const started = performance.now();
    const preparation = this.environmentPreparation = new AbortController();
    const { signal } = preparation;
    let launched = 0;
    const start = async (environment?: NodeJS.ProcessEnv) => {
      signal.throwIfAborted();
      const servers = typeof mcpServers === "function" ? await mcpServers(signal) : mcpServers ?? [];
      signal.throwIfAborted();
      this.startupStage = 'spawn';
      launched = Date.now();
      this.startProcess(command, args, opts.cwd ?? process.cwd(), environment);
      await this.initialize(opts, servers, signal);
      this.startupStage = undefined;
    };
    const initializing = prepareEnv ? Promise.resolve().then(() => {
      signal.throwIfAborted();
      return prepareEnv(signal);
    }).then(start) : start(env);
    const agy = this.config.antigravity;
    let handshake: ReturnType<typeof setTimeout>, total: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      handshake = setTimeout(() => {
        if (!agy) return reject(new Error(initializeTimeoutMessage ?? `ACP initialize/session/new timed out after ${ACP_HANDSHAKE_TIMEOUT_MS}ms`));
        if (this.sessionStarted === undefined) reject(this.startupFailure(true));
      }, ACP_HANDSHAKE_TIMEOUT_MS);
      if (agy) total = setTimeout(() => reject(this.startupFailure(true)), ACP_STARTUP_TIMEOUT_MS);
      signal.addEventListener('abort', () => reject(signal.reason), {once:true});
    });
    this.initPromise = Promise.race([initializing, timeout])
      .catch(err => {
        if (this.config.antigravity && this.startupStage && !(err instanceof AcpStartupError)) {
          err = signal.aborted ? signal.reason : this.startupFailure();
        }
        preparation.abort(err);
        // A child that never answers initialize must not outlive the bridge.
        this.close();
        throw err;
      }).finally(async () => {
        clearTimeout(handshake);
        clearTimeout(total);
        this.environmentPreparation = undefined;
        const now = performance.now();
        const pid = this.child?.pid;
        if (pid && typeof agy === 'object' && agy.observePoll && (startupTiming.hasSubscribers || this.config.modelTurn?.authorizeMcp)) {
          // Observations must never change a startup error or wait on a slow home volume.
          let timer: NodeJS.Timeout | undefined;
          try {
            this.poll = await Promise.race([agy.observePoll(pid, launched), new Promise<CatalogPoll>(resolve => {
              timer = setTimeout(() => resolve('unknown'), 50);
            })]);
          } catch { /* Optional CLI evidence. */ } finally { clearTimeout(timer); }
        }
        if (agy && startupTiming.hasSubscribers) {
          startupTiming.publish({
            catalogSize: this.catalogSize, catalogPoll: this.poll,
            outcome: !signal.aborted ? 'ready' : signal.reason instanceof AcpStartupError ? signal.reason.code : 'stopped',
            handshakeMs: (this.sessionStarted ?? now) - started,
            sessionMs: this.sessionStarted === undefined ? 0 : now - this.sessionStarted,
            proxyIssue: typeof agy === 'object' ? agy.proxyIssue : undefined,
          });
        }
      });
  }

  private startProcess(command: string, args: string[], cwd: string, environment?: NodeJS.ProcessEnv): void {
    // Windows .cmd shims need cmd.exe escaping; native executables take an argument vector.
    const launch: typeof spawn = process.platform === "win32" ? createRequire(import.meta.url)("cross-spawn") : spawn;
    const child = this.child = launch(command, args, {
      cwd,
      env: new RuntimeEnvironment({ env: environment }).commandEnvironment(),
      // Own a private POSIX process group even when the command is a shell shim.
      detached: process.platform !== 'win32', windowsHide: true,
      stdio: ["pipe", "pipe", this.config.antigravity ? "ignore" : "inherit"],
    });
    child.once('spawn', () => { this.startupStage = 'initialize'; });

    child.stdout!.setEncoding("utf-8");
    child.stdout!.on("data", (chunk: string) => this.onChunk(chunk));
    // Node's close waits for every inherited pipe, even after the ACP process
    // exits. Allow its final buffered reply to drain, not an unrelated descendant.
    let drain: ReturnType<typeof setTimeout> | undefined;
    const closed = () => {
      child.off('exit', exited);
      child.off('close', closed);
      child.stdout?.off('end', eof);
      clearTimeout(drain);
      this.endTransport(new Error("ACP child closed"));
      this.settlePermissions();
      this.emit("closed");
    };
    const exited = () => {
      // The launcher may exit before close() or while handling SIGTERM. Reap
      // its private group now, not from a later timer targeting a stale PID.
      if (process.platform !== 'win32' && child.pid && this.stopping !== 'forced') {
        try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already gone */ }
      }
      drain = setTimeout(() => {
        closed();
        child.stdout?.destroy();
        child.stdin?.destroy();
      }, 200);
    };
    const eof = () => {
      // No further RPC reply is possible, even if the process remains alive.
      closed();
      this.terminate();
    };
    child.stdout!.once('end', eof);
    child.once('exit', exited);
    child.once('close', closed);
    const transportFailed = (err: NodeJS.ErrnoException) => this.failTransport(err.code === 'ENOENT'
      ? Error(`ACP command not found: ${command}. Install it, add its standard installation path, or configure an absolute path.`)
      : err);
    child.on("error", transportFailed);
    child.stdin?.on?.("error", transportFailed);
    child.stdout?.on?.("error", transportFailed);
  }

  private async initialize(opts: BridgeOpts, mcpServers: readonly AcpMcpServer[], signal: AbortSignal): Promise<void> {
    const init = await this.request("initialize", { protocolVersion: 1, clientCapabilities: {} }) as {
      protocolVersion: number; agentCapabilities?: { loadSession?: boolean; promptCapabilities?: { image?: boolean } };
    };
    signal.throwIfAborted();
    if (init?.protocolVersion !== 1) {
      if (this.config.antigravity) throw new AcpStartupError('protocol');
      throw new Error(`Unsupported ACP protocol version: ${init?.protocolVersion}`);
    }
    this.modelImages = init.agentCapabilities?.promptCapabilities?.image === true;
    if (this.config.modelTurn?.requiresImages && !this.modelImages) {
      if (this.config.antigravity) throw new AcpStartupError('images');
      throw new Error('This ACP server does not support images');
    }
    this.sessionStarted = performance.now();
    const cwd = opts.cwd ?? process.cwd();
    const oldId = opts.restoreState?.acpSessionId;
    if (opts.isRestored || opts.initialMessages?.length || oldId) {
      this.startupStage = 'session_load';
      if (typeof oldId !== "string" || !init.agentCapabilities?.loadSession) {
        if (this.config.antigravity) throw new AcpStartupError('resume');
        throw new Error("This ACP session cannot be resumed: no saved session ID or the agent does not support session/load. Create a new session to continue.");
      }
      this.loading = true;
      try {
        await this.request("session/load", { sessionId: oldId, cwd, mcpServers });
        this.sessionId = oldId;
      } finally { this.loading = false; }
    } else {
      this.startupStage = 'session_new';
      const result = await this.request("session/new", { cwd, mcpServers }) as {
        sessionId: string; models?: { currentModelId?: string; availableModels?: { modelId: string }[] };
      };
      signal.throwIfAborted();
      if (typeof result?.sessionId !== "string" || !result.sessionId) throw new Error("ACP did not return a session ID");
      this.sessionId = result.sessionId;
      const requested = this.config.modelTurn?.model;
      const current = result.models?.currentModelId;
      const available = result.models?.availableModels?.map(m => m?.modelId).filter(id => typeof id === 'string') ?? [];
      this.catalogSize = available.length;
      // Local model/effort validation is not a failed session/new RPC.
      this.startupStage = undefined;
      const modelId = typeof requested === 'function' ? requested(typeof current === 'string' ? current : undefined, available) : requested;
      if (modelId && current !== modelId) {
        this.startupStage = 'set_model';
        if (!available.includes(modelId)) throw Error(`ACP model is not available: ${modelId}`);
        await this.request('session/set_model', { sessionId: this.sessionId, modelId });
      }
    }
  }

  getRestoreState(): Record<string, unknown> { return { acpSessionId: this.sessionId }; }
  isProcessing(): boolean { return this.processing; }

  ready(): Promise<void> { return this.initPromise; }

  async submitModelPrompt(prompt: readonly object[], signal: AbortSignal, meter?: AcpPromptMeter) {
    await this.ready();
    signal.throwIfAborted();
    if (!this.config.modelTurn || !this.sessionId || this.processing) throw Error('ACP provider is unavailable');
    this.processing = true;
    this.permissionsSealed = false;
    const seal = () => { this.processing = false; this.permissionsSealed = true; };
    try {
      if (meter) meter.submitted = true;
      const result = await this.request('session/prompt', { sessionId: this.sessionId, prompt }, seal) as {
        stopReason?: string; usage?: AcpPromptMeter['usage'];
      };
      // A host finish/disconnect can close the turn during the sealed drain.
      // Keep the RPC receipt, never the session's usage_update context gauge.
      if (meter) { meter.received = true; meter.usage = result?.usage; }
      // ACP updates carry no prompt id. Two immediate callbacks can both run
      // before a separate trailing pipe write. Drain a short burst while sealed;
      // this cannot disambiguate arbitrarily late protocol violations.
      await new Promise<void>(resolve => setTimeout(() => setImmediate(resolve), 10));
      return result;
    } finally { seal(); }
  }

  async submit(text: string): Promise<{ stopReason: string }> {
    const generation = this.cancelGeneration;
    await this.initPromise;
    // A cancellation before dispatch cannot be delivered to the child retroactively.
    if (generation !== this.cancelGeneration) return { stopReason: 'cancelled' };
    if (!this.sessionId) throw new Error("session not initialized");
    if (this.processing) throw new Error("ACP turn already in progress");

    // Reject unsupported attachments instead of silently sending only text.
    let query = text;
    let parsed: { query?: unknown; images?: unknown } | null = null;
    if (this.config.promptFormat !== "text") {
      try { parsed = JSON.parse(text); } catch { /* plain text */ }
    }
    if (parsed && typeof parsed.query === "string" && Array.isArray(parsed.images)) {
      if (parsed.images.length) throw new Error("This ACP backend does not support image submissions");
      query = parsed.query;
    }

    this.processing = true;
    this.permissionsSealed = false;
    const seal = () => { this.permissionsSealed = true; this.cancelPendingPermissions(); };
    try {
      const result = await this.request("session/prompt", {
        sessionId: this.sessionId,
        prompt: [{ type: "text", text: query }],
      }, seal) as { stopReason: string };
      // The Hub treats resolved, non-cancelled submissions as completed.
      if (result?.stopReason === 'max_tokens' || result?.stopReason === 'max_turn_requests' || result?.stopReason === 'refusal')
        throw new Error(`ACP stopped: ${result.stopReason}`);
      if (result?.stopReason !== 'end_turn' && result?.stopReason !== 'cancelled')
        throw new Error('Invalid ACP prompt stop reason');
      if (this.config.emitCancelledEvent && result.stopReason === "cancelled") this.emit("event", { name: "agent:cancelled", payload: {} });
      return result;
    } finally {
      clearTimeout(this.cancelDeadline);
      this.cancelDeadline = undefined;
      this.processing = false;
    }
  }

  cancel(): void {
    this.cancelGeneration++;
    this.permissionsSealed = true;
    // A generic ACP prompt has no per-update ID. If cancellation is ignored,
    // close the transport rather than letting late output reach another turn.
    if (this.processing && !this.config.modelTurn && !this.transportError && !this.cancelDeadline) {
      this.cancelDeadline = setTimeout(() => {
        this.failTransport(new Error('ACP backend did not acknowledge cancellation'));
        this.stopProcess(true);
      }, 10_000);
    }
    if (this.sessionId) this.notify("session/cancel", { sessionId: this.sessionId });
    // A turn cancellation cannot retract a decision already submitted to the pipe.
    this.cancelPendingPermissions();
  }

  settlePermissions(): void {
    for (const finish of this.approvalWrites.values()) finish("unconfirmed");
    this.cancelPendingPermissions();
  }

  private cancelPendingPermissions(): void {
    const pending = [...this.pendingAcpPermissions.values()];
    this.pendingAcpPermissions.clear();
    for (const p of pending) p.resolve(null);
  }

  private endTransport(error: Error): void {
    this.transportError ??= error;
    for (const request of this.pending.values()) request.reject(this.transportError);
    this.pending.clear();
  }

  close(): void {
    this.permissionsSealed = true;
    const error = new Error("ACP bridge closed");
    this.environmentPreparation?.abort(error);
    // Explicit shutdown ends RPC ownership even if the child ignores EOF and SIGTERM.
    this.endTransport(error);
    this.settlePermissions();
    this.stopProcess(false);
  }

  private stopProcess(force: boolean): void {
    const child = this.child;
    if (!child || child.exitCode != null || child.signalCode != null || this.stopping === 'forced') return;
    // On Windows, ending stdin or killing cmd first can orphan the actual agent.
    if (force || process.platform === 'win32') {
      this.stopping = 'forced';
      killProcessTree(child);
      return;
    }
    if (this.stopping) return;
    this.stopping = 'graceful';
    try { child.stdin?.end(); } catch {}
    if (!killProcessTree(child, 'SIGTERM')) return;
    const deadline = setTimeout(() => this.stopProcess(true), 3000);
    deadline.unref?.();
    child.once('exit', () => clearTimeout(deadline));
  }

  /** One-shot probes have no turn to drain and must not leave a stalled child behind. */
  terminate(): void {
    this.close();
    this.stopProcess(true);
  }

  async snapshot(): Promise<ContextSnapshot> {
    throw new Error("ACP backend does not support context snapshot");
  }

  async compact(_strategy: ContextStrategy): Promise<{ before: number; after: number; evictedCount: number } | null> {
    throw new Error("ACP backend does not support context mutation");
  }

  onEvent(fn: (e: BusEvent) => void): () => void {
    this.on("event", fn);
    return () => this.off("event", fn);
  }
  onClose(fn: () => void): () => void {
    this.on("closed", fn);
    return () => this.off("closed", fn);
  }
  onError(fn: (err: Error) => void): () => void {
    this.on("error", fn);
    return () => this.off("error", fn);
  }

  // ── Wire ──

  private onChunk(chunk: string): void {
    if (this.transportError) return;
    const offset = this.buf.length;
    this.buf += chunk;
    // stdout is newline-delimited JSON. Scan only fresh data on fragmented
    // lines and bound each record, not the sum of unrelated records.
    const maxLine = 16 * 1024 * 1024;
    let idx = this.buf.indexOf('\n', offset);
    while (true) {
      if ((idx < 0 ? this.buf.length : idx) > maxLine) {
        this.buf = '';
        this.failTransport(new Error('ACP message exceeds the 16 Mi character limit'));
        return;
      }
      if (idx < 0) break;
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      idx = this.buf.indexOf('\n');
      if (!line) continue;
      let msg: JsonRpcMessage;
      try { msg = JSON.parse(line); } catch { continue; }
      // A child owns only its own protocol stream, never the Hub process.
      if (!msg || typeof msg !== "object" || Array.isArray(msg) || msg.jsonrpc !== "2.0"
        || (msg.id !== undefined && typeof msg.id !== "string" && typeof msg.id !== "number")
        || (msg.method !== undefined && typeof msg.method !== "string")) continue;
      try { this.dispatch(msg); }
      catch (err) {
        this.emit("event", { name: "ui:error", payload: { message: this.config.antigravity ? 'Invalid ACP message.' : `Invalid ACP message: ${String(err)}` } });
      }
    }
  }

  private dispatch(msg: JsonRpcMessage): void {
    if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error && this.config.antigravity) {
          const catalogTLS = this.config.denyPermissions && this.startupStage === 'session_new' &&
            msg.result === undefined && msg.error.code === -32603 && typeof msg.error.message === 'string' &&
            /^(?:Post "https:\/\/[^"\s]+": )?net\/http: TLS handshake timeout$/.test(msg.error.message);
          p.reject(loginRequired(msg.error) ? new AcpStartupError('login_required')
            : catalogTLS ? new CatalogNetworkError('session_new')
            : this.startupStage ? this.startupFailure() : new Error('Antigravity ACP request failed.'));
        } else if (msg.error) {
          let message = msg.error.message;
          try { message = this.config.formatRpcError?.(msg.error) ?? message; } catch { /* keep the wire error */ }
          p.reject(new Error(message));
        } else p.resolve(msg.result);
      }
      return;
    }

    if (msg.method && msg.id !== undefined) {
      this.handleRequest(msg);
      return;
    }

    if (msg.method === "session/update") {
      const params = msg.params as { sessionId?: string; update?: Record<string, unknown> };
      if (this.config.modelTurn) {
        const observe = this.config.modelTurn.initialContextWindow;
        if (observe && !this.processing && params?.update?.sessionUpdate === 'usage_update') {
          const { size } = params.update;
          // session/new and its first update may share one stdout chunk. Let
          // initialize store the session ID before checking the update's owner.
          if (typeof size === 'number' && Number.isSafeInteger(size) && size > 0) queueMicrotask(() => {
            if (this.sessionId && params.sessionId === this.sessionId) observe(size);
          });
        }
        if (this.processing && params?.sessionId === this.sessionId && params.update) this.config.modelTurn.update(params.update);
        return;
      }
      if (!this.loading && this.processing && !this.permissionsSealed && params?.update &&
          (params.sessionId === undefined || params.sessionId === this.sessionId)) {
        for (const e of this.translator.translateUpdate(params.update)) {
          this.emit("event", e);
        }
      }
    }
  }

  private handleRequest(msg: JsonRpcMessage): void {
    if (msg.method === "session/request_permission") {
      const requestId = msg.id!;
      const p = (msg.params ?? {}) as AcpPermissionRequest;
      const cancel = () => this.send({ jsonrpc: '2.0', id: requestId, result: { outcome: { outcome: 'cancelled' } } });
      if (this.permissionsSealed || (p.sessionId !== undefined && p.sessionId !== this.sessionId)) return cancel();
      if (this.config.modelTurn || this.config.denyPermissions) {
        const turn = !this.config.denyPermissions && this.processing && p.sessionId === this.sessionId && this.config.modelTurn;
        const recognized = turn && turn.authorizeMcp?.(p.toolCall);
        // Grant just this hop to the MCP server. Never select a persistent
        // permission, including through an ambiguous option ID.
        const options = Array.isArray(p.options) ? p.options : [];
        const once = recognized && options.find(o => o?.kind === 'allow_once' && typeof o.optionId === 'string' && o.optionId.trim());
        const allow = once && !options.some(o => o !== once && o?.optionId === once.optionId);
        if (turn && !allow) turn.permissionBlocked?.(recognized ? 'no-once' : 'unrecognized');
        const outcome = allow ? { outcome: 'selected', optionId: once.optionId } : { outcome: 'cancelled' };
        this.send({ jsonrpc: "2.0", id: requestId, result: { outcome } });
        return;
      }
      const params = p;
      const options = Array.isArray(params.options) ? params.options : [];
      if (!options.length || options.some(o => !o || typeof o.optionId !== 'string' || !o.optionId.trim() ||
          typeof o.name !== 'string' || (o.kind !== undefined && typeof o.kind !== 'string')) ||
          new Set(options.map(o => o.optionId)).size !== options.length) return cancel();
      // Never turn a hub preference into a persistent rule in another client.
      const once = this.autoApproveOnce && onceOption(options, 'allow_once');
      if (once) {
        this.send({ jsonrpc: '2.0', id: requestId, result: { outcome: { outcome: 'selected', optionId: once.optionId } } });
        return;
      }
      const kind = mapAcpKind(params.toolCall?.kind ?? params.kind);
      const title = (typeof params.toolCall?.title === "string" ? params.toolCall.title : "") || (typeof params.description === "string" ? params.description.trim() : "")
        || options.map((o) => o.name).join(" / ")
        || "ACP permission request";
      const description = typeof params.description === "string" ? params.description.trim() : "";

      // JSON-RPC IDs may be reused after a response. Each visible approval needs its own identity.
      const publicRequestId = randomUUID();

      // 30-second timeout: auto-deny if no response from the hub.
      const timer = setTimeout(() => {
        const p = this.pendingAcpPermissions.get(publicRequestId);
        if (p) {
          this.pendingAcpPermissions.delete(publicRequestId);
          p.resolve(pickRejectOption(options));
        } else this.approvalWrites.get(publicRequestId)?.("unconfirmed");
      }, 30_000);

      const expiresAt = Date.now() + 30_000;
      this.pendingAcpPermissions.set(publicRequestId, {
        resolve: (optionId, approved = false) => {
          if (approved && Date.now() >= expiresAt) {
            optionId = pickRejectOption(options);
            approved = false;
          }
          const chosen = options.find(o => o.optionId === optionId);
          const outcome = chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" };
          const reply: JsonRpcMessage = { jsonrpc: "2.0", id: requestId, result: { outcome } };
          const report = (result: PermissionOutcome) => {
            clearTimeout(timer);
            this.emit("event", { name: "permission:resolved", payload: {
              requestId: publicRequestId, outcome: result,
            } });
            return result;
          };
          if (!approved || !chosen || this.transportError) {
            this.send(reply); return report("denied");
          }
          return new Promise<PermissionOutcome>(resolve => {
            const finish = (result: PermissionOutcome) => {
              if (!this.approvalWrites.delete(publicRequestId)) return;
              report(result); resolve(result);
            };
            this.approvalWrites.set(publicRequestId, finish);
            this.send(reply, err => finish(err ? "denied" : "approved"));
          });
        },
        options,
      });
      const extended = extendedOption(options);
      this.emit("event", {
        name: "permission:request",
        payload: {
          requestId: publicRequestId,
          kind,
          title,
          description,
          expiresAt,
          requiresDesktop: !onceOption(options, "allow_once"),
          acpExtendedOption: extended?.name || extended?.optionId || null,
        },
      });
      return;
    }
    this.send({ jsonrpc: "2.0", id: msg.id!, error: { code: -32601, message: `Method not found: ${msg.method}` } });
  }

  decidePermission(requestId: string, outcome: string, sessionWide?: boolean): void | PermissionOutcome | Promise<PermissionOutcome> {
    const pending = this.pendingAcpPermissions.get(requestId);
    if (!pending) return;
    this.pendingAcpPermissions.delete(requestId);
    const allowed = sessionWide ? extendedOption(pending.options) : onceOption(pending.options, "allow_once");
    return pending.resolve(outcome === "approved" ? allowed?.optionId ?? null : pickRejectOption(pending.options), outcome === "approved");
  }

  private request(method: string, params: unknown, seal?: () => void): Promise<unknown> {
    if (this.transportError) return Promise.reject(this.transportError);
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      // Seal the stream synchronously; a single stdout chunk may contain later updates.
      this.pending.set(id, seal ? { resolve: value => { seal(); resolve(value); }, reject: error => { seal(); reject(error); } } : { resolve, reject });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  private failTransport(err: Error): void {
    if (this.transportError) return;
    if (this.config.antigravity) err = this.startupStage ? this.startupFailure() : new Error('Antigravity ACP connection failed.');
    this.endTransport(err);
    // Initialization can fail before the Hub has installed its listener.
    if (this.listenerCount("error")) this.emit("error", err);
    this.close();
  }

  private send(msg: JsonRpcMessage, written?: (err?: Error | null) => void): void {
    if (this.transportError) { written?.(this.transportError); return; }
    try {
      const input = this.child?.stdin;
      if (!input?.writable) throw new Error("ACP input closed");
      input.write(JSON.stringify(msg) + "\n", written);
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      written?.(error); this.failTransport(error);
    }
  }
}
