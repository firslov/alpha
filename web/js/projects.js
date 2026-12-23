import { networkPolicy, saveNetworkPolicy, loadNetworkPolicy } from "./network-settings.js";
import { thinkingLabel } from "./thinking-control.js";
import { displayModel } from "./reasoning.js";
import { routingPreferences, saveRouting, taskTypes, recommendRoute, priceKey, readPrices } from './project-routing.js';
import { toast } from "./toast.js";
import { projectSessionStatus } from "./project-status.js";
import { mountGraph } from './project-graph.js';
import { allSessions, setSessions } from "./store.js";
import { activeSessionId, spaEnabled, switchTo, closeTab, openTabs, sessions, setSessionKind } from "./session-manager.js";
import { effect, signal } from "../vendor/signals-core.js";
import { lang, t } from "./i18n.js";
import { features } from "./extensions/feature-state.js";
import { cachedQuotaWindows } from "./extensions/codex-quota.js";
import { projectWorkflowCounts, selectProjectProgress } from "./extensions/project-progress.js";

const root = document.getElementById("projects");
export const sidebarProjects = signal([]);
let groups = sidebarProjects.peek(), visible = false, loading = false, error = "", generation = 0;
let dialog = null, progressSelection, activeProgress = null;
let workspaces = {}, pollTimer = null, polling = false, groupPolling = false, workspacePolling = false, statusGeneration = 0;
let statusReadSeq = 0, groupReadSeq = 0, workspaceReadSeq = 0;
let refreshRead, pollRead, sessionsRead, loaded = false, workflowStatusKnown = false;
const initialRouteSession = globalThis.location?.pathname.match(/^\/([0-9a-f]{4,32})\/?$/)?.[1];
let defaultOpen, temporaryOpen, viewRevision = 0, revealRevision = 0, focusRevision = 0;
let appliedGroupPoll = 0;
const projectPinIcon = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/></svg>';
const projectCaretIcon = '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="m6 4 4 4-4 4"/></svg>';
const projectMoreIcon = '<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="currentColor"><circle cx="4" cy="8" r="1"/><circle cx="8" cy="8" r="1"/><circle cx="12" cy="8" r="1"/></svg>';
const workflowIcon = shape => `<svg aria-hidden="true" width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round">${shape}</svg>`;
const workflowIcons = {
  running: workflowIcon('<rect x="1.6" y="2.1" width="5.1" height="4.5" rx="1.35"/><path d="M4.1 6.8v2.1a2.6 2.6 0 0 0 2.6 2.6h2"/><rect x="9.1" y="9.3" width="5.1" height="4.5" rx="1.35"/>'),
  confirmation: workflowIcon('<rect x="3.25" y="3.25" width="9.5" height="9.5" rx="1.25" transform="rotate(45 8 8)"/><circle cx="8" cy="8" r="1.2" fill="currentColor" stroke="none"/>'),
};
const projectDirectoryIcon = '<svg aria-hidden="true" width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round"><path d="M2 4h4l1.5 2H14v6H2z"/></svg>';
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
  const changed = !same || !loaded || !workflowStatusKnown;
  // Advance the accepted snapshot and its version even when the rows are equal.
  publishGroups(next, !same);
  return changed ? 'changed' : 'unchanged';
}
function publishGroups(next, notify = true) {
  workflowStatusKnown = true;
  groups = next;
  loaded = true;
  if (notify) sidebarProjects.value = next;
  syncProjectProgress();
  syncUsage?.(true);
  graphView?.draw();
}
// A host invalidation retires all sidebar reads together, but a slow read
// must time out independently of the other reads in its generation.
function newSidebarReads() { return { controller: new AbortController(), replacement: null }; }
let sidebarReads = newSidebarReads();
function sidebarReadSignal() {
  return AbortSignal.any([sidebarReads.controller.signal, AbortSignal.timeout(10000)]);
}
async function request(body) {
  const res = await fetch("/api/projects", body ? { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) } : { cache: "no-store", signal: sidebarReadSignal() });
  if (!res.ok) throw new Error(body ? t("projects.saveFailed") : t("projects.loadFailed"));
  const result = await res.json();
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
    workflowStatusKnown = false; // Keep navigation/history, not stale live counts.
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
  const item = (name, cls, action) => {
    const btn = button(name, () => {
      if (panel.matches(":popover-open")) { panel.hidePopover(); trigger.focus({ preventScroll: true }); }
      return action(invoke());
    }, cls);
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
function buildGroup(p) {
  const block = el("section", "project-group"), heading = el("div", "project-heading");
  const toggle = button("", () => toggleProject(p.id), "project-toggle");
  toggle.dataset.projectId = p.id;
  const caret = el("span", "project-caret"), name = el("span", "project-name"), count = el("span", "project-count"), summary = el("span", "project-summary");
  caret.innerHTML = projectCaretIcon;
  summary.setAttribute("aria-hidden", "true");
  const labels = el('span', 'project-labels');
  labels.append(name, count);
  toggle.append(caret, labels, summary);
  const view = { block, heading, toggle, name, count, summary, p, members: new Map() };
  view.menu = projectMenu(() => view.p);
  view.menu.panel.className += " project-group-actions";
  view.newChat = view.menu.item("", "project-new-chat", newProjectChat);
  view.history = view.menu.item("", "project-history", taskHistory);
  view.usage = view.menu.item('', 'project-usage', openProjectUsage);
  view.workflows = view.menu.item('', 'project-workflows', ({ id }) => openProjectProgress(id, view.menu.trigger));
  view.graph = view.menu.item('', 'project-graph', openProjectGraph);
  view.manage = view.menu.item("", "project-manage", edit);
  view.workflows.setAttribute('aria-haspopup', 'dialog');
  view.progress = button('', () => openProjectProgress(view.p.id, view.progress), 'project-sidebar-progress');
  view.progress.setAttribute('aria-haspopup', 'dialog');
  heading.append(toggle, view.progress, view.menu.trigger, view.menu.panel); block.append(heading);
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
  menu.panel.className += " project-chat-actions";
  member.location = el("small", "project-chat-location");
  member.directory = el("small", "project-chat-directory");
  member.statusText = el("small", "project-chat-status");
  menu.panel.append(member.location, member.directory, member.statusText);
  member.rename = menu.item("", "project-chat-action", renameProjectChat);
  member.pin = menu.item("", "project-chat-action project-chat-pin", async current => {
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
  member.proxy = menu.item("", "project-chat-action project-chat-proxy", current => void changeProxy(current.instanceId));
  member.proxy.addEventListener("contextmenu", e => { e.preventDefault(); void changeProxy(member.s.instanceId, true); });
  member.inherit = menu.item("", "project-chat-action", current => void changeProxy(current.instanceId, true));
  member.remove = menu.item("", "project-chat-delete", current => void deleteProjectChat(current, view.p));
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
  setText(v.rename, t("network.rename")); setText(v.pin, t(pinned ? "unpin" : "pin"));
  setAttr(v.pin, "aria-pressed", String(pinned)); setDisabled(v.pin, pinSaving.has(s.instanceId));
  setText(v.proxy, t(vpn ? "network.on" : "network.off")); setTitle(v.proxy, t("network.tabHint"));
  setAttr(v.proxy, "aria-pressed", String(!!vpn)); setDisabled(v.proxy, worker || !policy || networkSaving.has(s.instanceId));
  setText(v.inherit, t("network.inherit")); setDisabled(v.inherit, worker || !policy || networkSaving.has(s.instanceId));
  setHidden(v.proxy, worker); setHidden(v.inherit, worker);
  setText(v.remove, t("projects.removeChat"));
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
function renderOtherSummary(v, n, counts, summary, current, expanded) {
  const label = t("projects.otherChats");
  setText(v.otherLabel, label);
  setText(v.otherCount, String(n));
  setAttr(v.otherToggle, "aria-expanded", String(expanded));
  setClass(v.otherToggle, "project-other-toggle" + (current ? " contains-current" : ""));
  const state = `${t("projects.overallStatus")} · ${summary || t("projects.quiet")}`;
  setHidden(v.otherStatus, expanded || !summary);
  const detail = [state, current ? t("projects.currentInOthers") : ""].filter(Boolean).join(" · ");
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
    let attention = 0, failed = 0, unread = 0, running = 0, queued = 0;
    for (const { s } of members) {
      const status = projectSessionStatus(s);
      if (status === "approval" || status === "failed") ++attention;
      if (status === "failed") ++failed;
      if (status === "running") ++running;
      // Queue and unread can coexist with an active turn. Count conversations, not turns.
      if (s.queuedCount > 0) ++queued;
      if (s.hasUnread) ++unread;
    }
    const counts = {
      attention: attention ? t("projects.attentionCount", { n: attention }) : "",
      running: running ? t("projects.runningCount", { n: running }) : "",
      queued: queued ? t("projects.queuedChats", { n: queued }) : "",
      unread: unread ? t("projects.unreadCount", { n: unread }) : "",
    };
    const summary = Object.values(counts).filter(Boolean).join(" · ");
    setClass(v.summary, "project-summary " + (failed ? "failed" : attention ? "attention" : running ? "running" : unread ? "unread" : "queued"));
    setHidden(v.summary, !summary); setText(v.summary, failed ? "×" : attention ? "!" : ""); setTitle(v.summary, summary);
    setAttr(v.toggle, "aria-label", [p.name, members.length, summary].filter(s => s !== "").join(" · "));
    const { running: workflowRunning, confirmation, rejected } = projectWorkflowCounts(p, workflowStatusKnown ? progressSelection : null);
    const signal = confirmation ? 'confirmation' : workflowRunning ? 'running' : '';
    const menuVisible = open || !!progressSelection;
    if (!menuVisible && v.menu.panel.matches(":popover-open")) v.menu.panel.hidePopover();
    setHidden(v.details, !open); setHidden(v.menu.trigger, !menuVisible);
    setClass(v.heading, progressSelection ? 'project-heading has-workflows' : 'project-heading');
    setText(v.graph, t('projects.graph'));
    setText(v.usage, t('projects.usage'));
    setHidden(v.workflows, !progressSelection);
    const workflowNote = !workflowStatusKnown ? t('projects.workflowUnsynced') :
      rejected ? t('projects.workflowRejected', { n: rejected }) : '';
    setText(v.workflows, [t('projects.collaborationProgress'), workflowNote].filter(Boolean).join(' · '));
    setMenuLabel(v.menu, t('projects.actions') + ': ' + p.name);
    setText(v.newChat, t('projects.newChat'));
    setText(v.history, t('projects.tasks')); setText(v.manage, t('projects.manage'));
    if ((focus === v.progress && !signal) || (!menuVisible && (focus === v.menu.trigger || v.menu.panel.contains(focus))) ||
        (focus === v.workflows && !progressSelection)) {
      focusFallback = menuVisible ? v.menu.trigger : v.toggle;
    }
    setHidden(v.progress, !signal);
    if (v.workflowSignal !== signal) {
      v.workflowSignal = signal;
      v.progress.innerHTML = workflowIcons[signal] ?? '';
      setAttr(v.progress, 'data-state', signal);
    }
    const countsLabel = [confirmation && t('projects.workflowConfirmationCount', { n: confirmation }),
      workflowRunning && t('projects.workflowRunningCount', { n: workflowRunning })].filter(Boolean).join(t('projects.workflowCountSeparator'));
    const progressLabel = `${p.name} · ${t('projects.collaborationProgress')}${countsLabel ? t('projects.workflowCountSeparator') + countsLabel : ''}`;
    setAttr(v.progress, 'aria-label', progressLabel); setTitle(v.progress, progressLabel);
    const memberIds = new Set(members.map(({ s }) => s.instanceId));
    for (const [id, row] of v.members) if (!memberIds.has(id)) { row.row.remove(); v.members.delete(id); }
    if (!open) { v.details.remove(); continue; }
    if (v.details.parentNode !== v.block) v.block.append(v.details);
    const branch = p.cwd && workspaces[p.cwd]?.branch;
    const directory = p.cwd && (p.cwd.split(/[\\/]+/).filter(Boolean).at(-1) || p.cwd);
    setText(v.pathLabel, [directory, branch].filter(Boolean).join(" · "));
    setTitle(v.path, [p.cwd, branch].filter(Boolean).join(" · "));
    setHidden(v.path, !p.cwd);
    const activities = (workflowStatusKnown ? p.activities ?? [] : []).filter(a => a?.progress === undefined).map(a => a?.label).filter(Boolean);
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
      renderOtherSummary(v, otherRows.length, counts, summary, !expanded && activeRow?.parentNode === v.otherList, expanded);
      arrange(v.list, [...pinnedRows, v.otherToggle, v.otherList]);
    } else {
      if (focus === v.otherToggle) focusFallback = v.members.get(active)?.link || v.toggle;
      arrange(v.list, [...pinnedRows, ...otherRows]);
    }
  }
  const projectIds = new Set(groups.map(p => p.id));
  for (const id of groupViews.keys()) if (!projectIds.has(id)) { groupViews.get(id).block.remove(); groupViews.delete(id); revealedOthers.delete(id); }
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
      await projectApi('/' + session.instanceId + '/title', { title: input.value.trim() });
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
  const res = await fetch(route, body ? { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal } : { cache: "no-store", signal });
  if (!res.ok) {
    let message = t("projects.loadFailed"), instanceId, kind;
    try {
      const data = await res.json(); message = data.error || message;
      if (data.workspace) message += "\n" + data.workspace.root;
      if (typeof data.instanceId === 'string' && /^[0-9a-f]{4,32}$/i.test(data.instanceId)) {
        instanceId = data.instanceId;
        if (typeof data.kind === 'string') kind = data.kind;
      }
    } catch {}
    throw Object.assign(new Error(message), { instanceId, kind, status: res.status });
  }
  return res.json();
}
let graphView;
function openProjectGraph({ id }) {
  const view = projectDialog(t('projects.graph'));
  if (!view) return;
  graphView = mountGraph(view, () => groups.find(p => p.id === id),
    (resource, signal) => projectApi(`/api/projects/${encodeURIComponent(id)}/${resource}`, null, signal), el, button);
  view.node.addEventListener('close', () => { graphView = null; }, { once: true });
}

async function pollStatus(options) {
  if (!visible || document.hidden) return;
  graphView?.poll();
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
      if (read === groupReadSeq && seq === generation && before === groups && workflowStatusKnown) { workflowStatusKnown = false; render(); }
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
  const seq = statusGeneration, read = ++statusReadSeq;
  const pending = projectApi('/sessions', undefined, sidebarReadSignal()).then(sessions => {
    // Compare the live store, not the previous response: a local edit may
    // have landed while this request was in flight.
    if (visible && seq === statusGeneration && read === statusReadSeq && !sameSnapshot(sessions, allSessions.peek())) {
      setSessions(sessions);
      document.dispatchEvent(new CustomEvent('ash:project-sessions-refreshed', { detail: sessions }));
    }
  }).catch(() => { /* Keep the last successful view during a brief disconnect. */ }).finally(() => {
    if (sessionsRead === pending) sessionsRead = null;
    if (read === statusReadSeq) polling = false;
  });
  return sessionsRead = pending;
}
function projectDialog(title, { opener = document.activeElement, progress = false, fallback, restoreFocus = () => true } = {}) {
  if (dialog) return null;
  const node = el('dialog', 'project-dialog');
  dialog = node;
  const content = el('div', 'project-form');
  const head = el('div', 'project-dialog-head');
  const heading = el('h2', '', title); heading.id = progress ? 'project-progress-title' : 'project-action-title';
  node.setAttribute('aria-labelledby', heading.id);
  const close = button('×', () => node.close(), 'project-manage'); close.setAttribute('aria-label', t(progress ? 'close' : 'projects.cancel'));
  let projectName;
  if (progress) {
    node.classList.add('project-progress-dialog');
    const titles = el('div', 'project-progress-heading');
    projectName = el('p', 'project-progress-project'); projectName.id = 'project-progress-project';
    node.setAttribute('aria-describedby', projectName.id);
    titles.append(heading, projectName); head.append(titles, close);
  } else head.append(heading, close);
  content.append(head); node.append(content);
  node.addEventListener('keydown', ev => ev.stopPropagation());
  node.addEventListener('close', () => {
    node.remove();
    if (dialog === node) dialog = null;
    if (!restoreFocus()) return;
    if (progress) {
      const target = [opener, fallback?.(), document.getElementById('project-create')]
        .find(el => el?.isConnected && !el.disabled && el.getClientRects().length);
      target?.focus({ preventScroll: true });
    } else if (opener?.isConnected) opener.focus();
    else document.getElementById('project-create')?.focus();
  });
  document.body.append(node); node.showModal(); close.focus();
  return { node, content, close, heading, projectName };
}
const usageKinds = ['main', 'subagent', 'workflow'];
const usageFields = ['input', 'output', 'cached'];
const usageText = key => t('projects.usage.' + key);
let syncUsage;

const usageCount = n => Number.isSafeInteger(n) && n >= 0;

function validUsage(row) {
  return usageCount(row?.input) && usageCount(row.output) &&
    (row.cached === null || (usageCount(row.cached) && row.cached <= row.input));
}

// Optional hints never override an exact count or invalidate otherwise usable data.
function cacheFloor({ input, cached, cachedMin }) {
  return cached ?? (usageCount(cachedMin) && cachedMin <= input ? cachedMin : null);
}

function usageMembers(data, id, ids) {
  if (data?.projectId !== id || !Array.isArray(data.members)) throw new Error('Invalid usage project');
  const members = new Map();
  for (const m of data.members) {
    if (!ids.has(m.id) || members.has(m.id) || typeof m.partial !== 'boolean') throw new Error('Invalid usage member');
    for (const kind of usageKinds) {
      const record = m[kind];
      if (record !== null && !validUsage(record)) throw new Error('Invalid token count');
    }
    members.set(m.id, m);
  }
  return [...ids].map(id => members.get(id) ?? { id, partial: true, main: null, subagent: null, workflow: null });
}

function usageSum(records) {
  const rows = records.filter(Boolean);
  if (!rows.length) return null;
  const sum = key => {
    const n = rows.reduce((n, row) => n + (row[key] ?? NaN), 0);
    return usageCount(n) ? n : null;
  };
  const total = { input: sum('input'), output: sum('output'), cached: sum('cached') };
  for (const key of ['reasoning','cacheWrite']) {
    const exact = sum(key);
    if (exact !== null) total[key] = exact;
    else {
      const min = rows.reduce((n,r) => n + (r[key] ?? r[key+'Min'] ?? 0), 0);
      if (usageCount(min) && min > 0) total[key+'Min'] = min;
    }
  }
  if (total.cached === null) {
    const known = rows.map(cacheFloor).filter(usageCount);
    const min = known.reduce((a, b) => a + b, 0);
    if (known.length && usageCount(min)) total.cachedMin = min;
  }
  return total;
}

const usageNumber = n => Number.isSafeInteger(n) ? n.toLocaleString() : usageText('unknown');

function usageTokens(row) {
  return row.input === null || row.output === null ? null : row.input + row.output;
}

function usageTotal(record) {
  return usageText('total') + ': ' + usageNumber(usageTokens(record));
}

function cacheDisplay(record, rate = false) {
  const n = cacheFloor(record);
  if (n === null || (rate && !record.input)) return usageText('unknown');
  const partial = record.cached === null;
  if (partial && n === 0) return usageText('partialCache');
  let value = usageNumber(n);
  if (rate) {
    // Floor in integer basis points so rounding never overstates a lower bound.
    const percent = partial ? Number(10000n * BigInt(n) / BigInt(record.input)) / 100 : 100 * n / record.input;
    if (n > 0 && percent < 0.01) return partial ? '>0%' : '<0.01%';
    if (!partial && n < record.input && percent > 99.99) return '>99.99%';
    value = percent.toLocaleString(undefined, { maximumFractionDigits: 2 }) + '%';
  }
  return partial ? t('projects.usage.atLeast', { value }) : value;
}

function usageRow(label, record) {
  const row = el('div', 'usage-row');
  const caption = el('span');
  if (label) caption.append(label);
  const hit = `${usageText('hitRate')}: ${cacheDisplay(record, true)}`;
  caption.append(label ? el('small', '', hit) : hit);
  row.append(caption);
  for (const key of usageFields) {
    const cell = el('span');
    const value = key === 'cached' ? cacheDisplay(record) : usageNumber(record[key]);
    cell.append(el('small', '', usageText(key)), document.createTextNode(value));
    if (key === 'output' || key === 'cached') {
      const detail = key === 'output' ? 'reasoning' : 'cacheWrite';
      const count = record[detail] ?? record[detail+'Min'];
      if (usageCount(count) && count > 0 && count <= record[key === 'output' ? 'output' : 'input']) {
        const n = record[detail] == null ? t('projects.usage.atLeast', { value: usageNumber(count) }) : usageNumber(count);
        cell.append(el('small', '', `${usageText(detail)} ${n}`));
      }
    }
    row.append(cell);
  }
  return row;
}

function modelPrices(container, { provider, model, input, cached, output }) {
  const key = priceKey(provider, model);
  const saved = readPrices(provider, model);
  const fields = el('div', 'usage-prices');
  const estimate = el('strong');
  const inputs = ['uncached', 'cached', 'output'].map((name, index) => {
    const label = el('label', '', usageText(name));
    const field = el('input');
    field.type = 'number'; field.min = '0'; field.step = 'any'; field.placeholder = '—';
    field.value = saved[index];
    label.append(field); fields.append(label);
    return field;
  });
  function calculate() {
    const [regular, hit, generated] = inputs.map(field => field.validity.valid ? field.valueAsNumber : NaN);
    const usd = cached == null || cached > input ? NaN : ((input - cached) * regular + cached * hit + output * generated) / 1e6;
    estimate.textContent = usageText('estimate') + ': ' + (Number.isFinite(usd)
      ? '$' + usd.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 10 }) : usageText('unknown'));
  }
  const warning = el('p', 'usage-note');
  warning.setAttribute('role', 'alert');
  warning.hidden = true;
  fields.addEventListener('input', () => {
    calculate();
    if (inputs.some(field => !field.validity.valid)) {
      warning.hidden = false;
      warning.textContent = usageText('pricesUnsaved');
      return;
    }
    try {
      localStorage.setItem(key, JSON.stringify(inputs.map(field => field.value.startsWith('-') && field.valueAsNumber === 0 ? '0' : field.value)));
      warning.hidden = true;
      warning.textContent = '';
    } catch {
      warning.hidden = false;
      warning.textContent = usageText('pricesUnsaved');
    }
  });
  calculate();
  const settings = el('details', 'usage-settings');
  settings.append(el('summary', '', usageText('configure')), el('p', 'usage-note', usageText('prices')), fields, warning);
  container.append(estimate, settings);
}

