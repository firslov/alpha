import { maybeScroll } from "./scroll.js";
import { t } from "../i18n.js";

const LIVE_OUTPUT_MAX_LINES = 2000;
const LIVE_OUTPUT_MAX_CHARS = 256 * 1024; // UTF-16 units including newlines

// A progress stream may never emit a newline. Bound the whole ring, not just
// its line count, and release dropped strings even before the next paint.
function trimOutput(lo) {
  while (lo.chars > LIVE_OUTPUT_MAX_CHARS) {
    lo.sizeTruncated = true;
    const line = lo.lines[lo.start];
    let cut = lo.chars - LIVE_OUTPUT_MAX_CHARS;
    if (cut <= line.length) {
      if (line.charCodeAt(cut) >= 0xdc00 && line.charCodeAt(cut) <= 0xdfff) cut++;
      lo.lines[lo.start] = line.slice(cut);
      lo.chars -= cut;
    } else {
      lo.chars -= line.length + 1;
      lo.lines[lo.start] = '';
      lo.start = (lo.start + 1) % LIVE_OUTPUT_MAX_LINES;
      lo.count--;
    }
  }
}

// Keep the notice outside the bounded log buffer: trimming subsequent chunks
// must never remove it. Use the same representation for display and copying.
const outputText = (lo, limit = lo.count) => {
  // Read the ring in order only at paint/finalization, never on each chunk.
  const size = Math.min(limit, lo.count);
  let lines = lo.lines;
  if (lo.start || size < lines.length) {
    lines = new Array(size);
    for (let i = 0; i < size; i++) lines[i] = lo.lines[(lo.start + i) % LIVE_OUTPUT_MAX_LINES];
  }
  const text = lines.join("\n");
  if (lo.sizeTruncated) return `${t("output.truncatedSize")}\n${text}`;
  return lo.truncated
    ? `${t("output.truncated", { n: LIVE_OUTPUT_MAX_LINES })}\n${text}`
    : text;
};

export const createLiveOutputState = () => ({ rows: new Map(), buffers: new Map() });

// Commands, streaming logs and completion frames all share one disclosure.
export function ensureStepInspector(row) {
  const next = row.nextElementSibling;
  if (next?.classList.contains("step-inspect")) return next;
  const panel = document.createElement("div");
  panel.className = "step-inspect";
  panel.hidden = true;
  if (row._commandBar) {
    panel.appendChild(row._commandBar);
    panel.addEventListener('pointerdown', () => { panel.dataset.interacted = '1'; }, { once:true });
  }
  row.parentNode.insertBefore(panel, row.nextSibling);
  row.dataset.inspectable = "1";
  row.setAttribute("role", "button");
  row.setAttribute("tabindex", "0");
  row.setAttribute("aria-expanded", "false");
  // Activity content owns click and keyboard delegation, including child tools.
  if (!row.closest(".execution-activity")) {
    const toggle = () => {
      panel.hidden = !panel.hidden;
      row.setAttribute("aria-expanded", String(!panel.hidden));
    };
    row.addEventListener("click", toggle);
    row.addEventListener("keydown", event => {
      if (event.key !== "Enter" && event.key !== " ") return;
      event.preventDefault();
      toggle();
    });
  }
  return panel;
}

const flushLiveOutput = (session, lo) => {
  lo.rafPending = false;
  const el = lo.blockEl;
  el.textContent = outputText(lo);
  el.scrollTop = el.scrollHeight;
  maybeScroll(session);
};

const scheduleLiveOutput = (session, state, key, lo) => {
  if (lo.rafPending) return;
  lo.rafPending = true;
  requestAnimationFrame(() => {
    if (session.liveOutput === state && state.buffers.get(key) === lo) flushLiveOutput(session, lo);
  });
};

const preserveChild = (key, row) => !!key && !!row.closest(".subagent-block");

export const finalizeLiveOutput = (session, preserveChildren = true) => {
  const state = session?.liveOutput;
  if (!state) return;
  for (const [key, row] of state.rows) {
    // Background child calls may outlive their parent’s reply.
    if (preserveChildren && preserveChild(key, row)) continue;
    const lo = state.buffers.get(key);
    if (lo) {
      if (row.closest('.execution-activity')) { absorbAsToolBody(session, key); continue; }
      if (lo.rafPending) flushLiveOutput(session, lo);
      lo.blockEl.classList.add("final");
      state.buffers.delete(key);
    }
    state.rows.delete(key);
  }
};

