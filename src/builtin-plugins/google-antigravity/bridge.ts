import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import path from 'node:path';
import { AcpBridge, AcpStartupError, type AcpBridgeExtra, type AcpProxyIssue, type CatalogPoll } from "../../bridges/acp.js";
import type { BridgeOpts } from "../../bridges/types.js";
import { RuntimeEnvironment } from "../../services/runtime-environment.js";

export const ANTIGRAVITY_SERVICE_URL = "https://daily-cloudcode-pa.googleapis.com";
type ResolveProxy = () => Promise<string> | undefined;

export function antigravityProxyUrl(resolution: string): string | undefined {
  // Chromium returns the preferred route first. DIRECT is an explicit bypass.
  const [, scheme, authority] = /^(PROXY|HTTPS|SOCKS5)\s+(\S+)$/.exec(resolution.split(";")[0]?.trim() ?? "") ?? [];
  if (!authority) return;
  try {
    const proxy = new URL(`${scheme === "PROXY" ? "http" : scheme.toLowerCase()}://${authority}`);
    if (!proxy.hostname || proxy.username || proxy.password || proxy.pathname !== "/" && proxy.pathname !== ""
      || proxy.search || proxy.hash) return;
    return proxy.href;
  } catch { return; }
}

function resolveSystemProxy(resolveProxy: ResolveProxy, signal: AbortSignal): Promise<{ proxy?: string; issue?: AcpProxyIssue }> {
  return new Promise(resolve => {
    const finish = (issue?: AcpProxyIssue, proxy?: string) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      resolve({ issue, proxy });
    };
    const cancel = () => finish();
    const timer = setTimeout(() => finish('timeout'), 2000);
    signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve().then(() => signal.aborted ? undefined : resolveProxy()).then(route => {
      if (route === undefined || route.split(';')[0].trim() === 'DIRECT') return finish();
      const proxy = antigravityProxyUrl(route);
      finish(proxy ? undefined : 'unsupported', proxy);
    }).catch(() => finish('failed'));
  });
}

// agy can return a populated session/new despite a failed background poll.
// Read only this launch's default log prefix, before any prompt. Never search
// the log directory, redirect CLI output or expose paths, URLs or error text.
async function observePoll(pid: number, launched: number): Promise<CatalogPoll> {
  const home = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME;
  if (!home || !path.isAbsolute(home)) return 'unknown';
  for (const ms of [launched, launched + 1000]) {
    const stamp = new Date(ms - new Date(ms).getTimezoneOffset() * 60000).toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '_');
    const file = path.join(home, '.gemini', 'antigravity-cli', 'log', `acp-server-${stamp}-${pid}.log`);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.mtimeMs < launched - 1000) return 'unknown';
      const {buffer, bytesRead} = await handle.read(Buffer.alloc(32768), 0, 32768, 0);
      const prefix = buffer.toString('utf8', 0, bytesRead);
      const failure = /^[EW]\d{4} [^\r\n\]]+\] Failed to poll FetchAvailableModels: ([^\r\n]*)\r?\n/m.exec(prefix);
      if (!failure) return /\] Advertising available models to client:/.test(prefix) ? 'no_failure_seen' : 'unknown';
      if (failure[1].endsWith('TLS handshake timeout')) return 'tls_timeout';
      if (/\bEOF$/.test(failure[1])) return 'eof';
      return /(?:timeout|deadline exceeded)$/.test(failure[1]) ? 'timeout' : 'failed';
    } finally { await handle.close(); }
  }
  return 'unknown';
}

export function antigravityOptions(isolated: boolean, resolveProxy?: ResolveProxy, direct = false): AcpBridgeExtra {
  const runtime = new RuntimeEnvironment();
  const command = runtime.resolveCommand("agy");
  if (!command) throw new AcpStartupError('cli_missing');
  const inherited = runtime.commandEnvironment();
  // Isolated CLI processes need normal OS/login/proxy settings, not the host's other API keys,
  // alpha access token, Node preload options, or agent-sh home override.
  const env = isolated ? Object.fromEntries(Object.entries(inherited).filter(([key]) =>
    /^(PATH|HOME|USER|LOGNAME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|PROGRAMFILES(\(X86\))?|PATHEXT|TEMP|TMP|TMPDIR|LANG|LANGUAGE|LC_[A-Z_]+|TZ|XDG_(CONFIG|DATA|CACHE|STATE)_HOME|XDG_RUNTIME_DIR|DBUS_SESSION_BUS_ADDRESS|HTTPS?_PROXY|ALL_PROXY|NO_PROXY|SSL_CERT_FILE|SSL_CERT_DIR)$/i.test(key)
  )) : inherited;
  for (const key of ["AGY_ADC_AUTH", "GEMINI_API_KEY", "GOOGLE_API_KEY", "GOOGLE_CLOUD_API_KEY", "GOOGLE_GENAI_USE_VERTEXAI", "GOOGLE_APPLICATION_CREDENTIALS"]) {
    delete env[key];
  }
  if (direct) {
    for (const key of Object.keys(env)) if (/^(https?|all|no)_proxy$/i.test(key)) delete env[key];
    env.NO_PROXY = '*';
    resolveProxy = undefined;
  }
  const proxyResolver = resolveProxy;
  const antigravity: { proxyIssue?: AcpProxyIssue; observePoll?: typeof observePoll } = isolated ? { observePoll } : {};
  return {
    command, args: ["acp"], env, antigravity,
    prepareEnv: proxyResolver && !env.HTTPS_PROXY && !env.https_proxy ? async signal => {
      // A failed lookup still permits the existing fallback. Report it only as a
      // separate observation if startup fails, never as the cause of that failure.
      const { proxy, issue } = await resolveSystemProxy(proxyResolver, signal);
      antigravity.proxyIssue = issue;
      if (proxy) env.HTTPS_PROXY = proxy;
      return env;
    } : undefined,
  };
}

export function createAntigravityBridge(opts: BridgeOpts, resolveProxy?: ResolveProxy): AcpBridge {
  return new AcpBridge({
    cwd: opts.cwd,
    isRestored: opts.isRestored,
    restoreBackend: opts.restoreBackend,
    restoreState: opts.restoreState,
    extra: { ...antigravityOptions(false, resolveProxy) },
  });
}
