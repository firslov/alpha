const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const COS = 'https://legacy-release-0000000000.cos.ap-beijing.myqcloud.com';
const ZIP = 'synthetic zip';
const entry = arch => {
  const name = `asHub-2.0.0-${arch}.zip`;
  return { name, os: 'mac', arch, ext: 'zip', url: `${COS}/${name}`, size: ZIP.length,
    sha256: createHash('sha256').update(ZIP).digest('hex') };
};
const publication = { version: '2.0.0', assets: [entry('arm64'), entry('x64')] };

function install(t, { previous = false, legacy = false, archive = 'alpha.app', failure = '', arch = 'arm64', lookup = '', catalog, http = '404', corrupt = false,
  previousId = 'com.ashub.app', archiveId = 'com.ashub.app', legacyName = 'asHub.app', transitionId } = {}) {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub installer-'));
  t.after(() => fs.rmSync(sandbox, { recursive: true, force: true }));
  const applications = path.join(sandbox, 'Applications');
  const downloads = path.join(sandbox, 'downloads');
  const bin = path.join(sandbox, 'bin');
  const app = path.join(applications, 'alpha.app');
  const oldApp = path.join(applications, legacyName);
  function existing(bundle, marker, id = previousId) {
    fs.mkdirSync(path.join(bundle, 'Contents'), { recursive: true });
    fs.writeFileSync(path.join(bundle, 'old-marker'), marker);
    if (id) fs.writeFileSync(path.join(bundle, 'Contents/Info.plist'), JSON.stringify({ CFBundleIdentifier: id }));
  }
  const events = path.join(sandbox, 'events');
  const transfers = path.join(sandbox, 'transfers');
  const catalogFile = path.join(sandbox, 'catalog');
  for (const dir of [applications, downloads, bin]) fs.mkdirSync(dir);
  for (const f of [events, transfers]) fs.writeFileSync(f, '');
  fs.writeFileSync(catalogFile, JSON.stringify(catalog ?? publication));
  if (transitionId !== undefined) existing(path.join(applications, 'Alpah.app'), 'transition', transitionId);
  if (legacy) existing(oldApp, 'legacy');
  if (previous) existing(app, 'original');

  // The executed script differs only in its fixed destination and xattr path.
  // No system installation command, network, or inherited PATH is used.
  const source = fs.readFileSync(path.join(__dirname, '../install.sh'), 'utf8');
  assert.match(source, /^DEST="\/Applications"$/m);
  assert.match(source, /^\/usr\/bin\/xattr /m);
  const isolated = source.replace(/^DEST="\/Applications"$/m, 'DEST="$TEST_DEST"')
    .replace(/^\/usr\/bin\/xattr /m, 'xattr ');
  assert(!isolated.includes('/Applications'), 'the fixture must not contain a real install path');
  const script = path.join(sandbox, 'install.sh');
  fs.writeFileSync(script, isolated);
  const mock = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  for (const name of ['basename', 'grep', 'head', 'mkdir', 'mktemp', 'rm', 'rmdir', 'sed']) {
    const executable = [`/usr/bin/${name}`, `/bin/${name}`].find(file => fs.existsSync(file));
    assert(executable, `Missing test prerequisite: ${name}`);
    fs.symlinkSync(executable, path.join(bin, name));
  }
  mock('uname', 'case "$1" in -s) echo Darwin ;; -m) echo "$CPU" ;; *) exit 64 ;; esac');
  // Use the real macOS parser on that platform; Ubuntu's core gate runs the
  // transaction with a shim for the same three plutil output types.
  if (process.platform === 'darwin') fs.symlinkSync('/usr/bin/plutil', path.join(bin, 'plutil'));
  else fs.writeFileSync(path.join(bin, 'plutil'), `#!${process.execPath}\n` + `
    const fs = require('node:fs');
    try {
      const [op, key, fmt, check, type, output, to, end, file] = process.argv.slice(2);
      if (op !== '-extract' || fmt !== 'raw' || check !== '-expect' || output !== '-o' || to !== '-' || end !== '--') process.exit(1);
      const v = key.split('.').reduce((obj, prop) => Object.hasOwn(obj, prop) ? obj[prop] : undefined, JSON.parse(fs.readFileSync(file, 'utf8')));
      if (type === 'array' && Array.isArray(v)) console.log(v.length);
      else if (type === 'string' && typeof v === 'string') console.log(v);
      else process.exitCode = 1;
    } catch { process.exitCode = 1; }
  `, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'shasum'), `#!${process.execPath}\n` + `
    const digest = require('node:crypto').createHash('sha256').update(require('node:fs').readFileSync(process.argv[4])).digest('hex');
    console.log(digest + '  ' + process.argv[4]);
  `, { mode: 0o755 });
  mock('curl', `
printf '%s\\n' "$*" >> "$TEST_TRANSFERS"
case "$*" in
  *${COS}/downloads.json)
    until [ "$1" = -o ]; do shift; done
    if [ "$HTTP" = transfer ]; then /bin/cp "$CATALOG" "$2"; printf 200; exit 18; fi
    /bin/cp "$CATALOG" "$2"
    printf '%s' "$HTTP"
    exit 0 ;;
esac
if [ "$1" = -fsSL ]; then
  case "$LOOKUP" in
    partial)
      printf '%s\n' '{"assets":[{"browser_download_url":"https://fixture.invalid/asHub-1.2.3-arm64.zip",'
      echo 'curl: (18) transfer closed with outstanding read data remaining' >&2
      exit 18 ;;
    timeout) echo 'curl: (28) operation timed out' >&2; exit 28 ;;
    empty) printf '%s\n' '{"assets":[]}'; exit 0 ;;
  esac
  printf '%s\n' '{"assets":[{"browser_download_url":"https://fixture.invalid/asHub-1.2.3-arm64.zip"},{"browser_download_url":"https://fixture.invalid/asHub-1.2.3-x64.zip"}]}'
  exit 0
fi
case "$CPU" in arm64) arch=arm64 ;; x86_64) arch=x64 ;; esac
[ "$3" = "https://fixture.invalid/asHub-1.2.3-$arch.zip" ] || [ "$3" = "${COS}/asHub-2.0.0-$arch.zip" ]
[ "$4" = -o ]
case "$5" in "$TMPDIR"/ashub-download.*/ashub.zip) ;; *) exit 42 ;; esac
if [ "$CORRUPT" = yes ]; then printf 'bad bytes' > "$5"; else printf '${ZIP}' > "$5"; fi`);
  mock('unzip', `
[ -s "$2" ] && [ "$3" = -d ]
/bin/mkdir -p "$4/$ARCHIVE_APP/Contents"
printf '{"CFBundleIdentifier":"%s"}' "$ARCHIVE_ID" > "$4/$ARCHIVE_APP/Contents/Info.plist"
printf '%s' "$VERSION_LABEL" > "$4/$ARCHIVE_APP/new-marker"`);
  mock('ditto', `
printf 'ditto:%s\n' "$2" >> "$TEST_EVENTS"
[ -f "$1/new-marker" ]
/bin/mkdir "$2"
if [ "$FAILURE" = copy ]; then
  printf 'partial' > "$2/partial-marker"
  exit 31
fi
/bin/cp -R "$1/Contents" "$2/Contents"
/bin/cp "$1/new-marker" "$2/new-marker"`);
  mock('mv', `
printf 'mv:%s -> %s\n' "$1" "$2" >> "$TEST_EVENTS"
if [ "$2" = "$TEST_DEST/alpha.app" ]; then
  if [ -f "$1/new-marker" ] && [ "$FAILURE" = terminate ]; then kill -TERM "$PPID"; exit 32; fi
  if [ -f "$1/new-marker" ] && [ "$FAILURE" = terminate-after-rename ]; then
    /bin/mv "$@"
    kill -TERM "$PPID"
    exit 0
  fi
  if [ -f "$1/new-marker" ] && [ "$FAILURE" = concurrent ]; then
    code=0
    FAILURE='' VERSION_LABEL='competing version' /bin/bash "$TEST_SCRIPT" > "$TEST_SCRIPT.contender" 2>&1 || code=$?
    printf 'contender:%s\n' "$code" >> "$TEST_EVENTS"
  elif [ -f "$1/new-marker" ] && [ -n "$FAILURE" ]; then exit 32; fi
  if [ -f "$1/old-marker" ] && [ "$FAILURE" = restore ]; then exit 33; fi
fi
exec /bin/mv "$@"`);
  mock('xattr', `
[ "$1" = -dr ] && [ "$2" = com.apple.quarantine ] && [ "$3" = "$TEST_DEST/alpha.app" ]
[ -f "$3/new-marker" ]
printf 'xattr\n' >> "$TEST_EVENTS"`);

  const result = spawnSync('/bin/bash', ['--noprofile', '--norc', script], {
    cwd: sandbox, timeout: 5000, encoding: 'utf8',
    env: { PATH: bin, TMPDIR: downloads, TEST_DEST: applications, TEST_EVENTS: events, TEST_SCRIPT: script,
      VERSION_LABEL: 'new version', ARCHIVE_APP: archive, ARCHIVE_ID: archiveId, FAILURE: failure, CPU: arch, LOOKUP: lookup, HTTP: http,
      TEST_TRANSFERS: transfers, CATALOG: catalogFile, CORRUPT: corrupt ? 'yes' : 'no' },
  });
  assert.ifError(result.error);
  return { ...result, applications, downloads, app, events: fs.readFileSync(events, 'utf8').trim().split('\n'),
    transfers: fs.readFileSync(transfers, 'utf8').trim().split('\n') };
}

