const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { apply } = require('../scripts/patch-agent-sh.cjs');
const { apply: applyHunks } = require('../scripts/patch-kernel-hunks.cjs');
const patch = require('../scripts/patches/codex-windows-login.json');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-kernel-patch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const file of patch.files) {
    const target = path.join(root, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, `// unrelated code\n${file.before}\n`);
  }
  return root;
}
test('patch updates source and compiled runtime, preserving unrelated code and remaining idempotent', t => {
  const root = fixture(t);
  assert.equal(apply(root), 2);
  for (const file of patch.files) assert.equal(fs.readFileSync(path.join(root, file.path), 'utf8'), `// unrelated code\n${file.after}\n`);
  assert.equal(apply(root), 0);
});
test('unknown runtime fails before modifying the source', t => {
  const root = fixture(t);
  fs.writeFileSync(path.join(root, patch.files[1].path), 'unknown upstream code');
  assert.throws(() => apply(root), /review the kernel update/);
  assert.equal(fs.readFileSync(path.join(root, patch.files[0].path), 'utf8'), `// unrelated code\n${patch.files[0].before}\n`);
});
test('Codex matching accepts a previous string or the first present array entry', t => {
  const root = fixture(t);
  const files = [
    { path: patch.files[0].path, before: 'stock', after: 'current', previous: 'old' },
    { path: patch.files[1].path, before: 'stock', after: 'current', previous: ['missing', 'old', 'legacy'] },
  ];
  const [source, runtime] = files.map(file => path.join(root, file.path));
  fs.writeFileSync(source, 'old');
  fs.writeFileSync(runtime, 'old old legacy');
  assert.throws(() => apply(root, { files }, 'custom label'), /Cannot apply custom label patch to .*; review the kernel update/);
  assert.equal(fs.readFileSync(source, 'utf8'), 'old');
  fs.writeFileSync(runtime, 'old legacy');
  assert.equal(apply(root, { files }), 2);
  assert.equal(fs.readFileSync(source, 'utf8'), 'current');
  assert.equal(fs.readFileSync(runtime, 'utf8'), 'current legacy');
  assert.equal(apply(root, { files }), 0);
});
test('partial prior patch can be completed safely', t => {
  const root = fixture(t);
  const file = patch.files[0];
  fs.writeFileSync(path.join(root, file.path), file.after);
  assert.equal(apply(root), 1);
  assert.equal(apply(root), 0);
});

