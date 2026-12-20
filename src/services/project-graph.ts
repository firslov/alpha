import type { DatabaseSync } from 'node:sqlite';
import type { CollaborationTasks } from '../collaboration.js';
import { dispatchId } from './conversation-service.js';

type State = 'waiting' | 'ready' | 'running' | 'queued' | 'review' | 'accepted' | 'revise' | 'blocked' | 'failed' | 'unavailable' | 'unknown';
type Step = { id: string; title?: string; member: string | null; dependsOn: string[]; state: State; attempts: number; taskIds: string[] };
type Plan = { work: string; owner: string; round?: number; maxRounds?: number; steps: Step[];
  phase?: string; timeline?: { round: number; outcome: string; reason: string }[] };
const key = (v: unknown): v is string => typeof v === 'string' && /^[\w-]{1,64}$/.test(v);
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const roundNumber = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;

function receiptState(state: unknown): State {
  switch (state) {
    case 'queued': case 'running': return state;
    case 'completed': return 'review';
    case 'timed_out': case 'denied': case 'unavailable':
    case 'failed': case 'cancelled': case 'interrupted': case 'not_started': return 'failed';
    default: return 'unknown';
  }
}

export function projectGraph(projectId: string, ids: readonly string[], collaboration: CollaborationTasks,
  workLedger?: () => string | undefined) {
  const members = new Set(ids);
  const result = { projectId, partial: false, plans: [] as Plan[] };
  let remaining = 2048;
  function attemptState(a: unknown, owner: string, step: Step): State {
    if (!record(a)) return 'unknown';
    let state: State;
    if (!step.member) {
      state = receiptState(record(a.localReceipt) && a.localReceipt.state);
    } else {
      const { requestKey, taskId } = a;
      if (typeof requestKey !== 'string' || !/^[\w-]{8,100}$/.test(requestKey)) return 'unknown';
      const id = dispatchId(owner, requestKey);
      if (taskId != null && taskId !== id) return 'unknown';
      // A keyed send may already have a receipt before the ledger link is saved.
      try {
        const task = collaboration.get(id);
        if (task.id !== id || task.sourceId !== owner || task.recipientId !== step.member ||
            task.projectId !== projectId || task.dispatch?.projectId !== projectId ||
            task.dispatch.requestKey !== requestKey) return 'unknown';
        step.taskIds.push(id);
        state = receiptState(task.state);
      } catch { return 'unknown'; }
    }
    const decision = record(a.review) && a.review.decision;
    if (decision === 'accepted' || decision === 'revise' || decision === 'blocked') return decision;
    return state;
  }

  function project(owner: string, work: string, data: string): Plan {
    const plan: Plan = { work, owner, steps: [] };
    const raw = JSON.parse(data);
    if (raw.iteration != null) {
      const round = raw.iteration.round, max = raw.spec?.iteration?.maxRounds;
      if (!roundNumber(round)) throw Error();
      plan.round = round;
      const history = raw.iteration.history;
      if (Array.isArray(history)) {
        const timeline = history.slice(-100).flatMap(r =>
          record(r) && roundNumber(r.round) && r.round <= round && typeof r.outcome === 'string' &&
          ['met','progress','stalled'].includes(r.outcome) ? [{ round: r.round, outcome: r.outcome,
            reason: typeof r.reason === 'string' ? r.reason.slice(0, 420) : '' }] : []);
        if (timeline.length) plan.timeline = timeline;
      }
      if (roundNumber(max) && max >= round) plan.maxRounds = max;
      else result.partial = true;
    }
    if (!Array.isArray(raw.steps) || !raw.steps.length || raw.steps.length > 12) throw Error();
    const byId = new Map<string, Step>();
    let blocked = ['stopped', 'superseded'].includes(raw.closure?.state);
    for (const s of raw.steps) {
      const deps = s.dependsOn ?? [], attempts = s.attempts ?? [];
      if (!key(s.id) || byId.has(s.id) || !Array.isArray(deps) || deps.length > 12 || !deps.every(key) ||
          !Array.isArray(attempts) || (remaining -= attempts.length) < 0) throw Error();
      const local = s.member == null && (s.executor?.kind === 'python' || s.executor?.kind === 'subagent');
      const member = members.has(s.member) ? s.member : null;
      const step: Step = { id: s.id, member, dependsOn: deps, attempts: attempts.length, taskIds: [], state: 'unknown' };
      if (typeof s.title === 'string' && s.title.trim() && s.title.length <= 60) step.title = s.title.trim();
      if (local || member) {
        if (!attempts.length) step.state = 'ready';
        for (const a of attempts) {
          step.state = attemptState(a, owner, step);
          if (step.state === 'unknown') result.partial = true;
        }
      } else result.partial = true;
      // Only an explicit member-scoped hold leaves other branches dispatchable.
      const last = attempts.at(-1), review = last?.review;
      // A stored decision remains history; a retired step cannot become ready or await review.
      if (!review && (s.mode !== undefined || s.autoReviewMaterial !== undefined || last?.reviewOnly === true))
        step.state = 'unavailable';
      if (review?.decision === 'blocked' && (local || review.block?.scope !== 'step')) blocked = true;
      // Mirror iteration.mjs: only a conclusive last attempt exhausts the round.
      if (plan.round && attempts.length >= 3) {
        if (['revise', 'blocked'].includes(last?.review?.decision) ||
            (!last?.review && last?.localReceipt?.state === 'not_started')) blocked = true;
      }
      byId.set(step.id, step);
      plan.steps.push(step);
    }
    for (const step of plan.steps) {
      if (step.dependsOn.some(id => !byId.has(id))) throw Error();
      if (step.state !== 'ready') continue;
      if (blocked) step.state = 'blocked';
      else if (step.dependsOn.some(id => byId.get(id)?.state !== 'accepted')) step.state = 'waiting';
    }
    const phase = raw.closure?.state ?? raw.iteration?.state;
    if (['completed','limited','stalled','stopped','superseded'].includes(phase)) plan.phase = phase;
    return plan;
  }

  let db: DatabaseSync | undefined;
  try {
    const path = workLedger?.();
    if (!path) return result;
    const sqlite = process.getBuiltinModule('node:sqlite');
    if (!sqlite) { result.partial = true; return result; }
    db = new sqlite.DatabaseSync(path, { readOnly: true });
    // Bound values before SQLite transfers them into JS. Never scan archived rounds.
    const rows = db.prepare(`SELECT CASE WHEN octet_length(owner)<=256 THEN owner END AS owner,
      CASE WHEN octet_length(name)<=64 THEN name END AS name,
      CASE WHEN octet_length(data)<=1000000 THEN data END AS data FROM work WHERE project=? LIMIT 129`);
    let count = 0, bytes = 0;
    for (const row of rows.iterate(projectId)) {
      if (++count > 128 || remaining <= 0) { result.partial = true; break; }
      if (typeof row.data !== 'string' || (bytes += Buffer.byteLength(row.data)) > 8_000_000) {
        result.partial = true;
        if (bytes > 8_000_000) break;
        continue;
      }
      if (typeof row.owner !== 'string' || !members.has(row.owner) || !key(row.name)) { result.partial = true; continue; }
      try { result.plans.push(project(row.owner, row.name, row.data)); }
      catch { result.partial = true; }
    }
  } catch { result.partial = true; }
  finally { db?.close(); }
  return result;
}
