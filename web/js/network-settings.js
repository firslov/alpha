import { signal } from '../vendor/signals-core.js';
export const networkPolicy = signal(null);
let revision = 0, appliedRevision = 0, appliedVersion = null;
let writes = Promise.resolve();
function applyPolicy(response, policy, seq, write = false) {
  const match = /^([^:]+):(\d+)$/.exec(response.headers?.get?.('X-asHub-Network-Version') ?? '');
  const version = match && Number.isSafeInteger(+match[2]) ? { epoch: match[1], order: Number(match[2]) } : null;
  // A broadcast read may straddle a PUT in either direction. Only the hub
  // knows which snapshot came first, and its counter resets on restart.
  if (version && version.epoch === appliedVersion?.epoch) {
    if (version.order <= appliedVersion.order) return;
  } else if (write && !version && !appliedVersion) {
    seq = ++revision; // Legacy hub: keep the confirmed-write barrier.
  } else if (seq <= appliedRevision) return;
  appliedRevision = Math.max(seq, appliedRevision);
  appliedVersion = version;
  networkPolicy.value = policy;
}
const validPolicy = policy => typeof policy?.proxyEnabled === 'boolean'
  && policy.sessions && typeof policy.sessions === 'object' && !Array.isArray(policy.sessions);
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('ashub-network') : null;
export async function loadNetworkPolicy() {
  const seq = ++revision;
  try {
    const r = await fetch('/api/settings/network', { cache: 'no-store' });
    if (!r.ok) return;
    const policy = await r.json();
    if (validPolicy(policy)) applyPolicy(r, policy, seq);
  } catch {}
}
export function saveNetworkPolicy(enabled, session) {
  // Serialize writes from the settings panel and conversation controls. An older
  // full-policy response must never overwrite a later edit in this window.
  const saved = writes.then(async () => {
    const seq = ++revision;
    const r = await fetch('/api/settings/network', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled, session }),
    });
    if (!r.ok) throw Error(`HTTP ${r.status}`);
    const policy = await r.json();
    if (!validPolicy(policy)) throw Error('Invalid network settings response');
    applyPolicy(r, policy, seq, true);
    channel?.postMessage('changed');
    // A failed refresh must not undo or delay an already confirmed save.
    void loadNetworkPolicy();
  });
  writes = saved.catch(() => {});
  return saved;
}

if (channel) channel.onmessage = () => { void loadNetworkPolicy(); };
window.addEventListener?.('focus', () => { void loadNetworkPolicy(); });
void loadNetworkPolicy();

// Host events also cover changes originating in plugins or another client.
document.addEventListener?.('ash:host-state-changed', event => {
  if (!event.detail?.domains || event.detail.domains.some(domain => ['network', 'configuration'].includes(domain))) void loadNetworkPolicy();
});
