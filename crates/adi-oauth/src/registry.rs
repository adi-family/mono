//! The flow orchestrator (ADI-MONO-248): ties the provider registry, the callback relay client
//! (`adi_relay::callback`), [`crate::flow`]'s PKCE/exchange mechanics, and [`crate::token`]'s
//! secret storage into the one thing a CLI command or an HTTP handler actually calls — `start`
//! a flow, then poll `status` until it's `Done` or `Error`.
//!
//! **One background pull loop for the whole registry, not one per flow.** A callback's `pull`
//! is already scoped to this node's whole relay identity (every callback it owns, across every
//! flow), so running N concurrent pollers for N concurrent flows would just have them race each
//! other over the same long-poll — one loop, started lazily on the first [`FlowRegistry::start`]
//! and never stopped afterward (same trade `adi-app`'s own webhook poller makes: a node that
//! has used this once keeps one idle long-poll connection alive for the rest of its life,
//! cheaper than re-deriving "is anything pending" well enough to shut it down and back up).

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use adi_relay::keys::RelayIdentity;
use adi_secrets::Secrets;

use crate::flow::{self, PendingAuth};
use crate::provider::{self, ProviderDef};

/// `ADI_CALLBACK_RELAY_URL` overrides the hosted default — self-host, or a scratch relay in a
/// test, the same escape hatch `ADI_OAUTH_ROUTER_URL` gives `adi-app`'s existing oauth-router
/// client.
const RELAY_URL_ENV: &str = "ADI_CALLBACK_RELAY_URL";
const DEFAULT_RELAY_URL: &str = "https://callback.withadi.dev";

/// A flow that hasn't heard back from the provider within this long is abandoned: marked
/// [`FlowStatus::Error`] rather than left `Pending` forever, and its callback is best-effort
/// deregistered. 15 minutes comfortably covers a human reading a consent screen.
pub const FLOW_TIMEOUT: Duration = Duration::from_secs(15 * 60);

/// A finished flow's entry is dropped this long after it last changed — long enough for a slow
/// poller to still see the final status, short enough not to accumulate forever on a node that
/// runs for months.
const FINISHED_RETENTION: Duration = Duration::from_secs(10 * 60);

/// How often the background loop re-checks for timeouts / retains-vs-drops when it has nothing
/// to pull for (no active flow at all).
const IDLE_POLL: Duration = Duration::from_secs(2);

#[must_use]
pub fn relay_url() -> String {
    std::env::var(RELAY_URL_ENV).unwrap_or_else(|_| DEFAULT_RELAY_URL.to_string())
}

/// What `start` hands back — enough for a CLI to print, or an HTTP handler to answer with.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StartedFlow {
    pub flow_id: String,
    pub authorize_url: String,
    pub callback_url: String,
}

/// A flow's current state — what `status` reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FlowStatus {
    /// Registered, waiting for the browser to complete the provider's consent screen.
    Pending,
    /// A code arrived and matched; exchanging it with the provider right now.
    Exchanging,
    /// Stored as a secret, this flow's own job is over. Carries the secret name it wrote.
    Done { name: String },
    /// Won't complete — a provider `error`, a state mismatch, an exchange failure, or a
    /// timeout. Carries a short, user-facing reason.
    Error { message: String },
}

#[derive(Debug)]
struct Flow {
    callback_id: String,
    pending: PendingAuth,
    provider: &'static ProviderDef,
    redirect_uri: String,
    project: Option<String>,
    name: String,
    description: Option<String>,
    status: FlowStatus,
    updated_at: Instant,
}

impl Flow {
    fn is_active(&self) -> bool {
        matches!(self.status, FlowStatus::Pending | FlowStatus::Exchanging)
    }
}

#[derive(Debug)]
pub struct FlowRegistry {
    secrets: Secrets,
    identity: Arc<RelayIdentity>,
    relay_url: String,
    flows: Mutex<HashMap<String, Flow>>,
    poller_started: AtomicBool,
}

/// The poller task's hold on [`FlowRegistry::poller_started`], given back when the task's
/// future is dropped. The loop never returns, so a drop means a panic unwound it or the runtime
/// it was spawned on went away, and clearing the flag is what lets the next
/// [`FlowRegistry::start`] spawn a replacement. A flag left set with no task behind it keeps
/// every later flow `Pending`, with nothing pulling for it or sweeping its timeout.
struct PollerSlot(Arc<FlowRegistry>);

