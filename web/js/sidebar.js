import { conversationEntries } from './extensions/entry-state.js';
import { sessionAttention } from './project-status.js';
import { directoryLabels } from './directory-labels.js';
import { networkPolicy, saveNetworkPolicy } from "./network-settings.js";
import { initUnifiedSidebarSearch } from "./sidebar-unified-search.js";
import { createProject, showProjects, sidebarProjects, loadSidebarProjects, revealSidebarProject } from "./projects.js";
import { escape } from "./utils.js";
import { homeDir, headerTopic } from "./state.js";
import { effect, untracked } from "../vendor/signals-core.js";
import { activeSessionId, switchTo, spaEnabled, sessions, openTab, openTabs, closeTab, setSessionKind } from "./session-manager.js";
import { getSession, setSessions, updateSession, pinnedIds, allSessions, bump } from "./store.js";
import { t } from "./i18n.js";
import { icon } from './icons.js';
import { toast } from "./toast.js";

const sessionList = document.getElementById("sessions");
const sessionTopic = document.getElementById("session-topic");
const createButton = document.getElementById("sidebar-create");
const ordinaryToggle = document.getElementById("ordinary-toggle");
const ordinaryCount = document.getElementById("ordinary-count");
const foldedKey = "ash.ordinary-folded";
function setOrdinaryFolded(folded) {
  if (sessionList) sessionList.hidden = folded;
  ordinaryToggle?.setAttribute("aria-expanded", String(!folded));
}
try { setOrdinaryFolded(localStorage.getItem(foldedKey) === '1'); } catch {}
ordinaryToggle?.addEventListener('click', () => {
  setOrdinaryFolded(!sessionList.hidden);
  try { localStorage.setItem(foldedKey, sessionList.hidden ? '1' : '0'); } catch {}
});

let sidebarActionDialog;
let pendingConfirmation = null;
let pinPending = null;

const restoreActionFocus = (opener, fallback = null, closedDialog = null, ownedFocus = false) => {
  const focused = document.activeElement;
  // A closed native dialog can briefly retain focus when its opener was removed.
  if (!ownedFocus && focused && focused !== document.body && focused !== opener && !closedDialog?.contains(focused)) return;
  for (const target of [opener, fallback]) {
    if (!target?.isConnected || target.closest("[hidden], [inert]") || !target.getClientRects().length) continue;
    target.focus({ preventScroll: true });
    if (document.activeElement === target) break;
  }
};

const preventRepeatedActivation = (ev) => {
  if (ev.repeat && (ev.key === "Enter" || ev.key === " ")) ev.preventDefault();
};

const sidebarActionBusy = () => pendingConfirmation !== null || pinPending !== null;

export const confirmSidebarAction = (opener, list, id, action, question, run, detail = '', fallbackFocus = null) => {
  if (sidebarActionBusy()) return;
  if (!sidebarActionDialog) {
    const dialog = document.createElement("dialog");
    dialog.className = "sidebar-action-dialog project-dialog";
    dialog.setAttribute("aria-labelledby", "sidebar-action-title");
    dialog.innerHTML = `<div class="project-form">
      <h2 id="sidebar-action-title"></h2>
      <p id="sidebar-action-detail" class="project-note" hidden></p>
      <div class="project-footer">
        <span role="status"></span>
        <button type="button" class="p-btn" autofocus></button>
        <button type="button" class="p-btn-danger"></button>
      </div>
    </div>`;
    const title = dialog.querySelector("h2");
    const status = dialog.querySelector('[role="status"]');
    const [cancel, confirm] = dialog.querySelectorAll("button");
    let running = false;
    const finish = (preferredFocus = null) => {
      const action = pendingConfirmation;
      const ownedFocus = !!action.fallbackFocus && dialog.contains(document.activeElement);
      dialog.close();
      pendingConfirmation = null;
      const replacement = !action.opener.isConnected && action.list
        .querySelector(`li[data-session-id="${CSS.escape(action.id)}"]`)
        ?.querySelector(`.${action.opener.classList[0]}`);
      restoreActionFocus(replacement || action.opener, preferredFocus || action.fallbackFocus?.() || document.getElementById("ordinary-toggle"), dialog, ownedFocus);
    };
    const dismiss = () => { if (pendingConfirmation && !running) finish(); };
    cancel.addEventListener("click", dismiss);
    dialog.addEventListener("keydown", (ev) => {
      ev.stopPropagation();
      preventRepeatedActivation(ev);
    });
    // Consume Escape until release, even if a pending action finishes while
    // the key is held. A new press outside the dialog works as usual.
    let ownsEscape = false;
    document.addEventListener("keydown", (ev) => {
      if (ev.key !== "Escape") return;
      if (!ev.repeat || dialog.open) ownsEscape = dialog.open;
      if (!ownsEscape) return;
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }, true);
    document.addEventListener("keyup", (ev) => {
      if (ev.key !== "Escape" || !ownsEscape) return;
      ownsEscape = false;
      ev.stopImmediatePropagation();
      dismiss();
    }, true);
    dialog.addEventListener("cancel", (ev) => {
      ev.preventDefault();
      dismiss();
    });
    confirm.addEventListener("click", async () => {
      if (!pendingConfirmation || running) return;
      running = true;
      for (const button of [cancel, confirm]) button.setAttribute("aria-disabled", "true");
      status.textContent = t("loading");
      let preferredFocus;
      try {
        preferredFocus = await pendingConfirmation.run();
      } catch (err) {
        toast(String(err?.message || t("error")), { type: "error" });
      } finally {
        running = false;
        for (const button of [cancel, confirm]) button.removeAttribute("aria-disabled");
        status.textContent = "";
        finish(preferredFocus);
      }
    });
    document.body.appendChild(dialog);
    sidebarActionDialog = { dialog, title, detail: dialog.querySelector('#sidebar-action-detail'), cancel, confirm };
  }
  const ui = sidebarActionDialog;
  ui.title.textContent = question;
  ui.detail.textContent = detail;
  ui.detail.hidden = !detail;
  if (detail) ui.dialog.setAttribute('aria-describedby', ui.detail.id);
  else ui.dialog.removeAttribute('aria-describedby');
  ui.cancel.textContent = t("cancel");
  ui.confirm.textContent = action;
  pendingConfirmation = { opener, list, id, run, fallbackFocus };
  ui.dialog.showModal();
  ui.cancel.focus();
};

const sidebarActionTitle = (session) => {
  const title = getSession(session.instanceId)?.title ?? session.title;
  return title && title !== session.instanceId ? title : t("untitled");
};

