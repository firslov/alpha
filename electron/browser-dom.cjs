// These functions run in a Chromium isolated world. Plugins never supply page scripts.
const { randomUUID } = require('node:crypto');
const { editorOperation, createEditorBinding } = require('./browser-editor.cjs');

function targetOperation(action, value, expected, dailyRequested) {
  const node = this;
  if (
    !(node instanceof HTMLElement || (action === 'bounds' && node instanceof SVGElement)) ||
    node.ownerDocument !== document ||
    window !== top ||
    !node.isConnected ||
    node.matches(':disabled')
  )
    return { blocked: 'Element unavailable. Observe the page again.' };
  // Walk the composed tree, including assigned slots and their hosts. Native
  // accessors also work on forms with controls named "matches" or "parentNode".
  const parentOf = Object.getOwnPropertyDescriptor(Node.prototype, 'parentNode').get;
  const slotOf = Object.getOwnPropertyDescriptor(Element.prototype, 'assignedSlot').get;
  for (let el = node; el && el !== document; ) {
    if (el instanceof ShadowRoot) {
      el = el.host;
      continue;
    }
    if (Element.prototype.matches.call(el, '[hidden],[inert],[aria-disabled="true" i]'))
      return { blocked: 'Element unavailable. Observe the page again.' };
    el = slotOf.call(el) || parentOf.call(el);
  }
  const rect = node.getBoundingClientRect();
  if (!rect.width || !rect.height || getComputedStyle(node).visibility !== 'visible')
    return { blocked: 'Element is hidden.' };
  if (action === 'bounds') return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  const tag = node.localName;
  const field =
    tag === 'textarea' || (tag === 'input' && ['text', 'email', 'search', 'tel', 'url'].includes(node.type));
  const sensitive = (el) =>
    el.type === 'password' || el.type === 'file' || /password|one-time-code|cc-/.test(el.autocomplete || '');
  if (action === 'upload' && !(tag === 'input' && node.type === 'file' && !node.webkitdirectory))
    return { blocked: 'Select a visible, single file upload control.' };
  const writing = action === 'fill' || action === 'write';
  if (writing && (!field || node.readOnly || sensitive(node)))
    return { blocked: 'Use manual control for this field.' };
  let requestedValue;
  if (writing) {
    // Native value setters normalize text but bypass the editor's maxlength.
    // Measure the value this field type would store, without touching the live draft.
    const probe = document.createElement(tag);
    if (tag === 'input') {
      probe.type = node.type;
      probe.multiple = node.multiple;
    }
    probe.value = value;
    // Textarea values use LF by HTML convention. For ordinary inputs, a
    // write must preserve the requested text, unlike a browser_act fill.
    requestedValue = action === 'fill' ? probe.value : tag === 'textarea' ? value.replace(/\r\n?/g, '\n') : value;
    if (probe.value !== requestedValue)
      return { blocked: 'This field cannot preserve the requested text. Use a textarea or supported editor.' };
    if (node.maxLength >= 0 && requestedValue.length > node.maxLength)
      return { blocked: 'Text exceeds the field’s maximum length.' };
  }
  if (
    action === 'click' &&
    !(
      tag === 'button' ||
      tag === 'a' ||
      (tag === 'input' && ['button', 'submit', 'checkbox', 'radio'].includes(node.type)) ||
      (!['input','textarea','select','option'].includes(tag) && !node.isContentEditable &&
        ['button','link','checkbox','radio','menuitem','menuitemcheckbox','menuitemradio','option','tab','switch','combobox','treeitem'].includes(node.getAttribute('role')))
    )
  )
    return { blocked: 'Unsupported control.' };
  if (action === 'key' && (!['Escape','ArrowUp','ArrowDown'].includes(value) ||
      !node.matches('[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]') ||
      !node.closest('[role="menu"],[role="menubar"]') || node.getRootNode().activeElement !== node ||
      node.isContentEditable || node.matches('input,textarea,select') || node.form || node.closest('form')))
    return { blocked: 'Only focused menu items support navigation. Observe again.' };
  const form = node.form || node.closest('form');
  // HTML forms expose named controls as properties (including "action", "method" and "elements").
  const formProperty = (key) =>
    Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, key).get.call(form);
  const fields = [];
  // Kept inside the host's comparison key. Never include hidden values in a
  // permission card, tool result or error, including on a failed recheck.
  const controls = [];
  if (action === 'click' && form) {
    for (const el of formProperty('elements')) {
      if (el.matches(':disabled')) continue;
      // A form-associated custom element can submit arbitrary entries through
      // ElementInternals.setFormValue(), independently of its public .value.
      if (el.localName.includes('-'))
        return { blocked: 'Use manual control for forms containing custom fields.' };
      if (['submit', 'image', 'button', 'reset'].includes(el.type)) continue;
      if (['checkbox', 'radio'].includes(el.type) && !el.checked) continue;
      if (sensitive(el) && el.type !== 'file') return { blocked: 'Use manual control for this form.' };
      const values =
        el.type === 'file' ? Array.from(el.files || [], f => `${f.name} (${f.size} bytes)`) : el.localName === 'select'
          ? Array.from(el.selectedOptions)
              .filter((option) => !option.matches(':disabled'))
              .map((option) => option.value)
          : [String(el.value ?? '')];
      controls.push([el.name, el.type, values]);
      if (el.type === 'hidden') continue;
      const label = el.labels?.[0]?.innerText || el.name || el.id || el.type;
      for (const val of values) {
        if (val.length > 262144 || fields.length >= 15)
          return { blocked: 'Use manual control for long forms.' };
        fields.push([label, val.length > 1000 ? val.slice(0, 240).toWellFormed() + `… (${val.length} characters; full value checked before submission)` : val]);
      }
    }
  }
  const checked =
    tag === 'input' && ['radio', 'checkbox'].includes(node.type)
      ? node.indeterminate && node.type === 'checkbox'
        ? 'mixed'
        : node.checked
      : node.getAttribute('aria-checked');
  // IDs are local to a document or shadow root. An unattended grant must
  // distinguish two instances of the same component, including after a reload.
  function stableButtonPath() {
    const path = [];
    for (let el = node; ; ) {
      if (!el.id) return null;
      const root = el.getRootNode(),
        selector = '#' + CSS.escape(el.id);
      const matches = root.querySelectorAll(selector);
      if (matches.length !== 1 || matches[0] !== el) return null;
      path.unshift(el.localName + selector);
      if (root === document) return path;
      if (!(root instanceof ShadowRoot)) return null;
      el = root.host;
    }
  }
  const dailyPath =
    dailyRequested && tag === 'button' && node.type === 'button' && !form ? stableButtonPath() : null;
  // A submitter with formaction="" overrides the form action with the current document.
  const destination =
    node.href ||
    (form &&
      (node.hasAttribute('formaction') && 'formAction' in node ? node.formAction : formProperty('action'))) ||
    '';
  const identity = JSON.stringify([
    dailyPath,
    checked,
    writing ? node.value : null,
    action === 'upload' ? [node.accept, node.multiple, node.webkitdirectory, Array.from(node.files || [], f => [f.name, f.size, f.lastModified])] : null,
    location.href,
    tag,
    node.id,
    node.type,
    node.getAttribute('aria-label'),
    node.getAttribute('role'), node.getAttribute('aria-expanded'), node.getAttribute('aria-selected'),
    node.closest('[role="row"],tr,li,[role="listitem"]')?.innerText?.slice(0,320),
    node.innerText?.slice(0, 240),
    node.href,
    form && formProperty('action'),
    destination,
    form && [
      formProperty('method'),
      formProperty('enctype'),
      formProperty('target'),
      formProperty('noValidate'),
      node.formMethod,
      node.formEnctype,
      node.formTarget,
      node.formNoValidate,
      node.name,
      node.value,
    ],
    controls,
    fields,
  ]);
  // querySelector does not cross shadow boundaries. Inspect open component trees
  // and any enclosing closed root of the resolved button, only for recurring clicks.
  function hasEditor() {
    const selector =
      'input,textarea,select,form,[contenteditable=""],[contenteditable="true" i],[contenteditable="plaintext-only" i]';
    const roots = new Set([document]);
    for (let root = node.getRootNode(); root instanceof ShadowRoot; root = root.host.getRootNode())
      roots.add(root);
    for (const root of roots) {
      if (root.querySelector(selector)) return true;
      for (const element of root.querySelectorAll('*')) if (element.shadowRoot) roots.add(element.shadowRoot);
    }
    return false;
  }
  const dailyEligible = !!dailyPath && action === 'click' && !hasEditor();
  if (expected === null)
    return {
      identity,
      fields,
      dailyEligible,
      dailyPath,
      checked,
      destination,
    };
  if (identity !== expected.identity || (expected.daily && !dailyEligible)) return { changed: true };
  node.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const box = node.getBoundingClientRect();
  const geometry = [box.left, box.top, box.width, box.height];
  if (expected.geometry && geometry.some((v, i) => Math.abs(v - expected.geometry[i]) > 0.5))
    return { changed: true };
  const left = Math.max(0, box.left), visibleTop = Math.max(0, box.top);
  const width = Math.min(innerWidth, box.right) - left, height = Math.min(innerHeight, box.bottom) - visibleTop;
  // Every point must reach the same node through all enclosing shadow hosts.
  const reachable = ([dx, dy]) => {
    const x = left + dx * width, y = visibleTop + dy * height;
    let target = node;
    for (;;) {
      const root = target.getRootNode();
      const hit = root.elementFromPoint(x, y);
      if (!hit || !target.contains(hit)) return false;
      if (!(root instanceof ShadowRoot)) return true;
      target = root.host;
    }
  };
  const points = [[.5,.5],[.2,.5],[.8,.5],[.5,.2],[.5,.8],[.2,.2],[.8,.2],[.2,.8],[.8,.8]];
  if (width <= 0 || height <= 0 || !points.some(reachable))
    return { blocked: 'Control is covered. Use manual control.', covered: true };
  if (expected.probe) return { geometry };
  if (action === 'upload') return { ready: true };
  if (action === 'key') {
    node.dispatchEvent(new KeyboardEvent('keydown', { key:value, code:value, bubbles:true, cancelable:true, composed:true }));
    return { performed:true };
  }
  if (action === 'click') node.click();
  else {
    const proto = tag === 'textarea' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value').set.call(node, value);
    node.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        composed: true,
        inputType: 'insertReplacementText',
        data: node.value,
      }),
    );
    node.dispatchEvent(new Event('change', { bubbles: true }));
  }
  if (action === 'fill') {
    const probe = document.createElement(tag);
    if (tag === 'input') { probe.type = node.type; probe.multiple = node.multiple; }
    probe.value = value;
    return { verified: node.value === probe.value, actualValue: String(node.value).slice(0, 262145) };
  }
  if (action === 'write')
    return { verified: node.value === requestedValue, actualValue: String(node.value).slice(0, 262145) };
  return true;
}

