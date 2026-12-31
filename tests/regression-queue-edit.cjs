const test=require('node:test'),assert=require('node:assert/strict');
const {ui,El}=require('./ui-harness.cjs');
const {env}=require('./harness.cjs');
const crypto=require('node:crypto');
test('queued rendering distinguishes identical messages and only matches unacknowledged optimistic boxes',()=>{
 const e=env({modules:{'./i18n.js':{t:x=>x}}}),{findQueued}=e.load('web/js/queued-messages.js');
 const first={dataset:{queueId:'one',queued:'same'}},second={dataset:{queueId:'two',queued:'same'}},optimistic={dataset:{queued:'same'}};
 const root={querySelectorAll:()=>[first,second,optimistic]};
 assert.equal(findQueued(root,{queueId:'two',query:'same'}),second);
 assert.equal(findQueued(root,{queueId:'three',query:'same'}),optimistic);
 assert.equal(findQueued(root,{queueId:'unknown',query:'same'},false),undefined);
 optimistic.dataset.submissionId='mine';
 assert.equal(findQueued(root,{queueId:'other',query:'same',submissionId:'theirs'}),undefined);
 assert.equal(findQueued(root,{queueId:'other',query:'same'}),undefined);
 assert.equal(findQueued(root,{query:'same',submissionId:'mine'}),optimistic);
 assert.equal(findQueued(root,{query:'same',command:true}),undefined);
 assert.equal(findQueued(root,{query:'same'}),undefined);
 // A second admission may reuse the correlation header, not the hub queue ID.
 const reused={query:'same',submissionId:'submit-1'};
 first.dataset.submissionId=reused.submissionId;
 assert.equal(findQueued(root,{...reused,queueId:'three'}),undefined);
 assert.equal(findQueued(root,reused),first);
 optimistic.dataset.submissionId=reused.submissionId;
 assert.equal(findQueued(root,{...reused,queueId:'three'}),optimistic);
 assert.equal(findQueued(root,{...reused,queueId:'two'}),second);
});
function setup(){const u=ui();u.e.context.crypto=crypto;const composer=u.composer();const input=u.doc.getElementById('query');
 const box=new El();box.classList.add('pending');box._queryText='original queued message';
 const actions=()=>box.children.find(n=>n.className==='queue-actions').children;
 const action=name=>actions().find(n=>n.dataset.action===name);
 box.querySelector=sel=>sel.startsWith('[data-action=')?action(sel.split('"')[1]):box.children.find(n=>!n.removed&&n.className===sel.slice(1));
 box.querySelectorAll=sel=>sel==='.queue-action, .queue-editor button'?actions():[];
 u.e.load('web/js/queued-messages.js').attachQueueEdit(box,'aaaaaa','queue-message-id','queue',3);
 const button=action('withdraw');
 const edit=text=>{action('edit').dispatchEvent({type:'click'});box.querySelector('.queue-editor').children[0].value=text;};
 const withdraw=async()=>{button.dispatchEvent({type:'click'});await new Promise(resolve=>setImmediate(resolve));assert(!box._queueBusy);};
 const recover=()=>{assert(!composer.recoverEdit.hidden);composer.recoverEdit.onclick();assert(composer.recoverEdit.hidden);};
 return {...u,composer,input,box,button,edit,withdraw,recover};}
