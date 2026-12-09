/**
 * Transport: everything the UI needs from a host, behind one interface.
 *
 * `HttpTransport` talks to the standalone Bun host over fetch + WebSocket.
 * `CloudTransport` talks to a Cloudflare instance (same REST API, plus
 * passkey sign-in, guest links, groups, members and agent tokens; one socket
 * per open session). An embedder (e.g. t3code) can implement `Transport`
 * over its own RPC and pass it to `<PlanPresenter transport={...} />`.
 */

import type {
  AddedPerson,
  AgentToken,
  AuthStatus,
  Ceremony,
  CloudMe,
  CompiledPage,
  CreateFeedback,
  CreateGroup,
  CreatedAgentToken,
  CreatedGuest,
  EnrollCeremony,
  Feedback,
  Group,
  GroupRole,
  Guest,
  GuestSignedIn,
  LiveEvent,
  Member,
  Passkey,
  Person,
  ReviewerMe,
  ReviewerPublic,
  SessionSummary,
  ReportRenderError,
  SignInLink,
  UpdateFeedback,
  UpdateGroup,
  UpdateSession,
} from "@plan-presenter/protocol";

export interface Transport {
  /** `cloud` turns on groups and sign-in; absent means a local host. */
  readonly mode?: "local" | "cloud";
  /** Present on a cloud instance. */
  readonly cloud?: CloudApi;
  listSessions(): Promise<SessionSummary[]>;
  getSession(id: string): Promise<SessionSummary>;
  updateSession(id: string, patch: UpdateSession): Promise<SessionSummary>;
  getPage(id: string, pageId: string): Promise<CompiledPage>;
  listFeedback(id: string, pageId?: string): Promise<Feedback[]>;
  createFeedback(id: string, input: CreateFeedback): Promise<Feedback>;
  updateFeedback(id: string, feedbackId: string, patch: UpdateFeedback): Promise<Feedback>;
  deleteFeedback(id: string, feedbackId: string): Promise<void>;
  reply(id: string, feedbackId: string, body: string): Promise<Feedback>;
  /** "Send to agent": batch all pending feedback (a reviewer sends only theirs). */
  send(id: string): Promise<{ batch: number; items: Feedback[] }>;
  /** "Mark as read": clear this viewer's "updated since you sent" highlights. */
  markSeen(id: string): Promise<SessionSummary>;
  /**
   * The reviewer this transport speaks for: an invite-link reviewer (local)
   * or the signed-in person (cloud); null on the local owner path.
   */
  me(id: string): Promise<ReviewerMe | null>;
  renameReviewer(id: string, reviewerId: string, name: string): Promise<ReviewerPublic>;
  /** Reviewer says they are done, even with nothing to send; wakes `pp wait`. */
  submitReview(id: string, reviewerId: string): Promise<ReviewerPublic>;
  openPath(id: string, path: string): Promise<{ action: string; path: string }>;
  /** Report a viewer-side render failure; the host forwards it to the agent. */
  reportError(id: string, input: ReportRenderError): Promise<void>;
  /** URL the browser can load session-relative files from (assets, data). */
  fileUrl(id: string, relPath: string): string;
  /**
   * Subscribe to live events, for one session or (local host) all of them.
   * Returns an unsubscribe function.
   */
  subscribe(listener: (event: LiveEvent) => void, sessionId?: string): () => void;
  /** Connection status for the status pill. */
  onStatus(listener: (connected: boolean) => void): () => void;
}

/** WebAuthn JSON passed between the server and `@simplewebauthn/browser`. */
export type WebAuthnJSON = Record<string, unknown>;

/** Sign-in, people, groups, guest links, and agent tokens on a cloud instance. */
export interface CloudApi {
  authStatus(): Promise<AuthStatus>;
  setupOptions(token: string, name: string): Promise<Ceremony>;
  setupVerify(challengeId: string, response: WebAuthnJSON, label?: string): Promise<void>;
  enrollOptions(token: string): Promise<EnrollCeremony>;
  enrollVerify(
    token: string,
    challengeId: string,
    response: WebAuthnJSON,
    label?: string,
  ): Promise<void>;
  signInOptions(): Promise<Ceremony>;
  signInVerify(challengeId: string, response: WebAuthnJSON): Promise<void>;
  signOut(): Promise<void>;
  openGuestLink(token: string): Promise<GuestSignedIn>;
  /** Called whenever a request finds the browser signed out. */
  onSignedOut(listener: () => void): () => void;

