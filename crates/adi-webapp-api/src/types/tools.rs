use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

// ---- tools (user CLIs under ~/.adi/mono/tools, run by agents) ------------------------

/// One registered tool, flattened for the wire. A tool is a small CLI an agent runs. It is
/// either **owned** (its script lives in the store) or **linked** (`path` points at an existing
/// file). `bin_name` is the `.bin/<name>` shim an agent invokes it by. `archived_at` is `None`
/// while the tool is active.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolDto {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The script language/interpreter: `sh` or `ts`.
    pub runtime: String,
    /// Whether this tool links an existing file on disk (rather than owning a script in the store).
    #[serde(default)]
    pub linked: bool,
    /// The linked target's absolute path, or `None` for an owned tool.
    #[serde(default)]
    pub path: Option<String>,
    /// The `.bin/<name>` shim file name an agent runs this tool by.
    pub bin_name: String,
    /// The project this tool is filed under (its id), or `None` for a global tool.
    #[serde(default)]
    pub project: Option<String>,
    /// Whether this is a built-in **system** tool (an adi-ecosystem CLI). System tools are their
    /// own category, protected from hard delete, and enabled per-agent like any other tool.
    #[serde(default)]
    pub system: bool,
    /// Whether this tool has an attached `ui.html` interactive snippet template.
    #[serde(default)]
    pub has_ui: bool,
    pub created_at: u64,
    #[serde(default)]
    pub archived_at: Option<u64>,
}

impl ToolDto {
    /// Whether the tool is archived (soft-deleted).
    #[must_use]
    pub fn is_archived(&self) -> bool {
        self.archived_at.is_some()
    }
}

/// `GET /api/tools` — every registered tool, plus the `.bin` directory agents put on their PATH.
/// Each mutation endpoint returns a fresh one, so the client refreshes from one round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolsState {
    pub tools: Vec<ToolDto>,
    /// The absolute path of `~/.adi/mono/tools/.bin` — the directory holding the shims.
    pub bin_dir: String,
}

/// Request body creating an **owned** tool — `POST /api/tools/create`. The server generates the
/// id and writes a starter script (unless `content` seeds it). `name` and `runtime` are required.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewTool {
    pub name: String,
    /// The script language: `sh` or `ts`.
    pub runtime: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The project to file the tool under (its id); blank/omitted saves a global tool.
    #[serde(default)]
    pub project: Option<String>,
    /// Seed the new script with this text instead of the runtime template.
    #[serde(default)]
    pub content: Option<String>,
}

/// Request body linking an existing file as a tool — `POST /api/tools/link`. `name` defaults to
/// the file's stem and `runtime` is inferred from the extension when omitted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkTool {
    /// The absolute or relative path to an existing sh/ts file (never copied).
    pub path: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub runtime: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
}

/// Request body naming a tool — `POST /api/tools/archive`, `/unarchive`, `/remove`,
/// `/script/read`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolRef {
    pub id: String,
}

/// `POST /api/tools/script/read` and `/script/write` — a tool's script text. `path` is the
/// resolved on-disk location (the owned file in the store, or the linked target).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolScript {
    pub id: String,
    pub path: String,
    pub content: String,
    pub runtime: String,
}

/// Request body saving a tool's script — `POST /api/tools/script/write`. Owned scripts are
/// written into the store; a linked tool's target file is written through (the user linked it to
/// edit it here).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteToolScript {
    pub id: String,
    pub content: String,
}

/// `POST /api/tools/ui/read` and `/ui/write` — a tool's optional `ui.html` snippet template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolUi {
    pub id: String,
    pub path: String,
    pub content: String,
    pub has_ui: bool,
}

/// Request body saving or clearing a tool's `ui.html` snippet template — `POST /api/tools/ui/write`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteToolUi {
    pub id: String,
    pub content: String,
}

/// Request body running a tool — `POST /api/tools/run`. `args` are forwarded to the script.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunTool {
    pub id: String,
    #[serde(default)]
    pub args: Vec<String>,
}

/// `POST /api/tools/run` — the captured outcome of a one-off run plus the fresh tools state, so
/// the page refreshes in one round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolRunResult {
    pub id: String,
    /// The process exit code, or `None` if it was killed by a signal.
    #[serde(default)]
    pub exit_code: Option<i32>,
    /// Whether the run exited cleanly (`exit_code == 0`).
    pub ok: bool,
    /// The run's combined stdout+stderr.
    pub output: String,
    pub state: ToolsState,
}

// ---- mcp (MCP server definitions under ~/.adi/mono/mcp) -----------------------------

/// One header/env value: written out in full, or naming a secret to resolve at launch instead —
/// the wire mirror of `adi_mcp::Value`. `#[serde(untagged)]` tells the two apart by shape: a bare
/// string is a literal, an object naming `secret` is a reference, optionally with a `prefix`
/// glued onto the resolved value (`"Bearer "` being the usual reason one is needed at all).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum McpValueDto {
    Literal(String),
    Secret {
        secret: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        prefix: String,
    },
}

