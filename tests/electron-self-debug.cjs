// Real process/IPC boundary. No user profile, agent provider, existing Hub or installed app.
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const assert = require('node:assert/strict');
const {launch} = require('../scripts/self-debug.cjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'alpha-restart-check-'));
(async()=>{
  for (const folder of ['dist','electron','web','examples/extensions','profile']) fs.mkdirSync(path.join(root,folder),{recursive:true});
  fs.symlinkSync(path.resolve(__dirname,'../node_modules'),path.join(root,'node_modules'),process.platform==='win32'?'junction':'dir');
  fs.copyFileSync(path.resolve(__dirname,'../electron/self-debug.cjs'),path.join(root,'electron/self-debug.cjs'));
  fs.writeFileSync(path.join(root,'package.json'), JSON.stringify({name:'alpha-debug-isolated',version:'1.0.0',main:'electron/main.cjs',scripts:{'build:dev':'node build.cjs'}}));
  fs.writeFileSync(path.join(root,'build.cjs'),`require('fs').writeFileSync('dist/version','candidate')`);
  fs.writeFileSync(path.join(root,'electron/main.cjs'), `
    const {app,BrowserWindow,session}=require('electron'), fs=require('node:fs'), path=require('node:path');
    app.setPath('userData',path.resolve('profile'));
    const candidate=fs.existsSync(path.join(__dirname,'../dist/version'));
    if(candidate && fs.existsSync('simulate-failure'))app.exit(2);
    const record=data=>fs.appendFileSync('events',data+'\\n');
    const server=require('node:http').createServer((req,res)=>{
      if(req.method==='POST') res.end(debug.local(req)?'main':'other'); else res.end('fixture');
    });
    let debug;
    app.whenReady().then(()=>server.listen(0,'127.0.0.1',async()=>{
      const origin='http://127.0.0.1:'+server.address().port;
      const win=new BrowserWindow({show:false});
      debug=require('./self-debug.cjs').createDebugHost({origin,window:()=>win,shutdown:async()=>{server.close();record('saved')},quit:()=>app.quit()});
      app.on('before-quit',()=>debug.beforeQuit());
      debug.attach(session.defaultSession);
      await win.loadURL(origin+'/');
      debug.bind(async(ticket,rollback)=>{record([ticket.session,rollback,candidate].join(':'));setImmediate(()=>app.quit())});
      debug.ready();
      if(fs.existsSync('events'))return;
      const tag=await win.webContents.executeJavaScript("fetch('/abcdef/submit',{method:'POST'}).then(r=>r.text())");
      record(tag);
      if(tag!=='main')return app.exit(3);
      await debug.build('unique',AbortSignal.timeout(10000));
      await debug.restart({id:'unique',session:'abcdef'});
    }));
    setTimeout(()=>app.exit(4),15000);
  `);
  for(const failure of [false,true]) {
    if(failure) fs.writeFileSync(path.join(root,'simulate-failure'),'1');
    for(const file of ['dist/version','events']) fs.rmSync(path.join(root,file),{force:true});
    assert.equal(await launch(['--self-debug'],{root, startupMs:12000}),0);
    assert.deepEqual(fs.readFileSync(path.join(root,'events'),'utf8').trim().split('\n'),['main','saved',`abcdef:${failure}:${!failure}`]);
    console.log('PASS real Electron '+(failure?'rollback':'restart')+' and one resume');
  }
})().finally(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3})).catch(e=>{console.error(e);process.exitCode=1});
