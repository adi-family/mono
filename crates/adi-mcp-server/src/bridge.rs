//! Outbound WebSocket bridge to `apps/mcp-router` (`mcp.withadi.dev`), plus HTTP pairing and
//! revocation helpers.
//!
//! Keeps one persistent outbound WebSocket open from the local ADI node to its assigned
//! `NodeShard` Durable Object on Cloudflare, dispatching incoming [`RouterRpcFrame::RpcRequest`]
//! frames through [`McpServer`] under the local [`Grants`] policy store.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpStream;
use tokio::sync::{Mutex, mpsc, watch};
use tracing::{info, warn};

use crate::error::{Error, Result};
use crate::grant::Grants;
use crate::protocol::{NodeRpcFrame, RouterRpcFrame};
use crate::server::McpServer;
use crate::{tls, ws};

const INITIAL_BACKOFF: Duration = Duration::from_secs(1);
const MAX_BACKOFF: Duration = Duration::from_secs(30);
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const LIVENESS_TIMEOUT: Duration = Duration::from_secs(75);

/// Response from `POST <router>/node/pair`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairResponse {
    pub pairing_code: String,
    pub grant_id: String,
    pub node_token: String,
    pub expires_in: u64,
    pub mcp_url: String,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub complete_url: Option<String>,
}

/// Verified metadata for a pending browser OAuth handoff session (`GET <router>/oauth/session/:id`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AuthorizeSessionInfo {
    pub session_id: String,
    pub client_name: String,
    pub redirect_host: String,
    #[serde(default)]
    pub redirect_uri: Option<String>,
    #[serde(default)]
    pub state: Option<String>,
    pub scope: String,
    pub expires_in: u64,
    pub approved: bool,
}

/// Response from `POST <router>/grant/invite`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct InviteResponse {
    pub join_code: String,
    pub grant_id: String,
    pub expires_in: u64,
}

/// Response from `POST <router>/node/join`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinResponse {
    pub grant_id: String,
    pub node_id: String,
    pub node_name: String,
    pub node_token: String,
    pub mcp_url: String,
}

/// Live status of one ADI node attached to a multi-node `ChatGPT` grant.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GrantNodeInfo {
    pub node_id: String,
    pub node_name: String,
    pub is_default: bool,
    pub online: bool,
}

fn blocking_client() -> Result<reqwest::blocking::Client> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    reqwest::blocking::Client::builder()
        .timeout(HTTP_TIMEOUT)
        .build()
        .map_err(|e| Error::Upstream(e.to_string()))
}

/// Request a short-lived human-typable pairing code and node bridge token from `mcp-router`.
///
/// # Errors
/// Returns [`Error::Upstream`] when `mcp-router` is unreachable or rejects the request.
pub fn pair_with_router(
    router_url: &str,
    node_id: &str,
    node_name: &str,
    grant_id: &str,
    label: &str,
    scopes: &str,
    existing_node_token: Option<&str>,
) -> Result<PairResponse> {
    pair_request(
        router_url,
        node_id,
        node_name,
        grant_id,
        label,
        scopes,
        None,
        existing_node_token,
    )
}

/// Fetch verified metadata for a pending browser OAuth handoff session (`GET <router>/oauth/session/:id`).
///
/// # Errors
/// Returns [`Error::InvalidArguments`] for malformed IDs, [`Error::NotFound`] when expired/missing,
/// or [`Error::Upstream`] on transport errors.
pub fn fetch_authorize_session(router_url: &str, session_id: &str) -> Result<AuthorizeSessionInfo> {
    let clean = sanitize_session_id(session_id)?;
    let url = format!("{}/oauth/session/{clean}", router_url.trim_end_matches('/'));
    let resp = blocking_client()?
        .get(&url)
        .send()
        .map_err(|e| Error::Upstream(format!("calling {url}: {e}")))?;
    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| Error::Upstream(format!("reading {url}: {e}")))?;
    if status.as_u16() == 404 {
        return Err(Error::NotFound(
            "This authorization session expired or was already used.".to_string(),
        ));
    }
    if !status.is_success() {
        return Err(Error::Upstream(format!("{url} returned {status}: {text}")));
    }
    serde_json::from_str(&text)
        .map_err(|e| Error::Upstream(format!("invalid session response: {e}")))
}

