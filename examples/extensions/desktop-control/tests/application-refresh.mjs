import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { desktopSettingsResource } from '../dist/configuration.js';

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
  const refreshed=await (await resource.prepare('refresh-apps',{})).execute();
  assert.equal(refreshed.form.fields[0].options.length,0);
  await assert.rejects(resource.prepare('save',{...refreshed.form.values,allowedApps:'com.apple.Safari',captureBackend:'legacy'}));
  assert.equal(existsSync(file),false);
});
