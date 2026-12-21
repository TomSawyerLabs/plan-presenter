# plan-presenter — living plan

## Goal

A small app that lets an AI agent present rich content (plans, data, charts,
diagrams, media) to a human and collect **inline, click-anywhere feedback** that
flows back to the agent. Ships as:

1. a **host** (Bun server) that serves the UI, watches the content directory,
   compiles MDX, and stores feedback;
2. a **web UI** (React) reachable from the local machine or over LAN;
3. an optional **desktop shell** wrapping the same UI;
4. an installable **skill** (`SKILL.md` + `pp` CLI) that tells agents how to
   author content and read feedback.

Designed so the UI + host packages can later be embedded natively in t3code.

## Environment / context

- Repo: `C:\Users\camer\git\Personal Projects\plan-presenter` (git, branch `master`)
- Toolchain: Bun 1.3.0, Node 24, Rust 1.97 + `cargo-tauri` 2.10 (unused), pnpm 11
- Default host port 27411; Vite dev 27412. Sessions default to `~/.plan-presenter/sessions`;
  `~/.plan-presenter/config.json` records `repoDir` for `pp serve`.
- Related prior art on this machine:
  - `Personal Projects/agent-bulletin-board` — Bun+Hono server, `skill-bundle/`
    pattern (SKILL.md + scripts/*.ts). The skill here mirrors that shape.
  - `vibed-out/skills-editor` — Tauri v2 + React desktop app (ports 27391/27392).
  - `Personal Projects/electrobun` — user's fork of Electrobun (1.17.x line).
  - `C:\Users\camer\git\t3code` — t3code source (see Findings).
- No prior plan-presenter implementation existed anywhere on this machine
  (searched Personal Projects, playgrounds, vibed-out, WIP tracker, global skills).

## Decisions already made (don't re-ask)

- **Content format: MDX** (`.mdx`, Markdown + JSX) with a provided component set;
  multi-page via one file per page in a session directory.
- **Charts: uPlot. Diagrams: Mermaid.** (user suggested both)
- **Folder links open locally but must not enable RCE.** Only open-dir /
  reveal-file on absolute paths inside the session's `allowedRoots`, resolved
  through symlinks, argv spawn (no shell). Nothing else executes.
- **No auth for now.** `--lan` binds 0.0.0.0; tokens later behind HTTPS.
- **Bun + `bun.lock`** (global rule). Primary branch `master`.
- **Web-first architecture:** host + web UI are the product; desktop shell is
  a thin wrapper. Makes LAN use and t3code embedding trivial.
- **Desktop shell: Electrobun 1.18.1** (pinned). Electrobun 2.0 replaced the
  npm package with a "Hutch" toolchain bootstrap (downloads launcher + engine
  on first use, new `hutch.config.ts`); unknown on this machine, and the user's
  fork tracks the 1.x line. Migrating to 2.0/Hutch is a follow-up, not blocking.
- **Host compiles MDX** (not the browser): errors surface server-side, the UI
  bundle stays small, and it's the natural split for a t3code service.
- **Feedback-to-agent text** is produced by `formatFeedbackMarkdown` in the
  protocol package and served by the host (`?format=md`), so the CLI is a thin,
  dependency-free client and a native integration reuses the same text.
- **Block ids** = hash(type + normalised excerpt) + occurrence counter: stable
  across edits elsewhere, changes when the block is rewritten (UI shows
  "block changed").
- **GitHub: `TomSawyerLabs/plan-presenter`, public** (matches the other TSL repos), default `master`.
- **Tooling: oxfmt (printWidth 100) + oxlint + lefthook**, like the newer TSL repos and t3code.
  Noisy stylistic unicorn rules are off in `.oxlintrc.json`; the React compiler rules stay on.
- **CI on GitHub Actions first**, Blacksmith later once the workflow is stable (user's call).
  Desktop builds use `electrobun build --env=canary` and upload `apps/desktop/artifacts` per platform.
- **Auto-update design (2026-09-11, user asked "add auto update").**
  - Each release publishes `manifest.json` (version, tag, sha256 + size per asset). Clients read
    `releases/latest/download/manifest.json` (GitHub redirect; no API, no rate limit), then
    download assets from the pinned tag and verify sha256 before installing anything.
  - Only _release_ installs self-update: the skill tarball carries `version.json` with
    `channel: "release"`. Dev installs (`install.ts` from a checkout, or running
    `skill/scripts/pp.ts` in the repo) are `channel: "dev"` / no version.json and never update.
  - Checks happen at most every 6 h (1 h after a failure) from a detached
    `pp __auto-update` process, so no agent command ever waits on the network.
  - Host binaries are versioned under `~/.plan-presenter/bin/<version>/` with `current.json`,
    so a running exe (locked on Windows) is never overwritten; old versions are pruned.
  - A running host is restarted into the new binary **only when idle** (no UI WebSocket
    clients, no `pp wait` long-polls), detected via `/api/health` `activity`. Hosts that can't
    report activity (0.1.0) are left running and the agent is told how to restart.
  - Desktop: Electrobun Updater against the same `latest/download` base, with a
    version guard (its updater compares hashes only, so it would offer downgrades), and a
    "Restart now / Later" prompt. Never restarts the app on its own.
  - Opt-out: `PP_NO_AUTO_UPDATE=1` or `pp auto-update off`.
  - 0.1.0 release installs have no updater code; they need one manual reinstall.

## Plan / steps

1. [x] Research prior art + toolchain.
2. [x] Decide desktop shell (Electrobun 1.18.1; see Decisions).
3. [x] Scaffold Bun workspace: `packages/protocol`, `packages/host`, `packages/ui`, `apps/desktop`, `skill/`.
4. [x] Protocol: zod schemas (session, page, block, feedback, events) + block-id allocator + formatter.
5. [x] Host: Hono REST/WS, chokidar watcher, MDX compile with block anchors, feedback store, long-poll `/wait`, safe `/api/open`, static UI.
6. [x] UI: host-compiled MDX run in browser, component set (Chart, Mermaid, Folder, Question, Callout, Section, Columns, Figure, Stat, media), click/selection -> composer, gutter markers, sidebar with reply/resolve/send, live reload, hash routing, embeddable `<PlanPresenter>` + `Transport` interface.
7. [x] Skill: SKILL.md, `pp` CLI (serve/new/page/open/review/wait/feedback/reply/resolve/ack/close/rm), installer, authoring reference.
8. [x] Desktop shell (Electrobun config + Bun main; typechecks; `electrobun build` produced `build/dev-win-x64`).
9. [x] README, example session, unit tests (17), end-to-end CLI exercise, browser check via t3code preview.
10. [x] Launch check of the built desktop app (in-process host answered on 27411, UI bundled), demo session cleaned, committed in 5 commits, skill installed to `~/.claude/skills/plan-presenter`.
11. [x] Publish to GitHub (TomSawyerLabs/plan-presenter) with CI building on all platforms.
12. [x] Release path: cross-compiled host binaries with embedded UI, `pp serve` download fallback, tag-driven release workflow (verified locally; CI run for the binaries job in progress).
13. [x] v0.1.0 released (tag pushed 2026-09-10 on user request): host binaries for five targets, stable desktop installers, skill tarball. Fresh-machine install verified from the release on Windows.
14. [x] Auto-update (design under Decisions): release manifest + sha256-verified downloads,
        skill self-update (release channel only), versioned host binaries with idle restart +
        rollback, serve lock, host `/api/health` activity, desktop updater with downgrade guard +
        prompt, release and CI wiring (E2E runs in CI), version 0.2.0. Verified: 78 tests, E2E on
        Windows, desktop updater against the real v0.1.0 release. Released as v0.2.0 on 2026-09-11 (user go-ahead).
15. [x] Named reviewers via invite links (branch `feat/reviewer-invites` from another session, reviewed and merged as 9a251ff; see the section below). Shipped as v0.3.0.
16. [ ] Next: Blacksmith runners; then public URL + token for HTTPS-fronted hosts.

## Findings / gotchas

- **Dev `pp serve` can take >10s to answer on Windows.** Restarting the local host onto
  0.3.0 printed `host did not become healthy` while the host came up a moment later: the
  launcher waited a fixed 10s, and a cold `bun run` of the host from the checkout exceeded it.
  `spawnAndWait` in `skill/scripts/_host.ts` now waits up to 60s for source launches (15s
  for binaries); it still returns as soon as the process exits, so real failures are not
  slower. Not released yet; lands in the next tag.
- **t3code** (`C:\Users\camer\git\t3code`) is Electron 43 + React 19.2 + TanStack
  Router + Effect 4 RPC over WebSocket (`packages/contracts/src/rpc.ts`), Tailwind v4,
  `react-markdown` (no MDX/mermaid/charts). Relevant prior art: assistant citations
  (select text -> comment -> composer; `docs/internals/assistant-citations.md`),
  review comments (`apps/web/src/reviewCommentContext.ts`), preview annotations,
  proposed plans (`ProposedPlanCard.tsx`). MCP toolkits live in
  `apps/server/src/mcp/toolkits/<name>/{tools,handlers}.ts` (preview is the model).
  Right panel kinds: `apps/web/src/rightPanelStore.ts`. Inject text into a thread:
  `thread.turn.start` orchestration command. Tooling: pnpm + vite-plus, oxlint/oxfmt,
  tsgo, `allowImportingTsExtensions` with `./x.ts` imports (we match that style).
- **Electrobun 2.0.1 npm package is a Hutch bootstrap** (`bin/electrobun.cjs`,
  `resolve-hutch.cjs`); no runtime inside, downloads on first use. 1.18.1 ships the
  Bun API as raw `.ts` under `dist/api/bun` and downloads
  `electrobun-core-<os>-<arch>.tar.gz` (~50 MB) from GitHub releases on first CLI
  run into `node_modules/electrobun/dist-win-x64`. Its shipped `.ts` has type errors
  under our strict tsconfig, so `apps/desktop/types/electrobun.d.ts` + `paths`
  shadow the module for `tsc` only.
- **remark `hProperties`** carry `data-pp-*` onto HTML output; for
  `mdxJsxFlowElement` we push `mdxJsxAttribute`s instead, so components receive
  them as props and must spread `data-*` onto their root (all bundled components do).
- **MDX `run()`** needs `useMDXComponents` passed because the host compiles with
  `providerImportSource: "#"`.
- **Bash heredocs with certain characters** get rejected by the tool ("control
  characters"); the Write tool is the fallback. A `python3 - <<'PY' || bun -e`
  fallback chain also mis-parsed; don't chain heredocs with `||`.
- **t3code preview `snapshot` and `type` fail** on this machine but
  `preview_evaluate`/`click`/`navigate` work; DOM state was verified via evaluate.
  React state updates aren't visible in the same evaluate tick as the dispatched
  click; await ~100 ms first.
- **Test fixture gotcha:** rewriting a page without frontmatter drops its `order`,
  which changes sort position (that was a test bug, not a store bug).
- **Registering the demo session mutates `examples/demo`** (host writes
  `feedback.json` and bumps `session.json`). `examples/**/feedback.json` is
  gitignored; restore `session.json` before committing.
- **Bun `--compile` embeds files** imported `with { type: "file" }`; the import value is a
  `B:/~BUN/root/<name>` path usable with `Bun.file`, and `.type` still comes from the
  extension. Cross-compiling (`--target=bun-<os>-<arch>`) works from one machine; each
  binary is ~100-125 MB (Bun runtime + mermaid). `embedded-ui.ts` is generated before the
  build and the committed stub restored after, so the tree stays clean.
- **Bundler warning** "Unsupported JSX runtime" during `bun build --compile` comes from a
  doc comment in estree-util-build-jsx; harmless.
- **GNU sed treats an escaped pipe as alternation.** A "fix the escaped pipe" sed rewrote
  every double space in README.md (commit 5093e86; fixed in 3aa766e). Use perl or the Edit
  tool for anything containing a pipe.
- **A host started before an upgrade keeps running old code.** `pp version` shows the
  running host's version; `pp stop` + `pp serve` picks up the new one.
- **Concurrent writers race on feedback.json.** Viewer error reports, compile-time reports
  from `summary()`, and human feedback all do read-modify-write; on Windows the losing
  rename fails with EPERM. Fixed with a per-session promise chain (`SessionStore.locked`)
  plus a short EPERM/EBUSY retry in `writeJsonAtomic`. Locked methods are not re-entrant:
  internal callers use the `*Unlocked` variants.
- **remark puts `hProperties` of a `code` node on the inner `<code>`**, not the `<pre>`; the
  `Pre` override merges data attrs from the child. `RenderProblem` also resolves its block
  from the DOM (`closest("[data-pp-block]")`) so placeholders are always located.
- **MDX throws on unknown components before rendering anything** (`_missingMdxReference`),
  so an error boundary alone would blank the page. The host detects unknown capitalised
  JSX names at compile time (`KNOWN_COMPONENTS` in protocol) and the UI substitutes
  placeholder components for them.
- **Do not depend on the file watcher for correctness.** A write that lands before chokidar
  is ready (right after host start) is missed. Render errors are therefore cleared on every
  recompile with a new hash (any `getPage`), and `pp errors`/`pp review`/`pp wait` fetch the
  session summary first, which compiles every page.
- **`git diff` showing `Bin` for a `.ts` file means a stray NUL byte.** `state.tsx` had two,
  from writing a NUL key separator as a raw byte; git classifies any blob with a NUL in its
  first 8 kB as binary. Use the `"\0"` escape in source. `git diff --text` shows the diff anyway.
- **Hono's Bun WebSocket adapter hands every event a fresh `WSContext` wrapper.** The host
  tagged the wrapper in `onOpen` and looked for the tag in `onClose`, so closed viewers were
  never removed: `clients` only grew, and the host could never look idle. Found by the
  auto-update E2E; fixed by keying clients on `ws.raw` (the underlying Bun socket), with a
  regression test (`packages/host/test/ws-activity.test.ts`).
- **Bun 1.3.0 has no `Bun.Archive`**, and the installed skill has no node_modules, so the skill
  carries its own tar reader/writer (`skill/scripts/_tar.ts`). Old GNU tar headers
  (`ustar  `) put atime/ctime where POSIX ustar has the name prefix; only use the prefix when
  byte 262 is NUL.
- **Electrobun's updater compares build hashes, not versions**, and would happily "update" a
  newer build to an older release. The desktop shell checks `isNewer()` before downloading.
- **With `release.baseUrl` set, `electrobun build --env=stable` diffs against the latest
  release at build time.** Verified locally against v0.1.0: fetched
  `stable-win-x64-update.json` through the `latest/download` redirect and produced a 47 KB
  `stable-win-x64-<prevHash>.patch` (vs a 35 MB full tarball). Canary builds find no canary
  files there and skip patching.
- **GitHub `releases/latest/download/<asset>` works for update discovery** without the API
  (no rate limit): one redirect to the newest non-prerelease release's asset.
- **`bun-types` has no `windowsHide` for `Bun.spawn`**; detached spawns are what we have.
- **Root `scripts/` was not covered by any typecheck.** Added `../scripts` to the skill's
  tsconfig include (they are skill release tooling).
- **`Bun.spawnSync` blocks the event loop on Linux but pumps it on Windows.** The auto-update
  E2E hosts its fake release server in its own process; with a synchronous `pp()` helper the
  downloads deadlocked on the Linux runner (first CI run of the E2E) while passing on Windows.
  The helper is async now. Any test that serves HTTP in-process must spawn children async.

## Progress log

- 2026-09-09: researched; no prior implementation found; git init.
- 2026-09-09: protocol, host, UI, skill, example, README, tests written.
  `bun run typecheck` clean across 5 workspaces; `bun test` 17/17.
  E2E on a scratch port: `pp serve/new/page/review/wait/reply/resolve/feedback`
  verified; traversal blocked; malformed JSON -> 400.
  Browser (t3code preview): demo renders 27 blocks, Mermaid SVG + uPlot present,
  block click opens composer, submit creates marker + sidebar item, "Send to agent"
  batches.
- 2026-09-09: desktop shell on Electrobun 1.18.1; `electrobun build` OK on Windows.
- 2026-09-09: built app launched and served the UI from its in-process host; installer run for real; all five workspaces typecheck; committed.
- 2026-09-09: pushed to github.com/TomSawyerLabs/plan-presenter (public). Added oxfmt/oxlint/lefthook, formatted, fixed lint. Added CI (check + 5-platform desktop matrix). First run green on all five: linux x64/arm64 (`*-Setup.tar.gz` + `.tar.zst`), windows x64 (`*-Setup-canary.zip`), macOS arm64/x64 (`.dmg` + `.app.tar.zst`), each with `*-update.json`. Artifacts ~40-70 MB per platform, ~5 min wall clock.
- 2026-09-10: version 0.1.0. Host binaries (Bun compile, UI embedded), `pp serve` binary
  fallback, `pp stop/update/version`, release.yml (tag must match package.json; builds via
  ci.yml with stable desktop env; GitHub Release with binaries + installers + skill tarball).
  Local binary smoke test OK. CI green with the new host-binaries job (all five targets,
  linux-x64 smoke-tested on the runner). Release workflow dispatched manually as a dry run: all build jobs green, release step skipped (no tag) as designed.
- 2026-09-10: render errors -> agent (system feedback kind `error`; compile, component,
  mermaid, chart, asset, runtime sources; auto-resolve on page change; `pp wait` wakes on
  them; `pp review` refuses with open errors; `pp errors`). Human sees placeholders only.
  Dead-host detection (4 s heartbeat), "lost connection" + "NOT saved" banners, text kept
  on failure. Per-session write lock after an EPERM race surfaced in testing. Verified in
  the browser end to end (placeholders, reports with line ranges, disconnect/reconnect,
  retry saved).
- 2026-09-10: v0.1.0 tagged and released via release.yml (all jobs green, GitHub Release with
  21 assets). Verified from a scratch PP_HOME with no checkout: skill tarball from the release,
  `pp serve` downloaded `pp-host-windows-x64.exe` (87 MB), host 0.1.0 up, session + UI OK.
- 2026-09-11: auto-update implemented (see Decisions). `bun run check` green, 78 tests.
  `scripts/e2e-autoupdate.ts` (real compiled host + real packaged skill vs a fake release
  server) passes on Windows: download + start, update with restart deferred while a viewer
  is connected, background idle restart into the new binary, one-time agent notice, tampered
  release refused with nothing changed, stop. Its first run caught the WebSocket client leak.
  Local stable desktop build generated a 47 KB delta patch against v0.1.0.
- 2026-09-11: desktop updater verified against the real GitHub v0.1.0 release from an
  unpacked stable build (temp copy, scratch port): claiming 0.3.0 it saw 0.1.0 and ignored it
  (downgrade guard); claiming 0.0.1 it downloaded the 35 MB bundle via latest/download in ~2 s,
  decompressed it and reached "download-complete" (the Restart/Later prompt point). Test copy,
  stable app-data and desktop-update.log removed afterwards.
- 2026-09-11: pushed 27359d9 (host health fields + WebSocket leak fix), abb5710 (auto-update)
  and 66d2b2e (E2E runs pp async; its first CI run deadlocked on Linux). CI green on all jobs;
  the auto-update E2E passes on the Linux runner as well as Windows. Next: the user pushes
  `v0.2.0` (release.yml packages the skill, writes manifest.json, uploads delta patches).
  Friends on 0.1.0 re-run the install command once.
- 2026-09-11: v0.2.0 tagged on user go-ahead; release.yml green on all jobs. The release carries
  manifest.json (sha256 + size for every asset), five host binaries, desktop installers and
  update tarballs, a delta patch per desktop platform against v0.1.0, and the skill bundle
  (version.json channel "release"). Clean install from the release on Windows: skill unpacked
  with system tar, `pp serve` downloaded the host from the v0.2.0 tag (sha256 matches the
  manifest), `pp auto-update now` reports current, session + UI OK, scratch dirs removed.
- 2026-09-11: `feat/reviewer-invites` rebased onto 94ca640 in `.worktrees/reviewer-invites`;
  `bun run check` green (87 tests), UI built. Two pre-existing issues fixed on the branch:
  `packages/ui/src/state.tsx` contained two literal NUL bytes (the render-error dedupe key
  separator, written as a raw byte instead of the `"\0"` escape) since 8d4b051, so git
  showed it as binary in every diff; and its big `useMemo` omitted `guarded` from its deps
  (oxlint `react(memo-dependencies)` warning), now a `useCallback` listed as a dep.
  `~/.plan-presenter/config.json` records `repoDir` = the main checkout (master), so
  `pp serve` will not run this branch until it is merged, or `repoDir` is pointed at the
  worktree for a trial.
- 2026-09-11: v0.3.0 released. Merge 9a251ff, version bump 191e617, CI green, tag on user
  go-ahead ("ship them in v0.3.0"); release.yml green, all 27 assets present, latest
  manifest.json reports 0.3.0. Invite flow smoke-tested against the checkout (mint links,
  reviewer feedback stamped with the name, per-reviewer `/send`, formatter `By reviewer:` +
  `— Reviewer:` lines, 403 on another reviewer's item). Cross-release auto-update verified in
  a scratch PP_HOME: 0.2.0 release skill + `pp serve` fetched host 0.3.0 (first use pulls
  latest) and the detached updater upgraded the skill files to 0.3.0 (update-state.json
  `installed.from: 0.2.0`, `hostRestart: none`); the updated SKILL.md/pp.ts carry `invite` /
  `reviewers`. Dev skill on this machine reinstalled. `.worktrees/reviewer-invites` left
  in place for the session that owns it.
- 2026-09-13: level-triggered delivery (unreleased; lands in 0.4.0). The user asked whether
  the host should become a persistent daemon so a dead agent finds its answers waiting on
  resume. It already was one (detached `pp serve`, pid file, feedback on disk), but `pp wait`
  was edge-triggered: a batch sent while no waiter was attached was only visible via
  `pp feedback --since N`, and a resumed agent does not know N. Added `deliveredBatch` (agent
  cursor) to `feedback.json`, `GET /wait` returns the oldest undelivered batch at once with
  `pending: true`, `POST /delivered {through}` advances the cursor (the CLI calls it after
  printing, so a crash in between replays rather than drops), `SessionSummary.undeliveredBatches`
  feeds `pp status`. Empty sends are not counted. Old CLI + new host: the old CLI never
  acks, so it would see batch 1 replayed on every wait; the updater ships both together and
  the new CLI ignores a 404 from an old host. Decided against an OS service: the detached
  process already outlives agents; a service only adds reboot survival at the cost of
  per-OS installers and a service-aware updater. User-scope autostart is the cheaper step if
  wanted. Remote agents (other machines) need a configured host URL, a no-spawn ensureHost,
  and the auth token first.
- 2026-12-08: v0.4.0 released on the user's "publish please": version bump d7ce3e5 (cloud
  hosting, multi-user review UX, level-triggered delivery), CI green, Workers Builds deployed
  it (`plans.isozilla.com/api/health` reports 0.4.0, same UI bundle hash as the local build),
  tag `v0.4.0` pushed, release.yml run 48207232965. Dev skill on this machine reinstalled
  (0.4.0) and the idle local host restarted onto the new code.
- 2026-12-10: "I'm done reviewing" removed in both modes (user: "superfluous"), with the
  `/reviewers/:rid/submit` route, `reviewer.submitted`, and `submittedAt` (d588fd0). User
  chose "each comment at once" over a quiet-period batch: the cloud DO passes
  `deliverEachComment`, so every human comment, reworded comment or answer, and reply (whole
  thread) gets its own batch and wakes `pp wait`; resolving does not. Local keeps "Send to
  agent". Released as v0.4.1 on the user's "yes" (bump d30c52d, CI green, prod
  `/api/health` 0.4.1 with no done button in the live bundle, release run 48673785804 green,
  27 assets, latest manifest 0.4.1).

## Open questions for the user

1. Electrobun 2.0 / Hutch: migrate now or later? Recommendation: later; the shell
   is ~60 lines and 1.18.1 builds.
2. Should sessions default to living inside the project
   (`<project>/.plan-presenter/<id>`) instead of `~/.plan-presenter/sessions`?
   Recommendation: keep the home default (no repo pollution); `pp new --dir` when wanted.
3. Code highlighting (Shiki, as t3code uses) in pages: not included yet to keep the
   bundle small. Add?

## Follow-ups (not started)

- Electrobun 2.0/Hutch migration; app icon; tray/menu; "open in app" from `pp review`.
- Auth token + HTTPS mode for LAN/remote use.
- Shiki code highlighting; image lightbox; keyboard navigation between blocks.
- t3code native integration: MCP toolkit `plan/` (tools: plan_open, plan_wait,
  plan_resolve), contract module, `RightPanelKind` "plan", `Transport` over Effect
  RPC, feedback -> `thread.turn.start`.
  Parallel wiring a new toolkit needs (from the survey): tool descriptions for the
  agent prompt in `apps/server/src/provider/CodexDeveloperInstructions.ts`; per-toolkit
  enable toggle in `packages/contracts/src/settings.ts` +
  `apps/web/src/components/settings/IntegrationsSettings.tsx`; a request/response
  contract like `packages/contracts/src/previewAutomation.ts` carried by a broker
  (`PreviewAutomationBroker.ts` is the model); timeline labels in
  `packages/client-runtime/src/work-log/presentation.ts`. The preview feature is
  split across four dirs (`apps/desktop/src/preview`, `apps/server/src/mcp/toolkits/preview`,
  `apps/server/src/preview`, `apps/web/src/components/preview`); mirror that split.
- Compile errors that are reported at write time never reach a viewer, so their agent
  message is the only signal; consider also surfacing the count in `pp status`.
- Agent-side hook: auto `pp wait` via a Stop hook (like bulletin-board's async
  rewake) so the agent resumes when feedback arrives without a blocking bash call.
  Level-triggered wait (2026-09-13) is the prerequisite: the hook asks "anything
  undelivered?" rather than blocking.
- Host lifetime beyond the detached process: user-scope autostart at login (Windows
  scheduled task, macOS LaunchAgent, systemd user unit) if reboot survival for LAN
  reviewers turns out to matter. Not a system service.
- Remote agents: `PP_HOST`/config host URL so an agent on another machine talks to the one
  host, with `ensureHost` refusing to spawn when the URL is not loopback. After auth.
- UI: show "sent, agent has not picked this up yet" from `undeliveredBatches` so the human
  knows a dead agent has not read them.
- Release workflow: tag -> build all platforms -> GitHub Release with installers; then let `pp serve` fetch a release instead of needing a checkout.
- Move CI runners to Blacksmith once the workflow is stable.

## Things not to do

- Do not rename `master` to `main`.
- Do not expose any endpoint that runs a shell command or opens arbitrary URIs.
- Do not let the UI compile MDX in the browser (keep the host as the compiler).
- Do not commit `examples/demo/feedback.json` or a mutated `examples/demo/session.json`.

## Named reviewers via invite links (2026-09-10)

**Ask (Cameron):** a standard way to collect reviews from other people, each
identified by a unique URL, so the agent knows who said what.

**Decisions**

- Reviewer records live on the session manifest (`reviewers[]`, manifest
  version 2; v1 files still parse). The token is the secret; browsers get
  `ReviewerPublic` (token stripped) via the session summary.
- Identification is `X-PP-Reviewer: <token>` (or `?reviewer=`) on requests.
  The UI reads `?reviewer=<token>` from the query string (before the hash) and
  sends the header on everything. No token = owner path, unchanged. This is
  attribution, not authentication, consistent with the no-auth decision.
- Feedback and replies gain an optional `reviewer: {id, name}`; a rename copies
  the current name onto the reviewer's existing items so `feedback.json` is
  self-describing.
- Reviewer permissions: create freely, reply on anyone's item, edit/delete/
  resolve only their own (403 otherwise). "Send to agent" batches only their
  pending items and stamps `submittedAt`; `/submit` marks done with nothing to
  send and wakes `pp wait` (new `reviewer.submitted` live event).
- Markdown digest: `— Reviewer: <name>` on each item heading, a `By reviewer:`
  count line, reply attribution.
- CLI: `pp invite <session> [name ...] [--count N]` and `pp reviewers <session>
[--json]`; links print in local and LAN forms (LAN only when bound 0.0.0.0).
- UI: "Reviewing as <name> · change" pill in the header; a name prompt modal on
  first visit when the invite had no name; reviewer tags on cards ("you" for
  own); Resolve/Delete hidden on others' items; "I'm done reviewing" button in
  the sidebar when nothing is pending. No `title=` tooltips anywhere.
- `Transport` gained `me`, `renameReviewer`, `submitReview`; embedders must
  implement them (pre-1.0, acceptable).

**Progress**

- [x] protocol + host + tests (`535e83f`, by a background agent that then hit a
      session rate limit).
- [x] UI, CLI, docs (this session, follow-up commit on the same branch).
- [x] Smoke-tested end to end on a scratch host (port 27499): `pp invite` prints
      local + share links; unnamed invite prompts for a name and the rename
      lands on the manifest; a reviewer's comment is stamped, tagged "you" in
      their tab, "Rudy Test" with Reply-only in another reviewer's tab, and
      Reply/Resolve in the owner tab; "Send to agent" marks them done;
      `pp feedback --batch 1` shows `— Reviewer: Rudy Test` and the
      `By reviewer:` line. Note: `lanUrl` picks the first non-internal IPv4,
      which on this machine is Tailscale (100.64.0.1); pre-existing behaviour.
- [x] 2026-09-11: reviewed (host/protocol diff read in full) and merged into master as 9a251ff on
      Cameron's go-ahead ("take its improvements and ship them in v0.3.0"); dev skill reinstalled.
- [x] 2026-09-11: rebased onto master 94ca640 (auto-update, health identity, e2e). Conflicts
      only in .gitignore, SKILL.md and pp.ts (master moved serve/stop into `_host.ts` and
      the usage text into a `USAGE` constant; the invite/reviewers commands were re-attached
      there). `pp wait` now reports `reviewer.submitted` ("Reviewer X marked their review
      done") and names the reviewer on a batch. Full `bun run check` green after the rebase.

## Respond in the document, not the feed (2026-10-24)

**Ask (Cameron):** "I'm not a fan of the feed of comments on the right. I don't go
back and read those... I just noticed I'm missing a bunch of context the agents have
been trying to give me. The main responses should go back via the agent that was
tasked with looking at the feedback. It can decide if there were questions that
needed answering, clarifications, or just direct changes to the plan/document."

**Evidence:** `~/.plan-presenter/sessions/sentinel-t3-dev/feedback.json` has ~45
resolved items, each with an agent `pp reply`. Several carry content that exists
nowhere in the pages ("I cannot mint Cloudflare tokens with the credentials I hold",
"Settled from source: the server reads T3CODE_HOST / T3CODE_PORT", the OAuth callback
port detail). Resolved items are what the sidebar shows least, so this is exactly the
context that was missed.

**Decisions**

- The document is the response channel. For each item the agent changes the page
  (the edit is the answer), writes the answer to a question into the page where it
  was asked, or asks back with a `<Question>` placed next to the block. Anything the
  human needs to read goes in a page; anything that does not matter is not said.
- `pp reply` leaves the agent loop (SKILL.md, digest footer). Superseded 2026-12-21:
  replying is gone entirely (see "Feedback only, no replies").
- The human finds the agent's responses through **"changed since you sent"
  highlighting**: at each "Send to agent" (and "I'm done reviewing") the host
  snapshots every page's block content hashes for that viewer (owner or invited
  reviewer) into `baseline.json`. Changed blocks are marked **updated**, pages not in
  the snapshot **new**. A banner counts the updates with "Show me / Next update" and
  "Mark as read" (rebaselines to now). Marking rule (`changedBlockIds`): a block new
  throughout (a new `<Question>`, a rewritten list) is marked whole; one changed in
  part marks only the changed parts (an edited list item, not its list); a container
  whose own props changed but not its children is marked itself.
- Block content hash = FNV-1a of the block's whitespace-normalised source slice, so
  chart data in JSX expressions counts too (block ids hash only a 120-char text
  excerpt, which would miss those).
- The sidebar stays as the human's outbox (unsent drafts + items the agent has not
  handled) and defaults to the "open" filter; resolved history is one click away.

**Progress**

- [x] protocol: `BlockInfo.hash` + `parent`, `PageSummary.changedBlocks/isNew`,
      `SessionSummary.changesSince`, `BaselineFile`, `changedBlockIds`
- [x] host: compile hashes, baseline on send / reviewer done, `POST /seen`, per-viewer
      diff in `summary(id, viewer)`; `packages/host/test/updates.test.ts` (12 tests)
- [x] UI: updated-block highlight (violet `--pp-updated`), tab badges, banner with
      Show me / Next update / Mark as read, sidebar defaults to "open". Banners now
      share one `.pp-banners` grid cell; before, two banners at once overlapped.
- [x] skill: SKILL.md "Answer in the document" section + kinds table, digest footer,
      `pp reply` stderr reminder, README; dev skill reinstalled
- [x] verified on a scratch host (port 27498): a send, then an agent edit of a
      paragraph + list item, a new `<Question>` and a new page gave "updated 4 places
      ... (11:07 PM PDT)", tabs "Overview 3" / "Risks new"; Next walked all four and
      wrapped; Mark as read cleared everything. `bun run check`: 104 pass.
- [ ] Cameron restarts the running host (port 27411, 4 viewers connected) to pick
      this up; not done by the agent so open review tabs are not interrupted.

**Findings**

- The first rule ("innermost changed block") marked only the inner paragraph of a
  brand-new `<Question>`; replaced by the whole / part / own-props rule above.
- The t3 preview tab could not take screenshots (snapshot timed out every time) and,
  being unpainted, froze the 120 ms box-shadow transition, so `getComputedStyle`
  read "no shadow" on freshly marked blocks. With `transition: none` the styles were
  right. Not a bug in the UI.
- Sessions with pages compiled before this change have no hashes in old anchors;
  only live compiles matter, and every page is recompiled on host start.

## Honest "Send to agent" (2026-10-25, branch `honest-send`)

**Ask:** the sidebar said "Sent batch #N. The agent will pick it up." That is false
when no agent is in `pp wait` (the host only holds the batch), and batch numbers mean
nothing to the human: the agent can read every item and resolves them one by one, so a
send is just "ready, go".

**Decisions**

- After a send the sidebar says "Sent N comments." plus "Your agent has them." when an
  agent is in `pp wait` on the session or the delivery cursor has reached that send,
  otherwise "Saved. Your agent will see them next time it checks." It updates live and,
  after a reload, still reports this viewer's items no agent has picked up.
- The host knows from its open long-polls: `SessionSummary.agentWaiting` (live, not
  stored) and an `agent.waiting` event on each change. A 5 s grace (`waitGraceMs`)
  bridges the gap between one 25 s poll and the next; a poll whose client disconnects
  stops counting at once (Bun aborts `Request.signal`, covered by a test).
  `SessionSummary.deliveredBatch` exposes the cursor so the UI can tell when its own
  send was picked up.
- Batch numbers are gone from the UI (the per-item "batch N" label too). Batches stay
  internal: the `pp wait` cursor and the "updated since you sent" baseline need them.
- SKILL.md: agents work from `pp feedback <id> --open`, not only what a wait printed.

**Progress**

- [x] host + protocol, tests in `packages/host/test/delivery.test.ts`
- [x] UI: `packages/ui/src/send-status.ts` (pure, tested) used by the sidebar
- [x] SKILL.md + README
- [x] verified on a scratch host (port 27497): Send with no agent showed "Sent 2
      comments. Saved. Your agent will see them next time it checks."; after a held
      pickup + an agent long-poll it flipped live to "Your agent has them."
- [ ] merge `honest-send` into master and restart the running host (port 27411) —
      left to Cameron

## Feedback only, no replies (2026-12-21, branch `t3/plan-presenter-feedback-only`)

**Ask (Cameron):** "plans isn't really meant to be a place for conversations. just
feedback." An agent had drafted a reply to a teammate's comment and offered to post it.

**Decisions**

- Nobody can reply to a comment, local or cloud, person or agent: no Reply button, no
  `pp reply`, no `/replies` route (404), no `addReply`. No compatibility path.
- `POST /feedback` accepts only `author: "human"` (400 otherwise), so an agent cannot
  leave a sidebar item as itself either. Render errors have their own route.
- People still leave, reword, resolve, and delete their own feedback.
- SKILL.md and the digest footer tell agents not to draft or offer replies.
- The "agent replied" tag is now "seen by agent" (`acknowledged` comes only from `pp ack`).
- Stored replies go away once incorporated (Cameron: "Incorporated replies probably should
  go away"): shown read-only while their comment is open, hidden in the sidebar and the
  agent's digest once it is resolved. They stay in the stored feedback; nothing was deleted.

**Progress**

- [x] protocol, host, UI, CLI, SKILL.md, README, tests
- [x] Cameron's yes to push to master and release ("Yes, OK to publish")
- [x] v0.4.2 released 2026-12-21 (bump 3d09bf5, CI green, prod `/api/health` 0.4.2 with no
      Reply box in the live bundle, release run 50914749505 green, 27 assets, latest manifest
      0.4.2, released skill has no `pp reply`)
