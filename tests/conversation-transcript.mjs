import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionStore } from "../dist/history/session-store.js";
import { emptyMemory } from "../dist/history/context-memory.js";
import { desktopHistory, historyPage } from "../dist/history/desktop-history.js";

const event = (name, payload = {}) => `id: fixture\ndata: ${JSON.stringify({meta:{name},payload})}\n\n`;
const nameOf = frame => /^id: fixture\ndata: \{"meta":\{"name":"([^"]+)"/.exec(frame)?.[1];
const markerFrame = id => event('hub:compaction-marker', {checkpointId:id});

test('queued delivery uses submission time across a long gap, not dispatch, edits or a same-text sibling',async t=>{
  const {store,reopen}=fixture(t);
  const [first,second,other,immediate]=await store.appendMessages(Array.from({length:4},()=>user('same')));
  const timed=(name,payload,ts)=>event(`agent:${name}`,payload).replace('},"payload":',`,"ts":${ts}},"payload":`);
  const queue={queueId:'a',submissionId:'sender'}, sibling={queueId:'b',submissionId:'sender'};
  const frames=[timed('queued',{...queue,query:'before edit'},1000),timed('queued',sibling,2000),
    timed('queue-updated',{...queue,query:'same'},3000),...Array(2600).fill(event('agent:usage')),
    timed('query',{...sibling,entryId:second,steering:true},4000),timed('query',{...queue,queryId:'late'},5000)];
  const render=()=>desktopHistory(frames,nameOf,reopen().getTranscript()).metadata.context.map(m=>m.ts);
  assert.equal(render()[1],2000);
  frames.push(timed('query-tagged',{queryId:'late',entryId:first},5500),
    timed('queued',{queueId:'c',submissionId:'not-it'},5600),timed('query',{queueId:'c',submissionId:'other',entryId:other},6000),
    timed('query',{entryId:immediate},7000),...Array(400).fill(event('agent:usage')));
  assert.deepEqual(render(),[1000,2000,6000,7000]);
});

test('a sealed orphan reply committed immediately before the next bound query is not replayed twice',async t=>{
  const {store}=fixture(t);
  const [,answer,next]=await store.appendMessages([user('old'),reply('final'),user('next')]);
  const index=store.getTranscript(), ts=index.textEntry(answer).timestamp;
  const timed=(name,payload,time)=>event(name,payload).replace('},"payload":',`,"ts":${time}},"payload":`);
  const part=timed('agent:response-segment',{text:'final\n'},ts-8000);
  const query=timed('agent:query',{entryId:next,query:'next'},ts+1);
  const render=end=>desktopHistory([...Array(2500).fill(event('agent:usage')),part,timed('agent:processing-done',{},end),query],nameOf,index);
  assert(render(ts-4).frames.every(f=>f!==part));
  assert(render(ts+100).frames.includes(part));
  assert.equal(render(ts-4).metadata.context.find(m=>m.id===answer).ts,ts-8000);
  const earlier=timed('agent:query',{entryId:next,query:'next'},ts-20);
  assert.equal(desktopHistory([earlier],nameOf,index).metadata.context.at(-1).ts,ts-20);
});

test('bounded replay preserves checkpoints across a tool-only gap, but not across older turns, prose or branch resets', () => {
  const older = markerFrame('unrelated'), first = markerFrame('first'), second = markerFrame('second');
  const hugeTool = event('agent:tool-completed', {text: '😀'.repeat(9600)});
  const budgetCases = [Array(10).fill(hugeTool), Array(350).fill(event('agent:tool-started')), [event('agent:tool-completed', {text:'x'.repeat(50_000)})]];
  for (const tools of budgetCases) {
    for (const boundary of ['agent:query', 'agent:response-segment', 'agent:processing-done', 'hub:branch-switched']) {
      const replay = desktopHistory([older, event(boundary, {text:'visible prose'}), first, ...tools, second], nameOf);
      assert.deepEqual(replay.frames.filter(frame => nameOf(frame) === 'hub:compaction-marker'), [first, second]);
      const allTools = replay.frames.filter(frame => nameOf(frame).startsWith('agent:tool-'));
      assert(Buffer.byteLength(allTools.join('')) <= 256 * 1024);
    }
  }
  assert.deepEqual(desktopHistory([first, event('agent:response-segment', {text:' \n'}), ...budgetCases[0], second], nameOf)
    .frames.filter(f => nameOf(f) === 'hub:compaction-marker'), [first, second]);
  assert.deepEqual(desktopHistory([first, event('agent:response-done', {response:'answer'}), ...budgetCases[0], second], nameOf)
    .frames.filter(f => nameOf(f) === 'hub:compaction-marker'), [second]);
  const many = Array.from({length:30}, (_, i) => markerFrame(`cp-${i}`));
  const bounded = desktopHistory([...many, ...Array(12).fill(many.at(-1)), ...budgetCases[1]], nameOf);
  assert.deepEqual(bounded.frames.slice(0, 8), many.slice(-8));
  const changed = event('hub:compaction-marker', {checkpointId:'first', evictedCount:99});
  const withNewTurn = desktopHistory([first, changed, ...budgetCases[1], second, event('agent:processing-done'), event('agent:query')], nameOf);
  assert.deepEqual(withNewTurn.frames.filter(f => nameOf(f) === 'hub:compaction-marker'), [first, second]);
});

