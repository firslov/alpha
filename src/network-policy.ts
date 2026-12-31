import { AsyncLocalStorage } from 'node:async_hooks';
import { channel } from 'node:diagnostics_channel';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import { Agent } from 'undici';
import { updateSettingsFile } from './settings-store.js';

const selectedPolicy = channel('alpha:network:policy');
const KEY = 'ashub.network';
export interface NetworkPolicy { proxyEnabled: boolean; sessions: Record<string, boolean> }
const context = new AsyncLocalStorage<string>();
// Process-wide direct pool shared by per-session opt-outs and local transports.
export const direct = new Agent();
const policyFile = () => path.join(process.env.AGENT_SH_HOME ? path.resolve(process.env.AGENT_SH_HOME) : path.join(os.homedir(), '.alpha'), 'settings.json');
const sessionId = /^[0-9a-f]{4,32}$/;
function normalizePolicy(data: Partial<NetworkPolicy> | undefined): NetworkPolicy {
  const sessions: Record<string, boolean> = {};
  if (data?.sessions && typeof data.sessions === 'object') {
    for (const [id, value] of Object.entries(data.sessions)) {
      if (sessionId.test(id) && typeof value === 'boolean') sessions[id] = value;
    }
  }
  return { proxyEnabled: data?.proxyEnabled !== false, sessions };
}
export function readNetworkPolicy(file = policyFile()): NetworkPolicy {
  let data;
  try { data = JSON.parse(fs.readFileSync(file, 'utf8'))[KEY]; } catch {}
  return normalizePolicy(data);
}
export function writeNetworkPolicy(enabled: boolean | null, session?: string, file = policyFile()): NetworkPolicy {
  // A best-effort reread can turn a transient failure into persisted defaults.
  let policy!: NetworkPolicy;
  updateSettingsFile(file, data => {
    policy = normalizePolicy(data[KEY]);
    if (session) {
      if (enabled === null) {
        if (!Object.hasOwn(policy.sessions, session)) return null;
        delete policy.sessions[session];
      } else if (sessionId.test(session)) policy.sessions[session] = enabled;
    } else policy.proxyEnabled = enabled !== false;
    return { ...data, [KEY]: policy };
  });
  return policy;
}
export function withNetworkSession<T>(id: string | undefined, run: () => T): T {
  return context.run(id || '', run);
}

// Codex's local HTTP conversion server has a separate async context. Match its
// upstream URL AND session header, never apply a different conversation's mode.
const endpoints = new Map<string, Map<string, number>>();
export function registerNetworkEndpoint(url: string, id: string): () => void {
  url = new URL(url).href;
  const sessions = endpoints.get(url) ?? new Map<string, number>();
  endpoints.set(url, sessions); sessions.set(id, (sessions.get(id) ?? 0) + 1);
  let active = true;
  return () => {
    if (!active) return; active = false;
    const count = (sessions.get(id) ?? 0) - 1;
    if (count > 0) sessions.set(id, count); else sessions.delete(id);
    if (!sessions.size) endpoints.delete(url);
  };
}
export function createPolicyFetch(proxied: typeof fetch, nodeFetch: typeof fetch, read = readNetworkPolicy): typeof fetch {
  // Match fetch: invalid input (including malformed headers) rejects the promise.
  return async (input, init) => {
    let url = input instanceof Request ? input.url : String(input);
    try { url = new URL(url).href; } catch { /* Let fetch report invalid URLs. */ }
    // Inspect and forward the same headers: init.headers may be a one-shot iterator.
    const supplied = init?.headers;
    const headers = supplied !== undefined ? new Headers(supplied) : input instanceof Request ? input.headers : undefined;
    if (supplied !== undefined) init = { ...init, headers };
    const headerId = headers?.get('session_id');
    const ownerId = headerId?.replace(/:(?:background|compact|subagent:(?:sa?\d+|sync-\d+))$/, '');
    const id = ownerId && endpoints.get(url)?.has(ownerId) ? ownerId : context.getStore();
    const policy = read();
    const enabled = (id ? policy.sessions[id] : undefined) ?? policy.proxyEnabled;
    // Explicit dispatcher bypasses the environment proxy without mutating global
    // state. In-flight requests keep their transport; later requests use the new mode.
    if (selectedPolicy.hasSubscribers) selectedPolicy.publish(enabled ? 'default' : 'direct');
    return enabled ? proxied(input, init) : nodeFetch(input, { ...init, dispatcher: direct } as RequestInit);
  };
}
