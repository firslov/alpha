# Google Antigravity

This desktop component provides the Google Antigravity model provider and standalone interactive ACP sessions, separate from the Gemini API-key provider. The plugin handles CLI startup, login messages and proxy selection.

## Interactive model profile

Enabled by default for all interactive models and reasoning levels on every platform with stable agy 1.x from 1.6.0. Set `ALPHA_AGY_LEAN=0` before starting alpha to retain standard ACP. `ALPHA_AGY_LEAN=1` is equivalent to the default. Eligible cold starts probe `agy --version` in the isolated model directory and use a session-local Markdown agent with `excludeDefaultComponents: true` when supported. Older or unrecognized versions use the normal sandboxed ACP launch. No global configuration is written. Profile startup failures are surfaced, not retried with a second prompt. Host MCP remains the only permitted tool path.

## Try it locally

1. Install the Antigravity CLI (`agy`). If needed, run `agy acp --login` in Terminal to sign in.
2. Select a model under **Google Antigravity** in a conversation and send a message.

## Ordinary provider chat

Choose an account model under **Google Antigravity** for alpha tools and workflows. New chats default to the CLI's current family when its exact model ID appears in the account catalog. `antigravity-auto` is only for existing chats. The picker reads the available and current models from a single isolated `agy acp` session, without sending a prompt or attaching workspace tools. If discovery fails, no models are offered. Check CLI sign-in and connectivity, then refresh the list.

Catalog discovery uses the initial ACP `usage_update.size` for the current model family only, not `used` or billed tokens. If absent, Gemini 4 Neon and Hydrogen use a 1,048,576-token family default, including on restore. These defaults never add a model to the picker. Other families without a reported window keep the kernel fallback.

The picker groups effort variants (for example **Gemini 4 Hydrogen**) and offers only the advertised levels plus **Default**. Default keeps the CLI's current variant for that family, or the bare ID / first advertised variant for a different family. No global CLI preferences are written. The chat's own ACP session checks the actual model before a prompt is sent.

Ordinary project members can choose a family and level independently. Subagents use the parent provider. If a preset conflicts with the provider, choose **inherit** or a model on the active provider. A pinned Antigravity family is checked against ACP even if the menu has not loaded. An unavailable family stops the child instead of silently switching to the parent. Shared child effort preferences apply only to compatible variants; **Default** sends no override.

Wait for the current turn to finish before switching to, from or between Antigravity models. You can change the main conversation's effort while a tool runs; the current prompt stays intact. Changing the model or effort rebuilds the warm session on the next turn. If a saved conversation level disappears, the CLI must still confirm it before sending; select **Default** to clear the override. Standalone ACP chat is a separate backend, not an effort choice.

After a successful reply, a desktop conversation can keep its own `agy acp` session, empty working directory and authenticated MCP connection warm for five minutes (at most four idle sessions per host). A text follow-up sends only the new message if the host history including the last answer still matches, with unchanged tools, model and network route. This saves startup time and may improve input caching; actual cache hits come only from CLI usage receipts. Dynamic context is attached to the new message, not replayed as history.

The host remains authoritative. After a restart, idle expiry, lost connection, context rewrite or incompatible settings, the next request creates a new session using the host transcript. Failed or uncertain prompts are never replayed automatically. Closing the conversation or disabling the component releases the session. The host still checks every actual tool operation. Children and background completions never borrow a chat session.

## Regression checks

```sh
npm run build
node --test tests/antigravity-acp.mjs tests/antigravity-environment.mjs
npm run test:google:ui
```
