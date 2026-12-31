const test=require('node:test'),assert=require('node:assert/strict');
const {ui}=require('./ui-harness.cjs');
const {env}=require('./harness.cjs');
const tick=()=>new Promise(setImmediate);
function imageFixture(){
 const u=ui(), A=u.active.peek(), B={id:'bbbbbb',state:{isSubmitting:false},agentInfo:{modalities:['image']}};
 u.modules['./session-manager.js'].sessions=new Map([[A.id,A],[B.id,B]]);
 const jobs=[];Object.assign(u.e.context,{
  Image:class{constructor(){jobs.push(this);this.width=this.height=1;}},
  URL:class extends URL{static createObjectURL(){return 'blob:fixture';}static revokeObjectURL(){}},
  FileReader:class{readAsDataURL(){this.result='data:image/png;base64,fixture';this.onload();}},
 });
 const make=u.doc.createElement;u.doc.createElement=tag=>{
  const el=make(tag);if(tag==='canvas')el.getContext=()=>null;return el;
 };
 u.composer();
 const input=u.doc.getElementById('query'),button=u.doc.getElementById('send-btn'),form=u.doc.getElementById('form');
 const doc=u.doc;doc.activeElement=input;
 const status=u.doc.getElementById('composer-help').children.find(el=>el.id==='composer-image-status');
 const write=value=>{input.value=value;input.dispatchEvent({type:'input'});};
 const enter=()=>input.dispatchEvent({type:'keydown',key:'Enter',preventDefault(){}});
 const submit=()=>form.dispatchEvent({type:'submit',preventDefault(){}});
 const enqueue=()=>{doc.dispatchEvent({type:'paste',target:input,clipboardData:{items:[{type:'image/png',getAsFile:()=>({type:'image/png'})}]},preventDefault(){}});return jobs.at(-1);};
 const sent=()=>u.calls.filter(r=>r.url.endsWith('/submit')).map(r=>[r.url,JSON.parse(r.opts.body)]);
 return {...u,A,B,button,input,status,write,enter,submit,enqueue,sent};
}

test('preparing paste never sends a partial draft through Enter or form submit',async()=>{
 const u=imageFixture();u.write('keep draft');const first=u.enqueue(),second=u.enqueue();
 assert(first&&second&&first!==second,'two production paste jobs');
 u.enter();u.submit();await tick();assert.equal(u.sent().length,0,'no early /submit');assert.equal(u.input.value,'keep draft');
 assert.equal(u.button.disabled,true);assert.equal(u.button.title,'image.preparing');assert.equal(u.boxes.length,0);
 first.onload();await tick();u.enter();await tick();assert.equal(u.sent().length,0,'no half-ready image batch');
 second.onload();await tick();assert.equal(u.sent().length,0,'completion never sends');assert.equal(u.button.disabled,false);
 u.enter();await tick();assert.deepEqual(u.sent(),[['/aaaaaa/submit',{query:'keep draft',images:[{id:'image-id',mimeType:'image/png'},{id:'image-id',mimeType:'image/png'}]}]]);
});

test('image callback failure settles without losing the ready picture or text',async()=>{
 const u=imageFixture();u.write('keep after failure');const ready=u.enqueue(),bad=u.enqueue();
 ready.onload();await tick();bad.width=2048;bad.onload();await tick();
 assert.equal(u.sent().length,0);assert.equal(u.input.value,'keep after failure');assert.equal(u.button.disabled,false);
 assert.equal(u.status.hidden,false);assert.equal(u.status.textContent,'image.prepareFailed');u.submit();await tick();
 assert.deepEqual(u.sent(),[['/aaaaaa/submit',{query:'keep after failure',images:[{id:'image-id',mimeType:'image/png'}]}]]);
});

test('an image failing after a tab switch is reported only on its original draft',async()=>{
 const u=imageFixture();u.write('A only');const a=u.enqueue();
 u.active.value=u.B;u.write('B only');u.enter();await tick();assert.deepEqual(u.sent(),[['/bbbbbb/submit',{query:'B only'}]]);
 a.onerror();await tick();assert.equal(u.toasts.length,0,'background failure is not announced in B');
 assert.equal(u.status.hidden,true);assert.equal(u.input.value,'');
 u.active.value=u.A;assert.equal(u.input.value,'A only');assert.equal(u.button.disabled,false);
 assert.equal(u.status.hidden,false,'returning to the original draft shows the error');
 assert.equal(u.status.textContent,'image.prepareFailed');assert.equal(u.sent().length,1);
 u.active.value=u.B;assert.equal(u.status.hidden,true);
});

test('a busy text draft disables Send during preparation instead of turning it into Stop',async()=>{
 const u=imageFixture();const click=()=>u.button.dispatchEvent({type:'click',preventDefault(){}});
 u.A.state.isProcessing=true;u.write('busy follow-up');const image=u.enqueue();
 click();u.enter();u.submit();await tick();
 assert.equal(u.calls.length,0,'the same button position must not cancel the running turn');
 assert.equal(u.button.classList.contains('busy'),false);assert.equal(u.button.disabled,true);
 assert.equal(u.input.value,'busy follow-up');
 u.write('');image.onload();await tick();assert.equal(u.sent().length,0);
 u.A.state.isProcessing=false;u.enter();await tick();
 assert.deepEqual(u.sent()[0],['/aaaaaa/submit',{query:'',images:[{id:'image-id',mimeType:'image/png'}]}]);
 u.A.state.isProcessing=true;u.write('');assert.equal(u.button.classList.contains('busy'),true);assert.equal(u.button.disabled,false);
 click();await tick();assert.equal(u.calls.filter(r=>r.url==='/aaaaaa/cancel').length,1,'the empty, non-preparing composer keeps Stop');
});

