/**
 * Signing in on a cloud instance, and what a signed-in person manages about
 * themselves.
 *
 *   #/enroll/<token>  a sign-in link: register a passkey (invite, new device)
 *   #/guest/<token>   a guest link: straight into its one session
 *   #/account         your name, passkeys, and sign-out
 *
 * Everything else waits behind `AuthGate`, which shows the passkey sign-in
 * screen whenever the browser is signed out, or, on a brand-new instance with
 * no admin yet, setup (the first admin, with the instance's setup token).
 */

import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  WebAuthnAbortService,
  browserSupportsWebAuthn,
  startAuthentication,
  startRegistration,
} from "@simplewebauthn/browser";
import type { CloudMe, Passkey } from "@plan-presenter/protocol";
import type { CloudApi, WebAuthnJSON } from "../../transport.ts";
import {
  ActionButton,
  ConfirmButton,
  ErrorLine,
  LinkButton,
  TextInput,
  useAction,
} from "./controls.tsx";

/** What the browser says when a person cancels the passkey prompt. */
function friendly(err: unknown): Error {
  const e = err as Error;
  if (e?.name === "NotAllowedError")
    return new Error("The passkey prompt was closed or timed out. Try again when you're ready.");
  if (e?.name === "InvalidStateError")
    return new Error("This device already has a passkey for you here. Sign in with it instead.");
  return e instanceof Error ? e : new Error(String(e));
}

async function register(options: unknown): Promise<WebAuthnJSON> {
  try {
    return (await startRegistration({ optionsJSON: options as never })) as never;
  } catch (err) {
    throw friendly(err);
  }
}

async function authenticate(options: unknown): Promise<WebAuthnJSON> {
  try {
    return (await startAuthentication({ optionsJSON: options as never })) as never;
  } catch (err) {
    throw friendly(err);
  }
}

function Screen({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="pp-shell">
      <header className="pp-header">
        <h1 className="pp-title">plan-presenter</h1>
      </header>
      <main className="pp-main pp-list pp-auth">
        <section className="pp-card">
          <h2 className="pp-section-title">{title}</h2>
          {children}
        </section>
      </main>
    </div>
  );
}

function NoPasskeys() {
  return (
    <div className="pp-banner pp-banner-err">
      This browser can't use passkeys. Open this page in a current Chrome, Safari, Edge, or Firefox.
    </div>
  );
}

// ------------------------------------------------------------------ gate

type GateState = "checking" | "in" | "out" | "setup";

/**
 * Renders `children` while someone is signed in; otherwise sign-in (or setup
 * on a new instance). Any request that finds the browser signed out brings
 * the sign-in screen back.
 */
