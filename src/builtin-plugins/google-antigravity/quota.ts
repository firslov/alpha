import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import type { IntegrationModule } from '../../integrations.js';
import { readNetworkPolicy } from '../../network-policy.js';
import { antigravityOptions, ANTIGRAVITY_SERVICE_URL } from './bridge.js';
import { isRecord } from './record.js';

const unavailable = { is_available: false, error: 'unavailable' };
const periods = new Map([['weekly', 604800], ['daily', 86400], ['hourly', 3600], ['five_hour', 18000]]);

// No account identity, free text, URLs, or raw CLI output leaves this component.
export function normalizeUsage(value: unknown, updatedAt: number) {
  if (!isRecord(value) || value.status !== 'SUCCESS' || !isRecord(value.command) ||
      !isRecord(value.command.data) || !Array.isArray(value.command.data.groups)) return unavailable;
  const windows: { seconds: number; remaining: number; resetAt: number | null }[] = [];
  for (const group of value.command.data.groups) {
    if (!isRecord(group) || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets) {
      if (!isRecord(bucket) || typeof bucket.window !== 'string') continue;
      const seconds = periods.get(bucket.window), remaining = bucket.remaining_fraction;
      if (!seconds || typeof remaining !== 'number' || !Number.isFinite(remaining) || remaining < 0 || remaining > 1) continue;
      const resetAt = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : null;
      if (bucket.reset_time != null && !(resetAt && resetAt > updatedAt)) continue;
      windows.push({ seconds, remaining: Math.round(remaining * 10000) / 100, resetAt });
    }
  }
  // Multiple pools with the same period cannot be attributed to a model here.
  // Show the most constrained pool, not an invented aggregate percentage.
  windows.sort((a,b) => a.seconds - b.seconds || a.remaining - b.remaining);
  const rows = windows.filter((w,i) => !i || windows[i-1].seconds !== w.seconds)
    .sort((a,b) => a.remaining - b.remaining).slice(0,2).sort((a,b) => a.seconds - b.seconds);
  return rows.length ? { is_available: true, windows: rows, updatedAt, credits: null } : unavailable;
}

export const readQuota: NonNullable<IntegrationModule['readQuota']> = async (resolveProxy, signal) => {
  try {
    const options = antigravityOptions(true, () => resolveProxy(ANTIGRAVITY_SERVICE_URL), !readNetworkPolicy().proxyEnabled);
    const env = options.prepareEnv ? await options.prepareEnv(signal) : options.env;
    signal.throwIfAborted();
    return await new Promise(resolve => {
      // Never fall back to a model prompt on older CLI versions.
      const child = execFile(options.command, ['usage', '--json'], {
        signal, env, cwd: tmpdir(), windowsHide: true, timeout: 16_000, maxBuffer: 256 * 1024, encoding: 'utf8',
      }, (error, stdout, stderr) => {
        if (!error) {
          try { return resolve(normalizeUsage(JSON.parse(stdout), Date.now())); } catch { /* malformed or unsupported */ }
        }
        const diagnostic = stderr.slice(0, 1024);
        const reason = /not (?:signed|logged) in|authentication required|agy (?:acp --)?login/i.test(diagnostic) ? 'login'
          : /unknown (?:sub)?command|unrecognized command/i.test(diagnostic) ? 'unsupported' : 'unavailable';
        resolve({ is_available: false, error: reason });
      });
      child.stdin?.end();
    });
  } catch { return unavailable; }
};
