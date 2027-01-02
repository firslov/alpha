import * as fs from "node:fs";
import path from "node:path";

export type RequestPhase = "request" | "headers" | "streaming" | "complete" | "error" | "cancelled" | "unobserved";
export interface RequestDiagnostic {
  requestId: string;
  phase: RequestPhase;
  elapsedMs: number;
  transport?: 'chromium' | 'undici' | 'websocket';
  /** JSON bytes handed to the selected transport, excluding framing and compression. */
  wireBytes?: number;
  incremental?: boolean;
  wsReused?: boolean;
  wsReconnect?: boolean;
  upgradeStatus?: number;
  connectMs?: number;
  headerQueueMs?: number;
  headerLimit?: number;
  /** Other admitted uploads for this account/policy, excluding the queue. */
  activeHeaders?: number;
  fallback?: 'handshake' | 'cooldown' | 'upgrade' | 'busy' | 'size' | 'policy' | 'previous' | 'legacy';
  /** Handoff to the transport, not a socket write or connection duration. */
  dispatchMs?: number;
  /** Other observed Codex fetches awaiting headers at start, not socket count. */
  pendingHeaders?: number;
  headersMs?: number;
  /** Undici request:bodySent, not server acknowledgement. */
  bodySentMs?: number;
  alpn?: 'h2' | 'http/1.1';
  /** Selected policy only. System/PAC and NO_PROXY may choose direct. */
  networkPolicy?: 'default' | 'direct';
  socketSeen?: boolean;
  sendHeadersMs?: number;
  firstEventMs?: number;
  firstTextMs?: number;
  firstArgsMs?: number;
  requestBytes?: number;
  responseBytes?: number;
  inputTokens?: number;
  cachedTokens?: number;
  commonInputItems?: number;
  previousInputItems?: number;
  instructionsChanged?: boolean;
  toolsChanged?: boolean;
  routeChanged?: boolean;
  status?: number;
  code?: string;
}
export type CompactionPhase = 'compacting' | 'summarizing' | 'checkingContext';
export const requestPhases = ['sending','slowHeaders','waiting','slowTotal','slowReply','generating','retrying','clear',
  'compacting','summarizing','checkingContext'] as const;
export type RequestStatus = { phase: typeof requestPhases[number] };
const phases = new Set<RequestPhase>(["request", "headers", "streaming", "complete", "error", "cancelled", "unobserved"]);
// Preserve transport causes from Node/undici and Electron without recording
// addresses, proxy URLs or arbitrary exception text.
const codes = new Set([
  "ENOTFOUND", "EAI_AGAIN", "ERR_NAME_NOT_RESOLVED", "ERR_PROXY_CONNECTION_FAILED", "ERR_TUNNEL_CONNECTION_FAILED",
  "ERR_HTTP2_PROTOCOL_ERROR", "ERR_CONNECTION_RESET", "ERR_CONNECTION_CLOSED", "ERR_CONNECTION_REFUSED", "ERR_TIMED_OUT",
  "ERR_SSL_PROTOCOL_ERROR", "ERR_TLS_CERT_ALTNAME_INVALID", "CERT_HAS_EXPIRED", "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT", "UND_ERR_SOCKET", "STREAM_ENDED", "HTTP_ERROR", "UPSTREAM_ERROR",
  "NETWORK_ERROR", "UPSTREAM_HEADERS_TIMEOUT", "UPSTREAM_IDLE_TIMEOUT", "REQUEST_TIMEOUT", "OBSERVATION_LIMIT",
]);
export function requestErrorCode(error: unknown): string {
  const err = error as { code?: unknown; message?: unknown; cause?: { code?: unknown } } | null;
  for (const code of [err?.code, err?.cause?.code]) if (typeof code === "string" && codes.has(code)) return code;
  const message = typeof err?.message === "string" ? err.message : "";
  for (const code of codes) if (message.includes(code)) return code;
  return "NETWORK_ERROR";
}

/** Both the kernel's deadlines and a user stopping the turn abort fetch.
 * Preserve the deadline cause even when Chromium reports only AbortError. */
export function requestFailure(error: unknown, signal?: AbortSignal | null): { phase: "error" | "cancelled"; code?: string } {
  const reason = (signal?.aborted ? signal.reason : error) as { name?: string; message?: unknown } | undefined;
  if (reason?.name === "TimeoutError") return { phase: "error", code: "REQUEST_TIMEOUT" };
  const timeout = typeof reason?.message === "string"
    ? /^Codex upstream timed out waiting for (response headers|stream data) after \d+(?:\.\d+)?s$/.exec(reason.message) : null;
  if (timeout) return { phase: "error", code: timeout[1] === "response headers" ? "UPSTREAM_HEADERS_TIMEOUT" : "UPSTREAM_IDLE_TIMEOUT" };
  return signal?.aborted ? { phase: "cancelled" } : { phase: "error", code: requestErrorCode(error) };
}

