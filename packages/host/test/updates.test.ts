// "Updated since you sent": the agent answers feedback in the document, and
// the viewer is shown which blocks changed since their last "Send to agent".

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  changedBlockIds,
  type CreateFeedback,
  type SessionSummary,
} from "@plan-presenter/protocol";
import { createHost, type Host } from "../src/app.ts";
import { compilePage } from "../src/compile.ts";
import { SessionStore } from "../src/store.ts";
import { FsSessionBackend } from "../src/fs-backend.ts";

const comment = (body: string): CreateFeedback => ({
  kind: "comment",
  author: "human",
  anchor: { pageId: "plan", blockId: null, block: null, selection: null, targetId: null },
  body,
});

const PAGE = `# Plan

Use SQLite for v1.

- step one
- step two

<Chart id="c" data={[[1, 2], [3, 4]]} />
`;

describe("block content hashes", () => {
  test("every block has a hash and names its enclosing block", async () => {
    const r = await compilePage(PAGE, "plan.mdx");
    expect(r.blocks.every((b) => typeof b.hash === "string")).toBe(true);
    const list = r.blocks.find((b) => b.type === "list")!;
    const items = r.blocks.filter((b) => b.type === "listItem");
    expect(items.map((i) => i.parent)).toEqual([list.id, list.id]);
    expect(list.parent).toBeUndefined();
  });

  test("an edit inside a JSX expression changes the hash but not the id", async () => {
    const a = await compilePage(PAGE, "plan.mdx");
    const b = await compilePage(PAGE.replace("[3, 4]", "[3, 5]"), "plan.mdx");
    const chart = (r: typeof a) => r.blocks.find((x) => x.type === "mdxJsxFlowElement")!;
    expect(chart(b).id).toBe(chart(a).id);
    expect(chart(b).hash).not.toBe(chart(a).hash);
  });

  test("reflowing whitespace is not a change", async () => {
    const a = await compilePage(PAGE, "plan.mdx");
    const b = await compilePage(PAGE.replace("Use SQLite", "Use   SQLite"), "plan.mdx");
    expect(b.blocks.map((x) => x.hash)).toEqual(a.blocks.map((x) => x.hash));
  });

  test("a new component is marked as a whole, not by its inner paragraph", async () => {
    const a = await compilePage(PAGE, "plan.mdx");
    const b = await compilePage(
      `${PAGE}
<Question id="q" options={["A", "B"]}>
Which one?
</Question>
`,
      "plan.mdx",
    );
    const changed = changedBlockIds(b.blocks, new Set(a.blocks.map((x) => x.hash!)));
    expect(changed.map((id) => b.blocks.find((x) => x.id === id)!.type)).toEqual([
      "mdxJsxFlowElement",
    ]);
  });

  test("a container whose own props changed is marked itself", async () => {
    const src = `<Callout kind="info" title="Scope">
Single user only.
</Callout>
`;
    const a = await compilePage(src, "plan.mdx");
    const b = await compilePage(src.replace('"Scope"', '"Scope (v1)"'), "plan.mdx");
    const changed = changedBlockIds(b.blocks, new Set(a.blocks.map((x) => x.hash!)));
    expect(changed).toEqual([b.blocks.find((x) => x.type === "mdxJsxFlowElement")!.id]);
  });

  test("an edit inside a list marks the item, not the list", async () => {
    const a = await compilePage(PAGE, "plan.mdx");
    const b = await compilePage(PAGE.replace("step two", "step two, carefully"), "plan.mdx");
    const seen = new Set(a.blocks.map((x) => x.hash!));
    const changed = changedBlockIds(b.blocks, seen);
    expect(changed).toHaveLength(1);
    expect(b.blocks.find((x) => x.id === changed[0])!.excerpt).toBe("step two, carefully");
  });
});

