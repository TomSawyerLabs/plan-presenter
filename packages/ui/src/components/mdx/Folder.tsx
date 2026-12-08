/**
 * <Folder path="C:/repo/src"> - opens a local folder (or reveals a file) in the
 * OS file manager via the host. Only works when the host runs on the machine
 * that owns the path and the path is inside the session's allowed roots. On a
 * cloud instance there is no such machine: the path is shown with a copy button.
 */

import { useState, type ReactNode } from "react";
import { useSessionOptional } from "../../state.tsx";

export interface FolderProps {
  path: string;
  children?: ReactNode;
  [attr: `data-${string}`]: string | undefined;
}

/** A path on the agent's machine, as text to copy (cloud instances). */
export function LocalPath({ path, children }: { path: string; children?: ReactNode }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
    } catch {
      setCopied(false);
    }
    setTimeout(() => setCopied(null), 2500);
  };
  return (
    <span className="pp-folder" data-pp-interactive="">
      {children != null && <span>{children} </span>}
      <code className="pp-folder-path">{path}</code>{" "}
      <button type="button" className="pp-link-button" onClick={copy}>
        Copy path
      </button>
      {copied !== null && (
        <span className={copied ? "pp-status-ok" : "pp-status-err"}>
          {copied ? "Copied" : "Could not copy"}
        </span>
      )}
    </span>
  );
}

export function Folder(props: FolderProps) {
  const { path, children } = props;
  const session = useSessionOptional();
  const [status, setStatus] = useState<{ ok: boolean; text: string } | null>(null);
  const dataAttrs = Object.fromEntries(
    Object.entries(props).filter(([k]) => k.startsWith("data-")),
  );

  const open = async () => {
    if (!session) return setStatus({ ok: false, text: "No host connection" });
    try {
      await session.openPath(path);
      setStatus({ ok: true, text: "Opened on host" });
    } catch (e) {
      setStatus({ ok: false, text: (e as Error).message });
    }
    setTimeout(() => setStatus(null), 4000);
  };

  if (session?.transport.mode === "cloud")
    return (
      <span {...dataAttrs}>
        <LocalPath path={path}>{children}</LocalPath>
      </span>
    );

  return (
    <span className="pp-folder" data-pp-interactive="" {...dataAttrs}>
      <button type="button" className="pp-folder-button" onClick={open}>
        <span aria-hidden="true">📁</span> {children ?? <code>{path}</code>}
      </button>
      {children != null && <code className="pp-folder-path">{path}</code>}
      {status && (
        <span className={status.ok ? "pp-status-ok" : "pp-status-err"}>{status.text}</span>
      )}
    </span>
  );
}

/** True for hrefs that mean "open this on the host machine". */
export function isLocalPathHref(href: string): boolean {
  return (
    /^(file|folder|path):/i.test(href) ||
    /^[A-Za-z]:[\\/]/.test(href) ||
    (href.startsWith("/") &&
      !href.startsWith("//") &&
      /^\/(Users|home|mnt|opt|srv|var|tmp|etc)\b/.test(href))
  );
}

/** Turn `file:///C:/x`, `folder://C:/x`, `path:C:/x` into a plain path. */
export function hrefToPath(href: string): string {
  let p = href.replace(/^(folder|path):(\/\/)?/i, "").replace(/^file:\/\/\/?/i, "");
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep raw */
  }
  // file:///C:/x -> C:/x ; file://localhost/C:/x -> C:/x
  p = p.replace(/^localhost\//, "");
  return p;
}
