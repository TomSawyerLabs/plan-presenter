/**
 * Full session layout: header, page nav, page, feedback sidebar. This is the
 * component an embedder mounts (via <PlanPresenter>) to show one session.
 */

import { useMemo, useState, type ReactNode } from "react";
import type { Feedback, SessionSummary } from "@plan-presenter/protocol";
import { reviewerName, statusLabel } from "../labels.ts";
import { useSession } from "../state.tsx";
import { FeedbackSidebar } from "./FeedbackSidebar.tsx";
import { PageView } from "./PageView.tsx";
import { ReviewerNamePrompt } from "./ReviewerNamePrompt.tsx";

export interface SessionViewProps {
  onBack?: () => void;
  /** Extra controls in the header, before the live indicator. */
  headerExtra?: ReactNode;
  /**
   * Show the "Reviewing as <name> · change" pill in the header. Defaults to
   * true (used by local invite links and cloud guests); signed-in cloud users
   * manage their name on their Account page instead.
   */
  showReviewerPill?: boolean;
}

export function SessionView({ onBack, headerExtra, showReviewerPill = true }: SessionViewProps) {
  const {
    transport,
    session,
    connected,
    loading,
    error,
    currentPageId,
    setCurrentPage,
    feedback,
    notice,
    dismissNotice,
    reviewer,
    markSeen,
  } = useSession();
  const isCloud = transport.mode === "cloud";
  const [focusedRaw, setFocused] = useState<Feedback | null>(null);
  // "Next update" walks the document's changes; the cursor is the last one shown.
  const [reveal, setReveal] = useState<{ index: number; pageId: string; blockId: string | null }>();
  const [markingSeen, setMarkingSeen] = useState(false);
  const updates = useMemo(() => (session ? updatesOf(session) : []), [session]);
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 900);
  const [renaming, setRenaming] = useState(false);
  // An invited reviewer with no name yet is asked before anything else.
  const askName = showReviewerPill && reviewer !== null && (renaming || !reviewer.name);

  // Focus only applies while its page is the current one.
  const focused = focusedRaw && focusedRaw.anchor.pageId === currentPageId ? focusedRaw : null;
  const revealed = reveal && reveal.pageId === currentPageId ? reveal.blockId : null;

  const nextUpdate = () => {
    if (updates.length === 0) return;
    const index = reveal ? (reveal.index + 1) % updates.length : 0;
    const u = updates[index]!;
    setFocused(null);
    setReveal({ index, ...u });
    setCurrentPage(u.pageId);
    if (u.blockId === null) document.querySelector(".pp-main")?.scrollTo({ top: 0 });
  };

  const openCount = feedback.filter(
    (f) => f.status !== "resolved" && f.kind !== "answer" && f.author !== "system",
  ).length;
  const renderErrors = feedback.filter((f) => f.author === "system" && f.status !== "resolved");

  if (loading) return <div className="pp-empty">Loading…</div>;
  if (!session) return <div className="pp-empty">{error ?? "Session not found."}</div>;

  return (
    <div className={`pp-shell${sidebarOpen ? " pp-shell-sidebar" : ""}`}>
      <header className="pp-header">
        {onBack && (
          <button
            type="button"
            className="pp-icon-button"
            onClick={onBack}
            aria-label="All sessions"
          >
            ←
          </button>
        )}
        <h1 className="pp-title">{session.title}</h1>
        <span className={`pp-pill pp-pill-${session.status}`}>
          {statusLabel(session.status, isCloud)}
        </span>
        {showReviewerPill && reviewer && (
          <button
            type="button"
            className="pp-pill pp-pill-reviewer"
            onClick={() => setRenaming(true)}
          >
            {isCloud
              ? `Guest: ${reviewerName(reviewer)}`
              : `Reviewing as ${reviewerName(reviewer)}`}{" "}
            · change
          </button>
        )}
        <span className="pp-spacer" />
        {headerExtra}
        <span className={`pp-pill ${connected ? "pp-pill-ok" : "pp-pill-warn"}`}>
          {connected ? "live" : "reconnecting…"}
        </span>
        <button
          type="button"
          className="pp-button"
          onClick={() => setSidebarOpen((s) => !s)}
          aria-pressed={sidebarOpen}
        >
          Feedback {openCount > 0 && <span className="pp-count">{openCount}</span>}
        </button>
      </header>

      {/* One grid cell for every banner, so several stack instead of overlapping. */}
      <div className="pp-banners">
        {session.status === "awaiting-review" && (
          <div className="pp-banner">
            {isCloud ? (
              <>
                Open for review. Click any block or select text to comment — feedback saves and
                appears for everyone right away.
              </>
            ) : (
              <>
                The agent is waiting for your review. Click anything to comment, then press{" "}
                <strong>Send to agent</strong>.
              </>
            )}
          </div>
        )}
        {updates.length > 0 && session.changesSince && (
          <div className="pp-banner pp-banner-updated" role="status">
            <span>
              {isCloud ? (
                <>
                  <strong>{updates.length === 1 ? "One place" : `${updates.length} places`}</strong>{" "}
                  updated since you last looked ({formatLocal(session.changesSince)}), marked{" "}
                  <span className="pp-updated-key">updated</span>.
                </>
              ) : (
                <>
                  The agent updated{" "}
                  <strong>{updates.length === 1 ? "one place" : `${updates.length} places`}</strong>{" "}
                  since you sent feedback ({formatLocal(session.changesSince)}). Its answers are in
                  the document, marked <span className="pp-updated-key">updated</span>.
                </>
              )}
            </span>
            <span className="pp-banner-actions">
              <button type="button" className="pp-button" onClick={nextUpdate}>
                {reveal
                  ? `Next update (${Math.min(reveal.index + 1, updates.length)}/${updates.length})`
                  : "Show me"}
              </button>
              <button
                type="button"
                className="pp-link-button"
                disabled={markingSeen}
                onClick={async () => {
                  setMarkingSeen(true);
                  try {
                    await markSeen();
                    setReveal(undefined);
                  } catch {
                    /* shown by the session notice */
                  } finally {
                    setMarkingSeen(false);
                  }
                }}
              >
                Mark as read
              </button>
            </span>
          </div>
        )}
        {!connected && (
          <div className="pp-banner pp-banner-err" role="alert">
            {isCloud ? (
              <>
                <strong>Connection lost.</strong> New comments won’t save until you’re back online;
                feedback you already added is safe. Reconnecting…
              </>
            ) : (
              <>
                <strong>Lost the connection to the host.</strong> Nothing you enter now is saved
                until it comes back; feedback you already added is safe. Retrying…
              </>
            )}
          </div>
        )}
        {notice && (
          <div className="pp-banner pp-banner-err" role="alert">
            <strong>{notice}</strong> Your text is still in the box;{" "}
            {isCloud ? "try again once reconnected." : "try again once the host is back."}
            <button type="button" className="pp-link-button" onClick={dismissNotice}>
              Dismiss
            </button>
          </div>
        )}
        {error && <div className="pp-banner pp-banner-err">{error}</div>}
        {renderErrors.length > 0 && (
          <div className="pp-banner pp-banner-warn" role="status">
            {renderErrors.length === 1
              ? "One part of this session couldn’t render."
              : `${renderErrors.length} parts of this session couldn’t render.`}{" "}
            {!isCloud || session.agentWaiting
              ? "The agent has been notified and will fix it; the page updates live."
              : "This has been logged for the author."}
          </div>
        )}
      </div>

      {session.pageSummaries.length > 1 && (
        <nav className="pp-pages" aria-label="Pages">
          {session.pageSummaries.map((p, i) => (
            <button
              key={p.id}
              type="button"
              className={`pp-page-tab${p.id === currentPageId ? " pp-page-tab-active" : ""}`}
              onClick={() => setCurrentPage(p.id)}
            >
              <span className="pp-muted">{i + 1}</span> {p.title}
              {p.isNew ? (
                <span className="pp-count pp-count-updated">new</span>
              ) : (
                p.changedBlocks.length > 0 && (
                  <span className="pp-count pp-count-updated">{p.changedBlocks.length}</span>
                )
              )}
              {p.openFeedback > 0 && <span className="pp-count">{p.openFeedback}</span>}
            </button>
          ))}
        </nav>
      )}

      <main className="pp-main">
        <PageView
          focusedBlockId={focused?.anchor.blockId ?? revealed}
          onFocusFeedback={(id) => {
            setFocused(feedback.find((f) => f.id === id) ?? null);
            setSidebarOpen(true);
          }}
        />
      </main>

      {sidebarOpen && <FeedbackSidebar focusedId={focused?.id ?? null} onFocus={setFocused} />}
      {askName && reviewer && (
        <ReviewerNamePrompt
          reviewer={reviewer}
          onDone={() => setRenaming(false)}
          cancellable={!!reviewer.name}
        />
      )}
    </div>
  );
}

/** Every update in reading order; a new page is one update at its top. */
interface Update {
  pageId: string;
  /** null: a new page, shown from its top. */
  blockId: string | null;
}

function updatesOf(session: SessionSummary): Update[] {
  return session.pageSummaries.flatMap((p): Update[] =>
    p.isNew
      ? [{ pageId: p.id, blockId: null }]
      : p.changedBlocks.map((blockId) => ({ pageId: p.id, blockId })),
  );
}

/** "2:41 PM PDT", with the date in front when it was not today. */
function formatLocal(iso: string): string {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
  return d.toDateString() === new Date().toDateString()
    ? time
    : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}
