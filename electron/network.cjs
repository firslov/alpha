const { BlockList, isIPv4 } = require('node:net');
const chromiumDispatch = require('node:diagnostics_channel').channel('alpha:chromium:dispatch');
// BlockList also recognizes IPv4-mapped IPv6 literals after URL normalization.
const loopbackRange = new BlockList();
loopbackRange.addSubnet('127.0.0.0', 8);

function isLoopback(url) {
  const host = url.hostname.replace(/\.$/, '');
  return host === 'localhost' || host.endsWith('.localhost')
    || (host.startsWith('127.') && isIPv4(host)) || host === '[::1]'
    || (host.startsWith('[::ffff:') && loopbackRange.check(host.slice(1, -1), 'ipv6'));
}

// Keep one Fetch in charge of redirect count, body replay, credentials and
// cancellation. For off-host hops ask Chromium for the OS/PAC route, not a
// second fetch: that would reset the count and could resend a failed POST.
async function followLocal(nodeFetch, resolveProxy, input, init) {
  const { getGlobalDispatcher, ProxyAgent } = require('undici');
  const proxies = [];
  const local = init?.dispatcher ?? getGlobalDispatcher();
  // Explicit null detaches a Request's signal; only undefined inherits it.
  const signal = init?.signal === undefined && input instanceof Request ? input.signal : init?.signal;
  async function forward(options, handler) {
    const route = (await resolveProxy(options.origin + options.path)).split(';')[0].trim();
    signal?.throwIfAborted();
    const headers = new Headers(options.headers);
    for (const name of ['host', 'cookie', 'authorization', 'proxy-authorization']) headers.delete(name);
    const request = { ...options, headers: Object.fromEntries(headers) };
    if (route === 'DIRECT') return local.dispatch(request, handler);
    const [, scheme, host] = /^(PROXY|HTTPS|SOCKS5)\s+([^\s/@?#]+)$/.exec(route) ?? [];
    if (!host) throw new Error('Unsupported system proxy route');
    const uri = `${scheme === 'PROXY' ? 'http' : scheme.toLowerCase()}://${host}`;
    const proxy = new ProxyAgent({ uri, proxyTunnel: false });
    proxies.push(proxy);
    proxy.dispatch(request, handler);
  }
  const dispatcher = {
    dispatch(options, handler) {
      if (isLoopback(new URL(options.origin))) return local.dispatch(options, handler);
      forward(options, handler).catch(error => handler.onError ? handler.onError(error) : handler.onResponseError(null, error));
      return false;
    },
  };
  // CONNECT starts asynchronously after dispatch. Wait for headers before
  // draining the response; on abort/failure tear down pending tunnels too.
  let response;
  try {
    response = await nodeFetch(input, { ...init, dispatcher });
    return response;
  } finally {
    for (const proxy of proxies) void (response ? proxy.close() : proxy.destroy()).catch(() => {});
  }
}

// Finder/Explorer launches normally have no shell proxy environment. Chromium
// follows the OS proxy (including PAC), whereas Node fetch connects directly.
function createDesktopFetch(systemFetch, nodeFetch = globalThis.fetch, env = process.env, resolveProxy) {
  const httpProxy = env.http_proxy ?? env.HTTP_PROXY ?? '';
  const httpsProxy = env.https_proxy ?? env.HTTPS_PROXY ?? '';
  // network-bootstrap configures Undici for explicitly supplied proxy settings.
  if (httpProxy || httpsProxy) return nodeFetch;
  return function desktopFetch(input, init) {
    let url;
    try { url = new URL(input instanceof Request ? input.url : String(input)); }
    catch { return nodeFetch(input, init); }
    if (!['http:', 'https:'].includes(url.protocol)) return nodeFetch(input, init);
    if (isLoopback(url)) {
      const redirect = init?.redirect ?? (input instanceof Request ? input.redirect : 'follow');
      return redirect === 'follow' ? followLocal(nodeFetch, resolveProxy, input, init) : nodeFetch(input, init);
    }
    // Node fetch never attaches browser cookies. Preserve that boundary when
    // moving API calls to Chromium; explicit Authorization headers still work.
    // Publish no request data. net.fetch does not expose socket identity.
    if (chromiumDispatch.hasSubscribers) chromiumDispatch.publish();
    return systemFetch(input, { ...init, credentials: 'omit' });
  };
}
module.exports = { createDesktopFetch };
