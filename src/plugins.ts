import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { updateSettingsFile } from './settings-store.js';
import { readPluginDeclaration, readPluginManifest, validatePluginEntries, pluginCompatibility, packageMetadataCompatibility, validatePluginNamespace, validatePluginConfig, HOST_PLUGIN_CAPABILITIES, PLUGIN_ENTRY_FILES, type NormalizedPluginManifest, type PluginCompatibility, type PluginHostEnvironment } from './extensions/manifest.js';
export { validatePluginNamespace, PLUGIN_ENTRY_FILES } from './extensions/manifest.js';

// Main and utility processes can run the same engine with different native
// services. Capabilities belong to the host, never to an executable or profile.
const browserCapabilities = [...HOST_PLUGIN_CAPABILITIES, 'browser-pages', 'browser-files'] as const;
export function pluginHost(hasBrowser: boolean) {
  return { capabilities: hasBrowser ? browserCapabilities : HOST_PLUGIN_CAPABILITIES };
}

export const PLUGIN_DISABLED = 'ashub.plugins.disabled';
export const BUNDLED_ENABLED = 'ashub.plugins.bundledEnabled';
export const BUNDLED_REMOVED = 'ashub.plugins.bundledRemoved';
export const PROJECT_ID = 'ashub.plugins.projectManagementId';
const identityKeys = new Map([
  ['ashub-project-management', PROJECT_ID],
  ['ashub-scheduled-tasks', 'ashub.plugins.scheduledTasksId'],
  ['ashub-voice-input', 'ashub.plugins.voiceInputId'],
]);
export const managedIdentityKeys = [...identityKeys.values()];
export const isAppManagedPackage = (id: string) => identityKeys.has(id) || id === 'ashub-browser-automation' || id === 'ashub-image-display';
const bundledRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../examples/extensions');
const bundledApps = new Map([
  'project-management', 'browser-automation', 'image-display', 'multi-machine',
  'scheduled-tasks', 'voice-input', 'personal-assistant', 'desktop-control',
].map(name => ['ashub-' + name, name]));
function supportsBundledPlatform(manifest: NormalizedPluginManifest, platform: string, packageOs: unknown): boolean {
  return (!manifest.platforms || manifest.platforms.includes(platform)) && packageMetadataCompatibility({ platform, packageOs }).compatible;
}
export function includedPackageIds(entry: PluginEntry): string[] {
  return [...new Set([entry.manifest?.id, entry.packageName, entry.specifier, entry.damagedAppId]
    .filter((id): id is string => !!id && bundledApps.has(id)))];
}
export const bundledPluginId = (name: string) => createHash('sha256').update('ashub-bundled:' + name).digest('hex').slice(0, 24);
const reserved = new Set([...bundledApps.keys()].map(bundledPluginId));
const scripts = ['.js', '.mjs', '.ts', '.tsx', '.mts'];
export interface PluginEntry {
  id: string; name: string; source: string; enabled: boolean; specifier: string;
  bundled?: boolean; appManaged?: boolean; legacyDisabled?: boolean; includedApp?: boolean; damagedAppId?: string; description?: string; directoryNames: string[]; configuredSpecs?: string[]; version?: string; configNamespaces?: string[]; packageRoot?: string; packageName?: string;
  manifest?: NormalizedPluginManifest; compatibility?: PluginCompatibility; compatibilityError?: string;
  sessionEnabled: boolean; sessionSpecifier?: string; applicationSpecifier?: string;
}
export interface PluginStatus { id: string; name: string; state: 'loading' | 'loaded' | 'error' | 'registered' | 'frontend'; error?: string; configNamespaces?: string[] }
export function readPluginSettings(file: string): Record<string, any> {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {}; throw e; }
  const data = JSON.parse(raw);
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid settings object');
  for (const key of ['extensions', 'disabledExtensions', PLUGIN_DISABLED, BUNDLED_ENABLED, BUNDLED_REMOVED]) {
    if (data[key] !== undefined && (!Array.isArray(data[key]) || !data[key].every((s: unknown) => typeof s === 'string'))) throw new Error(`Invalid ${key}`);
  }
  return data;
}
function pluginPackageRoot(resolved: string, extensionsRoot: string): string | undefined {
  // A managed package owns every path beneath it. Its declaration remains
  // authoritative even when compiled subdirectories contain package.json or
  // another nested manifest for their own module/dependency metadata.
  const relative = path.relative(extensionsRoot, resolved);
  if (relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
    const managed = path.join(extensionsRoot, relative.split(path.sep)[0]!);
    if (fs.existsSync(path.join(managed, 'ashub-plugin.json'))) return managed;
  }
  let dir = resolved;
  try { if (!fs.statSync(dir).isDirectory()) dir = path.dirname(dir); } catch { dir = path.dirname(dir); }
  const legacyRoot = fs.existsSync(path.join(dir, 'package.json')) ? dir : undefined;
  // Explicit paths outside the managed directory also obey a parent plugin's
  // scope. Nested module-mode package.json files do not reset that boundary.
  for (let candidate = dir; ; candidate = path.dirname(candidate)) {
    if (fs.existsSync(path.join(candidate, 'ashub-plugin.json'))) return candidate;
    if (candidate === extensionsRoot || path.dirname(candidate) === candidate) break;
  }
  return legacyRoot;
}
export function pluginCatalog(file: string, host: PluginHostEnvironment = {}): PluginEntry[] {
  const settings = readPluginSettings(file), root = path.join(path.dirname(file), 'extensions');
  const platform = host.platform ?? process.platform;
  const entries = new Map<string, PluginEntry>();
  const explicitIds = new Map<string, string[]>();
  const windowsPaths = new Map<string, string>();
  const add = (spec: string, directoryName?: string, bundledId?: string) => {
    let resolved = spec, packageRoot: string | undefined;
    let manifest: NormalizedPluginManifest | undefined, compatibility: PluginCompatibility | undefined;
    let damagedAppId: string | undefined;
    let metadata: { name?: string; description?: string; version?: string; configNamespaces?: string[]; packageName?: string; nodeRange?: unknown; packageOs?: unknown; packageCpu?: unknown } = {};
    // Backslashes and drive prefixes are Windows paths even when the first directory starts with @.
    const windowsPath = path.sep === '\\' && (spec.includes('\\') || /^[A-Za-z]:/.test(spec));
    const local = spec.startsWith('.') || path.isAbsolute(spec) || windowsPath || (spec.includes('/') && !spec.startsWith('@'));
    if (local) {
      resolved = path.resolve(spec);
      if (path.sep === '\\') {
        // Keep the first spelling (and its saved ID) only for the same on-disk path.
        try {
          const key = fs.realpathSync.native(resolved);
          const first = windowsPaths.get(key);
          if (!first) windowsPaths.set(key, resolved);
          else if (first.toLowerCase() === resolved.toLowerCase()) resolved = first;
        } catch { /* Missing plugins retain their existing diagnostics. */ }
      }
      packageRoot = pluginPackageRoot(resolved, root);
      try {
        if (packageRoot) {
          const pkg = JSON.parse(fs.readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
          if (typeof pkg.name === 'string') metadata.packageName = pkg.name;
          if (typeof pkg.version === 'string' && pkg.version.length < 80) metadata.version = pkg.version;
          if (typeof pkg.description === 'string') metadata.description = pkg.description.trim().slice(0, 300);
          metadata.nodeRange = pkg.engines?.node; metadata.packageOs = pkg.os; metadata.packageCpu = pkg.cpu;
          const declaration = readPluginDeclaration(packageRoot, pkg.name);
          // Unsupported bundled packages may intentionally lack platform build output.
          if (bundledId && declaration && !supportsBundledPlatform(declaration, platform, metadata.packageOs)) return;
          if (declaration) validatePluginEntries(packageRoot, declaration);
          manifest = declaration;
          if (manifest?.schemaVersion === 1 && fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
            // Legacy explicit files retain their original identity and entry,
            // including when a directory also has a higher-priority index.
            manifest = { ...manifest, entries: { session: path.relative(packageRoot, resolved) } };
          }
          if (manifest) {
            metadata.name = manifest.name; metadata.configNamespaces = manifest.configNamespaces;
            compatibility = pluginCompatibility(manifest, { ...host, nodeRange: metadata.nodeRange, packageOs: metadata.packageOs, packageCpu: metadata.packageCpu });
            // A synthetic non-executable identity keeps declarative-only
            // packages visible without pretending they have a session entry.
            resolved = path.join(packageRoot, manifest.entries.session ?? manifest.entries.application ?? 'index.mjs');
          } else {
            compatibility = packageMetadataCompatibility({ ...host, nodeRange: metadata.nodeRange, packageOs: metadata.packageOs, packageCpu: metadata.packageCpu });
          }
        }
      } catch (error) {
        // A partial upgrade may leave the package and manifest naming different
        // apps. Keep both identities reserved without trusting the broken code.
        if (packageRoot && !bundledId) {
          let declaredId: unknown;
          try { declaredId = JSON.parse(fs.readFileSync(path.join(packageRoot, 'ashub-plugin.json'), 'utf8')).id; } catch {}
          if (typeof declaredId === 'string' && bundledApps.has(declaredId)) damagedAppId = declaredId;
          else if (!metadata.packageName && directoryName && bundledApps.has(directoryName)) damagedAppId = directoryName;
        }
        compatibility = { compatible: false, errors: [error instanceof Error ? error.message : String(error)] };
      }
      if (!manifest) {
        try { if (fs.statSync(resolved).isDirectory()) resolved = PLUGIN_ENTRY_FILES.map(entry => path.join(resolved, entry)).find(p => fs.existsSync(p)) ?? path.join(resolved, 'index.mjs'); } catch {}
      }
    }
    // Older installations may still have an explicit or unpacked copy. Never
    // let it register a second provider or override the shipped one.
    if ([manifest?.id, metadata.packageName, spec].includes('ashub-kimi-coding-plan')) return;
    const id = bundledId ? bundledPluginId(bundledId) : createHash('sha256').update(resolved).digest('hex').slice(0, 24);
    if (!directoryName && !bundledId) explicitIds.set(id, [...(explicitIds.get(id) ?? []), spec]);
    const existing = entries.get(id);
    const directoryNames = [...new Set([...(existing?.directoryNames ?? []), ...(directoryName ? [directoryName] : [])])];
    if (existing) {
      const declared = packageRoot && fs.existsSync(path.join(packageRoot, 'ashub-plugin.json'));
      const existingDeclared = existing.packageRoot && fs.existsSync(path.join(existing.packageRoot, 'ashub-plugin.json'));
      // A lower-authority explicit/legacy record must never hide the managed
      // manifest's scope, compatibility error or installation root on dedupe.
      if (existingDeclared || !declared) { existing.directoryNames = directoryNames; return; }
    }
    const base = path.basename(resolved).replace(/\.(tsx?|m?js|mts)$/, '');
    const sessionSpecifier = manifest ? (manifest.entries.session ? path.join(packageRoot!, manifest.entries.session) : undefined) : resolved;
    entries.set(id, { id, name: metadata.name ?? (base === 'index' ? path.basename(path.dirname(resolved)) : base),
      version: metadata.version, description: metadata.description, configNamespaces: metadata.configNamespaces, packageRoot, packageName: metadata.packageName, manifest, compatibility,
      compatibilityError: compatibility?.compatible === false ? compatibility.errors.join('; ') : undefined,
      sessionEnabled: !!sessionSpecifier && compatibility?.compatible !== false, sessionSpecifier,
      applicationSpecifier: manifest?.entries.application ? path.join(packageRoot!, manifest.entries.application) : undefined,
      source: resolved, specifier: resolved, directoryNames, enabled: true, ...(bundledId ? { bundled: true } : {}), ...(damagedAppId ? { damagedAppId } : {}) });
  };
  for (const spec of settings.extensions ?? []) add(spec);
  let children: fs.Dirent[] = [];
  try { children = fs.readdirSync(root, { withFileTypes: true }); }
  catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  for (const entry of children) {
    const full = path.join(root, entry.name);
    let dir = entry.isDirectory();
    if (entry.isSymbolicLink()) { try { dir = fs.statSync(full).isDirectory(); } catch { continue; } }
    const index = dir ? PLUGIN_ENTRY_FILES.map(entry => path.join(full, entry)).find(p => fs.existsSync(p)) : undefined;
    if (dir && fs.existsSync(path.join(full, 'ashub-plugin.json'))) add(full, entry.name);
    else if (index || (!dir && scripts.some(ext => entry.name.endsWith(ext)))) add(index ?? full, dir ? entry.name : entry.name.replace(/\.[^.]+$/, ''));
  }
  // Retain installation identity for ledgers, message grants and secrets, never ZIP code.
  const installed = new Set<string>();
  const previous = new Map<string, PluginEntry[]>();
  for (const entry of entries.values()) {
    for (const id of includedPackageIds(entry)) {
      installed.add(id);
      if (!isAppManagedPackage(id)) continue;
      entries.delete(entry.id);
      if (identityKeys.has(id)) previous.set(id, [...(previous.get(id) ?? []), entry]);
    }
  }
  const identities = new Set<string>();
  for (const [id, key] of identityKeys) {
    const pinned = settings[key];
    if (pinned === undefined) continue;
    if (typeof pinned !== 'string' || !/^[a-f0-9]{24}$/.test(pinned) || identities.has(pinned) ||
        (reserved.has(pinned) && pinned !== bundledPluginId(id))) throw Error(`Invalid built-in identity: ${id}`);
    identities.add(pinned);
  }
  for (const [id, name] of bundledApps) {
    const dir = path.join(bundledRoot, name);
    if (isAppManagedPackage(id)) {
      const shipped = bundledPluginId(id);
      const key = identityKeys.get(id);
      const pinned = key && settings[key];
      const copies = previous.get(id) ?? [];
      const legacy = copies.find(p => p.id === pinned) ?? (!pinned && copies.length === 1 ? copies[0] : undefined);
      const ambiguous = !pinned && (copies.length > 1 || !!legacy?.compatibilityError ||
        !!legacy && (identities.has(legacy.id) || includedPackageIds(legacy).length !== 1));
      const runtimeId = pinned ?? (ambiguous ? shipped : legacy?.id ?? shipped);
      entries.delete(runtimeId);
      add(dir, undefined, id);
      const entry = entries.get(shipped);
      if (!entry) continue;
      entries.delete(shipped);
      entry.id = runtimeId;
      entry.appManaged = true;
      if (key) {
        const wasEnabled = runtimeId === shipped
          ? (settings[BUNDLED_ENABLED] ?? []).includes(shipped) && !(settings[BUNDLED_REMOVED] ?? []).includes(id)
          : legacy ? explicitIds.has(runtimeId) || !legacy.directoryNames.some(n => (settings.disabledExtensions ?? []).includes(n))
          : (settings[BUNDLED_ENABLED] ?? []).includes(runtimeId);
        entry.legacyDisabled = !wasEnabled || (settings[PLUGIN_DISABLED] ?? []).includes(runtimeId) ||
          (settings['ashub.features.disabled'] ?? []).includes('plugin-' + runtimeId);
      }
      if (ambiguous || entry.packageName !== id || entry.manifest?.id !== id) {
        entry.compatibilityError = ambiguous ? `Check duplicate or damaged installations: ${id}` : `Missing built-in package: ${id}`;
        entry.compatibility = {compatible:false,errors:[entry.compatibilityError]};
        entry.sessionEnabled = false;
      }
      entries.set(runtimeId, entry);
    } else if (!installed.has(id) && !(settings[BUNDLED_REMOVED] ?? []).includes(id) && fs.existsSync(path.join(dir, 'ashub-plugin.json'))) add(dir, undefined, id);
  }
  for (const entry of entries.values()) {
    if (includedPackageIds(entry).length) entry.includedApp = true;
    entry.configuredSpecs = explicitIds.get(entry.id);
    const explicit = explicitIds.has(entry.id);
    // Built-ins no longer have a user-facing switch. Never activate ambiguous legacy identities.
    if (entry.appManaged) { entry.enabled = !entry.compatibilityError; continue; }
    if (entry.bundled) { entry.enabled = (settings[BUNDLED_ENABLED] ?? []).includes(entry.id); continue; }
    entry.enabled = !(settings[PLUGIN_DISABLED] ?? []).includes(entry.id) && (explicit || !entry.directoryNames.some(n => (settings.disabledExtensions ?? []).includes(n)));
  }
  // Reject duplicate extension IDs and cycles before runtime imports anything.
  const byId = new Map<string, PluginEntry[]>();
  for (const entry of entries.values()) { const extensionId = entry.manifest?.id ?? entry.packageName; if (extensionId) byId.set(extensionId, [...(byId.get(extensionId) ?? []), entry]); }
  const fail = (entry: PluginEntry, error: string) => {
    const errors = [...new Set([...(entry.compatibility?.errors ?? []), error])];
    entry.compatibility = { compatible: false, errors }; entry.compatibilityError = errors.join('; '); entry.sessionEnabled = false;
  };
  // Only a compatibility gate: the upgraded desktop plugin owns its policy and consent.
  for (const entry of entries.values()) if ((entry.manifest?.id === 'ashub-desktop-control' || entry.packageName === 'ashub-desktop-control') &&
    (entry.manifest?.schemaVersion !== 2 || !entry.manifest.entries.application || entry.manifest.configNamespaces.includes('desktop-control'))) {
    fail(entry, 'Upgrade the Desktop Control plugin before using it; legacy desktop approval storage is not supported.');
  }
  const copies = (values: PluginEntry[]) => new Set(values.map(entry => entry.packageRoot ?? path.dirname(entry.source))).size;
  for (const duplicates of byId.values()) if (copies(duplicates) > 1) for (const entry of duplicates) fail(entry, `Duplicate plugin ID: ${entry.manifest?.id ?? entry.packageName}`);
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string, chain: string[]) => {
    if (visiting.has(id)) { for (const cycleId of chain.slice(chain.indexOf(id))) for (const entry of byId.get(cycleId) ?? []) fail(entry, 'Plugin dependency cycle'); return; }
    if (visited.has(id)) return; visiting.add(id);
    for (const dep of byId.get(id)?.[0]?.manifest?.dependencies ?? []) if (byId.has(dep.id)) visit(dep.id, [...chain, id]);
    visiting.delete(id); visited.add(id);
  };
  for (const id of byId.keys()) visit(id, []);
  // Propagate failures transitively; the finite graph reaches a fixed point.
  for (let pass = 0; pass < entries.size; pass++) {
    let changed = false;
    const dependencies = new Map([...byId].map(([id, values]) => [id, { version: values[0]!.version,
      enabled: copies(values) === 1 && values.some(entry => entry.enabled),
      compatible: values.some(entry => entry.enabled && entry.compatibility?.compatible !== false),
    }]));
    for (const entry of entries.values()) if (entry.manifest) {
      const result = pluginCompatibility(entry.manifest, { ...host, dependencies });
      for (const error of result.errors) if (!entry.compatibility?.errors.includes(error)) { fail(entry, error); changed = true; }
    }
    if (!changed) break;
  }
  return [...entries.values()];
}
// Pin once at Hub startup, never during catalog reads. Removing an obsolete
// ZIP folder later must not move a service to a different data directory.
export function pinManagedPlugins(file: string, host: PluginHostEnvironment = {}) {
  const settings = readPluginSettings(file);
  if (managedIdentityKeys.every(key => settings[key])) return;
  const pending = new Map<string, PluginEntry>();
  for (const entry of pluginCatalog(file, host)) {
    const key = identityKeys.get(entry.packageName ?? '');
    if (key && !settings[key] && entry.appManaged && !entry.compatibilityError) pending.set(key, entry);
  }
  if (pending.size) updateSettingsFile(file, data => {
    for (const [key, entry] of pending) {
      if (data[key] != null) continue;
      data[key] = entry.id;
      // First activation can follow removal of the old scheduler directory.
      // Pin its prior switch with its identity, never infer consent from absence.
      if (entry.packageName !== 'ashub-scheduled-tasks' || entry.id === bundledPluginId(entry.packageName)) continue;
      const enabled = new Set<string>(data[BUNDLED_ENABLED] ?? []);
      if (entry.legacyDisabled) enabled.delete(entry.id); else enabled.add(entry.id);
      data[BUNDLED_ENABLED] = [...enabled];
    }
    return data;
  });
}
// Only an explicit reinstall clears an uninstall marker. The application
// resources remain read-only, and a manual installation always takes priority.
export function restorableApps(file: string, catalog?: PluginEntry[], platform: string = process.platform): { id: string; name: string }[] {
  const removed: string[] = readPluginSettings(file)[BUNDLED_REMOVED] ?? [];
  const present = new Set((catalog ?? pluginCatalog(file, { platform })).flatMap(includedPackageIds));
  return removed.flatMap(id => {
    const folder = bundledApps.get(id);
    if (isAppManagedPackage(id) || !folder || present.has(id)) return [];
    try {
      const root = path.join(bundledRoot, folder);
      const manifest = readPluginManifest(root, id);
      if (!manifest) return [];
      const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      return supportsBundledPlatform(manifest, platform, pkg.os) ? [{ id, name: manifest.name ?? id }] : [];
    } catch { return []; }
  });
}
// Do not normalize unrelated entries during a reversible settings change.
function toggleFlag(values: string[] = [], id: string, present: boolean) {
  if (!present) return values.filter(value => value !== id);
  return values.includes(id) ? values : [...values, id];
}
export function setPluginEnabled(file: string, id: string, enabled: boolean, host?: PluginHostEnvironment) {
  const changes = new Map<string, { before?: string[]; affected: Set<string> }>();
  const catalog = pluginCatalog(file, host);
  const plugin = catalog.find(p => p.id === id);
  if (!plugin) throw new Error('Plugin no longer installed; refresh the list');
  if (enabled && plugin.includedApp && plugin.compatibilityError) throw new Error(plugin.compatibilityError);
  updateSettingsFile(file, data => {
    if (plugin.appManaged) throw new Error('Built into alpha; cannot toggle this plugin');
    const writeFlags = (key: string, next: string[]) => {
      const before: string[] | undefined = data[key];
      const old = new Set(before), updated = new Set(next);
      const affected = new Set([...old, ...updated].filter(value => old.has(value) !== updated.has(value)));
      if (!affected.size) return;
      changes.set(key, { before, affected });
      data[key] = next;
    };
    if (plugin.bundled) {
      writeFlags(BUNDLED_ENABLED, toggleFlag(data[BUNDLED_ENABLED], id, enabled));
      return data;
    }
    if (!enabled && plugin.includedApp) {
      const bundledIds = new Set(includedPackageIds(plugin).map(bundledPluginId));
      if (data[BUNDLED_ENABLED]) writeFlags(BUNDLED_ENABLED, data[BUNDLED_ENABLED].filter((value: string) => !bundledIds.has(value)));
    }
    const disabled = toggleFlag(data[PLUGIN_DISABLED], id, !enabled);
    if (enabled && Array.isArray(data.disabledExtensions)) {
      const removed = new Set(data.disabledExtensions.filter((n: string) => plugin.directoryNames.includes(n)));
      for (const other of catalog) {
        if (!other.enabled && other.id !== id && !disabled.includes(other.id) && other.directoryNames.some(name => removed.has(name))) {
          disabled.push(other.id);
        }
      }
      writeFlags('disabledExtensions', data.disabledExtensions.filter((n: string) => !removed.has(n)));
    }
    writeFlags(PLUGIN_DISABLED, disabled);
    return data;
  });
  return changes;
}


