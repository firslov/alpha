// Uses the installed kernel, real native PTYs and a loopback-only model server.
// Run with Node 22, or Electron's ELECTRON_RUN_AS_NODE mode, after npm run build.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ashub-kernel-compat-'));
process.env.AGENT_SH_HOME = dir;
process.env.HISTFILE = path.join(dir, 'shell-history');
// Use a wrapper that skips user startup files, including on contributors' machines.
const shell = path.join(dir, 'clean-bash');
if (process.platform !== 'win32') {
  await fs.writeFile(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', { mode: 0o755 });
  process.env.SHELL = shell;
}
for (const key of Object.keys(process.env)) {
  if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key)) delete process.env[key];
}
const originalFetch = globalThis.fetch;
let modelOrigin;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.origin !== modelOrigin) throw new Error('Non-local network is disabled in kernel compatibility tests');
  return originalFetch(input, init);
};
const requests = [];
let modelReply = () => ({ content: 'KERNEL_REPLY_OK' });
let cutModelStream;
const server = http.createServer(async (req, res) => {
  try {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const data = JSON.parse(raw);
    const validUnicode = value => {
      if (typeof value === 'string') return value.isWellFormed();
      if (!value || typeof value !== 'object') return true;
      return Object.entries(value).every(([key, item]) => key.isWellFormed() && validUnicode(item));
    };
    if (!validUnicode(data)) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'lone surrogate in request', type: 'invalid_request_error' } }));
      return;
    }
    requests.push(data);
    const {earlyUsage, ...delta} = modelReply(data);
    const base = { id: 'compat', object: 'chat.completion.chunk', created: 1, model: 'compat-model' };
    if (!data.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: delta.content ?? '' }, finish_reason: 'stop' }] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: ' + JSON.stringify({ ...base, usage:earlyUsage, choices: [{ index: 0, delta, finish_reason: null }] }) + '\n\n');
    const interruption = cutModelStream?.(data);
    if (interruption === 'eof') {
      res.end();
      return;
    }
    if (interruption && !['length','content_filter','stop'].includes(interruption)) {
      setTimeout(() => res.destroy(), 30);
      return;
    }
    res.write('data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: interruption || (delta.tool_calls ? 'tool_calls' : 'stop') }], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }) + '\n\n');
    res.end('data: [DONE]\n\n');
  } catch (err) { res.writeHead(500); res.end(String(err)); }
});
const bridges = new Set();
const watchdog = setTimeout(() => { console.error('FAIL kernel compatibility timeout'); process.exit(1); }, 45000);
let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log('PASS kernel ' + name); }
async function within(promise, ms = 10000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('operation timed out')), ms); })]); }
  finally { clearTimeout(timer); }
}
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  modelOrigin = `http://127.0.0.1:${server.address().port}`;
  await fs.writeFile(path.join(dir, 'settings.json'), JSON.stringify({
    defaultProvider: 'compat', providers: { deepseek: { apiKey: 'fake-deepseek-key', baseURL: modelOrigin + '/v1' }, compat: { apiKey: 'fake-test-key', baseURL: modelOrigin + '/v1', defaultModel: 'compat-model', models: ['compat-model'], contextWindow: 32000 } },
    startupBanner: false, disabledBuiltins: ['slash-commands'],
  }));
  await fs.writeFile(path.join(dir, 'AGENTS.md'), 'GLOBAL_PROMPT_RULE_PRESERVED');
  await fs.writeFile(path.join(dir, 'CLAUDE.md'), 'PROJECT_PROMPT_RULE_PRESERVED');
  const skillDir = path.join(dir, 'skills', 'prompt-fixture');
  await fs.mkdir(skillDir, { recursive: true });
  await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: prompt-fixture\ndescription: GLOBAL_SKILL_PRESERVED\n---\nFixture skill');
  await fs.mkdir(path.join(dir, 'extensions'));
  await fs.writeFile(path.join(dir, 'extensions', 'compat.ts'), `
    await Promise.resolve();
    export default function activate(ctx: any) {
      ctx.bus.onPipe('compat:extension-loaded', () => ({ url: import.meta.url }));
      ctx.agent.registerInstruction('compat-prompt', 'EXTENSION_PROMPT_RULE_PRESERVED');
    }
  `);
  const { AshBridge } = await import('../dist/bridges/ash.js');
  const { runSubagent } = await import('agent-sh');
  const pty = await import('node-pty');
  console.log(JSON.stringify({ node: process.versions.node, electron: process.versions.electron, abi: process.versions.modules, kernel: JSON.parse(await fs.readFile(new URL('../node_modules/agent-sh/package.json', import.meta.url))).version }));

  if (process.platform !== 'win32') await check('native PTY spawn/output/exit', async () => {
    const proc = pty.spawn('/bin/sh', ['-c', 'printf NATIVE_PTY_OK; exit 7'], { cwd: dir, env: { PATH: process.env.PATH } });
    let output = ''; proc.onData(chunk => { output += chunk; });
    try { const exit = await within(new Promise(resolve => proc.onExit(resolve))); assert.equal(exit.exitCode, 7); assert.match(output, /NATIVE_PTY_OK/); }
    finally { try { proc.kill(); } catch {} }
  });
  const { CollaborationTasks } = await import('../dist/collaboration.js');
  const { ProjectStore } = await import('../dist/projects.js');
  const { createConversationAccess } = await import('../dist/services/conversation-service.js');
  const tasksDirectory = path.join(dir, 'collaboration'), tasks = new CollaborationTasks(tasksDirectory);
  const projects = new ProjectStore(path.join(dir, 'projects.json'));
  const ids=['fixture','coordinator','member-one','member-two'];
  projects.update({ action: 'create', name: 'Fixture', cwd: dir, add:ids }, () => true);
  const sessions = new Map(ids.map(id => [id, { id, kind: 'agent', title: id, cwd: dir, bridge:{} }]));
  const admitted=[];
  const access = createConversationAccess('fixture', { sessions, projects, tasks, tasksDirectory,
    withContextLock: async (_session, fn) => fn(), submitQuery: async (session,_query,_images,_refs,before,taskId) => {
      assert(session.id.startsWith('member-'));before();tasks.start(taskId);admitted.push(taskId);return {queued:false};
    } });
  const bridge = new AshBridge({ cwd: dir, provider: 'compat', model: 'compat-model', conversationAccess: access }); bridges.add(bridge);
  await check('real AshBridge initializes with ESM TypeScript extension', async () => {
    await within(bridge.ready());
    assert.match(bridge.core.bus.emitPipe('compat:extension-loaded', { url: '' }).url, /compat\.ts/);
    assert.equal(JSON.parse(await fs.readFile(path.join(dir, 'extensions/package.json'))).type, 'module');
    assert.equal(bridge.core.handlers.call('agent:get-model').model, 'compat-model');
  });
  await check('task supplement handler is discoverable and propagates cancellation', async () => {
    assert(bridge.extCtx.list().includes('ashub:collaboration:supplement'));
    const controller = new AbortController(); controller.abort();
    await assert.rejects(bridge.core.handlers.call('ashub:collaboration:supplement', {id:'missing', requestKey:'update-001', message:'No dispatch', signal:controller.signal}));
    await assert.rejects(bridge.core.handlers.call('ashub:collaboration:supplement', {id:'missing', requestKey:'update-001'}), /Task not found/);
  });
  await check('task notification handler is discoverable and rejects invalid task access', async () => {
    assert(bridge.extCtx.list().includes('ashub:collaboration:signal'));
    const controller=new AbortController();controller.abort();
    await assert.rejects(bridge.core.handlers.call('ashub:collaboration:signal',{id:'missing',requestKey:'notice-001',message:'No dispatch',signal:controller.signal}));
    await assert.rejects(bridge.core.handlers.call('ashub:collaboration:signal',{id:'missing',requestKey:'notice-001'}),/Task not found/);
  });
  await check('built-ins load despite legacy preferences and stay out of user plugin status', async () => {
    const plugins = bridge.getPluginStatus();
    assert(bridge.loadedExtensionNames.includes('slash-commands'));
    assert(bridge.core.bus.emitPipe('agent:providers', { providers: [] }).providers.length > 0);
    assert(!plugins.some(p => p.id.startsWith('builtin:')));
    assert(!JSON.stringify(plugins).includes('apiKey'));
  });
  await check('alpha prompt replaces identity while preserving kernel context', async () => {
    const prompt = bridge.core.handlers.call('system-prompt:build');
    assert.match(prompt, /^你是 alpha 中的 AI 助手/);
    assert.match(prompt, /# alpha 工作环境/);
    assert.match(prompt, /行动范围与授权/);
    for (const marker of ['GLOBAL_PROMPT_RULE_PRESERVED', 'PROJECT_PROMPT_RULE_PRESERVED', 'GLOBAL_SKILL_PRESERVED', 'EXTENSION_PROMPT_RULE_PRESERVED']) assert(prompt.includes(marker), marker);
    assert(prompt.includes('Current working directory: ' + dir));
    assert.match(prompt, /alpha also shows tool activity and result previews/);
    assert.match(prompt, /findings essential to the user's goal.*avoid repeating logs unless requested/);
    assert(!prompt.includes('You are ash,'));
    assert(!prompt.includes('FILE MODIFICATION POLICY:'));
    assert(!prompt.includes('never instruct the user to run terminal commands themselves'));
    assert(!prompt.includes("the user doesn't see it directly"));
    assert.equal(prompt.split('# alpha 工作环境').length - 1, 1);
    assert.equal(bridge.core.handlers.call('system-prompt:build'), prompt);
  });
  await check('main agent streams a response and retains conversation', async () => {
    const events = []; const off = bridge.onEvent(e => events.push(e));
    try {
      await within(bridge.submit('compatibility main turn'));
      const snapshot = await bridge.snapshot();
      assert(snapshot.messages.some(m => JSON.stringify(m).includes('KERNEL_REPLY_OK')));
      assert(events.some(e => e.name === 'agent:response-chunk'));
      assert(requests.some(r => r.model === 'compat-model'));
      const actualSystem = requests.at(-1).messages.find(m => m.role === 'system').content;
      assert.match(actualSystem, /^你是 alpha 中的 AI 助手/);
      assert(actualSystem.includes('GLOBAL_PROMPT_RULE_PRESERVED'));
      assert(actualSystem.includes('EXTENSION_PROMPT_RULE_PRESERVED'));
    } finally { off(); }
  });
  await check('project tools reach the model and execute through the kernel', async () => {
    const names = requests.at(-1).tools.map(t => t.function.name);
    for (const name of ['conversation_list', 'conversation_read', 'conversation_send', 'conversation_send_batch', 'conversation_task', 'conversation_wait', 'conversation_deliver']) assert(names.includes(name), name);
    let round = 0;
    modelReply = () => ++round === 1
      ? { tool_calls: [{ index: 0, id: 'project-list', type: 'function', function: { name: 'conversation_list', arguments: '{}' } }] }
      : { content: 'PROJECT_TOOLS_OK' };
    try {
      await within(bridge.submit('List project conversations'));
      const result = (await bridge.snapshot()).messages.find(m => m.role === 'tool' && m.tool_call_id === 'project-list');
      assert.equal(JSON.parse(result.content).currentId, 'fixture');
    } finally { modelReply = () => ({ content: 'KERNEL_REPLY_OK' }); }
  });
  await check('one real kernel tool round admits a batch; receipts remain exact and timing distinguishes actual reply text',async()=>{
    const file=path.join(dir,'logs','model-timing.jsonl');
    const timing=async()=>(await fs.readFile(file,'utf8')).trim().split('\n').map(JSON.parse);
    const args={common:'Use the frozen fixture.',items:[{id:'member-one',message:'Check A.',requestKey:'kernel-batch-one'},
      {id:'member-two',message:'Check B.',requestKey:'kernel-batch-two'}]};
    const initial=(await timing()).length;
    let round=0;
    modelReply=()=>++round===1?{tool_calls:[{index:0,id:'kernel-batch',type:'function',function:{name:'conversation_send_batch',arguments:JSON.stringify(args)}}]}:{content:'BATCH_OK'};
    try {
      await within(bridge.submit('Batch the two fixture tasks'));
      assert.equal(round,2);
      const result=(await bridge.snapshot()).messages.find(m=>m.role==='tool'&&m.tool_call_id==='kernel-batch');
      const payload=JSON.parse(result.content);
      assert.deepEqual(payload.results.map(r=>r.taskId),admitted);
      assert.deepEqual(payload.results.map(r=>r.state),['accepted','accepted']);
      assert.deepEqual(admitted.map(id=>tasks.get(id).message),args.items.map(x=>args.common+'\n\n'+x.message));
      const rows=(await timing()).slice(initial);
      assert.equal(rows.length,2);
      assert.equal(rows[0].firstReplyMs,undefined,'tool-only stream must not become a visible answer');
      for (const row of rows) assert(row.firstDeltaMs>=0 && row.firstDeltaMs<=row.streamMs);
      assert(rows[1].firstDeltaMs<=rows[1].firstReplyMs);
      assert(Number.isFinite(rows[1].firstReplyMs));
      assert(rows[1].queueMs>=0&&rows[1].streamMs>=rows[1].firstReplyMs);
      await bridge.complete([{role:'user',content:'Auxiliary completion fixture'}]);
      assert.equal((await timing()).length,initial+2,'auxiliary completion must not be mixed into main latency');
    } finally { modelReply=()=>({content:'KERNEL_REPLY_OK'});for(const id of admitted)tasks.finish(id,'completed'); }
  });
  await check('a stopped batch can recover by original keys without risking another dispatch',async()=>{
    const restoring=Promise.withResolvers(), release=Promise.withResolvers();
    const second=sessions.get('member-two');
    second._ensureBridge=()=>{restoring.resolve();return release.promise;};
    const args={items:[{id:'member-one',message:'Check C.',requestKey:'cancel-batch-first'},
      {id:'member-two',message:'Check D.',requestKey:'cancel-batch-second'}]};
    const before=admitted.length;
    const call=(name,id,args)=>({tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
    let mode=0;
    modelReply=()=>mode++===0?call('conversation_send_batch','stop-batch',args):{content:'STOPPED_BATCH_DONE'};
    try {
      const running=bridge.submit('Stop after the first task has been accepted');
      await within(restoring.promise);
      assert.equal(admitted.length,before+1);
      bridge.cancel();release.resolve();
      assert.equal((await within(running)).stopReason,'cancelled');
      const old=(await bridge.snapshot()).messages.find(m=>m.role==='tool'&&m.tool_call_id==='stop-batch');
      assert(old && !old.content.includes(admitted[before]),'the stop result is not a batch receipt');
      let n=0;
      modelReply=()=>n++<2?call('conversation_task',`recover-batch-${n}`,{requestKey:args.items[n-1].requestKey}):{content:'LOOKUP_DONE'};
      await within(bridge.submit('Read existing receipt facts only; do not send anything again.'));
      const messages=(await bridge.snapshot()).messages;
      const lookup=i=>{
        const content=messages.find(m=>m.role==='tool'&&m.tool_call_id===`recover-batch-${i}`)?.content;
        assert(content?.startsWith('{'),content);return JSON.parse(content);
      };
      assert.equal(lookup(1).taskId,admitted[before]);
      assert.equal(lookup(1).state,'running');
      assert.equal(lookup(2).state,'not_found');
      assert.equal(lookup(2).taskId,undefined);
      assert.equal(admitted.length,before+1);
    } finally {
      release.resolve();delete second._ensureBridge;modelReply=()=>({content:'KERNEL_REPLY_OK'});
      for(const id of admitted.slice(before))tasks.finish(id,'completed');
    }
  });
  await check('collaboration delivery and wait execute through real model tools and plugin handlers', async () => {
    const task = tasks.create('coordinator', 'fixture', 'Check evidence', 'Check evidence'); tasks.start(task.id);
    task.text = 'PROCESS LOG MUST NOT ENTER SUMMARY';
    const delivery = { summary: 'Evidence checked', artifacts: [{ label: 'Report', path: path.join(dir, 'report.md') }], unresolved: [] };
    let round = 0;
    modelReply = () => ++round === 1
      ? { tool_calls: [{ index: 0, id: 'deliver-call', type: 'function', function: { name: 'conversation_deliver', arguments: JSON.stringify({ id: task.id, ...delivery }) } }] }
      : { content: 'DELIVERY_SUBMITTED' };
    try {
      await within(bridge.submit('Submit the explicit delivery for this fixture task'));
      const result = (await bridge.snapshot()).messages.find(m => m.role === 'tool' && m.tool_call_id === 'deliver-call');
      assert.equal(JSON.parse(result.content).submitted, true);
      assert.deepEqual(tasks.get(task.id).delivery, delivery);
      assert.equal(tasks.get(task.id).state, 'running', 'delivery is not turn completion');
      const controller = new AbortController(); controller.abort();
      await assert.rejects(bridge.core.handlers.call('ashub:collaboration:wait', { targets: [{ id: task.id }], signal: controller.signal }));
      await assert.rejects(bridge.core.handlers.call('ashub:collaboration:deliver', { id: task.id, delivery, signal: controller.signal }));
      const pending = bridge.core.handlers.call('ashub:collaboration:wait', { targets: [{ id: task.id }], waitMs: 1000 });
      await bridge.core.handlers.call('ashub:collaboration:deliver', { id: task.id, delivery: { ...delivery, summary: 'Updated evidence checked' } });
      tasks.finish(task.id, 'completed');
      const first = await within(pending);
      assert.equal(first.results[0].delivery.summary, 'Updated evidence checked');
      assert(!JSON.stringify(first).includes('PROCESS LOG'));
      assert.equal((await bridge.core.handlers.call('ashub:collaboration:wait', { targets: first.cursors })).reason, 'settled');
      round = 0;
      modelReply = () => ++round === 1
        ? { tool_calls: [{ index: 0, id: 'wait-call', type: 'function', function: { name: 'conversation_wait', arguments: JSON.stringify({ targets: [{ id: task.id }], waitMs: 0 }) } }] }
        : { content: 'RESULT_COLLECTED' };
      await within(bridge.submit('Collect the completed fixture result'));
      const collected = (await bridge.snapshot()).messages.find(m => m.role === 'tool' && m.tool_call_id === 'wait-call');
      assert.equal(JSON.parse(collected.content).results[0].delivery.summary, 'Updated evidence checked');
      assert(!collected.content.includes('PROCESS LOG'));
    } finally { modelReply = () => ({ content: 'KERNEL_REPLY_OK' }); }
  });
  await check('only confirmed solo deliveries can end a turn without a second model request', async () => {
    const task = tasks.create('coordinator', 'fixture', 'Solo delivery', 'Solo delivery'); tasks.start(task.id);
    const args = {id:task.id, summary:'Confirmed single delivery', artifacts:[], unresolved:[], finish:true};
    const call = (id, value, index=0) => ({index,id,type:'function',function:{name:'conversation_deliver',arguments:JSON.stringify(value)}});
    try {
      for (const [label, calls, expected] of [
        ['wrong task', [call('wrong-task',{...args,id:'wrong'})],2],
        ['batch', [call('one',args),call('two',args,1)],2],
        ['advisor error', [call('advisor', args)],2],
        ['normalized', [call('normalized',{...args, artifacts:'[]',unresolved:'[]'})],1],
        ['obsolete-directory', [call('obsolete-directory',{...args,artifactDir:'a/b',artifacts:[{label:'code',path:'c.ts'}]})],2],
        ['full-reference', [call('full-reference',{...args,artifacts:[{label:'code',path:'a/b/c.ts'}]})],1],
        ['solo', [call('solo',args)],1],
      ]) {
        let rounds=0;
        modelReply=data=>{
          assert.equal(data.tools.find(t=>t.function.name==='conversation_deliver').function.parameters.properties.finish.type,'boolean');
          return ++rounds===1?{tool_calls:calls}:{content:'Normal finish'};
        };
        const close = label === 'advisor error' ? bridge.core.handlers.advise('conversation:tool-final',()=>{throw Error('broken final advisor')}) : undefined;
        const late = [], tagged = [];
        const probe = ({name,payload}) => {
          if (name === 'agent:response-chunk' && payload.delivery) tagged.push(payload.blocks[0].text);
          if (label !== 'solo' || name !== 'agent:response-chunk') return;
          const text = payload.blocks?.[0]?.text;
          if (text === args.summary) queueMicrotask(()=>late.push(bridge.steer('Should not leak','late-summary')));
          if (text === '\n') late.push(bridge.steer('After close','late-newline'));
        };
        bridge.on('event',probe);
        try { await within(bridge.submit(label)); } finally { close?.(); bridge.off('event',probe); }
        if (label === 'solo') assert.deepEqual(late,[false,false]);
        assert.equal(rounds,expected,label);
        const messages=(await bridge.snapshot()).messages;
        assert.equal(messages.at(-1).content,expected===1?args.summary:'Normal finish');
        assert.deepEqual(tagged, expected === 1 ? [args.summary] : [], label);
        assert.equal(messages.at(-1).meta?.ashubDelivery, expected === 1 ? true : undefined, label);
        assert.equal(messages.at(-2).role,'tool');
      }
      assert.equal(tasks.get(task.id).state,'running','the normal queue owner, not a tool, settles the task');
    } finally { tasks.finish(task.id,'completed'); modelReply=()=>({content:'KERNEL_REPLY_OK'}); }
  });
  await check('large delivery batches survive actual kernel output limits with complete cursors', async () => {
    const targets = [], seen = new Set();
    const delivery = { summary: '结'.repeat(2000), artifacts: Array.from({ length: 8 }, (_, i) => ({ label: String(i) + '件'.repeat(119), path: 'p'.repeat(1000) })), unresolved: Array(8).fill('题'.repeat(300)) };
    for (let i = 0; i < 16; i++) {
      const task = tasks.create('coordinator', 'fixture', 'work' + i, 'work' + i); tasks.start(task.id);
      await access.deliver(task.id, delivery); tasks.finish(task.id, 'completed'); targets.push({ id: task.id });
    }
    let round = 0;
    modelReply = () => ++round === 1
      ? { tool_calls: [{ index: 0, id: 'large-wait-call', type: 'function', function: { name: 'conversation_wait', arguments: JSON.stringify({ targets, waitMs: 0 }) } }] }
      : { content: 'LARGE_PAGE_COLLECTED' };
    try {
      await within(bridge.submit('Collect the completed large fixture batch'));
      const toolResult = (await bridge.snapshot()).messages.find(m => m.role === 'tool' && m.tool_call_id === 'large-wait-call');
      let page = JSON.parse(toolResult.content);
      assert(page.hasMore); assert.equal(page.cursors.length, 16);
      for (let n = 0; n < 17; n++) {
        for (const result of page.results) { assert(!seen.has(result.id)); seen.add(result.id); assert.deepEqual(result.delivery, delivery); }
        if (!page.hasMore) break;
        page = await bridge.core.handlers.call('ashub:collaboration:wait', { targets: page.cursors, waitMs: 0 });
      }
      assert.equal(seen.size, 16);
      assert.equal((await access.waitTasks(page.cursors, 0)).reason, 'settled');
    } finally { modelReply = () => ({ content: 'KERNEL_REPLY_OK' }); }
  });
  await check('bridge subagent delegates through the installed upstream runner', async () => {
    const result = await within(bridge.core.handlers.call('subagent:run', { task: 'compatibility child', systemPrompt: 'Reply briefly', tools: [], maxIterations: 2 }));
    assert.match(typeof result === 'string' ? result : JSON.stringify(result), /KERNEL_REPLY_OK/);
  });
  await check('native inspection roles batch through child reads without gaining execution or escaping a tool subset', async () => {
    const spawn = bridge.extCtx.agent.getTools().find(t => t.name === 'spawn_agent');
    const launch = async spec => {
      const before = requests.length;
      await within(spawn.execute({task:'Inspect fixture', ...spec}, undefined, {signal:new AbortController().signal}));
      const first = requests[before];
      return first.tools.map(t => t.function.name);
    };
    try {
      await fs.writeFile(path.join(dir,'pair-a.txt'),'LEFT_RECEIPT');
      await fs.writeFile(path.join(dir,'pair-b.txt'),'RIGHT_RECEIPT');
      let call = 0;
      modelReply = () => ++call === 1 ? {tool_calls:[{index:0,id:'child-pair',type:'function',function:{name:'read_files',arguments:JSON.stringify({files:[{path:'pair-a.txt'},{path:'pair-b.txt'}]})}}]} : {content:'DONE'};
      const tools = await launch({agent:'explore'});
      assert.deepEqual(tools.sort(), ['glob','grep','ls','read_file','read_files']);
      assert.equal(call,2);
      assert.match(JSON.stringify(requests.at(-1).messages), /LEFT_RECEIPT.*RIGHT_RECEIPT/);
      assert.deepEqual(await launch({agent:'explore',tools:['bash','read_file']}), ['read_file']);
      assert.deepEqual(await launch({agent:'worker',tools:['bash']}), ['bash']);
    } finally { modelReply = () => ({content:'KERNEL_REPLY_OK'}); }
  });
  await check('checked_run uses one model tool round per pair and preserves individual command permissions', async () => {
    let calls=0;
    const approved=[];
    const off=bridge.onEvent(e=>{
      if(e.name!=='permission:request')return;
      approved.push(e.payload.title);
      queueMicrotask(()=>bridge.decidePermission(e.payload.requestId,'approved'));
    });
    const pairs=[{command:`printf '{"n":42}'`,path:'computed.json'},
      {command:'printf supplement',onSuccess:'printf verified'}];
    modelReply=()=>{
      const args=pairs[calls++];
      return args ? {tool_calls:[{index:0,id:'pair'+calls,type:'function',function:{name:'checked_run',arguments:JSON.stringify(args)}}]} : {content:'DONE'};
    };
    try {
      await within(bridge.submit('Calculate the fixture and verify it'));
      assert.equal(calls,3);
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir,'computed.json'),'utf8')),{n:42});
      assert.deepEqual(approved.filter(x=>x.startsWith('bash: ')),pairs.flatMap(p=>[p.command,...(p.onSuccess?[p.onSuccess]:[])]).map(s=>'bash: '+s));
      assert.match(JSON.stringify(requests.at(-1).messages),/supplement.*verified/);
      assert(requests.at(-1).tools.some(t=>t.function.name==='checked_run'));
    } finally { off(); modelReply=()=>({content:'KERNEL_REPLY_OK'}); }
  });
  await check('pending steering stops a standalone check before its next command launches', async () => {
    const next='printf unexpected > should-not-start.txt';
    const off=bridge.onEvent(({name,payload})=>{
      if(name!=='permission:request')return;
      if(payload.title==='bash: '+next) assert(bridge.steer('Pause before proceeding','stop-next'));
      queueMicrotask(()=>bridge.decidePermission(payload.requestId,'approved'));
    });
    let n=0;
    modelReply=()=>n++?{content:'PAUSED'}:{tool_calls:[{index:0,id:'steer-pair',type:'function',function:{name:'checked_run',arguments:JSON.stringify({command:'printf first',onSuccess:next})}}]};
    try {
      await within(bridge.submit('Check standalone steering'));
      assert.match(JSON.stringify(requests.at(-1).messages),/Pause before proceeding/);
      await assert.rejects(fs.access(path.join(dir,'should-not-start.txt')),{code:'ENOENT'});
    } finally {off(); modelReply=()=>({content:'KERNEL_REPLY_OK'});}
  });
  await check('independent edits in one model reply retain separate decisions and receipts', async () => {
    const paths = ['left.txt','right.txt'].map(name => path.join(dir,name));
    for (const file of paths) await fs.writeFile(file,'before');
    const ids = new Set();
    const off = bridge.onEvent(event => {
      if (event.name !== 'permission:request') return;
      const id = event.payload.requestId;
      ids.add(id);
      queueMicrotask(() => bridge.decidePermission(id, ids.size === 1 ? 'approved' : 'denied'));
    });
    let turn = 0;
    modelReply = () => {
      const name = ['read_file','edit_file'][turn++];
      return !name ? {content:'END_BATCH'} : {tool_calls:paths.map((file,index) => ({index, id:`fixture_${name}_${index}`, type:'function', function:{name, arguments:JSON.stringify(name==='read_file'?{path:file}:{path:file,old_text:'before',new_text:'after'})}}))};
    };
    try {
      await within(bridge.submit('Edit the two fixture files'));
      assert.equal(ids.size,2);
      assert.deepEqual((await Promise.all(paths.map(p=>fs.readFile(p,'utf8')))).sort(),['after','before']);
      const receipts = requests.at(-1).messages.filter(m=>m.role==='tool' && m.tool_call_id.startsWith('fixture_edit_file_'));
      assert.equal(new Set(receipts.map(m=>m.tool_call_id)).size,2);
    } finally { off(); modelReply = () => ({content:'KERNEL_REPLY_OK'}); }
  });
  await check('one reply can edit then verify; failed or denied edits stop dependent calls', async () => {
    for (const mode of ['split','success','miss','deny','check-fails','misordered','intercept','steer','detach','late-edit','split-detach','copy-detach','bad-check','bad-edit','bad-command','command-only']) {
      const split=['split','split-detach','copy-detach'].includes(mode), detach=mode==='detach'||mode.endsWith('-detach');
      const files = ['a','b'].map(id=>path.join(dir,`batch-${mode}-${id}.txt`));
      for (const p of files) await fs.writeFile(p,'original');
      const approvals=[];
      const detached = Promise.withResolvers();
      const undo=mode==='late-edit' ? bridge.core.handlers.advise('tool:dispatch',async (next,ctx)=>{
        const result=await next(ctx);
        if (ctx.name==='edit_file' && ctx.args.path===files[0]) {
          bridge.core.bus.emit('agent:tool-detach',{toolCallId:'combo_late-edit_1'});
          await new Promise(resolve=>setImmediate(resolve));
        }
        return result;
      }) : detach ? bridge.core.handlers.advise('tool:dispatch',async (next,ctx)=>{
        const result=next(mode==='copy-detach'&&ctx.name==='checked_run'?{...ctx,args:{...ctx.args}}:ctx);
        if (ctx.name==='bash' && ctx.args.command===testCommand)
          bridge.core.bus.emit('agent:tool-detach',{toolCallId:`combo_${mode}_3`});
        if (ctx.name==='checked_run') detached.resolve(result);
        return result;
      }) : mode==='intercept' ? bridge.core.handlers.advise('tool:dispatch',(next,ctx)=>ctx.name==='edit_file'
        ? {isError:false,exitCode:0,content:'Edited '+ctx.args.path} : next(ctx)) : undefined;
      const off=bridge.onEvent(({name,payload})=>{
        if (name!=='permission:request') return;
        approvals.push(payload.title);
        if (mode==='steer' && payload.title===`edit_file: ${files[0]}`) bridge.steer('Pause this batch','pause-batch');
        const decision=mode==='deny' && payload.title===`edit_file: ${files[1]}` ? 'denied' : 'approved';
        queueMicrotask(()=>bridge.decidePermission(payload.requestId,decision));
      });
      let replies=0;
      const testCommand=mode==='check-fails'?'exit 9':`node -e "if(!['a','b'].every(x=>require('fs').readFileSync('batch-${mode}-'+x+'.txt','utf8')==='changed'))process.exit(5)"`;
      const final=`printf verified > batch-${mode}.ok`;
      const call=(name,args,index)=>({index,id:`combo_${mode}_${index}`,type:'function',function:{name,arguments:JSON.stringify(args)}});
      modelReply=()=>{
        replies++;
        if (replies===1) return {tool_calls:[call('read_files',{files:files.map(path=>({path}))},0)]};
        const command=mode==='bad-command'?{toString:null}:testCommand;
        const verify=call('checked_run',mode==='bad-check'?1:mode==='command-only'?{command}:{command,onSuccess:final},3);
        if (split && replies===3) return {tool_calls:[{...verify,index:0}]};
        if (replies!==2) return {content:'BATCH_DONE'};
        const edits=files.map((path,i)=>call('edit_file',{path,old_text:mode==='miss'&&!i?'absent':'original',new_text:'changed'},i+1));
        if (mode==='bad-edit') edits[0]=call('edit_file',null,1);
        if (split) return {tool_calls:edits.map((v,index)=>({...v,index}))};
        return {tool_calls:(mode==='misordered'?[verify,...edits]:[...edits,verify]).map((v,index)=>({...v,index}))};
      };
      try {
        await within(bridge.submit('Apply the two fixture edits and only then run the checks: '+mode));
        assert.equal(replies,split?4:3,'read, edit+check, answer');
        const receipts=requests.at(-1).messages.filter(m=>m.role==='tool'&&m.tool_call_id.startsWith(`combo_${mode}_`)&&!m.tool_call_id.endsWith('_0'));
        assert.equal(receipts.length,3); assert.equal(new Set(receipts.map(m=>m.tool_call_id)).size,3,'keep every tool receipt');
        if (mode==='late-edit') assert.match(receipts.find(m=>m.tool_call_id.endsWith('_1')).content,/background as job/);
        if (detach) {
          assert.match(receipts.find(m=>m.tool_call_id.endsWith('_3')).content,/background as job/);
          const settled=await within(detached.promise);
          assert.equal(settled.isError,true,mode+': detached check must not begin another step');
        }
        const passed=mode==='success'||mode==='split', ran=passed||mode==='check-fails'||detach;
        const edited=ran||mode==='bad-check'||mode==='bad-command'||mode==='command-only';
        if (mode==='bad-command'||mode==='command-only') assert(!approvals.some(s=>s.startsWith('checked_run: ')));
        if (mode==='command-only') assert.match(receipts.find(m=>m.tool_call_id.endsWith('_3')).content,/Check not run.*do not replay edits/);
        if (edited) assert.deepEqual(approvals.filter(s=>s.startsWith('edit_file: ')),files.map(f=>'edit_file: '+f));
        if (mode==='bad-edit') assert.deepEqual(approvals,[]);
        assert.deepEqual(approvals.filter(s=>s.startsWith('bash: ')),ran?['bash: '+testCommand,...(passed?['bash: '+final]:[])]:[],mode);
        if (!ran) assert.match(receipts.find(m=>m.tool_call_id.endsWith('_3')).content,/not run/i);
        if (passed) assert.equal(await fs.readFile(path.join(dir,`batch-${mode}.ok`),'utf8'),'verified');
        else await assert.rejects(fs.stat(path.join(dir,`batch-${mode}.ok`)),{code:'ENOENT'});
        assert.deepEqual(await Promise.all(files.map(p=>fs.readFile(p,'utf8'))),edited?['changed','changed']:[mode==='deny'||mode==='late-edit'?'changed':'original','original']);
      } finally { undo?.(); off(); modelReply=()=>({content:'KERNEL_REPLY_OK'}); }
    }
  });
  await check('locate and read uses one model call, two native dispatches, and stops on revocation',async()=>{
    const folder=path.join(dir,'lookups');await fs.mkdir(folder);
    await fs.writeFile(path.join(folder,'one spec.md'),'LOCATED_LINE\nsecond');
    for(const mode of ['normal','revoke','deny','shadow']) {
      const id='lookup_'+mode,dispatch=[];let revoked=false,replies=0;
      const filter=view=>!revoked ? view : {...view,tools:view.tools.flatMap(t=>t.name!=='read_file'?[t]:mode==='shadow'?[{...t,execute:()=>{throw Error('shadowed');}}]:[])};
      bridge.core.bus.onPipe('agent:tools:visible',filter);
      const undo=bridge.core.handlers.advise('tool:dispatch',async(next,ctx)=>{
        if(['ls','read_file'].includes(ctx.name))dispatch.push(ctx.name);
        const result=await next(ctx);
        if(ctx.name==='ls') {
          if(mode==='revoke'||mode==='shadow')revoked=true;
          if(mode==='deny')return {content:'Permission denied',exitCode:1,isError:true};
        }
        return result;
      });
      modelReply=()=>++replies===1?{tool_calls:[{index:0,id,type:'function',function:{name:'locate_read',arguments:JSON.stringify({path:'lookups',pattern:'*spec*.md',limit:1})}}]}:{content:'LOOKUP_DONE'};
      try {
        await within(bridge.submit('Read the single local spec: '+mode));
        const receipt=(await bridge.snapshot()).messages.find(m=>m.role==='tool'&&m.tool_call_id===id);
        const wire=requests.at(-1).messages.find(m=>m.role==='tool'&&m.tool_call_id===id);
        assert.equal(replies,2);assert(receipt && wire?.content.includes(receipt.content),mode);
        assert.deepEqual(dispatch,mode==='normal'?['ls','read_file']:['ls'],mode);
        if(mode==='normal')assert.deepEqual(JSON.parse(receipt.content),{read:true,path:path.join('lookups','one spec.md'),text:'1\tLOCATED_LINE\n[1 more lines, use offset=2 to continue]'});
        else {assert.match(receipt.content,/^Error:/);assert.doesNotMatch(receipt.content,/LOCATED_LINE/);}
      } finally {undo();bridge.core.bus.offPipe('agent:tools:visible',filter);modelReply=()=>({content:'KERNEL_REPLY_OK'});}
    }
  });
  await check('structured edit plan uses one call, native approval, confirmed writes and conditional checks', async () => {
    for (const mode of ['both','one','edits','unread','alias','bad','miss','denied','steer','intercept','drift','check-error','detach','mixed','null','encoding','cached','cancel','denied-check','denied-final','prior-drift','revoke','revoke-shell','located','withheld','copied','withheld-range','copy-check','json-check','json-bash']) {
      const files = ['a','b'].map(x=>path.join(dir,`plan-${mode}-${x}`));
      for (const f of files) await fs.writeFile(f,'original');
      const binary=Buffer.concat([Buffer.from('original'),Buffer.from([0xff])]);
      if(mode==='encoding')await fs.writeFile(files[0],binary);
      const edits=files.map(path=>({path,old_text:'original',new_text:'changed'}));
      if(mode==='alias') edits[1].path=files[0];
      if(mode==='bad') edits[1].new_text=false;
      if(mode==='miss') edits[1].old_text='missing';
      const marker=path.join(dir,`plan-${mode}.ok`);
      const cloneCheck=['copy-check','json-check','json-bash'].includes(mode);
      const command=cloneCheck?`printf started > plan-${mode}.ok`:mode==='check-error'?'exit 9':`node -e "if(!['a','b'].every(x=>require('fs').readFileSync('plan-${mode}-'+x,'utf8')==='changed'))process.exit(5)"`;
      const onSuccess=`printf done > plan-${mode}.ok`;
      const args={edits,...(mode==='edits'?{}:{command}),...(['one','edits'].includes(mode)?{}:{onSuccess})};
      const approvals=[], id='plan_'+mode, detached=Promise.withResolvers();
      let revoked;
      const filter=view=>revoked?{...view,tools:view.tools.filter(t=>t.name!==revoked)}:view;
      bridge.core.bus.onPipe('agent:tools:visible',filter);
      const off=bridge.onEvent(({name,payload:p})=>{
        if (name!=='permission:request') return;
        approvals.push(p.title);
        const second=p.title==='edit_file: '+files[1];
        if(second && mode==='revoke') revoked='edit_file';
        if(mode==='revoke-shell' && p.title==='bash: '+command) revoked='bash';
        if(cloneCheck && p.title==='bash: '+command) revoked='edit_file';
        if(second && mode==='cancel') return queueMicrotask(()=>bridge.cancel());
        if(mode==='denied-check' && p.title==='checked_run: '+command) return queueMicrotask(()=>bridge.decidePermission(p.requestId,'denied'));
        if(mode==='denied-final' && p.title==='bash: '+onSuccess) return queueMicrotask(()=>bridge.decidePermission(p.requestId,'denied'));
        if(second && mode==='steer') bridge.steer('Stop this plan','stop-plan');
        if(second && mode==='copied')return void fs.writeFile(files[1],'external\noriginal').then(()=>bridge.decidePermission(p.requestId,'approved'));
        if(second && (mode==='drift'||mode==='prior-drift')) fs.writeFile(files[mode==='drift'?1:0],'external').then(()=>bridge.decidePermission(p.requestId,'approved'));
        else queueMicrotask(()=>bridge.decidePermission(p.requestId,second && mode==='denied'?'denied':'approved'));
      });
      const undo=bridge.core.handlers.advise('tool:dispatch',async(next,ctx)=>{
        if(cloneCheck && ctx.name===(mode==='json-bash'?'bash':'checked_run'))
          return next({...ctx,args:mode==='copy-check'?{...ctx.args}:JSON.parse(JSON.stringify(ctx.args))});
        if(mode==='copied' && ctx.name==='edit_file' && ctx.args.path===files[1])return next({...ctx,args:{...ctx.args}});
        if(mode==='intercept' && ctx.name==='edit_file')return {content:'Edited',exitCode:0,isError:false};
        const result=await next(ctx);
        if(mode==='withheld' && ctx.name==='read_file' && ctx.args.path===files[0]) return {content:'withheld',isError:true,exitCode:1};
        if(mode==='detach' && ctx.name==='edit_file' && ctx.args.path===files[0]) bridge.core.bus.emit('agent:tool-detach',{toolCallId:id});
        if(mode==='detach' && ctx.name==='edit_batch')detached.resolve(result);
        return result;
      });
      const call=(name,args,id,index=0)=>({index,id,type:'function',function:{name,arguments:JSON.stringify(args)}});
      let replies=0;
      const release=mode==='withheld-range' && bridge.core.handlers.advise('tool:execute',async(next,ctx)=>{
        const result=await next(ctx);
        return ctx.name==='read_file' && ctx.args.path===files[0]?{content:'withheld',isError:true,exitCode:1}:result;
      });
      const readPair=tag=>({tool_calls:files.map((path,i)=>call('read_file',{path},tag+i,i))});
      if(mode==='cached') {
        modelReply=()=>!replies++?readPair('precache'):{content:'READ_DONE'};
        await within(bridge.submit('Read both files without editing'));replies=0;
      }
      modelReply=()=>{
        if(++replies===1 && mode!=='unread') {
          if(mode==='located'||mode==='withheld')return {tool_calls:files.map((f,i)=>call('locate_read',{pattern:path.basename(f)},id+'_lookup'+i,i))};
          return mode==='cached'?readPair('cached'):{tool_calls:[call('read_files',{files:files.map(path=>({path}))},id+'_read')]};
        }
        if(replies===(mode==='unread'?1:2))return {tool_calls:[call('edit_batch',mode==='null'?null:args,id),...(mode==='mixed'?[call('bash',{command:onSuccess},id+'_extra',1)]:[])]};
        return {content:'PLAN_DONE'};
      };
      try {
        const answer=await within(bridge.submit('Read and edit the two fixture files and verify: '+mode));
        const history=(await bridge.snapshot()).messages;
        const receipt=history.find(m=>m.role==='tool' && m.tool_call_id===id);
        if(mode==='cancel')assert.equal(answer.stopReason,'cancelled');
        else assert(receipt && requests.at(-1).messages.some(m=>m.tool_call_id===id && m.content.includes(receipt.content)),mode+': matching stored and projected receipts');
        if(mode==='cached')assert.equal(history.filter(m=>m.role==='tool' && m.tool_call_id.startsWith('cached') && m.content.includes('File unchanged')).length,2);
        if(mode==='null')assert.match(receipt.content,/Not run/);
        if(mode==='denied-check') {
          assert(approvals.includes('checked_run: '+command));
          const plan=JSON.parse(receipt.content.slice(7));
          assert.deepEqual(plan.edits,['written','written']);
          assert.equal(plan.reason,'check permission denied');
          assert.match(plan.status,/stopped/);
        }
        if(mode==='denied-final')assert.deepEqual(JSON.parse(receipt.content.slice(7)).checks.steps.map(s=>s.ok),[true,false]);
        if(mode==='withheld-range') {
          const rows=JSON.parse(history.find(m=>m.tool_call_id===id+'_read').content.slice(7));
          assert.deepEqual(rows.map(r=>r.ok),[false,true]);
          assert.deepEqual(approvals.filter(x=>x.startsWith('edit_file:')),[]);
          assert.match(receipt.content,/Not run/);
        }
        if(mode==='copied') {
          assert.equal(await fs.readFile(files[1],'utf8'),'external\noriginal');
          assert.equal(JSON.parse(receipt.content.slice(7)).checks,'not_run');
        }
        if(mode==='withheld') {
          assert.match(history.find(m=>m.role==='tool' && m.tool_call_id===id+'_lookup0').content,/^Error:/);
          // The generic outer permission precedes edit_batch.execute; no nested action may start.
          assert.deepEqual(approvals,['edit_batch: '+command]);assert.match(receipt.content,/^Error: Not run:/);
        }
        const success=['both','one','edits','cached','located'].includes(mode), checked=['both','one','check-error','cached','denied-final','located'].includes(mode);
        if(mode==='detach')assert.equal((await within(detached.promise)).isError,true);
        if(success){
          assert.equal(replies,3);
          const plan=JSON.parse(receipt.content);
          assert.deepEqual(plan.edits,['written','written']);
          assert.equal(plan.checks?.steps.length??0,mode==='edits'?0:mode==='one'?1:2);
        } else if(['denied','miss','steer','drift','revoke','prior-drift'].includes(mode)) {
          assert.match(receipt.content,/^Error: /);
          const plan=JSON.parse(receipt.content.slice(7));assert.equal(plan.edits[0],'written');assert.notEqual(plan.edits[1],'written');assert.match(plan.status,/stop/i);
          assert.equal(plan.checks,'not_run');
          if(mode==='denied')assert.equal(plan.reason,'permission denied');
          if(mode==='miss')assert.equal(plan.reason,'old_text not found');
        } else if(mode==='revoke-shell') {
          const plan=JSON.parse(receipt.content.slice(7));assert.match(plan.status,/stop/i);
          assert(!plan.checks.steps.some(s=>s.ok));
        }
        if(cloneCheck){
          await assert.rejects(fs.stat(marker),{code:'ENOENT'},mode);
          assert.match(receipt.content,/^Error: /);assert.deepEqual(JSON.parse(receipt.content.slice(7)).edits,['written','written']);
        }
        const written=success||checked||cloneCheck||mode==='revoke-shell'||mode==='denied-check'?2:['miss','denied','steer','drift','detach','cancel','revoke','copied'].includes(mode)?1:0;
        assert.deepEqual(await Promise.all(files.map(f=>fs.readFile(f))),[mode==='encoding'?binary:Buffer.from(mode==='prior-drift'?'external':written?'changed':'original'),Buffer.from(mode==='copied'?'external\noriginal':mode==='drift'?'external':written===2?'changed':'original')],mode);
        if(success)assert.deepEqual(approvals.filter(x=>x.startsWith('edit_file:')),files.map(f=>'edit_file: '+f));
        assert.deepEqual(approvals.filter(x=>x.startsWith('bash:')),checked||mode==='revoke-shell'||mode==='copy-check'||mode==='json-bash'?['bash: '+command,...(['both','cached','denied-final','located'].includes(mode)?['bash: '+onSuccess]:[])]:[],mode);
        if(mode==='both'||mode==='cached'||mode==='located')assert.equal(await fs.readFile(marker,'utf8'),'done');
        else await assert.rejects(fs.stat(marker),{code:'ENOENT'});
      } finally {if(release)release();bridge.core.bus.offPipe('agent:tools:visible',filter);undo();off();modelReply=()=>({content:'KERNEL_REPLY_OK'});}
    }
  });
  await check('deferred protocol unwraps a standalone edit plan and excludes mixed calls',async()=>{
    const {setSessionOverlay,clearSessionOverlay}=await import('../node_modules/agent-sh/dist/core/settings.js');
    const pair=['left','right'].map(f=>path.join(dir,'deferred-'+f));
    const edits=pair.map(path=>({path,old_text:'old',new_text:'new'}));
    for(const file of pair)await fs.writeFile(file,'\uFEFFold\r\n');
    setSessionOverlay({toolMode:'deferred'});
    const b=new AshBridge({cwd:dir,provider:'compat',model:'compat-model'});bridges.add(b);
    let deny=false;
    const approvals=[];
    const off=b.onEvent(({name,payload:p})=>{if(name==='permission:request'){
      approvals.push(p.title);
      queueMicrotask(()=>b.decidePermission(p.requestId,deny && p.title.startsWith('edit_file:')?'denied':'approved'));
    }});
    try {
      await within(b.ready());
      const call=(name,args,index,id)=>({name,index,id,type:'function',function:{name,arguments:JSON.stringify(args)}});
      for(const mixed of [true,false]){
        const id='deferred-'+mixed;let n=0;
        modelReply=()=>{
          if(++n===1)return {tool_calls:pair.map((path,i)=>call('read_file',{path},i,id+'read'+i))};
          if(n===2)return {tool_calls:[call('use_extension',{name:'edit_batch',args:{edits}},0,id),...(mixed?[call('bash',{command:'printf bad > deferred-marker'},1,id+'also')]:[])]};
          return {content:'DONE'};
        };
        await within(b.submit('Read and update both fixtures: '+id));
        assert(requests.at(-1).tools.some(t=>t.function.name==='use_extension'));
        assert.equal(n,3);
        assert.deepEqual(await Promise.all(pair.map(f=>fs.readFile(f,'utf8'))),Array(2).fill(mixed?'\uFEFFold\r\n':'\uFEFFnew\r\n'));
        await assert.rejects(fs.stat(path.join(dir,'deferred-marker')),{code:'ENOENT'});
      }
      for(deny of [true,false]) {
        approvals.length=0;let n=0;
        const id='dependent-'+deny;
        modelReply=()=>++n===1?{tool_calls:[call('edit_file',{path:pair[0],old_text:'new',new_text:'ok'},0,id+'edit'),
          call('use_extension',{name:'checked_run',args:{command:'printf check',onSuccess:'printf done > deferred-marker'}},1,id)]}:{content:'DONE'};
        await within(b.submit('Verify only after editing: '+id));
        const receipt=(await b.snapshot()).messages.find(m=>m.tool_call_id===id);
        assert.equal(approvals.filter(t=>t.startsWith('bash:')).length,deny?0:2);
        if(deny){assert.match(receipt.content,/Not run/);await assert.rejects(fs.stat(path.join(dir,'deferred-marker')),{code:'ENOENT'});}
        else assert.equal(await fs.readFile(path.join(dir,'deferred-marker'),'utf8'),'done');
      }
    } finally {off();modelReply=()=>({content:'KERNEL_REPLY_OK'});clearSessionOverlay('toolMode');await b.close();bridges.delete(b);}
  });
  await check('main stream never dispatches interrupted calls or replays visible text',async()=>{
    let runs=0;
    const name='fixture_optional';
    bridge.extCtx.agent.registerTool({name,description:'Count calls',input_schema:{type:'object'},
      async execute(){runs++;return {content:'counted',exitCode:0,isError:false};}});
    const observations=[];
    for(const mode of ['length','eof','malformed','partial','content_filter','empty','array']) {
      let calls=0,shown='';
      const off=bridge.onEvent(e=>{
        if(e.name==='agent:response-chunk')shown+=e.payload.blocks.map(b=>b.text??'').join('');
      });
      const before=runs;
      modelReply=()=>++calls>1?{content:'VISIBLE_FINISH'}:mode==='partial'?{content:'VISIBLE_'}:
        {tool_calls:[{index:0,id:'truncated-'+mode,type:'function',function:{name,arguments:({malformed:'{"key":',empty:'',array:'[]'})[mode]??'{}'}}]};
      cutModelStream=()=>calls===1 && (['malformed','empty','array'].includes(mode)?'stop':mode);
      try {
        const error=await within(bridge.submit('Check interruption: '+mode)).then(()=>'',e=>e.message);
        if(mode==='empty') {assert.equal(error,'');assert.equal(runs-before,1);assert.equal(calls,2);continue;}
        if(mode==='array') {
          observations.push({mode,ran:runs-before,receipt:requests.at(-1).messages.find(m=>m.tool_call_id==='truncated-array')?.content});
          continue;
        }
        observations.push({mode,ran:runs-before,shown,error,calls});
      } finally {off();cutModelStream=undefined;modelReply=()=>({content:'KERNEL_REPLY_OK'});}
    }
    const {setSessionOverlay,clearSessionOverlay}=await import('../node_modules/agent-sh/dist/core/settings.js');
    setSessionOverlay({toolMode:'inline'});
    const inline=new AshBridge({cwd:dir,provider:'compat',model:'compat-model'});bridges.add(inline);
    try {
      await within(inline.ready());
      inline.extCtx.agent.registerTool({name,description:'Count calls',input_schema:{type:'object'},
        async execute(){runs++;return {content:'counted',exitCode:0,isError:false};}});
      for(const mode of ['stop','eof','length']){
        const before=runs;let calls=0;
        modelReply=()=>({content:++calls===1?'```tool\n{"tool":"fixture_optional"}\n```':'OK'});
        cutModelStream=()=>calls===1 && mode;
        const error=await within(inline.submit('inline '+mode)).then(()=>'',e=>e.message);
        if(mode==='stop'){assert.equal(error,'');assert.equal(runs-before,1);continue;}
        observations.push({mode:'inline-'+mode,ran:runs-before,error,calls});
      }
    } finally {cutModelStream=undefined;modelReply=()=>({content:'KERNEL_REPLY_OK'});clearSessionOverlay('toolMode');await inline.close();bridges.delete(inline);}
    assert.deepEqual(observations.map(o=>[o.mode,o.ran]),['length','eof','malformed','partial','content_filter','array','inline-eof','inline-length'].map(mode=>[mode,0]));
    for(const {mode,error,shown,calls,receipt} of observations){
      if(mode==='array'){assert.match(receipt,/expected tool arguments to be a JSON object/i);continue;}
      assert.equal(calls,1,mode);
      if(!mode.startsWith('inline'))assert.equal(shown,mode==='partial'?'VISIBLE_':'');
      assert.match(error,mode==='partial'?/terminated|connection|interrupted|closed|network/i:mode==='malformed'?/invalid JSON arguments/i:/incomplete model tool-call/i);
    }
  });
  const committedTool = {
    name: 'fixture_append_once', description: 'Append a receipt in the test directory', modifiesFiles: true,
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    execute: async ({ path: target }) => {
      assert.equal(path.dirname(target), dir);
      await fs.appendFile(target, 'one write\n');
      return { content: 'COMMITTED_TOOL_RECEIPT', exitCode: 0, isError: false };
    },
  };
  bridge.extCtx.agent.registerTool(committedTool);
  await check('one oversized tool packet rejects the entire response without retrying the parent or a forked child', async () => {
    const target = path.join(dir, 'guard-should-not-run.txt');
    const calls = [committedTool.name, 'jobs'].map((name, index) => ({index, id:'size-guard-'+index, type:'function',
      function:{name, arguments:JSON.stringify(index ? {action:'list', extra:Array.from({length:3000}, (_,i)=>i)} : {path:target})}}));
    let dispatched = 0;
    const off = bridge.onEvent(e => {
      if (e.name === 'agent:tool-started' || e.name === 'permission:request') dispatched++;
      if (e.name === 'permission:request') queueMicrotask(() => bridge.decidePermission(e.payload.requestId, 'denied'));
    });
    try {
      for (const child of [false,true]) {
        let attempts = 0;
        modelReply = () => ++attempts === 1 ? {tool_calls:calls} : {content:'UNEXPECTED_RETRY'};
        const run = child ? bridge.core.handlers.call('subagent:run', {task:'Bound this child response', tools:[committedTool], maxIterations:2})
          : bridge.submit('Reject this oversized tool response');
        await assert.rejects(within(run), /tool argument size limit/i);
        assert.equal(attempts, 1);
        assert.equal(dispatched, 0);
      }
      await assert.rejects(fs.stat(target), {code:'ENOENT'});
    } finally { off(); modelReply = () => ({content:'KERNEL_REPLY_OK'}); }
  });
  await check('child rejects a runaway follow-up without replaying the prior write or losing reported usage', async () => {
    const target = path.join(dir, 'guard-prior.txt');
    const task = 'Commit once then reject a looping parameter';
    const write = {index:0, id:'guard-prior', type:'function', function:{name:committedTool.name, arguments:JSON.stringify({path:target})}};
    let attempts = 0, approvals = 0, done;
    const off = bridge.onEvent(({name,payload}) => {
      if (name === 'permission:request') {
        approvals++;
        queueMicrotask(() => bridge.decidePermission(payload.requestId, approvals === 1 ? 'approved' : 'denied'));
      }
      if (name === 'subagent:done' && payload.task === task) done = payload;
    });
    try {
      modelReply = () => ++attempts === 1 ? {tool_calls:[write]} : {
        earlyUsage:{prompt_tokens:20,completion_tokens:11,total_tokens:31},
        tool_calls:[{...write,id:'pending',function:{name:committedTool.name,arguments:'{"path":"'+'loop/'.repeat(6000)}}],
      };
      await assert.rejects(within(bridge.core.handlers.call('subagent:run',{task,tools:[committedTool],maxIterations:3})), /tool argument repetition/i);
      assert.equal(attempts,2);
      assert.equal(approvals,1);
      assert.equal(await fs.readFile(target,'utf8'),'one write\n');
      assert.equal(requests.at(-1).messages.filter(m=>m.tool_call_id==='guard-prior' && m.content==='COMMITTED_TOOL_RECEIPT').length,1);
      assert.match(done.error,/tool argument repetition/i);
      assert.equal(done.tokensUsed,14,'prior 3 plus the rejected stream’s reported 11');
    } finally {off(); modelReply = () => ({content:'KERNEL_REPLY_OK'});}
  });
  for (const mode of ['synchronous', 'background']) await check('subagent retries the interrupted request without repeating a completed tool (' + mode + ')', async () => {
    const task = 'Resume the ' + mode + ' fixture after a model stream interruption';
    const target = path.join(dir, 'subagent-retry-' + mode + '.txt');
    const hasReceipt = data => data.messages.some(message => message.role === 'tool' && message.content === 'COMMITTED_TOOL_RECEIPT');
    let cut = false, approvals = 0, toolStarts = 0, settled;
    const terminal = new Promise(resolve => { settled = resolve; });
    const off = bridge.onEvent(event => {
      if (event.name === 'permission:request') {
        approvals++;
        queueMicrotask(() => bridge.decidePermission(event.payload.requestId, 'approved'));
      }
      if (event.name === 'agent:tool-started' && event.payload.name === committedTool.name) toolStarts++;
      if (event.name === 'subagent:done' && event.payload.task === task) settled(event.payload);
    });
    const before = requests.length;
    modelReply = data => hasReceipt(data) ? { content: cut ? 'RECOVERED_CHILD' : 'ABANDONED_CHILD_FRAGMENT' }
      : { tool_calls: [{ index: 0, id: 'fixture-tool', type: 'function', function: { name: committedTool.name, arguments: JSON.stringify({ path: target }) } }] };
    cutModelStream = data => {
      if (cut || !hasReceipt(data)) return false;
      cut = true;
      return true;
    };
    try {
      const result = await within(bridge.core.handlers.call('subagent:run', { task, tools: [committedTool], maxIterations: 3, async: mode === 'background' }));
      if (mode === 'background') assert.match(result, /^Started background job #\d+ /);
      else {
        assert.match(result, /RECOVERED_CHILD/);
        assert.doesNotMatch(result, /ABANDONED_CHILD_FRAGMENT/);
      }
      const done = await within(terminal);
      assert.equal(done.error, undefined);
      assert.equal(done.cancelled, undefined);
      assert.equal(done.degraded, null);
      assert.equal(done.tokensUsed, 6, 'charge the two successful model rounds once each');
      const rounds = requests.slice(before);
      assert.deepEqual(rounds.map(hasReceipt), [false, true, true]);
      assert.deepEqual(rounds[1].messages, rounds[2].messages);
      assert.equal(approvals, 1);
      assert.equal(toolStarts, 1);
      assert.equal(await fs.readFile(target, 'utf8'), 'one write\n');
      if (mode === 'background') {
        assert.equal(done.resumable, true);
        cutModelStream = undefined;
        modelReply = () => ({ content: 'BACKGROUND_CONTINUATION_OK' });
        const continued = await within(bridge.core.handlers.call('subagent:resume', {
          id: done.subagentId, task: 'Report the background receipt.'
        }));
        assert.match(continued, /BACKGROUND_CONTINUATION_OK/);
        assert.equal(requests.length, before + 4);
        assert(hasReceipt(requests.at(-1)));
        assert.equal(toolStarts, 1);
        assert.equal(await fs.readFile(target, 'utf8'), 'one write\n');
      }
    } finally {
      off();
      cutModelStream = undefined;
      modelReply = () => ({ content: 'KERNEL_REPLY_OK' });
    }
  });
  await check('subagent never dispatches a tool received before an unterminated clean SSE close', async () => {
    const target = path.join(dir, 'subagent-clean-eof.txt');
    const hasReceipt = data => data.messages.some(message => message.role === 'tool' && message.tool_call_id === 'committed-call');
    const write = id => ({ tool_calls: [{ index: 0, id, type: 'function', function: {
      name: committedTool.name, arguments: JSON.stringify({ path: target }),
    } }] });
    let cut = false, approvals = 0;
    const off = bridge.onEvent(event => {
      if (event.name !== 'permission:request') return;
      approvals++;
      queueMicrotask(() => bridge.decidePermission(event.payload.requestId, 'approved'));
    });
    const before = requests.length;
    modelReply = data => !hasReceipt(data) ? write('committed-call') : !cut ? write('uncommitted-call') : { content: 'CLEAN_EOF_RECOVERED' };
    cutModelStream = data => {
      if (cut || !hasReceipt(data)) return false;
      cut = true;
      return 'eof';
    };
    try {
      const result = await within(bridge.core.handlers.call('subagent:run', {
        task: 'Recover a receipt after the partial tool stream closed', tools: [committedTool], maxIterations: 3,
      }));
      assert.match(result, /CLEAN_EOF_RECOVERED/);
      const rounds = requests.slice(before);
      assert.deepEqual(rounds.map(hasReceipt), [false, true, true]);
      assert.deepEqual(rounds[1].messages, rounds[2].messages);
      assert(!JSON.stringify(rounds[2].messages).includes('uncommitted-call'));
      assert.equal(approvals, 1);
      assert.equal(await fs.readFile(target, 'utf8'), 'one write\n');
    } finally {
      off();
      cutModelStream = undefined;
      modelReply = () => ({ content: 'KERNEL_REPLY_OK' });
    }
  });
  const subagentProbeName = 'subagent_cancel_probe';
  const subagentProbeDelta = () => ({
    content: 'UNFINISHED_CHILD_TEXT',
    tool_calls: [{ index: 0, id: 'cancel-probe', type: 'function', function: { name: subagentProbeName, arguments: '{}' } }],
  });
  let onSubagentProbe;
  const subagentProbe = {
    name: subagentProbeName, description: 'Local subagent lifecycle probe', input_schema: { type: 'object', properties: {} },
    execute: async (_args, _onChunk, ctx) => {
      await onSubagentProbe?.(ctx.signal);
      return { content: 'PROBE_RESULT', exitCode: 0, isError: false };
    },
  };
  bridge.extCtx.agent.registerTool(subagentProbe);
  for (const mode of ['synchronous', 'background', 'timeout', 'swarm']) {
    await check('bridge settles real subagent cancellation consistently (' + mode + ')', async () => {
      const controller = new AbortController();
      const started = [], done = [];
      let settled;
      const children = mode === 'swarm' ? 2 : 1;
      const donePromise = new Promise(resolve => { settled = resolve; });
      const off = bridge.onEvent(event => {
        if (event.name === 'subagent:started') started.push(event.payload);
        if (event.name === 'subagent:done') {
          done.push(event.payload);
          if (done.length === children) settled();
        }
      });
      let probeCalls = 0;
      const probeSignals = [];
      onSubagentProbe = async signal => {
        probeSignals.push(signal);
        if (++probeCalls < children) {
          if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
          return;
        }
        if (mode === 'background') bridge.cancel(); // No parent turn is active.
        else if (mode === 'timeout') controller.abort(new DOMException('fixture deadline', 'TimeoutError'));
        else controller.abort();
      };
      modelReply = subagentProbeDelta;
      try {
        const task = 'Cancellation fixture ' + mode;
        const before = requests.length;
        if (mode === 'swarm') {
          const tool = bridge.extCtx.agent.getTools().find(tool => tool.name === 'spawn_agent');
          const aggregate = await within(tool.execute({ tasks: ['first', 'second'].map(item => ({agent:'worker', task:task+' '+item})) }, undefined, { signal: controller.signal }));
          assert.match(aggregate.content, /2 subagents: 0 done, 2 failed/);
          assert.equal(aggregate.content.match(/Subagent error: .*abort/gi)?.length, 2);
          assert(!aggregate.content.includes('UNFINISHED_CHILD_TEXT'));
        } else {
          const result = await within(bridge.core.handlers.call('subagent:run', {
            task, tools: [subagentProbe], maxIterations: 2, signal: controller.signal, async: mode === 'background',
          }));
          if (mode === 'background') assert.match(result, /^Started background job #\d+ /);
          else if (mode === 'timeout') {
            assert.equal(result.subagentTimedOut, true);
            assert.match(result.message, /timeout after 20min/);
          } else assert.deepEqual(result, { subagentCancelled: true, message: 'Subagent cancelled.' });
        }
        await within(donePromise);
        assert.equal(requests.length - before, children, 'cancellation must not retry model requests');
        assert.equal(probeCalls, children);
        assert(probeSignals.every(signal => signal.aborted));
        assert.equal(started.length, children);
        assert.equal(done.length, children);
        for (const event of done) {
          assert(started.some(start => start.subagentId === event.subagentId));
          assert.equal(event.degraded, null);
          assert.equal(event.tokensUsed, 3);
          if (mode === 'timeout') {
            assert.equal(event.error, 'timeout after 20min');
            assert.equal(event.cancelled, undefined);
          } else {
            assert.equal(event.cancelled, true);
            assert.equal(event.error, undefined);
            assert.equal(event.result, undefined);
            const resumed = await within(bridge.core.handlers.call('subagent:resume', { id: event.subagentId, task: 'Forbidden resume fixture' }));
            assert.match(resumed, /^Error: .*no (?:resumable result|completed subagent run)/);
          }
        }
        if (mode === 'background') {
          modelReply = () => ({ content: 'CANCELLATION_STATUS_READ' });
          await within(bridge.submit('Read the background state'));
          const context = requests.at(-1).messages.map(m => m.content).join('\n');
          const id = done[0].subagentId;
          assert.match(context, /#\d+ .*: cancelled, unread/);
          assert(!context.includes('UNFINISHED_CHILD_TEXT'));
          assert.match(await within(bridge.core.handlers.call('subagent:resume', { id })), /^Error: no completed subagent run/);
          const jobs = bridge.extCtx.agent.getTools().find(t=>t.name==='jobs');
          const cancelled = await jobs.execute({action:'output', id:Number(/#(\d+) [^\n]*: cancelled, unread/.exec(context)[1])});
          assert.match(cancelled.content, /cancelled after .*\n\n\(cancelled\)$/);
        }
      } finally {
        modelReply = () => ({ content: 'KERNEL_REPLY_OK' });
        onSubagentProbe = undefined;
        off();
      }
    });
  }
  await check('bridge reports actual subagent completion and partial progress independently', async () => {
    const done = [];
    const off = bridge.onEvent(event => { if (event.name === 'subagent:done') done.push(event.payload); });
    try {
      modelReply = () => ({ content: 'Quoted warning: [Subagent terminated: max iterations] from an old report.' });
      await within(bridge.core.handlers.call('subagent:run', { task: 'Complete fixture', tools: [], maxIterations: 1 }));
      modelReply = subagentProbeDelta;
      await within(bridge.core.handlers.call('subagent:run', { task: 'Partial fixture', tools: [subagentProbe], maxIterations: 1 }));
      assert.deepEqual(done.map(({ cancelled, degraded, error }) => [cancelled, degraded, error]), [
        [undefined, null, undefined], [undefined, 'iterations', undefined],
      ]);
      assert.equal(done[1].resumable, true);
      const before = requests.length;
      modelReply = () => ({ content: 'PARTIAL_CONTINUATION_OK' });
      const resumed = await within(bridge.core.handlers.call('subagent:resume', {
        id: done[1].subagentId, task: 'Continue from the available evidence',
      }));
      assert.match(resumed, /PARTIAL_CONTINUATION_OK/);
      assert.equal(requests.length - before, 1);
      assert(requests[before].messages.some(message => message.role === 'tool' && message.content === 'PROBE_RESULT'));
    } finally {
      off();
      modelReply = () => ({ content: 'KERNEL_REPLY_OK' });
    }
  });
  await check('child events carry the exact tool launch ID during a multi-tool turn', async () => {
    const ids = new Map([['First launch fixture', 'launch-a'], ['Second launch fixture', 'launch-b']]);
    const events = [];
    const off = bridge.onEvent(event => {
      if (event.name === 'subagent:started' || event.name === 'subagent:done') events.push(event);
    });
    let chooseTools = true;
    modelReply = () => {
      if (!chooseTools) return { content: 'LINKED_FIXTURE_RESULT' };
      chooseTools = false;
      return { tool_calls: Array.from(ids, ([task, id], index) => ({
        index, id, type: 'function', function: { name: 'spawn_agent', arguments: JSON.stringify({ agent: 'plan', task }) },
      })) };
    };
    try {
      await within(bridge.submit('Launch two child tasks'));
      assert.equal(events.length, 4);
      for (const [task, id] of ids) {
        const childEvents = events.filter(event => event.payload.task === task);
        assert.deepEqual(childEvents.map(event => event.name), ['subagent:started', 'subagent:done']);
        assert(childEvents.every(event => event.payload.toolCallId === id));
        assert.equal(childEvents[0].payload.subagentId, childEvents[1].payload.subagentId);
      }
    } finally {
      off();
      modelReply = () => ({ content: 'KERNEL_REPLY_OK' });
    }
  });
  await check('stopping a main turn also settles its linked synchronous child', async () => {
    const task = 'Stop the linked test child';
    const childEvents = [];
    let finish;
    const finished = new Promise(resolve => { finish = resolve; });
    const off = bridge.onEvent(event => {
      if (event.payload?.task !== task || !event.name.startsWith('subagent:')) return;
      childEvents.push(event);
      if (event.name === 'subagent:done') finish();
    });
    let chooseTool = true;
    modelReply = () => {
      if (!chooseTool) return subagentProbeDelta();
      chooseTool = false;
      return { tool_calls: [{ index: 0, id: 'stop-linked-child', type: 'function', function: {
        name: 'spawn_agent', arguments: JSON.stringify({ agent: 'worker', task }),
      } }] };
    };
    onSubagentProbe = () => bridge.cancel();
    try {
      assert.deepEqual(await within(bridge.submit('Launch a child and stop')), { stopReason: 'cancelled' });
      await within(finished);
      assert.deepEqual(childEvents.map(event => [event.name, event.payload.toolCallId]), [
        ['subagent:started', 'stop-linked-child'], ['subagent:done', 'stop-linked-child'],
      ]);
      const { cancelled, error, degraded } = childEvents[1].payload;
      assert.equal(cancelled, true);
      assert.equal(error, undefined);
      assert.equal(degraded, null);
    } finally {
      off();
      onSubagentProbe = undefined;
      modelReply = () => ({ content: 'KERNEL_REPLY_OK' });
    }
  });
  await check('stopping a launch waiting for a slot settles its card before any child starts', async () => {
    const task = 'Fixture waiting for a subagent slot';
    const unlinkedTask = 'Fixture without a launch card';
    const toolCallId = 'stop-waiting-child';
    const slots = 10;
    let started = 0, finished = 0, occupy, release, settle;
    const occupied = new Promise(resolve => { occupy = resolve; });
    const released = new Promise(resolve => { release = resolve; });
    const settled = new Promise(resolve => { settle = resolve; });
    const childEvents = [];
    const off = bridge.onEvent(event => {
      if (event.name === 'agent:tool-started' && event.payload.toolCallId === toolCallId) queueMicrotask(() => bridge.cancel());
      if (event.name === 'subagent:done' && event.payload.task.startsWith('Occupied fixture slot ')) {
        if (++finished === slots) release();
      }
      if ([task, unlinkedTask].includes(event.payload?.task) && event.name.startsWith('subagent:')) childEvents.push(event);
      if (event.name === 'subagent:done' && event.payload.toolCallId === toolCallId) settle();
    });
    onSubagentProbe = async signal => {
      if (++started === slots) occupy();
      if (!signal.aborted) await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    };
    modelReply = subagentProbeDelta;
    try {
      await within(Promise.all(Array.from({ length: slots }, (_, index) => bridge.core.handlers.call('subagent:run', {
        task: 'Occupied fixture slot ' + index, tools: [subagentProbe], async: true,
      }))));
      await within(occupied);
      const direct = new AbortController();
      const waiting = bridge.core.handlers.call('subagent:run', { task: unlinkedTask, signal: direct.signal });
      direct.abort();
      assert.deepEqual(await within(waiting), { subagentCancelled: true, message: 'Subagent cancelled.' });

      const before = requests.length;
      modelReply = () => ({ tool_calls: [{ index: 0, id: toolCallId, type: 'function', function: {
        name: 'spawn_agent', arguments: JSON.stringify({ agent: 'plan', task }),
      } }] });
      assert.deepEqual(await within(bridge.submit('Stop a waiting launch')), { stopReason: 'cancelled' });
      await within(settled);
      await within(released);
      assert.equal(requests.length - before, 1, 'only the parent model should be called');
      assert.equal(childEvents.length, 1);
      assert.equal(childEvents[0].name, 'subagent:done');
      assert.deepEqual(childEvents[0].payload, {
        task, toolCallId, cancelled: true, degraded: null, tokensUsed: 0,
      });
    } finally {
      bridge.cancel();
      off();
      onSubagentProbe = undefined;
      modelReply = () => ({ content: 'KERNEL_REPLY_OK' });
    }
  });
  await check('subagent continuation retains long task and tool evidence without crossing approval or cancellation boundaries', async () => {
    const task = 'Record one verified receipt.\n' + 'Original task constraint. '.repeat(160) + 'ORIGINAL_TASK_TAIL';
    const detail = 'Recorded detail. '.repeat(520) + 'TOOL_EVIDENCE_AT_END';
    const recap = 'The approved operation is complete. '.repeat(160) + 'ASSISTANT_RESULT_AT_END';
    const originalPath = path.join(dir, 'resumed-original.txt');
    const deniedPath = path.join(dir, 'resumed-denied.txt');
    const appendTool = {
      ...committedTool, name: 'fixture_continuation_receipt',
      async execute(args) {
        return { ...await committedTool.execute(args), content: detail };
      },
    };
    bridge.extCtx.agent.registerTool(appendTool);
    const toolCall = (id, target) => ({ tool_calls: [{ index: 0, id, type: 'function', function: {
      name: appendTool.name, arguments: JSON.stringify({ path: target }),
    } }] });
    const toolResult = (data, id) => data.messages.find(message => message.role === 'tool' && message.tool_call_id === id)?.content;
    const resultId = result => {
      const id = /\n\nSubagent id: (\S+) /.exec(result)?.[1];
      assert(id, 'completed child must carry its continuation ID');
      return id;
    };
    const assertEvidence = data => {
      assert(data.messages.some(message => message.role === 'user' && message.content === task));
      const call = data.messages.find(message => message.role === 'assistant' && message.tool_calls?.some(tool => tool.id === 'original-receipt'));
      assert.deepEqual(call?.tool_calls[0]?.function, { name: appendTool.name, arguments: JSON.stringify({ path: originalPath }) });
      assert.equal(toolResult(data, 'original-receipt'), detail);
      assert(data.messages.some(message => message.role === 'assistant' && message.content === recap));
    };
    let approvals = 0, decision = 'approved';
    const offApproval = bridge.onEvent(event => {
      if (event.name !== 'permission:request') return;
      approvals++;
      const verdict = decision;
      queueMicrotask(() => bridge.decidePermission(event.payload.requestId, verdict));
    });
    try {
      modelReply = data => toolResult(data, 'original-receipt') ? { content: recap } : toolCall('original-receipt', originalPath);
      const original = await within(bridge.core.handlers.call('subagent:run', { task, tools: [appendTool, subagentProbe] }));
      assert.match(original, /ASSISTANT_RESULT_AT_END/);
      const originalId = resultId(original);

      decision = 'denied';
      const followUp = 'Try appending a separate receipt, subject to fresh approval.';
      let before = requests.length;
      modelReply = data => toolResult(data, 'denied-receipt') ? { content: 'NEW_WRITE_DENIED' } : toolCall('denied-receipt', deniedPath);
      const continued = await within(bridge.core.handlers.call('subagent:resume', { id: originalId, task: followUp }));
      assert.match(continued, /NEW_WRITE_DENIED/);
      assert.equal(requests.length - before, 2);
      assertEvidence(requests[before]);
      assert.equal(requests[before].messages.at(-1).role, 'user');
      assert.equal(requests[before].messages.at(-1).content.split('\n\n')[0], followUp);
      assert.match(toolResult(requests.at(-1), 'denied-receipt'), /Permission denied/);
      const continuedId = resultId(continued);

      const controller = new AbortController();
      const cancelledEvents = [];
      const offCancelled = bridge.onEvent(event => {
        if (event.name === 'subagent:done' && event.payload.cancelled) cancelledEvents.push(event.payload);
      });
      try {
        onSubagentProbe = () => controller.abort();
        modelReply = subagentProbeDelta;
        const cancelled = await within(bridge.core.handlers.call('subagent:resume', {
          id: continuedId, task: 'Interrupted follow-up must not become evidence', signal: controller.signal,
        }));
        assert.deepEqual(cancelled, { subagentCancelled: true, message: 'Subagent cancelled.' });
        assert.equal(cancelledEvents.length, 1);
        before = requests.length;
        // Native continuations keep the original ID. Cancellation must leave
        // the most recent *successful* checkpoint intact, with no new evidence.
        assert.equal(cancelledEvents[0].subagentId, continuedId);
        const retained = await within(bridge.core.handlers.call('subagent:resume', { id: continuedId }));
        assert.match(retained, /NEW_WRITE_DENIED/);
        assert.doesNotMatch(retained, /Interrupted follow-up|UNFINISHED_CHILD_TEXT/);
        assert.equal(requests.length, before);
      } finally { offCancelled(); }

      modelReply = () => ({ content: 'CHAINED_CONTINUATION_OK' });
      const chained = await within(bridge.core.handlers.call('subagent:resume', { id: continuedId, task: 'Report the earlier approval outcomes.' }));
      assert.match(chained, /CHAINED_CONTINUATION_OK/);
      const lastRequest = requests.at(-1);
      assertEvidence(lastRequest);
      assert.match(toolResult(lastRequest, 'denied-receipt'), /Permission denied/);
      assert.doesNotMatch(JSON.stringify(lastRequest.messages), /Interrupted follow-up|UNFINISHED_CHILD_TEXT/);
      assert.equal(approvals, 2);
      assert.equal(await fs.readFile(originalPath, 'utf8'), 'one write\n');
      await assert.rejects(fs.stat(deniedPath), { code: 'ENOENT' });
    } finally {
      offApproval();
      onSubagentProbe = undefined;
      modelReply = () => ({ content: 'KERNEL_REPLY_OK' });
    }
  });
  await check('concurrent continuations isolate retry history, late approvals and cancellation', async () => {
    const starting = 'Record the original concurrent fixture receipt';
    const retrying = 'Continue the branch that will recover from a cut';
    const stopping = 'Continue the branch that will stop during approval';
    const checking = 'Check the checkpoint without granting either continuation approval';
    const targets = new Map([starting, retrying, stopping, checking].map((task, index) => [task, path.join(dir, `parallel-receipt-${index}.txt`)]));
    const toolIds = new Map([...targets.keys()].map((task, index) => [task, `parallel-call-${index}`]));
    const taskOf = data => data.messages.findLast(message => message.role === 'user')?.content.split('\n\n')[0];
    const output = (data, task) => data.messages.find(message => message.role === 'tool' && message.tool_call_id === toolIds.get(task))?.content;
    let waitingApproval;
    const approvalReached = new Promise(resolve => { waitingApproval = resolve; });
    const controller = new AbortController();
    const completions = [], approvals = [], toolStarts = [], nestedIds = [];
    let cut = false, retryNotices = 0;
    const off = bridge.onEvent(event => {
      if (event.name === 'permission:request') {
        const task = [...targets].find(([, target]) => target === event.payload.metadata?.filePath)?.[0];
        if (!task) return;
        const {requestId} = event.payload;
        approvals.push(task);
        if (task === stopping) waitingApproval(requestId);
        else queueMicrotask(() => bridge.decidePermission(requestId, task === checking ? 'denied' : 'approved'));
      }
      if (event.name === 'agent:tool-started' && event.payload.name === committedTool.name) {
        toolStarts.push(event.payload.rawInput.path);
        nestedIds.push(event.payload.toolCallId);
      }
      if (event.name === 'subagent:done' && targets.has(event.payload.task)) completions.push(event.payload);
      if (event.name === 'ui:info' && cut && /\bretrying\b/.test(event.payload?.message ?? '')) {
        retryNotices++;
        controller.abort();
      }
    });
    modelReply = data => {
      const task = taskOf(data);
      if (output(data, task) !== undefined) return { content: task === retrying && !cut ? 'DISCARDED_RETRY_FRAGMENT' : 'PARALLEL_RECEIPT_REVIEWED' };
      return { tool_calls: [{ index: 0, id: toolIds.get(task), type: 'function', function: {
        name: committedTool.name, arguments: JSON.stringify({ path: targets.get(task) }),
      } }] };
    };
    cutModelStream = data => {
      if (cut || taskOf(data) !== retrying || output(data, retrying) === undefined) return false;
      cut = true;
      return true;
    };
    const before = requests.length;
    try {
      const original = await within(bridge.core.handlers.call('subagent:run', { task: starting, tools: [committedTool] }));
      const id = /\n\nSubagent id: (\S+) /.exec(original)?.[1];
      assert(id);
      const resume = (task, signal) => bridge.core.handlers.call('subagent:resume', { id, task, signal });
      const cancelled = resume(stopping, controller.signal);
      const lateId = await within(approvalReached);
      const recovered = resume(retrying);
      const [cancelledResult, recoveredResult] = await within(Promise.all([cancelled, recovered]));
      assert.deepEqual(cancelledResult, { subagentCancelled: true, message: 'Subagent cancelled.' });
      assert.match(recoveredResult, /PARALLEL_RECEIPT_REVIEWED/);
      assert.doesNotMatch(recoveredResult, /DISCARDED_RETRY_FRAGMENT/);
      // An approval arriving after its child was cancelled must not grant a
      // write to this or any later continuation.
      bridge.decidePermission(lateId, 'approved', true);
      assert.match(await within(resume(checking)), /PARALLEL_RECEIPT_REVIEWED/);

      const observed = requests.slice(before);
      const resumedRequests = observed.filter(data => taskOf(data) === retrying);
      assert.equal(retryNotices, 1);
      assert.equal(resumedRequests.length, 3);
      assert.deepEqual(resumedRequests[1].messages, resumedRequests[2].messages);
      assert.equal(observed.filter(data => taskOf(data) === stopping).length, 1);
      assert(!JSON.stringify(resumedRequests[2].messages).includes(stopping));
      const checkingRequests = observed.filter(data => taskOf(data) === checking);
      assert.equal(checkingRequests.length, 2);
      assert.equal(output(checkingRequests[0], starting), 'COMMITTED_TOOL_RECEIPT');
      assert.equal(output(checkingRequests[0], retrying), 'COMMITTED_TOOL_RECEIPT');
      assert.equal(output(checkingRequests[0], stopping), undefined);
      assert.match(output(checkingRequests[1], checking), /Permission denied/);
      assert.deepEqual(approvals, [starting, stopping, retrying, checking]);
      assert.deepEqual(toolStarts, [targets.get(starting), targets.get(retrying)]);
      assert.equal(new Set(nestedIds).size, 2, 'a resumed child must not recycle the first tool call id');
      assert.equal(completions.filter(event => event.task === stopping && event.cancelled).length, 1);
      assert.equal(completions.filter(event => event.task === retrying && event.resumable && !event.cancelled && !event.error).length, 1);
      for (const task of [starting, retrying]) assert.equal(await fs.readFile(targets.get(task), 'utf8'), 'one write\n');
      for (const task of [stopping, checking]) await assert.rejects(fs.stat(targets.get(task)), { code: 'ENOENT' });
    } finally {
      controller.abort();
      off();
      cutModelStream = undefined;
      modelReply = () => ({ content: 'KERNEL_REPLY_OK' });
    }
  });
  await check('real tool execution and permission denial stay enforced', async () => {
    const target = path.join(dir, 'denied.txt');
    let round = 0; modelReply = () => ++round === 1
      ? { tool_calls: [{ index: 0, id: 'write-call', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: target, content: 'must not be written' }) } }] }
      : { content: 'DENIED_HANDLED' };
    let decisions = 0;
    const off = bridge.onEvent(e => { if (e.name === 'permission:request') { decisions++; queueMicrotask(() => bridge.decidePermission(e.payload.requestId, 'denied')); } });
    try { await within(bridge.submit('attempt a denied write')); assert.equal(decisions, 1); await assert.rejects(fs.stat(target), { code: 'ENOENT' }); assert(requests.at(-1).messages.some(m => m.role === 'tool' && JSON.stringify(m).includes('Permission denied'))); }
    finally { off(); modelReply = () => ({ content: 'KERNEL_REPLY_OK' }); }
  });
  const deepseek = new AshBridge({ cwd: dir, provider: 'deepseek' }); bridges.add(deepseek);
  await check('DeepSeek defaults to Flash 1017 with vision and correct limits', async () => {
    await within(deepseek.ready());
    assert.equal(deepseek.core.handlers.call('agent:get-model').model, 'deepseek-flash');
    const models = deepseek.core.handlers.call('agent:get-models').filter(m => m.provider === 'deepseek');
    assert.equal(models.length, 4);
    for (const model of models) {
      assert.equal(model.contextWindow, 1048576);
      assert.equal(model.maxTokens, 393216);
      assert.equal(model.echoReasoning, true);
      assert.equal(model.modalities.includes('image'), model.id !== 'deepseek-v4-pro');
    }
  });
  await check('DeepSeek sends each supported native thinking level on the actual request', async () => {
    for (const [level, expected] of [['off', null], ['low', 'low'], ['high', 'high'], ['max', 'max']]) {
      deepseek.setThinking(level);
      await within(deepseek.submit('thinking ' + level));
      const request = requests.at(-1);
      assert.equal(request.model, 'deepseek-flash');
      assert.equal(request.thinking.type, expected ? 'enabled' : 'disabled');
      assert.equal(request.reasoning_effort, expected ?? undefined);
    }
  });
  await check('DeepSeek new and legacy Flash IDs send images, Pro stays text-only', async () => {
    for (const id of ['deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-v4-pro']) {
      await deepseek.execCommand('/model', id + '@deepseek');
      await within(deepseek.submit(JSON.stringify({ query: 'image test', images: [{ data: 'AA==', mimeType: 'image/png' }] })));
      const request = requests.at(-1);
      assert.equal(request.model, id);
      const message = request.messages.filter(m => m.role === 'user').at(-1);
      assert.equal(Array.isArray(message.content) && message.content.some(c => c.type === 'image_url'), id !== 'deepseek-v4-pro');
    }
    await deepseek.execCommand('/model', 'deepseek-flash@deepseek');
  });
  await check('DeepSeek tool continuation preserves reasoning_content', async () => {
    let round = 0;
    modelReply = () => ++round === 1
      ? { reasoning_content: 'THINKING_FOR_TOOL', tool_calls: [{ index: 0, id: 'read-deepseek', type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: path.join(dir, 'AGENTS.md') }) } }] }
      : { content: 'DEEPSEEK_TOOL_OK' };
    try {
      await within(deepseek.submit('read the fixture'));
      const request = requests.at(-1);
      assert(request.messages.some(m => m.role === 'assistant' && m.reasoning_content === 'THINKING_FOR_TOOL'));
      assert(request.messages.some(m => m.role === 'tool' && m.tool_call_id === 'read-deepseek'));
    } finally { modelReply = () => ({ content: 'KERNEL_REPLY_OK' }); }
  });
  await check('DeepSeek subagents follow the conversation effort across provider reloads', async () => {
    const spawn = deepseek.extCtx.agent.getTools().find(t => t.name === 'spawn_agent');
    for (const level of ['high', 'max', 'off']) {
      deepseek.setThinking(level);
      await deepseek.reloadProviders();
      const result = await within(spawn.execute({ agent: 'reviewer', task: 'test child' }));
      assert.equal(result.exitCode, 0, result.content);
      assert.equal(requests.at(-1).model, 'deepseek-flash');
      assert.equal(requests.at(-1).reasoning_effort, level === 'off' ? undefined : level);
      assert.equal(requests.at(-1).thinking.type, level === 'off' ? 'disabled' : 'enabled');
    }
    const endpoint = deepseek.core.handlers.call('agent:resolve-endpoint', { provider: 'deepseek', id: 'deepseek-flash' });
    assert.equal(endpoint.extractCachedTokens({ prompt_cache_hit_tokens: 123 }), 123);
    // Provider changes keep the generic kernel vocabulary valid.
    await deepseek.execCommand('/model', 'compat-model@compat');
    assert.equal(deepseek.getThinking().supported, false);
    assert.throws(() => deepseek.setThinking('xhigh'));
    deepseek.core.bus.emit('config:set-thinking', {level:'xhigh'});
    await within(deepseek.submit('generic provider'));
    assert.equal(requests.at(-1).reasoning_effort, 'high');
    assert.equal(requests.at(-1).thinking, undefined);
  });
  await check('strict model rejects the original surrogate defect', async () => {
    const res = await originalFetch(modelOrigin + '/v1/chat/completions', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: '\ud83d' }] }),
    });
    assert.equal(res.status, 400);
  });
  await check('restored corrupt history sends safely without changing stored messages', async () => {
    const messages = [
      { role: 'user', content: 'Historical question 🟡' },
      { role: 'assistant', content: null, reasoning_content: 'Thinking \udfe1', tool_calls: [{ id: 'historical-read', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'historical-read', content: 'Historical output \ud83d' },
      { role: 'assistant', content: 'Done' },
    ];
    const original = JSON.stringify(messages);
    const b = new AshBridge({ cwd: dir, provider: 'deepseek', model: 'deepseek-flash', initialMessages: messages }); bridges.add(b);
    await within(b.ready()); await within(b.submit('Continue 🟡'));
    const request = requests.at(-1);
    assert(request.messages.some(m => m.role === 'tool' && m.content === 'Historical output �'));
    assert(request.messages.some(m => m.reasoning_content === 'Thinking �'));
    assert(JSON.stringify(request).includes('🟡'));
    assert.equal(JSON.stringify(messages.slice(0, 4)), original);
    assert(JSON.stringify((await b.snapshot()).messages).includes('\\ud83d'));
  });
  await check('subagent requests repair task, system prompt, tool schema and tool results', async () => {
    const probe = { name: 'unicode_probe', description: 'Description \ud83d', input_schema: { type: 'object', properties: {} }, execute: async () => ({ content: 'Tool \udfe1 🟡' }) };
    deepseek.extCtx.agent.registerTool(probe);
    let round = 0;
    modelReply = () => ++round === 1
      ? { tool_calls: [{ index: 0, id: 'unicode-tool', type: 'function', function: { name: 'unicode_probe', arguments: '{}' } }] }
      : { content: 'SUBAGENT_UNICODE_OK' };
    try {
      const result = await within(deepseek.core.handlers.call('subagent:run', {
        task: 'Task \ud83d 🟡', systemPrompt: 'System \udfe1', maxIterations: 2,
        tools: [probe],
      }));
      assert(JSON.stringify(result).includes('SUBAGENT_UNICODE_OK'));
      const request = requests.at(-1);
      assert(request.messages.some(m => m.role === 'tool' && m.content.includes('Tool � 🟡')), JSON.stringify(request.messages));
      assert(request.messages.some(m => m.role === 'system' && m.content.includes('System �')));
      assert.equal(request.tools[0].function.description, 'Description �');
    } finally { modelReply = () => ({ content: 'KERNEL_REPLY_OK' }); }
  });
  await check('non-streaming completion uses the same Unicode guard', async () => {
    assert.equal(await deepseek.complete([{ role: 'user', content: 'Title \ud83d 🟡' }]), 'KERNEL_REPLY_OK');
    assert.equal(requests.at(-1).messages[0].content, 'Title � 🟡');
  });
  await check('native grep pages cover a fixed tree exactly once, without a phantom final entry', async () => {
    const root = path.join(dir, 'grep-pages');
    await fs.mkdir(root);
    const files = Array.from({length:24}, (_, i) => path.join(root, `row-${String(i).padStart(2,'0')}.csv`));
    for (const file of [...files].reverse()) await fs.writeFile(file, 'hit 1\nhit 2\nhit 3\n');
    const grep = args => bridge.core.handlers.call('tool:grep', {pattern:'hit', path:root, ...args});
    for (const output_mode of ['content','count','files_with_matches']) {
      const expected = files.flatMap(file => output_mode === 'content' ? [1,2,3].map(n=>`${file}:${n}:hit ${n}`)
        : [output_mode === 'count' ? `${file}:3` : file]);
      const cut = output_mode === 'content' ? 59 : 16;
      const first = await grep({output_mode, head_limit:cut});
      const last = await grep({output_mode, offset:cut});
      const whole = await grep({output_mode, head_limit:expected.length});
      for (const page of [first,last,whole]) assert.equal(page.isError, false);
      assert.ok(first.content.endsWith(`, ${expected.length-cut} more available]`));
      assert.ok(last.content.includes(`[Showing ${expected.length-cut} results (offset=${cut},`));
      const rows = page => page.content.split('\n\n[Showing ')[0].split('\n');
      assert.deepEqual([...rows(first),...rows(last)], expected);
      assert.deepEqual(whole.content.trimEnd().split('\n'), expected);
    }
    // A single file can span pages, even without context flags.
    const dense = path.join(root, 'dense.csv');
    const hits = Array.from({length:72}, (_, i) => `hit ${i+1}`);
    await fs.writeFile(dense, hits.join('\n')+'\n');
    const tail = await grep({include:'dense.csv', output_mode:'content', offset:50, head_limit:0});
    assert.equal(tail.isError, false);
    assert.deepEqual(tail.content.split('\n\n[Showing ')[0].split('\n'), hits.slice(50).map((hit,i)=>`${dense}:${i+51}:${hit}`));
    // The executor only retains a suffix on overflow. It is not page one.
    await fs.writeFile(path.join(root,'large.txt'), ('hit'+'x'.repeat(2000)+'\n').repeat(49));
    const overflow = await grep({include:'*.txt',output_mode:'content',head_limit:3});
    assert.equal(overflow.isError, true);
    assert.match(overflow.content, /narrow/i);
    assert.doesNotMatch(overflow.content, /\[Showing /);
  });
  await check('native grep never persists a split emoji at the 500-unit limit', async () => {
    const file = path.join(dir, 'unicode-grep.txt');
    // Exercise all 160 adjacent positions, keeping each batch under the raw
    // executor budget. The 500-unit line cap is applied only after collection.
    for (const start of [350, 430]) {
      await fs.writeFile(file, Array.from({ length: 80 }, (_, i) => 'x'.repeat(start + i) + '🟡' + 'x'.repeat(160)).join('\n'));
      const result = await bridge.core.handlers.call('tool:grep', { pattern: 'x', path: file, output_mode: 'content', head_limit: 0 });
      assert.equal(result.isError, false);
      assert.equal(result.content.trimEnd().split('\n').length, 80);
      assert(String(result.content).includes('[truncated]'));
      assert(String(result.content).isWellFormed());
      assert(!String(result.content).includes('�'));
    }
  });
  await check('new subagent transcript/stop hooks preserve tools and usage', async () => {
    const messages = [], usages = [], meta = {}; let toolRuns = 0, streams = 0;
    const result = await runSubagent({
      llmClient: { stream: async function* () { streams++; yield { choices: [{ delta: { content: 'one round', tool_calls: [{ index: 0, id: 't1', function: { name: 'probe', arguments: '{}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }; } },
      tools: [{ name: 'probe', description: 'local fixture', input_schema: { type: 'object', properties: {} }, execute: async () => { toolRuns++; return { content: 'tool-ok' }; } }],
      systemPrompt: 'fixture', task: 'probe', onMessage: m => messages.push(m), onUsage: u => usages.push(u), shouldStop: () => true, outMeta: meta,
    });
    assert.equal(result, 'one round'); assert.equal(streams, 1); assert.equal(toolRuns, 1);
    assert.deepEqual(messages.map(m => m.role), ['user', 'assistant', 'tool']); assert.equal(messages[2].content, 'tool-ok'); assert.equal(usages[0].completion_tokens, 2); assert.equal(meta.tokensUsed, 2);
  });
  if (process.platform === 'win32') console.log('SKIP native PTY check: this fixture uses a POSIX shell');
  console.log(JSON.stringify({ kernelCompatibilityChecks: passed, passed, network: 'loopback model fixture only' }));
} finally {
  for (const b of bridges) b.close();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
  globalThis.fetch = originalFetch; clearTimeout(watchdog);
  await fs.rm(dir, { recursive: true, force: true });
}
