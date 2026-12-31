import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import * as crypto from "node:crypto";
import { summarizeMessage } from "./summarize.js";
import { ConversationTranscript, type TranscriptIndex } from "./conversation-transcript.js";
export type { TranscriptIndex, TranscriptEntry } from "./conversation-transcript.js";
import { projectToolCalls } from "./tool-call-projection.js";
import { messageEntries, renderMemory, validateCheckpointMemory, fallbackMemory, type ContextCheckpoint } from "./context-memory.js";

export interface ToolCall {
  id?: string;
  function?: { name: string; arguments?: string };
  googleThoughtSignature?: string;
}

export interface AgentMessage {
  role: "system" | "user" | "assistant" | "tool";
  content?: unknown;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  meta?: Record<string, unknown>;
}

export interface SessionHeaderEntry {
  type: "session";
  id: string;
  parentId: null;
  timestamp: number;
  cwd: string;
  version: 1;
}

export interface MessageEntry {
  type: "message";
  id: string;
  parentId: string;
  timestamp: number;
  message: AgentMessage;
}

export interface CompactionEntry {
  type: "compaction";
  id: string;
  parentId: string;
  timestamp: number;
  firstKeptId: string;
  tokensBefore: number;
  checkpoint?: ContextCheckpoint;
}

export type SessionEntry = SessionHeaderEntry | MessageEntry | CompactionEntry;

type CompactionTransaction = {
  isCurrent(): boolean;
  apply(view: ReturnType<SessionStore['buildBranchWithIds']>): void;
  rollback(): void;
};

export interface SessionMeta {
  createdAt: number;
  name?: string;
  title?: string;
  cwd?: string;
  model?: string;
  provider?: string;
  startedAt?: number;
  firstQuery?: string;
  userTitle?: string;
  lastModified?: number;
}

export function newEntryId(): string {
  return crypto.randomBytes(4).toString("hex");
}

// Cap the compaction summary: an unbounded per-message line list turns into
// tens of KB (≈10k+ tokens) that every subsequent LLM request carries.
// Within the budget, lock in the earliest lines first — they carry the
// original task definition and are unrecoverable once elided — then fill the
// remainder with the lines closest to the cut point; the middle collapses
// into a count line.  The header format is load-bearing — hub's
// parseEvictedCount regex reads the total from it.
const EVICTED_SUMMARY_MAX_CHARS = 6000;
const EVICTED_SUMMARY_HEAD_CHARS = Math.floor(EVICTED_SUMMARY_MAX_CHARS / 2);

function renderEvictedSummary(branch: SessionEntry[], firstKeptIdx: number): string {
  const lines: string[] = [];
  for (let i = 0; i < firstKeptIdx; i++) {
    const e = branch[i]!;
    if (e.type === "message") lines.push(`- ${summarizeMessage(e.message)}`);
  }
  const header = `[Compacted conversation — ${lines.length} message(s) elided]`;
  if (lines.length === 0) return header;

  // The head gets at most half the budget so the lines closest to the cut
  // point always fit in the other half; any head slack flows to the tail.
  const head: string[] = [];
  let used = 0;
  let hi = 0;
  for (; hi < lines.length; hi++) {
    const len = lines[hi]!.length + 1;
    // Always keep at least the first line (the original task), even if it
    // alone exceeds the budget.
    if (head.length > 0 && used + len > EVICTED_SUMMARY_HEAD_CHARS) break;
    used += len;
    head.push(lines[hi]!);
  }
  const tail: string[] = [];
  for (let ti = lines.length - 1; ti >= hi; ti--) {
    const len = lines[ti]!.length + 1;
    if (used + len > EVICTED_SUMMARY_MAX_CHARS) break;
    used += len;
    tail.unshift(lines[ti]!);
  }
  const omitted = lines.length - head.length - tail.length;
  const kept = [...head];
  if (omitted > 0) kept.push(`- … (${omitted} message(s) in between omitted)`);
  kept.push(...tail);
  return `${header}\n${kept.join("\n")}`;
}

