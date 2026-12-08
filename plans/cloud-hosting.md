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

## Proposed design (pending approval of the open questions)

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

## Plan / steps

1. [ ] **Current:** settle the open questions below.
2. [ ] `SessionStore` interface; filesystem backend passes existing tests.
3. [ ] Worker package (`packages/worker`): Hono app, Access JWT verification,
       D1 schema + migrations, roles middleware.
4. [ ] Durable Object session backend + WebSockets + `wait`.
5. [ ] R2 assets.
6. [ ] UI: group list, membership management, cloud `Transport`.
7. [ ] CLI: instance config, `pp push`/`pp sync`, service-token auth.
8. [ ] Stage infra (Worker, D1, R2, Access app, DNS) for approval, one change
       at a time; deploy; verify on `plans.isozilla.com`.

## Open questions

1. Roles: are Admin / Contributor / Reviewer right? Recommendation: yes; add a
   read-only Viewer later only if someone needs it.
2. Who may sign in at all (the Access policy)? Options: a list of emails, an
   email domain, or a Google Workspace / GitHub identity provider.
   Recommendation: a Google Workspace domain if co-workers share one, plus
   one-time PIN for named outside emails.
3. Second instance: what would it separate? Recommendation: start with one;
   the code supports more from day one.
4. Should contributors be able to add other contributors, or only admins?
   Recommendation: contributors add reviewers only; admins add contributors.

## Findings / gotchas

(none yet)

## Things not to do

- Don't touch Cloudflare (Worker, DNS, Access, D1, R2) without per-change
  approval.
- Don't put per-group rules in Access policies.