function assertClean({ applications, downloads }) {
  assert.deepEqual(fs.readdirSync(applications), ['alpha.app']);
  assert.deepEqual(fs.readdirSync(downloads), []);
}

const needsBash = { skip: process.platform === 'win32' };
test('an unrelated or unidentified app at either destination is never replaced', needsBash, t => {
  for (const legacy of [false, true]) for (const previousId of ['org.example.other', '']) {
    const result = install(t, { previous: !legacy, legacy, previousId });
    const name = legacy ? 'asHub.app' : 'alpha.app';
    assert.notEqual(result.status, 0, `replaced ${name} (${previousId || 'no plist'})`);
    assert.deepEqual(fs.readdirSync(result.applications), [name]);
    assert.equal(fs.readFileSync(path.join(result.applications, name, 'old-marker'), 'utf8'), legacy ? 'legacy' : 'original');
    assert(!result.events.some(e => e.startsWith('mv:') || e === 'xattr'));
  }
});

for (const failure of ['', 'activate', 'terminate']) test(`unrelated Alpah.app does not block asHub migration: ${failure || 'success'}`, needsBash, t => {
  const transitionId = 'org.example.other';
  const result = install(t, { legacy: true, transitionId, failure });
  const other = path.join(result.applications, 'Alpah.app');
  const legacy = path.join(result.applications, 'asHub.app');
  assert.equal(result.status, failure === 'terminate' ? 143 : failure ? 1 : 0, result.stderr);
  assert(result.events.some(event => event.startsWith(`mv:${legacy} -> `)), result.stderr);
  assert(!result.events.some(event => event.includes(other)));
  assert.equal(fs.readFileSync(path.join(other, 'old-marker'), 'utf8'), 'transition');
  assert.equal(JSON.parse(fs.readFileSync(path.join(other, 'Contents/Info.plist'))).CFBundleIdentifier, transitionId);
  assert.deepEqual(fs.readdirSync(result.applications).sort(), ['Alpah.app', failure ? 'asHub.app' : 'alpha.app']);
  assert.deepEqual(fs.readdirSync(result.downloads), []);
  assert.equal(result.events.includes('xattr'), !failure);
  if (failure) assert.equal(fs.readFileSync(path.join(legacy, 'old-marker'), 'utf8'), 'legacy');
  else assert.equal(fs.readFileSync(path.join(result.app, 'new-marker'), 'utf8'), 'new version');
});

