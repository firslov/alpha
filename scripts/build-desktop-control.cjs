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
    // The macOS PNG tests exercise the real helper, even in a clean checkout.
    // Development can still start without it; release builds use before-pack.
    if (process.platform === 'darwin') {
      const cwd = path.dirname(path.join(projectRoot, pluginConfig));
      const capture = () => execFileSync(process.execPath, ['scripts/build-capture.mjs'], { cwd, stdio: 'inherit' });
      if (process.argv.includes('--with-capture')) capture();
      else if (process.argv.includes('--dev') && !fs.existsSync(path.join(cwd, 'native/capture'))) {
        try { capture(); }
        catch (error) { console.warn('Optional Desktop Control capture unavailable:', error.message); }
      }
    }
  }
}
module.exports = { buildDesktopControl };
