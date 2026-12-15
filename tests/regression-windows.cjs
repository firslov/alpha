const {env}=require('./harness.cjs');
const test=require('node:test'), assert=require('node:assert/strict');
function setup(files, output='C:\\Program Files\\Git\\cmd\\git.exe\r\n') {
 const e=env({modules:{'node:fs':{existsSync:p=>files.includes(p)},'node:child_process':{spawnSync:()=>({status:output?0:1,stdout:output})}}});
 return e.load('src/windows-environment.ts').configureWindowsEnvironment;
}
test('update availability and taskbar progress follow updater events', async()=>{
 const source=require('node:fs').readFileSync(require.resolve('../electron/main.cjs'),'utf8').replace(/\r\n/g,'\n');
 const updater=new (require('node:events').EventEmitter)();
 const progress=[]; let check;
 const context={autoUpdater:updater,mainWindow:{isDestroyed:()=>false,setProgressBar:v=>progress.push(v),webContents:{send(){}}},
   ipcMain:{handle:(name,fn)=>{if(name==='check-for-update')check=fn;else context.download=fn}},isDev:false,UPDATE_BASE_URL:'mock',console:{error(){}}};
 const snippet=(start,end)=>{const i=source.indexOf(start),j=source.indexOf(end,i);assert(i>=0&&j>i);return source.slice(i,j)};
 require('node:vm').runInNewContext(snippet('autoUpdater.on("download-progress"','\n}\n\nfunction setupIPC')+snippet('let downloading = false;', 'ipcMain.handle("quit-and-install"'),context);
 updater.downloadUpdate=async()=>{};
 const pending=context.download();
 assert.equal((await check()).busy,true);
 await pending;
 for(const available of [true,false,null]){
   updater.checkForUpdates=async()=>available===null?null:{isUpdateAvailable:available,updateInfo:{version:'1.0'}};
   assert.equal((await check()).updateAvailable,available===true);
 }
 updater.emit('download-progress',{percent:40});updater.emit('error',Error('offline'));
 assert.deepEqual(progress,[0.4,-1]);
});
const git=['C:\\Program Files\\Git\\bin\\bash.exe','C:\\Program Files\\Git\\cmd\\git.exe'];
test('default Git installation exposes Bash without duplicate Windows Path keys',()=>{
 const configure=setup(git), e={Path:'C:\\Windows\\System32;C:\\Program Files\\Git\\cmd'};
 configure(e,'win32');assert.equal(e.Path,'C:\\Program Files\\Git\\bin;C:\\Windows\\System32;C:\\Program Files\\Git\\cmd');
 configure(e,'win32');assert.equal(e.Path.split(';').length,3);assert.equal(e.PATH,undefined);
});
test('Unicode Git paths survive quoted PATH entries without console decoding',()=>{
 const root='D:\\工具 目录\\Git';
 const e={Path:`"${root}\\cmd";C:\\Windows`};
 setup([root+'\\bin\\bash.exe',root+'\\cmd\\git.exe'],'����')(e,'win32');
 assert.equal(e.Path.split(';')[0],root+'\\bin');
});
test('per-user installation is discovered when Git is absent from PATH',()=>{
 const root='C:\\Users\\Test User\\AppData\\Local';
 const configure=setup([root+'\\Programs\\Git\\bin\\bash.exe',root+'\\Programs\\Git\\cmd\\git.exe'],'');
 const e={PATH:'C:\\Windows',LOCALAPPDATA:root};configure(e,'win32');assert(e.PATH.startsWith(root+'\\Programs\\Git\\bin;'));
});
test('missing Git Bash and non-Windows environments keep their PATH intact',()=>{
 const e={PATH:'/usr/bin'};setup(git)(e,'darwin');assert.equal(e.PATH,'/usr/bin');
 setup([])(e,'win32');assert.equal(e.PATH,'/usr/bin');
});

