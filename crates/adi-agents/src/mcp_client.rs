//! Host-side MCP Apps (`io.modelcontextprotocol/ui`, SEP-1865) client & security gate.
//!
//! Bridges `adi-app` / `adi-webapp-api` HTTP requests to any registered `adi-mcp` server (stdio or
//! Streamable HTTP) using [`crate::backends::mcp_hub::Hub`], with:
//! - short-lived connection & tool-catalog caching per `(config_root, server_id, agent)`,
//! - strict `ui://` URI & 10 MiB resource size validation,
//! - parsing of standard `_meta.ui` plus legacy `ui/resourceUri` and `openai/*` compatibility keys,
//! - enforcement that app-initiated `tools/call` stays scoped to the owning server and only invokes
//!   tools visible to apps (`visibility` includes `"app"`).

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use adi_config::Config;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::Agents;
use crate::backends::mcp_hub::Hub;
use crate::mcp_servers::{self, ResolvedMcpServer};

/// Standard MCP Apps HTML MIME type.
pub const MCP_APP_MIME: &str = "text/html;profile=mcp-app";
/// Legacy `OpenAI` Skybridge HTML MIME type.
pub const SKYBRIDGE_MIME: &str = "text/html+skybridge";
/// Maximum permitted HTML payload size for a `ui://` resource (10 MiB per spec).
pub const MAX_UI_RESOURCE_BYTES: usize = 10 * 1024 * 1024;
/// Maximum permitted length for any MCP resource URI.
const MAX_RESOURCE_URI_BYTES: usize = 8 * 1024;
/// Bounded per-server timeout when probing an agent's MCP catalog in parallel.
const CATALOG_SERVER_TIMEOUT: Duration = Duration::from_secs(8);

const TOOLS_CACHE_TTL: Duration = Duration::from_secs(60);
const CLIENT_IDLE_TTL: Duration = Duration::from_secs(300);

/// Classified host-side MCP client failure so HTTP callers can map exact status codes.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum McpClientError {
    /// Invalid request argument (bad URI, disallowed scheme, invalid server id, etc.).
    BadRequest(String),
    /// Requested agent, MCP server, or tool does not exist.
    NotFound(String),
    /// Server is not attached to the agent or tool is not visible to apps.
    Forbidden(String),
    /// Upstream MCP transport, protocol, or server failure.
    Upstream(String),
}

impl McpClientError {
    #[must_use]
    pub fn message(&self) -> &str {
        match self {
            Self::BadRequest(msg)
            | Self::NotFound(msg)
            | Self::Forbidden(msg)
            | Self::Upstream(msg) => msg,
        }
    }
}

impl std::fmt::Display for McpClientError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

impl std::error::Error for McpClientError {}

/// Parsed tool descriptor with MCP Apps UI binding metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppToolInfo {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub input_schema: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_resource_uri: Option<String>,
    #[serde(default)]
    pub visibility: Vec<String>,
    #[serde(default)]
    pub read_only: bool,
}

impl McpAppToolInfo {
    /// True if an MCP App iframe is permitted to invoke this tool via `tools/call`.
    #[must_use]
    pub fn app_visible(&self) -> bool {
        self.visibility.iter().any(|v| v == "app")
    }

    /// True if an LLM agent is permitted to see and invoke this tool.
    #[must_use]
    pub fn model_visible(&self) -> bool {
        self.visibility.iter().any(|v| v == "model")
    }
}

/// True if a raw MCP `tools/list` entry is visible to the model (not app-only or hidden).
#[must_use]
pub fn is_model_visible(raw: &Value) -> bool {
    parse_visibility(raw.get("_meta"))
        .iter()
        .any(|v| v == "model")
}

/// Content Security Policy origin allowlists declared on a `ui://` resource.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppCsp {
    #[serde(default)]
    pub connect_domains: Vec<String>,
    #[serde(default)]
    pub resource_domains: Vec<String>,
    #[serde(default)]
    pub frame_domains: Vec<String>,
    #[serde(default)]
    pub base_uri_domains: Vec<String>,
}

/// Loaded `ui://` resource ready for the host frontend to mount in a sandboxed iframe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppResource {
    pub uri: String,
    pub mime_type: String,
    pub html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefers_border: Option<bool>,
    #[serde(default)]
    pub csp: McpAppCsp,
    #[serde(default)]
    pub permissions: BTreeMap<String, Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
}

