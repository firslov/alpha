import { networkPolicy, saveNetworkPolicy, loadNetworkPolicy } from "./network-settings.js";
import { thinkingLabel } from "./thinking-control.js";
import { displayModel } from "./reasoning.js";
import { pickerSnapshot, discoverModels, modelRetryKey } from './model-catalog.js';
import { routingPreferences, saveRouting, taskTypes, recommendRoute } from './project-routing.js';
import { toast } from "./toast.js";
import { projectSessionStatus } from "./project-status.js";
import { allSessions, setSessions } from "./store.js";
import { activeSessionId, spaEnabled, switchTo, closeTab, openTabs, sessions, setSessionKind } from "./session-manager.js";
import { effect, signal } from "../vendor/signals-core.js";
import { t } from "./i18n.js";
import { icon } from './icons.js';
import { cachedQuotaWindows } from "./extensions/codex-quota.js";
import { features } from './extensions/feature-state.js';
import { openResourceDialog } from './extensions/resource-dialog.js';
import { selectProjectProgress, projectWorkflow, isLegacyContinuation } from './extensions/project-progress.js';

let progressSource;

const root = document.getElementById("projects");
export const sidebarProjects = signal([]);
let groups = sidebarProjects.peek(), visible = false, loading = false, error = "", generation = 0;
let dialog = null;
let workspaces = {}, pollTimer = null, polling = false, groupPolling = false, workspacePolling = false, statusGeneration = 0;
let statusReadSeq = 0, groupReadSeq = 0, workspaceReadSeq = 0;
let refreshRead, pollRead, sessionsRead, loaded = false, activitiesCurrent = false;
const initialRouteSession = globalThis.location?.pathname.match(/^\/([0-9a-f]{4,32})\/?$/)?.[1];
let defaultOpen, temporaryOpen, viewRevision = 0, revealRevision = 0, focusRevision = 0;
let appliedGroupPoll = 0;
const projectPinIcon = icon('pin', {size: 'mic'});
const projectCaretIcon = icon('chevron-right', {size: 'mic'});
const projectMoreIcon = icon('more');
const projectDirectoryIcon = icon('folder', {size: 'mic'});
const expansionKey = "ash.project-expanded";
const otherExpansionKey = "ash.project-others-expanded";
const readIds = key => {
  try { const value = JSON.parse(localStorage.getItem(key)); return Array.isArray(value) ? new Set(value) : null; }
  catch { return null; }
};
let explicitOpen = readIds(expansionKey);
const legacyFolded = explicitOpen ? null : readIds("ash.project-folded");
const expandedOthers = readIds(otherExpansionKey) ?? new Set();
const revealedOthers = new Set();
const networkSaving = new Set();
const pinSaving = new Set();
const groupViews = new Map();
let note, retry;
const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text !== undefined) n.textContent = text; return n; };
const button = (text, fn, cls = "project-button") => { const n = el("button", cls, text); n.type = "button"; n.addEventListener("click", fn); return n; };
const chats = () => allSessions.value.filter(s => s.kind === "agent" || s.projectWorker === true);
const projectVersions = new WeakMap();
function compareGroups(next, current) {
  const a = projectVersions.get(next), b = projectVersions.get(current);
  return a && b && a.epoch === b.epoch ? a.revision - b.revision : null;
}
// Compare complete JSON data; keep array order and treat reordered object
// keys conservatively rather than overlooking a field or a nested change.
function sameSnapshot(next, current) {
  if (Object.is(next, current)) return true;
  if (!next || !current || typeof next !== 'object' || typeof current !== 'object' ||
      Array.isArray(next) !== Array.isArray(current)) return false;
  const keys = Object.keys(next), previousKeys = Object.keys(current);
  return keys.length === previousKeys.length && keys.every((key, i) => key === previousKeys[i] && sameSnapshot(next[key], current[key]));
}
function acceptGroups(next, currentRequest, compareContent = false) {
  const order = compareGroups(next, groups) ?? 0;
  // Request order breaks ties and handles unversioned or different-epoch reads.
  if (order < 0 || (order === 0 && !currentRequest)) return false;
  const same = compareContent && sameSnapshot(next, groups);
  const changed = !same || !loaded || !activitiesCurrent;
  // Advance the accepted snapshot and its version even when the rows are equal.
  publishGroups(next, !same);
  return changed ? 'changed' : 'unchanged';
}
function publishGroups(next, notify = true) {
  activitiesCurrent = true;
  groups = next;
  loaded = true;
  if (notify) sidebarProjects.value = next;
}
// A host invalidation retires all sidebar reads together, but a slow read
// must time out independently of the other reads in its generation.
function newSidebarReads() { return { controller: new AbortController(), replacement: null }; }
let sidebarReads = newSidebarReads();
function sidebarReadSignal() {
  return AbortSignal.any([sidebarReads.controller.signal, AbortSignal.timeout(10000)]);
}
// A slow write must not be cancelled by a sidebar refresh. Bound the body read
// too: a timeout is not proof that the host rolled the change back.
const unconfirmedWrite = () => Object.assign(new Error(t('projects.writeUnconfirmed')), { unconfirmed: true });
async function projectWrite(send) {
  const signal = AbortSignal.timeout(120000);
  try { return await send(signal); }
  catch (error) {
    if (!signal.aborted) throw error;
    throw unconfirmedWrite();
  }
}
function request(body, { editor = false } = {}) {
  return body ? projectWrite(signal => projectSnapshot(body, signal, editor)) : projectSnapshot(null, sidebarReadSignal());
}
async function projectSnapshot(body, signal, editor = false) {
  let res, result;
  try {
    res = await fetch("/api/projects", body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal } : { cache: "no-store", signal });
    if (!res.ok) throw new Error(body ? t("projects.saveFailed") : t("projects.loadFailed"));
    result = await res.json();
  } catch (error) {
    // Replaying an old draft after a lost receipt could overwrite a later edit.
    if (editor && (!res || res.ok || res.status >= 500)) throw unconfirmedWrite();
    throw error;
  }
  if (editor && !Array.isArray(result) && (body.action === 'create' || !Array.isArray(result?.projects))) throw unconfirmedWrite();
  const stamp = /^([^:]+):(\d+)$/.exec(res.headers?.get('X-asHub-Project-Version') ?? '');
  if (stamp) projectVersions.set(Array.isArray(result) ? result : result.projects, { epoch: stamp[1], revision: Number(stamp[2]) });
  if (body) document.dispatchEvent(new CustomEvent("ash:sessions-changed"));
  return result;
}
function readProjects({ background = false, followReplacement = true } = {}) {
  const seq = ++generation, pollAtStart = appliedGroupPoll, before = groups, host = sidebarReads;
  const current = () => seq === generation && appliedGroupPoll === pollAtStart;
  loading = !loaded && !background; error = ""; render();
  const read = request().then(result => {
    if (host !== sidebarReads) throw new Error(t("projects.loadFailed"));
    if (acceptGroups(result, current())) error = "";
    return groups;
  }).catch(e => {
    if (host !== sidebarReads) throw e;
    if (!current() || groups !== before) return groups;
    activitiesCurrent = false; // Keep navigation/history, not stale live counts.
    if (!loaded) error = e.message;
    throw e;
  }).finally(() => {
    if (refreshRead === shared) refreshRead = null;
    if (seq === generation) loading = false;
    render();
  });
  // Search needs the current snapshot; a confirmed create only waits for its own read.
  const shared = refreshRead = read.catch(e => {
    if (host.replacement) return host.replacement;
    throw e;
  });
  if (followReplacement) return shared;
  void shared.catch(() => {});
  return read;
}
function refresh(options) { return readProjects(options).catch(() => groups); }
// Search can read while Projects is hidden. Preserve the accepted snapshot on
// failure, but reject the call so its caller can distinguish offline from empty.
export function loadSidebarProjects() { return refreshRead || pollRead || readProjects({ background: loaded }); }
// A versioned write must not invalidate an in-flight read: that read may
// already contain a later commit from another window.
async function applyProjectWrite(next, previousGroups = groups, seq = generation) {
  const order = compareGroups(next, groups);
  if (order !== null) {
    if (order >= 0) { publishGroups(next); loading = false; error = ""; }
  } else if (projectVersions.has(next) && projectVersions.has(groups)) {
    // Across Hub restarts neither revision counter orders the two snapshots.
    await refresh({ background: true });
    return projectVersions.get(next).epoch === projectVersions.get(groups)?.epoch;
  } else if (groups === previousGroups && seq === generation) {
    ++generation; // Legacy responses have no revision to compare against older reads.
    publishGroups(next); loading = false; error = "";
  } else {
    if (seq === generation && JSON.stringify(groups) === JSON.stringify(previousGroups)) publishGroups(next);
    await refresh({ background: true });
  }
  return true;
}
export function showProjects(show) {
  if (!root) return;
  root.hidden = !show;
  const changed = visible !== show; visible = show;
  if (!changed) return;
  ++viewRevision;
  if (show) {
    render();
    void loadSidebarProjects().catch(() => {});
    void pollStatus({ groups: false });
    pollTimer = setInterval(pollStatus, 5000);
  } else {
    for (const menu of root.querySelectorAll(".project-menu:popover-open")) menu.hidePopover();
    temporaryOpen = null;
    revealedOthers.clear();
    clearInterval(pollTimer); pollTimer = null;
  }
}
function projectMenu(invoke) {
  const trigger = button("", () => {
    if (panel.matches(":popover-open")) { panel.hidePopover(); return; }
    panel.showPopover({ source: trigger });
    const box = trigger.getBoundingClientRect(), menu = panel.getBoundingClientRect();
    panel.style.left = Math.max(8, Math.min(box.right - menu.width, innerWidth - menu.width - 8)) + "px";
    panel.style.top = (box.bottom + menu.height + 8 <= innerHeight ? box.bottom : Math.max(8, box.top - menu.height)) + "px";
    [...panel.querySelectorAll("button")].find(item => !item.disabled)?.focus();
  }, "project-more");
  trigger.innerHTML = projectMoreIcon;
  const panel = el("div", "project-menu");
  panel.setAttribute("popover", "auto");
  panel.setAttribute("data-sidebar-action-menu", "");
  trigger.setAttribute("aria-expanded", "false");
  panel.addEventListener("toggle", () => setAttr(trigger, "aria-expanded", String(panel.matches(":popover-open"))));
  panel.addEventListener("keydown", ev => {
    if (ev.key !== "Escape" || !panel.matches(":popover-open")) return;
    ev.preventDefault(); ev.stopPropagation();
    panel.hidePopover(); trigger.focus({ preventScroll: true });
  });
  const item = (symbol, cls, action) => {
    const btn = button('', () => {
      if (panel.matches(":popover-open")) { panel.hidePopover(); trigger.focus({ preventScroll: true }); }
      return action(invoke());
    }, cls);
    btn.innerHTML = icon(symbol);
    const label = el('span');
    btn.append(label);
    panel.append(btn);
    return btn;
  };
  return { trigger, panel, item };
}
function setText(node, text) { if (node.textContent !== text) node.textContent = text; }
function setAttr(node, key, value) { if (node.getAttribute(key) !== value) node.setAttribute(key, value); }
function setClass(node, value) { if (node.className !== value) node.className = value; }
function setHidden(node, value) { if (node.hidden !== value) node.hidden = value; }
function setDisabled(node, value) { if (node.disabled !== value) node.disabled = value; }
function setTitle(node, value) { if (node.title !== value) node.title = value; }

