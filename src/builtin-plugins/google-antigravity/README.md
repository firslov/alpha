# Google Antigravity project review (experimental)

This desktop component provides both interactive Antigravity chat and read-only project review, separate from the Gemini API-key provider. The plugin handles process startup, login messages, proxy selection, and the read-only review protocol. The Hub owns project membership, dispatch, identity, and durable delivery.

## Try it locally

1. Install the Antigravity CLI (`agy`). If needed, run `agy acp --login` in Terminal to sign in.
2. Turn on **Plugins → Built-in components → Google Antigravity**. This single switch applies immediately to interactive chat and read-only reviews in every project; there is no project setup or restart.
3. In a project, choose **New conversation → Model → Google Antigravity (Experimental)**.
4. From another conversation in the same project, dispatch the text you want reviewed. The member does not accept direct chat prompts. Switching the component off blocks new sends; switching it back on does not resume unsent reviews from a previous enable cycle. Text already sent cannot be retracted.
5. Read and verify the structured delivery in your normal project workflow. A blocked review lists what is missing; it does not notify the coordinator separately or start a follow-up. Malformed output, disconnects, and responses without a normal end cannot count as a delivery. A completed task is not proof that the model's conclusions are correct.

## Boundaries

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
