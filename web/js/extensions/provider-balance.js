import { features, featureEnabled, featuresReady } from './feature-state.js';

// ── Balance display (DeepSeek, OpenRouter) ─────────────────────────
// Per-provider cache shared across all sessions. Refreshed at startup
// and after each agent response for the active session's provider.

export const BALANCE_PROVIDERS = new Set(["deepseek", "openrouter"]);

export function createProviderBalanceUI({ sessions, refreshModelChip, invalidateQuota = () => {} }) {
  const _balanceCache = new Map();  // provider -> balance data
  const pendingBalances = new Map();
  let _balanceGeneration = 0;

  function getCachedProviderBalance(provider) {
    if (!featureEnabled('provider-balance') || !BALANCE_PROVIDERS.has(provider)) return '';
    const data = _balanceCache.get(provider);
    if (data?.is_available !== true || !Array.isArray(data.balance_infos)) return '';
    const { currency, total_balance } = data.balance_infos[0] ?? {};
    if (currency != null && typeof currency !== 'string') return '';
    const decimal = typeof total_balance === 'string' && /^[+-]?\d+(?:\.\d+)?$/.test(total_balance.trim());
    if (!Number.isFinite(decimal ? Number(total_balance) : total_balance)) return '';
    const symbol = currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : currency ?? '';
    return symbol + total_balance;
  }

  function syncAllBalanceChips() {
    for (const s of sessions.values()) refreshModelChip(s);
  }

  // Refresh a provider's balance and sync all chips for that provider.
  function refreshProviderBalance(provider) {
    const pending = pendingBalances.get(provider);
    if (pending) return pending;
    const reading = updateProviderBalance(provider).finally(() => {
      if (pendingBalances.get(provider) === reading) pendingBalances.delete(provider);
    });
    pendingBalances.set(provider, reading);
    return reading;
  }

  async function updateProviderBalance(provider) {
    const generation = _balanceGeneration;
    if (!featureEnabled('provider-balance')) return;
    let data;
    try {
      const r = await fetch(`/api/balance?provider=${provider}`);
      if (r.ok) data = await r.json();
    } catch { /* A failed refresh invalidates this provider's old display. */ }
    if (generation !== _balanceGeneration) return;
    if (data) _balanceCache.set(provider, data);
    else if (!_balanceCache.delete(provider)) return;
    syncAllBalanceChips();
  }

  // Config saves already notify model-catalog consumers. Balances use the
  // same provider credentials, including requests still in flight at save time.
  const invalidate = () => {
    invalidateQuota();
    _balanceGeneration++;
    pendingBalances.clear();
    _balanceCache.clear();
    syncAllBalanceChips();
    if (featureEnabled('provider-balance')) for (const provider of BALANCE_PROVIDERS) void refreshProviderBalance(provider);
  };
  document.addEventListener('ash:models-changed', invalidate);
  // Other clients and host restarts use the versioned host event path rather
  // than a local model-catalog event. Drop their old-credential results too.
  document.addEventListener('ash:host-state-changed', event => {
    const domains = event.detail?.domains;
    if (!Array.isArray(domains) || domains.includes('configuration')) invalidate();
  });
  let wasEnabled = featureEnabled('provider-balance');
  features.subscribe(() => {
    const enabled = featureEnabled('provider-balance');
    if (wasEnabled !== enabled) { wasEnabled = enabled; invalidate(); }
  });
  void featuresReady().then(() => { for (const provider of BALANCE_PROVIDERS) void refreshProviderBalance(provider); });
  return { syncAllBalanceChips, refreshProviderBalance, getCachedProviderBalance };
}
