import { registerNetworkEndpoint, withNetworkSession } from "../network-policy.js";
import * as fs from "node:fs";
import * as os from "node:os";
import { createHash } from "node:crypto";
import { codexModels } from "./reasoning.js";
import { activeCodexProfile, readCodexProfile, validCodexProfile } from './codex-profile.js';
import * as path from "node:path";
import { getSettings } from "agent-sh/settings";
import { BUILTIN_EXTENSIONS } from "agent-sh/extensions";
import type { AgentShellCore } from "agent-sh";
import { observeCodexUsage, type CodexUsage } from "./codex-usage.js";
import type { RequestDiagnostic } from "../request-diagnostics.js";
import { CODEX_HEADERS_TIMEOUT_MS, registerCodexEndpoint } from "./codex-retry.js";

type Context = ReturnType<AgentShellCore["extensionContext"]>;

/** Only return readiness, never credentials, to the hub or renderer. */
export function codexStatus(profile?: string, login = readCodexProfile(profile)) {
  const settings = getSettings();
  const config = (settings as unknown as Record<string, unknown>)["codex-provider"] as { providerId?: string } | undefined;
  const providerId = config?.providerId || "codex";
  return { configured: !!login?.renewable, providerId };
}

/** Internal invalidation key: no tokens or account identifiers leave the host. */
export function codexCatalogVersion(profile = activeCodexProfile()): string {
  const login = readCodexProfile(profile);
  const status = codexStatus(profile, login);
  let account = "", cache = "";
  if (status.configured && login) account = createHash('sha256').update(login.accountId).digest('hex');
  try { const s = fs.statSync(path.join(os.homedir(), ".codex", "models_cache.json")); cache = `${s.mtimeMs}:${s.ctimeMs}:${s.size}:${s.ino}`; } catch {}
  return JSON.stringify([status, account, cache, profile]);
}

// One lightweight poll for all sessions, including atomic cache/auth replacements
// on Windows. Token rotation alone does not invalidate models or restart proxies.
const catalogHosts = new Set<CodexProviderHost>();
let catalogTimer: ReturnType<typeof setInterval> | undefined;
function observeCatalog(host: CodexProviderHost): () => void {
  catalogHosts.add(host);
  if (!catalogTimer) {
    catalogTimer = setInterval(() => {
      const active = activeCodexProfile();
      const versions = new Map<string, string>();
      for (const h of catalogHosts) {
        const profile = h.profile ?? active;
        if (!versions.has(profile)) versions.set(profile, codexCatalogVersion(profile));
        if (h.catalogChanged(versions.get(profile)!)) void h.sync().catch(() => { /* The next request reports errors. */ });
      }
    }, 2000);
    catalogTimer.unref?.();
  }
  return () => { catalogHosts.delete(host); if (!catalogHosts.size) { clearInterval(catalogTimer); catalogTimer = undefined; } };
}

/** Give the upstream built-in a real per-session lifetime and stable commands.
 * Re-activate when another session signs in/out; each session owns its proxy.
 */
export class CodexProviderHost {
  private closed = false;
  private stopObserving?: () => void;
  private catalogVersion = "";
  private refreshCatalog?: () => void;
  private signature = "";
  private lastRegisteredId?: string;

  get lastRegisteredProviderId(): string | undefined { return this.lastRegisteredId; }
  private pending: Promise<void> | null = null;
  private dispose: (() => void) | null = null;
  private commands = new Map<string, (args: string) => void | Promise<void>>();

  constructor(private ctx: Context, private onUsage?: (usage: CodexUsage) => void,
    private onRequest?: (event: RequestDiagnostic) => void, private selected?: string) {}

  get profile() { return this.selected; }
  catalogChanged(version: string) { return this.catalogVersion !== version; }

  async switchProfile(name: string): Promise<void> {
    if (this.closed || !validCodexProfile(name) || !codexStatus(name).configured)
      throw Error('Codex profile is invalid or not signed in.');
    const prior = this.selected;
    this.selected = name;
    // The proxy pins an account, not just a profile name. Explicitly
    // reselecting after a replacement must renew that binding too.
    if (prior === name) this.signature = "";
    try {
      await this.sync();
      if (this.closed || !codexStatus(name).configured) throw Error('Codex profile unavailable.');
      this.ctx.bus.emit('ui:info', {message: `Using Codex profile "${name}" for this session. Existing conversation history is retained.`});
    } catch (error) {
      this.selected = prior;
      await this.sync();
      throw error;
    }
  }

  sync(): Promise<void> {
    if (this.closed) return Promise.resolve();
    this.stopObserving ??= observeCatalog(this);
    if (this.pending) return this.pending.then(() => this.sync());
    const profile = this.selected ?? activeCodexProfile();
    const status = codexStatus(profile);
    const signature = JSON.stringify([profile, status, (getSettings() as unknown as Record<string, unknown>)["codex-provider"]]);
    if (signature === this.signature) {
      this.refreshCatalog?.();
      const version = codexCatalogVersion(profile);
      if (version !== this.catalogVersion) {
        this.catalogVersion = version;
        this.ctx.bus.emit("agent:providers:changed", {});
      }
      return Promise.resolve();
    }
    // Capture the first usable selection, including the implicit default. The
    // CLI selector is for new sessions, not a live redirect for old messages.
    if (status.configured) this.selected ??= profile;
    const work = this.activate(signature, this.selected);
    this.pending = work;
    return work.finally(() => { if (this.pending === work) this.pending = null; });
  }

