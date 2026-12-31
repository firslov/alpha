import { previewArtifact } from "./links.js";
import { formatFileMention } from "./file-mention.js";
import { currentSessionId } from "./state.js";
import { t } from "./i18n.js";
import { icon as glyph } from './icons.js';
import { toast } from "./toast.js";
import { activeSession } from "./session-manager.js";
import { effect } from "../vendor/signals-core.js";

const app = document.querySelector(".app");
const filesPanel = document.getElementById("files-panel");
const filesToggle = document.getElementById("files-toggle");
const filesClose = document.getElementById("files-close");
const filesRefresh = document.getElementById("files-refresh");
const filesBody = document.getElementById("files-body");
const filesCwd = document.getElementById("files-cwd");
const filesEmpty = document.getElementById("files-empty");

const LS_FILES = "ash.files-open";

const count = document.createElement('span');
count.className = 'files-count';
if (filesCwd?.parentElement) {
  const summary = document.createElement('div');
  summary.className = 'files-summary';
  filesCwd.parentElement.insertBefore(summary, filesCwd);
  summary.append(filesCwd, count);
}

const pathBar = document.createElement('div');
pathBar.className = 'files-path';
pathBar.hidden = true;
pathBar.innerHTML = glyph('folder');
const pathText = document.createElement('span');
const copyPath = document.createElement('button');
copyPath.className = 'p-icon-btn';
copyPath.type = 'button';
copyPath.innerHTML = glyph('copy');
pathBar.append(pathText, copyPath);
filesBody?.insertBefore(pathBar, filesBody.firstChild);
copyPath.addEventListener('click', async () => {
  const path = pathText.textContent;
  if (!path || pathBar.hidden || filesPanel.hidden) return;
  const signal = fetchAbort?.signal;
  try {
    await navigator.clipboard.writeText(path);
    if (!signal?.aborted) toast(t('copied'));
  } catch {
    // A delayed permission denial must not change selection in another view.
    if (signal?.aborted || document.activeElement !== copyPath) return;
    window.getSelection()?.selectAllChildren(pathText);
    toast(t('plugins.copyManually'));
  }
});

// Set initial text (JS manages this dynamically, so no data-i18n in HTML)
if (filesEmpty) filesEmpty.textContent = t("files.loading");

// Key fallback state by
// the view so a response from another (or closed/reopened) session is rejected.
const fallbackDirs = new WeakMap();
const emptyDirs = new Map();
const expandedDirs = () => {
  const view = activeSession.peek();
  if (!view) return emptyDirs;
  if (view.files?.expandedDirs) return view.files.expandedDirs;
  if (!fallbackDirs.has(view)) fallbackDirs.set(view, new Map());
  return fallbackDirs.get(view);
};

const showFilesEmpty = (msg, sub) => {
  if (!filesEmpty) return;
  filesEmpty.hidden = false;
  filesEmpty.innerHTML = msg;
  const subEl = filesEmpty.querySelector(".files-empty-sub");
  if (sub) {
    if (!subEl) filesEmpty.insertAdjacentHTML("beforeend", `<span class="files-empty-sub">${sub}</span>`);
    else subEl.textContent = sub;
  } else {
    if (subEl) subEl.remove();
  }
};

const insertFileReference = (path, directory) => {
  const input = document.getElementById("query");
  if (!input || input.disabled || input.readOnly) return;
  const field = input.getBoundingClientRect?.();
  if (field && (!field.width || !field.height)) return;
  const value = input.value;
  const start = input.selectionStart ?? value.length;
  const end = input.selectionEnd ?? start;
  const before = value.slice(0, start), after = value.slice(end);
  const leading = before && !/\s$/.test(before) ? " " : "";
  const trailing = after && !/^\s/.test(after) ? " " : "";
  const mention = formatFileMention(path, directory);
  const token = mention.text.trimEnd();
  // Keep the directory caret inside the quotes for nested completion. For files,
  // reuse a following space/tab as the separator without rewriting that character.
  const rightBoundary = trailing || after.match(/^[ \t]/)?.[0] || "";
  const cursor = before.length + leading.length + Math.min(mention.cursor, token.length + rightBoundary.length);
  input.value = before + leading + token + trailing + after;

  // The same drawer docks or overlays depending on the actual workspace width.
  const drawer = filesPanel.getBoundingClientRect?.();
  if (field && drawer && drawer.left < field.right && drawer.right > field.left &&
      drawer.top < field.bottom && drawer.bottom > field.top) setFilesOpen(false);
  input.focus({ preventScroll: true });
  input.setSelectionRange(cursor, cursor);
  input.dispatchEvent(new Event("input", { bubbles: true }));
};

