//! The mesh HTTP gateway — both ends of `adi/mesh/http/1`.
//!
//! One process plays both parts, because every adi machine is potentially both a viewer and a
//! node:
//!
//! - **The calling side** ([`serve`]) is a loopback TCP listener. The front door forwards every
//!   `*.n.adi` host here verbatim (hive's `proxy.mesh_gateway`), and this is where a hostname
//!   stops being a name and becomes a *peer key*: the host is split into `(service, node)`, the
//!   node is resolved through the local [fleet registry](crate::fleet), and one bi-stream is
//!   opened on a **pooled** connection to that peer.
//! - **The node side** ([`serve_peer`]) is what a peer reaches. It resolves the service label
//!   against this machine's own hive route table, checks the peer's grants, enforces Basic auth,
//!   and carries the request to the local service and its answer back.
//!
//! These decisions are worth stating, because each is a way this could have been wrong.
//!
//! **Nothing in the head is rewritten.** Not `Host`, not the request target. The node cannot know
//! what the viewer calls it, so a rewritten `Host` would send its absolute redirects to a
//! same-named host on the *viewer's* machine, and a rewritten path would make a dashboard's `/api`
//! answer at a URL the page never asked for. What the gateway matched and
//! what the service reads are the same bytes. Headers are *added* — the password this machine
//! already holds for the node ([`prefill_auth`]), and, on the node side, the calling node's own
//! identity ([`auth::FLEET_NODE_HEADER`], [`auth::FLEET_USER_HEADER`], attached in [`negotiate`])
//! — which is a different act: nothing that was in the head changes, and the client's own
//! `Authorization` is left alone. The password travels in [`auth::MESH_AUTH_HEADER`], and the
//! node strips it again before the service sees it — along with `Authorization`, but only in the
//! case where *that* header is what verified as the mesh credential, so a fronted app's own
//! `Bearer` token still arrives untouched ([`authenticated`]). A head with no end can have nothing
//! added to it, and in a malformed one a service may find a header the gateway did not. Both are
//! answered here and go no further ([`HeadProblem`]). The one thing a head loses is what it says
//! about the connection, for the next reason.
//!
//! **A stream carries one request.** The sender's identity is written into one head, and the local
//! service is picked for one request, so whatever a peer sent after it would arrive there under an
//! identity of the peer's own making. The node side forwards a request up to where it ends and no
//! further (`crate::exchange`), and says `Connection: close` to both ends, so a browser opens
//! another connection, and with it another stream, for what it asks next. A WebSocket keeps its
//! stream once the service has accepted it, because no request follows on it. The peer's own
//! `Connection` does not go on even then: it could name the headers that carry the identity, and a
//! service that is itself a proxy takes out what is named there.
//!
//! **Authorization comes before resolution.** [`admit`] asks "may this peer have `nosh`?" before
//! it asks "do we serve `nosh`?", so an unpaired peer learns nothing about which services exist
//! here — it gets [`HttpStatus::NotAuthorized`] whether the label is real or invented. Both layers
//! of §5 are enforced on the node, the side that owns the data: the mesh grant is machine-scoped
//! (any process on a paired laptop can reach us), and the password is what makes it human-scoped.
//!
//! **The node side is demand-aware, the same way the front door is.** [`Gateway`] carries its own
//! [`adi_hive::demand::Demand`], reading and writing the same store-level files
//! (`crates/adi-hive/src/shared.rs`) a routes-only front door would. `negotiate` asks it on every
//! request ([`NodeSide::wanted`]), which both stamps the activity that keeps a service running
//! while a peer on the mesh is using it and, when the phase the supervising hive last published
//! says the service is down, leaves a wake for it. A connection refused outright gets the same
//! [`START_WINDOW`] the front door waits out before it gives up —
//! and if the service still is not answering, the peer is served
//! [`adi_hive::notfound::starting`] as an ordinary `503` on the `Ok` stream (§4 above), not
//! [`HttpStatus::UpstreamUnavailable`]. A service nobody supervises on demand keeps that honest
//! refusal exactly as before.
//!
//! **Connections are pooled, streams are not.** QUIC multiplexes streams natively, so one iroh
//! [`Connection`] per peer with a bi-stream per HTTP connection costs one handshake per peer
//! rather than one per request — the thing [`crate::client`]'s dial-per-accept gets wrong, and the
//! reason the [`Pool`] exists. Dialling sits behind the [`Dialer`] trait so the pool's single-flight
//! and backoff behaviour can be tested against a counter instead of the network.
//!
//! ## Why the ALPN is dispatched by hand
//!
//! An endpoint now answers two ALPNs, and iroh ships
//! [`protocol::Router`](iroh::protocol::Router) for exactly that. It was not adopted, for two
//! reasons that are about ownership rather than taste. It takes over `Endpoint::accept()`
//! *exclusively* — a QUIC endpoint has one accept loop, and [`crate::host`] already owns it — so
//! adopting it would mean rewriting the finished forward role as a `ProtocolHandler` for no
//! behavioural gain. And its `shutdown()` closes the endpoint, which is [`crate::Daemon`]'s job:
//! two owners of one lifecycle is how a "stop the mesh" ends up racing a half-closed endpoint.
//!
//! So the branch lives in the accept loop that already exists, one line of `conn.alpn()`. The
//! handshake has already chosen the protocol by then, which is why nothing on the wire needs a
//! discriminator, and why an old peer that speaks only `adi/mesh/forward/0` is unaffected.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex as SyncMutex, PoisonError, RwLock};
use std::time::{Duration, Instant as StdInstant, SystemTime};

use adi_hive::config::Hive;
use adi_hive::demand::{Demand, Wanted};
use adi_hive::notfound::escape;
use adi_hive::proxy::{
    Decision, Matched, Router as HiveRouter, START_WINDOW, connect_within, force_connection_close,
};
use anyhow::Context as _;
use iroh::endpoint::{Connection, RecvStream, SendStream};
use iroh::{Endpoint, EndpointId};
use std::sync::Arc;
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{Mutex, watch};
use tokio::time::Instant;
use tracing::{debug, info, warn};

use crate::exchange::{Admitted, Body, opens_websocket};
use crate::fleet::{FleetRegistry, NodeRecord, Target};
use crate::protocol::{self, HttpStatus};
use crate::{activity, auth, tunnel};

// ---------------------------------------------------------------------------------------
// Where the gateway listens
// ---------------------------------------------------------------------------------------

/// The default loopback port for the calling side.
///
/// Re-exported from [`adi_config`] rather than chosen here, because the number is only useful if
/// **two crates that cannot see each other agree on it**: `adi-core` writes it into the front
/// door's `proxy.mesh_gateway`, and this module binds it. The two ends never handshake — the
/// front door reads a file written once, the gateway binds at start-up — so a number typed in
/// both places would diverge silently, surfacing as a `502` with nothing listening. Both crates
/// already depend on `adi-config`, so it holds the value and the compiler keeps them in step.
/// The reasoning for the value itself is documented there.
///
/// It remains only a *default*: [`ADDR_ENV`] overrides it here, and the front door states the
/// real address in its own config, so the two are always configured together.
///
/// This is the `release` install's number. A second install binds its own — see
/// [`default_addr`], which resolves the flavour rather than reading this.
pub use adi_config::MESH_GATEWAY_PORT as DEFAULT_PORT;

/// Environment override for the gateway's listen address, e.g. `127.0.0.1:14081`. An env var
/// rather than a `mesh.toml` field because the address is really the front door's business —
/// `proxy.mesh_gateway` is where an operator states it — and this end only has to agree.
pub const ADDR_ENV: &str = "ADI_MESH_GATEWAY_ADDR";

/// Opt-in for the calling side's *compatibility* write: this machine's stored mesh credential
/// into `Authorization` as well as [`auth::MESH_AUTH_HEADER`]. Off unless set to `1`/`true`,
/// because the credential in that header is what a node older than the split reads — and also
/// what such a node hands straight to the app it fronts. See [`prefill_auth`].
pub const PREFILL_AUTHORIZATION_ENV: &str = "ADI_MESH_PREFILL_AUTHORIZATION";

/// Caps per-connection memory against a client that never sends the blank line.
///
/// The same number as `adi-app`'s own cap (`adi-webapp-api/src/http.rs`): a lower one refuses, on
/// the way to the control panel, a browser the panel would have answered — one site's cookies are
/// enough to pass 16 KiB.
const MAX_HEAD: usize = 32 * 1024;

/// So a silent client (or peer) cannot tie up a task forever.
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);

/// How often the on-disk registry and route table are re-read, so a freshly paired node or a
/// newly added service starts working without restarting the mesh.
///
/// Deliberately a touch slower than the front door's own 3-second config tick (`adi-hive`'s
/// `RELOAD_INTERVAL`): the two read the same `hive.yaml`, and the gateway has no reason to be the
/// more eager of the pair.
const RELOAD_INTERVAL: Duration = Duration::from_secs(5);

/// After an accept error, pause briefly so a persistent failure cannot spin the loop hot.
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(100);

/// The first pause before trying the gateway port again after it would not bind, doubling up to
/// [`BIND_RETRY_MAX`]. Short at first because the commonest holder is this install's *previous*
/// process, still closing its sockets while launchd starts the new one.
const BIND_RETRY_FIRST: Duration = Duration::from_millis(500);

/// The longest pause between bind attempts. A holder that is not leaving soon is another install
/// (see [`listen`]); once it goes, the fleet comes back within this long, without a restart.
const BIND_RETRY_MAX: Duration = Duration::from_secs(15);

/// How many failed bind attempts pass between the reminders [`listen`] logs at `warn`. At
/// [`BIND_RETRY_MAX`] apart that is one line every ten minutes — enough to find in the log without
/// burying everything else in it.
const BIND_RETRY_WARN_EVERY: u32 = 40;

/// The zone a node's own services live in locally (`nosh.adi`), and therefore the host a service
/// *name* off the wire is resolved as: the same service the fleet addresses
/// as `nosh.laptop-b.n.adi` is `nosh.adi` on the node itself.
///
/// A name, not a label: the wire carries everything left of the node label, so `app.nosh` off
/// `app.nosh.laptop-b.n.adi` resolves as `app.nosh.adi` — a host the node's front door already
/// routes, and the reason nothing here has to know how deep the name is.
const LOCAL_ZONE: &str = "adi";

/// The gateway's default listen address: *this install's* gateway port on loopback.
///
/// Flavour-resolved rather than [`DEFAULT_PORT`] flat, and for the same reason the number is
/// shared with `adi-core` at all — the front door writes what `adi_config::mesh_gateway_addr`
/// returns, so binding anything else here is a `502` no log line explains.
#[must_use]
pub fn default_addr() -> SocketAddr {
    adi_config::mesh_gateway_addr()
}

/// The address to listen on: [`ADDR_ENV`] when it parses, [`default_addr`] otherwise.
#[must_use]
pub fn configured_addr() -> SocketAddr {
    addr_from_env(std::env::var(ADDR_ENV).ok().as_deref())
}

/// The pure half of [`configured_addr`], so the fallback behaviour is testable without touching
/// the process environment. An unparseable value warns and falls back rather than refusing to
/// start: a typo in an override must not cost you the whole mesh.
fn addr_from_env(raw: Option<&str>) -> SocketAddr {
    match raw.map(str::trim).filter(|raw| !raw.is_empty()) {
        None => default_addr(),
        Some(raw) => raw.parse().unwrap_or_else(|e| {
            warn!(%raw, error = %e, "{ADDR_ENV} is not a socket address; using the default");
            default_addr()
        }),
    }
}

// ---------------------------------------------------------------------------------------
// The shared state both sides read
// ---------------------------------------------------------------------------------------

/// A value re-read from disk on a tick, handed out as a snapshot.
///
/// A snapshot rather than a lock held across the request: a connection that started under one
/// route table finishes under it, and a reload never blocks a request in flight.
#[derive(Debug)]
struct Snapshot<T> {
    current: RwLock<Arc<T>>,
}

impl<T> Snapshot<T> {
    fn new(value: T) -> Self {
        Self {
            current: RwLock::new(Arc::new(value)),
        }
    }

    fn get(&self) -> Arc<T> {
        Arc::clone(&self.current.read().unwrap_or_else(PoisonError::into_inner))
    }

    fn set(&self, value: T) {
        *self.current.write().unwrap_or_else(PoisonError::into_inner) = Arc::new(value);
    }
}

/// This machine's own hive route table, reduced to the one question the node side asks of it:
/// *which local port serves this service label, for this request target?*
///
/// It is [`adi_hive`]'s own [`HiveRouter`], not a lookup of our own. A second implementation
/// would be a second set of rules to keep in step, and the first time they drifted a service
/// would resolve differently depending on whether you came in through the front door or the mesh.
#[derive(Debug)]
pub struct Routes {
    router: HiveRouter,
}

impl Default for Routes {
    /// An empty table: every label is [`HttpStatus::ServiceUnknown`]. This is what a node falls
    /// back to when its `hive.yaml` cannot be read — fail-closed, never "serve everything".
    fn default() -> Self {
        Self {
            router: HiveRouter::new(&[], None),
        }
    }
}

/// The front-door config this machine runs, or `None` when it has none.
///
/// Preference, not a merge: these are two descriptions of *one* front door, and a machine runs
/// whichever it has. Merging them would invent routes no front door serves.
fn front_door_config() -> Option<std::path::PathBuf> {
    front_door_config_in(
        &adi_config::Config::open(),
        &adi_hive::config::default_config_path(),
    )
}

/// The pure half of [`front_door_config`], so the preference is testable against a temp store
/// instead of the machine's real one.
fn front_door_config_in(
    store: &adi_config::Config,
    hand_managed: &std::path::Path,
) -> Option<std::path::PathBuf> {
    if hand_managed.is_file() {
        return Some(hand_managed.to_path_buf());
    }
    let generated = store
        .module(adi_config::FRONTDOOR_MODULE)
        .raw_path(adi_config::FRONTDOOR_CONFIG_FILE);
    generated.is_file().then_some(generated)
}

impl Routes {
    /// Build the table from an already-parsed hive.
    #[must_use]
    pub fn from_hive(hive: &Hive) -> Self {
        // No mesh gateway is passed on purpose: this table answers questions about *local*
        // services only. A `*.n.adi` host reaching it would mean a node forwarding a fleet name
        // back into the fleet, which is a loop, and the `None` makes that unrepresentable.
        Self {
            router: HiveRouter::new(&hive.resolve().routes, None),
        }
    }

    /// Load the config the machine's front door actually runs, and build the table.
    ///
    /// **Two configs exist and only one of them is present on a node.** The hand-managed
    /// `hive/hive.yaml` is the richer one — it imports every project and dashboard — and where it
    /// exists it is what the front door runs, so it wins. A freshly installed node has only the
    /// config `adi-core` *generates* (`dns/hive-frontdoor.yaml`); reading solely the canonical
    /// path there yields an empty route table, and the node then refuses every request with
    /// [`HttpStatus::ServiceUnknown`] — reachable, paired, authorized, and serving nothing.
    /// That failure is invisible on a developer machine, where the hand-managed file happens to
    /// exist, and total on the machine this feature is for.
    ///
    /// # Errors
    /// Propagates any read/parse error from [`Hive::load`]. A machine with *neither* config is
    /// not an error: it has no front door yet, so it serves nothing, and the gateway keeps
    /// running to say so.
    pub fn load() -> anyhow::Result<Self> {
        let Some(path) = front_door_config() else {
            debug!("no hive config on this machine; the gateway serves no local service");
            return Ok(Self::from_hive(&Hive::default()));
        };
        let mut hive = Hive::load(&path)
            .with_context(|| format!("reading the node's hive config at {}", path.display()))?;
        // The same step the front door runs before resolving. A service that declares no port —
        // which is *every* dashboard, since adi-hive leases theirs — has none to resolve until
        // this fills it in, and `resolve` then drops it as "no HTTP port". Skipping this is why
        // a node served its control panel over the mesh but refused every dashboard: the routes
        // were in the config, and silently discarded one step before the table.
        //
        // Reserving is idempotent and keyed identically (`<dashboard-id>/<service>`), so this
        // reads back the supervisor's existing lease rather than inventing a second port.
        let allocated = hive.allocate_missing_ports(&adi_ports_manager::Ports::new());
        if !allocated.is_empty() {
            debug!(
                ?allocated,
                "gateway: filled in leased ports for the route table"
            );
        }
        Ok(Self::from_hive(&hive))
    }

    /// The loopback address serving `service` for `target`, or `None` when this node serves no
    /// such service.
    ///
    /// `service` may be several labels (`app.nosh`), because a node's own hostnames are: the
    /// question asked of the table is always "who serves `<service>.adi`?", and the front door
    /// answers it the same way whether that host is two labels deep or four.
    ///
    /// `target` is the raw request target, so a service that claims a path prefix on another's
    /// host (a dashboard's `/api` backend) resolves the same way here as at
    /// the front door — otherwise "one origin per dashboard" would hold locally and quietly break
    /// over the mesh.
    #[must_use]
    pub fn resolve(&self, service: &str, target: &str) -> Option<SocketAddr> {
        match self
            .router
            .route(&format!("{service}.{LOCAL_ZONE}"), target)
        {
            Decision::Service(addr) => Some(addr),
            _ => None,
        }
    }

    /// The route a request for `service` at `target` lands on, in the hive's own words — what
    /// [`Self::resolve`] would connect to, plus what demand needs to name the route
    /// ([`Matched::route_key`]). `None` for a service this node does not serve.
    #[must_use]
    pub fn matched_service(&self, service: &str, target: &str) -> Option<Matched<'_>> {
        self.router
            .matched_service(&format!("{service}.{LOCAL_ZONE}"), target)
    }
}

/// One paired peer, as the node side needs it for a single connection: what we call it, and the
/// policy attached to it.
#[derive(Debug, Clone)]
pub struct Peer {
    /// What *this* machine calls the peer.
    pub petname: String,
    /// Its grants and credential.
    pub record: NodeRecord,
}

/// What the node side needs to know about this machine. A trait so the decision logic can be
/// exercised against a stub — a registry and a route table in memory — with no config on disk and
/// no endpoint bound.
pub trait NodeSide: Send + Sync + 'static {
    /// The paired peer holding this key, or `None` if it is a stranger.
    fn peer(&self, key: &EndpointId) -> Option<Peer>;

    /// Where `service` lives locally for this request target.
    fn resolve(&self, service: &str, target: &str) -> Option<SocketAddr>;

    /// The Basic-auth realm — this node's name, which is what a browser shows in its prompt.
    fn realm(&self) -> String;

    /// Record that `nickname` — a paired peer whose request just cleared both gates — was seen
    /// just now. Called once per admitted, authenticated request, with the same nickname
    /// [`auth::FLEET_NODE_HEADER`] carries onward, so "last seen" always means "as this node".
    ///
    /// Fire-and-forget by contract: an implementor must never let this delay or fail the request
    /// it was called for, which is why [`Gateway`]'s does the write off the runtime and only logs
    /// a failure rather than propagating one.
    fn record_seen(&self, nickname: &str);

    /// What a request for `service` at `target` means for the on-demand policy: stamps the
    /// activity that keeps a service running while somebody on the mesh is using it, and — when
    /// the phase the supervising hive last published says it is down — leaves a wake for it
    /// ([`adi_hive::demand::Demand::wanted`]). [`Wanted::No`] for a service this node does not
    /// serve, or one nobody supervises on demand.
    ///
    /// This is the node side's half of what `adi_hive::proxy::handle` does for a local request:
    /// the same single call both keeps a busy service up and starts a sleeping one, crossing the
    /// wake file when [`Wanted::Elsewhere`] names another hive as the supervisor.
    fn wanted(&self, service: &str, target: &str) -> Wanted;

    /// Ask outright for the service behind `route` to be started: a connect to it just refused,
    /// which outranks whatever phase was last published — the process another hive thinks it has
    /// is not answering. A no-op where nothing supervises `route` on demand.
    fn wake_now(&self, route: &str);
}

/// The node passwords *this* machine already holds, for the calling side to attach.
///
/// The gateway is the last point at which a request is this machine's rather than the node's, and
/// the only one that knows which node a `*.n.adi` host resolved to — so it is where a password the
/// machine already keeps can be spent, instead of a person being asked for it a second time in a
/// browser prompt. What is held and where is entirely the implementor's business: the control panel
/// answers from its encrypted store (`adi-app/src/viewer.rs`), and a gateway built without one — the
/// `mesh run` binary, the iOS viewer — behaves exactly as it did before, every node challenging.
///
/// `Debug` so [`Gateway`] keeps its derive. Implementations are *handles*, never the passwords
/// themselves, so nothing here prints a credential.
pub trait NodeCredentials: std::fmt::Debug + Send + Sync + 'static {
    /// The `Authorization` header value for `node`, or `None` when this machine holds nothing for
    /// it — in which case the node challenges and the browser asks, as it always did.
    fn authorization(&self, node: &str) -> Option<String>;
}

/// The gateway: both ends of `adi/mesh/http/1`, plus the state they share.
///
/// One object rather than two because the registry is the same file for both — the calling side
/// asks it "what key is `laptop-b`?" and the node side asks it "may this key have `nosh`?" — and
/// two independently reloaded copies of one file is a way for them to disagree.
#[derive(Debug)]
pub struct Gateway {
    /// This machine's key. It appears on the not-paired page because it is the thing the far
    /// side's operator has to authorize; a name grants nothing.
    local_key: EndpointId,
    /// The Basic-auth realm: this machine's own nickname ([`crate::node`]). A snapshot like the
    /// rest, so `mesh name` takes effect on the next tick — the alternative is a browser prompt
    /// that keeps naming the node by its old name until somebody restarts the mesh.
    realm: Snapshot<String>,
    registry: Snapshot<FleetRegistry>,
    routes: Snapshot<Routes>,
    pool: Pool<IrohDialer>,
    /// What this machine may authenticate *as* when it calls a node ([`NodeCredentials`]). `None`
    /// on a gateway nobody gave a store to, which is every gateway that is not the control panel's.
    credentials: Option<Arc<dyn NodeCredentials>>,
    /// This node's on-demand awareness: store-level files, exactly as a routes-only front door
    /// reads and writes them (`crates/adi-hive/src/shared.rs`). This process never registers a
    /// runner, so it is always the routing half of the pair — every answer comes from what
    /// another hive published, never from an in-process registry of its own.
    demand: Arc<Demand>,
}

impl Gateway {
    /// Build the gateway over an already-bound endpoint, loading the registry and route table.
    ///
    /// Neither load is fatal: a machine with no `fleet.toml` yet has no peers to reach and none to
    /// serve, and both empty defaults deny rather than allow.
    #[must_use]
    pub fn new(endpoint: Endpoint) -> Self {
        let local_key = endpoint.id();
        let registry = FleetRegistry::load().unwrap_or_else(|e| {
            warn!(error = %e, "gateway: could not read the fleet registry; no node is reachable");
            FleetRegistry::default()
        });
        let routes = Routes::load().unwrap_or_else(|e| {
            debug!(error = %e, "gateway: no local hive route table; this node serves nothing over the mesh");
            Routes::default()
        });
        Self {
            local_key,
            realm: Snapshot::new(crate::node::nickname()),
            registry: Snapshot::new(registry),
            routes: Snapshot::new(routes),
            pool: Pool::new(IrohDialer { endpoint }),
            credentials: None,
            demand: Arc::new(Demand::new(
                Some(adi_hive::shared::state_path()),
                Some(adi_hive::shared::wake_path()),
            )),
        }
    }

    /// Spend the node passwords in `credentials` on the way out, so a browser here is not asked for
    /// one this machine already holds. See [`NodeCredentials`] and [`Self::prefill_auth`].
    #[must_use]
    pub fn with_credentials(mut self, credentials: Arc<dyn NodeCredentials>) -> Self {
        self.credentials = Some(credentials);
        self
    }

