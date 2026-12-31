const { app, BrowserWindow, Menu, ipcMain, dialog, shell, nativeTheme, screen, powerMonitor, Tray, nativeImage, powerSaveBlocker, session: electronSession, systemPreferences } = require("electron");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

// Isolate the profile before Chromium sessions and the single-instance lock.
app.setName('alpha');
if (process.platform === 'win32') app.setAppUserModelId('world.aihao.alpha');
const profilePath = path.join(app.getPath('appData'), 'alpha');
require('node:fs').mkdirSync(profilePath, { recursive: true, mode: 0o700 });
app.setPath('userData', profilePath);
app.setPath('sessionData', profilePath);
process.env.AGENT_SH_HOME = path.join(require('node:os').homedir(), '.alpha');

process.env.ASHUB_UNDER = "1";
// Legacy compat: extensions may still check the old variable name.
process.env.AGENT_SH_UNDER_HUB = "1";

// =============================================================================
// Pre-load tsx before ANY extension imports
// =============================================================================
// Register tsx CJS support so require() can load .ts/.tsx extension files.
// tsx 4.22.4's CJS transform already emits
// `define_import_meta_default = { dirname, filename, url }`, so
// `import.meta.dirname` works out of the box — a former _compile monkey
// patch that regex-replaced `import_meta.dirname` was removed: it never
// matched real transformed output but corrupted extension source whose
// string literals/comments contained the literal text `import_meta.dirname`.
// =============================================================================
require("tsx/cjs/api").register();

const Module = require("module");

// =============================================================================
// CRITICAL FIX: Patch require.resolve to fix broken symlinks in extension node_modules
// =============================================================================
// Extensions like haoai-backend have:
//   node_modules/agent-sh -> ../../../..  (relative to extension dir)
// When the extension is loaded from ~/.alpha/extensions/haoai-backend/,
// the symlink resolves to ~/.alpha/ which is NOT a node_modules directory
// and does NOT contain agent-sh. This causes require('agent-sh/...') to fail
// with MODULE_NOT_FOUND or spawn ENOTDIR.
//
// We intercept require.resolve and redirect any resolution under an extension's
// node_modules/agent-sh to the actual agent-sh package in the hub's node_modules.
// =============================================================================

const hubNodeModules = path.join(__dirname, "..", "node_modules");
const originalResolveFilename = Module._resolveFilename;

