//! MCP OAuth 2.1 authorization (RFC 9728 + RFC 8414 + RFC 7591 + RFC 7636 PKCE + RFC 8252).
//!
//! Remote Streamable HTTP MCP servers such as Product Hunt (`https://mcp.producthunt.com/mcp`)
//! authenticate clients via OAuth 2.1 with PKCE and Dynamic Client Registration rather than
//! static API keys. This module implements the full loopback flow locally:
//!
//! 1. Discover Protected Resource Metadata (`/.well-known/oauth-protected-resource`) and
//!    Authorization Server Metadata (`/.well-known/oauth-authorization-server`).
//! 2. Bind an ephemeral loopback listener (`http://127.0.0.1:<port>/callback`).
//! 3. Register a public OAuth client via Dynamic Client Registration (`registration_endpoint`).
//! 4. Generate a PKCE S256 verifier/challenge + random `state`, and build the `authorize_url`.
//! 5. Wait for the browser callback, exchange the authorization code for tokens, and persist
//!    the credentials in `<mcp_dir>/<id>.oauth.json` (mode `0600` on Unix).
//! 6. Automatically refresh expired access tokens when resolving an MCP server for an agent run.

use std::collections::BTreeMap;
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::PathBuf;
use std::sync::Once;
use std::time::{Duration, Instant};

use base64::Engine as _;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::error::{Error, Result};
use crate::{McpServers, Transport, validate_id};

/// Platform event published when an MCP OAuth 2.1 login finishes and credentials are saved.
/// Payload fields: `server` (MCP server id), `agent` (agent name or `""` for global),
/// `scope` (`"agent"` or `"global"`).
pub const OAUTH_CONNECTED_EVENT: &str = "adi.mcp.oauth.connected";

/// Reserved directory name under `<mcp_dir>/oauth/` for the machine-wide default OAuth session.
/// Every agent inherits this session unless it has its own per-agent override.
const GLOBAL_SCOPE: &str = "_global";

/// Where an effective OAuth session came from: `"agent"` (a per-agent override) or `"global"`
/// (the machine-wide default inherited by agents without an override).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum OAuthScope {
    Global,
    Agent,
}

/// Non-secret summary of a server's stored OAuth connection, safe to expose over HTTP APIs and CLI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthStatus {
    pub connected: bool,
    pub source: OAuthScope,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default)]
    pub has_refresh: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issuer: Option<String>,
}

/// Returned immediately by [`McpServers::start_oauth_flow`] while a background loopback listener
/// waits for the browser redirect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartedOAuthFlow {
    pub authorize_url: String,
    pub redirect_uri: String,
    pub state: String,
}

/// Stored OAuth credentials for one MCP server (`<mcp_dir>/<id>.oauth.json`).
#[derive(Debug, Clone, Serialize, Deserialize)]
struct OAuthCredentials {
    access_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    refresh_token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    scope: Option<String>,
    client_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    client_secret: Option<String>,
    token_endpoint: String,
    authorization_endpoint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    issuer: Option<String>,
    resource: String,
    #[serde(default)]
    updated_at: u64,
}

impl OAuthCredentials {
    fn status(&self, source: OAuthScope) -> OAuthStatus {
        OAuthStatus {
            connected: !self.access_token.is_empty(),
            source,
            expires_at: self.expires_at,
            has_refresh: self.refresh_token.as_deref().is_some_and(|s| !s.is_empty()),
            scope: self.scope.clone(),
            issuer: self.issuer.clone(),
        }
    }
}