function quotaCaption(provider, model) {
  return usageText('subscription') + ' · ' + (cachedQuotaWindows(provider, model) || usageText('notFetched'));
}

function usageFold(title, render, count) {
  const fold = el('details', 'usage-fold');
  const summary = el('summary', '', title);
  if (count != null) summary.append(el('span', 'usage-count', usageNumber(count)));
  fold.append(summary);
  fold.addEventListener('toggle', () => {
    if (fold.open && !summary.nextElementSibling) fold.append(render());
  });
  return fold;
}

function usageItem(list, name, record, render) {
  if (!record || list.length <= 5) return render(false);
  const fold = usageFold('', () => render(true));
  fold.classList.add('usage-item');
  const line = el('span', 'usage-item-line');
  const title = el('span');
  title.append(typeof name === 'function' ? name() : name);
  line.append(title, el('span', 'usage-count', usageTotal(record)));
  fold.firstChild.replaceChildren(line);
  return fold;
}

function usageModels(models) {
  const section = el('section', 'usage-section usage-models');
  for (const row of models) {
    const { provider, model } = row;
    const attributed = provider?.trim() && model?.trim();
    const name = attributed ? `${provider.trim()} · ${model.trim()}` : usageText('unattributed');
    section.append(usageItem(models, name, row, folded => {
      const card = el('div', 'usage-model');
      if (!folded) card.append(el('strong', '', name));
      card.append(usageRow(null, row));
      if (!attributed) card.append(el('p', 'usage-note', usageText('noEstimate')));
      else if (['codex','antigravity'].includes(provider.trim().toLowerCase())) {
        const key = provider.trim().toLowerCase();
        const note = el('p', 'usage-note usage-quota', quotaCaption(key, model.trim()));
        note.dataset.provider = key;
        note.dataset.model = model.trim();
        card.append(note);
      }
      else modelPrices(card, row);
      return card;
    }));
  }
  return section;
}

