---
name: plan-presenter
description: Present a plan, analysis, data, or design to the human in a rich clickable UI (Markdown + React components, charts, Mermaid diagrams, media, links that open local folders) and collect their inline feedback. Use when a plan or result is too big or too visual for chat, when you need sign-off on specific parts, or when you want to ask several structured questions at once.
---

# plan-presenter

You write `.mdx` pages into a session directory; the human reviews them in a
browser (or the desktop app) and clicks on anything to leave feedback; you read
the feedback, answer it by editing the pages in place (the UI live-reloads and
marks what you changed), and repeat.

The `pp` CLI in this skill's `scripts/` is the only interface you need:

```sh
bun run ~/.claude/skills/plan-presenter/scripts/pp.ts <command>
```

Define `PP="bun run ~/.claude/skills/plan-presenter/scripts/pp.ts"` once per
shell and use `$PP …` below. (If the skill is installed per-project, the path
is `.claude/skills/plan-presenter/scripts/pp.ts`.)

## The loop

1. **Start the host** (idempotent): `$PP serve` — add `--lan` if the human
   will view from another device. Prints the URL.
2. **Create a session**: `$PP new "Title" --root <project dir>` — prints the
   session id, its directory, and the URL. `--root` whitelists directories that
   `<Folder>` links may open; it defaults to the cwd. Use `--dir <path>` to keep
   the session inside the project instead of `~/.plan-presenter/sessions`.
3. **Write pages** to `<session dir>/pages/NN-name.mdx` (write the files
   directly; or `$PP page <id> <pageId> --file x.mdx`). See
   [reference/authoring.md](reference/authoring.md) for the component set.
   Put images/data under `<session dir>/assets/` and reference them relatively.
4. **Ask for review**: `$PP review <id> --open` marks the session
   _awaiting-review_ and opens the browser on the host machine. Tell the human
   the URL as well.
   - **Other people reviewing too?** `$PP invite <id> "Chris" "Rudy"` mints one
     private link per person (start the host with `--lan` first so the link is
     reachable from their machine). Feedback left through a link is stamped with
     that reviewer's name, they can only edit or delete their own items, and
     their "Send to agent" sends only theirs. A link minted without a name asks
     the person for one on first visit. `$PP reviewers <id>` shows who has opened
     their link.
5. **Wait**: `$PP wait <id>` blocks (up to 9 minutes, re-run to keep waiting)
   until the human presses **Send to agent**, then prints what they just sent
   as Markdown with page paths, line ranges, block excerpts, and any selected
   text. Exit code 3 means timed out with nothing sent. To the human, a send is
   just "ready, go"; it is not your unit of work.
6. **Act**: work from the open items, `$PP feedback <id> --open`: everything
   the human has not seen handled, including items from earlier sends you left
   open, not only what this wait printed. Answer each item **in the pages** (see
   "Answer in the document" below), then `$PP resolve <id> <feedbackId>...` for
   each one you handled. Leave an item open only while you still owe the human
   something on it. Then go to step 4 again.
7. **Finish**: `$PP close <id>` when the plan is accepted.

Keep turns short: present, wait, act. Do not poll `pp feedback` in a loop;
`pp wait` already long-polls.

Feedback sent while you were not waiting is not lost. The host outlives your
process and holds every send until a `pp wait` picks it up, so after a crash,
a timeout, or a new session, `$PP wait <id>` returns the oldest held send at
once (it says so on stderr); call it again for the next, or just read
`$PP feedback <id> --open`. `$PP status <id>` shows how many sends are held.

The human sees whether you are listening. After they press Send, the UI says
"Your agent has them." while you are in `pp wait` (or once you have picked the
send up), and otherwise "Saved. Your agent will see them next time it checks."
So when you are ready for feedback, be in `pp wait`.

## On a cloud instance (shared with a team)

A cloud instance is a shared site where sessions belong to groups.
Teammates sign in with passkeys, read, and leave feedback; there is no local
host. Use one when the human asks for the session to be shared with their
team, or `$PP remote` lists one for the project.

