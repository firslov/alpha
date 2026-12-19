// Include Windows ripgrep binaries when packaging on any host, without Bash.
const fs=require('node:fs'), path=require('node:path'), os=require('node:os');
const {execFileSync}=require('node:child_process');
const root=path.resolve(__dirname,'..');
const pkg=JSON.parse(fs.readFileSync(path.join(root,'package.json'),'utf8'));
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'ashub-win-pack-'));
try {
 for(const name of ['@vscode/ripgrep-win32-x64','@vscode/ripgrep-win32-arm64']) {
  const dest=path.join(root,'node_modules',name);
  if(fs.existsSync(path.join(dest,'bin','rg.exe')))continue;
  const spec=name+'@'+pkg.optionalDependencies[name];
  const npm=process.env.npm_execpath;
  const args=['pack',spec,'--json','--ignore-scripts'];
  const output=npm?execFileSync(process.execPath,[npm,...args],{cwd:temp,encoding:'utf8'}):execFileSync(process.platform==='win32'?'npm.cmd':'npm',args,{cwd:temp,encoding:'utf8',shell:process.platform==='win32'});
  const packed=JSON.parse(output);
  const archive=(Array.isArray(packed)?packed[0]:packed?.[name])?.filename;
  if(typeof archive!=='string'||!archive.endsWith('.tgz')||archive!==path.basename(archive))throw Error('Invalid npm archive name');
  const entry=require('../package-lock.json').packages['node_modules/'+name];
  const integrity='sha512-'+require('node:crypto').createHash('sha512').update(fs.readFileSync(path.join(temp,archive))).digest('base64');
  if(entry?.integrity!==integrity)throw Error(`Integrity mismatch for ${name}`);
  const extract=fs.mkdtempSync(path.join(temp,'extract-'));
  // GNU tar interprets a drive letter in the archive path as a remote host.
  execFileSync('tar',['-xzf',archive,'-C',path.basename(extract)],{cwd:temp});
  if(!fs.existsSync(path.join(extract,'package','bin','rg.exe')))throw Error('Missing Windows ripgrep binary');
  fs.mkdirSync(dest,{recursive:true});fs.cpSync(path.join(extract,'package'),dest,{recursive:true});
  console.log('[pre-dist-win] '+spec+' ready');
 }
} finally {fs.rmSync(temp,{recursive:true,force:true});}