    /// This gateway's answer to [`prefill_auth`]. Blocking: the store behind it is a file.
    fn prefill_auth(&self, node: &str, head: Vec<u8>) -> Vec<u8> {
        prefill_auth(self.credentials.as_ref(), node, head)
    }

    /// Re-read the registry and the route table. Blocking file I/O — call it off the runtime.
    ///
    /// A failed load keeps the previous snapshot: a half-written `fleet.toml` must not silently
    /// unpair every node.
    pub fn refresh(&self) {
        match FleetRegistry::load() {
            Ok(registry) => self.registry.set(registry),
            Err(e) => warn!(error = %e, "gateway: keeping the previous fleet registry"),
        }
        match Routes::load() {
            Ok(routes) => self.routes.set(routes),
            Err(e) => debug!(error = %e, "gateway: keeping the previous route table"),
        }
        self.realm.set(crate::node::nickname());
    }

    /// This machine's key, as shown on the error pages.
    #[must_use]
    pub fn local_key(&self) -> EndpointId {
        self.local_key
    }

    /// This gateway's on-demand registry, so `crate::daemon` can drive its bridge task — the
    /// same tick a routes-only front door runs, so a phase the supervising hive just published,
    /// or a wake left behind for it, reaches this process within
    /// [`adi_hive::demand::bridge`]'s tick.
    #[must_use]
    pub fn demand(&self) -> Arc<Demand> {
        Arc::clone(&self.demand)
    }

    /// [`Pool::retire_relayed`] on the calling side's pool, for the daemon's network-change follower (`roam.rs`) to drive.
    pub fn retire_relayed(&self, dialled_before: Instant) -> usize {
        self.pool.retire_relayed(dialled_before)
    }

    /// [`Pool::retire_all`] on the calling side's pool, for wake recovery (`roam.rs`) to drive.
    pub fn retire_all(&self) -> usize {
        self.pool.retire_all()
    }

    /// [`Pool::clear_backoff`] on the calling side's pool, for the daemon's network-change follower (`roam.rs`) to drive.
    pub fn clear_backoff(&self) {
        self.pool.clear_backoff();
    }
}

impl NodeSide for Gateway {
    fn peer(&self, key: &EndpointId) -> Option<Peer> {
        self.registry
            .get()
            .by_key(key)
            .map(|(petname, record)| Peer {
                petname: petname.to_string(),
                record: record.clone(),
            })
    }

    fn resolve(&self, service: &str, target: &str) -> Option<SocketAddr> {
        self.routes.get().resolve(service, target)
    }

    /// The realm a node challenges with: its own nickname, which is the same string it offered
    /// at pairing ([`crate::node::nickname`]).
    ///
    /// It used to be `$ADI_NODE_NAME` or, failing that, `adi node <short key>`. A short key is
    /// honest but it is not what the operator agreed at pairing, so the browser prompt named
    /// something they could not match against their fleet list. Now one accessor answers both
    /// questions, and a realm that disagreed with the offered nickname is unrepresentable.
    fn realm(&self) -> String {
        self.realm.get().as_ref().clone()
    }

    /// Off the runtime, same as every other blocking write this type does: [`activity::record_seen`]
    /// is a SQLite write, and the caller is a request already on its way to a service. Not awaited —
    /// the request must not wait on bookkeeping that exists for a page nobody is looking at yet.
    fn record_seen(&self, nickname: &str) {
        let nickname = nickname.to_string();
        tokio::task::spawn_blocking(move || activity::record_seen(&nickname));
    }

    fn wanted(&self, service: &str, target: &str) -> Wanted {
        self.routes
            .get()
            .matched_service(service, target)
            .map_or(Wanted::No, |matched| {
                self.demand.wanted(matched.service, &matched.route_key())
            })
    }

    fn wake_now(&self, route: &str) {
        self.demand.wake_now(route);
    }
}

/// Re-read the gateway's on-disk state every [`RELOAD_INTERVAL`] until shutdown, so pairing a
/// node or adding a service takes effect without restarting the mesh.
pub async fn reload(gateway: Arc<Gateway>, mut shutdown: watch::Receiver<bool>) {
    loop {
        tokio::select! {
            _ = shutdown.changed() => return,
            () = tokio::time::sleep(RELOAD_INTERVAL) => {
                let gateway = Arc::clone(&gateway);
                // Off the runtime: both loads are file reads, and the hive one expands import
                // globs, which is a directory walk.
                let _ = tokio::task::spawn_blocking(move || gateway.refresh()).await;
            }
        }
    }
}

// ---------------------------------------------------------------------------------------
// C6 — the node side
// ---------------------------------------------------------------------------------------

/// Serve one peer's connection: a task per bi-stream, for as long as the peer keeps it open.
///
/// A connection is a *peer*, not a request — that is the whole point of pooling it — so this
/// loops instead of handling one stream and closing. It ends when the peer (or the endpoint)
/// closes the connection.
pub async fn serve_peer<N: NodeSide>(conn: Connection, node: Arc<N>) {
    let peer = conn.remote_id();
    debug!(%peer, "gateway: peer connection open");
    loop {
        match conn.accept_bi().await {
            Ok((send, recv)) => {
                let node = Arc::clone(&node);
                tokio::spawn(async move {
                    if let Err(e) = serve_stream(peer, node, send, recv).await {
                        debug!(%peer, error = %e, "gateway: peer stream ended with error");
                    }
                });
            }
            Err(e) => {
                debug!(%peer, error = %e, "gateway: peer connection closed");
                return;
            }
        }
    }
}

/// One bi-stream: one request from a peer, or one WebSocket.
async fn serve_stream<N: NodeSide>(
    peer: EndpointId,
    node: Arc<N>,
    mut send: SendStream,
    mut recv: RecvStream,
) -> anyhow::Result<()> {
    let Some(admitted) = negotiate(peer, node.as_ref(), &mut send, &mut recv).await? else {
        // Already answered — a status byte, or a `401` on an accepted stream. Finishing the
        // stream is enough: the connection is shared and stays up, so the peer reliably reads
        // what we wrote without us lingering on it the way a per-tunnel connection must.
        let _ = send.finish();
        return Ok(());
    };
    admitted.carry(send, recv).await;
    Ok(())
}

/// The node side up to the point where bytes flow: read the frame, authorize, resolve, connect,
/// answer the status, gate on Basic auth, and hand over the head with the sender's identity in it.
///
/// Returns the connected local service with the request head already written to it, or `None`
/// when it has answered the caller itself (a refusal status, a `401`, or a [`HeadProblem`]).
///
/// # Errors
/// Any stream I/O error; a malformed request frame.
async fn negotiate<N, W, R>(
    peer: EndpointId,
    node: &N,
    send: &mut W,
    recv: &mut R,
) -> anyhow::Result<Option<Admitted>>
where
    N: NodeSide + ?Sized,
    W: AsyncWrite + Unpin,
    R: AsyncRead + Unpin,
{
    let service = protocol::read_http_request(recv).await?;
    let (peer_record, addr) = match admit(node, &peer, &service) {
        Ok(admitted) => admitted,
        Err(status) => {
            debug!(%peer, %service, reason = status.reason(), "gateway: refusing peer request");
            protocol::write_http_status(send, status).await?;
            return Ok(None);
        }
    };

    // Every request asks demand about the route it just landed on — the fallback route, since the
    // real target is not known until the head arrives below. That single ask both stamps the
    // activity that keeps a running service alive over the mesh and, when the phase the
    // supervising hive last published says it is down, leaves a wake for it
    // (`adi_hive::demand::Demand::wanted`) — exactly what `adi_hive::proxy::handle` does for a
    // local request.
    let wanted = node.wanted(&service, "/");
    // `None` means "on demand, and still not up after the start window" — answered with the
    // holding page below, once the auth gate has run. Otherwise connect before answering at all,
    // so `UpstreamUnavailable` keeps meaning what the table says it means: a service nobody
    // supervises on demand is configured but nothing is listening.
    let upstream = match connect_for(&wanted, addr).await {
        Ok(upstream) => Some(upstream),
        Err(_) if wanted.is_on_demand() => {
            wake_if_elsewhere(node, &wanted);
            info!(%peer, %service, %addr, "gateway: on-demand service is still starting; holding the page");
            None
        }
        Err(e) => {
            warn!(%peer, %service, %addr, error = %e, "gateway: local service not listening");
            protocol::write_http_status(send, HttpStatus::UpstreamUnavailable).await?;
            return Ok(None);
        }
    };
    protocol::write_http_status(send, HttpStatus::Ok).await?;

    let head = read_head(recv).await?;
    // Before the credentials are looked for: they may be in the part that was never read, and a
    // `401` would then prompt for a password that had been sent.
    if let Some(problem) = HeadProblem::of(&head) {
        debug!(peer = %peer_record.petname, %service, ?problem, "gateway: request head refused");
        refuse_head(send, problem).await?;
        return Ok(None);
    }
    let verified = authenticated(&head, &peer_record);
    if !verified.any() {
        debug!(peer = %peer_record.petname, %service, "gateway: 401 — no usable credentials");
        // A `401` is an ordinary HTTP response on an `Ok` stream: the
        // transport worked, the human did not authenticate. Checked before the holding page
        // below too — an unauthenticated peer learns nothing about whether a service is up,
        // starting, or asleep.
        send.write_all(auth::unauthorized_response(&node.realm()).as_bytes())
            .await?;
        send.flush().await?;
        return Ok(None);
    }
    // Past both gates: admitted (`admit`) and now authenticated. This is the identity that rides
    // onward in `X-Adi-Fleet-Node`, so "last seen" means exactly what that header claims. It is
    // recorded whether or not the service below turns out to be up — the visit happened, and
    // presence is about the peer, not about whether their request could be served this instant.
    node.record_seen(&peer_record.record.nickname);

    let Some(mut upstream) = upstream else {
        // On demand, and still nothing to splice to after the start window: the visitor gets the
        // holding page `adi-hive` shows for exactly this over the front door — no wire status for
        // it, an ordinary HTTP response on the `Ok` stream already written.
        let host = header_value(&head, "host").unwrap_or_default();
        respond_starting(send, &host).await?;
        return Ok(None);
    };

    // Re-resolve against the real target now that we have it: the first resolution used the
    // host's fallback route, which is the wrong upstream for a service claiming a path prefix.
    if let Some(target) = request_target(&head)
        && let Some(better) = node.resolve(&service, &target)
        && better != addr
    {
        // Asked again, against the route the real target actually lands on — this is what keeps
        // a dashboard's `/api` backend alive over the mesh, not only the frontend that owns the
        // host and was asked above.
        let wanted = node.wanted(&service, &target);
        match connect_for(&wanted, better).await {
            Ok(reconnected) => upstream = reconnected,
            Err(_) if wanted.is_on_demand() => {
                wake_if_elsewhere(node, &wanted);
                info!(%service, %better, "gateway: on-demand backend still starting; holding the page");
                let host = header_value(&head, "host").unwrap_or_default();
                respond_starting(send, &host).await?;
                return Ok(None);
            }
            Err(e) => {
                warn!(%service, %better, error = %e, "gateway: path-routed upstream not listening");
                send.write_all(BAD_GATEWAY.as_bytes()).await?;
                send.flush().await?;
                return Ok(None);
            }
        }
    }

    // Only this request may cross on this stream: the upstream above was chosen for it, and the
    // identity below goes into its head and no other ([`crate::exchange`]). So its end has to be
    // beyond doubt, and it is told to be the last on its connection.
    let Some(body) = Body::of(&head) else {
        debug!(peer = %peer_record.petname, %service, "gateway: request with no certain end refused");
        refuse_head(send, HeadProblem::Unframed).await?;
        return Ok(None);
    };
    let upgrade = opens_websocket(&head);
    let head = if upgrade {
        // Not the peer's own: a proxy drops every header named in it (RFC 9110 §7.6.1), and with
        // the identity among them the application behind that proxy would hear from nobody.
        let head = auth::strip_header(&head, CONNECTION_LOWER);
        with_header(&head, "Connection", "Upgrade").unwrap_or(head)
    } else {
        // Any other offer to switch comes out, and the service answers as if it had never been
        // made.
        force_connection_close(&auth::strip_header(&head, UPGRADE_LOWER))
    };

    // The credential has done its job at the gate. The service behind this node has no business
    // seeing this machine's password — in *either* header it can arrive in.
    //
    // `Authorization` is stripped only when it was the header that verified, because that is the
    // one case where its contents are known to be a mesh credential rather than the fronted app's
    // own. A `Bearer` token never verifies, so it never takes this branch and always reaches the
    // service; a password typed at the browser's prompt does verify, and is this machine's mesh
    // password however it got here. The branch is on the *result* of the gate, after it, so it
    // costs the constant-time property of [`authenticated`] nothing.
    let head = auth::strip_header(&head, auth::MESH_AUTH_HEADER_LOWER);
    let head = if verified.authorization {
        auth::strip_header(&head, AUTHORIZATION_LOWER)
    } else {
        head
    };

    // The sender's identity, attached now that the request has cleared both gates: it is a
    // paired node ([`admit`]) presenting a credential that peer holds ([`authenticated`]).
    let Some(mut head) = with_identity(&head, &peer_record) else {
        warn!(
            petname = ?peer_record.petname,
            nickname = ?peer_record.record.nickname,
            user = ?peer_record.record.auth.user,
            %service,
            "gateway: refusing a request the sender's identity could not be attached to"
        );
        refuse_head(send, HeadProblem::Unattributable).await?;
        return Ok(None);
    };

    let early = head.split_off(head_end(&head).map_or(head.len(), |end| end + 4));
    upstream.write_all(&head).await?;
    Ok(Some(Admitted {
        upstream,
        body,
        early,
        upgrade,
    }))
}

/// May this peer have this service, and where does it live?
///
/// The order is the policy: an unknown peer and an unauthorized one are the same answer, and
/// both are given *before* the route table is consulted, so nobody can enumerate a node's
/// services by watching `ServiceUnknown` and `NotAuthorized` differ.
///
/// # Errors
/// The [`HttpStatus`] to send back.
fn admit<N: NodeSide + ?Sized>(
    node: &N,
    peer: &EndpointId,
    service: &str,
) -> Result<(Peer, SocketAddr), HttpStatus> {
    // Default-deny, both times: an unpaired key has no record, and a record with no matching
    // grant allows nothing. There is no "empty means everyone" path here.
    let peer = node.peer(peer).ok_or(HttpStatus::NotAuthorized)?;
    if !peer.record.allows(Target::Http(service)) {
        return Err(HttpStatus::NotAuthorized);
    }
    let addr = node
        .resolve(service, "/")
        .ok_or(HttpStatus::ServiceUnknown)?;
    Ok((peer, addr))
}

/// `Authorization`, lowercased, for [`auth::strip_header`] — which matches by the same rules
/// [`auth::parse_basic_credentials`] reads by, so a header it would have read is one it removes.
const AUTHORIZATION_LOWER: &[u8] = b"authorization";

/// `Upgrade`, lowercased, for [`auth::strip_header`].
const UPGRADE_LOWER: &[u8] = b"upgrade";

/// `Connection`, lowercased, for [`auth::strip_header`].
const CONNECTION_LOWER: &[u8] = b"connection";

/// Which of the two headers carried credentials that verify against the peer's stored one.
///
/// Two answers rather than one because the strip that follows needs the discriminator: a
/// credential that verified is this machine's mesh password wherever it arrived, and must not
/// reach the service — while an `Authorization` that did *not* verify belongs to the fronted app
/// and must arrive untouched.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct Verified {
    /// [`auth::MESH_AUTH_HEADER`] verified.
    mesh: bool,
    /// `Authorization` verified — so it holds a mesh credential, not an app's own token.
    authorization: bool,
}

impl Verified {
    /// Whether anything verified at all, which is what the gate turns on.
    fn any(self) -> bool {
        self.mesh | self.authorization
    }
}

/// Does this request head carry credentials that verify against the peer's stored one?
///
/// Nothing about the request is inspected but the credentials — not the method, not the path, not
/// `Upgrade` — so a WebSocket handshake is gated by *not* adding an exception.
/// Default-deny: a peer with no password configured authenticates nobody.
fn authenticated(head: &[u8], peer: &Peer) -> Verified {
    let verify = |candidate: Option<(String, String)>| {
        candidate.is_some_and(|(user, password)| peer.record.verify_password(&user, &password))
    };
    // Both headers are tried, not the first one that parses. [`auth::MESH_AUTH_HEADER`] carries
    // the caller machine's stored password and `Authorization` whatever a person typed at the
    // browser's prompt — and it is precisely when the stored one has gone *stale* that the typed
    // one is the only way in. Falling through only on a missing header would leave a stale store
    // re-prompting forever, since the front door keeps attaching it.
    //
    // Both are evaluated, and neither decides whether the other runs, for the reason
    // `verify_password` is constant-time: a caller must not learn from the timing which of the two
    // it was that matched. Two statements rather than a `||`, which would short-circuit.
    let mesh = verify(auth::parse_basic_credentials_in(
        head,
        auth::MESH_AUTH_HEADER_LOWER,
    ));
    let authorization = verify(auth::parse_basic_credentials(head));
    Verified {
        mesh,
        authorization,
    }
}

/// The head carrying who sent it, as this node has the peer filed — or `None` when it cannot be
/// made to, and then the request must not be forwarded: `adi-app` reads a request without these
/// headers as this machine's own, and answers it as the local superuser.
///
/// Any value the peer sent under these names is stripped first — the service must never be able to
/// mistake a caller's own header for one the gateway vouches for.
fn with_identity(head: &[u8], peer: &Peer) -> Option<Vec<u8>> {
    let head = auth::strip_header(head, auth::FLEET_NODE_HEADER_LOWER);
    let head = auth::strip_header(&head, auth::FLEET_USER_HEADER_LOWER);
    let head = auth::strip_header(&head, auth::FLEET_PETNAME_HEADER_LOWER);
    // `with_header` inserts right after the request line each time, so the *last* call lands
    // *first* on the wire — insert in reverse of the order they should appear: Node, User,
    // Petname.
    let head = with_header(&head, auth::FLEET_PETNAME_HEADER, &peer.petname)?;
    let head = with_header(&head, auth::FLEET_USER_HEADER, &peer.record.auth.user)?;
    with_header(&head, auth::FLEET_NODE_HEADER, &peer.record.nickname)
}

/// The plain `502` a node sends when a path-routed upstream turns out to be dead *after* the
/// stream was accepted. HTTP-level, because by then the transport has already said `Ok`.
const BAD_GATEWAY: &str = "HTTP/1.1 502 Bad Gateway\r\n\
     Content-Type: text/plain; charset=utf-8\r\n\
     Content-Length: 40\r\n\
     Connection: close\r\n\
     \r\n\
     502 Bad Gateway: the service is not up.\n";

/// Connect to `addr`, waiting out [`START_WINDOW`] when `wanted` says the service is on demand —
/// nothing a service that is already up ever waits for, since the first attempt always wins.
///
/// # Errors
/// The last connect error, once the window (if any) has run out.
async fn connect_for(wanted: &Wanted, addr: SocketAddr) -> std::io::Result<TcpStream> {
    if wanted.is_on_demand() {
        connect_within(addr, START_WINDOW).await
    } else {
        TcpStream::connect(addr).await
    }
}

/// Ask for a start when `wanted` names another hive as the route's supervisor: a connect just
/// refused, which outranks whatever phase that hive last published. A no-op for [`Wanted::Here`]
/// (nothing to ask — this hive's own touch already started it) and [`Wanted::No`].
fn wake_if_elsewhere<N: NodeSide + ?Sized>(node: &N, wanted: &Wanted) {
    if let Wanted::Elsewhere(route) = wanted {
        node.wake_now(route);
    }
}

/// Serve the holding page in place of a refusal: an on-demand service has not come up within
/// [`START_WINDOW`]. HTTP-level, exactly like the `401` above it — the transport already said
/// [`HttpStatus::Ok`], so this is an ordinary response on that stream and
/// no wire status is added for it: a viewer's node splices raw bytes and needs no update at all
/// to render it.
///
/// Reuses [`adi_hive::notfound::starting`] verbatim rather than a second page, so a sleeping
/// service reads the same whether it was opened locally or over the mesh.
///
/// # Errors
/// Any write error on the stream.
async fn respond_starting<W: AsyncWrite + Unpin>(send: &mut W, host: &str) -> anyhow::Result<()> {
    let body = adi_hive::notfound::starting(host);
    let response = format!(
        "HTTP/1.1 503 Service Unavailable\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {len}\r\n\
         Retry-After: {retry}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\
         \r\n\
         {body}",
        len = body.len(),
        retry = adi_hive::notfound::STARTING_REFRESH_SECS,
    );
    send.write_all(response.as_bytes()).await?;
    send.flush().await?;
    Ok(())
}

// ---------------------------------------------------------------------------------------
// C5 — the calling side
// ---------------------------------------------------------------------------------------

/// Bind the gateway's loopback listener.
///
/// # Errors
/// Any bind error — most often the port already being in use.
pub async fn bind(addr: SocketAddr) -> std::io::Result<TcpListener> {
    TcpListener::bind(addr).await
}

/// Bind the calling side and serve it until shutdown — retrying the bind for as long as it fails.
///
/// The gateway's port is fixed per install, so it is only ever free to *one* process, and losing
/// it once used to mean losing the whole fleet until the next restart: the front door kept
/// forwarding `*.n.adi` to whoever did hold it. Two holders are common enough to design for —
/// this install's previous process during a restart, and a second install on the same machine
/// whose gateway predates per-flavour ports and so binds this one's (an `ADI Dev.app` older than
/// the flavour field did exactly that on every reboot it won the race). Either way the cure is the
/// holder leaving, and this takes the port the moment it does.
///
/// What the holder answers in the meantime is not ours to change: an older install's gateway is
/// paired with nobody, so every node reads as "not paired" until this one binds.
pub async fn listen(addr: SocketAddr, gateway: Arc<Gateway>, mut shutdown: watch::Receiver<bool>) {
    let Some(listener) = bind_retrying(addr, BIND_RETRY_FIRST, BIND_RETRY_MAX, &mut shutdown).await
    else {
        return;
    };
    serve(listener, gateway, shutdown).await;
}

/// [`bind`] until it succeeds, pausing `first`, doubling up to `max`, between attempts. `None`
/// when shutdown is signalled first. Split from [`listen`] so the retry is testable without an
/// endpoint behind it.
async fn bind_retrying(
    addr: SocketAddr,
    first: Duration,
    max: Duration,
    shutdown: &mut watch::Receiver<bool>,
) -> Option<TcpListener> {
    let mut delay = first;
    let mut failures: u32 = 0;
    loop {
        if *shutdown.borrow() {
            return None;
        }
        match bind(addr).await {
            Ok(listener) => {
                if failures == 0 {
                    info!(%addr, "mesh gateway listening for *.n.adi");
                } else {
                    info!(%addr, failures, "mesh gateway bound after the port came free; *.n.adi is reachable again");
                }
                return Some(listener);
            }
            Err(e) => {
                failures = failures.saturating_add(1);
                if failures == 1 {
                    warn!(
                        %addr,
                        error = %e,
                        hint = %bind_hint(addr, &e),
                        "mesh gateway could not bind; no node is reachable from here until it does — retrying"
                    );
                } else if failures % BIND_RETRY_WARN_EVERY == 0 {
                    warn!(%addr, error = %e, failures, "mesh gateway still cannot bind; still retrying");
                } else {
                    debug!(%addr, error = %e, failures, "mesh gateway bind retry failed");
                }
            }
        }
        tokio::select! {
            changed = shutdown.changed() => {
                // A dropped sender is a shutdown too: nobody is left to say otherwise.
                if changed.is_err() || *shutdown.borrow() {
                    return None;
                }
            }
            () = tokio::time::sleep(delay) => {}
        }
        delay = (delay * 2).min(max);
    }
}

