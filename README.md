# plan-presenter

[![CI](https://github.com/TomSawyerLabs/plan-presenter/actions/workflows/ci.yml/badge.svg)](https://github.com/TomSawyerLabs/plan-presenter/actions/workflows/ci.yml)

An AI agent writes a plan, analysis, or design as MDX pages (Markdown plus a
small set of React components: charts, Mermaid diagrams, media, folder links,
inline questions). A human opens it in a browser or the desktop app, clicks on
**any** paragraph, list item, chart, or diagram to leave feedback, and presses
**Send to agent**. The agent's `pp wait` call returns, with the feedback as
Markdown pointing at exact source lines. The agent answers in the pages
themselves (edits, answers written where the question was asked, new
`<Question>`s), the UI live-reloads and marks every block that changed since
the human sent, and the loop repeats.

```
agent ──writes .mdx──▶ session dir ◀──watches── host (Bun) ◀──HTTP/WS──▶ browser / desktop app
agent ◀── pp wait ─────────────────────────────── host ◀── "Send to agent" ── human
```

## Several reviewers

`pp invite <session> "Chris" "Rudy"` mints one private link per person
(`…/?reviewer=<token>#/s/<id>`). The host stamps feedback that arrives through a
link with that reviewer's name, limits edits and deletes to their own items,
and sends only their items on "Send to agent". `pp reviewers <session>`
lists who has opened their link. The
plain URL remains the owner's, with full rights. This is attribution, not
authentication: the host still has no auth, so share links on trusted
networks only.

## Cloud instance (shared with a team)

`packages/cloud` runs the same sessions as a Cloudflare Worker, for a team.
It is invite-only and sends no email. Sessions belong to **groups**:

- **Admins** (instance-wide) create groups and manage anyone. The first admin
  sets the instance up; admins can make others admin.
- **Contributors** (per group) create sessions, edit pages, resolve anyone's
  feedback, add reviewers, make guest links, and mint agent tokens.
- **Reviewers** (per group) read and leave feedback; they edit only their own.
- **Guests** comment on one session through a private link, with no account.
- People outside a group cannot see it.

Signing in:

- **Members use passkeys.** Adding a new person to a group makes a sign-in
  link (single use, 7 days) that you send them yourself; opening it creates a
  passkey on their device. The same kind of link replaces a lost passkey
  (admins for anyone; contributors for reviewers). Each person can add more
  passkeys on their account page.
- **Guests** get a link per person from the session's Guests button (or
  `pp invite` on a remote). It opens only that session, works until revoked,
  and needs no passkey.
- Browser sessions are an HttpOnly cookie, 30 days sliding. Sign-in endpoints
  are rate limited per IP. Every stored secret is a SHA-256 hash.

Storage: D1 for people, passkeys, groups, memberships, guests, the session
list, and agent tokens; one SQLite Durable Object per session (pages,
feedback, live sockets, `pp wait`); R2 for assets.

Agents use a bearer token per machine, scoped to one group: a contributor
creates it on the group page, and the agent's human runs the command shown
there:

```sh
pp remote add work https://plans.example.com    # asks for the token
pp new --remote work "Storage plan"    # prints a local folder: write pages there
pp review <session> --open             # uploads the folder's changes, then as usual
```

Every other command (`wait`, `feedback`, `resolve`, …) works unchanged and
finds the session's remote itself. Folder links show as copyable paths.

There is no "Send to agent" on a cloud instance: saving a new or
edited comment shares it with everyone and sends it to `pp wait`.

The UI detects the mode from `/api/health`. Develop and test with:

```sh
cd packages/cloud
bun run typecheck   # wrangler types --check + tsc
bun run test        # Vitest in workerd (@cloudflare/vitest-plugin)
```

### Deploying an instance

`wrangler.jsonc` holds no instance values; each instance supplies its own:

1. In the Cloudflare account: a D1 database `plan-presenter`, an R2 bucket
   `plan-presenter-files`, and a Worker `plan-presenter` with a custom domain.
   Passkeys are bound to that hostname, so the Worker has no `workers.dev` or
   preview URL.
2. One Worker secret, set before the first deploy (a deploy fails while it is
   missing): `SETUP_TOKEN`, a random string of at least 24 characters, e.g.
   `openssl rand -base64 32`.
3. Deploy from the repo root (Cloudflare Workers Builds, or by hand):
   `bun run build`, then `bun run --cwd packages/cloud deploy`, which applies
   D1 migrations and deploys.
4. Open the site. While it has no admin it shows setup: enter the setup token
   and your name, and create a passkey. Setup closes once an admin exists.

## Layout

| Path                | What                                                                                                                                                                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/protocol` | Zod schemas and types shared by everything: session manifest, compiled pages, block anchors, feedback, live events; the agent-facing Markdown formatter.                                                                                       |
| `packages/host`     | Bun host: compiles MDX with per-block anchors (stable ids + source lines), watches session dirs, stores feedback as JSON in the session dir, serves the UI, REST + WebSocket, safe "open folder". Framework-agnostic core plus a Hono adapter. |
| `packages/ui`       | React UI (Vite). Click-anywhere feedback, selection quoting, gutter markers, feedback sidebar, live reload. Exported as an embeddable `<PlanPresenter>` with a pluggable `Transport`.                                                          |
| `packages/cloud`    | Cloudflare Worker for a shared team instance: passkey sign-in, groups and roles in D1, one Durable Object per session, assets in R2. Serves the same UI.                                                                                       |
| `apps/desktop`      | Thin Electrobun shell: runs the host in-process and opens a native window.                                                                                                                                                                     |
| `skill/`            | Installable agent skill: `SKILL.md`, the dependency-free `pp` CLI, an authoring reference.                                                                                                                                                     |
| `examples/demo`     | A sample session (register it to try the UI).                                                                                                                                                                                                  |
| `plans/`            | Living design/progress doc.                                                                                                                                                                                                                    |

## Install (any machine with Bun)

Grab the skill bundle from the [latest release](https://github.com/TomSawyerLabs/plan-presenter/releases/latest)
and unpack it into your skills directory:

```sh
mkdir -p ~/.claude/skills/plan-presenter
curl -L https://github.com/TomSawyerLabs/plan-presenter/releases/latest/download/plan-presenter-skill.tar.gz \
  | tar -xz -C ~/.claude/skills/plan-presenter
```

The first `pp serve` downloads a self-contained host binary for your platform
(`pp-host-<os>-<arch>`: Bun runtime + host + UI, ~100 MB) into
`~/.plan-presenter/bin`. From then on the install keeps itself current (see
[Updates](#updates)). Desktop installers for Windows, macOS, and Linux are on
the same release page.

Installed 0.1.0? Run the command above once more: 0.1.0 predates the updater.

## Updates

Release installs update themselves; there is nothing to run.

- **When:** any `pp` command checks, at most every 6 hours, by spawning a
  detached background job, so no command ever waits on the network.
- **What:** each release publishes `manifest.json` with the sha256 and size of
  every asset. The job reads it from GitHub's `releases/latest/download`, and
  installs a newer host binary and skill bundle only if the checksums match.
- **Host restart:** host binaries live in versioned folders under
  `~/.plan-presenter/bin/`, so the running one is never overwritten. The host
  is restarted into the new version only when it is idle: no session open in
  a browser, no agent in `pp wait`, no API calls for 30 seconds. Otherwise it
  retries every 10 minutes. A binary that fails to start is rolled back to the
  previous version.
- **Agents:** the next `pp` command prints a one-time `plan-presenter updated
X -> Y; re-read SKILL.md` notice.
- **Desktop app:** checks shortly after launch and every 6 hours, downloads in
  the background (a delta patch when available), and asks before restarting.
- **Control:** `pp update` updates immediately; `pp auto-update off` (or
  `PP_NO_AUTO_UPDATE=1`) turns background updates off; `pp version` and
  `pp auto-update status` show what is installed and when it last checked.
  Logs: `~/.plan-presenter/update.log` and `desktop-update.log`.

Development installs (below) never self-update; they follow their checkout.

## Development install (from a checkout)

```sh
git clone git@github.com:TomSawyerLabs/plan-presenter.git
cd plan-presenter
bun install
bun run build                       # builds the UI into packages/ui/dist
bun run skill/scripts/install.ts    # installs the skill to ~/.claude/skills/plan-presenter
                                    #   (--project for ./.claude/skills)
```

The installer records the checkout in `~/.plan-presenter/config.json`, so
`pp serve` runs the host from source (serving `packages/ui/dist`) instead of
the prebuilt binary. A development install (`version.json` channel `dev`) never
self-updates, so re-run `bun run skill/scripts/install.ts` after changing the
skill.

Then, as an agent (or by hand):

```sh
PP="bun run ~/.claude/skills/plan-presenter/scripts/pp.ts"
$PP serve                           # starts the host at http://127.0.0.1:27411 (add --lan for 0.0.0.0)
$PP new "My plan" --root "$PWD"     # prints the session dir + URL
# write <session dir>/pages/01-overview.mdx ...
$PP review <id> --open              # marks awaiting-review, opens the browser
$PP wait <id>                       # blocks until the human presses "Send to agent"
# answer in the pages, then:
$PP resolve <id> <feedbackId>...
```

To look at the bundled example: `$PP serve`, then register it:

```sh
curl -X POST -H 'content-type: application/json' http://127.0.0.1:27411/api/sessions/register \
  -d '{"dir":"<abs path to>/examples/demo"}'
```

and open `http://127.0.0.1:27411/#/s/demo`.

## Development

```sh
bun run dev        # host with hot reload on :27411 (serves packages/ui/dist if built)
bun run dev:ui     # Vite dev server on :27412, proxies /api and /ws to the host
bun run typecheck  # every workspace
bun test           # host + protocol unit tests
bun run check      # format:check + lint + typecheck + test (what CI runs)
```

Formatting is oxfmt, linting is oxlint; lefthook runs both on staged files at
commit (installed by `bun install` via `prepare`).

Desktop shell (Electrobun 1.18; downloads platform binaries on first run):

```sh
bun run build
cd apps/desktop && bun run dev
```

Self-contained host binaries (what `pp serve` uses when there is no checkout):

```sh
bun run build
bun run packages/host/scripts/build-binaries.ts --current   # omit --current for all five targets
packages/host/bin/pp-host-<os>-<arch> --version
```

## Releasing

Bump `version` in every `package.json` and in `apps/desktop/electrobun.config.ts`,
commit, then push a matching tag:

```sh
git tag v0.1.0 && git push origin v0.1.0
```

`.github/workflows/release.yml` checks the tag against `package.json`, runs the
full CI with stable desktop builds, and creates a GitHub Release carrying the
host binaries, the desktop installers, and the skill bundle. Nothing is
published from a workstation. Agents push a release tag only after the
maintainer has approved that specific tag.

## Session layout (what the agent writes)

```
<session dir>/
  session.json       id, title, status, allowedRoots, page order, meta
  pages/*.mdx        one page per file; frontmatter title/order
  assets/**          images, video, audio (served read-only)
  data/*.json        chart data
  feedback.json      host-owned; agents may read it directly
  baseline.json      host-owned; what each viewer had seen at their last send
```

Sessions live under `~/.plan-presenter/sessions/<id>` by default, or anywhere
(`pp new --dir`), which registers the directory with the host.

## Components available in pages

`<Chart>` (uPlot; line/bars/points; inline or JSON-file data), Mermaid via
` ```mermaid ` fences or `<Mermaid>`, `<Question>` (single/multi choice
and free text; answers arrive as feedback), `<Folder path>` and
`[text](file:///…)` (opens the OS file manager on the host machine, only inside
the session's allowed roots; never executes anything), `<Callout>`, `<Section>`,
`<Columns>`/`<Column>`, `<Figure>`, `<Stat>`, `<Video>`, `<Audio>`, `<Embed>` (an
interactive HTML page from the session whose `data-pp-item` elements take
feedback one by one), plus plain
GFM Markdown. Full reference: [`skill/reference/authoring.md`](skill/reference/authoring.md).

## Render errors go to the agent, not the human

Anything that fails to render is reported to the agent automatically as a
system feedback item of kind `error`: MDX compile errors (the host compiles a
page the moment it is written), unknown component names (flagged at compile
time with their line; the viewer renders a placeholder so the rest of the page
still shows), Mermaid syntax errors, chart data problems, missing images or
media, and runtime errors in the viewer. `pp wait` returns them immediately,
`pp review` refuses while any are open, `pp errors` lists them, and they
resolve themselves when the page compiles and renders cleanly again. The human
only sees "Couldn't render this diagram. The agent has been notified."

## Nothing is silently lost

Every feedback item is saved to the host the moment it is submitted; "Send to
agent" only tells the agent that what is already saved is ready. The UI polls the host
every few seconds, so a crashed or hung host shows a full-width "lost the
connection" banner within seconds, and any write that fails shows a "NOT
saved" notice while keeping the text in place to retry. Server-side, writes to
a session are serialised so concurrent reports and feedback cannot clobber
each other.

## Feedback model

Every block-level element gets a stable id (hash of its type + text) and a
source line range at compile time. Feedback anchors to `{page, blockId, block
snapshot, selected text, targetId}` so it stays attached while other parts of
the page change, and shows "block changed" when the anchored text was rewritten.
Kinds: comment, change, question, request (follow-up), approve, reject, answer.
To the human, "Send to agent" is just "ready, go": the agent can read every
item at any time and resolves them one by one, working from the open items
(`pp feedback <id> --open`). Internally a send stamps the pending items with a
batch number, which the UI never shows; `pp wait` returns exactly that batch.
Delivery is level-triggered: the host keeps a per-session cursor of the last
batch an agent picked up, so a batch sent while no agent was waiting (it
crashed, timed out, or had not started) is returned by the next `pp wait`
immediately, oldest first, instead of waiting for the human to send again.
`pp status <id>` shows how many batches are held.

The sidebar tells the human what actually happened: "Sent 3 comments. Your
agent has them." when an agent is in `pp wait` on the session (or has since
picked the send up), otherwise "Saved. Your agent will see them next time it
checks.", and it updates live. The host knows this from its open long-polls:
the session summary carries `agentWaiting` (with a few seconds' grace between
one 25 s poll and the next) and `deliveredBatch`, and an `agent.waiting` event
announces each change.

plan-presenter collects feedback; it is not a place for conversations. Nobody
can reply to a comment in either mode: people leave, edit, or delete their own
comments, and the agent responds by changing the document. (Replies stored
by older versions show, read-only, until their comment is resolved.)

To make those changes easy to find, each block also
gets a hash of its whole source, and "Send to agent" snapshots those hashes
for that viewer (the owner, or each invited reviewer separately). Blocks the
agent adds or changes afterwards are marked **updated** (only the innermost
changed block, so an edited list item marks the item, not the list), new
pages are marked **new**, and a banner walks through them with "Show me /
Next update" until the human presses "Mark as read". The sidebar is the
human's outbox: it shows open items by default, with resolved history a click
away.

## Security posture

The cloud instance authenticates everyone (see above). The local host is
deliberately minimal:

- No authentication. Bind to `127.0.0.1` by default; `--lan` binds `0.0.0.0`
  for viewing from other devices on a trusted network. Tokens can come later
  behind HTTPS.
- The only host-side side effect the UI can trigger is "open in file manager",
  restricted to absolute paths inside the session's `allowedRoots`, resolved
  through symlinks, spawned without a shell, and files are only _revealed_.
- MDX is agent-authored JavaScript that runs in the viewer's browser; treat
  sessions as trusted content from your own agent.

## Integrating into another app (e.g. t3code)

The pieces were cut so a native integration reuses them rather than the
standalone server:

- `@plan-presenter/protocol` is the contract (schemas, block ids, formatter).
- `@plan-presenter/host` exports `SessionStore`, `compilePage`,
  `SessionWatcher`, and `openInFileManager` independently of Hono; wrap them in
  your own RPC.
- `@plan-presenter/ui` exports `<PlanPresenter transport={…} sessionId={…}/>`
  and the `Transport` interface; implement it over your existing connection.
- `formatFeedbackMarkdown` produces the text to inject into the agent's thread.

See `plans/plan-presenter.md` for the t3code-specific notes.

## Status

Core loop works end to end (host, UI, CLI, skill). CI builds the desktop app on
five platforms and cross-compiles host binaries; releases are tag-driven. The
desktop shell is on Electrobun 1.18 (2.0 moved to the "Hutch" toolchain;
migrating is a follow-up). The cloud instance is built and tested; not yet
deployed.
