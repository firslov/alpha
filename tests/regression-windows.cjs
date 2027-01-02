const {env}=require('./harness.cjs');
const test=require('node:test'), assert=require('node:assert/strict');
function setup(files, output='C:\\Program Files\\Git\\cmd\\git.exe\r\n') {
 const e=env({modules:{'node:fs':{existsSync:p=>files.includes(p),statSync:p=>({isFile:()=>files.includes(p)})},'node:child_process':{spawnSync:()=>({status:output?0:1,stdout:output})}}});
 return e.load('src/windows-environment.ts').configureWindowsEnvironment;
}
test('update availability and taskbar progress follow updater events', async()=>{
 const source=require('node:fs').readFileSync(require.resolve('../electron/main.cjs'),'utf8').replace(/\r\n/g,'\n');
 const updater=new (require('node:events').EventEmitter)();
 const progress=[]; let check;
 const context={autoUpdater:updater,mainWindow:{isDestroyed:()=>false,setProgressBar:v=>progress.push(v),webContents:{send(){}}},
   ipcMain:{handle:(name,fn)=>{if(name==='check-for-update')check=fn;else context.download=fn}},isDev:false,UPDATE_BASE_URL:'mock',console:{error(){}}};
 const snippet=(start,end)=>{const i=source.indexOf(start),j=source.indexOf(end,i);assert(i>=0&&j>i);return source.slice(i,j)};
 require('node:vm').runInNewContext(
   snippet('let availableUpdateVersion', '// MRU order') +
   snippet('autoUpdater.on("download-progress"','\n}\n\nfunction setupIPC') +
   snippet('ipcMain.handle("check-for-update"', 'ipcMain.handle("quit-and-install"'),context);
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
 const alias={Path:'"C:/Program Files/Git/bin/";C:\\Program Files\\Git\\cmd'};
 configure(alias,'win32');assert.equal(alias.Path,'C:\\Program Files\\Git\\bin;C:\\Program Files\\Git\\cmd');
});
test('Git discovery skips directories named bash.exe or git.exe and inaccessible candidates',()=>{
 const root='D:\\坏;安装', first=[root+'\\bin\\bash.exe',root+'\\cmd\\git.exe'];
 const files=[...first,...git];
 for (const invalid of [...first,'EACCES','ENOENT']) {
   const fs={existsSync:p=>files.includes(p),statSync:p=>{
     if (p===first[0] && !first.includes(invalid)) throw Object.assign(Error(invalid),{code:invalid});
     return {isFile:()=>files.includes(p) && p!==invalid};
   }};
   const configure=env({modules:{'node:fs':fs}}).load('src/windows-environment.ts').configureWindowsEnvironment;
   const original=`"${root}\\cmd";C:\\Windows`, e={Path:original,ProgramFiles:'C:\\Program Files'};
   configure(e,'win32');
   assert.equal(e.Path,`C:\\Program Files\\Git\\bin;${original};C:\\Program Files\\Git\\cmd`,invalid);
 }
});
test('Unicode Git paths survive quoted PATH entries without console decoding',()=>{
 const root='D:\\工具 目录\\Git';
 const e={Path:`"${root}\\cmd";C:\\Windows`};
 setup([root+'\\bin\\bash.exe',root+'\\cmd\\git.exe'],'����')(e,'win32');
 assert.equal(e.Path.split(';')[0],root+'\\bin');
});
test('Windows bootstrap passes the checked Git Bash path to the kernel without a console round trip',()=>{
 const root='D:\\工具 目录\\Git', bash=root+'\\bin\\bash.exe';
 const bytes=Buffer.concat([Buffer.from('D:\\'),Buffer.from('b9a4bedf20c4bfc2bc','hex'),Buffer.from('\\Git\\bin\\bash.exe\r\n')]);
 assert.equal(new TextDecoder('gbk').decode(bytes).trim(),bash);
 for(const installed of [true,false]) {
   const files=installed?[bash,root+'\\cmd\\git.exe']:[];
   let probes=0;
   const modules={
     'node:fs':{statSync:p=>({isFile:()=>files.includes(p)})},
     'node:child_process':{spawnSync:(name,args,options)=>{
       assert.equal(name,'where');assert.equal(args[0],'bash');probes++;
       return {status:0,stdout:installed?bytes.toString(options.encoding):'C:\\Other\\bash.exe\r\n'};
     }},
   };
   const e=env({globals:{process:{...process,platform:'win32',env:{Path:`"${root}\\cmd"`}}},modules});
   const kernel=modules['agent-sh/executor']=e.load('node_modules/agent-sh/dist/utils/executor.js');
   e.load('src/windows-bootstrap.ts');
   assert.equal(kernel.findBash(),installed?bash:'C:\\Other\\bash.exe');
   assert.equal(kernel.findBash(),installed?bash:'C:\\Other\\bash.exe');
   assert.equal(probes,installed?0:1);
 }
});
test('relative Windows install hints cannot insert a working-directory Git or hide an absolute installation',()=>{
 const local=['apps\\Git\\bin\\bash.exe','apps\\Git\\cmd\\git.exe'];
 const fallback={Path:'C:\\Windows',ProgramW6432:'apps',ProgramFiles:'C:\\Program Files'};
 assert.equal(setup([...local,...git])(fallback,'win32'),git[0]);
 assert.equal(fallback.Path,'C:\\Program Files\\Git\\bin;C:\\Windows;C:\\Program Files\\Git\\cmd');
 const missing={Path:'C:\\Windows',LOCALAPPDATA:'apps'};
 assert.equal(setup(local.map(p=>p.replace('apps','apps\\Programs')))(missing,'win32'),undefined);
 assert.equal(missing.Path,'C:\\Windows');
});
test('per-user installation is discovered when Git is absent from PATH',()=>{
 const root='C:\\Users\\Test User\\AppData\\Local';
 const configure=setup([root+'\\Programs\\Git\\bin\\bash.exe',root+'\\Programs\\Git\\cmd\\git.exe'],'');
 const e={PATH:'C:\\Windows',LOCALAPPDATA:root};configure(e,'win32');assert(e.PATH.startsWith(root+'\\Programs\\Git\\bin;'));
 configure(e,'win32');
 assert.deepEqual(e.PATH.split(';'),[root+'\\Programs\\Git\\bin','C:\\Windows',root+'\\Programs\\Git\\cmd']);
 const empty={LOCALAPPDATA:root};configure(empty,'win32');configure(empty,'win32');
 assert.deepEqual(empty.Path.split(';'),[root+'\\Programs\\Git\\bin',root+'\\Programs\\Git\\cmd']);
});
test('adding Git Bash does not shadow a preferred Git earlier on PATH',()=>{
 const root='C:\\Program Files\\Git', bin=root+'\\bin';
 const configure=setup([...git,bin+'\\git.exe','D:\\Tools\\git.exe','D:\\git.exe','C:\\Windows\\System32\\bash.exe']);
 for (const preferred of ['"D:\\Tools"','D:\\','D:/']) {
   const e={Path:preferred+';C:\\Windows\\System32;'+root+'\\cmd'};
   configure(e,'win32');configure(e,'win32');
   assert.deepEqual(e.Path.split(';'),[preferred,bin,'C:\\Windows\\System32',root+'\\cmd']);
 }
});
test('quoted PATH containing a semicolon stays one directory for Git and its child environment',()=>{
 const path=require('node:path').win32;
 const dir='D:\\工具;集', gitFile=path.join(dir,'git.exe'), bin='C:\\Program Files\\Git\\bin';
 const files=[...git,bin+'\\git.exe',gitFile,'C:\\Windows\\System32\\bash.exe'];
 const e=env({modules:{'node:path':path,'node:fs':{
   existsSync:p=>files.includes(p),realpathSync:p=>p,statSync:p=>({isFile:()=>files.includes(p)})
 }}});
 const configure=e.load('src/windows-environment.ts').configureWindowsEnvironment;
 const input={Path:`"${dir}";C:\\Windows\\System32;C:\\Program Files\\Git\\cmd`};
 const {RuntimeEnvironment}=e.load('src/services/runtime-environment.ts');
 const runtime=new RuntimeEnvironment({env:input,platform:'win32',standardDirectories:[]});
 assert.equal(runtime.resolveCommand('git'),gitFile);
 configure(input,'win32');configure(input,'win32');
 assert.equal(input.Path,`"${dir}";${bin};C:\\Windows\\System32;C:\\Program Files\\Git\\cmd`);
 assert.equal(runtime.gitCandidates().candidates[0],gitFile);
 assert.equal(runtime.commandEnvironment().Path,input.Path);
 const user={Path:';C:\\Windows;',LOCALAPPDATA:dir}, root=dir+'\\Programs\\Git';
 files.push(root+'\\bin\\bash.exe',root+'\\cmd\\git.exe');
 configure(user,'win32');configure(user,'win32');
 assert.equal(user.Path,`"${root}\\bin";;C:\\Windows;;"${root}\\cmd"`);
});
test('Windows child PATH keeps the first spelling; npm also checks ProgramFiles(x86) last',async()=>{
 const path=require('node:path').win32, x86='C:\\Program Files (x86)';
 const cli=path.join(x86,'nodejs/node_modules/npm/bin/npm-cli.js');
 const e=env({modules:{'node:path':path,'node:fs':{
  realpathSync:p=>p,statSync:p=>({isFile:()=>p===cli}),readFileSync(){throw Error('no engine hint');}
 }}});
 const {RuntimeEnvironment}=e.load('src/services/runtime-environment.ts');
 const Path='"D:\\工具;集";c:/program files/GIT/bin/;;';
 const parent={Path,ProgramW6432:'C:\\Program Files',ProgramFiles:'c:\\PROGRAM FILES','ProgramFiles(x86)':x86};
 let invoked;
 const runtime=new RuntimeEnvironment({platform:'win32',env:parent,run:async(_,args)=>{
  invoked=args[0];return {stdout:'10.9.4',stderr:''};
 }});
 const child=runtime.commandEnvironment(),npm=await runtime.probeNpm();
 assert.equal(child.Path,[Path,'C:\\Program Files\\nodejs','C:\\Program Files\\Git\\cmd',
  x86+'\\nodejs',x86+'\\Git\\cmd',x86+'\\Git\\bin'].join(';'));
 assert.equal(parent.Path,Path);
 assert(npm.ok,npm.detail);assert.equal(npm.path,cli);assert.equal(invoked,cli);
 const searched=runtime.gitCandidates().searched.map(p=>p.toLowerCase());
 assert.equal(new Set(searched).size,searched.length,'probe each case-insensitive directory once');
});
test('Windows standard install hints survive different casing in copied environments',()=>{
 const e=env({modules:{'node:path':require('node:path').win32}});
 const {RuntimeEnvironment}=e.load('src/services/runtime-environment.ts');
 const parent={PROGRAMFILES:'D:\\Programs',LocalAppData:'C:\\User', 'PROGRAMFILES(X86)':'C:\\x86'};
 const child=new RuntimeEnvironment({env:parent,platform:'win32'}).commandEnvironment();
 assert.deepEqual(child.Path.split(';').filter(dir=>dir.endsWith('nodejs')),
  ['D:\\Programs\\nodejs','C:\\User\\Programs\\nodejs','C:\\x86\\nodejs']);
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
   const configured=e.load('src/plugins.ts').pluginCatalog(settings).filter(p=>!p.bundled);
   assert.equal(configured.length,same?1:2);
   assert.deepEqual(Array.from(configured,p=>p.specifier).sort(),(same?[spec]:[spec,spec.toLowerCase()]).sort());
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
