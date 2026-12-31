import { artifactLink } from '../links.js';
import { icon } from '../icons.js';
import { copyWithFallback, mdToHtml, highlightWithin, renderMathIn, stripAnsi } from "../utils.js";
import { append } from "./tool-group.js";
import { maybeScroll } from "./scroll.js";
import { lang, t } from "../i18n.js";

const COPY_ICON_SVG = icon('copy', {size: 'mic'});
const CHECK_ICON_SVG = icon('check', {size: 'mic'});

// One delegated listener, even when replay replaces hundreds of replies.
const copyHosts = new WeakSet();
let excerptBtn;
const selectedExcerpt = () => {
  const selection = document.getSelection();
  if (!selection || selection.rangeCount !== 1 || selection.isCollapsed) return;
  const owner = (node) => (node.nodeType === 1 ? node : node.parentElement)?.closest('.agent-reply');
  const reply = owner(selection.anchorNode);
  if (!reply || owner(selection.focusNode) !== reply) return;
  // History mounts its actions as a sibling, after addReplyCopyBtn runs.
  const host = copyHosts.has(reply) ? reply
    : reply.parentElement?.querySelector(':scope > .conversation-history-copy');
  if (!copyHosts.has(host)) return;
  const text = selection.toString();
  if (text.trim()) return { host, text, reply, selection };
};

// Work in viewport coordinates, then translate to the (possibly animated)
// reply or history action bar. Never move the range to measure it.
function placeExcerpt({ reply, selection, host }) {
  const btn = excerptBtn;
  const range = selection.getRangeAt?.(0);
  if (!range) return;
  const rect = range.getBoundingClientRect();
  const gap = 6;
  let left = gap, right = innerWidth - gap, top = gap, bottom = innerHeight - gap;
  for (let el = reply.parentElement; el; el = el.parentElement) {
    if (getComputedStyle(el).overflowY === 'visible') continue;
    const box = el.getBoundingClientRect();
    left = Math.max(left, box.left + gap);
    right = Math.min(right, box.right - gap);
    top = Math.max(top, box.top + gap);
    bottom = Math.min(bottom, box.bottom - gap);
  }
  const parent = btn.offsetParent;
  btn.style.visibility = 'hidden';
  if (!parent || rect.bottom < top || rect.top > bottom || rect.right < left || rect.left > right) return;
  const ancestor = range.commonAncestorContainer;
  const table = (ancestor.nodeType === 1 ? ancestor : ancestor.parentElement)?.closest('tbody, tfoot')?.closest('table');
  if (table) {
    const bounds = table.getBoundingClientRect();
    top = Math.max(top, table.tHead?.getBoundingClientRect().bottom ?? bounds.top);
    bottom = Math.min(bottom, bounds.bottom);
    if (rect.bottom <= top || rect.top >= bottom || rect.right <= bounds.left || rect.left >= bounds.right) return;
  }
  const { offsetWidth: w, offsetHeight: h } = btn;
  const center = Math.max(left, Math.min(right - w, rect.left + (rect.width - w) / 2));
  const full = host.querySelector('.reply-actions')?.getBoundingClientRect();
  const origin = parent.getBoundingClientRect();
  const positions = [[center, rect.top - gap - h], [center, rect.bottom + gap],
    [rect.right + gap, rect.top], [rect.left - gap - w, rect.top]];
  // When neither end is visible, overlay an edge of the clipped selection.
  if (rect.top <= top && rect.bottom >= bottom) {
    positions.push([center, top], [center, bottom - h]);
  }
  for (const [x, y] of positions) {
    if (x < left || x + w > right || y < top || y + h > bottom) continue;
    if (full && x < full.right && x + w > full.left && y < full.bottom && y + h > full.top) continue;
    btn.style.left = `${x - origin.left - parent.clientLeft}px`;
    btn.style.top = `${y - origin.top - parent.clientTop}px`;
    btn.style.visibility = 'visible';
    break;
  }
}

function repositionExcerpt() {
  if (excerptBtn) updateExcerpt();
}

// Selection is live; snapshot both endpoints even when two excerpts read alike.
let excerptCopy;
function resetExcerptCopy() {
  if (!excerptCopy) return;
  clearTimeout(excerptCopy.timer);
  excerptBtn.textContent = excerptCopy.label;
  excerptCopy = undefined;
}