function usageMemberTitle(name, id) {
  return name ? `${name} · ${id}` : id;
}

const usageReasons = ['unavailable', 'compacted', 'invalid', 'estimated', 'unreported', 'pending', 'ledger'];

function usageMembersList(members, memberText) {
  const list = el('div', 'usage-section usage-members');
  for (const member of members) {
    const { id, partial, reasons } = member;
    const total = usageSum(usageKinds.map(kind => member[kind]));
    const title = () => memberText(id);
    list.append(usageItem(members, title, total, folded => {
      const card = el('div', 'usage-member');
      if (!folded) {
        const heading = el('strong');
        heading.append(title());
        card.append(heading);
      }
      if (partial) {
        const notes = [usageText(total ? 'partial' : 'unavailable')];
        if (Array.isArray(reasons)) {
          for (const key of usageReasons) if (reasons.includes(key)) notes.push(usageText('reason.' + key));
        }
        card.append(el('span', 'usage-warning', notes.join(' · ')));
      } else if (!total) card.append(el('p', 'usage-note', usageText('noUsage')));
      if (total) card.append(usageRow(folded ? null : usageTotal(total), total));
      return card;
    }));
  }
  return list;
}

function usageOverview(name, total, rows, partial) {
  const panel = el('section', 'usage-overview');
  const heading = el('h3', '', name);
  if (partial) heading.append(el('span', 'usage-warning', usageText('partial')));
  panel.append(heading);
  if (!total) {
    panel.append(el('p', 'usage-note', usageText(partial ? 'unavailable' : 'none')));
    return panel;
  }
  const amount = usageTokens(total);
  const metrics = el('div', 'usage-metrics');
  for (const [key, value] of [
    ['total', usageNumber(amount)], ['hitRate', cacheDisplay(total, true)],
  ]) {
    const metric = el('div', '', usageText(key));
    metric.append(el('strong', '', value));
    metric.title = key === 'total' ? `${usageText('input')}: ${usageNumber(total.input)} · ${usageText('output')}: ${usageNumber(total.output)}` : `${usageText('cached')}: ${cacheDisplay(total)}`;
    metrics.append(metric);
  }
  const bar = el('div', 'usage-source-bar');
  bar.setAttribute('aria-hidden', 'true');
  const legend = el('div', 'usage-legend');
  usageKinds.forEach((kind, i) => {
    const row = rows[i];
    if (!row) return;
    const n = usageTokens(row);
    const share = usageCount(amount) && amount && usageCount(n) ? n / amount : null;
    const segment = el('span', `usage-${kind}`);
    segment.style.width = `${(share ?? 0) * 100}%`;
    bar.append(segment);
    const item = el('span', `usage-${kind}`, usageText(kind));
    const ratio = share == null ? '—' : share.toLocaleString(undefined, { style: 'percent', maximumFractionDigits: 1 });
    item.title = [usageTotal(row), `${usageText('input')}: ${usageNumber(row.input)}`,
      `${usageText('output')}: ${usageNumber(row.output)}`, `${usageText('cached')}: ${cacheDisplay(row)}`].join('\n');
    item.append(el('b', '', ratio));
    legend.append(item);
  });
  panel.append(metrics, bar, legend, el('p', 'usage-note', usageText('scope')));
  return panel;
}