#[derive(Debug, Deserialize)]
struct ProtectedResourceMeta {
    #[serde(default)]
    resource: Option<String>,
    #[serde(default)]
    authorization_servers: Vec<String>,
    #[serde(default)]
    scopes_supported: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct AuthServerMeta {
    #[serde(default)]
    issuer: Option<String>,
    authorization_endpoint: String,
    token_endpoint: String,
    #[serde(default)]
    registration_endpoint: Option<String>,
    #[serde(default)]
    scopes_supported: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct DcrResponse {
    client_id: String,
    #[serde(default)]
    client_secret: Option<String>,
}

#[derive(Debug, Deserialize)]
struct TokenResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
    #[serde(default)]
    scope: Option<String>,
}

struct PreparedFlow {
    id: String,
    agent: Option<String>,
    display_name: String,
    listener: TcpListener,
    authorize_url: String,
    redirect_uri: String,
    state: String,
    code_verifier: String,
    client_id: String,
    client_secret: Option<String>,
    token_endpoint: String,
    authorization_endpoint: String,
    issuer: Option<String>,
    resource: String,
    default_scope: Option<String>,
}

fn ensure_rustls_provider() {
    static INIT: Once = Once::new();
    INIT.call_once(|| {
        let _ = rustls::crypto::ring::default_provider().install_default();
    });
}

fn http_client() -> Result<reqwest::blocking::Client> {
    ensure_rustls_provider();
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(20))
        .user_agent("adi-mcp/0.1")
        .build()
        .map_err(|e| Error::OAuth(format!("failed to build HTTP client: {e}")))
}

impl McpServers {
    fn oauth_dir(&self) -> PathBuf {
        self.dir().join("oauth")
    }

    fn oauth_path(&self, id: &str, agent: Option<&str>) -> PathBuf {
        let slot = agent.unwrap_or(GLOBAL_SCOPE);
        self.oauth_dir().join(slot).join(format!("{id}.json"))
    }

    fn validate_oauth_target(id: &str, agent: Option<&str>) -> Result<()> {
        validate_id(id)?;
        if let Some(agent) = agent {
            if agent == GLOBAL_SCOPE {
                return Err(Error::InvalidId(agent.to_string()));
            }
            validate_id(agent)?;
        }
        Ok(())
    }

