import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { once } from 'node:events';

let phase = 'running scenarios';
const watchdog = setTimeout(() => {
  console.error(`Codex integration timed out (${phase}); active resources: ${process.getActiveResourcesInfo().join(', ')}`);
  process.exit(1);
}, 30000);
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ashub-codex-audit-'));
await fs.cp(new URL('../examples/extensions/project-management/', import.meta.url),path.join(dir,'extensions','project-management'),{recursive:true});
process.env.AGENT_SH_HOME = dir;
process.env.HOME = dir;
process.env.USERPROFILE = dir;
process.env.ASHUB_TOKEN = 'isolated-audit-token';
if (process.platform !== 'win32') {
 const shell=path.join(dir,'clean-bash');
 await fs.writeFile(shell, '#!/bin/sh\nexec /bin/bash --noprofile --norc "$@"\n', {mode:0o755});
 process.env.SHELL=shell;
}
for (const key of Object.keys(process.env)) if (/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(key) || key === 'OPENAI_BASE_URL') delete process.env[key];
const official = 'https://chatgpt.com/backend-api/codex/responses';
const originalFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
  if (url.href === official && phase === 'cache prefix fixture')
    return originalFetch(`http://127.0.0.1:${upstream.address().port}/responses`, init);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname)) throw new Error('External requests disabled');
  return originalFetch(input, init);
};
const { createPolicyFetch } = await import('../dist/network-policy.js');
const guardedFetch = globalThis.fetch;
let routingPolicy = { proxyEnabled: true, sessions: {} };
const networkRoutes = [];
const recordRoute = route => (input, init) => {
  const target = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  if (target.endsWith('/responses')) networkRoutes.push(route);
  return guardedFetch(input, init);
};
globalThis.fetch = createPolicyFetch(recordRoute('proxy'), recordRoute('direct'), () => routingPolicy);
const upstreamBodies = [];
const upstreamSessions = [];
let cachedTokens = 5;
let holdResponse;
const scriptedCalls = [];
const upstream = http.createServer(async (req, res) => {
  // A UTF-8 character in the tool catalog can straddle two HTTP chunks.
  let raw=''; for await (const part of req.setEncoding('utf8')) raw += part;
  upstreamBodies.push(JSON.parse(raw));
  upstreamSessions.push(req.headers.session_id);
  if (req.url === '/v1/chat/completions') {
    if (!JSON.parse(raw).stream) {
      res.writeHead(200, {'content-type':'application/json'});
      res.end(JSON.stringify({choices:[{message:{role:'assistant',content:'API_PROVIDER_OK'}}]}));
      return;
    }
    res.writeHead(200, {'content-type':'text/event-stream'});
    for (const chunk of [
      {choices:[{index:0,delta:{role:'assistant',content:'API_PROVIDER_OK'},finish_reason:null}]},
      {choices:[{index:0,delta:{},finish_reason:'stop'}]},
    ]) res.write(`data: ${JSON.stringify(chunk)}\n\n`);
    res.end('data: [DONE]\n\n');
    return;
  }
  if (holdResponse) await holdResponse();
  res.writeHead(200, {'content-type':'text/event-stream'});
  for (const ev of [
    ...(scriptedCalls.shift()?.map(([call_id,name,args],output_index)=>({type:'response.output_item.added',output_index,
      item:{type:'function_call',id:`item-${call_id}`,call_id,name,arguments:JSON.stringify(args)}})) ??
      (JSON.parse(raw).tools?.some(tool=>tool.name==='submit_result') ? [{type:'response.output_item.added',output_index:0,item:{
      type:'function_call',id:'item',call_id:'review1',name:'submit_result',arguments:JSON.stringify({
        checks:[{criterion:1,outcome:'met',observation:'fixture',evidence:'fixture:1'}],roundResult:{outcome:'met'}})}}]
      : [{type:'response.output_text.delta',delta:'CODEX_PROXY_OK'}])),
    {type:'response.completed',response:{status:'completed',usage:{input_tokens:10,output_tokens:3,
      ...(cachedTokens === undefined ? {} : {input_tokens_details:{cached_tokens:cachedTokens,cache_write_tokens:1},output_tokens_details:{reasoning_tokens:2}}),
      diagnostic_secret:'must never be retained'}}},
  ]) res.write(`data: ${JSON.stringify(ev)}\n\n`);
  res.end();
});
upstream.listen(0, '127.0.0.1'); await once(upstream,'listening');
await fs.writeFile(path.join(dir,'settings.json'), JSON.stringify({defaultProvider:'codex',startupBanner:false,'codex-provider':{models:['audit-codex-model','gpt-5.4','gpt-6.3-astra'],upstreamURL:`http://127.0.0.1:${upstream.address().port}/responses`}}));
await fs.mkdir(path.join(dir,'codex-provider'));
// Fake credentials only; no real account login or token is read.
await fs.writeFile(path.join(dir,'codex-provider/auth.json'), JSON.stringify({access:'fake-audit-access',refresh:'fake-audit-refresh',accountId:'fake-audit-account',expires:Date.now()+3600000}));
const { AshBridge } = await import('../dist/bridges/ash.js');
const { startHub } = await import('../dist/hub.js');
const bridges=[];
const hub=startHub({host:'127.0.0.1',port:0,webRoot:path.resolve('web'),makeBridge:opts=>{const b=new AshBridge(opts);bridges.push(b);return b;}});
await once(hub.server,'listening');
const url=`http://127.0.0.1:${hub.server.address().port}`;
const headers={Authorization:'Bearer isolated-audit-token','Content-Type':'application/json'};
try {
  const response=await fetch(url+'/sessions',{method:'POST',headers,body:JSON.stringify({cwd:dir})});
  const session=await response.json(); assert(response.ok,JSON.stringify(session));
  const b=bridges[0]; await b.ready();
  const models=await b.getModels();
  assert(models.models.some(m=>m.provider==='codex'));
  console.log('PASS real AshBridge registers built-in codex from isolated credentials');
  const infoFrames=[];
  const unsubscribe=b.onEvent(e=>{if(e.name==='agent:info' && e.payload.model)infoFrames.push(e.payload);});
  const unregister=b.extCtx.agent.providers.register({
    id:'same-model-api',apiKey:'fake-api-key',baseURL:`http://127.0.0.1:${upstream.address().port}/v1`,
    defaultModel:'audit-codex-model',models:[{id:'audit-codex-model',contextWindow:8192,modalities:['text']}],
  });
  try {
    await b.execCommand('/model','audit-codex-model@same-model-api');
    await new Promise(resolve=>setTimeout(resolve,0));
    assert.equal(infoFrames.at(-1).provider,'same-model-api');
    assert.deepEqual(infoFrames.at(-1).modalities,['text']);
    const messages=()=>[{role:'user',content:[{type:'text',text:'Describe this'},
      {type:'image_url',image_url:{url:'data:image/png;base64,fixture'}}]}];
    const textOnly=b.core.handlers.call('conversation:prepare',messages());
    assert.equal(textOnly[0].content.length,1,'text-only provider strips unsupported images');
    const photo = {role:'user',content:messages()[0].content.slice(1)};
    const [omitted] = b.core.handlers.call('conversation:prepare',[photo]);
    assert.equal(typeof omitted.content,'string');
    assert.match(omitted.content,/image omitted/i);
    assert(!omitted.content.includes('base64'));
    assert.equal(photo.content[0].type,'image_url','only the wire copy changes');
    await b.execCommand('/model','audit-codex-model@codex');
    const multimodal=b.core.handlers.call('conversation:prepare',messages());
    assert.equal(multimodal[0].content.length,2,'Codex retains images despite a matching API model ID');
    assert.deepEqual(infoFrames.at(-1).modalities,['text','image']);
    console.log('PASS same model IDs retain provider-specific UI and conversation image capabilities');
  } finally { unregister(); unsubscribe(); }
  await b.execCommand('/model','gpt-5.4@codex');
  const thinkingURL=url+'/'+session.instanceId+'/thinking';
  const fast = (codexFast, model='gpt-5.4') => fetch(thinkingURL,{method:'POST',headers,body:JSON.stringify({model,provider:'codex',codexFast})});
  assert.equal((await fast(true)).status,400,'no guessed Fast capability');
  const cache=path.join(os.homedir(),'.codex','models_cache.json');
  assert.equal(os.homedir(),dir);await fs.mkdir(path.dirname(cache),{recursive:true});
  await fs.writeFile(cache,JSON.stringify({models:[{slug:'gpt-5.4',service_tiers:[{id:'priority'}]},
    {slug:'gpt-6.3-astra',service_tiers:[{id:'priority'}],supported_reasoning_levels:[{effort:'low'},{effort:'high'}]}]}));
  const nativeState=await (await fetch(thinkingURL,{headers})).json();
  assert.equal(nativeState.codexFast,false);
  assert.equal((await fast('true')).status,400);
  assert.equal((await fast(true,'audit-codex-model')).status,409);
  assert.deepEqual(nativeState.levels,['low','medium','high','xhigh']);
  const selected=await fetch(thinkingURL,{method:'POST',headers,body:JSON.stringify({model:'gpt-5.4',provider:'codex',level:'xhigh'})});
  assert.equal(selected.status,200); assert.equal((await selected.json()).level,'xhigh');
  await b.submit('Verify native reasoning request');
  assert.equal(upstreamBodies.at(-1).reasoning.effort,'xhigh');
  assert(!('service_tier' in upstreamBodies.at(-1)));
  assert.equal((await (await fast(true)).json()).codexFast,true);
  await b.submit('Verify Fast with native reasoning');
  assert.equal(upstreamBodies.at(-1).service_tier,'priority');
  assert.equal(upstreamBodies.at(-1).reasoning.effort,'xhigh');
  assert.equal(upstreamBodies.at(-1).prompt_cache_key,upstreamBodies.at(-2).prompt_cache_key);
  const schema=upstreamBodies.at(-1).tools.find(t=>t.name==='spawn_agent').parameters.properties;
  for (const fields of [schema,schema.tasks.items.properties]) {
    assert.equal(fields.thinking.type,'string'); assert.equal(fields.fast.type,'boolean');
    assert(!fields.model,'model overrides remain host-only');
  }
  const spawn=b.extCtx.agent.getTools().find(t=>t.name==='spawn_agent');
  const audit=(task, options={})=>({agent:'reviewer',task,...options});
  const dispatch=args=>spawn.execute(args,undefined,{signal:new AbortController().signal});
  await b.execCommand('/model','gpt-6.3-astra@codex');
  b.setThinking('high');
  assert.equal(b.getThinking().codexFast,false);
  const beforeChild=upstreamBodies.length;
  assert((await dispatch(audit('Bad effort',{thinking:'invalid'}))).isError);
  assert((await dispatch(audit('Bad flag',{fast:'true'}))).isError);
  let approvals=0;
  const stopApproving=b.onEvent(({name,payload})=>{
    if(name!=='permission:request' || !payload.title?.includes('Fast')) return;
    assert(payload.manualOnly && payload.scope==='once');
    assert.equal(payload.collaboration,true);
    b.decidePermission(payload.requestId,++approvals===1?'denied':'approved',approvals===3);
  });
  assert((await dispatch(audit('Decline priority',{fast:true}))).isError);
  assert.equal(upstreamBodies.length,beforeChild);
  const batch=await dispatch({tasks:[audit('Fast A',{thinking:'low',fast:true}),audit('Fast B',{thinking:'low',fast:true}),audit('Inherited')]});
  assert(!batch.isError,String(batch.content));
  assert.equal(approvals,2);
  const children=upstreamBodies.slice(beforeChild);
  assert.equal(children.length,3);
  assert(children.every(c=>c.model==='gpt-6.3-astra'));
  assert.deepEqual(children.map(c=>[c.reasoning.effort,c.service_tier]).sort(),[['high',undefined],['low','priority'],['low','priority']]);
  assert.equal(new Set(children.map(c=>c.prompt_cache_key)).size,3);
  const single=await dispatch(audit('Single',{thinking:'low',fast:true}));
  const follow=/\b(s\d+)\b/.exec(single.content)?.[1];
  assert(follow,String(single.content));
  assert.equal(upstreamBodies.at(-1).service_tier,'priority');
  assert((await dispatch({resume:follow,task:'Override',fast:true})).isError);
  assert(!(await dispatch({resume:follow,task:'Continue'})).isError);
  assert.equal(upstreamBodies.at(-1).reasoning.effort,'low');
  assert(!('service_tier' in upstreamBodies.at(-1)));
  const grantUrl = `${url}/${session.instanceId}/collaboration-grant`;
  assert.equal((await (await fetch(grantUrl,{headers})).json()).active,true);
  assert(!(await dispatch(audit('Remembered priority',{fast:true}))).isError);
  assert.equal(upstreamBodies.at(-1).service_tier,'priority');
  assert.equal(approvals,3); stopApproving();
  // Same native route through the installed project broker, without inheriting a
  // direct-spawn approval. The upstream is the isolated fake Responses server.
  const created=await fetch(url+'/api/projects',{method:'POST',headers,body:JSON.stringify({action:'create',name:'Audit',cwd:dir,add:[session.instanceId]})});
  assert(created.ok,await created.text());
  const local=async(name,args)=>{
    const tool=b.extCtx.agent.getTools().find(t=>t.name==='project_work_'+name);
    const result=await tool.execute(args,undefined,{signal:AbortSignal.timeout(6000)});
    assert(!result.isError,result.content);return JSON.parse(result.content);
  };
  const work='native-review',step='audit';
  b.core.bus.emit('agent:query',{query:'请派出多个subagent审查本项目，连续2轮无问题即停止，预算上限20轮。debug结束后再迭代检查多平台兼容性直至无误。'});
  const guardCall=(name,args)=>b.core.handlers.call('tool:execute',{name,args,id:'workflow-guard-'+name,tool:b.extCtx.agent.getTools().find(t=>t.name===name),signal:AbortSignal.timeout(3000)});
  assert.match((await guardCall('project_work_plan',{iteration:{confirmations:2,maxRounds:8}})).content,/maxRounds=20/);
  const planTool=b.extCtx.agent.getTools().find(t=>t.name==='project_work_plan');
  const reviewer=planTool.input_schema.properties.steps.items.properties.executor.anyOf.find(s=>s.properties.agent).properties;
  const capability=reviewer.agent;
  const emptyPlan={iteration:{confirmations:2,maxRounds:20},steps:[{id:'member-only',member:'fixture'}]};
  try {
    delete reviewer.agent; // A legacy plugin has run_local but no file reviewer.
    assert.match((await guardCall('project_work_plan',emptyPlan)).content,/升级.*未登记/);
    assert.match((await guardCall('spawn_agent',audit('unsupported'))).content,/升级.*未启动/);
  } finally { reviewer.agent=capability; }
  assert.match((await guardCall('project_work_plan',emptyPlan)).content,/计划内.*reviewer.*未登记/);
  assert.match((await guardCall('spawn_agent',audit('must not dispatch'))).content,/未启动本批子代理/);
  const executor={kind:'subagent',agent:'reviewer',task:'Verify the fixture',model:'gpt-6.3-astra',thinking:'low',fast:true,parallel:4};
  const planResult=await guardCall('project_work_plan',{work,goal:'Check synthetic files',iteration:{reviewStep:step,maxRounds:20,confirmations:2},steps:[
    {id:'first',executor,output:'Report',criteria:'Inspect first fixture'},
    {id:step,dependsOn:['first'],executor,output:'Report',criteria:[{initialState:'fixture',action:'inspect',expected:'evidence recorded'}]}]});
  assert(!planResult.isError,planResult.content);
  let localApprovals=0;
  const unsubscribeReview=b.onEvent(({name,payload})=>{
    if(name!=='permission:request'||!payload.explicit)return;
    assert.match(JSON.stringify(payload),/Codex Fast/);localApprovals++;b.decidePermission(payload.requestId,'approved');
  });
  const at=upstreamBodies.length;
  const first=await local('run_local',{work,step:'first',round:1});
  assert.equal(first.state,'completed');assert.equal(localApprovals,1);
  assert.equal(upstreamBodies.length-at,4);
  await local('review',{work,step:'first',round:1,attempt:first.attempt,decision:'accepted',reason:'Verified four synthetic requests'});
  const setGlobal=async(autoApprove,scope='all')=>{
    const response=await fetch(url+'/api/settings/auto-approve',{headers,method:'PUT',body:JSON.stringify({autoApprove,scope})});
    assert.equal(response.status,200);assert.equal((await response.json()).autoApprove,autoApprove);
  };
  await setGlobal(true);
  const receipt=await local('run_local',{work,step,round:1});
  assert.equal(receipt.state,'completed');assert.equal(localApprovals,1,'global opt-in covers the second local batch');
  assert.deepEqual(upstreamBodies.slice(at).map(c=>[c.model,c.reasoning.effort,c.service_tier]),Array(8).fill(['gpt-6.3-astra','low','priority']));
  assert.equal((await local('status',{work,step})).step.state,'awaiting_review');
  const settle=async (round,attempt)=>{
    const answer=await guardCall('project_work_review',{work,step,round,attempt,decision:'accepted',reason:'Verified fixture',
      checks:[{criterion:1,outcome:'met',evidence:'fixture:1'}],roundResult:{outcome:'met'}});
    assert(!answer.isError,answer.content);return JSON.parse(answer.content);
  };
  const followup={work:'compat',goal:'Check compatibility',iteration:{reviewStep:step,confirmations:1,maxRounds:18},
    steps:[{id:step,executor,output:'Report',criteria:[{initialState:'fixture',action:'inspect',expected:'verified'}]}]};
  assert.equal((await settle(1,receipt.attempt)).completed,false);
  assert.equal((await guardCall('project_work_plan',followup)).isError,true);
  const second=await local('run_local',{work,step:'first',round:2});
  await local('review',{work,step:'first',round:2,attempt:second.attempt,decision:'accepted',reason:'Verified fixture'});
  const final=await local('run_local',{work,step,round:2});
  assert.equal((await settle(2,final.attempt)).completed,true);
  await setGlobal(false);
  assert(await b.explicitApprovals.request({title:'Codex Fast',manualOnly:true,items:[]}));
  assert.equal(localApprovals,2,'switching off restores prompts immediately');unsubscribeReview();
  const beforePlan=upstreamBodies.length;
  assert.match((await guardCall('project_work_plan',{...followup,iteration:{...followup.iteration,maxRounds:19}})).content,/剩余 18 轮/);
  assert.match((await guardCall('project_work_plan',{...followup,steps:emptyPlan.steps})).content,/计划内.*reviewer.*未登记/);
  const nextPlan=await guardCall('project_work_plan',followup);
  assert(!nextPlan.isError,nextPlan.content);
  assert.equal(upstreamBodies.length,beforePlan,'stage registration does not launch a reviewer');
  assert.equal(JSON.parse(nextPlan.content).iteration.maxRounds,18);
  assert.equal((await local('status',{work,view:'handoff'})).state,'completed');
  assert.equal((await local('status',{work:followup.work,step})).step.state,'ready');
  assert.equal((await (await fetch(grantUrl,{headers,method:'DELETE'})).json()).active,false);
  assert.equal(b.getThinking().level,'high');assert.equal(b.getThinking().codexFast,false);
  await b.execCommand('/model','gpt-5.4@codex');
  assert.equal(b.getThinking().level,'xhigh');assert.equal(b.getThinking().codexFast,true);
  assert(!(await dispatch(audit('No implicit Fast'))).isError);
  assert(!('service_tier' in upstreamBodies.at(-1)));
  console.log('PASS per-child effort, explicit Fast, mixed batch, denial and standard resume');
  const thinkingRestore=b.getRestoreState();
  assert(thinkingRestore.thinkingSelections.some(([key,value])=>key.includes('gpt-5.4')&&value==='xhigh'));
  await b.complete([{role:'user',content:'Independent title budget'}]);
  assert.notEqual(upstreamBodies.at(-1).reasoning?.effort,'xhigh','main reasoning must not leak into title generation');
  assert(!('service_tier' in upstreamBodies.at(-1)), 'background completion never inherits Fast');
  assert.equal((await fast(false)).status,200);
  await b.submit('Return to standard');
  assert(!('service_tier' in upstreamBodies.at(-1)));
  const invalid=await fetch(thinkingURL,{method:'POST',headers,body:JSON.stringify({level:'ultra'})});
  assert.equal(invalid.status,400);
  await b.execCommand('/model','audit-codex-model@codex');
  assert.equal(b.getThinking().supported,false,'unknown models do not inherit a universal ladder');
  const restoredThinkingBridge=new AshBridge({cwd:dir,restoreState:thinkingRestore}); bridges.push(restoredThinkingBridge);
  await restoredThinkingBridge.ready();await restoredThinkingBridge.execCommand('/model','gpt-5.4@codex');
  assert.equal(restoredThinkingBridge.getThinking().level,'xhigh');
  assert.equal(restoredThinkingBridge.getThinking().codexFast,true);
  assert.equal(b.getThinking().codexFast,undefined,'other models do not inherit Fast');
  assert.equal(restoredThinkingBridge.readOnlyContext,false);restoredThinkingBridge.close();
  console.log('PASS native thinking API, actual Codex request, session restore and independent completion budgets');
  const usageFrames=[];
  b.onEvent(e=>{if(e.name==='agent:usage')usageFrames.push(e.payload)});
  await b.submit('Local mock response only');
  assert(JSON.stringify((await b.snapshot()).messages).includes('CODEX_PROXY_OK'));
  assert.equal(upstreamBodies.at(-1).model,'audit-codex-model');
  const taskSchema=b.core.handlers.call('tool:conversation_task:schema');
  assert.deepEqual(taskSchema.parameters.oneOf,[{required:['id']},{required:['requestKey']}]);
  assert.deepEqual(upstreamBodies.at(-1).tools.find(tool=>tool.name==='conversation_task'),
    {type:'function',name:'conversation_task',...taskSchema,strict:false},'Codex receives the canonical task tool');
  console.log('PASS main conversation and unmodified task schema travel through Codex Responses proxy');
  assert.equal(upstreamBodies.at(-1).prompt_cache_key,session.instanceId);
  assert.equal(upstreamSessions.at(-1),session.instanceId);
  assert.equal(usageFrames.at(-1).prompt_cache_hit_tokens,5);
  assert.equal(usageFrames.at(-1).cache_reported,true);
  assert.equal(usageFrames.at(-1).codex_usage.input_tokens_details.cached_tokens,5);
  assert.equal(usageFrames.at(-1).reasoning_tokens,2);
  assert.equal(usageFrames.at(-1).cache_write_tokens,1);
  assert(!JSON.stringify(usageFrames).includes('must never be retained'));
  cachedTokens=0;await b.submit('Explicit zero cache');
  assert.equal(usageFrames.at(-1).cache_reported,true);
  assert.equal(usageFrames.at(-1).prompt_cache_hit_tokens,0);
  assert.equal(usageFrames.at(-1).prompt_cache_miss_tokens,10);
  cachedTokens=undefined;await b.submit('Missing cache information');
  assert.equal(usageFrames.at(-1).cache_reported,false);
  assert.equal(usageFrames.at(-1).prompt_cache_hit_tokens,undefined);
  assert.equal(usageFrames.at(-1).cached_prompt_tokens,undefined);
  assert.equal(upstreamBodies.at(-1).prompt_cache_key,session.instanceId);
  cachedTokens=5;
  console.log('PASS stable session headers and cache keys; raw positive/zero/missing usage stays distinct');
  const foregroundUsages=usageFrames.length;
  const child=await b.core.handlers.call('subagent:run',{task:'Local mock child',systemPrompt:'Reply briefly',tools:[],maxIterations:2});
  assert(JSON.stringify(child).includes('CODEX_PROXY_OK'));
  const childScope=upstreamSessions.at(-1);
  assert(childScope.startsWith(session.instanceId+':subagent:'));
  assert.equal(upstreamBodies.at(-1).prompt_cache_key,childScope);
  const childId=/Subagent id: (\S+)/.exec(child)?.[1];
  assert.ok(childId);
  const originalBody=upstreamBodies.at(-1);
  const continued=await b.core.handlers.call('subagent:resume',{id:childId,task:'Local mock follow-up'});
  assert.match(continued,/CODEX_PROXY_OK/);
  assert.equal(upstreamSessions.at(-1),childScope);
  assert.equal(upstreamBodies.at(-1).prompt_cache_key,childScope);
  assert.equal(upstreamBodies.at(-1).instructions,originalBody.instructions);
  assert.equal(usageFrames.length,foregroundUsages);
  console.log('PASS resumed subagent keeps its Codex cache route and system prefix without mixing foreground usage');
  assert.equal(await b.complete([{role:'user',content:'Local mock completion'}]),'CODEX_PROXY_OK');
  console.log('PASS non-streaming completion travels through Codex Responses proxy');
  const catalog=await (await fetch(url+'/api/models',{headers})).json();
  const cfg=await (await fetch(url+'/api/config',{headers})).json();
  assert(catalog.providers.some(p=>p.name==='codex'));
  console.log('PASS signed-in Codex appears in Hub model catalog');
  assert.equal(cfg.anyProviderConfigured,true);
  assert(!JSON.stringify(cfg).includes('fake-audit-access'));
  console.log('PASS OAuth-only configuration bypasses API key onboarding without leaking tokens');
  const endpoint=b.core.handlers.call('agent:resolve-endpoint',{provider:'codex',id:'audit-codex-model'});
  b.close();
  let leaked=false;
  try {const r=await fetch(endpoint.baseURL+'/chat/completions',{method:'POST',body:'{}',signal:AbortSignal.timeout(1500)});leaked=r.status===401;} catch {}
  assert.equal(leaked,false);
  console.log('PASS session close releases Codex proxy listener');

  // Existing sessions must gain models after another session signs in.
  await fs.rm(path.join(dir,'codex-provider/auth.json'));
  const late = new AshBridge({cwd:dir,sessionId:"aabbcc"}); bridges.push(late); await late.ready();
  assert(!(await late.getModels()).models.some(m=>m.provider==='codex'));
  await fs.writeFile(path.join(dir,'codex-provider/auth.json'), JSON.stringify({access:'fake-access-2',refresh:'fake-refresh-2',accountId:'fake-account-2',expires:Date.now()+3600000}));
  let releaseActivation, activationStarted;
  const activationGate=new Promise(resolve=>releaseActivation=resolve);
  const started=new Promise(resolve=>activationStarted=resolve);
  const activateBackend=late.core.activateBackend.bind(late.core);
  late.core.activateBackend=async()=>{activationStarted();await activationGate;return activateBackend();};
  const firstDiscovery=late.getModels();await started;
  let secondFinished=false;
  const secondDiscovery=late.getModels().then(result=>{secondFinished=true;return result;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(secondFinished,false,'concurrent discovery must await backend activation');
  releaseActivation();await Promise.all([firstDiscovery,secondDiscovery]);
  late.core.activateBackend=activateBackend;
  await late.execCommand('/model', 'audit-codex-model@codex');
  routingPolicy = { proxyEnabled: false, sessions: { aabbcc: true } };
  await late.submit('First request after sign-in');
  assert.equal(networkRoutes.at(-1), 'proxy');
  const lateChild = await late.core.handlers.call('subagent:run',{task:'Late login child',systemPrompt:'Reply briefly',tools:[],maxIterations:2});
  assert(JSON.stringify(lateChild).includes('CODEX_PROXY_OK'));
  assert.equal(networkRoutes.at(-1), 'proxy', 'late-login child must inherit its parent conversation proxy override');
  routingPolicy = { proxyEnabled: true, sessions: { aabbcc: false } };
  await late.core.handlers.call('subagent:run',{task:'Direct child',systemPrompt:'Reply briefly',tools:[],maxIterations:2});
  assert.equal(networkRoutes.at(-1), 'direct', 'parent direct mode must also apply after late login');
  routingPolicy = { proxyEnabled: true, sessions: {} };
  console.log('PASS late-login Codex child requests inherit their parent network setting');
  assert(JSON.stringify((await late.snapshot()).messages).includes('CODEX_PROXY_OK'));
  const firstEndpoint=late.core.handlers.call('agent:resolve-endpoint',{provider:'codex',id:'audit-codex-model'});
  await late.core.handlers.call('command:/codex-logout','');
  assert(!(await late.getModels()).models.some(m=>m.provider==='codex'));
  assert.equal((await (await fetch(url+'/api/config',{headers})).json()).anyProviderConfigured,false);
  await assert.rejects(fetch(firstEndpoint.baseURL+'/chat/completions',{signal:AbortSignal.timeout(1500)}));
  await fs.writeFile(path.join(dir,'codex-provider/auth.json'), JSON.stringify({access:'fake-access-3',refresh:'fake-refresh-3',accountId:'fake-account-3',expires:Date.now()+3600000}));
  await late.submit('Request after signing back in');
  assert.equal(upstreamBodies.at(-1).model,'audit-codex-model');
  console.log('PASS late sign-in, concurrent discovery, sign-out and re-login reuse the session safely');

  const { updateSettings } = await import('agent-sh/settings');
  updateSettings({defaultProvider:'api-fixture',providers:{'api-fixture':{
    apiKey:'fake-fixture-key',baseURL:`http://127.0.0.1:${upstream.address().port}/v1`,
    defaultModel:'api-fixture-model',models:['api-fixture-model'],
  }},'codex-provider':{models:'malformed-extension-setting'}});
  // A broken optional Codex extension must not prevent a healthy API session.
  const independent=new AshBridge({cwd:dir});bridges.push(independent);
  const loadErrors=[];
  independent.onEvent(e=>{if(e.name==='ui:error' && e.payload.message?.includes('Codex provider'))loadErrors.push(e.payload.message);});
  await independent.ready();
  assert((await independent.getModels()).models.some(m=>m.provider==='api-fixture'));
  await independent.submit('Use the independent API fixture');
  assert(JSON.stringify((await independent.snapshot()).messages).includes('API_PROVIDER_OK'));
  assert.equal(await independent.complete([{role:'user',content:'API completion'}]),'API_PROVIDER_OK');
  assert.equal(loadErrors.length,1,'repeated discovery and requests must not repeat the same extension error');
  // The already active Codex session should fail clearly, but allow switching away.
  // Keep its preferred provider Codex so the kernel does not select the new API default.
  updateSettings({defaultProvider:'codex'});
  await assert.rejects(late.submit('Broken Codex must not use a stale endpoint'),/Codex provider/);
  updateSettings({'codex-provider':{providerId:'renamed-codex'}});
  await assert.rejects(late.submit('A failed rename still belongs to the previous Codex endpoint'),/Codex provider/);
  await late.execCommand('/model','api-fixture-model@api-fixture');
  await late.submit('Continue with the independent provider');
  assert(JSON.stringify((await late.snapshot()).messages).includes('API_PROVIDER_OK'));
  updateSettings({'codex-provider':{providerId:'codex',models:['audit-codex-model']}});
  assert((await independent.getModels()).models.some(m=>m.provider==='codex'));
  await independent.execCommand('/model','audit-codex-model@codex');
  await independent.submit('Codex after repairing configuration');
  assert(JSON.stringify((await independent.snapshot()).messages).includes('CODEX_PROXY_OK'));
  console.log('PASS optional Codex failure isolates API sessions, permits switching away and recovers after repair');
  independent.close();
  late.close();

  // Exercise live cache refresh through the real provider while a request waits
  // for headers. Only isolated credentials and a local mock upstream are used.
  const writeCatalog=ids=>fs.writeFile(cache,JSON.stringify({models:ids.map(slug=>({slug,visibility:'list',context_window:500000,input_modalities:['text','image']}))}));
  await writeCatalog(['audit-codex-model']);
  updateSettings({defaultProvider:'codex','codex-provider':{models:[]}});
  const live=new AshBridge({cwd:dir});bridges.push(live);await live.ready();
  await live.execCommand('/model','audit-codex-model@codex');
  const before=live.core.handlers.call('agent:resolve-endpoint',{provider:'codex',id:'audit-codex-model'});
  let releaseResponse,startedResponse;
  const blocked=new Promise(resolve=>releaseResponse=resolve);
  const startedRequest=new Promise(resolve=>startedResponse=resolve);
  holdResponse=()=>{startedResponse();return blocked;};
  const responsePending=live.submit('Keep this request alive during model refresh');
  await startedRequest;
  const changed=new Promise(resolve=>{
    const off=live.onEvent(e=>{if(e.name==='agent:providers:changed'){off();resolve();}});
  });
  try {
    await writeCatalog(['audit-codex-model','new-account-model']);
    await changed; // Automatic observer; no manual getModels call triggers it.
    assert((await live.getModels()).models.some(m=>m.provider==='codex'&&m.model==='new-account-model'));
    const after=live.core.handlers.call('agent:resolve-endpoint',{provider:'codex',id:'audit-codex-model'});
    assert.equal(after.baseURL,before.baseURL);assert.equal(after.apiKey,before.apiKey);
  } finally {holdResponse=undefined;releaseResponse();await responsePending;}
  assert(JSON.stringify((await live.snapshot()).messages).includes('CODEX_PROXY_OK'));
  console.log('PASS automatic Codex catalog refresh preserves the live proxy and in-flight response');
  live.close();

  // The synthetic official URL is intercepted above and sent only to our loopback SSE server.
  phase='cache prefix fixture';
  // Even with a leftover experimental setting, assignments and keys stay session-local.
  updateSettings({'codex-provider':{upstreamURL:official,models:['audit-codex-model'],cacheInstructions:true,projectCache:true}});
  for(const [sessionId,task,other] of [['route-one','first-task','second-task'],['route-two','second-task','first-task']]) {
    const bridge=new AshBridge({cwd:dir,sessionId,provider:'codex',model:'audit-codex-model',
      conversationAccess:{assignmentContext:()=>({id:task,corrected:true,previous:()=>undefined})}});
    bridges.push(bridge);await bridge.ready();
    try {
      await bridge.submit(`private input ${sessionId}`);
      const body=upstreamBodies.at(-1);
      assert.equal(upstreamSessions.at(-1),sessionId);assert.equal(body.prompt_cache_key,sessionId);assert.equal(body.store,false);
      assert(body.input[0].content[0].text.includes(`Active assignment: ${task}`));
      assert(JSON.stringify(body.input).includes(`Correction to ${task}`));assert(!JSON.stringify(body).includes(other));
    } finally {bridge.close();}
  }
  const request=async (upstreamURL,cacheInstructions)=>{
    updateSettings({'codex-provider':{upstreamURL,models:['audit-codex-model'],cacheInstructions}});
    const bridge=new AshBridge({cwd:dir,sessionId:'same-prefix',provider:'codex',model:'audit-codex-model',instructions:'fixture:scope'});
    bridges.push(bridge);await bridge.ready();
    await bridge.submit('fixture:user');const first=upstreamBodies.at(-1);
    if (cacheInstructions && upstreamURL===official) {
      await bridge.submit('next');const next=upstreamBodies.at(-1);
      assert.deepEqual(next.input.slice(0,first.input.length),first.input);
      assert.equal(next.instructions,'');assert.deepEqual(next.tools,first.tools);
      assert(!JSON.stringify((await bridge.snapshot()).messages).includes('fixture:scope'));
      const child=await bridge.core.handlers.call('subagent:run',{task:'fixture child',systemPrompt:'fixture:child',tools:[],maxIterations:2});
      assert.match(child,/CODEX_PROXY_OK/);const sub=upstreamBodies.at(-1);
      assert(sub.prompt_cache_key.startsWith('same-prefix:subagent:'));
      assert.equal(sub.instructions,'');assert.equal(sub.input[0].role,'developer');
      assert.match(sub.input[0].content[0].text,/fixture:child/);
      await bridge.complete([{role:'system',content:'title rules'},{role:'user',content:'title'}]);
      assert.equal(upstreamBodies.at(-1).instructions,'title rules');
      const childId=/Subagent id: (\S+)/.exec(child)?.[1];assert(childId);
      updateSettings({'codex-provider':{upstreamURL,models:['audit-codex-model'],cacheInstructions:false}});
      await bridge.submit('rollback');assert.match(upstreamBodies.at(-1).instructions,/fixture:scope/);
      assert.match(await bridge.core.handlers.call('subagent:resume',{id:childId,task:'after rollback'}),/CODEX_PROXY_OK/);
      assert.equal(upstreamBodies.at(-1).prompt_cache_key,sub.prompt_cache_key);
      assert.equal(upstreamBodies.at(-1).instructions,sub.input[0].content[0].text);
    }
    bridge.close();return first;
  };
  const old=await request(official,false);
  assert.match(old.instructions,/fixture:scope/);assert.match(old.instructions,/行动范围与授权/);
  assert.equal(old.input[0].role,'developer');
  assert.deepEqual(await request(`http://127.0.0.1:${upstream.address().port}/responses`,true),old);
  const prefix={type:'message',role:'developer',content:[{type:'input_text',text:old.instructions}]};
  assert.deepEqual(await request(official,true),{...old,instructions:'',input:[prefix,...old.input]});
  console.log('PASS official cacheable main/child preambles preserve exact instruction order, scope, history and custom gateway requests');
  await testCatalog(updateSettings);
} finally {
  phase = 'closing bridges';
  for(const b of bridges)b.close();
  phase = 'shutting down the Hub';
  await hub.shutdown();
  phase = 'closing the fixture server';
  upstream.closeAllConnections(); await new Promise(r=>upstream.close(r));
  phase = 'removing fixture files';
  await fs.rm(dir,{recursive:true,force:true});
  // Do not keep a clean worker alive. If a resource still pins the event
  // loop, the existing watchdog should report it instead of letting CI hang.
  phase = 'waiting for the worker to exit';
  watchdog.unref();
}

async function testCatalog(updateSettings) {
  // Full Hub surface, same proxy as above. No real browser, filesystem mutations,
  // accounts, task dispatch or model calls. Compare the final Responses payloads.
  const configure=lazyTools=>updateSettings({'codex-provider':{upstreamURL:official,models:['audit-codex-model'],cacheInstructions:true,lazyTools}});
  let bound, resumed=false, denied=0;
  const touched=[], unexpected=()=>{throw Error('unexpected host action')};
  const make=async restoreState=>{
    const bridge=new AshBridge({cwd:dir,sessionId:'catalog-test',provider:'codex',model:'audit-codex-model',historyAccess:{},
      instructions:'preserve this assignment\n### Instructions\nproject-work',restoreState,
      selfDebug:{available:()=>false,resuming:()=>resumed,prepare:unexpected},
      conversationAccess:{assignmentContext:()=>bound,signal:unexpected,supplement:unexpected,send:unexpected,prepareBatch:unexpected,
        assignmentReceipt:unexpected,dispatchReceipt:unexpected,deliver:unexpected,waitTasks:unexpected,confirmedDelivery:()=>undefined},
      hostAccess:{catalog:unexpected,execute:unexpected},customSubagents:()=>({projectId:'test',profiles:[]}),saveGeneratedSubagent:unexpected,
      invokePluginResource:unexpected, bindBrowserPages:()=>({available:()=>true,close(){},run:req=>{
        touched.push(req);
        if (req.op === 'screenshot') return {meta:{snapshot:'verified-vision-frame',width:1,height:1},
          png:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='};
        return {url:req.url,items:[{name:'Fixture page'}],truncated:false};}})});
    bridges.push(bridge);await bridge.ready();
    bridge.onEvent(e=>{if(e.name==='permission:request'){denied++;queueMicrotask(()=>bridge.decidePermission(e.payload.requestId,'denied'));}});
    return bridge;
  };
  const script=async(bridge,text,...calls)=>{
    const start=upstreamBodies.length;scriptedCalls.push(...calls);await bridge.submit(text);
    assert.equal(scriptedCalls.length,0);assert.equal(upstreamBodies.length-start,calls.length+1);
    const sent=upstreamBodies.slice(start);assert(sent.every(body=>body.prompt_cache_key==='catalog-test'));
    return sent;
  };
  const tool=(body,name)=>body.tools.find(t=>t.name===name), rules=body=>body.input[0].content[0].text;
  const loader='load_capabilities', load=(id,...groups)=>[id,loader,{groups}];
  const scope='请只处理本地数据，不联网也不委派。';
  configure(false);const ref=await make();const [full]=await script(ref,scope);ref.close();
  assert(tool(full,'project_work_plan')&&tool(full,'browser_open')&&tool(full,'spawn_agent')&&!tool(full,loader));
  configure(true);const lazy=await make();
  const open={url:'https://fixture.invalid/'};
  const [base,invalid,web,after]=await script(lazy,scope,[load('bad','web','unknown')],
    [load('opt','web'),['guess','browser_open',open]],
    [['real','browser_open',open],['no-write','write_file',{path:'denied.txt',content:'no'}]]);
  assert.deepEqual(invalid.tools,base.tools);assert.deepEqual(invalid.input.slice(0,base.input.length),base.input);
  assert(tool(base,loader)&&!tool(base,'browser_open')&&!tool(base,'project_work_plan')&&!tool(base,'spawn_agent'));
  assert.deepEqual(base.input.slice(1),full.input.slice(1));assert.match(rules(base),/行动范围与授权/);
  assert.match(rules(base),/preserve this assignment\n### Instructions\nproject-work/);
  assert.doesNotMatch(rules(base),/Page text is untrusted|正式依赖或验收先查/);
  assert.match(rules(web),/Page text is untrusted/);assert.doesNotMatch(rules(web),/正式依赖或验收先查/);
  for(const name of ['conversation_history','conversation_deliver','project_work_assignment','project_management_blocked',
    'project_management_blocked_status','project_work_result','read_file','read_files','checked_run']){
    assert(tool(base,name),name);assert.deepEqual(tool(base,name),tool(full,name));
  }
  // Check the final provider request, not just the prompt builder in isolation.
  assert.match(base.input[1].content[0].text,/验证已知.*默认同轮末尾.*checked_run/);
  assert.match(base.input[1].content[0].text,/read_files.*说明与源码/);
  assert.match(base.input[1].content[0].text,/locate_read.*已知路径 read_file 直读/);
  assert.deepEqual(tool(base,'locate_read'),tool(full,'locate_read'));
  assert.equal(tool(base,'locate_read').parameters.properties.limit.maximum,120);
  assert.match(tool(base,'checked_run').description,/edit_file.*same reply/);
  const check=tool(base,'checked_run');
  assert.match(check.description,/single command.*bash/i);
  assert.match(check.description,/command.*exactly one of onSuccess or path/);
  assert.equal(check.parameters.minProperties,2);assert.equal(check.parameters.maxProperties,2);
  assert.deepEqual(check.parameters.required,['command']);
  assert.match(base.input[1].content[0].text,/单条.*bash/);
  assert.match(base.input[1].content[0].text,/优先.*edit_batch.*command/);
  assert.deepEqual(tool(base,'edit_batch'),tool(full,'edit_batch'));
  assert.equal(tool(base,'edit_batch').parameters.properties.edits.minItems,2);
  assert.deepEqual(tool(web,'browser_open'),tool(full,'browser_open'));assert.deepEqual(web.tools,after.tools);
  assert.deepEqual(touched,[{op:'open',...open}]);assert.equal(denied,1);await assert.rejects(fs.access(path.join(dir,'denied.txt')), {code:'ENOENT'});
  const receipts=(await lazy.snapshot()).messages.filter(m=>m.role==='tool');
  const receipt=id=>receipts.find(r=>r.tool_call_id===id)?.content;
  assert.match(receipt('bad'),/No tools loaded/);assert.match(receipt('guess'),/Not executed/);
  assert.match(receipt('real'),/Fixture page/);assert.match(receipt('no-write'),/denied/i);
  assert(JSON.stringify(base).length<JSON.stringify(full).length*.6);
  const state=lazy.getRestoreState();assert.deepEqual(state.toolGroups,['web']);
  const [stable]=await script(lazy,'继续');assert.deepEqual(stable.tools,web.tools);assert.equal(rules(stable),rules(web));
  const endpoint=()=>lazy.core.handlers.call('agent:resolve-endpoint',{provider:'codex',id:'audit-codex-model'}).baseURL;
  const beforeToggle=endpoint();configure(false);const [rolled]=await script(lazy,'check toggle');
  assert.deepEqual(rolled.tools,full.tools);assert.equal(rules(rolled),rules(full));assert.equal(endpoint(),beforeToggle);
  configure(true);const [again]=await script(lazy,'enabled');assert.deepEqual(again.tools,web.tools);
  // An in-flight response can outlive its visibility. Simulate a plugin hiding
  // an already loaded group, then pausing the entire tool view for one request.
  let visibility='all';
  const restrict=view=>visibility==='all'?view:{...view,tools:visibility==='none'?[]:view.tools.filter(t=>!t.name.startsWith('browser_'))};
  lazy.core.bus.onPipe('agent:tools:visible',restrict);
  const sequence=['no-web','all','none','all'];
  holdResponse=()=>{visibility=sequence.shift()??'all'};
  try {
    const [sent,restricted,back,paused]=await script(lazy,'permission change', [['revoked','browser_open',open]],
      [['r1','read_file',{path:'settings.json'}]], [['r2','read_file',{path:'settings.json'}]], [['stale','browser_open',open]]);
    assert(tool(sent,'browser_open')&&!tool(restricted,'browser_open'));assert(tool(back,'browser_open')&&!paused.tools?.length);
    assert.deepEqual(touched,[{op:'open',...open}]);
    const messages=(await lazy.snapshot()).messages;
    for(const id of ['revoked','stale'])assert.match(messages.find(m=>m.tool_call_id===id).content,/Not executed/);
  } finally {holdResponse=undefined;lazy.core.bus.offPipe('agent:tools:visible',restrict);}
  const visualTools=['browser_screenshot','browser_pointer','browser_save_screenshot'];
  assert(visualTools.every(name=>!tool(base,name) && tool(web,name)));
  const [,withPixels,,comparison] = await script(lazy, '查看图表', ...[1,2,3].map(n=>[['screen-'+n,'browser_screenshot',{}]]));
  const output = id=>comparison.input.find(entry=>entry.type==='function_call_output' && entry.call_id===id).output;
  assert.match(JSON.stringify(output('screen-1')),/conversation_history/);
  assert(!JSON.stringify(output('screen-1')).includes('iVBOR'));
  for(const n of [2,3]) assert(output('screen-'+n).some(part=>part.type==='input_image'));
  assert.equal((await lazy.snapshot()).messages.filter(m=>m.tool_call_id?.startsWith('screen-') &&
    m.content.some(p=>p.type==='image_url')).length,3,'model projection never mutates stored screenshots');
  const pic = withPixels.input.find(entry => entry.type === 'function_call_output' && entry.call_id === 'screen-1');
  assert.equal(touched.at(-1)?.op, 'screenshot');
  assert(Array.isArray(pic?.output), JSON.stringify(pic));
  assert.match(pic.output.find(p=>p.type==='input_image').image_url, /^data:image\/png;base64,iVBOR/);
  assert(pic.output.some(p=>p.type==='input_text' && p.text.includes('verified-vision-frame')));
  assert(!pic.output.some(p=>p.type==='input_text' && p.text.includes('iVBOR')));
  assert.equal(denied,1,'screenshots do not trigger an additional permission prompt');
  console.log('PASS browser pixels and matching frame label arrive as Responses input_image + input_text');
  lazy.core.bus.emit('agent:reset-session',{});
  const [reset]=await script(lazy,scope);assert.deepEqual(reset.tools,base.tools);assert.equal(rules(reset),rules(base));lazy.close();
  const restored=await make({...state,toolGroups:['web','made-up']});const [same]=await script(restored,'continue');
  assert.deepEqual(same.tools,web.tools);assert.equal(rules(same),rules(web));
  const available=tool(same,loader).parameters.properties.groups.items.enum;
  const [,expanded]=await script(restored,'other',[load('all',...available)]);
  assert.deepEqual(expanded.tools,full.tools);assert.equal(rules(expanded),rules(full));restored.close();
  const member=await make();bound={id:'fixture-member',corrected:true,previous:()=>undefined};
  const [assigned]=await script(member,'[Cross-conversation message] local task');bound=undefined;
  assert.deepEqual(assigned.tools,base.tools);assert.match(rules(assigned),/Active assignment: fixture-member/);
  assert.match(rules(assigned),/人员|成员只按任务消息执行/);assert.match(JSON.stringify(assigned.input),/Correction to fixture-member/);
  resumed=true;const [wake]=await script(member,'继续');resumed=false;
  assert.match(JSON.stringify(wake.input),/Verified desktop restart/);assert.match(rules(wake),/正式依赖或验收先查/);
  for(const name of ['project_work_plan','project_work_status','project_work_preflight','project_work_run_local','project_work_review','conversation_wait','project_management_catalog'])
    assert(tool(wake,name),name);
  member.close();
  const routed=await make();const [iteration]=await script(routed,'请用子代理连续审查项目，直到连续两轮没有问题，最多八轮。');
  assert(tool(iteration,'project_work_plan')&&tool(iteration,'spawn_agent'));assert.match(rules(iteration),/正式依赖或验收先查/);
  // Even with an explicitly requested parent-only tool, a child receives only
  // its original subset; the foreground catalog and cache route stay separate.
  const start=upstreamBodies.length;
  scriptedCalls.push([['fork','spawn_agent',{task:'Read fixture only',tools:[loader,'read_file',...visualTools]}]]);
  await routed.submit('请用子代理读取本地文件。');
  const [before,child,afterChild]=upstreamBodies.slice(start);
  assert.equal(upstreamBodies.length-start,3);assert.match(child.prompt_cache_key,/^catalog-test:subagent:/);
  assert.deepEqual(child.tools.map(t=>t.name),['read_file']);assert.deepEqual(afterChild.tools,before.tools);
  routed.close();
  const advised=await make();
  advised.extCtx.agent.adviseInstruction('browser-automation',next=>next()+'\nCUSTOM_BROWSER_OVERRIDE');
  const [custom]=await script(advised,scope);assert(!tool(custom,'browser_open'));
  assert.match(rules(custom),/CUSTOM_BROWSER_OVERRIDE/);assert.doesNotMatch(rules(custom),/正式依赖或验收先查/);advised.close();
  updateSettings({'codex-provider':{upstreamURL:`http://127.0.0.1:${upstream.address().port}/responses`,models:['audit-codex-model'],lazyTools:true}});
  const gateway=await make();await gateway.submit(scope);const other=upstreamBodies.at(-1);
  assert.deepEqual(other.tools,full.tools);assert.match(other.instructions,/正式依赖或验收先查/);gateway.close();
  console.log('PASS scoped catalog: native groups, exact full recovery, atomic loads, revocation, cache prefix, reset, assignments, iteration, child isolation, plugin overrides and hot rollback');
}