test('Codex commits once before HTTP EOF, reuses short tails and bounds abandoned bodies', {timeout: 12000}, async t => {
  const http = require('node:http');
  const { once } = require('node:events');
  const { setTimeout: wait } = require('node:timers/promises');
  const { startProxy } = await import('../node_modules/agent-sh/dist/agent/extensions/codex-provider/proxy.js');
  const { observeCodexUsage } = await import('../dist/providers/codex-usage.js');
  const sockets = new Set(), replies = [], events = [];
  let redirect = false, largeTerminal = false;
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) { /* consume body */ }
    if (redirect && req.method === 'POST') return res.writeHead(303,{location:'/stream'}).end();
    sockets.add(req.socket);
    replies.push(res);
    res.writeHead(200, {'content-type':'text/event-stream'});
    // Match the kernel's whole-block trim even when a trailing NBSP and a
    // contradictory trailer arrive with the terminal in the same read.
    const suffix = replies.length===2 ? '\u00a0\n\ndata: {"type":"response.failed"}' : '';
    if (largeTerminal==='duplicate') {
      // JSON.parse keeps the last key, even when its spelling is escaped.
      res.write('data: {"type":"response.output_text.delta","delta":"FIRST"}\n\n' +
        `data: {"type":"response.created","padding":"${'x'.repeat(4*1024*1024)}","t\\u0079pe":"response.completed","response":{"status":"completed"}}\n\n` +
        'data: {"type":"response.failed"}\n\n');
      return;
    }
    const padding = largeTerminal ? `,"padding":"${'x'.repeat(4*1024*1024)}"` : '';
    res.write('data: {"type":"response.output_text.delta","delta":"FIRST"}\n\n' +
      'data: {"type":"response.completed","response":{"status":"completed","usage":{"output_tokens":1}'+padding+'}}'+suffix+'\n\n');
    // Deliberately let the client decide when to end HTTP, not a sleep racing the terminal.
  });
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const upstreamURL = `http://127.0.0.1:${server.address().port}/responses`;
  const openProxy = () => startProxy({ upstreamURL, secret:'local', originator:'test',
    getCredentials: async () => ({access:'fixture',accountId:'fixture'}) });
  const proxy = await openProxy();
  const stop = observeCodexUsage(upstreamURL,'tail',()=>{},e=>events.push(e));
  let closed = false;
  t.after(async () => { stop(); if (!closed) await proxy.close(); server.close(); server.closeAllConnections(); });
  async function readAnswer(endpoint) {
    const n = replies.length;
    const res = await fetch(endpoint.baseURL+'/chat/completions',{method:'POST',
      headers:{authorization:'Bearer local','x-agent-sh-session':'tail','content-type':'application/json'},
      body:JSON.stringify({model:'fixture',stream:true,messages:[{role:'user',content:'local'}]})});
    const text = await res.text();
    assert.equal((text.match(/FIRST/g)||[]).length,1); assert.match(text,/\[DONE\]/);
    assert.equal(replies.length,n+1);
    return replies[n];
  }
  async function complete() {
    const reply = await readAnswer(proxy);
    assert.equal(events.filter(e=>e.phase==='complete').length,replies.length);
    return reply;
  }
  for (let i=0; i<6; i++) {
    const reply = await complete();
    assert(!reply.destroyed,'the proxy must deliver before aborting the HTTP tail');
    reply.end('data: {"type":"response.failed"}\n\n'); // never observed after commit
    await wait(30);
  }
  t.diagnostic(`short-tail requests=${replies.length} sockets=${sockets.size}`);
  assert.equal(sockets.size,1,'do not cancel the connection between terminal and delayed EOF');
  const completed = events.filter(e=>e.phase==='complete');
  assert.deepEqual(completed.map(e=>e.socketSeen),[false,true,true,true,true,true]);
  assert(completed.every(e=>e.transport==='undici' && e.dispatchMs>=0 && e.sendHeadersMs>=e.dispatchMs));
  assert.equal(events.filter(e=>e.phase==='error'||e.phase==='cancelled').length,0);
  redirect = true;
  const followed = await complete();
  redirect = false;
  followed.end();
  assert.equal(followed.req.method,'GET');
  const redirected = events.filter(e=>e.phase==='complete').at(-1);
  assert.equal(redirected.socketSeen,undefined,'redirect is not a unique socket sample');
  assert.equal(redirected.sendHeadersMs,undefined);
  assert.equal(redirected.bodySentMs,undefined);
  assert.equal(redirected.alpn,undefined);
  assert(completed.every(e=>e.pendingHeaders===0 && e.bodySentMs>=e.sendHeadersMs && e.headersMs>=e.bodySentMs && e.headersMs<=e.firstEventMs));
  for (const mode of ['stuck','oversize','session-close']) {
    const reply = await complete();
    const ended = once(reply,'close',{signal:AbortSignal.timeout(1500)});
    if (mode==='oversize') reply.write('x'.repeat(65536));
    if (mode==='session-close') { await proxy.close(); closed=true; }
    await ended;
    assert(!reply.writableEnded,mode);
  }
  // A committed reply over the observation limit isn't a user cancellation
  // or a transport failure, even when the remaining HTTP body hangs or resets.
  const limited = await openProxy();
  try {
    for (const mode of ['idle','reset','duplicate']) {
      largeTerminal = mode;
      const start = events.length, huge = await readAnswer(limited);
      const released = once(huge,'close',{signal:AbortSignal.timeout(1500)});
      if (mode==='reset') huge.destroy();
      await released;
      const outcomes=events.slice(start).filter(e=>['complete','error','unobserved','cancelled'].includes(e.phase));
      assert.deepEqual(outcomes.map(e=>[e.phase,e.code]),[['unobserved','OBSERVATION_LIMIT']],mode);
    }
  } finally { await limited.close(); }
});