  whoami(): Promise<CloudMe>;
  setMyName(name: string): Promise<void>;
  listPasskeys(): Promise<Passkey[]>;
  addPasskeyOptions(): Promise<Ceremony>;
  addPasskey(challengeId: string, response: WebAuthnJSON, label?: string): Promise<Passkey[]>;
  removePasskey(id: string): Promise<void>;

  listPeople(): Promise<Person[]>;
  setAdmin(userId: string, isAdmin: boolean): Promise<void>;
  newSignInLink(userId: string): Promise<SignInLink>;
  listGroups(): Promise<Group[]>;
  createGroup(input: CreateGroup): Promise<void>;
  updateGroup(id: string, patch: UpdateGroup): Promise<void>;
  deleteGroup(id: string): Promise<void>;
  listMembers(groupId: string): Promise<Member[]>;
  addPerson(groupId: string, name: string, role: GroupRole): Promise<AddedPerson>;
  putMember(groupId: string, userId: string, role: GroupRole): Promise<void>;
  removeMember(groupId: string, userId: string): Promise<void>;
  listTokens(groupId: string): Promise<AgentToken[]>;
  createToken(groupId: string, name: string): Promise<CreatedAgentToken>;
  revokeToken(groupId: string, tokenId: string): Promise<void>;
  // ----------------------------------------------------------- sessions
  listSessions(groupId?: string): Promise<SessionSummary[]>;
  deleteSession(sessionId: string): Promise<void>;
  listGuests(sessionId: string): Promise<Guest[]>;
  createGuest(sessionId: string, name: string): Promise<CreatedGuest>;
  revokeGuest(sessionId: string, guestId: string): Promise<void>;
}

/** Health poll cadence while connected, and how long a poll may take. */
const HEARTBEAT_MS = 4_000;
const HEARTBEAT_TIMEOUT_MS = 2_500;

export class TransportError extends Error {
  constructor(
    message: string,
    public status: number,
  ) {
    super(message);
    this.name = "TransportError";
  }
}

/** Shown when a cloud instance finds the browser signed out. */
export const SIGNED_OUT = "You're signed out. Sign in again to continue.";

export interface HttpTransportOptions {
  /** e.g. "" (same origin) or "http://192.168.1.10:27411". */
  baseUrl?: string;
  /**
   * Invite token from a `pp invite` link (`?reviewer=<token>`). Sent as
   * `X-PP-Reviewer` on every request so the host stamps feedback with the
   * reviewer and limits edits to their own items.
   */
  reviewerToken?: string;
}

interface Socket {
  ws: WebSocket | null;
  retry: number;
  listeners: Set<(e: LiveEvent) => void>;
  timer: ReturnType<typeof setTimeout> | null;
}

export class HttpTransport implements Transport {
  readonly mode: "local" | "cloud" = "local";
  /** Local hosts poll /api/health to detect a hung process; cloud relies on the edge socket. */
  protected readonly useHeartbeat: boolean = true;
  protected base: string;
  private reviewerToken: string | undefined;
  private sockets = new Map<string, Socket>();
  private statusListeners = new Set<(c: boolean) => void>();
  private connected = false;
  private closed = false;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private onVisible = () => {
    if (document.visibilityState === "visible") void this.checkHealth();
  };

  constructor(opts: HttpTransportOptions = {}) {
    this.base = (opts.baseUrl ?? "").replace(/\/$/, "");
    this.reviewerToken = opts.reviewerToken || undefined;
  }

