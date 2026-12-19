# Google Antigravity project review (experimental)

This desktop component provides both interactive Antigravity chat and read-only project review, separate from the Gemini API-key provider. The plugin handles process startup, login messages, proxy selection, and the read-only review protocol. The Hub owns project membership, dispatch, identity, and durable delivery.

## Interactive model profile

Enabled by default for all interactive models and reasoning levels on every platform with stable agy 1.x from 1.6.0. Set `ALPHA_AGY_LEAN=0` before starting alpha to retain standard ACP. `ALPHA_AGY_LEAN=1` is equivalent to the default. Eligible cold starts probe `agy --version` in the isolated model directory and use a session-local Markdown agent with `excludeDefaultComponents: true` when supported. Older or unrecognized versions use the normal sandboxed ACP launch. No global configuration is written. Profile startup failures are surfaced, not retried with a second prompt. Host MCP remains the only permitted tool path. The separate review worker and model catalogue are unchanged.

## Try it locally

1. Install the Antigravity CLI (`agy`). If needed, run `agy acp --login` in Terminal to sign in.
2. Turn on **Plugins → Built-in components → Google Antigravity**. This single switch applies immediately to interactive chat and read-only reviews in every project; there is no project setup or restart.
3. In a project, choose **New conversation → Model → Google Antigravity (Experimental)**.
4. From another conversation in the same project, dispatch the text you want reviewed. The member does not accept direct chat prompts. Switching the component off blocks new sends; switching it back on does not resume unsent reviews from a previous enable cycle. Text already sent cannot be retracted.
5. Read and verify the structured delivery in your normal project workflow. A blocked review lists what is missing; it does not notify the coordinator separately or start a follow-up. Malformed output, disconnects, and responses without a normal end cannot count as a delivery. A completed task is not proof that the model's conclusions are correct.

## Ordinary provider chat

Choose an account model under **Google Antigravity** for alpha tools and workflows. New chats default to the CLI's current family when its exact model ID appears in the account catalog. `antigravity-auto` is only for existing chats. The picker reads the available and current models from a single isolated `agy acp` session, without sending a prompt or attaching workspace tools. If discovery fails, no models are offered. Check CLI sign-in and connectivity, then refresh the list.

The picker groups effort variants (for example **Gemini 4 Hydrogen**) and offers only the advertised levels plus **Default**. Default keeps the CLI's current variant for that family, or the bare ID / first advertised variant for a different family. No global CLI preferences are written. The chat's own ACP session checks the actual model before a prompt is sent.

Ordinary project members can choose a family and level independently. Subagents use the parent provider. If a preset conflicts with the provider, choose **inherit** or a model on the active provider. A pinned Antigravity family is checked against ACP even if the menu has not loaded. An unavailable family stops the child instead of silently switching to the parent. Shared child effort preferences apply only to compatible variants; **Default** sends no override.

Wait for the current turn to finish before switching to, from or between Antigravity models. You can change the main conversation's effort while a tool runs; the current prompt stays intact. Changing the model or effort rebuilds the warm session on the next turn. If a saved conversation level disappears, the CLI must still confirm it before sending; select **Default** to clear the override. The independent chat and dedicated read-only worker are separate backends, not extra effort choices.

After a successful reply, a desktop conversation can keep its own `agy acp` session, empty working directory and authenticated MCP connection warm for five minutes (at most four idle sessions per host). A text follow-up sends only the new message if the host history including the last answer still matches, with unchanged tools, model and network route. This saves startup time and may improve input caching; actual cache hits come only from CLI usage receipts. Dynamic context is attached to the new message, not replayed as history.

The host remains authoritative. After a restart, idle expiry, lost connection, context rewrite or incompatible settings, the next request creates a new session using the host transcript. Failed or uncertain prompts are never replayed automatically. Closing the conversation or disabling the component releases the session. The host still checks every actual tool operation. Children, background completions and the dedicated review backend never borrow a chat session.

## Project review boundaries

- The backend declares `inline-review`. The Hub checks the component and same-project membership when creating or dispatching. The bridge rechecks before sending the prompt. Legacy project grants and experimental environment flags no longer control availability.
- Each approved task starts a fresh ACP session. No previous remote session is restored, no task MCP server is registered, and the prompt carries only the approved dispatch text plus fixed review instructions and a per-turn token. Project paths, history, task IDs, and attachments are not automatically included.
- The CLI runs from a private empty temporary directory using its sandbox flag with default customizations turned off. The bridge rejects all ACP permission requests and does not pass the alpha token or other model API keys to the process. These controls are not proof of full OS-level confinement of a third-party CLI. Use non-sensitive material until real CLI isolation is verified.
- Designed for reviewing inline materials, not browsing, reading the repository, running checks, or editing. The plugin advertises `inline-review` for project members so workflow tooling can enforce an explicit text handoff. Provide approved excerpts as text instead of file paths. Output artifacts are not supported, and live task supplements are unavailable for this backend.
- The regression fixture uses a fake CLI over real ACP stdio and a local Hub; the component switch and project picker are tested in Electron. This does not validate Google account access or the live model's review output.

## Regression checks

```sh
npm run build
node --test tests/antigravity-project-worker.mjs tests/antigravity-acp.mjs tests/antigravity-environment.mjs
npm run test:google:ui
```
