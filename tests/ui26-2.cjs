const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE);

for (const [width, locale] of [[300, 'zh'], [980, 'en']]) {
  test(`reply actions and sticky header ${width}px ${locale}`, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 540 } });
    page.setDefaultTimeout(4000);
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      const js = body => route.fulfill({ contentType: 'application/javascript', body });
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
        <meta charset="utf-8"><link rel="stylesheet" href="/css/live.css"><link rel="stylesheet" href="/css/stream.css">
        <style>body { --bg: white; --bg3: #eee } td {min-width: 210px; white-space:nowrap} .agent-reply {animation:none!important}</style>
        <main class="live-wrap"><section style="width:100%;min-width:0"><article class="agent-reply"><p><span>selected</span> other words</p>
        <table><thead><tr><th>Name</th><th>Value</th></tr></thead><tbody>
        ${'<tr><td>Example name</td><td>Long value for narrow displays</td></tr>'.repeat(50)}
        </tbody></table><div style="height:600px"></div></article></section></main>` });
      if (pathname === '/js/links.js') return js('export const artifactLink = null');
      if (pathname === '/js/stream/tool-group.js') return js('export const append = null');
      if (pathname === '/js/stream/scroll.js') return js('export const maybeScroll = null');
      if (!/^\/(js|css|vendor)\/[\w./-]+\.(js|css)$/.test(pathname)) return route.abort();
      return route.fulfill({ path: path.join(__dirname, '../web', pathname) });
    });
    await page.goto('https://reply.test/');
    await page.evaluate(async locale => {
      window.writes = [];
      navigator.clipboard.writeText = async text => writes.push(text);
      (await import('/js/i18n.js')).lang.value = locale;
      const { addReplyCopyBtn } = await import('/js/stream/reply.js');
      const reply = document.querySelector('article');
      const host = locale === 'zh' ? document.createElement('footer') : reply;
      if (host !== reply) {
        host.className = 'conversation-history-copy';
        reply.after(host);
      }
      addReplyCopyBtn(host, '**selected** other words');
    }, locale);
    const table = page.locator('table');
    const header = page.locator('th').first();
    const before = await header.boundingBox();
    await table.hover();
    await page.mouse.wheel(0, 180);
    await page.waitForFunction(() => document.querySelector('table').scrollTop > 100);
    if (width < 400) {
      assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
      await page.mouse.wheel(60, 0);
    }
    await page.waitForFunction(narrow => {
      const table = document.querySelector('table');
      return table.scrollTop > 100 && (!narrow || table.scrollLeft > 0);
    }, width < 400);
    const after = await header.boundingBox();
    assert(Math.abs(after.y - before.y) < 2);
    if (width < 400) assert(after.x < before.x);
    const value = page.locator('tbody tr').nth(7).locator('td').last();
    await value.dblclick({ position: { x: 25, y: 15 } });
    const floating = page.locator('.reply-excerpt-btn');
    await floating.waitFor();
    assert((await floating.boundingBox()).y >= after.y + after.height);
    await value.evaluate(cell => {
      const range = document.createRange();
      range.setStart(cell.parentElement.firstElementChild, 0);
      range.setEndAfter(cell.lastChild);
      getSelection().removeAllRanges(); getSelection().addRange(range);
    });
    const picked = await page.evaluate(() => getSelection().toString());
    assert(picked.trim());
    await page.mouse.wheel(0, 360);
    await floating.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => getSelection().toString()), picked);
    const word = page.locator('p span');
    await word.dblclick();
    const plain = locale === 'zh' ? '复制摘录' : 'Copy excerpt';
    const excerpt = page.getByRole('button', { name: plain });
    await excerpt.waitFor();
    const box = await excerpt.boundingBox();
    const text = await word.boundingBox();
    assert(box.x >= 0 && box.x + box.width <= width);
    assert(box.y >= text.y + text.height && box.y - text.y - text.height < 16);
    await excerpt.click();
    assert.equal(await page.evaluate(() => getSelection().toString()), 'selected');
    assert.equal(await excerpt.textContent(), '✓ ' + plain);
    const select = (start, end) => page.evaluate(([start, end]) => {
      const node = document.querySelector('p').lastChild;
      return new Promise(resolve => {
        document.addEventListener('selectionchange', () => resolve(), { once: true });
        getSelection().setBaseAndExtent(node, start, node, end);
      });
    }, [start, end]);
    await select(1, 6); // other
    assert.equal(await excerpt.textContent(), plain);
    await page.evaluate(() => {
      const write = navigator.clipboard.writeText;
      navigator.clipboard.writeText = text => new Promise(resolve => {
        navigator.clipboard.writeText = write;
        window.finishCopy = () => resolve(write(text));
      });
    });
    await excerpt.click();
    await select(7, 12); // words
    await page.evaluate(() => finishCopy());
    assert.equal(await excerpt.textContent(), plain);
    const label = locale === 'zh' ? '复制整条回复' : 'Copy entire reply';
    const full = page.getByRole('button', { name: label });
    assert.equal(await full.getAttribute('title'), label);
    const copyIcon = await full.innerHTML();
    await full.click();
    const retry = await full.evaluate(async btn => {
      const wasCopied = btn.classList.contains('copied');
      const write = navigator.clipboard.writeText;
      navigator.clipboard.writeText = async () => { throw new Error('denied'); };
      btn.click();
      navigator.clipboard.writeText = write;
      await new Promise(resolve => setTimeout(resolve, 0));
      const dialog = document.querySelector('dialog[open]');
      const manual = dialog.querySelector('textarea').value;
      window.escapeBubbled = false;
      document.addEventListener('keydown', e => {
        if (e.key === 'Escape') window.escapeBubbled = true;
      });
      return { wasCopied, manual, copied: btn.classList.contains('copied'), icon: btn.innerHTML,
        status: document.querySelector('.reply-copy-status').textContent };
    });
    await page.locator('dialog button').press('Escape');
    await page.locator('dialog').waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => window.escapeBubbled), false);
    assert.deepEqual(retry, { wasCopied: true, manual: '**selected** other words',
      copied: false, icon: copyIcon, status: '' });
    assert.deepEqual(await page.evaluate(() => writes), ['selected', 'other', '**selected** other words']);
    await floating.waitFor({ state: 'hidden' });

    const long = await page.locator('p').evaluate(p => {
      p.textContent = 'Long selected text. '.repeat(600);
      const node = p.firstChild;
      getSelection().setBaseAndExtent(node, 0, node, node.length);
      p.scrollIntoView({ block: 'center' });
      const rect = getSelection().getRangeAt(0).getBoundingClientRect();
      return { top: rect.top, bottom: rect.bottom, text: getSelection().toString() };
    });
    assert(long.top < 0 && long.bottom > 540);
    await excerpt.waitFor();
    const visible = await excerpt.boundingBox();
    assert(visible.y >= 0 && visible.y + visible.height <= 540);
    assert(visible.x >= 0 && visible.x + visible.width <= width);
    await excerpt.click();
    assert.equal(await page.evaluate(() => writes.at(-1)), long.text);
  });
}
