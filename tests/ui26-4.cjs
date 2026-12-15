const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
const root = path.join(__dirname, '../remote/public');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const seed = String.raw`
  user='test'; device=sessionListDevice='desk'; deviceListReady=true;
  devices=[{id:device,online:true}];
  sessions=[{instanceId:'first',title:'报告',projectId:'p',cwd:'/hidden/East/work'},
    {instanceId:'second',title:'报告',projectId:'p',projectExternal:true,cwd:'D:\\hidden\\WestTeam\\work'},
    {instanceId:'third',title:'草稿',cwd:'/hidden/01234567890123456789Needle98765432109876543210/src'}];
  groups=[{id:'p',name:'审核',sessionIds:['first','second']}];
  $('auth').hidden=true; $('workspace').hidden=false; renderSessions();`;

for (const width of [320, 1120]) for (const colorScheme of ['light', 'dark']) {
  test(`remote directory search ${width}px ${colorScheme}`, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({viewport:{width,height:680},colorScheme,serviceWorkers:'block'});
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://remote.invalid') return route.abort();
      const file = url.pathname.slice(1) || 'index.html';
      if (file === 'app.js') return route.fulfill({contentType:'application/javascript',body:app+'\n'+seed});
      if (!/^[\w.-]+\.(js|html|css|svg)$/.test(file)) return route.abort();
      return route.fulfill({path:path.join(root,file)});
    });
    await page.goto('https://remote.invalid/');
    assert.deepEqual(errors, []);
    await page.locator('#session-search-toggle').click();
    const input = page.locator('#session-search'), list = page.locator('#sessions');
    await input.fill('审核 westteam\\work');
    assert.equal(await list.locator('.session-button').count(), 1);
    assert.match(await list.locator('.session-button').innerText(), /WestTeam/);
    assert.doesNotMatch(await list.innerHTML(), /hidden[\\/]|D:|\/hidden/);
    await list.getByRole('button',{name:/查看工作目录.*报告.*work/}).click();
    assert.equal(await page.locator('#modal .directory-detail').innerText(), 'D:\\hidden\\WestTeam\\work');
    await page.keyboard.press('Escape');
    await input.fill('needle');
    assert.match(await list.innerText(), /….*Needle.*…/);
    assert.doesNotMatch(await list.innerText(), /hidden/);
    assert(await list.evaluate(el => el.scrollWidth <= el.clientWidth));
    await input.fill('不存在');
    assert.equal(await page.locator('#session-match-count').textContent(), '0 项');
    const clear = list.getByRole('button',{name:'清空重搜'});
    if (width === 320) await clear.click(); else await clear.press('Enter');
    assert.equal(await input.inputValue(), '');
    assert(await input.evaluate(el => el === document.activeElement));
    assert.equal(await clear.count(), 0);
    assert.equal(await page.locator('#session-match-count').textContent(), '');
    await page.keyboard.insertText('East');
    assert.equal(await list.locator('.session-button').getAttribute('data-session-id'), 'first');
    assert.deepEqual(errors, []);
  });
}
