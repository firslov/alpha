import test from 'node:test';
import assert from 'node:assert/strict';
import { env } from './harness.cjs';
import { El } from './ui-harness.cjs';

test('distinct title coverage precedes recency at equal rank', () => {
  const sessions = ['alpha','beta','beta + alpha','alpha + beta'].map((title,i)=>({instanceId:String(i),title,cwd:'/alpha/beta/sub',lastModified:10-i}));
  assert.deepEqual(Array.from(findSidebarItems([],sessions,'beta alpha beta').sessions,h=>h.id),['2','3','0','1']);
});

const { findSidebarItems, initUnifiedSidebarSearch } = env({
  globals: { document: { createElement: () => Object.assign(new El(), {
    getBoundingClientRect: () => ({ height: 20 }), scrollIntoView() { this.scrolled = true; },
  }) } },
  modules: { './i18n.js': { lang: { value: 'zh', peek: () => 'zh' }, t: key => key } },
}).load('web/js/sidebar-unified-search.js');

test('AND spans title, project and both paths; literal phrase wins over newer split hit', () => {
  const projects = [{ id: 'p', name: '平台', cwd: 'C:\\Root\\Tools', sessionIds: ['s'] }];
  const sessions = [
    { instanceId: 's', title: '发布', cwd: '/build/a/b', lastModified: 99 },
    { instanceId: 't', title: '检查发布 平台', cwd: '/tmp' },
  ];
  const search = q => findSidebarItems(projects, sessions, q).sessions;
  assert.deepEqual(Array.from(search('发布 平台'), x => x.id), ['t', 's']);
  const [hit] = search('Ｂuild\t平台  发布　root/tools');
  assert.equal(hit.id, 's');
  assert.match(hit.detail, /Root/);
  assert.match(hit.detail, /build/);
  assert.equal(search('平台 发布 missing').length, 0);
  assert.equal(findSidebarItems(projects, [], '平台 tools').projects[0].id, 'p');
});

test('exact final directory beats more recent partial and ancestor matches', () => {
  const sessions = ['C:\\work\\APP\\', '/app/docs', '/application'].map((cwd, i) =>
    ({ instanceId: String(i), cwd, title: 'notes', lastModified: i }));
  assert.equal(findSidebarItems([], sessions, 'app').sessions[0].id, '0');
});

test('paging uses viewport size, clamps, syncs selection and leaves IME defaults alone', () => {
  const input = new El(), results = Object.assign(new El(), { id: 'results', clientHeight: 65 });
  const control = initUnifiedSidebarSearch({ input, results, onSelect: assert.fail, onDismiss: assert.fail });
  control.update([], Array.from({ length: 6 }, (_, i) => ({ instanceId: String(i), title: `row ${i}` })));
  input.value = 'row';
  control.open();
  const rows = results.children[1].children[0].children.slice(1);
  function page(key, index, ime = false, props = {}) {
    rows[index].scrolled = false;
    const event = { type: 'keydown', key, ...props, prevented: false,
      stopPropagation() { this.stopped = true; }, preventDefault() { this.prevented = true; } };
    input.dispatchEvent(event);
    assert.equal(event.prevented, !ime);
    assert.equal(event.stopped, true);
    assert.equal(input.getAttribute('aria-activedescendant'), rows[index].id);
    assert.deepEqual(rows.filter(r => r.getAttribute('aria-selected') === 'true'), [rows[index]]);
    if (!ime) assert.equal(rows[index].scrolled, true);
  }
  page('PageDown', 3);
  page('PageDown', 5);
  page('PageUp', 5, true, { isComposing: true });
  page('PageUp', 5, true, { keyCode: 229 });
  input.dispatchEvent({ type: 'compositionstart' });
  page('PageUp', 5, true);
  input.dispatchEvent({ type: 'compositionend' });
  results.clientHeight = 45;
  page('PageUp', 3);
  page('PageUp', 1);
  page('PageUp', 0);
});
