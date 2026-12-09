/**
 * Home on a cloud instance for a signed-in person: their groups, and those
 * groups' sessions.
 * Admins also create groups here. The list refreshes every few seconds and
 * whenever the tab comes back into view (sessions have no instance-wide socket).
 */

import { useCallback, useEffect, useState } from "react";
import type { CloudMe, Group, SessionSummary } from "@plan-presenter/protocol";
import type { CloudApi } from "../../transport.ts";
import { SessionCard } from "../SessionCard.tsx";
import { ActionButton, Chips, ErrorLine, LinkButton, TextInput, useAction } from "./controls.tsx";

const REFRESH_MS = 15_000;

export function CloudHome({
  cloud,
  me,
  group,
  onGroup,
  onManage,
  onOpen,
  onAccount,
}: {
  cloud: CloudApi;
  me: Extract<CloudMe, { kind: "user" }>;
  /** Selected group filter (null: all). */
  group: string | null;
  onGroup: (id: string | null) => void;
  onManage: (id: string) => void;
  onOpen: (sessionId: string) => void;
  onAccount: () => void;
}) {
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const [g, s] = await Promise.all([
        cloud.listGroups(),
        cloud.listSessions(group ?? undefined),
      ]);
      setGroups(g);
      setSessions(s);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [cloud, group]);

  useEffect(() => {
    // Network fetch; state is set after the await, not synchronously.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    const onVisible = () => document.visibilityState === "visible" && void load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  const groupName = (id?: string) => groups?.find((g) => g.id === id)?.name ?? id;
  const selected = groups?.find((g) => g.id === group) ?? null;
  const canAuthor =
    me.isAdmin ||
    (selected
      ? selected.role === "admin" || selected.role === "contributor"
      : (groups?.some((g) => g.role === "admin" || g.role === "contributor") ?? false));

  return (
    <div className="pp-shell">
      <header className="pp-header">
        <h1 className="pp-title">plan-presenter</h1>
        <span className="pp-spacer" />
        <span className="pp-row pp-small">
          <span className="pp-muted">Signed in as</span> {me.name}
          {me.isAdmin && <span className="pp-tag">admin</span>}
          <LinkButton onPress={onAccount}>Account</LinkButton>
        </span>
      </header>
      <main className="pp-main pp-list">
        {error && <div className="pp-banner pp-banner-err">{error}</div>}
        {groups && groups.length === 0 && (
          <div className="pp-empty">You are not in any group yet. Ask an admin to add you.</div>
        )}
        {groups && groups.length > 0 && (
          <div className="pp-row pp-wrap">
            <Chips
              label="Group"
              value={group ?? "*"}
              onChange={(v) => onGroup(v === "*" ? null : v)}
              options={[
                { id: "*", label: "All groups" },
                ...groups.map((g) => ({ id: g.id, label: g.name })),
              ]}
            />
            <span className="pp-spacer" />
            {selected && (
              <LinkButton onPress={() => onManage(selected.id)}>
                {selected.role === "admin" || selected.role === "contributor"
                  ? "Members and agent tokens"
                  : "Members"}
              </LinkButton>
            )}
          </div>
        )}
        {selected?.description && <p className="pp-muted">{selected.description}</p>}
        {sessions?.length === 0 && groups && groups.length > 0 && (
          <div className="pp-empty">
            {canAuthor ? (
              <>
                No sessions yet. An agent with this group's token creates one with{" "}
                <code>pp new --remote &lt;name&gt; "Title"</code>.
              </>
            ) : (
              "No sessions yet."
            )}
          </div>
        )}
        {sessions?.map((s) => (
          <SessionCard
            key={s.id}
            session={s}
            cloud
            group={group ? undefined : groupName(s.group)}
            onOpen={onOpen}
          />
        ))}
        {me.isAdmin && <NewGroup cloud={cloud} onCreated={onManage} />}
      </main>
    </div>
  );
}

function NewGroup({ cloud, onCreated }: { cloud: CloudApi; onCreated: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  const [id, setId] = useState("");
  const [name, setName] = useState("");
  const action = useAction();
  if (!open)
    return (
      <div>
        <LinkButton onPress={() => setOpen(true)}>New group</LinkButton>
      </div>
    );
  const create = () =>
    action.run(async () => {
      await cloud.createGroup({ id, name: name.trim(), description: "" });
      onCreated(id);
    });
  return (
    <section className="pp-card">
      <h2 className="pp-section-title">New group</h2>
      <div className="pp-row pp-wrap">
        <TextInput
          label="Name"
          value={name}
          autoFocus
          onChange={(v) => {
            setName(v);
            setId(slug(v));
          }}
        />
        <TextInput
          label="Id (in URLs)"
          value={id}
          onChange={(v) => setId(slug(v))}
          onSubmit={create}
        />
      </div>
      <div className="pp-row">
        <ActionButton primary disabled={action.busy || !id || !name.trim()} onPress={create}>
          Create group
        </ActionButton>
        <LinkButton onPress={() => setOpen(false)}>Cancel</LinkButton>
      </div>
      <ErrorLine error={action.error} />
    </section>
  );
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[-_]+/, "")
    .slice(0, 64);
}
