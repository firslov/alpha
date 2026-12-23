import { t } from "../i18n.js";
import { createTurnProgress } from './auto-progress.js';
import { maybeScroll } from './scroll.js';
import "../conversation-presentation.js";

const { toolActivityKey, activityTimestamp, renderActivityTime, turnLifecycle, activityState } = globalThis.AsHubConversationPresentation;

// Presentation only: every original node, result and event listener is retained.
// Explicit lifecycle hooks avoid observing or rescanning streaming log text.
const sessions = new WeakMap();
const records = new WeakMap();
let disclosureId = 0;
const previewLimit = 5;
const technical = (node) => ["tool-group", "thinking-block", "subagent-block", "reasoning-phase"]
  .some((name) => node.classList?.contains(name));

function clearProgress(session) {
  session._turnProgress?.remove();
  session._turnProgress = null;
}

export function resetActivity(session) {
  disposeActivity(session);
  sessions.set(session, { session, current: null, turn: new Set(), waiting: false, requestLabel: null, timestamp: null });
}
export function disposeActivity(session) {
  clearProgress(session);
  const state = sessions.get(session);
  if (state) {
    state.turn.forEach(cancelRefresh);
    state.current = null;
    state.session = null;
  }
  sessions.delete(session);
}

// Capture metadata before handlers can seal or complete an activity block.
export function beginActivityFrame(session, meta) {
  const state = sessions.get(session);
  if (state) state.timestamp = activityTimestamp(meta);
}

const toolLabel = (row) => toolActivityKey({ kind: row?.dataset.kind, name: row?.dataset.toolName });

const setText = (node, value) => { if (node.textContent !== value) node.textContent = value; };

function noteWorkTime(record) {
  const time = record.state.timestamp;
  if (time && (!record.lastWorkAt || time.iso > record.lastWorkAt.iso)) record.lastWorkAt = time;
}

const notableStatuses = ["err", "partial", "cancelled"];
const notableRow = row => notableStatuses.some(status => row.classList.contains(status));
const pendingRow = row => !row.classList.contains("ok") && !notableRow(row);

function refreshPreview(record) {
  if (record.body.hidden) return;
  const calls = Array.from(record.content.querySelectorAll(".activity-call"));
  let preview = null;
  if (!record.showAll && calls.length > previewLimit) {
    // Select useful entries without changing the order of the timeline.
    const buckets = [[], [], [], []];
    for (const call of calls) {
      const row = call.querySelector(".tool-row");
      const rank = notableRow(row) ? 0 : call.querySelector(".diff-path") ? 1
        : record.box.dataset.state !== "settled" && pendingRow(row) ? 2 : 3;
      if (buckets[rank].length < previewLimit) buckets[rank].push(call);
    }
    preview = new Set(buckets.flat().slice(0, previewLimit));
  }
  let hidden = 0;
  for (const call of calls) {
    const hide = preview && !preview.has(call) && !call.contains(document.activeElement)
      && (call.hidden || !call.querySelector(".tool-body.expanded, .diff-block:not(.wrapped), .tool-cmd-expanded"));
    if (call.hidden !== !!hide) call.hidden = !!hide;
    if (hide) hidden++;
  }
  record.more.hidden = calls.length <= previewLimit || (!record.showAll && hidden === 0);
  record.more.setAttribute("aria-expanded", String(record.showAll));
  setText(record.more, t(record.showAll ? "activity.showLess" : "activity.showMore", { n: hidden }));
}

function setDisclosure(record, open) {
  record.body.hidden = !open;
  record.head.setAttribute("aria-expanded", String(open));
}

function cancelRefresh(record) {
  if (record.refreshTimer == null) return;
  clearTimeout(record.refreshTimer);
  record.refreshTimer = null;
}

// Capture every frame even when batching. Once sealed, each result can
// settle the timeline and must refresh with its own frame timestamp.
function refreshWork(record, target = record.box.parentNode, node) {
  noteWorkTime(record);
  if (!record.finished && !record.sealed) {
    if (record.replayTarget && target === record.replayTarget && record.body.hidden) {
      record.refreshTimer ??= setTimeout(() => refresh(record), 0);
      return;
    }
    const { session } = record.state;
    // Keep the initial preview synchronous. Beyond it, don't flash overflow
    // rows before ranking, or hide an existing row the reader is using.
    const appended = node?.classList.contains('activity-call');
    if (record.state.current === record && record.rowCount >= previewLimit && !session.state?.replaying &&
        (appended || node?.parentNode?.classList?.contains('activity-call'))) {
      if (appended && !record.body.hidden && !record.showAll) node.hidden = true;
      record.refreshTimer ??= setTimeout(() => {
        refresh(record);
        if (!record.body.hidden && session.scroll?.stickToBottom) maybeScroll(session);
      }, 16);
      return;
    }
  }
  refresh(record);
  mergeAdjacent(record);
}

