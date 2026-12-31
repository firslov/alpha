import { lang, scanI18n, setLang, t } from "./i18n.js";

const LS_THEME = "ash-theme";
const LS_SIDEBAR = "ash.sidebar-collapsed";
const LS_SIDEBAR_W = "ash.sidebar-width";
const LS_TOOL_LABELS = "ash.toolbar.labels";
const SIDEBAR_MIN = 200;
const SIDEBAR_MAX = 480;

const app = document.querySelector(".app");
const themeToggle = document.getElementById("theme-toggle");
const themeIcon = document.getElementById("theme-icon");

const SUN_PATHS = `
  <circle cx="12" cy="12" r="4"/>
  <line x1="12" y1="2" x2="12" y2="4"/>
  <line x1="12" y1="20" x2="12" y2="22"/>
  <line x1="2" y1="12" x2="4" y2="12"/>
  <line x1="20" y1="12" x2="22" y2="12"/>
  <line x1="4.93" y1="4.93" x2="6.34" y2="6.34"/>
  <line x1="17.66" y1="17.66" x2="19.07" y2="19.07"/>
  <line x1="4.93" y1="19.07" x2="6.34" y2="17.66"/>
  <line x1="17.66" y1="6.34" x2="19.07" y2="4.93"/>`;

const MOON_PATHS = `
  <path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>`;
const sidebarToggle = document.getElementById("sidebar-toggle");
const langToggle = document.getElementById("lang-toggle");

const updateThemeLabel = () => {
  const next = nextTheme();
  const label = t(`theme.switch.${next}`);
  if (themeToggle) {
    themeToggle.title = label;
    themeToggle.setAttribute("aria-label", label);
  }
  if (themeIcon) themeIcon.innerHTML = next === 'light' ? SUN_PATHS : next === 'blue' ? '<circle cx="12" cy="12" r="8" fill="#5678ed" stroke="none"/>' : MOON_PATHS;
};

const setTheme = (theme, persist = true) => {
  document.documentElement.setAttribute("data-theme", theme);
  if (persist) { try { localStorage.setItem(LS_THEME, theme); } catch {} }
  updateThemeLabel();
  // Sync native window chrome with theme
  if (window.electronAPI?.onThemeChange) {
    window.electronAPI.onThemeChange(theme);
  }
};

const THEMES = ["light", "dark", "blue"];

const nextTheme = () => THEMES[(THEMES.indexOf(document.documentElement.getAttribute('data-theme') || 'light') + 1) % THEMES.length];
const toggleTheme = () => setTheme(nextTheme());

try {
  const saved = localStorage.getItem(LS_THEME);
  const stored = saved === "academic" ? "light" : saved;
  if (THEMES.includes(stored ?? "")) {
    setTheme(stored);
  } else {
    // No explicit preference yet — follow the system color scheme instead
    // of defaulting to light (respects prefers-color-scheme).
    const prefersDark = !!window.matchMedia?.("(prefers-color-scheme: dark)")?.matches;
    setTheme(prefersDark ? "dark" : "light");
  }
} catch { setTheme("light"); }

themeToggle?.addEventListener("click", toggleTheme);
document.addEventListener("langchange", updateThemeLabel);
// Keep the inactive treatment on the frame, not on messages or modal dialogs.
const syncWindowFocus = () => {
  if (document.hasFocus()) delete document.documentElement.dataset.windowInactive;
  else document.documentElement.dataset.windowInactive = 'true';
};
window.addEventListener('focus', syncWindowFocus);
window.addEventListener('blur', syncWindowFocus);
const toolLabels = document.getElementById("rail-labels-toggle");
const showToolLabels = (shown) => {
  if (shown) document.documentElement.dataset.toolLabels = "";
  else delete document.documentElement.dataset.toolLabels;
  toolLabels?.setAttribute("aria-pressed", String(shown));
};
try { showToolLabels(localStorage.getItem(LS_TOOL_LABELS) === "1"); } catch {}
toolLabels?.addEventListener("click", () => {
  const shown = toolLabels.getAttribute("aria-pressed") !== "true";
  showToolLabels(shown);
  try { localStorage.setItem(LS_TOOL_LABELS, shown ? "1" : "0"); } catch {}
});
// Detached tabs share the preference; avoid writing it back on a storage event.
window.addEventListener("storage", (event) => {
  if (event.key !== LS_THEME && event.key !== LS_TOOL_LABELS && event.key !== null) return;
  // A local edit can overtake a queued storage event, including clear().
  if (event.storageArea) {
    try {
      if (event.storageArea !== localStorage || localStorage.getItem(event.key ?? LS_TOOL_LABELS) !== event.newValue) return;
    } catch { return; }
  }
  if (event.key === LS_THEME && THEMES.includes(event.newValue ?? "")) {
    setTheme(event.newValue, false);
  }
  if (event.key === LS_TOOL_LABELS || event.key === null) showToolLabels(event.newValue === "1");
});

