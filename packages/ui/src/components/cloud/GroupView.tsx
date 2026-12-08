/**
 * One group on a cloud instance: its members and agent tokens.
 *
 * Everyone in the group sees the member list. Contributors add and remove
 * reviewers, hand out their sign-in links, and mint agent tokens; admins also
 * manage contributors, admins, and the group itself.
 */

import { useCallback, useEffect, useState } from "react";
import type {
  AgentToken,
  CloudMe,
  CreatedAgentToken,
  Group,
  GroupRole,
  Member,
  Person,
  SignInLink,
} from "@plan-presenter/protocol";
import type { CloudApi } from "../../transport.ts";
import {
  ActionButton,
  Chips,
  ConfirmButton,
  CopyButton,
  ErrorLine,
  LinkButton,
  TextInput,
  useAction,
} from "./controls.tsx";

export function GroupView({
  cloud,
  me,
  groupId,
  onBack,
}: {
  cloud: CloudApi;
  me: Extract<CloudMe, { kind: "user" }>;
  groupId: string;
  onBack: () => void;
}) {
  const [group, setGroup] = useState<Group | null>(null);
  const [members, setMembers] = useState<Member[] | null>(null);
  const [tokens, setTokens] = useState<AgentToken[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const g = (await cloud.listGroups()).find((x) => x.id === groupId) ?? null;
      setGroup(g);
      if (!g) return setError(`There is no group "${groupId}" you can see.`);
      setMembers(await cloud.listMembers(groupId));
      if (g.role !== "reviewer") setTokens(await cloud.listTokens(groupId));
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [cloud, groupId]);

  useEffect(() => {
    // Network fetch; state is set after the await, not synchronously.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
  }, [load]);

  const isAdmin = group?.role === "admin";
  const manages = isAdmin || group?.role === "contributor";

  return (
    <div className="pp-shell">
      <header className="pp-header">
        <LinkButton onPress={onBack}>← Sessions</LinkButton>
        <h1 className="pp-title">{group?.name ?? groupId}</h1>
        {group && <span className="pp-tag">your role: {group.role}</span>}
      </header>
      <main className="pp-main pp-list">
        {error && <div className="pp-banner pp-banner-err">{error}</div>}
        {group && isAdmin && (
          <GroupDetails cloud={cloud} group={group} onChanged={load} onDeleted={onBack} />
        )}
        {members && (
          <Members
            cloud={cloud}
            me={me}
            groupId={groupId}
            members={members}
            isAdmin={isAdmin}
            manages={manages}
            onChanged={load}
          />
        )}
        {manages && tokens && (
          <Tokens cloud={cloud} groupId={groupId} tokens={tokens} onChanged={load} />
        )}
      </main>
    </div>
  );
}

function GroupDetails({
  cloud,
  group,
  onChanged,
  onDeleted,
}: {
  cloud: CloudApi;
  group: Group;
  onChanged: () => void;
  onDeleted: () => void;
}) {
  const [name, setName] = useState(group.name);
  const [description, setDescription] = useState(group.description);
  const action = useAction();
  const dirty = name.trim() !== group.name || description !== group.description;
  return (
    <section className="pp-card">
      <h2 className="pp-section-title">Group</h2>
      <div className="pp-row pp-wrap">
        <TextInput label="Name" value={name} onChange={setName} maxLength={120} />
        <TextInput label="Description" value={description} onChange={setDescription} wide />
      </div>
      <div className="pp-row">
        <ActionButton
          primary
          disabled={!dirty || action.busy || !name.trim()}
          onPress={() =>
            action.run(async () => {
              await cloud.updateGroup(group.id, { name: name.trim(), description });
              onChanged();
            })
          }
        >
          Save
        </ActionButton>
        <span className="pp-spacer" />
        <ConfirmButton
          confirm={
            group.sessionCount > 0
              ? `Delete it? It still has ${group.sessionCount} session(s); delete those first.`
              : "Delete this group?"
          }
          onConfirm={() =>
            action.run(async () => {
              await cloud.deleteGroup(group.id);
              onDeleted();
            })
          }
        >
          Delete group
        </ConfirmButton>
      </div>
      <ErrorLine error={action.error} />
    </section>
  );
}