export function AuthGate({
  cloud,
  children,
}: {
  cloud: CloudApi;
  children: (me: CloudMe, refreshMe: () => Promise<void>) => ReactNode;
}) {
  const [state, setState] = useState<GateState>("checking");
  const [me, setMe] = useState<CloudMe | null>(null);
  const [error, setError] = useState<string | null>(null);

  const check = useCallback(async () => {
    try {
      setMe(await cloud.whoami());
      setState("in");
    } catch {
      try {
        setState((await cloud.authStatus()).setupNeeded ? "setup" : "out");
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [cloud]);

  useEffect(() => {
    // Network check; state is set after the await, not synchronously.
    // oxlint-disable-next-line react/set-state-in-effect
    void check();
    return cloud.onSignedOut(() => {
      setMe(null);
      setState("out");
    });
  }, [check, cloud]);

  if (error) return <Screen title="Can't reach this instance">{error}</Screen>;
  if (state === "checking") return <div className="pp-empty">Loading…</div>;
  if (state === "setup") return <Setup cloud={cloud} onDone={check} />;
  if (state === "out" || !me) return <SignInScreen cloud={cloud} onDone={check} />;
  return <>{children(me, check)}</>;
}

function SignInScreen({ cloud, onDone }: { cloud: CloudApi; onDone: () => void }) {
  const action = useAction();
  const signIn = () =>
    action.run(async () => {
      const { challengeId, options } = await cloud.signInOptions();
      await cloud.signInVerify(challengeId, await authenticate(options));
      onDone();
    });
  useEffect(() => () => WebAuthnAbortService.cancelCeremony(), []);
  return (
    <Screen title="Sign in">
      {!browserSupportsWebAuthn() && <NoPasskeys />}
      <p>Use the passkey you made when you were invited.</p>
      <div className="pp-row">
        <ActionButton primary disabled={action.busy} onPress={signIn}>
          Sign in with a passkey
        </ActionButton>
      </div>
      <ErrorLine error={action.error} />
      <p className="pp-muted pp-small">
        New here, or lost your passkey? Ask an admin, or a contributor in your group, for a sign-in
        link. Commenting as a guest? Open the link you were sent.
      </p>
    </Screen>
  );
}

// ------------------------------------------------------------------ setup

function Setup({ cloud, onDone }: { cloud: CloudApi; onDone: () => void }) {
  const [token, setToken] = useState("");
  const [name, setName] = useState("");
  const action = useAction();
  const create = () =>
    action.run(async () => {
      const { challengeId, options } = await cloud.setupOptions(token.trim(), name.trim());
      await cloud.setupVerify(challengeId, await register(options));
      location.hash = "#/";
      onDone();
    });
  return (
    <Screen title="Set up this instance">
      {!browserSupportsWebAuthn() && <NoPasskeys />}
      <p>
        You'll be its first admin. Enter the setup token (the <code>SETUP_TOKEN</code> secret set on
        the Worker) and your name, then create a passkey on this device.
      </p>
      <div className="pp-col">
        <TextInput
          label="Setup token"
          type="password"
          value={token}
          onChange={setToken}
          autoFocus
        />
        <TextInput
          label="Your name"
          value={name}
          onChange={setName}
          maxLength={80}
          onSubmit={create}
        />
      </div>
      <div className="pp-row">
        <ActionButton
          primary
          disabled={action.busy || !token.trim() || !name.trim()}
          onPress={create}
        >
          Create passkey and finish setup
        </ActionButton>
      </div>
      <ErrorLine error={action.error} />
    </Screen>
  );
}

// ------------------------------------------------------- sign-in links

export function Enroll({ cloud, token }: { cloud: CloudApi; token: string }) {
  const [name, setName] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const action = useAction();

  useEffect(() => {
    // Look the link up once, to greet the person by name.
    cloud.enrollOptions(token).then(
      (c) => setName(c.name),
      (err: Error) => setError(err.message),
    );
  }, [cloud, token]);

  const create = () =>
    action.run(async () => {
      // A fresh challenge each try: they are single use.
      const { challengeId, options } = await cloud.enrollOptions(token);
      await cloud.enrollVerify(token, challengeId, await register(options));
      location.replace(`${location.pathname}#/`);
    });

  if (error) return <Screen title="This link doesn't work">{error}</Screen>;
  if (name === null) return <div className="pp-empty">Loading…</div>;
  return (
    <Screen title={`Welcome, ${name}`}>
      {!browserSupportsWebAuthn() && <NoPasskeys />}
      <p>
        Create a passkey on this device. You'll use it to sign in from now on; there's no password.
        This link works once.
      </p>
      <div className="pp-row">
        <ActionButton primary disabled={action.busy} onPress={create}>
          Create passkey
        </ActionButton>
      </div>
      <ErrorLine error={action.error} />
    </Screen>
  );
}

// ---------------------------------------------------------- guest links

export function GuestLink({ cloud, token }: { cloud: CloudApi; token: string }) {
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    cloud.openGuestLink(token).then(
      // Replace, so the link's token leaves the address bar and history.
      (g) => location.replace(`${location.pathname}#/s/${encodeURIComponent(g.sessionId)}`),
      (err: Error) => setError(err.message),
    );
  }, [cloud, token]);
  if (error) return <Screen title="This link doesn't work">{error}</Screen>;
  return <div className="pp-empty">Opening…</div>;
}

