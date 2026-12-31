import { t } from './i18n.js';
import { fmtNum } from './utils.js';
import { renderUsage } from './stream/renderers.js';
import { hasQuota, getQuotaAlertLevel, renderQuotaSection } from './extensions/codex-quota.js';

const bounded = n => Math.max(0, Math.min(100, n));
function metric(label, text, percent, level = 'normal') {
  const row = document.createElement('div');
  row.dataset.level = level;
  const value = document.createElement('strong');
  value.textContent = text;
  row.append(t(label), value);
  if (percent != null) {
    const track = document.createElement('div');
    track.className = 'quota-track';
    const fill = document.createElement('i');
    fill.style.width = `${bounded(percent)}%`;
    track.append(fill);
    row.append(track);
  }
  return row;
}

export function mountTelemetry(activeSession, balanceFor, dismissPicker) {
  const button = document.getElementById('composer-telemetry-btn');
  const panel = document.getElementById('composer-telemetry');
  const usage = panel.querySelector('.telemetry-usage');
  const balance = panel.querySelector('.telemetry-balance');
  const quota = panel.querySelector('.quota-details');
  const open = () => panel.matches(':popover-open');
  let pinned = false, timer;
  const close = () => {
    clearTimeout(timer);
    pinned = false;
    if (open()) panel.hidePopover();
  };
  const place = () => {
    const {right,top} = button.getBoundingClientRect();
    panel.style.right = `${Math.max(10, Math.min(innerWidth - right, innerWidth - panel.offsetWidth - 10))}px`;
    panel.style.bottom = `${innerHeight - top + 7}px`;
    panel.style.maxHeight = `${Math.max(0, top - 17)}px`;
  };
  function paint(session) {
    const m = session && renderUsage(session);
    const amount = session && (!session.kind || session.kind === 'agent') && balanceFor(session.agentInfo?.provider);
    const showQuota = hasQuota(session);
    button.hidden = !m && !amount && !showQuota;
    if (button.hidden) { close(); return; }
    const pct = m?.contextPercent;
    const percentage = pct == null ? '' : `${pct}%`;
    const levels = [m?.level, getQuotaAlertLevel(session)];
    button.dataset.level = levels.includes('hot') ? 'hot' : levels.includes('warn') ? 'warn' : 'normal';
    const circumference = 2 * Math.PI * 6.8;
    const fill = button.querySelector('.t-fill');
    fill.style.strokeDasharray = String(circumference);
    fill.style.strokeDashoffset = String(circumference * (1 - bounded(pct ?? 0)/100));
    button.querySelector('.telemetry-pct').textContent = percentage;
    button.setAttribute('aria-label', [t('telemetry.title'), percentage].filter(Boolean).join(' · '));
    if (!open()) return;
    const rows = [];
    if (m) {
      if (m.ctxText) rows.push(metric('telemetry.context', [m.ctxText,percentage].filter(Boolean).join(' · '), pct, m.level));
      if ((!m.cacheReported || m.hasCache) && button.closest('.chat-wrap')?.dataset.uiUsageCacheShow !== 'false') {
        const reported = m.cacheReported && m.hasCache;
        const row = metric('telemetry.cache', reported ? `${m.cachePercent.toFixed(1)}%` : '—', reported ? m.cachePercent : null, 'cache');
        row.title = m.cacheReported ? `${t('usage.cache')}: ${fmtNum(m.cacheHit)} / ${fmtNum(m.cacheMiss)}` : t('usage.cache.unreported');
        rows.push(row);
      }
      rows.push(metric('telemetry.total', fmtNum(m.total)));
    }
    usage.replaceChildren(...rows);
    balance.hidden = !amount;
    balance.replaceChildren(...(amount ? [metric('telemetry.balance', amount)] : []));
    quota.hidden = !showQuota;
    if (showQuota) renderQuotaSection(quota, session);
    else quota.replaceChildren();
    place();
  }
  function show(pin) {
    clearTimeout(timer);
    if (button.hidden || !button.getClientRects().length) return;
    if (!pin && document.querySelector('.model-dropdown:not([hidden]), #autocomplete:not([hidden])')) return;
    dismissPicker();
    pinned = pin;
    if (!open()) panel.showPopover();
    paint(activeSession.peek());
    if (pin && open()) panel.focus({ preventScroll:true });
  }
  // A manual popover lets a click pin the hover preview instead of the
  // browser light-dismiss hiding it on pointerdown and reopening on click.
  panel.addEventListener('beforetoggle', e => button.setAttribute('aria-expanded', String(e.newState === 'open')));
  button.addEventListener('click', () => pinned && open() ? close() : show(true));
  button.addEventListener('pointerenter', e => {
    if (e.pointerType !== 'mouse' || pinned) return;
    clearTimeout(timer);
    timer = setTimeout(() => show(false), 260);
  });
  panel.addEventListener('pointerenter', () => clearTimeout(timer));
  panel.addEventListener('pointerdown', () => { pinned = true; });
  for (const el of [button, panel]) el.addEventListener('pointerleave', () => {
    clearTimeout(timer);
    if (!pinned) timer = setTimeout(close, 180);
  });
  const outside = event => { if (!panel.contains(event.target) && !button.contains(event.target)) close(); };
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('focusin', outside, true);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || e.isComposing || e.keyCode === 229 || !open()) return;
    const restore = pinned;
    e.preventDefault(); e.stopPropagation(); close();
    if (restore) button.focus({preventScroll:true});
  }, true);
  window.addEventListener('resize', close);
  window.addEventListener('blur', close);
  new ResizeObserver(() => { if (open()) place(); }).observe(button.form);
  return { paint, close };
}