export const appendLiveOutputChunk = (session, chunk, callId) => {
  const state = session?.liveOutput;
  if (!chunk || !state) return;
  // Old producers can omit the ID. Only a single active row makes that
  // attribution unambiguous; a supplied ID must never fall back to another row.
  const key = typeof callId === "string" && callId ? callId
    : state.rows.size === 1 ? state.rows.keys().next().value : undefined;
  const row = key === undefined ? null : state.rows.get(key);
  if (!row?.parentNode) return;

  let lo = state.buffers.get(key);
  if (!lo) {
    const block = document.createElement("pre");
    block.className = "tool-body tool-body-live";
    lo = { lines: [''], start: 0, count: 1, chars: 0, blockEl: block, rafPending: false, truncated: false, sizeTruncated: false };
    state.buffers.set(key, lo);
    if (row.closest('.execution-activity')) {
      const panel = ensureStepInspector(row);
      if (!panel.dataset.interacted) {
        panel.hidden = false;
        row.setAttribute('aria-expanded', 'true');
      }
      panel.appendChild(block);
      const keep = () => { panel.dataset.interacted = '1'; };
      for (const type of ['pointerdown','wheel','focusin']) block.addEventListener(type, keep, { once: true, passive: true });
    } else row.parentNode.insertBefore(block, row.nextSibling);
  }

  // One extra unit lets trimOutput detect a split surrogate at the boundary.
  const tail = chunk.slice(-LIVE_OUTPUT_MAX_CHARS - 1);
  const parts = tail.split("\n");
  lo.chars += tail.length;
  lo.lines[(lo.start + lo.count - 1) % LIVE_OUTPUT_MAX_LINES] += parts[0];
  for (let i = 1; i < parts.length; i++) {
    const next = (lo.start + lo.count) % LIVE_OUTPUT_MAX_LINES;
    if (lo.count === LIVE_OUTPUT_MAX_LINES) {
      lo.chars -= lo.lines[lo.start].length + 1;
      lo.truncated = true;
      lo.start = (lo.start + 1) % LIVE_OUTPUT_MAX_LINES;
    } else lo.count++;
    lo.lines[next] = parts[i];
  }
  trimOutput(lo);
  scheduleLiveOutput(session, state, key, lo);
};

export const absorbAsToolBody = (session, callId) => {
  const state = session?.liveOutput;
  if (!state) return false;
  const key = callId || "";
  const row = state.rows.get(key);
  state.rows.delete(key);
  const lo = state.buffers.get(key);
  if (!lo) return false;
  state.buffers.delete(key);
  if (lo.rafPending) flushLiveOutput(session, lo);
  const blockEl = lo.blockEl;
  blockEl.classList.add("final");
  const lineCount = lo.count;
  const all = outputText(lo);
  const LIMIT = 6;
  const preview = outputText(lo, LIMIT);

  const textEl = document.createElement("span");
  textEl.className = "tool-body-text";
  textEl.textContent = all;
  blockEl.textContent = "";
  blockEl.appendChild(textEl);

  const actions = document.createElement("div");
  actions.className = "tool-body-actions";

  if (lineCount > LIMIT) {
    textEl.textContent = preview;
    const toggle = document.createElement("button");
    toggle.className = "tool-body-btn";
    toggle.textContent = t("show.n.more", { n: lineCount - LIMIT });
    let expanded = false;
    toggle.addEventListener("click", () => {
      expanded = !expanded;
      textEl.textContent = expanded ? all : preview;
      toggle.textContent = expanded
        ? t("show.less")
        : t("show.n.more", { n: lineCount - LIMIT });
      blockEl.classList.toggle("expanded", expanded);
    });
    actions.appendChild(toggle);
  }

  const copyBtn = document.createElement("button");
  copyBtn.className = "tool-body-btn copy-btn";
  copyBtn.textContent = t("copy");
  copyBtn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(all);
      copyBtn.classList.add("copied");
      copyBtn.textContent = t("copied");
      setTimeout(() => {
        copyBtn.classList.remove("copied");
        copyBtn.textContent = t("copy");
      }, 1200);
    } catch (e) { console.error("clipboard", e); }
  });
  actions.appendChild(copyBtn);

  blockEl.appendChild(actions);
  const panel = blockEl.parentNode;
  if (panel?.classList.contains('step-inspect') && !panel.dataset.interacted) {
    panel.hidden = true;
    row.setAttribute('aria-expanded', 'false');
  }
  return true;
};

export const trackToolRow = (session, row) => {
  const state = session?.liveOutput;
  if (!state || !row) return;
  const key = row.dataset.callId || "";
  const old = state.rows.get(key);
  if (old && old !== row) absorbAsToolBody(session, key);
  state.rows.set(key, row);
};
