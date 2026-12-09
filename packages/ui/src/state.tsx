/**
 * Session state: one context that holds the transport, the current session,
 * its pages, feedback, and the live-event plumbing. Kept deliberately small
 * (no external state library) so it embeds cleanly anywhere.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type {
  CompiledPage,
  CreateFeedback,
  Feedback,
  LiveEvent,
  ReportRenderError,
  ReviewerMe,
  SessionSummary,
  UpdateFeedback,
  UpdateSession,
} from "@plan-presenter/protocol";
import { TransportError, type Transport } from "./transport.ts";

export interface SessionState {
  transport: Transport;
  connected: boolean;
  session: SessionSummary | null;
  pages: Map<string, CompiledPage>;
  currentPageId: string | null;
  page: CompiledPage | null;
  feedback: Feedback[];
  loading: boolean;
  error: string | null;
  /** Bumped whenever an asset in the session changes; media components re-fetch. */
  assetVersion: number;
  setCurrentPage: (pageId: string) => void;
  updateSession: (patch: UpdateSession) => Promise<SessionSummary>;
  createFeedback: (input: CreateFeedback) => Promise<Feedback>;
  updateFeedback: (id: string, patch: UpdateFeedback) => Promise<Feedback>;
  deleteFeedback: (id: string) => Promise<void>;
  reply: (id: string, body: string) => Promise<Feedback>;
  send: () => Promise<{ batch: number; items: Feedback[] }>;
  /** Clear the "updated since you sent" highlights: the human has read them. */
  markSeen: () => Promise<void>;
  /**
   * The reviewer this browser speaks for: an invite-link reviewer (local
   * host) or the signed-in person (cloud); null for the local owner. Reviewers
   * see everyone's feedback but change only their own unless they moderate;
   * a reviewer without a name is asked for one.
   */
  reviewer: ReviewerMe | null;
  /** May edit, resolve, or delete anyone's items (the local owner, cloud contributors). */
  canModerate: boolean;
  setReviewerName: (name: string) => Promise<void>;
  /** Reviewer marks themselves done; works even with nothing pending. */
  submitReview: () => Promise<void>;
  openPath: (path: string) => Promise<void>;
  /**
   * Report a viewer-side render failure to the host (which forwards it to the
   * agent). Deduplicated per page/block/source/message until the page changes.
   */
  reportError: (input: ReportRenderError) => void;
  refresh: () => Promise<void>;
  /** Most recent failed write, shown prominently until dismissed. */
  notice: string | null;
  dismissNotice: () => void;
}

const Ctx = createContext<SessionState | null>(null);

export function useSession(): SessionState {
  const s = useContext(Ctx);
  if (!s) throw new Error("useSession must be used inside <SessionProvider>");
  return s;
}

export function useSessionOptional(): SessionState | null {
  return useContext(Ctx);
}

export interface SessionProviderProps {
  transport: Transport;
  sessionId: string;
  /** Controlled page selection (e.g. from the URL); uncontrolled if omitted. */
  pageId?: string | null;
  onPageChange?: (pageId: string) => void;
  onError?: (err: unknown) => void;
  children: ReactNode;
}

/**
 * The page cache with `page` in it. An unchanged page (same source hash) keeps
 * the cached object: a new one re-runs the MDX, which remounts every component,
 * so an <Embed> reloads its iframe and flashes. Every (re)connect refetches the
 * current page, so this is the common case.
 */
export function withPage(
  pages: Map<string, CompiledPage>,
  pageId: string,
  page: CompiledPage,
): Map<string, CompiledPage> {
  if (pages.get(pageId)?.hash === page.hash) return pages;
  return new Map(pages).set(pageId, page);
}

