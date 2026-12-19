import fs from 'node:fs';
import path from 'node:path';
import { DesktopService } from './service.js';
type Entry = { service: DesktopService; refs: number; stopWatching: () => void };
const entries = new Map<string, Entry>();
const closing = new Map<string, Promise<void>>();
const applications = new Map<string, AbortSignal>();
const inactive = AbortSignal.abort();

export const desktopApplicationSignal = (file: string) => applications.get(path.resolve(file)) ?? inactive;
export const syncDesktopService = (file: string) => entries.get(path.resolve(file))?.service.syncSettings();

/** The app contribution owns the live gate, even for session plugins that were
 * loaded before the package was switched off. An activation never starts a driver. */
export function bindDesktopApplication(file: string, signal: AbortSignal): () => Promise<void> {
  signal.throwIfAborted();
  const key = path.resolve(file);
  if (applications.has(key)) throw Error('Desktop settings already active');
  applications.set(key, signal);
  let stopping: Promise<void> | undefined;
  const end = () => {
    if (applications.get(key) !== signal) return;
    applications.delete(key);
    stopping = entries.get(key)?.service.stop();
    // The host awaits this exact result through the application cleanup below.
    void stopping?.catch(() => {});
  };
  signal.addEventListener('abort', end, { once: true });
  return async () => { signal.removeEventListener('abort', end); end(); await stopping; };
}

/** One driver per settings file, owned entirely by the installed extension. */
export async function leaseService(file: string, factory = () => new DesktopService(file)) {
  const key = path.resolve(file);
  while (closing.has(key)) await closing.get(key);
  let entry = entries.get(key);
  if (!entry) {
    const service = factory();
    const changed = () => { void service.syncSettings().catch(() => {}); };
    fs.watchFile(key, { interval: 250, persistent: false }, changed);
    entry = { service, refs: 0, stopWatching: () => fs.unwatchFile(key, changed) };
    entries.set(key, entry);
  }
  entry.refs++;
  const owned = entry; let released = false;
  return { service: owned.service, async release() {
    if (released) return; released = true;
    if (--owned.refs !== 0) return;
    entries.delete(key); owned.stopWatching();
    // close() synchronously aborts consumers. Their listeners can immediately
    // request another lease: publish the barrier before delivering the abort.
    let unlock!: () => void;
    const done = new Promise<void>(resolve => { unlock = resolve; });
    closing.set(key, done);
    try { await owned.service.close(); } finally { closing.delete(key); unlock(); }
  } };
}
