/**
 * What the sidebar tells the human after "Send to agent". A send is only a
 * "ready, go" signal: the agent can always read every item. So the honest
 * report is how many went and whether the agent has them yet, never a batch
 * number.
 */

import type { Feedback, SessionSummary } from "@plan-presenter/protocol";

export interface SendStatusInput {
  /** This tab's last send: item count and the batch they went in, or null. */
  sent: { count: number; batch: number } | null;
  /** The viewer's own items (a reviewer's send carries only theirs). */
  items: readonly Pick<Feedback, "batch">[];
  session: Pick<SessionSummary, "deliveredBatch" | "agentWaiting"> | null;
}

/** One line, or null when there is nothing sent to report. */
export function sendStatus({ sent, items, session }: SendStatusInput): string | null {
  const delivered = session?.deliveredBatch ?? 0;
  // Sent, but no agent has picked them up yet (sent while none was waiting).
  const held = items.filter((f) => f.batch !== null && f.batch > delivered).length;
  // This tab's last send, or (after a reload) whatever is still held.
  const count = sent?.count ?? held;
  if (sent === null && held === 0) return null;
  // Anything sent reaches a waiting agent at once; otherwise the host holds it
  // until the agent next runs `pp wait`.
  const agentHas = session?.agentWaiting === true || (sent !== null && delivered >= sent.batch);
  return `Sent ${count} comment${count === 1 ? "" : "s"}. ${
    agentHas ? "Your agent has them." : "Saved. Your agent will see them next time it checks."
  }`;
}