const makeEntryEl = (f, basePath) => {
  const el = document.createElement("div");
  el.className = `p-row files-row ${f.kind}`;
  el.dataset.name = f.name;
  el.dataset.path = basePath ? basePath + "/" + f.name : f.name;

  const depth = basePath ? basePath.split("/").length : 0;
  if (depth > 0) el.style.setProperty("--depth", depth);

  // Expand/collapse chevron for directories
  if (f.kind === "dir") {
    const chevron = document.createElement("span");
    chevron.className = "files-row-chevron";
    chevron.innerHTML = glyph('chevron-right', {size: 'mic'});
    el.appendChild(chevron);
  }

  const icon = document.createElement("span");
  icon.className = `files-row-icon ${f.kind}`;
  icon.innerHTML = glyph(f.kind === 'dir' ? 'folder' : 'file');
  const name = document.createElement("span");
  name.className = "p-row-main";
  name.textContent = f.name;
  el.appendChild(icon);
  el.appendChild(name);
  // The Hub uses zero for unknown sizes; do not mislabel every file as empty.
  if (f.kind !== 'dir' && Number.isFinite(f.size) && f.size > 0) {
    const size = document.createElement('span');
    size.className = 'files-size';
    size.textContent = f.size < 1024 ? `${f.size} B` : f.size < 1048576 ? `${Math.ceil(f.size / 1024)} KB` : `${(f.size / 1048576).toFixed(1)} MB`;
    el.appendChild(size);
  }

  const owner = currentSessionId();
  const insert = () => {
    if (!filesPanel.hidden && el.isConnected && currentSessionId() === owner) {
      insertFileReference(el.dataset.path, f.kind === "dir");
    }
  };
  const actions = document.createElement("div");
  actions.className = "files-row-actions";
  const insertButton = document.createElement("button");
  insertButton.type = "button";
  insertButton.className = "files-insert-button";
  insertButton.textContent = t("files.insert");
  insertButton.title = t("files.insert.hint", { name: el.dataset.path });
  insertButton.setAttribute("aria-label", insertButton.title);
  insertButton.addEventListener("click", event => {
    event.stopPropagation(); // A directory's insert button must not expand it.
    if (event.detail <= 1) insert();
  });
  insertButton.addEventListener("dblclick", event => event.stopPropagation());
  actions.appendChild(insertButton);
  if (f.kind !== 'dir') {
    const preview = document.createElement('button');
    preview.type = 'button'; preview.className = 'files-preview-button'; preview.textContent = t('files.preview');
    preview.title = `${t('files.preview')}: ${f.name}`;
    preview.addEventListener('dblclick', event => event.stopPropagation());
    preview.addEventListener('click', event => {
      event.stopPropagation();
      const url = new URL(`/${owner}/artifacts`, location.origin); url.searchParams.set('path', el.dataset.path);
      void previewArtifact(url);
    });
    preview.setAttribute('aria-label', preview.title);
    actions.appendChild(preview);
  }
  el.appendChild(actions);
  el.title = t("files.dblclick.hint", { name: "@" + el.dataset.path });
  el.addEventListener("dblclick", insert);

  return el;
};

// Fetch subdirectory contents from the server
const fetchSubdir = async (sid, subdirPath, signal) => {
  const resp = await fetch(`/${sid}/files?subdir=${encodeURIComponent(subdirPath)}`, { signal });
  if (!resp.ok) throw new Error(`Server returned ${resp.status}`);
  return resp.json();
};

// Toggle expand/collapse for a folder entry
const toggleDir = async (entryEl) => {
  const origin = expandedDirs();
  const sid = currentSessionId();
  const signal = fetchAbort?.signal;
  const dirPath = entryEl.dataset.path;
  if (!dirPath || !sid || !signal || signal.aborted || filesPanel.hidden) return;
  const ownsEntry = () => !signal.aborted && !filesPanel.hidden &&
    currentSessionId() === sid && expandedDirs() === origin && entryEl.isConnected;

  const chevron = entryEl.querySelector(".files-row-chevron");

  if (expandedDirs().has(dirPath)) {
    // Collapse: remove children and clean up nested expanded state
    const childContainer = expandedDirs().get(dirPath);
    if (childContainer) {
      // Collect nested keys first to safely delete during iteration
      const nestedKeys = [];
      for (const key of expandedDirs().keys()) {
        if (key === dirPath || key.startsWith(dirPath + "/")) {
          nestedKeys.push(key);
        }
      }
      for (const key of nestedKeys) {
        expandedDirs().delete(key);
      }
      childContainer.remove();
    }
    entryEl.classList.remove("expanded");
    if (chevron) chevron.classList.remove("expanded");
    return;
  }

  // Expand: show loading state
  entryEl.classList.add("loading");
  if (chevron) chevron.classList.add("loading");

  try {
    const data = await fetchSubdir(sid, dirPath, signal);
    if (!ownsEntry()) return;
    entryEl.classList.remove("loading");
    if (chevron) chevron.classList.remove("loading");

    // Create child container
    const childContainer = document.createElement("div");
    childContainer.className = "files-children";
    // Indent guide line sits on the parent row's chevron axis
    const parentDepth = dirPath.split("/").length;
    childContainer.style.setProperty("--guide-x", `${13 + parentDepth * 16}px`);

    const frag = document.createDocumentFragment();
    for (const f of data.files || []) {
      const childEl = makeEntryEl(f, dirPath);
      frag.appendChild(childEl);
    }
    childContainer.appendChild(frag);

    // Insert after the entry
    entryEl.after(childContainer);
    origin.set(dirPath, childContainer);
    entryEl.classList.add("expanded");
    if (chevron) chevron.classList.add("expanded");
  } catch {
    if (ownsEntry()) toast(t("files.failed"), { type: "error" });
  } finally {
    entryEl.classList.remove("loading");
    if (chevron) chevron.classList.remove("loading");
  }
};

