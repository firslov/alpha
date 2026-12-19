# Debug workflow preview

The debug workflow is an optional tool in a regular alpha project conversation. It does not replace normal subagents or the project-management plugin, and it does not create or message existing project conversations.

On macOS, if Homebrew Node cannot load its libraries inside the sandbox, set `ALPHA_DEBUG_NODE` in the host environment before starting alpha. Use the absolute path to an official Node.js Foundation-signed standalone `bin/node` outside the project (tested with Node 22.22.0). This is optional and affects only restricted tests. Invalid overrides are rejected rather than searched on PATH or silently replaced. Without an override the host runtime is used. No extra filesystem or network access is granted.

Start it by asking, for example:

> Use the built-in Debug workflow to check `src/` and `tests/` in this project. Use `tests/status.test.mjs` for regression tests, and run at most two rounds. Show me the unresolved findings if the workflow stops early.

Review the alpha approval request before starting. Use only trusted tests from the current project. `workflow_debug` runs the bundled script, not arbitrary shell or Python code. If requested, set `agents.scan`, `agents.verify`, or `agents.fix` to an object with a saved `role` (name or exact ID) and/or a listed `model` on the current conversation's provider. Omitted stages use their defaults. The approval previews the effective roles and models. Saved roles are read-only inside this workflow and never apply saved write grants; leave out `role` for a repair that needs the built-in stage's normal file approval. Use [`workflow_python`](python-workflows.md) for a project-authored Python script.

The first round scans up to four approved scopes in parallel. Independent verifier subagents check the findings in read-only batches of up to four for the same file. Every individual finding must receive a valid confirmed/rejected verdict; missing or malformed verdicts stop the run before repairs. Only confirmed findings are eligible for a narrow repair. Subsequent rounds recheck the repaired files and rerun all approved tests; they do not claim to rescan unchanged scopes or untested dependencies. Start a new full scan if cross-module changes warrant it. Each model stage submits a validated result through a stage-local tool rather than parsing its display text; a missing submission is not a successful stage. The workflow reports **clean** only after its scoped recheck has no confirmed findings and the approved tests pass. A budget or round limit, failed test, or unresolved finding is not a successful run. The progress output appears on the workflow's tool card. Stop the conversation to stop the run.

### Regression evidence

Choose one to six existing, **focused** tests; run wider integration tests at a milestone or for a high-impact change, not automatically after every edit. A repair run measures the approved tests once before the first repair, then after each round. The next round reuses the preceding observations for comparison, not as a substitute for retesting. A run with no repairs performs only its ordinary test stage. Keep temporary probes separate. Changes to assertions require independent evidence of the current rule; the workflow cannot rewrite the approved tests.

The host uses Node test events separately from ordinary logs. It checks process status, matching totals, test identity (file, location, parent path and name), and hashed failure details. Skips, TODOs, missing or ambiguous cases, empty files, failed processes, lost reports and unverified output do not pass. Use direct test entries, not wrappers that only import tests registered elsewhere. A test which fails both before and after still blocks `clean`. No error is exempted by frequency or count. A signature change is an observation, not an attribution of blame.

`testEvidence` contains the Node version, digest of approved paths and test bytes, and per-stage tallies, observation digests and differences. A source `stamp` hashes file metadata for the approved scopes, files inspected through the stage tools and cited findings. It is not a source snapshot or recursive dependency scan. Changes to those entries invalidate cached success. Check unobserved dependencies, data and the actual candidate again before release. In a project handoff, record the version, covered rules, receipt reference and remaining gaps using the existing review/result fields. Debug receipts themselves are session-local.

### Existing external suites (including Python)

`workflow_debug({action:"compare",packet:{path:"reports/pair.json",sha256:"…"}})` is a separate diagnostic operation. Only after manual approval does the host read one pinned UTF-8 JSON file (up to 64 KiB). It does not run a test, invoke Python, call another model, or change a workflow checkpoint. Obtain the file digest independently. The required JSON is an array `[before, after]`; both snapshots have the following array shape:

```text
[revision, suiteSHA256, inputsSHA256, exitCode, [
  [uniqueCaseId, "pass"],
  [anotherCaseId, "fail", reasonSHA256],
  [thirdCaseId, "skip"]
]]
```

Include every case, not only failures (up to 2,048 rows per snapshot). Use unique stable IDs, nonempty revision strings, integer exit codes 0–255 and lowercase SHA-256 hex. The suite hash covers test definitions and selection; the input hash covers rules, fixtures, runtime and configuration, not the candidate revision. Hash a stable failure reason (e.g. assertion, expected and actual, not execution time). Other non-passing states are `todo`, `cancelled` and `unknown`. The host verifies the packet digest and structure, **not** the truth or completeness of a producer's claims.

Different suites or inputs give `incomparable` without a delta. Otherwise review `added`, `missing`, `newFailure`, `changedFailure`, `recurringFailure`, `nowPassing` and `unverified`. Categories overlap: an added failing case is also newly observed. Sample row numbers start at 1 in the candidate (`missing` uses the baseline). Nonzero exit, failures, incomplete execution and missing cases are reported as blockers. Even an empty blocker list is **not** acceptance (`acceptance: not_evaluated`). Check the current rules and original evidence to distinguish product defects, obsolete expectations, test defects and environment faults; keep unknowns unresolved. Compare large suites by the same stable partitions, then verify coverage across all partitions.

### Lifetime

The tool reports its run ID before starting the first stage. If the final reply is interrupted, `status` without a run ID shows the most recently created run in the current conversation and scope. Explicitly resume an interrupted run by its ID when the host permits it. A previously clean result is reported as stale if its approved binding has changed. Completed stages are reused from the live conversation's checkpoints. Restarting or closing the conversation discards these checkpoints. If a repair or test was dispatched but its result is uncertain, inspect the project and the test disposition before starting a new run; the workflow does not blindly replay the uncertain stage.

The fully tested path currently uses the macOS Node CLI host with `/usr/bin/python3` and a restricted local Node test process. A host without this verified test runtime does not perform managed repairs; use regular subagents there. This does not yet certify the packaged Electron, Linux or Windows runtime. Python is needed only for this optional preview; normal alpha use never launches or installs it. The workflow is inspired by [agent-sh's Python workflows](https://github.com/guanyilun/agent-sh/blob/fad4972dde3dd4411990bccb81fd2f038b169e19/examples/extensions/subagents/PYTHON.md), but it runs through alpha's approval and project scope, not by launching a standalone `agent-sh run` session.
