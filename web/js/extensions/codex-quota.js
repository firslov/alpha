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
const level = value => value <= 10 ? 'low' : value <= 30 ? 'watch' : 'normal';

// Quota requests are scoped by conversation, never by a client-supplied profile.
function quotaState(provider, session = '') {
  return { provider, session, name: provider === 'codex' ? 'Codex' : 'Antigravity',
    snapshot: null, request: null, timer: null, expires: 0 };
}
const quotas = new Map(['codex','antigravity'].map(provider => [provider, quotaState(provider)]));
const buttons = new Set();
const windowText = rows => rows.map(w => `${period(w.seconds,true)} ${w.remaining}%`).join(' · ');
function modelRows(data, model) {
  if (!data?.pools) return data?.windows || [];
  const family = model?.toLowerCase().match(/^(?:antigravity\/)?(gemini|claude|gpt)(?:-|$)/)?.[1];
  return family ? data.pools[family] || [] : [];
}
export function cachedQuotaWindows(provider = 'codex', model = '') {
  const state = quotas.get(provider);
  return state?.snapshot?.is_available && featureEnabled('provider-balance') && Date.now() < state.expires
    ? windowText(modelRows(state.snapshot, model)) : '';
}
function paint(button) {
  const { snapshot: data, expires, request, name } = quotas.get(button.dataset.quota);
  const snapshot = Date.now() < expires ? data : null;
  const rows = modelRows(snapshot, button.dataset.model);
  const text = windowText(rows);
  const title = label(`${name} 剩余额度`,`${name} remaining quota`);
  button.textContent = text || (snapshot?.credits != null ? `${amount(snapshot.credits)} Credits` : label('额度','Quota') + (request ? ' …' : ' —'));
  button.title = title;
  button.setAttribute('aria-label', `${title} · ${button.textContent}`);
  button.dataset.level = level(Math.min(100,...rows.map(w => w.remaining)));
  const panel = button.nextElementSibling;
  if (!panel?.matches(':popover-open')) return;
  const content = panel.firstElementChild;
  content.replaceChildren();
  const head = node('header',title);
  content.append(head);
  if (snapshot?.pools && !rows.length) content.append(node('p',label('未获取当前模型额度','No quota for this model')));
  else if (!snapshot?.is_available) content.append(node('p',request ? label('正在查询…','Checking…') : snapshot?.error === 'login' ? label(`请登录 ${name} 后重试`,`Sign in to ${name} to retry`) : label('暂时无法获取额度','Quota unavailable')));
  for (const w of rows) {
    const section = node('section');
    section.dataset.level = level(w.remaining);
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
  const footer = panel.lastElementChild;
  const time = snapshot?.updatedAt && new Date(snapshot.updatedAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'});
  footer.firstChild.textContent = time ? label(`${time} 更新`,`Updated ${time}`) : '';
  footer.lastChild.textContent = request ? label('刷新中…','Refreshing…') : label('刷新','Refresh');
  footer.lastChild.disabled = !!request;
  const r = button.getBoundingClientRect();
  panel.style.left = `${Math.max(10, Math.min(r.left, innerWidth-panel.offsetWidth-10))}px`;
  panel.style.top = `${Math.max(10,Math.min(innerHeight-panel.offsetHeight-10,r.top-panel.offsetHeight-8))}px`;
}
function update() {
  document.dispatchEvent(new Event('codex-quota-change'));
  for (const b of buttons) if (!b.isConnected) buttons.delete(b); else paint(b);
}
function load(key, force = false) {
  const state = quotas.get(key);
  if (!state || state.request) return;
  const { provider, session } = state;
  if (!featureEnabled('provider-balance') || ![...buttons].some(b => b.dataset.quota === key && b.isConnected && b.getClientRects().length)) {
    if (session && ![...buttons].some(b => b.dataset.quota === key && b.isConnected)) quotas.delete(key);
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
  for (const b of buttons) { b.nextElementSibling?.remove(); b.remove(); }
  buttons.clear();
  update();
}
export function syncQuota(session) {
  const picker = session.modelEl?.closest?.('.model-picker');
  if (!picker) return;
  let button = picker.parentElement.querySelector('.codex-quota');
  const provider = session.agentInfo?.provider;
  const enabled = featureEnabled('provider-balance') && quotas.has(provider) && !session.modelEl.hidden && (!session.kind || session.kind === 'agent');
  if (button && (!enabled || button.dataset.provider !== provider)) {
    buttons.delete(button); button.nextElementSibling?.remove(); button.remove(); button = null;
  }
  if (!enabled) return;
  const key = provider === 'codex' && session.id ? `codex:${session.id}` : provider;
  if (!quotas.has(key)) quotas.set(key, quotaState(provider, session.id));
  if (!button) {
    button = node('button'); button.type = 'button'; button.className = 'codex-quota';
    const panel = node('div'); panel.className = 'quota-details'; panel.popover = 'auto';
    button.dataset.provider = provider;
    panel.setAttribute('role','group'); panel.setAttribute('aria-label',quotas.get(provider).name);
    const refresh = node('button'); refresh.type='button'; refresh.onclick=()=>load(button.dataset.quota,true);
    const footer = node('footer'); footer.append(node('small'),refresh);
    panel.append(node('div'),footer);
    button.popoverTargetElement = panel;
    panel.ontoggle = () => { if (panel.matches(':popover-open')) { load(button.dataset.quota); paint(button); } };
    picker.after(button,panel);
  }
  button.dataset.quota = key;
  button.dataset.model = session.agentInfo?.model || '';
  buttons.add(button); paint(button); requestAnimationFrame(()=>load(key));
}
if (typeof window !== 'undefined') {
  window.addEventListener('focus',()=>{ for (const provider of quotas.keys()) load(provider); });
  window.addEventListener('resize',update);
  document.addEventListener('langchange',update);
}