    fn load_oauth(&self, id: &str, agent: Option<&str>) -> Result<Option<OAuthCredentials>> {
        Self::validate_oauth_target(id, agent)?;
        let path = self.oauth_path(id, agent);
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(adi_config::Error::Io(e).into()),
        };
        let label = agent.unwrap_or("global");
        let creds: OAuthCredentials = serde_json::from_slice(&bytes).map_err(|e| {
            Error::OAuth(format!("corrupt oauth credentials for {label}/{id}: {e}"))
        })?;
        Ok(Some(creds))
    }

    fn save_oauth(&self, id: &str, agent: Option<&str>, creds: &OAuthCredentials) -> Result<()> {
        Self::validate_oauth_target(id, agent)?;
        let path = self.oauth_path(id, agent);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(adi_config::Error::Io)?;
        }
        let bytes = serde_json::to_vec_pretty(creds)
            .map_err(|e| Error::OAuth(format!("failed to encode oauth credentials: {e}")))?;
        write_private(&path, &bytes).map_err(adi_config::Error::Io)?;
        Ok(())
    }

    /// Effective non-secret OAuth status for `id`.
    ///
    /// When `agent` is `Some(name)`, checks that agent's per-agent override first (`OAuthScope::Agent`),
    /// then falls back to the global default (`OAuthScope::Global`). When `agent` is `None`,
    /// checks only the global default.
    ///
    /// # Errors
    /// [`Error::InvalidId`] for an unsafe server id or agent name, or [`Error::OAuth`] if the
    /// stored file is corrupt.
    pub fn oauth_status(&self, id: &str, agent: Option<&str>) -> Result<Option<OAuthStatus>> {
        if let Some(agent_name) = agent
            && let Some(creds) = self.load_oauth(id, Some(agent_name))?
        {
            return Ok(Some(creds.status(OAuthScope::Agent)));
        }
        Ok(self
            .load_oauth(id, None)?
            .map(|c| c.status(OAuthScope::Global)))
    }

    /// Every agent name that currently has a per-agent OAuth override for server `id`, sorted
    /// (does not include the global default).
    ///
    /// # Errors
    /// [`Error::InvalidId`] for an unsafe server id, or [`Error::Config`] on an I/O failure.
    pub fn oauth_agents(&self, id: &str) -> Result<Vec<String>> {
        validate_id(id)?;
        let entries = match std::fs::read_dir(self.oauth_dir()) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(adi_config::Error::Io(e).into()),
        };
        let file_name = format!("{id}.json");
        let mut out = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir()
                && path.join(&file_name).is_file()
                && let Some(slot) = path.file_name().and_then(|s| s.to_str())
                && slot != GLOBAL_SCOPE
            {
                out.push(slot.to_string());
            }
        }
        out.sort();
        Ok(out)
    }

    /// Remove stored OAuth credentials for `id` (either a specific `agent` override, or the
    /// global default when `agent` is `None`). Returns `true` if a file was removed.
    ///
    /// # Errors
    /// [`Error::InvalidId`] for an unsafe server id or agent name, or [`Error::Config`] on I/O error.
    pub fn delete_oauth(&self, id: &str, agent: Option<&str>) -> Result<bool> {
        Self::validate_oauth_target(id, agent)?;
        let path = self.oauth_path(id, agent);
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(adi_config::Error::Io(e).into()),
        }
    }

    /// Remove stored OAuth credentials for server `id` globally and across all agent overrides
    /// (called when deleting the server definition itself).
    pub(crate) fn delete_all_oauth_for_server(&self, id: &str) {
        let _ = self.delete_oauth(id, None);
        if let Ok(agents) = self.oauth_agents(id) {
            for agent in agents {
                let _ = self.delete_oauth(id, Some(&agent));
            }
        }
    }

    /// Return a valid OAuth access token for `(id, agent)`, checking the per-agent override first
    /// and falling back to the global default. Automatically refreshes expired tokens via
    /// `refresh_token` and persists the updated credentials in whichever scope they came from.
    #[must_use]
    pub fn resolve_oauth_token(&self, id: &str, agent: &str) -> Option<String> {
        let (target_agent, creds) = match self.load_oauth(id, Some(agent)).ok().flatten() {
            Some(creds) => (Some(agent), creds),
            None => (None, self.load_oauth(id, None).ok().flatten()?),
        };
        let now = adi_config::now_unix();
        let needs_refresh = creds
            .expires_at
            .is_some_and(|exp| now.saturating_add(60) >= exp);

        if !needs_refresh {
            return Some(creds.access_token);
        }

        let refresh_token = creds.refresh_token.as_deref()?;
        match refresh_credentials(&creds, refresh_token) {
            Ok(updated) => {
                let token = updated.access_token.clone();
                let _ = self.save_oauth(id, target_agent, &updated);
                Some(token)
            }
            Err(_) => {
                // If not strictly expired yet (within the 60s grace window), still hand it out.
                if creds.expires_at.is_some_and(|exp| now < exp) {
                    Some(creds.access_token)
                } else {
                    None
                }
            }
        }
    }

    /// Start an OAuth 2.1 loopback flow for `id` (per-agent override when `agent` is `Some`,
    /// global default when `agent` is `None`) in the background.
    ///
    /// # Errors
    /// [`Error::NotFound`] if `id` does not exist, [`Error::InvalidId`] if `id` or `agent` is
    /// unsafe, or [`Error::OAuth`] if discovery/DCR fails.
    pub fn start_oauth_flow(&self, id: &str, agent: Option<&str>) -> Result<StartedOAuthFlow> {
        let prepared = self.prepare_oauth_flow(id, agent)?;
        let started = StartedOAuthFlow {
            authorize_url: prepared.authorize_url.clone(),
            redirect_uri: prepared.redirect_uri.clone(),
            state: prepared.state.clone(),
        };
        let store = self.clone();
        std::thread::spawn(move || {
            let _ = complete_oauth_flow(&store, prepared, Duration::from_secs(300));
        });
        Ok(started)
    }

    /// Run a blocking OAuth 2.1 loopback flow for `id` (per-agent override when `agent` is `Some`,
    /// global default when `agent` is `None`).
    ///
    /// # Errors
    /// [`Error::NotFound`] if `id` does not exist, [`Error::InvalidId`] if `id` or `agent` is
    /// unsafe, or [`Error::OAuth`] on discovery/callback/token failure.
    pub fn login_oauth_blocking(
        &self,
        id: &str,
        agent: Option<&str>,
        on_url: impl FnOnce(&str),
    ) -> Result<OAuthStatus> {
        let prepared = self.prepare_oauth_flow(id, agent)?;
        on_url(&prepared.authorize_url);
        complete_oauth_flow(self, prepared, Duration::from_secs(300))
    }

    fn prepare_oauth_flow(&self, id: &str, agent: Option<&str>) -> Result<PreparedFlow> {
        Self::validate_oauth_target(id, agent)?;
        let server = self
            .get(id)?
            .ok_or_else(|| Error::NotFound(id.to_string()))?;
        let mcp_url = match &server.manifest.transport {
            Transport::Http { url, .. } => url.clone(),
            Transport::Stdio { .. } => {
                return Err(Error::OAuth(format!(
                    "MCP server {id:?} uses stdio transport; OAuth only applies to HTTP servers"
                )));
            }
        };

        let client = http_client()?;
        let (resource, auth_server_url, prm_scopes) =
            discover_protected_resource(&client, &mcp_url)?;
        let meta = discover_auth_server(&client, &auth_server_url)?;

        let listener = TcpListener::bind("127.0.0.1:0")
            .map_err(|e| Error::OAuth(format!("failed to bind loopback callback port: {e}")))?;
        let port = listener
            .local_addr()
            .map_err(|e| Error::OAuth(format!("failed to read loopback port: {e}")))?
            .port();
        let redirect_uri = format!("http://127.0.0.1:{port}/callback");

        let reg_endpoint = meta.registration_endpoint.as_deref().ok_or_else(|| {
            Error::OAuth(format!(
                "authorization server for {mcp_url} does not advertise a Dynamic Client Registration endpoint"
            ))
        })?;
        let dcr = register_client(&client, reg_endpoint, &redirect_uri)?;

        let (code_verifier, code_challenge) = generate_pkce();
        let state = random_hex(16);

        let scopes = if !prm_scopes.is_empty() {
            prm_scopes
        } else {
            meta.scopes_supported
        };
        let scope_str = (!scopes.is_empty()).then(|| scopes.join(" "));

        let mut params = vec![
            ("response_type", "code".to_string()),
            ("client_id", dcr.client_id.clone()),
            ("redirect_uri", redirect_uri.clone()),
            ("state", state.clone()),
            ("code_challenge", code_challenge),
            ("code_challenge_method", "S256".to_string()),
            ("resource", resource.clone()),
        ];
        if let Some(ref scope) = scope_str {
            params.push(("scope", scope.clone()));
        }

        let sep = if meta.authorization_endpoint.contains('?') {
            '&'
        } else {
            '?'
        };
        let authorize_url = format!(
            "{}{sep}{}",
            meta.authorization_endpoint,
            encode_form(&params)
        );

        Ok(PreparedFlow {
            id: server.id.clone(),
            agent: agent.map(str::to_string),
            display_name: server.display_name().to_string(),
            listener,
            authorize_url,
            redirect_uri,
            state,
            code_verifier,
            client_id: dcr.client_id,
            client_secret: dcr.client_secret,
            token_endpoint: meta.token_endpoint,
            authorization_endpoint: meta.authorization_endpoint,
            issuer: meta.issuer,
            resource,
            default_scope: scope_str,
        })
    }
}