impl Drop for PollerSlot {
    fn drop(&mut self) {
        self.0.poller_started.store(false, Ordering::SeqCst);
    }
}

/// The `adi-secrets` scope a flow's target secret lives in, rendered into the callback's own
/// registration `name` — stable per (node, project, secret name), which is what makes
/// registering the same secret's callback twice always answer with the same URL (point 4 of the
/// task: a provider like X needs that URL pasted into its portal exactly once).
fn callback_name(project: Option<&str>, name: &str) -> String {
    match project {
        Some(p) => format!("projects/{p}/{name}"),
        None => format!("global/{name}"),
    }
}

impl FlowRegistry {
    /// # Errors
    /// Whatever [`adi_relay::keys::load_or_create`] can fail with — the same node relay
    /// identity the webhook poller loads, shared across both relay capabilities.
    pub fn open(secrets: Secrets) -> anyhow::Result<Arc<Self>> {
        Ok(Arc::new(Self {
            secrets,
            identity: Arc::new(adi_relay::keys::load_or_create()?),
            relay_url: relay_url(),
            flows: Mutex::new(HashMap::new()),
            poller_started: AtomicBool::new(false),
        }))
    }

    /// For tests / an alternate install — an explicit identity and relay URL rather than this
    /// node's real `~/.adi/mono/relay/` keys and the hosted default.
    #[must_use]
    pub fn with_identity(
        secrets: Secrets,
        identity: RelayIdentity,
        relay_url: String,
    ) -> Arc<Self> {
        Arc::new(Self {
            secrets,
            identity: Arc::new(identity),
            relay_url,
            flows: Mutex::new(HashMap::new()),
            poller_started: AtomicBool::new(false),
        })
    }

    /// Register (or re-register — idempotent) this node's callback URL for `(project, name)`,
    /// without starting a flow or needing any client credentials yet — `adi-mono secrets oauth
    /// callback-url`'s own job: print the exact URL a human pastes into the provider's portal
    /// *before* they've even created the app that gives them a client id.
    ///
    /// # Errors
    /// The relay's own short, user-facing reason a registration failed.
    pub async fn register_callback_url(
        &self,
        project: Option<&str>,
        name: &str,
    ) -> Result<String, String> {
        let registered = adi_relay::callback::register(
            &self.relay_url,
            &self.identity,
            &callback_name(project, name),
            None,
            None,
        )
        .await?;
        Ok(registered.url)
    }

    /// Start a flow: register the callback (idempotent), build the authorize URL, and begin
    /// watching for the browser's redirect in the background. Returns immediately — the
    /// authorize URL is for whoever's starting this to open; the actual code exchange happens
    /// once it comes back, asynchronously (see this module's own doc comment).
    ///
    /// `scopes` defaults to the provider's own when empty; a provider with no default (Slack)
    /// requires the caller to name at least one.
    ///
    /// # Errors
    /// An unknown `provider_id`, a missing client credential (see
    /// [`crate::token::client_credentials`]), an empty scope list with no provider default, or
    /// the relay's own registration failure.
    pub async fn start(
        self: &Arc<Self>,
        provider_id: &str,
        project: Option<&str>,
        name: &str,
        scopes: Vec<String>,
        description: Option<String>,
    ) -> Result<StartedFlow, String> {
        let provider = provider::resolve(provider_id)
            .ok_or_else(|| format!("unknown provider {provider_id:?}"))?;
        self.start_with_provider(provider, project, name, scopes, description)
            .await
    }

