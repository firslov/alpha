const assert = require('node:assert/strict');
const { test } = require('node:test');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE);
const root = path.join(__dirname, '../remote/public');
const app = fs.readFileSync(path.join(root, 'app.js'), 'utf8');
const raw = '**原文**\n\n`a < b`';
const seed = `
  user='test'; device=sessionListDevice='desk'; session='first'; streamReady=true;
  $('auth').hidden=true; $('workspace').hidden=false; menu(false);
  window.submits=0; document.addEventListener('submit', e=>{e.preventDefault();window.submits++},true);
  Object.defineProperty(navigator,'clipboard',{value:{writeText:async text=>{
    if(window.deny) throw Error(); window.copied=text;
  }}});
  chunk(${JSON.stringify(raw)}); finishReply(); $('query').disabled=false;
  window.draft=()=>storage.get(key('draft'));
  window.queue=()=>{capabilities.queue=capabilities.queueActions=true;queuedMessages=[{id:'q',query:'短'}];renderQueue()};`;

async function openPage(t, width, colorScheme) {
    const browser = await chromium.launch({executablePath:process.env.CHROMIUM_PATH});
    t.after(() => browser.close());
    const page = await browser.newPage({viewport:{width,height:680},colorScheme,serviceWorkers:'block'});
    page.setDefaultTimeout(3000);
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      const file = url.pathname.slice(1) || 'index.html';
      if (url.origin !== 'https://remote.invalid' || !/^[\w.-]+\.(js|html|css|svg)$/.test(file)) return route.abort();
      if (file === 'app.js') return route.fulfill({contentType:'application/javascript',body:app+'\n'+seed});
      return route.fulfill({path:path.join(root,file)});
    });
    await page.goto('https://remote.invalid/');
    assert.deepEqual(errors, []);
    return {page, errors};
}

test('queue edit 409 requires explicit retry against reviewed revision', async t => {
  const {page, errors} = await openPage(t, 320, 'light');
  const updates = [], latest = {id:'q', query:'另一端\n最新内容', revision:3};
  await page.route('**/devices/desk/rpc', route => {
    const {op,args} = route.request().postDataJSON();
    if (op === 'queue') return route.fulfill({json:[latest]});
    if (op !== 'queue-update') return route.abort();
    updates.push(args);
    if (args.revision !== latest.revision) return route.fulfill({status:409,json:{error:'conflict'}});
    latest.query = args.query; latest.revision++;
    return route.fulfill({json:latest});
  });
  await page.evaluate(()=>window.queue());
  await page.locator('[data-action=edit]').click();
  const editor = page.locator('.queue-editor textarea');
  await editor.fill('我的草稿');
  await page.locator('.queue-editor [type=submit]').click();
  await page.getByText('最新版本（3）',{exact:false}).waitFor();
  assert((await page.locator('.queue-editor').textContent()).includes(latest.query));
  assert.equal(await editor.inputValue(), '我的草稿');
  assert.equal(updates.length, 1);
  await page.getByRole('button',{name:'重试保存'}).click();
  await page.locator('.queue-label',{hasText:'我的草稿'}).waitFor({state:'attached'});
  assert.deepEqual(updates.map(a=>[a.revision,a.query]), [[0,'我的草稿'],[3,'我的草稿']]);
  assert.notEqual(updates[0].requestId, updates[1].requestId);
  await editor.waitFor({state:'detached'});
  assert.deepEqual(errors, []);
});