async function openProjectUsage({ id, sessionIds }) {
  const view = projectDialog(t('projects.usage'));
  if (!view) return;
  view.node.classList.add('project-usage-dialog');
  const ids = new Set(sessionIds);
  const controller = new AbortController();
  const body = el('div', 'usage-body');
  body.setAttribute('aria-live', 'polite');
  view.content.append(body);
  let members, models, projectName, failed = false;
  const bindings = new Map();
  let names = new Map();
  function memberText(id) {
    const node = document.createTextNode(usageMemberTitle(names.get(id), id));
    bindings.set(id, node);
    return node;
  }
  const stopNames = effect(() => {
    names = new Map(allSessions.value.filter(s => ids.has(s.instanceId)).map(s => [s.instanceId, s.title]));
    for (const [key, node] of bindings) setText(node, usageMemberTitle(names.get(key), key));
  });
  document.addEventListener('codex-quota-change', () => {
    for (const note of body.querySelectorAll('.usage-quota')) setText(note, quotaCaption(note.dataset.provider, note.dataset.model));
  }, { signal: controller.signal });
  function draw(snapshotOnly = false) {
    if (!view.node.open) return;
    const project = groups.find(p => p.id === id);
    if (!project || project.sessionIds.length !== ids.size || project.sessionIds.some(key => !ids.has(key))) {
      view.node.close(); return;
    }
    if (snapshotOnly === true && projectName === project.name) return;
    projectName = project.name;
    setText(view.heading, t('projects.usage'));
    setAttr(view.close, 'aria-label', t('close'));
    body.replaceChildren();
    if (!members) {
      body.append(el('p', '', failed ? usageText('error') : t('loading'))); return;
    }
    const totals = usageKinds.map(kind => usageSum(members.map(m => m[kind])));
    bindings.clear();
    const total = usageSum(totals);
    body.append(usageOverview(project.name, total, totals, members.some(m => m.partial)));
    if (members.length) body.append(usageFold(usageText('members'), () => usageMembersList(members, memberText), members.length));
    if (models?.length) body.append(usageFold(usageText('models'), () => usageModels(models), models.length));
  }
  syncUsage = draw;
  document.addEventListener('langchange', draw, { signal: controller.signal });
  view.node.addEventListener('close', () => {
    controller.abort();
    stopNames();
    if (syncUsage === draw) syncUsage = null;
  }, { once: true });
  draw();
  try {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]);
    const data = await projectApi(`/api/projects/${encodeURIComponent(id)}/usage`, null, signal);
    members = usageMembers(data, id, ids);
    if (Array.isArray(data.models) && data.models.every(row => row &&
      [row.provider, row.model].every(value => value === null || typeof value === 'string') &&
      validUsage(row))) models = data.models;
  } catch { failed = true; }
  draw();
}

