import { AcpBridge, type AcpBridgeExtra } from "../../bridges/acp.js";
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

function resolveSystemProxy(resolveProxy: ResolveProxy, signal: AbortSignal): Promise<string | undefined> {
  return new Promise(resolve => {
    const finish = (proxy?: string) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", fallback);
      resolve(proxy);
    };
    const fallback = () => finish();
    const timer = setTimeout(fallback, 2000);
    signal.addEventListener("abort", fallback, { once: true });
    Promise.resolve().then(() => signal.aborted ? undefined : resolveProxy()).then(finish, fallback);
  });
}

export function antigravityOptions(isolated: boolean, resolveProxy?: ResolveProxy, direct = false): AcpBridgeExtra {
  const runtime = new RuntimeEnvironment();
  const command = runtime.resolveCommand("agy");
  if (!command) throw new Error("Antigravity CLI (agy) is missing. Install it and run agy acp --login.");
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
  return {
    command, args: ["acp"], env,
    promptFormat: "text",
    emitCancelledEvent: true,
    initializeTimeoutMessage: "Antigravity session startup timed out. Check your Google sign-in and system proxy, then try again.",
    formatRpcError: error => error.code === -32000 && /auth|sign.in|log.in/i.test(error.message)
      ? "Sign in to Antigravity with your Google account in Terminal using agy acp --login, then try again."
      : error.message,
    prepareEnv: proxyResolver && !env.HTTPS_PROXY && !env.https_proxy ? async signal => {
      // The CLI is a subprocess and needs Chromium's current route in its own environment.
      const proxy = antigravityProxyUrl(await resolveSystemProxy(proxyResolver, signal) ?? "");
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
