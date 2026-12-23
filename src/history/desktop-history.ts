import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { TranscriptActivity, TranscriptIndex } from './conversation-transcript.js';
import { wellFormedText } from '../unicode.js';
import { isTextLogTool } from './tool-result-preview.js';

const cursorKey = randomBytes(32);
function mac(scope: string, value: string) { return createHmac('sha256', cursorKey).update(scope + ':' + value).digest().subarray(0, 16); }
function sign(index: TranscriptIndex, id: string, offset?: number): string {
  const value = offset === undefined ? id : `${id}.${offset}`;
  return `${value}.${mac(index.scope, value).toString('base64url')}`;
}
function authentic(index: TranscriptIndex, token: string, signature: string) {
  const expected = mac(index.scope, token.slice(0, token.lastIndexOf('.')));
  const supplied = Buffer.from(signature, 'base64url');
  return /^[\w-]{21}[AQgw]$/.test(signature) && supplied.length === expected.length && timingSafeEqual(supplied, expected);
}
function verify(index: TranscriptIndex, token: string, detail: boolean) {
  const m = /^([a-f0-9]{8})(?:\.(\d{1,15}))?\.([\w-]{22})$/.exec(token);
  if (!m || detail !== (m[2] !== undefined) || !authentic(index, token, m[3]!)) return;
  return { id: m[1]!, offset: Number(m[2] ?? 0) };
}

