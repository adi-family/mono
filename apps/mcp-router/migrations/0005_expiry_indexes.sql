-- For `deleteExpired` in src/router.ts, which looks for expired rows on every sign-in, pairing and
-- token refresh. Without these it reads the whole table each time. `authorize_sessions` has had its
-- own since 0003.

CREATE INDEX IF NOT EXISTS idx_auth_codes_expires ON auth_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_pairing_codes_expires ON pairing_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_node_join_codes_expires ON node_join_codes(expires_at);
CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires ON refresh_tokens(expires_at);