test('replay emits a presentation gap if the original boundary is stripped or moved to history', async t => {
  const index = fixture(t).store;
  const [promptId, replyId] = await index.appendMessages([user('answer'), reply('answer')]);
  const first = markerFrame('first'), second = markerFrame('second');
  const prose = event('agent:response-segment', {text:'answer', entryId:replyId});
  const get = (frames, view) => desktopHistory(frames, nameOf, view).frames.map(nameOf);
  assert.deepEqual(get([first, prose, second, event('agent:query')]),
    ['hub:compaction-marker', 'agent:response-segment', 'hub:compaction-marker', 'agent:query']);
  assert.deepEqual(get([first, prose, second], index.getTranscript()),
    ['hub:compaction-marker', 'hub:compaction-gap', 'hub:compaction-marker']);
  for (const entryId of [undefined, promptId]) {
    assert.deepEqual(get([first, event('agent:response-segment', {text:'answer', entryId}), second], index.getTranscript()),
      ['hub:compaction-marker', 'agent:response-segment', 'hub:compaction-marker']);
  }
});

test('matching starts at the durable user ID and keeps a not-yet-journaled response tail', async t => {
  const { store } = fixture(t);
  const [old, oldReply, current, prefix] = await store.appendMessages([user('same'), reply('answer'), user('same'), reply('answer')]);
  const tail = event('agent:response-segment', {text:' plus live tail'});
  const unknown = event('agent:query', {query:'same'});
  const unbound = event('agent:response-segment', {text:'answer'});
  const frames = [event('agent:query',{query:'same',entryId:old}), unbound, event('agent:processing-done'),
    unknown, unbound, event('agent:processing-done'),
    event('agent:query',{query:'same',queryId:'current'}), event('agent:query-tagged',{queryId:'current', entryId:current}), unbound, tail];
  const replay = desktopHistory(frames, nameOf, store.getTranscript(), true);
  assert.deepEqual(replay.metadata.context.map(row => row.id), [old, oldReply, current, prefix]);
  assert.deepEqual(replay.frames.filter(f => nameOf(f) === 'agent:query'), [unknown]);
  assert.deepEqual(replay.frames.filter(f => nameOf(f) === 'agent:response-segment'), [unbound, tail]);
  assert.equal(replay.seal, false);
});

test('desktop replay anchors diagnostics to verified saved rows, not matching prose or an unconfirmed suffix', async t => {
  const {store}=fixture(t);
  const [first,a,b,second,c]=await store.appendMessages([user('q'),reply('same'),reply('final'),user('q'),reply('same')]);
  const query=entryId=>event('agent:query',{entryId});
  const tool=event('agent:tool-started',{name:'edit_file',toolCallId:'same-call'});
  const done=event('agent:processing-done');
  const replay=frames=>desktopHistory(frames,nameOf,store.getTranscript());
  const anchors=out=>out.frames.filter(f=>nameOf(f)==='hub:compaction-gap')
    .map(f=>JSON.parse(f.split('data: ')[1]).payload.replyId).filter(Boolean);
  const tail=segment('unconfirmed');
  const out=replay([query(first),tool,segment('sa'),segment('me'),tool,segment('final'),done,
    query(second),tool,segment('same'),tail,done,query(undefined),tool,segment('same'),done]);
  assert.deepEqual(anchors(out),[a,b,c]);
  assert.deepEqual(prose(out),[tail,segment('same')]);
  assert.deepEqual(anchors(replay([query(first),tool,segment('same'),segment('changed'),done])),[]);
  assert.deepEqual(anchors(replay([tool,event('agent:response-segment',{entryId:b,text:'final'}),done])),[b]);
  // The native kernel can send response-done before the hub flushes the
  // final segment. The query is just outside the bounded tool-only window.
  const cut=replay([query(second),...Array(320).fill(tool),event('agent:response-done',{response:'same'}),segment('same'),done]);
  assert(cut.metadata.limited);
  assert.deepEqual(anchors(cut),[c]);
  assert.deepEqual(prose(cut),[]);
  const onlyFinal=event('agent:response-done',{response:'same'});
  assert.deepEqual(anchors(replay([query(second),tool,onlyFinal,done])),[c]);
  assert.deepEqual(anchors(replay([query(first),tool,onlyFinal,done])),[], 'partial final is not the stored turn');
  assert.deepEqual(anchors(replay([query(undefined),tool,onlyFinal,done])),[], 'text alone cannot prove ownership');
});

test('a tool-only replay cut does not duplicate an already-saved reply or swallow an unfinished tail', async t => {
  const { store } = fixture(t);
  const [question, answer] = await store.appendMessages([user('repeat'), reply('saved prefix')]);
  const query = event('agent:query', { queryId:'original', query:'repeat', entryId:question });
  const duplicate = event('agent:response-segment', { text:'saved prefix' });
  const pending = event('agent:response-segment', { text:'unfinished tail' });
  const tools = Array.from({length:400}, (_, i) => event('agent:tool-started', {toolCallId:`tool-${i}`}));
  const replay = frames => desktopHistory(frames, nameOf, store.getTranscript(), true);
  const selected = replay([query, event('agent:processing-start'), ...tools, duplicate, pending]);
  assert.deepEqual(selected.metadata.context.map(row => row.id), [question, answer]);
  assert.deepEqual(selected.frames.filter(frame => nameOf(frame) === 'agent:response-segment'), [pending]);
  assert(!selected.frames.includes(query), 'proof must not widen the wire window');
  const legacy = event('agent:query', {query:'repeat', queryId:'original'});
  const tag = event('agent:query-tagged', {queryId:'original', entryId:question});
  for (const frames of [[legacy, tag, ...tools], [legacy, ...tools, tag]]) {
    assert.deepEqual(replay([...frames, duplicate, pending]).frames.filter(frame => nameOf(frame) === 'agent:response-segment'), [pending]);
  }
  const prior = event('agent:response-segment', {text:'already omitted prose'});
  const terminal = event('agent:processing-done');
  const unverified = event('agent:query', {query:'repeat'});
  for (const barrier of [prior, terminal, unverified]) {
    assert(replay([query, barrier, ...tools, duplicate]).frames.includes(duplicate), 'an ambiguous cut must keep unverified prose');
  }
});

