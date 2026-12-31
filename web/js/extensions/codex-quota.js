import { featureEnabled } from './feature-state.js';

const zh = () => document.documentElement.lang.startsWith('zh');
const label = (cn, en) => zh() ? cn : en;
function period(seconds, compact = false) {
  const [unit, short, cn, en] = [[86400,'d','天','day'],[3600,'h','小时','hour'],[60,'m','分钟','minute'],[1,'s','秒','second']].find(([n]) => seconds % Number(n) === 0);
  const count = seconds / Number(unit);
  return compact ? `${count}${short}` : `${count} ${label(cn, `${en}${count === 1 ? '' : 's'}`)}`;
}
function node(tag, text = '') {
  const el = document.createElement(tag);
  el.textContent = text;
  return el;
}
const amount = value => value === 'unlimited' ? label('不限','Unlimited') : value;
const alertLevel = value => value <= 10 ? 'hot' : value <= 15 ? 'warn' : 'normal';
const meterLevel = { hot: 'low', warn: 'watch', normal: 'normal' };

// Codex credentials are scoped by conversation. Antigravity shares one local
// account and selects the model's pool only when reading the snapshot.
function quotaState(provider, session = '') {
  return { provider, session, name: provider === 'codex' ? 'Codex' : 'Antigravity',
    snapshot: null, request: null, timer: null, expires: 0 };
}
const quotas = new Map(['codex','antigravity'].map(provider => [provider, quotaState(provider)]));
let activeKey = null;
function quotaKey(session) {
  const provider = session?.agentInfo?.provider;
  if ((provider !== 'codex' && provider !== 'antigravity') || (session.kind && session.kind !== 'agent') || !featureEnabled('provider-balance')) return null;
  return provider === 'codex' && session.id ? `codex:${session.id}` : provider;
}
// Keep the refresh action reachable even on a first read, login error or empty pool.
export function hasQuota(session) {
  return quotaKey(session) !== null;
}
function currentSnapshot(state) {
  return state && Date.now() < state.expires ? state.snapshot : null;
}
const windowText = rows => rows.map(w => `${period(w.seconds,true)} ${w.remaining}%`).join(' · ');
function modelRows(data, model) {
  if (!data?.pools) return data?.windows || [];
  const family = model?.toLowerCase().match(/^(?:antigravity\/)?(gemini|claude|gpt)(?:-|$)/)?.[1];
  return family ? data.pools[family] || [] : [];
}
// For a conversation-specific badge pass `codex:${session.id}` explicitly.
// Project-wide callers must never implicitly inherit the active account.
export function cachedQuotaWindows(provider = 'codex', model = '') {
  const snapshot = currentSnapshot(quotas.get(provider));
  return snapshot?.is_available && featureEnabled('provider-balance') ? windowText(modelRows(snapshot, model)) : '';
}
export function getQuotaAlertLevel(session) {
  const snapshot = currentSnapshot(quotas.get(quotaKey(session)));
  if (!snapshot?.is_available) return 'normal';
  const rows = modelRows(snapshot, session.agentInfo.model);
  return alertLevel(Math.min(100, ...rows.map(w => w.remaining)));
}

