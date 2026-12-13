async function loadDownloads() {
  const response = await fetch('/updates/downloads.json', { cache: 'no-store', redirect: 'error' });
  if (!response.ok) return;
  const { version, assets: files } = await response.json();
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || !Array.isArray(files)) return;

  const list = document.createElement('ul');
  for (const file of files) {
    const { name, url, sha256 } = file || {};
    if (typeof name !== 'string' || !/^alpha-[A-Za-z0-9][A-Za-z0-9._+-]*$/.test(name)) continue;
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256)) continue;
    const path = `/updates/${name}`;
    if (url !== path && url !== location.origin + path) continue;

    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = path;
    link.download = name;
    link.textContent = name;
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.textContent = 'SHA-256';
    details.append(summary, sha256);
    item.append(link, details);
    list.append(item);
  }
  if (list.childElementCount) document.getElementById('packages').replaceChildren(`v${version}`, list);
}

loadDownloads().catch(() => {
  // Keep the static source instructions when the manifest is unavailable or invalid.
});