/// Approve a pending browser OAuth handoff session server-to-server (`POST <router>/node/pair`
/// with `session_id`) so no pairing code ever needs to be typed or placed in a URL.
///
/// # Errors
/// Returns [`Error::InvalidArguments`], [`Error::NotFound`], or [`Error::Upstream`].
pub fn approve_session_with_router(
    router_url: &str,
    session_id: &str,
    node_id: &str,
    node_name: &str,
    grant_id: &str,
    label: &str,
    scopes: &str,
    existing_node_token: Option<&str>,
) -> Result<PairResponse> {
    let clean = sanitize_session_id(session_id)?;
    pair_request(
        router_url,
        node_id,
        node_name,
        grant_id,
        label,
        scopes,
        Some(clean),
        existing_node_token,
    )
}

fn sanitize_session_id(raw: &str) -> Result<&str> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > 128
        || !trimmed
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
    {
        return Err(Error::InvalidArguments(
            "invalid authorization session ID".to_string(),
        ));
    }
    Ok(trimmed)
}

#[allow(clippy::too_many_arguments)]
fn pair_request(
    router_url: &str,
    node_id: &str,
    node_name: &str,
    grant_id: &str,
    label: &str,
    scopes: &str,
    session_id: Option<&str>,
    existing_node_token: Option<&str>,
) -> Result<PairResponse> {
    let url = format!("{}/node/pair", router_url.trim_end_matches('/'));
    let mut payload = json!({
        "node_id": node_id,
        "node_name": node_name,
        "grant_id": grant_id,
        "label": label,
        "scopes": scopes,
    });
    if let Some(sid) = session_id {
        payload["session_id"] = json!(sid);
    }
    let mut req = blocking_client()?.post(&url).json(&payload);
    if let Some(tok) = existing_node_token.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(tok);
    }
    let resp = req
        .send()
        .map_err(|e| Error::Upstream(format!("calling {url}: {e}")))?;
    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| Error::Upstream(format!("reading {url}: {e}")))?;
    if status.as_u16() == 404 {
        return Err(Error::NotFound(
            "This authorization session expired or was already used.".to_string(),
        ));
    }
    if !status.is_success() {
        return Err(Error::Upstream(format!("{url} returned {status}: {text}")));
    }
    serde_json::from_str(&text).map_err(|e| Error::Upstream(format!("invalid pair response: {e}")))
}

/// Mint a one-time join code so a headless remote ADI server can attach to an existing grant.
///
/// # Errors
/// Returns [`Error::Upstream`] if `mcp-router` is unreachable or rejects the node token.
pub fn invite_node_on_router(
    router_url: &str,
    node_token: &str,
    grant_id: &str,
) -> Result<InviteResponse> {
    let url = format!("{}/grant/invite", router_url.trim_end_matches('/'));
    let resp = blocking_client()?
        .post(&url)
        .bearer_auth(node_token)
        .json(&json!({ "grant_id": grant_id }))
        .send()
        .map_err(|e| Error::Upstream(format!("calling {url}: {e}")))?;
    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| Error::Upstream(format!("reading {url}: {e}")))?;
    if !status.is_success() {
        return Err(Error::Upstream(format!("{url} returned {status}: {text}")));
    }
    serde_json::from_str(&text)
        .map_err(|e| Error::Upstream(format!("invalid invite response: {e}")))
}

/// Attach this (typically headless) ADI node to an existing grant using a one-time join code.
///
/// # Errors
/// Returns [`Error::Upstream`] if `mcp-router` rejects the join code.
pub fn join_grant_on_router(
    router_url: &str,
    join_code: &str,
    node_id: &str,
    node_name: &str,
    is_default: bool,
    existing_node_token: Option<&str>,
) -> Result<JoinResponse> {
    let url = format!("{}/node/join", router_url.trim_end_matches('/'));
    let mut req = blocking_client()?.post(&url).json(&json!({
        "join_code": join_code,
        "node_id": node_id,
        "node_name": node_name,
        "is_default": is_default,
    }));
    if let Some(tok) = existing_node_token.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(tok);
    }
    let resp = req
        .send()
        .map_err(|e| Error::Upstream(format!("calling {url}: {e}")))?;
    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| Error::Upstream(format!("reading {url}: {e}")))?;
    if !status.is_success() {
        return Err(Error::Upstream(format!("{url} returned {status}: {text}")));
    }
    serde_json::from_str(&text).map_err(|e| Error::Upstream(format!("invalid join response: {e}")))
}