export interface HistoryWriterLifecycle {
  onRecoveryRequired?: () => void;
  onOperationPending?: (operation: Promise<unknown>) => void;
  onWritePending?: (write: Promise<unknown>) => void;
  onCaptureResult?: (failure?: { error: unknown }) => void;
  shutdownSignal?: AbortSignal;
}

export interface SessionStoreOpts extends HistoryWriterLifecycle {
  create?: { cwd: string; sessionId: string };
  metaPath?: string;
  /** Inspect saved records without repairing or modifying any files. */
  readOnly?: boolean;
}

// A valid branch can exceed V8's string limit even when each entry fits.
function copyProjectedMessages(messages: AgentMessage[]): AgentMessage[] {
  return projectToolCalls(messages).messages.map(message => JSON.parse(JSON.stringify(message)));
}

export class SessionStore {
  private entriesPath: string;
  private leafPath: string;
  private metaPath: string;
  private entries = new Map<string, SessionEntry>();
  private readonly transcript = new ConversationTranscript(this.entries);
  private transcriptScope = crypto.randomUUID();

  private indexEntry(entry: SessionEntry): void {
    this.entries.set(entry.id, entry);
    this.transcript.add(entry);
  }
  private rootId = "";
  private activeLeaf = "";
  private meta: SessionMeta;
  private pendingHeader: SessionHeaderEntry | null = null;
  private externalMeta = false;
  private sealed = false;
  private writes = new Set<Promise<unknown>>();
  private appendQueue: Promise<unknown> = Promise.resolve();
  private writeFailed = false;
  private readonly onRecoveryRequired?: () => void;
  private readonly onWritePending?: (write: Promise<unknown>) => void;
  private readonly shutdownSignal?: AbortSignal;
  private revision = 0;

  /** Refuse new writes immediately, then drain already-started appends. */
  async seal(): Promise<void> {
    this.sealed = true;
    await Promise.allSettled([...this.writes]);
  }
  private track<T>(write: Promise<T>): Promise<T> {
    this.writes.add(write);
    this.onWritePending?.(write);
    void write.finally(() => this.writes.delete(write)).catch(() => {});
    return write;
  }
  private assertWritable(): void {
    this.shutdownSignal?.throwIfAborted();
    if (this.sealed || this.writeFailed) throw new Error("session store closed or requires recovery");
  }
  private requireRecovery(): void {
    this.writeFailed = true;
    this.onRecoveryRequired?.();
  }
  readonly id: string;

  constructor(filePath: string, opts?: SessionStoreOpts) {
    this.entriesPath = filePath;
    this.leafPath = filePath + ".leaf";
    this.metaPath = opts?.metaPath ?? filePath + ".meta";
    this.externalMeta = !!opts?.metaPath;
    this.onRecoveryRequired = opts?.onRecoveryRequired;
    this.onWritePending = opts?.onWritePending;
    this.shutdownSignal = opts?.shutdownSignal;
    this.meta = { createdAt: 0 };
    this.sealed = opts?.readOnly === true;
    if (this.sealed && opts?.create) throw new Error("Cannot create a read-only session store");
    if (!this.sealed) fs.mkdirSync(path.dirname(filePath), { recursive: true });

    if (opts?.create) {
      this.id = opts.create.sessionId;
      const header: SessionHeaderEntry = {
        type: "session",
        id: opts.create.sessionId,
        parentId: null,
        timestamp: Date.now(),
        cwd: opts.create.cwd,
        version: 1,
      };
      this.indexEntry(header);
      this.rootId = header.id;
      this.activeLeaf = header.id;
      this.meta = { createdAt: header.timestamp, cwd: opts.create.cwd };
      this.pendingHeader = header;
    } else {
      this.id = "";
      this.load();
      if (!this.rootId) throw new Error(`session file lacks a session header: ${filePath}`);
      this.id = this.rootId;
    }
  }

  private flushHeader(): void {
    if (!this.pendingHeader) return;
    const headerLine = JSON.stringify(this.pendingHeader) + "\n";
    fs.writeFileSync(this.entriesPath, headerLine);
    this.pendingHeader = null;
    this.persistMeta();
    this.persistLeaf();
  }

