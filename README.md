# <img src="web/assets/brand/icon.svg" width="36" alt=""> alpha

Run AI agents on your computer. Follow tasks, review permission requests and share replies from your phone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="web/assets/brand/graphite.jpg">
  <img src="web/assets/brand/ivory.jpg" alt="alpha workspace with project members, conversations and team progress">
</picture>

[Download for macOS, Windows or Linux](https://alpha.aihao.world/#download) · [Mobile workspace](https://alpha.aihao.world/mobile/) · [v0.3.1 source](https://github.com/firslov/alpha/tree/v0.3.1)

**New in 0.3.1:** Ask a vision model to read a chart in the built-in desktop browser, even when it uses Canvas or WebGL. This release also improves Codex streaming, restores images after reconnecting and stops runaway tool arguments before the batch runs. [Release notes](CHANGELOG.md)

**Usage limits:** Balance checks are built in. Click the Codex or Google Antigravity quota beside the model to see the percentage remaining and reset time. Codex also shows credits when available.

**Appearance:** Choose Ivory, Graphite or Atlas Blue on desktop. The mobile workspace follows your device’s light or dark mode automatically.

English · [简体中文](README_CN.md)

alpha is a local workspace for AI agents. Run `agent-sh` sessions or connect a compatible ACP backend, then use the Electron desktop app or a local browser to follow the work. alpha grew out of asHub, whose repository is now private. Independent versioning starts at v0.0.1.

Desktop data lives in `~/.alpha`.

## Installing on macOS

Drag alpha.app into Applications. If Apple cannot verify it, try **System Settings → Privacy & Security → Open Anyway** first. Only after verifying the source and integrity of the download, you can remove quarantine for this app in Terminal:

```bash
xattr -dr com.apple.quarantine /Applications/alpha.app
open /Applications/alpha.app
```

## Run from source

Use npm and Node.js 22.23.3 (see [.nvmrc](.nvmrc)). The root package accepts Node.js `>=22.12.0 <26`. From the project root:

```sh
npm ci
npm run build
npm start
```

Open `http://127.0.0.1:7879` in a local browser. If the port is busy, use `npm start -- --port 8080` and open the corresponding address. Keep the service on loopback; mobile access does not require exposing this port.

For the desktop app, run `npm run electron:dev` instead of `npm start`. It builds the host first and also builds the desktop-control helper on macOS.

### Self-debugging (development only)

Quit the existing desktop instance, then run `npm run electron:dev -- --self-debug` from a trusted alpha checkout. In the main desktop window, open an agent conversation rooted at that checkout. Ask it to use `alpha_restart` after editing, specifying the reason and next checks. A successful build stages a runtime snapshot; after the reply finishes and history saves, the supervisor restarts the desktop and starts one new turn in that same conversation. The resumed turn uses the configured provider and may incur usage. Keep the terminal open.

Other busy conversations, cancellation, new input or build failure block the handoff. A failed candidate startup gets one fallback to the previous runtime, not a source or dependency rollback. The supervisor keeps tickets in memory, allows five handoffs per launch and never resumes after a normal user quit. Review terminal diagnostics if a handoff stops. Do not change dependencies or the launcher during a run. Normal desktop, web and packaged launches do not enable the tool.

## Work with agents

1. Configure an API provider, use Codex sign-in, or select [Antigravity](#antigravity). Choose a model and a working directory for your first conversation. Provider usage limits and charges apply.
2. Ask the agent to inspect a file. Follow streaming replies, expand tool calls, preview files and review approval requests. Queue follow-ups or steer an active turn. Search or reopen previous conversations to resume work.
3. For work that needs separate conversations, group them in a project. Give members distinct tasks and review their deliveries.

Within a conversation, the main model decides whether to delegate, which roles and scopes to use, and when to run tasks in parallel or resume them. Native `spawn_agent` roles (`plan`, `explore`, `reviewer`, `research`, `worker`) inherit the conversation’s model and, by default, its reasoning effort. New tasks use standard speed unless you explicitly request Codex Fast. A single task or individual entries in `tasks` can specify a supported effort and priority, e.g. `thinking: "low", fast: true`. Priority may consume more quota and requires one confirmation per batch. Resumes retain effort but use standard speed. There is no separate subagent menu. The model can use a [custom role](docs/custom-subagents.md) temporarily; saving it or preauthorizing writes to specific files requires your explicit request and manual approval.

Use `/background [toolCallId]` to move running tools to the background. Jobs do not wake the conversation: list them with `/jobs`, then use `/jobs output <id>` or `/jobs cancel <id>`. Preview bundled workflows with `/workflow dry-run review-loop` or `/workflow dry-run research --question "Which tests cover retries?"`.

Extensions can add scheduled tasks, voice input, browser automation and personal memory. Availability depends on installation, configuration and platform permissions. Review the [installation guide](docs/plugin-installation.md) before enabling third-party code.

### Reading charts in the desktop browser

Open an approved page with a vision-capable model and ask, for example, “Zoom in on the light curve. Describe the dips without clicking anything.” Screenshots are on by default, go to the model and remain in the conversation history. Use the eye button in the web pane to turn vision off. Crop to the chart and mask sensitive text; automatic masking cannot catch everything. Saving a PNG or sending a Canvas gesture requires manual confirmation. [Browser controls](examples/extensions/browser-automation/README.md)

### Codex streaming

For the built-in ChatGPT Codex endpoint, `ALPHA_CODEX_TRANSPORT=auto` (default) tries WebSocket first and falls back to HTTP/1.1 SSE if the upgrade is unavailable. A reused connection sends only new items when the prior response, full history prefix and request settings match. Other providers, custom endpoints and the UI's local SSE connection are unchanged.

To compare routes, set `ALPHA_CODEX_TRANSPORT=http1` (no WebSocket) or `ALPHA_CODEX_TRANSPORT=legacy` (previous network path, no adaptive header queue) **before starting the host**. Both follow conversation network settings. An unsupported or unresolved desktop proxy route stays on the system transport, not an implicit direct connection. After a failed model upload the transport does not independently resend it; the existing retry budget and partial-output protection still apply.

Inspect `logs/requests.jsonl` and `logs/child-timing.jsonl` under the alpha data directory. Compare terminal outcomes by `transport`, `fallback`, `activeHeaders` and `headerQueueMs`. `wireBytes` measures submitted JSON, not TCP traffic or token charges. `wsReused` and `incremental` are separate: a reused socket may carry the full request.

### Antigravity

Install [Antigravity CLI](https://antigravity.google/docs/cli/acp/) and sign in with `agy acp --login`. Choose an available model and thinking level under **Google Antigravity** in the conversation’s model picker. New Antigravity chats default to the CLI’s current model. If discovery fails, check sign-in and retry. Existing `antigravity-auto` chats remain supported. Ordinary project members can have their own selections. Usage counts against the signed-in CLI account; no Gemini API key is needed. Choose a listed provider model for project collaboration. Standalone Google chat is separate. Former text-only project reviews remain available as read-only history.

alpha sends the current conversation, including relevant history, images and tool results, to the CLI. It exposes the tools available to this agent via a per-turn MCP server. Calls through that server use alpha's normal permissions and workflow limits. The CLI starts in a temporary directory with its sandbox enabled, but it is still an external agent: its native tools are not guaranteed to be disabled. Use only with a trusted CLI. If your CLI cannot connect to session MCP servers, alpha reports the error instead of silently switching providers.

Both eager and lazy MCP tools are supported. Desktop and compatible mobile clients show the remaining quota and reset time via `agy usage --json` (CLI 1.5.22+). This makes no model request. Refresh after switching Google accounts. Collaboration usage includes cache reads in input and reasoning in output; missing historical details are not treated as zero.

### Mobile access

Open **Mobile Access** on the desktop, register or sign in, name the computer and authorize only the directories you need. Save your recovery code before closing the app. On your phone, open <https://alpha.aihao.world/mobile/>, sign in with the same account and select the computer and conversation. The desktop still runs the tasks and holds the files. Keep it awake, online and running alpha.

- **Check usage:** In a supported conversation, tap the quota above the composer for Codex or Google Antigravity usage details.
- **Share a reply:** Tap the share icon below a reply to preview and save it as an image. Only the selected reply is included. Check it for sensitive information before sharing.

## Development checks

After the initial build, run these from the root. See [package.json](package.json) for the complete script list.

| Command | Scope |
| --- | --- |
| `npm run typecheck` / `npm run typecheck:web` | Check host and web client types separately. |
| `npm test` | Run `test:main`, `test:architecture` and `test:routing` in sequence. |
| `npm run test:http` | Exercise HTTP endpoints, including projects, queues and plugins. |
| `npm run test:kernel` | Rebuild and check kernel compatibility, provider integrations and plugin runtime. |

The mobile gateway has its own [package](remote/package.json) and requires Node.js 22.13.0 or newer. To develop it locally, run `npm ci` in `remote/`, then `npm test` for its default suite or `npm start` for the gateway. You do not need to run a gateway to use the hosted mobile page.

## Source map

| Path | Contents |
| --- | --- |
| `src/cli.ts`, `src/hub.ts` | Local service entry point and host setup. |
| `src/bridges/`, `src/services/`, `src/transport/` | Agent adapters, session and project logic, HTTP and event streams. |
| `src/history/`, `src/workflows/` | Replay, context compaction, Python and debugging workflows. |
| `web/`, `electron/` | Shared client and desktop shell, including native file and browser integration. |
| `src/remote/`, `remote/` | Outbound desktop connector, gateway and mobile web client. |
| `src/extensions/`, `examples/extensions/` | Extension host interfaces and example implementations. |
| `scripts/`, `tests/`, `benchmarks/`, `docs/` | Build tools, regression suites, evaluations and design notes. |

## Compatibility and license

Keep existing protocol identifiers and the `ashub-plugin.json` manifest name unchanged for compatibility. See the [plugin host API](docs/plugin-host-api.md).

[MIT License](LICENSE) · Copyright (c) 2024-2026 firslov
