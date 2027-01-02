/* The remote UI has no kernel or secrets: all effects are delegated to the local Hub. */
const { toolActivityKey, usageMetrics } = globalThis.AsHubConversationPresentation;
const { toolDisplayName, thinkingPreview, renderThinkingContent, activityTimestamp, renderActivityTime, diagnosticState, childLaunch, turnLifecycle, activityState } = globalThis.AsHubConversationPresentation;
const $ = id => document.getElementById(id);
const base = new URL('./', location.href);
let user = '', device = '', session = '', devices = [], sessions = [], source, generation = 0, poll, authMode = 'login';
let deviceListReady = false, sessionListDevice = '';
// Device reachability and completion of this subscription's replay are distinct.
const SYNC_WAIT_MS = 12000;
const streamViewer = crypto.randomUUID();
let streamAttempt = 0, streamRenewal;
let syncPhase = 'idle', syncWait = null, syncTimer = null, reconnectTimer = null, reconnectAttempt = 0, pageSuspended = false;
let pagedHistory = false;
const viewHidden = () => document.hidden || pageSuspended;
const onlineDevice = () => devices.some(d => d.id === device && d.online);
const ownsSyncWait = wait => !!wait && wait.generation === generation && wait.device === device && wait.session === session;
function clearSyncTimers() {
  clearTimeout(syncTimer); syncTimer = null;
  clearTimeout(reconnectTimer); reconnectTimer = null;
}
function renderConnectionStatus() {
  const d = devices.find(d => d.id === device);
  const waiting = !streamReady && ownsSyncWait(syncWait) && !viewHidden() && !!d?.online && !!session;
  const overdue = waiting && Date.now() - syncWait.started >= SYNC_WAIT_MS;
  const limited = !!d?.online && !!session && syncPhase === 'limited';
  let title = '', hint = '';
  if (!d) { title = '尚未绑定电脑'; hint = '在桌面端打开「设备互联 → 允许其他设备访问本机」，登录同一账号并确认共享目录。'; }
  else if (!d.online) { title = '电脑离线'; hint = '请保持电脑联网、alpha 运行，并在「设备互联 → 允许其他设备访问本机」开启共享。草稿已保留。'; }
  else if (!session) title = '电脑在线 · 请选择对话';
  else if (viewHidden() || syncPhase === 'paused') { title = '连接已暂停，等待重新同步'; hint = '返回页面后自动同步；草稿已保留。'; }
  else if (streamReady) title = '已同步 · 在电脑上执行';
  else if (limited) { title = '打开的远控对话过多'; hint = '请关闭一个不用的远控对话窗口，然后重新同步。草稿与发送回执已保留。'; }
  else if (syncPhase === 'reconnecting') { title = '连接中断，正在自动重连…'; hint = overdue ? '仍未完成同步。可检查手机网络，或重新同步此对话；不会重发消息。' : '请检查手机网络，连接恢复后会自动同步。草稿已保留。'; }
  else {
    title = pagedHistory ? '已显示历史 · 正在连接实时对话…' : '正在同步对话…';
    if (overdue) hint = '同步用时较长，可重新同步此对话；草稿和待确认的发送状态会保留。';
  }
  if ($('connection').textContent !== title) $('connection').textContent = title;
  $('connection').dataset.state = !d ? 'unbound' : !d.online ? 'offline' : !session ? 'idle' : viewHidden() || syncPhase === 'paused' ? 'paused' : streamReady ? 'ready' : syncPhase;
  if ($('sync-help') && $('sync-help').textContent !== hint) $('sync-help').textContent = hint;
  if ($('sync-status')) $('sync-status').hidden = !session || !hint || viewHidden();
  if ($('sync-retry')) { $('sync-retry').hidden = !overdue && !limited; $('sync-retry').disabled = !overdue && !limited; }
}
function beginSync(phase, preserve = false) {
  const previous = preserve && ownsSyncWait(syncWait) ? syncWait : null;
  clearTimeout(syncTimer); syncTimer = null;
  streamReady = false; syncPhase = phase; replayRequestPhase = null;
  // A fresh object also invalidates callbacks already queued by a cleared timer.
  syncWait = session && onlineDevice() && !viewHidden() ? {
    generation, device, session, started: previous?.started ?? Date.now(),
  } : null;
  const wait = syncWait;
  const arm = () => {
    if (syncWait !== wait || !ownsSyncWait(wait) || streamReady || viewHidden() || !onlineDevice()) return;
    const remaining = SYNC_WAIT_MS - (Date.now() - wait.started);
    if (remaining > 0) syncTimer = setTimeout(arm, remaining);
    else { syncTimer = null; renderConnectionStatus(); }
  };
  arm(); renderConnectionStatus(); controls();
}
function finishSync() {
  clearSyncTimers(); syncWait = null; syncPhase = 'ready'; reconnectAttempt = 0;
  streamReady = true; streamPaused = false; renderConnectionStatus();
}

