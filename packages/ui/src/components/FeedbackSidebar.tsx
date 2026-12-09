/**
 * Right-hand panel: feedback grouped by page, reviewer status & filters, and
 * review completion.
 *
 * - Local host: keeps the solo "Send to agent" outbox flow (batches pending
 *   comments and shows whether the local agent has picked them up).
 * - Cloud instance: comments save and appear for everyone immediately, so
 *   there is no "Send to agent" button — just "I'm done reviewing" to signal
 *   completion (and wake any waiting agent) plus reviewer visibility.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { Feedback, ReviewerPublic } from "@plan-presenter/protocol";
import { reviewerName } from "../labels.ts";
import { sendStatus } from "../send-status.ts";
import { useSession } from "../state.tsx";
import { KIND_ICON, KIND_LABEL } from "./FeedbackComposer.tsx";

export interface FeedbackSidebarProps {
  focusedId: string | null;
  onFocus: (f: Feedback | null) => void;
}

const OWNER_FILTER = "__owner__";

export function FeedbackSidebar({ focusedId, onFocus }: FeedbackSidebarProps) {
  const { transport, session, feedback, pages, setCurrentPage, send, reviewer, submitReview } =
    useSession();
  const isCloud = transport.mode === "cloud";
  const [filter, setFilter] = useState<"open" | "resolved" | "all">("open");
  const [who, setWho] = useState<string>("all");
  const [sending, setSending] = useState(false);
  // The last send from this tab: how many items, and the batch they went in
  // (local host plumbing only, compared against the delivery cursor; never shown).
  const [sent, setSent] = useState<{ count: number; batch: number } | null>(null);
  const [marking, setMarking] = useState(false);

  // System-reported render errors are for the agent, not the human.
  const human = useMemo(() => feedback.filter((f) => f.author !== "system"), [feedback]);
  // A reviewer's send carries only their own items, so count only those.
  const mine = useMemo(
    () => human.filter((f) => !reviewer || f.reviewer?.id === reviewer.id),
    [human, reviewer],
  );
  const pending = useMemo(() => mine.filter((f) => f.batch === null), [mine]);
  // Local mode: flips to "Your agent has them" when an agent starts waiting or picks them up.
  const status = isCloud ? null : sendStatus({ sent, items: mine, session });

  // Distinct reviewers who have left feedback, for the person filter.
  const authors = useMemo(() => {
    const map = new Map<string, string>();
    for (const f of human) {
      if (f.reviewer) {
        map.set(
          f.reviewer.id,
          reviewer && f.reviewer.id === reviewer.id ? "Mine" : reviewerName(f.reviewer),
        );
      } else {
        map.set(OWNER_FILTER, "Owner");
      }
    }
    return [...map.entries()];
  }, [human, reviewer]);

  const activeWho = who !== "all" && !authors.some(([id]) => id === who) ? "all" : who;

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
        .filter((f) =>
          activeWho === "all"
            ? true
            : activeWho === OWNER_FILTER
              ? !f.reviewer
              : f.reviewer?.id === activeWho,
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
    [human, filter, activeWho],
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

  /**
   * Cloud "I'm done reviewing": if this reviewer has un-batched items, batch
   * them too so any waiting `pp wait` receives them right away; otherwise just
   * mark them submitted (which also snapshots their baseline and wakes `pp wait`).
   */
  const finishCloudReview = async () => {
    setMarking(true);
    try {
      if (pending.length > 0) await send();
      else await submitReview();
    } catch {
      /* shown by the session notice */
    } finally {
      setMarking(false);
    }
  };

  const pageTitle = (id: string) => session?.pageSummaries.find((p) => p.id === id)?.title ?? id;
  const reviewers = session?.reviewers ?? [];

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

      {isCloud ? (
        <div className="pp-send">
          {reviewer &&
            (reviewer.submittedAt && pending.length === 0 ? (
              <div className="pp-status-ok" role="status">
                Marked as done. You can still add comments any time.
              </div>
            ) : (
              <>
                <button
                  type="button"
                  className="pp-button pp-button-primary pp-button-wide"
                  disabled={marking}
                  onClick={finishCloudReview}
                >
                  {reviewer.submittedAt ? "Mark updates done" : "I'm done reviewing"}
                </button>
                <div className="pp-muted pp-small">
                  Comments save immediately and are visible to everyone.
                </div>
              </>
            ))}
          {reviewers.length > 0 && <ReviewerStrip reviewers={reviewers} meId={reviewer?.id} />}
        </div>
      ) : (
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
          {reviewers.length > 0 && <ReviewerStrip reviewers={reviewers} meId={reviewer?.id} />}
        </div>
      )}

      {authors.length > 1 && (
        <div className="pp-sidebar-filter">
          <label className="pp-small pp-muted" htmlFor="pp-who-filter">
            Reviewer
          </label>
          <select
            id="pp-who-filter"
            className="pp-select"
            value={activeWho}
            onChange={(e) => setWho(e.target.value)}
          >
            <option value="all">Everyone ({human.length})</option>
            {authors.map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
        </div>
      )}

      <div className="pp-sidebar-list">
        {visible.length === 0 && (
          <div className="pp-empty pp-small">
            {filter === "open" && human.length > 0
              ? isCloud
                ? "Nothing open."
                : "Nothing open. The agent's answers are in the document, highlighted as updated."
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
                isCloud={isCloud}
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

/** Compact summary of who has opened the session and who has finished reviewing. */
function ReviewerStrip({
  reviewers,
  meId,
}: {
  reviewers: ReviewerPublic[];
  meId: string | undefined;
}) {
  const doneCount = reviewers.filter((r) => r.submittedAt).length;
  return (
    <details className="pp-reviewers">
      <summary className="pp-small pp-muted">
        Reviewers ({reviewers.length}
        {doneCount > 0 ? ` · ${doneCount} done` : ""})
      </summary>
      <ul className="pp-plain-list pp-reviewer-list">
        {reviewers.map((r) => (
          <li key={r.id} className="pp-row pp-small">
            <span>
              {reviewerName(r)}
              {meId === r.id ? " (you)" : ""}
            </span>
            <span className="pp-spacer" />
            {r.submittedAt ? (
              <span className="pp-tag pp-tag-ok">done</span>
            ) : r.lastSeenAt ? (
              <span className="pp-muted">viewing</span>
            ) : (
              <span className="pp-muted">invited</span>
            )}
          </li>
        ))}
      </ul>
    </details>
  );
}

function FeedbackCard({
  item,
  isCloud,
  focused,
  orphaned,
  onFocus,
}: {
  item: Feedback;
  isCloud: boolean;
  focused: boolean;
  orphaned: boolean;
  onFocus: () => void;
}) {
  const { updateFeedback, deleteFeedback, reply, reviewer: me, canModerate } = useSession();
  // The owner and moderators may act on anything; a reviewer only on their own.
  const own = canModerate || item.reviewer?.id === me?.id;
  const [replyText, setReplyText] = useState("");
  const [replying, setReplying] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState(item.body);
  const [confirmDelete, setConfirmDelete] = useState(false);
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

  const saveEdit = async () => {
    const clean = editText.trim();
    if (!clean && item.kind !== "approve" && item.kind !== "reject") return;
    try {
      await updateFeedback(item.id, { body: clean });
    } catch {
      return;
    }
    setEditing(false);
  };

  const canDelete = own && (isCloud || item.batch === null);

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
        {!isCloud && (
          <span className="pp-muted pp-small">
            {item.anchor.block
              ? `L${item.anchor.block.line.start}`
              : item.anchor.targetId
                ? `#${item.anchor.targetId}`
                : "page"}
          </span>
        )}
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
      {editing ? (
        <div className="pp-fb-edit">
          <textarea
            rows={2}
            value={editText}
            autoFocus
            onChange={(e) => setEditText(e.target.value)}
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") void saveEdit();
              if (e.key === "Escape") setEditing(false);
            }}
          />
          <div className="pp-row">
            <button type="button" className="pp-button pp-button-primary" onClick={saveEdit}>
              Save
            </button>
            <button type="button" className="pp-link-button" onClick={() => setEditing(false)}>
              Cancel
            </button>
          </div>
        </div>
      ) : (
        item.body && <div className="pp-fb-body">{item.body}</div>
      )}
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
        ) : confirmDelete ? (
          <>
            <span className="pp-small pp-muted">Delete comment?</span>
            <button
              type="button"
              className="pp-link-button pp-danger"
              onClick={() => {
                setConfirmDelete(false);
                deleteFeedback(item.id).catch(() => {});
              }}
            >
              Yes
            </button>
            <button
              type="button"
              className="pp-link-button"
              onClick={() => setConfirmDelete(false)}
            >
              No
            </button>
          </>
        ) : (
          <>
            <button type="button" className="pp-link-button" onClick={() => setReplying(true)}>
              Reply
            </button>
            {own && item.kind !== "answer" && !editing && (
              <button
                type="button"
                className="pp-link-button"
                onClick={() => {
                  setEditText(item.body);
                  setEditing(true);
                }}
              >
                Edit
              </button>
            )}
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
            {canDelete && (
              <button
                type="button"
                className="pp-link-button pp-danger"
                onClick={() => {
                  if (isCloud) setConfirmDelete(true);
                  else deleteFeedback(item.id).catch(() => {});
                }}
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
