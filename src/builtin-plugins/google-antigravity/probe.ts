import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

// Only fixed CLI probes; no user text is passed through a Windows shim.
export function probeAgy(command: string, args: ['--version'] | ['usage', '--json'],
  options: {cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; timeout: number; maxBuffer: number}) {
  const launch: typeof spawn = process.platform === 'win32' ? createRequire(import.meta.url)('cross-spawn') : spawn;
  return new Promise<{ok: boolean; stdout: string; stderr: string}>(resolve => {
    const {maxBuffer, timeout, ...opts} = options;
    const child = launch(command, args, {...opts, windowsHide: true, stdio: ['ignore','pipe','pipe']});
    const out: Buffer[] = [], err: Buffer[] = [];
    let finished = false, stopping = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ok: !stopping && code === 0, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString()});
    };
    const stop = () => {
      if (finished || stopping) return;
      stopping = true;
      clearTimeout(timer);
      // Windows keeps the working directory locked until the shim exits.
      // Prefer close, but bound cleanup even if the OS cannot reap the child.
      timer = setTimeout(() => finish(null), 1000);
      child.stdout.destroy(); child.stderr.destroy();
      child.kill('SIGKILL');
    };
    let timer = setTimeout(stop, timeout);
    child.on('error', stop);
    child.once('close', finish);
    for (const [stream, chunks] of [[child.stdout,out],[child.stderr,err]] as const) {
      let bytes = 0;
      stream.on('error', stop).on('data', (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBuffer) stop(); else chunks.push(chunk);
      });
    }
  });
}