Module._resolveFilename = function (request, parent, isMain, options) {
  // Check if this is a request for agent-sh from an extension's node_modules.
  // Exact match or subpath only: "agent-sh-xxx" package names must not match.
  if ((request === "agent-sh" || request.startsWith("agent-sh/")) && parent && parent.filename) {
    const parentDir = path.dirname(parent.filename);
    // Check if the parent is inside ~/.alpha/extensions/
    if (parentDir.includes(path.join(".alpha", "extensions"))) {
      // Try to resolve from the hub's node_modules first
      try {
        return originalResolveFilename.call(this, request, {
          ...parent,
          paths: [hubNodeModules, ...(parent.paths || [])],
        }, isMain, options);
      } catch {
        // Fall through to normal resolution
      }
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

const isDev = !app.isPackaged;
const HUB_PORT = 7879;
const selfDebug = isDev && process.argv.includes('--self-debug') && process.send && process.connected
  ? require('./self-debug.cjs').createDebugHost({
      origin: `http://127.0.0.1:${HUB_PORT}`, window: () => mainWindow,
      shutdown: () => {
        if (_shuttingDown || _installOnQuit || shutdownPromise) throw Error('Shutdown already in progress');
        return prepareShutdown();
      },
      recover: () => { if (!_shuttingDown && shutdownPromise) restartHubRef?.(); },
      quit: () => { shutdownHubRef = null; app.quit(); },
    }) : undefined;
const { createBackgroundController, isTrustedDesktopEvent } = require('./background.cjs');
let background = null;
let remoteStatusRef = () => ({});
let remoteSettingsTargetRef = () => undefined;
let resolveArtifactRef = async () => { throw Error('Application is not ready'); };
const browserPages = require('./browser-pages.cjs').createBrowserPages({
  electron: require('electron'),
  notify(id) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('desktop:browser-changed', id);
    }
  },
});

const { performFileAction } = require('./files.cjs');
const desktopReady = new WeakSet();
const pendingPlugin = new WeakMap();
let hubReady = false;
function showMainWindow() {
  if (!hubReady) return; // Startup opens the window once the Hub is listening.
  if (!mainWindow || mainWindow.isDestroyed()) createWindow();
  else {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
}
function openMobileAccess() {
  sendExtensionTarget(remoteSettingsTargetRef() ?? {});
}

function revealPluginResource(plugin, resource) {
  sendExtensionTarget({ plugin, resource });
}

function sendExtensionTarget(target) {
  showMainWindow();
  const contents = mainWindow.webContents;
  if (desktopReady.has(contents)) contents.send('desktop:reveal-plugin-resource', target);
  else pendingPlugin.set(contents, target);
}

// ── Update install capability ─────────────────────────────────────────
// Squirrel.Mac (and the NSIS/AppImage installers) verify that the new
// bundle satisfies the CURRENT app's designated requirement before
// replacing it.  Ad-hoc signed builds (identity: "-") have a CDHash-based
// requirement that changes on every build, so in-place auto-install can
// never succeed between two ad-hoc versions — ShipIt silently bails
// (empty ShipIt state dir, no error UI).  Detect the ad-hoc case once at
// startup and steer the update card to a manual-install flow instead.
function detectAdhocSignature() {
  if (process.platform !== "darwin") return false;
  try {
    // Synchronous is fine: runs once during startup bootstrap.
    // codesign -dv prints "Signature=adhoc" on STDERR with exit code 0,
    // so use spawnSync to read stderr on both success and failure paths.
    const r = require("child_process").spawnSync(
      "/usr/bin/codesign", ["-dv", process.execPath], { encoding: "utf8" }
    );
    return /Signature=adhoc|code object is not signed at all/i.test(r.stderr || "");
  } catch {
    // codesign missing or failed — assume signed (fail open to the normal
    // flow; a wrong guess only shows the same broken button as today).
    return false;
  }
}
const isAdhocSigned = detectAdhocSignature();

const fs = require("fs");

// latest*.yml and the versioned alpha packages share this directory.
// Release builds may inject a trusted feed via electron-builder extraMetadata.
const UPDATE_BASE_URL = require('../package.json').updateFeed || null;

let mainWindow = null;
let _shuttingDown = false;
let _installOnQuit = false;
let shutdownHubRef = null;
let shutdownPromise = null;
let restartHubRef = null;
function prepareShutdown() {
  return shutdownPromise ??= Promise.resolve().then(() => shutdownHubRef?.());
}
// Path of the last downloaded update archive (macOS ad-hoc manual-install
// flow).  Set on update-downloaded, cleared when the download cache is.
let cachedUpdateFile = null;

// Single source of truth for "an update archive is downloaded and ready
// to install": the path recorded on update-downloaded, or electron-updater's
// own downloadedUpdateHelper as a fallback (the helper survives restarts of
// the update flow where the update-downloaded event does not re-fire).
// A cached path whose file has since been removed (download cache wiped
// between runs) does not count and is cleared so later checks — quit-and-
// install's gate and before-quit's fast path — don't keep trusting it.
function hasDownloadedUpdate() {
  if (cachedUpdateFile) {
    if (fs.existsSync(cachedUpdateFile)) return true;
    cachedUpdateFile = null;
  }
  try {
    const file = autoUpdater.downloadedUpdateHelper?.file;
    return !!file && fs.existsSync(file);
  } catch { return false; }
}

// Keep an undismissed offer across renderer replacements. Delivery, unlike
// availability, is scoped to the current document.
let availableUpdateVersion = null;
let downloadProgress = null;
let downloading = false;
let cancelNativeStaging;
let forwardedDownloadError;
let offerDelivered = false;
function deliverUpdateOffer(contents) {
  if (!availableUpdateVersion || offerDelivered) return;
  contents.send('update-available', availableUpdateVersion);
  offerDelivered = true;
}
let updaterReady = false;
let stagedUpdateVersion = null;
let pendingDownloadArgs = null;

// MRU order so cross-window drag hit-tests pick the topmost window.
const windowZOrder = [];
function trackWindow(win) {
  background?.trackWindow(win);
  win.webContents.on('did-start-navigation', (_event, _url, inPlace, isMainFrame) => {
    // Session switches use history.pushState and keep the existing IPC listeners.
    if (isMainFrame && !inPlace) {
      desktopReady.delete(win.webContents);
      if (win === mainWindow) {
        updaterReady = false;
        offerDelivered = false;
      }
    }
  });
  windowZOrder.unshift(win);
  win.on("focus", () => {
    const i = windowZOrder.indexOf(win);
    if (i >= 0) windowZOrder.splice(i, 1);
    windowZOrder.unshift(win);
  });
  win.on("closed", () => {
    const i = windowZOrder.indexOf(win);
    if (i >= 0) windowZOrder.splice(i, 1);
  });
}

function resolveWebRoot() {
  if (isDev) {
    return path.join(__dirname, "..", "web");
  }
  return path.join(process.resourcesPath, "web");
}

// Apply the shared palette to both the main window and detached tabs.
function applyWindowTheme(win, isDark) {
  if (!win || win.isDestroyed()) return;
  const color = isDark ? "#272824" : "#f3f0e8";
  win.setBackgroundColor(color);
  if (process.platform === "darwin") {
    try {
      win.setTitleBarOverlay?.({ color, symbolColor: isDark ? "#ebe7dc" : "#343630" });
    } catch {}
  }
}

function createTearOutWindow(loadPath, screenPos) {
  const isDark = nativeTheme.shouldUseDarkColors;
  const opts = {
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    title: "alpha",
    backgroundColor: isDark ? "#272824" : "#f3f0e8",
    // Same chrome policy as the main window: frameless on Windows so the
    // in-page custom title bar is the only one; hiddenInset on macOS.
    frame: process.platform !== "win32",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: process.platform === "darwin" ? { x: 14, y: 19 } : undefined,
    titleBarOverlay: process.platform === "darwin" ? {
      color: isDark ? "#272824" : "#f3f0e8",
      symbolColor: isDark ? "#ebe7dc" : "#343630",
    } : undefined,
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, "preload.cjs"),
    },
  };
  if (screenPos && Number.isFinite(screenPos.x) && Number.isFinite(screenPos.y)) {
    // Offset so the title-bar lands roughly under the cursor where the drop happened.
    // Clamp into the nearest display's work area so the window can't spawn
    // off-screen (negative coordinates or past the right/bottom edge).
    const wa = screen.getDisplayNearestPoint(screenPos).workArea;
    const maxX = Math.max(wa.x, wa.x + wa.width - opts.width);
    const maxY = Math.max(wa.y, wa.y + wa.height - opts.height);
    opts.x = Math.min(Math.max(Math.round(screenPos.x - 80), wa.x), maxX);
    opts.y = Math.min(Math.max(Math.round(screenPos.y - 20), wa.y), maxY);
  }
  const win = new BrowserWindow(opts);
  trackWindow(win);
  win.setMenuBarVisibility(false);
  win.once("ready-to-show", () => win.show());
  win.loadURL(`http://127.0.0.1:${HUB_PORT}${loadPath}`);
  return win;
}

