-- People, their passkeys and sign-ins, groups and roles, guest links, agent
-- tokens, and the session index. Per-session content lives in each session's
-- Durable Object; this database only knows which group a session belongs to
-- and a summary snapshot for listing.
--
-- Every secret that grants access (sign-in links, guest links, agent tokens,
-- signed-in sessions) is stored only as its SHA-256 hash.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  -- Instance-wide: create groups, manage anyone.
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  -- Display name of whoever invited them ('setup' for the first admin).
  created_by TEXT NOT NULL,
  -- Null until their first sign-in.
  last_seen_at TEXT
);

CREATE TABLE passkeys (
  -- WebAuthn credential id, base64url.
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- COSE public key, base64url.
  public_key TEXT NOT NULL,
  counter INTEGER NOT NULL,
  transports TEXT NOT NULL DEFAULT '[]',
  label TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
CREATE INDEX passkeys_user ON passkeys(user_id);

-- Single-use links that let a person register a passkey (first invite, a new
-- device, or a replacement for lost passkeys). Deleted when used.
CREATE TABLE sign_in_links (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);
CREATE INDEX sign_in_links_user ON sign_in_links(user_id);

CREATE TABLE groups (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  created_by TEXT NOT NULL
);

CREATE TABLE memberships (
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('contributor', 'reviewer')),
  added_by TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY (group_id, user_id)
);
CREATE INDEX memberships_user ON memberships(user_id);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  -- No cascade: a group with sessions cannot be deleted.
  group_id TEXT NOT NULL REFERENCES groups(id),
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  -- SessionSummary as the owner sees it, written by the session's DO.
  summary_json TEXT
);
CREATE INDEX sessions_group ON sessions(group_id, updated_at);

-- Guest commenters: one private link per person per session. The link keeps
-- working until revoked; deleting the session removes its guests.
CREATE TABLE guests (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_seen_at TEXT
);
CREATE INDEX guests_session ON guests(session_id);

-- Signed-in browsers: a person (passkey) or a guest (link).
CREATE TABLE auth_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  guest_id TEXT REFERENCES guests(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  CHECK ((user_id IS NULL) <> (guest_id IS NULL))
);
CREATE INDEX auth_sessions_user ON auth_sessions(user_id);
CREATE INDEX auth_sessions_guest ON auth_sessions(guest_id);

-- WebAuthn challenges between "options" and "verify", single use, minutes long.
CREATE TABLE challenges (
  id TEXT PRIMARY KEY,
  challenge TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('setup', 'enroll', 'sign-in', 'add-passkey')),
  -- setup: the new admin's name; enroll and add-passkey: the user id.
  subject TEXT,
  expires_at TEXT NOT NULL
);

CREATE TABLE agent_tokens (
  id TEXT PRIMARY KEY,
  -- No cascade: tokens are revoked before their group goes.
  group_id TEXT NOT NULL REFERENCES groups(id),
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);
