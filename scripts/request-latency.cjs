// Offline only: node scripts/request-latency.cjs requests.jsonl.1 requests.jsonl
// Feed a single non-overlapping rotation pair, oldest first. No session IDs in output.
const fs = require('node:fs');
const valid = n => Number.isSafeInteger(n) && n >= 0;
const pick = (value, allowed) => allowed.includes(value) ? value : 'unknown';
function distribution(values) {
  const n = values.length;
  if (!n) return { n };
  values.sort((a,b) => a-b);
  const p = q => values[Math.ceil(q*n/100)-1];
  return { n, p50:p(50), p95:p(95), p99:p(99), max:p(100),
    from10To30s:values.filter(v=>v>=10000 && v<30000).length, atLeast30s:values.filter(v=>v>=30000).length };
}
function summarize(lines) {
  const requests = new Map();
  let malformed=0, conflicts=0;
  for (const line of lines) {
    if (!line.trim()) continue;
    let e;
    try { e=JSON.parse(line); } catch { malformed++; continue; }
    if (![e?.sessionId,e?.requestId].every(s=>typeof s==='string' && /^[\w-]{1,80}$/.test(s)) ||
        !['request','headers','streaming','complete','error','cancelled','unobserved'].includes(e.phase) || !valid(e.elapsedMs)) {
      malformed++; continue;
    }
    const id=e.sessionId+':'+e.requestId;
    const r=requests.get(id) ?? {};
    requests.set(id,r);
    if (r.bad) continue;
    const terminal=['complete','cancelled','error','unobserved'].includes(e.phase);
    if (r[e.phase] || r.end) { r.bad=true; conflicts++; continue; }
    r[e.phase]=e;
    if (terminal) r.end=e;
  }
  const outcomes={complete:0,error:0,cancelled:0,unobserved:0};
  const groups=new Map(), missingHeaders=[], dispatch=[], sent=[], afterSent=[], events=[], total=[];
  const add=(key,n)=>{if (!groups.has(key)) groups.set(key,[]);groups.get(key).push(n);};
  let partial=0;
  for (const r of requests.values()) {
    if (r.bad) continue;
    if (!r.request || !r.end) { partial++; continue; }
    const e=r.end, h=r.headers?.elapsedMs ?? e.headersMs;
    if ((h!==undefined && (!valid(h) || h>e.elapsedMs || h<r.request.elapsedMs || (e.headersMs!==undefined && e.headersMs!==h))) ||
        (h===undefined && (r.streaming || e.phase==='complete'))) { conflicts++; continue; }
    outcomes[e.phase]++;
    if (h===undefined) { missingHeaders.push(e.elapsedMs); continue; }
    add('all',h);
    add('outcome:'+e.phase,h);
    add('transport:'+pick(e.transport,['chromium','undici']),h);
    add('policy:'+pick(e.networkPolicy,['direct','default']),h);
    add('concurrent:'+(!valid(e.pendingHeaders)?'unknown':e.pendingHeaders===0?'none':'otherPending'),h);
    const size=e.requestBytes;
    add('bytes:'+(!valid(size)?'unknown':size<131072?'<128KiB':size<524288?'128-512KiB':size<1048576?'512-1024KiB':'1MiB+'),h);
    add('attempt:'+(!valid(e.attempt)||!e.attempt?'unknown':e.attempt===1?'first':'retry'),h);
    add('socketSeen:'+(typeof e.socketSeen==='boolean'?e.socketSeen:'unknown'),h);
    add('alpn:'+pick(e.alpn,['h2','http/1.1']),h);
    if (valid(e.dispatchMs) && e.dispatchMs<=h) dispatch.push(e.dispatchMs);
    if (valid(e.bodySentMs) && e.bodySentMs<=h) { sent.push(e.bodySentMs); afterSent.push(h-e.bodySentMs); }
    if (valid(e.firstEventMs) && h<=e.firstEventMs && e.firstEventMs<=e.elapsedMs) events.push(e.firstEventMs);
    total.push(e.elapsedMs);
  }
  return { malformed, conflicts, partial, outcomes, noHeadersElapsedMs:distribution(missingHeaders),
    headersMs:Object.fromEntries([...groups].map(([key,v])=>[key,distribution(v)])),
    dispatchMs:distribution(dispatch),bodySentMs:distribution(sent),bodySentToHeadersMs:distribution(afterSent),
    firstEventMs:distribution(events),elapsedWithHeadersMs:distribution(total) };
}
module.exports={ summarize };
if (require.main===module) {
  try {
    const files=process.argv.slice(2);
    if (!files.length || files.length>2 || files.some(f=>fs.statSync(f).size>4*1024*1024)) throw Error();
    const report=summarize(files.flatMap(f=>fs.readFileSync(f,'utf8').split('\n')));
    console.log(JSON.stringify(report,null,2));
    if (report.conflicts || report.malformed || !report.headersMs.all) process.exitCode=1;
  } catch { console.error('Supply one or two readable request logs (oldest first, <=4 MiB each).'); process.exitCode=1; }
}