  protected async req<T>(path: string, init?: RequestInit): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.base}${path}`, {
        ...init,
        headers: {
          "content-type": "application/json",
          ...(this.reviewerToken && { "x-pp-reviewer": this.reviewerToken }),
          ...init?.headers,
        },
      });
    } catch (err) {
      // Network-level failure (host down, DNS, CORS): status 0 so callers can
      // tell "unreachable" apart from an application error.
      this.setConnected(false);
      const unreachable =
        this.mode === "cloud" ? "could not reach the server" : "the host cannot be reached";
      throw new TransportError(`${unreachable} (${(err as Error).message})`, 0);
    }
    if (res.status === 401) {
      this.signedOut(path);
      throw new TransportError(SIGNED_OUT, 401);
    }
    if (!res.ok) {
      let msg = `${res.status} ${res.statusText}`;
      try {
        const body = (await res.json()) as { error?: string };
        if (body.error) msg = body.error;
      } catch {
        /* ignore */
      }
      throw new TransportError(msg, res.status);
    }
    return (await res.json()) as T;
  }

  /** A request found the browser signed out (cloud: show the sign-in screen). */
  protected signedOut(_path: string): void {}

  listSessions() {
    return this.req<SessionSummary[]>("/api/sessions");
  }
  getSession(id: string) {
    return this.req<SessionSummary>(`/api/sessions/${enc(id)}`);
  }
  updateSession(id: string, patch: UpdateSession) {
    return this.req<SessionSummary>(`/api/sessions/${enc(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }
  getPage(id: string, pageId: string) {
    return this.req<CompiledPage>(`/api/sessions/${enc(id)}/pages/${enc(pageId)}`);
  }
  listFeedback(id: string, pageId?: string) {
    const q = pageId ? `?pageId=${enc(pageId)}` : "";
    return this.req<Feedback[]>(`/api/sessions/${enc(id)}/feedback${q}`);
  }
  createFeedback(id: string, input: CreateFeedback) {
    return this.req<Feedback>(`/api/sessions/${enc(id)}/feedback`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }
  updateFeedback(id: string, feedbackId: string, patch: UpdateFeedback) {
    return this.req<Feedback>(`/api/sessions/${enc(id)}/feedback/${enc(feedbackId)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
    });
  }
  async deleteFeedback(id: string, feedbackId: string) {
    await this.req(`/api/sessions/${enc(id)}/feedback/${enc(feedbackId)}`, { method: "DELETE" });
  }
  reply(id: string, feedbackId: string, body: string) {
    return this.req<Feedback>(`/api/sessions/${enc(id)}/feedback/${enc(feedbackId)}/replies`, {
      method: "POST",
      body: JSON.stringify({ author: "human", body }),
    });
  }
  send(id: string) {
    return this.req<{ batch: number; items: Feedback[] }>(`/api/sessions/${enc(id)}/send`, {
      method: "POST",
    });
  }
  markSeen(id: string) {
    return this.req<SessionSummary>(`/api/sessions/${enc(id)}/seen`, { method: "POST" });
  }
  async me(id: string): Promise<ReviewerMe | null> {
    if (!this.reviewerToken) return null;
    return this.req<ReviewerMe>(`/api/sessions/${enc(id)}/reviewers/me`);
  }
  renameReviewer(id: string, reviewerId: string, name: string) {
    return this.req<ReviewerPublic>(`/api/sessions/${enc(id)}/reviewers/${enc(reviewerId)}`, {
      method: "PATCH",
      body: JSON.stringify({ name }),
    });
  }
  submitReview(id: string, reviewerId: string) {
    return this.req<ReviewerPublic>(
      `/api/sessions/${enc(id)}/reviewers/${enc(reviewerId)}/submit`,
      { method: "POST" },
    );
  }
  openPath(id: string, path: string) {
    return this.req<{ action: string; path: string }>("/api/open", {
      method: "POST",
      body: JSON.stringify({ sessionId: id, path }),
    });
  }
  async reportError(id: string, input: ReportRenderError) {
    await this.req(`/api/sessions/${enc(id)}/errors`, {
      method: "POST",
      body: JSON.stringify(input),
    });
  }
  fileUrl(id: string, relPath: string) {
    const clean = relPath.replace(/^\.?\//, "");
    return `${this.base}/api/sessions/${enc(id)}/files/${clean.split("/").map(enc).join("/")}`;
  }

  /**
   * The socket path for a subscription, or null for none. The local host has
   * one socket carrying every session's events.
   */
  protected socketPath(_sessionId: string | undefined): string | null {
    return "/ws";
  }

  subscribe(listener: (e: LiveEvent) => void, sessionId?: string) {
    const path = this.socketPath(sessionId);
    if (path === null) return () => {};
    let s = this.sockets.get(path);
    if (!s) {
      s = { ws: null, retry: 500, listeners: new Set(), timer: null };
      this.sockets.set(path, s);
    }
    s.listeners.add(listener);
    this.ensureSocket(path);
    return () => {
      const cur = this.sockets.get(path);
      if (!cur) return;
      cur.listeners.delete(listener);
      if (cur.listeners.size === 0) {
        this.sockets.delete(path);
        if (cur.timer) clearTimeout(cur.timer);
        cur.ws?.close();
      }
    };
  }

  onStatus(listener: (c: boolean) => void) {
    this.statusListeners.add(listener);
    listener(this.connected);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  close() {
    this.closed = true;
    for (const s of this.sockets.values()) s.ws?.close();
  }

  private setConnected(c: boolean) {
    if (this.connected === c) return;
    this.connected = c;
    for (const l of this.statusListeners) l(c);
  }

  /**
   * A crashed host closes the socket at once, but a hung one does not. Poll
   * /api/health while connected so "dead backend" shows within a few seconds;
   * a failed check drops the sockets, which triggers the reconnect loop.
   */
  private startHeartbeat() {
    if (!this.useHeartbeat || this.heartbeat) return;
    this.heartbeat = setInterval(() => void this.checkHealth(), HEARTBEAT_MS);
    document.addEventListener("visibilitychange", this.onVisible);
  }

  private stopHeartbeat() {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    document.removeEventListener("visibilitychange", this.onVisible);
  }

  async checkHealth(): Promise<boolean> {
    try {
      const res = await fetch(`${this.base}/api/health`, {
        signal: AbortSignal.timeout(HEARTBEAT_TIMEOUT_MS),
        cache: "no-store",
      });
      if (!res.ok) throw new Error(String(res.status));
      return true;
    } catch {
      this.setConnected(false);
      for (const s of this.sockets.values()) s.ws?.close();
      return false;
    }
  }

  private ensureSocket(path: string) {
    const s = this.sockets.get(path);
    if (!s || s.ws || this.closed) return;
    const wsBase = this.base
      ? this.base.replace(/^http/, "ws")
      : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}`;
    const ws = new WebSocket(`${wsBase}${path}`);
    s.ws = ws;
    ws.onopen = () => {
      s.retry = 500;
      this.setConnected(true);
      this.startHeartbeat();
    };
    ws.onmessage = (ev) => {
      try {
        const event = JSON.parse(String(ev.data)) as LiveEvent;
        for (const l of s.listeners) l(event);
      } catch {
        /* ignore malformed */
      }
    };
    ws.onclose = () => {
      s.ws = null;
      const anyOpen = [...this.sockets.values()].some((x) => x.ws?.readyState === WebSocket.OPEN);
      if (!anyOpen) {
        this.stopHeartbeat();
        this.setConnected(false);
      }
      // Unsubscribed (or closed for good): no reconnect.
      if (this.closed || this.sockets.get(path) !== s) return;
      const delay = s.retry;
      s.retry = Math.min(s.retry * 2, 4_000);
      s.timer = setTimeout(() => {
        s.timer = null;
        this.ensureSocket(path);
      }, delay);
    };
    ws.onerror = () => ws.close();
  }
}

/**
 * A Cloudflare instance. Same session API; the browser signs in with a
 * passkey or a guest link, and the session cookie rides along on same-origin
 * requests and sockets, so there are no invite tokens. Live events come per
 * session.
 */
export class CloudTransport extends HttpTransport implements CloudApi {
  override readonly mode = "cloud" as const;
  protected override readonly useHeartbeat = false;
  readonly cloud: CloudApi = this;
  private signedOutListeners = new Set<() => void>();

  constructor(opts: Omit<HttpTransportOptions, "reviewerToken"> = {}) {
    super(opts);
  }

  protected override socketPath(sessionId: string | undefined): string | null {
    return sessionId ? `/ws?session=${enc(sessionId)}` : null;
  }

  protected override signedOut(path: string): void {
    // The sign-in calls answer 401 for a bad passkey; that is not "signed out".
    if (path.startsWith("/api/auth/")) return;
    for (const l of this.signedOutListeners) l();
  }

  onSignedOut(listener: () => void) {
    this.signedOutListeners.add(listener);
    return () => void this.signedOutListeners.delete(listener);
  }

  override async me(id: string): Promise<ReviewerMe | null> {
    return this.req<ReviewerMe>(`/api/sessions/${enc(id)}/reviewers/me`);
  }

  /** Your name is yours, across sessions: it lives on your account (or guest link). */
  override async renameReviewer(id: string, _reviewerId: string, name: string) {
    await this.setMyName(name);
    const me = await this.me(id);
    if (!me) throw new TransportError("not signed in", 401);
    return me;
  }

  private post<T>(path: string, body: unknown = {}) {
    return this.req<T>(path, { method: "POST", body: JSON.stringify(body) });
  }

  // ------------------------------------------------------------ sign-in
  authStatus() {
    return this.req<AuthStatus>("/api/auth/status");
  }
  setupOptions(token: string, name: string) {
    return this.post<Ceremony>("/api/auth/setup/options", { token, name });
  }
  async setupVerify(challengeId: string, response: WebAuthnJSON, label?: string) {
    await this.post("/api/auth/setup/verify", { challengeId, response, label });
  }
  enrollOptions(token: string) {
    return this.post<EnrollCeremony>("/api/auth/enroll/options", { token });
  }
  async enrollVerify(token: string, challengeId: string, response: WebAuthnJSON, label?: string) {
    await this.post("/api/auth/enroll/verify", { token, challengeId, response, label });
  }
  signInOptions() {
    return this.post<Ceremony>("/api/auth/sign-in/options");
  }
  async signInVerify(challengeId: string, response: WebAuthnJSON) {
    await this.post("/api/auth/sign-in/verify", { challengeId, response });
  }
  async signOut() {
    await this.post("/api/auth/sign-out");
  }
  openGuestLink(token: string) {
    return this.post<GuestSignedIn>("/api/auth/guest", { token });
  }

  // ----------------------------------------------------------------- me
  whoami() {
    return this.req<CloudMe>("/api/me");
  }
  async setMyName(name: string) {
    await this.req("/api/me", { method: "PATCH", body: JSON.stringify({ name }) });
  }
  listPasskeys() {
    return this.req<Passkey[]>("/api/me/passkeys");
  }
  addPasskeyOptions() {
    return this.post<Ceremony>("/api/me/passkeys/options");
  }
  addPasskey(challengeId: string, response: WebAuthnJSON, label?: string) {
    return this.post<Passkey[]>("/api/me/passkeys", { challengeId, response, label });
  }
  async removePasskey(id: string) {
    await this.req(`/api/me/passkeys/${enc(id)}`, { method: "DELETE" });
  }

  // ------------------------------------------------------------- people
  listPeople() {
    return this.req<Person[]>("/api/people");
  }
  async setAdmin(userId: string, isAdmin: boolean) {
    await this.req(`/api/people/${enc(userId)}`, {
      method: "PATCH",
      body: JSON.stringify({ isAdmin }),
    });
  }
  newSignInLink(userId: string) {
    return this.post<SignInLink>(`/api/people/${enc(userId)}/sign-in-links`);
  }

  // ------------------------------------------------------------- groups
  listGroups() {
    return this.req<Group[]>("/api/groups");
  }
  async createGroup(input: CreateGroup) {
    await this.post("/api/groups", input);
  }
  async updateGroup(id: string, patch: UpdateGroup) {
    await this.req(`/api/groups/${enc(id)}`, { method: "PATCH", body: JSON.stringify(patch) });
  }
  async deleteGroup(id: string) {
    await this.req(`/api/groups/${enc(id)}`, { method: "DELETE" });
  }
  listMembers(groupId: string) {
    return this.req<Member[]>(`/api/groups/${enc(groupId)}/members`);
  }
  addPerson(groupId: string, name: string, role: GroupRole) {
    return this.post<AddedPerson>(`/api/groups/${enc(groupId)}/members`, { name, role });
  }
  async putMember(groupId: string, userId: string, role: GroupRole) {
    await this.req(`/api/groups/${enc(groupId)}/members/${enc(userId)}`, {
      method: "PUT",
      body: JSON.stringify({ role }),
    });
  }
  async removeMember(groupId: string, userId: string) {
    await this.req(`/api/groups/${enc(groupId)}/members/${enc(userId)}`, { method: "DELETE" });
  }
  listTokens(groupId: string) {
    return this.req<AgentToken[]>(`/api/groups/${enc(groupId)}/tokens`);
  }
  createToken(groupId: string, name: string) {
    return this.post<CreatedAgentToken>(`/api/groups/${enc(groupId)}/tokens`, { name });
  }
  async revokeToken(groupId: string, tokenId: string) {
    await this.req(`/api/groups/${enc(groupId)}/tokens/${enc(tokenId)}`, { method: "DELETE" });
  }

  // ----------------------------------------------------------- sessions
  override listSessions(groupId?: string) {
    return this.req<SessionSummary[]>(`/api/sessions${groupId ? `?group=${enc(groupId)}` : ""}`);
  }
  async deleteSession(sessionId: string) {
    await this.req(`/api/sessions/${enc(sessionId)}`, { method: "DELETE" });
  }
  listGuests(sessionId: string) {
    return this.req<Guest[]>(`/api/sessions/${enc(sessionId)}/guests`);
  }
  createGuest(sessionId: string, name: string) {
    return this.post<CreatedGuest>(`/api/sessions/${enc(sessionId)}/guests`, { name });
  }
  async revokeGuest(sessionId: string, guestId: string) {
    await this.req(`/api/sessions/${enc(sessionId)}/guests/${enc(guestId)}`, {
      method: "DELETE",
    });
  }
}

function enc(s: string): string {
  return encodeURIComponent(s);
}