// Keep unchanged nodes in place, even when inserting/reordering other keys.
function arrange(parent, nodes, first = parent.firstChild) {
  let cursor = first;
  for (const node of nodes) {
    if (node !== cursor) parent.insertBefore(node, cursor);
    cursor = node.nextSibling;
  }
  while (cursor) { const next = cursor.nextSibling; cursor.remove(); cursor = next; }
}
function normallyOpen(id) { return explicitOpen ? explicitOpen.has(id) : legacyFolded ? !legacyFolded.has(id) : id === defaultOpen; }
function isOpen(id) { return id === temporaryOpen || normallyOpen(id); }
function toggleProject(id) {
  const open = isOpen(id);
  if (!explicitOpen) explicitOpen = new Set(groups.filter(p => normallyOpen(p.id)).map(p => p.id));
  if (id === temporaryOpen) temporaryOpen = null;
  if (open) { explicitOpen.delete(id); revealedOthers.delete(id); } else explicitOpen.add(id);
  try { localStorage.setItem(expansionKey, JSON.stringify([...explicitOpen])); } catch {}
  render();
}
function othersOpen(id) { return expandedOthers.has(id) || revealedOthers.has(id); }
function toggleOthers(id) {
  if (othersOpen(id)) { expandedOthers.delete(id); revealedOthers.delete(id); }
  else expandedOthers.add(id);
  try { localStorage.setItem(otherExpansionKey, JSON.stringify([...expandedOthers])); } catch {}
  render();
}
let workflowDialog;
function showWorkflows(project) {
  if (!progressSource || workflowDialog) return;
  const {feature, resourceId} = progressSource;
  workflowDialog = openResourceDialog(feature, resourceId, `${t('projects.workflows')} · ${project.name}`, () => {
    workflowDialog = undefined;
    void loadSidebarProjects().catch(() => {});
  }, { projectId:project.id, keyedView:true, initialView:'quick-current-0' });
  workflowDialog.classList.add('project-flow-dialog');
}
function buildGroup(p) {
  const block = el("section", "project-group"), heading = el("div", "project-heading");
  const toggle = button("", () => toggleProject(p.id), "project-toggle");
  toggle.dataset.projectId = p.id;
  const caret = el("span", "project-caret"), name = el("span", "project-name"), count = el("span", "project-count"), summary = el("span", "project-summary");
  caret.innerHTML = projectCaretIcon;
  summary.setAttribute("aria-hidden", "true");
  const labels = el('div', 'project-labels'), flow = button('', () => showWorkflows(view.p), 'project-workflow-icon');
  flow.setAttribute('aria-haspopup', 'dialog');
  flow.hidden = true;
  toggle.append(caret, name);
  labels.append(toggle, flow, count, summary);
  const view = { block, toggle, name, count, flow, summary, p, members: new Map() };
  view.manage = button('', () => edit(view.p), 'project-more');
  view.manage.innerHTML = projectMoreIcon;
  view.manage.setAttribute('aria-haspopup', 'dialog');
  heading.append(labels, view.manage); block.append(heading);
  view.details = el("div", "project-details");
  view.path = el("div", "project-directory");
  view.path.innerHTML = projectDirectoryIcon;
  view.pathLabel = el("span", "project-directory-label");
  view.path.append(view.pathLabel);
  view.activity = el("div");
  view.list = el("div", "project-members");
  view.otherList = el("div", "project-other-list");
  view.otherList.id = `project-others-${p.id}`;
  view.otherToggle = button("", () => toggleOthers(p.id), "project-other-toggle");
  view.otherToggle.setAttribute("aria-controls", view.otherList.id);
  const otherHead = el("span", "project-other-head"), otherCaret = el("span", "project-other-caret");
  view.otherLabel = el("span", "project-other-label");
  view.otherCount = el("span", "project-other-count");
  const otherStatus = el("span", "project-other-status");
  otherCaret.innerHTML = projectCaretIcon;
  otherStatus.setAttribute("aria-hidden", "true");
  view.otherStatus = otherStatus;
  view.otherMetrics = new Map(["attention", "running", "queued", "unread"].map(key =>
    [key, el("span", `project-other-metric ${key}`)]));
  otherStatus.append(...view.otherMetrics.values());
  otherHead.append(otherCaret, view.otherLabel, view.otherCount);
  view.otherToggle.append(otherHead, otherStatus);
  view.empty = button("", () => edit(view.p), "project-empty");
  view.details.append(view.path, view.activity, view.empty, view.list); block.append(view.details);
  return view;
}
function setMenuLabel(menu, label) { setAttr(menu.trigger, "aria-label", label); setTitle(menu.trigger, label); }
function buildMember(view, s) {
  const row = el("div", "project-chat-row"), link = el("a", "project-chat");
  link.href = `/${s.instanceId}/`;
  link.addEventListener("click", ev => {
    if (!ev.ctrlKey && !ev.metaKey && !ev.shiftKey && !ev.altKey && spaEnabled()) { ev.preventDefault(); switchTo(s.instanceId); }
  });
  const dot = el("span", "project-chat-dot"), name = el("span", "project-chat-name"), marker = el("span", "project-pin-mark");
  marker.innerHTML = projectPinIcon;
  dot.setAttribute("aria-hidden", "true");
  link.append(dot, name, marker);
  const member = { row, link, dot, name, marker, s };
  const menu = member.menu = projectMenu(() => member.s);
  menu.panel.className += " project-chat-actions p-popover";
  const summary = el('div', 'p-popover-head');
  member.location = el("small", "project-chat-location");
  member.directory = el("small", "project-chat-directory");
  member.statusText = el("small", "project-chat-status");
  summary.append(member.location, member.statusText, member.directory);
  menu.panel.append(summary);
  member.rename = menu.item('edit', 'project-chat-action', renameProjectChat);
  member.pin = menu.item('pin', 'project-chat-action project-chat-pin', async current => {
    const id = current.instanceId;
    if (pinSaving.has(id)) return;
    pinSaving.add(id); setDisabled(member.pin, true);
    const previousGroups = groups, seq = generation;
    try {
      const confirmed = await request({ action: "pin", id: view.p.id, sessionId: id, pinned: !member.pinned });
      await applyProjectWrite(confirmed, previousGroups, seq);
    } catch (e) { toast(t("projects.saveFailed"), { type: "error", detail: String(e) }); }
    finally { pinSaving.delete(id); setDisabled(member.pin, false); render(); }
  });
  member.proxy = menu.item('proxy', 'project-chat-action project-chat-proxy', current => void changeProxy(current.instanceId));
  member.proxy.addEventListener("contextmenu", e => { e.preventDefault(); void changeProxy(member.s.instanceId, true); });
  member.inherit = menu.item('restore', 'project-chat-action', current => void changeProxy(current.instanceId, true));
  menu.panel.append(el('hr', 'p-popover-sep'));
  member.remove = menu.item('trash', 'project-chat-delete', current => void deleteProjectChat(current, view.p));
  row.append(link, menu.trigger, menu.panel);
  return member;
}
function updateMember(v, s, primaryCwd, pinned, policy, active, shared) {
  v.s = s; v.pinned = pinned;
  const title = s.title || t("untitled"), status = projectSessionStatus(s);
  const worker = s.projectWorker === true;
  const vpn = !worker && policy ? (policy.sessions[s.instanceId] ?? policy.proxyEnabled) : null;
  const labels = [status !== "idle" ? t("projects.status." + status) : "", s.queuedCount > 0 && status !== "queued" ? t("projects.queueCount", { n: s.queuedCount }) : "", shared ? t("projects.sharedWorkspace") : ""].filter(Boolean);
  setText(v.name, title); setHidden(v.marker, !pinned); setClass(v.dot, "project-chat-dot " + status);
  setClass(v.link, "project-chat" + (active === s.instanceId ? " current" : ""));
  setAttr(v.link, "aria-current", active === s.instanceId ? "page" : "false");
  setAttr(v.link, "aria-label", [title, ...labels].join(" · "));
  setTitle(v.link, [title, s.cwd, ...labels, shared ? t("projects.sharedWorkspaceHint") : ""].filter(Boolean).join("\n"));
  setMenuLabel(v.menu, t("projects.chatActions") + ": " + title);
  const location = worker ? t("project.worker.title") : [s.model || t("projects.defaultModel"), thinkingLabel(s.thinkingLevel || "default"), vpn === null ? "" : t(vpn ? "network.on" : "network.off")].filter(Boolean).join(" · ");
  setText(v.location, location); setTitle(v.location, location);
  const external = !!s.cwd && (s.projectExternal ?? (!!primaryCwd && s.cwd !== primaryCwd));
  setHidden(v.directory, !external); setText(v.directory, external ? t("projects.otherDirectory") + " · " + (s.cwd.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) || s.cwd) : "");
  setTitle(v.directory, external ? s.cwd : "");
  setText(v.statusText, labels.join(" · ")); setHidden(v.statusText, !labels.length); setClass(v.statusText, "project-chat-status " + status);
  setText(v.rename.lastChild, t("network.rename")); setText(v.pin.lastChild, t(pinned ? "unpin" : "pin"));
  setAttr(v.pin, "aria-pressed", String(pinned)); setDisabled(v.pin, pinSaving.has(s.instanceId));
  setText(v.proxy.lastChild, t(vpn ? "network.on" : "network.off")); setTitle(v.proxy, t("network.tabHint"));
  setAttr(v.proxy, "aria-pressed", String(!!vpn)); setDisabled(v.proxy, worker || !policy || networkSaving.has(s.instanceId));
  setText(v.inherit.lastChild, t("network.reset")); setDisabled(v.inherit, worker || !policy || networkSaving.has(s.instanceId));
  setHidden(v.proxy, worker); setHidden(v.inherit, worker);
  setText(v.remove.lastChild, t("projects.removeChat"));
}
function firstCrossing(nodes, y, end = nodes.length) {
  let lo = 0, hi = end;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (nodes[mid].getBoundingClientRect().bottom <= y) lo = mid + 1; else hi = mid;
  }
  return lo < end ? nodes[lo] : null;
}
function visibleAnchor() {
  if (!root.scrollTop || !root.getBoundingClientRect) return null;
  const top = root.getBoundingClientRect().top;
  const block = firstCrossing(Array.from(root.children).slice(1), top);
  if (!block) return null;
  const view = groupViews.get(block.dataset.projectGroup);
  const list = view?.list;
  let node = block;
  if (list?.parentNode.hidden === false && list.getBoundingClientRect().top < top) {
    const hiddenTail = view.otherList.parentNode === list && view.otherList.hidden;
    node = firstCrossing(list.children, top, list.children.length - Number(hiddenTail)) || block;
    if (node === view.otherList) node = firstCrossing(node.children, top) || view.otherToggle;
  }
  return { node, top: node.getBoundingClientRect().top };
}
function emptyActivity() {
  return { attention: 0, failed: 0, running: 0, queued: 0, unread: 0 };
}
function countActivity(activity, s, status) {
  if (status === "approval" || status === "failed") ++activity.attention;
  if (status === "failed") ++activity.failed;
  if (status === "running") ++activity.running;
  // Queue and unread can coexist with an active turn. Count conversations, not turns.
  if (s.queuedCount > 0) ++activity.queued;
  if (s.hasUnread) ++activity.unread;
}
function describeActivity({ attention, running, queued, unread }) {
  const counts = {
    attention: attention ? t("projects.attentionCount", { n: attention }) : "",
    running: running ? t("projects.runningCount", { n: running }) : "",
    queued: queued ? t("projects.queuedChats", { n: queued }) : "",
    unread: unread ? t("projects.unreadCount", { n: unread }) : "",
  };
  return { counts, summary: Object.values(counts).filter(Boolean).join(" · ") };
}
function renderOtherSummary(v, n, activity, current, expanded) {
  const { counts, summary } = describeActivity(activity);
  const label = t("projects.otherChats");
  setText(v.otherLabel, label);
  setText(v.otherCount, String(n));
  setAttr(v.otherToggle, "aria-expanded", String(expanded));
  setClass(v.otherToggle, "project-other-toggle" + (current ? " contains-current" : ""));
  setHidden(v.otherStatus, expanded || !summary);
  const detail = [summary || t("projects.quiet"), current ? t("projects.currentInOthers") : ""].filter(Boolean).join(" · ");
  setAttr(v.otherToggle, "aria-label", `${label} · ${n} · ${detail}`);
  setTitle(v.otherToggle, detail);
  for (const [key, node] of v.otherMetrics) {
    const text = counts[key];
    setHidden(node, !text);
    setText(node, text);
  }
}
function render() {
  if (!root || !visible) return;
  const active = activeSessionId.value;
  if (loaded && defaultOpen === undefined) defaultOpen = groups.find(p => p.sessionIds.includes(active || initialRouteSession))?.id ?? null;
  if (!note) {
    note = el("div", "project-notice"); note.append(el("p", "project-note"));
    retry = button("", () => void loadSidebarProjects().catch(() => {})); note.append(retry);
    root.append(note);
  }
  const focus = root.contains(document.activeElement) ? document.activeElement : null;
  let focusFallback;
  const anchor = visibleAnchor();
  setHidden(note, !!groups.length || (!loading && !error && !loaded));
  setText(note.firstChild, error || t(loading ? "projects.loading" : "projects.empty"));
  setHidden(retry, !error); setText(retry, t("projects.retry"));
  const ordered = new Map(), activeRoots = new Map();
  const list = chats();
  for (const [idx, s] of list.entries()) {
    ordered.set(s.instanceId, { s, idx });
    if (s.isProcessing && s.cwd) {
      const key = workspaces[s.cwd]?.root || s.cwd;
      activeRoots.set(key, (activeRoots.get(key) || 0) + 1);
    }
  }
  const policy = networkPolicy.value, next = [];
  for (const p of groups) {
    let v = groupViews.get(p.id);
    if (!v) { v = buildGroup(p); v.block.dataset.projectGroup = p.id; groupViews.set(p.id, v); }
    v.p = p; next.push(v.block);
    const pins = new Map((p.pinnedSessionIds ?? []).map((id, index) => [id, index]));
    const members = [...new Set(p.sessionIds)].map(id => ordered.get(id)).filter(Boolean);
    const open = isOpen(p.id);
    setAttr(v.toggle, "aria-expanded", String(open));
    setText(v.name, p.name); setTitle(v.name, p.name); setText(v.count, String(members.length));
    setAttr(v.toggle, "aria-current", active && p.sessionIds.includes(active) ? "true" : "false");
    const total = emptyActivity(), others = open && pins.size ? emptyActivity() : null;
    for (const { s } of members) {
      const status = projectSessionStatus(s);
      countActivity(total, s, status);
      if (others && !pins.has(s.instanceId)) countActivity(others, s, status);
    }
    const { failed, attention, running, unread } = total;
    const { summary } = describeActivity(total);
    setClass(v.summary, "project-summary " + (failed ? "failed" : attention ? "attention" : running ? "running" : unread ? "unread" : "queued"));
    setHidden(v.summary, !summary); setText(v.summary, failed ? "×" : attention ? "!" : ""); setTitle(v.summary, summary);
    const flow = activitiesCurrent && projectWorkflow(p, progressSource);
    const flowTitle = flow ? flow.map(h => [t(`projects.flow.${h.state}`), h.label].filter(Boolean).join('\n')).join('\n') : '';
    if (flow && !v.flow.firstChild) v.flow.innerHTML = icon('workflow', { size: 'mic' });
    setClass(v.flow, flow ? `project-workflow-icon ${flow[0].state}` : 'project-workflow-icon');
    setHidden(v.flow, !flow); setTitle(v.flow, flow ? `${t('projects.workflows')} · ${p.name}\n${flowTitle}` : '');
    setAttr(v.flow, 'aria-label', v.flow.title);
    if (!flow && focus === v.flow) focusFallback = v.toggle;
    setAttr(v.toggle, "aria-label", [p.name, members.length, summary, flowTitle].filter(s => s !== "").join(" · "));
    setHidden(v.details, !open); setHidden(v.manage, !open);
    const manageLabel = `${t('projects.manage')}: ${p.name}`;
    setAttr(v.manage, 'aria-label', manageLabel); setTitle(v.manage, manageLabel);
    if (!open && focus === v.manage) focusFallback = v.toggle;
    const memberIds = new Set(members.map(({ s }) => s.instanceId));
    for (const [id, row] of v.members) if (!memberIds.has(id)) {
      if (focus && row.row.contains(focus)) focusFallback = open && v.otherList.contains(focus) ? v.otherToggle : v.toggle;
      row.row.remove(); v.members.delete(id);
    }
    if (!open) { v.details.remove(); continue; }
    if (v.details.parentNode !== v.block) v.block.append(v.details);
    const branch = p.cwd && workspaces[p.cwd]?.branch;
    const directory = p.cwd && (p.cwd.split(/[\\/]+/).filter(Boolean).at(-1) || p.cwd);
    setText(v.pathLabel, [directory, branch].filter(Boolean).join(" · "));
    setTitle(v.path, [p.cwd, branch].filter(Boolean).join(" · "));
    setHidden(v.path, !p.cwd);
    const activities = (activitiesCurrent ? p.activities ?? [] : []).filter(a => a?.progress === undefined && !isLegacyContinuation(a)).map(a => a?.label).filter(Boolean);
    const activityText = activities.join(" · "); setText(v.activity, activityText); setTitle(v.activity, activities.join("\n"));
    setClass(v.activity, "project-activity"); setHidden(v.activity, !activityText);
    setHidden(v.empty, !!members.length); setText(v.empty, t("projects.add"));
    members.sort((a, b) => (pins.get(a.s.instanceId) ?? pins.size) - (pins.get(b.s.instanceId) ?? pins.size) || a.idx - b.idx);
    const pinnedRows = [], otherRows = [], expanded = othersOpen(p.id);
    for (const { s } of members) {
      let row = v.members.get(s.instanceId);
      if (!row) { row = buildMember(v, s); v.members.set(s.instanceId, row); }
      const pinned = pins.has(s.instanceId);
      (pinned ? pinnedRows : otherRows).push(row.row);
      // Live pins sort first. Keep folded links keyed for search, but defer
      // their labels, status and menu updates until the synchronous expand.
      if (!pinned && pinnedRows.length && !expanded) continue;
      updateMember(row, s, p.cwd, pinned, policy, active,
        !!s.isProcessing && !!s.cwd && activeRoots.get(workspaces[s.cwd]?.root || s.cwd) > 1);
    }
    if (pinnedRows.length && otherRows.length) {
      arrange(v.otherList, otherRows);
      if (!expanded) {
        if (focus && v.otherList.contains(focus)) focusFallback = v.otherToggle;
        if (!v.otherList.hidden) for (const menu of v.otherList.querySelectorAll(".project-menu:popover-open")) menu.hidePopover();
      }
      setHidden(v.otherList, !expanded);
      const activeRow = v.members.get(active)?.row;
      renderOtherSummary(v, otherRows.length, others, !expanded && activeRow?.parentNode === v.otherList, expanded);
      arrange(v.list, [...pinnedRows, v.otherToggle, v.otherList]);
    } else {
      if (focus === v.otherToggle || focusFallback === v.otherToggle) focusFallback = v.members.get(active)?.link || v.toggle;
      arrange(v.list, [...pinnedRows, ...otherRows]);
    }
  }
  const projectIds = new Set(groups.map(p => p.id));
  for (const [id, { block }] of groupViews) if (!projectIds.has(id)) {
    if (focus && block.contains(focus)) {
      // Keep the same slot (after the notice), or the preceding heading at the end.
      const slot = Array.from(root.children).indexOf(block) - 1;
      const target = groups[Math.min(slot, groups.length - 1)];
      focusFallback = target ? groupViews.get(target.id).toggle : document.getElementById('project-create');
    }
    block.remove(); groupViews.delete(id); revealedOthers.delete(id);
  }
  arrange(root, next, note.nextSibling);
  if (focusFallback) focusFallback.focus({ preventScroll: true });
  else if (focus?.isConnected && document.activeElement !== focus && !focus.closest("[hidden]")) focus.focus({ preventScroll: true });
  if (anchor?.node.isConnected && !anchor.node.closest("[hidden]")) {
    const offset = anchor.node.getBoundingClientRect().top - anchor.top;
    if (offset) root.scrollTop += offset;
  }
}
export function revealSidebarProject(projectId, sessionId = null) {
  if (!visible) return false;
  const revision = viewRevision, intent = ++revealRevision;
  const fallback = document.activeElement, focusAtSelection = focusRevision;
  const reveal = node => {
    node.scrollIntoView({ block: "nearest" });
    node.focus({ preventScroll: true });
    return true;
  };
  const find = () => {
    const group = groupViews.get(projectId);
    if (!group) return false;
    if (sessionId === null) return reveal(group.toggle);
    if (!group.p.sessionIds.includes(sessionId) || !chats().some(s => s.instanceId === sessionId)) return false;
    if (!isOpen(projectId)) { temporaryOpen = projectId; render(); }
    const row = group.members.get(sessionId);
    if (!row) return false;
    if (row.row.parentNode === group.otherList && group.otherList.hidden) {
      revealedOthers.add(projectId);
      render();
    }
    return reveal(row.link);
  };
  if (find()) return true;
  const pending = [refreshRead, pollRead, sessionsRead].filter(Boolean);
  return pending.length ? Promise.allSettled(pending).then(() => visible && revision === viewRevision && intent === revealRevision &&
    fallback === document.activeElement && focusAtSelection === focusRevision && find()) : false;
}
async function changeProxy(id, inherit = false) {
  const policy = networkPolicy.peek(); if (!policy || networkSaving.has(id)) return;
  networkSaving.add(id); render();
  try { await saveNetworkPolicy(inherit ? null : !(policy.sessions[id] ?? policy.proxyEnabled), id); }
  catch (e) { toast(t('network.failed'), { type: 'error', detail: String(e) }); }
  finally { networkSaving.delete(id); render(); }
}
function renameProjectChat(session) {
  const view = projectDialog(t('network.rename')); if (!view) return;
  const field = el('label', 'project-field', t('projects.chatTitle'));
  const input = el('input', 'p-input'); input.value = session.title || ''; input.maxLength = 100; field.append(input);
  const error = el('p', 'project-error'); error.setAttribute('role', 'alert');
  let busy = false;
  const save = button(t('projects.save'), async () => {
    if (busy || !input.value.trim()) return;
    busy = true; input.disabled = save.disabled = view.close.disabled = true; error.textContent = '';
    try {
      await projectWrite(signal => projectApi('/' + session.instanceId + '/title', { title: input.value.trim() }, signal));
      ++statusGeneration;
      setSessions(allSessions.value.map(s => s.instanceId === session.instanceId ? { ...s, title: input.value.trim() } : s));
      document.dispatchEvent(new Event('sse:title')); view.node.close();
    } catch (e) { error.textContent = e.message; }
    finally { busy = false; input.disabled = save.disabled = view.close.disabled = false; }
  }, 'project-button primary');
  input.addEventListener('keydown', e => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); save.click(); } });
  view.node.addEventListener('cancel', e => { if (busy) e.preventDefault(); });
  view.content.append(field, error, save); input.focus(); input.select();
}
async function projectApi(route, body, signal, method = 'POST') {
  const creating = route === '/api/projects/session';
  let res, data;
  try {
    res = await fetch(route, body ? { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal } : { cache: "no-store", signal });
    data = await res.json();
  } catch (error) {
    // Even a failed setup may have created a member. Without the response we
    // can't distinguish a rejection from a retained session; never resubmit.
    if (creating) throw unconfirmedWrite();
    if (!res || res.ok) throw error;
    signal?.throwIfAborted();
  }
  const instanceId = typeof data?.instanceId === 'string' && /^[0-9a-f]{4,32}$/i.test(data.instanceId) ? data.instanceId : undefined;
  if (creating && !instanceId && (res.ok || res.status >= 500 || data?.instanceId != null || typeof data?.error !== 'string' || !data.error.trim())) {
    throw unconfirmedWrite();
  }
  if (!res.ok) {
    let message = data?.error || t("projects.loadFailed");
    if (data?.workspace) message += "\n" + data.workspace.root;
    const kind = instanceId && typeof data.kind === 'string' ? data.kind : undefined;
    throw Object.assign(new Error(message), { instanceId, kind, status: res.status });
  }
  return data;
}
async function pollStatus(options) {
  if (!visible || document.hidden) return;
  // Plugins and other clients can change project membership without a local
  // management action. Refresh that snapshot too, without flashing a loader or
  // letting a slow request hold up conversation status updates.
  if (options?.groups !== false && !loading && (!groupPolling || options?.force)) {
    groupPolling = true;
    const seq = generation, before = groups, read = ++groupReadSeq, host = sidebarReads;
    const pending = request().then(result => {
      if (host.replacement) return host.replacement;
      const accepted = read === groupReadSeq && acceptGroups(result, seq === generation, true);
      if (accepted) {
        ++appliedGroupPoll;
        const redraw = accepted === 'changed' || !!error;
        error = "";
        if (redraw) render();
      }
      return groups;
    }).catch(e => {
      if (host.replacement) return host.replacement;
      if (read === groupReadSeq && seq === generation && before === groups && activitiesCurrent) { activitiesCurrent = false; render(); }
      throw e;
    }).finally(() => {
      if (pollRead === pending) pollRead = null;
      if (read === groupReadSeq) groupPolling = false;
    });
    pollRead = pending;
    void pending.catch(() => {});
  }
  // Git discovery may be slow on network drives; never hold up task status.
  if (!workspacePolling || options?.force) {
    workspacePolling = true;
    const read = ++workspaceReadSeq;
    void projectApi('/api/projects/workspaces', undefined, sidebarReadSignal()).then(locations => {
      if (visible && read === workspaceReadSeq && !sameSnapshot(locations, workspaces)) { workspaces = locations; render(); }
    }).catch(() => {}).finally(() => { if (read === workspaceReadSeq) workspacePolling = false; });
  }
  if (polling && !options?.force) return;
  polling = true;
  const seq = statusGeneration, read = ++statusReadSeq, inventory = allSessions.peek();
  const pending = projectApi('/sessions', undefined, sidebarReadSignal()).then(sessions => {
    // A sidebar refresh can publish a new inventory without a host invalidation.
    if (visible && seq === statusGeneration && read === statusReadSeq && inventory === allSessions.peek() && !sameSnapshot(sessions, inventory)) {
      setSessions(sessions);
      document.dispatchEvent(new CustomEvent('ash:project-sessions-refreshed', { detail: sessions }));
    }
  }).catch(() => { /* Keep the last successful view during a brief disconnect. */ }).finally(() => {
    if (sessionsRead === pending) sessionsRead = null;
    if (read === statusReadSeq) polling = false;
  });
  return sessionsRead = pending;
}
function projectDialog(title) {
  const opener = document.activeElement;
  if (dialog) return null;
  const node = el('dialog', 'project-dialog');
  dialog = node;
  const content = el('div', 'project-form');
  const head = el('div', 'project-dialog-head');
  const heading = el('h2', '', title); heading.id = 'project-action-title';
  node.setAttribute('aria-labelledby', heading.id);
  const close = button('×', () => node.close(), 'project-manage'); close.setAttribute('aria-label', t('projects.cancel'));
  head.append(heading, close);
  content.append(head); node.append(content);
  node.addEventListener('keydown', ev => ev.stopPropagation());
  node.addEventListener('close', () => {
    node.remove();
    if (dialog === node) dialog = null;
    if (opener?.isConnected) opener.focus();
    else document.getElementById('project-create')?.focus();
  });
  document.body.append(node); node.showModal(); close.focus();
  return { node, content, close };
}
function deleteProjectChat(session, project) {
  const view = projectDialog(t('projects.removeChat')); if (!view) return;
  view.content.append(el('p', 'project-note', session.title || t('untitled')));
  const choices = el('div', 'project-removal-options');
  const descriptions = { keep: 'projects.moveToSessionsHint', archive: 'projects.archiveChatHint', delete: 'projects.deleteChatHint' };
  const labels = { keep: 'projects.moveToSessions', archive: 'projects.archiveChat', delete: 'projects.deletePermanently' };
  let mode = 'keep', busy = false, archived = false;
  const inputs = [];
  const error = el('p', 'project-error'); error.setAttribute('role', 'alert');
  for (const value of ['keep', 'archive', 'delete']) {
    const label = el('label', 'project-removal-option');
    const radio = el('input'); radio.type = 'radio'; radio.name = 'project-chat-removal'; radio.value = value; radio.checked = mode === value;
    const text = el('span', 'project-option-body'); text.append(el('span', '', t(labels[value])), el('small', '', t(descriptions[value])));
    radio.addEventListener('change', () => { if (radio.checked) { mode = value; confirm.textContent = t(labels[mode]); confirm.classList.toggle('danger', mode === 'delete'); } });
    inputs.push(radio); label.append(radio, text); choices.append(label);
  }
  const detach = async () => {
    // Archiving may already have succeeded before a connection failure. Retry
    // only the membership update, and accept an already-removed project/member.
    const current = await projectApi('/api/projects', null, AbortSignal.timeout(10000));
    if (current.some(p => p.id === project.id && p.sessionIds.includes(session.instanceId)))
      await request({ action: 'members', id: project.id, remove: [session.instanceId] });
  };
  const confirm = button(t(labels.keep), async () => {
    if (confirm.disabled) return;
    busy = true; confirm.disabled = view.close.disabled = true; inputs.forEach(n => n.disabled = true); error.textContent = '';
    let unconfirmed = false;
    try {
      if (mode === 'keep') await detach();
      else if (mode === 'archive') {
        if (!archived) { await projectWrite(signal => projectApi('/api/sessions/archive', { id: session.instanceId }, signal)); archived = true; }
        await detach();
      } else {
        await projectWrite(async signal => {
          const response = await fetch(`/${session.instanceId}/`, { method: 'DELETE', signal });
          if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
        });
      }
      ++statusGeneration;
      if (mode === 'keep') setSessions(allSessions.value.map(s => s.instanceId === session.instanceId && s.projectId === project.id ? { ...s, projectId: null, projectExternal: false } : s));
      else setSessions(allSessions.value.filter(s => s.instanceId !== session.instanceId));
      view.node.close();
      document.dispatchEvent(new CustomEvent('ash:sessions-changed'));
      if (mode !== 'keep') {
        if (!spaEnabled() && activeSessionId.value === session.instanceId) { window.location.href = '/'; return; }
        if (openTabs.peek().includes(session.instanceId)) await closeTab(session.instanceId, { backendClosed: true });
        else if (activeSessionId.value === session.instanceId) { window.location.href = '/'; return; }
        else sessions.get(session.instanceId)?.remove();
      }
      await refresh();
    } catch (e) { error.textContent = e.message; unconfirmed = !!e.unconfirmed; }
    finally {
      busy = view.close.disabled = false;
      confirm.disabled = unconfirmed;
      inputs.forEach(n => n.disabled = archived || unconfirmed);
    }
  }, 'project-button primary project-chat-confirm');
  view.node.addEventListener('cancel', ev => { if (busy) ev.preventDefault(); });
  view.content.append(choices, error, confirm);
}

