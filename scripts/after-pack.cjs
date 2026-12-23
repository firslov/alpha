const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const {execFileSync} = require('node:child_process');

module.exports = async function afterPack(context) {
  const platform = context.electronPlatformName;
  if (platform === 'darwin') return require('./mac-ripgrep.cjs').afterPack(context);
  if (!['linux','win32'].includes(platform)) return;
  const arch = ({1:'x64',3:'arm64'})[context.arch];
  if (!arch) throw Error(`Unsupported ripgrep architecture: ${context.arch}`);
  const root = fs.realpathSync(path.join(context.appOutDir,'resources','app'));
  const inside = file => {
    const real = fs.realpathSync(file);
    if (!real.startsWith(root + path.sep)) throw Error('ripgrep resolved outside packaged app');
    return real;
  };
  const entry = inside(createRequire(path.join(root,'package.json')).resolve('@vscode/ripgrep'));
  const name = `@vscode/ripgrep-${platform}-${arch}`;
  const binary = inside(createRequire(entry).resolve(`${name}/bin/${platform === 'win32' ? 'rg.exe' : 'rg'}`));
  const manifest = file => JSON.parse(fs.readFileSync(inside(path.join(path.dirname(file),'../package.json')), 'utf8'));
  const pkg = manifest(binary);
  if (pkg.name !== name || !pkg.version || pkg.version !== manifest(entry).optionalDependencies?.[name]) throw Error(`Incorrect packaged ${name}`);
  if (!fs.statSync(binary).size) throw Error(`Empty ${name}`);
  if (platform === 'linux') fs.accessSync(binary, fs.constants.X_OK);
  if (platform === process.platform && arch === process.arch) {
    const output = execFileSync(binary,['--version'],{timeout:10000,encoding:'utf8',windowsHide:true});
    if (!/^ripgrep \d+\./.test(output)) throw Error(`Invalid ${name} executable`);
  }
  console.log(`[ripgrep] packaged ${platform}-${arch} verified`);
};