test('installed file tools distinguish inspection from bounded batch computation', async () => {
  const { createBashTool } = await import('../node_modules/agent-sh/dist/agent/tools/bash.js');
  const { createReadFileTool } = await import('../node_modules/agent-sh/dist/agent/tools/read-file.js');
  const { createPwshTool } = await import('../node_modules/agent-sh/dist/agent/tools/pwsh.js');
  assert.match(createPwshTool({}).description, /bounded local program.*never bypass a denial/);
  const bash = createBashTool({ background: false }).description;
  assert.match(bash, /check the returned exit code/);
  assert.match(bash, /ordinary file searches and reads use grep\/glob and read_file, not shell commands or scripts/);
  assert.match(bash, /bounded local program.*authorized inputs directly.*instead of retyping data/);
  assert.match(bash, /compact results.*never bypass a denial.*Answer simple requests directly/);
  assert.doesNotMatch(bash, /Do NOT use bash for reading files/);
  const read = createReadFileTool(() => process.cwd()).description;
  assert.match(read, /known paths directly.*offset and limit.*2–5 independent.*read_files if available/);
  assert.match(read, /Always read a file before editing it/);
});

test('edit plans install on clean and guarded kernels, atomically and idempotently', t => {
  const installed = require('../scripts/patches/checked-batch.cjs');
  // Keep one target per directory to assert that no staging files survive rollback.
  const spec = {files:installed.files.map((f,i)=>({...f,path:`case-${i}/${path.basename(f.path)}`}))};
  for (const upgrade of ['clean','checked','v1']) {
    const root=fixture(t);
    const originals=installed.files.map(({path:relative,hunks},i)=>{
      const file=path.join(root,spec.files[i].path);
      let source=fs.readFileSync(path.join(__dirname,'../node_modules/agent-sh',relative),'utf8');
      // Peel nested additions before their parent anchors, regardless of install order.
      const ordered=[...hunks].sort((a,b)=>b.after.length-a.after.length);
      for (const h of ordered) if (h.after.includes('agent:edit-plan-v2')) source=source.replace(h.after,()=>h.before);
      if (upgrade==='v1') {
        for (const h of ordered) if (h.previous && !h.after.includes('detached = true') && !h.after.includes('confirmedEdits++'))
          source=source.replace(h.after,()=>h.previous);
      } else {
        for (const h of ordered) if (/agent:edit-plan|hasEditPlan|tc.name === "edit_batch"|new TextDecoder/.test(h.after)) source=source.replace(h.after,()=>h.before);
        if (upgrade==='clean') for (const h of ordered) source=source.replace(h.after,()=>h.before);
      }
      fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,source);
      return {file,source};
    });
    assertPublicationRollback(originals,()=>applyHunks(root,spec,'edit plans'));
    // assertPublicationRollback also commits once and verifies a zero-change reinstall.
    for (const {file} of originals.filter(e=>e.file.includes('agent-loop.'))) {
      const source=fs.readFileSync(file,'utf8');
      for (const marker of ['define("agent:edit-plan"','define("agent:edit-plan-v2"','const resolved = toolCalls.map','const hasEditPlan','let confirmedEdits = 0;','edit_batch must be the only call.','args.alphaGuarded = true;'])
        assert.equal(source.split(marker).length,2,marker);
    }
  }
});

for (const [subject,installed] of [
  ['locate hooks',require('../scripts/patches/locate-read.cjs')],
  ['tool argument hooks',require('../scripts/patches/tool-arguments.cjs')],
]) test(`${subject} install together on both source and runtime, roll back, then reinstall cleanly`, t => {
  const root=fixture(t);
  const spec={files:installed.files.map((f,i)=>({...f,path:`hook-${i}/${path.basename(f.path)}`}))};
  const originals=installed.files.map(({path:relative,hunks},i)=>{
    const file=path.join(root,spec.files[i].path);
    let source=fs.readFileSync(path.join(__dirname,'../node_modules/agent-sh',relative),'utf8');
    for(const h of hunks){assert.equal(source.split(h.after).length,2);source=source.replace(h.after,()=>h.before);}
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,source);
    return {file,source};
  });
  assertPublicationRollback(originals,()=>applyHunks(root,spec,subject));
});

test('shell patch rolls back the source when publishing the runtime fails', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-shell-patch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spec = require('../scripts/patches/shell-exit-cleanup.json');
  const originals = spec.files.map(({ path: relative, hunks }) => {
    const file = path.join(root, relative);
    const source = hunks.map(({ before }) => before).join('\n// unrelated code\n');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    return { file, source };
  });
  assertPublicationRollback(originals, () => applyHunks(root, spec, 'Shell exit cleanup'));
});

