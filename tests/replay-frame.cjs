const test=require('node:test'),assert=require('node:assert/strict');
const {interruptedRepliesBefore,replayEventName}=require('../dist/history/replay-frame.js');
test('metadata extraction handles quoted braces, nested metadata and legacy field order',()=>{
 for(const meta of [{name:'agent:query'}, {id:'a"}\\x',source:'}'} ,{name:'agent:tool-completed',nested:[{value:'escaped " brace }'}]}, {name:'x',id:'a'.repeat(5000)}]) {
  const payload={text:'large'.repeat(100000),meta:{name:'forged'}};
  for(const data of [{meta,payload},{payload,meta}]) for(const prefix of ['', 'id: 7\n']) {
   assert.equal(replayEventName(prefix+'data: '+JSON.stringify(data)+'\n\n'),meta.name||'');
  }
 }
});
test('unrelated payload names and malformed frames cannot invent an event name',()=>{
 for(const frame of ['',': connected\n\n','id: 1\ndata: invalid\n\n','data: {"payload":{"name":"agent:error"}}\n\n','data: {"meta":{"name":"agent:query"},"payload":\n\n'])assert.equal(replayEventName(frame),'');
});

test('rewind resolves tag-only owners on the current branch without guessing among identical prompts',()=>{
 const event=(name,payload={})=>'data: '+JSON.stringify({meta:{name},payload})+'\n\n';
 const prompt=queryId=>event('agent:query',{query:'Repeated text',queryId});
 const tag=(queryId,entryId)=>event('agent:query-tagged',{queryId,entryId});
 const text=value=>event('agent:response-segment',{text:value});
 const stop=event('agent:cancelled');
 const error=event('agent:error',{message:'fixture disconnected'});
 const sequence=[prompt('old'),text('wrong branch'),stop,tag('old','earlier-entry'),event('hub:branch-switched'),
   prompt('earlier'),text('first '),text('partial'),error,tag('earlier','earlier-entry'),
   prompt('target'),text('target partial'),stop,tag('target','target-entry')];
 assert.deepEqual([...interruptedRepliesBefore(sequence,'target-entry')],[['earlier-entry',
   {text:'first partial',terminal:'agent:error',message:'fixture disconnected'}]]);
 assert.equal(interruptedRepliesBefore(sequence,'another-entry'),undefined);
 assert.equal(interruptedRepliesBefore([...sequence,tag('target','different-entry')],'target-entry'),undefined);
 assert.equal(interruptedRepliesBefore([...sequence,event('hub:branch-switched')],'target-entry'),undefined);
 const earlierOnlyTaggedAtEnd=[prompt('reused'),text('do not graft'),stop,
   prompt('target'),tag('target','target-entry'),prompt('reused'),tag('reused','later-entry')];
 assert.equal(interruptedRepliesBefore(earlierOnlyTaggedAtEnd,'target-entry'),undefined,'a tag must identify one query, even across the cutoff');
 assert.equal(interruptedRepliesBefore([...sequence,event('agent:query',{entryId:'earlier-entry'})],'target-entry'),undefined,
   'a repeated durable owner on either side of the cutoff is ambiguous');
});
