import { describe, expect, test } from "bun:test";
import type { Feedback } from "@plan-presenter/protocol";
import { partitionAnswers } from "../src/components/mdx/Question.tsx";

const answer = (
  id: string,
  targetId: string,
  body: string,
  createdAt: string,
  reviewer?: { id: string; name?: string },
): Feedback => ({
  id,
  sessionId: "s",
  kind: "answer",
  status: "open",
  author: "human",
  ...(reviewer && { reviewer }),
  anchor: { pageId: "p", blockId: null, block: null, selection: null, targetId },
  body,
  createdAt,
  updatedAt: createdAt,
  replies: [],
  batch: null,
});

describe("partitionAnswers", () => {
  test("separates the viewer's own answer from other reviewers'", () => {
    const items = [
      answer("a1", "db", "Postgres", "2026-01-01T00:00:00.000Z", { id: "u_alice", name: "Alice" }),
      answer("a2", "db", "SQLite", "2026-01-01T00:01:00.000Z", { id: "u_bob", name: "Bob" }),
      answer("a3", "other-q", "Yes", "2026-01-01T00:02:00.000Z", { id: "u_bob", name: "Bob" }),
    ];

    const asBob = partitionAnswers(items, "db", "u_bob");
    expect(asBob.mine?.id).toBe("a2");
    expect(asBob.others.map((o) => o.id)).toEqual(["a1"]);

    // A third reviewer hasn't answered yet, and sees both existing answers as others.
    const asCara = partitionAnswers(items, "db", "u_cara");
    expect(asCara.mine).toBeNull();
    expect(asCara.others.map((o) => o.id)).toEqual(["a1", "a2"]);
  });

  test("keeps only the newest answer per person and handles the local owner path", () => {
    const items = [
      answer("o1", "db", "SQLite", "2026-01-01T00:00:00.000Z"),
      answer("o2", "db", "Postgres", "2026-01-01T00:02:00.000Z"),
      answer("a1", "db", "MySQL", "2026-01-01T00:01:00.000Z", { id: "u_alice", name: "Alice" }),
    ];

    const asOwner = partitionAnswers(items, "db", null);
    expect(asOwner.mine?.id).toBe("o2");
    expect(asOwner.others.map((o) => o.id)).toEqual(["a1"]);
  });
});
