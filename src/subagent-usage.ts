import { addAbortListener } from 'node:events';
import { observeCodexUsage } from './providers/codex-usage.js';
import type { ChildTiming } from './request-diagnostics.js';
import { estimateContextTokens, estimateToolTokens } from './history/context-memory.js';

export interface ChildUsage {
  prompt_tokens: number;
  completion_tokens: number;
  cached_tokens?: number;
  cache_write_tokens?: number;
  reasoning_tokens?: number;
}

type RawUsage = Partial<ChildUsage>;
type ProviderCache = { codex: boolean; hit?: number; stop?: () => void; opened?: true; group?: object;
  reasoning?: number; cacheWrite?: number; toolPause?: boolean; pauseCharge?: number };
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

class PeerReservation extends SubagentBudgetError {}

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
  #pendingInput = 0;
  #pausedOutput = 0;
  #outputReserved = 0;
  #outputCharged = 0;
  #unreportedOutputAttempts = 0;
  constructor(private maxRequests = 120, private maxInput = 2_000_000, private maxMs = 20 * 60_000,
    private maxOutput = 640_000) {}

  // Protect 75% of each sibling's equal share, including queued siblings.
  // The remainder and unused shares of completed runs are immediately fungible.
  private pool?: { root: SubagentBudget; members: Set<SubagentBudget>; size: number; wake: Set<() => void> };
  parallel(size: number): SubagentBudget[] {
    if (size <= 1) return [this];
    const pool = { root: this, members: new Set<SubagentBudget>(), size, wake: new Set<() => void>() };
    return Array.from({ length: size }, () => {
      const member = new SubagentBudget(this.maxRequests, this.maxInput, this.maxMs, this.maxOutput);
      member.pool = pool;
      pool.members.add(member);
      return member;
    });
  }

  #shareReleased = false;
  releaseShare() {
    if (this.pool?.members.delete(this)) {
      this.#shareReleased = true;
      this.wakePeers();
    }
  }

  private wakePeers() {
    if (this.pool) for (const wake of this.pool.wake) wake();
  }

  // Wait before taking a transport slot. A queued sibling may itself need
  // our native worker, so never park beyond the bounded grace period.
  async admit(reserve: () => void, signal: AbortSignal) {
    const deadline = performance.now() + 15_000;
    for (;;) {
      signal.throwIfAborted();
      try { return reserve(); }
      catch (error) {
        const pool = this.pool;
        if (!(error instanceof PeerReservation) || !pool) throw error;
        const left = Math.min(deadline - performance.now(), this.maxMs - pool.root.elapsed());
        if (left <= 0 || ![...pool.members].some(m => m !== this && m.#active)) throw error;
        await new Promise<void>((resolve, reject) => {
          const wake = () => {
            clearTimeout(timer);
            listener[Symbol.dispose]();
            pool.wake.delete(wake);
            resolve();
          };
          const timer = setTimeout(() => { reject(error); wake(); }, Math.ceil(left));
          const listener = addAbortListener(signal, wake);
          pool.wake.add(wake);
        });
      }
    }
  }

  private protect(limit: number, used: (member: SubagentBudget) => number, amount: number,
      resource: 'requests' | 'input' | 'output') {
    if (!this.pool) return;
    const { root, members, size } = this.pool;
    const share = Math.floor(limit * 0.75 / size);
    let available = limit - used(root);
    for (const other of members) if (other !== this && !other.#shareReleased) available -= Math.max(0, share - used(other));
    const shortfall = amount - (limit - used(root));
    if (shortfall > 0) {
      // Actual meters may release peer estimates or in-flight output. Wait only
      // at admission, before a transport slot is taken; never borrow that space.
      let pending = 0;
      for (const peer of members) if (peer !== this && peer.#active) {
        if (resource === 'input') pending += peer.#pendingInput;
        if (resource === 'output') pending += peer.#outputReserved + peer.#pausedOutput;
      }
      const reason = `insufficient shared capacity: ${resource}`;
      if (pending >= shortfall) throw new PeerReservation(reason);
      throw new SubagentBudgetError(reason);
    }
    if (amount > available) throw new PeerReservation('parallel member limit; remaining capacity reserved for peers');
  }

  reason(): string | undefined {
    const root = this.pool?.root ?? this;
    if (root.#requests >= this.maxRequests) return 'model requests';
    if (root.#input >= this.maxInput) {
      // shouldStop runs before admission. A peer's outstanding estimate may
      // fill the pool temporarily; protect() still gates the exact request.
      let settled = root.#input;
      if (this.pool) for (const peer of this.pool.members) {
        if (peer !== this && peer.#active) settled -= peer.#pendingInput;
      }
      if (settled >= this.maxInput) return 'cumulative input';
    }
    if (root.#outputCharged >= this.maxOutput) {
      let settled = root.#outputCharged;
      if (this.pool) for (const peer of this.pool.members) {
        if (peer !== this && peer.#active) settled -= peer.#pausedOutput;
      }
      if (settled >= this.maxOutput) return 'cumulative output';
    }
    if (root.elapsed() >= this.maxMs) return 'elapsed time';
  }

  check() {
    const reason = this.reason();
    if (reason) throw new SubagentBudgetError(reason);
  }

  reserve(input: number) {
    this.check();
    if (this.#input + input > this.maxInput) throw new SubagentBudgetError('cumulative input including the next request');
    if (this.pool) {
      this.protect(this.maxRequests, b => b.#requests, 1, 'requests');
      this.protect(this.maxInput, b => b.#input, input, 'input');
      this.pool.root.reserve(input);
    }
    this.#requests++;
    this.#input += input;
    // A single ACP turn can have multiple estimates awaiting its final meter.
    this.#pendingInput += input;
    this.#estimated++;
  }

  checkOutput(maximum: number) {
    // Transport retries skip begin(); queueing and backoff still use shared time.
    if ((this.pool?.root ?? this).elapsed() >= this.maxMs) throw new SubagentBudgetError('elapsed time');
    // Input may have grown while this admitted request waited for a slot or
    // a retry. Its own reservation is already counted, so equality is safe.
    if (this.#input > this.maxInput) throw new SubagentBudgetError('cumulative input');
    if (maximum > this.maxOutput - this.#outputCharged - this.#outputReserved)
      throw new SubagentBudgetError('cumulative output including the next request');
    if (this.pool) this.protect(this.maxOutput, b => b.#outputCharged + b.#outputReserved, maximum, 'output');
  }

  reserveOutput(maximum: number) {
    this.checkOutput(maximum);
    const settleRoot = this.pool?.root.reserveOutput(maximum);
    this.#outputReserved += maximum;
    let settled = false;
    return (actual?: number) => {
      if (settled) return;
      settled = true;
      settleRoot?.(actual);
      this.#outputReserved -= maximum;
      // Attempts without an observed completion count consume their allowance.
      // If a provider exceeded its requested maximum, keep the full actual.
      const known = Number.isSafeInteger(actual) && actual! >= 0;
      this.#outputCharged += known ? actual! : maximum;
      if (!known) this.#unreportedOutputAttempts++;
      this.wakePeers();
    };
  }

  open() {
    this.pool?.root.open();
    if (++this.#active !== 1) return;
    // A resume exposes in-flight estimates again, without reclaiming a released share.
    this.pool?.members.add(this);
    this.#start = performance.now();
  }
  close() {
    this.pool?.root.close();
    if (--this.#active !== 0) return;
    this.releaseShare();
    this.#elapsed = this.elapsed();
    this.#start = undefined;
  }
  private elapsed() { return this.#elapsed + (this.#start === undefined ? 0 : performance.now() - this.#start); }

  recordClientAttempt() { this.pool?.root.recordClientAttempt(); this.#clientAttempts++; }

  reconcileInput(adjustment: number, wasEstimated: boolean, estimate = this.#pendingInput) {
    this.pool?.root.reconcileInput(adjustment, wasEstimated, estimate);
    this.#input += adjustment;
    if (wasEstimated) {
      this.#estimated--;
      this.#pendingInput -= estimate;
    }
    if (adjustment < 0 || wasEstimated) this.wakePeers();
  }

  // The estimate is still charged, but no future meter can release it.
  settleEstimate(estimate: number) {
    this.pool?.root.settleEstimate(estimate);
    this.#pendingInput -= estimate;
    this.wakePeers();
  }

  // The allowance stays charged. Only a clean ACP pause may make a peer wait.
  pauseOutput(maximum: number) {
    this.pool?.root.pauseOutput(maximum);
    this.#pausedOutput += maximum;
  }

  reconcilePause(maximum: number, metered = true) {
    this.pool?.root.reconcilePause(maximum, metered);
    this.#pausedOutput -= maximum;
    if (metered) {
      this.#outputCharged -= maximum;
      this.#unreportedOutputAttempts--;
    }
    this.wakePeers();
  }

  report(output: number, cached: number) {
    this.pool?.root.report(output, cached);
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
  #details: { cacheWrite?: number; reasoning?: number } = {};
  #reports = { cacheWrite: 0, reasoning: 0 };
  #pauses = new WeakMap<object, PendingRequest[]>();
  #covered = 0;
  #pending?: PendingRequest;
  // Per run, not per shared workflow/checkpoint budget. null is irreversible.
  #model?: UsageModel | null;
  get usageModel() { return this.#model ?? undefined; }
  #settleAttempts = new Set<() => void>();
  #queued?: () => void;

  // Hold output while queued for a transport slot. Otherwise two peers can
  // both pass admission and the second fails too late to wait for the first.
  admitAttempt(maximum: number, signal: AbortSignal, begin?: () => void) {
    if (!Number.isSafeInteger(maximum) || maximum <= 0) throw new SubagentBudgetError('no valid completion allowance');
    this.releaseQueued();
    return this.budget.admit(() => {
      if (this.#ended !== undefined) throw new Error('Subagent usage already finished');
      this.budget.checkOutput(maximum);
      begin?.();
      const release = this.budget.reserveOutput(maximum);
      const listener = addAbortListener(signal, () => this.releaseQueued());
      this.#queued = () => { listener[Symbol.dispose](); release(0); };
    }, signal);
  }

  releaseQueued() {
    this.#queued?.();
    this.#queued = undefined;
  }
  #unreported = 0;
  #cacheReports = 0;
  get cacheReported() { return this.#cacheReports > 0 && this.#cacheReports + this.#covered === this.#requests; }
  #ended?: number;
  constructor(readonly budget: SubagentBudget, readonly timing?: ChildTiming) { budget.open(); }

  finish() {
    if (this.#ended !== undefined) return;
    this.#ended = performance.now();
    this.releaseQueued();
    // Iterator.return() may be queued behind a provider's outstanding next().
    for (const settle of this.#settleAttempts) settle();
    this.#settleRequest();
    this.budget.close();
  }

  begin(messages: readonly unknown[], tools: readonly unknown[] = []) {
    // A kernel retry has its own logical reservation, even if the discarded
    // response never reached onUsage. Settle its fallback before admission.
    this.#settleRequest();
    const estimate = Math.max(1, estimateContextTokens(messages) + estimateToolTokens(tools));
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
    // Swap the queue hold for a metered attempt synchronously, rechecking
    // elapsed time and the actual request cap before any network operation.
    this.releaseQueued();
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
      if (pending && pending === this.#pending && pending.observed === observed) {
        if (cache.group && cache.toolPause && !raw && !signal?.aborted) {
          // Keep one allowance (the largest) until this turn reports its meter.
          this.budget.pauseOutput(maximum);
          const previous = this.#pauses.get(cache.group)?.find(p => p.cache?.pauseCharge !== undefined)?.cache;
          if (previous?.pauseCharge !== undefined) {
            this.budget.reconcilePause(Math.min(previous.pauseCharge, maximum));
            previous.pauseCharge = Math.max(previous.pauseCharge, maximum);
          } else cache.pauseCharge = maximum;
        }
        this.#reconcilePrompt(pending, cacheCount(raw?.prompt_tokens));
      }
    };
    const listener = signal && addAbortListener(signal, settle);
    this.#settleAttempts.add(settle);
    return settle;
  }

  // Only commit provider metadata once the outer iterator accepts the sample.
  readonly #accept = new WeakMap<object, () => void>();
  acceptSample(stream: object) { this.#accept.get(stream)?.(); }

  /** Called inside the reserved attempt, before the SDK opens the stream. */
  async observeResponse<T>(open: () => Promise<AsyncIterable<T>>, codex?: { url: string; sessionId?: string; priorityModel?: string },
    identity?: { provider?: unknown; model?: unknown; signal?: AbortSignal }) {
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
          cache.hit = cacheCount(usage.input_tokens_details?.cached_tokens) ?? cache.hit;
          cache.reasoning = cacheCount(usage.output_tokens_details?.reasoning_tokens) ?? cache.reasoning;
          cache.cacheWrite = cacheCount(usage.input_tokens_details?.cache_write_tokens) ?? cache.cacheWrite;
        }, this.timing?.observe(), codex.priorityModel ? () => codex.priorityModel : undefined);
      }
      return open();
    }
    const stream = await open();
    let started = false, commit: (() => void) | undefined;
    const observed = (async function* () {
      started = true;
      let toolPause = false;
      for await (const chunk of stream) {
        identity?.signal?.throwIfAborted();
        const finish = (chunk as { choices?: { finish_reason?: string }[] } | null)?.choices?.[0]?.finish_reason;
        if (finish) toolPause = finish === 'tool_calls';
        const group = (chunk as {usageGroup?: unknown} | null)?.usageGroup;
        const usage = (chunk as { usage?: { prompt_cache_hit_tokens?: unknown;
          prompt_tokens_details?: { cached_tokens?: unknown } } } | null)?.usage;
        // DeepSeek's native counter takes precedence over OpenAI details.
        const hit = cacheCount(usage?.prompt_cache_hit_tokens) ?? cacheCount(usage?.prompt_tokens_details?.cached_tokens);
        if (hit !== undefined || group) {
          const apply = () => {
            if (group && typeof group === 'object') cache.group = group;
            if (hit !== undefined) cache.hit = hit;
          };
          if (identity?.signal) commit = apply; else apply();
        }
        yield chunk;
        commit = undefined;
      }
      cache.toolPause = toolPause; // Only clean EOF, never a failed or abandoned stream.
    })();
    // Cancellation during open calls return() before the generator enters for-await.
    const close = observed.return.bind(observed);
    observed.return = async value => {
      if (started) return close(value);
      started = true;
      const result = await close(value);
      await stream[Symbol.asyncIterator]().return?.();
      return result;
    };
    if (identity?.signal) this.#accept.set(observed, () => commit?.());
    return observed;
  }

  report(usage: ChildUsage) {
    if (this.#ended !== undefined) return;
    // Keep accepting kernel samples from clients without a metered fork.
    if (this.#pending || this.#requests === 0) this.#settleRequest(usage);
  }

  #reconcilePrompt(pending: PendingRequest, reported: number | undefined) {
    if (reported === undefined) return;
    const adjustment = reported - (pending.prompt ?? pending.estimate);
    const wasEstimated = pending.prompt === undefined;
    pending.prompt = reported;
    this.#input += adjustment;
    if (wasEstimated) this.#unreported--;
    this.budget.reconcileInput(adjustment, wasEstimated, pending.estimate);
  }

  #settleRequest(core?: ChildUsage) {
    const pending = this.#pending;
    this.#pending = undefined;
    const raw = pending?.observed?.();
    const provider = pending?.cache;
    // Even an undispatched logical request contributes estimated input.
    if ((pending || core) && !provider?.opened) this.#model = null;
    // A local ACP turn can pause for several kernel tools. Keep estimates
    // until the same in-process turn actually returns its cumulative meter.
    // A cancelled, replaced or unmetered turn remains incomplete.
    const paused = provider?.group && provider.toolPause && !raw && pending?.prompt === undefined;
    if (pending && provider?.group) {
      const group = provider.group;
      if (paused) {
        const pauses = this.#pauses.get(group) ?? [];
        pauses.push(pending);
        this.#pauses.set(group, pauses);
      } else if (cacheCount(raw?.prompt_tokens) !== undefined) {
        for (const pause of this.#pauses.get(group) ?? []) {
          this.#input -= pause.estimate;
          this.#unreported--;
          this.#covered++;
          this.budget.reconcileInput(-pause.estimate, true, pause.estimate);
          if (pause.cache?.pauseCharge !== undefined)
            this.budget.reconcilePause(pause.cache.pauseCharge, cacheCount(raw?.completion_tokens) !== undefined);
        }
        this.#pauses.delete(group);
      }
    }
    // The kernel fills absent prompt/completion counts with zero. Do not let
    // those placeholders erase observed provider data. Prefer its cache decoder.
    const reported = count(core?.prompt_tokens) || cacheCount(raw?.prompt_tokens);
    if (pending) {
      this.#reconcilePrompt(pending, reported);
      if (pending.prompt === undefined && !paused) this.budget.settleEstimate(pending.estimate);
    }
    if (!core && !raw && provider?.hit === undefined) return;
    // Neither kernel zero nor a translated Codex zero proves a cache miss.
    const rawHit = cacheCount(raw?.cached_tokens);
    const hit = provider?.hit ?? (cacheCount(core?.cached_tokens) ||
      (provider?.codex && rawHit === 0 ? undefined : rawHit));
    if (pending && hit !== undefined) this.#cacheReports++;
    const cached = Math.min(reported ?? pending?.prompt ?? Infinity, hit ?? 0);
    const output = count(core?.completion_tokens) || count(raw?.completion_tokens);
    this.#cached += cached;
    this.#output += output;
    // Details are cumulative stream samples, not additional budget charges.
    const cacheWrite = provider?.cacheWrite ?? cacheCount(raw?.cache_write_tokens) ?? cacheCount(core?.cache_write_tokens);
    const reasoning = provider?.reasoning ?? cacheCount(raw?.reasoning_tokens) ?? cacheCount(core?.reasoning_tokens);
    if (cacheWrite !== undefined && reported !== undefined && cacheWrite <= reported) {
      this.#reports.cacheWrite++;
      this.#details.cacheWrite = (this.#details.cacheWrite ?? 0) + cacheWrite;
    }
    if (reasoning !== undefined && reasoning <= output) {
      this.#reports.reasoning++;
      this.#details.reasoning = (this.#details.reasoning ?? 0) + reasoning;
    }
    this.budget.report(output, cached);
  }

  snapshot() {
    const details: { cacheWrite?: number; reasoning?: number; reasoningMin?: number; cacheWriteMin?: number } = {};
    for (const key of ['reasoning','cacheWrite'] as const) {
      const value = this.#details[key];
      if (value === undefined) continue;
      if (this.#reports[key] + this.#covered === this.#requests) details[key] = value;
      else if (value > 0) details[key === 'reasoning' ? 'reasoningMin' : 'cacheWriteMin'] = value;
    }
    return { requests: this.#requests, clientAttempts: this.#clientAttempts, input: this.#input, cached: this.#cached, output: this.#output,
      ...details, estimatedRequests: this.#unreported, elapsedMs: Math.round((this.#ended ?? performance.now()) - this.#started) };
  }
}
