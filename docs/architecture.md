# Core and extension architecture

alpha owns the durable conversation model, project membership, host authorization, rendering shell and platform integration. Optional workflows use those primitives rather than inventing a second conversation store or an approval bypass. The agent-sh kernel remains responsible for model providers, tools and per-conversation execution.

## Execution boundary (agent-sh 0.18.1)

The dependency is pinned to the [official npm release](https://www.npmjs.com/package/agent-sh/v/0.18.1), commit `17d8ec2f4c9983a1731cac0046f78cc3372b34c5`. Keep the exact version and registry integrity in the lockfile; no local tarball is required. `scripts/patch-agent-sh.cjs` applies alpha's deltas **after** installation; never repack a patched `node_modules` tree. Verify refreshes with a clean install, `npm run build`, `npm run test:kernel` and `npm run test:network:built`.

- A transport attempt is not a turn. The bridge retains local model tool receipts until the owning turn or child finishes, independently of request cancellation. Codex and local transports retain their own timeouts.
- The Hub owns turn admission. Background jobs do not wake the model; `/jobs` lists them and `/jobs cancel <id>` cancels one. A busy job blocks idle-only project operations, not foreground input.
- agent-sh runs subagents directly, without a separate alpha scheduler. Use `spawn_agent({agent:'explore',task:'Locate the parser'})` for one task or `spawn_agent({tasks:[{agent:'explore',task:'Locate the parser'},{agent:'reviewer',task:'Review test coverage'}]})` for independent tasks. The child ID appears in `[subagent s1]` or a batch heading such as `## [1] explore · s1`. `spawn_agent({resume:'s1'})` reads the last answer; add a nonempty `task` to continue within the original scope and budget. For separate calls continuing the same checkpoint, the first to save a result keeps the ID; other successful branches receive new IDs. Children are not automatically restored after restart. Add `background:true` to run in the background; use `jobs` to read, wait for or cancel the job.
- Ordinary `spawn_agent` tasks inherit the conversation’s model and supported reasoning options. Native role step limits and host safety caps apply. Legacy global subagent overrides are retained but ignored; there is no manual override menu. Permissions and usage accounting remain in effect.
- Host concurrency limits (`concurrency` per run, `globalConcurrency` across runs) accept provider, model or `provider:model` keys. Positive integer limits are capped at 10. `workflowRetryMinutes` sets a retry window only for eligible HTTP workflow stages (default 0, maximum 15 minutes).
- The old `agentswarm` DAG, paged batch cursors, steering and cached redispatch interfaces are retired. Use project workflows for dependencies.
- `subagent_custom` retains alpha’s project-save authorization checks and delegates execution to agent-sh. Project member dispatch, `workflow_debug` and `workflow_python` remain separate interfaces.
- `/codex-switch` lists signed-in profiles. `/codex-switch <name>` selects one for this conversation, including its quota and restoration. Only the name is stored in session metadata. A new profile must first be signed in using the same configuration directory.
- Native Anthropic Messages uses `ANTHROPIC_API_KEY` or `providers.anthropic.apiKey`. Configure the native catalog or upstream URL under `anthropic-provider`. An explicit compatible endpoint in `providers.anthropic.baseURL` remains a separate, user-managed configuration.

## Layers

| Layer | Responsibilities | Location |
| --- | --- | --- |
| Host startup | Bootstrap the runtime in a fixed order; bind only services supplied by the host | `src/host-runtime.ts`, `electron/host-services.cjs` |
| Composition and legacy adapters | Construct per-Hub services; retain existing HTTP/Bridge contracts | `src/hub.ts` |
| Core services | Session registry, creation/restoration, model configuration, project commands and source-bound host operations | `src/services/` |
| Runtime environment | Bounded external-tool discovery, fixed-argument version probes and setup path injection without mutating global PATH | `src/services/runtime-environment.ts` |
| Transport | Versioned host queries/events, project and optional feature HTTP adapters | `src/transport/` |
| Application extensions | One lifecycle per Hub, installed manifest discovery, enable state, compatibility and cleanup | `src/extensions/` |
| Session extensions | Register tools/providers with each agent-sh kernel, bind host calls to the requesting conversation | `src/plugin-runtime.ts`, `src/bridges/ash.ts` |
| Frontend extensions | Bundled lazy modules and validated declarative contributions using existing theme/layout | `web/js/extensions/` |
| Remote adapter | One application-owned connector; permission-filtered remote protocol | `src/remote/` |

Services do not import the Hub or frontend. They receive explicit ports for persistence, bridge calls and notifications. Session history and project files keep their existing formats; extracting services does not duplicate their ownership. Bridge event translation and legacy transport adapters remain in the Hub where they share state; new feature logic belongs in a service or extension rather than expanding that file.

Plugin dependencies point toward host contracts, never from core services into a
plugin implementation. The host owns conversation identity, authorized history,
bounded model calls, resource rendering and transport. Plugins own their data
schemas, learning/scheduling policies, prompts and recovery of business results.
Host authorization previews describe the actual scope, model/network binding and
limits; the plugin supplies the purpose. A new consumer of a host service must not
inherit another plugin's business labels or data-retention promises.

The personal assistant is separately installed, not part of the desktop package
or the included-plugin catalog. Keeping its source and integration tests in this
repository does not make it a runtime dependency. Updates preserve existing user
installations and data; they must not install, remove or reactivate the assistant
on the user's behalf.

## Desktop host boundary

`loadHostRuntime()` loads profile, Windows and network bootstraps before importing the Hub and bridge. Electron supplies the system transport and proxy resolver, encrypted stores, native browser and window callbacks to `prepareDesktopHub()`. The returned launcher starts a local Hub with fresh options on each restart. Native handles stay out of HTTP and SSE. Only an active TypeScript plugin waits for the desktop's first loader initialization; JavaScript-only profiles skip it.

The default desktop still runs the Hub in the main process. A separate process is a compatibility test, not a second writer to the live profile. After `npm run build`, run `node_modules/.bin/electron tests/electron-hub-process.cjs` to check isolated startup, operation without a window, browser capability rejection, shutdown and crash recovery. Without a model backend, saved messages remain readable but cannot be rewound or compacted; activation restores the saved branch before the first submission.

Run `ALPHA_PROFILE_UI=1 node_modules/.bin/electron tests/electron-startup.cjs` for five measured samples per metric after warmup. `ALPHA_PROFILE_WEB_ROOT` can point to another trusted checkout's `web` directory for comparison. This measures an already listening test Hub, synthetic replies and a single renderer with background throttling disabled, not end-to-end process startup, model latency or whole-app memory.

## Optional built-in features

`quick-prompts` and `skills-marketplace` are optional registered features. `provider-balance` is managed by alpha and always enabled, even if an old installation lists it in `ashub.features.disabled`. This list still controls optional features independently of kernel plugin settings. Disabling a feature retains settings, prompts, history, projects and remote identity. Core conversation creation, sending, cancellation and history do not depend on these features.

The skills marketplace and provider balance own their caches and in-flight work per Hub. Their HTTP routes use registry admission. A busy feature rejects ordinary disable with 409; it is not silently interrupted. Mobile access owns one injected connector and retains the existing root authorization, credential storage, request journal and generation checks. Disabling it closes remote admission; it is separate from unlinking an account or device.

The prompt library remains a bundled UI module with its existing local storage and import/export format. Project-management policy remains in `examples/extensions/project-management`; the core provides generic, explicitly approved project/conversation operations only.

## Plugin scopes

There is one plugin catalog and archive installer. Manifest v1 and manifestless agent-sh plugins remain session extensions. Manifest v2 can declare distinct `entries.session` and `entries.application`, declarative UI, or a combination. UI-only packages do not require an executable entry. Host API/capability and dependency requirements are validated before code is loaded.

Application extensions start once per Hub, not once per conversation. A successful ZIP installation refreshes the registry and notifies connected clients independently of the installer panel. Installed-plugin toggles serialize dependency checks with persistence, so a busy rejection retains the previous settings. They receive an abort signal, cleanup registration, a snapshot of their declared configuration and explicitly injected services. Saved configuration is read on the next activation; restart the application, or disable and re-enable an idle application feature, to apply it. The injected host service is read-only (`capabilities`, `snapshot`, `subscribe`). They cannot obtain a conversation mutation identity by supplying a source ID. Session extensions continue using `ashub:catalog` and `ashub:execute` with host-bound identity and explicit user approval.

`src/extensions/services.ts` defines the application service contract without
runtime imports. Capability requirements describe compatibility; access still
depends on the bound service's authorization and lifetime checks. Project management,
image display, the conversation browser, scheduled tasks and voice input use only alpha's bundled code. The plugin
manager omits them, and their host approvals follow the all-conversations setting,
not old ZIP grants. The browser also requires native page services. Actual downloaded
files still need separate confirmation. Stateful built-ins retain their original IDs for
project ledgers, schedules, message receipts and encrypted transcription settings.
The toolbar still exposes the schedule and voice configuration panels.

Factories must register cleanup before awaiting resource creation, honor the abort signal and return a cleanup function or an instance with `stop`. The registry serializes lifecycle changes, isolates activation failures, times out unresponsive activation/cleanup, and tears down dependents before dependencies. Failed replacement cleanup retains the affected dependency instances until restart, reflects persisted enable preferences, and leaves the catalog and unrelated plugins usable. Shutdown always proceeds with durable core cleanup even when optional cleanup fails. This is trusted Node code in the application process, not a security sandbox; synchronous blocking code or arbitrary native side effects cannot be isolated by a promise timeout.

## UI and synchronization

Bundled executable UI loaders are selected in source code; server metadata cannot choose module URLs. Installed UI uses a bounded declarative schema: plain text, status, lists, forms and the `composer.insert` action. Configuration forms bind to the installed plugin identity and declared namespace, preserve unknown existing keys, validate values and use revision-checked writes. A conflict preserves the draft until the user reloads. Composer insertion does not send a message or approve an operation.

The host exposes versioned snapshots and SSE invalidations. Clients refetch after reconnect or epoch changes; events are notifications, not a durable log. Existing endpoints remain available to old clients. Desktop feature menus use the shared registry. The remote gateway retains its narrower permissions and does not forward the desktop catalog, installer or plugin configuration APIs. Shared pure conversation rules cover diagnostic outcomes, turn/activity lifecycles, tool labels and token/cache metrics; remote transport and mobile layout remain separate adapters. Full and lightweight replay use common event fixtures, and diagnostic previews preserve identity and result semantics. See [conversation event contracts](conversation-events.md).

Replay persistence uses one coalescing writer per session. Unchanged-prefix growth is incremental; rewinds and edited frames use atomic snapshots. Byte/hash checkpoints prevent uncommitted append tails from appearing after restart. SSE connections own bounded ordered writers with backpressure and batched replay. These changes preserve the existing history and replay formats; see [replay storage](replay-storage.md).

## Compatibility and rollout

- No automatic conversion of history, projects or existing plugin settings.
- Existing ZIP packages remain supported; incompatible v2 requirements are rejected explicitly.
- Upgrading session plugins still requires recreating/restarting kernels after work finishes.
- Feature disable is reversible and does not uninstall the package.
- Rollback must stop the Hub first and retain settings/history/operation receipts. New v2 application/UI packages require a host that supports their manifest; remove or disable them before using an older host.
- Server website sources are maintained separately and are not included in the application repository or this delivery's deployment.

See [host API](plugin-host-api.md) and [archive installation](plugin-installation.md) for contracts and examples. `npm run test:architecture` and `npm run test:architecture:ui` verify the new boundaries alongside the existing regression suites.

Desktop builds disable update checks by default. For distribution, set `publish.provider` to `generic` and set `publish.url` and `extraMetadata.updateFeed` to the same trusted HTTPS URL in an external builder configuration.
