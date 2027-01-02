import type { MessageEntry } from './session-store.js';
import { isEarlierUnresolved, SUMMARY_LIMITS, type MemoryItem, type WorkingMemory } from './context-memory.js';
import { clipHeadTail } from '../unicode.js';
import { parseDelivery, type TaskDelivery } from '../collaboration.js';

const marker = 'Workflow history (recheck; not authorization): ';
const names = new Set(['project_work_review', 'project_work_dispatch', 'project_work_status', 'conversation_deliver', 'conversation_wait']);
const id = (s: unknown) => typeof s === 'string' && /^[\w-]{1,160}$/.test(s);

// History only. Factor repeated directory names without resolving references.
const component = (s: string) => typeof s === 'string' && !!s.trim() && !['.', '..'].includes(s.trim()) && !/[\\/:\x00-\x1f]/.test(s);
function artifactRefs(artifacts: TaskDelivery['artifacts']) {
  const first = artifacts[0]?.path ?? '', i = first.lastIndexOf('/');
  if (artifacts.length < 2 || i <= 0) return {artifacts};
  const artifactDir = first.slice(0, i);
  if (!artifactDir.split('/').every(component) ||
      !artifacts.every(a => a.path.startsWith(artifactDir + '/') && component(a.path.slice(i + 1)))) return {artifacts};
  const compact = {artifactDir, artifacts: artifacts.map(a => ({label:a.label, path:a.path.slice(i + 1)}))};
  return JSON.stringify(compact).length < JSON.stringify({artifacts}).length ? compact : {artifacts};
}

