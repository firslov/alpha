import "./conversation-presentation.js";
import { conversationEntries } from "./extensions/entry-state.js";
import { getSession, pinnedIds } from "./store.js";
import { syncQuota, invalidateQuota, invalidateSessionQuota, cachedQuotaWindows } from './extensions/codex-quota.js';
import { mountTelemetry } from './composer-telemetry.js';
import { BALANCE_PROVIDERS, createProviderBalanceUI } from './extensions/provider-balance.js';
import { directoryLabels } from './directory-labels.js';
import { presentApproval, formatApprovalTime, showApprovalResult } from './approval-labels.js';
import { appendApprovalPreview } from "./approval-preview.js";
import { findQueued, attachQueueEdit, updateQueuedBox } from "./queued-messages.js";
import { loadThinking, saveThinking, saveCodexFast, thinkingChoices, thinkingLabel } from "./thinking-control.js";
import { refreshActivity, activityFrameTime } from "./stream/activity.js";
import { readSwarmOutcome } from "./stream/swarm-result.js";
import { displayModel, reasoningLabel } from "./reasoning.js";
import { pickerSnapshot, discoverModels, modelRetryKey } from './model-catalog.js';
import { escape, stripAnsi, highlightWithin, renderMathIn, blockToText, fmtNum } from "./utils.js";
import { setBusy, homeDir } from "./state.js";
import { effect } from "../vendor/signals-core.js";
import { t, lang } from "./i18n.js";
import { icon as glyph } from './icons.js';
import { toast } from "./toast.js";
import { maybeScroll, forceScrollBottom } from "./stream/scroll.js";
import { append, appendAfterPending, appendToGroup, bumpToolCount, insertStreamNode, closeToolGroup, refreshToolSummaries } from "./stream/tool-group.js";
import {
  renderTurnSep, renderErrorCard,
  renderDiffBlock, renderToolBody, buildToolRow, createSubagentBlock, renderSubagentCancellation, finishToolRow,
} from "./stream/renderers.js";
import {
  showThinking, hideThinking,
  appendThinkingChunk, finalizeThinking,
  sweepOrphanThinking,
  updateRequestStatus,
} from "./stream/thinking.js";
import {
  appendReplyChunk, fillFinalReply, closeReply, cancelReply,
  sawLiveSegment, startNewSegment,
} from "./stream/reply.js";
import {
  appendLiveOutputChunk, finalizeLiveOutput,
  absorbAsToolBody, trackToolRow, ensureStepInspector,
} from "./stream/live-output.js";
import { createUserBox } from "./actions.js";
import { updateSessionTitle, setSessionStatus } from "./sidebar.js";
import { startShellBlock, finishShellBlock } from "./stream/shell-block.js";
import { createTodoBlock, updateTodoBlock, settleTodoBlock } from "./stream/todo-block.js";

// Lazy file panel — only loaded when shell cwd changes
const refreshFilesIfOpen = async () => {
  const panel = document.getElementById("files-panel");
  if (!panel || panel.hasAttribute("hidden")) return;
  try {
    const m = await import("./files-panel.js");
    m.refreshFilesIfOpen();
  } catch {}
};

// ── System notifications (backgrounded window) ───────────────────
// Agents often run in the background; a hidden window would miss the
// 30s permission window or a finished reply.  Opt-in via the toggle in
// config-panel.js (localStorage "ash.notify"), default off.

const notifyEnabled = () => {
  try { return localStorage.getItem("ash.notify") === "1"; } catch { return false; }
};

const sendSystemNotification = (title, body) => {
  if (!document.hidden) return;
  if (typeof Notification === "undefined") return;
  if (!notifyEnabled() || Notification.permission !== "granted") return;
  try {
    const n = new Notification(title, { body });
    n.onclick = () => {
      window.focus();
      try { window.electronAPI?.focusWindow?.(); } catch {}
      n.close();
    };
  } catch {}
};

// Best-effort label for the notification body: sidebar title first,
// then the session's last query.
const sessionLabel = (session) => {
  try {
    const el = document.querySelector(
      `li[data-session-id="${CSS.escape(session?.id ?? "")}"] .session-title`
    );
    const text = el?.textContent?.trim();
    if (text) return text;
  } catch {}
  const q = session?.state?.lastQuery ?? "";
  return q.length > 60 ? q.slice(0, 60) + "…" : q;
};

// Preset and resume tools both launch a subagent.
const SUBAGENT_TOOL_NAMES = { plan: "plan", explore: "explore", review: "review", research: "research", implement: "implement", subagent_resume: "resume" };
// The todolist tool renders as a single TODO card driven by agent:todo
// events — its tool-started/completed frames must not build tool-rows.
const TODO_TOOL_NAME = "todolist";
const SWARM_TOOL_NAME = "agentswarm";

// Parallel subagent block tracking: launch toolCallId → block and
// subagentId → block, so nested tool events route to the right block when
// several subagents run in one batch.  Lazily created on the SessionView
// instance (its own fields live in session-view.js).
const saMaps = (sv) => {
  if (!sv._saBlocksByCallId) sv._saBlocksByCallId = new Map();
  if (!sv._saBlocksBySaId) sv._saBlocksBySaId = new Map();
};
export const clearSaMaps = (sv) => {
  sv._saBlocksByCallId?.clear();
  sv._saBlocksBySaId?.clear();
  sv._nativeTasks = null;
};

// A batch shares a launch call, and a fresh core can reuse t1. Only the
// lifecycle frame supplies the authoritative link to a particular child.
const taskKey = (epoch, id) => (typeof epoch === 'string' && epoch || Number.isSafeInteger(epoch)) &&
  typeof id === 'string' && id ? JSON.stringify([epoch, id]) : null;
const nativeTasks = sv => sv._nativeTasks ??= { active: new Map(), recent: new Map(), early: new Map() };
const rememberTask = (map, key, value) => {
  map.delete(key);
  map.set(key, value);
  if (map.size > 128) map.delete(map.keys().next().value);
};
const taskRunning = p => p.status === 'queued' || p.status === 'running';
const renderTask = (line, p) => {
  const zh = lang.value === 'zh';
  const status = zh ? { queued: '排队中', running: '运行中', done: '已完成', failed: '失败', cancelled: '已取消', stopped: '已停止' }[p.status] : p.status;
  const detail = [p.id, status];
  if (p.background) detail.push(zh ? '后台' : 'background');
  if (taskRunning(p) && Number.isFinite(p.tokens)) detail.push(`${p.tokens} tokens`);
  if (typeof p.activity === 'string' && p.activity) detail.push(p.activity.slice(0, 160));
  line.textContent = detail.join(' · ');
  const notices = [];
  if (p.pendingSteers > 0) notices.push(zh ? `${p.pendingSteers} 条补充待消费` : `${p.pendingSteers} pending steer(s)`);
  if (p.undelivered > 0) notices.push(zh ? `${p.undelivered} 条补充未消费` : `${p.undelivered} undelivered steer(s)`);
  const notice = line.closest('.subagent-block')?.querySelector('.subagent-notice');
  if (notice) notice.title = notice.textContent = notices.join(' · ');
  if (notices.length) {
    const warning = document.createElement('span');
    warning.textContent = ` · ${notices.join(' · ')}`;
    line.append(warning);
  }
  line.dataset.status = p.status;
};
const linkTask = (sv, block, p) => {
  const key = taskKey(p.taskEpoch, p.nativeTaskId);
  if (!key) return;
  const { active, early } = nativeTasks(sv);
  const line = document.createElement('div');
  line.className = 'subagent-task';
  line.textContent = p.nativeTaskId;
  block.querySelector('.subagent-meta').appendChild(line);
  block._taskKey = key;
  active.set(key, line);
  if (early.has(key)) {
    renderTask(line, early.get(key));
    early.delete(key);
  }
};
// Swarm progress blocks: swarmId → block element.  Lazily created on the
// SessionView instance; cleared on branch switch alongside the sa maps.
const swarms = (sv) => {
  if (!sv._swarms) sv._swarms = new Map();
  return sv._swarms;
};
// Update a swarm progress block's N/M counter in place.
const updateSwarmCount = (block, p) => {
  const count = block.querySelector(".swarm-count");
  if (!count) return;
  const done = Number(p?.done ?? 0);
  const total = block._swarmTotal || done;
  count.textContent = `${done}/${total}`;
  if (Number(p?.failed ?? 0) > 0) count.classList.add("swarm-failed");
};
// Owning subagentId of a nested tool id (`${subagentId}-tool-${n}`), or "".
const saIdFromToolId = (id) => {
  if (typeof id !== "string") return "";
  const i = id.lastIndexOf("-tool-");
  return i > 0 ? id.slice(0, i) : "";
};
import { compactReasoning } from "./stream/compact.js";
import { activeSession, activeSessionId, startupReady, globalConnState, sessions, forceReconnect, replaceSessionTab } from "./session-manager.js";

// Shared page chrome — reflects the active session, not whatever frame just arrived.
const conn = document.getElementById("conn");
const dot = document.querySelector(".live-dot");
const instanceLabel = document.getElementById("instance");
const pageLoader = document.getElementById("page-loader");
const loaderBar = document.getElementById("page-loader-bar");
const loaderBarFill = document.getElementById("page-loader-bar-fill");

if (loaderBar) loaderBar.classList.add("visible");
const progressTimers = loaderBarFill ? [[100, 30], [1200, 65], [3000, 90]].map(([ms, percent]) =>
  setTimeout(() => { loaderBarFill.style.width = `${percent}%`; }, ms)) : [];

export const hidePageLoader = () => {
  if (!pageLoader || pageLoader.classList.contains("hidden")) return;
  // Inventory/replay already gate readiness. Let CSS fade out without a second delay.
  progressTimers.forEach(timer => clearTimeout(timer));
  if (loaderBarFill) loaderBarFill.style.width = "100%";
  pageLoader.classList.add("hidden");
};

// Optional provider balance UI uses the shared host feature lifecycle.
const { syncAllBalanceChips, refreshProviderBalance, getCachedProviderBalance } = createProviderBalanceUI({
  sessions, invalidateQuota, refreshModelChip: session => refreshModelChip(session),
});
const composerModelBtn = document.querySelector('#form .composer-model-btn');
const composerPrefs = document.querySelector('.chat-wrap');
const titleLocation = document.getElementById('session-cwd-meta');
const telemetry = mountTelemetry(activeSession, getCachedProviderBalance, () => hideModelDropdown());
const renderUsage = session => {
  if (session === activeSession.peek()) telemetry.paint(session);
};
export const hideUsage = session => {
  if (session !== activeSession.peek()) return;
  hideModelDropdown();
  telemetry.close();
  telemetry.paint(session);
};

const retryConnection = document.getElementById("connection-retry");

/** @param {typeof globalConnState.value} cs */
const renderConnectionStatus = (cs) => {
  if (conn) switch (cs) {
    case "connected":     conn.textContent = t("conn.connected"); break;
    case "connecting":    conn.textContent = t("connecting"); break;
    case "reconnecting":  conn.textContent = t("reconnecting"); break;
    case "failed":        conn.textContent = t("conn.failed"); break;
    case "nosession":     conn.textContent = t("no.session"); break;
  }
  if (dot) {
    dot.classList.toggle("stale", cs !== "connected");
    // Semantic hooks for chrome.css: amber pulse while (re)connecting,
    // warning tone on failure (live.css's .reconnecting rule was dead CSS
    // until these toggles landed).
    dot.classList.toggle("reconnecting", cs === "connecting" || cs === "reconnecting");
    dot.classList.toggle("failed", cs === "failed");
  }
  if (retryConnection) {
    if (cs !== "failed" && document.activeElement === retryConnection) {
      document.getElementById("sidebar-toggle")?.focus({ preventScroll: true });
    }
    retryConnection.hidden = cs !== "failed";
    if (cs === "failed") retryConnection.textContent = t("conn.retry");
  }
};

effect(() => {
  const cs = globalConnState.value;
  renderConnectionStatus(cs);
  if (startupReady.value && (!activeSessionId.value || cs === "failed" || cs === "reconnecting")) hidePageLoader();
});
document.addEventListener("langchange", () => renderConnectionStatus(globalConnState.peek()));
retryConnection?.addEventListener("click", () => {
  if (globalConnState.peek() === "failed") forceReconnect();
});

export const renderInstanceLabel = () => {
  if (!instanceLabel) return;
  const ai = activeSession.peek()?.agentInfo;
  const showThink = ai?.thinkingSupported && ai?.thinkingLevel && ai.thinkingLevel !== "off" && ai.thinkingLevel !== "default";
  const inner = [displayModel(ai?.model, ai?.provider), showThink ? (Array.isArray(ai.thinkingLevels) ? thinkingLabel(ai.thinkingLevel) : reasoningLabel(ai.thinkingLevel, ai.provider)) : ""].filter(Boolean).join(" • ");
  const tag = inner ? `[${inner}]` : "";
  instanceLabel.textContent = [ai?.name, tag].filter(Boolean).join(" ");
};

// Track session switches; event-driven label updates read the session without subscribing.
effect(() => {
  activeSession.value;
  renderInstanceLabel();
});

export const REPLAY_FLUSH_DELAY = 12;  // ms

// ── Error classification (agent:error path only) ────────────────────
// Hub error messages are raw String(err) values ('fetch failed',
// '402 Payment Required', provider JSON…).  Map them to a friendly i18n
// category so the card headline is actionable; the original message is
// kept in the collapsible details.  Returns "auth" | "quota" |
// "network" | null (null = keep the raw message as the headline).
const classifyError = (raw) => {
  const msg = String(raw ?? "").toLowerCase();
  if (!msg) return null;
  if (/\b(401|403)\b/.test(msg) || msg.includes("unauthorized")
      || msg.includes("invalid api key") || msg.includes("forbidden")
      || msg.includes("authentication")) return "auth";
  if (/\b402\b/.test(msg) || msg.includes("balance") || msg.includes("quota")
      || msg.includes("余额不足")
      // "insufficient" alone is ambiguous — "insufficient permissions" is
      // an auth error, not a balance problem.
      || (msg.includes("insufficient") && /quota|balance|余额/.test(msg))) return "quota";
  if (msg.includes("fetch failed") || msg.includes("econnrefused")
      || msg.includes("enotfound") || msg.includes("etimedout")
      || msg.includes("network") || msg.includes("timeout")) return "network";
  return null;
};

