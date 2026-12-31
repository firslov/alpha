import * as fs from 'node:fs';
import { createHash, type Hash } from 'node:crypto';
import * as path from 'node:path';

type Checkpoint = { leaf: string | null; bytes: number; sha256: string };
type Snapshot = { frames: string[]; leaf: string | null };
type Waiter = { resolve(): void; reject(error: unknown): void };
type Pending = Snapshot & { waiters: Waiter[] };
type IO = Pick<typeof fs.promises, 'mkdir' | 'readFile' | 'writeFile' | 'appendFile' | 'rename' | 'stat'>;

/** The existing SSE file remains readable by old clients. A byte count and hash
 * make the checkpoint the commit boundary: an interrupted append is never replayed. */
export function committedReplayBytes(bytes: Buffer, saved: Record<string, unknown>): Buffer {
  if (saved.bytes === undefined && saved.sha256 === undefined) return bytes;
  if (!Number.isSafeInteger(saved.bytes) || (saved.bytes as number) < 0
      || (saved.bytes as number) > bytes.length || typeof saved.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(saved.sha256)) throw new SyntaxError('Invalid replay commit boundary');
  const committed = bytes.subarray(0, saved.bytes as number);
  if (createHash('sha256').update(committed).digest('hex') !== saved.sha256)
    throw new SyntaxError('Replay checkpoint does not match its contents');
  return committed;
}

// Only individual frames need to fit in one JS string. Legacy files may
// lack the final separator; normalize it just as the old split did.
export function* replayFrames(bytes: Buffer): Generator<string> {
  for (let start = 0; start < bytes.length;) {
    const end = bytes.indexOf('\n\n', start);
    const frame = bytes.toString('utf8', start, end < 0 ? bytes.length : end);
    if (frame.trim()) yield frame + '\n\n';
    if (end < 0) break;
    start = end + 2;
  }
}

function* writeBatches(frames: string[], from: number) {
  let size = 0;
  for (let i = from; i < frames.length; i++) {
    if (i > from && size + frames[i]!.length > 1024 * 1024) {
      yield frames.slice(from, i).join('');
      from = i;
      size = 0;
    }
    size += frames[i]!.length;
  }
  yield frames.slice(from).join(''); // empty snapshot still has to truncate the temp file
}

/** At most one write and one newest pending snapshot per session. Frames are
 * immutable strings; only their references are copied while waiting for disk.
 * Ordinary growth appends only new frames. In-place edits, rewind and branch
 * replacement keep the existing atomic snapshot path. */
export class ReplayWriter {
  private pending?: Pending;
  private running = false;
  private committed?: Snapshot & { bytes: number; hash: Hash; stamp: string };
  constructor(private file: string, private checkpoint: string, private io: IO = fs.promises,
    private allowed: () => boolean = () => true, private incremental = true) {}

  save(frames: readonly string[], leaf: string | null): Promise<void> {
    if (!this.allowed()) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const waiters = this.pending?.waiters ?? [];
      waiters.push({ resolve, reject });
      // A newer complete projection subsumes pending older projections. Do not
      // serialize them before admission, or slow disks retain many full strings.
      this.pending = { frames: [...frames], leaf, waiters };
      if (!this.running) void this.drain();
    });
  }

  private async drain(): Promise<void> {
    this.running = true;
    try {
      while (this.pending) {
        const next = this.pending;
        this.pending = undefined;
        try {
          if (this.allowed()) await this.write(next);
          for (const waiter of next.waiters) waiter.resolve();
        } catch (error) {
          // A partial append or a replaced file with an old checkpoint must be
          // repaired by an atomic snapshot before any later incremental write.
          this.committed = undefined;
          for (const waiter of next.waiters) waiter.reject(error);
        }
      }
    } finally { this.running = false; }
  }

  private async stamp(expectedBytes?: number, original?: string, file = this.file): Promise<string> {
    const stat = await this.io.stat(file);
    if (expectedBytes !== undefined && stat.size !== expectedBytes) throw new Error('Replay size changed during save');
    const identity = `${stat.dev}:${stat.ino}:`;
    if (original && !original.startsWith(identity)) throw new Error('Replay file replaced during save');
    return `${identity}${stat.size}:${stat.mtimeMs}`;
  }

  // Before replacing a legacy projection, bind its leaf to the OLD bytes.
  // Otherwise a failed final rename could silently replay a different branch.
  private async bindLegacyCheckpoint(): Promise<void> {
    let saved: Partial<Checkpoint> | null;
    try { saved = JSON.parse(await this.io.readFile(this.checkpoint, 'utf8')); }
    catch (error) {
      if (error instanceof SyntaxError) return;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      // Snapshot-only backends accept legacy files without a sidecar and
      // have no native tree to rebuild from. Bind even the first replacement.
      if (this.incremental) return;
      saved = { leaf: null };
    }
    if (!saved || saved.bytes !== undefined || saved.sha256 !== undefined
        || (saved.leaf !== null && typeof saved.leaf !== 'string')) return;
    const old = await this.io.readFile(this.file).catch(error => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return Buffer.alloc(0);
      throw error;
    });
    const bound = { ...saved, bytes: old.length, sha256: createHash('sha256').update(old).digest('hex') };
    await this.io.writeFile(this.checkpoint + '.tmp', JSON.stringify(bound), 'utf8');
    await this.io.rename(this.checkpoint + '.tmp', this.checkpoint);
  }

  private async write(next: Snapshot): Promise<void> {
    const previous = this.committed;
    let append = this.incremental && !!previous && previous.frames.length <= next.frames.length
      && previous.frames.every((frame, i) => frame === next.frames[i]);
    if (append) {
      try { append = await this.stamp() === previous!.stamp; }
      catch { append = false; }
    }
    if (!this.allowed()) return;
    await this.io.mkdir(path.dirname(this.file), { recursive: true });
    const hash = append ? previous!.hash.copy() : createHash('sha256');
    let bytes = append ? previous!.bytes : 0;
    if (!previous) await this.bindLegacyCheckpoint();
    if (!this.allowed()) return;
    const target = append ? this.file : this.file + '.tmp';
    let first = true;
    for (const text of writeBatches(next.frames, append ? previous!.frames.length : 0)) {
      hash.update(text);
      bytes += Buffer.byteLength(text);
      if (first && !append) await this.io.writeFile(target, text, 'utf8');
      else if (text) await this.io.appendFile(target, text, 'utf8');
      first = false;
    }
    const original = append ? previous!.stamp : await this.stamp(bytes, undefined, target);
    if (!append) await this.io.rename(target, this.file);
    const saved: Checkpoint = { leaf: next.leaf, bytes, sha256: hash.copy().digest('hex') };
    await this.io.writeFile(this.checkpoint + '.tmp', JSON.stringify(saved), 'utf8');
    // Keep the checkpoint rename as the last fallible filesystem operation.
    const stamp = await this.stamp(bytes, original);
    await this.io.rename(this.checkpoint + '.tmp', this.checkpoint);
    this.committed = { frames: next.frames, leaf: next.leaf, bytes, hash, stamp };
  }
}
