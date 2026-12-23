import { resolveApiKey } from "agent-sh/auth";
import { BUILTIN_EXTENSIONS } from "agent-sh/extensions";
import { getSettings } from "agent-sh/settings";
import { registerNetworkEndpoint, withNetworkSession } from "../network-policy.js";

type Context = Parameters<typeof import("agent-sh/extensions").loadBuiltinExtensions>[0];
const name = "anthropic-provider";
const id = "anthropic";

// The onboarding form writes providers.anthropic.apiKey even for a native
// key. An explicitly configured compatible endpoint, however, owns this ID.
export function nativeAnthropic(settings = getSettings()) {
  const entry = settings.providers?.anthropic;
  // /model persists defaultModel here even for extension-owned providers.
  return !entry || Object.keys(entry).every(key => key === 'apiKey' || key === 'defaultModel');
}

// A cold picker has no live bridge to obtain the extension catalog from.
export function anthropicModels() {
  const settings = getSettings();
  if (!nativeAnthropic(settings) || !resolveApiKey(id).key?.trim()) return [];
  const config = (settings as { 'anthropic-provider'?: { models?:unknown; providerId?:string } })[name];
  if (config?.providerId && config.providerId !== id) return [];
  const models = config?.models;
  return Array.isArray(models) && models.length ? models.filter((m): m is string => typeof m === 'string' && !!m.trim())
    : ['claude-sonnet-5-5','claude-opus-5-5','claude-haiku-5-5'];
}

/** One native Messages proxy per session. The builtin resolves the key on each request. */
export class AnthropicProviderHost {
  private closed = false;
  private queue = Promise.resolve();
  private signature?: string;
  private dispose?: () => void;

  constructor(private ctx: Context) {}
  get active() { return this.signature !== undefined; }

  sync(): Promise<void> {
    const work = this.queue.then(() => this.refresh());
    this.queue = work.catch(() => {}); // A failed activation can be retried.
    return work;
  }

  private config() {
    if (!nativeAnthropic()) return;
    const config = this.ctx.getExtensionSettings(name, {
      providerId: id, models: [] as string[], cacheTtl: "5m", fastPathEffort: "low", baseURL: "",
    });
    if (config.providerId !== id || !resolveApiKey(id).key?.trim()) return;
    // Whitelist only the builtin's non-credential options for change detection.
    return JSON.stringify([config.models, config.cacheTtl, config.fastPathEffort,
      config.baseURL || process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com"]);
  }

  private async refresh(): Promise<void> {
    const agent = this.ctx.agent;
    if (this.closed || !agent) return;
    const signature = this.config();
    if (this.signature === signature) return;
    const active = this.ctx.call("agent:get-model") as { provider?: string; model?: string } | undefined;
    this.dispose?.();
    if (!signature || this.closed) return;
    const builtin = BUILTIN_EXTENSIONS.find(ext => ext.name === name);
    if (!builtin) throw new Error("Kernel is missing the Anthropic provider");
    const activate = await builtin.load();
    if (this.closed || signature !== this.config()) return;

    const owner = this.ctx.call("session:current-id");
    const sessionId = typeof owner === "string" && owner ? owner : undefined;
    const cleanups: Array<() => void> = [];
    let disposed = false, registered = false;
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      this.signature = undefined;
      this.dispose = undefined;
      for (const fn of cleanups.reverse()) {
        try { fn(); } catch { /* Still release the proxy and network scope. */ }
      }
    };
    this.dispose = dispose;
    try {
      if (sessionId) {
        const { baseURL } = this.ctx.getExtensionSettings(name, { baseURL: "" });
        const base = baseURL || process.env.ANTHROPIC_BASE_URL || "https://api.anthropic.com";
        cleanups.push(registerNetworkEndpoint(`${base.replace(/\/+$/, "")}/v1/messages`, sessionId));
      }
      await withNetworkSession(sessionId, () => activate({
        ...this.ctx,
        onDispose(fn) { if (disposed) fn(); else cleanups.push(fn); },
        agent: { ...agent, providers: {
          ...agent.providers,
          // 0.18's declared-level builder already matches this builtin. configure()
          // has no disposer and would leave a hook on a later compatible provider.
          configure() {},
          register: reg => {
            if (disposed || reg.id !== id || !reg.baseURL || signature !== this.config()) return () => {};
            const release = agent.providers.register(reg);
            registered = true;
            return release;
          },
        } },
      }));
      if (disposed || !registered || signature !== this.config()) return dispose();
      this.signature = signature;
      // Rebind the client to the new loopback port and bearer, even for the same model.
      if (active?.provider === id && active.model) {
        this.ctx.bus.emit("config:switch-model", { provider: id, id: active.model });
      }
    } catch (err) { dispose(); throw err; }
  }

  close(): void {
    this.closed = true;
    this.dispose?.();
  }
}