function refresh(record) {
  cancelRefresh(record);
  const { box, body, label, changes, count } = record;
  const rows = Array.from(body.querySelectorAll(".tool-row"));
  record.rowCount = rows.length;
  count.hidden = rows.length === 0;
  setText(count, rows.length ? t("activity.steps", { n: rows.length }) : "");
  const failures = body.querySelectorAll('.job-note[data-status="failed"]').length;
  record.failures.hidden = !failures;
  setText(record.failures, failures ? t('activity.failedJobs', { n: failures }) : '');
  const pending = rows.filter(pendingRow);
  const delegated = body.querySelector(".subagent-spinner");
  const thinking = Array.from(body.querySelectorAll(".thinking-block"))
    .some((block) => block.dataset.activityDone !== "1");
  const nextState = activityState({ finished: record.finished, sealed: record.sealed,
    pending: pending.length, thinking, delegated: delegated ? 1 : 0, waiting: record.waiting });
  const running = nextState !== 'settled', waiting = nextState === 'waiting';
  if (nextState !== 'settled') record.settledAt = null;
  else if (box.dataset.state !== 'settled') {
    // A persisted response segment can arrive after a later parallel result.
    const time = record.state.timestamp;
    record.settledAt = time && record.lastWorkAt?.iso > time.iso ? record.lastWorkAt : time;
  }
  renderActivityTime(record.time, record.settledAt);
  box.dataset.state = nextState;
  // Failed attempts and child-task limits are diagnostic details, not the
  // outcome of the reply: the model may recover or use another approach.
  // Only a terminal error from the main agent warrants an outer warning.
  box.dataset.attention = record.finished === "error" ? "true" : "false";
  const key = waiting ? "activity.waiting" : running
    ? delegated ? "activity.delegating" : pending.length ? toolLabel(pending.at(-1)) : record.requestLabel || "activity.thinking"
    : record.finished === "stopped" ? "activity.stopped"
    : record.finished === "error" ? "activity.interrupted"
    : record.finished === "done" ? "activity.done"
    : pending.length || thinking ? "activity.ended" : "activity.done";
  setText(label, t(key));
  // Report only actual returned diffs, never infer successful edits from a tool name.
  const paths = new Set(Array.from(body.querySelectorAll(".diff-path"))
    .map((el) => el.textContent.trim()).filter(Boolean));
  changes.hidden = paths.size === 0;
  changes.textContent = paths.size ? t("activity.files", { n: paths.size }) : "";
  refreshPreview(record);
}

// Combine only adjacent quiet records for the same user message. Moving intact
// nodes preserves listeners, late tool-result ownership and chronological order.
function mergeAdjacent(record) {
  const eligible = r => r && !r.merged && r.finished === "done" && r.box.dataset.state === "settled";
  if (!eligible(record) || !Number.isInteger(record.turnId) || record.turnId < 0) return;
  const merge = (left, right) => {
    if (!eligible(left) || !eligible(right) || left.state !== right.state || left.turnId !== right.turnId ||
        left.replyId !== right.replyId) return false;
    const active = document.activeElement;
    const restore = right.box.contains(active) ? (active === right.head ? left.head : active === right.more ? left.more : active) : null;
    setDisclosure(left, !left.body.hidden || !right.body.hidden);
    left.showAll ||= right.showAll;
    if (right.settledAt && (!left.settledAt || right.settledAt.iso > left.settledAt.iso)) left.settledAt = right.settledAt;
    left.content.append(...right.content.children);
    if (right.compaction) updateCompactionBadge(left);
    right.merged = true;
    right.state.turn.delete(right);
    right.box.remove();
    // Restore focus before recomputing the preview, so it keeps a row the
    // user was interacting with even if that row no longer makes the cut.
    if (restore && restore !== left.more) restore.focus?.({ preventScroll: true });
    refresh(left);
    if (restore === left.more) (left.more.hidden ? left.head : left.more).focus?.({ preventScroll: true });
    return true;
  };
  let previous = records.get(record.box.previousElementSibling);
  while (merge(previous, record)) {
    record = previous;
    previous = records.get(record.box.previousElementSibling);
  }
  while (merge(record, records.get(record.box.nextElementSibling))) { /* drain adjacent records */ }
}