function newProjectChat(project) {
  if (!project.cwd) { edit(project); return; }
  const projectRoot = project.cwd;
  const view = projectDialog(t('projects.newChat')); if (!view) return;
  view.content.append(el('p', 'project-note', t('projects.newChatHint')));
  const titleField = el('label', 'project-field', t('projects.chatTitle'));
  const title = el('input', 'p-input'); title.name = 'title'; title.maxLength = 100; title.placeholder = t('projects.autoTitle'); titleField.append(title);
  const modelField = el('div', 'project-field'); modelField.append(el('span', '', t('projects.model')));
  const modelToggle = button(t('projects.defaultModel'), () => {
    modelList.hidden = !modelList.hidden; modelToggle.ariaExpanded = String(!modelList.hidden);
    if (!modelList.hidden) { drawModels(); modelSearch.focus(); }
  }, 'project-model-toggle');
  modelToggle.ariaExpanded = 'false';
  const modelList = el('div', 'project-model-list'); modelList.hidden = true;
  const modelSearch = el('input', 'p-input'); modelSearch.type = 'search'; modelSearch.placeholder = t('projects.searchModel'); modelSearch.ariaLabel = t('projects.searchModel');
  const modelOptions = el('div', 'project-model-options'); modelList.append(modelSearch, modelOptions); modelField.append(modelToggle, modelList);
  const thinkingField = el('div', 'project-field'); thinkingField.append(el('span', '', t('model.thinking.title')));
  const levels = el('div', 'project-choices'); thinkingField.append(levels);
  const vpnField = el('div', 'project-field'); vpnField.append(el('span', '', t('network.title')));
  const vpnChoices = el('div', 'project-choices'); vpnField.append(vpnChoices);
  let selectedModel = null, thinking = 'default', proxyEnabled = null;
  let catalog = [], catalogLoaded = false, catalogLoading = false, catalogFailed = false;
  let unavailable = [], missingSelection = false;
  const tr = (cn, en) => document.documentElement.lang.startsWith('zh') ? cn : en;
  const prefs = routingPreferences(project.id);
  const routing = el('div', 'project-field');
  const selector = (name, label, entries) => {
    const field = el('label', 'project-field', label);
    const select = el('select', 'p-input'); select.name = name;
    for (const [value, caption] of entries) select.add(new Option(caption, value));
    field.append(select); routing.append(field); return select;
  };
  const mode = selector('routingMode', tr('项目模型选择', 'Project model selection'), [
    ['manual', tr('手动', 'Manual')], ['recommend', tr('仅推荐', 'Recommend only')], ['auto', tr('自动预填（仍需点击创建）', 'Autofill (click Create to confirm)')]
  ]);
  mode.value = prefs.mode;
  const task = selector('routingTask', tr('任务类型', 'Task type'), [['', tr('根据标题', 'From title')], ...Object.entries(taskTypes())]);
  const allowed = selector('routingProvider', tr('仅允许此提供商自动预填', 'Allow autofill only from'), [['', tr('未选择', 'None selected')]]);
  const reason = el('p', 'project-note'); reason.setAttribute('aria-live', 'polite');
  const storageNote = el('p', 'project-note');
  routing.append(reason, storageNote);
  // A user click (even on Default) owns both model and effort for this dialog.
  let explicitChoice = false;
  const updateRoute = () => {
    if (busy || createdId) return;
    const auto = mode.value === 'auto', manual = mode.value === 'manual';
    task.parentElement.style.display = manual ? 'none' : '';
    allowed.parentElement.style.display = auto ? '' : 'none';
    const route = !manual && catalogLoaded ? recommendRoute({ title: title.value, task: task.value,
      catalog, mode: mode.value, provider: allowed.value, quota: cachedQuotaWindows() }) : null;
    reason.hidden = manual;
    reason.textContent = route?.reason ?? (catalogLoading ? t('projects.loading') : tr('模型目录不可用', 'Catalog unavailable'));
    if (auto && explicitChoice) reason.textContent += tr(' · 保留手动选择', ' · Keeping manual selection');
    if (!explicitChoice) {
      const fill = auto && route?.choice;
      selectedModel = fill?.model ?? null;
      thinking = fill?.thinking ?? 'default';
      syncOptions();
      if (!modelList.hidden) drawModels();
      return true;
    }
  };
  const changePreferences = (event) => {
    prefs.mode = mode.value;
    if (catalogLoaded && event.currentTarget === allowed) prefs.provider = allowed.value;
    storageNote.textContent = saveRouting(project.id, prefs.mode, prefs.provider) ? '' : tr('偏好未保存', 'Preferences not saved');
    updateRoute();
  };
  mode.addEventListener('change', changePreferences);
  allowed.addEventListener('change', changePreferences);
  task.addEventListener('change', updateRoute);
  title.addEventListener('input', () => { if (mode.value !== 'manual') updateRoute(); });
  const syncChoices = (container, choices, selected, select) => {
    const disabled = busy || !!createdId;
    const existing = Array.from(container.children);
    const focused = existing.includes(document.activeElement) ? document.activeElement.dataset.choice : null;
    if (existing.length !== choices.length || choices.some(([value], i) => existing[i].dataset.choice !== String(value))) {
      container.replaceChildren(...choices.map(([value]) => {
        const b = button('', () => select(value), 'project-choice');
        b.dataset.choice = String(value);
        return b;
      }));
    }
    choices.forEach(([value, label], i) => {
      const b = container.children[i];
      setText(b, label);
      b.ariaPressed = String(selected === value); b.disabled = disabled;
    });
    if (!disabled && focused != null) {
      const buttons = Array.from(container.children);
      const next = buttons.find(b => b.dataset.choice === focused) ?? buttons.find(b => b.ariaPressed === 'true');
      if (next && document.activeElement !== next) next.focus();
    }
  };
  const chooseLevel = () => {
    const choices = ['default', ...(selectedModel?.thinkingLevels || [])];
    syncChoices(levels, choices.map(level => [level, thinkingLabel(level)]), thinking, level => { explicitChoice = true; thinking = level; syncOptions(); updateRoute(); });
  };
  const chooseVpn = () => {
    syncChoices(vpnChoices, [[null, t('network.reset')], [true, t('network.on')], [false, t('network.off')]], proxyEnabled,
      value => { proxyEnabled = value; chooseVpn(); });
  };
  const chooseModel = model => {
    if (busy || createdId) return;
    explicitChoice = true;
    if (!model || model.provider !== selectedModel?.provider || model.id !== selectedModel.id) thinking = 'default';
    selectedModel = model; missingSelection = false;
    syncOptions(); updateRoute();
    modelList.hidden = true; modelToggle.ariaExpanded = 'false'; modelToggle.focus();
  };
  const drawModels = () => {
    const active = document.activeElement;
    const focused = !modelList.hidden && modelOptions.contains(active) ? active.dataset.choice : undefined;
    const query = modelSearch.value.trim().toLowerCase(); modelOptions.replaceChildren();
    let nextFocus;
    const appendChoice = (b, key) => {
      b.dataset.choice = key;
      modelOptions.append(b);
      if (key === focused) nextFocus = b;
    };
    const defaultOption = button(t('projects.defaultModel'), () => chooseModel(null), 'project-model-option');
    defaultOption.ariaPressed = String(!selectedModel); appendChoice(defaultOption, 'default');
    for (const model of catalog.filter(m => (m.id + ' ' + m.provider + ' ' + displayModel(m.id, m.provider)).toLowerCase().includes(query))) {
      const b = button('', () => chooseModel(model), 'project-model-option');
      b.append(el('span', '', displayModel(model.id, model.provider)), el('small', '', model.provider)); b.ariaPressed = String(selectedModel === model);
      appendChoice(b, `model:${JSON.stringify([model.provider, model.id])}`);
    }
    for (const provider of unavailable) {
      const ids = (provider.cachedModelIds ?? []).filter(id => `${id} ${provider.name} ${displayModel(id, provider.name)}`.toLowerCase().includes(query));
      const retry = button(`${provider.name} · ${t(modelRetryKey(provider.unavailableCode))}`, () => loadModels(true), 'project-model-retry');
      retry.disabled = catalogLoading;
      appendChoice(retry, `retry:${provider.name}`);
      for (const id of ids) {
        const b = el('button', 'project-model-option', displayModel(id, provider.name));
        b.type = 'button'; b.disabled = true;
        b.append(el('small', '', t('model.unavailable')));
        modelOptions.append(b);
      }
    }
    if (catalogLoading) modelOptions.append(el('p', 'project-note', t('projects.loading')));
    else if (!catalogLoaded || catalogFailed) appendChoice(button(t('projects.retry'), () => loadModels(true), 'project-model-retry'), 'retry');
    if (focused !== undefined) (nextFocus || modelSearch).focus();
  };
  const redraw = () => { if (!updateRoute()) { syncOptions(); drawModels(); } };
  const applyCatalog = data => {
    if (!Array.isArray(data?.providers)) throw new Error('Invalid model catalog');
    catalog = data.providers.filter(p => !p.unavailable).flatMap(p => p.models.map(m => ({ ...m, provider: p.name,
      thinkingLevels: Array.isArray(m.thinkingLevels) ? m.thinkingLevels.filter(v => typeof v === 'string' && v.trim()) : []
    }))).filter(m => typeof m.provider === 'string' && m.provider.trim() && typeof m.id === 'string' && m.id.trim());
    unavailable = data.providers.filter(p => p.unavailable);
    allowed.options.length = 1;
    for (const provider of new Set(catalog.map(m => m.provider))) allowed.add(new Option(provider, provider));
    allowed.value = prefs.provider;
    if (allowed.selectedIndex < 0) allowed.value = '';
    if (explicitChoice && selectedModel) {
      const current = catalog.find(m => m.provider === selectedModel.provider && m.id === selectedModel.id);
      missingSelection = !current;
      if (current) {
        selectedModel = current;
        if (!current.thinkingLevels.includes(thinking)) thinking = 'default';
      }
    }
    catalogLoaded = true;
  };
  let modelRead = 0;
  const loadModels = async (retry = false) => {
    const read = ++modelRead, current = () => view.node.open && read === modelRead;
    catalogLoading = true; catalogFailed = false; redraw();
    try {
      if (!retry) {
        const snapshot = await pickerSnapshot(AbortSignal.timeout(45000));
        if (!current()) return;
        applyCatalog(snapshot);
        if (!(snapshot.localModelsRefreshAt <= Date.now())) return;
        redraw();
      }
      const fresh = await discoverModels(retry);
      if (current()) {
        applyCatalog(fresh);
        // A retry here can recover before the ordinary picker's negative cache expires.
        document.dispatchEvent(new CustomEvent('ash:project-model-catalog', { detail: fresh }));
      }
    } catch { if (current()) catalogFailed = true; } finally {
      if (current()) { catalogLoading = false; redraw(); }
    }
  };
  const reloadModels = () => {
    if (!view.node.open) return;
    // Configuration invalidation is not a transient discovery failure. Keep
    // explicit intent, but never submit it until revalidated by a new snapshot.
    catalog = []; unavailable = []; catalogLoaded = false;
    allowed.options.length = 1;
    missingSelection = explicitChoice && !!selectedModel;
    void loadModels();
  };
  modelSearch.addEventListener('input', drawModels);
  modelList.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); modelList.hidden = true; modelToggle.ariaExpanded = 'false'; modelToggle.focus(); } });
  const field = el('div', 'project-field'); field.append(el('span', '', t('projects.rootDirectory')), el('p', 'project-directory', projectRoot));
  const option = el('label', 'project-option'), isolated = el('input'); isolated.type = 'checkbox'; isolated.checked = false;
  option.append(isolated, el('span', 'project-option-body', t('projects.independentDirectory')));
  const hint = el('p', 'project-note', t('projects.isolateHint')); hint.hidden = true;
  const candidate = el('textarea', 'p-input');
  candidate.rows = 2; candidate.spellcheck = false; candidate.value = '';
  candidate.placeholder = t('projects.candidateFiles');
  candidate.setAttribute('aria-label', t('projects.candidateFiles'));
  candidate.hidden = true;
  isolated.addEventListener('change', () => syncOptions());
  const error = el('p', 'project-error'); error.setAttribute('role', 'alert');
  let busy = false, createdId = '', unconfirmed = false;
  const creationBlocked = () => unconfirmed || missingSelection || (!explicitChoice && mode.value === 'auto' && !!prefs.provider && catalogLoading);
  const syncOptions = () => {
    modelToggle.textContent = selectedModel ? displayModel(selectedModel.id, selectedModel.provider) + ' · ' + selectedModel.provider +
      (missingSelection ? ' · ' + t('model.unavailable') : '') : t('projects.defaultModel');
    create.disabled = busy || (!createdId && creationBlocked());
    mode.disabled = task.disabled = busy || !!createdId;
    allowed.disabled = mode.disabled || !catalogLoaded;
    hint.hidden = candidate.hidden = !isolated.checked;
    isolated.disabled = busy || !!createdId;
    candidate.disabled = isolated.disabled || !isolated.checked;
    chooseLevel(); chooseVpn();
  };
  const openCreated = () => {
    if (spaEnabled()) switchTo(createdId); else window.location.href = '/' + createdId + '/';
    view.node.close();
  };
  const create = button(t('projects.createIsolated'), async () => {
    if (busy) return;
    if (createdId) { openCreated(); return; }
    if (creationBlocked()) return;
    // Bind creation to the root displayed when this dialog opened.
    const candidatePaths = isolated.checked ? candidate.value.split(/\r?\n/).filter(line => line.trim()) : [];
    const body = { projectId: project.id, cwd: projectRoot, isolated: isolated.checked,
      ...(candidatePaths.length ? { candidatePaths } : {}),
      ...(title.value.trim() ? { title: title.value.trim() } : {}),
      ...(selectedModel ? { model: selectedModel.id, provider: selectedModel.provider, thinking } : {}),
      ...(proxyEnabled !== null ? { proxyEnabled } : {})
    };
    busy = true; error.textContent = ''; create.disabled = true;
    view.close.disabled = title.disabled = modelToggle.disabled = true;
    modelList.hidden = true; modelToggle.ariaExpanded = 'false'; syncOptions();
    try {
      const result = await projectWrite(signal => projectApi('/api/projects/session', body, signal));
      createdId = result.instanceId;
      // The first in-app view must know the backend before session lists refresh.
      if (typeof result.kind === 'string') setSessionKind(createdId, result.kind);
      void loadNetworkPolicy(); // A settings refresh must not trap an already-created chat.
      await refresh({ followReplacement: false }); await pollStatus(); openCreated();
    } catch (e) {
      if (e.unconfirmed) unconfirmed = true;
      if (!createdId && e.instanceId) {
        createdId = e.instanceId;
        // Recovery can open the new view before /sessions lists it as well.
        if (typeof e.kind === 'string') setSessionKind(createdId, e.kind);
      }
      error.textContent = e.message;
      if (createdId) {
        error.textContent += '\n' + t('projects.createdWithError');
        create.textContent = t('projects.openCreatedChat');
      }
    }
    finally {
      busy = false; view.close.disabled = false;
      title.disabled = modelToggle.disabled = !!createdId;
      syncOptions();
      if (!createdId && view.node.open) updateRoute();
    }
  }, 'project-button primary');
  document.addEventListener('codex-quota-change', updateRoute);
  document.addEventListener('ash:models-changed', reloadModels);
  view.node.addEventListener('close', () => {
    document.removeEventListener('ash:models-changed', reloadModels);
    document.removeEventListener('codex-quota-change', updateRoute);
  }, { once: true });
  view.node.addEventListener('cancel', ev => { if (busy) ev.preventDefault(); });
  view.content.append(titleField, routing, modelField, thinkingField, vpnField, field, option, hint, candidate, error, create);
  void loadModels(); title.focus();
}
export function createProject() { edit(null); }

