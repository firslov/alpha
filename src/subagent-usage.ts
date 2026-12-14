import { addAbortListener } from 'node:events';
import { observeCodexUsage } from './providers/codex-usage.js';
import { estimateContextTokens } from './history/context-memory.js';

export interface ChildUsage {
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens?: number;
}

type RawUsage = Partial<ChildUsage>;
type ProviderCache = { codex: boolean; hit?: number; stop?: () => void; opened?: true };
type UsageModel = Readonly<{ provider: string; model: string }>;
type PendingRequest = { estimate: number; prompt?: number; observed?: () => RawUsage | undefined; cache?: ProviderCache };

const cacheCount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

const count = (n: number | undefined) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;

export class SubagentBudgetError extends Error {
  constructor(reason: string) {
    super(`Shared subagent budget reached (${reason}). Review the current progress before deciding whether to start a new task.`);
  }
}

/** Shared across checkpoints or across one workflow, never across conversations. */
export class SubagentBudget {
  #requests = 0;
  #clientAttempts = 0;
  #input = 0;
  #start?: number;
  #active = 0;
  #elapsed = 0;
  #cached = 0;
  #output = 0;
  #estimated = 0;
  #outputReserved = 0;
  #outputCharged = 0;
  #unreportedOutputAttempts = 0;
  constructor(private maxRequests = 120, private maxInput = 2_000_000, private maxMs = 20 * 60_000,
    private maxOutput = 640_000) {}

