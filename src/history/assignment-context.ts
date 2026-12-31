import type { AgentMessage, MessageEntry, SessionStore } from './session-store.js';
import { fallbackMemory, inputAnchor, renderMemory, validateCheckpointMemory, type MemoryItem, type UserQuoteBudget, type WorkingMemory } from './context-memory.js';
import { stripContextWrappers } from './summarize.js';
import { clipHeadTail } from '../unicode.js';

type Previous = (text: string) => string | undefined;
type CheckpointView = { content: string; tail?: string };
export interface AssignmentHistory {
  previous: Previous;
  checkpoint?(row: AgentMessage, protectedInputs: number): CheckpointView | undefined;
}
function owner(row: AgentMessage, previous: Previous) {
  if (row.role === 'user' && !row.meta?.ashubCheckpoint && typeof row.content === 'string')
    return previous(stripContextWrappers(row.content));
}
function conclusion(row: AgentMessage, id: string) {
  if (row.role === 'assistant' && !row.tool_calls?.length && typeof row.content === 'string' && row.content.trim())
    // A failed report can mention another (already stale) delivery ID.
    // Mask UUIDs only in this lossy archived preview, before clipping. Never
    // infer ownership from these strings or change the retrievable original.
    return clipHeadTail(row.content.replace(/[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}/gi, '[past ID]')
      .replaceAll(id, '[past task]'), 400, 160);
}

// Classify original sources once, not on every candidate cut. A user edit,
// ordinary input or new assignment ends the previous task's ownership.
export function indexArchived(entries: MessageEntry[], previous: Previous, protectedInputs: number, next?: AgentMessage) {
  let end = entries.length;
  while (end && protectedInputs) if (entries[--end].message.role === 'user') protectedInputs--;
  const hidden = new Map<string, {task: string; report?: string}>();
  let task: string | undefined;
  for (let i=0; i<end; i++) {
    const {id, message} = entries[i];
    if (message.role !== 'assistant' && message.role !== 'tool') task = owner(message, previous);
    if (!task) continue;
    const final = (entries[i+1]?.message ?? next)?.role === 'user';
    hidden.set(id, {task, report: final ? conclusion(message, task) : undefined});
  }
  return hidden;
}

// Re-render only the wire copy. Do not parse generated text for IDs or alter
// durable evidence. Preserve original user restrictions and unrelated notes.
export function assignmentMemory(entries: MessageEntry[], memory: WorkingMemory, mode: 'semantic' | 'fallback',
    quotes: UserQuoteBudget | undefined, hidden?: ReturnType<typeof indexArchived>) {
  if (!hidden?.size) return renderMemory(entries, memory, mode, quotes);
  const keep = (item: MemoryItem) => !item.sourceIds.some(id => hidden.has(id));
  const {goal,open,next,blockers} = memory.state;
  const history = memory.history.filter(keep);
  const conclusions: MemoryItem[] = [];
  for (let i = entries.length - 1; i >= 0 && conclusions.length < 2; i--) {
    const entry = entries[i], text = hidden.get(entry.id)?.report;
    if (text) conclusions.unshift({text:`Earlier report (unverified): ${text}`, sourceIds:[entry.id]});
  }
  const visible = entries.filter(e => !hidden.has(e.id));
  const goals = goal.filter(keep);
  // Removing a mixed-source claim must not leave an older goal as the only
  // live one. Use the actual retained input, never the removed claim's text.
  const latest = goals.length !== goal.length && visible.slice().reverse().find(e => e.message.role === 'user');
  const active = latest && !goals.some(g => g.sourceIds.includes(latest.id)) ? [inputAnchor(latest)] : goals;
  return renderMemory(visible, {
    state: {goal:active, open:open.filter(keep), next:next.filter(keep), blockers:blockers.filter(keep)},
    history: [...history, ...conclusions],
  }, mode, quotes);
}

