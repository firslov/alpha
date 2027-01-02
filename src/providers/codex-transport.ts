import { hash } from 'node:crypto';
import { ProxyAgent, type Dispatcher } from 'undici';
import { requestErrorCode, requestFailure } from '../request-diagnostics.js';
import { trackCodexRoute, type RouteMetrics } from './codex-usage.js';
import { CodexSockets } from './codex-socket.js';

const endpoint = 'https://chatgpt.com/backend-api/codex/responses';
const cooldown = 300_000;
type Options = {
  nodeFetch: typeof fetch; direct: Dispatcher; environmentProxy?: Dispatcher;
  resolveProxy?: (url: string) => Promise<string> | undefined;
  mode?: string;
};
type Call = {
  session: string; headers: Headers; body: string; signal: AbortSignal;
  lifetime: AbortSignal; enabled: boolean; original: (signal?: AbortSignal) => Promise<Response>;
};

// Limit only uploads awaiting headers (the first Responses event on a socket).
// The existing model admission queue still owns fairness and active stream slots.
class HeaderGate {
  private limit = 4;
  private pending = 0;
  private healthy = 0;
  private waiting = new Set<() => void>();
  legacyUntil = 0;
  get idle() { return !this.pending && !this.waiting.size; }

  private drain() {
    for (const grant of this.waiting) {
      if (this.pending >= this.limit) break;
      this.waiting.delete(grant);
      this.pending++;
      grant();
    }
  }

  async run(signal: AbortSignal, metrics: RouteMetrics, send: () => Promise<Response>) {
    signal.throwIfAborted();
    const queued = performance.now();
    await new Promise<void>((resolve, reject) => {
      const grant = () => {
        metrics.activeHeaders = this.pending - 1;
        metrics.headerLimit = this.limit;
        signal.removeEventListener('abort', cancel);
        resolve();
      };
      const cancel = () => { this.waiting.delete(grant); reject(signal.reason); };
      signal.addEventListener('abort', cancel, { once: true });
      this.waiting.add(grant);
      this.drain();
    });
    const start = performance.now();
    metrics.headerQueueMs = start - queued;
    let response: Response | undefined;
    try {
      signal.throwIfAborted();
      return response = await send();
    } finally {
      if (!signal.aborted || requestFailure(signal.reason, signal).phase === 'error') {
        if (!response || response.status === 429 || response.status >= 500) {
          this.limit = Math.max(1, Math.min(2, Math.floor(this.limit / 2)));
          this.healthy = 0;
        } else if (response.ok && performance.now() - start > 20_000 && this.pending > 1) {
          this.limit = Math.max(1, Math.floor(this.limit / 2));
          this.healthy = 0;
        } else if (response.ok && ++this.healthy >= Math.max(4, this.limit)) {
          this.limit = Math.min(20, this.limit + 1);
          this.healthy = 0;
        }
      }
      this.pending--;
      this.drain();
    }
  }
}

// Electron may route individual HTTPS origins differently via PAC. Never infer
// direct access from a missing, slow, unsupported or failed resolver.
async function systemRoute(resolve: NonNullable<Options['resolveProxy']>, signal: AbortSignal) {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(2000)]);
  try {
    const result = await Promise.race([resolve(endpoint), new Promise<undefined>(done =>
      budget.addEventListener('abort', () => done(undefined), { once: true }))]);
    const first = result?.split(';')[0].trim();
    if (first === 'DIRECT') return 'direct';
    const match = /^(PROXY|HTTPS|SOCKS5)\s+(\[[\da-fA-F:]+\]|[\w.-]+):(\d+)$/.exec(first ?? '');
    if (match && Number(match[3]) > 0 && Number(match[3]) <= 65535) {
      return `${match[1] === 'PROXY' ? 'http' : match[1].toLowerCase()}://${match[2]}:${match[3]}`;
    }
  } catch { /* Preserve Chromium's own routing. */ }
}

/** Only initialized by a real host. Tests, custom upstreams, OAuth, local
 * conversion, and other providers retain the existing Fetch contract. */
