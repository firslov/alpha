import { execFile } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { RuntimeEnvironment } from "./services/runtime-environment.js";

type Git = (cwd: string, args: string[], timeout?: number) => Promise<string>;

// Only the initial read may try another installation. Pin its executable for
// all following commands, especially worktree add, which must never be replayed.
async function readRevision(cwd: string, args: string[], timeout = 30000) {
  const { candidates } = new RuntimeEnvironment().gitCandidates();
  const deadline = Date.now() + timeout;
  let failure: unknown = new Error("Git is not available. Install Git or configure its standard installation path.");
  for (const executable of candidates) {
    const git: Git = (dir, argv, timeout = 30000) => new Promise((resolve, reject) => {
      execFile(executable, ["-C", dir, ...argv], { timeout, maxBuffer: 2 * 1024 * 1024, windowsHide: true }, (error, stdout, stderr) => {
        if (error) reject(new Error(stderr?.trim() || error.message)); else resolve(stdout.replace(/\n$/, ''));
      });
    });
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    try { return { git, value: await git(cwd, ["rev-parse", ...args], remaining) }; }
    catch (error) { failure = error; }
  }
  throw failure;
}

export async function currentBranch(cwd: string) {
  const { value } = await readRevision(cwd, ["--abbrev-ref", "HEAD"], 1000);
  const branch = value.trim();
  return branch && branch !== "HEAD" ? branch : null;
}

export interface WorkspaceInfo { root: string; branch?: string; git: boolean; gitError?: string }
const cache = new Map<string, { until: number; value: Promise<WorkspaceInfo> }>();
export function workspaceInfo(cwd: string): Promise<WorkspaceInfo> {
  const found = cache.get(cwd); if (found && found.until > Date.now()) return found.value;
  const value = (async () => {
    const root = await fs.realpath(cwd).catch(() => path.resolve(cwd));
    try {
      const { git, value: repo } = await readRevision(cwd, ["--show-toplevel"]);
      const branch = await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "HEAD (detached)");
      return { root: await fs.realpath(repo), branch, git: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { root, git: false, ...(message.startsWith("Git is not available") ? { gitError: message } : {}) };
    }
  })();
  cache.set(cwd, { until: Date.now() + 30000, value });
  if (cache.size > 256) cache.delete(cache.keys().next().value!);
  return value;
}
type CandidateFile = { name: string; tracked: boolean; bytes?: Buffer; executable?: boolean };

// Paths are literal, project-relative names, never globs or an implicit diff.
// Refuse directory links and nested repositories on either side of the copy.
async function regularFile(root: string, name: string, createParents = false) {
  const parts = name.split('/');
  let parent = root;
  const inspect = (file: string) => fs.lstat(file).catch(e => {
    if (e.code !== 'ENOENT') throw e;
    return undefined;
  });
  for (const part of parts.slice(0,-1)) {
    parent = path.join(parent, part);
    const stat = await inspect(parent);
    if (!stat && !createParents) return;
    if (!stat) await fs.mkdir(parent);
    else if (!stat.isDirectory() || await inspect(path.join(parent, '.git'))) throw Error(`Invalid candidate directory: ${name}`);
  }
  const stat = await inspect(path.join(root, name));
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error(`Expected an ordinary file: ${name}`);
  return stat;
}

