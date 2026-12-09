# Cloud hosting (Cloudflare Workers) — living plan

## Goal

Run plan-presenter as a team service on Cloudflare: members sign in with
passkeys and guests comment through private links, sessions are organised into groups, and some co-workers get
more trusted roles on some groups. Anyone with access can leave feedback and
questions, and people (or agents) review and act on them later. The local Bun
host keeps working unchanged for solo use.

## Environment

- Repo: `TomSawyerLabs/plan-presenter` (public), branch `master`.
- First instance: `plans.isozilla.com`. A second instance is acceptable.
- Infra (Worker, Durable Objects, D1, R2, Access app, DNS) is changed only
  with per-change approval: stage each change, show it, wait for a yes.

## Decisions already made (don't re-ask)

- Runtime: a Cloudflare Worker (not a tunnelled Bun host).
- ~~Authentication: Cloudflare Access~~, superseded 2026-12-08 by our own auth
  (below). The Access app is already removed (ops `eef13724`): "remove it
  now", no deploy behind Access first.
- Hostname: `plans.isozilla.com`.
- (2026-12-08) Design below approved, including all four former open
  questions: roles Admin / Contributor / Reviewer (Viewer later if needed);
  Access sign-in = Google Workspace domain + one-time PIN for named outside
  emails; only admins add contributors, contributors add reviewers; start
  with one instance, code supports more.
- (2026-12-08) The account is on Workers Paid. The sign-in domain and named
  outside emails live in the ops repo (private), not here. Push to `master`
  approved for the build commits.
- (2026-12-08) Deploy the ops way: ops (`cinderblock/ops`, private) declares the
  D1 database, R2 bucket, empty Worker, custom domain, and Access app with its
  two policies; Cloudflare Workers Builds deploys the code from this repo's
  `master`. ops never deploys by hand, so the earlier `wrangler deploy
--config` idea is dropped. All five instance values are Worker secrets set
  by hand, so this public repo stays instance-free.
- (2026-12-08) **Our own auth instead of Cloudflare Access.** Primary users
  (members) sign in with passkeys; guest commenters need no passkey, a private
  per-commenter URL is enough. Invited only: nobody can sign up. No email
  sending.
- (2026-12-08) Guest links are one session each (the recommended option; the
  question went unanswered, so say so when reporting).

## Design: our own auth (2026-12-08, built)

Replaces "Authentication vs. authorization" and "Agent tokens" below.