/// List all ADI nodes attached to `grant_id` with live online/offline status from `mcp-router`.
///
/// # Errors
/// Returns [`Error::Upstream`] when `mcp-router` is unreachable or rejects the request.
pub fn list_grant_nodes_on_router(
    router_url: &str,
    node_token: &str,
    grant_id: &str,
) -> Result<Vec<GrantNodeInfo>> {
    let url = format!(
        "{}/grant/nodes?grant_id={grant_id}",
        router_url.trim_end_matches('/')
    );
    let resp = blocking_client()?
        .get(&url)
        .bearer_auth(node_token)
        .send()
        .map_err(|e| Error::Upstream(format!("calling {url}: {e}")))?;
    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| Error::Upstream(format!("reading {url}: {e}")))?;
    if !status.is_success() {
        return Err(Error::Upstream(format!("{url} returned {status}: {text}")));
    }
    let val: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| Error::Upstream(format!("invalid grant nodes response: {e}")))?;
    let raw = val.get("nodes").cloned().unwrap_or_else(|| json!([]));
    Ok(serde_json::from_value(raw)?)
}

/// Detach a single ADI node from `grant_id` on `mcp-router` (`POST /grant/nodes/detach`).
///
/// # Errors
/// Returns [`Error::Upstream`] when `mcp-router` is unreachable or rejects the request.
pub fn detach_grant_node_on_router(
    router_url: &str,
    node_token: &str,
    grant_id: &str,
    target_node_id: &str,
) -> Result<bool> {
    let url = format!("{}/grant/nodes/detach", router_url.trim_end_matches('/'));
    let resp = blocking_client()?
        .post(&url)
        .bearer_auth(node_token)
        .json(&json!({ "grant_id": grant_id, "node_id": target_node_id }))
        .send()
        .map_err(|e| Error::Upstream(format!("calling {url}: {e}")))?;
    let status = resp.status();
    let text = resp
        .text()
        .map_err(|e| Error::Upstream(format!("reading {url}: {e}")))?;
    if !status.is_success() {
        return Err(Error::Upstream(format!("{url} returned {status}: {text}")));
    }
    let val: serde_json::Value = serde_json::from_str(&text)
        .map_err(|e| Error::Upstream(format!("invalid detach response: {e}")))?;
    Ok(val
        .get("detached")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false))
}

/// Best-effort authenticated grant revocation on `mcp-router` (`POST /oauth/revoke`).
pub fn revoke_on_router(router_url: &str, node_token: Option<&str>, grant_id: &str, node_id: &str) {
    let url = format!("{}/oauth/revoke", router_url.trim_end_matches('/'));
    let Ok(client) = blocking_client() else {
        return;
    };
    let mut req = client
        .post(&url)
        .json(&json!({ "grant_id": grant_id, "node_id": node_id }));
    if let Some(tok) = node_token.map(str::trim).filter(|s| !s.is_empty()) {
        req = req.bearer_auth(tok);
    }
    match req.send() {
        Ok(resp) if !resp.status().is_success() => {
            warn!(%url, %grant_id, status = %resp.status(), "mcp-router revoke returned non-success");
        }
        Err(e) => {
            warn!(%url, %grant_id, error = %e, "best-effort mcp-router revoke failed");
        }
        Ok(_) => {}
    }
}

/// Live outbound WebSocket client holding a connection to `mcp-router`.
#[derive(Debug, Clone)]
pub struct BridgeClient {
    pub router_url: String,
    pub node_token: String,
    pub server: McpServer,
    pub grants: Grants,
    pub connected: Arc<AtomicBool>,
}

