import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {createHash,randomUUID} from 'node:crypto';

const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'alpha-checked-')));
process.env.AGENT_SH_HOME=home;
for(const k of Object.keys(process.env)) if(/API_KEY|AUTH_TOKEN|ACCESS_TOKEN|AGENT_SH_BASH_MAX_TIMEOUT/.test(k)) delete process.env[k];
globalThis.fetch=async()=>{throw Error('network disabled')};
fs.writeFileSync(path.join(home,'settings.json'),JSON.stringify({'ashub.permissions.autoApprove':false,disabledBuiltins:['codex-provider']}));
const {AshBridge}=await import('../dist/bridges/ash.js');
const b=new AshBridge({kind:'agent',sessionId:'checked',cwd:home});
test.after(async()=>{await b.close();fs.rmSync(home,{recursive:true,force:true});});
await b.ready();
const tool=b.extCtx.agent.getTools().find(t=>t.name==='checked_run');
let deny, cancel;
const approvals=[];
b.onEvent(({name,payload:p})=>{
  if(name!=='permission:request')return;
  approvals.push(p.title);
  if(cancel && p.title.startsWith('bash:'))cancel.abort();
  else queueMicrotask(()=>b.decidePermission(p.requestId,p.title===deny?'denied':'approved'));
});
const run=(args,signal=AbortSignal.timeout(6000))=>b.core.handlers.call('tool:execute',{tool,name:tool.name,args,id:randomUUID(),signal});
const exists=f=>fs.existsSync(path.join(home,f));
const output={command:`printf '{"number":9007199254740993,"msg":"成功"}'`,path:'report.json'};
const final='printf bad > forbidden';

test('edit plans require active kernel support; paths and cached versions match native reads',async()=>{
  const {EditReads,editPath}=await import('../dist/edit-batch.js');
  assert.equal(editPath(home,'~/a'),path.join(os.homedir(),'a'));
  const file=path.join(home,'seen.txt');fs.writeFileSync(file,'one');
  const seen=new EditReads();seen.observe(file)(false);assert(seen.matches(file));
  seen.newQuery();assert(!seen.matches(file));seen.observe(file)(true);assert(seen.matches(file));
  const late=seen.observe(file);seen.newQuery();late(false);assert(!seen.matches(file));
  fs.writeFileSync(file,'stale');seen.observe(file)(true);assert(!seen.matches(file));
  const tools=b.extCtx.agent.getTools();assert(tools.some(t=>t.name==='edit_batch'));
  assert(!b.core.handlers.hasBase('agent:edit-plan'));
  assert(!b.core.bus.emitPipe('agent:tools:visible',{tools}).tools.some(t=>t.name==='edit_batch'));
  assert(!b.core.handlers.call('system-prompt:frontend').includes('edit_batch'));
});

test('standalone checks advertise only pairs and reject incomplete plans before approval', async()=>{
  const schema=tool.input_schema;
  assert.deepEqual(schema.required,['command']);
  assert.deepEqual(Object.keys(schema.properties).sort(),['command','onSuccess','path']);
  assert.equal(schema.additionalProperties,false);
  assert.equal(schema.minProperties,2);assert.equal(schema.maxProperties,2);
  assert.match(tool.description,/single command.*bash/i);
  const count=approvals.length;
  for(const args of [{command:final},{command:final,onSuccess:''},{command:final,path:'bad.json',onSuccess:final},
    {command:final,alphaGuarded:true},{command:final,planCheck:true},
    ...['','../other.json','CON.json','two words.json','a'.repeat(121)+'.json'].map(path=>({command:final,path}))]) {
    const result=await run(args);
    assert(result.isError);assert.match(result.content,/exactly one of onSuccess or path.*Nothing started/);
  }
  assert.equal(approvals.length,count);assert(!exists('forbidden')&&!exists('bad.json'));
});

