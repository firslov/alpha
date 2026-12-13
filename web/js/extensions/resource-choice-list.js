const node = (tag, cls, text) => {
  const el = document.createElement(tag); el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
};

export function validateChoiceList(field) {
  const text = (value, max) => typeof value === 'string' && value.length <= max;
  const { options, maxSelected = 100, value = '' } = field;
  if (!Number.isInteger(maxSelected) || maxSelected < 1 || maxSelected > 100 || !text(value, 20100) ||
      !Array.isArray(options) || options.length > 500 || options.some(o => !o || !text(o.value, 200) || !o.value.trim() ||
        /[\x00-\x1f\x7f]/.test(o.value) || !text(o.label, 200) || (o.detail !== undefined && !text(o.detail, 240))) ||
      new Set(options.map(o => o.value)).size !== options.length ||
      ['addLabel', 'searchLabel', 'emptyLabel'].some(key => field[key] !== undefined && !text(field[key], 160))) throw Error('Invalid plugin choices');
  const ids = new Set(options.map(o => o.value));
  const selected = value ? value.split('\n') : [];
  if (selected.length > maxSelected || new Set(selected).size !== selected.length || selected.some(id => !ids.has(id)))
    throw Error('Invalid selected plugin choices');
}

/** A search and selection draft only; selecting never dispatches an action. */
export function renderChoiceList(field, draft, local, focusKeys, key) {
  const group = node('fieldset', 'plugin-config-label resource-choices');
  group.append(node('legend', 'resource-choices-title', field.label));
  const control = node('input', ''); control.type = 'hidden';
  const list = node('ul', 'resource-choice-list');
  const empty = node('p', 'extension-resource-detail', field.emptyLabel ?? local('尚未选择', 'No selection yet'));
  const picker = node('details', 'resource-choice-picker');
  const toggle = node('summary', 'p-btn resource-choice-toggle', field.addLabel ?? local('添加', 'Add'));
  focusKeys.set(toggle, key + ':open');
  const search = node('input', 'p-input resource-choice-search'); search.type = 'search';
  search.autocomplete = 'off'; search.spellcheck = false;
  search.placeholder = field.searchLabel ?? local('搜索', 'Search');
  search.setAttribute('aria-label', search.placeholder);
  focusKeys.set(search, key + ':search');
  search.value = draft?.picker?.query ?? '';
  picker.open = draft?.picker?.open === true;
  if (draft?.picker?.selection) search.setSelectionRange(...draft.picker.selection);
  const results = node('ul', 'resource-choice-results');
  const notice = node('p', 'extension-resource-detail resource-choice-notice'); notice.setAttribute('role', 'status');
  picker.append(toggle, search, results, notice);
  group.append(control, list, empty, picker);
  const app = new Map(field.options.map(o => [o.value, o]));
  const values = String(draft?.value ?? field.value ?? '').split('\n').filter(Boolean);
  // A partial rescan must not silently remove a selection. Missing IDs are
  // removable only; the host still rejects new IDs absent from its catalog.
  if (draft && field.id === 'allowedApps') {
    for (const value of values) if (!app.has(value)) app.set(value, {
      value, label: value, detail: local('未找到，请刷新或移除', 'Not found; refresh or remove'),
    });
  }
  const selected = new Set(values.filter(v => app.has(v)));
  const max = field.maxSelected ?? 100;
  const caption = option => {
    const label = node('span', 'resource-choice-caption');
    if (field.id === 'allowedApps') {
      const png = typeof option.icon === 'string' && option.icon.length <= 6144 && /^iVBOR[\w+/]+=*$/.test(option.icon);
      const icon = node(png ? 'img' : 'span', 'resource-app-icon');
      if (png) { icon.src = 'data:image/png;base64,' + option.icon; icon.alt = ''; }
      else icon.textContent = Array.from(option.label)[0] || '·';
      icon.setAttribute('aria-hidden', 'true'); label.append(icon);
    }
    label.append(node('span', 'resource-choice-name', option.label));
    if (option.detail) label.append(node('span', 'resource-choice-detail', option.detail));
    return label;
  };
  const drawResults = () => {
    if (!picker.open) return;
    const query = search.value.trim().toLocaleLowerCase();
    const matches = field.options.filter(o => !selected.has(o.value) && [o.label, o.detail, o.value].some(v => v?.toLocaleLowerCase().includes(query)));
    const shown = [], limit = 48;
    results.replaceChildren();
    if (selected.size < max) {
      for (const option of matches.slice(0, limit)) {
        const row = node('li', ''), add = node('button', 'resource-choice-add'); add.type = 'button';
        add.append(caption(option), node('span', 'resource-choice-plus', '+'));
        add.lastChild.setAttribute('aria-hidden', 'true');
        add.onclick = () => {
          if (selected.size >= max || add.disabled) return;
          const focused = document.activeElement === add;
          selected.add(option.value); update();
          if (focused) search.focus({ preventScroll: true });
        };
        row.append(add); shown.push(row);
      }
      results.append(...shown);
    }
    results.hidden = !shown.length;
    notice.textContent = selected.size >= max ? local(`最多已选择 ${max} 项`, `${max} selections allowed`)
      : !matches.length ? local('没有可添加的匹配项', 'No matching options to add')
      : matches.length > limit ? local('继续输入以缩小范围', 'Keep typing to narrow the list') : '';
    notice.hidden = !notice.textContent;
  };
  const draw = () => {
    control.value = [...selected].join('\n');
    list.replaceChildren();
    for (const value of selected) {
      const option = app.get(value), row = node('li', 'resource-choice-row');
      const remove = node('button', 'p-btn resource-choice-remove', local('移除', 'Remove'));
      remove.type = 'button'; remove.setAttribute('aria-label', local(`移除 ${option.label}`, `Remove ${option.label}`));
      focusKeys.set(remove, key + ':remove:' + value);
      remove.onclick = () => {
        const focused = document.activeElement === remove;
        const index = [...selected].indexOf(value);
        selected.delete(value); update();
        if (focused && !group.hidden) (list.querySelectorAll('button')[Math.min(index, selected.size - 1)] ?? toggle).focus({ preventScroll: true });
      };
      row.append(caption(option), remove); list.append(row);
    }
    list.hidden = !selected.size; empty.hidden = Boolean(selected.size);
    drawResults();
  };
  const update = () => {
    draw();
    control.dispatchEvent(new Event('change', { bubbles: true }));
  };
  picker.addEventListener('toggle', () => { if (picker.open) { drawResults(); if (document.activeElement === toggle) search.focus({ preventScroll: true }); } });
  search.addEventListener('input', drawResults);
  search.addEventListener('keydown', event => {
    if (event.key === 'Enter') event.preventDefault();
  });
  picker.addEventListener('keydown', event => {
    if (event.key === 'Escape' && picker.open) { event.stopPropagation(); event.preventDefault(); picker.open = false; toggle.focus(); }
  });
  draw();
  const readPickerDraft = () => ({
    open: picker.open,
    query: search.value,
    selection: document.activeElement === search ? [search.selectionStart, search.selectionEnd, search.selectionDirection] : undefined,
  });
  return { group, control, readPickerDraft };
}