function createWindow() {
  const isDark = nativeTheme.shouldUseDarkColors;
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: "alpha",
    backgroundColor: isDark ? "#272824" : "#f3f0e8",
    // hiddenInset: traffic-light buttons overlay content; titleBarOverlay
    // lets us style the native toolbar background through CSS.
    // Windows: frameless + custom title bar for theme integration.
    frame: process.platform !== "win32",
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    trafficLightPosition: process.platform === "darwin" ? { x: 14, y: 19 } : undefined,
    titleBarOverlay: process.platform === "darwin" ? {
      color: isDark ? "#272824" : "#f3f0e8",
      symbolColor: isDark ? "#ebe7dc" : "#343630",
    } : undefined,
    acceptFirstMouse: true,
    show: false,
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, "preload.cjs"),
    },
  });

  trackWindow(mainWindow);
  mainWindow.setMenuBarVisibility(false);

  mainWindow.once("ready-to-show", () => {
    mainWindow.show();
  });

  mainWindow.on("closed", () => {
    updaterReady = false;
    offerDelivered = false;
    mainWindow = null;
  });

  mainWindow.loadURL(`http://127.0.0.1:${HUB_PORT}/`);

  // Deliver an update-available found before this window existed or
  // before the page subscribed (fallback if updater-ready IPC never came).
  const contents = mainWindow.webContents;
  contents.on("did-finish-load", () => {
    if (mainWindow?.webContents === contents && !mainWindow.isDestroyed()) deliverUpdateOffer(contents);
  });

  if (isDev) {
    // DevTools available via Cmd+Opt+I — auto-opening triggers
    // C++-level protocol errors (Autofill) that can't be suppressed.
  }
}

const { autoUpdater } = require("electron-updater");