/// What to tell the operator about a failed gateway bind, beyond the OS error itself.
fn bind_hint(addr: SocketAddr, e: &std::io::Error) -> String {
    if e.kind() == std::io::ErrorKind::AddrInUse {
        format!(
            "another process holds {addr} and the front door is forwarding *.n.adi to it — \
             `lsof -nP -iTCP:{port} -sTCP:LISTEN` names it; a second ADI install built before \
             per-flavour gateway ports is the usual one (rebuild it, or stop its mesh)",
            port = addr.port()
        )
    } else {
        format!("binding {addr} failed for a reason other than the port being taken")
    }
}

/// Accept loop for the calling side: a task per connection until shutdown.
pub async fn serve(
    listener: TcpListener,
    gateway: Arc<Gateway>,
    mut shutdown: watch::Receiver<bool>,
) {
    loop {
        tokio::select! {
            _ = shutdown.changed() => {
                info!("gateway: stopping");
                return;
            }
            accepted = listener.accept() => match accepted {
                Ok((tcp, client)) => {
                    let gateway = Arc::clone(&gateway);
                    tokio::spawn(async move {
                        if let Err(e) = handle_client(tcp, &gateway).await {
                            debug!(%client, error = %e, "gateway: client connection ended with error");
                        }
                    });
                }
                Err(e) => {
                    warn!(error = %e, "gateway: accept failed");
                    tokio::time::sleep(ACCEPT_ERROR_BACKOFF).await;
                }
            }
        }
    }
}

/// One browser connection: name → peer → bi-stream → bytes.
///
/// The `Arc` rather than a plain reference is for the credential lookup, which is file I/O and so
/// runs on the blocking pool with a handle of its own.
async fn handle_client(mut tcp: TcpStream, gateway: &Arc<Gateway>) -> anyhow::Result<()> {
    let head = read_head(&mut tcp).await?;
    if head.is_empty() {
        return Ok(()); // The client hung up before sending anything.
    }
    // The node would refuse it too, and an older one might pass it on to its service.
    if let Some(problem) = HeadProblem::of(&head) {
        debug!(?problem, "gateway: request head refused");
        refuse_head(&mut tcp, problem).await?;
        let _ = tcp.shutdown().await;
        return Ok(());
    }
    let Some(host) = header_value(&head, "host") else {
        return Ok(respond(&mut tcp, 400, "Bad Request", &bad_request_page("")).await?);
    };
    let Some((service, node)) = protocol::parse_fleet_host(&host) else {
        // The front door only sends `*.n.adi` here, so this is a misconfiguration (or somebody
        // talking to the gateway directly) rather than a routing decision to make.
        return Ok(respond(&mut tcp, 400, "Bad Request", &bad_request_page(&host)).await?);
    };

    let Some(key) = gateway.registry.get().key_of(&node) else {
        info!(%host, %node, "gateway: no such node in the fleet registry");
        let page = not_paired_page(&host, &node, &gateway.local_key.to_string());
        return Ok(respond(&mut tcp, 502, "Bad Gateway", &page).await?);
    };

    // Off the runtime: reading a held credential is a file read and a decrypt on the control
    // panel's store, and this runs on the connection's own task. Done before the dial/retry loop
    // so a stale-connection retry does not re-read credentials.
    let head = {
        let gateway = Arc::clone(gateway);
        let node = node.clone();
        tokio::task::spawn_blocking(move || gateway.prefill_auth(&node, head)).await?
    };

    // At most one transparent retry when a *reused* pooled connection turns out to be half-open
    // (e.g. after sleep, NAT rebinding, or a remote restart). Because the HTTP request itself is
    // not written until after `HttpStatus::Ok`, retrying before that point is safe for every HTTP
    // method, including non-idempotent POSTs.
    for attempt in 0..2 {
        let (conn, reused) = match gateway.pool.acquire(key).await {
            Ok(acquired) => acquired,
            Err(e) => {
                // `{e}` alone is the line the pool puts over the dialer's error.
                let detail = format!("{e:#}");
                warn!(%host, %node, error = %detail, "gateway: cannot reach the node");
                let page = unreachable_page(&host, &node, &key.to_string(), &detail);
                return Ok(respond(&mut tcp, 502, "Bad Gateway", &page).await?);
            }
        };
        let can_retry = attempt == 0 && reused;

        let (mut send, mut recv) = match conn.open_bi().await {
            Ok(streams) => streams,
            Err(e) => {
                if can_retry {
                    debug!(%host, %node, error = %e, "gateway: reused connection failed to open stream; re-dialling");
                    gateway.pool.evict_if_same(key, &conn).await;
                    continue;
                }
                warn!(%host, %node, error = %e, "gateway: could not open a stream to the node");
                let page = unreachable_page(&host, &node, &key.to_string(), &e.to_string());
                return Ok(respond(&mut tcp, 502, "Bad Gateway", &page).await?);
            }
        };

        if let Err(e) = protocol::write_http_request(&mut send, &service).await {
            if can_retry {
                debug!(%host, %node, %service, error = %e, "gateway: reused connection failed writing request frame; re-dialling");
                gateway.pool.evict_if_same(key, &conn).await;
                continue;
            }
            return Err(e.into());
        }

        let status = if can_retry {
            match tokio::time::timeout(REUSED_STATUS_TIMEOUT, protocol::read_http_status(&mut recv))
                .await
            {
                Ok(Ok(status)) => status,
                Ok(Err(e)) => {
                    info!(
                        %host, %node, %service, error = %e,
                        "gateway: stale pooled connection dropped before reply; evicting and re-dialling"
                    );
                    gateway.pool.evict_if_same(key, &conn).await;
                    continue;
                }
                Err(_) => {
                    info!(
                        %host, %node, %service,
                        timeout_ms = REUSED_STATUS_TIMEOUT.as_millis(),
                        "gateway: stale pooled connection timed out before reply; evicting and re-dialling"
                    );
                    gateway.pool.evict_if_same(key, &conn).await;
                    continue;
                }
            }
        } else {
            match protocol::read_http_status(&mut recv).await {
                Ok(status) => status,
                Err(e) => {
                    // The node hung up on the frame instead of answering it. The one way that
                    // happens to a well-formed request is a node too old for the name: a service
                    // of more than one label was not legal on the wire until this version, and
                    // such a peer closes the stream rather than replying. Without this the browser
                    // gets an empty response and nothing to act on.
                    warn!(%host, %node, %service, error = %e, "gateway: the node did not answer the frame");
                    let page = unanswered_page(&host, &node, &service, &e.to_string());
                    return Ok(respond(&mut tcp, 502, "Bad Gateway", &page).await?);
                }
            }
        };

        return match status {
            HttpStatus::Ok => {
                // The head verbatim otherwise, `Host` and target untouched — see the module docs.
                send.write_all(&head).await?;
                debug!(%host, %node, %service, "gateway: proxying");
                tunnel::splice(tcp, send, recv).await;
                Ok(())
            }
            refused => {
                info!(%host, %node, %service, reason = refused.reason(), "gateway: node refused");
                let page = refused_page(&host, &node, &key.to_string(), refused.reason());
                Ok(respond(&mut tcp, 502, "Bad Gateway", &page).await?)
            }
        };
    }

    unreachable!("attempt loop either returns or retries once on a fresh connection")
}

// ---------------------------------------------------------------------------------------
// The connection pool
// ---------------------------------------------------------------------------------------

/// How a peer is reached. The seam that keeps the [`Pool`]'s interesting behaviour — one dial for
/// N concurrent callers, re-dial after a close, back off after a failure — testable without a
/// network, a relay, or a second endpoint.
pub trait Dialer: Send + Sync + 'static {
    /// The connection this dialer produces.
    type Conn: Send + Sync + 'static;

    /// Dial `peer`.
    ///
    /// # Errors
    /// Whatever the transport reports; the pool turns a failure into backoff, not a retry loop.
    fn dial(
        &self,
        peer: EndpointId,
    ) -> impl std::future::Future<Output = anyhow::Result<Self::Conn>> + Send;

    /// Is a pooled connection still worth handing out?
    fn is_usable(&self, conn: &Self::Conn) -> bool;

    /// Is this connection riding the relay with no direct path at all? What
    /// [`Pool::retire_relayed`] asks before it lets a connection go — see the daemon's network-change follower (`roam.rs`).
    fn is_relay_only(&self, conn: &Self::Conn) -> bool;
}

/// The production dialer: an iroh connection on the gateway ALPN.
#[derive(Debug)]
pub struct IrohDialer {
    endpoint: Endpoint,
}

impl IrohDialer {
    /// Dial peers over `endpoint`.
    ///
    /// [`Gateway`] builds one for itself, but the pool is also useful on its own — a viewer that
    /// has no local route table to serve (the iOS app) wants the dialling and backoff behaviour
    /// without the node side that owns it here.
    #[must_use]
    pub fn new(endpoint: Endpoint) -> Self {
        Self { endpoint }
    }
}

impl Dialer for IrohDialer {
    type Conn = Connection;

    async fn dial(&self, peer: EndpointId) -> anyhow::Result<Connection> {
        // By key alone: discovery resolves it to current addresses, and the key is the identity
        // of record — a stale address list would be a second source of truth.
        Ok(self.endpoint.connect(peer, protocol::HTTP_ALPN).await?)
    }

    fn is_usable(&self, conn: &Connection) -> bool {
        conn.close_reason().is_none()
    }

    fn is_relay_only(&self, conn: &Connection) -> bool {
        relay_only(conn.paths().iter().map(|path| path.is_ip()))
    }
}

/// Given whether each open path of a connection is direct, is the connection relay-only?
///
/// A connection with **no** open path is not relay-only: it is closing or not yet established,
/// and [`Dialer::is_usable`] is the question that settles it. Retiring it here as well would only
/// double-count it.
fn relay_only(paths_are_direct: impl IntoIterator<Item = bool>) -> bool {
    let mut any = false;
    for direct in paths_are_direct {
        if direct {
            return false;
        }
        any = true;
    }
    any
}

/// How long to wait for the remote node's control-frame reply on a **reused** pooled connection
/// before treating it as half-open, evicting it, and re-dialling once.
const REUSED_STATUS_TIMEOUT: Duration = Duration::from_secs(4);

/// Wall-clock vs monotonic-clock jump threshold that signals the machine slept.
/// On macOS (`CLOCK_UPTIME_RAW`) and Linux (`CLOCK_MONOTONIC`), monotonic time pauses during
/// system sleep while `SystemTime` keeps advancing.
pub(crate) const WAKE_JUMP_THRESHOLD: Duration = Duration::from_secs(10);

/// Detects OS sleep/wake by comparing elapsed wall-clock time against elapsed monotonic time.
#[derive(Debug)]
pub(crate) struct WakeDetector {
    last: SyncMutex<(StdInstant, SystemTime)>,
}

impl WakeDetector {
    pub(crate) fn new() -> Self {
        Self {
            last: SyncMutex::new((StdInstant::now(), SystemTime::now())),
        }
    }

    /// Update the reference clocks and return the excess wall-clock jump if it looks like a wake.
    pub(crate) fn check(&self) -> Option<Duration> {
        let now_mono = StdInstant::now();
        let now_wall = SystemTime::now();
        let mut last = self.last.lock().unwrap_or_else(PoisonError::into_inner);
        let (prev_mono, prev_wall) = *last;
        *last = (now_mono, now_wall);
        wake_jump(
            prev_mono,
            prev_wall,
            now_mono,
            now_wall,
            WAKE_JUMP_THRESHOLD,
        )
    }
}

/// Pure clock-jump calculation for [`WakeDetector`].
pub(crate) fn wake_jump(
    prev_mono: StdInstant,
    prev_wall: SystemTime,
    now_mono: StdInstant,
    now_wall: SystemTime,
    threshold: Duration,
) -> Option<Duration> {
    let mono_elapsed = now_mono.saturating_duration_since(prev_mono);
    let wall_elapsed = now_wall.duration_since(prev_wall).ok()?;
    let jump = wall_elapsed.saturating_sub(mono_elapsed);
    (jump >= threshold).then_some(jump)
}

/// Base delay after a peer's first failed dial.
const BACKOFF_BASE: Duration = Duration::from_millis(500);

/// Ceiling on the backoff, so a node that is simply switched off is still retried now and then.
const BACKOFF_CAP: Duration = Duration::from_secs(30);

/// One live connection per peer, a bi-stream per HTTP connection.
///
/// The single-flight is the per-peer lock: concurrent callers for one peer queue on it, the first
/// dials, and the rest wake up to the connection it stored. That is also why a *failing* peer
/// cannot spin — the same lock serialises the failures, and the backoff deadline refuses the next
/// attempt outright instead of dialling again.
#[derive(Debug)]
pub struct Pool<D: Dialer> {
    dialer: D,
    base: Duration,
    cap: Duration,
    peers: SyncMutex<HashMap<EndpointId, Arc<Slot<D::Conn>>>>,
    wake: WakeDetector,
    /// Moved on by [`Pool::clear_backoff`]. A failed dial counts only in the epoch it began in.
    epoch: AtomicU64,
}

/// One peer's slot. The lock is `tokio`'s because it is held across the dial.
#[derive(Debug)]
struct Slot<C> {
    state: Mutex<SlotState<C>>,
}

#[derive(Debug)]
struct SlotState<C> {
    conn: Option<Arc<C>>,
    /// When `conn` was dialled. [`Pool::retire_relayed`] spares a connection dialled after its
    /// cut-off: that one already had its chance on the current network.
    dialled_at: Instant,
    failures: u32,
    /// When the next dial may be attempted, after a failure.
    retry_after: Option<Instant>,
    /// The [`Pool::epoch`] that `failures` and `retry_after` belong to.
    epoch: u64,
}

impl<C> Default for Slot<C> {
    fn default() -> Self {
        Self {
            state: Mutex::new(SlotState {
                conn: None,
                dialled_at: Instant::now(),
                failures: 0,
                retry_after: None,
                epoch: 0,
            }),
        }
    }
}

impl<D: Dialer> Pool<D> {
    /// A pool with the standard backoff.
    #[must_use]
    pub fn new(dialer: D) -> Self {
        Self::with_backoff(dialer, BACKOFF_BASE, BACKOFF_CAP)
    }

    /// A pool with an explicit backoff schedule (the tests use a short one).
    #[must_use]
    pub fn with_backoff(dialer: D, base: Duration, cap: Duration) -> Self {
        Self {
            dialer,
            base,
            cap,
            peers: SyncMutex::new(HashMap::new()),
            wake: WakeDetector::new(),
            epoch: AtomicU64::new(0),
        }
    }

    /// The live connection to `peer`, dialling one if there is none or the last one died.
    ///
    /// # Errors
    /// The dial's own error, under a line about the attempt: `{}` prints that line alone, and
    /// `{:#}` the cause as well. Or a refusal while this peer is in backoff. A caller that gets
    /// either should render an error page, not retry in a loop.
    pub async fn get(&self, peer: EndpointId) -> anyhow::Result<Arc<D::Conn>> {
        self.acquire(peer).await.map(|(conn, _)| conn)
    }

    /// Like [`Pool::get`], and also reports whether the connection was **reused** from the pool
    /// (`true`) or freshly dialled (`false`).
    ///
    /// Checks for a system-wake clock jump first so the very first post-wake request retires stale
    /// pre-sleep connections immediately rather than waiting for a QUIC loss timeout.
    ///
    /// # Errors
    /// Same as [`Pool::get`].
    pub async fn acquire(&self, peer: EndpointId) -> anyhow::Result<(Arc<D::Conn>, bool)> {
        if let Some(jump) = self.wake.check() {
            let retired = self.retire_all();
            if retired > 0 {
                info!(
                    retired,
                    jump_secs = jump.as_secs(),
                    "pool: system wake detected; retired pre-sleep connections"
                );
            }
        }

        let slot = {
            let mut peers = self.peers.lock().unwrap_or_else(PoisonError::into_inner);
            Arc::clone(peers.entry(peer).or_default())
        };
        // Held across the dial on purpose: this *is* the single flight.
        let mut state = slot.state.lock().await;

        if let Some(conn) = &state.conn {
            if self.dialer.is_usable(conn) {
                return Ok((Arc::clone(conn), true));
            }
            debug!(%peer, "pool: pooled connection is closed; re-dialling");
            state.conn = None;
        }

        let epoch = self.epoch.load(Ordering::Relaxed);
        if state.epoch != epoch {
            state.epoch = epoch;
            state.failures = 0;
            state.retry_after = None;
        }
        if let Some(at) = state.retry_after
            && let Some(left) = at.checked_duration_since(Instant::now())
        {
            anyhow::bail!(
                "not dialling {peer}: {} dial(s) failed, retrying in {left:.1?}",
                state.failures
            );
        }

        match self.dialer.dial(peer).await {
            Ok(conn) => {
                let conn = Arc::new(conn);
                state.conn = Some(Arc::clone(&conn));
                state.dialled_at = Instant::now();
                state.failures = 0;
                state.retry_after = None;
                Ok((conn, false))
            }
            Err(e) => {
                state.failures = state.failures.saturating_add(1);
                let delay = backoff_delay(state.failures, self.base, self.cap);
                state.retry_after = Some(Instant::now() + delay);
                Err(e.context(format!("dialling {peer} (next attempt in {delay:.1?})")))
            }
        }
    }

    /// Evict `peer`'s pooled connection only if it is still the exact `stale` instance.
    ///
    /// Using pointer identity prevents a race where N concurrent callers fail on the same dead
    /// connection: the first evicts it and dials fresh, and the remaining N-1 see the fresh
    /// connection and leave it alone. Backoff state is untouched because a stale connection is not
    /// a failed dial.
    pub async fn evict_if_same(&self, peer: EndpointId, stale: &Arc<D::Conn>) -> bool {
        let slot = {
            let peers = self.peers.lock().unwrap_or_else(PoisonError::into_inner);
            peers.get(&peer).cloned()
        };
        let Some(slot) = slot else {
            return false;
        };
        let mut state = slot.state.lock().await;
        if state.conn.as_ref().is_some_and(|c| Arc::ptr_eq(c, stale)) {
            state.conn = None;
            return true;
        }
        false
    }

    /// Retire every pooled connection regardless of path (e.g. after system sleep/wake), and
    /// [clear backoff](Self::clear_backoff) so peers that failed while going to sleep can be
    /// dialled immediately.
    ///
    /// Like [`Pool::retire_relayed`], connections are dropped from the pool rather than forcibly
    /// closed, and slots whose lock is currently held (actively dialling) are skipped.
    pub fn retire_all(&self) -> usize {
        self.clear_backoff();
        let slots: Vec<_> = {
            let peers = self.peers.lock().unwrap_or_else(PoisonError::into_inner);
            peers.values().cloned().collect()
        };
        let mut retired = 0;
        for slot in slots {
            let Ok(mut state) = slot.state.try_lock() else {
                continue;
            };
            if state.conn.take().is_some() {
                retired += 1;
            }
        }
        retired
    }

    /// Let the next request for any peer dial it, whatever became of the dials before: they say
    /// nothing about the network this machine is on now. Pooled connections are not touched.
    ///
    /// The slots are not reset one by one, because a dial in flight holds its slot's lock. It can
    /// take half a minute to fail, and would then go on from the old count.
    pub fn clear_backoff(&self) {
        self.epoch.fetch_add(1, Ordering::Relaxed);
    }

    /// Drop every pooled connection that is relay-only and was dialled before `dialled_before`,
    /// so the next request to that peer dials fresh and hole-punches again. Returns how many went.
    ///
    /// **Retired, not closed.** A request already on the connection — a WebSocket, a download —
    /// holds its own reference through its streams, so it runs to the end on the old path and the
    /// connection closes when its last stream does. Closing it here would cut those off to save a
    /// relay hop nobody asked to save.
    ///
    /// A slot whose lock is held is skipped rather than waited on: its holder is a request
    /// dialling right now, and whatever it stores was dialled on the network this sweep is about.
    /// Backoff state is left alone — a retired connection is not a failed dial.
    pub fn retire_relayed(&self, dialled_before: Instant) -> usize {
        let slots: Vec<_> = {
            let peers = self.peers.lock().unwrap_or_else(PoisonError::into_inner);
            peers
                .iter()
                .map(|(peer, slot)| (*peer, Arc::clone(slot)))
                .collect()
        };
        let mut retired = 0;
        for (peer, slot) in slots {
            let Ok(mut state) = slot.state.try_lock() else {
                continue;
            };
            let predates = state.dialled_at < dialled_before;
            if let Some(conn) = &state.conn
                && predates
                && self.dialer.is_usable(conn)
                && self.dialer.is_relay_only(conn)
            {
                info!(%peer, "pool: retiring a relay-only connection so the next request hole-punches afresh");
                state.conn = None;
                retired += 1;
            }
        }
        retired
    }
}

/// Exponential backoff: `base`, doubling per consecutive failure, capped at `cap`.
fn backoff_delay(failures: u32, base: Duration, cap: Duration) -> Duration {
    if failures == 0 {
        return Duration::ZERO;
    }
    // Saturating throughout: 30 consecutive failures must not overflow into a short delay.
    let doublings = (failures - 1).min(16);
    base.saturating_mul(1u32 << doublings).min(cap)
}

// ---------------------------------------------------------------------------------------
// HTTP head handling
// ---------------------------------------------------------------------------------------

/// Read until the blank line ending the head, a size cap, or a timeout.
///
/// The buffer is returned as read, so it may already hold the first body bytes, and on the node side
/// even something behind the body. It may also have no blank line at all, which [`HeadProblem::of`]
/// is there to ask.
///
/// # Errors
/// Any read error, or [`std::io::ErrorKind::TimedOut`] if the sender stalls mid-head.
async fn read_head<R: AsyncRead + Unpin>(r: &mut R) -> std::io::Result<Vec<u8>> {
    let mut buf = Vec::with_capacity(1024);
    let mut chunk = [0u8; 1024];
    loop {
        let read = tokio::time::timeout(HEAD_TIMEOUT, r.read(&mut chunk))
            .await
            .map_err(|_| {
                std::io::Error::new(
                    std::io::ErrorKind::TimedOut,
                    "timed out reading the request head",
                )
            })??;
        if read == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..read]);
        if head_complete(&buf) || buf.len() >= MAX_HEAD {
            break;
        }
    }
    Ok(buf)
}

/// Has the head's terminating blank line arrived?
fn head_complete(buf: &[u8]) -> bool {
    head_end(buf).is_some()
}

/// Where the `\r\n\r\n` that ends the head stands. Searched over the whole buffer so one split
/// across two reads still counts.
fn head_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

/// Whether a service splits `head` into the same headers as the gateway does. `head` is given
/// without the blank line that ends it: past that is body, which may hold anything.
///
/// Readers differ over a line that is not a name directly followed by a colon, and over a bare CR,
/// a bare LF and a NUL: one skips the line, another repairs it into the header it resembles. The
/// gateway takes a sender's headers out by name ([`auth::strip_header`]), so a repaired one would
/// get past it. RFC 9112 (§2.2, §5.1, §5.2) requires or allows refusing every such head, and
/// browsers and HTTP libraries do not write them.
///
/// It does not settle what a service calls a header. `X_Adi_Fleet_Petname` is well-formed, and some
/// services read it as the name with dashes, which is for the strip to allow for.
fn well_formed(head: &[u8]) -> bool {
    let text = String::from_utf8_lossy(head);
    let lines = text.split("\r\n");
    !lines
        .clone()
        .any(|line| line.contains(['\r', '\n', '\0']))
        // `skip(1)`: the request line is not a header.
        && lines
            .skip(1)
            .all(|line| line.split_once(':').is_some_and(|(name, _)| is_token(name)))
}

