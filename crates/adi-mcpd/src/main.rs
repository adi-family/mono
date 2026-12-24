//! The local MCP server daemon (`adi-mcpd`). Hive owns this process, its port, and its
//! internal hostname (`mcp.<domain>`).
//!
//! Serves two surfaces:
//! 1. Outbound WebSocket bridge to `https://mcp.withadi.dev` (`LiveBridge`) so `ChatGPT` reaches
//!    this local machine behind NAT without port-forwarding.
//! 2. Direct `POST /mcp` Streamable HTTP endpoint (for Phase 0 Cloudflare Tunnel / `ChatGPT`
//!    Developer Mode testing and self-hosted HTTPS proxies) + `/api/mcp-bridge/*` control API.

use std::net::{Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use adi_config::Config;
use adi_mcp_server::{
    GrantManifest, Grants, LiveBridge, McpServer, approve_session_with_router,
    detach_grant_node_on_router, fetch_authorize_session, invite_node_on_router,
    join_grant_on_router, list_grant_nodes_on_router, new_grant_id, pair_with_router,
    revoke_on_router, service, token,
};
use adi_secrets::Secrets;
use adi_webapp_api::handlers::Response;
use adi_webapp_api::{handlers, http, origin};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt as _;
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::Mutex;
use tracing::{info, warn};

struct Service {
    server: McpServer,
    grants: Grants,
    secrets: Secrets,
    bridge: LiveBridge,
    router_url: String,
    local_token: Option<String>,
    dev_allow_unauth: bool,
    mutations: Mutex<()>,
}

#[derive(Debug, Deserialize)]
struct SaveGrantBody {
    #[serde(default)]
    id: Option<String>,
    manifest: GrantManifest,
}

#[derive(Debug, Deserialize)]
struct PairRequestBody {
    #[serde(default)]
    id: Option<String>,
    #[serde(default)]
    node_name: Option<String>,
    #[serde(default)]
    manifest: GrantManifest,
}

#[derive(Debug, Deserialize)]
struct ApproveSessionBody {
    session_id: String,
    #[serde(default)]
    node_name: Option<String>,
    #[serde(default)]
    manifest: GrantManifest,
}

#[derive(Debug, Deserialize)]
struct InviteRequestBody {
    grant_id: String,
}

#[derive(Debug, Deserialize)]
struct JoinRequestBody {
    join_code: String,
    #[serde(default)]
    node_name: Option<String>,
    #[serde(default)]
    is_default: bool,
    #[serde(default)]
    manifest: GrantManifest,
}

#[derive(Debug, Deserialize)]
struct PauseGrantBody {
    id: String,
    paused: bool,
}

#[derive(Debug, Deserialize)]
struct DeleteGrantBody {
    id: String,
}

#[derive(Debug, Deserialize)]
struct DetachNodeBody {
    grant_id: String,
    node_id: String,
}

impl Service {
    fn new(config: Config) -> Self {
        let knowledge = Arc::new(adi_mcp_server::AppKnowledgeClient::new());
        let local_token = std::env::var("ADI_MCP_LOCAL_TOKEN")
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty());
        let dev_allow_unauth = std::env::var("ADI_MCP_DEV_ALLOW_UNAUTH")
            .ok()
            .is_some_and(|v| matches!(v.trim(), "1" | "true" | "yes"));
        Self {
            server: McpServer::with_config(config.clone(), knowledge),
            grants: Grants::with_config(config.clone()),
            secrets: Secrets::with_config(config),
            bridge: LiveBridge::default(),
            router_url: service::router_url(),
            local_token,
            dev_allow_unauth,
            mutations: Mutex::new(()),
        }
    }

    /// Restore outbound WebSocket bridge if this node has a saved router token.
    async fn reconcile_bridge(self: &Arc<Self>) {
        let secrets = self.secrets.clone();
        let saved_token = tokio::task::spawn_blocking(move || token::load(&secrets))
            .await
            .ok()
            .and_then(Result::ok)
            .flatten();
        if let Some(node_token) = saved_token {
            self.bridge
                .ensure(
                    self.router_url.clone(),
                    node_token,
                    self.server.clone(),
                    self.grants.clone(),
                )
                .await;
        }
    }

    async fn answer(self: &Arc<Self>, req: http::Request) -> HttpReply {
        let route = req.route_path();

        if req.method == "GET" && matches!(route, "/health" | "/api/health") {
            let connected = self.bridge.is_connected().await;
            return HttpReply::json(handlers::ok_json(&json!({
                "ok": true,
                "service": "adi-mcpd",
                "url": service::url(),
                "node_id": self.server.node_id(),
                "router_url": self.router_url,
                "connected": connected,
                "pid": std::process::id(),
            })));
        }

        if route == "/mcp" {
            return self.handle_mcp(&req).await;
        }

        if let Err(refusal) = origin::check(&req) {
            return HttpReply::json(handlers::error(refusal.status, &refusal.message));
        }

        if req.method == "GET" && route == "/api/mcp-bridge/status" {
            let connected = self.bridge.is_connected().await;
            let svc = Arc::clone(self);
            let (grants_count, has_token) = tokio::task::spawn_blocking(move || {
                let count = svc.grants.list().map_or(0, |g| g.len());
                let has = token::load(&svc.secrets).ok().flatten().is_some();
                (count, has)
            })
            .await
            .unwrap_or((0, false));
            return HttpReply::json(handlers::ok_json(&json!({
                "ok": true,
                "node_id": self.server.node_id(),
                "router_url": self.router_url,
                "mcp_url": format!("{}/mcp", self.router_url.trim_end_matches('/')),
                "local_url": format!("{}/mcp", service::url()),
                "connected": connected,
                "has_token": has_token,
                "grants_count": grants_count,
            })));
        }

        let _mutation = if req.method == "POST" {
            Some(self.mutations.lock().await)
        } else {
            None
        };

        if req.method == "POST" && route == "/api/mcp-bridge/pair" {
            return self.handle_pair(&req).await;
        }
        if req.method == "POST" && route == "/api/mcp-bridge/approve-session" {
            return self.handle_approve_session(&req).await;
        }
        if req.method == "POST" && route == "/api/mcp-bridge/join" {
            return self.handle_join(&req).await;
        }
        if req.method == "POST" && route == "/api/mcp-bridge/grants/revoke" {
            return self.handle_revoke(&req).await;
        }

        let svc = Arc::clone(self);
        let resp = tokio::task::spawn_blocking(move || svc.dispatch_control(&req))
            .await
            .unwrap_or_else(|e| handlers::error(500, &format!("mcp-bridge request failed: {e}")));
        HttpReply::json(resp)
    }

    async fn handle_pair(self: &Arc<Self>, req: &http::Request) -> HttpReply {
        let body: PairRequestBody = match serde_json::from_slice(&req.body) {
            Ok(v) => v,
            Err(e) => {
                return HttpReply::json(handlers::error(
                    400,
                    &format!("invalid pair request: {e}"),
                ));
            }
        };
        let svc = Arc::clone(self);
        let result = tokio::task::spawn_blocking(move || -> adi_mcp_server::Result<_> {
            let id = body
                .id
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map_or_else(new_grant_id, ToString::to_string);
            let mut manifest = body.manifest;
            if manifest.label.trim().is_empty() {
                manifest.label = "ChatGPT".to_string();
            }
            let node_name = body
                .node_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map_or_else(service::default_node_name, ToString::to_string);
            let previous = svc.grants.get(&id)?;
            let existing_token = token::load(&svc.secrets).ok().flatten();
            let saved = svc.grants.save(&id, manifest)?;
            let scopes = saved.manifest.scope_string();
            let pair = match pair_with_router(
                &svc.router_url,
                svc.server.node_id(),
                &node_name,
                &saved.id,
                &saved.manifest.label,
                &scopes,
                existing_token.as_deref(),
            ) {
                Ok(pair) => pair,
                Err(err) => {
                    if let Some(prev) = previous {
                        let _ = svc.grants.save(&id, prev.manifest);
                    } else {
                        let _ = svc.grants.delete(&saved.id);
                    }
                    return Err(err);
                }
            };
            token::save(&svc.secrets, &pair.node_token)?;
            Ok((saved, pair))
        })
        .await;

        match result {
            Ok(Ok((grant, pair))) => {
                self.bridge
                    .ensure(
                        self.router_url.clone(),
                        pair.node_token,
                        self.server.clone(),
                        self.grants.clone(),
                    )
                    .await;
                HttpReply::json(handlers::ok_json(&json!({
                    "pairing_code": pair.pairing_code,
                    "grant_id": pair.grant_id,
                    "expires_in": pair.expires_in,
                    "mcp_url": pair.mcp_url,
                    "grant": grant,
                })))
            }
            Ok(Err(e)) => HttpReply::json(handlers::error(502, &e.to_string())),
            Err(e) => HttpReply::json(handlers::error(500, &format!("pair task failed: {e}"))),
        }
    }

    async fn handle_approve_session(self: &Arc<Self>, req: &http::Request) -> HttpReply {
        let body: ApproveSessionBody = match serde_json::from_slice(&req.body) {
            Ok(v) => v,
            Err(e) => {
                return HttpReply::json(handlers::error(
                    400,
                    &format!("invalid approve-session request: {e}"),
                ));
            }
        };
        let session_id = body.session_id.trim().to_string();
        if session_id.is_empty() {
            return HttpReply::json(handlers::error(400, "session_id is required"));
        }
        let svc = Arc::clone(self);
        let result = tokio::task::spawn_blocking(move || -> adi_mcp_server::Result<_> {
            let id = new_grant_id();
            let mut manifest = body.manifest;
            if manifest.label.trim().is_empty() {
                manifest.label = "ChatGPT".to_string();
            }
            manifest.linked = true;
            let node_name = body
                .node_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map_or_else(service::default_node_name, ToString::to_string);
            let existing_token = token::load(&svc.secrets).ok().flatten();
            let saved = svc.grants.save(&id, manifest)?;
            let scopes = saved.manifest.scope_string();
            let pair = match approve_session_with_router(
                &svc.router_url,
                &session_id,
                svc.server.node_id(),
                &node_name,
                &saved.id,
                &saved.manifest.label,
                &scopes,
                existing_token.as_deref(),
            ) {
                Ok(pair) => pair,
                Err(err) => {
                    let _ = svc.grants.delete(&saved.id);
                    return Err(err);
                }
            };
            token::save(&svc.secrets, &pair.node_token)?;
            let complete_url = format!(
                "{}/oauth/authorize/complete?session={session_id}",
                svc.router_url.trim_end_matches('/')
            );
            Ok((saved, pair, complete_url))
        })
        .await;

        match result {
            Ok(Ok((grant, pair, complete_url))) => {
                self.bridge
                    .ensure(
                        self.router_url.clone(),
                        pair.node_token,
                        self.server.clone(),
                        self.grants.clone(),
                    )
                    .await;
                HttpReply::json(handlers::ok_json(&json!({
                    "grant_id": pair.grant_id,
                    "complete_url": complete_url,
                    "mcp_url": pair.mcp_url,
                    "grant": grant,
                })))
            }
            Ok(Err(adi_mcp_server::Error::NotFound(msg))) => {
                HttpReply::json(handlers::error(404, &msg))
            }
            Ok(Err(adi_mcp_server::Error::InvalidArguments(msg))) => {
                HttpReply::json(handlers::error(400, &msg))
            }
            Ok(Err(e)) => HttpReply::json(handlers::error(502, &e.to_string())),
            Err(e) => HttpReply::json(handlers::error(
                500,
                &format!("approve-session task failed: {e}"),
            )),
        }
    }

    async fn handle_join(self: &Arc<Self>, req: &http::Request) -> HttpReply {
        let body: JoinRequestBody = match serde_json::from_slice(&req.body) {
            Ok(v) => v,
            Err(e) => {
                return HttpReply::json(handlers::error(
                    400,
                    &format!("invalid join request: {e}"),
                ));
            }
        };
        let svc = Arc::clone(self);
        let result = tokio::task::spawn_blocking(move || -> adi_mcp_server::Result<_> {
            let node_name = body
                .node_name
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map_or_else(service::default_node_name, ToString::to_string);
            let existing_token = token::load(&svc.secrets).ok().flatten();
            let joined = join_grant_on_router(
                &svc.router_url,
                body.join_code.trim(),
                svc.server.node_id(),
                &node_name,
                body.is_default,
                existing_token.as_deref(),
            )?;
            token::save(&svc.secrets, &joined.node_token)?;
            let mut manifest = body.manifest;
            if manifest.label.trim().is_empty() {
                manifest.label = format!("ChatGPT ({})", joined.node_name);
            }
            manifest.linked = true;
            let saved = svc.grants.save(&joined.grant_id, manifest)?;
            Ok((saved, joined))
        })
        .await;

        match result {
            Ok(Ok((grant, joined))) => {
                self.bridge
                    .ensure(
                        self.router_url.clone(),
                        joined.node_token,
                        self.server.clone(),
                        self.grants.clone(),
                    )
                    .await;
                HttpReply::json(handlers::ok_json(&json!({
                    "grant_id": joined.grant_id,
                    "node_id": joined.node_id,
                    "node_name": joined.node_name,
                    "mcp_url": joined.mcp_url,
                    "grant": grant,
                })))
            }
            Ok(Err(e)) => HttpReply::json(handlers::error(502, &e.to_string())),
            Err(e) => HttpReply::json(handlers::error(500, &format!("join task failed: {e}"))),
        }
    }

    async fn handle_revoke(self: &Arc<Self>, req: &http::Request) -> HttpReply {
        let body: DeleteGrantBody = match serde_json::from_slice(&req.body) {
            Ok(v) => v,
            Err(e) => {
                return HttpReply::json(handlers::error(400, &format!("invalid request: {e}")));
            }
        };
        let id = body.id.trim().to_string();
        let svc = Arc::clone(self);
        let result =
            tokio::task::spawn_blocking(move || -> adi_mcp_server::Result<(bool, bool)> {
                let node_token = token::load(&svc.secrets).ok().flatten();
                revoke_on_router(
                    &svc.router_url,
                    node_token.as_deref(),
                    &id,
                    svc.server.node_id(),
                );
                let deleted = svc.grants.delete(&id)?;
                let no_grants_left = svc.grants.list().is_ok_and(|g| g.is_empty());
                Ok((deleted, no_grants_left))
            })
            .await;

        match result {
            Ok(Ok((deleted, no_grants_left))) => {
                if no_grants_left {
                    self.bridge.stop().await;
                }
                HttpReply::json(handlers::ok_json(&json!({ "deleted": deleted })))
            }
            Ok(Err(e)) => HttpReply::json(handlers::error(400, &e.to_string())),
            Err(e) => HttpReply::json(handlers::error(500, &format!("revoke task failed: {e}"))),
        }
    }

    async fn handle_mcp(self: &Arc<Self>, req: &http::Request) -> HttpReply {
        if req.method == "OPTIONS" {
            return HttpReply::empty_cors(204);
        }
        if req.method != "POST" {
            return HttpReply::json_cors(handlers::error(
                405,
                "Streamable HTTP MCP endpoint expects POST /mcp",
            ));
        }

        let grant = match self.authorize_local_mcp(req) {
            Ok(grant) => grant,
            Err(resp) => return HttpReply::json_cors(resp),
        };

        let body: Value = match serde_json::from_slice(&req.body) {
            Ok(val) => val,
            Err(e) => {
                return HttpReply::json_cors(Response {
                    status: 400,
                    body: json!({
                        "jsonrpc": "2.0",
                        "id": null,
                        "error": { "code": -32700, "message": format!("parse error: {e}") }
                    })
                    .to_string(),
                });
            }
        };

        let svc = Arc::clone(self);
        let outcome = tokio::task::spawn_blocking(move || svc.server.handle_json(&body, &grant))
            .await
            .unwrap_or_else(|e| adi_mcp_server::HttpOutcome {
                status: 500,
                body: Some(json!({
                    "jsonrpc": "2.0",
                    "id": null,
                    "error": { "code": -32603, "message": format!("internal error: {e}") }
                })),
            });

        match outcome.body {
            Some(val) => HttpReply::json_cors(Response {
                status: outcome.status,
                body: val.to_string(),
            }),
            None => HttpReply::empty_cors(outcome.status),
        }
    }

    fn authorize_local_mcp(&self, req: &http::Request) -> Result<GrantManifest, Response> {
        if let Some(expected) = &self.local_token {
            let bearer = req
                .header("authorization")
                .and_then(|v| {
                    v.strip_prefix("Bearer ")
                        .or_else(|| v.strip_prefix("bearer "))
                })
                .map(str::trim);
            if bearer != Some(expected.as_str()) {
                return Err(handlers::error(401, "missing or invalid bearer token"));
            }
        } else if !self.dev_allow_unauth {
            return Err(handlers::error(
                401,
                "local /mcp requires ADI_MCP_LOCAL_TOKEN or ADI_MCP_DEV_ALLOW_UNAUTH=1",
            ));
        }

        if let Some(grant_id) = req
            .header("x-adi-grant-id")
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            return self
                .grants
                .require(grant_id)
                .map(|g| g.manifest)
                .map_err(|e| handlers::error(403, &e.to_string()));
        }

        Ok(GrantManifest::local_dev())
    }

    fn dispatch_control(&self, req: &http::Request) -> Response {
        match (req.method.as_str(), req.route_path()) {
            ("GET", "/api/mcp-bridge/grants") => match self.grants.list() {
                Ok(grants) => handlers::ok_json(&json!({ "grants": grants })),
                Err(e) => handlers::error(500, &e.to_string()),
            },
            ("POST", "/api/mcp-bridge/invite") => {
                let body: InviteRequestBody = match serde_json::from_slice(&req.body) {
                    Ok(v) => v,
                    Err(e) => return handlers::error(400, &format!("invalid request: {e}")),
                };
                let Ok(Some(node_token)) = token::load(&self.secrets) else {
                    return handlers::error(
                        400,
                        "this node has no mcp-router token yet; pair a grant first",
                    );
                };
                match invite_node_on_router(&self.router_url, &node_token, body.grant_id.trim()) {
                    Ok(invite) => handlers::ok_json(&invite),
                    Err(e) => handlers::error(502, &e.to_string()),
                }
            }
            ("GET", "/api/mcp-bridge/session") => {
                let Some(session_id) = req
                    .query_param("id")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                else {
                    return handlers::error(400, "query parameter `id` is required");
                };
                match fetch_authorize_session(&self.router_url, &session_id) {
                    Ok(info) => handlers::ok_json(&info),
                    Err(adi_mcp_server::Error::NotFound(msg)) => handlers::error(404, &msg),
                    Err(adi_mcp_server::Error::InvalidArguments(msg)) => handlers::error(400, &msg),
                    Err(e) => handlers::error(502, &e.to_string()),
                }
            }
            ("GET", "/api/mcp-bridge/nodes") => {
                let Some(grant_id) = req
                    .query_param("grant_id")
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                else {
                    return handlers::error(400, "query parameter `grant_id` is required");
                };
                let Ok(Some(node_token)) = token::load(&self.secrets) else {
                    return handlers::ok_json(&json!({ "grant_id": grant_id, "nodes": [] }));
                };
                match list_grant_nodes_on_router(&self.router_url, &node_token, &grant_id) {
                    Ok(nodes) => {
                        handlers::ok_json(&json!({ "grant_id": grant_id, "nodes": nodes }))
                    }
                    Err(e) => handlers::error(502, &e.to_string()),
                }
            }
            ("POST", "/api/mcp-bridge/nodes/detach") => {
                let body: DetachNodeBody = match serde_json::from_slice(&req.body) {
                    Ok(v) => v,
                    Err(e) => return handlers::error(400, &format!("invalid request: {e}")),
                };
                let grant_id = body.grant_id.trim();
                let target_node_id = body.node_id.trim();
                if grant_id.is_empty() || target_node_id.is_empty() {
                    return handlers::error(400, "grant_id and node_id are required");
                }
                let Ok(Some(node_token)) = token::load(&self.secrets) else {
                    return handlers::error(
                        400,
                        "this node has no mcp-router token yet; pair a grant first",
                    );
                };
                match detach_grant_node_on_router(
                    &self.router_url,
                    &node_token,
                    grant_id,
                    target_node_id,
                ) {
                    Ok(detached) => handlers::ok_json(&json!({
                        "detached": detached,
                        "grant_id": grant_id,
                        "node_id": target_node_id,
                    })),
                    Err(e) => handlers::error(502, &e.to_string()),
                }
            }
            ("POST", "/api/mcp-bridge/grants/save") => {
                let body: SaveGrantBody = match serde_json::from_slice(&req.body) {
                    Ok(v) => v,
                    Err(e) => return handlers::error(400, &format!("invalid request: {e}")),
                };
                let id = body
                    .id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map_or_else(new_grant_id, ToString::to_string);
                match self.grants.save(&id, body.manifest) {
                    Ok(saved) => handlers::ok_json(&saved),
                    Err(e) => handlers::error(400, &e.to_string()),
                }
            }
            ("POST", "/api/mcp-bridge/grants/pause") => {
                let body: PauseGrantBody = match serde_json::from_slice(&req.body) {
                    Ok(v) => v,
                    Err(e) => return handlers::error(400, &format!("invalid request: {e}")),
                };
                match self.grants.set_paused(body.id.trim(), body.paused) {
                    Ok(saved) => handlers::ok_json(&saved),
                    Err(e) => handlers::error(404, &e.to_string()),
                }
            }
            _ => handlers::error(404, "no such mcp-bridge endpoint"),
        }
    }
}