function syncProjectProgress() {
  if (!activeProgress?.view.node.open) return;
  const { view, projectId, pluginId } = activeProgress;
  const project = groups.find(p => p.id === projectId);
  if (!project || progressSelection?.feature.pluginId !== pluginId || progressSelection.resourceId !== activeProgress.resourceId) {
    view.node.close(); return;
  }
  setText(view.heading, t('projects.collaborationProgress'));
  setText(view.projectName, project.name);
  setAttr(view.close, 'aria-label', t('close'));
}
function openProjectProgress(projectId, trigger) {
  if (!progressSelection || trigger.hidden || !groups.some(p => p.id === projectId)) return;
  const { feature: selectedFeature, resourceId } = progressSelection;
  let navigating = false;
  const view = projectDialog(t('projects.collaborationProgress'), {
    opener: trigger, progress: true, restoreFocus: () => !navigating,
    fallback: () => {
      const project = groupViews.get(projectId);
      return project?.menu.trigger.hidden ? project.toggle : project?.menu.trigger;
    },
  });
  if (!view) return;
  const binding = activeProgress = { view, projectId, pluginId: selectedFeature.pluginId, resourceId };
  syncProjectProgress();
  const body = el('div', 'project-progress-content extension-resource-host');
  view.content.append(body);
  let dispose;
  view.node.addEventListener('close', () => {
    dispose?.();
    if (activeProgress === binding) activeProgress = null;
  }, { once: true });
  const current = () => activeProgress === binding && view.node.open;
  void import('./extensions/resource-view.js').then(({ mountResource }) => {
    if (!current()) return;
    dispose = mountResource(body, selectedFeature, resourceId, {
      projectId, keyedView: true,
      openConversation(id, approvalRequestId) {
        if (!current()) return;
        if (approvalRequestId && !groups.find(p => p.id === projectId)?.sessionIds.includes(id)) {
          view.node.close(); toast(t('projects.workflowRequestUnavailable')); return;
        }
        navigating = Boolean(approvalRequestId);
        view.node.close();
        if (approvalRequestId) {
          // Keep this explicitly scoped navigation in the current document so
          // the precise request can be located without storing it in the URL.
          switchTo(id);
          revealWorkflowRequest(projectId, selectedFeature.pluginId, resourceId, id, approvalRequestId);
        } else if (spaEnabled()) void switchTo(id);
        else window.location.href = '/' + encodeURIComponent(id) + '/';
      },
    });
  }).catch(() => { if (current()) body.textContent = t('projects.loadFailed'); });
}
let pendingWorkflowRequest;
function revealWorkflowRequest(projectId, pluginId, resourceId, id, requestId) {
  pendingWorkflowRequest?.();
  const deadline = Date.now() + 4000;
  let timer, unsubscribe = () => {};
  const stop = () => {
    clearTimeout(timer); unsubscribe();
    document.removeEventListener('pointerdown', stop, true);
    document.removeEventListener('keydown', stop, true);
    if (pendingWorkflowRequest === stop) pendingWorkflowRequest = null;
  };
  pendingWorkflowRequest = stop;
  unsubscribe = activeSessionId.subscribe(active => { if (active !== id) stop(); });
  document.addEventListener('pointerdown', stop, true);
  document.addEventListener('keydown', stop, true);
  const check = () => {
    if (pendingWorkflowRequest !== stop || activeSessionId.peek() !== id || dialog?.open ||
        progressSelection?.feature.pluginId !== pluginId || progressSelection?.resourceId !== resourceId ||
        !groups.find(p => p.id === projectId)?.sessionIds.includes(id)) { stop(); return; }
    const cards = sessions.get(id)?.querySelectorAll('.permission-card[data-request-id]') ?? [];
    const card = [...cards].find(node => node.dataset.sessionId === id && node.dataset.requestId === requestId && node.getClientRects().length);
    if (card && !card.classList.contains('decided')) {
      stop();
      card.tabIndex = -1;
      card.scrollIntoView({ block: 'nearest' });
      card.focus({ preventScroll: true });
    } else if (card || Date.now() >= deadline) {
      stop(); toast(t('projects.workflowRequestUnavailable'));
    } else timer = setTimeout(check, 75);
  };
  timer = setTimeout(check, 0);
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
    const current = await projectApi('/api/projects');
    if (current.some(p => p.id === project.id && p.sessionIds.includes(session.instanceId)))
      await request({ action: 'members', id: project.id, remove: [session.instanceId] });
  };
  const confirm = button(t(labels.keep), async () => {
    if (busy) return;
    busy = true; confirm.disabled = view.close.disabled = true; inputs.forEach(n => n.disabled = true); error.textContent = '';
    try {
      if (mode === 'keep') await detach();
      else if (mode === 'archive') {
        if (!archived) { await projectApi('/api/sessions/archive', { id: session.instanceId }); archived = true; }
        await detach();
      } else {
        const response = await fetch(`/${session.instanceId}/`, { method: 'DELETE' });
        if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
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
    } catch (e) { error.textContent = e.message; }
    finally { busy = false; confirm.disabled = view.close.disabled = false; inputs.forEach(n => n.disabled = archived); }
  }, 'project-button primary project-chat-confirm');
  view.node.addEventListener('cancel', ev => { if (busy) ev.preventDefault(); });
  view.content.append(choices, error, confirm);
}

