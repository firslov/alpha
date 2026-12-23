import type { MessageEntry } from './session-store.js';
import { isEarlierUnresolved, SUMMARY_LIMITS, type MemoryItem, type WorkingMemory } from './context-memory.js';
import { clipHeadTail } from '../unicode.js';

const marker = 'Workflow history (recheck; not authorization): ';
const names = new Set(['project_work_review', 'project_work_dispatch', 'project_work_status', 'conversation_deliver', 'conversation_wait']);
const id = (s: unknown) => typeof s === 'string' && /^[\w-]{1,160}$/.test(s);

// Only use paired, successful receipts. A requested decision, a submitted
// delivery and a completed task are deliberately different events.
function receipt(name: string, args: string, result: string) {
  if (args.length > 32000 || result.length > 220000) return;
  try {
    const a = JSON.parse(args), r = JSON.parse(result);
    if (!a || !r || r.error || r.receiptPersisted === false) return;
    if (name === 'conversation_deliver') {
      if (!id(a.id) || r.id !== a.id || r.submitted !== true || typeof a.summary !== 'string' ||
          !Array.isArray(a.artifacts) || !Array.isArray(a.unresolved)) return;
      return { submitted: a.id, unresolved: a.unresolved, artifacts: a.artifacts, report: a.summary };
    }
    if (name === 'conversation_wait') {
      if (r.hasMore || r.deadlineReached || r.attention?.length || r.reason !== 'changed' ||
          !Array.isArray(a.targets) || a.targets.length !== 1 || !Array.isArray(r.results) || r.results.length !== 1) return;
      const t = r.results[0], s = r.statuses?.[0];
      if (!id(t.id) || t.state !== 'completed' || t.receiptPersisted === false || !t.delivery ||
          s?.id !== t.id || s.state !== t.state || s.revision !== t.revision || s.receiptPersisted === false ||
          r.statuses.length !== 1 || a.targets[0].id !== t.id || typeof t.delivery.summary !== 'string' ||
          !Array.isArray(t.delivery.unresolved) || !Array.isArray(t.delivery.artifacts)) return;
      return { completed: t.id, revision: t.revision, unresolved: t.delivery.unresolved, artifacts: t.delivery.artifacts, report: t.delivery.summary };
    }
    if (!id(a.work)) return;
    if (name === 'project_work_status' && r.work === a.work && Array.isArray(r.evidence) && Array.isArray(r.ready)) {
      if (r.closure || r.evidence.some((e: {materialState:string;receiptPersisted?:boolean}) => e.receiptPersisted === false || e.materialState !== 'provided')) return;
      return { work: r.work, round: r.round, ready: r.ready, evidence: r.evidence };
    }
    if (!id(a.step)) return;
    if (name === 'project_work_review' && id(r.attempt) && r.step === a.step && r.attempt === a.attempt && r.taskId === a.taskId &&
        ['accepted','revise','blocked'].includes(r.decision) && r.decision === a.decision && Array.isArray(r.ready)) {
      return { ...r, work: a.work, reason: a.reason, checks: a.checks, unresolved: a.unresolved, roundResult: a.roundResult,
        result: a.result, artifactIndexes: a.artifactIndexes, taskRevision: a.taskRevision };
    }
    // Dispatching a previously prepared attempt returns only its task ID.
    if (name === 'project_work_dispatch' && id(r.taskId) && (!r.state || r.state === 'dispatched') &&
        id(r.attempt ?? a.attempt) && (a.attempt === undefined || r.attempt === undefined || a.attempt === r.attempt)) {
      return { work: a.work, step: a.step, round: a.round, attempt: r.attempt ?? a.attempt, taskId: r.taskId };
    }
  } catch { /* Unrecognized data stays in the ordinary summary input. */ }
}

/** Project only complete, unambiguous single-call pairs in the newly evicted
 * range. Retain user text separately and leave mixed reasoning to the model. */
