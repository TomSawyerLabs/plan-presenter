/**
 * Test plumbing: a software passkey authenticator (ES256, "none"
 * attestation), callers that keep their session cookie like a browser, and
 * shortcuts that set up the first admin, invite people, and make agents.
 */

import { env, exports } from "cloudflare:workers";
import { isoCBOR } from "@simplewebauthn/server/helpers";
import type {
  AddedPerson,
  Ceremony,
  CreatedAgentToken,
  CreatedGuest,
  EnrollCeremony,
} from "@plan-presenter/protocol";

export const ORIGIN = "https://plans.test";
const RP_ID = "plans.test";

const enc = new TextEncoder();

function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(b, (ch) => ch.charCodeAt(0));
}

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", data));
}

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** WebCrypto signs ECDSA as raw r||s; WebAuthn carries it DER-encoded. */
function derSignature(raw: Uint8Array): Uint8Array {
  const int = (b: Uint8Array) => {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0) i++;
    let v = b.slice(i);
    if (v[0]! & 0x80) v = concat(new Uint8Array([0]), v);
    return concat(new Uint8Array([0x02, v.length]), v);
  };
  const body = concat(int(raw.slice(0, 32)), int(raw.slice(32)));
  return concat(new Uint8Array([0x30, body.length]), body);
}

/** One passkey on one device. */
export class SoftPasskey {
  private counter = 0;
  private constructor(
    private keys: CryptoKeyPair,
    readonly id: Uint8Array,
    private cose: Uint8Array,
    private userHandle: string | null = null,
  ) {}

  static async create(): Promise<SoftPasskey> {
    const keys = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey("jwk", keys.publicKey)) as JsonWebKey;
    const cose = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2], // kty: EC2
        [3, -7], // alg: ES256
        [-1, 1], // crv: P-256
        [-2, fromB64url(jwk.x!)],
        [-3, fromB64url(jwk.y!)],
      ]),
    );
    return new SoftPasskey(keys, crypto.getRandomValues(new Uint8Array(16)), cose);
  }

  private clientData(type: string, challenge: string, origin: string): Uint8Array {
    return enc.encode(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  }

  /** navigator.credentials.create(), answered. */
  async register(options: unknown, origin = ORIGIN): Promise<Record<string, unknown>> {
    const o = options as { challenge: string; rp: { id: string }; user: { id: string } };
    this.userHandle = o.user.id;
    const authData = concat(
      await sha256(enc.encode(o.rp.id)),
      new Uint8Array([0x45]), // user present, user verified, attested data
      new Uint8Array(4),
      new Uint8Array(16), // aaguid
      new Uint8Array([0, this.id.length]),
      this.id,
      this.cose,
    );
    const attestationObject = isoCBOR.encode(
      new Map<string, unknown>([
        ["fmt", "none"],
        ["attStmt", new Map()],
        ["authData", authData],
      ]) as never,
    );
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: "public-key",
      response: {
        clientDataJSON: b64url(this.clientData("webauthn.create", o.challenge, origin)),
        attestationObject: b64url(attestationObject),
        transports: ["internal"],
      },
      clientExtensionResults: {},
    };
  }

  /** navigator.credentials.get(), answered. */
  async assert(options: unknown, origin = ORIGIN): Promise<Record<string, unknown>> {
    const o = options as { challenge: string; rpId: string };
    this.counter++;
    const counter = new Uint8Array(4);
    new DataView(counter.buffer).setUint32(0, this.counter);
    const authData = concat(
      await sha256(enc.encode(o.rpId ?? RP_ID)),
      new Uint8Array([0x05]),
      counter,
    );
    const clientData = this.clientData("webauthn.get", o.challenge, origin);
    const raw = new Uint8Array(
      await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        this.keys.privateKey,
        concat(authData, await sha256(clientData)),
      ),
    );
    return {
      id: b64url(this.id),
      rawId: b64url(this.id),
      type: "public-key",
      response: {
        clientDataJSON: b64url(clientData),
        authenticatorData: b64url(authData),
        signature: b64url(derSignature(raw)),
        userHandle: this.userHandle,
      },
      clientExtensionResults: {},
    };
  }
}

export interface CallInit {
  method?: string;
  json?: unknown;
  body?: BodyInit;
  headers?: Record<string, string>;
}

let nextIp = 1;