test('durable response identity survives a missing opening; a conflicting completion stays visible', async t => {
  const {store,reopen} = fixture(t);
  const [entryId,,id] = await store.appendMessages([user('q'),reply('A'),reply('B')]);
  const index = reopen().getTranscript();
  const stamp = {epoch:'e',turnId:'q',messageId:'m'};
  const frame = (name,seq,payload) => `id: fixture\ndata: ${JSON.stringify({meta:{name,timeline:{...stamp,seq}},payload})}\n\n`;
  const tag = event('agent:query-tagged',{entryId,queryId:'q',bindings:[{...stamp,entryId:id,through:4}]});
  const run = response => desktopHistory([frame('agent:response-segment',4,{text:'B'}),frame('agent:response-done',5,{response}),event('agent:processing-done'),tag], nameOf,index).frames.filter(f=>nameOf(f).startsWith('agent:response-'));
  assert.deepEqual(run('AB'),[]);
  assert.deepEqual(run('B'),[]);
  assert.equal(run('AB plus new text').length,1);
});

const segment = text => event('agent:response-segment', {text});
const oversized = event('agent:tool-completed', {rawOutput:'界'.repeat(17000)});
const flood = Array(350).fill(event('agent:tool-started'));
const prose = replay => replay.frames.filter(f => nameOf(f) === 'agent:response-segment');

test('legacy ordinary replies allow one closing LF, not whitespace normalization or changed completions', async t => {
  const {store} = fixture(t);
  const [entryId] = await store.appendMessages([user('q'), reply('A B')]);
  const query = event('agent:query', {entryId});
  const done = response => event('agent:response-done', {response});
  const replay = (...frames) => desktopHistory([query,...frames,event('agent:processing-done')], nameOf, store.getTranscript())
    .frames.filter(f => nameOf(f).startsWith('agent:response-'));
  assert.deepEqual(replay(segment('A '),segment('B\n'),done('A B')), []);
  assert.deepEqual(replay(done('A B\n'),segment('A B\n')), []);
  assert.deepEqual(replay(done('A B\n')), []);
  const command = event('agent:query',{command:true,query:'/status'});
  assert.deepEqual(replay(segment('A '),command,segment('B')), []);
  assert.deepEqual(replay(segment('A '),command,...flood,segment('B')), []);
  assert.deepEqual(replay(done('A B'),...flood,segment('A B')), []);
  for (const text of ['A B\n\n','A B\r\n','A B ',' A B','A  B','A B\nmore']) {
    assert.deepEqual(replay(segment(text),done('A B')), [segment(text),done('A B')]);
  }
  assert.deepEqual(replay(segment('A B\n'),done('changed')), [done('changed')]);
});

test('legacy replay proves a cut suffix from omitted segments, never from a matching final or suffix alone', async t => {
  const {store} = fixture(t);
  const [entryId,,b,other] = await store.appendMessages([user('q'),reply('A'),reply('B'),user('q'),reply('AB')]);
  const query = event('agent:query',{queryId:'q'}), tag = id => event('agent:query-tagged',{queryId:'q',entryId:id});
  const a = segment('A'), last = segment('B'), tail = segment('live');
  const done = event('agent:response-done',{response:'AB'});
  const replay = frames => desktopHistory(frames,nameOf,store.getTranscript());
  const responses = out => out.frames.filter(f => nameOf(f).startsWith('agent:response-'));
  for (const count of [320,1000]) {
    const tools = Array(count).fill(flood[0]);
    const plan = event('agent:todo',{todos:[{title:'检查',status:'done'}]});
    const projected = replay([query,tag(entryId),a,...tools,plan,plan,last,done]);
    assert.deepEqual(projected.frames.filter(f=>nameOf(f)==='agent:todo').map(f=>JSON.parse(f.split('data: ')[1]).meta.planOwner),[entryId]);
    const out = replay([query,tag(entryId),a,...tools,last,done]);
    assert(out.metadata.limited && out.frames.length <= 320);
    assert.deepEqual(responses(out), []);
    const gaps = out.frames.filter(f => nameOf(f)==='hub:compaction-gap');
    assert.deepEqual(gaps.map(f => JSON.parse(f.split('data: ')[1]).payload.replyId).filter(Boolean), [b]);
    assert.deepEqual(responses(replay([query,a,...tools,tag(other),done,last,tail])), [tail]);
    assert.deepEqual(responses(replay([query,tag(entryId),a,...tools,segment('C'),done])), [segment('C'),done]);
  }
  for (const prefix of [[segment('X')],[],[a,tag(other)],[a,event('agent:query')],
    ...['agent:processing-done','agent:cancelled','agent:error','hub:branch-switched'].map(name => [a,event(name)])]) {
    assert.deepEqual(responses(replay([query,tag(entryId),...prefix,...flood,last,done])), [last,done]);
  }
  assert.deepEqual(responses(replay([query,a,...flood,last,done,event('agent:processing-done'),tag(entryId)])), [last,done]);
});

for (const [kind, tools] of [['oversized', [oversized]], ['count', flood]]) {
  test(`active mobile reconnect restores prose across ${kind} cut`, () => {
    const a = segment('A'), b = segment('B');
    const frames = [event('agent:query'), a, ...tools, b];
    const replay = desktopHistory(frames, nameOf, undefined, true, 'mobile');
    assert.deepEqual(prose(replay), [a,b]);
    assert(replay.metadata.limited && !replay.seal);
    assert(!replay.frames.includes(oversized));
    assert(replay.frames.length <= 320);
    assert.deepEqual(prose(desktopHistory(frames, nameOf, undefined, true)), [b]);
    assert.deepEqual(prose(desktopHistory(frames, nameOf, undefined, false, 'mobile')), [b]);
  });
}