const MCP_CORS_HEADERS: &str = "Access-Control-Allow-Origin: *\r\n\
Access-Control-Allow-Methods: GET, POST, DELETE, OPTIONS\r\n\
Access-Control-Allow-Headers: Authorization, Content-Type, Accept, Mcp-Session-Id, X-Adi-Grant-Id\r\n";

struct HttpReply {
    status: u16,
    body: Option<String>,
    cors: bool,
}

impl HttpReply {
    fn json(resp: Response) -> Self {
        Self {
            status: resp.status,
            body: Some(resp.body),
            cors: false,
        }
    }

    fn json_cors(resp: Response) -> Self {
        Self {
            status: resp.status,
            body: Some(resp.body),
            cors: true,
        }
    }

    fn empty_cors(status: u16) -> Self {
        Self {
            status,
            body: None,
            cors: true,
        }
    }
}

fn listen_addr(port: Option<&str>) -> anyhow::Result<SocketAddr> {
    let port: u16 = port
        .ok_or_else(|| anyhow::anyhow!("PORT is required; start adi-mcpd through Hive"))?
        .parse()
        .map_err(|_| anyhow::anyhow!("PORT must be a TCP port assigned by Hive"))?;
    anyhow::ensure!(
        port != 0,
        "PORT must be a nonzero TCP port assigned by Hive"
    );
    Ok(SocketAddr::from((Ipv4Addr::LOCALHOST, port)))
}