const updateExcerpt = () => {
  const selected = selectedExcerpt();
  if (excerptCopy && !excerptCopy.matches(selected)) resetExcerptCopy();
  if (!selected) {
    excerptBtn?.remove();
    excerptBtn = undefined;
    return;
  }
  if (excerptBtn?.parentElement === selected.host) return placeExcerpt(selected);
  excerptBtn?.remove();
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'reply-excerpt-btn';
  btn.style.visibility = 'hidden';
  const label = lang.peek() === 'zh' ? '复制摘录' : 'Copy excerpt';
  btn.textContent = label;
  btn.addEventListener('mousedown', event => event.preventDefault());
  btn.addEventListener('click', async () => {
    // Recheck synchronously: selectionchange can still be queued.
    const current = selectedExcerpt();
    if (!current || current.host !== btn.parentElement) return;
    resetExcerptCopy();
    const { anchorNode, anchorOffset, focusNode, focusOffset } = current.selection;
    const copy = excerptCopy = {
      label,
      matches: next => btn.parentElement === current.host && next?.host === current.host && next.text === current.text &&
        next.selection.anchorNode === anchorNode && next.selection.anchorOffset === anchorOffset &&
        next.selection.focusNode === focusNode && next.selection.focusOffset === focusOffset,
    };
    const ok = await copyWithFallback(current.text, 'excerpt');
    if (excerptCopy !== copy) return;
    if (!ok || !copy.matches(selectedExcerpt())) return resetExcerptCopy();
    btn.textContent = '✓ ' + label;
    copy.timer = setTimeout(() => {
      resetExcerptCopy();
      repositionExcerpt();
    }, 1200);
    repositionExcerpt();
  });
  selected.host.appendChild(btn);
  excerptBtn = btn;
  placeExcerpt(selected);
  document.addEventListener('scroll', repositionExcerpt, true);
  window.addEventListener?.('resize', repositionExcerpt);
};

// A long saved reply can be selected before its footer is in view.
export const enableReplyExcerpt = el => {
  if (copyHosts.has(el)) return;
  copyHosts.add(el);
  document.addEventListener('selectionchange', updateExcerpt);
};

export const addReplyCopyBtn = (el, text) => {
  if (el.querySelector(".reply-copy-btn")) return;
  const btn = document.createElement("button");
  btn.className = "reply-copy-btn";
  btn.type = 'button';
  btn.title = lang.peek() === 'zh' ? '复制整条回复' : 'Copy entire reply';
  btn.setAttribute('aria-label', btn.title);
  btn.innerHTML = COPY_ICON_SVG;
  const status = document.createElement('span');
  status.className = 'reply-copy-status';
  status.setAttribute('role', 'status');
  status.style.cssText = 'position:absolute;width:1px;height:1px;overflow:hidden;clip-path:inset(50%);user-select:none';
  let resetTimer;
  let attempt = 0;
  const resetCopy = () => {
    status.textContent = '';
    btn.classList.remove("copied");
    btn.innerHTML = COPY_ICON_SVG;
  };
  btn.addEventListener("click", async () => {
    const current = ++attempt;
    clearTimeout(resetTimer);
    resetCopy();
    const ok = await copyWithFallback(text, 'reply');
    if (!ok || current !== attempt) return;
    status.textContent = lang.peek() === 'zh' ? '回复已复制' : 'Reply copied';
    btn.classList.add("copied");
    btn.innerHTML = CHECK_ICON_SVG;
    resetTimer = setTimeout(resetCopy, 1200);
  });
  const actions = document.createElement('div');
  actions.className = 'reply-actions';
  actions.setAttribute('role', 'group');
  actions.setAttribute('aria-label', lang.peek() === 'zh' ? '回复操作' : 'Reply actions');
  const action = (name, zh, en) => {
    const button = document.createElement('button');
    button.className = `reply-${name}-btn`;
    button.type = 'button';
    button.title = lang.peek() === 'zh' ? zh : en;
    button.setAttribute('aria-label', button.title);
    button.innerHTML = icon(name, {size: 'mic'});
    return button;
  };
  const quote = action('quote', '引用到草稿', 'Quote in draft');
  quote.addEventListener('click', () => {
    const input = document.getElementById('query');
    if (!input || input.disabled || input.readOnly || !input.getClientRects().length || el.closest('[hidden]')) return;
    const block = text.split(/\r\n?|\n/).map(line => '> ' + line).join('\n');
    const end = input.value.length;
    input.setRangeText((end ? '\n\n' : '') + block + '\n\n', end, end, 'end');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    input.scrollTop = input.scrollHeight;
  });
  const share = action('share', '分享长图', 'Share as image');
  share.addEventListener('click', async () => {
    const reply = el.matches('.agent-reply') ? el : el.parentElement?.querySelector('.agent-reply');
    if (!reply || share.disabled) return;
    share.disabled = true;
    try {
      const { preview } = await import('../reply-share.js');
      if (reply.isConnected && !reply.closest('[hidden]')) preview(reply, lang.peek() === 'zh');
    } catch {
      status.textContent = lang.peek() === 'zh' ? '无法打开预览' : 'Preview unavailable';
    } finally { share.disabled = false; }
  });
  actions.append(quote, btn, share, status);
  el.appendChild(actions);
  enableReplyExcerpt(el);
  updateExcerpt();
};