fn discover_protected_resource(
    client: &reqwest::blocking::Client,
    mcp_url: &str,
) -> Result<(String, String, Vec<String>)> {
    let (origin, path) = split_origin_path(mcp_url)?;
    let mut candidates = Vec::new();
    if !path.is_empty() {
        candidates.push(format!(
            "{origin}/.well-known/oauth-protected-resource{path}"
        ));
    }
    candidates.push(format!("{origin}/.well-known/oauth-protected-resource"));

    for url in &candidates {
        if let Ok(resp) = client.get(url).header("Accept", "application/json").send()
            && resp.status().is_success()
            && let Ok(meta) = resp.json::<ProtectedResourceMeta>()
        {
            let resource = meta.resource.unwrap_or_else(|| mcp_url.to_string());
            let auth_server = meta
                .authorization_servers
                .into_iter()
                .next()
                .unwrap_or_else(|| origin.clone());
            return Ok((resource, auth_server, meta.scopes_supported));
        }
    }

    // Fallback: some MCP servers serve authorization server metadata directly at their origin.
    Ok((mcp_url.to_string(), origin, Vec::new()))
}

fn discover_auth_server(
    client: &reqwest::blocking::Client,
    auth_server_url: &str,
) -> Result<AuthServerMeta> {
    let (origin, path) = split_origin_path(auth_server_url)?;
    let mut candidates = Vec::new();
    if !path.is_empty() {
        // RFC 8414 §3 path-insertion order
        candidates.push(format!(
            "{origin}/.well-known/oauth-authorization-server{path}"
        ));
        candidates.push(format!("{origin}/.well-known/openid-configuration{path}"));
        candidates.push(format!("{origin}{path}/.well-known/openid-configuration"));
    }
    candidates.push(format!("{origin}/.well-known/oauth-authorization-server"));
    candidates.push(format!("{origin}/.well-known/openid-configuration"));

    for url in &candidates {
        if let Ok(resp) = client.get(url).header("Accept", "application/json").send()
            && resp.status().is_success()
            && let Ok(meta) = resp.json::<AuthServerMeta>()
        {
            return Ok(meta);
        }
    }

    Err(Error::OAuth(format!(
        "could not discover OAuth authorization server metadata from {auth_server_url}"
    )))
}