test('dispatch cannot change a check after approval, inject an output or reuse a grant',async()=>{
  const {planCheck}=await import('../dist/checked-run.js');
  const edit=Symbol.for('alpha.editCheck');
  const plan={command:`printf '{}'`,alphaGuarded:true,[planCheck]:()=>{},[edit]:{ready:()=>true}};
  for(const args of [plan,{command:plan.command,path:'approved.json'},{command:plan.command,onSuccess:final}]) {
    const count=approvals.length;
    const undo=b.core.handlers.advise('tool:dispatch',(next,ctx)=>{
      if(ctx.name!=='checked_run')return next(ctx);
      const changed={...ctx.args,path:'other.json'};delete changed.onSuccess;
      return next({...ctx,args:changed});
    });
    try {
      const result=await run(args);
      assert(!exists('other.json')&&!exists('approved.json'));
      assert(result.isError);assert.equal(approvals.length,count+1);
    } finally {undo();}
  }
  let duplicate;
  const undo=b.core.handlers.advise('tool:dispatch',async(next,ctx)=>{
    const first=await next(ctx);
    if(ctx.name==='checked_run')duplicate=await next(ctx);
    return first;
  });
  try {
    const count=approvals.length;
    assert.equal((await run({command:'printf x',onSuccess:'printf y'})).isError,false);
    assert(duplicate.isError);assert.equal(approvals.length,count+3);
  } finally {undo();}
});

test('check scopes expire on interception and cannot cross sessions or change the second command',async()=>{
  const {CheckScope}=await import('../dist/checked-run.js');
  const owner=new CheckScope(),other=new CheckScope(),args={command:'first',onSuccess:'second'};
  let release;
  const done=new Promise(resolve=>{release=resolve;});
  let late;
  await owner.prepare(args,home).run(async()=>{
    assert.equal(other.claim(args,home),undefined);
    late=done.then(()=>owner.claim(args,home));
  });
  release();assert.equal(await late,undefined);
  await Promise.all(['left','right'].map(async onSuccess=>{
    const pair={...args,onSuccess};
    await owner.prepare(pair,home).run(async()=>{
      await Promise.resolve();
      assert.equal(owner.claim({...pair},home).plan.onSuccess,onSuccess);
    });
  }));
  await owner.prepare(args,home).run(async()=>assert.equal(owner.claim({...args,onSuccess:'other'},home),undefined));
});

test('real shell: fail closed on nonzero, cancellation, permission denial and interception',async()=>{
  const fail=await run({command:'exit 9',onSuccess:final});
  assert(fail.isError);assert.deepEqual(JSON.parse(fail.content).steps.map(s=>s.exit),[9]);
  const second=await run({command:'printf ok',onSuccess:'exit 6'});
  assert(second.isError);assert.deepEqual(JSON.parse(second.content).steps.map(s=>s.exit),[0,6]);
  for(const title of ['bash: printf ok','bash: '+final]) {
    const start=approvals.length;
    deny=title;const failed=await run({command:'printf ok',onSuccess:final});assert(failed.isError);assert(approvals.slice(start).includes(title));
  }
  deny='checked_run: report.json';assert((await run(output)).isError);deny=undefined;
  cancel=new AbortController();assert((await run(output,cancel.signal)).isError);cancel=undefined;
  const intercept=e=>e.command==='printf ok'?{...e,intercepted:true,output:'OK'}:e;
  b.core.bus.onPipe('agent:terminal-intercept',intercept);
  try { assert((await run({command:'printf ok',onSuccess:final})).isError); }
  finally { b.core.bus.offPipe('agent:terminal-intercept',intercept); }
  assert(!exists('forbidden') && !exists(output.path));
});

