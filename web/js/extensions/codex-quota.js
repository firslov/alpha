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

// One snapshot for the application's active OAuth login. No browser storage.
let snapshot, request, timer, expires = 0;
const buttons = new Set();
const windowText = rows => rows.map(w => `${period(w.seconds,true)} ${w.remaining}%`).join(' · ');
export function cachedQuotaWindows() {
  return snapshot?.is_available && featureEnabled('provider-balance') && Date.now() < expires
    ? windowText(snapshot.windows) : '';
}
function paint(button) {
  const rows = snapshot?.windows || [];
  const text = windowText(rows);
  const title = label('Codex 剩余额度','Codex remaining quota');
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
  if (!snapshot?.is_available) content.append(node('p',request ? label('正在查询…','Checking…') : snapshot?.error === 'login' ? label('请登录 Codex 后重试','Sign in to Codex to retry') : label('暂时无法获取额度','Quota unavailable')));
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
function load(force = false) {
  if (request) return;
  if (!featureEnabled('provider-balance') || ![...buttons].some(b => b.isConnected && b.getClientRects().length)) {
    if (snapshot && expires <= Date.now()) { snapshot = null; update(); }
    return;
  }
  if (!force && Date.now() < expires) return;
  clearTimeout(timer);
  if (expires <= Date.now()) snapshot = null;
  const controller = new AbortController();
  request = controller;
  update();
  fetch('/api/balance?provider=codex' + (force ? '&refresh=1' : ''),{signal:controller.signal,cache:'no-store'})
    .then(r => r.ok ? r.json() : null).catch(() => null).then(data => {
      if (request !== controller) return;
      request = null;
      snapshot = data;
      expires = data?.is_available ? Math.min(data.updatedAt+300000,...data.windows.map(w=>w.resetAt ?? Infinity)) : Date.now()+60000;
      update();
      timer = setTimeout(()=>load(), Math.max(1000,expires-Date.now()+100));
    });
}
export function invalidateQuota() {
  request?.abort(); request = null; clearTimeout(timer); expires = 0; snapshot = null;
  for (const b of buttons) { b.nextElementSibling?.remove(); b.remove(); }
  buttons.clear();
  update();
}
export function syncQuota(session) {
  const picker = session.modelEl?.closest?.('.model-picker');
  if (!picker) return;
  let button = picker.parentElement.querySelector('.codex-quota');
  if (!featureEnabled('provider-balance') || session.agentInfo?.provider !== 'codex' || session.modelEl.hidden || (session.kind && session.kind !== 'agent')) {
    if (button) { buttons.delete(button); button.nextElementSibling?.remove(); button.remove(); }
    return;
  }
  if (!button) {
    button = node('button'); button.type = 'button'; button.className = 'codex-quota';
    const panel = node('div'); panel.className = 'quota-details'; panel.popover = 'auto';
    panel.setAttribute('role','group'); panel.setAttribute('aria-label','Codex');
    const refresh = node('button'); refresh.type='button'; refresh.onclick=()=>load(true);
    const footer = node('footer'); footer.append(node('small'),refresh);
    panel.append(node('div'),footer);
    button.popoverTargetElement = panel;
    panel.ontoggle = () => { if (panel.matches(':popover-open')) { load(); paint(button); } };
    picker.after(button,panel);
  }
  buttons.add(button); paint(button); requestAnimationFrame(()=>load());
}
if (typeof window !== 'undefined') {
  window.addEventListener('focus',()=>load());
  window.addEventListener('resize',update);
  document.addEventListener('langchange',update);
}
