/**
 * `<Embed src="assets/page.html">`: an interactive HTML page from the session,
 * shown in an iframe, whose marked items take feedback one by one.
 *
 * The embedded page opts in by marking elements with `data-pp-item="<stable
 * id>"` (and optionally `data-pp-label`). The page keeps its own clicks; the
 * viewer adds a small comment button next to the hovered item, and selecting
 * text inside an item opens the composer with the selection quoted. Items with
 * feedback get `pp-item-open` / `pp-item-resolved` classes, re-applied when the
 * page re-renders its DOM.
 *
 * The iframe is served from the session's file endpoint (same origin), which
 * is what lets the viewer reach its document. A cross-origin page still shows,
 * but only the embed as a whole takes feedback.
 */

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { EmbedItem, Feedback } from "@plan-presenter/protocol";
import { useResolveUrl } from "./Basics.tsx";

/** What the page view lends an embed: open the composer, and the feedback to mark. */
export interface EmbedHost {
  openItem: (args: {
    blockEl: HTMLElement;
    item: EmbedItem;
    /** The item's box in the top window's viewport coordinates. */
    rect: DOMRect;
    selection: string | null;
  }) => void;
  /** Human feedback on the current page (resolved included). */
  feedback: Feedback[];
}

export const EmbedHostContext = createContext<EmbedHost | null>(null);

const ITEM_ATTR = "data-pp-item";
const STYLE_ID = "pp-embed-style";
const BUTTON_ID = "pp-embed-comment";

const EMBED_CSS = `
#${BUTTON_ID} {
  position: fixed; z-index: 2147483647; display: none;
  width: 26px; height: 26px; padding: 0; border-radius: 13px;
  border: 1px solid #2563eb; background: #2563eb; color: #fff;
  font: 14px/24px system-ui, sans-serif; text-align: center; cursor: pointer;
  box-shadow: 0 1px 4px rgba(0,0,0,.25);
}
#${BUTTON_ID}:hover, #${BUTTON_ID}:focus-visible { background: #1d4ed8; outline: 2px solid #93c5fd; }
[${ITEM_ATTR}].pp-item-hover:not(tr), tr[${ITEM_ATTR}].pp-item-hover > * {
  background-image: linear-gradient(rgba(37,99,235,.07), rgba(37,99,235,.07));
}
[${ITEM_ATTR}].pp-item-open:not(tr), tr[${ITEM_ATTR}].pp-item-open > * {
  background-image: linear-gradient(rgba(245,158,11,.18), rgba(245,158,11,.18));
}
[${ITEM_ATTR}].pp-item-open:not(tr), tr[${ITEM_ATTR}].pp-item-open > :first-child {
  box-shadow: inset 3px 0 0 #f59e0b;
}
[${ITEM_ATTR}].pp-item-resolved:not(tr), tr[${ITEM_ATTR}].pp-item-resolved > :first-child {
  box-shadow: inset 3px 0 0 #94a3b8;
}
`;

function itemOf(el: Element | null): HTMLElement | null {
  return (el?.closest(`[${ITEM_ATTR}]`) as HTMLElement | null) ?? null;
}

function describeItem(el: HTMLElement): EmbedItem {
  // innerText keeps the gaps between table cells that textContent drops.
  const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
  return {
    id: el.getAttribute(ITEM_ATTR)!,
    label: (el.getAttribute("data-pp-label") ?? text).slice(0, 200),
    excerpt: text.slice(0, 200),
  };
}

export interface EmbedProps {
  src: string;
  /** Feedback on the embed as a whole references this (`target #id`). */
  id?: string;
  title?: string;
  /** CSS height of the frame. Default `80vh`. */
  height?: string;
  [attr: `data-${string}`]: string | undefined;
}