let disarmAction = null;
const pendingActions = new Set();
const bindSidebarConfirmation = (button, list, session, label, message, run) => {
  const id = session.instanceId;
  const original = button.title;
  const link = () => button.closest('li')?.querySelector('a');
  let timer;
  const reset = () => {
    clearTimeout(timer);
    if (disarmAction !== reset) return;
    disarmAction = null;
    button.removeAttribute('data-confirm');
    link()?.removeAttribute('data-confirm');
    button.title = original;
    button.setAttribute('aria-label', original);
    document.removeEventListener('pointerdown', outside, true);
    window.removeEventListener('blur', reset);
  };
  const outside = ev => { if (!button.contains(ev.target)) reset(); };
  button.setAttribute('aria-label', original);
  button.addEventListener('blur', reset);
  button.addEventListener('keydown', ev => {
    preventRepeatedActivation(ev);
    if (ev.key === 'Escape' && disarmAction === reset) { ev.preventDefault(); ev.stopPropagation(); reset(); }
  });
  button.addEventListener('click', async ev => {
    ev.preventDefault();
    ev.stopPropagation();
    if (pendingActions.has(id) || !list.contains(button)) return;
    if (disarmAction !== reset) {
      disarmAction?.();
      disarmAction = reset;
      button.dataset.confirm = t(label) + '?';
      link()?.setAttribute('data-confirm', button.dataset.confirm);
      button.title = t(message, { title: sidebarActionTitle(session) });
      button.setAttribute('aria-label', button.title);
      document.addEventListener('pointerdown', outside, true);
      window.addEventListener('blur', reset);
      timer = setTimeout(reset, 3000);
      return;
    }
    reset();
    pendingActions.add(id);
    try { await run(); }
    catch (err) { toast(String(err?.message || t('error')), { type: 'error' }); }
    finally { pendingActions.delete(id); }
  });
};

const syncPinButton = (button, id, isPinned) => {
  const pending = pinPending === id;
  button.classList.toggle("pinned", isPinned);
  button.setAttribute('aria-pressed', String(isPinned));
  button.title = pending ? `${t(isPinned ? "unpin" : "pin")} — ${t("loading")}` : t(isPinned ? "unpin" : "pin");
  button.setAttribute("aria-busy", String(pending));
  button.setAttribute("aria-disabled", String(pending));
};

export const setSessionTopic = (title) => { headerTopic.value = title ?? ""; };

if (sessionTopic) {
  effect(() => {
    sessionTopic.textContent = headerTopic.value;
    sessionTopic.dataset.empty = t("untitled");
  });
}

let sessionsHash = "";
let fullHashCache = "";
// Content-level hash of the last list pushed into the store (excludes
// volatile timestamps). Gates store Map replacement so downstream
// allSessions subscribers are not woken by turn-end lastModified bumps.
let storeContentHash = "";
// Last list fetched from /sessions, reused when only local state changes.
let lastSessionsList = null;
// Session currently being renamed inline — reconcile skips its row so a
// background turn's refresh can't destroy the input mid-edit.
let editingId = null;

export { setSessions } from "./store.js";

effect(() => {
  const id = activeSessionId.value;
  const s = id ? getSession(id) : null;
  if (!s) return;
  const hasTitle = s.title && s.title !== s.instanceId;
  setSessionTopic(hasTitle ? s.title : "");
});

let sessionLabels = new Map();
const shortenCwd = cwd => sessionLabels.get(cwd) ?? directoryLabels([cwd]).get(cwd) ?? '';

const sideEmpty = () => {
  const li = document.createElement("li");
  li.className = "side-empty";
  li.textContent = t("sidebar.noConversations");
  return li;
};

const openedAt = Date.now();
const seenErrors = new Map();
const attentionFor = s => sessionAttention(s, activeSessionId.peek(), seenErrors.get(s.instanceId), openedAt);
function sessionTimeLabel(session) {
  const ts = session.lastModified ?? session.startedAt;
  const status = attentionFor(session);
  const attention = !!status;
  if (!attention && !ts) return '';
  const text = attention ? t(status === 'approval' ? 'projects.status.approval' : 'sidebar.needsAttention') : relativeTime(ts);
  return `<span class="session-time${attention ? ' needs-attention' : ''}" title="${ts ? escape(new Date(ts).toLocaleString()) : ''}">${escape(text)}</span>`;
}
const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();

const bucketKey = (ts) => {
  if (!ts) return "older";
  const today = startOfDay(new Date());
  const day = startOfDay(new Date(ts));
  const diff = Math.floor((today - day) / 86400000);
  if (diff <= 0) return "today";
  if (diff === 1) return "yesterday";
  if (diff < 7) return "thisweek";
  if (diff < 30) return "thismonth";
  return "older";
};

const BUCKET_ORDER = ["today", "yesterday", "thisweek", "thismonth", "older"];

