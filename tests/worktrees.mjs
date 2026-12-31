import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {createIsolatedWorkspace,workspaceInfo} from '../dist/worktrees.js';

test('isolated worktrees keep the source dirty files intact and use a different branch/root',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ashub-worktree-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const repo=path.join(dir,'repo'),outputs=path.join(dir,'isolated');await fs.mkdir(repo);
 await fs.writeFile(path.join(dir,'empty.gitconfig'),'');
 const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:path.join(dir,'empty.gitconfig'),GIT_CONFIG_NOSYSTEM:'1'}}).trim();
 git('init','-q');git('config','user.name','Test');git('config','user.email','test@example.invalid');
 await fs.mkdir(path.join(repo,'src'));await fs.writeFile(path.join(repo,'src','file.txt'),'committed');
 git('add','.');git('commit','-qm','Initial');
 const branch=git('branch','--show-current');await fs.writeFile(path.join(repo,'src','file.txt'),'uncommitted');
 await fs.writeFile(path.join(repo,'untracked.txt'),'local');
 const isolated=await createIsolatedWorkspace(path.join(repo,'src'),outputs);
 assert.equal(await fs.readFile(path.join(isolated.cwd,'file.txt'),'utf8'),'committed');
 assert.equal(await fs.readFile(path.join(repo,'src','file.txt'),'utf8'),'uncommitted');
 await assert.rejects(fs.stat(path.join(isolated.root,'untracked.txt')));
 assert.equal(git('branch','--show-current'),branch);assert.match(isolated.branch,/^ashub\//);
 const source=await workspaceInfo(repo),target=await workspaceInfo(isolated.cwd);
 assert.notEqual(source.root,target.root);assert.equal(target.branch,isolated.branch);
 const other=await createIsolatedWorkspace(repo,outputs);assert.notEqual(other.root,isolated.root);
 await assert.rejects(createIsolatedWorkspace(dir,outputs));
});

test('explicit candidate is scoped to the nested project, versioned, and leaves source index untouched',async t=>{
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'alpha-worktree-candidate-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const repo=path.join(dir,'repo'), project=path.join(repo,'sub'), outputs=path.join(dir,'checkouts');
 await fs.mkdir(project,{recursive:true});
 const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8'}).trim();
 git('init','-q');git('config','user.name','Test');git('config','user.email','test@example.invalid');
 const write=(name,text)=>fs.writeFile(path.join(project,name),text);
 await write('tracked.txt','head');await write('deleted','old');await write('other','base');await write('.gitignore','secrets\n');
 git('add','.');git('commit','-qm','base');
 await write('tracked.txt','staged');git('add','.');await write('tracked.txt','edited');
 await write('other','not-selected');await write('secrets','ignored');await write('.env','ignored');
 await fs.unlink(path.join(project,'deleted'));await fs.mkdir(path.join(project,'new'));
 await write('new/示例 file.txt','new');
 const create=paths=>createIsolatedWorkspace(project,outputs,paths);
 for(const names of [['../other'],['secrets'],['.env'],['.git/config'],['new'],['missing'],['tracked.txt','tracked.txt'],['*'],['a\\b']])
   await assert.rejects(create(names));
 if(process.platform!=='win32') {
   await fs.symlink(dir,path.join(project,'link'));
   await assert.rejects(create(['link/repo/sub/other']));
 }
 const registered=()=>git('worktree','list','--porcelain')+'\n'+git('branch','--list');
 const previous=registered();
 await assert.rejects(createIsolatedWorkspace(path.join(project,'new'),outputs,['示例 file.txt']),/missing or redirected/);
 assert.equal(registered(),previous,'unsupported candidate root should not create a branch or checkout');
 const paths=['tracked.txt','new/示例 file.txt','deleted'];
 const before=git('status','--porcelain');
 const candidate=await create(paths);
 assert.equal(await fs.readFile(path.join(candidate.cwd,'tracked.txt'),'utf8'),'edited');
 assert.equal(await fs.readFile(path.join(candidate.cwd,'other'),'utf8'),'base');
 assert.equal(await fs.readFile(path.join(candidate.cwd,'new/示例 file.txt'),'utf8'),'new');
 await assert.rejects(fs.stat(path.join(candidate.cwd,'deleted')));
 assert.equal(git('status','--porcelain'),before);
 assert.equal(git('show',':sub/tracked.txt'),'staged');
 assert.equal((await create([...paths].reverse())).candidate.digest,candidate.candidate.digest);
 await write('tracked.txt','changed');
 assert.notEqual((await create(paths)).candidate.digest,candidate.candidate.digest);
 // A sparse/skip-worktree absence is not a deletion, unlike a staged removal.
 git('update-index','--skip-worktree','sub/other');
 await fs.unlink(path.join(project,'other'));
 assert.equal(git('status','--porcelain','--','sub/other'),'');
 await assert.rejects(create(['other']),/not a deletion|not checked out/i);
 git('add','-u','--','sub/deleted');
 assert.equal((await create(['deleted'])).candidate.files[0].sha256,null);
});

if (process.platform !== 'win32') test('workspace discovery and checkout tolerate an unlaunchable first Git', async t => {
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'alpha-git-path-'));
 const original=process.env.PATH;
 t.after(async()=>{process.env.PATH=original;await fs.rm(dir,{recursive:true,force:true});});
 const repo=path.join(dir,'repo');await fs.mkdir(repo);
 const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_NOSYSTEM:'1'}}).trim();
 git('init','-q');git('-c','user.name=Test','-c','user.email=test@example.invalid','commit','--allow-empty','-qm','base');
 const branch=git('branch','--show-current');
 await fs.writeFile(path.join(dir,'git'),'#!/missing/interpreter\n',{mode:0o755});
 process.env.PATH=dir+path.delimiter+original;
 assert.equal((await workspaceInfo(repo)).branch,branch);
 const checkout=await createIsolatedWorkspace(repo,path.join(dir,'worktrees'));
 assert.equal((await workspaceInfo(checkout.cwd)).branch,checkout.branch);
});

test('a committed symlink must not select a working directory outside the isolated checkout',async t=>{
 if(process.platform==='win32') return t.skip('POSIX symlink fixture');
 const dir=await fs.mkdtemp(path.join(os.tmpdir(),'ashub-worktree-link-'));
 t.after(()=>fs.rm(dir,{recursive:true,force:true}));
 const repo=path.join(dir,'repo'),external=path.join(dir,'external');
 await fs.mkdir(repo);await fs.mkdir(external);
 await fs.writeFile(path.join(dir,'empty.gitconfig'),'');
 const git=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:path.join(dir,'empty.gitconfig'),GIT_CONFIG_NOSYSTEM:'1'}}).trim();
 git('init','-q');git('config','user.name','Test');git('config','user.email','test@example.invalid');
 await fs.symlink(external,path.join(repo,'src'));git('add','.');git('commit','-qm','Directory link');
 // The source has an uncommitted replacement directory, but HEAD still has a link.
 await fs.unlink(path.join(repo,'src'));await fs.mkdir(path.join(repo,'src'));
 const isolated=await createIsolatedWorkspace(path.join(repo,'src'),path.join(dir,'worktrees'));
 assert.equal(await fs.realpath(isolated.cwd),await fs.realpath(isolated.root),'must fall back to the checkout root');
});
