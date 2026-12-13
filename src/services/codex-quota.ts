import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_DIR } from 'agent-sh/settings';

/** Same sign-in as the built-in Codex provider. Do not rotate tokens here. */
export function codexLogin() {
  try {
    const { access, accountId } = JSON.parse(readFileSync(join(CONFIG_DIR, 'codex-provider', 'auth.json'), 'utf8'));
    if (typeof access === 'string' && access && typeof accountId === 'string' && accountId) {
      return { access, accountId } as { access: string; accountId: string };
    }
  } catch { /* Signed out or updating. */ }
  return null;
}

/** Only return allowlisted numeric fields. Missing, stale and zero are distinct. */
export function normalizeQuota(data: any, updatedAt: number) {
  const limit = data?.rate_limit;
  const windows = [limit?.primary_window, limit?.secondary_window].flatMap(w => {
    const seconds = w?.limit_window_seconds, used = w?.used_percent, reset = w?.reset_at;
    if (!Number.isSafeInteger(seconds) || seconds <= 0 || !Number.isFinite(used) || used < 0 || used > 100) return [];
    if (reset != null && (!Number.isSafeInteger(reset) || reset * 1000 <= updatedAt || reset > 8640000000000)) return [];
    return [{ seconds, remaining: Math.round((100 - used) * 100) / 100, resetAt: reset == null ? null : reset * 1000 }];
  });
  const value = data?.credits?.balance;
  const credits = data?.credits?.unlimited === true ? 'unlimited' :
    (typeof value === 'string' || typeof value === 'number') && /^\d{1,16}(\.\d{1,12})?$/.test(String(value)) ? String(value) : null;
  return { is_available: windows.length > 0 || credits !== null, windows, credits, updatedAt };
}