// No role editor: only existing project instructions and grants can be reviewed
// here. A revocation is immediate, independent of unsaved membership changes.
function savedRoles(projectId, container, canChange, setBusy, fallback) {
  const url = `/api/projects/${encodeURIComponent(projectId)}/roles`;
  const list = el('details', 'project-roles');
  const current = () => container.closest('dialog')?.open && !container.hidden;
  const failed = error => {
    if (!current()) return;
    const message = el('p', 'project-error', t(error.status === 409 ? 'projects.roleConflict' : 'projects.roleError'));
    message.setAttribute('role', 'alert');
    container.replaceChildren(message);
  };
  function render({ projectId: owner, revision, profiles }) {
    if (!current()) return;
    if (owner !== projectId || !Array.isArray(profiles)) throw Error('Unexpected role catalog');
    if (!profiles.length) { container.replaceChildren(); return; }
    const heading = el('summary', '', `${t('projects.savedRoles')} · ${profiles.length}`);
    list.replaceChildren(heading);
    for (const role of profiles) {
      const row = el('details');
      row.append(el('summary', '', role.name));
      if (role.description) row.append(el('p', 'project-note', role.description));
      row.append(el('div', 'project-role-prompt', role.systemPrompt));
      if (role.tools.length) row.append(el('p', 'project-note', role.tools.join(' · ')));
      if (role.writePaths?.length) row.append(el('div', 'project-role-files', [role.writeRoot, ...role.writePaths].join('\n')));
      const actions = el('div', 'project-choices');
      const confirm = (method, key) => event => {
        const opener = event.currentTarget, original = [...actions.children];
        const go = button(t(key), async () => {
          if (!current() || !canChange()) return;
          setBusy(true);
          try {
            const result = await projectApi(url, { projectId, revision, id: role.id }, AbortSignal.timeout(10000), method);
            render(result);
          } catch (error) { failed(error); }
          finally { setBusy(false); }
          if (current()) (container.querySelector('summary') ?? fallback).focus();
        }, 'project-choice');
        const cancel = button(t('projects.cancel'), () => {
          actions.replaceChildren(...original); opener.focus();
        }, 'project-choice');
        actions.replaceChildren(cancel, go); cancel.focus();
      };
      if (role.writePaths?.length) actions.append(button(t('projects.revokeWrite'), confirm('PATCH', 'projects.confirmRevokeWrite'), 'project-choice'));
      actions.append(button(t('projects.deleteRole'), confirm('DELETE', 'projects.confirmDeleteRole'), 'project-choice'));
      row.append(actions); list.append(row);
    }
    container.replaceChildren(list);
  }
  void projectApi(url, null, AbortSignal.timeout(10000)).then(render).catch(failed);
}