for (const width of [320,1120]) for (const colorScheme of ['light','dark']) {
  test(`reply and queue ${width}px ${colorScheme}`, async t => {
    const {page, errors} = await openPage(t, width, colorScheme);
    const input = page.locator('#query');
    await input.fill('已有草稿');
    const copy = page.locator('.reply-actions button').last();
    await copy.click();
    assert.equal(await page.evaluate(()=>window.copied), raw);
    assert.equal(await copy.textContent(), '已复制');
    await page.evaluate(()=>window.deny=true);
    await copy.click();
    assert.match(await copy.textContent(), /复制失败/);
    await page.getByRole('button',{name:'引用',exact:true}).click();
    const expected = '已有草稿\n\n> **原文**\n> \n> `a < b`\n\n';
    assert.equal(await input.inputValue(), expected);
    assert.equal(await page.evaluate(()=>window.draft()), expected);
    assert(await input.evaluate(q=>q===document.activeElement && q.selectionStart===q.value.length));
    assert.equal(await page.evaluate(()=>window.submits),0);
    await page.evaluate(()=>window.queue());
    await page.locator('[data-action=edit]').click();
    const editor = page.locator('.queue-editor textarea');
    const height = () => editor.evaluate(e=>e.offsetHeight);
    const start = await height();
    await editor.fill('长内容\n'.repeat(50));
    assert(await height()>start && await height()<=200);
    assert(await editor.evaluate(e=>e.scrollHeight>e.clientHeight));
    await editor.fill('短');
    assert.equal(await height(),start);

    const sent = [];
    let confirm;
    const pending = new Promise(resolve => { confirm = resolve; });
    await page.route('**/devices/desk/rpc', async route => {
      const {op,args} = route.request().postDataJSON();
      if (op === 'queue') return route.fulfill({json:[]});
      if (op === 'submit') sent.push(args.query);
      if (op === 'request-status') await pending;
      await route.fulfill({json:{state:'done'}});
    });
    await page.evaluate(()=>{devices=[{id:'desk',online:true}]; controls()});
    const quote = page.getByRole('button',{name:'引用',exact:true});
    const send = page.locator('#send');
    await editor.fill('离队改稿');
    const restore = page.locator('.queue-edit-restore');
    if (width === 320) {
      await page.evaluate(()=>scheduleQueue());
      await restore.waitFor();
      assert(await restore.isEnabled());
    }
    await input.fill('A');
    const checking = page.waitForRequest(r=>r.url().endsWith('/desk/rpc') && r.postDataJSON().op==='request-status');
    await send.click();
    await checking;
    if (width !== 320) await page.evaluate(()=>scheduleQueue());
    await restore.evaluate(b=>b.dispatchEvent(new MouseEvent('click')));
    await quote.evaluate(b=>b.click());
    assert.equal(await input.inputValue(),'A');
    assert.equal(await page.evaluate(()=>window.draft()),'A');
    assert(await quote.isDisabled());
    assert(await restore.isDisabled());
    assert(await copy.isEnabled());
    const nextDraft = colorScheme === 'dark' ? '新草稿' : '';
    if (nextDraft) {
      await input.fill(nextDraft);
      await restore.evaluate(b=>b.dispatchEvent(new MouseEvent('click')));
      await quote.evaluate(b=>b.dispatchEvent(new MouseEvent('click')));
    }
    confirm();
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    assert.equal(await input.inputValue(),nextDraft);
    assert.equal(await page.evaluate(()=>window.draft() || ''),nextDraft);
    await restore.click();
    const recovered = nextDraft ? nextDraft+'\n离队改稿' : '离队改稿';
    assert.equal(await input.inputValue(),recovered);
    assert.equal(await page.evaluate(()=>window.draft()),recovered);
    assert.equal(await restore.count(),0);
    await quote.click();
    await send.click();
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    assert.deepEqual(sent,['A',expected.replace('已有草稿\n\n',recovered+'\n\n')]);
    const picker = page.locator('#image-input');
    const chips = page.locator('#attachments .draft-image');
    const png = name => ({name, mimeType:'image/png', buffer:Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')});
    assert(await picker.isEnabled());
    await picker.setInputFiles(['1.png','2.png','3.png'].map(png));
    await chips.nth(2).waitFor({state:'attached'});
    const message = {id:'b',query:'B',images:[{id:'queued_b',mimeType:'image/png'}]};
    let release;
    const withdrawal = new Promise(resolve => { release = resolve; });
    await page.route('**/devices/desk/rpc', async route => {
      if (route.request().postDataJSON().op !== 'queue-withdraw') return route.fallback();
      await withdrawal;
      await route.fulfill({json:message});
    });
    await page.evaluate(item=>{
      capabilities.queueActions=false; queuedMessages=[item]; renderQueue();
    },message);
    const withdrawing = page.waitForRequest(r=>r.url().endsWith('/desk/rpc') && r.postDataJSON().op==='queue-withdraw');
    await page.getByRole('button',{name:'撤回编辑'}).click();
    await withdrawing;
    assert(await picker.isDisabled());
    // A chooser opened before withdrawal can still deliver its selection.
    await picker.evaluate(async (el,bytes)=>{
      const transfer = new DataTransfer();
      transfer.items.add(new File([new Uint8Array(bytes)],'late.png',{type:'image/png'}));
      el.files = transfer.files;
      await el.onchange({target:el});
    },[...png('late.png').buffer]);
    assert.equal(await chips.count(),3);
    await input.fill('A');
    await page.evaluate(()=>document.querySelector('#composer').requestSubmit());
    assert.equal(await page.evaluate(()=>storage.get(key('pending')) || ''),'');
    assert(await send.isDisabled());
    const draft = colorScheme === 'dark' ? '新草稿' : 'A';
    await input.fill(draft);
    release();
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    assert.equal(await input.inputValue(),'B\n'+draft);
    assert.equal(await page.evaluate(()=>window.draft()),'B\n'+draft);
    assert(await picker.isEnabled());
    assert.equal(await chips.count(),4);
    const submission = page.waitForRequest(r=>r.url().endsWith('/desk/rpc') && r.postDataJSON().op==='submit');
    await send.click();
    const attachments = (await submission).postDataJSON().args.images;
    assert.equal(attachments.length,4);
    assert.deepEqual(attachments[3],message.images[0]);
    await page.waitForFunction(()=>!document.querySelector('#send').disabled);
    assert.deepEqual(sent.slice(2),['B\n'+draft]);
    assert.equal(await chips.count(),0);
    await picker.setInputFiles(png('after.png'));
    await chips.first().waitFor({state:'attached'});
    assert.equal(await input.inputValue(),'');
    assert.deepEqual(errors, []);
  });
}