  getRevision(): number { return this.revision; }
  get needsRecovery(): boolean { return this.writeFailed; }
  getActiveLeaf(): string { return this.activeLeaf; }
  getTranscript(): TranscriptIndex { return this.transcript.view(this.activeLeaf, this.transcriptScope); }
  setActiveLeaf(id: string): void {
    this.assertWritable();
    if (this.writes.size) throw new Error("session store append in progress");
    if (!this.entries.has(id)) throw new Error(`unknown entry: ${id}`);
    this.flushHeader();
    const size = fs.statSync(this.entriesPath).size;
    try { fs.appendFileSync(this.entriesPath, JSON.stringify({ type: "leaf", leafId: id }) + "\n"); }
    catch (err) {
      try { fs.truncateSync(this.entriesPath, size); }
      catch { this.requireRecovery(); }
      throw err;
    }
    if (id !== this.activeLeaf) this.transcriptScope = crypto.randomUUID();
    this.activeLeaf = id;
    this.revision++;
    this.persistLeaf();
  }
  getRootId(): string { return this.rootId; }
  getEntry(id: string): SessionEntry | undefined { return this.entries.get(id); }
  getAllEntries(): SessionEntry[] {
    return [...this.entries.values()];
  }
  getMeta(): SessionMeta { return { ...this.meta }; }
  setMeta(patch: Partial<SessionMeta>): void {
    this.assertWritable();
    this.meta = { ...this.meta, ...patch };
    this.persistMeta();
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    this.assertWritable();
    const write = this.appendQueue.catch(() => {}).then(() => {
      this.shutdownSignal?.throwIfAborted();
      if (this.writeFailed) throw new Error("session store requires recovery");
      return operation();
    });
    this.appendQueue = write;
    return this.track(write);
  }
  private async appendDurably(data: string): Promise<void> {
    const size = fs.statSync(this.entriesPath).size;
    try { await fsp.appendFile(this.entriesPath, data); }
    catch (err) {
      try { await fsp.truncate(this.entriesPath, size); }
      catch { this.requireRecovery(); }
      throw err;
    }
  }
  appendMessages(messages: AgentMessage[], parentId?: string): Promise<string[]> {
    return this.enqueue(() => this.appendMessagesImpl(messages, parentId ?? this.activeLeaf));
  }
  private async appendMessagesImpl(messages: AgentMessage[], parentId: string): Promise<string[]> {
    if (messages.length === 0) return [];
    this.flushHeader();
    if (!this.entries.has(parentId)) throw new Error("unknown branch parent");
    let parent = parentId;
    const lines: string[] = [];
    const staged: MessageEntry[] = [];
    const newIds: string[] = [];
    const stagedIds = new Set<string>();
    for (const m of messages) {
      // 8-hex ids can collide; re-roll rather than silently overwrite an
      // existing entry (which would corrupt the parentId chain).
      let id = newEntryId();
      while (this.entries.has(id) || stagedIds.has(id)) id = newEntryId();
      stagedIds.add(id);
      const e: MessageEntry = {
        type: "message",
        id,
        parentId: parent,
        timestamp: Date.now(),
        message: m,
      };
      const line = JSON.stringify(e);
      // The in-memory index must match the journal even if the kernel later
      // mutates a message object (or one of its nested tool calls).
      staged.push(JSON.parse(line) as MessageEntry);
      lines.push(line);
      newIds.push(e.id);
      parent = e.id;
    }
    // Persist first: commit to memory only after the lines are on disk, so a
    // failed append can't advance activeLeaf past entries the file lacks.
    lines.push(JSON.stringify({ type: "leaf", leafId: parent }));
    await this.appendDurably(lines.join("\n") + "\n");
    for (const e of staged) this.indexEntry(e);
    if (parentId !== this.activeLeaf) this.transcriptScope = crypto.randomUUID();
    this.activeLeaf = parent;
    this.revision++;
    this.persistLeaf();
    return newIds;
  }