const interactive = new Set(['button', 'link', 'textbox', 'searchbox', 'checkbox', 'radio',
  'menuitem', 'menuitemcheckbox', 'menuitemradio', 'option', 'tab', 'switch', 'combobox', 'treeitem']);
const regions = new Set(['menu','menubar','dialog','alertdialog','row','listitem','tree','listbox','tablist']);
function axState(n) {
  const state = {};
  for (const p of n.properties || []) {
    if (['expanded','selected'].includes(p.name) && typeof p.value?.value === 'boolean') state[p.name] = p.value.value;
  }
  return state;
}
function checkedState(node) {
  const value = node.properties?.find((p) => p.name === 'checked')?.value?.value;
  if (value === undefined || value === 'mixed') return value;
  return value === true || value === 'true';
}
// CDP cannot cancel an individual command. Race only the read, not the
// snapshot or its caller: a late reply must never publish refs or dispatch.
function readAX(page, signal, method, args, timeoutMs = 1000) {
  signal.throwIfAborted();
  let abort, timer;
  return new Promise((resolve, reject) => {
    abort = () => reject(signal.reason);
    timer = setTimeout(() => reject(Object.assign(Error('Accessibility observation timed out.'), { code: 'BROWSER_AX_TIMEOUT' })), timeoutMs);
    signal.addEventListener('abort', abort, { once: true });
    page.command(method, args).then(resolve, reject);
  }).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  });
}