/// How an MCP server is reached — the wire mirror of `adi_mcp::Transport`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum McpTransportDto {
    Http {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, McpValueDto>,
    },
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, McpValueDto>,
    },
}

/// Non-secret summary of a remote HTTP MCP server's effective OAuth 2.1 connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpOAuthStatusDto {
    pub connected: bool,
    /// `"agent"` for a per-agent override, or `"global"` for the inherited machine-wide default.
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default)]
    pub has_refresh: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

/// Response from `POST /api/mcp/oauth/start`: the browser authorization URL to open while the
/// local loopback listener waits for the redirect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpOAuthStarted {
    pub authorize_url: String,
    pub redirect_uri: String,
}

/// One registered MCP server definition, as `GET /api/mcp` and every mutation below answer it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerDto {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The project this server is filed under (its id), or `None` for a global server.
    #[serde(default)]
    pub project: Option<String>,
    pub transport: McpTransportDto,
    /// Every secret name this definition's headers/env declare (never a value) — what
    /// `agents save --mcp` is really attaching, and what an agent still needs attached for the
    /// server to actually authenticate.
    #[serde(default)]
    pub required_secrets: Vec<String>,
    /// The subset of `required_secrets` this machine has no value for at all, global or this
    /// server's own project scope — not whether any particular agent has it *attached*, which is
    /// a question about the agent, not the server. What the installer/editor tells the operator
    /// is still missing.
    #[serde(default)]
    pub missing_secrets: Vec<String>,
    /// OAuth 2.1 connection status when the user has signed in to this HTTP MCP server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth: Option<McpOAuthStatusDto>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// `GET /api/mcp` — every registered server. Each mutation below returns a fresh one, so the
/// client refreshes from one round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServersState {
    pub servers: Vec<McpServerDto>,
}

/// `POST /api/mcp/save` — create or replace a server definition, the whole object at once (the
/// same shape `SaveEmbeddingBackend` and `llm backends save` already use: a handful of fields,
/// where an omit-to-keep save would be how a header quietly disappears).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveMcpServer {
    pub id: String,
    /// Defaults to `id` when blank.
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    pub transport: McpTransportDto,
}

/// Request body naming a server — `POST /api/mcp/remove`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerRef {
    pub id: String,
}

/// Request body naming a server and optional agent — `POST /api/mcp/oauth/start` and
/// `POST /api/mcp/oauth/disconnect`. Omit `agent` for the global default; set `agent` for a
/// per-agent override.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpOAuthRef {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// Request body for `POST /api/mcp/app/tools` — list tools and MCP App bindings for one server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppToolsReq {
    pub server_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default)]
    pub refresh: bool,
}

/// One MCP tool with parsed MCP Apps (`_meta.ui`) metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppToolDto {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub input_schema: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_resource_uri: Option<String>,
    #[serde(default)]
    pub visibility: Vec<String>,
    #[serde(default)]
    pub read_only: bool,
}

/// Response from `POST /api/mcp/app/tools`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppToolsResp {
    pub server_id: String,
    pub tools: Vec<McpAppToolDto>,
}

/// Request body for `POST /api/mcp/app/agent-catalog` — discover UI-enabled tools across an
/// agent's attached MCP servers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppAgentCatalogReq {
    pub agent: String,
}

/// Per-server MCP App discovery result in [`McpAppAgentCatalogResp`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppServerCatalogDto {
    pub server_id: String,
    #[serde(default)]
    pub tools: Vec<McpAppToolDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Response from `POST /api/mcp/app/agent-catalog`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppAgentCatalogResp {
    pub agent: String,
    pub servers: Vec<McpAppServerCatalogDto>,
}

/// Request body for `POST /api/mcp/app/resource` and `POST /api/mcp/app/resource/raw`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppResourceReq {
    pub server_id: String,
    pub uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// Content Security Policy allowlists declared by an MCP App `ui://` resource.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppCspDto {
    #[serde(default)]
    pub connect_domains: Vec<String>,
    #[serde(default)]
    pub resource_domains: Vec<String>,
    #[serde(default)]
    pub frame_domains: Vec<String>,
    #[serde(default)]
    pub base_uri_domains: Vec<String>,
}

/// Response from `POST /api/mcp/app/resource`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppResourceResp {
    pub uri: String,
    pub mime_type: String,
    pub html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefers_border: Option<bool>,
    #[serde(default)]
    pub csp: McpAppCspDto,
    #[serde(default)]
    pub permissions: BTreeMap<String, serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
}

/// Request body for `POST /api/mcp/app/call` — execute an app-visible tool on the owning server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppCallReq {
    pub server_id: String,
    pub tool: String,
    #[serde(default)]
    pub arguments: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// Response from `POST /api/mcp/app/call` and `POST /api/mcp/app/resource/raw`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppRpcResp {
    pub result: serde_json::Value,
}