// A replay batch may settle while its predecessor is already mounted.
// Recheck only the new adjacency once both are siblings.
export function mergeActivityAtReplayBoundary(first) {
  const record = records.get(first);
  if (record && records.has(first.previousElementSibling)) mergeAdjacent(record);
}

export function refreshActivity(node) {
  const box = node?.closest?.(".execution-activity");
  const record = box && records.get(box);
  if (record) refreshWork(record, box.parentNode, node);
}

export function setRequestActivity(session, key) {
  const state = sessions.get(session);
  if (!state) return false;
  state.requestLabel = key;
  const record = state.current;
  if (!record || record.finished || record.sealed) return false;
  record.requestLabel = key;
  refresh(record);
  return true;
}

function updateCompactionBadge(record) {
  if (!record.compaction) {
    const icon = document.createElement('span');
    icon.className = 'execution-compaction';
    icon.setAttribute('role', 'img');
    icon.innerHTML = '<svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 6l8-4 8 4-8 4zM2 10l8 4 8-4M2 14l8 4 8-4"/></svg>';
    record.failures.after(icon);
    record.compaction = icon;
  }
  const title = Array.from(record.content.querySelectorAll('.cm-summary'), summary =>
    Array.from(summary.children, item => item.textContent).filter(Boolean).join(' · ')).join('\n');
  record.compaction.title = title;
  record.compaction.setAttribute('aria-label', title);
}

// Called before normal stream insertion. Null means the node joined an
// existing disclosure; otherwise return the node/shell to insert in order.
export function prepareActivityNode(session, node, target) {
  const state = sessions.get(session);
  if (!state) return node;
  // Keep job receipts in the live work phase, never in a preceding reply's
  // anchored thinking summary. Idle notifications remain standalone.
  const phase = state.current;
  const compaction = node.classList?.contains('compaction-marker');
  if ((compaction || node.classList?.contains('job-note')) && phase && !phase.replyAnchor && phase.box.parentNode === target) {
    if (session.toolGroup) session.toolGroup.current = null;
    phase.content.append(node);
    if (compaction) {
      // Token receipts can update this same marker after a replay merge.
      node.onCompactionUpdate = () => {
        const owner = records.get(node.closest('.execution-activity'));
        if (owner) updateCompactionBadge(owner);
      };
      updateCompactionBadge(phase);
    }
    refreshWork(phase, target);
    return null;
  }
  if (!technical(node)) {
    // Thinking dots are a transient idle indicator, not a content boundary.
    if (!node.classList?.contains("thinking") && state.current) {
      state.current.sealed = true;
      refresh(state.current);
      state.current = null;
    }
    return node;
  }
  // The real progress disclosure replaces the initial waiting placeholder.
  // Replay can leave that placeholder BEFORE replies, so sibling CSS cannot
  // reliably hide it after a session switch. Clear its ownership as well.
  if (session.thinking?.el) {
    session.thinking.el.remove();
    session.thinking.el = null;
  }
  // A summary arriving during a reply describes that reply. Keep it before
  // the same text node, without splitting Markdown or duplicating final text.
  const replyAnchor = node.classList?.contains("thinking-block") && session.reply?.current?.parentNode === target
    ? session.reply.current : null;
  let record = state.current;
  // Tools following the reply must not join its earlier summary disclosure.
  if (record?.replyAnchor && record.replyAnchor !== replyAnchor) record = null;
  if (record && record.box.parentNode !== target) record = null;
  let newBox = null;
  if (!record) {
    const box = document.createElement("div");
    box.className = "execution-activity";
    const head = document.createElement("button");
    head.type = "button";
    head.className = "execution-activity-head";
    head.setAttribute("aria-expanded", "false");
    const dot = document.createElement("span");
    dot.className = "execution-activity-dot";
    dot.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.className = "execution-activity-label";
    label.setAttribute("role", "status");
    const changes = document.createElement("span");
    changes.className = "execution-activity-changes";
    const arrow = document.createElement("span");
    arrow.className = "execution-activity-arrow";
    arrow.setAttribute("aria-hidden", "true");
    const count = document.createElement("span");
    count.className = "execution-activity-count";
    const time = document.createElement('time');
    time.className = 'execution-activity-time';
    time.hidden = true;
    const failures = document.createElement('span');
    failures.className = 'execution-activity-failures';
    head.append(dot, label, count, changes, failures, arrow, time);
    const body = document.createElement("div");
    body.className = "execution-activity-body";
    const id = ++disclosureId;
    body.id = `execution-activity-${id}`;
    head.setAttribute("aria-controls", body.id);
    body.hidden = true;
    const content = document.createElement("div");
    content.className = "execution-activity-content";
    content.id = `execution-calls-${id}`;
    const more = document.createElement("button");
    more.type = "button";
    more.className = "execution-activity-more";
    more.hidden = true;
    more.setAttribute("aria-controls", content.id);
    body.append(content, more);
    box.append(head, body);
    record = { box, head, body, content, more, showAll: false, label, changes, count, failures, time, state, turnId: session.state?.currentTurn,
      replayTarget: session.state?.replaying ? session._replayFrag : null, refreshTimer: null,
      settledAt: null, sealed: false, finished: "", waiting: state.waiting, requestLabel: state.requestLabel };
    records.set(box, record);
    record.replyAnchor = replyAnchor;
    state.current = record;
    state.turn.add(record);
    head.addEventListener("click", () => {
      setDisclosure(record, body.hidden);
      refresh(record);
    });
    more.addEventListener("click", () => {
      record.showAll = !record.showAll;
      if (record.refreshTimer != null) refresh(record);
      else refreshPreview(record);
    });
    newBox = box;
  }
  record.content.appendChild(node);
  refreshWork(record, target);
  if (newBox && replyAnchor) { target.insertBefore(newBox, replyAnchor); return null; }
  return newBox;
}