describe("changes since the viewer last sent", () => {
  let root: string;
  let store: SessionStore<FsSessionBackend>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "pp-updates-"));
    store = new SessionStore(new FsSessionBackend(root));
    await store.init();
    await store.createSession({ id: "s", title: "T", allowedRoots: [], meta: {} });
    await store.writePage("s", "plan", PAGE);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const pageSummary = async (pageId: string, viewer?: Parameters<SessionStore["summary"]>[1]) =>
    (await store.summary("s", viewer)).pageSummaries.find((p) => p.id === pageId)!;

  test("nothing is marked before the viewer has sent anything", async () => {
    await store.writePage("s", "plan", PAGE.replace("SQLite", "Postgres"));
    const s = await store.summary("s");
    expect(s.changesSince).toBeNull();
    expect(s.pageSummaries[0]).toMatchObject({ changedBlocks: [], isNew: false });
  });

  test("the agent's edits and new pages after a send are marked", async () => {
    await store.createFeedback("s", comment("why SQLite?"));
    await store.sendBatch("s");
    const s0 = await store.summary("s");
    expect(s0.changesSince).not.toBeNull();
    expect(s0.pageSummaries[0]!.changedBlocks).toEqual([]);

    await store.writePage(
      "s",
      "plan",
      PAGE.replace("Use SQLite for v1.", "Use SQLite for v1: one file, no server to run."),
    );
    await store.writePage("s", "risks", "# Risks\n\nNone yet.\n");

    const plan = await pageSummary("plan");
    expect(plan.changedBlocks).toHaveLength(1);
    const page = await store.getPage("s", "plan");
    expect(page.blocks.find((b) => b.id === plan.changedBlocks[0])!.excerpt).toContain(
      "no server to run",
    );
    expect(await pageSummary("risks")).toMatchObject({ isNew: true, changedBlocks: [] });
  });

  test("mark as read clears the marks until the next edit", async () => {
    await store.sendBatch("s");
    await store.writePage("s", "plan", PAGE.replace("step one", "step one, first"));
    expect((await pageSummary("plan")).changedBlocks).toHaveLength(1);
    await store.markSeen("s");
    expect((await pageSummary("plan")).changedBlocks).toEqual([]);
    await store.writePage("s", "plan", PAGE.replace("step one", "step one, first and only"));
    expect((await pageSummary("plan")).changedBlocks).toHaveLength(1);
  });

  test("each reviewer has their own baseline", async () => {
    const chris = await store.createReviewer("s", { name: "Chris" });
    await store.sendBatch("s", chris);
    await store.writePage("s", "plan", PAGE.replace("SQLite", "Postgres"));

    // Chris sent, so Chris sees the change; the owner never sent, so nothing.
    expect((await pageSummary("plan", chris)).changedBlocks.length).toBeGreaterThan(0);
    expect((await store.summary("s")).changesSince).toBeNull();

    await store.markSeen("s", chris);
    expect((await pageSummary("plan", chris)).changedBlocks).toEqual([]);
  });

  test("signed-in viewers get an initial baseline on first visit, without overwriting it later", async () => {
    const ana = { id: "u_ana", name: "Ana" };
    await store.ensureReviewer("s", ana);
    expect((await pageSummary("plan", ana)).changedBlocks).toEqual([]);

    await store.writePage("s", "plan", PAGE.replace("SQLite", "Postgres"));
    // Visiting again does not wipe out unread highlights.
    await store.ensureReviewer("s", ana);
    expect((await pageSummary("plan", ana)).changedBlocks.length).toBeGreaterThan(0);

    await store.markSeen("s", ana);
    expect((await pageSummary("plan", ana)).changedBlocks).toEqual([]);
  });

  test("a corrupt baseline.json means nothing is highlighted, not an error", async () => {
    await store.sendBatch("s");
    await Bun.write(join(root, "s", "baseline.json"), "{not json");
    const s = await store.summary("s");
    expect(s.changesSince).toBeNull();
    expect(s.pageSummaries[0]!.changedBlocks).toEqual([]);
  });
});

describe("POST /seen", () => {
  let root: string;
  let host: Host;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "pp-updates-http-"));
    host = await createHost({ root });
    await host.store.createSession({ id: "s", title: "T", allowedRoots: [], meta: {} });
    await host.store.writePage("s", "plan", PAGE);
  });

  afterEach(async () => {
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  });

  test("clears the requesting reviewer's marks and returns their summary", async () => {
    const chris = await host.store.createReviewer("s", { name: "Chris" });
    const headers = { "x-pp-reviewer": chris.token };
    await host.app.request("/api/sessions/s/send", { method: "POST", headers });
    await host.store.writePage("s", "plan", PAGE.replace("SQLite", "Postgres"));

    const before = (await (
      await host.app.request("/api/sessions/s", { headers })
    ).json()) as SessionSummary;
    expect(before.pageSummaries[0]!.changedBlocks.length).toBeGreaterThan(0);

    const res = await host.app.request("/api/sessions/s/seen", { method: "POST", headers });
    expect(res.status).toBe(200);
    const after = (await res.json()) as SessionSummary;
    expect(after.pageSummaries[0]!.changedBlocks).toEqual([]);
  });
});
