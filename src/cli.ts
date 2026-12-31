/**
 * alpha CLI entrypoint.
 *
 *   alpha                                 # default: in-process ash
 *   alpha --port 8080
 *   alpha --backend acp --cmd "claude-code-acp"
 */
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { HubOpts } from "./hub.js";
import type { BridgeFactory } from "./bridges/types.js";

// Check before loading any runtime dependencies: on Node 26, the built-in
// fetch does not use the proxy dispatcher configured by our installed Undici.
const nodeVersion = process.versions.node;
// The engines range excludes prereleases; a '-' in build metadata is fine.
const [release] = nodeVersion.split("+");
const [nodeMajor, nodeMinor] = release.split(".").map(Number);
if (release.includes("-") || !((nodeMajor === 22 && nodeMinor >= 12) || (nodeMajor > 22 && nodeMajor < 26))) {
  console.error(`[alpha] Unsupported Node.js ${nodeVersion}. The alpha CLI requires Node.js >=22.12.0 <26. Use Node.js 22 or 24.`);
  process.exit(1);
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

interface Args {
  port: number;
  host: string;
  webRoot: string;
  backend: "ash" | "acp";
  cmd: string;
  model?: string;
  provider?: string;
}

function parseArgs(): Args {
  const args = process.argv.slice(2);
  const out: Args = {
    port: 7879,
    host: "127.0.0.1",
    webRoot: path.join(REPO_ROOT, "web"),
    backend: "ash",
    cmd: "agent-sh-acp",
  };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--help" || a === "-h") { printHelp(); process.exit(0); }
    const value = () => {
      const v = args[++i];
      if (!v?.trim() || v.startsWith("--") || v === "-h") { console.error(`missing value for ${a}`); process.exit(2); }
      return v;
    };
    if (a === "--port") {
      const v = value();
      if (!/^\d+$/.test(v) || Number(v) > 65535) { console.error("expected --port 0–65535"); process.exit(2); }
      out.port = Number(v);
    } else if (a === "--host") out.host = value();
    else if (a === "--web") out.webRoot = path.resolve(value());
    else if (a === "--backend") {
      const v = value();
      if (v !== "ash" && v !== "acp") { console.error(`unknown backend: ${v}`); process.exit(2); }
      out.backend = v;
    } else if (a === "--cmd") out.cmd = value();
    else if (a === "--model") out.model = value();
    else if (a === "--provider") out.provider = value();
  }
  return out;
}

function printHelp(): void {
  console.log(`alpha — supervise headless agent sessions over HTTP

Usage:
  alpha [options]

Options:
  --backend ash|acp     Bridge implementation (default ash)
  --port N              HTTP port (default 7879)
  --host HOST           Bind host (default 127.0.0.1)
  --web PATH            Static web root (default ./web)
  --model NAME          Model override (ash backend)
  --provider NAME       Provider override (ash backend)
  --cmd "CMD ARGS"      Spawn command for acp backend (default "agent-sh-acp")
  -h, --help            Show this help

Backends:
  ash   In-process agent-sh kernel. No subprocess; one less hop.
  acp   Spawn a JSON-RPC ACP child (agent-sh-acp, claude-code, etc.) per session.

Endpoints:
  GET  /                 Open the web workspace without creating a session
  GET  /sessions         JSON list of live sessions
  POST /sessions         Spawn a new session   { cwd?: string }
  GET  /<id>/            Web UI for session <id>
  GET  /<id>/events      SSE event stream
  POST /<id>/submit      Submit a query        { query: string }
  DELETE /<id>/          Close session
`);
}

/** Split a command string respecting double quotes. */
function splitCommand(input: string): { command: string; args: string[] } {
  const args: string[] = [];
  let current = "";
  let inQuotes = false, hasArgument = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '"') {
      inQuotes = !inQuotes;
      hasArgument = true;
    } else if (ch === ' ' && !inQuotes) {
      if (hasArgument) { args.push(current); current = ""; hasArgument = false; }
    } else {
      hasArgument = true;
      current += ch;
    }
  }
  if (hasArgument) args.push(current);
  const command = args.shift() ?? "";
  return { command, args };
}

function makeFactory(args: Args): BridgeFactory {
  if (args.backend === "ash") {
    return (opts) => new AshBridge({ ...opts, model: opts.model ?? args.model, provider: opts.provider ?? args.provider });
  }
  const { command, args: spawnArgs } = splitCommand(args.cmd);
  return (opts) => new AcpBridge({ ...opts, extra: { command, args: spawnArgs } });
}

const args = parseArgs();

const { loadHostRuntime } = await import("./host-runtime.js");
const { startHub, AshBridge } = await loadHostRuntime();
const { AcpBridge } = await import("./bridges/acp.js");

const opts: HubOpts = {
  port: args.port,
  host: args.host,
  webRoot: args.webRoot,
  makeBridge: makeFactory(args),
};

const { shutdown } = startHub(opts);

let _shuttingDown = false;
async function gracefulExit(): Promise<void> {
  if (_shuttingDown) return;
  _shuttingDown = true;
  try { await shutdown(); }
  catch (error) {
    console.error('[alpha] shutdown failed:', error);
    return process.exit(1);
  }
  process.exit(0);
}
process.on("SIGINT", () => { void gracefulExit(); });
process.on("SIGTERM", () => { void gracefulExit(); });
