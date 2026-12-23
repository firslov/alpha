import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from 'agent-sh/settings';

// Mirror CodexProfiles' on-disk selector (not exported by agent-sh). A broken
// pointer must not turn a named session into a request on the default account.
const dir = join(CONFIG_DIR, 'codex-provider');
export function validCodexProfile(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(value);
}
export function activeCodexProfile(): string {
  try {
    const name = JSON.parse(readFileSync(join(dir, 'active.json'), 'utf8'))?.profile;
    return validCodexProfile(name) ? name : '';
  } catch (error) { return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'default' : ''; }
}

/** Read-only. The kernel alone owns token refresh, persistence and logout. */
export function readCodexProfile(profile = activeCodexProfile()) {
  if (!validCodexProfile(profile)) return null;
  try {
    const file = profile === 'default' ? join(dir, 'auth.json') : join(dir, 'profiles', `${profile}.json`);
    const {access, accountId, refresh, expires} = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof access === 'string' && access && typeof accountId === 'string' && accountId)
      return { access, accountId, renewable: typeof refresh === 'string' && !!refresh && Number.isFinite(expires) };
  } catch { /* No login. */ }
  return null;
}