  appendCompaction(firstKeptId: string, tokensBefore?: number, checkpoint?: ContextCheckpoint, expectedRevision?: number): Promise<string>;
  appendCompaction(firstKeptId: string, tokensBefore: number, checkpoint: ContextCheckpoint, expectedRevision: number,
    transaction: CompactionTransaction): Promise<string | null>;
  appendCompaction(firstKeptId: string, tokensBefore: number = 0, checkpoint?: ContextCheckpoint, expectedRevision?: number,
    transaction?: CompactionTransaction): Promise<string | null> {
    return this.enqueue(() => {
      if (expectedRevision !== undefined && this.revision !== expectedRevision) throw new Error("stale compaction snapshot");
      return this.appendCompactionImpl(firstKeptId, tokensBefore, checkpoint, transaction);
    });
  }
  private async appendCompactionImpl(firstKeptId: string, tokensBefore: number, checkpoint?: ContextCheckpoint,
    transaction?: CompactionTransaction): Promise<string | null> {
    const branch = this.getBranch();
    if (!branch.some(e => e.type === "message" && e.id === firstKeptId)) throw new Error(`firstKeptId not in active branch: ${firstKeptId}`);
    if (checkpoint && checkpoint.sourceLeaf !== this.activeLeaf) throw new Error("stale checkpoint source");
    this.flushHeader();
    let id = newEntryId();
    while (this.entries.has(id)) id = newEntryId();
    const e: CompactionEntry = {
      type: "compaction",
      id,
      parentId: this.activeLeaf,
      timestamp: Date.now(),
      firstKeptId,
      tokensBefore,
      ...(checkpoint ? { checkpoint: JSON.parse(JSON.stringify(checkpoint)) as ContextCheckpoint } : {}),
    };
    const record = JSON.stringify(e) + "\n" + JSON.stringify({ type: "leaf", leafId: e.id }) + "\n";
    if (transaction) {
      const view = this.readBranchEntries([...branch, e]);
      const projected = { messages: copyProjectedMessages(view.messages), entryIds: view.entryIds };
      if (!transaction.isCurrent()) return null;
      // A bounded checkpoint record, the live guard and replacement share
      // one synchronous boundary. Never index a rejected checkpoint.
      const size = fs.statSync(this.entriesPath).size;
      let applying = false;
      try {
        fs.appendFileSync(this.entriesPath, record);
        applying = true;
        transaction.apply(projected);
      } catch (error) {
        try { fs.truncateSync(this.entriesPath, size); }
        catch { this.requireRecovery(); }
        if (applying) transaction.rollback();
        throw error;
      }
    } else await this.appendDurably(record);
    this.indexEntry(e);
    this.activeLeaf = e.id;
    this.revision++;
    this.persistLeaf();
    return e.id;
  }

  getBranch(leafId: string = this.activeLeaf): SessionEntry[] {
    const out: SessionEntry[] = [];
    const seen = new Set<string>();
    let cur: string | null = leafId;
    while (cur && !seen.has(cur)) {
      seen.add(cur);
      const e = this.entries.get(cur);
      if (!e) break;
      out.push(e);
      cur = e.parentId;
    }
    return out.reverse();
  }

  /** Source visibility follows the active branch. A retained synthetic checkpoint
   * may carry its evicted sources across a context-drop branch rewrite; it never
   * admits the dropped recent tail or unrelated branches. */
  getHistoryEntries(leafId: string = this.activeLeaf): MessageEntry[] {
    return this.expandHistorySources(this.getBranch(leafId));
  }
  private expandHistorySources(branch: SessionEntry[]): MessageEntry[] {
    const out: MessageEntry[] = [], seenMessages = new Set<string>(), seenCheckpoints = new Set<string>();
    const stack = [...branch].reverse();
    while (stack.length) {
      const e = stack.pop()!;
      if (e.type !== "message") continue;
      const checkpointId = e.message.meta?.ashubCheckpoint;
      const checkpoint = typeof checkpointId === "string" ? this.entries.get(checkpointId) : undefined;
      if (checkpoint?.type === "compaction") {
        if (seenCheckpoints.has(checkpoint.id)) continue;
        seenCheckpoints.add(checkpoint.id);
        const source = this.getBranch(checkpoint.parentId);
        const end = source.findIndex(entry => entry.id === checkpoint.firstKeptId);
        if (end >= 0) {
          // A long-lived checkpoint can exceed V8's argument limit for push(...prefix).
          for (let i = end - 1; i >= 0; i--) stack.push(source[i]!);
          continue;
        }
      }
      if (!seenMessages.has(e.id)) { seenMessages.add(e.id); out.push(e); }
    }
    return messageEntries(out);
  }

