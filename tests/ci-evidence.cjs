const test = require('node:test');
const assert = require('node:assert/strict');
const {evidence} = require('../scripts/release-ci.cjs');

test('skipped CI ancestors cannot suppress packaging or bypass direct dependencies', () => {
  const {jobs} = require('js-yaml').load(require('node:fs').readFileSync(
    require('node:path').join(__dirname,'../.github/workflows/release.yml'),'utf8'));
  assert.equal(jobs.build.needs, 'tag');
  assert.deepEqual(jobs.release.needs, ['build','tag']);
  assert.equal(jobs.build.if, "${{ !cancelled() && needs.tag.result == 'success' && needs.tag.outputs.commit != '' }}");
  assert.equal(jobs.release.if, "${{ !cancelled() && inputs.publish_to_cos && needs.tag.result == 'success' && needs.build.result == 'success' }}");
});

test('version stamping refuses unknown switches and cannot update the package alone on a read-only lockfile', t => {
  const fs=require('node:fs'), path=require('node:path');
  const root=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'alpha-version-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const script=path.resolve(__dirname,'../scripts/release-version.cjs');
  const run=(...args)=>require('node:child_process').spawnSync(process.execPath,[script,...args],{
    cwd:root,env:{...process.env,ALPHA_RELEASE_VERSION:'1.2.3'},encoding:'utf8'});
  const pkg=path.join(root,'package.json'),lock=path.join(root,'package-lock.json');
  const before={name:'alpha',version:'1.2.2'};
  fs.writeFileSync(pkg,JSON.stringify(before));fs.writeFileSync(lock,JSON.stringify({...before,packages:{'':before}}));
  assert.equal(run('--check').status,0);
  assert.notEqual(run('--chekc').status,0);
  assert.deepEqual(JSON.parse(fs.readFileSync(pkg)),before);
  fs.chmodSync(lock,0o444);
  try { assert.notEqual(run().status,0); assert.deepEqual(JSON.parse(fs.readFileSync(pkg)),before); }
  finally { fs.chmodSync(lock,0o644); }
  const rename=fs.renameSync, write=fs.writeFileSync;
  let failed=false;
  try {
    fs.renameSync=(src,dst)=>{ if(dst===lock){failed=true;throw Error('lock replacement failed');} return rename(src,dst); };
    fs.writeFileSync=(...args)=>{ if(failed) throw Error('no space for a new backup'); return write(...args); };
    assert.throws(()=>require(script).applyVersion(root,'1.2.3'),/lock replacement failed/);
  } finally { fs.renameSync=rename; fs.writeFileSync=write; }
  assert(failed);
  assert.equal(fs.readFileSync(pkg,'utf8'),JSON.stringify(before));
  assert.equal(fs.readFileSync(lock,'utf8'),JSON.stringify({...before,packages:{'':before}}));
  assert.deepEqual(fs.readdirSync(root).sort(),['package-lock.json','package.json']);
  const remove=fs.rmSync, replaceError=Error('lock replacement failed'), cleanupError=Error('cleanup failed');
  try {
    fs.renameSync=(src,dst)=>{ if(dst===lock) throw replaceError; return rename(src,dst); };
    fs.rmSync=(dir,options)=>{ if(path.dirname(dir)===root) throw cleanupError; return remove(dir,options); };
    assert.throws(()=>require(script).applyVersion(root,'1.2.3'),error=>{
      assert(error instanceof AggregateError);
      assert.equal(error.errors[0],replaceError);
      assert.equal(error.errors[1],cleanupError);
      return true;
    });
  } finally { fs.renameSync=rename; fs.rmSync=remove; }
  assert.equal(fs.readFileSync(pkg,'utf8'),JSON.stringify(before));
  assert.equal(fs.readFileSync(lock,'utf8'),JSON.stringify({...before,packages:{'':before}}));
  let backup;
  try {
    fs.renameSync=(src,dst)=>{
      if(dst===lock) throw Error('lock replacement failed');
      if(dst===pkg && path.basename(src)==='original.json'){backup=src;throw Error('restore blocked');}
      return rename(src,dst);
    };
    assert.throws(()=>require(script).applyVersion(root,'1.2.3'),error=>{
      assert(backup && fs.existsSync(backup),'retain the original when rollback is blocked');
      assert(error.message.includes(backup));
      assert.deepEqual(error.errors.map(e=>e.message),['lock replacement failed','restore blocked']);
      return true;
    });
  } finally { fs.renameSync=rename; }
  assert.equal(fs.readFileSync(backup,'utf8'),JSON.stringify(before));
  rename(backup,pkg);
  assert.equal(run().status,0);
  const updated=JSON.parse(fs.readFileSync(lock));
  assert.deepEqual([JSON.parse(fs.readFileSync(pkg)).version,updated.version,updated.packages[''].version],Array(3).fill('1.2.3'));
});

test('remote release validation rejects a separate baseline sharing the candidate hub', t => {
  const fs=require('node:fs'), path=require('node:path');
  const {plan}=require('../scripts/check-remote-release.cjs');
  const dir=fs.mkdtempSync(path.join(require('node:os').tmpdir(),'alpha-shared-hub-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const root=path.join(dir,'candidate'), old=path.join(dir,'released');
  for(const name of ['candidate/src/hub.ts','candidate/remote/package.json','candidate/remote/server.mjs',
    'candidate/remote/hub-test.cjs','candidate/remote/public/index.html','candidate/dist/remote/replay.js',
    'released/package.json','released/web/index.html','released/node_modules/typescript/package.json']) {
    const file=path.join(dir,name);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,'{}');
  }
  fs.symlinkSync(path.join(root,'src'),path.join(old,'src'),'junction');
  assert.throws(()=>plan(root,['--baseline',old]),/separate/);
});

test('only a first release with complete fresh push evidence may reuse CI', async () => {
  const repo='owner/repo', sha='a'.repeat(40), now=Date.now();
  const groups=[['core','desktop-ui'],['kernel (ubuntu-latest)','kernel (macos-latest)','kernel (windows-latest)'],['windows']];
  const check = (patch={}, jobPatch={}, count=1) => {
    let index=0;
    return evidence(repo,sha,async endpoint=>{
      if(endpoint.startsWith('workflows/release.yml'))return {total_count:count,workflow_runs:[{id:9}]};
      const base={status:'completed',conclusion:'success',head_sha:sha};
      if(endpoint.startsWith('runs/')) {
        const jobs=groups[index-1].map(name=>({...base,name,run_id:index,...jobPatch}));
        return {total_count:jobs.length,jobs};
      }
      return {total_count:1,workflow_runs:[{...base,id:++index,path:'.github/'+endpoint.split('/runs')[0],head_repository:{full_name:repo},head_branch:'main',event:'push',run_attempt:1,created_at:new Date(now).toISOString(),...patch}]};
    },'9',now);
  };
  assert.deepEqual(await check(),[1,2,3]);
  for(const patch of [{head_sha:'wrong'},{event:'pull_request'},{conclusion:'failure'},{run_attempt:2},{created_at:'2020-01-01'}])assert.equal(await check(patch),null);
  for(const patch of [{conclusion:'skipped'},{name:'unknown'},{run_id:99}])assert.equal(await check({},patch),null);
  assert.equal(await check({},{},2),null);
});