export function Embed(props: EmbedProps) {
  const resolve = useResolveUrl();
  const host = useContext(EmbedHostContext);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const [doc, setDoc] = useState<Document | null>(null);
  const [crossOrigin, setCrossOrigin] = useState(false);
  // Event handlers in the embedded document read the latest host through this.
  const hostRef = useRef(host);
  useEffect(() => {
    hostRef.current = host;
  }, [host]);

  const onLoad = useCallback(() => {
    let d: Document | null = null;
    try {
      d = frameRef.current?.contentDocument ?? null;
    } catch {
      d = null;
    }
    setCrossOrigin(!d);
    setDoc(d);
  }, []);

  // Wire the embedded document: style, the comment button, hover and selection.
  useEffect(() => {
    if (!doc || !doc.body) return;
    const win = doc.defaultView!;
    if (!doc.getElementById(STYLE_ID)) {
      const style = doc.createElement("style");
      style.id = STYLE_ID;
      style.textContent = EMBED_CSS;
      doc.head.appendChild(style);
    }
    const button = doc.createElement("button");
    button.id = BUTTON_ID;
    button.type = "button";
    button.textContent = "💬";
    button.setAttribute("aria-label", "Leave feedback on this item");
    doc.body.appendChild(button);

    let current: HTMLElement | null = null;
    const place = () => {
      if (!current || !current.isConnected) {
        button.style.display = "none";
        return;
      }
      const r = current.getBoundingClientRect();
      const vw = doc.documentElement.clientWidth;
      const vh = doc.documentElement.clientHeight;
      if (r.bottom < 0 || r.top > vh) {
        button.style.display = "none";
        return;
      }
      const x = Math.min(r.right, vw) - 32;
      const y = Math.max(0, Math.min(vh - 26, r.top + Math.min(r.height, 40) / 2 - 13));
      button.style.left = `${Math.max(4, x)}px`;
      button.style.top = `${y}px`;
      button.style.display = "block";
    };
    const setCurrent = (el: HTMLElement | null) => {
      if (el === current) return;
      current?.classList.remove("pp-item-hover");
      current = el;
      current?.classList.add("pp-item-hover");
      place();
    };
    const open = (el: HTMLElement, selection: string | null) => {
      const h = hostRef.current;
      const wrap = wrapRef.current;
      const frame = frameRef.current;
      if (!h || !wrap || !frame) return;
      const blockEl = wrap.closest<HTMLElement>("[data-pp-block]") ?? wrap;
      const fr = frame.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      const left = fr.left + frame.clientLeft + Math.max(0, r.left);
      const top = fr.top + frame.clientTop + r.top;
      const width = Math.min(r.width, fr.width);
      h.openItem({
        blockEl,
        item: describeItem(el),
        rect: new DOMRect(left, top, width, r.height),
        selection,
      });
    };

    const onOver = (e: MouseEvent) => {
      const t = e.target as Element;
      if (t === button) return;
      setCurrent(itemOf(t));
    };
    const onLeave = () => setCurrent(null);
    const onScroll = () => place();
    const onButton = (e: MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (current) open(current, null);
    };
    const onMouseUp = (e: MouseEvent) => {
      if (e.target === button) return;
      const sel = win.getSelection();
      const text = sel?.toString().trim() ?? "";
      if (!sel || sel.isCollapsed || !text) return;
      const node = sel.anchorNode;
      const el = itemOf(node instanceof Element ? node : (node?.parentElement ?? null));
      if (el) open(el, text.slice(0, 500));
    };

    doc.addEventListener("mouseover", onOver);
    doc.documentElement.addEventListener("mouseleave", onLeave);
    doc.addEventListener("scroll", onScroll, true);
    win.addEventListener("resize", onScroll);
    doc.addEventListener("mouseup", onMouseUp);
    button.addEventListener("click", onButton);
    return () => {
      doc.removeEventListener("mouseover", onOver);
      doc.documentElement.removeEventListener("mouseleave", onLeave);
      doc.removeEventListener("scroll", onScroll, true);
      win.removeEventListener("resize", onScroll);
      doc.removeEventListener("mouseup", onMouseUp);
      button.removeEventListener("click", onButton);
      button.remove();
      current?.classList.remove("pp-item-hover");
    };
  }, [doc]);

  // Mark items that have feedback, and keep them marked as the page re-renders.
  const blockId = props["data-pp-block"];
  const marks = (host?.feedback ?? [])
    .filter((f) => f.anchor.item && f.anchor.blockId === blockId)
    .map((f) => `${f.status === "resolved" ? "r" : "o"}:${f.anchor.item!.id}`)
    .sort()
    .join("\n");
  useEffect(() => {
    if (!doc || !doc.body) return;
    const open = new Set<string>();
    const resolved = new Set<string>();
    for (const m of marks ? marks.split("\n") : []) {
      (m.startsWith("o:") ? open : resolved).add(m.slice(2));
    }
    let frame = 0;
    const apply = () => {
      frame = 0;
      for (const el of doc.querySelectorAll<HTMLElement>(`[${ITEM_ATTR}]`)) {
        const id = el.getAttribute(ITEM_ATTR)!;
        el.classList.toggle("pp-item-open", open.has(id));
        el.classList.toggle("pp-item-resolved", !open.has(id) && resolved.has(id));
      }
    };
    apply();
    const win = doc.defaultView!;
    const mo = new win.MutationObserver(() => {
      if (!frame) frame = win.requestAnimationFrame(apply);
    });
    mo.observe(doc.body, { childList: true, subtree: true });
    return () => {
      mo.disconnect();
      if (frame) win.cancelAnimationFrame(frame);
    };
  }, [doc, marks]);

  const dataAttrs = Object.fromEntries(
    Object.entries(props).filter(([k]) => k.startsWith("data-")),
  ) as Record<string, string>;
  return (
    <div ref={wrapRef} className="pp-embed" id={props.id} data-pp-target={props.id} {...dataAttrs}>
      {/* No sandbox: the viewer must reach the page (same origin), and a sandbox
          allowing scripts and same origin protects nothing. The page is
          agent-authored session content, trusted like the MDX around it. */}
      {/* oxlint-disable-next-line react/iframe-missing-sandbox */}
      <iframe
        ref={frameRef}
        src={resolve(props.src)}
        title={props.title ?? props.src}
        onLoad={onLoad}
        style={{ height: props.height ?? "80vh" }}
      />
      {crossOrigin && (
        <div className="pp-muted pp-embed-note">
          This page is from another origin, so only the embed as a whole takes feedback.
        </div>
      )}
    </div>
  );
}
