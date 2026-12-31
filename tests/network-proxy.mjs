import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { networkInterfaces } from 'node:os';
import { once } from 'node:events';
import { test } from 'node:test';
import { getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { createEnvironmentProxy } from '../dist/network.js';

async function listen(server, host = '127.0.0.1') {
  server.listen(0, host);
  await once(server, 'listening');
  return server.address().port;
}

// Real HTTP CONNECT tunnel and Node fetch; no account or external network used.
test('environment proxy routes Node fetch while preserving loopback access', async () => {
  const origin = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ path: req.url, body }));
  });
  const port = await listen(origin);
  const connections = [];
  const sockets = new Set();
  const proxy = http.createServer();
  proxy.on('connect', (req, client, head) => {
    connections.push(req.url);
    const upstream = net.connect(port, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => { client.destroy(); upstream.destroy(); });
    }
  });
  const proxyPort = await listen(proxy);
  const dispatcher = createEnvironmentProxy({ HTTP_PROXY: `http://127.0.0.1:${proxyPort}` });
  const previous = getGlobalDispatcher();
  setGlobalDispatcher(dispatcher);
  try {
    const response = await fetch('http://ashub-proxy-test.invalid/oauth/token', {
      method: 'POST', body: 'grant_type=diagnostic', signal: AbortSignal.timeout(3000),
    });
    assert.deepEqual(await response.json(), { path: '/oauth/token', body: 'grant_type=diagnostic' });
    assert.deepEqual(connections, ['ashub-proxy-test.invalid:80']);
    for (const host of ['127.0.0.1', 'localhost', '[::ffff:127.0.0.1]']) {
      const local = await fetch(`http://${host}:${port}/local`, { signal: AbortSignal.timeout(3000) });
      assert.equal((await local.json()).path, '/local');
    }
    assert.equal(connections.length, 1, 'local session traffic must not enter the proxy');
  } finally {
    setGlobalDispatcher(previous);
    await dispatcher.destroy();
    for (const socket of sockets) socket.destroy();
    await Promise.all([new Promise(r => proxy.close(r)), new Promise(r => origin.close(r))]);
  }
});

test('a SOCKS environment proxy also keeps mapped loopback requests local', async () => {
  let connections = 0;
  const proxy = net.createServer(socket => { connections++; socket.destroy(); });
  const origin = http.createServer((_req, res) => res.end('local'));
  const proxyPort = await listen(proxy), port = await listen(origin);
  const dispatcher = createEnvironmentProxy({ HTTP_PROXY: `socks5://127.0.0.1:${proxyPort}` });
  try {
    const r = await fetch(`http://[::ffff:127.0.0.1]:${port}`, { dispatcher, signal: AbortSignal.timeout(3000) });
    assert.equal(await r.text(), 'local');
    assert.equal(connections, 0);
  } finally {
    await dispatcher.destroy();
    await Promise.all([new Promise(r => proxy.close(r)), new Promise(r => origin.close(r))]);
  }
});

test('native fetch sends HTTPS via the configured proxy without falling back on rejection', async () => {
  const targets = [];
  const proxy = http.createServer();
  proxy.on('connect', (req, socket) => {
    targets.push(req.url);
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
  });
  const port = await listen(proxy);
  const dispatcher = createEnvironmentProxy({ HTTPS_PROXY: `http://127.0.0.1:${port}` });
  const previous = getGlobalDispatcher();
  try {
    setGlobalDispatcher(dispatcher);
    await assert.rejects(fetch('https://provider.invalid/responses', { signal: AbortSignal.timeout(3000) }));
    assert.deepEqual(targets, ['provider.invalid:443']);
  } finally {
    setGlobalDispatcher(previous);
    await dispatcher.destroy();
    await new Promise(resolve => proxy.close(resolve));
  }
});

test('unset proxy leaves the default transport untouched', () => {
  assert.equal(createEnvironmentProxy({}), undefined);
  assert.equal(createEnvironmentProxy({ ALL_PROXY: 'socks5://127.0.0.1:1' }), undefined);
});

test('NO_PROXY wildcard and lowercase precedence are preserved', async (t) => {
  const host = Object.values(networkInterfaces()).flat().find(a => a?.family === 'IPv4' && !a.internal)?.address;
  if (!host) return t.skip('No non-loopback IPv4 interface available');
  const origin = http.createServer((_req, res) => res.end('direct'));
  const port = await listen(origin, host);
  try {
    for (const env of [
      { NO_PROXY: '*' },
      { no_proxy: host, NO_PROXY: 'unrelated.invalid' },
    ]) {
      const dispatcher = createEnvironmentProxy({ HTTP_PROXY: 'http://127.0.0.1:1', ...env });
      try {
        const r = await fetch(`http://${host}:${port}`, { dispatcher, signal: AbortSignal.timeout(3000) });
        assert.equal(await r.text(), 'direct');
      } finally { await dispatcher.destroy(); }
    }
  } finally { await new Promise(r => origin.close(r)); }
});
