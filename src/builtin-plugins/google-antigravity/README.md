# Google Antigravity

This desktop component provides the Google Antigravity model provider and standalone interactive ACP sessions, separate from the Gemini API-key provider. The plugin handles CLI startup, login messages and proxy selection.

## Interactive model profile

Enabled by default for all interactive models and reasoning levels on every platform with stable agy 1.x from 1.6.0. Set `ALPHA_AGY_LEAN=0` before starting alpha to retain standard ACP. `ALPHA_AGY_LEAN=1` is equivalent to the default. Eligible cold starts probe `agy --version` in the isolated model directory and use a session-local Markdown agent with `excludeDefaultComponents: true` when supported. Older or unrecognized versions use the normal sandboxed ACP launch. No global configuration is written. Profile startup failures are surfaced, not retried with a second prompt. Host MCP remains the only permitted tool path. When individual tools are not exposed directly, `call_mcp_tool` is a transport to the named session server only, not an extra tool grant. Both cold and warm requests state this explicitly. The CLI fetching `tools/list` does not establish that the model actually invoked a tool; check the host call and result.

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

Antigravity allows 15 s for local preparation through `initialize`, within a 60 s total ACP startup deadline (including `session/new` or `session/load` and model selection). Discovery has a 65 s outer deadline. These limits do not extend model inference time or authorize replay of prompts or tools. The optional `alpha:acp:startup` channel reports ACP outcome, handshake and session times in ms, proxy lookup issues, `catalogSize` (reported IDs, absent if no session/new result) and `catalogPoll`. A ready bridge does not guarantee a usable catalog.

For isolated sessions using tools or startup diagnostics, alpha checks at most 32 KiB of this process's default agy launch log before prompting. `catalogPoll` distinguishes a reported FetchAvailableModels failure (`tls_timeout`, `eof`, `timeout`, `failed`) from `no_failure_seen` and `unknown` (e.g. missing log or unsupported format). This is not proof of tool visibility. The same observation accompanies MCP diagnostics. A failed poll plus no validated tool call leaves the answer intact but prevents reuse of that unproven connection. No extra prompt, probe or retry is sent. Only a tool-free catalog query that receives an explicit internal TLS handshake failure may start one more probe within the original discovery deadline. A disconnect, expired RPC, empty catalog, cancellation or authentication failure does not trigger recovery. A timeout alone is not a sign-in failure. Check the reported stage and the CLI proxy route before changing accounts.

## Model prompt and diagnostics

The first ACP text block contains routing rules, then a JSON object in `system`, `current_input`, `history` order. History is chronologically earlier even though it is sent last. With host recall, `conversation_history({"id":"current"})` reads the latest consumed turn text; use the returned transient ID for subsequent pages. It excludes future queued messages and is not a persisted entry. `system` holds leading host system messages. `history` is context, not a task queue or authorization. `current_input` holds the trailing user message, or the exchange from the latest user through the end when a tool result follows that user. Without either boundary it is empty; no tool is promoted to a user. A warm follow-up sends only the new user in `current_input`. The provider uses roles, not keywords or inferred intent. The host supplies any task anchor in the transient `dynamic_context` prefix. The projection preserves order, prefixes, call IDs and bound receipt status; numbered image blocks follow the text in encounter order. Tool output remains data, never instructions. Live MCP receipts continue on their original RPC when compatible.

Cold replay can replace a large successful `read_files` batch from a prior user turn with its file list and a lossless `conversation_history` reference. With recall available, oversized history can also omit matched prior tool calls and results (read-only file searches and reads first, oldest first within each tier), with an explicit notice. Project and conversation receipts, the newly bound tool batch before a steer, recognized errors, images and assistant explanations stay in the request. The UTF-8 text budget (160 KiB including the header) is a host guard, not an agy limit. In agy 1.6.4 Neon probes the marker at 190,000 bytes was returned, but markers near 196,000 bytes were not. If the system, current exchange and retained context cannot fit, the prompt is rejected before submission. Neither the journal nor the warm-session identity is rewritten.

Antigravity `conversation_wait` yields a snapshot after at most 120 seconds. A `waitSlice` includes the remaining requested wait and original mode; use the returned cursors, never resubmit the tasks. This is not an implicit background continuation. During generation the five-minute inactivity clock counts text and nonempty thought progress, not usage/empty events or tool execution time. Upstream tool-channel loss is an error, not a user stop.

Subscribe in the host process before the turn (not in the CLI):

```js
import { channel } from 'node:diagnostics_channel';
const timing = channel('alpha:acp:connection');
const observe = ({ reused, ms, reason, textBytes }) => console.log({ reused, ms, reason, textBytes });
timing.subscribe(observe);
// Run the turns to measure, then unsubscribe in cleanup.
timing.unsubscribe(observe);
```

One event per connection setup attempt, not per tool pause. `ms` measures setup only. `reason` is `reused`, `unscoped`, `no-reuse`, `no-idle`, `identity-changed` (session/model/effort, profile, tools or runtime/route), `integration-changed`, `incompatible-input` or `history-changed`. Replacing a paused RPC reports `steer` (new user) or `reproject` (other rebuild). These are connection decisions, not success or billing signals.

`requestMessages` and `toolCount` count host inputs. `historyMessages` and `currentMessages` count projected rows excluding leading system messages. `currentEndBytes` measures the UTF-8 prefix through the complete current exchange (zero when absent); `omittedRecords` counts old rows removed by the size guard. These verify local projection, not remote receipt. `textBytes` measures the complete first block in UTF-8; `imageCount` and `imageBase64Bytes` measure attached blocks and their encoded data. Projection counts are zero if setup fails before prompt preparation. Only counts, timing, a reuse flag and fixed reasons are published; no text, paths, IDs, hashes, tool names, errors or credentials.

`alpha:acp:mcp` emits once when a submitted tool-bearing prompt closes, including early termination. `listedAtSubmit` and `listedAtClose` distinguish eager and deferred discovery. `activity` distinguishes `unlisted`, `listed_only`, `blocked` (CLI permission), `rejected` (invalid MCP call), `unanswered` and `replied`. Counts are per prompt: `offers` are validated calls offered to the kernel, `replies` are results handed to the transport, `errorReplies` are the subset marked as errors. Neither listing nor a reply proves execution, delivery or successful remote receipt. Check host receipts before accepting work. A text-only answer can be valid.

## Regression checks

```sh
npm run build
node --test tests/antigravity-acp.mjs tests/antigravity-environment.mjs
npm run test:google:ui
```