const setSidebarCollapsed = (on, persist = true) => {
  app.classList.toggle("sidebar-collapsed", on);
  sidebarToggle?.setAttribute("aria-expanded", String(!on));
  const label = on ? "expand.sidebar" : "collapse.sidebar";
  sidebarToggle?.setAttribute("data-i18n-title", label);
  if (sidebarToggle) sidebarToggle.title = t(label);
  if (persist) { try { localStorage.setItem(LS_SIDEBAR, on ? "1" : "0"); } catch {} }
  if (on) document.dispatchEvent(new Event("ash:sidebar-collapsed"));
};

try {
  const saved = localStorage.getItem(LS_SIDEBAR);
  if (saved === "1" || window.matchMedia?.("(max-width: 700px)").matches) {
    setSidebarCollapsed(true, false);
  }
} catch {}

// Crossing into overlay mode must not cover the active conversation.
window.matchMedia?.('(max-width: 700px)')?.addEventListener?.('change', ({ matches }) => {
  if (matches) return setSidebarCollapsed(true, false);
  try { setSidebarCollapsed(localStorage.getItem(LS_SIDEBAR) === '1', false); } catch {}
});

// A right-side panel takes the foreground on small screens without changing
// the user's saved desktop sidebar preference.
document.addEventListener("ash:panel-opening", () => {
  if (window.matchMedia?.("(max-width: 700px)").matches) setSidebarCollapsed(true, false);
});

sidebarToggle?.addEventListener("click", () => {
  setSidebarCollapsed(!app.classList.contains("sidebar-collapsed"));
});

document.getElementById("sidebar-backdrop")?.addEventListener("click", () => {
  setSidebarCollapsed(true);
  sidebarToggle?.focus();
});
// On a narrow screen choosing a conversation should reveal it immediately.
// Keep the desktop preference intact when merely navigating on mobile.
// Creation keeps the sidebar open until navigation so a failure is retryable.
document.getElementById("sidebar")?.addEventListener("click", (ev) => {
  if (!window.matchMedia?.("(max-width: 700px)").matches) return;
  if (!ev.target.closest(".session-list a, .project-chat, .conversation-entry-open")) return;
  setSidebarCollapsed(true, false);
});
document.addEventListener("ash:sidebar-conversation-opened", () => {
  if (!window.matchMedia?.("(max-width: 700px)").matches) return;
  setSidebarCollapsed(true, false);
  sidebarToggle?.focus();
});
// The mobile navigation overlays the workspace, so Escape closes it before
// the global Escape-to-cancel handler can interrupt a running conversation.
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Escape" || !window.matchMedia?.("(max-width: 700px)").matches
      || app.classList.contains("sidebar-collapsed")) return;
  // Foreground overlays own Escape, including dialogs that may block closing
  // while saving. Do not consume their key in this capture-phase listener.
  if (ev.target?.closest?.("dialog[open], [data-sidebar-action-menu]:popover-open, #sidebar-find:not([hidden])")
      || ev.target?.closest?.('#sidebar-search-toggle[aria-expanded="true"]')) return;
  setSidebarCollapsed(true, false);
  sidebarToggle?.focus();
  ev.preventDefault();
  ev.stopImmediatePropagation();
}, true);
const sidebarResize = document.getElementById("sidebar-resize");
const syncSidebarWidth = () => {
  const width = Number.parseFloat(window.getComputedStyle?.(app).getPropertyValue("--sidebar-w") ?? "");
  if (Number.isFinite(width)) sidebarResize?.setAttribute("aria-valuenow", String(width));
};
window.matchMedia?.("(min-width: 701px) and (max-width: 1100px)")?.addEventListener?.("change", syncSidebarWidth);

const setSidebarWidth = (w) => {
  const clamped = Math.max(SIDEBAR_MIN, Math.min(SIDEBAR_MAX, w));
  app.style.setProperty("--sidebar-w", `${clamped}px`);
  sidebarResize?.setAttribute("aria-valuenow", String(clamped));
  return clamped;
};

try {
  const stored = parseInt(localStorage.getItem(LS_SIDEBAR_W) ?? "", 10);
  if (Number.isFinite(stored)) setSidebarWidth(stored);
} catch {}
syncSidebarWidth();

