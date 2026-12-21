//! Local HTTP client for talking to the Hive-managed `adi-mcpd` daemon (`mcp.<domain>`),
//! shared by `adi-mono mcp expose ...` CLI subcommands.

use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::bridge::{GrantNodeInfo, InviteResponse};
use crate::error::{Error, Result};
use crate::grant::{Grant, GrantManifest};
use crate::service;

const TIMEOUT: Duration = Duration::from_secs(20);

/// Status snapshot returned by `GET /api/mcp-bridge/status`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeStatus {
    pub ok: bool,
    pub node_id: String,
    pub router_url: String,
    pub mcp_url: String,
    pub local_url: String,
    pub connected: bool,
    pub has_token: bool,
    pub grants_count: usize,
}

/// Pairing result returned by `POST /api/mcp-bridge/pair`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PairedGrant {
    pub pairing_code: String,
    pub grant_id: String,
    pub expires_in: u64,
    pub mcp_url: String,
    pub grant: Grant,
}

/// Join result returned by `POST /api/mcp-bridge/join`.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JoinedGrant {
    pub grant_id: String,
    pub node_id: String,
    pub node_name: String,
    pub mcp_url: String,
    pub grant: Grant,
}

/// Client over `adi-mcpd`'s `/api/mcp-bridge/*` routes via Hive's local listener.
#[derive(Debug, Clone)]
pub struct NodeApi {
    transport_url: String,
    host: String,
}

impl Default for NodeApi {
    fn default() -> Self {
        Self::local()
    }
}

impl NodeApi {
    /// Target this installation's Hive-managed `adi-mcpd` service.
    #[must_use]
    pub fn local() -> Self {
        Self {
            transport_url: service::transport_url(),
            host: service::host(),
        }
    }

    fn client() -> Result<reqwest::blocking::Client> {
        let _ = rustls::crypto::ring::default_provider().install_default();
        reqwest::blocking::Client::builder()
            .no_proxy()
            .timeout(TIMEOUT)
            .build()
            .map_err(|e| Error::Upstream(e.to_string()))
    }

    fn request(&self, method: reqwest::Method, path: &str, body: Option<&Value>) -> Result<Value> {
        let url = format!("{}{}", self.transport_url.trim_end_matches('/'), path);
        let mut req = Self::client()?
            .request(method, &url)
            .header(reqwest::header::HOST, &self.host);
        if let Some(payload) = body {
            req = req.json(payload);
        }
        let resp = req.send().map_err(|e| {
            Error::Upstream(format!(
                "adi-mcpd is unreachable at http://{} ({e}) — ensure Hive is running adi-mcpd",
                self.host
            ))
        })?;
        let status = resp.status();
        let text = resp
            .text()
            .map_err(|e| Error::Upstream(format!("reading {path}: {e}")))?;
        if !status.is_success() {
            return Err(Error::Upstream(format!("{path} returned {status}: {text}")));
        }
        serde_json::from_str(&text)
            .map_err(|e| Error::Upstream(format!("invalid JSON from {path}: {e}")))
    }