// Open the config panel via its registered toggle button (avoids
// importing config-panel.js here).  No-op if already open — the toggle
// would otherwise close it.
const openConfigPanel = () => {
  const overlay = document.getElementById("config-overlay");
  if (overlay && !overlay.hidden && !overlay.hasAttribute("hidden")) return;
  document.getElementById("config-toggle")?.click();
};

// Measure a permission card's diff preview and toggle the clipped state.
// Must run when the card has layout — during replay the card sits in a
// DocumentFragment (scrollHeight 0), and a hidden view has no layout
// either.  A 0 height keeps the _needsClipMeasure flag so onReplayDone /
// the visibilitychange listener below can retry.  Threshold matches the
// CSS max-height of .permission-diff-wrap (130px, live.css).
const measureDiffClip = (card) => {
  if (!card?._needsClipMeasure) return;
  const wrap = card.querySelector(".permission-diff-wrap");
  const preview = wrap?.querySelector(".permission-diff");
  if (!wrap || !preview) { card._needsClipMeasure = false; return; }
  const h = preview.scrollHeight;
  if (h === 0) return; // no layout yet — retry later
  card._needsClipMeasure = false;
  const toggle = wrap.querySelector(".permission-diff-toggle");
  if (h > 130) wrap.classList.add("clipped");
  else if (toggle) toggle.hidden = true;
};

// Re-measure flagged cards when the tab comes back to the foreground
// (live frames that arrived while the view had no layout).
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  const el = activeSession.peek()?.streamEl;
  if (!el) return;
  for (const card of el.querySelectorAll(".permission-card")) measureDiffClip(card);
});

