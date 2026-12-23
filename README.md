# <img src="web/assets/brand/icon.svg" width="36" alt=""> alpha

Run AI agents on your computer. Follow tasks, review permission requests and share replies from your phone.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="web/assets/brand/graphite.jpg">
  <img src="web/assets/brand/ivory.jpg" alt="alpha workspace with project members, conversations and team progress">
</picture>

[Download for macOS, Windows or Linux](https://alpha.aihao.world/#download) · [Mobile workspace](https://alpha.aihao.world/mobile/) · [v0.1.3 source](https://github.com/firslov/alpha/tree/v0.1.3)

**New in 0.1.3:** Antigravity quota follows the selected model. Fixes cover queue cancellation, interrupted collaboration messages and duplicate remote requests after receipt corruption. [Release notes](CHANGELOG.md)

**Usage limits:** Enable Provider balance on the desktop, then click the Codex or Google Antigravity quota beside the model to see the percentage remaining and reset time. Codex also shows credits when available.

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

## Work with agents

1. Configure an API provider, use Codex sign-in, or select [Antigravity](#antigravity). Choose a model and a working directory for your first conversation. Provider usage limits and charges apply.
2. Ask the agent to inspect a file. Follow streaming replies, expand tool calls, preview files and review approval requests. Queue follow-ups or steer an active turn. Search or reopen previous conversations to resume work.
3. For work that needs separate conversations, group them in a project. Give members distinct tasks and review their deliveries.

Within a conversation, the main model decides whether to delegate, which roles and scopes to use, and when to run tasks in parallel or resume them. Native `spawn_agent` roles (`plan`, `explore`, `reviewer`, `research`, `worker`) inherit the conversation’s model and supported reasoning options. There is no separate subagent menu. The model can use a [custom role](docs/custom-subagents.md) temporarily; saving it or preauthorizing writes to specific files requires your explicit request and manual approval.

Use `/background [toolCallId]` to move running tools to the background. Jobs do not wake the conversation: list them with `/jobs`, then use `/jobs output <id>` or `/jobs cancel <id>`. Preview bundled workflows with `/workflow dry-run review-loop` or `/workflow dry-run research --question "Which tests cover retries?"`.

Extensions can add scheduled tasks, voice input, browser automation and personal memory. Availability depends on installation, configuration and platform permissions. Review the [installation guide](docs/plugin-installation.md) before enabling third-party code.

### Antigravity

Install [Antigravity CLI](https://antigravity.google/docs/cli/acp/) and sign in with `agy acp --login`. Choose an available model and thinking level under **Google Antigravity** in the conversation’s model picker. New Antigravity chats default to the CLI’s current model. If discovery fails, check sign-in and retry. Existing `antigravity-auto` chats remain supported. Ordinary project members can have their own selections. Usage counts against the signed-in CLI account; no Gemini API key is needed. Choose a listed provider model for project collaboration. Standalone Google chat is separate. Former text-only project reviews remain available as read-only history.

alpha sends the current conversation, including relevant history, images and tool results, to the CLI. It exposes the tools available to this agent via a per-turn MCP server. Calls through that server use alpha's normal permissions and workflow limits. The CLI starts in a temporary directory with its sandbox enabled, but it is still an external agent: its native tools are not guaranteed to be disabled. Use only with a trusted CLI. If your CLI cannot connect to session MCP servers, alpha reports the error instead of silently switching providers.

Both eager and lazy MCP tools are supported. Enable Provider balance to see the remaining quota and reset time on desktop and compatible mobile clients via `agy usage --json` (CLI 1.5.22+). This makes no model request. Refresh after switching Google accounts. Collaboration usage includes cache reads in input and reasoning in output; missing historical details are not treated as zero.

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
