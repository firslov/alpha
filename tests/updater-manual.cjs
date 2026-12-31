const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { EventEmitter } = require('node:events');
const path = require('node:path');

test('native alpha menus isolate profiles before the single-instance lock', () => {
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const init = source.slice(source.indexOf('app.setName('), source.indexOf('process.env.ASHUB_UNDER'));
  const paths = { appData: '/fixture/apps', userData: '/fixture/ashub', sessionData: '/fixture/custom-session' };
  const created = [], env = {};
  const app = {
    getPath: key => paths[key], setPath: (key, value) => { paths[key] = value; },
    setName(name) { this.name = name; paths.userData = paths.sessionData = `/fixture/${name}`; },
  };
  vm.runInNewContext(init, { app, path: path.posix, process: { platform: 'darwin', env },
    require: id => ({ 'node:os': { homedir: () => '/fixture/home' },
      'node:fs': { mkdirSync: (dir, opts) => created.push([dir, { ...opts }]) } })[id],
  });
  assert.equal(app.name, 'alpha');
  assert.deepEqual(created, [['/fixture/apps/alpha', { recursive: true, mode: 0o700 }]]);
  assert.equal(paths.userData, '/fixture/apps/alpha');
  assert.equal(paths.sessionData, paths.userData);
  assert.equal(env.AGENT_SH_HOME, '/fixture/home/.alpha');
  assert(source.indexOf('process.env.ASHUB_UNDER') < source.indexOf('app.requestSingleInstanceLock('));
});

test('overlapping manual update requests share the file or page handoff and release it after failure', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const handlers = {}, opened = [];
  const context = { isAdhocSigned:true, stagedUpdateVersion:'1.2.3', cachedUpdateFile:'/fixture.zip', hasDownloadedUpdate:()=>true,
    ipcMain:{handle:(key,handler)=>{handlers[key]=handler}}, console:{log(){},error(){}},
    fs:{existsSync:()=>true}, UPDATE_BASE_URL:'https://fixture.invalid/', autoUpdater:{},
    shell:{showItemInFolder:file=>opened.push(file),openExternal:async url=>{opened.push(url);throw Error('offline')}} };
  vm.runInNewContext(source.slice(source.indexOf('  let installing = false;'),source.indexOf('  // Ad-hoc signature flag')),context);
  const show = () => Promise.all([handlers['quit-and-install'](), handlers['open-update-download']()]);
  assert((await show()).every(r=>r.ok)); assert.deepEqual(opened,['/fixture.zip']);
  context.cachedUpdateFile=null;
  assert((await show()).every(r=>!r.ok)); assert.deepEqual(opened,['/fixture.zip',context.UPDATE_BASE_URL]);
  context.cachedUpdateFile='/retry.zip'; assert((await handlers['open-update-download']()).ok); assert.equal(opened.at(-1),'/retry.zip');
  for (const fails of [false,true]) {
    context.stagedUpdateVersion='1.2.3'; context.cachedUpdateFile=null;
    let release;
    context.shell.openExternal=()=>new Promise((resolve,reject)=>{release=()=>fails?reject(Error('late failure')):resolve()});
    const previous=handlers['open-update-download']();
    context.stagedUpdateVersion='1.2.4'; context.cachedUpdateFile='/new.zip';
    const current=show();release();
    assert.equal((await previous).ok,!fails);
    const [handoff, reveal] = await current;
    assert.deepEqual({...handoff},{ok:true,manual:true});
    assert.deepEqual({...reveal},{ok:true,target:'file'});
    assert.equal(opened.pop(),'/new.zip');assert.equal(opened.at(-1),'/retry.zip');
  }
});