  reason() {
    if (this.#requests >= this.maxRequests) return 'model requests';
    if (this.#input >= this.maxInput) return 'cumulative input';
    if (this.#outputCharged >= this.maxOutput) return 'cumulative output';
    if (this.elapsed() >= this.maxMs) return 'elapsed time';
  }

  check() {
    const reason = this.reason();
    if (reason) throw new SubagentBudgetError(reason);
  }

  reserve(input: number) {
    this.check();
    if (this.#input + input > this.maxInput) throw new SubagentBudgetError('cumulative input including the next request');
    this.#requests++;
    this.#input += input;
    this.#estimated++;
  }

  reserveOutput(maximum: number) {
    // Input may have grown while this admitted request waited for a slot or
    // a retry. Its own reservation is already counted, so equality is safe.
    if (this.#input > this.maxInput) throw new SubagentBudgetError('cumulative input');
    if (maximum > this.maxOutput - this.#outputCharged - this.#outputReserved)
      throw new SubagentBudgetError('cumulative output including the next request');
    this.#outputReserved += maximum;
    let settled = false;
    return (actual?: number) => {
      if (settled) return;
      settled = true;
      this.#outputReserved -= maximum;
      // Attempts without an observed completion count consume their allowance.
      // If a provider exceeded its requested maximum, keep the full actual.
      const known = Number.isSafeInteger(actual) && actual! >= 0;
      this.#outputCharged += known ? actual! : maximum;
      if (!known) this.#unreportedOutputAttempts++;
    };
  }

  open() { if (++this.#active === 1) this.#start = performance.now(); }
  close() {
    if (--this.#active !== 0) return;
    this.#elapsed = this.elapsed();
    this.#start = undefined;
  }
  private elapsed() { return this.#elapsed + (this.#start === undefined ? 0 : performance.now() - this.#start); }

  recordClientAttempt() { this.#clientAttempts++; }

  reconcileInput(adjustment: number, wasEstimated: boolean) {
    this.#input += adjustment;
    if (wasEstimated) this.#estimated--;
  }

  report(output: number, cached: number) {
    this.#cached += cached;
    this.#output += output;
  }

  snapshot() {
    return { requests: this.#requests, clientAttempts: this.#clientAttempts, input: this.#input, cached: this.#cached, output: this.#output,
      estimatedRequests: this.#estimated, outputCharged: this.#outputCharged, outputReserved: this.#outputReserved,
      unreportedOutputAttempts: this.#unreportedOutputAttempts, outputLimit: this.maxOutput, elapsedMs: Math.round(this.elapsed()) };
  }
}

/** Report usage for an individual attempt without treating missing provider data as free. */
export class SubagentUsage {
  #started = performance.now();
  #requests = 0;
  #clientAttempts = 0;
  #input = 0;
  #cached = 0;
  #output = 0;
  #pending?: PendingRequest;
  // Per run, not per shared workflow/checkpoint budget. null is irreversible.
  #model?: UsageModel | null;
  get usageModel() { return this.#model ?? undefined; }
  #settleAttempts = new Set<() => void>();
  #unreported = 0;
  #cacheReports = 0;
  get cacheReported() { return this.#requests > 0 && this.#cacheReports === this.#requests; }
  #ended?: number;
  constructor(readonly budget: SubagentBudget) { budget.open(); }

  finish() {
    if (this.#ended !== undefined) return;
    this.#ended = performance.now();
    // Iterator.return() may be queued behind a provider's outstanding next().
    for (const settle of this.#settleAttempts) settle();
    this.#settleRequest();
    this.budget.close();
  }

  begin(messages: readonly unknown[], tools: readonly unknown[] = []) {
    // A kernel retry has its own logical reservation, even if the discarded
    // response never reached onUsage. Settle its fallback before admission.
    this.#settleRequest();
    const estimate = Math.max(1, estimateContextTokens(messages) + estimateContextTokens(tools));
    this.budget.reserve(estimate);
    this.#pending = { estimate };
    this.#requests++;
    this.#input += estimate;
    this.#unreported++;
  }

  /** Includes managed Codex retries to its local proxy, not upstream calls or billed requests. */
  recordClientAttempt() {
    this.#clientAttempts++;
    this.budget.recordClientAttempt();
  }

  reserveAttempt(maximum: number, signal: AbortSignal | undefined, observed: () => RawUsage | undefined) {
    signal?.throwIfAborted();
    if (this.#ended !== undefined) throw new Error('Subagent usage already finished');
    const charge = this.budget.reserveOutput(maximum);
    // Transport retries share one logical request. Only the latest stream
    // can correspond to the kernel sample, but each attempt is charged.
    const pending = this.#pending;
    const cache: ProviderCache = { codex: false };
    if (pending) {
      pending.observed = observed;
      pending.cache = cache;
    }
    const settle = () => {
      if (!this.#settleAttempts.delete(settle)) return;
      listener?.[Symbol.dispose]();
      cache.stop?.();
      const raw = observed();
      charge(raw?.completion_tokens);
      // Make the best known input visible to siblings before retry backoff.
      // A late iterator must not reconcile a newer logical request or attempt.
      if (pending && pending === this.#pending && pending.observed === observed)
        this.#reconcilePrompt(pending, count(raw?.prompt_tokens));
    };
    const listener = signal && addAbortListener(signal, settle);
    this.#settleAttempts.add(settle);
    return settle;
  }

  /** Called inside the reserved attempt, before the SDK opens the stream. */
  async observeResponse<T>(open: () => Promise<AsyncIterable<T>>, codex?: { url: string; sessionId?: string },
    identity?: { provider?: unknown; model?: unknown }) {
    const cache = this.#pending?.cache;
    if (!cache) return open();
    cache.opened = true;
    const { provider, model } = identity ?? {};
    if (typeof provider !== 'string' || !provider.trim() || typeof model !== 'string' || !model.trim() ||
      (this.#model && (this.#model.provider !== provider || this.#model.model !== model))) {
      this.#model = null;
    } else if (this.#model === undefined) {
      this.#model = Object.freeze({ provider, model });
    }
    if (codex) {
      // The proxy maps absent Responses cache counters to zero. Observe only
      // this child's upstream session, never the foreground's last response.
      cache.codex = true;
      if (codex.sessionId) {
        cache.stop = observeCodexUsage(codex.url, codex.sessionId, usage => {
          cache.hit = cacheCount(usage.input_tokens_details?.cached_tokens);
        });
      }
      return open();
    }
    const stream = await open();
    return (async function* () {
      for await (const chunk of stream) {
        const usage = (chunk as { usage?: { prompt_cache_hit_tokens?: unknown;
          prompt_tokens_details?: { cached_tokens?: unknown } } } | null)?.usage;
        // DeepSeek's native counter takes precedence over OpenAI details.
        const hit = cacheCount(usage?.prompt_cache_hit_tokens) ?? cacheCount(usage?.prompt_tokens_details?.cached_tokens);
        if (hit !== undefined) cache.hit = hit;
        yield chunk;
      }
    })();
  }

  report(usage: ChildUsage) {
    if (this.#ended !== undefined) return;
    // Keep accepting kernel samples from clients without a metered fork.
    if (this.#pending || this.#requests === 0) this.#settleRequest(usage);
  }

  #reconcilePrompt(pending: PendingRequest, reported: number) {
    if (!reported) return;
    const adjustment = reported - (pending.prompt ?? pending.estimate);
    const wasEstimated = pending.prompt === undefined;
    pending.prompt = reported;
    this.#input += adjustment;
    if (wasEstimated) this.#unreported--;
    this.budget.reconcileInput(adjustment, wasEstimated);
  }

  #settleRequest(core?: ChildUsage) {
    const pending = this.#pending;
    this.#pending = undefined;
    const raw = pending?.observed?.();
    const provider = pending?.cache;
    // Even an undispatched logical request contributes estimated input.
    if ((pending || core) && !provider?.opened) this.#model = null;
    if (!core && !raw && provider?.hit === undefined) return;
    // The kernel fills absent prompt/completion counts with zero. Do not let
    // those placeholders erase observed provider data. Prefer its cache decoder.
    const reported = count(core?.prompt_tokens) || count(raw?.prompt_tokens);
    if (pending) this.#reconcilePrompt(pending, reported);
    // Neither kernel zero nor a translated Codex zero proves a cache miss.
    const rawHit = cacheCount(raw?.cached_tokens);
    const hit = provider?.hit ?? (cacheCount(core?.cached_tokens) ||
      (provider?.codex && rawHit === 0 ? undefined : rawHit));
    if (pending && hit !== undefined) this.#cacheReports++;
    const cached = Math.min(reported || pending?.prompt || Infinity, hit ?? 0);
    const output = count(core?.completion_tokens) || count(raw?.completion_tokens);
    this.#cached += cached;
    this.#output += output;
    this.budget.report(output, cached);
  }

  snapshot() {
    return { requests: this.#requests, clientAttempts: this.#clientAttempts, input: this.#input, cached: this.#cached, output: this.#output,
      estimatedRequests: this.#unreported, elapsedMs: Math.round((this.#ended ?? performance.now()) - this.#started) };
  }
}
