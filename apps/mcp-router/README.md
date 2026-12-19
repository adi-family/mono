# adi-mcp-router

Cloudflare Worker gateway and OAuth 2.1 Authorization Server (**`mcp.withadi.dev`**) bridging ChatGPT Apps / Connectors and other remote MCP clients to local ADI nodes behind NAT.

## Architecture

- **Zero-copy**: Holds only OAuth client/grant metadata in D1 (`MCP_STATE`) and routes MCP JSON-RPC payloads in memory over outbound node WebSockets. No ADI notes, tasks, or agent transcripts are stored.
- **Sharded Hibernatable Durable Objects (`NodeShard`)**: Uses Cloudflare's WebSocket Hibernation API (`ctx.acceptWebSocket(server, [nodeId])`) across `SHARD_COUNT` buckets so idle connected ADI nodes accrue **$0** wall-clock duration charges and active duration stays bounded even at 1M+ users.
- **OAuth 2.1**: Implements RFC 9728 (`/.well-known/oauth-protected-resource`), RFC 8414 (`/.well-known/oauth-authorization-server`), RFC 7591 Dynamic Client Registration + CIMD, PKCE S256, RFC 8707 `resource` binding, RFC 9207 `iss`, rotating refresh tokens, and RFC 7009 revocation.

## Develop

```bash
cd apps/mcp-router
bun install
bun run typecheck
bun run test
bun run dev
```
