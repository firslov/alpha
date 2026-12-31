// Opt-in for a ready, idle AshBridge. No disk writes or request payload logging.
import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import { isIPv4 } from 'node:net';
const scope = new AsyncLocalStorage();
const busy = new WeakSet();
const count = n => Number.isSafeInteger(n) && n >= 0;

export async function profileTurn(bridge, query, {onFailure} = {}) {
  if (busy.has(bridge) || bridge.pendingTurn || !bridge.core) throw Error('Profile requires an idle, initialized bridge');
  const id = Symbol(), start = performance.now(), now = () => Math.round(performance.now() - start);
  const report = {elapsedMs:0, firstChunkMs:null, firstTextMs:null, modelRounds:0, tools:0, toolWallMs:0,
    incompleteTools:0, http:[], acp:[], usage:[], dropped:0};
  const clean = [], requests = new WeakMap();
  let active = 0, since = 0, failed = false;
  function listen(name, handler) {
    const ch = channel(name);
    ch.subscribe(handler);
    clean.push(() => ch.unsubscribe(handler));
  }
  function on(name, handler) {
    const bus = bridge.core.bus;
    bus.on(name, handler);
    clean.push(() => bus.off(name,handler));
  }
  function add(list, value) {
    if (list.length >= 128) { report.dropped++; return; }
    list.push(value);
    return value;
  }
  function settle() {
    report.elapsedMs=now();
    report.incompleteTools=active;
    if (active) report.toolWallMs+=report.elapsedMs-since;
  }
  busy.add(bridge);
  try {
    // Codex goes through a localhost conversion server with a separate async context.
    if (bridge.requests?.onTiming) {
      const pending = new Map();
      clean.push(bridge.requests.onTiming((key, phase, ms) => {
        if (phase === 'request') {
          const row = add(report.http,{startMs:now(),headersMs:null,bodyMs:null,complete:false});
          if (row) pending.set(key,row);
          return;
        }
        const row = pending.get(key);
        if (!row || !Number.isFinite(ms)) return;
        if (phase === 'headers') row.headersMs=ms;
        if (phase === 'complete') {
          row.complete=true;
          if (row.headersMs!==null) row.bodyMs=ms-row.headersMs;
        }
      }));
    }
    listen('alpha:acp:connection', data => {
      if (scope.getStore() === id && Number.isFinite(data?.ms)) add(report.acp,{reused:data.reused===true, setupMs:Math.round(data.ms)});
    });
    // HTTP headers include server wait. Body duration includes streamed generation.
    // Track only external Undici requests created in this async scope; never URLs.
    listen('undici:request:create', ({request}) => {
      if (scope.getStore() !== id || request?.method === 'CONNECT') return;
      const url = URL.parse(request?.origin);
      if (!url || url.hostname === 'localhost' || url.hostname === '[::1]' ||
          (url.hostname.startsWith('127.') && isIPv4(url.hostname))) return;
      const row = add(report.http,{startMs:now(),headersMs:null,bodyMs:null,complete:false});
      if (row) requests.set(request,row);
    });
    listen('undici:request:error', ({request}) => {
      const row = requests.get(request);
      if (row) row.transportError = true;
    });
    listen('undici:request:headers', ({request,response}) => {
      const row = requests.get(request);
      if (row) {
        row.headersMs = now()-row.startMs;
        if (count(response?.statusCode) && response.statusCode>=100 && response.statusCode<600) row.status=response.statusCode;
      }
    });
    listen('undici:request:trailers', ({request}) => {
      const row = requests.get(request);
      if (row && row.headersMs !== null) { row.bodyMs = now()-row.startMs-row.headersMs; row.complete=true; }
    });
    // Measure each host-visible stream (including tool continuations). This
    // includes CLI and network time, not just upstream inference.
    report.rounds=[];
    let round;
    on('llm:request', () => {
      report.modelRounds++;
      round=add(report.rounds,{startMs:now(),firstChunkMs:null});
    });
    on('llm:chunk', () => {
      report.firstChunkMs ??= now();
      if (round) round.firstChunkMs ??= now()-round.startMs;
    });
    clean.push(bridge.onEvent(({name,payload:p}) => {
      if (name==='agent:response-chunk' && p?.blocks?.some(b=>b.text)) report.firstTextMs ??= now();
      if (name==='agent:tool-started') { report.tools++; if (!active++) since=now(); }
      if (name==='agent:tool-completed' && active && !--active) report.toolWallMs+=now()-since;
      if (name==='agent:usage') {
        const input=count(p.prompt_tokens)?p.prompt_tokens:null, hit=p.prompt_cache_hit_tokens;
        const cached=p.cache_reported!==false && input!==null && count(hit) && hit<=input?hit:null;
        add(report.usage,{input,cached,uncached:cached===null?null:input-cached,output:count(p.completion_tokens)?p.completion_tokens:null});
      }
    }));
    const result = await scope.run(id, () => bridge.submit(query));
    settle();
    return {result,report};
  } catch (error) {
    failed = true;
    settle();
    // Last observable stage, not a diagnosis. Never copy exceptions or payloads.
    report.stage = active ? 'tool-active' : report.tools ? 'after-tool' : report.usage.length ? 'usage-received' :
      report.firstChunkMs !== null ? 'stream' : report.modelRounds ? 'request' : 'setup';
    throw error;
  } finally {
    // EventEmitter removal hooks can reenter or throw synchronously.
    const errors = [];
    for (const off of clean.reverse()) {
      try { off(); } catch (error) { errors.push(error); }
    }
    busy.delete(bridge);
    // A slow diagnostic sink must not observe later turns or keep the bridge busy.
    if (failed) {
      try { await onFailure?.(report); } catch { /* preserve the original error */ }
    } else if (errors.length) throw errors[0];
  }
}