// Handlers run with `this` bound to the owning SessionView.
export const handlers = {
  "agent:providers:changed"() {
    if (!this.state?.replaying && this.id) invalidateSessionQuota(this.id);
    invalidateModelCache();
    document.dispatchEvent(new CustomEvent("ash:models-changed"));
  },
  "agent:info"(p) {
    if (p?.name === "web-renderer") return;
    // A confirmed identity supersedes pending model-switch HTTP responses.
    // Thinking-only updates must not cancel an unrelated model selection.
    const identityChanged = !!((p?.model && p.model !== this.agentInfo.model) || (p?.provider && p.provider !== this.agentInfo.provider));
    if (identityChanged) this._modelRequestSeq = (this._modelRequestSeq ?? 0) + 1;
    const thinkingChanged = identityChanged || typeof p?.codexFast === 'boolean' || typeof p?.thinkingLevel === "string"
      || typeof p?.thinkingSupported === "boolean" || Array.isArray(p?.thinkingLevels);
    // Live confirmation wins over older HTTP snapshots, including A → B → A
    // model changes where checking the final identity alone is insufficient.
    if (thinkingChanged) this._thinkingRequestSeq = (this._thinkingRequestSeq || 0) + 1;
    const ack = this._thinkingAck;
    if (ack) {
      if (identityChanged || this.state.replaying) delete this._thinkingAck;
      else if (p?.[ack.field] === ack.value) ack.confirmed = true;
      else if (ack.confirmed && typeof p?.[ack.field] === typeof ack.value) delete this._thinkingAck;
    }
    const previousProvider = this.agentInfo.provider;
    if (p?.name) this.agentInfo.name = p.name;
    if (p?.model) this.agentInfo.model = p.model;
    if (p?.provider) this.agentInfo.provider = p.provider;
    if (typeof p?.thinkingLevel === "string") this.agentInfo.thinkingLevel = p.thinkingLevel;
    if (typeof p?.codexFast === 'boolean') this.agentInfo.codexFast = p.codexFast;
    else if (identityChanged || Array.isArray(p?.thinkingLevels)) this.agentInfo.codexFast = undefined;
    if (typeof p?.thinkingSupported === "boolean") this.agentInfo.thinkingSupported = p.thinkingSupported;
    if (Array.isArray(p?.thinkingLevels)) this.agentInfo.thinkingLevels = p.thinkingLevels;
    else if (identityChanged) this.agentInfo.thinkingLevels = undefined;
    if (p?.thinkingDefault !== undefined) this.agentInfo.thinkingDefault = p.thinkingDefault;
    if (Array.isArray(p?.modalities)) this.agentInfo.modalities = p.modalities;
    else if (p?.model) this.agentInfo.modalities = [];
    // Update image upload button visibility for the active session.
    if (this === activeSession.peek()) {
      const btn = document.getElementById("vision-indicator");
      if (btn) btn.hidden = !!(this.projectWorker || this.projectWorkerPending || this.backendUnavailable) || !this.agentInfo.modalities?.includes("image");
    }
    if (typeof p?.contextWindow === "number" && p.contextWindow > 0) {
      this.state.contextWindow = p.contextWindow;
      if (this.state.lastUsage) renderUsage(this);
    }
    refreshModelChip(this);
    if (this === activeSession.peek()) {
      renderInstanceLabel();
      syncAllBalanceChips();
      if (previousProvider !== this.agentInfo.provider) document.dispatchEvent(new Event("ash:provider-changed"));
    }
    if (thinkingChanged) document.dispatchEvent(new CustomEvent("ash:thinking-changed", { detail: { session: this } }));
  },

  "hub:capabilities"(p) {
    this.state.readOnlyContext = !!p?.readOnlyContext;
    this.backendAvailability.value = typeof p?.backendUnavailable === "string" && p.backendUnavailable.trim() ? p.backendUnavailable : null;
    if (this.backendUnavailable && (_dropdownOwner === this || _pendingModelMenu?.session === this)) hideModelDropdown();
    refreshModelChip(this);
  },
  "shell:cwd-change"(p) {
    const previous = this.state.cwd;
    this.state.cwd = p?.cwd ?? "";
    if (previous !== this.state.cwd) {
      document.dispatchEvent(new CustomEvent("ash:cwd-change", { detail: { sessionId: this.id } }));
    }
    refreshCwdChip(this);
    if (previous !== this.state.cwd && !this.state.replaying) void refreshGitBranch(this);
    if (this === activeSession.peek()) refreshFilesIfOpen();
  },

  // Queue-lifecycle: when the hub enqueues a message (agent is busy),
  // it pushes agent:queued with the user's submission timestamp.  We
  // render the same optimistic separator + pending box that composer.js
  // does for live viewers, so that replay/reconnect renders queued turns
  // with the correct submission timestamp rather than the dequeue time.
  //
  // We use appendAfterPending so queued messages stack in submission
  // order at the end rather than inverting during replay.
  "agent:queued"(p, meta) {
    const queryText = p?.query ?? "";
    if (!queryText && !p?.images?.length) return;
    // Don't create duplicate optimistic boxes — composer.js may have
    // already done so for live viewers.  During replay the boxes live in
    // the replay fragment, so search the container they were appended to.
    const pendRoot = (this.state.replaying && this._replayFrag) || this.streamEl;
    const existing = findQueued(pendRoot, p);
    if (existing) { attachQueueEdit(existing, this.id, p?.queueId, p?.delivery, p?.revision); return; }
    // Build turn-separator manually (same as renderTurnSep) but append
    // after any pending boxes to preserve submission order.
    const cwd = this.state.cwd ?? "";
    const date = meta?.ts ? new Date(meta.ts) : new Date();
    const sep = document.createElement("div");
    sep.className = "turn-sep";
    sep.innerHTML =
      `<span class="turn-line"></span>` +
      (cwd ? `<span class="turn-cwd">${escape(cwd)}</span>` : "") +
      `<span class="turn-time">${date.toLocaleTimeString()}</span>` +
      `<span class="turn-line"></span>`;
    appendAfterPending(this, sep);
    const box = createUserBox(queryText, p?.images ?? null, meta?.ts);
    box.classList.add("pending");
    box.dataset.queued = queryText;
    box._queryText = queryText;
    attachQueueEdit(box, this.id, p?.queueId, p?.delivery, p?.revision);
    appendAfterPending(this, box);
  },

  "agent:queue-updated"(p) {
    const root = (this.state.replaying && this._replayFrag) || this.streamEl;
    const box = findQueued(root, p, false);
    if (box) updateQueuedBox(box, p);
  },

  "agent:query"(p, meta) {
    this.hasHistory = true;
    closeReply(this);
    finalizeThinking(this);
    finalizeLiveOutput(this);
    startNewSegment(this);
    const queryText = p?.query ?? "";
    const images = Array.isArray(p?.images) ? p.images : null;
    // Only consumed queries own a retry. An optimistic send may be queued,
    // withdrawn or rejected while this turn is still running.
    if (p?.command !== true) {
      this.state.lastQuery = queryText;
      // Reposting an assignment as ordinary chat loses the host task binding.
      const bound = /^\[(?:Cross-conversation message \/ 来自其他对话的消息\]\nTask: |插件任务 \/ Plugin task: [^\n]*\]\nDelivery: |Task (?:notification|supplement) \/ )/.test(queryText);
      this.state.retryQuery = bound || p?.previewOnly ? null : { query: queryText, images: images ?? [] };
    }
    // Match optimistic boxes: first by data-queued (replay), then by
    // _queryText (composer.js live path).  During replay the boxes live
    // in the replay fragment rather than streamEl.
    const pendRoot = (this.state.replaying && this._replayFrag) || this.streamEl;
    const matched = !p?.previewOnly && findQueued(pendRoot, p);
    // Slash commands (payload.command === true) are not conversation
    // turns: don't bump the turn counter, and pass turn=null so
    // createUserBox renders no rewind/fork actions for them (contract G).
    const isCommand = p?.command === true;
    // Steering gets its own message number for rewind, not a new task list.
    if (!isCommand && p?.steering === true && this._todoBlock?._todoTurn === this.state.currentTurn) {
      this._todoBlock._todoTurn++;
    }
    if (matched) {
      if (!isCommand) {
        this.state.currentTurn++;
        matched.dataset.turn = String(this.state.currentTurn);
        if (p?.queryId) matched.dataset.queryId = p.queryId;
        if (p?.entryId) matched.dataset.entryId = p.entryId;
      }
      // The authoritative consumed payload wins over a stale optimistic/edit view.
      matched._recoverQueueEdit?.(queryText);
      matched._queryText = queryText;
      const text = matched.querySelector('.q-text'); if (text) text.textContent = queryText;
      matched.classList.remove("pending", "queue-editing");
      for (const node of matched.querySelectorAll('.queue-actions, .queue-editor, .queue-error')) node.remove();
      delete matched.dataset.revision;
      delete matched.dataset.queueSession;
      delete matched.dataset.queueHeading;
      delete matched.dataset.queued;
      delete matched.dataset.queueId;
      matched.querySelector(".queue-status")?.remove();
      delete matched.dataset.delivery;
      {
        // Steering can overtake queued work. Place every consumed message
        // at its actual boundary before pending tasks, including replay.
        const sep = matched.previousElementSibling;
        if (sep?.classList.contains('turn-sep')) sep.remove();
        matched.remove();
        append(this, matched);
        renderTurnSep(this, matched._ts ?? p?.submittedAt ?? meta?.ts, matched);
      }
      return;
    }
    if (!isCommand) this.state.currentTurn++;
    const sentAt = p?.submittedAt ?? meta?.ts;
    const box = createUserBox(p?.previewOnly ? queryText + '…' : queryText, images, sentAt,
      isCommand || p?.previewOnly ? null : this.state.currentTurn);
    if (!isCommand) {
      box.dataset.turn = String(this.state.currentTurn);
      if (p?.queryId) box.dataset.queryId = p.queryId;
      if (p?.entryId) box.dataset.entryId = p.entryId;
    }
    append(this, box);
    renderTurnSep(this, sentAt, box);
  },

  // Match the exact query frame, including identical or failed turns.
  // Legacy queries carry entryId directly; uncorrelated legacy tags must
  // never lend a later turn's ID to an earlier failed message.
  "agent:query-tagged"(p) {
    const entryId = p?.entryId;
    const queryId = p?.queryId;
    if (!entryId || !queryId) return;
    // Live receipts can arrive between batches, after the question has mounted.
    for (const root of [this._replayFrag, this.streamEl]) {
      for (const b of root?.querySelectorAll(".agent-box[data-turn]:not([data-entry-id])") ?? []) {
        if (b.dataset.queryId === queryId) { b.dataset.entryId = entryId; return; }
      }
    }
  },

  // A queued message was cancelled and dropped before it ran — remove its
  // pending box by ID; only legacy frames without an ID may match by text.
  // Each queued message was rendered as a pair (.turn-sep + pending box) by
  // composer.js or agent:queued, so the separator immediately preceding the
  // box belongs to it and must go too — otherwise an orphaned separator
  // survives in the stream (and in replay, since both frames are replayed).
  // Guard on the sibling actually being a .turn-sep: the box may directly
  // follow another element when no separator was paired with it.
  "agent:queued-done"(p) {
    if (!p?.dropped) return;
    const pendRoot = (this.state.replaying && this._replayFrag) || this.streamEl;
    const matched = findQueued(pendRoot, p, !!p.submissionId);
    if (!matched) return;
    matched._recoverQueueEdit?.();
    const prev = matched.previousElementSibling;
    matched.remove();
    if (prev?.classList?.contains("turn-sep")) prev.remove();
  },

  "agent:processing-start"() {
    this.state.suppressCompletionNotification = false;
    this.state.lastUsage = null;
    hideUsage(this);
    setBusy(this, true);
    if (!this.state.replaying) setSessionStatus(this.id, "session-streaming");
    if (!this.state.replaying) document.dispatchEvent(new CustomEvent("sse:processing-change", { detail: { sessionId: this.id } }));
    hideThinking(this);
    sweepOrphanThinking(this);
    finalizeThinking(this);
    finalizeLiveOutput(this);
    startNewSegment(this);
    this._subagent = null;
    // Sa maps are NOT cleared at turn boundaries: async subagents outlive the
    // turn and still need them for block attribution. Entries self-clean on
    // launch tool-completed (callId map) and subagent:done (saId map).
    // The hub can suppress a cancelled launch's tool-completed frame. A
    // rejected launch may also have waited for a late cancellation result.
    for (const [callId, block] of this._saBlocksByCallId ?? []) {
      if (block.classList.contains("subagent-cancelled") || (!block._saId && block.classList.contains("subagent-failed"))) {
        this._saBlocksByCallId.delete(callId);
      }
    }
    // _subagentBlock survives — async subagents need it to find their block on completion.
    showThinking(this);
  },

  "agent:request-status"(p) {
    // Bounded history can omit processing-start. Its status snapshot precedes
    // the replay sentinel that tells us whether the session is still busy.
    if (this._historyReplay && !this._replayWireDone && !this.state.isProcessing) {
      this.state.replayRequest = p;
      return;
    }
    updateRequestStatus(this, p);
  },

  "agent:response-chunk"(p) {
    const blocks = Array.isArray(p?.blocks) ? p.blocks : [];
    const delta = blocks.map(blockToText).join("");
    if (!delta) return;
    finalizeThinking(this);
    appendReplyChunk(this, delta, p?.delivery);
  },

  // Only legacy segments need the heuristic. A newer sequence after a
  // live chunk is a real continuation, even if the text is identical.
  "agent:response-segment"(p, meta, order) {
    if (order !== 'new' && sawLiveSegment(this)) return;
    if (!p?.text) return;
    finalizeThinking(this);
    appendReplyChunk(this, stripAnsi(p.text), p.delivery);
    // Persisted segments are fragments of the current reply. Keep its text
    // and node open so a reconnect can continue an unfinished Markdown block.
    this.reply.liveSegment = false;
  },

  "agent:thinking-chunk"(p) {
    appendThinkingChunk(this, stripAnsi(p?.text ?? ""));
  },

  "agent:response-done"(p) {
    if (p?.response) fillFinalReply(this, p.response);
    closeReply(this, true);
  },

  "agent:processing-done"() {
    closeReply(this, true);
    hideThinking(this);
    finalizeThinking(this);
    finalizeLiveOutput(this);
    renderUsage(this);
    settleTodoBlock(this);
    setBusy(this, false);
    if (!this.state.replaying) {
      setSessionStatus(this.id, "");
      document.dispatchEvent(new CustomEvent("sse:processing-change", { detail: { sessionId: this.id } }));
    }
    this._subagent = null;
    if (!this.state.replaying && this.streamEl) compactReasoning(this.streamEl);
    this.scheduleReplayFlush();
    if (!this.state.replaying && this === activeSession.peek()) {
      const p = this.agentInfo?.provider;
      if (p && BALANCE_PROVIDERS.has(p)) refreshProviderBalance(p);
    }
    if (!this.state.replaying) refreshGitBranch(this);
    // processing-done also closes canceled/failed turns. Only normal completion
    // should announce a ready reply; the next explicit start resets this flag.
    // The DOM may finish before or after the wire sentinel. Only the wire distinguishes live frames.
    if ((this._replayWireDone ?? !this.state.replaying) && !this.state.suppressCompletionNotification) {
      sendSystemNotification(t("notify.done.title"), sessionLabel(this));
    }
  },

  "agent:cancelled"() {
    this.state.suppressCompletionNotification = true;
    cancelReply(this);
    hideThinking(this);
    finalizeThinking(this);
    finalizeLiveOutput(this);
    setBusy(this, false);
    settleTodoBlock(this);
    if (!this.state.replaying) setSessionStatus(this.id, "");
    if (!this.state.replaying) document.dispatchEvent(new CustomEvent("sse:processing-change", { detail: { sessionId: this.id } }));
    this._subagent = null;
    if (!this.state.replaying && this.streamEl) compactReasoning(this.streamEl);
    this.scheduleReplayFlush();
  },

  "agent:error"(p) {
    this.state.suppressCompletionNotification = true;
    closeReply(this);
    hideThinking(this);
    finalizeThinking(this);
    finalizeLiveOutput(this);
    settleTodoBlock(this);
    const raw = String(p?.message ?? "");
    const kind = classifyError(raw);
    // Friendly headline for known categories; the original message is
    // kept in the collapsible details alongside any stack/detail.
    const headline = kind ? t(`error.${kind}`) : raw;
    const detail = kind
      ? [raw, p?.detail ?? p?.stack].filter((x) => String(x ?? "").trim()).join("\n\n")
      : (p?.detail ?? p?.stack);
    const card = renderErrorCard(headline, detail);
    // Action row: open settings for auth errors; retry the query that
    // produced this error (captured now, so replayed cards retry their
    // own turn's query, not the latest one).
    const actions = [];
    if (kind === "auth") {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "err-card-toggle";
      btn.textContent = t("error.open.settings");
      btn.addEventListener("click", openConfigPanel);
      actions.push(btn);
    }
    const retry = this.state.retryQuery;
    if (retry?.query || retry?.images.length) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "err-card-toggle";
      btn.textContent = t("error.retry");
      btn.addEventListener("click", () => document.dispatchEvent(new CustomEvent('ash:retry-query', {
        detail: { session: this, ...retry },
      })));
      actions.push(btn);
    }
    if (actions.length) {
      const row = document.createElement("div");
      row.style.cssText = "display:flex; gap:0.5rem; padding:0.5rem 0.85rem; border-top:1px solid rgba(199,106,100,0.15);";
      for (const b of actions) row.appendChild(b);
      card.appendChild(row);
    }
    append(this, card);
    setBusy(this, false);
    if (!this.state.replaying) setSessionStatus(this.id, "");
    if (!this.state.replaying) document.dispatchEvent(new CustomEvent("sse:processing-change", { detail: { sessionId: this.id } }));
    this._subagent = null;
    if (!this.state.replaying && this.streamEl) compactReasoning(this.streamEl);
    this.scheduleReplayFlush();
  },

  "agent:usage"(p) { this.state.lastUsage = p; renderUsage(this); },

  // Saved queries don't increment the live turn counter. Retire the old
  // plan at that boundary, but keep same-turn progress updates in place.
  "hub:compaction-gap"(p) {
    if (p?.query) this.state.retryQuery = null;
    if (p?.query && p.steering !== true && this._todoBlock) {
      settleTodoBlock(this);
      this._todoBlock._todoTurn = null;
    }
  },

  // todolist tool: each call carries the full list. First event creates
  // the card (replay-safe via insertStreamNode), later ones update it in
  // place — replayed sequences therefore settle on the latest state.
  "agent:todo"(p, meta) {
    const todos = Array.isArray(p?.todos) ? p.todos : [];
    // Restored plans can arrive without the original tool-started frame.
    // Split prose only for a new card, not for in-place progress updates.
    if (!this._todoBlock || this._todoBlock._todoTurn !== this.state.currentTurn) {
      closeReply(this);
      startNewSegment(this);
    }
    createTodoBlock(this, meta?.planOwner);
    updateTodoBlock(this, todos);
  },

  // Contract C1: subagent token usage arrives on its own event.  Deliberately
  // NOT folded into state.lastUsage — that's the main-turn metric rendered by
  // agent:usage (replay path unaffected).  Dropped for now; no per-block
  // usage UI yet.
  "subagent:usage"() {},

  "shell:command-start"(p) { this.hasHistory = true; startShellBlock(this, p ?? {}); },
  "shell:command-done"(p) { finishShellBlock(this, p ?? {}); },

  "session:title"(p) {
    updateSessionTitle(this.id, p?.title ?? "");
    document.dispatchEvent(new CustomEvent("sse:title"));
  },

  "hub:branch-switched"() {
    // An initial branch header is already covered by the replay reset.
    // After the wire sentinel, a new branch must replace even a replay
    // whose older DOM batches are still mounting.
    if (!this.state.replaying || this._replayWireDone) {
      this.resetForBranchSwitch?.();
      // Contract A: rebuildReplay pushes the synthetic branch frames
      // directly to live SSE clients, terminated by a hub:replay-done
      // frame.  Enter replay mode so they take the batched fragment path
      // instead of being handled as live frames (each synthetic
      // processing-done would otherwise fire a system notification,
      // balance/git fetches, busy flips and a full compactReasoning scan).
      this.enterReplayMode?.();
      clearSaMaps(this);
      this._swarms?.clear();
      this._pendingSwarmCalls?.clear();
    }
  },

  "hub:conversation-history"(p) {
    this.receiveConversationHistory?.(p);
  },

  "hub:compaction-marker"(p, meta) {
    if (!this.streamEl) return;
    const presentation = globalThis.AsHubConversationPresentation;
    const target = (this.state.replaying && this._replayFrag) || this.streamEl;
    presentation.appendCompaction(this, target, p, lang.value, p?.compactedAt ?? presentation.activityTimestamp(meta)?.iso, node => append(this, node));
  },

  "agent:tool-started"(p) {
    // todolist / agentswarm tools — suppress the tool-row.  The TODO card /
    // swarm block (driven by their own events) are the visuals instead.
    // IMPORTANT: close the open reply bubble first, or the post-tool summary
    // text keeps appending to a bubble that now sits ABOVE the new block.
    if (p?.name === TODO_TOOL_NAME || p?.name === SWARM_TOOL_NAME) {
      closeReply(this);
      closeToolGroup(this);
      finalizeThinking(this);
      startNewSegment(this);
      // Remember the swarm launch call id so tool-completed can render the
      // aggregated output into the swarm block (covers branch rebuilds,
      // where no swarm/subagent frames exist).
      if (p?.name === SWARM_TOOL_NAME && p?.toolCallId) {
        (this._pendingSwarmCalls ??= new Map()).set(p.toolCallId, p?.rawInput?.items);
      }
      return;
    }
    // Subagent tool — intercept BEFORE creating a tool-row.
    const isCustomRun = p?.name === "subagent_custom" && p.rawInput?.action === "run";
    const native = p?.name === "spawn_agent";
    if (native || isCustomRun || Object.hasOwn(SUBAGENT_TOOL_NAMES, p?.name ?? "")) {
      closeReply(this);
      finalizeThinking(this);
      startNewSegment(this);
      closeToolGroup(this);
      const pendingLabel = isCustomRun ? p.rawInput.role ?? p.rawInput.profile?.name : undefined;
      const input = p.rawInput ?? {};
      const batch = native && Array.isArray(input.tasks);
      const type = native ? (batch ? t('subagent.parallel') : input.resume ? `resume #${input.resume}` : input.agent ?? t('subagents'))
        : isCustomRun ? (typeof pendingLabel === "string" ? pendingLabel.slice(0, 60) : t("subagents")) : SUBAGENT_TOOL_NAMES[p.name];
      const taskText = batch ? t('subagent.batch', { n: input.tasks.length }) + (input.background ? ` · ${t('subagent.background')}` : '')
        : input.task ?? p.name;
      const block = createSubagentBlock(type, taskText, batch);
      block._nativeLaunch = native;
      block._batchLaunch = batch;
      if (batch) block._batchPrompts = input.tasks.map(item => item?.task);
      // Remember the launch call id so agent:tool-completed can tell the
      // subagent tool's own completion apart from nested/parallel tools.
      block.dataset.callId = p?.toolCallId ?? "";
      block.dataset.toolName = p.name;
      insertStreamNode(this, block);
      this._subagent = block;
      this._subagentBlock = block;
      saMaps(this);
      if (p?.toolCallId) this._saBlocksByCallId.set(p.toolCallId, block);
      return; // Don't create a tool-row.
    }

    closeReply(this);
    finalizeThinking(this);
    startNewSegment(this);
    const row = buildToolRow(p);
    const startedAt = activityFrameTime(this);
    if (startedAt != null) row.dataset.startedAt = String(startedAt);
    // Nested subagent tool (`${subagentId}-tool-${n}`): route the row into
    // its owning block's body — parallel launches each get their own rows.
    // _subagent stays the fallback for id-less frames.
    const saBlock = this._saBlocksBySaId?.get(saIdFromToolId(p?.toolCallId));
    const nest = saBlock || (!p?.toolCallId && this._subagent);
    if (nest) {
      const body = nest.querySelector(".subagent-body");
      // Keep the body collapsed — subagents can run dozens of tools, and
      // expanding them inline floods the stream.  Show a live counter in
      // the head instead; the user can click the head to expand.
      if (body) {
        body.appendChild(row);
        nest._toolCount = (nest._toolCount ?? 0) + 1;
        const counter = nest.querySelector(".subagent-tools-count");
        if (counter) counter.textContent = t("subagent.tools", { n: nest._toolCount });
      }
    } else {
      appendToGroup(this, row);
      bumpToolCount(this);
      this._turnProgress?.start(row, p);
    }
    if (row._commandBar && row.parentNode) ensureStepInspector(row);
    trackToolRow(this, row);
  },

  "agent:tool-completed"(p) {
    const id = p?.toolCallId ?? "";
    // A suppressed agentswarm launch completing: render the aggregated
    // rawOutput into the linked swarm block's result area.  This is also
    // the only place swarm results survive a branch rebuild, whose
    // synthesized replay contains no swarm/subagent frames at all.
    if (id) {
      const findSwarm = root => Array.from(root?.querySelectorAll(".subagent-swarm") ?? []).find(b => b._swarmCallId === id);
      const swarmBlock = findSwarm(this._replayFrag) ?? findSwarm(this.streamEl);
      if (swarmBlock) {
        // Child results precede the aggregate in DOM order.
        const result = Array.from(swarmBlock.children).find(el => el.classList.contains('subagent-result'));
        const text = typeof p?.rawOutput === "string" ? p.rawOutput : "";
        if (result && text.trim()) {
          result.hidden = false;
          const rendered = renderToolBody(text.split("\n"));
          if (rendered) result.appendChild(rendered);
        }
        return;
      }
      // Branch-rebuild / truncated-replay fallback: no swarm block exists
      // (synthesized replays carry no swarm frames), but this completion
      // belongs to a suppressed agentswarm call — render the aggregation
      // as a standalone result block instead of dropping it entirely.
      if (this._pendingSwarmCalls?.has(id)) {
        const items = this._pendingSwarmCalls.get(id);
        this._pendingSwarmCalls.delete(id);
        const text = typeof p?.rawOutput === "string" ? p.rawOutput : "";
        const launchFailed = globalThis.AsHubConversationPresentation.diagnosticState(p) === "failed";
        const { failed, degraded } = readSwarmOutcome(text, items);
        if (text.trim() || launchFailed) {
          const block = document.createElement("div");
          block.className = "subagent-block subagent-swarm";
          const head = document.createElement("div");
          head.className = "subagent-head subagent-done";
          const icon = document.createElement("span");
          icon.className = "subagent-icon";
          icon.textContent = launchFailed || failed > 0 ? "✗" : degraded > 0 ? "◐" : "⚡";
          const label = document.createElement("span");
          label.className = "subagent-label";
          label.textContent = t("swarm.title");
          const status = document.createElement("span");
          status.className = "swarm-status";
          status.textContent = launchFailed ? t("subagent.failed")
            : failed > 0 ? t("swarm.failed", { n: failed })
            : degraded === null ? t("activity.ended") : t("swarm.done");
          if (launchFailed || failed > 0) status.classList.add("swarm-failed");
          if (degraded === null) status.classList.add("swarm-unknown");
          if (degraded > 0) {
            status.textContent += ` · ${t("swarm.degraded", { n: degraded })}`;
            status.classList.add("swarm-degraded");
          }
          head.append(icon, label, status);
          const result = document.createElement("div");
          result.className = "subagent-result";
          const rendered = renderToolBody(text.split("\n"));
          if (rendered) result.appendChild(rendered);
          block.append(head, result);
          insertStreamNode(this, block);
        }
        return;
      }
    }
    // The subagent tool's own completion: the id matches the launch call id
    // recorded on the block.  Append the result, then release the nesting
    // slot — later main-agent tools/thinking must render outside the
    // finished block.  The launch map keeps this parallel-safe; the
    // single-slot pointers are the fallback for frames handled before the
    // maps existed.
    const launchBlock = id
      ? (this._saBlocksByCallId?.get(id)
        ?? (this._subagent?.dataset.callId === id ? this._subagent : null)
        ?? (this._subagentBlock?.dataset.callId === id ? this._subagentBlock : null))
      : null;
    if (launchBlock) {
      const result = launchBlock.querySelector(".subagent-result");
      const body = p?.resultDisplay?.body;
      // Rebuilt branches contain raw tool results, without resultDisplay or
      // subagent lifecycle frames. Keep those results available in details.
      const lines = body?.kind === "lines" && Array.isArray(body.lines) && body.lines.length
        ? body.lines : typeof p?.rawOutput === "string" && p.rawOutput.trim()
          ? p.rawOutput.split("\n") : null;
      if (result && lines) {
        result.hidden = false;
        const rendered = renderToolBody(lines);
        if (rendered) result.appendChild(rendered);
      }
      const outcome = globalThis.AsHubConversationPresentation.diagnosticState(p);
      const cancelled = outcome === "cancelled" || launchBlock.classList.contains("subagent-cancelled");
      const failed = outcome === "failed";
      // Rejected launches may never produce child rows. Keep the task text
      // accessible inside the disclosure, not in the list or a second summary.
      if (launchBlock._batchPrompts) {
        if (failed || cancelled) launchBlock.querySelector('.subagent-prompt').textContent = launchBlock._batchPrompts
          .map((text, i) => typeof text === 'string' && text ? `${i + 1}. ${text}` : '').filter(Boolean).join('\n\n');
        delete launchBlock._batchPrompts;
      }
      // No linked lifecycle means a rebuilt historical call or a launch
      // rejected before subagent:started. Its tool result is terminal.
      // A linked background launch can finish its tool while still running.
      if (!launchBlock._saId || failed || cancelled) {
        const head = launchBlock.querySelector(".subagent-head");
        head?.querySelector(".subagent-spinner")?.remove();
        const icon = head?.querySelector(".subagent-icon");
        if (cancelled) {
          renderSubagentCancellation(launchBlock, head);
        } else if (failed) {
          launchBlock.classList.add("subagent-failed");
          if (icon) { icon.textContent = "✗"; icon.style.color = "var(--error)"; }
        } else if (launchBlock._nativeLaunch && !p?.subagentOutcome) {
          // The launcher returned a handle or an aggregate, not a child outcome.
          refreshActivity(launchBlock);
          if (this._subagent === launchBlock) this._subagent = null;
          this._saBlocksByCallId?.delete(id);
          return;
        } else if (icon && !head.classList.contains("subagent-done")) {
          let degraded = outcome === "partial" ? p.degraded : null;
          // Older branch replays have only the kernel's explanatory footer.
          // The recorded outcome takes precedence over text in new replays.
          if (!degraded && p?.subagentOutcome !== true) {
            const raw = typeof p?.rawOutput === "string" ? p.rawOutput : "";
            degraded = /\[Subagent terminated: completion-token budget/.test(raw) ? "budget"
              : /\[Subagent terminated: max iterations/.test(raw) ? "iterations" : null;
          }
          icon.textContent = degraded ? "◐" : "✓";
          if (degraded) {
            icon.style.color = "var(--warning)";
            const badge = document.createElement("span");
            badge.className = "subagent-degraded";
            badge.textContent = t(degraded === "budget" ? "subagent.partial.budget" : "subagent.partial.iterations");
            head.appendChild(badge);
          }
        }
        head?.classList.add("subagent-done");
      }
      refreshActivity(launchBlock);
      if (this._subagent === launchBlock) this._subagent = null;
      // While waiting for a slot the kernel can report a generic tool
      // failure before the bridge emits the keyed cancellation. There is no
      // child ID to look up on this path, so retain this launch until then.
      if (launchBlock._saId || !failed || cancelled) this._saBlocksByCallId?.delete(id);
      return;
    }
    // Find the tool row.  Nested subagent tools search their owning block
    // so the completion mark lands on the right row under parallel
    // launches; everything else searches the whole stream root (replay
    // fragment or streamEl): the subagent block lives inside it, so nested
    // rows match too, and a main-agent tool completing in a parallel batch
    // is found instead of leaking into the subagent result area.
    const saBlock = this._saBlocksBySaId?.get(saIdFromToolId(id));
    const root = saBlock || ((this.state.replaying && this._replayFrag) || this.streamEl);
    const row = id ? (this.liveOutput?.rows.get(id) ?? root?.querySelector(`.tool-row[data-call-id="${CSS.escape(id)}"]`)) : null;
    if (!row) return;
    const outcome = globalThis.AsHubConversationPresentation.diagnosticState(p);
    row.classList.add(outcome === "failed" ? "err" : outcome === "ended" ? "ok" : outcome);
    this._turnProgress?.end(row, p, outcome);
    try {
      finishToolRow(row, p, outcome, activityFrameTime(this));
      const streamed = absorbAsToolBody(this, id);
      const body = p.resultDisplay?.body;
      if (!streamed && body?.kind === 'lines' && Array.isArray(body.lines) && body.lines.length) {
        ensureStepInspector(row).appendChild(renderToolBody(body.lines));
      } else if (body?.kind === 'diff' && body.diff) {
        ensureStepInspector(row).appendChild(renderDiffBlock(body.diff, body.filePath));
      }
    } finally {
      // Includes the activity refresh: count new diffs once, and still
      // reflect the terminal row state if result rendering throws.
      refreshToolSummaries(row);
    }
    maybeScroll(this);
  },

  "agent:tool-output-chunk"(p) {
    appendLiveOutputChunk(this, p?.chunk ?? "", p?.toolCallId);
    this._turnProgress?.chunk(p);
  },

  "permission:request"(p) {
    closeReply(this);
    if (!this.streamEl) return;

    const requestId = p?.requestId || "";
    const title = p?.title || "File operation";

    const filePath = p?.metadata?.filePath || "";
    const description = p?.description || "";
    const diff = p?.metadata?.diff || "";

    const card = document.createElement("div");
    card.className = "permission-card";
    card.dataset.requestId = requestId;
    card.dataset.sessionId = this.id ?? "";
    card.setAttribute("role", "alertdialog");
    card.setAttribute("aria-live", "assertive");

    // Shield icon SVG
    const shieldIcon = glyph('shield', {size: 'std', duotone: true});

    card.innerHTML =
      `<div class="permission-left-bar"></div>` +
      `<div class="permission-main">` +
        `<div class="permission-head">` +
          `<span class="permission-icon">${shieldIcon}</span>` +
          `<span class="permission-label">${escape(title)}</span>` +
          `<span class="permission-countdown" role="timer" aria-live="off"><span class="perm-count-text"></span></span>` +
        `</div>` +
        (filePath || description ? `<div class="permission-body">` +
          (filePath ? `<div class="permission-path">${escape(filePath)}</div>` : "") +
          (description ? `<div class="permission-desc">${escape(description)}</div>` : "") +
        `</div>` : "") +
        `<div class="permission-actions">` +
          `<div class="permission-actions-left">` +
            `<button class="permission-btn deny">` +
              glyph('close') +
              `<span>${escape(t("permission.deny"))}</span>` +
            `</button>` +
          `</div>` +
          `<div class="permission-actions-right">` +
            `<span class="permission-timeout-note">${escape(t("permission.timeout_note"))}</span>` +
            `<button class="permission-btn approve-all" title="${escape(t("permission.approve_all_hint"))}">` +
              glyph('checks') +
              `<span>${escape(t("permission.approve_all"))}</span>` +
            `</button>` +
            `<button class="permission-btn approve">` +
              glyph('check') +
              `<span>${escape(t("permission.approve"))}</span>` +
            `</button>` +
          `</div>` +
        `</div>` +
      `</div>`;

    const collaboration = p?.explicit === true && p.collaboration === true;
    if ((p?.kind === 'file-write' && p.manualOnly === true) || (p?.explicit && !p.desktopApplication && p.debugResume !== true && !collaboration) || p?.acpExtendedOption === null) card.querySelector('.approve-all')?.remove();
    if (p?.requiresDesktop && p.acpExtendedOption !== undefined) card.querySelector('.approve')?.remove();
    if (Array.isArray(p?.items)) appendApprovalPreview(card.querySelector('.permission-main'), p.items);

    const relabel = () => presentApproval(card, p);
    card._relabelPermission = relabel;
    relabel();

    // Diff preview appended after main (collapsed with fade + expand toggle)
    let diffWrap = null;
    let diffPreview = null;
    let diffToggle = null;
    if (diff) {
      const preview = renderDiffBlock(diff, filePath || title);
      preview.classList.add("permission-diff");
      diffPreview = preview;
      diffWrap = document.createElement("div");
      diffWrap.className = "permission-diff-wrap";
      diffWrap.appendChild(preview);
      diffToggle = document.createElement("button");
      diffToggle.type = "button";
      diffToggle.className = "permission-diff-toggle";
      diffToggle.textContent = t("permission.expand_diff");
      diffToggle.addEventListener("click", () => {
        const expanded = diffWrap.classList.toggle("expanded");
        diffToggle.textContent = expanded ? t("permission.collapse_diff") : t("permission.expand_diff");
      });
      diffWrap.appendChild(diffToggle);
      card.querySelector(".permission-main")?.appendChild(diffWrap);
    }

    // Only the server can distinguish a pending request from historical replay.
    if (this.state.replaying && !p?.pending) {
      card.classList.add("decided");
      card.querySelectorAll(".permission-btn").forEach((b) => b.disabled = true);
      card.querySelector(".permission-countdown")?.remove();
      card.querySelector(".permission-timeout-note")?.remove();
      const status = document.createElement("span");
      status.className = "permission-status";
      status.dataset.i18n = "permission.handled";
      status.textContent = t("permission.handled");
      card.querySelector(".permission-actions-right")?.appendChild(status);
      insertStreamNode(this, card);
      // Fragment has no layout — measure the diff clip in onReplayDone.
      if (diffWrap) card._needsClipMeasure = true;
      return;
    }

    // Approve All is session-wide: require a two-step confirm (~3s arm window)
    const approveAllBtn = card.querySelector(".approve-all");
    let confirmTimer = null;
    const disarmApproveAll = () => {
      if (confirmTimer) { clearTimeout(confirmTimer); confirmTimer = null; }
      if (approveAllBtn) {
        approveAllBtn.classList.remove("confirming");
        relabel();
      }
    };
    card._disarm = disarmApproveAll;

    // Countdown
    const countText = card.querySelector(".perm-count-text");
    const expiresAt = p?.expiresAt ?? Date.now() + 30_000;
    const initialSeconds = Math.max(1, Math.ceil((expiresAt - Date.now()) / 1000));
    const updateClock = () => {
      const remaining = Math.max(0, Math.ceil((expiresAt - Date.now()) / 1000));
      if (countText) countText.textContent = formatApprovalTime(remaining);
      card.style.setProperty('--remaining', `${Math.min(100, remaining * 100 / initialSeconds)}%`);
      card.classList.toggle("countdown-urgent", remaining <= 10);
      return remaining;
    };
    updateClock();
    const tick = () => {
      if (!card.isConnected && !this.state.replaying) { clearInterval(timer); return; }
      const remaining = updateClock();
      if (remaining <= 0) {
        clearInterval(timer);
        disarmApproveAll();
        // Keep the card as a greyed terminal state (audit trail) instead of removing it
        card.classList.add("decided", "timeout");
        card.querySelectorAll(".permission-btn").forEach((b) => b.disabled = true);
        card.querySelector(".permission-countdown")?.remove();
        card.querySelector(".permission-timeout-note")?.remove();
        const status = document.createElement("span");
        status.className = "permission-status";
        status.dataset.i18n = "permission.timed_out";
        status.textContent = t("permission.timed_out");
        card.querySelector(".permission-actions-right")?.appendChild(status);
      }
    };
    const timer = setInterval(tick, 1000);
    card._timer = timer;

    let deciding = false;
    const decide = async (outcome, sessionWide) => {
      if (!card.isConnected || deciding || card.classList.contains("decided")) return;
      if (expiresAt <= Date.now()) { tick(); return; }
      deciding = true;
      // A confirmation applies to one attempt, even if it fails before the timer fires.
      if (confirmTimer) disarmApproveAll();
      card.querySelectorAll(".permission-btn").forEach(b => b.disabled = true);
      try {
        const response = await fetch("/api/permission/decide", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ requestId, outcome, sessionId: this.id, sessionWide }),
        });
        // A different window may already have decided. Only the host event can
        // tell us its decision, but this request can no longer be retried.
        if (response.status === 409) {
          if (!card.classList.contains("decided")) {
            if (expiresAt <= Date.now()) tick();
            else showApprovalResult(card, "handled");
          }
          return;
        }
        if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
        const ack = await response.json();
        if (!card.dataset.hostOutcome) showApprovalResult(card, ack.outcome ?? outcome);
      } catch (err) {
        if (!card.isConnected || card.classList.contains("decided")) return;
        toast(String(err.message ?? err), { type: "error" });
        if (Date.now() < expiresAt) {
          card.querySelectorAll(".permission-btn").forEach(b => b.disabled = false);
        }
      } finally { deciding = false; }
    };

    card.querySelector(".deny")?.addEventListener("click", () => decide("denied", false));
    card.querySelector(".approve")?.addEventListener("click", () => decide("approved", false));
    approveAllBtn?.addEventListener("click", () => {
      if (collaboration || approveAllBtn.classList.contains("confirming")) {
        decide("approved", true);
        return;
      }
      if (expiresAt <= Date.now()) { tick(); return; }
      approveAllBtn.classList.add("confirming");
      relabel();
      confirmTimer = setTimeout(disarmApproveAll, 3000);
    });

    insertStreamNode(this, card);
    if (expiresAt <= Date.now()) tick();
    // Only notify about requests that can still be decided.
    if (!this.state.replaying && !card.classList.contains('decided')) {
      const label = sessionLabel(this);
      const detail = description || title;
      sendSystemNotification(
        t("notify.permission.title"),
        [label, detail].filter(Boolean).join(" — ")
      );
    }
    // Only offer expand when the diff is actually clipped.  Measure after
    // layout (rAF): replay frames are deferred to onReplayDone since the
    // fragment has no layout; a 0 height means no layout yet (hidden
    // view) — flagged for re-measure on visibilitychange / onReplayDone.
    if (diffPreview && diffWrap) {
      card._needsClipMeasure = true;
      requestAnimationFrame(() => measureDiffClip(card));
    }
  },

  "permission:resolved"(p) {
    const selector = `.permission-card[data-request-id="${CSS.escape(String(p?.requestId ?? ""))}"]`;
    const card = this._replayFrag?.querySelector(selector) ?? this.streamEl?.querySelector(selector);
    if (!card) return;
    card.dataset.hostOutcome = p.outcome;
    showApprovalResult(card, p.outcome);
    if (p.collaboration === true && p.outcome === 'approved') {
      const status = card.querySelector('.permission-status');
      status.dataset.i18n = 'approval.collaboration';
      status.textContent = t('approval.collaboration');
    }
  },

  "permission:request-cleanup"() {
    // Mark stale permission cards as handled (when tool finishes); keep them as audit trail
    for (const root of [this._replayFrag, this.streamEl]) {
      for (const card of root?.querySelectorAll(".permission-card") ?? []) {
        if (card.classList.contains("decided")) continue;
        clearInterval(card._timer);
        card._disarm?.();
        card.classList.add("decided", "timeout");
        card.querySelectorAll(".permission-btn").forEach((b) => b.disabled = true);
        card.querySelector(".permission-countdown")?.remove();
        card.querySelector(".permission-timeout-note")?.remove();
        const right = card.querySelector(".permission-actions-right");
        if (right && !right.querySelector(".permission-status")) {
          const status = document.createElement("span");
          status.className = "permission-status";
          status.textContent = t("permission.handled");
          right.appendChild(status);
        }
      }
    }
  },

  "ui:info"(p, meta) {
    const presentation = globalThis.AsHubConversationPresentation;
    const root = (this.state.replaying && this._replayFrag) || this.streamEl;
    if (presentation.applyCompactionNotice(this, root, p?.message, lang.value, presentation.activityTimestamp(meta)?.iso, node => append(this, node))) return;
    const job = presentation.backgroundJob(p?.message, lang.value);
    if (job) { append(this, job); return; }
    const row = document.createElement("div");
    row.className = "ui-info";
    row.textContent = String(p?.message ?? "");
    append(this, row);
  },
  "ui:error"(p) {
    append(this, renderErrorCard(p?.message || t("command.failed"), null));
  },

  // Hub sentinel: fired synchronously after the replay loop so the client
  // can exit batching mode deterministically, even when live events from
  // an active turn arrive immediately after replay.
  "hub:replay-done"(p) {
    // The processing-start can be outside a bounded reconnect window. The
    // host snapshots actual activity at the boundary; don't invent a turn.
    if (this._historyReplay && typeof p?.activity === 'boolean') {
      setBusy(this, p.activity);
      if (p.activity && this.state.replayRequest) updateRequestStatus(this, this.state.replayRequest);
    }
    delete this.state.replayRequest;
    this._replayWireDone = true;
    if (this.state.replaying) this.exitReplayMode();
  },

  // Display only: snapshots are absolute, not usage deltas or new launches.
  "hub:task-sync"(p) {
    if (this.taskListEpoch !== p.epoch) this.taskListEpoch = undefined;
    this.taskReport?.sync(p);
  },
  "agent:task-update"(p) {
    this.taskReport?.update(p);
    const key = taskKey(p?.epoch, p?.id);
    if (!key) return;
    const { active, recent, early } = nativeTasks(this);
    const line = active.get(key) ?? recent.get(key);
    if (!line) {
      const previous = early.get(key);
      if (!previous || taskRunning(previous) || !taskRunning(p)) rememberTask(early, key, p);
      return;
    }
    if (taskRunning(p) && (recent.has(key) || (line.dataset.status && !taskRunning(line.dataset)))) return;
    renderTask(line, p);
  },

  "subagent:started"(p) {
    // Sync launches: block already created by the agent:tool-started
    // interception — link the earliest un-linked block to this subagentId
    // (launches and starts arrive in the same order) so nested tool events
    // can find their block.
    const saId = p?.subagentId;
    if (!saId) return;
    saMaps(this);
    const previous = this._saBlocksBySaId.get(saId);
    // Replays can reuse a child ID before the previous launch's final frame.
    // Only distinct, explicit launch IDs can disambiguate these starts.
    for (let row = previous; row; row = row._priorChild) {
      const launchId = row._launchCallId || row.dataset.callId;
      if (!launchId || !p.toolCallId || launchId === p.toolCallId) return;
    }
    const key = taskKey(p.taskEpoch, p.nativeTaskId);
    if (key && (this._nativeTasks?.active.has(key) || this._nativeTasks?.recent.has(key))) return;
    const bind = block => {
      block._saId = saId;
      if (previous) block._priorChild = previous;
      this._saBlocksBySaId.set(saId, block);
      linkTask(this, block, p);
    };
    // A swarm owns its own child block. New frames identify the launch tool;
    // only old replay frames need the launch-order fallback.
    if (!p.swarmId) {
      const block = p.toolCallId ? this._saBlocksByCallId.get(p.toolCallId)
        : [...this._saBlocksByCallId.values()].find(launch => !launch._nativeLaunch && !launch._saId && !launch.classList.contains("subagent-failed"));
      if (block && !block._batchLaunch && !block._saId) {
        bind(block);
        const badge = block.querySelector(".subagent-type-badge");
        if (badge && typeof p.label === "string" && p.label) badge.title = badge.textContent = p.label;
        return;
      }
    }
    // Swarm / async launches have no launch tool call, hence no block —
    // create one from the event itself, or this subagent's inner tools
    // would spill into the main stream as a flat tool-group.
    const block = createSubagentBlock(typeof p?.label === "string" && p.label ? p.label : p?.type ?? "explore", p?.task ?? "");
    if (!p.swarmId && p.toolCallId) block._launchCallId = p.toolCallId;
    // Background children route by id; untagged thinking stays on the parent.
    bind(block);
    // Nest into the owning swarm's body — only when the payload names a
    // swarm (backend tags every swarm item).  Non-swarm async launches go
    // to the stream directly; a latest-swarm fallback would mis-nest them.
    const swarmBlock = p?.swarmId ? this._swarms?.get(p.swarmId) : null;
    const swarmBody = swarmBlock?.querySelector(".subagent-body");
    if (swarmBody) {
      if (!swarmBlock.dataset.userToggled) swarmBody.hidden = false;
      swarmBody.appendChild(block);
    } else {
      insertStreamNode(this, block);
    }
  },

  // Live only. A phase never creates a block or reopens a settled run.
  "subagent:phase"(p) {
    const block = this._saBlocksBySaId?.get(p?.subagentId);
    const el = block?.querySelector('.subagent-phase');
    if (!el || !block.querySelector('.subagent-spinner')) return;
    const phase = p.phase;
    if (!['queued','waiting','thinking','streaming','retrying','clear'].includes(phase)) return;
    el.dataset.phase = phase;
    el.textContent = phase === 'clear' ? '' : t(`subagent.${phase}`);
    el.title = phase === 'retrying' ? String(p.reason ?? '') : '';
  },

  "subagent:done"(p) {
    // Parallel-safe lookup: prefer the block linked to this subagentId so
    // one subagent's done can't mark another's block complete; the
    // single-slot pointers remain the fallback for no-id frames.
    const saId = p?.subagentId ?? "";
    let block = this._saBlocksBySaId?.get(saId);
    let newer;
    while (block && p?.toolCallId) {
      const launchId = block._launchCallId || block.dataset.callId;
      if (!launchId || launchId === p.toolCallId) break;
      newer = block;
      block = block._priorChild;
    }
    if (block) {
      if (newer) newer._priorChild = block._priorChild;
      else if (block._priorChild) this._saBlocksBySaId.set(saId, block._priorChild);
      else this._saBlocksBySaId.delete(saId);
      delete block._priorChild;
    } else if (p?.toolCallId) {
      const launch = this._saBlocksByCallId?.get(p.toolCallId);
      if (launch && (!saId || launch._saId === saId)) block = launch;
    }
    if (!saId && !p?.toolCallId) block = this._subagent || this._subagentBlock;
    if (!block) return;
    const linked = this._nativeTasks?.active.get(block._taskKey);
    if (linked) {
      this._nativeTasks.active.delete(block._taskKey);
      rememberTask(this._nativeTasks.recent, block._taskKey, linked);
      // Native completion may arrive just after this host diagnostic.
      if (!linked.dataset.status || taskRunning(linked.dataset)) {
        linked.textContent = '';
        const notice = block.querySelector('.subagent-notice');
        if (notice) notice.title = notice.textContent = '';
      }
    }
    const meta = block.querySelector('.subagent-meta');
    const head = block.querySelector(".subagent-head");
    head?.querySelector('.subagent-phase')?.remove();
    const spinner = head?.querySelector(".subagent-spinner");
    if (spinner) spinner.remove();
    const icon = head?.querySelector(".subagent-icon");
    const outcome = block.classList.contains("subagent-cancelled") ? "cancelled"
      : globalThis.AsHubConversationPresentation.diagnosticState(p);
    const cancelled = outcome === "cancelled";
    const err = outcome === "failed" ? (typeof p?.error === "string" && p.error ? p.error : t("subagent.failed")) : null;
    // Ran to a limit instead of finishing: render a warning "partial" state
    // distinct from the success ✓ and the failure ✗.
    const degraded = outcome === "partial" ? p.degraded : null;
    if (cancelled) {
      renderSubagentCancellation(block, head);
    } else if (icon) {
      icon.textContent = err ? "✗" : degraded ? "◐" : "✓";
      if (err) icon.style.color = "var(--error)";
      else if (degraded) icon.style.color = "var(--warning)";
    }
    head?.classList.add("subagent-done");
    if (err) block.classList.add("subagent-failed");
    if (err && head && p?.timedOut === true) {
      const timeout = document.createElement('span');
      timeout.className = 'subagent-degraded';
      timeout.textContent = t('subagent.timeout');
      head.appendChild(timeout);
    }
    if (degraded && head) {
      const badge = document.createElement("span");
      badge.className = "subagent-degraded";
      badge.textContent = t(degraded === "budget" ? "subagent.partial.budget" : "subagent.partial.iterations");
      head.appendChild(badge);
      const used = Number(p?.tokensUsed);
      if (Number.isFinite(used) && used > 0) {
        const tk = document.createElement("span");
        tk.className = "subagent-tokens-used";
        tk.textContent = `↯ ${fmtNum(used)} tk`;
        meta.appendChild(tk);
      }
    }
    const usage = p?.usage;
    const elapsed = globalThis.AsHubConversationPresentation.formatStepDuration(usage?.elapsedMs);
    if (elapsed) head.querySelector('.subagent-elapsed').textContent = elapsed;
    if (meta && Number.isFinite(usage?.requests) && usage.requests > 0 && !meta.querySelector('.subagent-usage-badge')) {
      const badge = document.createElement('span');
      badge.className = 'subagent-usage-badge';
      const estimated = usage.estimatedRequests > 0 ? '≈' : '';
      badge.textContent = `${usage.requests}× · ↑${estimated}${fmtNum(usage.input)} ↓${fmtNum(usage.output)}${elapsed ? ` · ${elapsed}` : ''}`;
      badge.title = `${t('subagent.usage')} · ${t('subagent.cachedInput')}: ${fmtNum(usage.cached)}${estimated ? ` · ${t('subagent.usageEstimated')}` : ''}`;
      const timing = p.timing;
      if (Number.isFinite(usage.clientAttempts)) badge.title += `\n${t('subagent.attempts')}: ${usage.clientAttempts}`;
      if (timing) {
        if (Number.isFinite(timing.queueMs)) badge.title += ` · ${t('subagent.queued')}: ${timing.queueMs} ms`;
        for (const [key, ms] of [['firstByte', timing.avgFirstByteMs], ['firstChunk', timing.avgFirstChunkMs]]) {
          if (Number.isFinite(ms)) badge.title += `\n${t('subagent.' + key)}: ${ms} ms`;
        }
        if (timing.retries > 0) badge.title += `\n${t('subagent.retrying')}: ${timing.retries}× · ${timing.retryMs} ms · ${timing.lastRetry}`;
      }
      meta.appendChild(badge);
    }
    // A resume ID points to a retained checkpoint. Older success frames may
    // lack a resumable flag, but failed or cancelled runs never offer one.
    const badgeId = p?.resumeId || saId || block._saId || "";
    if (!cancelled && !err && p?.resumable !== false && badgeId && meta && !meta.querySelector(".subagent-id")) {
      const badge = document.createElement("span");
      badge.className = "subagent-id";
      badge.textContent = `#${badgeId}`;
      meta.appendChild(badge);
    }
    if (err) {
      const result = block.querySelector(".subagent-result");
      if (result) {
        const el = document.createElement("div");
        el.style.color = "var(--error)";
        el.textContent = `${t("subagent.failed")}: ${err.slice(0, 200)}`;
        result.appendChild(el);
        result.hidden = false;
      }
    }
    // _subagentBlock survives for the async path where _subagent gets nulled.
    // Release only the saId link and the _subagent slot so later main-agent
    // tools don't nest into this finished block. The _saBlocksByCallId entry
    // and _subagentBlock must survive: on the sync path the launch's
    // agent:tool-completed arrives AFTER done and needs them to append the
    // result (it self-cleans the callId entry when it finalizes the block).
    refreshActivity(block);
    if (this._subagent === block) this._subagent = null;
  },

  // Swarm progress block: one card per AgentSwarm launch, updated in place
  // by progress/done frames (replay receives them in order, so the block
  // settles on its terminal state).
  "subagent:swarm-started"(p) {
    const swarmId = p?.swarmId;
    if (!swarmId) return;
    const block = document.createElement("div");
    block.className = "subagent-block subagent-swarm";
    block._swarmTotal = Number(p?.total ?? 0);
    block.innerHTML =
      `<div class="subagent-head">` +
        `<span class="subagent-icon">⚡</span>` +
        `<span class="subagent-label">${escape(t("swarm.title"))}</span>` +
        `<span class="swarm-count">0/${block._swarmTotal}</span>` +
        `<span class="swarm-status"></span>` +
        `<span class="subagent-spinner"></span>` +
      `</div>` +
      `<div class="subagent-body" hidden></div>` +
      `<div class="subagent-result" hidden></div>`;
    // Link the suppressed agentswarm tool call so its tool-completed can
    // render the aggregated output into this block's result area.  FIFO:
    // tool-started and swarm-started fire in the same order, so the oldest
    // pending call belongs to this swarm.
    if (this._pendingSwarmCalls?.size) {
      block._swarmCallId = this._pendingSwarmCalls.keys().next().value;
      this._pendingSwarmCalls.delete(block._swarmCallId);
    }
    // Per-item subagent blocks are nested into the body by subagent:started —
    // click toggles the whole swarm open/closed.
    block.querySelector(".subagent-head")?.addEventListener("click", () => {
      const body = block.querySelector(".subagent-body");
      if (!body?.children.length) return;
      block.dataset.userToggled = "1";
      body.hidden = !body.hidden;
    });
    insertStreamNode(this, block);
    swarms(this).set(swarmId, block);
  },

  "subagent:swarm-progress"(p) {
    const block = p?.swarmId && this._swarms?.get(p.swarmId);
    if (!block) return;
    updateSwarmCount(block, p);
    refreshActivity(block);
  },

  "subagent:swarm-done"(p) {
    const swarmId = p?.swarmId;
    const block = swarmId && this._swarms?.get(swarmId);
    if (!block) return;
    updateSwarmCount(block, p);
    const head = block.querySelector(".subagent-head");
    head?.classList.add("subagent-done");
    head?.querySelector(".subagent-spinner")?.remove();
    const failed = Number(p?.failed ?? 0);
    const status = head?.querySelector(".swarm-status");
    if (p?.cancelled === true) {
      if (status) status.textContent = "";
      renderSubagentCancellation(block, head);
    } else if (status) {
      status.textContent = failed > 0 ? t("swarm.failed", { n: failed }) : t("swarm.done");
      if (failed > 0) status.classList.add("swarm-failed");
      // Items that hit a budget/iteration limit still finish the swarm —
      // surface their count as a warning alongside the done/failed label.
      const degraded = Number(p?.degraded ?? 0);
      if (degraded > 0) {
        status.textContent += ` · ${t("swarm.degraded", { n: degraded })}`;
        status.classList.add("swarm-degraded");
      }
    }
    // Collapse the per-item body on completion (unless the user toggled it).
    if (!block.dataset.userToggled) {
      const body = block.querySelector(".subagent-body");
      if (body) body.hidden = true;
    }
    refreshActivity(block);
    // Terminal: release the map entry; the DOM block stays in the stream.
    this._swarms.delete(swarmId);
  },

  // Keepalive sent by server before _ensureBridge to prevent the 500ms
  // safety timer from firing during lazy session restore.
  // Resets the safety timer directly; receiveFrame skips scheduleReplayFlush
  // for this event to avoid the 12ms debounce (since _ensureBridge may take
  // 200ms+ before real replay frames arrive).
  "hub:replay-starting"() {
    if (this.beginReconnectReplay) this.beginReconnectReplay();
    else {
      this.resetForBranchSwitch?.();
      this.enterReplayMode?.();
      if (this.replayFlushTimer) clearTimeout(this.replayFlushTimer);
      this.replayFlushTimer = setTimeout(() => this.exitReplayMode(), 500);
    }
  },
};