test('the main window receives a staged update once after recreation or failed installer recovery', async () => {
  const source = fs.readFileSync(path.join(__dirname, '../electron/main.cjs'), 'utf8');
  const section = (start, end) => { const i=source.indexOf(start), j=source.indexOf(end,i); assert(i>=0 && j>i); return source.slice(i,j); };
  const sent = [], handlers = {}, ipcMain = new EventEmitter(), native = new EventEmitter();
  const updater = Object.assign(new EventEmitter(), {setFeedURL(){}, downloadedUpdateHelper:{file:'/fixture.zip'}, quitAndInstall(){throw Error('installer offline')}});
  let reloads = 0, present = true;
  const contents = Object.assign(new EventEmitter(),{send:(...args)=>sent.push(args), reload:()=>{reloads++}});
  const bars = [];
  const mainWindow = Object.assign(new EventEmitter(),{webContents:contents, setProgressBar:value=>bars.push(value), isDestroyed:()=>false});
  const context = {autoUpdater:updater, process:{platform:'darwin'}, mainWindow, isAdhocSigned:false, app:new EventEmitter(),
    ipcMain:Object.assign(ipcMain,{handle:(key,fn)=>{handlers[key]=fn}}), trustedDesktop:()=>true,
    prepareShutdown:async()=>{}, shutdownPromise:Promise.resolve(), require:()=>({autoUpdater:native}), fs:{existsSync:()=>present},
    console:{log(){},error(){}}, UPDATE_BASE_URL:'https://fixture.invalid/', BrowserWindow:{getAllWindows:()=>[mainWindow]},
    install:()=>Object.assign(new EventEmitter(),{listening:true})};
  vm.runInNewContext(section('let cachedUpdateFile', '// MRU order') + section('function setupAutoUpdater()', 'function setupIPC()') +
    section('  ipcMain.handle("check-for-update"', '  ipcMain.handle("open-session-window"') + section('    restartHubRef = ', '\n  } catch (err) {') + ';setupAutoUpdater();',context);
  const ready = (sender = contents) => ipcMain.emit('updater-ready',{sender});
  ready(); updater.emit('update-downloaded',{version:'1.2.3'}); ready(); assert.deepEqual(sent,[]);
  native.emit('update-downloaded'); assert.deepEqual(sent.splice(0),[['update-downloaded','1.2.3']]);
  // A real navigation resets the subscription, unlike a duplicate ready IPC.
  Object.assign(context,{background:null,desktopReady:new Set()});
  vm.runInNewContext(section('// MRU order','function resolveWebRoot()')+';trackWindow(mainWindow);',context);
  const refresh = () => { contents.emit('did-start-navigation',{},'',false,true); ready({}); ready(); ready(); };
  refresh(); assert.deepEqual(sent.splice(0),[['update-downloaded','1.2.3']]);
  ipcMain.emit('updater-dismissed',{sender:{}},'1.2.3');
  ipcMain.emit('updater-dismissed',{sender:contents},'old');
  refresh(); assert.deepEqual(sent.splice(0),[['update-downloaded','1.2.3']]);
  for (const keepFile of [true,false]) {
    present = true; context.shutdownPromise = Promise.resolve();
    assert.equal((await handlers['quit-and-install']()).ok,false);
    present = keepFile;
    ready({}); assert.deepEqual(sent,[],'detached window must not consume a retry');
    ready(); ready();
    assert.deepEqual(sent.splice(0),present ? [['update-downloaded','1.2.3','installer offline']] : []);
  }
  assert.equal(reloads,2);
  // The version indicator subscribes independently of the downloaded card.
  present = true; context.mainWindow = null;
  updater.emit('update-downloaded',{version:'1.2.3'});native.emit('update-downloaded');
  updater.emit('update-available',{version:'1.2.4'});
  context.mainWindow = mainWindow; refresh();
  assert.deepEqual(sent.splice(0),[['update-downloaded','1.2.3'],['update-available','1.2.4']]);
  ipcMain.emit('updater-dismissed',{sender:contents},'1.2.3');
  context.mainWindow = null;
  updater.emit('update-available',{version:'1.2.4'});updater.emit('update-not-available');
  context.mainWindow = mainWindow; refresh();
  assert.deepEqual(sent.splice(0),[],'a later negative check supersedes a pending offer');
  // A detached tab keeps the application running after the main window closes.
  for (const keepFile of [true,false]) {
    present = true;
    context.mainWindow = null;
    updater.emit('update-downloaded',{version:'1.2.4'});
    native.emit('update-downloaded');
    ready({}); assert.deepEqual(sent,[]);
    present = keepFile;
    context.mainWindow = mainWindow;
    ready(); ready();
    assert.deepEqual(sent.splice(0),keepFile ? [['update-downloaded','1.2.4']] : []);
    if (keepFile) ipcMain.emit('updater-dismissed',{sender:contents},'1.2.4');
    refresh(); assert.deepEqual(sent,[],'do not revive a dismissed or deleted download');
  }
  updater.emit('update-available',{version:'1.2.5'}); ready();
  assert.deepEqual(sent.splice(0),[['update-available','1.2.5']]);
  contents.emit('did-start-navigation',{},'',true,true); ready(); assert.deepEqual(sent,[]);
  refresh(); assert.deepEqual(sent.splice(0),[['update-available','1.2.5']],'live offer survives a reload');
  ipcMain.emit('updater-dismissed',{sender:contents},'1.2.5'); refresh(); assert.deepEqual(sent,[]);
  updater.emit('update-available',{version:'1.2.6'});sent.length=0;
  updater.emit('update-not-available');refresh();assert.deepEqual(sent,[]);
  for (const percent of [0,42,75]) {
    bars.length=0;
    updater.emit('update-available',{version:'1.2.7'});
    let fail;
    updater.downloadUpdate=()=>new Promise((_,reject)=>{fail=reject});
    const attempt=handlers['start-update-download']();
    if(percent)updater.emit('download-progress',{percent,transferred:42,total:100,bytesPerSecond:1});
    sent.length=0;refresh();
    const error=Error('lost connection');
    // MacUpdater forwards a Squirrel error, then AppUpdater dispatches the
    // same rejection again. Other providers can reject without an event.
    if (percent === 75) {
      updater.emit('update-downloaded',{version:'1.2.7'});
      native.emit('error',error);
    }
    if (percent !== 42) updater.emit('error',error);
    if (percent === 75) updater.emit('error',error);
    fail(error);
    assert.equal((await attempt).ok,false);
    assert.deepEqual(bars,percent ? [percent/100,-1] : [-1],'clear system progress once per failure');
    assert.deepEqual(sent.map(([event,value])=>[event,value?.percent??value]),[
      ['update-available','1.2.7'],['update-download-progress',percent],['update-error','lost connection']]);
    sent.length=0;refresh();assert.deepEqual(sent.splice(0),[['update-available','1.2.7']]);
  }
  // The ZIP response can finish before Squirrel validates it.
  present = true;
  let attempts=0;
  updater.downloadUpdate=async()=>{attempts++;updater.emit('update-downloaded',{version:'1.2.7'});};
  const start=handlers['start-update-download'];
  assert((await start()).ok);refresh();
  await start();assert.equal(attempts,1,'serialize until native staging settles');
  assert.equal((await handlers['check-for-update']()).busy,true);
  assert.deepEqual(sent.map(([name])=>name),['update-available','update-download-progress']);
  const failure=Error('signature failed');updater.emit('error',failure);native.emit('error',failure);
  assert.equal(native.listenerCount('update-downloaded'),0);
  sent.length=0;
  updater.downloadUpdate=async()=>{attempts++;updater.emit('update-downloaded',{version:'1.2.7'});throw Error('pipe failed');};
  assert.equal((await start()).ok,false);assert.equal(attempts,2);
  assert.equal(native.listenerCount('update-downloaded'),0);assert.equal(native.listenerCount('error'),0);
  native.emit('update-downloaded');assert.deepEqual(sent.splice(0),[['update-error','pipe failed']]);
  updater.downloadUpdate=async()=>{attempts++;updater.emit('update-downloaded',{version:'1.2.8'});};
  await start();native.emit('update-downloaded');refresh();
  assert.equal(attempts,3);assert.deepEqual(sent.filter(([name])=>name==='update-downloaded'),[['update-downloaded','1.2.8'],['update-downloaded','1.2.8']]);
});