function taskHistoryLabel(key, fallback) {
  const label = t(key);
  return label === key ? fallback : label;
}

function taskDelivery(delivery) {
  const section = el('section', 'project-task-delivery');
  const report = el('div', 'project-task-result');
  section.append(
    el('strong', '', t('projects.delivery')),
    el('div', 'project-note', t('projects.deliveryCount', { count: delivery.unresolved.length })),
    globalThis.AsHubConversationPresentation?.renderDelivery?.(report, delivery.summary, lang.value, true)
      ? report : el('pre', 'project-task-result', delivery.summary),
  );
  if (delivery.artifacts.length) {
    const list = el('ul');
    for (const { label, path } of delivery.artifacts) {
      const item = el('li', '', label + ': ');
      const status = el('span'); status.setAttribute('role', 'status');
      const copy = button(t('projects.copyPath'), async () => {
        copy.disabled = true; status.textContent = '';
        try {
          await navigator.clipboard.writeText(path);
          status.textContent = t('copied');
        } catch {
          status.textContent = t('projects.copyFailed');
        } finally { copy.disabled = false; }
      });
      item.append(el('code', '', path), ' ', copy, ' ', status);
      list.append(item);
    }
    section.append(el('strong', '', t('projects.deliveryReferences')), list);
  } else section.append(el('p', 'project-note', t('projects.deliveryEmpty')));
  if (delivery.unresolved.length) {
    const list = el('ul');
    for (const issue of delivery.unresolved) list.append(el('li', '', issue));
    section.append(el('strong', '', t('projects.deliveryUnresolved')), list);
  }
  return section;
}