fn register_client(
    client: &reqwest::blocking::Client,
    registration_endpoint: &str,
    redirect_uri: &str,
) -> Result<DcrResponse> {
    let body = serde_json::json!({
        "client_name": "ADI",
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
    });
    let resp = client
        .post(registration_endpoint)
        .header("Accept", "application/json")
        .json(&body)
        .send()
        .map_err(|e| Error::OAuth(format!("dynamic client registration request failed: {e}")))?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().unwrap_or_default();
        return Err(Error::OAuth(format!(
            "dynamic client registration rejected ({status}): {text}"
        )));
    }
    resp.json::<DcrResponse>()
        .map_err(|e| Error::OAuth(format!("invalid dynamic client registration response: {e}")))
}

fn complete_oauth_flow(
    store: &McpServers,
    prepared: PreparedFlow,
    timeout: Duration,
) -> Result<OAuthStatus> {
    prepared
        .listener
        .set_nonblocking(true)
        .map_err(|e| Error::OAuth(format!("failed to configure loopback listener: {e}")))?;

    let deadline = Instant::now() + timeout;
    let mut attempts = 0usize;

    loop {
        if Instant::now() >= deadline {
            return Err(Error::OAuth(
                "timed out waiting for OAuth sign-in callback".to_string(),
            ));
        }

        match prepared.listener.accept() {
            Ok((mut stream, _)) => {
                let _ = stream.set_nonblocking(false);
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let Some((path, query)) = read_http_request_target(&mut stream) else {
                    continue;
                };
                if path != "/callback" {
                    let _ = write_html_response(&mut stream, 404, "Not found");
                    attempts += 1;
                    if attempts > 16 {
                        return Err(Error::OAuth(
                            "too many unexpected requests on loopback callback".to_string(),
                        ));
                    }
                    continue;
                }

                let params = parse_query(&query);
                if let Some(err) = params.get("error") {
                    let desc = params
                        .get("error_description")
                        .map(String::as_str)
                        .unwrap_or("Authorization denied");
                    let _ = write_html_response(
                        &mut stream,
                        400,
                        &format!(
                            "<h2>Sign-in failed</h2><p>{}: {}</p><p>You can close this tab.</p>",
                            escape_html(err),
                            escape_html(desc)
                        ),
                    );
                    return Err(Error::OAuth(format!("OAuth error {err}: {desc}")));
                }

                let state = params.get("state").map(String::as_str).unwrap_or("");
                if state != prepared.state {
                    let _ = write_html_response(
                        &mut stream,
                        400,
                        "<h2>Sign-in failed</h2><p>State mismatch. Please try signing in again.</p>",
                    );
                    return Err(Error::OAuth("OAuth state mismatch".to_string()));
                }

                let Some(code) = params.get("code").filter(|c| !c.is_empty()) else {
                    let _ = write_html_response(
                        &mut stream,
                        400,
                        "<h2>Sign-in failed</h2><p>Missing authorization code.</p>",
                    );
                    return Err(Error::OAuth(
                        "missing authorization code in callback".to_string(),
                    ));
                };

                match exchange_code(&prepared, code) {
                    Ok(creds) => {
                        let source = if prepared.agent.is_some() {
                            OAuthScope::Agent
                        } else {
                            OAuthScope::Global
                        };
                        let status = creds.status(source);
                        if let Err(e) =
                            store.save_oauth(&prepared.id, prepared.agent.as_deref(), &creds)
                        {
                            let _ = write_html_response(
                                &mut stream,
                                500,
                                &format!(
                                    "<h2>Sign-in failed</h2><p>Could not save credentials: {}</p>",
                                    escape_html(&e.to_string())
                                ),
                            );
                            return Err(e);
                        }
                        let scope_label = prepared.agent.as_deref().unwrap_or("global");
                        adi_events::Events::with_config(store.config().clone()).emit_json(
                            OAUTH_CONNECTED_EVENT,
                            &serde_json::json!({
                                "server": prepared.id,
                                "agent": prepared.agent.as_deref().unwrap_or(""),
                                "scope": if prepared.agent.is_some() { "agent" } else { "global" },
                            }),
                        );
                        let _ = write_html_response(
                            &mut stream,
                            200,
                            &format!(
                                "<h2>Connected to {} ({})</h2><p>You are signed in. You can close this tab and return to ADI.</p><script>setTimeout(function(){{window.close();}}, 1200);</script>",
                                escape_html(&prepared.display_name),
                                escape_html(scope_label)
                            ),
                        );
                        return Ok(status);
                    }
                    Err(e) => {
                        let _ = write_html_response(
                            &mut stream,
                            502,
                            &format!(
                                "<h2>Token exchange failed</h2><p>{}</p><p>You can close this tab.</p>",
                                escape_html(&e.to_string())
                            ),
                        );
                        return Err(e);
                    }
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                return Err(Error::OAuth(format!("loopback accept failed: {e}")));
            }
        }
    }
}

fn exchange_code(prepared: &PreparedFlow, code: &str) -> Result<OAuthCredentials> {
    let client = http_client()?;
    let mut form = vec![
        ("grant_type", "authorization_code".to_string()),
        ("code", code.to_string()),
        ("redirect_uri", prepared.redirect_uri.clone()),
        ("client_id", prepared.client_id.clone()),
        ("code_verifier", prepared.code_verifier.clone()),
        ("resource", prepared.resource.clone()),
    ];
    if let Some(ref secret) = prepared.client_secret {
        form.push(("client_secret", secret.clone()));
    }

    let resp = client
        .post(&prepared.token_endpoint)
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(encode_form(&form))
        .send()
        .map_err(|e| Error::OAuth(format!("token request failed: {e}")))?;

    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().unwrap_or_default();
        return Err(Error::OAuth(format!(
            "token endpoint returned {status}: {text}"
        )));
    }

    let tok: TokenResponse = resp
        .json()
        .map_err(|e| Error::OAuth(format!("invalid token response: {e}")))?;
    let now = adi_config::now_unix();
    Ok(OAuthCredentials {
        access_token: tok.access_token,
        refresh_token: tok.refresh_token,
        expires_at: tok.expires_in.map(|secs| now.saturating_add(secs)),
        scope: tok.scope.or_else(|| prepared.default_scope.clone()),
        client_id: prepared.client_id.clone(),
        client_secret: prepared.client_secret.clone(),
        token_endpoint: prepared.token_endpoint.clone(),
        authorization_endpoint: prepared.authorization_endpoint.clone(),
        issuer: prepared.issuer.clone(),
        resource: prepared.resource.clone(),
        updated_at: now,
    })
}

