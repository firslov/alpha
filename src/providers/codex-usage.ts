import { hash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { requestFailure, type RequestDiagnostic } from "../request-diagnostics.js";

/** Preserve usage before agent-sh 0.16's translator defaults missing cache counts
 * to zero. The observer forwards response bytes unchanged and only retains a
 * whitelist of numeric usage fields, never prompts, headers or credentials. */
export interface CodexUsage {
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  input_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  output_tokens_details?: { reasoning_tokens?: number };
}

const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
export function usageCounters(value: any): CodexUsage {
  const out: CodexUsage = {};
  for (const key of ["input_tokens", "output_tokens", "total_tokens"] as const) {
    if (count(value?.[key])) out[key] = value[key];
  }
  for (const key of ["cached_tokens", "cache_write_tokens"] as const) {
    if (count(value?.input_tokens_details?.[key]) &&
        (out.input_tokens === undefined || value.input_tokens_details[key] <= out.input_tokens)) {
      (out.input_tokens_details ??= {})[key] = value.input_tokens_details[key];
    }
  }
  if (count(value?.output_tokens_details?.reasoning_tokens) &&
      (out.output_tokens === undefined || value.output_tokens_details.reasoning_tokens <= out.output_tokens)) {
    out.output_tokens_details = { reasoning_tokens: value.output_tokens_details.reasoning_tokens };
  }
  return out;
}

/** A bounded, observational SSE parser; parse failures never interrupt output. */
export function usageObserver(onUsage: (usage: CodexUsage) => void, onTerminal?: (failed: boolean) => void, onLimit?: (mayBeTerminal: boolean) => void,
  onFirst?: (key: 'firstEventMs' | 'firstTextMs' | 'firstArgsMs') => void) {
  let seenEvent = false, seenText = false, seenArgs = false;
  const decoder = new TextDecoder();
  const limit = 4 * 1024 * 1024;
  const terminals = ["response.completed", "response.done", "response.incomplete", "response.failed", "error"];
  let buffer = "", tail = "", skipping = false;
  const consume = (block: string) => {
    try {
      // Match the kernel's parseBlock: remove one optional field space, then
      // trim the joined payload, not each continuation line independently.
      const data = block.split(/\r?\n/).filter(line => line.startsWith("data:"))
        .map(line => line.slice(5).replace(/^ /, "")).join("\n").trim();
      // The upstream Codex protocol requires an explicit response terminal
      // event. A bare [DONE] is ignored by the kernel and cannot prove success.
      if (!data || data === "[DONE]") return;
      const event = JSON.parse(data);
      if (onFirst && typeof event?.type === 'string' && event.type) {
        try {
          if (!seenEvent) { seenEvent = true; onFirst('firstEventMs'); }
          if (typeof event.delta === 'string' && event.delta.length) {
            if (!seenText && event.type === 'response.output_text.delta') { seenText = true; onFirst('firstTextMs'); }
            if (!seenArgs && event.type === 'response.function_call_arguments.delta') { seenArgs = true; onFirst('firstArgsMs'); }
          }
        } catch { /* Timing must never suppress usage or terminal events. */ }
      }
      if (["response.completed", "response.done", "response.incomplete"].includes(event.type)
          && event.response?.usage && typeof event.response.usage === "object") {
        // An empty duplicate terminal must not replace a reported sample.
        const usage = usageCounters(event.response.usage);
        if (Object.keys(usage).length) onUsage(usage);
      }
      if (terminals.includes(event.type)) {
        onTerminal?.(["response.failed", "error"].includes(event.type));
      }
    } catch { /* Malformed diagnostics must not affect the provider stream. */ }
  };
  // JSON.parse uses the last duplicate key. A nonterminal prefix is only
  // evidence while no later top-level key can override it. For large frames
  // scan structure once without retaining values or parsing unbounded JSON.
  let scan: ((part: string) => void) | undefined;
  const skip = () => {
    skipping = true;
    const prefix = /(?:^|\n)data:[ \t]*\{[ \t]*"type"[ \t]*:[ \t]*"(response\.[\w.]+)"[ \t]*[,}]/.exec(buffer.slice(0, 1024));
    const ambiguous = () => { scan = undefined; try { onLimit?.(true); } catch {} };
    if (!prefix || terminals.includes(prefix[1]) || /^data:/m.test(buffer.slice(0,prefix.index))) return ambiguous();
    try { onLimit?.(false); } catch {}
    let depth = 1, quoted = false, escaped = false, key = false, name = '';
    // Only data: lines reach parseBlock. Ignore comments and other SSE fields,
    // including those whose prefix is split across transport reads.
    let field = 5;
    const nextSpecial = /["\\\n]/g;
    scan = part => {
      for (let i = 0; i < part.length; i++) {
        if (quoted && !key && !escaped) {
          nextSpecial.lastIndex = i;
          if (!nextSpecial.test(part)) break;
          i = nextSpecial.lastIndex - 1;
        }
        const c = part[i];
        if (c === '\n') { field = 0; continue; }
        if (field !== 5) { field = c === 'data:'[field] ? field + 1 : -1; continue; }
        if (quoted) {
          if (c === '"' && !escaped) {
            if (key && /^(?:t|\\u0074)(?:y|\\u0079)(?:p|\\u0070)(?:e|\\u0065)$/.test(name)) return ambiguous();
            quoted = key = false;
          } else {
            if (key && name.length <= 24) name += c;
            escaped = !escaped && c === '\\';
          }
        } else if (c === '"') { quoted = true; name = ''; }
        else if (c === '{' || c === '[') depth++;
        else if (c === '}' || c === ']') depth--;
        else if (c === ',' && depth === 1) key = true;
      }
    };
    scan(buffer.slice(prefix.index + prefix[0].length - 1));
  };
  const feed = (text: string) => {
    // Only the last three characters can begin a delimiter across reads.
    // Never rescan the accumulated event when a large frame arrives in pieces.
    const chunk = tail + text, separator = /\r?\n\r?\n/g;
    let start = 0, boundary: RegExpExecArray | null;
    while ((boundary = separator.exec(chunk))) {
      if (!skipping && buffer.length + boundary.index - start <= limit) consume(buffer + chunk.slice(start, boundary.index));
      else {
        if (!skipping) skip();
        scan?.(chunk.slice(start, boundary.index));
      }
      buffer = "";
      scan = undefined;
      skipping = false;
      start = separator.lastIndex;
    }
    const end = Math.max(start, chunk.length - 3);
    tail = chunk.slice(end);
    if (skipping) scan?.(chunk.slice(start, end));
    else {
      buffer += chunk.slice(start, end);
      if (buffer.length > limit) { skip(); buffer = ""; }
    }
  };
  return (bytes?: Uint8Array) => {
    if (bytes) {
      // A single fetch chunk can itself be large; bound decoded scratch space.
      for (let i = 0; i < bytes.length; i += 65536) feed(decoder.decode(bytes.subarray(i, i + 65536), { stream: true }));
    } else {
      feed(decoder.decode());
      buffer += tail;
      tail = "";
      if (!skipping && buffer) {
        if (buffer.length <= limit) consume(buffer);
        else skip();
      }
      buffer = "";
    }
  };
}

// Compare the final wire projection, not the stored history. Only counts and
// change flags leave this observer. No body or digest goes to disk or the UI.
function wireShape(body: unknown, bytes?: number, parsed?: unknown) {
  if (typeof body !== 'string' || !bytes || bytes > 2 * 1024 * 1024) return;
  try {
    const value = parsed ?? JSON.parse(body);
    if (!Array.isArray(value?.input) || value.input.length > 4096) return;
    const digest = (v: unknown) => hash('sha256', JSON.stringify(v));
    const input = (value.input as unknown[]).map(digest);
    // The official proxy can send the preamble as the first developer item.
    // Compare that item's existing digest rather than hashing the empty field.
    const prefix = value.instructions === '' && value.input[0]?.role === 'developer';
    return {
      instructions: prefix ? input[0] : digest([value.instructions]), tools: digest([value.tools, value.tool_choice]),
      route: digest([value.model, value.prompt_cache_key, value.service_tier, value.reasoning]),
      input,
    };
  } catch { return; } // Diagnostics are optional, including for nonstandard bodies.
}
type Observer = { url: string; sessionId: string; receive: (usage: CodexUsage) => void; request?: (event: RequestDiagnostic) => void;
  priorityModel?: () => string | undefined;
  latest?: string; previous?: ReturnType<typeof wireShape> };
// Undici may dispatch queued requests in another async context. Associate its
// request object at creation; never match by URL or capture headers/addresses.
// Missing signals (e.g. Chromium fetch) mean unknown, not a new connection.
export type RouteMetrics = Pick<RequestDiagnostic, 'wireBytes' | 'incremental' | 'wsReused' | 'wsReconnect'
  | 'upgradeStatus' | 'connectMs' | 'headerQueueMs' | 'headerLimit' | 'activeHeaders' | 'fallback' | 'transport'>;
type SocketSample = Pick<RequestDiagnostic, 'transport' | 'dispatchMs' | 'networkPolicy' | 'socketSeen' | 'sendHeadersMs' | 'bodySentMs' | 'alpn'> & { start: number; ambiguous?: boolean; route?: RouteMetrics };
// Capture once per *request*. A reused WebSocket's callbacks run in its original async context.
export function trackCodexRoute(metrics: RouteMetrics) {
  const sample = sampling.getStore();
  if (sample) sample.route = metrics;
}
let awaitingHeaders = 0;
const policy = channel('alpha:network:policy');
function onPolicy(value: unknown) {
  const sample = sampling.getStore();
  if (sample && !sample.transport && (value === 'default' || value === 'direct')) sample.networkPolicy ??= value;
}
const sampling = new AsyncLocalStorage<SocketSample>();
// Electron's system fetch uses Chromium, not Undici. Observe the handoff in
// this request's async scope without forwarding metadata or guessing reuse.
const chromiumDispatch = channel('alpha:chromium:dispatch');
function onChromiumDispatch() {
  const sample = sampling.getStore();
  if (!sample || sample.transport) return;
  sample.transport = 'chromium';
  sample.dispatchMs = tick() - sample.start;
}
// Keep durations on one monotonic clock even if the system date changes.
const tick = () => Math.floor(globalThis.performance?.now() ?? Date.now());
const pending = new WeakMap<object, SocketSample>();
const seen = new WeakSet<object>();
const created = channel('undici:request:create');
const sending = channel('undici:client:sendHeaders');
const sent = channel('undici:request:bodySent');
function onBodySent(data: unknown) {
  const req = (data as {request?: object})?.request;
  const sample = req && pending.get(req);
  if (!sample) return;
  if (sample.bodySentMs !== undefined) sample.ambiguous = true;
  sample.bodySentMs = tick() - sample.start;
}
function onCreate(data: unknown) {
  const sample = sampling.getStore();
  const req = (data as {request?: {method?: string}})?.request;
  if (!sample || req?.method !== 'POST' || sample.transport === 'chromium') return;
  if (sample.transport === 'undici') sample.ambiguous = true;
  sample.transport = 'undici';
  sample.dispatchMs ??= tick() - sample.start;
  pending.set(req, sample);
}
function onSend(data: unknown) {
  const { request, socket } = (data ?? {}) as {request?: object; socket?: object};
  const sample = request && pending.get(request);
  if (!sample || !socket || typeof socket !== 'object') return;
  // Multiple sends (redirect or internal retry) do not have a unique sample.
  if (sample.sendHeadersMs !== undefined) { sample.ambiguous = true; return; }
  sample.sendHeadersMs = tick() - sample.start;
  try {
    const alpn = Reflect.get(socket, 'alpnProtocol');
    if (alpn === 'h2' || alpn === 'http/1.1') sample.alpn = alpn;
  } catch { /* No protocol signal from this socket. */ }
  sample.socketSeen = seen.has(socket);
  seen.add(socket);
}
const observers = new Set<Observer>();
let restoreFetch: (() => void) | undefined;

/** Scoped to a registered Codex endpoint AND its exact session header. Other
 * providers, OAuth and completions without that header pass through. */
export function observeCodexUsage(url: string, sessionId: string, receive: Observer["receive"], request?: Observer["request"],
  priorityModel?: Observer['priorityModel']): () => void {
  const observer: Observer = { url: new URL(url).href, sessionId, receive, request, priorityModel };
  observers.add(observer);
  if (!restoreFetch) {
    const original = globalThis.fetch;
    const wrapped: typeof fetch = async (input, init) => {
      const requestUrl = input instanceof Request ? input.url : String(input);
      // Constructing Headers consumes one-shot iterables, even for unrelated traffic.
      const candidates = [...observers].filter(o => o.url === requestUrl);
      if (!candidates.length) return original(input, init);
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      // Forward the normalized iterable: the endpoint can also be shared by
      // another session whose request must pass through without losing headers.
      if (init?.headers && Symbol.iterator in Object(init.headers) && !(init.headers instanceof Headers) && !Array.isArray(init.headers))
        init = { ...init, headers };
      const matches = candidates.filter(o => headers.get("session_id") === o.sessionId);
      if (!matches.length) return original(input, init);
      // agent-sh has finished translating Chat Completions into Responses here.
      // Opt-in belongs to this exact session only. A child needs its own
      // approved observer; title calls never inherit the foreground setting.
      let parsed;
      if (matches.length === 1 && init?.method === 'POST' && typeof init.body === 'string') {
        const priority = matches[0].priorityModel?.();
        if (priority) {
          try { parsed = JSON.parse(init.body); } catch { /* Leave non-Responses traffic untouched. */ }
          if (parsed?.model === priority && parsed.prompt_cache_key === matches[0].sessionId && Array.isArray(parsed.input)) {
            parsed.service_tier = 'priority';
            init = { ...init, body: JSON.stringify(parsed) };
          }
        }
      }
      const requestId = randomUUID(), started = tick();
      const sample: SocketSample = {start: started};
      const milestones: Partial<RequestDiagnostic> = { pendingHeaders: awaitingHeaders };
      const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      // The kernel sends a JSON string. Never consume or clone a Request body
      // just to measure it; unknown body sizes remain unknown.
      const requestBytes = typeof init?.body === "string" ? Buffer.byteLength(init.body) : undefined;
      // Child observers are scoped to a single attempt: there is no previous
      // wire shape to compare. Avoid parsing and hashing their full histories.
      const shape = matches.some(o => o.request && !o.sessionId.includes(':subagent:')) ? wireShape(init?.body, requestBytes, parsed) : undefined;
      let responseBytes = 0, settled = false;
      const notify = (phase: RequestDiagnostic["phase"], extra: Partial<RequestDiagnostic> = {}) => {
        for (const o of matches) {
          if (!o.request || !observers.has(o)) continue;
          const event: RequestDiagnostic = { requestId, phase, requestBytes, responseBytes, elapsedMs: tick() - started, ...extra };
          if (sample.route) Object.assign(event, sample.route);
          if (sample.transport) {
            event.transport = sample.transport;
            event.dispatchMs = sample.dispatchMs;
          }
          if (phase === 'request') o.latest = requestId;
          if (phase === 'complete' && o.latest === requestId) {
            const prev = o.previous;
            o.previous = shape;
            if (prev && shape) {
              event.instructionsChanged = shape.instructions !== prev.instructions;
              event.toolsChanged = shape.tools !== prev.tools;
              event.routeChanged = shape.route !== prev.route;
              let i = 0;
              while (i < prev.input.length && prev.input[i] === shape.input[i]) i++;
              event.commonInputItems = i;
              event.previousInputItems = prev.input.length;
            }
          }
          try { o.request(event); } catch { /* Never affect the response. */ }
        }
      };
      const finish = (phase: "complete" | "error" | "cancelled" | "unobserved", extra: Partial<RequestDiagnostic> = {}) => {
        if (settled) return;
        settled = true;
        notify(phase, { ...extra, ...milestones });
      };
      const fail = (error: unknown) => {
        const { phase, ...details } = requestFailure(error, signal);
        finish(phase, details);
      };
      notify("request", {pendingHeaders: milestones.pendingHeaders});
      let response: Response;
      awaitingHeaders++;
      try {
        response = await sampling.run(sample, () => original(input, init));
      } catch (err) {
        if (sample.networkPolicy) milestones.networkPolicy = sample.networkPolicy;
        fail(err);
        throw err;
      } finally {
        awaitingHeaders--;
      }
      milestones.headersMs = tick() - started;
      if (sample.networkPolicy) milestones.networkPolicy = sample.networkPolicy;
      // Redirects and multiple dispatches cannot be attributed to a single upload.
      if (!response.redirected && !sample.ambiguous && sample.transport === 'undici') {
        if (sample.bodySentMs !== undefined) milestones.bodySentMs = sample.bodySentMs;
        if (sample.socketSeen !== undefined) {
          milestones.socketSeen = sample.socketSeen;
          milestones.sendHeadersMs = sample.sendHeadersMs;
          if (sample.alpn) milestones.alpn = sample.alpn;
        }
      }
      notify("headers", { status: response.status, elapsedMs: milestones.headersMs });
      if (!response.ok || !response.body) {
        finish("error", { status: response.status, code: response.ok ? "STREAM_ENDED" : "HTTP_ERROR" });
        return response;
      }
      // The kernel always requests a Codex event stream, including for local
      // completions. Inspect its events regardless of gateway MIME headers;
      // a 200 response alone (e.g. an HTML error page) is not completion.
      let limited = false, uncertainTerminal = false;
      const counters: Pick<RequestDiagnostic, 'inputTokens' | 'cachedTokens'> = {};
      const inspect = usageObserver(usage => {
        // Match the first terminal consumed by the kernel, even in a batched read.
        if (settled || uncertainTerminal) return;
        if (usage.input_tokens !== undefined) counters.inputTokens = usage.input_tokens;
        if (usage.input_tokens_details?.cached_tokens !== undefined) counters.cachedTokens = usage.input_tokens_details.cached_tokens;
        for (const o of matches) if (observers.has(o)) { try { o.receive(usage); } catch {} }
      }, failed => {
        if (!uncertainTerminal) finish(failed ? "error" : "complete", failed ? { code: "UPSTREAM_ERROR" } : counters);
      }, mayBeTerminal => { limited = true; uncertainTerminal ||= mayBeTerminal; }, key => {
        if (!limited && !settled) milestones[key] = tick() - started;
      });
      const reader = response.body.getReader();
      let first = true, cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const { value, done } = await reader.read();
            if (cancelled) return;
            if (done) {
              inspect();
              if (signal?.aborted) fail(signal.reason);
              else if (uncertainTerminal) finish("unobserved", { code: "OBSERVATION_LIMIT" });
              else finish("error", { code: "STREAM_ENDED" });
              controller.close();
              reader.releaseLock();
              return;
            }
            responseBytes += value.byteLength;
            if (first) { first = false; notify("streaming"); }
            // Drain trailers as bytes only; they cannot revise a settled event.
            if (!settled) inspect(value);
            controller.enqueue(value);
          } catch (err) {
            fail(err);
            if (!cancelled) controller.error(err);
            reader.releaseLock();
          }
        },
        async cancel(reason) {
          cancelled = true;
          if (signal?.aborted) fail(signal.reason);
          // The kernel cancels upstream after reading a terminal event. If
          // that event exceeded our diagnostic budget, its outcome is unknown.
          else if (uncertainTerminal) finish("unobserved", { code: "OBSERVATION_LIMIT" });
          else finish("cancelled");
          try { await reader.cancel(reason); } finally { reader.releaseLock(); }
        },
      }, { highWaterMark: 0 });
      // Only the proxy parser can confirm that an oversized frame was followed
      // by a committed terminal. A real pre-terminal abort must still win.
      Object.defineProperty(body, Symbol.for('alpha.codexTerminal'), { value: () => {
        if (!settled && uncertainTerminal && !signal?.aborted) finish('unobserved', {code:'OBSERVATION_LIMIT'});
      }});
      return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
    globalThis.fetch = wrapped;
    created.subscribe(onCreate);
    sending.subscribe(onSend);
    sent.subscribe(onBodySent);
    policy.subscribe(onPolicy);
    chromiumDispatch.subscribe(onChromiumDispatch);
    restoreFetch = () => {
      policy.unsubscribe(onPolicy);
      sent.unsubscribe(onBodySent);
      chromiumDispatch.unsubscribe(onChromiumDispatch);
      created.unsubscribe(onCreate);
      sending.unsubscribe(onSend);
      if (globalThis.fetch === wrapped) globalThis.fetch = original;
    };
  }
  return () => {
    observers.delete(observer);
    if (!observers.size) { restoreFetch?.(); restoreFetch = undefined; }
  };
}