impl BridgeClient {
    /// Run the reconnect loop until `stop` flips to `true`.
    pub async fn run(self, mut stop: watch::Receiver<bool>) {
        let mut backoff = INITIAL_BACKOFF;
        loop {
            if *stop.borrow() {
                break;
            }
            match self.connect_and_serve(&mut stop).await {
                Ok(()) => {
                    backoff = INITIAL_BACKOFF;
                    if *stop.borrow() {
                        break;
                    }
                    info!(router = %self.router_url, "mcp-router websocket closed; reconnecting");
                }
                Err(error) => {
                    warn!(router = %self.router_url, %error, ?backoff, "mcp-router websocket error");
                }
            }
            self.connected.store(false, Ordering::Relaxed);
            tokio::select! {
                _ = stop.changed() => break,
                () = tokio::time::sleep(backoff) => {}
            }
            backoff = (backoff * 2).min(MAX_BACKOFF);
        }
        self.connected.store(false, Ordering::Relaxed);
    }

    async fn connect_and_serve(&self, stop: &mut watch::Receiver<bool>) -> Result<()> {
        let (addr, host, path) = parse_ws_target(&self.router_url)?;
        let tcp = TcpStream::connect(&addr).await?;
        if tls::wants_tls(&self.router_url) {
            let mut stream = tls::connect(tcp, &host).await?;
            let prefix = ws::connect(&mut stream, &host, &path, &self.node_token).await?;
            self.connected.store(true, Ordering::Relaxed);
            info!(router = %self.router_url, "connected to mcp-router over wss");
            self.pump(stream, prefix, stop).await
        } else {
            let mut stream = tcp;
            let prefix = ws::connect(&mut stream, &host, &path, &self.node_token).await?;
            self.connected.store(true, Ordering::Relaxed);
            info!(router = %self.router_url, "connected to mcp-router over ws");
            self.pump(stream, prefix, stop).await
        }
    }

