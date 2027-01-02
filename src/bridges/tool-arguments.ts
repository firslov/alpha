// Bound serialized arguments, never prose, reasoning, tool results or a later
// response. Allow for JSON escaping, particularly in tools that carry files.
const KiB = 1024;
const small = new Set(['jobs', 'list_skills', 'load_capabilities', 'conversation_list', 'project_management_catalog', 'project_work_status']);
const lookup = new Set(['read_file', 'ls', 'locate_read', 'conversation_read', 'conversation_wait', 'conversation_task']);
const bulk = new Set(['write_file', 'edit_file', 'edit_batch']);
const batchLimit = 8192 * KiB;
const fileLimit = 4096 * KiB;
const envelope = { limit: fileLimit + KiB, window: Infinity };

function policy(name: string) {
  if (small.has(name)) return { limit: 4 * KiB, window: KiB };
  if (lookup.has(name)) return { limit: 64 * KiB, window: 4 * KiB };
  // Even 256 KiB of identical control characters is legal editor input.
  if (name === 'browser_write') return { limit: 2048 * KiB, window: Infinity };
  if (bulk.has(name)) return { limit: fileLimit, window: 256 * KiB };
  return { limit: 512 * KiB, window: 16 * KiB };
}

// At least eight cycles. Find a candidate on a short prefix, then verify the
// entire window. Do not repeatedly search a large, nearly periodic file.
function periodic(block: string) {
  const max = Math.min(1024, block.length / 8);
  const period = block.slice(0, 3 * max).indexOf(block.slice(0, 2 * max), 1);
  return period > 0 && block.startsWith(block.slice(0, -period), period);
}

// Probe once, on a bounded prefix. Parsing through the candidate rejects a
// nested args.name and quoted examples. Late keys are resolved at extraction.
function wrappedPolicy(prefix: string, key: 'name' | 'tool') {
  const field = key === 'tool' ? /"tool"\s*:\s*"[\w.-]+"/g : /"name"\s*:\s*"[\w.-]+"/g;
  for (const match of prefix.matchAll(field)) {
    try {
      const head = JSON.parse(prefix.slice(0, match.index + match[0].length) + '}');
      if (typeof head?.[key] === 'string') return policy(head[key]);
    } catch { /* not a complete top-level property */ }
  }
}

type Slot = { limit: number; window: number; bytes: number; tail: string; high: boolean; key?: 'name' | 'tool' };
type Call = { name: string; argumentsJson: string };

/** One instance per response, keyed by the provider's decoded call index.
 * Errors contain neither argument fragments nor model-supplied tool names:
 * apart from privacy, transport retry heuristics inspect error text. */
export function toolArgumentGuard(mode: string) {
  const calls = new Map<number, Slot>();
  let total = 0, fence = 0;
  let opening: 'header' | 'json' | 'body' | 'skip' = 'header';
  let padding = 0;
  let failure: Error | undefined;
  function fail(reason: string): never {
    failure = Error(`Model tool argument ${reason}; nothing dispatched. Check prior receipts and split large inputs.`);
    throw failure;
  }

  function push(index: number, name: string, fragment?: string, extracted = false) {
    let slot = calls.get(index);
    if (!slot) {
      if (index >= 256 || calls.size >= 256) fail('call count or index limit');
      const key = index < 0 ? 'tool' : !extracted && mode === 'deferred' && name === 'use_extension' ? 'name' : undefined;
      slot = { ...(key ? envelope : policy(name)), bytes: 0, tail: '', high: false, key };
      calls.set(index, slot);
    }
    if (fragment == null || fragment === '') return;
    if (typeof fragment !== 'string') fail('invalid fragment');
    // Inspect only the delta, never flatten the accumulated rope per token.
    let added = Buffer.byteLength(fragment);
    if (slot.high && /^[\uDC00-\uDFFF]/.test(fragment)) added -= 2;
    slot.high = /[\uD800-\uDBFF]$/.test(fragment);
    slot.bytes += added;
    total += added;
    if (slot.bytes > slot.limit || total > batchLimit) fail('size limit');

    if (!slot.key && !Number.isFinite(slot.window)) return;
    slot.tail += fragment;
    if (slot.key) {
      if (slot.tail.length < KiB) return;
      const inner = wrappedPolicy(slot.tail.slice(0, KiB), slot.key);
      slot.key = undefined;
      if (inner) {
        slot.window = inner.window;
        slot.limit = inner.limit + KiB; // wrapper overhead
        if (slot.bytes > slot.limit) fail('size limit');
      }
      if (!Number.isFinite(slot.window)) slot.tail = '';
    }
    // Overlap fixed windows so JSON prefixes and SSE boundaries cannot hide
    // a sustained loop. Take shorter steps for paths without reducing periods.
    while (slot.tail.length >= slot.window) {
      if (periodic(slot.tail.slice(0, slot.window))) fail('repetition');
      slot.tail = slot.tail.slice(slot.window / (slot.window === 4 * KiB ? 8 : 2));
    }
  }

  return {
    push,
    get failure() { return failure; },
    finish() {
      if (failure) throw failure;
      if (opening === 'body') fail('incomplete inline fence');
    },
    // The filter also sees ```toolbox etc. Only inspect a tool marker with a
    // newline and a JSON object. Count marker whitespace apart from payload.
    inline(part: string, closed: boolean) {
      if (opening === 'header' || opening === 'json') {
        const body = part.trimStart();
        const lead = part.slice(0, part.length - body.length);
        const bytes = Buffer.byteLength(lead);
        padding += bytes;
        total += bytes;
        if (padding > envelope.limit || total > batchLimit) fail('size limit');
        if (lead.includes('\n')) opening = 'json';
        if (body) opening = opening === 'json' && body.startsWith('{') ? 'body' : 'skip';
        part = body;
      }
      if (opening === 'body') push(-1 - fence, '', part);
      if (closed) { fence++; opening = 'header'; padding = 0; }
    },
    // Use the raw extension args BEFORE schema validation can rewrite them
    // into a short _error. Presentation and dispatch still use the kernel.
    extracted(batch: Call[]) {
      for (const [i, call] of batch.entries()) {
        if (mode === 'inline') push(i, call.name, call.argumentsJson);
        else if (call?.name === 'use_extension') {
          const raw = JSON.parse(call.argumentsJson);
          push(i, raw?.name, JSON.stringify(raw?.args ?? {}), true);
        }
      }
    },
  };
}