let liveSegment = false, authGeneration = 0, authSubmitting = false, pendingSend = null, deviceRequest = 0;
let turnQuestion = '';
let reply = null, activity = false, details = null, images = [], sending = false, streamReady = false, renderTimer;
let activityEventTime = null;
const permissions = new Map();
const pendingDecisions = new Set();
const sessionActionBusy = new Set();
const permissionRecords = new Map();
let pluginEntries = [], pluginResourceDispose = null, progressBinding = null, workflowStatusKnown = false;
// Old project names/history remain navigable after a transient error. Counts
// describe live obligations, so never keep presenting a cached count as fresh.
function forgetWorkflowStatus() { if (workflowStatusKnown) { workflowStatusKnown = false; renderSessions(); } }
let groups = [], capabilities = {}, capabilitiesDevice = '', catalogRequest = 0, taskView = 0;
let modelInfo = {}, modelRevision = 0, modelPicker = null, todo = null, turnOutcome = '', usage = null;
const phases = new Set(), toolSteps = new Map();
// Ownership follows the displayed history, independently of active-work maps.
// Completed/previous-turn rows can still receive buffered output or results.
const diagnosticOwners = new Map();
const subagentLaunchOwners = new Map();
const agentSteps = new Map(), activityNode = $('activity'), activityText = $('activity-text');
let requestPhase = '', replayRequestPhase = null, responseStreaming = false, streamPaused = false, recordsDirty = false;
const requestLabels = { sending: '正在发送上下文并等待响应', waiting: '已连接，正在等待回复', retrying: '正在重试连接' };
// Writes and removals remain authoritative for this page even if persistence fails.
const memoryStorage = new Map(), inFlightSends = new Map(), pendingChecks = new Map();
const storage = {
  get(k) { if (memoryStorage.has(k)) return memoryStorage.get(k); try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { memoryStorage.set(k, String(v)); try { localStorage.setItem(k, v); } catch {} },
  remove(k) {
    memoryStorage.set(k, null);
    try {
      localStorage.removeItem(k);
      // Keep tombstones on storage failure, but let later cross-tab sends surface.
      if (/:pending(?::draft|:images)?$/.test(k)) memoryStorage.delete(k);
    } catch {}
  }
};
const key = suffix => `ashub-mobile:${user}:${device}:${session}:${suffix}`;
// Navigation stores IDs only. All labels and access come from fresh authorized catalogs.
let navigation = { recent: [], expanded: [], collapsed: [], last: '' }, restoreSession = false, navigationTouched = false;
const navigationKey = () => `ashub-mobile-navigation:${user}:${device}`;
const preferredDeviceKey = () => `ashub-mobile-device:${user}`;
function cancelSessionRestore() {
  // Explicit navigation wins even when the device/catalog is not loaded yet.
  navigationTouched = true; restoreSession = false;
}
function loadNavigation() {
  let saved; try { saved = JSON.parse(storage.get(navigationKey()) || '{}'); } catch {}
  const ids = value => Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string' && id.length <= 200))].slice(0, 100) : [];
  navigation = { recent: ids(saved?.recent).slice(0, 6), expanded: ids(saved?.expanded), collapsed: ids(saved?.collapsed), last: typeof saved?.last === 'string' ? saved.last : '' };
  restoreSession = !navigationTouched && !!navigation.last;
}
function saveNavigation() {
  if (user && device) storage.set(navigationKey(), JSON.stringify(navigation));
}
function projectFor(s) {
  return s && (s.projectId !== undefined ? groups.find(p => p.id === s.projectId) : groups.find(p => p.sessionIds.includes(s.instanceId)));
}
function pluginEntryFor(id) {
  return pluginEntries.find(entry => entry.sessionId === id);
}
function pluginEntryIsShared(entry) {
  return sessions.some(s => s.instanceId === entry.sessionId)
    && pluginEntries.some(e => e.sessionId === entry.sessionId && e.pluginId === entry.pluginId
      && e.key === entry.key && e.resource === entry.resource);
}
function sessionProjects() { return new Map(sessions.map(s=>[s.instanceId,s.projectId])); }
function progressSources(project, live) {
  if (!project || !capabilities.pluginResources || !Array.isArray(project.progressSources)) return [];
  live ??= sessionProjects();
  const members=new Set(project.sessionIds);
  return project.progressSources.filter(e=>e && members.has(e.sessionId) && live.has(e.sessionId)
    && (live.get(e.sessionId)===undefined || live.get(e.sessionId)===project.id)
    && typeof e.pluginId==='string' && /^[a-z0-9][a-z0-9-]{0,79}$/.test(e.pluginId)
    && typeof e.resourceId==='string' && /^[a-z][a-z0-9-]{0,79}$/.test(e.resourceId)
    && ('placement' in e ? e.placement?.kind==='project-progress' && typeof e.placement.projectId==='string' && /^[a-zA-Z0-9-]{1,100}$/.test(e.placement.projectId) && e.placement.projectId===project.id
      : e.resourceId===`progress-${project.id}-${e.sessionId}`));
}
function workflowCounts(sources) {
  let running=0,confirmation=0; if(!workflowStatusKnown)return {running,confirmation}; const owners=new Set();
  for(const s of sources){const n=s.progress,key=JSON.stringify([s.pluginId,s.sessionId]);
    if(!n||![n.running,n.confirmation].every(v=>Number.isSafeInteger(v)&&v>=0&&v<=1_000_000)||owners.has(key))continue;
    owners.add(key);running+=n.running;confirmation+=n.confirmation;
  }
  return {running,confirmation};
}
const workflowIcon = confirm => `<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${confirm?'<path d="m7.1 1.9-5.2 5.2a1.25 1.25 0 0 0 0 1.8l5.2 5.2a1.25 1.25 0 0 0 1.8 0l5.2-5.2a1.25 1.25 0 0 0 0-1.8L8.9 1.9a1.25 1.25 0 0 0-1.8 0Z"/><circle cx="8" cy="8" r="1.3" fill="currentColor" stroke="none"/>':'<rect x="1.6" y="2.1" width="5.1" height="4.5" rx="1.3"/><path d="M4.1 6.8v2.1a2.6 2.6 0 0 0 2.6 2.6h2"/><rect x="9.1" y="9.3" width="5.1" height="4.5" rx="1.3"/>'}</svg>`;
function showProgress(projectId, indicator=false) {
  const project=groups.find(p=>p.id===projectId), catalog=progressSources(project), did=device;
  if(!onlineDevice())return;
  const selected = list => {
    if (!indicator) return list;
    const {confirmation}=workflowCounts(list);
    return list.filter(s=>{const n=workflowCounts([s]);return confirmation?n.confirmation:n.running});
  };
  const sources=selected(catalog);
  const auth=authGeneration, view=generation;
  const restore=()=>{
    if(auth!==authGeneration || view!==generation || did!==device)return;
    const group=[...$('sessions').querySelectorAll('[data-group-id]')].find(e=>e.dataset.groupId===projectId);
    const target=[group?.querySelector(indicator?'.nav-workflow-signal':'.nav-progress'),group?.querySelector('.nav-group-toggle'),sessionSearchTarget()].find(e=>e && !e.disabled && e.getClientRects().length);
    target?.focus({preventScroll:true});
  };
  const open=e=>{
    const shared=()=>device===did && devices.some(d=>d.id===did&&d.online) && progressSources(groups.find(p=>p.id===projectId)).some(v=>v.pluginId===e.pluginId&&v.resourceId===e.resourceId&&v.sessionId===e.sessionId);
    if(!shared())return;
    return openPluginResource({label:'工作流',projectName:project.name,sessionId:e.sessionId,resource:e.resourceId,pluginId:e.pluginId,projectId},shared,restore);
  };
  if(sources.length===1)return open(sources[0]);
  if(sources.length) {
    const choices=el('div','','workflow-coordinators'), entries=new Map();
    const identity=s=>JSON.stringify([s.pluginId,s.resourceId,s.sessionId]);
    modal('选择协调对话',[el('p','按协调对话查看已共享的工作流和历史记录。','workflow-chooser-note'),choices],restore,project.name);
    // Keep shared targets in place during a tap, but include newly eligible owners.
    progressBinding=()=>{
      if(device!==did || !onlineDevice())return false;
      const current=progressSources(groups.find(p=>p.id===projectId));
      const live=new Map(current.map(s=>[identity(s),s]));
      for(const key of entries.keys())if(!live.has(key))return false;
      for(const e of selected(current)){
        const key=identity(e);
        if(entries.has(key))continue;
        const choice=button('',()=>open(e)), label=el('span'), badge=el('span','','workflow-record-status');
        choice.append(label,badge); choices.append(choice); entries.set(key,{label,badge});
      }
      const titles=new Map(sessions.map(s=>[s.instanceId,s.title||'协调对话']));
      const counts=new Map(), resourceCounts=new Map();
      for(const key of entries.keys()){
        const e=live.get(key), title=titles.get(e.sessionId), ref=JSON.stringify([title,e.resourceId]);
        counts.set(title,(counts.get(title)||0)+1);resourceCounts.set(ref,(resourceCounts.get(ref)||0)+1);
      }
      for(const [key,{label,badge}] of entries){
        const e=live.get(key), title=titles.get(e.sessionId);
        const ref=resourceCounts.get(JSON.stringify([title,e.resourceId]))>1?`${e.pluginId}/${e.resourceId}`:e.resourceId;
        const name=counts.get(title)>1?`${title} · ${ref}`:title;
        if(label.textContent!==name)label.textContent=name;
        const n=workflowCounts([e]);
        badge.hidden=!n.confirmation&&!n.running;
        badge.dataset.tone=n.confirmation?'attention':'active';
        badge.textContent=n.confirmation?'需在桌面确认':n.running?'进行中':'';
      }
      return true;
    };
    syncProgressBinding();
  }
}
function sortProjectMembers(project, members) {
  const pins = new Map((project.pinnedSessionIds || []).filter(id => members.some(s => s.instanceId === id)).map((id, i) => [id, i]));
  return members.sort((a, b) => (pins.get(a.instanceId) ?? pins.size) - (pins.get(b.instanceId) ?? pins.size));
}
function syncChatTitle() {
  const current = sessions.find(s => s.instanceId === session), project = projectFor(current);
  $('chat-title').textContent = session ? (current?.title || '新对话') : '';
  const entry = pluginEntryFor(session), label = $('chat-project');
  if (label) { label.textContent = entry?.description || project?.name || ''; label.hidden = !label.textContent; }
}
function rememberSession(id) {
  navigation.last = id;
  navigation.recent = [id, ...navigation.recent.filter(s => s !== id)].slice(0, 6);
  const project = projectFor(sessions.find(s => s.instanceId === id));
  if (project) {
    navigation.expanded = [...new Set([...navigation.expanded, project.id])].slice(-100);
    navigation.collapsed = navigation.collapsed.filter(p => p !== project.id);
  }
  saveNavigation();
}
let noticeSource, stopAttempt;
function settleStop() {
  stopAttempt = undefined;
  if (noticeSource === 'stop') notice();
}
function notice(message = '', source) {
  noticeSource = message ? source : undefined;
  $('notice').textContent = message; $('notice').hidden = !message;
  if ($('selection-notice')) { $('selection-notice').textContent = message; $('selection-notice').hidden = !message; }
  syncWorkspaceView();
}
async function api(route, body, method = body === undefined ? 'GET' : 'POST', signal = AbortSignal.timeout(30000)) {
  const authEpoch = authGeneration;
  const headers = { 'Content-Type': 'application/json' };
  if (user) headers['X-Alpha-Account'] = user;
  const r = await fetch(new URL('api/' + route, base), { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal, cache: 'no-store' });
  if (r.ok) return r.json();
  // Gateway errors can arrive as HTML. Keep the HTTP status for recovery.
  const result = await r.json().catch(() => null);
  if (r.status === 401 && user && authEpoch === authGeneration && !signal.aborted) signOut();
  throw Object.assign(Error(result?.error || '请求失败'), { status: r.status });
}
const rpc = (op, args = {}, target = device, signal) => api(`devices/${target}/rpc`, { op, args }, 'POST', signal);
const archiveHistory = globalThis.AsHubArchiveHistory?.create({
  rpc, context: () => ({ device, key: JSON.stringify([user, authGeneration, device, generation]) }),
  supported: () => !!user && !!device && capabilities.archivedHistory === true,
  online: onlineDevice,
  onOpen: () => { cancelSessionRestore(); menu(false); },
  onClose: () => (session && mobileLayout.matches ? $('menu') : sessionSearchTarget())?.focus(),
});
function el(tag, text, cls) { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; }
let artifactDownload = null;
function closeArtifactDownload() {
  const pending = artifactDownload; artifactDownload = null;
  pending?.controller.abort();
  if (pending?.objectURL) URL.revokeObjectURL(pending.objectURL);
}
let workflowReturnFocus=null;
$('modal').addEventListener?.('close', () => {
  if ($('modal').open) return;
  if (liveTaskList?.mounted) liveTaskList = null;
  closeArtifactDownload();pluginResourceDispose?.();pluginResourceDispose=null;
  const restore=workflowReturnFocus;workflowReturnFocus=null;
  if(!document.activeElement || document.activeElement===document.body || $('modal').contains(document.activeElement))restore?.();
});
function modal(title, contents, restore=null, projectName) {
  workflowReturnFocus=restore;progressBinding=null;pluginResourceDispose?.();pluginResourceDispose=null;
  cancelSessionRestore();closeArtifactDownload();modelPicker=null;taskView++;
  const dialog=$('modal'), body=$('modal-body'), heading=$('modal-title');
  dialog.classList.toggle('model-dialog',false);dialog.classList.toggle('workflow-dialog',projectName!==undefined);
  dialog.setAttribute('aria-labelledby','modal-title');heading.textContent=title;
  if(projectName)heading.append(el('span',projectName,'workflow-project-name'));
  body.replaceChildren(...contents);body.scrollTop=0;
  if(!dialog.open)dialog.showModal();
  if(projectName!==undefined)$('modal-close').focus({preventScroll:true});
}
$('modal-close').onclick = () => $('modal').close();
function button(label, action, cls = 'choice') { const b = el('button', label, cls), epoch = authGeneration; b.onclick = async () => { if (epoch !== authGeneration) return; b.disabled = true; try { await action(); } catch (e) { if (epoch === authGeneration) notice(e.message); } finally { b.disabled = false; } }; return b; }
function recovery(code) { modal('保存账号恢复码', [el('p', '仅显示一次，请保存在安全的位置。恢复账号会撤销所有已绑定设备。'), el('pre', code), button('已保存', () => $('modal').close())]); }
function auth(mode) { authMode = mode; $('recover-field').hidden = mode !== 'recover'; $('auth-title').textContent = { login: '回到你的工作空间', register: '创建你的 alpha 账号', recover: '找回你的工作空间' }[mode]; $('auth-submit').textContent = { login: '登录', register: '创建账号', recover: '重设密码' }[mode]; $('auth-mode').textContent = mode === 'login' ? '创建账号' : '返回登录'; $('auth-caption').textContent = mode === 'recover' ? '输入新密码和首次注册时保存的恢复码' : '登录后，连接已绑定的电脑'; $('auth-error').textContent = ''; }
$('auth-mode').onclick = () => auth(authMode === 'login' ? 'register' : 'login'); $('recover-mode').onclick = () => auth('recover');
$('login-form').onsubmit = async e => {
  e.preventDefault(); if (authSubmitting) return;
  const mode = authMode; authSubmitting = true; bootPending = false; ++bootRead;
  for (const id of ['auth-submit', 'auth-mode', 'recover-mode']) $(id).disabled = true;
  $('auth-error').textContent = '';
  try {
    const b = Object.fromEntries(new FormData(e.target)), result = await api(mode, b);
    e.target.reset();
    if (mode === 'recover') { auth('login'); recovery(result.recovery); }
    else { await start(result.username); if (result.recovery) recovery(result.recovery); }
  } catch (e) { $('auth-error').textContent = e.message; } finally { authSubmitting = false; for (const id of ['auth-submit', 'auth-mode', 'recover-mode']) $(id).disabled = false; }
};
// A quota rejection already closed the stream. A temporary suspension must
// not turn it into a paused subscription eligible for automatic reconnect.
function suspendSource() {
  if (syncPhase !== 'limited') closeSource();
}
function closeSource({retainWait = false} = {}) {
  clearInterval(streamRenewal); streamRenewal = null;
  clearSyncTimers(); if (!retainWait) { syncWait = null; reconnectAttempt = 0; }
  syncPhase = 'paused'; requestPhase = ''; replayRequestPhase = null;
  clearFrameQueue(); source?.close(); source = null; streamReady = false; streamPaused = true;
  refreshProgress(true); controls();
  // Visibility changes also close the stream. Do not leave an apparently
  // synced composer usable while foreground device refresh is still pending.
  renderConnectionStatus();
}
function signOut() {
  bootPending = false;
  archiveHistory?.close(); unboundShareDevices.clear();
  if (user) queueCacheAccount = user;
  clearTimeout(queueTimer); queuedMessages = [];
  composerMedia?.cancel(); saveDraft(); pendingChecks.clear(); authGeneration++; generation++; globalThis.AsHubFilePreview?.close(); menu(false); closeSource(); clearInterval(poll); poll = null;
  user = ''; device = ''; session = ''; devices = []; sessions = []; groups = []; capabilities = {}; capabilitiesDevice = ''; catalogRequest++; taskView++; images = []; sending = false; pendingSend = null;
  resetPluginEntries(); renderPluginEntries();
  deviceListReady = false; sessionListDevice = ''; navigation = {recent: [], expanded: [], collapsed: [], last: ''}; restoreSession = false; navigationTouched = false;
  resetMessages(); renderAttachments(); notice();
  for (const id of ['sessions', 'devices', 'modal-body']) $(id).replaceChildren();
  for (const id of ['chat-title', 'chat-project', 'device-status', 'connection', 'modal-title']) { if ($(id)) $(id).textContent = ''; }
  if ($('chat-project')) $('chat-project').hidden = true;
  $('model').textContent = '模型'; $('query').value = ''; $('session-search').value = ''; sessionSearchExpanded = false; syncSessionSearch(); $('image-input').value = ''; $('new-chat').disabled = true;
  $('workspace').hidden = true; $('auth').hidden = false; $('modal').close();
}
async function start(name) {
  signOut();
  // Keep one bounded cache through reauthentication, never across account switches.
  if (queueCacheAccount !== name) { queueChanges.clear(); queueEditRecoveries.clear(); }
  user = name; $('auth').hidden = true; $('workspace').hidden = false; syncWorkspaceView();
  const epoch = authGeneration;
  const refresh = async () => { try { await refreshDevices({automatic: true}); } catch (e) { if (user && epoch === authGeneration) notice(e.message); } };
  // Recovery must stay active even if the first request fails.
  poll = setInterval(() => { if (!viewHidden() && epoch === authGeneration) void refresh(); }, 15000);
  await refresh();
}
// Reuse the same device/session controls as the mobile landing page. There is
// no hidden second list to drift out of sync with polling, filters or actions.
function syncWorkspaceView() {
  const choosing = !session;
  $('workspace').classList.toggle('choosing-session', choosing);
  const mobile = mobileLayout.matches;
  const open = mobile && !choosing && document.body.classList.contains('menu-open');
  document.body.classList.toggle('menu-open', open);
  $('shade').hidden = !open;
  $('menu').setAttribute('aria-expanded', String(open));
  const sidebar = $('sidebar'), main = $('workspace').querySelector('main');
  sidebar.inert = mobile && !choosing && !open;
  if (main) main.inert = open;
  if (open) {
    sidebar.setAttribute('role', 'dialog');
    sidebar.setAttribute('aria-modal', 'true');
  } else {
    sidebar.removeAttribute?.('role');
    sidebar.removeAttribute?.('aria-modal');
  }
  const d = devices.find(d => d.id === device);
  archiveHistory?.sync();
  $('devices').disabled = devices.length <= 1;
  $('sidebar').classList.toggle('single-device', devices.length === 1);
  if (!devices.length) {
    const option = el('option', deviceListReady ? '尚未绑定电脑' : '正在读取设备…'); option.value = '';
    $('devices').replaceChildren(option);
  }
  const state = $('selection-state');
  if (!state) return; // Support a previously cached HTML shell during upgrades.
  const message = !deviceListReady ? '正在读取设备…'
    : !d ? '在桌面端打开「设备互联 → 允许其他设备访问本机」，登录同一账号并确认共享目录'
    : !d.online ? '电脑离线，请保持电脑联网、alpha 运行，并在「设备互联 → 允许其他设备访问本机」开启共享'
    : sessionListDevice !== device ? '正在读取共享对话…'
    : !sessions.length ? '暂无共享对话。请在桌面端「设备互联 → 允许其他设备访问本机 → 设置共享目录」添加对话的工作目录并确认授权，也可新建对话'
    : '';
  state.textContent = message;
  state.hidden = !message || (!!$('notice').textContent && (!deviceListReady || (d?.online && sessionListDevice !== device)));
}
function menu(open) {
  document.body.classList.toggle('menu-open', open);
  syncWorkspaceView();
}
function dismissMenu() {
  menu(false);
  $('menu').focus({preventScroll:true});
}
function listenMedia(query, listener) {
  if (query.addEventListener) query.addEventListener('change', listener);
  else query.addListener?.(listener);
}
const mobileLayout = matchMedia('(max-width:760px)');
listenMedia(mobileLayout, () => {
  const focused = document.activeElement;
  const inSidebar = $('sidebar').contains(focused);
  menu(false);
  if (mobileLayout.matches && session && inSidebar) $('menu').focus({preventScroll:true});
  else if (!mobileLayout.matches && (focused === $('close-sidebar') || focused === $('menu'))) sessionSearchTarget().focus({preventScroll:true});
});
$('menu').setAttribute('aria-controls', 'sidebar');
$('sidebar').setAttribute('aria-label', '会话导航');
$('shade').tabIndex = -1;
$('modal').setAttribute('aria-labelledby', 'modal-title');
menu(false);
document.addEventListener('keydown', event => {
  readingKey(event);
  // A native dialog opened from the drawer owns its own Escape and Tab keys.
  if (event.defaultPrevented || event.isComposing || !document.body.classList.contains('menu-open') || document.querySelector('dialog[open]')) return;
  if (event.key === 'Escape') {
    event.preventDefault(); dismissMenu();
  } else if (event.key === 'Tab') {
    const stops = [...$('sidebar').querySelectorAll('button, select, input')].filter(node => !node.disabled && node.tabIndex >= 0 && node.getClientRects().length);
    const focused = document.activeElement;
    if (!stops.includes(focused) || focused === (event.shiftKey ? stops[0] : stops.at(-1))) {
      event.preventDefault();
      (event.shiftKey ? stops.at(-1) : stops[0])?.focus();
    }
  }
});
const appDisplay = matchMedia('(display-mode: standalone)');
const inPwa = () => appDisplay.matches || navigator.standalone === true;
function updateAppGestures() {
  document.documentElement.dataset.pwa = String(inPwa());
  const viewport = document.querySelector('meta[name="viewport"]');
  const value = 'width=device-width, initial-scale=1, viewport-fit=cover' + (inPwa() ? ', maximum-scale=1, user-scalable=no' : '');
  if (viewport && viewport.content !== value) viewport.setAttribute('content', value);
}
listenMedia(appDisplay, updateAppGestures); updateAppGestures();
for (const name of ['gesturestart', 'gesturechange']) document.addEventListener(name, event => {
  if (inPwa()) event.preventDefault();
}, {passive:false});
document.addEventListener('touchmove', event => {
  if (inPwa() && event.touches.length > 1) event.preventDefault();
}, {passive:false});
function viewportSize() {
  if (!window.visualViewport || window.visualViewport.scale !== 1) return;
  document.documentElement.style.setProperty('--viewport-height', window.visualViewport.height + 'px');
  document.documentElement.style.setProperty('--viewport-top', Math.max(0, window.visualViewport.offsetTop || 0) + 'px');
}
window.visualViewport?.addEventListener('resize', viewportSize);
window.visualViewport?.addEventListener('scroll', viewportSize);
// A suspended PWA may miss keyboard resize/pan events. Re-read geometry on
// return without changing focus, drafts or the reader's scroll intent.
window.addEventListener('pageshow', viewportSize);
document.addEventListener('visibilitychange', () => { if (!document.hidden) viewportSize(); });
viewportSize();
$('menu').onclick = () => {
  menu(true);
  if (document.body.classList.contains('menu-open')) $('close-sidebar').focus();
};
$('shade').onclick = $('close-sidebar').onclick = dismissMenu;
function deviceLabels(list) {
  return list.map(d => {
    const peers = list.filter(other => other.name === d.name && other.id !== d.id);
    let length = 6;
    while (length < d.id.length && peers.some(other => other.id.slice(-length) === d.id.slice(-length))) length++;
    const name = peers.length ? `${d.name} · #${d.id.slice(-length)}` : d.name;
    const status = (d.id === device ? '当前 · ' : '') + (d.online ? '在线' : '离线');
    return { id: d.id, name, status, label: `${name} · ${status}` };
  });
}
function renderDeviceOptions() {
  $('devices').replaceChildren(...deviceLabels(devices).map(({id, label}) => {
    const option = el('option', label); option.value = id; return option;
  }));
  $('devices').value = device;
}
let deviceRefreshState;
async function refreshDevices({automatic = false} = {}) {
  const epoch = authGeneration;
  if (deviceRefreshState?.epoch !== epoch) deviceRefreshState = {epoch, pending: 0};
  const state = deviceRefreshState;
  // Skip automatic ticks while discovery or catalog loading is in flight.
  // Explicit refresh and foreground recovery may still supersede older reads.
  if (automatic && state.pending) return false;
  state.pending++;
  try { return await readDeviceCatalog(epoch, ++deviceRequest); }
  finally { state.pending--; }
}
async function readDeviceCatalog(epoch, request) {
  let g = generation;
  const latest = () => user && epoch === authGeneration && request === deviceRequest;
  const current = () => latest() && g === generation;
  const onFailure = error => { if (current()) { forgetWorkflowStatus(); notice(error.message, 'device-refresh'); } };
  const clearWarning = () => { if (current() && noticeSource === 'device-refresh') notice(); };
  let list;
  try { list = await api('devices'); } catch (e) { onFailure(e); return false; }
  if (!current()) return false;
  devices = list; deviceListReady = true;
  if (device && !devices.some(d => d.id === device)) { resetDevice(''); g = generation; }
  if (!device && devices.length) {
    const saved = storage.get(preferredDeviceKey());
    device = devices.find(d => d.id === saved)?.id || devices.find(d => d.online)?.id || devices[0].id;
    loadNavigation();
    storage.set(preferredDeviceKey(), device);
  }
  renderDeviceOptions();
  if (!session && !$('messages').children.length) { const empty = el('div', undefined, 'empty'); empty.append(el('h2', '工作，在这里接着展开'), el('p', '打开左上角会话列表，选择对话或开始新的思考')); $('messages').append(empty); }
  const d = devices.find(d => d.id === device);
  $('device-status').textContent = d ? (d.online ? '● 电脑在线' : '○ 电脑离线') : '尚未绑定电脑';
  $('new-chat').disabled = !d?.online; controls();
  if (!d?.online) {
    catalogRequest++; workflowStatusKnown=false;
    // Only redraw a directory we actually loaded for this device. A new or
    // removed device has no shared rows to render, not an empty online catalog.
    if (device && sessionListDevice===device) renderSessions(); else syncProgressBinding();
    suspendSource(); controls(); clearWarning(); return true;
  }
  try { await refreshSessions(latest); } catch (e) { onFailure(e); return false; }
  if (!current()) return false;
  clearWarning();
  if (session && !source && !viewHidden()) resumeStream();
  return true;
}
function sessionStatus(s) {
  if (s.waitingApproval) return ['approval', '需要确认'];
  if (s.isProcessing) return ['running', '正在处理'];
  if (s.lastTurnError) return ['failed', '回复中断'];
  if (s.hasUnread) return ['unread', '有新回复'];
  if (s.queuedCount > 0) return ['queued', `${s.queuedCount} 条排队中`];
  return ['idle', ''];
}
const sessionContext = (s, project) => pluginEntryFor(s.instanceId)?.label || project?.name || (s.projectId ? '项目对话' : '独立对话');
const normalizeDirectory = value => typeof value === 'string' ? value.replace(/[\\/]+/g, '/').replace(/\/$/, '') : '';
function catalogDirectories() {
  const directories = new Map();
  if (!device || sessionListDevice !== device) return directories;
  const groups = new Map();
  for (const s of sessions) {
    const path = normalizeDirectory(s.cwd), parts = path.split('/').filter(Boolean);
    if (/^[a-z]:$/i.test(parts[0])) parts.shift();
    const tail = parts.slice(-2).map(part => {
      const chars = Array.from(part);
      return chars.length > 18 ? chars.slice(0, 10).join('') + '…' + chars.slice(-7).join('') : part;
    });
    const entry = { id:s.instanceId, path:path.toLocaleLowerCase(), leaf:tail.at(-1) || '', tail:tail.join('/') };
    directories.set(s.instanceId, entry);
    const key = JSON.stringify([(s.title || '新对话').toLocaleLowerCase(), sessionContext(s, projectFor(s)).toLocaleLowerCase()]);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(entry);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const entry of group) entry.hint = group.some(other => other !== entry && other.leaf === entry.leaf) ? entry.tail : entry.leaf;
    const count = new Map();
    for (const entry of group) count.set(entry.hint, (count.get(entry.hint) || 0) + 1);
    // Identical or missing suffixes get a local ordinal, not more path prefixes.
    group.sort((a, b) => a.id.localeCompare(b.id)).forEach((entry, i) => {
      if (!entry.hint) entry.hint = `同名 ${i + 1}`;
      else if (count.get(entry.hint) > 1) entry.hint += ` · ${i + 1}`;
    });
  }
  return directories;
}
// Show one matching component, never the path or surrounding folders.
function matchedDirectoryPart(s, directory, terms) {
  if (!directory) return '';
  const parts = normalizeDirectory(s.cwd).split('/');
  for (const {path} of terms) {
    if (!path) continue;
    const start = directory.path.indexOf(path);
    if (start < 0) continue;
    let offset = 0;
    for (const part of parts) {
      const lower = part.toLocaleLowerCase(), end = offset + lower.length;
      if (part && !/^[a-z]:$/i.test(part) && start < end && start + path.length > offset) {
        const chars = Array.from(part);
        if (chars.length <= 18) return part;
        const hit = Array.from(lower.slice(0, Math.max(0, start - offset))).length;
        const left = Math.max(0, Math.min(hit - 3, chars.length - 16));
        return (left ? '…' : '') + chars.slice(left, left + 16).join('') + (left + 16 < chars.length ? '…' : '');
      }
      offset = end + 1;
    }
  }
  return '';
}
// Per-render only: legacy publishers lack projectExternal. Resolve the first
// working directory in membership order once, not once per visible row.
function navigationIndex() {
  const bySession = new Map(), byProject = new Map(), pins = new Map(), roots = new Map();
  for (const s of sessions) if (!bySession.has(s.instanceId)) bySession.set(s.instanceId, s);
  for (const p of groups) {
    if (!byProject.has(p.id)) byProject.set(p.id, p);
    if (p.pinnedSessionIds?.length) pins.set(p, new Set(p.pinnedSessionIds));
  }
  let legacy;
  function project(s) {
    if (s.projectId !== undefined) return byProject.get(s.projectId);
    if (!legacy) {
      legacy = new Map();
      for (const p of groups) for (const id of p.sessionIds) if (!legacy.has(id)) legacy.set(id, p);
    }
    return legacy.get(s.instanceId);
  }
  function root(p) {
    if (!roots.has(p)) {
      const first = p.sessionIds.find(id => bySession.get(id)?.cwd);
      roots.set(p, bySession.get(first)?.cwd);
    }
    return roots.get(p);
  }
  return { bySession, pins, root, project };
}
function sessionRow(index, s, project, context = false, recent = false, directoryHint = '', match = '') {
  const did = device;
  const b = button('', () => { if (did === device) return openSession(s.instanceId, true); }, 'session-button' + (s.instanceId === session ? ' active' : ''));
  b.dataset.sessionId = s.instanceId;
  b.dataset.navKey = recent ? 'recent:' + s.instanceId : 'session:' + (project?.id || '') + ':' + s.instanceId;
  b.setAttribute('aria-current', s.instanceId === session ? 'page' : 'false');
  const [status, label] = sessionStatus(s); b.dataset.status = status;
  const title = el('span', s.title || '新对话', 'session-name');
  if (index.pins.get(project)?.has(s.instanceId)) {
    const marker = el('span', '置顶', 'session-pin'); marker.title = '已在电脑端置顶'; title.append(marker);
  }
  b.append(title);
  const caption = [context ? sessionContext(s, project) : '', directoryHint, label].filter(Boolean).join(' · ');
  if (caption) b.append(el('small', caption));
  if (match && !directoryHint.split(' · ')[0].split('/').includes(match)) b.append(el('small', '目录命中 · ' + match));
  if (project && s.cwd && (s.projectExternal ?? (index.root(project) !== s.cwd))) {
    const row = el('div', undefined, 'session-entry'); row.dataset.sessionId = s.instanceId;
    const folder = normalizeDirectory(s.cwd).split('/').filter(part => part && !/^[a-z]:$/i.test(part)).at(-1) || '根目录';
    const directory = button('其他目录 · ' + folder, () => { if (did === device) modal('工作目录', [el('p', s.cwd, 'directory-detail')]); }, 'session-directory');
    directory.dataset.navKey = 'directory:' + b.dataset.navKey;
    directory.setAttribute('aria-label', `查看工作目录：${s.title || '新对话'} · 其他目录 · ${folder}`);
    row.append(b, directory); return row;
  }
  return b;
}
function renderNavigation(directories, index) {
  const hint = s => directories.get(s.instanceId)?.hint;
  const { bySession } = index;
  const liveProjects = new Map(), dedicated = new Set();
  const buckets = new Map(groups.map(p => [p.id, []])), independent = [], unlisted = [];
  const plugins = new Set(pluginEntries.map(e => e.sessionId));
  let legacy;
  for (const s of sessions) {
    const {instanceId, projectId} = s;
    liveProjects.set(instanceId, projectId);
    if (plugins.has(instanceId)) {
      dedicated.add(projectFor(s)?.id);
      continue;
    }
    if (projectId !== undefined) {
      if (!projectId) independent.push(s);
      else (buckets.get(projectId) || unlisted).push(s);
      continue;
    }
    // Old publishers omitted projectId. Preserve membership in every matching
    // group, without adding duplicate rows for repeated IDs in a single group.
    if (!legacy) {
      legacy = new Map();
      for (const p of groups) for (const id of new Set(p.sessionIds)) {
        if (!legacy.has(id)) legacy.set(id, []);
        legacy.get(id).push(buckets.get(p.id));
      }
    }
    const matches = legacy.get(instanceId);
    if (matches) for (const members of matches) members.push(s);
    else independent.push(s);
  }
  const activeProject = projectFor(bySession.get(session || navigation.last));
  const nodes = [], recent = navigation.recent.map(id => bySession.get(id)).filter(s => s && !plugins.has(s.instanceId)).slice(0, 3);
  if (recent.length) {
    nodes.push(el('p', '最近使用', 'nav-section-label'));
    nodes.push(...recent.map(s => sessionRow(index, s, index.project(s), true, true, hint(s))));
  }
  const section = (id, title, members, project) => {
    const group = el('section', undefined, 'nav-group'); group.dataset.groupId = id;
    const opened = navigation.expanded.includes(id) || (!navigation.collapsed.includes(id) && (project ? activeProject?.id === id : !groups.length));
    const did = device, epoch = authGeneration;
    const toggle = el('button', '', 'nav-group-toggle');
    toggle.type = 'button';
    // Keep focus on this synchronous control so renderSessions can restore it.
    toggle.onclick = () => {
      if (epoch !== authGeneration || did !== device) return;
      cancelSessionRestore();
      if (opened) { navigation.expanded = navigation.expanded.filter(p => p !== id); navigation.collapsed = [...new Set([...navigation.collapsed, id])].slice(-100); }
      else { navigation.collapsed = navigation.collapsed.filter(p => p !== id); navigation.expanded = [...new Set([...navigation.expanded, id])].slice(-100); }
      saveNavigation(); renderSessions();
    };
    toggle.dataset.navKey = 'group:' + id; toggle.setAttribute('aria-expanded', String(opened));
    const chevron = el('span', '›', 'nav-chevron'); chevron.setAttribute('aria-hidden', 'true');
    toggle.append(chevron, el('span', title, 'nav-group-name'), el('small', String(members.length), 'nav-count'));
    const sources=progressSources(project,liveProjects), stats=workflowCounts(sources);
    if(onlineDevice() && (stats.confirmation||stats.running)) {
      const head=el('div',undefined,'nav-group-head'); const confirmed=stats.confirmation>0;
      const indicator=button('',()=>{if(did===device)return showProgress(id,true)},'nav-workflow-signal');
      indicator.type='button';indicator.dataset.navKey='workflow:'+id;indicator.dataset.state=confirmed?'confirmation':'running';
      const label=[`${title} · 工作流`,confirmed?`${stats.confirmation} 条需在桌面确认`:'',stats.running?`${stats.running} 条进行中`:''].filter(Boolean).join('，');
      indicator.innerHTML=workflowIcon(confirmed);indicator.title=label;indicator.setAttribute('aria-label',label);indicator.setAttribute('aria-haspopup','dialog');head.append(toggle,indicator);group.append(head);
    } else group.append(toggle);
    // Older publishers included terminal grants in activity hints. A stalled
    // coordinator, however, may only be paused; don't hide actionable work.
    if (workflowStatusKnown && onlineDevice() && Array.isArray(project?.activities)) for (const a of project.activities) {
      if (a && !['completed','limited'].includes(a.state) && typeof a.label==='string' && project.sessionIds.includes(a.sessionId)) group.append(el('small', a.label, 'nav-work-status'));
    }
    if (opened) {
      const body = el('div', undefined, 'nav-members');
      if (sources.length) {
        const plans=button('工作流',()=>{if(did===device)return showProgress(project.id);},'nav-progress'); plans.disabled=!onlineDevice();
        plans.dataset.navKey='progress:'+id;body.append(plans);
      }
      body.append(...members.map(s => sessionRow(index, s, project, false, false, hint(s))));
      if (!members.length) {
        const hasDedicatedEntry = project && dedicated.has(id);
        body.append(el('p', hasDedicatedEntry ? '暂无其他共享对话' : '暂无共享对话，请在桌面端「设备互联 → 允许其他设备访问本机 → 设置共享目录」检查工作目录。', 'empty-list'));
      }
      group.append(body);
    }
    return group;
  };
  if (groups.length) nodes.push(el('p', '项目', 'nav-section-label'));
  nodes.push(...groups.map(p => section(p.id, p.name, sortProjectMembers(p, buckets.get(p.id)), p)));
  if (independent.length) nodes.push(section('@independent', '独立对话', independent));
  // A failed project catalog must not make already-authorized sessions inaccessible.
  if (unlisted.length) { nodes.push(el('p', '项目对话 · 信息待同步', 'nav-section-label')); nodes.push(...unlisted.map(s => sessionRow(index, s, null, false, false, hint(s)))); }
  return nodes;
}
function syncSessionActions() {
  const control = $('session-actions'); if (!control) return;
  control.hidden = !session || !(capabilities.sessionNetwork || capabilities.sessionDelete || pluginEntries.some(e=>e.sessionId===session));
  control.disabled = !devices.some(d => d.id === device && d.online) || sessionActionBusy.has(key('settings'));
}
async function showSessionActions() {
  if (!session || !(capabilities.sessionNetwork || capabilities.sessionDelete || pluginEntries.some(e=>e.sessionId===session)) || !devices.some(d => d.id === device && d.online) || sessionActionBusy.has(key('settings'))) return;
  const did = device, sid = session, g = generation, owner = key('settings');
  const title = sessions.find(s => s.instanceId === sid)?.title || '新对话';
  const content = el('div', undefined, 'session-settings');
  content.append(el('p', title, 'session-settings-name'));
  modal('对话设置', [content]); const ticket = taskView;
  const valid = () => device === did && session === sid && g === generation && ticket === taskView && $('modal').open;
  const error = el('p', '', 'picker-error'); error.setAttribute('role', 'status');
  const buttons = []; let busy = false, policy = null, status, choices;
  function render() {
    for (const b of buttons) b.disabled = busy || !devices.some(d => d.id === did && d.online);
    if (!choices) return;
    for (const b of choices.children) { b.disabled = busy || !policy || !devices.some(d => d.id === did && d.online); b.setAttribute('aria-pressed', String(!!policy && b._value === policy.enabled)); }
    status.textContent = policy ? `当前${policy.effective ? '使用代理' : '直接联网'}${policy.enabled === null ? ' · 跟随全局设置' : ''}` : '正在读取设置…';
  }
  function checked(value) {
    if (value?.session !== sid || ![true, false, null].includes(value.enabled) || typeof value.effective !== 'boolean' || typeof value.globalEnabled !== 'boolean') throw Error('无法读取 VPN 设置，请重试');
    return value;
  }
  async function network(enabled, write = false) {
    if (!valid() || busy) return;
    busy = true; error.textContent = '';
    if (write) { sessionActionBusy.add(owner); syncSessionActions(); }
    render();
    try {
      const result = await rpc(write ? 'set-session-network' : 'session-network', {session: sid, ...(write ? {enabled} : {})}, did);
      if (valid()) policy = checked(result);
    } catch (e) { if (valid()) { error.textContent = e.message; if (!policy) status.textContent = '暂时无法读取'; } }
    finally { busy = false; if (write) sessionActionBusy.delete(owner); syncSessionActions(); if (valid()) { render(); if (!policy) status.textContent = '暂时无法读取'; } }
  }

  if (capabilities.sessionNetwork) {
    const section = el('section', undefined, 'session-settings-network');
    section.append(el('h3', 'VPN / 代理'));
    choices = el('div', undefined, 'session-network-options'); choices.setAttribute('role','group'); choices.setAttribute('aria-label','对话 VPN 设置');
    for (const [value,label] of [[null,'跟随全局'],[true,'开启'],[false,'关闭']]) {
      const b = button(label, () => network(value, true), 'session-network-choice'); b._value = value; choices.append(b);
    }
    status = el('p', '', 'session-network-status');
    const refresh = button('重新读取', () => network(), 'text-button'); buttons.push(refresh);
    section.append(choices, status, el('p','仅控制此对话是否使用 alpha 代理，不开关系统 VPN；修改用于后续网络请求，不会重启当前回复。','session-settings-note'), refresh); content.append(section);
  }
  if (capabilities.sessionDelete) {
    const remove = button('删除对话', () => { if (valid() && !busy) confirmSessionDeletion(did, sid, title); }, 'session-delete-button');
    buttons.push(remove); content.append(remove);
  }
  content.append(error); render();
  if (capabilities.sessionNetwork) await network();
}
function confirmSessionDeletion(did, sid, title) {
  const g = generation, owner = key('settings'), draftKey = key('draft');
  const requestId = crypto.randomUUID();
  const note = el('p', '将永久删除此对话及其历史记录，桌面端同步删除。正在运行的任务会停止；工作目录中的文件不会删除。', 'session-settings-note');
  const error = el('p', '', 'picker-error'); error.setAttribute('role','status');
  let busy = false;
  const cancel = button('取消', () => { if (!busy) $('modal').close(); }, 'choice');
  const confirm = button('确认删除', async () => {
    if (!valid() || busy) return;
    busy = true; sessionActionBusy.add(owner); syncSessionActions(); confirm.disabled = cancel.disabled = true; error.textContent = '';
    try {
      await rpc('session-delete', {session:sid, confirm:true, requestId}, did);
      const result = await waitRequest(requestId, did);
      if (!result?.ok) throw Error('删除结果未确认，请重试查询');
      if (!valid()) return;
      resetSession(); sessions = sessions.filter(s => s.instanceId !== sid);
      navigation.recent = navigation.recent.filter(id => id !== sid); if (navigation.last === sid) navigation.last = ''; saveNavigation();
      storage.remove(draftKey); storage.remove(draftKey + ':images'); imageDrafts.delete(draftKey); draftSelections.delete(draftKey); renderSessions();
      const after = generation;
      try { await refreshSessions(); } catch (e) { if (generation === after && device === did) notice('对话已删除，列表暂时无法刷新：' + e.message); }
    } catch (e) { if (valid()) { error.textContent = e.message; confirm.textContent = '重试确认'; } }
    finally { busy = false; sessionActionBusy.delete(owner); syncSessionActions(); if (valid()) confirm.disabled = cancel.disabled = false; }
  }, 'choice session-delete-button');
  modal('删除对话？', [el('p', title, 'session-settings-name'), note, error, cancel, confirm]);
  const ticket = taskView;
  const valid = () => device === did && session === sid && generation === g && taskView === ticket && $('modal').open;
}
if ($('session-actions')) $('session-actions').onclick = showSessionActions;
let pluginEntryControls=[];
function resetPluginEntries() {
  pluginEntries = [];
  pluginResourceDispose?.();
  pluginResourceDispose = null;
}
function renderPluginEntries() {
  let host=$('plugin-entries');if(!host){host=el('nav','','plugin-entries');host.id='plugin-entries';$('sessions').before(host);}
  const live=pluginEntries.filter(e=>sessions.some(s=>s.instanceId===e.sessionId));
  for(const row of host.children){const active=row.dataset.sessionId===session;row.dataset.active=String(active);const b=row.querySelector('.plugin-entry-open');if(active)b?.setAttribute('aria-current','page');else b?.removeAttribute('aria-current');}
  const signature=JSON.stringify([device,generation,live]);if(host._signature===signature)return;host._signature=signature;
  for(const dispose of pluginEntryControls)dispose();pluginEntryControls=[];
  host.hidden=!live.length;host.replaceChildren(...live.map(e=>{
    const row=el('div','','plugin-entry');row.dataset.active=String(e.sessionId===session);row.dataset.sessionId=e.sessionId;
    const did=device,g=generation;
    const valid=()=>device===did&&generation===g&&pluginEntryIsShared(e);
    const open=button(e.label,()=>{if(valid())return openSession(e.sessionId,true);},'plugin-entry-open');if(e.sessionId===session)open.setAttribute('aria-current','page');
    const control=el('div','','plugin-entry-control');
    row.append(open,control);
    void import('./plugin-resource-view.js').then(({mountResource})=>{if(!valid()||!control.isConnected)return;pluginEntryControls.push(mountResource(control,{pluginId:e.pluginId},e.resource,{inlineToggle:true,onManage:()=>{if(valid())void openPluginResource(e);},
      request:async(body,signal)=>{
        if(!valid()||signal.aborted)throw Error('页面已切换');const requestId=body?crypto.randomUUID():undefined;
        let result=await rpc('plugin-resource',{session:e.sessionId,pluginId:e.pluginId,resourceId:e.resource,...(body?{body,requestId}:{})},did);
        if(body){const receipt=result.state==='done'?result.result:await waitRequest(requestId,did);if(!valid()||signal.aborted)throw Error('页面已切换');result=await rpc('plugin-resource',{session:e.sessionId,pluginId:e.pluginId,resourceId:e.resource,receipt:receipt.resourceReceipt},did);}
        if(!valid()||signal.aborted)throw Error('页面已切换');return result;
      }}));}).catch(error=>{if(valid()&&control.isConnected)control.textContent='暂不可用';});
    return row;
  }));
}
async function openPluginResource(entry, progressShared, restore=null){
  const did=device,sid=entry.sessionId,g=generation;
  const ref={session:sid,pluginId:entry.pluginId,resourceId:entry.resource,...(progressShared?{projectId:entry.projectId}:{})};
  const container=el('div','',progressShared?'workflow-progress':'plugin-resource-container');
  const info=progressShared?el('p','','nav-workflow-readonly'):null;
  const syncInfo=()=>{if(!info)return;const src=progressSources(groups.find(p=>p.id===entry.projectId)).find(s=>s.pluginId===entry.pluginId&&s.resourceId===entry.resource&&s.sessionId===sid);
    const n=workflowCounts(src?[src]:[]).confirmation;
    const caption=!workflowStatusKnown?'工作流状态暂不可用 · 此处仅供查看':n?`${n} 条工作流需在桌面确认 · 此处仅供查看`:'只读 · 在桌面端管理工作流';
    if(info.textContent!==caption)info.textContent=caption;
    info.dataset.attention=String(n>0);
  };
  if(info)info.setAttribute('role','status');
  syncInfo();modal(entry.label,info?[info,container]:[container],restore,entry.projectName);const ticket=taskView;
  if(progressShared)progressBinding=()=>{if(!progressShared())return false;syncInfo();return true;};
  const valid=()=>did===device && g===generation && ticket===taskView && $('modal').open && (progressShared?progressShared():pluginEntryIsShared(entry));
  try{
    const {mountResource,mountWorkflowProgress}=await import('./plugin-resource-view.js');if(!valid())return;
    const request=async(body,signal)=>{
      if(!valid()||signal.aborted)throw Error('页面已切换');
      if(progressShared && body && (body.action!=='browse'||body.confirm))throw Error('工作流仅支持浏览');
      const requestId=body?crypto.randomUUID():undefined;
      let result=await rpc('plugin-resource',{...ref,...(body?{body,requestId}:{})},did,!body||progressShared?signal:undefined);
      if(body){
        // Progress browse is read-only. Its receipt polling belongs to the dialog.
        const receipt=result.state==='done'?result.result:await waitRequest(requestId,did,progressShared?signal:undefined);
        if(!valid()||signal.aborted)throw Error('页面已切换');
        result=await rpc('plugin-resource',{...ref,receipt:receipt.resourceReceipt},did,signal);
      }
      if(!valid()||signal.aborted)throw Error('页面已切换');return result;
    };
    if(progressShared&&mountWorkflowProgress) {
      pluginResourceDispose=mountWorkflowProgress(container,request);
    } else {
      // An existing PWA can briefly load an older cached module at rollout.
      container.classList.add('plugin-resource-container');
      pluginResourceDispose=mountResource(container,{pluginId:entry.pluginId},entry.resource,{request,
        openConversation:id=>{if(valid()&&id===sid){$('modal').close();void openSession(id);}}
      });
    }
  }catch(e){if(valid())container.textContent=e.message;}
}
function syncProgressBinding() {
  if(!progressBinding)return;
  if(!$('modal').open)progressBinding=null;
  else if(!progressBinding())modal('工作流',[el('p','共享范围已变更或设备离线，请返回项目重新打开。')],workflowReturnFocus);
}
function renderSessions() {
  syncProgressBinding();renderPluginEntries();
  syncSessionSearch(); syncWorkspaceView(); syncChatTitle(); syncSessionActions();
  const query = $('session-search').value.trim().toLocaleLowerCase();
  const sidebar = $('sidebar'), list = $('sessions'), top = sidebar.scrollTop, listTop = list.scrollTop;
  const focused = document.activeElement?.dataset?.navKey;
  // Polling may finish between pointer-down and pointer-up. Keep the existing
  // targets (and native touch scrolling) when their rendered state is unchanged.
  const signature = JSON.stringify([authGeneration, user, device, sessionListDevice, session, query, sessions, groups, workflowStatusKnown, onlineDevice(), !!capabilities.pluginResources, navigation, pluginEntries]);
  if (list._navigationSignature === signature && list.children.length) return;
  const directories = catalogDirectories();
  let nodes;
  const index = navigationIndex();
  if (!query) nodes = renderNavigation(directories, index);
  else {
    const terms = [...new Set(query.split(/\s+/))].map(text => ({text, path:normalizeDirectory(text)}));
    const visible = sessions.filter(s => {
      const fields = [s.title || '新对话', index.project(s)?.name || '', pluginEntryFor(s.instanceId)?.label || ''].map(text => text.toLocaleLowerCase());
      return terms.every(t => fields.some(text => text.includes(t.text)) || (t.path && directories.get(s.instanceId)?.path.includes(t.path)));
    });
    const exact = [], other = [];
    for (const s of visible) {
      const title = (s.title || '新对话').trim().toLocaleLowerCase();
      (title === query ? exact : other).push(s);
    }
    nodes = exact.concat(other).map(s => {
      const directory = directories.get(s.instanceId);
      const match = matchedDirectoryPart(s, directory, terms);
      return sessionRow(index, s, index.project(s), true, false, directory?.hint || (match && directory.leaf) || '', match);
    });
  }
  const count = $('session-match-count');
  if (count) count.textContent = query ? `${nodes.length} 项` : '';
  if (!nodes.length && (query || $('plugin-entries').hidden)) {
    nodes.push(el('p', sessions.length ? '没有符合条件的对话' : '暂无共享对话，请在桌面端「设备互联 → 允许其他设备访问本机 → 设置共享目录」添加工作目录', 'empty-list'));
    if (query && sessions.length) {
      const clear = button('清空重搜', () => {
        const input = $('session-search');
        input.value = ''; input.oninput(); input.focus();
      });
      clear.dataset.navKey = 'clear-search';
      nodes.push(clear);
    }
  }
  list.replaceChildren(...nodes);
  list._navigationSignature = signature;
  const focusTargets=focused?[...list.querySelectorAll('[data-nav-key]')]:[];
  const replacement=focusTargets.find(e=>e.dataset.navKey===focused) ?? (focused?.startsWith('workflow:') ? focusTargets.find(e=>e.dataset.navKey==='group:'+focused.slice(9)) : null);
  replacement?.focus({preventScroll:true});
  sidebar.scrollTop = top; list.scrollTop = listTop;
  if (focused && !replacement) sessionSearchTarget().focus();
}
async function refreshSessions(active = () => true) {
  const d = device, request = ++catalogRequest; let g = generation;
  const current = () => active() && d === device && g === generation && request === catalogRequest;
  // Discover rendering capabilities alongside access, so images/queued messages
  // work on the first replay without an extra network round trip.
  const capabilityRead = capabilitiesDevice !== d ? rpc('capabilities').catch(() => null) : null;
  let list; try { list=await rpc('sessions'); } catch (error) { if (current()) forgetWorkflowStatus(); throw error; }
  if (!current()) return;
  sessions = list; sessionListDevice = d; syncWorkspaceView();
  const shared = new Set(list.map(s => s.instanceId));
  pluginEntries = pluginEntries.filter(e => shared.has(e.sessionId));
  navigation.recent = navigation.recent.filter(id => shared.has(id));
  if (navigation.last && !shared.has(navigation.last)) { navigation.last = ''; restoreSession = false; }
  saveNavigation();
  if (session && !shared.has(session)) { resetSession(); $('messages').replaceChildren(el('p', '此会话已关闭或不再共享')); renderSessions(); return; }
  // Conversations are usable as soon as they arrive; optional metadata must
  // not leave the mobile landing page blank while another RPC is pending.
  renderSessions();
  const metadataWarning = '项目与功能信息暂时无法更新，请稍后刷新';
  let metadataFailed = false;
  if (capabilitiesDevice !== d) {
    const result = await capabilityRead;
    if (!current()) return;
    // Preserve the last successful catalog on transient failure. resetDevice
    // already clears it when changing computers. Only success can remove it.
    if (result) {
      capabilities = result; capabilitiesDevice = d;
      syncQuota();
      archiveHistory?.sync();
      if (!capabilities.projects) groups = [];
      if (!capabilities.pluginResources) resetPluginEntries();
    } else metadataFailed = true;
  }
  // Access and rendering capabilities are ready. Project and plugin catalogs
  // only enrich the sidebar and must not hold up the conversation replay.
  if (!viewHidden() && devices.some(item => item.id === d && item.online)) {
    if (restoreSession && !session) {
      restoreSession = false;
      if (sessions.some(s => s.instanceId === navigation.last)) {
        const restoredGeneration = g + 1;
        await openSession(navigation.last);
        // Only accept the generation change caused by our own restoration.
        g = restoredGeneration;
        if (!current()) return;
      }
    }
    if (session && !source) resumeStream();
  }
  if (capabilities.projects) {
    try { const result = await rpc('project-groups',capabilities.pluginResources?{progress:true}:{}); if (!current()) return; if(!Array.isArray(result))throw Error('无效的项目目录'); groups = result; workflowStatusKnown=true; }
    catch { if (!current()) return; forgetWorkflowStatus(); metadataFailed = true; }
  }
  if (capabilities.pluginResources) {
    try {
      const result = await rpc('plugin-entries');
      if (!current()) return;
      if (!Array.isArray(result)) throw Error('无效的专属对话目录');
      pluginEntries = result.filter(e => typeof e?.sessionId === 'string' && shared.has(e.sessionId)
        && [e.pluginId, e.key, e.label, e.resource].every(value => typeof value === 'string' && value.trim()));
    } catch {
      if (!current()) return;
      metadataFailed = true;
    }
  }
  if (metadataFailed) notice(metadataWarning);
  else if ($('notice').textContent === metadataWarning) notice();
  renderSessions();
}
let sessionSearchExpanded = false;
function sessionSearchTarget() { return $('session-search-toggle') || $('session-search'); }
function syncSessionSearch() {
  if (!$('session-search-panel')) return; // Cached HTML may predate the disclosure.
  const active = !!$('session-search').value.trim();
  const visible = sessionSearchExpanded || active;
  $('session-search-panel').hidden = !visible;
  $('session-search-toggle').setAttribute('aria-expanded', String(visible));
  $('session-search-toggle').dataset.active = String(active);
}
function closeSessionSearch(focus = true) {
  cancelSessionRestore();
  $('session-search').value = ''; sessionSearchExpanded = false;
  renderSessions();
  if (focus) $('session-search-toggle').focus();
}
if ($('session-search-panel') && !document.getElementById('session-match-count')) {
  const counter = el('small', '', 'session-match-count');
  counter.id = 'session-match-count';
  counter.setAttribute('role','status');
  $('session-search').after(counter);
}
$('session-search').oninput = () => {
  cancelSessionRestore(); sessionSearchExpanded = true; renderSessions();
  $('sessions').scrollTop = 0;
};
if ($('session-search-toggle') && $('session-search-panel') && $('session-search-close')) {
$('session-search-toggle').onclick = () => {
  cancelSessionRestore();
  if (!$('session-search-panel').hidden) { closeSessionSearch(); return; }
  sessionSearchExpanded = true; syncSessionSearch(); $('session-search').focus();
};
$('session-search-close').onclick = () => closeSessionSearch();
$('session-search').onkeydown = event => {
  if (event.key !== 'Escape' || event.isComposing || $('session-search-panel').hidden) return;
  event.preventDefault(); event.stopPropagation(); closeSessionSearch();
};
$('session-search-close').onkeydown = $('session-search-toggle').onkeydown = $('session-search').onkeydown;
// Close explicitly so pointer/touch actions below search do not move on blur.
}
syncSessionSearch();
function resetSession() {
  archiveHistory?.close();
  // Preserve the old draft before invalidating delayed sends, dialogs and stream callbacks.
  composerMedia?.cancel(); fullHistory = false; clearFrameQueue(); saveDraft(); closeSource(); generation++; globalThis.AsHubFilePreview?.close(); taskView++; session = ''; queuedMessages = []; images = []; sending = false; pendingSend = null;
  resetMessages(); renderAttachments(); notice();
  $('query').value = ''; $('image-input').value = '';
  $('chat-title').textContent = ''; if ($('chat-project')) { $('chat-project').textContent = ''; $('chat-project').hidden = true; } $('model').textContent = '模型'; $('connection').textContent = '';
  $('modal').close(); $('modal-title').textContent = ''; $('modal-body').replaceChildren();
}
function resetDevice(next) {
  resetPluginEntries();
  resetSession(); device = next; if (next) navigationTouched = false; loadNavigation(); if (user && device) storage.set(preferredDeviceKey(), device); sessionListDevice = ''; sessions = []; groups = []; capabilities = {}; capabilitiesDevice = ''; catalogRequest++; $('session-search').value = ''; sessionSearchExpanded = false; renderSessions();
  $('sessions').replaceChildren(); $('device-status').textContent = ''; $('new-chat').disabled = true;
}
$('devices').onchange = async () => { resetDevice($('devices').value); renderDeviceOptions(); const g = generation; await refreshDevices().catch(e => { if (g === generation) notice(e.message); }); };
$('refresh').onclick = () => { capabilitiesDevice = ''; return refreshDevices().catch(e => notice(e.message)); };
const imageDrafts = new Map(), pendingImageSends = new Map();
function draftImages(k = key('draft')) {
  if (imageDrafts.has(k)) return imageDrafts.get(k);
  try { const refs = JSON.parse(storage.get(k + ':images') || '[]'); return Array.isArray(refs) ? refs.filter(x => x && typeof x.id === 'string') : []; } catch { return []; }
}
function storeImages(k, value) {
  imageDrafts.set(k, value);
  // Persist small upload references from withdrawn messages, not large image data.
  storage.set(k + ':images', JSON.stringify(value.filter(x => x.id)));
}
function settleDraftImages(ids) {
  const k = key('draft'), slot = k + ':images';
  imageDrafts.set(k, images);
  if (!ids.length) return;
  // A receipt owns only the sent references. Another tab may already have
  // withdrawn a different message into the same persisted draft.
  memoryStorage.set(slot, JSON.stringify(images.filter(img => img.id)));
  try {
    const saved = JSON.parse(localStorage.getItem(slot) || '[]');
    const keep = saved.filter(img => !ids.includes(img?.id));
    if (keep.length !== saved.length) localStorage.setItem(slot, JSON.stringify(keep));
  } catch { /* The local draft still reflects the confirmed send. */ }
}
const draftSelections = new Map();
function saveDraft() {
  if (!user || !device || !session) return;
  const k = key('draft'), query = $('query');
  // A passive save (hide, navigation, receipt) must not overwrite a newer
  // draft from another tab. A local edit still takes ownership.
  if (memoryStorage.get(k) !== query.value) storage.set(k, query.value);
  // Passive saves must not publish this tab's stale attachment list.
  imageDrafts.set(k, images);
  const { value, selectionStart: start, selectionEnd: end, selectionDirection: direction } = query;
  if (value && Number.isInteger(start) && Number.isInteger(end) && start >= 0 && start <= end && end <= value.length) {
    draftSelections.set(k, { value, start, end, direction });
  } else draftSelections.delete(k);
}
function restoreDraft() {
  const k = key('draft'), query = $('query'), saved = draftSelections.get(k);
  query.value = storage.get(k) || '';
  memoryStorage.set(k, query.value);
  // Identical text in two sessions need not reset the textarea's selection.
  // A background rewrite, on the other hand, invalidates even in-bounds offsets.
  if (saved && saved.value === query.value) {
    query.setSelectionRange?.(saved.start, saved.end, saved.direction || 'none');
  } else {
    draftSelections.delete(k);
    query.setSelectionRange?.(query.value.length, query.value.length, 'none');
  }
}
let queuedMessages = [], queueTimer, queueRevision = 0;
const withdrawing = new Set();
// A pending withdraw-and-edit will merge into this draft before it can be sent.
function withdrawalInFlight(pendingKey = key('withdrawals')) {
  return withdrawing.has(pendingKey);
}
function sendBlocked() { return sending || withdrawalInFlight(); }
function pendingWithdrawals(k = key('withdrawals')) {
  try { return JSON.parse(storage.get(k) || '[]'); } catch { return []; }
}
// Keep manual typing available, but never merge text into an unconfirmed send.
function draftMergeBlocked() { return sending || !!pendingSend; }
function renderLegacyQueue() {
  const container = $('queued-messages'); if (!container) return;
  // Queue RPCs settle after replay. Capture following intent before the
  // composer changes height, otherwise it can look like a scroll into history.
  const near = nearBottom();
  container.replaceChildren(); container.classList.toggle('queue-modern', false); delete container.dataset.owner;
  if (!session || !capabilities.queue) { container.hidden = true; scroll(near); return; }
  const pending = pendingWithdrawals();
  const items = [...queuedMessages, ...pending.filter(p => !queuedMessages.some(m => m.id === p.id))];
  container.hidden = !items.length;
  for (const item of items) {
    const row = el('div', undefined, 'queued-message');
    const label = el('span', item.query || '图片消息'); label.title = item.query || '图片消息';
    const edit = button(pending.some(p => p.id === item.id) ? '恢复草稿' : '撤回编辑', () => void withdrawMessage(item), 'text-button');
    edit.disabled = !streamReady || draftMergeBlocked() || withdrawalInFlight();
    row.append(el('small', item.delivery === 'steer' ? '等待接入' : '排队中'), label, edit); container.append(row);
  }
  scroll(near);
}
// Keep editor nodes alive while SSE status updates and queue refreshes arrive.
const queueChanges = new Map(), queueEditRecoveries = new Map();
let queueCacheAccount = '';
const QUEUE_EDIT_LIMIT = 1000000;
const queueEditOwner = () => JSON.stringify([user, device, session]);
const queueIcons = {
  edit: '<path d="m13 4 3 3M4 16l3-.6L17 5a2.1 2.1 0 0 0-3-3L3.6 13z"/>',
  withdraw: '<path d="m6 6 8 8M14 6l-8 8"/>',
  promote: '<path d="M5 4h10M10 16V7m-4 4 4-4 4 4"/>',
};
function queueState(id) {
  const k = key('queue-actions') + ':' + id;
  if (!queueChanges.has(k)) {
    // Cached editors hold unsaved text, including while another conversation is open.
    if (queueChanges.size > 128) for (const [old, value] of queueChanges) { if (!value.busy && !value.editor) { queueChanges.delete(old); break; } }
    queueChanges.set(k, {});
  }
  return queueChanges.get(k);
}
function renderQueueEditRecovery(container, entries, owner, transferFocus) {
  let card = container.querySelector('.queue-edit-recovery');
  if (!entries.length) { card?.remove(); return; }
  if (!card) {
    card = el('div', undefined, 'queue-edit-recovery');
    const status = el('span'); status.setAttribute('role', 'status');
    const restore = el('button', '带回输入框', 'text-button queue-edit-restore');
    // This is a sibling of the scrolling list, never an overlay on its rows.
    restore.type = 'button'; card.append(status, restore); container.prepend(card);
  }
  const message = entries.length === 1 ? '排队消息已离队，未保存的改稿可带回。' : `${entries.length} 条消息已离队，未保存的改稿可带回。`;
  if (card.children[0].textContent !== message) card.children[0].textContent = message;
  const restore = card.children[1], query = $('query');
  restore.disabled = query.disabled || draftMergeBlocked();
  restore.onclick = () => {
    if (owner !== queueEditOwner() || !restore.isConnected || query.disabled || draftMergeBlocked()) return;
    const drafts = [...queueEditRecoveries.entries()].filter(([, draft]) => draft.owner === owner);
    if (!drafts.length) return;
    query.value += (query.value ? '\n' : '') + drafts.map(([, draft]) => draft.text).join('\n');
    for (const [id] of drafts) queueEditRecoveries.delete(id);
    saveDraft(); renderQueue(); query.focus();
  };
  if (transferFocus && !restore.disabled) restore.focus({preventScroll:true});
}
function renderQueue(transferFocus = false) {
  if (!capabilities.queueActions) { renderLegacyQueue(); return; }
  const container = $('queued-messages'); if (!container) return;
  const near = nearBottom(), owner = key('queue-actions');
  if (container.dataset.owner !== owner) { container.replaceChildren(); container.dataset.owner = owner; }
  if (!session || !capabilities.queue) { container.hidden = true; scroll(near); return; }
  const recovering = pendingWithdrawals(), recoveryOwner = queueEditOwner();
  const editDrafts = [...queueEditRecoveries.values()].filter(draft => draft.owner === recoveryOwner);
  container.hidden = !queuedMessages.length && !recovering.length && !editDrafts.length; container.classList.add('queue-modern');
  let list = container.querySelector('.queue-items');
  if (!list) {
    list = el('div', undefined, 'queue-items');
    list.append(el('div', '待处理消息', 'queue-heading')); container.append(list);
  }
  list.hidden = !queuedMessages.length && !recovering.length;
  const head = list.children[0];
  const existing = new Map([...list.querySelectorAll('.queued-message')].map(row => [row.dataset.id, row]));
  const items = queuedMessages.filter(item => !recovering.some(p => p.id === item.id));
  const ids = new Set(items.map(item => item.id));
  // Remove departed rows before choosing insertion anchors. Moving a surviving
  // row ahead of a stale one detaches its editor and drops focus/IME input.
  for (const [id, row] of existing) if (!ids.has(id)) { row.remove(); existing.delete(id); }
  let cursor = head.nextSibling;
  for (const item of items) {
    const state = queueState(item.id);
    let row = existing.get(item.id);
    if (!row) {
      row = el('div', undefined, 'queued-message'); row.dataset.id = item.id;
      const summary = el('div', undefined, 'queue-summary'); summary.append(el('span', '', 'queue-label'), el('small', '', 'queue-status'));
      const actions = el('div', undefined, 'queue-actions');
      for (const name of ['edit', 'withdraw', 'promote']) {
        const control = button('', () => name === 'edit' ? editQueue(row._item) : void changeQueue(row._item, name), 'queue-action');
        control.dataset.action = name;
        const title = {edit:'编辑',withdraw:'撤回',promote:'插队 · 下一次模型请求前接入'}[name];
        control.title = title; control.setAttribute('aria-label', title);
        control.innerHTML = `<svg viewBox="0 0 20 20" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${queueIcons[name]}</svg>`;
        actions.append(control);
      }
      row.append(summary, actions);
    }
    row._item = item;
    const label = row.querySelector('.queue-label'); label.textContent = item.query || '图片消息'; label.title = item.query || '图片消息';
    row.querySelector('.queue-status').textContent = (item.delivery === 'steer' ? '等待接入' : '排队中') + (item.images?.length ? ` · ${item.images.length} 张图片` : '');
    for (const control of row.querySelectorAll('.queue-action')) control.disabled = !streamReady || state.busy ||
      (control.dataset.action === 'withdraw' && !!state.editor) ||
      (control.dataset.action === 'promote' && (item.delivery === 'steer' || !!state.editor));
    row.classList.toggle('queue-editing', !!state.editor);
    if (state.editor && state.editor.parentElement !== row) row.append(state.editor);
    if (state.editor?.conflict) state.editor.review(item);
    if (!state.editor) row.querySelector('.queue-editor')?.remove();
    let error = row.querySelector('.queue-error');
    if (state.error) { if (!error) { error = el('div', '', 'queue-error'); error.setAttribute('role', 'status'); row.append(error); } error.textContent = state.error; }
    else error?.remove();
    if (cursor !== row) list.insertBefore(row, cursor);
    cursor = row.nextSibling; existing.delete(item.id);
  }
  for (const row of existing.values()) row.remove();
  // Preserve recoverability for an uncertain withdraw-and-edit started by an older client.
  let recovery = list.querySelector('.queue-recovery');
  if (recovering.length) {
    if (!recovery) { recovery = el('div', undefined, 'queue-recovery'); list.append(recovery); }
    recovery.replaceChildren();
    for (const item of recovering) {
      const recover = button('恢复此前撤回的草稿', () => void withdrawMessage(item), 'text-button');
      recover.disabled = !streamReady || draftMergeBlocked() || withdrawalInFlight();
      recovery.append(recover);
    }
  } else recovery?.remove();
  renderQueueEditRecovery(container, editDrafts, recoveryOwner, transferFocus);
  scroll(near);
}
function editQueue(item) {
  const state = queueState(item.id); if (state.busy) return;
  if (state.editor) { state.editor.querySelector('textarea').focus(); return; }
  // Bound retained drafts at admission, never by throwing away someone's edits.
  if (queueEditRecoveries.size + [...queueChanges.values()].filter(s => s.editor).length >= 16) {
    notice('待处理的排队改稿较多，请先保存、取消编辑或恢复已有改稿');
    return;
  }
  const form = el('form', undefined, 'queue-editor'), input = el('textarea');
  input.value = state.originalQuery = item.query || ''; input.rows = 3; input.maxLength = QUEUE_EDIT_LIMIT; input.setAttribute('aria-label', '编辑排队消息');
  const actions = el('div', undefined, 'queue-editor-actions');
  const close = () => { state.editor = null; state.error = ''; renderQueue(); };
  // The form owns saving/busy state. The generic async button wrapper disables
  // before native submission and captures an auth epoch that cached editors outlive.
  const cancel = el('button', '取消', 'text-button'); cancel.type = 'button'; cancel.onclick = close;
  const save = el('button', '保存', 'text-button'); save.type = 'submit';
  actions.append(el('span', '保留原位置和附件'), cancel, save); form.append(input, actions);
  let revision = item.revision || 0;
  const latest = el('div');
  latest.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;max-height:10em;overflow:auto';
  form.review = current => {
    save.disabled = !(current.revision > revision);
    if (save.disabled) return;
    // Pin the displayed version until the user submits, even if SSE refreshes again.
    revision = current.revision;
    form.conflict = false;
    latest.textContent = `最新版本（${revision}），请核对后再保存：\n${current.query || '图片消息'}`;
    form.prepend(latest);
    save.textContent = '重试保存';
  };
  form.onsubmit = async e => {
    e.preventDefault();
    if (!form.conflict && await changeQueue(item, 'edit', input.value, revision)) close();
  };
  input.onkeydown = e => { if (e.isComposing || state.busy) return; if (e.key === 'Escape') { e.preventDefault(); close(); } if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); form.requestSubmit(); } };
  state.editor = form; renderQueue(); input.focus();
}
async function changeQueue(item, action, query, revision = item.revision || 0) {
  const state = queueState(item.id); if (state.busy || !streamReady) return false;
  const owner = key('queue-actions'), sid = session, did = device;
  const active = () => key('queue-actions') === owner;
  const payload = action === 'withdraw' ? {session:sid,id:item.id,revision} : {session:sid,id:item.id,action,query,revision};
  const fingerprint = JSON.stringify(payload);
  if (state.request?.fingerprint !== fingerprint) state.request = {fingerprint,requestId:crypto.randomUUID()};
  state.busy = true; state.error = ''; ++queueRevision; renderQueue();
  const editorInput = state.editor?.querySelector('textarea'); if (editorInput) editorInput.readOnly = true;
  for (const control of state.editor?.querySelectorAll('button') || []) control.disabled = true;
  try {
    const result = await rpc(action === 'withdraw' ? 'queue-withdraw' : 'queue-update', {...payload,requestId:state.request.requestId}, did);
    state.request = null;
    if (action === 'withdraw') state.editor = null; // Explicit withdrawal is not an unsaved departure.
    if (active()) {
      if (action === 'withdraw') queuedMessages = queuedMessages.filter(m => m.id !== item.id);
      else queuedMessages = queuedMessages.map(m => m.id === item.id && (m.revision || 0) <= result.revision ? result : m);
    }
    return true;
  } catch (e) {
    if (e.status === 400 || e.status === 409) state.request = null;
    if (e.status === 409 && action === 'edit' && state.editor) state.editor.conflict = true;
    state.error = e.status === 409 ? '消息已变更或开始处理，请核对队列后重试' : '操作未完成，请重试';
    if (active()) notice(state.error); return false;
  } finally {
    state.busy = false; if (editorInput) editorInput.readOnly = false;
    for (const control of state.editor?.querySelectorAll('button') || []) control.disabled = false;
    if (active()) { renderQueue(); scheduleQueue(); }
  }
}
function scheduleQueue() {
  const g = generation, epoch = authGeneration, rev = ++queueRevision, owner = queueEditOwner(); clearTimeout(queueTimer);
  if (!session || !capabilities.queue || !streamReady) return;
  queueTimer = setTimeout(async () => {
    try {
      const list = await rpc('queue', { session });
      if (g === generation && epoch === authGeneration && rev === queueRevision && owner === queueEditOwner() && streamReady) {
        // Failed, malformed and superseded reads are not evidence of departure.
        if (!Array.isArray(list) || list.some(item => typeof item?.id !== 'string' || !item.id)) return;
        const prefix = key('queue-actions') + ':', ids = new Set(list.map(item => item.id));
        if (ids.size !== list.length) return;
        const previous = new Map(queuedMessages.map(item => [item.id, item.query || '']));
        let transferFocus = false;
        for (const [k, state] of queueChanges) {
          if (!k.startsWith(prefix) || state.busy) continue;
          const id = k.slice(prefix.length);
          if (ids.has(id)) continue;
          const text = state.editor?.querySelector('textarea').value;
          if (capabilities.queueActions && text?.trim() && text !== state.originalQuery && text !== previous.get(id)) {
            const recoveryId = JSON.stringify([owner, id]);
            queueEditRecoveries.delete(recoveryId);
            queueEditRecoveries.set(recoveryId, {owner, text:text.slice(0, QUEUE_EDIT_LIMIT)});
            // The editor reserved its recovery slot before accepting any input.
            transferFocus ||= state.editor.contains(document.activeElement);
          }
          queueChanges.delete(k);
        }
        queuedMessages = list; renderQueue(transferFocus);
      }
    }
    catch { /* Preserve the last confirmed queue during reconnect. */ }
  }, 80);
}
async function withdrawMessage(item) {
  const sid = session, did = device, owner = user, draftKey = key('draft'), pendingKey = key('withdrawals');
  const isActive = () => user === owner && device === did && session === sid;
  if (withdrawalInFlight(pendingKey) || draftMergeBlocked()) return;
  let pending = pendingWithdrawals(pendingKey), entry = pending.find(p => p.id === item.id);
  if (images.length + ((entry || item).images?.length || 0) > 4) { notice('请先整理输入框中的图片，再撤回这条消息'); return; }
  if (!entry) {
    entry = { ...item, requestId: crypto.randomUUID() }; pending.push(entry); storage.set(pendingKey, JSON.stringify(pending));
  }
  withdrawing.add(pendingKey); controls();
  try {
    // Same request ID makes retries safe if the connection drops after removal.
    const message = await rpc('queue-withdraw', { session: sid, id: item.id, revision: entry.revision ?? 0, requestId: entry.requestId }, did);
    if (user !== owner) return;
    const active = isActive();
    const text = active ? $('query').value : (storage.get(draftKey) || '');
    const restored = [message.query, text].filter(Boolean).join('\n');
    const attachments = [...(active ? images : draftImages(draftKey)), ...(message.images || []).map(img => ({ ...img, name: '图片' }))];
    storage.set(draftKey, restored); storeImages(draftKey, attachments);
    storage.set(pendingKey, JSON.stringify(pendingWithdrawals(pendingKey).filter(p => p.id !== item.id)));
    if (active) { $('query').value = restored; images = attachments; renderAttachments(); $('query').focus(); notice('已撤回，可编辑后重新发送'); }
    if (isActive()) queuedMessages = queuedMessages.filter(m => m.id !== item.id);
  } catch (e) {
    // Keep an uncertain receipt available for retry; a definitive failure has
    // no effect and can be dismissed without recovering any draft.
    if (e.status === 409 || e.status === 400) storage.set(pendingKey, JSON.stringify(pendingWithdrawals(pendingKey).filter(p => p.id !== item.id)));
    if (isActive()) notice(e.message);
  } finally { withdrawing.delete(pendingKey); if (isActive()) { controls(); scheduleQueue(); } }
}
$('query').oninput = saveDraft;
let deliveryMode = storage.get('ash.delivery-mode') === 'queue' ? 'queue' : 'steer';
$('delivery-mode').onclick = () => {
  deliveryMode = deliveryMode === 'steer' ? 'queue' : 'steer';
  storage.set('ash.delivery-mode', deliveryMode); controls();
};
function controls() {
  for (const quote of $('messages').querySelectorAll('.reply-quote')) quote.disabled = draftMergeBlocked();
  renderConnectionStatus();
  syncSessionActions();
  $('delivery-mode').hidden = !session || !streamReady || !activity || !capabilities.steering;
  $('delivery-mode').textContent = deliveryMode === 'steer' ? '中途补充' : '排队发送';
  $('delivery-mode').title = deliveryMode === 'steer' ? '当前思考和工具调用结束后接入，点击切换为排队' : '当前任务结束后处理，点击切换为中途补充'; syncWorkspaceView(); const enabled = !!session && devices.some(d => d.id === device && d.online) && streamReady; $('query').disabled = !enabled; $('send').disabled = !enabled || sendBlocked(); $('model').disabled = !enabled || activity; $('image-input').disabled = !enabled || withdrawalInFlight(); $('stop').hidden = !enabled || !activity; modelPicker?.render(); renderQueue(); }