fn status_reason(status: u16) -> &'static str {
    match status {
        200 => "OK",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        500 => "Internal Server Error",
        502 => "Bad Gateway",
        _ => "OK",
    }
}

async fn write_empty(stream: &mut TcpStream, status: u16, cors: bool) -> anyhow::Result<()> {
    let reason = status_reason(status);
    let extra = if cors { MCP_CORS_HEADERS } else { "" };
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\n{extra}Content-Length: 0\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(head.as_bytes()).await?;
    stream.flush().await?;
    Ok(())
}

async fn write_json_cors(stream: &mut TcpStream, status: u16, body: &str) -> anyhow::Result<()> {
    let reason = status_reason(status);
    let head = format!(
        "HTTP/1.1 {status} {reason}\r\n{MCP_CORS_HEADERS}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        body.len()
    );
    stream.write_all(head.as_bytes()).await?;
    stream.write_all(body.as_bytes()).await?;
    stream.flush().await?;
    Ok(())
}

async fn serve(mut stream: TcpStream, service: Arc<Service>) -> anyhow::Result<()> {
    let Some(req) = http::read_request(&mut stream).await? else {
        return Ok(());
    };
    let reply = service.answer(req).await;
    match reply.body {
        Some(body) if reply.cors => write_json_cors(&mut stream, reply.status, &body).await,
        Some(body) => http::write_json(&mut stream, reply.status, &body).await,
        None => write_empty(&mut stream, reply.status, reply.cors).await,
    }
}