// Heavy work deferred until replay batch completes — invoked by
// SessionView.exitReplayMode().
export const onReplayDone = (session, { preserveScroll = false } = {}) => {
  if (!session?.streamEl) return;
  sweepOrphanThinking(session);
  if (session.state?.syncAfterReplay) {
    session.state.syncAfterReplay = false;
    setSessionStatus(session.id, session.state.isProcessing ? 'session-streaming' : '');
    if (!session.state.isProcessing) compactReasoning(session.streamEl);
    document.dispatchEvent(new CustomEvent('sse:processing-change', { detail: { sessionId: session.id } }));
  }
  // Diff previews rendered during replay lived in a DocumentFragment with
  // no layout — measure their clipped state now that they're mounted.
  for (const card of session.streamEl.querySelectorAll(".permission-card")) measureDiffClip(card);
  // compactReasoning is already done on the fragment before appending
  // (see SessionView.exitReplayMode).  Schedule the heavy async work —
  // unless the view was torn down right after replay (tab closed /
  // resync), in which case the idle batches would run on detached DOM.
  if (session.streamEl.isConnected) {
    highlightWithin(session.streamEl, { async: true });
    renderMathIn(session.streamEl, { async: true });
  }
  if (!preserveScroll) forceScrollBottom(session);
  refreshGitBranch(session);
  refreshModelChip(session);
  refreshCwdChip(session);
  syncAllBalanceChips();
  // Replay may finish after the user switches to a different conversation.
  if (activeSession.peek() === session) {
    const btn = document.getElementById("vision-indicator");
    if (btn) btn.hidden = !!(session.projectWorker || session.projectWorkerPending || session.backendUnavailable) || !session.agentInfo?.modalities?.includes("image");
  }
};