  buildMessages(leafId: string = this.activeLeaf): AgentMessage[] {
    return this.buildBranchWithIds(leafId).messages;
  }

  buildBranchWithIds(leafId: string = this.activeLeaf): { messages: AgentMessage[]; entryIds: (string | null)[] } {
    const { messages, entryIds } = this.readBranchContext(leafId);
    // The kernel owns the restored messages. It must not be able to mutate
    // nested tool arguments, content parts or metadata in the journal index.
    return { messages: copyProjectedMessages(messages), entryIds };
  }

  /** Unprojected comparison view. Callers must not mutate journal messages. */
  readBranchContext(leafId: string = this.activeLeaf): { messages: AgentMessage[]; entryIds: (string | null)[] } {
    return this.readBranchEntries(this.getBranch(leafId));
  }

  private readBranchEntries(branch: SessionEntry[]): { messages: AgentMessage[]; entryIds: (string | null)[] } {
    let compactionIdx = -1;
    for (let i = branch.length - 1; i >= 0; i--) {
      if (branch[i]!.type === "compaction") { compactionIdx = i; break; }
    }
    const messages: AgentMessage[] = [];
    const entryIds: (string | null)[] = [];
    let startIdx = 0;
    if (compactionIdx >= 0) {
      const c = branch[compactionIdx] as CompactionEntry;
      const firstKeptIdx = branch.findIndex((e) => e.id === c.firstKeptId);
      startIdx = firstKeptIdx >= 0 ? firstKeptIdx : 0;
      const sources = this.expandHistorySources(branch.slice(0, startIdx));
      const checkpoint = c.checkpoint;
      // Old journals stay readable. Invalid generated notes never become input.
      const memory = validateCheckpointMemory(checkpoint, new Set(sources.map(e => e.id)));
      const summary = checkpoint ? renderMemory(sources, memory ?? fallbackMemory(sources),
        memory ? checkpoint.mode : 'fallback', checkpoint.userQuotes) : renderEvictedSummary(branch, startIdx);
      // Legacy cuts also have a durable identity, even without generated memory.
      messages.push({ role: "user", content: summary, meta: { ashubCheckpoint: c.id } });
      entryIds.push(null);
    }
    for (let i = startIdx; i < branch.length; i++) {
      const e = branch[i]!;
      if (e.type === "message") {
        // A context edit can retain a *copy* of the old rendered fallback.
        // Refresh that view from the same prefix, not the live tail. Only
        // replace a generated note matching the saved checkpoint verbatim.
        const marker = !messages.length && e.message.role === 'user' && e.message.meta?.ashubCheckpoint;
        const saved = typeof marker === 'string' ? this.entries.get(marker) : undefined;
        const cp = saved?.type === 'compaction' && saved.checkpoint;
        let row = e.message;
        if (cp && cp.mode === 'fallback' && typeof row.content === 'string' &&
            row.content.startsWith('[Compacted conversation — ') && row.content.includes(`\n${JSON.stringify(cp.memory)}\n`)) {
          const sources = this.expandHistorySources([e]);
          const memory = validateCheckpointMemory(cp, new Set(sources.map(s => s.id)));
          if (memory) {
            const content = renderMemory(sources, memory, 'fallback', cp.userQuotes);
            if (content !== row.content) row = { ...row, content };
          }
        }
        messages.push(row);
        entryIds.push(e.id);
      }
    }

    return { messages, entryIds };
  }

