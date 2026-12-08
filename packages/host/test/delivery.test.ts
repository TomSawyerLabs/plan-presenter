// Level-triggered delivery: a batch sent while no agent was waiting is held by
// the host and handed to the next `pp wait` instead of being lost.

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreateFeedback, LiveEvent, SessionSummary } from "@plan-presenter/protocol";
import { createHost, type Host } from "../src/app.ts";
import { SessionStore } from "../src/store.ts";
import { FsSessionBackend } from "../src/fs-backend.ts";

const comment = (body: string): CreateFeedback => ({
  kind: "comment",
  author: "human",
  anchor: { pageId: "p", blockId: null, block: null, selection: null, targetId: null },
  body,
});

describe("delivery cursor in the store", () => {
  let root: string;
  let store: SessionStore<FsSessionBackend>;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "pp-deliver-"));
    store = new SessionStore(new FsSessionBackend(root));
    await store.init();
    await store.createSession({ id: "s", title: "T", allowedRoots: [], meta: {} });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  test("batches sent with no agent listening queue up oldest first", async () => {
    expect(await store.nextUndeliveredBatch("s")).toBeNull();
    expect((await store.summary("s")).undeliveredBatches).toBe(0);

    await store.createFeedback("s", comment("one"));
    await store.sendBatch("s");
    await store.createFeedback("s", comment("two"));
    await store.sendBatch("s");

    expect((await store.summary("s")).undeliveredBatches).toBe(2);
    expect(await store.nextUndeliveredBatch("s")).toEqual({ batch: 1, reviewer: null });

    expect(await store.markDelivered("s", 1)).toEqual({ deliveredBatch: 1 });
    expect(await store.nextUndeliveredBatch("s")).toEqual({ batch: 2, reviewer: null });
    expect((await store.summary("s")).undeliveredBatches).toBe(1);

    await store.markDelivered("s", 2);
    expect(await store.nextUndeliveredBatch("s")).toBeNull();
  });

  test("the cursor never moves backwards or past the last batch", async () => {
    await store.createFeedback("s", comment("one"));
    await store.sendBatch("s");
    expect(await store.markDelivered("s", 99)).toEqual({ deliveredBatch: 1 });
    expect(await store.markDelivered("s", 0)).toEqual({ deliveredBatch: 1 });
    // Survives a reload from disk.
    const again = new SessionStore(new FsSessionBackend(root));
    await again.init();
    expect((await again.readFeedbackFile("s")).deliveredBatch).toBe(1);
  });

  test("an empty send is not something to hand over", async () => {
    await store.sendBatch("s");
    expect(await store.nextUndeliveredBatch("s")).toBeNull();
    expect((await store.summary("s")).undeliveredBatches).toBe(0);
  });

  test("a reviewer's held batch names the reviewer", async () => {
    const chris = await store.createReviewer("s", { name: "Chris" });
    await store.createFeedback("s", comment("from chris"), chris);
    await store.sendBatch("s", chris);
    expect(await store.nextUndeliveredBatch("s")).toEqual({
      batch: 1,
      reviewer: { id: chris.id, name: "Chris" },
    });
  });

  test("feedback.json written before 0.4.0 reads as fully delivered-from-zero", async () => {
    // Older files have no cursor; the default (0) means every batch sent so far
    // is offered once, which is the safe direction: replay, never drop.
    await store.createFeedback("s", comment("old"));
    await store.sendBatch("s");
    const file = await store.readFeedbackFile("s");
    const legacy = { version: file.version, lastBatch: file.lastBatch, items: file.items };
    await Bun.write(join(root, "s", "feedback.json"), JSON.stringify(legacy));
    const fresh = new SessionStore(new FsSessionBackend(root));
    await fresh.init();
    expect((await fresh.readFeedbackFile("s")).deliveredBatch).toBe(0);
    expect(await fresh.nextUndeliveredBatch("s")).toEqual({ batch: 1, reviewer: null });
  });
});

describe("GET /wait and POST /delivered", () => {
  let root: string;
  let host: Host;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "pp-deliver-http-"));
    host = await createHost({ root });
    await host.store.createSession({ id: "s", title: "T", allowedRoots: [], meta: {} });
  });

  afterEach(async () => {
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const wait = async (timeout = 50) =>
    (await (await host.app.request(`/api/sessions/s/wait?timeout=${timeout}`)).json()) as {
      timedOut: boolean;
      pending: boolean;
      event: { type: string; sessionId?: string; batch?: number } | null;
    };

  test("a held batch answers at once; once delivered, wait blocks again", async () => {
    expect(await wait()).toEqual({ timedOut: true, pending: false, event: null });

    await host.store.createFeedback("s", comment("while you were away"));
    await host.app.request("/api/sessions/s/send", { method: "POST" });

    const held = await wait(10_000);
    expect(held.pending).toBe(true);
    expect(held.event).toEqual({ type: "feedback.batch", sessionId: "s", batch: 1 });

    // Not acknowledged yet (the CLI crashed after fetching): replayed.
    expect((await wait()).event?.batch).toBe(1);

    const ack = await host.app.request("/api/sessions/s/delivered", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ through: 1 }),
    });
    expect(await ack.json()).toEqual({ deliveredBatch: 1 });
    expect(await wait()).toEqual({ timedOut: true, pending: false, event: null });
  });

  test("a live batch still arrives through the long-poll, flagged as not pending", async () => {
    await host.store.createFeedback("s", comment("live"));
    const pending = wait(10_000);
    await Bun.sleep(20);
    await host.app.request("/api/sessions/s/send", { method: "POST" });
    const r = await pending;
    expect(r.pending).toBe(false);
    expect(r.event?.batch).toBe(1);
  });
});