function Members({
  cloud,
  me,
  groupId,
  members,
  isAdmin,
  manages,
  onChanged,
}: {
  cloud: CloudApi;
  me: Extract<CloudMe, { kind: "user" }>;
  groupId: string;
  members: Member[];
  isAdmin: boolean;
  manages: boolean;
  onChanged: () => void;
}) {
  const [people, setPeople] = useState<Person[] | null>(null);
  const [peopleError, setPeopleError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [role, setRole] = useState<GroupRole>("reviewer");
  const [link, setLink] = useState<{ name: string; link: SignInLink } | null>(null);
  const [addExisting, setAddExisting] = useState(false);
  const action = useAction();

  const loadPeople = useCallback(async () => {
    if (!manages) return;
    try {
      setPeople(await cloud.listPeople());
    } catch (err) {
      setPeopleError(err instanceof Error ? err.message : String(err));
    }
  }, [cloud, manages]);
  useEffect(() => {
    // Network fetch; state is set after the await, not synchronously.
    // oxlint-disable-next-line react/set-state-in-effect
    void loadPeople();
  }, [loadPeople]);

  const changed = async () => {
    onChanged();
    await loadPeople();
  };
  const add = () =>
    action.run(async () => {
      const added = await cloud.addPerson(groupId, name.trim(), role);
      setLink({ name: added.member.name, link: added.link });
      setName("");
      await changed();
    });
  const adminIds = new Set(people?.filter((p) => p.isAdmin).map((p) => p.id));
  const memberIds = new Set(members.map((m) => m.userId));
  const others = people?.filter((p) => !memberIds.has(p.id)) ?? [];
  // Contributors manage reviewers; only admins touch contributors.
  const mayEdit = (m: Member) => isAdmin || (manages && m.role === "reviewer");

  return (
    <section className="pp-card">
      <h2 className="pp-section-title">Members</h2>
      {members.length === 0 && <p className="pp-muted">Nobody yet.</p>}
      <ul className="pp-plain-list">
        {members.map((m) => (
          <li key={m.userId} className="pp-row pp-wrap">
            <span>{m.name}</span>
            <span className={`pp-tag ${m.role === "contributor" ? "pp-tag-ok" : ""}`}>
              {m.role}
            </span>
            {adminIds.has(m.userId) && <span className="pp-tag">admin</span>}
            {!m.hasPasskey && <span className="pp-muted pp-small">no passkey yet</span>}
            <span className="pp-spacer" />
            {mayEdit(m) && m.userId !== me.id && (
              <LinkButton
                onPress={() =>
                  action.run(async () =>
                    setLink({ name: m.name, link: await cloud.newSignInLink(m.userId) }),
                  )
                }
              >
                New sign-in link
              </LinkButton>
            )}
            {isAdmin && (
              <LinkButton
                onPress={() =>
                  action.run(async () => {
                    await cloud.putMember(
                      groupId,
                      m.userId,
                      m.role === "contributor" ? "reviewer" : "contributor",
                    );
                    await changed();
                  })
                }
              >
                {m.role === "contributor" ? "Make reviewer" : "Make contributor"}
              </LinkButton>
            )}
            {isAdmin && m.userId !== me.id && (
              <ConfirmButton
                confirm={
                  adminIds.has(m.userId)
                    ? `Remove ${m.name}'s admin rights?`
                    : `Make ${m.name} an admin of the whole instance?`
                }
                onConfirm={() =>
                  action.run(async () => {
                    await cloud.setAdmin(m.userId, !adminIds.has(m.userId));
                    await changed();
                  })
                }
              >
                {adminIds.has(m.userId) ? "Remove admin" : "Make admin"}
              </ConfirmButton>
            )}
            {mayEdit(m) && (
              <ConfirmButton
                confirm={`Remove ${m.name} from this group?`}
                onConfirm={() =>
                  action.run(async () => {
                    await cloud.removeMember(groupId, m.userId);
                    await changed();
                  })
                }
              >
                Remove
              </ConfirmButton>
            )}
          </li>
        ))}
      </ul>
      {link && <LinkSecret {...link} onDone={() => setLink(null)} />}
      {manages && (
        <div className="pp-row pp-wrap pp-add-member">
          <TextInput
            label="Add a new person"
            value={name}
            onChange={setName}
            placeholder="Their name"
            maxLength={80}
            onSubmit={add}
          />
          <Chips
            label="Role"
            value={role}
            onChange={setRole}
            options={[
              { id: "reviewer", label: "Reviewer" },
              { id: "contributor", label: "Contributor", disabled: !isAdmin },
            ]}
          />
          <ActionButton primary disabled={action.busy || !name.trim()} onPress={add}>
            Add
          </ActionButton>
        </div>
      )}
      {manages && others.length > 0 && !addExisting && (
        <div>
          <LinkButton onPress={() => setAddExisting(true)}>
            Add someone already on this instance
          </LinkButton>
        </div>
      )}
      {manages && addExisting && (
        <ul className="pp-plain-list">
          {others.map((p) => (
            <li key={p.id} className="pp-row pp-wrap">
              <span>{p.name}</span>
              <span className="pp-spacer" />
              <LinkButton
                onPress={() =>
                  action.run(async () => {
                    await cloud.putMember(groupId, p.id, "reviewer");
                    await changed();
                  })
                }
              >
                Add as reviewer
              </LinkButton>
              {isAdmin && (
                <LinkButton
                  onPress={() =>
                    action.run(async () => {
                      await cloud.putMember(groupId, p.id, "contributor");
                      await changed();
                    })
                  }
                >
                  Add as contributor
                </LinkButton>
              )}
            </li>
          ))}
          <li>
            <LinkButton onPress={() => setAddExisting(false)}>Done</LinkButton>
          </li>
        </ul>
      )}
      {manages && !isAdmin && <p className="pp-muted pp-small">Only admins add contributors.</p>}
      <p className="pp-muted pp-small">
        A new person gets a sign-in link: send it to them yourself. Opening it lets them create a
        passkey, and it works once. Reviewers read and leave feedback; contributors also manage
        sessions, resolve anyone's feedback, add reviewers, and create agent tokens.
      </p>
      <ErrorLine error={action.error ?? peopleError} />
    </section>
  );
}

/** A sign-in link, shown once, for the person to open on their device. */
function LinkSecret({
  name,
  link,
  onDone,
}: {
  name: string;
  link: SignInLink;
  onDone: () => void;
}) {
  return (
    <div className="pp-banner pp-secret" role="status">
      <strong>Sign-in link for {name}: copy it now, it is not shown again.</strong>
      <p className="pp-small">
        Send it to them privately. It works once, until {localTime(link.expiresAt)}. Anyone who
        opens it first can sign in as {name}.
      </p>
      <pre className="pp-code-block">{link.url}</pre>
      <div className="pp-row pp-wrap">
        <CopyButton label="Copy link" text={link.url} />
        <span className="pp-spacer" />
        <LinkButton onPress={onDone}>Done</LinkButton>
      </div>
    </div>
  );
}

function localTime(iso: string): string {
  return new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
    timeZoneName: "short",
  });
}

