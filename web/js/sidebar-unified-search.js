import { lang, t } from './i18n.js';

const fold = value => String(value ?? '').normalize('NFKC').toLowerCase();
const textKey = value => fold(value).trim();
const pathKey = value => textKey(value).replaceAll('\\', '/');
const pathTail = value => String(value ?? '').split(/[/\\]/).filter(Boolean).slice(-2).join('/');
const compareId = (a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
const dateFor = value => new Date(Number.isFinite(value) ? value : 0);

export function findSidebarItems(projects, sessions, value, translate = t, locale = lang.peek()) {
  const query = textKey(value);
  if (!query) return { projects: [], sessions: [] };
  const pathQuery = pathKey(query);
  const terms = query.split(/\s+/u);
  const leaf = path => path.replace(/\/+$/, '').split('/').pop();
  const byId = new Map(projects.map(p => [p.id, p]));
  const membership = new Map();
  const titleCounts = new Map(), directoryCounts = new Map();
  for (const p of projects) for (const id of p.sessionIds ?? []) membership.set(id, p.id);
  const candidates = [];
  function add(type, id, title, cwd, context, projectId, timestamp = 0, projectCwd = '') {
    const key = textKey(title);
    const groupKey = `${type}\0${key}\0${textKey(context)}`;
    const dirKey = `${groupKey}\0${textKey(pathTail(cwd))}`;
    const titleKey = `${type}\0${key}`;
    titleCounts.set(titleKey, (titleCounts.get(titleKey) ?? 0) + 1);
    directoryCounts.set(dirKey, (directoryCounts.get(dirKey) ?? 0) + 1);
    const dir = pathKey(cwd), parent = pathKey(projectCwd);
    const name = projectId ? textKey(context) : '';
    // Prefer a contiguous phrase anywhere to a distributed AND match.
    const dirLeaf = leaf(dir), parentLeaf = leaf(parent);
    let rank = key === query ? 0 : key.startsWith(query) ? 1 : key.includes(query) ? 2
      : dirLeaf === pathQuery || parentLeaf === pathQuery ? 3
      : dir.includes(pathQuery) ? 4
      : name.includes(query) || parent.includes(pathQuery) ? 5 : 6;
    let contextMatch = '', dirMatch = '', parentMatch = '';
    let exactDirectory = false;
    for (const term of rank === 6 ? terms : [query]) {
      const part = pathKey(term);
      const exact = dirLeaf === part || parentLeaf === part;
      exactDirectory ||= exact;
      if (key.includes(term)) continue;
      if (exact) {
        if (dirLeaf === part) dirMatch ||= part;
        else parentMatch ||= part;
      } else if (dir.includes(part)) dirMatch ||= part;
      else if (name.includes(term)) contextMatch ||= term;
      else if (parent.includes(part)) parentMatch ||= part;
      else return;
    }
    if (rank === 6 && !exactDirectory) rank = 7;
    candidates.push({ type, id, title, cwd, context, projectId, rank, titleKey, dirKey, timestamp,
      coverage: rank < 6 ? 0 : [...new Set(terms)].filter(term => key.includes(term)).length,
      contextMatch, dirMatch, parentMatch });
  }
  for (const p of projects) add('project', p.id, p.name, p.cwd, '');
  for (const s of sessions) {
    const projectId = membership.get(s.instanceId) ?? (byId.has(s.projectId) ? null : s.projectId);
    const p = byId.get(projectId);
    const origin = p?.name ?? (projectId ? translate('sidebar.find.unknownProject') : translate('sidebar.find.independent'));
    add('session', s.instanceId, s.title && s.title !== s.instanceId ? s.title : translate('untitled'),
      s.cwd, origin, projectId, s.lastModified ?? s.startedAt ?? 0, p?.cwd);
  }
  const formatter = new Intl.DateTimeFormat(locale, { dateStyle: 'short', timeStyle: 'short' });
  const order = (a, b) => a.rank - b.rank || b.coverage - a.coverage || b.timestamp - a.timestamp || a.title.localeCompare(b.title, locale) || compareId(a, b);
  const hits = { projects: [], sessions: [] };
  for (const x of candidates.sort(order)) {
    const duplicate = titleCounts.get(x.titleKey) > 1;
    const sameTail = directoryCounts.get(x.dirKey) > 1;
    const date = dateFor(x.timestamp);
    const projectPath = x.parentMatch && byId.get(x.projectId)?.cwd;
    const tail = pathTail(x.cwd);
    // Distributed matches can involve multiple components outside the tail.
    const path = (duplicate && sameTail) || (x.dirMatch && (x.rank >= 6 || !pathKey(tail).includes(x.dirMatch))) ? x.cwd : tail;
    const meta = [x.context, projectPath, (duplicate || x.dirMatch) && path].filter(Boolean);
    if (duplicate && sameTail) {
      if (x.timestamp && Number.isFinite(+date)) meta.push(formatter.format(date));
      meta.push(x.id.slice(-8));
    }
    hits[x.type === 'project' ? 'projects' : 'sessions'].push({ ...x, detail: meta.join(' · ') });
  }
  return hits;
}

// Match normalized text but keep original spelling and grapheme boundaries.
// Only map offsets for strings where normalization can move a boundary.
let segmenter;
function matchRange(text, query, path) {
  const key = path ? fold(text).replaceAll('\\', '/') : fold(text);
  const start = key.indexOf(path ? pathKey(query) : query);
  if (start < 0) return null;
  const end = start + query.length;
  if (/^[\x20-\x7e]*$/.test(text) && key.length === text.length) return [start, end];
  segmenter ??= new Intl.Segmenter();
  let offset = 0, from = 0;
  for (const { segment, index } of segmenter.segment(text)) {
    if (offset <= start) from = index;
    offset += fold(segment).length;
    if (offset >= end) return [from, index + segment.length];
  }
  return null;
}

export function initUnifiedSidebarSearch({ input, results, onSelect, onDismiss }) {
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text) node.textContent = text;
    return node;
  };
  function label(text, cls, needle, offset = 0, path = false) {
    const node = el('span', cls);
    const needles = Array.isArray(needle) ? needle : needle ? [needle] : [];
    const ranges = needles.map(term => matchRange(text.slice(offset), term, path))
      .filter(Boolean).sort((a, b) => a[0] - b[0]);
    if (!ranges.length) { node.textContent = text; return node; }
    // Distinct terms may overlap or normalize to the same original grapheme.
    const merged = [];
    for (const range of ranges) {
      const last = merged.at(-1);
      if (last && range[0] < last[1]) last[1] = Math.max(last[1], range[1]);
      else merged.push(range);
    }
    // Preserve spaces next to the mark without introducing multi-line rows.
    text = text.replace(/[\r\n\t]/g, ' ');
    node.className += ' has-match';
    if (merged.length > 1) node.className += ' multi-match';
    let cursor = 0;
    for (const [start, end] of merged) {
      if (cursor < start + offset) node.append(el('span', '', text.slice(cursor, start + offset)));
      node.append(el('mark', '', text.slice(start + offset, end + offset)));
      cursor = end + offset;
    }
    if (cursor < text.length) node.append(el('span', '', text.slice(cursor)));
    return node;
  }
  function renderLabels(option, hit) {
    const pathHit = hit.parentMatch || hit.dirMatch;
    option.replaceChildren(label(hit.title, 'sidebar-search-title', titleTerms));
    if (hit.detail) {
      const context = label(hit.detail, 'sidebar-search-context', pathHit ? titleTerms.map(pathKey).filter(Boolean) : titleTerms, 0, !!pathHit);
      if (hit.context && hit.detail === hit.context) context.classList.add('origin-tag');
      option.append(context);
    }
    option.setAttribute('aria-label', [hit.title, hit.detail].filter(Boolean).join(' · '));
  }
  const message = el('p', 'sidebar-search-message');
  message.setAttribute('role', 'status');
  const list = el('div');
  list.id = `${results.id}-options`;
  list.setAttribute('role', 'listbox');
  list.setAttribute('aria-label', t('sidebar.find.label'));
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', list.id);
  const clear = el('button', 'sidebar-search-clear');
  clear.type = 'button';
  clear.hidden = true;
  clear.addEventListener('click', () => {
    if (!open || composing) return;
    input.value = '';
    setQuery('');
    input.focus();
  });
  results.append(message, list, clear);
  let titleTerms = [];

  let open = false, composing = false, projects = [], sessions = [];
  let query = '', queryChanged = false, activeIndex = -1, signature = '', entries = [];
  const keyOf = hit => `${hit.type}:${hit.id}`;
  function setActive(index, scroll = false) {
    const entry = entries[index];
    const nextIndex = entry ? index : -1;
    if (nextIndex !== activeIndex) {
      entries[activeIndex]?.node.setAttribute('aria-selected', 'false');
      activeIndex = nextIndex;
      if (entry) {
        entry.node.setAttribute('aria-selected', 'true');
        input.setAttribute('aria-activedescendant', entry.node.id);
      } else input.removeAttribute('aria-activedescendant');
    }
    if (scroll) entry?.node.scrollIntoView({ block: 'nearest' });
  }
  function verticalOffset(option) {
    const { top, bottom } = option.getBoundingClientRect();
    const visibleTop = results.getBoundingClientRect().top + results.clientTop;
    const visibleBottom = visibleTop + results.clientHeight;
    // Round outward: a fractional line edge can otherwise stay clipped after
    // Chromium snaps the scroll position to the nearest device pixel.
    if (top < visibleTop) return Math.floor(top - visibleTop);
    return Math.max(0, Math.ceil(bottom - visibleBottom));
  }
  function render() {
    if (!open || composing) return;
    const locale = lang.value;
    const hits = findSidebarItems(projects, sessions, query, t, locale);
    const missingLabel = query.trim() ? 'sidebar.find.noMatch' : 'sidebar.find.hint';
    const next = JSON.stringify([locale, !hits.projects.length && !hits.sessions.length && missingLabel,
      ...Object.values(hits).map(choices => choices.map(x => [keyOf(x), x.projectId, x.title, x.detail, x.cwd]))]);
    const reset = queryChanged;
    if (reset) titleTerms = [...new Set(textKey(query).split(/\s+/u))];
    queryChanged = false;
    if (next === signature) {
      // Presentation is unchanged, but callers should get the latest hit
      // (for example, when its timestamp or search rank changed).
      let index = 0;
      for (const choices of Object.values(hits)) for (const hit of choices) {
        const entry = entries[index++];
        if (reset || hit.rank !== entry.hit.rank) renderLabels(entry.node, hit);
        entry.hit = hit;
      }
      if (reset) setActive(0);
      return;
    }
    signature = next;
    const active = !reset && entries[activeIndex];
    const activeKey = active ? keyOf(active.hit) : '';
    const previous = document.activeElement === input ? active : null;
    const keepVisible = previous && verticalOffset(previous.node) === 0;
    const groups = [];
    entries = [];
    activeIndex = -1;
    input.removeAttribute('aria-activedescendant');
    for (const [name, choices] of Object.entries(hits)) {
      if (!choices.length) continue;
      const group = el('div', 'sidebar-search-group');
      const heading = el('div', 'sidebar-search-group-label', t(name === 'projects' ? 'sidebar.find.projects' : 'sidebar.find.conversations'));
      heading.id = `${list.id}-${name}`;
      heading.dataset.count = String(choices.length);
      group.setAttribute('role', 'group');
      group.setAttribute('aria-labelledby', heading.id);
      group.append(heading);
      for (const hit of choices) {
        const option = el('div', 'sidebar-search-option');
        option.id = `${list.id}-${entries.length}`;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.title = [hit.title, hit.detail, hit.detail.includes(hit.cwd) ? '' : hit.cwd].filter(Boolean).join('\n');
        renderLabels(option, hit);
        const entry = { node: option, hit };
        const index = entries.length;
        option.addEventListener('mousedown', event => { if (event.button === 0) event.preventDefault(); });
        option.addEventListener('click', () => { if (open && !composing && entries[index] === entry) onSelect(entry.hit); });
        entries.push(entry);
        group.append(option);
      }
      groups.push(group);
    }
    list.replaceChildren(...groups);
    list.hidden = !entries.length;
    list.setAttribute('aria-label', t('sidebar.find.label'));
    message.className = entries.length ? 'sidebar-search-total' : 'sidebar-search-message';
    const status = entries.length ? t('sidebar.find.total', { count: entries.length }) : t(missingLabel);
    if (message.textContent !== status) message.textContent = status;
    clear.hidden = !!entries.length || !query.trim();
    clear.textContent = t('sidebar.find.clear');
    input.setAttribute('aria-expanded', String(!!entries.length));
    const selected = Math.max(0, entries.findIndex(({ hit }) => keyOf(hit) === activeKey));
    setActive(selected);
    // Keep the keyboard selection visible when a refresh moves it, without
    // undoing a user's deliberate scroll away from the previous selection.
    if (keepVisible && entries[selected]) results.scrollTop += verticalOffset(entries[selected].node);
  }
  function setQuery(value) {
    if (query !== value) { query = value; queryChanged = true; results.scrollTop = 0; }
    render();
  }
  input.addEventListener('input', () => { if (open && !composing) setQuery(input.value); });
  input.addEventListener('compositionstart', () => { composing = true; });
  input.addEventListener('compositionend', () => { composing = false; if (open) setQuery(input.value); });
  input.addEventListener('keydown', event => {
    if (!open || !['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Enter', 'Escape'].includes(event.key)) return;
    // Escape during composition belongs to the IME, not the active conversation.
    event.stopPropagation();
    if (composing || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (event.key === 'Escape') { onDismiss(); return; }
    if (!entries.length) return;
    const i = activeIndex;
    if (event.key === 'Enter') { if (i >= 0) onSelect(entries[i].hit); return; }
    let step = 1;
    if (event.key.startsWith('Page')) {
      const row = entries[i].node;
      const height = row.getBoundingClientRect?.().height || row.offsetHeight;
      if (height && results.clientHeight) step = Math.max(1, Math.floor(results.clientHeight / height));
    }
    const delta = event.key.endsWith('Down') ? step : -step;
    const next = Math.max(0, Math.min(entries.length - 1, i + delta));
    setActive(next, true);
  });
  input.setAttribute('aria-expanded', 'false');
  return {
    open() { open = true; setQuery(input.value); },
    close() { open = false; composing = false; activeIndex = -1; queryChanged = false; query = ''; signature = ''; entries = []; list.replaceChildren(); input.setAttribute('aria-expanded', 'false'); input.removeAttribute('aria-activedescendant'); },
    update(nextProjects, nextSessions) { projects = nextProjects; sessions = nextSessions; render(); },
    setQuery,
  };
}