    /// [`Self::start`]'s own implementation, taking an already-resolved provider — split out so
    /// a test can point a provider's endpoints at a fake server (`'static` because
    /// [`provider::resolve`] only ever hands back a reference into the compiled-in [`PROVIDERS`]
    /// table, and a test's own substitute needs the same lifetime, via `Box::leak`).
    ///
    /// [`PROVIDERS`]: crate::provider::PROVIDERS
    async fn start_with_provider(
        self: &Arc<Self>,
        provider: &'static ProviderDef,
        project: Option<&str>,
        name: &str,
        scopes: Vec<String>,
        description: Option<String>,
    ) -> Result<StartedFlow, String> {
        let (client_id, _client_secret) =
            crate::token::client_credentials(&self.secrets, provider, project)?;
        let scopes = if scopes.is_empty() {
            provider
                .default_scopes
                .iter()
                .map(ToString::to_string)
                .collect::<Vec<_>>()
        } else {
            scopes
        };
        if scopes.is_empty() {
            return Err(format!(
                "{} has no default scopes — pass at least one with --scope",
                provider.id
            ));
        }

        let callback_url = self.register_callback_url(project, name).await?;
        let (authorize_url, pending) = flow::start(provider, &callback_url, &client_id, &scopes);
        let flow_id = flow::random_token(16);

        let callback_id = callback_url
            .rsplit('/')
            .next()
            .unwrap_or_default()
            .to_string();
        self.flows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .insert(
                flow_id.clone(),
                Flow {
                    callback_id,
                    pending,
                    provider,
                    redirect_uri: callback_url.clone(),
                    project: project.map(ToString::to_string),
                    name: name.to_string(),
                    description,
                    status: FlowStatus::Pending,
                    updated_at: Instant::now(),
                },
            );

        self.ensure_poller_started();
        Ok(StartedFlow {
            flow_id,
            authorize_url,
            callback_url,
        })
    }

    #[must_use]
    pub fn status(&self, flow_id: &str) -> Option<FlowStatus> {
        self.flows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(flow_id)
            .map(|f| f.status.clone())
    }

    fn ensure_poller_started(self: &Arc<Self>) {
        if self
            .poller_started
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
        {
            let slot = PollerSlot(Arc::clone(self));
            tokio::spawn(async move { slot.0.run().await });
        }
    }

    /// Any callback id a currently-active flow is waiting on — what the background loop pulls
    /// for. (`pull` itself is scoped to the whole node identity regardless, but there's no
    /// point pulling at all with nothing active.)
    fn has_active_flows(&self) -> bool {
        self.flows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .values()
            .any(Flow::is_active)
    }

    async fn run(&self) {
        loop {
            self.sweep_timeouts_and_finished();
            if !self.has_active_flows() {
                tokio::time::sleep(IDLE_POLL).await;
                continue;
            }
            match adi_relay::callback::pull(&self.relay_url, &self.identity).await {
                Ok(records) => {
                    for record in records {
                        self.handle_record(record).await;
                    }
                }
                Err(error) => {
                    tracing::debug!(%error, "the OAuth callback poller could not reach the relay; retrying");
                    tokio::time::sleep(Duration::from_secs(2)).await;
                }
            }
        }
    }

    fn sweep_timeouts_and_finished(&self) {
        let mut flows = self
            .flows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        for flow in flows.values_mut() {
            if flow.is_active() && now.duration_since(flow.updated_at) > FLOW_TIMEOUT {
                flow.status = FlowStatus::Error {
                    message: "timed out waiting for the provider to redirect back".to_string(),
                };
                flow.updated_at = now;
            }
        }
        flows.retain(|_, flow| {
            flow.is_active() || now.duration_since(flow.updated_at) < FINISHED_RETENTION
        });
    }

    async fn handle_record(&self, record: adi_relay::callback::PulledCallback) {
        let Ok(opened) = adi_relay::seal::open(
            &self.identity.sealing,
            &record.callback_id,
            record.id,
            &record.sealed,
        ) else {
            tracing::debug!(callback_id = %record.callback_id, "a pulled callback record did not open with this node's sealing key — dropped");
            return;
        };
        let query = String::from_utf8_lossy(&opened).into_owned();
        let params = flow::parse_query(&query);
        let Some(state) = params.get("state").cloned() else {
            tracing::debug!(callback_id = %record.callback_id, "a pulled callback record had no state — dropped");
            return;
        };

        // Find the one active flow this record belongs to: same callback id *and* the exact
        // `state` that flow's own `start` generated. Two flows can share a callback id (a retry
        // started before the first timed out); `state` is what tells them apart, the same
        // reason it exists at all.
        let flow_id = {
            let flows = self
                .flows
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            flows
                .iter()
                .find(|(_, f)| {
                    f.is_active() && f.callback_id == record.callback_id && f.pending.state == state
                })
                .map(|(id, _)| id.clone())
        };
        let Some(flow_id) = flow_id else {
            tracing::debug!(callback_id = %record.callback_id, "a pulled callback record matched no active flow's state — dropped");
            return;
        };

        if let Some(error) = params.get("error") {
            let message = params
                .get("error_description")
                .cloned()
                .unwrap_or_else(|| error.clone());
            self.set_status(&flow_id, FlowStatus::Error { message });
            return;
        }
        let Some(code) = params.get("code").cloned() else {
            self.set_status(
                &flow_id,
                FlowStatus::Error {
                    message: "the provider redirected back with neither code nor error".to_string(),
                },
            );
            return;
        };

        self.set_status(&flow_id, FlowStatus::Exchanging);
        self.exchange_and_store(&flow_id, &code).await;
    }

