import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
const sqlite = process.getBuiltinModule('node:sqlite');
import { replayEventName } from '../history/replay-frame.js';

export type Reason = 'unavailable' | 'compacted' | 'invalid' | 'estimated' | 'unreported' | 'pending' | 'ledger';
type Model = { provider: string; model: string };
export type Entry = {
  kind: 'main' | 'subagent' | 'workflow' | 'start' | 'notice';
  child?: string; reason?: Reason;
  input?: number; output?: number; cached?: number; incomplete?: boolean;
  reasoning?: number; cacheWrite?: number; reasoningMin?: number; cacheWriteMin?: number;
  model?: Model; binding?: { projectId: string; taskId: string };
};
type Batch = Map<string, Entry>;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
export const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const label = (s: unknown) => typeof s === 'string' && s.trim() && s.length <= 512 ? s.trim() : undefined;
function model(value?: { provider?: unknown; model?: unknown }) {
  const provider = label(value?.provider), model = label(value?.model);
  return provider && model ? { provider, model } : undefined;
}

// Whitelist fields before staging anything. In particular, child outcomes can
// contain a complete task, response and tool transcript.
function collect(batch: Batch, id: string, frame: string, occurrences: Map<string, number>) {
  const name = replayEventName(frame);
  const notice = (reason: Reason) => batch.set(reason, { kind: 'notice', reason });
  if (!name) return notice('invalid');
  if (name === 'hub:compaction-marker') return notice('compacted');
  if (name === 'agent:usage-unreported') return notice('unreported');
  if (name !== 'agent:usage' && name !== 'subagent:started' && name !== 'subagent:done') return;
  try {
    const { meta, payload: p } = JSON.parse(frame.match(/(?:^|[\r\n])data: ([^\r\n]+)/)?.[1] ?? '');
    if (meta.name !== name || (meta.source != null && meta.source !== id) || !p) return notice('invalid');
    let entry: Entry;
    if (name === 'agent:usage') {
      const binding = meta.source === id && meta.usageBinding;
      entry = { kind: 'main', model: meta.source === id ? model(meta.usageModel) : undefined };
      if (label(binding?.taskId) && label(binding?.projectId)) entry.binding = { projectId: binding.projectId, taskId: binding.taskId };
      if (!count(p.prompt_tokens) || !count(p.completion_tokens)) return notice('invalid');
      entry.input = p.prompt_tokens;
      entry.output = p.completion_tokens;
      if (count(p.reasoning_tokens) && p.reasoning_tokens <= p.completion_tokens) entry.reasoning = p.reasoning_tokens;
      if (count(p.cache_write_tokens) && p.cache_write_tokens <= p.prompt_tokens) entry.cacheWrite = p.cache_write_tokens;
      const cache = p.cache_reported === false ? null : p.prompt_cache_hit_tokens ?? p.cached_prompt_tokens;
      if (count(cache)) entry.cached = cache;
      else if (cache != null) entry.reason = 'invalid';
    } else {
      const child = typeof p.subagentId === 'string' && p.subagentId ? digest(p.subagentId) : undefined;
      if (name === 'subagent:started') {
        if (!child) return notice('invalid');
        entry = { kind: 'start', child };
      } else {
        entry = { kind: p.workflow === true ? 'workflow' : 'subagent', child, model: model(p.usageModel) };
        if (!child && p.cancelled === true && p.tokensUsed === 0 && !p.usage) return;
        const u = p.usage;
        if (count(u?.estimatedRequests) && u.estimatedRequests > 0) entry.reason = 'estimated';
        else if (!u || u.estimatedRequests !== 0 || !count(u.requests) || !u.requests || !count(u.input) || !count(u.output)) entry.reason = 'invalid';
        else {
          entry.input = u.input;
          entry.output = u.output;
          if (count(u.reasoning) && u.reasoning <= u.output) entry.reasoning = u.reasoning;
          else if (count(u.reasoningMin) && u.reasoningMin <= u.output) entry.reasoningMin = u.reasoningMin;
          if (count(u.cacheWrite) && u.cacheWrite <= u.input) entry.cacheWrite = u.cacheWrite;
          else if (count(u.cacheWriteMin) && u.cacheWriteMin <= u.input) entry.cacheWriteMin = u.cacheWriteMin;
          if (count(u.cached)) entry.cached = u.cached;
          else if (u.cached != null) entry.reason = 'invalid';
          entry.incomplete = !(p.cacheReported === true || (p.cacheReported == null && u.requests === 1 && u.cached > 0));
        }
      }
    }
    // SSE ids survive replay; hub meta.id is a segment counter, not an event id.
    // Some legacy exports reuse a constant SSE id across different samples.
    const sse = frame.match(/^id: *([^\r\n]+)/m)?.[1];
    const stable = label(meta.eventId) ?? (label(meta.id) && !meta.id.startsWith('hub:') ? meta.id : undefined);
    // Supplemental breakdowns were absent from older projections. Keep the
    // original identity on replay rather than charging the same sample twice.
    const { reasoning, cacheWrite, reasoningMin, cacheWriteMin, ...identity } = entry;
    const fingerprint = digest(JSON.stringify([name, meta.ts, identity]));
    let key: string;
    if (stable) key = digest(JSON.stringify([name, stable]));
    else if (sse) key = digest(JSON.stringify([sse, fingerprint]));
    else {
      const ordinal = (occurrences.get(fingerprint) ?? 0) + 1;
      occurrences.set(fingerprint, ordinal);
      key = `${fingerprint}:${ordinal}`;
    }
    batch.set(key, entry);
  } catch { notice('invalid'); }
}