test('retry uses only the original text and never takes the live draft or attachments',async()=>{
 const s=setup(),session=s.active.peek(),image={data:'unsent',mimeType:'image/png'};
 const retry=()=>s.doc.events['ash:retry-query'][0]({detail:{session,query:'old'}});
 s.input.value='new';s.composer.setImages([image]);
 const requests=[];s.e.context.fetch=async(url,opts)=>{requests.push([url,JSON.parse(opts.body)]);return {ok:requests.length===1,status:409,text:async()=>''};};
 for(const key of ['_thinkingPending','_modelSelectionPending','_thinkingCycleLoading']) {
   session[key]=true;await retry();await s.composer.doSubmit('new');session[key]=false;
 }
 assert.equal(requests.length,0);
 for(let i=0;i<2;i++){
   await retry();assert.equal(s.input.value,'new');assert.deepEqual([...s.composer.getImages()],[image]);
   assert.deepEqual(requests[i],['/aaaaaa/submit',{query:'old'}]);
 }
 const images=[{id:'aaaaaa_img_a_b',mimeType:'image/png'}];
 for (const query of ['describe','']) {
   await s.doc.events['ash:retry-query'][0]({detail:{session,query,images}});
   assert.deepEqual(requests.at(-1),['/aaaaaa/submit',{query,images}]);
   assert.equal(images.length,1);assert.deepEqual([...s.composer.getImages()],[image]);
 }
 s.active.value={id:'bbbbbb',agentInfo:{},state:{}};await retry();assert.equal(requests.length,4);
});
test('rejected Enter and button submissions restore the exact draft including indentation and final newline',async()=>{
 for(const enter of [false,true]){
  const s=setup(), original='  indented\nline 2\n';
  let sent;
  s.input.value=original;s.e.context.fetch=async(url,opts)=>{sent=JSON.parse(opts.body).query;return {ok:false,status:500,text:async()=>''};};
  if(enter)s.input.dispatchEvent({type:'keydown',key:'Enter',preventDefault(){}});
  else s.doc.getElementById('form').dispatchEvent({type:'submit',preventDefault(){}});
  assert.equal(s.input.value,'');
  if(enter)s.input.value='next';
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(sent,original.trim());assert.equal(s.input.value,enter?original+'\nnext':original);
 }
});
test('lost submit response after SSE acknowledgement keeps the message and never restores a duplicate draft',async()=>{
 for(const state of ['queued','consumed']){
  const s=setup();s.active.peek().state.isProcessing=true;s.input.value='already accepted';
  s.e.context.fetch=async(_url,opts)=>{const {box}=s.boxes.at(-1);if(opts.headers['X-Alpha-Submission']===box.dataset.submissionId && box.dataset.submissionId){if(state==='queued')box.dataset.queueId='accepted';else box.dataset.turn='1'}throw Error('lost response')};
  await s.composer.doSubmit(s.input.value);assert(!s.boxes.at(-1).box.removed);assert.equal(s.input.value,'');
 }
});
test('unsaved queue edits never silently join an outgoing message',()=>{
 const s=setup();s.input.value='ready to send';
 s.doc.events['ash:queue-draft'][0]({detail:{sessionId:'aaaaaa',text:'unfinished'}});
 assert.equal(s.input.value,'ready to send');assert(!s.composer.recoverEdit.hidden);
 s.composer.recoverEdit.onclick();assert.equal(s.input.value,'unfinished\nready to send');assert(s.composer.recoverEdit.hidden);
});
test('desktop withdrawal preserves uploaded image references; only explicit recovery merges unsaved edits',async()=>{
 const s=setup();s.input.value='new draft';s.edit('queued');
 s.composer.setImages([{id:'aaaaaa_img_a_b',mimeType:'image/png'}]);
 s.e.context.fetch=async()=>({ok:true,json:async()=>({query:'server copy',images:[{id:'aaaaaa_img_other',mimeType:'image/png'}]})});
 await s.withdraw();assert.equal(s.input.value,'new draft');assert(s.box.removed);
 s.recover();assert.equal(s.input.value,'queued\nnew draft');assert.equal(s.composer.getImages().length,1);assert.equal(s.composer.getImages()[0].id,'aaaaaa_img_a_b');
});
test('desktop queue withdrawal retry reuses receipt identity',async()=>{
 const s=setup(),requests=[];s.edit('recovered');s.e.context.fetch=async(url,opts)=>{requests.push([url,JSON.parse(opts.body)]);throw Error('offline');};
 await s.withdraw();assert(!s.box.removed);assert.equal(s.button.disabled,false);assert(s.composer.recoverEdit.hidden);
 s.e.context.fetch=async(url,opts)=>{requests.push([url,JSON.parse(opts.body)]);return{ok:true,json:async()=>({query:'server copy'})};};
 await s.withdraw();assert.deepEqual(requests[0],requests[1]);const [url,body]=requests[0];
 assert.equal(url,'/aaaaaa/queue/withdraw');assert(body.requestId);assert.equal(body.revision,3);assert.equal(body.id,'queue-message-id');
 assert.equal(s.input.value,'');s.recover();assert.equal(s.input.value,'recovered');
});
test('a withdrawal conflict must not remove a message that has already started',async()=>{
 const s=setup();s.e.context.fetch=async()=>({ok:false,status:409});
 await s.withdraw();assert(!s.box.removed);assert.equal(s.box.querySelector('.queue-error').textContent,'queue.changed');
 assert.equal(s.box.children.filter(n=>n.role==='status'&&!n.removed).length,1);
 let finish;s.e.context.fetch=()=>new Promise(r=>finish=r);const done=s.withdraw();s.box.classList.remove('pending');
 finish({ok:false,status:409});await done;assert(!s.box.removed);assert.equal(s.input.value,'');assert(!s.box.querySelector('.queue-error'));
});
test('switching conversations during withdrawal preserves draft ownership',async()=>{
 const s=setup();let finish;s.input.value='original draft';s.edit('queued');s.composer.setImages([{id:'aaaaaa_img_a_b',mimeType:'image/png'}]);
 s.e.context.fetch=()=>new Promise(r=>finish=r);
 const done=s.withdraw();s.active.value={id:'bbbbbb',state:{},agentInfo:{}};s.input.value='other draft';
 finish({ok:true,json:async()=>({query:'server copy',images:[{id:'aaaaaa_img_other',mimeType:'image/png'}]})});await done;
 assert.equal(s.input.value,'other draft');assert.equal(s.composer.getImages().length,0);assert(s.composer.recoverEdit.hidden);
 s.active.value={id:'aaaaaa',state:{},agentInfo:{}};
 assert.equal(s.input.value,'original draft');s.recover();
 assert.equal(s.input.value,'queued\noriginal draft');assert.equal(s.composer.getImages().length,1);assert.equal(s.composer.getImages()[0].id,'aaaaaa_img_a_b');
});
test('withdrawing a chat message preserves literal leading exclamation marks',async()=>{
 const s=setup();s.input.value='!echo keep-this-draft';s.input.dispatchEvent({type:'input'});
 assert.equal(s.doc.getElementById('form').classList.contains('shell-mode'),false);
 s.edit('Review the files');s.e.context.fetch=async()=>({ok:true,json:async()=>({query:'server copy'})});
 await s.withdraw();assert.equal(s.input.value,'!echo keep-this-draft');s.recover();
 assert.equal(s.input.value,'Review the files\n!echo keep-this-draft');
 assert.equal(s.doc.getElementById('form').classList.contains('shell-mode'),false);
 const calls=[];s.e.context.fetch=async(url)=>{calls.push(url);return {ok:true,json:async()=>({})};};
 await s.composer.doSubmit(s.input.value);
 assert(calls.some(url=>url==='/aaaaaa/submit'));assert(!calls.some(url=>url.endsWith('/pty-input')));
});
test('a delayed queue removal must not delete a newer optimistic message with identical text',()=>{
 const {ts,fs,path,root,vm}=require('./harness.cjs');
 const e=env({modules:{'./i18n.js':{t:x=>x}}});
 e.context.findQueued=e.load('web/js/queued-messages.js').findQueued;
 const file=ts.createSourceFile('sse.js',fs.readFileSync(path.join(root,'web/js/sse.js'),'utf8'),ts.ScriptTarget.Latest,true);
 let handler;const visit=n=>{if(ts.isMethodDeclaration(n)&&n.name?.text==='agent:queued-done')handler=n;ts.forEachChild(n,visit);};visit(file);
 const run=vm.runInContext('({'+handler.getText(file)+'})["agent:queued-done"]',e.context);
 const optimistic=new El();optimistic.dataset.queued='same';optimistic._queryText='same';
 run.call({state:{},streamEl:{querySelectorAll:()=>[optimistic]}},{queueId:'already-withdrawn',query:'same',dropped:true});
 assert(!optimistic.removed);
 const identified=new El();identified.dataset.queueId='current';identified.dataset.queued='same';
 const separator=new El();separator.classList.add('turn-sep');identified.previousElementSibling=separator;
 run.call({state:{},streamEl:{querySelectorAll:()=>[optimistic,identified]}},{queueId:'current',query:'same',dropped:true});
 assert(identified.removed);assert(separator.removed);assert(!optimistic.removed);
 run.call({state:{},streamEl:{querySelectorAll:()=>[optimistic]}},{query:'same',dropped:true});
 assert(optimistic.removed); // Older kernels have no queue IDs.
});

test('a withdrawn chat preserves punctuation in its inactive draft without changing the active one',async()=>{
 const s=setup();s.input.value='!echo original';s.input.dispatchEvent({type:'input'});
 let finish;s.edit('Review the files');s.e.context.fetch=()=>new Promise(resolve=>finish=resolve);
 const done=s.withdraw();s.active.value={id:'bbbbbb',state:{},agentInfo:{}};
 s.input.value='!echo other';s.input.dispatchEvent({type:'input'});
 finish({ok:true,json:async()=>({query:'server copy'})});await done;
 assert.equal(s.input.value,'!echo other');assert(!s.doc.getElementById('form').classList.contains('shell-mode'));assert(s.composer.recoverEdit.hidden);
 s.active.value={id:'aaaaaa',state:{},agentInfo:{}};assert.equal(s.input.value,'!echo original');s.recover();
 assert.equal(s.input.value,'Review the files\n!echo original');
 assert.equal(s.doc.getElementById('form').classList.contains('shell-mode'),false);
});
