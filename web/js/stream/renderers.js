import {
  escape, langForPath, highlightDiffLine,
  diffToText, copyToClipboard,
} from "../utils.js";
import { append } from "./tool-group.js";
import { t, lang } from "../i18n.js";
import { icon } from '../icons.js';
import "../conversation-presentation.js";

const { usageMetrics } = globalThis.AsHubConversationPresentation;
const { toolDisplayName } = globalThis.AsHubConversationPresentation;

// Let the native disclosure own visibility, including late results and children
// that never invoked a tool. Updating the stream must not reopen a closed row.
export function createSubagentBlock(type, taskText, batch = false) {
  const block = document.createElement('details');
  block.className = 'subagent-block';
  const roles = { reviewer: '审查', review: '审查', explore: '探索', research: '研究', worker: '执行', implement: '实现', plan: '规划' };
  const label = lang.value === 'zh' && Object.hasOwn(roles, type) ? roles[type] : type;
  const text = String(taskText ?? '');
  // Bound by code points; keep numbered steps and initials such as “e.g.” intact.
  const summary = text.trim().match(/^[^\r\n。]{0,160}/u)[0].split(/(?<=\p{L}{2})\.\s/u, 1)[0];
  block.innerHTML =
    `<summary class="subagent-head">` +
      `<span class="subagent-icon">${icon('collab')}</span><span class="subagent-spinner"></span>` +
      `<span class="subagent-type-badge">${escape(label)}</span>` +
      `<span class="subagent-label">${escape(summary)}</span>` +
      `<span class="subagent-notice"></span><span class="subagent-phase"></span>` +
      `<span class="subagent-tools-count"></span><span class="subagent-elapsed"></span>` +
    `</summary>` +
    `<div class="subagent-detail">` +
      `<div class="subagent-prompt"></div><div class="subagent-meta"></div>` +
      `<div class="subagent-body"></div><div class="subagent-result" hidden></div>` +
    `</div>`;
  block.querySelector('.subagent-type-badge').title = type;
  if (batch) block.classList.add('subagent-batch');
  else block.querySelector('.subagent-prompt').textContent = text;
  return block;
}

export function renderSubagentCancellation(block, head) {
  block.classList.remove("subagent-failed");
  block.classList.add("subagent-cancelled");
  if (!head) return;
  const icon = head.querySelector(".subagent-icon");
  if (icon) { icon.textContent = "■"; icon.style.color = ""; }
  head.querySelector(".subagent-degraded")?.remove();
  if (!block.classList.contains('subagent-swarm')) {
    const meta = block.querySelector('.subagent-meta');
    meta?.querySelector('.subagent-tokens-used')?.remove();
    meta?.querySelector('.subagent-id')?.remove();
  }
  if (head.querySelector(".subagent-cancelled-badge")) return;
  const badge = document.createElement("span");
  badge.className = "subagent-cancelled-badge";
  badge.textContent = t("subagent.cancelled");
  head.appendChild(badge);
}

// Per-view data only: background replay must never write to the shared composer.
export const renderUsage = (session) => {
  const st = session.state;
  if (!st?.lastUsage) return null;
  const metrics = usageMetrics(st.lastUsage, st.contextWindow);
  const { contextTokens, contextEstimated, contextPercent } = metrics;
  const ctxText = contextTokens === null ? '' : `${contextEstimated ? '≈' : ''}${(contextTokens / 1000).toFixed(1)}k`
    + (contextPercent === null ? '' : ` / ${(st.contextWindow / 1000).toFixed(0)}k`);
  return { ...metrics, ctxText, level: contextPercent >= 90 ? 'hot' : contextPercent >= 75 ? 'warn' : 'normal' };
};

export const renderTurnSep = (session, ts, beforeNode = null) => {
  const sep = document.createElement("div");
  sep.className = "turn-sep";
  const date = ts ? new Date(ts) : new Date();
  const timeStr = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const dateStr = date.toLocaleDateString([], { month: "short", day: "numeric" });

  // Show date for first turn of a new day
  const today = dateStr;
  let dateLabel = "";
  if (session._lastSepDate !== today) {
    session._lastSepDate = today;
    dateLabel = `${today} · `;
  }

  sep.innerHTML =
    `<span class="turn-line"></span>` +
    `<span class="turn-time">${dateLabel}${timeStr}</span>` +
    `<span class="turn-line"></span>`;
  append(session, sep);
  // Explicit ownership prevents the pending-message anchor from separating
  // a consumed user message from its timestamp. Both may live in a fragment.
  if (beforeNode) beforeNode.before(sep);
  return sep;
};

