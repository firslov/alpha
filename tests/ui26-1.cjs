const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE);

const assets = new Set(['/js/sidebar-unified-search.js', '/js/i18n.js', '/vendor/signals-core.js', '/css/panels/sidebar.css']);
for (const [width, locale] of [[220, 'zh'], [560, 'en']]) {
  test(`sidebar search ${width}px ${locale}`, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 480 } });
    page.setDefaultTimeout(4000);
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
        <meta charset="utf-8"><link rel="stylesheet" href="/css/panels/sidebar.css">
        <section class="sidebar-find"><input type="search"><div class="sidebar-find-results" id="results"></div></section>` });
      if (!assets.has(pathname)) return route.abort();
      return route.fulfill({ path: path.join(__dirname, '../web', pathname) });
    });
    await page.goto('https://sidebar.test/');
    const title = 'prefix '.repeat(14) + 'Ｄesk ' + 'middle '.repeat(14) + 'e\u0301nd';
    await page.evaluate(async ({ locale, title }) => {
      const { lang } = await import('/js/i18n.js');
      lang.value = locale;
      const { initUnifiedSidebarSearch } = await import('/js/sidebar-unified-search.js');
      const search = initUnifiedSidebarSearch({ input: document.querySelector('input'),
        results: document.querySelector('#results'), onSelect: hit => window.selected = hit.id });
      search.update([{ id: 'p', name: title }], [{ instanceId: 's', title: 'desk énd' }]);
      search.open();
    }, { locale, title });
    const input = page.getByRole('combobox');
    const status = page.getByRole('status');
    const clear = page.getByRole('button', { name: locale === 'zh' ? '清空搜索' : 'Clear search' });
    const hint = await status.textContent();
    const labels = page.locator('.sidebar-search-title');
    const fits = () => page.locator('#results').evaluate(node => node.scrollWidth <= node.clientWidth);
    await input.fill('desk énd');
    assert.equal(await status.textContent(), locale === 'zh' ? '共 2 条结果' : 'Total results: 2');
    assert.equal(await labels.first().textContent(), title);
    assert.deepEqual(await labels.locator('mark').allTextContents(), ['Ｄesk', 'e\u0301nd', 'desk', 'énd']);
    assert(await fits());
    assert(await labels.evaluateAll(nodes => nodes.every(node => {
      const box = node.getBoundingClientRect();
      return [...node.querySelectorAll('mark')].every(mark => {
        const rect = mark.getBoundingClientRect();
        return rect.width > 0 && rect.left >= box.left && rect.right <= box.right + 1 && rect.top === box.top;
      });
    })));
    await input.fill('énd sk desk');
    assert.deepEqual(await labels.first().locator('mark').allTextContents(), ['Ｄesk', 'e\u0301nd']);
    await input.fill('missing');
    assert.equal(await input.getAttribute('aria-expanded'), 'false');
    assert.equal(await input.getAttribute('aria-activedescendant'), null);
    assert(await fits());
    if (locale === 'zh') await clear.click();
    else await clear.press('Enter');
    assert.equal(await input.inputValue(), '');
    assert(await input.evaluate(el => el === document.activeElement));
    assert.equal(await status.textContent(), hint);
    assert.equal(await clear.count(), 0);
    await page.keyboard.type('prefix');
    assert.equal(await status.textContent(), locale === 'zh' ? '共 1 条结果' : 'Total results: 1');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.selected), 'p');
  });
}
