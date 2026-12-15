const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const projectRoot = path.resolve(__dirname, '..');
const pluginConfig = 'examples/extensions/desktop-control/tsconfig.json';

function buildDesktopControl(project = projectRoot) {
  execFileSync(process.execPath, [require.resolve('typescript/bin/tsc', { paths: [project] }), '-p', pluginConfig], {
    cwd: project,
    stdio: 'inherit',
  });
}

if (require.main === module) {
  // Electron dev uses the bundled plugin on macOS, when present in the checkout.
  if (!process.argv.includes('--if-macos') || (process.platform === 'darwin' && fs.existsSync(path.join(projectRoot, pluginConfig)))) {
    buildDesktopControl();
    // Only prepare missing optional assets for local development. Release builds
    // always rebuild the helper in before-pack, and runtime tests need no Swift.
    if (process.platform === 'darwin' && process.argv.includes('--dev')) {
      const cwd = path.dirname(path.join(projectRoot, pluginConfig));
      if (!fs.existsSync(path.join(cwd, 'native/capture'))) {
        try { execFileSync(process.execPath, ['scripts/build-capture.mjs'], { cwd, stdio: 'inherit' }); }
        catch (error) { console.warn('Optional Desktop Control capture unavailable:', error.message); }
      }
    }
  }
}
module.exports = { buildDesktopControl };
