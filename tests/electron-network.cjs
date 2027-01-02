// Real Chromium transport, isolated session and local proxy; no model credentials.
const { app, session, net } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createDesktopFetch } = require('../electron/network.cjs');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-desktop-network-'));
app.setPath('userData', dir);
const watchdog = setTimeout(() => { console.error('Desktop network test timed out'); app.exit(1); }, 20000);
app.whenReady().then(async () => {
  const servers = [], sockets = new Set();
  const listen = async handler => {
    const server = http.createServer(handler); servers.push(server);
    server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    return server.address().port;
  };
  try {
    const lost = [];
    app.on('child-process-gone', (_event, details) => lost.push([details.name, details.reason, details.exitCode]));
    let calls = 0, streamClosed;
    const proxyPort = await listen(async (req, res) => {
      calls++;
      assert.equal(req.headers.cookie, undefined);
      if (req.url.endsWith('/fail')) {
        let body = ''; for await (const c of req) body += c;
        assert.equal(body, 'no retry');
        return req.socket.destroy();
      }
      if (req.url.endsWith('/empty')) { res.writeHead(204); return res.end(); }
      if (req.url.endsWith('/back')) {
        res.writeHead(302, { location: `http://127.0.0.1:${localPort}/` });
        return res.end();
      }
      if (req.url.endsWith('/bounce')) {
        res.writeHead(302, { location: 'http://ashub-network.invalid/api' });
        return res.end();
      }
      if (req.url.endsWith('/stream')) {
        streamClosed = new Promise(resolve => res.once('close', resolve));
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: first\n\n'); return;
      }
      let body = ''; for await (const c of req) body += c;
      res.end(JSON.stringify({ body, authorization: req.headers.authorization }));
    });
    const tunnels = [];
    const pending = Promise.withResolvers();
    servers.at(-1).on('connect', (req, socket) => {
      tunnels.push(req.url);
      if (req.url === 'pending.invalid:443') {
        // CONNECT hands the server a half-open socket. Reply to the client's
        // FIN so both sides close; the proxy never sends a CONNECT response.
        socket.once('end', () => socket.end());
        socket.resume();
        pending.resolve({ closed: once(socket, 'close') });
      } else socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    });
    const isolated = session.fromPartition('ashub-network-test');
    await isolated.setProxy({ proxyRules: `http://127.0.0.1:${proxyPort}`, proxyBypassRules: '<-loopback>' });
    await isolated.cookies.set({ url: 'http://ashub-network.invalid/', name: 'browser-cookie', value: 'must-not-leak' });
    const fetch = createDesktopFetch(isolated.fetch.bind(isolated), globalThis.fetch, {}, isolated.resolveProxy.bind(isolated));
    const request = new Request('http://ashub-network.invalid/api', {
      method: 'POST', headers: { Authorization: 'Bearer isolated-fixture' }, body: 'payload',
    });
    assert.deepEqual(await (await fetch(request)).json(), { body: 'payload', authorization: 'Bearer isolated-fixture' });
    const controller = new AbortController();
    const response = await fetch('http://ashub-network.invalid/stream', { signal: controller.signal });
    const reader = response.body.getReader();
    assert.match(new TextDecoder().decode((await reader.read()).value), /data: first/);
    controller.abort(); await assert.rejects(reader.read());
    const localPort = await listen((req, res) => {
      if (req.url === '/models') res.writeHead(302, { location: 'http://ashub-network.invalid/api' });
      if (req.url === '/tls') res.writeHead(302, { location: 'https://ashub-network.invalid/api' });
      if (req.url === '/pending') res.writeHead(302, { location: 'https://pending.invalid/api' });
      if (req.url === '/keep') res.writeHead(307, { location: 'http://ashub-network.invalid/api' });
      if (req.url === '/here') res.writeHead(302, { location: '/' });
      if (['/back', '/stream', '/empty', '/fail'].includes(req.url)) res.writeHead(307, { location: 'http://ashub-network.invalid' + req.url });
      if (req.url.startsWith('/chain/')) {
        const count = Number(req.url.split('/').at(-1));
        res.writeHead(302, { location: count > 1 ? `/chain/${count - 1}` : 'http://ashub-network.invalid/bounce' });
      }
      res.end('local');
    });
    assert.equal(await (await fetch(`http://127.0.0.1:${localPort}/`)).text(), 'local');
    assert.equal(await (await fetch(`http://[::ffff:127.0.0.1]:${localPort}/`)).text(), 'local');
    assert.equal(calls, 2, 'loopback must bypass even a system proxy configured to intercept localhost');
    const { createPolicyFetch, withNetworkSession } = await import('../dist/network-policy.js');
    const scoped = createPolicyFetch((input, init) => isolated.fetch(input, { ...init, credentials: 'omit' }), globalThis.fetch,
      () => ({ proxyEnabled: true, sessions: { aaaa: false } }));
    const localUrl = `http://127.0.0.1:${localPort}/`;
    const [directResult, proxyResult] = await Promise.all([
      withNetworkSession('aaaa', () => scoped(localUrl).then(r => r.text())),
      withNetworkSession('bbbb', () => scoped(localUrl).then(r => r.json())),
    ]);
    assert.equal(directResult, 'local'); assert.deepEqual(proxyResult, { body: '' });
    assert.equal(calls, 3, 'only the enabled conversation should use Chromium proxy');
    // Even with an explicit system proxy that intercepts localhost, the first
    // hop must stay local. Reject any off-host Node lookup without doing DNS.
    const { Agent, getGlobalDispatcher, setGlobalDispatcher } = require('undici');
    const previous = getGlobalDispatcher();
    const localOnly = new Agent({ connect: { lookup(_host, _options, cb) { cb(Error('unexpected direct lookup')); } } });
    setGlobalDispatcher(localOnly);
    try {
      const headers = { authorization: 'Bearer local-fixture', cookie: 'private=1' };
      assert.equal((await fetch(localUrl + 'models', { redirect: 'manual' })).status, 302);
      await assert.rejects(fetch(localUrl + 'models', { redirect: 'error' }));
      const here = await fetch(localUrl + 'here');
      assert.equal(await here.text(), 'local'); assert.equal(here.redirected, true);
      assert.equal(calls, 3);
      const listed = await fetch(localUrl + 'models', { headers });
      assert.deepEqual(await listed.json(), { body: '' });
      assert.equal(calls, 4);
      const kept = await fetch(new Request(localUrl + 'keep', { method: 'POST', headers, body: 'model' }));
      assert.deepEqual(await kept.json(), { body: 'model' });
      assert.equal(kept.redirected, true);
      assert.equal(kept.url, 'http://ashub-network.invalid/api');
      assert.equal(calls, 5);
      console.log('PASS local redirects: manual, error, local, external 302/307 via system proxy without cookies or local authorization');
      assert.deepEqual(await (await fetch(localUrl + 'chain/19')).json(), { body: '' });
      assert.equal(calls, 7);
      await assert.rejects(fetch(localUrl + 'chain/20'), TypeError);
      assert.equal(calls, 8, 'the proxy must not receive redirect 21');
      assert.equal(await (await fetch(localUrl + 'back')).text(), 'local');
      assert.equal(calls, 9, 'a bounce to localhost must not enter the proxy again');
      const cancel = new AbortController();
      const stream = await fetch(localUrl + 'stream', { signal: cancel.signal });
      assert.equal(stream.headers.get('content-type'), 'text/event-stream');
      const events = stream.body.getReader();
      assert.match(new TextDecoder().decode((await events.read()).value), /data: first/);
      cancel.abort(); await assert.rejects(events.read());
      await streamClosed;
      assert.equal(calls, 10);
      console.log('PASS loopback and Chromium share one 20-redirect limit, return to local, and cancel a redirected stream');
      const empty = await fetch(localUrl + 'empty');
      assert.equal(empty.status, 204); assert.equal(empty.body, null);
      await assert.rejects(fetch(localUrl + 'fail', { method: 'POST', body: 'no retry' }),
        error => error instanceof TypeError && error.cause?.code === 'UND_ERR_SOCKET');
      assert.equal(calls, 12, 'a failed redirected POST must not be repeated');
      assert.deepEqual(await (await fetch(localUrl + 'models')).json(), { body: '' });
      assert.deepEqual(lost, [], 'the proxy disconnect must not terminate the Chromium network service');
      console.log('PASS empty response, single attempt after proxy failure and healthy network service');
      // Node Fetch wraps the CONNECT rejection in its network-cancelled DOMException.
      await assert.rejects(fetch(localUrl + 'tls'), error => error instanceof TypeError &&
        error.cause?.cause?.code === 'UND_ERR_ABORTED' && error.cause.cause.message === 'Proxy response (403) !== 200 when HTTP Tunneling');
      const stop = new AbortController();
      const request = fetch(localUrl + 'pending', { signal: stop.signal });
      const { closed } = await pending.promise;
      stop.abort();
      await assert.rejects(request, { name: 'AbortError' });
      await closed;
      assert.deepEqual(tunnels, ['ashub-network.invalid:443', 'pending.invalid:443']);
      console.log('PASS redirected HTTPS reaches CONNECT once; cancellation closes a pending tunnel');
      const aborted = new Request(localUrl + 'models', { signal: AbortSignal.abort() });
      await assert.rejects(fetch(aborted), { name: 'AbortError' });
      assert.deepEqual(await (await fetch(aborted, { signal: null })).json(), { body: '' });
      assert.equal(calls, 14, 'only an explicit signal override can detach from the aborted Request');
    } finally { setGlobalDispatcher(previous); await localOnly.destroy(); }
    // Exercise the production desktop resolver through a local denying proxy.
    // No external TLS connection, real profile or upstream request is needed.
    const { createHostFetch } = await import('../dist/network.js');
    const { registerNetworkEndpoint } = await import('../dist/network-policy.js');
    process.env.AGENT_SH_HOME = dir;
    process.env.ALPHA_CODEX_TRANSPORT = 'auto';
    const endpoint = 'https://chatgpt.com/backend-api/codex/responses';
    const route = await isolated.resolveProxy(endpoint);
    assert.equal(route.split(';')[0], `PROXY 127.0.0.1:${proxyPort}`);
    let resolutions = 0, legacy = 0;
    const managed = createHostFetch(() => async () => { legacy++; return new Response('original'); }, async url => {
      assert.equal(url, endpoint); resolutions++; return route;
    });
    const off = registerNetworkEndpoint(endpoint, 'aaaa');
    try {
      const send = () => managed(endpoint, { method: 'POST', signal: AbortSignal.timeout(5000),
        headers: { session_id: 'aaaa', authorization: 'Bearer fixture', 'chatgpt-account-id': 'fixture',
          'openai-beta': 'responses=experimental', accept: 'text/event-stream' },
        body: JSON.stringify({ model: 'fixture', stream: true, store: false, prompt_cache_key: 'aaaa', input: [] }) });
      await assert.rejects(send(), /fetch failed/);
      assert.equal(legacy, 0, 'no inline re-upload');
      assert.deepEqual(tunnels.slice(2), ['chatgpt.com:443', 'chatgpt.com:443']);
      assert.equal(await (await send()).text(), 'original');
      assert.equal(resolutions, 2); assert.equal(legacy, 1); assert.equal(tunnels.length, 4);
    } finally { off(); }
    console.log('PASS managed Codex WS and HTTP/1.1 both respect the Chromium proxy; previous route only on next attempt');
    console.log('PASS per-conversation proxy isolation with real Chromium and Node transports');
    console.log('PASS Chromium proxy routing, POST/auth, cookie isolation, streaming, cancellation and local bypass');
    if (process.env.ASHUB_NETWORK_PROBE === '1') {
      // Connectivity only: no Authorization header, body or model request.
      const real = createDesktopFetch(net.fetch.bind(net), globalThis.fetch, {});
      const r = await real('https://chatgpt.com/backend-api/codex/responses', { signal: AbortSignal.timeout(10000) });
      assert.equal(r.status, 405);
      await r.body?.cancel();
      console.log('PASS system proxy reaches Codex upstream (unauthenticated GET: 405)');
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(s => new Promise(resolve => s.close(resolve))));
  }
}).then(() => finish(0), err => { console.error(err); finish(1); });
function finish(code) {
  clearTimeout(watchdog);
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* OS may retain Chromium cache handles until exit. */ }
  app.exit(code);
}
