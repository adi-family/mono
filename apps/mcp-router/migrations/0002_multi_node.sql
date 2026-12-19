-- Multi-node headless fleet support: bind multiple independent ADI nodes (e.g. laptop + headless
-- Linux servers) to a single ChatGPT OAuth grant so remote nodes stay reachable when a PC is off.

CREATE TABLE IF NOT EXISTS grant_nodes (
  grant_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  node_name TEXT NOT NULL,
  is_default INTEGER NOT NULL DEFAULT 0,
  added_at INTEGER NOT NULL,
  revoked_at INTEGER,
  PRIMARY KEY (grant_id, node_id)
);
CREATE INDEX IF NOT EXISTS idx_grant_nodes_grant ON grant_nodes(grant_id);
CREATE INDEX IF NOT EXISTS idx_grant_nodes_node ON grant_nodes(node_id);

CREATE TABLE IF NOT EXISTS node_join_codes (
  code TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL,
  created_by_node_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_node_join_codes_grant ON node_join_codes(grant_id);
