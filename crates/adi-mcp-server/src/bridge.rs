//! Outbound WebSocket bridge to `apps/mcp-router` (`mcp.withadi.dev`), plus HTTP pairing and
//! revocation helpers.
//!
//! Keeps one persistent outbound WebSocket open from the local ADI node to its assigned
//! `NodeShard` Durable Object on Cloudflare, dispatching incoming [`RouterRpcFrame::RpcRequest`]
//! frames through [`McpServer`] under the local [`Grants`] policy store.

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime};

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
/// The backoff starts over after a connection that was up this long. A shorter one counts as a
/// failed dial: a router that takes the upgrade and then hangs up would otherwise be redialled
/// every second.
const HEALTHY_UPTIME: Duration = Duration::from_secs(60);
const HTTP_TIMEOUT: Duration = Duration::from_secs(15);
const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const LIVENESS_TIMEOUT: Duration = Duration::from_secs(75);
/// Getting a socket up — DNS, TCP, TLS and the websocket upgrade together — has this long. Nothing
/// else ends the wait for a TLS or upgrade answer that never comes: a socket with nothing left to
/// retransmit stays open for good.
const CONNECT_TIMEOUT: Duration = Duration::from_secs(20);
/// How much of [`CONNECT_TIMEOUT`] any one of the router's addresses may use. The OS waits longer
/// than all of it on an address that swallows the SYN (75 s on macOS), so a host whose IPv6 goes
/// nowhere would never be tried over IPv4.
const ADDRESS_TIMEOUT: Duration = Duration::from_secs(5);
/// How long a connection that has ended may go on sending, and so how long [`LiveBridge::stop`]
/// waits for one.
const CLOSE_GRACE: Duration = Duration::from_secs(2);

