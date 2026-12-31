// Keep the pinned TS and JS variants in lockstep. Commit at the protocol terminal,
// never at EOF; a short, bounded HTTP trailer can still return the socket to its pool.
module.exports = { files: ['src/agent/extensions/codex-provider/proxy.ts', 'dist/agent/extensions/codex-provider/proxy.js'].map(path => {
  const ts = path.endsWith('.ts');
  const indent = ts ? '  ' : '    ';
  const code = (depth, text) => text.split('\n').map(line => indent.repeat(depth) + line).join('\n');
  const type = ts ? ': Set<() => void>' : '';
  const handle = ts ? 'async function handle(req: http.IncomingMessage, res: http.ServerResponse, opts: ProxyOptions)' : 'async function handle(req, res, opts)';
  const loop = ts ? 'for await (const bytes of upstreamBody as unknown as AsyncIterable<Uint8Array>) {' : 'for await (const bytes of upstreamBody) {';
  const end = ts ? 'if (terminalReceived) return;' : `if (terminalReceived)\n${indent.repeat(6)}return;`;
  const bodyError = code(4,'throw new TransportError(err, "body");')+'\n'+code(3,'}');
  return { path, hunks: [
    {before:'const server = http.createServer((req, res) => {', after:`const tails${type} = new Set();\n${indent}const server = http.createServer((req, res) => {`},
    {before:'handle(req, res, opts).catch', after:'handle(req, res, opts, tails).catch'},
    {before:'server.closeAllConnections();', after:'server.closeAllConnections();\n'+code(3,'for (const stop of tails) stop();')},
    {before:handle, after:handle.slice(0,-1)+`, tails${type})`},
    {before:'let outputStarted = false;', after:`let outputStarted = false;\n${indent}let tail${ts ? ': ReadableStream<Uint8Array> | undefined' : ''};`},
    // The default async iterator cancels on return, before handle's finally runs.
    {before:code(3,'try {\n'+indent+loop),after:code(3,`const reader = upstreamBody.getReader();
try {
${indent}while (true) {
${indent.repeat(2)}const { value: bytes, done } = await reader.read();
${indent.repeat(2)}if (done) return;`)},
    {before:bodyError, after:`${bodyError} finally {\n${code(4,'if (!tail) void reader.cancel().catch(() => {});\nreader.releaseLock();')}\n${code(3,'}')}`},
    {before:'// HTTP body open. Returning also cancels the unread upstream stream.\n'+indent.repeat(5)+end,
      previous:'// HTTP body open. Never parse or forward any trailer events.\n'+code(5,'if (terminalReceived) { tail = upstreamBody; return; }'),
      after:'// HTTP body open. Never parse or forward any trailer events.\n'+code(5,`if (terminalReceived) {
${indent}tail = upstreamBody;
${indent}// An optional bounded observer may have skipped this event. Seal it
${indent}// before the HTTP drain can time out or fail after delivery.
${indent}try { Reflect.get(tail, Symbol.for("alpha.codexTerminal"))?.(); } catch { /* observation only */ }
${indent}return;
}`)},
    {before:'abort.abort(); // Release any unread upstream body on errors/early returns.',after:`if (!tail || !res.writableEnded || res.destroyed || abort.signal.aborted || tails.size >= 8) {
      abort.abort();
    } else {
      void drainTail(tail, abort, tails);
    }`},
    {before:'async function waitForCredentials',after:`// Run outside the reply path. Neither a hung gateway nor an endless stream of
// tiny chunks may retain a slot. Session shutdown interrupts even an idle read.
async function drainTail(body${ts ? ': ReadableStream<Uint8Array>' : ''}, abort${ts ? ': AbortController' : ''}, tails${type}) {
  let reader${ts ? ': ReadableStreamDefaultReader<Uint8Array> | undefined' : ''};
  const stop = () => {
    abort.abort();
    void reader?.cancel().catch(() => {});
  };
  const timer = setTimeout(stop, 100);
  timer.unref();
  tails.add(stop);
  try {
    reader = body.getReader();
    let remaining = 16384;
    for (let i = 0; i < 16 && !abort.signal.aborted; i++) {
      const { value, done } = await reader.read();
      if (done) return;
      remaining -= value.byteLength;
      if (remaining < 0) break;
    }
    stop();
  } catch {
    // A failure after commit must not replace or retry the answer.
    stop();
  } finally {
    clearTimeout(timer);
    tails.delete(stop);
    reader?.releaseLock();
  }
}

async function waitForCredentials`},
  ] };
}) };
