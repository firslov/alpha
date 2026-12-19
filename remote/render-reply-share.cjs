// PLAYWRIGHT_MODULE=... node remote/render-reply-share.cjs (optional ENGINE=webkit|chromium)
const {webkit, chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const assert = require('node:assert/strict');
const path = require('node:path');
const {createHash} = require('node:crypto');

const base = 'http://127.0.0.1/mobile/';
const fixture = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<style>*{box-sizing:border-box}[hidden]{display:none!important}header{display:flex;justify-content:space-between}</style>
<link rel="stylesheet" href="reply-share.css">
<script src="reply-share-render.js"></script><script src="reply-share.js"></script>
<article class="message">PrivateQuestion</article>
<article class="message reply" id="target">
 <h2>正文</h2><p><a href="https://example.invalid/SecretURL">VisibleLink</a></p>
 <div class="reply-actions">SecretAction</div><span hidden>SecretHidden</span>
 <div class="task-error">SecretError</div><button>SecretButton</button>
 <pre><code>const answer = 42;<span aria-hidden="true">SecretCode</span></code></pre>
 <details>SecretBefore<summary>FoldTitle</summary>SecretBody<summary>SecretExtra</summary><pre>SecretPre</pre></details>
 <details open><summary>OpenTitle</summary>OpenBody<span><details><summary>NestedTitle</summary>SecretNested</details></span></details>
 <pre><details><summary>CodeTitle</summary><code>SecretFold</code></details></pre>
 <section></section>
</article><article class="message reply">SecretNeighbor</article>`;

// Observe actual canvas paint/encoding. Hold one completed PNG callback to make
// cancellation deterministic without replacing either production function.
function instrument() {
  const t = window.testState = {text:[], live:new Map(), shares:[], valid:true};
  const article = document.querySelector('#target');
  t.open = () => openReplyShare(article, 'PrivateQuestion', () => t.valid);
  const {fillText} = CanvasRenderingContext2D.prototype;
  CanvasRenderingContext2D.prototype.fillText = function(...args) {
    t.text.push(args[0]);
    t.cells?.push(args.slice(0,3));
    return fillText.apply(this, args);
  };
  const {toBlob} = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.toBlob = function(done, ...args) {
    if (!t.hold) return toBlob.call(this, done, ...args);
    t.hold = false;
    return toBlob.call(this, blob => { t.resume = () => done(blob); }, ...args);
  };
  const {createObjectURL, revokeObjectURL} = URL;
  URL.createObjectURL = blob => {
    const url = createObjectURL.call(URL, blob);
    t.live.set(url, blob);
    return url;
  };
  URL.revokeObjectURL = url => { t.live.delete(url); revokeObjectURL.call(URL, url); };
  t.hash = async blob => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())));
  Object.defineProperties(navigator, {
    canShare:{value:({files}) => !t.unsupported && files.every(f => f instanceof File && f.type === 'image/png')},
    share:{value:async data => {
      t.shares.push(data);
      if (t.cancel) throw new DOMException('Cancelled', 'AbortError');
    }}
  });
}

async function run(engine) {
  const executablePath = engine === webkit ? process.env.WEBKIT_EXECUTABLE : process.env.CHROMIUM_EXECUTABLE;
  const browser = await engine.launch({headless:true, executablePath});
  try {
    const page = await browser.newPage({viewport:{width:390,height:844}, isMobile:true, hasTouch:true, serviceWorkers:'block'});
    page.setDefaultTimeout(10000);
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    let loaded = false;
    await page.route(/^https?:/, route => {
      const url = route.request().url();
      if (!loaded && url === base) return route.fulfill({contentType:'text/html', body:fixture});
      if (!loaded && ['reply-share.css','reply-share-render.js','reply-share.js'].some(file => url === base + file)) {
        return route.fulfill({path:path.join(__dirname,'public',url.slice(base.length))});
      }
      requests.push(url);
      return route.abort();
    });
    await page.goto(base);
    loaded = true;
    await page.evaluate(instrument);
    const dialog = page.locator('dialog.reply-share');
    const button = name => dialog.getByRole('button',{name,exact:true});
    const share = dialog.locator('.rs-actions .primary');
    const ready = async () => {
      await dialog.locator('.rs-stage img:not([hidden]), .rs-state button:not([hidden])').first().waitFor();
      assert(await dialog.locator('img').isVisible(), await dialog.locator('.rs-state').textContent());
    };
    const painted = () => page.evaluate(() => testState.text.join(''));
    const closed = async () => {
      await dialog.waitFor({state:'detached'});
      assert.equal(await page.evaluate(() => testState.live.size), 0);
    };

    const rows = Array.from({length:160}, (_,i) => `Row${String(i).padStart(3,'0')}`);
    await page.evaluate(rows => {
      document.querySelector('#target section').innerHTML = rows.map(s => `<p>${s}</p>`).join('');
      testState.open();
    }, rows);
    await ready();
    const text = await painted();
    assert.match(text,/正文.*VisibleLink.*answer/s);
    assert.doesNotMatch(text,/PrivateQuestion|Secret/);
    assert.match(text,/FoldTitle.*OpenTitle.*OpenBody.*NestedTitle.*CodeTitle/s);
    assert.deepEqual(text.match(/Row\d{3}/g), rows, 'all rows in order across page boundaries');
    assert.equal(await dialog.locator('[name=question]').isChecked(), false);
    assert(await button('上一页').isDisabled());
    const count = Number((await dialog.locator('.rs-pages span').textContent()).split('/')[1]);
    assert(count >= 2 && count <= 24);
    const hashes = [];
    for (let i = 1; i <= count; i++) {
      if (i > 1) { await button('下一页').tap(); await ready(); }
      assert.equal(await dialog.locator('.rs-pages span').textContent(), `${i} / ${count}`);
      assert(text.includes(`alpha${i} / ${count}`));
      const preview = await dialog.locator('img').evaluate(async img => ({
        width:img.naturalWidth, height:img.naturalHeight, live:testState.live.size,
        hash:await testState.hash(testState.live.get(img.src))
      }));
      assert.equal(preview.live, 1);
      assert.equal(preview.width, 1080);
      assert(preview.height > 174 && preview.height <= 9000);
      hashes.push(preview.hash);
    }
    assert(await button('下一页').isDisabled());
    const [download] = await Promise.all([page.waitForEvent('download'), button('保存本页 PNG').tap()]);
    assert.equal(download.suggestedFilename(), `reply-${String(count).padStart(2,'0')}.png`);
    const digest = createHash('sha256');
    for await (const chunk of await download.createReadStream()) digest.update(chunk);
    assert.deepEqual([...digest.digest()], hashes.at(-1));

    await share.tap();
    const payload = await page.evaluate(async () => {
      const data = testState.shares[0];
      return {keys:Object.keys(data), files:await Promise.all(data.files.map(async f => ({name:f.name, hash:await testState.hash(f)})))};
    });
    assert.deepEqual(payload, {keys:['files'], files:hashes.map((hash,i) => ({name:`reply-${String(i+1).padStart(2,'0')}.png`,hash}))});
    await page.evaluate(() => { testState.cancel = true; });
    await share.tap();
    assert.equal(await dialog.locator('.rs-notice').textContent(), '');
    await page.evaluate(() => { testState.unsupported = true; });
    await share.tap();
    assert.match(await dialog.locator('.rs-notice').textContent(), /逐页保存/);
    assert.equal(await page.evaluate(() => testState.shares.length), 2);
    await button('关闭预览').tap();
    await closed();

    await page.evaluate(() => {
      document.querySelector('#target section').remove();
      testState.text = [];
      testState.open();
    });
    await ready();
    assert.doesNotMatch(await painted(), /PrivateQuestion/);
    await dialog.locator('[name=question]').check();
    await ready();
    assert.match(await painted(), /PrivateQuestion/);
    assert.doesNotMatch(await painted(), /Secret/);
    await page.evaluate(() => { testState.valid = false; });
    await closed(); // already rendered, conversation expired without another click

    // The dialog also guards stale results; verify the renderer itself rejects cancellation.
    assert.equal(await page.evaluate(async () => {
      const controller = new AbortController();
      const pending = renderReplyPages(document.querySelector('#target'), {signal:controller.signal});
      controller.abort();
      return pending.then(() => 'completed', error => error.name);
    }), 'AbortError');

    for (const reason of ['close','expire']) {
      await page.evaluate(() => {
        Object.assign(testState, {valid:true, hold:true, resume:null});
        testState.open();
      });
      await page.waitForFunction(() => !!testState.resume);
      assert(await share.isDisabled());
      if (reason === 'close') await button('关闭预览').tap();
      await page.evaluate(reason => {
        if (reason === 'expire') testState.valid = false;
        testState.resume();
      }, reason);
      await closed();
    }
    const cells = await page.evaluate(async () => {
      const article = document.createElement('article');
      article.className = 'message reply';
      article.innerHTML = `<table><caption>Amounts</caption><tbody>
        <tr><td rowspan="2" colspan="2">MMMMMMMMMMMMMM</td><td>C</td><td>D</td></tr>
        <tr><td>E</td><td>F</td></tr>
        <tr><td rowspan="0">G</td><td colspan="2">H</td><td>I</td></tr>
        <tr><td>J</td></tr></tbody><tbody><tr><td>K</td></tr></tbody></table>
        <table><tr><td colspan="5">L</td><td colspan="2">M</td><td>N</td></tr></table>`;
      testState.cells = [];
      await renderReplyPages(article);
      const result = testState.cells;
      delete testState.cells;
      return result.filter(([label]) => label !== 'alpha');
    });
    assert.deepEqual(cells.map(([label]) => label), ['Amounts','MMMMMMMMMMMMMM',...'CDEFGHIJKLMN']);
    const x = Object.fromEntries(cells.map(([label,left]) => [label,left]));
    assert.equal(x.C,x.E);
    assert.equal(x.D,x.F);
    assert.equal(x.D,x.I);
    assert.equal(x.G,x.K);
    assert.equal(x.H,x.J);
    assert(x.G < x.H && x.H < x.C && x.C < x.D);
    assert(x.L < x.N && x.N < x.M, 'second panel keeps the continuation slot before N');
    assert.equal(await page.evaluate(async () => {
      const article = document.createElement('article');
      article.className = 'message reply';
      article.innerHTML = `<table><tr><td rowspan="65534" colspan="1000">A</td></tr>${'<tr><td>B</td></tr>'.repeat(9)}</table>`;
      return renderReplyPages(article).then(() => 'completed', error => error.name);
    }), 'RangeError', '10 rows by 1001 logical columns exceeds the slot budget');
    assert.deepEqual(requests, [], 'export must not issue network requests');
    assert.deepEqual(errors, []);
    console.log(`${engine.name()}: reply share passed (${count} PNG pages)`);
  } finally { await browser.close(); }
}

(async () => {
  const engines = process.env.ENGINE ? [process.env.ENGINE] : ['webkit','chromium'];
  for (const name of engines) {
    assert(['webkit','chromium'].includes(name), `Unsupported ENGINE: ${name}`);
    await run(name === 'webkit' ? webkit : chromium);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
