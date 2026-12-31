// Error recovery and async ownership regressions confirmed in the October review.
const {env,Res,req,check,assert,results,root,ts,vm,fs,path}=require('./harness.cjs');
const {ui,El,signal}=require('./ui-harness.cjs');
const tick=()=>new Promise(setImmediate),response=data=>({ok:true,json:async()=>data});
const catalog={providers:[{name:'preview',models:[]}]};
function variable(file,name,ctx){const sf=ts.createSourceFile(file,fs.readFileSync(path.join(root,file),'utf8'),ts.ScriptTarget.Latest,true);let found;function visit(n){if(ts.isVariableDeclaration(n)&&n.name?.text===name)found=n.initializer;ts.forEachChild(n,visit)}visit(sf);assert(found,name);return vm.runInContext('('+found.getText(sf)+')',ctx)}
function config(){const u=ui();u.e.context.CustomEvent=u.e.context.Event;u.doc.getElementById('config-auto-approve').closest=()=>null;u.modules['./sse.js']={invalidateModelCache(){},getModelCacheGeneration(){},setModelCache(){}};u.e.context.fetch=async url=>response(url==='/api/models'?catalog:{defaultProvider:'preview',providers:{preview:{apiKey:'masked'}},custom:'keep'});const m=u.e.load('web/js/config-panel.js');return{...u,m,el:id=>u.doc.getElementById(id)}}
function preferences(u){
 const values=new Map([['ash.default-cwd','/fixture'],['ash.scale','1']]);
 u.e.context.localStorage={getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,v),removeItem:k=>values.delete(k)};
 u.doc.documentElement.style.fontSize='100%';
 return {cwd:u.el('config-default-cwd'),scale:u.el('config-scale'),
  state:()=>[values.get('ash.default-cwd'),values.get('ash.scale'),u.doc.documentElement.style.fontSize].join('|')};
}
async function readConfig(e,h){const r=new Res(),done=new Promise(resolve=>r.on('finish',resolve));h.getConfig(r);await done;return r}
function newSession(){
 const u=ui(),ctx=u.e.context,el=id=>u.doc.getElementById(id),input=el('query'),activeSessionId=signal('');
 const requests=[],opens=[],submitted=[],warnings=[];
 el('welcome-setup').hidden=true;
 input.form={requestSubmit(){submitted.push(input.value)}};
 ctx.window.location={href:'/'};
 Object.assign(ctx,{creating:false,createButton:el('sidebar-create'),activeSessionId,sessions:new Map(),
  effect:u.modules['../vendor/signals-core.js'].effect,toast:x=>warnings.push(x),t:x=>x,spaEnabled:()=>true,
  setSessionKind(){},setOrdinaryFolded(){},openTab(id){opens.push(id);activeSessionId.value=id},
  fetch:async(url,opts)=>url==='/sessions'&&opts?.method==='POST'?new Promise(resolve=>requests.push(resolve)):response({anyProviderConfigured:true})});
 u.modules['./session-manager.js']={startupReady:signal(true),activeSessionId};
 ctx.doCreateSession=variable('web/js/sidebar.js','doCreateSession',ctx);
 ctx.getDefaultCwd=()=>'/project';
 u.modules['./sidebar.js']={createSession:variable('web/js/sidebar.js','createSession',ctx)};
 u.modules['./config-panel.js']={loadProviderCatalog:async()=>catalog,providerLabel:x=>x,saveProviderApiKey:async()=>true};
 u.e.load('web/js/no-session.js');
 return{input,submitted,opens,requests,warnings,activeSessionId,panel:el('no-session-empty'),
  click:()=>el('no-session-cta').dispatchEvent({type:'click'}),
  async finish(res=response({instanceId:'cccccc'})){assert(requests.length===1);requests.shift()(res);await tick()}};
}
function panels(){const u=ui();delete u.modules['./panel-manager.js'];u.e.context.MutationObserver=class{observe(){}};const m=u.e.load('web/js/panel-manager.js'),els={};for(const n of ['a','b']){els[n]=u.doc.getElementById(n+'-panel');els[n].hidden=true}const register=n=>m.registerPanel(n,{toggleBtnId:n,panelId:n+'-panel',open(){els[n].hidden=false},close(){els[n].hidden=true}});let resolve;m.registerPanel('a',{toggleBtnId:'a',panelId:'a-panel',load:()=>new Promise(r=>resolve=()=>{register('a');r()})});register('b');return{u,m,els,resolve:()=>resolve(),click:n=>u.doc.getElementById(n).events.click[0]()}}
(async()=>{
 for(const code of ['EIO','EACCES'])await check('R15 config read '+code+' blocks saves without losing stored fields',async()=>{
  const real=require('node:fs'),e=env({modules:{'node:fs':{...real,readFile:(file,...args)=>String(file).endsWith('settings.json')?args.at(-1)(Object.assign(Error('failure'),{code})):real.readFile(file,...args)}}});
  const h=e.load('src/hub.ts','export const audit={getConfig};').audit,file=path.join(e.dir,'settings.json'),original={providers:{preview:{apiKey:'fixture-only'},second:{apiKey:'other-fixture'}},custom:'keep'};fs.writeFileSync(file,JSON.stringify(original));
  const r=await readConfig(e,h);assert(r.statusCode===500&&!r.body.includes('fixture-only'),'read failure reported success or leaked key');
  const u=config();let writes=0;u.e.context.fetch=async(url,opts)=>{if(opts?.method==='PUT')writes++;return url==='/api/models'?response(catalog):{ok:false,status:r.statusCode,json:async()=>r.json()}};await u.m.setConfigOpen(true);await u.el('config-save-simple').events.click[0]();await u.el('config-save').events.click[0]();
  assert(!writes&&u.el('config-save').disabled&&u.el('config-save-simple').disabled&&fs.readFileSync(file,'utf8')===JSON.stringify(original),'unsafe save allowed');
 });
 for(const value of ['broken','null','[]'])await check('R15 corrupt config '+value+' returns failure',async()=>{const e=env(),h=e.load('src/hub.ts','export const audit={getConfig};').audit;fs.writeFileSync(path.join(e.dir,'settings.json'),value);assert((await readConfig(e,h)).statusCode===500)});
 await check('R15 missing settings still support first run and valid keys stay masked',async()=>{const e=env(),h=e.load('src/hub.ts','export const audit={getConfig};').audit;assert((await readConfig(e,h)).statusCode===200);fs.writeFileSync(path.join(e.dir,'settings.json'),JSON.stringify({providers:{preview:{apiKey:'fixture-only-key'}},custom:'keep'}));const r=await readConfig(e,h);assert(r.statusCode===200&&r.json().custom==='keep'&&!r.body.includes('fixture-only-key'))});
 await check('R15 failed simple save leaves local preferences untouched until successful retry',async()=>{
  const u=config(),p=preferences(u);await u.m.setConfigOpen(true);
  p.cwd.value='/next';p.scale.value='1.2';let finish;
  u.e.context.fetch=()=>new Promise(resolve=>finish=resolve);
  const save=u.el('config-save-simple').events.click[0],pending=save(),during=p.state();
  finish({ok:false,status:409,text:async()=>'conflict'});await pending;
  assert(during==='/fixture|1|100%'&&p.state()===during,`pending ${during}; rejected ${p.state()}`);
  assert(p.cwd.value==='/next'&&p.scale.value==='1.2'&&!u.el('config-unsaved').hidden&&!u.el('config-save-simple').disabled);
  u.e.context.fetch=async()=>response({});await save();
  assert(p.state()==='/next|1.2|120%'&&!u.el('config-toggle').classList.contains('active'));
 });
 await check('R15 picked directory suffix survives dirty check, save, quick create and blank reset',async()=>{
  const u=config(),p=preferences(u),ctx=u.e.context,picked='/fixture ';
  ctx.window.electronAPI={pickDirectory:async()=>({cwd:picked})};
  const getDefault=variable('web/js/sidebar.js','getDefaultCwd',ctx),save=u.el('config-save-simple').events.click[0];
  await u.m.setConfigOpen(true);assert(u.el('config-unsaved').hidden&&getDefault()==='/fixture');
  await u.el('config-cwd-pick').events.click[0]();const dirty=!u.el('config-unsaved').hidden;await save();
  assert(dirty&&getDefault()===picked,`dirty=${dirty}; quick create cwd=${JSON.stringify(getDefault())}`);
  await u.m.setConfigOpen(true);assert(p.cwd.value===picked&&u.el('config-unsaved').hidden);
  p.cwd.value='   ';p.cwd.dispatchEvent({type:'input'});assert(!u.el('config-unsaved').hidden);await save();
  assert(ctx.localStorage.getItem('ash.default-cwd')===null&&getDefault()==='~');
 });
 await check('R15 denied local preference writes report errors without applying unstored scale',async()=>{
  const u=config(),p=preferences(u);await u.m.setConfigOpen(true);
  u.e.context.localStorage.setItem=()=>{throw Error('storage denied')};p.cwd.value='/next';p.scale.value='1.2';
  await u.el('config-save-simple').events.click[0]();
  const errors=u.toasts.filter(([key,opts])=>key==='config.save.failed'&&opts.type==='error');
  assert(p.state()==='/fixture|1|100%'&&errors.length>0,`stored/visible ${p.state()}; errors ${errors.length}`);
 });
 await check('R15 old settings save cannot close or replace a reopened draft',async()=>{
  const u=config(),p=preferences(u);await u.m.setConfigOpen(true);p.cwd.value='/submitted';p.scale.value='1.2';let finish,count=0;u.e.context.fetch=async(url,opts)=>opts?.method==='PUT'?(count++,new Promise(r=>finish=r)):response(url==='/api/models'?catalog:{defaultProvider:'preview',providers:{preview:{apiKey:'masked'}}});
  const pending=u.el('config-save-simple').events.click[0]();assert(u.el('config-save-simple').disabled&&u.el('config-body-simple').inert);await u.el('config-save-simple').events.click[0]();assert(count===1,'duplicate PUT');
  await u.m.setConfigOpen(false);await u.m.setConfigOpen(true);u.el('config-editor').value='{"draft":"new draft"}';assert(!u.el('config-body-simple').inert&&u.el('config-save').disabled,'new draft readiness wrong');
  p.cwd.value='/new-draft';p.scale.value='0.9';finish(response({}));await pending;
  assert(u.el('config-toggle').classList.contains('active')&&!u.el('config-save').disabled&&JSON.parse(u.el('config-editor').value).draft==='new draft','old save took over current opening');
  assert(p.cwd.value==='/new-draft'&&p.scale.value==='0.9'&&!u.el('config-unsaved').hidden&&p.state()==='/submitted|1.2|120%','late save must only commit submitted preferences');
 });
 await check('R15 failed settings save retains draft, unlocks retry, success closes owner',async()=>{
  const u=config();await u.m.setConfigOpen(true);u.el('config-mode-tabs').events.click[0]({target:{closest:()=>({dataset:{mode:'advanced'}})}});u.el('config-editor').value='{"custom":"draft"}';let fail=true;u.e.context.fetch=async()=>fail?{ok:false,text:async()=>'offline'}:response({});
  await u.el('config-save').events.click[0]();assert(!u.el('config-save').disabled&&!u.el('config-body-advanced').inert&&u.el('config-toggle').classList.contains('active')&&JSON.parse(u.el('config-editor').value).custom==='draft');fail=false;await u.el('config-save').events.click[0]();assert(!u.el('config-toggle').classList.contains('active'));
 });
 await check('R15 repeated advanced-mode click preserves edited key and malformed drafts',async()=>{
  const u=config();await u.m.setConfigOpen(true);const click=()=>u.el('config-mode-tabs').events.click[0]({target:{closest:()=>({dataset:{mode:'advanced'}})}});click();const draft=JSON.parse(u.el('config-editor').value);draft.providers.preview.apiKey='unsaved-fixture';u.el('config-editor').value=JSON.stringify(draft);click();assert(JSON.parse(u.el('config-editor').value).providers.preview.apiKey==='unsaved-fixture');u.el('config-editor').value='{ editing';click();assert(u.el('config-editor').value==='{ editing');
 });
 await check('sidebar labels distinguish Windows drives, UNC shares and POSIX parents',async()=>{
  const {directoryLabels}=await import('../web/js/directory-labels.js');
  const paths=['/course/source/notes','/review/source/notes','C:\\team\\notes','D:\\team\\notes','\\\\host\\share\\standalone','/'];
  const labels=directoryLabels([...paths,paths[0]]);
  assert(labels.get(paths[0])==='course/source/notes' && labels.get(paths[1])==='review/source/notes');
  assert(labels.get(paths[2])==='C:/team/notes'&&labels.get(paths[3])==='D:/team/notes');
  assert(labels.get(paths[4])==='standalone'&&labels.get('/')==='/');
  const unixPath=String.raw`/course/week\one`;
  assert(directoryLabels([unixPath]).get(unixPath)===String.raw`week\one`,'POSIX backslash belongs to the directory name');
 });
 await check('R15 new session CTA opens once on repeated clicks without prefilling or sending',async()=>{
  const x=newSession();assert(!x.panel.hidden);x.click();x.click();await x.finish();
  assert(x.opens.join()==='cccccc'&&x.panel.hidden&&!x.input.value&&!x.submitted.length&&!x.warnings.length);
 });
 await check('R15 new session CTA respects a conversation opened while creating',async()=>{
  const x=newSession();x.click();x.activeSessionId.value='bbbbbb';await x.finish();
  assert(!x.opens.length&&x.activeSessionId.peek()==='bbbbbb'&&!x.submitted.length&&!x.warnings.length);
 });
 await check('R15 returning to the empty page does not revive stale creation navigation',async()=>{
  const x=newSession();x.click();x.activeSessionId.value='bbbbbb';x.activeSessionId.value='';await x.finish();
  assert(!x.opens.length&&!x.panel.hidden&&!x.submitted.length&&!x.warnings.length);
 });
 await check('R15 new session CTA leaves a draft typed during creation untouched',async()=>{
  const x=newSession();x.click();x.input.value='my own draft';await x.finish();
  assert(x.opens.join()==='cccccc'&&x.input.value==='my own draft'&&!x.submitted.length);
 });
 await check('R15 failed CTA creation stays on the empty page and allows retry',async()=>{
  const x=newSession();x.click();await x.finish({ok:false,status:500,text:async()=>'offline'});
  assert(x.warnings.length===1&&!x.panel.hidden&&!x.opens.length&&!x.submitted.length);
  x.click();await x.finish();assert(x.opens.join()==='cccccc'&&x.warnings.length===1);
 });
 await check('R15 session creation can stay in SPA and normal creation still navigates',async()=>{
  const u=ui();
  u.e.context.window.location={href:'/bbbbbb/'};
  Object.assign(u.e.context,{creating:false,spaEnabled:()=>false,createButton:new El(),activeSessionId:signal('bbbbbb'),sessions:new Map(),
    effect:u.modules['../vendor/signals-core.js'].effect,toast(){},t:x=>x,
    fetch:async()=>response({instanceId:'abcdef'})});
  const create=variable('web/js/sidebar.js','doCreateSession',u.e.context);
  assert(await create('/project',{navigate:false})==='abcdef'&&u.e.context.window.location.href==='/bbbbbb/');
  await create('/project');assert(u.e.context.window.location.href==='/abcdef/');
 });
 await check('R15 rapid lazy panel switch respects last selection and can reopen canceled panel',async()=>{const x=panels(),pending=x.click('a');await x.click('b');x.resolve();await pending;assert(x.els.a.hidden&&!x.els.b.hidden);await x.click('a');assert(!x.els.a.hidden&&x.els.b.hidden)});
 await check('R15 toolbar and panel registry have no manual subagent entry',()=>{
  for(const file of ['web/index.html','web/js/client.js','web/js/extensions/tool-menu.js']){
   const source=fs.readFileSync(path.join(root,file),'utf8');
   assert(!/\b(?:sa-toggle|sa-types|subagent-panel)\b|registerPanel\(\s*['"]subagent['"]/.test(source),file+' still references the retired panel');
  }
 });
 await check('R15 Escape cancels pending first panel load',async()=>{const x=panels(),pending=x.click('a');x.u.doc.dispatchEvent({type:'keydown',key:'Escape',stopImmediatePropagation(){}});x.resolve();await pending;assert(x.els.a.hidden&&!x.u.doc.getElementById('a').disabled)});
 await check('R15 programmatic panel switch invalidates older lazy open',async()=>{const x=panels(),pending=x.click('a');x.m.closeOtherPanels('b');x.els.b.hidden=false;x.resolve();await pending;assert(x.els.a.hidden&&!x.els.b.hidden)});
 await check('R15 failed create releases the button for a single SPA retry',async()=>{
  const u=ui(),button=new El(),opened=[],warnings=[],body=[];
  u.e.context.window.location={href:'/bbbbbb/'};
  Object.assign(u.e.context,{creating:false,createButton:button,activeSessionId:signal('bbbbbb'),sessions:new Map(),
   effect:u.modules['../vendor/signals-core.js'].effect,toast:x=>warnings.push(x),t:x=>x,spaEnabled:()=>true,
   setSessionKind(){},setOrdinaryFolded(){},openTab:id=>opened.push(id),queueRefresh(){},Event:class{constructor(type){this.type=type}},
   fetch:async(url,options)=>{body.push(JSON.parse(options.body));if(body.length===1)throw Error('offline');return response({instanceId:'abcdef'})}});
  const create=variable('web/js/sidebar.js','doCreateSession',u.e.context);
  await create('/project');assert(warnings.length===1&&!button.disabled&&!opened.length);
  await create('/project');assert(opened.join()==='abcdef'&&warnings.length===1&&!button.disabled&&body.length===2&&body.every(b=>JSON.stringify(b)==='{"cwd":"/project"}'));
 });
 await check('R15 files list includes all entries beyond 200 and sorts directories first',async()=>{const e=env(),h=e.load('src/hub.ts','export const audit={listFiles};').audit,dir=path.join(e.dir,'large');fs.mkdirSync(dir);for(let i=0;i<205;i++)fs.writeFileSync(path.join(dir,'f'+String(i).padStart(3,'0')),'');fs.mkdirSync(path.join(dir,'z-dir'));const r=new Res();await h.listFiles(r,{cwd:dir});assert(r.statusCode===200&&r.json().files.length===206&&r.json().files[0].kind==='dir'&&r.json().files.some(f=>f.name==='f204'))});
 await check('R15 directory errors differ from an actually empty directory',async()=>{const e=env(),h=e.load('src/hub.ts','export const audit={listFiles};').audit,a=new Res(),b=new Res();await h.listFiles(a,{cwd:path.join(e.dir,'removed')});await h.listFiles(b,{cwd:e.dir});assert(a.statusCode===500&&a.json().error&&b.statusCode===200&&b.json().files.length===0)});
 await check('R15 root file HTTP errors show failure, never empty success',async()=>{const u=ui();u.doc.getElementById('files-panel').hidden=false;u.e.context.fetch=async()=>({ok:false,status:500,json:async()=>({error:'denied'})});const m=u.e.load('web/js/files-panel.js','export const audit={fetchFiles};');await m.audit.fetchFiles();assert(u.doc.getElementById('files-empty').innerHTML==='files.failed')});
 await check('R15 failed child directory expansion reports an error and remains retryable',async()=>{const u=ui(),row=new El(),dirs=new Map();row.dataset.path='src';Object.assign(u.e.context,{expandedDirs:()=>dirs,currentSessionId:()=> 'aaaaaa',fetchAbort:new AbortController(),filesPanel:new El(),fetchSubdir:async()=>{throw Error('unreadable')},toast:(...args)=>u.toasts.push(args),t:x=>x});await variable('web/js/files-panel.js','toggleDir',u.e.context)(row);assert(u.toasts.length===1&&!dirs.has('src')&&!row.classList.contains('loading'))});
 console.log(JSON.stringify({checks:results.length,passed:results.filter(x=>x.passed).length,failed:results.filter(x=>!x.passed).length}));
})();
