/**
 * <Question id="db" options={["Postgres", "SQLite"]}>Which store?</Question>
 *
 * An inline prompt from the agent to the human(s). Each reviewer's answer is
 * stored as feedback of kind `answer` with `anchor.targetId = id`, so
 * `pp feedback` returns everyone's responses alongside other feedback.
 * Supports single/multiple choice and an optional free-text field.
 */

import { useMemo, useState, type ReactNode } from "react";
import type { Feedback } from "@plan-presenter/protocol";
import { useSessionOptional } from "../../state.tsx";
import { reviewerName } from "../SessionView.tsx";

export interface QuestionProps {
  id: string;
  options?: string[];
  multiple?: boolean;
  /** Show a free-text field (default: true when there are no options). */
  text?: boolean;
  placeholder?: string;
  children?: ReactNode;
  [attr: `data-${string}`]: string | undefined;
}

interface AnswerData {
  selected: string[];
  text: string;
}

const OWNER_KEY = "__owner__";

/**
 * Split a question's answers into the current viewer's own answer and everyone
 * else's (newest per person, so legacy duplicates don't double-display).
 */
export function partitionAnswers(
  feedback: readonly Feedback[],
  questionId: string,
  viewerId: string | null,
): { mine: Feedback | null; others: Feedback[] } {
  const byPerson = new Map<string, Feedback>();
  for (const f of feedback) {
    if (f.kind !== "answer" || f.anchor.targetId !== questionId) continue;
    const key = f.reviewer?.id ?? OWNER_KEY;
    const prev = byPerson.get(key);
    if (!prev || f.createdAt > prev.createdAt) byPerson.set(key, f);
  }
  const myKey = viewerId ?? OWNER_KEY;
  const mine = byPerson.get(myKey) ?? null;
  byPerson.delete(myKey);
  const others = [...byPerson.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  return { mine, others };
}

export function Question(props: QuestionProps) {
  const {
    id,
    options = [],
    multiple = false,
    text = options.length === 0,
    placeholder,
    children,
  } = props;
  const session = useSessionOptional();
  const dataAttrs = Object.fromEntries(
    Object.entries(props).filter(([k]) => k.startsWith("data-")),
  );

  const viewerId = session?.reviewer?.id ?? null;
  const { mine, others } = useMemo(
    () => partitionAnswers(session?.feedback ?? [], id, viewerId),
    [session?.feedback, id, viewerId],
  );
  const mineData = (mine?.data as AnswerData | undefined) ?? null;

  const [selected, setSelected] = useState<string[]>(mineData?.selected ?? []);
  const [free, setFree] = useState(mineData?.text ?? "");
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [editing, setEditing] = useState(false);

  const toggle = (opt: string) => {
    setSelected((prev) =>
      multiple ? (prev.includes(opt) ? prev.filter((o) => o !== opt) : [...prev, opt]) : [opt],
    );
  };

  const startEdit = () => {
    setSelected(mineData?.selected ?? []);
    setFree(mineData?.text ?? "");
    setEditing(true);
  };

  const submit = async () => {
    if (!session || !session.currentPageId) return;
    setBusy(true);
    try {
      const data: AnswerData = { selected, text: free };
      const body = [selected.length ? selected.join(", ") : null, free.trim() || null]
        .filter(Boolean)
        .join(" - ");
      if (mine) {
        await session.updateFeedback(mine.id, { body, data });
      } else {
        await session.createFeedback({
          kind: "answer",
          author: "human",
          body,
          data,
          anchor: {
            pageId: session.currentPageId,
            blockId: (props["data-pp-block"] as string | undefined) ?? null,
            block: null,
            selection: null,
            targetId: id,
          },
        });
      }
      setSaved(true);
      setEditing(false);
      setTimeout(() => setSaved(false), 2500);
    } catch {
      /* shown by the session notice; the answer stays in the form */
    } finally {
      setBusy(false);
    }
  };

  const answered = mine !== null && !editing;

  return (
    <div
      className={`pp-question${answered ? " pp-question-answered" : ""}`}
      data-pp-interactive=""
      data-pp-target={id}
      {...dataAttrs}
    >
      <div className="pp-question-prompt">
        <span className="pp-question-badge">Question</span> {children}
      </div>
      {answered ? (
        <div className="pp-question-answer">
          <span className="pp-muted">{others.length > 0 ? "Your answer: " : "Answered: "}</span>
          <strong>{mine.body || "(no text)"}</strong>{" "}
          <button type="button" className="pp-link-button" onClick={startEdit}>
            Change
          </button>
          {saved && <span className="pp-status-ok"> Saved</span>}
        </div>
      ) : (
        <>
          {options.length > 0 && (
            <div className="pp-question-options">
              {options.map((opt) => (
                <label key={opt} className="pp-option">
                  <input
                    type={multiple ? "checkbox" : "radio"}
                    name={`pp-q-${id}`}
                    checked={selected.includes(opt)}
                    onChange={() => toggle(opt)}
                  />
                  <span>{opt}</span>
                </label>
              ))}
            </div>
          )}
          {text && (
            <textarea
              className="pp-question-text"
              rows={2}
              placeholder={placeholder ?? "Your answer"}
              value={free}
              onChange={(e) => setFree(e.target.value)}
            />
          )}
          <div className="pp-row">
            <button
              type="button"
              className="pp-button pp-button-primary"
              disabled={busy || (!selected.length && !free.trim())}
              onClick={submit}
            >
              {mine ? "Update answer" : "Answer"}
            </button>
            {mine && (
              <button type="button" className="pp-link-button" onClick={() => setEditing(false)}>
                Cancel
              </button>
            )}
            {saved && <span className="pp-status-ok">Saved</span>}
          </div>
        </>
      )}
      {others.length > 0 && (
        <div className="pp-question-others">
          <div className="pp-muted pp-small">{mine ? "Other answers:" : "Answers so far:"}</div>
          <ul className="pp-plain-list pp-question-other-list">
            {others.map((o) => (
              <li key={o.id} className="pp-small">
                <strong>{o.reviewer ? reviewerName(o.reviewer) : "Owner"}:</strong>{" "}
                {o.body || "(no text)"}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
