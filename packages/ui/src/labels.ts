import type { ReviewerRef, SessionStatus } from "@plan-presenter/protocol";

const LOCAL_STATUS: Record<SessionStatus, string> = {
  drafting: "Agent is drafting",
  "awaiting-review": "Ready for your review",
  reviewed: "Feedback sent",
  closed: "Closed",
};

const CLOUD_STATUS: Record<SessionStatus, string> = {
  drafting: "Draft",
  "awaiting-review": "Open for review",
  reviewed: "Reviewed",
  closed: "Closed",
};

export function statusLabel(status: SessionStatus, cloud: boolean): string {
  return cloud ? CLOUD_STATUS[status] : LOCAL_STATUS[status];
}

export function reviewerName(r: ReviewerRef): string {
  return r.name?.trim() || "unnamed reviewer";
}

const BLOCK_TYPE_LABEL: Record<string, string> = {
  paragraph: "Paragraph",
  heading: "Heading",
  list: "List",
  listItem: "List item",
  blockquote: "Quote",
  code: "Code block",
  table: "Table",
  mdxJsxFlowElement: "Section",
};

export function blockTypeLabel(type: string): string {
  return BLOCK_TYPE_LABEL[type] ?? "Block";
}
