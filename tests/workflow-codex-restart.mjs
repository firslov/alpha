// Real plugin, SQLite, Codex proxy and bridge. Only the upstream is synthetic.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {createHash} from 'node:crypto';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';
import test from 'node:test';

const model='gpt-6.3-astra', key={work:'restart-audit',step:'audit',round:1};
const pin=(stage,value=stage)=>({stage,path:stage+'.txt',sha256:createHash('sha256').update(value).digest('hex')});
const progress={outcome:'progress',progressKey:'fixture.repair'};
const child=async (cwd,mode)=>{
  const native=globalThis.fetch;
  globalThis.fetch=(url,...rest)=>{
    assert.equal(new URL(url.url??url).hostname,'127.0.0.1');return native(url,...rest);
  };
  const {AshBridge}=await import('../dist/bridges/ash.js');
  const sessionId='restart-owner',projectId='restart-project',unexpected=()=>assert.fail('unexpected peer');
  const bridge=new AshBridge({cwd,sessionId,provider:'codex',model,
    customSubagents:()=>({projectId,profiles:[]}),
    conversationAccess:{waitTasks:unexpected,deliver:unexpected,dispatchReceipt:unexpected},
    hostAccess:{catalog:async()=>({currentId:sessionId,currentProjectId:projectId,conversations:[],projects:[{id:projectId,cwd,sessionIds:[sessionId]}]})}});
  try {
    await bridge.ready();let approvals=0;
    bridge.onEvent(({name,payload})=>{if(name==='permission:request') {
      approvals++;queueMicrotask(()=>bridge.decidePermission(payload.requestId,'approved'));
    }});
    const invoke=async(name,args=key)=>{
      const tool=bridge.extCtx.agent.getTools().find(t=>t.name==='project_work_'+name);assert(tool,name);
      const out=await tool.execute(args,undefined,{signal:AbortSignal.timeout(12000)});
      if(out.isError)assert.match(out.content,/"not_started"/,out.content);
      return JSON.parse(out.content);
    };
    const port=new URL(bridge.core.handlers.call('llm:get-client').config.baseURL).port;
    if(mode==='prepare'){
      await invoke('plan',{work:key.work,goal:'restart fixture',iteration:{reviewStep:key.step,maxRounds:4,confirmations:2},
        steps:[{id:key.step,executor:{kind:'subagent',agent:'reviewer',parallel:4,model,thinking:'low',fast:true,task:'Inspect your slot'},
          output:'report',criteria:[{initialState:'source',action:'inspect',expected:'checked'}]}]});
      const first=await invoke('run_local');assert.equal(first.state,'completed');
      await invoke('review',{...key,attempt:first.attempt,decision:'revise',reason:'fixture defect'});
      const second=await invoke('run_local',{...key,recheck:{attempt:first.attempt,resolution:'corrected',inputs:[pin('before'),pin('after')]}});
      assert.equal(second.state,'completed');
      await invoke('review',{...key,attempt:second.attempt,decision:'blocked',reason:'gap',block:{resumeWhen:'appendix'}});
      assert.equal(approvals,2);
    }else{
      const original=await invoke('status');assert.equal(original.totalAttempts,2);
      const {attempt,gaps}=original.step.execution.evidenceNeeded;
      assert.deepEqual(gaps.map(g=>g.slot),[1,3,4]);
      const result=await invoke('run_local',{...key,supplement:{attempt,resolution:'extra lines',inputs:[pin('extra')]}});
      const status=await invoke('status');
      if(mode!=='resume'){
        assert.equal(result.state,'not_started');assert.equal(result.reason,mode);assert.equal(approvals,0);
        assert.deepEqual(status.history,original.history);assert.equal(status.step.execution.remaining,1);
        assert.equal(status.step.preflight.reason,mode);assert.equal(result.attempt,undefined);assert.equal(result.charged,false);
        const handoff=await invoke('status',{work:key.work,view:'handoff'});
        assert.equal(handoff.state,'active');assert.equal(handoff.steps[0].preflight.reason,mode);
        assert.equal(handoff.steps[0].execution.evidenceNeeded.attempt,attempt);
        assert.doesNotMatch(JSON.stringify([result,handoff]),/fake-|127\.0\.0\.1/);
      }else{
        assert.equal(result.state,'completed',JSON.stringify(result));assert.equal(approvals,1);
        assert.equal(status.step.execution.remaining,0);assert.deepEqual(status.history.slice(0,2),original.history);
        assert.deepEqual(status.history[2].supplement.evidenceSlots,[1,3,4]);
        const accepted=await invoke('review',{...key,attempt:result.attempt,decision:'accepted',reason:'checked',
          checks:[{criterion:1,outcome:'met',evidence:'extra.txt:1'}],roundResult:progress});
        assert.equal(accepted.round,2);assert.equal(accepted.streak,0);
      }
    }
    console.log('fixture-port:'+port);
  } finally {bridge.close();}
};

