import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopSettingsResource } from '../dist/configuration.js';
import { installedApplications } from '../dist/applications.js';

test('system Finder is discoverable both automatically and by selection', {skip:process.platform!=='darwin'}, async()=>{
  const signal = new AbortController().signal;
  for (const apps of [await installedApplications(signal), await installedApplications(signal,[],['/System/Library/CoreServices/Finder.app'])])
    assert.equal(apps.filter(app=>app.value==='com.apple.finder').length,1);
});
import { writeDesktopSettings,rememberDesktopGrant,readDesktopState } from '../dist/settings.js';

test('long app identifiers and approvals fit the resource limit without dropping selected apps',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'alpha-catalog-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const file=join(dir,'settings.json'),id=i=>`org.test.${i}`.padEnd(200,'x');
  const allowedApps=Array.from({length:100},(_,i)=>id(i));
  writeDesktopSettings(file,{enabled:true,allowedApps},'initial');
  const {revision}=readDesktopState(file);
  for(const value of allowedApps)rememberDesktopGrant(file,value,revision);
  const apps=Array.from({length:384},(_,i)=>({value:id(i+90),label:'🧪'.repeat(90),detail:id(i+90)}));
  const view=await desktopSettingsResource(file,new AbortController().signal,async()=>apps).view({locale:'en'});
  const field=view.form.fields[0],ids=new Set(field.options.map(o=>o.value));
  assert(JSON.stringify(view).length<=250000);assert.equal(view.rows.length,100);
  assert.deepEqual(field.value.split('\n'),allowedApps);assert(allowedApps.every(id=>ids.has(id)));
  assert(ids.has(apps[0].value));
});

test('refresh preserves the host envelope and never authorizes missing candidates', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'alpha-refresh-'));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const file = join(dir,'settings.json');
  const apps = Array.from({length:320},(_,i)=>({value:`org.test.app${i}`,label:'App '+i,icon:'x'.repeat(6000)}));
  apps.push({value:'com.apple.Safari', label:'Safari',icon:'test-icon'});
  let scans=0;
  const resource=desktopSettingsResource(file,new AbortController().signal,async()=>++scans===1?apps:[]);
  const initial=await resource.view();
  assert.ok(JSON.stringify(initial).length<=250000);
  assert.equal(initial.form.fields[0].options.at(-1).icon,'test-icon');
  const pending=await resource.prepare('save',{...initial.form.values,allowedApps:'com.apple.Safari',captureBackend:'legacy'});
  const refreshed=await (await resource.prepare('refresh-apps',{})).execute();
  assert.equal(refreshed.form.fields[0].options.length,0);
  await assert.rejects(pending.execute(),/应用|app/i);
  await assert.rejects(resource.prepare('save',{...refreshed.form.values,allowedApps:'com.apple.Safari',captureBackend:'legacy'}));
  assert.equal(existsSync(file),false);
});
