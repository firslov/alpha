import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { updateSettingsFile } from './settings-store.js';
export const ARC_REVISION = '6b353039111c08c2c64c5229083606941e364eaf';
export interface DesktopSettings { enabled: boolean; allowedApps: string[]; captureBackend?: 'legacy' | 'screencapturekit'; planner?:string }
interface DesktopState { version: 1; revision: string; config: DesktopSettings; grants: string[] }
export const isBundleId = (id: unknown): id is string => typeof id === 'string' && id.length <= 200 && /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(id);
const isAppList = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 100 && v.every(isBundleId);
export const defaults = (): DesktopSettings => ({ enabled: false, allowedApps: [] });
export function validateSettings(value: unknown): DesktopSettings {
  const c = value as DesktopSettings;
  if (!c || typeof c !== 'object' || Array.isArray(c) || typeof c.enabled !== 'boolean'
    || !isAppList(c.allowedApps) || (c.captureBackend !== undefined && !['legacy', 'screencapturekit'].includes(c.captureBackend))
    || (c.planner !== undefined && (typeof c.planner !== 'string' || !/^[\w.-][\w./:+-]{0,199}$/.test(c.planner) || c.planner.includes('://')))
    || Object.keys(c).some(k => !['enabled', 'allowedApps', 'captureBackend', 'planner'].includes(k))) throw Error('Invalid desktop-control settings');
  return { enabled: c.enabled, allowedApps: [...new Set(c.allowedApps)], ...(c.captureBackend === undefined ? {} : { captureBackend: c.captureBackend }),
    ...(c.planner ? {planner:c.planner} : {}) };
}
function state(value: Record<string, unknown>): DesktopState {
  if (!Object.keys(value).length) return { version:1, revision:'initial', config:defaults(), grants:[] };
  if (value.version !== 1 || typeof value.revision !== 'string' || !/^[a-f0-9-]{36}$/.test(value.revision) || !isAppList(value.grants)) throw Error('Invalid private desktop settings');
  const config = validateSettings(value.config);
  return { version:1, revision:value.revision, config, grants:config.enabled ? [...new Set(value.grants)].filter(id => config.allowedApps.includes(id)) : [] };
}
export function desktopStateFile(directory: unknown): string {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw Error('Desktop control needs an alpha host with private plugin storage; upgrade alpha');
  return path.join(directory, 'desktop-policy-v1.json');
}
export function readDesktopState(file: string): DesktopState {
  let value;
  try { value = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return state({}); throw e; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid private desktop settings');
  return state(value);
}
export function readDesktopSettings(file: string): DesktopSettings { return readDesktopState(file).config; }
export function writeDesktopSettings(file: string, value: unknown, revision: unknown): DesktopSettings {
  const config = validateSettings(value);
  updateSettingsFile(file, data => {
    const current = state(data);
    if (revision !== current.revision) throw Object.assign(Error('Configuration changed; refresh before saving'), { status:409 });
    const grants = config.enabled ? current.grants.filter(id => config.allowedApps.includes(id)) : [];
    return { version:1, revision:randomUUID(), config, grants };
  });
  return config;
}
export function rememberDesktopGrant(file: string, bundle: string, revision: string): void {
  updateSettingsFile(file, data => {
    const current = state(data);
    if (current.revision !== revision || !current.config.enabled || !current.config.allowedApps.includes(bundle)) throw Error('Desktop configuration changed before approval');
    // Grant-only writes do not invalidate another concurrent approval for the same scope.
    return { ...current, grants:[...new Set([...current.grants, bundle])] };
  });
}
export function revokeDesktopGrant(file: string, bundle: string, revision: string): void {
  if (bundle !== 'all' && !isBundleId(bundle)) throw Error('Invalid app Bundle ID');
  updateSettingsFile(file, data => {
    const current = state(data);
    if (current.revision !== revision) throw Error('Configuration changed; refresh before saving');
    return { ...current, revision:randomUUID(), grants:bundle==='all'?[]:current.grants.filter(id=>id!==bundle) };
  });
}
