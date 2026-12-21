/**
 * Canonical "feedback -> text for an agent" formatter. Used by the host
 * (`?format=md`) and therefore by the `pp` CLI, and intended for any native
 * integration that injects feedback into an agent thread.
 */

import type { Feedback, ReviewerRef, SessionSummary } from "./schemas.ts";

export interface FormatOptions {
  /** Session dir, so page paths are absolute and clickable in agent logs. */
  sessionDir?: string;
  heading?: string;
}

const KIND_VERB: Record<Feedback["kind"], string> = {
  comment: "COMMENT",
  change: "CHANGE REQUESTED",
  question: "QUESTION",
  request: "FOLLOW-UP REQUEST",
  approve: "APPROVED",
  reject: "REJECTED",
  answer: "ANSWER",
  error: "RENDER ERROR",
};

export function formatFeedbackMarkdown(
  session: SessionSummary,
  items: Feedback[],
  opts: FormatOptions = {},
): string {
  const lines: string[] = [];
  const heading = opts.heading ?? `Feedback for "${session.title}" (session ${session.id})`;
  lines.push(`# ${heading}`, "");
  if (items.length === 0) {
    lines.push("_No feedback items._", "");
    return lines.join("\n");
  }
  const counts = countBy(items, (f) => f.kind);
  lines.push(
    Object.entries(counts)
      .map(([k, n]) => `${n} ${k}${n === 1 ? "" : "s"}`)
      .join(", "),
    "",
  );
  // Who said what, when any item came through a reviewer invite link.
  if (items.some((f) => f.reviewer)) {
    const byReviewer = countBy(items, (f) => (f.reviewer ? reviewerLabel(f.reviewer) : "owner"));
    lines.push(
      `By reviewer: ${Object.entries(byReviewer)
        .map(([who, n]) => `${who} (${n})`)
        .join(", ")}`,
      "",
    );
  }

  const byPage = new Map<string, Feedback[]>();
  for (const f of items) byPage.set(f.anchor.pageId, [...(byPage.get(f.anchor.pageId) ?? []), f]);

  for (const [pageId, list] of byPage) {
    const title = session.pageSummaries.find((p) => p.id === pageId)?.title ?? pageId;
    const rel = `pages/${pageId}.mdx`;
    const path = opts.sessionDir ? joinPath(opts.sessionDir, rel) : rel;
    lines.push(`## Page "${title}" (${path})`, "");
    for (const f of list.sort(
      (a, b) => (a.anchor.block?.line.start ?? Infinity) - (b.anchor.block?.line.start ?? Infinity),
    )) {
      const where = f.anchor.block
        ? `lines ${f.anchor.block.line.start}${f.anchor.block.line.end !== f.anchor.block.line.start ? `-${f.anchor.block.line.end}` : ""} (${f.anchor.block.type})`
        : f.anchor.targetId
          ? `target #${f.anchor.targetId}`
          : "whole page";
      const status = f.status !== "open" ? ` [${f.status}]` : "";
      const who = f.reviewer ? ` — Reviewer: ${reviewerLabel(f.reviewer)}` : "";
      lines.push(`### ${KIND_VERB[f.kind]} · ${where} · id ${f.id}${status}${who}`);
      if (f.anchor.block?.excerpt) lines.push(`Block: "${f.anchor.block.excerpt}"`);
      if (f.anchor.item) {
        const it = f.anchor.item;
        lines.push(`Item: "${it.label}" (data-pp-item="${it.id}")`);
        if (it.excerpt && it.excerpt !== it.label) lines.push(`Item text: "${it.excerpt}"`);
      }
      if (f.kind === "error" && f.data && typeof f.data === "object") {
        const d = f.data as { source?: string; detail?: string | null; count?: number };
        lines.push(
          `Source: ${d.source ?? "unknown"}${d.count && d.count > 1 ? ` (seen ${d.count}x)` : ""}`,
        );
        lines.push("", indent(f.body), "");
        if (d.detail) lines.push("```", d.detail.trim(), "```", "");
        continue;
      }
      if (f.anchor.selection) lines.push(`Selected text: "${f.anchor.selection}"`);
      if (f.kind === "answer" && f.data && typeof f.data === "object") {
        const d = f.data as { selected?: string[]; text?: string };
        if (d.selected?.length) lines.push(`Selected: ${d.selected.join(", ")}`);
        if (d.text) lines.push(`Text: ${d.text}`);
      } else if (f.body) {
        lines.push("", indent(f.body), "");
      } else {
        lines.push("");
      }
      // Left by older versions; once the item is resolved they are history.
      for (const r of f.status === "resolved" ? [] : f.replies) {
        const by = r.reviewer ? `${r.author} (${reviewerLabel(r.reviewer)})` : r.author;
        lines.push(`- ${by}: ${r.body.replace(/\n/g, "\n  ")}`);
      }
      lines.push("");
    }
  }
  lines.push(
    "---",
    "To respond: change the .mdx pages where each item was left. That edit is the whole answer: this is feedback, not a conversation, so there are no replies to post or offer. If you need a decision, ask with a <Question> next to the block. Then `pp resolve <session> <id>...`, `pp review <session>` and `pp wait <session>` for the next round.",
    "",
  );
  return lines.join("\n");
}

/** "Chris", or the id when the reviewer never entered a name. */
export function reviewerLabel(r: ReviewerRef): string {
  return r.name?.trim() || `unnamed reviewer ${r.id}`;
}

function countBy<T>(items: T[], key: (t: T) => string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const i of items) out[key(i)] = (out[key(i)] ?? 0) + 1;
  return out;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `> ${l}`)
    .join("\n");
}

function joinPath(dir: string, rel: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  return dir.replace(/[\\/]+$/, "") + sep + rel.split("/").join(sep);
}