  private load(): void {
    try {
      this.meta = JSON.parse(fs.readFileSync(this.metaPath, "utf-8")) as SessionMeta;
    } catch { this.meta = { createdAt: 0 }; }
    let fd: number;
    try { fd = fs.openSync(this.entriesPath, 'r'); }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT') return; throw err; }
    let journalLeaf: string | undefined;
    let offset = 0, tornAt: number | undefined, needsNewline = false;
    try {
      // Split on LF bytes before decoding. A journal can exceed V8's string
      // limit, and a UTF-8 character can span two reads of the same record.
      const buffer = Buffer.allocUnsafe(256 * 1024);
      const parts: Buffer[] = [];
      const accept = (line: Buffer, terminated: boolean) => {
        const start = offset;
        offset += line.length + (terminated ? 1 : 0);
        tornAt = undefined;
        let record;
        try { record = JSON.parse(line.toString('utf8')); }
        catch (err) {
          if (!(err instanceof SyntaxError)) throw err;
          tornAt = start; // Malformed interior records are skipped, never truncated.
          return;
        }
        if (record?.type === 'leaf') {
          if (typeof record.leafId === 'string') journalLeaf = record.leafId;
        } else if (record?.id) {
          this.entries.set(record.id, record);
          if (record.type === 'session') this.rootId = record.id;
        }
      };
      for (;;) {
        const size = fs.readSync(fd, buffer, 0, buffer.length, null);
        if (!size) break;
        const chunk = buffer.subarray(0, size);
        let start = 0;
        for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
          const tail = chunk.subarray(start, end);
          accept(parts.length ? Buffer.concat([...parts, tail]) : tail, true);
          parts.length = 0;
          start = end + 1;
        }
        if (start < size) parts.push(Buffer.from(chunk.subarray(start)));
      }
      if (parts.length) {
        accept(Buffer.concat(parts), false);
        needsNewline = true;
      }
    } finally { fs.closeSync(fd); }
    if (!this.rootId) return; // Never modify a file the constructor will reject.
    // Repair only after a successful read to EOF. Keep a parseable last
    // record even if the newline was lost during the last append.
    if (!this.sealed && tornAt !== undefined) {
      try {
        fs.truncateSync(this.entriesPath, tornAt);
        console.warn(`[session-store] truncated ${offset - tornAt} torn byte(s) from tail of ${this.entriesPath}`);
      } catch (err) { throw new Error(`Cannot repair history tail: ${String(err)}`); }
    } else if (!this.sealed && needsNewline) {
      try { fs.appendFileSync(this.entriesPath, '\n'); }
      catch (err) { throw new Error(`Cannot repair history newline: ${String(err)}`); }
    }
    for (const entry of this.entries.values()) this.transcript.add(entry);
    try {
      this.activeLeaf = journalLeaf ?? fs.readFileSync(this.leafPath, "utf-8").trim();
      if (!this.entries.has(this.activeLeaf)) {
        // Leaf points at an entry missing from the file (e.g. dropped by the
        // torn-tail truncation above). Falling back to the root would make
        // the whole history invisible, so resume from the last entry instead.
        const fallback = this.lastEntryId();
        console.warn(`[session-store] leaf ${this.activeLeaf} not found in ${this.entriesPath}; falling back to ${fallback}`);
        this.activeLeaf = fallback;
      }
    } catch { this.activeLeaf = this.lastEntryId(); }
  }

  private lastEntryId(): string {
    let lastId = this.rootId;
    for (const e of this.entries.values()) lastId = e.id;
    return lastId;
  }

  private persistLeaf(): void {
    if (this.pendingHeader) return;
    // Cache only: the leaf commit in the JSONL is authoritative, including
    // explicit rewinds. Legacy sessions still use this file until their next write.
    try {
      fs.writeFileSync(this.leafPath, this.activeLeaf);
    } catch (err) {
      console.warn(`[session-store] persistLeaf failed for ${this.leafPath}: ${(err as Error).message}`);
    }
  }
  private persistMeta(): void {
    // The Hub owns its shared meta file and serializes those writes itself.
    if (this.externalMeta || this.pendingHeader) return;
    let existing: Record<string, unknown> = {};
    try { existing = JSON.parse(fs.readFileSync(this.metaPath, "utf-8")); } catch {}
    fs.writeFileSync(this.metaPath, JSON.stringify({ ...existing, ...this.meta }));
  }
}