  private async activate(signature: string, profile?: string): Promise<void> {
    // Once the old activation is released, its signature is no longer valid,
    // including when loading the replacement fails and settings are reverted.
    const active = this.ctx.call("agent:get-model") as { provider?: string; model?: string } | undefined;
    this.signature = "";
    this.refreshCatalog = undefined;
    this.dispose?.();
    this.dispose = null;
    this.commands.clear();
    if (this.closed) return;
    const builtin = BUILTIN_EXTENSIONS.find(ext => ext.name === "codex-provider");
    if (!builtin) throw new Error("Kernel is missing the Codex provider");
    const activate = await builtin.load();
    if (this.closed) return;
    let disposed = false;
    const cleanups: Array<() => void> = [];
    const dispose = () => {
      disposed = true;
      // The upstream proxy is assigned asynchronously. Re-running its closer
      // also handles login completing after the session was closed.
      for (const cleanup of cleanups) {
        try { cleanup(); } catch { /* Continue releasing other resources. */ }
      }
    };
    this.dispose = dispose;
    const agent = this.ctx.agent;
    if (!agent) return;
    const id = this.ctx.call("session:current-id");
    const sessionId = typeof id === "string" && id ? id : undefined;
    if (sessionId) {
      const config = this.ctx.getExtensionSettings("codex-provider", {
        upstreamURL: "https://chatgpt.com/backend-api/codex/responses",
      });
      cleanups.push(registerNetworkEndpoint(config.upstreamURL, sessionId));
      if (this.onUsage || this.onRequest) cleanups.push(observeCodexUsage(config.upstreamURL, sessionId, this.onUsage ?? (() => {}), this.onRequest));
    }
    const context = {
      ...this.ctx,
      // The extension pins the selected store and account for the lifetime of
      // this proxy. Never change the process-wide active.json from a session.
      call: (name: string, ...args: unknown[]) => name === 'config:get-app-config'
        // Keep login/status commands usable after logout. Signed-out stores
        // have no proxy; AshBridge separately rejects an unavailable restore.
        ? { profile, allowSignedOutProfile: true } : this.ctx.call(name, ...args),
      getExtensionSettings: <T extends Record<string, unknown>>(namespace: string, defaults: T): T =>
        this.ctx.getExtensionSettings(namespace, namespace === "codex-provider"
          ? { ...defaults, headersTimeoutMs: CODEX_HEADERS_TIMEOUT_MS } : defaults),
      agent: {
        ...agent,
        providers: {
          ...agent.providers,
          register: (reg: Parameters<typeof agent.providers.register>[0]) => {
            if (disposed || this.closed) { dispose(); return () => {}; }
            let unregister = agent.providers.register(reg);
            let modelSignature = JSON.stringify(reg.models);
            this.refreshCatalog = () => {
              if (disposed || this.closed) return;
              const configured = (getSettings() as unknown as Record<string, any>)["codex-provider"]?.models;
              if (Array.isArray(configured) && configured.length) return;
              const models = codexModels().filter(m => typeof m.slug === "string" && m.visibility === "list").map(m => {
                const modalities = (Array.isArray(m.input_modalities) ? m.input_modalities.filter(v => v === "text" || v === "image") : ["text", "image"]) as Array<"text" | "image">;
                return {
                  id: m.slug as string, reasoning: true, echoReasoning: true,
                  contextWindow: typeof m.context_window === "number" && m.context_window > 0 ? m.context_window : 272000,
                  modalities: modalities.length ? modalities : undefined,
                };
              });
              // Cache writers may temporarily remove/truncate the file. Preserve
              // the last valid registration until a complete catalog is available.
              if (!models.length || JSON.stringify(models) === modelSignature) return;
              // Re-register in place: provider id replaces its contribution, while
              // the same proxy, credentials callback and in-flight requests survive.
              unregister = agent.providers.register({ ...reg, models, defaultModel: models[0].id });
              modelSignature = JSON.stringify(models);
            };
            this.refreshCatalog();
            this.lastRegisteredId = reg.id;
            const untrackEndpoint = registerCodexEndpoint(reg.baseURL);
            let registered = true;
            return () => {
              // Upstream unregisters by provider id. A repeated old cleanup
              // would otherwise remove a newer activation with the same id.
              if (!registered) return;
              registered = false;
              untrackEndpoint();
              unregister();
            };
          },
        },
      },
      onDispose: (fn: () => void) => { cleanups.push(fn); if (disposed) dispose(); },
      registerCommand: (name: string, description: string, handler: (args: string) => void | Promise<void>) => {
        if (disposed || this.closed) return;
        const key = name.startsWith("/") ? name : `/${name}`;
        this.commands.set(key, handler);
        if (this.ctx.list().includes(`command:${key}`)) return;
        this.ctx.registerCommand(name, description, async (args: string) => {
          await this.sync();
          if (!this.closed && key === '/codex-switch' && args.trim()) return this.switchProfile(args.trim());
          if (!this.closed) await withNetworkSession(sessionId, () => this.commands.get(key)?.(args));
          await this.sync();
        });
      },
    } as Context;
    try {
      // The loopback server inherits this scope for OAuth refreshes, which have
      // no session header. A shared catalog timer is not the server's owner.
      await withNetworkSession(sessionId, () => activate(context));
      if (this.closed) dispose();
      else {
        this.signature = signature;
        this.catalogVersion = codexCatalogVersion(profile);
        // Replacing a proxy changes its port and secret. The active LLM client
        // must resolve the new endpoint even when the model id is unchanged.
        if (codexStatus(profile).configured && active?.provider === codexStatus(profile).providerId && active.model) {
          this.ctx.bus.emit("config:switch-model", { id: active.model, provider: active.provider });
        }
      }
    } catch (err) { dispose(); throw err; }
  }

  close(): void {
    this.closed = true;
    this.stopObserving?.();
    this.refreshCatalog = undefined;
    this.commands.clear();
    this.dispose?.();
  }
}