function setupAutoUpdater() {
  autoUpdater.setFeedURL({ provider: "generic", url: UPDATE_BASE_URL });
  autoUpdater.autoDownload = false;
  // Ad-hoc macOS builds cannot pass Squirrel's cross-version signature check.
  // Keep the verified ZIP in the updater cache without invoking native install.
  autoUpdater.autoInstallOnAppQuit = !isAdhocSigned;
  if (process.platform === 'linux') {
    // Run before BaseUpdater's quit listener, including exits without an IPC install request.
    app.prependListener('quit', () => {
      if (!hasDownloadedUpdate()) autoUpdater.autoInstallOnAppQuit = false;
    });
  }
  autoUpdater.logger = { info: console.log, warn: console.warn, error: console.error, debug: console.log };

  autoUpdater.on("update-available", (info) => {
    console.log("[updater] update available:", info.version);
    availableUpdateVersion = info.version;
    offerDelivered = false;
    if (updaterReady && mainWindow && !mainWindow.isDestroyed()) deliverUpdateOffer(mainWindow.webContents);
  });

  autoUpdater.on("download-progress", (progress) => {
    const { percent, transferred, total, bytesPerSecond } = progress;
    downloadProgress = { percent, transferred, total, bytesPerSecond };
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(percent / 100);
      if (updaterReady) mainWindow.webContents.send("update-download-progress", downloadProgress);
    }
  });

  autoUpdater.on("update-downloaded", (info) => {
    console.log("[updater] update downloaded:", info.version);
    // Remember the downloaded archive for the ad-hoc manual-install flow
    // (shell.showItemInFolder needs a concrete path; the download cache
    // dir is stable per app but the file name carries the version).
    try { cachedUpdateFile = autoUpdater.downloadedUpdateHelper?.file || null; } catch { cachedUpdateFile = null; }
    stagedUpdateVersion = null;
    pendingDownloadArgs = null;
    const ready = () => {
      downloadProgress = null;
      stagedUpdateVersion = info.version;
      if (availableUpdateVersion === info.version) availableUpdateVersion = null;
      // A detached tab may keep the download alive without a main renderer.
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setProgressBar(-1);
        if (updaterReady) return mainWindow.webContents.send("update-downloaded", info.version);
      }
      pendingDownloadArgs = [info.version];
    };
    // MacUpdater emits this before Squirrel has fetched the local archive.
    // Don't offer to quit until Electron itself can start installation.
    if (process.platform === 'darwin' && !isAdhocSigned) {
      const native = require('electron').autoUpdater;
      // ZIP transfer can settle before native verification. Squirrel's
      // events carry no request ID, so keep this handoff exclusive.
      const clear = () => {
        native.removeListener('update-downloaded', staged);
        native.removeListener('error', clear);
        cancelNativeStaging = undefined;
      };
      const staged = () => { clear(); ready(); };
      cancelNativeStaging = clear;
      native.once('error', clear);
      native.once('update-downloaded', staged);
    } else ready();
  });

  autoUpdater.on("update-not-available", () => {
    availableUpdateVersion = null;
    console.log("[updater] already up to date");
  });

  autoUpdater.on("error", (err) => {
    // Squirrel and the download promise can forward the same failure.
    if (err && err === forwardedDownloadError) return;
    if (downloading) forwardedDownloadError = err;
    downloadProgress = null;
    console.error("[updater] error:", err.message);
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setProgressBar(-1);
      mainWindow.webContents.send("update-error", err.message);
    }
  });
}