export const seedSessionInfo = (session, info) => {
  if (!session || !info) return;
  session.hasHistory ||= info.hasHistory === true;
  session.hasCustomTitle = info.hasCustomTitle === true;
  session.projectId = info.projectId ?? null;
  if (info.readOnlyContext) session.state.readOnlyContext = true;
  // A late session-list response must not override the live capability snapshot.
  if (session.backendAvailability.peek() === undefined && typeof info.backendUnavailable === "string" && info.backendUnavailable.trim()) {
    session.backendAvailability.value = info.backendUnavailable;
    if (_dropdownOwner === session || _pendingModelMenu?.session === session) hideModelDropdown();
  }
  if (info.cwd && !session.state.cwd) session.state.cwd = info.cwd;
  if (info.model && !session.agentInfo.model) session.agentInfo.model = info.model;
  if (info.provider && !session.agentInfo.provider) session.agentInfo.provider = info.provider;
  refreshModelChip(session);
  refreshCwdChip(session);
  refreshGitBranch(session);
};

const refreshModelChip = (session) => {
  if (session !== activeSession.peek() || !composerModelBtn) return;
  const btn = composerModelBtn;
  btn.hidden = !session || composerPrefs?.dataset.uiUsageModelShow === 'false';
  syncQuota(session);
  telemetry.paint(session);
  if (btn.hidden) {
    if (_dropdownOwner || _pendingModelMenu) hideModelDropdown();
    return;
  }
  const external = !!session.kind && session.kind !== 'agent';
  const ai = session.agentInfo ?? {};
  const name = external ? getSession(session.id)?.backendLabel || (session.kind === 'antigravity' ? t('new.antigravity') : session.kind)
    : ai.model ? displayModel(ai.model, ai.provider) : t('model.choose');
  const effort = !external && ai.thinkingSupported && ai.thinkingLevel && !['off','default'].includes(ai.thinkingLevel)
    ? (Array.isArray(ai.thinkingLevels) ? thinkingLabel(ai.thinkingLevel) : reasoningLabel(ai.thinkingLevel, ai.provider)) : '';
  const fast = !external && !!ai.codexFast;
  btn.querySelector('.cm-fast').hidden = !fast;
  btn.querySelector('.cm-name').textContent = name;
  const level = btn.querySelector('.cm-effort');
  level.textContent = effort;
  level.hidden = !effort;
  btn.querySelector('.cm-chev').hidden = external;
  const full = name + (!external && ai.model && ai.provider ? `@${ai.provider}` : '') + (effort ? ` [${effort}]` : '');
  btn.title = [fast && 'Fast', full, !external && getCachedProviderBalance(ai.provider),
    session.kind === 'antigravity' && t('antigravity.owns.session')].filter(Boolean).join(' · ');
  btn.setAttribute('aria-label', btn.title);
  btn.disabled = external || !!(session.backendUnavailable || session._backendSwitchPending);
  if (_dropdownOwner === session) updateModelDropdownSelection(_sharedDropdown, session);
};