export const renderErrorCard = (message, detail) => {
  const card = document.createElement("div");
  card.className = "err-card";
  const head = document.createElement("div");
  head.className = "err-card-head";
  head.innerHTML =
    `<span class="err-card-icon">!</span>` +
    `<span class="err-card-title">${escape(message || t("error"))}</span>`;
  card.appendChild(head);
  const detailText = String(detail ?? "").trim();
  if (detailText) {
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "err-card-toggle";
    toggle.textContent = t("show.details");
    head.appendChild(toggle);
    const body = document.createElement("pre");
    body.className = "err-card-body";
    body.textContent = detailText;
    body.hidden = true;
    toggle.addEventListener("click", () => {
      body.hidden = !body.hidden;
      toggle.textContent = body.hidden ? t("show.details") : t("hide.details");
    });
    card.appendChild(body);
  }
  return card;
};

export const renderDiffBlock = (diff, filePath) => {
  const wrap = document.createElement("div");
  wrap.className = "diff-block wrapped";
  const lang = langForPath(filePath);
  const head = document.createElement("div");
  head.className = "diff-head";
  const sign = `+${diff.added ?? 0} -${diff.removed ?? 0}`;
  head.innerHTML =
    `<span class="diff-path">${escape(filePath ?? "")}</span>` +
    `<span class="diff-stat">${sign}</span>` +
    `<span class="diff-actions">` +
      `<button class="diff-btn diff-wrap" title="${t("diff.toggle.wrap")}">${t("wrap")}</button>` +
      `<button class="diff-btn diff-copy" title="${t("diff.copy.patch")}">${t("copy")}</button>` +
    `</span>`;
  wrap.appendChild(head);
  head.querySelector(".diff-wrap").addEventListener("click", () => {
    wrap.classList.toggle("wrapped");
  });
  head.querySelector(".diff-copy").addEventListener("click", (ev) => {
    copyToClipboard(diffToText(diff, filePath), ev.currentTarget);
  });
  const body = document.createElement("div");
  body.className = "diff-body";
  const rows = document.createElement("div");
  rows.className = "diff-rows";
  body.appendChild(rows);
  wrap.appendChild(body);
  const hunks = Array.isArray(diff.hunks) ? diff.hunks : [];
  for (let h = 0; h < hunks.length; h++) {
    const hunk = hunks[h];
    if (h > 0) {
      const sep = document.createElement("div");
      sep.className = "diff-sep";
      sep.textContent = "⋯";
      rows.appendChild(sep);
    }
    for (const line of hunk.lines ?? []) {
      const row = document.createElement("div");
      row.className = `diff-line diff-${line.type}`;
      const oldNo = line.oldNo == null ? "" : String(line.oldNo);
      const newNo = line.newNo == null ? "" : String(line.newNo);
      const sign = line.type === "added" ? "+" : line.type === "removed" ? "-" : " ";
      row.innerHTML =
        `<span class="diff-no diff-old">${oldNo}</span>` +
        `<span class="diff-no diff-new">${newNo}</span>` +
        `<span class="diff-sign">${sign}</span>` +
        `<span class="diff-text hljs">${highlightDiffLine(line.text, lang)}</span>`;
      rows.appendChild(row);
    }
  }
  return wrap;
};

const { toolCategory, formatStepDuration } = globalThis.AsHubConversationPresentation;

export const renderToolIcon = kind => icon(kind, {className: 'tool-icon'});

