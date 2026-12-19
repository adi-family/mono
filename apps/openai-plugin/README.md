# ADI OpenAI Plugin Package

Portable [Agent Plugins 1.0.0](https://agent-plugins.org) bundle for uploading ADI to **https://platform.openai.com/plugins**.

## Contents
- `plugin.json` — Agent Plugins 1.0.0 manifest with `extensions["com.openai"]` OAuth + UI metadata.
- `mcp.json` — Remote Streamable HTTP MCP server pointing at `https://mcp.withadi.dev/mcp` with `extensions["com.openai"].auth.type = "oauth"`.
- `assets/icon.png` (512×512 PNG) & `assets/icon.svg` — Official ADI brand mark.
- `skills/` — Portable Agent Skills (`adi-agents`, `adi-knowledge`, `adi-tasks`).

## Build the uploadable ZIP
```bash
./apps/openai-plugin/pack.sh
```

This creates `apps/openai-plugin/dist/adi-plugin.zip` with no `.DS_Store` or `__MACOSX` entries.