const relativeTime = (ts) => {
  if (!ts) return "";
  const sec = Math.floor((Date.now() - ts) / 1000);
  if (sec < 60) return t("sidebar.justNow");
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d`;
  const wk = Math.floor(day / 7);
  if (wk < 5) return `${wk}w`;
  const mo = Math.floor(day / 30);
  if (mo < 12) return `${mo}mo`;
  return `${Math.floor(day / 365)}y`;
};

// Only ordinary rows mounted in this list are targets for live status frames.
const sessionRows = new Map();

/**
 * Update the status indicator on a specific session's tab.
 * Called from sse.js on processing-start / processing-done for the
 * session that emitted the frame (which may be a background session).
 */
export const setSessionStatus = (sid, status) => {
  if (!sid) return;
  const li = sessionRows.get(sid);
  if (!li || li.parentNode !== sessionList) return;
  li.classList.remove("session-streaming", "session-unread");
  if (status) li.classList.add(status);
};

// Narrow-sidebar Escape is handled in document capture (prefs.js). Let the
// focused inline editor own that key before the drawer closes and blurs it.
window.addEventListener("keydown", (ev) => {
  if (ev.key !== 'Escape' || !window.matchMedia?.('(max-width: 700px)').matches) return;
  if (disarmAction && ev.target?.matches?.('#sessions button[data-confirm]')) {
    ev.preventDefault();
    ev.stopPropagation();
    disarmAction();
    return;
  }
  if (ev.target?.matches?.('.session-title-edit')) ev.target._onSidebarRenameKey?.(ev);
}, true);

const startTitleEdit = (li, instanceId, currentTitle) => {
  sessionList.querySelectorAll(".session-title-edit").forEach((el) => el.remove());
  sessionList.querySelectorAll(".session-title").forEach((el) => el.style.display = "");

  const titleSpan = li.querySelector(".session-title");
  if (!titleSpan) return;
  titleSpan.style.display = "none";

  const input = document.createElement("input");
  input.type = "text";
  input.className = "session-title-edit";
  input.value = currentTitle;
  input.maxLength = 100;
  titleSpan.insertAdjacentElement("afterend", input);
  input.focus();
  input.select();
  editingId = instanceId;

  const commit = async () => {
    // A newer edit superseded this one — restore the row and bail.
    if (editingId !== instanceId) {
      input.remove();
      titleSpan.style.display = "";
      return;
    }
    editingId = null;
    const val = input.value.trim();
    input.remove();
    titleSpan.style.display = "";
    if (val && val !== currentTitle) {
      try {
        const response = await fetch(`/${instanceId}/title`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ title: val }),
        });
        if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
      } catch (err) { toast(String(err?.message ?? err), { type: "error" }); }
    }
    // Editing over — resume normal refreshes, pick up skipped updates.
    renderSessions();
  };

  let composing = false;
  input.addEventListener("compositionstart", () => { composing = true; });
  input.addEventListener("compositionend", () => { composing = false; });
  input.addEventListener("blur", commit);
  const onRenameKey = (ev) => {
    if (composing || ev.isComposing || ev.keyCode === 229) {
      // Let the IME handle the key without forwarding it to app shortcuts.
      ev.stopPropagation();
      return;
    }
    if (ev.key === "Enter") { ev.preventDefault(); input.blur(); }
    if (ev.key === "Escape") { ev.stopPropagation(); input.value = currentTitle; input.blur(); }
  };
  input._onSidebarRenameKey = onRenameKey;
  input.addEventListener("keydown", onRenameKey);
};

const networkSaving = new Set();
const updateNetworkButton = button => {
  const id = button.dataset.sessionId, policy = networkPolicy.peek();
  const enabled = policy?.sessions?.[id] ?? policy?.proxyEnabled ?? true;
  button.disabled = !policy || networkSaving.has(id);
  button.dataset.enabled = String(enabled); button.ariaPressed = String(enabled);
  button.title = `${t(enabled ? "network.on" : "network.off")} · ${t(policy?.sessions?.[id] === undefined ? "network.inherit" : "network.custom")}\n${t("network.tabHint")}`;
  button.ariaLabel = button.title;
  button.innerHTML = icon(enabled ? 'proxy' : 'direct');
  const label = document.createElement('span');
  label.textContent = t(enabled ? 'network.on' : 'network.off');
  button.append(label);
};
const refreshNetworkButtons = () => sessionList?.querySelectorAll(".session-proxy").forEach(updateNetworkButton);
const createNetworkButton = id => {
  const button = document.createElement("button"); button.type = "button"; button.className = "session-proxy"; button.dataset.sessionId = id;
  const change = async (ev, inherit = false) => {
    ev.preventDefault(); ev.stopPropagation();
    if (!networkPolicy.peek() || networkSaving.has(id)) return;
    const policy = networkPolicy.peek(), enabled = policy.sessions[id] ?? policy.proxyEnabled;
    networkSaving.add(id); updateNetworkButton(button);
    try { await saveNetworkPolicy(inherit ? null : !enabled, id); }
    catch (e) { toast(t("network.failed"), { type: "error", detail: String(e) }); }
    // Filtering may have replaced the original row while saving. Refresh the
    // visible controls so its replacement also leaves the pending state.
    finally { networkSaving.delete(id); refreshNetworkButtons(); }
  };
  button.addEventListener("click", ev => { void change(ev); });
  button.addEventListener("contextmenu", ev => { void change(ev, true); });
  updateNetworkButton(button); return button;
};
effect(() => {
  networkPolicy.value;
  refreshNetworkButtons();
});

function renderSessionLabel(link, directory, session) {
  const { title, instanceId, cwd } = session;
  const name = title && title !== instanceId ? title : t('untitled');
  link.title = cwd ? `${name}\n${cwd}` : name;
  link.innerHTML = `<span class="session-title">${escape(name)}</span>${sessionTimeLabel(session)}`;
  directory.hidden = !cwd;
  directory.title = cwd || '';
  directory.textContent = cwd ? shortenCwd(cwd) : '';
}

const renderSessionItem = (s, isPinned = false) => {
  const li = document.createElement("li");
  li.dataset.sessionId = s.instanceId;
  const isCurrent = s.instanceId === activeSessionId.peek();
  if (isCurrent) li.className = "current";
  if (s.isProcessing) li.classList.add("session-streaming");
  else if (s.hasUnread) li.classList.add("session-unread");

  const a = document.createElement("a");
  a.href = `/${s.instanceId}/`;
  a.addEventListener("click", (ev) => {
    // Cmd/Ctrl/Shift-click → browser default (new tab/window).
    if (ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    if (spaEnabled()) {
      ev.preventDefault();
      switchTo(s.instanceId);
    } else if (s.instanceId !== activeSessionId.peek()) {
      document.body.classList.add("exiting");
    } else {
      ev.preventDefault();
    }
  });
  const directory = document.createElement('div');
  directory.className = 'session-cwd p-popover-head';
  renderSessionLabel(a, directory, s);
  li.appendChild(a);

  const statusDot = document.createElement("span");
  statusDot.className = "session-status";
  li.appendChild(statusDot);

  const editBtn = document.createElement("button");
  editBtn.className = "session-edit";
  editBtn.title = t("edit.title");
  editBtn.innerHTML = icon('edit', {size: 'mic'});
  editBtn.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    startTitleEdit(li, s.instanceId, (getSession(s.instanceId)?.title ?? s.title) || "");
  });

  const close = document.createElement("button");
  close.className = "session-close";
  close.title = t("close.session");
  close.innerHTML = icon('close', {size: 'mic'});
  bindSidebarConfirmation(close, sessionList, s, "close", "close.session.confirm", async () => {
    const response = await fetch(`/${s.instanceId}/`, { method: "DELETE" });
    if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);
    document.dispatchEvent(new Event('ash:sessions-changed'));
    if (openTabs.peek().includes(s.instanceId)) closeTab(s.instanceId);
    const closingActive = s.instanceId === activeSessionId.peek();
    if (closingActive && spaEnabled()) {
      // Pick another session to land on. Prefer one we've already preloaded,
      // otherwise the first item in the sidebar that isn't being deleted.
      let nextId = null;
      for (const id of sessions.keys()) {
        if (id && id !== s.instanceId) { nextId = id; break; }
      }
      if (!nextId) {
        for (const li of sessionList.querySelectorAll("li[data-session-id]")) {
          const id = li.dataset.sessionId;
          if (id && id !== s.instanceId) { nextId = id; break; }
        }
      }
      if (nextId) {
        // Remove old session BEFORE switching — unregisterSession
        // clears activeSessionId in disconnectedCallback if the
        // deleted session matches.
        sessions.get(s.instanceId)?.remove();
        switchTo(nextId);
        await queueRefresh();
        return document.getElementById("query");
      } else {
        window.location.href = "/";
      }
    } else if (closingActive) {
      window.location.href = "/";
    } else {
      sessions.get(s.instanceId)?.remove();
      await queueRefresh();
    }
  });

  // Archive button — moves a session to the archive list.
  const archiveBtn = document.createElement("button");
  archiveBtn.className = "session-archive-btn";
  archiveBtn.title = t("archive");
  archiveBtn.innerHTML = icon('archive', {size: 'mic'});
  bindSidebarConfirmation(archiveBtn, sessionList, s, "archive", "archive.confirm", async () => {
    const response = await fetch("/api/sessions/archive", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id: s.instanceId }),
    });
    if (!response.ok) throw new Error(await response.text() || `HTTP ${response.status}`);

    // Capture before remove() since unregisterSession clears activeSessionId.
    const wasActive = s.instanceId === activeSessionId.peek();
    const inTabs = openTabs.peek().includes(s.instanceId);
    if (inTabs) closeTab(s.instanceId);
    sessions.get(s.instanceId)?.remove();

    // closeTab already handles switching for open-tab sessions.
    // Navigate here only when the archived session was active but not in tabs.
    if (wasActive && !inTabs) {
      let nextId = null;
      for (const id of sessions.keys()) {
        if (id && id !== s.instanceId) { nextId = id; break; }
      }
      if (!nextId) {
        for (const li of sessionList.querySelectorAll("li[data-session-id]")) {
          const id = li.dataset.sessionId;
          if (id && id !== s.instanceId) { nextId = id; break; }
        }
      }
      if (nextId) {
        switchTo(nextId);
      } else {
        window.location.href = "/";
      }
    }
    // Refresh the open archive drawer too, and await the same queued list
    // refresh before returning focus from the confirmation dialog.
    document.dispatchEvent(new Event('ash:sessions-changed'));
    await queueRefresh();
  });

  // Pin button — keeps session at top of list.
  const pinBtn = document.createElement("button");
  pinBtn.className = "session-pin-btn";
  pinBtn.innerHTML = icon('pin', {size: 'mic'});
  pinBtn.addEventListener("keydown", preventRepeatedActivation);
  pinBtn.addEventListener("click", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (sidebarActionBusy()) return;
    const id = s.instanceId;
    const wasPinned = pinnedIds.peek().has(id);
    const hadFocus = document.activeElement === pinBtn;
    pinPending = id;
    syncPinButton(pinBtn, id, wasPinned);
    try {
      const response = await fetch(`/${id}/pin`, { method: "POST" });
      if (!response.ok) throw new Error();
      const result = await response.json();
      if (result.pinned === wasPinned || typeof result.pinned !== "boolean") throw new Error();
      ++pinReadSeq;
      const confirmed = new Set(pinnedIds.peek());
      if (result.pinned) confirmed.add(id); else confirmed.delete(id);
      pinnedIds.value = confirmed;
      await renderSessions(true, { fromCache: true });
    } catch {
      toast(`${t(wasPinned ? "unpin" : "pin")} — ${t("error")}`, { type: "error" });
    } finally {
      pinPending = null;
      const current = sessionList.querySelector(`li[data-session-id="${CSS.escape(id)}"] .session-pin-btn`);
      if (current) syncPinButton(current, id, pinnedIds.peek().has(id));
      if (hadFocus) restoreActionFocus(current || pinBtn);
    }
  });
  syncPinButton(pinBtn, s.instanceId, isPinned);

  // Change directory button
  const cwdBtn = document.createElement("button");
  cwdBtn.className = "session-cwd-btn";
  cwdBtn.title = t("change.dir");
  cwdBtn.disabled = s.supportsCwdChange === false;
  cwdBtn.innerHTML = icon('folder', {size: 'mic'});
  cwdBtn.addEventListener("click", async (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    let cwd = null;
    if (window.electronAPI?.pickDirectory) {
      const data = await window.electronAPI.pickDirectory();
      if (data.cancelled || !data.cwd) return;
      cwd = data.cwd;
    } else {
      const r = await fetch("/pick-dir");
      if (!r.ok) return;
      const data = await r.json();
      if (!data.cwd || data.cancelled) return;
      cwd = data.cwd;
    }
    if (cwd) {
      try {
        const response = await fetch(`/${s.instanceId}/cwd`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cwd }),
        });
        if (!response.ok) throw new Error(await response.text());
        renderSessions();
      } catch (err) { toast(String(err?.message ?? err), { type: "error" }); }
    }
  });

  const actions = document.createElement('span');
  actions.className = 'session-actions';
  const more = document.createElement('button');
  more.type = 'button'; more.className = 'session-more';
  more.title = t('projects.chatActions'); more.setAttribute('aria-label', more.title);
  more.innerHTML = icon('more');
  const menu = document.createElement('div');
  menu.className = 'session-menu p-popover';
  menu.setAttribute('popover', 'auto');
  menu.setAttribute('data-sidebar-action-menu', '');
  more.setAttribute('aria-expanded', 'false');
  // Mark the trigger as an invoker so light-dismiss does not close and
  // immediately reopen the menu when the user clicks the same button.
  more.popoverTargetElement = menu;
  more.addEventListener('click', ev => {
    ev.preventDefault(); ev.stopPropagation();
    if (menu.matches(':popover-open')) { menu.hidePopover(); return; }
    // Touch layouts keep only More in the row. Reuse the real controls so
    // both layouts share pin state, pending requests and rename behavior.
    if (editBtn.parentNode === actions && !editBtn.offsetWidth) directory.after(pinBtn, editBtn);
    menu.showPopover({source:more});
    const anchor = more.getBoundingClientRect();
    menu.style.left = Math.max(8, Math.min(anchor.right - menu.offsetWidth, innerWidth - menu.offsetWidth - 8)) + 'px';
    menu.style.top = Math.max(8, anchor.bottom + menu.offsetHeight + 8 <= innerHeight ? anchor.bottom : anchor.top - menu.offsetHeight) + 'px';
    menu.querySelector('button:not(:disabled)')?.focus({preventScroll:true});
  });
  menu.addEventListener('toggle', () => {
    const open = menu.matches(':popover-open');
    more.setAttribute('aria-expanded', String(open));
    if (!open && editBtn.parentNode === menu) more.before(pinBtn, editBtn);
  });
  menu.addEventListener('keydown', ev => {
    if (ev.key !== 'Escape') return;
    ev.preventDefault(); ev.stopPropagation(); menu.hidePopover(); more.focus({preventScroll:true});
  });
  menu.addEventListener('click', ev => {
    if (ev.target.closest('.session-cwd-btn,.session-edit,.session-pin-btn')) menu.hidePopover();
  }, true);
  cwdBtn.append(cwdBtn.title); archiveBtn.append(archiveBtn.title); close.append(close.title);
  actions.append(pinBtn, editBtn, more);
  menu.append(directory, cwdBtn);
  if ((s.kind ?? 'agent') === 'agent') menu.append(createNetworkButton(s.instanceId));
  const separator = document.createElement('hr'); separator.className = 'p-popover-sep';
  menu.append(archiveBtn, separator, close);
  li.append(actions, menu);

  sessionList.appendChild(li);
  sessionRows.set(s.instanceId, li);
  return li;
};

  const updateSessionItemInPlace = (li, s, isPinned) => {
    const a = li.querySelector("a");
    // Never rewrite a row being renamed — replacing the innerHTML would
    // destroy the edit input and blur-commit a half-typed title.
    if (a && li.dataset.sessionId !== editingId) {
      renderSessionLabel(a, li.querySelector('.session-cwd'), s);
    }
    li.className = "";
    if (isPinned) li.classList.add("session-pinned");
    if (s.isProcessing) li.classList.add("session-streaming");
    else if (s.hasUnread) li.classList.add("session-unread");
    if (s.instanceId === activeSessionId.peek()) li.classList.add("current");
    li.dataset.isPinned = isPinned ? "1" : "0";

    const networkButton = li.querySelector(".session-proxy");
    if ((s.kind ?? 'agent') !== 'agent') networkButton?.remove();
    else if (networkButton) updateNetworkButton(networkButton);
    else li.querySelector('.session-menu')?.insertBefore(createNetworkButton(s.instanceId), li.querySelector('.session-archive-btn'));
    const pinBtn = li.querySelector(".session-pin-btn");
    if (pinBtn) syncPinButton(pinBtn, s.instanceId, isPinned);
  };

// Fetch the pinned set and update the store signal only when it actually
// changed. Returns true on change so callers can trigger a rebuild.
let pinReadSeq = 0;
const refreshPinned = async (render) => {
  const read = ++pinReadSeq;
  try {
    const pinnedRes = await fetch("/api/sessions/pinned", { cache: "no-store" });
    if (!pinnedRes.ok) return false;
    const data = await pinnedRes.json();
    if (read !== pinReadSeq || !Array.isArray(data.pinned)) return false;
    const next = new Set(data.pinned);
    const cur = pinnedIds.peek();
    if (next.size === cur.size && [...next].every((id) => cur.has(id))) return false;
    pinnedIds.value = next;
    if (render !== sessionsRenderSeq) {
      // A newer render may have reused the inventory without reading pins.
      fullHashCache = '';
      void renderSessions(false, { fromCache: true });
    }
    return true;
  } catch { return false; }
};

// The row can already exist (push) or be mounted by a later list refresh.
// Reveal once, without transferring focus away from the new draft.
let pendingCreatedId = '';
function revealCreatedRow() {
  if (!pendingCreatedId) return;
  if (activeSessionId.peek() !== pendingCreatedId || sessionList.hidden || findOpen) {
    pendingCreatedId = '';
    return;
  }
  const row = sessionList.querySelector(`li[data-session-id="${CSS.escape(pendingCreatedId)}"]`);
  if (!row) return;
  pendingCreatedId = '';
  row.scrollIntoView({ block: 'nearest' });
}

let sessionsFetchSeq = 0;
let sessionsRenderSeq = 0;
const renderSessions = async (force = false, opts = null) => {
  try {
    // Local attention and entry changes can reuse the latest fetched list.
    let list;
    if (opts?.snapshot) {
      ++sessionsFetchSeq; // The project inventory supersedes outstanding sidebar reads.
      list = lastSessionsList = opts.snapshot;
    } else if (opts?.fromCache && lastSessionsList) {
      list = lastSessionsList;
    } else {
      const request = ++sessionsFetchSeq;
      const response = await fetch("/sessions", { cache: "no-store" });
      if (!response.ok) return;
      list = await response.json();
      if (request !== sessionsFetchSeq || !Array.isArray(list)) return;
      lastSessionsList = list;
    }
    const render = ++sessionsRenderSeq;
    // Explicit pinned refresh (fallback poll): pin state lives outside the
    // content hash, so a change made in another window must force a rebuild.
    if (opts?.refreshPinned && await refreshPinned(render)) force = true;
    if (render !== sessionsRenderSeq) return;
    const fullHash = JSON.stringify(list.map((s) => [
      s.instanceId, s.title, s.cwd, s.isProcessing, s.hasUnread, s.lastModified, s.startedAt, s.kind ?? "agent", s.projectId,
      s.projectExternal, s.model, s.provider, s.thinkingLevel, s.waitingApproval, s.queuedCount, s.lastTurnError, s.lastTurnErrorAt, s.readOnlyContext, s.supportsCwdChange,
    ]));
    if (!force && fullHash === fullHashCache) return;
    const live = new Set(list.filter(s => s.lastTurnError).map(s => s.instanceId));
    for (const id of seenErrors.keys()) if (!live.has(id)) seenErrors.delete(id);
    const activeError = list.find(s => s.lastTurnErrorAt && s.instanceId === activeSessionId.peek());
    if (activeError) seenErrors.set(activeError.instanceId, activeError.lastTurnErrorAt);
    sessionLabels = directoryLabels(list.map(s => s.cwd));

    // Content-level gate for the store: replacing the Map wakes every
    // allSessions subscriber (tabs and project groups), so only
    // do it when UI-substantive fields change. lastModified bumps on every
    // turn end; those are synced into the cached objects in place instead.
    const contentHash = JSON.stringify(list.map((s) => [
      s.instanceId, s.title, s.cwd, s.isProcessing, s.hasUnread, s.kind ?? "agent", s.projectId,
      s.projectExternal, s.model, s.provider, s.thinkingLevel, s.waitingApproval, s.queuedCount, s.lastTurnError, s.lastTurnErrorAt, s.readOnlyContext, s.supportsCwdChange,
    ]));
    let storeInSync = !force && contentHash === storeContentHash;
    if (storeInSync) {
      for (const s of list) {
        if (!getSession(s.instanceId)) { storeInSync = false; break; }
      }
    }
    if (!storeInSync) {
      fullHashCache = ''; // Store changes precede the asynchronous pin refresh.
      storeContentHash = contentHash;
      // Update store with fresh data
      for (const s of list) setSessionKind(s.instanceId, s.kind ?? "agent");
      if (!opts?.snapshot) setSessions(list);
      // Refresh pinned only alongside substantive list changes (or forced
      // refreshes such as pin toggles) — not on every turn-end/title frame.
      if (!opts?.refreshPinned) await refreshPinned(render);
      if (render !== sessionsRenderSeq) return;
    } else {
      // Publish recency changes to search and invalidate older project polls.
      let changed = false;
      for (const s of list) {
        const cur = getSession(s.instanceId);
        if (cur && (cur.lastModified !== s.lastModified || cur.startedAt !== s.startedAt)) {
          cur.lastModified = s.lastModified; cur.startedAt = s.startedAt; changed = true;
        }
      }
      if (changed || findOpen) bump();
    }

    // Moving a focused rename input can blur/commit it. Reconcile after editing.
    if (editingId) {
      const editing = list.find(s => s.instanceId === editingId);
      if (editing && !editing.projectId && !conversationEntries.peek().some(e => e.sessionId === editingId)) {
        fullHashCache = ""; // Replay deferred pin/language refreshes after the edit.
        return;
      }
      editingId = null; // A row leaving this view must not strand reconciliation.
    }
    fullHashCache = fullHash;
    const entryIds = new Set(conversationEntries.peek().map(entry => entry.sessionId));
    const agentList = list.filter(s => !s.projectId && !entryIds.has(s.instanceId))
      .sort((a, b) => (b.lastModified ?? b.startedAt ?? 0) - (a.lastModified ?? a.startedAt ?? 0));
    if (ordinaryCount) ordinaryCount.textContent = String(agentList.length);
    const pinIds = pinnedIds.peek();
    const hash = JSON.stringify(agentList.map(s => [
      s.instanceId, s.title, s.cwd, sessionLabels.get(s.cwd), s.isProcessing, s.hasUnread, attentionFor(s),
      pinIds.has(s.instanceId), s.lastModified ?? s.startedAt, s.kind ?? "agent",
    ]));
    if (hash === sessionsHash) return;
    const isFirstRender = sessionsHash === "";
    sessionsHash = hash;
    if (!homeDir.value && agentList[0]?.cwd) {
      const m = agentList[0].cwd.match(/^(\/Users\/[^/]+|\/home\/[^/]+)/);
      if (m) homeDir.value = m[1];
    }
    // Suppress entrance animation for non-first renders
    if (!isFirstRender) sessionList.classList.add("no-anim");

    // Build list in-place: update existing items, insert new ones, remove stale.
    // Avoids replaceChildren which causes a visible flash.
    const existingItems = new Map();
    for (const li of sessionList.querySelectorAll("li[data-session-id]")) {
      existingItems.set(li.dataset.sessionId, li);
    }

    // Pinned items precede the time buckets.
    const buildOrder = [], pinnedItems = [], restByBucket = new Map();
    for (const s of agentList) {
      if (pinIds.has(s.instanceId)) pinnedItems.push(s);
      else {
        const key = bucketKey(s.lastModified ?? s.startedAt);
        if (!restByBucket.has(key)) restByBucket.set(key, []);
        restByBucket.get(key).push(s);
      }
    }
    if (pinnedItems.length) {
      buildOrder.push({ kind: "head", text: t("pinned") });
      for (const s of pinnedItems) buildOrder.push({ kind: "item", session: s, pinned: true });
    }
    for (const key of BUCKET_ORDER) {
      const items = restByBucket.get(key);
      if (!items?.length) continue;
      buildOrder.push({ kind: "head", text: t("bucket." + key), count: items.length });
      for (const s of items) buildOrder.push({ kind: "item", session: s });
    }
    const newChildren = [];
    if (!buildOrder.length) newChildren.push(sideEmpty());
    // Walk in order, updating or creating DOM nodes.
    // Reuse rows, then move only those whose sorted position changed.
    for (const entry of buildOrder) {
      if (entry.kind === "head") {
        // Group headers are always recreated (cheap, few of them)
        const head = document.createElement("li");
        head.className = "session-group-head";
        head.dataset.headerKey = entry.text;
        head.textContent = entry.text;
        if (entry.count != null) {
          const count = document.createElement("span");
          count.className = "bucket-count";
          count.textContent = String(entry.count);
          head.appendChild(count);
        }
        newChildren.push(head);
      } else {
        const s = entry.session;
        const existing = existingItems.get(s.instanceId);
        if (existing) {
          updateSessionItemInPlace(existing, s, !!entry.pinned);
          newChildren.push(existing);
          existingItems.delete(s.instanceId);
        } else {
          const li = renderSessionItem(s, !!entry.pinned);
          // Stagger only the first few rows. A deep search result must be
          // visible immediately even if the list was just mounted or unfolded.
          if (isFirstRender && newChildren.length <= 6) li.style.animationDelay = (newChildren.length * 0.02) + "s";
          else li.style.animation = 'none';
          newChildren.push(li);
        }
      }
    }

    // Drop departing rows on both incremental and full replacements.
    for (const id of existingItems.keys()) sessionRows.delete(id);

    // Pin toggle needs full rebuild — items change position. Skip while a
    // rename is in progress: replaceChildren would destroy the edit input.
    if (force && !editingId) {
      sessionList.replaceChildren(...newChildren);
    } else {
      // Remove stale session items and any previous empty-state row.
      for (const [, stale] of existingItems) {
        // A row being renamed is leaving the list (deleted from another
        // window, filtered out, 5-min poll). Removing a focused input does
        // not reliably fire blur on every engine, which would strand
        // editingId forever and pin reconcile to the incremental branch —
        // cancel the edit first (before remove(), so a blur that does fire
        // takes commit()'s superseded path and never POSTs a half-typed
        // title to a session that may already be gone).
        if (stale.dataset.sessionId === editingId) editingId = null;
        stale.remove();
      }
      sessionList.querySelectorAll(".side-empty").forEach((el) => el.remove());

    // Reconcile group headers: reuse existing DOM nodes, only
    // insert/remove/update text when buckets actually change.
    const oldHeaders = new Map();
    for (const h of sessionList.querySelectorAll(".session-group-head")) {
      oldHeaders.set(h.dataset.headerKey || h.textContent?.trim() || "", {
        el: h,
        countEl: h.querySelector(".bucket-count"),
      });
    }

    /** Insert `node` after `ref` only when not already at that position. */
    const insertAfter = (node, ref) => {
      const target = ref?.nextSibling || null;
      if (node === target) return; // already at correct position
      sessionList.insertBefore(node, target);
    };
    /** Insert `node` at the beginning only when not already first child. */
    const insertFirst = (node) => {
      if (node === sessionList.firstChild) return;
      sessionList.insertBefore(node, sessionList.firstChild);
    };

    let prevChild = null;
    for (const child of newChildren) {
      if (child.classList.contains("session-group-head")) {
        const key = child.dataset.headerKey || child.textContent?.trim() || "";
        const old = oldHeaders.get(key);
        if (old) {
          if (old.countEl) {
            const newCount = child.querySelector(".bucket-count");
            if (newCount) old.countEl.textContent = newCount.textContent;
          }
          if (prevChild) {
            insertAfter(old.el, prevChild);
          } else {
            insertFirst(old.el);
          }
          prevChild = old.el;
          oldHeaders.delete(key);
        } else {
          if (prevChild) {
            insertAfter(child, prevChild);
          } else {
            insertFirst(child);
          }
          prevChild = child;
        }
      } else {
        if (prevChild) insertAfter(child, prevChild);
        else insertFirst(child);
        prevChild = child;
      }
    }

    for (const [, { el }] of oldHeaders) el.remove();
    } // end incremental reconcile
    revealCreatedRow();
  } catch {

  } finally {
    if (sessionList) sessionList.classList.remove("no-anim");
  }
};

const searchToggle = document.getElementById("sidebar-search-toggle");
const sidebarContent = document.getElementById("sidebar-content");
const findPanel = document.getElementById("sidebar-find");
const findInput = document.getElementById("sidebar-find-input");
const findResults = document.getElementById("sidebar-find-results");
const findStatus = document.getElementById("sidebar-find-status");
const findClose = document.getElementById("sidebar-find-close");
const findEnabled = !!(searchToggle && sidebarContent && findPanel && findInput && findResults && findStatus);
let findOpen = false, findRequest = 0, findStatusKey = "";

const unifiedSearch = findInput && findResults ? initUnifiedSidebarSearch({
  input: findInput,
  results: findResults,
  onSelect: navigateSearchHit,
  onDismiss: () => closeFind(true),
}) : null;

function setFindStatus(key = "") {
  findStatusKey = key;
  if (findStatus) { findStatus.hidden = !key; findStatus.textContent = key ? t(key) : ""; }
}
function syncFindToggle() {
  if (!searchToggle) return;
  searchToggle.dataset.active = String(findOpen);
  searchToggle.setAttribute("aria-expanded", String(findOpen));
}
function closeFind(restoreFocus = false) {
  if (!findOpen) return;
  findOpen = false;
  ++findRequest;
  unifiedSearch.close();
  findPanel.hidden = true;
  findInput.value = "";
  findResults.scrollTop = 0;
  sidebarContent.inert = false;
  setFindStatus();
  syncFindToggle();
  if (restoreFocus) searchToggle.focus();
}
function openFind() {
  if (!findEnabled || !unifiedSearch) return;
  findOpen = true;
  sidebarContent.inert = true;
  findPanel.hidden = false;
  syncFindToggle();
  unifiedSearch.update(sidebarProjects.peek(), allSessions.peek());
  unifiedSearch.open();
  findInput.focus();
  refreshFindProjects();
}
function refreshFindProjects() {
  const request = ++findRequest;
  if (!sidebarProjects.peek().length) setFindStatus("sidebar.find.loading");
  void loadSidebarProjects().then(() => {
    if (request === findRequest) setFindStatus();
  }, () => {
    if (request === findRequest) setFindStatus("sidebar.find.partial");
  });
}
function navigateSearchHit(hit) {
  if (!findOpen) return;
  const session = hit.type === "session" ? getSession(hit.id) : null;
  if (!session && hit.type === "session") return;
  const projectId = hit.type === "project" ? hit.id : hit.projectId;
  closeFind();
  if (session && !projectId) setOrdinaryFolded(false);
  if (session) {
    if (!spaEnabled()) { window.location.href = `/${session.instanceId}/`; return; }
    switchTo(session.instanceId);
    if (window.matchMedia?.("(max-width: 700px)").matches) {
      // Reveal the owning row before hiding the mobile drawer; reopening it
      // should show the selected conversation at its original location.
      if (projectId) void revealSidebarProject(projectId, session.instanceId);
      document.dispatchEvent(new Event("ash:sidebar-conversation-opened"));
      return;
    }
  }
  searchToggle.focus({ preventScroll: true });
  if (projectId) { void revealSidebarProject(projectId, session?.instanceId ?? null); return; }
  const row = sessionList?.querySelector(`li[data-session-id="${CSS.escape(session.instanceId)}"] a`);
  row?.scrollIntoView({ block: "nearest" });
  row?.focus({ preventScroll: true });
}
searchToggle?.addEventListener("click", () => {
  if (!findEnabled) return;
  if (findOpen) closeFind(true); else openFind();
});
findClose?.addEventListener("click", () => closeFind(true));
for (const node of [findClose, searchToggle]) node?.addEventListener("keydown", ev => {
  if (!findOpen || ev.key !== "Escape" || ev.isComposing) return;
  ev.preventDefault(); ev.stopPropagation(); closeFind(true);
});
document.addEventListener("ash:sidebar-collapsed", () => closeFind());
document.addEventListener("ash:host-state-changed", event => {
  if (!findOpen) return;
  const domains = event.detail?.domains;
  if (!Array.isArray(domains) || domains.includes("projects")) refreshFindProjects();
});
effect(() => {
  const groups = sidebarProjects.value, list = allSessions.value;
  if (findOpen) unifiedSearch.update(groups, list);
});

// A membership poll may arrive without host invalidation. Project rows and
// ordinary rows must then reconcile against the same accepted inventory.
document.addEventListener('ash:project-sessions-refreshed', ({ detail }) => {
  void renderSessions(false, { snapshot: detail });
});
showProjects(true);
effect(() => {
  conversationEntries.value;
  untracked(() => renderSessions(true, { fromCache: true }));
});

// Event-driven refresh: poll on session state changes instead of blind timer.
// SSE events (title, processing) come through session-view; we hook in via
// the sidebar's own event listeners on the document.
let _refreshQueued = null;
let _refreshPinnedQueued = false;
const queueRefresh = (event) => {
  if (event?.type === "ash:host-state-changed") {
    // Project membership also determines which rows belong in this list.
    const domains = event.detail?.domains;
    if (Array.isArray(domains) && !domains.some(kind => kind === "sessions" || kind === "projects")) return;
    ++sessionsFetchSeq; ++sessionsRenderSeq; ++pinReadSeq;
    _refreshPinnedQueued = true;
  }
  if (!_refreshQueued) _refreshQueued = Promise.resolve().then(() => {
    _refreshQueued = null;
    const refreshPinned = _refreshPinnedQueued; _refreshPinnedQueued = false;
    return renderSessions(false, { refreshPinned });
  });
  return _refreshQueued;
};
// Trigger on title changes, processing start/end via SSE events.
document.addEventListener("ash:sessions-changed", event => {
  const createdId = event.detail?.createdId;
  if (createdId && createdId === activeSessionId.peek() && !findOpen) {
    setOrdinaryFolded(false);
    pendingCreatedId = createdId;
    revealCreatedRow();
  }
  queueRefresh(event);
});
document.addEventListener("sse:title", queueRefresh);
document.addEventListener("sse:processing-change", queueRefresh);
document.addEventListener("ash:host-state-changed", queueRefresh);
// Fallback: poll every 5 minutes in case SSE events were missed. Also
// re-reads the pinned set, which no event carries — without this, pin
// toggles from another window never reach this one.
setInterval(() => renderSessions(false, { refreshPinned: true }), 5 * 60 * 1000);

// Toggle the .current class and sync header info on active-session change.
effect(() => {
  const active = activeSessionId.value;
  if (pendingCreatedId !== active) pendingCreatedId = '';
  let activeLi = null;
  for (const li of sessionList.querySelectorAll("li[data-session-id]")) {
    const match = li.dataset.sessionId === active;
    li.classList.toggle("current", match);
    if (match) activeLi = li;
  }
  const opened = lastSessionsList?.find(s => s.instanceId === active);
  if (opened?.lastTurnErrorAt && seenErrors.get(active) !== opened.lastTurnErrorAt) {
    seenErrors.set(active, opened.lastTurnErrorAt);
    fullHashCache = '';
    void renderSessions(false, { fromCache: true });
  }
  if (activeLi) {
    const titleSpan = activeLi.querySelector(".session-title");
    setSessionTopic(titleSpan?.textContent && titleSpan.textContent !== t("untitled") ? titleSpan.textContent : "");
  }
});

// Clean up exit transition class on bfcache restore (Back button)
window.addEventListener("pageshow", (ev) => {
  if (ev.persisted) document.body.classList.remove("exiting");
});

// Force re-render on language switch so bucket headers / tooltips update.
document.addEventListener("langchange", () => {
  if (findOpen && findStatusKey) setFindStatus(findStatusKey);
  fullHashCache = "";
  sessionsHash = "";
  renderSessions();
});

// Inline update — a full re-render would clobber an in-progress title edit.
export const updateSessionTitle = (sid, title) => {
  if (!title) return;
  // Actions must see a live title even before the follow-up list fetch returns.
  updateSession(sid, { title });
  if (sid === activeSessionId.peek()) setSessionTopic(title);
  const items = sessionList.querySelectorAll("li");
  for (const li of items) {
    const a = li.querySelector("a");
    const href = a?.getAttribute("href") ?? "";
    if (href === `/${sid}/`) {
      const titleSpan = li.querySelector(".session-title");
      if (titleSpan) {
        titleSpan.textContent = title;
        const cwd = li.querySelector('.session-cwd')?.title;
        a.title = cwd ? `${title}\n${cwd}` : title;
      }
      break;
    }
  }
};

// ── Quick-create: one-click session with default directory ─────────

const getDefaultCwd = () => {
  // Check user's default directory preference (set in Settings)
  try {
    const stored = localStorage.getItem("ash.default-cwd");
    if (stored) return stored;
  } catch {}
  return "~";
};

let creating = false;
const doCreateSession = async (cwd, { navigate = true } = {}) => {
  if (creating) return null;
  creating = true;
  if (createButton) createButton.disabled = true;
  let sourceUrl = window.location.href;
  let sourceId = activeSessionId.peek();
  let canNavigate = navigate;
  let overlapsBackendSwitch = false;
  const tracking = navigate ? new AbortController() : null;
  if (tracking) {
    const observeBackendSwitch = () => {
      overlapsBackendSwitch ||= [...sessions.values()].some(session => session._backendSwitchPending);
    };
    observeBackendSwitch();
    document.addEventListener("ash:busy-change", observeBackendSwitch, { signal: tracking.signal });
    document.addEventListener("ash:session-replaced", ({ detail: { from, to } }) => {
      overlapsBackendSwitch = true;
      // The event precedes the in-place URL and active ID update.
      if (canNavigate && from === sourceId && activeSessionId.peek() === from && window.location.href === sourceUrl) {
        sourceId = to;
        sourceUrl = new URL(`/${to}/`, sourceUrl).href;
      }
    }, { signal: tracking.signal });
  }
  // An intervening tab switch also supersedes this request if the user
  // returns to the original tab before the response arrives.
  const stopWatching = navigate ? effect(() => {
    if (activeSessionId.value !== sourceId) canNavigate = false;
  }) : undefined;
  try {
    const res = await fetch("/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      toast(t("session.new.failed"), { type: "error", detail: text || `HTTP ${res.status}` });
      return;
    }
    const sess = await res.json();
    if (typeof sess.instanceId !== "string" || !/^[0-9a-f]{4,32}$/i.test(sess.instanceId)) throw new Error("Invalid session response");
    if (canNavigate && window.location.href === sourceUrl) {
      // Keep the replacement and its drafts in this renderer in either response order.
      if (overlapsBackendSwitch || spaEnabled()) {
        setSessionKind(sess.instanceId, 'agent');
        setOrdinaryFolded(false);
        openTab(sess.instanceId);
        document.dispatchEvent(new Event("ash:sidebar-conversation-opened"));
      } else {
        window.location.href = `/${sess.instanceId}/`;
        return sess.instanceId;
      }
    }
    if (navigate) document.dispatchEvent(new CustomEvent('ash:sessions-changed', { detail: { createdId: sess.instanceId } }));
    return sess.instanceId;
  } catch (e) {
    toast(t("session.new.failed"), { type: "error", detail: String(e?.message ?? e) });
  } finally {
    tracking?.abort();
    stopWatching?.();
    creating = false;
    if (createButton) createButton.disabled = false;
  }
};

export const createSession = (options = {}) => doCreateSession(getDefaultCwd(), options);

createButton?.addEventListener('click', () => { closeFind(); void createSession(); });
document.getElementById('project-create')?.addEventListener('click', () => { closeFind(); createProject(); });
