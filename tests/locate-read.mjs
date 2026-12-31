import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { locateRead,locateKey } from '../dist/locate-read.js';
import { createLsTool } from '../node_modules/agent-sh/dist/agent/tools/ls.js';
import { createReadFileTool } from '../node_modules/agent-sh/dist/agent/tools/read-file.js';

async function fixture(t) {
  const cwd=await fs.mkdtemp(path.join(os.tmpdir(),'alpha-locate-'));
  t.after(()=>fs.rm(cwd,{recursive:true,force:true}));
  const cache=new Map(), calls=[], controller=new AbortController();
  const ls=createLsTool(()=>cwd),reader=createReadFileTool(()=>cwd,cache);
  assert.equal(ls[locateKey],true);assert.equal(reader[locateKey],true);
  const ctx={signal:controller.signal};
  let active=true;
  const run=async (tool,args)=>{ calls.push(tool.name);return tool.execute(args,undefined,ctx); };
  const query=(args,dispatch=run)=>locateRead(ls,reader,()=>({cwd,active:()=>active}),dispatch).execute(args,undefined,ctx);
  const file=name=>path.join(cwd,name);
  return {query,controller,calls,cache,file,ls,reader,run,cwd,revoke:()=>{active=false;}};
}

test('native read cache invalidates a preserved-mtime replacement and in-place rewrite',async t=>{
  const {file,reader}=await fixture(t),target=file('report.txt');
  const read=async()=> (await reader.execute({path:'report.txt',offset:1,limit:1})).content;
  const write=async (p,value)=>{await fs.writeFile(p,value);await fs.utimes(p,1700000000,1700000000);};
  await write(target,'OLD');assert.equal(await read(),'1\tOLD');assert.match(await read(),/^File unchanged/);
  await write(file('stage'),'NEW');await fs.rename(file('stage'),target);
  assert.equal(await read(),'1\tNEW');assert.match(await read(),/^File unchanged/);
  await write(target,'LONGER');assert.equal(await read(),'1\tLONGER');
});

test('unique wildcard reads numbered UTF-8; no cache pollution; later reads see replacement',async t=>{
  const {query,calls,cache,file,reader,ls}=await fixture(t);
  await fs.mkdir(file('docs'));
  const p='docs/日志 v1.txt';await fs.writeFile(file(p),'one\n🟢 two\nthree');
  const result=await query({path:'docs',pattern:'*日志*.txt',offset:2,limit:1});
  assert.equal(result.exitCode,0);assert.deepEqual(JSON.parse(result.content),{read:true,path:p,text:'2\t🟢 two\n[1 more lines, use offset=3 to continue]'});
  assert.deepEqual(calls,['ls','read_file']);assert.equal(cache.size,0);
  await fs.writeFile(file(p),'new');assert.equal(JSON.parse((await query({path:file('docs'),pattern:'日志*'})).content).text,'1\tnew');
  assert.match((await reader.execute({path:p})).content,/new/);assert.match((await reader.execute({path:p})).content,/File unchanged/);
  assert.match((await ls.execute({path:'docs'})).content,/日志 v1.txt/);
});

test('reported path resolves identically in native reads, including a literal tilde directory',async t=>{
  const {query,file}=await fixture(t);
  await fs.mkdir(file('~'));await fs.writeFile(file('~/spec.txt'),'local');
  const result=JSON.parse((await query({path:'./~',pattern:'*spec*'})).content);
  assert.equal(result.path,file('~/spec.txt'));
});

test('returned path, nested read and edit evidence share one identity even under an aliased cwd',async t=>{
  const {file,cwd,run,ls,reader,controller}=await fixture(t);
  const {EditReads,editPath}=await import('../dist/edit-batch.js');const edits=new EditReads();
  await fs.mkdir(file('project'));await fs.writeFile(file('project/spec.txt'),'local');
  await fs.symlink(file('project'),file('workspace'),'junction');const base=file('workspace');
  const tool=locateRead(ls,reader,()=>({cwd:base,active:()=>true}),async(t,args)=>{
    const result=await run(t,args);
    if(t.name==='read_file' && !result.isError)edits.observe(args.path)(false);
    return result;
  });
  const result=JSON.parse((await tool.execute({pattern:'*spec*'},undefined,{signal:controller.signal})).content);
  assert.equal(edits.matches(editPath(base,result.path)),true);
});