test('mobile recovery respects turn boundaries on either side of the cut and verified saved prefixes', async t => {
  const {store} = fixture(t);
  const [entryId] = await store.appendMessages([user('q'), reply('AC')]);
  const query = event('agent:query', {queryId:'q'}), tag = event('agent:query-tagged', {queryId:'q', entryId});
  const a = segment('A'), c = segment('C'), b = segment('B');
  const replay = frames => desktopHistory(frames, nameOf, store.getTranscript(), true, 'mobile');
  assert.deepEqual(prose(replay([query, a, tag, oversized, c, ...flood, b])), [b]);
  assert.deepEqual(prose(replay([query, a, oversized, c, ...flood, b])), [a,c,b]);
  for (const name of ['agent:query','agent:processing-start','agent:processing-done','agent:cancelled',
    'agent:error','hub:branch-switched','agent:response-done']) {
    for (const gap of [[event(name), oversized], [oversized, event(name)]]) {
      assert.deepEqual(prose(replay([query, a, ...gap, b])), [b], name);
    }
  }
});

test('mobile recovery bounds bytes, count and lookback; merges checkpoints and distinct segment IDs in order', () => {
  const replay = frames => desktopHistory([event('agent:query'), ...frames], nameOf, undefined, true, 'mobile');
  const a = segment('A'), b = segment('B'), marker = markerFrame('mid');
  const identified = id => a.replace('"meta":{', `"meta":{"id":"${id}",`);
  const parse = frame => JSON.parse(frame.split('data: ')[1]).meta.name;
  assert.deepEqual(desktopHistory([event('agent:query'), identified(1), identified(2), marker, oversized, flood[0], identified(2), b],
    parse, undefined, true, 'mobile').frames, [identified(1), marker, flood[0], identified(2), b]);
  const many = Array.from({length:50}, (_,i) => segment(String(i)));
  assert.deepEqual(prose(replay([...many, oversized, b])), [...many.slice(-32), b]);
  assert.deepEqual(prose(replay([a, ...Array(2400).fill(flood[0]), b])), [b]);
  const large = segment('界'.repeat(15000));
  const tool = event('agent:tool-completed', {rawOutput:'界'.repeat(14000)});
  const result = replay([large, large, ...Array(7).fill(tool), b]);
  assert.deepEqual(prose(result), [large,b]);
  assert(Buffer.byteLength(result.frames.join('')) <= 256 * 1024);
});

test('mobile history uses eight saved rows without sacrificing a recent replay-only partial reply', async t => {
  const {store}=fixture(t);
  const a='A'.repeat(36*1024),b='B'.repeat(36*1024);
  const olderRows=Array.from({length:12},(_,i)=>i%2?reply(`previous reply ${i}`):user(`previous question ${i}`));
  const [first,second,secondReply,third,thirdReply]=(await store.appendMessages([
    ...olderRows,user('interrupted request'),user('second request'),reply(a),user('third request'),reply(b),
  ])).slice(-5);
  const partial=event('agent:response-segment',{text:'Partial reply, not in the journal'});
  const failure=event('agent:error',{message:'Connection ended'});
  const frames=[event('agent:query',{entryId:first}),partial,failure,
    event('agent:query',{entryId:second}),event('agent:response-segment',{text:a,entryId:secondReply}),event('agent:processing-done'),
    event('agent:query',{entryId:third}),event('agent:response-segment',{text:b,entryId:thirdReply}),event('agent:processing-done')];
  const index=store.getTranscript(),mobile=desktopHistory(frames,nameOf,index,false,'mobile');
  assert.equal(mobile.metadata.context.length,8);
  assert.equal(mobile.metadata.context.at(-1).id,thirdReply);
  assert.equal(historyPage(index,mobile.metadata.before,false).messages.length,9);
  assert.deepEqual(mobile.frames.filter(frame=>nameOf(frame)==='agent:response-segment'),[partial]);
  assert(mobile.frames.includes(failure));
});

test('long reply previews end at a paragraph outside fences without changing the original', async t => {
  const { store } = fixture(t);
  const preview = '完整段落'.repeat(320) + '\r\n\r\n';
  const markdown = preview + '~~~js\r\n' + 'a'.repeat(250) + '\r\n\r\n' + '末尾'.repeat(600) + '\r\n~~~';
  const fallback = 'x'.repeat(2047) + '🌿' + '其余'.repeat(6000);
  const [paragraphId, fallbackId, userId] = await store.appendMessages([reply(markdown), reply(fallback), user(markdown)]);
  const index = store.getTranscript();
  const rows = desktopHistory([], nameOf, index).metadata.context;
  assert.deepEqual(rows.map(item => item.id), [paragraphId, fallbackId, userId]);
  assert.equal(rows[0].text, preview);
  assert.equal(rows[1].text, 'x'.repeat(2047));
  assert.equal(rows[2].text.length, 2048, 'plain user text keeps the fixed cap');
  for (const [row, expected] of rows.map((row, i) => [row, [markdown, fallback, markdown][i]])) {
    let value = row.text;
    let more = row.more;
    while (more) {
      const part = historyPage(index, more, true);
      assert(part && part.text && part.more !== more);
      value += part.text; more = part.more;
    }
    assert.equal(value, expected);
  }
});

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), "ashub-transcript-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const file = join(cwd, "journal.jsonl");
  const store = new SessionStore(file, { create: { cwd, sessionId: "root" } });
  return { store, reopen: () => new SessionStore(file, { readOnly: true }) };
}
const user = (content, meta) => ({ role: "user", content, meta });
const reply = content => ({ role: "assistant", content });
const marker = id => user("synthetic summary", { ashubCheckpoint: id, hubPlaceholder: true });

