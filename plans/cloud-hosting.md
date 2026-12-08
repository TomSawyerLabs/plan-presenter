# Cloud hosting (Cloudflare Workers) — living plan

## Goal

Run plan-presenter as a team service on Cloudflare: everyone signs in through
Cloudflare Access, sessions are organised into groups, and some co-workers get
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
- Authentication: Cloudflare Access. The Worker also verifies the
  `Cf-Access-Jwt-Assertion` JWT itself; it never trusts headers alone.
- Hostname: `plans.isozilla.com`.
- (2026-12-08) Design below approved, including all four former open
  questions: roles Admin / Contributor / Reviewer (Viewer later if needed);
  Access sign-in = Google Workspace domain + one-time PIN for named outside
  emails; only admins add contributors, contributors add reviewers; start
  with one instance, code supports more.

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
  agent tokens (hashed, scoped to a group).
- **Durable Object per session** (SQLite storage): manifest, page sources and
  compiled output, feedback, baselines, batch cursor; holds the live
  WebSockets (hibernation API) and `pp wait` long-polls.
- **R2**: session assets (images, video, audio, chart data files).
- The seam: `SessionStore` becomes an interface; the current filesystem store
  is one backend, the Durable Object store the other. The UI's existing
  `Transport` and the protocol package are shared.

### Agents

- An agent still writes `.mdx` files locally. `pp push` / `pp sync` uploads
  them; `pp wait`, `pp feedback`, and `pp resolve` talk to the instance URL.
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
4. [ ] **Current:** `packages/cloud`: Worker, Access JWT verification, D1 schema +
       migrations, roles, groups/memberships/tokens API, tests
       (`@cloudflare/vitest-pool-workers`).
5. [ ] Session DO: backend, shared routes, WebSockets, `wait`, D1 summary sync.
6. [ ] R2 assets (upload + serve).
7. [ ] UI: cloud mode (groups, members, agent tokens, per-session socket,
       Access session expiry).
8. [ ] CLI: remotes config, `pp new --remote --group`, `pp push`/`pp sync`,
       service-token auth; SKILL.md.
9. [ ] README + this plan; stage infra (Worker, D1, R2, Access app + policies,
       API token, DNS) for approval one change at a time; deploy; verify on
       `plans.isozilla.com`.

## Open questions

1. Is the Cloudflare account on **Workers Paid** ($5/month)? MDX compiling
   needs more than the free plan's 10 ms CPU per request. Recommendation:
   yes, Workers Paid; nothing else here should cost extra at team size.
2. Which Google Workspace domain is the sign-in domain? (Needed only at the
   infra step.)

## Findings / gotchas

(none yet)

## Things not to do

- Don't touch Cloudflare (Worker, DNS, Access, D1, R2) without per-change
  approval.
- Don't put per-group rules in Access policies.
