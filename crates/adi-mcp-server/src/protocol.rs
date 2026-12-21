//! MCP JSON-RPC 2.0 wire types (Streamable HTTP) and `mcp-router` WebSocket RPC frames.

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Default MCP protocol version echoed when the client does not propose one.
pub const DEFAULT_PROTOCOL_VERSION: &str = "2025-11-25";

/// Incoming JSON-RPC 2.0 request or notification.
#[derive(Debug, Clone, Deserialize)]
pub struct JsonRpcRequest {
    pub jsonrpc: String,
    #[serde(default)]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default)]
    pub params: Option<Value>,
}

/// Outgoing JSON-RPC 2.0 error object.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcError {
    pub code: i32,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
}

/// Outgoing JSON-RPC 2.0 response.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JsonRpcResponse {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<JsonRpcError>,
}

impl JsonRpcResponse {
    /// Build a successful JSON-RPC 2.0 response.
    #[must_use]
    pub fn ok(id: Value, result: Value) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            id,
            result: Some(result),
            error: None,
        }
    }

    /// Build a JSON-RPC 2.0 error response.
    #[must_use]
    pub fn err(id: Value, code: i32, message: impl Into<String>) -> Self {
        Self {
            jsonrpc: "2.0".to_string(),
            id,
            result: None,
            error: Some(JsonRpcError {
                code,
                message: message.into(),
                data: None,
            }),
        }
    }
}

/// `OpenAI` Apps SDK & MCP 2025 tool annotations.
///
/// `OpenAI` and Anthropic directory reviews expect explicit boolean hints and a human-readable
/// `title` inside `annotations` on every tool.
#[allow(clippy::struct_excessive_bools)]
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAnnotations {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub read_only_hint: bool,
    pub destructive_hint: bool,
    pub open_world_hint: bool,
    pub idempotent_hint: bool,
}

/// One MCP tool descriptor returned by `tools/list`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDefinition {
    pub name: String,
    pub title: String,
    pub description: String,
    pub input_schema: Value,
    pub annotations: ToolAnnotations,
    #[serde(rename = "_meta", default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

/// One text content block inside `CallToolResult`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ContentBlock {
    #[serde(rename = "type")]
    pub kind: String,
    pub text: String,
}

/// MCP `tools/call` response carrying both human/LLM text (`content`) and machine-readable JSON
/// (`structuredContent` for `ChatGPT` Apps SDK widgets and structured consumers).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CallToolResult {
    pub content: Vec<ContentBlock>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub structured_content: Option<Value>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub is_error: bool,
}

impl CallToolResult {
    /// Successful tool result with both text summary and structured JSON payload.
    #[must_use]
    pub fn ok(summary: impl Into<String>, structured: Value) -> Self {
        Self {
            content: vec![ContentBlock {
                kind: "text".to_string(),
                text: summary.into(),
            }],
            structured_content: Some(structured),
            is_error: false,
        }
    }

    /// Graceful tool-level error returned to the model (`isError: true`).
    #[must_use]
    pub fn err(message: impl Into<String>) -> Self {
        Self {
            content: vec![ContentBlock {
                kind: "text".to_string(),
                text: message.into(),
            }],
            structured_content: None,
            is_error: true,
        }
    }
}

/// Frame sent from `apps/mcp-router` (Cloudflare Worker DO) to the local ADI node over WebSocket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum RouterRpcFrame {
    /// One tunneled MCP JSON-RPC HTTP body for a validated OAuth grant.
    RpcRequest {
        id: String,
        grant_id: String,
        #[serde(default)]
        scopes: String,
        body: Value,
    },
    /// Pairing confirmation emitted when a user enters this node's pairing code in `ChatGPT` OAuth.
    PairConfirmed {
        grant_id: String,
        client: String,
        label: String,
        scopes: String,
    },
    /// Heartbeat ping.
    Ping,
    /// Heartbeat pong (e.g. from Cloudflare DO WebSocket auto-response).
    Pong,
}

/// Frame sent from the local ADI node back to `apps/mcp-router` over WebSocket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NodeRpcFrame {
    /// Correlated MCP JSON-RPC response for [`RouterRpcFrame::RpcRequest`].
    RpcResponse {
        id: String,
        status: u16,
        #[serde(skip_serializing_if = "Option::is_none")]
        body: Option<Value>,
    },
    /// Heartbeat ping sent by the node to detect half-open tunnels.
    Ping,
    /// Heartbeat pong.
    Pong,
}