function taskHistory(project) {
  const view = projectDialog(t('projects.tasks')); if (!view) return;
  const list = el('div', 'project-task-list');
  let generation = 0;
  const base = '/api/projects/tasks?projectId=' + encodeURIComponent(project.id);
  const load = async () => {
    const seq = ++generation; list.replaceChildren(el('p', 'project-note', t('projects.loading')));
    try {
      const tasks = await projectApi(base);
      if (!view.node.open || seq !== generation) return;
      list.replaceChildren();
      if (!tasks.length) list.append(el('p', 'project-note', t('projects.noTasks')));
      for (const task of tasks) {
        const card = el('details', 'project-task');
        const caption = state => t('projects.task.' + state) + ' · ' + task.message;
        const title = el('summary', '', caption(task.state));
        const names = chats();
        const name = id => names.find(s => s.instanceId === id)?.title || id;
        const route = el('p', 'project-note', name(task.sourceId) + ' → ' + name(task.recipientId));
        const result = el('pre', 'project-task-result'), error = el('p', 'project-error'); error.setAttribute('role', 'alert');
        const recipient = el('a', 'project-history', t('projects.openChat')); recipient.href = '/' + task.recipientId + '/';
        const download = el('a', 'project-history', taskHistoryLabel('projects.downloadTranscript', 'Download task transcript'));
        download.href = base + '&taskId=' + encodeURIComponent(task.id) + '&download=1';
        download.hidden = task.totalChars === 0;
        let delivery = task.delivery && taskDelivery(task.delivery);
        let deliveredText = task.delivery?.summary;
        let transcript = '';
        let offset = 0, loading = false, loaded = false;
        const more = button(t('projects.moreResult'), async () => {
          if (loading) return; loading = true; more.disabled = true; error.textContent = '';
          try {
            const page = await projectApi(base + '&taskId=' + encodeURIComponent(task.id) + '&offset=' + offset);
            if (!view.node.open || seq !== generation) return;
            if (page.id !== undefined && page.id !== task.id) throw new Error(t('projects.loadFailed'));
            // Legacy pages without an ID or a recognized state can still supply transcript text.
            if (page.id === task.id && ['queued', 'running', 'completed', 'failed', 'cancelled', 'interrupted'].includes(page.state)) {
              setText(title, caption(page.state));
            }
            // Absent on older hosts; explicit null withdraws the previous report.
            if (page.id === task.id && page.delivery !== undefined) {
              const next = page.delivery && taskDelivery(page.delivery);
              delivery?.remove();
              if (next) card.insertBefore(next, result);
              delivery = next;
              deliveredText = page.delivery?.summary;
            }
            transcript += page.text; offset = page.nextOffset; loaded = true;
            error.textContent = page.error || '';
            more.hidden = !page.hasMore;
            download.hidden = !transcript && !page.hasMore;
            const prefix = page.hasMore ? undefined : globalThis.AsHubConversationPresentation?.deliveryPreamble?.(transcript, deliveredText);
            result.textContent = (prefix ?? transcript) || (!delivery && !page.hasMore ? t('projects.noResult') : '');
            result.hidden = !result.textContent;
          } catch (e) { error.textContent = e.message; }
          finally { loading = false; more.disabled = false; }
        });
        card.addEventListener('toggle', () => { if (card.open && !loaded) more.click(); });
        card.append(title, route);
        if (delivery) card.append(delivery);
        card.append(result, error, more, recipient, download); list.append(card);
      }
    } catch (e) { if (view.node.open && seq === generation) list.replaceChildren(el('p', 'project-error', e.message)); }
  };
  view.content.append(button(t('projects.refresh'), load), list); void load();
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
  let catalog = [], catalogLoaded = false, catalogLoading = false;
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
  const changePreferences = () => {
    prefs.mode = mode.value;
    if (catalogLoaded) prefs.provider = allowed.value;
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
      if (!disabled && focused === b.dataset.choice && document.activeElement !== b) b.focus();
    });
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
    selectedModel = model; thinking = 'default';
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
    if (catalogLoading) modelOptions.append(el('p', 'project-note', t('projects.loading')));
    else if (!catalogLoaded) appendChoice(button(t('projects.retry'), loadModels, 'project-history'), 'retry');
    if (focused !== undefined) (nextFocus || modelSearch).focus();
  };
  const loadModels = async () => {
    if (catalogLoading) return;
    catalogLoading = true;
    if (!updateRoute()) { syncOptions(); drawModels(); }
    try {
      const data = await projectApi('/api/models', null, AbortSignal.timeout(15000)); if (!view.node.open) return;
      if (!Array.isArray(data?.providers)) throw new Error('Invalid model catalog');
      catalog = data.providers.flatMap(p => p.models.map(m => ({ ...m, provider: p.name,
        thinkingLevels: Array.isArray(m.thinkingLevels) ? m.thinkingLevels.filter(v => typeof v === 'string' && v.trim()) : []
      }))).filter(m => typeof m.provider === 'string' && m.provider.trim() && typeof m.id === 'string' && m.id.trim());
      for (const provider of new Set(catalog.map(m => m.provider))) allowed.add(new Option(provider, provider));
      allowed.value = prefs.provider;
      if (allowed.selectedIndex < 0) allowed.value = '';
      catalogLoaded = true;
    } catch {} finally {
      catalogLoading = false;
      if (view.node.open && !updateRoute()) { syncOptions(); drawModels(); }
    }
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
  let busy = false, createdId = '';
  const creationBlocked = () => !explicitChoice && mode.value === 'auto' && !!prefs.provider && catalogLoading;
  const syncOptions = () => {
    modelToggle.textContent = selectedModel ? displayModel(selectedModel.id, selectedModel.provider) + ' · ' + selectedModel.provider : t('projects.defaultModel');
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
      const result = await projectApi('/api/projects/session', body);
      createdId = result.instanceId;
      // The first in-app view must know the backend before session lists refresh.
      if (typeof result.kind === 'string') setSessionKind(createdId, result.kind);
      await loadNetworkPolicy(); await refresh({ followReplacement: false }); await pollStatus(); openCreated();
    } catch (e) {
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
  view.node.addEventListener('close', () => {
    document.removeEventListener('codex-quota-change', updateRoute);
  }, { once: true });
  view.node.addEventListener('cancel', ev => { if (busy) ev.preventDefault(); });
  view.content.append(titleField, routing, modelField, thinkingField, vpnField, field, option, hint, candidate, error, create);
  void loadModels(); title.focus();
}
export function createProject() { edit(null); }

// No role editor: only existing project instructions and grants can be reviewed
// here. A revocation is immediate, independent of unsaved membership changes.
function savedRoles(projectId, container, canChange, setBusy) {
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
      const confirm = (method, key) => {
        const go = button(t(key), async () => {
          if (!current() || !canChange()) return;
          setBusy(true);
          try {
            const result = await projectApi(url, { projectId, revision, id: role.id }, AbortSignal.timeout(10000), method);
            render(result);
            list.querySelector('summary')?.focus();
          } catch (error) { failed(error); }
          finally { setBusy(false); }
        }, 'project-choice');
        const cancel = button(t('projects.cancel'), reset, 'project-choice');
        actions.replaceChildren(cancel, go); cancel.focus();
      };
      function reset() {
        actions.replaceChildren();
        if (role.writePaths?.length) actions.append(button(t('projects.revokeWrite'), () => confirm('PATCH', 'projects.confirmRevokeWrite'), 'project-choice'));
        actions.append(button(t('projects.deleteRole'), () => confirm('DELETE', 'projects.confirmDeleteRole'), 'project-choice'));
      }
      reset(); row.append(actions); list.append(row);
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
  const form = el("form", "project-form");
  const heading = el("h2", "", project ? t("projects.manage") : t("projects.new")); heading.id = "project-dialog-title";
  dialog.setAttribute("aria-labelledby", heading.id);
  const top = el("div", "project-dialog-head");
  const close = button("×", () => dialog.close(), "project-manage"); close.setAttribute("aria-label", t("projects.cancel"));
  top.append(heading, close);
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
  const hint = el("p", "project-note", t("projects.hint"));
  const search = el("input", "p-input"); search.type = "search"; search.placeholder = t("projects.search"); search.setAttribute("aria-label", t("projects.search"));
  // Filtering members must not implicitly submit pending membership changes.
  search.addEventListener('keydown', ev => {
    if (ev.key === 'Enter' && !ev.isComposing) ev.preventDefault();
  });
  const picker = el("div", "project-picker");
  const available = chats().filter(s => s.projectWorker !== true);
  const initial = new Set(project?.sessionIds || []), selected = new Set(initial);
  const checkRows = [];
  for (const s of available) {
    const row = el("label", "project-option");
    const check = el("input"); check.type = "checkbox"; check.checked = selected.has(s.instanceId);
    check.addEventListener("change", () => { if (check.checked) selected.add(s.instanceId); else selected.delete(s.instanceId); });
    const body = el("span", "project-option-body");
    body.append(el("span", "", s.title || t("untitled")));
    const previous = groups.find(p => p.id !== project?.id && p.sessionIds.includes(s.instanceId));
    body.append(el("small", "", previous ? t("projects.moveFrom", { name: previous.name }) : s.cwd || ""));
    row.append(check, body); picker.append(row);
    checkRows.push({ row, text: `${s.title || ""} ${s.cwd || ""}`.toLowerCase() });
  }
  const noMatches = el("p", "project-note", t("projects.noMatches")); noMatches.hidden = available.length > 0; picker.append(noMatches);
  search.addEventListener("input", () => {
    const q = search.value.trim().toLowerCase();
    for (const item of checkRows) item.row.hidden = !item.text.includes(q);
    noMatches.hidden = checkRows.some(item => !item.row.hidden);
  });
  const status = el("p", "project-error"); status.setAttribute("role", "alert");
  const footer = el("div", "project-footer");
  let busy = false, deleting = false;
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
  const addConversation = project?.cwd ? button(t("projects.addNewConversation"), () => {
    if (busy || picking || deleting) return;
    // The shortcut closes this editor and opens a chat against the saved project.
    if (name.value !== initialName || cwd.value !== initialRoot || selected.size !== initial.size ||
        [...initial].some(id => !selected.has(id))) {
      status.textContent = t('projects.saveBeforeAdding');
      status.scrollIntoView({ block: 'nearest' });
      return;
    }
    currentDialog.addEventListener("close", () => newProjectChat(project), { once: true });
    currentDialog.close();
  }, "project-button project-add-conversation") : null;
  const remove = project ? button(t("projects.delete"), () => {
    if (!deleting) {
      deleting = true; heading.textContent = t("projects.delete"); remove.textContent = t("projects.confirmDelete");
      clearAddHint();
      name.readOnly = true;
      roles.hidden = hint.hidden = search.hidden = picker.hidden = save.hidden = directoryLabel.hidden = directoryHint.hidden = browse.hidden = true;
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
      const result = await request(body);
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
      if (body.action === "delete" && body.deleteConversations) {
        ++statusGeneration; void pollStatus();
        document.dispatchEvent(new CustomEvent("ash:sessions-changed"));
      }
    }
    finally { setBusy(false); }
  }
  form.addEventListener("submit", ev => {
    ev.preventDefault();
    if (deleting) return; // Only the explicit confirmation button deletes a project.
    if (!name.value.trim()) { name.focus(); return; }
    if (!cwd.value.trim()) { cwd.focus(); return; }
    const add = [...selected].filter(id => !initial.has(id));
    const remove = [...initial].filter(id => !selected.has(id));
    const rootChanged = cwd.value !== initialRoot;
    // An edit always writes the name. Don't undo another window's rename when only changing members.
    if (project && !rootChanged && name.value.trim() === initialName.trim()) {
      void persist({ action: 'members', id: project.id, add, remove });
      return;
    }
    void persist({ action: project ? 'edit' : 'create', id: project?.id, name: name.value, add, remove,
      ...(!project || rootChanged ? { cwd: cwd.value } : {}) });
  });
  form.append(top, nameLabel, directoryLabel, browse, directoryHint, hint, search, picker, roles, deleteOptions, status, footer); dialog.append(form);
  if (project) savedRoles(project.id, roles, () => !busy && !picking && !deleting, setBusy);
  if (addConversation) {
    form.insertBefore(addConversation, search);
    form.addEventListener('input', ev => { if (ev.target !== search) clearAddHint(); });
  }
  // Modal keyboard actions must not reach global shortcuts (Escape cancels a turn).
  dialog.addEventListener("keydown", ev => ev.stopPropagation());
  dialog.addEventListener("cancel", ev => { if (busy) ev.preventDefault(); });
  dialog.addEventListener("close", () => { currentDialog.remove(); dialog = null; if (opener?.isConnected) opener.focus(); else document.getElementById("project-create")?.focus(); });
  document.body.append(dialog); dialog.showModal(); name.focus();
}
if (root) {
  effect(() => { allSessions.value; activeSessionId.value; networkPolicy.value; render(); });
  features.subscribe(({ features: catalog }) => {
    progressSelection = selectProjectProgress(catalog);
    syncProjectProgress();
    render();
  });
  document.addEventListener("langchange", () => { syncProjectProgress(); render(); });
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
