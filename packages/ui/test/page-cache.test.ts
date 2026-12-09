import { describe, expect, test } from "bun:test";
import type { CompiledPage } from "@plan-presenter/protocol";
import { withPage } from "../src/state.tsx";

const page = (hash: string) => ({ id: "01-a", hash, code: `/* ${hash} */` }) as CompiledPage;

describe("page cache", () => {
  test("a refetched page with the same hash keeps the cached object", () => {
    // A new object would re-run the MDX and remount every component, so an
    // <Embed> would reload its iframe on every (re)connect.
    const cached = page("h1");
    const pages = new Map([["01-a", cached]]);
    const next = withPage(pages, "01-a", page("h1"));
    expect(next).toBe(pages);
    expect(next.get("01-a")).toBe(cached);
  });

  test("a changed or new page replaces the cache", () => {
    const pages = new Map([["01-a", page("h1")]]);
    const changed = page("h2");
    const next = withPage(pages, "01-a", changed);
    expect(next).not.toBe(pages);
    expect(next.get("01-a")).toBe(changed);
    expect(pages.get("01-a")?.hash).toBe("h1");
    expect(withPage(pages, "02-b", page("h3")).size).toBe(2);
  });
});