test('one log tool call: validate before exclusive write, separate final check only on success', async()=>{
  assert.match(tool.description,/stream, aggregate, cross-check/);
  assert.equal(tool.description.includes('edit_file'), b.core.handlers.hasBase('agent:checked-batch'));
  const put=(name,data)=>fs.writeFileSync(path.join(home,name),data,{flag:'wx'});
  put('reduce.cjs',`const fs=require('node:fs'),rl=require('node:readline');
    (async()=>{
      let bytes=0, n=0;const counts=new Map();
      for await(const line of rl.createInterface({input:fs.createReadStream(process.argv[2])})) {
        const {host,size}=JSON.parse(line); if(!Number.isSafeInteger(size))throw Error('invalid size');
        n++;bytes+=size;counts.set(host,(counts.get(host)||0)+size);
      }
      if(!n||bytes!==[...counts.values()].reduce((a,b)=>a+b,0))throw Error('mismatch');
      fs.writeFileSync('totals.json',JSON.stringify({bytes,n}),{flag:'wx'});
    })().catch(()=>{process.exitCode=1});`);
  put('check.cjs',`const {bytes,n}=require('./totals.json'); if(bytes!==60000||n!==30000)process.exit(2);console.log('verified')`);
  const pair='{"host":"a","size":1}\n{"host":"b","size":3}\n';
  put('valid.jsonl',pair.repeat(15000));put('broken.jsonl',pair+'bad\n');
  const plan=file=>({command:`node reduce.cjs ${file}.jsonl`,onSuccess:'node check.cjs'});
  const broken=await run(plan('broken'));assert(broken.isError);assert(!exists('totals.json'));
  assert.deepEqual(JSON.parse(broken.content).steps.map(s=>s.exit),[1]);
  const i=approvals.length,good=await run(plan('valid'));
  assert.equal(good.isError,false,good.content);
  assert.deepEqual(approvals.slice(i).filter(s=>s.startsWith('bash: ')),['bash: node reduce.cjs valid.jsonl','bash: node check.cjs']);
  const steps=JSON.parse(good.content).steps;assert.deepEqual(steps.map(s=>s.exit),[0,0]);
  assert.match(steps[1].text,/verified/);assert(!good.content.includes('host'));
  const duplicate=await run(plan('valid'));assert(duplicate.isError);assert.equal(JSON.parse(duplicate.content).steps.length,1);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home,'totals.json'))),{bytes:60000,n:30000});
});

test('timeout is not success even when SIGTERM handler exits zero', {skip:process.platform==='win32'},async()=>{
  process.env.AGENT_SH_BASH_MAX_TIMEOUT='0.15';
  try {
    const r=await run({command:`trap 'exit 0' TERM; while :; do sleep 0.05; done`,onSuccess:final});
    assert(r.isError);assert.deepEqual(JSON.parse(r.content).steps.map(s=>[s.exit,s.ok]),[[0,false]]);assert(!exists('forbidden'));
  } finally { delete process.env.AGENT_SH_BASH_MAX_TIMEOUT; }
});

test('json: a failed write leaves no partial report and never removes a replacement',async t=>{
  const write=fs.writeFileSync, target=path.join(home,'partial.json');
  let failures=0, replace=false;
  t.mock.method(fs,'writeFileSync',(fd,data,...args)=>{
    if(typeof fd!=='number'||!Buffer.isBuffer(data)||!data.toString().includes('9007199254740993'))return write(fd,data,...args);
    failures++;
    write(fd,data.subarray(0,4));
    if(replace){
      // Another writer claims the requested name while our partial write is in flight.
      if(fs.existsSync(target))fs.renameSync(target,target+'.moved');
      write(target,'other',{flag:'wx'});
    }
    throw Object.assign(Error('disk full'),{code:'ENOSPC'});
  });
  const save=()=>run({...output,path:'partial.json'});
  assert((await save()).isError);assert.equal(failures,1);assert(!exists('partial.json'),'failed write left a partial report');
  replace=true;
  assert((await save()).isError);assert.equal(failures,2);assert.equal(fs.readFileSync(target,'utf8'),'other');
});

test('json: distinguish a literal replacement character from malformed UTF-8',async()=>{
  const file='unicode.json';
  assert((await run({command:`printf '["\\377"]'`,path:file})).isError);assert(!exists(file));
  const saved=await run({command:`printf '["�"]'`,path:file});
  assert.equal(saved.isError,false,saved.content);
  assert.equal(fs.readFileSync(path.join(home,file),'utf8'),'["�"]');
});

test('json: a competing report is not removed after the last identity check',async t=>{
  const target=path.join(home,'raced.json'),stat=fs.lstatSync,write=fs.writeFileSync;
  let injected=false;
  t.mock.method(fs,'writeFileSync',(fd,data,...args)=>{
    if(typeof fd!=='number'||!Buffer.isBuffer(data)||!data.toString().includes('9007199254740993'))return write(fd,data,...args);
    write(fd,data.subarray(0,4));
    if(!fs.existsSync(target)){write(target,'winner',{flag:'wx'});injected=true;}
    throw Object.assign(Error('disk full'),{code:'ENOSPC'});
  });
  t.mock.method(fs,'lstatSync',(file,...args)=>{
    const result=stat(file,...args);
    if(file===target && result && !injected){
      fs.renameSync(target,target+'.moved');write(target,'winner',{flag:'wx'});injected=true;
    }
    return result;
  });
  assert((await run({...output,path:'raced.json'})).isError);assert(injected);
  assert.equal(fs.readFileSync(target,'utf8'),'winner');
});