function edit(project) {
  if (dialog) return;
  const opener = document.activeElement;
  dialog = el("dialog", "project-dialog");
  const currentDialog = dialog;
  const form = el("form", "project-form project-editor");
  const heading = el("h2", "", project ? t("projects.manage") : t("projects.new")); heading.id = "project-dialog-title";
  dialog.setAttribute("aria-labelledby", heading.id);
  const top = el("div", "project-dialog-head");
  const close = button("×", () => dialog.close(), "project-manage"); close.setAttribute("aria-label", t("projects.cancel"));
  top.append(heading);
  if (project) {
    const workflows = button('', () => showWorkflows(project), 'project-workflow-icon');
    workflows.hidden = !progressSource;
    workflows.innerHTML = icon('workflow', {size:'mic'});
    workflows.title = t('projects.workflows');
    workflows.setAttribute('aria-label', workflows.title);
    workflows.setAttribute('aria-haspopup', 'dialog');
    top.append(workflows);
  }
  top.append(close);
  const nameLabel = el("label", "project-field", t("projects.name"));
  const name = el("input", "p-input"); name.required = true; name.maxLength = 80; name.value = project?.name || ""; name.autocomplete = "off";
  nameLabel.append(name);
  const directoryLabel = el('label', 'project-field', t('projects.rootDirectory'));
  const initialRoot = project?.cwd || '';
  const cwd = el('input', 'p-input'); cwd.name = 'cwd'; cwd.required = true; cwd.autocomplete = 'off'; cwd.value = initialRoot; cwd.placeholder = t('projects.directoryPlaceholder'); directoryLabel.append(cwd);
  const directoryHint = el('p', 'project-note', t(project && !project.cwd ? 'projects.rootRequired' : 'projects.rootHint'));
  let picking = false;
  const browse = button(t('projects.chooseDirectory'), async () => {
    if (busy || picking) return;
    picking = true; browse.disabled = cwd.disabled = save.disabled = true;
    try {
      const picked = window.electronAPI?.pickDirectory ? await window.electronAPI.pickDirectory() : await projectApi('/pick-dir');
      if (currentDialog.open && !picked.cancelled && picked.cwd) { cwd.value = picked.cwd; clearAddHint(); }
    } catch (e) { if (currentDialog.open) status.textContent = e.message; }
    finally { picking = false; browse.disabled = cwd.disabled = save.disabled = busy; }
  });
  const rootRow = el('div', 'project-root-row');
  rootRow.append(directoryLabel, browse);
  const section = el('div', 'project-section-head');
  section.append(el('h3', '', t('projects.conversations')));
  const hint = el("p", "project-note", t("projects.hint"));
  const search = el("input", "p-input"); search.type = "search"; search.placeholder = t("projects.search"); search.setAttribute("aria-label", t("projects.search"));
  // Filtering members must not implicitly submit pending membership changes.
  search.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.isComposing) ev.preventDefault();
  });
  const picker = el("div", "project-picker");
  const checkRows = new Map();
  const changes = () => [...checkRows.values()].filter(item => item.check.checked !== item.member);
  const noMatches = el("p", "project-note", t("projects.noMatches")); picker.append(noMatches);
  function filterRows() {
    const q = search.value.trim().toLowerCase();
    let matches = false;
    for (const item of checkRows.values()) {
      setHidden(item.row, !item.text.includes(q));
      if (!item.row.hidden) matches = true;
    }
    setHidden(noMatches, matches);
  }
  search.addEventListener("input", filterRows);
  // Follow accepted host snapshots without rebuilding focused controls or
  // converting another window's changes into edits by this user.
  function syncPicker() {
    const projects = sidebarProjects.value;
    const owners = new Map();
    for (const p of projects) for (const id of p.sessionIds) owners.set(id, p);
    const members = new Set((projects.find(p => p.id === project?.id) ?? project)?.sessionIds);
    const stale = new Set(checkRows.keys());
    for (const s of chats()) {
      if (s.projectWorker === true) continue;
      const id = s.instanceId, member = members.has(id), owner = owners.get(id);
      stale.delete(id);
      let item = checkRows.get(id);
      if (!item) {
        const row = el('label', 'project-option'), check = el('input'); check.type = 'checkbox'; check.checked = member;
        const body = el('span', 'project-option-body'), title = el('span'), source = el('small');
        body.append(title, source); row.append(check, body); picker.insertBefore(row, noMatches);
        item = { id, row, check, title, source, member };
        checkRows.set(id, item);
      } else if (item.member !== member) {
        if (item.check.checked === item.member) item.check.checked = member;
        item.member = member;
      }
      setDisabled(item.check, busy);
      setText(item.title, s.title || t('untitled'));
      setText(item.source, owner && !member ? t('projects.moveFrom', { name: owner.name }) : s.cwd || '');
      item.text = `${s.title || ''} ${s.cwd || ''}`.toLowerCase();
    }
    for (const id of stale) { checkRows.get(id).row.remove(); checkRows.delete(id); }
    filterRows();
  }
  const status = el("p", "project-error"); status.setAttribute("role", "alert");
  const footer = el("div", "project-footer");
  let busy = false, deleting = false, unconfirmed = false;
  const roles = el('div', 'project-saved-roles');
  function setBusy(value) {
    busy = value;
    for (const control of form.querySelectorAll('button, input')) control.disabled = busy;
  }
  const deleteOptions = el('div', 'project-delete-options'); deleteOptions.hidden = true;
  const keepLabel = el('label', 'project-option');
  const keep = el('input'); keep.type = 'checkbox'; keep.checked = true;
  keepLabel.append(keep, el('span', '', t('projects.keepChats')));
  const deleteHint = el('p', 'project-note', t('projects.deleteHint'));
  keep.addEventListener('change', () => { deleteHint.textContent = t(keep.checked ? 'projects.deleteHint' : 'projects.deleteAllHint'); });
  deleteOptions.append(keepLabel, deleteHint);
  const save = el("button", "project-button primary", t("projects.save")); save.type = "submit";
  const cancel = button(t("projects.cancel"), () => dialog.close());
  const initialName = name.value;
  const clearAddHint = () => { if (status.textContent === t('projects.saveBeforeAdding')) status.textContent = ''; };
  const addConversation = project?.cwd ? button(t("projects.newChat"), () => {
    if (busy || picking || deleting) return;
    // The shortcut closes this editor and opens a chat against the saved project.
    if (name.value !== initialName || cwd.value !== initialRoot || changes().length) {
      status.textContent = t('projects.saveBeforeAdding');
      status.scrollIntoView({ block: 'nearest' });
      return;
    }
    currentDialog.addEventListener("close", () => newProjectChat(project), { once: true });
    currentDialog.close();
  }, "project-add-conversation") : null;
  const remove = project ? button(t("projects.delete"), () => {
    if (!deleting) {
      deleting = true; heading.textContent = t("projects.delete"); remove.textContent = t("projects.confirmDelete");
      clearAddHint();
      name.readOnly = true;
      roles.hidden = section.hidden = hint.hidden = search.hidden = picker.hidden = save.hidden = rootRow.hidden = directoryHint.hidden = true;
      if (addConversation) addConversation.hidden = true;
      deleteOptions.hidden = false; keep.focus(); return;
    }
    void persist({ action: "delete", id: project.id, deleteConversations: !keep.checked });
  }, "project-delete") : null;
  if (remove) footer.append(remove);
  footer.append(cancel, save);
  async function persist(body) {
    if (busy || picking) return;
    setBusy(true); status.textContent = "";
    try {
      const result = await request(body, { editor: true });
      const sameHub = await applyProjectWrite(Array.isArray(result) ? result : result.projects);
      render(); currentDialog.close();
      if (!sameHub) return; // Deletion receipts apply only to sessions from their Hub.
      if (body.action === 'delete' && body.deleteConversations) {
        // Use the server's deletion snapshot, not membership from when the
        // dialog opened: another window may have moved conversations since.
        const deleted = result.deletedSessionIds || [];
        ++statusGeneration;
        setSessions(allSessions.value.filter(s => !deleted.includes(s.instanceId)));
        // closeTab changes activeSessionId. Full-page mode must navigate before
        // that mutation, just like deleting an individual conversation.
        if (!spaEnabled() && deleted.includes(activeSessionId.value)) {
          window.location.href = '/'; return;
        }
        for (const id of deleted) {
          if (openTabs.peek().includes(id)) await closeTab(id, { backendClosed: true });
          else sessions.get(id)?.remove();
        }
      }
    }
    catch (e) {
      status.textContent = e.message;
      if (e.unconfirmed) unconfirmed = true;
      if (body.action === "delete" && body.deleteConversations) {
        ++statusGeneration; void pollStatus();
        document.dispatchEvent(new CustomEvent("ash:sessions-changed"));
      }
    }
    finally {
      if (unconfirmed) close.disabled = cancel.disabled = false;
      else setBusy(false);
    }
  }
  form.addEventListener("submit", ev => {
    ev.preventDefault();
    if (deleting) return; // Only the explicit confirmation button deletes a project.
    if (!name.value.trim()) { name.focus(); return; }
    if (!cwd.value.trim()) { cwd.focus(); return; }
    const add = [], remove = [];
    for (const item of changes()) (item.check.checked ? add : remove).push(item.id);
    // Omit untouched metadata so another window's changes survive this save.
    const rootChanged = cwd.value !== initialRoot;
    const nameChanged = name.value.trim() !== initialName.trim();
    if (project && !rootChanged && !nameChanged) {
      void persist({ action: 'members', id: project.id, add, remove });
      return;
    }
    void persist({ action: project ? 'edit' : 'create', id: project?.id, add, remove,
      ...(!project || nameChanged ? { name: name.value } : {}),
      ...(!project || rootChanged ? { cwd: cwd.value } : {}) });
  });
  if (addConversation) {
    section.append(addConversation);
    form.addEventListener('input', ev => { if (ev.target !== search) clearAddHint(); });
  }
  const basics = el('div', 'p-group project-basics');
  basics.append(nameLabel, rootRow, directoryHint);
  const conversations = el('div', 'p-group project-conversations');
  conversations.append(section, hint, search, picker);
  form.append(top, basics, conversations, roles, deleteOptions, status, footer); dialog.append(form);
  if (project) savedRoles(project.id, roles, () => !busy && !picking && !deleting, setBusy, cancel);
  const stopPicker = effect(syncPicker);
  currentDialog.addEventListener('close', stopPicker, { once: true });
  // Modal keyboard actions must not reach global shortcuts (Escape cancels a turn).
  dialog.addEventListener("keydown", ev => ev.stopPropagation());
  dialog.addEventListener("cancel", ev => { if (busy && !unconfirmed) ev.preventDefault(); });
  dialog.addEventListener("close", () => { currentDialog.remove(); dialog = null; if (opener?.isConnected) opener.focus(); else document.getElementById("project-create")?.focus(); });
  document.body.append(dialog); dialog.showModal(); name.focus();
}
if (root) {
  features.subscribe(snapshot => {
    const source = !snapshot.error && selectProjectProgress(snapshot.features);
    if (source?.feature?.pluginId === progressSource?.feature.pluginId && source?.resourceId === progressSource?.resourceId) return;
    workflowDialog?.close();
    progressSource = source || undefined;
    const entry = dialog?.querySelector('.project-dialog-head .project-workflow-icon');
    if (entry) {
      if (!progressSource && document.activeElement === entry) entry.nextElementSibling?.focus();
      setHidden(entry, !progressSource);
    }
    render();
  });
  effect(() => { allSessions.value; activeSessionId.value; networkPolicy.value; render(); });
  document.addEventListener("langchange", render);
  window.addEventListener("focus", () => { if (visible && !dialog) void loadSidebarProjects().catch(() => {}); });
  document.addEventListener("focusin", () => { ++focusRevision; });
  // Both halves of the sidebar share /sessions. An old status poll must not
  // undo a create, archive, restore or membership change in the other list.
  document.addEventListener('ash:sessions-changed', () => { ++statusGeneration; });
  document.addEventListener("ash:host-state-changed", event => {
    const domains = event.detail?.domains;
    if (Array.isArray(domains) && !domains.some(kind => kind === "sessions" || kind === "projects")) return;
    // Discard requests from before the host invalidation, including a poll
    // that is still pending when a new host epoch appears. The dialog lives
    // outside this list, so its drafts and focus survive the background read.
    ++generation; ++statusGeneration; ++groupReadSeq; ++statusReadSeq; ++workspaceReadSeq;
    const previous = sidebarReads;
    sidebarReads = newSidebarReads();
    previous.controller.abort();
    refreshRead = pollRead = sessionsRead = null;
    loading = groupPolling = polling = workspacePolling = false;
    if (!visible) return;
    // Search may be awaiting the retired poll or refresh. Forward the actual
    // replacement (including failure), not refresh()'s last-good fallback.
    previous.replacement = readProjects({ background: true });
    void previous.replacement.catch(() => {});
    void pollStatus({ force: true, groups: false });
  });
}