composerModelBtn?.addEventListener('click', ev => {
  ev.stopPropagation();
  const session = activeSession.peek();
  if (!session || composerModelBtn.disabled || composerModelBtn.hidden) return;
  telemetry.close();
  toggleModelDropdown(session);
});

// ── Model picker dropdown ───────────────────────────────────────────

let _allModelsCache = null;  // { providers: [{ name, models: [{id, modalities}] }] }
const emptyModelCatalog = { providers: [] };
let _modelCacheGeneration = 0;

// Exposed for config panel to invalidate after provider changes.
export const invalidateModelCache = () => {
  _allModelsCache = null;
  return ++_modelCacheGeneration;
};
export const getModelCacheGeneration = () => _modelCacheGeneration;
export const setModelCache = (data, generation = _modelCacheGeneration) => {
  if (generation !== _modelCacheGeneration || !Array.isArray(data?.providers)
    || !data.providers.every(p => typeof p?.name === "string" && Array.isArray(p.models)
      && p.models.every(m => typeof m?.id === "string"))) return false;
  _allModelsCache = data;
  return true;
};

// Build a quick lookup: "provider:model" -> modalities or undefined.
const getModelCapabilities = () => {
  if (!_allModelsCache) return null;
  const caps = new Map();
  for (const p of _allModelsCache.providers || []) {
    for (const m of p.models || []) {
      if (m.modalities) caps.set(`${p.name}:${m.id}`, m.modalities);
    }
  }
  return caps;
};

// Check if the given model+provider supports image input.
export const modelSupportsImages = (model, provider) => {
  // Existing auto sessions still accept images, but are not in the public catalog.
  if (provider === 'antigravity' && model === 'antigravity-auto') return true;
  const caps = getModelCapabilities();
  if (!caps) return false;
  return caps.get(`${provider}:${model}`)?.includes("image") ?? false;
};

// One shared dropdown for all sessions, owned by this module and living on
// document.body for the app's lifetime.  Per-session dropdowns were moved
// to body on first open and leaked there (300+ nodes plus listeners) when
// the session tab closed; a singleton cannot leak and survives resync().
let _sharedDropdown = null;
let _dropdownOwner = null;    // session the open dropdown is anchored to
let _dropdownAnchor = null;   // chip node the open dropdown was positioned on
let _pendingModelMenu = null;
let _stopBackendVisibility = null;
let _switchBackends = new Map();
let _switchBackendRead;
let _thinkingLoadSeq = 0;
let _dropdownBuiltFor = null; // _allModelsCache reference the DOM was built from

const canSwitchBackend = session => {
  if (!session) return false;
  const info = getSession(session.id);
  const pinned = pinnedIds.value.has(session.id);
  const dedicated = conversationEntries.value.some(entry => entry.sessionId === session.id);
  if (session.kind !== "agent" || session.backendUnavailable ||
      session.hasHistory !== false || session.state.replaying || session.state.lastQuery || session.state.isSubmitting ||
      session.state.isProcessing || session._backendSwitchPending || session.state.readOnlyContext) return false;
  return !((info ? info.projectId : session.projectId) || info?.hasHistory ||
    info?.hasCustomTitle || session.hasCustomTitle || pinned || dedicated);
};

const loadSwitchBackends = async signal => {
  try {
    const response = await fetch("/integrations", { cache: "no-store", signal });
    if (!response.ok) return new Map();
    const data = await response.json();
    const backends = Array.isArray(data?.conversationBackends) ? data.conversationBackends : [];
    return new Map(backends.filter(backend => backend?.switchFromAgent === true &&
      typeof backend.kind === "string" && /^[a-z0-9][a-z0-9-]*$/.test(backend.kind) &&
      typeof backend.label === "string" && backend.label.trim() && typeof backend.providerLabel === "string")
      .map(backend => [backend.kind, backend]));
  } catch { return new Map(); }
};

const updateBackendVisibility = (dropdown, session) => {
  const search = dropdown.querySelector(".model-search-input");
  const query = search?.value.toLowerCase().trim() ?? "";
  const eligible = canSwitchBackend(session);
  let visibleBackend = false;
  for (const option of dropdown.querySelectorAll(".model-backend")) {
    const backend = _switchBackends.get(option.dataset.backend);
    const terms = backend && `${backend.label} ${backend.providerLabel} ${backend.kind}${backend.kind === "antigravity" ? " acp 谷歌" : ""}`;
    const hidden = !eligible || !terms?.toLowerCase().includes(query);
    const restoreFocus = hidden && !option.hidden && option === document.activeElement;
    option.hidden = hidden;
    if (!hidden) visibleBackend = true;
    if (restoreFocus) search?.focus({preventScroll:true});
  }
  const empty = dropdown.querySelector(".model-search-empty");
  const visibleModel = dropdown.querySelector(".model-group:not([hidden]) :is(.model-option:not([hidden]), .model-antigravity-retry)");
  // Disabled models are still results; a backend refresh may still return a match.
  if (empty) {
    const message = visibleModel || visibleBackend || _switchBackendRead || integrationCatalogRead ? "" : t("search.models.empty");
    if (empty.textContent !== message) empty.textContent = message;
  }
};

const renderSwitchBackends = (dropdown, session, backends) => {
  const options = dropdown.querySelector('.model-backends');
  const focused = options.contains(document.activeElement);
  _switchBackends = backends;
  options.replaceChildren(...Array.from(backends.values(), backend => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'model-option model-backend';
    if (backend.kind === 'antigravity') button.classList.add('model-antigravity');
    button.dataset.backend = backend.kind;
    button.hidden = true;
    const label = document.createElement('span');
    label.textContent = backend.label;
    const hint = document.createElement('small');
    if (backend.kind === 'antigravity') hint.dataset.i18n = 'antigravity.model.hint';
    hint.textContent = backend.kind === 'antigravity' ? t('antigravity.model.hint') : backend.providerLabel;
    button.append(label, hint);
    return button;
  }));
  updateBackendVisibility(dropdown, session);
  if (focused) dropdown.querySelector('.model-search-input')?.focus({preventScroll:true});
};

