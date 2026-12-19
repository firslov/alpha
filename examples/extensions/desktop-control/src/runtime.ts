import fs from 'node:fs';
import { desktopBackend, unsupportedDesktop } from './platform.js';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { ARC_REVISION } from './settings.js';

const lockTimeout = 15 * 60_000;
const checkVersion = 'import sys; sys.version_info >= (3, 12) or sys.exit("Python 3.12+ required; found " + sys.version.split()[0])';
const checkModules = 'import arc_cua, Cocoa, Quartz, ApplicationServices, Vision';
const cancelled = 'Installation cancelled';

interface RuntimeState {
  installed: boolean;
  installing: boolean;
  installError: string;
  cleanupWarning: string;
  revision: string;
}

interface RuntimeHealth extends RuntimeState {
  healthy: boolean;
  healthError: string;
}

function detail(error: unknown): string {
  const failure = error as { stderr?: string; message?: string } | undefined;
  const lines = String(failure?.stderr || failure?.message || error).trim().split(/\r?\n/).filter(line => line.trim());
  // Preserve the actual Python failure even when a traceback or a native stack follows it.
  const cause = lines.find(line => /^(?:\w*Error|\w*Exception|ERROR):\s/.test(line));
  const tail = lines.slice(-4);
  if (cause && !tail.includes(cause)) tail.unshift(cause);
  return tail.join(' | ').replace(/(https?:\/\/)[^\s/]+@/gi, '$1[redacted]@').slice(0, 1200);
}

