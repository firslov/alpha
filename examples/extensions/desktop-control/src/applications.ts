import { execFile } from 'node:child_process';
import { lstat, readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isBundleId } from './settings.js';

export type ApplicationChoice = { value: string; label: string; detail?: string };
const exec = promisify(execFile);
const maxBundles = 320, maxPlist = 256 * 1024;
const clean = (value: unknown) => typeof value === 'string'
  ? Array.from(value.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\p{Cs}]/gu, '').trim()).slice(0, 90).join('') : '';

async function readMetadata(plist: string, signal: AbortSignal) {
  const plutil = async (...args: string[]) => (await exec('/usr/bin/plutil', [...args, '-o', '-', '--', plist], { signal, timeout: 1000, maxBuffer: maxPlist })).stdout;
  try { return JSON.parse(await plutil('-convert', 'json')); }
  catch {
    // Valid property lists can contain dates or binary data elsewhere in the
    // dictionary. Read just the scalar bundle keys when JSON cannot represent it.
    const CFBundleIdentifier = await plutil('-extract', 'CFBundleIdentifier', 'raw', '-expect', 'string', '-n');
    const CFBundleDisplayName = await plutil('-extract', 'CFBundleDisplayName', 'raw', '-expect', 'string', '-n').catch(() => undefined);
    const CFBundlePackageType = await plutil('-extract', 'CFBundlePackageType', 'raw', '-n').catch(() => undefined);
    return { CFBundleIdentifier, CFBundleDisplayName, CFBundlePackageType };
  }
}

/** Read only bundle metadata from conventional macOS application locations.
 * No driver, process launch of a candidate, Accessibility or recording permission. */
export async function installedApplications(signal: AbortSignal, roots = [path.join(os.homedir(), 'Applications'), '/Applications', '/System/Applications']): Promise<ApplicationChoice[]> {
  if (process.platform !== 'darwin') return [];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const visited = new Set<string>(), maxDirectories = 36;
  async function scan(directory: string) {
    const bundles: string[] = [], folders: string[] = [];
    if (deadline.aborted || visited.size >= maxDirectories) return { bundles, folders };
    try {
      const identity = await realpath(directory);
      if (visited.has(identity)) return { bundles, folders };
      visited.add(identity);
      const listing = await readdir(directory, { withFileTypes: true });
      for (const entry of listing.filter(entry => entry.isDirectory() && !entry.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name))) {
        const results = entry.name.toLowerCase().endsWith('.app') ? bundles : folders;
        if (results.length < (results === bundles ? maxBundles : maxDirectories)) results.push(path.join(directory, entry.name));
      }
    } catch { /* A missing or inaccessible directory has no candidates. */ }
    return { bundles, folders };
  }
  // Visit each standard root before any nested folder; share both directory
  // and bundle budgets fairly, but keep user-copy priority when merging IDs.
  const groups: { bundles: string[]; folders: string[]; nested: string[] }[] = [];
  for (const root of roots.slice(0, maxDirectories)) groups.push({ ...await scan(root), nested: [] });
  for (let i = 0; i < maxDirectories && visited.size < maxDirectories && !deadline.aborted; i++) {
    const eligible = groups.filter(group => group.folders[i]);
    if (!eligible.length) break;
    for (const group of eligible) group.nested.push(...(await scan(group.folders[i]!)).bundles);
  }
  const selected = new Set<string>();
  for (const key of ['bundles', 'nested'] as const) {
    for (let i = 0; selected.size < maxBundles && groups.some(group => i < group[key].length); i++) {
      for (const group of groups) {
        const candidate = group[key][i];
        if (candidate && selected.size < maxBundles) selected.add(candidate);
      }
    }
  }
  const candidates = groups.flatMap(group => [...group.bundles, ...group.nested]).filter(candidate => selected.has(candidate));
  const entries: Array<ApplicationChoice | undefined> = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, candidates.length) }, async () => {
    while (!deadline.aborted && next < candidates.length) {
      const index = next++, bundle = candidates[index]!;
      const plist = path.join(bundle, 'Contents', 'Info.plist');
      try {
        // Do not follow candidate metadata redirected out of the bundle.
        const info = await lstat(plist);
        if (!info.isFile() || info.size > maxPlist || await realpath(plist) !== path.join(await realpath(bundle), 'Contents', 'Info.plist')) continue;
        const metadata = await readMetadata(plist, deadline);
        const value: unknown = metadata?.CFBundleIdentifier;
        if (!isBundleId(value) || (metadata.CFBundlePackageType !== undefined && metadata.CFBundlePackageType !== 'APPL')) continue;
        const label = clean(metadata.CFBundleDisplayName) || clean(path.basename(bundle, path.extname(bundle))) || clean(metadata.CFBundleName) || value;
        entries[index] = { value, label, detail: label === value ? undefined : value };
      } catch { /* A broken, removed or inaccessible bundle is not an option. */ }
    }
  }));
  signal.throwIfAborted();
  const unique = new Map<string, ApplicationChoice>();
  for (const app of entries) if (app && !unique.has(app.value)) unique.set(app.value, app);
  return [...unique.values()].sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
}
