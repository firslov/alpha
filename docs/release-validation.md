# Release validation

The desktop application and the separately maintained remote website use the
same conversation contracts. Their release checks remain separate so website
sources do not need to be committed to the application repository.

## Desktop

`npm run check:core` runs the existing core regressions, architecture and host
contracts, HTTP integration, scheduled-task authorization/lifecycle, network
checks and the plugin runtime suite (`tests/plugins.mjs`). The project-plugin
fixtures install the files declared by the package, not just its session entry. `Core checks` runs it for pull requests and main, alongside desktop
architecture, queue and scheduled-task UI tests. Kernel compatibility continues
to run on macOS, Windows and Linux. The queue UI test always validates desktop
behavior; its remote section is skipped only when the website is absent from
a core-only checkout.

For a machine-checkable handoff, run `npm run check:core -- --receipt=core-result.json` in an isolated checkout, using a **new** path in an existing directory. The gate still displays full logs and stops at the first failure; the optional receipt records the run ID and each real stage as `passed`, `failed` or `not_run`, with timings for attempted stages. It publishes complete JSON without replacing another run, then prints the SHA-256 of those bytes. A process killed before publication has no confirmed receipt. A passing stage does not prove each test ran, and this receipt alone does not attest a source revision or authorize release. The [pinned evidence workflow](python-workflows.md#fixed-evidence-without-a-model) can check it without forwarding the full log.

`Release` on `main` waits for Core checks, Kernel compatibility and Windows
compatibility. All gates check out one source commit and apply the same
validated version metadata. Builds use the exact tagged commit after the bump.
The default main and new tag are pushed atomically; a concurrent main update
fails rather than merging untested changes. Existing tags are never moved.

`Build verified artifacts` applies the same gates but never publishes. `Release
on tag` passes the tag's exact commit, not newer main code. A hand-pushed tag
must already have that version in `package.json` and `package-lock.json`.

Both build entry points run the macOS kernel and desktop checks in the same
`desktop-ui` job. The independent kernel matrix still runs Windows and Linux.
This removes one macOS runner allocation before packaging; the Mac packaging
job still has its own runner. Ordinary push/PR check names and coverage are
unchanged, so existing repository branch-protection requirements still apply.

### Desktop Control build

`npm run build` and `npm run typecheck` do not require the desktop-control
plugin sources. Use `npm run build:desktop-control` to compile that plugin
separately. The macOS pack hook still compiles the plugin and its native capture
helper for the standard release; Windows and Linux packaging skip both.

### Build without optional integrations

A normal `npm run build` includes every built-in integration present under
`src/builtin-plugins/`. To produce an unpacked Electron build without specific
integrations, set `ASHUB_EXCLUDE_INTEGRATIONS` to their comma-separated directory
names before invoking the build and pack command. For example, on macOS/Linux:

```sh
ASHUB_EXCLUDE_INTEGRATIONS=google-gemini,google-antigravity npm run build
ASHUB_EXCLUDE_INTEGRATIONS=google-gemini,google-antigravity npm run electron:pack -- --publish never
```

In Windows PowerShell, set `$env:ASHUB_EXCLUDE_INTEGRATIONS = 'google-gemini,google-antigravity'`
before the same npm commands, and remove it afterwards. The platform installer
commands (`electron:dist:mac`, `electron:dist:win`) also use this selection; pass
`-- --publish never` for local packaging. Use `npm run test:integration-build`
to exercise the build and patch toggles.

Integrations can also be omitted from the source checkout entirely. Integration
runtime assets belong under the integration's `assets/` directory; the build
copies only enabled integrations' assets into `dist/builtin-plugins/`. Kernel
patch descriptions belong in `kernel-patches/*.json` and are build inputs only.
The patch runner keeps local rollback data in `node_modules` so a subsequent
build can undo the optional changes, including after the source directory is
removed. For a `node_modules` from before rollback tracking was introduced,
run a build with the patch descriptions still present at least once, or start
with `npm ci` before packaging a checkout without them.

## Remote website

Prepare the latest remote sources in `remote/` alongside the application checkout.
Keep a **separate checkout of the desktop version users currently run**, with its
Node dependencies installed. Do not point the baseline at the candidate checkout.
Install the separate remote package dependencies and then run:

```sh
npm ci --prefix remote
npm run check:remote-release -- --baseline /path/to/released-alpha --ui
```

This builds the candidate, tests the shared presentation/replay contracts, remote
protocol and rendering regressions, and the gateway against both candidate and
released desktop source. All integration tasks use temporary fixture data and
mock bridges, not real accounts or model endpoints. The released-desktop test
checks the current gateway against the older desktop routes and permissions;
shared implementation files are required to match only the candidate checkout.

`--ui` includes desktop/remote queue interactions, Chromium layout and WebKit
mobile scrolling/detail/sidebar tests. Remote queue acceptance explicitly requires
the website fixture; a missing website fails validation rather than being skipped.
The test environment must have Electron and Playwright with WebKit available
(the existing WebKit scripts resolve `playwright`, including through `NODE_PATH`).
Missing runtimes or failed tests stop the command. Running without `--ui` is a
protocol-only diagnostic and does **not** complete browser acceptance.

The command never connects to the deployment server or publishes files. Deploy
only the validated remote source after the full command passes, and retain the
baseline version and candidate commit in the deployment record.

## Publish and resume directly on COS

- In **Actions → Release → Run workflow**, select `main` and enter the next
  stable version. The jobs retain `cos-mac`, `cos-win` and `cos-linux` artifacts
  with their file sizes, SHA-256, exact tag commit and run ID. No GitHub Release
  is created. Only the publisher job receives `COS_SECRET_ID` and `COS_SECRET_KEY`.
- The publisher validates all 14 files (including the update YAML references and
  installer SHA-512). It pins the complete set of hashes on COS before writing
  installers, then reads back every new file. It updates `latest.yml`,
  `latest-mac.yml`, `latest-linux.yml` at the same keys as before; the website's
  `downloads.json` advances last, after all platform metadata is verified.
- To prepare a version for later publication, clear **Publish to COS now** in
  **Release**. All checks, version stamping, tagging and packaging still run;
  the tag reserves that version, but COS is untouched and the publisher alone is
  shown as skipped. A successful preparation retains the same three `cos-*`
  artifacts as an immediate release. It does not use an ordinary push CI run.
- To publish a prepared version, or recover an upload that stopped after all
  three artifacts were available, run **Resume COS publication** on `main` with
  the same version and original **run ID** from `/actions/runs/<id>`. This uses
  the existing version tag and original run's bytes, without repeating validation
  jobs or builds. The publisher independently checks the original run, tag,
  checksums and manifests before any COS write; it fills missing writes and
  cannot roll a newer feed backward. The workflows share a publication lock.
  Artifacts are retained for 14 days (subject to repository limits); if no longer
  available, use a new version rather than rebuilding the old one.
- Prior installation files are not deleted. The original update manifests and
  catalog, if present, are preserved under `releases/vX.Y.Z/`; each completed
  version also has these snapshots and `checksums.json`. For an emergency feed
  rollback, first pause all publishers and verify the previous artifacts, then
  restore the archived feed files and catalog (or remove the new catalog if the
  old release never had one). It does not downgrade already-installed clients.
  A failed promotion can leave different platforms on different verified
  versions until it resumes; the website catalog does not advance early.

The existing COS bucket and object names are unchanged. The publisher credentials
need `GetBucketVersioning`, `GetObject` and `PutObject` for the release bucket and
keys, not delete access. COS ignores `ForbidOverwrite` when versioning is enabled;
the publisher refuses to run in that configuration. Treat these workflows as the
sole writers of the shared updater metadata.

The new COS root `downloads.json` follows the website's `window.__RELEASE__`
contract (`version` and installer `assets` with `name`, `os`, `arch`, `ext`,
`size`, `sha256`, `url`). The macOS installer script reads the catalog directly, selects the ZIP for its
architecture, and checks its SHA-256 before unpacking. A missing catalog (HTTP
404) still permits the old GitHub Release path during migration; temporary
errors and invalid or incomplete catalogs do not silently install an older build.

The mirror service and website are deployed separately: wire the site to that
catalog, keep `mirror.aihao.world` working for installed clients, and test
unauthenticated downloads and an upgrade before making the source repository
private. The public installation command must no longer load `install.sh` from
GitHub if the repository becomes private. This workflow does not change those
services or remove historical GitHub Releases.
