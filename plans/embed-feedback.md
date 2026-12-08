# Feedback on items inside an embedded page

## Goal

Let an agent embed an existing interactive HTML page (a filterable table, a dashboard) in a plan page, and let
the human leave feedback on one item inside it (a table row), not only on the embed as a whole (user,
2026-12-08: "I wanted to be able to add feedback on the comparison table").

## Decisions already made (don't re-ask)

- Embed the real page as it is (user picked this over "static Markdown tables with commentable rows").
- The embedded page opts in by marking elements with `data-pp-item="<stable id>"` and an optional
  `data-pp-label="<human label>"`. Nearest marked ancestor wins.
- The embedded page keeps its own clicks (buttons, toggles). Feedback starts from a small comment button the
  host injects next to the hovered item, or from selecting text inside an item.

## Design

- **`<Embed src="assets/page.html" id="…" height="80vh" title="…" />`**: an iframe on the session's file
  endpoint (same origin, so the viewer can reach its document). Reloads when assets change (`assetVersion`).
- **Anchor**: `anchor.item = { id, label, excerpt }`, nullable, default null. `blockId` stays the embed's block,
  so feedback still groups under that block and its gutter marker.
- **Viewer**: on iframe load, inject a style and one floating button into the embedded document; position it on
  the hovered `[data-pp-item]`; open the normal composer under that item. Items with feedback get
  `pp-item-open` / `pp-item-resolved` classes, re-applied by a MutationObserver when the page re-renders.
- **Agent output** (`formatFeedbackMarkdown`): an `Item:` line with label, id and excerpt.
- Cross-origin `src`: the iframe still shows; item feedback is unavailable and the embed takes block feedback.

## Steps

1. [x] Protocol: `anchor.item`; formatter line; test.
2. [x] UI: `Embed` component, context from `PageView` to open the composer for an item, highlights.
3. [x] Docs: authoring reference, README components list.
4. [x] Checks (`bun run check`), build, try it in the running host.

## Findings

- Checked headless (2026-12-08) on a 2,188-row filterable table: hover shows the button, the composer opens under
  the row with the row's label, the item is marked after submit and stays marked as the page re-renders, and the
  page's own row toggles still work. `pp feedback` prints `Item: "<label>" (data-pp-item="<id>")`.
- `textContent` of a table row runs cells together ("Project filedone"); `innerText` keeps the gaps.
- The host must restart to pick up the schema change: an old host's zod parse drops `anchor.item` silently.
