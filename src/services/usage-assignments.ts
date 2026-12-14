import type { DatabaseSync } from 'node:sqlite';

// Join only host-verified receipts. Never infer plan membership from prompt text.
export function workAssignments(file: (() => string | undefined) | undefined, project: string,
  receipts: Map<string, { owner: string; member: string; requestKey: string }>) {
  const result = new Map<string, {owner:string; work:string; step:string; round?:number}>();
  if (!receipts.size) return result;
  let db: DatabaseSync | undefined;
  try {
    const path = file?.();
    if (!path) return result;
    const sqlite = process.getBuiltinModule('node:sqlite');
    if (!sqlite) return result;
    db = new sqlite.DatabaseSync(path, { readOnly: true });
    const rows = db.prepare(`SELECT owner,name,0 AS round,data FROM work WHERE project=?
      UNION ALL SELECT owner,name,round,data FROM work_rounds WHERE project=? LIMIT 513`);
    let bytes = 0, count = 0;
    const ambiguous = new Set<string>();
    // A keyed send can have a verified receipt before the ledger saves its taskId.
    const byDispatch = new Map<string, string | null>();
    for (const [id, receipt] of receipts) {
      const key = JSON.stringify([receipt.owner, receipt.requestKey]);
      byDispatch.set(key, byDispatch.has(key) ? null : id);
    }
    for (const row of rows.iterate(project, project)) {
      if (++count > 512 || typeof row.data !== 'string' || (bytes += Buffer.byteLength(row.data, 'utf8')) > 8_000_000) throw Error('Ledger limit');
      if (typeof row.name !== 'string' || !/^[\w-]{1,64}$/.test(row.name)) continue;
      const data = JSON.parse(row.data);
      const round = row.round || data.iteration?.round;
      if (round != null && (!Number.isSafeInteger(round) || round < 1)) continue;
      for (const step of row.round ? data : data.steps) {
        if (typeof step.id !== 'string' || !/^[\w-]{1,64}$/.test(step.id)) continue;
        for (const a of step.attempts ?? []) {
          const requestKey = a?.requestKey;
          if (typeof requestKey !== 'string' || !/^[\w-]{8,100}$/.test(requestKey)) continue;
          const id = byDispatch.get(JSON.stringify([row.owner, requestKey]));
          if (!id || (a.taskId != null && a.taskId !== id) || ambiguous.has(id)) continue;
          const r = receipts.get(id);
          if (!r || r.owner !== row.owner || r.member !== step.member || requestKey !== r.requestKey) continue;
          const prior = result.get(id);
          if (prior && (prior.step !== step.id || prior.work !== row.name || prior.round !== round)) {
            ambiguous.add(id); result.delete(id); continue;
          }
          result.set(id, {owner:r.owner,work:row.name,step:step.id,...(round ? {round} : {})});
        }
      }
    }
  } catch { return null; } finally { db?.close(); }
  return result;
}