// --------------------------------------------------------------- account

export function Account({
  cloud,
  me,
  onBack,
  onRenamed,
}: {
  cloud: CloudApi;
  me: Extract<CloudMe, { kind: "user" }>;
  onBack: () => void;
  onRenamed?: () => Promise<void>;
}) {
  const [passkeys, setPasskeys] = useState<Passkey[] | null>(null);
  const [name, setName] = useState(me.name);
  const [nameSaved, setNameSaved] = useState(false);
  const [label, setLabel] = useState("");
  const action = useAction();

  const [loadError, setLoadError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try {
      setPasskeys(await cloud.listPasskeys());
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    }
  }, [cloud]);
  useEffect(() => {
    // Network fetch; state is set after the await, not synchronously.
    // oxlint-disable-next-line react/set-state-in-effect
    void load();
  }, [load]);

  const add = () =>
    action.run(async () => {
      const { challengeId, options } = await cloud.addPasskeyOptions();
      setPasskeys(
        await cloud.addPasskey(challengeId, await register(options), label.trim() || undefined),
      );
      setLabel("");
    });

  return (
    <div className="pp-shell">
      <header className="pp-header">
        <LinkButton onPress={onBack}>← Sessions</LinkButton>
        <h1 className="pp-title">Your account</h1>
        {me.isAdmin && <span className="pp-tag">admin</span>}
        <span className="pp-spacer" />
        <LinkButton
          onPress={() =>
            action.run(async () => {
              await cloud.signOut();
              location.hash = "#/";
              location.reload();
            })
          }
        >
          Sign out
        </LinkButton>
      </header>
      <main className="pp-main pp-list">
        <section className="pp-card">
          <h2 className="pp-section-title">Name</h2>
          <div className="pp-row pp-wrap">
            <TextInput
              label="Shown on your feedback"
              value={name}
              onChange={setName}
              maxLength={80}
            />
            <ActionButton
              disabled={action.busy || !name.trim() || name.trim() === me.name}
              onPress={() =>
                action.run(async () => {
                  await cloud.setMyName(name.trim());
                  await onRenamed?.();
                  setNameSaved(true);
                  setTimeout(() => setNameSaved(false), 2500);
                })
              }
            >
              Save
            </ActionButton>
            {nameSaved && <span className="pp-status-ok">Saved</span>}
          </div>
        </section>
        <section className="pp-card">
          <h2 className="pp-section-title">Passkeys</h2>
          <p className="pp-muted pp-small">
            Add one on each device you use, so losing a device doesn't lock you out.
          </p>
          {passkeys?.map((p) => (
            <div key={p.id} className="pp-row">
              <span>{p.label}</span>
              <span className="pp-muted pp-small">
                added {p.createdAt.slice(0, 10)}
                {p.lastUsedAt ? `, last used ${p.lastUsedAt.slice(0, 10)}` : ""}
              </span>
              <span className="pp-spacer" />
              {passkeys.length > 1 && (
                <ConfirmButton
                  confirm="Remove this passkey?"
                  onConfirm={() =>
                    action.run(async () => {
                      await cloud.removePasskey(p.id);
                      await load();
                    })
                  }
                >
                  Remove
                </ConfirmButton>
              )}
            </div>
          ))}
          <div className="pp-row pp-wrap">
            <TextInput
              label="Name for a new passkey"
              placeholder="Work laptop"
              value={label}
              onChange={setLabel}
              maxLength={60}
              onSubmit={add}
            />
            <ActionButton primary disabled={action.busy} onPress={add}>
              Add a passkey on this device
            </ActionButton>
          </div>
          <p className="pp-muted pp-small">
            For a phone, choose "use a phone or tablet" in the prompt and scan the code.
          </p>
        </section>
        <ErrorLine error={action.error ?? loadError} />
      </main>
    </div>
  );
}
