-- Node identity registration table so POST /node/pair and POST /node/join cannot hijack an
-- existing node_id without presenting that node's valid bearer token.

CREATE TABLE IF NOT EXISTS nodes (
  node_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT OR IGNORE INTO nodes (node_id, created_at, updated_at)
SELECT node_id, MIN(added_at), MAX(added_at)
FROM grant_nodes
GROUP BY node_id;
