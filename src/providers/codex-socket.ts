import { hash } from 'node:crypto';
import { channel } from 'node:diagnostics_channel';
import type { Duplex } from 'node:stream';
import { WebSocket, ping, type Dispatcher } from 'undici';
import { requestFailure } from '../request-diagnostics.js';
import { Continuation, type Wire } from './codex-continuation.js';
import type { RouteMetrics } from './codex-usage.js';

const pong = channel('undici:websocket:pong');
const cooldown = 300_000;
const terminal = new Set(['response.completed', 'response.done', 'response.incomplete', 'response.failed', 'error']);
type Call = {
  url: string; session: string; headers: Headers; body: string; lifetime: AbortSignal; signal: AbortSignal;
  metrics: RouteMetrics; route: { key: string; dispatcher: Dispatcher };
};
type Slot = { socket?: ResponsesSocket; busy: boolean; until: number; identity: string; connected: boolean; expiry?: NodeJS.Timeout };

/** One in-flight response per connection. A child has its own session header,
 * even when its account, token and local conversion proxy are shared. */
export class CodexSockets {
  private owners = new WeakMap<AbortSignal, Map<string, Slot>>();

  async trySend(call: Call): Promise<Response | undefined> {
    const { headers, session, signal, lifetime, route, metrics } = call;
    let wire: Wire;
    try { wire = JSON.parse(call.body); } catch { return; }
    if (!wire || wire.prompt_cache_key !== session || wire.stream !== true || wire.store !== false
        || typeof wire.model !== 'string' || !Array.isArray(wire.input) || 'previous_response_id' in wire || 'type' in wire) return;
    const slots = this.owners.get(lifetime) ?? new Map<string, Slot>();
    if (!this.owners.has(lifetime)) {
      this.owners.set(lifetime, slots);
      lifetime.addEventListener('abort', () => {
        for (const slot of slots.values()) { clearTimeout(slot.expiry); slot.socket?.close(); }
        slots.clear();
      }, { once: true });
    }
    let slot = slots.get(session);
    if (slot?.busy) { metrics.fallback = 'busy'; return; }
    const identity = hash('sha256', JSON.stringify([route.key, wire.model, [...headers]]));
    if (slot && slot.identity !== identity) {
      clearTimeout(slot.expiry);
      slot.socket?.close();
      slot = undefined;
    }
    if (!slot) {
      slot = { identity, busy: false, connected: false, until: 0 };
      slots.set(session, slot);
    }
    const current = slot;
    const expire = () => {
      current.expiry = setTimeout(() => {
        current.socket?.close(); slots.delete(session);
      }, cooldown + 60_000).unref();
    };
    if (slot.until > performance.now()) {
      if (slot.until === Infinity && slot.expiry) { clearTimeout(slot.expiry); expire(); }
      metrics.fallback = slot.until === Infinity ? 'upgrade' : 'cooldown';
      return;
    }
    clearTimeout(slot.expiry);
    slot.busy = true;
    const release = (failed: boolean) => {
      current.busy = false;
      if (lifetime.aborted) return;
      if (failed && current.until !== Infinity) current.until = performance.now() + cooldown;
      // One-off child IDs share the parent's lifetime. Keep a 426 decision for
      // the owner, but retire inactive child entries like other idle slots.
      if (current.until !== Infinity || session.includes(':subagent:')) expire();
    };
    if (!slot.socket?.reusable) {
      // Rotate only between exchanges. The replacement starts with full input,
      // never a previous_response_id from the retired socket.
      slot.socket?.close();
      const start = performance.now();
      metrics.wsReconnect = slot.connected;
      const socket = new ResponsesSocket();
      slot.socket = socket;
      try {
        await socket.connect(call);
      } catch {
        socket.close();
        slot.socket = undefined;
        if (socket.status === 426) slot.until = Infinity;
        release(socket.status !== 401 && requestFailure(signal.reason, signal).phase === 'error');
        signal.throwIfAborted();
        // No response.create was sent. Let the kernel own token refresh and rate-limit retries.
        if (socket.status === 401 || socket.status === 429) {
          metrics.transport = 'websocket';
          return socket.rejection();
        }
        metrics.fallback = socket.status === 426 ? 'upgrade' : 'handshake';
        return;
      } finally {
        metrics.connectMs = performance.now() - start;
        metrics.upgradeStatus = socket.status;
      }
      slot.connected = true;
      metrics.wsReused = false;
    } else metrics.wsReused = true;
    return slot.socket.exchange(wire, signal, metrics, release);
  }
}

