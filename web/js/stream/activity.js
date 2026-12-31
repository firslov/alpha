import { t, lang } from "../i18n.js";
import { icon as glyph } from '../icons.js';
import '../conversation-presentation.js';
import { renderToolIcon } from './renderers.js';
import { createTurnProgress } from './auto-progress.js';
import { maybeScroll } from './scroll.js';

const { toolActivityKey, activityTimestamp, renderActivityTime, turnLifecycle, activityState,
  toolCategory, summarizeActivityHeader, formatStepDuration } = globalThis.AsHubConversationPresentation;

// Presentation only: every original node, result and event listener is retained.
// Explicit lifecycle hooks avoid observing or rescanning streaming log text.
const sessions = new WeakMap();
const records = new WeakMap();
// A late summary belongs to the work sealed by this exact reply, not to
// the next live phase (or an unrelated record next to a replay boundary).
const replyRecords = new WeakMap();
let disclosureId = 0;
const previewLimit = 12;
const batchThreshold = 5; // independent of the number of visible calls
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

export function activityFrameTime(session) {
  const stamp = sessions.get(session)?.timestamp;
  // Use only event timestamps: delivery time is not comparable with a recorded start or end.
  return stamp ? Date.parse(stamp.iso) : null;
}

const describe = row => ({ kind: row.dataset.kind, name: row.dataset.toolName });
function toolLabel(row) {
  const tool = describe(row);
  const key = toolActivityKey(tool);
  if (key !== 'activity.working') return key;
  return ({desktop:'activity.desktop', browser:'activity.browser', exec:'activity.executing',
    collab:'activity.delegating', read:'activity.reading', search:'activity.searching', edit:'activity.writing'})[toolCategory(tool)] || key;
}

export function toggleInspector(event) {
  if (event.type === 'keydown' && (event.repeat || event.isComposing || !['Enter',' '].includes(event.key))) return;
  const row = event.target.closest('.tool-row');
  const panel = row?.nextElementSibling;
  if (row?.dataset.inspectable !== '1' || !panel?.classList.contains('step-inspect')) return;
  if (event.type === 'keydown') event.preventDefault();
  panel.dataset.interacted = '1';
  panel.hidden = !panel.hidden;
  row.setAttribute('aria-expanded', String(!panel.hidden));
}

const setText = (node, value) => { if (node.textContent !== value) node.textContent = value; };

function noteWorkTime(record) {
  const time = record.state.timestamp;
  if (time && (!record.lastWorkAt || time.iso > record.lastWorkAt.iso)) record.lastWorkAt = time;
}

const notableStatuses = ["err", "partial", "cancelled"];
const notableRow = row => notableStatuses.some(status => row.classList.contains(status));
const pendingRow = row => !row.classList.contains('recorded') && !row.classList.contains('ok') && !notableRow(row);

function refreshPreview(record) {
  if (record.body.hidden) return;
  const calls = Array.from(record.content.querySelectorAll(".activity-call"));
  record.previewCount = calls.length;
  // Always show a chronological prefix. A replay merge can move a focused
  // control past the cut; expand rather than silently removing its focus.
  if (!record.showAll && calls.some((call,i) => i >= previewLimit && call.contains(document.activeElement))) record.showAll = true;
  let hidden = 0;
  for (const [index,call] of calls.entries()) {
    const hide = !record.showAll && index >= previewLimit;
    if (call.hidden !== !!hide) call.hidden = !!hide;
    if (hide) hidden++;
  }
  record.more.hidden = calls.length <= previewLimit;
  record.more.setAttribute("aria-expanded", String(record.showAll));
  setText(record.more, t(record.showAll ? "activity.showLess" : "activity.showMore", { n: hidden }));
}