function assertTranscript(view, expected) {
  const actual = [];
  // Bound traversal so a broken/cyclic predecessor chain fails promptly.
  let id = view.latest;
  for (let i = 0; id !== undefined && i <= expected.length; i++) {
    actual.push(id);
    assert.equal(view.entry(id)?.id, id);
    id = view.before(id);
  }
  assert.equal(id, undefined);
  assert.deepEqual(actual.reverse(), expected);
  for (const [role, latest] of [["user", view.latestUser], ["assistant", view.latestAssistant]]) {
    assert.equal(latest, expected.findLast(id => view.entry(id).role === role));
  }
}

async function compact(store, firstKeptId) {
  return store.appendCompaction(firstKeptId, 100, {
    version: 1, sourceLeaf: store.getActiveLeaf(), mode: "fallback", memory: emptyMemory(),
    diagnostics: { target: 50, estimatedAfter: 50, elapsedMs: 0, inputTokens: 100, omittedRecords: 0 },
  });
}

test("visible text navigation is transparent to compaction and preserves raw content", async t => {
  const { store, reopen } = fixture(t);
  const empty = store.getTranscript();
  assertTranscript(empty, []);
  const multimodal = [{ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } }, { type: "text", text: "caption" }];
  const [q, a, , , , , , , photo, caption] = await store.appendMessages([
    user("first"), reply("answer"), { role: "system", content: "system" },
    user("[Project skills available: internal]"), user("placeholder", { hubPlaceholder: true }),
    reply("\n  "), { role: "assistant", tool_calls: [{ id: "tool" }] },
    reply([{ type: "thinking", text: "private" }, { type: "text", text: "hidden", thought: true }]),
    user(multimodal.slice(0, 1)), user(multimodal),
    user("<dynamic_context>internal</dynamic_context>"), { role: "tool", content: "result" },
  ]);
  const before = store.getTranscript();
  assert.equal(before.scope, empty.scope);
  assertTranscript(empty, []);
  assertTranscript(before, [q, a, photo, caption]);
  const image = desktopHistory([], nameOf, before).metadata.context.find(row => row.id === photo);
  assert.equal(image.text, '');
  assert.equal(image.images.length, 1);
  assert.deepEqual(historyPage(before, image.images[0], true), {image:{mimeType:'image/png', data:'AA=='}, more:null});
  assert.equal(historyPage(before, image.images[0], false), undefined);
  assert.equal(historyPage(empty, image.images[0].replace('.i.0.', '.i.1.'), true), undefined);
  const entry = before.entry(caption);
  assert.deepEqual(entry, { id: caption, role: "user", content: multimodal });
  entry.content[1].text = "mutated";
  assert.deepEqual(before.entry(caption).content, multimodal);
  await compact(store, caption);
  const after = store.getTranscript();
  assert.equal(after.scope, before.scope);
  assertTranscript(after, [q, a, photo, caption]);
  assertTranscript(reopen().getTranscript(), [q, a, photo, caption]);
});

test('history image pages preserve validation, bytes and cursor scope across fresh views', async t => {
  const {store,reopen}=fixture(t);
  const image=url=>({type:'image_url',image_url:{url}});
  const bytes=Buffer.from('fixture PNG 二进制\n'.repeat(9000));
  const data=bytes.toString('base64');
  const withImages=[image('data:image/png;base64,no spaces allowed'),image(`data:image/png;base64,${data}`),
    image('data:image/svg+xml;base64,AA=='),...Array.from({length:8},(_,i)=>image(`data:image/WebP;base64,${Buffer.from(String(i)).toString('base64')}`))];
  const [id]=await store.appendMessages([user(withImages)]);
  const visible=desktopHistory([],nameOf,store.getTranscript()).metadata.context.at(-1);
  assert.equal(visible.id,id);
  assert.equal(visible.images.length,8);
  assert.equal(visible.text.trim(),'');
  let more=visible.images[0];const pieces=[];
  while(more){
    const page=historyPage(store.getTranscript(),more,true);
    assert.equal(page.image.mimeType,'image/png');
    assert(page.image.data.length<=128*1024);
    pieces.push(page.image.data);more=page.more;
    assert(pieces.length<=3);
  }
  assert(pieces.length>1);
  assert.equal(pieces.join(''),data);
  assert.deepEqual(Buffer.from(pieces.join(''),'base64'),bytes);
  const detached=store.getTranscript().image(id,1);
  assert.deepEqual(detached,{mimeType:'image/WebP',data:'MA=='});
  detached.mimeType='image/jpeg';detached.data='changed';
  assert.deepEqual(store.getTranscript().image(id,1),{mimeType:'image/WebP',data:'MA=='});
  assert.equal(store.getTranscript().image(id,7).data,'Ng==');
  assert.equal(store.getTranscript().image(id,8),undefined);

  // A part object may still exist while its URL changes. Exercise both valid
  // and invalid decisions with the same object; returned copies stay separate.
  const replacement=store.getEntry(id).message.content[1].image_url;
  replacement.url='data:image/gif;base64,Kg==';
  assert.deepEqual(store.getTranscript().image(id,0),{mimeType:'image/gif',data:'Kg=='});
  replacement.url='data:image/gif;base64,***';
  assert.deepEqual(store.getTranscript().image(id,0),{mimeType:'image/WebP',data:'MA=='});
  replacement.url=`data:image/png;base64,${data}`;
  assert.equal(store.getTranscript().image(id,0).data,data);

  const cold=reopen().getTranscript();
  assert.equal(cold.textEntry(id).imageCount,8);
  assert.equal(cold.image(id,0).data,data);
  assert.equal(historyPage(cold,visible.images[0],true),undefined);
  const [newId]=await store.appendMessages([user('Alternate branch')],store.getRootId());
  assert.equal(store.getTranscript().latest,newId);
  assert.equal(historyPage(store.getTranscript(),visible.images[0],true),undefined);
});