- **Members** (admins, contributors, reviewers) sign in with **passkeys**
  (WebAuthn, `@simplewebauthn/server` + `/browser`, the standard library that
  better-auth's passkey plugin wraps; better-auth itself is built around email
  accounts, which this model has none of).
  - **Invite = enrollment link.** Adding someone to a group (or making them an
    admin) produces a single-use link, valid 7 days, that the inviter sends
    however they like. Opening it registers a passkey and signs them in.
  - **More devices**: add another passkey from the account page while signed
    in (phones work through the browser's QR/hybrid flow). **Lost every
    passkey**: an admin, or a contributor of one of their groups, issues a new
    enrollment link; old passkeys can be revoked there too.
  - **First admin**: while there is no admin, `/setup` takes the `SETUP_TOKEN`
    Worker secret once and enrolls an admin; after that it is closed. Admin is
    a flag in D1 (replaces `ADMIN_EMAILS`).
- **Guests** (commenters): a contributor makes a private link per person for
  one session, as local `pp invite` does: their name is stamped on their
  feedback, they edit only their own items, and they see only that session.
  No account, no passkey. Revocable from the session.
- **Links and cookies**: link tokens are 256-bit random, stored as SHA-256
  hashes. Opening a link exchanges it for a session cookie and drops it from
  the address bar. Sessions are server-side rows in D1; the cookie is
  `__Host-` prefixed, HttpOnly, Secure, SameSite=Lax, 30 days sliding.
  Non-GET requests and WebSocket upgrades must carry a matching `Origin`.
- **Agents**: app-issued tokens (`pp_…`), hashed in D1, one group each, shown
  once, sent as `Authorization: Bearer`. `pp remote add <name> <url>` asks for
  the token. This drops Access service tokens, `CF_API_TOKEN`, and
  `CF_ACCOUNT_ID`.
- **Abuse limits**: the Workers rate-limiting binding on setup, enrollment,
  sign-in, and link exchange.
- **Secrets**: only `SETUP_TOKEN`. The WebAuthn relying party is the request's
  hostname, which can only be the custom domain (no `workers.dev`).
- **Cut-over**: done up front. The Access app is gone; the Access API token
  made on 2026-12-08 is no longer needed (the human deletes it).

## Design

### One instance, many groups

- One deployment serves every project. **Groups** sit inside it (flat, no
  nesting); each session belongs to exactly one group.
- A second instance is the same code deployed again with its own config
  (wrangler environment, own D1/R2/Access app). Use one only for a hard
  boundary: a different organisation, Access team, or data that must not share
  storage. Not for ordinary grouping.

### Authentication vs. authorization

- **Access decides who can sign in at all** (the outer gate).
- **The Worker decides what each signed-in person can do**, using group
  memberships stored in D1. Access policies are not used for per-group rules,
  so membership changes need no Cloudflare dashboard edits.

### Roles (per group, plus one instance-wide)

- **Admin** (instance-wide): create groups, manage any membership.
- **Contributor** (per group, the "trusted" role): create and delete sessions,
  push pages, resolve or edit anyone's feedback, add reviewers to the group,
  mint agent tokens for the group.
- **Reviewer** (per group): read sessions, leave feedback and answer
  questions, edit or delete only their own items, press "Send to agent".
- Not a member of a group: cannot see that it exists.

### Storage

- **D1**: groups, memberships, session index (id, group, title, status),
  agent tokens (Access service token ids, scoped to a group; the secret is
  shown once and never stored).
- **Durable Object per session** (SQLite storage): manifest, page sources and
  compiled output, feedback, baselines, batch cursor; holds the live
  WebSockets (hibernation API) and `pp wait` long-polls.
- **R2**: session assets (images, video, audio, chart data files).
- The seam: `SessionStore` becomes an interface; the current filesystem store
  is one backend, the Durable Object store the other. The UI's existing
  `Transport` and the protocol package are shared.

### Agents

- An agent still writes `.mdx` files locally, in a mirror folder that
  `pp new --remote` creates. `pp review` / `wait` / `errors` upload its
  changes first (`pp push` on demand); every session command finds the
  session's remote from `~/.plan-presenter/remote-sessions.json`.
- `pp remote add <name> <url> --client-id <id>` asks for the secret, checks it
  against `/api/me`, and stores it in `~/.plan-presenter/credentials.json`
  (not `config.json`).
- Agents authenticate with an Access service token (one per caller) and the
  Worker maps it to a group-scoped agent identity.
- Agent-written MDX runs as JavaScript in every viewer's browser, so only
  contributors can mint agent tokens.

### Cloud-mode differences

- `<Folder>` and `file://` links render as copyable paths (no host to open on).
- Reviewer invite links are replaced by group membership by email.

### Code structure (how the pieces are reused)

- **`SessionStore` keeps all the session logic** (feedback rules, batches,
  render errors, baselines) and talks to a **`SessionBackend`** for
  persistence: manifest, feedback file, baseline file, page sources, assets.
  - `FsSessionBackend` (host): today's directories, registry, external dirs.
  - `DurableObjectSessionBackend` (cloud): SQLite tables inside the session's
    DO; the feedback file is stored one row per item and written as a diff
    against an in-memory copy, so writes stay small as sessions grow.
- **Viewer, not Reviewer, reaches the store**: `{ id, name?, moderator }`.
  Local invite tokens map to non-moderator viewers (today's behaviour);
  cloud users map from their sign-in, with `moderator` for contributors and
  admins (may edit/resolve anyone's items). `Reviewer.token` becomes optional:
  cloud reviewer records carry no token.
- **Session routes are shared**: `app.ts`'s `/api/sessions/:id/*` handlers move
  into a module parameterised by `viewerFor` and `authorize(action)`. The host
  mounts it with today's (no-auth) rules; the session DO mounts it with the
  identity the Worker passes in.
- **Worker** (`packages/cloud`): verifies the Access JWT (`jose`, team certs,
  app AUD), resolves the user (D1), checks group role, then forwards session
  requests to the session's DO with the resolved identity in a header that
  only the Worker can set (DOs are not reachable from outside). It serves the
  UI as static assets and the group / membership / token APIs itself.
- **Session list** reads D1 only: each DO writes its summary snapshot to the
  `sessions` row whenever it changes, so listing never fans out to DOs.
- **Live updates**: one WebSocket per open session, terminated in that
  session's DO (hibernation API). The session list refreshes on an interval
  and on focus.
- **Page hash**: `Bun.hash` is replaced by a portable hash so compile code runs
  in workerd.

### D1 schema (first cut)

- `users(id, email unique, name, created_at, last_seen_at)`; admins come from
  the required `ADMIN_EMAILS` var (fails loudly if unset).
- `groups(id slug, name, description, created_at, created_by)`
- `memberships(group_id, user_id, role in (contributor, reviewer), added_by, added_at)`
  — adding someone by email creates their `users` row before first sign-in.
- `sessions(id, group_id, title, status, created_at, updated_at, summary_json)`
- `agent_tokens(id, group_id, name, client_id unique, created_by, created_at, revoked_at)`

### Agent tokens

- Access app has two policies: Allow (domain + one-time PIN emails) and
  Service Auth (any valid service token). The Worker accepts a service token
  only if its client id is registered in `agent_tokens`, and only for that
  token's group.
- Contributors mint tokens from the UI; the Worker creates the Access service
  token through the Cloudflare API (needs an account-owned API token with
  Access: Service Tokens Edit) and shows the secret once. Revoking deletes it.

## Plan / steps

1. [x] Settle the open questions.
2. [x] `SessionBackend` seam + `Viewer` + portable page hash; host
       tests still pass (82). Portable entry: `@plan-presenter/host/core`.
3. [x] Shared session routes module (`routes.ts`, `LiveHub` in `live.ts`); host mounts it; host tests still pass.
4. [x] `packages/cloud`: Worker, Access JWT verification, D1 schema +
       migrations, roles, groups/memberships/tokens API, tests
       (`@cloudflare/vitest-plugin`, 16 tests).
5. [x] Session DO: backend, shared routes, WebSockets, `wait`, D1 summary sync.
6. [x] R2 assets (upload + serve).
7. [x] UI: cloud mode (groups, members, agent tokens, per-session socket,
       Access session expiry). Typechecks; not yet clicked through against
       `wrangler dev`.
8. [x] CLI: remotes, `pp new --remote [--group]`, mirror push, service-token
       auth; SKILL.md (`skill/test/remote.test.ts`, 7 tests).
9. [x] Own auth: D1 migration (people, passkeys, sign-in links, auth
       sessions, guests, agent tokens), `auth.ts` routes (setup, enroll,
       sign-in, guest links), rate limit, UI (`SignIn.tsx`: gate, setup,
       enroll, guest link, account; group page sign-in links and admin
       toggle; session Guests panel), `pp remote` bearer tokens and
       `pp invite` guest links on a remote, tests, README/SKILL.md.
10. [ ] Deploy, one approved change at a time:
    1. [x] `wrangler.jsonc`: `SETUP_TOKEN` only, no `workers.dev` or preview
           URLs, D1 bound by name; `deploy` applies D1 migrations.
    2. [x] ops: `plans.isozilla.com` (D1, R2, provisioned Worker, custom
           domain), Access app removed (`eef13724`).
    3. [x] `bun run check` (124 bun tests, 25 cloud tests), commit, push.
    4. [x] Human: `SETUP_TOKEN` Worker secret (a deploy fails while it is
           missing).
    5. [x] Human: connect Workers Builds (root: repo root; build `bun run
 build`; deploy `bun run --cwd packages/cloud deploy`).
    6. [x] First build (2026-12-08, `64c3f4b`), then verify
           `plans.isozilla.com` serves setup; tell the human it is
           ready. They do setup, then a group, a session, an agent token,
           `pp remote add`.

## Open questions

(none)

## Findings / gotchas

- Live 2026-12-08: the human finished setup (`setupNeeded` false), and the
  setup route answers 403 to a wrong token. A `SETUP_TOKEN` under 24
  characters deploys fine but makes setup answer 500 ("instance
  misconfigured").
- Every (re)connect refetched the current page, and a new page object re-ran
  the MDX and reloaded `<Embed>` iframes (visible flashing); fixed in
  `b16edb1` by keeping a page whose hash is unchanged.

- `@cloudflare/vitest-pool-workers` is deprecated: use `@cloudflare/vitest-plugin`
  (`cloudflareTest()`, `exports` from `cloudflare:workers` instead of `SELF`).
- Passkey tests use a software authenticator (`SoftPasskey` in
  `packages/cloud/test/helpers.ts`: ES256, `none` attestation, CBOR via
  `@simplewebauthn/server/helpers`), so the real verification code runs.
- `@simplewebauthn/browser` has no 14.1.0; server 14.1.0 pairs with browser
  14.0.0.
- Setup must verify the passkey before creating the admin, then write both in
  one D1 batch; otherwise a failed ceremony leaves an admin with no passkey
  and setup closed for good.
- DO RPC return values must be serialisable: `create()` returning a summary
  with `meta: Record<string, unknown>` failed typecheck (TS2698); it returns
  nothing and the Worker reads the summary from D1.
- ops `6d6c9fa8` applied (Cloudflare run 48173308687, sync-verify green);
  `plans.isozilla.com` answers 302 to the Access login. Steps 4 and 5 are one
  sitting: the token secret is shown once and goes straight into the Worker.
- Bun 1.4.4 exits with code 0 while `Bun.stdin.text()` is pending unless the
  script has a top-level `await`; `pp page` from stdin was silently broken.
  `pp.ts` now awaits `main()`.
- Touching `process.stdin` (even `.isTTY`) before `Bun.stdin.text()` swallows
  piped input: check with `isatty(0)` from `node:tty`.
- A send batches all of that reviewer's unsent items, including ones a
  moderator already resolved (existing store behaviour, kept).

## Things not to do

- Don't touch Cloudflare (Worker, DNS, Access, D1, R2) without per-change
  approval.
- Don't put per-group rules in Access policies.
