const legacyId = 'ashub-project-progress';

// Registration owns placement; only the original single-resource panel is an
// implicit declaration. An absent list (old host) is distinct from an empty one.
export function selectProjectProgress(features) {
  const candidates = [];
  for (const feature of features) {
    if (!feature.enabled || feature.state !== 'active' || feature.scope !== 'application' || !feature.pluginId) continue;
    const resources = feature.projectResources;
    for (const resource of resources ?? []) {
      if (resource.placement === 'project-progress') candidates.push({ feature, resourceId: resource.id, explicit: true });
    }
    if (resources && !resources.some(r => r.id === legacyId)) continue;
    if (feature.ui?.panels.some(p => p.id === 'continuation' && p.components.length === 1 &&
      p.components[0].type === 'resource' && p.components[0].id === legacyId)) {
      candidates.push({ feature, resourceId: legacyId, explicit: false });
    }
  }
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  return candidates.sort((a, b) => Number(b.explicit) - Number(a.explicit) ||
    compare(a.feature.id, b.feature.id) || compare(a.resourceId, b.resourceId))[0];
}

// Older project plugins also sent an unscoped text hint per continuation.
// Keep unrelated plugins' plain activity labels intact during upgrades.
export function isLegacyContinuation(hint) {
  return !hint?.pluginId && /^[a-f0-9]{64}$/.test(hint?.id) && /^[A-Za-z0-9_-]{1,64} · /.test(hint.label) &&
    ['waiting','ready','queued','running','dispatching','prepared','paused','blocked','stalled','error'].includes(hint.state);
}

// Only the active resource owner can signal workflow status. Ordinary session
// activity, legacy labels and project-wide chat counts are not workflow facts.
export function projectWorkflow(project, source) {
  if (!source || !project.activities?.length) return;
  const states = ['confirmation', 'blocked', 'paused', 'running', 'review', 'waiting'];
  const hints = [];
  for (const hint of project.activities) {
    const p = hint?.progress;
    if (!p || hint.pluginId !== source.feature.pluginId || p.resourceId !== source.resourceId ||
        !project.sessionIds.includes(hint.sessionId) || (hint.projectId && hint.projectId !== project.id) ||
        ![p.running, p.confirmation].every(n => Number.isSafeInteger(n) && n >= 0)) continue;
    const state = p.confirmation ? 'confirmation' : ['blocked','paused','review','waiting'].includes(hint.state)
      ? hint.state : p.running ? 'running' : null;
    if (state) hints.push({ state, label: hint.label === '工作流' ? '' : hint.label });
  }
  if (!hints.length) return;
  hints.sort((a,b) => states.indexOf(a.state) - states.indexOf(b.state));
  return hints;
}