function setDisclosure(record, open) {
  record.body.hidden = !open;
  if (record.journal) record.journal.open = open;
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
    // Batch long bursts without flashing overflow rows before the next paint.
    const appended = node?.classList.contains('activity-call');
    if (record.state.current === record && record.rowCount >= batchThreshold && !session.state?.replaying &&
        (appended || node?.parentNode?.classList?.contains('activity-call'))) {
      if (appended && !record.body.hidden && !record.showAll && ++record.previewCount > previewLimit) node.hidden = true;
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
  const pending = rows.filter(pendingRow);
  const returned = rows.length - pending.length;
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
  // A returned workflow or a background child can outlive its launch call.
  // Don't cover the active foreground request with that earlier status.
  const request = running && !waiting && !pending.length && record.requestLabel;
  box.dataset.request = request ? 'true' : 'false';
  const key = waiting ? "activity.waiting" : running
    ? request || (delegated ? "activity.delegating" : pending.length ? toolLabel(pending.at(-1)) : "activity.thinking")
    : record.finished === "stopped" ? "activity.stopped"
    : record.finished === "error" ? "activity.interrupted"
    : record.finished === "done" ? "activity.done"
    : pending.length || thinking ? "activity.ended" : "activity.done";
  // A failed attempt is not a completed action. Only returned diffs provide
  // evidence for a file count; never parse commands or log output as edits.
  const paths = new Set();
  for (const el of body.querySelectorAll('.diff-path')) {
    const owner = el.closest('.activity-call')?.querySelector('.tool-row');
    const path = el.textContent.trim();
    if (path && (!owner || owner.classList.contains('ok'))) paths.add(path);
  }
  changes.hidden = paths.size === 0;
  setText(changes, paths.size ? t('activity.files', { n: paths.size }) : '');
  const blocks = body.querySelectorAll('.subagent-block');
  const stats = { total: rows.length, returned, files: paths.size,
    thinking: !rows.length && !blocks.length && !!body.querySelector('.thinking-block') };
  let icon = stats.thinking ? 'thought' : 'mcp';
  if (!running) {
    for (const row of rows) {
      if (!row.classList.contains('ok')) continue;
      const kind = toolCategory(describe(row));
      stats[kind] = (stats[kind] || 0) + 1;
      if (kind === 'desktop' && row.dataset.app) stats.app ||= row.dataset.app;
    }
    if (blocks.length) {
      // A batch receipt and its children describe the same work. Only fold
      // receipts with a matching child here — replay may omit the children.
      const launches = new Set();
      for (const block of blocks) if (block._launchCallId) launches.add(block._launchCallId);
      let tasks = blocks.length;
      for (const block of blocks) {
        if (block._batchLaunch && launches.has(block.dataset.callId)) tasks--;
        else if (block.classList.contains('subagent-swarm') && block.querySelector('.subagent-block')) tasks--;
      }
      stats.total += tasks;
      stats.collab = tasks + (stats.collab || 0);
    }
    icon = ['desktop','browser','collab','edit','exec','search','read'].find(k => stats[k]) || icon;
  }
  if (record.dot.dataset.kind !== icon) {
    record.dot.dataset.kind = icon;
    record.dot.innerHTML = renderToolIcon(icon);
  }
  const summary = !running && (stats.total || stats.thinking) && key === 'activity.done'
    ? summarizeActivityHeader(stats, lang?.value) : '';
  setText(label, summary || t(key));
  record.returned.hidden = !returned || (!running && record.finished !== 'stopped' && record.finished !== 'error');
  setText(record.returned, record.returned.hidden ? '' : t('activity.returned', {n: returned}));
  const end = running ? record.lastWorkAt : record.settledAt;
  const elapsed = end && record.startedAt ? Date.parse(end.iso) - Date.parse(record.startedAt.iso) : 0;
  record.duration.hidden = elapsed <= 0;
  setText(record.duration, elapsed > 0 ? formatStepDuration(elapsed) : '');
  refreshPreview(record);
}

// Combine only adjacent quiet records for the same user message. Moving intact
// nodes preserves listeners, late tool-result ownership and chronological order.
function mergeAdjacent(record) {
  const eligible = r => r && !r.merged && r.finished === "done" && r.box.dataset.state === "settled";
  if (!eligible(record) || !Number.isInteger(record.turnId) || record.turnId < 0) return;
  const merge = (left, right) => {
    if (!eligible(left) || !eligible(right) || left.state !== right.state || left.turnId !== right.turnId ||
        left.anchorId !== right.anchorId) return false;
    const active = document.activeElement;
    const restore = right.box.contains(active) ? (active === right.head ? left.head : active === right.more ? left.more : active) : null;
    setDisclosure(left, !left.body.hidden || !right.body.hidden);
    left.showAll ||= right.showAll;
    if (right.settledAt && (!left.settledAt || right.settledAt.iso > left.settledAt.iso)) left.settledAt = right.settledAt;
    if (right.startedAt && (!left.startedAt || right.startedAt.iso < left.startedAt.iso)) left.startedAt = right.startedAt;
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
    icon.innerHTML = glyph('layers');
    record.changes.after(icon);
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
  const canJoin = phase && phase.box.parentNode === target;
  // A checkpoint can be the first step after a prose boundary. Open the next
  // disclosure there instead of leaving the marker outside subsequent tools.
  const foldMarker = compaction && (canJoin || state.processing || session.state?.isProcessing);
  if (foldMarker || (canJoin && node.classList?.contains('job-note'))) {
    if (session.toolGroup) session.toolGroup.current = null;
  } else if (!technical(node)) {
    // Thinking dots are a transient idle indicator, not a content boundary.
    if (!node.classList?.contains("thinking") && phase) {
      if (node.classList?.contains('agent-reply')) replyRecords.set(node, phase);
      phase.sealed = true;
      refresh(phase);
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
  let record = canJoin ? phase : null;
  if (replyAnchor) {
    record = replyRecords.get(replyAnchor);
    if (record && (!state.turn.has(record) || record.finished || record.turnId !== session.state?.currentTurn)) record = null;
  }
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
    const returned = document.createElement('span');
    returned.className = 'execution-activity-returned';
    const duration = document.createElement('span');
    duration.className = 'execution-activity-duration';
    head.append(dot, label, count, changes, returned, duration, arrow, time);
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
    content.addEventListener('click', toggleInspector);
    content.addEventListener('keydown', toggleInspector);
    record = { box, head, body, content, more, showAll: false, dot, label, changes, count, returned, duration, time, state,
      startedAt: state.timestamp, turnId: session.state?.currentTurn, after: state.after,
      replayTarget: session.state?.replaying ? session._replayFrag : null, refreshTimer: null,
      settledAt: null, sealed: !!replyAnchor, finished: "", waiting: state.waiting, requestLabel: state.requestLabel };
    records.set(box, record);
    // Prose has already started. A summary without preceding tools settles
    // with its thinking block and must never own subsequent tool calls.
    if (replyAnchor) replyRecords.set(replyAnchor, record);
    else state.current = record;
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
  if (compaction) {
    // A later token receipt can update this marker after a replay merge.
    node.onCompactionUpdate = () => {
      const owner = records.get(node.closest('.execution-activity'));
      if (owner) updateCompactionBadge(owner);
    };
    updateCompactionBadge(record);
  }
  refreshWork(record, target);
  if (newBox && replyAnchor) { target.insertBefore(newBox, replyAnchor); return null; }
  return newBox;
}

// At an unfinished capture boundary the live button must remain in charge:
// status, time, checkpoint badges and future tool events still belong to it.
export function joinActivityTail(box, card, key) {
  const record = records.get(box);
  if (!record || !key?.after || key.after !== record.after || record.anchorId) return false;
  const matches = [...record.content.querySelectorAll('.activity-call > .tool-row, .subagent-block')]
    .filter(row => row.dataset.callId === key.callId);
  if (matches.length !== 1 || matches[0].dataset.toolName !== key.name) return false;
  record.journal = card;
  card.querySelector('summary').hidden = true;
  card.id = `${record.body.id}-journal`;
  record.head.setAttribute('aria-controls', `${record.body.id} ${card.id}`);
  box.append(card);
  setDisclosure(record, card.open || !record.body.hidden);
  refresh(record);
  return true;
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
  if (lifecycle) {
    state.processing = lifecycle.started;
    if (!lifecycle.started) state.after = null;
  }
  if (name === 'hub:compaction-gap' && (payload?.query || payload?.replyId)) {
    state.after = payload.query ? payload.userId : payload.replyId;
    // Saved prose was already mounted. Treat its gap like the original
    // message, never letting a later tool join the preceding reply's group.
    if (session.toolGroup) session.toolGroup.current = null;
    state.current = null;
    for (const record of state.turn) {
      if (record.boundary) continue;
      record.boundary = true;
      record.anchorId = payload.query ? payload.userId : payload.replyId;
      record.sealed = true;
      if (record.anchorId) session.conversationHistory?.attachActivity(record.anchorId, record.box);
      refresh(record);
    }
  } else if (name === 'agent:query' || name === 'agent:response-segment') {
    // Unmatched text owns its own preceding work, not the next saved row.
    state.after = null;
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
    state.waiting = [session._replayFrag, session.streamEl].some(root =>
      Array.from(root?.querySelectorAll(".permission-card") ?? []).some(card => !card.classList.contains("decided")));
    for (const record of state.turn) { record.waiting = state.waiting; refresh(record); }
    return;
  }
  if (!lifecycle) return;
  // Error cards can already have sealed the current disclosure. Only the
  // last phase of this message owns its failure, not earlier work or a
  // previous message before a steering correction.
  let tail;
  for (const record of state.turn) tail = record;
  for (const record of state.turn) {
    const terminal = record === tail && record.turnId === session.state?.currentTurn && !record.finished;
    record.finished = turnLifecycle(terminal ? name : 'agent:processing-done', record.finished).outcome;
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
