//! Control-panel webapp and JSON API behind `app.adi`.
//!
//! The React build in `apps/primary-ui/frontend/dist-primary` is embedded at compile time. Set
//! `ADI_PRIMARY_UI_DIST` to serve a build from disk while developing.
//! to serve a build from disk. API handlers and shared DTOs live in `adi_webapp_api`.

mod awaits;
mod calls;
mod channels;
mod custom_chats;
mod event_log;
mod lease_worker;
mod leases;
mod live;
mod mcp_bridge;
mod node;
mod primary_ui;
mod prober;
mod projects;
mod relay;
mod scan;
mod transfer;
mod viewer;
mod ws;

use std::collections::HashMap;
use std::collections::hash_map::Entry;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Instant;

use adi_agents::Agents;
use adi_db::Db;
use adi_events::Events;
use adi_events::access_log::{self, AccessEntry, HttpRecord};
use adi_knowledge::KnowledgeStore;
use adi_mcp::McpServers;
use adi_mesh::{Daemon, join};
use adi_ports_manager::Ports;
use adi_projects::Projects;
use adi_secrets::Secrets;
use adi_tasks::Tasks;
use adi_tools::Tools;
use adi_triggers::{EventDispatcher, Supervisor, Triggers};
use adi_usage::Usage;
use adi_webapp_api::handlers::Response;
use adi_webapp_api::{handlers, http, origin};
use include_dir::{Dir, include_dir};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, broadcast};
use tracing::{debug, info, warn};

/// Shared stores and runtime state for all connections.
struct App {
    ports: Ports,
    projects: Projects,
    secrets: Secrets,
    db: Db,
    tasks: Tasks,
    tools: Tools,
    mcp: McpServers,
    agents: Agents,
    /// The BYO-credentials lease table and this boot's session key (ADI-MONO-180
    /// P2.3) — the same `Arc` `agents` was opened with via
    /// `Agents::with_lease_values`, kept here too because the `/api/leases/*` routes act on it
    /// directly and `Agents` exposes no mutator for it.
    leases: Arc<leases::LeaseTable>,
    lease_session: adi_mesh::lease_seal::SessionKey,
    /// Keep the lazily loaded embedding model alive across requests.
    knowledge: KnowledgeStore,
    triggers: Triggers,
    trigger_supervisor: Arc<Supervisor>,
    events: Events,
    workflows: adi_workflows::Engine,
    mesh: MeshCtl,
    /// Optional disk override for the React UI (`ADI_PRIMARY_UI_DIST`).
    primary_ui: Option<primary_ui::PrimaryUi>,
    graphql: adi_webapp_api::graphql::AppSchema,
    start: Instant,
    reads: Reads,
    live: live::Hub,
    calls: calls::CallHub,
    /// `None` only if this node's relay keypair couldn't be loaded at startup (the same rare
    /// failure `relay::start` logs and disables the webhook poller for) — every `/api/oauth/*`
    /// handler answers 500 rather than panicking when this is absent.
    oauth_flows: Option<Arc<adi_oauth::registry::FlowRegistry>>,
}

/// Owns the in-process mesh daemon; the mutex serializes start, stop, and join.
#[derive(Debug, Default)]
struct MeshCtl {
    daemon: Mutex<Option<Daemon>>,
}

impl MeshCtl {
    async fn running(&self) -> bool {
        self.daemon.lock().await.is_some()
    }

    async fn start(&self) -> anyhow::Result<()> {
        let mut slot = self.daemon.lock().await;
        if slot.is_none() {
            // Reuse stored node passwords for links opened through the mesh gateway.
            *slot = Some(Daemon::start_with(Some(Arc::new(viewer::HeldCredentials))).await?);
        }
        Ok(())
    }

    async fn stop(&self) {
        if let Some(daemon) = self.daemon.lock().await.take() {
            daemon.stop().await;
        }
    }

    /// Reuse the running endpoint: a second endpoint with the same identity races for its relay.
    /// Hold the lock across the handshake so a concurrent start cannot bind another endpoint.
    ///
    /// `grant_back` is ADI-MONO-171 G4's one-way-join choice — see
    /// `adi_mesh::join::record_viewer`.
    async fn join(&self, token: &str, grant_back: bool) -> anyhow::Result<join::Joined> {
        match self.daemon.lock().await.as_ref() {
            Some(daemon) => daemon.join(token, grant_back).await,
            None => join::join_with(token, grant_back).await,
        }
    }
}

/// Coalesce identical in-flight reads. Only [`shared_read_key`] routes participate;
/// mutations must never share a response.
#[derive(Debug, Default)]
struct Reads {
    inflight: std::sync::Mutex<HashMap<String, broadcast::Sender<Arc<Response>>>>,
}

impl Reads {
    async fn shared<F>(&self, key: String, compute: F) -> Arc<Response>
    where
        F: FnOnce() -> Response + Send + 'static,
    {
        // Release the map lock before computing or waiting for the response.
        let joined = {
            let mut inflight = self.inflight();
            match inflight.entry(key.clone()) {
                Entry::Occupied(leader) => Some(leader.get().subscribe()),
                Entry::Vacant(slot) => {
                    slot.insert(broadcast::channel(1).0);
                    None
                }
            }
        };

        if let Some(mut answer) = joined {
            return answer.recv().await.unwrap_or_else(|_| {
                // Handler panics become 500s in `blocking`; this covers a dropped leader.
                Arc::new(handlers::error(500, "the shared read was dropped"))
            });
        }

        let response = Arc::new(blocking(compute).await);
        // Remove before publishing so new callers start a fresh read.
        if let Some(waiting) = self.inflight().remove(&key) {
            let _ = waiting.send(Arc::clone(&response));
        }
        response
    }

    /// Recover a poisoned lock so later requests can still use the map.
    fn inflight(
        &self,
    ) -> std::sync::MutexGuard<'_, HashMap<String, broadcast::Sender<Arc<Response>>>> {
        self.inflight
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// Keep file I/O and subprocess work off the async runtime workers.
async fn blocking<F>(work: F) -> Response
where
    F: FnOnce() -> Response + Send + 'static,
{
    tokio::task::spawn_blocking(work)
        .await
        .unwrap_or_else(|e| handlers::error(500, &format!("the request handler failed: {e}")))
}

/// Embedded React UI build; [`serve_asset`] uses a placeholder if `index.html` is absent.
static PRIMARY_UI: Dir<'_> =
    include_dir!("$CARGO_MANIFEST_DIR/../../apps/primary-ui/frontend/dist-primary");

const SERVICE: &str = "adi-app";
/// Prefer the release tag from `build.rs` to the workspace version.
const VERSION: &str = match option_env!("ADI_VERSION") {
    Some(v) if !v.is_empty() => v,
    _ => env!("CARGO_PKG_VERSION"),
};

const DEFAULT_PORT: u16 = 8090;

/// Bound shutdown time for triggers that ignore SIGTERM.
const TRIGGER_STOP_GRACE: std::time::Duration = std::time::Duration::from_secs(8);

/// How long the accept loop waits after a failed `accept`. Running out of descriptors leaves the
/// refused connection in the backlog, so without a pause the next `accept` fails the same way at
/// once and the loop spins until something else closes a file.
const ACCEPT_ERROR_BACKOFF: std::time::Duration = std::time::Duration::from_millis(100);

/// `rustls-no-provider` requires an explicit provider. Call at client construction so tests
/// that bypass `main` also work; an already-installed provider is harmless.
pub(crate) fn ensure_tls_provider() {
    rustls::crypto::ring::default_provider()
        .install_default()
        .ok();
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // launchd starts a service with 256 descriptors, which one busy moment here has been enough to
    // use up. First thing, because every child spawned from here on inherits the limit in force.
    let fd_limit = adi_osext::raise_fd_limit();

    if std::env::args().any(|arg| arg == "--print-graphql-schema") {
        print!("{}", adi_webapp_api::graphql::schema_sdl());
        return Ok(());
    }

    let filter = tracing_subscriber::EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info"));
    use tracing_subscriber::prelude::*;
    tracing_subscriber::registry()
        .with(
            tracing_subscriber::fmt::layer()
                .with_target(false)
                .with_filter(filter),
        )
        .with(adi_events::diagnostics::DiagnosticLayer::new(
            Events::open(),
            "adi-app",
        ))
        .init();

    let addr = listen_addr();
    let listener = TcpListener::bind(addr).await?;
    let local = listener.local_addr().unwrap_or(addr);
    let ports = Ports::new();
    let projects = Projects::open();
    let secrets = Secrets::open();
    let tasks = Tasks::open();
    let tools = Tools::open();
    let mcp = McpServers::open();
    // Tool seeding is best-effort so a store error cannot prevent startup.
    if let Err(e) = tools
        .seed_system()
        .and_then(|_| tools.sync_bin().map(|_| ()))
    {
        warn!(error = %e, "seeding system tools failed");
    }
    // Upgrade existing installs to the Hive-managed channel service. Provisioning failure
    // leaves the control panel usable; Hive owns the service's process and assigned port.
    if let Err(e) = adi_core::channels::ensure() {
        warn!(error = %e, "provisioning the Hive channel service failed");
    }
    if let Err(e) = adi_core::mcp_bridge::ensure() {
        warn!(error = %e, "provisioning the Hive MCP bridge service failed");
    }
    // Initialize WAL before other users open the database; seed the shared Bun client.
    let db = Db::open();
    if let Err(e) = db.bootstrap() {
        warn!(error = %e, "bootstrapping the shared database failed");
    }
    if let Err(e) = adi_sdk::ensure_client(db.config()) {
        warn!(error = %e, "seeding the @adi/sdk Bun client failed");
    }
    // The BYO-credentials lease table (ADI-MONO-180 P2.3) — built
    // before `Agents::open` so the same `Arc` goes into both `App` and `Agents::with_lease_values`.
    let leases = Arc::new(leases::LeaseTable::default());
    let lease_session = adi_mesh::lease_seal::SessionKey::generate();
    // Where a leased run's children forward `adi-mono agents run` to reach this very lease
    // (ADI-MONO-182 P3.1) — always loopback, never the address a
    // peer would dial this node at, because the capability is honoured only from loopback (P3.2).
    let agents = Agents::open()
        .with_lease_values(Arc::clone(&leases) as Arc<dyn adi_agents::LeaseValues>)
        .with_lease_url(format!("http://127.0.0.1:{}", local.port()));
    // Migrate before consumers read definitions; log failures so the panel remains usable.
    match adi_agents::migrations::on_boot(&agents) {
        Ok(applied) => {
            if applied.agents > 0 {
                info!(
                    agents = applied.agents,
                    steps = %applied.steps.join(", "),
                    "migrated agent definitions"
                );
                for note in &applied.notes {
                    info!(%note, "migration");
                }
            }
            for (agent, why) in &applied.held {
                warn!(%agent, %why, "migration held an agent back");
            }
            if !applied.ahead.is_empty() {
                warn!(
                    agents = applied.ahead.len(),
                    writes = adi_agents::MANIFEST_VERSION,
                    claims = applied.ahead.values().copied().max().unwrap_or_default(),
                    "agent definitions are from a NEWER adi and were left alone — upgrade this binary"
                );
            }
        }
        Err(e) => warn!(error = %e, "migrating agent definitions failed"),
    }
    let knowledge = KnowledgeStore::open();
    let triggers = Triggers::open();
    let events = Events::open();
    let workflows = adi_workflows::Engine::open();
    if let Err(e) = workflows.bootstrap() {
        warn!(error = %e, "seeding the @adi/workflows Bun client failed");
    }
    let trigger_supervisor = Supervisor::start(triggers.clone());
    // Each consumer of the shared event log owns its own cursor, so this dispatcher and anything
    // else reading the log (the Hive channel service observes conversation state independently)
    // never race each other for the same rows.
    let event_dispatcher = EventDispatcher::start_watched(
        triggers.clone(),
        awaits::start(agents.clone(), workflows.clone()),
    );
    // Its own cursor on the same log, exactly like the dispatcher above — see that field's own
    // comment. On by default (ADI-MONO-157; `adi_usage::DEFAULT_ENABLED`); switched off, it still
    // catches up and acks, but queues and sends nothing.
    let usage = Usage::start_watched(
        projects.config().clone(),
        events.clone(),
        agents.clone(),
        projects.clone(),
        VERSION,
    );
    event_log::start(tasks.clone(), events.clone());
    prober::start(agents.clone());
    // The device side of auto-unlocking a server connection
    // (ADI-MONO-180 P2.4's own gap, closed by ADI-MONO-181) — this machine acting as a paired
    // peer dialling *out*, independent of whether this machine's own `[user_secrets]` is enabled.
    lease_worker::start(secrets.clone());
    // The webhook relay poller (ADI-MONO-223) — always loopback, for
    // the same reason `agents.with_lease_url` above is: the replay this exercises is honoured
    // only from this process's own listener, never the address a peer would dial this node at.
    relay::start(
        triggers.clone(),
        format!("http://127.0.0.1:{}", local.port()),
    );
    // The OAuth callback relay flow registry (ADI-MONO-248) — shares this node's relay keypair
    // with the webhook poller above (one relay identity, two capabilities), loaded once here
    // rather than inside every handler.
    let oauth_flows = match adi_oauth::registry::FlowRegistry::open(secrets.clone()) {
        Ok(registry) => Some(registry),
        Err(error) => {
            warn!(%error, "could not load this node's relay keypair; /api/oauth/* is disabled for this boot");
            None
        }
    };
    let primary_ui = primary_ui_override();
    info!(
        %local,
        registry = %ports.config().registry_path.display(),
        fd_limit,
        "adi-app listening"
    );

    let start = Instant::now();
    let graphql = adi_webapp_api::graphql::build_schema(adi_webapp_api::graphql::GraphqlContext {
        service: SERVICE,
        version: VERSION,
        start,
        projects: projects.clone(),
        tasks: tasks.clone(),
        agents: agents.clone(),
        events: events.clone(),
        knowledge: knowledge.clone(),
    });

    let app = Arc::new(App {
        ports,
        projects,
        secrets,
        db,
        tasks,
        tools,
        mcp,
        agents,
        leases,
        lease_session,
        knowledge,
        triggers,
        trigger_supervisor,
        events,
        workflows,
        mesh: MeshCtl::default(),
        primary_ui,
        graphql,
        start,
        reads: Reads::default(),
        live: live::Hub::default(),
        calls: calls::CallHub::default(),
        oauth_flows,
    });

    live::start(Arc::clone(&app));

    // Respect the persisted mesh choice; a fresh install starts with the mesh disabled.
    {
        let app = Arc::clone(&app);
        tokio::spawn(async move {
            match adi_mesh::config::MeshConfig::load() {
                Ok(cfg) if cfg.enabled() => match app.mesh.start().await {
                    Ok(()) => info!("mesh autostarted"),
                    Err(e) => warn!(error = %e, "mesh autostart failed"),
                },
                Ok(_) => info!(
                    "mesh is off; turn it on from the Mesh page, `adi-mono mesh enable`, or by \
                     joining a fleet"
                ),
                Err(e) => warn!(error = %e, "could not read mesh config; mesh not autostarted"),
            }
        });
    }

    // One signal listener for the life of the loop rather than one per pass: tokio drops a signal
    // that arrives while nothing is subscribed, so a SIGTERM landing in the pause below would
    // otherwise be lost.
    let shutdown = adi_osext::shutdown_signal();
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((stream, peer)) => {
                    let app = Arc::clone(&app);
                    tokio::spawn(async move {
                        if let Err(e) = handle(stream, &app).await {
                            debug!(%peer, error = %e, "connection error");
                        }
                    });
                }
                Err(e) => {
                    warn!(error = %e, "accept failed");
                    tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                }
            },
            () = &mut shutdown => {
                info!("shutdown signal received; stopping");
                break;
            }
        }
    }
    // Trigger process groups outlive this process unless explicitly stopped.
    app.trigger_supervisor.stop(TRIGGER_STOP_GRACE).await;
    event_dispatcher.stop(TRIGGER_STOP_GRACE).await;
    usage.stop(TRIGGER_STOP_GRACE).await;
    app.mesh.stop().await;
    Ok(())
}

