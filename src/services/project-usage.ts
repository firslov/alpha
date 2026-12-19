import { count, usageEntries, type Entry, type Reason } from './usage-ledger.js';
export { recordUsageFrame, deleteUsageLedger } from './usage-ledger.js';
import type { Session } from './session-types.js';
import type { CollaborationTasks } from '../collaboration.js';
import { dispatchId } from './conversation-service.js';
import { workAssignments } from './usage-assignments.js';

type TaskUsage = Usage & { taskId: string; memberId: string };
type Scope = { projectId: string; collaboration: CollaborationTasks; workLedger?: () => string | undefined };

type Usage = { input: number; output: number; cached: number | null; cachedMin?: number;
  reasoning?: number; cacheWrite?: number; reasoningMin?: number; cacheWriteMin?: number };
type Bucket = 'main' | 'subagent' | 'workflow';
type Member = Record<Bucket, Usage | null> & { id: string; partial: boolean; reasons?: Reason[] };
function flag(row: Member, reason: Reason) {
  row.partial = true;
  if (!(row.reasons ??= []).includes(reason)) row.reasons.push(reason);
}

function add(row: Member, key: Bucket, entry: Entry) {
  const { input, output, cached, incomplete, reasoning, cacheWrite } = entry;
  const previous = row[key];
  if (!count(input) || !count(output) || (previous && (!count(previous.input + input) || !count(previous.output + output)))) {
    flag(row, 'invalid');
    return;
  }
  const sample: Usage = { input, output, cached: null };
  if (count(reasoning) && reasoning <= output) sample.reasoning = reasoning;
  else if (count(entry.reasoningMin) && entry.reasoningMin <= output) sample.reasoningMin = entry.reasoningMin;
  if (count(cacheWrite) && cacheWrite <= input) sample.cacheWrite = cacheWrite;
  else if (count(entry.cacheWriteMin) && entry.cacheWriteMin <= input) sample.cacheWriteMin = entry.cacheWriteMin;
  if (count(cached) && cached <= input) {
    if (!incomplete) sample.cached = cached;
    else if (cached > 0) sample.cachedMin = cached;
  } else if (cached != null) flag(row, 'invalid');
  row[key] = previous ? sum(previous, sample) : sample;
  return sample;
}

function sum(a: Usage, b: Usage): Usage {
  const total: Usage = { input: a.input + b.input, output: a.output + b.output, cached: null };
  for (const key of ['reasoning', 'cacheWrite'] as const) {
    const floor = key === 'reasoning' ? 'reasoningMin' : 'cacheWriteMin';
    if (a[key] !== undefined && b[key] !== undefined) total[key] = a[key] + b[key];
    else {
      const min = (a[key] ?? a[floor] ?? 0) + (b[key] ?? b[floor] ?? 0);
      if (min > 0) total[floor] = min;
    }
  }
  if (a.cached !== null && b.cached !== null) total.cached = a.cached + b.cached;
  else {
    // An explicitly reported zero is evidence; no observations is not.
    const left = a.cached ?? a.cachedMin, right = b.cached ?? b.cachedMin;
    if (left !== undefined || right !== undefined) total.cachedMin = (left ?? 0) + (right ?? 0);
  }
  return total;
}

type Attribute = (memberId: string, binding: { projectId?: unknown; taskId?: unknown }, sample: Usage) => void;
type Models = Map<string, (Usage & { provider: string | null; model: string | null }) | null>;

// Only a complete event-time pair identifies a model. Never consult session settings on replay.
function addModel(row: Member, models: Models, sample: Usage, snapshot?: { provider?: unknown; model?: unknown }) {
  const p = typeof snapshot?.provider === 'string' ? snapshot.provider.trim() : '';
  const m = typeof snapshot?.model === 'string' ? snapshot.model.trim() : '';
  const provider = p && m ? p : null;
  const model = p && m ? m : null;
  const key = JSON.stringify([provider, model]);
  const previous = models.get(key);
  // Keep an overflow marker so later samples cannot restart a misleading total.
  if (previous === null) return;
  const total = previous ? sum(previous, sample) : sample;
  if (!count(total.input) || !count(total.output)) {
    models.set(key, null);
    flag(row, 'invalid');
    return;
  }
  models.set(key, { provider, model, ...total });
}

export async function projectUsage(ids: readonly string[], sessions: Map<string, Session>, directory: string, scope: Scope) {
  const members = new Set(ids);
  const tasks = new Map<string, TaskUsage>();
  const models: Models = new Map();
  const receipts = new Map<string, { owner: string; member: string; requestKey: string }>();
  const attribute: Attribute = (memberId, { taskId, projectId }, sample) => {
    if (typeof taskId !== 'string' || projectId !== scope.projectId) return;
    const prior = tasks.get(taskId);
    // Each member's entries are processed synchronously after a single read.
    if (prior?.memberId === memberId) {
      tasks.set(taskId, { taskId, memberId, ...sum(prior, sample) });
      return;
    }
    let task;
    try { task = scope.collaboration.get(taskId); } catch { return; }
    if (task.id !== taskId || task.projectId !== projectId || task.recipientId !== memberId ||
        !members.has(task.sourceId) || task.startedAt === undefined) return;
    if (task.dispatch) {
      const { requestKey } = task.dispatch;
      if (task.dispatch.projectId !== projectId || dispatchId(task.sourceId, requestKey) !== taskId) return;
      receipts.set(taskId, { owner: task.sourceId, member: memberId, requestKey });
    }
    tasks.set(taskId, { taskId, memberId, ...(prior ? sum(prior, sample) : sample) });
  };
  const rows: Member[] = [];
  for (const id of members) {
    const row: Member = { id, main: null, subagent: null, workflow: null, partial: false };
    rows.push(row);
    const session = sessions.get(id);
    if (!session || session._closing || session._closed || !/^[\w-]+$/.test(id)) {
      flag(row, 'unavailable');
      continue;
    }
    // Backfill can insert a start after its completion. Balance per child, not by SQLite row order.
    const pending = new Map<string, number>();
    const entries = await usageEntries(directory, id, session._needsRestore ? undefined : session.replay, reason => flag(row, reason));
    for (const entry of entries) {
      if (entry.reason) flag(row, entry.reason);
      if (entry.kind === 'notice') continue;
      if (entry.child) pending.set(entry.child, (pending.get(entry.child) ?? 0) + (entry.kind === 'start' ? 1 : -1));
      if (entry.kind === 'start' || entry.input === undefined) continue;
      const sample = add(row, entry.kind, entry);
      if (!sample) continue;
      addModel(row, models, sample, entry.model);
      if (entry.binding) attribute(id, entry.binding, sample);
    }
    if ([...pending.values()].some(balance => balance > 0)) flag(row, 'pending');
  }
  const assignments = workAssignments(scope.workLedger, scope.projectId, receipts);
  return { members: rows, models: [...models.values()].filter(model => model !== null),
    ...(assignments === null ? { assignmentsPartial: true } : {}),
    tasks: Array.from(tasks.values(), task => ({ ...task, ...assignments?.get(task.taskId) })) };
}