export class PluginConfigConflict extends Error {}
function checkPluginNamespace(file: string, id: string, namespace: unknown, host?: PluginHostEnvironment) {
  const plugin = pluginCatalog(file, host).find(p => p.id === id);
  if (!plugin) throw new Error('Plugin no longer installed; refresh the list');
  validatePluginNamespace(namespace);
  // Legacy plugins can request undeclared keys, but never provider settings.
  if (namespace === 'codex-provider' || namespace === 'anthropic-provider' || namespace.startsWith('providers.')) throw new Error('Use provider settings instead of plugin configuration');
  if (plugin.manifest?.schemaVersion === 2 && !plugin.manifest.configNamespaces.includes(namespace)) throw new Error('Plugin configuration namespace is not declared');
  if (plugin.compatibility?.compatible === false) throw new Error('Plugin manifest or host compatibility is invalid');
  return { namespace, schema: plugin.manifest?.configSchema?.[namespace] };
}
const configRevision = (value: unknown) => createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex');
const configObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function getPluginConfig(file: string, id: string, key: unknown, host?: PluginHostEnvironment) {
  const { namespace } = checkPluginNamespace(file, id, key, host);
  const data = readPluginSettings(file);
  const value = Object.hasOwn(data, namespace) ? data[namespace] : undefined;
  if (value !== undefined && !configObject(value)) throw new Error('Existing plugin configuration is not a JSON object');
  return { namespace, config: value ?? {}, revision: configRevision(value) };
}
export function savePluginConfig(file: string, id: string, key: unknown, config: unknown, revision: unknown, host?: PluginHostEnvironment) {
  const { namespace, schema } = checkPluginNamespace(file, id, key, host);
  if (!configObject(config)) throw new Error('Plugin configuration must be a JSON object');
  if (schema) validatePluginConfig(schema, config, namespace);
  if (typeof revision !== 'string') throw new Error('Load the plugin configuration before saving');
  updateSettingsFile(file, data => {
    const previous = Object.hasOwn(data, namespace) ? data[namespace] : undefined;
    if (configRevision(previous) !== revision) throw new PluginConfigConflict('Configuration changed elsewhere; reload it before saving');
    data[namespace] = config;
    return data;
  });
  return { namespace, config, revision: configRevision(config) };
}
