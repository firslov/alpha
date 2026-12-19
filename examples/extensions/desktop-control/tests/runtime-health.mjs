import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DesktopRuntime } from '../dist/runtime.js';
import { DesktopService } from '../dist/service.js';

function fixture(t, { broken = false, failPip = false, failFinal = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-runtime-health-'));
  const settings = path.join(dir, 'settings.json');
  const runtime = new DesktopRuntime(settings, 'darwin');
  const target = path.dirname(path.dirname(runtime.python));
  const log = path.join(dir, 'invocations');
  const selectedPython = path.join(dir, 'selected-python');
  fs.writeFileSync(settings, '{}');
  fs.mkdirSync(path.dirname(runtime.python), { recursive: true });
  fs.writeFileSync(path.join(target, '.complete'), runtime.state.revision);
  fs.writeFileSync(selectedPython, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const mode = args.includes('venv') ? 'venv' : args.includes('ensurepip') ? 'ensurepip' : args.includes('pip') ? 'pip' :
  args.some(arg => arg.includes('import arc_cua')) ? 'health' : 'version';
fs.appendFileSync(${JSON.stringify(log)}, mode + '\\n');
if (mode === 'venv') {
  const bin = path.join(args.at(-1), 'bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.copyFileSync(__filename, path.join(bin, 'python3'));
}
if (mode === 'pip' && ${failPip}) { console.error('simulated pip failure'); process.exitCode = 1; }
if (mode === 'health' && ${failFinal} && __filename === fs.realpathSync(${JSON.stringify(runtime.python)})) {
 console.error('simulated relocation failure'); process.exitCode = 1;
}
`, { mode: 0o700 });
  if (broken) {
    fs.writeFileSync(runtime.python, `#!${process.execPath}
console.error('simulated missing module');
process.exit(9);
`, { mode: 0o700 });
  } else {
    fs.copyFileSync(selectedPython, runtime.python);
  }

  const previous = process.env.ASHUB_RUNTIME_PYTHON;
  process.env.ASHUB_RUNTIME_PYTHON = selectedPython;
  t.after(async () => {
    await runtime.close();
    if (previous === undefined) delete process.env.ASHUB_RUNTIME_PYTHON;
    else process.env.ASHUB_RUNTIME_PYTHON = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { settings, runtime, target, commands: () => fs.readFileSync(log, 'utf8').trim().split('\n') };
}

const posix = { skip: process.platform === 'win32' };

test('retains a healthy installed runtime and skips venv and pip', posix, async t => {
  const { runtime, commands } = fixture(t);
  assert.equal((await runtime.ensureInstalled()).healthy, true);
  assert.deepEqual(commands(), ['health']);
});

test('status diagnoses a damaged runtime without starting the desktop driver', posix, async t => {
  const { settings } = fixture(t, { broken: true });
  const service = new DesktopService(settings, { platform: 'darwin' });
  t.after(() => service.close());
  const state = await service.status(true);
  assert.equal(state.installed, true);
  assert.equal(state.healthy, false);
  assert.match(state.healthError, /simulated missing module/);
  assert.equal(state.driverError, undefined);
});

test('repairs a completed but damaged runtime with the host-selected Python', posix, async t => {
  const { runtime, target, commands } = fixture(t, { broken: true });
  const result = await runtime.ensureInstalled();
  assert.equal(result.healthy, true);
  assert.equal(result.installError, '');
  assert.deepEqual(commands(), ['version', 'venv', 'ensurepip', 'pip', 'health', 'health']);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]);
});

test('a failed repair preserves the old runtime and reports the failure', posix, async t => {
  const { runtime, target, commands } = fixture(t, { broken: true, failPip: true });
  const original = fs.readFileSync(runtime.python);
  const result = await runtime.ensureInstalled();
  assert.equal(result.healthy, false);
  assert.match(result.installError, /simulated pip failure/);
  assert.deepEqual(commands(), ['version', 'venv', 'ensurepip', 'pip']);
  assert.deepEqual(fs.readFileSync(runtime.python), original);
  assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)]);
});

test('a repair that only imports in staging rolls back the prior runtime', posix, async t => {
  const { runtime, target } = fixture(t, { broken: true, failFinal: true });
  const original = fs.readFileSync(runtime.python);
  const result = await runtime.ensureInstalled();
  assert.equal(result.healthy, false);
  assert.deepEqual(fs.readFileSync(runtime.python),original);
  assert.match(result.installError,/simulated relocation failure/);
  assert.deepEqual(fs.readdirSync(path.dirname(target)),[path.basename(target)]);
});

function discovery(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-versioned-python-'));
  const bin = path.join(dir, 'bin'), log = path.join(dir, 'calls');
  fs.mkdirSync(bin);
  const makePython = (name, failAt = '') => fs.writeFileSync(path.join(bin, name), `#!${process.execPath}
const fs=require('node:fs'), path=require('node:path'), args=process.argv.slice(2);
const mode=args.includes('venv')?'venv':args.includes('ensurepip')?'ensurepip':args.includes('pip')?'pip':args.some(a=>a.includes('import arc_cua'))?'health':'version';
fs.appendFileSync(${JSON.stringify(log)},${JSON.stringify(name)}+':'+mode+'\\n');
if(mode==='pip' && (process.env.PIP_CONFIG_FILE!=='/dev/null'||['PIP_TARGET','PIP_PREFIX','PIP_ROOT','PIP_USER','PIP_PYTHON'].some(key=>key in process.env)))throw Error('external install location');
if(mode==='venv') {
  if (fs.lstatSync(process.argv[1]).isSymbolicLink()) throw Error('venv invoked through a launcher symlink');
  const out=path.join(args.at(-1),'bin');fs.mkdirSync(out,{recursive:true});fs.copyFileSync(__filename,path.join(out,'python3'));
  if (!args.includes('--copies') || !args.includes('--without-pip')) throw Error('expected separate bootstrap');
}
if(mode===${JSON.stringify(failAt)}) {
  console.error(mode==='ensurepip'?"ModuleNotFoundError: No module named 'encodings'":'simulated '+mode+' failure');
  process.exitCode=1;
}
`, { mode: 0o700 });
  const saved = Object.fromEntries(['PATH','HOME','VIRTUAL_ENV','ASHUB_RUNTIME_PYTHON','ASHUB_DESKTOP_PYTHON'].map(key=>[key,process.env[key]]));
  process.env.PATH=bin;process.env.HOME=dir;delete process.env.VIRTUAL_ENV;delete process.env.ASHUB_RUNTIME_PYTHON;delete process.env.ASHUB_DESKTOP_PYTHON;
  const runtime = new DesktopRuntime(path.join(dir,'settings.json'),'darwin',{standardDirectories:[],frameworkRoots:[],commandFallback:false});
  t.after(async () => {
    await runtime.close();
    for (const [key,value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key]=value;
    }
    fs.rmSync(dir,{recursive:true,force:true});
  });
  return { runtime, bin, makePython, calls: () => fs.readFileSync(log,'utf8').trim().split('\n'),
    contents: () => fs.readdirSync(path.join(dir,'desktop-control','runtimes')) };
}

test('only aged abandoned runtime locks with incomplete owners are reclaimed',posix,async t=>{
  const {runtime}=discovery(t),lock=path.dirname(path.dirname(runtime.python))+'.lock',owner=path.join(lock,'owner');
  fs.mkdirSync(lock,{recursive:true});fs.writeFileSync(owner,'');
  const old=new Date(Date.now()-3600_000);
  for(const [value,aged] of [['',false],[`${process.pid}:active`,true],['',true]]){
    fs.writeFileSync(owner,value);if(aged){fs.utimesSync(lock,old,old);fs.utimesSync(owner,old,old);}
    runtime.reclaimLock(lock,owner);
    assert.equal(fs.existsSync(lock),!!value||!aged);
  }
});

test('discovers a versioned PATH Python, probes its actual version, and never runs real pip', posix, async t => {
  const {runtime, makePython, calls} = discovery(t);
  for(const key of ['PIP_TARGET','PIP_PREFIX','PIP_ROOT','PIP_USER','PIP_PYTHON','PIP_CONFIG_FILE']){
    const prior=process.env[key];t.after(()=>{if(prior===undefined)delete process.env[key];else process.env[key]=prior;});
    process.env[key]='outside';
  }
  makePython('python3.99', 'version');
  makePython('python3.14');
  const result=await runtime.ensureInstalled();
  assert.equal(result.healthy,true,result.installError);
  assert.deepEqual(calls(),['python3.99:version','python3.14:version','python3.14:venv','python3.14:ensurepip','python3.14:pip','python3.14:health','python3.14:health']);
});

test('a uv-style host alias builds from its real interpreter, not a lower priority Python', posix, async t => {
  const {runtime, bin, makePython, calls} = discovery(t);
  makePython('uv-real');
  makePython('python3.14');
  fs.symlinkSync('uv-real', path.join(bin,'python3.12'));
  process.env.ASHUB_RUNTIME_PYTHON = path.join(bin,'python3.12');
  const result = await runtime.ensureInstalled();
  assert.equal(result.healthy,true,result.installError);
  assert.deepEqual(calls(),['uv-real:version','uv-real:venv','uv-real:ensurepip','uv-real:pip','uv-real:health','uv-real:health']);
});

test('venv and ensurepip failures advance to distinct candidates and leave only one complete runtime', posix, async t => {
  const {runtime, bin, makePython, calls, contents} = discovery(t);
  makePython('python3.12','venv');
  fs.symlinkSync('python3.12',path.join(bin,'python3'));
  makePython('python3.14','ensurepip');
  makePython('python3.13');
  const result = await runtime.ensureInstalled();
  assert.equal(result.healthy,true,result.installError);
  assert.equal(result.installError,'');
  assert.deepEqual(calls(),['python3.12:version','python3.12:venv','python3.14:version','python3.14:venv','python3.14:ensurepip',
    'python3.13:version','python3.13:venv','python3.13:ensurepip','python3.13:pip','python3.13:health','python3.13:health']);
  assert.deepEqual(contents(),[result.revision]);
});

test('all candidates failing exposes the bootstrap stage, interpreter and child error without fetching packages', posix, async t => {
  const {runtime, makePython, calls, contents} = discovery(t);
  makePython('python3.12','ensurepip');
  makePython('python3.14','venv');
  const result = await runtime.ensureInstalled();
  assert(!result.healthy && !result.installed);
  assert.match(result.installError,/python3\.12.*ensurepip.*ModuleNotFoundError: No module named 'encodings'/);
  assert.match(result.installError,/python3\.14.*venv.*simulated venv failure/);
  assert(!calls().some(name=>name.endsWith(':pip')));
  assert.deepEqual(contents(),[]);
});

test('a driver download failure does not start another interpreter or replay pip', posix, async t => {
  const {runtime, makePython, calls, contents} = discovery(t);
  makePython('python3.12','pip');
  makePython('python3.14');
  const result = await runtime.ensureInstalled();
  assert.equal(result.healthy,false);
  assert.match(result.installError,/simulated pip failure/);
  assert.deepEqual(calls(),['python3.12:version','python3.12:venv','python3.12:ensurepip','python3.12:pip']);
  assert.deepEqual(contents(),[]);
});


test('host-selected Python takes precedence over legacy override and discovered paths', posix, async t => {
  const { runtime, commands } = fixture(t, { broken: true });
  const previous=process.env.ASHUB_DESKTOP_PYTHON;
  process.env.ASHUB_DESKTOP_PYTHON='/nonexistent-ashub-audit-legacy-python';
  t.after(()=>{if(previous===undefined)delete process.env.ASHUB_DESKTOP_PYTHON;else process.env.ASHUB_DESKTOP_PYTHON=previous;});
  assert.equal((await runtime.ensureInstalled()).healthy,true);
  assert.deepEqual(commands(),['version','venv','ensurepip','pip','health','health']);
});

test('legacy Python override is used before discovery when host override is absent', posix, async t => {
  const { runtime, commands } = fixture(t, { broken: true });
  const selected=process.env.ASHUB_RUNTIME_PYTHON, previous=process.env.ASHUB_DESKTOP_PYTHON;
  delete process.env.ASHUB_RUNTIME_PYTHON;process.env.ASHUB_DESKTOP_PYTHON=selected;
  t.after(()=>{if(previous===undefined)delete process.env.ASHUB_DESKTOP_PYTHON;else process.env.ASHUB_DESKTOP_PYTHON=previous;});
  assert.equal((await runtime.ensureInstalled()).healthy,true);
  assert.deepEqual(commands(),['version','venv','ensurepip','pip','health','health']);
});
