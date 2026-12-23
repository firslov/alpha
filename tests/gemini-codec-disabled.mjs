import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const baseURL = 'https://generativelanguage.googleapis.com/v1beta/openai/';
test('legacy disable settings do not affect Gemini; aliases and omitted builds isolate tool metadata', async t => {
  const profile = await fs.mkdtemp(path.join(os.tmpdir(), 'ashub-gemini-disabled-'));
  process.env.AGENT_SH_HOME = profile;
  t.after(() => fs.rm(profile, { recursive:true, force:true }));
  const omitted = process.env.ASHUB_TEST_EXCLUDED === '1';
  const settings = { disabledBuiltins:['rolling-history','codex-provider'], autoCompact:false,
    defaultProvider:'alias', providers:{alias:{baseURL,apiKey:'offline-fixture',models:['fixture-model']},gemini:{apiKey:'fixture-gemini'}},
    'ashub.integrations.disabled':['google-gemini'],
  };
  const file = path.join(profile,'settings.json');
  await fs.writeFile(file,JSON.stringify(settings));
  const { AshBridge } = await import('../dist/bridges/ash.js');
  if(omitted) {
    await assert.rejects(fs.stat(new URL('../dist/builtin-plugins/google-gemini/',import.meta.url)),{code:'ENOENT'});
  }
  const initialMessages = [
    {role:'user',content:'Previous review'},
    {role:'assistant',content:null,tool_calls:[
      {id:'old',type:'function',function:{name:'example',arguments:'{}'},googleThoughtSignature:'fixture-legacy'},
      {id:'new',type:'function',function:{name:'example',arguments:'{}'},providerMetadata:{source:baseURL,signature:'fixture-new'}},
    ]},
    {role:'tool',tool_call_id:'old',content:'old evidence'},
    {role:'tool',tool_call_id:'new',content:'new evidence'},
  ];
  const requests=[];
  t.mock.method(globalThis,'fetch',async (input, init) => {
    const request=new Request(input,init);
    assert.equal(request.url,baseURL+'chat/completions');
    const body=await request.json();requests.push(body);
    const choice={index:0,finish_reason:'stop'};
    return body.stream ? new Response(`data: ${JSON.stringify({choices:[{...choice,delta:{content:'Fixture'}}]})}\n\ndata: [DONE]\n\n`,{headers:{'Content-Type':'text/event-stream'}})
      : Response.json({choices:[{...choice,message:{role:'assistant',content:'Fixture'}}]});
  });
  const bridge = new AshBridge({ cwd:profile, provider:'alias', model:'fixture-model', initialMessages, isRestored:true });
  try {
    await bridge.ready();
    assert.equal((await bridge.getModels({cachedLocal:true})).models.some(m=>m.provider==='gemini'),!omitted);
    await bridge.submit('Continue using another provider at the same address');
    const client=bridge.core.handlers.call('llm:get-client');
    await client.fork({model:'fixture-model'}).complete({messages:initialMessages});
    assert.equal(requests.length,2);
    for(const request of requests) {
      assert.deepEqual(request.messages.find(m=>m.role==='assistant').tool_calls.map(call=>Object.keys(call).sort()),
        [['function','id','type'],['function','id','type']]);
      assert(request.messages.some(m=>m.role==='tool'&&m.content==='old evidence'));
    }
  } finally { bridge.close(); }

  const gemini = new AshBridge({ cwd:profile, provider:'gemini', model:'gemini-4-hydrogen', initialMessages, isRestored:true });
  try {
    if (omitted) {
      await assert.rejects(gemini.ready(), /gemini.*unavailable/i);
      assert.equal(requests.length,2);
      return;
    }
    await gemini.ready();
    await gemini.submit('Continue with Gemini');
    assert.equal(requests.length,3);
    const calls=requests.at(-1).messages.find(m=>m.role==='assistant').tool_calls;
    assert.deepEqual(calls.map(call=>call.extra_content?.google?.thought_signature),['fixture-legacy','fixture-new']);
  } finally { gemini.close(); }
});
