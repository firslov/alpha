const { readSource, stageUpload, downloadGrant, MAX_TEXT, hash } = require('./browser-files.cjs');
const { createHash } = require('node:crypto');
const { isIP, BlockList } = require('node:net');
const nonPublic4 = new BlockList();
for (const [base, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
])
  nonPublic4.addSubnet(base, bits, 'ipv4');
const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const special6 = new BlockList();
for (const [base, bits] of [
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
])
  special6.addSubnet(base, bits, 'ipv6');
function publicAddress(address) {
  if (isIP(address) === 4) return !nonPublic4.check(address, 'ipv4');
  return isIP(address) === 6 && global6.check(address, 'ipv6') && !special6.check(address, 'ipv6');
}
async function publicDNS(session, hostname) {
  const { endpoints } = await session.resolveHost(hostname);
  return endpoints.length > 0 && endpoints.every((endpoint) => publicAddress(endpoint.address));
}
const { snapshot, resolveTarget } = require('./browser-dom.cjs');
const { runVision, resetVision } = require('./browser-vision.cjs');

function publicURL(raw) {
  if (typeof raw !== 'string' || raw.length > 2048) throw Error('Expected an HTTPS website address.');
  const url = new URL(raw),
    host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    !host.includes('.') ||
    isIP(host) ||
    host.includes(':') ||
    /(?:^|\.)(localhost|local|internal|lan|home|arpa)$/.test(host)
  )
    throw Error('Only HTTPS websites are supported.');
  return url;
}

function configureSession(session, origin, resolvePublic, onDownload) {
  session.setPermissionRequestHandler((_wc, _perm, answer) => answer(false));
  session.setPermissionCheckHandler(() => false);
  session.setDevicePermissionHandler(() => false);
  session.setDisplayMediaRequestHandler((_request, answer) => answer({}));
  session.on('will-download', onDownload);
  session.webRequest.onBeforeRequest(async (request, answer) => {
    try {
      if (request.resourceType !== 'mainFrame' && /^(data|blob):/.test(request.url)) return answer({});
      const url = publicURL(request.url);
      if (request.resourceType === 'mainFrame' && url.origin !== origin) return answer({ cancel: true });
      answer({ cancel: !(await resolvePublic(session, url.hostname)) });
    } catch {
      answer({ cancel: true });
    }
  });
}