/// An explicit address/port argument takes precedence over `$PORT`, then [`DEFAULT_PORT`].
fn listen_addr() -> SocketAddr {
    if let Some(arg) = std::env::args().nth(1) {
        if let Ok(addr) = arg.parse::<SocketAddr>() {
            return addr;
        }
        if let Ok(port) = arg.parse::<u16>() {
            return SocketAddr::from(([127, 0, 0, 1], port));
        }
        warn!(arg = %arg, "ignoring unparseable listen argument");
    }
    let port = std::env::var("PORT")
        .ok()
        .and_then(|v| v.trim().parse::<u16>().ok())
        .unwrap_or(DEFAULT_PORT);
    SocketAddr::from(([127, 0, 0, 1], port))
}

async fn handle(mut stream: TcpStream, app: &Arc<App>) -> anyhow::Result<()> {
    let started = Instant::now();
    let Some(req) = http::read_request(&mut stream).await? else {
        return Ok(());
    };
    debug!(method = %req.method, path = %req.path, "request");

    // This panel has no login. Reject cross-site API requests before routing, including
    // websocket upgrades, whose handshake must pass the same origin check.
    if req.route_path().starts_with("/api")
        && let Err(refusal) = origin::check(&req)
    {
        warn!(
            path = %req.path,
            origin = req.header("origin").unwrap_or("-"),
            status = refusal.status,
            "refused a request from another site",
        );
        let response = handlers::error(refusal.status, &refusal.message);
        record_api_access(
            &req,
            i32::from(response.status),
            started,
            response.body.len(),
        );
        return http::write_json(&mut stream, response.status, &response.body).await;
    }

    let extension_origin = if req.route_path().starts_with("/api") {
        origin::extension_origin(&req)
    } else {
        None
    };

    if req.method == "OPTIONS"
        && req.route_path().starts_with("/api")
        && let Some(ext_origin) = extension_origin.as_deref()
    {
        record_api_access(&req, 204, started, 0);
        return http::write_cors_preflight(&mut stream, ext_origin).await;
    }

    // Enforce comprehensive ACL on EVERY /api/* request (including WebSocket upgrades, binary
    // downloads, remote node proxies, and GraphiQL) before any fast-path branch runs.
    if req.route_path().starts_with("/api")
        && let Some(refusal) = acl_refusal(&app.projects, &req)
    {
        record_api_access(&req, i32::from(refusal.status), started, refusal.body.len());
        return http::write_json_with_cors(
            &mut stream,
            refusal.status,
            &refusal.body,
            extension_origin.as_deref(),
        )
        .await;
    }

    if req.method == "GET" && req.route_path() == "/api/ws" && req.is_websocket_upgrade() {
        record_api_access(&req, 101, started, 0);
        return live::serve(stream, &req, app).await;
    }

    if req.method == "GET" && req.route_path() == "/api/calls/ws" && req.is_websocket_upgrade() {
        record_api_access(&req, 101, started, 0);
        return calls::serve(stream, &req, app, fleet_sender(&req)).await;
    }

    if req.method == "GET"
        && req.is_websocket_upgrade()
        && let Some((node, rest)) = viewer::split_node_ws_path(&req.path)
    {
        record_api_access(&req, 101, started, 0);
        return viewer::proxy_ws(stream, &req, &app.secrets, node, rest).await;
    }

    // Binary responses bypass the JSON router.
    if req.method == "GET"
        && let Some(id) = req.route_path().strip_prefix("/api/agents/attachment/")
    {
        return serve_attachment(&mut stream, &app.agents, id).await;
    }

    if req.method == "GET"
        && let Some((node, rest)) = viewer::split_node_path(&req.path)
        && rest
            .split('?')
            .next()
            .unwrap_or(rest)
            .starts_with("/api/agents/attachment/")
    {
        return serve_remote_attachment(&mut stream, &app.secrets, node, rest).await;
    }

    if req.method == "GET"
        && let Some(file) = req.route_path().strip_prefix("/api/agents/avatar/")
    {
        return serve_agent_avatar(&mut stream, &app.agents, file).await;
    }

    if req.method == "GET"
        && let Some((node, rest)) = viewer::split_node_path(&req.path)
        && rest
            .split('?')
            .next()
            .unwrap_or(rest)
            .starts_with("/api/agents/avatar/")
    {
        return serve_remote_avatar(&mut stream, &app.secrets, node, rest).await;
    }

    if req.method == "GET"
        && let Some(file) = req.route_path().strip_prefix("/api/user/avatar/")
    {
        return serve_user_avatar(&mut stream, app.agents.config(), file).await;
    }

    if req.method == "GET"
        && let Some((node, rest)) = viewer::split_node_path(&req.path)
        && rest
            .split('?')
            .next()
            .unwrap_or(rest)
            .starts_with("/api/user/avatar/")
    {
        return serve_remote_avatar(&mut stream, &app.secrets, node, rest).await;
    }

    if req.method == "GET"
        && let Some(id) = dashboard_icon_id(req.route_path())
    {
        let immutable = req.path.contains("?v=") || req.path.contains("&v=");
        return serve_dashboard_icon(&mut stream, app.projects.config(), id, immutable).await;
    }

    if req.method == "GET"
        && let Some((node, rest)) = viewer::split_node_path(&req.path)
        && dashboard_icon_id(rest.split('?').next().unwrap_or(rest)).is_some()
    {
        let immutable = rest.contains("?v=") || rest.contains("&v=");
        return serve_remote_dashboard_icon(&mut stream, &app.secrets, node, rest, immutable).await;
    }

    if req.method == "GET"
        && let Some(name) = req
            .route_path()
            .strip_prefix("/api/system/diagnose/download/")
    {
        return serve_diagnose_download(&mut stream, name).await;
    }

    if req.method == "GET"
        && let Some((node, rest)) = viewer::split_node_path(&req.path)
        && let Some(name) = rest
            .split('?')
            .next()
            .unwrap_or(rest)
            .strip_prefix("/api/system/diagnose/download/")
    {
        return serve_remote_diagnose_download(&mut stream, &app.secrets, node, rest, name).await;
    }

    if req.method == "GET"
        && req.route_path() == "/api/graphql"
        && req.query_param("query").is_none()
        && graphiql_enabled()
    {
        let html = adi_webapp_api::graphql::graphiql_html("/api/graphql");
        return http::write_asset(
            &mut stream,
            "text/html; charset=utf-8",
            None,
            html.as_bytes(),
        )
        .await;
    }

    // Unknown API paths must return a 404, not the SPA shell.
    if req.method == "GET" && !req.route_path().starts_with("/api") {
        if let Some(primary) = app.primary_ui.as_ref() {
            let primary = primary.clone();
            let path = req.route_path().to_string();
            return match tokio::task::spawn_blocking(move || primary.read(&path)).await? {
                Some(asset) => {
                    write_build_file(&mut stream, &asset.relative, None, &asset.bytes).await
                }
                None => {
                    http::write_response(
                        &mut stream,
                        404,
                        "Not Found",
                        "text/plain; charset=utf-8",
                        b"Not Found",
                    )
                    .await
                }
            };
        }
        return serve_embedded(&mut stream, req.route_path(), req.header("accept-encoding")).await;
    }

    let nudges = nudges_hub(&req.method, req.route_path(), &req.body);
    let log_method = req.method.clone();
    let log_path = req.path.clone();
    let log_host = req.header("host").map(str::to_owned);
    let response = answer(app, req).await;
    if nudges && response.status < 400 {
        app.live.nudge();
    }
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    access_log::record(&AccessEntry::http(&HttpRecord {
        kind: "api",
        source: "adi-app",
        host: log_host.as_deref(),
        method: &log_method,
        target: &log_path,
        upstream: None,
        status: i32::from(response.status),
        duration_ms,
        actor: Some("local"),
        meta: Some(serde_json::json!({ "bytes_out": response.body.len() })),
    }));
    http::write_json_with_cors(
        &mut stream,
        response.status,
        &response.body,
        extension_origin.as_deref(),
    )
    .await
}

fn record_api_access(req: &http::Request, status: i32, started: Instant, bytes_out: usize) {
    let duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    access_log::record(&AccessEntry::http(&HttpRecord {
        kind: "api",
        source: "adi-app",
        host: req.header("host"),
        method: &req.method,
        target: &req.path,
        upstream: None,
        status,
        duration_ms,
        actor: Some("local"),
        meta: Some(serde_json::json!({ "bytes_out": bytes_out })),
    }));
}

/// Common routing for HTTP requests and live subscriptions.
///
/// The comprehensive ACL gate runs first, ahead of both routers below: a blocked route is blocked
/// whether it would otherwise have been answered on the async path or the blocking one.
async fn answer(app: &Arc<App>, req: http::Request) -> Arc<Response> {
    if let Some(refusal) = acl_refusal(&app.projects, &req) {
        return Arc::new(refusal);
    }
    match async_route(app, &req).await {
        Some(response) => Arc::new(response),
        None => app.answer(req).await,
    }
}

/// Refuse a GraphQL mutation sent as a GET to another machine. That machine refuses it as well
/// once it is updated, but an older one runs it with the password stored here.
fn node_get_refusal(req: &http::Request, node_path: &str) -> Option<Response> {
    if req.method != "GET" || node_path.split('?').next() != Some("/api/graphql") {
        return None;
    }
    adi_webapp_api::graphql::refuse_over_get(&req.query_param("query")?)
}

/// Handle async routes, or return `None` for dispatch on the blocking pool.
async fn async_route(app: &Arc<App>, req: &http::Request) -> Option<Response> {
    // Preserve the query string for the remote router.
    if let Some((node, path)) = viewer::split_node_path(&req.path) {
        if let Some(refusal) = node_get_refusal(req, path) {
            return Some(refusal);
        }
        return Some(
            viewer::proxy(
                &app.secrets,
                &req.method,
                node,
                path,
                req.header("content-type"),
                req.header("x-adi-filename"),
                &req.body,
            )
            .await,
        );
    }
    if channels::matches(req.route_path()) {
        return Some(channels::forward(req).await);
    }
    if mcp_bridge::matches(req.route_path()) {
        return Some(mcp_bridge::forward(req).await);
    }
    let response = match (req.method.as_str(), req.route_path()) {
        ("POST", "/api/graphql") => {
            adi_webapp_api::graphql::execute_http(
                &app.graphql,
                &req.body,
                graphql_caller(&app.projects, req),
            )
            .await
        }
        ("GET", "/api/graphql") => {
            if let Some(query) = req.query_param("query") {
                adi_webapp_api::graphql::execute_get_query(
                    &app.graphql,
                    &query,
                    req.query_param("variables").as_deref(),
                    req.query_param("operationName").as_deref(),
                    graphql_caller(&app.projects, req),
                )
                .await
            } else {
                handlers::error(
                    405,
                    "GraphQL endpoint expects POST /api/graphql (or GET ?query=…; set ADI_GRAPHIQL=1 for GraphiQL)",
                )
            }
        }
        ("POST", "/api/secrets/refresh") => refresh_secret(&app.secrets, &req.body).await,
        ("POST", "/api/secrets/reveal") => handlers::reveal_secret(&app.secrets, &req.body).await,
        ("POST", "/api/oauth/callback-url") => {
            handlers::callback_url(app.oauth_flows.as_ref(), &req.body).await
        }
        ("POST", "/api/oauth/start") => handlers::start(app.oauth_flows.as_ref(), &req.body).await,
        ("POST", "/api/dashboards/transfer") => {
            transfer::transfer_dashboard(&app.projects, &app.ports, &req.body).await
        }
        ("GET", "/api/calls") => calls::list_active(app),
        ("GET", "/api/custom-chats") => custom_chats::list_for(app, fleet_sender(req)).await,
        ("GET", "/api/custom-chats/get") => {
            custom_chats::get_for(
                app,
                req.query_param("id").as_deref().unwrap_or(""),
                fleet_sender(req),
            )
            .await
        }
        ("POST", "/api/custom-chats/message") => {
            custom_chats::message(app, &req.body, fleet_sender(req)).await
        }
        ("POST", "/api/custom-chats/message/edit") => {
            custom_chats::edit_message(app, &req.body, fleet_sender(req)).await
        }
        ("POST", "/api/custom-chats/message/react") => {
            custom_chats::react_message(app, &req.body, fleet_sender(req)).await
        }
        ("POST", "/api/custom-chats/update") => {
            custom_chats::update(app, &req.body, fleet_sender(req)).await
        }
        ("POST", "/api/custom-chats/delete") => {
            custom_chats::delete(app, &req.body, fleet_sender(req)).await
        }
        ("GET", "/api/fleet/dashboards") => viewer::fleet_dashboards(&app.secrets).await,
        ("GET", "/api/fleet/reach") => viewer::reach(&app.secrets).await,
        ("POST", "/api/fleet/dashboards/unlock") => viewer::unlock(&app.secrets, &req.body).await,
        ("POST", "/api/fleet/dashboards/forget") => viewer::forget(&app.secrets, &req.body).await,
        ("POST", "/api/fleet/dashboards/allow") => viewer::allow(&app.secrets, &req.body).await,
        ("POST", "/api/fleet/join") => fleet_join(app, &req.body).await,
        ("GET", "/api/mesh") => handlers::mesh(app.mesh.running().await),
        ("POST", "/api/mesh/start") => mesh_start(&app.mesh).await,
        ("POST", "/api/mesh/stop") => mesh_stop(&app.mesh).await,
        ("POST", "/api/mesh/allow") => handlers::mesh_allow(app.mesh.running().await, &req.body),
        ("POST", "/api/mesh/deny") => handlers::mesh_deny(app.mesh.running().await, &req.body),
        ("POST", "/api/mesh/peers/allow") => {
            handlers::mesh_allow_peer(app.mesh.running().await, &req.body)
        }
        ("POST", "/api/mesh/peers/deny") => {
            handlers::mesh_deny_peer(app.mesh.running().await, &req.body)
        }
        ("POST", "/api/mesh/forwards/add") => {
            handlers::mesh_add_forward(app.mesh.running().await, &req.body)
        }
        ("POST", "/api/mesh/forwards/remove") => {
            handlers::mesh_remove_forward(app.mesh.running().await, &req.body)
        }
        ("POST", "/api/triggers/save") => {
            relay::save_trigger(&app.triggers, &app.trigger_supervisor, &req.body).await
        }
        ("POST", "/api/triggers/delete") => {
            relay::delete_trigger(&app.triggers, &app.trigger_supervisor, &req.body)
        }
        _ => return None,
    };
    Some(response)
}

impl App {
    /// Coalesce eligible reads and dispatch synchronous work on the blocking pool.
    async fn answer(self: &Arc<Self>, req: http::Request) -> Arc<Response> {
        let key = shared_read_key(&req);
        let app = Arc::clone(self);
        let work = move || {
            let response = dispatch(&app, &req);
            if response.status >= 400 && !req.route_path().starts_with("/api/diagnostics") {
                let detail = serde_json::from_str::<serde_json::Value>(&response.body)
                    .ok()
                    .and_then(|v| {
                        v.get("error")
                            .and_then(serde_json::Value::as_str)
                            .map(str::to_owned)
                    })
                    .unwrap_or_default();
                let record = adi_events::diagnostics::Diagnostic {
                    level: adi_events::diagnostics::Level::Error,
                    source: "adi-app".into(),
                    area: "HTTP API".into(),
                    message: format!(
                        "{} {} returned {}: {}",
                        req.method,
                        req.route_path(),
                        response.status,
                        detail.chars().take(4000).collect::<String>()
                    ),
                    context: serde_json::json!({"status": response.status, "method": req.method, "path": req.route_path()}),
                    event_key: None,
                };
                if let Err(error) = app.events.report(&record) {
                    adi_events::diagnostics::complain(&format!(
                        "could not store API error: {error}"
                    ));
                }
            }
            response
        };
        match key {
            Some(key) => self.reads.shared(key, work).await,
            None => Arc::new(blocking(work).await),
        }
    }
}

/// Read-only GET routes eligible for coalescing.
///
/// An answer may depend on who asks: [`shared_read_key`] covers the identity [`fleet_sender`]
/// reads. `/api/agents/runs/all` needs that, because it names the asking user and narrows
/// `?filter=me` to them. A route whose answer depends on any other header must stay off this list.
const SHARED_GETS: &[&str] = &[
    "/api/agents",
    "/api/agents/runs/all",
    "/api/dashboards",
    "/api/dashboards/templates",
    "/api/db",
    "/api/fleet",
    "/api/fleet/nodes",
    "/api/fleet/reach",
    "/api/embeddings/backends",
    "/api/hive",
    "/api/knowledge",
    "/api/llm/backends",
    "/api/mcp",
    "/api/meta",
    "/api/ports",
    "/api/ports/used",
    "/api/projects",
    "/api/secrets",
    "/api/settings/shared-assets",
    "/api/software",
    "/api/system",
    "/api/tasks",
    "/api/tasks/comments",
    "/api/tasks/conversations",
    "/api/tasks/detail",
    "/api/tools",
    "/api/triggers",
    "/api/update",
    "/api/usage-events",
    "/api/voice",
    "/api/workflows",
];

