/**
 * Right-hand panel: the human's outbox. Feedback not yet sent and items the
 * agent has not handled, grouped by page, plus the "Send to agent" action.
 * The agent answers in the document itself (see the "updated" highlights),
 * so resolved history is one click away rather than the default view.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { Feedback } from "@plan-presenter/protocol";
import { sendStatus } from "../send-status.ts";
import { useSession } from "../state.tsx";
import { KIND_ICON, KIND_LABEL } from "./FeedbackComposer.tsx";
import { reviewerName } from "./SessionView.tsx";

export interface FeedbackSidebarProps {
  focusedId: string | null;
  onFocus: (f: Feedback | null) => void;
}

export function FeedbackSidebar({ focusedId, onFocus }: FeedbackSidebarProps) {
  const { session, feedback, pages, setCurrentPage, send, reviewer, submitReview } = useSession();
  const [filter, setFilter] = useState<"open" | "resolved" | "all">("open");
  const [sending, setSending] = useState(false);
  // The last send from this tab: how many items, and the batch they went in
  // (plumbing only, compared against the host's delivery cursor; never shown).
  const [sent, setSent] = useState<{ count: number; batch: number } | null>(null);
  const [marking, setMarking] = useState(false);

  // System-reported render errors are for the agent, not the human.
  const human = useMemo(() => feedback.filter((f) => f.author !== "system"), [feedback]);
  // A reviewer's "send" only carries their own items, so count only those.
  const mine = human.filter((f) => !reviewer || f.reviewer?.id === reviewer.id);
  const pending = mine.filter((f) => f.batch === null);
  // Live: flips to "Your agent has them" when an agent starts waiting or picks them up.
  const status = sendStatus({ sent, items: mine, session });
  const visible = useMemo(
    () =>
      human
        .filter((f) =>
          filter === "all"
            ? true
            : filter === "open"
              ? f.status !== "resolved"
              : f.status === "resolved",
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [human, filter],
  );

  const byPage = useMemo(() => {
    const m = new Map<string, Feedback[]>();
    for (const f of visible) m.set(f.anchor.pageId, [...(m.get(f.anchor.pageId) ?? []), f]);
    return m;
  }, [visible]);

  const doSend = async () => {
    setSending(true);
    try {
      const r = await send();
      setSent({ count: r.items.length, batch: r.batch });
    } catch {
      /* shown by the session notice */
    } finally {
      setSending(false);
    }
  };

  const pageTitle = (id: string) => session?.pageSummaries.find((p) => p.id === id)?.title ?? id;

  return (
    <aside className="pp-sidebar">
      <div className="pp-sidebar-head">
        <strong>Feedback</strong>
        <span className="pp-muted">{human.length}</span>
        <span className="pp-spacer" />
        <div className="pp-seg" role="radiogroup">
          {(["open", "resolved", "all"] as const).map((f) => (
            <button
              key={f}
              type="button"
              role="radio"
              aria-checked={filter === f}
              className={filter === f ? "pp-seg-active" : ""}
              onClick={() => setFilter(f)}
            >
              {f}
            </button>
          ))}
        </div>
      </div>

      <div className="pp-send">
        <button
          type="button"
          className="pp-button pp-button-primary pp-button-wide"
          disabled={sending || pending.length === 0}
          onClick={doSend}
        >
          Send to agent {pending.length > 0 && <span className="pp-count">{pending.length}</span>}
        </button>
        {pending.length === 0 && status !== null && (
          <div className="pp-status-ok" role="status">
            {status}
          </div>
        )}
        {pending.length === 0 && status === null && (
          <div className="pp-muted pp-small">Click anything on the page to add feedback.</div>
        )}
        {reviewer &&
          pending.length === 0 &&
          (reviewer.submittedAt ? (
            <div className="pp-status-ok">
              You are marked as done. You can still add feedback any time.
            </div>
          ) : (
            <button
              type="button"
              className="pp-button pp-button-wide"
              disabled={marking}
              onClick={async () => {
                setMarking(true);
                try {
                  await submitReview();
                } catch {
                  /* shown by the session notice */
                } finally {
                  setMarking(false);
                }
              }}
            >
              I'm done reviewing
            </button>
          ))}
      </div>

      <div className="pp-sidebar-list">
        {visible.length === 0 && (
          <div className="pp-empty pp-small">
            {filter === "open" && human.length > 0
              ? "Nothing open. The agent's answers are in the document, highlighted as updated."
              : "Nothing here yet."}
          </div>
        )}
        {[...byPage.entries()].map(([pageId, items]) => (
          <section key={pageId} className="pp-fb-group">
            {byPage.size > 1 && (
              <h4 className="pp-fb-group-title">
                <button
                  type="button"
                  className="pp-link-button"
                  onClick={() => setCurrentPage(pageId)}
                >
                  {pageTitle(pageId)}
                </button>
              </h4>
            )}
            {items.map((f) => (
              <FeedbackCard
                key={f.id}
                item={f}
                focused={f.id === focusedId}
                orphaned={
                  f.anchor.blockId !== null &&
                  pages.get(pageId) !== undefined &&
                  !pages.get(pageId)!.blocks.some((b) => b.id === f.anchor.blockId)
                }
                onFocus={() => {
                  setCurrentPage(f.anchor.pageId);
                  onFocus(f);
                }}
              />
            ))}
          </section>
        ))}
      </div>
    </aside>
  );
}

