import { execFile } from 'node:child_process';
import { lstat, readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { isBundleId } from './settings.js';

export type ApplicationChoice = { value: string; label: string; detail?: string; icon?: string };

// Use Launch Services only for icons. Never launch a bundle or send its path to the UI.
const iconScript = `ObjC.import('AppKit');
function run(ids) {
  const ws = $.NSWorkspace.sharedWorkspace;
  return JSON.stringify(ids.map(id => {
    try {
      const url = ws.URLForApplicationWithBundleIdentifier(id);
      if (!url || !url.path) return '';
      const icon = ws.iconForFile(url.path), image = $.NSImage.alloc.initWithSize($.NSMakeSize(10,10));
      image.lockFocus;
      try { icon.drawInRect($.NSMakeRect(0,0,10,10)); } finally { image.unlockFocus; }
      const png = $.NSBitmapImageRep.imageRepWithData(image.TIFFRepresentation).representationUsingTypeProperties(4,$({}));
      return ObjC.unwrap(png.base64EncodedStringWithOptions(0));
    } catch (_) { return ''; }
  }));
}`;

async function attachIcons(apps: ApplicationChoice[], signal: AbortSignal) {
  if (!apps.length) return;
  try {
    const {stdout} = await exec('/usr/bin/osascript', ['-l','JavaScript','-e',iconScript,'--', ...apps.map(a => a.value)],
      { signal, timeout: 3000, maxBuffer: 2 * 1024 * 1024 });
    const icons = JSON.parse(stdout);
    apps.forEach((app, i) => {
      if (typeof icons[i] === 'string' && icons[i].startsWith('iVBOR') && icons[i].length <= 6144) app.icon = icons[i];
    });
  } catch { /* Text labels remain usable without AppKit. */ }
}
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
    // Raw data is base64 and can spell APPL. Distinguish an absent key
    // from a present non-string before extracting the package type.
    const type = await plutil('-type', 'CFBundlePackageType', '-n').catch(error => {
      if (error.code === 1 && !error.killed && !error.signal) return undefined;
      throw error;
    });
    const CFBundlePackageType = type === undefined ? undefined
      : await plutil('-extract', 'CFBundlePackageType', 'raw', '-expect', 'string', '-n');
    return { CFBundleIdentifier, CFBundleDisplayName, CFBundlePackageType };
  }
}

/** Read only bundle metadata from conventional macOS application locations.
 * No driver, process launch of a candidate, Accessibility or recording permission. */
export async function pickApplication(signal: AbortSignal) {
  const script = `try
    set picked to choose file of type {"com.apple.application-bundle"} with prompt "alpha · 选择应用 / Select application"
    return POSIX path of picked
  on error number -128
    return ""
  end try`;
  const { stdout } = await exec('/usr/bin/osascript', ['-e', script], { signal, timeout: 60000, maxBuffer: 8192 });
  const selected = stdout.replace(/\n$/, '');
  if (!selected) return;
  const bundle = await realpath(selected);
  if (!path.isAbsolute(bundle) || !/\.app$/i.test(bundle)) throw Error('Invalid application');
  return bundle;
}

const systemFinder = '/System/Library/CoreServices/Finder.app';
const defaultRoots = [path.join(os.homedir(), 'Applications'), '/Applications', '/System/Applications', '/System/Cryptexes/App/System/Applications', '/System/Library/CoreServices/Applications'];

export async function installedApplications(signal: AbortSignal, roots = defaultRoots, picked: string[] = []): Promise<ApplicationChoice[]> {
  if (process.platform !== 'darwin') return [];
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
  const visited = new Set<string>(), maxDirectories = 36;
  const trusted = await Promise.all(roots.slice(0, maxDirectories).map(root => realpath(root).catch(() => '')));
  async function scan(directory: string) {
    const bundles: string[] = [], folders: string[] = [];
    if (deadline.aborted || visited.size >= maxDirectories) return { bundles, folders };
    try {
      const identity = await realpath(directory);
      if (visited.has(identity)) return { bundles, folders };
      visited.add(identity);
      const listing = await readdir(directory, { withFileTypes: true });
      for (const entry of listing.filter(entry => (entry.isDirectory() || (entry.isSymbolicLink() && /\.app$/i.test(entry.name))) && !entry.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name))) {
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
  // Share the bounded metadata budget across depth as well as root. A full
  // /Applications must not crowd out every app in System/Applications/Utilities.
  const buckets = groups.flatMap(group => [group.bundles, group.nested]);
  for (let i = 0; selected.size < maxBundles && buckets.some(list => i < list.length); i++) {
    for (const list of buckets) {
      if (list[i] && selected.size < maxBundles) selected.add(list[i]!);
    }
  }
  // Read in round-robin order too, so a slow first root cannot consume the
  // entire deadline. Apply user-copy precedence only when merging results.
  const pinned = [...(roots === defaultRoots ? [systemFinder] : []), ...picked.slice(0, 64)];
  const candidates = [...new Set([...pinned, ...selected])];
  const entries = new Map<string, ApplicationChoice>();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(8, candidates.length) }, async () => {
    while (!deadline.aborted && next < candidates.length) {
      const index = next++, candidate = candidates[index]!;
      try {
        const bundle = await realpath(candidate);
        if (!/\.app$/i.test(bundle) || !(await lstat(bundle)).isDirectory()) continue;
        const finder = bundle === systemFinder;
        if (!finder && !picked.includes(bundle) && !trusted.some(root => root && bundle.startsWith(root + path.sep))) continue;
        const plist = path.join(bundle, 'Contents', 'Info.plist');
        // Do not follow candidate metadata redirected out of the bundle.
        const info = await lstat(plist);
        if (!info.isFile() || info.size > maxPlist || await realpath(plist) !== path.join(await realpath(bundle), 'Contents', 'Info.plist')) continue;
        const metadata = await readMetadata(plist, deadline);
        const value: unknown = metadata?.CFBundleIdentifier;
        if (!isBundleId(value)) continue;
        if (finder || value === 'com.apple.finder') {
          if (!finder || value !== 'com.apple.finder' || !['FNDR','APPL'].includes(metadata.CFBundlePackageType)) continue;
        } else if (metadata.CFBundlePackageType !== undefined && metadata.CFBundlePackageType !== 'APPL') continue;
        const label = clean(metadata.CFBundleDisplayName) || clean(path.basename(bundle, path.extname(bundle))) || clean(metadata.CFBundleName) || value;
        entries.set(candidate, { value, label, detail: label === value ? undefined : value });
      } catch { /* A broken, removed or inaccessible bundle is not an option. */ }
    }
  }));
  signal.throwIfAborted();
  const unique = new Map<string, ApplicationChoice>();
  for (const candidate of [...pinned, ...groups.flatMap(group => [...group.bundles, ...group.nested])]) {
    const app = entries.get(candidate);
    if (app && !unique.has(app.value)) unique.set(app.value, app);
  }
  if (roots === defaultRoots || picked.length) await attachIcons([...unique.values()], deadline);
  signal.throwIfAborted();
  return [...unique.values()].sort((a, b) => a.label.localeCompare(b.label) || a.value.localeCompare(b.value));
}
