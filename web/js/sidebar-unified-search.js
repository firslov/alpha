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
    const rank = key === query ? 0 : key.startsWith(query) ? 1 : key.includes(query) ? 2
      : pathKey(cwd).includes(pathQuery) ? 3
      : (projectId && (textKey(context).includes(query) || pathKey(projectCwd).includes(pathQuery))) ? 4 : -1;
    if (rank < 0) return;
    candidates.push({ type, id, title, cwd, context, projectId, rank, titleKey, dirKey, timestamp });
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
  const order = (a, b) => a.rank - b.rank || b.timestamp - a.timestamp || a.title.localeCompare(b.title, locale) || compareId(a, b);
  const hits = { projects: [], sessions: [] };
  for (const x of candidates.sort(order)) {
    const duplicate = titleCounts.get(x.titleKey) > 1;
    const sameTail = directoryCounts.get(x.dirKey) > 1;
    const date = dateFor(x.timestamp);
    const projectPath = x.rank === 4 && !textKey(x.context).includes(query) && byId.get(x.projectId)?.cwd;
    const tail = pathTail(x.cwd);
    // A directory hit can be outside the two components normally displayed.
    const path = (duplicate && sameTail) || (x.rank === 3 && !pathKey(tail).includes(pathQuery)) ? x.cwd : tail;
    const meta = [x.context, projectPath, (duplicate || x.rank === 3) && path].filter(Boolean);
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
  if (key.length === text.length && !/[\p{M}\u200d\u{1F3FB}-\u{1F3FF}]/u.test(text)) return [start, end];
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
    const match = needle && matchRange(text.slice(offset), needle, path);
    if (!match) { node.textContent = text; return node; }
    const [start, end] = match.map(i => i + offset);
    // Preserve spaces next to the mark without introducing multi-line rows.
    text = text.replace(/[\r\n\t]/g, ' ');
    node.className += ' has-match';
    if (start) node.append(el('span', '', text.slice(0, start)));
    node.append(el('mark', '', text.slice(start, end)));
    if (end < text.length) node.append(el('span', '', text.slice(end)));
    return node;
  }
  function renderLabels(option, hit, needle) {
    const titleHit = hit.rank < 3;
    const pathHit = hit.rank === 3 || (hit.rank === 4 && !textKey(hit.context).includes(needle));
    const offset = pathHit && hit.context ? hit.context.length + ' · '.length : 0;
    const title = label(hit.title, 'sidebar-search-title', titleHit && needle);
    option.replaceChildren(title);
    if (hit.detail) option.append(label(hit.detail, 'sidebar-search-context', !titleHit && needle, offset, pathHit));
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
  results.append(message, list);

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
    if (top < visibleTop) return top - visibleTop;
    return Math.max(0, bottom - visibleBottom);
  }
  function render() {
    if (!open || composing) return;
    const locale = lang.value;
    const needle = textKey(query);
    const hits = findSidebarItems(projects, sessions, query, t, locale);
    const missingLabel = query.trim() ? 'sidebar.find.noMatch' : 'sidebar.find.hint';
    const next = JSON.stringify([locale, !hits.projects.length && !hits.sessions.length && missingLabel,
      ...Object.values(hits).map(choices => choices.map(x => [keyOf(x), x.projectId, x.title, x.detail, x.cwd]))]);
    const reset = queryChanged;
    queryChanged = false;
    if (next === signature) {
      // Presentation is unchanged, but callers should get the latest hit
      // (for example, when its timestamp or search rank changed).
      let index = 0;
      for (const choices of Object.values(hits)) for (const hit of choices) {
        const entry = entries[index++];
        if (reset || hit.rank !== entry.hit.rank) renderLabels(entry.node, hit, needle);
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
      group.setAttribute('role', 'group');
      group.setAttribute('aria-labelledby', heading.id);
      group.append(heading);
      for (const hit of choices) {
        const option = el('div', 'sidebar-search-option');
        option.id = `${list.id}-${entries.length}`;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', 'false');
        option.title = [hit.title, hit.detail, hit.cwd].filter(Boolean).join('\n');
        renderLabels(option, hit, needle);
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
    message.hidden = !!entries.length;
    message.textContent = entries.length ? '' : t(missingLabel);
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
    if (!open || !['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(event.key)) return;
    // Escape during composition belongs to the IME, not the active conversation.
    event.stopPropagation();
    if (composing || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    if (event.key === 'Escape') { onDismiss(); return; }
    if (!entries.length) return;
    const i = activeIndex;
    if (event.key === 'Enter') { if (i >= 0) onSelect(entries[i].hit); return; }
    const next = Math.max(0, Math.min(entries.length - 1, i + (event.key === 'ArrowDown' ? 1 : -1)));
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