fn refresh_credentials(creds: &OAuthCredentials, refresh_token: &str) -> Result<OAuthCredentials> {
    let client = http_client()?;
    let mut form = vec![
        ("grant_type", "refresh_token".to_string()),
        ("refresh_token", refresh_token.to_string()),
        ("client_id", creds.client_id.clone()),
        ("resource", creds.resource.clone()),
    ];
    if let Some(ref secret) = creds.client_secret {
        form.push(("client_secret", secret.clone()));
    }

    let resp = client
        .post(&creds.token_endpoint)
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(encode_form(&form))
        .send()
        .map_err(|e| Error::OAuth(format!("token refresh request failed: {e}")))?;

    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().unwrap_or_default();
        return Err(Error::OAuth(format!(
            "token refresh returned {status}: {text}"
        )));
    }

    let tok: TokenResponse = resp
        .json()
        .map_err(|e| Error::OAuth(format!("invalid refresh response: {e}")))?;
    let now = adi_config::now_unix();
    Ok(OAuthCredentials {
        access_token: tok.access_token,
        refresh_token: tok.refresh_token.or_else(|| creds.refresh_token.clone()),
        expires_at: tok.expires_in.map(|secs| now.saturating_add(secs)),
        scope: tok.scope.or_else(|| creds.scope.clone()),
        client_id: creds.client_id.clone(),
        client_secret: creds.client_secret.clone(),
        token_endpoint: creds.token_endpoint.clone(),
        authorization_endpoint: creds.authorization_endpoint.clone(),
        issuer: creds.issuer.clone(),
        resource: creds.resource.clone(),
        updated_at: now,
    })
}