document.addEventListener('ash:project-model-catalog', event => {
  if (!integrationCatalogRead) setModelCache(event.detail);
});
let integrationCatalogRead = null;
// Retire the UI-side wait too. A discarded request must not block the
// next generation when a provider changes while discovery is pending.
document.addEventListener('ash:models-changed', () => { integrationCatalogRead = null; });
const reloadIntegrationCatalog = async (generation, retry) => {
  // A pending opening handles its own snapshot failure, including dismissal.
  const owner = _dropdownOwner;
  try {
    if (setModelCache(await discoverModels(retry), generation)) return;
  } catch { /* Keep the previous catalog and allow another retry. */ }
  if (owner && owner === _dropdownOwner && generation === _modelCacheGeneration) toast(t('model.list.failed'), {type:'error'});
};

const refreshPickerCatalog = (generation, retry = false) => {
  if (generation !== _modelCacheGeneration) return;
  if (integrationCatalogRead) return integrationCatalogRead;
  const read = integrationCatalogRead = reloadIntegrationCatalog(generation, retry);
  read.then(() => {
    if (integrationCatalogRead !== read) return;
    integrationCatalogRead = null;
    if (generation !== _modelCacheGeneration || !_dropdownOwner || _sharedDropdown.hidden) return;
    renderAgentAntigravity(_sharedDropdown, _allModelsCache);
    updateModelDropdownSelection(_sharedDropdown, _dropdownOwner);
    _sharedDropdown.querySelector('.model-search-input').dispatchEvent(new Event('input'));
    if (_dropdownOwner.agentInfo.provider === 'antigravity' && !_dropdownOwner._modelSelectionPending) {
      void refreshThinkingDropdown(_dropdownOwner);
    }
  });
  return read;
};

const refreshPickerBackends = async event => {
  if (event.detail?.domains && !event.detail.domains.includes('extensions')) return;
  const generation = invalidateModelCache();
  document.dispatchEvent(new CustomEvent('ash:models-changed'));
  if (_pendingModelMenu || _dropdownOwner) refreshPickerCatalog(generation);
  if (_pendingModelMenu) { _pendingModelMenu.refreshBackends?.(); return; }
  const session = _dropdownOwner, dropdown = _sharedDropdown;
  if (!session || dropdown.hidden || session.kind !== 'agent') return;
  _switchBackendRead?.abort();
  const read = _switchBackendRead = new AbortController();
  renderAgentAntigravity(dropdown, null);
  renderSwitchBackends(dropdown, session, new Map()); // invalidate stale actions immediately
  const backends = await loadSwitchBackends(read.signal);
  if (_switchBackendRead !== read || read.signal.aborted || _dropdownOwner !== session || dropdown.hidden) return;
  _switchBackendRead = null;
  renderSwitchBackends(dropdown, session, backends);
};
document.addEventListener('ash:host-state-changed', refreshPickerBackends);

const openBackend = async (session, targetKind) => {
  if (!_switchBackends.has(targetKind) || !canSwitchBackend(session)) return;
  const detail = { id: session.id };
  if (!document.dispatchEvent(new CustomEvent("ash:prepare-backend-switch", { detail, cancelable: true }))) return;
  session._backendSwitchPending = true;
  composerModelBtn.disabled = true;
  document.dispatchEvent(new CustomEvent("ash:busy-change"));
  hideModelDropdown();
  try {
    const response = await fetch(`/${session.id}/backend`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ kind: targetKind }),
    });
    if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
    const { instanceId, kind } = await response.json();
    if (typeof instanceId !== "string" || !/^[0-9a-f]{4,32}$/.test(instanceId) || kind !== targetKind) throw new Error("Invalid session response");
    replaceSessionTab(session.id, instanceId, kind);
  } catch (error) {
    toast(t("backend.switch.failed"), { type: "error", detail: String(error?.message ?? error) });
  } finally {
    session._backendSwitchPending = false;
    refreshModelChip(session);
    document.dispatchEvent(new CustomEvent("ash:busy-change"));
  }
};

const hideModelDropdown = () => {
  const dd = _sharedDropdown;
  _pendingModelMenu?.controller.abort();
  _pendingModelMenu = null;
  _switchBackendRead?.abort();
  _switchBackendRead = null;
  _thinkingLoadSeq++;
  _stopBackendVisibility?.();
  _stopBackendVisibility = null;
  _switchBackends.clear();
  _dropdownOwner = null;
  if (_dropdownAnchor) _dropdownAnchor.ariaExpanded = "false";
  _dropdownAnchor = null;
  if (!dd) return;
  dd.hidden = true;
  if (dd._closeHandler) {
    document.removeEventListener("click", dd._closeHandler);
    dd._closeHandler = null;
  }
};

const getSharedDropdown = () => {
  if (_sharedDropdown) return _sharedDropdown;
  const dd = document.createElement("div");
  dd.className = "model-dropdown";
  dd.setAttribute("role", "dialog");
  dd.dataset.i18nAria = "model.choose";
  dd.setAttribute("aria-label", t("model.choose"));
  dd.hidden = true;
  // Event delegation: a single click listener for every .model-option,
  // bound once — no per-option listeners to re-attach on rebuild.
  dd.addEventListener("click", async (ev) => {
    // Rendering a new selection replaces the clicked button; stop bubbling
    // before the outside-click listener sees that now-detached target.
    ev.stopPropagation();
    const session = _dropdownOwner;
    if (!session || session.backendUnavailable || selectionLocked(session)) return;
    const backend = ev.target.closest(".model-backend:not([hidden])");
    if (backend) { void openBackend(session, backend.dataset.backend); return; }
    if (ev.target.closest('.model-antigravity-retry')) {
      if (!integrationCatalogRead) refreshPickerCatalog(_modelCacheGeneration, true);
      return;
    }
    if (ev.target.closest(".model-thinking-retry")) { void refreshThinkingDropdown(session); return; }
    const effort = ev.target.closest(".model-thinking-option");
    const fast = ev.target.closest('.model-fast input');
    if (effort || fast) {
      const pending = fast ? saveCodexFast(session, fast.checked) : saveThinking(session, effort.dataset.level);
      renderThinkingDropdown(session);
      try { await pending; }
      catch (err) {
        if (activeSession.peek() === session) toast(t(fast ? 'model.fast.failed' : 'model.thinking.failed'), { type: "error", detail: String(err?.message ?? err) });
      } finally {
        if (_dropdownOwner === session) {
          renderThinkingDropdown(session);
          if (document.activeElement === document.body) {
            _sharedDropdown.querySelector(fast ? '.model-fast input' : `.model-thinking-option[data-level="${effort.dataset.level}"]`)?.focus();
          }
        }
      }
      return;
    }
    const opt = ev.target.closest(".model-option");
    if (!opt || opt.disabled) return;
    const modelId = opt.dataset.model, provider = opt.dataset.provider;
    if (!modelId) return;
    session._modelSelectionPending = true;
    updateModelDropdownSelection(dd, session);
    document.dispatchEvent(new CustomEvent('ash:model-pending'));
    renderThinkingDropdown(session, "loading");
    try { await selectModel(session, modelId, provider); }
    finally {
      session._modelSelectionPending = false;
      document.dispatchEvent(new CustomEvent('ash:model-pending'));
      if (_dropdownOwner === session) {
        updateModelDropdownSelection(dd, session);
        await refreshThinkingDropdown(session);
      }
    }
  });
  dd.addEventListener("keydown", ev => {
    ev.stopPropagation();
    if (ev.key === "Escape") { ev.preventDefault(); const anchor = _dropdownAnchor; hideModelDropdown(); anchor?.focus(); }
  });
  document.body.appendChild(dd);
  _sharedDropdown = dd;
  return dd;
};

// The shared button moves with the workspace; do not leave a detached menu.
window.addEventListener('resize', () => {
  if (_dropdownOwner || _pendingModelMenu) hideModelDropdown();
});

const renderAgentAntigravity = (dropdown, catalog) => {
  const slot = dropdown.querySelector('.model-recommended');
  const provider = catalog?.providers.find(p => p.name === 'antigravity');
  const focused = slot.contains(document.activeElement);
  const models = (provider?.models ?? []).filter(m => m.id !== 'antigravity-auto');
  // Promote only a verified CLI family; selection still reflects the active chat.
  const current = models.findIndex(m => m.id === provider.defaultModel);
  if (current > 0) models.unshift(...models.splice(current, 1));
  const retry = modelRetryKey(provider?.unavailableCode);
  const content = provider?.unavailable
    ? `<button type="button" class="model-thinking-retry model-antigravity-retry" data-i18n="${retry}">${escapeAttr(t(retry))}</button>` +
      (provider.cachedModelIds ?? []).map(id => `<button type="button" class="model-option" disabled data-stale data-model="${escapeAttr(id)}">${escapeAttr(displayModel(id, provider.name))}<small>${escapeAttr(t('model.unavailable'))}</small></button>`).join('')
    : models.map((m, index) =>
        `<button type="button" class="model-option" data-provider="antigravity" data-model="${escapeAttr(m.id)}">` +
          escapeAttr(displayModel(m.id, provider.name)) +
          (m.id === provider.defaultModel ? ` <small data-i18n="antigravity.models.current">${escapeAttr(t('antigravity.models.current'))}</small>` : '') +
          (index === 0 ? `<small data-i18n="antigravity.provider.hint">${escapeAttr(t('antigravity.provider.hint'))}</small>` : '') +
        `</button>`).join('');
  slot.innerHTML = content ? `<div class="model-group" data-provider="antigravity">` +
    `<div class="model-group-head">Google Antigravity</div>${content}</div>` : '';
  if (focused) dropdown.querySelector('.model-search-input').focus({preventScroll:true});
};

// Full DOM build — runs once per _allModelsCache version, not per open.
const buildModelDropdown = (dropdown, catalog) => {
  const providers = catalog.providers || [];
  dropdown.innerHTML =
    `<div class="model-dropdown-search">` +
      `<div class="model-search-wrap">` +
        glyph('search', {className: 'model-search-icon'}) +
        `<input type="text" class="model-search-input" data-i18n-placeholder="search.models" data-i18n-aria="search.models" placeholder="${escapeAttr(t("search.models"))}" aria-label="${escapeAttr(t("search.models"))}" autocomplete="off">` +
      `</div>` +
    `</div>` +
    `<div class="model-dropdown-list">` +
      `<div class="model-recommended"></div>` +
      `<div class="model-backends"></div>` +
      providers.filter(p => p.name !== 'antigravity').map((p) => {
        const models = p.models || [];
        if (!models.length) return "";
        return `<div class="model-group" data-provider="${escapeAttr(p.name)}">` +
          `<div class="model-group-head">${escapeAttr(p.name)}</div>` +
          models.map((m) =>
            `<button type="button" class="model-option" data-model="${escapeAttr(m.id)}" data-provider="${escapeAttr(p.name)}">${escapeAttr(m.id)}</button>`
          ).join("") +
        `</div>`;
      }).join("") +
      `<p class="model-search-empty" role="status"></p>` +
    `</div><div class="model-thinking"></div>`;

  renderAgentAntigravity(dropdown, catalog);
  const searchInput = dropdown.querySelector(".model-search-input");
  searchInput.addEventListener("input", () => {
    const q = searchInput.value.toLowerCase().trim();
    dropdown.querySelectorAll(".model-group").forEach((group) => {
      const providerMatch = group.dataset.provider === 'antigravity'
        ? 'google antigravity agy 谷歌 alpha'.includes(q)
        : group.dataset.provider.toLowerCase().includes(q);
      let visible = providerMatch && !!group.querySelector('.model-antigravity-retry');
      group.querySelectorAll(".model-option").forEach((opt) => {
        const match = providerMatch || opt.dataset.model.toLowerCase().includes(q)
          || (group.dataset.provider === 'antigravity' && displayModel(opt.dataset.model, 'antigravity').toLowerCase().includes(q));
        opt.hidden = !match;
        if (match) visible = true;
      });
      group.hidden = !visible;
    });
    updateBackendVisibility(dropdown, _dropdownOwner);
  });
  _dropdownBuiltFor = catalog;
};

// Selection state (current-provider badge + selected option) updates in
// place on every open — no rebuild.
const selectionLocked = session => !!(session.state?.isSubmitting || session._thinkingPending || session._modelSelectionPending);
const updateModelDropdownSelection = (dropdown, session) => {
  const currentModel = session.agentInfo?.model;
  const currentProvider = session.agentInfo?.provider;
  const disabled = selectionLocked(session);
  const fast = dropdown.querySelector('.model-fast input');
  if (fast) fast.disabled = disabled || !!session.state?.isProcessing;
  dropdown.querySelectorAll('.model-thinking-option, .model-backend').forEach(opt => { opt.disabled = disabled; });
  dropdown.querySelectorAll(".model-group").forEach((group) => {
    const isCurrent = group.dataset.provider === currentProvider;
    const head = group.querySelector(".model-group-head");
    const provider = group.dataset.provider;
    const windows = cachedQuotaWindows(provider === 'codex' ? `codex:${session.id}` : provider,
      isCurrent ? currentModel : group.querySelector('.model-option')?.dataset.model);
    const detail = getCachedProviderBalance(provider) || windows.split(' · ')[0];
    const usage = head?.querySelector('.model-group-usage');
    if (head && detail) {
      const note = usage || document.createElement('span');
      note.className = 'model-group-usage';
      note.textContent = detail;
      note.title = windows || detail;
      if (!usage) head.append(note);
    } else usage?.remove();
    const badge = head?.querySelector(".model-group-badge");
    if (isCurrent && head && !badge) {
      const span = document.createElement("span");
      span.className = "model-group-badge";
      span.textContent = "current";
      head.append(" ", span);
    } else if (!isCurrent && badge) {
      badge.remove();
    }
    const locked = !!session.state?.isProcessing && (currentProvider === 'antigravity' || group.dataset.provider === 'antigravity');
    group.querySelectorAll(".model-option").forEach((opt) => {
      opt.disabled = opt.hasAttribute('data-stale') || disabled || locked;
      if (locked) opt.title = t('model.switch.busy');
      else opt.removeAttribute('title');
      const selected = isCurrent && opt.dataset.model === currentModel;
      opt.classList.toggle("selected", selected);
      opt.setAttribute("aria-pressed", String(selected));
    });
  });
};

