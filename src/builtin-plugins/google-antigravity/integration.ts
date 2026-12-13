import type { IntegrationModule } from '../../integrations.js';
import { createAntigravityBridge, ANTIGRAVITY_SERVICE_URL } from './bridge.js';

export const createBackend: NonNullable<IntegrationModule['createBackend']> = resolveProxy => ({
  kind: 'antigravity', defaultTitle: 'Antigravity', label: 'Google Antigravity', providerLabel: 'Google', switchFromAgent: true,
  makeBridge: opts => createAntigravityBridge(opts, () => resolveProxy(ANTIGRAVITY_SERVICE_URL)),
  project: { id: 'google-antigravity', label: 'Google Antigravity (Experimental)', taskProfile: 'inline-review' },
});
