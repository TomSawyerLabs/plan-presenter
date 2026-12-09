/**
 * Standalone app: hash routing over the session list and session view.
 *   #/                 sessions (cloud: every group you are in)
 *   #/s/<id>           session (first page)
 *   #/s/<id>/<pageId>  session at page
 *   #/g/<groupId>      cloud: that group's sessions
 *   #/g/<groupId>/manage  cloud: its members and agent tokens
 *   #/account          cloud: your name and passkeys
 *   #/enroll/<token>   cloud: a sign-in link (create a passkey)
 *   #/guest/<token>    cloud: a guest link (opens its one session)
 *
 * On a cloud instance everything but the two links waits for sign-in.
 */

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { CloudHome } from "./components/cloud/CloudHome.tsx";
import { GroupView } from "./components/cloud/GroupView.tsx";
import { SessionControls } from "./components/cloud/SessionControls.tsx";
import { Account, AuthGate, Enroll, GuestLink } from "./components/cloud/SignIn.tsx";
import { SessionList } from "./components/SessionList.tsx";
import { SessionView } from "./components/SessionView.tsx";
import { SessionProvider } from "./state.tsx";
import type { Transport } from "./transport.ts";

type Route =
  | { kind: "home"; group: string | null }
  | { kind: "account" }
  | { kind: "enroll"; token: string }
  | { kind: "guest"; token: string }
  | { kind: "manage"; group: string }
  | { kind: "session"; sessionId: string; pageId: string | null };

function parseHash(): Route {
  const dec = (s: string | undefined) => (s ? decodeURIComponent(s) : null);
  const link = /^#\/(enroll|guest)\/([^/]+)/.exec(location.hash);
  if (link?.[2]) return { kind: link[1] as "enroll" | "guest", token: dec(link[2])! };
  if (location.hash.startsWith("#/account")) return { kind: "account" };
  const s = /^#\/s\/([^/]+)(?:\/([^/]+))?/.exec(location.hash);
  if (s?.[1]) return { kind: "session", sessionId: dec(s[1])!, pageId: dec(s[2]) };
  const g = /^#\/g\/([^/]+)(\/manage)?/.exec(location.hash);
  if (g?.[1])
    return g[2] ? { kind: "manage", group: dec(g[1])! } : { kind: "home", group: dec(g[1]) };
  return { kind: "home", group: null };
}

export function App({ transport }: { transport: Transport }) {
  const [route, setRoute] = useState<Route>(parseHash);
  // Remember the group filter when diving into a session so Back restores it.
  const [lastGroup, setLastGroup] = useState<string | null>(() => {
    const initial = parseHash();
    return initial.kind === "home" || initial.kind === "manage" ? initial.group : null;
  });

  useEffect(() => {
    const onHash = () => {
      const next = parseHash();
      setRoute(next);
      if (next.kind === "home" || next.kind === "manage") setLastGroup(next.group);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const go = useCallback((hash: string) => {
    location.hash = hash;
  }, []);
  const openSession = (id: string, pageId?: string | null) =>
    go(`#/s/${encodeURIComponent(id)}${pageId ? `/${encodeURIComponent(pageId)}` : ""}`);
  const home = (group: string | null) => go(group ? `#/g/${encodeURIComponent(group)}` : "#/");

  const session = (
    sessionId: string,
    pageId: string | null,
    opts: { extra?: ReactNode; onBack?: () => void; showReviewerPill?: boolean } = {},
  ) => (
    <SessionProvider
      key={sessionId}
      transport={transport}
      sessionId={sessionId}
      pageId={pageId}
      onPageChange={(pid) => openSession(sessionId, pid)}
    >
      <SessionView
        onBack={opts.onBack}
        headerExtra={opts.extra}
        showReviewerPill={opts.showReviewerPill}
      />
    </SessionProvider>
  );

  const cloud = transport.cloud;
  if (!cloud) {
    if (route.kind === "session")
      return session(route.sessionId, route.pageId, { onBack: () => home(null) });
    return <SessionList transport={transport} onOpen={(id) => openSession(id)} />;
  }

  if (route.kind === "enroll") return <Enroll cloud={cloud} token={route.token} />;
  if (route.kind === "guest") return <GuestLink cloud={cloud} token={route.token} />;

  return (
    <AuthGate cloud={cloud}>
      {(me, refreshMe) => {
        // A guest sees their one session and nothing else.
        if (me.kind === "guest") {
          if (route.kind !== "session" || route.sessionId !== me.sessionId)
            return session(me.sessionId, null);
          return session(route.sessionId, route.pageId);
        }
        if (me.kind !== "user")
          return <div className="pp-empty">Agent tokens have no web view.</div>;
        if (route.kind === "session")
          return session(route.sessionId, route.pageId, {
            onBack: () => home(lastGroup),
            showReviewerPill: false,
            extra: (
              <SessionControls
                cloud={cloud}
                me={me}
                sessionId={route.sessionId}
                onAccount={() => go("#/account")}
                onDeleted={() => home(lastGroup)}
              />
            ),
          });
        if (route.kind === "account")
          return (
            <Account cloud={cloud} me={me} onBack={() => home(lastGroup)} onRenamed={refreshMe} />
          );
        if (route.kind === "manage")
          return (
            <GroupView
              cloud={cloud}
              me={me}
              groupId={route.group}
              onBack={() => home(route.group)}
            />
          );
        return (
          <CloudHome
            cloud={cloud}
            me={me}
            group={route.group}
            onGroup={home}
            onManage={(g) => go(`#/g/${encodeURIComponent(g)}/manage`)}
            onOpen={(id) => openSession(id)}
            onAccount={() => go("#/account")}
          />
        );
      }}
    </AuthGate>
  );
}
