// Offline package acceptance. Reuses an already prepared runtime read-only;
// never starts desktop control, captures a screen or opens WeChat.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { PluginInstaller } from '../dist/plugin-installer.js';
import { bundledPluginId, pinManagedPlugins, pluginCatalog, setPluginEnabled } from '../dist/plugins.js';
const [archives, runtimeSource] = process.argv.slice(2);
if (!archives || !runtimeSource) throw Error('Usage: node tests/plugin-install-packages.mjs <archive-directory> <prepared-desktop-runtime>');
assert(fs.existsSync(path.join(runtimeSource, '.complete')), 'An already installed runtime is required; this test must not download one');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-package-install-'));
const file = path.join(home, 'settings.json'), installer = new PluginInstaller(file);
const wait = async id => {
 for(let n=0;n<1500;n++){const j=installer.status(id);if(j.state!=='running')return j;await new Promise(r=>setTimeout(r,20));}throw Error('Installation timed out');
};
try {
 const revision=path.basename(runtimeSource),runtimes=path.join(home,'desktop-control/runtimes');fs.mkdirSync(runtimes,{recursive:true});fs.symlinkSync(runtimeSource,path.join(runtimes,revision),'dir');
 const read = name => fs.readFileSync(path.join(archives,name+'.zip'));
 const wechatZip=read('ashub-wechat-0.2.3');
 const blocked=await installer.preview(wechatZip);assert(!blocked.canInstall);installer.discard(blocked.token);
 fs.writeFileSync(file,JSON.stringify({test:'preserve'}));
 pinManagedPlugins(file);
 async function install(archive) {
  const preview=await installer.preview(archive);assert(preview.canInstall,JSON.stringify(preview.checks));
  const done=await wait(installer.confirm(preview.token).id);assert.equal(done.state,'succeeded',done.error);
  assert.equal(installer.confirm(preview.token).state,'succeeded');installer.discard(preview.token);
 }
 const {version}=JSON.parse(fs.readFileSync(new URL('../examples/extensions/desktop-control/package.json',import.meta.url)));
 await install(read('ashub-desktop-control-'+version));
 // The ZIP inherits the disabled bundle's switch. Enable discovery for WeChat without starting the service.
 const desktop=pluginCatalog(file).find(p=>p.packageName==='ashub-desktop-control'&&!p.bundled);
 assert(desktop && !desktop.enabled && !desktop.compatibilityError);
 setPluginEnabled(file,desktop.id,true);
 await install(wechatZip);
 const settings=JSON.parse(fs.readFileSync(file));assert.equal(settings.test,'preserve');assert.equal(settings['desktop-control'],undefined);assert.equal(settings.wechat.mode,'read-only');assert.equal(settings.wechat.enabled,false);
 const catalog=pluginCatalog(file), project=catalog.find(p=>p.manifest?.id==='ashub-project-management');
 assert(project?.bundled && project.appManaged && project.enabled && !project.compatibilityError);
 assert.equal(project.id,bundledPluginId(project.manifest.id));
 const plugins=catalog.filter(p=>!p.bundled);assert.equal(plugins.length,2);
 const wechat=plugins.find(p=>p.packageName==='ashub-wechat');
 assert(wechat?.name==='微信' && wechat.configNamespaces.includes('wechat') && !wechat.compatibilityError);
 for(const [id,marker] of [['ashub-desktop-control','.ashub-desktop-control'],['ashub-wechat','.ashub-wechat']])assert(fs.existsSync(path.join(home,'extensions',id,marker)));
 installer.uninstall(wechat.id);
 assert(!fs.existsSync(path.join(home,'extensions','ashub-wechat')));
 console.log('PASS two release ZIPs: prerequisite gating, actual setup scripts, prepared Python/OCR imports, safe defaults, plugin discovery, duplicate confirmation and WeChat removal');
} finally {await installer.close();fs.rmSync(home,{recursive:true,force:true});}