sidebarResize?.addEventListener("mousedown", (ev) => {
  if (app.classList.contains("sidebar-collapsed")) return;
  ev.preventDefault();
  app.classList.add("sidebar-resizing");
  const onMove = (e) => {
    setSidebarWidth(e.clientX);
  };
  const onUp = () => {
    app.classList.remove("sidebar-resizing");
    document.removeEventListener("mousemove", onMove);
    document.removeEventListener("mouseup", onUp);
    const cur = getComputedStyle(app).getPropertyValue("--sidebar-w").trim();
    const px = parseInt(cur, 10);
    if (Number.isFinite(px)) {
      try { localStorage.setItem(LS_SIDEBAR_W, String(px)); } catch {}
    }
  };
  document.addEventListener("mousemove", onMove);
  document.addEventListener("mouseup", onUp);
});

sidebarResize?.addEventListener("keydown", (ev) => {
  if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(ev.key)) return;
  ev.preventDefault();
  // Accumulate key repeats from the requested width, not an intermediate
  // grid-animation frame. Read layout only before a width has been chosen.
  const current = Number.parseFloat(app.style.getPropertyValue("--sidebar-w"))
    || document.getElementById("sidebar")?.getBoundingClientRect().width || SIDEBAR_MIN;
  const width = ev.key === "Home" ? SIDEBAR_MIN : ev.key === "End" ? SIDEBAR_MAX
    : current + (ev.key === "ArrowRight" ? 16 : -16);
  const applied = setSidebarWidth(width);
  try { localStorage.setItem(LS_SIDEBAR_W, String(applied)); } catch {}
});
sidebarResize?.addEventListener("dblclick", () => {
  app.style.removeProperty("--sidebar-w");
  syncSidebarWidth();
  try { localStorage.removeItem(LS_SIDEBAR_W); } catch {}
});

langToggle?.addEventListener("click", () => {
  setLang(lang.value === "zh" ? "en" : "zh");
});

document.getElementById('contact-author')?.addEventListener('click', () => {
  const template = document.getElementById('author-contact-template');
  const dialog = template.content.querySelector('dialog').cloneNode(true);
  scanI18n(dialog);
  // Keep Escape local to the modal, never cancel a running conversation.
  dialog.addEventListener('keydown', event => event.stopPropagation());
  dialog.addEventListener('click', event => { if (event.target === dialog) dialog.close(); });
  dialog.addEventListener('close', () => dialog.remove(), { once: true });
  document.body.append(dialog);
  dialog.showModal();
});

// UI prefs under `asHub.ui.*`. DEFAULT_UI below is the single source of
// defaults; a tiny inline script in index.html seeds the first-screen-critical
// subset before first paint (anti-FOUC), and CSS var() fallbacks cover the
// var-kind prefs. The /api/config fetch only diff-applies overrides.
const UI_PREFS = {
  "conversation.center":      { kind: "attr", attr: "data-ui-conversation-center",      target: ".chat-wrap" },
  "conversation.message-gap": { kind: "var",  prop: "--ui-conversation-message-gap",    target: ".chat-wrap" },
  "conversation.turn-gap":    { kind: "var",  prop: "--ui-conversation-turn-gap",       target: ".chat-wrap" },
  "reply.border.show":        { kind: "attr", attr: "data-ui-reply-border-show",        target: ".chat-wrap" },
  "reply.border.gradient":    { kind: "attr", attr: "data-ui-reply-border-gradient",    target: ".chat-wrap" },
  "reply.border.color":       { kind: "var",  prop: "--ui-reply-border-color",          target: ".chat-wrap" },
  "reply.hover":              { kind: "attr", attr: "data-ui-reply-hover",              target: ".chat-wrap" },
  "reply.code.border":        { kind: "attr", attr: "data-ui-reply-code-border",        target: ".chat-wrap" },
  "message.gradient":         { kind: "attr", attr: "data-ui-message-gradient",         target: ".chat-wrap" },
  "message.bg.color":         { kind: "var",  prop: "--ui-message-bg-color",            target: ".chat-wrap" },
  "input.gradient":           { kind: "attr", attr: "data-ui-input-gradient",           target: ".live-input" },
  "input.focus-ring":         { kind: "attr", attr: "data-ui-input-focus-ring",         target: "#query" },
  "input.padding-y":          { kind: "var",  prop: "--ui-input-padding-y",             target: ".live-input" },
  "turn.time.show":           { kind: "attr", attr: "data-ui-turn-time-show",           target: ".chat-wrap" },
  "turn.sep.show":            { kind: "attr", attr: "data-ui-turn-sep-show",            target: ".chat-wrap" },
  // Legacy strip alignment/sticky/total and input.gradient values remain readable;
  // the unified composer uses a fixed rail and shows totals only in details.
  "usage.align":              { kind: "attr", attr: "data-ui-usage-align",              target: ".chat-wrap" },
  "usage.sticky":             { kind: "attr", attr: "data-ui-usage-sticky",             target: ".chat-wrap" },
  "usage.cwd.show":           { kind: "attr", attr: "data-ui-usage-cwd-show",           target: ".chat-wrap" },
  "usage.model.show":         { kind: "attr", attr: "data-ui-usage-model-show",         target: ".chat-wrap" },
  "usage.cache.show":         { kind: "attr", attr: "data-ui-usage-cache-show",         target: ".chat-wrap" },
  "usage.total.show":         { kind: "attr", attr: "data-ui-usage-total-show",         target: ".chat-wrap" },
  "tabs.enabled":             { kind: "attr", attr: "data-ui-tabs-enabled",             target: ".app" },
  "title-bar.height":         { kind: "var",  prop: "--ui-title-bar-height" },
  "title-bar.model.show":     { kind: "attr", attr: "data-ui-model-show",              target: "#instance" },
  "title-bar.model.uppercase":{ kind: "attr", attr: "data-ui-model-uppercase",          target: "#instance" },
  "title-bar.version.show":   { kind: "attr", attr: "data-ui-version-show",             target: "#version-label" },
  "cwd.max-width":            { kind: "var",  prop: "--ui-cwd-max-width",               target: "#session-cwd-meta" },
};

