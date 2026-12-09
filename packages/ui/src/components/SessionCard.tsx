import type { SessionSummary } from "@plan-presenter/protocol";
import { statusLabel } from "../labels.ts";

/** One session in a list: title, status, open items, pages, last update. */
export function SessionCard({
  session: s,
  group,
  cloud = false,
  onOpen,
}: {
  session: SessionSummary;
  /** Group name, on a cloud instance. */
  group?: string;
  /** Cloud instances use team-friendly labels and omit raw session slugs. */
  cloud?: boolean;
  onOpen: (id: string) => void;
}) {
  return (
    <button type="button" className="pp-session-card" onClick={() => onOpen(s.id)}>
      <div className="pp-row">
        <strong>{s.title}</strong>
        <span className={`pp-pill pp-pill-${s.status}`}>{statusLabel(s.status, cloud)}</span>
        {group && <span className="pp-tag">{group}</span>}
        <span className="pp-spacer" />
        {s.openFeedback > 0 && <span className="pp-count">{s.openFeedback} open</span>}
      </div>
      <div className="pp-muted pp-small">
        {s.pageSummaries.length} page{s.pageSummaries.length === 1 ? "" : "s"} · updated{" "}
        {new Date(s.updatedAt).toLocaleString()}
        {!cloud && (
          <>
            {" "}
            · <code>{s.id}</code>
          </>
        )}
      </div>
    </button>
  );
}