let fullHistory = false, conversationHistory = null;
let historyReplayAnchor = null, awaitingHistory = false;
function receiveConversationHistory(metadata) {
  const presentation = globalThis.AsHubConversationHistory;
  if (!presentation) return;
  pagedHistory = true; fullHistory = false;
  const messages = $('messages');
  messages.querySelector('.history-window')?.remove();
  if (conversationHistory && !conversationHistory.staleDetail && typeof metadata.boundary === 'string' && metadata.boundary && conversationHistory.boundary === metadata.boundary) {
    conversationHistory.resume(metadata);
  } else {
    conversationHistory?.dispose();
    if (historyReplayAnchor) {
      historyReplayAnchor = null; followingBottom = true;
      if (batchingFrames) batchNear = true;
    }
    const g = generation, did = device, sid = session, auth = authGeneration;
    conversationHistory = presentation.create(messages, metadata, {
      addReplyActions,
      hydrateImages: (target, saved) => hydrateReplyImages(target, sid, did, saved),
      current: () => g === generation && did === device && sid === session && auth === authGeneration && !viewHidden(),
      read: (mode, cursor, signal) => rpc('conversation-history', { session: sid, cursor, mode }, did, signal),
      bindFile: (a, href) => {
        const file = artifactTarget(href, sid);
        if (file?.session === sid && file.path) bindArtifactLink(a, file, did, () => g === generation && auth === authGeneration && did === device && sid === session);
      },
      onRead: () => readHistory(false),
      onPosition: () => { lastScrollTop = messages.scrollTop; scroll(nearBottom()); },
      resync: () => { readHistory(false); connectStream(); },
    });
  }
  awaitingHistory = false;
  if (!conversationHistory.root.isConnected) {
    messages.prepend(conversationHistory.root);
    hydrateReplyImages(conversationHistory.root, session, device);
  }
  // A saved row that survived reconnect is already on screen. Restore its
  // position now, not after the live backend has finished starting.
  if (historyReplayAnchor?.node && messages.contains(historyReplayAnchor.node)) {
    presentation.restore(messages, historyReplayAnchor);
    lastScrollTop = messages.scrollTop;
    historyReplayAnchor = null;
  }
  renderConnectionStatus();
}
function finishHistoryReplay() {
  if (awaitingHistory) {
    // A publisher may reconnect without the paged protocol. Retire its
    // old pages and show the legacy preview negotiated by this replay.
    conversationHistory?.dispose(); conversationHistory = null;
    const legacy = $('messages').querySelector('.history-window');
    if (legacy) legacy.hidden = false;
    followingBottom = true;
    if (batchingFrames) batchNear = true;
  } else if (historyReplayAnchor) {
    const messages = $('messages');
    globalThis.AsHubConversationHistory?.restore(messages, historyReplayAnchor);
    lastScrollTop = messages.scrollTop;
  }
  awaitingHistory = false; historyReplayAnchor = null;
}
let frameQueue = [], frameTimer = null, batchingFrames = false, batchNear = false;
function clearFrameQueue() { clearTimeout(frameTimer); frameTimer = null; frameQueue = []; }
function enqueueFrame(data) {
  frameQueue.push(data);
  if (frameTimer !== null) return;
  frameTimer = setTimeout(drainFrames, 0);
}
function drainFrames() {
  frameTimer = null; batchNear = nearBottom(); batchingFrames = true;
  // Bound work per task so touch input and painting get time during replay.
  const batch = frameQueue.splice(0, 60);
  try {
    for (const data of batch) {
      try { frame(data); } catch { notice('部分内容暂时无法显示，请刷新对话'); }
    }
  }
  finally { batchingFrames = false; scroll(batchNear); }
  if (frameQueue.length) frameTimer = setTimeout(drainFrames, 0);
}
function resolvePermission(requestId, outcome) {
  const card = permissions.get(requestId) || permissionRecords.get(requestId);
  permissions.delete(requestId);
  if (outcome === 'unconfirmed') {
    if (card?.dataset.unconfirmed) return;
    const record = el('p', '授权送达未确认，请先核对执行结果再重试', 'permission');
    record.dataset.unconfirmed = 'true';
    if (card?.parentNode) card.parentNode.insertBefore(record, card);
    else $('messages').append(record);
    permissionRecords.set(requestId, record);
  } else {
    if (card?.dataset.unconfirmed && !outcome) return;
    permissionRecords.delete(requestId);
  }
  card?.remove();
}
const responseWatermarks = new Map();
const pendingDiagnostics = [];
// Failed turns may have no saved assistant row. Keep their replay-only
// nodes in stream order until the next saved query supplies a boundary.
const replayTail = [];
function resetMessages({ preserveHistory = false } = {}) {
  responseWatermarks.clear();
  replayTail.length = 0;
  pendingDiagnostics.length = 0;
  // Each replay chooses its own protocol from the frames it receives.
  pagedHistory = false;
  if (preserveHistory && conversationHistory) {
    if (!historyReplayAnchor && !nearBottom() && conversationHistory.root.isConnected) {
      historyReplayAnchor = globalThis.AsHubConversationHistory.capture($('messages'));
    }
    conversationHistory.pause(); awaitingHistory = true;
  } else {
    conversationHistory?.dispose(); conversationHistory = null;
    historyReplayAnchor = null; awaitingHistory = false;
  }
  followingBottom = !historyReplayAnchor; readerScrolling = false; lastScrollTop = 0;
  if (batchingFrames) batchNear = followingBottom;
  if (modelPicker) { modelPicker = null; taskView++; $('modal').close(); }
  clearTimeout(renderTimer); renderTimer = null; reply = null; turnQuestion = ''; liveSegment = false; details = null; todo = null;
  permissions.clear(); permissionRecords.clear(); phases.clear(); toolSteps.clear(); agentSteps.clear(); diagnosticOwners.clear(); subagentLaunchOwners.clear(); turnOutcome = ''; modelInfo = {}; modelRevision++; streamPaused = false;
  globalThis.AsHubConversationPresentation.resetCompactions($('messages'));
  clearQuota(); renderUsage(null);
  $('messages').replaceChildren(); setActivity(false);
}
function phaseLabel(phase) {
  // Async collaborators can still need approval after the main reply ends.
  // Completed phases keep their status and original time during later approvals.
  const state = activityState({ finished: phase.outcome || (phase.done ? 'done' : ''),
    sealed: phase.sealed, pending: phase.tools.size, delegated: phase.agents.size,
    waiting: permissions.size > 0 && ((!phase.done && activity) || phase.agents.size > 0) });
  const running = state !== 'settled', waiting = state === 'waiting';
  phase.summary.textContent = waiting ? '等待你的确认' : running
    ? phase.agents.size ? '正在协作处理' : phase.tools.size ? toolProgress([...phase.tools.values()].at(-1))
      : (phase === details && requestLabels[requestPhase]) || '正在梳理思路'
    : phase.outcome === 'error' ? '回复中断' : phase.outcome === 'stopped' ? '已停止' : '处理记录';
  if (state !== 'settled') phase.settledAt = null;
  else if (phase.box.dataset.state !== 'settled') {
    // Replayed text may precede this phase's last parallel completion in time.
    phase.settledAt = activityEventTime && phase.lastWorkAt?.iso > activityEventTime.iso ? phase.lastWorkAt : activityEventTime;
  }
  phase.timeNode ||= el('time', '', 'activity-time');
  renderActivityTime(phase.timeNode, phase.settledAt);
  if (phase.settledAt) phase.summary.append(phase.timeNode);
  else phase.timeNode.remove();
  const stateChanged = phase.box.dataset.state !== state;
  if (stateChanged || phase.box.dataset.outcome !== (phase.outcome || '') || phase.box._recordDone !== phase.done) recordsDirty = true;
  phase.box._recordDone = phase.done;
  phase.box.dataset.state = state;
  phase.box.dataset.paused = String(streamPaused);
  phase.box.dataset.outcome = phase.outcome || '';
  if (stateChanged && phase.callRows?.size) refreshDiagnosticDigest(phase);
}
// Group only adjacent, successfully finished records. Keep the underlying
// phase objects and their event routing intact, including late collaborator events.
function compactCompletedRecords() {
  if (!recordsDirty) return;
  recordsDirty = false;
  const messages = $('messages');
  const quiet = phase => phase.done && !phase.outcome && !phase.tools.size && !phase.agents.size
    && phase.box.dataset.state === 'settled';
  for (const node of [...messages.children]) {
    if (!node._recordPhases || node._recordPhases.every(quiet)) continue;
    for (const phase of node._recordPhases) {
      messages.insertBefore(phase.box, node);
      refreshDiagnosticDigest(phase);
    }
    node.remove();
  }
  let previous = null;
  for (const node of [...messages.children]) {
    const members = node._recordPhases || (node._recordPhase ? [node._recordPhase] : []);
    // Do not move content the user is inspecting, or cross any visible message,
    // task plan, approval, error or active processing boundary.
    if (!members.length || node.open || !members.every(quiet)) { previous = null; continue; }
    if (!previous) { previous = node; continue; }
    let group = previous;
    if (!group._recordPhases) {
      group = el('details', undefined, 'detail record-group');
      group.dataset.state = 'settled'; group.dataset.outcome = '';
      group.append(el('summary', '处理记录'));
      group._recordPhases = [previous._recordPhase];
      messages.insertBefore(group, previous); group.append(previous);
      group.ontoggle = () => {
        recordsDirty = true;
        if (!group.open) return;
        for (const phase of group._recordPhases) { phase.box.open = true; flushDiagnostics(phase, false); }
        refreshDiagnosticDigest(group._recordPhases[0]);
      };
    }
    group._recordPhases.push(...members);
    for (const phase of members) group.append(phase.box);
    if (node._recordPhases) node.remove();
    previous = group;
  }
  for (const group of [...messages.children]) {
    if (!group._recordPhases) continue;
    const times = group._recordPhases.map(phase => phase.settledAt);
    const latest = times.every(Boolean) ? times.reduce((a, b) => a.iso > b.iso ? a : b) : null;
    group._timeNode ||= el('time', '', 'activity-time');
    renderActivityTime(group._timeNode, latest);
    if (latest) group.children[0].append(group._timeNode);
    else group._timeNode.remove();
  }
}
function toolProgress(tool) {
  return { 'activity.collaboration.wait': '正在等待协作结果', 'activity.delegating': '正在协作处理', 'activity.reading': '正在查阅资料', 'activity.searching': '正在查找资料',
    'activity.writing': '正在更新文件' }[toolActivityKey(tool)] || '正在处理任务';
}
function refreshProgress(allPhases = false) {
  if (allPhases) recordsDirty = true;
  // Permission and connection state also affect sealed disclosures and
  // collaborators that outlive their originating turn.
  if (allPhases) for (const phase of new Set([...phases, ...agentSteps.values()])) phaseLabel(phase);
  else if (details) phaseLabel(details);
  const owned = details && !details.done && !details.sealed;
  const visible = activity && !streamPaused && !owned && (!responseStreaming || permissions.size > 0);
  activityNode.hidden = !visible;
  if (!visible) activityNode.remove();
  else {
    activityText.textContent = permissions.size ? '等待你的确认' : requestLabels[requestPhase] || '正在梳理思路';
    // A transient message-stream node, never a composer/status-strip child.
    if ($('messages').lastElementChild !== activityNode) $('messages').append(activityNode);
  }
  compactCompletedRecords();
}
function sealDetails() {
  if (!details) return;
  details.sealed = true; phaseLabel(details); details = null;
}
function settlePhases(outcome = '') {
  for (const phase of phases) { phase.done = true; if (outcome || !phase.outcome) phase.outcome = outcome; phaseLabel(phase); }
  details = null;
}
// Paged history replaces saved queries with hidden boundaries. They must
// retire the same turn state as visible queries, without creating a bubble.
function beginQuery(p) {
  finishReply();
  turnQuestion = !p.command && !p.steering && !p.previewOnly && typeof p.query === 'string' ? p.query : '';
  sealDetails();
  if (p.command === true) return;
  liveSegment = false;
  if (p.steering === true) return;
  settlePhases(turnOutcome);
  phases.clear(); toolSteps.clear(); turnOutcome = ''; todo = null;
}
function setActivity(value) {
  activity = value; requestPhase = ''; replayRequestPhase = null; responseStreaming = false;
  if (value) streamPaused = false;
  if (!value) { turnQuestion = ''; settlePhases(turnOutcome); }
  refreshProgress(); controls();
}
// Only an explicit reading gesture cancels following. WebKit may dispatch
// delayed scroll events (restoration, anchoring or momentum) with unchanged
// dimensions; a scroll event alone is not evidence that the user scrolled up.
let followingBottom = true, readerScrolling = false, lastScrollTop = 0, bottomFrame = 0;
function placeAtBottom() {
  const m = $('messages');
  if (!followingBottom || !session || document.hidden || m.clientHeight <= 0) return;
  m.scrollTop = m.scrollHeight;
  lastScrollTop = m.scrollTop;
  // iOS momentum can temporarily defer a scrollTop write. Retry on a paint,
  // stopping immediately if the reader takes over or the page is hidden.
  if (m.scrollHeight - m.clientHeight - m.scrollTop > 2) scheduleBottom();
}
function scheduleBottom() {
  if (bottomFrame || typeof requestAnimationFrame !== 'function') return;
  bottomFrame = requestAnimationFrame(() => { bottomFrame = 0; placeAtBottom(); });
}
function scroll(near) {
  if (batchingFrames) return;
  followingBottom = near;
  if (near) { placeAtBottom(); scheduleBottom(); }
}
function nearBottom() { return batchingFrames ? batchNear : followingBottom; }
function readHistory(scrolling = true) {
  followingBottom = false; readerScrolling = scrolling; lastScrollTop = $('messages').scrollTop;
  if (batchingFrames) batchNear = false;
}
function readingKey(event) {
  if (!['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) return;
  const target = event.target;
  if (target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
  if (target?.closest?.('#messages, .conversation-nav')) readHistory();
}
const messageScroller = $('messages');
messageScroller.addEventListener?.('wheel', event => { if (event.deltaY) readHistory(); }, { passive: true });
// A tap should not disable following; an actual one-finger drag should.
messageScroller.addEventListener?.('touchmove', event => { if (event.touches.length === 1) readHistory(); }, { passive: true });
messageScroller.addEventListener?.('pointerdown', event => {
  if (event.pointerType !== 'touch' && event.clientX >= messageScroller.getBoundingClientRect().right - 18) readHistory();
}, { passive: true });
messageScroller.addEventListener?.('scroll', () => {
  const top = messageScroller.scrollTop;
  if (followingBottom) scheduleBottom();
  else if (readerScrolling && top > lastScrollTop && messageScroller.scrollHeight - top - messageScroller.clientHeight < 140) {
    followingBottom = true; readerScrolling = false; scheduleBottom();
  }
  lastScrollTop = top;
}, { passive: true });
messageScroller.addEventListener?.('click', event => {
  if (event.target.closest?.('summary')) readHistory(false);
});
// Capture before the navigation rail jumps so its programmatic scroll retains
// the same user intent as wheel, touch and keyboard navigation.
document.addEventListener('click', event => {
  if (event.target.closest?.('.conversation-nav-tick')) readHistory(false);
}, true);
if (typeof ResizeObserver === 'function' && typeof MutationObserver === 'function') {
  const observed = new Set();
  const resized = new ResizeObserver(() => { if (followingBottom) { placeAtBottom(); scheduleBottom(); } });
  resized.observe(messageScroller);
  const observeMessages = () => {
    for (const node of observed) if (node.parentElement !== messageScroller) { resized.unobserve(node); observed.delete(node); }
    for (const node of messageScroller.children) if (!observed.has(node)) { observed.add(node); resized.observe(node); }
  };
  new MutationObserver(observeMessages).observe(messageScroller, { childList: true });
  observeMessages();
}
function artifactTarget(href, owner) {
  if (!href || href.startsWith('#')) return null;
  const local = new URL(href, 'http://127.0.0.1/' + owner + '/');
  const relative = href.trim().split(/[?#]/)[0];
  if (relative && !/^(?:[a-z][a-z0-9+.-]*:|[/\\])/i.test(relative)) return { session: owner, path: decodeURIComponent(relative) };
  if (!['http:', 'https:'].includes(local.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(local.hostname)) return null;
  const match = local.pathname.match(/^\/([0-9a-f]{4,32})\/(.+)$/);
  if (!match || match[2] === 'index.html') return null;
  if (match[2] === 'artifacts') return { session: match[1], path: local.searchParams.get('path') || '' };
  return { session: match[1], path: decodeURIComponent(match[2]) };
}
function showArtifactPreview(url, name, did) {
  const epoch = generation;
  if (!globalThis.AsHubFilePreview) return showArtifactDownload(url, name, did);
  return globalThis.AsHubFilePreview.open({url:url.href, name, lang:'zh', pdfBase:new URL('pdfjs/', base).href,
    current:() => epoch === generation && device === did,
    share:(versionedUrl = url) => showArtifactDownload(versionedUrl, name, did)});
}
async function showArtifactDownload(url, name, did) {
  const g = generation;
  const status = el('p', '正在检查文件…'), actions = el('div', undefined, 'download-actions');
  const back = button('返回对话', () => $('modal').close(), 'text-button');
  modal('保存文件', [el('p', name, 'download-name'), status, actions, back]);
  const transfer = { controller: new AbortController(), objectURL: null };
  artifactDownload = transfer;
  const current = () => artifactDownload === transfer && $('modal').open && g === generation && device === did;
  const check = response => {
    if (!response.ok || !response.headers.get('content-disposition')?.startsWith('attachment;'))
      throw Error(response.status === 409 ? '文件已更新，请返回对话重新打开预览' : '文件无法下载，请检查电脑连接、共享范围或文件是否仍存在');
  };
  const timeout = setTimeout(() => transfer.controller.abort(), 120000);
  try {
    const options = {cache:'no-store', signal:transfer.controller.signal};
    const head = await fetch(url, {...options, method:'HEAD'}); check(head);
    if (!current()) return;
    const size = Number(head.headers.get('content-length'));
    const limit = 32 * 1024 * 1024;
    let file;
    // Prepare small files within the authenticated PWA. The next explicit tap
    // opens the system share sheet without losing browser user activation.
    if (typeof File === 'function' && typeof navigator.share === 'function'
        && navigator.canShare?.({files:[new File([], name, {type:'application/octet-stream'})]})
        && Number.isSafeInteger(size) && size >= 0 && size <= limit) {
      status.textContent = '正在准备文件…';
      const response = await fetch(url, options); check(response);
      const reader = response.body.getReader(), parts = []; let total = 0;
      try {
        while (true) {
          const {done, value} = await reader.read(); if (done) break;
          total += value.byteLength;
          if (total > limit) throw Error('文件较大，请使用浏览器下载');
          parts.push(value);
        }
      } finally { await reader.cancel().catch(() => {}); }
      if (!current()) return;
      file = new File(parts, name, {type:'application/octet-stream'});
      transfer.objectURL = URL.createObjectURL(file);
    }
    if (!current()) return;
    const download = el('a', '在浏览器中下载', 'download-link');
    download.href = transfer.objectURL || url.href; download.target = '_blank'; download.rel = 'noopener noreferrer'; download.download = name;
    download.onclick = event => { if (!current()) event.preventDefault(); };
    if (file && navigator.canShare?.({files:[file]})) {
      actions.append(button('存储或分享文件', async () => {
        if (!current()) return;
        try { await navigator.share({files:[file], title:name}); }
        catch (e) { if (e.name !== 'AbortError' && current()) status.textContent = '系统分享暂不可用，可使用下方的浏览器下载'; }
      }, 'primary'));
      status.textContent = '在系统菜单中存储到文件或分享，当前对话会保留';
    } else status.textContent = '下载将在独立页面打开，当前对话会保留';
    actions.append(download);
  } catch (e) {
    if (current()) status.textContent = e.name === 'AbortError' ? '文件准备超时，请关闭后重试'
      : e.name === 'TypeError' || e.name === 'NetworkError' ? '文件传输中断，请检查网络和电脑连接，返回对话后重试' : e.message;
  } finally { clearTimeout(timeout); }
}
function bindArtifactLink(a, file, did, current = () => device === did) {
  const url = new URL(`api/devices/${did}/artifact`, base);
  url.searchParams.set('session', file.session); url.searchParams.set('path', file.path);
  a.href = url.href; a.download = file.path.split('/').pop() || 'download'; a.rel = 'noreferrer noopener'; a.target = '_blank';
  a.onclick = event => {
    event.preventDefault();
    if (!current()) return;
    if (!capabilities.artifacts) { notice('请更新桌面端以下载成果文件'); return; }
    void showArtifactPreview(url, a.download, did);
  };
}
function hydrateReplyImages(target, owner, did, savedImages) {
  const epoch = generation, viewer = session;
  globalThis.AsHubImageResources?.hydrate(target, {
    scope: `${epoch}:${did}:${owner}`, current: () => generation === epoch && device === did && session === viewer,
    resolve: id => {
      if (!capabilities.imageResources) throw Error('Update desktop');
      const url = new URL(`api/devices/${did}/image-resource`,base); url.searchParams.set('session',owner); url.searchParams.set('id',id); return url.href;
    },
    open: (url,name,current) => globalThis.AsHubFilePreview?.open({url,name,current,lang:'zh',pdfBase:new URL('pdfjs/',base).href}),
  }, savedImages);
}
const markdownTableState = new WeakMap();
function renderMarkdown(target, text, owner = session, did = device) {
  const savedImages = globalThis.AsHubImageResources?.preserve(target);
  const savedArtifacts = globalThis.AsHubArtifactImages?.preserve(target);
  const epoch = generation, viewer = session;
  const previous = markdownTableState.get(target);
  // Only carry positions across a redraw or append of the same message.
  const tablePositions = previous && previous.epoch === epoch && previous.viewer === viewer &&
    previous.owner === owner && previous.did === did && text.startsWith(previous.text)
    ? Array.from(target.querySelectorAll('table'), table =>
      table.scrollLeft && table.tHead ? { left: table.scrollLeft, heading: table.tHead.textContent } : null)
    : [];
  target.innerHTML = DOMPurify.sanitize(marked.parse(globalThis.AsHubMath?.extractMath(text) ?? text), { FORBID_TAGS: ['img', 'style', 'form', 'input', 'video', 'audio', 'iframe', 'svg'], FORBID_ATTR: ['style'] });
  globalThis.AsHubMath?.renderMathIn(target);
  globalThis.AsHubArtifactImages?.hydrate(target, {
    scope: `${epoch}:${did}:${owner}`, current: () => generation === epoch && device === did && session === viewer,
    resolve: href => {
      if (!capabilities.artifacts) throw Error('Update desktop');
      const file = artifactTarget(href, owner);
      if (!file) throw Error('Only authorized workspace images are supported');
      const url = new URL(`api/devices/${did}/artifact`,base);
      url.searchParams.set('session',file.session); url.searchParams.set('path',file.path); return url.href;
    },
    open: (url,name,current) => globalThis.AsHubFilePreview?.open({url,name,current,lang:'zh',pdfBase:new URL('pdfjs/',base).href}),
  }, savedArtifacts);
  hydrateReplyImages(target, owner, did, savedImages);
  for (const a of target.querySelectorAll('a')) {
    const href = a.getAttribute('href'); let file;
    try { file = artifactTarget(href, owner); } catch { a.removeAttribute('href'); continue; }
    a.rel = 'noreferrer noopener'; a.target = '_blank';
    if (file) bindArtifactLink(a, file, did);
    else if (!/^https?:/.test(a.href) || ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(a.href).hostname)) a.removeAttribute('href');
  }
  const tables = target.querySelectorAll('table');
  tables.forEach((table, index) => {
    const position = tablePositions[index];
    if (position && table.tHead?.textContent === position.heading) table.scrollLeft = position.left;
  });
  if (tables.length) markdownTableState.set(target, { epoch, viewer, owner, did, text });
  else markdownTableState.delete(target);
}
function renderReply() {
  if (!reply || reply.renderedText === reply.text) return;
  const near = nearBottom();
  if (!globalThis.AsHubConversationPresentation.renderDelivery?.(reply.el, reply.text, 'zh', reply.delivery))
    renderMarkdown(reply.el, reply.text);
  reply.renderedText = reply.text;
  scroll(near);
}
function chunk(text, delivery) {
  if (!text) return;
  requestPhase = ''; replayRequestPhase = null; responseStreaming = true;
  if (!details?.replyAnchor || details.replyAnchor !== reply?.el) sealDetails();
  refreshProgress();
  if (!reply) {
    reply = { el: el('article', undefined, 'message reply'), text: '' };
    $('messages').append(reply.el);
    if (conversationHistory && !streamReady) replayTail.push(reply.el);
  }
  reply.delivery = !reply.text && delivery === true;
  reply.text += text;
  if (!renderTimer) renderTimer = setTimeout(() => { renderTimer = null; renderReply(); }, 100);
}
// A render boundary (tool, command, interruption) need not be a completed answer.
function finishReply(complete = false) {
  clearTimeout(renderTimer); renderTimer = null; renderReply();
  if (complete && reply?.text.trim()) addReplyActions(reply.el, reply.text, undefined, turnQuestion);
  reply = null;
}
// Paged history has no reliable turn binding; never inherit the live question.
function addReplyActions(article, text, owner = article.closest?.('#messages'), question = '') {
  // Paged rows are built off-DOM; only the active transcript opts in.
  if (owner !== $('messages')) return;
  const actions = el('div', undefined, 'reply-actions');
  const quote = el('button', '引用', 'text-button'), copy = el('button', '复制原文', 'text-button reply-copy');
  copy.title = '复制原文';
  quote.type = copy.type = 'button';
  quote.title = '引用回复原文到草稿';
  quote.classList.add('reply-quote');
  quote.disabled = draftMergeBlocked();
  quote.onclick = () => {
    if (draftMergeBlocked()) return;
    const query = $('query');
    const block = text.split(/\r\n?|\n/).map(line => '> ' + line).join('\n');
    query.value += (query.value ? '\n\n' : '') + block + '\n\n';
    query.focus();
    query.setSelectionRange(query.value.length, query.value.length);
    query.scrollTop = query.scrollHeight;
    saveDraft();
  };
  copy.setAttribute('aria-live', 'polite');
  let reset;
  copy.onclick = async () => {
    clearTimeout(reset); copy.disabled = true;
    try { await navigator.clipboard.writeText(text); copy.title = copy.textContent = '已复制'; copy.dataset.result = 'ok'; }
    catch { copy.title = copy.textContent = '复制失败，请重试'; copy.dataset.result = 'error'; }
    copy.disabled = false;
    reset = setTimeout(() => { copy.title = copy.textContent = '复制原文'; delete copy.dataset.result; }, 2200);
  };
  actions.append(quote, copy);
  if (question !== null && typeof window.openReplyShare === 'function') {
    const account = user, auth = authGeneration, did = device, sid = session, g = generation;
    const valid = () => account === user && auth === authGeneration && did === device && sid === session && g === generation &&
      !unboundShareDevices.has(did) && devices.some(d => d.id === did) &&
      article.isConnected && owner === $('messages') && owner.contains(article) && article.contains(actions);
    const share = el('button', '分享', 'text-button reply-share-button');
    share.type = 'button'; share.title = '分享长图';
    share.onclick = () => { if (valid()) window.openReplyShare(article, question, valid); };
    actions.append(share);
  }
  article.append(actions);
}
// Presentation only: lifecycle and late-event ownership remain in diagnostic().
const diagnosticPreviewLimit = 4;
function refreshDiagnosticDigest(phase, collapsedByUser = false) {
  const parent = phase.box.parentElement;
  const group = parent?._recordPhases ? parent : null;
  const owner = group || phase.box;
  if (!owner.open) return;
  const calls = [], attention = [], running = [], ordinary = [];
  for (const member of group?._recordPhases || [phase]) {
    if (group && member.box._diagnosticDigest) member.box._diagnosticDigest.header.hidden = true;
    for (const call of member.callRows?.values() || []) {
      calls.push(call);
      if (call.outcome === 'failed' || call.outcome === 'partial' || call.outcome === 'cancelled') attention.push(call);
      else if (call.outcome === 'pending' && call.start && member.box.dataset.state !== 'settled') running.push(call);
      else ordinary.push(call);
    }
  }
  const compact = calls.length > diagnosticPreviewLimit;
  let digest = owner._diagnosticDigest;
  if (compact && !digest) {
    const header = el('div', undefined, 'diagnostic-digest'), label = el('span');
    const toggle = el('button'); toggle.type = 'button';
    header.append(label, toggle);
    if (group) group.children[0].after(header); else phase.body.prepend(header);
    digest = owner._diagnosticDigest = { header, label, toggle, showAll: false };
    toggle.onclick = () => {
      digest.showAll = !digest.showAll;
      refreshDiagnosticDigest(phase, !digest.showAll);
    };
  }
  if (digest) {
    digest.header.hidden = !compact;
    if (compact) {
      const count = [`${calls.length} 条工具调用`];
      if (attention.length) count.push(`${attention.length} 条需留意`);
      if (running.length) count.push(`${running.length} 条进行中`);
      if (digest.label.textContent !== count.join(' · ')) {
        digest.label.replaceChildren(...count.flatMap((text, i) => i ? [' · ', el('span', text)] : [el('span', text)]));
      }
      setDiagnosticText(digest.toggle, digest.showAll ? '仅看摘要' : '查看全部');
      digest.toggle.setAttribute('aria-label', digest.showAll ? '仅看摘要：工具调用' : `查看全部 ${calls.length} 条工具调用`);
      digest.toggle.setAttribute('aria-expanded', String(digest.showAll));
    }
  }
  // Select notable calls first, but render them in the original timeline order.
  // Live updates do not hide a row that is open or has keyboard focus.
  const preview = compact && !digest.showAll ? new Set([...attention, ...running, ...ordinary].slice(0, diagnosticPreviewLimit)) : null;
  for (const call of calls) {
    const outsidePreview = preview && !preview.has(call);
    if (outsidePreview && collapsedByUser) call.row.open = false;
    const hidden = !!outsidePreview && !call.row.open && !call.row.contains(document.activeElement);
    if (call.row.hidden !== hidden) call.row.hidden = hidden;
  }
}
function appendDiagnosticRow(phase, row) {
  if (phase.traceRow) phase.body.insertBefore(row, phase.traceRow);
  else phase.body.append(row);
}
function diagnosticTrace(phase, name, payload) {
  phase.traceEvents ||= [];
  phase.traceEvents.push({ name, payload });
  if (!phase.traceRow) {
    phase.traceRow = el('details', undefined, 'step trace-step');
    phase.traceRow.append(el('summary', '原始记录'));
    phase.traceText = el('pre');
    phase.traceRow.append(phase.traceText); phase.body.append(phase.traceRow);
    phase.traceRow.ontoggle = () => {
      if (phase.traceRow.open) phase.traceText.textContent = JSON.stringify(phase.traceEvents, null, 2);
    };
  }
  if (phase.traceRow.open) phase.traceRow.ontoggle();
}
const diagnosticStatus = { failed: '未完成', partial: '部分完成', cancelled: '已取消', ended: '已结束' };
// Match desktop auto-progress: summarize only recognized receipts, never result prose.
function dispatchHint(name, raw) {
  const direct = name === 'conversation_send_batch';
  if (!direct && name !== 'project_work_dispatch' && name !== 'project_work_link') return;
  if (typeof raw !== 'string' || raw.length > 220000) return;
  let receipt;
  try { receipt = JSON.parse(raw); } catch { return; }
  if (!receipt || typeof receipt !== 'object') return;
  if (!direct && !('results' in receipt) && !('notAttempted' in receipt)) {
    if (receipt.state === 'receipt_pending') return '回执待核';
    if (receipt.state === 'prepared' && !receipt.taskId) return '已准备未派发';
  }
  const { results, notAttempted } = receipt;
  if (name === 'project_work_link' || !Array.isArray(results) || !results.length || !Array.isArray(notAttempted)) return;
  const size = results.length + notAttempted.length;
  if (size < 2 || size > 12) return;
  const ids = results.map(row => direct ? row?.id : row?.step).concat(notAttempted);
  if (ids.some(id => typeof id !== 'string' || !id.trim()) || new Set(ids).size !== size) return;
  let sent = 0, pending = 0, prepared = 0, idle = 0, busy = 0, prior = 0;
  for (const { state, taskId } of results) {
    const hasTask = typeof taskId === 'string' && taskId.trim();
    if (state === (direct ? 'accepted' : 'dispatched') && hasTask) sent++;
    else if (state === 'receipt_pending') pending++;
    else if (!direct && state === 'prepared' && !taskId) prepared++;
    else if (state === 'not_started') idle++;
    else if (direct && state === 'busy') busy++;
    else if (!direct && hasTask && ['accepted', 'revise', 'blocked'].includes(state)) prior++;
    else if (!direct && ['handoff_selection_required', 'handoff_capacity_exceeded'].includes(state)) idle++;
    else return;
  }
  const parts = [`已派发 ${sent}`, `回执待核 ${pending}`, `未尝试 ${notAttempted.length}`];
  if (prepared) parts.push(`已准备未派发 ${prepared}`);
  if (idle) parts.push(`未启动 ${idle}`);
  if (busy) parts.push(`忙碌 ${busy}`);
  if (prior) parts.push(`已有决定 ${prior}`);
  return parts.join(' · ');
}
function diagnosticCall(phase, name, payload, forLaunch, materializing, rowKey) {
  const child = !forLaunch && name.startsWith('subagent:');
  const started = name === 'agent:tool-started' || name === 'subagent:started';
  const completed = name === 'agent:tool-completed' || name === 'subagent:done';
  const output = name === 'agent:tool-output' || name === 'agent:tool-output-chunk';
  const id = child ? payload.subagentId : payload.toolCallId;
  // Do not guess which concurrent call an unlabelled completion belongs to.
  const key = rowKey ?? (typeof id === 'string' && id ? `${child ? 'agent' : 'tool'}:${id}`
    : output ? 'unassigned-output' : Symbol(name));
  phase.callRows ||= new Map();
  let call = phase.callRows.get(key);
  if (!call) {
    const row = el('details', undefined, 'step tool-step');
    const summary = el('summary'), title = el('span', '', 'step-title');
    const hint = el('span', '', 'step-hint'), status = el('span', '', 'step-status');
    summary.append(title, hint, status);
    const body = el('div', undefined, 'step-content');
    row.append(summary, body); appendDiagnosticRow(phase, row);
    call = { row, title, hint, status, body, events: [] }; phase.callRows.set(key, call);
    row.ontoggle = () => { if (row.open) renderDiagnosticCall(call); };
  }
  const firstStart = started && !call.start;
  if (started) call.start = payload;
  if (completed && (payload.cancelled === true || call.result?.cancelled !== true)) call.result = payload;
  if (output) {
    phase.outputs ||= new Map();
    const outputKey = typeof id === 'string' ? id : '';
    if (!call.output) { call.output = el('pre', '', 'tool-output'); phase.outputs.set(outputKey, call.output); }
    const value = payload.chunk ?? payload.text ?? payload.output ?? '';
    const chunk = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
    if (call.output.firstChild) call.output.firstChild.appendData(chunk);
    else call.output.append(document.createTextNode(chunk));
  } else call.events.push({ name, payload });
  const info = call.start || call.result || payload;
  call.title.textContent = child ? String(info.task || info.title || '子任务')
    : toolDisplayName(info, 'zh');
  const commandDescription = (info.name || info.toolName) === 'bash' && typeof info.rawInput?.description === 'string'
    ? info.rawInput.description.trim() : '';
  const result = call.result;
  const outcome = diagnosticState(result);
  const receipt = !child && outcome === 'ended' && dispatchHint(info.name || info.toolName, result.rawOutput);
  const context = receipt || commandDescription || info.displayDetail || info.locations?.[0]?.path || info.rawInput?.path || info.rawInput?.command || '';
  const usage = child ? call.result?.usage : undefined;
  const hasUsage = usage && Number.isFinite(usage.requests) && usage.requests > 0;
  const estimate = usage?.estimatedRequests > 0 ? '≈' : '';
  call.hint.textContent = hasUsage ? `${usage.requests} 次 · ↑${estimate}${usage.input} ↓${usage.output} · ${(usage.elapsedMs / 1000).toFixed(1)} s`
    : typeof context === 'string' ? context.replace(/\s+/g, ' ').trim() : '';
  call.hint.title = hasUsage ? `模型请求 · 输入／输出 token · 耗时；提供商报告的缓存输入：${usage.cached}${estimate ? '（输入含估算）' : ''}` : call.hint.textContent;
  const digestChanged = call.outcome !== outcome || firstStart;
  call.outcome = outcome;
  call.row.dataset.state = outcome === 'pending' || outcome === 'cancelled' ? outcome : outcome === 'ended' ? 'done' : 'incomplete';
  call.status.textContent = diagnosticStatus[outcome] || '';
  if (call.row.open) renderDiagnosticCall(call);
  if (!materializing && digestChanged) refreshDiagnosticDigest(phase);
}
function setDiagnosticText(node, value) {
  if (node.textContent !== value) node.textContent = value;
}
function renderDiagnosticCall(call) {
  // Build the inner structure once; live output must not reset scroll or focus.
  if (!call.source) {
    call.inputSection = el('section'); call.inputText = el('pre');
    call.inputSection.append(el('p', '参数', 'step-caption'), call.inputText);
    call.outputSection = el('section'); call.outputSection.append(el('p', '输出', 'step-caption'));
    call.resultSection = el('section'); call.resultText = el('pre');
    call.resultSection.append(el('p', '结果', 'step-caption'), call.resultText);
    call.source = el('details', undefined, 'step-source'); call.sourceText = el('pre');
    call.source.append(el('summary', '原始记录'), call.sourceText);
    call.source.ontoggle = () => { if (call.source.open) setDiagnosticText(call.sourceText, JSON.stringify(call.events, null, 2)); };
    call.body.append(call.inputSection, call.outputSection, call.resultSection, call.source);
  }
  // Mobile replay replaces long diagnostic payloads with a labelled text
  // preview. Show that preview here as well as in the original record; never
  // imply the truncated payload is the complete arguments or result.
  const inputPreview = call.start?.rawInput === undefined && call.start?.detailsOmitted === true && typeof call.start.text === 'string';
  const input = inputPreview ? call.start.text : call.start?.rawInput;
  const fullResult = call.result?.rawOutput ?? call.result?.result ?? call.result?.output ?? call.result?.error;
  const resultPreview = fullResult === undefined && call.result?.detailsOmitted === true && typeof call.result.text === 'string';
  const result = resultPreview ? call.result.text : fullResult;
  const format = value => typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  setDiagnosticText(call.inputSection.children[0], inputPreview ? '调用信息 · 精简预览' : '参数');
  setDiagnosticText(call.resultSection.children[0], resultPreview ? '结果 · 精简预览' : '结果');
  call.inputSection.hidden = input === undefined; setDiagnosticText(call.inputText, input === undefined ? '' : format(input));
  call.outputSection.hidden = !call.output;
  if (call.output && call.output.parentNode !== call.outputSection) call.outputSection.append(call.output);
  const resultText = result === undefined ? '' : format(result);
  // Identical streamed and final output is one reading surface, not two copies.
  call.resultSection.hidden = result === undefined || resultText === call.output?.textContent;
  setDiagnosticText(call.resultText, resultText);
  call.source.hidden = !call.events.length;
  if (call.source.open) call.source.ontoggle();
}

function flushDiagnostics(phase, refresh = true) {
  if (!phase.pending.length) return;
  for (const item of phase.pending.splice(0)) diagnostic(item.name, item.payload, phase, item.forLaunch, item.rowKey);
  if (refresh) refreshDiagnosticDigest(phase);
}
function diagnostic(name, payload, targetPhase = null, forLaunch = null, rowKey) {
  const materializing = !!targetPhase;
  const summaryEvent = name === 'agent:thinking-chunk' || name === 'agent:thinking';
  const outputEvent = name === 'agent:tool-output' || name === 'agent:tool-output-chunk';
  const toolId = typeof payload.toolCallId === 'string' ? payload.toolCallId : '';
  const toolOwner = forLaunch || toolSteps.get(toolId) || diagnosticOwners.get('tool:'+toolId);
  const childFinished = name === 'subagent:done';
  const agentId = !forLaunch && payload.subagentId;
  let run;
  if (!materializing && agentId && (name === 'subagent:started' || childFinished)) {
    run = childLaunch(subagentLaunchOwners, agentId, name, toolId);
    if (!run) return; // Duplicate start or a completion outside the visible history.
  }
  if (!materializing && !forLaunch && childFinished && payload.cancelled === true && toolId) {
    const owner = agentId ? run.launch : toolOwner;
    if (owner) diagnostic(name, payload, null, owner);
    if (!agentId) return;
  }
  const toolFinished = forLaunch || name === 'agent:tool-completed';
  const childId = toolId.includes('-tool-') ? toolId.slice(0, toolId.lastIndexOf('-tool-')) : '';
  const child = childId ? (agentSteps.get(childId) || diagnosticOwners.get('agent:'+childId)) : null;
  const linked = targetPhase || run?.phase || ((toolFinished || outputEvent) && toolOwner) || child;
  // A late result belongs to its original phase, not the current reply summary.
  if (!materializing && !linked && details?.replyAnchor && (!summaryEvent || details.replyAnchor !== reply?.el)) sealDetails();
  if (!details && !linked) {
    const box = el('details', undefined, 'detail'), summary = el('summary', '正在处理'), body = el('div', undefined, 'detail-body');
    const replyAnchor = summaryEvent && reply?.el?.parentNode === $('messages') ? reply.el : null;
    box.append(summary, body);
    if (replyAnchor) $('messages').insertBefore(box, replyAnchor); else $('messages').append(box);
    if (conversationHistory && !streamReady) {
      if (!replyAnchor) pendingDiagnostics.push(box);
      const index = replayTail.indexOf(replyAnchor);
      if (index < 0) replayTail.push(box);
      else replayTail.splice(index, 0, box);
    }
    details = { box, summary, body, replyAnchor, done: !activity, outcome: turnOutcome, pending: [], sealed: false, tools: new Map(), agents: new Set() }; phases.add(details); box._recordPhase = details; phaseLabel(details);
    const created = details;
    box.ontoggle = () => {
      recordsDirty = true;
      if (!box.open) return;
      flushDiagnostics(created, false);
      refreshDiagnosticDigest(created);
    };
  }
  const phase = linked || details;
  // Track lifecycle even while the disclosure is collapsed. Materializing its
  // queued details later must not restart tools or overwrite current progress.
  if (!materializing) {
    if (!forLaunch && toolId && (name === 'agent:tool-started' || toolFinished || outputEvent)) diagnosticOwners.set('tool:'+toolId,phase);
    if (activityEventTime && (!phase.lastWorkAt || activityEventTime.iso > phase.lastWorkAt.iso)) phase.lastWorkAt = activityEventTime;
    if (name === 'agent:tool-started' && toolId) {
      phase.tools.set(toolId, payload); toolSteps.set(toolId, phase);
      // A background child can start even after its batch tool has returned.
      if (payload.name === 'spawn_agent' && (payload.batchLaunch === true || Array.isArray(payload.rawInput?.tasks)))
        (phase.batchLaunches ??= new Set()).add(toolId);
      else phase.batchLaunches?.delete(toolId);
    }
    if (toolFinished && toolId) {
      phase.tools.delete(toolId);
      if (toolSteps.get(toolId) === phase) toolSteps.delete(toolId);
    }
    if (run) {
      if (!childFinished) {
        run.phase = phase;
        run.launch = toolOwner?.batchLaunches?.has(toolId) ? null : toolOwner;
        // Keep the row identity even if both events are buffered until expansion.
        if (diagnosticOwners.has('agent:'+agentId)) run.rowKey = Symbol(agentId);
        diagnosticOwners.set('agent:'+agentId, phase);
        phase.agents.add(run.rowKey ?? agentId);
      } else phase.agents.delete(run.rowKey ?? agentId);
      rowKey = run.rowKey;
      const latest = subagentLaunchOwners.get(agentId)?.at(-1);
      if (latest) agentSteps.set(agentId, latest.phase);
      else agentSteps.delete(agentId);
    }
    if (phase === details && ['agent:tool-started', 'agent:thinking', 'agent:thinking-chunk', 'subagent:started'].includes(name)) { requestPhase = ''; replayRequestPhase = null; responseStreaming = false; }
    phaseLabel(phase); refreshProgress();
  }
  // The native toggle event is asynchronous. Drain earlier chunks before any
  // live event that observes open=true, even if ontoggle has not run yet.
  if (!materializing && phase.box.open) flushDiagnostics(phase);
  if (!materializing && !phase.box.open) {
    phase.pending.push({ name, payload, forLaunch, rowKey });
    return;
  }
  if (name === 'agent:thinking-chunk' || name === 'agent:thinking') {
    if (!phase.thinking) {
      const disclosure = el('details', undefined, 'step thinking-step');
      const summary = el('summary'), body = el('div', '', 'thinking-text');
      phase.thinking = body; phase.thinkingSummary = summary; body._source = '';
      disclosure.append(summary, body); appendDiagnosticRow(phase, disclosure);
      disclosure.ontoggle = () => { if (disclosure.open) renderThinkingContent(body, body._source); };
    }
    phase.thinking._source += payload.text || payload.thinking || payload.chunk || '';
    phase.thinkingSummary.textContent = '思路 · ' + thinkingPreview(phase.thinking._source);
    if (phase.thinking.parentNode.open) renderThinkingContent(phase.thinking, phase.thinking._source);
    else phase.thinking.textContent = phase.thinking._source;
    return;
  }
  // Late parallel results do not end the model's current thinking segment.
  if (name === 'agent:tool-started' || name === 'subagent:started') phase.thinking = null;
  if (outputEvent || ['agent:tool-started', 'agent:tool-completed', 'subagent:started', 'subagent:done'].includes(name)) {
    diagnosticCall(phase, name, payload, forLaunch, materializing, rowKey);
    return;
  }
  // Batch bookkeeping and unknown extension events remain inspectable without
  // competing with actual operations in the primary detail list.
  diagnosticTrace(phase, name, payload);
}
function renderTodo(payload, owner) {
  if (owner && todo?.dataset.planOwner !== owner) todo = null;
  recordsDirty = true;
  const items = (Array.isArray(payload.todos) ? payload.todos : []).filter(t => t && typeof t.title === 'string');
  if (!items.length) {
    if (todo?.dataset.planOwner) conversationHistory?.detachPlan(todo);
    todo?.remove(); todo = null; return;
  }
  if (!todo) {
    // Match the desktop's content boundary: subsequent activity belongs below
    // the new plan. Later task updates keep both the plan and activity in place.
    finishReply(); liveSegment = false;
    sealDetails();
    todo = el('details', undefined, 'plan'); todo.open = true;
    if (owner && conversationHistory?.attachPlan(owner, todo)) todo.dataset.planOwner = owner;
    else $('messages').append(todo);
  }
  const summary = el('summary', `任务进度 · ${items.filter(t => t.status === 'done').length}/${items.length}`);
  const list = el('ul'); for (const item of items) { const li = el('li', item.title); li.dataset.state = item.status; list.append(li); }
  const plan = todo;
  // Native summary activation (including keyboard clicks) records user intent;
  // automatic completion may collapse and reopen only an untouched plan.
  summary.onclick = () => { plan.dataset.userToggled = 'true'; };
  todo.replaceChildren(summary, list);
  if (!todo.dataset.userToggled) todo.open = !items.every(t => t.status === 'done');
}
// Quota belongs to the selected host/session. Never persist it in the PWA.
let quotaView = null;
function clearQuota() {
  clearTimeout(quotaView?.timer);
  if (quotaView?.panel?.isConnected && $('modal').open) $('modal').close();
  quotaView = null;
  $('codex-quota').hidden = true;
  $('codex-quota').textContent = '';
}
function quotaPeriod(seconds, short) {
  const [n, unit, name] = [[86400,'d','天'],[3600,'h','小时'],[60,'m','分钟'],[1,'s','秒']].find(([n]) => seconds % n === 0);
  return `${seconds/n}${short ? unit : ' ' + name}`;
}
function paintQuota(view) {
  const chip = $('codex-quota'), data = Date.now() < view.expires ? view.data : null;
  const rows = data?.windows || [];
  const credits = data?.credits === 'unlimited' ? '不限' : data?.credits;
  chip.hidden = false;
  chip.textContent = rows.map(w => `${quotaPeriod(w.seconds,true)} ${w.remaining}%`).join(' · ') ||
    (credits != null ? `${credits} Credits` : view.busy ? '额度 …' : '额度 —');
  chip.setAttribute('aria-label', `${view.label} 剩余额度 ${chip.textContent}，查看详情`);
  chip.classList.toggle('low', rows.some(w => w.remaining <= 10));
  const panel = view.panel;
  if (!panel?.isConnected) return;
  panel.replaceChildren();
  if (!data?.is_available) panel.append(el('p',view.busy ? '正在读取额度…' : `暂时无法获取 ${view.label} 额度，请检查网络或稍后刷新。`,'picker-note'));
  for (const w of rows) {
    const section = el('section'), line = el('div',quotaPeriod(w.seconds,false));
    line.append(el('strong',`${w.remaining}%`));
    const bar = el('div',undefined,'quota-meter'), fill = el('i');
    fill.style.width = `${w.remaining}%`; bar.append(fill); section.append(line,bar);
    if (w.remaining <= 10) section.className = 'low';
    if (w.resetAt) section.append(el('small',new Date(w.resetAt).toLocaleString('zh-CN',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'})+' 重置'));
    panel.append(section);
  }
  if (credits != null) {
    const row = el('div','额外 Credits'); row.append(el('b',credits)); panel.append(row);
  }
  const footer = el('footer');
  const refresh = button(view.busy ? '刷新中…' : '刷新额度',()=>readQuota(view,true),'text-button');
  refresh.disabled = view.busy;
  footer.append(el('small',data?.updatedAt ? new Date(data.updatedAt).toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit'})+' 更新' : ''),refresh);
  panel.append(footer);
}
function quotaProvider() {
  if (modelInfo.provider === 'codex' && capabilities.codexQuota === true) return 'codex';
  if (modelInfo.provider === 'antigravity' && capabilities.antigravityQuota === true) return 'antigravity';
}
async function readQuota(view, refresh = false) {
  const current = () => view === quotaView && view.g === generation && view.sid === session && view.did === device && view.provider === quotaProvider();
  if (!current() || view.busy) return;
  clearTimeout(view.timer); view.busy = true; view.data = null; paintQuota(view);
  const started = Date.now();
  try {
    const data = await rpc(`${view.provider}-quota`,{session:view.sid,refresh},view.did);
    if (current() && data?.is_available && Array.isArray(data.windows)) {
      // Host timestamps need not match the phone clock. Don't renew a replayed snapshot.
      const hostTime = Math.max(data.updatedAt ?? 0, data.servedAt ?? 0);
      if (hostTime) view.offset = Math.min(view.offset ?? Infinity, started-hostTime);
      const offset = view.offset ?? 0;
      view.expires = Math.min((data.updatedAt ?? started-offset)+300000,
        ...data.windows.map(w => w.resetAt ?? Infinity)) + offset;
      if (view.expires > Date.now()) view.data = data;
    }
  } catch { /* Offline and older hosts must not interrupt the conversation. */ }
  if (!current()) return;
  view.busy = false; paintQuota(view);
  const retry = () => { if (!document.hidden) void readQuota(view); };
  const delay = view.data ? Math.max(0,view.expires-Date.now()) : 60000;
  view.timer = setTimeout(()=>{
    if (!current()) return;
    view.data = null; paintQuota(view);
    // Throttle requests, not expiry of the chip and open panel.
    if (delay < 15000) view.timer = setTimeout(retry,15000-delay);
    else retry();
  },delay);
}
function syncQuota() {
  const provider = quotaProvider();
  if (!provider || !session || !device) return clearQuota();
  const model = provider === 'antigravity' ? modelInfo.model : undefined;
  if (quotaView?.g === generation && quotaView.sid === session && quotaView.did === device && quotaView.provider === provider && quotaView.model === model) return;
  clearQuota();
  quotaView = {g:generation,sid:session,did:device,provider,model,label:provider === 'codex' ? 'Codex' : 'Antigravity'};
  void readQuota(quotaView);
}
$('codex-quota').onclick = () => {
  if (!quotaView) return;
  quotaView.panel = el('div',undefined,'quota-panel');
  modal(`${quotaView.label} 剩余额度`,[quotaView.panel],()=>$('codex-quota').focus());
  paintQuota(quotaView);
};
document.addEventListener('visibilitychange',()=>{ if (!document.hidden && quotaView) void readQuota(quotaView); });

let usagePanel = null;
function renderUsage(p) {
  usage = p;
  const chip = $('usage');
  if (!p) {
    if (usagePanel?.isConnected && $('modal').open) $('modal').close();
    usagePanel = null;
    chip.textContent = ''; chip.setAttribute('aria-label','');
    delete chip.dataset.compact; delete chip.dataset.level;
    chip.style.setProperty('--used','');
    return;
  }
  const m = usageMetrics(p, modelInfo.contextWindow), pct = m.contextPercent;
  const level = pct === null ? 'unknown' : pct >= 90 ? 'hot' : pct >= 75 ? 'warn' : 'normal';
  const approx = m.contextEstimated ? '≈' : '';
  const bits = [`${(m.total / 1000).toFixed(1)}k tokens`];
  if (!m.cacheReported) bits.push('缓存未提供');
  else if (m.hasCache) bits.push(`缓存 ${m.cachePercent}%`);
  if (pct !== null) bits.push(`上下文 ${approx}${pct}%`);
  const summary = bits.join(' · ');
  chip.dataset.level = level;
  chip.dataset.compact = pct === null ? bits[0] : `上下文 ${approx}${pct}%`;
  chip.style.setProperty('--used', `${Math.min(pct ?? 0,100)}%`);
  chip.setAttribute('aria-label', `${summary}，查看用量详情`);
  chip.replaceChildren(el('span',summary,'usage-summary'));
  if (!usagePanel?.isConnected || !$('modal').open) return;
  const num = n => n.toLocaleString('zh-CN');
  const rows = [];
  function row(label, value, percent, detail, tone = 'normal') {
    const line = el('div',label);
    line.append(el('strong',value));
    if (percent == null) { rows.push(line); return; }
    const section = el('section'), bar = el('div',undefined,'quota-meter'), fill = el('i');
    section.dataset.level = tone;
    fill.style.width = `${Math.min(percent,100)}%`;
    bar.append(fill); section.append(line,bar,el('small',detail)); rows.push(section);
  }
  if (pct !== null) row('上下文',`${approx}${pct}%`,pct,`${approx}${num(m.contextTokens)} / ${num(modelInfo.contextWindow)} tokens`,level);
  else row('上下文',m.contextTokens === null ? '未提供' : `${approx}${num(m.contextTokens)} tokens`);
  if (!m.cacheReported) row('缓存命中率','未提供');
  else if (m.hasCache) row('缓存命中率',`${m.cachePercent}%`,m.cachePercent,`命中 ${num(m.cacheHit)} · 未命中 ${num(m.cacheMiss)}`);
  row('输入',num(m.input)); row('输出',num(m.output)); row('总计',`${num(m.total)} tokens`);
  usagePanel.replaceChildren(...rows);
}
$('usage').onclick = () => {
  if (!usage) return;
  usagePanel = el('div',undefined,'quota-panel usage-panel');
  modal('用量详情',[usagePanel],()=>{ if (usage) $('usage').focus(); });
  renderUsage(usage);
};
function renderImage(target, img, g, sid, did) {
  const mimeAllowed = /^image\/(png|jpeg|jpg|gif|webp)$/i;
  const inline = !img?.id && mimeAllowed.test(img?.mimeType) && typeof img.data === 'string'
    && img.data.length <= 8 * 1024 * 1024 && /^[A-Za-z0-9+/]+={0,2}$/.test(img.data);
  if (!inline && !(typeof img?.id === 'string' && /^[a-z0-9_]+$/.test(img.id))) return;
  const isCurrent = () => g === generation && target.isConnected && b.isConnected;
  const b = button('查看图片', async () => {
    try {
      if (!isCurrent()) return;
      const result = inline ? img : await rpc('image', { session: sid, id: img.id }, did);
      if (!isCurrent() || !mimeAllowed.test(result.mimeType)) return;
      const i = el('img'); i.alt = '对话附件'; i.src = `data:${result.mimeType};base64,${result.data}`;
      await i.decode();
      if (isCurrent()) b.replaceWith(i);
    } catch (error) {
      // A switched or replayed message no longer owns the notice area.
      if (isCurrent()) throw error;
    }
  }, 'text-button'); target.append(b);
}
function applyRequestPhase(phase) {
  requestPhase = phase === 'clear' ? '' : phase;
  if (requestPhase) responseStreaming = false;
}
function frame(data) {
  if (data.meta?.name === 'hub:task-sync' || data.meta?.name === 'agent:task-update') {
    if (data.meta.source && data.meta.source !== session) return;
    if (data.meta.name === 'hub:task-sync') {
      if (taskListBinding?.epoch !== data.payload.epoch) taskListBinding = null;
      if (liveTaskList?.valid()) liveTaskList.report.sync(data.payload);
    } else if (liveTaskList?.valid()) liveTaskList.report.update(data.payload);
    return;
  }
  const order = globalThis.AsHubConversationPresentation.consumeResponse(responseWatermarks, data.meta, data.payload ?? {});
  if (order === 'duplicate' || order === 'empty') return;
  activityEventTime = activityTimestamp(data.meta);
  const name = data.meta?.name, p = data.payload || {}, near = nearBottom();
  globalThis.AsHubConversationPresentation.observeCompaction($('messages'), name, p);
  const lifecycle = turnLifecycle(name, turnOutcome);
  // Historical terminals can belong to earlier turns, not the live Stop.
  if (streamReady && lifecycle && !lifecycle.started) settleStop();
  if (name === 'hub:conversation-history') { receiveConversationHistory(p); return; }
  if (name === 'hub:history-window') {
    if (pagedHistory || $('messages').querySelector('.history-window')) return;
    const banner = el('div', undefined, 'history-window');
    banner.hidden = awaitingHistory;
    banner.append(el('span', p.hasEarlier ? '显示最近 12 轮对话' : '处理记录为精简预览'));
    banner.append(button('查看完整历史与处理记录', () => {
      if (!pagedHistory && !awaitingHistory) { fullHistory = true; connectStream(); }
    }, 'text-button'));
    $('messages').append(banner); return;
  }
  if (name === 'hub:branch-switched') {
    // Rewind/branch changes rebuild history on the existing live stream.
    // Keep historical busy events from enabling actions between render batches.
    // A persisted reset can follow this replay's preview notice. Preserve
    // its full-history action, but never carry one across a live branch change.
    const preview = !streamReady && $('messages').querySelector('.history-window');
    beginSync('syncing', !streamReady); resetMessages({ preserveHistory: true });
    if (preview) $('messages').append(preview);
    renderConnectionStatus(); return;
  }
  if (name === 'hub:replay-done') {
    replayTail.length = 0;
    pendingDiagnostics.length = 0;
    // A compaction rebuild can close the rendered turn while it is still
    // running. Older servers omit activity; keep the reconstructed state then.
    const phase = replayRequestPhase;
    replayRequestPhase = null;
    // An idle replay may omit processing-done. Seal the tail before clearing
    // its question, even when processing-start was missing as well.
    if (p.activity === false) {
      finishReply(!turnOutcome);
      turnQuestion = '';
    }
    if (typeof p.activity === 'boolean' && p.activity !== activity) setActivity(p.activity);
    if (activity && phase !== null) applyRequestPhase(phase);
    finishHistoryReplay();
    finishSync();
    if (!activity) settleStop();
    scheduleQueue(); refreshProgress(true); controls(); return;
  }
  if (name === 'hub:compaction-gap') {
    if (p.query) beginQuery(p);
    else sealDetails(); // Even an unbound reply ends the diagnostic group.
    const anchorId = p.query ? p.userId : p.replyId;
    if (anchorId) conversationHistory?.attachDiagnostics(anchorId, p.query ? replayTail : pendingDiagnostics);
    replayTail.length = 0;
    pendingDiagnostics.length = 0;
  } else if (name === 'agent:query' || name === 'agent:response-chunk' || name === 'agent:response-segment' || lifecycle) {
    if (name === 'agent:query') replayTail.length = 0;
    pendingDiagnostics.length = 0;
  }
  if (name === 'agent:query') {
    if (streamReady) scheduleQueue();
    beginQuery(p);
    const article = el('article', (p.query || '') + (p.previewOnly ? '…' : ''), 'message user'); $('messages').append(article);
    for (const img of p.images || []) renderImage(article, img, generation, session, device);
  } else if (name === 'agent:response-chunk') { chunk(globalThis.AsHubConversationPresentation.responseText(p), p.delivery); liveSegment = true; }
  else if (name === 'agent:response-segment') { if (order === 'new' || !liveSegment) chunk(p.text || '', p.delivery); liveSegment = false; }
  // Hub segments are authoritative: a mid-turn replay flush may precede response-done,
  // while the remaining segment follows it. The full response would duplicate that tail.
  else if (name === 'agent:response-done') renderReply();
  else if (lifecycle?.started) { turnOutcome = lifecycle.outcome; setActivity(true); }
  else if (name === 'agent:request-status') {
    if (!['sending', 'waiting', 'retrying', 'clear'].includes(p.phase)) return;
    // The reconstructed activity can be idle until replay-done. Hold the
    // latest status (including clear) without publishing it against history.
    if (syncPhase === 'syncing' || (syncPhase === 'reconnecting' && source)) {
      replayRequestPhase = p.phase;
      return;
    }
    if (!activity) return;
    applyRequestPhase(p.phase);
  }
  else if (name === 'agent:processing-done' || name === 'agent:cancelled') {
    const stopped = name === 'agent:cancelled' && reply?.text.trim() ? reply.el : null;
    finishReply(lifecycle.outcome === 'done');
    // Only the partial reply being closed owns this label, not earlier prose
    // or the next response. Append after the final Markdown render.
    if (stopped) stopped.append(el('span', '已停止', 'reply-stopped'));
    // Normal completion does not resolve background approvals. Their own
    // resolved/cleanup/expiry events remain authoritative; cancel stops all.
    turnOutcome = lifecycle.outcome === 'done' ? '' : lifecycle.outcome;
    if (name === 'agent:cancelled') { for (const card of permissions.values()) card.remove(); permissions.clear(); }
    setActivity(false); refreshProgress(true);
  }
  else if (name === 'agent:error') {
    finishReply(); turnOutcome = lifecycle.outcome; setActivity(false);
    const e = el('p', '回复中断：' + (p.message || p.error || '请在电脑端检查'), 'message interruption');
    $('messages').append(e);
    if (conversationHistory && !streamReady) replayTail.push(e);
  }
  else if (name === 'agent:tool-started') { finishReply(); liveSegment = false; diagnostic(name, p); }
  else if (name === 'agent:queued' || name === 'agent:queued-done' || name === 'agent:queue-updated') { if (streamReady) scheduleQueue(); if (name === 'agent:queued' && !capabilities.queue) notice('消息已进入本地队列'); }
  else if (name === 'permission:request' && p.pending !== false && p.expiresAt > Date.now()) {
    if (permissions.has(p.requestId)) return;
    const card = el('section', undefined, 'permission'), sid = session, did = device, g = generation;
    card.append(el('strong', p.title || '需要你的确认'));
    if (p.filePath || p.path) card.append(el('p', p.filePath || p.path, 'permission-path'));
    if (p.description) card.append(el('p', p.description));
    appendApprovalPreview(card, p.items);
    const diagnostic = el('details', undefined, 'permission-detail'); diagnostic.append(el('summary', '操作详情'), el('pre', JSON.stringify(p, null, 2))); card.append(diagnostic);
    const persistent = p.scope === 'site' || p.scope === 'daily7';
    const desktopOnly = persistent || p.requiresDesktop === true;
    if (desktopOnly) {
      const reason = p.scope === 'site' ? '访问整个站点需要在电脑端确认'
        : p.scope === 'daily7' ? '连续 7 天的授权需要在电脑端确认'
        : p.acpExtendedOption === null ? '代理仅提供拒绝选项，本次请求仅可拒绝'
        : '此操作缺少明确的单次授权选项，需要在电脑端确认';
      card.append(el('p', reason));
    }
    const choices = desktopOnly ? [['拒绝', 'denied']] : [['允许本次', 'approved'], ['拒绝', 'denied']];
    const account = authGeneration;
    const key = JSON.stringify([account, did, sid, p.requestId]);
    const sameConversation = () => account === authGeneration && did === device && sid === session;
    const actions = choices.map(([label, outcome]) => button(label, async () => {
      if (g !== generation || !card.isConnected || pendingDecisions.has(key)) return;
      // Timers can be suspended while a phone is in the background.
      if (p.expiresAt <= Date.now()) return expire();
      pendingDecisions.add(key); card.refreshDecision();
      try {
        let ack;
        try { ack = await rpc('permission', { session: sid, requestId: p.requestId, outcome }, did); }
        catch (error) {
          if (!sameConversation() || !permissions.has(p.requestId)) return;
          if (error.status !== 409 || error.message !== 'permission expired or already handled') throw error;
        }
        if (!sameConversation() || (!permissions.has(p.requestId) && !permissionRecords.has(p.requestId))) return;
        resolvePermission(p.requestId, ack?.outcome); refreshProgress(true);
      } finally {
        pendingDecisions.delete(key);
        if (sameConversation()) permissions.get(p.requestId)?.refreshDecision();
      }
    }, ''));
    card.refreshDecision = () => { for (const action of actions) action.disabled = pendingDecisions.has(key); };
    card.append(...actions); card.refreshDecision();
    permissions.set(p.requestId, card); $('messages').append(card);
    function expire() {
      if (g !== generation || permissions.get(p.requestId) !== card) return;
      if (card.isConnected) {
        card.replaceChildren(el('span', '此审批已到期'));
        permissionRecords.set(p.requestId, card);
      }
      permissions.delete(p.requestId); refreshProgress(true);
    }
    setTimeout(expire, Math.max(0, p.expiresAt - Date.now()));
  } else if (name === 'permission:resolved') resolvePermission(p.requestId, p.outcome);
  else if (name === 'permission:request-cleanup') { for (const card of permissions.values()) card.remove(); permissions.clear(); }
  else if (name === 'session:title') $('chat-title').textContent = p.title || '新对话';
  else if (name === 'agent:info') updateModelInfo(p);
  else if (name === 'agent:usage') renderUsage(p);
  // Child counters are not main-turn progress or cache usage (desktop parity).
  else if (name === 'subagent:usage') return;
  // Storage/restore warnings matter remotely too, but do not end the model turn.
  else if (name === 'ui:error') notice(p.message || '操作未完成，请在电脑端检查');
  else if (name === 'agent:todo') renderTodo(p, data.meta.planOwner);
  else if (name === 'hub:compaction-marker' || name === 'ui:info') {
    const presentation = globalThis.AsHubConversationPresentation, root = $('messages');
    const ts = presentation.activityTimestamp(data.meta)?.iso;
    const insert = node => {
      root.append(node);
      if (conversationHistory && !streamReady) { pendingDiagnostics.push(node); replayTail.push(node); }
    };
    if (name === 'hub:compaction-marker') presentation.appendCompaction(root, root, p, 'zh', p.compactedAt ?? ts, insert);
    else if (!presentation.applyCompactionNotice(root, root, p.message, 'zh', ts, insert)) {
      const job = presentation.backgroundJob?.(p.message, 'zh');
      if (job) insert(job);
    }
  }
  else if (name?.includes('tool-') || name?.startsWith('subagent:') || name === 'agent:thinking' || name === 'agent:thinking-chunk') diagnostic(name, p);
  refreshProgress(name?.startsWith('permission:')); scroll(near);
}
function resumeStream() {
  if (syncPhase === 'limited') return;
  connectStream({preserveWait: true, reconnecting: syncPhase === 'reconnecting'});
}
function connectStream({preserveWait = false, reconnecting = false} = {}) {
  closeSource({retainWait: preserveWait});
  if (!session || viewHidden() || !onlineDevice()) return;
  const g = generation, did = device, sid = session;
  const legacyFull = fullHistory && !pagedHistory;
  const url = new URL(`api/devices/${encodeURIComponent(did)}/events?session=${encodeURIComponent(sid)}&history=${legacyFull ? 'all' : 'recent&paged=1'}&viewer=${streamViewer}&attempt=${++streamAttempt}`, base);
  const s = new EventSource(url); source = s;
  const current = () => g === generation && device === did && session === sid && source === s && !viewHidden();
  beginSync(reconnecting ? 'reconnecting' : 'syncing', preserveWait);
  s.onopen = () => {
    if (!current()) return;
    if (!streamReady) beginSync('syncing', true);
    clearInterval(streamRenewal);
    streamRenewal = setInterval(() => {
      if (!current()) return;
      void fetch(url, {method:'POST', cache:'no-store', signal:AbortSignal.timeout(8000)}).then(async response => {
        await response.body?.cancel();
        if (current() && response.status === 405) { clearInterval(streamRenewal); streamRenewal = null; }
      }).catch(() => {});
    }, 15000);
  };
  s.addEventListener('reset', () => {
    if (!current()) return;
    clearFrameQueue(); beginSync('syncing', !streamReady); resetMessages({ preserveHistory: true });
  });
  s.onmessage = e => {
    if (!current()) return;
    try {
      const frame = JSON.parse(e.data);
      if (frame.meta?.name === 'hub:stream-limit') {
        closeSource(); syncPhase = 'limited'; renderConnectionStatus();
      } else enqueueFrame(frame);
    } catch { notice('部分内容暂时无法显示，请刷新对话'); }
  };
  s.onerror = () => {
    if (!current()) return;
    closeSource({retainWait: true}); beginSync('reconnecting', true);
    const wait = syncWait;
    reconnectTimer = setTimeout(() => {
      if (syncWait !== wait || !ownsSyncWait(wait) || source || viewHidden() || !onlineDevice()) return;
      reconnectTimer = null; connectStream({preserveWait: true, reconnecting: true});
    }, Math.min(2000 * 2 ** reconnectAttempt++, 15000));
  };
}
if ($('sync-retry')) $('sync-retry').onclick = () => {
  if (streamReady || viewHidden() || !onlineDevice() || (syncPhase !== 'limited' && (!ownsSyncWait(syncWait) || Date.now() - syncWait.started < SYNC_WAIT_MS))) return;
  // Do not call openSession: it resets history range and pending-send state.
  // Only replace the subscription; the current send receipt keeps its owner.
  saveDraft(); connectStream();
};
async function openSession(id, fromSidebar = false) {
  archiveHistory?.close();
  cancelSessionRestore();
  // The mobile drawer already points at this conversation. Only dismiss it
  // when the current subscription is open and its replay has finished.
  if (fromSidebar && mobileLayout.matches && session && id === session && streamReady &&
      source && source.readyState === EventSource.OPEN && !viewHidden() && onlineDevice()) {
    dismissMenu();
    return;
  }
  composerMedia?.cancel(); fullHistory = false; clearFrameQueue(); saveDraft(); closeSource(); generation++; globalThis.AsHubFilePreview?.close(); taskView++; $('modal').close(); session = id; queuedMessages = []; images = draftImages(); renderAttachments(); sending = false; pendingSend = null;
  restoreDraft(); rememberSession(id); syncChatTitle(); notice(); menu(false); resetMessages(); connectStream();
  if (fromSidebar && mobileLayout.matches) $('menu').focus({preventScroll:true});
  renderSessions();
  const pending = storage.get(key('pending')); if (pending) void checkPending(pending, generation, key('pending'));
}
async function waitRequest(requestId, target = device, signal) {
  for (let n = 0; n < 30; n++) {
    signal?.throwIfAborted();
    const r = await rpc('request-status', { requestId }, target, signal ? AbortSignal.any([signal, AbortSignal.timeout(30000)]) : undefined);
    signal?.throwIfAborted();
    if (r.state === 'done') return r.result;
    if (r.state === 'unknown') throw Error(r.error || '结果未知，请先在桌面确认');
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  signal?.throwIfAborted();
  throw Error('请求尚未完成，请刷新会话列表查看');
}
// Unconfirmed send updates must not hide an unresolved Stop error. A
// terminal receipt still needs to tell the user why the send was not confirmed.
function sendNotice(message, { terminal = false } = {}) {
  if (terminal || noticeSource !== 'stop') notice(message, 'send');
}
function newerPending(key, id) {
  try {
    const persisted = localStorage.getItem(key);
    return persisted && persisted !== id ? persisted : null;
  } catch { return null; }
}
async function checkPending(id, g, pendingKey) {
  // Foreground recovery can discover a send from another tab after replay.
  if (!sending) { sending = true; controls(); }
  const did = device, transfer = inFlightSends.get(pendingKey), check = {};
  pendingChecks.set(pendingKey, check);
  let settledHere = false;
  const poll = () => {
    if (g !== generation || pendingChecks.get(pendingKey) !== check) return;
    const current = storage.get(pendingKey);
    // Another tab can settle or replace a restored request. Follow the
    // persisted ID unless a local send already owns the next check.
    if (current === id || (current && !memoryStorage.has(pendingKey))) {
      void checkPending(current, g, pendingKey);
    } else if (!current) {
      pendingChecks.delete(pendingKey);
      sending = false;
      if (noticeSource === 'send') notice();
      controls();
    }
  };
  try {
    const r = await rpc('request-status', { requestId: id }, did); if (g !== generation || storage.get(pendingKey) !== id) return;
    if (newerPending(pendingKey, id)) {
      // Another tab owns the persisted request. Release only this tab's memory.
      for (const suffix of ['', ':draft', ':images']) memoryStorage.delete(pendingKey + suffix);
      pendingChecks.delete(pendingKey);
      sending = false;
      if (pendingSend?.id === id) pendingSend = null;
      pendingImageSends.delete(pendingKey);
      controls();
      sendNotice('另一页面正在确认发送，请在该页面查看结果。');
      return;
    }
    // An older nonterminal snapshot must not undo a newer confirmation. A done
    // receipt is definitive for this request and may still settle it out of order.
    if (pendingChecks.get(pendingKey) !== check && r.state !== 'done') return;
    // A missing snapshot taken before submit settles is not a rejection. It may
    // have raced upload/authorization, even if the submit response arrived first.
    if (r.state === 'missing' && (transfer?.id === id || inFlightSends.get(pendingKey)?.id === id)) {
      sendNotice('正在确认发送，请稍候');
      setTimeout(poll, 2500);
    } else if (r.state === 'missing' || r.state === 'unknown') {
      settledHere = true;
      sendNotice(r.error || '上次发送结果未确认，请先查看对话，再决定是否重发', {terminal: true});
      if (!$('query').value) {
        const restored = storage.get(pendingKey + ':draft') || '';
        $('query').value = restored;
        // Restoring an unconfirmed send is not a new edit in this tab.
        if (newerPending(key('draft'), restored)) memoryStorage.set(key('draft'), restored);
      }
      saveDraft(); pendingSend = null; storage.remove(pendingKey); storage.remove(pendingKey + ':draft');
    } else if (r.state === 'done') {
      const sent = pendingImageSends.get(pendingKey);
      let refs = []; try { refs = JSON.parse(storage.get(pendingKey + ':images') || '[]'); } catch {}
      if (!Array.isArray(refs)) refs = [];
      images = images.filter(img => sent?.id === id ? !sent.images.includes(img) : !refs.includes(img.id));
      renderAttachments(); settleDraftImages(refs); pendingImageSends.delete(pendingKey);
      storage.remove(pendingKey + ':images');
      if (pendingSend?.id === id && pendingSend.key === pendingKey) pendingSend = null;
      if ($('query').value === storage.get(pendingKey + ':draft')) {
        const draftKey = key('draft');
        const otherDraft = newerPending(draftKey, $('query').value);
        $('query').value = '';
        if (otherDraft) memoryStorage.set(draftKey, '');
        else saveDraft();
      }
      storage.remove(pendingKey); storage.remove(pendingKey + ':draft');
      if (noticeSource === 'send') notice();
    } else {
      sendNotice('消息已交给电脑处理');
      setTimeout(poll, 2500);
    }
  } catch (e) { if (g === generation && storage.get(pendingKey) === id && pendingChecks.get(pendingKey) === check) { sendNotice('无法确认发送状态，恢复连接后再检查'); setTimeout(poll, 15000); } }
  finally {
    const current = storage.get(pendingKey);
    if (pendingChecks.get(pendingKey) === check && !current) {
      // A remote removal has no local tombstone or terminal receipt.
      pendingChecks.delete(pendingKey);
      if (g === generation && !settledHere && noticeSource === 'send') notice();
    }
    if (g === generation && current && current !== id) poll();
    else if (g === generation && !newerPending(pendingKey, id)) {
      sending = !!current;
      if (!sending) { pendingImageSends.delete(pendingKey); storage.remove(pendingKey + ':images'); }
      controls();
    }
  }
}
// Only task-specific RPCs. Never send a command to the model or retry a mutation.
let taskListBinding, liveTaskList;
async function nativeTaskCommand(raw) {
  const args = raw.trim().slice(6).trim(), sid = session, g = generation, did = device;
  const valid = () => session === sid && g === generation && did === device;
  const list = !args || args === 'list';
  const change = /^(cancel|steer) /.test(args);
  if (images.length) return sendNotice('任务命令不支持附件');
  const binding = taskListBinding;
  if (!list && !binding?.valid()) return sendNotice('请先输入 /tasks 查看当前会话的任务');
  if (change && !window.confirm(`确认对当前会话的 ${args.split(' ')[1]} ${args.startsWith('cancel') ? '取消执行' : '发送补充指令'}？`)) return;
  if (!valid()) return;
  const payload = {session:sid, args, ...(!list && {epoch:binding.epoch}), ...(change && {confirm:true,requestId:crypto.randomUUID()})};
  const ticket = ++taskView;
  const report = list ? globalThis.AsHubConversationPresentation.taskReport(true) : null;
  liveTaskList = report ? {report, valid} : null;
  $('query').value = ''; saveDraft(); controls();
  try {
    const result = await rpc('native-tasks',payload);
    if (!valid() || ticket !== taskView) return;
    const text = el('div',result.message,'native-task-report');
    if (report) taskListBinding = report.mount(text,result) ? {valid, epoch:result.epoch} : null;
    modal('子代理任务',[text]);
    if (report) liveTaskList = {report, mounted:true, valid:()=>valid() && text.isConnected && $('modal').open};
  } catch (e) {
    if (liveTaskList?.report === report) liveTaskList = null;
    if (valid() && ticket === taskView) sendNotice(e.message + (change ? '；请用 /tasks 核对，不要重复提交' : ''));
  }
}
$('composer').onsubmit = async e => {
  e.preventDefault(); if (sendBlocked() || !streamReady || (!$('query').value.trim() && !images.length)) return;
  if (/^\/tasks(?:\s|$)/.test($('query').value.trim())) return nativeTaskCommand($('query').value);
  const requestId = crypto.randomUUID(), g = generation, k = key('pending'), query = $('query').value, submittedImages = [...images]; pendingSend = { id: requestId, key: k, images: submittedImages }; sending = true; storage.set(k, requestId); storage.set(k + ':draft', query); controls();
  const transfer = { id: requestId }; inFlightSends.set(k, transfer);
  pendingImageSends.set(k, { id: requestId, images: submittedImages }); storage.set(k + ':images', JSON.stringify(submittedImages.filter(img => img.id).map(img => img.id)));
  let sendError;
  try { await rpc('submit', { session, query, images: submittedImages.map(({ id, data, mimeType }) => id ? ({ id, mimeType }) : ({ data, mimeType })), requestId, ...(activity && capabilities.steering ? {delivery: deliveryMode} : {}) }); }
  catch (e) { sendError = e; }
  finally { if (inFlightSends.get(k) === transfer) inFlightSends.delete(k); }
  if (g !== generation || storage.get(k) !== requestId) return;
  if (sendError) sendNotice(sendError.message + '；正在确认发送状态');
  await checkPending(requestId, g, k);
};
$('stop').onclick = async () => {
  const account = user, epoch = authGeneration, did = device, sid = session, g = generation;
  const attempt = stopAttempt = {};
  const current = () => stopAttempt === attempt && account === user && epoch === authGeneration && did === device && sid === session && g === generation;
  try {
    await rpc('cancel', { session: sid });
    if (current()) settleStop();
  } catch (e) {
    if (current()) notice(e.message, 'stop');
  }
};
function renderAttachments() {
  const g = generation, host = $('attachments');
  host.replaceChildren(...images.map((img, i) => {
    const item = el('div', undefined, 'draft-image'), name = img.name || '图片';
    const preview = el('span', String(i + 1), 'draft-image-preview');
    preview.setAttribute('aria-hidden', 'true');
    // Draft bytes are already here. A reference alone is only shown by its
    // number; never ask the desktop for bytes just to display a draft chip.
    if (/^image\/(png|jpeg|jpg|gif|webp)$/i.test(img.mimeType) &&
        typeof img.data === 'string' && img.data && img.data.length <= 8 * 1024 * 1024 && /^[A-Za-z0-9+/]+={0,2}$/.test(img.data)) {
      const thumbnail = el('img'); thumbnail.alt = ''; thumbnail.decoding = 'async';
      thumbnail.onerror = () => thumbnail.remove();
      thumbnail.src = `data:${img.mimeType};base64,${img.data}`;
      preview.append(thumbnail);
    }
    const label = el('span', name, 'draft-image-name'); label.title = name;
    const remove = el('button', '×', 'draft-image-remove');
    remove.onclick = () => {
      if (g !== generation || !remove.isConnected || images[i] !== img) return;
      const hadFocus = document.activeElement === remove;
      images.splice(i, 1);
      if (img.id) storeImages(key('draft'), images);
      renderAttachments(); saveDraft();
      if (hadFocus) {
        const next = host.children[Math.min(i, images.length - 1)]?.querySelector('.draft-image-remove');
        (next || $('query')).focus({preventScroll:true});
        // Reveal the button (its outline is inset) without scrolling any ancestor.
        if (next && host.scrollWidth > host.clientWidth) {
          const left = host.getBoundingClientRect().left + host.clientLeft;
          const right = left + host.clientWidth, bounds = next.getBoundingClientRect();
          if (bounds.left < left) host.scrollLeft += Math.floor(bounds.left - left);
          else if (bounds.right > right) host.scrollLeft += Math.ceil(bounds.right - right);
        }
      }
    };
    remove.type = 'button';
    remove.setAttribute('aria-label', `移除图片 ${i + 1}：${name}`);
    item.append(preview, label, remove);
    return item;
  }));
}
$('image-input').onchange = async e => {
  const files = [...e.target.files];
  e.target.value = '';
  if (!files.length || !user || !device || !session) return;
  const epoch = authGeneration, draftKey = key('draft'), pendingKey = key('withdrawals');
  if (withdrawalInFlight(pendingKey)) { notice('撤回编辑中，请稍后再添加图片'); return; }
  saveDraft();
  const active = () => key('draft') === draftKey;
  const current = () => epoch === authGeneration && imageDrafts.has(draftKey);
  const warn = text => { if (current() && active()) notice(text); };
  for (const f of files) {
    if (!current()) return;
    if (draftImages(draftKey).length >= 4 || f.size > 3 * 1024 * 1024 || !/^image\/(png|jpeg|webp|gif)$/.test(f.type)) {
      warn('最多 4 张图片，每张不超过 3 MB');
      continue;
    }
    let data;
    try {
      data = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).split(',')[1]);
        reader.onerror = reject;
        reader.readAsDataURL(f);
      });
    } catch {
      warn('无法读取图片，请重新选择');
      continue;
    }
    // File reading can outlast a conversation switch. Keep the image in the
    // original draft, unless the account changed or the draft was deleted.
    if (!current()) return;
    if (withdrawalInFlight(pendingKey)) { warn('撤回编辑中，请稍后重新选择图片'); return; }
    const draft = draftImages(draftKey);
    if (draft.length >= 4) { warn('最多 4 张图片，每张不超过 3 MB'); continue; }
    const totalSize = draft.reduce((size, image) => size + (image.data?.length || 0), data.length);
    if (totalSize > 5 * 1024 * 1024) { warn('图片总大小超过限制'); continue; }
    draft.push({ data, mimeType: f.type, name: f.name });
    if (active()) renderAttachments();
  }
};
$('new-chat').onclick = async () => {
  cancelSessionRestore();
  const did = device, sid = session, epoch = authGeneration, g = generation, ticket = ++taskView;
  const sameContext = () => did === device && sid === session && epoch === authGeneration && g === generation;
  const current = () => sameContext() && ticket === taskView;
  try {
    const projects = await rpc('projects', {}, did);
    if (!current()) return;
    const dialog = $('modal'), status = el('p', '', 'picker-note');
    status.setAttribute('role', 'status'); status.hidden = true;
    const ownsPicker = () => sameContext() && taskView === pickerTicket && dialog.open;
    let busy = false, created;
    const choices = projects.map(project => {
      const requestId = crypto.randomUUID(), choice = el('button', project.name, 'choice');
      choice.type = 'button';
      choice.onclick = async () => {
        if (!ownsPicker() || busy || (created && created.choice !== choice)) return;
        busy = true;
        for (const button of choices) button.disabled = true;
        status.textContent = '正在确认新对话…'; status.hidden = false;
        try {
          if (!created) {
            await rpc('create', {project: project.id, requestId}, did);
            if (!ownsPicker()) return;
            const result = await waitRequest(requestId, did);
            if (!ownsPicker()) return;
            const id = result?.id || result?.instanceId;
            if (typeof id !== 'string' || !id) throw Error('无法确认新对话，请刷新会话列表');
            created = {id, choice};
          }
          // Keep this picker open while refreshing so dismissing it still cancels
          // navigation. A confirmed creation is never sent again on refresh retry.
          await refreshSessions(ownsPicker);
          if (ownsPicker()) await openSession(created.id);
        } catch (e) {
          if (ownsPicker()) status.textContent = created ? '已创建对话，列表刷新失败，请重试：' + e.message : e.message;
        } finally {
          if (ownsPicker()) {
            busy = false;
            for (const button of choices) button.disabled = !!created && button !== created.choice;
          }
        }
      };
      return choice;
    });
    modal('选择工作目录', [...choices, status]);
    const pickerTicket = taskView;
  } catch (e) { if (current()) notice(e.message); }
};
const thinkingLabel = level => ({default:'默认',off:'关闭',none:'关闭',on:'开启'})[level] || level;
function updateModelInfo(p) {
  if (p.name === 'web-renderer') return;
  const changed = (p.model && p.model !== modelInfo.model) || (p.provider && p.provider !== modelInfo.provider);
  if (changed) modelInfo = {model: p.model || modelInfo.model, provider: p.provider || modelInfo.provider};
  if (Array.isArray(p.thinkingLevels) && typeof p.codexFast !== 'boolean') delete modelInfo.codexFast;
  const reasoningChanged = p.model || p.provider || typeof p.codexFast === 'boolean' || typeof p.thinkingLevel === 'string' || typeof p.thinkingSupported === 'boolean' || Array.isArray(p.thinkingLevels);
  if (reasoningChanged) modelRevision++;
  modelInfo = { ...modelInfo, ...p };
  syncQuota();
  const fast = modelInfo.codexFast === true;
  $('model').textContent = (fast ? '⚡︎ ' : '') + (modelInfo.model || '模型');
  const depth = modelInfo.thinkingSupported && modelInfo.thinkingLevel ? '思考 · ' + thinkingLabel(modelInfo.thinkingLevel) : '';
  $('model').title = [modelInfo.provider, modelInfo.model, depth, fast && 'Fast · 优先通道'].filter(Boolean).join(' · ');
  if (usage) renderUsage(usage);
  if (reasoningChanged) modelPicker?.sync();
  else modelPicker?.render();
}
function applyThinking(data) {
  if (!data || typeof data.model !== 'string' || typeof data.provider !== 'string' || typeof data.level !== 'string'
    || !Array.isArray(data.levels) || !data.levels.every(v => typeof v === 'string')) throw Error('无法读取思考选项，请重试');
  updateModelInfo({model:data.model, provider:data.provider, thinkingLevel:data.level, thinkingLevels:data.levels,
    thinkingSupported:data.supported === true, thinkingDefault:data.defaultLevel,
    codexFast:typeof data.codexFast === 'boolean' ? data.codexFast : undefined});
}
$('model').onclick = async () => {
  const g = generation, sid = session, did = device;
  modal('模型与思考', [el('p', '正在读取模型…', 'picker-note')]);
  $('modal').classList.toggle('model-dialog', true);
  const ticket = taskView;
  const current = () => g === generation && sid === session && did === device && ticket === taskView && $('modal').open;
  const error = el('p', '', 'picker-error'); error.setAttribute('role', 'status');
  try {
    const models = await rpc('models', {}, did); if (!current()) return;
    const search = el('input'); search.type = 'search'; search.placeholder = '搜索模型或提供商'; search.setAttribute('aria-label', '搜索模型');
    const list = el('div', undefined, 'model-options'), thinking = el('section', undefined, 'model-thinking');
    const note = el('p', '与桌面同步 · 使用电脑端已配置的模型', 'picker-note');
    let busy = false, loading = false, failed = false, readSeq = 0, signature = '', options = [];
    const editable = () => !activity && streamReady && devices.some(d => d.id === did && d.online);
    const choices = () => modelInfo.thinkingSupported && Array.isArray(modelInfo.thinkingLevels) && modelInfo.thinkingLevels.length
      ? ['default', ...modelInfo.thinkingLevels] : [];
    function render() {
      if (!current()) return;
      for (const b of options) {
        const selected = b.dataset.model === modelInfo.model && b.dataset.provider === modelInfo.provider;
        b.setAttribute('aria-pressed', String(selected)); b.classList.toggle('selected', selected); b.disabled = busy || !editable();
      }
      const next = JSON.stringify([modelInfo, busy, loading, failed, editable(), capabilities.thinking]);
      if (signature === next) return; signature = next;
      const focused = thinking.contains?.(document.activeElement) ? document.activeElement?.dataset.level : null;
      const head = el('div', undefined, 'thinking-head');
      head.append(el('span', '思考深度'), el('span', busy ? '正在保存…' : loading ? '正在读取…' : thinkingLabel(modelInfo.thinkingLevel || 'default'), 'thinking-value'));
      thinking.replaceChildren(head); thinking.setAttribute('aria-busy', String(busy || loading));
      if (!capabilities.thinking) { thinking.append(el('p', '此电脑暂不支持远程调整思考深度，请更新桌面端后刷新', 'picker-note')); return; }
      if (failed) { thinking.append(button('重新读取思考选项', () => load(), 'text-button')); return; }
      if (loading) return;
      if (canFast()) {
        const enabled = modelInfo.codexFast;
        const fast = button('Fast', () => save({codexFast:!enabled}), 'model-fast');
        fast.append(el('small', '优先处理，消耗更多额度'), el('span', enabled ? '已开启' : '已关闭'));
        fast.setAttribute('aria-pressed', String(enabled)); fast.disabled = busy || !editable();
        thinking.append(fast);
      }
      if (!choices().length) { thinking.append(el('p', '此模型未提供可调整的思考深度', 'picker-note')); return; }
      const levels = el('div', undefined, 'thinking-options'); levels.setAttribute('role', 'group'); levels.setAttribute('aria-label', '思考深度');
      for (const level of choices()) {
        const b = button(thinkingLabel(level), () => save(level), 'thinking-option'); b.dataset.level = level;
        b.setAttribute('aria-pressed', String(level === modelInfo.thinkingLevel)); b.disabled = busy || !editable(); levels.append(b);
        // Restore keyboard focus only when it was inside these options.
        if (level === focused && !b.disabled) queueMicrotask(() => { if (current() && b.isConnected) b.focus(); });
      }
      thinking.append(levels);
      thinking.append(el('p', activity ? '回复结束后可调整' : '仅列出当前模型支持的等级 · 默认由模型决定', 'picker-note'));
    }
    async function load() {
      if (!current() || !capabilities.thinking) return;
      const seq = ++readSeq, revision = modelRevision; loading = true; failed = false; error.textContent = ''; render();
      try {
        const data = await rpc('thinking', {session:sid}, did);
        if (!current() || seq !== readSeq || revision !== modelRevision) return;
        applyThinking(data);
      } catch (e) {
        if (current() && seq === readSeq && revision === modelRevision) { failed = true; error.textContent = e.message; }
      } finally { if (current() && seq === readSeq) { loading = false; render(); } }
    }
    function canFast() {
      return capabilities.codexFast === true && modelInfo.provider === 'codex' && typeof modelInfo.codexFast === 'boolean';
    }
    async function save(selection) {
      if (!current() || busy || loading || !editable()) return;
      if (typeof selection === 'string') {
        if (!choices().includes(selection)) return;
        selection = {level:selection};
      } else if (!canFast() || selection.codexFast === modelInfo.codexFast) return;
      const identity = {model:modelInfo.model,provider:modelInfo.provider}, revision = modelRevision;
      busy = true; ++readSeq; error.textContent = ''; render();
      try {
        const data = await rpc('set-thinking', {session:sid,...identity,...selection}, did);
        if (current() && revision === modelRevision) applyThinking(data);
      } catch (e) { if (current() && revision === modelRevision) error.textContent = e.message; }
      finally { if (current()) { busy = false; render(); } }
    }
    async function select(name, provider) {
      if (!current() || busy || !editable()) return;
      const revision = modelRevision; busy = true; loading = false; ++readSeq; error.textContent = ''; render();
      try {
        await rpc('model', {session:sid,model:name,provider}, did); if (!current()) return;
        // A later desktop event is authoritative, including an A → B → A switch.
        if (revision === modelRevision) updateModelInfo({model:name,provider});
        await load();
      } catch (e) { if (current()) error.textContent = e.message; }
      finally { if (current()) { busy = false; render(); } }
    }
    function filter() {
      const query = search.value.toLowerCase(); list.replaceChildren(); options = [];
      for (const p of models.providers || []) {
        const label = p.name === 'codex' ? 'OpenAI Coding Plan' : p.name;
        const matches = (p.models || []).filter(m => ((typeof m === 'string' ? m : m.id) + ' ' + p.name + ' ' + label).toLowerCase().includes(query));
        if (!matches.length) continue;
        list.append(el('p', label, 'section-label'));
        for (const m of matches) {
          const name = typeof m === 'string' ? m : m.id;
          const b = el('button', name, 'model-option'); b.onclick = () => select(name,p.name); b.dataset.model = name; b.dataset.provider = p.name;
          list.append(b); options.push(b);
        }
      }
      if (!options.length) list.append(el('p', '没有匹配的模型', 'picker-note'));
      render();
    }
    search.oninput = filter;
    $('modal-body').replaceChildren(search, list, thinking, error, note);
    modelPicker = {render, sync() { failed = false; loading = false; error.textContent = ''; ++readSeq; render(); }}; filter(); await load();
  } catch (e) {
    if (current()) $('modal-body').replaceChildren(el('p', e.message, 'picker-error'), button('重新读取模型', () => $('model').onclick()));
  }
};
$('sharing-help').onclick = () => modal('对话共享范围', [
  el('p', '这里只显示当前电脑已授权项目目录中的对话，不限制对话数量。'),
  el('p', '缺少对话时，请在桌面端「设备互联 → 允许其他设备访问本机 → 设置共享目录」添加该对话的工作目录，再确认授权。目录已移动或删除的对话，请先在桌面恢复或调整工作目录。归档对话需先在桌面恢复。')
]);
const pendingUnbinds = new Set(), unboundShareDevices = new Set();
function deviceCard({id, name, status, label}, restore) {
  const card = el('div', undefined, 'device-card'), info = el('div', undefined, 'device-info');
  info.append(el('div', name), el('small', status));
  const epoch = authGeneration, key = `${epoch}:${id}`;
  const active = node => $('modal').open && $('modal-body').contains(node);
  const remove = button('解绑', () => {
    if (!active(card) || pendingUnbinds.has(key)) return;
    const confirm = button('确认解绑', async () => {
      if (!active(confirm) || pendingUnbinds.has(key)) return;
      pendingUnbinds.add(key);
      try {
        await api(`devices/${id}`, {}, 'DELETE');
        if (epoch !== authGeneration) return;
        // DELETE is authoritative even if the following catalog read fails.
        unboundShareDevices.add(id);
        if (active(confirm)) $('modal').close();
        await refreshDevices();
      } finally { pendingUnbinds.delete(key); }
    });
    modal('移除设备授权', [el('p', `移除「${label}」后，将立即断开远程访问。重新使用需在桌面端「设备互联 → 允许其他设备访问本机」验证账号并授权。`), confirm], restore);
    $('modal-close').focus({preventScroll:true});
  }, '');
  remove.setAttribute('aria-label', `解绑 ${label}`);
  card.append(info, remove);
  return card;
}
async function openAccount(event) {
  const trigger = event?.currentTarget, restore = () => trigger?.focus({preventScroll:true});
  cancelSessionRestore();
  const g = generation, ticket = ++taskView, epoch = authGeneration;
  const current = () => g === generation && ticket === taskView;
  try {
    const list = await api('devices'); if (!current()) return;
    modal('账号与设备', [el('p', user), ...deviceLabels(list).map(d => deviceCard(d, restore)),
      button('退出其他网页登录', () => api('logout-others', {}).then(() => { if (g === generation) notice('其他网页登录已退出'); })),
      button('退出登录', async () => { saveDraft(); await api('logout', {}); if (epoch === authGeneration) signOut(); })], restore);
  } catch (e) { if (current()) notice(e.message); }
}
$('account').onclick = openAccount;
if ($('device-manage')) $('device-manage').onclick = openAccount;
let bootPending = true, bootRead = 0;
async function restoreLogin() {
  if (!bootPending || user || authSubmitting) return;
  const epoch = authGeneration, seq = ++bootRead;
  try {
    const {username} = await api('me');
    if (epoch !== authGeneration || seq !== bootRead || authSubmitting || !username) return;
    bootPending = false;
    await start(username);
  } catch (e) {
    if (epoch === authGeneration && seq === bootRead && e.status === 401) bootPending = false;
  }
}
function resumeRemoteView() {
  if (viewHidden()) return;
  if (!user) return restoreLogin();
  const epoch = authGeneration, g = generation;
  if (session && !source && onlineDevice() && syncPhase !== 'limited') {
    if (!ownsSyncWait(syncWait)) beginSync('reconnecting');
    else { syncPhase = 'reconnecting'; renderConnectionStatus(); }
  }
  void refreshDevices().then(refreshed => {
    if (!refreshed || epoch !== authGeneration || g !== generation || viewHidden()) return;
    const id = storage.get(key('pending')); if (id) return checkPending(id, generation, key('pending'));
  }).catch(e => { if (epoch === authGeneration && g === generation && !viewHidden()) notice(e.message); });
}
document.addEventListener('visibilitychange', () => { if (viewHidden()) { saveDraft(); suspendSource(); } else resumeRemoteView(); });
window.addEventListener('pagehide', () => { pageSuspended = true; archiveHistory?.close(); saveDraft(); suspendSource(); });
window.addEventListener('pageshow', e => { const resume = pageSuspended || e.persisted; pageSuspended = false; if (resume) resumeRemoteView(); });
window.addEventListener('online', resumeRemoteView);
void restoreLogin();
if ('serviceWorker' in navigator) void navigator.serviceWorker.register(new URL('sw.js', base)).catch(() => {});

var composerMedia = globalThis.AsHubComposerMedia?.mount({container:document.querySelector('.composer-tools > div'),input:$('query'),form:$('composer'),
 owner:()=>session?device+':'+session+':'+generation+':'+authGeneration:'',enabled:()=>!!capabilities.composerInputs&&streamReady&&onlineDevice()&&!sending&&!pendingSend,
 request:(target,action,args,signal)=>rpc('composer-input',{...args,session:target.split(':')[1],action},target.split(':')[0],
   signal && AbortSignal.any ? AbortSignal.any([signal,AbortSignal.timeout(30000)]) : undefined)});
