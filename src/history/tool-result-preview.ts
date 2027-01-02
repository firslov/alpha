import { createHash } from 'node:crypto';
import type { AgentMessage } from './session-store.js';
import { clipHeadTail } from '../unicode.js';
import { ImageReference } from '../image-context.js';
import { isDatasetListing } from '../read-files.js';

// Factor only an exact, caller-specified directory on a flat data listing.
// No path normalization, sorting, omission or change to the stored tool receipt.
function datasetPaths(text: string, raw: string): string | undefined {
  if (!isDatasetListing(text) || raw.length > 8192) return;
  let path: unknown;
  try { path = JSON.parse(raw)?.path; } catch { return; }
  if (typeof path !== 'string' || !path || /[\x00-\x09\x0b-\x1f\x7f]/.test(text)) return;
  const directoryPrefix = /[\\/]$/.test(path) ? path : text.slice(0, path.length + 1);
  if (!directoryPrefix.startsWith(path) || !/[\\/]$/.test(directoryPrefix)) return;
  const filenames = [];
  for (const line of text.split('\n')) {
    const name = line.slice(directoryPrefix.length);
    if (!line.startsWith(directoryPrefix) || !name || name === '.' || name === '..' || /[\\/]/.test(name)) return;
    filenames.push(name);
  }
  const compact = JSON.stringify({ directoryPrefix, filenames });
  return compact.length < text.length * 0.8 ? compact : undefined;
}

// Structured receipts, edits, permissions, images and provider-specific
// tool protocols keep their own semantics. Only bound large plaintext logs.
const logTools = new Set(['bash', 'read_file', 'grep', 'glob', 'ls']);
const repeatableReads = new Set(['read_file', 'read_files', 'locate_read', 'grep', 'glob', 'ls']);
const threshold = 12_000;
interface Evidence { text: string; ref: string; preview?: string }
const cache = new WeakMap<object, Evidence>();
export const isTextLogTool = (name: unknown) => typeof name === 'string' && logTools.has(name);

function evidence(message: AgentMessage): Evidence | undefined {
  if (message.role !== 'tool') return;
  const text = message.content;
  if (typeof text !== 'string' || text.length <= threshold) return;
  const existing = cache.get(message);
  if (existing?.text === text) return existing;
  // Content identity survives compaction/restore and reused provider call IDs.
  const item = { text, ref: createHash('sha256').update(JSON.stringify(text)).digest('hex') };
  cache.set(message, item);
  return item;
}

// ACP cold replay only. Never clip a current batch, mixed error result or
// arbitrary JSON. Keep each path and status, plus a lossless archive link.
export function archivedBatchPreview(text: string): string {
  if (text.length <= threshold || !text.startsWith('[')) return text;
  try {
    const rows = JSON.parse(text);
    if (!Array.isArray(rows) || !rows.length || rows.length > 5 ||
        !rows.every(row => row?.ok === true && typeof row.path === 'string' && typeof row.text === 'string')) return text;
    const summary = JSON.stringify(rows.map(({path, text}) => ({path, ok:true, chars:text.length})));
    if (summary.length > 2000) return text;
    const ref = evidence({role:'tool',content:text})!.ref;
    return `[alpha: archived read_files ${summary}. Full result: conversation_history({"toolResult":"${ref}"}); use nextOffset for more.]`;
  } catch { return text; }
}

export function recallToolResult(messages: Iterable<AgentMessage>, ref: string): string | undefined {
  for (const message of messages) {
    const item = evidence(message);
    if (item?.ref === ref) return item.text;
  }
}

/** Only the assembled model request is projected; the live message list and
 * captures are unchanged. Stable per-result previews keep the cache prefix
 * stable, even when the kernel moves its dynamic envelope to another message. */
