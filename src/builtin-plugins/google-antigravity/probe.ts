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
    let finished = false;
    const finish = (code: number | null) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({ok: code === 0, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString()});
    };
    const stop = () => {
      if (finished) return;
      finish(null);
      child.stdout.destroy(); child.stderr.destroy();
      child.kill();
    };
    const timer = setTimeout(stop, timeout);
    child.once('error', stop);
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