/// What a connection runs over: a [`TcpStream`], or the TLS session around one.
trait Stream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Stream for T {}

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
            let mut up_since = None;
            let ended = self.connect_and_serve(&mut stop, &mut up_since).await;
            backoff = next_backoff(backoff, up_since.map(UpSince::elapsed));
            match ended {
                Ok(()) => {
                    if *stop.borrow() {
                        break;
                    }
                    info!(router = %self.router_url, ?backoff, "mcp-router websocket closed; reconnecting");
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

    /// Dial the router and serve the connection until it ends. `up_since` is set once there is one.
    async fn connect_and_serve(
        &self,
        stop: &mut watch::Receiver<bool>,
        up_since: &mut Option<UpSince>,
    ) -> Result<()> {
        let (stream, prefix) = tokio::select! {
            _ = stop.changed() => return Ok(()),
            handshake = tokio::time::timeout(CONNECT_TIMEOUT, self.handshake()) => {
                handshake.map_err(|_| {
                    Error::Protocol(format!(
                        "mcp-router handshake timed out after {}s",
                        CONNECT_TIMEOUT.as_secs()
                    ))
                })??
            }
        };
        *up_since = Some(UpSince::now());
        self.connected.store(true, Ordering::Relaxed);
        let scheme = if tls::wants_tls(&self.router_url) {
            "wss"
        } else {
            "ws"
        };
        info!(router = %self.router_url, "connected to mcp-router over {scheme}");
        self.pump(stream, prefix, stop).await
    }

    /// Dial the router and upgrade the socket. Returns it with whatever was read past the upgrade
    /// response, which is where the frames start.
    async fn handshake(&self) -> Result<(Box<dyn Stream>, Vec<u8>)> {
        let (addr, host, path) = parse_ws_target(&self.router_url)?;
        let addresses = tokio::net::lookup_host(addr).await?;
        let tcp = first_to_connect(addresses.map(TcpStream::connect)).await?;
        let mut stream: Box<dyn Stream> = if tls::wants_tls(&self.router_url) {
            Box::new(tls::connect(tcp, &host).await?)
        } else {
            Box::new(tcp)
        };
        let prefix = ws::connect(&mut stream, &host, &path, &self.node_token).await?;
        Ok((stream, prefix))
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

        let ended = loop {
            let next = tokio::select! {
                _ = stop.changed() => break Ok(()),
                _ = heartbeat.tick() => {
                    if last_activity.elapsed() >= LIVENESS_TIMEOUT {
                        break Err(Error::Protocol("mcp-router websocket heartbeat timed out".into()));
                    }
                    // Send both an RFC 6455 control ping and an application-level JSON ping
                    // (answered at zero wake-up cost by Cloudflare's DO WebSocket auto-response).
                    if tx.send(Outbound::Ping(b"adi".to_vec())).await.is_err()
                        || tx.send(Outbound::Text(ping_json.clone())).await.is_err()
                    {
                        break Err(Error::Protocol("mcp-router websocket writer closed".into()));
                    }
                    continue;
                }
                frame = reader.next(&mut read_half) => match frame {
                    Ok(next) => next,
                    Err(error) => break Err(error),
                },
            };
            let Some(frame) = next else {
                break Ok(());
            };
            last_activity = tokio::time::Instant::now();
            match frame {
                ws::Frame::Close => break Ok(()),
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
        };

        // Ahead of anything that logs the end: a warning can wait on the disk for minutes.
        self.connected.store(false, Ordering::Relaxed);
        drop(text_tx);
        drop(tx);
        wind_down(forwarder, writer_task).await;
        ended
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

/// How long to wait before the next dial, given how far the backoff has grown and how long the last
/// connection was up, `None` when the router was never reached. How it ended is no measure: sleep
/// and network changes break connections that were fine.
fn next_backoff(current: Duration, up_for: Option<Duration>) -> Duration {
    if up_for.is_some_and(|up_for| up_for >= HEALTHY_UPTIME) {
        INITIAL_BACKOFF
    } else {
        current
    }
}

/// When a connection came up, by two clocks. The monotonic one stands still while the machine
/// sleeps (macOS, Linux), and a laptop can sleep through nearly all of a connection's life. The
/// wall clock counts that time, but it can be set back.
#[derive(Debug, Clone, Copy)]
struct UpSince {
    monotonic: tokio::time::Instant,
    wall: SystemTime,
}

impl UpSince {
    fn now() -> Self {
        Self {
            monotonic: tokio::time::Instant::now(),
            wall: SystemTime::now(),
        }
    }

    fn elapsed(self) -> Duration {
        let wall = self.wall.elapsed().unwrap_or_default();
        self.monotonic.elapsed().max(wall)
    }
}

/// The walk [`TcpStream::connect`] makes over a name's addresses — in turn, keeping the last
/// error — with [`ADDRESS_TIMEOUT`] on each.
async fn first_to_connect<T>(
    attempts: impl Iterator<Item = impl Future<Output = std::io::Result<T>>>,
) -> std::io::Result<T> {
    let mut failure = std::io::Error::other("the name has no addresses");
    for attempt in attempts {
        match tokio::time::timeout(ADDRESS_TIMEOUT, attempt).await {
            Ok(Ok(connected)) => return Ok(connected),
            Ok(Err(error)) => failure = error,
            Err(elapsed) => failure = elapsed.into(),
        }
    }
    Err(failure)
}

/// Let the tasks behind an ended connection finish: `forwarder` once the calls in flight have
/// answered, `writer` once it has sent what is queued and a close frame. The router takes answers
/// until that close frame, even over a socket it has closed itself, and then fails the calls that
/// are still open. Neither task is sure to finish — a call can take longer than anyone will wait,
/// and a peer that stopped reading blocks the write — so both are cut off after [`CLOSE_GRACE`].
async fn wind_down(
    mut forwarder: tokio::task::JoinHandle<()>,
    mut writer: tokio::task::JoinHandle<()>,
) {
    let finished = async { tokio::join!(&mut forwarder, &mut writer) };
    if tokio::time::timeout(CLOSE_GRACE, finished).await.is_err() {
        forwarder.abort();
        writer.abort();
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
            let _ = tokio::time::timeout(CLOSE_GRACE, old.handle).await;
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
    use adi_config::Config;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _, DuplexStream};
    use tokio::net::TcpListener;
    use tokio::task::{AbortHandle, JoinHandle};
    use tokio::time::{Instant, timeout};

    use super::*;
    use crate::grant::GrantManifest;
    use crate::knowledge::AppKnowledgeClient;

    const CLOSE_FRAME: &[u8] = &[0x88, 0];
    /// Opcode 3 is one RFC 6455 reserves.
    const BROKEN_FRAME: &[u8] = &[0x83, 0];

    /// A bridge whose knowledge tools ask the `adi-app` at `app`, and the directory its stores are
    /// in.
    fn bridge(router_url: &str, app: &str) -> (tempfile::TempDir, BridgeClient) {
        let dir = tempfile::tempdir().expect("tempdir");
        let config = Config::with_root(dir.path());
        let knowledge = AppKnowledgeClient::with_endpoint(app, "app.test");
        let client = BridgeClient {
            router_url: router_url.to_string(),
            node_token: "tok_1".to_string(),
            server: McpServer::with_config(config.clone(), Arc::new(knowledge)),
            grants: Grants::with_config(config),
            connected: Arc::new(AtomicBool::new(false)),
        };
        (dir, client)
    }

    /// Accept one client and take in what it opens with, so an answer is all it is waiting for.
    async fn accept_opening(listener: &TcpListener) -> (TcpStream, String) {
        let dialled = timeout(Duration::from_secs(10), listener.accept()).await;
        let (mut socket, _) = dialled.expect("nobody dialled").unwrap();
        let mut opening = [0; 4096];
        let read = socket.read(&mut opening).await.unwrap();
        assert_ne!(read, 0, "the client hung up without a word");
        let opening = String::from_utf8_lossy(&opening[..read]).into_owned();
        (socket, opening)
    }

    /// Accept one client, upgrade it and see it answer a frame, so the connection is up.
    async fn accept_served(listener: &TcpListener) -> (TcpStream, ws::Reader) {
        let (mut socket, request) = accept_opening(listener).await;
        let key = request
            .lines()
            .find_map(|line| line.strip_prefix("Sec-WebSocket-Key: "))
            .expect("no key in the upgrade request");
        // The first frame rides in with the upgrade response.
        let mut answer = format!(
            "HTTP/1.1 101 Switching Protocols\r\nSec-WebSocket-Accept: {}\r\n\r\n",
            ws::accept_key(key)
        )
        .into_bytes();
        ws::write_text(&mut answer, r#"{"type":"ping"}"#)
            .await
            .unwrap();
        socket.write_all(&answer).await.unwrap();

        let mut frames = ws::Reader::new(Vec::new());
        let pong = frames.next(&mut socket).await.unwrap();
        assert_eq!(pong, Some(ws::Frame::Text(r#"{"type":"pong"}"#.into())));
        (socket, frames)
    }

    /// Let every task get as far as it can without a timer or another thread.
    async fn settle() {
        for _ in 0..100 {
            tokio::task::yield_now().await;
        }
    }

    /// Wait for real I/O while the clock is paused, giving up after ten real seconds. A paused
    /// clock runs ahead only when every task is idle, so this one stays busy.
    async fn real_io<T>(io: impl Future<Output = T>) -> Option<T> {
        let started = std::time::Instant::now();
        let busy = async {
            while started.elapsed() < Duration::from_secs(10) {
                tokio::task::yield_now().await;
            }
        };
        tokio::select! {
            biased;
            done = io => Some(done),
            () = busy => None,
        }
    }

    /// The router accepts the connection, reads the client's opening and never says a word, which
    /// is all that is left of it when the path dies mid-handshake.
    async fn silence_in_the_handshake(scheme: &str) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let router_url = format!("{scheme}://{}", listener.local_addr().unwrap());
        let (_dir, client) = bridge(&router_url, "http://app.invalid");
        let (stop, stopped) = watch::channel(false);
        let running = tokio::spawn(client.run(stopped));
        let _first = accept_opening(&listener).await;

        // Paused only while no real I/O is due: a paused clock runs ahead of a real socket.
        tokio::time::pause();
        tokio::time::sleep(CONNECT_TIMEOUT + INITIAL_BACKOFF).await;
        tokio::time::resume();
        let _second = accept_opening(&listener).await;

        tokio::time::pause();
        stop.send(true).unwrap();
        timeout(CONNECT_TIMEOUT / 2, running)
            .await
            .expect("a stop waited for the handshake")
            .unwrap();
    }

    #[tokio::test]
    async fn a_router_silent_in_the_tls_handshake_is_redialled_until_stopped() {
        silence_in_the_handshake("wss").await;
    }

    #[tokio::test]
    async fn a_router_silent_in_the_upgrade_is_redialled_until_stopped() {
        silence_in_the_handshake("ws").await;
    }

    #[tokio::test]
    async fn a_router_that_answers_is_served_until_stopped() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let router_url = format!("ws://{}", listener.local_addr().unwrap());
        let (_dir, client) = bridge(&router_url, "http://app.invalid");
        let connected = Arc::clone(&client.connected);
        let (stop, stopped) = watch::channel(false);
        let running = tokio::spawn(client.run(stopped));

        let (mut socket, mut frames) = accept_served(&listener).await;
        assert!(connected.load(Ordering::Relaxed));

        stop.send(true).unwrap();
        let farewell = frames.next(&mut socket).await.unwrap();
        assert_eq!(farewell, Some(ws::Frame::Close));
        running.await.unwrap();
        assert!(!connected.load(Ordering::Relaxed));
    }

    /// Sleep and network changes break connections that were fine, and a router can hang up on
    /// every client it has just let in, so the way a connection ended does not count.
    #[tokio::test(start_paused = true)]
    async fn only_a_connection_that_lasted_starts_the_backoff_over() {
        const BRIEF: Duration = Duration::from_secs(5);
        /// Tokio's timers are exact to a millisecond.
        const MARGIN: Duration = Duration::from_millis(10);

        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let router_url = format!("ws://{}", listener.local_addr().unwrap());
        let (_dir, client) = bridge(&router_url, "http://app.invalid");
        let (_stop, stopped) = watch::channel(false);
        tokio::spawn(client.run(stopped));

        let dialled = real_io(accept_served(&listener)).await;
        let (mut socket, _) = dialled.expect("nobody dialled");
        for (up_for, last_bytes, seconds) in [
            (BRIEF, BROKEN_FRAME, 1),
            (BRIEF, BROKEN_FRAME, 2),
            (HEALTHY_UPTIME, BROKEN_FRAME, 1),
            (BRIEF, CLOSE_FRAME, 2),
            (BRIEF, CLOSE_FRAME, 4),
            (HEALTHY_UPTIME, CLOSE_FRAME, 1),
        ] {
            let backoff = Duration::from_secs(seconds);
            tokio::time::advance(up_for).await;
            // The bridge drops the socket and starts its wait in one step, so once the stream has
            // ended the wait has begun.
            let closed = real_io(async {
                socket.write_all(last_bytes).await?;
                socket.read_to_end(&mut Vec::new()).await
            });
            closed.await.expect("the socket is still open").unwrap();

            tokio::time::advance(backoff.saturating_sub(MARGIN)).await;
            tokio::select! {
                biased;
                _ = listener.accept() => panic!("up for {up_for:?}, redialled within {backoff:?}"),
                () = settle() => {}
            }
            tokio::time::advance(2 * MARGIN).await;
            let Some(redialled) = real_io(accept_served(&listener)).await else {
                panic!("up for {up_for:?}, not redialled after {backoff:?}");
            };
            socket = redialled.0;
        }
    }

    /// Notes what the status says whenever this thread logs a warning.
    struct StatusAtWarnings {
        connected: Arc<AtomicBool>,
        seen: std::sync::mpsc::Sender<bool>,
    }

    impl tracing::Subscriber for StatusAtWarnings {
        fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
            *metadata.level() <= tracing::Level::WARN
        }
        fn new_span(&self, _span: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _span: &tracing::span::Id, _values: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _span: &tracing::span::Id, _follows: &tracing::span::Id) {}
        fn event(&self, _event: &tracing::Event<'_>) {
            let _ = self.seen.send(self.connected.load(Ordering::Relaxed));
        }
        fn enter(&self, _span: &tracing::span::Id) {}
        fn exit(&self, _span: &tracing::span::Id) {}
    }

    /// Storing a warning takes as long as the disk does, and all that time the status would go on
    /// claiming a connection.
    #[tokio::test(start_paused = true)]
    async fn the_status_says_disconnected_before_a_silent_router_is_logged() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let router_url = format!("ws://{}", listener.local_addr().unwrap());
        let (_dir, client) = bridge(&router_url, "http://app.invalid");
        let (seen, status_at_warnings) = std::sync::mpsc::channel();
        // A second dispatcher, which hears nothing. With only one registered, `tracing` settles
        // whether a line is wanted by asking the thread that reaches it first, so a test on
        // another thread, with no subscriber, could switch the line off for this one too.
        let _second = tracing::Dispatch::new(tracing::subscriber::NoSubscriber::new());
        let _logging = tracing::subscriber::set_default(StatusAtWarnings {
            connected: Arc::clone(&client.connected),
            seen,
        });
        let (_stop, stopped) = watch::channel(false);
        tokio::spawn(client.run(stopped));

        let dialled = real_io(accept_served(&listener)).await;
        let (mut socket, _) = dialled.expect("nobody dialled");
        tokio::time::advance(LIVENESS_TIMEOUT).await;
        // The bridge drops the socket and logs why in one step, so once the stream has ended the
        // warning has been logged.
        let closed = real_io(socket.read_to_end(&mut Vec::new())).await;
        closed.expect("the socket is still open").unwrap();
        assert_eq!(status_at_warnings.try_iter().collect::<Vec<_>>(), [false]);
    }

    #[test]
    fn a_dial_that_failed_or_did_not_last_keeps_the_backoff() {
        let grown = Duration::from_secs(16);
        assert_eq!(next_backoff(grown, None), grown);
        assert_eq!(next_backoff(grown, Some(Duration::from_secs(5))), grown);
        let hours = Duration::from_secs(2 * 60 * 60);
        assert_eq!(next_backoff(grown, Some(hours)), INITIAL_BACKOFF);
    }

    #[tokio::test(start_paused = true)]
    async fn neither_sleep_nor_a_clock_set_back_shortens_the_time_up() {
        let hour = Duration::from_secs(60 * 60);
        let now = UpSince::now();
        let slept_through = UpSince {
            wall: now.wall - hour,
            ..now
        };
        assert!(slept_through.elapsed() >= hour);

        let set_back = UpSince {
            wall: now.wall + hour,
            ..now
        };
        tokio::time::advance(hour).await;
        assert!(set_back.elapsed() >= hour);
    }

    #[tokio::test(start_paused = true)]
    async fn an_address_that_never_answers_leaves_time_for_the_next() {
        let attempts = [false, true].into_iter().map(|answers| async move {
            if !answers {
                std::future::pending::<()>().await;
            }
            Ok(answers)
        });
        let connected = timeout(CONNECT_TIMEOUT / 2, first_to_connect(attempts)).await;
        assert!(connected.expect("stuck on the first address").unwrap());
    }

    #[tokio::test(start_paused = true)]
    async fn winding_down_cuts_off_tasks_that_never_finish() {
        let [forwarder, writer] = [(); 2].map(|()| tokio::spawn(std::future::pending()));
        let tasks = [forwarder.abort_handle(), writer.abort_handle()];
        let started = Instant::now();
        wind_down(forwarder, writer).await;
        assert!(started.elapsed() < 2 * CLOSE_GRACE);
        settle().await;
        assert!(tasks.iter().all(AbortHandle::is_finished), "left running");
    }

    /// Nobody reads this one-byte pipe, so the writer never gets past the first ping.
    #[tokio::test(start_paused = true)]
    async fn a_router_that_stopped_reading_cannot_hold_the_teardown() {
        let (_dir, client) = bridge("ws://router.invalid", "http://app.invalid");
        let (_stop, mut stopped) = watch::channel(false);
        let (socket, _never_read) = tokio::io::duplex(1);
        let ended = timeout(
            LIVENESS_TIMEOUT + HEARTBEAT_INTERVAL + CLOSE_GRACE,
            client.pump(socket, Vec::new(), &mut stopped),
        )
        .await
        .expect("the teardown waits for the router");
        assert!(matches!(ended, Err(Error::Protocol(_))), "{ended:?}");
    }

    /// A connection over an in-memory socket with one tool call in flight, whose answer waits for
    /// `app` to answer first.
    struct Serving {
        router: DuplexStream,
        app: TcpStream,
        stop: watch::Sender<bool>,
        connected: Arc<AtomicBool>,
        pump: JoinHandle<Result<()>>,
        _dir: tempfile::TempDir,
    }

    async fn serving_a_call() -> Serving {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let app_url = format!("http://{}", listener.local_addr().unwrap());
        let (dir, client) = bridge("ws://router.invalid", &app_url);
        client
            .grants
            .save("grant", GrantManifest::local_dev())
            .unwrap();
        let connected = Arc::clone(&client.connected);
        connected.store(true, Ordering::Relaxed);
        let (stop, mut stopped) = watch::channel(false);
        let (socket, mut router) = tokio::io::duplex(64 * 1024);
        let pump = tokio::spawn(async move { client.pump(socket, Vec::new(), &mut stopped).await });

        let call = RouterRpcFrame::RpcRequest {
            id: "call".to_string(),
            grant_id: "grant".to_string(),
            scopes: String::new(),
            body: json!({
                "jsonrpc": "2.0",
                "id": 1,
                "method": "tools/call",
                "params": { "name": "adi_knowledge_list_bases" }
            }),
        };
        ws::write_text(&mut router, &serde_json::to_string(&call).unwrap())
            .await
            .unwrap();
        let (app, _) = accept_opening(&listener).await;
        // A call in flight freezes a paused clock, so a slow machine cannot use up the grace.
        tokio::time::pause();
        Serving {
            router,
            app,
            stop,
            connected,
            pump,
            _dir: dir,
        }
    }

    impl Serving {
        /// Let the call finish now that the connection has ended. The router is still there to
        /// take the answer, and one lost to it is a tool the model runs again.
        async fn answer_late(mut self) -> Result<()> {
            settle().await;
            assert!(
                !self.connected.load(Ordering::Relaxed),
                "still claims to be connected"
            );

            self.app
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 12\r\n\r\n{\"bases\":[]}")
                .await
                .unwrap();
            let mut frames = ws::Reader::new(Vec::new());
            let answer = frames.next(&mut self.router).await.unwrap();
            assert!(
                matches!(&answer, Some(ws::Frame::Text(text)) if text.contains("rpc_response")),
                "{answer:?}"
            );
            let farewell = frames.next(&mut self.router).await.unwrap();
            assert_eq!(farewell, Some(ws::Frame::Close));
            self.pump.await.unwrap()
        }
    }

    #[tokio::test]
    async fn a_stop_lets_the_call_in_flight_answer() {
        let serving = serving_a_call().await;
        serving.stop.send(true).unwrap();
        serving.answer_late().await.unwrap();
    }

    #[tokio::test]
    async fn a_close_frame_lets_the_call_in_flight_answer() {
        let mut serving = serving_a_call().await;
        serving.router.write_all(CLOSE_FRAME).await.unwrap();
        serving.answer_late().await.unwrap();
    }

    #[tokio::test]
    async fn a_broken_frame_lets_the_call_in_flight_answer() {
        let mut serving = serving_a_call().await;
        serving.router.write_all(BROKEN_FRAME).await.unwrap();
        let ended = serving.answer_late().await;
        assert!(matches!(ended, Err(Error::Protocol(_))), "{ended:?}");
    }

    #[tokio::test]
    async fn a_call_that_never_answers_cannot_hold_the_teardown() {
        let mut serving = serving_a_call().await;
        serving.router.write_all(CLOSE_FRAME).await.unwrap();
        settle().await;
        tokio::time::advance(2 * CLOSE_GRACE).await;
        settle().await;
        assert!(serving.pump.is_finished(), "still waiting for the call");
    }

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