export function indexReceipts(entries: MessageEntry[]) {
  const pairs = new Map<MessageEntry, { note: MemoryItem; pending?: string; echo?: MessageEntry }>();
  for (let i=0; i<entries.length; i++) {
    const e = entries[i]!, m = e.message, next = entries[i+1];
    const call = m.role === 'assistant' && m.tool_calls?.length === 1 ? m.tool_calls[0] : undefined;
    const fn = call?.function;
    if (fn && names.has(fn.name) && call?.id && next?.message.role === 'tool' && next.message.tool_call_id === call.id &&
        entries[i+2]?.message.role !== 'tool' && typeof next.message.content === 'string' && !m.content) {
      const data = receipt(fn.name, fn.arguments ?? '', next.message.content);
      if (data) {
        // Only abbreviate prose. Never slice through identifiers, evidence or
        // unresolved items. Oversized structured data stays in the residual.
        const after = entries[i+2];
        const echo = fn.name === 'conversation_deliver' && after?.message.role === 'assistant' &&
          !after.message.tool_calls?.length && after.message.content === data.report ? after : undefined;
        const structured = typeof data.report === 'string' && /^\s*[\[{]/.test(data.report);
        if (typeof data.report === 'string' && !structured) data.report = clipHeadTail(data.report, 300, 100);
        const text = marker + JSON.stringify(data);
        if (text.length > SUMMARY_LIMITS.maxItemText) continue;
        const pending = structured || data.decision === 'blocked' || data.decision === 'revise' || data.evidence?.length
          ? text : data.unresolved?.length ? JSON.stringify(data.unresolved) : undefined;
        pairs.set(e, { note: {text,sourceIds:[e.id,next.id]}, pending, echo });
        i++;
      }
    }
  }
  // Parse each receipt once even when planning many possible cut points.
  return (delta: MessageEntry[]) => {
    const notes: MemoryItem[] = [];
    let omitted = 0;
    if (!pairs.size) return { residual: delta, notes, omitted };
    const residual: MessageEntry[] = [];
    // Keep the latest three full receipts. Earlier unresolved issues get
    // their own source-backed entries, coalescing repeated identical text.
    const issues: MemoryItem[] = [];
    for (let i = delta.length - 1; i >= 0; i--) {
      const e = delta[i]!, call = delta[i-1], pair = call && pairs.get(call);
      if (!pair || pair.note.sourceIds[1] !== e.id) { residual.push(e); continue; }
      // A host final is an exact echo of the saved delivery. Fold it only if
      // it is also inside this cut; never swallow a correction or another call.
      const echo = pair.echo && pair.echo === residual.at(-1) ? pair.echo : undefined;
      const note = echo ? {text:pair.note.text,sourceIds:[...pair.note.sourceIds,echo.id]} : pair.note;
      if (notes.length < 3) notes.unshift(note);
      else if (pair.pending) {
        const text = 'Recheck earlier receipt: ' + pair.pending;
        const ids = note.sourceIds;
        const prior = issues.find(x => x.text === text && x.sourceIds.length + ids.length <= SUMMARY_LIMITS.maxSources);
        if (prior) prior.sourceIds.push(...ids);
        else if (issues.length < 8 && text.length <= SUMMARY_LIMITS.maxItemText) issues.push({text,sourceIds:[...ids]});
        else { residual.push(e,call); i--; continue; }
      } else omitted += note.sourceIds.length;
      if (echo) residual.pop();
      i--;
    }
    return { residual: residual.reverse(), notes: [...issues.reverse(), ...notes], omitted };
  };
}

const isReceipt = (item: MemoryItem) => item.text.startsWith(marker) || item.text.startsWith('Recheck earlier receipt: ');
const isVisual = (item: MemoryItem) => /^tool \(\d+ images\): conversation_history /.test(item.text);

/** Never displace goal, blockers or user requirements to fit a receipt. */
export function withReceipts(memory: WorkingMemory, notes: MemoryItem[], prior?: WorkingMemory): WorkingMemory {
  // fallbackMemory already rotated visual and progress notes. Carrying the
  // previous images again would pin stale references ahead of current evidence.
  const carry = (prior?.history ?? []).filter(isReceipt);
  if (!notes.length && !carry.length) return memory;
  const state = Object.values(memory.state).flat(), history: MemoryItem[] = [];
  const fresh = memory.history.filter(item => isVisual(item) || item.text.startsWith('assistant (unverified):'));
  let room = SUMMARY_LIMITS.maxTotalText - state.reduce((sum,item)=>sum+item.text.length,0);
  // A correction moved these out of active state. Reserve their historical
  // slots before adding receipts, even when the previous batch filled the cap.
  const pending = memory.history.filter(isEarlierUnresolved);
  for (const item of pending.concat([...notes].reverse(), fresh, carry, memory.history)) {
    if (history.some(existing => existing.text === item.text && existing.sourceIds.join() === item.sourceIds.join())) continue;
    if (history.length >= Math.min(SUMMARY_LIMITS.maxItemsPerArray, SUMMARY_LIMITS.maxItems-state.length)) break;
    if (item.text.length > room) continue;
    history.push(item); room -= item.text.length;
  }
  return { state: memory.state, history };
}

/** A semantic model never saw the locally folded receipts or inline images.
 * Do not let a full response silently discard those references. */
export function restoreEvidence(semantic: WorkingMemory, planned: WorkingMemory) {
  const evidence = planned.history.filter(item => isReceipt(item) || isVisual(item));
  const merged = withReceipts(semantic, evidence.slice().reverse());
  return evidence.every(item => merged.history.includes(item)) ? merged : undefined;
}