test('a wrong bundle in a matching archive cannot displace an existing app', needsBash, t => {
  const result = install(t, { previous: true, archiveId: 'org.example.other' });
  assert.notEqual(result.status, 0);
  assert(!result.events.some(e => e.startsWith('mv:') || e === 'xattr'));
  assert.equal(fs.readFileSync(path.join(result.app, 'old-marker'), 'utf8'), 'original');
  assertClean(result);
});

test('transitional Alpah bundles migrate and roll back under the original name', needsBash, t => {
  const legacyName = 'Alpah.app';
  const upgraded = install(t, { legacy: true, legacyName, archive: legacyName });
  assert.equal(upgraded.status, 0, upgraded.stderr);
  assertClean(upgraded);
  const failed = install(t, { legacy: true, legacyName, failure: 'activate' });
  assert.notEqual(failed.status, 0);
  assert.deepEqual(fs.readdirSync(failed.applications), [legacyName]);
  assert.equal(fs.readFileSync(path.join(failed.applications, legacyName, 'old-marker'), 'utf8'), 'legacy');
});

test('an existing asHub installation upgrades in place from either ZIP layout', needsBash, t => {
  for (const archive of ['asHub.app', 'alpha.app']) {
    const result = install(t, { legacy: true, archive, http: '200' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /alpha installed to .*alpha\.app/);
    assert.equal(fs.readFileSync(path.join(result.app, 'new-marker'), 'utf8'), 'new version');
    assertClean(result);
  }
});

test('failed migration restores the old name and does not touch a separate legacy copy', needsBash, t => {
  for (const failure of ['activate', 'terminate']) {
    const result = install(t, { legacy: true, failure });
    assert.notEqual(result.status, 0);
    assert.deepEqual(fs.readdirSync(result.applications), ['asHub.app']);
    assert.equal(fs.readFileSync(path.join(result.applications, 'asHub.app', 'old-marker'), 'utf8'), 'legacy');
    assert(!result.events.includes('xattr'));
  }
  const result = install(t, { previous: true, legacy: true });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.readFileSync(path.join(result.applications, 'asHub.app', 'old-marker'), 'utf8'), 'legacy');
  assert.deepEqual(fs.readdirSync(result.app).sort(), ['Contents', 'new-marker']);
});

