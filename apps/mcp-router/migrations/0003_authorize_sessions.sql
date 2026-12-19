-- Pending browser OAuth authorization sessions for 1-click local ADI app handoff.
-- The user's local ADI node fetches verified client metadata via GET /oauth/session/:id
-- and attaches approval server-to-server via POST /node/pair (session_id), so no pairing
-- code ever needs to be typed or placed in a browser URL.

CREATE TABLE IF NOT EXISTS authorize_sessions (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  client_name TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  state TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  approved_node_id TEXT,
  approved_grant_id TEXT,
  approved_label TEXT,
  approved_scopes TEXT,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_authorize_sessions_expires ON authorize_sessions(expires_at);