test('a forwarding extension can spread arguments; serialization cannot silently select ordinary ls or read_file',async t=>{
  const {query,file,run,reader,ls}=await fixture(t);await fs.writeFile(file('note'),'local');
  const result=await query({pattern:'not*'},(tool,args)=>run(tool,{...args}));
  assert.equal(result.exitCode,0);assert.equal(JSON.parse(result.content).text,'1\tlocal');
  for (const tool of [ls,reader]) {
    let inner;
    const failed=await query({pattern:'not*'},async (current,args)=>{
      if(current!==tool)return run(current,args);
      const clone=JSON.parse(JSON.stringify(args));
      inner=await run(current,clone).catch(()=>({isError:true}));
      return inner;
    });
    assert.equal(inner?.isError,true);assert.equal(failed.isError,true);
  }
});

test('only direct, visible, case-sensitive matches; never choose a winner or fill missing results',async t=>{
  const {query,calls,file}=await fixture(t);await fs.mkdir(file('sub'));
  for(const p of ['sub/target.txt','.target.txt','TARGET.txt']) await fs.writeFile(file(p),'excluded');
  assert.deepEqual(JSON.parse((await query({pattern:'*target*'})).content),{read:false,matches:[],more:false});
  for(let i=0;i<10;i++) await fs.writeFile(file('target'+i+'.txt'),'excluded');
  const q=JSON.parse((await query({pattern:'target*.txt'})).content);assert.equal(q.read,false);assert.equal(q.more,true);assert.equal(q.matches.length,8);
  assert.deepEqual(calls,['ls','ls']);
});

test('reject malformed scopes, ranges, and recursive patterns before dispatch',async t=>{
  const {query,calls}=await fixture(t);
  for(const pattern of ['','*','~','**.md','a/b','a\\b','foo?','x[0]','.hidden','a\n','a:b','x\ud800',null,12])assert.equal((await query({pattern})).isError,true);
  for(const options of [{limit:0},{offset:0},{offset:1.2},{limit:121},{path:'..'},{path:'\0'},{other:1}])assert.equal((await query({pattern:'a.txt',...options})).isError,true);
  assert.deepEqual(calls,[]);
});

test('regular small text only: reject directories, links, binary, invalid UTF-8, images and oversize files',async t=>{
  const {query,file,calls}=await fixture(t);
  await fs.mkdir(file('folder'));await fs.writeFile(file('regular'),'excluded');await fs.link(file('regular'),file('hard'));
  if(process.platform!=='win32'){
    await fs.symlink('folder',file('link-dir'));await fs.symlink('regular',file('link-file'));
    assert.equal((await query({path:'link-dir',pattern:'abc'})).isError,true);
    assert.equal((await query({pattern:'link-file'})).isError,true);
  }
  for(const [name,data] of [['pic.png','excluded'],['big',Buffer.alloc(1048577)],['binary','excluded\0'],['invalid',Buffer.from([0xff])]])await fs.writeFile(file(name),data);
  for(const pattern of ['folder','regular','hard','pic.png','big','binary','invalid']) {
    const result=await query({pattern});assert.equal(result.isError,true,pattern);assert.doesNotMatch(result.content,/excluded/);
  }
  assert.equal(calls.filter(x=>x==='read_file').length,2);
});

test('intercepted, denied, revoked, changed and cancelled lookups disclose no text or additional reads',async t=>{
  for(const mode of ['intercept','deny','revoke','late-revoke','alter','alter-dir','cancel','fake-read','wrong-path']) {
    const {query,file,calls,run,revoke,controller}=await fixture(t);
    await fs.writeFile(file('note'),'excluded');
    const pending=query({pattern:'not*'},async (tool,args)=>{
      if(tool.name==='ls') {
        if(mode==='intercept')return {content:'["note"]',isError:false,exitCode:0};
        const found=await run(tool,args);
        if(mode==='deny')return {...found,isError:true,exitCode:1};
        if(mode==='revoke')revoke();
        if(mode==='cancel')controller.abort();
        if(mode==='alter-dir')await fs.writeFile(file('note2'),'excluded');
        return found;
      }
      if(mode==='fake-read')return {content:'1\texcluded',isError:false,exitCode:0};
      if(mode==='wrong-path')args.path=file('other');
      const result=await run(tool,args);
      if(mode==='late-revoke')revoke();
      if(mode==='alter')await fs.writeFile(file('note'),'changed');
      return result;
    });
    if(mode==='cancel')await assert.rejects(pending,{name:'AbortError'});
    else { const result=await pending;assert.equal(result.isError,true,mode);assert.doesNotMatch(result.content,/excluded/); }
    if(['intercept','deny','revoke','cancel','alter-dir'].includes(mode))assert(!calls.includes('read_file'),mode);
  }
});