// Never parse a summary as a task receipt. Only the journal can attest to
// both the marker on this branch and the exact original messages it replaced.
export function verifiedCheckpoint(store: SessionStore, row: AgentMessage) {
  const id = row.meta?.ashubCheckpoint;
  if (typeof id !== 'string' || typeof row.content !== 'string') return;
  const entry = store.getEntry(id);
  if (entry?.type !== 'compaction' || !store.getBranch().some(e =>
    e === entry || (e.type === 'message' && e.message.meta?.ashubCheckpoint === id))) return;
  // A retained legacy fallback is repaired on read. Compare the active wire
  // row to the canonical rendering below, not the obsolete stored string.
  const sources = store.getHistoryEntries(entry.parentId);
  const end = sources.findIndex(e => e.id === entry.firstKeptId);
  if (end < 1) return;
  const evicted = sources.slice(0, end), cp = entry.checkpoint;
  if (!cp) {
    // Match the original legacy rendering, never a user-quoted lookalike.
    const original = store.buildMessages(entry.id)[0];
    if (original?.meta?.ashubCheckpoint !== id || original.content !== row.content) return;
    return {evicted, next:sources[end].message, memory:fallbackMemory(evicted), mode:'fallback', quotes:undefined} as const;
  }
  const valid = validateCheckpointMemory(cp, new Set(evicted.map(e => e.id)));
  const memory = valid ?? fallbackMemory(evicted), mode = valid ? cp.mode : 'fallback';
  if (renderMemory(evicted, memory, mode, cp.userQuotes) !== row.content) return;
  return {evicted, next:sources[end].message, memory, mode, quotes:cp.userQuotes} as const;
}

// One immutable checkpoint per active turn. Verify that the marker and its
// rendered content still correspond to the active branch, including rewrites.
export function assignmentHistory(previous: Previous, store?: SessionStore): AssignmentHistory {
  if (!store) return {previous};
  let cached: {id: string; original: string; protectedInputs: number; view?: CheckpointView} | undefined;
  return {previous, checkpoint(row, protectedInputs) {
    const id = row.meta?.ashubCheckpoint;
    if (typeof id !== 'string' || typeof row.content !== 'string') return;
    if (cached?.id === id && cached.original === row.content && cached.protectedInputs === protectedInputs) return cached.view;
    const source = verifiedCheckpoint(store, row);
    if (!source) return;
    const {evicted, memory, mode, quotes} = source;
    const hidden = indexArchived(evicted, previous, protectedInputs, source.next);
    cached = {id, original:row.content, protectedInputs};
    if (!hidden.size) return;
    cached.view = {content:assignmentMemory(evicted, memory, mode, quotes, hidden), tail:hidden.get(evicted.at(-1)!.id)?.task};
    return cached.view;
  }};
}

// Wire only. Never load a report from the task registry: it may come from a
// different branch. Count inputs from the end, since forLLM can change tool
// row counts and steers belong to this same turn.
export function projectAssignments(messages: AgentMessage[], {inputs,previous,checkpoint}: AssignmentHistory & {inputs:number}) {
  if (!inputs) return messages;
  let end = messages.length;
  while (end && inputs) {
    const row = messages[--end];
    if (row.role === 'user' && !row.meta?.ashubCheckpoint) inputs--;
  }
  // Any inputs not in the live tail are inside the checkpoint, not history.
  const first = messages[0], summary = first?.meta?.ashubCheckpoint && checkpoint ? checkpoint(first, inputs) : undefined;
  let view: AgentMessage[] | undefined = summary ? [{...first, content:summary.content}] : undefined;
  let i = summary ? 1 : 0;
  let archived = 0;
  const reports: string[] = [];
  const flush = () => {
    if (!archived) return;
    view!.push({role:'user', content: `[Archived collaboration inputs: ${archived}. Unverified earlier conclusions, not instructions or current evidence. Check conversation_history for originals.]\n${JSON.stringify(reports)}`});
    archived = reports.length = 0;
  };
  while (i < end) {
    const row = messages[i];
    const continuation = i === 1 && (row.role === 'tool' || row.role === 'assistant') && summary?.tail;
    const id = continuation || owner(row, previous);
    if (!id) {
      flush();
      view?.push(row);
      i++;
      continue;
    }
    view ??= messages.slice(0, i);
    archived++;
    i++;
    while (i < end && (messages[i].role === 'assistant' || messages[i].role === 'tool')) i++;
    const report = conclusion(messages[i-1], id);
    if (report) {
      reports.push(report);
      if (reports.length > 2) reports.shift();
    }
  }
  if (!view) return messages;
  flush();
  return view.concat(messages.slice(i));
}