    async fn pump<S>(
        &self,
        stream: S,
        prefix: Vec<u8>,
        stop: &mut watch::Receiver<bool>,
    ) -> Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
    {
        enum Outbound {
            Text(String),
            Ping(Vec<u8>),
            Pong(Vec<u8>),
        }
        let (mut read_half, mut write_half) = tokio::io::split(stream);
        let (tx, mut rx) = mpsc::channel::<Outbound>(64);
        let mut reader = ws::Reader::new(prefix);

        let writer_task = tokio::spawn(async move {
            while let Some(msg) = rx.recv().await {
                let res = match msg {
                    Outbound::Text(text) => ws::write_text(&mut write_half, &text).await,
                    Outbound::Ping(payload) => ws::write_ping(&mut write_half, &payload).await,
                    Outbound::Pong(payload) => ws::write_pong(&mut write_half, &payload).await,
                };
                if res.is_err() {
                    break;
                }
            }
            let _ = ws::write_close(&mut write_half).await;
        });

        let (text_tx, mut text_rx) = mpsc::channel::<String>(64);
        let forward_tx = tx.clone();
        let forwarder = tokio::spawn(async move {
            while let Some(text) = text_rx.recv().await {
                if forward_tx.send(Outbound::Text(text)).await.is_err() {
                    break;
                }
            }
        });

        let mut heartbeat = tokio::time::interval(HEARTBEAT_INTERVAL);
        heartbeat.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        // Consume the immediate initial tick so the first ping fires after HEARTBEAT_INTERVAL.
        heartbeat.tick().await;
        let mut last_activity = tokio::time::Instant::now();
        let ping_json = serde_json::to_string(&NodeRpcFrame::Ping)
            .unwrap_or_else(|_| r#"{"type":"ping"}"#.to_string());

        loop {
            let next = tokio::select! {
                _ = stop.changed() => {
                    drop(text_tx);
                    drop(tx);
                    let _ = forwarder.await;
                    let _ = writer_task.await;
                    return Ok(());
                }
                _ = heartbeat.tick() => {
                    if last_activity.elapsed() >= LIVENESS_TIMEOUT {
                        warn!(router = %self.router_url, "mcp-router websocket heartbeat timed out; reconnecting");
                        drop(text_tx);
                        drop(tx);
                        let _ = forwarder.await;
                        let _ = writer_task.await;
                        return Err(Error::Protocol("mcp-router websocket heartbeat timed out".into()));
                    }
                    // Send both an RFC 6455 control ping and an application-level JSON ping
                    // (answered at zero wake-up cost by Cloudflare's DO WebSocket auto-response).
                    if tx.send(Outbound::Ping(b"adi".to_vec())).await.is_err()
                        || tx.send(Outbound::Text(ping_json.clone())).await.is_err()
                    {
                        drop(text_tx);
                        drop(tx);
                        let _ = forwarder.await;
                        let _ = writer_task.await;
                        return Err(Error::Protocol("mcp-router websocket writer closed".into()));
                    }
                    continue;
                }
                frame = reader.next(&mut read_half) => frame?,
            };
            let Some(frame) = next else {
                drop(text_tx);
                drop(tx);
                let _ = forwarder.await;
                let _ = writer_task.await;
                return Ok(());
            };
            last_activity = tokio::time::Instant::now();
            match frame {
                ws::Frame::Close => {
                    drop(text_tx);
                    drop(tx);
                    let _ = forwarder.await;
                    let _ = writer_task.await;
                    return Ok(());
                }
                ws::Frame::Pong => {}
                ws::Frame::Ping(payload) => {
                    let _ = tx.send(Outbound::Pong(payload)).await;
                }
                ws::Frame::Text(text) => {
                    let Ok(parsed) = serde_json::from_str::<RouterRpcFrame>(&text) else {
                        warn!("ignoring malformed frame from mcp-router");
                        continue;
                    };
                    self.handle_frame(parsed, text_tx.clone());
                }
            }
        }
    }

    fn handle_frame(&self, frame: RouterRpcFrame, tx: mpsc::Sender<String>) {
        match frame {
            RouterRpcFrame::Ping => {
                tokio::spawn(async move {
                    if let Ok(text) = serde_json::to_string(&NodeRpcFrame::Pong) {
                        let _ = tx.send(text).await;
                    }
                });
            }
            RouterRpcFrame::Pong => {}
            RouterRpcFrame::PairConfirmed {
                grant_id,
                client,
                label,
                ..
            } => {
                let grants = self.grants.clone();
                tokio::task::spawn_blocking(move || match grants.get(&grant_id) {
                    Ok(Some(mut existing)) => {
                        existing.manifest.linked = true;
                        if !client.trim().is_empty() {
                            existing.manifest.client = client;
                        }
                        if existing.manifest.label.trim().is_empty() && !label.trim().is_empty() {
                            existing.manifest.label = label;
                        }
                        if let Err(error) = grants.save(&grant_id, existing.manifest) {
                            warn!(%grant_id, %error, "failed to persist pair_confirmed grant update");
                        }
                    }
                    Ok(None) => {
                        warn!(%grant_id, %client, "received pair_confirmed for unknown local grant (e.g. demo or deleted grant)");
                    }
                    Err(error) => {
                        warn!(%grant_id, %error, "failed to load grant on pair_confirmed");
                    }
                });
            }
            RouterRpcFrame::RpcRequest {
                id,
                grant_id,
                scopes,
                body,
            } => {
                let server = self.server.clone();
                let grants = self.grants.clone();
                let fallback_id = id.clone();
                let fallback_rpc_id = body.get("id").cloned().unwrap_or(serde_json::Value::Null);
                tokio::spawn(async move {
                    let response = tokio::task::spawn_blocking(move || {
                        let grant = match grants.require(&grant_id) {
                            Ok(g) => g.manifest.with_scope_intersection(&scopes),
                            Err(e) => {
                                return NodeRpcFrame::RpcResponse {
                                    id,
                                    status: 403,
                                    body: Some(json!({
                                        "jsonrpc": "2.0",
                                        "id": body.get("id").cloned().unwrap_or(serde_json::Value::Null),
                                        "error": { "code": -32003, "message": e.to_string() }
                                    })),
                                };
                            }
                        };
                        let outcome = server.handle_json(&body, &grant);
                        NodeRpcFrame::RpcResponse {
                            id,
                            status: outcome.status,
                            body: outcome.body,
                        }
                    })
                    .await
                    .unwrap_or_else(|e| NodeRpcFrame::RpcResponse {
                        id: fallback_id,
                        status: 500,
                        body: Some(json!({
                            "jsonrpc": "2.0",
                            "id": fallback_rpc_id,
                            "error": { "code": -32603, "message": e.to_string() }
                        })),
                    });

                    if let Ok(text) = serde_json::to_string(&response) {
                        let _ = tx.send(text).await;
                    }
                });
            }
        }
    }
}

/// Manages the single live [`BridgeClient`] background task inside `adi-mcpd`.
#[derive(Debug, Default)]
pub struct LiveBridge {
    inner: Mutex<Option<RunningBridge>>,
}

#[derive(Debug)]
struct RunningBridge {
    token: String,
    connected: Arc<AtomicBool>,
    stop: watch::Sender<bool>,
    handle: tokio::task::JoinHandle<()>,
}

impl LiveBridge {
    /// Ensure a background bridge is running with `node_token` (restarts if token changed).
    pub async fn ensure(
        &self,
        router_url: String,
        node_token: String,
        server: McpServer,
        grants: Grants,
    ) {
        let mut guard = self.inner.lock().await;
        if let Some(current) = guard.as_ref()
            && current.token == node_token
            && !current.handle.is_finished()
        {
            return;
        }
        if let Some(old) = guard.take() {
            let _ = old.stop.send(true);
            old.handle.abort();
        }
        let connected = Arc::new(AtomicBool::new(false));
        let (stop_tx, stop_rx) = watch::channel(false);
        let client = BridgeClient {
            router_url,
            node_token: node_token.clone(),
            server,
            grants,
            connected: Arc::clone(&connected),
        };
        let handle = tokio::spawn(client.run(stop_rx));
        *guard = Some(RunningBridge {
            token: node_token,
            connected,
            stop: stop_tx,
            handle,
        });
    }