/// Per-server MCP App summary for one agent's attached MCP servers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentServerAppCatalog {
    pub server_id: String,
    #[serde(default)]
    pub tools: Vec<McpAppToolInfo>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

type PoolKey = (PathBuf, String, Option<String>);

struct PoolEntry {
    resolved: ResolvedMcpServer,
    cwd: PathBuf,
    hub: Hub,
    last_used: Instant,
    tools_cache: Option<(Instant, Vec<McpAppToolInfo>)>,
}

fn pool() -> &'static Mutex<BTreeMap<PoolKey, PoolEntry>> {
    static POOL: OnceLock<Mutex<BTreeMap<PoolKey, PoolEntry>>> = OnceLock::new();
    POOL.get_or_init(|| Mutex::new(BTreeMap::new()))
}

fn ensure_server_exists(config: &Config, server_id: &str) -> Result<(), McpClientError> {
    if server_id.trim().is_empty() {
        return Err(McpClientError::BadRequest("missing server_id".to_string()));
    }
    let store = adi_mcp::McpServers::with_config(config.clone());
    match store.get(server_id) {
        Ok(Some(_)) => Ok(()),
        Ok(None) => Err(McpClientError::NotFound(format!(
            "MCP server `{server_id}` not found"
        ))),
        Err(adi_mcp::Error::InvalidId(msg)) => Err(McpClientError::BadRequest(msg)),
        Err(adi_mcp::Error::NotFound(msg)) => Err(McpClientError::NotFound(msg)),
        Err(e) => Err(McpClientError::Upstream(format!(
            "failed to read MCP server `{server_id}`: {e}"
        ))),
    }
}

fn resolve_server_and_cwd(
    config: &Config,
    server_id: &str,
    agent: Option<&str>,
) -> Result<(ResolvedMcpServer, PathBuf), McpClientError> {
    ensure_server_exists(config, server_id)?;
    if let Some(agent_name) = agent.map(str::trim).filter(|a| !a.is_empty()) {
        let agents = Agents::with_config(config.clone());
        let stored = agents
            .get(agent_name)
            .map_err(|e| {
                McpClientError::Upstream(format!("failed to load agent `{agent_name}`: {e}"))
            })?
            .ok_or_else(|| McpClientError::NotFound(format!("agent `{agent_name}` not found")))?;
        if !stored.manifest.mcp.iter().any(|id| id == server_id) {
            return Err(McpClientError::Forbidden(format!(
                "MCP server `{server_id}` is not attached to agent `{agent_name}`"
            )));
        }
        let resolved = mcp_servers::resolve_one(
            config,
            server_id,
            Some((agent_name, &stored.manifest.secrets)),
        )
        .map_err(McpClientError::Upstream)?;
        let cwd = crate::workspace::resolve(config, &stored.manifest, None);
        Ok((resolved, cwd))
    } else {
        let resolved =
            mcp_servers::resolve_one(config, server_id, None).map_err(McpClientError::Upstream)?;
        Ok((resolved, config.root().to_path_buf()))
    }
}

fn hub_for(
    config: &Config,
    server_id: &str,
    agent: Option<&str>,
) -> Result<(PoolKey, Hub), McpClientError> {
    let agent_key = agent
        .map(str::trim)
        .filter(|a| !a.is_empty())
        .map(str::to_string);
    let (resolved, cwd) = resolve_server_and_cwd(config, server_id, agent_key.as_deref())?;
    let key = (
        config.root().to_path_buf(),
        server_id.to_string(),
        agent_key,
    );
    let now = Instant::now();
    let mut map = pool()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    map.retain(|_, entry| now.duration_since(entry.last_used) < CLIENT_IDLE_TTL);
    let entry = match map.get_mut(&key) {
        Some(existing) if existing.resolved == resolved && existing.cwd == cwd => {
            existing.last_used = now;
            existing
        }
        _ => {
            let hub = Hub::new(vec![resolved.clone()], &cwd);
            map.insert(
                key.clone(),
                PoolEntry {
                    resolved,
                    cwd,
                    hub,
                    last_used: now,
                    tools_cache: None,
                },
            );
            map.get_mut(&key).expect("just inserted")
        }
    };
    Ok((key, entry.hub.clone()))
}

