import type { BridgeOpts } from './bridges/types.js';
import type { HubOpts } from './hub.js';

// This module must stay safe to import before settings, providers and plugins.
// Desktop and standalone Node share the order, not the system transport.
export async function loadHostRuntime(transport?: (nodeFetch: typeof fetch) => typeof fetch,
  resolveProxy?: (url: string) => Promise<string> | undefined) {
  await import('./alpha-home.js');
  await import('./windows-bootstrap.js');
  await import('./network-bootstrap.js');
  if (transport) {
    const { createHostFetch } = await import('./network.js');
    globalThis.fetch = createHostFetch(transport, resolveProxy);
  }
  const { startHub } = await import('./hub.js');
  const { AshBridge } = await import('./bridges/ash.js');
  return { startHub, AshBridge };
}

type BrowserBinding = NonNullable<BridgeOpts['bindBrowserPages']>;
export interface DesktopServices extends Pick<HubOpts, 'remoteSecretStore' | 'pluginSecretStore' |
  'openBackendWorkspace' | 'revealPluginResource'> {
  transport?: Parameters<typeof loadHostRuntime>[0];
  beforeTypeScript?: () => Promise<void>;
  resolveProxy?: (url: string) => Promise<string> | undefined;
  browser?: {
    enable: NonNullable<HubOpts['enableBrowserPages']>;
    turnSettled: NonNullable<HubOpts['onConversationTurnSettled']>;
    bind(id: string, plugin: string, approve: Parameters<BrowserBinding>[1], cwd: BridgeOpts['cwd']): ReturnType<BrowserBinding>;
  };
}

// The shell owns native handles. Only the capabilities it explicitly supplies
// are available to this local Hub; never serialize them into the Web API.
export async function prepareDesktopHub({ webRoot, port, confirmReplayRetry, selfDebug }: Pick<HubOpts, 'webRoot' | 'port' | 'confirmReplayRetry' | 'selfDebug'>, services: DesktopServices) {
  const { startHub, AshBridge } = await loadHostRuntime(services.transport, services.resolveProxy);
  const { createDesktopIntegrations } = await import('./integrations.js');
  const desktopIntegrations = await createDesktopIntegrations(services.resolveProxy ?? (() => undefined));
  const { browser, remoteSecretStore, pluginSecretStore, openBackendWorkspace, revealPluginResource, beforeTypeScript } = services;
  // Application plugins and concurrent session opens must not register two
  // loaders. The kernel caches successful registrations; share only in-flight work.
  const { ensureTsSupport } = await import('agent-sh/extension-loader');
  let loading: Promise<void> | undefined;
  const prepareTypeScript = () => loading ??= Promise.resolve().then(beforeTypeScript)
    .then(() => ensureTsSupport()).finally(() => { loading = undefined; });
  const options: HubOpts = {
    host: '127.0.0.1', port, webRoot, desktopIntegrations, prepareTypeScript, confirmReplayRetry, selfDebug,
    remoteSecretStore, pluginSecretStore, openBackendWorkspace, revealPluginResource,
    enableBrowserPages: browser?.enable,
    onConversationTurnSettled: browser?.turnSettled,
    makeBridge(opts) {
      const { kind, sessionId, cwd } = opts;
      return new AshBridge({ ...opts, prepareTypeScript, bindBrowserPages: browser && kind === 'agent' && sessionId
        ? (plugin, approve) => browser.bind(sessionId, plugin, approve, cwd) : undefined });
    },
  };
  // The update recovery path reuses the prepared transport and integrations.
  // startHub attaches session-specific callbacks to its options in place.
  return () => startHub({ ...options });
}