- **Setup, once per machine, by the human**: a contributor makes an agent
  token on the group's page (Members and agent tokens), then runs the command
  shown there, `pp remote add <name> <url>`, which asks for the token and
  checks it. `$PP remote` lists remotes, `$PP remote test <name>` checks one.
  Never ask the human to paste the token into chat.
- **Create** with `$PP new --remote <name> "Title"` (`--group G` only if the
  token's group is not the one you want; a token works only in its own group).
  It prints a **local folder**: write `pages/NN-name.mdx` and `assets/` there
  exactly as in step 3. Skip `$PP serve`.
- **The rest of the loop is unchanged.** Every session command finds the
  session's remote by itself. `review`, `wait`, and `errors` upload the
  folder's changes first; `$PP push <id>` does it on demand. Feedback paths
  point into the local folder.
- **No "Send to agent" there.** Reviewers' comments are shared with everyone
  as soon as they are saved, so each comment and reworded comment
  reaches `$PP wait` on its own, as it happens. A comment there is still
  feedback on the page, not a message to answer: teammates read the updated
  page like everyone else. Expect many small waits: answer what is clear, and keep waiting
  while people are still reviewing.
- **People**: group members sign in themselves; send the human the session
  URL (a contributor adds members on the group page). For someone outside
  the group, `$PP invite <id> "Name" ...` makes a guest link per person that
  opens only this session; each link is printed once. `$PP reviewers <id>`
  shows who has opened it, and the guest links.
- Folder links render as copyable paths there, since reviewers are on other
  machines.

## Answer in the document

The human reads the pages, not a comment thread. Each "Send to agent" records
what they had seen; afterwards the UI marks every block you add or change as
**updated**, with a "Show me / Next update" walk through them, and marks new
pages **new**. So your edits _are_ your answer, and the human finds them.

plan-presenter is for feedback, not conversation. Nobody can reply to a
comment, neither people nor agents. Do not draft a reply, offer to post one, or
ask the human to approve one; change the page instead. Anything that is not
about the page (thanks, scheduling, a side discussion) goes in your own chat
with the human or not at all.

For each item, decide what it needs, and put the result where it was asked:

- **A change**: make it. The edited block is the answer.
- **A question or a request for clarification**: write the answer into the
  page at that spot, as part of the plan (expand the paragraph, add a sentence,
  a table row, a short `<Callout kind="note">`). If the question exposed a gap,
  the plan was missing it; fix the plan, do not just explain it.
- **Something you cannot do, disagree with, or that is now the human's job**:
  say so in the page where it applies (a `<Callout kind="warning">`, a "For you
  to do" list), with the reason.
- **You need a decision or more detail from them**: ask with a `<Question>`
  right next to the block, so the answer comes back as an `ANSWER` item.
- **Nothing to do** (an approval, a remark you agree with): resolve it and say
  nothing.

A short "What changed this round" list at the top of the first page helps when
a round touched many pages; it does not replace answering in place.

## Feedback kinds you will receive

| kind                    | meaning                            | what to do                                               |
| ----------------------- | ---------------------------------- | -------------------------------------------------------- |
| `COMMENT`               | a remark                           | fold it into the plan, or resolve if nothing changes     |
| `CHANGE REQUESTED`      | edit this block                    | edit the source lines, resolve                           |
| `QUESTION`              | explain/clarify                    | write the answer into the page at that spot, resolve     |
| `FOLLOW-UP REQUEST`     | do extra work                      | do it, show the result in the pages, resolve             |
| `APPROVED` / `REJECTED` | sign-off per block                 | respect it; rejected blocks need a new approach          |
| `ANSWER`                | answer to a `<Question>` you posed | read `Selected:` / `Text:`, record the decision, resolve |

Each item carries `id`, the page file path, `lines a-b`, the block type and a
text excerpt, and `Selected text` when the human highlighted a phrase. Use the
line range to find the block; the excerpt to double-check. Items left through
an invite link also carry `— Reviewer: <name>` in the heading, and the summary
has a `By reviewer:` count line, so you can answer each person in turn.

## Asking the human structured questions

Inside a page:

```mdx
<Question id="db" options={["Postgres", "SQLite"]}>
  Which store for v1?
</Question>
<Question id="risk" options={["Yes", "No", "Not sure"]} multiple text>
  Any risks I missed?
</Question>
```

Answers arrive as `ANSWER · target #db` items in `pp wait` output.

## Render errors come to you automatically

Anything that fails to render is reported to you without the human doing
anything: MDX compile errors (as soon as you save the file), Mermaid syntax
errors, chart data problems, missing images/media, unknown component names,
runtime errors. They arrive as `RENDER ERROR` items:

- `$PP wait <id>` returns immediately with the open render errors (no "Send to
  agent" needed), including the page path, line range, the source (`compile`,
  `mermaid`, `chart`, `asset`, `component`, `runtime`) and the failing snippet.
- `$PP review <id>` refuses (exit 4) while render errors are open, so the human
  never gets a broken page. `--force` overrides.
- `$PP page` prints a compile error and exits 4.
- `$PP errors <id>` lists them any time (`--all` includes resolved).

Fix the source and save; errors auto-resolve when the page compiles and renders
cleanly again. The human only sees a short placeholder ("couldn't render this
diagram; the agent has been notified"), never the error text, so do not wait
for them to report it.

## Rules

- One session per plan/thread; multiple pages for long material (`01-overview.mdx`,
  `02-details.mdx`, …). Page frontmatter `title:` names the tab.
- Prefer charts (`<Chart>`) for numbers over walls of text, and Mermaid for
  flows/architecture. See the authoring reference for exact props.
- Never put secrets in a session; the host has no auth and may be on the LAN.
- `<Folder path="…">` and `[text](file:///…)` links open the OS file manager
  on the host machine, only inside `allowedRoots`. Nothing else executes.
- If `pp` cannot reach the host, run `$PP serve`. It starts the host from the repo
  checkout recorded in `~/.plan-presenter/config.json` (dev installs), otherwise
  from a prebuilt binary in `~/.plan-presenter/bin` that it downloads from GitHub
  Releases on first use. `$PP stop` stops the host.
- plan-presenter keeps itself up to date in the background; you never need to
  run an update. When `pp` prints `plan-presenter updated X -> Y; re-read
SKILL.md`, re-read this file before continuing: commands or components may
  have changed.

## Command reference

```
pp serve [--lan] [--port N]              start the host if not running
pp stop                                  stop the host started by pp serve
pp status [<session>]                    host health, or session summary + URL
pp sessions                              list sessions
pp new "<title>" [--id x] [--root DIR] [--dir DIR]
pp page <session> <pageId> [--file F]    write a page (stdin if no --file)
pp open <session> [--page P]             open the UI in the host's browser
pp review <session> [--open] [--force]   status -> awaiting-review (refuses with open render errors)
pp wait <session> [--timeout 9m] [--any] block until "Send to agent"; prints feedback
pp errors <session> [--all]              render errors waiting for you
pp feedback <session> [--open] [--batch N] [--since N] [--json]
pp resolve <session> <id>...             mark resolved
pp ack <session> <id>...                 mark acknowledged
pp close <session>                       status -> closed
pp rm <session>                          delete (or unregister an external dir)
pp version                               skill / host binary / running host versions
pp update [--check]                      update now instead of waiting for the background check
pp auto-update [on|off|status]           background self-update (release installs)
pp invite <session> [name ...] [--count N]   mint private review links, one per person
pp reviewers <session> [--json]          list invited reviewers: name, done?, link

pp remote [ls] | add <name> <url> | rm <name> | test <name>
pp new --remote <name> "<title>" [--group G] [--dir DIR]   session on a cloud instance
pp push <session>                        upload the local folder's changes to its remote
pp sessions --remote <name> [--group G]  a remote's sessions
```
