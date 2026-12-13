# <img src="web/assets/brand/icon.svg" width="36" alt=""> alpha

Desktop and mobile start in Ivory or Graphite based on your system appearance. Use the theme button to cycle through both and Atlas Blue. Each device remembers your choice.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="web/assets/brand/graphite.jpg">
  <img src="web/assets/brand/ivory.jpg" alt="alpha workspace with project members, conversations and team progress">
</picture>

[Download for macOS, Windows or Linux](https://alpha.aihao.world/#download) · [Mobile workspace](https://alpha.aihao.world/mobile/) · [v0.0.4 source](https://github.com/firslov/alpha/tree/v0.0.4)

**New in 0.0.4:** Desktop Control on macOS recognizes Safari in its system location. Refresh the app list without losing selections, or choose a local `.app`. Review and save the list before using it. Adding an app does not approve control requests.

**Codex quota:** Enable Provider balance and click the Codex quota beside the model to see remaining usage, reset times and credits when available. On mobile, connect to an updated desktop and tap the quota above the composer. This release also improves project grouping, long mobile titles and sticky task lists.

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

1. Configure a provider with your own API credentials or use supported Codex sign-in. Choose a model and a working directory for your first conversation. Provider usage limits and charges apply.
2. Ask the agent to inspect a file. Follow streaming replies, expand tool calls, preview files and review approval requests. Queue follow-ups or steer an active turn. Search or reopen previous conversations to resume work.
3. For parallel work, group conversations in a project. Give members distinct tasks and review their deliveries. Use [custom subagents](docs/custom-subagents.md) for reusable roles within a session.

Extensions can add scheduled tasks, voice input, browser automation and personal memory. Availability depends on installation, configuration and platform permissions. Review the [installation guide](docs/plugin-installation.md) before enabling third-party code.

### Mobile access

Open **Mobile Access** on the desktop, register or sign in, name the computer and authorize only the directories you need. Save your recovery code before closing the app. On your phone, open <https://alpha.aihao.world/mobile/>, sign in with the same account and select the computer and conversation. The desktop still runs the tasks and holds the files. Keep it awake, online and running alpha.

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