test("drop inherits only the checkpoint's source prefix, including nested drops", async t => {
  const { store, reopen } = fixture(t);
  const [q, a, cut, dropped] = await store.appendMessages([user("original"), reply("early"), user("cut"), reply("drop me")]);
  const checkpoint = await compact(store, cut);
  const original = store.getTranscript();
  const [, retained, fresh] = await store.appendMessages([marker(checkpoint), user("cut"), reply("new")], store.getRootId());
  const firstDrop = store.getTranscript();
  assert.notEqual(firstDrop.scope, original.scope);
  assertTranscript(firstDrop, [q, a, retained, fresh]);
  assertTranscript(original, [q, a, cut, dropped]);
  const nested = await compact(store, fresh);
  const [, next] = await store.appendMessages([marker(nested), user("next")], store.getRootId());
  const secondDrop = store.getTranscript();
  assert.notEqual(secondDrop.scope, firstDrop.scope);
  const expected = [q, a, retained, next];
  assert.deepEqual(store.getHistoryEntries().map(e => e.id), expected);
  assertTranscript(secondDrop, expected);
  assertTranscript(reopen().getTranscript(), expected);
  assertTranscript(firstDrop, [q, a, retained, fresh]);
  const [, newest] = await store.appendMessages([user("replacement placeholder", { hubPlaceholder: true }), reply("without summary")], store.getRootId());
  assertTranscript(store.getTranscript(), [newest]);
});

test("overlapping non-leading legacy markers deduplicate without rewriting old links", async t => {
  const { store, reopen } = fixture(t);
  const [q, a, cut] = await store.appendMessages([user("original"), reply("early"), user("cut")]);
  const checkpoint = await compact(store, cut);
  const old = store.getTranscript();
  const [fork] = await store.appendMessages([reply("fork"), marker(checkpoint)], q);
  const expected = [q, fork, a];
  assert.deepEqual(store.getHistoryEntries().map(e => e.id), expected);
  assertTranscript(store.getTranscript(), expected);
  assertTranscript(reopen().getTranscript(), expected);
  assertTranscript(old, [q, a, cut]);
});

