import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AgentShellCore } from 'agent-sh';
import { CONFIG_DIR } from 'agent-sh/settings';
import { isExternalConversationKind, type BridgeFactory, type SessionKind } from './bridges/types.js';
import { updateSettingsFile } from './settings-store.js';

export const INTEGRATIONS_DISABLED = 'ashub.integrations.disabled';
// Internal identity of an enable cycle, not a separate preference or a project grant.
export const INTEGRATION_GENERATIONS = 'ashub.integrations.generations';
export class BackendUnavailable extends Error {}
// Reserved historical identities, not implementations. Without these, an old
// provider could become a settings-only provider or be silently backfilled.
const legacyProviders = new Map([['gemini', ['gemini-4-hydrogen', 'gemini-4-neon']]]);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'builtin-plugins');
export interface IntegrationModel {
  id: string; modalities?: ('text' | 'image')[]; reasoning?: boolean; contextWindow?: number; reasoningLevels?: string[];
}
interface Provider { id: string; models: IntegrationModel[]; reasoningFormat?: 'effort' }
export interface ConversationBackendInfo { kind: SessionKind; label: string; providerLabel: string; switchFromAgent: boolean; defaultTitle?: string }
export type ProjectTaskProfile = 'inline-review';
export interface ProjectBackendInfo {
  id: string;
  label: string;
  taskProfile: ProjectTaskProfile;
}
export type ProjectWorkerBackend = ProjectBackendInfo & { kind: SessionKind; availabilityKey?: string };
export interface ConversationBackend extends ConversationBackendInfo {
  makeBridge: BridgeFactory;
  project?: ProjectBackendInfo & { availabilityKey?: string };
}
export interface DesktopIntegrations {
  backends: readonly ConversationBackend[];
  active(id: string): boolean;
  setEnabled(file: string, id: string, enabled: boolean, changed: (kind: SessionKind) => void, signal: AbortSignal): Promise<boolean>;
}
interface Descriptor {
  id: string; name: string; provider?: Provider; desktop?: boolean;
  description: string;
}
type IntegrationContext = ReturnType<AgentShellCore['extensionContext']>;
type ProviderRegistration = Parameters<NonNullable<IntegrationContext['agent']>['providers']['register']>[0];
export interface ToolCallCodec {
  /** Undefined uses the default decoder; null skips an unassignable fragment. */
  decode(chunk: unknown, pending: ReadonlyArray<{ id: string }>, baseURL?: string): { index: number; metadata?: unknown } | null | undefined;
  encode(call: unknown, baseURL?: string): Record<string, unknown> | undefined;
}
export interface IntegrationModule {
  createProvider?(provider: Provider): ProviderRegistration;
  toolCallCodec?: ToolCallCodec;
  createBackend?(resolveProxy: (url: string) => Promise<string> | undefined): ConversationBackend;
}
const providerIdPattern = /^[a-z][a-z0-9-]*$/;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function isProvider(value: unknown): value is Provider {
  return isRecord(value) && typeof value.id === 'string' && providerIdPattern.test(value.id)
    && (value.reasoningFormat === undefined || value.reasoningFormat === 'effort')
    && Array.isArray(value.models) && value.models.every(model => isRecord(model)
      && typeof model.id === 'string' && !!model.id.trim()
      && (model.modalities === undefined || (Array.isArray(model.modalities) && model.modalities.every(m => m === 'text' || m === 'image')))
      && (model.reasoning === undefined || typeof model.reasoning === 'boolean')
      && (model.contextWindow === undefined || (Number.isSafeInteger(model.contextWindow) && Number(model.contextWindow) > 0))
      && (model.reasoningLevels === undefined || (Array.isArray(model.reasoningLevels) && model.reasoningLevels.every(level => typeof level === 'string'))));
}
type Installed = Descriptor & { entry: string; providerId?: string };
const failures = new Map<string, string>();
// Failures are latched for this launch. The model cache uses this revision so
// it never lists a provider after its first initialization attempt has failed.
export function integrationAvailabilityRevision() { return failures.size; }
function markUnavailable(id: string, reason: 'Manifest' | 'Startup') {
  if (failures.has(id)) return;
  failures.set(id, `plugins.integration${reason}Error`);
  // Do not include manifest text, module error messages, or credentials in logs or UI.
  console.warn(`[integrations] ${id}: ${reason.toLowerCase()} failed; unavailable until alpha restarts.`);
}
function disabledIds(settings: Record<string, unknown>): string[] {
  const value = settings[INTEGRATIONS_DISABLED];
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every(id => typeof id === 'string')) {
    throw new Error(`Invalid ${INTEGRATIONS_DISABLED} in settings.json`);
  }
  return value;
}
function readPreferences(file: string): Record<string, unknown> {
  let settings: unknown;
  try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    if (error instanceof SyntaxError) throw new SyntaxError('Invalid JSON in settings.json');
    throw error;
  }
  if (!isRecord(settings)) throw new Error('Invalid settings object');
  return settings;
}
let installed: Installed[] | undefined;
function discover() {
  if (installed) return installed;
  let dirs: fs.Dirent[];
  try { dirs = fs.readdirSync(root, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('[integrations] Could not read optional integration directory.');
    return installed = [];
  }
  installed = dirs.filter(e => e.isDirectory() && providerIdPattern.test(e.name)).sort((a,b) => a.name.localeCompare(b.name)).map(({ name: id }) => {
    const dir = path.join(root, id), entry = path.join(dir, 'integration.js');
    const manifest = path.join(dir, 'assets', 'integration.json');
    // Source-mode test harnesses have .ts modules, and no compiled files.
    const hasEntry = fs.existsSync(entry) || fs.existsSync(path.join(dir, 'integration.ts'));
    // A partially installed directory is a fault, not an absent integration.
    let providerId: string | undefined;
    try {
      const d: unknown = JSON.parse(fs.readFileSync(manifest, 'utf8'));
      if (isRecord(d) && isRecord(d.provider) && typeof d.provider.id === 'string' && providerIdPattern.test(d.provider.id)) providerId = d.provider.id;
      if (!hasEntry || !isRecord(d) || typeof d.name !== 'string' || !d.name.trim() || typeof d.description !== 'string'
        || (d.desktop !== undefined && typeof d.desktop !== 'boolean') || (d.provider !== undefined && !isProvider(d.provider))
        || (!d.provider && !d.desktop)) throw new Error('Invalid integration descriptor');
      return { id, entry, name: d.name, description: d.description, provider: d.provider, providerId, desktop: d.desktop };
    } catch {
      markUnavailable(id, 'Manifest');
      return { id, entry, name: id, description: '', providerId };
    }
  });
  return installed;
}
// An unreadable policy is not an empty policy. Latch the failure until
// restart so no optional integration is enabled by a later partial repair.
let launchDisabled: Set<string> | null | undefined;
export function initializeIntegrations() {
  if (launchDisabled !== undefined) return;
  try {
    const settings = readPreferences(path.join(CONFIG_DIR, 'settings.json'));
    launchDisabled = new Set(disabledIds(settings));
  } catch {
    launchDisabled = null;
    console.warn('[integrations] Could not read optional integration preferences from settings.json; all optional integrations are disabled until the file is repaired and alpha is restarted.');
  }
}
function enabledAtLaunch(id: string) {
  initializeIntegrations();
  return launchDisabled?.has(id) === false;
}
function availableAtLaunch(id: string) { return enabledAtLaunch(id) && !failures.has(id); }
export function integrationProviders() {
  return discover().flatMap(d => d.provider && availableAtLaunch(d.id) ? [d.provider] : []);
}
export function optionalProvider(id: string | undefined) { return integrationProviders().find(p => p.id === id); }
export function allowsProvider(id: string): boolean {
  return !(legacyProviders.has(id) || discover().some(d => d.providerId === id)) || !!optionalProvider(id);
}
export function reservedProvider(model?: string): string | undefined {
  if (!model) return undefined;
  for (const d of discover()) if (d.provider?.models.some(m => m.id === model)) return d.provider.id;
  for (const [id, models] of legacyProviders) if (models.includes(model)) return id;
  return undefined;
}
const modules = new Map<string, Promise<IntegrationModule>>();
function load(entry: string): Promise<IntegrationModule> {
  let pending = modules.get(entry);
  if (!pending) { pending = import(pathToFileURL(entry).href); modules.set(entry, pending); }
  return pending;
}
export async function configureIntegrationProviders(ctx: IntegrationContext) {
  for (const d of discover()) if (d.provider && availableAtLaunch(d.id)) {
    try {
      const plugin = await load(d.entry);
      if (!availableAtLaunch(d.id)) continue;
      // The integration supplies only its own registration, not a mutable kernel context.
      const registration = plugin.createProvider!(d.provider);
      if (registration.id !== d.provider.id || !ctx.agent) throw new Error('Unexpected provider registration');
      const registry = plugin.toolCallCodec && (ctx.call('llm:get-client') as { toolCallCodecs?: Map<string, ToolCallCodec> } | undefined)?.toolCallCodecs;
      if (plugin.toolCallCodec && !registry) throw new Error('Provider tool-call compatibility hook unavailable');
      ctx.agent.providers.register(registration);
      if (registry && plugin.toolCallCodec) registry.set(registration.id, plugin.toolCallCodec);
    } catch {
      markUnavailable(d.id, 'Startup');
    }
  }
}
const pluginId = (d: Installed) => d.providerId ? `builtin:provider:${d.providerId}` : `builtin:integration:${d.id}`;
const generation = (value: unknown) => value === undefined ? 'initial' :
  typeof value === 'string' && /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i.test(value) ? value : randomUUID();

function saveEnabled(file: string, d: Installed, enabled: boolean, liveChanged = false) {
  let key = 'initial';
  updateSettingsFile(file, data => {
    const disabled = new Set(disabledIds(data));
    if (d.desktop) {
      const previous = data[INTEGRATION_GENERATIONS];
      const generations = isRecord(previous) ? previous : {};
      if (liveChanged || disabled.has(d.id) === enabled) {
        key = randomUUID();
        data[INTEGRATION_GENERATIONS] = { ...generations, [d.id]: key };
      } else key = generation(generations[d.id]);
    }
    if (enabled) disabled.delete(d.id); else disabled.add(d.id);
    data[INTEGRATIONS_DISABLED] = [...disabled];
    return data;
  });
  return key;
}

/** Only Electron supplies this registry. Loading a descriptor does not start a CLI or contact a provider. */
export async function createDesktopIntegrations(resolveProxy: (url: string) => Promise<string> | undefined): Promise<DesktopIntegrations> {
  const active = new Map<string, ConversationBackend>();
  const prepare = async (d: Installed) => {
    try {
      const backend = (await load(d.entry)).createBackend!(resolveProxy);
      if (!backend || !isExternalConversationKind(backend.kind) || typeof backend.makeBridge !== 'function' ||
          !backend.label?.trim() || !backend.providerLabel?.trim() || typeof backend.switchFromAgent !== 'boolean' ||
          (backend.project && (backend.project.taskProfile !== 'inline-review' || !backend.project.id?.trim() || !backend.project.label?.trim())) ||
          [...active].some(([id, other]) => id !== d.id && (other.kind === backend.kind ||
            (backend.project && other.project?.id === backend.project.id)))) throw Error();
      return backend;
    } catch {
      markUnavailable(d.id, 'Startup');
      throw new BackendUnavailable('Desktop integration could not be loaded.');
    }
  };
  const register = (id: string, backend: ConversationBackend, key: string) => active.set(id,
    backend.project ? { ...backend, project: { ...backend.project, availabilityKey: key } } : backend);
  initializeIntegrations();
  // Recreating the desktop Hub must read the last committed switch AND epoch,
  // not reuse the process's original kernel-provider snapshot.
  let policy: Set<string> | undefined;
  let generations: Record<string, unknown> = {};
  if (launchDisabled !== null) try {
    const saved = readPreferences(path.join(CONFIG_DIR, 'settings.json'));
    policy = new Set(disabledIds(saved));
    if (isRecord(saved[INTEGRATION_GENERATIONS])) generations = saved[INTEGRATION_GENERATIONS];
  } catch { /* Unknown settings: keep disabled until the next clean launch. */ }
  for (const d of discover()) if (d.desktop && policy && !policy.has(d.id) && !failures.has(d.id)) {
    try { register(d.id, await prepare(d), generation(generations[d.id])); } catch { /* Already diagnosed; siblings remain available. */ }
  }
  let pending = Promise.resolve();
  return {
    get backends() { return [...active.values()]; },
    active: id => active.has(id),
    async setEnabled(file, id, enabled, changed, signal) {
      const d = discover().find(entry => entry.desktop && pluginId(entry) === id);
      if (!d) return false;
      const update = pending.then(async () => {
        signal.throwIfAborted();
        const current = active.get(d.id);
        if (enabled && (!policy || failures.has(d.id))) throw new BackendUnavailable('Desktop integration unavailable. Check its installation and restart alpha.');
        const next = enabled ? current ?? await prepare(d) : undefined;
        signal.throwIfAborted();
        // No await between the successful settings transaction and publication. An older
        // save cannot republish a disabled backend or invalidate an unrelated backend.
        const key = saveEnabled(file, d, enabled, next !== current);
        if (next !== current) {
          if (next) register(d.id, next, key); else active.delete(d.id);
          changed((next ?? current)!.kind);
        }
      });
      pending = update.catch(() => {});
      await update;
      return true;
    },
  };
}
/** Snapshot for embedders that do not use desktop live settings. */
export async function desktopConversationBackends(resolveProxy: (url: string) => Promise<string> | undefined) {
  return [...(await createDesktopIntegrations(resolveProxy)).backends];
}
export function integrationPluginCatalog(file: string, desktop?: DesktopIntegrations) {
  const desired = new Set(disabledIds(readPreferences(file)));
  return discover().map(d => ({
    id: pluginId(d), name: d.name, source: 'alpha', builtin: true as const, optional: true as const,
    enabled: !desired.has(d.id), restartRequired: !desired.has(d.id) !== (desktop && d.desktop ? desktop.active(d.id) : enabledAtLaunch(d.id)), description: d.description,
    ...(d.provider ? { providerId: d.provider.id, configNamespace: `providers.${d.provider.id}` } : {}),
    ...(failures.has(d.id) ? { compatibilityError: failures.get(d.id) } : {}),
  }));
}
export function setIntegrationEnabled(file: string, id: string, enabled: boolean): boolean {
  const d = discover().find(d => pluginId(d) === id);
  if (!d) return false;
  initializeIntegrations();
  saveEnabled(file, d, enabled);
  return true;
}