fn generate_pkce() -> (String, String) {
    let mut bytes = [0u8; 32];
    rand::fill(&mut bytes);
    let verifier = URL_SAFE_NO_PAD.encode(bytes);
    let digest = Sha256::digest(verifier.as_bytes());
    let challenge = URL_SAFE_NO_PAD.encode(digest);
    (verifier, challenge)
}

fn random_hex(num_bytes: usize) -> String {
    let mut bytes = vec![0u8; num_bytes];
    rand::fill(bytes.as_mut_slice());
    hex::encode(bytes)
}

fn split_origin_path(url: &str) -> Result<(String, String)> {
    let trimmed = url.trim();
    let Some(scheme_end) = trimmed.find("://") else {
        return Err(Error::OAuth(format!("invalid URL (missing scheme): {url}")));
    };
    let after_scheme = &trimmed[scheme_end + 3..];
    let (authority, rest) = match after_scheme.find('/') {
        Some(idx) => (&after_scheme[..idx], &after_scheme[idx..]),
        None => (after_scheme, ""),
    };
    if authority.is_empty() {
        return Err(Error::OAuth(format!("invalid URL (missing host): {url}")));
    }
    let origin = format!("{}://{authority}", &trimmed[..scheme_end]);
    let path_only = rest
        .split(['?', '#'])
        .next()
        .unwrap_or("")
        .trim_end_matches('/');
    Ok((origin, path_only.to_string()))
}

fn encode_form(pairs: &[(&str, String)]) -> String {
    pairs
        .iter()
        .map(|(k, v)| format!("{}={}", percent_encode(k), percent_encode(v)))
        .collect::<Vec<_>>()
        .join("&")
}