/// Read-only POST routes; their bodies identify the subject.
const SHARED_POSTS: &[&str] = &[
    "/api/agents/peek",
    "/api/agents/run/peek",
    "/api/agents/runs",
    "/api/knowledge/similar",
    "/api/knowledge/similar/map",
    "/api/knowledge/similar/pairs",
    "/api/llm/calls",
    "/api/llm/summary",
    "/api/mcp/app/agent-catalog",
    "/api/mcp/app/resource",
    "/api/mcp/app/resources",
    "/api/mcp/app/tools",
    "/api/projects/hook/log",
    "/api/projects/workspaces",
    "/api/tools/ui/read",
    "/api/triggers/log",
    "/api/workflows/runs",
    "/api/workflows/run/detail",
];

/// Larger bodies bypass coalescing to bound the in-flight map.
const MAX_SHARED_KEY_BODY: usize = 1024;

fn shared_read_key(req: &http::Request) -> Option<String> {
    let path = req.route_path();
    let shared = match req.method.as_str() {
        "GET" => SHARED_GETS.contains(&path) || path.starts_with("/api/projects/"),
        "POST" => SHARED_POSTS.contains(&path),
        _ => false,
    };
    if !shared || req.body.len() > MAX_SHARED_KEY_BODY {
        return None;
    }
    // Ahead of the request line, where a path or a body cannot imitate another caller's identity.
    let caller = fleet_sender(req).map_or_else(String::new, |sender| {
        format!("{}\n{}\n{}\n", sender.petname, sender.user, sender.nickname)
    });
    // Queries distinguish responses even though the allowlist matches only the route.
    Some(format!(
        "{caller}{} {}\n{}",
        req.method,
        req.path,
        String::from_utf8_lossy(&req.body)
    ))
}

/// Read-only POST routes that are answered one by one rather than coalesced, listed for
/// [`nudges_hub`].
const UNSHARED_READ_POSTS: &[&str] = &[
    "/api/agents/run/trace",
    "/api/fs/git-base",
    "/api/fs/git-log",
    "/api/fs/list",
    "/api/fs/read",
    "/api/fs/read-binary",
];

/// Whether a request that succeeds may have changed something a live topic shows. `route` is the
/// path without its query; a paired node's is judged by the route it asks that node for.
///
/// Anything not known to be a read counts as a mutation, because the two mistakes are not equal: a
/// nudge too few leaves other tabs on stale data, a nudge too many only costs a recompute.
fn nudges_hub(method: &str, route: &str, body: &[u8]) -> bool {
    let route = viewer::split_node_path(route).map_or(route, |(_, inner)| inner);
    let read = match method {
        "GET" => true,
        "POST" => {
            SHARED_POSTS.contains(&route)
                || UNSHARED_READ_POSTS.contains(&route)
                || std::str::from_utf8(body)
                    .is_ok_and(|body| live::watchable(method, route, body).is_some())
        }
        _ => false,
    };
    !read
}

/// Identity attached by the mesh gateway; absent on local panel requests.
///
/// Keyed on `X-Adi-Fleet-Petname`, not `X-Adi-Fleet-Node`: the petname is this machine's own,
/// pinned registry key for the connection (`adi_mesh::auth::FLEET_PETNAME_HEADER`), while the
/// node header carries the peer's self-declared nickname — a presentation-only value a name
/// clash can resolve differently next time. ADI-MONO-171 G3's role
/// check has to name the peer by something that cannot move out from under it, so it reads the
/// petname; `nickname` stays around for the conversation marker, which only ever wanted a label.
fn fleet_sender(req: &http::Request) -> Option<handlers::FleetSender<'_>> {
    let petname = req.header("x-adi-fleet-petname")?;
    Some(handlers::FleetSender {
        petname,
        nickname: req.header("x-adi-fleet-node").unwrap_or_default(),
        user: req.header("x-adi-fleet-user").unwrap_or_default(),
    })
}

#[cfg(test)]
fn peer_role(
    projects: &Projects,
    sender: Option<handlers::FleetSender<'_>>,
) -> adi_mesh::fleet::Role {
    let Some(sender) = sender else {
        return adi_mesh::fleet::Role::Admin;
    };
    adi_mesh::fleet::FleetRegistry::load_from(projects.config())
        .ok()
        .and_then(|registry| registry.get(sender.petname).map(|record| record.role))
        .unwrap_or(adi_mesh::fleet::Role::Member)
}

/// This peer's user scope: `Some(<id>)` — the **id**, never the
/// username — only for a peer whose registry record carries a [`user`](adi_mesh::fleet::NodeRecord::user),
/// minted or resolved for it by [`adi_mesh::join::decide`], never one copied in by
/// [`adi_mesh::join::record_viewer`] — and whose `auth.user` still matches the header's user.
/// `None` for a local caller (`sender: None`), an `adi` peer paired before this shipped, an
/// unknown or unreadable petname, or a stale header that no longer names the record's current
/// credential. On doubt it trusts the peer with less, exactly as [`peer_role`] does when it
/// defaults to [`adi_mesh::fleet::Role::Member`]: "no user layer, the server's values" rather than
/// guessing at whose values they are.
fn user_scope(projects: &Projects, sender: Option<handlers::FleetSender<'_>>) -> Option<String> {
    let sender = sender?;
    let registry = adi_mesh::fleet::FleetRegistry::load_from(projects.config()).ok()?;
    let record = registry.get(sender.petname)?;
    record
        .user
        .clone()
        .filter(|_| record.auth.user == sender.user)
}

/// A presented `X-Adi-Lease` capability, but only when `sender` is `None`
/// (ADI-MONO-182 P3.2): a capability that leaked into a transcript
/// must never be replayable by a mesh peer, so a request the gateway attached identity headers to
/// never reads this header at all, whatever it also carries. `sender` is read off the same request
/// rather than re-derived, so this agrees with whichever branch [`fleet_sender`] already took.
fn lease_capability_header<'a>(
    req: &'a http::Request,
    sender: Option<handlers::FleetSender<'_>>,
) -> Option<&'a str> {
    sender
        .is_none()
        .then(|| req.header("x-adi-lease"))
        .flatten()
}

/// The caller's own `EndpointId`, from this machine's own pairing record of them — part of a
/// BYO-credentials unlock's AAD (`adi_mesh::lease_seal`), never
/// taken from anything the request itself claims. `None` under exactly the same conditions
/// [`user_scope`] answers `None` for.
fn sender_device_key(
    projects: &Projects,
    sender: Option<handlers::FleetSender<'_>>,
) -> Option<String> {
    let sender = sender?;
    let registry = adi_mesh::fleet::FleetRegistry::load_from(projects.config()).ok()?;
    Some(registry.get(sender.petname)?.key.clone())
}

/// Enforce the comprehensive ACL policy for any mesh peer request.
/// `None` for local loopback callers or when the caller's effective ACL satisfies the route's
/// requirement; `Some(403)` when denied.
fn acl_refusal(projects: &Projects, req: &http::Request) -> Option<Response> {
    handlers::check_http_acl(
        projects.config(),
        fleet_sender(req),
        req.method.as_str(),
        req.route_path(),
        &req.body,
    )
}