export function SessionProvider({
  transport,
  sessionId,
  pageId,
  onPageChange,
  onError,
  children,
}: SessionProviderProps) {
  const [connected, setConnected] = useState(false);
  const [session, setSession] = useState<SessionSummary | null>(null);
  const [pages, setPages] = useState<Map<string, CompiledPage>>(new Map());
  const [feedback, setFeedback] = useState<Feedback[]>([]);
  const [reviewer, setReviewer] = useState<ReviewerMe | null>(null);
  const [uncontrolledPage, setUncontrolledPage] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [assetVersion, setAssetVersion] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const pageIdRef = useRef<string | null>(null);
  // Render errors already sent for the current page content (cleared on page.changed).
  const reportedErrors = useRef(new Set<string>());

  const currentPageId = pageId !== undefined ? pageId : uncontrolledPage;
  // Async loaders read the latest page id without re-subscribing.
  useEffect(() => {
    pageIdRef.current = currentPageId;
  }, [currentPageId]);

  // Callers often pass these inline. Read them through refs so a new identity
  // doesn't rebuild `refresh` and re-run the live-events effect, which would
  // drop and reopen the socket (flashing "Connection lost") on every page switch.
  const onPageChangeRef = useRef(onPageChange);
  const onErrorRef = useRef(onError);
  useLayoutEffect(() => {
    onPageChangeRef.current = onPageChange;
    onErrorRef.current = onError;
  });

  const setCurrentPage = useCallback((id: string) => {
    setUncontrolledPage(id);
    onPageChangeRef.current?.(id);
  }, []);

  const fail = useCallback((err: unknown) => {
    setError(err instanceof Error ? err.message : String(err));
    onErrorRef.current?.(err);
  }, []);

  const loadSession = useCallback(async () => {
    const s = await transport.getSession(sessionId);
    setSession(s);
    // Cheap (null without a token) and keeps a rename visible in every tab.
    setReviewer(await transport.me(sessionId));
    return s;
  }, [transport, sessionId]);

  const loadPage = useCallback(
    async (pid: string) => {
      const p = await transport.getPage(sessionId, pid);
      setPages((prev) => withPage(prev, pid, p));
      return p;
    },
    [transport, sessionId],
  );

  const loadFeedback = useCallback(async () => {
    setFeedback(await transport.listFeedback(sessionId));
  }, [transport, sessionId]);

  const refresh = useCallback(async () => {
    try {
      const s = await loadSession();
      await loadFeedback();
      const ids = s.pageSummaries.map((p) => p.id);
      setPages((prev) => {
        const next = new Map();
        for (const id of ids) if (prev.has(id)) next.set(id, prev.get(id));
        return next;
      });
      const wanted =
        pageIdRef.current && ids.includes(pageIdRef.current) ? pageIdRef.current : (ids[0] ?? null);
      if (wanted) {
        if (wanted !== pageIdRef.current) setCurrentPage(wanted);
        await loadPage(wanted);
      }
      setError(null);
    } catch (err) {
      fail(err);
    } finally {
      setLoading(false);
    }
  }, [loadSession, loadFeedback, loadPage, setCurrentPage, fail]);

  // Initial load. Callers key the provider by session id, so a new session
  // mounts a fresh provider with fresh state.
  useEffect(() => {
    // Network fetch; state is set after the await, not synchronously.
    // oxlint-disable-next-line react/set-state-in-effect
    void refresh();
  }, [refresh]);

  // Load a page when it becomes current and isn't cached.
  useEffect(() => {
    if (
      currentPageId &&
      !pages.has(currentPageId) &&
      session?.pageSummaries.some((p) => p.id === currentPageId)
    ) {
      // Network fetch; state is set after the await, not synchronously.
      // oxlint-disable-next-line react/set-state-in-effect
      loadPage(currentPageId).catch(fail);
    }
  }, [currentPageId, pages, session, loadPage, fail]);

  // Live events.
  useEffect(
    () =>
      transport.onStatus((c) => {
        setConnected(c);
      }),
    [transport],
  );
  useEffect(() => {
    let wasConnected = false;
    const offStatus = transport.onStatus((c) => {
      if (c && wasConnected === false) void refresh(); // catch up after (re)connect
      wasConnected = c;
    });
    const off = transport.subscribe((e: LiveEvent) => {
      if (!("sessionId" in e) || e.sessionId !== sessionId) return;
      switch (e.type) {
        case "session.changed":
          loadSession().then(loadFeedback).catch(fail);
          break;
        case "session.removed":
          setSession(null);
          setError("This session was removed.");
          break;
        case "page.changed":
          for (const k of reportedErrors.current) {
            if (k.startsWith(`${e.pageId}\0`)) reportedErrors.current.delete(k);
          }
          loadSession().catch(fail);
          if (pageIdRef.current === e.pageId) loadPage(e.pageId).catch(fail);
          else
            setPages((prev) => {
              const next = new Map(prev);
              next.delete(e.pageId);
              return next;
            });
          break;
        case "page.removed":
          setPages((prev) => {
            const next = new Map(prev);
            next.delete(e.pageId);
            return next;
          });
          loadSession().catch(fail);
          break;
        case "asset.changed":
          setAssetVersion((v) => v + 1);
          break;
        case "feedback.changed":
        case "feedback.batch":
          loadFeedback().catch(fail);
          loadSession().catch(fail);
          break;
        case "reviewer.submitted":
          loadSession().catch(fail);
          break;
        case "agent.waiting":
          setSession((prev) => (prev ? { ...prev, agentWaiting: e.waiting } : prev));
          break;
      }
    }, sessionId);
    return () => {
      off();
      offStatus();
    };
  }, [transport, sessionId, loadSession, loadFeedback, loadPage, refresh, fail]);

  /** Wrap a write so a failure is impossible to miss and the caller still sees it. */
  const guarded = useCallback(
    <A extends unknown[], R>(what: string, fn: (...args: A) => Promise<R>) =>
      async (...args: A): Promise<R> => {
        try {
          const r = await fn(...args);
          setNotice(null);
          return r;
        } catch (err) {
          setNotice(`${what} was NOT saved: ${describeError(err, transport.mode === "cloud")}`);
          throw err;
        }
      },
    [transport.mode],
  );

  const value = useMemo<SessionState>(
    () => ({
      transport,
      connected,
      session,
      pages,
      currentPageId,
      page: currentPageId ? (pages.get(currentPageId) ?? null) : null,
      feedback,
      loading,
      error,
      assetVersion,
      setCurrentPage,
      notice,
      dismissNotice: () => setNotice(null),
      updateSession: guarded("The session update", async (patch) => {
        const s = await transport.updateSession(sessionId, patch);
        setSession(s);
        return s;
      }),
      createFeedback: guarded("Your feedback", async (input) => {
        const f = await transport.createFeedback(sessionId, input);
        setFeedback((prev) => (prev.some((x) => x.id === f.id) ? prev : [...prev, f]));
        return f;
      }),
      updateFeedback: guarded("The change", async (id, patch) => {
        const f = await transport.updateFeedback(sessionId, id, patch);
        setFeedback((prev) => prev.map((x) => (x.id === id ? f : x)));
        return f;
      }),
      deleteFeedback: guarded("The deletion", async (id) => {
        await transport.deleteFeedback(sessionId, id);
        setFeedback((prev) => prev.filter((x) => x.id !== id));
      }),
      reply: guarded("Your reply", async (id, body) => {
        const f = await transport.reply(sessionId, id, body);
        setFeedback((prev) => prev.map((x) => (x.id === id ? f : x)));
        return f;
      }),
      send: guarded(
        transport.mode === "cloud" ? "Marking you as done" : "Send to agent",
        async () => {
          const r = await transport.send(sessionId);
          await loadFeedback();
          await loadSession();
          return r;
        },
      ),
      markSeen: guarded("Mark as read", async () => {
        setSession(await transport.markSeen(sessionId));
      }),
      reviewer,
      canModerate: reviewer === null || reviewer.moderator,
      setReviewerName: guarded("Your name", async (name) => {
        if (!reviewer) return;
        const r = await transport.renameReviewer(sessionId, reviewer.id, name);
        setReviewer((prev) => (prev ? { ...prev, ...r } : prev));
        await loadFeedback(); // items carry the name too
      }),
      submitReview: guarded("Marking you as done", async () => {
        if (!reviewer) return;
        const r = await transport.submitReview(sessionId, reviewer.id);
        setReviewer((prev) => (prev ? { ...prev, ...r } : prev));
        await loadSession(); // being done also clears their highlights
      }),
      openPath: async (path) => {
        await transport.openPath(sessionId, path);
      },
      reportError: (input) => {
        const key = [input.pageId, input.blockId ?? "", input.source, input.message].join("\0");
        if (reportedErrors.current.has(key)) return;
        reportedErrors.current.add(key);
        transport.reportError(sessionId, input).catch((err) => {
          reportedErrors.current.delete(key);
          console.warn("could not report render error", err);
        });
      },
      refresh,
    }),
    [
      transport,
      connected,
      session,
      pages,
      currentPageId,
      feedback,
      reviewer,
      loading,
      error,
      assetVersion,
      setCurrentPage,
      sessionId,
      loadFeedback,
      loadSession,
      refresh,
      notice,
      guarded,
    ],
  );

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

function describeError(err: unknown, cloud: boolean): string {
  if (err instanceof TransportError) {
    if (err.status === 0)
      return cloud ? "could not reach the server" : "the host cannot be reached";
    return err.message;
  }
  return err instanceof Error ? err.message : String(err);
}