test('the published COS catalog wins over an older GitHub release for either Mac architecture', needsBash, t => {
  for (const arch of ['arm64', 'x86_64']) {
    const result = install(t, { arch, http: '200' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.transfers.length, 2);
    assert(result.transfers[0].endsWith(`${COS}/downloads.json`));
    assert(result.transfers[1].includes(entry(arch === 'arm64' ? 'arm64' : 'x64').url));
    assertClean(result);
  }
});

test('a real 404 before COS cutover can still use the old release source', needsBash, t => {
  const result = install(t, { http: '404' });
  assert.equal(result.status, 0, result.stderr);
  assert(result.transfers[0].endsWith(`${COS}/downloads.json`));
  assert.match(result.transfers[1], /api\.github\.com\/repos\/.+\/releases\/latest/);
  assertClean(result);
});

test('an unavailable, incomplete or ambiguous COS catalog does not downgrade to GitHub', needsBash, t => {
  for (const options of [{ http: '503' }, { http: 'transfer' },
    { http: '200', catalog: { ...publication, assets: [entry('x64')] } },
    { http: '200', catalog: { ...publication, assets: [entry('arm64'), entry('arm64')] } },
    { http: '200', catalog: { ...publication, assets: [{ ...entry('arm64'), url: 'https://fixture.invalid/asHub-2.0.0-arm64.zip' }] } }]) {
    const result = install(t, { previous: true, ...options });
    assert.notEqual(result.status, 0);
    assert.equal(result.transfers.length, 1);
    assert.equal(fs.readFileSync(path.join(result.app, 'old-marker'), 'utf8'), 'original');
    assertClean(result);
  }
});

test('a COS ZIP whose bytes do not match the catalog is never unpacked or installed', needsBash, t => {
  const result = install(t, { previous: true, http: '200', corrupt: true });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /SHA-256 mismatch/);
  assert(!result.events.some(event => event.startsWith('ditto:')));
  assert.equal(fs.readFileSync(path.join(result.app, 'old-marker'), 'utf8'), 'original');
  assertClean(result);
});

test('failed release lookup never upgrades from partial output', needsBash, t => {
  for (const lookup of ['partial', 'timeout']) {
    const result = install(t, { previous: true, lookup });
    assert.notEqual(result.status, 0, `lookup ${lookup} must not install anything`);
    assert.match(result.stderr, /could not fetch the latest alpha release/);
    assert.doesNotMatch(result.stderr, /no arm64 \.zip asset/);
    assert.doesNotMatch(result.stdout, /Downloading/);
    assert.equal(fs.readFileSync(path.join(result.app, 'old-marker'), 'utf8'), 'original');
    assertClean(result);
  }
});

