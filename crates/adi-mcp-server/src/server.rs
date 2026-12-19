//! MCP Streamable HTTP JSON-RPC 2.0 server dispatcher.

use std::sync::Arc;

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
        }
    }

    /// This installation's MCP bridge node id.
    #[must_use]
    pub fn node_id(&self) -> &str {
        &self.node_id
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
                JsonRpcResponse::ok(
                    id,
                    json!({
                        "protocolVersion": protocol,
                        "capabilities": {
                            "tools": { "listChanged": false },
                            "resources": { "listChanged": false },
                        },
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
                JsonRpcResponse::ok(id, json!({ "resources": crate::widgets::list_resources() }))
            }
            "resources/read" => {
                let uri = req
                    .params
                    .as_ref()
                    .and_then(|p| p.get("uri"))
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                match crate::widgets::read_resource(uri) {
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