test('Codex Windows login patch rolls back the source when publishing the runtime fails', t => {
  const root = fixture(t);
  const originals = patch.files.map(({ path: relative }) => {
    const file = path.join(root, relative);
    return { file, source: fs.readFileSync(file, 'utf8') };
  });
  assertPublicationRollback(originals, () => apply(root));
});

test('committed patches report leftover staging without failing the install', t => {
  const root = fixture(t);
  const cleanup = fs.rmSync;
  const warn = console.warn;
  const diagnostics = [];
  let blocked;
  fs.rmSync = (dir, ...args) => {
    if (path.basename(dir).startsWith('.kernel-patch-') && (!blocked || blocked === dir)) {
      blocked = dir;
      throw Object.assign(new Error('injected cleanup EACCES'), { code: 'EACCES' });
    }
    return cleanup(dir, ...args);
  };
  console.warn = message => diagnostics.push(message);
  try {
    assert.equal(apply(root), patch.files.length);
    assert.equal(apply(root), 0);
  } finally {
    fs.rmSync = cleanup;
    console.warn = warn;
  }
  for (const file of patch.files) assert.equal(fs.readFileSync(path.join(root, file.path), 'utf8'), `// unrelated code\n${file.after}\n`);
  assert.equal(diagnostics.length, 1);
  assert.match(diagnostics[0], /applied.*clean/i);
  assert(diagnostics[0].includes(blocked), 'reports the exact leftover directory');
  assert(fs.existsSync(path.join(blocked, 'original')));
});

function assertPublicationRollback(originals, applyPatch) {
  const runtime = originals.at(-1).file;
  const resolvedRuntime = fs.realpathSync(runtime);
  const denied = Object.assign(new Error('injected runtime EACCES'), { code: 'EACCES' });
  const write = fs.writeFileSync;
  const rename = fs.renameSync;
  // Fail publication of the last file, whether done by direct write or rename.
  fs.writeFileSync = (file, ...args) => {
    if (file === runtime) throw denied;
    return write(file, ...args);
  };
  fs.renameSync = (from, to) => {
    if (to === resolvedRuntime) {
      const first = originals[0];
      assert.notEqual(fs.readFileSync(first.file, 'utf8'), first.source, 'source was already published');
      throw denied;
    }
    return rename(from, to);
  };
  try {
    assert.throws(applyPatch, error => error === denied);
  } finally {
    fs.writeFileSync = write;
    fs.renameSync = rename;
  }
  for (const { file, source } of originals) {
    assert.equal(fs.readFileSync(file, 'utf8'), source, `${file} must be unchanged`);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  }
  assert.equal(applyPatch(), originals.length);
  assert.equal(applyPatch(), 0);
}

test('subagent retry patch validates every target before writing and is idempotent', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-kernel-retry-patch-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spec = require('../scripts/patches/subagent-request-retry.json');
  const originals = spec.files.map(({ path: relative, hunks }) => {
    const file = path.join(root, relative);
    const source = hunks.map(({ before }) => before).join('\n// unrelated code\n');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    return { file, source };
  });
  const last = originals.at(-1);
  fs.writeFileSync(last.file, 'unknown upstream code');
  const retryPatch = () => applyHunks(root, spec, 'subagent request retry');
  assert.throws(retryPatch, /review the kernel update/);
  for (const { file, source } of originals.slice(0, -1)) assert.equal(fs.readFileSync(file, 'utf8'), source);
  fs.writeFileSync(last.file, last.source);
  assert.equal(retryPatch(), originals.length);
  assert.equal(retryPatch(), 0);
});