function resolvePython(candidate: string): string {
  if (candidate.includes(path.sep)) return fs.realpathSync(candidate);
  // Resolve bare overrides/fallbacks through PATH, not the working directory.
  for (const dir of (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter)) {
    const entry = path.resolve(dir, candidate);
    try {
      fs.accessSync(entry, fs.constants.X_OK);
      if (fs.statSync(entry).isFile()) return fs.realpathSync(entry);
    } catch { /* try the next PATH entry */ }
  }
  throw Error('Not found on PATH');
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

// ensurepip and pip can run their own workers. A cancelled private staging
// job must stop as a unit before its directory can be removed or replaced.
async function execute(command: string, args: string[], options: {
  signal: AbortSignal; timeout: number; env?: NodeJS.ProcessEnv; maxBuffer?: number;
}): Promise<void> {
  const {signal, timeout, env, maxBuffer=1024*1024} = options;
  signal.throwIfAborted();
  const grouped = process.platform !== 'win32';
  const child = spawn(command, args, {env, detached:grouped, stdio:['ignore','ignore','pipe']});
  const chunks: Buffer[] = [];
  let bytes=0, failure: Error | undefined;
  const stop = (error:Error) => {
    if (failure) return;
    failure=error;
    if (!child.pid) return;
    try {
      if (grouped) process.kill(-child.pid,'SIGKILL');
      else child.kill('SIGKILL');
    } catch { child.kill('SIGKILL'); }
  };
  const abort = () => stop(Error(cancelled));
  const timer = setTimeout(()=>stop(Error('Desktop component command timed out')),timeout);
  signal.addEventListener('abort',abort,{once:true});
  try {
    child.stderr.on('data',(chunk:Buffer)=>{
      bytes+=chunk.length;
      if (bytes>maxBuffer) stop(Error('Desktop component diagnostics too large'));
      else chunks.push(chunk);
    });
    const code = await new Promise<number|null>(resolve=>{
      child.on('error',e=>{failure??=e;});
      child.stderr.on('error',stop);
      child.once('close',resolve);
    });
    if (failure) throw failure;
    if (code!==0) throw Object.assign(Error(`Desktop component command failed (${code})`),{stderr:Buffer.concat(chunks).toString()});
  } finally {
    clearTimeout(timer); signal.removeEventListener('abort',abort);
  }
}

export class DesktopRuntime {
  private installing?: Promise<boolean>;
  private installController?: AbortController;
  private closing?: Promise<void>;
  private closed = false;
  private readonly directory: string;
  private readonly healthTasks = new Map<AbortController, Promise<RuntimeHealth>>();
  error = '';
  private cleanupWarning = '';

  constructor(settingsFile: string, private platform = process.platform, private pythonSearch?: { standardDirectories: string[]; frameworkRoots: string[]; commandFallback: boolean }) {
    this.directory = path.join(path.dirname(settingsFile), 'desktop-control', 'runtimes', ARC_REVISION);
  }

  get python(): string { return path.join(this.directory, 'bin', 'python3'); }
  get installed(): boolean { return fs.existsSync(path.join(this.directory, '.complete')) && fs.existsSync(this.python); }
  get state(): RuntimeState {
    return { installed: this.installed, installing: !!this.installing, installError: this.error, cleanupWarning: this.cleanupWarning, revision: ARC_REVISION };
  }

  private async acquireLock(signal: AbortSignal): Promise<() => void> {
    const lock = this.directory + '.lock';
    const ownerFile = path.join(lock, 'owner');
    const owner = `${process.pid}:${randomUUID()}`;
    const deadline = Date.now() + lockTimeout;
    fs.mkdirSync(path.dirname(lock), { recursive: true, mode: 0o700 });
    for (;;) {
      signal.throwIfAborted();
      if (this.closed) throw Error(cancelled);
      let created = false;
      try {
        fs.mkdirSync(lock, { mode: 0o700 });
        created = true;
        fs.writeFileSync(ownerFile, owner, { mode: 0o600 });
        return () => {
          try {
            if (fs.readFileSync(ownerFile, 'utf8') === owner) fs.rmSync(lock, { recursive: true, force: true });
          } catch (error) { this.cleanupWarning = `Cannot remove installation lock: ${detail(error)}`; }
        };
      } catch (error) {
        if (created) {
          try { fs.rmSync(lock, { recursive: true, force: true }); } catch {}
          throw error;
        }
        if (errorCode(error) !== 'EEXIST') throw error;
        this.reclaimLock(lock, ownerFile);
        if (Date.now() >= deadline) throw Error('Timed out waiting for another desktop runtime installation');
        await delay(100, undefined, { signal });
      }
    }
  }

  private reclaimLock(lock: string, ownerFile: string): void {
    try {
      const owner = fs.readFileSync(ownerFile, 'utf8');
      const pid = Number(owner.split(':')[0]);
      if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
        // A crash between creation and writing the PID leaves an empty owner.
        // Never reclaim a fresh or changed owner, even in an old lock directory.
        if (Date.now() - Math.max(fs.statSync(lock).mtimeMs, fs.statSync(ownerFile).mtimeMs) > lockTimeout &&
            fs.readFileSync(ownerFile, 'utf8') === owner) fs.rmSync(lock, { recursive: true, force: true });
        return;
      }
      try { process.kill(pid, 0); }
      catch (error) {
        if (errorCode(error) === 'ESRCH' && fs.readFileSync(ownerFile, 'utf8') === owner) {
          fs.rmSync(lock, { recursive: true, force: true });
        }
      }
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return;
      // If a process died before writing its owner, allow the full installation timeout to pass.
      try {
        if (!fs.existsSync(ownerFile) && Date.now() - fs.statSync(lock).mtimeMs > lockTimeout) {
          fs.rmSync(lock, { recursive: true, force: true });
        }
      } catch {}
    }
  }

  private async withLock<T>(signal: AbortSignal, operation: () => Promise<T>): Promise<T> {
    const release = await this.acquireLock(signal);
    try { return await operation(); }
    finally { release(); }
  }

  private unhealthy(healthError: string): RuntimeHealth {
    return { ...this.state, healthy: false, healthError };
  }

  private async checkHealth(signal: AbortSignal): Promise<RuntimeHealth> {
    if (!this.installed) return this.unhealthy('Desktop runtime is not installed');
    try {
      await execute(this.python, ['-I', '-B', '-c', `${checkVersion}; ${checkModules}`], { timeout: 30_000, maxBuffer: 1024 * 1024, signal });
    } catch (error) {
      if (signal.aborted || this.closed) return this.unhealthy(cancelled);
      return this.unhealthy(`Desktop runtime is damaged or incompatible. Reinstall it. ${detail(error)}`);
    }
    if (signal.aborted || this.closed) return this.unhealthy(cancelled);
    if (!this.installed) return this.unhealthy('Desktop runtime changed during validation; retry');
    return { ...this.state, healthy: true, healthError: '' };
  }

  async health(): Promise<RuntimeHealth> {
    if (this.closed) return this.unhealthy(cancelled);
    if (!desktopBackend(this.platform)) return this.unhealthy(unsupportedDesktop);
    if (!this.installed && !fs.existsSync(this.directory + '.lock')) return this.unhealthy('Desktop runtime is not installed');
    const controller = new AbortController();
    const task = this.withLock(controller.signal, () => this.checkHealth(controller.signal))
      .catch(error => this.unhealthy(controller.signal.aborted || this.closed ? cancelled : `Cannot check desktop runtime: ${detail(error)}`))
      .finally(() => this.healthTasks.delete(controller));
    this.healthTasks.set(controller, task);
    return task;
  }

  install(force = false): void {
    if (this.closed) throw Error('Desktop component installer is closed');
    if (!desktopBackend(this.platform)) throw Error(unsupportedDesktop);
    if (this.installing || (this.installed && !force)) return;
    this.error = ''; this.cleanupWarning = '';
    const controller = this.installController = new AbortController();
    this.installing = this.prepare(controller.signal)
      .catch(error => {
        if (!controller.signal.aborted) this.error = error instanceof Error ? error.message : String(error);
        return false;
      })
      .finally(() => { this.installing = undefined; this.installController = undefined; });
  }

  async ensureInstalled(): Promise<RuntimeHealth> {
    if (this.installed) {
      const current = await this.health();
      if (current.healthy) { this.error = ''; return { ...current, installError: '' }; }
      if (this.closed) return current;
    }
    this.install(true);
    // Successful commit includes the final-location import under the lock.
    if (await this.installing && !this.closed && this.installed) return { ...this.state, healthy:true, healthError:'' };
    const result = await this.health();
    if (result.healthy) { this.error = ''; return { ...result, installError: '' }; }
    return result;
  }

  async waitForInstall(): Promise<void> { await this.installing; }

  async close(): Promise<void> {
    if (!this.closing) {
      this.closed = true;
      this.installController?.abort();
      for (const controller of this.healthTasks.keys()) controller.abort();
      this.closing = Promise.allSettled([this.installing, ...this.healthTasks.values()]).then(() => undefined);
    }
    return this.closing;
  }

  private removeRuntimeContent(target: string, message: string): void {
    try { fs.rmSync(target, { recursive: true, force: true }); }
    catch (error) { this.cleanupWarning = `${message}: ${detail(error)}`; }
  }

  private cleanupStale(): void {
    const parent = path.dirname(this.directory);
    const base = path.basename(this.directory);
    const cutoff = Date.now() - 24 * 60 * 60_000;
    try {
      for (const name of fs.readdirSync(parent)) {
        if (!name.startsWith(base + '.backup-') && !name.startsWith(base + '.install-')) continue;
        const target = path.join(parent, name);
        try {
          if (fs.statSync(target).mtimeMs < cutoff) this.removeRuntimeContent(target, 'Stale runtime content could not be removed');
        } catch (error) {
          if (errorCode(error) !== 'ENOENT') this.cleanupWarning = `Cannot inspect stale runtime content: ${detail(error)}`;
        }
      }
    } catch (error) { this.cleanupWarning = `Cannot inspect runtime directory: ${detail(error)}`; }
  }

  private pythonCandidates() {
    // Discover versioned executables independently of the host so the plugin
    // works from a ZIP as well as from the bundled application.
    const home = os.homedir(), discovered: string[] = [];
    for (const root of this.pythonSearch?.frameworkRoots ?? ['/Library/Frameworks/Python.framework/Versions', path.join(home, 'Library/Frameworks/Python.framework/Versions')]) {
      try {
        const versions = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d+\.\d+$/.test(entry.name))
          .map(entry => entry.name).sort().reverse().slice(0, 12);
        for (const version of versions) discovered.push(path.join(root, version, 'bin'));
      } catch {}
    }
    const venv = process.env.VIRTUAL_ENV;
    const inherited = (process.env.PATH ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).slice(0, 64);
    const directories = [...new Set([
      ...(venv && path.isAbsolute(venv) ? [path.join(venv, 'bin')] : []), ...inherited, ...discovered,
      ...(this.pythonSearch?.standardDirectories ?? ['/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local/bin'), path.join(home, '.pyenv/shims'), '/usr/bin', '/bin']),
    ])];
    const choices = [process.env.ASHUB_RUNTIME_PYTHON, process.env.ASHUB_DESKTOP_PYTHON];
    for (const dir of directories) {
      let versioned: string[] = [];
      try { versioned = fs.readdirSync(dir).filter(name => /^python3\.\d+$/.test(name)).sort().reverse().slice(0, 64); } catch {}
      for (const name of ['python3.12', 'python3', 'python', ...versioned]) {
        const candidate = path.join(dir, name);
        try { fs.accessSync(candidate, fs.constants.X_OK); choices.push(candidate); } catch {}
      }
    }
    // Keep legacy command lookup for non-absolute PATH entries.
    if (this.pythonSearch?.commandFallback !== false) choices.push('python3.12', 'python3');
    return new Set(choices);
  }

  private async createEnvironment(signal: AbortSignal) {
    const tried = new Set<string>();
    const probes: string[] = [], failures: string[] = [];
    fs.mkdirSync(path.dirname(this.directory), { recursive: true, mode: 0o700 });
    for (const candidate of this.pythonCandidates()) {
      if (!candidate) continue;
      signal.throwIfAborted();
      let python: string;
      try {
        // A uv launcher in ~/.local/bin can leave --copies pointing to the
        // wrong stdlib. Resolve only the base executable, never the staged one.
        python = resolvePython(candidate);
        if (tried.has(python)) continue;
        tried.add(python);
        await execute(python, ['-I', '-B', '-c', checkVersion], { timeout: 5000, signal });
      } catch (error) {
        signal.throwIfAborted();
        if (probes.length < 3) probes.push(`${candidate}: ${detail(error)}`);
        continue;
      }

      const stage = this.directory + '.install-' + randomUUID();
      const executable = path.join(stage, 'bin', 'python3');
      let step = 'venv';
      try {
        // Run the bootstrap directly: venv otherwise swallows its Python stderr.
        await execute(python, ['-I', '-B', '-m', 'venv', '--copies', '--without-pip', stage], { signal, timeout: 60_000 });
        step = 'ensurepip';
        await execute(executable, ['-I', '-B', '-m', 'ensurepip', '--upgrade', '--default-pip'], { signal, timeout: 60_000 });
        return { stage, executable, python };
      } catch (error) {
        this.removeRuntimeContent(stage, 'Runtime staging content could not be removed');
        signal.throwIfAborted();
        failures.push(`${python} [${step}]: ${detail(error)}`);
      }
    }
    if (!failures.length) throw Error(`Python 3.12+ is required. Install Python, then retry. ${probes.join('; ')}`.trim());
    throw Error(`Cannot create an isolated Python environment. ${failures.slice(0, 3).join('; ')}`);
  }

  private async prepare(signal: AbortSignal): Promise<boolean> {
    // Only local bootstrap failures are reversible candidates for fallback.
    // A download, module check or commit must not trigger another installation.
    const { stage, executable, python } = await this.createEnvironment(signal);
    try {
      signal.throwIfAborted();
      try {
        // Python -I does not isolate pip's install destination. Keep network
        // environment settings, but never install outside the staged venv.
        const env: NodeJS.ProcessEnv = { ...process.env, PIP_CONFIG_FILE: os.devNull };
        for (const key of ['PIP_TARGET','PIP_PREFIX','PIP_ROOT','PIP_USER','PIP_PYTHON']) delete env[key];
        await execute(executable, ['-I', '-B', '-m', 'pip', 'install', '--require-virtualenv', '--disable-pip-version-check', '--no-input', `arc-cua[macos] @ https://github.com/shhivv/arc-cua/archive/${ARC_REVISION}.tar.gz`], { signal, env, timeout: 600_000, maxBuffer: 2 * 1024 * 1024 });
      } catch (error) { throw Error(`Desktop component download or pip installation failed. ${python} [pip]: ${detail(error)}`); }
      try {
        await execute(executable, ['-I', '-B', '-c', `${checkVersion}; ${checkModules}`], { timeout: 30_000, signal });
      } catch (error) { throw Error(`Desktop component validation failed. ${python} [import]: ${detail(error)}`); }
      signal.throwIfAborted();
      fs.writeFileSync(path.join(stage, '.complete'), ARC_REVISION, { mode: 0o600 });

      await this.withLock(signal, async () => {
        if (this.installed && (await this.checkHealth(signal)).healthy) return;
        signal.throwIfAborted();
        const backup = this.directory + '.backup-' + randomUUID();
        const replacing = fs.existsSync(this.directory);
        if (replacing) fs.renameSync(this.directory, backup);
        let moved=false;
        try {
          fs.renameSync(stage, this.directory); moved=true;
          // A virtual environment can import correctly in staging and fail
          // after relocation. Keep the prior runtime until both checks pass.
          const verified=await this.checkHealth(signal);
          if (!verified.healthy) throw Error(verified.healthError);
          signal.throwIfAborted();
        } catch (error) {
          if (moved) fs.renameSync(this.directory, stage);
          if (replacing && !fs.existsSync(this.directory)) fs.renameSync(backup, this.directory);
          throw error;
        }
        if (replacing) this.removeRuntimeContent(backup, 'Runtime replaced, but an old backup could not be removed');
        this.cleanupStale();
      });
      return true;
    } finally {
      this.removeRuntimeContent(stage, 'Runtime staging content could not be removed');
    }
  }
}