/// How long the accept loop waits after a failed `accept`. The usual cause is a process out of
/// descriptors, and what a loop that went straight back would do then depends on the system. Linux
/// leaves the connection queued, so it would fail on the same one over and over at full speed.
/// macOS throws the connection away, so it would lose every client in the queue within a moment.
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(100);

/// Pass each connection `accept` yields to `hand_off`, until `shutdown` resolves.
///
/// A failed `accept` is logged and waited out, never returned: it says something about one client
/// or one moment, and leaving the loop over it would end every bridge session in the process.
///
/// `shutdown` is one future for the life of the loop rather than something to call on each pass.
/// Tokio drops a signal that arrives while nothing is subscribed to it, so a subscription renewed
/// every pass loses a SIGTERM that lands between two of them, or in the pause.
///
/// `accept` is a parameter because a test has no other way to make it fail.
async fn accept_until<T>(
    shutdown: impl Future<Output = ()>,
    accept: impl AsyncFn() -> std::io::Result<T>,
    hand_off: impl Fn(T),
) {
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            // The shutdown first: while every `accept` fails at once, a random pick could leave it
            // unread for several pauses in a row.
            biased;
            () = &mut shutdown => return,
            accepted = accept() => match accepted {
                Ok(connection) => hand_off(connection),
                Err(error) => {
                    warn!(%error, "accept failed");
                    tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                }
            },
        }
    }
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    use tracing_subscriber::prelude::*;

    // launchd starts a service with 256 descriptors, and here sockets and SQLite files both come
    // out of them. First thing, because an agent launched from here inherits the limit in force.
    let fd_limit = adi_osext::raise_fd_limit();

    tracing_subscriber::registry()
        .with(
            tracing_subscriber::fmt::layer()
                .with_target(false)
                .with_filter(
                    tracing_subscriber::EnvFilter::try_from_default_env()
                        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
                ),
        )
        .with(adi_events::diagnostics::DiagnosticLayer::new(
            adi_events::Events::open(),
            "adi-mcpd",
        ))
        .init();

    let addr = listen_addr(std::env::var("PORT").ok().as_deref())?;
    let listener = TcpListener::bind(addr).await?;
    let service = Arc::new(Service::new(Config::open()));
    service.reconcile_bridge().await;
    info!(
        %addr,
        url = %service::url(),
        node_id = %service.server.node_id(),
        fd_limit,
        "MCP bridge service listening"
    );

    accept_until(
        adi_osext::shutdown_signal(),
        || listener.accept(),
        |(stream, _)| {
            let svc = Arc::clone(&service);
            tokio::spawn(async move {
                if let Err(error) = serve(stream, svc).await {
                    warn!(%error, "mcpd HTTP connection failed");
                }
            });
        },
    )
    .await;
    service.bridge.stop().await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::cell::Cell;
    use std::io;
    use std::time::Instant;

    use tokio::sync::Notify;
    use tokio::time::timeout;

    use super::*;

    /// Ends a test whose loop never stops. One that works takes a fraction of a second.
    const GIVE_UP: Duration = Duration::from_secs(10);

    fn out_of_descriptors() -> io::Error {
        io::Error::other("too many open files")
    }

    #[tokio::test]
    async fn a_failed_accept_costs_a_pause_and_the_next_connection_is_served() {
        let (calls, served) = (Cell::new(0), Cell::new(0));
        let stop = Notify::new();
        let began = Instant::now();

        let serving = accept_until(
            stop.notified(),
            async || {
                calls.set(calls.get() + 1);
                match calls.get() {
                    1 | 2 => Err(out_of_descriptors()),
                    3 => Ok(()),
                    _ => std::future::pending().await,
                }
            },
            |()| {
                served.set(served.get() + 1);
                stop.notify_one();
            },
        );
        timeout(GIVE_UP, serving)
            .await
            .expect("the loop never stopped");

        assert_eq!(
            served.get(),
            1,
            "two failures must not cost the next client"
        );
        assert!(
            began.elapsed() >= 2 * ACCEPT_ERROR_BACKOFF,
            "each failure is followed by a pause"
        );
    }

    /// `notify_waiters` plays the signal: like tokio's, it reaches whoever is subscribed at that
    /// moment and nobody who subscribes afterwards.
    #[tokio::test]
    async fn a_sigterm_that_lands_in_the_pause_still_stops_the_loop() {
        let calls = Cell::new(0);
        let sigterm = Notify::new();

        let serving = accept_until(
            sigterm.notified(),
            async || {
                calls.set(calls.get() + 1);
                match calls.get() {
                    1 => Err(out_of_descriptors()),
                    // Not another failure: `timeout` cannot end a loop that never waits, so with
                    // the pause gone this test would hang instead of failing.
                    _ => std::future::pending().await,
                }
            },
            |()| {},
        );
        // Polled second, so it runs once the loop has first come to a wait.
        let signal = async {
            assert_eq!(calls.get(), 1, "the loop is in the pause after a failure");
            sigterm.notify_waiters();
        };
        timeout(GIVE_UP, async { tokio::join!(biased; serving, signal) })
            .await
            .expect("the SIGTERM was lost");

        assert_eq!(calls.get(), 1, "the loop stops when that pause is over");
    }
}