    /// Fetch bridge status (`GET /api/mcp-bridge/status`).
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] when `adi-mcpd` is unreachable or returns an error.
    pub fn status(&self) -> Result<BridgeStatus> {
        let val = self.request(reqwest::Method::GET, "/api/mcp-bridge/status", None)?;
        Ok(serde_json::from_value(val)?)
    }

    /// List all persisted MCP grants (`GET /api/mcp-bridge/grants`).
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] on transport or API failures.
    pub fn grants(&self) -> Result<Vec<Grant>> {
        let val = self.request(reqwest::Method::GET, "/api/mcp-bridge/grants", None)?;
        let raw = val.get("grants").cloned().unwrap_or_else(|| json!([]));
        Ok(serde_json::from_value(raw)?)
    }

    /// Create a grant and request a short-lived pairing code (`POST /api/mcp-bridge/pair`).
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] if `adi-mcpd` or `mcp-router` fails.
    pub fn pair(
        &self,
        id: Option<&str>,
        node_name: Option<&str>,
        manifest: &GrantManifest,
    ) -> Result<PairedGrant> {
        let val = self.request(
            reqwest::Method::POST,
            "/api/mcp-bridge/pair",
            Some(&json!({ "id": id, "node_name": node_name, "manifest": manifest })),
        )?;
        Ok(serde_json::from_value(val)?)
    }

    /// Mint a one-time join code for attaching a headless remote server to `grant_id`.
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] if `adi-mcpd` or `mcp-router` fails.
    pub fn invite(&self, grant_id: &str) -> Result<InviteResponse> {
        let val = self.request(
            reqwest::Method::POST,
            "/api/mcp-bridge/invite",
            Some(&json!({ "grant_id": grant_id })),
        )?;
        Ok(serde_json::from_value(val)?)
    }

    /// Attach this node to an existing grant using `join_code` (`POST /api/mcp-bridge/join`).
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] if `adi-mcpd` or `mcp-router` rejects the code.
    pub fn join(
        &self,
        join_code: &str,
        node_name: Option<&str>,
        is_default: bool,
        manifest: &GrantManifest,
    ) -> Result<JoinedGrant> {
        let val = self.request(
            reqwest::Method::POST,
            "/api/mcp-bridge/join",
            Some(&json!({
                "join_code": join_code,
                "node_name": node_name,
                "is_default": is_default,
                "manifest": manifest,
            })),
        )?;
        Ok(serde_json::from_value(val)?)
    }

    /// List all nodes attached to `grant_id` with live online/offline status.
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] if `adi-mcpd` or `mcp-router` fails.
    pub fn grant_nodes(&self, grant_id: &str) -> Result<Vec<GrantNodeInfo>> {
        let val = self.request(
            reqwest::Method::GET,
            &format!("/api/mcp-bridge/nodes?grant_id={grant_id}"),
            None,
        )?;
        let raw = val.get("nodes").cloned().unwrap_or_else(|| json!([]));
        Ok(serde_json::from_value(raw)?)
    }

    /// Detach a single ADI node from `grant_id` (`POST /api/mcp-bridge/nodes/detach`).
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] if `adi-mcpd` or `mcp-router` fails.
    pub fn detach_grant_node(&self, grant_id: &str, node_id: &str) -> Result<bool> {
        let val = self.request(
            reqwest::Method::POST,
            "/api/mcp-bridge/nodes/detach",
            Some(&json!({ "grant_id": grant_id, "node_id": node_id })),
        )?;
        Ok(val
            .get("detached")
            .and_then(Value::as_bool)
            .unwrap_or(false))
    }

    /// Create or update a grant locally (`POST /api/mcp-bridge/grants/save`).
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] on transport or validation errors.
    pub fn save_grant(&self, id: Option<&str>, manifest: &GrantManifest) -> Result<Grant> {
        let val = self.request(
            reqwest::Method::POST,
            "/api/mcp-bridge/grants/save",
            Some(&json!({ "id": id, "manifest": manifest })),
        )?;
        Ok(serde_json::from_value(val)?)
    }

    /// Pause or resume a grant (`POST /api/mcp-bridge/grants/pause`).
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] if the grant is missing or daemon is down.
    pub fn set_paused(&self, id: &str, paused: bool) -> Result<Grant> {
        let val = self.request(
            reqwest::Method::POST,
            "/api/mcp-bridge/grants/pause",
            Some(&json!({ "id": id, "paused": paused })),
        )?;
        Ok(serde_json::from_value(val)?)
    }

    /// Revoke and delete a grant (`POST /api/mcp-bridge/grants/revoke`).
    ///
    /// # Errors
    /// Returns [`Error::Upstream`] on transport or API errors.
    pub fn revoke(&self, id: &str) -> Result<bool> {
        let val = self.request(
            reqwest::Method::POST,
            "/api/mcp-bridge/grants/revoke",
            Some(&json!({ "id": id })),
        )?;
        Ok(val.get("deleted").and_then(Value::as_bool).unwrap_or(false))
    }
}
