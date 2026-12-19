import type { LlmClient } from 'agent-sh';
import { localEndpoint, localProvider, streamLocalModel, type LocalModelRequest } from '../integrations.js';

/** Bind below the ordinary message, image, budget and admission guards. A
 * provider never receives the kernel, the SDK credentials or a tool executor.
 * Like an SDK it can only produce tool-call deltas for the current agent loop. */
export function bindLocalModels(client: LlmClient, sessionId: string | undefined, lifetime: AbortSignal, interrupt?: () => void,
  mainPrefix?: (messages: LocalModelRequest['messages'], signal: AbortSignal) => number | undefined) {
  let epoch: AbortController | undefined;
  let scope: AbortSignal | undefined;
  let compacted: AbortSignal | undefined;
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
  let lease: { signal: AbortSignal; controller: AbortController; receipts: NonNullable<LocalModelRequest['receipts']> } | undefined;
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
    if (tools?.length && signal && lease?.signal !== signal) {
      finish();
      lease = { signal, controller: new AbortController(), receipts: [] };
    }
    const owned = signal && lease?.signal === signal ? lease : undefined;
    const dynamicPrefix = signal && mainPrefix?.(options.messages, signal);
    if (dynamicPrefix !== undefined && !scope) {
      epoch = new AbortController();
      scope = AbortSignal.any([lifetime, epoch.signal]);
    }
    const { reasoning_effort: effort, preferredEffort } = options as { reasoning_effort?: unknown; preferredEffort?: unknown };
    const request: LocalModelRequest = {
      ...(typeof effort === 'string' && { effort }),
      ...(typeof preferredEffort === 'string' && { preferredEffort }),
      conversation: scope && dynamicPrefix !== undefined ? { scope, dynamicPrefix,
        ...(owned && compacted === owned.signal && { autoCompacted: true }) } : undefined,
      run: signal ?? {}, sessionId, model: options.model ?? client.model, tools,
      messages: options.messages, maxTokens: options.max_tokens,
      receipts: owned?.receipts.splice(0),
      signal: owned ? AbortSignal.any([owned.signal, owned.controller.signal, lifetime])
        : signal ? AbortSignal.any([signal, lifetime]) : lifetime,
      interruptTools: owned && (() => {
        if (lease === owned && !owned.signal.aborted && !lifetime.aborted) interrupt?.();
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
    afterCompact(auto: boolean) {
      if (auto && lease?.receipts.length && scope && !lease.signal.aborted) compacted = lease.signal;
      else reset();
    },
    record(event: { role: string; toolName?: string; isError?: boolean }) {
      if (lease && event.role === 'tool' && event.toolName)
        lease.receipts.push({ name: event.toolName, isError: !!event.isError });
    },
  });
}