// Child and foreground diagnostics must enforce the same strict allowlist.
function routeFields(event: RequestDiagnostic) {
  const row: Record<string, string | number | boolean> = {};
  if (event.transport === 'chromium' || event.transport === 'undici' || event.transport === 'websocket') row.transport = event.transport;
  if (event.fallback && ['handshake','cooldown','upgrade','busy','size','policy','previous','legacy'].includes(event.fallback)) row.fallback = event.fallback;
  for (const field of ['incremental','wsReused','wsReconnect'] as const) {
    if (typeof event[field] === 'boolean') row[field] = event[field];
  }
  for (const field of ['wireBytes','upgradeStatus','connectMs','headerQueueMs','headerLimit','activeHeaders'] as const) {
    const n = event[field];
    if (typeof n === 'number' && Number.isFinite(n) && n >= 0) row[field] = Math.round(n);
  }
  if (event.networkPolicy === 'default' || event.networkPolicy === 'direct') row.networkPolicy = event.networkPolicy;
  if (event.alpn === 'h2' || event.alpn === 'http/1.1') row.alpn = event.alpn;
  return row;
}

/** A small rotating log with a strict schema. No URL, prompt, model output,
 * headers, file paths or arbitrary error messages may enter this file. */
export function logRequest(directory: string, sessionId: string, attempt: number, event: RequestDiagnostic): void {
  if (!/^[\w-]{1,80}$/.test(sessionId) || !/^[\w-]{1,80}$/.test(event.requestId) || !phases.has(event.phase)) return;
  const row: Record<string, unknown> = { ts: new Date().toISOString(), sessionId, requestId: event.requestId, phase: event.phase, ...routeFields(event) };
  const pending = event.pendingHeaders;
  if (pending !== undefined && Number.isSafeInteger(pending) && pending >= 0) row.pendingHeaders = pending;
  for (const [key, value] of Object.entries({ attempt, elapsedMs: event.elapsedMs, dispatchMs: event.dispatchMs,
    headersMs: event.headersMs, bodySentMs: event.bodySentMs,
    requestBytes: event.requestBytes, responseBytes: event.responseBytes, status: event.status,
    sendHeadersMs: event.sendHeadersMs, firstEventMs: event.firstEventMs, firstTextMs: event.firstTextMs, firstArgsMs: event.firstArgsMs })) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) row[key] = Math.round(value);
  }
  if (event.phase === 'complete') {
    for (const field of ['instructionsChanged','toolsChanged','routeChanged','socketSeen'] as const) {
      if (typeof event[field] === 'boolean') row[field] = event[field];
    }
    for (const field of ['commonInputItems','previousInputItems','inputTokens','cachedTokens'] as const) {
      const n = event[field];
      if (n !== undefined && Number.isSafeInteger(n) && n >= 0) row[field] = n;
    }
  }
  if (event.code && codes.has(event.code)) row.code = event.code;
  appendDiagnostic(directory, 'requests.jsonl', row);
}

function appendDiagnostic(directory: string, name: 'requests.jsonl' | 'model-timing.jsonl' | 'child-timing.jsonl', row: Record<string, unknown>) {
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = path.join(directory, name);
    if (fs.existsSync(file) && fs.statSync(file).size >= 2 * 1024 * 1024) {
      fs.rmSync(`${file}.1`, { force: true });
      fs.renameSync(file, `${file}.1`);
    }
    fs.appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch { /* Diagnostics must never interrupt a model request. */ }
}

type ChildAttempt = { queued: number; started?: number; ended?: number; firstChunkMs?: number; route?: ReturnType<typeof routeFields>;
  firstByteMs?: number; code?: string; status?: number; retry?: string; outcome?: string };

// One serial stream per child. Keep only the current attempt, not a transcript.
// The retry owner decides whether to back off after the iterator has unwound.
export class ChildTiming {
  private active?: ChildAttempt;
  private timer?: ReturnType<typeof setTimeout>;
  private phase = '';
  private closed = false;
  private attempts = 0;
  private totals = { queueMs: 0, retryMs: 0, retries: 0, firstByteMs: 0, bytesSeen: 0, firstChunkMs: 0, chunksSeen: 0, lastRetry: '' };
  constructor(private directory: string, private sessionId: string, private subagentId: string,
    private notify: (phase: string, reason?: string) => void, private now = () => performance.now()) {}

