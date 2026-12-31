import { mkdtempSync, realpathSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AcpBridge, AcpStartupError, CatalogNetworkError, type AcpBridgeExtra } from '../../bridges/acp.js';
import type { IntegrationModel, IntegrationModule } from '../../integrations.js';
import { readNetworkPolicy } from '../../network-policy.js';
import { antigravityOptions, ANTIGRAVITY_SERVICE_URL } from './bridge.js';

// A Gemini API key and an agy subscription can offer identically named models.
// Never let an unqualified subagent override or a restored ID change transports.
const prefix = 'antigravity/';
const efforts = ['low', 'medium', 'high', 'xhigh'];
function family(id: string) {
  const suffix = id.slice(id.lastIndexOf('-') + 1);
  return id.includes('-') && efforts.includes(suffix) ? id.slice(0, -suffix.length - 1) : id;
}

function groupModels(available: string[], current?: string): IntegrationModel[] {
  const groups = new Map<string, Set<string>>();
  for (const id of available) {
    if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,127}$/.test(id)) continue;
    const base = family(id);
    if (!groups.has(base)) groups.set(base, new Set());
    groups.get(base)!.add(id);
  }
  return [...groups].map(([base, ids]) => ({
    id: prefix + base, modalities: ['text', 'image'],
    ...(current && ids.has(current) ? { current: true as const } : {}),
    reasoningLevels: efforts.filter(level => ids.has(`${base}-${level}`)),
  }));
}

export const readModels: NonNullable<IntegrationModule['readModels']> = async (resolveProxy, signal) => {
  try { return await probeModels(resolveProxy, signal); }
  catch (error) {
    // Only retry a definitively failed, tool-free lookup. The original outer
    // deadline covers cleanup, backoff and both probes. Never retry a prompt.
    if (!(error instanceof CatalogNetworkError)) throw error;
    await delay(350, undefined, { signal });
    return probeModels(resolveProxy, signal);
  }
};

const probeModels: typeof readModels = async (resolveProxy, signal) => {
  signal.throwIfAborted();
  let cwd: string | undefined;
  let models: IntegrationModel[] = [];
  let reportWindow!: (size: number) => void;
  const initialWindow = new Promise<number>(resolve => { reportWindow = resolve; });
  let bridge: AcpBridge | undefined;
  const stop = () => bridge?.terminate();
  try {
    const options = antigravityOptions(true, () => resolveProxy(ANTIGRAVITY_SERVICE_URL), !readNetworkPolicy().proxyEnabled);
    cwd = mkdtempSync(path.join(realpathSync(tmpdir()), 'alpha-agy-catalog-'));
    // Inspect session/new only. Returning undefined leaves the CLI selection untouched.
    bridge = new AcpBridge({ cwd, extra: {
      ...options, args: ['acp', '--sandbox', '--include-default-customizations=false', '--disable-telemetry'],
      denyPermissions: true, mcpServers: [],
      modelTurn: {
        update: () => {},
        initialContextWindow: reportWindow,
        model(current, available) {
          models = groupModels(available, current);
          return undefined;
        },
      },
    } satisfies AcpBridgeExtra });
    signal.addEventListener('abort', stop, { once: true });
    await bridge.ready();
    signal.throwIfAborted();
    if (!models.length) throw new AcpStartupError('catalog_empty');
    // agy sends usage_update just after session/new, not in availableModels.
    // Wait only on this shared lookup, never on an interactive model request.
    const active = models.find(model => model.current);
    if (active) {
      const size = await Promise.race([initialWindow, delay(150, undefined, { signal, ref: false })]);
      if (size) active.contextWindow = size;
    }
    return models;
  } catch (error) {
    signal.throwIfAborted();
    throw error instanceof AcpStartupError ? error : new AcpStartupError('catalog');
  } finally {
    signal.removeEventListener('abort', stop);
    stop();
    if (cwd) await rm(cwd, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
};

// Discovery is advisory. Resolve against this exact ACP session before any
// prompt is sent, including after an account change or a stale menu selection.
export function selectModel(model: string, effort?: string, preferredEffort?: string) {
  return (current: string | undefined, available: string[]) => {
    if (model === 'antigravity-auto' && !effort) return;
    const base = model === 'antigravity-auto' && current ? family(current)
      : model.startsWith(prefix) ? model.slice(prefix.length) : model;
    if (!available.length) throw new AcpStartupError('catalog_empty');
    const choices = available.filter(id => family(id) === base);
    if (!choices.length) throw Error(`ACP model is not available: ${model}`);
    const level = effort ?? preferredEffort;
    if (level && efforts.includes(level) && choices.includes(`${base}-${level}`)) return `${base}-${level}`;
    if (effort) throw Error('Antigravity thinking level is unavailable. Refresh the model list or select Default.');
    if (current && choices.includes(current)) return current;
    if (choices.includes(base)) return base;
    return choices[0];
  };
}
