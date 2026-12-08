import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Health } from "@plan-presenter/protocol";
import { App } from "./App.tsx";
import { CloudTransport, HttpTransport, SIGNED_OUT, type Transport } from "./transport.ts";
import "./styles.css";

// `?host=http://other-machine:27411` points the UI at a remote host.
// `?reviewer=<token>` is an invite link from `pp invite`: feedback left in
// this tab is attributed to that reviewer.
const params = new URLSearchParams(location.search);
const baseUrl = params.get("host") ?? "";
const root = createRoot(document.getElementById("root")!);

/** Ask the host what it is: a local Bun host, or a cloud instance. */
async function connect(): Promise<Transport> {
  const res = await fetch(`${baseUrl}/api/health`, { cache: "no-store", redirect: "manual" });
  if (res.type === "opaqueredirect") throw new Error(SIGNED_OUT);
  if (!res.ok) throw new Error(`the host answered ${res.status} ${res.statusText}`);
  const health = Health.parse(await res.json());
  return health.mode === "cloud"
    ? new CloudTransport({ baseUrl })
    : new HttpTransport({ baseUrl, reviewerToken: params.get("reviewer") ?? undefined });
}

connect().then(
  (transport) =>
    root.render(
      <StrictMode>
        <App transport={transport} />
      </StrictMode>,
    ),
  (err: Error) =>
    root.render(
      <div className="pp-shell">
        <main className="pp-main pp-list">
          <div className="pp-banner pp-banner-err">
            Could not reach the plan-presenter host: {err.message}
          </div>
        </main>
      </div>,
    ),
);
