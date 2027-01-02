import { createPolicyFetch, direct } from "./network-policy.js";
import { CodexTransport } from './providers/codex-transport.js';
import { BlockList, isIPv4 } from "node:net";
import { EnvHttpProxyAgent, setGlobalDispatcher } from "undici";

const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8);

/** Node fetch does not automatically inherit the browser/system proxy. */
export function createEnvironmentProxy(env: NodeJS.ProcessEnv = process.env): EnvHttpProxyAgent | undefined {
  const httpProxy = env.http_proxy ?? env.HTTP_PROXY ?? "";
  const httpsProxy = env.https_proxy ?? env.HTTPS_PROXY ?? "";
  if (!httpProxy && !httpsProxy) return undefined;
  const bypass = env.no_proxy ?? env.NO_PROXY ?? "";
  // Hub, remote connector and Codex's local proxy must never leave this machine.
  const noProxy = bypass.trim() === "*" ? "*" : [bypass, "localhost", "localhost.", "127.0.0.1", "[::1]"].filter(Boolean).join(",");
  const proxy = new EnvHttpProxyAgent({ httpProxy, httpsProxy, noProxy, allowH2: false });
  // NO_PROXY cannot express subnets. Route 127/8 and its IPv6-mapped
  // addresses before the HTTP or SOCKS connector is selected, on each hop.
  return proxy.compose(dispatch => (options, handler) => {
    const host = options.origin ? new URL(options.origin).hostname : '';
    if ((host.startsWith('127.') && isIPv4(host))
      || (host.startsWith('[::ffff:') && loopback.check(host.slice(1, -1), 'ipv6'))) {
      if (!('closed' in proxy && proxy.closed) && !('destroyed' in proxy && proxy.destroyed)) return direct.dispatch(options, handler);
    }
    return dispatch(options, handler);
  });
}

export const nodeFetch = globalThis.fetch;
let environmentProxy: EnvHttpProxyAgent | undefined;
let configured = false;
export function createHostFetch(transport?: (node: typeof fetch) => typeof fetch,
  resolveProxy?: (url: string) => Promise<string> | undefined) {
  const codex = new CodexTransport({ nodeFetch, direct, environmentProxy,
    // Never assume DIRECT if the desktop cannot resolve its system policy.
    resolveProxy: transport ? resolveProxy ?? (() => undefined) : undefined });
  return createPolicyFetch(transport?.(nodeFetch) ?? nodeFetch, nodeFetch, undefined, codex);
}

export function configureNetwork(): void {
  if (configured) return;
  environmentProxy = createEnvironmentProxy();
  if (environmentProxy) setGlobalDispatcher(environmentProxy);
  globalThis.fetch = createHostFetch();
  configured = true;
}
