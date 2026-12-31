import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { installedApplications } from '../examples/extensions/desktop-control/dist/applications.js';

const dir = (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ashub-app-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
};
function bundle(directory, name, id, extra = '') {
  const contents = path.join(directory, `${name}.app`, 'Contents');
  mkdirSync(contents, { recursive: true });
  const plist = path.join(contents, 'Info.plist');
  writeFileSync(plist, `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string>${extra}</dict></plist>`);
  return plist;
}
test('the desktop catalog reads valid binary and XML plists with non-JSON properties', { skip: process.platform !== 'darwin' }, async t => {
  const root = dir(t);
  const mixed = '<key>BuildDate</key><date>2025-01-02T03:04:05Z</date><key>BuildData</key><data>AAEC</data>';
  bundle(root, 'XML example', 'org.example.XML', mixed);
  // The raw base64 representation of a data field can equal the APPL string.
  bundle(root, 'Wrong type', 'org.example.Data', mixed + '<key>CFBundlePackageType</key><data>APPL</data>');
  const binary = bundle(path.join(root, 'Utilities'), 'Binary example', 'org.example.Binary', mixed + '<key>CFBundlePackageType</key><string>APPL</string>');
  execFileSync('/usr/bin/plutil', ['-convert', 'binary1', '--', binary]);
  const apps = await installedApplications(new AbortController().signal, [root]);
  assert.deepEqual(apps.map(({value, label}) => [value, label]), [['org.example.Binary', 'Binary example'], ['org.example.XML', 'XML example']]);
});

test('the desktop catalog deduplicates by ID, rejects non-app packages and avoids linked metadata', { skip: process.platform !== 'darwin' }, async t => {
  const root = dir(t), first = path.join(root, 'user'), second = path.join(root, 'system');
  bundle(first, 'Local copy', 'org.example.Duplicate', '<key>CFBundleDisplayName</key><string>Friendly name</string>');
  const original = bundle(path.join(root, 'outside'), 'Unlisted', 'org.example.Outside');
  bundle(second, 'System copy', 'org.example.Duplicate');
  bundle(second, 'Framework', 'org.example.NotAnApp', '<key>CFBundlePackageType</key><string>FMWK</string>');
  const symlink = bundle(second, 'Redirected', 'org.example.Redirected');
  rmSync(symlink); symlinkSync(original, symlink);
  const apps = await installedApplications(new AbortController().signal, [first, second]);
  assert.deepEqual(apps, [{ value: 'org.example.Duplicate', label: 'Friendly name', detail: 'org.example.Duplicate' }]);
});

test('one busy application directory does not hide apps at other roots', { skip: process.platform !== 'darwin' }, async t => {
  const root = dir(t), user = path.join(root, 'user'), system = path.join(root, 'system');
  for (let i = 0; i < 40; i++) mkdirSync(path.join(user, `Group ${i}`), { recursive: true });
  for (let i = 0; i < 320; i++) mkdirSync(path.join(user, `Placeholder ${i}.app`));
  bundle(user, 'Local app', 'org.example.Local');
  bundle(system, 'System app', 'org.example.System');
  bundle(path.join(system, 'Utilities'), 'System tool', 'org.example.Tool');
  const apps = await installedApplications(new AbortController().signal, [user, system]);
  assert.deepEqual(apps.map(app => app.value), ['org.example.Local', 'org.example.System', 'org.example.Tool']);
});