async function snapshot(page, check, signal, references = true, treeTimeoutMs) {
  const { nodes } = await readAX(page, signal, 'Accessibility.getFullAXTree', undefined, treeTimeoutMs);
  check();
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const items = [],
    refs = new Map(),
    prefix = randomUUID().slice(0, 12);
  // Reconcile only consecutive live snapshots. Never look up a replacement by label.
  const prior = new Map();
  if (references) for (const [ref, entry] of page.refs) prior.set(entry.node, { ref, entry });
  let truncated = false;
  function visit(id, context = '') {
    const n = byId.get(id);
    if (!n) return;
    if (items.length >= 1200) {
      truncated = true;
      return;
    }
    const role = n.role?.value,
      name = String(n.name?.value || '')
        .trim()
        .slice(0, 320);
    if (['Iframe', 'IframePresentational', 'InlineTextBox'].includes(role)) return;
    const edit = n.properties?.some((p) => p.name === 'editable' && p.value?.value);
    const visual = !!page.vision && ['Canvas', 'image', 'img'].includes(role);
    if (
      !n.ignored &&
      (visual || interactive.has(role) || ['heading', 'StaticText', 'status', 'alert'].includes(role)) &&
      (name || visual || interactive.has(role))
    ) {
      const item = { role, name, ...axState(n) };
      if (interactive.has(role) && n.properties?.some(p => p.name === 'focused' && p.value?.value === true))
        item.focused = true;
      if (context && interactive.has(role)) item.context = context;
      const checked = checkedState(n);
      if (checked !== undefined) item.checked = checked;
      if (n.properties?.some((p) => p.name === 'disabled' && p.value?.value)) item.disabled = true;
      if (visual) item.screenshotOnly = true;
      if (references && !item.disabled && (visual || interactive.has(role)) && n.backendDOMNodeId) {
        const node = n.backendDOMNodeId;
        const url = n.properties?.find(p => p.name === 'url')?.value?.value;
        const old = prior.get(node);
        const state = JSON.stringify(axState(n));
        const same = old && old.entry.context === context && old.entry.state === state && old.entry.role === role && old.entry.name === name &&
          old.entry.checked === checked && old.entry.url === url && name.length < 320;
        item.ref = same ? old.ref : prefix + '-' + (refs.size + 1);
        refs.set(item.ref, { node, role, name, checked, url, state, context, screenshotOnly: visual });
      }
      items.push(item);
    }
    // Text descendants of fields can contain the human's current input.
    if (edit || (interactive.has(role) && role !== 'treeitem')) return;
    if (regions.has(role) && !n.ignored) {
      // Use named containers or a non-editable heading/link, not arbitrary field contents.
      const label = (role === 'row' || role === 'listitem')
        ? (n.childIds || []).map(k => byId.get(k)).find(c => ['link','heading','rowheader','StaticText'].includes(c?.role?.value))?.name?.value || n.name?.sources?.find(s => s.type === 'attribute')?.value?.value
        : name;
      context = [context, label ? `${role}: ${String(label).slice(0,96)}` : role].filter(Boolean).join(' / ').slice(-180);
    }
    for (const child of n.childIds || []) visit(child, context);
  }
  if (nodes.length) visit(nodes[0].nodeId);
  if (references) page.refs = refs;
  const url = new URL(page.contents.getURL());
  return { url: url.origin + url.pathname, items, truncated };
}

