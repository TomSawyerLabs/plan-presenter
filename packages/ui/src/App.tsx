/**
 * Standalone app: hash routing over the session list and session view.
 *   #/                 sessions (cloud: every group you are in)
 *   #/s/<id>           session (first page)
 *   #/s/<id>/<pageId>  session at page
 *   #/g/<groupId>      cloud: that group's sessions
 *   #/g/<groupId>/manage  cloud: its members and agent tokens
 */

import { useCallback, useEffect, useState } from "react";
import { CloudHome } from "./components/cloud/CloudHome.tsx";
import { GroupView } from "./components/cloud/GroupView.tsx";
import { SessionList } from "./components/SessionList.tsx";
import { SessionView } from "./components/SessionView.tsx";
import { SessionProvider } from "./state.tsx";
import type { Transport } from "./transport.ts";

type Route =
  | { kind: "home"; group: string | null }
  | { kind: "manage"; group: string }
  | { kind: "session"; sessionId: string; pageId: string | null };

function parseHash(): Route {
  const dec = (s: string | undefined) => (s ? decodeURIComponent(s) : null);
  const s = /^#\/s\/([^/]+)(?:\/([^/]+))?/.exec(location.hash);
  if (s?.[1]) return { kind: "session", sessionId: dec(s[1])!, pageId: dec(s[2]) };
  const g = /^#\/g\/([^/]+)(\/manage)?/.exec(location.hash);
  if (g?.[1])
    return g[2] ? { kind: "manage", group: dec(g[1])! } : { kind: "home", group: dec(g[1]) };
  return { kind: "home", group: null };
}

export function App({ transport }: { transport: Transport }) {
  const [route, setRoute] = useState<Route>(parseHash);

  useEffect(() => {
    const onHash = () => setRoute(parseHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const go = useCallback((hash: string) => {
    location.hash = hash;
  }, []);
  const openSession = (id: string, pageId?: string | null) =>
    go(`#/s/${encodeURIComponent(id)}${pageId ? `/${encodeURIComponent(pageId)}` : ""}`);
  const home = (group: string | null) => go(group ? `#/g/${encodeURIComponent(group)}` : "#/");

  if (route.kind === "session")
    return (
      <SessionProvider
        key={route.sessionId}
        transport={transport}
        sessionId={route.sessionId}
        pageId={route.pageId}
        onPageChange={(pid) => openSession(route.sessionId, pid)}
      >
        <SessionView onBack={() => home(null)} />
      </SessionProvider>
    );

  const cloud = transport.cloud;
  if (!cloud) return <SessionList transport={transport} onOpen={(id) => openSession(id)} />;

  if (route.kind === "manage")
    return <GroupView cloud={cloud} groupId={route.group} onBack={() => home(route.group)} />;

  return (
    <CloudHome
      cloud={cloud}
      group={route.group}
      onGroup={home}
      onManage={(g) => go(`#/g/${encodeURIComponent(g)}/manage`)}
      onOpen={(id) => openSession(id)}
    />
  );
}