test('busy desktop sends steer by default, permits queue selection and keeps stop when empty',async()=>{
 const u=ui(),composer=u.composer(),input=u.doc.getElementById('query'),button=u.doc.getElementById('send-btn'),mode=u.doc.getElementById('delivery-mode');
 u.active.value.state.isProcessing=true;input.value='Follow up';input.dispatchEvent({type:'input'});
 assert.equal(button.classList.contains('busy'),false);assert.equal(mode.hidden,false);assert.equal(mode.textContent,'delivery.steer');
 const stop=u.doc.getElementById('composer-stop-btn');
 assert.equal(stop.hidden,false);assert.equal(button.disabled,false);
 stop.dispatchEvent({type:'click'});assert.equal(input.value,'Follow up');
 assert.equal(u.calls.filter(c=>c.url==='/aaaaaa/cancel').length,1);
 input.value='';input.dispatchEvent({type:'input'});assert.equal(stop.hidden,true);
 input.value='Follow up';input.dispatchEvent({type:'input'});
 await composer.doSubmit('Follow up');let sent=u.calls.filter(c=>c.url==='/aaaaaa/submit');assert.equal(JSON.parse(sent.at(-1).opts.body).delivery,'steer');
 mode.dispatchEvent({type:'click'});await composer.doSubmit('Later');sent=u.calls.filter(c=>c.url==='/aaaaaa/submit');assert.equal(JSON.parse(sent.at(-1).opts.body).delivery,'queue');
 input.value='';input.dispatchEvent({type:'input'});assert.equal(button.classList.contains('busy'),true);
 u.active.value.state.isProcessing=false;await composer.doSubmit('Idle');sent=u.calls.filter(c=>c.url==='/aaaaaa/submit');assert.equal(JSON.parse(sent.at(-1).opts.body).delivery,undefined);
});
test('steer falls back to queued input during model preparation without cancelling the reserved turn',async()=>{
 const e=env(),Ash=e.load('src/bridges/ash.ts').AshBridge;const turn={};const b={pendingTurn:turn,preparingTurn:turn,queryQueue:[],queuedIds:[],assertOpen(){},assertCanSubmit:Ash.prototype.assertCanSubmit};
 const result=await Ash.prototype.submit.call(b,'follow-up','id','steer');assert.equal(result.stopReason,'queued');assert.equal(b.pendingTurn,turn);assert.equal(b.queryQueue[0],'follow-up');
});

test('waiting indicators and continued replies stay before queued input in live and replay streams',()=>{
 const {Node}=require('./stream-dom.cjs');
 const document=new Node();document.createElement=tag=>new Node(tag);
 const e=env({globals:{document},modules:{'../i18n.js':{t:k=>k},'../utils.js':{escape:s=>String(s)}}});
 const {append,appendAfterPending,insertStreamNode}=e.load('web/js/stream/tool-group.js');
 for(const replaying of [false,true]){
  const stream=new Node(),fragment=new Node();
  const session={state:{replaying},streamEl:stream,_replayFrag:fragment,toolGroup:{},scroll:{stickToBottom:false}};
  const target=replaying?fragment:stream;
  const node=(cls,text)=>{const n=new Node();n.className=cls;n.textContent=text;return n;};
  const sep=node('turn-sep','timestamp'),pending=node('agent-box pending','later');
  appendAfterPending(session,sep);appendAfterPending(session,pending);
  insertStreamNode(session,node('thinking','waiting'));
  append(session,node('agent-reply','continued'));
  assert.deepEqual(target.children.map(n=>n.textContent),['continued','waiting','timestamp','later']);
  assert.equal(pending.previousElementSibling,sep,'pending timestamp stays paired');
  assert.equal((replaying?stream:fragment).children.length,0,'replay must remain batched');
 }
});

test('strict task steering refuses preparation, cancellation and closed bridges without queue fallback',()=>{
 const e=env(),Ash=e.load('src/bridges/ash.ts').AshBridge,events=[];
 const b={closed:false,steeringOpen:true,pendingTurn:{},preparingTurn:null,steering:new Map(),parseSubmission:text=>({query:text}),core:{bus:{emit:(...args)=>events.push(args)}}};
 for(const change of [{preparingTurn:{}},{steeringOpen:false},{pendingTurn:null},{closed:true}]){
  assert.equal(Ash.prototype.steer.call({...b,...change},'no','id'),false);
 }
 assert.equal(events.length,0);assert.equal(b.steering.size,0);
 assert.equal(Ash.prototype.steer.call(b,'yes','id'),true);assert.equal(events[0][0],'agent:steer');assert.equal(b.steering.get('id'),'yes');
});