test('ad-hoc update finishes without asking Squirrel to verify or install the ZIP', async () => {
  const file = require.resolve('electron-updater/out/MacUpdater.js');
  const native = new EventEmitter(); let checks = 0, installed = 0;
  native.setFeedURL = () => {}; native.checkForUpdates = () => { checks++; throw Error('signature mismatch'); };
  native.quitAndInstall = () => installed++;
  class Base extends EventEmitter {
    constructor() { super(); this._logger = {info(){},debug(){},warn(){}}; }
    dispatchUpdateDownloaded(event) { this.emit('update-downloaded', event); }
  }
  const exports = {}, localRequire = createRequire(file);
  vm.runInNewContext(fs.readFileSync(file,'utf8'), { exports, Buffer, require: id => id === 'electron' ? {autoUpdater:native} : id === './AppUpdater' ? {AppUpdater:Base} : localRequire(id) });
  const updater = new exports.MacUpdater(); const sent = [];
  const source = fs.readFileSync(path.join(__dirname,'../electron/main.cjs'),'utf8');
  const setup = source.slice(source.indexOf('let availableUpdateVersion'), source.indexOf('let updaterReady')) +
    source.slice(source.indexOf('function setupAutoUpdater()'), source.indexOf('function setupIPC()'));
  const context = { process: { platform: 'darwin' }, autoUpdater:updater, isAdhocSigned:true, console:{log(){},error(){}}, mainWindow:{isDestroyed:()=>false,setProgressBar(){},webContents:{send:(...args)=>sent.push(args)}},cachedUpdateFile:null,stagedUpdateVersion:null,pendingDownloadArgs:null,updaterReady:true };
  context.UPDATE_BASE_URL = 'https://updates.example.test/';
  const feeds = [];
  updater.setFeedURL = feed => feeds.push({ ...feed });
  vm.runInNewContext(setup+'; setupAutoUpdater();',context);
  assert.deepEqual(feeds, [{ provider: 'generic', url: context.UPDATE_BASE_URL }]);
  assert.equal(updater.autoInstallOnAppQuit,false); assert.equal(updater.autoDownload,false);
  updater.downloadedUpdateHelper={file:'/fixture/asHub-update.zip'};
  try {
    await updater.updateDownloaded({info:{size:1},url:new URL('https://example.invalid/update.zip')},{version:'0.20.7',downloadedFile:updater.downloadedUpdateHelper.file});
    assert.equal(checks,0);assert.equal(installed,0);
    assert.equal(context.cachedUpdateFile,updater.downloadedUpdateHelper.file);
    assert.deepEqual(sent,[['update-downloaded','0.20.7']]);
  } finally { updater.closeServerIfExists(); }
  context.isAdhocSigned=false;
  vm.runInNewContext('setupAutoUpdater()',context);
  assert.equal(updater.autoInstallOnAppQuit,true,'signed/Windows builds keep their supported install path');
});
