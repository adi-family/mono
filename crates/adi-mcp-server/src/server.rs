//! MCP Streamable HTTP JSON-RPC 2.0 server dispatcher.

use std::collections::HashMap;
use std::sync::{Arc, RwLock};

use adi_agents::Agents;
use adi_config::Config;
use adi_projects::Projects;
use adi_tasks::Tasks;
use serde_json::{Value, json};

use crate::grant::GrantManifest;
use crate::knowledge::{AppKnowledgeClient, KnowledgeClient};
use crate::node_id;
use crate::protocol::{DEFAULT_PROTOCOL_VERSION, JsonRpcRequest, JsonRpcResponse};
use crate::tools::{self, ToolContext};

const SERVER_NAME: &str = "adi-mcp-server";
const SERVER_VERSION: &str = env!("CARGO_PKG_VERSION");

/// HTTP outcome for one MCP Streamable HTTP request.
#[derive(Debug, Clone)]
pub struct HttpOutcome {
    pub status: u16,
    /// `None` for notifications (`202 Accepted` with empty body).
    pub body: Option<Value>,
}

/// Stateless MCP JSON-RPC 2.0 request handler backed by local ADI stores.
#[derive(Debug, Clone)]
pub struct McpServer {
    agents: Agents,
    tasks: Tasks,
    projects: Projects,
    knowledge: Arc<dyn KnowledgeClient>,
    node_id: String,
    /// Negotiated widget MIME type per client key (`MCP_APP_MIME` vs legacy `SKYBRIDGE_MIME`).
    client_ui_mime: Arc<RwLock<HashMap<String, &'static str>>>,
}

fn negotiate_ui_mime(params: Option<&Value>) -> &'static str {
    let Some(caps) = params.and_then(|p| p.get("capabilities")) else {
        return crate::widgets::MCP_APP_MIME;
    };
    let ext = caps
        .get("extensions")
        .and_then(|e| e.get(crate::widgets::MCP_APP_EXTENSION));
    match ext {
        Some(ui_ext) => {
            let mimes = ui_ext.get("mimeTypes").and_then(Value::as_array);
            let supports_mcp_app = mimes.is_none_or(|arr| {
                arr.is_empty()
                    || arr
                        .iter()
                        .filter_map(Value::as_str)
                        .any(|m| m == crate::widgets::MCP_APP_MIME)
            });
            if supports_mcp_app {
                crate::widgets::MCP_APP_MIME
            } else {
                crate::widgets::SKYBRIDGE_MIME
            }
        }
        None => crate::widgets::SKYBRIDGE_MIME,
    }
}

impl McpServer {
    /// Construct a server targeting the standard ADI store and `adi-app`'s local knowledge API.
    #[must_use]
    pub fn open() -> Self {
        Self::with_config(Config::open(), Arc::new(AppKnowledgeClient::new()))
    }

    /// Construct a server with explicit [`Config`] and [`KnowledgeClient`].
    #[must_use]
    pub fn with_config(config: Config, knowledge: Arc<dyn KnowledgeClient>) -> Self {
        let nid = node_id::get_or_create(&config).unwrap_or_else(|_| "unknown-node".to_string());
        Self {
            agents: Agents::with_config(config.clone()),
            tasks: Tasks::with_config(config.clone()),
            projects: Projects::with_config(config),
            knowledge,
            node_id: nid,
            client_ui_mime: Arc::new(RwLock::new(HashMap::new())),
        }
    }