// Only use paired, successful receipts. A requested decision, a submitted
// delivery and a completed task are deliberately different events.
function receipt(name: string, args: string, result: string) {
  if (args.length > 32000 || result.length > 220000) return;
  try {
    const a = JSON.parse(args), r = JSON.parse(result);
    if (!a || !r || r.error || r.receiptPersisted === false) return;
    if (name === 'conversation_deliver') {
      if (!id(a.id) || r.id !== a.id || r.submitted !== true || typeof a.summary !== 'string' || r.artifactDir !== a.artifactDir) return;
      // History predates kernel argument normalization. Decode array fields once.
      for (const key of ['artifacts','unresolved']) {
        if (typeof a[key] === 'string') a[key] = JSON.parse(a[key]);
        if (!Array.isArray(a[key])) return;
      }
      const delivery = parseDelivery(a);
      // Older clients sent filenames with a directory echoed by the receipt.
      if (a.artifactDir !== undefined) {
        const dir = a.artifactDir;
        if (typeof dir !== 'string' || dir.length > 1996 || !dir.split('/').every(component) || !delivery.artifacts.length) return;
        for (const item of delivery.artifacts) {
          if (!component(item.path) || [...`${dir}/${item.path}`].length > 1000) return;
          item.path = `${dir}/${item.path}`;
        }
      }
      return { submitted: a.id, unresolved: delivery.unresolved, ...artifactRefs(delivery.artifacts), report: delivery.summary };
    }
    if (name === 'conversation_wait') {
      if (r.hasMore || r.deadlineReached || r.attention?.length || r.reason !== 'changed' ||
          !Array.isArray(a.targets) || a.targets.length !== 1 || !Array.isArray(r.results) || r.results.length !== 1) return;
      const t = r.results[0], s = r.statuses?.[0];
      if (!id(t.id) || t.state !== 'completed' || t.receiptPersisted === false || !t.delivery ||
          s?.id !== t.id || s.state !== t.state || s.revision !== t.revision || s.receiptPersisted === false ||
          r.statuses.length !== 1 || a.targets[0].id !== t.id || typeof t.delivery.summary !== 'string' ||
          !Array.isArray(t.delivery.unresolved) || !Array.isArray(t.delivery.artifacts)) return;
      const delivery = parseDelivery(t.delivery);
      return { completed: t.id, revision: t.revision, unresolved: delivery.unresolved, ...artifactRefs(delivery.artifacts), report: delivery.summary };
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
  const oversized = new Map<MessageEntry, MemoryItem[]>();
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
        if (text.length > SUMMARY_LIMITS.maxItemText) {
          // Keep the whole pair for semantic summarization. Fallback otherwise
          // sees only the tool name and can miss every unresolved item.
          if ((fn.name === 'conversation_deliver' || fn.name === 'conversation_wait') && data.unresolved.length) {
            const task = data.submitted ?? data.completed;
            oversized.set(e, data.unresolved.map((issue: string, index: number) => ({
              text: `Recheck earlier receipt: ${task} unresolved ${index + 1}/${data.unresolved.length}: ${issue}`,
              sourceIds: [e.id, next.id],
            })));
          }
          continue;
        }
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
    if (!pairs.size && !oversized.size) return { residual: delta, notes, omitted };
    const residual: MessageEntry[] = [];
    // Keep the latest three full receipts. Earlier unresolved issues get
    // their own source-backed entries, coalescing repeated identical text.
    const issues: MemoryItem[] = [];
    let groupStart = 0;
    for (let i = delta.length - 1; i >= 0; i--) {
      const e = delta[i]!, call = delta[i-1], pair = call && pairs.get(call);
      // Assignment projection drops claims containing any archived source.
      // Never join identical issues across a possible ownership boundary.
      if (e.message.role !== 'assistant' && e.message.role !== 'tool') groupStart = issues.length;
      if (!pair || pair.note.sourceIds[1] !== e.id) {
        const extra = call && oversized.get(call);
        if (extra?.[0]?.sourceIds[1] === e.id) issues.push(...extra.slice(0, 8 - issues.length).reverse());
        residual.push(e);
        continue;
      }
      // A host final is an exact echo of the saved delivery. Fold it only if
      // it is also inside this cut; never swallow a correction or another call.
      const echo = pair.echo && pair.echo === residual.at(-1) ? pair.echo : undefined;
      const note = echo ? {text:pair.note.text,sourceIds:[...pair.note.sourceIds,echo.id]} : pair.note;
      if (notes.length < 3) notes.unshift(note);
      else if (pair.pending) {
        const text = 'Recheck earlier receipt: ' + pair.pending;
        const ids = note.sourceIds;
        const prior = issues.find((x, j) => j >= groupStart && x.text === text && x.sourceIds.length + ids.length <= SUMMARY_LIMITS.maxSources);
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
// Rank historical issues ahead of routine older receipts, never as active state.
function hasIssue(item: MemoryItem) {
  if (!item.text.startsWith(marker)) return true; // earlier recheck note
  try {
    const r = JSON.parse(item.text.slice(marker.length));
    return r.decision === 'blocked' || r.decision === 'revise' ||
      (!r.decision && Array.isArray(r.unresolved) && r.unresolved.length > 0);
  } catch { return false; }
}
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
  // A correction moves blockers to history. Keep them ahead of routine old
  // receipts, but don't let a full set erase the latest receipt or live evidence.
  const recent = [...notes].reverse();
  const latest = recent[0] ?? carry[0];
  const limit = Math.min(SUMMARY_LIMITS.maxItemsPerArray, SUMMARY_LIMITS.maxItems-state.length);
  const add = (item: MemoryItem) => {
    if (history.length >= limit || item.text.length > room) return;
    if (history.some(existing => existing.text === item.text && existing.sourceIds.join() === item.sourceIds.join())) return;
    history.push(item); room -= item.text.length;
  };
  if (latest) add(latest);
  fresh.forEach(add);
  // Select newest first, but keep chronological order across successive cuts.
  const start = history.length;
  memory.history.filter(isEarlierUnresolved).reverse().forEach(add);
  history.push(...history.splice(start).reverse());
  recent.concat(carry.slice(0, 1), carry.slice(1).filter(hasIssue), carry, memory.history).forEach(add);
  return { state: memory.state, history };
}

/** A semantic model never saw the locally folded receipts or inline images.
 * Do not let a full response silently discard those references. */
export function restoreEvidence(semantic: WorkingMemory, planned: WorkingMemory) {
  const evidence = planned.history.filter(item => isReceipt(item) || isVisual(item));
  const merged = withReceipts(semantic, evidence.slice().reverse());
  return evidence.every(item => merged.history.includes(item)) ? merged : undefined;
}