const HIGHLIGHT_DEBOUNCE_MS = 100; // re-highlight at most 10×/second during streaming

// Freeze only top-level boundaries. Blank lines inside fenced code,
// loose lists and quotes are content, not necessarily block separators.
const blockTags = { paragraph: 'P', table: 'TABLE', code: 'PRE', blockquote: 'BLOCKQUOTE', hr: 'HR' };
function renderParagraphTail(r) {
  const parser = globalThis.marked;
  if (!parser?.parse || !parser.lexer || !globalThis.DOMPurify?.sanitize) return false;
  const { offset = 0, count = 0 } = r._paragraphPrefix ?? {};
  const source = r.text.slice(offset);
  if (!source || source.includes('\r')) return false;
  const kinds = [];
  let start = 0, nextOffset = offset, nextCount = count;
  // Ordinary single-line tails need no second lexer pass.
  const plain = /^(?:\*\*)?[\p{L}\p{N}][^\n]*\n?$/u.test(source);
  const tokens = plain ? [{ type: 'paragraph', raw: source }] : parser.lexer(source);
  for (const token of tokens) {
    const { type, raw } = token;
    if (!raw || !source.startsWith(raw, start)) return false;
    const at = start;
    start += raw.length;
    if (type === 'space') continue;
    const tag = type === 'list' ? (token.ordered ? 'OL' : 'UL') : type === 'heading' ? 'H' + token.depth : blockTags[type];
    if (!tag) return false;
    if (type === 'code') {
      if (!/^```[\w+-]*\n[\s\S]*\n```\n*$/.test(raw)) return false;
    } else {
      // Global references, images, math and raw HTML keep the full path.
      if (raw.includes('![')) return false;
      const text = /[\[`]/.test(raw) ? raw.replace(/\[[^\[\]\n`\\<>$]+\]\([^\s()\[\]`\\<>$]+\)|`[^`\n]+`/g, 'x') : raw;
      if (/[`~$<\[\]\\]/.test(text)) return false;
    }
    // A non-indented paragraph proves even a nested list or quote has
    // ended. Do not commit on a number that may still grow into "2.".
    if (type === 'paragraph' && at >= 2 && source.slice(at - 2, at) === '\n\n' &&
        /^(?:\*\*)?[\p{L}\p{N}]/u.test(raw) && !/^\d{1,9}[.)]?$/.test(raw)) {
      nextOffset = offset + at;
      nextCount = count + kinds.length;
    }
    kinds.push(tag);
  }
  if (start !== source.length || !kinds.length) return false;
  if (kinds.at(-1) === 'P' && source.endsWith('\n\n')) {
    nextOffset = r.text.length;
    nextCount = count + kinds.length;
  }
  const tmp = document.createElement('div');
  tmp.innerHTML = mdToHtml(source);
  const blocks = Array.from(tmp.children);
  if (blocks.length !== kinds.length || blocks.some((b, i) => b.tagName !== kinds[i])) return false;
  const tail = blocks.at(-1);
  if (tail.tagName === 'BLOCKQUOTE' || (['UL', 'OL'].includes(tail.tagName) && tail.querySelector('ul,ol'))) return false;
  const current = r.current;
  let keep = count;
  while (keep - count < blocks.length && current.children[keep]?.isEqualNode(blocks[keep - count])) keep++;
  while (current.children.length > keep) current.lastElementChild.remove();
  current.append(...blocks.slice(keep - count));
  if (kinds.includes('PRE')) highlightWithin(current);
  r._paragraphPrefix = {
    offset: nextOffset,
    count: nextCount,
    // Reconcile structured blocks and inline syntax against the whole reply.
    verify: r._paragraphPrefix?.verify || kinds.some(kind => kind !== 'P') || /[\[`]/.test(source),
  };
  r._renderedBlockCount = count + blocks.length;
  r._renderedLen = r.text.length;
  r._lastStructKey = '';
  return true;
}

// marked emits <pre><code class="language-x"> — the language class lives on
// the <code>, the <pre> itself never carries one.
const _blockClass = (b) =>
  b.tagName === "PRE" ? (b.querySelector("code")?.className ?? "") : b.className;

// Just the language token ("language-x"), ignoring extra classes hljs adds
// to already-highlighted live blocks.
const _blockLang = (b) => _blockClass(b).match(/language-[\w+-]+/)?.[0] ?? "";

// Structural class identity between a live and a freshly parsed block.
const _sameBlockClass = (live, fresh) =>
  live.tagName === "PRE" ? _blockLang(live) === _blockLang(fresh) : live.className === fresh.className;

const _structKey = (blocks) => {
  let s = String(blocks.length);
  for (const b of blocks) {
    s += "|" + b.tagName;
    // Distinguish code-block languages so Python→JavaScript IS structural.
    const lang = _blockLang(b);
    if (lang) s += ":" + lang;
  }
  return s;
};

// Content comparison that ignores post-processing artifacts (hljs spans,
// code copy buttons, rendered KaTeX) so already-processed blocks are not
// rewritten — and re-highlighted — on every flush.
const _blockContentEqual = (live, fresh) => {
  if (live.tagName === "PRE") {
    // Highlighting only wraps text in spans and the copy button sits outside
    // <code>, so the raw code text is the stable thing to compare.
    const liveCode = live.querySelector("code");
    const freshCode = fresh.querySelector("code");
    // Raw HTML <pre> can contain text outside (or instead of) <code>.
    if (!liveCode || !freshCode || fresh.childNodes.length !== 1 || live.firstChild !== liveCode)
      return live.isEqualNode(fresh);
    return liveCode.textContent === freshCode.textContent;
  }
  // Most unchanged blocks already match the freshly parsed DOM. Compare
  // them without cloning or serializing; hydrated content still needs the
  // existing normalization below when the trees differ.
  if (live.isEqualNode?.(fresh)) return true;
  // Normalize rendered math placeholders back to their pristine form so
  // substituted KaTeX HTML doesn't count as a content change.
  const clone = live.cloneNode(true);
  globalThis.AsHubImageResources?.normalize(clone);
  for (const m of clone.querySelectorAll(".math-tex")) {
    m.innerHTML = "";
    m.classList.remove("math-error");
    delete m.dataset.rendered;
  }
  return clone.innerHTML === fresh.innerHTML;
};

/**
 * Whether the last fenced code block in `text` is still open.
 * Follows CommonMark: an opener is a line starting (after ≤3 spaces) with
 * ≥3 backticks or tildes plus an optional info string (a backtick fence's
 * info string may not contain backticks).  A closer is a line of the SAME
 * fence character, at LEAST as long as the opener, with no info string —
 * so a ``` line inside a ```` fence, or a ```js line inside a ``` fence,
 * is content, not a closer.
 */
const _tailFenceOpen = (text) => {
  let fence = null; // { ch, len } of the open fence
  for (const line of text.split("\n")) {
    const m = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/);
    if (!m) continue;
    const rest = m[2];
    if (!fence) {
      // ```foo`bar — backtick in the info string → not an opener (CommonMark).
      if (m[1][0] === "`" && rest.includes("`")) continue;
      fence = { ch: m[1][0], len: m[1].length };
    } else if (m[1][0] === fence.ch && m[1].length >= fence.len && rest.trim() === "") {
      fence = null;
    }
  }
  return fence !== null;
};

/**
 * highlightWithin wrapper for live streaming.
 *
 * Re-highlighting a still-growing <pre> on every flush is O(block size) per
 * pass — and O(languages × size) for an unannotated fence, where hljs falls
 * back to highlightAuto (measured ~300ms for a single ~100KB block).  Since
 * only the tail block whose fence is still open ever changes (the content
 * fingerprint protects closed blocks), defer exactly that one: it streams in
 * as plain text and is highlighted exactly once its fence closes, or by the
 * final closeReply / onReplayDone pass.  Everything else is highlighted
 * immediately as before.  During replay the behavior is unchanged — replayed
 * blocks are batch-processed async in onReplayDone.
 *
 * The deferral works by temporarily marking the tail <code> as highlighted
 * so highlightWithin (and hljs itself) skips it; the marker is removed right
 * after the synchronous pass so the block stays eligible for later passes.
 */
const highlightStreaming = (session) => {
  const r = session.reply;
  if (session.state.replaying) { highlightWithin(r.current); return; }
  const tail = r.current?.lastElementChild;
  const tailCode = tail?.tagName === "PRE" ? tail.querySelector("code") : null;
  const defer = tailCode && !tailCode.dataset.highlighted && _tailFenceOpen(r.text)
    ? tailCode : null;
  if (!defer) { highlightWithin(r.current); return; }
  defer.dataset.highlighted = "pending";
  try {
    highlightWithin(r.current);
  } finally {
    delete defer.dataset.highlighted;
  }
};

// The session reuses reply state across segments. Bind both frame and timer
// callbacks to the node they were queued for, before touching any shared flags.
const replyFlushCallback = (session) => {
  const current = session.reply.current;
  return () => {
    if (session.reply?.current === current) flushReply(session);
  };
};

const flushReply = (session, closing = false) => {
  const r = session?.reply;
  if (!r) return;
  if (!r.current) { r.pendingChunkRender = false; return; }

  const throttleMs = r._flushDelay ?? 50;
  const perfNow = performance.now();
  if (r._lastParseTime && perfNow - r._lastParseTime < throttleMs) {
    // Keep pendingChunkRender set so no other frame queues a second timer.
    const waitMs = throttleMs - (perfNow - r._lastParseTime);
    setTimeout(replyFlushCallback(session), waitMs);
    return;
  }
  r.pendingChunkRender = false;
  // Skip if text hasn't changed since last parse (common during rapid chunks).
  if (r.text === r._lastParsedText) return;

  r._lastParseTime = perfNow;
  r._lastParsedText = r.text;
  if (!closing && !session.state.replaying && r.text.length >= 2000 && renderParagraphTail(r)) {
    maybeScroll(session);
    r._flushDelay = Math.min(350, Math.max(40, (performance.now() - perfNow) * 8));
    return;
  }
  r._paragraphPrefix = null;

  const tmp = document.createElement("div");
  tmp.innerHTML = mdToHtml(r.text);
  resolveReplyImages(tmp, session.id);

  const retainedImages = globalThis.AsHubImageResources?.preserve(r.current) ?? [];
  const newBlocks = Array.from(tmp.children);
  const prevCount = r._renderedBlockCount ?? 0;
  const newStructKey = _structKey(newBlocks);
  let rebuilt = false; // slow path ran → new blocks need highlighting now

  if (newStructKey === r._lastStructKey && prevCount > 0) {
    // ── Fast path: block structure unchanged ────────────────────────
    // The same blocks exist as before — only their inner content grew.
    // Update innerHTML of each block in-place, then append any new ones.
    // This avoids DOM node removal / creation during streaming.
    const existing = r.current.children;
    let codeChanged = false;
    for (let i = 0; i < newBlocks.length; i++) {
      if (i < existing.length) {
        if (!_blockContentEqual(existing[i], newBlocks[i])) {
          existing[i].innerHTML = newBlocks[i].innerHTML;
          if (existing[i].tagName === "PRE") codeChanged = true;
        }
        // When a code block's language is finally resolved by the parser
        // (e.g. ```python), propagate the class to the live block.  For a
        // <pre> the class belongs to its <code>, not the <pre> itself.
        const newLang = _blockLang(newBlocks[i]);
        if (newLang && newLang !== _blockLang(existing[i])) {
          const liveCode = newBlocks[i].tagName === "PRE" ? existing[i].querySelector("code") : null;
          if (liveCode) liveCode.className = _blockClass(newBlocks[i]);
          else existing[i].className = newBlocks[i].className;
        }
      } else {
        r.current.appendChild(newBlocks[i]);
      }
    }
    // Setting innerHTML on a <pre> wipes hljs spans and the copy button.
    // Re-highlight via highlightStreaming, which skips the still-growing
    // tail block (open fence) so hljs never re-processes it per flush —
    // it is highlighted once its fence closes.  Closed blocks changed here
    // are highlighted immediately (highlightWithin re-injects the button).
    // NOTE: do NOT touch r._lastHighlightAt here — the debounced pass below
    // also renders math, and highlightWithin is idempotent (it skips blocks
    // with data-highlighted), so a same-flush re-run is a cheap no-op while
    // starving the debounce would leave KaTeX placeholders unrendered.
    // During REPLAY, skip like the debounced pass below — a growing fenced
    // block would otherwise get a full sync highlight per flush; replayed
    // sessions are batch-processed async in onReplayDone.
    if (codeChanged && !session.state.replaying) highlightStreaming(session);
  } else {
    // ── Slow path: structure changed / first render ────────────────
    r._lastStructKey = newStructKey;
    rebuilt = true;

    if (prevCount === 0 || newBlocks.length < prevCount) {
      // First render, or block count decreased (e.g. unclosed code fence
      // turned into a real <pre> — structural change). Full replace
      // in a single operation to avoid layout thrashing.
      r.current.replaceChildren(...newBlocks);
    } else {
      // Block-level incremental: keep the unchanged PREFIX, rebuild from
      // the first difference onward.  Changes happen at the tail in
      // streaming (earlier blocks are Markdown-immutable once closed), so
      // a closed block that didn't change keeps its highlight/copy button
      // instead of being rebuilt every time a new block appears.  tagName
      // must be compared too: _blockContentEqual only compares inner
      // content, so a setext heading (p → h1, same text) would otherwise
      // keep the stale <p>.
      const existing = r.current.children;
      const limit = Math.min(existing.length, prevCount, newBlocks.length);
      let keepCount = 0;
      while (keepCount < limit &&
             existing[keepCount].tagName === newBlocks[keepCount].tagName &&
             _sameBlockClass(existing[keepCount], newBlocks[keepCount]) &&
             _blockContentEqual(existing[keepCount], newBlocks[keepCount])) {
        keepCount++;
      }
      while (r.current.children.length > keepCount) {
        r.current.lastChild?.remove();
      }
      for (let i = keepCount; i < newBlocks.length; i++) {
        r.current.appendChild(newBlocks[i]);
      }
    }
  }

  r._renderedBlockCount = newBlocks.length;
  r._renderedLen = r.text.length;

  // Debounce syntax highlighting & math rendering during live streaming.
  // Blocks rebuilt by the slow path are highlighted synchronously instead —
  // highlightWithin skips already-highlighted blocks, so only the fresh
  // ones are processed and never hit the screen un-highlighted.  The one
  // exception is the still-growing tail block (open fence), which
  // highlightStreaming defers until its fence closes.  During REPLAY, skip
  // the forced sync pass: every reply's closeReply lands here, and per-reply
  // sync highlight would block the main thread — replayed sessions are
  // batch-processed async in onReplayDone anyway.
  const now = Date.now();
  if (!session.state.replaying && (closing || rebuilt || !r._lastHighlightAt || now - r._lastHighlightAt >= HIGHLIGHT_DEBOUNCE_MS)) {
    renderMathIn(r.current);
    if (!closing) highlightStreaming(session); // finishReply handles even open fences
    r._lastHighlightAt = now;
  }

  hydrateImages(session, retainedImages);
  if (!closing) {
    maybeScroll(session);
    r._flushDelay = Math.min(500, Math.max(50, (performance.now() - perfNow) * 8));
  }
};

const scheduleReplyRender = (session) => {
  const r = session?.reply;
  if (!r || r.pendingChunkRender) return;
  r.pendingChunkRender = true;
  requestAnimationFrame(replyFlushCallback(session));
};

export const hasReply = (session) => (session?.reply.current ?? null) != null;
export const sawLiveSegment = (session) => session?.reply.liveSegment ?? false;
export const startNewSegment = (session) => { const r = session?.reply; if (r) r.liveSegment = false; };

export const appendReplyChunk = (session, delta, delivery = false) => {
  if (!delta || !session) return;
  const r = session.reply;
  if (!r.current) {
    r.current = document.createElement("div");
    r.current.className = "agent-reply streaming";
    r.current.dataset.turn = String(session.state.currentTurn);
    r._renderedLen = 0;
    r._renderedBlockCount = 0;
    r._lastStructKey = "";
    append(session, r.current);
  }
  r.delivery = !r.text && delivery === true;
  r.text += stripAnsi(delta);
  r.liveSegment = true;
  // A confirmed delivery arrives whole. Don't paint the raw JSON as
  // streaming Markdown while waiting for the end-of-turn notification.
  if (!r.delivery) scheduleReplyRender(session);
};

export const fillFinalReply = (session, text) => {
  const r = session?.reply;
  if (!r?.current || !text) return;
  const full = stripAnsi(text);
  if (full === r.text) return;
  // Final payload wins over accumulated chunks — heals gaps from SSE reopens.
  // A replacement isn't the exact host-confirmed echo.
  r.delivery = false;
  r.text = full;
  r._paragraphPrefix = null;
  r._lastParsedText = '';
  r._lastStructKey = "";
  const retainedImages = globalThis.AsHubImageResources?.preserve(r.current) ?? [];
  r.current.replaceChildren();
  const tmp = document.createElement("div");
  tmp.innerHTML = mdToHtml(r.text);
  resolveReplyImages(tmp, session.id);
  const blockCount = tmp.children.length;
  while (tmp.firstChild) r.current.appendChild(tmp.firstChild);
  r._renderedLen = full.length;
  r._renderedBlockCount = blockCount;
  renderMathIn(r.current);
  hydrateImages(session, retainedImages);
};

const finishReply = (session, cancelled, complete = false) => {
  const r = session?.reply;
  if (!r?.current) return;
  // Guaranteed final parse — bypass throttle to render complete text
  r._lastParseTime = 0;
  const settled = r._paragraphPrefix && !r._paragraphPrefix.verify && r.text === r._lastParsedText;
  r._paragraphPrefix = null;
  r._flushDelay = undefined;
  r._lastParsedText = "";
  const delivery = !cancelled && globalThis.AsHubConversationPresentation?.renderDelivery?.(r.current, r.text, lang.value, r.delivery);
  if (delivery || settled) r.pendingChunkRender = false;
  else flushReply(session, true);
  r.current.classList.remove("streaming");
  if (r.text === "") {
    r.current.remove();
  } else {
    if (!session.state.replaying) highlightWithin(r.current);
    if (complete && r.text.trim()) addReplyCopyBtn(r.current, r.text);
    if (cancelled && r.current.parentNode) {
      r.current.classList.add("cancelled");
      const stamp = document.createElement("span");
      stamp.className = "cancelled-stamp";
      stamp.textContent = t("cancelled");
      r.current.appendChild(stamp);
    }
    // Measure once after all in-flow actions, respecting replay and scrollback.
    maybeScroll(session);
  }
  r.current = null;
  r._lastParseTime = 0;
  r._lastParsedText = '';
  r.text = "";
  r._renderedLen = 0;
  r._renderedBlockCount = 0;
};

export const closeReply = (session, complete = false) => finishReply(session, false, complete);
export const cancelReply = (session) => finishReply(session, true);

export function hydrateImages(session, retainedImages = [], root = session.reply?.current) {
  const id = session.id;
  // Replay replies are built off-DOM. Initialize after the batch is mounted,
  // otherwise the shared removal observer disposes a not-yet-mounted image.
  if (!root?.isConnected) return;
  globalThis.AsHubImageResources?.hydrate(root, {
    scope: id, current: () => session.isConnected && session.id === id,
    resolve: image => `/${id}/image-resources/${image}`,
    lang: lang.peek(),
    open: (url,name,current) => globalThis.AsHubFilePreview?.open({url,name,current,lang:lang.peek(),pdfBase:'/vendor/pdfjs/'}),
  }, retainedImages.filter(node => !root.contains(node)));
}

// Relative images belong to the reply's conversation, not the active tab URL.
function resolveReplyImages(root, id) {
  for (const image of root.querySelectorAll('img[src]')) {
    try {
      const file = artifactLink(image.getAttribute('src'), `${location.origin}/${id}/`);
      if (file) {
        image.setAttribute('src', file.pathname + file.search);
        if (!image.closest('a')) { image.setAttribute('role', 'button'); image.tabIndex = 0; }
      }
    } catch { /* Keep malformed sources inert/broken rather than guessing a path. */ }
  }
}