  private show(phase: string, reason?: string) {
    if (this.closed || this.phase === phase) return;
    this.phase = phase;
    try { this.notify(phase, reason); } catch { /* Reporting must not change the run. */ }
  }
  queue() {
    if (this.closed) return;
    this.flush();
    this.active = { queued: this.now() };
    this.timer = setTimeout(() => this.show('queued'), 150);
  }
  start() {
    clearTimeout(this.timer);
    const row = this.active;
    if (!row) return;
    row.started = this.now();
    this.attempts++;
    this.show('waiting');
    return row;
  }
  // Transport bytes and SDK chunks are different milestones. A provider
  // without wire observation must not report a fabricated first byte.
  observe() {
    const row = this.active;
    if (!row) return;
    return (event: RequestDiagnostic) => {
      if (this.active !== row || row.ended !== undefined) return;
      if (event.phase === 'request') {
        // A 401 refresh starts a second upstream request in the same client attempt.
        row.route = undefined;
        row.status = undefined;
        row.code = undefined;
      } else if (event.transport || event.headerLimit !== undefined) row.route = routeFields(event);
      if (event.phase === 'streaming') row.firstByteMs ??= event.elapsedMs;
      if (event.phase === 'error' && event.code && codes.has(event.code)) row.code = event.code;
      if (event.status !== undefined && Number.isInteger(event.status)) row.status = event.status;
    };
  }
  chunk(row: ChildAttempt, chunk: unknown) {
    if (this.active !== row || row.started === undefined || row.ended !== undefined) return;
    row.firstChunkMs ??= this.now() - row.started;
    const d = (chunk as {choices?: {delta?: Record<string,unknown>}[]} | null)?.choices?.[0]?.delta;
    if (d?.content || (Array.isArray(d?.tool_calls) && d.tool_calls.length)) this.show('streaming');
    else if (d?.reasoning_content || d?.reasoning) this.show('thinking');
  }
  end(row: ChildAttempt, outcome: 'ended'|'error'|'cancelled'|'closed') {
    if (this.active !== row) return;
    row.ended = this.now();
    row.outcome = outcome;
    this.show('clear');
  }
  retry(message: string) {
    const row = this.active;
    if (!row || row.retry) return false;
    const match = /^\((rate limited|error (\d{3}|network)), retrying in \d+s — attempt \d+(?:\/\d+)?\)$/.exec(message);
    if (!match && !/^\(context overflow — compacted .* tokens, retrying\)$/.test(message)) return false;
    const status = match?.[2] ?? (match ? '429' : 'context');
    // Keep explicit HTTP/context reasons; a generic network retry can be
    // refined by its wire cause. The raw (allowlisted) code stays on the row.
    row.retry = status === 'network' && row.code && row.code !== 'HTTP_ERROR' ? row.code : status;
    this.totals.lastRetry = row.retry;
    this.totals.retries++;
    this.show('retrying', row.retry);
    return true;
  }
  private flush() {
    clearTimeout(this.timer);
    const row = this.active;
    if (!row) return;
    this.active = undefined;
    const now = this.now(), { started, ended, firstByteMs, firstChunkMs, status, code, retry } = row;
    const queueMs = (started ?? now) - row.queued;
    const retryMs = retry && ended !== undefined ? now - ended : 0;
    this.totals.queueMs += queueMs;
    this.totals.retryMs += retryMs;
    if (firstByteMs !== undefined) { this.totals.firstByteMs += firstByteMs; this.totals.bytesSeen++; }
    if (firstChunkMs !== undefined) { this.totals.firstChunkMs += firstChunkMs; this.totals.chunksSeen++; }
    if ([this.sessionId,this.subagentId].every(id => /^[\w-]{1,80}$/.test(id)))
      appendDiagnostic(this.directory, 'child-timing.jsonl', {
        ts: new Date().toISOString(), sessionId: this.sessionId, subagentId: this.subagentId, ...row.route,
        attempt: started === undefined ? undefined : this.attempts, outcome: row.outcome ?? (started === undefined ? 'not_sent' : 'interrupted'),
        queueMs: Math.round(queueMs), firstByteMs, firstChunkMs: firstChunkMs === undefined ? undefined : Math.round(firstChunkMs),
        streamMs: started === undefined ? undefined : Math.round((ended ?? now) - started), status, code, retry, retryMs: Math.round(retryMs),
      });
  }
  finish() {
    this.closed = true;
    this.flush();
    const t = this.totals;
    return { queueMs: Math.round(t.queueMs), retries: t.retries, retryMs: Math.round(t.retryMs), lastRetry: t.lastRetry || undefined,
      avgFirstByteMs: t.bytesSeen ? Math.round(t.firstByteMs/t.bytesSeen) : undefined,
      avgFirstChunkMs: t.chunksSeen ? Math.round(t.firstChunkMs/t.chunksSeen) : undefined };
  }
}