function setupIPC() {
  const trustedDesktop = event => isTrustedDesktopEvent(event, BrowserWindow, `http://127.0.0.1:${HUB_PORT}`);
  // Native controls use DIP coordinates; the page reports its actual title-bar height.
  ipcMain.on('desktop:titlebar-height', (event, height) => {
    if (process.platform !== 'darwin' || !trustedDesktop(event) ||
        typeof height !== 'number' || !Number.isFinite(height) || height < 28 || height > 128) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win.isDestroyed()) return;
    const y = Math.max(8, Math.round((height * event.sender.getZoomFactor() - 14) / 2));
    if (win.getWindowButtonPosition()?.y !== y) win.setWindowButtonPosition({ x: 14, y });
  });
  ipcMain.handle('desktop:browser-status', (event, id) => trustedDesktop(event) ? browserPages.status(id) : null);
  ipcMain.on('desktop:browser-layout', (event, id, bounds) => {
    if (trustedDesktop(event)) browserPages.mount(BrowserWindow.fromWebContents(event.sender), id, bounds);
  });
  ipcMain.on('desktop:browser-control', (event, id, action, pageId) => {
    if (trustedDesktop(event)) browserPages.control(id, action, pageId);
  });
  ipcMain.handle('desktop:file', (event, request) => performFileAction({
    trusted:trustedDesktop, resolve:resolveArtifactRef, shell,
    // The macOS HTML file association may be a code editor rather than the browser.
    browserForWeb: process.platform === 'darwin' ? () => app.getApplicationInfoForProtocol('https://example.com') : undefined,
  }, event, request));
  ipcMain.handle('desktop:background:get', event => {
    if (!trustedDesktop(event)) throw new Error('Untrusted desktop sender');
    return background.snapshot();
  });
  ipcMain.handle('desktop:background:set', (event, patch) => {
    if (!trustedDesktop(event)) throw new Error('Untrusted desktop sender');
    return background.update(patch);
  });
  ipcMain.on('desktop:ready', event => {
    if (!trustedDesktop(event)) return;
    desktopReady.add(event.sender);
    if (event.sender === mainWindow?.webContents) selfDebug?.ready();
    const target = pendingPlugin.get(event.sender);
    if (target) { pendingPlugin.delete(event.sender); event.sender.send('desktop:reveal-plugin-resource', target); }
  });
  ipcMain.handle("pick-directory", async (event) => {
    const owner = BrowserWindow.fromWebContents(event.sender);
    if (!owner || owner.isDestroyed()) return { cancelled: true };
    const result = await dialog.showOpenDialog(owner, {
      properties: ["openDirectory", "createDirectory"],
      title: "Select working directory",
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { cancelled: true };
    }
    return { cwd: result.filePaths[0] };
  });

  ipcMain.handle("check-for-update", async () => {
    if (downloading || cancelNativeStaging) return { busy: true };
    try {
      if (isDev || !UPDATE_BASE_URL) return { updateAvailable: false };
      const result = await autoUpdater.checkForUpdates();
      return { updateAvailable: result?.isUpdateAvailable === true, version: result?.updateInfo?.version };
    } catch (err) {
      return { error: err.message };
    }
  });

  ipcMain.handle("start-update-download", async () => {
    try {
      if (!UPDATE_BASE_URL) return { ok: false, error: "No update feed configured" };
      if (downloading || cancelNativeStaging) return { ok: true };
      downloading = true;
      downloadProgress = { percent: 0, transferred: 0, total: 0, bytesPerSecond: 0 };
      try { await autoUpdater.downloadUpdate(); }
      catch (err) {
        cancelNativeStaging?.();
        // The initiating document may already be gone. Forward rejections
        // even if the provider did not also emit its normal error event.
        if (downloadProgress && mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.setProgressBar(-1);
          if (updaterReady) mainWindow.webContents.send('update-error', err.message);
        }
        throw err;
      } finally {
        downloading = false;
        if (!cancelNativeStaging) downloadProgress = null;
        forwardedDownloadError = undefined;
      }
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  let installing = false;
  ipcMain.handle("quit-and-install", async () => {
    if (installing) return { ok: false, error: 'Update installation already in progress' };
    // Without a downloaded update, electron-updater's quitAndInstall silently
    // returns false and never quits — the user gets no feedback, and a stale
    // _installOnQuit flag would make the next normal Cmd+Q skip the graceful
    // hub shutdown.  Refuse early instead.
    if (!hasDownloadedUpdate()) {
      console.warn("[updater] quit-and-install requested but no update is downloaded");
      return { ok: false, needsDownload: true, error: "No downloaded update to install" };
    }
    // Ad-hoc signed builds can never pass Squirrel's designated-requirement
    // check across versions (CDHash differs per build), so quitAndInstall
    // would silently do nothing.  Redirect to the manual-install flow
    // instead — reveal the downloaded dmg (or the releases page) and let
    // the user drag the new app into /Applications.
    if (isAdhocSigned) {
      console.log("[updater] ad-hoc build: redirecting quit-and-install to manual install");
      const res = await openUpdateDownload();
      if (res.ok) return { ok: true, manual: true };
      return { ok: false, manual: true, error: res.error };
    }
    installing = true;
    let quitStarted = false;
    const onQuitStarted = () => { quitStarted = true; };
    const native = require('electron').autoUpdater;
    try {
      // Save before handing control to the native update installer.
      await prepareShutdown();
      _installOnQuit = true;
      console.log("[updater] quit-and-install requested");
      // Detect a silent failure by the start of shutdown, not the last window
      // closing. Squirrel can emit before-quit only after the windows close.
      native.once('before-quit-for-update', onQuitStarted);
      app.once('before-quit', onQuitStarted);
      autoUpdater.quitAndInstall();
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (!quitStarted) throw Error("Update installer did not start");
      return { ok: true };
    } catch (err) {
      console.error("[updater] quit-and-install failed:", err.message);
      installing = false;
      _installOnQuit = false;
      try { if (!quitStarted && shutdownPromise) restartHubRef?.(err.message); }
      catch (restartError) {
        console.error("[updater] backend recovery failed:", restartError);
        return { ok: false, error: `${err.message}; Hub recovery failed. Please restart alpha.` };
      }
      return { ok: false, error: err.message };
    } finally {
      native.removeListener('before-quit-for-update', onQuitStarted);
      app.removeListener('before-quit', onQuitStarted);
    }
  });

  // Manual-install helper for ad-hoc builds: reveal the downloaded update
  // archive in Finder, falling back to the releases page when no download
  // is cached.  Returns { ok, target } so the renderer can explain what
  // was opened.
  let openingDownload;
  function openUpdateDownload() {
    const version = stagedUpdateVersion;
    if (openingDownload && openingDownload.version === version) return openingDownload.promise;
    const promise = revealDownload().finally(() => {
      if (openingDownload?.promise === promise) openingDownload = undefined;
    });
    openingDownload = { version, promise };
    return promise;
  }
  async function revealDownload() {
    try {
      const file = cachedUpdateFile || autoUpdater.downloadedUpdateHelper?.file;
      if (file && fs.existsSync(file)) {
        shell.showItemInFolder(file);
        return { ok: true, target: "file" };
      }
    } catch (err) {
      console.error("[updater] reveal update file failed:", err.message);
    }
    try {
      if (UPDATE_BASE_URL) await shell.openExternal(UPDATE_BASE_URL);
      return { ok: true, target: "releases" };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  ipcMain.handle("open-update-download", () => openUpdateDownload());

  // Ad-hoc signature flag for the renderer: the update card switches to a
  // manual-install flow instead of the (permanently broken) in-place one.
  ipcMain.handle("get-update-mode", () => ({ manual: isAdhocSigned }));

  // A new document needs the live card, but a second ready in the same page
  // must not undo Later or a successful handoff to the manual installer.
  ipcMain.on("updater-dismissed", (event, version) => {
    if (!trustedDesktop(event) || event.sender !== mainWindow?.webContents) return;
    if (version === availableUpdateVersion) availableUpdateVersion = null;
    if (version !== stagedUpdateVersion) return;
    stagedUpdateVersion = null;
    pendingDownloadArgs = null;
  });
  ipcMain.on("updater-ready", event => {
    if (!trustedDesktop(event) || event.sender !== mainWindow?.webContents) return;
    const resumeProgress = !updaterReady && downloadProgress;
    const downloaded = pendingDownloadArgs ?? (!updaterReady && stagedUpdateVersion ? [stagedUpdateVersion] : null);
    updaterReady = true;
    pendingDownloadArgs = null;
    if (downloaded && hasDownloadedUpdate()) {
      event.sender.send("update-downloaded", ...downloaded);
    } else if (downloaded) stagedUpdateVersion = null;
    // The version indicator also needs the offer. The downloaded card
    // ignores availability events, just as it does for a live re-check.
    deliverUpdateOffer(event.sender);
    if (resumeProgress) event.sender.send('update-download-progress', resumeProgress);
  });

  ipcMain.handle("open-session-window", (_event, sessionId, screenPos) => {
    if (typeof sessionId !== "string" || !/^[0-9a-f]{4,32}$/i.test(sessionId)) {
      return { ok: false };
    }
    createTearOutWindow(`/${sessionId}/`, screenPos);
    return { ok: true };
  });

  const isValidSessionId = (s) => typeof s === "string" && /^[0-9a-f]{4,32}$/i.test(s);
  let dragHoverWin = null;
  let dragPoll = null;
  let dragSender = null;
  let dragWatchdog = null;
  let dragLabel = "";
  let lastSentX = NaN, lastSentY = NaN;
  const findWinAt = (sender, x, y) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    for (const w of windowZOrder) {
      try {
        if (!w || w.isDestroyed() || w.webContents === sender) continue;
        if (!w.isVisible() || w.isMinimized()) continue;
        const b = w.getBounds();
        if (x >= b.x && x <= b.x + b.width && y >= b.y && y <= b.y + b.height) return w;
      } catch { /* destroyed mid-iteration */ }
    }
    return null;
  };
  const sendHover = (win, payload) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send("tab-drag-hover", payload);
  };
  const stopDragPoll = () => {
    if (dragPoll) { clearInterval(dragPoll); dragPoll = null; }
    if (dragWatchdog) { clearTimeout(dragWatchdog); dragWatchdog = null; }
    if (dragSender) {
      dragSender.removeListener("destroyed", stopDragPoll);
      dragSender = null;
    }
    if (dragHoverWin) { sendHover(dragHoverWin, { hovering: false }); dragHoverWin = null; }
    lastSentX = lastSentY = NaN;
  };
  // Safety net: if the renderer reloads/crashes or its window closes mid-drag,
  // the "end" phase never arrives.  The sender's destroyed event covers that;
  // the watchdog additionally stops a drag with no sign of life for 60s.
  const armDragWatchdog = () => {
    if (dragWatchdog) clearTimeout(dragWatchdog);
    dragWatchdog = setTimeout(() => {
      console.warn("[tab-drag] no update for 60s, stopping poll");
      stopDragPoll();
    }, 60000);
  };
  ipcMain.on("tab-drag-update", (event, payload, phase) => {
    if (phase === "end") { stopDragPoll(); dragLabel = ""; return; }
    if (phase === "start") {
      stopDragPoll();
      dragSender = event.sender;
      dragSender.once("destroyed", stopDragPoll);
      dragLabel = typeof payload?.label === "string" ? payload.label : "";
      armDragWatchdog();
      dragPoll = setInterval(() => {
        try {
          const pt = screen.getCursorScreenPoint();
          const target = findWinAt(dragSender, pt.x, pt.y);
          if (target !== dragHoverWin) {
            if (dragHoverWin) sendHover(dragHoverWin, { hovering: false });
            dragHoverWin = target;
            lastSentX = lastSentY = NaN;
          }
          if (target && (pt.x !== lastSentX || pt.y !== lastSentY)) {
            sendHover(target, { hovering: true, screenPos: pt, label: dragLabel });
            lastSentX = pt.x; lastSentY = pt.y;
          }
        } catch (err) {
          console.error("[tab-drag poll]", err);
          stopDragPoll();
        }
      }, 50);
    } else if (dragPoll) {
      // Intermediate move/update message: signs of life — re-arm the watchdog.
      armDragWatchdog();
    }
  });

  ipcMain.handle("move-tab-to-window-at", (event, sessionId, kind) => {
    if (kind !== "agent" || !isValidSessionId(sessionId)) return { ok: false, moved: false };
    const pt = screen.getCursorScreenPoint();
    const target = findWinAt(event.sender, pt.x, pt.y);
    if (!target) return { ok: true, moved: false };
    target.webContents.send("accept-tab", { sessionId, kind });
    target.focus();
    return { ok: true, moved: true };
  });

  ipcMain.handle("open-external", async (_event, url) => {
    // Block dangerous protocols, allow everything else (http, https, mailto, etc.)
    const BLOCKED = new Set(["javascript:", "file:", "data:", "vbscript:"]);
    try {
      const parsed = new URL(url);
      if (!BLOCKED.has(parsed.protocol)) {
        await shell.openExternal(url);
      }
    } catch {
      // Invalid URL — ignore
    }
  });

  // Resolve the window that sent the IPC so tear-out windows control
  // themselves instead of the main window; fall back to the main window.
  const senderWindow = (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    return win && !win.isDestroyed() ? win : mainWindow;
  };

  ipcMain.handle("focus-window", (event) => {
    const win = senderWindow(event);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      win.webContents.focus();
    }
  });

  // Windows custom title bar controls
  ipcMain.handle("window-minimize", (event) => {
    const win = senderWindow(event);
    if (win) win.minimize();
  });
  ipcMain.handle("window-maximize", (event) => {
    const win = senderWindow(event);
    if (win) win.isMaximized() ? win.unmaximize() : win.maximize();
  });
  ipcMain.handle("window-close", (event) => {
    const win = senderWindow(event);
    if (win) win.close();
  });

  // Sync native title bar with web UI theme changes
  ipcMain.on("theme-changed", (event, theme) => {
    if (theme !== "light" && theme !== "dark") return;
    nativeTheme.themeSource = theme;
    applyWindowTheme(BrowserWindow.fromWebContents(event.sender), theme === "dark");
  });
}

async function startServer() {
  const webRoot = resolveWebRoot();
  const distRoot = path.join(__dirname, "..", "dist");

  let launch;
  try {
    const { prepareDesktopHub } = await import(pathToFileURL(path.join(distRoot, 'host-runtime.js')).href);
    const { desktopServices } = require('./host-services.cjs');
    const services = desktopServices(require('electron'), { port: HUB_PORT, browser: browserPages, revealPluginResource });
    launch = await prepareDesktopHub({ webRoot, port: HUB_PORT, selfDebug,
      confirmReplayRetry: async () => {
        const zh = app.getLocale().startsWith('zh');
        const stop = _shuttingDown ? (zh ? '仍然退出' : 'Quit Anyway') : (zh ? '中止更新' : 'Abort Update');
        const { response } = await dialog.showMessageBox({ type: 'warning',
          message: zh ? '部分对话回放尚未保存' : 'Some conversation history has not been saved',
          detail: zh ? '请检查磁盘空间和写入权限后重试。放弃保存可能丢失最近的记录。'
            : 'Check disk space and write permissions before retrying. Skipping this save may lose recent activity.',
          buttons: [zh ? '重试保存' : 'Retry Save', stop], defaultId: 0, cancelId: 0,
        });
        return response !== 1;
      },
    }, services);
  } catch (err) {
    if (selfDebug) return selfDebug.failed(err);
    console.error("[electron] failed to import dist modules:", err);
    dialog.showErrorBox(
      "Startup Error",
      `Failed to load application modules:\n\n${err.message}\n\nDist path: ${distRoot}`
    );
    app.quit();
    return;
  }

  let server;
  try {
    const install = () => {
      const hub = launch();
      shutdownHubRef = hub.shutdown;
      selfDebug?.bind(hub.resumeDebug);
      remoteStatusRef = hub.remoteStatus;
      remoteSettingsTargetRef = hub.remoteSettingsTarget;
      resolveArtifactRef = hub.resolveArtifact;
      return hub.server;
    };
    server = install();
    restartHubRef = (installError) => {
      server = install();
      shutdownPromise = null;
      _shuttingDown = false;
      server.on("error", err => dialog.showErrorBox("Server Error", String(err)));
      const reload = () => {
        // Recovery replaces the renderer that received the failed IPC reply.
        if (installError && stagedUpdateVersion) {
          pendingDownloadArgs = [stagedUpdateVersion, installError];
        }
        for (const win of BrowserWindow.getAllWindows()) if (!win.isDestroyed()) win.webContents.reload();
      };
      if (server.listening) reload();
      else server.once("listening", reload);
    };
  } catch (err) {
    if (selfDebug) return selfDebug.failed(err);
    console.error("[electron] failed to start hub:", err);
    dialog.showErrorBox(
      "Startup Error",
      `Failed to start hub server:\n\n${err.message}`
    );
    app.quit();
    return;
  }

  server.on("error", (err) => {
    if (selfDebug) return selfDebug.failed(err);
    console.error("[electron] hub server error:", err);
    dialog.showErrorBox(
      "Server Error",
      `Hub server encountered an error:\n\n${err.message}`
    );
    app.quit();
  });

  const onListening = () => {
    if (_shuttingDown) return;
    hubReady = true;
    background.start();
    if (!mainWindow) createWindow();
  };
  if (server.listening) onListening();
  else server.once("listening", onListening);
}

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (app.isReady()) showMainWindow();
  });

  app.whenReady().then(() => {
    selfDebug?.attach(electronSession.defaultSession);
    require('./media-permissions.cjs').installMediaPermissions(electronSession.defaultSession, {origin:`http://127.0.0.1:${HUB_PORT}`,BrowserWindow,systemPreferences});
    // Custom menu omits Cmd+W so the renderer can intercept it for tab close.
    const isMac = process.platform === "darwin";
    const template = [
      ...(isMac ? [{ role: "appMenu" }] : []),
      { role: "editMenu" },
      { role: "viewMenu" },
      {
        label: "Window",
        submenu: [
          { role: "minimize" },
          { role: "zoom" },
          ...(isMac ? [{ type: "separator" }, { role: "front" }] : []),
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
    background = createBackgroundController({
      app, Tray, Menu, nativeImage, dialog, powerSaveBlocker,
      getWindows: () => BrowserWindow.getAllWindows(), showWindow: showMainWindow,
      openMobile: openMobileAccess, getRemoteStatus: () => remoteStatusRef(),
      isQuitting: () => _shuttingDown || _installOnQuit,
      onChange: settings => {
        for (const win of BrowserWindow.getAllWindows()) {
          if (!win.isDestroyed()) win.webContents.send('desktop:background:changed', settings);
        }
      },
    });
    app.once('will-quit', () => background.dispose());
    setupIPC();
    if (selfDebug) void startServer().catch(error => selfDebug.failed(error));
    else startServer();

    // Sync window background with system theme
    nativeTheme.on("updated", () => {
      for (const win of BrowserWindow.getAllWindows()) {
        applyWindowTheme(win, nativeTheme.shouldUseDarkColors);
      }
    });

    if (!isDev && UPDATE_BASE_URL) {
      setupAutoUpdater();
      autoUpdater.checkForUpdates().catch((err) => {
        console.error("[updater] initial check failed:", err.message);
      });
    }

    // Pause / resume SSE and rendering when the system sleeps or wakes.
    powerMonitor.on("suspend", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("app:suspend");
      }
    });
    powerMonitor.on("resume", () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send("app:resume");
      }
    });
  });

  app.on("window-all-closed", () => {
    if (!background?.shouldHide()) app.quit();
  });

  // macOS: clicking the Dock icon while the main window is closed (but
  // tear-out windows keep the app alive) recreates the main window.
  app.on("activate", () => {
    if (app.isReady()) showMainWindow();
  });

  app.on("before-quit", (event) => {
    selfDebug?.beforeQuit();
    if (mainWindow) mainWindow.removeAllListeners("closed");
    if (_shuttingDown) {
      if (shutdownHubRef) event.preventDefault();
      return;
    }
    _shuttingDown = true;
    if (!shutdownHubRef) return;
    event.preventDefault();
    prepareShutdown()
      .catch((err) => {
        // A failed save is not a clean handoff to the updater's quit hook.
        autoUpdater.autoInstallOnAppQuit = false;
        console.error("[electron] shutdown failed:", err);
      })
      // app.quit() (not app.exit) so the normal will-quit/quit flow runs —
      // electron-updater installs the pending update there.
      .finally(() => { shutdownHubRef = null; app.quit(); });
  });
}
