// Local reply export. Snapshot the live body into paint commands, not cloned DOM:
// cloning resource nodes or serializing HTML can start new loads.
(() => {
  'use strict';
  const WIDTH = 1080, LEFT = 64, BODY = WIDTH - LEFT * 2;
  const TOP = 134, FOOT = 54, LIMIT = 9000 - TOP - FOOT;
  const MAX_PAGES = 24, MAX_BYTES = 64 * 1024 * 1024;
  const themes = {
    ivory: ['#faf6ec','#302e28','#716a5c','#96602d','#eee7d8','#d9cebb','#804787','#236854','#a34432'],
    graphite: ['#202226','#eef0f4','#b5bac4','#efbc83','#2e3138','#505561','#d5abff','#8edbb6','#ffa99b'],
    white: ['#ffffff','#192333','#576573','#196488','#eff4f8','#cbd6de','#7942a5','#147258','#b44031'],
  };
  const skip = '.reply-actions,.reply-stopped,.task-error,.actions,.toolbar,.copy-button,[role="toolbar"],[hidden],[aria-hidden="true"],button:not(.image-resource-surface),[role="button"]:not(.image-resource-surface):not(img),input,textarea,select,script,style,template,noscript,iframe,video,audio,svg';
  const font = (size, bold, mono, italic) => `${italic ? 'italic ' : ''}${bold ? '700' : '400'} ${size}px ${mono ? 'monospace' : 'system-ui, sans-serif'}`;
  const segmenter = typeof Intl.Segmenter === 'function' && new Intl.Segmenter(undefined, {granularity:'grapheme'});
  function tooLarge() { throw new RangeError('回复过长，请缩短后再分享'); }
  function check(signal) {
    if (signal?.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError');
  }
  function excluded(el) {
    if (el.matches(skip)) return true;
    const style = el.isConnected ? getComputedStyle(el) : el.style;
    return style?.display === 'none' || style?.visibility === 'hidden';
  }

  // Closed details hides even direct text nodes without changing their CSS.
  function visibleChildren(el) {
    if (el.localName !== 'details' || el.hasAttribute('open')) return el.childNodes;
    const summary = el.querySelector(':scope > summary');
    return summary ? [summary] : [];
  }

  // Test origin cleanliness on an isolated, tiny canvas. Never set src or wait
  // for pending images. Revalidate immediately before painting each page.
  function safeImage(img, probe) {
    if (!img.complete || !img.naturalWidth || !img.naturalHeight || img.naturalWidth * img.naturalHeight > 32000000) return false;
    try {
      const url = new URL(img.currentSrc || img.src);
      if (!/^data:image\/(png|jpe?g|webp|gif|avif)[;,]/i.test(url.href) &&
          !(url.origin === location.origin && /^(blob:|https?:)$/.test(url.protocol))) return false;
      probe.drawImage(img, 0, 0, 1, 1);
      probe.getImageData(0, 0, 1, 1);
      return true;
    } catch {
      probe.canvas.width = 1;
      return false;
    }
  }

  // Keep KaTeX's already laid-out glyph positions (including scripts and
  // fractions). Only reuse loaded KaTeX faces; hidden/unlaid math uses TeX.
  function formula(el, size, width, color) {
    const root = el.querySelector('.katex-html');
    if (!root || !root.offsetWidth || !root.offsetHeight) return;
    // Display math's outer span fills the viewport; only measure its bases.
    const bounds = document.createRange();
    bounds.selectNodeContents(root);
    const rect = bounds.getBoundingClientRect(), em = parseFloat(getComputedStyle(root).fontSize);
    if (!rect.width || !rect.height || !em || rect.width / em > width / 16) return;
    const parts = [], range = document.createRange();
    for (const span of root.querySelectorAll('span,svg')) {
      const css = getComputedStyle(span), box = span.getBoundingClientRect();
      if (css.visibility !== 'visible') continue;
      if (span.localName === 'svg') {
        // Stretchy radicals/arrows use a 400em path clipped by its wrapper.
        // Keep SVG's own viewBox alignment (notably xMax for right arrows).
        const matrix = span.getScreenCTM?.();
        if (!matrix || !box.height || !span.childElementCount || typeof Path2D !== 'function') return;
        const paths = [];
        for (const path of span.children) {
          if (path.localName !== 'path' || path.hasAttribute('transform')) return;
          paths.push(new Path2D(path.getAttribute('d') || ''));
        }
        const wrapper = span.parentElement;
        const clip = getComputedStyle(wrapper).overflowX === 'visible' ? box : wrapper.getBoundingClientRect();
        parts.push(c => {
          c.save(); c.beginPath(); c.rect(clip.x,clip.y,clip.width,clip.height); c.clip();
          c.transform(matrix.a,matrix.b,matrix.c,matrix.d,matrix.e,matrix.f);
          for (const path of paths) c.fill(path);
          c.restore();
        });
      }
      const top = parseFloat(css.borderTopWidth), bottom = parseFloat(css.borderBottomWidth);
      const left = parseFloat(css.borderLeftWidth), right = parseFloat(css.borderRightWidth);
      if (top) parts.push(c => c.fillRect(box.x,box.y,box.width,top));
      if (bottom) parts.push(c => c.fillRect(box.x,box.bottom-bottom,box.width,bottom));
      if (left) parts.push(c => c.fillRect(box.x,box.y,left,box.height));
      if (right) parts.push(c => c.fillRect(box.right-right,box.y,right,box.height));
      for (const child of span.childNodes) {
        if (child.nodeType !== 3 || !child.data.replace(/[\s\u200b]/g, '')) continue;
        range.selectNodeContents(child);
        const r = range.getBoundingClientRect();
        const family = css.fontFamily.match(/\bKaTeX_[a-zA-Z]+\b/)?.[0] || 'serif';
        const face = `${css.fontStyle} ${css.fontWeight} ${css.fontSize} ${family}`;
        if (family !== 'serif' && !document.fonts?.check(face, child.data)) return;
        const text = child.data;
        parts.push(c => { c.font = face; c.fillText(text, r.x, r.y + r.height / 2); });
      }
    }
    if (!parts.length) return;
    const scale = Math.min(size * 1.16 / em, (width - 8) / rect.width, 1200 / rect.height);
    const w = rect.width * scale + 8, h = rect.height * scale + 12;
    return { w, h, paint(c,x,y) {
      c.save(); c.fillStyle = color; c.translate(x + 4,y + 6); c.scale(scale,scale); c.translate(-rect.x,-rect.y);
      for (const part of parts) part(c);
      c.restore();
    }};
  }

  const keywords = new Set('as async await break case catch class const continue def default delete do elif else enum export extends false finally for from function if import in instanceof interface let new null of pass private public raise return static struct switch this throw true try type undefined var void while with yield None True False SELECT FROM WHERE JOIN AND OR'.split(' '));
  function layout(article, question, colors, probe) {
    const [, ink, muted, accent, panel, rule, keyword, string, number] = colors;
    const blocks = [], base = {size:34, color:ink};
    let chars = 0, nodes = 0, height = 0, runs = 0;
    const widths = new Map();
    let measuredFace;
    function measure(face,value) {
      const key = face + '\n' + value;
      if (widths.has(key)) return widths.get(key);
      if (face !== measuredFace) probe.font = measuredFace = face;
      const w = probe.measureText(value).width;
      if (widths.size < 4096) widths.set(key,w);
      return w;
    }
    function count(text) {
      chars += text.length;
      if (chars > 300000) tooLarge();
    }
    function add(rows, gap = 22, keepNext = false) {
      if (!rows.length) return;
      const h = rows.reduce((sum,row) => sum + row.h, 0);
      height += h;
      if (height > LIMIT * MAX_PAGES) tooLarge();
      blocks.push({rows, gap, h, keepNext});
    }
    function lineBuilder(width, style) {
      const rows = [];
      let items = [], used = 0, space = false;
      function end(force = false, center = false) {
        space = false;
        if (!items.length && !force) return;
        const runs = items, offset = center ? (width - used) / 2 : 0;
        const h = Math.ceil(runs.reduce((n,r) => Math.max(n,r.h), style.size * (style.pre ? 1.48 : 1.62)));
        rows.push({h, paint(c,x,y) {
          for (const r of runs) r.paint(c,x + offset + r.left,y + (h - r.h) / 2);
        }});
        items = []; used = 0;
        if (rows.length > 6500) tooLarge();
      }
      function put(run) {
        if (++runs > 120000) tooLarge();
        if (used + run.w > width) end();
        run.left = used; used += run.w; items.push(run);
      }
      function text(value, s = style) {
        count(value);
        const face = font(s.size,s.bold,s.mono,s.italic);
        const blank = measure(face,' ');
        function draw(str,w) {
          const h = s.size * 1.28, shift = s.shift || 0;
          put({w,h:h + 2*Math.abs(shift),paint(c,x,y) {
            y += Math.abs(shift) + shift;
            if (s.inline) { c.fillStyle = panel; c.fillRect(x,y,w + .5,h); }
            c.font = face; c.fillStyle = s.color; c.fillText(str,x,y + h/2,w + .5);
            if (s.strike || s.link) c.fillRect(x,y + h * (s.strike ? .5 : .92),w,2);
          }});
        }
        for (const match of value.matchAll(/\r\n|\n|[^\S\n]+|[\w$]+|[^\s\w$]+/gu)) {
          const token = match[0];
          if (s.pre && token.endsWith('\n')) { end(true); continue; }
          if (!s.pre && /^\s/.test(token)) { space = true; continue; }
          const word = token.replace(/\t/g,'    ');
          const w = word.length > 160 ? Infinity : measure(face,word);
          if (space && used && used + blank + Math.min(w,s.size) <= width) used += blank;
          space = false;
          if (w <= width && (used + w <= width || /^[\w$]+$/.test(word))) draw(word,w);
          else {
            const glyphs = segmenter && /[^\x00-\x7f]/.test(word) ? segmenter.segment(word) : word;
            // Accumulate a line, not one paint closure per CJK character.
            let chunk = '', advance = 0;
            for (const glyph of glyphs) {
              const g = glyph.segment ?? glyph;
              const step = Math.min(width,measure(face,g));
              if (used + advance + step > width) {
                if (chunk) draw(chunk,advance);
                end(); chunk = ''; advance = 0;
              }
              chunk += g; advance += step;
            }
            if (chunk) draw(chunk,advance);
          }
        }
      }
      function inline(node,s = style,depth = 0) {
        if (++nodes > 50000 || depth > 100) tooLarge();
        if (node.nodeType === 3) { text(node.data,s); return; }
        if (node.nodeType !== 1 || excluded(node)) return;
        // Resource and math shortcuts read descendants outside normal traversal.
        const shortcut = node.matches('.image-resource-surface,.math-tex,.katex-display,.katex') &&
          !node.matches('details:not([open])') && !node.querySelector('details:not([open])');
        if (shortcut && node.matches('.image-resource-surface')) {
          const img = node.querySelector('img');
          if (img) inline(img,s,depth + 1);
          else text(node.disabled ? '【图片未加载】' : '【图片不可用】',{...s,color:muted});
          return;
        }
        const tag = node.localName;
        if (tag === 'br') { end(true); return; }
        if (tag === 'img') {
          const alt = node.closest('.image-resource-surface') ? '' : node.alt || '';
          measuredFace = undefined; // A tainted probe resets its font.
          if (!safeImage(node,probe)) {
            text((node.complete ? '【图片不可用】' : '【图片未加载】') + alt,{...s,color:muted});
            return;
          }
          const src = node.currentSrc || node.src;
          const ratio = Math.min(width/node.naturalWidth,3200/node.naturalHeight,2);
          const w = node.naturalWidth * ratio, h = node.naturalHeight * ratio;
          const frame = Math.max(44,h);
          end(); put({w:width,h:frame + 20,paint(c,x,y) {
            if ((node.currentSrc || node.src) === src && safeImage(node,probe)) {
              try { c.drawImage(node,x+(width-w)/2,y+10+(frame-h)/2,w,h); return; }
              catch { /* Decoding can fail after the initial probe. */ }
            }
            c.fillStyle = panel; c.fillRect(x,y+10,width,frame);
            c.fillStyle = muted; c.font = font(26);
            c.fillText('图片不可用',x+6,y+10+frame/2,width-12);
          }}); end(false,true); return;
        }
        if (shortcut && node.matches('.math-tex,.katex-display,.katex')) {
          const display = node.dataset.display === '1' || node.matches('.katex-display');
          if (display) end();
          const math = formula(node,s.size,width,s.color);
          if (math) {
            if (space && used) used += s.size / 4;
            space = false;
            put(math);
          }
          else text(node.dataset.tex || node.querySelector('annotation')?.textContent || node.querySelector('.katex-html')?.textContent || node.textContent,{...s,italic:true});
          if (display) end(false,true);
          return;
        }
        const next = {...s};
        if (tag === 'sup' || tag === 'sub') {
          next.size = Math.max(12,Math.round(s.size * .72));
          next.shift = (s.shift || 0) + s.size * (tag === 'sup' ? -.34 : .25);
        }
        if (tag === 'strong' || tag === 'b') next.bold = true;
        if (tag === 'i' || tag === 'em') next.italic = true;
        if (tag === 'del' || tag === 's') next.strike = true;
        if (tag === 'a') { next.link = true; next.color = accent; }
        if (tag === 'code') { next.inline = next.mono = true; next.size = Math.round(s.size * .91); next.color = accent; }
        if (node.matches('.image-resource-caption')) { next.size = 27; next.color = muted; }
        for (const child of visibleChildren(node)) inline(child,next,depth + 1);
      }
      return {text,inline,end,take() { end(); return rows.splice(0); }};
    }

    function code(el,width) {
      const style = {size:28,mono:true,pre:true,color:ink};
      const lines = lineBuilder(width - 48,style);
      let source = '';
      function collect(node,depth) {
        if (++nodes > 50000 || depth > 100) tooLarge();
        if (node.nodeType === 3) source += node.data;
        else if (node.nodeType === 1 && !excluded(node)) {
          if (node.localName === 'br') source += '\n';
          for (const child of visibleChildren(node)) collect(child,depth + 1);
        }
        if (source.length > 300000) tooLarge();
      }
      collect(el,0);
      const tokens = /\/\/[^\n]*|#[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|[\w$]+|[^\w$#\/"'`]+|./gu;
      for (const [token] of source.matchAll(tokens)) {
        const color = /^(\/\/|\/\*|#)/.test(token) ? muted : /^["'`]/.test(token) ? string : keywords.has(token) ? keyword : /^\d/.test(token) ? number : ink;
        lines.text(token,{...style,color});
      }
      return lines.take();
    }
    function box(rows,width,bar) {
      return rows.map((row,i) => {
        const top = i ? 0 : 18, h = row.h + top + (i === rows.length - 1 ? 18 : 0);
        return {h,paint(c,x,y) {
          c.fillStyle = panel; c.fillRect(x,y,width,h);
          if (bar) { c.fillStyle = accent; c.fillRect(x,y,6,h); }
          row.paint(c,x + 24,y + top);
        }};
      });
    }
    function table(el,width,depth) {
      if (el.rows.length > 10000) tooLarge();
      const positions = [];
      const rows = Array.from(el.rows).filter((row,i) => {
        if (excluded(row) || excluded(row.parentElement)) return false;
        positions.push(i); // Hidden rows still count toward a finite rowspan.
        return true;
      });
      if (!rows.length) return;
      // Bound the expanded rectangle before reserving slots. Only the origin
      // owns content; continuations also reserve space across panel breaks.
      const grid = rows.map(() => []), maxColumns = Math.floor(10000 / rows.length);
      let columns = 0;
      for (const [r,row] of rows.entries()) {
        let col = 0;
        for (const cell of row.cells) {
          while (grid[r][col]) col++;
          const end = col + cell.colSpan;
          if (end > maxColumns) tooLarge();
          const owner = {cell,r,col,end};
          const limit = cell.rowSpan ? positions[r] + cell.rowSpan : Infinity;
          for (let j = r; j < rows.length && positions[j] < limit && rows[j].parentElement === row.parentElement; j++) {
            for (let k = col; k < end; k++) {
              if (grid[j][k]) tooLarge();
              grid[j][k] = owner;
            }
          }
          col = end;
          columns = Math.max(columns,end);
        }
      }
      if (!columns) return;
      // Split wide tables into horizontal panels rather than shrinking type.
      const minWidth = el.querySelector('pre,ul,ol,blockquote') ? 300 : 146;
      const per = Math.min(columns,Math.max(1,Math.floor(width/minWidth)));
      for (let start = 0; start < columns; start += per) {
        const n = Math.min(per,columns - start), cw = width/n;
        let heading;
        for (const [index,row] of rows.entries()) {
          const header = row.parentElement.localName === 'thead' || (!index && row.cells[0]?.localName === 'th');
          const cells = Array.from({length:n},(_,i) => {
            const col = start + i, slot = grid[index][col];
            if (!slot || slot.r !== index || slot.col !== col || excluded(slot.cell)) return [];
            const span = Math.min(slot.end,start + n) - col;
            // Preserve block boundaries, pre whitespace and list markers. Count
            // the final band height only, not each cell's temporary blocks.
            const first = blocks.length, before = height;
            walk(slot.cell,cw * span - 28,{size:27,bold:header,color:ink},depth+1);
            height = before;
            return blocks.splice(first).flatMap(block => block.rows);
          });
          const bands = [], length = Math.max(1,...cells.map(cell => cell.length));
          for (let j = 0; j < length; j++) {
            const top = j ? 0 : 12, bottom = j === length - 1 ? 12 : 0;
            const h = Math.max(44,...cells.map(cell => cell[j]?.h || 0)) + top + bottom;
            bands.push({h,paint(c,x,y) {
              if (header) { c.fillStyle = panel; c.fillRect(x,y,width,h); }
              c.fillStyle = rule;
              for (let i = 0; i < n; i++) {
                const col = start + i, slot = grid[index][col], left = x+i*cw;
                if (!j && (!slot || slot.r === index)) c.fillRect(left,y,cw,2);
                if (bottom && (!slot || grid[index+1]?.[col] !== slot)) c.fillRect(left,y+h-2,cw,2);
                if (!i || !slot || slot.col === col) c.fillRect(left,y,2,h);
              }
              c.fillRect(x+width,y,2,h);
              cells.forEach((cell,i) => cell[j]?.paint(c,x+i*cw+14,y+top));
            }});
          }
          add(bands,index ? 0 : 24,header);
          const block = blocks.at(-1);
          if (header && block.h < 900) heading = block;
          else block.repeat = heading;
        }
      }
    }
    function walk(parent,width,style,depth) {
      if (depth > 90 || ++nodes > 50000) tooLarge();
      const lines = lineBuilder(width,style);
      const flush = () => add(lines.take(),style.heading ? 36 : 22,style.heading);
      const ordered = parent.localName === 'ol';
      let ordinal = ordered && parent.reversed && !parent.hasAttribute('start')
        ? parent.querySelectorAll(':scope > li').length : parent.start ?? 1;
      for (const node of visibleChildren(parent)) {
        if (node.nodeType !== 1 || !node.matches('p,div,section,article,details,summary,h1,h2,h3,h4,h5,h6,blockquote,ul,ol,li,pre,table,hr,figure,figcaption') || node.matches('.math-tex,.katex-display')) {
          lines.inline(node); continue;
        }
        if (excluded(node)) continue;
        flush();
        const tag = node.localName;
        if (tag === 'pre') add(box(code(node,width),width));
        else if (tag === 'table') {
          if (width < 128) tooLarge();
          if (node.caption && !excluded(node.caption)) walk(node.caption,width,{...style,bold:true},depth+1);
          table(node,width,depth);
        }
        else if (tag === 'hr') add([{h:22,paint(c,x,y) { c.fillStyle = rule; c.fillRect(x,y+10,width,2); }}]);
        else if (/^h\d$/.test(tag)) walk(node,width,{...style,size:[52,46,41,38,36,34][tag[1]-1],bold:true,heading:true},depth+1);
        else if (tag === 'li' || tag === 'blockquote') {
          const quote = tag === 'blockquote', first = blocks.length;
          if (ordered && node.hasAttribute('value')) ordinal = node.value;
          const marker = ordered ? `${ordinal}.` : '•';
          if (ordered && !quote) ordinal += parent.reversed ? -1 : 1;
          const indent = Math.min(width-100,quote ? 34 : Math.max(44,marker.length*21));
          const separate = !quote && indent < 38;
          if (separate) add([{h:48,paint(c,x,y) {
            c.font = font(28,true); c.fillStyle = accent; c.fillText(marker,x,y+24,width);
          }}],10,true);
          walk(node,width-indent,quote ? {...style,color:muted} : style,depth+1);
          if (separate) continue;
          for (let i = first; i < blocks.length; i++) {
            if (i === first && tag === 'li') blocks[i].gap = 10;
            blocks[i].rows.forEach((row,j) => {
              const paint = row.paint;
              row.paint = (c,x,y) => {
                c.fillStyle = accent;
                if (quote) c.fillRect(x,y,5,row.h);
                else if (i === first && !j) { c.font = font(31,true); c.fillText(marker,x,y+28,Math.max(20,indent-8)); }
                paint(c,x+indent,y);
              };
            });
          }
        } else walk(node,width,style,depth+1);
      }
      flush();
    }
    if (typeof question === 'string' && question.trim()) {
      const lines = lineBuilder(BODY-48,{size:32,color:ink,pre:true});
      lines.text(question.trim()); add(box(lines.take(),BODY,true));
    }
    walk(article,BODY,base,0);
    return blocks;
  }

  function paginate(blocks) {
    const pages = [];
    let page;
    function start() {
      if (pages.length >= MAX_PAGES) tooLarge();
      page = {h:0,rows:[]}; pages.push(page);
    }
    function append(row) {
      page.rows.push({row,y:TOP+page.h}); page.h += row.h;
    }
    for (const [i,b] of blocks.entries()) {
      const next = blocks[i+1];
      const keep = b.keepNext && next ? next.gap + (next.h < 800 ? next.h : next.rows[0].h) : 0;
      const need = b.h < LIMIT/2 ? b.h : b.rows[0].h + (b.rows[1]?.h || 0);
      if (!page || page.h + b.gap + need + keep > LIMIT) {
        start(); b.repeat?.rows.forEach(append);
      } else page.h += b.gap;
      b.rows.forEach((row,j) => {
        const lastPair = j === b.rows.length-2 && row.h + b.rows[j+1].h < 600;
        if (page.h + row.h + (lastPair ? b.rows[j+1].h : 0) > LIMIT) {
          start(); b.repeat?.rows.forEach(append);
        }
        append(row);
      });
    }
    return pages;
  }

  window.renderReplyPages = async function(article,{theme='ivory',question,signal} = {}) {
    check(signal);
    if (!article?.matches?.('.agent-reply')) throw new TypeError('需要一条模型回复');
    const colors = Object.hasOwn(themes,theme) ? themes[theme] : themes.ivory;
    const [paper,,muted,accent] = colors;
    const probe = document.createElement('canvas'), canvas = document.createElement('canvas');
    probe.width = probe.height = 1;
    const blobs = [];
    let bytes = 0;
    try {
      const measure = probe.getContext('2d',{willReadFrequently:true});
      if (!measure) throw Error('无法创建画布');
      const pages = paginate(layout(article,question,colors,measure));
      if (!pages.length) throw Error('没有可分享的正文');
      for (const [index,page] of pages.entries()) {
        await new Promise(resolve => setTimeout(resolve,0));
        check(signal);
        canvas.width = WIDTH; canvas.height = TOP + page.h + FOOT;
        const c = canvas.getContext('2d',{alpha:false});
        if (!c) throw Error('无法创建画布');
        c.fillStyle = paper; c.fillRect(0,0,WIDTH,canvas.height);
        c.textBaseline = 'middle'; c.imageSmoothingQuality = 'high';
        // Inline web/assets/brand/mark.svg so exporting stays offline.
        c.fillStyle = accent;
        c.save();
        c.translate(LEFT - 4.5, 45.5);
        c.scale(.375, .375);
        c.fill(new Path2D('M12 108 55 18Q58 12 64 12T73 18L116 108H94L64 42 34 108ZM43 108 64 63 73 83 61 108Z'));
        c.restore();
        c.font = font(42,true); c.fillText('alpha',LEFT + 51,68);
        if (pages.length > 1) {
          c.font = font(26); c.fillStyle = muted; c.textAlign = 'right';
          c.fillText(`${index+1} / ${pages.length}`,WIDTH-LEFT,68);
          c.textAlign = 'left';
        }
        for (const {row,y} of page.rows) row.paint(c,LEFT,y);
        const blob = await new Promise(resolve => canvas.toBlob(resolve,'image/png'));
        canvas.width = canvas.height = 0;
        check(signal);
        if (!blob) throw Error('图片生成失败');
        bytes += blob.size;
        if (bytes > MAX_BYTES) tooLarge();
        blobs.push(blob);
      }
      return blobs;
    } finally {
      canvas.width = canvas.height = probe.width = probe.height = 0;
    }
  };
})();