function chunk(text: string, offset: number, limit: number) {
  let end = Math.min(text.length, offset + limit);
  const next = text.charCodeAt(end);
  if (next >= 0xdc00 && next <= 0xdfff && text.charCodeAt(end - 1) >= 0xd800 && text.charCodeAt(end - 1) <= 0xdbff) end--;
  return { text: wellFormedText(text.slice(offset, end)), end };
}
const PREVIEW_LIMIT = 2048;
function previewLimit(text: string) {
  if (text.length <= PREVIEW_LIMIT) return PREVIEW_LIMIT;
  // Prefer a nearby complete paragraph, without picking a blank line inside
  // a fenced block. Scan only the fixed-size preview; unbroken text still
  // uses the hard limit and the exact same continuation protocol.
  const preview = text.slice(0, PREVIEW_LIMIT);
  let boundary = PREVIEW_LIMIT;
  let fence = '';
  for (const m of preview.matchAll(/^( {0,3})(`{3,}|~{3,})([^\r\n]*)\r?\n|^[ \t]*\r?\n/gm)) {
    const run = m[2];
    if (run) {
      if (!fence && (run[0] !== '`' || !m[3]!.includes('`'))) fence = run;
      else if (fence && run[0] === fence[0] && run.length >= fence.length && !m[3]!.trim()) fence = '';
    } else if (!fence) {
      const end = m.index + m[0].length;
      if (end >= PREVIEW_LIMIT / 2) boundary = end;
    }
  }
  return boundary;
}
function activityInfo(index: TranscriptIndex, activity?: TranscriptActivity) {
  return activity && { count: activity.count, cursor: sign(index, `${activity.id}.t`) };
}
const TOOL_PAGE = 12, TOOL_PREVIEW = 512;
function activityPage(index: TranscriptIndex, token: string) {
  const match = /^([a-f0-9]{8})\.(t|a|o)(?:\.(\d{1,15}))?\.([\w-]{22})$/.exec(token);
  if (!match || (match[2] === 't') !== (match[3] === undefined) || !authentic(index, token, match[4]!)) return;
  let id = match[1]!;
  if (match[2] !== 't') {
    const record = index.toolResult(id);
    const raw = match[2] === 'a' ? record?.input : record?.output;
    const offset = Number(match[3]);
    if (!raw || offset >= raw.length) return;
    const { text, end } = chunk(raw, offset, 8192);
    return { text, more: end < raw.length ? sign(index, `${id}.${match[2]}.${end}`) : null };
  }
  const records = [];
  for (let i = 0; id && i < TOOL_PAGE; i++) {
    const record = index.toolResult(id);
    if (!record) return;
    const preview = (raw: string, kind: 'a' | 'o') => {
      const { text, end } = chunk(raw, 0, TOOL_PREVIEW);
      return { text, more: end < raw.length ? sign(index, `${id}.${kind}.${end}`) : null };
    };
    const callId = index.toolLink(id)?.callId;
    records.push({ id, ...(callId && callId.length <= 256 ? { callId } : {}), name: chunk(record.name, 0, 128).text, ts: record.timestamp,
      input: preview(record.input, 'a'), output: preview(record.output, 'o'), imagesOmitted: record.imagesOmitted });
    id = record.before ?? '';
  }
  return { records: records.reverse(), more: id ? sign(index, `${id}.t`) : null };
}

function row(index: TranscriptIndex, id: string) {
  const m = index.textEntry(id);
  if (!m) return undefined;
  const raw = m.text;
  const { text, end } = chunk(raw, 0, m.role === 'assistant' ? previewLimit(raw) : PREVIEW_LIMIT);
  const images = Array.from({length:m.imageCount}, (_, i) => sign(index, `${id}.i.${i}.0`));
  const activity = activityInfo(index, m.activity);
  return { id, role: m.role, text, ts: m.timestamp, ...(m.delivery ? {delivery: true} : {}),
    ...(images.length ? {images} : {}), ...(activity ? {activity} : {}),
    ...(end < raw.length ? { more: sign(index, id, end) } : {}) };
}
export function historyPage(index: TranscriptIndex, token: string, detail: boolean) {
  const image = detail && /^([a-f0-9]{8})\.i\.([0-7])\.(\d{1,7})\.([\w-]{22})$/.exec(token);
  if (image) {
    if (!authentic(index, token, image[4]!)) return;
    const value = index.image(image[1]!, Number(image[2]));
    const offset = Number(image[3]);
    if (!value || offset >= value.data.length) return;
    const end = Math.min(value.data.length, offset + 128 * 1024);
    return { image: {mimeType:value.mimeType, data:value.data.slice(offset,end)},
      more: end < value.data.length ? sign(index, `${image[1]}.i.${image[2]}.${end}`) : null };
  }
  if (detail && /^[a-f0-9]{8}\.[tao]\./.test(token)) return activityPage(index, token);
  const cursor = verify(index, token, detail);
  if (!cursor) return undefined;
  if (detail) {
    const m = index.textEntry(cursor.id);
    if (!m) return undefined;
    const raw = m.text;
    if (cursor.offset >= raw.length) return undefined;
    const {text, end} = chunk(raw, cursor.offset, 8192);
    return { text, more: end < raw.length ? sign(index, cursor.id, end) : null };
  }
  const messages = [];
  let id: string | undefined = cursor.id;
  for (let i = 0; id && i < 16; i++, id = index.before(id)) {
    const message = row(index, id);
    if (message) messages.push(message);
  }
  return { messages: messages.reverse(), before: id ? sign(index, id) : null };
}

export type HistoryView = 'desktop' | 'mobile';
const FIRST_PAGE_MESSAGES = 24, MOBILE_FIRST_PAGE_MESSAGES = 8;
export function conversationHistoryWindow(index: TranscriptIndex | undefined, view: HistoryView) {
  const context = [];
  let older = index?.latest;
  const limit = view === 'mobile' ? MOBILE_FIRST_PAGE_MESSAGES : FIRST_PAGE_MESSAGES;
  if (index) for (let i = 0; older && i < limit; i++, older = index.before(older)) {
    const message = row(index, older);
    if (message) context.push(message);
  }
  return { boundary: index?.scope, canonical: !!index,
    before: index && older ? sign(index, older) : null, context: context.reverse(),
    activity: index && activityInfo(index, index.trailingActivity) };
}

// Keep the independent replay window: it can still contain interrupted
// prose and results that have no journal entry (and no pagination cursor).
const MAX_FRAMES = 320;
const MAX_BYTES = 256 * 1024;
const MAX_FRAME = 48 * 1024;
// Small checkpoint markers should not compete with large tool payloads for the
// same replay budget. Only recover within the cut's current prose/turn gap.
const CHECKPOINT_LOOKBACK = 2048;
const MAX_RECOVERED_CHECKPOINTS = 8;
const MAX_RECOVERED_FRAME = 2048;
const compactionBoundaries = new Set(['agent:query', 'agent:processing-start', 'agent:processing-started', 'agent:processing-done',
  'agent:cancelled', 'agent:error', 'hub:branch-switched']);
function data(frame: string) {
  const start = frame.startsWith('data: ') ? 6 : frame.indexOf('\ndata: ') + 7;
  try { return JSON.parse(frame.slice(start).trimEnd()); } catch { return undefined; }
}
function compactionBoundary({frame, name}: {frame: string; name: string}) {
  if (compactionBoundaries.has(name)) return true;
  if (name !== 'agent:response-segment' && name !== 'agent:response-done') return false;
  const payload = data(frame)?.payload;
  const text = name === 'agent:response-segment' ? payload?.text : payload?.response;
  return typeof text === 'string' && text.trim().length > 0;
}
function compactionGap(frame: string, replyId?: string) {
  // Keep the original boundary and cursor without replaying saved prose.
  // A verified assistant ID lets the desktop attach preceding diagnostics to
  // that exact row, even when identical replies occur in different turns.
  const meta = data(frame)?.meta;
  const payload = replyId ? { replyId } : { query: meta?.name === 'agent:query' };
  return `${frame.slice(0, frame.indexOf('\ndata: '))}\ndata: ${JSON.stringify({meta: {...meta, name: 'hub:compaction-gap'}, payload})}\n\n`;
}
const ownsTerminal = new Set(['agent:processing-done', 'agent:cancelled', 'agent:error']);
type ReplayItem = { frame: string; name: string };
const recordKey = (userId: string, callId: string) => JSON.stringify([userId, callId]);
const structuredTools = new Set(['spawn_agent', 'plan', 'explore', 'review', 'research', 'implement', 'subagent_resume', 'subagent_custom', 'agentswarm', 'todolist']);
function rebuiltFrame(meta: { source?: unknown; id?: unknown } | undefined): boolean {
  if (typeof meta?.source !== 'string' || typeof meta.id !== 'string') return false;
  const prefix = `hub:${meta.source}:branch:`;
  return meta.id.startsWith(prefix) && /^\d+$/.test(meta.id.slice(prefix.length));
}

function recentActivityAnchors(index: TranscriptIndex) {
  // Proof that a result already has an on-demand card must not change with
  // the number of messages displayed initially (the rest are pageable).
  const anchors=[index.trailingActivity];
  for (let id=index.latest,i=0; id && i<FIRST_PAGE_MESSAGES; i++,id=index.before(id)) anchors.push(index.activityBefore(id));
  return anchors;
}

function recentToolRecords(index: TranscriptIndex, anchors: (TranscriptActivity | undefined)[]) {
  const result = new Map<string, string | null>();
  let remaining = MAX_FRAMES;
  const seen = new Set<string>();
  for (const anchor of anchors) {
    for (let id = anchor?.id; id && remaining-- > 0 && !seen.has(id);) {
      seen.add(id);
      const link = index.toolLink(id);
      if (!link) break;
      if (link.userId && link.callId) {
        const key = recordKey(link.userId, link.callId);
        result.set(key, result.has(key) ? null : id);
      }
      id = link.before;
    }
    if (remaining <= 0) break;
  }
  return result;
}

/** Only authenticated-by-branch overlaps in a closed, identified turn.
 * A synthetic tool pair adds no new information to its journal row. For live
 * replay, keep the stricter successful text-log rule and any richer payload. */
function coverToolLogs(index: TranscriptIndex, tools: ReplayItem[], userId: string,
  durableCalls: Map<string, string | null> | undefined, rebuiltCalls: Map<string, string | null> | undefined,
  covered: Set<ReplayItem>) {
  if (!durableCalls?.size && !rebuiltCalls?.size) return;
  const calls = new Map<string, ReplayItem[]>();
  for (const item of tools) {
    const id = data(item.frame)?.payload?.toolCallId;
    if (typeof id !== 'string') continue;
    let list = calls.get(id);
    if (!list) calls.set(id, list = []);
    list.push(item);
  }
  for (const [call, items] of calls) {
    if (items[0]?.name !== 'agent:tool-started' || items.at(-1)?.name !== 'agent:tool-completed' ||
        items.slice(1, -1).some(item => item.name !== 'agent:tool-output' && item.name !== 'agent:tool-output-chunk')) continue;
    const first = data(items[0].frame), last = data(items.at(-1)!.frame);
    const start = first?.payload, end = last?.payload;
    if (typeof end?.rawOutput !== 'string' || end.isError || end.cancelled || end.subagentOutcome) continue;
    const key = recordKey(userId, call);
    if (items.length === 2 && rebuiltFrame(first?.meta) && rebuiltFrame(last?.meta) && first.meta.source === last.meta.source) {
      const id = rebuiltCalls?.get(key);
      // A rebuilt failure is inferred from this same prefix, which remains
      // readable in the original tool result. Keep richer structured tools.
      const exitCode = /^Error: /.test(end.rawOutput.trimStart()) ? 1 : 0;
      if (id && start?.kind === 'execute' && end.kind === 'execute' && !structuredTools.has(start.name) &&
          end.exitCode === exitCode && index.matchesRebuiltTool(id, start.name, start.rawInput, end.rawOutput)) {
        for (const item of items) covered.add(item);
      }
      continue;
    }
    const id = durableCalls?.get(key);
    if (!id || !isTextLogTool(start?.name) || end.exitCode !== 0) continue;
    const record = index.toolResult(id);
    if (record && record.name === start.name && !record.imagesOmitted && record.output === end.rawOutput) {
      for (const item of items) covered.add(item);
    }
  }
}

/** Join legacy SSE to journal rows only inside a turn with a verified user
 * ID, by checking the entire ordered reply, never by searching for matching
 * snippets elsewhere. Preserve unmatched/unfinished tails. */
function projectTranscript(items: ReplayItem[], index: TranscriptIndex,
  ownerBeforeCut: (tags: ReplayItem[], prefix?: ReplayItem[]) => ReplayItem | undefined,
  durableCalls: Map<string, string | null>) {
  // Resolve late tags only inside their own turn. Conflicting owners are not evidence.
  const tags: ReplayItem[] = [];
  const owner = (query: ReplayItem) => {
    const p = data(query.frame)?.payload;
    if (!p || p.command) return;
    let id: string | undefined = typeof p.entryId === 'string' ? p.entryId : receipts.get(p.queryId) ?? undefined;
    if (typeof p.queryId === 'string' && p.queryId) for (const tag of tags) {
      const t = data(tag.frame)?.payload;
      if (t?.queryId !== p.queryId || typeof t.entryId !== 'string') continue;
      if (id !== undefined && id !== t.entryId) return;
      id = t.entryId;
    }
    return id;
  };
  type ReplyRow = { id: string; text: string; delivery?: true };
  const expected = new Map<string, { text: string; rows: ReplyRow[] }>();
  const indexed = [];
  for (let id = index.latest, i = 0; id && i < MAX_FRAMES + FIRST_PAGE_MESSAGES; i++, id = index.before(id)) indexed.push(id);
  const replies = new Map<ReplayItem, string>();
  let reply: ReplyRow[] = [];
  for (const id of indexed) {
    const row = index.textEntry(id);
    if (!row) continue;
    if (row.role === 'assistant') { reply.push(row); continue; }
    const rows = reply.reverse();
    expected.set(id, { text: rows.map(r => r.text).join(''), rows });
    reply = [];
  }
  // A branch rebuild can replay tools from turns older than the first UI
  // page. Index that bounded lookback separately from the live-log deduper.
  const rebuiltCalls = items.some(item => item.name === 'agent:tool-started' && rebuiltFrame(data(item.frame)?.meta))
    ? recentToolRecords(index, [index.trailingActivity, ...indexed.map(id => index.activityBefore(id))]) : undefined;
  // Query receipts are often appended after processing-done. Bind only
  // exact stream identities to rows still owned by this branch and turn.
  const bound = new Map<string, {id:string; through:number; turn:string; epoch:string}>();
  const receipts = new Map<string,string | null>();
  for (const item of items) if (item.name === 'agent:query-tagged') {
    const tag = data(item.frame)?.payload;
    if (!tag?.queryId || !expected.has(tag.entryId)) continue;
    if (!Array.isArray(tag.bindings)) continue;
    receipts.set(tag.queryId, tag.entryId);
    const ids = new Set(expected.get(tag.entryId)!.rows.map(row=>row.id));
    for (const b of tag.bindings) if (b?.messageId && ids.has(b.entryId) && Number.isSafeInteger(b.through)) {
      bound.set(b.messageId, {id:b.entryId, through:b.through, turn:tag.queryId, epoch:b.epoch});
    }
  }
  const covered = new Set<ReplayItem>();
  let query: ReplayItem | undefined, segments: ReplayItem[] = [], final: ReplayItem[] = [], tools: ReplayItem[] = [];
  let firstTurn = true;
  let plan: ReplayItem | undefined;
  const finish = (closed = false) => {
    const prefix: ReplayItem[] = [];
    const opening = query ?? (firstTurn && (segments.length || final.length || plan) ? ownerBeforeCut(tags, prefix) : undefined);
    const userId = opening && owner(opening);
    if (plan && userId && index.textEntry(userId)?.role === 'user') {
      const parsed = data(plan.frame);
      if (parsed?.meta) {
        parsed.meta.planOwner = userId;
        plan.frame = plan.frame.slice(0, plan.frame.indexOf('data: ')) + 'data: ' + JSON.stringify(parsed) + '\n\n';
      }
    }
    plan = undefined;
    if (query && userId && index.textEntry(userId)?.role === 'user') covered.add(query);
    if (closed && tools.length) {
      const rebuiltOpening = !opening && firstTurn && rebuiltCalls?.size ? ownerBeforeCut(tags) : undefined;
      const toolOwner = userId ?? (rebuiltOpening && owner(rebuiltOpening));
      if (toolOwner && expected.has(toolOwner)) coverToolLogs(index, tools, toolOwner,
        userId && !prefix.length ? durableCalls : undefined, rebuiltCalls, covered);
    }
    firstTurn = false;
    // A mid-turn durable capture can cover a prefix, not the live tail.
    // Require alignment from the verified user boundary and cover only
    // whole segments; a similar answer in another turn never qualifies.
    const stored = userId && expected.get(userId);
    if (stored && stored.text.length) {
      // Omitted segments are evidence only; they never enter the output window.
      if (prefix.length) segments = prefix.reverse().concat(segments);
      // The kernel may flush one extra LF at the very end, including on
      // ordinary replies. Preserve every other byte and every row boundary.
      const closingText = (text: string, offset: number) =>
        offset + text.length === stored.text.length + 1 && text.endsWith('\n') ? text.slice(0,-1) : text;
      const matchesFinal = (part: ReplayItem) => {
        const response = data(part.frame)?.payload?.response;
        return typeof response === 'string' && closingText(response, 0) === stored.text;
      };
      // A non-streaming replay can have only the completion. Never use it
      // to override a conflicting segment, or to guess between saved rows.
      const onlyFinal = !segments.length && final.length === 1 && stored.rows.length === 1 && final[0];
      if (onlyFinal && matchesFinal(onlyFinal)) {
        replies.set(onlyFinal, stored.rows[0]!.id);
        covered.add(onlyFinal);
      }
      let offset = 0, row = 0, rowStart = 0;
      for (const [i, segment] of segments.entries()) {
        let text = data(segment.frame)?.payload?.text;
        if (typeof text !== 'string') break;
        if (i === segments.length - 1) text = closingText(text, offset);
        if (!stored.text.startsWith(text, offset)) break;
        // SSE may split one answer across reconnects. Anchor at the start of
        // each saved row; only publish these IDs if the whole prefix matches.
        if (offset === rowStart && text.length && stored.rows[row] && !replies.has(segment)) {
          replies.set(segment, stored.rows[row].id);
        }
        offset += text.length;
        while (stored.rows[row] && rowStart + stored.rows[row].text.length <= offset) {
          rowStart += stored.rows[row++].text.length;
        }
        if (offset === stored.text.length) {
          for (const part of segments.slice(0, i + 1)) covered.add(part);
          const flush = segments[i + 1];
          if (flush && i + 2 === segments.length && data(flush.frame)?.payload?.text === '\n') covered.add(flush);
          for (const part of final) if (matchesFinal(part)) covered.add(part);
          break;
        }
      }
    }
    query = undefined; tags.length = 0; segments = []; final = []; tools = [];
  };
  for (const item of items) {
    if (item.name === 'agent:query') {
      if (data(item.frame)?.payload?.command) continue;
      finish();
      query = item;
    } else if (item.name === 'agent:todo') {
      // Every update carries the entire list. Replay only the last snapshot per turn.
      if (plan) covered.add(plan);
      plan = item;
    } else if (item.name === 'agent:query-tagged') {
      tags.push(item);
    } else if (item.name === 'agent:response-segment' || item.name === 'agent:response-done') {
      // Completion may precede the hub's last segment. Both belong to the
      // same verified turn and share the same prefix check.
      const parsed = data(item.frame), p = parsed?.payload, stamp = parsed?.meta?.timeline;
      const binding = stamp && bound.get(stamp.messageId);
      if (item.name === 'agent:response-done') {
        if (binding && binding.turn === stamp.turnId && binding.epoch === stamp.epoch && stamp.seq === binding.through + 1) {
          const ownerId = receipts.get(binding.turn);
          const saved = ownerId && expected.get(ownerId);
          if (saved && [saved.text, index.textEntry(binding.id)?.text].some(text =>
            text && (p?.response === text || p?.response === text + '\n'))) {
            covered.add(item);
            continue;
          }
        }
        final.push(item);
        continue;
      }
      if (binding && binding.turn === stamp.turnId && binding.epoch === stamp.epoch &&
          Number.isSafeInteger(stamp.seq) && stamp.seq > 0 && stamp.seq <= binding.through) {
        covered.add(item);
        replies.set(item, binding.id);
      }
      const row = typeof p?.entryId === 'string' && index.textEntry(p.entryId);
      if (row && row.role === 'assistant') {
        covered.add(item);
        if (indexed.includes(row.id)) replies.set(item, row.id);
      }
      segments.push(item);
    } else if (ownsTerminal.has(item.name) || item.name === 'hub:branch-switched') {
      // A stop closes the turn before its cleanup processing-done arrives.
      // coverToolLogs still requires an individually successful, exact match;
      // pending, cancelled, failed and richer diagnostics stay in the replay.
      finish(item.name === 'agent:processing-done' || item.name === 'agent:cancelled');
    } else if (item.name === 'agent:tool-started' || item.name === 'agent:tool-completed' ||
        item.name === 'agent:tool-output' || item.name === 'agent:tool-output-chunk') {
      tools.push(item);
    }
  }
  finish();
  return items.flatMap(item => {
    if (!covered.has(item)) return [item];
    // Preserve a hidden boundary for the grouping reducer, not a false turn
    // or reply. Original text and controls come from the durable row.
    return compactionBoundary(item) ? [{frame: compactionGap(item.frame, replies.get(item)), name:'hub:compaction-gap'}] : [];
  });
}
type PositionedItem = ReplayItem & { index: number };
const proseBarrier = (name: string) => compactionBoundaries.has(name) || name === 'agent:response-done';

// Only trade older tool diagnostics for whole live segments. Keep the newest
// suffix if the turn itself is too large; never infer identity from text.
function recoverMobileProse(frames: readonly string[], nameOf: (frame: string) => string,
  scan: number, selected: ReplayItem[], bytes: number, recovered: PositionedItem[]) {
  const included = new Set<number>();
  if (selected.some(item => proseBarrier(item.name))) return included;
  const seen = new Set<string>();
  const tools: ReplayItem[] = [];
  for (const item of selected) {
    if (item.name.startsWith('agent:tool-')) tools.push(item);
    if (item.name === 'agent:response-segment') {
      const id = data(item.frame)?.meta?.id;
      if (typeof id === 'string' && id) seen.add(id);
    }
  }
  const slots = Math.min(32, MAX_FRAMES - selected.length + tools.length);
  const allowance = Math.min(64 * 1024, MAX_BYTES - bytes + tools.reduce((n, t) => n + Buffer.byteLength(t.frame), 0));
  let count = 0, added = 0;
  for (let i = scan; i >= 0 && scan - i < CHECKPOINT_LOOKBACK; i--) {
    const frame = frames[i]!, name = nameOf(frame);
    if (proseBarrier(name)) break;
    if (name !== 'agent:response-segment') continue;
    if (frame.length > MAX_FRAME) break;
    const size = Buffer.byteLength(frame);
    if (size > MAX_FRAME) break;
    const parsed = data(frame), id = parsed?.meta?.id;
    if (typeof parsed?.payload?.text !== 'string') break;
    if (typeof id === 'string' && id) {
      if (seen.has(id)) { included.add(i); continue; }
      seen.add(id);
    }
    if (added + size > allowance || count >= slots) break;
    count++;
    added += size;
    included.add(i);
    recovered.push({frame, name, index:i});
  }
  const dropped = new Set<ReplayItem>();
  while (selected.length + count - dropped.size > MAX_FRAMES || bytes + added > MAX_BYTES) {
    const tool = tools.pop()!;
    bytes -= Buffer.byteLength(tool.frame);
    dropped.add(tool);
  }
  if (dropped.size) selected.splice(0, selected.length, ...selected.filter(item => !dropped.has(item)));
  return included;
}

export function desktopHistory(frames: readonly string[], nameOf: (frame: string) => string, index?: TranscriptIndex,
  active = false, view: HistoryView = 'desktop') {
  const selected: Array<{ frame: string; name: string }> = [];
  let bytes = 0, intact = true, scan = frames.length - 1;
  for (; scan >= 0 && frames.length - scan <= MAX_FRAMES; scan--) {
    const frame = frames[scan]!;
    const name = nameOf(frame);
    if (frame.length > MAX_FRAME || Buffer.byteLength(frame) > MAX_FRAME) { intact = false; break; }
    const size = Buffer.byteLength(frame);
    if (bytes + size > MAX_BYTES) break;
    bytes += size;
    selected.push({frame, name});
    // Only diagnostics use this byte/frame budget. Conversation rows come
    // from the branch transcript even when none of its SSE frames fit.
  }
  // Walk only the omitted tool-only gap at the physical cut. A newer
  // retained query doesn't change whether this older gap has boundaries.
  const recovered: PositionedItem[] = [];
  const first = selected.at(-1);
  if (scan >= 0 && (!first || !compactionBoundary(first))) {
    const marker = 'hub:compaction-marker';
    const seen = new Set(selected.filter(item => item.name === marker).map(item => data(item.frame)?.payload?.checkpointId).filter(Boolean));
    const byId = new Map<string, typeof recovered[number]>();
    for (let i = scan; i >= 0 && scan - i < CHECKPOINT_LOOKBACK; i--) {
      const frame = frames[i]!;
      const name = nameOf(frame);
      if (compactionBoundary({frame, name})) break;
      if (name !== marker || frame.length > MAX_RECOVERED_FRAME || Buffer.byteLength(frame) > MAX_RECOVERED_FRAME) continue;
      const id = data(frame)?.payload?.checkpointId;
      const existing = id && byId.get(id);
      if (existing) { existing.frame = frame; existing.index = i; continue; }
      if (recovered.length >= MAX_RECOVERED_CHECKPOINTS || (id && seen.has(id))) continue;
      const item = {frame, name, index:i};
      if (id) byId.set(id, item);
      recovered.push(item);
    }
  }
  const restored = active && view === 'mobile' && scan >= 0
    ? recoverMobileProse(frames, nameOf, scan, selected, bytes, recovered) : undefined;
  selected.push(...recovered.sort((a,b) => b.index - a.index));
  const page = conversationHistoryWindow(index, view);
  // Inspect the original frames for a terminal even when their prose has
  // already been materialized by the independent transcript snapshot.
  const latestActivity = selected.find(({name}) => ownsTerminal.has(name) || name === 'agent:tool-started' || name === 'agent:response-segment');
  const timeline = selected.reverse();
  const ownerBeforeCut = (tags: ReplayItem[], prefix?: ReplayItem[]) => {
    // Only prose needs the entire ordered prefix. Bound proof separately
    // from the wire window and never count mobile-restored segments twice.
    let remaining = MAX_BYTES;
    for (let i = scan; i >= 0 && scan - i < CHECKPOINT_LOOKBACK; i--) {
      const frame = frames[i]!;
      const name = nameOf(frame);
      if (ownsTerminal.has(name) || name === 'hub:branch-switched') return;
      const segment = prefix && name === 'agent:response-segment' && !restored?.has(i);
      if (!segment && name !== 'agent:query' && name !== 'agent:query-tagged') continue;
      if (frame.length > MAX_FRAME) return;
      const size = Buffer.byteLength(frame);
      if (size > MAX_FRAME || size > remaining) return;
      remaining -= size;
      if (name === 'agent:query') {
        if (data(frame)?.payload?.command) continue;
        return {frame, name};
      }
      if (name === 'agent:query-tagged') tags.push({frame, name});
      else prefix?.push({frame, name});
    }
  };
  const durableCalls = index && !active && timeline.some(item => item.name === 'agent:tool-started')
    ? recentToolRecords(index, recentActivityAnchors(index)) : new Map();
  return {
    frames: (index?.latest ? projectTranscript(timeline, index, ownerBeforeCut, durableCalls) : timeline).map(item => item.frame),
    seal: !active && !!latestActivity && !ownsTerminal.has(latestActivity.name),
    metadata: { ...page, limited: !intact || scan >= 0 },
  };
}