test('a successful lookup without the architecture asset reports the missing asset', needsBash, t => {
  const result = install(t, { previous: true, lookup: 'empty' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /no arm64 \.zip asset found/);
  assert.doesNotMatch(result.stdout, /Downloading/);
  assert.equal(fs.readFileSync(path.join(result.app, 'old-marker'), 'utf8'), 'original');
  assertClean(result);
});

test('a partial ditto failure leaves the existing app untouched', needsBash, t => {
  const result = install(t, { previous: true, failure: 'copy' });
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(path.join(result.app, 'old-marker'), 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(result.app).sort(), ['Contents', 'old-marker']);
  assert.equal(result.events.length, 1);
  assertClean(result);
});

test('replacement installs the staged bundle before clearing quarantine and removes the backup on success', needsBash, t => {
  const result = install(t, { previous: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(result.app).sort(), ['Contents', 'new-marker']);
  const stagedApp = result.events[0].slice('ditto:'.length);
  assert.equal(path.dirname(path.dirname(stagedApp)), result.applications);
  assert.match(result.events[1], /^mv:/);
  assert.equal(result.events[2], `mv:${stagedApp} -> ${result.app}`);
  assert.equal(result.events[3], 'xattr');
  assertClean(result);
});

test('Intel first install publishes the staged app without a backup', needsBash, t => {
  const result = install(t, { arch: 'x86_64' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(fs.readdirSync(result.app).sort(), ['Contents', 'new-marker']);
  const stagedApp = result.events[0].slice('ditto:'.length);
  assert.notEqual(stagedApp, result.app);
  assert.deepEqual(result.events.slice(1), [`mv:${stagedApp} -> ${result.app}`, 'xattr']);
  assertClean(result);
});

test('a concurrent installer cannot publish inside or replace the app during activation', needsBash, t => {
  const result = install(t, { failure: 'concurrent' });
  assert.equal(result.status, 0, result.stderr);
  assert(result.events.includes('contender:1'), result.events.join('\n'));
  assert.deepEqual(fs.readdirSync(result.app).sort(), ['Contents', 'new-marker']);
  assert.equal(fs.readFileSync(path.join(result.app, 'new-marker'), 'utf8'), 'new version');
  assertClean(result);
});

test('a failed rename of the staged bundle restores the previous install', needsBash, t => {
  const result = install(t, { previous: true, failure: 'activate' });
  assert.notEqual(result.status, 0);
  assert.equal(fs.readFileSync(path.join(result.app, 'old-marker'), 'utf8'), 'original');
  assert(!result.events.includes('xattr'));
  assertClean(result);
});

test('SIGTERM during the switch still restores the previous install', needsBash, t => {
  const result = install(t, { previous: true, failure: 'terminate' });
  assert.equal(result.status, 143, result.stderr);
  assert.equal(fs.readFileSync(path.join(result.app, 'old-marker'), 'utf8'), 'original');
  assert(!result.events.includes('xattr'));
  assertClean(result);
});

test('SIGTERM immediately after activation keeps the new install and preserves signal status', needsBash, t => {
  for (const previous of [false, true]) {
    const result = install(t, { previous, failure: 'terminate-after-rename' });
    assert.equal(result.status, 143, result.stderr);
    assert.deepEqual(fs.readdirSync(result.app).sort(), ['Contents', 'new-marker']);
    assert(result.events.includes('xattr'), 'an activated install must be finalized');
    assert.doesNotMatch(result.stderr, /could not restore/);
    assertClean(result);
  }
});

test('if rollback also fails, the only good copy is retained and its path is reported', needsBash, t => {
  const result = install(t, { previous: true, failure: 'restore' });
  assert.notEqual(result.status, 0);
  assert(!fs.existsSync(result.app));
  assert(!result.events.includes('xattr'));
  const [stash, ...others] = fs.readdirSync(result.applications);
  assert(stash && others.length === 0);
  const staging = path.join(result.applications, stash);
  const backup = fs.readdirSync(staging).map(name => path.join(staging, name))
    .find(dir => fs.existsSync(path.join(dir, 'old-marker')));
  assert(backup, 'previous app backup must not be cleaned');
  assert.equal(fs.readFileSync(path.join(backup, 'old-marker'), 'utf8'), 'original');
  assert(result.stderr.includes(backup), `backup path missing from diagnostic: ${result.stderr}`);
  assert.deepEqual(fs.readdirSync(result.downloads), []);
});
