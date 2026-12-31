import { t } from '../i18n.js';
import { features } from './feature-state.js';

import { panelKey } from './declarative-schema.js';
import { isToolPinned, onToolPlacementChange, setToolPinned } from './tool-menu.js';

export function mountFeatureControls(list) {
  const feedback = document.createElement('p'); feedback.className = 'plugins-message'; feedback.setAttribute('role', 'status'); feedback.setAttribute('aria-live', 'polite');
  list.before(feedback);
  const rows = new Map();
  const render = snapshot => {
    const owners = new Map([...list.querySelectorAll('.plugin-bound-features')].map(el => [el.dataset.pluginId, el]));
    // The migration fallback belongs to the Hub, not a plugin. Keep its
    // shutdown control outside the inventory that reloads on panel open.
    const legacy = snapshot.features.find(f => f.id === 'mobile-access' && f.scope === 'application' && !f.pluginId);
    feedback.textContent = (owners.size || legacy) && snapshot.error ? `${t('features.failed')} · ${snapshot.error}` : '';
    const bound = snapshot.features.filter(feature => feature === legacy || owners.has(feature.pluginId));
    const present = new Set(bound.map(feature => feature.id));
    for (const [id, row] of rows) { if (!present.has(id)) { row.item.remove(); rows.delete(id); } }
    for (const feature of bound) {
      const owner = owners.get(feature.pluginId);
      let row = rows.get(feature.id);
      if (!row) {
        const item = document.createElement('section'); item.className = 'feature-item'; item.dataset.featureId = feature.id;
        const head = document.createElement('div'); head.className = 'plugin-heading';
        const name = document.createElement('span'); name.className = 'plugin-name';
        const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'p-btn feature-toggle'; toggle.setAttribute('role', 'switch');
        const description = document.createElement('p'); description.className = 'plugin-description';
        head.append(name, toggle); item.append(head, description);
        toggle.addEventListener('click', async () => {
          const snapshot = features.snapshot();
          const current = snapshot.features.find(item => item.id === feature.id);
          if (snapshot.busy || !current || toggle.disabled) return;
          try { await features.setEnabled(feature.id, !current.enabled); } catch {}
        });
        row = { item, name, toggle, description }; rows.set(feature.id, row);
      }
      const standalone = feature === legacy;
      if (standalone) {
        if (row.item.parentElement !== list.parentElement) list.before(row.item);
      } else if (row.item.parentElement !== owner) owner.append(row.item);
      const packageManaged = !standalone && feature.capabilities?.includes('package-managed-feature');
      const packageEnabled = owner?.dataset.pluginEnabled === 'true';
      const pausedPanel = packageManaged && packageEnabled && !feature.enabled;
      row.name.textContent = standalone ? feature.name : t(pausedPanel ? 'plugins.panelPaused' : 'plugins.featureService');
      row.name.parentElement.hidden = !!packageManaged && !pausedPanel;
      row.description.textContent = standalone ? feature.description || '' : t('plugins.enableForSettings');
      row.description.hidden = standalone ? !feature.description : !packageManaged || packageEnabled;
      if (feature.ui?.panels) {
        row.entries ??= new Map();
        const present = new Set();
        for (const panel of feature.ui.panels) {
          const id = panelKey(feature.id, panel.id) + '-toggle';
          present.add(id);
          let entry = row.entries.get(id);
          if (!entry) {
            const group = document.createElement('div'); group.className = 'plugin-panel-entry';
            const name = document.createElement('span'); name.className = 'plugin-panel-name';
            const open = document.createElement('button'); open.type = 'button'; open.className = 'p-btn plugin-panel-open';
            open.onclick = () => {
              const trigger = document.getElementById(id);
              if (trigger && !trigger.hidden && !trigger.disabled) trigger.click();
            };
            const pin = document.createElement('button'); pin.type = 'button'; pin.className = 'p-btn plugin-entry-toggle';
            pin.setAttribute('role', 'switch'); pin.onclick = () => setToolPinned(id, !isToolPinned(id));
            group.append(name, open, pin);
            entry = { group, name, open, pin }; row.entries.set(id, entry); row.item.append(group);
          }
          entry.name.textContent = panel.title;
          entry.open.textContent = t('plugins.openPanel');
          entry.open.setAttribute('aria-label', `${t('plugins.openPanel')} · ${panel.title}`);
          const trigger = document.getElementById(id);
          entry.open.hidden = !feature.enabled || !trigger || trigger.hidden;
          entry.pin.textContent = t('plugins.showEntry');
          entry.pin.setAttribute('aria-label', `${t('plugins.showEntry')} · ${panel.title}`);
          entry.pin.setAttribute('aria-checked', String(isToolPinned(id)));
          entry.pin.title = t('plugins.remainMore');
          entry.pin.disabled = !feature.enabled;
          entry.group.hidden = packageManaged && !feature.enabled;
        }
        for (const [id, entry] of row.entries) if (!present.has(id)) { entry.group.remove(); row.entries.delete(id); }
      } else if (row.entries) {
        for (const entry of row.entries.values()) entry.group.remove();
        row.entries.clear();
      }
      row.toggle.textContent = snapshot.busy ? t('plugins.saving') : t(pausedPanel ? 'plugins.resumePanel' : feature.enabled ? 'plugins.enabled' : 'plugins.disabled');
      if (pausedPanel) {
        row.toggle.removeAttribute('role');
        row.toggle.removeAttribute('aria-checked');
        row.toggle.setAttribute('aria-label', t('plugins.resumePanel'));
      } else {
        row.toggle.setAttribute('role', 'switch');
        row.toggle.setAttribute('aria-checked', String(feature.enabled));
        row.toggle.setAttribute('aria-label', `${t('features.toggle')} ${row.name.textContent}`);
      }
      row.toggle.disabled = snapshot.supported !== true || feature.state === 'unavailable';
      row.toggle.setAttribute('aria-disabled', String(snapshot.busy || row.toggle.disabled));
    }
  };
  const unsubscribe = features.subscribe(render);
  const language = () => render(features.snapshot());
  document.addEventListener('langchange', language);
  const stopPlacement = onToolPlacementChange(language);
  const dispose = () => {
    unsubscribe(); stopPlacement(); document.removeEventListener('langchange', language);
    for (const row of rows.values()) row.item.remove();
    feedback.remove();
  };
  return Object.assign(dispose, { refresh: language });
}
