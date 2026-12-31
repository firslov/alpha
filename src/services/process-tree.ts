import { execFile, type ChildProcess } from 'node:child_process';
import path from 'node:path';

/** Only for a child launched with detached: process.platform !== 'win32'.
 * Keep the launcher alive until Windows has identified its descendants. */
export function killProcessTree(child: ChildProcess, signal: 'SIGTERM' | 'SIGKILL' = 'SIGKILL') {
  if (process.platform !== 'win32') {
    if (child.pid) {
      try { process.kill(-child.pid, signal); return true; } catch { /* direct child fallback */ }
    }
    return child.kill(signal);
  }
  const live = () => child.exitCode === null && child.signalCode === null;
  if (!child.pid || !live()) return;
  const root = process.env.SystemRoot;
  if (!root || !path.isAbsolute(root)) { child.kill('SIGKILL'); return; }
  execFile(path.join(root, 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'],
    {windowsHide:true, timeout:750}, error => { if (error && live()) child.kill('SIGKILL'); });
}