if(process.argv[2]==='--fixture') await child(process.argv[3],process.argv[4]);
else for(const changes of [false,true])test(`four-slot revision survives a Codex proxy restart (intervening incompatible scopes: ${changes})`,{timeout:60000},async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'review-restart-'));
  t.after(()=>fs.rm(dir,{force:true,recursive:true}));
  const cwd=path.join(dir,'project');await fs.mkdir(cwd);
  for(const name of ['before','after','extra'])await fs.writeFile(path.join(cwd,name+'.txt'),name);
  await fs.cp(new URL('../examples/extensions/project-management/',import.meta.url),path.join(dir,'extensions/project-management'),{recursive:true});
  for(const folder of ['codex-provider','.codex'])await fs.mkdir(path.join(dir,folder));
  let phase='prepare';const calls=[];
  const upstream=http.createServer(async(req,res)=>{
    let raw='';for await(const chunk of req.setEncoding('utf8'))raw+=chunk;
    const body=JSON.parse(raw),slot=Number(/reviewer (\d)\/4/.exec(raw)?.[1]);
    assert(slot);assert.equal(body.model,model);assert.equal(body.reasoning.effort,'low');assert.equal(body.service_tier,'priority');
    const revision=raw.includes('Independent revision review'),supplement=phase==='resume';
    const outcome=supplement?'met':revision?(slot===2?'met':'unverified'):(slot===2?'unmet':'met');
    const files=outcome==='met'&&revision?['before','after']:supplement?['before','after','extra']:[];
    const index=calls.filter(c=>c.phase===phase&&c.slot===slot&&c.revision===revision).length;
    calls.push({phase,slot,revision});
    const [name,args]=index<files.length?['read_file',{path:files[index]+'.txt'}]:['submit_result',{
      checks:[{criterion:1,outcome,observation:'slot '+slot,evidence:'fixture:1'}],roundResult:progress}];
    res.writeHead(200,{'content-type':'text/event-stream'});
    for(const event of [{type:'response.output_item.added',output_index:0,item:{type:'function_call',id:'item'+index,call_id:'call'+index,name,arguments:JSON.stringify(args)}},
      {type:'response.completed',response:{status:'completed',usage:{input_tokens:10,output_tokens:2}}}])res.write(`data: ${JSON.stringify(event)}\n\n`);
    res.end();
  });
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');t.after(()=>upstream.close());
  const run=async(mode,{accountId='A',route='responses',fast=true,profile='default'}={})=>{
    phase=mode;
    await fs.writeFile(path.join(dir,'codex-provider/active.json'),JSON.stringify({profile}));
    if(profile!=='default'){
      await fs.mkdir(path.join(dir,'codex-provider/profiles'),{recursive:true});
      await fs.writeFile(path.join(dir,`codex-provider/profiles/${profile}.json`),JSON.stringify({accountId,access:'other',refresh:'fake',expires:Date.now()+3600000}));
    }
    await fs.writeFile(path.join(dir,'settings.json'),JSON.stringify({defaultProvider:'codex',startupBanner:false,
      'codex-provider':{models:[model],upstreamURL:`http://127.0.0.1:${upstream.address().port}/${route}`}}));
    await fs.writeFile(path.join(dir,'codex-provider/auth.json'),JSON.stringify({accountId,access:'fake-'+mode,refresh:'fake',expires:Date.now()+3600000}));
    await fs.writeFile(path.join(dir,'.codex/models_cache.json'),JSON.stringify({models:[{slug:model,service_tiers:fast?[{id:'priority'}]:[],supported_reasoning_levels:[{effort:'low'},{effort:'high'}]}]}));
    const env={...process.env,HOME:dir,USERPROFILE:dir,AGENT_SH_HOME:dir};delete env.NODE_TEST_CONTEXT;
    for(const k of Object.keys(env))if(/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|OPENAI_BASE_URL)$/.test(k))delete env[k];
    const {stdout}=await promisify(execFile)(process.execPath,[fileURLToPath(import.meta.url),'--fixture',cwd,mode],{env,timeout:20000});
    const port=/fixture-port:(\d+)/.exec(stdout)?.[1];assert(port);return port;
  };
  const first=await run('prepare');
  // Occupy the old ephemeral port so the next registered proxy must move.
  const parked=http.createServer();parked.listen(Number(first),'127.0.0.1');
  try {await once(parked,'listening');t.after(()=>parked.close());}catch(e){if(e.code!=='EADDRINUSE')throw e;}
  if(changes){
    await run('binding_changed',{accountId:'B'});await run('binding_changed',{route:'other'});
    await run('binding_changed',{profile:'alternate'});await run('fast_unavailable',{fast:false});
  }
  assert(calls.every(c=>c.phase==='prepare'));
  const next=await run('resume');assert.notEqual(next,first);
  assert.deepEqual([...new Set(calls.filter(c=>c.phase==='resume').map(c=>c.slot))].sort(),[1,3,4]);
});
