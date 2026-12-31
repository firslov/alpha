import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { AgentShellCore, LlmClient } from 'agent-sh';
import { isExternalConversationKind, type BridgeFactory, type SessionKind } from './bridges/types.js';
import { ACP_CATALOG_TIMEOUT_MS, AcpStartupError } from './bridges/acp.js';

export class BackendUnavailable extends Error {}
// Reserved historical identities, not implementations. Without these, an old
// provider could become a settings-only provider or be silently backfilled.
const legacyProviders = new Map([['gemini', ['gemini-4-hydrogen', 'gemini-4-neon']], ['antigravity', ['antigravity-auto']]]);
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), 'builtin-plugins');
export interface IntegrationModel {
  id: string; modalities?: ('text' | 'image')[]; reasoning?: boolean; contextWindow?: number; reasoningLevels?: string[]; current?: true;
}
interface Provider {
  id: string; models: IntegrationModel[]; reasoningFormat?: 'effort'; transport?: 'acp'; defaultModel?: string;
  unavailable?: true; unavailableCode?: AcpStartupError['code']; unavailableReason?: string;
  /** Display only. Never advertise stale IDs as selectable models. */
  cachedModelIds?: string[];
}
export interface LocalModelRequest {
  /** Stable only for the current kernel run, including its tool follow-ups. */
  run: object;
  /** Main interactive requests only. Never key a process by a public session ID.
   * The wire-only dynamic prefix is absent from the next history snapshot. */
  conversation?: {
    scope: AbortSignal; dynamicPrefix: number; integration?: AbortSignal; autoCompacted?: boolean;
    /** Assignment history is projected afresh between turns, not between tool receipts. */
    noReuse?: boolean;
    /** Only the host's visible, lossless conversation_history can resolve references. */
    canRecall?: boolean;
    /** Close-time fallback, deduplicated against the kernel's consumed usage group. */
    settleUsage?: (usage: LocalModelChunk['usage'], group: object) => void;
  };
  /** Revoke a pending kernel tool when the upstream cancels or disconnects. */
  interruptTools?: (cause: 'wait' | 'tool' | 'disconnect') => void;
  model: string;
  effort?: string;
  /** Shared child preset when discovery was unavailable; only if offered. */
  preferredEffort?: string;
  maxTokens?: number;
  messages: Parameters<LlmClient['stream']>[0]['messages'];
  /** Actual kernel results in assistant call order, before the wire projection drops isError. */
  receipts?: { name: string; isError: boolean }[];
  tools?: Parameters<LlmClient['stream']>[0]['tools'];
  signal: AbortSignal;
  sessionId?: string;
  resolveProxy?: (url: string) => Promise<string> | undefined;
}
export interface LocalModelChunk {
  /** In-process identity for a metered group spanning kernel tool pauses.
   * Include it on the usage chunk: totals are for accounting, not context calibration. */
  usageGroup?: object;
  choices: { index: number; delta: { content?: string; reasoning_content?: string; tool_calls?: unknown[] }; finish_reason?: string }[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number;
    prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
    completion_tokens_details?: { reasoning_tokens: number } };
}
export interface ConversationBackendInfo { kind: SessionKind; label: string; providerLabel: string; switchFromAgent: boolean; defaultTitle?: string }
export interface ConversationBackend extends ConversationBackendInfo {
  makeBridge: BridgeFactory;
}
export interface DesktopIntegrations {
  readQuota?(provider: string, signal: AbortSignal): Promise<Record<string, unknown>>;
  readonly backends: readonly ConversationBackend[];
}
interface Descriptor {
  id: string; name: string; provider?: Provider; desktop?: boolean;
}
type IntegrationContext = ReturnType<AgentShellCore['extensionContext']>;
type ProviderRegistration = Parameters<NonNullable<IntegrationContext['agent']>['providers']['register']>[0];
export interface ToolCallCodec {
  /** Undefined uses the default decoder; null skips an unassignable fragment. */
  decode(chunk: unknown, pending: ReadonlyArray<{ id: string }>, baseURL?: string): { index: number; metadata?: unknown } | null | undefined;
  encode(call: unknown, baseURL?: string): Record<string, unknown> | undefined;
}
export interface IntegrationModule {
  readModels?(resolveProxy: NonNullable<LocalModelRequest['resolveProxy']>, signal: AbortSignal): Promise<IntegrationModel[]>;
  readQuota?(resolveProxy: NonNullable<LocalModelRequest['resolveProxy']>, signal: AbortSignal): Promise<Record<string, unknown>>;
  createProvider?(provider: Provider): ProviderRegistration;
  streamModel?(request: LocalModelRequest): AsyncIterable<LocalModelChunk>;
  toolCallCodec?: ToolCallCodec;
  createBackend?(resolveProxy: (url: string) => Promise<string> | undefined): ConversationBackend;
}
const providerIdPattern = /^[a-z][a-z0-9-]*$/;
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function isProvider(value: unknown): value is Provider {
  return isRecord(value) && typeof value.id === 'string' && providerIdPattern.test(value.id)
    && (value.reasoningFormat === undefined || value.reasoningFormat === 'effort')
    && (value.transport === undefined || value.transport === 'acp')
    && Array.isArray(value.models) && value.models.every(model => isRecord(model)
      && typeof model.id === 'string' && !!model.id.trim()
      && (model.modalities === undefined || (Array.isArray(model.modalities) && model.modalities.every(m => m === 'text' || m === 'image')))
      && (model.reasoning === undefined || typeof model.reasoning === 'boolean')
      && (model.contextWindow === undefined || (Number.isSafeInteger(model.contextWindow) && Number(model.contextWindow) > 0))
      && (model.reasoningLevels === undefined || (Array.isArray(model.reasoningLevels) && model.reasoningLevels.every(level => typeof level === 'string'))));
}
type Installed = Descriptor & { entry: string; providerId?: string; restoreModels?: IntegrationModel[] };
const failures = new Set<string>();
// Failures are latched for this launch. The model cache uses this revision so
// it never lists a provider after its first initialization attempt has failed.
let liveRevision = 0;
export function integrationAvailabilityRevision() { return failures.size + liveRevision; }
function markUnavailable(id: string, reason: 'Manifest' | 'Startup') {
  if (failures.has(id)) return;
  failures.add(id);
  // Do not include manifest text, module error messages, or credentials in logs.
  console.warn(`[integrations] ${id}: ${reason.toLowerCase()} failed; unavailable until alpha restarts.`);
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
      if (!hasEntry || !isRecord(d) || typeof d.name !== 'string' || !d.name.trim()
        || (d.desktop !== undefined && typeof d.desktop !== 'boolean') || (d.provider !== undefined && !isProvider(d.provider))
        || (!d.provider && !d.desktop)) throw new Error('Invalid integration descriptor');
      const provider = d.provider as Provider | undefined;
      const restoreModels = provider?.transport === 'acp' ? provider.models : undefined;
      if (provider && restoreModels) provider.models = [];
      return { id, entry, name: d.name, provider, restoreModels, providerId, desktop: d.desktop };
    } catch {
      markUnavailable(id, 'Manifest');
      return { id, entry, name: id, providerId };
    }
  });
  return installed;
}
// The desktop registry owns local model lookups and parked sessions. Replacing
// it must not publish stale results or reuse a previous Hub's proxy resolver.
const live = new Map<string, {
  scope: AbortController; resolveProxy: NonNullable<LocalModelRequest['resolveProxy']>;
  catalog?: Provider; expires?: number; pending?: Promise<void>;
}>();
export function localModelsRefreshAt() {
  return live.size ? Math.min(...Array.from(live.values(), runtime => runtime.expires ?? 0)) : undefined;
}
// A single on-demand CLI lookup serves all sessions.
export async function refreshLocalModels(provider?: string, retry = false) {
  for (const d of discover()) {
    const initial = d.provider, runtime = live.get(d.id);
    if (initial?.transport !== 'acp' || (provider && initial.id !== provider) || !runtime || failures.has(d.id)) continue;
    if (!retry && (runtime.expires ?? 0) > Date.now()) continue;
    runtime.pending ??= (async () => {
      const signal = AbortSignal.any([runtime.scope.signal, AbortSignal.timeout(ACP_CATALOG_TIMEOUT_MS)]);
      let models: IntegrationModel[] = [];
      let failure: AcpStartupError | undefined;
      try {
        const plugin = await load(d.entry);
        signal.throwIfAborted();
        if (!plugin.readModels) throw new AcpStartupError('catalog');
        models = await plugin.readModels(runtime.resolveProxy, signal);
        if (!models.length) throw new AcpStartupError('catalog_empty');
        // Only enrich IDs actually reported by this account. A CLI-reported
        // window wins over the descriptor, including a smaller context limit.
        for (const model of models) {
          const fallback = d.restoreModels?.find(m => m.id === model.id)?.contextWindow;
          if (fallback && !model.contextWindow) model.contextWindow = fallback;
        }
      } catch (error) {
        failure = error instanceof AcpStartupError ? error : new AcpStartupError('catalog');
      }
      if (runtime.scope.signal.aborted) return;
      if (signal.aborted) failure = new AcpStartupError('catalog', true);
      // Limit fallback to transient discovery failures within this desktop
      // registry. Authentication changes and authoritative empty lists clear it.
      const previous = runtime.catalog;
      const cachedModelIds = failure && (failure.code.endsWith('_timeout') ||
        ['catalog', 'initialize', 'session_new'].includes(failure.code))
        ? previous?.cachedModelIds ?? previous?.models.map(m => m.id) : undefined;
      const catalog: Provider = failure
        ? { ...initial, models: [], unavailable: true, unavailableCode: failure.code, unavailableReason: failure.message,
            ...(cachedModelIds?.length && {cachedModelIds}) }
        : { ...initial, models, defaultModel: models.find(m => m.current)?.id };
      if (JSON.stringify(runtime.catalog) !== JSON.stringify(catalog)) {
        runtime.catalog = catalog;
        liveRevision++;
      }
      runtime.expires = Date.now() + (catalog.unavailable ? 30_000 : 300_000);
    })().finally(() => { runtime.pending = undefined; });
    await runtime.pending;
  }
}
export function localProvider(id?: string) {
  return !!id && discover().some(d => d.providerId === id && d.provider?.transport === 'acp');
}
export function integrationProviders() {
  return discover().flatMap(d => {
    if (!d.provider || failures.has(d.id)) return [];
    return [live.get(d.id)?.catalog ?? d.provider];
  });
}
export function optionalProvider(id: string | undefined) { return integrationProviders().find(p => p.id === id); }
export function allowsProvider(id: string): boolean {
  return !(legacyProviders.has(id) || discover().some(d => d.providerId === id)) || !!optionalProvider(id);
}
export function reservedProvider(model?: string): string | undefined {
  if (!model) return undefined;
  if (model.startsWith('antigravity/')) return 'antigravity';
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
// The kernel expects an endpoint and a non-empty key. The scheme deliberately
// isn't HTTP: even an unbound SDK client cannot send these requests to a vendor.
export const localEndpoint = (id: string) => `acp://${id}`;
export async function* streamLocalModel(id: string, request: LocalModelRequest) {
  const d = discover().find(d => d.providerId === id && d.provider?.transport === 'acp');
  if (!d || failures.has(d.id)) throw Error(`Model provider "${id}" unavailable`);
  const runtime = live.get(d.id);
  const signal = runtime ? AbortSignal.any([request.signal, runtime.scope.signal]) : request.signal;
  const plugin = await load(d.entry);
  signal.throwIfAborted();
  if (!plugin.streamModel || failures.has(d.id)) throw Error(`Model provider "${id}" unavailable`);
  const conversation = request.conversation && { ...request.conversation, integration: runtime?.scope.signal };
  yield* plugin.streamModel({ ...request, signal, conversation, resolveProxy: runtime?.resolveProxy });
}
export async function configureIntegrationProviders(ctx: IntegrationContext) {
  for (const d of discover()) if (d.provider && !failures.has(d.id)) {
    try {
      if (d.provider.transport === 'acp') {
        // Register only the inert descriptor; do not start the CLI here.
        const { id, models } = d.provider;
        ctx.agent?.providers.register({ id, noAuth: true, apiKey: 'acp', baseURL: localEndpoint(id),
          get models() {
            const available = live.get(d.id)?.catalog?.models ?? [];
            // Descriptor IDs are restore-only and never part of public discovery.
            const catalog = [...available, ...(d.restoreModels ?? models).filter(m => !available.some(a => a.id === m.id))];
            // Keep a removed active model pinned in the kernel only. Otherwise
            // provider refresh could switch to an unrelated global default.
            const active = ctx.call('agent:get-model') as { provider?: string; model?: string } | undefined;
            return active?.provider === id && active.model && !catalog.some(m => m.id === active.model)
              ? [...catalog, { id: active.model }] : catalog;
          },
        });
        continue;
      }
      const plugin = await load(d.entry);
      if (failures.has(d.id)) continue;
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

/** Only Electron supplies this registry. Loading a descriptor does not start a CLI or contact a provider. */
export async function createDesktopIntegrations(resolveProxy: (url: string) => Promise<string> | undefined): Promise<DesktopIntegrations> {
  const backends: ConversationBackend[] = [];
  for (const d of discover()) if (d.desktop && !failures.has(d.id)) {
    try {
      const backend = (await load(d.entry)).createBackend!(resolveProxy);
      if (!backend || !isExternalConversationKind(backend.kind) || typeof backend.makeBridge !== 'function' ||
          !backend.label?.trim() || !backend.providerLabel?.trim() || typeof backend.switchFromAgent !== 'boolean' ||
          backends.some(other => other.kind === backend.kind)) throw Error();
      backends.push(backend);
    } catch {
      markUnavailable(d.id, 'Startup');
    }
    if (d.provider?.transport !== 'acp') continue;
    const prior = live.get(d.id);
    if (failures.has(d.id)) live.delete(d.id);
    else live.set(d.id, { scope: new AbortController(), resolveProxy });
    liveRevision++;
    prior?.scope.abort(new Error(`${d.name} integration changed`));
  }
  return {
    backends,
    async readQuota(provider, signal) {
      const d = discover().find(entry => entry.providerId === provider && entry.provider?.transport === 'acp');
      const runtime = d && live.get(d.id);
      if (!d || !runtime || failures.has(d.id)) return { is_available: false };
      const scope = AbortSignal.any([signal, runtime.scope.signal]);
      const plugin = await load(d.entry);
      scope.throwIfAborted();
      if (!plugin.readQuota) return { is_available: false };
      const result = await plugin.readQuota(runtime.resolveProxy, scope);
      scope.throwIfAborted();
      return result;
    },
  };
}
/** Backend snapshot for embedders. */
export async function desktopConversationBackends(resolveProxy: (url: string) => Promise<string> | undefined) {
  return [...(await createDesktopIntegrations(resolveProxy)).backends];
}