test('json: publication fails closed on competing creation or unsupported links',async t=>{
  const link=fs.linkSync;
  t.mock.method(fs,'linkSync',(source,target)=>{
    if(target.endsWith('unsupported.json'))throw Object.assign(Error('no hard links'),{code:'ENOTSUP'});
    fs.writeFileSync(target,'newer',{flag:'wx'});
    return link(source,target);
  });
  for(const file of ['unsupported.json','competing.json'])assert((await run({...output,path:file})).isError);
  assert(!exists('unsupported.json'));assert.equal(fs.readFileSync(path.join(home,'competing.json'),'utf8'),'newer');
  assert(!fs.readdirSync(home).some(name=>/^\.alpha-.*\.tmp$/.test(name)));
});

test('json: never certify a different report or remove a replacement during cleanup',async t=>{
  const link=fs.linkSync; let stage;
  t.mock.method(fs,'linkSync',(source,target)=>{
    link(source,target);
    // Simulate a workspace sync replacing both paths before publication returns.
    fs.renameSync(source,source+'.original');
    fs.writeFileSync(source,'keep',{flag:'wx'});stage=source;
    fs.renameSync(target,target+'.original');
    fs.writeFileSync(target,'[]',{flag:'wx'});
  });
  const result=await run({...output,path:'synced.json'});
  assert(stage);assert(result.isError,'receipt must not certify replaced output');
  assert.equal(fs.readFileSync(stage,'utf8'),'keep');
  assert.equal(fs.readFileSync(path.join(home,'synced.json'),'utf8'),'[]');
});

test('json: strict preflight, exact bytes, exclusive create and bounded output',async()=>{
  const n=approvals.filter(x=>x.startsWith('bash:')).length;
  for(const args of [{...output,onSuccess:final},{...output,run_in_background:true},{command:final},
    ...['../other.json','dir/out.json','/tmp/out.json','bad.txt','CON.json','a\\b.json'].map(path=>({command:final,path}))])
    assert((await run(args)).isError);
  assert.equal(approvals.filter(x=>x.startsWith('bash:')).length,n);
  for(const command of ['printf null','printf bad',`printf '{}'; printf warning >&2`,`printf '{}'; exit 1`,`printf '[%17000s]' ' '`]) {
    assert((await run({command,path:output.path})).isError);assert(!exists(output.path));
  }
  const exact=await run({command:`printf '[%16382s]' ' '`,path:'boundary.json'});
  assert.equal(exact.isError,false,exact.content);assert.equal(JSON.parse(exact.content).bytes,16384);
  assert((await run({command:`printf '[%16383s]' ' '`,path:'over.json'})).isError);assert(!exists('over.json'));
  const saved=await run(output);assert.equal(saved.isError,false,saved.content);
  const data=fs.readFileSync(path.join(home,output.path),'utf8');
  assert.equal(data,'{"number":9007199254740993,"msg":"成功"}');
  assert.equal(JSON.parse(saved.content).sha256,createHash('sha256').update(data).digest('hex'));
  assert(!saved.content.includes('9007199254740993'));
  assert((await run({...output,command:final})).isError);assert(!exists('forbidden'));
  if(process.platform!=='win32') {
    fs.symlinkSync('unwritten.json',path.join(home,'alias.json'));
    assert((await run({...output,path:'alias.json'})).isError);assert(!exists('unwritten.json'));
  }
  const hide=view=>({...view,tools:view.tools.filter(t=>t.name!=='write_file')});
  b.core.bus.onPipe('agent:tools:visible',hide);
  try {assert((await run({...output,path:'hidden.json'})).isError);assert(!exists('hidden.json'));}
  finally {b.core.bus.offPipe('agent:tools:visible',hide);}
});