/// Runs on the blocking pool because handlers perform file I/O and spawn subprocesses.
// Keep exact routes ahead of guarded prefix matches.
#[allow(clippy::too_many_lines)]
fn dispatch(app: &App, req: &http::Request) -> Response {
    let App {
        ports,
        projects,
        secrets,
        db,
        tasks,
        tools,
        mcp,
        agents,
        leases,
        lease_session,
        knowledge: knowledge_store,
        triggers,
        trigger_supervisor,
        events,
        workflows,
        start,
        oauth_flows,
        ..
    } = app;
    let start = *start;
    let path = req.route_path();
    match (req.method.as_str(), path) {
        ("GET", "/api/health") => handlers::health(SERVICE, VERSION, start),
        ("GET", "/api/acl/catalog") => handlers::acl_catalog(),
        ("GET", "/api/acl/me") => handlers::acl_me(projects.config(), fleet_sender(req)),
        ("GET", "/api/update") => handlers::update_state(),
        ("GET", "/api/update/changelog") => handlers::update_changelog(
            req.query_param("offset").and_then(|n| n.parse().ok()),
            req.query_param("limit").and_then(|n| n.parse().ok()),
        ),
        ("POST", "/api/update/check") => handlers::check_update(),
        ("POST", "/api/update/run") => handlers::run_update(),
        ("GET", "/api/system") => handlers::system_status(agents),
        ("POST", "/api/system/action") => handlers::run_system_action(agents, &req.body),
        ("POST", "/api/system/power") => handlers::run_system_power(&req.body),
        ("POST", "/api/system/restart") => handlers::restart_system(),
        ("POST", "/api/system/diagnose") => handlers::diagnose_system(),
        ("GET", "/api/settings/shared-assets") => handlers::shared_assets_state(),
        ("POST", "/api/settings/shared-assets") => handlers::set_shared_assets(&req.body),
        ("GET", "/api/usage-events") => handlers::usage_events_state(projects.config()),
        ("POST", "/api/usage-events/toggle") => {
            handlers::set_usage_events(projects.config(), &req.body)
        }
        ("POST", "/api/usage-events/agent-reports") => {
            handlers::set_agent_reports(projects.config(), &req.body)
        }
        ("POST", "/api/usage-events/forget") => handlers::forget_usage_events(projects.config()),
        ("GET", "/api/ports") => handlers::ports(ports),
        ("GET", "/api/ports/used") => handlers::used_ports(scan::listening_ports()),
        ("POST", "/api/ports/reserve") => handlers::reserve(ports, &req.body),
        ("POST", "/api/ports/release") => handlers::release(ports, &req.body),
        ("GET", "/api/projects") => handlers::projects(projects),
        ("POST", "/api/projects/create") => handlers::create_project(projects, &req.body),
        ("POST", "/api/projects/archive") => handlers::archive_project(projects, &req.body),
        ("POST", "/api/projects/unarchive") => handlers::unarchive_project(projects, &req.body),
        ("POST", "/api/projects/remove") => handlers::remove_project(projects, &req.body),
        // Renaming spans stores outside `adi_webapp_api`; see [`projects`].
        ("POST", "/api/projects/rename") => projects::rename_project(projects, &req.body),
        ("POST", "/api/projects/files") => handlers::list_files(projects, &req.body),
        ("POST", "/api/projects/file/read") => handlers::read_file(projects, &req.body),
        ("POST", "/api/projects/file/write") => handlers::write_file(projects, &req.body),
        ("POST", "/api/fs/list") => handlers::fs_list(projects, &req.body),
        ("POST", "/api/fs/read") => handlers::fs_read(projects, &req.body),
        ("POST", "/api/fs/git-base") => handlers::fs_git_base(projects, &req.body),
        ("POST", "/api/fs/git-log") => handlers::fs_git_log(projects, &req.body),
        ("POST", "/api/fs/write") => handlers::fs_write(projects, &req.body),
        ("POST", "/api/fs/create") => handlers::fs_create(projects, &req.body),
        ("POST", "/api/fs/read-binary") => handlers::fs_read_binary(projects, &req.body),
        ("POST", "/api/fs/write-binary") => handlers::fs_write_binary(projects, &req.body),
        ("POST", "/api/fs/sqlite/tables") => handlers::fs_sqlite_tables(projects, &req.body),
        ("POST", "/api/fs/sqlite/schema") => handlers::fs_sqlite_schema(projects, &req.body),
        ("POST", "/api/fs/sqlite/query") => handlers::fs_sqlite_query(projects, &req.body),
        ("POST", "/api/fs/sqlite/exec") => handlers::fs_sqlite_exec(projects, &req.body),
        ("POST", "/api/projects/workspaces") => handlers::workspaces_state(projects, &req.body),
        ("POST", "/api/projects/workspaces/create") => {
            handlers::create_workspace(projects, &req.body)
        }
        ("POST", "/api/projects/workspaces/remove") => {
            handlers::remove_workspace(projects, &req.body)
        }
        ("POST", "/api/projects/workspaces/terminal/open") => {
            handlers::open_workspace_terminal(projects, &req.body)
        }
        ("POST", "/api/projects/workspaces/terminal/peek") => {
            handlers::peek_workspace_terminal(projects, &req.body)
        }
        ("POST", "/api/projects/workspaces/terminal/send") => {
            handlers::send_workspace_terminal_keys(projects, &req.body)
        }
        ("POST", "/api/projects/workspaces/terminal/kill") => {
            handlers::kill_workspace_terminal(projects, &req.body)
        }
        ("POST", "/api/projects/hook/run") => handlers::run_project_hook(projects, &req.body),
        ("POST", "/api/projects/hook/log") => handlers::project_hook_log(projects, &req.body),
        ("POST", "/api/projects/hook/create") => handlers::create_project_hook(projects, &req.body),
        ("GET", p) if p.starts_with("/api/projects/") => {
            let live = scan::listening_ports();
            handlers::project_detail(projects, &p["/api/projects/".len()..], &live)
        }
        // Embedding-model loading must stay on the blocking pool.
        ("GET", "/api/knowledge") => handlers::knowledge(knowledge_store),
        ("POST", "/api/knowledge/search") => handlers::search_knowledge(knowledge_store, &req.body),
        ("POST", "/api/knowledge/similar") => {
            handlers::similar_knowledge_notes(knowledge_store, &req.body)
        }
        ("POST", "/api/knowledge/similar/pairs") => {
            handlers::similar_knowledge_pairs(knowledge_store, &req.body)
        }
        ("POST", "/api/knowledge/similar/map") => {
            handlers::knowledge_similarity_map(knowledge_store, &req.body)
        }
        ("POST", "/api/knowledge/notes") => handlers::knowledge_notes(knowledge_store, &req.body),
        ("POST", "/api/knowledge/note/get") => handlers::knowledge_note(knowledge_store, &req.body),
        ("POST", "/api/knowledge/note/add") => {
            handlers::add_knowledge_note(knowledge_store, &req.body)
        }
        ("POST", "/api/knowledge/note/edit") => {
            handlers::edit_knowledge_note(knowledge_store, &req.body)
        }
        ("POST", "/api/knowledge/note/remove") => {
            handlers::remove_knowledge_note(knowledge_store, &req.body)
        }
        ("POST", "/api/knowledge/base/create") => {
            handlers::create_knowledge_base(knowledge_store, &req.body)
        }
        ("POST", "/api/knowledge/base/remove") => {
            handlers::remove_knowledge_base(knowledge_store, &req.body)
        }
        ("POST", "/api/knowledge/reembed") => {
            handlers::reembed_knowledge(knowledge_store, &req.body)
        }
        ("GET", "/api/fleet") => handlers::fleet(projects.config()),
        ("GET", "/api/fleet/nodes") => viewer::nodes(secrets),
        // Minting creates a new nonce, so it must not be treated as a shareable read.
        ("POST", "/api/fleet/invite") => handlers::fleet_invite(projects.config(), &req.body),
        ("GET", "/api/fleet/invites") => handlers::fleet_invites(projects.config()),
        ("POST", "/api/fleet/invites/cancel") => {
            handlers::fleet_invite_cancel(projects.config(), &req.body)
        }
        ("POST", "/api/fleet/rename") => handlers::fleet_rename(projects.config(), &req.body),
        ("POST", "/api/fleet/unpair") => {
            handlers::fleet_unpair_revoking(projects.config(), &req.body, |user| {
                leases::revoke_user(leases, agents, events, user);
            })
        }
        // Unpair only after both directions have been dropped.
        ("POST", "/api/fleet/sources/drop") => {
            viewer::drop_source(projects, secrets, agents, leases, events, &req.body)
        }
        ("POST", "/api/fleet/viewers/drop") => {
            viewer::drop_viewer(projects, secrets, agents, leases, events, &req.body)
        }
        ("POST", "/api/fleet/grants/add") => handlers::fleet_grant(projects.config(), &req.body),
        ("POST", "/api/fleet/grants/remove") => {
            handlers::fleet_revoke(projects.config(), &req.body)
        }
        ("POST", "/api/fleet/instructions") => {
            handlers::fleet_instructions(projects.config(), &req.body)
        }
        ("POST", "/api/fleet/role") => {
            let response = handlers::fleet_set_role(projects.config(), &req.body);
            if response.status == 200
                && let Ok(parsed) =
                    serde_json::from_slice::<adi_webapp_api::types::FleetRoleUpdate>(&req.body)
            {
                app.live
                    .revalidate_peer(projects.config(), parsed.petname.trim());
            }
            response
        }
        ("POST", "/api/fleet/acl") => {
            let response = handlers::fleet_set_acl(projects.config(), &req.body);
            if response.status == 200
                && let Ok(parsed) =
                    serde_json::from_slice::<adi_webapp_api::types::FleetAclUpdate>(&req.body)
            {
                app.live
                    .revalidate_peer(projects.config(), parsed.petname.trim());
            }
            response
        }
        ("POST", "/api/fleet/nickname/accept") => {
            handlers::fleet_accept_nickname(projects.config(), &req.body)
        }
        ("POST", "/api/fleet/nickname/dismiss") => {
            handlers::fleet_dismiss_nickname(projects.config(), &req.body)
        }
        ("GET", "/api/tasks") => handlers::tasks(tasks),
        ("GET", "/api/tasks/comments") => {
            handlers::task_comments(tasks, req.query_param("id").as_deref().unwrap_or_default())
        }
        ("GET", "/api/tasks/conversations") => handlers::task_conversations(tasks, agents),
        ("GET", "/api/tasks/detail") => handlers::task_detail(
            tasks,
            agents,
            events,
            req.query_param("id").as_deref().unwrap_or_default(),
        ),
        ("POST", "/api/tasks/create") => handlers::create_task(tasks, Some(agents), &req.body),
        ("POST", "/api/tasks/update") => handlers::update_task(tasks, Some(agents), &req.body),
        ("POST", "/api/tasks/archive") => handlers::archive_task(tasks, &req.body),
        ("POST", "/api/tasks/reopen") => handlers::reopen_task(tasks, &req.body),
        ("POST", "/api/tasks/delete") => handlers::delete_task(tasks, Some(agents), &req.body),
        ("POST", "/api/tasks/complete") => handlers::complete_task(tasks, &req.body),
        ("POST", "/api/tasks/give-up") => handlers::give_up_task(tasks, &req.body),
        ("POST", "/api/tasks/comments/add") => handlers::add_task_comment(
            tasks,
            Some(agents),
            &req.body,
            req.header("x-adi-fleet-user")
                .or_else(|| req.header("x-adi-fleet-peer")),
        ),
        ("POST", "/api/tasks/comments/delete") => handlers::delete_task_comment(tasks, &req.body),
        ("POST", "/api/tasks/blockers/add") => handlers::add_task_blocker(tasks, &req.body),
        ("POST", "/api/tasks/blockers/remove") => handlers::remove_task_blocker(tasks, &req.body),
        ("GET", "/api/tools") => handlers::tools(tools),
        ("POST", "/api/tools/create") => handlers::create_tool(tools, &req.body),
        ("POST", "/api/tools/link") => handlers::link_tool(tools, &req.body),
        ("POST", "/api/tools/archive") => handlers::archive_tool(tools, &req.body),
        ("POST", "/api/tools/unarchive") => handlers::unarchive_tool(tools, &req.body),
        ("POST", "/api/tools/remove") => handlers::remove_tool(tools, &req.body),
        ("POST", "/api/tools/script/read") => handlers::read_tool_script(tools, &req.body),
        ("POST", "/api/tools/script/write") => handlers::write_tool_script(tools, &req.body),
        ("POST", "/api/tools/ui/read") => handlers::read_tool_ui(tools, &req.body),
        ("POST", "/api/tools/ui/write") => handlers::write_tool_ui(tools, &req.body),
        ("POST", "/api/tools/run") => handlers::run_tool(tools, projects, &req.body),

        ("GET", "/api/mcp") => {
            handlers::mcp_servers_for_agent(mcp, req.query_param("agent").as_deref())
        }
        ("POST", "/api/mcp/save") => handlers::save_mcp_server(mcp, &req.body),
        ("POST", "/api/mcp/remove") => handlers::remove_mcp_server(mcp, &req.body),
        ("POST", "/api/mcp/oauth/start") => handlers::start_mcp_oauth(mcp, &req.body),
        ("POST", "/api/mcp/oauth/disconnect") => handlers::disconnect_mcp_oauth(mcp, &req.body),
        ("POST", "/api/mcp/app/tools") => handlers::mcp_app_tools(mcp, &req.body),
        ("POST", "/api/mcp/app/agent-catalog") => handlers::mcp_app_agent_catalog(mcp, &req.body),
        ("POST", "/api/mcp/app/resource") => handlers::mcp_app_resource(mcp, &req.body),
        ("POST", "/api/mcp/app/resources") => handlers::mcp_app_resources(mcp, &req.body),
        ("POST", "/api/mcp/app/resource/raw") => handlers::mcp_app_resource_raw(mcp, &req.body),
        ("POST", "/api/mcp/app/call") => handlers::mcp_app_call(mcp, &req.body),

        // `query` uses a read-only connection; writes go through `exec`.
        ("GET", "/api/db") => handlers::db_state(db),
        ("POST", "/api/db/tables") => handlers::db_tables(db, &req.body),
        ("POST", "/api/db/schema") => handlers::db_schema(db, &req.body),
        ("POST", "/api/db/query") => handlers::db_query(db, &req.body),
        ("POST", "/api/db/exec") => handlers::db_exec(db, &req.body),

        ("POST", "/api/llm/summary") => handlers::llm_summary(db, &req.body),
        ("POST", "/api/llm/calls") => handlers::llm_calls(db, &req.body),
        ("POST", "/api/llm/call") => handlers::llm_call(db, &req.body),

        ("GET", "/api/llm/backends") => handlers::llm_backends(agents),
        ("POST", "/api/llm/backends/save") => handlers::save_llm_backend(agents, &req.body),
        ("POST", "/api/llm/backends/delete") => handlers::delete_llm_backend(agents, &req.body),
        // Sends a billed request without changing holds.
        ("POST", "/api/llm/backends/test") => handlers::test_llm_backend(
            agents,
            &req.body,
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("POST", "/api/llm/backends/models") => {
            handlers::list_llm_backend_models(agents, &req.body)
        }
        ("POST", "/api/llm/holds/release") => handlers::release_llm_hold(agents, &req.body),
        ("POST", "/api/llm/settings") => handlers::save_llm_settings(agents, &req.body),

        ("GET", "/api/software") => handlers::software(agents.config()),
        ("POST", "/api/software/rescan") => handlers::rescan_software(agents.config()),
        ("POST", "/api/software/save") => handlers::save_software(agents.config(), &req.body),
        ("POST", "/api/software/delete") => handlers::delete_software(agents.config(), &req.body),
        ("POST", "/api/software/default") => {
            handlers::set_software_default(agents.config(), &req.body)
        }
        ("POST", "/api/software/probe") => handlers::probe_software(agents.config(), &req.body),
        ("POST", "/api/software/install") => handlers::install_software(agents.config(), &req.body),
        ("POST", "/api/software/auth/start") => {
            handlers::start_software_auth(agents.config(), secrets, &req.body)
        }
        ("GET", "/api/software/auth/status") => handlers::software_auth_status(
            agents.config(),
            secrets,
            req.query_param("category").as_deref().unwrap_or(""),
        ),
        ("POST", "/api/software/auth/submit") => {
            handlers::submit_software_auth(agents.config(), secrets, &req.body)
        }
        ("POST", "/api/software/auth/cancel") => handlers::cancel_software_auth(&req.body),

        // Not watchable: embedding settings change only through the panel; see `live::watchable`.
        ("GET", "/api/embeddings/backends") => handlers::embedding_backends(agents),
        ("POST", "/api/embeddings/backends/save") => {
            handlers::save_embedding_backend(agents, &req.body)
        }
        ("POST", "/api/embeddings/backends/delete") => {
            handlers::delete_embedding_backend(agents, &req.body)
        }
        ("POST", "/api/embeddings/backends/test") => {
            handlers::test_embedding_backend(agents, &req.body)
        }
        ("POST", "/api/embeddings/settings") => {
            let resp = handlers::save_embedding_settings(agents, &req.body);
            if resp.status == 200 {
                knowledge_store.reload_embedder();
            }
            resp
        }
        ("POST", "/api/embeddings/reembed") => {
            let resp = handlers::reembed_consumer(agents, &req.body);
            if resp.status == 200 {
                knowledge_store.reload_embedder();
            }
            resp
        }

        ("GET", "/api/secrets") => handlers::secrets(secrets),
        ("POST", "/api/secrets/set") => handlers::set_secret(secrets, &req.body),
        ("POST", "/api/secrets/set-oauth") => handlers::set_oauth_secret(secrets, &req.body),
        ("POST", "/api/secrets/remove") => handlers::remove_secret(secrets, &req.body),
        ("GET", "/api/secrets/mine") => {
            handlers::secrets_mine(secrets, user_scope(projects, fleet_sender(req)).as_deref())
        }
        ("POST", "/api/secrets/mine/set") => handlers::set_my_secret(
            secrets,
            &req.body,
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("POST", "/api/secrets/mine/remove") => handlers::remove_my_secret(
            secrets,
            &req.body,
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("POST", "/api/secrets/mine/settings") => handlers::set_my_settings(
            secrets,
            &req.body,
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("GET", "/api/secrets/policy") => handlers::secrets_policy(secrets),
        ("POST", "/api/secrets/policy") => handlers::set_secrets_policy(secrets, &req.body),
        ("GET", "/api/user/me/config") => {
            handlers::user_config(agents, user_scope(projects, fleet_sender(req)).as_deref())
        }
        ("PUT" | "POST", "/api/user/me/config") => handlers::save_user_config(
            agents.config(),
            &req.body,
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("GET", "/api/escalations") => handlers::escalations_list(
            agents.config(),
            req.query_param("status").as_deref(),
            req.query_param("recipient").as_deref(),
            req.query_param("limit").and_then(|s| s.parse().ok()),
        ),
        ("GET", "/api/escalations/get") => handlers::escalation_get(
            agents.config(),
            req.query_param("id").as_deref().unwrap_or(""),
        ),
        ("POST", "/api/escalations/create") => {
            handlers::escalation_create(agents.config(), &req.body)
        }
        ("POST", "/api/escalations/send") => handlers::escalation_send(agents.config(), &req.body),
        ("POST", "/api/escalations/reply") => {
            let default_sender = fleet_sender(req).map(|s| s.petname).unwrap_or("local");
            match handlers::escalation_reply_record(agents.config(), &req.body, default_sender) {
                Ok((esc, msg)) => {
                    if esc.is_delegated() {
                        let service =
                            adi_escalations::Escalations::with_config(agents.config().clone());
                        custom_chats::dispatch_delegated_escalation_reply(
                            agents, &service, &esc, &msg,
                        );
                    }
                    handlers::ok_json(&serde_json::json!({
                        "escalation": esc,
                        "message": msg,
                    }))
                }
                Err(resp) => resp,
            }
        }
        ("POST", "/api/escalations/submit") => {
            handlers::escalation_submit(agents.config(), &req.body)
        }
        ("POST", "/api/escalations/cancel") => {
            handlers::escalation_cancel(agents.config(), &req.body)
        }
        ("GET", "/api/messaging/devices") => handlers::messaging_devices(agents.config()),
        ("GET", "/api/messaging/presets") => handlers::messaging_presets(),
        ("GET", "/api/messaging/config") => handlers::messaging_config_get(
            agents.config(),
            req.query_param("device")
                .as_deref()
                .or_else(|| fleet_sender(req).map(|s| s.petname)),
        ),
        ("PUT" | "POST", "/api/messaging/config") => handlers::messaging_config_save(
            agents.config(),
            &req.body,
            fleet_sender(req).map(|s| s.petname),
        ),
        ("POST", "/api/messaging/test") => handlers::messaging_test(
            agents.config(),
            &req.body,
            fleet_sender(req).map(|s| s.petname),
        ),
        ("GET", "/api/chats/unread") => handlers::chats_unread(agents, fleet_sender(req)),
        ("POST", "/api/chats/read") => {
            handlers::chats_mark_read(agents, &req.body, fleet_sender(req))
        }
        ("POST", "/api/chats/read-all") => {
            handlers::chats_mark_all_read(agents, &req.body, fleet_sender(req))
        }
        ("GET", "/api/notifications") => handlers::notifications_list(
            agents,
            events,
            fleet_sender(req),
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("PUT" | "POST", "/api/notifications/settings") => handlers::notifications_save_settings(
            agents,
            events,
            &req.body,
            fleet_sender(req),
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("POST", "/api/notifications/ack") => handlers::notifications_ack(
            agents,
            events,
            &req.body,
            fleet_sender(req),
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("POST", "/api/notifications/read-all") => handlers::notifications_read_all(
            agents,
            events,
            fleet_sender(req),
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("GET", "/api/user/profile") => {
            handlers::user_profile_get(agents.config(), fleet_sender(req))
        }
        ("PUT" | "POST", "/api/user/profile") => {
            handlers::user_profile_save(agents.config(), &req.body, fleet_sender(req))
        }
        ("GET", "/api/user/profiles") => handlers::user_profiles_list(agents.config()),
        ("GET", "/api/siblings") => handlers::siblings_me(projects.config(), fleet_sender(req)),
        ("POST", "/api/siblings/request") => {
            handlers::siblings_request(projects.config(), &req.body, fleet_sender(req))
        }
        ("POST", "/api/siblings/confirm") => {
            handlers::siblings_confirm(projects.config(), &req.body, fleet_sender(req))
        }
        ("POST", "/api/siblings/cancel") => {
            handlers::siblings_cancel(projects.config(), &req.body, fleet_sender(req))
        }
        ("POST", "/api/siblings/unlink") => {
            handlers::siblings_unlink(projects.config(), &req.body, fleet_sender(req))
        }
        ("POST", "/api/user/avatar") => handlers::upload_user_avatar(
            agents.config(),
            req.header("content-type").unwrap_or(""),
            &req.body,
        ),
        ("POST", "/api/custom-chats/create") => handlers::custom_chat_create(agents, &req.body),
        ("GET", "/api/leases/session") => leases::session(
            lease_session,
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("POST", "/api/leases/unlock") => leases::unlock(
            leases,
            lease_session,
            projects.config(),
            events,
            user_scope(projects, fleet_sender(req)).as_deref(),
            fleet_sender(req).map(|s| s.petname),
            sender_device_key(projects, fleet_sender(req)).as_deref(),
            &req.body,
        ),
        ("POST", "/api/leases/renew") => leases::renew(
            leases,
            lease_session,
            user_scope(projects, fleet_sender(req)).as_deref(),
            &req.body,
        ),
        ("POST", "/api/leases/revoke") => leases::revoke(
            leases,
            agents,
            events,
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("GET", "/api/leases") => leases::list(
            leases,
            handlers::resolve_caller_acl(projects.config(), fleet_sender(req))
                .can(adi_acl::perm::SECRETS_MANAGE, None),
            user_scope(projects, fleet_sender(req)).as_deref(),
        ),
        ("GET", "/api/oauth/status") => handlers::status(
            oauth_flows.as_ref(),
            &req.query_param("flow").unwrap_or_default(),
        ),
        ("GET", "/api/voice") => handlers::voice(secrets),
        ("POST", "/api/voice/transcribe") => handlers::transcribe(
            secrets,
            req.query_param("engine")
                .as_deref()
                .unwrap_or(handlers::BROWSER_ENGINE),
            req.header("content-type").unwrap_or("audio/webm"),
            &req.body,
        ),
        // Mints a fresh ephemeral key every call, so it is deliberately absent from SHARED_POSTS:
        // coalescing two of these would hand two browsers the same one-call key.
        ("POST", "/api/voice/realtime/session") => handlers::realtime_session(secrets, &req.body),
        ("GET", "/api/meta") => handlers::meta(agents, tools),
        ("GET", "/api/agents") => handlers::agents(agents),
        ("POST", "/api/agents/save") => handlers::save_agent(agents, &req.body, fleet_sender(req)),
        ("POST", "/api/agents/delete") => {
            handlers::delete_agent(agents, &req.body, fleet_sender(req))
        }
        ("POST", "/api/agents/run") => {
            let sender = fleet_sender(req);
            match lease_capability_header(req, sender) {
                Some(capability) => handlers::run_agent_leased(agents, &req.body, capability),
                None => {
                    handlers::run_agent(agents, &req.body, sender, user_scope(projects, sender))
                }
            }
        }
        ("POST", "/api/agents/limit") => handlers::set_run_limit(agents, &req.body),
        ("POST", "/api/agents/spawn-policy") => handlers::set_spawn_policy(agents, &req.body),
        ("POST", "/api/agents/spawn-rule") => handlers::set_spawn_rule(agents, &req.body),
        ("POST", "/api/agents/auto-title") => handlers::set_auto_title(agents, &req.body),
        ("POST", "/api/agents/runs") => handlers::agent_runs(agents, &req.body),
        ("GET", "/api/agents/runs/all") => handlers::all_agent_runs(
            agents,
            req.query_param("limit").and_then(|n| n.parse().ok()),
            req.query_param("hidden").and_then(|v| v.parse().ok()),
            req.query_param("filter")
                .as_deref()
                .and_then(handlers::RunFilter::from_query),
            handlers::ProjectGrouping::from_query(
                projects,
                req.query_param("group").as_deref(),
                req.query_param("group_limit").as_deref(),
                req.query_param("group_more").as_deref(),
            ),
            fleet_sender(req),
        ),
        ("POST", "/api/agents/run/peek") => handlers::peek_run(agents, &req.body),
        // Fetch on demand; completed steps do not need a live subscription.
        ("POST", "/api/agents/run/steps") => handlers::run_steps(agents, &req.body),
        ("POST", "/api/agents/run/reply") => {
            handlers::reply_run(agents, &req.body, fleet_sender(req))
        }
        ("POST", "/api/agents/run/react") => {
            handlers::react_run_message(agents, &req.body, fleet_sender(req))
        }
        ("POST", "/api/agents/attachment") => handlers::store_attachment(
            agents,
            req.header("x-adi-media-type")
                .or_else(|| req.header("content-type"))
                .unwrap_or_default(),
            req.header("x-adi-filename").unwrap_or_default(),
            &req.body,
        ),
        ("POST", "/api/agents/avatar") => {
            handlers::upload_agent_avatar(agents, req.header("content-type"), &req.body)
        }
        ("POST", "/api/agents/avatar/set") => {
            handlers::set_agent_avatar(agents, &req.body, fleet_sender(req))
        }
        // The question ID prevents an old tab from answering a replacement question.
        ("POST", "/api/agents/run/answer") => handlers::answer_run(agents, &req.body),
        ("GET", "/api/agents/questions") => handlers::pending_questions(agents),
        ("POST", "/api/agents/goals") => handlers::agent_goals(agents, &req.body),
        ("POST", "/api/agents/prompts") => handlers::agent_prompts(agents, &req.body),
        ("POST", "/api/agents/goal/set") => handlers::set_agent_goal(agents, &req.body),
        ("POST", "/api/agents/goal/close") => handlers::close_agent_goal(agents, &req.body),
        ("POST", "/api/agents/await/ignore") => handlers::ignore_await(agents, &req.body),
        ("POST", "/api/agents/adi-report/approve") => {
            handlers::approve_adi_report(agents, &req.body)
        }
        ("POST", "/api/agents/adi-report/decline") => {
            handlers::decline_adi_report(agents, &req.body)
        }
        // Retokenizing the transcript is too expensive for the polled peek response.
        ("POST", "/api/agents/run/tokens") => handlers::run_tokens(agents, &req.body),
        ("POST", "/api/agents/run/trace") => handlers::run_trace(agents, &req.body),
        ("POST", "/api/agents/run/review") => handlers::review_run(agents, &req.body),
        ("POST", "/api/agents/simulate") => handlers::simulate_agent(agents, &req.body),
        ("POST", "/api/agents/simulate/prompt") => handlers::simulate_prompt(agents, &req.body),
        ("POST", "/api/agents/simulate/turn") => handlers::simulate_turn(agents, &req.body),
        ("POST", "/api/agents/simulate/reply") => handlers::simulate_reply(agents, &req.body),
        ("POST", "/api/agents/run/unqueue") => handlers::unqueue_run(agents, &req.body),
        ("POST", "/api/agents/run/rewind") => handlers::rewind_conversation(agents, &req.body),
        ("POST", "/api/agents/run/stop") => {
            handlers::stop_run(agents, &req.body, fleet_sender(req))
        }
        ("POST", "/api/agents/run/delete") => {
            handlers::delete_run(agents, &req.body, fleet_sender(req))
        }
        ("POST", "/api/agents/run/hide") => {
            handlers::hide_run(agents, &req.body, fleet_sender(req))
        }
        ("POST", "/api/agents/run/star") => handlers::star_run(agents, &req.body),
        ("POST", "/api/agents/run/rename") => handlers::rename_run(agents, &req.body),
        ("POST", "/api/agents/stop") => handlers::stop_agent(agents, &req.body),
        ("POST", "/api/agents/peek") => handlers::peek_agent(agents, &req.body),
        ("POST", "/api/agents/send-keys") => handlers::send_agent_keys(agents, &req.body),
        ("GET", "/api/triggers") => handlers::triggers(triggers),
        ("GET", "/api/triggers/relay-key") => relay::relay_key(),
        // Relay-aware (ADI-MONO-223): register/deregister against a
        // relay before anything persists, which needs the async runtime — see `async_route`.
        ("POST", "/api/triggers/fire") => handlers::fire_trigger(triggers, &req.body),
        ("POST", "/api/triggers/restart") => {
            handlers::restart_trigger(triggers, trigger_supervisor, &req.body)
        }
        ("POST", "/api/triggers/log") => handlers::trigger_log(triggers, &req.body),
        ("POST", "/api/events/emit") => handlers::emit_event(events, &req.body),
        ("GET", "/api/diagnostics") => handlers::diagnostics(events, &[]),
        ("POST", "/api/diagnostics/query") => handlers::diagnostics(events, &req.body),
        ("POST", "/api/diagnostics/report") => handlers::report_diagnostic(events, &req.body),
        ("GET", "/api/workflows") => handlers::workflows(workflows),
        ("POST", "/api/workflows/enable") => handlers::enable_workflow(workflows, &req.body),
        ("POST", "/api/workflows/disable") => handlers::disable_workflow(workflows, &req.body),
        ("POST", "/api/workflows/run") => handlers::run_workflow(workflows, &req.body),
        ("POST", "/api/workflows/runs") => handlers::list_runs(workflows, tasks, agents, &req.body),
        ("POST", "/api/workflows/run/detail") => {
            handlers::run_detail(workflows, tasks, agents, &req.body)
        }
        ("POST", "/api/workflows/run/rewind") => {
            handlers::rewind_run(workflows, tasks, agents, &req.body)
        }
        // Preserve the query for webhook secrets; GET also supports provider pings.
        (m, p) if p.starts_with("/api/hooks/") && matches!(m, "POST" | "GET") => {
            let name = &p["/api/hooks/".len()..];
            let query = req.path.split_once('?').map_or("", |(_, q)| q);
            handlers::hook_trigger(triggers, name, query, &req.headers, &req.body)
        }
        ("GET", "/api/hive") => {
            let live = scan::listening_ports();
            handlers::hive(projects, ports, &live)
        }
        ("GET", "/api/dashboards") => {
            let live = scan::listening_ports();
            handlers::dashboards(projects.config(), ports, &live)
        }
        ("POST", "/api/dashboards/create") => {
            handlers::create_dashboard(projects.config(), ports, &req.body)
        }
        ("GET", "/api/dashboards/templates") => handlers::dashboard_templates(projects.config()),
        ("POST", "/api/dashboards/archive") => {
            let live = scan::listening_ports();
            handlers::archive_dashboard(projects.config(), ports, &live, &req.body)
        }
        ("POST", "/api/dashboards/unarchive") => {
            let live = scan::listening_ports();
            handlers::unarchive_dashboard(projects.config(), ports, &live, &req.body)
        }
        ("POST", "/api/dashboards/project") => {
            let live = scan::listening_ports();
            handlers::set_dashboard_project(projects.config(), ports, &live, &req.body)
        }
        ("POST", "/api/dashboards/delete") => {
            let live = scan::listening_ports();
            handlers::delete_dashboard(projects.config(), ports, &live, &req.body)
        }
        // Mesh imports have already passed the node password gate.
        ("POST", "/api/dashboards/import") => {
            let live = scan::listening_ports();
            handlers::import_dashboard(projects, ports, &live, &req.body)
        }
        ("POST", p) if dashboard_icon_id(p).is_some() => {
            let id = dashboard_icon_id(p).unwrap_or("");
            handlers::upload_dashboard_icon(
                projects.config(),
                id,
                req.header("content-type"),
                &req.body,
            )
        }
        ("DELETE", p) if dashboard_icon_id(p).is_some() => {
            let id = dashboard_icon_id(p).unwrap_or("");
            handlers::delete_dashboard_icon(projects.config(), id)
        }
        ("GET", "/api/marketplace") => handlers::marketplace(projects.config()),
        ("POST", "/api/marketplace/sources/add") => {
            handlers::add_marketplace_source(projects.config(), &req.body)
        }
        ("POST", "/api/marketplace/sync") => handlers::sync_marketplace(projects.config()),
        ("POST", "/api/marketplace/install") => {
            handlers::install_marketplace_app(projects.config(), &req.body)
        }
        ("POST", "/api/marketplace/uninstall") => {
            handlers::uninstall_marketplace_element(projects.config(), &req.body)
        }
        ("POST", "/api/marketplace/start") => {
            handlers::start_marketplace_app(projects.config(), &req.body)
        }
        ("POST", "/api/marketplace/start-service") => {
            handlers::start_marketplace_service(projects.config(), &req.body)
        }
        ("POST", "/api/marketplace/update") => {
            handlers::update_marketplace_app(projects.config(), &req.body)
        }
        ("POST", "/api/marketplace/bundle/update") => {
            handlers::update_marketplace_bundle(projects.config(), &req.body)
        }
        // Service changes invalidate the cached port scan.
        ("POST", "/api/hive/start") => {
            let response = handlers::start_service(projects, &req.body);
            scan::invalidate();
            response
        }
        ("POST", "/api/hive/stop") => {
            let response = handlers::stop_service(projects, &req.body);
            scan::invalidate();
            response
        }
        ("POST", "/api/hive/create") => {
            let live = scan::listening_ports();
            handlers::create_service(projects, &req.body, &live)
        }
        (_, p) if p.starts_with("/api") => handlers::error(404, "no such API endpoint"),
        _ => handlers::error(405, "method not allowed"),
    }
}

/// Persist the enabled choice even if startup fails, so the next restart retries.
async fn mesh_start(mesh: &MeshCtl) -> Response {
    if let Err(e) = persist_mesh_enabled(true) {
        return handlers::error(500, &format!("saving mesh config: {e}"));
    }
    match mesh.start().await {
        Ok(()) => handlers::mesh(true),
        Err(e) => handlers::error(500, &format!("starting mesh: {e}")),
    }
}

/// Persist the disabled choice before stopping the daemon.
async fn mesh_stop(mesh: &MeshCtl) -> Response {
    if let Err(e) = persist_mesh_enabled(false) {
        return handlers::error(500, &format!("saving mesh config: {e}"));
    }
    mesh.stop().await;
    handlers::mesh(false)
}

/// Persist an operator choice only; process shutdown must not change this setting.
fn persist_mesh_enabled(enabled: bool) -> anyhow::Result<()> {
    let mut cfg = adi_mesh::config::MeshConfig::load()?;
    cfg.set_enabled(enabled);
    cfg.save()
}

/// Join a fleet and return the minted credential once. Joining persists `enabled=true`
/// and starts the mesh immediately.
async fn fleet_join(app: &App, body: &[u8]) -> Response {
    let (token, grant_back) = match handlers::fleet_join_token(body, now_secs()) {
        Ok(parsed) => parsed,
        Err(response) => return response,
    };
    match app.mesh.join(&token, grant_back).await {
        Ok(joined) => {
            record_front_door(&joined.viewer);
            // Idempotent when the join reused the running daemon.
            if let Err(e) = app.mesh.start().await {
                warn!(error = %e, "mesh daemon did not come up after a join");
            }
            handlers::fleet_joined(app.projects.config(), &joined)
        }
        Err(e) => handlers::error(502, &format!("{e:#}")),
    }
}

/// Update certificate names after the pairing is saved. Failure is advisory: HTTP routing
/// still works, but HTTPS may warn until the front-door certificate is refreshed.
fn record_front_door(petname: &str) {
    if adi_core::dns::Dns.add_mesh_node(petname) == adi_core::dns::MeshNodeChange::Failed {
        warn!(
            petname,
            "could not record the new peer in the front door's certificate list; \
             http://<service>.<peer>.n.adi works now, https:// will warn until it is refreshed"
        );
    }
}

fn oauth_router_url() -> String {
    std::env::var("ADI_OAUTH_ROUTER_URL")
        .unwrap_or_else(|_| "https://oauth-router.withadi.dev".to_string())
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// Refresh and re-store an OAuth token without exposing the refresh token to the browser.
async fn refresh_secret(secrets: &Secrets, body: &[u8]) -> Response {
    let Ok(req) = serde_json::from_slice::<adi_webapp_api::types::SecretRef>(body) else {
        return handlers::error(
            400,
            "expected JSON body { \"name\": \"…\", \"project\"?: \"…\" }",
        );
    };
    let name = req.name.trim();
    if name.is_empty() {
        return handlers::error(400, "a secret name is required");
    }
    let project = req
        .project
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());

    let secret = match secrets.get(project, name) {
        Ok(Some(s)) => s,
        Ok(None) => return handlers::error(404, &format!("no such secret: {name}")),
        Err(e) => return Response::from(&e),
    };
    let Some(oauth) = secret.oauth else {
        return handlers::error(400, "not an OAuth secret — nothing to refresh");
    };
    if !oauth.has_refresh {
        return handlers::error(
            409,
            "no refresh token stored — re-authorize to get a new one",
        );
    }
    let refresh_token = match secrets.reveal_refresh(project, name) {
        Ok(Some(rt)) => rt,
        Ok(None) => return handlers::error(409, "no refresh token stored"),
        Err(e) => return Response::from(&e),
    };

    let url = format!(
        "{}/refresh/{}",
        oauth_router_url().trim_end_matches('/'),
        oauth.provider
    );
    ensure_tls_provider();
    let resp = match reqwest::Client::new()
        .post(&url)
        .json(&serde_json::json!({ "refresh_token": refresh_token }))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => return handlers::error(502, &format!("could not reach the OAuth router: {e}")),
    };
    let status = resp.status();
    let payload: serde_json::Value = match resp.json().await {
        Ok(v) => v,
        Err(e) => return handlers::error(502, &format!("bad response from the OAuth router: {e}")),
    };
    if !status.is_success() {
        let msg = payload
            .get("error")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("refresh failed");
        return handlers::error(502, &format!("OAuth refresh failed: {msg}"));
    }
    let Some(access_token) = payload
        .get("access_token")
        .and_then(serde_json::Value::as_str)
    else {
        return handlers::error(502, "the OAuth router returned no access_token");
    };

    let rotated = payload
        .get("refresh_token")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string);
    let expires_at = payload
        .get("expires_in")
        .and_then(serde_json::Value::as_u64)
        .map(|s| now_secs().saturating_add(s));
    let scope = payload
        .get("scope")
        .and_then(serde_json::Value::as_str)
        .map(str::to_string)
        .or(oauth.scope);
    let token = adi_secrets::OAuthToken {
        provider: oauth.provider,
        access_token: access_token.to_string(),
        refresh_token: rotated.or(Some(refresh_token)),
        expires_at,
        scope,
        // This endpoint only ever refreshes an oauth-router-sourced secret (it posts to
        // oauth-router's own `/refresh/<provider>`, not a provider directly) — a relay-sourced
        // secret refreshes through `adi_oauth::token::read_access_token` instead.
        via_relay: false,
    };
    match secrets.set_oauth(project, name, &token, secret.description.as_deref()) {
        Ok(_) => handlers::secrets(secrets),
        Err(e) => Response::from(&e),
    }
}

/// Extract `<id>` from `/api/dashboards/<id>/icon`, rejecting nested slashes.
fn dashboard_icon_id(route_path: &str) -> Option<&str> {
    let rest = route_path.strip_prefix("/api/dashboards/")?;
    let id = rest.strip_suffix("/icon")?;
    (!id.is_empty() && !id.contains('/')).then_some(id)
}

/// Stream a local dashboard's resolved icon image.
async fn serve_dashboard_icon(
    stream: &mut TcpStream,
    cfg: &adi_config::Config,
    id: &str,
    immutable: bool,
) -> anyhow::Result<()> {
    let Some(icon) = handlers::dashboard_icon_bytes(cfg, id) else {
        return http::write_json(stream, 404, r#"{"ok":false,"error":"no dashboard icon"}"#).await;
    };
    http::write_icon(stream, icon.content_type, immutable, &icon.bytes).await
}

/// Stream a paired node's dashboard icon image through `/api/node/<node>/api/dashboards/<id>/icon`.
async fn serve_remote_dashboard_icon(
    stream: &mut TcpStream,
    secrets: &adi_secrets::Secrets,
    node: &str,
    rest: &str,
    immutable: bool,
) -> anyhow::Result<()> {
    match viewer::proxy_bytes(secrets, node, rest).await {
        Ok((content_type, bytes)) => {
            // Only forward recognized image MIME types so a remote node cannot serve active HTML.
            let Some(canonical) = handlers::canonical_icon_content_type(&content_type) else {
                return http::write_json(
                    stream,
                    502,
                    r#"{"ok":false,"error":"remote node returned non-image icon"}"#,
                )
                .await;
            };
            http::write_icon(stream, canonical, immutable, &bytes).await
        }
        Err(response) => http::write_json(stream, response.status, &response.body).await,
    }
}

/// Uploaded agent avatars are content-addressed (`<hash>.<ext>`), so they are immutable.
async fn serve_agent_avatar(
    stream: &mut TcpStream,
    agents: &Agents,
    file: &str,
) -> anyhow::Result<()> {
    let Some(avatar) = handlers::agent_avatar_bytes(agents, file) else {
        return http::write_json(stream, 404, r#"{"ok":false,"error":"no such avatar"}"#).await;
    };
    http::write_icon(stream, avatar.content_type, true, &avatar.bytes).await
}

/// Uploaded user avatars are content-addressed (`<hash>.<ext>`), so they are immutable.
async fn serve_user_avatar(
    stream: &mut TcpStream,
    config: &adi_config::Config,
    file: &str,
) -> anyhow::Result<()> {
    let Some(avatar) = handlers::user_avatar_bytes(config, file) else {
        return http::write_json(stream, 404, r#"{"ok":false,"error":"no such avatar"}"#).await;
    };
    http::write_icon(stream, avatar.content_type, true, &avatar.bytes).await
}

/// Stream a paired node's uploaded agent or user avatar through
/// `/api/node/<node>/api/{agents,user}/avatar/<file>`.
async fn serve_remote_avatar(
    stream: &mut TcpStream,
    secrets: &adi_secrets::Secrets,
    node: &str,
    rest: &str,
) -> anyhow::Result<()> {
    match viewer::proxy_bytes(secrets, node, rest).await {
        Ok((content_type, bytes)) => {
            let Some(canonical) = handlers::canonical_avatar_content_type(&content_type) else {
                return http::write_json(
                    stream,
                    502,
                    r#"{"ok":false,"error":"remote node returned non-image avatar"}"#,
                )
                .await;
            };
            http::write_icon(stream, canonical, true, &bytes).await
        }
        Err(response) => http::write_json(stream, response.status, &response.body).await,
    }
}

/// Attachments are immutable; their random IDs also serve as cache keys.
async fn serve_attachment(stream: &mut TcpStream, agents: &Agents, id: &str) -> anyhow::Result<()> {
    let Some((filename, media_type, bytes)) = handlers::attachment_download(agents, id) else {
        return http::write_json(stream, 404, r#"{"ok":false,"error":"no such attachment"}"#).await;
    };
    let (media_type, base_disposition) = attachment_content_headers(&media_type);
    let disposition = attachment_disposition(base_disposition, &filename);
    http::write_cached(stream, &media_type, &disposition, &bytes).await
}

/// Format a safe `Content-Disposition` header preserving the original filename when valid.
fn attachment_disposition(base_disposition: &str, filename: &str) -> String {
    let clean: String = filename
        .chars()
        .filter(|&c| {
            (c.is_ascii_graphic() || c == ' ') && !matches!(c, '"' | '\\' | '/' | '\r' | '\n' | ';')
        })
        .collect();
    let trimmed = clean.trim();
    if trimmed.is_empty() {
        base_disposition.to_string()
    } else {
        format!("{base_disposition}; filename=\"{trimmed}\"")
    }
}

/// Stream a paired node's chat attachment through `/api/node/<node>/api/agents/attachment/<id>`
/// as raw binary bytes (never UTF-8 JSON text) so images and PDFs arrive intact.
async fn serve_remote_attachment(
    stream: &mut TcpStream,
    secrets: &adi_secrets::Secrets,
    node: &str,
    rest: &str,
) -> anyhow::Result<()> {
    match viewer::proxy_bytes_with_timeout(secrets, node, rest, node::CONTROL_TIMEOUT).await {
        Ok((content_type, bytes)) => {
            let (media_type, disposition) = attachment_content_headers(&content_type);
            http::write_cached(stream, &media_type, disposition, &bytes).await
        }
        Err(response) => http::write_json(stream, response.status, &response.body).await,
    }
}

/// Normalize an attachment Content-Type against [`RENDERABLE`], forcing non-renderable types
/// (including HTML and SVG) to download as `application/octet-stream`.
fn attachment_content_headers(raw_content_type: &str) -> (String, &'static str) {
    let base = raw_content_type
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let canonical = if base == "image/jpg" {
        "image/jpeg".to_string()
    } else {
        base
    };
    if RENDERABLE.contains(&canonical.as_str()) {
        (canonical, "inline")
    } else {
        ("application/octet-stream".to_string(), "attachment")
    }
}

/// Resolve downloads within the reports directory, never from a raw request path.
async fn serve_diagnose_download(stream: &mut TcpStream, name: &str) -> anyhow::Result<()> {
    let Some(path) = handlers::diagnose_download_path(name) else {
        return http::write_json(stream, 404, r#"{"ok":false,"error":"no such report"}"#).await;
    };
    let Ok(bytes) = tokio::fs::read(&path).await else {
        return http::write_json(stream, 404, r#"{"ok":false,"error":"no such report"}"#).await;
    };
    http::write_download(stream, "application/octet-stream", name, &bytes).await
}

/// Safe bare archive filename for `Content-Disposition` when streaming a paired node's report.
fn is_safe_diagnose_name(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains("..")
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-' | b'_'))
}

/// Stream a paired node's diagnostic archive through `/api/node/<node>/api/system/diagnose/download/<name>`.
async fn serve_remote_diagnose_download(
    stream: &mut TcpStream,
    secrets: &adi_secrets::Secrets,
    node: &str,
    rest: &str,
    name: &str,
) -> anyhow::Result<()> {
    if !is_safe_diagnose_name(name) {
        return http::write_json(stream, 404, r#"{"ok":false,"error":"no such report"}"#).await;
    }
    match viewer::proxy_bytes(secrets, node, rest).await {
        Ok((_content_type, bytes)) => {
            http::write_download(stream, "application/octet-stream", name, &bytes).await
        }
        Err(response) => http::write_json(stream, response.status, &response.body).await,
    }
}

/// Types safe to serve inline on the panel origin. Other types, including HTML and SVG,
/// download as `application/octet-stream`; `nosniff` prevents content-type promotion.
const RENDERABLE: [&str; 6] = [
    "image/png",
    "image/jpeg",
    "image/webp",
    "image/gif",
    "application/pdf",
    "text/plain",
];

/// Serve the embedded React UI build, using build-time `.br`/`.gz` siblings when accepted.
/// Missing files under `/assets/` return 404; all other safe paths fall back to `index.html`.
async fn serve_embedded(
    stream: &mut TcpStream,
    path: &str,
    accept_encoding: Option<&str>,
) -> anyhow::Result<()> {
    let Some(rel) = primary_ui::safe_relative_asset(path) else {
        return http::write_response(
            stream,
            404,
            "Not Found",
            "text/plain; charset=utf-8",
            b"Not Found",
        )
        .await;
    };
    if !rel.is_empty()
        && rel != "index.html"
        && let Some(hit) = pick_embedded(rel, accept_encoding)
    {
        return write_build_file(stream, rel, hit.encoding, hit.bytes).await;
    }
    if is_static_asset_path(rel) {
        return http::write_response(
            stream,
            404,
            "Not Found",
            "text/plain; charset=utf-8",
            b"Not Found",
        )
        .await;
    }
    if let Some(hit) = pick_embedded("index.html", accept_encoding) {
        return http::write_asset(stream, "text/html; charset=utf-8", hit.encoding, hit.bytes)
            .await;
    }
    http::write_html(stream, 200, &placeholder_html()).await
}

/// A resolved embedded asset: `encoding` is `Some("br"|"gzip")` when `bytes` is that
/// precompressed sibling, `None` for the identity file.
struct EmbeddedHit {
    encoding: Option<&'static str>,
    bytes: &'static [u8],
}

/// Pick the best precompressed sibling of `rel` the request accepts, falling back to the
/// identity file. `None` only when `rel` itself isn't embedded at all.
fn pick_embedded(rel: &str, accept_encoding: Option<&str>) -> Option<EmbeddedHit> {
    if accepts_coding(accept_encoding, "br")
        && let Some(file) = PRIMARY_UI.get_file(format!("{rel}.br"))
    {
        return Some(EmbeddedHit {
            encoding: Some("br"),
            bytes: file.contents(),
        });
    }
    if accepts_coding(accept_encoding, "gzip")
        && let Some(file) = PRIMARY_UI.get_file(format!("{rel}.gz"))
    {
        return Some(EmbeddedHit {
            encoding: Some("gzip"),
            bytes: file.contents(),
        });
    }
    PRIMARY_UI.get_file(rel).map(|file| EmbeddedHit {
        encoding: None,
        bytes: file.contents(),
    })
}

/// Whether `Accept-Encoding` lists `coding` (or `*`) with a nonzero `q`. No header, or a
/// `q=0`/unparsable `q`, both mean "not accepted" — same as the coding being absent.
fn accepts_coding(accept_encoding: Option<&str>, coding: &str) -> bool {
    let Some(header) = accept_encoding else {
        return false;
    };
    header.split(',').any(|part| {
        let mut tokens = part.split(';');
        let name = tokens.next().unwrap_or("").trim();
        if !name.eq_ignore_ascii_case(coding) && name != "*" {
            return false;
        }
        let q = tokens
            .find_map(|p| p.trim().strip_prefix("q="))
            .and_then(|v| v.parse::<f32>().ok())
            .unwrap_or(1.0);
        q > 0.0
    })
}

/// Missing files under `/assets/` are stale or unknown bundles/media, never SPA routes;
/// returning 200 HTML for a missing `.js` chunk causes a MIME mismatch instead of a clean 404.
fn is_static_asset_path(rel: &str) -> bool {
    rel.starts_with("assets/")
}

async fn write_build_file(
    stream: &mut TcpStream,
    rel: &str,
    encoding: Option<&str>,
    body: &[u8],
) -> anyhow::Result<()> {
    if is_content_addressed(rel) {
        http::write_asset_immutable(stream, content_type(rel), encoding, body).await
    } else {
        http::write_asset(stream, content_type(rel), encoding, body).await
    }
}

/// Content-addressed build outputs: Vite hashes JS/CSS/media under `assets/` with an 8+ char
/// alphanumeric/underscore hash (e.g. `assets/index-BRkzUOJA.js`), while static icons/sw/manifest
/// stay unhashed and must not be cached as immutable.
fn is_content_addressed(rel: &str) -> bool {
    if !rel.starts_with("assets/") {
        return false;
    }
    let name = rel.rsplit('/').next().unwrap_or(rel);
    let stem = name.split('.').next().unwrap_or(name);
    let Some((_, hash)) = stem.rsplit_once('-') else {
        return false;
    };
    let is_vite_hash = hash.len() >= 8
        && hash.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        && hash.bytes().any(|b| b.is_ascii_alphabetic())
        && hash
            .bytes()
            .any(|b| b.is_ascii_digit() || b.is_ascii_uppercase());
    is_vite_hash
        && matches!(
            name.rsplit('.').next(),
            Some("js" | "mjs" | "css" | "webp" | "woff2")
        )
}

/// Enable GraphiQL on `GET /api/graphql` in debug builds, dev flavor, or when `ADI_GRAPHIQL=1`.
fn graphiql_enabled() -> bool {
    cfg!(debug_assertions)
        || std::env::var("ADI_FLAVOR").is_ok_and(|v| v.eq_ignore_ascii_case("dev"))
        || std::env::var("ADI_GRAPHIQL").is_ok_and(|v| v == "1" || v.eq_ignore_ascii_case("true"))
}

fn graphql_caller(
    projects: &Projects,
    req: &http::Request,
) -> Option<adi_webapp_api::graphql::GraphqlCaller> {
    let sender = fleet_sender(req)?;
    let user_scope = user_scope(projects, Some(sender));
    Some(adi_webapp_api::graphql::GraphqlCaller {
        petname: sender.petname.to_string(),
        nickname: sender.nickname.to_string(),
        user: sender.user.to_string(),
        user_scope,
    })
}

fn primary_ui_override() -> Option<primary_ui::PrimaryUi> {
    let dir = PathBuf::from(std::env::var_os(primary_ui::DIST_ENV)?);
    match primary_ui::PrimaryUi::open(&dir) {
        Ok(primary) => {
            info!(dist = %dir.display(), "serving UI from disk (dev override)");
            Some(primary)
        }
        Err(error) => {
            warn!(dist = %dir.display(), %error, "ADI_PRIMARY_UI_DIST is not a readable UI build; using the bundled UI");
            None
        }
    }
}

fn placeholder_html() -> String {
    "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">\
     <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\
     <meta name=\"color-scheme\" content=\"dark\">\
     <title>adi</title><style>\
     body{margin:0;background:#101010;color:#e5e5e5;font:14px/1.6 system-ui,sans-serif}\
     main{max-width:600px;margin:48px auto;padding:0 24px}\
     h1{font-size:20px;margin:24px 0 12px}\
     p{color:#a3a3a3}\
     pre,code{font-family:ui-monospace,monospace;background:#1a1a1a;border-radius:6px}\
     code{padding:2px 6px}pre{padding:12px 14px;overflow:auto}\
     </style></head>\
     <body><main>\
     <p style=\"font-weight:600;color:#fff\">adi</p>\
     <h1>The control panel is not built yet</h1>\
     <p>adi-app is running and serving the API, but there is no web UI in \
     <code>dist-primary/</code> to hand you. Build it once:</p>\
     <pre>scripts/build-app.sh</pre>\
     <p>or run <code>scripts/primary-ui.sh</code>, \
     then <code>cargo build -p adi-app</code>, and reload.</p>\
     </main></body></html>"
        .to_string()
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next() {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("wasm") => "application/wasm",
        Some("css") => "text/css; charset=utf-8",
        Some("json" | "map") => "application/json; charset=utf-8",
        Some("webmanifest") => "application/manifest+json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("ico") => "image/x-icon",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("woff2") => "font/woff2",
        _ => "application/octet-stream",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn primary_ui_is_embedded_with_its_referenced_assets() {
        // The release preparation script builds this before native checks. A debug-only
        // checkout may have no primary UI; release compilation rejects that in build.rs.
        let Some(index) = PRIMARY_UI.get_file("index.html") else {
            assert!(cfg!(debug_assertions));
            return;
        };
        let html = index.contents_utf8().expect("primary HTML");
        assert!(html.contains("<title>ADI</title>"));
        for part in html.split("/assets/").skip(1) {
            let name = part.split('"').next().unwrap();
            assert!(
                PRIMARY_UI.get_file(format!("assets/{name}")).is_some(),
                "missing {name}"
            );
        }
        assert!(PRIMARY_UI.get_file("manifest.webmanifest").is_some());
        assert!(PRIMARY_UI.get_file("sw.js").is_some());
        for path in [
            "/",
            "/interface/",
            "/chats",
            "/chats/",
            "/chats/1797479361420-0001",
            "/library/",
            "/chat/old-bookmark",
            "/settings",
            "/settings/secrets/",
            "/settings/channels",
            "/settings/hive",
            "/settings/workflows",
            "/settings/llm-traffic",
            "/settings/projects",
            "/settings/tools",
            "/settings/database",
            "/settings/mesh",
            "/settings/ports",
            "/settings/usage-events",
            "/live-graph",
            "/setup",
            "/extended/settings",
            "/embed/messanger",
            "/embed/messanger/full",
            "/embed/messenger",
            "/embed/messenger/full",
            "/embed/chat",
        ] {
            assert_eq!(primary_ui::relative_path(path), Some("index.html"));
        }
        assert!(primary_ui::relative_path("/api/health").is_none());
    }

    #[test]
    fn missing_assets_are_not_spa_routes() {
        assert!(is_static_asset_path("assets/Settings-stale.js"));
        assert!(is_static_asset_path("assets/index-abc123.css"));
        assert!(!is_static_asset_path("settings"));
        assert!(!is_static_asset_path("settings/triggers"));
        assert!(!is_static_asset_path("index.html"));
    }

    fn request(method: &str, path: &str, body: &str) -> http::Request {
        http::Request {
            method: method.to_string(),
            path: path.to_string(),
            headers: HashMap::new(),
            body: body.as_bytes().to_vec(),
            rest: Vec::new(),
        }
    }

    /// A store rooted in a scratch dir, like `awaits.rs`'s own `scratch` — the one other place
    /// this crate names the config layer directly (`adi-config` is a dev-dependency precisely
    /// for tests like these).
    fn scratch(tag: &str) -> Projects {
        let root = std::env::temp_dir().join(format!(
            "adi-app-main-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        Projects::with_config(adi_config::Config::with_root(root))
    }

    /// File a fleet record under `petname` with the given role — enough to drive [`peer_role`]
    /// and [`member_refusal`] without pairing a real peer.
    fn pair_with_role(projects: &Projects, petname: &str, role: adi_mesh::fleet::Role) {
        let mut registry =
            adi_mesh::fleet::FleetRegistry::load_from(projects.config()).expect("load");
        registry.nodes.insert(
            petname.to_string(),
            adi_mesh::fleet::NodeRecord {
                key: std::iter::repeat_n('a', 52).collect(),
                nickname: petname.to_string(),
                role,
                ..adi_mesh::fleet::NodeRecord::default()
            },
        );
        registry.save_to(projects.config()).expect("save");
    }

    /// File a fleet record under `petname` with the given username and user id — enough to drive
    /// [`user_scope`] without pairing a real peer. `user: None` is what a record with no user
    /// scope (a legacy `adi` pairing, or one `record_viewer` filed) looks like.
    fn pair_with_user(projects: &Projects, petname: &str, username: &str, user: Option<&str>) {
        let mut registry =
            adi_mesh::fleet::FleetRegistry::load_from(projects.config()).expect("load");
        let mut record = adi_mesh::fleet::NodeRecord {
            key: std::iter::repeat_n('a', 52).collect(),
            nickname: petname.to_string(),
            ..adi_mesh::fleet::NodeRecord::default()
        };
        record.set_password(username, "pw");
        record.user = user.map(ToString::to_string);
        registry.nodes.insert(petname.to_string(), record);
        registry.save_to(projects.config()).expect("save");
    }

    fn with_petname(mut req: http::Request, petname: &str) -> http::Request {
        req.headers
            .insert("x-adi-fleet-petname".to_string(), petname.to_string());
        req
    }

    #[test]
    fn peer_role_is_admin_for_a_local_caller_and_for_an_unknown_or_unreadable_petname() {
        let projects = scratch("peer-role-defaults");
        assert_eq!(
            peer_role(&projects, None),
            adi_mesh::fleet::Role::Admin,
            "a local caller is unrestricted"
        );

        let sender = handlers::FleetSender {
            petname: "ghost",
            nickname: "ghost",
            user: "igor",
        };
        assert_eq!(
            peer_role(&projects, Some(sender)),
            adi_mesh::fleet::Role::Member,
            "an unknown petname fails safe, not open"
        );
    }

    #[test]
    fn peer_role_reads_whatever_the_registry_has_on_file() {
        let projects = scratch("peer-role-on-file");
        pair_with_role(&projects, "laptop-b", adi_mesh::fleet::Role::Admin);
        pair_with_role(&projects, "p42-device", adi_mesh::fleet::Role::Member);

        let admin = handlers::FleetSender {
            petname: "laptop-b",
            nickname: "laptop-b",
            user: "igor",
        };
        let member = handlers::FleetSender {
            petname: "p42-device",
            nickname: "p42-device",
            user: "p42",
        };
        assert_eq!(
            peer_role(&projects, Some(admin)),
            adi_mesh::fleet::Role::Admin
        );
        assert_eq!(
            peer_role(&projects, Some(member)),
            adi_mesh::fleet::Role::Member
        );
    }

    #[test]
    fn user_scope_is_none_for_a_local_caller_an_adi_peer_and_an_unknown_petname() {
        let projects = scratch("user-scope-none");
        assert_eq!(
            user_scope(&projects, None),
            None,
            "a local caller is the owner, on global secrets"
        );

        pair_with_user(&projects, "legacy", "adi", None);
        let legacy = handlers::FleetSender {
            petname: "legacy",
            nickname: "legacy",
            user: "adi",
        };
        assert_eq!(
            user_scope(&projects, Some(legacy)),
            None,
            "an adi peer has no scope until it is re-paired"
        );

        let ghost = handlers::FleetSender {
            petname: "ghost",
            nickname: "ghost",
            user: "u-whatever000000000000000",
        };
        assert_eq!(
            user_scope(&projects, Some(ghost)),
            None,
            "an unknown petname fails safe, not open"
        );
    }

    #[test]
    fn user_scope_is_none_for_an_unreadable_registry() {
        let projects = scratch("user-scope-unreadable");
        let module = projects.config().module(adi_mesh::config::MODULE);
        module.ensure_dir().expect("mkdir");
        std::fs::write(module.dir().join("fleet.toml"), "not = [ toml").expect("write garbage");

        let sender = handlers::FleetSender {
            petname: "laptop-b",
            nickname: "laptop-b",
            user: "u-aaa",
        };
        assert_eq!(
            user_scope(&projects, Some(sender)),
            None,
            "an unreadable registry fails safe, not open"
        );
    }

    #[test]
    fn user_scope_is_the_id_only_when_the_header_matches_the_records_credential() {
        let projects = scratch("user-scope-minted");
        pair_with_user(&projects, "laptop-b", "u-abc123", Some("u-abc123"));

        let matching = handlers::FleetSender {
            petname: "laptop-b",
            nickname: "laptop-b",
            user: "u-abc123",
        };
        assert_eq!(
            user_scope(&projects, Some(matching)),
            Some("u-abc123".to_string())
        );

        let stale = handlers::FleetSender {
            petname: "laptop-b",
            nickname: "laptop-b",
            user: "u-stale00000000000000000",
        };
        assert_eq!(
            user_scope(&projects, Some(stale)),
            None,
            "a header that no longer matches the record's credential is no scope"
        );
    }

    #[test]
    fn user_scope_answers_the_id_never_the_pinned_username() {
        // A pinned username (ADI-MONO-179: the partner sandbox's `p<uid>`) is not the id —
        // `user_scope` must answer `NodeRecord.user`, never `auth.user`.
        let projects = scratch("user-scope-pinned");
        pair_with_user(
            &projects,
            "p42-device",
            "p42",
            Some("u-shared0000000000000000"),
        );

        let sender = handlers::FleetSender {
            petname: "p42-device",
            nickname: "p42-device",
            user: "p42",
        };
        assert_eq!(
            user_scope(&projects, Some(sender)),
            Some("u-shared0000000000000000".to_string()),
            "the id, not the username the peer authenticated as"
        );
    }

    fn pair_with_acl(
        projects: &Projects,
        petname: &str,
        role: adi_mesh::fleet::Role,
        acl: adi_acl::AclPolicy,
    ) {
        let mut registry =
            adi_mesh::fleet::FleetRegistry::load_from(projects.config()).expect("load");
        registry.nodes.insert(
            petname.to_string(),
            adi_mesh::fleet::NodeRecord {
                key: std::iter::repeat_n('a', 52).collect(),
                nickname: petname.to_string(),
                role,
                acl,
                ..adi_mesh::fleet::NodeRecord::default()
            },
        );
        registry.save_to(projects.config()).expect("save");
    }

    fn member_check(method: &str, path: &str, body: &[u8], petname: &str) -> Option<Response> {
        let member = adi_acl::EffectiveAcl::for_peer(
            adi_acl::BaseRole::Member,
            &adi_acl::AclPolicy::default(),
        );
        adi_acl::http_route_requirement(method, path, body, Some(petname))
            .check(&member)
            .err()
            .map(|msg| handlers::error(403, &msg))
    }

    #[test]
    fn member_acl_blocks_admin_and_dangerous_routes_and_allows_collaborative_routes() {
        let petname = "p42-device";
        for (method, path) in [
            ("GET", "/api/system"),
            ("POST", "/api/system/restart"),
            ("GET", "/api/system/diagnose/download/report.tar.gz"),
            ("GET", "/api/update"),
            ("POST", "/api/update/run"),
            ("GET", "/api/licence"),
            ("GET", "/api/diagnostics"),
            ("POST", "/api/diagnostics/query"),
            ("POST", "/api/diagnostics/report"),
            ("GET", "/api/mesh"),
            ("POST", "/api/mesh/start"),
            ("POST", "/api/secrets/reveal"),
            ("POST", "/api/secrets/set"),
            ("POST", "/api/secrets/set-oauth"),
            ("POST", "/api/secrets/remove"),
            ("POST", "/api/secrets/refresh"),
            ("POST", "/api/secrets/policy"),
            ("POST", "/api/agents/limit"),
            ("POST", "/api/hive/create"),
            ("POST", "/api/fleet/unpair"),
            ("POST", "/api/fleet/invite"),
            ("POST", "/api/fleet/rename"),
            ("POST", "/api/fleet/role"),
            ("POST", "/api/fleet/acl"),
            ("GET", "/api/node/studio/api/system"),
            ("POST", "/api/fs/write"),
            ("POST", "/api/db/exec"),
            ("POST", "/api/projects/workspaces/terminal/send"),
            ("POST", "/api/marketplace/install"),
            ("POST", "/api/tools/run"),
            // ADI-MONO-248: `start`/`callback-url` touch this node's own client secrets and
            // relay identity, and `status` can report a secret name — same manage-only
            // treatment as the other secrets routes above.
            ("POST", "/api/oauth/start"),
            ("POST", "/api/oauth/callback-url"),
            ("GET", "/api/oauth/status"),
        ] {
            assert!(
                member_check(method, path, b"", petname).is_some(),
                "{method} {path} should be blocked for a default member"
            );
        }

        for (method, path, body) in [
            ("GET", "/api/health", b"".as_slice()),
            ("GET", "/api/acl/catalog", b""),
            ("GET", "/api/acl/me", b""),
            ("GET", "/api/fleet", b""),
            ("GET", "/api/agents", b""),
            ("POST", "/api/agents/run", b"{}"),
            ("POST", "/api/agents/run/stop", b"{}"),
            ("POST", "/api/agents/save", b"{}"),
            ("POST", "/api/hive/start", b"{}"),
            ("POST", "/api/marketplace/start", b"{}"),
            ("GET", "/api/secrets/mine", b""),
            ("POST", "/api/secrets/mine/set", b"{}"),
            ("POST", "/api/secrets/mine/remove", b"{}"),
            ("POST", "/api/secrets/mine/settings", b"{}"),
            (
                "POST",
                "/api/fleet/grants/add",
                br#"{"petname":"p42-device","grant":"http:nosh"}"#,
            ),
        ] {
            assert!(
                member_check(method, path, body, petname).is_none(),
                "{method} {path} should be open to a default member"
            );
        }
    }

    #[test]
    fn a_member_may_only_grant_itself_an_http_label_on_its_own_record() {
        let petname = "p42-device";
        assert!(
            member_check(
                "POST",
                "/api/fleet/grants/add",
                br#"{"petname":"p42-device","grant":"http:nosh"}"#,
                petname
            )
            .is_none(),
            "granting itself an http label is allowed"
        );
        assert!(
            member_check(
                "POST",
                "/api/fleet/grants/add",
                br#"{"petname":"someone-else","grant":"http:nosh"}"#,
                petname
            )
            .is_some(),
            "granting another record anything is still blocked"
        );
        assert!(
            member_check(
                "POST",
                "/api/fleet/grants/add",
                br#"{"petname":"p42-device","grant":"tcp:127.0.0.1:22"}"#,
                petname
            )
            .is_some(),
            "a non-http grant is still blocked"
        );
        assert!(
            member_check(
                "POST",
                "/api/fleet/grants/remove",
                br#"{"petname":"p42-device","grant":"http:nosh"}"#,
                petname
            )
            .is_some(),
            "removing a grant is still blocked"
        );
    }

    #[test]
    fn acl_refusal_enforces_roles_custom_allows_and_admin_denies() {
        let projects = scratch("acl-refusal");
        pair_with_role(&projects, "p42-device", adi_mesh::fleet::Role::Member);
        pair_with_role(&projects, "laptop-b", adi_mesh::fleet::Role::Admin);
        pair_with_acl(
            &projects,
            "updater",
            adi_mesh::fleet::Role::Member,
            adi_acl::AclPolicy {
                preset: None,
                allow: vec![
                    "update:*".to_string(),
                    "marketplace:install@crm".to_string(),
                ],
                deny: vec!["apps:launch@blocked-app".to_string()],
            },
        );
        pair_with_acl(
            &projects,
            "no-secrets-admin",
            adi_mesh::fleet::Role::Admin,
            adi_acl::AclPolicy {
                preset: None,
                allow: Vec::new(),
                deny: vec!["secrets:reveal".to_string()],
            },
        );

        let blocked = with_petname(request("GET", "/api/system", ""), "p42-device");
        let refusal = acl_refusal(&projects, &blocked).expect("a member is refused");
        assert_eq!(refusal.status, 403);

        let admin_same_route = with_petname(request("GET", "/api/system", ""), "laptop-b");
        assert!(
            acl_refusal(&projects, &admin_same_route).is_none(),
            "an admin peer is unrestricted"
        );

        let local = request("GET", "/api/system", "");
        assert!(
            acl_refusal(&projects, &local).is_none(),
            "a local caller is unrestricted"
        );

        // Member explicitly granted update:* can run updates and install scoped marketplace app.
        let updater_run = with_petname(request("POST", "/api/update/run", ""), "updater");
        assert!(acl_refusal(&projects, &updater_run).is_none());
        let updater_crm = with_petname(
            request("POST", "/api/marketplace/install", r#"{"id":"crm"}"#),
            "updater",
        );
        assert!(acl_refusal(&projects, &updater_crm).is_none());
        let updater_other = with_petname(
            request("POST", "/api/marketplace/install", r#"{"id":"other"}"#),
            "updater",
        );
        assert!(acl_refusal(&projects, &updater_other).is_some());

        // Scoped deny overrides member default apps:launch.
        let updater_blocked_app = with_petname(
            request("POST", "/api/marketplace/start", r#"{"id":"blocked-app"}"#),
            "updater",
        );
        assert!(acl_refusal(&projects, &updater_blocked_app).is_some());

        // Explicit deny overrides Admin role.
        let admin_reveal = with_petname(
            request("POST", "/api/secrets/reveal", r#"{"name":"FOO"}"#),
            "no-secrets-admin",
        );
        assert!(acl_refusal(&projects, &admin_reveal).is_some());
        let admin_update = with_petname(request("POST", "/api/update/run", ""), "no-secrets-admin");
        assert!(acl_refusal(&projects, &admin_update).is_none());
    }

    #[test]
    fn fleet_sender_reads_the_mesh_gateways_identity_headers() {
        let mut forwarded = request("POST", "/api/agents/run", "{}");
        forwarded
            .headers
            .insert("x-adi-fleet-node".to_string(), "laptop-b".to_string());
        forwarded
            .headers
            .insert("x-adi-fleet-user".to_string(), "igor".to_string());
        forwarded
            .headers
            .insert("x-adi-fleet-petname".to_string(), "laptop-b".to_string());
        let sender = fleet_sender(&forwarded).expect("a sender");
        assert_eq!(sender.nickname, "laptop-b");
        assert_eq!(sender.user, "igor");
        assert_eq!(sender.petname, "laptop-b");

        assert!(
            fleet_sender(&request("POST", "/api/agents/run", "{}")).is_none(),
            "a local request carries no fleet identity"
        );
        // The petname is what identity hinges on now, never the dialler-chosen nickname —
        // ADI-MONO-171 G1 (a nickname is only ever a suggestion).
        let mut no_petname = request("POST", "/api/agents/run", "{}");
        no_petname
            .headers
            .insert("x-adi-fleet-node".to_string(), "laptop-b".to_string());
        no_petname
            .headers
            .insert("x-adi-fleet-user".to_string(), "igor".to_string());
        assert!(
            fleet_sender(&no_petname).is_none(),
            "a node header with no petname is not a fleet sender"
        );
    }

    /// ADI-MONO-182 P3.2/P3.4: the capability is accepted only from loopback, never over the
    /// mesh — the same request carrying `X-Adi-Lease` reads differently depending only on whether
    /// the gateway also attached a `FleetSender` to it.
    #[test]
    fn lease_capability_header_is_read_only_without_a_fleet_sender() {
        let mut local = request("POST", "/api/agents/run", "{}");
        local
            .headers
            .insert("x-adi-lease".to_string(), "cap-123".to_string());
        assert_eq!(
            lease_capability_header(&local, fleet_sender(&local)),
            Some("cap-123"),
            "a loopback request with no mesh identity reads it"
        );

        let mut forwarded = local;
        forwarded
            .headers
            .insert("x-adi-fleet-node".to_string(), "laptop-b".to_string());
        forwarded
            .headers
            .insert("x-adi-fleet-user".to_string(), "igor".to_string());
        forwarded
            .headers
            .insert("x-adi-fleet-petname".to_string(), "laptop-b".to_string());
        assert!(
            lease_capability_header(&forwarded, fleet_sender(&forwarded)).is_none(),
            "the same header carried over the mesh is never honoured"
        );

        assert!(
            lease_capability_header(&request("POST", "/api/agents/run", "{}"), None).is_none(),
            "no header, nothing to read"
        );
    }

    #[test]
    fn only_a_build_file_named_by_its_hash_is_cached() {
        assert!(is_content_addressed("assets/index-BRkzUOJA.js"));
        assert!(is_content_addressed("assets/Settings-Bq970oM3.js"));
        assert!(is_content_addressed("assets/index-3OFp_Sjw.css"));
        assert!(is_content_addressed("assets/cat_v1-CcCaCaSK.webp"));
        assert!(!is_content_addressed("index.html"));
        assert!(!is_content_addressed("sw.js"));
        assert!(!is_content_addressed("manifest.webmanifest"));
        assert!(!is_content_addressed("assets/icon-192.png"));
        assert!(!is_content_addressed("assets/mark.svg"));
        assert!(!is_content_addressed("assets/mark-maskable.svg"));
    }

    #[test]
    fn accepts_coding_picks_br_over_gzip_over_identity() {
        assert!(accepts_coding(Some("br"), "br"));
        assert!(accepts_coding(Some("gzip, br"), "br"));
        assert!(accepts_coding(Some("gzip, br"), "gzip"));
        assert!(!accepts_coding(Some("gzip"), "br"));
        assert!(!accepts_coding(None, "br"));
    }

    #[test]
    fn accepts_coding_is_case_insensitive_and_reads_star() {
        assert!(accepts_coding(Some("BR"), "br"));
        assert!(accepts_coding(Some("*"), "br"));
        assert!(accepts_coding(Some("*"), "gzip"));
    }

    #[test]
    fn accepts_coding_honours_a_zero_quality() {
        // Firefox and curl both send q-values this way; a ruled-out coding must be rejected
        // exactly like an absent one, not treated as "mentioned, so fine".
        assert!(!accepts_coding(Some("br;q=0"), "br"));
        assert!(!accepts_coding(Some("br;q=0.0, gzip"), "br"));
        assert!(accepts_coding(Some("br;q=0.3"), "br"));
        // An unparsable q is treated as the default (1.0), not as a reason to reject.
        assert!(accepts_coding(Some("br;q=nonsense"), "br"));
    }

    #[tokio::test]
    async fn write_build_file_sets_content_encoding_and_vary_only_when_compressed() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            write_build_file(&mut stream, "app.js", Some("br"), b"brotli-bytes")
                .await
                .unwrap();
        });
        let mut client = TcpStream::connect(addr).await.unwrap();
        let mut raw = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut client, &mut raw)
            .await
            .unwrap();
        server.await.unwrap();

        let text = String::from_utf8(raw).unwrap();
        assert!(text.contains("Content-Encoding: br\r\n"), "{text}");
        assert!(text.contains("Vary: Accept-Encoding\r\n"), "{text}");
        assert!(text.contains("Content-Type: text/javascript"), "{text}");
        assert!(text.ends_with("brotli-bytes"), "{text}");
    }

    #[tokio::test]
    async fn write_build_file_sends_no_content_encoding_for_identity() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            write_build_file(&mut stream, "app.js", None, b"plain-bytes")
                .await
                .unwrap();
        });
        let mut client = TcpStream::connect(addr).await.unwrap();
        let mut raw = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut client, &mut raw)
            .await
            .unwrap();
        server.await.unwrap();

        let text = String::from_utf8(raw).unwrap();
        assert!(!text.contains("Content-Encoding:"), "{text}");
        // A cache still needs to know identity was a negotiated outcome, not the only one.
        assert!(text.contains("Vary: Accept-Encoding\r\n"), "{text}");
        assert!(text.ends_with("plain-bytes"), "{text}");
    }

    #[test]
    fn only_reads_are_shareable() {
        assert!(shared_read_key(&request("GET", "/api/agents", "")).is_some());
        assert!(shared_read_key(&request("GET", "/api/projects/abc", "")).is_some());
        assert!(shared_read_key(&request("POST", "/api/agents/run/peek", "{}")).is_some());

        assert!(
            shared_read_key(&request("POST", "/api/agents/run", "{}")).is_none(),
            "launching a run is not a read"
        );
        assert!(
            shared_read_key(&request("POST", "/api/agents/run/reply", "{}")).is_none(),
            "saying something into a chat is not a read"
        );
        assert!(
            shared_read_key(&request("GET", "/api/nope", "")).is_none(),
            "an unrouted path is never shared"
        );
    }

    /// Whether `POST route` nudges the live hub, which must not depend on whether this machine or
    /// a paired node answers it.
    fn post_nudges(route: &str, body: &[u8]) -> bool {
        let here = nudges_hub("POST", route, body);
        let on_a_node = nudges_hub("POST", &format!("/api/node/laptop-b{route}"), body);
        assert_eq!(here, on_a_node, "{route} is judged differently on a node");
        here
    }

    #[test]
    fn polling_graphql_does_not_nudge_the_live_hub_but_a_mutation_does() {
        let query = br#"{"query":"query ChatAgents { agents { ...Info } } fragment Info on Agent { name running }"}"#;
        assert!(!post_nudges("/api/graphql", query));

        let mutation = br#"{"query":"mutation DeleteTask($id: String!) { deleteTask(id: $id) { id } }","variables":{"id":"t"}}"#;
        assert!(post_nudges("/api/graphql", mutation));

        for unreadable in [&b""[..], b"{}", br#"{"query":"query {"}"#, b"\xff\xfe"] {
            assert!(
                post_nudges("/api/graphql", unreadable),
                "a body that cannot be classified counts as a mutation: {unreadable:?}"
            );
        }
    }

    #[test]
    fn a_read_does_not_nudge_the_live_hub() {
        for route in [
            "/api/agents/run/peek",
            "/api/agents/run/trace",
            "/api/diagnostics/query",
            "/api/fs/git-base",
            "/api/fs/git-log",
            "/api/fs/list",
            "/api/fs/read",
            "/api/fs/read-binary",
            "/api/mcp/app/agent-catalog",
            "/api/projects/workspaces/terminal/peek",
            "/api/triggers/log",
        ] {
            assert!(!post_nudges(route, b"{}"), "{route} only reads");
        }
        assert!(!nudges_hub("GET", "/api/agents", b""));
        assert!(!nudges_hub("GET", "/api/node/laptop-b/api/agents", b""));
    }

    #[test]
    fn a_mutation_sent_as_a_get_is_not_proxied_to_a_node() {
        let refusal = |method: &str, path: &str| {
            let req = request(method, path, "");
            let (_, inner) = viewer::split_node_path(&req.path).expect("a node path");
            node_get_refusal(&req, inner).map(|response| response.status)
        };
        let graphql = "/api/node/laptop-b/api/graphql?query=";
        assert_eq!(
            refusal(
                "GET",
                &format!("{graphql}mutation%7BdeleteTask(id:%22t1%22)%7Bid%7D%7D"),
            ),
            Some(405)
        );
        assert_eq!(
            refusal("GET", &format!("{graphql}%7Bhealth%7Bok%7D%7D")),
            None
        );
        assert_eq!(refusal("POST", "/api/node/laptop-b/api/graphql"), None);
        assert_eq!(refusal("GET", "/api/node/laptop-b/api/agents"), None);
    }

    #[test]
    fn whatever_is_not_known_to_be_a_read_nudges_the_live_hub() {
        for route in [
            "/api/agents/run",
            "/api/agents/run/reply",
            // Writes what `/api/diagnostics/query` watches.
            "/api/diagnostics/report",
            "/api/fs/create",
            "/api/fs/sqlite/exec",
            "/api/fs/write",
            "/api/fs/write-binary",
            "/api/mcp/app/call",
            "/api/projects/workspaces/terminal/send",
            "/api/tasks/create",
            "/api/triggers/fire",
            "/api/a-route-added-later",
        ] {
            assert!(post_nudges(route, b"{}"), "{route} may change something");
        }
        assert!(nudges_hub("DELETE", "/api/dashboards/board/icon", b""));
        assert!(nudges_hub("PUT", "/api/user/profile", b"{}"));
    }

    #[test]
    fn the_key_separates_subjects_and_bounds_itself() {
        let one = shared_read_key(&request("POST", "/api/agents/runs", r#"{"name":"a"}"#));
        let other = shared_read_key(&request("POST", "/api/agents/runs", r#"{"name":"b"}"#));
        assert!(
            one.is_some() && one != other,
            "different agents, different keys"
        );

        let page = shared_read_key(&request("GET", "/api/agents/runs/all?limit=100", ""));
        assert!(
            page.is_some(),
            "the route is still the one on the allowlist"
        );
        assert_ne!(
            page,
            shared_read_key(&request("GET", "/api/agents/runs/all?limit=200", "")),
        );
        assert_ne!(
            page,
            shared_read_key(&request("GET", "/api/agents/runs/all", "")),
            "a page and the whole index are not the same answer"
        );

        let huge = "x".repeat(MAX_SHARED_KEY_BODY + 1);
        assert!(
            shared_read_key(&request("POST", "/api/agents/runs", &huge)).is_none(),
            "an oversized body is answered on its own rather than growing the map"
        );
    }

    #[test]
    fn the_key_separates_callers() {
        let mine = || request("GET", "/api/agents/runs/all?filter=me", "");
        let local = shared_read_key(&mine());
        assert_eq!(
            local.as_deref(),
            Some("GET /api/agents/runs/all?filter=me\n"),
            "the live hub asks without an identity and shares with this machine's own tabs"
        );

        let key = |petname: &str, user: &str, node: &str| {
            let mut req = with_petname(mine(), petname);
            req.headers
                .insert("x-adi-fleet-user".to_string(), user.to_string());
            req.headers
                .insert("x-adi-fleet-node".to_string(), node.to_string());
            shared_read_key(&req)
        };
        let phone = key("phone", "igor", "phone");
        for (who, other) in [
            ("the owner, at this machine", local),
            ("another user", key("phone", "anna", "phone")),
            ("another device", key("laptop-b", "igor", "phone")),
            (
                "a device without a nickname, which is answered as nobody",
                key("phone", "igor", ""),
            ),
        ] {
            assert_ne!(phone, other, "{who} is answered separately");
        }
        assert_eq!(
            phone,
            key("phone", "igor", "phone"),
            "two tabs on one device share"
        );
        assert!(
            phone.is_some_and(|key| key.starts_with("phone\n")),
            "the identity comes first, where a path or a body cannot imitate it"
        );
    }

    #[tokio::test]
    async fn concurrent_readers_share_one_answer() {
        let reads = Reads::default();
        let runs = Arc::new(AtomicUsize::new(0));

        let compute = |runs: Arc<AtomicUsize>| {
            move || {
                let nth = runs.fetch_add(1, Ordering::SeqCst);
                // Give the other readers time to join the in-flight read.
                std::thread::sleep(std::time::Duration::from_millis(120));
                handlers::error(200, &format!("read #{nth}"))
            }
        };

        let key = "GET /api/agents".to_string();
        let (first, second, third) = tokio::join!(
            reads.shared(key.clone(), compute(Arc::clone(&runs))),
            reads.shared(key.clone(), compute(Arc::clone(&runs))),
            reads.shared(key.clone(), compute(Arc::clone(&runs))),
        );

        assert_eq!(runs.load(Ordering::SeqCst), 1, "one read, not three");
        assert_eq!(first.body, second.body);
        assert_eq!(second.body, third.body);
        assert!(
            reads.inflight().is_empty(),
            "the slot is freed once the read is answered"
        );
    }

    #[tokio::test]
    async fn different_reads_are_not_shared() {
        let reads = Reads::default();
        let runs = Arc::new(AtomicUsize::new(0));

        let compute = |runs: Arc<AtomicUsize>| {
            move || {
                runs.fetch_add(1, Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(60));
                handlers::error(200, "ok")
            }
        };
        let (_, _) = tokio::join!(
            reads.shared("GET /api/agents".into(), compute(Arc::clone(&runs))),
            reads.shared("GET /api/tasks".into(), compute(Arc::clone(&runs))),
        );
        assert_eq!(runs.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn a_panicking_read_answers_its_followers() {
        let reads = Reads::default();
        let key = "GET /api/agents".to_string();
        let (leader, follower) = tokio::join!(
            reads.shared(key.clone(), || {
                std::thread::sleep(std::time::Duration::from_millis(80));
                panic!("handler exploded");
            }),
            reads.shared(key.clone(), || handlers::error(200, "never runs")),
        );

        assert_eq!(leader.status, 500);
        assert_eq!(follower.status, 500);
        assert!(reads.inflight().is_empty(), "the slot is released");
    }

    #[test]
    fn diagnose_download_name_validation_rejects_traversal_and_header_chars() {
        assert!(is_safe_diagnose_name(
            "adi-report-2026.47.0-20261221-154103.tar.gz"
        ));
        assert!(is_safe_diagnose_name("adi_report_1.zip"));
        for bad in [
            "",
            ".",
            "..",
            "../evil.tar.gz",
            "a/b.tar.gz",
            "a\\b.tar.gz",
            "a\"b.tar.gz",
            "a\r\nb.tar.gz",
        ] {
            assert!(!is_safe_diagnose_name(bad), "{bad:?} must be rejected");
        }
    }

    #[test]
    fn attachment_content_headers_normalizes_images_and_blocks_active_types() {
        assert_eq!(
            attachment_content_headers("image/jpeg"),
            ("image/jpeg".to_string(), "inline")
        );
        assert_eq!(
            attachment_content_headers("IMAGE/JPG; charset=binary"),
            ("image/jpeg".to_string(), "inline")
        );
        assert_eq!(
            attachment_content_headers("image/png; charset=binary"),
            ("image/png".to_string(), "inline")
        );
        assert_eq!(
            attachment_content_headers("application/pdf"),
            ("application/pdf".to_string(), "inline")
        );
        assert_eq!(
            attachment_content_headers("image/svg+xml"),
            ("application/octet-stream".to_string(), "attachment")
        );
        assert_eq!(
            attachment_content_headers("text/html; charset=utf-8"),
            ("application/octet-stream".to_string(), "attachment")
        );
    }

    #[test]
    fn attachment_disposition_preserves_safe_names_and_strips_header_chars() {
        assert_eq!(
            attachment_disposition("attachment", "Q4 Report.pdf"),
            "attachment; filename=\"Q4 Report.pdf\""
        );
        assert_eq!(
            attachment_disposition("inline", "shot.png"),
            "inline; filename=\"shot.png\""
        );
        assert_eq!(
            attachment_disposition("attachment", "../bad\"name;\r\n.txt"),
            "attachment; filename=\"..badname.txt\""
        );
        assert_eq!(attachment_disposition("attachment", "   "), "attachment");
    }
}