/// Whether `name` is an RFC 9110 §5.6.2 `token`, the only form a header's name can take.
fn is_token(name: &str) -> bool {
    !name.is_empty()
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
}

/// Why the gateway answers a request itself instead of passing it on: its head cannot carry what
/// has to be added to it — the sender's identity on the node side, the stored password on the
/// calling side — or would not mean the same to the service as it does here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum HeadProblem {
    /// No blank line within [`MAX_HEAD`].
    TooLarge,
    /// The sender stopped before the blank line.
    CutShort,
    /// It arrived whole, and is not [`well_formed`].
    Malformed,
    /// It arrived whole, and does not settle where the request ends ([`Body::of`]).
    Unframed,
    /// It arrived whole, and still would not take the sender's identity ([`with_identity`]).
    Unattributable,
}

impl HeadProblem {
    /// What is wrong with `head` as [`read_head`] returned it; `None` when it can go on.
    fn of(head: &[u8]) -> Option<Self> {
        match head_end(head) {
            Some(end) if well_formed(&head[..end]) => None,
            Some(_) => Some(Self::Malformed),
            None if head.len() >= MAX_HEAD => Some(Self::TooLarge),
            None => Some(Self::CutShort),
        }
    }

    /// The answer the sender gets. `Connection: close` because whatever is still on its way
    /// belongs to a request nobody will read.
    fn response(self) -> String {
        let (status, why) = match self {
            Self::TooLarge => (
                "431 Request Header Fields Too Large",
                "the request's headers are larger than the mesh gateway reads. Clearing the site's \
                 cookies usually fixes it.",
            ),
            Self::CutShort => (
                "400 Bad Request",
                "the request stopped before its headers ended.",
            ),
            Self::Malformed => (
                "400 Bad Request",
                "a line in the request's headers is not a header name directly followed by a \
                 colon, or holds a stray line break or a NUL.",
            ),
            Self::Unframed => (
                "400 Bad Request",
                "the request's Content-Length and Transfer-Encoding headers do not say for certain \
                 where it ends.",
            ),
            Self::Unattributable => (
                "400 Bad Request",
                "the mesh gateway could not mark the request with the machine that sent it.",
            ),
        };
        let body = format!("{status}: {why}\n");
        format!(
            "HTTP/1.1 {status}\r\n\
             Content-Type: text/plain; charset=utf-8\r\n\
             Content-Length: {len}\r\n\
             Connection: close\r\n\
             \r\n\
             {body}",
            len = body.len()
        )
    }
}

/// Answer a request that goes no further because of its head.
///
/// # Errors
/// Any write error on the stream.
async fn refuse_head<W: AsyncWrite + Unpin>(
    w: &mut W,
    problem: HeadProblem,
) -> std::io::Result<()> {
    w.write_all(problem.response().as_bytes()).await?;
    w.flush().await
}

/// A header's value, matched case-insensitively as HTTP requires.
fn header_value(head: &[u8], name: &str) -> Option<String> {
    let text = String::from_utf8_lossy(head);
    // `skip(1)`: the request line is not a header, and it contains a `:` in `HTTP/1.1`.
    for line in text.split("\r\n").skip(1) {
        if line.is_empty() {
            break; // End of the head.
        }
        if let Some((field, value)) = line.split_once(':')
            && field.trim().eq_ignore_ascii_case(name)
        {
            let value = value.trim();
            if !value.is_empty() {
                return Some(value.to_string());
            }
        }
    }
    None
}

/// The request head as it should reach `node`: this machine's stored password attached, when it
/// holds one.
///
/// This is the one thing the calling side puts into a head, and it *adds* rather than rewrites —
/// `Host` and the target still arrive byte for byte, which is the invariant the module docs are
/// about. Three rules make it safe to do at all:
///
/// **The password rides [`auth::MESH_AUTH_HEADER`], not `Authorization`.** It used to ride
/// `Authorization`, and be skipped whenever the client had filled that header itself. That read
/// every client credential as an answer to *this* gate, which a fronted app's is not: a page
/// sending `Authorization: Bearer <jwt>` to its own API suppressed the mesh password, drew a
/// `401 WWW-Authenticate: Basic` from the node, and the browser popped a password prompt on an
/// ordinary `fetch`. Two owners, one header. Now the mesh has its own.
///
/// **The client's `Authorization` is never overwritten, and by default nothing is written into it
/// at all.** It is still *read* by the node as a fallback, so a stale stored password heals the way
/// it always did — the node answers `401`, the browser prompts, and what a person typed rides every
/// request afterwards. Filling it from the store as well is the compatibility path for a node from
/// before the split, which reads that header and nothing else; it is now behind
/// [`PREFILL_AUTHORIZATION_ENV`] and off by default, because a node that old also does not strip
/// it, so it hands this machine's plaintext mesh password to the app it fronts. Set the variable if
/// a node in your fleet is too old to update; a current node needs nothing, and challenging is what
/// an un-updated one did before this existed.
///
/// **Only the first head of a connection is ours to edit** — the rest is a byte splice. That is
/// enough, because the node side carries one request per stream and tells the browser that the
/// connection ends with it. What the browser asks next comes on a second connection, with a second
/// head, which lands here.
///
/// A free function taking the store rather than a [`Gateway`] method, for the reason [`NodeSide`]
/// is a trait: the decision is testable against a stub, with nothing bound and nothing on disk.
fn prefill_auth(
    credentials: Option<&Arc<dyn NodeCredentials>>,
    node: &str,
    head: Vec<u8>,
) -> Vec<u8> {
    let Some(credentials) = credentials else {
        return head;
    };
    if header_value(&head, auth::MESH_AUTH_HEADER).is_some() {
        return head;
    }
    let Some(value) = credentials.authorization(node) else {
        return head;
    };
    // Going on without it is safe, unlike without the sender's identity on the node side: the node
    // prompts, as it does for a machine that holds no password.
    let Some(head) = with_header(&head, auth::MESH_AUTH_HEADER, &value) else {
        return head;
    };
    debug!(%node, "gateway: attaching this machine's stored credential");
    // And in `Authorization` too — but only on request, and only when the client sent none. The
    // *client's* header is never overwritten either way: it may be the browser's answer to a
    // challenge, and on a fronted app it is far more often a token that is none of the mesh's
    // business.
    if !prefill_authorization_enabled() || header_value(&head, "authorization").is_some() {
        return head;
    }
    with_header(&head, "Authorization", &value).unwrap_or(head)
}

/// Whether the compatibility write into `Authorization` is switched on
/// ([`PREFILL_AUTHORIZATION_ENV`]).
fn prefill_authorization_enabled() -> bool {
    truthy(std::env::var(PREFILL_AUTHORIZATION_ENV).ok().as_deref())
}

/// The pure half of [`prefill_authorization_enabled`], so what counts as "on" is testable without
/// writing to the process environment — which no test can do without racing every other one.
fn truthy(raw: Option<&str>) -> bool {
    raw.map(str::trim).is_some_and(|raw| {
        ["1", "true", "yes", "on"]
            .iter()
            .any(|on| raw.eq_ignore_ascii_case(on))
    })
}

/// The head with one header inserted directly below the request line, or `None` when it cannot
/// carry one.
///
/// That is a head whose terminating blank line never arrived (a client that stopped mid-headers,
/// or one that ran past [`MAX_HEAD`]), and a `value` holding a CR, an LF or a NUL, which would end
/// the header early and leave the rest of it to be read as headers, or as the end of them. `None`
/// rather than the head as it came, because nothing downstream can tell that a header is missing.
///
/// Everything else is copied byte for byte — the request line, the other headers in their order,
/// and any body bytes that arrived with the head.
fn with_header(head: &[u8], name: &str, value: &str) -> Option<Vec<u8>> {
    if !head_complete(head) || value.contains(['\r', '\n', '\0']) {
        return None;
    }
    let at = head.windows(2).position(|w| w == b"\r\n")? + 2;
    let line = format!("{name}: {value}\r\n");
    let mut out = Vec::with_capacity(head.len() + line.len());
    out.extend_from_slice(&head[..at]);
    out.extend_from_slice(line.as_bytes());
    out.extend_from_slice(&head[at..]);
    Some(out)
}

/// The request target off the request line (`METHOD SP target SP HTTP/1.1`), used only to pick
/// among a host's path-prefixed routes.
fn request_target(head: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(head);
    let mut parts = text
        .split("\r\n")
        .next()?
        .split(' ')
        .filter(|p| !p.is_empty());
    let _method = parts.next()?;
    let target = parts.next()?;
    // No version means a truncated request line, not a target worth routing on.
    parts.next()?;
    Some(target.to_string())
}

/// Write a self-contained error page and close.
///
/// # Errors
/// Any write error on the client connection.
async fn respond<W: AsyncWrite + Unpin>(
    w: &mut W,
    code: u16,
    reason: &str,
    body: &str,
) -> std::io::Result<()> {
    let response = format!(
        "HTTP/1.1 {code} {reason}\r\n\
         Content-Type: text/html; charset=utf-8\r\n\
         Content-Length: {len}\r\n\
         Cache-Control: no-store\r\n\
         Connection: close\r\n\
         \r\n\
         {body}",
        len = body.len()
    );
    w.write_all(response.as_bytes()).await?;
    w.flush().await?;
    let _ = w.shutdown().await;
    Ok(())
}

// ---------------------------------------------------------------------------------------
// The error pages
// ---------------------------------------------------------------------------------------

/// The page a viewer gets when the hostname names a node this machine has not paired with.
///
/// This page is the gateway's, not the front door's: the front door sees a reserved suffix and
/// hands the connection on, deliberately knowing nothing about peers. What
/// it cannot say, and this can, is *which key* to authorize — a name grants nothing, so the key
/// is the only actionable thing on the screen.
#[must_use]
fn not_paired_page(host: &str, node: &str, local_key: &str) -> String {
    page(
        host,
        "node not paired",
        &format!(
            "node `{node}` is not paired with this machine — ask its administrator to pair the key below, \
             then pair it back here. Authorization is by key; the name is only what you call it."
        ),
        &[("this machine's key", local_key)],
    )
}

/// The page for a node that is paired but could not be reached at all.
#[must_use]
fn unreachable_page(host: &str, node: &str, node_key: &str, detail: &str) -> String {
    page(
        host,
        "node unreachable",
        &format!(
            "`{node}` is paired with this machine, but the mesh could not reach it. It may be offline, \
             or without a route to a relay."
        ),
        &[("node key", node_key), ("detail", detail)],
    )
}

/// The page for a node that answered — with a refusal. Carries the node's own reason, so the
/// difference between "no such service there", "you hold no grant" and "its service is down" is
/// visible instead of collapsed into one generic failure.
#[must_use]
fn refused_page(host: &str, node: &str, node_key: &str, reason: &str) -> String {
    page(
        host,
        "node refused the request",
        &format!("`{node}` answered, but refused: {reason}."),
        &[("node key", node_key)],
    )
}

/// The page for a node that took the request and then said nothing — the stream closed before a
/// status byte arrived.
///
/// It names the version gap first because that is what it almost always is: a service name of more
/// than one label (`app.nosh`) became legal on the wire only in this version, and a node running an
/// older one refuses the frame by hanging up rather than by answering. Every other cause — a
/// connection lost mid-frame — reads the same from here, so the detail is carried too rather than
/// asserted away.
#[must_use]
fn unanswered_page(host: &str, node: &str, service: &str, detail: &str) -> String {
    page(
        host,
        "the node did not answer",
        &format!(
            "`{node}` accepted the connection but closed it without answering. If `{service}` is \
             more than one label, that node's adi is older than this one — deep service names are \
             not legal on its wire — so update it. Otherwise the connection was lost mid-request."
        ),
        &[("service asked for", service), ("detail", detail)],
    )
}

/// The page for a request that never named a fleet host — somebody talking to the gateway port
/// directly, or a front door forwarding more than `*.n.adi`.
#[must_use]
fn bad_request_page(host: &str) -> String {
    page(
        host,
        "not a fleet hostname",
        "The mesh gateway answers hostnames of the form `<service>.<node>.n.adi` only — where \
         `<service>` may itself be several labels, as `app.nosh` is in `app.nosh.<node>.n.adi`. \
         Nothing else reaches a remote node, and nothing local is served here.",
        &[],
    )
}

/// The gateway's pages, drawn into the front door's [`adi_hive::notfound::shell`] so "no gateway
/// here" and the gateway's own answers read as one family. Self-contained, because a page
/// explaining that nothing is reachable cannot fetch an asset to say it.
///
/// Everything interpolated came off the wire (a `Host` header is whatever the client wrote), so
/// every piece is HTML-escaped.
fn page(host: &str, reason: &str, message: &str, rows: &[(&str, &str)]) -> String {
    let facts = rows.iter().filter(|(_, value)| !value.is_empty()).fold(
        String::new(),
        |mut html, (label, value)| {
            use std::fmt::Write as _;
            let _ = write!(
                html,
                "<div class=\"row\"><span class=\"k\">{}</span><code>{}</code></div>",
                escape(label),
                escape(value)
            );
            html
        },
    );
    let facts = if facts.is_empty() {
        String::new()
    } else {
        format!("<div class=\"facts\">{facts}</div>")
    };
    // Lucide `unplug` (crates/adi-ui/icons/unplug.svg), at the 24px an empty state gets.
    let body = format!(
        "<svg class=\"glyph\" viewBox=\"0 0 24 24\" fill=\"none\" stroke=\"currentColor\" \
         stroke-width=\"1.5\" stroke-linecap=\"round\" stroke-linejoin=\"round\" aria-hidden=\"true\">\
         <path d=\"m19 5 3-3\"/><path d=\"m2 22 3-3\"/>\
         <path d=\"M6.3 20.3a2.4 2.4 0 0 0 3.4 0L12 18l-6-6-2.3 2.3a2.4 2.4 0 0 0 0 3.4Z\"/>\
         <path d=\"M7.5 13.5 10 11\"/><path d=\"M10.5 16.5 13 14\"/>\
         <path d=\"m12 6 6 6 2.3-2.3a2.4 2.4 0 0 0 0-3.4l-2.6-2.6a2.4 2.4 0 0 0-3.4 0Z\"/></svg>\
         <p class=\"host\">{host}</p><p>{message}</p>{facts}",
        host = escape(host),
        message = escape(message),
    );
    adi_hive::notfound::shell(
        &format!("{host} — {reason}"),
        &format!("502 \u{b7} {reason}"),
        reason_heading(reason),
        &body,
    )
}

