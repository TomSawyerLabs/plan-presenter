/**
 * Live events and agent long-polls for one host (the local Bun host, or one
 * session's Durable Object). Portable: timers only.
 *
 * Sockets are the adapter's business: `sink` delivers each event to them.
 * This class owns the `pp wait` waiters and the "an agent is waiting" state,
 * which flickers neither between one 25 s poll and the next (`graceMs`) nor
 * when a waiter is dropped by its client.
 */

import type { LiveEvent } from "@plan-presenter/protocol";

type Waiter = (e: LiveEvent) => void;

export interface WaitOptions {
  /** Milliseconds before giving up with null. */
  timeout: number;
  /** Also wake on any `feedback.changed`, not only batches, errors and "done". */
  any: boolean;
  /** The agent was killed mid-poll: stop counting it as waiting now. */
  signal?: AbortSignal;
}

export class LiveHub {
  private waiters = new Map<string, Set<Waiter>>();
  /** Sessions whose last waiter left moments ago (see `graceMs`). */
  private lingering = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private sink: (event: LiveEvent) => void,
    private graceMs = 5_000,
  ) {}

  broadcast(event: LiveEvent): void {
    this.sink(event);
    const sid = "sessionId" in event ? event.sessionId : null;
    if (sid) for (const w of this.waiters.get(sid) ?? []) w(event);
  }

  /** Whether an agent is in `pp wait` on this session. */
  isAgentWaiting(id: string): boolean {
    return (this.waiters.get(id)?.size ?? 0) > 0 || this.lingering.has(id);
  }

  /** Open long-polls across all sessions (for idle detection). */
  waiterCount(): number {
    return [...this.waiters.values()].reduce((n, set) => n + set.size, 0);
  }

  /**
   * Resolve with the first event an agent cares about, or null on timeout or
   * abort. Subscribes synchronously, so a caller that checked for missed
   * batches just before (with no await in between) misses nothing.
   */
  wait(id: string, opts: WaitOptions): Promise<LiveEvent | null> {
    return new Promise((resolvePromise) => {
      const finish = (e: LiveEvent | null) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        this.removeWaiter(id, fn);
        resolvePromise(e);
      };
      const timer = setTimeout(() => finish(null), opts.timeout);
      const onAbort = () => finish(null);
      const fn: Waiter = (e) => {
        if (
          e.type === "feedback.batch" ||
          e.type === "render.error" ||
          e.type === "reviewer.submitted" ||
          (opts.any && e.type === "feedback.changed")
        )
          finish(e);
      };
      if (opts.signal?.aborted) {
        finish(null);
        return;
      }
      opts.signal?.addEventListener("abort", onAbort);
      this.addWaiter(id, fn);
    });
  }

  stop(): void {
    for (const t of this.lingering.values()) clearTimeout(t);
    this.lingering.clear();
  }

  private addWaiter(id: string, fn: Waiter): void {
    const was = this.isAgentWaiting(id);
    const t = this.lingering.get(id);
    if (t !== undefined) {
      clearTimeout(t);
      this.lingering.delete(id);
    }
    const set = this.waiters.get(id) ?? new Set();
    this.waiters.set(id, set);
    set.add(fn);
    if (!was) this.broadcast({ type: "agent.waiting", sessionId: id, waiting: true });
  }

  private removeWaiter(id: string, fn: Waiter): void {
    const set = this.waiters.get(id);
    if (!set?.delete(fn) || set.size > 0) return;
    this.waiters.delete(id);
    this.lingering.set(
      id,
      setTimeout(() => {
        this.lingering.delete(id);
        if (!this.isAgentWaiting(id))
          this.broadcast({ type: "agent.waiting", sessionId: id, waiting: false });
      }, this.graceMs),
    );
  }
}