// ── Baseline defaults (applied immediately, before any config loads) ──
// These replace the old CSS-level "normal" defaults so the minimal UI is
// the only built-in mode. Server / localStorage config can override.
const DEFAULT_UI = {
  "conversation.center": true,
  "conversation.message-gap": "0.9rem",
  "conversation.turn-gap": "1.2rem",
  "reply.border.show": false,
  "reply.border.gradient": true,
  "reply.hover": false,
  "reply.code.border": false,
  "message.gradient": false,
  "input.gradient": false,
  "input.focus-ring": false,
  "input.padding-y": "0.85rem",
  "turn.time.show": false,
  "turn.sep.show": false,
  "usage.align": "left",
  "usage.sticky": true,
  "usage.cwd.show": true,
  "usage.cache.show": true,
  "usage.total.show": false,
  "usage.model.show": true,
  "title-bar.height": "52px",
  "title-bar.model.show": false,
  "title-bar.model.uppercase": false,
  "title-bar.version.show": true,
  "tabs.enabled": true,
};

const applyUiPrefs = (ui) => {
  if (!ui || typeof ui !== "object") return;
  for (const [key, spec] of Object.entries(UI_PREFS)) {
    const v = ui[key];
    if (v === undefined) continue;
    const el = spec.target ? document.querySelector(spec.target) : document.documentElement;
    if (!el) continue;
    if (spec.kind === "attr") {
      el.setAttribute(spec.attr, String(v));
    } else if (spec.kind === "var") {
      el.style.setProperty(spec.prop, String(v));
    }
  }
};

const clearUiPrefs = () => {
  for (const spec of Object.values(UI_PREFS)) {
    const el = spec.target ? document.querySelector(spec.target) : document.documentElement;
    if (!el) continue;
    if (spec.kind === "attr") {
      el.removeAttribute(spec.attr);
    } else if (spec.kind === "var") {
      el.style.removeProperty(spec.prop);
    }
  }
};

// Apply baseline defaults immediately before any config loads.
applyUiPrefs(DEFAULT_UI);

// ── Layered config: DEFAULT_UI base → settings.json overrides → localStorage fallback ──

const LS_UI = "ash.ui";

const readUiPrefsFromStorage = () => {
  try {
    const raw = localStorage.getItem(LS_UI);
    return raw ? JSON.parse(raw) : null;
  } catch { return null; }
};

const writeUiPrefsToStorage = (ui) => {
  try {
    if (ui && typeof ui === "object" && Object.keys(ui).length > 0) {
      localStorage.setItem(LS_UI, JSON.stringify(ui));
    } else {
      localStorage.removeItem(LS_UI);
    }
  } catch {}
};

fetch("/api/config")
  .then((r) => r.json())
  .then((cfg) => {
    const serverUi = cfg?.asHub?.ui;
    // Baseline defaults → server settings override. localStorage is just
    // a cache of the last applied state for offline fallback.
    const merged = { ...DEFAULT_UI, ...serverUi };
    applyUiPrefs(merged);
    writeUiPrefsToStorage(merged);
  })
  .catch(() => {
    const localUi = readUiPrefsFromStorage();
    applyUiPrefs({ ...DEFAULT_UI, ...localUi });
  });

export { applyUiPrefs, clearUiPrefs, writeUiPrefsToStorage };