/// The one-line title over a gateway page, from the reason the page is served for.
fn reason_heading(reason: &str) -> &'static str {
    match reason {
        r if r.contains("not paired") => "That machine has not paired with this one",
        r if r.contains("unreachable") => "That machine is not reachable from here",
        r if r.contains("fleet hostname") => "That is not a fleet hostname",
        r if r.contains("refused") => "That machine refused the request",
        _ => "That machine did not answer",
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;
    use std::net::Ipv4Addr;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

    use adi_hive::config::{Recreate, Rollout, ServiceProxy, ServiceSpec};
    use base64::Engine as _;
    use tokio::io::AsyncBufReadExt as _;

    use super::*;
    use crate::fleet::Grant;

    /// A gateway port somebody else holds: free one, so the test owns a real address.
    fn held_port() -> (std::net::TcpListener, SocketAddr) {
        let holder = std::net::TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).expect("a free port");
        let addr = holder.local_addr().expect("its address");
        (holder, addr)
    }

    /// The reboot race: the port is taken when the gateway starts, and the gateway takes it as
    /// soon as the holder lets go — no restart in between.
    #[tokio::test]
    async fn a_taken_gateway_port_is_bound_once_it_comes_free() {
        let (holder, addr) = held_port();
        let (_tx, mut rx) = watch::channel(false);
        let retrying = tokio::spawn(async move {
            bind_retrying(
                addr,
                Duration::from_millis(10),
                Duration::from_millis(20),
                &mut rx,
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            !retrying.is_finished(),
            "still waiting while the port is held"
        );
        drop(holder);
        let listener = tokio::time::timeout(Duration::from_secs(5), retrying)
            .await
            .expect("bound once the holder let go")
            .expect("the task did not panic")
            .expect("not shut down");
        assert_eq!(listener.local_addr().expect("bound"), addr);
    }

    /// Retrying never outlives the daemon: a shutdown mid-wait ends it with nothing bound.
    #[tokio::test]
    async fn retrying_a_taken_port_ends_on_shutdown() {
        let (_holder, addr) = held_port();
        let (tx, mut rx) = watch::channel(false);
        let retrying = tokio::spawn(async move {
            bind_retrying(
                addr,
                Duration::from_secs(60),
                Duration::from_secs(60),
                &mut rx,
            )
            .await
        });
        tokio::time::sleep(Duration::from_millis(50)).await;
        tx.send(true).expect("a receiver is alive");
        let outcome = tokio::time::timeout(Duration::from_secs(5), retrying)
            .await
            .expect("shutdown ended the wait")
            .expect("the task did not panic");
        assert!(outcome.is_none(), "nothing is bound after a shutdown");
    }

    // -- fixtures -------------------------------------------------------------------------

    fn some_key() -> EndpointId {
        iroh::SecretKey::generate().public()
    }

    /// A route table built the way the node builds its own: from a hive spec, through
    /// [`adi_hive`]'s resolver. `(service name, host, path prefix, port)`.
    fn routes(services: &[(&str, &str, Option<&str>, u16)]) -> Routes {
        let mut hive = Hive::default();
        for (name, host, path, port) in services {
            hive.services.insert(
                (*name).to_string(),
                ServiceSpec {
                    proxy: Some(ServiceProxy {
                        host: (*host).to_string(),
                        path: path.map(str::to_string),
                    }),
                    rollout: Some(Rollout {
                        recreate: Some(Recreate {
                            ports: BTreeMap::from([("http".to_string(), *port)]),
                        }),
                    }),
                    ..ServiceSpec::default()
                },
            );
        }
        Routes::from_hive(&hive)
    }

    fn peer_named(petname: &str, grants: &[&str], user: &str, password: &str) -> Peer {
        let mut record = NodeRecord {
            key: some_key().to_string(),
            nickname: petname.to_string(),
            grants: grants
                .iter()
                .map(|g| g.parse::<Grant>().expect("a valid grant"))
                .collect(),
            ..NodeRecord::default()
        };
        record.set_password(user, password);
        Peer {
            petname: petname.to_string(),
            record,
        }
    }

    /// A node with a fixed registry and route table, so the decisions can be exercised without
    /// a config on disk or an endpoint bound.
    #[derive(Debug)]
    struct StubNode {
        peers: HashMap<EndpointId, Peer>,
        routes: Routes,
        /// Every nickname [`NodeSide::record_seen`] was called with, in order — so a test can
        /// assert *that* negotiate reports a sighting without touching a real database for it.
        /// `std::sync::Mutex` rather than a `RefCell`: [`NodeSide`] must be `Sync`.
        seen: SyncMutex<Vec<String>>,
        /// Canned answers for [`NodeSide::wanted`], by `(service, target)`. A pair with no entry
        /// answers [`Wanted::No`], which is what leaves every test above unaffected by any of
        /// this: demand only changes an outcome a test opts into with [`Self::with_wanted`].
        wanted: SyncMutex<HashMap<(String, String), Wanted>>,
        /// Every `(service, target)` [`NodeSide::wanted`] was actually asked, in order — this is
        /// what a "successful request stamps activity" test asserts against, since the real
        /// [`Gateway`] stamps activity inside that same call.
        asked: SyncMutex<Vec<(String, String)>>,
        /// Every route [`NodeSide::wake_now`] was called for, in order.
        woken: SyncMutex<Vec<String>>,
    }

    impl StubNode {
        fn new(routes: Routes) -> Self {
            Self {
                peers: HashMap::new(),
                routes,
                seen: SyncMutex::new(Vec::new()),
                wanted: SyncMutex::new(HashMap::new()),
                asked: SyncMutex::new(Vec::new()),
                woken: SyncMutex::new(Vec::new()),
            }
        }

        fn with_peer(mut self, key: EndpointId, peer: Peer) -> Self {
            self.peers.insert(key, peer);
            self
        }

        /// Answer [`NodeSide::wanted`] with `wanted` for this exact `(service, target)` pair.
        fn with_wanted(self, service: &str, target: &str, wanted: Wanted) -> Self {
            self.wanted
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .insert((service.to_string(), target.to_string()), wanted);
            self
        }
    }

    impl NodeSide for StubNode {
        fn peer(&self, key: &EndpointId) -> Option<Peer> {
            self.peers.get(key).cloned()
        }

        fn resolve(&self, service: &str, target: &str) -> Option<SocketAddr> {
            self.routes.resolve(service, target)
        }

        fn realm(&self) -> String {
            "laptop-b".to_string()
        }

        fn record_seen(&self, nickname: &str) {
            self.seen
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(nickname.to_string());
        }

        fn wanted(&self, service: &str, target: &str) -> Wanted {
            let key = (service.to_string(), target.to_string());
            self.asked
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(key.clone());
            self.wanted
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .get(&key)
                .cloned()
                .unwrap_or(Wanted::No)
        }

        fn wake_now(&self, route: &str) {
            self.woken
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(route.to_string());
        }
    }

    fn basic(user: &str, password: &str) -> String {
        let token = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"));
        format!("Authorization: Basic {token}\r\n")
    }

    /// [`basic`], in the header the mesh's own credential rides.
    fn mesh_basic(user: &str, password: &str) -> String {
        let token = base64::engine::general_purpose::STANDARD.encode(format!("{user}:{password}"));
        format!("{}: Basic {token}\r\n", auth::MESH_AUTH_HEADER)
    }

    fn get_head(host: &str, target: &str, extra: &str) -> String {
        format!("GET {target} HTTP/1.1\r\nHost: {host}\r\n{extra}\r\n")
    }

    /// The three headers [`negotiate`] attaches for an admitted peer, in the order they land —
    /// `Node`, then `User`, then `Petname`. For building an expected head in the tests below.
    /// Every call site here uses `peer_named`, which pins the same string as both nickname and
    /// petname, so `petname` equals `nickname` throughout this module's tests.
    fn fleet_headers(nickname: &str, user: &str, petname: &str) -> String {
        format!(
            "X-Adi-Fleet-Node: {nickname}\r\nX-Adi-Fleet-User: {user}\r\n\
             X-Adi-Fleet-Petname: {petname}\r\n"
        )
    }

    /// `head` with the sender's identity spliced in where [`negotiate`] puts it — directly below
    /// the request line, ahead of everything else including `Host`.
    fn with_fleet_headers(head: &str, nickname: &str, user: &str) -> String {
        let (request_line, rest) = head.split_once("\r\n").expect("a request line");
        format!(
            "{request_line}\r\n{}{rest}",
            fleet_headers(nickname, user, nickname)
        )
    }

    /// `head` as the service gets it: [`with_fleet_headers`], and for its last header the
    /// `Connection: close` that every request but a WebSocket's carries.
    fn as_forwarded(head: &str, nickname: &str, user: &str) -> String {
        let closing = head.replacen("\r\n\r\n", "\r\nConnection: close\r\n\r\n", 1);
        with_fleet_headers(&closing, nickname, user)
    }

    /// `head`, which opens a WebSocket, as the service gets it: [`with_fleet_headers`], and below
    /// them the gateway's own `Connection`. `head` is given without one.
    fn as_handshake(head: &str, nickname: &str, user: &str) -> String {
        let upgrading = head.replacen("\r\n", "\r\nConnection: Upgrade\r\n", 1);
        with_fleet_headers(&upgrading, nickname, user)
    }

    /// A listening socket nothing will ever answer on — enough for `connect` to succeed.
    async fn idle_upstream() -> (TcpListener, u16) {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
            .await
            .expect("bind an ephemeral upstream");
        let port = listener.local_addr().expect("local addr").port();
        (listener, port)
    }

    /// A port with nothing behind it: bound to learn a free number, then released.
    async fn dead_port() -> u16 {
        let (listener, port) = idle_upstream().await;
        drop(listener);
        port
    }

    /// Drive [`negotiate`] over an in-memory pipe, returning what the node wrote back and the
    /// upstream it handed over (if any).
    ///
    /// Shuts down the server's write half once `negotiate` returns, the same way
    /// [`serve_stream`]'s `send.finish()` does for a real stream, so the client side reads to EOF
    /// rather than guessing how many bytes a page this size needs in one `read()` — the holding
    /// page alone is several KB once `design/tokens.css` is inlined into it.
    async fn negotiate_over(
        node: &StubNode,
        peer: EndpointId,
        service: &str,
        head: &str,
    ) -> (Vec<u8>, Option<Admitted>) {
        let (mut client, server) = tokio::io::duplex(64 * 1024);
        let (mut recv, mut send) = tokio::io::split(server);
        protocol::write_http_request(&mut client, service)
            .await
            .expect("write the frame");
        client
            .write_all(head.as_bytes())
            .await
            .expect("write the head");
        // The peer is done sending, so a head with no end reads as one that stopped there rather
        // than as one `read_head` sits out `HEAD_TIMEOUT` for.
        client.shutdown().await.expect("finish the write side");
        let upstream = negotiate(peer, node, &mut send, &mut recv)
            .await
            .expect("negotiate");
        let _ = send.shutdown().await;
        let mut reply = Vec::new();
        tokio::time::timeout(Duration::from_secs(2), client.read_to_end(&mut reply))
            .await
            .expect("a reply within the timeout")
            .expect("read");
        (reply, upstream)
    }

    // -- C6: who may reach what -----------------------------------------------------------

    #[test]
    fn an_unknown_peer_is_not_authorized() {
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, 8010)]));
        let verdict = admit(&node, &some_key(), "nosh");
        assert_eq!(verdict.expect_err("a stranger"), HttpStatus::NotAuthorized);
    }

    #[test]
    fn a_peer_without_a_grant_for_the_service_is_not_authorized() {
        let key = some_key();
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, 8010)]))
            .with_peer(key, peer_named("laptop-a", &["http:app"], "igor", "pw"));
        assert_eq!(
            admit(&node, &key, "nosh").expect_err("no grant covers `nosh`"),
            HttpStatus::NotAuthorized
        );
        assert!(
            admit(&node, &key, "app").is_err(),
            "`app` is not routed here"
        );
    }

    #[test]
    fn a_peer_with_no_grants_at_all_is_denied() {
        // Default-deny: unlike the forward role's peer list, empty never means "everyone".
        let key = some_key();
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, 8010)]))
            .with_peer(key, peer_named("laptop-a", &[], "igor", "pw"));
        assert_eq!(
            admit(&node, &key, "nosh").expect_err("no grants"),
            HttpStatus::NotAuthorized
        );
    }

    #[test]
    fn a_wildcard_http_grant_covers_every_label() {
        let key = some_key();
        let node = StubNode::new(routes(&[
            ("nosh", "nosh.adi", None, 8010),
            ("app", "app.adi", None, 8000),
        ]))
        .with_peer(key, peer_named("laptop-a", &["http:*"], "igor", "pw"));
        for service in ["nosh", "app"] {
            assert!(admit(&node, &key, service).is_ok(), "{service} is granted");
        }
    }

    #[test]
    fn the_grant_check_precedes_the_service_lookup() {
        // Otherwise a stranger could enumerate a node's services by watching `ServiceUnknown`
        // and `NotAuthorized` differ.
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, 8010)]));
        assert_eq!(
            admit(&node, &some_key(), "there-is-no-such-service")
                .expect_err("a stranger, whatever they ask for"),
            HttpStatus::NotAuthorized
        );
    }

    #[test]
    fn an_authorized_peer_resolves_to_the_services_local_port() {
        let key = some_key();
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, 8010)]))
            .with_peer(key, peer_named("laptop-a", &["http:nosh"], "igor", "pw"));
        let (peer, addr) = admit(&node, &key, "nosh").expect("granted and routed");
        assert_eq!(peer.petname, "laptop-a");
        assert_eq!(addr, SocketAddr::from((Ipv4Addr::LOCALHOST, 8010)));
    }

    #[test]
    fn a_label_this_node_does_not_serve_is_service_unknown() {
        let key = some_key();
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, 8010)]))
            .with_peer(key, peer_named("laptop-a", &["http:*"], "igor", "pw"));
        assert_eq!(
            admit(&node, &key, "ghost").expect_err("nothing serves `ghost`"),
            HttpStatus::ServiceUnknown
        );
    }

    #[test]
    fn a_label_resolves_through_the_nodes_own_hive_table() {
        // The label names the *local* `<service>.adi` host, which is how the same service is
        // reachable on the node itself.
        let table = routes(&[
            ("nosh", "nosh.adi", None, 8010),
            ("api", "nosh.adi", Some("/api"), 8011),
        ]);
        assert_eq!(
            table.resolve("nosh", "/"),
            Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8010)))
        );
        assert_eq!(
            table.resolve("nosh", "/api/tasks?x=1"),
            Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8011))),
            "the longest matching prefix wins, exactly as at the front door"
        );
        assert_eq!(table.resolve("nothing", "/"), None);
    }

    #[test]
    fn a_multi_label_service_resolves_as_the_host_it_is_on_the_node() {
        // `app.nosh.<node>.n.adi` carries `app.nosh`, which is `app.nosh.adi` over there — a
        // separate service from `nosh.adi`, and neither one is a prefix of the other's routing.
        let table = routes(&[
            ("nosh", "nosh.adi", None, 8010),
            ("app-nosh", "app.nosh.adi", None, 8020),
        ]);
        assert_eq!(
            table.resolve("app.nosh", "/"),
            Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8020)))
        );
        assert_eq!(
            table.resolve("nosh", "/"),
            Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 8010)))
        );
        assert_eq!(
            table.resolve("app", "/"),
            None,
            "`app.adi` is not routed here"
        );
    }

    #[test]
    fn a_grant_names_a_multi_label_service_in_full() {
        let key = some_key();
        let node = StubNode::new(routes(&[("app-nosh", "app.nosh.adi", None, 8020)])).with_peer(
            key,
            peer_named("laptop-a", &["http:app.nosh"], "igor", "pw"),
        );
        let (_, addr) = admit(&node, &key, "app.nosh").expect("granted and routed");
        assert_eq!(addr, SocketAddr::from((Ipv4Addr::LOCALHOST, 8020)));
    }

    // -- C6: the stream, end to end -------------------------------------------------------

    #[tokio::test]
    async fn an_authorized_request_reaches_the_service_with_its_head_verbatim() {
        let key = some_key();
        let (listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)])).with_peer(
            key,
            peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
        );

        let head = get_head("nosh.laptop-b.n.adi", "/dash", &basic("igor", "hunter2"));
        let (reply, upstream) = negotiate_over(&node, key, "nosh", &head).await;

        assert_eq!(reply, vec![HttpStatus::Ok as u8]);
        assert!(upstream.is_some(), "the local service was handed over");

        // Everything except the credential, which verified and so is stripped at the gate rather
        // than handed on (`a_mesh_password_in_authorization_never_reaches_the_service`), plus the
        // sender's identity the gate attaches once it admits the request, and `Connection: close`.
        // Sizing the read to the *original* head would block here for ever: the upstream stays
        // open, so the bytes that were removed never arrive and never EOF either.
        let expected = as_forwarded(
            &head.replace(&basic("igor", "hunter2"), ""),
            "laptop-a",
            "igor",
        );
        let (mut served, _) = listener.accept().await.expect("the service was connected");
        let mut got = vec![0u8; expected.len()];
        served.read_exact(&mut got).await.expect("the head arrived");
        assert_eq!(
            String::from_utf8_lossy(&got),
            expected,
            "the head is forwarded byte for byte — `Host` and target untouched"
        );
        assert_eq!(
            *node.seen.lock().unwrap_or_else(PoisonError::into_inner),
            vec!["laptop-a".to_string()],
            "the admitted, authenticated peer's own nickname is reported seen"
        );
    }

    /// The gate that decides *whether* a request is admitted must also decide whether it counts as
    /// a sighting — a stranger or an unauthenticated peer must never move a node's last-seen time.
    #[tokio::test]
    async fn an_unauthenticated_request_is_never_recorded_as_a_sighting() {
        let key = some_key();
        let (_listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)])).with_peer(
            key,
            peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
        );

        // No credentials at all: admitted by grant, but the 401 gate stops it before identity is
        // ever attached to anything.
        let head = get_head("nosh.laptop-b.n.adi", "/dash", "");
        let (reply, upstream) = negotiate_over(&node, key, "nosh", &head).await;
        assert!(String::from_utf8_lossy(&reply[1..]).starts_with("HTTP/1.1 401"));
        assert!(upstream.is_none());
        assert!(
            node.seen
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .is_empty(),
            "an unauthenticated request must not count as a sighting"
        );
    }

    /// A peer cannot claim someone else's identity by sending the headers itself: whatever it
    /// puts under these names is dropped before the gate's own values are written in.
    #[tokio::test]
    async fn a_peer_cannot_forge_its_own_fleet_identity_headers() {
        let key = some_key();
        let (listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)])).with_peer(
            key,
            peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
        );

        let head = get_head(
            "nosh.laptop-b.n.adi",
            "/dash",
            &format!(
                "X-Adi-Fleet-Node: someone-else\r\nX-Adi-Fleet-User: root\r\n\
                 X-Adi-Fleet-Petname: not-laptop-a\r\n{}",
                basic("igor", "hunter2")
            ),
        );
        let (reply, upstream) = negotiate_over(&node, key, "nosh", &head).await;
        assert_eq!(reply, vec![HttpStatus::Ok as u8]);
        assert!(upstream.is_some());

        let (mut served, _) = listener.accept().await.expect("connected");
        let got = read_head(&mut served).await.expect("the head arrived");
        let got = String::from_utf8_lossy(&got).into_owned();
        assert!(
            got.contains("X-Adi-Fleet-Node: laptop-a\r\n"),
            "the gate's own value wins: {got}"
        );
        assert!(
            got.contains("X-Adi-Fleet-User: igor\r\n"),
            "the gate's own value wins: {got}"
        );
        assert!(
            got.contains("X-Adi-Fleet-Petname: laptop-a\r\n"),
            "the gate's own value wins: {got}"
        );
        assert!(
            !got.contains("someone-else") && !got.contains("root") && !got.contains("not-laptop-a"),
            "nothing the peer sent under these names survives: {got}"
        );
    }

    /// An authenticated request for `app` whose head is exactly `size` bytes, most of them one
    /// `Cookie` header — which is what makes a real browser's head large.
    fn head_of(size: usize) -> String {
        let credential = mesh_basic("igor", "hunter2");
        let head = |cookie: &str| {
            let extra = format!("{credential}Cookie: {cookie}\r\n");
            get_head("app.laptop-b.n.adi", "/", &extra)
        };
        head(&"c".repeat(size - head("").len()))
    }

    /// The peer [`head_of`] authenticates as, holding the one grant a fresh pairing gets.
    fn paired_peer() -> Peer {
        peer_named("laptop-a", &["http:app"], "igor", "hunter2")
    }

    /// Send `head` from `peer` to a node serving `app`: what the node answered by itself, and
    /// everything the service was sent.
    async fn answered_and_forwarded(peer: Peer, head: &str) -> (String, String) {
        let key = some_key();
        let (listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("app", "app.adi", None, port)])).with_peer(key, peer);
        let (reply, admitted) = negotiate_over(&node, key, "app", head).await;
        assert_eq!(reply[0], HttpStatus::Ok as u8, "the transport worked");

        let service = async {
            let (mut served, _) = listener.accept().await.expect("connected before the head");
            let mut forwarded = Vec::new();
            served
                .read_to_end(&mut forwarded)
                .await
                .expect("read what the service was sent");
            forwarded
        };
        let carrying = async {
            if let Some(admitted) = admitted {
                admitted.carry(tokio::io::sink(), tokio::io::empty()).await;
            }
        };
        let (forwarded, ()) = tokio::join!(service, carrying);
        (
            String::from_utf8_lossy(&reply[1..]).into_owned(),
            String::from_utf8_lossy(&forwarded).into_owned(),
        )
    }

    /// Nothing of the request reached the service, and the peer was told so with `status`.
    fn assert_refused(what: &str, status: &str, (answer, forwarded): (String, String)) {
        assert!(
            forwarded.is_empty(),
            "{what}: {} bytes reached the service: {forwarded:.200}",
            forwarded.len()
        );
        let (head, body) = answer.split_once("\r\n\r\n").expect("a whole response");
        assert!(
            head.starts_with(&format!("HTTP/1.1 {status}\r\n")),
            "{what}: {head}"
        );
        assert!(head.contains("\r\nConnection: close"), "{what}: {head}");
        assert!(
            head.contains(&format!("\r\nContent-Length: {}\r\n", body.len())),
            "{what}: {head}"
        );
    }

    /// `adi-app` reads a request without the identity headers as this machine's own and answers it
    /// as the local superuser. A head with no end can carry none, so whatever credential is in the
    /// part that arrived, none of it may reach the service.
    #[tokio::test]
    async fn a_head_that_never_ends_is_answered_and_not_forwarded() {
        let too_large = head_of(MAX_HEAD + 8 * 1024);
        assert_refused(
            "past the cap",
            "431 Request Header Fields Too Large",
            answered_and_forwarded(paired_peer(), &too_large).await,
        );

        let whole = head_of(1024);
        let cut_short = whole.strip_suffix("\r\n").expect("a blank line");
        assert_refused(
            "stopped before the blank line",
            "400 Bad Request",
            answered_and_forwarded(paired_peer(), cut_short).await,
        );
    }

    /// The other side of the cap: a head `adi-app` itself would read crosses the gateway whole,
    /// and says who sent it.
    #[tokio::test]
    async fn a_large_head_within_the_cap_arrives_whole_with_the_senders_identity() {
        for size in [15 * 1024, 20 * 1024, MAX_HEAD] {
            let head = head_of(size);
            let (answer, forwarded) = answered_and_forwarded(paired_peer(), &head).await;
            assert_eq!(answer, "", "{size}: forwarded, not answered");
            let expected = as_forwarded(
                &head.replace(&mesh_basic("igor", "hunter2"), ""),
                "laptop-a",
                "igor",
            );
            assert!(
                forwarded == expected,
                "{size}: {} bytes arrived, not {}: {forwarded:.200}",
                forwarded.len(),
                expected.len()
            );
        }
    }

    /// The gateway takes a sender's identity headers out by name. A service that repairs a
    /// malformed line into the header it resembles would read a petname from it that the gateway
    /// never vouched for, so a head with one goes no further.
    #[tokio::test]
    async fn a_malformed_head_is_answered_and_not_forwarded() {
        let credential = mesh_basic("igor", "hunter2");
        // Everything `str::trim` takes off either end of a name. A CR or an LF among them is a bare
        // one, and a leading space or tab continues the line above it.
        let padded = ('\0'..=char::MAX)
            .filter(|c| c.is_whitespace())
            .flat_map(|c| {
                [
                    format!("X-Adi-Fleet-Petname{c}: other"),
                    format!("{c}X-Adi-Fleet-Petname: other"),
                ]
            });
        let lines = [
            // JavaScript's `trim` takes this one off too, and C ends a string at the next.
            "X-Adi-Fleet-Petname\u{feff}: other",
            "X-Adi-Fleet-Petname\0: other",
            "X-Adi-Fleet Petname: other",
            "X-Adi-Fleet-Petname",
            ": other",
            "X-Note: a\nX-Adi-Fleet-Petname: other",
            "X-Note: a\rX-Adi-Fleet-Petname: other",
            "X-Note: a\0",
        ];
        let heads = padded
            .chain(lines.map(str::to_string))
            .map(|line| {
                let extra = format!("{credential}{line}\r\n");
                get_head("app.laptop-b.n.adi", "/", &extra)
            })
            .chain([
                // Continues the last header the gateway writes, which is the petname.
                format!("GET / HTTP/1.1\r\n -2\r\nHost: app.laptop-b.n.adi\r\n{credential}\r\n"),
                format!("GET / HTTP/1.1\nHost: app.laptop-b.n.adi\r\n{credential}\r\n"),
                format!("GET /\0 HTTP/1.1\r\nHost: app.laptop-b.n.adi\r\n{credential}\r\n"),
                // Taking the credential out would take the end of this head with it.
                format!("GET / HTTP/1.1\r\nHost: app.laptop-b.n.adi\n{credential}\r\n"),
            ]);
        for head in heads {
            assert_refused(
                &format!("{head:?}"),
                "400 Bad Request",
                answered_and_forwarded(paired_peer(), &head).await,
            );
        }
    }

    /// What refusing malformed heads must not cost anybody: these arrive byte for byte, but for
    /// what they say about the connection.
    #[tokio::test]
    async fn a_well_formed_head_arrives_whole_with_the_senders_identity() {
        let credential = mesh_basic("igor", "hunter2");
        for (what, headers, body) in [
            (
                "a browser loading a page",
                "Connection: keep-alive\r\nCache-Control: max-age=0\r\n\
                 sec-ch-ua: \"Chromium\";v=\"142\", \"Not_A Brand\";v=\"99\"\r\n\
                 sec-ch-ua-mobile: ?0\r\nUpgrade-Insecure-Requests: 1\r\n\
                 User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/142.0.0.0\r\n\
                 Accept: text/html,application/xhtml+xml;q=0.9,*/*;q=0.8\r\n\
                 Accept-Language: uk-UA,uk;q=0.9\r\nCookie: a=1; b=\"x: y\"\r\n",
                "",
            ),
            (
                "a WebSocket handshake",
                "Connection: Upgrade\r\nUpgrade: websocket\r\n\
                 Origin: http://app.laptop-b.n.adi\r\nSec-WebSocket-Version: 13\r\n\
                 Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\
                 Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n",
                "",
            ),
            (
                "UTF-8 in a value",
                "X-Adi-Filename: \u{437}\u{432}\u{456}\u{442}\u{a0}\u{2014} caf\u{e9}.pdf\r\n",
                "",
            ),
            (
                "an empty value, and a name made of every kind of token character",
                "X-Empty:\r\n!#$%&'*+-.^_`|~09AZaz:1\r\n",
                "",
            ),
            (
                "a body with everything a head may not have",
                "Content-Length: 52\r\n",
                "\n\0\r X-Adi-Fleet-Petname : a\r\n\r\nno colon\r\n: no name\r\n",
            ),
        ] {
            let extra = format!("{credential}{headers}");
            let request = get_head("app.laptop-b.n.adi", "/", &extra) + body;
            let (answer, forwarded) = answered_and_forwarded(paired_peer(), &request).await;
            assert_eq!(answer, "", "{what}: forwarded, not answered");
            let kept = request
                .replace(&credential, "")
                .replace("Connection: keep-alive\r\n", "")
                .replace("Connection: Upgrade\r\n", "");
            let expected = if what == "a WebSocket handshake" {
                as_handshake(&kept, "laptop-a", "igor")
            } else {
                as_forwarded(&kept, "laptop-a", "igor")
            };
            assert_eq!(forwarded, expected, "{what}");
        }
    }

    /// Naming a header twice is well-formed, so these are for the strip to take out: every copy,
    /// in any case, wherever it stands. So is writing `_` or `.` for the dashes of its name, which
    /// makes no difference to PHP, and with `_` none to an application that reads CGI variables.
    #[tokio::test]
    async fn every_copy_of_an_identity_header_gives_way_to_the_gateways_own() {
        let copies = "X-Adi-Fleet-Petname: other\r\nx-adi-fleet-petname:other\r\n\
                      X-ADI-FLEET-PETNAME:\tother\r\nx-adi-fleet-node: other\r\n\
                      X-Adi-Fleet-Node:other\r\nX-Adi-Fleet-User: other\r\n\
                      x-Adi-fleet-User: other\r\nX_Adi_Fleet_Petname: other\r\n\
                      X-Adi-Fleet_Petname: other\r\nX.Adi.Fleet.Petname: other\r\n\
                      x_adi_fleet_node: other\r\nX.Adi-Fleet_User: other\r\n";
        let request = |credential: &str, copies: &str| {
            format!(
                "GET / HTTP/1.1\r\n{copies}Host: app.laptop-b.n.adi\r\n{credential}{copies}\r\n"
            )
        };
        let sent = request(&mesh_basic("igor", "hunter2"), copies);
        let (answer, forwarded) = answered_and_forwarded(paired_peer(), &sent).await;
        assert_eq!(answer, "", "forwarded, not answered");
        assert_eq!(
            forwarded,
            as_forwarded(&request("", ""), "laptop-a", "igor")
        );
    }

    /// A head that arrived whole can still fail to take the identity, and failing has to mean the
    /// request is refused: a service cannot tell "not attached" from "nobody to attach".
    #[tokio::test]
    async fn a_request_the_identity_cannot_be_attached_to_is_not_forwarded() {
        // A nickname is whatever the peer declared at pairing and a username whatever the minting
        // side chose, and neither is held to being a label. A line break in one would end the head
        // above the petname.
        let mut by_nickname = paired_peer();
        by_nickname.record.nickname = "laptop-a\r\n\r\n".to_string();
        let mut by_petname = paired_peer();
        by_petname.petname = "laptop-a\r\n\r\n".to_string();
        let by_user = peer_named("laptop-a", &["http:app"], "igor\r\n\r\n", "hunter2");
        let user_head = get_head(
            "app.laptop-b.n.adi",
            "/",
            &mesh_basic("igor\r\n\r\n", "hunter2"),
        );
        for (what, peer, head) in [
            ("a nickname with a line break", by_nickname, head_of(1024)),
            ("a petname with a line break", by_petname, head_of(1024)),
            ("a username with a line break", by_user, user_head),
        ] {
            assert_refused(
                what,
                "400 Bad Request",
                answered_and_forwarded(peer, &head).await,
            );
        }
    }

    /// Where a request ends is where the identity it carries ends too. A service that found the end
    /// earlier would read the rest of the body as a request from whoever it names.
    #[tokio::test]
    async fn a_request_with_no_certain_end_is_answered_and_not_forwarded() {
        for framing in [
            "Content-Length: 4\r\nTransfer-Encoding: chunked\r\n",
            "Content-Length: 4\r\nContent-Length: 0\r\n",
            "Transfer-Encoding: gzip\r\n",
        ] {
            let extra = format!("{}{framing}", mesh_basic("igor", "hunter2"));
            let request = get_head("app.laptop-b.n.adi", "/", &extra) + "0\r\n\r\n";
            assert_refused(
                framing,
                "400 Bad Request",
                answered_and_forwarded(paired_peer(), &request).await,
            );
        }
    }

    /// `h2c` is HTTP again, with a head for every request and none of them read here, so a service
    /// that would switch to it is not told that it may.
    #[tokio::test]
    async fn an_offer_to_switch_to_anything_but_a_websocket_is_taken_out() {
        for protocols in ["h2c", "websocket, h2c", "TLS/1.2"] {
            let extra = |credential: &str, offer: &str| {
                format!("{credential}{offer}HTTP2-Settings: AAMAAABkAAQAAP__\r\n")
            };
            let offer = format!("Connection: Upgrade, HTTP2-Settings\r\nUpgrade: {protocols}\r\n");
            let request = |extra: &str| get_head("app.laptop-b.n.adi", "/", extra);
            let sent = request(&extra(&mesh_basic("igor", "hunter2"), &offer));
            let (answer, forwarded) = answered_and_forwarded(paired_peer(), &sent).await;
            assert_eq!(answer, "", "{protocols}: forwarded, not answered");
            assert_eq!(
                forwarded,
                as_forwarded(&request(&extra("", "")), "laptop-a", "igor"),
                "{protocols}"
            );
        }
    }

    #[tokio::test]
    async fn a_deep_fleet_host_reaches_its_service_end_to_end() {
        // The whole path for `app.nosh.<node>.n.adi`, from the name the browser typed: split it
        // the way the calling side does, put *that* on the wire, and let the node resolve it.
        let key = some_key();
        let (listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[
            ("nosh", "nosh.adi", None, 1),
            ("app-nosh", "app.nosh.adi", None, port),
        ]))
        .with_peer(
            key,
            peer_named("laptop-a", &["http:app.nosh"], "igor", "hunter2"),
        );

        let host = "app.nosh.laptop-b.n.adi";
        let (service, petname) = protocol::parse_fleet_host(host).expect("a fleet host");
        assert_eq!(
            (service.as_str(), petname.as_str()),
            ("app.nosh", "laptop-b")
        );

        let head = get_head(host, "/", &basic("igor", "hunter2"));
        let (reply, upstream) = negotiate_over(&node, key, &service, &head).await;

        assert_eq!(reply, vec![HttpStatus::Ok as u8]);
        assert!(upstream.is_some(), "the local service was handed over");

        // Minus the credential, plus the sender's identity and `Connection: close` — see
        // `an_authorized_request_reaches_the_service_with_its_head_verbatim`.
        let expected = as_forwarded(
            &head.replace(&basic("igor", "hunter2"), ""),
            "laptop-a",
            "igor",
        );
        let (mut served, _) = listener.accept().await.expect("the service was connected");
        let mut got = vec![0u8; expected.len()];
        served.read_exact(&mut got).await.expect("the head arrived");
        assert_eq!(String::from_utf8_lossy(&got), expected);
    }

    #[tokio::test]
    async fn a_request_without_credentials_gets_a_401_on_an_ok_stream() {
        let key = some_key();
        let (listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)])).with_peer(
            key,
            peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
        );

        let head = get_head("nosh.laptop-b.n.adi", "/", "");
        let (reply, upstream) = negotiate_over(&node, key, "nosh", &head).await;

        assert_eq!(reply[0], HttpStatus::Ok as u8, "the transport worked");
        let text = String::from_utf8_lossy(&reply[1..]).to_string();
        assert!(text.starts_with("HTTP/1.1 401 Unauthorized"), "{text}");
        assert!(
            text.contains(r#"WWW-Authenticate: Basic realm="laptop-b""#),
            "the challenge names the node: {text}"
        );
        assert!(upstream.is_none(), "nothing is spliced to the service");

        // The service saw the connection open and close without a byte of the request.
        let (mut served, _) = listener.accept().await.expect("connected before the gate");
        let mut sink = [0u8; 64];
        let read = tokio::time::timeout(Duration::from_millis(200), served.read(&mut sink))
            .await
            .expect("the upstream was dropped, so it sees EOF promptly")
            .expect("read");
        assert_eq!(read, 0, "the head never reached the service");
    }

    #[tokio::test]
    async fn a_wrong_password_is_challenged_too() {
        let key = some_key();
        let (_listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)])).with_peer(
            key,
            peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
        );

        let head = get_head("nosh.laptop-b.n.adi", "/", &basic("igor", "wrong"));
        let (reply, upstream) = negotiate_over(&node, key, "nosh", &head).await;
        assert!(String::from_utf8_lossy(&reply[1..]).starts_with("HTTP/1.1 401"));
        assert!(upstream.is_none());
    }

    #[tokio::test]
    async fn an_upgrade_request_is_gated_like_any_other() {
        // A WebSocket handshake is an ordinary request until the `101`, so it is gated by *not*
        // making an exception for it.
        let key = some_key();
        let (_listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)])).with_peer(
            key,
            peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
        );

        let head = get_head(
            "nosh.laptop-b.n.adi",
            "/ws",
            "Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\n",
        );
        let (reply, upstream) = negotiate_over(&node, key, "nosh", &head).await;
        assert!(String::from_utf8_lossy(&reply[1..]).starts_with("HTTP/1.1 401"));
        assert!(upstream.is_none());
    }

    #[tokio::test]
    async fn a_refused_peer_never_reaches_a_local_socket() {
        let (listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)]));

        let head = get_head("nosh.laptop-b.n.adi", "/", &basic("igor", "hunter2"));
        let (reply, upstream) = negotiate_over(&node, some_key(), "nosh", &head).await;

        assert_eq!(reply, vec![HttpStatus::NotAuthorized as u8]);
        assert!(upstream.is_none());
        let accepted = tokio::time::timeout(Duration::from_millis(100), listener.accept()).await;
        assert!(accepted.is_err(), "the service was never connected to");
    }

    /// The counterpart to the on-demand tests below: a service nobody supervises on demand keeps
    /// the honest refusal it always had — [`StubNode::wanted`] answers [`Wanted::No`] by default,
    /// so this is unaffected by any of the demand wiring.
    #[tokio::test]
    async fn a_service_whose_port_is_dead_is_upstream_unavailable() {
        let key = some_key();
        let port = dead_port().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)])).with_peer(
            key,
            peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
        );

        let head = get_head("nosh.laptop-b.n.adi", "/", &basic("igor", "hunter2"));
        let (reply, upstream) = negotiate_over(&node, key, "nosh", &head).await;
        assert_eq!(reply, vec![HttpStatus::UpstreamUnavailable as u8]);
        assert!(upstream.is_none());
    }

    /// The bug this whole change exists for: a dashboard idle-stopped on another fleet machine
    /// used to show `UpstreamUnavailable` — the mesh's "node refused the request" page — instead
    /// of the same holding page the front door shows for exactly this locally. This asserts the
    /// node's own answer: `HttpStatus::Ok` on the transport, then an ordinary `503` carrying
    /// `adi_hive::notfound::starting` — no new wire status, so an old viewer needs no update.
    #[tokio::test]
    async fn an_on_demand_service_that_is_still_starting_gets_the_holding_page_not_a_refusal() {
        let key = some_key();
        let port = dead_port().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)]))
            .with_peer(
                key,
                peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
            )
            .with_wanted("nosh", "/", Wanted::Here);

        let head = get_head("nosh.laptop-b.n.adi", "/", &basic("igor", "hunter2"));
        let (reply, upstream) = negotiate_over(&node, key, "nosh", &head).await;

        assert_eq!(reply[0], HttpStatus::Ok as u8, "the transport worked");
        let text = String::from_utf8_lossy(&reply[1..]).to_string();
        assert!(
            text.starts_with("HTTP/1.1 503 Service Unavailable\r\n"),
            "{text}"
        );
        assert!(text.contains("Retry-After:"), "{text}");
        assert!(text.contains("Starting this service for you"), "{text}");
        assert!(
            upstream.is_none(),
            "nothing to splice: the service never came up"
        );
        assert_eq!(
            *node.woken.lock().unwrap_or_else(PoisonError::into_inner),
            Vec::<String>::new(),
            "a service this hive supervises itself needs no wake left for another hive"
        );
    }

    /// The other half of `Wanted`: a service supervised by a *different* hive gets its wake
    /// written to the shared file, not started in-process — [`NodeSide::wake_now`] is what
    /// carries that across a split install (`crates/adi-hive/src/shared.rs`).
    #[tokio::test]
    async fn an_on_demand_service_supervised_elsewhere_is_woken_through_the_shared_file() {
        let key = some_key();
        let port = dead_port().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)]))
            .with_peer(
                key,
                peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
            )
            .with_wanted("nosh", "/", Wanted::Elsewhere("nosh.adi".to_string()));

        let head = get_head("nosh.laptop-b.n.adi", "/", &basic("igor", "hunter2"));
        let (reply, upstream) = negotiate_over(&node, key, "nosh", &head).await;

        let text = String::from_utf8_lossy(&reply[1..]).to_string();
        assert!(
            text.starts_with("HTTP/1.1 503 Service Unavailable\r\n"),
            "{text}"
        );
        assert!(upstream.is_none());
        assert_eq!(
            *node.woken.lock().unwrap_or_else(PoisonError::into_inner),
            vec!["nosh.adi".to_string()],
            "the refused connect outranks whatever phase was last published"
        );
    }

    /// The auth gate still runs first even when the service is starting: an unauthenticated peer
    /// must learn nothing about whether a service is up, starting, or asleep, so it gets the same
    /// `401` it always did rather than the holding page.
    #[tokio::test]
    async fn an_unauthenticated_peer_is_401_even_for_a_starting_on_demand_service() {
        let key = some_key();
        let port = dead_port().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)]))
            .with_peer(
                key,
                peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
            )
            .with_wanted("nosh", "/", Wanted::Here);

        let head = get_head("nosh.laptop-b.n.adi", "/", "");
        let (reply, upstream) = negotiate_over(&node, key, "nosh", &head).await;

        assert_eq!(reply[0], HttpStatus::Ok as u8, "the transport worked");
        let text = String::from_utf8_lossy(&reply[1..]).to_string();
        assert!(
            text.starts_with("HTTP/1.1 401"),
            "the auth gate runs before the holding page: {text}"
        );
        assert!(!text.contains("Starting"), "{text}");
        assert!(upstream.is_none());
        assert!(
            node.seen
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .is_empty(),
            "an unauthenticated request is never a sighting, on-demand or not"
        );
    }

    /// The other half of the bug: a dashboard viewed over the mesh must not be idle-stopped out
    /// from under the person using it. A successful request has to *ask* demand — that single
    /// call is what stamps the activity keeping the service alive in the real [`Gateway`].
    #[tokio::test]
    async fn a_successful_request_asks_demand_which_is_what_stamps_its_activity() {
        let key = some_key();
        let (_listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, port)])).with_peer(
            key,
            peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
        );

        let head = get_head("nosh.laptop-b.n.adi", "/dash", &basic("igor", "hunter2"));
        let (_, upstream) = negotiate_over(&node, key, "nosh", &head).await;
        assert!(upstream.is_some(), "the service was up and reachable");

        assert!(
            node.asked
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .contains(&("nosh".to_string(), "/".to_string())),
            "negotiate must ask demand about the route the request landed on"
        );
    }

    #[tokio::test]
    async fn an_unknown_service_is_refused_before_anything_is_connected() {
        let key = some_key();
        let node = StubNode::new(routes(&[("nosh", "nosh.adi", None, 8010)]))
            .with_peer(key, peer_named("laptop-a", &["http:*"], "igor", "hunter2"));

        let head = get_head("ghost.laptop-b.n.adi", "/", &basic("igor", "hunter2"));
        let (reply, upstream) = negotiate_over(&node, key, "ghost", &head).await;
        assert_eq!(reply, vec![HttpStatus::ServiceUnknown as u8]);
        assert!(upstream.is_none());
    }

    #[tokio::test]
    async fn a_path_prefixed_request_reaches_the_backend_not_the_frontend() {
        // One origin per dashboard has to hold over the mesh too, or a page
        // that works under `nosh.adi` would 404 its own `/api` under `nosh.laptop-b.n.adi`.
        let key = some_key();
        let (frontend, frontend_port) = idle_upstream().await;
        let (backend, backend_port) = idle_upstream().await;
        let node = StubNode::new(routes(&[
            ("frontend", "nosh.adi", None, frontend_port),
            ("backend", "nosh.adi", Some("/api"), backend_port),
        ]))
        .with_peer(
            key,
            peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
        );

        // `Accept` rides along as the header that is neither the credential nor about connection
        // reuse, so this still pins that an ordinary header crosses the gate untouched.
        let head = get_head(
            "nosh.laptop-b.n.adi",
            "/api/tasks",
            &format!("{}Accept: application/json\r\n", basic("igor", "hunter2")),
        );
        let (reply, admitted) = negotiate_over(&node, key, "nosh", &head).await;
        assert_eq!(reply, vec![HttpStatus::Ok as u8]);
        assert!(admitted.is_some(), "the backend was handed over");

        let (mut served, _) = backend.accept().await.expect("the backend was connected");
        let got = read_head(&mut served).await.expect("the head arrived");
        let got = String::from_utf8_lossy(&got).into_owned();
        assert!(
            got.starts_with(
                "GET /api/tasks HTTP/1.1\r\n\
                 X-Adi-Fleet-Node: laptop-a\r\nX-Adi-Fleet-User: igor\r\n\
                 X-Adi-Fleet-Petname: laptop-a\r\n\
                 Host: nosh.laptop-b.n.adi\r\n"
            ),
            "the request line and `Host` stay untouched: {got}"
        );
        assert!(
            got.contains("Accept: application/json\r\n"),
            "and so does every header that is neither the credential nor about connection \
             reuse: {got}"
        );
        assert!(
            !got.contains("Authorization:"),
            "the credential verified, so it is this machine's mesh password and the gate keeps \
             it rather than handing it to the service: {got}"
        );
        assert!(
            got.contains("Connection: close\r\n"),
            "the one rewrite: this connection carries this request and no other, or the page's \
             next `/api` call would ride it to the frontend — {got}"
        );
        // The frontend was only probed (the fallback route) and dropped, never written to.
        let (mut probed, _) = frontend.accept().await.expect("probed");
        let mut sink = [0u8; 8];
        assert_eq!(probed.read(&mut sink).await.expect("read"), 0);
    }

    #[tokio::test]
    async fn a_websocket_handshake_is_not_told_to_close() {
        // Past its handshake a WebSocket stops being a sequence of requests and belongs to one
        // upstream by definition. Telling it to close would break the very connection the client is
        // trying to keep.
        let key = some_key();
        let (frontend, frontend_port) = idle_upstream().await;
        let (_backend, backend_port) = idle_upstream().await;
        let node = StubNode::new(routes(&[
            ("frontend", "nosh.adi", None, frontend_port),
            ("backend", "nosh.adi", Some("/api"), backend_port),
        ]))
        .with_peer(
            key,
            peer_named("laptop-a", &["http:nosh"], "igor", "hunter2"),
        );

        let head = get_head(
            "nosh.laptop-b.n.adi",
            "/live",
            &format!(
                "{}Upgrade: websocket\r\nConnection: Upgrade\r\n",
                basic("igor", "hunter2")
            ),
        );
        let (_, admitted) = negotiate_over(&node, key, "nosh", &head).await;
        assert!(
            admitted.expect("handed over").upgrade,
            "an upgrade keeps its connection"
        );

        // The credential is stripped at the gate like any other verified one; what this test is
        // about is that `Connection` says `Upgrade` instead of being rewritten to `close`.
        let expected = as_handshake(
            &head
                .replace(&basic("igor", "hunter2"), "")
                .replace("Connection: Upgrade\r\n", ""),
            "laptop-a",
            "igor",
        );
        let (mut served, _) = frontend.accept().await.expect("connected");
        let mut got = vec![0u8; expected.len()];
        served.read_exact(&mut got).await.expect("the head arrived");
        assert_eq!(
            String::from_utf8_lossy(&got),
            expected,
            "nothing else in the head of an upgrade is touched"
        );
    }

    /// A proxy drops the headers that `Connection` names, so a peer that named the identity there
    /// would reach the application behind one as nobody, which `adi-app` takes for this machine
    /// itself.
    #[tokio::test]
    async fn a_peer_cannot_name_the_identity_as_a_header_for_a_proxy_to_drop() {
        let credential = mesh_basic("igor", "hunter2");
        let identity = "X-Adi-Fleet-Node, X-Adi-Fleet-User, X-Adi-Fleet-Petname";
        let handshake = "Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n";
        for connection in [
            // What Firefox sends, and what a client may leave out.
            "Connection: keep-alive, Upgrade\r\n".to_string(),
            String::new(),
            format!("Connection: Upgrade, {identity}\r\n"),
            format!("Connection: Upgrade\r\nconnection:{identity}\r\n"),
        ] {
            for (headers, forwarded_as) in [
                (handshake, as_handshake as fn(&str, &str, &str) -> String),
                ("Accept: */*\r\n", as_forwarded),
            ] {
                let extra = format!("{credential}{connection}{headers}");
                let sent = get_head("app.laptop-b.n.adi", "/", &extra);
                let (answer, forwarded) = answered_and_forwarded(paired_peer(), &sent).await;
                assert_eq!(answer, "", "{extra:?}: forwarded, not answered");
                let expected = get_head("app.laptop-b.n.adi", "/", headers);
                assert_eq!(
                    forwarded,
                    forwarded_as(&expected, "laptop-a", "igor"),
                    "{extra:?}"
                );
            }
        }
    }

    /// The password reaches the gate in whichever header it was sent in, and the service behind
    /// the node has no business seeing it in either. This is the case that used to leak: a browser
    /// answering the node's own `401` sends `Authorization` on every request afterwards, and the
    /// node stripped only [`auth::MESH_AUTH_HEADER`].
    #[tokio::test]
    async fn a_mesh_password_in_authorization_never_reaches_the_service() {
        let key = some_key();
        let (listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("app", "app.adi", None, port)])).with_peer(
            key,
            peer_named("laptop-a", &["http:app"], "igor", "hunter2"),
        );

        // Both headers carrying it, which is what a pre-split node's compatibility path produced.
        let head = get_head(
            "app.laptop-b.n.adi",
            "/api/health",
            &format!(
                "{}{}",
                mesh_basic("igor", "hunter2"),
                basic("igor", "hunter2")
            ),
        );
        let (reply, admitted) = negotiate_over(&node, key, "app", &head).await;
        assert_eq!(reply, vec![HttpStatus::Ok as u8], "it authenticates");
        assert!(admitted.is_some(), "and is handed over");

        let (mut served, _) = listener.accept().await.expect("connected");
        let got = read_head(&mut served).await.expect("the head arrived");
        let got = String::from_utf8_lossy(&got).into_owned();
        assert!(
            !got.to_ascii_lowercase().contains("authorization:"),
            "neither header reaches the service: {got}"
        );
        assert!(
            got.starts_with(
                "GET /api/health HTTP/1.1\r\n\
                 X-Adi-Fleet-Node: laptop-a\r\nX-Adi-Fleet-User: igor\r\n\
                 X-Adi-Fleet-Petname: laptop-a\r\n\
                 Host: app.laptop-b.n.adi\r\n"
            ),
            "and nothing else about the head changed: {got}"
        );
    }

    /// The other half of the same decision: an `Authorization` that does not verify is not the
    /// mesh's, so it is not the mesh's to remove. A fronted app authenticating its own callers is
    /// the reason [`auth::MESH_AUTH_HEADER`] exists at all.
    #[tokio::test]
    async fn an_apps_own_bearer_token_reaches_the_service_untouched() {
        let key = some_key();
        let (listener, port) = idle_upstream().await;
        let node = StubNode::new(routes(&[("app-nosh", "app.nosh.adi", None, port)])).with_peer(
            key,
            peer_named("laptop-a", &["http:app.nosh"], "igor", "hunter2"),
        );

        let head = get_head(
            "app.nosh.laptop-b.n.adi",
            "/_v2/companies",
            &format!(
                "{}Authorization: Bearer app.jwt.token\r\n",
                mesh_basic("igor", "hunter2")
            ),
        );
        let (reply, admitted) = negotiate_over(&node, key, "app.nosh", &head).await;
        assert_eq!(reply, vec![HttpStatus::Ok as u8]);
        assert!(admitted.is_some());

        let (mut served, _) = listener.accept().await.expect("connected");
        let got = read_head(&mut served).await.expect("the head arrived");
        let got = String::from_utf8_lossy(&got).into_owned();
        assert!(
            got.contains("Authorization: Bearer app.jwt.token\r\n"),
            "the app's own token is left for the app: {got}"
        );
        assert!(
            !got.contains("X-Adi-Authorization"),
            "and the mesh credential still goes no further than the gate: {got}"
        );
    }

    #[test]
    fn the_gate_says_which_header_it_was_that_verified() {
        // The discriminator the strip above turns on, asked of the gate directly: a `Bearer` token
        // verifies as nothing, whichever header holds the password.
        let peer = peer_named("laptop-a", &["http:app"], "igor", "hunter2");
        let head = |extra: &str| get_head("app.laptop-b.n.adi", "/", extra).into_bytes();

        assert_eq!(
            authenticated(&head(&mesh_basic("igor", "hunter2")), &peer),
            Verified {
                mesh: true,
                authorization: false
            }
        );
        assert_eq!(
            authenticated(&head(&basic("igor", "hunter2")), &peer),
            Verified {
                mesh: false,
                authorization: true
            }
        );
        assert_eq!(
            authenticated(
                &head(&format!(
                    "{}Authorization: Bearer app.jwt.token\r\n",
                    mesh_basic("igor", "hunter2")
                )),
                &peer
            ),
            Verified {
                mesh: true,
                authorization: false
            },
            "a token that verifies as nothing is nobody's credential to take away"
        );
        // A stale stored password healed by one typed at the prompt — both headers present, and
        // only the typed one verifies.
        assert_eq!(
            authenticated(
                &head(&format!(
                    "{}{}",
                    mesh_basic("igor", "the-old-one"),
                    basic("igor", "hunter2")
                )),
                &peer
            ),
            Verified {
                mesh: false,
                authorization: true
            }
        );
        assert!(!authenticated(&head(""), &peer).any(), "default-deny");
    }

    // -- C5: the pool ---------------------------------------------------------------------

    #[derive(Debug)]
    struct StubConn {
        alive: AtomicBool,
        relayed: AtomicBool,
    }

    #[derive(Debug, Default)]
    struct CountingDialer {
        dials: AtomicUsize,
        fail: bool,
        delay: Duration,
        /// Whether what it dials comes up relay-only.
        relayed: bool,
    }

    impl CountingDialer {
        fn count(&self) -> usize {
            self.dials.load(Ordering::SeqCst)
        }
    }

    impl Dialer for CountingDialer {
        type Conn = StubConn;

        async fn dial(&self, _peer: EndpointId) -> anyhow::Result<StubConn> {
            self.dials.fetch_add(1, Ordering::SeqCst);
            if !self.delay.is_zero() {
                tokio::time::sleep(self.delay).await;
            }
            anyhow::ensure!(!self.fail, "stub dial failure");
            Ok(StubConn {
                alive: AtomicBool::new(true),
                relayed: AtomicBool::new(self.relayed),
            })
        }

        fn is_usable(&self, conn: &StubConn) -> bool {
            conn.alive.load(Ordering::SeqCst)
        }

        fn is_relay_only(&self, conn: &StubConn) -> bool {
            conn.relayed.load(Ordering::SeqCst)
        }
    }

    #[tokio::test]
    async fn concurrent_callers_to_one_peer_cause_exactly_one_dial() {
        let pool = Arc::new(Pool::new(CountingDialer {
            delay: Duration::from_millis(20),
            ..CountingDialer::default()
        }));
        let peer = some_key();

        let calls: Vec<_> = (0..8)
            .map(|_| {
                let pool = Arc::clone(&pool);
                tokio::spawn(async move { pool.get(peer).await.expect("dialled") })
            })
            .collect();
        let mut conns = Vec::new();
        for call in calls {
            conns.push(call.await.expect("task"));
        }

        assert_eq!(pool.dialer.count(), 1, "the queue behind the first dial");
        assert!(
            conns.windows(2).all(|w| Arc::ptr_eq(&w[0], &w[1])),
            "every caller got the same connection, and streams multiplex over it"
        );
    }

    #[tokio::test]
    async fn a_closed_connection_is_redialled() {
        let pool = Pool::new(CountingDialer::default());
        let peer = some_key();

        let first = pool.get(peer).await.expect("dialled");
        assert_eq!(pool.dialer.count(), 1);
        assert!(
            Arc::ptr_eq(&pool.get(peer).await.expect("reused"), &first),
            "a live connection is handed out again, not re-dialled"
        );
        assert_eq!(pool.dialer.count(), 1);

        first.alive.store(false, Ordering::SeqCst);
        let second = pool.get(peer).await.expect("re-dialled");
        assert_eq!(pool.dialer.count(), 2);
        assert!(!Arc::ptr_eq(&second, &first));
    }

    #[tokio::test]
    async fn a_failed_dial_backs_off_instead_of_spinning() {
        let pool = Pool::with_backoff(
            CountingDialer {
                fail: true,
                ..CountingDialer::default()
            },
            Duration::from_millis(80),
            Duration::from_millis(200),
        );
        let peer = some_key();

        assert!(pool.get(peer).await.is_err(), "the dial fails");
        for _ in 0..5 {
            assert!(pool.get(peer).await.is_err(), "still failing");
        }
        assert_eq!(
            pool.dialer.count(),
            1,
            "a hot retry loop never reaches the network"
        );

        tokio::time::sleep(Duration::from_millis(160)).await;
        assert!(pool.get(peer).await.is_err());
        assert_eq!(
            pool.dialer.count(),
            2,
            "once the backoff expires, it retries"
        );
    }

    #[test]
    fn the_backoff_doubles_and_is_capped() {
        let base = Duration::from_millis(500);
        let cap = Duration::from_secs(30);
        assert_eq!(backoff_delay(0, base, cap), Duration::ZERO);
        assert_eq!(backoff_delay(1, base, cap), base);
        assert_eq!(backoff_delay(2, base, cap), base * 2);
        assert_eq!(backoff_delay(3, base, cap), base * 4);
        assert_eq!(backoff_delay(9, base, cap), cap);
        assert_eq!(backoff_delay(u32::MAX, base, cap), cap, "no overflow wrap");
    }

    /// The network-change recovery (`crate::roam`): a relay-only connection from before the
    /// move is let go, and the next request dials the peer again.
    #[tokio::test]
    async fn a_stale_relay_only_connection_is_retired_and_redialled() {
        let pool = Pool::new(CountingDialer {
            relayed: true,
            ..CountingDialer::default()
        });
        let peer = some_key();
        let first = pool.get(peer).await.expect("dialled");

        assert_eq!(pool.retire_relayed(Instant::now()), 1);
        assert!(
            first.alive.load(Ordering::SeqCst),
            "retired, not closed: a stream still on it runs to the end"
        );
        let second = pool.get(peer).await.expect("re-dialled");
        assert_eq!(pool.dialer.count(), 2);
        assert!(!Arc::ptr_eq(&second, &first));
    }

    /// What the sweep must leave alone: a direct connection, and a relay-only one dialled after
    /// the cut-off — it was dialled on the current network and already had its hole-punch.
    #[tokio::test]
    async fn retiring_spares_direct_and_fresh_connections() {
        let pool = Pool::new(CountingDialer::default());
        let direct = some_key();
        let fresh = some_key();
        pool.get(direct).await.expect("dialled");
        let cutoff = Instant::now();
        let conn = pool.get(fresh).await.expect("dialled");
        conn.relayed.store(true, Ordering::SeqCst);

        assert_eq!(pool.retire_relayed(cutoff), 0);
        pool.get(direct).await.expect("reused");
        pool.get(fresh).await.expect("reused");
        assert_eq!(pool.dialer.count(), 2, "nothing was re-dialled");
    }

    /// A sweep must not turn a peer in backoff into a hot loop, nor clear its failures.
    #[tokio::test]
    async fn retiring_leaves_a_failing_peer_in_backoff() {
        let pool = Pool::with_backoff(
            CountingDialer {
                fail: true,
                relayed: true,
                ..CountingDialer::default()
            },
            Duration::from_secs(30),
            Duration::from_secs(30),
        );
        let peer = some_key();
        assert!(pool.get(peer).await.is_err());

        assert_eq!(pool.retire_relayed(Instant::now()), 0, "nothing pooled");
        assert!(pool.get(peer).await.is_err(), "still backing off");
        assert_eq!(pool.dialer.count(), 1);
    }

    /// A backoff that no test outlasts.
    const HOUR: Duration = Duration::from_secs(60 * 60);

    #[tokio::test]
    async fn clear_backoff_calls_off_the_wait_and_keeps_the_connections() {
        let mut pool = Pool::with_backoff(CountingDialer::default(), HOUR, HOUR);
        let (healthy, failing) = (some_key(), some_key());
        let first = pool.get(healthy).await.expect("dialled");
        pool.dialer.fail = true;
        assert!(pool.get(failing).await.is_err(), "the dial fails");
        let refusal = pool.get(failing).await.expect_err("in backoff").to_string();
        assert!(refusal.starts_with("not dialling"), "{refusal}");

        pool.dialer.fail = false;
        pool.clear_backoff();
        pool.get(failing).await.expect("dialled at once");
        let still = pool.get(healthy).await.expect("reused");
        assert!(Arc::ptr_eq(&still, &first));
        assert_eq!(pool.dialer.count(), 3);
    }

    /// A dial can take half a minute to fail, so a move or a wake finds some in flight. Those began
    /// on the old network as well, and must not bring back the wait that was just called off.
    #[tokio::test]
    async fn a_dial_in_flight_when_the_backoff_is_cleared_does_not_bring_it_back() {
        for wake in [false, true] {
            let dialer = CountingDialer {
                fail: true,
                delay: Duration::from_millis(20),
                ..CountingDialer::default()
            };
            let pool = Pool::with_backoff(dialer, HOUR, HOUR);
            let peer = some_key();
            let (in_flight, ()) = tokio::join!(pool.get(peer), async {
                while pool.dialer.count() == 0 {
                    tokio::task::yield_now().await;
                }
                if wake {
                    pool.retire_all();
                } else {
                    pool.clear_backoff();
                }
            });
            assert!(in_flight.is_err());

            let next = pool.get(peer).await.expect_err("it fails too").to_string();
            assert!(next.starts_with("dialling"), "wake: {wake}, {next}");
            let refusal = pool.get(peer).await.expect_err("in backoff").to_string();
            assert!(
                refusal.starts_with("not dialling"),
                "a dial that began since then counts: {refusal}"
            );
        }
    }

    /// Whether the test called `name` may run its body here: in a process with a home of its own.
    ///
    /// `crate::roam::follow` publishes a ticket under `$HOME`, where the one of the developer's
    /// running daemon is, and `$HOME` belongs to the whole process. So the test is started again,
    /// alone and with a new home, and the answer is `true` there. Here it is `false`, once that
    /// run has passed.
    fn in_a_home_of_its_own(name: &str) -> bool {
        const ALONE: &str = "ADI_MESH_TEST_ALONE";
        if std::env::var_os(ALONE).is_some() {
            return true;
        }
        let home = std::env::temp_dir().join(format!(
            "adi-mesh-home-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).expect("a temp home");
        let ran = std::process::Command::new(std::env::current_exe().expect("this binary"))
            .args(["--exact", name])
            .env(ALONE, "1")
            .env("HOME", &home)
            // An absolute one, from the developer's shell, would lead out of that home.
            .env("ADI_DIR", ".adi")
            .output();
        let _ = std::fs::remove_dir_all(&home);
        let ran = ran.expect("the test starts again");
        let said = String::from_utf8_lossy(&ran.stdout);
        // The count too: a name that matches no test is a success with none run.
        assert!(ran.status.success() && said.contains("1 passed"), "{said}");
        false
    }

    /// The daemon's own follower, over an endpoint whose address changes while a peer is in
    /// backoff: what failed on the old network is no reason to refuse the peer on the new one.
    #[tokio::test]
    async fn a_change_of_network_ends_the_backoff() {
        if !in_a_home_of_its_own("gateway::tests::a_change_of_network_ends_the_backoff") {
            return;
        }
        let endpoint = loopback_endpoint(None).await;
        let mut gateway = Gateway::new(endpoint.clone());
        gateway.pool = Pool::with_backoff(IrohDialer::new(endpoint.clone()), HOUR, HOUR);
        let gateway = Arc::new(gateway);
        let peer = some_key();
        let ask = || async {
            let answer = gateway.pool.get(peer).await;
            answer.expect_err("nobody knows its address").to_string()
        };
        assert!(ask().await.starts_with("dialling"));
        assert!(ask().await.starts_with("not dialling"));

        let (_running, shutdown) = watch::channel(false);
        tokio::spawn(crate::roam::follow(
            endpoint.clone(),
            endpoint.addr(),
            Arc::clone(&gateway),
            watch::channel(false).0,
            shutdown,
        ));
        let new_addr: SocketAddr = "192.0.2.7:51000".parse().expect("an address");
        let ticket = || {
            let token = crate::ticket::published()?;
            Some(crate::ticket::decode(&token).expect("a whole ticket"))
        };
        let a_move = async {
            // The first ticket says that the follower is watching the address,
            while ticket().is_none() {
                tokio::task::yield_now().await;
            }
            endpoint.add_external_addr(new_addr).await;
            // and the first with the new one that it is done with the move.
            while !ticket().is_some_and(|now| now.ip_addrs().any(|ip| *ip == new_addr)) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        };
        tokio::time::timeout(Duration::from_secs(30), a_move)
            .await
            .expect("the follower takes the move in");
        let answer = ask().await;
        assert!(answer.starts_with("dialling"), "{answer}");
    }

    #[test]
    fn relay_only_means_open_paths_and_none_of_them_direct() {
        assert!(relay_only([false]));
        assert!(relay_only([false, false]));
        assert!(!relay_only([false, true]), "a direct path exists");
        assert!(!relay_only([true]));
        assert!(
            !relay_only([]),
            "no open path is a closing connection, not a relayed one"
        );
    }

    #[tokio::test]
    async fn acquire_distinguishes_fresh_from_reused_and_evict_if_same_is_pointer_exact() {
        let pool = Pool::new(CountingDialer::default());
        let peer = some_key();

        let (first, reused) = pool.acquire(peer).await.expect("dialled");
        assert!(!reused, "first call dials fresh");

        let (again, reused) = pool.acquire(peer).await.expect("reused");
        assert!(reused, "second call reuses pooled connection");
        assert!(Arc::ptr_eq(&first, &again));

        assert!(
            pool.evict_if_same(peer, &first).await,
            "evicts the matching stale connection"
        );
        let (second, reused) = pool.acquire(peer).await.expect("re-dialled");
        assert!(!reused, "after eviction, next call dials fresh");
        assert!(!Arc::ptr_eq(&first, &second));
        assert_eq!(pool.dialer.count(), 2);

        assert!(
            !pool.evict_if_same(peer, &first).await,
            "stale pointer from a concurrent caller must not evict the fresh replacement"
        );
        let (still_second, reused) = pool.acquire(peer).await.expect("still reused");
        assert!(reused);
        assert!(Arc::ptr_eq(&second, &still_second));
        assert_eq!(pool.dialer.count(), 2);
    }

    #[tokio::test]
    async fn retire_all_drops_every_connection_and_clears_backoff() {
        let pool = Pool::new(CountingDialer::default());
        let direct = some_key();
        let relayed = some_key();
        let first_direct = pool.get(direct).await.expect("dialled");
        let first_relayed = pool.get(relayed).await.expect("dialled");
        first_relayed.relayed.store(true, Ordering::SeqCst);

        assert_eq!(pool.retire_all(), 2);
        let (second_direct, reused) = pool.acquire(direct).await.expect("re-dialled");
        assert!(!reused);
        assert!(!Arc::ptr_eq(&first_direct, &second_direct));

        // Backoff is also cleared so a peer that failed while entering sleep can re-dial on wake.
        let failing = Pool::with_backoff(
            CountingDialer {
                fail: true,
                ..CountingDialer::default()
            },
            Duration::from_secs(30),
            Duration::from_secs(30),
        );
        let peer = some_key();
        assert!(failing.get(peer).await.is_err());
        assert_eq!(failing.dialer.count(), 1);
        assert_eq!(failing.retire_all(), 0);
        assert!(failing.get(peer).await.is_err());
        assert_eq!(
            failing.dialer.count(),
            2,
            "cleared backoff lets the post-wake request try immediately"
        );
    }

    #[test]
    fn wake_jump_detects_sleep_and_ignores_normal_time_or_backward_clock() {
        let t0_mono = StdInstant::now();
        let t0_wall = SystemTime::UNIX_EPOCH + Duration::from_secs(1_000_000);
        let threshold = Duration::from_secs(10);

        // Normal awake passage: both clocks advance 30s -> no jump.
        assert_eq!(
            wake_jump(
                t0_mono,
                t0_wall,
                t0_mono + Duration::from_secs(30),
                t0_wall + Duration::from_secs(30),
                threshold,
            ),
            None
        );

        // Sleep for 6 minutes: monotonic advances 1s, wall advances 361s -> 360s jump.
        assert_eq!(
            wake_jump(
                t0_mono,
                t0_wall,
                t0_mono + Duration::from_secs(1),
                t0_wall + Duration::from_secs(361),
                threshold,
            ),
            Some(Duration::from_secs(360))
        );

        // Backward NTP adjustment -> no jump.
        assert_eq!(
            wake_jump(
                t0_mono,
                t0_wall,
                t0_mono + Duration::from_secs(5),
                t0_wall - Duration::from_secs(60),
                threshold,
            ),
            None
        );
    }

    // -- head parsing ---------------------------------------------------------------------

    #[tokio::test]
    async fn read_head_stops_at_the_blank_line() {
        let request = b"GET / HTTP/1.1\r\nHost: nosh.laptop-b.n.adi\r\n\r\nbody-bytes";
        let mut cursor = std::io::Cursor::new(request.to_vec());
        let head = read_head(&mut cursor).await.expect("read");
        assert!(
            head.starts_with(b"GET / HTTP/1.1\r\n"),
            "the head is returned as it arrived"
        );
        assert_eq!(
            header_value(&head, "host").as_deref(),
            Some("nosh.laptop-b.n.adi")
        );
    }

    #[test]
    fn the_host_header_is_matched_case_insensitively_and_the_request_line_skipped() {
        let head = b"GET /x HTTP/1.1\r\nhOsT:  app.laptop-b.n.adi \r\nAccept: */*\r\n\r\n";
        assert_eq!(
            header_value(head, "host").as_deref(),
            Some("app.laptop-b.n.adi")
        );
        assert_eq!(header_value(head, "x-missing"), None);
        assert_eq!(request_target(head).as_deref(), Some("/x"));
    }

    #[test]
    fn a_truncated_request_line_yields_no_target() {
        assert_eq!(request_target(b"GET /x\r\nHost: a.b.n.adi\r\n\r\n"), None);
    }

    // -- the credential this machine already holds -----------------------------------------

    /// A store holding one node's credential, so the decision can be exercised with nothing bound.
    #[derive(Debug)]
    struct Held(&'static str, String);

    impl NodeCredentials for Held {
        fn authorization(&self, node: &str) -> Option<String> {
            (node == self.0).then(|| self.1.clone())
        }
    }

    fn held() -> Arc<dyn NodeCredentials> {
        Arc::new(Held("laptop-b", "Basic held".to_string()))
    }

    /// An endpoint on loopback alone — no relay, no discovery, no port mapping — that already
    /// knows how to reach `known`.
    async fn loopback_endpoint(known: Option<iroh::EndpointAddr>) -> Endpoint {
        Endpoint::builder(iroh::endpoint::presets::Minimal)
            .clear_ip_transports()
            .bind_addr(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
            .expect("a loopback address")
            .portmapper_config(iroh::endpoint::PortmapperConfig::Disabled)
            .address_lookup(iroh::address_lookup::MemoryLookup::from_endpoint_info(
                known,
            ))
            .alpns(vec![protocol::HTTP_ALPN.to_vec()])
            .bind()
            .await
            .expect("bind a loopback endpoint")
    }

    /// Where a [`loopback_endpoint`] can be dialled.
    fn addr_of(endpoint: &Endpoint) -> iroh::EndpointAddr {
        endpoint
            .bound_sockets()
            .into_iter()
            .fold(iroh::EndpointAddr::new(endpoint.id()), |addr, socket| {
                addr.with_ip_addr(socket)
            })
    }

    /// Be a node at `endpoint` that lets [`paired_peer`], holding `key`, have the `app` at `port`.
    fn serve_app(endpoint: Endpoint, key: EndpointId, port: u16) {
        let node =
            StubNode::new(routes(&[("app", "app.adi", None, port)])).with_peer(key, paired_peer());
        tokio::spawn(async move {
            let incoming = endpoint.accept().await.expect("a connection arrives");
            let conn = incoming.await.expect("the handshake completes");
            serve_peer(conn, Arc::new(node)).await;
        });
    }

    /// A calling side paired with `node` as `laptop-b`, and holding the password
    /// [`paired_peer`] is checked against there.
    async fn calling_side(node: iroh::EndpointAddr) -> Arc<Gateway> {
        let mut registry = FleetRegistry::default();
        let _ = registry.pair(&node.id, "laptop-b");
        let credential = basic("igor", "hunter2");
        let credential = credential.trim_end().strip_prefix("Authorization: ");
        let endpoint = loopback_endpoint(Some(node)).await;
        Arc::new(Gateway {
            local_key: endpoint.id(),
            realm: Snapshot::new("laptop-a".to_string()),
            registry: Snapshot::new(registry),
            routes: Snapshot::new(Routes::default()),
            pool: Pool::new(IrohDialer { endpoint }),
            credentials: Some(Arc::new(Held(
                "laptop-b",
                credential.expect("a Basic credential").to_string(),
            ))),
            demand: Arc::new(Demand::new(None, None)),
        })
    }

    /// What a browser is answered when it sends `request` to the calling side's port.
    async fn browse(gateway: &Arc<Gateway>, request: &str) -> String {
        let (listener, port) = idle_upstream().await;
        let mut browser = TcpStream::connect((Ipv4Addr::LOCALHOST, port))
            .await
            .expect("connect");
        let (accepted, _) = listener.accept().await.expect("accept");
        let gateway = Arc::clone(gateway);
        let handling = tokio::spawn(async move { handle_client(accepted, &gateway).await });

        browser
            .write_all(request.as_bytes())
            .await
            .expect("send the request");
        let mut answer = Vec::new();
        tokio::time::timeout(Duration::from_secs(20), browser.read_to_end(&mut answer))
            .await
            .expect("an answer within the timeout")
            .expect("read the answer");
        drop(browser);
        handling
            .await
            .expect("the handler did not panic")
            .expect("the connection ended cleanly");
        String::from_utf8_lossy(&answer).into_owned()
    }

    /// Both sides on one large head, from the browser's socket to the service's: the calling side
    /// has to read all of it to attach the stored password, without which the node prompts for one,
    /// and the node has to read all of it to attach the sender.
    #[tokio::test]
    async fn a_browser_with_more_than_16_kib_of_cookies_is_let_in_by_the_stored_password() {
        let node_ep = loopback_endpoint(None).await;
        let gateway = calling_side(addr_of(&node_ep)).await;
        let (listener, port) = idle_upstream().await;
        serve_app(node_ep, gateway.local_key(), port);
        let service = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("connected");
            let head = read_head(&mut sock).await.expect("read the head");
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await
                .expect("answer");
            String::from_utf8_lossy(&head).into_owned()
        });

        let sent = head_of(20 * 1024).replace(&mesh_basic("igor", "hunter2"), "");
        let answer = browse(&gateway, &sent).await;
        assert!(answer.starts_with("HTTP/1.1 200 OK\r\n"), "{answer:.200}");
        assert!(answer.ends_with("\r\n\r\nok"), "{answer:.200}");
        let forwarded = service.await.expect("the service answered");
        assert!(
            forwarded == as_forwarded(&sent, "laptop-a", "igor"),
            "{} bytes arrived: {forwarded:.200}",
            forwarded.len()
        );
    }

    /// A stream from [`paired_peer`] that a node serving `app` at `port` has let in.
    ///
    /// The endpoint and the connection come along because the stream ends with either.
    async fn admitted_stream(port: u16) -> (Endpoint, Connection, SendStream, RecvStream) {
        let node_ep = loopback_endpoint(None).await;
        let node_addr = addr_of(&node_ep);
        let peer_ep = loopback_endpoint(Some(node_addr.clone())).await;
        serve_app(node_ep, peer_ep.id(), port);

        let conn = peer_ep
            .connect(node_addr, protocol::HTTP_ALPN)
            .await
            .expect("dial the node");
        let (mut send, mut recv) = conn.open_bi().await.expect("open a stream");
        protocol::write_http_request(&mut send, "app")
            .await
            .expect("write the frame");
        let status = protocol::read_http_status(&mut recv)
            .await
            .expect("a status byte");
        assert_eq!(status, HttpStatus::Ok);
        (peer_ep, conn, send, recv)
    }

    /// The identity is written into one head, so a second request on the same stream would reach
    /// the service with whatever its sender wrote there: another machine's petname, or none, which
    /// `adi-app` reads as this machine itself. The service here is one that goes on reading requests
    /// whatever it is told about the connection, as Bun's does.
    #[tokio::test]
    async fn a_second_request_on_one_stream_never_reaches_the_service() {
        let (listener, port) = idle_upstream().await;
        let service = tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("connected");
            let mut got = read_head(&mut sock).await.expect("read the request");
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await
                .expect("answer");
            sock.read_to_end(&mut got)
                .await
                .expect("read what else comes");
            String::from_utf8_lossy(&got).into_owned()
        });

        let credential = mesh_basic("igor", "hunter2");
        let first = get_head("app.laptop-b.n.adi", "/", &credential);
        let forged = get_head(
            "app.laptop-b.n.adi",
            "/forged",
            &fleet_headers("owner", "root", "owner"),
        );
        let (_endpoint, _conn, mut send, mut recv) = admitted_stream(port).await;
        send.write_all(format!("{first}{forged}").as_bytes())
            .await
            .expect("send both at once");
        let mut answer = Vec::new();
        while !answer.ends_with(b"\r\n\r\nok") {
            let read = recv.read_buf(&mut answer).await.expect("read the answer");
            assert_ne!(read, 0, "cut short: {}", String::from_utf8_lossy(&answer));
        }
        // And once more now that the first is answered, the way a browser reuses a connection.
        send.write_all(forged.as_bytes()).await.expect("send again");
        send.finish().expect("finish the write side");

        let forwarded = tokio::time::timeout(Duration::from_secs(20), service)
            .await
            .expect("the service saw the peer leave")
            .expect("the service did not panic");
        let expected = get_head("app.laptop-b.n.adi", "/", "");
        assert_eq!(forwarded, as_forwarded(&expected, "laptop-a", "igor"));
        let answer = String::from_utf8_lossy(&answer).into_owned();
        assert!(
            answer.contains("\r\nConnection: close\r\n"),
            "the client is told to open another stream for its next request: {answer}"
        );
    }

    /// A service that leaves a body unread, as Python's `http.server` does with the body of a
    /// `GET`, reads its next request from where the body starts, unless it was told to close. So
    /// every request with a body has to say `close`, and asking for a WebSocket is no way around
    /// that.
    #[tokio::test]
    async fn a_request_in_the_body_of_another_is_never_served() {
        let forged = get_head(
            "app.laptop-b.n.adi",
            "/forged",
            &fleet_headers("owner", "root", "owner"),
        );
        for (request_line, offer) in [
            ("GET / HTTP/1.1", "Upgrade: websocket\r\n"),
            (
                "GET / HTTP/1.1",
                "Connection: Upgrade\r\nUpgrade: websocket\r\n",
            ),
            (
                "POST / HTTP/1.1",
                "Connection: Upgrade\r\nUpgrade: websocket\r\n",
            ),
            (
                "GET / HTTP/1.0",
                "Connection: keep-alive\r\nUpgrade: websocket\r\n",
            ),
            ("GET / HTTP/1.1", "Connection: keep-alive\r\n"),
        ] {
            let (listener, port) = idle_upstream().await;
            let service = tokio::spawn(async move {
                let (sock, _) = listener.accept().await.expect("connected");
                let mut sock = tokio::io::BufReader::new(sock);
                let mut served = Vec::new();
                loop {
                    let mut head = String::new();
                    while !head.ends_with("\r\n\r\n") {
                        if sock.read_line(&mut head).await.expect("read a line") == 0 {
                            return served;
                        }
                    }
                    sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                        .await
                        .expect("answer");
                    let last = head.contains("\r\nConnection: close\r\n");
                    served.push(head);
                    if last {
                        return served;
                    }
                }
            });

            let head = |extra: &str| {
                format!(
                    "{request_line}\r\nHost: app.laptop-b.n.adi\r\n{extra}\
                     Content-Length: {}\r\n\r\n",
                    forged.len()
                )
            };
            let sent = head(&format!("{}{offer}", mesh_basic("igor", "hunter2"))) + &forged;
            let (_endpoint, _conn, mut send, _recv) = admitted_stream(port).await;
            send.write_all(sent.as_bytes()).await.expect("send it");
            send.finish().expect("finish the write side");

            let served = tokio::time::timeout(Duration::from_secs(20), service)
                .await
                .expect("the service is done")
                .expect("the service did not panic");
            assert_eq!(
                served,
                [as_forwarded(&head(""), "laptop-a", "igor")],
                "{request_line} {offer:?}"
            );
        }
    }

    /// An answer with no length, an event stream's for one, ends when its connection does. The
    /// browser has to be given all of it first.
    #[tokio::test]
    async fn an_answer_that_ends_with_its_connection_reaches_the_browser_whole() {
        let node_ep = loopback_endpoint(None).await;
        let gateway = calling_side(addr_of(&node_ep)).await;
        let (listener, port) = idle_upstream().await;
        serve_app(node_ep, gateway.local_key(), port);
        let events: Vec<_> = (0..100_000).map(|n| format!("data: {n}\n\n")).collect();
        let events = events.concat();
        let sent = events.clone();
        tokio::spawn(async move {
            let (mut sock, _) = listener.accept().await.expect("connected");
            read_head(&mut sock).await.expect("read the head");
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n";
            sock.write_all(head.as_bytes()).await.expect("answer");
            sock.write_all(sent.as_bytes()).await.expect("stream");
        });

        let answer = browse(&gateway, &get_head("app.laptop-b.n.adi", "/", "")).await;
        let (head, body) = answer.split_once("\r\n\r\n").expect("a head");
        assert_eq!(
            head,
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close"
        );
        assert!(body == events, "{} of {} bytes", body.len(), events.len());
    }

    /// Past the cap the calling side answers for itself. Forwarded, such a head would arrive without
    /// the stored password, and an older node would answer it with a password prompt.
    #[tokio::test]
    async fn the_calling_side_refuses_a_head_past_the_cap_itself() {
        // Nothing listens at this key, so any answer but the calling side's own is a failure to dial.
        let gateway = calling_side(iroh::EndpointAddr::new(some_key())).await;
        // Exactly as much as is read before giving up, so the connection closes with nothing unread.
        let unending = &head_of(MAX_HEAD + 8 * 1024)[..MAX_HEAD];
        let answer = browse(&gateway, unending).await;
        assert!(
            answer.starts_with("HTTP/1.1 431 Request Header Fields Too Large\r\n"),
            "{answer:.200}"
        );
        assert!(answer.contains("\r\nConnection: close\r\n"), "{answer}");
    }

    /// The node may be one that does not check yet, so a malformed head does not leave this machine.
    #[tokio::test]
    async fn the_calling_side_refuses_a_malformed_head_itself() {
        // As above: any answer but the calling side's own is a failure to dial, a `502`.
        let gateway = calling_side(iroh::EndpointAddr::new(some_key())).await;
        let padded = "X-Adi-Fleet-Petname : other\r\n";
        let answer = browse(&gateway, &get_head("app.laptop-b.n.adi", "/", padded)).await;
        assert!(
            answer.starts_with("HTTP/1.1 400 Bad Request\r\n"),
            "{answer:.200}"
        );
        assert!(answer.contains("\r\nConnection: close\r\n"), "{answer}");
    }

    /// What is logged on the test's own thread, the only one a `#[tokio::test]` runs its tasks on.
    #[derive(Clone, Default)]
    struct Log(Arc<SyncMutex<Vec<u8>>>);

    impl std::io::Write for Log {
        fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
            self.0.lock().expect("the log").extend_from_slice(bytes);
            Ok(bytes.len())
        }

        fn flush(&mut self) -> std::io::Result<()> {
            Ok(())
        }
    }

    /// The line the pool puts over a failed dial is the same for every cause, so on its own it
    /// leaves nobody able to tell a node with no known address from one that hung up.
    #[tokio::test]
    async fn an_unreachable_nodes_page_and_log_record_say_why_the_dial_failed() {
        let log = Log::default();
        let writer = log.clone();
        let subscriber = tracing_subscriber::fmt()
            .with_ansi(false)
            .with_writer(move || writer.clone())
            .finish();
        let _logging = tracing::subscriber::set_default(subscriber);

        let peer = some_key();
        let gateway = calling_side(iroh::EndpointAddr::new(peer)).await;
        let dialled = gateway.pool.dialer.dial(peer).await;
        let why = dialled
            .expect_err("nobody has an address for it")
            .to_string();

        let page = browse(&gateway, &get_head("app.laptop-b.n.adi", "/", "")).await;
        let (_, facts) = page
            .split_once("class=\"facts\"")
            .expect("the page's facts");
        let log = String::from_utf8_lossy(&log.0.lock().expect("the log")).into_owned();
        let (_, record) = log
            .split_once("gateway: cannot reach the node")
            .expect("a record of the failure");
        for said in [facts, record] {
            assert!(said.contains(&format!("dialling {peer}")), "{said}");
            assert!(said.contains(&why), "{why:?} is missing: {said}");
        }
    }

    #[test]
    fn a_held_password_is_attached_and_the_rest_of_the_head_is_untouched() {
        let head = b"GET /x HTTP/1.1\r\nHost: app.laptop-b.n.adi\r\nAccept: */*\r\n\r\nbody";
        let out = prefill_auth(Some(&held()), "laptop-b", head.to_vec());
        let text = String::from_utf8(out).expect("still text");
        assert_eq!(
            text,
            "GET /x HTTP/1.1\r\nX-Adi-Authorization: Basic held\r\n\
             Host: app.laptop-b.n.adi\r\nAccept: */*\r\n\r\nbody",
            "the mesh's own header added below the request line, and nothing else: Host, target \
             and body byte for byte, and `Authorization` left for whoever the node fronts"
        );
    }

    #[test]
    fn the_compatibility_write_into_authorization_is_off_unless_asked_for() {
        // It exists for a node from before the header split, which reads `Authorization` and
        // nothing else — and does not strip it either, so it hands this machine's plaintext mesh
        // password to the app it fronts. Off by default; such a node challenges instead, which is
        // what it did before the credential was ever attached.
        for on in ["1", "true", "YES", " on "] {
            assert!(truthy(Some(on)), "{on:?}");
        }
        for off in [None, Some(""), Some("0"), Some("false"), Some("  ")] {
            assert!(!truthy(off), "{off:?}");
        }
    }

    #[test]
    fn a_client_that_authenticated_itself_is_never_overwritten() {
        // The self-healing case: a stale stored password draws a 401, the browser asks a person,
        // and what the person typed must survive this function or the prompt returns forever.
        let head =
            b"GET / HTTP/1.1\r\nHost: app.laptop-b.n.adi\r\nAuthorization: Basic typed\r\n\r\n";
        let out = prefill_auth(Some(&held()), "laptop-b", head.to_vec());
        let text = String::from_utf8(out).expect("still text");
        assert!(
            text.contains("Authorization: Basic typed"),
            "the client's own credential stands: {text}"
        );
        // Counted by whole header line, not substring: `X-Adi-Authorization: Basic held` ends in
        // one, and the node refuses a head bearing two `Authorization` headers as ambiguous.
        let authorization_lines = text
            .split("\r\n")
            .filter(|line| line.starts_with("Authorization:"))
            .count();
        assert_eq!(
            authorization_lines, 1,
            "and is not joined by a second `Authorization`: {text}"
        );
    }

    /// The bug this header exists for: a fronted app's own `Authorization` used to suppress the
    /// mesh credential entirely, so an ordinary `fetch` carrying a `Bearer` token drew a `401`
    /// challenge from the gate and popped the browser's password prompt on an API call.
    #[test]
    fn an_apps_bearer_token_no_longer_suppresses_the_mesh_credential() {
        let head = b"GET /_v2/companies HTTP/1.1\r\nHost: app.nosh.laptop-b.n.adi\r\n\
                     Authorization: Bearer app.jwt.token\r\n\r\n";
        let out = prefill_auth(Some(&held()), "laptop-b", head.to_vec());
        let text = String::from_utf8(out.clone()).expect("still text");
        assert!(
            text.contains("X-Adi-Authorization: Basic held"),
            "the mesh credential rides its own header: {text}"
        );
        assert!(
            text.contains("Authorization: Bearer app.jwt.token"),
            "and the app's token is left for the app: {text}"
        );
        // What the node makes of it: authorized by the mesh header, and the app's token survives
        // the strip that follows.
        let stripped = auth::strip_header(&out, auth::MESH_AUTH_HEADER_LOWER);
        let stripped = String::from_utf8(stripped).expect("still text");
        assert!(
            !stripped.contains("X-Adi-Authorization"),
            "the password never reaches the service: {stripped}"
        );
        assert!(
            stripped.contains("Authorization: Bearer app.jwt.token"),
            "but its own token does: {stripped}"
        );
    }

    #[test]
    fn nothing_is_attached_without_a_store_or_for_an_unheld_node() {
        let head = b"GET / HTTP/1.1\r\nHost: app.other.n.adi\r\n\r\n".to_vec();
        assert_eq!(
            prefill_auth(None, "laptop-b", head.clone()),
            head,
            "a gateway nobody gave a store to is the gateway as it was"
        );
        assert_eq!(
            prefill_auth(Some(&held()), "other", head.clone()),
            head,
            "a locked node still challenges"
        );
    }

    #[test]
    fn a_header_that_cannot_be_attached_is_reported_and_not_skipped() {
        for unended in [
            "no-crlf-at-all",
            "GET / HTTP/1.1\r\nHost: app.laptop-b.n.adi\r\n",
        ] {
            assert_eq!(
                with_header(unended.as_bytes(), "A", "b"),
                None,
                "{unended:?}"
            );
        }
        let head = b"GET / HTTP/1.1\r\nHost: app.laptop-b.n.adi\r\n\r\n";
        for value in ["b\r\n\r\n", "b\nC: d", "b\rC: d", "b\0"] {
            assert_eq!(with_header(head, "A", value), None, "{value:?}");
        }

        // The stored password is the one addition a request may go on without.
        let broken: Arc<dyn NodeCredentials> =
            Arc::new(Held("laptop-b", "Basic a\r\nb".to_string()));
        assert_eq!(prefill_auth(Some(&broken), "laptop-b", head.to_vec()), head);
    }

    // -- pages and wiring -----------------------------------------------------------------

    #[test]
    fn the_not_paired_page_names_the_node_and_the_key_to_pair() {
        let key = some_key().to_string();
        let page = not_paired_page("nosh.laptop-b.n.adi", "laptop-b", &key);
        assert!(page.contains("nosh.laptop-b.n.adi"), "the host as spelled");
        assert!(page.contains("laptop-b"), "the node as spelled");
        assert!(page.contains(&key), "the key an operator has to authorize");
        assert!(page.contains("not paired"));
    }

    #[test]
    fn a_refusal_page_carries_the_nodes_own_reason() {
        let key = some_key().to_string();
        let page = refused_page(
            "nosh.laptop-b.n.adi",
            "laptop-b",
            &key,
            HttpStatus::ServiceUnknown.reason(),
        );
        assert!(page.contains(HttpStatus::ServiceUnknown.reason()));
        assert!(page.contains(&key));
    }

    #[test]
    fn the_pages_escape_what_came_off_the_wire() {
        // A `Host` header is whatever the client wrote, so it reaches the markup escaped.
        let hostile = "<script>alert('x')</script>";
        for page in [
            not_paired_page(hostile, hostile, "key"),
            unreachable_page(hostile, hostile, "key", hostile),
            refused_page(hostile, hostile, "key", "why"),
            unanswered_page(hostile, hostile, hostile, hostile),
            bad_request_page(hostile),
        ] {
            assert!(!page.contains("<script>"), "escaped: {page}");
            assert!(page.contains("&lt;script&gt;"));
        }
    }

    #[test]
    fn a_node_that_hangs_up_on_the_frame_says_which_name_it_was_asked_for() {
        // The shape of a viewer on this version talking to a node on an older one: it is the
        // deep service name that is refused, so the page has to name it and say why.
        let page = unanswered_page(
            "app.nosh.laptop-b.n.adi",
            "laptop-b",
            "app.nosh",
            "early eof",
        );
        assert!(page.contains("app.nosh"), "the name that was refused");
        assert!(page.contains("older than this one"), "the likely cause");
        assert!(page.contains("early eof"), "and what actually happened");
    }

    #[test]
    fn the_default_port_is_clear_of_the_managed_and_supervisor_bands() {
        // The ports manager allocates 8000..=9999 and reserves 15000..=15999 around ADI DNS.
        const { assert!(DEFAULT_PORT > 1023, "never a privileged port") }
        assert!(!(8000..=9999).contains(&DEFAULT_PORT));
        assert!(!(15000..=15999).contains(&DEFAULT_PORT));
        assert_eq!(default_addr().ip(), Ipv4Addr::LOCALHOST, "loopback only");
    }

    /// A freshly installed node has only the config `adi-core` generates — no hand-managed
    /// `hive/hive.yaml`. Resolving service labels against the canonical path alone left the route
    /// table empty there, so the node answered every request with "no such service" while looking
    /// perfectly healthy: paired, authorized, reachable. Found by running a real node in a
    /// container, invisible on a developer machine where both files exist.
    #[test]
    fn the_route_table_follows_the_front_door_a_node_actually_runs() {
        let root = std::env::temp_dir().join(format!(
            "adi-mesh-frontdoor-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let store = adi_config::Config::with_root(&root);
        let hand_managed = root.join("hive").join("hive.yaml");

        // Neither present: no front door yet. Not an error — the machine simply serves nothing.
        assert_eq!(front_door_config_in(&store, &hand_managed), None);

        // Only the generated one — the node case that was broken.
        let generated = store
            .module(adi_config::FRONTDOOR_MODULE)
            .raw_path(adi_config::FRONTDOOR_CONFIG_FILE);
        std::fs::create_dir_all(generated.parent().expect("module dir")).expect("mkdir");
        std::fs::write(&generated, "version: \"1\"\n").expect("write generated");
        assert_eq!(
            front_door_config_in(&store, &hand_managed),
            Some(generated.clone())
        );

        // Both present: the hand-managed one wins — it is the one that imports projects and
        // dashboards, and it is what the front door is actually started with.
        std::fs::create_dir_all(hand_managed.parent().expect("hive dir")).expect("mkdir");
        std::fs::write(&hand_managed, "version: \"1\"\n").expect("write hand-managed");
        assert_eq!(
            front_door_config_in(&store, &hand_managed),
            Some(hand_managed.clone())
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    /// A dashboard declares no port — adi-hive leases one for it — so its route only exists once
    /// the leases are filled in. The gateway resolved the config *without* that step, and
    /// `resolve` silently dropped both of the dashboard's routes as "no HTTP port". The node then
    /// served its control panel (a port is declared for that one) and refused every dashboard
    /// with "no such service": the exact shape of a feature that looks finished and delivers
    /// nothing. Found by opening a real dashboard on a container node.
    #[test]
    fn a_service_whose_port_is_only_a_lease_still_gets_a_route() {
        let root = std::env::temp_dir().join(format!(
            "adi-mesh-lease-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).expect("mkdir");
        let ports = adi_ports_manager::Ports::with_config(adi_ports_manager::Config {
            registry_path: root.join("registry.json"),
            ..adi_ports_manager::Config::default()
        });

        // Exactly a dashboard's shape: a proxied service with no `rollout.recreate.ports`.
        let path = root.join("hive.yaml");
        std::fs::write(
            &path,
            "services:\n  frontend:\n    proxy: { host: probe.adi }\n",
        )
        .expect("write");
        let mut hive = Hive::load(&path).expect("load");

        assert!(
            hive.resolve().routes.is_empty(),
            "without the lease there is no route — this is the bug, pinned"
        );

        let allocated = hive.allocate_missing_ports(&ports);
        assert_eq!(
            allocated.len(),
            1,
            "the manager hands it a port: {allocated:?}"
        );

        let routes = Routes::from_hive(&hive);
        assert!(
            routes.resolve("probe", "/").is_some(),
            "once the lease is filled in the label resolves, as it does at the front door"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn the_listen_address_falls_back_when_the_override_is_unusable() {
        assert_eq!(addr_from_env(None), default_addr());
        assert_eq!(addr_from_env(Some("   ")), default_addr());
        assert_eq!(addr_from_env(Some("not-an-address")), default_addr());
        assert_eq!(
            addr_from_env(Some("127.0.0.1:14081")),
            SocketAddr::from((Ipv4Addr::LOCALHOST, 14081))
        );
    }

    #[test]
    fn the_realm_reaches_the_challenge_verbatim() {
        // Where the realm *comes from* is [`crate::node`]'s business (and is tested there, against
        // a temp store). What belongs here is that whatever the node side reports is what the `401`
        // actually challenges with — the two used to be separate strings, and a realm the browser
        // never showed would be a name nobody could act on.
        let node = StubNode::new(routes(&[]));
        let realm = node.realm();
        let challenge = auth::unauthorized_response(&realm);
        assert!(
            challenge.contains(&format!("realm=\"{realm}\"")),
            "{challenge}"
        );
    }

    // -- throughput: isolating code limits from the network -------------------------------

    /// Two real, direct-only, loopback iroh endpoints driving the production `serve_peer` →
    /// `negotiate` → `Admitted::carry` path, so the only things that can cap this transfer are
    /// our own buffer sizes, flow-control windows, and the negotiate/carry code — never a real
    /// network's RTT, loss, or a relay's rate limit. Slow mesh throughput traced to the network
    /// (a relay's `[limits.client.rx]`, `scripts/deploy-relay.sh`) should leave this fast; a
    /// regression in our own copy path should not.
    #[tokio::test]
    async fn loopback_mesh_throughput_is_not_limited_by_our_own_code() {
        const PAYLOAD: usize = 32 * 1024 * 1024;

        let node_ep = Endpoint::builder(iroh::endpoint::presets::N0)
            .alpns(vec![protocol::HTTP_ALPN.to_vec()])
            .relay_mode(iroh::RelayMode::Disabled)
            .bind()
            .await
            .expect("bind the node endpoint");
        let client_ep = Endpoint::builder(iroh::endpoint::presets::N0)
            .alpns(vec![protocol::HTTP_ALPN.to_vec()])
            .relay_mode(iroh::RelayMode::Disabled)
            .bind()
            .await
            .expect("bind the client endpoint");
        // `node_ep.addr()` hands back the netcheck-discovered *public* address even with
        // relaying disabled — on this box that is a real routable IP, so dialling it would
        // send this "loopback" test's bulk data out through the real NIC and back (NAT
        // hairpin) rather than through the kernel's loopback path, which is a confound this
        // test exists to rule out. Dial the actual bound port on 127.0.0.1 directly instead.
        let node_port = node_ep
            .bound_sockets()
            .into_iter()
            .find(SocketAddr::is_ipv4)
            .expect("bound an ipv4 socket")
            .port();
        let node_addr = iroh::EndpointAddr::new(node_ep.id())
            .with_ip_addr(SocketAddr::from((Ipv4Addr::LOCALHOST, node_port)));

        // Stands in for the leased bun port: accept once, discard the request, answer with a
        // large body as fast as the loopback TCP pipe allows.
        let (upstream, port) = idle_upstream().await;
        tokio::spawn(async move {
            let (mut sock, _) = upstream.accept().await.expect("one connection");
            let mut discard = [0u8; 1024];
            let _ = sock.read(&mut discard).await;
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\n\
                 Content-Length: {PAYLOAD}\r\n\r\n"
            );
            sock.write_all(head.as_bytes())
                .await
                .expect("write the response head");
            sock.write_all(&vec![7u8; PAYLOAD])
                .await
                .expect("write the body");
        });

        let key = client_ep.id();
        let node = Arc::new(
            StubNode::new(routes(&[("video", "video.adi", None, port)])).with_peer(
                key,
                peer_named("viewer", &["http:video"], "igor", "hunter2"),
            ),
        );

        // `serve_peer`, not a one-shot `accept_bi` + `serve_stream`: the real node side never
        // drops a peer's connection after a single stream, it loops accepting more until the
        // peer closes it (`docs/fleet.md` — "connections are pooled"). Ending this task's
        // connection the moment one stream's bytes are *handed to quinn* raced the client's
        // receipt of the stream's tail against the connection's teardown and lost — not a
        // transfer stall, a dropped `Connection` racing its own last bytes.
        let server = tokio::spawn(async move {
            let incoming = node_ep.accept().await.expect("a connection arrives");
            let conn = incoming.await.expect("the handshake completes");
            serve_peer(conn, node).await;
        });

        let conn = client_ep
            .connect(node_addr, protocol::HTTP_ALPN)
            .await
            .expect("dial the node directly, loopback only");
        let (mut send, mut recv) = conn.open_bi().await.expect("open a bi-stream");
        protocol::write_http_request(&mut send, "video")
            .await
            .expect("write the frame");
        send.write_all(get_head("video.laptop-b.n.adi", "/", &basic("igor", "hunter2")).as_bytes())
            .await
            .expect("write the head");
        // This request carries no body, so the write side is done — and the server
        // (`Admitted::carry`, which reads this stream to its end before it lets the upstream go)
        // blocks on EOF from exactly this stream. A real browser eventually supplies that EOF by
        // closing its own TCP connection; nothing here ever will unless told to, so `serve_stream`
        // — and the `server.await` below — would hang forever without this.
        send.finish().expect("finish the write side");

        let status = protocol::read_http_status(&mut recv)
            .await
            .expect("a status byte");
        assert_eq!(status, HttpStatus::Ok);

        let start = Instant::now();
        let copied = tokio::io::copy(&mut recv, &mut tokio::io::sink())
            .await
            .expect("read the body to eof");
        let elapsed = start.elapsed();
        // Tells `serve_peer`'s `accept_bi` loop the peer is done, so the server task returns and
        // this `.await` completes — nothing else ever closes this connection, by design (see
        // above).
        conn.close(0u32.into(), b"test done");
        server.await.expect("the server task did not panic");

        let mib_per_s = (copied as f64 / (1024.0 * 1024.0)) / elapsed.as_secs_f64();
        println!("loopback mesh throughput: {copied} bytes in {elapsed:?} ({mib_per_s:.1} MiB/s)");
        assert!(
            copied as usize >= PAYLOAD,
            "the whole body, plus the response head copied along with it, arrived"
        );
    }
}