export function previewToolResults(messages: AgentMessage[]): AgentMessage[] {
  const names = new Map<string, string | undefined>();
  // Only fold a successful, byte-identical reread of the same request with
  // the first complete answer still in this user turn. Never skip execution.
  const args = new Map<string, string>();
  const reads = new Map<string, number>();
  // Scope to a single assembled turn. Never deduplicate by filename, remote
  // URL or against images that have left the retained tail.
  const images = new Map<string, number>();
  // A chart may compress to a few KB but still cost a full image per frame.
  // Keep a comparison pair plus all unseen results. Only this recoverable
  // model view changes; explicit history reads and stored originals stay intact.
  const frames: number[] = [];
  // The image budget is applied after previews. A repeated fresh read must
  // survive even if the earlier copy is about to become a file reference.
  let lastAssistant = messages.length - 1;
  while (lastAssistant >= 0 && messages[lastAssistant]!.role !== 'assistant') lastAssistant--;
  let result: AgentMessage[] | undefined;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === 'user') { images.clear(); names.clear(); reads.clear(); }
    if (message.role === 'assistant') {
      names.clear(); args.clear();
      for (const call of message.tool_calls ?? []) {
        if (!call?.id) continue;
        // Explicit reads of the lossless archive must bring the image back,
        // even when the first copy in this turn is now outside its byte budget.
        const recall = call.function?.name === 'read_file' && /_context_[a-f0-9]{64}\.(png|jpg|gif|webp)"/.test(call.function.arguments ?? '');
        names.set(call.id, names.has(call.id) || recall ? undefined : call.function?.name);
        if (call.function?.arguments) args.set(call.id, call.function.arguments);
      }
    }
    if (message.role !== 'tool' || !message.tool_call_id) continue;
    const name = names.get(message.tool_call_id), raw = args.get(message.tool_call_id);
    if (name === 'browser_screenshot' && Array.isArray(message.content) &&
        message.content.some(p => p?.type === 'image_url')) {
      frames.push(i);
      if (frames.length > 2) {
        const index = frames.shift()!;
        const old = messages[index]!;
        if (index < lastAssistant && Array.isArray(old.content)) {
          result ??= messages.slice();
          result[index] = { ...old, content:old.content.map(part => part?.type === 'image_url'
            ? new ImageReference('[Earlier browser frame. Use conversation_history with its entry id and imageIndex to inspect again.]', part)
            : part) };
        }
      }
      continue;
    }
    if (name && repeatableReads.has(name) && raw && typeof message.content === 'string' &&
        message.content.length >= 1024 && message.content.length <= threshold && !message.meta?.isError &&
        !(message.meta?.tool as {isError?: boolean} | undefined)?.isError && !/^\s*(?:Error:|\[cancelled\])/i.test(message.content) &&
        (name !== 'read_files' || !/"ok"\s*:\s*false/.test(message.content))) {
      const key = `${name}:${raw}`;
      const earlier = reads.get(key);
      if (earlier !== undefined && messages[earlier]!.content === message.content) {
        result ??= messages.slice();
        result[i] = { ...message, content: `[alpha: identical ${name} request and result ${i - earlier} messages earlier. Reuse that text.]` };
        continue;
      }
      reads.set(key, i);
      if (name === 'glob') {
        const compact = datasetPaths(message.content, raw);
        if (compact) {
          result ??= messages.slice();
          result[i] = { ...message, content: compact };
        }
      }
    }
    if (!isTextLogTool(name)) continue;
    if (names.get(message.tool_call_id) === 'read_file' && Array.isArray(message.content)) {
      // Multi-image results may refer to positions in the same result. Keep
      // them intact even if one frame also appeared in an earlier read.
      if (i > lastAssistant || message.content.filter(p => p?.type === 'image_url').length !== 1) continue;
      let changed = false;
      const content = message.content.map(part => {
        const url = part?.image_url?.url;
        if (part?.type !== 'image_url' || typeof url !== 'string' || !url.startsWith('data:image/')) return part;
        if (Object.keys(part).length !== 2 || Object.keys(part.image_url).length !== 1) return part;
        const key = url;
        const earlier = images.get(key);
        if (earlier === undefined) { images.set(key, i); return part; }
        changed = true;
        return new ImageReference(`[alpha: identical image ${i - earlier} messages earlier. Reopen the original with conversation_history using id and imageIndex if needed.]`, part);
      });
      if (changed) {
        result ??= messages.slice();
        result[i] = { ...message, content };
      }
      continue;
    }
    const item = evidence(message);
    if (!item) continue;
    item.preview ??= `${clipHeadTail(item.text, 3200, 1400)}\n[alpha: output preview. Read the saved tool result with conversation_history({"toolResult":"${item.ref}"}); use nextOffset for later text.]`;
    result ??= messages.slice();
    result[i] = { ...message, content: item.preview };
  }
  return result ?? messages;
}