/**
 * Calls the Worker like a browser (session cookie, same-origin `Origin`) or
 * an agent (bearer token). JSON bodies are encoded for you.
 */
export class Caller {
  cookie: string | null = null;
  readonly ip = `10.0.${Math.floor(nextIp / 250)}.${nextIp++ % 250}`;
  constructor(public bearer: string | null = null) {}

  async fetch(path: string, init: CallInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("cf-connecting-ip", this.ip);
    if (this.bearer) headers.set("authorization", `Bearer ${this.bearer}`);
    if (this.cookie) headers.set("cookie", `__Host-pp-session=${this.cookie}`);
    if (!headers.has("origin")) headers.set("origin", ORIGIN);
    let body = init.body;
    if (init.json !== undefined) {
      headers.set("content-type", "application/json");
      body = JSON.stringify(init.json);
    }
    const res = await exports.default.fetch(`${ORIGIN}${path}`, {
      method: init.method ?? "GET",
      headers,
      body,
    });
    const set = res.headers.get("set-cookie");
    const m = set && /__Host-pp-session=([^;]*)/.exec(set);
    if (m) this.cookie = m[1] || null;
    return res;
  }

  /** The parsed JSON body; throws with the response text unless the status is `expect`. */
  async json<T = unknown>(path: string, init: CallInit = {}, expect = 200): Promise<T> {
    const res = await this.fetch(path, init);
    const text = await res.text();
    if (res.status !== expect)
      throw new Error(
        `${init.method ?? "GET"} ${path}: expected ${expect}, got ${res.status}: ${text}`,
      );
    return JSON.parse(text) as T;
  }

  post<T = unknown>(path: string, json: unknown = {}, expect = 200): Promise<T> {
    return this.json<T>(path, { method: "POST", json }, expect);
  }
}

/** A person with a browser and a passkey. */
export class Person extends Caller {
  constructor(
    public passkey: SoftPasskey,
    public name: string,
    public id = "",
  ) {
    super();
  }

  async signIn(): Promise<void> {
    this.cookie = null;
    const { challengeId, options } = await this.post<Ceremony>("/api/auth/sign-in/options");
    await this.post("/api/auth/sign-in/verify", {
      challengeId,
      response: await this.passkey.assert(options),
    });
  }
}

export const SETUP_TOKEN = env.SETUP_TOKEN;

/** The first admin, through /setup. */
export async function setUp(name = "Ada Admin"): Promise<Person> {
  const p = new Person(await SoftPasskey.create(), name);
  const { challengeId, options } = await p.post<Ceremony>("/api/auth/setup/options", {
    token: SETUP_TOKEN,
    name,
  });
  const me = await p.post<{ id: string }>("/api/auth/setup/verify", {
    challengeId,
    response: await p.passkey.register(options),
  });
  p.id = me.id;
  return p;
}

export const tokenOf = (url: string): string => url.slice(url.lastIndexOf("/") + 1);

/** Open a sign-in link in a fresh browser and register a new passkey. */
export async function enroll(url: string, name = ""): Promise<Person> {
  const p = new Person(await SoftPasskey.create(), name);
  const token = tokenOf(url);
  const c = await p.post<EnrollCeremony>("/api/auth/enroll/options", { token });
  const me = await p.post<{ id: string; name: string }>("/api/auth/enroll/verify", {
    token,
    challengeId: c.challengeId,
    response: await p.passkey.register(c.options),
  });
  p.id = me.id;
  p.name = me.name;
  return p;
}

/** `by` adds a new person to a group, and that person enrolls through the link. */
export async function invite(
  by: Caller,
  group: string,
  name: string,
  role: "contributor" | "reviewer",
): Promise<Person> {
  const added = await by.post<AddedPerson>(`/api/groups/${group}/members`, { name, role }, 201);
  return enroll(added.link.url);
}

export async function agentFor(by: Caller, group: string, name = "ci"): Promise<Caller> {
  const t = await by.post<CreatedAgentToken>(`/api/groups/${group}/tokens`, { name }, 201);
  return new Caller(t.token);
}

/** A guest link for one session, opened in a fresh browser. */
export async function guestFor(by: Caller, session: string, name: string): Promise<Caller> {
  const g = await by.post<CreatedGuest>(`/api/sessions/${session}/guests`, { name }, 201);
  const guest = new Caller();
  await guest.post("/api/auth/guest", { token: tokenOf(g.url) });
  return guest;
}
