// Both pickers can render the server snapshot without waiting for the CLI.
// Slow discovery belongs to the application, not to a particular open dialog.
let pending;
export async function pickerSnapshot(signal) {
  const response = await fetch('/api/models', {signal, headers:{Prefer:'respond-async'}});
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

export function discoverModels(retry = false) {
  if (pending) return pending;
  // Allow the host's 65 second discovery deadline plus transport time.
  const request = fetch(retry ? '/api/models?refresh=1' : '/api/models', {cache:'no-store', signal:AbortSignal.timeout(75000)})
    .then(response => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.json();
    }).finally(() => { if (pending === request) pending = undefined; });
  return pending = request;
}

document.addEventListener('ash:models-changed', () => { pending = undefined; });

export const modelRetryKey = code => code === 'login_required' ? 'antigravity.models.login' : code === 'cli_missing' ? 'antigravity.models.missing'
  : code?.endsWith('_timeout') ? 'antigravity.models.timeout' : 'antigravity.models.retry';