test('native task cancellation settles only the selected rows and reports consumed steering', async t => {
  const project = path.resolve(__dirname, '..');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-native-cancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const spec = require('../scripts/patches/background-job-cancellation.json');
  for (const file of spec.files) {
    const target = path.join(root, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    let source = fs.readFileSync(path.join(project, 'node_modules/agent-sh', file.path), 'utf8');
    for (const { before, after } of file.hunks) source = source.replace(after, before);
    fs.writeFileSync(target, source);
  }
  assert.equal(applyHunks(root, spec, 'background job cancellation'), spec.files.length);
  assert.equal(applyHunks(root, spec, 'background job cancellation'), 0);
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  fs.symlinkSync(path.join(project, 'node_modules'), path.join(root, 'node_modules'), 'junction');
  require('../scripts/build-native-subagents.cjs')(project, root);
  const load = file => import(require('node:url').pathToFileURL(path.join(root, file)));
  const { JobTable } = await load('dist/utils/jobs.js');
  const { default: activate } = await load('native-subagents/index.js');
  const noop = () => {};
  const jobs = new JobTable(noop);
  const handlers = new Map([
    ['jobs:service', () => ({ start: jobs.start.bind(jobs), setWake: noop })],
    ['cwd', () => root], ['llm:get-client', () => ({ model: 'fixture' })], ['config:settings', () => ({ get: () => ({}) })],
  ]);
  const rows = new Map(), calls = new Map(), consumed = [];
  let spawn;
  activate({
    bus: { emitPipe: (_, data) => data, emit(name, data) {
      if (name === 'agent:task-update') rows.set(data.id, data);
      if (name === 'alpha:steer-consumed') consumed.push(data);
    } },
    agent: { adviseToolSchema: noop, registerInstruction: noop, registerSkill: noop, getTools: () => [],
      registerTool(tool) { if (tool.name === 'spawn_agent') spawn = tool; } },
    registerCommand: noop, getStoragePath: () => root, getExtensionSettings: (_, defaults) => ({ ...defaults, maxConcurrency: 1 }),
    list: () => [...handlers.keys()], define: (key, fn) => handlers.set(key, fn), hasBase: key => handlers.has(key),
    call: (key, ...args) => handlers.get(key)?.(...args),
  }, {
    roles: agents => agents, namespace: id => id, bind: noop, validate: noop, capacity: () => ({}), failed: noop,
    withPolicy: (signal, specs, execute) => execute(signal),
    invoke: (_, spec, next, options) => new Promise((resolve, reject) => {
      calls.set(options.nativeTaskId, { ...options, resolve, reject });
    }),
  });
  const cancel = handlers.get('agent:task-cancel');
  const steer = handlers.get('agent:task-steer');
  const start = async (...tasks) => {
    const result = await spawn.execute({ background: true, tasks: tasks.map(task => ({ task })) });
    assert.equal(result.isError, false);
    return jobs.list().at(-1);
  };
  const single = await start('check\n\u001b\u202e this ' + 'a'.repeat(120));
  assert.equal(rows.get('t1').label, 'ad-hoc · check this ' + 'a'.repeat(69));
  const first = calls.get('t1');
  assert.equal(steer('t1', 'one'), true);
  assert.equal(steer('t1', 'two'), true);
  assert.deepEqual(consumed, []);
  assert.deepEqual(first.steer(), ['one', 'two']);
  assert.deepEqual(first.steer(), []);
  assert.deepEqual(consumed, [{ id: 't1', count: 2 }]);
  assert.equal(cancel('t1'), true);
  assert.equal(first.signal.aborted, true);
  first.reject(new Error('arbitrary transport error'));
  await jobs.wait([single], 1000);
  assert.equal(single.status, 'cancelled');
  assert.equal(rows.get('t1').status, 'cancelled');
  assert.doesNotMatch(single.result, /failed|Subagent error/);

  const mixed = await start('keep', 'queued');
  assert.equal(rows.get('t3').status, 'queued');
  assert.equal(cancel('t3'), true);
  assert.equal(calls.get('t2').signal.aborted, false);
  calls.get('t2').resolve('retained answer');
  await jobs.wait([mixed], 1000);
  assert.equal(mixed.status, 'done');
  assert.match(mixed.result, /^2 subagents: 1 done, 1 cancelled\.[\s\S]*retained answer[\s\S]*\(cancelled\)/);

  const all = await start('running', 'waiting');
  cancel('t4');
  cancel('t5');
  calls.get('t4').resolve('discard this partial answer');
  await jobs.wait([all], 1000);
  assert.equal(all.status, 'cancelled');
  assert.match(all.result, /^2 subagents: 0 done, 2 cancelled\./);
  assert.doesNotMatch(all.result, /failed|partial answer/);

  const failed = await start('provider', 'cancel');
  cancel('t7');
  calls.get('t6').reject(new Error('cancelled by the user'));
  await jobs.wait([failed], 1000);
  assert.equal(failed.status, 'failed');
  assert.match(failed.result, /^2 subagents: 0 done, 1 cancelled, 1 failed\./);
  assert.deepEqual([...calls.keys()], ['t1', 't2', 't4', 't6']);
});