export const buildToolRow = (p) => {
  observeToolLanguage();
  const row = document.createElement("div");
  row.className = "tool-row";
  if (p?.toolCallId) row.dataset.callId = p.toolCallId;
  if (p?.kind) row.dataset.kind = p.kind;
  // Bare tool name for collapsed group summaries (icon/title markup varies).
  row.dataset.toolName = p?.name ?? p?.title ?? "";
  row.dataset.toolTitle = p?.title ?? "";
  row.title = row.dataset.toolName;

  const category = toolCategory(p);
  const iconHtml = renderToolIcon(category);
  const raw = (p?.rawInput && typeof p.rawInput === "object") ? p.rawInput : {};
  // agent-loop appends ": <description>" to bash titles; strip it.
  let title = p?.title || p?.name || t("tool");
  if ((raw.command || raw.source) && title.includes(":")) title = title.split(":")[0];
  title = toolDisplayName({ ...p, title }, lang?.value);

  const hasSource = typeof raw.source === "string" && raw.source.trim().length > 0;
  const sourceLanguage = typeof p?.sourceLanguage === "string" ? p.sourceLanguage : "";

  let detail = p?.displayDetail;
  if (hasSource) detail = "";
  if (!detail && Array.isArray(p?.locations) && p.locations[0]?.path) {
    detail = p.locations[0].path + (p.locations[0].line ? `:${p.locations[0].line}` : "");
  }
  if (!detail) {
    if (raw.command) detail = `$ ${raw.command}`;
    else if (hasSource) detail = raw.source;
    else detail = raw.pattern ?? raw.query ?? raw.path ?? (p?.name?.startsWith("conversation_") ? raw.id ?? (Array.isArray(raw.targets) ? raw.targets.map(target => target?.id).filter(id => typeof id === "string").join(", ") : "") : "");
  }

  const command = hasSource ? raw.source : typeof raw.command === 'string' ? raw.command : '';
  if (command) detail = command;
  else if (p.name === 'read_files' && Array.isArray(raw.files)) detail = raw.files.map(f=>f?.path).filter(Boolean).join(', ') || detail;
  else if ((p.name === 'grep' || p.name === 'locate_read') && raw.pattern) detail = [raw.pattern, raw.path].filter(Boolean).join(' · ');
  else if (p.name === 'display_images' && Array.isArray(raw.images)) detail = raw.images.map(image=>image?.path).filter(Boolean).join(', ') || detail;
  if (category === 'desktop' && typeof raw.appName === 'string') row.dataset.app = raw.appName;
  const prose = category === 'desktop' || category === 'browser';
  if (prose && !detail) detail = raw.goal || raw.expect || raw.url;
  const target = String(detail || row.dataset.app || '');
  row.innerHTML = `<span class="tool-ico" aria-hidden="true">${iconHtml}</span>` +
    `<span class="tool-main"><span class="tool-label">${escape(title)}</span>` +
    `<span class="tool-detail${prose ? ' is-prose' : ''}">${escape(target.slice(0, 400))}</span></span>` +
    '<span class="tool-mark"></span>';
  if (target) row.title = `${row.dataset.toolName} · ${target}`;
  if (command) {
    const bar = document.createElement('div');
    bar.className = 'step-inspect-bar';
    bar.innerHTML = renderToolDetail(command, raw, sourceLanguage);
    const copy = document.createElement('button');
    copy.type = 'button'; copy.className = 'tool-body-btn copy-btn'; copy.textContent = t('copy');
    copy.addEventListener('click', () => copyToClipboard(command, copy));
    bar.appendChild(copy);
    row._commandBar = bar;
  }

  return row;
};

export const renderToolDetail = (detail, raw, sourceLanguage = "") => {
  if (raw?.source && typeof raw.source === "string") {
    const src = raw.source;
    let html = escape(src);
    let langClass = "";
    if (sourceLanguage && window.hljs && window.hljs.getLanguage(sourceLanguage)) {
      try {
        html = window.hljs.highlight(src, { language: sourceLanguage }).value;
        langClass = ` language-${escape(sourceLanguage)}`;
      } catch {}
    }
    return `<code class="tool-detail tool-cmd hljs${langClass}">${html}</code>`;
  }
  if (!detail) return "";
  if (raw?.command && typeof raw.command === "string") {
    const cmd = raw.command;
    let html = escape(cmd);
    if (window.hljs) {
      try { html = window.hljs.highlight(cmd, { language: "bash" }).value; } catch {}
    }
    return `<code class="tool-detail tool-cmd hljs language-bash">$ ${html}</code>`;
  }
  return `<span class="tool-detail">${escape(detail)}</span>`;
};

const TOOL_BODY_COLLAPSE = 12;