    async fn exchange_and_store(&self, flow_id: &str, code: &str) {
        let (provider, redirect_uri, project, name, description, code_verifier) = {
            let flows = self
                .flows
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let Some(flow) = flows.get(flow_id) else {
                return;
            };
            (
                flow.provider,
                flow.redirect_uri.clone(),
                flow.project.clone(),
                flow.name.clone(),
                flow.description.clone(),
                flow.pending.code_verifier.clone(),
            )
        };
        let result = async {
            let (client_id, client_secret) =
                crate::token::client_credentials(&self.secrets, provider, project.as_deref())?;
            let token = flow::exchange_code(
                provider,
                &client_id,
                &client_secret,
                code,
                &redirect_uri,
                code_verifier.as_deref(),
            )
            .await?;
            crate::token::store_token(
                &self.secrets,
                project.as_deref(),
                &name,
                provider.id,
                &token,
                None,
                description.as_deref(),
            )?;
            Ok::<(), String>(())
        }
        .await;
        match result {
            Ok(()) => self.set_status(flow_id, FlowStatus::Done { name }),
            Err(message) => self.set_status(flow_id, FlowStatus::Error { message }),
        }
    }

    fn set_status(&self, flow_id: &str, status: FlowStatus) {
        let mut flows = self
            .flows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(flow) = flows.get_mut(flow_id) {
            flow.status = status;
            flow.updated_at = Instant::now();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::SocketAddr;

    use tokio::net::{TcpListener, TcpStream};

    fn scratch_secrets(tag: &str) -> Secrets {
        let root = std::env::temp_dir().join(format!(
            "adi-oauth-registry-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        Secrets::with_config(adi_config::Config::with_root(root))
    }

    fn scratch_identity(tag: &str) -> RelayIdentity {
        let root = std::env::temp_dir().join(format!(
            "adi-oauth-registry-identity-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        adi_relay::keys::load_or_create_in(&adi_config::Config::with_root(root))
            .expect("mint a scratch identity")
    }

    /// A real `adi-relay-server` callback relay, in-process, on an ephemeral port — the same
    /// minimal accept loop `adi-relay-server`'s own `main.rs` runs, reimplemented here against
    /// only its public API (this crate cannot depend on that binary's private `dispatch`).
    async fn start_relay() -> SocketAddr {
        let db = tempfile::NamedTempFile::new().expect("scratch db");
        let config = adi_relay_server::config::Config::parse(&format!(
            "mode=\"public\"\nbind=\"127.0.0.1:0\"\ndb_path=\"{}\"\nhostname=\"relay.example\"\n[callback_limits]\npull_long_poll_secs = 1\n",
            db.path().display()
        ))
        .expect("parses");
        let state = Arc::new(adi_relay_server::AppState::open(config).expect("open"));
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let addr = listener.local_addr().expect("addr");
        tokio::spawn(async move {
            loop {
                let Ok((stream, peer)) = listener.accept().await else {
                    return;
                };
                let state = Arc::clone(&state);
                tokio::spawn(async move {
                    let _ = relay_handle(stream, peer, &state).await;
                });
            }
        });
        std::mem::forget(db);
        addr
    }

    async fn relay_handle(
        mut stream: TcpStream,
        peer: SocketAddr,
        state: &adi_relay_server::AppState,
    ) -> anyhow::Result<()> {
        let Some(req) =
            adi_relay_server::http::read_request(&mut stream, state.config.limits.max_body_bytes)
                .await?
        else {
            return Ok(());
        };
        let remote_ip = peer.ip().to_string();
        let path_and_query = req.path.as_str();
        let resp = match (req.method.as_str(), req.route_path()) {
            ("POST", "/v1/callbacks") => {
                adi_relay_server::routes::callback_register(
                    state,
                    &req.headers,
                    path_and_query,
                    &req.body,
                    &remote_ip,
                )
                .await
            }
            ("GET", "/v1/callback-pull") => {
                adi_relay_server::routes::callback_pull(
                    state,
                    &req.headers,
                    path_and_query,
                    &remote_ip,
                )
                .await
            }
            ("GET", p) if !p.starts_with("/v1") && p != "/healthz" => {
                let id = p.trim_start_matches('/');
                let query = req.path.split_once('?').map_or("", |(_, q)| q);
                let (status, html) = adi_relay_server::routes::callback_ingress(state, id, query);
                adi_relay_server::http::write_html(&mut stream, status, &html).await?;
                return Ok(());
            }
            _ => adi_relay_server::err(404, "not_found", "no such route"),
        };
        adi_relay_server::http::write_json(&mut stream, resp.status, &resp.body).await?;
        Ok(())
    }

    /// A minimal fake OAuth token endpoint: one request, one fixed JSON response, with the
    /// full request text handed back for assertions — the `flow.rs`-tests' own fixture,
    /// duplicated here (not shared across crates) because it's a dozen lines and the two test
    /// modules otherwise have no reason to depend on each other's internals.
    async fn fake_token_endpoint(
        response_body: &'static str,
    ) -> (SocketAddr, tokio::sync::oneshot::Receiver<String>) {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = tokio::sync::oneshot::channel();
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let mut received = Vec::new();
            let body_len = loop {
                let n = stream.read(&mut buf).await.unwrap_or(0);
                if n == 0 {
                    break 0;
                }
                received.extend_from_slice(&buf[..n]);
                let Some(head_end) = received.windows(4).position(|w| w == b"\r\n\r\n") else {
                    continue;
                };
                let head_text = String::from_utf8_lossy(&received[..head_end]);
                let declared = head_text
                    .lines()
                    .find_map(|l| {
                        l.to_ascii_lowercase()
                            .strip_prefix("content-length:")
                            .map(|v| v.trim().to_string())
                    })
                    .and_then(|v| v.parse::<usize>().ok())
                    .unwrap_or(0);
                if received.len() >= head_end + 4 + declared {
                    break declared;
                }
            };
            let _ = body_len;
            let request = String::from_utf8_lossy(&received).into_owned();
            let response = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{response_body}",
                response_body.len(),
            );
            let _ = stream.write_all(response.as_bytes()).await;
            let _ = tx.send(request);
        });
        (addr, rx)
    }

    fn pkce_provider_at(addr: SocketAddr) -> &'static ProviderDef {
        Box::leak(Box::new(ProviderDef {
            token_url: Box::leak(format!("http://{addr}").into_boxed_str()),
            ..provider::X
        }))
    }

    /// A browser's `GET /<id>?code=…&state=…`, sent unauthenticated exactly the way a provider
    /// redirect would, against the real in-process relay. Returns the relay's raw response.
    async fn browser_hits_callback(
        relay_addr: SocketAddr,
        callback_url: &str,
        query: &str,
    ) -> String {
        use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};
        let id = callback_url.rsplit('/').next().unwrap();
        let mut stream = TcpStream::connect(relay_addr).await.unwrap();
        stream
            .write_all(format!("GET /{id}?{query} HTTP/1.1\r\nHost: relay\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes())
            .await
            .unwrap();
        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        String::from_utf8_lossy(&response).into_owned()
    }

    /// Poll `registry.status(flow_id)` until it stops being `Pending`/`Exchanging`, or panic
    /// after a generous deadline — the background poller runs on its own schedule, so a test
    /// has to wait for it rather than assert immediately.
    async fn wait_for_terminal(registry: &Arc<FlowRegistry>, flow_id: &str) -> FlowStatus {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            match registry.status(flow_id) {
                Some(FlowStatus::Pending | FlowStatus::Exchanging) | None => {}
                Some(terminal) => return terminal,
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "flow did not reach a terminal status in time"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// A registry against the relay at `relay_addr` that already holds the client credentials
    /// an X-shaped flow needs.
    fn registry_with_x_client(tag: &str, relay_addr: SocketAddr) -> Arc<FlowRegistry> {
        let secrets = scratch_secrets(tag);
        secrets.set(None, "X_CLIENT_ID", "cid", None).unwrap();
        secrets
            .set(None, "X_CLIENT_SECRET", "csecret", None)
            .unwrap();
        FlowRegistry::with_identity(
            secrets,
            scratch_identity(tag),
            format!("http://{relay_addr}"),
        )
    }

    /// One whole sign-in for `X_TOKEN`: start the flow, play the provider's redirect back with
    /// that flow's own `state`, and wait for the poller to be done with it.
    async fn sign_in(
        registry: &Arc<FlowRegistry>,
        relay_addr: SocketAddr,
        provider: &'static ProviderDef,
    ) -> FlowStatus {
        let started = registry
            .start_with_provider(provider, None, "X_TOKEN", vec![], None)
            .await
            .expect("starts");
        let state = started
            .authorize_url
            .split("state=")
            .nth(1)
            .unwrap()
            .split('&')
            .next()
            .unwrap();
        browser_hits_callback(
            relay_addr,
            &started.callback_url,
            &format!("code=auth-code-1&state={state}"),
        )
        .await;
        wait_for_terminal(registry, &started.flow_id).await
    }

    /// The whole thing end to end (ADI-MONO-248): `start` registers a callback against a real
    /// relay and builds a PKCE authorize URL; a simulated browser hits the callback with
    /// `code`/`state`; the registry's own background poller pulls it, matches it to this flow
    /// by `state`, exchanges the code against a fake X-shaped (PKCE + Basic) token endpoint,
    /// and the result lands as a real `adi-secrets` OAuth secret — refreshable, with the
    /// provider's refresh token intact.
    #[tokio::test]
    async fn start_to_done_round_trips_through_a_real_relay_and_a_fake_provider() {
        let relay_addr = start_relay().await;
        let (token_addr, _rx) = fake_token_endpoint(
            r#"{"access_token":"at-1","refresh_token":"rt-1","expires_in":3600,"scope":"tweet.read offline.access"}"#,
        )
        .await;
        let provider = pkce_provider_at(token_addr);

        let secrets = scratch_secrets("start-to-done");
        secrets.set(None, "X_CLIENT_ID", "cid", None).unwrap();
        secrets
            .set(None, "X_CLIENT_SECRET", "csecret", None)
            .unwrap();
        let identity = scratch_identity("start-to-done");
        let registry =
            FlowRegistry::with_identity(secrets.clone(), identity, format!("http://{relay_addr}"));

        let started = registry
            .start_with_provider(provider, None, "X_TOKEN", vec![], None)
            .await
            .expect("starts");
        assert!(
            started.authorize_url.contains("code_challenge="),
            "{}",
            started.authorize_url
        );
        assert_eq!(registry.status(&started.flow_id), Some(FlowStatus::Pending));

        let state = started
            .authorize_url
            .split("state=")
            .nth(1)
            .unwrap()
            .split('&')
            .next()
            .unwrap();
        browser_hits_callback(
            relay_addr,
            &started.callback_url,
            &format!("code=auth-code-1&state={state}"),
        )
        .await;

        let status = wait_for_terminal(&registry, &started.flow_id).await;
        assert_eq!(
            status,
            FlowStatus::Done {
                name: "X_TOKEN".to_string()
            }
        );

        assert_eq!(secrets.reveal(None, "X_TOKEN").unwrap().unwrap(), "at-1");
        assert_eq!(
            secrets.reveal_refresh(None, "X_TOKEN").unwrap().unwrap(),
            "rt-1"
        );
    }

    /// A provider redirect carrying `error` (the user denied consent) must land as
    /// `FlowStatus::Error`, never silently dropped or left `Pending` forever.
    #[tokio::test]
    async fn a_provider_error_redirect_surfaces_as_flow_error() {
        let relay_addr = start_relay().await;
        let (token_addr, _rx) = fake_token_endpoint(r#"{"access_token":"unused"}"#).await;
        let provider = pkce_provider_at(token_addr);

        let secrets = scratch_secrets("provider-error");
        secrets.set(None, "X_CLIENT_ID", "cid", None).unwrap();
        secrets
            .set(None, "X_CLIENT_SECRET", "csecret", None)
            .unwrap();
        let identity = scratch_identity("provider-error");
        let registry =
            FlowRegistry::with_identity(secrets, identity, format!("http://{relay_addr}"));

        let started = registry
            .start_with_provider(provider, None, "X_TOKEN", vec![], None)
            .await
            .expect("starts");
        let state = started
            .authorize_url
            .split("state=")
            .nth(1)
            .unwrap()
            .split('&')
            .next()
            .unwrap();
        browser_hits_callback(
            relay_addr,
            &started.callback_url,
            &format!("error=access_denied&error_description=user+said+no&state={state}"),
        )
        .await;

        let status = wait_for_terminal(&registry, &started.flow_id).await;
        assert_eq!(
            status,
            FlowStatus::Error {
                message: "user said no".to_string()
            }
        );
    }

    /// A stray hit on one of this node's callback URLs must not cost the node its sign-ins. The
    /// record is already waiting on the relay when the flow starts, so the poller meets it
    /// first, and still has to pull, match and exchange the real redirect behind it.
    #[tokio::test]
    async fn a_malformed_callback_query_does_not_stop_the_poller() {
        let relay_addr = start_relay().await;
        let (token_addr, _rx) = fake_token_endpoint(r#"{"access_token":"at-1"}"#).await;
        let registry = registry_with_x_client("malformed-query", relay_addr);

        // Sent to a second callback of the same node: the relay holds at most one undelivered
        // record per callback id, so on the flow's own it would refuse the real redirect that
        // has to follow.
        let other_callback = registry
            .register_callback_url(None, "OTHER_TOKEN")
            .await
            .expect("registers");
        let answer = browser_hits_callback(relay_addr, &other_callback, "state=%€").await;
        assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");

        let status = sign_in(&registry, relay_addr, pkce_provider_at(token_addr)).await;
        assert_eq!(
            status,
            FlowStatus::Done {
                name: "X_TOKEN".to_string()
            }
        );
    }

    /// The registry has one poller, so one that dies has to give its slot back: the next
    /// `start` must be able to spawn a replacement, or every later flow stays `Pending` with
    /// nothing pulling for it or timing it out. The first poller here dies of a real panic —
    /// tokio's `sleep` panics on a runtime built without a time driver, and that sleep is the
    /// first thing an idle poller reaches.
    #[test]
    fn a_sign_in_started_after_the_poller_panicked_still_completes() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .expect("runtime");
        let (relay_addr, provider) = runtime.block_on(async {
            let relay_addr = start_relay().await;
            let (token_addr, _rx) = fake_token_endpoint(r#"{"access_token":"at-1"}"#).await;
            (relay_addr, pkce_provider_at(token_addr))
        });
        let registry = registry_with_x_client("poller-respawn", relay_addr);

        let no_timers = tokio::runtime::Builder::new_current_thread()
            .build()
            .expect("runtime");
        no_timers.block_on(async {
            registry.ensure_poller_started();
            assert!(registry.poller_started.load(Ordering::SeqCst));
            tokio::task::yield_now().await;
            assert!(
                !registry.poller_started.load(Ordering::SeqCst),
                "a poller that panicked must not keep the registry's one poller slot"
            );
        });

        let status = runtime.block_on(sign_in(&registry, relay_addr, provider));
        assert_eq!(
            status,
            FlowStatus::Done {
                name: "X_TOKEN".to_string()
            }
        );
    }

    /// Registering the same (project, name) twice must answer with the same callback URL —
    /// point 4 of the task: a provider needs that URL pasted into its portal exactly once.
    #[tokio::test]
    async fn register_callback_url_is_idempotent_by_project_and_name() {
        let relay_addr = start_relay().await;
        let secrets = scratch_secrets("idempotent-callback");
        let identity = scratch_identity("idempotent-callback");
        let registry =
            FlowRegistry::with_identity(secrets, identity, format!("http://{relay_addr}"));

        let first = registry
            .register_callback_url(None, "X_TOKEN")
            .await
            .expect("registers");
        let second = registry
            .register_callback_url(None, "X_TOKEN")
            .await
            .expect("registers again");
        assert_eq!(first, second);
    }
}