type ActiveTiming = { admittedAt?: number; firstDeltaAt?: number; firstReplyAt?: number; signal?: AbortSignal };
/** Model-attempt wall time, separate from transport, compaction, tool and UI
 * timings. No payload, model/account identity or exception text is stored. */
export class ModelTiming {
  private active = new Set<ActiveTiming>();
  constructor(private directory:string, private sessionId:string, private clock:()=>number = ()=>performance.now()) {}
  private currentAttempt() {
    let current: ActiveTiming | undefined;
    for (const attempt of this.active) {
      if (attempt.admittedAt===undefined || attempt.signal?.aborted) continue;
      // Concurrent foreground attempts cannot unambiguously own a bus event.
      if (current) return;
      current=attempt;
    }
    return current;
  }
  // An assistant role, keepalive or usage-only chunk is not generated output.
  firstDelta(chunk: unknown) {
    const current=this.currentAttempt();
    if (!current || current.firstDeltaAt!==undefined) return;
    const delta=(chunk as {choices?: {delta?: Record<string,unknown>}[]} | null)?.choices?.[0]?.delta;
    if (!delta) return;
    const text=(x:unknown)=>typeof x==='string' && x.length>0;
    if (text(delta.content) || text(delta.reasoning_content) || text(delta.reasoning) ||
        (Array.isArray(delta.tool_calls) && delta.tool_calls.some(c=>text(c?.function?.name)||text(c?.function?.arguments)))) {
      current.firstDeltaAt=this.clock();
      return true;
    }
  }
  firstReply() {
    const current=this.currentAttempt();
    if (current && current.firstReplyAt===undefined) current.firstReplyAt=this.clock();
  }
  async *measure<T>(open:(onAdmitted:()=>void)=>AsyncIterable<T>, signal?:AbortSignal):AsyncGenerator<T> {
    const started=this.clock(), attempt:ActiveTiming={signal};
    this.active.add(attempt);
    let outcome='closed';
    try {
      yield* open(()=>{attempt.admittedAt ??= this.clock();});
      outcome='stream_ended';
    } catch (err) {
      outcome='error';
      throw err;
    } finally {
      this.active.delete(attempt);
      if (signal?.aborted) outcome='cancelled';
      if (/^[\w-]{1,80}$/.test(this.sessionId)) {
        const ended=this.clock(), {admittedAt,firstReplyAt}=attempt;
        appendDiagnostic(this.directory,'model-timing.jsonl',{
          ts:new Date().toISOString(),sessionId:this.sessionId,outcome,elapsedMs:Math.round(ended-started),
          ...(admittedAt===undefined ? {} : {queueMs:Math.round(admittedAt-started),streamMs:Math.round(ended-admittedAt),
            ...(attempt.firstDeltaAt===undefined ? {} : {firstDeltaMs:Math.round(attempt.firstDeltaAt-admittedAt)}),
            ...(firstReplyAt===undefined ? {} : {firstReplyMs:Math.round(firstReplyAt-admittedAt)})}),
        });
      }
    }
  }
}

/** UI state belongs to one main-agent turn. Late cancellation/completion from
 * an old request cannot change another turn or another conversation. */