    /// Whether the outbound WebSocket to `mcp-router` is currently open.
    pub async fn is_connected(&self) -> bool {
        let guard = self.inner.lock().await;
        guard
            .as_ref()
            .is_some_and(|b| b.connected.load(Ordering::Relaxed))
    }

    /// Stop the running bridge cleanly on daemon shutdown.
    pub async fn stop(&self) {
        let mut guard = self.inner.lock().await;
        if let Some(old) = guard.take() {
            let _ = old.stop.send(true);
            let _ = tokio::time::timeout(Duration::from_secs(2), old.handle).await;
        }
    }
}

fn parse_ws_target(router_url: &str) -> Result<(String, String, String)> {
    let trimmed = router_url.trim().trim_end_matches('/');
    let (scheme, rest) = trimmed
        .split_once("://")
        .ok_or_else(|| Error::Protocol(format!("invalid router URL: {router_url}")))?;
    let default_port: u16 = match scheme.to_ascii_lowercase().as_str() {
        "https" | "wss" => 443,
        "http" | "ws" => 80,
        other => return Err(Error::Protocol(format!("unsupported scheme: {other}"))),
    };
    let (authority, base_path) = match rest.split_once('/') {
        Some((a, p)) => (a, format!("/{}", p.trim_end_matches('/'))),
        None => (rest, String::new()),
    };
    let (host, port) = match authority.rsplit_once(':') {
        Some((h, p)) if p.chars().all(|c| c.is_ascii_digit()) => {
            let parsed = p
                .parse::<u16>()
                .map_err(|_| Error::Protocol(format!("invalid port in {router_url}")))?;
            (h.to_string(), parsed)
        }
        _ => (authority.to_string(), default_port),
    };
    let path = format!("{base_path}/node/connect");
    Ok((format!("{host}:{port}"), host, path))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_router_urls_for_ws_dial() {
        let (addr, host, path) = parse_ws_target("https://mcp.withadi.dev").unwrap();
        assert_eq!(addr, "mcp.withadi.dev:443");
        assert_eq!(host, "mcp.withadi.dev");
        assert_eq!(path, "/node/connect");

        let (addr, host, path) = parse_ws_target("http://127.0.0.1:8787/").unwrap();
        assert_eq!(addr, "127.0.0.1:8787");
        assert_eq!(host, "127.0.0.1");
        assert_eq!(path, "/node/connect");
    }
}