export const renderToolBody = (lines) => {
  const all = lines.join("\n");
  const wrap = document.createElement("div");
  wrap.className = "tool-body";
  const pre = document.createElement("pre");
  pre.className = "tool-body-text";
  wrap.appendChild(pre);

  const hasMore = lines.length > TOOL_BODY_COLLAPSE;
  const setExpanded = (on) => {
    pre.textContent = on ? all : lines.slice(0, TOOL_BODY_COLLAPSE).join("\n");
    if (toggle) toggle.textContent = on
      ? t("show.less")
      : t("show.n.more", { n: lines.length - TOOL_BODY_COLLAPSE });
    wrap.classList.toggle("expanded", on);
  };

  const actions = document.createElement("div");
  actions.className = "tool-body-actions";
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
  let toggle = null;
  if (hasMore) {
    toggle = document.createElement("button");
    toggle.className = "tool-body-btn";
    actions.appendChild(toggle);
    toggle.addEventListener("click", () =>
      setExpanded(!wrap.classList.contains("expanded"))
    );
  }
  actions.appendChild(copyBtn);
  wrap.appendChild(actions);
  setExpanded(false);
  return wrap;
};

// Only a host debug receipt can relate two observations. Never infer a
// recovery from the next command, its exit code, or text in a tool log.
function debugDiagnostic(raw, outcome) {
  if (typeof raw !== 'string' || raw.length > 220000) return;
  let run;
  try { run = JSON.parse(raw); } catch { return; }
  if (run?.state === 'incomparable' && run.comparable === false) return 'unverified';
  if (run?.state === 'compared' && run.comparable === true && run.delta?.recurringFailure > 0) return 'reproduced';
  if (!run?.runId) return;
  if (run.state === 'stale' || run.state === 'interrupted') return 'unverified';
  if (run.state === 'unresolved') return 'unresolved';
  if (outcome !== 'ended' || run.state !== 'clean' || run.lastTest?.passed !== true) return;
  const checks = run.testEvidence?.observations;
  if (Array.isArray(checks) && checks.some(check => check?.delta?.nowPassing > 0)) return 'recovered';
}

export function finishToolRow(row, p, outcome, end) {
  const mark = row.querySelector('.tool-mark') || row.appendChild(document.createElement('span'));
  mark.className = 'tool-mark';
  const diff = p.resultDisplay?.body?.diff;
  const elapsed = end == null ? '' : formatStepDuration(end - Number(row.dataset.startedAt));
  const summary = String(p.resultDisplay?.summary ?? '');
  mark.title = [summary, elapsed].filter(Boolean).join(' · ');
  if (row.dataset.toolName === 'workflow_debug' && (outcome === 'ended' || outcome === 'failed')) {
    const diagnostic = debugDiagnostic(p.rawOutput, outcome);
    if (diagnostic) {
      row.dataset.diagnostic = diagnostic;
      mark.dataset.detail = mark.title;
    }
  }
  if (outcome === 'failed' && Number.isFinite(p.exitCode) && p.exitCode !== 0) row.dataset.exit = String(p.exitCode);
  if (outcome === 'partial') row.dataset.reason = p.degraded === 'budget' ? 'subagent.partial.budget' : 'subagent.partial.iterations';
  if (outcome === 'ended') mark.textContent = diff ? `+${diff.added ?? 0} −${diff.removed ?? 0}` : elapsed || summary;
  localizeToolRow(row);
}

function localizeToolRow(row) {
  const { diagnostic, exit } = row.dataset;
  const failed = row.classList.contains('err') && !diagnostic;
  const label = row.querySelector('.tool-label');
  if (label) label.textContent = toolDisplayName({name:row.dataset.toolName, kind:row.dataset.kind, title:row.dataset.toolTitle, failed}, lang?.value);
  const mark = row.querySelector('.tool-mark');
  if (!mark) return;
  const code = exit ? `${lang?.value === 'zh' ? '退出码' : 'Exit'} ${exit}` : '';
  if (diagnostic) {
    mark.textContent = t(`activity.${diagnostic}`);
    mark.title = [mark.textContent, code, mark.dataset.detail].filter(Boolean).join(' · ');
  } else if (failed) mark.textContent = code || t('error');
  else if (row.classList.contains('cancelled')) mark.textContent = t('subagent.cancelled');
  else if (row.dataset.reason) mark.textContent = t(row.dataset.reason);
}

// Existing rows follow the interface language without replacing output nodes.
let observingToolLanguage = false;
function observeToolLanguage() {
  if (observingToolLanguage) return;
  observingToolLanguage = true;
  document.addEventListener("langchange", () => {
    document.querySelectorAll('.tool-row').forEach(localizeToolRow);
  });
}
