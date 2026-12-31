#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

function validateVersion(version) {
  if (typeof version !== 'string' || version.length > 48 || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)) {
    throw new Error('Release version must be X.Y.Z without a prefix or suffix');
  }
  return version;
}
// Every validation and packaging job applies this same metadata-only change.
// No npm lifecycle hooks, dependency updates, git writes or network access.
function applyVersion(root, version) {
  validateVersion(version);
  const packageFile = path.join(root, 'package.json'), lockFile = path.join(root, 'package-lock.json');
  const original = fs.readFileSync(packageFile, 'utf8');
  const pkg = JSON.parse(original);
  const lock = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
  const rootPackage = lock?.packages?.[''];
  if (!rootPackage || typeof rootPackage !== 'object' || Array.isArray(rootPackage) ||
      !pkg?.name || lock.name !== pkg.name || rootPackage.name !== pkg.name) {
    throw new Error('Package lock does not match the release package');
  }
  pkg.version = lock.version = rootPackage.version = version;
  // Prepare both files before replacing either. Do not use rename to
  // bypass read-only metadata, even when the directory itself is writable.
  for (const file of [packageFile, lockFile]) {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !(stat.mode & 0o222)) throw Error(`Not a writable file: ${file}`);
    fs.accessSync(file, fs.constants.W_OK);
  }
  const dir = fs.mkdtempSync(path.join(root, '.release-version-'));
  let preserveBackup = false;
  try {
    const stage = (file, contents) => {
      const temp = path.join(dir, path.basename(file));
      fs.writeFileSync(temp, contents, {mode: fs.statSync(file).mode & 0o777});
      return temp;
    };
    const nextPackage = stage(packageFile, JSON.stringify(pkg, null, 2) + '\n');
    const nextLock = stage(lockFile, JSON.stringify(lock, null, 2) + '\n');
    const backup = path.join(dir, 'original.json');
    fs.copyFileSync(packageFile, backup);
    fs.renameSync(nextPackage, packageFile);
    try { fs.renameSync(nextLock, lockFile); }
    catch (error) {
      try { fs.renameSync(backup, packageFile); }
      catch (restoreError) {
        preserveBackup = true;
        throw new AggregateError([error, restoreError], `Version rollback failed. Restore package.json from ${backup}`);
      }
      throw error;
    }
  } catch (error) {
    if (preserveBackup) throw error;
    try { cleanup(); }
    catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `Version update and cleanup failed in ${dir}`);
    }
    throw error;
  }
  cleanup();

  function cleanup() { fs.rmSync(dir, { recursive: true, force: true }); }
}
module.exports = { validateVersion, applyVersion };
if (require.main === module) {
  const version = validateVersion(process.env.ALPHA_RELEASE_VERSION);
  if (process.argv.length === 2) applyVersion(process.cwd(), version);
  else if (process.argv.length !== 3 || process.argv[2] !== '--check') throw Error('Usage: release-version.cjs [--check]');
  console.log(`Release version: ${version}`);
}