// The journal disclosure owns the single toggle. Keep the original body,
// row listeners and preview so late completions can still update them.
export function embedActivity(box) {
  const record = records.get(box);
  if (!record) return;
  record.head.remove();
  setDisclosure(record, true);
  refresh(record);
}

export function activityEvent(session, name, payload) {
  const state = sessions.get(session);
  if (!state) return;
  const lifecycle = turnLifecycle(name);
  if (name === 'hub:compaction-gap' && (payload?.query || payload?.replyId)) {
    // Saved prose was already mounted. Treat its gap like the original
    // message, never letting a later tool join the preceding reply's group.
    if (session.toolGroup) session.toolGroup.current = null;
    state.current = null;
    for (const record of state.turn) {
      if (record.boundary) continue;
      record.boundary = true;
      record.replyId = payload.replyId;
      record.sealed = true;
      if (record.replyId) session.conversationHistory?.attachActivity(record.replyId, record.box);
      refresh(record);
    }
  } else if (name === 'agent:query' || name === 'agent:response-segment') {
    // Unmatched text owns its own preceding work, not the next saved row.
    for (const record of state.turn) record.boundary = true;
  }
  if (lifecycle?.started || name === 'hub:replay-done') {
    for (const record of state.turn) {
      if (record.refreshTimer != null) refresh(record);
      record.replayTarget = null;
    }
  }
  // Replay may contain a truncated turn. Never count it as fresh activity;
  // only observe subsequent live calls if the host reports a busy turn.
  if (lifecycle || name === 'agent:todo' || name === 'hub:replay-done') clearProgress(session);
  if ((lifecycle?.started && (!session.state.replaying || session._replayWireDone)) ||
      (name === 'hub:replay-done' && session.state.isProcessing)) {
    if (!session._todoBlock || session._todoBlock.classList.contains('settled')) {
      session._turnProgress = createTurnProgress();
    }
  }
  if (lifecycle?.started) {
    if (session.toolGroup) session.toolGroup.current = null;
    state.current = null;
    state.turn.clear();
    state.waiting = false;
    state.requestLabel = null;
    return;
  }
  if (name === "permission:request" || name === "permission:resolved" || name === "permission:request-cleanup") {
    const root = (session.state?.replaying && session._replayFrag) || session.streamEl;
    state.waiting = Array.from(root?.querySelectorAll(".permission-card") ?? [])
      .some((card) => !card.classList.contains("decided"));
    for (const record of state.turn) { record.waiting = state.waiting; refresh(record); }
    return;
  }
  if (!lifecycle) return;
  for (const record of state.turn) {
    // Cleanup emits processing-done after cancellation/errors as well.
    // It ends the turn, but must not overwrite its terminal outcome.
    record.finished = turnLifecycle(name, record.finished).outcome;
    record.waiting = false;
    record.requestLabel = null;
    refresh(record);
  }
  for (const record of state.turn) mergeAdjacent(record);
  if (session.toolGroup) session.toolGroup.current = null;
  state.current = null;
  state.waiting = false;
  state.requestLabel = null;
}

document.addEventListener("langchange", () => {
  for (const box of document.querySelectorAll(".execution-activity")) {
    const record = records.get(box);
    if (record) refresh(record);
  }
});