function connect(directory: string) {
  if (!sqlite) throw Error('SQLite unavailable');
  const db = new sqlite.DatabaseSync(join(directory, 'usage.sqlite'));
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS samples(member TEXT, event TEXT, data TEXT, UNIQUE(member,event));
      CREATE TABLE IF NOT EXISTS projections(member TEXT PRIMARY KEY, stamp TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS ledger_identity(id INTEGER PRIMARY KEY, token TEXT NOT NULL);
      INSERT OR IGNORE INTO ledger_identity VALUES(1,hex(randomblob(16)))`);
    return db;
  } catch (error) { db.close(); throw error; }
}

function commit(db: DatabaseSync, id: string, batch: Batch, stamp?: string) {
  if (!batch.size && !stamp) return;
  db.exec('BEGIN IMMEDIATE');
  try {
    const insert = db.prepare('INSERT OR IGNORE INTO samples VALUES(?,?,?)');
    for (const [key, entry] of batch) insert.run(id, key, JSON.stringify(entry));
    if (stamp) db.prepare('INSERT OR REPLACE INTO projections VALUES(?,?)').run(id, stamp);
    db.exec('COMMIT');
  } catch (error) { db.exec('ROLLBACK'); throw error; }
}

const failures = new Set<string>();
const generations = new Map<string, number>();
export function deleteUsageLedger(directory: string, id: string): void {
  const base = join(directory, id);
  generations.set(base, (generations.get(base) ?? 0) + 1);
  failures.delete(base);
  if (!sqlite) return;
  const db = connect(directory);
  try {
    db.exec('BEGIN IMMEDIATE');
    db.prepare('DELETE FROM samples WHERE member=?').run(id);
    db.prepare('DELETE FROM projections WHERE member=?').run(id);
    db.exec('COMMIT');
  } finally { db.close(); }
}
export function recordUsageFrame(directory: string, id: string, frame: string | readonly string[]): void {
  if (!/^[\w-]+$/.test(id)) return;
  let db: DatabaseSync | undefined;
  try {
    const batch: Batch = new Map();
    const occurrences = new Map<string, number>();
    for (const item of typeof frame === 'string' ? [frame] : frame) collect(batch, id, item, occurrences);
    if (!batch.size) return;
    db = connect(directory);
    commit(db, id, batch);
  } catch { failures.add(join(directory, id)); }
  finally { db?.close(); }
}

async function optional(file: string) {
  try {
    const handle = await open(file, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 4096) throw Error('Invalid metadata');
      const bytes = Buffer.alloc(stat.size);
      if ((await handle.read(bytes)).bytesRead !== stat.size) throw Error('Short metadata');
      return bytes.toString('utf8');
    } finally { await handle.close(); }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
}

// Stream a single fixed prefix. Keep only the unfinished frame and projected
// samples until the entire prefix authenticates; never publish a failed batch.
async function disk(base: string, id: string, previous?: string) {
  const state = await optional(base + '.replay-state.json');
  const saved = state === undefined ? {} : JSON.parse(state);
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) throw Error('Invalid checkpoint');
  async function verifyLeaf() {
    if (typeof saved.leaf === 'string') {
      const leaf = await optional(base + '.jsonl.leaf');
      if (leaf !== undefined && leaf.trim() !== saved.leaf) throw Error('Stale replay');
    }
  }
  await verifyLeaf();
  const handle = await open(base + '.replay.jsonl', 'r');
  try {
    const signature = async () => {
      const s = await handle.stat({ bigint: true });
      if (!s.isFile()) throw Error('Not a replay');
      return { size: Number(s.size), stamp: digest(`${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${state}`) };
    };
    const { size, stamp } = await signature();
    if (previous === stamp) return;
    const checked = saved.bytes !== undefined || saved.sha256 !== undefined;
    if (checked && (!count(saved.bytes) || saved.bytes > size || typeof saved.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(saved.sha256))) throw Error('Invalid boundary');
    const limit = checked ? saved.bytes : size;
    const hash = createHash('sha256'), buffer = Buffer.alloc(128 * 1024);
    const batch: Batch = new Map(), occurrences = new Map<string, number>();
    const decoder = new TextDecoder();
    let pending = '';
    for (let at = 0; at < limit;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, limit - at), at);
      if (!bytesRead) throw Error('Short replay');
      at += bytesRead;
      const chunk = buffer.subarray(0, bytesRead);
      if (checked) hash.update(chunk);
      let start = 0, end: number, search = Math.max(0, pending.length - 1);
      pending += decoder.decode(chunk, { stream: at < limit });
      while ((end = pending.indexOf('\n\n', search)) >= 0) {
        collect(batch, id, pending.slice(start, end + 2), occurrences);
        start = search = end + 2;
      }
      pending = pending.slice(start);
    }
    if (checked && hash.digest('hex') !== saved.sha256) throw Error('Checkpoint mismatch');
    if (pending) batch.set('invalid', { kind: 'notice', reason: 'invalid' });
    if ((await signature()).stamp !== stamp || state !== await optional(base + '.replay-state.json')) throw Error('Changed replay');
    await verifyLeaf();
    return { stamp, batch };
  } finally { await handle.close(); }
}

// Live arrays grow by append. A replacement or a shifted boundary (e.g.
// compaction) starts a new projection, not a new accounting lifetime.
const cursors = new WeakMap<readonly string[], Map<string, { length: number; last?: string; occurrences: Map<string, number> }>>();
export async function usageEntries(directory: string, id: string, replay: readonly string[] | undefined, flag: (reason: Reason) => void) {
  const base = join(directory, id);
  if (failures.has(base)) flag('ledger');
  let db: DatabaseSync | undefined;
  const entries: Batch = new Map();
  let batch: Batch = new Map();
  try {
    try { db = connect(directory); } catch { flag('ledger'); }
    let stamp: string | undefined;
    let advance: (() => void) | undefined;
    if (replay) {
      const byMember = cursors.get(replay) ?? new Map();
      const identity = db?.prepare('SELECT token FROM ledger_identity WHERE id=1').get()?.token;
      const cursorKey = JSON.stringify([base, identity, generations.get(base)]);
      const prior = db && byMember.get(cursorKey);
      const from = prior && replay[prior.length - 1] === prior.last ? prior.length : 0;
      const occurrences = new Map<string, number>(from ? prior.occurrences : undefined);
      for (let i = from; i < replay.length; i++) collect(batch, id, replay[i], occurrences);
      advance = () => {
        byMember.set(cursorKey, { length: replay.length, last: replay[replay.length - 1], occurrences });
        cursors.set(replay, byMember);
      };
    } else {
      const prior = db?.prepare('SELECT stamp FROM projections WHERE member=?').get(id)?.stamp;
      try {
        const generation = generations.get(base);
        const result = await disk(base, id, typeof prior === 'string' ? prior : undefined);
        if (generation !== generations.get(base)) { flag('unavailable'); return entries.values(); }
        if (result) ({ stamp, batch } = result);
      } catch (error) { flag((error as NodeJS.ErrnoException).code ? 'unavailable' : 'invalid'); }
    }
    if (db) {
      try { commit(db, id, batch, stamp); advance?.(); } catch { flag('ledger'); }
      for (const row of db.prepare('SELECT event,data FROM samples WHERE member=? ORDER BY rowid').iterate(id)) {
        entries.set(String(row.event), JSON.parse(String(row.data)));
      }
    }
  } catch { flag('ledger'); }
  finally { db?.close(); }
  for (const [key, entry] of batch) if (!entries.has(key)) entries.set(key, entry);
  return entries.values();
}
