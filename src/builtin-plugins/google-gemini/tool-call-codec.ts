import type { ToolCallCodec } from '../../integrations.js';

export const geminiBaseURL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
const official = (url?: string) => url?.replace(/\/+$/, '') === geminiBaseURL.slice(0, -1);
const signature = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

// The registry shares codecs across clients; the pending array belongs to just one response.
const streams = new WeakMap<ReadonlyArray<{ id: string }>, Map<number, number | null>>();

/** Gemini is the only component that understands its wire and legacy forms. */
export const geminiToolCallCodec: ToolCallCodec = {
  decode(chunk, pending, url) {
    if (!official(url)) return;
    const call = chunk as {
      index?: number; id?: string; function?: { arguments?: string };
      extra_content?: { google?: { thought_signature?: unknown } };
    };
    let slots = streams.get(pending);
    if (!slots) streams.set(pending, slots = new Map());
    const wireIndex = typeof call.index === 'number' && Number.isSafeInteger(call.index) && call.index >= 0 ? call.index : undefined;
    let index: number;
    if (call.id) {
      const existing = pending.findIndex(item => item?.id === call.id);
      index = existing < 0 ? pending.length : existing;
      if (wireIndex !== undefined) {
        const bound = slots.get(wireIndex);
        // A conflicting ID still owns its own fragment, but the wire index alone is now ambiguous.
        slots.set(wireIndex, bound === undefined || bound === index ? index : null);
      }
    } else {
      const bound = wireIndex === undefined ? undefined : slots.get(wireIndex);
      if (bound == null) {
        // Dropping arguments can turn a partial call into a call with defaults.
        if (call.function?.arguments) throw Error('Ambiguous Gemini tool arguments: missing a unique call ID or index.');
        return null;
      }
      index = bound;
    }
    const value = call.extra_content?.google?.thought_signature;
    return { index, ...(signature(value) ? { metadata: { source: geminiBaseURL, signature: value } } : {}) };
  },
  encode(call, url) {
    if (!official(url)) return;
    const stored = call as { type?: string; providerMetadata?: { source?: string; signature?: unknown }; googleThoughtSignature?: unknown };
    if (stored.type !== 'function') return;
    // The retired decoder captured the legacy field only at the official endpoint.
    const value = stored.providerMetadata === undefined ? stored.googleThoughtSignature :
      stored.providerMetadata?.source === geminiBaseURL ? stored.providerMetadata.signature : undefined;
    if (signature(value)) return { extra_content: { google: { thought_signature: value } } };
  },
};