test('Windows plugin case aliases merge only when native paths agree',()=>{
 const win=require('node:path').win32,fs=require('node:fs');
 const settings='C:\\cfg\\settings.json', spec='C:\\Plugins\\Demo.mjs';
 for(const same of [true,false]) {
   const fake={...fs,realpathSync:{native:p=>same?spec:p},existsSync:()=>false,readdirSync:()=>[],statSync:()=>({isFile:()=>true,isDirectory:()=>false}),
     readFileSync(p){if(p===settings)return JSON.stringify({extensions:[spec,spec.toLowerCase()]}); throw Object.assign(Error(),{code:'ENOENT'});}};
   const e=env({modules:{'node:path':win,'node:fs':fake}});
   assert.equal(e.load('src/plugins.ts').pluginCatalog(settings).length,same?1:2);
 }
});
test('configured relative Windows extension path resolves independently from npm names',()=>{
 const win=require('node:path').win32,fs=require('node:fs');
 const spec='团队 工具\\审阅 #1.mjs', expected=win.resolve('C:\\工作',spec);
 const atPath='@team\\工具.mjs', drive='C:扩展.mjs', unc='\\\\server\\share\\工具 #1.mjs';
 const settings='C:\\配置\\settings.json';
 const fakeFS={...fs,existsSync:()=>false,
   readFileSync(file){if(file===settings)return JSON.stringify({extensions:[spec,'@scope/example',atPath,drive,unc,'@scope/example/entry']});throw Object.assign(Error('not found'),{code:'ENOENT'});},
   readdirSync:()=>[],statSync(){return {isFile:()=>true,isDirectory:()=>false}}};
 const e=env({globals:{process:{...process,platform:'win32'}},modules:{'node:path':{...win,resolve:(...parts)=>win.resolve('C:\\工作',...parts)},'node:fs':fakeFS}});
 const [local,npm,at,driveLocal,network,subpath]=e.load('src/plugins.ts').pluginCatalog(settings);
 assert.equal(local.sessionSpecifier,expected);
 assert.equal(at.sessionSpecifier,win.resolve('C:\\工作',atPath));
 assert.equal(driveLocal.sessionSpecifier,win.resolve('C:\\工作',drive));
 assert.equal(network.sessionSpecifier,unc);
 assert.equal(npm.sessionSpecifier,'@scope/example');
 assert.equal(subpath.sessionSpecifier,'@scope/example/entry');
});

test('ACP on Windows uses an argv-aware launcher for shims and paths containing spaces',async()=>{
 const command='C:\\Program Files\\测试\\agent.cmd', args=['--label','A & B',''];
 let invocation;const sentinel=Error('fixture stopped before spawn');
 const e=env({globals:{process:{...process,platform:'win32'}},modules:{
  'node:module':{createRequire:()=>id=>{assert.equal(id,'cross-spawn');return (...values)=>{invocation=values;throw sentinel;};}},
  'node:child_process':{spawn(){throw Error('raw shell launch');}}
 }});
 const {AcpBridge}=e.load('src/bridges/acp.ts');
 await assert.rejects(new AcpBridge({cwd:e.dir,extra:{command,args}}).ready(),err=>err===sentinel);
 assert.equal(invocation[0],command);assert.deepEqual(invocation[1],args);
 assert(!invocation[2].shell);assert.equal(invocation[2].cwd,e.dir);
});

test('ACP resolves a command using its configured child PATH',async()=>{
 const fs=require('node:fs'),path=require('node:path');
 const sentinel=Error('fixture stopped before spawn');
 let launched;
 const e=env({globals:{process:{...process,platform:'linux',env:{}}},modules:{
  'node:child_process':{spawn(file,_args,options){launched={file,env:options.env};throw sentinel;}}
 }});
 const name='ashub-acp-path-fixture';
 const outer=path.join(e.dir,'outer'),child=path.join(e.dir,'child');
 for(const dir of [outer,child]){
  fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,name),'fixture',{mode:0o755});
 }
 e.context.process.env.PATH=outer;
 const {AcpBridge}=e.load('src/bridges/acp.ts');
 await assert.rejects(new AcpBridge({cwd:e.dir,extra:{command:name,env:{PATH:child}}}).ready(),err=>err===sentinel);
 assert.equal(launched.file,name);
 assert.equal(launched.env.PATH.split(path.delimiter)[0],child);
 assert(!launched.env.PATH.split(path.delimiter).includes(outer));
});