    /// This installation's MCP bridge node id.
    #[must_use]
    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    fn ui_mime_for(&self, grant: &GrantManifest) -> &'static str {
        let key = if grant.client.trim().is_empty() {
            "default"
        } else {
            grant.client.trim()
        };
        self.client_ui_mime
            .read()
            .ok()
            .and_then(|map| map.get(key).copied())
            .unwrap_or(crate::widgets::MCP_APP_MIME)
    }

    fn set_ui_mime_for(&self, grant: &GrantManifest, mime: &'static str) {
        let key = if grant.client.trim().is_empty() {
            "default".to_string()
        } else {
            grant.client.trim().to_string()
        };
        if let Ok(mut map) = self.client_ui_mime.write() {
            map.insert(key, mime);
        }
    }

    /// Process one raw Streamable HTTP JSON-RPC 2.0 body under `grant`.
    #[must_use]
    #[allow(clippy::too_many_lines)]
    pub fn handle_json(&self, body: &Value, grant: &GrantManifest) -> HttpOutcome {
        let req: JsonRpcRequest = match serde_json::from_value(body.clone()) {
            Ok(req) => req,
            Err(e) => {
                return HttpOutcome {
                    status: 400,
                    body: Some(
                        serde_json::to_value(JsonRpcResponse::err(
                            Value::Null,
                            -32700,
                            format!("invalid JSON-RPC request: {e}"),
                        ))
                        .unwrap_or(Value::Null),
                    ),
                };
            }
        };

        // Notifications have no `id` and must return 202 Accepted with an empty body.
        let Some(id) = req.id else {
            return HttpOutcome {
                status: 202,
                body: None,
            };
        };

        let response = match req.method.as_str() {
            "initialize" => {
                let protocol = req
                    .params
                    .as_ref()
                    .and_then(|p| p.get("protocolVersion"))
                    .and_then(Value::as_str)
                    .filter(|v| !v.is_empty())
                    .unwrap_or(DEFAULT_PROTOCOL_VERSION);
                let negotiated_mime = negotiate_ui_mime(req.params.as_ref());
                self.set_ui_mime_for(grant, negotiated_mime);
                let mut capabilities = json!({
                    "tools": { "listChanged": false },
                    "resources": { "listChanged": false },
                });
                if negotiated_mime == crate::widgets::MCP_APP_MIME {
                    capabilities["extensions"] = json!({
                        crate::widgets::MCP_APP_EXTENSION: {
                            "mimeTypes": [crate::widgets::MCP_APP_MIME],
                        }
                    });
                }
                JsonRpcResponse::ok(
                    id,
                    json!({
                        "protocolVersion": protocol,
                        "capabilities": capabilities,
                        "serverInfo": {
                            "name": SERVER_NAME,
                            "version": SERVER_VERSION,
                        },
                        "instructions": "You are connected to the user's local ADI workspace. Use read-only tools first, respect project and agent scopes, and poll `adi_agent_status` when `adi_agent_send` returns `status: \"running\"`.",
                    }),
                )
            }
            "ping" => JsonRpcResponse::ok(id, json!({})),
            "tools/list" => {
                let list = tools::list_for_grant(grant);
                JsonRpcResponse::ok(id, json!({ "tools": list }))
            }
            "tools/call" => {
                let params = req.params.unwrap_or_else(|| json!({}));
                let Some(tool_name) = params.get("name").and_then(Value::as_str) else {
                    return HttpOutcome {
                        status: 200,
                        body: Some(
                            serde_json::to_value(JsonRpcResponse::err(
                                id,
                                -32602,
                                "missing `params.name`",
                            ))
                            .unwrap_or(Value::Null),
                        ),
                    };
                };
                let args = params
                    .get("arguments")
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                let ctx = ToolContext {
                    agents: &self.agents,
                    tasks: &self.tasks,
                    projects: &self.projects,
                    knowledge: self.knowledge.as_ref(),
                    node_id: &self.node_id,
                };
                let result = tools::call_tool(&ctx, grant, tool_name, &args);
                JsonRpcResponse::ok(id, serde_json::to_value(result).unwrap_or(Value::Null))
            }
            "resources/list" => {
                let mime = self.ui_mime_for(grant);
                JsonRpcResponse::ok(
                    id,
                    json!({ "resources": crate::widgets::list_resources_for_mime(mime) }),
                )
            }
            "resources/read" => {
                let uri = req
                    .params
                    .as_ref()
                    .and_then(|p| p.get("uri"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                let mime = self.ui_mime_for(grant);
                match crate::widgets::read_resource_for_mime(uri, mime) {
                    Some(content) => JsonRpcResponse::ok(id, content),
                    None => JsonRpcResponse::err(id, -32602, format!("resource not found: {uri}")),
                }
            }
            other => JsonRpcResponse::err(id, -32601, format!("method not found: {other}")),
        };

        HttpOutcome {
            status: 200,
            body: Some(serde_json::to_value(response).unwrap_or(Value::Null)),
        }
    }
}
