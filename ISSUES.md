# Issues

## Flaky: host tests fail under the full suite

`bun run test` on Windows sometimes fails two tests in `skill/test/host.test.ts`
("concurrent serve starts exactly one host; stop stops it" and "stop leaves alone
a host it did not start") with `host did not become healthy; see
%TEMP%\pp-host-*\host.log`. The log file no longer exists afterwards. The same
file passes alone (`bun test skill/test/host.test.ts`), and the full suite
passed on an immediate rerun (seen 2026-10-16). Matters because it makes the
pre-push check unreliable. Likely a startup timeout too short under parallel load.

## Diagrams too small to read; no way to enlarge

A wide Mermaid gantt (svm-demo Timeline page on plans.isozilla.com, 18 tasks over
9 months) renders scaled to the page width, so its labels are unreadable. A
reviewer asked "Click to pop open?" (2026-12-08). Larger `gantt` fonts in an
`%%{init}%%` block plus `wide: true` helped, but a small window or phone is still
too small. Matters because diagrams are where reviewers comment, and they can't
read them.
