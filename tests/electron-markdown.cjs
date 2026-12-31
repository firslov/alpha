// Real Chromium rendering with local fixtures only; no user sessions or model calls.
const { app, BrowserWindow } = require('electron');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os'), http = require('node:http');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const root = path.resolve(__dirname, '..');
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ashub-markdown-ui-'));
app.setPath('userData', profile);
const watchdog = setTimeout(() => app.exit(1), 30000);
const fixtures = [
  { source: '**注意：**OBJ 包必须完整解压，保留其中的 PNG 和 EXR 贴图；STL 不含颜色。', expected: '注意：' },
  { source: '**接口：**API 返回值', expected: '接口：' },
  { source: '**没有证据覆盖的部分默认“未检查”，不是默认通过。**正式库分别登记。', expected: '没有证据覆盖的部分默认“未检查”，不是默认通过。' },
  { source: '- **执行：**5次续算全部退出0，峰值内存 **5.52 GiB**', expected: '执行：' },
  { source: '做到**均衡分 ≥8%、最强三年贡献 ≤55%**的新路径', expected: '均衡分 ≥8%、最强三年贡献 ≤55%' },
];
const equations = [String.raw`
\Delta P_{\mathrm{individual}}
=
\frac{N_{\mathrm{gain}}-N_{\mathrm{loss}}}
{N_{\mathrm{paired}}}\times100
`, String.raw`
\Delta P_{\mathrm{between}}
=
\frac{1}{K_E}\sum_{j=1}^{K_E}\Delta P_{E,j}
-
\frac{1}{K_C}\sum_{j=1}^{K_C}\Delta P_{C,j}
`].map(tex => tex.trim());
const displayText = `第一种：\n\n$$\n${equations[0]}\n$$\n\n第二种：\n\n\\[\n${equations[1]}\n\\]\n\n用于比较。`;
function verifyEquations(target) {
  if (target.querySelector('h1,h2') || target.textContent.includes('<span class="math-tex"')) throw Error('Markdown split a formula into a heading or literal markup');
  return [...target.querySelectorAll('.math-tex[data-display="1"]')].map(node => node.querySelector('.katex-display .katex') && node.dataset.tex);
}
let server, win;
app.whenReady().then(async () => {
  try {
    const desktop = fs.readFileSync(path.join(root, 'web/index.html'), 'utf8');
    const scripts = desktop.match(/<script\b[^>]*src="(?:\/vendor\/(?:marked\.min|dompurify\.min|katex\/katex\.min)|\/js\/markdown-compat)\.js"[^>]*><\/script>/g);
    assert.equal(scripts.length, 4);
    server = http.createServer((req, res) => {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      if (pathname === '/') {
        res.setHeader('Content-Type', 'text/html');
        return res.end(`<!doctype html><meta charset="utf-8">${scripts.join('')}<article id="reply"></article>`);
      }
      const file = path.resolve(root, 'web', '.' + pathname);
      if (!file.startsWith(path.join(root, 'web') + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        res.writeHead(404); return res.end();
      }
      res.setHeader('Content-Type', 'text/javascript'); res.end(fs.readFileSync(file));
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    win = new BrowserWindow({ show: false, webPreferences: { contextIsolation: true, nodeIntegration: false } });
    const run = code => win.webContents.executeJavaScript(code);
    for (const { source, expected } of fixtures) {
      await win.loadURL(`http://127.0.0.1:${server.address().port}/`);
      const result = await run(`(async () => {
        const { mdToHtml, renderMathIn } = await import('/js/utils.js');
        const { addReplyCopyBtn } = await import('/js/stream/reply.js');
        const raw = ${JSON.stringify(source)}, target = document.getElementById('reply');
        target.innerHTML = mdToHtml(raw);
        const strong = target.querySelector('strong')?.textContent;
        let copied = '';
        Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { copied = text; } } });
        addReplyCopyBtn(target, raw); target.querySelector('.reply-copy-btn').click(); await Promise.resolve();
        target.innerHTML = mdToHtml('$x^2$ ' + raw); renderMathIn(target);
        const math = !!target.querySelector('.katex');
        const mathBold = target.querySelector('strong')?.textContent;
        target.innerHTML = mdToHtml(raw + '<img src=x onerror="alert(1)"><script>alert(1)</' + 'script>');
        return { strong, copied, math, mathBold, unsafe: !!target.querySelector('script,[onerror]') };
      })()`);
      assert.equal(result.strong, expected);
      assert.equal(result.copied, source);
      assert.equal(result.math, true);
      assert.equal(result.mathBold, result.strong);
      assert.equal(result.unsafe, false);
      console.log('PASS desktop Chromium rendering, math, sanitization and raw copying');
      if (fs.existsSync(path.join(root, 'remote'))) {
        await win.loadFile(path.join(root, 'remote/public/index.html'));
        const mobile = await run(`(() => {
          const raw = ${JSON.stringify(source)};
          for (const c of raw) chunk(c); finishReply();
          const live = $('messages').querySelector('.reply strong')?.textContent;
          const target = document.createElement('article');
          renderMarkdown(target, raw); const history = target.querySelector('strong')?.textContent;
          renderMarkdown(target, raw + '<img src=x onerror="alert(1)"><script>alert(1)</' + 'script>');
          return { live, history, unsafe: !!target.querySelector('script,img,[onerror]') };
        })()`);
        assert.equal(mobile.live, result.strong);
        assert.equal(mobile.history, result.strong);
        assert.equal(mobile.unsafe, false);
        console.log('PASS remote Chromium streaming, history rendering and sanitization');
      } else console.log('SKIP remote website is not included in this checkout');
    }
    await win.loadURL(`http://127.0.0.1:${server.address().port}/`);
    assert.deepEqual(await run(`(async () => {
      const { mdToHtml, renderMathIn } = await import('/js/utils.js');
      const target = document.createElement('article');
      const cases = ${JSON.stringify([['> ```tex\n> $x$\n\n'],['unmatched ` then\n\n'],['`a\n\n','\n\nb`']])};
      const missing = cases.filter(([prefix, suffix = '']) => {
        target.innerHTML = mdToHtml(prefix + ${JSON.stringify(displayText)} + suffix); renderMathIn(target);
        return target.querySelectorAll('.katex').length !== ${equations.length};
      });
      if (missing.length) throw Error('formulas missing after '+JSON.stringify(missing));
      const boundaries = ${JSON.stringify([
        ['> `a\n>\n> $x$\n>\n> b`','blockquote .katex'], ['`a\n> $x$ `','blockquote .katex'],
        ['`a\n# $x$ `','h1 .katex'], ['- > `a\n  > $x$`','li blockquote code'],
        ['10. a\n    `b\n    $x$`','ol li code'], ['\n    `a\n    b\n# $x$ `','h1 .katex'],
        ['# `a\n    b\n    c\n$x$ `','p .katex'], ['10. a\n    `b\n    # $x$ `','ol li h1 .katex'],
        ['10. '+'a'.repeat(4096)+'\n    `b\n    # $x$ `','ol li h1 .katex'],
        ['- ```js\n  $x$\n\n$x$', 'ul + p .katex'],
        ['    $x$', 'pre code'], ['\t$x$\n\n$y$', 'pre code'], ['>     $x$', 'blockquote pre code'],
        ['ordinary\n    $x$', 'p .katex'],
      ])};
      const broken = boundaries.filter(([source, selector]) => {
        target.innerHTML = mdToHtml(source); renderMathIn(target);
        const match = target.querySelector(selector);
        return !match || (match.tagName === 'CODE' && !match.textContent.includes('$x$'));
      });
      if (broken.length) throw Error('broken Markdown boundaries: '+JSON.stringify(broken.map(([s, selector]) => [s.slice(-100), selector])));
      target.innerHTML = mdToHtml(${JSON.stringify('```tex\r\n$x$\r\n```\r\n前 ```abc``` 与 ```abc\nxyz``` 后\n\n> ```tex\n> $x$\n> ```\n\n'+displayText)}); renderMathIn(target);
      if (target.querySelector('pre code')?.textContent.trim() !== '$x$') throw Error('math changed a fenced code literal');
      return (${verifyEquations})(target);
    })()`), equations);
    if (fs.existsSync(path.join(root, 'remote'))) {
      await win.loadFile(path.join(root, 'remote/public/index.html'));
      assert.deepEqual(await run(`(() => {
        const target = document.createElement('article');
        renderMarkdown(target, ${JSON.stringify('    $x$\n\n' + displayText)});
        if (target.querySelector('pre code')?.textContent.trim() !== '$x$') throw Error('remote math changed indented code');
        return (${verifyEquations})(target);
      })()`), equations);
      await win.loadURL(`http://127.0.0.1:${server.address().port}/`);
    }
    const streaming = await run(`(async () => {
      const { appendReplyChunk, closeReply } = await import('/js/stream/reply.js');
      const { mdToHtml, renderMathIn } = await import('/js/utils.js');
      const parser = window.marked;
      const target = document.getElementById('reply');
      const session = { id:'abcdef', isConnected:true, state:{replaying:false,currentTurn:0}, scroll:{stickToBottom:false}, reply:{current:target,text:''} };
      let raw = '', now = 1000, frames = [], stableClones = 0;
      const oldNow = Object.getOwnPropertyDescriptor(performance, 'now');
      const raf = window.requestAnimationFrame, clone = Node.prototype.cloneNode;
      let stable;
      try {
        Object.defineProperty(performance, 'now', { configurable:true, value:()=>now });
        window.requestAnimationFrame = fn => frames.push(fn);
        Node.prototype.cloneNode = function(deep) {
          if (deep && this === stable) stableClones++;
          return clone.call(this, deep);
        };
        const flush = delta => {
          raw += delta; now += 600; appendReplyChunk(session, delta);
          const queued = frames; frames = []; queued.forEach(fn => fn(now));
          if (session.reply._renderedLen !== raw.length) throw Error('reply did not flush');
        };
        // Streaming mounts parsed element blocks, not Markdown's inter-block whitespace.
        const htmlFor = node => [...node.children].map(block => block.outerHTML).join('');
        const canonical = document.createElement('div');
        const check = label => {
          canonical.innerHTML = mdToHtml(raw); renderMathIn(canonical);
          if (htmlFor(target) !== htmlFor(canonical)) throw Error('list mismatch: ' + label);
        };
        const reset = () => {
          raw = ''; target.replaceChildren(); session.reply = {current:target,text:''};
        };
        const formulas = ${JSON.stringify(displayText)};
        for (const line of formulas.split(/(?<=\\n)/)) flush(line);
        const verify = ${verifyEquations};
        const liveTex = verify(target);
        closeReply(session);
        if ([liveTex, verify(target)].some(tex => JSON.stringify(tex) !== JSON.stringify(${JSON.stringify(equations)}))) throw Error('lost multiline TeX during streaming');
        reset();
        for (const start of ['<pre>甲', '<pre><code>甲</code>乙']) {
          flush(start); flush('丙'); check('growing pre');
          flush('丁</pre>\\n\\n尾段'); check('pre before tail');
          closeReply(session); check('closed pre'); reset();
        }
        // DOM identity alone cannot distinguish tail parsing from a full parse + diff.
        const parsed = [], body = '正文'.repeat(1000);
        window.marked = {...parser, parse(text) { parsed.push(text); return parser.parse(text); }};
        const fence = String.fromCharCode(96).repeat(3);
        for (const [first, continuation] of [
          [fence+'js\\nconst a=1;\\n\\n// 注释', ['\\n'+fence.slice(0,2), fence[2]]],
          ['> 引用', ['\\n> 续行']],
          ['- 一级\\n  - 二级', ['\\n\\n  - 新增']],
          ['- 第一项\\n- 第二项', []],
          ['- **执行：**5次\\n- [文件](/report.md)', ['\\n\\n', '- 追加']],
          ['1. 第一项\\n2. 第二项', ['\\n\\n3', '. 追加']],
        ]) {
          flush(first + body);
          for (const delta of continuation) { flush(delta); check(delta); }
          flush('\\n\\n独立段落');
          const list = target.firstElementChild;
          parsed.length = 0;
          flush('继续\\n'); flush('\\n尾段'); flush('变更');
          if (list !== target.firstElementChild || parsed.join('|') !== '独立段落继续\\n|独立段落继续\\n\\n尾段|尾段变更') {
            throw Error('stable list reparsed or replaced');
          }
          check('live'); parsed.length = 0;
          closeReply(session);
          if (parsed.length !== 1 || parsed[0] !== raw) throw Error('missing final list reconciliation');
          check('close'); reset();
        }
        window.marked = parser;
        for (const suffix of ['[待补][id]\\n\\n[id]: /resolved', '![图片](data:image/gif;base64,R0lGODlhAQABAAAAACw=)',
                              '$x^2$', '\\n  - 嵌套', '\\n\\n- 1. 嵌套', '\\n\\n> 引用']) {
          flush('- 项目' + body + '\\n\\n独立段落\\n\\n- 尾项');
          flush(suffix);
          if (session.reply._paragraphPrefix) throw Error('unsafe incremental parse: ' + suffix);
          check(suffix); closeReply(session); check('close ' + suffix); reset();
        }
        flush('**稳定**：复核 [文件](/report.md)。' + '正文'.repeat(1000) + '\\n\\n尾段');
        stable = target.firstElementChild;
        flush('变更 ' + String.fromCharCode(96) + 'const x' + String.fromCharCode(96));
        if (!session.reply._paragraphPrefix?.count || !target.querySelector('a[href="/report.md"]') ||
            !target.querySelector('code')) throw Error('inline link/code disabled incremental rendering');
        flush('。\\n\\n引用 [待补][id]');
        const noClones = stableClones === 0;
        const retained = target.firstElementChild === stable;
        // Even with no native comparison available on this node, the original
        // comparison still preserves it and refines a previous link reference.
        Object.defineProperty(stable, 'isEqualNode', { configurable:true, value:undefined });
        const beforeFallback = stableClones;
        flush('\\n\\n[id]: /resolved');
        const fallback = stableClones > beforeFallback && stable === target.firstElementChild;
        const resolved = !!target.querySelector('a[href="/resolved"]');
        canonical.innerHTML = mdToHtml(raw);
        const matches = htmlFor(target) === htmlFor(canonical);
        if (target.querySelector('.reply-copy-btn')) throw Error('premature reply actions during streaming');
        closeReply(session, true);
        for (const name of ['quote','copy','share']) {
          if (!target.querySelector('.reply-'+name+'-btn svg.ic-mic')) throw Error('missing final action: '+name);
        }
        return {noClones,retained,fallback,resolved,matches,copy:target.querySelectorAll('.reply-copy-btn').length};
      } finally {
        window.marked = parser;
        window.requestAnimationFrame = raf; Node.prototype.cloneNode = clone;
        if (oldNow) Object.defineProperty(performance, 'now', oldNow); else delete performance.now;
      }
    })()`);
    assert.deepEqual(streaming, {noClones:true,retained:true,fallback:true,resolved:true,matches:true,copy:1});
    console.log('PASS desktop list continuations, tail-only parsing, safe fallback and final reconciliation');
    console.log('PASS desktop live flush keeps equal blocks without cloning, retains legacy fallback and resolves late links');
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  }
}).then(() => finish(0), error => { console.error(error); finish(1); });
function finish(code) {
  clearTimeout(watchdog);
  fs.rmSync(profile, { recursive: true, force: true });
  app.exit(code);
}
