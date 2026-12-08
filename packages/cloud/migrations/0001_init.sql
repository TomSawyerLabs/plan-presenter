-- Groups, people, roles, and the session index. Per-session content lives in
-- each session's Durable Object; this database only knows which group a
-- session belongs to and a summary snapshot for listing.

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  -- Lowercased; the identity Cloudflare Access signs in.
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  created_at TEXT NOT NULL,
  -- Null until their first sign-in (people can be added before they visit).
  last_seen_at TEXT
);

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

CREATE TABLE agent_tokens (
  -- The Cloudflare Access service token id.
  id TEXT PRIMARY KEY,
  -- No cascade: tokens are revoked (deleted at Cloudflare) before their group goes.
  group_id TEXT NOT NULL REFERENCES groups(id),
  name TEXT NOT NULL,
  -- What Access puts in the JWT's common_name for this token.
  client_id TEXT NOT NULL UNIQUE,
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL
);
