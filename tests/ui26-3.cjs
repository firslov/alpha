const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE);

const fixtures = {
  'session-manager': `import { signal } from '/vendor/signals-core.js';
    export const sessions = new Map(['a','b'].map(id => [id,{id,state:{},agentInfo:{modalities:['image']}}]));
    export const activeSession = signal(sessions.get('a'));
    window.activate = id => activeSession.value = sessions.get(id);`,
  state: `import { activeSession } from './session-manager.js';
    export const currentSessionId = () => activeSession.peek().id, state = {}, queryHistory = {
      _index:-1, hasItems:true, push(){}, reset(){ this._index = -1; },
      recallUp(draft){ this.draft = draft; this._index = 0; return 'B'; },
      recallDown(){ this.reset(); return this.draft; }
    };`,
  'composer-media': 'window.AsHubComposerMedia = {mount:()=>({cancel(){}, refresh(){}})}',
  'extensions/feature-state': 'export const features={subscribe(){}}, featureEnabled=()=>false, loadFeature=null',
  'stream/tool-group': 'export const appendAfterPending=()=>{}',
  actions: 'export const createUserBox=()=>document.createElement("div")',
  autocomplete: 'export const attachAutocomplete=()=>({hasSelection:()=>false,close(){}})',
  'at-mention': 'export const attachAtMentionAutocomplete=()=>({hasSelection:()=>false,close(){}})',
  'panel-manager': 'export const closeOtherPanels=null',
};

