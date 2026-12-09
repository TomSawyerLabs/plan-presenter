/**
 * Header controls for a cloud session: shareable link, guest links, moderator
 * session status/delete menu, and a link to the viewer's account page.
 */

import { Dialog, DialogTrigger, Popover } from "react-aria-components";
import type { CloudMe, SessionStatus } from "@plan-presenter/protocol";
import { useSession } from "../../state.tsx";
import type { CloudApi } from "../../transport.ts";
import { GuestLinks } from "./GuestLinks.tsx";
import {
  ActionButton,
  Chips,
  ConfirmButton,
  CopyButton,
  ErrorLine,
  LinkButton,
  useAction,
} from "./controls.tsx";

const CLOUD_STATUS_OPTIONS: { id: SessionStatus; label: string }[] = [
  { id: "drafting", label: "Draft" },
  { id: "awaiting-review", label: "Open for review" },
  { id: "closed", label: "Closed" },
];

export function SessionControls({
  cloud,
  me,
  sessionId,
  onAccount,
  onDeleted,
}: {
  cloud: CloudApi;
  me: Extract<CloudMe, { kind: "user" }>;
  sessionId: string;
  onAccount: () => void;
  onDeleted: () => void;
}) {
  const { session, canModerate, updateSession } = useSession();
  const action = useAction();
  const shareUrl = `${location.origin}${location.pathname}#/s/${encodeURIComponent(sessionId)}`;

  return (
    <>
      <CopyButton label="Copy link" text={shareUrl} />
      <GuestLinks cloud={cloud} sessionId={sessionId} />
      {canModerate && session && (
        <DialogTrigger>
          <ActionButton>Manage</ActionButton>
          <Popover className="pp-popover" placement="bottom end">
            <Dialog className="pp-card pp-guests" aria-label="Manage session">
              <h2 className="pp-section-title">Session</h2>
              <div className="pp-field">
                <span className="pp-field-label">Status</span>
                <Chips
                  label="Session status"
                  value={session.status === "reviewed" ? "awaiting-review" : session.status}
                  onChange={(status) =>
                    void action.run(async () => {
                      await updateSession({ status });
                    })
                  }
                  options={CLOUD_STATUS_OPTIONS}
                />
              </div>
              <div className="pp-row">
                <ConfirmButton
                  confirm="Delete this session and all its feedback?"
                  onConfirm={() =>
                    action.run(async () => {
                      await cloud.deleteSession(sessionId);
                      onDeleted();
                    })
                  }
                >
                  Delete session
                </ConfirmButton>
              </div>
              <ErrorLine error={action.error} />
            </Dialog>
          </Popover>
        </DialogTrigger>
      )}
      <LinkButton onPress={onAccount}>{me.name}</LinkButton>
    </>
  );
}
