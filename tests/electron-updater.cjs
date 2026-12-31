// Exercise the real updater module, translations and full stylesheet cascade.
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),http=require('node:http');
const assert=require('node:assert/strict');
const root=path.resolve(__dirname,'..'),web=path.join(root,'web');
const profile=fs.mkdtempSync(path.join(os.tmpdir(),'ashub-updater-ui-'));
app.setPath('userData',profile);
let win,server;
function failure(err){
 if(process.env.RUNNER_TEMP)fs.writeFileSync(path.join(process.env.RUNNER_TEMP,'updater-failure.txt'),String(err.stack||err));
 console.error(err);finish(1);
}
let stage='startup';
const watchdog=setTimeout(()=>failure(new Error(`Updater fixture timeout: ${stage}`)),60000);
function finish(code){
 clearTimeout(watchdog);win?.destroy();server?.close();
 // Chromium holds profile files until Electron exits on Windows.
 try { fs.rmSync(profile,{recursive:true,force:true}); }
 catch (err) { if (process.platform !== 'win32' || !['EBUSY','EPERM','ENOTEMPTY'].includes(err.code)) { console.error(err); code=1; } }
 app.exit(code);
}
app.whenReady().then(async()=>{
 const html=fs.readFileSync(path.join(web,'index.html'),'utf8');
 const styles=[...html.matchAll(/<link\b[^>]*href="(\/css\/[^\"]+\.css)"[^>]*>/g)].map(m=>m[0]).join('');
 const fixture=`<!doctype html><meta charset="utf-8">${styles}<style>*{animation:none!important;transition:none!important}</style><script>
 window.events={};window.calls=[];
 window.electronAPI={getUpdateMode:()=>new Promise(resolve=>window.resolveMode=resolve),
 onUpdateAvailable:fn=>events.available=fn,onUpdateDownloadProgress:fn=>events.progress=fn,
 onUpdateDownloaded:fn=>events.downloaded=fn,onUpdateError:fn=>events.error=fn,
 startUpdateDownload:async()=>{calls.push('download');return {ok:true}},
 openUpdateDownload:async()=>{calls.push('open');return {ok:true}},quitAndInstall:async()=>{calls.push('restart');return {ok:true}}};
 </script><script type="module">import {setLang} from '/js/i18n.js';import '/js/updater.js';window.setLang=setLang;window.ready=true;</script>`;
 server=http.createServer((req,res)=>{
  if(req.url==='/fixture'){res.setHeader('Content-Type','text/html');res.end(fixture);return;}
  const p=path.join(web,new URL(req.url,'http://local').pathname);
  if(!p.startsWith(web+path.sep)||!fs.existsSync(p)||!fs.statSync(p).isFile()){res.writeHead(404).end();return;}
  res.setHeader('Content-Type',p.endsWith('.js')?'text/javascript':p.endsWith('.css')?'text/css':'application/octet-stream');res.end(fs.readFileSync(p));
 });
 await new Promise(r=>server.listen(0,'127.0.0.1',r));
 stage='loading fixture';
 win=new BrowserWindow({show:false,webPreferences:{offscreen:process.platform!=='darwin',backgroundThrottling:false,contextIsolation:true,nodeIntegration:false}});
 const run=code=>win.webContents.executeJavaScript(code);
 await win.loadURL(`http://127.0.0.1:${server.address().port}/fixture`);
 assert(await run('window.ready'),'real updater initialized');
 win.webContents.debugger.attach('1.3');
 let checked=0;
 for(const width of [320,390,1280]){
  await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride',{width,height:720,deviceScaleFactor:1,mobile:false});
  await run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
  for(const theme of ['light','dark'])for(const lang of ['zh','en']){
   await win.loadURL(`http://127.0.0.1:${server.address().port}/fixture`);
   assert(await run('window.ready'));
   for(const state of ['available','downloading','error','downloaded','manual']){
   stage=`${width}/${theme}/${lang}/${state}`;
   const result=await run(`(async()=>{
    document.documentElement.dataset.theme=${JSON.stringify(theme)};setLang(${JSON.stringify(lang)});
    events.error('reset');events.available('0.21.2');
    if(${state==='downloading'}){events.progress({percent:25,transferred:1048576,total:4194304,bytesPerSecond:1024});events.progress({percent:50,transferred:2097152,total:4194304,bytesPerSecond:2048});}
    if(${state==='downloaded'||state==='manual'}){events.downloaded('0.21.2');events.error('recheck offline');}
    if(${state==='manual'}){resolveMode({manual:true});await Promise.resolve();await Promise.resolve();}
    if(${state==='available'})events.error('recheck offline');
    if(${state==='error'}){events.progress({percent:12});events.error('Download failed: '+ 'x'.repeat(500));}
    await document.fonts.ready;await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
    const card=document.querySelector('.update-card'),body=card.querySelector('.update-card-body'),actions=card.querySelector('.update-actions');
    const c=card.getBoundingClientRect(),b=body.getBoundingClientRect(),a=actions.getBoundingClientRect();
    return {width:innerWidth,body:b.width,card:{left:c.left,right:c.right,top:c.top,bottom:c.bottom},bodyBottom:b.bottom,actionsTop:a.top,
     hasButtons:!!actions.children.length,overflow:card.scrollWidth>card.clientWidth+1,progress:card.querySelector('.update-pct')?.textContent,
     label:card.querySelector('.update-btn.primary')?.textContent};
   })()`);
   const label=JSON.stringify({width,theme,lang,state,result});
   assert(result.body>=200,label+' readable text column');
   assert(result.card.left>=0&&result.card.right<=width+1&&result.card.top>=0&&result.card.bottom<=721,label+' contained card');
   assert(!result.overflow,label+' no horizontal overflow');
   if(result.hasButtons)assert(result.actionsTop>=result.bodyBottom,label+' actions below copy');
   if(state==='error')assert(await run(`document.querySelector('.update-card').textContent.includes('Download failed: ')`));
   if(state==='downloading')assert.equal(result.progress,'50%');
   if(state==='manual')assert.equal(result.label,lang==='zh'?'打开下载文件':'Show Downloaded File');
   if(state==='downloaded')assert.equal(result.label,lang==='zh'?'重启并安装':'Restart & Install');
   checked++;
   }
  }
 }
 await run("setLang('zh');events.downloaded('0.21.2');document.documentElement.dataset.theme='dark'");
 await win.webContents.debugger.sendCommand('Emulation.setDeviceMetricsOverride',{width:390,height:720,deviceScaleFactor:1,mobile:false});
 await run('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
 fs.writeFileSync(path.join(os.tmpdir(),'ashub-updater-dark.png'),(await win.webContents.capturePage()).toPNG());
 await run("document.documentElement.dataset.theme='light';new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))");
 fs.writeFileSync(path.join(os.tmpdir(),'ashub-updater-light.png'),(await win.webContents.capturePage()).toPNG());
 await run(`window.savedOpen=electronAPI.openUpdateDownload;
  electronAPI.openUpdateDownload=async()=>{calls.push('failed open');return {ok:false,error:'Unable to open archive'}};
  document.querySelector('.update-btn.primary').click()`);
 assert(await run(`document.querySelector('.update-card-detail').textContent.includes('Unable to open archive')`));
 await run("electronAPI.openUpdateDownload=savedOpen; document.querySelector('.update-btn.primary').click()");
 assert.deepEqual(await run('calls'),['failed open','open'],'manual retry opens the existing download without downloading again');
 const late = await run(`(async()=>{
  const details=[];
  electronAPI.dismissDownloadedUpdate=v=>calls.push('dismiss '+v);
  for (const result of [{ok:false,error:'old failure'},new Error('old rejection'),{ok:true}]) {
   let finishOpen;
   electronAPI.openUpdateDownload=()=>new Promise((resolve,reject)=>{
    finishOpen=()=>result instanceof Error ? reject(result) : resolve(result);
   });
   const active='.update-card:not(.update-card-exit)';
   events.downloaded('1.2.3');document.querySelector(active+' .update-btn.primary').click();
   events.downloaded('1.2.4','new error');finishOpen();await Promise.resolve();
   details.push(document.querySelector(active+' .update-card-detail')?.textContent ?? null);
  }
  return {details,calls};
 })()`);
 assert.deepEqual(late,{details:Array(3).fill('new error'),calls:['failed open','open']},'late open replies must not change a newer download');
 assert.deepEqual(await run(`(()=>{
  const card=document.querySelector('.update-card:not(.update-card-exit)');
  electronAPI.openUpdateDownload=savedOpen;
  card.querySelector('.update-btn.ghost').click();card.querySelector('.update-btn.primary').click();
  return calls.slice(2);
 })()`),['dismiss 1.2.4'],'an exiting card cannot reopen the download');
 console.log('PASS manual open preserves a newer download after failure, rejection or success');
 const downloadRace = await run(`(async()=>{
  const active=()=>document.querySelector('.update-card:not(.update-card-exit)');
  const states=[];
  for (const retry of [false,true]) {
   let late;
   electronAPI.startUpdateDownload=()=>new Promise((resolve,reject)=>{
    late=()=>retry ? reject(Error('late error')) : resolve({ok:false,error:'late error'});
   });
   events.available('1.2.5');active().querySelector('.primary').click();
   events.error('network');
   const finish=late;
   active().querySelector(retry?'.primary':'.ghost').click();
   finish();await new Promise(resolve=>setTimeout(resolve,0));
   states.push(active()?.dataset.state ?? 'closed');
   if(retry){late();await new Promise(resolve=>setTimeout(resolve,0));states.push(active()?.dataset.state);}
  }
  return states;
 })()`);
 assert.deepEqual(downloadRace,['closed','downloading','error'],'late download errors cannot undo dismiss or retry');
 const reloaded = new Promise(resolve=>win.webContents.once('did-finish-load',resolve));
 win.reload(); await reloaded;
 await run(`electronAPI.dismissDownloadedUpdate=v=>calls.push('dismiss '+v);
  electronAPI.quitAndInstall=async()=>({ok:true,manual:true});
  events.downloaded('1.2.2');document.querySelector('.update-btn.primary').click()`);
 assert.deepEqual(await run('calls'),['dismiss 1.2.2'],'a manual handoff before mode detection must clear the staged version');
 console.log('PASS manual install handoff before mode detection dismisses the staged download');
 assert.deepEqual(await run(`(()=>{
  events.available('1.2.5');
  document.querySelector('.update-card:not(.update-card-exit) .ghost').click();
  return calls;
 })()`),['dismiss 1.2.2','dismiss 1.2.5'],'Later must retire an undownloaded offer too');
 const loaded=new Promise(resolve=>win.webContents.once('did-finish-load',resolve));win.reload();await loaded;
 await run(`resolveMode({manual:false});events.downloaded('1.2.3','installer offline')`);
 assert.equal(await run("document.querySelector('.update-card-detail').textContent"),'installer offline');
 await run("document.querySelector('.update-btn.primary').click()");
 assert.deepEqual(await run('calls'), ['restart']);
 await run(`electronAPI.quitAndInstall=()=>new Promise(resolve=>window.completeInstall=resolve);
  electronAPI.dismissDownloadedUpdate=v=>calls.push('dismiss '+v);
  document.querySelector('.update-btn.primary').click();events.downloaded('1.2.4');completeInstall({ok:true,manual:true})`);
 assert.deepEqual(await run('calls'),['restart'],'a late manual reply must not dismiss a newer download');
 console.log(`PASS updater: ${checked} viewport/theme/language/state cases, progress updates and manual download action`);
}).then(()=>finish(0),failure);