async function captureCandidate(git: Git, root: string, head: string, names: unknown) {
  if (!Array.isArray(names) || !names.length || names.length > 32) throw Error('Select 1–32 candidate files.');
  const paths = new Set<string>();
  for (const name of names) {
    if (typeof name !== 'string' || name.length > 384 || /[\x00-\x1f\\:*?"<>|]/.test(name) ||
      name.split('/').some(part => !part || /^[.]/.test(part) || /[. ]$/.test(part) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(part)) ||
      /\.(pem|p12|key|pfx)$/i.test(name) || paths.has(name.normalize().toLowerCase())) throw Error('Expected distinct, non-hidden project file paths separated by /.');
    paths.add(name.normalize().toLowerCase());
  }
  const base = new Set<string>();
  for (const line of (await git(root, ['--literal-pathspecs','ls-tree','-z',head,'--',...names])).split('\0')) {
    if (!line) continue;
    if (!/^100(644|755) blob /.test(line)) throw Error('Only regular files can be selected.');
    base.add(line.slice(line.indexOf('\t')+1));
  }
  const visible = new Set((await git(root, ['--literal-pathspecs','ls-files','-z','--cached','--others','--exclude-standard','--',...names])).split('\0'));
  const files: CandidateFile[] = [];
  let deletions: Set<string> | undefined;
  let remaining = 16 * 1024 * 1024;
  for (const name of [...names].sort()) {
    const stat = await regularFile(root,name);
    const tracked = base.has(name);
    if (!stat && tracked) {
      // Sparse/skip-worktree entries can be absent without being deleted.
      deletions ??= new Set((await git(root, ['--no-optional-locks','--literal-pathspecs','diff','--relative','--name-only',
        '--no-renames','--no-ext-diff','--no-textconv','--diff-filter=D','-z',head,'--',...names])).split('\0'));
      if (!deletions.has(name)) throw Error(`Missing candidate is not a deletion: ${name}`);
      files.push({name, tracked}); continue;
    }
    if (!stat || !visible.has(name)) throw Error(`Missing or ignored candidate file: ${name}`);
    if (stat.size > Math.min(remaining, 2 * 1024 * 1024)) throw Error('Candidate exceeds 2 MiB/file or 16 MiB total.');
    const handle = await fs.open(path.join(root,name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    try {
      const current = await handle.stat();
      if (current.dev !== stat.dev || current.ino !== stat.ino || current.size !== stat.size) throw Error(`Candidate changed: ${name}`);
      const bytes = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(bytes);
      if (bytesRead !== stat.size || (await handle.stat()).mtimeMs !== stat.mtimeMs) throw Error(`Candidate changed: ${name}`);
      remaining -= stat.size;
      files.push({name, tracked, bytes:bytes.subarray(0,bytesRead), executable:!!(stat.mode & 0o100)});
    } finally { await handle.close(); }
  }
  return files;
}

async function overlayCandidate(target: string, head: string, subdir: string, files: CandidateFile[]) {
  const manifest = [];
  for (const {name,tracked,bytes,executable} of files) {
    const before = await regularFile(target,name,!!bytes);
    if (!!before !== tracked) throw Error(`Candidate checkout mismatch: ${name}`);
    const file = path.join(target,name);
    if (before) await fs.unlink(file); // only in this new, unpublished checkout
    if (bytes) await fs.writeFile(file,bytes,{flag:'wx',mode:executable ? 0o755 : 0o644});
    manifest.push({name, executable, sha256:bytes ? createHash('sha256').update(bytes).digest('hex') : null});
  }
  const digest = createHash('sha256').update(JSON.stringify([head,subdir,manifest])).digest('hex');
  return { head, subdir, digest, files:manifest };
}

/** Default to committed HEAD only. The optional overlay never stages or edits the source. */
export async function createIsolatedWorkspace(cwd: string, directory: string, candidatePaths?: unknown) {
  const { git, value: repo } = await readRevision(cwd, ["--show-toplevel"]);
  const root = await fs.realpath(repo);
  const head = await git(root, ["rev-parse", "--verify", "HEAD"]);
  const project = await fs.realpath(cwd);
  const files = candidatePaths === undefined ? undefined : await captureCandidate(git,project,head,candidatePaths);
  const subdir = path.relative(root, project).split(path.sep).join('/');
  // Reject a missing or non-directory project before allocating a branch.
  // Still check the real checkout below: Git metadata cannot prove its layout.
  if (files && subdir && !(await git(root, ['--literal-pathspecs','ls-tree','-dz',head,'--',subdir])).startsWith('040000 tree '))
    throw Error('Project directory is missing or redirected in the committed snapshot.');
  const id = randomUUID(), branch = `ashub/${id.slice(0, 8)}`;
  const target = path.join(directory, id);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  await git(root, ["-c", `core.hooksPath=${path.join(directory, ".no-hooks")}`, "worktree", "add", "-b", branch, target, head]);
  // Keep a nested working directory when it exists in the committed snapshot.
  const nested = path.join(target, path.relative(root, project));
  const targetRoot = await fs.realpath(target);
  const nestedIsLocal = await fs.realpath(nested).then(async resolved => {
    // HEAD may contain a symlink where the source has an uncommitted directory.
    // Never select a starting directory outside the newly created checkout.
    const relative = path.relative(targetRoot, resolved);
    if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(".." + path.sep)) return false;
    return (await fs.stat(resolved)).isDirectory();
  }).catch(() => false);
  if (!files) return { cwd: nestedIsLocal ? nested : target, root: target, branch };
  try {
    if (!nestedIsLocal || await fs.realpath(nested) !== path.join(targetRoot, path.relative(root,project)))
      throw Error('Project directory is missing or redirected in the committed snapshot.');
    const candidate = await overlayCandidate(nested,head,subdir,files);
    return { cwd:nested, root:target, branch, candidate };
  } catch (error) {
    // Never silently launch against a partial overlay or remove an exposed directory.
    throw Error(`Candidate not created. Inspect the retained checkout ${target}: ${String(error)}`);
  }
}
