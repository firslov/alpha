// Playwright capture of the actual current UI; all data is disposable.
// SHOWCASE_OUTPUT=/tmp/ashub-assets PLAYWRIGHT_MODULE=playwright node scripts/capture-release.cjs
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs'), path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '..');
const version = require('../package.json').version;
const language = process.env.SHOWCASE_LANG === 'en' ? 'en' : 'zh';
const out = process.env.SHOWCASE_OUTPUT && path.resolve(process.env.SHOWCASE_OUTPUT);
assert(out, 'Set SHOWCASE_OUTPUT to a separate capture directory');
fs.mkdirSync(out, { recursive: true });

function ready(server) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(Error('Showcase startup timed out')), 18000);
    server.once('error', error => { clearTimeout(timer); reject(error); });
    server.once('exit', code => { clearTimeout(timer); reject(Error(`Showcase exited (${code})`)); });
    server.stdout.on('data', chunk => {
      output += chunk;
      const line = output.split('\n').slice(0, -1).find(x => x.startsWith('{'));
      if (line) { clearTimeout(timer); resolve(JSON.parse(line)); }
    });
  });
}

async function capture(page, name, region = page) {
  // Capture after fonts/transitions settle; never inject demo HTML into the app.
  await page.evaluate(async () => {
    await document.fonts.ready;
    document.activeElement?.blur();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const file = `showcase-${name}-v${version}-${language}.jpg`;
  await region.screenshot({ path: path.join(out, file), quality: 89, animations: 'disabled' });
  console.log(file);
}

async function run() {
  const browser = await chromium.launch({ headless: true });
  const server = spawn(process.execPath, ['scripts/showcase-server.cjs'], { cwd: root,
    env: { ...process.env, SHOWCASE_LANG: language }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    const info = await ready(server);
    const origin = new URL(info.url).origin;
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, deviceScaleFactor: 1, reducedMotion: 'reduce' });
    await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    await page.addInitScript(lang => {
      localStorage.setItem('ash.lang', lang);
      localStorage.setItem('ash-theme', 'light');
      localStorage.setItem('ash.sidebar-width', '274');
    }, language);
    await page.goto(info.url);
    const group = page.locator(`[data-project-group="${info.project}"]`);
    const toggle = group.locator('.project-toggle');
    await toggle.waitFor({ state: 'visible' });
    if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click();
    const others = group.locator('.project-other-toggle');
    await others.waitFor({ state: 'visible' });
    if (await others.getAttribute('aria-expanded') !== 'true') await others.click();
    // Select the real conversations in the app, including open tabs for the team.
    await page.evaluate(async ids => {
      const navigation = await import('/js/session-manager.js');
      for (const id of ids.slice(0, 3)) navigation.openTab(id);
      navigation.openTab(ids[0]);
    }, info.ids);
    const reply = page.locator('.agent-reply:visible').filter({ hasText: 'Atlas' }).first();
    await reply.waitFor({ state: 'visible' });
    await group.locator('.project-sidebar-progress').waitFor({ state: 'visible' });
    await page.evaluate(() => document.querySelector('.stream:not([hidden])')?.scrollTo(0, 0));
    await capture(page, 'projects');
    if (language !== 'zh') return;

    await group.locator('.project-heading .project-more').click();
    await group.locator('.project-group-actions .project-manage').click();
    const management = page.locator('.project-dialog[open]').filter({ has: page.locator('#project-dialog-title') });
    await management.getByText('发布协调', { exact: true }).waitFor();
    await management.getByRole('searchbox').fill('atlas');
    assert.equal(await management.locator('.project-picker input:checked:visible').count(), 4);
    await capture(page, 'project-settings', management);
    await management.locator('.project-dialog-head button').click();
    await management.waitFor({ state: 'hidden' });

    await group.locator('.project-sidebar-progress').click();
    const board = page.locator('.project-progress-dialog[open]');
    await board.getByText(info.planName, { exact: true }).waitFor();
    assert.match(await board.innerText(), /当前计划/);
    assert.match(await board.innerText(), /成员正在执行/);
    assert.match(await board.innerText(), /实际结算 1 轮/);
    await board.getByText('目标与轮次记录', { exact: true }).click();
    await capture(page, 'workflow', board);
    await board.getByText(/已结束/).first().click();
    await board.getByText(info.previous, { exact: true }).waitFor();
    assert.match(await board.innerText(), /已完成 · 连续 2 轮达标/);
    await board.getByText('目标与轮次记录', { exact: true }).click();
    await capture(page, 'workflow-history', board);
    await board.locator('.project-dialog-head button').click();
    await board.waitFor({ state: 'hidden' });

    await page.locator('#files-toggle').click();
    await page.locator('#files-panel').waitFor({ state: 'visible' });
    await page.locator('#files-panel .files-row[data-path="docs"]').click();
    await page.locator('#files-panel .files-row[data-path="docs/launch-plan.md"]').waitFor();
    await capture(page, 'files');
    await page.locator('#files-toggle').click();

    await page.evaluate(async id => (await import('/js/session-manager.js')).openTab(id), info.ids[2]);
    await page.locator('.agent-reply:visible').filter({ hasText: '登录恢复检查' }).waitFor();
    await page.locator('#theme-toggle').click();
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await capture(page, 'dark');
  } finally {
    if (server.exitCode === null && server.signalCode === null) { const exited = once(server, 'exit'); server.kill('SIGTERM'); await exited; }
    await browser.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
