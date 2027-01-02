import { hash } from 'node:crypto';

export type Wire = { model: string; input: unknown[]; [key: string]: unknown };
type Anchor = { id: string; count: number; digest: string };

// Compare the entire non-input contract (including tools, reasoning, priority,
// cache scope and instructions) plus the exact prefix the next call must echo.
function fingerprint({ input: _, ...config }: Wire, prefix: unknown[]) {
  return hash('sha256', JSON.stringify([config, prefix]));
}

// Same projection as agent-sh's toResponsesRequest, not a text-only comparison.
// Unknown/lossy items, partial tools and hidden reasoning must not be skipped.
function replay(item: Record<string, any>) {
  if (!item || (item.status && item.status !== 'completed')) return;
  switch (item.type) {
    case 'reasoning':
      if (typeof item.encrypted_content === 'string' && item.encrypted_content) return item;
      break;
    case 'function_call': {
      const { call_id, name, arguments: args } = item;
      if (typeof call_id === 'string' && call_id && typeof name === 'string' && name && typeof args === 'string')
        return { type: 'function_call', call_id, name, arguments: args };
      break;
    }
    case 'message': {
      const part = Array.isArray(item.content) && item.content.length === 1 && item.content[0];
      if (item.role === 'assistant' && part?.type === 'output_text' && typeof part.text === 'string' && part.text
          && (!part.annotations || (Array.isArray(part.annotations) && !part.annotations.length))) {
        return { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: part.text, annotations: [] }] };
      }
    }
  }
}

/** An anchor belongs to exactly one live socket. Retain no prompt or output
 * after completion. Never treat a cached input prefix alone as server state. */
export class Continuation {
  private anchor?: Anchor;
  private output: unknown[] = [];
  private ambiguous = false;

  encode(wire: Wire) {
    const prev = this.anchor;
    this.anchor = undefined;
    this.output = [];
    this.ambiguous = false;
    const incremental = !!prev && wire.input.length > prev.count
      && fingerprint(wire, wire.input.slice(0, prev.count)) === prev.digest;
    const text = JSON.stringify({ type: 'response.create', ...wire, ...(incremental && {
      previous_response_id: prev.id, input: wire.input.slice(prev.count),
    }) });
    return { text, incremental };
  }

  observe(wire: Wire, event: Record<string, any>) {
    if (event.type === 'response.output_item.done') {
      if (event.output_index !== this.output.length || this.output.length >= 4096) this.ambiguous = true;
      else this.output.push(replay(event.item));
    }
    if (event.type !== 'response.completed' && event.type !== 'response.done') return;
    const { id, status, output } = event.response ?? {};
    const done = this.output;
    this.output = [];
    if (this.ambiguous || status !== 'completed' || typeof id !== 'string' || !id || id.length > 512) return;
    const items = Array.isArray(output) && output.length ? output.map(replay) : done;
    if (!items.length || items.some((item: unknown) => !item)
        || (done.length && JSON.stringify(done) !== JSON.stringify(items))) return;
    const prefix = wire.input.concat(items);
    this.anchor = { id, count: prefix.length, digest: fingerprint(wire, prefix) };
  }
}