test('a non-leading checkpoint preserves the imported trailing tool result', async t => {
  const { store, reopen } = fixture(t);
  const [q, a, , result, cut] = await store.appendMessages([user('original'), reply('early'),
    {role:'assistant',tool_calls:[{id:'c',function:{name:'read_file',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'c',content:'result'}, user('cut')]);
  const checkpoint = await compact(store, cut);
  const source = store.getTranscript();
  const [fork, , local] = await store.appendMessages([reply('fork'),
    {role:'assistant',tool_calls:[{id:'f',function:{name:'local',arguments:'{}'}}]},
    {role:'tool',tool_call_id:'f',content:'local result'}, marker(checkpoint)], q);
  for (const index of [store.getTranscript(), reopen().getTranscript()]) {
    assertTranscript(index, [q,fork,a]);
    assert.deepEqual(index.activityBefore(a), {id:local,count:1});
    assert.deepEqual(index.textEntry(a).activity, index.activityBefore(a));
    assert.equal(source.activityBefore(a), undefined);
    assert.deepEqual(index.trailingActivity, {id:result,count:1});
  }
  // Source and fork share one result. It must appear only once, under the fork.
  const [shared,extra,other,boundary] = await store.appendMessages([
    {role:'tool',content:'shared'}, {role:'tool',content:'source only'}, reply('other'), user('next')], q);
  const second = await compact(store, boundary);
  const [branch] = await store.appendMessages([reply('branch'), marker(second)], shared);
  const view = store.getTranscript();
  assert.deepEqual(view.activityBefore(branch), {id:shared,count:1});
  assert.deepEqual(view.activityBefore(other), {id:extra,count:1});
  assert.equal(view.toolResult(extra).before, undefined);
  assert.equal(view.toolLink(extra).before, undefined);
});

test("cursor scopes survive linear appends but not rewinds, forks, or reopen", async t => {
  const { store, reopen } = fixture(t);
  const [q, a] = await store.appendMessages([user("question"), reply("answer")]);
  const original = store.getTranscript();
  const [extra] = await store.appendMessages([user("follow-up")], a);
  const extended = store.getTranscript();
  assert.equal(extended.scope, original.scope);
  assert.equal(extended.before(a), original.before(a));
  assertTranscript(original, [q, a]);
  assertTranscript(extended, [q, a, extra]);
  store.setActiveLeaf(q);
  const rewind = store.getTranscript();
  assert.notEqual(rewind.scope, original.scope);
  assertTranscript(rewind, [q]);
  const [fork] = await store.appendMessages([reply("different answer")]);
  const branched = store.getTranscript();
  assert.equal(branched.scope, rewind.scope);
  assertTranscript(branched, [q, fork]);
  store.setActiveLeaf(extra);
  assert.notEqual(store.getTranscript().scope, extended.scope);
  assert.notEqual(store.getTranscript().scope, branched.scope);
  assert.notEqual(reopen().getTranscript().scope, store.getTranscript().scope);
  assertTranscript(store.getTranscript(), [q, a, extra]);
});

test('history identifies the delivery reply without changing JSON or tagging later code samples', async t => {
  const {store,reopen}=fixture(t);
  const text=JSON.stringify({checks:[{criterion:1,outcome:'met',observation:'Done',evidence:'trace'}]});
  await store.appendMessages([user('review'),
    {role:'assistant',tool_calls:[{id:'delivery',function:{name:'conversation_deliver',arguments:JSON.stringify({id:'one',finish:true,summary:text})}}]},
    {role:'tool',tool_call_id:'delivery',content:'{"id":"one","submitted":true}'}, reply(text),user('example'),reply(text)]);
  for(const index of [store.getTranscript(),reopen().getTranscript()]) {
    for (const view of ['desktop','mobile']) {
      const rows=desktopHistory([],nameOf,index,false,view).metadata.context.filter(m=>m.role==='assistant');
      assert.deepEqual(rows.map(m=>[m.text,m.delivery]),[[text,true],[text,undefined]]);
    }
  }
});

test('delivery type survives a missing tool prefix; unmatched legacy receipts and real suffixes stay ordinary', async t => {
  const {store,reopen}=fixture(t);
  const text=JSON.stringify({checks:[{criterion:1,outcome:'met',observation:'Done',evidence:'trace'}]});
  const call={role:'assistant',tool_calls:[{id:'c',function:{name:'conversation_deliver',arguments:JSON.stringify({id:'t',finish:true,summary:text})}}]};
  const tool={role:'tool',tool_call_id:'c',content:'{"id":"other","submitted":true}'};
  const ids=await store.appendMessages([user('example'),call,tool,reply(text),user('again'),call,
    {...tool,content:'{"id":"t","submitted":true}'},reply('different answer'),
    user('steer'),{...reply(text),meta:{ashubDelivery:true}}]);
  const index=reopen().getTranscript();
  assert.deepEqual([3,7,9].map(i=>index.textEntry(ids[i]).delivery),[undefined,undefined,true]);
  for (const view of ['desktop','mobile']) {
    const segments = suffix=>desktopHistory([event('agent:query',{entryId:ids[8]}),
      event('agent:response-segment',{text:text+suffix}),event('agent:processing-done')],nameOf,index,false,view)
      .frames.filter(f=>nameOf(f)==='agent:response-segment');
    assert.equal(segments('\n').length,0,'ignore only the kernel’s closing newline on a confirmed echo');
    assert.equal(segments('\nMore text').length,1);
  }
});

test('journal tool history stays lazy, pageable, and branch scoped through compaction and reopen', async t => {
  const { store, reopen } = fixture(t);
  const long = 'start ' + '🧪'.repeat(5000) + ' tail';
  const pairs = Array.from({length:14}, (_, i) => [
    { role:'assistant', tool_calls:[{id:'reused-local-id', function:{name:`tool_${i}`, arguments:i === 0 ? long : '{}'}}] },
    { role:'tool', tool_call_id:'reused-local-id', content:i === 0 ? long : i === 1 ? [{type:'image_url', image_url:{url:'data:image/png;base64,AAAA'}}, {type:'text',text:'image output'}] : `result ${i}` },
  ]).flat();
  const [q, ...ids] = await store.appendMessages([user('prepare'), ...pairs, reply('finished'), ...Array.from({length:30}, (_,i)=>reply(`new ${i}`))]);
  const answer = ids[pairs.length];
  const open = index => {
    let token = desktopHistory([], nameOf, index).metadata.before, found;
    while (token) {
      const p = historyPage(index, token, false);
      found ??= p.messages.find(m=>m.id===answer)?.activity;
      token = p.before;
    }
    assert.equal(found.count,14);
    const newest = historyPage(index, found.cursor, true);
    assert.equal(newest.records.length, 12);
    assert.equal(newest.records.at(-1).name, 'tool_13');
    const older = historyPage(index,newest.more,true);
    assert.equal(older.more,null);
    assert([...older.records,...newest.records].every(r=>!r.callId),'reused IDs across history pages cannot claim rich replay rows');
    assert.equal(older.records[0].name,'tool_0');
    assert.equal(older.records[1].imagesOmitted, 1);
    assert.equal(older.records[1].output.text, 'image output');
    assert(!JSON.stringify(older).includes('base64'));
    for (const part of [older.records[0].input, older.records[0].output]) {
      let text=part.text, next=part.more;
      while (next) { const p=historyPage(index,next,true);text+=p.text;next=p.more; }
      assert.equal(text,long);
      assert.equal(historyPage(index,part.more,false),undefined);
    }
    return found.cursor;
  };
  const key = open(store.getTranscript());
  await compact(store, ids.at(-4));
  assert.equal(open(store.getTranscript()),key,'ordinary compaction preserves cursors');
  const restored = reopen().getTranscript();
  assert.equal(historyPage(restored,key,true),undefined,'cursors expire on reopen');
  assert.notEqual(open(restored),key);
  store.setActiveLeaf(q);
  const index = store.getTranscript();
  assert.equal(historyPage(index,key,true),undefined,'discarded branch tool cursors are not reusable');
  assert(!desktopHistory([],nameOf,index).metadata.context[0].activity);
});

test('a proved replay overlap takes the durable route; live, unbound and different tool output still replays', async t => {
  const { store } = fixture(t);
  const call = {id:'scoped-call', function:{name:'read_file', arguments:'{"path":"fixture.txt"}'}};
  const [question] = await store.appendMessages([user('read this'), {role:'assistant',tool_calls:[call]},
    {role:'tool',tool_call_id:call.id,content:'fixture result'}, reply('done')]);
  const query = event('agent:query', {entryId:question, query:'read this'});
  const diagnostic = [event('agent:tool-started',{name:'read_file',toolCallId:call.id}),
    event('agent:tool-output-chunk',{toolCallId:call.id,text:'fixture result'}),
    event('agent:tool-completed',{toolCallId:call.id,rawOutput:'fixture result',exitCode:0})];
  const terminal = event('agent:processing-done');
  const index = store.getTranscript();
  const closed = desktopHistory([query,...diagnostic,terminal], nameOf,index);
  assert.equal(closed.frames.filter(f => nameOf(f).startsWith('agent:tool-')).length, 0);
  assert.equal(historyPage(index,closed.metadata.context.at(-1).activity.cursor,true).records[0].output.text,'fixture result');
  for (const path of ['fixture.txt','another.txt']) {
    const started = event('agent:tool-started',{name:'read_file',toolCallId:call.id,rawInput:{path}});
    const frames = desktopHistory([query,started,...diagnostic.slice(1),terminal],nameOf,index).frames;
    assert.deepEqual(frames.filter(f=>nameOf(f).startsWith('agent:tool-')),
      path==='fixture.txt'?[]:[started,...diagnostic.slice(1)],'conflicting explicit inputs must keep the diagnostic');
  }
  const stop = event('agent:cancelled');
  const pending = event('agent:tool-started',{name:'read_file',toolCallId:'unfinished'});
  const interrupted = desktopHistory([query,...diagnostic,pending,stop,terminal],nameOf,index);
  assert.deepEqual(interrupted.frames.filter(f=>nameOf(f).startsWith('agent:tool-')),[pending], 'stopping must not replay already-journaled successful calls twice');
  assert(interrupted.frames.includes(stop) && interrupted.frames.includes(terminal));
  assert.equal(historyPage(index,interrupted.metadata.context.at(-1).activity.cursor,true).records.length,1);
  for(const args of [
    [[query,...diagnostic],true], [[event('agent:query',{query:'read this'}),...diagnostic,terminal],false],
    [[query,...diagnostic.slice(0,-1),event('agent:tool-completed',{toolCallId:call.id,rawOutput:'changed',exitCode:0}),terminal],false],
    [[query,diagnostic[0],...diagnostic,terminal],false],
    [[query,...diagnostic.slice(0,-1),event('agent:tool-completed',{toolCallId:call.id,rawOutput:'fixture result',cancelled:true,exitCode:0}),stop,terminal],false],
    [[query,...diagnostic.slice(0,-1),event('agent:tool-completed',{toolCallId:call.id,rawOutput:'fixture result',exitCode:1}),stop,terminal],false],
  ]) assert(desktopHistory(args[0],nameOf,index,args[1]).frames.includes(diagnostic[0]));
});

test('rebuilt historical tools stay with their journal rows, also while a new turn is active', async t => {
  const { store } = fixture(t);
  const makeCall = (id, name) => ({id, function:{name, arguments:'{"path":"fixture.txt"}'}});
  const calls = [makeCall('write','write_file'), makeCall('image','read_file'), makeCall('error','bash'), makeCall('child','review')];
  const results = ['saved', [{type:'text',text:'saved image'}, {type:'image_url',image_url:{url:'data:image/png;base64,AAAA'}}],
    'Error: fixture failed', 'child result'];
  const ids = await store.appendMessages([user('earlier prompt'), reply('still in the same turn'),
    {role:'assistant',tool_calls:calls}, ...calls.map((call,i)=>({role:'tool',tool_call_id:call.id,content:results[i]})),
    reply('earlier reply'), ...Array.from({length:28}, (_,i)=>i%2?reply(`later reply ${i}`):user(`later prompt ${i}`))]);
  const first = ids[0], answer = ids[3+calls.length];
  let n = 0;
  const synthesized = (name, payload = {}) => `id: fixture\ndata: ${JSON.stringify({meta:{name,source:'fixture',id:`hub:fixture:branch:${n++}`},payload})}\n\n`;
  const tools = calls.flatMap((call, i) => [
    synthesized('agent:tool-started',{name:call.function.name, toolCallId:call.id, rawInput:{path:'fixture.txt'},kind:'execute'}),
    synthesized('agent:tool-completed',{toolCallId:call.id,rawOutput:i===1?'saved image ':results[i],exitCode:i===2?1:0,kind:'execute',
      ...(i===3?{subagentOutcome:true}:{})}),
  ]);
  const liveQuery = event('agent:query',{query:'next real prompt'});
  const liveTool = event('agent:tool-started',{name:'read_file',toolCallId:'live'});
  const liveText = event('agent:response-segment',{text:'next answer still arriving'});
  const durable = store.getTranscript();
  for (const active of [false,true]) {
    // The frame budget cuts through an earlier turn after its user and some
    // prose. Its tools are still durable, but its text is on an older page.
    const frames=[synthesized('agent:query',{entryId:first,query:'earlier prompt'}),
      synthesized('agent:response-segment',{text:'still in the same turn'}),
      ...Array(313).fill(synthesized('agent:tool-batch')), ...tools, synthesized('agent:processing-done'),
      ...(active?[liveQuery,liveTool,liveText]:[])];
    const out=desktopHistory(frames,nameOf,durable,active);
    assert.equal(out.metadata.context.length,24);
    assert(!out.metadata.context.some(r=>r.id===answer));
    for (const f of tools.slice(0,6)) assert(!out.frames.includes(f),'journal-backed rebuilt tool must not reappear at the bottom');
    for (const f of tools.slice(6)) assert(out.frames.includes(f),'rich subagent outcome is not a plain journal log');
    if(active)for(const f of [liveQuery,liveTool,liveText])assert(out.frames.includes(f),'a genuine unfinished turn must be left alone');
    const older=historyPage(durable,out.metadata.before,false);
    const record=older.messages.find(m=>m.text==='earlier reply');
    assert(record);
    const detail=historyPage(durable,record.activity.cursor,true);
    assert.deepEqual(detail.records.map(r=>r.output.text),['saved','saved image','Error: fixture failed','child result']);
    assert.equal(detail.records[1].imagesOmitted,1);
  }
});

test("sparse journal navigation needs no branch traversal after hydration or append", async t => {
  const { store, reopen } = fixture(t);
  const tool = { role: "tool", content: "result" };
  const [q, a] = await store.appendMessages([user("question"), reply("answer"), ...Array(20_000).fill(tool)]);
  const loaded = reopen();
  for (const current of [store, loaded]) {
    current.getBranch = current.getHistoryEntries = current.getAllEntries = () => assert.fail("journal scan during navigation");
    assertTranscript(current.getTranscript(), [q, a]);
  }
  const [next] = await store.appendMessages([reply([{ text: "legacy untyped text" }])]);
  assertTranscript(store.getTranscript(), [q, a, next]);
});
