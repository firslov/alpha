import test from 'node:test';
import assert from 'node:assert/strict';
import { env } from './harness.cjs';
import { Node } from './stream-dom.cjs';

function setup() {
  const document = new Node(), navigator = {}, writes = [];
  navigator.clipboard = { writeText: async text => writes.push(text) };
  document.body = new Node('body');
  document.createElement = tag => {
    const el = new Node(tag);
    if (tag === 'dialog') {
      el.append = (label, ...children) => { el.textContent = label; children.forEach(c => el.appendChild(c)); };
      el.showModal = () => { el.open = true; };
      el.close = () => el.dispatchEvent({ type: 'close' });
    }
    if (tag === 'textarea') {
      el.focus = () => { document.activeElement = el; };
      el.select = () => { el.selected = true; };
    }
    return el;
  };
  document.getSelection = () => document.selection;
  const i18n = { t: key => key, lang: { peek: () => document.language } };
  const e = env({ globals: { document, navigator, window: { hljs: { highlightElement() {} } } },
    modules: { './i18n.js': i18n, '../i18n.js': i18n, './math.js': {}, './stream/idle-work.js': {},
      '../links.js': {}, './tool-group.js': {}, './scroll.js': {} } });
  const { addReplyCopyBtn } = e.load('web/js/stream/reply.js');
  const { highlightWithin } = e.load('web/js/utils.js');
  function reply(raw) {
    const el = new Node();
    el.className = 'agent-reply';
    el.append(new Node('p'));
    addReplyCopyBtn(el, raw);
    return el;
  }
  return { document, navigator, writes, reply, highlightWithin };
}
const click = btn => btn.events.click[0]();

test('reply status announces only successful copies in the current language without moving focus', async () => {
  const { document, navigator, reply } = setup();
  const el = reply('**private reply**');
  const status = el.querySelector('.reply-copy-status');
  assert.equal(status.attrs.role, 'status');
  assert.equal(status.textContent, '');
  const btn = document.activeElement = el.querySelector('.reply-copy-btn');
  for (const [language, message] of [['en', 'Reply copied'], ['zh', '回复已复制']]) {
    document.language = language;
    const pending = click(btn);
    assert.equal(status.textContent, '');
    await pending;
    assert.equal(status.textContent, message);
    assert.equal(document.activeElement, btn);
  }
  navigator.clipboard.writeText = async () => { throw Error('denied'); };
  await click(btn);
  assert.equal(status.textContent, '');
});

test('excerpt preserves whitespace, never overrides full Markdown or crosses replies', async () => {
  const { document, writes, reply } = setup();
  const a = reply('**raw**'), b = reply('other');
  const change = () => document.dispatchEvent({ type: 'selectionchange' });
  const selection = document.selection = { rangeCount: 1, anchorNode: a.children[0], focusNode: a.children[0], toString: () => ' raw ' };
  change();
  const excerpt = a.querySelector('.reply-excerpt-btn');
  assert.equal(excerpt.textContent, 'Copy excerpt');
  await click(excerpt);
  await click(a.querySelector('.reply-copy-btn'));
  selection.focusNode = b.children[0];
  await click(excerpt); // queued selectionchange
  change();
  assert.equal(a.querySelector('.reply-excerpt-btn'), null);
  assert.equal(b.querySelector('.reply-excerpt-btn'), null);
  assert.deepEqual(writes, [' raw ', '**raw**']);
});

test('missing clipboard and rejected writes expose only the requested original in a localized dialog', async () => {
  const { document, navigator, reply, highlightWithin } = setup();
  const raw = '**raw**\n</textarea>', source = '  x < y;\n';
  const a = reply(raw);
  const pre = new Node('pre'), code = new Node('code');
  code.dataset.language = 'js';
  code.textContent = source;
  pre.append(code);
  highlightWithin({ querySelectorAll: () => [code] });
  async function check(btn, text, label) {
    await click(btn);
    assert(!btn.classList.contains('copied'));
    const dialog = document.body.lastElementChild;
    assert(dialog.open);
    assert.match(dialog.textContent, label);
    const field = dialog.children[0];
    assert(field.selected && field.readOnly && field === document.activeElement);
    assert.equal(field.value, text);
    dialog.lastElementChild.click();
    assert.equal(document.body.lastElementChild, null);
  }
  delete navigator.clipboard;
  await check(a.querySelector('.reply-copy-btn'), raw, /reply manually/);
  document.language = 'zh';
  navigator.clipboard = { writeText: async () => { throw Error('denied'); } };
  await check(pre.querySelector('.code-copy-btn'), source, /手动复制代码/);
  document.selection = { rangeCount: 1, anchorNode: a.children[0], focusNode: a.children[0], toString: () => 'raw' };
  document.dispatchEvent({ type: 'selectionchange' });
  await check(a.querySelector('.reply-excerpt-btn'), 'raw', /手动复制摘录/);
});
