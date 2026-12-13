const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');
const { validateVersion, applyVersion } = require('../scripts/release-version.cjs');
const { plan } = require('../scripts/check-remote-release.cjs');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const workflow = name => yaml.load(read(`.github/workflows/${name}.yml`));
const needs = job => Array.isArray(job.needs) ? job.needs : job.needs ? [job.needs] : [];
function ancestors(jobs, name, result = new Set(), active = new Set()) {
  assert(jobs[name], `Missing job ${name}`);
  assert(!active.has(name), `Job dependency cycle at ${name}`);
  active.add(name);
  for (const dependency of needs(jobs[name])) {
    result.add(dependency); ancestors(jobs, dependency, result, active);
  }
  active.delete(name);
  return result;
}

function temporary(t, label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `alpha-${label}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('alpha uses its own CLI, installed identity, artifacts and update feed', () => {
  const build = yaml.load(read('electron-builder.yml'));
  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.name, 'alpha');
  assert.equal(pkg.bin.alpha, './bin/alpha.js');
  assert.equal(build.appId, 'world.aihao.alpha');
  assert.equal(build.productName, 'alpha');
  assert.equal(build.nsis.shortcutName, build.productName);
  assert.equal(build.mac.artifactName, 'alpha-${version}-${arch}.${ext}');
  assert.equal(build.win.artifactName, 'alpha-Setup-${version}.${ext}');
  assert.equal(build.linux.artifactName, 'alpha-${version}.${ext}');
  assert.equal(build.publish.provider, 'generic');
  assert.equal(build.publish.url, 'https://alpha.aihao.world/updates/');
  assert(read('.github/workflows/windows-compat.yml').includes(`release/win-unpacked/${build.productName}.exe`));
});

test('all published releases and artifact builds require the shared verification gates', () => {
  const release = workflow('release'), artifacts = workflow('build');
  for (const [name, document, target] of [['release', release, 'release'], ['build', artifacts, 'build-mac'], ['build', artifacts, 'build-win'], ['build', artifacts, 'build-linux']]) {
    const dependencies = ancestors(document.jobs, target);
    for (const gate of ['core-checks', 'kernel-compat', 'windows-compat']) {
      assert(dependencies.has(gate), `${name}/${target} must wait for ${gate}`);
      assert.equal(document.jobs[gate].uses, `./.github/workflows/${gate}.yml`);
    }
  }
  assert.equal(release.concurrency['cancel-in-progress'], false);
  assert.equal(release.concurrency.group, 'alpha-release');
  assert.equal(release.permissions.contents, 'read');
  assert.equal(release.jobs.tag.permissions.contents, 'write');
  assert.equal(artifacts.permissions.contents, 'read');
  assert(!Object.values(artifacts.jobs).some(job => (job.steps || []).some(step => /action-gh-release|gh release|releases\//.test(JSON.stringify(step)))), 'artifact workflow must not publish');
});

test('build callers place the complete macOS kernel and desktop gates on one runner', () => {
  for (const name of ['release', 'build']) {
    const { jobs } = workflow(name);
    assert.equal(jobs['core-checks'].with.macos_kernel, true);
    assert.equal(jobs['kernel-compat'].with.macos_via_desktop, true);
    assert.equal(jobs['core-checks'].with.ref, jobs['kernel-compat'].with.ref);
    assert.equal(jobs['core-checks'].with.version, jobs['kernel-compat'].with.version);
  }
  const core = workflow('core-checks'), compat = workflow('kernel-compat');
  // Standalone push/PR checks, including their existing status names, stay the same.
  assert.deepEqual(core.on.workflow_call.inputs.macos_kernel.default, false);
  assert.deepEqual(compat.on.workflow_call.inputs.macos_via_desktop.default, false);
  const matrix = compat.jobs.kernel.strategy.matrix.os;
  const condition = matrix.match(/inputs\.macos_via_desktop && '([^']+)' \|\| '([^']+)'/);
  assert(condition);
  assert.deepEqual(JSON.parse(condition[1]), ['windows-latest', 'ubuntu-latest']);
  assert.deepEqual(JSON.parse(condition[2]), ['macos-latest', 'windows-latest', 'ubuntu-latest']);
  const desktop = core.jobs['desktop-ui'];
  assert.equal(desktop['runs-on'], 'macos-latest');
  assert.equal(desktop['timeout-minutes'], '${{ inputs.macos_kernel && 40 || 20 }}');
  const merged = desktop.steps.find(step => step.name === 'Run macOS kernel compatibility checks');
  assert.equal(merged.if, 'inputs.macos_kernel');
  assert.equal(merged.shell, 'bash');
  assert(!merged['continue-on-error'] && !desktop['continue-on-error']);
  assert.deepEqual(merged.run.trim().split('\n'), compat.jobs.kernel.steps.map(step => step.run)
    .filter(command => command && command !== 'node scripts/release-version.cjs' && command !== 'npm ci'));
  const first = command => desktop.steps.findIndex(step => step.run === command);
  const gate = desktop.steps.indexOf(merged);
  assert(first('node scripts/release-version.cjs') < first('npm ci') && first('npm ci') < gate);
  assert(gate < first('npm run test:architecture:ui'));
});

test('validation, tagging and artifact packaging use the same immutable source and version', () => {
  const { jobs } = workflow('release');
  for (const gate of ['core-checks', 'kernel-compat', 'windows-compat']) {
    assert.equal(jobs[gate].with.ref, '${{ needs.prepare.outputs.source }}');
    assert.equal(jobs[gate].with.version, '${{ inputs.version }}');
  }
  assert.equal(jobs.tag.steps.find(s => s.uses === 'actions/checkout@v4').with.ref, '${{ needs.prepare.outputs.source }}');
  const checkouts = jobs.build.steps.filter(s => s.uses === 'actions/checkout@v4');
  assert.equal(checkouts[0].with.ref, '${{ needs.tag.outputs.commit }}');
  assert.equal(checkouts[1].with.ref, '${{ github.workflow_sha }}');
  assert(checkouts.every(s => s.with['persist-credentials'] === false));
  assert(jobs.tag.steps.some(s => s.run === 'node scripts/release-version.cjs'));
  assert(jobs.build.steps.some(s => s.run?.includes('electron-builder') && s.run.endsWith('--publish never')));
  const stage = jobs.build.steps.find(s => s.run?.includes('cos-release.py stage'));
  assert.equal(stage.env.RELEASE_COMMIT, '${{ needs.tag.outputs.commit }}');
  assert.equal(stage.env.RELEASE_RUN_ID, '${{ github.run_id }}');
  assert.equal(stage.env.RELEASE_VERSION, '${{ inputs.version }}');
  const artifact = jobs.build.steps.find(s => s.uses === 'actions/upload-artifact@v4');
  assert.equal(artifact.with.name, 'cos-${{ matrix.target }}');
  assert.equal(artifact.with.path, 'cos-stage/');
  assert(!artifact.with.overwrite);
  const tagScript = jobs.tag.steps.find(s => s.id === 'commit').run;
  assert.match(tagScript, /git push --atomic origin HEAD:refs\/heads\/main/);
  assert.doesNotMatch(tagScript, /git (?:pull|merge|rebase)\b|git (?:tag|push).*?(?:--force|-f\b)/);
  for (const name of ['core-checks', 'kernel-compat', 'windows-compat']) {
    for (const job of Object.values(workflow(name).jobs)) {
      assert.equal(job.steps.find(s => s.uses === 'actions/checkout@v4').with.ref, '${{ inputs.ref || github.sha }}');
      assert(job.steps.some(s => s.run === 'node scripts/release-version.cjs'));
    }
  }
  assert.match(read('.github/workflows/release-on-tag.yml'), /-f "source_sha=\$\{source_sha\}"/);
  assert.doesNotMatch(read('.github/workflows/release.yml'), /run: \|[\s\S]*?git (?:tag|commit)[^\n]*\$\{\{ inputs\.version/);
});

test('default builds skip tagging and publishing but stage the validated version without COS credentials', () => {
  const release = workflow('release'), { jobs } = release;
  const input = release.on.workflow_dispatch.inputs.publish_to_cos;
  assert.equal(input.type, 'boolean');
  assert.equal(input.default, false);
  assert.equal(jobs.tag.steps.find(s => s.id === 'commit').if, 'inputs.publish_to_cos');
  assert.equal(jobs.tag.outputs.commit, '${{ steps.commit.outputs.sha || needs.prepare.outputs.source }}');
  const steps = jobs.build.steps;
  const version = steps.find(s => s.run === 'node scripts/release-version.cjs');
  assert.equal(version.if, '${{ !inputs.publish_to_cos }}');
  assert.equal(version.env.ALPHA_RELEASE_VERSION, '${{ inputs.version }}');
  assert(steps.indexOf(version) < steps.findIndex(s => s.run === 'npm ci'));
  const { release: publish, ...preparation } = jobs;
  assert.equal(publish.if, 'inputs.publish_to_cos');
  assert.deepEqual(needs(publish).sort(), ['build', 'tag']);
  assert.equal(publish.with.run_id, '${{ github.run_id }}');
  assert.equal(publish.with.source_commit, '${{ needs.tag.outputs.commit }}');
  assert.doesNotMatch(JSON.stringify(preparation), /COS_SECRET|publish-cos\.yml|always\(\)|continue-on-error/);
  for (const job of Object.values(preparation)) {
    assert.doesNotMatch(job.if || '', /publish_to_cos/);
    for (const step of job.steps || []) {
      if (step.id !== 'commit' && step !== version) assert.doesNotMatch(step.if || '', /publish_to_cos/);
    }
  }
  const staged = ancestors(jobs, 'build');
  for (const gate of ['core-checks', 'kernel-compat', 'windows-compat', 'tag']) assert(staged.has(gate));
});

test('both COS publication entry points use the same read-only workflow and only original run artifacts', () => {
  const release = workflow('release'), resume = workflow('sync-cos'), publication = workflow('publish-cos');
  assert.deepEqual(release.concurrency, resume.concurrency);
  assert.deepEqual(Object.keys(resume.on), ['workflow_dispatch']);
  assert.equal(resume.on.workflow_dispatch.inputs.run_id.required, true);
  assert.deepEqual(workflow('release-on-tag').on.push.tags, ['v*']);
  const first = release.jobs.release, retry = resume.jobs.sync;
  assert.equal(first.uses, './.github/workflows/publish-cos.yml');
  assert.equal(retry.uses, first.uses);
  assert.equal(first.with.version, '${{ inputs.version }}');
  assert.equal(first.with.run_id, '${{ github.run_id }}');
  assert.equal(first.with.source_commit, '${{ needs.tag.outputs.commit }}');
  assert.equal(retry.with.run_id, '${{ inputs.run_id }}');
  assert.deepEqual(first.permissions, { contents: 'read', actions: 'read' });
  assert.deepEqual(resume.permissions, first.permissions);
  const { steps, permissions } = publication.jobs.publish;
  assert.deepEqual(permissions, first.permissions);
  assert.equal(steps[0].id, 'binding');
  assert.match(steps[0].run, /refusing to publish mismatched artifacts/);
  const download = steps.find(s => s.uses === 'actions/download-artifact@v4');
  assert.equal(download.with['run-id'], '${{ inputs.run_id }}');
  assert.equal(download.with.pattern, 'cos-*');
  assert(!download.with['merge-multiple']);
  for (const key of ['ALPHA_COS_SECRET_ID', 'ALPHA_COS_SECRET_KEY']) {
    const secret = '${{ secrets.' + key + ' }}';
    assert.equal(first.secrets[key], secret);
    assert.equal(retry.secrets[key], secret);
    assert.equal(steps.at(-1).env[key], secret);
  }
  assert.doesNotMatch(JSON.stringify(steps.slice(0, -1)), /COS_SECRET/);
  assert.match(steps.at(-1).run, /cos-release\.py publish batch/);
  for (const document of [release, resume, publication]) {
    assert.doesNotMatch(JSON.stringify(document), /action-gh-release|gh release |\/releases\b/);
  }
  assert.doesNotMatch(JSON.stringify(resume), /git tag|electron-builder/);
});

test('the core gate includes existing integration and plugin suites, and the desktop UI gate is mandatory', () => {
  const scripts = JSON.parse(read('package.json')).scripts;
  for (const command of ['npm test', 'npm run test:http', 'npm run test:scheduled-tasks', 'npm run test:network', 'tests/release-workflows.cjs', 'tests/replay-writer.cjs', 'tests/replay-recovery.cjs', 'tests/replay-frame.cjs', 'tests/sse-writer.cjs', 'tests/http-replay-flow.cjs']) {
    assert(scripts['check:core'].includes(command), `Core gate is missing ${command}`);
  }
  assert(scripts.test.includes('npm run test:architecture'));
  const core = workflow('core-checks');
  assert(core.jobs.core.steps.some(s => s.run === 'npm run check:core'));
  for (const command of ['npm run test:architecture:ui', 'npm run test:steering:ui', 'npm run test:scheduled-tasks:ui']) {
    assert(core.jobs['desktop-ui'].steps.some(s => s.run === command));
  }
});

test('release version changes only package metadata, remains repeatable, and rejects invalid inputs before writes', t => {
  const dir = temporary(t, 'release-version');
  const pkg = { name: 'fixture', version: '0.1.0', scripts: { install: 'must not execute' }, dependencies: { example: '1.2.3' } };
  const lock = { name: 'fixture', version: '0.1.0', lockfileVersion: 3, packages: { '': { name: 'fixture', version: '0.1.0', dependencies: pkg.dependencies }, 'node_modules/example': { version: '1.2.3', integrity: 'keep' } } };
  for (const [name, value] of [['package.json', pkg], ['package-lock.json', lock]]) fs.writeFileSync(path.join(dir, name), JSON.stringify(value));
  for (const value of [undefined, '', 'v1.2.3', '1.2', '01.2.3', '1.2.3\n', '1.2.3; touch unsafe', '${{ secrets.TOKEN }}']) assert.throws(() => validateVersion(value));
  assert.throws(() => applyVersion(dir, '1.2.3;echo nope'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'))), pkg);
  applyVersion(dir, '1.2.3'); applyVersion(dir, '1.2.3');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'))), { ...pkg, version: '1.2.3' });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'package-lock.json'))), { ...lock, version: '1.2.3', packages: { ...lock.packages, '': { ...lock.packages[''], version: '1.2.3' } } });
});

test('remote predeployment fails closed without an independent baseline and can include real browser checks', t => {
  const dir = temporary(t, 'remote-release');
  const current = path.join(dir, 'current'), baseline = path.join(dir, 'released');
  for (const file of ['remote/package.json', 'remote/server.mjs', 'remote/hub-test.cjs', 'dist/remote/replay.js']) {
    fs.mkdirSync(path.dirname(path.join(current, file)), { recursive: true }); fs.writeFileSync(path.join(current, file), '');
  }
  for (const file of ['package.json', 'src/hub.ts', 'web/index.html', 'node_modules/typescript/package.json']) {
    fs.mkdirSync(path.dirname(path.join(baseline, file)), { recursive: true }); fs.writeFileSync(path.join(baseline, file), file === 'package.json' ? '{"version":"0.21.0"}' : '');
  }
  assert.throws(() => plan(current, []), /--baseline/);
  assert.throws(() => plan(current, ['--baseline', current]), /separate/);
  assert.throws(() => plan(current, ['--baseline', baseline, '--unexpected']), /Unknown option/);
  assert.throws(() => plan(current, ['--baseline', baseline, '--ui']), /remote\/public\/index\.html/);
  fs.mkdirSync(path.join(current, 'remote/public'), { recursive: true });
  fs.writeFileSync(path.join(current, 'remote/public/index.html'), '<!doctype html>');
  const checks = plan(current, ['--baseline', baseline, '--ui']);
  assert.equal(checks.steps.find(s => s.env).env.ASHUB_TEST_ROOT, fs.realpathSync(baseline));
  assert(checks.steps.some(s => s.args.includes('remote/hub-test.cjs') && !s.env));
  assert(checks.steps.some(s => s.electron));
  assert(checks.steps.some(s => s.electron && s.args.includes('tests/electron-queue-actions.cjs') && s.args.includes('--require-remote')), 'remote deployment must verify queue editing, withdrawal and promotion');
  assert(checks.steps.some(s => s.args.includes('remote/render-scroll-webkit.cjs')));
  assert(checks.steps.some(s => s.args.includes('remote/render-conversation-history.cjs')), 'remote deployment must verify paged history in both browser engines');
  assert(checks.steps.some(s => s.args.includes('remote/render-project-lifecycle.cjs')), 'remote deployment must verify progress cleanup in both browser engines');
  assert.equal(checks.steps.some(s => s.args.some(a => /deploy|ssh|scp/.test(a))), false);
});

const bash = process.platform !== 'win32' && fs.existsSync('/bin/bash');
function run(command, args, cwd, env) {
  const result = spawnSync(command, args, { cwd, env, encoding: 'utf8', timeout: 10000 });
  assert.ifError(result.error);
  return result;
}

test('tag step creates an atomic main/tag pair, accepts an exact annotated tag and never moves it', { skip: !bash }, t => {
  const dir = temporary(t, 'release-tag'), origin = path.join(dir, 'origin.git'), work = path.join(dir, 'work');
  const env = { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
    RELEASE_VERSION: '1.2.3', RELEASE_ACTOR: 'fixture', DISPATCH_REF: 'refs/heads/main', SOURCE_SHA: '', GITHUB_OUTPUT: path.join(dir, 'output') };
  function git(cwd, ...args) {
    const r = run('git', args, cwd, env);
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  }
  git(dir, 'init', '--bare', origin);
  git(dir, 'init', '-b', 'main', work);
  git(work, 'config', 'user.name', 'fixture'); git(work, 'config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(work, 'package.json'), '{"version":"1.2.2"}');
  fs.writeFileSync(path.join(work, 'package-lock.json'), '{"version":"1.2.2"}');
  git(work, 'add', '.'); git(work, 'commit', '-m', 'start');
  git(work, 'remote', 'add', 'origin', origin); git(work, 'push', 'origin', 'main');
  const script = workflow('release').jobs.tag.steps.find(s => s.id === 'commit').run;
  const tag = () => run('/bin/bash', ['-c', script], work, env);
  fs.writeFileSync(path.join(work, 'package.json'), '{"version":"1.2.3"}');
  fs.writeFileSync(path.join(work, 'package-lock.json'), '{"version":"1.2.3"}');
  let result = tag(); assert.equal(result.status, 0, result.stderr);
  const commit = git(work, 'rev-parse', 'HEAD');
  assert.equal(git(origin, 'rev-parse', 'refs/tags/v1.2.3'), commit);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), commit);
  fs.writeFileSync(path.join(work, 'package.json'), '{"version":"1.2.4"}');
  fs.writeFileSync(path.join(work, 'package-lock.json'), '{"version":"1.2.4"}');
  git(work, 'add', '.'); git(work, 'commit', '-m', 'manual version bump');
  const tagged = git(work, 'rev-parse', 'HEAD');
  git(work, 'tag', '-a', 'v1.2.4', '-m', 'annotated'); git(work, 'push', 'origin', 'v1.2.4');
  env.RELEASE_VERSION = '1.2.4'; env.SOURCE_SHA = tagged;
  result = tag(); assert.equal(result.status, 0, result.stderr);
  fs.writeFileSync(path.join(work, 'package.json'), '{"version":"1.2.5"}');
  result = tag(); assert.notEqual(result.status, 0);
  assert.match(result.stdout, /already tags different source or metadata/);
  assert.equal(git(origin, 'rev-parse', 'refs/tags/v1.2.4^{}'), tagged);
  assert.equal(git(origin, 'rev-parse', 'refs/heads/main'), commit);
});

test('publication binding accepts the actual workflow identity, not a different run, repo, branch or tag', { skip: !bash || spawnSync('jq', ['--version']).status !== 0 }, t => {
  const dir = temporary(t, 'release-binding');
  const commit = 'a'.repeat(40), annotation = 'b'.repeat(40), inner = 'd'.repeat(40), repo = 'fixture/alpha', id = '987';
  fs.writeFileSync(path.join(dir, 'gh'), `#!/bin/sh
case "$2" in
  repos/fixture/alpha/actions/runs/987) printf '%s\\n' "$RUN_JSON" ;;
  repos/fixture/alpha/git/ref/tags/v1.2.3) printf '%s\\n' "$TAG_JSON" ;;
  repos/fixture/alpha/git/tags/${annotation}) printf '%s\\n' "$ANNOTATION_JSON" ;;
  repos/fixture/alpha/git/tags/${inner}) printf '%s\\n' '{"object":{"type":"commit","sha":"${commit}"}}' ;;
  *) exit 79 ;;