function FeedbackCard({
  item,
  focused,
  orphaned,
  onFocus,
}: {
  item: Feedback;
  focused: boolean;
  orphaned: boolean;
  onFocus: () => void;
}) {
  const { updateFeedback, deleteFeedback, reply, reviewer: me, canModerate } = useSession();
  // The owner and moderators may act on anything; a reviewer only on their own.
  const own = canModerate || item.reviewer?.id === me?.id;
  const [replyText, setReplyText] = useState("");
  const [replying, setReplying] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (focused) ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [focused]);

  const resolved = item.status === "resolved";
  const sendReply = async () => {
    if (!replyText.trim()) return;
    try {
      await reply(item.id, replyText.trim());
    } catch {
      return; // the session notice shows the failure; keep the text so nothing is lost
    }
    setReplyText("");
    setReplying(false);
  };

  return (
    <div
      ref={ref}
      className={`pp-fb pp-fb-${item.kind}${focused ? " pp-fb-focused" : ""}${resolved ? " pp-fb-resolved" : ""}`}
    >
      <div
        className="pp-fb-head"
        onClick={onFocus}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => e.key === "Enter" && onFocus()}
      >
        <span className={`pp-chip pp-chip-${item.kind} pp-chip-small`}>
          <span aria-hidden="true">{KIND_ICON[item.kind]}</span> {KIND_LABEL[item.kind]}
        </span>
        <span className="pp-muted pp-small">
          {item.anchor.block
            ? `L${item.anchor.block.line.start}`
            : item.anchor.targetId
              ? `#${item.anchor.targetId}`
              : "page"}
        </span>
        {item.reviewer && (
          <span className="pp-tag pp-tag-reviewer">
            {me && item.reviewer.id === me.id ? "you" : reviewerName(item.reviewer)}
          </span>
        )}
        {item.status === "acknowledged" && <span className="pp-tag">agent replied</span>}
        {resolved && <span className="pp-tag pp-tag-ok">resolved</span>}
        {orphaned && <span className="pp-tag pp-tag-warn">block changed</span>}
      </div>
      {item.anchor.item && <div className="pp-fb-excerpt pp-muted">{item.anchor.item.label}</div>}
      {item.anchor.selection ? (
        <blockquote className="pp-fb-quote">{item.anchor.selection}</blockquote>
      ) : item.anchor.item ? null : item.anchor.block ? (
        <div className="pp-fb-excerpt pp-muted">{item.anchor.block.excerpt}</div>
      ) : null}
      {item.body && <div className="pp-fb-body">{item.body}</div>}
      {item.replies.length > 0 && (
        <div className="pp-fb-replies">
          {item.replies.map((r) => (
            <div key={r.id} className={`pp-reply pp-reply-${r.author}`}>
              <span className="pp-reply-author">
                {r.author === "agent"
                  ? "🤖 agent"
                  : r.reviewer && !(me && r.reviewer.id === me.id)
                    ? `🧑 ${reviewerName(r.reviewer)}`
                    : "🧑 you"}
              </span>{" "}
              {r.body}
            </div>
          ))}
        </div>
      )}
      <div className="pp-fb-actions pp-row">
        {replying ? (
          <>
            <input
              className="pp-input"
              value={replyText}
              placeholder="Reply…"
              autoFocus
              onChange={(e) => setReplyText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void sendReply();
                if (e.key === "Escape") setReplying(false);
              }}
            />
            <button type="button" className="pp-button" onClick={sendReply}>
              Send
            </button>
          </>
        ) : (
          <>
            <button type="button" className="pp-link-button" onClick={() => setReplying(true)}>
              Reply
            </button>
            {own && (
              <button
                type="button"
                className="pp-link-button"
                onClick={() =>
                  updateFeedback(item.id, { status: resolved ? "open" : "resolved" }).catch(
                    () => {},
                  )
                }
              >
                {resolved ? "Reopen" : "Resolve"}
              </button>
            )}
            {own && item.batch === null && (
              <button
                type="button"
                className="pp-link-button pp-danger"
                onClick={() => deleteFeedback(item.id).catch(() => {})}
              >
                Delete
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}
