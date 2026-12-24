# adi-mcp-router

Cloudflare Worker gateway and OAuth 2.1 Authorization Server (**`mcp.withadi.dev`**) bridging ChatGPT Apps / Connectors and other remote MCP clients to local ADI nodes behind NAT.

## Architecture

- **Zero-copy**: Holds only OAuth client/grant metadata in D1 (`MCP_STATE`) and routes MCP JSON-RPC payloads in memory over outbound node WebSockets. No ADI notes, tasks, or agent transcripts are stored.
- **Sharded Hibernatable Durable Objects (`NodeShard`)**: Uses Cloudflare's WebSocket Hibernation API (`ctx.acceptWebSocket(server, [nodeId])`) across `SHARD_COUNT` buckets so idle connected ADI nodes accrue **$0** wall-clock duration charges and active duration stays bounded even at 1M+ users.
- **OAuth 2.1**: Implements RFC 9728 (`/.well-known/oauth-protected-resource`), RFC 8414 (`/.well-known/oauth-authorization-server`), RFC 7591 Dynamic Client Registration + CIMD, PKCE S256, RFC 8707 `resource` binding, RFC 9207 `iss`, rotating refresh tokens (a used one still works for 60 seconds, so a lost answer does not end the connection), and RFC 7009 revocation.
- **Node tokens**: A node's bridge token is signed for 365 days and outlives that while the node is in use: past its expiry it is still accepted when the node last paired or connected less than 365 days ago. Connections are recorded in D1 (`nodes.updated_at`) at most every 30 days, so a node stays paired if it connects at least every eleven months.

## Configuration & Secrets

Set production secrets via `wrangler secret put <NAME>`:

- `ROUTER_SECRET` — HMAC-SHA256 key signing OAuth JWT access tokens and node bridge tokens.
- `OPENAI_APPS_CHALLENGE` — optional domain-ownership challenge token served at `/.well-known/openai-apps-challenge`.
- `DEMO_REVIEW_USER`, `DEMO_REVIEW_PASS`, `DEMO_REVIEW_NODE_ID`, `DEMO_REVIEW_GRANT_ID` — optional reviewer demo sign-in credentials. When all four are set, the OAuth consent page reveals a "Demo / Reviewer sign-in" section backed by the configured demo node and grant.

Optional `[vars]` in `wrangler.toml`:

- `ROUTER_URL` — canonical public origin (default `https://mcp.withadi.dev`).
- `LOCAL_APP_URL` — base URL for the 1-click local ADI app handoff link (default `https://app.adi`).
- `SHARD_COUNT` — number of hibernatable `NodeShard` Durable Object buckets (default `64`).

## Develop

```bash
cd apps/mcp-router
bun install
bun run typecheck
bun run test
bun run dev
```