for (const [width, locale] of [[300, 'zh'], [1100, 'en']]) {
  test(`composer image paste and preview ${width}px ${locale}`, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 520 } });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const { pathname } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html', body: `<!doctype html>
        <meta charset="utf-8"><link rel="stylesheet" href="/css/composer.css">
        <style>:root {--bg:white;--text:black;--space-2:8px}</style>
        <div class="composer-stage"><form class="live-input" id="form"><div id="composer-help" hidden><span class="composer-notice-text" hidden></span></div>
        <div id="image-previews" class="image-previews"></div><textarea id="query"></textarea>
        <div class="composer-rail"><span id="composer-media-slot"></span><button id="composer-telemetry-btn" type="button" hidden></button>
        <button id="send-btn"></button></div></form></div>` });
      const fixture = fixtures[pathname.slice(4, -3)];
      if (fixture) return route.fulfill({ contentType: 'application/javascript', body: fixture });
      if (!/^\/(js|css|vendor)\/[\w./-]+\.(js|css)$/.test(pathname)) return route.abort();
      return route.fulfill({ path: path.join(__dirname, '../web', pathname) });
    });
    await page.goto('https://composer.test/');
    await page.evaluate(async locale => {
      (await import('/js/i18n.js')).lang.value = locale;
      await import('/js/composer.js');
      const canvas = document.createElement('canvas');
      canvas.width = 1600;
      canvas.height = 800;
      const blob = await new Promise(resolve => canvas.toBlob(resolve));
      canvas.width = 320;
      const small = await new Promise(resolve => canvas.toBlob(resolve));
      // Hold the first compression until the second file has finished in the background.
      const toBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function (...args) {
        HTMLCanvasElement.prototype.toBlob = toBlob;
        window.finishFirst = () => toBlob.apply(this, args);
      };
      const read = FileReader.prototype.readAsDataURL;
      FileReader.prototype.readAsDataURL = function (file) {
        FileReader.prototype.readAsDataURL = read;
        this.addEventListener('loadend', () => { window.secondDone = true; });
        return read.call(this, file);
      };
      window.paste = (count, text) => {
        const data = new DataTransfer();
        if (text) data.setData('text/plain', text);
        data.setData('text/html', '<b>ignored</b>');
        for (let i = 0; i < count; i++) data.items.add(new File([i ? small : blob], `${i}.png`, {type:'image/png'}));
        return query.dispatchEvent(new ClipboardEvent('paste', {clipboardData:data, bubbles:true, cancelable:true}));
      };
    }, locale);
    const field = page.locator('#query');
    await field.fill('前old后');
    assert.deepEqual(await field.evaluate(el => {
      el.setSelectionRange(1, 4);
      const native = paste(0, 'native');
      const mixed = paste(2, ' A\r\n中 ');
      const result = [native, mixed, el.value, el.selectionStart, el.selectionEnd, document.querySelector('#send-btn').disabled];
      activate('b');
      return result;
    }), [true, false, '前 A\n中 后', 6, 6, true]);
    assert.equal(await field.inputValue(), '');
    await field.fill('B');
    const thumbs = page.locator('#image-previews img');
    await page.waitForFunction(() => window.finishFirst && window.secondDone);
    assert.equal(await thumbs.count(), 0);
    await page.evaluate(() => activate('a'));
    const dialog = page.getByRole('dialog');
    const full = dialog.locator('img');
    await thumbs.first().click();
    const original = await full.evaluate(async img => { await img.decode(); return img.src; });
    await page.evaluate(() => {
      document.addEventListener('keydown', e => { if (e.key === 'Escape') window.cancelledByPreview = true; });
      finishFirst();
    });
    await thumbs.nth(1).waitFor();
    assert(await dialog.isVisible());
    assert(await dialog.getByRole('button').evaluate(el => el === document.activeElement));
    assert.equal(await full.evaluate(img => img.src), original);
    assert.equal(await thumbs.nth(1).evaluate(img => img.src), original);
    assert(await page.evaluate(async url => (await fetch(url)).ok, original));
    await page.keyboard.press('Escape');
    await dialog.waitFor({state:'hidden'});
    assert.equal(await page.evaluate(() => !!window.cancelledByPreview), false);
    assert(await thumbs.nth(1).evaluate(img => img.parentElement === document.activeElement));
    assert.deepEqual(await thumbs.evaluateAll(images => Promise.all(images.map(async img => {
      await img.decode();
      return img.naturalWidth;
    }))), [1200, 320]);
    assert.equal(await field.inputValue(), '前 A\n中 后');
    await field.focus();
    await page.keyboard.insertText('!');
    assert.equal(await field.inputValue(), '前 A\n中 !后');
    await field.evaluate(el => { el.select(); paste(1); });
    await thumbs.nth(2).waitFor();
    assert.equal(await field.inputValue(), '前 A\n中 !后');
    const zoom = page.getByRole('button', {name: locale === 'zh' ? '放大图片' : 'Enlarge image'}).first();
    await thumbs.first().click();
    await full.evaluate(img => img.decode());
    assert.equal(await full.evaluate(img => img.naturalWidth), 1200);
    const box = await full.boundingBox();
    assert(box.width > 56 && box.x >= 0 && box.x + box.width <= width && box.height <= 520);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => !!window.cancelledByPreview), false);
    await dialog.waitFor({state:'hidden'});
    assert(await zoom.evaluate(el => el === document.activeElement));
    await zoom.press('Enter');
    await dialog.getByRole('button').click();
    // The original thumbnail shifted from index 0 to 1 when compression finished.
    await page.locator('.image-preview-remove').nth(1).click();
    assert.equal(await thumbs.count(), 2);
    assert.equal(await thumbs.first().evaluate(async img => { await img.decode(); return img.naturalWidth; }), 1200);
    await zoom.click();
    await page.evaluate(() => activate('b'));
    await dialog.waitFor({state:'hidden'});
    assert.equal(await thumbs.count(), 0);
    assert.equal(await field.inputValue(), 'B');
    await field.focus();
    await field.evaluate(el => el.select());
    await field.press('Backspace');
    assert.equal(await field.inputValue(), '');
    await field.press('ArrowUp');
    assert.equal(await page.evaluate(async () => (await import('/js/state.js')).queryHistory._index), 0);
    assert.equal(await field.inputValue(), 'B');
    await field.press('ArrowDown');
    assert.equal(await field.inputValue(), '');
    await field.press('ArrowUp');
    await page.context().grantPermissions(['clipboard-write', 'clipboard-read']);
    await page.evaluate(() => navigator.clipboard.writeText('新文字'));
    await field.press('ControlOrMeta+v');
    assert.equal(await field.inputValue(), 'B新文字');
    await field.press('ArrowDown');
    assert.equal(await field.inputValue(), 'B新文字');
    await field.fill('');
    await field.press('ArrowUp');
    assert.equal(await field.inputValue(), 'B');
    const warning = await page.evaluate(async () => {
      query.setSelectionRange(1, 1);
      const { t } = await import('/js/i18n.js');
      HTMLCanvasElement.prototype.toBlob = done => done(null);
      paste(1, ' text');
      return t('image.prepareFailed');
    });
    assert.equal(await field.inputValue(), 'B text');
    await field.press('ArrowDown');
    assert.equal(await field.inputValue(), 'B text');
    const status = page.locator('#composer-image-status');
    await status.filter({hasText:warning}).waitFor();
    await page.route('**/b/submit', route => route.fulfill({status:500, body:'rejected'}));
    await page.locator('#send-btn').click();
    await page.waitForFunction(() => query.value === 'B text');
    assert.equal(await status.textContent(), warning);
    assert(await status.isVisible());
    assert.deepEqual(errors, []);
  });
}