async function resolveTarget(page, ref, check, signal, dailyRequested) {
  const entry = page.refs.get(ref);
  if (!entry) throw Error(page.consumed?.has(ref) ? 'Consumed element reference. Observe again.' : 'Expired element reference. Observe again.');
  const { frameTree } = await page.command('Page.getFrameTree');
  const world = await page.command('Page.createIsolatedWorld', {
    frameId: frameTree.frame.id,
    worldName: 'alpha browser controls',
  });
  const { object } = await page.command('DOM.resolveNode', {
    backendNodeId: entry.node,
    executionContextId: world.executionContextId,
  });
  let editorObject, editorBinding;
  const call = async (action, value, expected, beforeDispatch) => {
    if (action !== 'bounds' && !interactive.has(entry.role)) throw Error('This reference is for screenshots only.');
    const { nodes } = await readAX(page, signal, 'Accessibility.getPartialAXTree', {
      backendNodeId: entry.node,
      fetchRelatives: false,
    });
    if (
      !nodes.some(
        (n) =>
          !n.ignored &&
          !n.properties?.some((p) => p.name === 'disabled' && p.value?.value) &&
          n.backendDOMNodeId === entry.node && JSON.stringify(axState(n)) === entry.state &&
          n.properties?.find(p => p.name === 'url')?.value?.value === entry.url &&
          n.role?.value === entry.role &&
          checkedState(n) === entry.checked &&
          String(n.name?.value || '')
            .trim()
            .slice(0, 320) === entry.name,
      )
    )
      throw Error('Control changed. Observe again.');
    check();
    if (action === 'editor' && !editorObject) {
      editorObject = (await page.command('DOM.resolveNode', { backendNodeId: entry.node })).object;
      check();
      const binding = await page.command('Runtime.callFunctionOn', {
        objectId: editorObject.objectId, functionDeclaration: createEditorBinding.toString(), returnByValue: false,
      });
      editorBinding = binding.result;
      check();
      if (binding.exceptionDetails || !editorBinding?.objectId)
        throw Error('Unsupported code editor. Use a plain text field, file upload or manual control.');
    }
    beforeDispatch?.();
    const reply = await page.command('Runtime.callFunctionOn', {
      objectId: action === 'editor' ? editorObject.objectId : object.objectId,
      functionDeclaration: (action === 'editor' ? editorOperation : targetOperation).toString(),
      arguments: [{ value: action }, { value }, { value: expected }, action === 'editor'
        ? { objectId: editorBinding.objectId } : { value: dailyRequested }],
      returnByValue: true,
    });
    if (reply.exceptionDetails)
      throw Error(reply.exceptionDetails.exception?.description?.split('\n')[0] || 'Control unavailable.');
    return reply.result.value;
  };
  return {
    entry,
    call,
    async upload(file) {
      check();
      await page.command('DOM.setFileInputFiles', { objectId: object.objectId, files: [file] });
      const reply = await page.command('Runtime.callFunctionOn', { objectId: object.objectId,
        functionDeclaration: 'function(){return Array.from(this.files || [], f => ({name:f.name,size:f.size}));}', returnByValue: true });
      check();
      return reply.result.value;
    },
    release() {
      // Best-effort cleanup must not extend an AX timeout or an action result.
      for (const objectId of [object.objectId, editorObject?.objectId, editorBinding?.objectId].filter(Boolean))
        void page.command('Runtime.releaseObject', { objectId }).catch(() => {});
    },
  };
}

module.exports = { snapshot, resolveTarget };