fn percent_encode(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                if let Ok(hex_str) = std::str::from_utf8(&bytes[i + 1..i + 3])
                    && let Ok(val) = u8::from_str_radix(hex_str, 16)
                {
                    out.push(val);
                    i += 3;
                    continue;
                }
                out.push(b'%');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse_query(query: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for pair in query.split('&') {
        if pair.is_empty() {
            continue;
        }
        let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
        out.insert(percent_decode(k), percent_decode(v));
    }
    out
}

fn read_http_request_target(stream: &mut TcpStream) -> Option<(String, String)> {
    let mut buf = [0u8; 4096];
    let n = stream.read(&mut buf).ok()?;
    let req = std::str::from_utf8(&buf[..n]).ok()?;
    let first_line = req.lines().next()?;
    let mut parts = first_line.split_whitespace();
    let _method = parts.next()?;
    let target = parts.next()?;
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    Some((path.to_string(), query.to_string()))
}

fn write_html_response(
    stream: &mut TcpStream,
    status: u16,
    body_html: &str,
) -> std::io::Result<()> {
    let reason = match status {
        200 => "OK",
        400 => "Bad Request",
        404 => "Not Found",
        502 => "Bad Gateway",
        _ => "Internal Server Error",
    };
    let page = format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>ADI MCP Sign-in</title>\
         <style>body{{font-family:system-ui,-apple-system,sans-serif;background:#141312;color:#eceae6;\
         display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;padding:24px}}\
         .card{{max-width:420px;background:#1e1d1b;border:1px solid rgba(255,255,255,.1);border-radius:12px;\
         padding:24px 28px;text-align:center}}h2{{margin:0 0 8px;font-size:18px}}p{{margin:6px 0;color:#b5b0a8;font-size:14px}}</style>\
         </head><body><div class=\"card\">{body_html}</div></body></html>"
    );
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
    stream.write_all(resp.as_bytes())?;
    stream.flush()
}

fn escape_html(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        let mut f = std::fs::OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .mode(0o600)
            .open(path)?;
        f.write_all(bytes)?;
        f.flush()
    }
    #[cfg(not(unix))]
    {
        std::fs::write(path, bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use adi_config::Config;

    fn scratch(tag: &str) -> McpServers {
        let dir = std::env::temp_dir().join(format!(
            "adi-mcp-oauth-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&dir);
        McpServers::with_config(Config::with_root(dir))
    }

    #[test]
    fn split_origin_path_handles_path_and_root_urls() {
        assert_eq!(
            split_origin_path("https://mcp.producthunt.com/mcp").unwrap(),
            ("https://mcp.producthunt.com".into(), "/mcp".into())
        );
        assert_eq!(
            split_origin_path("https://www.producthunt.com/mcp/oauth/").unwrap(),
            ("https://www.producthunt.com".into(), "/mcp/oauth".into())
        );
        assert_eq!(
            split_origin_path("https://example.com").unwrap(),
            ("https://example.com".into(), String::new())
        );
    }

    #[test]
    fn pkce_challenge_is_s256_of_verifier() {
        let (verifier, challenge) = generate_pkce();
        assert!(verifier.len() >= 43);
        let expected = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        assert_eq!(challenge, expected);
    }

    #[test]
    fn parse_query_decodes_percent_encoded_params() {
        let map = parse_query("code=abc%20123&state=dead+beef&error_description=access%2Fdenied");
        assert_eq!(map.get("code").map(String::as_str), Some("abc 123"));
        assert_eq!(map.get("state").map(String::as_str), Some("dead beef"));
        assert_eq!(
            map.get("error_description").map(String::as_str),
            Some("access/denied")
        );
    }

    #[test]
    fn oauth_credentials_round_trip_and_resolve_token() {
        let store = scratch("roundtrip");
        let creds = OAuthCredentials {
            access_token: "tok-live".into(),
            refresh_token: Some("ref-1".into()),
            expires_at: Some(adi_config::now_unix() + 3600),
            scope: Some("mcp:account".into()),
            client_id: "cid-1".into(),
            client_secret: None,
            token_endpoint: "https://example.com/token".into(),
            authorization_endpoint: "https://example.com/authorize".into(),
            issuer: Some("https://example.com".into()),
            resource: "https://mcp.example.com/mcp".into(),
            updated_at: adi_config::now_unix(),
        };
        // Save global default first — every agent inherits it.
        store
            .save_oauth("producthunt", None, &creds)
            .expect("save global");
        let inherited = store
            .oauth_status("producthunt", Some("other"))
            .expect("inherited")
            .expect("some");
        assert!(inherited.connected);
        assert_eq!(inherited.source, OAuthScope::Global);
        assert_eq!(
            store.resolve_oauth_token("producthunt", "other").as_deref(),
            Some("tok-live")
        );

        // Save per-agent override for scout — scout gets its own token while other keeps global.
        let mut scout_creds = creds.clone();
        scout_creds.access_token = "tok-scout".into();
        store
            .save_oauth("producthunt", Some("scout"), &scout_creds)
            .expect("save scout");
        let status = store
            .oauth_status("producthunt", Some("scout"))
            .expect("status")
            .expect("some");
        assert!(status.connected);
        assert_eq!(status.source, OAuthScope::Agent);
        assert_eq!(
            store.resolve_oauth_token("producthunt", "scout").as_deref(),
            Some("tok-scout")
        );
        assert_eq!(
            store.resolve_oauth_token("producthunt", "other").as_deref(),
            Some("tok-live")
        );
        assert_eq!(
            store.oauth_agents("producthunt").expect("agents"),
            vec!["scout"]
        );

        // Deleting scout's override falls back to global.
        assert!(
            store
                .delete_oauth("producthunt", Some("scout"))
                .expect("delete scout")
        );
        let fallback = store
            .oauth_status("producthunt", Some("scout"))
            .expect("fallback")
            .expect("some");
        assert_eq!(fallback.source, OAuthScope::Global);
        assert_eq!(
            store.resolve_oauth_token("producthunt", "scout").as_deref(),
            Some("tok-live")
        );

        // Deleting global leaves neither connected.
        assert!(
            store
                .delete_oauth("producthunt", None)
                .expect("delete global")
        );
        assert!(
            store
                .oauth_status("producthunt", Some("scout"))
                .expect("after")
                .is_none()
        );
    }
}