export class CodexTransport {
  private proxies = new Map<string, Dispatcher>();
  private gates = new Map<string, HeaderGate>();
  private sockets = new CodexSockets();
  private mode: string;
  constructor(private options: Options) {
    this.mode = options.mode ?? process.env.ALPHA_CODEX_TRANSPORT ?? 'auto';
  }

  private async route(enabled: boolean, signal: AbortSignal) {
    const { direct, environmentProxy, resolveProxy } = this.options;
    if (!enabled) return { key: 'direct', dispatcher: direct };
    if (environmentProxy) return { key: 'env', dispatcher: environmentProxy };
    if (!resolveProxy) return { key: 'node', dispatcher: direct };
    const key = await systemRoute(resolveProxy, signal);
    if (!key) return;
    if (key === 'direct') return { key: 'system-direct', dispatcher: direct };
    let dispatcher = this.proxies.get(key);
    if (!dispatcher) {
      try { dispatcher = new ProxyAgent({ uri: key, allowH2: false }); } catch { return; }
      this.proxies.set(key, dispatcher);
      if (this.proxies.size > 8) {
        const [old, proxy] = this.proxies.entries().next().value!;
        this.proxies.delete(old);
        void proxy.close().catch(() => {});
      }
    }
    return { key, dispatcher };
  }

  async send(url: string, call: Call): Promise<Response> {
    const { session, headers, body, enabled, lifetime, original } = call;
    const account = headers.get('chatgpt-account-id');
    if (url !== endpoint || !account || !headers.get('authorization')?.startsWith('Bearer ')
        || headers.get('accept') !== 'text/event-stream' || headers.get('openai-beta') !== 'responses=experimental') return original();
    const signal = AbortSignal.any([call.signal, lifetime]);
    if (this.mode === 'legacy') return original(signal);
    const key = hash('sha256', JSON.stringify([account, enabled]));
    const gate = this.gates.get(key) ?? new HeaderGate();
    this.gates.set(key, gate);
    if (this.gates.size > 64) {
      for (const [k, other] of this.gates) if (other !== gate && other.idle) { this.gates.delete(k); break; }
    }
    const metrics: RouteMetrics = {};
    trackCodexRoute(metrics);
    return gate.run(signal, metrics, async () => {
      const route = await this.route(enabled, signal);
      signal.throwIfAborted();
      const bytes = Buffer.byteLength(body);
      const legacy = !route || gate.legacyUntil > performance.now();
      if (legacy) metrics.fallback = route ? 'legacy' : 'policy';
      else if (bytes > 4 * 1024 * 1024) metrics.fallback = 'size';
      else if (this.mode === 'auto') {
        const response = await this.sockets.trySend({ url, session, headers, body, signal, lifetime, route, metrics });
        if (response) return response;
      }
      // No retry loop here. A failed POST propagates to the single pre-output
      // retry owner. Only the NEXT admitted attempt may change HTTP transports.
      signal.throwIfAborted();
      metrics.wireBytes = (metrics.wireBytes ?? 0) + bytes;
      try {
        if (legacy) return await original(signal);
        // Only this managed POST uses the kernel's configurable header and idle
        // deadlines via signal. Undici's 5-minute defaults would preempt both.
        const dispatcher = route.dispatcher.compose(dispatch => (opts, handler) =>
          dispatch({ ...opts, headersTimeout: 0, bodyTimeout: 0 }, handler));
        return await this.options.nodeFetch(url, { method: 'POST', headers, body, signal, redirect: 'error',
          credentials: 'omit', dispatcher } as RequestInit);
      } catch (err) {
        if (!signal.aborted && enabled && this.options.resolveProxy && !this.options.environmentProxy) {
          if (legacy && requestErrorCode(err) === 'ERR_HTTP2_PROTOCOL_ERROR') gate.legacyUntil = 0;
          else if (!legacy && this.mode === 'auto') gate.legacyUntil = performance.now() + cooldown;
        }
        throw err;
      }
    });
  }
}