export class RequestMonitor {
  private active = false;
  private current = "";
  private attempt = 1;
  private phase: RequestStatus["phase"] = "clear";
  private attempts = new Map<string, number>();
  constructor(private directory: string, private sessionId: string, private publish: (status: RequestStatus) => void,
    private clock = () => Math.floor(globalThis.performance?.now() ?? Date.now())) {}
  private alarm?: ReturnType<typeof setTimeout>;
  private disarm(): void {
    clearTimeout(this.alarm);
    this.alarm = undefined;
  }
  private requestStart = 0;
  compaction(phase: CompactionPhase | 'clear'): void {
    if (!this.active) return;
    if (phase === 'clear' && this.phase !== 'compacting' && this.phase !== 'summarizing' && this.phase !== 'checkingContext') return;
    // An overflow can follow a failed attempt whose late frames still arrive.
    this.current = '';
    this.show(phase);
  }
  private show(phase: RequestStatus["phase"], headerWait = 0): void {
    this.disarm();
    // Keep one alarm and an absolute stage deadline. A busy event loop can
    // deliver the cumulative reminder late, but must not extend the next wait.
    if (phase === 'sending' || phase === 'waiting' || phase === 'slowTotal') {
      const cumulative = phase === 'waiting' && headerWait > 0;
      const delay = cumulative ? 10_000 - headerWait : phase === 'slowTotal' ? headerWait : 10_000;
      const replyDue = this.requestStart + headerWait + 10_000;
      const alarm = setTimeout(() => {
        if (this.alarm !== alarm || !this.active || this.phase !== phase) return;
        const remaining = cumulative ? replyDue - this.clock() : 0;
        if (remaining > 0) this.show('slowTotal', remaining);
        else this.show(phase === 'sending' ? 'slowHeaders' : 'slowReply');
      }, delay);
      alarm.unref?.();
      this.alarm = alarm;
    }
    if (this.phase === phase) return;
    this.phase = phase;
    try { this.publish({ phase }); } catch { /* Status is observational. */ }
  }
  begin(): void { this.end(); this.active = true; this.attempt = 1; }
  end(): void { this.disarm(); this.active = false; this.current = ""; this.phase = "clear"; }
  generated(): void {
    if (this.active && this.attempts.has(this.current) && (this.phase === 'waiting' || this.phase === 'slowTotal' || this.phase === 'slowReply')) this.show('generating');
  }
  output(): void { if (this.active && this.current) this.show("clear"); }
  retry(message: unknown): boolean {
    // Match only the kernel's main-loop retry notice, never arbitrary UI text.
    if (!this.active || !this.current || typeof message !== "string") return false;
    const match = /^\((?:rate limited|error (?:\d{3}|network)), retrying in \d+s — attempt (\d+)\/(\d+)\)$/.exec(message);
    if (!match) return false;
    this.attempt = Number(match[1]);
    this.show("retrying");
    return true;
  }
  private timers = new Set<(id: string, phase: RequestPhase, ms: number) => void>();
  onTiming(fn: (id: string, phase: RequestPhase, ms: number) => void): () => void {
    this.timers.add(fn);
    return () => { this.timers.delete(fn); };
  }
  observe(event: RequestDiagnostic): void {
    for (const fn of this.timers) {
      try { fn(event.requestId, event.phase, event.elapsedMs); } catch { /* Profiling must not prevent timer cleanup. */ }
    }
    if (event.phase === "request") {
      // Retain an old request's attempt until its asynchronous cancel settles.
      // Bound bookkeeping even if an abandoned response is never consumed.
      if (this.attempts.size >= 64) this.attempts.delete(this.attempts.keys().next().value!);
      this.attempts.set(event.requestId, this.attempt);
      if (this.active) this.current = event.requestId;
    }
    logRequest(this.directory, this.sessionId, this.attempts.get(event.requestId) ?? 1, event);
    if (this.active && this.current === event.requestId && this.attempts.has(event.requestId)) {
      if (event.phase === 'request') {
        this.requestStart = this.clock();
        this.show('sending');
      } else if (event.phase === 'headers' && (this.phase === 'sending' || this.phase === 'slowHeaders')) {
        const elapsed = Math.max(0, this.clock() - this.requestStart);
        if (event.status !== undefined && (event.status < 200 || event.status >= 300)) this.show('clear');
        else if (elapsed >= 10_000 || this.phase === 'slowHeaders') this.show('slowTotal', 10_000);
        else this.show('waiting', elapsed);
      } else if (event.phase === "complete") { this.show("clear"); this.attempt = 1; this.current = ""; }
      // An oversized terminal may have completed a tool round. Default the
      // next request to a fresh attempt; an explicit kernel retry notice will
      // still override it. Retain current so that notice remains recognizable.
      else if (event.phase === 'error' || event.phase === 'cancelled' || event.phase === 'unobserved') {
        this.disarm();
        if (event.phase === 'unobserved') this.attempt = 1;
        if (event.phase !== 'error' || this.phase !== 'sending') this.show('clear');
      }
    }
    if (["complete", "error", "cancelled", "unobserved"].includes(event.phase)) this.attempts.delete(event.requestId);
  }
}