// The UI tells the human whether their agent has what they sent ("Your agent
// has them") or the host is holding it ("…next time it checks"). That rests on
// the host knowing when a `pp wait` is open.
describe("agent waiting state", () => {
  const GRACE = 150;
  let root: string;
  let host: Host;
  let events: LiveEvent[];

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "pp-waiting-"));
    events = [];
    host = await createHost({ root, waitGraceMs: GRACE, onEvent: (e) => events.push(e) });
    await host.store.createSession({ id: "s", title: "T", allowedRoots: [], meta: {} });
  });

  afterEach(async () => {
    await host.stop();
    rmSync(root, { recursive: true, force: true });
  });

  const summary = async () =>
    (await (await host.app.request("/api/sessions/s")).json()) as SessionSummary;
  const waiting = () =>
    events.flatMap((e) => (e.type === "agent.waiting" && e.sessionId === "s" ? [e.waiting] : []));
  const wait = (timeout: number, signal?: AbortSignal) =>
    host.app.request(`/api/sessions/s/wait?timeout=${timeout}`, signal ? { signal } : undefined);

  test("summary and events follow a pp wait starting and ending", async () => {
    expect((await summary()).agentWaiting).toBe(false);

    const poll = wait(60);
    await Bun.sleep(10);
    expect((await summary()).agentWaiting).toBe(true);
    expect(waiting()).toEqual([true]);

    await poll;
    // Still "waiting" through the grace period: the next poll is a moment away.
    expect((await summary()).agentWaiting).toBe(true);
    await Bun.sleep(GRACE + 50);
    expect((await summary()).agentWaiting).toBe(false);
    expect(waiting()).toEqual([true, false]);
  });

  test("back-to-back polls read as one continuous wait", async () => {
    await wait(40);
    await wait(40);
    await wait(40);
    expect(waiting()).toEqual([true]);
    await Bun.sleep(GRACE + 50);
    expect(waiting()).toEqual([true, false]);
  });

  test("the list of sessions carries the state too", async () => {
    const poll = wait(60);
    await Bun.sleep(10);
    const list = (await (await host.app.request("/api/sessions")).json()) as SessionSummary[];
    expect(list.find((s) => s.id === "s")?.agentWaiting).toBe(true);
    await poll;
  });

  test("an agent killed mid-poll stops counting once the grace period ends", async () => {
    const server = Bun.serve({ port: 0, fetch: host.app.fetch, websocket: host.websocket });
    try {
      const ctl = new AbortController();
      const poll = fetch(`http://127.0.0.1:${server.port}/api/sessions/s/wait?timeout=60000`, {
        signal: ctl.signal,
      }).catch(() => null);
      for (const end = Date.now() + 3000; waiting().length === 0 && Date.now() < end;)
        await Bun.sleep(10);
      expect(waiting()).toEqual([true]);
      ctl.abort();
      await poll;
      // Far sooner than the 60 s poll timeout.
      for (const end = Date.now() + 3000; waiting().length < 2 && Date.now() < end;)
        await Bun.sleep(25);
      expect(waiting()).toEqual([true, false]);
      expect((await summary()).agentWaiting).toBe(false);
    } finally {
      server.stop(true);
    }
  });

  test("a send while an agent waits is delivered: the cursor reaches that batch", async () => {
    await host.store.createFeedback("s", comment("live"));
    const poll = wait(10_000);
    await Bun.sleep(10);
    const sent = (await (
      await host.app.request("/api/sessions/s/send", { method: "POST" })
    ).json()) as { batch: number };
    const r = (await (await poll).json()) as { event: { batch?: number } };
    expect(r.event.batch).toBe(sent.batch);
    // What `pp wait` does next; the UI compares its send against this cursor.
    expect((await summary()).deliveredBatch).toBe(0);
    await host.app.request("/api/sessions/s/delivered", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ through: sent.batch }),
    });
    const s = await summary();
    expect(s.deliveredBatch).toBe(sent.batch);
    expect(s.undeliveredBatches).toBe(0);
  });
});
