import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {once} from 'node:events';
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return{promise,resolve}};
async function until(fn){for(let i=0;i<500;i++){if(fn())return;await new Promise(r=>setTimeout(r,10))}throw Error('Fixture timed out')}

test('real bridge uses current provider, persists checkpoint, restores and cancels summary requests', {timeout:45000}, async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ashub-compact-kernel-'));
  process.env.AGENT_SH_HOME=dir;process.env.HISTFILE=path.join(dir,'history');
  for(const k of Object.keys(process.env))if(/(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN)$/.test(k))delete process.env[k];
  const requests=[],events=[];let handle;
  const server=http.createServer(async(req,res)=>{try{let body='';for await(const p of req)body+=p;const data=JSON.parse(body);requests.push(data);await handle(data,res)}catch(e){res.destroy(e)}});
  const send=(res,delta,finish='stop',prompt=100)=>{res.writeHead(200,{'content-type':'text/event-stream'});res.end('data: '+JSON.stringify({choices:[{index:0,delta,finish_reason:null}]})+'\n\ndata: '+JSON.stringify({choices:[{index:0,delta:{},finish_reason:finish}],usage:{prompt_tokens:prompt,completion_tokens:20,total_tokens:prompt+20}})+'\n\ndata: [DONE]\n\n')};
  const respond=(res,text,prompt)=>send(res,{content:text},'stop',prompt);
  const callTool=(res,id,name,args)=>send(res,{tool_calls:[{index:0,id,type:'function',function:{name,arguments:JSON.stringify(args)}}]},'tool_calls');
  let bridge;const originalFetch=globalThis.fetch;
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');const origin=`http://127.0.0.1:${server.address().port}`;
    globalThis.fetch=(input,init)=>{const u=new URL(typeof input==='string'||input instanceof URL?input:input.url);if(u.origin!==origin)throw Error('Only local fixture traffic allowed');return originalFetch(input,init)};
    await fs.writeFile(path.join(dir,'settings.json'),JSON.stringify({startupBanner:false,disabledBuiltins:['rolling-history','codex-provider'],defaultProvider:'fixture',autoCompact:false,providers:{fixture:{apiKey:'fake',baseURL:origin+'/v1',defaultModel:'fixture-model',models:['fixture-model',...([8192,16384,32768].map(contextWindow=>({id:`short-${contextWindow}`,contextWindow,maxTokens:contextWindow===16384?3072:contextWindow/2})))],contextWindow:60000}}}));
    const {AshBridge}=await import('../dist/bridges/ash.js');
    const {SessionStore}=await import('../dist/history/session-store.js');
    const {createCapture}=await import('../dist/history/capture.js');
    const {createCompactionStrategy}=await import('../dist/history/compaction-strategy.js');
    const {createHistoryReader}=await import('../dist/history/history-reader.js');
    const file=path.join(dir,'tree.jsonl'),store=new SessionStore(file,{create:{sessionId:'fixture',cwd:dir}});
    const initial=Array.from({length:10},(_,i)=>[{role:'user',content:i===0?'背景。'.repeat(100)+'完成验证前不要停止，不能发布':'补充 '+i},{role:'assistant',content:'tool evidence '.repeat(2000)}]).flat();
    const legacy={role:'assistant',content:null,tool_calls:[{id:'legacy-cancelled',type:'function',function:{name:'fixture',arguments:'{}'}}]};
    initial.splice(2,0,legacy);
    let capture;let projections=0;
    const strategy=createCompactionStrategy(()=>store,()=>capture,undefined,async()=>projections++);
    bridge=new AshBridge({sessionId:'fixture',cwd:dir,provider:'fixture',model:'fixture-model',initialMessages:initial,compactionStrategy:strategy,historyAccess:createHistoryReader(()=>store)});
    bridge.onEvent(e=>events.push(e));await bridge.ready();capture=createCapture(bridge,()=>store);await capture.flush();
    handle=async(data,res)=>{
      if(!data.tools){const input=JSON.parse(data.messages[1].content),id=input.records.at(-1).id;
        respond(res,JSON.stringify({state:{goal:[],open:[{text:'验证尚未完成',sourceIds:[id]}],next:[],blockers:[]},history:[]}));
      }else respond(res,'Main response');
    };
    const compacted=await bridge.compact({kind:'two-tier-pin',target:8000});
    assert(compacted && compacted.after<compacted.before);assert.equal(requests.length,1);
    assert.equal(requests[0].model,'fixture-model');assert(!requests[0].tools);assert.equal(requests[0].stream,true);
    assert.equal(store.getEntry(store.getActiveLeaf()).checkpoint.mode,'semantic');assert.equal(projections,1);
    const snap=await bridge.snapshot();assert(snap.messages[0].content.includes('完成验证前不要停止，不能发布'));
    assert.deepEqual(new SessionStore(file).buildMessages(),snap.messages);
    assert.deepEqual(store.getHistoryEntries()[2].message,legacy,'legacy call remains in raw journal');
    assert(!events.some(e=>e.name==='agent:response-chunk'),'summary must not render as the assistant answer');
    await bridge.submit('继续');assert(requests.at(-1).tools.some(t=>t.function.name==='conversation_history'));
    assert(requests.at(-1).messages.some(m=>String(m.content).includes('验证尚未完成')));
    // New source history gives a second eligible compaction, then cancel it.
    const large=(await bridge.snapshot()).messages.concat(initial);
    await bridge.compact({kind:'replace',messages:large});await capture.flush();
    const gate=deferred();let closed=false;
    const {getSettings}=await import('agent-sh/settings');getSettings().autoCompact=true;
    // The already-open bridge has its own settings overlay.
    bridge.core.handlers.call('config:settings').setSessionOverlay({autoCompact:true});
    handle=async(_data,res)=>{res.on('close',()=>closed=true);await gate.promise;if(!res.destroyed)respond(res,'{}')};
    const before=requests.length,pending=bridge.submit('再次继续');await until(()=>requests.length>before);
    const leaf=store.getActiveLeaf();
    bridge.cancel();assert.equal((await pending).stopReason,'cancelled');await until(()=>closed);gate.resolve();assert.equal(store.getActiveLeaf(),leaf);
    assert.equal(requests.length,before+1,'cancelled auto-compaction must not start the main model request');
    assert(!requests[before].tools,'cancellation must interrupt a summary, not the main tool-enabled request');
    assert.deepEqual(events.filter(e=>e.name==='agent:request-status').map(e=>e.payload.phase),
      ['compacting','summarizing','clear'],'manual operations are silent and cancelled work never enters verification');

    for(const phase of ['opening','reading']) await t.test(`semantic gate survives cancellation while ${phase} ignores abort`,{timeout:5000},async()=>{
      const entered=deferred(), release=deferred(), cleaned=deferred();
      const workspace=path.join(dir,`semantic-${phase}`);
      await fs.mkdir(workspace);
      const tree=new SessionStore(path.join(workspace,'tree.jsonl'),{create:{sessionId:phase,cwd:workspace}});
      let cap, fakeCalls=0, signal;
      const subject=new AshBridge({sessionId:phase,cwd:workspace,provider:'fixture',model:'fixture-model',
        initialMessages:initial.filter(m=>m!==legacy).map(({role,content})=>({role,content})),
        compactionStrategy:createCompactionStrategy(()=>tree,()=>cap)});
      const fake={async stream(options){
        const first=++fakeCalls===1;
        const controller=new AbortController();
        if(first){
          signal=options.signal;
          controller.signal.addEventListener('abort',()=>cleaned.resolve(),{once:true});
          if(phase==='opening'){entered.resolve();await release.promise;}
        }
        return {controller,async *[Symbol.asyncIterator](){
          if(first && phase==='reading'){entered.resolve();await release.promise;}
          const id=JSON.parse(options.messages[1].content).records.at(-1).id;
          const content=JSON.stringify({state:{goal:[],open:[{text:'Still to verify',sourceIds:[id]}],next:[],blockers:[]},history:[]});
          yield {choices:[{delta:{content},finish_reason:'stop'}]};
        }};
      }};
      const run=()=>subject.core.handlers.call('conversation:compact',{target:8000,force:true});
      try {
        await subject.ready();cap=createCapture(subject,()=>tree);await cap.flush();
        subject.core.handlers.advise('llm:get-client',()=>fake);
        const leaf=tree.getActiveLeaf(), pending=run();
        await Promise.race([entered.promise,pending.then(()=>{throw Error('compaction returned before opening the fixture stream')})]);
        subject.cancel();assert.equal(await pending,null);assert(signal.aborted);
        assert.equal(tree.getActiveLeaf(),leaf);
        const retry=await run();
        assert.equal(fakeCalls,1,'cancelled helper must not release the gate while its stream is still live');
        assert.equal(retry,null);assert.equal(tree.getActiveLeaf(),leaf);
        release.resolve();await cleaned.promise;
        // Give the helper run and the gate's settlement reaction a microtask checkpoint.
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(tree.getActiveLeaf(),leaf,'late work must not commit');
        assert(await run());assert.equal(fakeCalls,2);
        assert.equal(tree.getEntry(tree.getActiveLeaf()).checkpoint.mode,'semantic');
      } finally {release.resolve();subject.close();}
    });

    let fixtureNumber=0;
    const repeatTokens=(label,n)=>label.padEnd(n*4,'x');
    const shortHistory=(window,pieces)=>Array.from({length:pieces},(_,i)=>[
      {role:'user',content:i===0?'Fixture constraint: retain full original user text.':'Fixture follow-up '+i},
      {role:'assistant',content:repeatTokens('Fixture evidence '+i+' ',Math.floor(window*0.11))},
    ]).flat();
    const openShort=async(t,window,initial,overhead=true,history=false,options={})=>{
      const id=`short-budget-${++fixtureNumber}`,workspace=path.join(dir,id);
      await fs.mkdir(workspace);
      const file=path.join(workspace,'tree.jsonl');
      const tree=new SessionStore(file,{create:{sessionId:id,cwd:workspace}});
      let cap;
      const {summaryPolicy,...bridgeOptions}=options;
      const short=new AshBridge({sessionId:id,cwd:workspace,provider:'fixture',model:`short-${window}`,
        initialMessages:initial,compactionStrategy:createCompactionStrategy(()=>tree,()=>cap,undefined,undefined,undefined,summaryPolicy),
        ...(history ? { historyAccess:createHistoryReader(()=>tree) } : {}),...bridgeOptions});
      t.after(()=>short.close());await short.ready();cap=createCapture(short,()=>tree);await cap.flush();
      short.core.handlers.call('config:settings').setSessionOverlay({autoCompact:overhead});
      short.core.handlers.advise('system-prompt:build',()=>repeatTokens('Fixture system prompt ',overhead?window*0.08:60));
      short.core.handlers.advise('dynamic-context:build',()=>repeatTokens('Fixture dynamic context ',overhead?window*0.07:30));
      if(overhead)short.extCtx.agent.registerTool({name:'budget_fixture_tool',description:repeatTokens('Fixture schema overhead ',window*0.08),
        input_schema:{type:'object',properties:{}},execute:async()=>{throw Error('Fixture tool must not run')}});
      return {short,tree,file};
    };
    // These two boundary probes measure usage calibration and recall, not shell
    // availability. A Windows host may advertise both Bash and PowerShell.
    const withoutShells=short=>short.core.bus.onPipe('agent:tools:visible',view=>({
      ...view,tools:view.tools.filter(t=>t.name!=='bash' && t.name!=='pwsh'),
    }));
    const summarize=(data,res)=>{
      const input=JSON.parse(data.messages[1].content),id=input.records.at(-1).id;
      respond(res,JSON.stringify({state:{goal:[],open:[],next:[],blockers:[]},history:[{text:'Fixture evidence retained',sourceIds:[id]}]}));
    };
    await t.test('an automatic summary retry does not post a second progress line',async st=>{
      const {short}=await openShort(st,8192,shortHistory(8192,9),true,true);
      let attempts=0;const notices=[];
      short.onEvent(e=>{if(e.name==='ui:info' && /retrying/.test(e.payload.message))notices.push(e.payload.message)});
      handle=(data,res)=>{
        if(data.tools)return respond(res,'Done');
        if(++attempts>1)return summarize(data,res);
        res.writeHead(400,{'content-type':'application/json'});
        res.end(JSON.stringify({error:{type:'codex_proxy_error',status:503,message:'synthetic retry',retryable:true,retry_after:'0'}}));
      };
      assert.equal((await short.submit('Summary retry')).stopReason,'end_turn');
      assert.equal(attempts,2);assert.deepEqual(notices,[]);
    });
    await t.test('semantic deadline closes the summary socket and resumes the main turn with fallback',async st=>{
      const {short,tree,file}=await openShort(st,8192,shortHistory(8192,9),true,true,{summaryPolicy:{timeoutMs:500}});
      let closed=false,summaryCalls=0,mainCalls=0;
      handle=async(data,res)=>{
        if(!data.tools){summaryCalls++;res.once('close',()=>closed=true);return;}
        mainCalls++;respond(res,'Main reply after bounded summary');
      };
      assert.equal((await short.submit('Continue after the semantic deadline')).stopReason,'end_turn');
      await until(()=>closed);
      assert.equal(summaryCalls,1);assert.equal(mainCalls,1);
      const checkpoint=tree.getBranch().find(e=>e.type==='compaction').checkpoint;
      assert.equal(checkpoint.mode,'fallback');
      assert(new SessionStore(file).buildMessages()[0].content.includes('Fixture constraint: retain full original user text.'));
    });
    for(const window of [8192,16384,32768])await t.test(`${window}: assembled overhead crosses high water; below-water calls do not compact`,async st=>{
      getSettings().autoCompact=true;
      const output=window===16384?3072:window/4;
      handle=(data,res)=>data.tools?safeMain(data,res):summarize(data,res);
      const safeMain=(data,res)=>{assert.equal(data.model,`short-${window}`);respond(res,'Fixture reply');};
      const low=await openShort(st,window,shortHistory(window,1));
      assert.equal(low.short.core.handlers.call('agent:get-compaction-state').autoCompactThresholdTokens,Math.floor((window-output)*0.85));
      const lo=requests.length;await low.short.submit('Low-water fixture');
      assert.equal(requests.length-lo,1);
      assert.equal(requests[lo].max_tokens,output);
      assert(requests[lo].messages[0].content.includes('Fixture system prompt'));
      assert(requests[lo].messages.at(-1).content.includes('Fixture dynamic context'));
      assert(requests[lo].tools.some(tool=>tool.function.name==='budget_fixture_tool'));
      const source=shortHistory(window,window===16384?5:4);
      const high=await openShort(st,window,source);
      const {requestBudget}=await import('../dist/history/compaction-strategy.js');
      assert.equal(requestBudget({messages:source,contextWindow:window,maxTokens:output}).shouldCompact,false);
      const phases=[];high.short.onEvent(e=>{if(e.name==='agent:request-status')phases.push(e.payload.phase)});
      const hi=requests.length;await high.short.submit('High-water fixture');
      assert.deepEqual(phases,['compacting','summarizing','checkingContext','clear']);
      assert.equal(requests.length-hi,2,'overhead must push this request over the trigger threshold');
      assert(!requests[hi].tools);
      assert.equal(requests[hi].max_tokens,output);
      assert.equal(requests[hi+1].max_tokens,output);
      assert.equal(high.tree.getBranch().filter(e=>e.type==='compaction').length,1);
      assert.deepEqual(high.tree.getHistoryEntries().slice(0,source.length).map(e=>e.message),source);
    });
    await t.test('provider-reported prompt usage informs the next request; explicit threshold remains in effect',async st=>{
      const {requestBudget}=await import('../dist/history/compaction-strategy.js');
      const contextWindow=8192;
      const run=await openShort(st,contextWindow,shortHistory(6144,2),false);
      withoutShells(run.short);
      const settings=run.short.core.handlers.call('config:settings');
      settings.setSessionOverlay({autoCompact:false,autoCompactThreshold:0.9});
      assert.equal(run.short.core.handlers.call('agent:get-compaction-state').autoCompactThreshold,0.9);
      let first=true;
      handle=(data,res)=>{
        if(!data.tools)return summarize(data,res);
        const estimate=requestBudget({messages:data.messages,tools:data.tools,contextWindow,maxTokens:data.max_tokens}).estimate;
        respond(res,'Fixture usage reply',first?Math.ceil(estimate*1.7):estimate);first=false;
      };
      const start=requests.length;await run.short.submit('Fixture calibration source');
      assert.equal(requests.length-start,1);
      settings.setSessionOverlay({autoCompact:true});
      const request=requests[start],base=requestBudget({messages:request.messages,tools:request.tools,contextWindow,maxTokens:request.max_tokens,thresholdRatio:0.9});
      assert(!request.tools.some(t=>t.function.name==='project_management_create_members'),'no management host in this bridge');
      assert(base.threshold-base.estimate>100,'uncalibrated request should be below the configured high water');
      assert(base.estimate*1.7>base.threshold,'reported usage should cross the high water');
      await run.short.submit('Fixture calibration follow-up');
      assert.equal(requests.length-start,3);
      assert(!requests[start+1].tools);
      assert.equal(run.tree.getBranch().filter(e=>e.type==='compaction').length,1);
    });
    await t.test('a tool group total is metered once, never used as a prompt sample',async st=>{
      const {short,tree}=await openShort(st,32768,shortHistory(32768,3),false);
      const h=short.core.handlers, budgets=[], meters=[], usageGroup={};
      short.onEvent(e=>{if(e.name==='agent:usage')meters.push(e.payload)});
      h.advise('conversation:request-budget',(next,input)=>{
        const budget=next(input);if(input.messages.length)budgets.push(budget);return budget;
      });
      const usage={prompt_tokens:926589,completion_tokens:10,total_tokens:926599,prompt_tokens_details:{cached_tokens:836005}};
      let step=0;
      st.mock.method(h.call('llm:get-client'),'stream',async options=>(async function*(){
        if(!options.tools){yield {choices:[{delta:{content:'{}'},finish_reason:'stop'}]};return;}
        if(++step===1){
          const call={index:0,id:'list',type:'function',function:{name:'todolist',arguments:'{}'}};
          yield {usageGroup,choices:[{index:0,delta:{tool_calls:[call]},finish_reason:'tool_calls'}]};return;
        }
        yield {choices:[{index:0,delta:{content:'ok'},finish_reason:'stop'}],...(step===2?{usageGroup,usage}:{})};
      })());
      assert.equal((await short.submit('Query the list')).stopReason,'end_turn');
      const last=budgets.at(-1),live=h.call('conversation:estimate-prompt-tokens');
      assert.equal(step,2);assert.equal(meters.length,1);
      const [meter]=meters;
      assert.deepEqual([meter.prompt_tokens,meter.total_tokens,meter.prompt_cache_hit_tokens],[926589,926599,836005]);
      assert(!('usageGroup' in meter));
      h.call('config:settings').setSessionOverlay({autoCompact:true});
      const start=budgets.length;
      await short.submit('Continue');
      const next=budgets[start];
      assert.equal(next.scale,1,'the group total must not double the next prompt estimate');
      assert(next.estimate<next.threshold && next.estimate*2>next.threshold);
      assert.equal(tree.getBranch().filter(e=>e.type==='compaction').length,0);
      assert.equal(meter.estimated_context_tokens,last.estimate);
      assert(live>=last.estimate && live<last.estimate+100,'live prompt baseline should include only this request and its reply');
      await short.submit(repeatTokens('Real growth ',next.threshold-next.estimate+500));
      assert.equal(tree.getBranch().filter(e=>e.type==='compaction').length,1);
    });
    await t.test('managed Codex counts opaque reasoning separately without stripping wire or journal fields',async st=>{
      const {registerCodexEndpoint}=await import('../dist/providers/codex-retry.js');
      const {requestBudget}=await import('../dist/history/compaction-strategy.js');
      const item={type:'reasoning',summary:[{type:'summary_text',text:'visible reasoning evidence'}],encrypted_content:'AbC='.repeat(8500)};
      const initial=[{role:'user',content:'Original fixture prompt'},{role:'assistant',content:'Fixture answer',reasoning_details:[{type:'codex.reasoning',item}]}];
      const {short,tree}=await openShort(st,8192,initial,false);
      const budget=await short.core.handlers.call('conversation:request-budget',{messages:initial,contextWindow:8192,baseURL:origin+'/v1'});
      const unregister=registerCodexEndpoint(origin+'/v1');
      try {
        assert.equal(budget.shouldCompact,true,'ordinary transports do not assume Codex semantics');
        const coded=requestBudget({messages:initial,contextWindow:8192,codex:true});
        assert.equal(coded.opaqueReasoningBytes,Buffer.byteLength(item.encrypted_content));
        assert(coded.estimate>10 && !coded.shouldCompact);
        short.core.handlers.call('config:settings').setSessionOverlay({autoCompact:true});
        handle=(data,res)=>data.tools?respond(res,'Provider fixture reply'):summarize(data,res);
        const at=requests.length; await short.submit('Continue with reasoning');
        assert.equal(requests.length-at,1,'the opaque field alone must not trigger an extra model call');
        assert.deepEqual(requests[at].messages.find(m=>m.reasoning_details)?.reasoning_details[0].item,item);
        assert.deepEqual(tree.getHistoryEntries()[1].message.reasoning_details[0].item,item);
      } finally { unregister(); }
    });
    await t.test('image admission measures the same archived history the provider receives',async st=>{
      const initial=Array.from({length:5},(_,i)=>[
        {role:'user',content:[{type:'image_url',image_url:{url:'data:image/png;base64,'+Buffer.alloc(80,i).toString('base64')}}]},
        {role:'assistant',content:'noted'},
      ]).flat();
      const {short,tree}=await openShort(st,8192,structuredClone(initial),false,true);
      short.core.handlers.advise('agent:get-models',next=>next().map(m=>m.provider==='fixture' ? {...m,modalities:['text','image']} : m));
      short.core.handlers.call('config:settings').setSessionOverlay({autoCompact:true});
      const estimates=[];
      short.core.handlers.advise('conversation:request-budget',(next,input)=>{
        const result=next(input);estimates.push(result.estimate);return result;
      });
      handle=(data,res)=>data.tools?respond(res,'Reply kept'):summarize(data,res);
      const at=requests.length;await short.submit('New turn');
      assert.equal(requests.length-at,1,'archived images must not trigger unnecessary compaction');
      const wire=requests[at], {requestBudget}=await import('../dist/history/compaction-strategy.js');
      assert.equal(wire.messages.filter(m=>m.content?.[0]?.text?.includes('Historical image preserved')).length,5);
      assert.equal(estimates.at(-1),requestBudget({messages:wire.messages,tools:wire.tools,contextWindow:8192,maxTokens:wire.max_tokens}).estimate);
      assert.deepEqual(tree.getHistoryEntries().slice(0,10).map(e=>e.message),initial);
    });
    await t.test('stable, recallable tool previews reduce wire input only when the native reader is visible',async st=>{
      const log='START '+('old fixture output 🧪\n'.repeat(1666))+'TAIL';
      const call={id:'log',type:'function',function:{name:'read_file',arguments:'{}'}};
      const source=[{role:'user',content:'Read a synthetic file'}, {role:'assistant',content:null,tool_calls:[call]},
        {role:'tool',tool_call_id:call.id,content:log}];
      const {short,tree,file}=await openShort(st,8192,source,false,true), at=requests.length;
      withoutShells(short);
      const settings=short.core.handlers.call('config:settings');settings.setSessionOverlay({autoCompact:true,autoCompactThreshold:0.85});
      const read=createHistoryReader(()=>tree);
      const get=(data)=>data.messages.find(m=>m.tool_call_id===call.id).content;
      handle=(data,res)=>data.tools?respond(res,'Reply kept'):summarize(data,res);
      await short.submit('Read only the necessary evidence');
      await short.submit('Follow up');
      assert.equal(requests.length-at,2,'large log does not cross the window by itself');
      const preview=get(requests[at]);
      assert(preview.length<6200 && preview.includes('START') && preview.includes('TAIL'));
      assert.match(preview,/\[alpha: output preview/);
      assert.equal(get(requests[at+1]),preview,'preview stays byte-stable across requests');
      const ref=/"toolResult":"([a-f0-9]{64})"/.exec(preview)?.[1];assert(ref);
      const p=await short.core.handlers.call('tool:conversation_history',{toolResult:ref,limit:5000});
      assert.equal(JSON.parse(p.content).text,log.slice(0,5000));
      await short.compact({kind:'two-tier-pin',target:500});
      assert.equal(read({toolResult:ref,offset:log.length-4}).text,'TAIL');
      const reopened=new SessionStore(file);
      assert.equal(createHistoryReader(()=>reopened)({toolResult:ref,offset:log.length-4}).text,'TAIL');
      assert.equal(tree.getHistoryEntries().find(e=>e.message.role==='tool').message.content,log);
      assert.doesNotMatch(JSON.stringify(tree.getHistoryEntries()),/\[(?:alpha|asHub): output preview/);
      const {short:hidden}=await openShort(st,32768,source,false,true);
      hidden.core.bus.onPipe('agent:tools:visible',p=>({...p,tools:p.tools.filter(t=>t.name!=='conversation_history')}));
      await hidden.submit('No recall available');
      assert.equal(get(requests.at(-1)),log,'cannot advertise an unavailable recall tool');
    });
    await t.test('long user material is excerpted on the wire only with branch history available',async st=>{
      const paste='Start: '+ 'a'.repeat(5000)+'internal-marker'+'b'.repeat(5000)+' end.';
      const original=Array.from({length:10},(_,i)=>[{role:'user',content:paste+i},{role:'assistant',content:'ok'}]).flat();
      const {short,tree,file}=await openShort(st,32768,original,false,true);
      short.core.handlers.call('config:settings').setSessionOverlay({autoCompact:true});
      handle=(data,res)=>data.tools?respond(res,'Done'):summarize(data,res);
      await short.submit('Correction: no deployment.');
      const first=tree.getHistoryEntries()[0].id;
      const wire=JSON.stringify(requests.at(-1).messages);
      assert.match(wire,/older records may be excerpts/);assert(wire.includes(first));assert.match(wire,/Correction: no deployment/);
      const read=await short.core.handlers.call('tool:conversation_history',{id:first,offset:5007,limit:15});
      assert.equal(JSON.parse(read.content).text,'internal-marker');
      assert.equal(new SessionStore(file).getEntry(first).message.content,paste+'0');
      const hidden=await openShort(st,32768,original,false,true);
      hidden.short.core.bus.onPipe('agent:tools:visible',p=>({...p,tools:p.tools.filter(t=>t.name!=='conversation_history')}));
      await hidden.short.compact({kind:'two-tier-pin',target:10000});
      assert.equal(hidden.tree.getBranch().filter(e=>e.type==='compaction').length,0);
    });
    for(const codex of [true,false]) await t.test(`dataset advice is wire-only and scoped to the active query (Codex: ${codex})`,async st=>{
      const {short}=await openShort(st,32768,[],false,true);
      if(codex) st.mock.getter(short.codexHost,'lastRegisteredProviderId',()=> 'fixture');
      // No synthetic budget filler: exercise the actual dataset envelope in isolation.
      short.core.handlers.advise('dynamic-context:build',()=>'');
      for(const file of ['left.csv','right.csv']) await fs.writeFile(path.join(short.opts.cwd,file),'id,value\n1,2');
      const at=requests.length;
      handle=(_data,res)=>{
        if(requests.length===at+1)return callTool(res,'listing','glob',{pattern:'*.csv',path:short.opts.cwd});
        if(requests.length===at+2)return callTool(res,'sample','read_file',{path:'left.csv',limit:2});
        return respond(res,'Done');
      };
      await short.submit('Check the local data format');
      assert.equal(requests.length-at,3);
      const listing=body=>body.messages.find(m=>m.tool_call_id==='listing').content;
      const first=listing(requests[at+1]);
      assert.match(first,/limit=2.*全量.*独立.*证据/);
      assert.match(first,/left\.csv/);
      if(codex){
        assert.equal(listing(requests[at+2]),first);
        assert.equal(JSON.stringify(requests[at+2].messages).split('可直接解析').length,2);
      }else assert.doesNotMatch(listing(requests[at+2]),/可直接解析/);
      const saved=listing(await short.snapshot({skipTokens:true}));
      assert.doesNotMatch(saved,/可直接解析/);
      await short.submit('New question');
      assert.equal(listing(requests.at(-1)),saved);
    });
    await t.test('a model can recall a large tool result before turn-end capture',async st=>{
      const {short,tree}=await openShort(st,32768,[],false,true);
      const fixture='fixture line with unique evidence\n'.repeat(800);
      await fs.writeFile(path.join(short.opts.cwd,'fixture.txt'),fixture);
      const at=requests.length;
      let observed, capturedBeforeRecall;
      handle=(data,res)=>{
        if(requests.length===at+1)return callTool(res,'file-call','read_file',{path:'fixture.txt'});
        if(requests.length===at+2){
          const preview=data.messages.find(m=>m.tool_call_id==='file-call')?.content;
          const ref=/"toolResult":"([a-f0-9]{64})"/.exec(preview ?? '')?.[1];
          capturedBeforeRecall=tree.getHistoryEntries().some(e=>e.message.role==='tool');
          return callTool(res,'page-call','conversation_history',{toolResult:ref,offset:8000,limit:200});
        }
        const output=data.messages.find(m=>m.tool_call_id==='page-call')?.content ?? '';
        const prefix='\n</dynamic_context>\n\n';
        observed=output.startsWith('<dynamic_context>\n') && output.includes(prefix) ? output.slice(output.indexOf(prefix)+prefix.length) : output;
        respond(res,'Evidence recovered');
      };
      await short.submit('Recover a synthetic file line');
      assert.equal(capturedBeforeRecall,false);
      assert.equal(requests.length-at,3);
      assert.match(observed,/^\{"text":/);
      const text=JSON.parse(observed).text;
      assert.match(text,/fixture line with unique evidence/);
      const raw=(await short.snapshot({skipTokens:true})).messages.find(m=>m.tool_call_id==='file-call').content;
      assert.equal(text,raw.slice(8000,8200));
      assert.doesNotMatch(raw,/\[(?:alpha|asHub): output preview/);
    });
    await t.test('a successful independent group wakes the model once, after the last delivery',async st=>{
      const {CollaborationTasks}=await import('../dist/collaboration.js');
      const tasks=new CollaborationTasks(path.join(dir,'group-tasks'));
      const watched=Array.from({length:3},(_,i)=>{
        const task=tasks.create('coordinator','member-'+i,'Synthetic group '+i,'fixture');tasks.start(task.id);return task;
      });
      const admitted=deferred();let observed;
      const conversationAccess={async waitTasks(targets,ms,signal,input,mode){
        const wait=tasks.waitMany(targets,ms,signal,undefined,undefined,undefined,undefined,input,mode);
        admitted.resolve([ms,mode]);return wait;
      }};
      const {short}=await openShort(st,32768,[],false,false,{conversationAccess});
      const at=requests.length;
      handle=(data,res)=>{
        if(requests.length===at+1)return callTool(res,'group-call','conversation_wait',{targets:watched.map(t=>({id:t.id})),until:'all',waitMs:1200000});
        const output=data.messages.find(m=>m.tool_call_id==='group-call')?.content??'';
        const end='\n</dynamic_context>\n\n';
        observed=output.startsWith('<dynamic_context>\n')&&output.includes(end)?output.slice(output.indexOf(end)+end.length):output;
        respond(res,'Group evidence ready for independent verification');
      };
      const turn=short.submit('Wait for this synthetic group');
      try {
        assert.deepEqual(await Promise.race([admitted.promise,turn.then(()=>null)]),[1200000,'all']);
        for(const [i,t] of watched.entries()) {
          tasks.deliver(t.id,t.recipientId,{summary:'Fixture evidence',artifacts:[],unresolved:[]});tasks.finish(t.id,'completed');
          if(i<2) {await new Promise(r=>setTimeout(r,35));assert.equal(requests.length-at,1);}
        }
        assert.equal((await turn).stopReason,'end_turn');
        assert.equal(requests.length-at,2);
        const result=JSON.parse(observed ?? '{}');
        assert.equal(result.reason,'changed');
        assert.deepEqual(result.results.map(r=>r.id),watched.map(t=>t.id));
      } finally {short.cancel();await turn.catch(()=>{});}
    });
    await t.test('new steering releases the long model wait without ending the member task',async st=>{
      const {CollaborationTasks}=await import('../dist/collaboration.js');
      const tasks=new CollaborationTasks(path.join(dir,'steering-tasks'));
      const watched=tasks.create('coordinator','member','Watch this synthetic task','fixture');
      tasks.start(watched.id);
      const waiting=deferred();
      let result;
      const conversationAccess={async waitTasks(targets,ms,signal,input,mode){
        const p=tasks.waitMany(targets,ms,signal,undefined,undefined,undefined,undefined,input,mode);
        waiting.resolve(ms);
        return p;
      }};
      const {short}=await openShort(st,32768,[],false,true,{conversationAccess});
      const recall=async args=>short.core.handlers.call('tool:conversation_history',args);
      const at=requests.length;
      let original;
      handle=async(data,res)=>{
        if(requests.length===at+1)return callTool(res,'wait-call','conversation_wait',{targets:[{id:watched.id}],until:'all'});
        const output=data.messages.find(m=>m.tool_call_id==='wait-call')?.content;
        if (requests.length===at+2) return callTool(res,'read-current','conversation_history',{id:'current'});
        // Check the stale ID while the new input is still live, before end_turn clears both.
        result={wait:JSON.parse(output ?? '{}'),messages:data.messages,stale:await recall({id:original.id})};
        respond(res,'New direction received');
      };
      const turn=short.submit('Wait for a synthetic member');
      try {
        assert.equal(await Promise.race([waiting.promise,turn.then(()=>null)]),600000);
        assert.equal(requests.length-at,1);
        original=JSON.parse((await recall({id:'current',limit:4})).content);
        assert.equal(original.text,'Wait');
        assert.equal(JSON.parse((await recall({})).content).currentInput.id,original.id);
        assert.equal(JSON.parse((await recall({id:original.id,offset:original.nextOffset})).content).text,' for a synthetic member');
        assert.equal(short.steer('New direction from the user', 'steering-fixture'),true);
        await until(()=>result);
        assert.equal((await turn).stopReason,'end_turn');
        const raw=result.messages.find(m=>m.tool_call_id==='read-current').content;
        const {stripContextWrappers}=await import('agent-sh/session-store');
        assert.equal(JSON.parse(stripContextWrappers(raw)).text,'New direction from the user');
        assert.equal(result.stale.isError,true);
        assert.match(result.stale.content,/Current input no longer available/);
        assert.equal((await recall({id:original.id})).isError,true);
        assert.equal((await recall({id:'current'})).isError,true);
        assert.equal(result.wait.reason,'input');
        assert.deepEqual(result.wait.results,[]);
        assert(result.messages.some(m=>m.role==='user' && m.content.includes('New direction from the user')));
        assert.equal(tasks.get(watched.id).state,'running');
      } finally { short.cancel(); await turn.catch(()=>{}); }
    });
    await t.test('manual default reuses the short budget and keeps parallel tools and durable original text',async st=>{
      const source=shortHistory(8192,5),batch=[
        {role:'user',content:'Fixture newest full constraint.'},
        {role:'assistant',content:null,tool_calls:['a','b'].map(id=>({id,type:'function',function:{name:'fixture',arguments:'{}'}}))},
        {role:'tool',tool_call_id:'b',content:'fixture B'},{role:'tool',tool_call_id:'a',content:'fixture A'},
        {role:'assistant',content:'fixture settled'},
      ];
      const {short,tree}=await openShort(st,8192,source.concat(batch),false);
      handle=summarize;
      const before=requests.length,result=await short.compact({kind:'two-tier-pin',target:0});
      assert(result&&result.before>result.after);
      assert.equal(requests.length-before,1);
      assert.equal(requests[before].max_tokens,2048);
      const live=(await short.snapshot()).messages;
      const calls=live.find(m=>m.tool_calls?.some(call=>call.id==='a'));
      assert.deepEqual(calls.tool_calls.map(call=>call.id),['a','b']);
      assert.deepEqual(live.filter(m=>m.role==='tool').map(m=>m.tool_call_id).sort(),['a','b']);
      assert.deepEqual(tree.getHistoryEntries().map(e=>e.message),source.concat(batch));
      assert(live[0].content.includes(source[0].content));
      assert(live.some(m=>m.content===batch[0].content));
    });
    await t.test('overflow retries at most once with an actual reduction; protected input does not buy a retry',async st=>{
      getSettings().autoCompact=false;
      const refuse=res=>{res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:{code:'context_length_exceeded',message:'maximum context length exceeded',type:'invalid_request_error'}}));};
      for(const mode of ['recover','refuse-twice','retry-transient','protected']){
        let main=0;
        handle=(data,res)=>{
          if(!data.tools)return summarize(data,res);
          main++;
          if(mode==='recover'&&main===2)return respond(res,'Recovered reply');
          if(mode==='retry-transient'&&main===2){res.writeHead(500);return res.end('synthetic transient failure');}
          refuse(res);
        };
        const original=mode==='protected'?Array.from({length:5},(_,i)=>[
          {role:'user',content:repeatTokens(`Protected ${i}`,600)},{role:'assistant',content:'ok'},
        ]).flat():shortHistory(8192,5);
        const run=await openShort(st,8192,original,false), at=requests.length;
        if(mode==='recover')assert.equal((await run.short.submit('Overflow fixture')).stopReason,'end_turn');
        else await assert.rejects(run.short.submit('Overflow fixture'),mode==='retry-transient'?/500|synthetic transient failure/:/maximum context length exceeded/);
        const sent=requests.slice(at);
        assert.equal(main,mode==='protected'?1:2);
        assert.equal(sent.filter(r=>!r.tools).length,mode==='protected'?0:1);
        if(mode!=='protected')assert(JSON.stringify(sent[2].messages).length<JSON.stringify(sent[0].messages).length*0.95);
        assert.deepEqual(run.tree.getHistoryEntries().slice(0,original.length).map(e=>e.message),original);
      }
    });
  }finally{
    bridge?.close();globalThis.fetch=originalFetch;server.closeAllConnections();await new Promise(resolve=>server.close(resolve));await fs.rm(dir,{recursive:true,force:true});
  }
});
