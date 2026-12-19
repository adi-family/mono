# ADI for Claude

Connect Claude (Claude.ai, Claude Desktop, Cowork, and Claude Code) to your self-hosted **ADI** machines over Streamable HTTP MCP + OAuth 2.1.

## Install in Claude Code
```text
/plugin install with-adi --marketplace adi-family/claude-plugin
```

## Capabilities
- **ADI Agents (`adi-agents`):** List permitted agents, inspect recent runs, send messages with hybrid waiting, answer pending agent questions, and stop runs.
- **ADI Knowledge (`adi-knowledge`):** List knowledge bases, run semantic or exact-text searches, read full markdown notes, and create or update notes.
- **ADI Tasks (`adi-tasks`):** List, inspect, create, update, and complete project tasks and subtasks.

## Privacy & Local Control
Your ADI agents, notes, and tasks stay on your own local or headless machines behind NAT. `https://mcp.withadi.dev/mcp` authenticates connections via OAuth 2.1 + PKCE and tunnels JSON-RPC requests over your node's outbound WebSocket. Access is scoped by grant and can be paused or revoked anytime from ADI.

- Website: https://withadi.dev
- Support: https://withadi.dev/support
- Privacy Policy: https://withadi.dev/privacy
- Terms of Service: https://withadi.dev/terms