/// Parse one MCP `tools/list` entry into [`McpAppToolInfo`].
#[must_use]
pub fn parse_tool_info(raw: &Value) -> Option<McpAppToolInfo> {
    let name = raw.get("name").and_then(Value::as_str)?.trim().to_string();
    if name.is_empty() {
        return None;
    }
    let title = raw
        .get("title")
        .and_then(Value::as_str)
        .or_else(|| raw.pointer("/annotations/title").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let description = raw
        .get("description")
        .and_then(Value::as_str)
        .map(str::to_string);
    let input_schema = raw
        .get("inputSchema")
        .cloned()
        .unwrap_or_else(|| serde_json::json!({ "type": "object", "properties": {} }));
    let meta = raw.get("_meta");
    let raw_uri = meta
        .and_then(|m| m.pointer("/ui/resourceUri"))
        .and_then(Value::as_str)
        .or_else(|| {
            meta.and_then(|m| m.get("ui/resourceUri"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            meta.and_then(|m| m.get("openai/outputTemplate"))
                .and_then(Value::as_str)
        })
        .map(str::trim);
    // Per spec: `resourceUri` must start with `ui://`, otherwise drop UI metadata.
    let ui_resource_uri = raw_uri
        .filter(|uri| uri.starts_with("ui://"))
        .map(str::to_string);

    let visibility = parse_visibility(meta);
    let read_only = raw
        .pointer("/annotations/readOnlyHint")
        .and_then(Value::as_bool)
        .unwrap_or(false);

    Some(McpAppToolInfo {
        name,
        title,
        description,
        input_schema,
        ui_resource_uri,
        visibility,
        read_only,
    })
}

fn parse_visibility(meta: Option<&Value>) -> Vec<String> {
    if let Some(arr) = meta
        .and_then(|m| m.pointer("/ui/visibility"))
        .and_then(Value::as_array)
    {
        return arr
            .iter()
            .filter_map(Value::as_str)
            .filter(|v| matches!(*v, "model" | "app"))
            .map(str::to_string)
            .collect();
    }
    if meta
        .and_then(|m| m.get("openai/widgetAccessible"))
        .and_then(Value::as_bool)
        == Some(false)
    {
        return vec!["model".to_string()];
    }
    vec!["model".to_string(), "app".to_string()]
}

fn string_list(val: Option<&Value>) -> Vec<String> {
    val.and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn parse_csp(meta: Option<&Value>) -> McpAppCsp {
    let ui_csp = meta.and_then(|m| m.pointer("/ui/csp"));
    let legacy_csp = meta.and_then(|m| m.get("openai/widgetCSP"));
    let pick = |camel: &str, snake: &str| {
        let standard = string_list(ui_csp.and_then(|c| c.get(camel)));
        if !standard.is_empty() {
            standard
        } else {
            string_list(legacy_csp.and_then(|c| c.get(snake)))
        }
    };
    McpAppCsp {
        connect_domains: pick("connectDomains", "connect_domains"),
        resource_domains: pick("resourceDomains", "resource_domains"),
        frame_domains: pick("frameDomains", "frame_domains"),
        base_uri_domains: pick("baseUriDomains", "base_uri_domains"),
    }
}

/// Parse a `resources/read` response into [`McpAppResource`], enforcing `ui://`, MIME type, and
/// 10 MiB size limits.
///
/// # Errors
/// Returns an error if the URI is not `ui://`, the resource is empty/too large, or the MIME type
/// is not an MCP App / Skybridge HTML resource.
pub fn parse_ui_resource(uri: &str, raw: &Value) -> Result<McpAppResource, String> {
    if !uri.starts_with("ui://") {
        return Err(format!(
            "UI resource URI must start with `ui://`, got `{uri}`"
        ));
    }
    let item = raw
        .get("contents")
        .and_then(Value::as_array)
        .and_then(|items| items.first())
        .ok_or_else(|| format!("MCP resource `{uri}` returned no contents"))?;
    let mime_type = item
        .get("mimeType")
        .and_then(Value::as_str)
        .unwrap_or(MCP_APP_MIME)
        .trim()
        .to_string();
    let mime_lower = mime_type.to_ascii_lowercase();
    let valid_mime = mime_lower.starts_with(MCP_APP_MIME)
        || mime_lower == SKYBRIDGE_MIME
        || mime_lower == "text/html";
    if !valid_mime {
        return Err(format!(
            "unsupported UI resource MIME type `{mime_type}` for `{uri}`"
        ));
    }
    let html = item
        .get("text")
        .and_then(Value::as_str)
        .ok_or_else(|| format!("MCP resource `{uri}` has no text HTML payload"))?;
    if html.trim().is_empty() {
        return Err(format!("MCP resource `{uri}` returned empty HTML"));
    }
    if html.len() > MAX_UI_RESOURCE_BYTES {
        return Err(format!(
            "MCP resource `{uri}` exceeds 10 MiB limit ({} bytes)",
            html.len()
        ));
    }
    let meta = item.get("_meta");
    let prefers_border = meta
        .and_then(|m| m.pointer("/ui/prefersBorder"))
        .and_then(Value::as_bool)
        .or_else(|| {
            meta.and_then(|m| m.get("openai/widgetPrefersBorder"))
                .and_then(Value::as_bool)
        });
    let csp = parse_csp(meta);
    let permissions = meta
        .and_then(|m| m.pointer("/ui/permissions"))
        .and_then(Value::as_object)
        .map(|obj| obj.iter().map(|(k, v)| (k.clone(), v.clone())).collect())
        .unwrap_or_default();
    let domain = meta
        .and_then(|m| m.pointer("/ui/domain"))
        .and_then(Value::as_str)
        .or_else(|| {
            meta.and_then(|m| m.get("openai/widgetDomain"))
                .and_then(Value::as_str)
        })
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    Ok(McpAppResource {
        uri: item
            .get("uri")
            .and_then(Value::as_str)
            .unwrap_or(uri)
            .to_string(),
        mime_type,
        html: html.to_string(),
        prefers_border,
        csp,
        permissions,
        domain,
    })
}

/// Validate a generic MCP resource URI before passing it to `resources/read`.
///
/// Rejects empty URIs, control characters, excessively long URIs, missing/malformed RFC 3986
/// schemes, and dangerous client/local schemes (`javascript:`, `vbscript:`, `data:`, `file:`,
/// `blob:`, `about:`).
///
/// # Errors
/// Returns [`McpClientError::BadRequest`] when the URI is invalid or disallowed.
pub fn validate_resource_uri(uri: &str) -> Result<(), McpClientError> {
    let trimmed = uri.trim();
    if trimmed.is_empty() {
        return Err(McpClientError::BadRequest(
            "resource URI must not be empty".to_string(),
        ));
    }
    if trimmed.len() > MAX_RESOURCE_URI_BYTES {
        return Err(McpClientError::BadRequest(format!(
            "resource URI exceeds {MAX_RESOURCE_URI_BYTES} byte limit"
        )));
    }
    if trimmed.chars().any(char::is_control) {
        return Err(McpClientError::BadRequest(
            "resource URI must not contain control characters".to_string(),
        ));
    }
    let Some((scheme, rest)) = trimmed.split_once(':') else {
        return Err(McpClientError::BadRequest(format!(
            "resource URI must include a scheme, got `{trimmed}`"
        )));
    };
    let mut chars = scheme.chars();
    let valid_scheme = chars.next().is_some_and(|c| c.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
    if !valid_scheme || rest.is_empty() {
        return Err(McpClientError::BadRequest(format!(
            "invalid resource URI scheme in `{trimmed}`"
        )));
    }
    let scheme_lower = scheme.to_ascii_lowercase();
    if matches!(
        scheme_lower.as_str(),
        "javascript" | "vbscript" | "data" | "file" | "blob" | "about"
    ) {
        return Err(McpClientError::BadRequest(format!(
            "disallowed resource URI scheme `{scheme_lower}:`"
        )));
    }
    Ok(())
}

/// Enforce the 10 MiB payload size cap on a raw `resources/read` response.
///
/// # Errors
/// Returns [`McpClientError::Upstream`] if the serialized payload exceeds [`MAX_UI_RESOURCE_BYTES`].
pub fn validate_raw_resource_payload(uri: &str, raw: &Value) -> Result<(), McpClientError> {
    let bytes = serde_json::to_vec(raw)
        .map_err(|e| McpClientError::Upstream(format!("failed to measure resource `{uri}`: {e}")))?
        .len();
    if bytes > MAX_UI_RESOURCE_BYTES {
        return Err(McpClientError::Upstream(format!(
            "MCP resource `{uri}` exceeds 10 MiB limit ({bytes} bytes)"
        )));
    }
    Ok(())
}

/// List tools on `server_id` (with parsed MCP App metadata), using a 60s in-memory cache unless
/// `force_refresh` is true.
///
/// # Errors
/// Returns an error if the server cannot be resolved or `tools/list` fails.
pub fn list_tools(
    config: &Config,
    server_id: &str,
    agent: Option<&str>,
    force_refresh: bool,
    timeout: Duration,
) -> Result<Vec<McpAppToolInfo>, McpClientError> {
    let (key, hub) = hub_for(config, server_id, agent)?;
    if !force_refresh {
        let map = pool()
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(entry) = map.get(&key)
            && let Some((cached_at, tools)) = &entry.tools_cache
            && cached_at.elapsed() < TOOLS_CACHE_TTL
        {
            return Ok(tools.clone());
        }
    }

    let raw = hub
        .list(server_id, Instant::now() + timeout)
        .map_err(McpClientError::Upstream)?;
    let parsed: Vec<McpAppToolInfo> = raw
        .as_array()
        .map(|items| items.iter().filter_map(parse_tool_info).collect())
        .unwrap_or_default();

    let mut map = pool()
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    if let Some(entry) = map.get_mut(&key) {
        entry.tools_cache = Some((Instant::now(), parsed.clone()));
    }
    Ok(parsed)
}

/// List resources declared by `server_id` (`resources/list`), returning an MCP `ListResourcesResult`
/// JSON object `{ "resources": [...] }`.
///
/// # Errors
/// Returns an error if the server cannot be resolved or `resources/list` fails.
pub fn list_resources(
    config: &Config,
    server_id: &str,
    agent: Option<&str>,
    timeout: Duration,
) -> Result<Value, McpClientError> {
    let (_, hub) = hub_for(config, server_id, agent)?;
    let resources = hub
        .list_resources(server_id, Instant::now() + timeout)
        .map_err(McpClientError::Upstream)?;
    Ok(serde_json::json!({ "resources": resources }))
}

/// Fetch and validate one `ui://` resource from `server_id`.
///
/// # Errors
/// Returns an error if the URI is invalid, the server fails, or the payload fails validation.
pub fn read_ui_resource(
    config: &Config,
    server_id: &str,
    uri: &str,
    agent: Option<&str>,
    timeout: Duration,
) -> Result<McpAppResource, McpClientError> {
    validate_resource_uri(uri)?;
    if !uri.starts_with("ui://") {
        return Err(McpClientError::BadRequest(format!(
            "UI resource URI must start with `ui://`, got `{uri}`"
        )));
    }
    let (_, hub) = hub_for(config, server_id, agent)?;
    let raw = hub
        .read_resource(server_id, uri, Instant::now() + timeout)
        .map_err(McpClientError::Upstream)?;
    parse_ui_resource(uri, &raw).map_err(McpClientError::Upstream)
}

/// Read an arbitrary resource (e.g. a non-UI `resource_link`) from `server_id`, enforcing URI
/// scheme validation and the 10 MiB payload size cap.
///
/// # Errors
/// Returns an error if the URI is invalid, the server fails, or the payload exceeds 10 MiB.
pub fn read_resource_raw(
    config: &Config,
    server_id: &str,
    uri: &str,
    agent: Option<&str>,
    timeout: Duration,
) -> Result<Value, McpClientError> {
    validate_resource_uri(uri)?;
    let (_, hub) = hub_for(config, server_id, agent)?;
    let raw = hub
        .read_resource(server_id, uri, Instant::now() + timeout)
        .map_err(McpClientError::Upstream)?;
    validate_raw_resource_payload(uri, &raw)?;
    Ok(raw)
}

/// Execute an MCP App-initiated `tools/call` on `server_id`, enforcing that `tool` exists on
/// `server_id` and allows `"app"` visibility.
///
/// # Errors
/// Returns an error if the tool is unknown, hidden from apps, or the upstream server fails.
pub fn call_app_tool(
    config: &Config,
    server_id: &str,
    tool: &str,
    arguments: &Value,
    agent: Option<&str>,
    timeout: Duration,
) -> Result<Value, McpClientError> {
    if tool.trim().is_empty() {
        return Err(McpClientError::BadRequest("missing tool name".to_string()));
    }
    let tools = list_tools(config, server_id, agent, false, timeout)?;
    let spec = tools.iter().find(|t| t.name == tool).ok_or_else(|| {
        McpClientError::NotFound(format!(
            "tool `{tool}` not found on MCP server `{server_id}`"
        ))
    })?;
    if !spec.app_visible() {
        return Err(McpClientError::Forbidden(format!(
            "tool `{tool}` on MCP server `{server_id}` is not visible to apps"
        )));
    }
    let (_, hub) = hub_for(config, server_id, agent)?;
    hub.call_raw(server_id, tool, arguments, Instant::now() + timeout)
        .map_err(McpClientError::Upstream)
}

/// Discover UI-enabled MCP App tools across every MCP server attached to `agent` in parallel with
/// a bounded per-server timeout.
///
/// Servers that fail to connect are reported via `error` rather than failing the whole catalog so
/// one offline server does not hide apps from healthy servers.
///
/// # Errors
/// Returns an error only if `agent` itself cannot be loaded.
pub fn agent_app_catalog(
    config: &Config,
    agent: &str,
    timeout: Duration,
) -> Result<Vec<AgentServerAppCatalog>, McpClientError> {
    let agents = Agents::with_config(config.clone());
    let stored = agents
        .get(agent)
        .map_err(|e| McpClientError::Upstream(format!("failed to load agent `{agent}`: {e}")))?
        .ok_or_else(|| McpClientError::NotFound(format!("agent `{agent}` not found")))?;
    if stored.manifest.mcp.is_empty() {
        return Ok(Vec::new());
    }
    let per_server = timeout.min(CATALOG_SERVER_TIMEOUT);
    let out = std::thread::scope(|scope| {
        let handles: Vec<_> = stored
            .manifest
            .mcp
            .iter()
            .map(|server_id| {
                let id = server_id.clone();
                let handle = scope.spawn(move || {
                    match list_tools(config, server_id, Some(agent), false, per_server) {
                        Ok(tools) => AgentServerAppCatalog {
                            server_id: server_id.clone(),
                            tools: tools
                                .into_iter()
                                .filter(|t| t.ui_resource_uri.is_some())
                                .collect(),
                            error: None,
                        },
                        Err(err) => AgentServerAppCatalog {
                            server_id: server_id.clone(),
                            tools: Vec::new(),
                            error: Some(err.to_string()),
                        },
                    }
                });
                (id, handle)
            })
            .collect();
        handles
            .into_iter()
            .map(|(id, handle)| {
                handle.join().unwrap_or_else(|_| AgentServerAppCatalog {
                    server_id: id,
                    tools: Vec::new(),
                    error: Some("internal worker panicked".to_string()),
                })
            })
            .collect()
    });
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_standard_and_legacy_tool_meta() {
        let standard = json!({
            "name": "show_chart",
            "title": "Show Chart",
            "description": "Renders a chart",
            "inputSchema": { "type": "object" },
            "annotations": { "readOnlyHint": true },
            "_meta": {
                "ui": {
                    "resourceUri": "ui://charts/main.html",
                    "visibility": ["app"]
                }
            }
        });
        let info = parse_tool_info(&standard).expect("parsed");
        assert_eq!(
            info.ui_resource_uri.as_deref(),
            Some("ui://charts/main.html")
        );
        assert_eq!(info.visibility, vec!["app"]);
        assert!(info.app_visible());
        assert!(info.read_only);

        let legacy = json!({
            "name": "legacy_widget",
            "_meta": {
                "openai/outputTemplate": "ui://legacy/card.html",
                "openai/widgetAccessible": false
            }
        });
        let legacy_info = parse_tool_info(&legacy).expect("parsed");
        assert_eq!(
            legacy_info.ui_resource_uri.as_deref(),
            Some("ui://legacy/card.html")
        );
        assert!(!legacy_info.app_visible());

        // Non-ui:// URIs must be dropped per spec.
        let invalid_uri = json!({
            "name": "bad",
            "_meta": { "ui": { "resourceUri": "https://evil.example/app.html" } }
        });
        assert_eq!(parse_tool_info(&invalid_uri).unwrap().ui_resource_uri, None);
    }

    #[test]
    fn parses_ui_resource_with_csp_and_rejects_invalid_scheme() {
        let raw = json!({
            "contents": [{
                "uri": "ui://demo/app.html",
                "mimeType": "text/html;profile=mcp-app",
                "text": "<!doctype html><html><body>Hi</body></html>",
                "_meta": {
                    "ui": {
                        "prefersBorder": false,
                        "domain": "demo.example",
                        "csp": {
                            "connectDomains": ["https://api.example.com"],
                            "resourceDomains": ["https://cdn.example.com"]
                        },
                        "permissions": { "clipboardWrite": {} }
                    }
                }
            }]
        });
        let res = parse_ui_resource("ui://demo/app.html", &raw).expect("valid");
        assert_eq!(res.mime_type, MCP_APP_MIME);
        assert_eq!(res.prefers_border, Some(false));
        assert_eq!(res.domain.as_deref(), Some("demo.example"));
        assert_eq!(res.csp.connect_domains, vec!["https://api.example.com"]);
        assert_eq!(res.csp.resource_domains, vec!["https://cdn.example.com"]);
        assert!(res.permissions.contains_key("clipboardWrite"));

        assert!(parse_ui_resource("https://demo/app.html", &raw).is_err());
    }

    #[test]
    fn empty_visibility_array_means_hidden_from_both_model_and_app() {
        let hidden = json!({
            "name": "internal_only",
            "_meta": {
                "ui": {
                    "resourceUri": "ui://demo/internal.html",
                    "visibility": []
                }
            }
        });
        let info = parse_tool_info(&hidden).expect("parsed");
        assert!(info.visibility.is_empty());
        assert!(!info.app_visible());
        assert!(!info.model_visible());
        assert!(!is_model_visible(&hidden));

        let app_only = json!({
            "name": "app_refresh",
            "_meta": { "ui": { "visibility": ["app"] } }
        });
        let app_info = parse_tool_info(&app_only).expect("parsed");
        assert!(app_info.app_visible());
        assert!(!app_info.model_visible());
        assert!(!is_model_visible(&app_only));

        let default_tool = json!({ "name": "plain_tool" });
        let default_info = parse_tool_info(&default_tool).expect("parsed");
        assert!(default_info.app_visible());
        assert!(default_info.model_visible());
        assert!(is_model_visible(&default_tool));
    }

    #[test]
    fn validate_resource_uri_rejects_bad_or_dangerous_uris() {
        for good in [
            "ui://demo/app.html",
            "https://example.com/resource",
            "postgres://db/schema/users",
            "resource://items/42",
        ] {
            assert!(validate_resource_uri(good).is_ok(), "{good} should pass");
        }
        for bad in [
            "",
            "   ",
            "no-scheme",
            "ui://bad\nnewline",
            "ui://bad\0nul",
            "javascript:alert(1)",
            "JAVASCRIPT:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<h1>hi</h1>",
            "vbscript:msgbox(1)",
            "blob:https://example.com/123",
            "about:blank",
            "123://bad-scheme-start",
        ] {
            assert!(
                matches!(
                    validate_resource_uri(bad),
                    Err(McpClientError::BadRequest(_))
                ),
                "{bad:?} should be rejected as BadRequest"
            );
        }
    }

    #[test]
    fn validate_raw_resource_payload_enforces_10_mib_cap() {
        let small = json!({ "contents": [{ "uri": "resource://ok", "text": "hello" }] });
        assert!(validate_raw_resource_payload("resource://ok", &small).is_ok());

        let huge_text = "x".repeat(MAX_UI_RESOURCE_BYTES + 1);
        let huge = json!({ "contents": [{ "uri": "resource://huge", "text": huge_text }] });
        assert!(matches!(
            validate_raw_resource_payload("resource://huge", &huge),
            Err(McpClientError::Upstream(_))
        ));
    }
}