// Rendering is read-only: a codex-quota-change listener can safely repaint.
export function renderQuotaSection(container, session) {
  const key = quotaKey(session);
  if (!key) {
    container.replaceChildren();
    container.removeAttribute('role');
    container.removeAttribute('aria-label');
    return;
  }
  const state = quotas.get(key);
  const name = quotas.get(session.agentInfo.provider).name;
  const snapshot = currentSnapshot(state);
  const request = state?.request;
  const rows = modelRows(snapshot, session.agentInfo.model);
  const content = node('div');
  container.setAttribute('role','group');
  container.setAttribute('aria-label',name);
  content.append(node('header',label(`${name} 剩余额度`,`${name} remaining quota`)));
  if (snapshot?.pools && !rows.length) content.append(node('p',label('未获取当前模型额度','No quota for this model')));
  else if (!snapshot?.is_available) content.append(node('p',request ? label('正在查询…','Checking…') : snapshot?.error === 'login' ? label(`请登录 ${name} 后重试`,`Sign in to ${name} to retry`) : label('暂时无法获取额度','Quota unavailable')));
  for (const w of rows) {
    const section = node('section');
    section.dataset.level = meterLevel[alertLevel(w.remaining)];
    const line = node('div',period(w.seconds));
    line.append(node('strong',`${w.remaining}%`));
    const track = node('div'); track.className = 'quota-track';
    const fill = node('i'); fill.style.width = `${w.remaining}%`; track.append(fill);
    section.append(line,track);
    if (w.resetAt) {
      const date = new Date(w.resetAt).toLocaleString(zh()?'zh-CN':'en-US',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit'});
      section.append(node('small',label(`${date} 重置`,`Resets ${date}`)));
    }
    content.append(section);
  }
  if (snapshot?.credits != null) {
    const credits = node('div',label('额外 Credits','Extra credits'));
    credits.append(node('b',amount(snapshot.credits))); content.append(credits);
  }
  const footer = node('footer');
  const time = snapshot?.updatedAt && new Date(snapshot.updatedAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit',hour12:false});
  const refresh = node('button', request ? label('刷新中…','Refreshing…') : label('刷新','Refresh'));
  refresh.type = 'button';
  refresh.disabled = !!request;
  refresh.onclick = () => { if (key === activeKey) load(key, true); };
  footer.append(node('small', time ? label(`${time} 更新`,`Updated ${time}`) : ''), refresh);
  container.replaceChildren(content, footer);
}
function update() {
  document.dispatchEvent(new Event('codex-quota-change'));
}
function load(key, force = false) {
  const state = quotas.get(key);
  if (!state || state.request) return;
  const { provider, session } = state;
  if (!featureEnabled('provider-balance') || key !== activeKey) {
    if (session) quotas.delete(key);
    if (state.snapshot && state.expires <= Date.now()) { state.snapshot = null; update(); }
    return;
  }
  if (!force && Date.now() < state.expires) return;
  clearTimeout(state.timer);
  state.snapshot = null;
  const controller = new AbortController();
  state.request = controller;
  update();
  fetch(`/api/balance?provider=${provider}` + (session ? `&session=${encodeURIComponent(session)}` : '') + (force ? '&refresh=1' : ''),{signal:controller.signal,cache:'no-store'})
    .then(r => r.ok ? r.json() : null).catch(() => null).then(data => {
      if (state.request !== controller) return;
      state.request = null;
      const now = Date.now();
      const rows = data?.pools ? Object.values(data.pools).flat() : data?.windows || [];
      const expires = data?.is_available ? Math.min((data.updatedAt ?? now)+300000,...rows.map(w=>w.resetAt ?? Infinity)) : now+60000;
      state.snapshot = expires > now ? data : null;
      state.expires = expires > now ? expires : now+60000;
      state.timer = setTimeout(()=>load(key), state.expires-now);
      update();
    });
}
export function invalidateSessionQuota(id) {
  const key = `codex:${id}`;
  const state = quotas.get(key);
  if (!state) return;
  state.request?.abort(); state.request = null; clearTimeout(state.timer);
  state.snapshot = null; state.expires = 0;
  update();
  requestAnimationFrame(() => load(key));
}
export function invalidateQuota() {
  for (const [key, state] of quotas) {
    state.request?.abort(); state.request = null; clearTimeout(state.timer); state.expires = 0; state.snapshot = null;
    if (state.session) quotas.delete(key);
  }
  activeKey = null;
  update();
}
export function syncQuota(session) {
  const key = activeKey = quotaKey(session);
  if (!key) return;
  if (!quotas.has(key)) quotas.set(key, quotaState(session.agentInfo.provider, session.id));
  const state = quotas.get(key);
  if (!state.request && Date.now() >= state.expires) load(key);
}
if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => { if (activeKey) load(activeKey); });
}