function Tokens({
  cloud,
  groupId,
  tokens,
  onChanged,
}: {
  cloud: CloudApi;
  groupId: string;
  tokens: AgentToken[];
  onChanged: () => void;
}) {
  const [name, setName] = useState("");
  const [created, setCreated] = useState<CreatedAgentToken | null>(null);
  const action = useAction();
  const create = () =>
    action.run(async () => {
      setCreated(await cloud.createToken(groupId, name.trim()));
      setName("");
      onChanged();
    });

  return (
    <section className="pp-card">
      <h2 className="pp-section-title">Agent tokens</h2>
      <p className="pp-muted pp-small">
        One token per agent machine. An agent with this group's token can create sessions here,
        write pages, invite guests, and receive feedback.
      </p>
      <ul className="pp-plain-list">
        {tokens.map((t) => (
          <li key={t.id} className="pp-row pp-wrap">
            <strong>{t.name}</strong>
            <span className="pp-muted pp-small">
              by {t.createdBy}, {new Date(t.createdAt).toLocaleDateString()}
              {t.lastUsedAt
                ? `; last used ${new Date(t.lastUsedAt).toLocaleDateString()}`
                : "; never used"}
            </span>
            <span className="pp-spacer" />
            <ConfirmButton
              confirm={`Revoke "${t.name}"? Agents using it stop working at once.`}
              onConfirm={() =>
                action.run(async () => {
                  await cloud.revokeToken(groupId, t.id);
                  onChanged();
                })
              }
            >
              Revoke
            </ConfirmButton>
          </li>
        ))}
      </ul>
      {created && <NewTokenSecret token={created} onDone={() => setCreated(null)} />}
      <div className="pp-row pp-wrap">
        <TextInput
          label="New token for"
          value={name}
          onChange={setName}
          placeholder="e.g. laptop, build box"
          maxLength={80}
          onSubmit={create}
        />
        <ActionButton primary disabled={action.busy || !name.trim()} onPress={create}>
          Create token
        </ActionButton>
      </div>
      <ErrorLine error={action.error} />
    </section>
  );
}

/** The one time a token is visible, with the command that uses it. */
function NewTokenSecret({ token, onDone }: { token: CreatedAgentToken; onDone: () => void }) {
  const command = `pp remote add <name> ${location.origin}`;
  return (
    <div className="pp-banner pp-secret" role="status">
      <strong>Copy the token now: it is not shown again.</strong>
      <p className="pp-small">
        On the agent's machine, run this (pick any short name for this instance); it asks for the
        token and stores it in your user config, out of shell history:
      </p>
      <pre className="pp-code-block">{command}</pre>
      <div className="pp-row pp-wrap">
        <CopyButton label="Copy command" text={command} />
        <CopyButton label="Copy token" text={token.token} />
        <span className="pp-spacer" />
        <LinkButton onPress={onDone}>Done</LinkButton>
      </div>
    </div>
  );
}
