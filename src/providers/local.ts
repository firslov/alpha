import type { LlmClient } from 'agent-sh';
import type { BusEvent } from '../bridges/types.js';
import { localEndpoint, localProvider, streamLocalModel, type LocalModelChunk, type LocalModelRequest } from '../integrations.js';

// The stream (and thus the kernel's normal usage event) may have ended on a
// tool call. Never send an empty agent:usage: consumers interpret it as zero.
function settlement(usage?: LocalModelChunk['usage']): BusEvent {
  if (!usage) return { name: 'agent:usage-unreported', payload: {} };
  const { prompt_tokens, completion_tokens, total_tokens, prompt_tokens_details: input, completion_tokens_details: output } = usage;
  const hit = input?.cached_tokens;
  return { name: 'agent:usage', payload: {
    prompt_tokens, completion_tokens, total_tokens, estimated_context_tokens: null,
    cache_reported: hit !== undefined,
    ...(hit !== undefined && { cached_prompt_tokens: hit, prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: prompt_tokens - hit }),
    ...(input?.cache_write_tokens !== undefined && { cache_write_tokens: input.cache_write_tokens }),
    ...(output && { reasoning_tokens: output.reasoning_tokens }),
  } };
}

/** Bind below the ordinary message, image, budget and admission guards. A
 * provider never receives the kernel, the SDK credentials or a tool executor.
 * Like an SDK it can only produce tool-call deltas for the current agent loop. */
export function bindLocalModels(client: LlmClient, sessionId: string | undefined, lifetime: AbortSignal, interrupt?: LocalModelRequest['interruptTools'],
  mainPrefix?: (messages: LocalModelRequest['messages'], signal: AbortSignal) => number | undefined,
  main?: { isAssignment: () => boolean; canRecall?: () => boolean; onEvent: (event: BusEvent) => void }) {
  let epoch: AbortController | undefined;
  let scope: AbortSignal | undefined;
  let compacted: AbortSignal | undefined;
  const metered = new WeakSet<object>();
  const reset = () => {
    compacted = undefined;
    epoch?.abort();
    epoch = scope = undefined;
  };
  const transport = client as unknown as {
    config?: { provider?: string; baseURL?: string; apiKey?: string };
    stream: (o: Parameters<LlmClient['stream']>[0]) => PromiseLike<AsyncIterable<unknown>>;
    complete: LlmClient['complete'];
  };
  const { stream, complete } = transport;
  // The kernel can stop immediately after a tool (submit_result, iteration
  // limit, etc.) without requesting another stream or aborting the run signal.
  // Only the tool-bearing loop owns this lease, never a simultaneous summary.
  let lease: { controller: AbortController; receipts: NonNullable<LocalModelRequest['receipts']> } | undefined;
  const finish = () => {
    const current = lease;
    lease = undefined;
    current?.controller.abort();
  };
  function open(options: Parameters<LlmClient['stream']>[0]) {
    const { provider, baseURL, apiKey } = transport.config ?? {};
    if (!provider || !localProvider(provider)) return;
    if (!apiKey || baseURL !== localEndpoint(provider)) throw Error(`Invalid local model endpoint: ${provider}`);
    const { signal, tools } = options;
    // 0.18 creates one signal per transport attempt. The bridge, not a
    // request signal, owns the tool round until processing-done / child end.
    const dynamicPrefix = signal && mainPrefix?.(options.messages, signal);
    // A final answer can have an empty tool list after a guarded read. Keep
    // that request on the same lease so the provider retires the parked MCP
    // call before starting it. A concurrent summary never has a main prefix.
    const owned = tools?.length && signal
      ? lease ??= { controller: new AbortController(), receipts: [] }
      : dynamicPrefix !== undefined ? lease : undefined;
    const run = owned?.controller.signal ?? signal;
    if (dynamicPrefix !== undefined && !scope) {
      epoch = new AbortController();
      scope = AbortSignal.any([lifetime, epoch.signal]);
    }
    const { reasoning_effort: effort, preferredEffort } = options as { reasoning_effort?: unknown; preferredEffort?: unknown };
    const request: LocalModelRequest = {
      ...(typeof effort === 'string' && { effort }),
      ...(typeof preferredEffort === 'string' && { preferredEffort }),
      conversation: scope && dynamicPrefix !== undefined ? { scope, dynamicPrefix,
        ...(main && { noReuse: main.isAssignment(), canRecall: main.canRecall?.(), settleUsage: (usage, group) => {
          if (!metered.has(group)) main.onEvent(settlement(usage));
        } }),
        ...(owned && compacted === run && { autoCompacted: true }) } : undefined,
      run: run ?? {}, sessionId, model: options.model ?? client.model, tools,
      messages: options.messages, maxTokens: options.max_tokens,
      receipts: owned?.receipts.splice(0),
      signal: signal ? AbortSignal.any(owned ? [signal, owned.controller.signal, lifetime] : [signal, lifetime]) : lifetime,
      interruptTools: owned && ((cause) => {
        if (lease === owned && !signal?.aborted && !owned.controller.signal.aborted && !lifetime.aborted) interrupt?.(cause);
      }),
    };
    if (owned) compacted = undefined;
    return streamLocalModel(provider, request);
  }
  transport.stream = function (options) {
    const local = open(options);
    return local ? Promise.resolve(local) : stream.call(this, options);
  };
  transport.complete = async function (options) {
    const local = open({ messages: options.messages, model: options.model, max_tokens: options.max_tokens ?? 1024 });
    if (!local) return complete.call(this, options);
    let result = '';
    for await (const chunk of local) result += chunk.choices[0]?.delta.content ?? '';
    return result;
  };
  return Object.assign(finish, {
    reset,
    consumed(chunk: unknown) {
      const sample = chunk as LocalModelChunk | undefined;
      if (sample?.usage && sample.usageGroup && typeof sample.usageGroup === 'object') metered.add(sample.usageGroup);
    },
    afterCompact(auto: boolean) {
      if (auto && lease?.receipts.length && scope) compacted = lease.controller.signal;
      else reset();
    },
    record(event: { role: string; toolName?: string; isError?: boolean }) {
      if (lease && event.role === 'tool' && event.toolName)
        lease.receipts.push({ name: event.toolName, isError: !!event.isError });
    },
  });
}
