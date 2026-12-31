import type { IncomingMessage, ServerResponse } from "node:http";

import { normalizeQuota } from './codex-quota.js';
import { createHash } from 'node:crypto';

export interface ProviderBalanceDependencies {
  codexLogin?: (session?: string) => { access: string; accountId: string } | null;
  localQuota?: (provider: string, signal: AbortSignal) => Promise<ProviderBalance>;
  resolveApiKey(provider: string): { key?: string | null };
  resolveProvider(provider: string): { baseURL?: string } | null | undefined;
  fetch?: typeof globalThis.fetch;
  now?: () => number;
}

export type ProviderBalance = Record<string, unknown>;

/** One application's provider credentials, cache and in-flight requests. */
export function createProviderBalanceService(dependencies: ProviderBalanceDependencies) {
  const cache = new Map<string, { data: ProviderBalance; ts: number }>();
  const latestRequest = new Map<string, symbol>();
  const now = dependencies.now ?? (() => Date.now());
  const fetch: typeof globalThis.fetch = (...args) => (dependencies.fetch ?? globalThis.fetch)(...args);
  let generation = 0;
  let pending = 0;
  let closed = false;
  let closeTask: Promise<void> | undefined;
  let resolveDrain: (() => void) | undefined;
  const cacheTTL = 60_000;
  const lifecycle = new AbortController();

  // Race the actual I/O, including body decoding: injected fetch functions
  // may ignore their signal, and must not hold shutdown or mutate late caches.
  function cancellable<T>(operation: () => Promise<T>, signal: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(signal.reason); return; }
      const abort = () => { cleanup(); reject(signal.reason); };
      const cleanup = () => signal.removeEventListener("abort", abort);
      signal.addEventListener("abort", abort, { once: true });
      try {
        Promise.resolve(operation()).then(value => {
          cleanup();
          if (signal.aborted) reject(signal.reason);
          else resolve(value);
        }, error => { cleanup(); reject(error); });
      } catch (error) { cleanup(); reject(error); }
    });
  }

  function unavailable(error: unknown): ProviderBalance {
    return { is_available: false, error: error instanceof Error ? error.message : String(error) };
  }

  function invalidate(): void {
    ++generation;
    quotas.clear();
    cache.clear();
  }

  async function fetchBalance(provider: string, signal: AbortSignal, force: boolean): Promise<ProviderBalance> {
    // query owns retries. Only supported providers need a cache entry.
    if (provider === 'deepseek' || provider === 'openrouter') {
      if (signal.aborted) return unavailable(signal.reason);
      const currentGeneration = generation;
      const cached = cache.get(provider);
      if (!force && cached && now() - cached.ts < cacheTTL) return cached.data;
      cache.delete(provider);
      const request = Symbol();
      latestRequest.set(provider, request);
      let body: ProviderBalance;
      try {
        const apiKey = dependencies.resolveApiKey(provider).key ?? "";
        if (!apiKey) body = { is_available: false, error: "no api key" };
        else {
            const baseURL = dependencies.resolveProvider(provider)?.baseURL
              ?? (provider === "deepseek" ? "https://api.deepseek.com" : "https://openrouter.ai/api/v1");
            let balanceURL: string;
            if (provider === "deepseek") {
              try { balanceURL = `${new URL(baseURL).origin}/user/balance`; }
              catch { balanceURL = `${baseURL.replace(/\/+$/, "")}/user/balance`; }
            } else balanceURL = `${baseURL.replace(/\/+$/, "")}/credits`;
            const response = await cancellable(() => fetch(balanceURL, {
              headers: { Authorization: `Bearer ${apiKey}` },
              signal,
            }), signal);
            if (!response.ok) body = { is_available: false, error: `HTTP ${response.status}` };
            else if (provider === "deepseek") {
              body = await cancellable(() => response.json(), signal) as ProviderBalance;
              const rows = body?.balance_infos;
              if (typeof body?.is_available !== 'boolean' || (rows !== undefined && !Array.isArray(rows))) {
                throw Error('Invalid DeepSeek balance response');
              }
              for (const row of rows ?? []) {
                const amount = row?.total_balance;
                const decimal = typeof amount === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(amount.trim());
                if (!Number.isFinite(decimal ? Number(amount) : amount) ||
                    (row.currency != null && typeof row.currency !== 'string')) throw Error('Invalid DeepSeek balance row');
              }
            } else {
              const { data } = await cancellable(() => response.json(), signal) as { data?: { total_credits?: number; total_usage?: number } };
              const { total_credits: credits, total_usage: usage } = data ?? {};
              if (typeof credits !== 'number' || typeof usage !== 'number' || !Number.isFinite(credits - usage)) {
                throw Error('Invalid OpenRouter credits response');
              }
              const remaining = credits - usage;
              body = { is_available: true, balance_infos: [{ currency: "USD", total_balance: remaining.toFixed(2) }] };
            }
        }
      } catch (error) {
        body = unavailable(error);
      }
      // Shutdown cancels read-only queries. Do not cache a late result or
      // follow generation invalidations into another network request.
      const latest = latestRequest.get(provider) === request;
      if (latest) latestRequest.delete(provider);
      if (signal.aborted) return unavailable(signal.reason);
      if (currentGeneration !== generation) return body;
      // A newer request that already finished without a snapshot failed. Its
      // failure must supersede a delayed success, even for the original waiter.
      if (!latest) return cache.get(provider)?.data ?? (latestRequest.has(provider) ? body : unavailable('Balance refresh failed'));
      if (!Object.hasOwn(body, 'error')) cache.set(provider, { data: body, ts: now() });
      return body;
    }
    return { is_available: false };
  }

  // Single-flight and cache by credential generation, not the last active tab.
  const quotas = new Map<string, { until: number; data: ProviderBalance }>();
  const readings = new Map<string, Promise<ProviderBalance>>();
  async function readQuota(signal: AbortSignal, force: boolean, login: { accountId:string; access:string }): Promise<ProviderBalance> {
    const key = createHash('sha256').update(JSON.stringify([generation, login.accountId, login.access])).digest('hex');
    const reading = readings.get(key);
    if (reading) return reading;
    const quota = quotas.get(key);
    if (!force && quota && quota.until > now()) return quota.data;
    // A failed explicit refresh (especially 401) must not resurrect a previous snapshot.
    quotas.delete(key);
    const task = (async () => {
      try {
        const response = await cancellable(() => fetch('https://chatgpt.com/backend-api/wham/usage', {
          signal, redirect: 'error', headers: { Authorization: `Bearer ${login.access}`, 'ChatGPT-Account-Id': login.accountId, Accept: 'application/json' },
        }), signal);
        if (!response.ok) return { is_available: false, error: response.status === 401 ? 'login' : 'unavailable' };
        const data = normalizeQuota(await cancellable(() => response.json(), signal), now());
        if (data.is_available && !signal.aborted) {
          const until = Math.min(data.updatedAt + 300_000, ...data.windows.map(w => w.resetAt ?? Infinity));
          if (quotas.size >= 32) quotas.delete(quotas.keys().next().value!);
          quotas.set(key, { until, data });
        }
        return data;
      } catch { return { is_available: false, error: 'unavailable' }; }
    })();
    readings.set(key, task);
    try { return await task; } finally { readings.delete(key); }
  }

  // The integration owns CLI authentication. Deduplicate concurrent requests
  // across tabs and devices, but never persist the snapshot or cache errors.
  let local: { generation: number; task: Promise<ProviderBalance>; until: number } | undefined;
  function readLocal(signal: AbortSignal, force: boolean) {
    if (local?.generation === generation && (local.until === Infinity || (!force && local.until > now()))) return local.task;
    const entry = { generation, until: Infinity, task: cancellable(() => dependencies.localQuota!('antigravity', signal), signal)
      .then(data => {
        const rows = data.pools ? Object.values(data.pools).flat() : Array.isArray(data.windows) ? data.windows : [];
        const until = Math.min(now() + 300_000, ...rows.map(w => w.resetAt ?? Infinity));
        entry.until = data.is_available && Number.isFinite(until) ? until : 0;
        return data;
      }).catch(() => { entry.until = 0; return { is_available: false, error: 'unavailable' }; }) };
    local = entry;
    return entry.task;
  }

  async function query(provider: string, force = false, session?: string, version = { current: generation }): Promise<ProviderBalance> {
    if (closed) throw new Error("Provider balance service is closed");
    if (!provider) throw new Error("missing provider");
    ++pending;
    // Leave room for CLI startup and proxy resolution within the remote
    // access channel's 20s deadline; network-only providers keep their 10s.
    const signal = AbortSignal.any([lifecycle.signal, AbortSignal.timeout(provider === 'antigravity' ? 18_000 : 10_000)]);
    try {
      while (true) {
        version.current = generation;
        const currentGeneration = generation;
        const login = provider === 'codex' ? dependencies.codexLogin?.(session) : null;
        if (provider === 'codex' && !login) return { is_available: false, error:'login' };
        const body = login ? await readQuota(signal, force, login)
          : provider === 'antigravity' && dependencies.localQuota ? await readLocal(signal, force)
          : await fetchBalance(provider, signal, force);
        // Cached results also cross an async boundary before reaching callers.
        if (signal.aborted) return unavailable(signal.reason);
        // Invalidation already dropped the previous account's cache. A new
        // account result obtained during this request is fresh enough.
        if (currentGeneration !== generation) { force = false; continue; }
        // Check each waiter separately, including cache hits. Another tab may
        // still need the first account after the initiating tab switches.
        if (login) {
          const current = dependencies.codexLogin?.(session);
          if (current?.access !== login.access || current.accountId !== login.accountId) return { is_available:false };
        }
        return body;
      }
    } finally { if (--pending === 0) resolveDrain?.(); }
  }

  async function getBalance(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (closed) {
      res.writeHead(503, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Provider balance service is closed" }));
      return;
    }
    const params = new URLSearchParams(req.url?.split('?')[1]);
    const provider = params.get('provider') ?? '';
    if (!provider) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "missing provider" }));
      return;
    }
    let body: ProviderBalance;
    // Recheck the generation actually delivered by query, not the one before
    // its internal retry: a 401 from the new account is not a stale result.
    const version = { current: generation };
    let refresh = params.get('refresh') === '1';
    do {
      body = await query(provider, refresh, params.get('session') ?? undefined, version);
      if (closed) { body = unavailable(lifecycle.signal.reason); break; }
      refresh = false;
    } while (version.current !== generation);
    // A scoped device request only receives the active model's windows.
    if (provider === 'antigravity' && body.pools && params.has('model')) {
      const family = params.get('model')?.toLowerCase().match(/^(?:antigravity\/)?(gemini|claude|gpt)(?:-|$)/)?.[1];
      const windows = family && (body.pools as Record<string, unknown>)[family];
      body = Array.isArray(windows) && windows.length
        ? { is_available: true, windows, updatedAt: body.updatedAt, credits: null } : { is_available: false };
    }
    res.writeHead(200, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(JSON.stringify(body));
  }

  function close(): Promise<void> {
    if (!closeTask) {
      closed = true;
      lifecycle.abort(new Error("Provider balance service is closed"));
      closeTask = (pending ? new Promise<void>(resolve => { resolveDrain = resolve; }) : Promise.resolve())
        .then(() => { cache.clear(); });
    }
    return closeTask;
  }

  return { query, getBalance, invalidate, close, get pendingCount() { return pending; } };
}

export type ProviderBalanceService = ReturnType<typeof createProviderBalanceService>;
