/**
 * Guest commenters on one cloud session: people without an account, each
 * with a private link that opens only this session. Contributors (and agents)
 * make and revoke them; anyone else gets a 403, and the button stays hidden.
 */

import { useCallback, useEffect, useState } from "react";
import { Dialog, DialogTrigger, Popover } from "react-aria-components";
import type { CreatedGuest, Guest } from "@plan-presenter/protocol";
import { TransportError, type CloudApi } from "../../transport.ts";
import {
  ActionButton,
  ConfirmButton,
  CopyButton,
  ErrorLine,
  LinkButton,
  TextInput,
  useAction,
} from "./controls.tsx";

export function GuestLinks({ cloud, sessionId }: { cloud: CloudApi; sessionId: string }) {
  const [guests, setGuests] = useState<Guest[] | null>(null);
  const [allowed, setAllowed] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<CreatedGuest | null>(null);
  const action = useAction();

  const load = useCallback(async () => {
    try {
      setGuests(await cloud.listGuests(sessionId));
    } catch (err) {
      if (err instanceof TransportError && err.status === 403) setAllowed(false);
      else setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [cloud, sessionId]);
  useEffect(() => {
    // Network fetch; state is set after the await, not synchronously.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
  }, [load]);

  if (!allowed) return null;
  const create = () =>
    action.run(async () => {
      setCreated(await cloud.createGuest(sessionId, name.trim()));
      setName("");
      await load();
    });

  return (
    <DialogTrigger>
      <ActionButton>Guests{guests?.length ? ` (${guests.length})` : ""}</ActionButton>
      <Popover className="pp-popover" placement="bottom end">
        <Dialog className="pp-card pp-guests" aria-label="Guest links">
          <h2 className="pp-section-title">Guest links</h2>
          <p className="pp-muted pp-small">
            One link per person. It opens only this session, needs no passkey, and works until you
            revoke it. Send it to them privately.
          </p>
          {guests?.length === 0 && <p className="pp-muted pp-small">No guests yet.</p>}
          <ul className="pp-plain-list">
            {guests?.map((g) => (
              <li key={g.id} className="pp-row pp-wrap">
                <span>{g.name}</span>
                <span className="pp-muted pp-small">
                  {g.lastSeenAt
                    ? `last here ${new Date(g.lastSeenAt).toLocaleDateString()}`
                    : "not opened yet"}
                </span>
                <span className="pp-spacer" />
                <ConfirmButton
                  confirm={`Revoke ${g.name}'s link?`}
                  onConfirm={() =>
                    action.run(async () => {
                      await cloud.revokeGuest(sessionId, g.id);
                      await load();
                    })
                  }
                >
                  Revoke
                </ConfirmButton>
              </li>
            ))}
          </ul>
          {created && (
            <div className="pp-banner pp-secret" role="status">
              <strong>Link for {created.name}: copy it now, it is not shown again.</strong>
              <pre className="pp-code-block">{created.url}</pre>
              <div className="pp-row">
                <CopyButton label="Copy link" text={created.url} />
                <span className="pp-spacer" />
                <LinkButton onPress={() => setCreated(null)}>Done</LinkButton>
              </div>
            </div>
          )}
          <div className="pp-row pp-wrap pp-add-member">
            <TextInput
              label="New guest"
              placeholder="Their name"
              value={name}
              onChange={setName}
              maxLength={80}
              onSubmit={create}
            />
            <ActionButton primary disabled={action.busy || !name.trim()} onPress={create}>
              Make link
            </ActionButton>
          </div>
          <ErrorLine error={action.error ?? loadError} />
        </Dialog>
      </Popover>
    </DialogTrigger>
  );
}