/** Convert one JSON event per WebSocket message back to the existing Responses
 * SSE parser. The kernel remains the sole translator, tool executor and owner
 * of stream deadlines. Ping/pong never synthesizes model progress. */
class ResponsesSocket {
  private ws?: WebSocket;
  private raw?: Duplex;
  private heartbeat?: NodeJS.Timeout;
  private idle?: NodeJS.Timeout;
  private lastSeen = 0;
  // Idle handlers must not capture the last exchange's request/response body.
  private stop = () => this.close();
  private onIdleMessage = ({ data }: { data: unknown }) => {
    // The server can send account telemetry between turns. Any unsolicited
    // response data, however, must never become part of the next turn.
    try {
      if (typeof data === 'string' && JSON.parse(data)?.type === 'codex.rate_limits') return;
    } catch { /* Invalid framing: discard this connection. */ }
    this.close();
  };
  private continuation = new Continuation();
  private lost?: () => void;
  private retryAfter?: string;
  status?: number;
  // Responses enforces a 60-minute connection lifetime even with ongoing
  // traffic. Leave 15 minutes for a slow turn; pongs only refresh lastSeen.
  private readonly reuseUntil = performance.now() + 45 * 60_000;
  get reusable() { return this.open && performance.now() < this.reuseUntil; }
  private get open() { return this.ws?.readyState === WebSocket.OPEN; }
  private onPong = (event: unknown) => {
    if ((event as { websocket: WebSocket }).websocket === this.ws) this.lastSeen = performance.now();
  };

  close() {
    const ws = this.ws;
    if (!ws) return;
    this.ws = undefined;
    clearInterval(this.heartbeat);
    clearTimeout(this.idle);
    pong.unsubscribe(this.onPong);
    ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    // An upgraded HTTP/1.1 socket is no longer owned by the dispatcher. Don't
    // wait indefinitely for a dead peer to acknowledge a close frame.
    try { ws.close(); } finally { this.raw?.destroy(); this.raw = undefined; }
    this.continuation = new Continuation();
    const lost = this.lost;
    this.lost = undefined;
    lost?.();
  }

  rejection() {
    const headers = new Headers();
    if (this.retryAfter) headers.set('retry-after', this.retryAfter);
    return new Response('{}', { status: this.status, headers });
  }

  async connect({ url, route, headers, signal }: Call) {
    // Only credentials intended for this exact origin. Never carry cookies or
    // proxy authorization in the WebSocket handshake.
    const auth: Record<string, string> = { 'openai-beta': 'responses_websockets=2026-02-06' };
    for (const name of ['authorization','chatgpt-account-id','session_id','originator','user-agent']) {
      const value = headers.get(name);
      if (value) auth[name] = value;
    }
    const dispatcher = route.dispatcher.compose(dispatch => (options, handler) => {
      const start = handler.onResponseStart?.bind(handler);
      const upgrade = handler.onRequestUpgrade?.bind(handler);
      handler.onResponseStart = (control, status, fields, message) => {
        this.status = status;
        if (typeof fields['retry-after'] === 'string') this.retryAfter = fields['retry-after'];
        // Undici would retry a 401 upgrade with the same bearer token. Return
        // the captured challenge to the kernel, which owns credential refresh.
        if (status === 401) return control.abort(Error('Codex WebSocket authentication required'));
        start?.(control, status, fields, message);
      };
      handler.onRequestUpgrade = (control, status, fields, socket) => {
        this.raw = socket;
        this.status = status;
        upgrade?.(control, status, fields, socket);
      };
      return dispatch(options, handler);
    });
    const ws = this.ws = new WebSocket(url.replace(/^https:/, 'wss:'), { headers: auth, dispatcher });
    const stop = this.stop;
    const timeout = setTimeout(stop, 15_000);
    signal.addEventListener('abort', stop, { once: true });
    try {
      await new Promise<void>((resolve, reject) => {
        this.lost = () => reject(Error('Codex WebSocket upgrade failed'));
        ws.onerror = ws.onclose = stop;
        ws.onmessage = this.onIdleMessage;
        ws.onopen = () => { ws.onopen = null; this.lost = undefined; resolve(); };
      });
      signal.throwIfAborted();
      if (!this.open) throw Error('Codex WebSocket closed during upgrade');
      this.lastSeen = performance.now();
      pong.subscribe(this.onPong);
      this.heartbeat = setInterval(() => {
        if (performance.now() - this.lastSeen > 75_000) return this.close();
        try { ping(ws); } catch { this.close(); }
      }, 25_000).unref();
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', stop);
    }
  }