function createBrowserPages({
  electron,
  notify = () => {},
  now = () => new Date(),
  resolvePublic = publicDNS,
}) {
  const activations = new Map(), visualPlugins = new Set();
  const pages = new Map(),
    operations = new Map(),
    mounted = new Map(),
    layouts = new Map(),
    configured = new WeakSet();
  function unmount(win) {
    const page = mounted.get(win);
    if (!page) return;
    mounted.delete(win);
    page.viewportClear = null; // A pending clear belongs only to this mount.
    // The compact pane temporarily detaches the same guest to show an approval.
    // Do not cancel that approval; navigation, resize and manual takeover still invalidate it.
    if (!win.isDestroyed()) win.contentView.removeChildView(page.view);
    return page;
  }
  function restore(page) {
    if (!page || pages.get(page.id) !== page) return;
    for (const [win, layout] of layouts) {
      if (layout.page === page && !win.isDestroyed() && win.isVisible() && !mounted.has(win)) {
        attach(win, page, layout.box);
        return;
      }
    }
  }
  function detach(win) {
    layouts.delete(win);
    restore(unmount(win));
  }
  const status = (id) => {
    const p = pages.get(id);
    if (!p) return null;
    const history = p.contents.navigationHistory;
    return { pageId: p.contents.id, origin: p.origin, manual: p.manual, collapsed: p.collapsed, keepOpen: p.keepOpen,
      ...(visualPlugins.has(p.owner.plugin) ? { vision: !!p.vision } : {}),
      back: history.canGoBack(), forward: history.canGoForward() };
  };
  function setCollapsed(p, collapsed) {
    if (p.collapsed === collapsed) return;
    p.collapsed = collapsed;
    if (collapsed) {
      // Detach immediately in every window; a delayed layout message must not remount it.
      for (const [win, layout] of layouts) if (layout.page === p) layouts.delete(win);
      for (const [win, page] of mounted) if (page === p) unmount(win);
    }
    notify(p.id);
  }
  function turnSettled(id) {
    (operations.get(id) ?? pages.get(id)?.owner)?.turnSettled();
  }
  function remove(p) {
    if (!p || pages.get(p.id) !== p) return;
    p.download?.cancel();
    for (const upload of p.uploads) void upload.dispose().catch(() => {});
    pages.delete(p.id);
    resetVision(p, false);
    p.revision++;
    p.refs.clear();
    p.daily.clear();
    for (const [win, layout] of layouts) if (layout.page === p) layouts.delete(win);
    for (const [win, page] of mounted) if (page === p) unmount(win);
    if (!p.contents.isDestroyed()) p.contents.close({ waitForBeforeUnload: false });
    notify(p.id);
  }
  function create(id, origin, owner, keepOpen) {
    if (pages.size >= 8) throw Error('Close an unused browser pane before opening another.');
    const partition =
      'persist:ashub-browser-' +
      createHash('sha256')
        .update(id + '\0' + origin)
        .digest('hex');
    const session = electron.session.fromPartition(partition);
    if (!configured.has(session)) {
      configureSession(session, origin, resolvePublic, (event, item, contents) => {
        const page = pages.get(id);
        if (page?.contents === contents && page.download) page.download.accept(event, item, contents);
        else event.preventDefault();
      });
      configured.add(session);
    }
    const view = new electron.WebContentsView({
      webPreferences: {
        session,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        disableDialogs: true,
        webviewTag: false,
      },
    });
    const contents = view.webContents;
    const p = {
      id,
      origin,
      owner,
      view,
      contents,
      manual: false,
      collapsed: false,
      keepOpen,
      uploads: [],
      download: null,
      downloadNeedsReset: false,
      revision: 0,
      hasLoadedPage: false,
      viewport: 'initial',
      refs: new Map(),
      consumed: new Set(),
      daily: new Map(),
      command: async (method, args) => contents.debugger.sendCommand(method, args),
    };
    resetVision(p, visualPlugins.has(owner.plugin) && !owner.visionOff);
    pages.set(id, p);
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    contents.on('will-prevent-unload', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.on('will-navigate', (event, url) => {
      try {
        if (publicURL(event.url || url).origin === origin) return;
      } catch {}
      event.preventDefault();
    });
    contents.on('did-start-navigation', (event, _url, _inPlace, isMainFrame) => {
      if (event.isMainFrame ?? isMainFrame) {
        resetVision(p);
        p.revision++;
        p.refs.clear();
      }
    });
    const navigated = () => {
      resetVision(p);
      p.revision++;
      p.refs.clear();
      notify(id);
    };
    contents.on('did-navigate', () => {
      // A committed document cannot inherit an outstanding grant from its predecessor.
      // did-start-navigation is insufficient: a legitimate file download starts
      // navigation without committing a replacement document.
      p.download?.cancel();
      navigated();
    });
    contents.on('did-navigate-in-page', (_event, _url, main) => {
      if (main) navigated();
    });
    const lost = () => {
      // Intentional replacement removes the old page before closing its contents.
      // A late event from that guest must not cancel the replacement's operation.
      if (pages.get(id) === p) owner.close();
    };
    contents.once('destroyed', lost);
    contents.once('render-process-gone', lost);
    try {
      contents.debugger.attach('1.3');
    } catch (e) {
      remove(p);
      throw e;
    }
    notify(id);
    return p;
  }
  const trackedWindows = new WeakSet();
  function mount(win, id, bounds) {
    const p = pages.get(id);
    if (!p || p.collapsed || !bounds || win.isDestroyed()) {
      detach(win);
      return;
    }
    if (!trackedWindows.has(win)) {
      trackedWindows.add(win);
      win.once('closed', () => detach(win));
      win.webContents.on('render-process-gone', () => detach(win));
      win.webContents.on('did-start-navigation', (event, _url, inPlace, isMainFrame) => {
        if ((event.isMainFrame ?? isMainFrame) && !(event.isSameDocument ?? inPlace)) detach(win);
      });
    }
    const zoom = win.webContents.getZoomFactor();
    const box = Object.fromEntries(
      ['x', 'y', 'width', 'height'].map((k) => [k, Math.round(bounds[k] * zoom)]),
    );
    if (!Object.values(box).every(Number.isFinite) || box.width < 1 || box.height < 1) {
      detach(win);
      return;
    }
    // Remember valid layouts even when the window cannot take ownership yet.
    // Withdrawing a layout is distinct from losing the shared native view.
    layouts.set(win, { page: p, box });
    const previous = mounted.get(win);
    if (previous && previous !== p) unmount(win);
    for (const [other, page] of mounted) {
      if (other === win || page !== p) continue;
      if (!win.isFocused() && other.isVisible()) {
        restore(previous);
        return;
      }
      unmount(other);
      break;
    }
    attach(win, p, box);
    if (previous !== p) restore(previous);
  }
  function attach(win, p, box) {
    if (mounted.get(win) !== p) {
      win.contentView.addChildView(p.view);
      mounted.set(win, p);
    }
    if (p.vision) {
      const old = p.view.getBounds();
      if (old.width !== box.width || old.height !== box.height) resetVision(p);
    }
    p.view.setBounds(box);
    if (p.viewport === 'initial') p.viewport = 'native';
    if (p.viewport === 'virtual' && !p.viewportClear) {
      // Do not capture against the virtual layout. A later mount can recover a failed clear.
      const clear = p.viewportClear = p.command('Emulation.clearDeviceMetricsOverride');
      const finish = state => {
        if (p.viewportClear !== clear) return;
        p.viewportClear = null;
        p.viewport = state;
      };
      void clear.then(() => finish('native'), () => finish('virtual'));
    }
  }
  function control(id, action, pageId) {
    const p = pages.get(id);
    if (!p || (pageId !== undefined && p.contents.id !== pageId)) return;
    if (action === 'close') {
      p.owner.close();
      return;
    }
    if (action === 'expand') {
      setCollapsed(p, false);
      return;
    }
    if (action === 'keep-open') {
      if (!p.collapsed) {
        p.keepOpen = !p.keepOpen;
        notify(id);
      }
      return;
    }
    if (action === 'vision-on' || action === 'vision-off') {
      if (pageId !== p.contents.id || !visualPlugins.has(p.owner.plugin)) return;
      if (action === 'vision-on' && (p.manual || p.collapsed)) return;
      p.owner.visionOff = action === 'vision-off';
      resetVision(p, !p.owner.visionOff);
      notify(id);
      return;
    }
    if (p.collapsed) return;
    if (action === 'back' || action === 'forward') {
      const history = p.contents.navigationHistory;
      if (action === 'back' ? !history.canGoBack() : !history.canGoForward()) return;
      p.owner.cancel();
      if (action === 'back') history.goBack();
      else history.goForward();
      return;
    }
    if (action === 'manual' || action === 'resume') {
      p.manual = action === 'manual';
      resetVision(p);
      p.revision++;
      p.refs.clear();
      p.owner.cancel();
      notify(id);
      if (p.manual) p.contents.focus();
    }
  }

  function enable(plugin, signal, vision = false) {
    if (signal.aborted) return;
    if (vision === true) visualPlugins.add(plugin);
    else visualPlugins.delete(plugin);
    activations.set(plugin, signal);
    signal.addEventListener(
      'abort',
      () => {
        if (activations.get(plugin) !== signal) return;
        activations.delete(plugin);
        visualPlugins.delete(plugin);
        for (const p of pages.values()) if (p.owner.plugin === plugin) p.owner.close();
      },
      { once: true },
    );
  }
  function bind(id, plugin, approve, cwd) {
    let pending;
    let disposed = false;
    let used = false;
    let collapseAfterOperation = false;
    const collapseIfIdle = () => {
      const p = pages.get(id);
      if (p?.owner === owner && !p.manual && !p.keepOpen) setCollapsed(p, true);
    };
    const owner = {
      plugin,
      available() {
        return !disposed && activations.has(plugin);
      },
      cancel() {
        pending?.abort();
      },
      close() {
        owner.cancel();
        used = collapseAfterOperation = false;
        const p = pages.get(id);
        if (p?.owner === owner) remove(p);
      },
      turnSettled() {
        if (!used) return;
        used = false;
        // The browser operation owns approval, download confirmation and cleanup.
        if (pending) collapseAfterOperation = true;
        else collapseIfIdle();
      },
      async run(request, signal) {
        if (!request || typeof request !== 'object') throw Error('Invalid browser request.');
        const { op, ref, url, value, daily, references, sourcePath, editor } = request;
        const req = { op, ref, url, value, daily, references, sourcePath, editor, key: request.key, expect: request.expect };
        if (req.op === 'close') {
          owner.close();
          return { closed: true };
        }
        if (pending) throw Error('Another browser operation is in progress.');
        if (!owner.available()) throw Error('Browser extension is disabled.');
        const controller = new AbortController();
        pending = controller;
        const active = AbortSignal.any([
          controller.signal,
          activations.get(plugin),
          ...(signal ? [signal] : []),
        ]);
        const confirm = async (title, fields, browser, scope, manualOnly = false, approvalSignal = active) => {
          active.throwIfAborted();
          approvalSignal.throwIfAborted();
          const decision = await approve(
            {
              title, browser, scope, manualOnly,
              items: [{ title: manualOnly ? title : 'Browser', fields: fields.map(([label, value]) => ({ label, value: String(value) })) }],
            },
            approvalSignal,
          );
          active.throwIfAborted();
          approvalSignal.throwIfAborted();
          if ((manualOnly && decision !== true) || (decision !== true && decision !== 'automatic')) throw Error('Browser permission denied or expired.');
          return decision;
        };
        try {
          active.throwIfAborted();
          let p = pages.get(id);
          if (p && p.owner !== owner) throw Error('Browser belongs to another activation.');
          if (p?.manual) throw Error('Manual control is active. Return control in the browser pane.');
          const url = req.op === 'open' ? publicURL(req.url) : null;
          if (!url && !p) throw Error('Open a browser page first.');
          const visual = req.op === 'screenshot' || req.op === 'pointer' || req.op === 'saveScreenshot';
          if (!url && !visual && !['observe', 'click', 'key', 'fill', 'write', 'upload', 'download'].includes(req.op)) throw Error('Unsupported browser operation.');
          if (visual && (!visualPlugins.has(plugin) || !p.vision)) throw Error('Browser vision is off. Only the user can enable it with the eye button in this page’s toolbar.');
          if (p?.vision?.last && !visual && req.op !== 'observe') p.vision.last.spent = true;
          operations.set(id, owner);
          used = true;
          if (p) setCollapsed(p, false);
          if (url) {
            if (
              !p ||
              p.origin !== url.origin ||
              p.downloadNeedsReset ||
              (p.contents.getURL() !== url.href && p.lastOpen !== url.href)
            ) {
              await confirm('打开网页 · Open website', [
                ['URL', url.href],
                [
                  '权限 / Access',
                  visualPlugins.has(plugin) && !owner.visionOff
                    ? '读取本站内容，含网页截图（可在网页面板关闭）；按对话保留登录状态 · Read this site, including screenshots (optional in the web pane)'
                    : '读取此站点的页面内容，按对话保留登录状态 · Read this site in this conversation',
                ],
                ...(p?.downloadNeedsReset ? [['恢复 / Recovery', '丢弃未保存页面状态并重建浏览器，保留持久化站点数据，不重放原操作 · Discard unsaved page state and rebuild; keep persistent site data without replaying the previous action.']] : []),
              ], { action: 'open', origin: url.origin }, 'site');
            }
            if (pages.get(id) !== p) throw Error('Browser was replaced.');
            if (!p || p.origin !== url.origin || p.downloadNeedsReset) {
              const keepOpen = p?.keepOpen ?? false;
              remove(p);
              p = create(id, url.origin, owner, keepOpen);
            }
            p.lastOpen = url.href;
            // Reopening the same URL refreshes its current state for recurring tasks.
            // stop() only interrupts navigation, not an outstanding CDP command.
            // Race each await separately so a late reply cannot start a new load.
            const interrupted = Promise.withResolvers();
            const abort = () => {
              interrupted.reject(active.reason ?? Error('Browser navigation timed out.'));
              if (!p.contents.isDestroyed()) p.contents.stop();
            };
            const wait = operation => Promise.race([operation, interrupted.promise]);
            active.addEventListener('abort', abort, { once: true });
            const timeout = setTimeout(abort, 20000);
            try {
              // Chromium only initializes a renderer after its first navigation.
              // An unmounted view needs a layout viewport before site scripts run.
              if (p.viewport === 'initial') {
                await wait(p.contents.loadURL('about:blank'));
                active.throwIfAborted();
                if (p.viewport === 'initial') {
                  p.viewport = 'virtual';
                  await wait(p.command('Emulation.setDeviceMetricsOverride', {
                    width: 480,
                    height: 640,
                    deviceScaleFactor: 0,
                    mobile: false,
                    dontSetVisibleSize: true,
                  }));
                  active.throwIfAborted();
                }
              }
              await wait(p.contents.loadURL(url.href));
              active.throwIfAborted();
              if (!p.hasLoadedPage) {
                const history = p.contents.navigationHistory;
                if (history.getActiveIndex() > 0 && history.getEntryAtIndex(0)?.url === 'about:blank') {
                  history.removeEntryAtIndex(0);
                  notify(id);
                }
              }
              p.hasLoadedPage = true;
            } catch (e) {
              // A later failed/interrupted load must not destroy a usable navigation history.
              if (pages.get(id) === p) {
                if (!p.hasLoadedPage && !p.manual) remove(p);
                else notify(id);
              }
              throw e;
            } finally {
              clearTimeout(timeout);
              active.removeEventListener('abort', abort);
            }
          }
          const revision = p.revision;
          const check = () => {
            active.throwIfAborted();
            if (
              pages.get(id) !== p ||
              p.revision !== revision ||
              p.manual ||
              p.contents.mainFrame.origin !== p.origin ||
              publicURL(p.contents.getURL()).origin !== p.origin
            )
              throw Error('Page changed. Observe again.');
          };
          check();
          if (visual) {
            const signal = AbortSignal.any([active, p.vision.controller.signal]);
            const ready = () => {
              check();
              signal.throwIfAborted();
              if (!visualPlugins.has(plugin) || p.contents.isLoadingMainFrame() || p.viewport !== 'native')
                throw Error('Show the current web pane and wait for loading to finish before using browser vision.');
            };
            return await runVision({ page: p, signal, check: ready, nativeImage: electron.nativeImage, cwd,
              approve: (title, fields) => confirm(title, fields, undefined, 'once', true, signal) }, request);
          }
          if (req.op === 'open' || req.op === 'observe') {
            const references = req.references !== false;
            try {
              return await snapshot(p, check, active, references, req.op === 'open' ? 2000 : undefined);
            } catch (error) {
              if (req.op !== 'observe' || !references || error.code !== 'BROWSER_AX_TIMEOUT') throw error;
              // Retry only an explicit read on the same page. The first read
              // cannot publish refs after timing out; action reads keep their own budget.
              check();
              return await snapshot(p, check, active, references);
            }
          }
          if (req.op === 'download' && p.downloadNeedsReset)
            throw Error('The previous download may still produce additional files. Reopen this page with browser_open before another download; unsaved page edits will be lost.');
          const writing = req.op === 'fill' || req.op === 'write';
          if (req.op === 'write' && req.sourcePath !== undefined && req.value !== undefined)
            throw Error('Specify either text or sourcePath, not both.');
          const source = (req.op === 'write' && req.sourcePath !== undefined) || req.op === 'upload'
            ? readSource(cwd, req.sourcePath, req.op === 'write') : null;
          const navigation = req.op === 'key';
          if (navigation && (!['Escape','ArrowUp','ArrowDown'].includes(req.key) || req.daily !== undefined || req.value !== undefined || req.expect !== undefined)) throw Error('Unsupported menu navigation.');
          const value = navigation ? req.key : writing ? (source ? source.text : req.value) : '';
          if (typeof value !== 'string' || value.length > (req.op === 'fill' ? 1000 : MAX_TEXT) || (writing && value.includes('\0')) || (req.op === 'write' && Buffer.byteLength(value, 'utf8') > MAX_TEXT))
            throw Error('Field value exceeds the allowed length.');
          if (req.daily && req.op !== 'click') throw Error('Recurring grants are only supported for ordinary clicks.');
          if (req.op === 'upload' && p.uploads.length >= 32) throw Error('Close and reopen the page before uploading more files.');
          const action = req.op === 'download' ? 'click' : req.op === 'write' && req.editor === true ? 'editor' : req.op;
          const daily = req.daily === true;
          let download;
          // Virtualized lists can reuse a still-connected button for a different row.
          // Compare the live AX context before showing the approval and again after it.
          const validateContext = async () => {
            if (!p.refs.get(req.ref)?.context) return;
            await snapshot(p, check, active);
            if (!p.refs.has(req.ref)) throw Error('Control changed. Observe again.');
          };
          await validateContext();
          const target = await resolveTarget(p, req.ref, check, active, daily);
          try {
            const info = await target.call(action, value, null);
            check();
            if (info.blocked) throw Error(info.blocked);
            if (info.changed) throw Error('Editor changed. Observe again.');
            if (daily && (!info.dailyEligible || !target.entry.name))
              throw Error(
                'Daily approval requires a named standalone button with a unique stable ID, including its component hosts.',
              );
            const key = JSON.stringify([info.identity, target.entry.name]);
            const observedAt = now();
            const today = observedAt.toDateString();
            if (daily) {
              for (const [targetKey, record] of p.daily) {
                if (record.expires <= observedAt.getTime() && record.lastDay !== today) p.daily.delete(targetKey);
              }
            }
            const previousGrant = daily ? p.daily.get(key) : undefined;
            if (previousGrant?.lastDay === today) return { status: 'already-attempted' };
            const grant = previousGrant && observedAt.getTime() < previousGrant.expires;
            let automatic = false;
            if (!grant) {
              const fields = [
                ['URL', p.contents.getURL()],
                ['控件 / Control', target.entry.name || target.entry.role],
                ...(target.entry.context ? [['区域 / Context', target.entry.context]] : []),
                ...(navigation ? [['菜单按键 / Menu key', value]] : []),
                ...info.fields,
              ];
              if (info.checked != null) fields.push(['当前勾选 / Checked', String(info.checked)]);
              if (info.destination) fields.push(['目标地址 / Destination', info.destination]);
              if (writing) {
                fields.push(['填写 / Fill', value.length > 1000 ? value.slice(0, 240).toWellFormed() + `… (${value.length} characters)` : value]);
                fields.push(['SHA-256', hash(value)]);
              }
              if (source) fields.push(['本地文件 / Source', source.file], ['文件大小 / Bytes', source.bytes.length], ['文件 SHA-256', source.sha256]);
              if (req.op === 'download') fields.push(['保存到 / Save to', cwd || 'No working directory'], ['下载 / Download', '允许此站点下载一个文件，最大 64 MiB · Receive one file from this site, up to 64 MiB; saving requires separate manual confirmation']);
              if (daily) {
                fields.push(['按钮位置 / Button path', info.dailyPath.join(' → ')]);
                fields.push([
                  '重复授权 / Schedule',
                  '本对话此页面的同一按钮，每天最多一次，有效七天。关闭页面撤销 · Once per day for seven days, until closed.',
                ]);
              }
              const decision = await confirm(
                writing ? '填写网页 · Write content' : req.op === 'upload' ? '上传文件 · Upload file' : req.op === 'download' ? '下载文件 · Download file' : '点击网页控件 · Click control',
                fields, { action: req.op, origin: p.origin }, daily ? 'daily7' : 'once',
              );
              automatic = decision === 'automatic';
            }
            check();
            // Reserve only when the renderer command is about to be sent, after
            // host-side checks. A lost response must still count as an attempt.
            let expired;
            const reserve = () => {
              if (!daily) return;
              const at = now();
              if (grant && at.getTime() >= previousGrant.expires) {
                expired = new Error('Daily approval expired before dispatch. Request approval again.');
                throw expired;
              }
              p.daily.set(key, {
                lastDay: at.toDateString(),
                // Plugin-wide consent applies to this attempt. Only a manual
                // approval of the schedule may authorize clicks on future days.
                expires: automatic ? 0 : grant ? previousGrant.expires : at.getTime() + 7 * 86400000,
              });
            };
            const expected = { identity: info.identity, daily };
            // Probe only. Never retry a dispatch or consume a daily grant during settling.
            if (action === 'click') {
              let previous;
              for (let attempt = 0; attempt < 5; attempt++) {
                if (attempt) await new Promise(resolve => setTimeout(resolve, 60));
                check();
                const probe = await target.call(action, value, { ...expected, probe: true });
                check();
                if (probe.changed || (probe.blocked && !probe.covered))
                  throw Error(probe.blocked || 'Control changed. Observe again.');
                if (previous && probe.geometry?.every((v, i) => Math.abs(v - previous[i]) <= 0.5)) {
                  expected.geometry = probe.geometry;
                  break;
                }
                previous = probe.geometry;
              }
              if (!expected.geometry) throw Error(previous ? 'Control is moving. Observe again.' : 'Control is covered. Use manual control.');
            }
            await validateContext();
            check();
            const before = new Set(p.refs.keys());
            p.refs.delete(req.ref);
            p.consumed.add(req.ref);
            if (p.consumed.size > 128) p.consumed.delete(p.consumed.values().next().value);
            let result;
            try {
              result = await target.call(action, value, expected, () => {
                reserve();
                if (req.op === 'download') download = downloadGrant({ page: p, cwd, signal: active,
                  confirmReceived: async (file, signal) => (await confirm(
                    '确认收到的文件 / Confirm received file',
                    [['站点 / Site', file.origin], ['文件 / File', file.name], ['大小 / Bytes', file.bytes], ['SHA-256', file.sha256],
                     ['来源说明 / Attribution', '无法验证由哪次页面操作触发。请确认此实际文件符合预期，否则拒绝 · The triggering action is not verified. Approve only if this actual file is expected.'],
                     ['内容预览（不可信） / Untrusted preview', file.preview], ['保存到 / Save to', cwd]],
                    undefined, 'once', true, signal)) === true,
                });
              });
            } catch (error) {
              if (expired && error === expired) throw error;
              throw Error(`Could not confirm action: ${error.message}. Inspect the page before retrying.`);
            }
            if (result?.changed || result?.blocked) {
              download?.discard();
              // The isolated world explicitly declined before clicking or filling.
              if (daily) {
                if (previousGrant) p.daily.set(key, previousGrant);
                else p.daily.delete(key);
              }
              throw Error(result.blocked || 'Page changed during approval. Observe again.');
            }
            if (req.op === 'upload') {
              check();
              const staged = stageUpload(source);
              p.uploads.push(staged);
              const files = await target.upload(staged.file);
              const verified = files?.length === 1 && files[0].size === source.bytes.length && files[0].name === require('node:path').basename(source.file);
              return { status: verified ? 'verified' : 'unverified', files, sha256: source.sha256 };
            }
            if (download) return await download.promise;
            if (writing) return { status: result?.verified ? 'verified' : 'unverified', characters: result?.actualValue?.length, sha256: typeof result?.actualValue === 'string' ? hash(result.actualValue) : undefined, sourceSha256: source?.sha256, adapter: result?.adapter || 'text-field', message: 'Read-back verifies the editor value, not server-side saving. Submit separately.' };
            if (navigation || req.op === 'click') {
              try {
                check();
                const after = await snapshot(p, check, AbortSignal.any([active, AbortSignal.timeout(700)]));
                const changes = after.items.filter(row => {
                  if (!row.ref) return false;
                  if (navigation && row.focused) return true;
                  if (before.has(row.ref)) return false;
                  const next = p.refs.get(row.ref);
                  // Consuming a ref is not a UI change.
                  if (next.node === target.entry.node && next.state === target.entry.state &&
                      next.checked === target.entry.checked && next.name === target.entry.name &&
                      next.context === target.entry.context && next.role === target.entry.role && next.url === target.entry.url) return false;
                  return row.role.startsWith('menuitem') || /menu|dialog|listbox/.test(row.context || '') ||
                    row.expanded !== undefined || row.selected !== undefined || row.checked !== undefined;
                }).sort((a, b) => Number(!!b.focused) - Number(!!a.focused));
                if (changes.length) return { status: 'performed', changes: changes.slice(0, 8), truncated: changes.length > 8 || after.truncated };
              } catch { /* A failed observation never replays an action. */ }
            }
            return { status: 'performed' };
          } finally {
            download?.cancel();
            target.release();
          }
        } finally {
          if (pending === controller) pending = undefined;
          if (operations.get(id) === owner) operations.delete(id);
          if (collapseAfterOperation) {
            collapseAfterOperation = false;
            collapseIfIdle();
          }
        }
      },
    };
    return Object.freeze({
      available: owner.available,
      run: owner.run,
      close() {
        disposed = true;
        owner.close();
      },
    });
  }
  return {
    enable,
    bind,
    status,
    turnSettled,
    mount,
    detach,
    control,
    close() {
      for (const p of [...pages.values()]) p.owner.close();
    },
  };
}
module.exports = { createBrowserPages, publicURL, publicAddress };