esac
`, { mode: 0o755 });
  const proof = { id: 987, path: '.github/workflows/release.yml', event: 'workflow_dispatch', head_branch: 'main', head_repository: { full_name: repo }, status: 'completed' };
  const script = workflow('publish-cos').jobs.publish.steps[0].run;
  const output = path.join(dir, 'output');
  function binding(options = {}) {
    fs.writeFileSync(output, '');
    return run('/bin/bash', ['-c', script], dir, { HOME: dir, PATH: `${dir}${path.delimiter}${process.env.PATH}`,
      RELEASE_VERSION: '1.2.3', RELEASE_RUN_ID: id, GITHUB_REPOSITORY: repo, GITHUB_RUN_ID: '999', EXPECTED_COMMIT: '', GITHUB_OUTPUT: output,
      RUN_JSON: JSON.stringify(proof), TAG_JSON: JSON.stringify({ object: { type: 'tag', sha: annotation } }),
      ANNOTATION_JSON: JSON.stringify({ object: { type: 'commit', sha: commit } }), ...options });
  }
  assert.equal(binding().status, 0);
  assert.equal(fs.readFileSync(output, 'utf8'), `commit=${commit}\n`);
  assert.equal(binding({ ANNOTATION_JSON: JSON.stringify({ object: { type: 'tag', sha: inner } }) }).status, 0,
    'the publisher peels nested annotated tags the same way as the build');
  assert.notEqual(binding({ ANNOTATION_JSON: JSON.stringify({ object: { type: 'tag', sha: annotation } }) }).status, 0,
    'the publisher fails closed on cyclic tag data');
  assert.equal(binding({ GITHUB_RUN_ID: id, RUN_JSON: JSON.stringify({ ...proof, status: 'in_progress' }), EXPECTED_COMMIT: commit }).status, 0);
  for (const changes of [{ status: 'in_progress' }, { path: '.github/workflows/build.yml' }, { id: 100 },
    { head_repository: { full_name: 'other/alpha' } }, { head_branch: 'feature' }]) {
    assert.notEqual(binding({ RUN_JSON: JSON.stringify({ ...proof, ...changes }) }).status, 0);
    assert.equal(fs.readFileSync(output, 'utf8'), '');
  }
  assert.notEqual(binding({ EXPECTED_COMMIT: 'c'.repeat(40) }).status, 0);
  assert.notEqual(binding({ RELEASE_RUN_ID: '987/other' }).status, 0);
  assert.notEqual(binding({ ANNOTATION_JSON: '{"object":{"type":"tree","sha":"not a commit"}}' }).status, 0);
});