  exchange(wire: Wire, signal: AbortSignal, metrics: RouteMetrics, release: (failed: boolean) => void) {
    clearTimeout(this.idle);
    return new Promise<Response | undefined>((resolve, reject) => {
      let started = false, settled = false;
      let controller: ReadableStreamDefaultController<Uint8Array>;
      const abort = this.stop;
      const body = new ReadableStream<Uint8Array>({
        start(c) { controller = c; },
        // A consumer may cancel an unread tail after the socket has been
        // handed to the next request. It no longer owns the connection.
        cancel() { if (!settled) finish(false, false); },
      }, { highWaterMark: 16 * 1024 * 1024, size: chunk => chunk.byteLength });
      const finish = (keep: boolean, failed: boolean) => {
        settled = true;
        signal.removeEventListener('abort', abort);
        this.lost = undefined;
        if (keep && this.ws) {
          this.ws.onmessage = this.onIdleMessage;
          this.idle = setTimeout(abort, 90_000).unref();
        } else this.close();
        release(failed);
      };
      this.lost = () => {
        if (settled) return;
        const error = signal.aborted ? signal.reason : Object.assign(Error('Codex WebSocket closed before completion'), { code: 'UND_ERR_SOCKET' });
        finish(false, requestFailure(error, signal).phase === 'error');
        if (started) controller.error(error); else reject(error);
      };
      if (signal.aborted || !this.open) { this.lost(); return; }
      signal.addEventListener('abort', abort, { once: true });
      const ws = this.ws!;
      try {
        const { text, incremental } = this.continuation.encode(wire);
        ws.onmessage = ({ data }) => {
          if (settled) return;
          try {
            this.lastSeen = performance.now();
            if (typeof data !== 'string') return abort();
            const event = JSON.parse(data);
            if (typeof event?.type !== 'string') return abort();
            if (!event.type.startsWith('response.') && event.type !== 'error') return;
            if (event.type === 'response.cancelled' || event.type === 'response.canceled'
                || (terminal.has(event.type) && ['failed', 'cancelled', 'canceled'].includes(event.response?.status))) {
              event.type = 'response.failed';
            }
            const failed = event.type === 'error' || event.type === 'response.failed';
            const code = failed ? event.error?.code ?? event.response?.error?.code ?? event.code : undefined;
            // Cool down even if the server already sent response.created or text.
            // Only a pre-stream rejection can still set the HTTP status.
            const limited = code === 'websocket_connection_limit_reached';
            if (!started && failed) {
              const status = event.status ?? event.status_code ?? (limited ? 503 : undefined);
              // A missing anchor is an explicit rejection, not an uncertain disconnect.
              if (incremental && code === 'previous_response_not_found' && (status == null || status === 400 || status === 404)) {
                metrics.fallback = 'previous';
                metrics.transport = undefined;
                finish(false, false);
                resolve(undefined);
                return;
              }
              if (Number.isInteger(status) && status >= 400 && status <= 599) {
                const headers = new Headers();
                for (const [name, value] of Object.entries(event.headers ?? {})) {
                  if (name.toLowerCase() !== 'retry-after') continue;
                  if (typeof value === 'string' && /^[ -~]{1,128}$/.test(value)) headers.set('retry-after', value);
                  else if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) headers.set('retry-after', String(value));
                }
                const response = Response.json({ error: event.error ?? event.response?.error ?? { message: event.message } }, { status, headers });
                finish(false, limited);
                resolve(response);
                return;
              }
            }
            if (!started) {
              started = true;
              resolve(new Response(body, { headers: { 'content-type': 'text/event-stream' } }));
            }
            if ((controller.desiredSize ?? 0) <= 0) return abort();
            this.continuation.observe(wire, event);
            controller.enqueue(Buffer.from(`data: ${JSON.stringify(event)}\n\n`));
            if (terminal.has(event.type)) {
              controller.close();
              finish(!failed && event.type !== 'response.incomplete', limited);
            }
          } catch { abort(); }
        };
        metrics.transport = 'websocket';
        metrics.incremental = incremental;
        metrics.wireBytes = Buffer.byteLength(text);
        ws.send(text);
      } catch { abort(); }
    });
  }
}