document.addEventListener('ash:busy-change', () => {
  if (_dropdownOwner && !_sharedDropdown.hidden) updateModelDropdownSelection(_sharedDropdown, _dropdownOwner);
});

const renderThinkingDropdown = (session, state = "ready") => {
  if (_dropdownOwner !== session || !_sharedDropdown) return;
  const root = _sharedDropdown.querySelector(".model-thinking");
  if (!root) return;
  const focusedLevel = root.contains(document.activeElement) ? document.activeElement?.dataset.level : undefined;
  const choices = thinkingChoices(session.agentInfo);
  root.innerHTML = `<div class="model-thinking-head"><span>${escapeAttr(t("model.thinking.title"))}</span><span class="model-thinking-value">${escapeAttr(state === "loading" ? t("model.thinking.loading") : state === "error" ? "" : thinkingLabel(session.agentInfo.thinkingLevel || "default"))}</span></div>`;
  if (state === "loading") { root.setAttribute("aria-busy", "true"); return; }
  root.removeAttribute("aria-busy");
  if (state === "error") {
    root.innerHTML += `<button type="button" class="model-thinking-retry">${escapeAttr(t("model.thinking.retry"))}</button>`;
    return;
  }
  const disabled = selectionLocked(session);
  const fast = session.agentInfo.codexFast;
  root.innerHTML += choices.length
    ? `<div class="model-thinking-options" role="group" aria-label="${escapeAttr(t("model.thinking.title"))}">${choices.map(level => `<button type="button" class="model-thinking-option" data-level="${escapeAttr(level)}" aria-pressed="${level === session.agentInfo.thinkingLevel}" ${disabled ? "disabled" : ""}>${escapeAttr(thinkingLabel(level))}</button>`).join("")}</div>`
    : `<p class="model-thinking-note">${escapeAttr(t("model.thinking.unavailable"))}</p>`;
  if (typeof fast === 'boolean') {
    root.innerHTML += `<label class="model-fast" title="${escapeAttr(t('model.fast.scope'))}">
      <strong>Fast</strong><span>${escapeAttr(t('model.fast.hint'))}</span>
      <input type="checkbox" role="switch" ${fast ? 'checked' : ''} ${disabled || session.state.isProcessing ? 'disabled' : ''}>
    </label>`;
  }
  if (focusedLevel && !disabled && choices.includes(focusedLevel)) {
    root.querySelector(`.model-thinking-option[data-level="${focusedLevel}"]`)?.focus();
  }
};
const refreshThinkingDropdown = async session => {
  const seq = ++_thinkingLoadSeq;
  renderThinkingDropdown(session, "loading");
  try {
    await loadThinking(session);
    if (seq === _thinkingLoadSeq && _dropdownOwner === session) renderThinkingDropdown(session);
  } catch {
    if (seq === _thinkingLoadSeq && _dropdownOwner === session) renderThinkingDropdown(session, "error");
  }
};
document.addEventListener("ash:thinking-changed", ev => {
  const session = ev.detail?.session;
  if (!session) return;
  refreshModelChip(session);
  if (activeSession.peek() === session) renderInstanceLabel();
  if (_dropdownOwner === session) {
    updateModelDropdownSelection(_sharedDropdown, session);
    renderThinkingDropdown(session);
  }
});

const toggleModelDropdown = async (session) => {
  const dropdown = getSharedDropdown();

  // Close if already open for this chip
  if (_pendingModelMenu?.session === session || (!dropdown.hidden && _dropdownOwner === session)) {
    hideModelDropdown();
    return;
  }
  // Open for another session (or a stale anchor) — close it first
  hideModelDropdown();

  // Fetch all models if not cached, or if cache seems stale (OpenRouter
  // only has 1 model — its async catalog fetch likely completed since
  // the last time we cached).
  const needsRefresh = !_allModelsCache || (
    _allModelsCache.providers?.some((p) => p.name === "openrouter" && (p.models?.length || 0) <= 1)
  );
  const anchor = composerModelBtn;
  const controller = new AbortController();
  let backends;
  {
    let backendRead, pendingBackends;
    const refreshBackends = () => {
      backendRead?.abort();
      backendRead = new AbortController();
      pendingBackends = loadSwitchBackends(backendRead.signal);
    };
    _pendingModelMenu = {session, controller, refreshBackends: session.kind === 'agent' ? refreshBackends : null};
    if (session.kind === 'agent') refreshBackends();
    controller.signal.addEventListener('abort', () => backendRead?.abort(), {once:true});
    // Chromium may change activeElement without firing focusin in an unfocused window.
    const openingFocus = document.activeElement;
    const current = () => !controller.signal.aborted && document.activeElement === openingFocus &&
      activeSession.peek() === session && anchor === composerModelBtn && anchor?.isConnected;
    const dismissOutside = ev => {
      if (ev.target !== anchor) hideModelDropdown();
    };
    document.addEventListener("click", dismissOutside, {signal:controller.signal});
    document.addEventListener("focusin", dismissOutside, {signal:controller.signal, capture:true});
    document.addEventListener("keydown", ev => {
      if (ev.key !== 'Escape' || ev.isComposing || ev.keyCode === 229) return;
      ev.preventDefault();
      ev.stopPropagation();
      hideModelDropdown();
    }, {capture:true, signal:controller.signal});
    try {
      // Both a cache hit and a fresh snapshot can be invalidated while the
      // integrations read is pending. Share one retry across both waits.
      for (let attempt = 0; attempt < 2; attempt++) {
        const generation = _modelCacheGeneration;
        let failed = false;
        if (needsRefresh || attempt) {
          try {
            const data = await pickerSnapshot(controller.signal);
            if (!current()) return;
            failed = !setModelCache(data, generation);
          } catch {
            if (!current()) return;
            failed = true;
          }
          // If already stale, run the retry in parallel with the backend read.
          if (generation !== _modelCacheGeneration && !_allModelsCache && attempt === 0) continue;
        }
        if (pendingBackends) {
          let read;
          do {
            read = pendingBackends;
            backends = await read;
            if (!current()) return;
          } while (read !== pendingBackends);
        } else backends = new Map();
        if (!current()) return;
        const invalidated = generation !== _modelCacheGeneration;
        if (invalidated && !_allModelsCache && attempt === 0) continue;
        if (!_allModelsCache || (failed && !invalidated)) toast(t("model.list.failed"), {type:"error"});
        break;
      }
    } finally {
      if (_pendingModelMenu?.controller === controller) _pendingModelMenu = null;
      controller.abort();
    }
  }

  // The fetch above yields — the user may have switched sessions (or closed
  // this tab) while it was in flight.  Bail out instead of opening the
  // dropdown anchored to a detached/off-viewport chip and stealing focus.
  if (activeSession.peek() !== session || !composerModelBtn?.isConnected || session.backendUnavailable) return;

  const catalog = _allModelsCache ?? emptyModelCatalog;
  if (!catalog.providers.some(provider => provider.models.length || provider.name === 'antigravity') && !(backends.size && canSwitchBackend(session))) return;

  if (_dropdownBuiltFor !== catalog) buildModelDropdown(dropdown, catalog);
  // Reset the previous query before updating visibility for the new session.
  const searchInput = dropdown.querySelector(".model-search-input");
  if (searchInput) {
    searchInput.value = "";
    dropdown.querySelectorAll(".model-option[data-model]").forEach((opt) => { opt.hidden = false; });
    dropdown.querySelectorAll(".model-group").forEach((group) => { group.hidden = false; });
  }
  renderSwitchBackends(dropdown, session, backends);
  updateModelDropdownSelection(dropdown, session);

  // Position dropdown above the model chip — the chip may have been
  // replaced by resync() while the dropdown was closed.
  if (!composerModelBtn?.isConnected) return;
  const chipRect = composerModelBtn.getBoundingClientRect();
  const width = Math.min(360, window.innerWidth - 24);
  dropdown.style.width = `${width}px`;
  dropdown.style.left = `${Math.max(12, Math.min(chipRect.left, window.innerWidth - width - 12))}px`;
  dropdown.style.maxHeight = `${Math.max(0, Math.min(460, chipRect.top - 18))}px`;
  dropdown.style.top = `${chipRect.top}px`;
  // Keep anchoring separate from the entry animation's transform.
  dropdown.style.translate = "0 calc(-100% - 6px)";

  dropdown.hidden = false;
  _dropdownOwner = session;
  _dropdownAnchor = composerModelBtn;
  _dropdownAnchor.ariaExpanded = "true";
  _stopBackendVisibility = effect(() => updateBackendVisibility(dropdown, session));
  searchInput?.focus({preventScroll:true});
  void refreshThinkingDropdown(session);
  if (catalog.localModelsRefreshAt <= Date.now() && !integrationCatalogRead) refreshPickerCatalog(_modelCacheGeneration);

  const close = (e) => {
    if (!dropdown.contains(e.target) && e.target !== composerModelBtn) {
      hideModelDropdown();
    }
  };
  dropdown._closeHandler = close;
  document.addEventListener("click", close);
};

const selectModel = (session, modelId, provider) => {
  const seq = session._modelRequestSeq = (session._modelRequestSeq ?? 0) + 1;
  return fetch(`/${session.id}/model`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: modelId, provider: provider || undefined }),
  }).then(res => {
    if (!res.ok) throw new Error(res.status === 409 && (provider === 'antigravity' || session.agentInfo.provider === 'antigravity')
      ? t('model.switch.busy') : `HTTP ${res.status}`);
    if (seq !== session._modelRequestSeq) return;
    // The backend's agent:info owns confirmed capabilities. Avoid clearing
    // them if it already announced this model before the HTTP response.
    if (session.agentInfo.model !== modelId || (provider && session.agentInfo.provider !== provider)) {
      const previousProvider = session.agentInfo.provider;
      session.agentInfo.model = modelId;
      if (provider) session.agentInfo.provider = provider;
      session.agentInfo.modalities = undefined;
      session.agentInfo.thinkingLevels = undefined;
      session.agentInfo.thinkingSupported = false;
      session.agentInfo.codexFast = undefined;
      refreshModelChip(session);
      if (activeSession.peek() === session) {
        const btn = document.getElementById("vision-indicator");
        if (btn) btn.hidden = true;
        if (previousProvider !== session.agentInfo.provider) document.dispatchEvent(new Event("ash:provider-changed"));
      }
    }
  }).catch(err => {
    if (seq !== session._modelRequestSeq || activeSession.peek() !== session) return;
    toast(t("model.switch.failed"), { type: "error", detail: String(err?.message ?? err) });
  });
};

const escapeAttr = (s) => s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const refreshCwdChip = session => {
  if (session !== activeSession.peek() || !titleLocation) return;
  const cwd = session?.state?.cwd || (session && getSession(session.id)?.cwd) || '';
  if (session && session._cwdPath !== cwd) {
    session._cwdPath = cwd;
    session._branchText = '';
  }
  const branch = composerPrefs?.dataset.uiUsageGitBranch !== 'false' && session?._branchText;
  const home = homeDir.peek();
  const label = /^[A-Za-z]:[\\/]|^\\\\/.test(cwd) ? directoryLabels([cwd]).get(cwd)
    : home && (cwd === home || cwd.startsWith(home + '/')) ? '~' + cwd.slice(home.length) : cwd;
  titleLocation.textContent = label;
  if (branch) {
    const ref = document.createElement('span');
    ref.className = 'cwd-branch';
    ref.textContent = branch;
    titleLocation.append(' · ', ref);
  }
  titleLocation.title = [cwd, branch].filter(Boolean).join(' · ');
  titleLocation.hidden = !cwd || composerPrefs?.dataset.uiUsageCwdShow === 'false';
};

// Per-session git-branch cache.  seedSessionInfo and onReplayDone both fire
// on the same open, and agent:processing-done re-fetches every turn — each
// fetch spawns a git subprocess on the hub, so reuse one result per TTL
// window and dedupe concurrent fetches for the same session.
const GIT_BRANCH_TTL_MS = 30_000;
const GIT_BRANCH_CACHE_MAX = 50;
const _gitBranchCache = new Map(); // sessionId -> { text, ts, inflight }

const refreshGitBranch = async (session, { force = false } = {}) => {
  if (!session?.id || session !== activeSession.peek() || titleLocation?.hidden || composerPrefs?.dataset.uiUsageGitBranch === 'false') return;
  const cwd = session._cwdPath;
  const cached = _gitBranchCache.get(session.id);
  if (cached && cached.cwd === cwd && (cached.inflight || (!force && Date.now() - cached.ts < GIT_BRANCH_TTL_MS))) {
    if (cached.inflight) await cached.inflight;
    if (_gitBranchCache.get(session.id) !== cached || session._cwdPath !== cwd) return;
    session._branchText = cached.text;
    refreshCwdChip(session);
    return;
  }
  const inflight = (async () => {
    try {
      const r = await fetch(`/${session.id}/git-branch`);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const { branch } = await r.json();
      return branch || "";
    } catch { return ""; }
  })();
  const entry = { cwd, text: "", ts: Date.now(), inflight };
  if (_gitBranchCache.size >= GIT_BRANCH_CACHE_MAX) {
    _gitBranchCache.delete(_gitBranchCache.keys().next().value);
  }
  _gitBranchCache.set(session.id, entry);
  const text = await inflight;
  entry.text = text;
  entry.ts = Date.now();
  entry.inflight = null;
  if (_gitBranchCache.get(session.id) !== entry || session._cwdPath !== cwd) return;
  session._branchText = text;
  refreshCwdChip(session);
};

// The rail is shared; never attach a listener closed over a former owner.
let railOwner;
const syncRail = session => {
  if (railOwner !== session) {
    railOwner = session;
    hideModelDropdown();
    telemetry.close();
  }
  refreshModelChip(session);
  refreshCwdChip(session);
  void refreshGitBranch(session);
};
effect(() => { homeDir.value; syncRail(activeSession.value); });
if (composerPrefs) new MutationObserver(() => syncRail(activeSession.peek())).observe(composerPrefs, {
  attributeFilter: ['data-ui-usage-model-show','data-ui-usage-cwd-show','data-ui-usage-git-branch','data-ui-usage-cache-show']
});
document.addEventListener('codex-quota-change', () => {
  telemetry.paint(activeSession.peek());
  if (_dropdownOwner) updateModelDropdownSelection(_sharedDropdown, _dropdownOwner);
});

document.addEventListener("langchange", () => {
  document.querySelectorAll(".permission-card").forEach(card => card._relabelPermission?.());
  refreshModelChip(activeSession.peek());
});
