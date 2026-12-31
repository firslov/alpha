// Actual composer markup and stylesheet order, isolated from sessions and model calls.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { pathToFileURL } = require('node:url');
const assert = require('node:assert/strict');
const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-composer-ui-'));
app.setPath('userData', profile);
const watchdog = setTimeout(() => app.exit(1), 30000);
let win;
app.whenReady().then(async () => {
  try {
    const html = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
    const styles = [...html.matchAll(/<link\b[^>]*href="(\/css\/[^\"]+\.css)"[^>]*>/g)]
      .map(m => `<link rel="stylesheet" href="${pathToFileURL(path.join(root, 'web', m[1]))}">`).join('');
    const form = html.match(/<form class="live-input" id="form">[\s\S]*?<\/form>/)?.[0];
    assert.ok(form && styles, 'Missing real composer fixture');
    const fixture = path.join(profile, 'fixture.html');
    fs.writeFileSync(fixture, `<!doctype html><meta charset="utf-8">${styles}<style>*{transition:none!important;animation:none!important}</style><div class="live-wrap"><div class="composer-stage">${form}</div></div>`);
    win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false } });
    await win.loadFile(fixture);
    const run = code => win.webContents.executeJavaScript(code);
    const source = fs.readFileSync(path.join(root, 'web/js/composer.js'), 'utf8');
    const compress = source.slice(source.indexOf('const MAX_IMAGE_PX'), source.indexOf('const addImage ='));
    assert(await run(`(async()=>{
      ${compress}
      const canvas=document.createElement('canvas');canvas.width=3000;canvas.height=1;
      const file=new File([await new Promise(r=>canvas.toBlob(r))],'large.gif',{type:'image/gif'});
      const image=await compressImage(file);
      canvas.width=8;
      const unknown=await compressImage(new File([await new Promise(r=>canvas.toBlob(r,'image/jpeg'))],'unnamed'));
      const small=await compressImage(new File([await new Promise(r=>canvas.toBlob(r))],'small.gif',{type:'image/gif'}));
      if (small.mimeType!=='image/png') throw Error('Small PNG labelled '+small.mimeType);
      const jpg=await new Promise(r=>canvas.toBlob(r,'image/jpeg'));
      const original=await compressImage(jpg);
      return [image,unknown,small].every(i=>i.mimeType==='image/png' && i.data.startsWith('iVBOR'))
        && original.mimeType==='image/jpeg' && original.data===btoa(String.fromCharCode(...new Uint8Array(await jpg.arrayBuffer())));
    })()`),'GIF fallback and an untyped JPEG must both be encoded as the reported PNG type');
    const debug = win.webContents.debugger;
    debug.attach('1.3');
    await debug.sendCommand('DOM.enable');
    await debug.sendCommand('CSS.enable');
    assert.doesNotMatch(html, /\busage-strip\b/, 'no status strip or collapse button, including in session templates');
    assert(await run(`(() => {
      const rail = document.querySelector('#form .composer-rail');
      const chip = rail.querySelector('.composer-rail-left button.usage-model-balance[type=button]');
      const right = rail.querySelector('.composer-rail-right');
      return chip.ariaExpanded === 'false' && chip.getAttribute('aria-haspopup') === 'dialog' &&
        chip.querySelector('.cm-fast[hidden] svg[aria-hidden=true] path') && !chip.querySelector('.cm-fast').textContent.trim() && chip.querySelector('.cm-effort[hidden]') &&
        rail.querySelector('.composer-rail-left #composer-media-slot') && right.querySelector('#delivery-mode[hidden]') &&
        right.querySelector('#composer-stop-btn[type=button][hidden]') && right.querySelector('#composer-telemetry-btn[type=button][hidden]') &&
        right.lastElementChild.matches('button#send-btn[type=submit]') &&
        getComputedStyle(document.querySelector('#composer-help .composer-keyboard')).display === 'none';
    })()`), 'real composer has a single rail with the picker on the left and send last on the right');
    await run(`(() => {
      const chip = document.querySelector('#form .usage-model-balance');
      chip.hidden = false;
      chip.querySelector('.cm-name').textContent = 'Choose model';
      chip.addEventListener('click', () => chip.dataset.clicked = 'yes');
      document.querySelector('#query').focus();
    })()`);
    const key = async (key, code) => {
      await debug.sendCommand('Input.dispatchKeyEvent', {type:'keyDown', key, code:key, windowsVirtualKeyCode:code, text:key === 'Enter' ? '\r' : ''});
      await debug.sendCommand('Input.dispatchKeyEvent', {type:'keyUp', key, code:key, windowsVirtualKeyCode:code});
    };
    await key('Tab', 9);
    assert(await run("document.activeElement.matches('.usage-model-balance')"), 'Tab reaches model picker');
    await key('Enter', 13);
    assert.equal(await run("document.querySelector('.usage-model-balance').dataset.clicked"), 'yes', 'Enter activates model picker');
    const { root: dom } = await debug.sendCommand('DOM.getDocument');
    for (const [theme, expectedFocusBg] of [['light', 'rgb(255, 255, 255)'], ['dark', 'rgb(46, 48, 43)'], ['blue', 'rgb(255, 255, 255)']]) {
      const { nodeId: queryId } = await debug.sendCommand('DOM.querySelector', { nodeId: dom.nodeId, selector: '#query' });
      await debug.sendCommand('CSS.forcePseudoState', { nodeId: queryId, forcedPseudoClasses: ['focus', 'focus-visible'] });
      const focused = await run(`(() => {
        document.documentElement.dataset.theme = ${JSON.stringify(theme)};
        const form = document.getElementById('form'), input = document.getElementById('query');
        input.removeAttribute('data-ui-input-focus-ring');
        input.focus();
        const q = getComputedStyle(input), f = getComputedStyle(form);
        const out = {
          qShadow: q.boxShadow, qOutline: q.outlineStyle, qRadius: q.borderTopLeftRadius,
          fBg: f.backgroundColor, fShadow: f.boxShadow, fBorder: f.borderTopColor,
        };
        input.setAttribute('data-ui-input-focus-ring', 'true');
        out.qRingShadow = q.boxShadow;
        out.qRingOutline = q.outlineStyle;
        out.fRingShadow = f.boxShadow;
        out.fRingBorder = f.borderTopColor;
        input.removeAttribute('data-ui-input-focus-ring');
        return out;
      })()`);
      await debug.sendCommand('CSS.forcePseudoState', { nodeId: queryId, forcedPseudoClasses: [] });
      assert.equal(focused.qShadow, 'none', `${theme}: #query must not inherit global focus-visible box-shadow`);
      assert.equal(focused.qOutline, 'none', `${theme}: #query must not draw an inner outline`);
      assert.equal(focused.qRadius, '0px', `${theme}: #query must not draw an inner rounded box`);
      assert.equal(focused.fBg, expectedFocusBg, `${theme}: .live-input focus background must match theme`);
      assert.notEqual(focused.fShadow, 'none', `${theme}: .live-input keeps specular elevation shadow on focus`);
      assert.equal(focused.qRingShadow, 'none', `${theme}: focus-ring pref must not draw inner shadow on #query`);
      assert.equal(focused.qRingOutline, 'none', `${theme}: focus-ring pref must not draw inner outline on #query`);
      assert.notEqual(focused.fRingShadow, focused.fShadow, `${theme}: focus-ring pref reinforces outer shell`);
    }
    const { nodeId } = await debug.sendCommand('DOM.querySelector', { nodeId: dom.nodeId, selector: '#send-btn' });
    let checked = 0;
    for (const theme of ['light', 'dark']) for (const shell of [false, true]) {
      for (const state of ['send', 'disabled', 'busy']) for (const focus of ['none', 'input', 'button']) {
        if (state === 'disabled' && focus === 'button') continue;
        for (const hover of [false, true]) {
          const label = JSON.stringify({ theme, shell, state, focus, hover });
          await debug.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: hover ? ['hover'] : [] });
          const result = await run(`(() => {
            document.documentElement.dataset.theme = ${JSON.stringify(theme)};
            const form = document.getElementById('form'), btn = document.getElementById('send-btn'), input = document.getElementById('query');
            form.classList.toggle('shell-mode', ${shell});
            btn.classList.toggle('busy', ${state === 'busy'});
            btn.disabled = ${state === 'disabled'};
            input.value = ${JSON.stringify(state === 'disabled' ? '' : shell ? '! pwd' : 'Hello')};
            document.activeElement?.blur();
            if (${focus === 'input'}) input.focus();
            if (${focus === 'button'}) btn.focus();
            const resolve = token => {
              const probe = document.createElement('span'); probe.style.color = 'var(' + token + ')'; form.append(probe);
              const color = getComputedStyle(probe).color; probe.remove(); return color;
            };
            const arrow = getComputedStyle(btn.querySelector('.send-arrow')), stop = getComputedStyle(btn.querySelector('.send-stop'));
            return { color: getComputedStyle(btn).color, background: getComputedStyle(btn).backgroundColor,
              expected: resolve(${JSON.stringify(state === 'disabled' ? '--text-faint' : state === 'busy' ? '--red' : '--on-accent')}),
              arrow: arrow.display, stroke: arrow.stroke, stop: stop.display, fill: stop.fill,
              focused: form.matches(':focus-within'), hovered: btn.matches(':hover') };
          })()`);
          assert.equal(result.focused, focus !== 'none', label);
          assert.equal(result.hovered, hover, label);
          assert.equal(result.color, result.expected, label);
          assert.notEqual(result.color, result.background, label);
          if (state === 'busy') {
            assert.equal(result.arrow, 'none', label);
            assert.notEqual(result.stop, 'none', label);
            assert.equal(result.fill, result.expected, label);
          } else {
            assert.notEqual(result.arrow, 'none', label);
            assert.equal(result.stop, 'none', label);
            assert.equal(result.stroke, result.expected, label);
          }
          checked++;
        }
      }
    }
    console.log(`PASS ${checked} composer states: light/dark, normal/shell, send/disabled/stop, focus and hover`);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
  }
}).then(() => finish(0), error => { console.error(error); finish(1); });
function finish(code) {
  clearTimeout(watchdog);
  fs.rmSync(profile, { recursive: true, force: true });
  app.exit(code);
}