const renderFiles = (files, basePath) => {
  if (!filesBody || !filesEmpty) return;

  // Only clear root entries; we manage children separately
  filesBody.querySelectorAll(":scope > .files-row, :scope > .files-children").forEach((el) => el.remove());
  expandedDirs().clear();

  if (files.length === 0) {
    showFilesEmpty(basePath ? t("files.empty.dir") : t("files.no.files"), basePath ? "" : t("files.empty.hint"));
    return;
  }
  filesEmpty.hidden = true;
  const frag = document.createDocumentFragment();
  for (const f of files) {
    const el = makeEntryEl(f, basePath || "");
    frag.appendChild(el);
  }
  filesBody.appendChild(frag);
};

// Delegate click events on the files body for expand/collapse
filesBody?.addEventListener("click", (e) => {
  const entry = e.target.closest(".files-row");
  if (!entry) return;
  // Only handle click for directories
  if (!entry.classList.contains("dir")) return;

  // Ignore clicks on already-loading entries
  if (entry.classList.contains("loading")) return;

  toggleDir(entry);
});

let fetchSeq = 0;
let fetchAbort = null;

const fetchFiles = async () => {
  if (!filesBody || !filesCwd || !filesEmpty || filesPanel.hidden) return;
  const sid = currentSessionId();
  fetchAbort?.abort();
  fetchAbort = null;
  const mySeq = ++fetchSeq;
  filesCwd.textContent = '';
  filesCwd.title = '';
  pathBar.hidden = true;
  pathText.textContent = pathText.title = count.textContent = '';
  if (!sid) {
    filesBody.querySelectorAll(":scope > .files-row, :scope > .files-children").forEach(el => el.remove());
    filesCwd.textContent = ""; filesCwd.title = "";
    showFilesEmpty(t("files.no.session"), t("files.no.session.hint")); return; }
  // Cancel any in-flight request — rapid session switches otherwise race.
  const ac = new AbortController();
  fetchAbort = ac;
  showFilesEmpty(t("files.loading"));
  filesBody.querySelectorAll(":scope > .files-row, :scope > .files-children").forEach((el) => el.remove());
  expandedDirs().clear();
  try {
    const resp = await fetch(`/${sid}/files`, { signal: ac.signal });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    if (mySeq !== fetchSeq) return;  // a newer fetch took over
    filesCwd.textContent = data.cwd || "";
    filesCwd.title = data.cwd || "";
    pathBar.hidden = !data.cwd;
    pathText.textContent = pathText.title = data.cwd || '';
    copyPath.title = t('plugins.copyPath'); copyPath.setAttribute('aria-label', copyPath.title);
    count.textContent = `· ${data.files?.length ?? 0}`;
    renderFiles(data.files || [], "");
  } catch (e) {
    if (e?.name === "AbortError" || mySeq !== fetchSeq) return;
    showFilesEmpty(t("files.failed"), t("files.failed.hint"));
  }
};

const setFilesOpen = (on) => {
  if (on) {
    filesPanel.removeAttribute("hidden"); app.classList.add("files-open"); fetchFiles(); filesToggle?.classList.add("active");
  }
  else {
    ++fetchSeq;
    fetchAbort?.abort();
    fetchAbort = null;
    filesPanel.setAttribute("hidden", ""); app.classList.remove("files-open"); filesToggle?.classList.remove("active");
  }
  try { localStorage.setItem(LS_FILES, on ? "1" : "0"); } catch {}
};

filesClose?.addEventListener("click", () => { setFilesOpen(false); filesToggle?.focus(); });
filesRefresh?.addEventListener("click", () => fetchFiles());

export { setFilesOpen };

// Refresh files panel content when language changes while panel is open
document.addEventListener("langchange", () => {
  if (filesPanel && !filesPanel.hasAttribute("hidden")) fetchFiles();
});

export const refreshFilesIfOpen = () => {
  if (filesPanel && !filesPanel.hasAttribute("hidden")) fetchFiles();
};

// Re-fetch when the active session changes (Phase 3 SPA switching).
effect(() => {
  activeSession.value;
  refreshFilesIfOpen();
});

import { registerPanel } from './panel-manager.js';
registerPanel('files', { toggleBtnId: 'files-toggle', panelId: 'files-panel', open: () => setFilesOpen(true), close: () => setFilesOpen(false) });
