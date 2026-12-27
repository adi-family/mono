//! The wire contract shared by the adi webapp (wasm client) and adi-app (server):
//! one plain serde struct per JSON payload. No I/O and no platform dependencies, so this
//! module compiles unchanged for `wasm32-unknown-unknown` — the frontend deserializes the
//! very types the backend serializes.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// The serde default for [`InstallMarketplaceApp::start`]: installing something is asking for it,
/// so an install starts what it lands unless the caller explicitly says not to.
fn default_start_true() -> bool {
    true
}

/// `GET /api/health` — liveness plus identity and uptime.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Health {
    pub ok: bool,
    pub service: String,
    pub version: String,
    pub uptime_secs: u64,
}

/// `GET /api/update`, and the answer to both `POST /api/update/check` and
/// `POST /api/update/run` — everything the version pill in the top bar shows.
///
/// A read of the updater's own record (`~/.adi/mono/update/state.json`) plus the installed
/// version, so the plain `GET` touches no network and can be polled. Only `/check` goes out
/// to the release manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateState {
    /// The version of the *installed* payload — the app bundle on macOS, the `VERSION` file
    /// beside the node's binaries on Linux and Windows. This is what update decisions compare
    /// against, and so what the pill shows.
    pub installed: String,
    /// The version compiled into the process answering this call. Equal to `installed` on any
    /// provisioned machine; it differs on a dev build run out of a checkout, which is worth
    /// saying rather than hiding behind a number that isn't the one running.
    pub running: String,
    /// The newest published version the last check saw, if there has been one.
    pub latest: Option<String>,
    /// `latest` is strictly newer than `installed` **and** this platform has an artifact in it.
    pub update_available: bool,
    /// The manifest key this host looks itself up under: `macos`, `linux-x86_64`, `windows-x86_64`.
    pub platform: String,
    /// Whether the release named by `latest` publishes an artifact for `platform`. `None` until
    /// a check has run. A newer version that publishes none is not an update this machine can
    /// take — the pill says so instead of offering a download that would fail.
    pub has_artifact: Option<bool>,
    /// What is in the release named by `latest`, in markdown — the changelog section
    /// published with it. Absent on a release cut without notes, and on a machine that has
    /// not checked yet; the offer then stands on the version number alone.
    pub notes: Option<String>,
    /// `up-to-date` | `update-available` | `installed` | `rolled-back` | `error`.
    pub outcome: Option<String>,
    /// What went wrong on the last check or install, when `outcome` is `error` or `rolled-back`.
    pub error: Option<String>,
    /// A rough category for `error`, so the panel can say something more specific than the
    /// raw curl output — `"private-channel"` (the manifest host answered 401/403/404 and no
    /// `auth_header` is configured, which is exactly an Enterprise install with no token
    /// minted yet), `"offline"` (the fetch never reached a server), or `None` when `error` is
    /// `None` too. Anything else `error` might be reads as plain text instead of guessing.
    pub error_kind: Option<String>,
    /// How long ago the last check completed, successful or not. Seconds rather than a
    /// timestamp because the reader is a browser: the page that renders this may be on
    /// another machine (a node's panel, read over the mesh), and two clocks that disagree
    /// would turn "checked 2 minutes ago" into a date in the future.
    pub checked_secs_ago: Option<u64>,
    /// How long ago the last successful install finished, in the same terms.
    pub installed_secs_ago: Option<u64>,
    /// The last check is older than the configured interval, or never happened — the page
    /// asks for a fresh one when it sees this, so the pill is right even where the periodic
    /// background updater is switched off.
    pub stale: bool,
    /// An install started from the panel is still running. While this holds, the app is
    /// expected to restart out from under the page.
    pub installing: bool,
}

/// One release entry in the changelog (`GET /api/update/changelog`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangelogEntry {
    pub version: String,
    pub date: Option<String>,
    pub notes: String,
}

/// Paginated changelog response for `GET /api/update/changelog`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangelogPage {
    pub entries: Vec<ChangelogEntry>,
    pub offset: usize,
    pub limit: usize,
    pub total: usize,
    pub has_more: bool,
}

/// `GET /api/system` — the System page's whole read: `adi-core`'s own `Report`, mirrored field
/// for field (`crates/adi-core/src/commands.rs`) rather than shared with it, since this crate
/// compiles for wasm without `adi-core` at all; plus what the page needs beside it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemStatus {
    pub any_running: bool,
    pub services: Vec<SystemService>,
    pub setup: SystemSetup,
    /// Agent runs live on this machine right now — read for the restart/power confirm dialogs, so
    /// the number of runs about to die is in front of whoever is about to press the button rather
    /// than something they'd have to go check on another page first.
    pub live_runs: u32,
}

/// One managed service's live state plus its own actions — mirrors `adi_core::ServiceReport`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemService {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub running: bool,
    pub detail: String,
    pub actions: Vec<SystemAction>,
}

/// One button a service offers — mirrors `adi_core::Action`. `args` is the `[service_id, verb]`
/// pair [`crate::handlers::run_system_action`] expects back verbatim.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemAction {
    pub id: String,
    pub title: String,
    pub args: Vec<String>,
}

/// What still stands between this install and being usable — mirrors `adi_core::SetupReport`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SystemSetup {
    pub location_durable: bool,
    pub dns_route: bool,
    pub front_door: bool,
    pub front_door_answering: bool,
    pub ready: bool,
}

/// `POST /api/system/action` — one action from a [`SystemService`]'s own `actions`, run in place.
/// Never how the `app` service (the panel itself) is toggled or restarted — see
/// [`crate::handlers::run_system_action`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunSystemAction {
    pub args: Vec<String>,
}

/// `POST /api/system/power` — the platform-wide switch (`adi-mono enable` / `adi-mono disable`),
/// the same command the toggle in `apps/macos` runs. Spelled as a plain flag rather than an enum
/// with one variant per direction: there are exactly two directions and a bare bool is what the
/// page's own switch already holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetSystemPower {
    pub on: bool,
}

/// The answer to a mutation that only needs to say it was accepted — `/api/system/power` and
/// `/api/system/restart` both hand the actual work to a detached process and have nothing more
/// to report than "it's under way"; the page learns how it went by polling `/api/health`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Accepted {
    pub ok: bool,
}

/// `POST /api/system/diagnose` — one archive of this machine's ADI state, and the collector's own
/// reading of what looks wrong. Mirrors `adi_core::diagnose::Bundle`, less the server-local
/// filesystem path (meaningless to a browser) and plus the URL the page offers it for download at.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiagnosticReport {
    /// `GET` this to download the archive — served in `adi-app` by resolving the file name
    /// through [`crate::handlers::diagnose_download_path`], since a JSON [`crate::handlers::Response`]
    /// can't carry bytes.
    pub download_url: String,
    /// The archive's own file name, for the download link's label and the issue draft.
    pub file_name: String,
    pub bytes: u64,
    pub files: Vec<String>,
    pub findings: Vec<String>,
}

/// How the shared-assets setting decides whether a request gets the CDN or this instance's own
/// copy of the webapp bundle — [`SharedAssetsState::mode`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SharedAssetsMode {
    /// Never ask the CDN. Every request gets this instance's own embedded copy — the default: an
    /// instance that has never touched this setting works exactly as if shared assets didn't
    /// exist.
    #[default]
    LocalAlways,
    /// Ask the CDN only for a request that doesn't look like it's on this same machine — a
    /// paired fleet node reached over `n.adi`, say. A request from loopback or this instance's
    /// own local name gets its own copy instead: the CDN's whole benefit is the uplink to a
    /// browser somewhere else, and there is nothing to save when there isn't one.
    CdnWhenRemote,
    /// Always ask the CDN, even for a request that looks local. The original all-or-nothing
    /// switch.
    CdnAlways,
}

/// `GET /api/settings/shared-assets`, and the answer to `POST /api/settings/shared-assets`.
///
/// The webapp bundle (wasm, its JS glue, both stylesheets, fonts) is large and this instance may
/// be on a poor network, so `mode` can point the shell at a CDN copy instead of serving its own —
/// see `crates/adi-app`'s `shared_assets` module for the URL scheme and the fallback that keeps
/// the page working when the CDN doesn't answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SharedAssetsState {
    pub mode: SharedAssetsMode,
    /// The CDN base URL the shell is pointed at whenever `mode` asks for it — the same for every
    /// instance running the same version, which is the point (a browser that already loaded it
    /// for one instance has it cached for the rest). `ADI_SHARED_ASSETS_BASE_URL` overrides it.
    pub base_url: String,
}

/// `POST /api/settings/shared-assets` — the whole body is the new value of [`SharedAssetsState::mode`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetSharedAssets {
    pub mode: SharedAssetsMode,
}

/// `GET /api/usage-events` — usage events (ADI-MONO-157): the on/off switch, and the install id
/// it pins events to once it is on. Read by both the Settings page's toggle and the onboarding
/// welcome screen, which needs [`install_id`](Self::install_id) for its "Getting started" link.
///
/// Named apart from `Route::Analytics`/`pages::analytics` (what every agent on this machine has
/// actually run) on purpose — that page is this instance's own local history and shares nothing
/// with this one, which is about events sent off this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UsageEventsState {
    /// Whether usage events are actually sent right now — the persisted switch, folding in
    /// `ADI_ANALYTICS`/`DO_NOT_TRACK` if either overrides it. What a toggle should show as "on".
    pub enabled: bool,
    /// The switch as it is stored on disk, before either env var — what a `POST` would change,
    /// and why a toggle may read differently from [`enabled`](Self::enabled) (an env override is
    /// in force) with [`env_override`](Self::env_override) saying which.
    pub persisted: bool,
    /// The env var currently overriding the stored setting, if either is — `ADI_ANALYTICS` or
    /// `DO_NOT_TRACK` — so the panel can say *why* the toggle doesn't do anything right now.
    pub env_override: Option<String>,
    /// The random id this install's events carry, once there have been any. `None` until usage
    /// events have run at least once while on, and always `None` while they are off — an
    /// install that keeps them off never has one to show.
    pub install_id: Option<String>,
    /// Whether agent bug/feedback reports (`ReportToAdi`) are effectively enabled on this platform.
    /// Defaults to following `enabled` (telemetry).
    #[serde(default = "default_true")]
    pub agent_reports_enabled: bool,
    /// Explicit platform override for agent reports: `None` = follow telemetry, `Some(true)` = on,
    /// `Some(false)` = off.
    #[serde(default)]
    pub agent_reports_persisted: Option<bool>,
    /// Env var overriding agent reports (`DO_NOT_TRACK`, `ADI_AGENT_REPORTS`, or `ADI_ANALYTICS`
    /// when inheriting telemetry), if any.
    #[serde(default)]
    pub agent_reports_env_override: Option<String>,
    /// Whether agents must request user confirmation before sending a report to ADI.
    /// Default `false` (send directly without confirmation).
    #[serde(default)]
    pub agent_reports_confirm: bool,
}

fn default_true() -> bool {
    true
}

/// `POST /api/usage-events/toggle` — the whole body is the new value of
/// [`UsageEventsState::persisted`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetUsageEvents {
    pub enabled: bool,
}

/// `POST /api/usage-events/agent-reports` — update platform-wide `ReportToAdi` settings.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetAgentReports {
    /// `"inherit"` (follow telemetry), `"enabled"`, or `"disabled"`. Omit to leave unchanged.
    #[serde(default)]
    pub mode: Option<String>,
    /// Whether to require user confirmation before sending agent reports. Omit to leave unchanged.
    #[serde(default)]
    pub confirm: Option<bool>,
}

/// An inclusive `[start, end]` port interval — used for both the allocatable range and
/// each reserved band.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Range {
    pub start: u16,
    pub end: u16,
}

/// One static port lease: a `(service, key)` pair bound to a port.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Lease {
    pub service: String,
    pub key: String,
    pub port: u16,
}

/// `GET /api/ports` — the allocator's configuration and current static leases.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PortsState {
    pub range: Range,
    pub reserved: Vec<Range>,
    pub leases: Vec<Lease>,
}

/// What the process behind a port is costing the machine, rolled up over its whole process
/// tree — a service is usually a shell that spawned the real server, so charging the listener
/// alone would under-report almost everything.
///
/// Sampled by the host from the OS process table; absent when it could not be read (no `ps`,
/// or the process exited between the port scan and the sample).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProcessUsage {
    /// The process the numbers are rooted at — the one holding the port.
    pub pid: u32,
    /// CPU share as a percentage of **one** core, summed over the tree, so a busy
    /// multi-threaded service can exceed 100.
    pub cpu_percent: f32,
    /// Resident set size in bytes, summed over the tree.
    pub memory_bytes: u64,
    /// How many processes the sample covers: the listener plus its descendants.
    pub processes: u32,
    /// How long the listener has been up, in seconds.
    pub uptime_secs: u64,
}

/// One TCP port observed in the `LISTEN` state on the machine, with the owning process
/// where the OS reports it. Whether it's ADI-managed is decided by the client, which joins
/// these against the registry [`Lease`]s by port.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UsedPort {
    pub port: u16,
    pub process: Option<String>,
    pub pid: Option<u32>,
    /// What that process tree currently costs, when the host could sample it.
    #[serde(default)]
    pub usage: Option<ProcessUsage>,
}

/// `GET /api/ports/used` — every listening TCP port on the machine, sorted by port.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct UsedPorts {
    pub ports: Vec<UsedPort>,
}

/// Request body for reserve/release: which `(service, key)` lease to act on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LeaseRef {
    pub service: String,
    pub key: String,
}

/// `POST /api/ports/reserve` response — the port now held by the pair.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReserveResponse {
    pub service: String,
    pub key: String,
    pub port: u16,
}

/// `POST /api/ports/release` response — the freed port, or `None` if nothing was held.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReleaseResponse {
    pub service: String,
    pub key: String,
    pub freed: Option<u16>,
}

// ---- mesh (peer-to-peer port forwarding over iroh) ---------------------------------

/// `GET /api/mesh` — this machine's mesh identity and config. Every mutation endpoint
/// returns a fresh one of these, so the client updates without a second request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshState {
    /// This machine's `EndpointId` (hex) — the minimal token a peer can dial (via discovery).
    pub id: String,
    /// A ready-to-share ticket (id + relay + direct addresses) the running daemon published,
    /// or `None` when the daemon isn't running.
    pub ticket: Option<String>,
    /// Whether the mesh daemon appears to be running (it publishes a ticket while up).
    pub running: bool,
    /// Whether the mesh is turned on at all — `mesh.toml`'s resolved `enabled` (explicit, or
    /// inferred from an install that already looks used). Off and not running is deliberate; on
    /// and not running means something else stopped it (e.g. it failed to autostart).
    pub enabled: bool,
    /// Local TCP ports this machine exposes to peers.
    pub allow: Vec<u16>,
    /// `EndpointId`s permitted to reach the exposed ports; default-deny, so empty means nobody may.
    pub authorized_peers: Vec<String>,
    /// Local ports this machine forwards to a peer's port.
    pub forwards: Vec<MeshForward>,
}

/// One forward in [`MeshState`]: local `127.0.0.1:listen` tunnels to `peer`'s `port`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshForward {
    pub name: String,
    pub listen: u16,
    pub peer: String,
    pub port: u16,
}

/// Request body naming a port — `POST /api/mesh/allow` and `/api/mesh/deny`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshPortRef {
    pub port: u16,
}

/// Request body naming a peer — `POST /api/mesh/peers/allow` and `/api/mesh/peers/deny`.
/// For `allow` this may be a ticket or an id; the server stores the canonical id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshPeerRef {
    pub peer: String,
}

/// Request body adding a forward — `POST /api/mesh/forwards/add`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshForwardRef {
    /// Local TCP port to bind on this machine.
    pub listen: u16,
    /// The peer's ticket or bare `EndpointId`.
    pub peer: String,
    /// The port to reach on the peer.
    pub port: u16,
    /// Optional label; the server derives one from the peer id + port when omitted.
    #[serde(default)]
    pub name: Option<String>,
}

/// Request body removing a forward by its local port — `POST /api/mesh/forwards/remove`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MeshListenRef {
    pub listen: u16,
}

// ---- fleet (the remote adi nodes paired with this machine) --------------------------

/// `GET /api/fleet` — every node paired with this machine, in petname order. Every mutation
/// endpoint answers with a fresh one of these, so the panel updates in one round-trip (the
/// contract `/api/mesh` already keeps).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetState {
    pub nodes: Vec<FleetNode>,
    /// Confirmed sibling groups (`"local"` and/or paired petnames).
    #[serde(default)]
    pub siblings: Vec<Vec<String>>,
    /// Pending sibling link requests awaiting target-machine confirmation.
    #[serde(default)]
    pub sibling_requests: Vec<SiblingRequestDto>,
}

/// Wire view of one pending sibling link request (`from` waiting for `to` to confirm).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingRequestDto {
    pub from: String,
    pub to: String,
    #[serde(default)]
    pub created_at: u64,
}

/// One candidate account on this server that can be linked as a sibling (`"local"` or a peer).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingCandidateDto {
    pub id: String,
    pub label: String,
    pub is_local: bool,
    pub active: bool,
}

/// Caller's sibling state (`GET /api/siblings` and the response of `/api/siblings/*` mutations).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingsMe {
    pub self_id: String,
    #[serde(default)]
    pub local_nickname: String,
    #[serde(default)]
    pub siblings: Vec<String>,
    #[serde(default)]
    pub outgoing: Vec<SiblingRequestDto>,
    #[serde(default)]
    pub incoming: Vec<SiblingRequestDto>,
    #[serde(default)]
    pub candidates: Vec<SiblingCandidateDto>,
    #[serde(default)]
    pub groups: Vec<Vec<String>>,
}

/// Request body for `POST /api/siblings/request`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingRequestInput {
    pub target: String,
}

/// Request body for `POST /api/siblings/confirm`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingConfirmInput {
    pub from: String,
}

/// Request body for `POST /api/siblings/cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingCancelInput {
    pub other: String,
}

/// Request body for `POST /api/siblings/unlink`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SiblingUnlinkInput {
    #[serde(default)]
    pub member: Option<String>,
}

/// The grant families an operator is offered, because they are the ones something enforces.
///
/// The set the fleet page and `adi-mono mesh grant` advertise, kept here rather than written into
/// each page's copy: the two surfaces used to offer `tcp:` and `ctl:` alongside `http:`, and
/// nothing consulted either. That fails *closed*, so it was never exploitable — but an operator
/// who adds `tcp:127.0.0.1:22` believes they opened something and they did not, and one who
/// removes it believes they closed something and they did not.
///
/// Pinned against `adi_mesh::fleet::Grant::is_enforced` by a test in this crate, so a family that
/// starts being enforced (or stops) cannot be advertised out of step with the code.
pub const ENFORCED_GRANT_FAMILIES: [&str; 1] = ["http"];

/// The example grants an operator is shown in the grant field — every one of them a family from
/// [`ENFORCED_GRANT_FAMILIES`].
pub const GRANT_PLACEHOLDER: &str = "http:* — or http:nosh, http:app.nosh";

/// One paired node: all three of its names and what it may reach here (§5).
///
/// **The verifier never leaves the machine.** The registry stores each node's Basic-auth
/// credential as a salted digest beside its salt; this carries only a `has_password` flag —
/// enough for the panel to say the gate is configured, and nothing an offline cracker could work
/// against. A DTO is the wire, and the wire is exactly where a verifier must not be.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetNode {
    /// What *this* machine calls the node: local, unique, and the label in
    /// `<service>.<petname>.n.adi`.
    pub petname: String,
    /// The node's `EndpointId` — the identity of record, and the only thing authorization is
    /// ever decided by. Full, because it is what an operator confirms out of band; see
    /// [`key_short`](Self::key_short) for the rendering a table cell wants.
    pub key: String,
    /// What the node calls *itself*, as acknowledged here. Only ever a suggestion.
    pub nickname: String,
    /// Unix seconds at which petname→key was pinned (trust on first use).
    pub paired_at: u64,
    /// What this node may reach here, in the string form an operator types: `http:*`,
    /// `http:nosh`, `http:app.nosh`. **Empty denies everything.**
    ///
    /// A record may also carry a `tcp:<ip>:<port>` or `ctl:<scope>` grant, which still parses and
    /// still round-trips but which **nothing enforces** — see [`ENFORCED_GRANT_FAMILIES`]. Neither
    /// is offered any more; both fail closed, so one already written grants exactly nothing.
    pub grants: Vec<String>,
    /// Whether a Basic-auth credential is configured for this node — the password its requests
    /// into *this* machine must carry, and the human-scoped half of §5's gate (the grant above is
    /// the machine-scoped half). Never the digest, never the salt.
    pub has_password: bool,
    /// A newer nickname the node has declared that this machine has *not* acknowledged. A
    /// notification, never a re-point: §2 rule 4 exists so no node can rename itself into
    /// another's links, and ignoring this line is exactly the case that rule guards.
    #[serde(default)]
    pub pending_nickname: Option<String>,
    /// Unix seconds at which a request from this node last cleared both of §5's gates
    /// (`adi_mesh::activity::record_seen`), or `None` when it has never been seen making one —
    /// paired, but silent since. Presence, not the pairing record: a node can be long paired and
    /// still have no entry here.
    #[serde(default)]
    pub last_seen: Option<u64>,
    /// Whether [`last_seen`](Self::last_seen) falls inside `adi_mesh::activity::ACTIVE_WINDOW_SECS`
    /// of the moment this was answered — "known" (paired, in the registry) and "active" (seen
    /// recently) are different questions, and this is the answer to the second one. Always `false`
    /// with no sighting at all.
    #[serde(default)]
    pub active: bool,
    /// Unix seconds at which a dial from *this* machine to the node last got an answer
    /// (`GET /api/fleet/reach`, `adi_mesh::activity::record_reached`) — the outbound counterpart
    /// of [`last_seen`](Self::last_seen). `None` until one has.
    #[serde(default)]
    pub last_reached: Option<u64>,
    /// Extra system-prompt instructions spliced into any agent conversation *this node* opens here
    /// over the mesh — `adi_mesh::fleet::NodeRecord::agent_instructions`, edited from
    /// `POST /api/fleet/instructions` (ADI-MONO-15). Frozen once, at the moment such a conversation
    /// is created (ADI-MONO-13): an edit here reaches only a conversation that node starts *after*
    /// it, never one already running. `None` is every node until an operator sets one.
    #[serde(default)]
    pub agent_instructions: Option<String>,
    /// Whether this machine still reads the node — a *source*, in the new UI's words. Every node
    /// is one from pairing until an operator drops it (`POST /api/fleet/sources/drop`), which is
    /// kept beside the registry rather than in it and forgotten by the next pairing. `true` when
    /// absent, so a panel older than the field reads every node as it always did.
    #[serde(default = "yes")]
    pub source: bool,
    /// `"admin"` or `"member"` (`adi_mesh::fleet::Role`, ADI-MONO-171 G3). Defaults to `"admin"`
    /// for a record paired before this existed, matching the registry's own default.
    #[serde(default = "admin_role")]
    pub role: String,
    /// Free-form labels filed at pairing (ADI-MONO-171 G1) — an invite's `labels`, applied once,
    /// on the fresh pairing that spends it. Empty for every node paired before this existed.
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    /// Comprehensive per-peer ACL policy layered over `role` (`preset`, `allow`, `deny`).
    #[serde(default, skip_serializing_if = "adi_acl::AclPolicy::is_empty")]
    pub acl: adi_acl::AclPolicy,
    /// Confirmed sibling accounts grouped with this node (excluding this node itself).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub siblings: Vec<String>,
}

/// `"admin"`, for a `#[serde(default)]` that must agree with `adi_mesh::fleet::Role::default()`.
fn admin_role() -> String {
    "admin".to_string()
}

/// `true`, for a `#[serde(default)]` that must not read as `false`.
const fn yes() -> bool {
    true
}

impl FleetNode {
    /// The key shortened for a table cell — head and tail around an ellipsis, so two keys that
    /// differ are still visibly different. One implementation, here rather than in the page, so
    /// the panel and anything else rendering a fleet abbreviate a key the same way.
    #[must_use]
    pub fn key_short(&self) -> String {
        // By characters, not bytes: a hand-edited `fleet.toml` can hold anything, and a panel
        // that panics on a stray non-ASCII key is worse than one that renders it in full.
        let chars: Vec<char> = self.key.chars().collect();
        if chars.len() <= 16 {
            return self.key.clone();
        }
        let head: String = chars[..8].iter().collect();
        let tail: String = chars[chars.len() - 4..].iter().collect();
        format!("{head}\u{2026}{tail}")
    }

    /// This node's control panel: `app.<petname>.n.adi` (§1).
    #[must_use]
    pub fn app_host(&self) -> String {
        node_app_host(&self.petname)
    }

    /// Whether the node declares a nickname this machine has not acknowledged.
    #[must_use]
    pub fn has_pending_nickname(&self) -> bool {
        self.pending_nickname.is_some()
    }
}

/// Request body naming one node — `POST /api/fleet/unpair` and the two nickname endpoints.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetRef {
    pub petname: String,
}

/// Request body for the local rename — `POST /api/fleet/rename`. Local because the far side is
/// not involved: this is §2 rule 5's escape hatch for two fleets that both use `main`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetRename {
    /// The node's current petname.
    pub petname: String,
    /// The petname it should answer to here from now on.
    pub to: String,
}

/// Request body naming one grant on one node — `POST /api/fleet/grants/add` and
/// `/api/fleet/grants/remove`. The grant is its string form; the server parses it, and an
/// unparseable one is a 400 rather than a silently dropped rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetGrantRef {
    pub petname: String,
    pub grant: String,
}

/// Request body setting or clearing one node's standing agent instructions —
/// `POST /api/fleet/instructions`. An empty `instructions` clears it: fewer states than an
/// `Option`, and every other fleet edit already treats blank the same way (`grant_ref`'s trim,
/// `node_ref`'s empty-petname check).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetInstructions {
    pub petname: String,
    pub instructions: String,
}

/// Request body setting a paired peer's base role (`POST /api/fleet/role`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetRoleUpdate {
    pub petname: String,
    pub role: String,
}

/// Request body setting a paired peer's ACL policy and optional base role (`POST /api/fleet/acl`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetAclUpdate {
    pub petname: String,
    #[serde(default)]
    pub role: Option<String>,
    #[serde(default)]
    pub acl: adi_acl::AclPolicy,
}

/// Resolved identity and effective ACL permissions for the calling client (`GET /api/acl/me`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AclMe {
    pub local: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub petname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub user: Option<String>,
    pub role: String,
    pub preset: String,
    pub is_full_admin: bool,
    pub policy: adi_acl::AclPolicy,
    /// Every catalog permission id → whether it is globally permitted (`can(id, None)`).
    pub permissions: BTreeMap<String, bool>,
    /// Every catalog permission id → whether it is permitted globally or for at least one
    /// resource (`can_any(id)`).
    pub permissions_any: BTreeMap<String, bool>,
    /// Caller's own sibling member id on this server (`"local"` or peer petname).
    #[serde(default)]
    pub self_id: String,
    /// Confirmed sibling member ids grouped with the caller (always includes `self_id`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub siblings: Vec<String>,
    /// Incoming sibling link requests awaiting this caller's confirmation.
    #[serde(default)]
    pub pending_sibling_requests: usize,
}

/// Where a pairing QR is meant to be pointed: the browser mesh client.
///
/// The code carries the token and nothing else — not a URL, so it never reaches an address bar or
/// a history entry — which means a phone's own camera app will only offer to copy it. Somebody has
/// to be told to open the scanner first, or the QR is a puzzle rather than an instruction.
pub const MESH_CLIENT_URL: &str = "https://mono-mesh-client.withadi.dev";

/// A freshly minted pairing invite — the answer to `POST /api/fleet/invite`.
///
/// **Every field of this is the same secret.** The token is a bearer credential until it is spent,
/// and [`svg`](Self::svg) is that token drawn: a decoder turns one back into the other. So it is
/// shown and then dropped — never routed to, never logged, never stored, and cleared from the page
/// when the operator navigates away.
///
/// Both clocks are here on purpose. [`expires`](Self::expires) is what the *minter* will check the
/// nonce against, and [`ttl_secs`](Self::ttl_secs) is how long that is from the moment this was
/// answered — so a page counting down can do it against its own clock and never show a token as
/// dead because the machine reading the panel is a few seconds ahead of the one that minted it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetInvite {
    /// The `adi-invite:` token itself, for the camera that will not cooperate and for the headless
    /// node that is pairing by `adi-mono mesh join <token>`.
    pub token: String,
    /// Unix seconds after which the minting side refuses the nonce.
    pub expires: u64,
    /// Seconds from the answer to that expiry. A duration and not a timestamp, so `u32` holds it
    /// with room to spare — and a page can turn it into a deadline on its own clock without a
    /// lossy widening on the way.
    pub ttl_secs: u32,
    /// The token as an `<svg>` element, ready to inline. Self-contained: no prolog, no script, no
    /// external reference, and an opaque background so a dark page cannot invert it.
    pub svg: String,
}

/// Request body for `POST /api/fleet/join` — the invite this machine is about to spend.
///
/// The other direction of §8's handshake, and the only fleet endpoint that enrols *this* machine
/// somewhere rather than filing somebody here: minting is for the side that can be dialled, and
/// this is for the side that dials. A machine whose operator has no terminal — the case the panel
/// exists for — could otherwise only ever be the minter.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetJoinRef {
    /// The `adi-invite:` token, exactly as the far side minted it.
    pub token: String,
    /// Whether to hand the viewer back what it granted us, as pairing has always done
    /// (ADI-MONO-171 G4). `true` when absent — a no-body-field call joins exactly as it always
    /// has. `false` is the one-way join: the viewer is filed, but with no grants at all, so it
    /// may reach nothing on this machine even though this machine can now reach it.
    #[serde(default = "yes")]
    pub grant_back: bool,
}

/// Request body for `POST /api/fleet/invite` — optional (ADI-MONO-171 G1). Every field absent or
/// blank is the pre-G1 call: the node's own offered nickname, the default username, and
/// `http:app`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct FleetInviteRequest {
    /// Pin the node to this petname instead of the one it offers at the handshake. A name already
    /// taken by a *different* key refuses the join rather than falling back to a suggestion.
    pub petname: Option<String>,
    /// The username the minted credential authenticates as, instead of the default `adi`.
    pub username: Option<String>,
    /// `"admin"` or `"member"` (`adi_mesh::fleet::Role`), instead of the default `admin`. Only
    /// takes effect on a *fresh* pairing — never on a re-pair, so a re-invite with no role cannot
    /// quietly reset a member back to admin.
    pub role: Option<String>,
    /// What the node may reach here, in the string form an operator types, instead of the default
    /// `http:app`.
    #[serde(default)]
    pub grants: Vec<String>,
    /// Labels filed on the node's record once it pairs, applied on a fresh pairing only — see
    /// `role` above.
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    /// Initial ACL policy (`preset`, `allow`, `deny`) filed on a fresh pairing alongside `role`.
    #[serde(default, skip_serializing_if = "adi_acl::AclPolicy::is_empty")]
    pub acl: adi_acl::AclPolicy,
}

/// `GET /api/fleet/invites` — every invite minted here that is still open (unspent and
/// unexpired); a spent or expired one is pruned rather than listed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetInvites {
    pub invites: Vec<FleetPendingInvite>,
}

/// One entry in [`FleetInvites`] — enough to show what it was minted for, and to cancel it by.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetPendingInvite {
    /// Identifies this invite for `POST /api/fleet/invites/cancel` — the nonce inside its token.
    /// Already a bearer secret kept to this machine's own panel, and not a new exposure: anything
    /// that can reach the panel can mint a fresh invite outright (`fleet_invite`'s own rule).
    pub nonce: String,
    /// Unix seconds after which it is refused.
    pub expires: u64,
    pub petname: Option<String>,
    pub username: Option<String>,
    pub role: Option<String>,
    #[serde(default)]
    pub grants: Vec<String>,
    #[serde(default)]
    pub labels: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "adi_acl::AclPolicy::is_empty")]
    pub acl: adi_acl::AclPolicy,
}

/// Request body for `POST /api/fleet/invites/cancel`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetInviteCancel {
    pub nonce: String,
}

/// What a spent invite bought — the answer to `POST /api/fleet/join`.
///
/// Pairing is symmetric, so this describes a relationship both machines now
/// hold: the far side filed this one under [`petname`](Self::petname) with `http:app`, and this
/// one filed the far side under [`viewer`](Self::viewer) with the same. Two names for two
/// registries, never conflated — §2's rule, at the one moment both are minted.
///
/// **[`password`](Self::password) is the only copy that will ever exist.** Both machines keep a
/// salted verifier and neither keeps the plaintext, so a page that answers with this has to show
/// it and then let it go, the way the CLI prints it once to a terminal. It is answered over the
/// same channel the panel is read on: loopback locally, and over the mesh behind the node's own
/// password plus an `http:app` grant.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetJoined {
    /// What the fleet that accepted this machine now calls it — the label *its* registry pinned,
    /// derived from the nickname this machine offered, or a suggestion when that name was taken.
    pub petname: String,
    /// What this machine now calls the far side, and therefore the label in
    /// `<service>.<viewer>.n.adi` here. This is the name to open, never
    /// [`petname`](Self::petname), which resolves only in the other machine's registry.
    pub viewer: String,
    /// The far side's `EndpointId` — the identity of record for the relationship (§2), and what an
    /// operator confirms out of band.
    pub viewer_key: String,
    /// The username the browser prompt wants.
    pub username: String,
    /// The password it wants, in plaintext, once. Stored nowhere on either machine.
    pub password: String,
    /// What the far side may reach here, in the string form an operator reads: a fresh pairing
    /// carries `http:app` and nothing else.
    pub grants: Vec<String>,
    /// The registry as it stands now, so the page updates from this one round-trip — the contract
    /// every other fleet mutation keeps.
    pub fleet: FleetState,
}

impl FleetJoined {
    /// The far side's control panel: `app.<viewer>.n.adi` (§1) — the one link this credential was
    /// minted to open.
    #[must_use]
    pub fn app_host(&self) -> String {
        node_app_host(&self.viewer)
    }
}

// ---- projects (metadata manifests under ~/.adi/mono/projects) -----------------------

/// One registered project, flattened for the wire: the id (its directory name) plus the
/// `config.toml` manifest's fields. `archived_at` is `None` while the project is active.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Project {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The id of the project this one nests under (a sub-project), or `None` for top-level.
    #[serde(default)]
    pub parent: Option<String>,
    pub created_at: u64,
    #[serde(default)]
    pub archived_at: Option<u64>,
}

impl Project {
    /// Whether the project is archived (soft-deleted).
    #[must_use]
    pub fn is_archived(&self) -> bool {
        self.archived_at.is_some()
    }
}

/// `GET /api/projects` — every registered project. Each mutation endpoint returns a fresh
/// one of these, so the client updates without a second request (as the mesh endpoints do).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectsState {
    pub projects: Vec<Project>,
}

/// Request body registering a project — `POST /api/projects/create`. The server generates the
/// project id (a UUID); callers supply only the display name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewProject {
    /// The human-facing display name (required, non-blank).
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The id of the project to nest the new one under (a sub-project); blank/omitted
    /// registers a top-level project. Must name a registered project.
    #[serde(default)]
    pub parent: Option<String>,
}

/// Request body naming a project — `POST /api/projects/archive`, `/unarchive`, and `/remove`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectRef {
    pub id: String,
}

/// Request body for `POST /api/projects/rename` — give a project a new id (its slug: the word in
/// its URL, and the name of its directory under `projects/`).
///
/// The id is not a display name — that is [`Project::name`], and editing one is not editing the
/// other. `new_id` must be a single path segment of letters, digits, `.`, `-`, or `_`, and must
/// not already be taken.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenameProject {
    /// The project to rename.
    pub id: String,
    /// The id it should have.
    pub new_id: String,
}

/// Response from `POST /api/projects/rename` — what the rename did, plus the fresh project list so
/// the client refreshes in one round-trip (as every other project mutation does).
///
/// The counts are what *followed* the project into its new id. They are worth reporting rather
/// than assuming: a project id is written down in half the store, and "renamed, and 4 secrets and
/// 2 agents came with it" is the difference between a rename somebody can trust and one they have
/// to go and check.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectRenamed {
    /// The new id — where the project now lives.
    pub id: String,
    /// The id it had before.
    pub from: String,
    /// Sub-projects re-parented onto the new id.
    pub subprojects: usize,
    /// Tools re-filed under it.
    pub tools: usize,
    /// Agent definitions re-pointed at it.
    pub agents: usize,
    /// Triggers re-pointed at it.
    pub triggers: usize,
    /// Project-scoped secrets re-encrypted into the new scope.
    pub secrets: usize,
    /// Knowledge bases moved to the new scope.
    pub knowledge: usize,
    /// Whether the project's database moved with it.
    pub database: bool,
    /// Stores that could not be carried across, each said in a sentence. Empty on a clean rename.
    #[serde(default)]
    pub warnings: Vec<String>,
    /// The fresh project list.
    pub projects: ProjectsState,
}

/// Request body for `POST /api/hive/start` — launch one hive service's runner. `project` is the
/// owning project id, or `None` for the global front-door hive.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartService {
    #[serde(default)]
    pub project: Option<String>,
    pub service: String,
}

/// Response from `POST /api/hive/start` — the launched service, its injected port, and the child pid.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartResult {
    pub service: String,
    pub port: Option<u16>,
    pub pid: u32,
}

/// Response from `POST /api/hive/stop` — the stopped service and the port whose listener was killed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StopResult {
    pub service: String,
    pub port: Option<u16>,
}

/// Request body for `POST /api/hive/create` — add a service to a project's `.adi/hive.yaml`.
/// Responds with the fresh [`ProjectDetail`] so the page updates in one round-trip.
///
/// A service runs one of two runner kinds: a **script** (`run` is the shell command) or a
/// **docker** container (`docker` is set). Set exactly one — `docker` wins if both are given.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewService {
    /// The owning project id (services are always project-scoped; the global front-door
    /// hive is hand-edited, not API-managed).
    pub project: String,
    /// The service name — the key under `services:` and the ports-manager lease segment.
    pub name: String,
    /// The runner command (`runner.script.run`), executed via `sh -c`. Required for a script
    /// runner; ignored (may be empty) when `docker` is set.
    #[serde(default)]
    pub run: String,
    /// The proxied host (`proxy.host`, e.g. `demo.adi`); omitted → no front-door route.
    #[serde(default)]
    pub host: Option<String>,
    /// An explicit `http` port; omitted → a `` ports-manager.get('<project>/<name>', 'http') ``
    /// command is written instead, so the port is leased on read. This is the **host** port —
    /// for a docker runner it maps to the container port in [`NewServiceDocker::container_port`].
    #[serde(default)]
    pub port: Option<u16>,
    /// The runner's working directory, relative to the project dir (`runner.script.working_dir`).
    /// Script runner only.
    #[serde(default)]
    pub working_dir: Option<String>,
    /// Restart policy (`always` | `on-failure` | `no`); omitted → adi-hive's default.
    #[serde(default)]
    pub restart: Option<String>,
    /// Start policy (`always` | `on-demand`); omitted → adi-hive's default, which is `on-demand`
    /// for a service with a [`host`](Self::host) and `always` for one without. An `on-demand`
    /// service is not started with the hive: the front door starts it when a request arrives for
    /// its host, and stops it again once [`idle_stop`](Self::idle_stop) passes without one.
    #[serde(default)]
    pub start: Option<String>,
    /// On-demand only: how long the service may go unvisited before it is stopped (`1h`, `30m`,
    /// `90s`, or a bare number of seconds). Omitted → adi-hive's default of one hour.
    #[serde(default)]
    pub idle_stop: Option<String>,
    /// On-demand only: how long that stop waits after the `SIGTERM` before it escalates to
    /// `SIGKILL`. Omitted → adi-hive's default of 30 seconds.
    #[serde(default)]
    pub stop_grace: Option<String>,
    /// When set, the service is a **Docker container** runner (`runner.docker`) rather than a
    /// script — see [`NewServiceDocker`].
    #[serde(default)]
    pub docker: Option<NewServiceDocker>,
}

/// The docker-runner half of a [`NewService`] — the fields the create form collects for a
/// container service (`runner.docker`). Mirrors adi-hive's `Docker` config; only `image` is
/// required. Host ports stay adi-hive's job (the service's leased `http` port); `container_port`
/// is the port inside the container that host `http` port forwards to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewServiceDocker {
    /// The image to run, e.g. `nginx:1.27` (required).
    pub image: String,
    /// The container port the service's `http` host port forwards to (`docker.ports.http`).
    #[serde(default)]
    pub container_port: Option<u16>,
    /// Bind mounts, compose `host:container[:mode]` syntax (relative host paths resolve against
    /// the project dir).
    #[serde(default)]
    pub volumes: Vec<String>,
    /// Extra container environment (`docker.environment`), as `KEY=VALUE` entries.
    #[serde(default)]
    pub environment: BTreeMap<String, String>,
    /// Image pull policy (`always` | `missing` | `never`), or omitted for docker's default.
    #[serde(default)]
    pub pull: Option<String>,
    /// Raw extra `docker run` flags (`docker.args`) — the escape hatch for anything not modelled.
    #[serde(default)]
    pub args: Vec<String>,
    /// Override the image's default command (`docker.command`), appended after the image.
    #[serde(default)]
    pub command: Vec<String>,
}

/// What a hive service is doing right now, as `GET /api/hive` reports it.
///
/// Four states rather than a running flag, because an **on-demand** service that is not running is
/// not the same thing as one that is down: it is waiting to be visited, which is exactly what it was
/// configured to do. Reading them as the same is how a healthy hive looks half-broken.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ServiceState {
    /// Its port is answering.
    Running,
    /// A visit started it and it has not answered yet. Only an on-demand service reports this, and
    /// only while the hive that supervises it says so.
    Starting,
    /// An on-demand service, stopped because nobody has asked for it — the policy working, not a
    /// fault. A visit brings it back.
    IdleStopped,
    /// Not running, and nothing is waiting to start it.
    #[default]
    Stopped,
}

impl ServiceState {
    /// How the state reads in the panel — the same words the API uses.
    #[must_use]
    pub fn label(self) -> &'static str {
        match self {
            Self::Running => "running",
            Self::Starting => "starting",
            Self::IdleStopped => "idle-stopped",
            Self::Stopped => "stopped",
        }
    }
}

/// One named port a service declares (`rollout.recreate.ports.<key> = <port>`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServicePort {
    pub key: String,
    pub port: u16,
}

/// A service read from a project's `.adi/hive.yaml` — a read-only summary for the detail view.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProjectService {
    pub name: String,
    /// The proxied host (`proxy.host`), e.g. `demo.adi`.
    #[serde(default)]
    pub host: Option<String>,
    /// Declared ports (`rollout.recreate.ports`).
    #[serde(default)]
    pub ports: Vec<ServicePort>,
    /// The runner command (`runner.script.run`), if the service runs a local process.
    #[serde(default)]
    pub run: Option<String>,
    /// Restart policy (`restart`), e.g. `on-failure`.
    #[serde(default)]
    pub restart: Option<String>,
    /// Start policy: `on-demand` (what a service with a host means by saying nothing) or `always`.
    /// Already settled by the server, never the file's blank.
    #[serde(default)]
    pub start: Option<String>,
    /// On-demand only: how long the service may go unvisited before it is stopped (`idle_stop`).
    #[serde(default)]
    pub idle_stop: Option<String>,
    /// Whether the service's primary port is currently listening.
    #[serde(default)]
    pub running: bool,
    /// The fuller answer [`running`](Self::running) cannot give: an on-demand service that is
    /// stopped *because nobody asked for it* reads differently from one that is simply down.
    /// `#[serde(default)]` so a payload from a server that predates the field still deserializes.
    #[serde(default)]
    pub state: ServiceState,
    /// What the process holding that port costs right now; `None` when the service is down
    /// or the host could not sample it.
    #[serde(default)]
    pub usage: Option<ProcessUsage>,
}

/// `GET /api/projects/<id>` — one project's manifest plus the services parsed from its
/// `.adi/hive.yaml` ("inside" the project). `has_hive` distinguishes "no hive.yaml" from
/// "hive.yaml with no services".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ProjectDetail {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The id of the project this one nests under (a sub-project), or `None` for top-level.
    #[serde(default)]
    pub parent: Option<String>,
    pub created_at: u64,
    #[serde(default)]
    pub archived_at: Option<u64>,
    /// Whether a `.adi/hive.yaml` exists for this project.
    pub has_hive: bool,
    pub services: Vec<ProjectService>,
    /// The direct sub-projects of this project, sorted by id — so the detail page lists them
    /// without a second request.
    #[serde(default)]
    pub subprojects: Vec<Project>,
}

impl ProjectDetail {
    /// Whether the project is archived (soft-deleted).
    #[must_use]
    pub fn is_archived(&self) -> bool {
        self.archived_at.is_some()
    }
}

// ---- tasks (the task tree under ~/.adi/mono/tasks/tasks.json) ------------------------

/// One task, flattened for the wire. `status` is the stored lifecycle state
/// (`open`/`done`/`archived`); `effective` is the computed status
/// (`ready`/`blocked`/`done`/`archived`, derived from the stored state plus direct children).
/// `parent` is the id of the parent task, if any — the client rebuilds the tree from these links.
// Not `Eq`: `input`/`output_schema`/`result` carry `serde_json::Value`, which is `PartialEq` but
// not `Eq`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TaskRow {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub details: Option<String>,
    pub status: String,
    pub effective: String,
    #[serde(default)]
    pub project: Option<String>,
    /// Where this task's work happens — the directory a run picking it up should start in, or
    /// `None` when the task has no opinion and the run starts where its agent is defined to.
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub assignee: Option<String>,
    pub children_total: usize,
    pub children_open: usize,
    pub created_at: u64,
    pub updated_at: u64,
    /// The input a run picking this up was given — a workflow's `ctx.task` most often. `None` for
    /// an ordinary task, whose instructions are [`details`](Self::details) alone.
    #[serde(default)]
    pub input: Option<serde_json::Value>,
    /// The JSON Schema a `--result`/the panel's own completion form must satisfy — spec section
    /// F: a person task's `output_schema` is what the panel renders a form from. `None` means
    /// `complete` accepts anything (or nothing).
    #[serde(default)]
    pub output_schema: Option<serde_json::Value>,
    /// The value this task was completed with, once validated — `None` until completion.
    #[serde(default)]
    pub result: Option<serde_json::Value>,
    /// Why an agent gave up on this task, if one has — a fact, not a status (`status` stays
    /// `open`); see `adi_tasks::Task::give_up_reason`'s own doc for why.
    #[serde(default)]
    pub give_up_reason: Option<String>,
    /// The workflow run this task is a step of, or `None` for a task nobody's workflow owns.
    #[serde(default)]
    pub workflow_run: Option<String>,
}

/// `GET /api/tasks` — every task in the tree as a flat list, ordered by task number. The client
/// nests them into a tree by `parent`.
// Not `Eq`: `TaskRow` carries `serde_json::Value` fields, which are `PartialEq` but not `Eq`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TasksState {
    pub tasks: Vec<TaskRow>,
}

/// Request body creating a task — `POST /api/tasks/create`. Only `title` is required; a given
/// `parent` must be an existing task id (which makes the new task a subtask). The create endpoint
/// returns a fresh [`TasksState`], so the client refreshes the tree from one round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewTask {
    pub title: String,
    #[serde(default)]
    pub details: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
    /// Where this task's work happens (`~` allowed). Omitted, a subtask inherits its parent's.
    #[serde(default)]
    pub cwd: Option<String>,
    /// Optional assignee (agent or person name).
    #[serde(default)]
    pub assignee: Option<String>,
}

/// Request body editing a task's mutable fields — `POST /api/tasks/update`. Absent (`None`) fields
/// are left unchanged; `Some("")` clears an optional field (or detaches `parent` to root). Returns
/// a fresh [`TasksState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateTask {
    pub id: String,
    #[serde(default)]
    pub title: Option<String>,
    #[serde(default)]
    pub details: Option<String>,
    #[serde(default)]
    pub tag: Option<String>,
    #[serde(default)]
    pub assignee: Option<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    #[serde(default)]
    pub parent: Option<String>,
}

/// `GET /api/tasks/conversations` — count of linked agent conversations per task id, plus the
/// names of any agents currently running a conversation linked to that task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskConversationsState {
    pub counts: std::collections::BTreeMap<String, usize>,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub running_agents: std::collections::BTreeMap<String, Vec<String>>,
}

/// One conversation linked to a task, for `GET /api/tasks/detail`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskConversationDto {
    pub agent: String,
    pub run_id: String,
    pub title: String,
    pub preview: String,
    pub turn_count: usize,
    /// Unix milliseconds of the conversation's last activity (or start).
    pub last_activity: u64,
    pub running: bool,
}

/// One event in a task's activity timeline, for `GET /api/tasks/detail`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskActivityDto {
    /// One of `"created"`, `"subtask"`, `"message"`, `"status"`, `"updated"`.
    pub kind: String,
    pub what: String,
    /// Unix seconds when the event occurred.
    pub at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub related_task_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
}

/// One comment attached to a task, for `GET /api/tasks/detail` and `GET /api/tasks/comments`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskCommentDto {
    pub id: String,
    pub task_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub author: Option<String>,
    pub body: String,
    /// Unix seconds when the comment was created.
    pub created_at: u64,
}

/// `GET /api/tasks/comments?id=<id>` — comments on one task in chronological order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskCommentsState {
    pub id: String,
    pub comments: Vec<TaskCommentDto>,
}

/// Request body for `POST /api/tasks/comments/add`. Returns a fresh [`TaskCommentsState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddTaskComment {
    pub id: String,
    pub body: String,
    #[serde(default)]
    pub author: Option<String>,
}

/// Request body for `POST /api/tasks/comments/delete`. Returns a fresh [`TaskCommentsState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeleteTaskComment {
    pub id: String,
    pub comment_id: String,
}

/// `GET /api/tasks/detail?id=<id>` — linked conversations, comments, and activity timeline for one task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskDetailState {
    pub id: String,
    pub conversations: Vec<TaskConversationDto>,
    pub activity: Vec<TaskActivityDto>,
    #[serde(default)]
    pub comments: Vec<TaskCommentDto>,
}

/// Request body naming one task — `POST /api/tasks/archive` and `POST /api/tasks/reopen`. Both
/// return a fresh [`TasksState`], so the client refreshes the tree from one round-trip. `cascade`
/// applies only to archive: when set, the task's open descendants are archived along with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskRef {
    pub id: String,
    #[serde(default)]
    pub cascade: bool,
}

/// Request body for `POST /api/tasks/complete` — spec section F: a person's own form, rendered
/// from [`TaskRow::output_schema`], submits here exactly like `adi-mono tasks complete --result`.
/// Validated server-side against the same `output_schema`; a mismatch refuses with the JSON
/// pointer path the server-side validator names, same as the CLI. Returns a fresh [`TasksState`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CompleteTask {
    pub id: String,
    /// Omit for a task with no `output_schema` (nothing to validate); required otherwise.
    #[serde(default)]
    pub result: Option<serde_json::Value>,
}

/// Request body for `POST /api/tasks/give-up` — the panel's form of `adi-mono tasks give-up
/// --reason`. Stores a fact (`give_up_reason`); `status` is left exactly as it was. Returns a
/// fresh [`TasksState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GiveUpTask {
    pub id: String,
    pub reason: String,
}

// ---- tools (user CLIs under ~/.adi/mono/tools, run by agents) ------------------------

/// One registered tool, flattened for the wire. A tool is a small CLI an agent runs. It is
/// either **owned** (its script lives in the store) or **linked** (`path` points at an existing
/// file). `bin_name` is the `.bin/<name>` shim an agent invokes it by. `archived_at` is `None`
/// while the tool is active.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolDto {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The script language/interpreter: `sh` or `ts`.
    pub runtime: String,
    /// Whether this tool links an existing file on disk (rather than owning a script in the store).
    #[serde(default)]
    pub linked: bool,
    /// The linked target's absolute path, or `None` for an owned tool.
    #[serde(default)]
    pub path: Option<String>,
    /// The `.bin/<name>` shim file name an agent runs this tool by.
    pub bin_name: String,
    /// The project this tool is filed under (its id), or `None` for a global tool.
    #[serde(default)]
    pub project: Option<String>,
    /// Whether this is a built-in **system** tool (an adi-ecosystem CLI). System tools are their
    /// own category, protected from hard delete, and enabled per-agent like any other tool.
    #[serde(default)]
    pub system: bool,
    /// Whether this tool has an attached `ui.html` interactive snippet template.
    #[serde(default)]
    pub has_ui: bool,
    pub created_at: u64,
    #[serde(default)]
    pub archived_at: Option<u64>,
}

impl ToolDto {
    /// Whether the tool is archived (soft-deleted).
    #[must_use]
    pub fn is_archived(&self) -> bool {
        self.archived_at.is_some()
    }
}

/// `GET /api/tools` — every registered tool, plus the `.bin` directory agents put on their PATH.
/// Each mutation endpoint returns a fresh one, so the client refreshes from one round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolsState {
    pub tools: Vec<ToolDto>,
    /// The absolute path of `~/.adi/mono/tools/.bin` — the directory holding the shims.
    pub bin_dir: String,
}

/// Request body creating an **owned** tool — `POST /api/tools/create`. The server generates the
/// id and writes a starter script (unless `content` seeds it). `name` and `runtime` are required.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewTool {
    pub name: String,
    /// The script language: `sh` or `ts`.
    pub runtime: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The project to file the tool under (its id); blank/omitted saves a global tool.
    #[serde(default)]
    pub project: Option<String>,
    /// Seed the new script with this text instead of the runtime template.
    #[serde(default)]
    pub content: Option<String>,
}

/// Request body linking an existing file as a tool — `POST /api/tools/link`. `name` defaults to
/// the file's stem and `runtime` is inferred from the extension when omitted.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkTool {
    /// The absolute or relative path to an existing sh/ts file (never copied).
    pub path: String,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub runtime: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
}

/// Request body naming a tool — `POST /api/tools/archive`, `/unarchive`, `/remove`,
/// `/script/read`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolRef {
    pub id: String,
}

/// `POST /api/tools/script/read` and `/script/write` — a tool's script text. `path` is the
/// resolved on-disk location (the owned file in the store, or the linked target).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolScript {
    pub id: String,
    pub path: String,
    pub content: String,
    pub runtime: String,
}

/// Request body saving a tool's script — `POST /api/tools/script/write`. Owned scripts are
/// written into the store; a linked tool's target file is written through (the user linked it to
/// edit it here).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteToolScript {
    pub id: String,
    pub content: String,
}

/// `POST /api/tools/ui/read` and `/ui/write` — a tool's optional `ui.html` snippet template.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolUi {
    pub id: String,
    pub path: String,
    pub content: String,
    pub has_ui: bool,
}

/// Request body saving or clearing a tool's `ui.html` snippet template — `POST /api/tools/ui/write`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteToolUi {
    pub id: String,
    pub content: String,
}

/// Request body running a tool — `POST /api/tools/run`. `args` are forwarded to the script.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunTool {
    pub id: String,
    #[serde(default)]
    pub args: Vec<String>,
}

/// `POST /api/tools/run` — the captured outcome of a one-off run plus the fresh tools state, so
/// the page refreshes in one round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolRunResult {
    pub id: String,
    /// The process exit code, or `None` if it was killed by a signal.
    #[serde(default)]
    pub exit_code: Option<i32>,
    /// Whether the run exited cleanly (`exit_code == 0`).
    pub ok: bool,
    /// The run's combined stdout+stderr.
    pub output: String,
    pub state: ToolsState,
}

// ---- mcp (MCP server definitions under ~/.adi/mono/mcp) -----------------------------

/// One header/env value: written out in full, or naming a secret to resolve at launch instead —
/// the wire mirror of `adi_mcp::Value`. `#[serde(untagged)]` tells the two apart by shape: a bare
/// string is a literal, an object naming `secret` is a reference, optionally with a `prefix`
/// glued onto the resolved value (`"Bearer "` being the usual reason one is needed at all).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum McpValueDto {
    Literal(String),
    Secret {
        secret: String,
        #[serde(default, skip_serializing_if = "String::is_empty")]
        prefix: String,
    },
}

/// How an MCP server is reached — the wire mirror of `adi_mcp::Transport`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum McpTransportDto {
    Http {
        url: String,
        #[serde(default)]
        headers: BTreeMap<String, McpValueDto>,
    },
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: BTreeMap<String, McpValueDto>,
    },
}

/// Non-secret summary of a remote HTTP MCP server's effective OAuth 2.1 connection.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpOAuthStatusDto {
    pub connected: bool,
    /// `"agent"` for a per-agent override, or `"global"` for the inherited machine-wide default.
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default)]
    pub has_refresh: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

/// Response from `POST /api/mcp/oauth/start`: the browser authorization URL to open while the
/// local loopback listener waits for the redirect.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpOAuthStarted {
    pub authorize_url: String,
    pub redirect_uri: String,
}

/// One registered MCP server definition, as `GET /api/mcp` and every mutation below answer it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerDto {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The project this server is filed under (its id), or `None` for a global server.
    #[serde(default)]
    pub project: Option<String>,
    pub transport: McpTransportDto,
    /// Every secret name this definition's headers/env declare (never a value) — what
    /// `agents save --mcp` is really attaching, and what an agent still needs attached for the
    /// server to actually authenticate.
    #[serde(default)]
    pub required_secrets: Vec<String>,
    /// The subset of `required_secrets` this machine has no value for at all, global or this
    /// server's own project scope — not whether any particular agent has it *attached*, which is
    /// a question about the agent, not the server. What the installer/editor tells the operator
    /// is still missing.
    #[serde(default)]
    pub missing_secrets: Vec<String>,
    /// OAuth 2.1 connection status when the user has signed in to this HTTP MCP server.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth: Option<McpOAuthStatusDto>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// `GET /api/mcp` — every registered server. Each mutation below returns a fresh one, so the
/// client refreshes from one round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServersState {
    pub servers: Vec<McpServerDto>,
}

/// `POST /api/mcp/save` — create or replace a server definition, the whole object at once (the
/// same shape `SaveEmbeddingBackend` and `llm backends save` already use: a handful of fields,
/// where an omit-to-keep save would be how a header quietly disappears).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveMcpServer {
    pub id: String,
    /// Defaults to `id` when blank.
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub project: Option<String>,
    pub transport: McpTransportDto,
}

/// Request body naming a server — `POST /api/mcp/remove`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServerRef {
    pub id: String,
}

/// Request body naming a server and optional agent — `POST /api/mcp/oauth/start` and
/// `POST /api/mcp/oauth/disconnect`. Omit `agent` for the global default; set `agent` for a
/// per-agent override.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpOAuthRef {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// Request body for `POST /api/mcp/app/tools` — list tools and MCP App bindings for one server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppToolsReq {
    pub server_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default)]
    pub refresh: bool,
}

/// One MCP tool with parsed MCP Apps (`_meta.ui`) metadata.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppToolDto {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default)]
    pub input_schema: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ui_resource_uri: Option<String>,
    #[serde(default)]
    pub visibility: Vec<String>,
    #[serde(default)]
    pub read_only: bool,
}

/// Response from `POST /api/mcp/app/tools`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppToolsResp {
    pub server_id: String,
    pub tools: Vec<McpAppToolDto>,
}

/// Request body for `POST /api/mcp/app/agent-catalog` — discover UI-enabled tools across an
/// agent's attached MCP servers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppAgentCatalogReq {
    pub agent: String,
}

/// Per-server MCP App discovery result in [`McpAppAgentCatalogResp`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppServerCatalogDto {
    pub server_id: String,
    #[serde(default)]
    pub tools: Vec<McpAppToolDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Response from `POST /api/mcp/app/agent-catalog`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppAgentCatalogResp {
    pub agent: String,
    pub servers: Vec<McpAppServerCatalogDto>,
}

/// Request body for `POST /api/mcp/app/resource` and `POST /api/mcp/app/resource/raw`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppResourceReq {
    pub server_id: String,
    pub uri: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// Content Security Policy allowlists declared by an MCP App `ui://` resource.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppCspDto {
    #[serde(default)]
    pub connect_domains: Vec<String>,
    #[serde(default)]
    pub resource_domains: Vec<String>,
    #[serde(default)]
    pub frame_domains: Vec<String>,
    #[serde(default)]
    pub base_uri_domains: Vec<String>,
}

/// Response from `POST /api/mcp/app/resource`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppResourceResp {
    pub uri: String,
    pub mime_type: String,
    pub html: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefers_border: Option<bool>,
    #[serde(default)]
    pub csp: McpAppCspDto,
    #[serde(default)]
    pub permissions: BTreeMap<String, serde_json::Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub domain: Option<String>,
}

/// Request body for `POST /api/mcp/app/call` — execute an app-visible tool on the owning server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppCallReq {
    pub server_id: String,
    pub tool: String,
    #[serde(default)]
    pub arguments: serde_json::Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
}

/// Response from `POST /api/mcp/app/call` and `POST /api/mcp/app/resource/raw`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpAppRpcResp {
    pub result: serde_json::Value,
}

// ---- agents (AgentDef definitions under ~/.adi/mono/agents) --------------------------

/// UI/schema metadata for the Agents create/edit form. The backend owns this so adding a
/// backend or exposing another backend-specific parameter doesn't require a webapp rebuild that
/// hardcodes the new option list or placeholder text.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentFormSpec {
    pub backends: Vec<AgentBackendOption>,
    pub fields: Vec<AgentFormField>,
    /// The ready-made ways to stand an agent up, in the order the setup page offers them. The
    /// onboarding wizard renders these instead of a bare backend picker; the last one is the
    /// manual escape hatch onto the full field list.
    #[serde(default)]
    pub presets: Vec<AgentSetupPreset>,
}

/// One ready-made way to stand an agent up — "Claude Code SDK", "Kimi API key" — holding
/// everything that choice implies: the backend it saves as, the arguments it pins without asking,
/// the handful of fields still worth a question, and the API key it stores as a secret. The last
/// preset is [`AgentSetupPreset::manual`]: it pins nothing and hands the user the whole schema.
///
/// Server-owned because every value in it is backend knowledge — which provider id, which
/// environment variable holds its key, which endpoint it lives at. A client that hardcoded those
/// would drift from the backends the moment one moved.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSetupPreset {
    pub id: String,
    pub label: String,
    /// One line under the picker: what this choice actually runs, and on whose credentials.
    pub blurb: String,
    /// The backend id this preset saves as. Empty on the manual preset, which asks instead.
    #[serde(default)]
    pub backend: String,
    /// The arguments this preset writes. A key that also appears in `fields` is a **prefill** the
    /// user can still edit; every other key is pinned and never shown.
    #[serde(default)]
    pub arguments: BTreeMap<String, String>,
    /// The fields to ask for, named from [`AgentFormSpec::fields`] and rendered in this order.
    /// Empty on the manual preset, which renders everything the chosen backend takes.
    #[serde(default)]
    pub fields: Vec<String>,
    /// The API key this preset stores as a global secret and attaches to the agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret: Option<AgentSetupSecret>,
    /// Whether this preset drops the user into the full schema-driven form — the backend picker
    /// and every field that backend takes — instead of its own short list.
    #[serde(default)]
    pub manual: bool,
}

/// The API key a preset asks for: the environment variable the backend reads it from (which is
/// also the secret's name), and the copy for its input. The value itself is stored through
/// `POST /api/secrets/set` and attached to the agent — it never rides along in the agent manifest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSetupSecret {
    /// The environment variable the backend reads the key from — also the secret's name.
    pub env: String,
    pub label: String,
    #[serde(default)]
    pub hint: String,
    #[serde(default)]
    pub placeholder: String,
    /// Whether the agent cannot run without it. `false` where a CLI login is the other way in.
    #[serde(default)]
    pub required: bool,
}

/// One selectable agent backend in the form: an `executor:what` pair, where the executor is the
/// run mechanism (`pty` / `process` / `harness` / `wasm`) and the suffix is what it runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentBackendOption {
    pub id: String,
    pub label: String,
    pub executor: String,
    #[serde(default)]
    pub model_placeholder: String,
    /// Suggested models for this backend, shown as one-tap chips on the Model picker. The bare
    /// aliases / ids a user most often wants; anything else is still typed into the same field.
    #[serde(default)]
    pub model_suggestions: Vec<String>,
}

/// One rendered form control. `backend_ids`, `executors`, and `providers` are visibility
/// filters (any match shows the field); all empty means the field is always visible.
/// `providers` matches the `provider` argument of the `harness:adi` backend only.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentFormField {
    pub name: String,
    pub label: String,
    #[serde(rename = "type")]
    pub kind: AgentFormFieldKind,
    #[serde(default)]
    pub placeholder: String,
    #[serde(default)]
    pub hint: String,
    #[serde(default)]
    pub options: Vec<AgentFormOption>,
    #[serde(default)]
    pub backend_ids: Vec<String>,
    #[serde(default)]
    pub executors: Vec<String>,
    #[serde(default)]
    pub providers: Vec<String>,
    #[serde(default)]
    pub mono: bool,
    #[serde(default)]
    pub wide: bool,
    #[serde(default)]
    pub numeric: bool,
    #[serde(default)]
    pub required: bool,
    /// Whether a single run may be launched with this field set to something else — what the
    /// composer's run settings offer (see [`AgentRunOverrides`]).
    ///
    /// Server-owned like the rest of this spec, and for the same reason: which dials are safe and
    /// useful to turn for one job is backend knowledge, and a client that hardcoded the list would
    /// drift from the backends the moment one gained a knob. Off by default — a field is part of
    /// what the agent *is* until somebody decides otherwise.
    #[serde(default)]
    pub run_override: bool,
    /// Which object this field really belongs to — the agent, or the LLM backend answering for it.
    /// The LLM backends editor is built from it: a runtime's login block is its `Credential`
    /// fields, its dials are its `Dial` fields, and everything else is the agent's and is not
    /// asked for there.
    ///
    /// Server-owned for the same reason as [`run_override`](Self::run_override): which arguments
    /// name a login and which turn a dial is backend knowledge, and the split is already written
    /// down twice on this side (`llm::backend::CREDENTIAL_KEYS`, `llm::migrate::DIAL_KEYS`).
    #[serde(default)]
    pub owner: AgentFieldOwner,
}

/// Whether a form field describes the agent, the login its backend uses, or a dial on that
/// backend's model — the split between an agent's identity and one
/// complete way to answer a turn.
///
/// The **model** is deliberately not a variant: it is a field of its own on a backend (params that
/// name a model are refused at save time) and the picker for it is built from the runtime option's
/// own `model_placeholder` / `model_suggestions`, not from this list.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentFieldOwner {
    /// The agent's own — its identity, its tools, and how its executor is driven. The default, so
    /// a field nobody has classified stays where it has always been.
    #[default]
    Agent,
    /// Part of the login: which subscription or key answers. Two backends naming the same one
    /// share a hold, which is why this is never overridable per agent row.
    Credential,
    /// A dial: how hard the model runs. Set on the backend, and respellable per agent row.
    Dial,
}

/// A select option for a form field.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentFormOption {
    pub value: String,
    pub label: String,
}

/// The small set of controls the client knows how to render from [`AgentFormField`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentFormFieldKind {
    Text,
    Number,
    Select,
    Checkbox,
    Textarea,
    /// A space-separated tool spec (as passed to `--allowed-tools`) edited two ways at once: a
    /// row of toggle chips for the well-known tools in `options`, over a free-text input for the
    /// same string, so scoped specifiers like `Bash(git *)` can still be typed by hand.
    ToolPicker,
    /// A single model value edited two ways at once: a row of single-select suggestion chips
    /// (the selected backend's `model_suggestions`) over a free-text input, so any other model
    /// alias or id can still be typed by hand.
    ModelPicker,
}

/// One row of an agent's ordered backend list — the wire twin of `adi_agents::AgentBackendEntry`.
///
/// Stated here rather than re-exported because the page cannot link `adi-agents`, which links
/// SQLite. The JSON is identical, so the two are interchangeable on the wire.
///
/// `overrides` may respell the row's **model and dials only**. The login is never overridable: a
/// different credential is a different backend, and the server refuses a row that tries.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentBackendRowDto {
    /// The id of the backend this row names — a file in `llm/backends/`.
    pub backend: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub overrides: BTreeMap<String, serde_json::Value>,
}

/// One agent definition on the wire. ADI-owned metadata remains top-level; everything interpreted
/// by the selected backend is nested under `arguments`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentDto {
    pub name: String,
    pub backend: String,
    #[serde(default)]
    pub arguments: BTreeMap<String, serde_json::Value>,
    pub executor: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub starred: bool,
    /// The project this agent is filed under (its id), or `None` for a global agent.
    #[serde(default)]
    pub project: Option<String>,
    /// Optional agent avatar: `preset:<id>` or `upload:<hash>.<ext>`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    /// Resolved API URL for an uploaded avatar (`/api/agents/avatar/<hash>.<ext>`), if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    /// The ids of the adi **tools** enabled for this agent (its per-tool checkboxes). Each becomes
    /// a shim in the agent's own `.bin` at launch. Named `bin_tools` to stay distinct from the LLM
    /// `--allowed-tools` in `arguments.tools`.
    #[serde(default)]
    pub bin_tools: Vec<String>,
    /// The ids of the `adi-mcp` **MCP server** definitions given to this agent's runs, beside
    /// ADI's own per-conversation server (`adi_agents::backends::mcp`) — see `adi-mcp`'s crate
    /// docs for the definition's own shape.
    #[serde(default)]
    pub mcp: Vec<String>,
    /// Shell commands really run before this agent's first message reaches the model, in order —
    /// its standing orientation read. Same shell, directory, `PATH` and environment as the agent's
    /// own `Bash`; the real output is carried into the opening message, framed as the tool calls
    /// it was, and recorded on that turn as steps.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prelude: Vec<String>,
    /// The knowledge bases this agent works with, written as `global/<name>`,
    /// `project:<id>/<name>`, or `agent:<name>/<base>`. A wish list rather than a grant: what the
    /// agent may actually reach is decided by the three isolation levels at read time.
    #[serde(default)]
    pub knowledge: Vec<String>,
    /// Whether the agent keeps a memory of its own — the `agent:<name>/memory` base, which it
    /// alone writes and every other agent may read.
    #[serde(default)]
    pub memory: bool,
    /// Whether the dispatch tick may hand this agent ready tasks `assignee` names it as. Off by
    /// default: a task sits `ready` and untouched until its agent opts in.
    #[serde(default)]
    pub dispatch: bool,
    /// Which agents this one's runs may launch: an exact name, a glob (`dr-*`), `project:<id>`
    /// (every agent filed directly under that project), or `*` (everything). Empty means this
    /// agent's runs may launch no agents. **Only a human may set or change this** — a save made
    /// from inside a run drops whatever it says here (see `Agents::save`). Each rule carries how
    /// many currently-registered agents it matches right now (ADI-MONO-114), computed with the
    /// same matcher enforcement uses, so the count an editor reads is never a guess.
    #[serde(default)]
    pub can_spawn: Vec<CanSpawnRuleDto>,
    /// The agents whose own `can_spawn` would let them launch *this* one — the reverse of
    /// [`can_spawn`](Self::can_spawn), never stored on this agent at all, only computed from
    /// everyone else's. Editable from this side (ADI-MONO-114) through
    /// `POST /api/agents/spawn-rule`: an `exact` entry may be removed directly (it names nothing
    /// but this agent), one reached only through a pattern points at the caller's own page instead.
    #[serde(default)]
    pub spawned_by: Vec<SpawnedByDto>,
    /// The ordered list of LLM backends this agent may answer on — its whole model configuration.
    /// Row 1 is what a new conversation starts on; the rest are what it falls to, in order, when a
    /// backend runs out. Empty means this agent has not been migrated and still answers on
    /// [`backend`](Self::backend) plus its [`arguments`](Self::arguments).
    #[serde(default)]
    pub backends: Vec<AgentBackendRowDto>,
    /// The secrets attached to this agent (its per-secret checkboxes). Each is a `(scope, name)`
    /// reference; at launch exactly these are decrypted and injected into the run's environment
    /// under their literal names — an explicit allowlist, never the whole scope.
    #[serde(default)]
    pub secrets: Vec<SecretRef>,
    /// Extra directories prepended to the run's `PATH`, ahead of the machine's own — how an agent
    /// pins a toolchain (a project's nvm node, say) that the default `PATH` doesn't point at. `~`
    /// and `$HOME` are expanded at launch.
    #[serde(default)]
    pub path: Vec<String>,
    /// Extra environment variables for the run, under their literal names. `PATH` is not settable
    /// here — it is built from `path` above.
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    /// Who created this definition, in `adi_agents::launcher`'s vocabulary (`human`,
    /// `agent:<name>`, `automation`) — empty for every agent that predates this field, which today
    /// is every agent (it has no backfill). Read-only: set once at creation and never editable.
    #[serde(default)]
    pub created_by: String,
    pub created_at: u64,
    pub updated_at: u64,
    /// Whether this agent runs with nobody watching. It changes one thing: the `Ask` tool refuses,
    /// telling the run to decide for itself and say what it assumed — because a question nobody
    /// will see is the work stopping without failing.
    #[serde(default)]
    pub unattended: bool,
    /// Whether this agent has `PyCode` — a Python interpreter its conversation keeps between
    /// calls, beside `Bash`. Off unless switched on; an agent with it off is not told it exists.
    #[serde(default)]
    pub pycode: bool,
    /// Whether this agent has `TsCode` — the same in TypeScript, on Bun. Independent of
    /// [`pycode`](Self::pycode): either, both or neither.
    #[serde(default)]
    pub tscode: bool,
    /// Code-only: the language — `"typescript"` or `"python"` — of the interpreter that is this
    /// agent's single tool, with every other tool a function its code calls. Absent for an agent
    /// with its ordinary tools, which is every agent unless somebody switched this on. While it
    /// is set, [`pycode`](Self::pycode) and [`tscode`](Self::tscode) decide nothing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_only: Option<String>,
    /// Per-agent policy for the `ReportToAdi` tool: `"inherit"`, `"auto"`, `"confirm"`, or
    /// `"disabled"`.
    #[serde(default = "default_adi_reports_policy")]
    pub adi_reports: String,
    /// Whether this agent's backend has a run adapter, i.e. whether ▶ Run can work at all.
    #[serde(default)]
    pub runnable: bool,
    /// Whether this agent has a live pty session or detached process right now.
    #[serde(default)]
    pub running: bool,
    /// The busiest lifecycle across every run of this agent — see [`RunState`]. `Waiting` when
    /// nothing is running but at least one run is going to move again on its own (a pending await,
    /// a queued message, or an unanswered question); `None` from a server too old to know about it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<RunState>,
    /// Whether a run of *this* agent would be refused right now — the global cap is full, or its
    /// project's is. The client uses it to offer "Run anyway" instead of walking into a 429.
    #[serde(default)]
    pub at_run_limit: bool,
    /// What this agent's backend can do. Carried by the *listing* and not only by an open run,
    /// because some of it has to be known before a run exists: whether the composer that starts a
    /// conversation offers to attach an image is decided while the box is still empty.
    #[serde(default = "default_caps")]
    pub caps: AgentCapabilities,
}

/// `GET /api/agents` — every registered agent definition, sorted by name. Each mutation endpoint
/// returns a fresh one, so the client refreshes from one round-trip.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentsState {
    pub agents: Vec<AgentDto>,
    pub form: AgentFormSpec,
    /// How many runs may be live at once before an unforced launch is refused; `0` means no limit.
    #[serde(default)]
    pub max_concurrent_runs: u32,
    /// How many runs are live right now, across every agent — the number weighed against the limit,
    /// so the client can say "at the limit" before it asks.
    #[serde(default)]
    pub running_runs: u32,
    /// The per-project caps and loads: one entry for every project that has a cap of its own or
    /// something running. A project not listed here has no cap of its own and nothing live.
    #[serde(default)]
    pub project_run_limits: Vec<ProjectRunLimit>,
    /// Whether a fresh conversation is retitled from its opening message by a local model, once one
    /// answers (`POST /api/agents/auto-title`). On by default.
    #[serde(default)]
    pub auto_title_enabled: bool,
    /// Whether an `agent:<name>` launch outside the caller's own `can_spawn` is actually refused
    /// (ADI-MONO-113): `"observe"` (the default) or `"enforce"`. Set with
    /// `POST /api/agents/spawn-policy`.
    #[serde(default)]
    pub spawn_policy: String,
    /// What enforcing `can_spawn` today would have stopped (ADI-MONO-114): every recorded
    /// `agent:<name>` launch whose target does not match that caller's *current* rules, grouped
    /// caller → target. Derived fresh on every read, not stored — see `Agents::spawn_refusals`.
    /// An empty list is the signal that it is safe to switch `spawn_policy` to `enforce`.
    #[serde(default)]
    pub spawn_refusals: Vec<SpawnRefusalDto>,
}

/// One rule on [`AgentDto::can_spawn`], with how many currently-registered agents it matches
/// right now (ADI-MONO-114) — computed with `adi_agents::spawn::allows`, the same matcher
/// enforcement itself calls, so this count is never a client-side guess.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CanSpawnRuleDto {
    pub rule: String,
    #[serde(default)]
    pub matches: u32,
}

/// One caller allowed to launch a given agent, and which of its own rules is responsible
/// (ADI-MONO-114) — a row of [`AgentDto::spawned_by`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnedByDto {
    pub caller: String,
    /// The rule on the caller's own `can_spawn` responsible for the match — an exact name, a
    /// glob, `project:<id>`, or `*`.
    pub via: String,
    /// Whether `via` is this agent's exact name — the only shape removable from this agent's own
    /// page (`POST /api/agents/spawn-rule` with `agent: caller, rule: via, add: false`). A
    /// pattern/`project:<id>`/`*` match is shown as "via `via`" and points at the caller's own
    /// page instead.
    #[serde(default)]
    pub exact: bool,
}

/// One caller → target pair whose recorded launches do not match the caller's *current*
/// `can_spawn` (ADI-MONO-114) — a row of [`AgentsState::spawn_refusals`]. The panel's Allow button
/// sends `caller` and `target` straight into `POST /api/agents/spawn-rule`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnRefusalDto {
    pub caller: String,
    pub target: String,
    /// How many recorded launches this pair covers.
    #[serde(default)]
    pub count: u32,
    /// The most recent of them, unix milliseconds.
    #[serde(default)]
    pub last_at: u64,
}

/// One project's slice of the run caps: what it is allowed and what it is using.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectRunLimit {
    pub project: String,
    /// This project's own cap; `0` means it has none and is bounded only by the global limit.
    #[serde(default)]
    pub max_concurrent_runs: u32,
    /// How many of this project's runs are live right now.
    #[serde(default)]
    pub running_runs: u32,
}

/// Request body for `POST /api/agents/limit` — set how many runs may be live at once. With
/// `project` set it is that project's own cap (`0` clears it, leaving only the global limit);
/// without, the global one (`0` lifts it). A project cap narrows the global number, never lifts it.
/// Both bind automatic launches (a trigger, a queued chat turn); a human overrides them per run
/// with `force`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetRunLimit {
    pub max_concurrent_runs: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

/// Request body for `POST /api/agents/spawn-policy` — `"observe"` or `"enforce"`; see
/// [`AgentsState::spawn_policy`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetSpawnPolicy {
    pub spawn_policy: String,
}

/// Request body for `POST /api/agents/spawn-rule` — add or remove one exact rule in `agent`'s own
/// `can_spawn` (ADI-MONO-114), without touching anything else on its definition. What the
/// "would have been refused" list's Allow button sends (`agent` is the caller there), and what
/// editing "Can be launched by" from a target's own page sends (`agent` is the *caller* the rule
/// is added to there, never the page a person is looking at). Answers with the fresh
/// [`AgentsState`], like every other mutation on this page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnRuleEdit {
    /// Whose `can_spawn` to change.
    pub agent: String,
    /// The exact rule text — a name, a glob, `project:<id>`, or `*`. Removing matches only this
    /// exact string; a caller reached through a pattern is not removable this way (see
    /// `Agents::set_can_spawn_rule`).
    pub rule: String,
    /// `true` to add `rule` (a no-op if already present), `false` to remove it.
    pub add: bool,
}

/// Request body for `POST /api/agents/auto-title` — turn the auto-title guesser on or off. It is
/// the standing preference, not a per-chat setting: a person who never wants a model naming their
/// chats turns it off once here rather than undoing a guess on every conversation.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetAutoTitle {
    pub enabled: bool,
}

/// Request body for `POST /api/agents/save` — create or update an agent definition (an upsert
/// keyed by `name`). Only `name` is required; model configuration lives on the `backends` chain
/// and engine settings in `arguments`. Timestamps are owned by the server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SaveAgent {
    pub name: String,
    /// The `executor:what` runtime, for an agent that lists **no** `backends`. One that has a chain
    /// takes its runtime from the backend it starts on and this is ignored — the store does not
    /// write a field it derives. **Omit to keep whatever the agent already has.**
    #[serde(default)]
    pub backend: Option<String>,
    /// The system prompt and the engine's settings: its allowed tools, permission mode, turn cap.
    /// **Omit to keep whatever the agent already has**, exactly as for `bin_tools` below; send an
    /// empty map to actually clear. A stated map replaces the stored one and is never merged into
    /// it, because leaving a key out is how the agent editor removes one.
    #[serde(default)]
    pub arguments: Option<BTreeMap<String, serde_json::Value>>,
    /// **Omit to keep whatever the agent already has**, exactly as for `bin_tools` below; send an
    /// empty list to actually clear. Only the full agent editor and onboarding offer the field,
    /// and a save from a form that doesn't must not strip an agent's tags by saying nothing.
    #[serde(default)]
    pub tags: Option<Vec<String>>,
    /// Omitted means unchanged, for the same reason as `tags`.
    #[serde(default)]
    pub starred: Option<bool>,
    /// The project to file the agent under (its id). **Omit to keep whatever the agent already
    /// has**; send a blank string to make it global. A project is not a label — it decides which
    /// database, secrets, and knowledge bases the agent's runs reach — so unfiling one has to be
    /// something a request *said*, never something it failed to mention.
    #[serde(default)]
    pub project: Option<String>,
    /// Optional agent avatar (`preset:<id>` or `upload:<hash>.<ext>`). **Omit to keep whatever
    /// the agent already has**; send an empty string to clear back to the default icon.
    #[serde(default)]
    pub avatar: Option<String>,
    /// The ids of the adi **tools** enabled for this agent (its per-tool checkboxes). Each becomes
    /// a shim in the agent's own `.bin` at launch. Named `bin_tools` to stay distinct from the LLM
    /// `--allowed-tools`. **Omit to keep whatever the agent already has**, exactly as for `path`
    /// and `env` below — a form that doesn't offer the tool checkboxes must not un-tick them by
    /// saying nothing. Send an empty list to actually clear.
    #[serde(default)]
    pub bin_tools: Option<Vec<String>>,
    /// The ids of the `adi-mcp` **MCP server** definitions given to this agent's runs, beside
    /// ADI's own per-conversation server (see [`AgentDto::mcp`]). **Omit to keep whatever the
    /// agent already has**, for the same reason as `bin_tools`; send an empty list to clear.
    #[serde(default)]
    pub mcp: Option<Vec<String>>,
    /// The commands every run of this agent really runs before its first message reaches the model
    /// (see [`AgentDto::prelude`]). **Omit to keep whatever the agent already has**, for the same
    /// reason as `bin_tools`; send an empty list to clear.
    #[serde(default)]
    pub prelude: Option<Vec<String>>,
    /// The knowledge bases this agent works with (see [`AgentDto::knowledge`]). **Omit to keep
    /// whatever the agent already has**, for the same reason as `bin_tools`; send an empty list
    /// to clear.
    #[serde(default)]
    pub knowledge: Option<Vec<String>>,
    /// Whether the agent keeps its own memory (see [`AgentDto::memory`]). Omitted means
    /// unchanged — a save from a form that never offered the toggle must not take an agent's
    /// memory away.
    #[serde(default)]
    pub memory: Option<bool>,
    /// Whether this agent opts into the dispatch tick (see [`AgentDto::dispatch`]). Omitted means
    /// unchanged, for the same reason as `memory`.
    #[serde(default)]
    pub dispatch: Option<bool>,
    /// Which agents this one's runs may launch (see [`AgentDto::can_spawn`]). **Omit to keep
    /// whatever the agent already has**, for the same reason as `bin_tools`; send an empty list
    /// to clear. The store drops this outright when the save itself was made from inside a run —
    /// see `Agents::save` — so sending it from a run's own tool changes nothing.
    #[serde(default)]
    pub can_spawn: Option<Vec<String>>,
    /// The agent's ordered backend list (see [`AgentDto::backends`]). **Omit to keep whatever the
    /// agent already has**, for the same reason as `bin_tools`; send an empty list to clear it,
    /// which drops the agent back to its legacy `backend` + `arguments`.
    #[serde(default)]
    pub backends: Option<Vec<AgentBackendRowDto>>,
    /// The secrets to attach to this agent (its per-secret checkboxes). Each is a `(scope, name)`
    /// reference; only these are decrypted and injected into the agent's runs — an allowlist.
    /// **Omit to keep whatever the agent already has**, as for `bin_tools`; send an empty list to
    /// detach them all. A save that silently detached them would leave the agent's runs missing
    /// the credentials they were built around.
    #[serde(default)]
    pub secrets: Option<Vec<SecretRef>>,
    /// Extra directories for the run's `PATH` (see [`AgentDto::path`]). **Omit to keep whatever the
    /// agent already has** — only the full agent editor sends these, so a form that doesn't offer
    /// them (the meta setup, the project panel) can save without silently clearing them. Send an
    /// empty list to actually clear.
    #[serde(default)]
    pub path: Option<Vec<String>>,
    /// Extra environment variables for the run (see [`AgentDto::env`]). Omitted means unchanged,
    /// exactly as for `path` above; an empty table clears.
    #[serde(default)]
    pub env: Option<BTreeMap<String, String>>,
    /// Whether the agent runs unattended (see [`AgentDto::unattended`]). **Omit to keep whatever
    /// the agent already has** — only the full agent editor offers it, so the meta setup and the
    /// project panel can save without silently switching it off.
    #[serde(default)]
    pub unattended: Option<bool>,
    /// Whether the agent has `PyCode` (see [`AgentDto::pycode`]). **Omit to keep whatever the
    /// agent already has**, as for `unattended` and for the same reason: only the full agent
    /// editor offers it, and a save from anywhere else must not quietly take a tool away.
    #[serde(default)]
    pub pycode: Option<bool>,
    /// Whether the agent has `TsCode` (see [`AgentDto::tscode`]). Omit to keep, as above.
    #[serde(default)]
    pub tscode: Option<bool>,
    /// The agent's code-only language (see [`AgentDto::code_only`]): `"typescript"` or
    /// `"python"` switches the mode on, `""` switches it off, and **omitting it keeps whatever
    /// the agent already has** — for the same reason as the two above. Anything else is refused.
    #[serde(default)]
    pub code_only: Option<String>,
    /// Per-agent policy for `ReportToAdi`: `"inherit"`, `"auto"`, `"confirm"`, or `"disabled"`.
    /// Omit to keep whatever the agent already has.
    #[serde(default)]
    pub adi_reports: Option<String>,
    /// The agent's previous name when an edit renames it. The manifest is moved first (keeping
    /// `created_at`), then saved under `name`, so no orphan is left behind. Omitted — or equal to
    /// `name` — for a plain create/update.
    #[serde(default)]
    pub rename_from: Option<String>,
    /// Who is creating this definition, in `adi_agents::launcher`'s vocabulary — recorded only if
    /// this save turns out to be the one that *creates* the agent; an edit's value is ignored, the
    /// store keeps whatever the definition already has (see `Agents::save`).
    ///
    /// Absent means `human`, mirroring `launched_by` on `POST /api/agents/run`: this endpoint's
    /// caller is the control panel, and somebody is looking at it. A caller that is not a person —
    /// the CLI, another agent's tool — must send its own value rather than leaving a person's name
    /// on a definition it created.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub created_by: Option<String>,
}

/// Request body naming an agent — `POST /api/agents/delete`, `/api/agents/stop`, `/api/agents/peek`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentRef {
    pub name: String,
}

/// Request body for `POST /api/agents/avatar/set` — update an existing agent's avatar without
/// rewriting its other fields. Send `avatar: ""` or `null` to clear back to the default icon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetAgentAvatar {
    pub name: String,
    #[serde(default)]
    pub avatar: Option<String>,
}

/// `POST /api/agents/run` request: the agent to launch and its initial task. The agent is only a
/// template — each launch starts an independent run from those settings. Headless backends
/// (`process` / `harness`) use `message` as the opening prompt (required there — see the handler);
/// answerable runners may continue that new conversation later. Interactive (pty) backends ignore
/// it and type into the session.
// Not `Eq`: an override's value is arbitrary JSON, whose float case has no total equality. Nothing
// compares two launch requests anyway — a launch is made, not diffed.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunAgent {
    pub name: String,
    #[serde(default)]
    pub message: String,
    /// Images to attach to the opening message, by the ids `POST /api/agents/attachment` minted.
    ///
    /// Ids rather than bytes because the bytes are already on the server: a composer uploads a
    /// screenshot the moment it is pasted, so that a slow upload happens while the message is still
    /// being typed rather than after Send is pressed. An id that no longer resolves is one fewer
    /// image, not a refused launch.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<String>,
    /// Where *this* run starts, overriding the directory its manifest implies. For a caller that
    /// points one agent definition at a different target each launch — a recon pass, a per-repo
    /// reviewer — where no stored field can hold the answer. Absent/blank leaves the manifest and
    /// the agent's project to decide.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub working_dir: Option<String>,
    /// Launch even when the concurrency limit is full — a human's deliberate "run it anyway", after
    /// a refusal or straight from a UI that can already see the cap is full. Never set by anything
    /// the platform starts on its own.
    #[serde(default)]
    pub force: bool,
    /// Commands to really run before this run's opening message reaches the model, after the
    /// agent's own `prelude` and in this order. Their real output — exit status included — is
    /// carried into that message as already-executed tool calls, and recorded on the opening turn
    /// as steps.
    ///
    /// For a caller that already knows the agent's first tool call and would rather spend a
    /// subprocess on it than a model turn.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub pre_run: Vec<String>,
    /// Settings this one run replaces in the agent's definition — a different model, a looser
    /// permission mode — without editing the agent. Applied to the launch *and* to every later turn
    /// of the conversation it opens, so a chat cannot answer its second message as a different agent
    /// than its first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub overrides: Option<AgentRunOverrides>,
    /// Who is asking, in the vocabulary of `adi_agents::launcher` — recorded on the session and
    /// read back by the rail's "started by me" filter.
    ///
    /// Absent means `human`, because this endpoint's caller is the control panel and somebody is
    /// looking at it. A caller that is *not* a person — a script, another agent's tool — says so
    /// here rather than leaving a person's name on the run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launched_by: Option<String>,
    /// Which of the agent's LLM backends this conversation begins on, by id — the "start at" picker
    /// on the new-chat form. Absent (nearly every launch) starts on the agent's first row.
    ///
    /// It **rotates** the list rather than cutting it: starting at the third backend runs that one,
    /// then the first, then the second, so a run begun on a second choice still has everywhere else
    /// to fall when that one runs out. Ids only — the row numbers a hand-written manifest may also
    /// use are not something the panel offers.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_at: Option<String>,
    /// Pin this run to one backend with nothing behind it — the deliberate opposite of
    /// [`start_at`](Self::start_at), for asking a particular model a particular question. When that
    /// backend runs out the run stops and asks, because there is nowhere to move to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub only: Option<String>,
}

/// What one launch replaces in its agent's definition — the wire form of `adi_agents::RunOverrides`.
///
/// Three states per key, and the middle one is the reason this is a map of optional values rather
/// than a copy of the agent's arguments: **absent** inherits what the agent is defined with,
/// **empty string** unsets the argument for this run (back to the engine's default), and anything
/// else replaces it. A control the user never touched sends nothing at all.
///
/// Deliberately settings only — a model, a permission mode, an effort. A run cannot grant itself a
/// tool, a secret or a knowledge base it was not given: those are the agent's identity rather than
/// its dials.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct AgentRunOverrides {
    /// Backend arguments to replace, by the same names [`AgentFormField::name`] uses.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub arguments: BTreeMap<String, serde_json::Value>,
    /// Whether this run is unattended, when the launch means to differ from the agent. `None`
    /// inherits, which is not the same as `Some(false)`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unattended: Option<bool>,
}

/// How much of a conversation a reader wants back — the transcript's **lazy read**.
///
/// Flattened into every request that answers with one ([`RunRef`], [`ReplyToRun`], [`AnswerRun`],
/// [`UnqueueFromRun`]), so "which page, folded or not" is one vocabulary rather than a convention
/// each endpoint re-invents. Every field defaults to the answer those endpoints have always given —
/// the whole conversation, every call spelled out — so a client that says nothing gets what it
/// always got, and an older server that has never heard of them ignores them and does the same.
/// That is the whole compatibility story: the fold is something a reader opts into.
///
/// It exists because a conversation is watched **once a second** while it is open, and the answer
/// grew without bound: 3.4 MB across 46 turns on the machine this was written on, 84% of it tool
/// input and output the transcript keeps folded away.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TranscriptView {
    /// How many of the newest turns to answer with. `None` is all of them.
    /// [`AgentPeek::total_turns`] says what they are a window onto.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
    /// Page backwards: answer with the `limit` turns *before* this one (exclusive), rather than the
    /// newest. What "earlier messages" asks for, and the one read here that is cut in SQL — the
    /// older turns are never loaded, let alone decoded.
    ///
    /// A page that is not the newest carries no answer-in-flight and no queued messages: those live
    /// at the end of the conversation, and repeating them at the foot of every page a reader opened
    /// would show the same live answer several times over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub before: Option<usize>,
    /// Whether runs of tool calls may be sent as headers ([`AgentStep::Calls`]) instead of their
    /// contents, to be fetched per run by `POST /api/agents/run/steps` when a reader opens one.
    ///
    /// Opt-in because it changes the *shape* of a step, and a client too old to know the `calls`
    /// kind would fail to read the whole transcript over it. On this machine's longest conversation
    /// it is the difference between 3.4 MB and 39 KB, and a folded run draws exactly what a closed
    /// one always drew.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub fold: bool,
    /// Optional explicit list of platform event types (or trailing-dot prefixes like `"agent."`)
    /// that stay visible outside compacted action groups. When `None`, [`default_event_visibility`]
    /// is used.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visible_events: Option<Vec<String>>,
    /// Optional explicit list of platform event types (or trailing-dot prefixes) to hide
    /// completely from the transcript (neither standalone nor counted in compacted action groups).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden_events: Option<Vec<String>>,
}

/// Request naming one specific run of an agent — `POST /api/agents/run/peek` and `/run/stop`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunRef {
    #[serde(default)]
    pub name: String,
    pub run_id: String,
    /// Which page of the transcript to answer with, for the endpoints that answer with one. Ignored
    /// by the rest — `/run/stop` stops a run whatever a reader wanted to see of it.
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// `POST /api/agents/run/steps` request — the calls behind one folded run.
///
/// `turn` is the turn's own place in the conversation ([`AgentTurn::seq`]), and `from`/`to` are the
/// half-open range of steps the [`AgentStep::Calls`] header named. Asking for a range is what makes
/// this one read per run opened rather than one per call.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunSteps {
    pub name: String,
    pub run_id: String,
    pub turn: usize,
    #[serde(default)]
    pub from: usize,
    /// Exclusive. `0` (or anything past the end) means "to the end of the turn".
    #[serde(default)]
    pub to: usize,
}

/// `POST /api/agents/run/steps` answer — the steps of one range of one turn, spelled out.
///
/// It echoes what it is a range *of*, so a late answer for a run the reader has since scrolled past
/// is filed against the right run instead of the one now in its place.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSteps {
    pub name: String,
    pub run_id: String,
    pub turn: usize,
    pub from: usize,
    /// The steps themselves, never folded — this *is* the unfolding.
    #[serde(default)]
    pub steps: Vec<AgentStep>,
}

/// `POST /api/agents/run/react` request — toggles an emoji reaction on turn `seq` of a run.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReactToRunMessage {
    #[serde(default)]
    pub name: String,
    pub run_id: String,
    pub seq: usize,
    pub emoji: String,
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// `POST /api/agents/run/hide` request — hide one session from the chat rail, or (`hidden: false`)
/// bring it back. Nothing about the run changes: it keeps running, and keeps its log and transcript.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HideRun {
    pub name: String,
    pub run_id: String,
    pub hidden: bool,
}

/// `POST /api/agents/run/star` request — mark one conversation as kept, or (`starred: false`) let it
/// go. Nothing about the run changes, but unlike hiding this outlives the rail: a starred session is
/// exempt from the per-agent session cap, so the mark is what keeps a conversation from ageing out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StarRun {
    pub name: String,
    pub run_id: String,
    pub starred: bool,
}

/// `POST /api/agents/run/rename` request — give one conversation a name of its own, replacing the
/// title a listing would otherwise derive from what it was opened with. A blank `title` clears it
/// back to that default rather than setting an empty one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenameRun {
    pub name: String,
    pub run_id: String,
    pub title: String,
}

/// `POST /api/agents/run/reply` request — say `message` into an answerable agent conversation
/// (`run_id` is the conversation id). It becomes the next turn, or — while the agent is still
/// answering — waits in that conversation's queue. The runner capability decides whether a backend
/// is answerable; anything else rejects it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReplyToRun {
    pub name: String,
    pub run_id: String,
    pub message: String,
    /// Images attached to this reply, by the ids `POST /api/agents/attachment` minted — see
    /// [`RunAgent::attachments`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<String>,
    /// When this should be heard, if it queues at all — see [`QueueMode`]. Defaults to `asap` so
    /// replies reach a running turn on its next step unless the caller explicitly asks for
    /// `regular` (wait for the turn in flight to end).
    #[serde(default = "default_reply_mode")]
    pub mode: QueueMode,
    /// Which page of the conversation to answer with. The reply's answer is a fresh snapshot, and a
    /// sender that reads its chat twenty turns at a time does not want the other four hundred back
    /// for having said something.
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// Default [`ReplyToRun::mode`] when a client omits it: deliver on the next step (`Asap`).
fn default_reply_mode() -> QueueMode {
    QueueMode::Asap
}

/// When a queued message wants to be heard — the wire twin of `adi_agents::store::QueueMode`.
///
/// `Asap` (the default for [`ReplyToRun`]) asks to overtake the queue and reach the model at the
/// earliest point a *running* turn can hear anything at all — which only `harness:adi` has a door
/// for (the top of its next tool-calling round). `Regular` waits for the turn in flight to end.
/// Every other backend — `harness:claude-sdk`'s vendor CLI, and `process:*`, which hands a message
/// to a spawned child once and never speaks to it again — has no such door, so an `Asap` message
/// queued behind one of those is simply heard when the run ends, same as `Regular` would be. This
/// asks to overtake the queue; it is not a promise every engine can keep.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum QueueMode {
    #[default]
    Regular,
    Asap,
}

/// Whether to omit [`AgentTurn::mode`] on the wire — every turn that was never `Asap`, which is
/// nearly all of them, and every turn that is not still queued at all.
#[allow(clippy::trivially_copy_pass_by_ref)]
fn is_regular(mode: &QueueMode) -> bool {
    *mode == QueueMode::Regular
}

/// One image attached to a message: enough to draw it, not the bytes themselves.
///
/// The bytes are fetched once from `GET /api/agents/attachment/<id>`. A transcript is polled every
/// second, and one that inlined its images would re-send every screenshot in the conversation on
/// every tick.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAttachment {
    /// What to fetch the bytes by, and what to name it in a send.
    pub id: String,
    /// The original filename, for the reader — a pasted screenshot is named by whoever pasted it.
    #[serde(default)]
    pub name: String,
    /// `image/png`, `image/jpeg`, `image/webp` or `image/gif`.
    #[serde(default)]
    pub media_type: String,
    /// Bytes on disk, so a client can show the size without asking for the file.
    #[serde(default)]
    pub size: u64,
}

/// `POST /api/agents/run/answer` request — settle the question a conversation is waiting on, with
/// one reply per question in the order they were asked.
///
/// `ask` names the ask being answered so a card left open in another tab cannot settle the question
/// that has since replaced it; omit it to answer whatever is pending. Either way exactly one caller
/// wins — the loser gets a 404 rather than starting a second turn on a settled question.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnswerRun {
    pub name: String,
    pub run_id: String,
    #[serde(default)]
    pub ask: Option<String>,
    pub replies: Vec<String>,
    /// Which page of the conversation to answer with — see [`ReplyToRun::view`].
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// One question a run stopped to ask, on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentQuestion {
    /// Two or three words naming the decision — the chip beside the question.
    #[serde(default)]
    pub header: String,
    pub question: String,
    /// The answers offered as one tap. Empty means free text only.
    #[serde(default)]
    pub options: Vec<AgentChoice>,
    #[serde(default)]
    pub multi_select: bool,
}

/// One offered answer: what the button says, and what choosing it implies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentChoice {
    pub label: String,
    #[serde(default)]
    pub description: String,
}

/// A run's request for a human decision — everything the card needs to draw itself.
///
/// Carried on [`AgentRunInfo`] (so a listing can badge the conversations that need somebody) and on
/// [`AgentPeek`] (so the open chat can draw the card). Present only while it is unanswered: a
/// settled ask is history, and history is the transcript's job.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAsk {
    pub id: String,
    /// Unix milliseconds it was asked.
    #[serde(default)]
    pub asked_at: u64,
    /// What the run was doing when it stopped to ask, in its own words.
    #[serde(default)]
    pub note: String,
    pub questions: Vec<AgentQuestion>,
    /// Unix milliseconds after which the run's own defaults are taken instead, if it named a
    /// deadline. The client counts down against it — an answer that arrives after this has no
    /// question left to settle.
    #[serde(default)]
    pub deadline: Option<u64>,
    /// The first question plus how many came with it: one line, fit for a rail badge.
    #[serde(default)]
    pub headline: String,
}

/// One row of the cross-agent "needs you" inbox: an unanswered ask, and enough about the
/// conversation it came from to open it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingAsk {
    pub agent: String,
    /// The conversation blocked on it — the `run_id` every other agent endpoint takes.
    pub run_id: String,
    /// That conversation's title (the message it was opened with, cut short).
    #[serde(default)]
    pub conversation: String,
    pub ask: AgentAsk,
}

/// `GET /api/agents/questions` — every unanswered question across every agent, oldest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingAsks {
    pub asks: Vec<PendingAsk>,
}

/// One goal on a conversation: what would make it done, and where it got to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentGoal {
    pub id: String,
    pub agent: String,
    /// The conversation it is nudged into — the `run_id` every other agent endpoint takes.
    pub run_id: String,
    pub text: String,
    /// `open`, `met`, or `given_up`.
    pub state: String,
    /// `human` or `agent` — whether somebody set this or the run set it for itself.
    #[serde(default)]
    pub set_by: String,
    #[serde(default)]
    pub created_at: u64,
    /// How many times the conversation has been asked about it. Shown because nothing closes a goal
    /// on the run's behalf, so a number that keeps climbing is the only sign of a run circling one.
    #[serde(default)]
    pub nudges: u64,
    #[serde(default)]
    pub closed_at: Option<u64>,
    /// The evidence a `met` carried, or the reason a give-up did.
    #[serde(default)]
    pub note: String,
}

/// `POST /api/agents/prompts` request — what a person already said to one agent.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct PromptsOf {
    #[serde(default)]
    pub name: String,
    /// How many distinct prompts to answer with; `0` takes the server's default.
    #[serde(default)]
    pub limit: usize,
}

/// One prompt a person sent an agent, start prompt or reply — what the composer offers to send
/// again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentPrompt {
    pub text: String,
    /// Unix milliseconds it was last sent.
    pub at: u64,
    /// How many times the same words were sent among the recent ones read.
    #[serde(default)]
    pub times: usize,
}

/// The answer to `POST /api/agents/prompts`: distinct prompts, newest first.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AgentPrompts {
    pub prompts: Vec<AgentPrompt>,
}

/// `POST /api/agents/goals` request — one conversation's goals, or (with neither field) every open
/// goal on the machine.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct GoalsOf {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub run_id: String,
}

/// `POST /api/agents/goal/set` request — write a goal onto a conversation, or reword one.
///
/// `goal` names an existing goal to reword; without it this creates a new one. A conversation may
/// carry several, so creating never replaces.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SetGoal {
    pub name: String,
    pub run_id: String,
    pub text: String,
    #[serde(default)]
    pub goal: Option<String>,
}

/// `POST /api/agents/goal/close` request — close a goal, one way or the other.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct CloseGoal {
    pub goal: String,
    /// `met` closes it as done; anything else closes it as given up on. Two spellings rather than a
    /// boolean because the caller is naming an action, and `met: false` is not what giving up means.
    #[serde(default)]
    pub as_: String,
    /// The evidence, or the reason.
    #[serde(default)]
    pub note: String,
}

/// The answer to every goal endpoint: the goals in question, newest state included.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AgentGoals {
    pub goals: Vec<AgentGoal>,
}

/// One pending await on a conversation: the wake it left itself, and what is holding it.
///
/// A conversation registers these with the `Await` tool, and an action that starts something and
/// returns before it ends — launching another agent, most of all — registers one on its caller's
/// behalf. Either way the run has stopped and is coming back by itself, which is a state no other
/// field on a run says: `running: false` reads it as finished, and it is not.
///
/// Mirrors `adi_agents::awaits::Await`, minus the parts only the worker needs (`cwd`, the raw
/// `when` filter): what a reader wants is what it is waiting for and when it gives up.
/// OAuth login action metadata attached to an [`AgentAwait`] created by `McpAuth`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAwaitMcpAuth {
    pub server: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub server_name: Option<String>,
}

/// Metadata attached to an [`AgentAwait`] created by `ReportToAdi` when user confirmation is
/// required, so the chat UI renders a review & Send / Decline card.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAwaitAdiReport {
    pub report_id: String,
    pub kind: String,
    pub title: String,
    pub description: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub severity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub component: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<String>,
}

fn default_adi_reports_policy() -> String {
    "inherit".to_string()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentAwait {
    /// The await's id — what `POST /api/agents/await/ignore` names to drop it.
    pub id: String,
    /// The run's note to its future self, handed back verbatim when the wake lands. Usually the
    /// most human line here: it is the only part a person wrote.
    #[serde(default)]
    pub note: String,
    /// One line saying what would wake it — `adi_agents::awaits::Await::describe`, rendered by the
    /// server so a client never has to reassemble "on X carrying Y, if the check passes" itself.
    #[serde(default)]
    pub summary: String,
    /// The event patterns it is watching, if any.
    #[serde(default)]
    pub events: Vec<String>,
    /// Payload fields a matching event must carry (e.g. `agent`, `run_id` when waiting on another
    /// agent's run).
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub when: std::collections::BTreeMap<String, String>,
    /// Its next deadline, as Unix **seconds** — the unit the store keeps, not the milliseconds the
    /// rest of this module uses, because an await's clock is whole seconds all the way down.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<u64>,
    /// How long it re-arms for when a check says "not yet" — what makes a deadline a poll.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub every: Option<u64>,
    /// The command that decides whether a candidate is really the moment.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<String>,
    /// When it gives up, as Unix seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    /// When it was registered, as Unix seconds.
    #[serde(default)]
    pub created_at: u64,
    /// Present when this await is waiting for an MCP OAuth 2.1 login so the UI can show a Sign in
    /// button directly in the chat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub mcp_auth: Option<AgentAwaitMcpAuth>,
    /// Present when this await is waiting for the user to confirm or decline sending a staged
    /// `ReportToAdi` bug/feedback/feature report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub adi_report: Option<AgentAwaitAdiReport>,
}

/// `POST /api/agents/adi-report/approve` and `/decline` request body.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ResolveAdiReport {
    pub name: String,
    pub run_id: String,
    pub id: String,
}

/// `POST /api/agents/await/ignore` request — drop one pending await of one conversation.
///
/// Scoped to the conversation, exactly as `adi_agents::awaits::ignore` is: an id travels in plain
/// text and every await in the store is one directory apart, so without the pair naming the
/// conversation one caller could cancel another's wake and leave it waiting on something that is
/// never coming.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct IgnoreAwait {
    pub name: String,
    pub run_id: String,
    pub id: String,
}

/// The answer to `POST /api/agents/await/ignore`: what the conversation is still waiting on.
///
/// The remainder rather than the record that went, so a caller that drops one does not have to
/// subtract it from a list it may already have re-fetched.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AgentAwaits {
    pub awaits: Vec<AgentAwait>,
}

/// `POST /api/agents/run/unqueue` request — drop the message at `index` from a conversation's queue,
/// before it is ever asked. Out-of-range is a no-op, not an error: a queued message that started its
/// turn between the click and the request is simply gone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnqueueFromRun {
    pub name: String,
    pub run_id: String,
    pub index: usize,
    /// Which page of the conversation to answer with — see [`ReplyToRun::view`].
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// `POST /api/agents/run/rewind` request — cut a conversation back to just before the user message
/// numbered `seq` ([`AgentTurn::seq`]), so it can be said again differently. That turn and every
/// turn after it are dropped, here and in the engine's own history.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RewindConversation {
    pub name: String,
    pub run_id: String,
    pub seq: usize,
    /// Which page of the conversation to answer with — see [`ReplyToRun::view`].
    #[serde(default, flatten)]
    pub view: TranscriptView,
}

/// One message in a harness conversation's transcript: a `user` question or an `assistant` answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentTurn {
    /// `"user"` or `"assistant"`.
    pub role: String,
    pub text: String,
    /// This turn's place in the conversation, counted from zero — the number it keeps for as long
    /// as the conversation exists, and the one every anchor, link and step request is built from.
    ///
    /// Carried rather than counted because a page is not the transcript: the reader of the newest
    /// twenty of a hundred turns still has to address turn 83 as 83. `0` on every turn is what an
    /// older server sends (it has no such field), and a client seeing that falls back to counting —
    /// which is right there, because such a server also sends the whole conversation.
    #[serde(default)]
    pub seq: usize,
    /// Unix milliseconds the turn was recorded (0 for the still-streaming answer).
    #[serde(default)]
    pub at: u64,
    /// True only for the provisional, still-streaming answer of a turn still in flight.
    #[serde(default)]
    pub pending: bool,
    /// True only for a user message still waiting in the conversation's queue — typed while the
    /// agent was answering, and not yet asked. Its index among the queued turns is its place in the
    /// queue, which is what `/api/agents/run/unqueue` takes.
    #[serde(default)]
    pub queued: bool,
    /// When a still-[`queued`](Self::queued) message wants to be heard. Meaningless once `queued`
    /// is false — an asked turn has already been heard, whatever it was queued as.
    #[serde(default, skip_serializing_if = "is_regular")]
    pub mode: QueueMode,
    /// The images this message carries, in the order they were attached. Only ever on a user turn —
    /// pictures travel from the person to the model, never back.
    #[serde(default)]
    pub images: Vec<AgentAttachment>,
    /// The assistant turn's activity — tool calls and thinking — parsed from the engine's output.
    /// Empty for user turns and engines that emit no structured progress.
    #[serde(default)]
    pub steps: Vec<AgentStep>,
    /// The assistant turn's telemetry (tokens / cost / duration), when the engine reports it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub metrics: Option<AgentTurnMetrics>,
    /// What the platform stamped on this message: who sent it, and which wake, answer or nudge it
    /// *is*. Empty for an ordinary message typed at this machine, and for every assistant turn.
    ///
    /// The client never parses this out of [`text`](Self::text) — the server reads it off the turn,
    /// or, for a turn recorded before markers were data, out of the words it was written into. So a
    /// reader gets one shape whichever it is, and `text` is always the message itself.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub markers: Vec<TurnMarker>,
    /// Emoji reactions added to this turn by agents or humans.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reactions: Vec<CustomChatReaction>,
}

impl AgentTurn {
    /// Whether the transcript draws **nothing at all** for this turn — no bubble, no receipt, no
    /// note — so there is nowhere to send a reader who is told about it.
    ///
    /// Only ever true of a turn the engine gave up on before it said or did anything. It decides
    /// whether a failed turn is listed as a link or merely counted, and it has to agree with what
    /// the transcript actually renders (`feed_turn`, which a test in the panel holds to this).
    #[must_use]
    pub fn draws_nothing(&self) -> bool {
        self.text.trim().is_empty()
            && self.images.is_empty()
            && self.markers.is_empty()
            && self.steps.iter().all(|step| match step {
                AgentStep::Message { text } => text.trim().is_empty(),
                AgentStep::Unknown => true,
                _ => false,
            })
    }
}

/// One thing the platform stamped on a message — the wire twin of `adi_agents::Marker`, whose
/// module explains what each kind means and why they exist at all.
///
/// Its own type rather than the store's because this crate is compiled to wasm without the store:
/// the page cannot depend on `adi-agents`, which links SQLite. The JSON is identical, so the two
/// stay one contract as long as this file and that module agree.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
pub enum TurnMarker {
    /// Who said the words after it, on a machine more than one voice can reach. `user` is empty for
    /// a node that authenticated as no particular credential.
    From {
        node: String,
        #[serde(default)]
        user: String,
    },
    /// An await this conversation registered has fired, come due, or expired.
    AwaitWoken {
        id: String,
        /// `event`, `timer` or `expired`.
        cause: String,
        #[serde(default)]
        event: String,
        #[serde(default)]
        check: bool,
    },
    /// A question this conversation asked has been settled — `by` is `person` or `default`.
    AskAnswered { id: String, by: String },
    /// A quiet conversation being asked whether its open goals are met.
    GoalCheck {
        #[serde(default)]
        open: usize,
    },
    /// Commands were run before the message reached the model.
    PreRun {
        #[serde(default)]
        ran: usize,
        #[serde(default)]
        dropped: usize,
    },
    /// A kind this build has no variant for. A newer server may stamp a marker this page has never
    /// heard of, and a transcript that fails to deserialize over one unknown tag would be a blank
    /// chat — so it reads as "something, but not one I can draw".
    #[serde(other)]
    Unknown,
}

impl TurnMarker {
    /// Who sent the message, `<node>/<user>` or just `<node>` — `None` for every marker that is not
    /// a sender. What a reader shows beside a bubble instead of the conversation's own machine.
    #[must_use]
    pub fn sender(&self) -> Option<String> {
        match self {
            Self::From { node, user } if user.is_empty() => Some(node.clone()),
            Self::From { node, user } => Some(format!("{node}/{user}")),
            _ => None,
        }
    }
}

/// A tool step's lifecycle status. `unanswered` is a call the run ended on top of — it went out and
/// nothing ever came back, which is not the same as a tool that answered with an error.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentToolStatus {
    Running,
    Ok,
    Error,
    Unanswered,
}

/// One item on an assistant turn's timeline, in the order it happened: something the agent said, a
/// thinking block, or a tool call. The turn's *final* message is not a step — it lives in
/// [`AgentTurn::text`]. Mirrors `adi_agents::Step`, plus the two kinds that exist only on the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AgentStep {
    /// Something the agent said mid-turn, between tool calls.
    Message { text: String },
    /// A model reasoning block (shown dim/collapsed).
    Thinking { text: String },
    /// A tool invocation and, once it returns, its result.
    Tool {
        name: String,
        #[serde(default)]
        input: String,
        status: AgentToolStatus,
        #[serde(default)]
        output: String,
    },
    /// A platform milestone recorded onto the turn — e.g. another agent started, an agent
    /// definition created, a workflow started. Rendered outside folded tool runs; the client
    /// inspects `event_type` and `metadata` to pick an icon and optional click navigation.
    Event {
        name: String,
        #[serde(rename = "type")]
        event_type: String,
        #[serde(default, skip_serializing_if = "serde_json::Value::is_null")]
        metadata: serde_json::Value,
    },
    /// **A run of calls, as its own receipt line** — the header of steps `from..to` instead of the
    /// steps themselves. Sent only to a reader that asked for it ([`RunRef::fold`]); the calls
    /// arrive from `POST /api/agents/run/steps` when one is opened.
    ///
    /// It carries precisely what a *closed* run draws and not one field more (`adi_ui::ToolRun`):
    /// how many calls, which tools, one line of the call worth showing, and how that call ended. So
    /// folding costs nothing on screen — the transcript is identical until somebody opens a run,
    /// and 84% of a transcript's bytes are tool input and output nobody has opened.
    ///
    /// The range is over the *unfolded* turn: `from` is the header's identity within the turn, and
    /// `from..to` is what an expansion asks for.
    Calls {
        from: usize,
        /// Exclusive.
        to: usize,
        /// How many steps the run holds — calls and thinking blocks alike, because both draw as a
        /// line inside an opened run and `to - from` is the same number said less plainly.
        count: usize,
        /// The tools used, deduped, in first-use order. Cut to three by the reader, not here.
        tools: Vec<String>,
        /// The one line the closed run shows: the first argument of the call worth showing (the one
        /// still running, else the last), whitespace flattened.
        #[serde(default)]
        preview: String,
        /// That same call's status — the dot and the word on the closed line.
        status: AgentToolStatus,
        /// Latest human-readable status label reported by the agent during this run
        /// (`adi-mono sessions self status "<text>"`), replacing the default `"N actions · …"`
        /// header when present.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        status_text: Option<String>,
    },
    /// A kind this build has no variant for, so that a newer server cannot blank a transcript.
    ///
    /// The same tolerance [`TurnMarker::Unknown`] has, for the same reason: a step is one item in a
    /// long list, and failing the whole read over one unknown tag would trade a line nobody can
    /// draw for a conversation nobody can see.
    #[serde(other)]
    Unknown,
}

/// How a platform event appears in the chat transcript.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventVisibility {
    /// Shown as a standalone row breaking compacted action groups.
    Visible,
    /// Folded into the surrounding compacted actions group.
    Compacted,
    /// Omitted from both standalone rows and compacted action groups.
    Hidden,
}

/// Event types hidden completely from the transcript by default.
pub const DEFAULT_HIDDEN_EVENTS: &[&str] = &[
    "agent.stopped",
    "agent.updated",
    "message.reaction",
    "session.status",
];

/// Event type prefixes that stay visible outside compacted action groups by default (unless listed
/// in [`DEFAULT_HIDDEN_EVENTS`]).
///
/// Empty by default so every non-hidden platform event (`agent.*`, `task.*`, `knowledge.*`,
/// `turn.started`, `await.registered`, `workflow.*`, etc.) compacts into the surrounding actions
/// group alongside tool calls and thinking blocks. Callers can still opt individual types or
/// prefixes back into standalone rows via `visible_events`.
pub const VISIBLE_EVENT_PREFIXES: &[&str] = &[];

/// Default display mode for a platform event type.
#[must_use]
pub fn default_event_visibility(event_type: &str) -> EventVisibility {
    if DEFAULT_HIDDEN_EVENTS.contains(&event_type) {
        EventVisibility::Hidden
    } else if VISIBLE_EVENT_PREFIXES
        .iter()
        .any(|prefix| event_type.starts_with(prefix))
    {
        EventVisibility::Visible
    } else {
        EventVisibility::Compacted
    }
}

/// Whether a platform event type stays visible outside compacted action groups by default.
#[must_use]
pub fn is_visible_event(event_type: &str) -> bool {
    default_event_visibility(event_type) == EventVisibility::Visible
}

/// Whether `event_type` matches any caller-supplied rule: an exact event type
/// (e.g. `"agent.started"`) or a trailing-dot category prefix (e.g. `"agent."`).
#[must_use]
pub fn matches_visible_events(event_type: &str, rules: &[String]) -> bool {
    rules.iter().any(|rule| {
        if rule.ends_with('.') {
            event_type.starts_with(rule.as_str())
        } else {
            event_type == rule
        }
    })
}

/// Resolve an event type's visibility given optional caller-supplied `visible` / `hidden` lists.
#[must_use]
pub fn resolve_event_visibility(
    event_type: &str,
    visible: Option<&[String]>,
    hidden: Option<&[String]>,
) -> EventVisibility {
    if let Some(hidden_rules) = hidden
        && matches_visible_events(event_type, hidden_rules)
    {
        return EventVisibility::Hidden;
    }
    match visible {
        Some(visible_rules) => {
            if matches_visible_events(event_type, visible_rules) {
                EventVisibility::Visible
            } else {
                EventVisibility::Compacted
            }
        }
        None if hidden.is_some() => match default_event_visibility(event_type) {
            EventVisibility::Visible => EventVisibility::Visible,
            EventVisibility::Compacted | EventVisibility::Hidden => EventVisibility::Compacted,
        },
        None => default_event_visibility(event_type),
    }
}

/// Short action label used on a compacted group's summary line for a folded platform event.
#[must_use]
pub fn event_action_label(event_type: &str, name: &str) -> String {
    match event_type {
        "await.registered" => "Waiting".to_string(),
        "turn.started" => "Turn started".to_string(),
        t if t.starts_with("workflow.") => "Workflow".to_string(),
        t if t.starts_with("agent.") => "Agent".to_string(),
        t if t.starts_with("task.") => "Task".to_string(),
        t if t.starts_with("knowledge.") => "Knowledge".to_string(),
        _ => {
            let trimmed = name.trim();
            if !trimmed.is_empty() {
                trimmed.to_string()
            } else if !event_type.is_empty() {
                event_type.to_string()
            } else {
                "Event".to_string()
            }
        }
    }
}

impl AgentStep {
    /// Whether this step belongs to a compacted *action run* under the default visibility rule.
    ///
    /// Tool calls, thinking blocks, and non-hidden platform events (`turn.started`, `agent.*`,
    /// `task.*`, `knowledge.*`, `await.registered`, `workflow.*`, …) fold together into one
    /// actions group. Only messages break a group by default.
    #[must_use]
    pub fn in_run(&self) -> bool {
        self.in_run_with(is_visible_event)
    }

    /// Whether this step compacts into an action run when `is_visible` decides which event
    /// types remain standalone rows.
    #[must_use]
    pub fn in_run_with(&self, is_visible: impl Fn(&str) -> bool) -> bool {
        match self {
            Self::Tool { .. } | Self::Thinking { .. } => true,
            Self::Event { event_type, .. } => !is_visible(event_type),
            Self::Message { .. } | Self::Calls { .. } | Self::Unknown => false,
        }
    }

    /// A tool call's arguments, one per parameter — **the way the model wrote them**.
    ///
    /// The wire hands the whole input over as one string, because that is what the engine captured.
    /// Almost always it is a JSON object, and showing it as one is the difference between reading a
    /// call and decoding it. A string value is unwrapped, so a newline in an edit is a newline on
    /// screen rather than `\n`. Anything that is not an object — a bare string, a number, something
    /// that does not parse — stays one `input`, because inventing a shape for it would be a lie.
    ///
    /// Here, in the crate both sides share, because the server now writes the preview line that the
    /// client used to derive: two implementations of "the first argument" would drift, and the drift
    /// would show as a receipt line that changes when a conversation is folded.
    #[must_use]
    pub fn params_of(input: &str) -> Vec<(String, String)> {
        let one = || vec![("input".to_string(), input.to_string())];
        let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(input)
        else {
            return one();
        };
        if map.is_empty() {
            return one();
        }
        map.into_iter()
            .map(|(k, v)| {
                let text = match v {
                    serde_json::Value::String(s) => s,
                    other => other.to_string(),
                };
                (k, text)
            })
            .collect()
    }

    /// What one call shows on a closed receipt: its first argument, whitespace flattened — the
    /// command of a `Bash`, the path of a `Read`. Empty for a call with no arguments.
    ///
    /// **Cut**, and that is not cosmetic. A `Write` call's first argument is the whole file it
    /// wrote; unclipped, one preview on a transcript's summary line was measured at 12 KB — larger
    /// than every folded header around it put together, to fill a line the box truncates at a
    /// couple of hundred pixels. [`PREVIEW`](Self::PREVIEW) is far past what any line shows.
    #[must_use]
    pub fn preview_of(input: &str) -> String {
        let flat = Self::params_of(input)
            .first()
            .map(|(_, v)| v.split_whitespace().collect::<Vec<_>>().join(" "))
            .unwrap_or_default();
        if flat.chars().count() > Self::PREVIEW {
            return flat.chars().take(Self::PREVIEW).collect::<String>() + "\u{2026}";
        }
        flat
    }

    /// How much of a call's first argument a preview line carries. Two hundred characters is
    /// several times the widest place one is drawn, and a hard ceiling on what a fold costs.
    pub const PREVIEW: usize = 200;

    /// The preview line and status of one run of steps: the call still running if there is one, else
    /// the last step in the run — which is exactly what a closed run has always shown.
    fn head_of(run: &[Self]) -> (String, AgentToolStatus) {
        let head = run
            .iter()
            .find(|s| {
                matches!(
                    s,
                    Self::Tool {
                        status: AgentToolStatus::Running,
                        ..
                    }
                )
            })
            .or_else(|| run.last());
        match head {
            Some(Self::Tool { input, status, .. }) => (Self::preview_of(input), *status),
            // A thinking block has no status of its own and draws as a line with its text; the run
            // it ends is finished by definition, since nothing about it is still happening.
            Some(Self::Thinking { text }) => (
                text.split_whitespace().collect::<Vec<_>>().join(" "),
                AgentToolStatus::Ok,
            ),
            Some(Self::Event { name, .. }) => (
                name.split_whitespace().collect::<Vec<_>>().join(" "),
                AgentToolStatus::Ok,
            ),
            _ => (String::new(), AgentToolStatus::Ok),
        }
    }
}

/// Resolve a step's visibility given optional caller-supplied `visible` / `hidden` lists.
///
/// Supports platform events by `event_type`, tool calls via `"tool.call"`, and thinking blocks
/// via `"thinking"`.
#[must_use]
pub fn resolve_step_visibility(
    step: &AgentStep,
    visible: Option<&[String]>,
    hidden: Option<&[String]>,
) -> EventVisibility {
    let key = match step {
        AgentStep::Event { event_type, .. } => {
            return resolve_event_visibility(event_type, visible, hidden);
        }
        AgentStep::Tool { .. } => "tool.call",
        AgentStep::Thinking { .. } => "thinking",
        AgentStep::Message { .. } | AgentStep::Calls { .. } | AgentStep::Unknown => {
            return EventVisibility::Visible;
        }
    };
    if let Some(hidden_rules) = hidden
        && matches_visible_events(key, hidden_rules)
    {
        return EventVisibility::Hidden;
    }
    if let Some(visible_rules) = visible
        && matches_visible_events(key, visible_rules)
    {
        return EventVisibility::Visible;
    }
    EventVisibility::Compacted
}

/// Replace every run of compactable actions in a turn with its header, leaving messages and
/// visible milestones intact and omitting hidden steps.
///
/// The runs are maximal stretches of tool calls, thinking blocks, and compacted platform events,
/// broken by anything the agent *said* mid-turn or by a visible milestone. Hidden steps are
/// skipped without breaking a run or inflating its count, while preserving original step indices
/// (`from..to`) for on-demand expansion.
///
/// A step kind this build cannot read is left where it is: it is not an action, and dropping it
/// would renumber every step after it.
#[must_use]
pub fn fold_steps(steps: Vec<AgentStep>) -> Vec<AgentStep> {
    fold_steps_with_step_visibility(steps, |step| match step {
        AgentStep::Event { event_type, .. } => default_event_visibility(event_type),
        AgentStep::Tool { .. } | AgentStep::Thinking { .. } => EventVisibility::Compacted,
        AgentStep::Message { .. } | AgentStep::Calls { .. } | AgentStep::Unknown => {
            EventVisibility::Visible
        }
    })
}

/// Like [`fold_steps`], with a caller-supplied predicate choosing which platform event types stay
/// standalone outside compacted action groups (all other events compact).
#[must_use]
pub fn fold_steps_with(steps: Vec<AgentStep>, is_visible: impl Fn(&str) -> bool) -> Vec<AgentStep> {
    fold_steps_with_visibility(steps, |event_type| {
        if is_visible(event_type) {
            EventVisibility::Visible
        } else {
            EventVisibility::Compacted
        }
    })
}

/// Like [`fold_steps`], with a caller-supplied classifier deciding whether each platform event is
/// [`EventVisibility::Visible`], [`EventVisibility::Compacted`], or [`EventVisibility::Hidden`].
#[must_use]
pub fn fold_steps_with_visibility(
    steps: Vec<AgentStep>,
    visibility: impl Fn(&str) -> EventVisibility,
) -> Vec<AgentStep> {
    fold_steps_with_step_visibility(steps, |step| match step {
        AgentStep::Event { event_type, .. } => visibility(event_type),
        AgentStep::Tool { .. } | AgentStep::Thinking { .. } => EventVisibility::Compacted,
        AgentStep::Message { .. } | AgentStep::Calls { .. } | AgentStep::Unknown => {
            EventVisibility::Visible
        }
    })
}

/// Like [`fold_steps_with_visibility`], allowing the caller to classify every step (including
/// tool calls and thinking blocks) as visible, compacted, or hidden.
#[must_use]
pub fn fold_steps_with_step_visibility(
    steps: Vec<AgentStep>,
    visibility: impl Fn(&AgentStep) -> EventVisibility,
) -> Vec<AgentStep> {
    let mut out: Vec<AgentStep> = Vec::new();
    let mut run: Vec<AgentStep> = Vec::new();
    let mut run_status: Option<String> = None;
    let mut start = 0usize;
    let mut last_end = 0usize;
    let close = |run: &mut Vec<AgentStep>,
                 run_status: &mut Option<String>,
                 start: usize,
                 at: usize,
                 out: &mut Vec<AgentStep>| {
        if run.is_empty() {
            return;
        }
        let mut tools: Vec<String> = Vec::new();
        for step in run.iter() {
            let name = match step {
                AgentStep::Tool { name, .. } => name.clone(),
                AgentStep::Event {
                    name, event_type, ..
                } => event_action_label(event_type, name),
                // The name the transcript gives a thinking block inside a run, so a run that only
                // thought reads as "1 action · thinking" rather than as a run of nothing.
                _ => "thinking".to_string(),
            };
            if !tools.contains(&name) {
                tools.push(name);
            }
        }
        let (preview, status) = AgentStep::head_of(run);
        out.push(AgentStep::Calls {
            from: start,
            to: at,
            count: run.len(),
            tools,
            preview,
            status,
            status_text: run_status.take(),
        });
        run.clear();
    };
    for (i, step) in steps.into_iter().enumerate() {
        match &step {
            AgentStep::Message { .. } => {
                close(&mut run, &mut run_status, start, last_end, &mut out);
                run_status = None;
                out.push(step);
            }
            AgentStep::Calls { .. } | AgentStep::Unknown => {
                close(&mut run, &mut run_status, start, last_end, &mut out);
                out.push(step);
            }
            AgentStep::Event {
                event_type, name, ..
            } if event_type == "session.status" => {
                let trimmed = name.trim();
                run_status = (!trimmed.is_empty()).then(|| trimmed.to_string());
            }
            AgentStep::Event { .. } | AgentStep::Tool { .. } | AgentStep::Thinking { .. } => {
                match visibility(&step) {
                    EventVisibility::Hidden => continue,
                    EventVisibility::Visible => {
                        close(&mut run, &mut run_status, start, last_end, &mut out);
                        out.push(step);
                    }
                    EventVisibility::Compacted => {
                        if run.is_empty() {
                            start = i;
                        }
                        run.push(step);
                        last_end = i + 1;
                    }
                }
            }
        }
    }
    close(&mut run, &mut run_status, start, last_end, &mut out);
    out
}

/// Per-turn telemetry. Cost is in micro-dollars (1e-6 USD) so the whole model stays integer-exact.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentTurnMetrics {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_micro_usd: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_turns: Option<u64>,
    #[serde(default)]
    pub permission_denials: Vec<String>,
    #[serde(default)]
    pub is_error: bool,
}

/// A backend's capability profile — the single source of truth the client renders from: which
/// container to show (pane / run history / chat) and which progress columns within it. Mirrors
/// `adi_agents::BackendCapabilities`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentCapabilities {
    pub interactive: bool,
    pub history: bool,
    pub answerable: bool,
    pub live_text: bool,
    pub tool_steps: bool,
    pub thinking: bool,
    pub metrics: bool,
    /// Whether a run of this backend can stop and ask a person something. True wherever
    /// `answerable` is — asking is answering in reverse, and a backend with no thread to continue
    /// has nowhere to deliver an answer into.
    #[serde(default)]
    pub asks: bool,
    /// Whether a message to this backend may carry images — what decides whether the composer offers
    /// to attach one at all. False for engines handed their message as a command-line argument,
    /// where a picture has no representation.
    #[serde(default)]
    pub images: bool,
    /// Whether a conversation of this backend can be cut back to an earlier message and continued
    /// from there — what decides whether a sent message offers to be edited.
    #[serde(default)]
    pub rewind: bool,
    /// Whether messages that queue up behind an answer are asked together, in one turn, when it
    /// ends — rather than one per turn. True wherever `answerable` is on a server that does
    /// this at all; absent, and so false, from one too old to. What lets a client say "these will
    /// be sent together" only to somebody for whom it is true.
    #[serde(default)]
    pub batches: bool,
}

/// The richer lifecycle behind a plain `running` flag (ADI-MONO-101). Mirrors
/// `adi_agents::RunLifecycle`: `running` only ever answers "is the process behind the *current*
/// turn alive right now", and a turn ending is not the same as a run ending — a pending await (a
/// background job is one), a message queued behind the turn that just landed, or an unanswered
/// question all mean the conversation is going to speak again on its own.
///
/// Carried alongside `running` rather than in place of it, so an older client that has never heard
/// of this still reads exactly what it always did. Absent (`None`) from an older *server* — most
/// often an older fleet node reached through `/api/node/<node>/api/...` — which a caller must read
/// as "cannot tell waiting from finished here", not guess at: `running: false` from such a node is
/// the only thing it ever promised, and treating its absence as `finished` is exactly the bug this
/// field exists to fix.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunState {
    Running,
    Waiting,
    Finished,
}

/// The value of [`AgentRunInfo::launched_by`] that means a person asked for the run.
///
/// Stated here because the page reads it and cannot link `adi_agents` — the launcher vocabulary is
/// native-only, and this is the one word of it that crosses the wire into a filter. Kept equal to
/// `adi_agents::launcher::HUMAN` by a test in `handlers::agents`, where both are in scope.
pub const LAUNCHED_BY_HUMAN: &str = "human";

/// The prefix on [`AgentRunInfo::launched_by`] that names which person started the run —
/// `human:<user>`. Mirrors `adi_agents::launcher::HUMAN_PREFIX` for the same reason
/// [`LAUNCHED_BY_HUMAN`] is restated here.
pub const LAUNCHED_BY_HUMAN_PREFIX: &str = "human:";

/// Separator before the originating machine id on a human launch (`human@<machine>` or
/// `human:<user>@<machine>`). Mirrors `adi_agents::launcher::HUMAN_MACHINE_SEP`.
pub const LAUNCHED_BY_HUMAN_MACHINE_SEP: char = '@';

/// Whether [`AgentRunInfo::launched_by`] reads as a person, named or not. Mirrors
/// `adi_agents::launcher::is_human`.
#[must_use]
pub fn launched_by_is_human(launched_by: &str) -> bool {
    launched_by == LAUNCHED_BY_HUMAN
        || launched_by.starts_with(LAUNCHED_BY_HUMAN_PREFIX)
        || launched_by
            .strip_prefix(LAUNCHED_BY_HUMAN)
            .is_some_and(|rest| rest.starts_with(LAUNCHED_BY_HUMAN_MACHINE_SEP))
}

/// The named person behind a human launch (stripping any `@<machine>` suffix), or `None` for a
/// bare [`LAUNCHED_BY_HUMAN`] or `human@<machine>` launch. Mirrors `adi_agents::launcher::human_user`.
#[must_use]
pub fn launched_by_user(launched_by: &str) -> Option<&str> {
    let rest = launched_by.strip_prefix(LAUNCHED_BY_HUMAN_PREFIX)?;
    let user = rest
        .split_once(LAUNCHED_BY_HUMAN_MACHINE_SEP)
        .map_or(rest, |(u, _)| u);
    (!user.is_empty()).then_some(user)
}

/// The originating machine id behind a human launch (`@<machine>`), or `None` when absent.
/// Mirrors `adi_agents::launcher::human_machine`.
#[must_use]
pub fn launched_by_machine(launched_by: &str) -> Option<&str> {
    if !launched_by_is_human(launched_by) {
        return None;
    }
    let (_, machine) = launched_by.split_once(LAUNCHED_BY_HUMAN_MACHINE_SEP)?;
    (!machine.is_empty()).then_some(machine)
}

/// Whether [`AgentDto::created_by`] counts as "mine" for the **Agents page's** Mine filter and the
/// agent pickers built on it.
///
/// Restated here, rather than only on the native side, for the same reason [`LAUNCHED_BY_HUMAN`]
/// is: the wasm frontend reads this field and cannot link `adi_agents`. Kept in step with
/// `adi_agents::launcher::is_mine` — the function this mirrors, and the one to read for *why* it
/// answers differently from a plain `== LAUNCHED_BY_HUMAN` — by a test in `handlers::agents`, where
/// both are in scope.
#[must_use]
pub fn created_by_is_mine(created_by: &str) -> bool {
    created_by != "automation" && !created_by.starts_with("agent:")
}

/// One entry in a headless agent's run history: an independent run spawned from the agent's settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentRunInfo {
    pub run_id: String,
    /// This run's own capability profile, derived from the backend pinned to its stored session.
    ///
    /// An agent can be repointed after a conversation starts, so the agent-level
    /// [`AgentRuns::caps`] describes the next run while this describes the historical row. `None`
    /// is an older server that did not carry per-run capabilities; clients should then fall back
    /// to the enclosing agent-level profile.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caps: Option<AgentCapabilities>,
    /// Unix milliseconds the run started.
    pub started_at: u64,
    /// Unix milliseconds the run last *said* something — the moment on the last turn of its
    /// transcript, and what "recently active" is judged on. A chat being opened, read, or spooled
    /// into never moves it; only a message does. Never earlier than `started_at`; defaults to 0 only
    /// when an older server omits it, and a client should then read it as `started_at`.
    #[serde(default)]
    pub last_activity: u64,
    /// The task the run was launched with, **cut to a title** (300 characters) — a listing carries
    /// four hundred of these and a rail shows 72 characters of one. The whole message is the
    /// conversation's first turn, so a reader that wants it opens the chat.
    #[serde(default)]
    pub message: String,
    /// The display name for this conversation: the user's custom name (`POST /api/agents/run/rename`)
    /// when one has been set, otherwise the agent's own [`agent_title`](Self::agent_title). Absent
    /// when neither is set, so listings fall back to the opening `message`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// The agent's own name for this conversation (set via `adi-mono sessions self rename` or
    /// auto-title), kept independent from any user-set custom name so clearing the user's custom
    /// name reveals this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent_title: Option<String>,
    pub running: bool,
    /// The richer lifecycle `running` alone cannot express — see [`RunState`]. `None` from a
    /// server too old to know about it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<RunState>,
    /// Whether this session has been hidden from the chat rail (`POST /api/agents/run/hide`).
    ///
    /// `POST /api/agents/runs` (one agent, whole) always carries it either way — the open
    /// conversation, and a workbench that deliberately shows everything, both need the flag rather
    /// than its absence. `GET /api/agents/runs/all`'s `?hidden=` is what turns it into a filter,
    /// server-side, for the one reader that must never draw a hidden run: the rail's main listing
    /// (`?hidden=false`, kept anyway when [`Self::pending_question`] is set) and its Hidden band
    /// (`?hidden=true`, drops one already surfaced by a pending question). No `?hidden=` at all
    /// answers whole, exactly as every caller got before this flag existed.
    #[serde(default)]
    pub hidden: bool,
    /// Whether this conversation has been starred (`POST /api/agents/run/star`) — kept deliberately,
    /// out of a rail that is otherwise ordered by recency alone.
    ///
    /// Like `hidden` it is carried by the listing and applied by the client, but it means more than a
    /// view: a starred session is exempt from the per-agent session cap, so this is also the flag
    /// that says why a very old conversation is still here.
    #[serde(default)]
    pub starred: bool,
    /// Who asked for this run: `human` (a person, at the panel or a terminal), `agent:<name>`
    /// (another agent's run started it), `automation` (a trigger or a script), or empty for a
    /// session opened before the store began writing it down. Mirrors `adi_agents::launcher`.
    ///
    /// Carried by the *listing* because it is what the rail's "started by me" filter reads, and a
    /// rail cannot ask four hundred conversations one at a time. An empty value is deliberately
    /// **not** a person: a filter that swept in everything unattributed would show a year of
    /// agent-spawned history under a person's name.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub launched_by: String,
    /// How this run differs from its agent's definition, on one line — `model=opus`, `sandbox
    /// unset`. Empty for the overwhelming majority, which run the agent as defined.
    ///
    /// A sentence rather than the map, because this is what a *listing* needs: the values are the
    /// conversation's own business, and a rail is scanned for which row was run on something else.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub overrides: String,
    /// The question this conversation is waiting on a person for, if it is waiting on one.
    ///
    /// Carried by the *listing* and not only by the open chat, because "which of these needs me?"
    /// is the question a rail of forty conversations exists to answer. `running: false` alone
    /// cannot: finished and blocked-on-you look identical from there, and they are opposites.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_question: Option<AgentAsk>,
    /// What became of the run, once it has stopped — the engine's own verdict, carried by the
    /// listing for the same reason `pending_question` is: `running: false` says a run is over and
    /// nothing at all about whether it worked, and the alternative is opening every one to find out.
    /// `None` while it runs, and for runs that ended before the store began keeping this.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub outcome: Option<AgentRunOutcome>,
    /// The wakes this conversation has registered — what it is waiting on the world for.
    ///
    /// Carried by the *listing* for the third time and the same reason: a rail is scanned for which
    /// of forty rows is still alive, and a conversation that stopped with an await pending is alive
    /// in a way `running: false` cannot express. It is not the "needs you" band either — nobody has
    /// to do anything about one — which is why it is its own field beside `pending_question` rather
    /// than folded into it.
    ///
    /// Empty for the overwhelming majority of runs, and omitted from the wire when it is.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub awaits: Vec<AgentAwait>,
}

/// How a run ended, as reported by whatever engine ran it.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AgentRunOutcome {
    /// The engine's own word for how it ended (`completed`, `api_error`, `aborted_tools`, …).
    /// Absent from an engine that reports no such thing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminal_reason: Option<String>,
    /// Whether the engine called it a failure — the one field to branch on without knowing any
    /// particular engine's vocabulary.
    #[serde(default)]
    pub is_error: bool,
    /// Cost in micro-dollars (1e-6 USD).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost_micro_usd: Option<u64>,
    /// How long the run actually took, wall clock (ADI-MONO-131) — not the engine's own figure,
    /// which is [`active_ms`](Self::active_ms).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// What the engine itself reported for its own active time — `duration_ms`'s entire meaning
    /// before ADI-MONO-131.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub num_turns: Option<u64>,
    /// The opening of what the run answered.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub result_head: String,
    /// Unix milliseconds the ending was noticed — later than when it happened, for a run nobody
    /// was watching.
    #[serde(default)]
    pub noted_at: u64,
}

/// `POST /api/agents/runs` — a headless agent's run history, newest first. `interactive` is true for
/// pty backends, which keep no run history (their live session is the run) and so return `runs: []`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentRuns {
    pub name: String,
    #[serde(default)]
    pub interactive: bool,
    /// Whether these runs are *conversations* you can answer rather than one-shot runs — so the
    /// client shows a chat transcript + reply box instead of a plain log. Mirrors `caps.answerable`,
    /// kept for existing callers.
    #[serde(default)]
    pub answerable: bool,
    /// The backend's full capability profile — drives which container and progress columns to show.
    #[serde(default = "default_caps")]
    pub caps: AgentCapabilities,
    #[serde(default)]
    pub runs: Vec<AgentRunInfo>,
}

/// `GET /api/agents/runs/all` — the run history of **every** agent, in one round-trip, for the
/// cross-agent chat index. One [`AgentRuns`] per agent (same shape as `/api/agents/runs`), so the
/// client can flatten them into a single "all chats" list and open any conversation.
///
/// `?limit=N` asks for only the newest N sessions *across every agent* — the page the chat rail
/// opens on — plus every session that is running or blocked on a person, which is kept whatever
/// its age because those are inboxes rather than history. Every agent is still listed either way,
/// because an agent with no session left in the window is still one the client has to know the
/// shape of; it is the runs that are cut.
///
/// `?hidden=false` narrows the answer to what the rail's main list may draw — a hidden run stays
/// out unless it carries a [`AgentRunInfo::pending_question`], which stays wherever it would have
/// shown regardless; `?hidden=true` answers with the mirror of that (hidden and *not* asking a
/// question) for the rail's own Hidden band. Leave `hidden` off the request entirely and every run
/// comes back, exactly as before this parameter existed — what a workbench asks for, and what an
/// older client that has never heard of `?hidden=` still gets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AllAgentRuns {
    pub agents: Vec<AgentRuns>,
    /// How many sessions exist in all — after the `?hidden=` narrowing, if any, but before the
    /// `?limit=` cut — what tells a paged client whether asking for more would bring anything
    /// back. Equal to the number carried when the answer is whole.
    #[serde(default)]
    pub total: usize,
    /// The username this request asked as — the mesh credential's own name, when the gateway
    /// attached one (`adi_mesh`'s `FLEET_USER_HEADER`, read into `handlers::agents::FleetSender`)
    /// — or `None` for a request that never left this machine. What `?filter=me` narrows the
    /// index by, and what the client reads to mirror that narrowing over `watch.runs`, which this
    /// parameter never touches.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asking_user: Option<String>,
    /// The sessions rail's server-side grouping, worked out here rather than by the client:
    /// `?group=project` answers with one entry per project that still holds a session after every
    /// narrowing and the cut, in the order the rail draws them — projects by display name, then
    /// agents in no project last. `?group=agent` answers with one entry per agent that still holds
    /// a session, paged per agent. `&group_limit=N` makes that cut N sessions per group rather
    /// than `?limit=` across the index, and `&group_more=<key>:<n>,…` widens single groups
    /// (`<project>` or `~` for projects; `<agent>` for agents). Empty, and omitted from the wire,
    /// when the request did not ask; an older server that has never heard of `?group=` answers
    /// empty too, which the client reads as "this source could not say".
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub groups: Vec<RunGroup>,
}

/// A Telegram-style chat folder that organizes agents, custom chats, pinned threads, and people
/// into a non-exclusive tab in the Chats sidebar.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatFolder {
    /// Stable folder id (`[a-zA-Z0-9_-]`, max 64 chars).
    pub id: String,
    /// Display name shown on the folder tab (max 32 chars).
    pub name: String,
    /// Optional Lucide icon key (e.g. `"folder"`, `"bot"`, `"users"`, `"briefcase"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub icon: Option<String>,
    /// Optional item-kind rules (`"agents"`, `"rooms"`, `"users"`, `"pinned"`, `"threads"`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include_types: Vec<String>,
    /// Optional machine scopes (`"local"` for this machine, or paired node petnames).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include_sources: Vec<String>,
    /// Optional project ids/names narrowing agent/thread rule matches.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include_projects: Vec<String>,
    /// Explicitly included sidebar item keys (`agent:*`, `custom:*`, `pinned:*`, `user:*`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub include_items: Vec<String>,
    /// Explicitly excluded sidebar item keys overriding rule matches.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub exclude_items: Vec<String>,
    /// Per-folder sidebar display order for unified top items.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub order: Vec<String>,
}

/// `GET /api/user/me/config` & `PUT|POST /api/user/me/config` — the caller's client-specific
/// configuration stored on the server under the caller's user scope (`local` for a direct caller
/// on this machine, or the mesh user id for a paired user).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserConfig {
    /// Agents featured/starred in this user's Chats view, in display order.
    /// Local agents are named `"<agent>"`; paired-node agents are named `"<node>:<agent>"`.
    #[serde(default)]
    pub featured_agents: Vec<String>,
    /// Paired fleet users featured/starred in this user's Chats sidebar, in display order.
    /// Each entry is the user's fleet petname (or `<node>:<petname>` when from a remote source).
    #[serde(default)]
    pub featured_users: Vec<String>,
    /// Whether this user has clicked "Find agent or user" at least once (hides the onboarding arrow).
    #[serde(default)]
    pub seen_find_agent: bool,
    /// User-defined Telegram-style chat folders shown as tabs in the Chats sidebar, in display order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub chat_folders: Vec<ChatFolder>,
}

/// Server-side user personalisation profile (`<config>/user-profiles/<id>.json`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserProfile {
    /// Stable profile owner id on this server (`"local"` for the machine owner, or fleet `petname`).
    #[serde(default)]
    pub id: String,
    /// Custom `@username` handle on this server (lowercase `[a-z0-9._-]`, max 32 chars).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    /// Custom human-readable display name shown in chats, calls, and member lists.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    /// Stored avatar value (`upload:<hash>.<ext>` or `preset:<id>`), if customized.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    /// Resolved API URL for an uploaded avatar (`/api/user/avatar/<hash>.<ext>`), if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar_url: Option<String>,
    /// Unix milliseconds when this profile was last updated.
    #[serde(default)]
    pub updated_at: u64,
}

/// `GET /api/user/profiles` response.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UserProfilesState {
    #[serde(default)]
    pub profiles: Vec<UserProfile>,
}

/// `POST|PUT /api/user/profile` partial update request. Empty strings clear fields back to default.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateUserProfile {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
}

/// Whether a participant or message sender in a custom chat room is an agent or a human user.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CustomChatParticipantKind {
    Agent,
    User,
}

/// One participant (agent or paired fleet user) in a custom chat room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatParticipant {
    pub kind: CustomChatParticipantKind,
    /// Agent name (for `agent`) or fleet petname (for `user`).
    pub id: String,
    /// Display name shown in the UI.
    #[serde(default)]
    pub label: String,
    /// Optional remote machine petname when an agent belongs to a paired peer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
}

/// Tracks one participating agent's underlying ADI conversation run for a custom chat room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatAgentLink {
    pub agent: String,
    /// Remote fleet node petname when this agent runs on a paired peer; `None` for this machine.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    pub run_id: String,
    /// Next turn sequence number in the agent's transcript to inspect for new replies.
    #[serde(default)]
    pub synced_turn_seq: usize,
    /// Index in `CustomChatRoom::messages` after the last message forwarded to this agent.
    #[serde(default)]
    pub last_prompted_msg_idx: usize,
}

/// Quoted parent message snapshot attached to a custom chat reply.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatReplyRef {
    pub id: String,
    pub sender_kind: CustomChatParticipantKind,
    pub sender_id: String,
    pub sender_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_source: Option<String>,
    pub text: String,
}

/// One emoji reaction entry on a custom chat message.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatReaction {
    pub emoji: String,
    /// Viewer ids (`"local"` or mesh peer `petname`) who reacted with `emoji`.
    #[serde(default)]
    pub users: Vec<String>,
}

/// One persisted message inside a custom chat room.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatMessage {
    pub id: String,
    pub sender_kind: CustomChatParticipantKind,
    pub sender_id: String,
    pub sender_label: String,
    /// For remote agent messages, the paired fleet node petname that ran the agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_source: Option<String>,
    pub text: String,
    /// Unix milliseconds when the message was recorded.
    pub at: u64,
    /// For agent messages, the underlying agent run id so the UI can link to the full trace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Optional quoted parent message when this message is a direct reply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to: Option<CustomChatReplyRef>,
    /// Unix milliseconds when this message was last edited, if ever.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub edited_at: Option<u64>,
    /// Files or images attached to this message (stored via `POST /api/agents/attachment`).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<AgentAttachment>,
    /// Emoji reactions added to this message by room participants.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reactions: Vec<CustomChatReaction>,
}

/// Full persisted state of a custom chat room (`custom-chats/<id>.json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatRoom {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub participants: Vec<CustomChatParticipant>,
    #[serde(default)]
    pub messages: Vec<CustomChatMessage>,
    #[serde(default)]
    pub agent_links: Vec<CustomChatAgentLink>,
    #[serde(default)]
    pub hidden: bool,
    pub created_at: u64,
    pub updated_at: u64,
}

/// Summary row returned by `GET /api/custom-chats`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatSummary {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub participants: Vec<CustomChatParticipant>,
    #[serde(default)]
    pub message_count: usize,
    /// Unread messages in this room for the requesting viewer.
    #[serde(default)]
    pub unread_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_message: Option<CustomChatMessage>,
    #[serde(default)]
    pub running_agents: Vec<String>,
    #[serde(default)]
    pub hidden: bool,
    pub created_at: u64,
    pub updated_at: u64,
}

/// `GET /api/custom-chats` response.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatsState {
    #[serde(default)]
    pub rooms: Vec<CustomChatSummary>,
}

/// `GET /api/custom-chats/get`, `POST /api/custom-chats/create`, `message`, `update` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatRoomView {
    pub room: CustomChatRoom,
    #[serde(default)]
    pub running_agents: Vec<String>,
}

/// `POST /api/custom-chats/create` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateCustomChat {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub participants: Vec<CustomChatParticipant>,
}

/// `POST /api/custom-chats/message` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendCustomChatMessage {
    pub id: String,
    #[serde(default)]
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_label: Option<String>,
    /// Optional message id within the room that this message replies to.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reply_to_id: Option<String>,
    /// Attachment ids previously uploaded via `POST /api/agents/attachment`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub attachments: Vec<String>,
}

/// `POST /api/custom-chats/message/edit` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EditCustomChatMessage {
    pub id: String,
    pub message_id: String,
    pub text: String,
}

/// `POST /api/custom-chats/message/react` request — toggles an emoji reaction for the caller.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReactCustomChatMessage {
    pub id: String,
    pub message_id: String,
    pub emoji: String,
}

/// `POST /api/custom-chats/update` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateCustomChat {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub participants: Option<Vec<CustomChatParticipant>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hidden: Option<bool>,
}

/// `POST /api/custom-chats/delete` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct CustomChatRef {
    pub id: String,
}

/// One band of the sessions rail — see [`AllAgentRuns::groups`]. Under `?group=project`, a band
/// lists the agents filed under that project; under `?group=agent`, a band represents a single
/// agent with its own pre-cut session total.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunGroup {
    /// The project id for `?group=project`, or `None` for agents filed under no project (and for
    /// `?group=agent`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The agent name for `?group=agent`, or `None` for `?group=project`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// What the band's heading says: the project's display name, its id for one that is no longer
    /// registered, "No project", or the agent's name under `?group=agent`.
    pub label: String,
    /// The agents whose sessions sit under this heading, each named once.
    pub agents: Vec<String>,
    /// How many sessions the group holds after the `?hidden=`/`?filter=` narrowings but before
    /// any cut — what tells a client this heading has more behind its own Load more.
    #[serde(default)]
    pub total: usize,
}

/// A zero capability profile — the `serde` default when an older/absent response omits `caps`.
fn default_caps() -> AgentCapabilities {
    AgentCapabilities {
        interactive: false,
        history: false,
        answerable: false,
        live_text: false,
        tool_steps: false,
        thinking: false,
        metrics: false,
        asks: false,
        images: false,
        rewind: false,
        batches: false,
    }
}

/// `POST /api/agents/run` — a human-readable launch outcome, the new run's id, and fresh agent state.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AgentRunResult {
    pub message: String,
    /// The id of the run just launched (empty for interactive backends, which have no run id).
    #[serde(default)]
    pub run_id: String,
    pub state: AgentsState,
}

/// `POST /api/agents/run/review` request — hand one conversation to a reviewing agent.
///
/// A [`RunRef`] plus who should read it. `reviewer` is normally left blank, meaning the
/// environment's root agent (`adi-agent`); it is named only when an operator keeps a reviewer of
/// their own.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReviewRun {
    pub name: String,
    pub run_id: String,
    /// Who reviews. Blank/absent means the root agent.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub reviewer: String,
    /// Optional focus area or specific question to steer the reviewer's brief.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub focus: String,
}

/// `POST /api/agents/run/review` — where the review is being written, and where its evidence went.
///
/// The client's whole job with this is to open `reviewer`/`run_id`: the review *is* a conversation,
/// so there is no report to render here, only somewhere to go and watch one being written.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentReviewStarted {
    /// The agent now doing the reviewing.
    pub reviewer: String,
    /// Its new conversation. Empty for an interactive reviewer, which keeps no run history — the
    /// client then opens the agent rather than a session of it.
    #[serde(default)]
    pub run_id: String,
    /// Where the dossier was written, so a reader can open the evidence themselves.
    pub dossier: String,
    /// The conversation that was reviewed, echoed back so a late reply is matched to the chat it
    /// was asked from rather than whichever one is open when it lands.
    pub reviewed: RunRef,
}

/// Request body for `POST /api/agents/send-keys` — type into a running agent's pty session:
/// `text` is sent literally, then `key` (a key name: `Enter`, `Escape`, `Up`, `C-c`, …)
/// is pressed. At least one of the two must be non-empty. Replies with a fresh [`AgentPeek`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentKeys {
    pub name: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub key: String,
}

/// `POST /api/agents/peek` — a read-only snapshot of a running agent's pty screen (the text the
/// live view shows), polled by the Agents page's live view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentPeek {
    pub name: String,
    /// Whether the agent's pty session is live; `output` is empty when it isn't.
    pub running: bool,
    /// The richer lifecycle `running` alone cannot express — see [`RunState`]. `None` from a
    /// server too old to know about it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub state: Option<RunState>,
    /// The visible pane text (trailing whitespace trimmed).
    ///
    /// **Empty when the caller asked for folded runs** ([`TranscriptView::fold`]): that reader is
    /// drawing a transcript, and nothing draws both that and the raw log tail — which is up to
    /// 64 KB of engine output on an answer that repeats once a second.
    #[serde(default)]
    pub output: String,
    /// The command a human runs to follow the run: empty for an interactive pty session (viewed
    /// in the control panel, no external attach), or `tail -f <log>` for a headless detached run.
    #[serde(default)]
    pub attach: String,
    /// Whether this is an interactive (pty) session — only then can the live view type into it.
    /// Headless `process` / `harness` runs are log-only, and their `output` persists after they end.
    #[serde(default)]
    pub interactive: bool,
    /// The run this snapshot is of, echoed back so a late poll for a run the view has moved off is
    /// dropped. Empty for interactive backends (a session, not a run).
    #[serde(default)]
    pub run_id: String,
    /// Whether this run is an answerable conversation. When true, `turns` carries its transcript
    /// and the client shows a chat with a reply box rather than the plain `output` log. Mirrors
    /// `caps.answerable`.
    #[serde(default)]
    pub answerable: bool,
    /// Where this conversation runs — the directory pinned to it when it was created and re-used by
    /// every turn since, which is what its shell commands and its relative paths are resolved
    /// against. Empty for a snapshot that is not of one run (an interactive agent's live session),
    /// and for a run recorded before the store kept this.
    ///
    /// A property of the *conversation*, not of the agent: one run can be pointed somewhere other
    /// than the agent's usual home, and then reading the agent's definition would name the wrong
    /// directory with complete confidence.
    #[serde(default)]
    pub cwd: String,
    /// The backend's capability profile — drives the progress feed (which columns) for this run.
    #[serde(default = "default_caps")]
    pub caps: AgentCapabilities,
    /// The question this conversation is waiting on a person for, if any — what the chat draws its
    /// card from. Gone the moment it is answered; the answer itself is a turn like any other.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pending_question: Option<AgentAsk>,
    /// What this conversation is waiting on the world for — the wakes it has registered.
    ///
    /// On the snapshot rather than behind an endpoint of its own, because that is what makes the
    /// chat's await bar a *view* of the store instead of a list this tab owns: a wake registered
    /// from anywhere shows up within a poll, and one that fires disappears the same way, without
    /// anybody having to remember to re-fetch.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub awaits: Vec<AgentAwait>,
    /// The run/conversation transcript, oldest first — for backends that produce turns (conversations,
    /// and one-shot runs synthesized as a single answered turn); empty otherwise. Includes the
    /// still-streaming answer, with its parsed tool steps, while a turn is in flight.
    ///
    /// **A page of it**, when the request asked for one ([`RunRef::limit`]): the newest turns, each
    /// carrying its own [`seq`](AgentTurn::seq), with [`total_turns`](Self::total_turns) saying what
    /// they are a window onto.
    #[serde(default)]
    pub turns: Vec<AgentTurn>,
    /// How many turns the conversation has in all, however few of them [`turns`](Self::turns)
    /// carries. `0` from a server that does not page, which is also a server that sent everything —
    /// so a reader takes `turns.len()` when this is zero and is right either way.
    #[serde(default)]
    pub total_turns: usize,
    /// What the whole conversation adds up to, counted over every turn — not only the ones sent.
    ///
    /// It rides here rather than behind a read of its own because the numbers are what the reader
    /// looking at a page has *lost*: a rail that counted the window would report a hundred-turn
    /// conversation as twenty. Sent only to a reader that asked for a page or a fold, since that is
    /// the only reader that cannot count for itself, and computing it means reading every turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stats: Option<AgentChatStats>,
}

/// One tool call the analytics rail has something to say about, and where in the transcript it is.
///
/// Addressed by numbers rather than by a DOM id: the anchor is the client's vocabulary, and a
/// server that minted one would be deciding how the page is built. `run_from` is the folded run that
/// contains it — what a reader has to open before there is anything to scroll to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentStepRef {
    pub turn: usize,
    pub step: usize,
    /// Where the run holding this step begins — the identity of its [`AgentStep::Calls`] header.
    #[serde(default)]
    pub run_from: usize,
    pub tool: String,
    /// The call's arguments cut to a line, for a rail about a third the width of what it shows.
    #[serde(default)]
    pub arg: String,
}

/// One tool's share of a conversation: how many times it was called, and how many of those failed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentToolUse {
    pub tool: String,
    pub calls: usize,
    #[serde(default)]
    pub failed: usize,
}

/// What a conversation adds up to — the analytics rail's whole content, counted server-side.
///
/// Counted over every turn there is, which is the point: the panel used to add this up from the
/// transcript it had in hand, and the transcript it has in hand is now a page. Every list is
/// bounded ([`MAX_REFS`](Self::MAX_REFS)) so that a conversation with four hundred failed calls
/// cannot make the summary of a chat bigger than the chat.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentChatStats {
    /// Messages you sent, and answers the agent gave. Queued messages are counted apart: they have
    /// been typed, not asked, and folding them in would report a longer conversation than has
    /// happened.
    pub you: usize,
    pub agent: usize,
    pub queued: usize,
    pub tools: usize,
    pub thinking: usize,
    /// The calls that failed, and the ones still going — kept as references rather than counts,
    /// because a count of failures is a number and a list of them is somewhere to go.
    #[serde(default)]
    pub failed: Vec<AgentStepRef>,
    #[serde(default)]
    pub running: Vec<AgentStepRef>,
    /// Turns the engine reported as failed outright, by their [`seq`](AgentTurn::seq).
    #[serde(default)]
    pub errored: Vec<usize>,
    /// Turns that failed and left nothing behind — no step, no text — so the transcript draws no
    /// bubble for them and there is nowhere to send a reader. Counted rather than linked.
    #[serde(default)]
    pub errored_silent: usize,
    /// Tools blocked by permission, worst first.
    #[serde(default)]
    pub blocked: Vec<AgentToolUse>,
    /// Every tool used, most-used first.
    #[serde(default)]
    pub by_tool: Vec<AgentToolUse>,
    pub tokens: u64,
    pub cost_micro: u64,
    /// Time the agent spent answering, summed over the turns that reported it.
    pub work_ms: u64,
    /// When the conversation's first and last settled turns landed.
    pub first_at: u64,
    pub last_at: u64,
}

impl AgentChatStats {
    /// How many failed or running calls are listed before the list is simply cut. A rail that shows
    /// forty of them is already saying "lots"; four hundred would be a second transcript.
    pub const MAX_REFS: usize = 40;

    /// Add up a transcript.
    ///
    /// In the shared crate because both sides count: the server does it over every turn, and a page
    /// talking to a server too old to send the numbers falls back to counting the turns it has. One
    /// implementation is the only way those two can agree.
    ///
    /// Turns are addressed by their own [`seq`](AgentTurn::seq), so every reference here survives
    /// the conversation growing under it.
    #[must_use]
    pub fn of(turns: &[AgentTurn]) -> Self {
        let mut s = Self::default();
        s.add(turns);
        s.finish();
        s
    }

    /// Fold more turns into these numbers, in order.
    ///
    /// Split from [`of`](Self::of) because a transcript is **append-only**, and so are its counts:
    /// what the first hundred turns add up to cannot change, so a server watching a conversation
    /// counts each turn exactly once and adds the next one to what it already had. Without that,
    /// the once-a-second read re-counts the whole conversation, which on a 3.4 MB one is 450ms of
    /// decoding per second per reader.
    ///
    /// The lists are left unsorted until [`finish`](Self::finish) — a sort per added turn would
    /// undo the saving it exists for.
    pub fn add(&mut self, turns: &[AgentTurn]) {
        let s = self;
        let mut tools: Vec<AgentToolUse> = std::mem::take(&mut s.by_tool);
        let mut blocked: Vec<AgentToolUse> = std::mem::take(&mut s.blocked);
        let bump = |list: &mut Vec<AgentToolUse>, name: &str, failed: bool| match list
            .iter_mut()
            .find(|u| u.tool == name)
        {
            Some(use_) => {
                use_.calls += 1;
                use_.failed += usize::from(failed);
            }
            None => list.push(AgentToolUse {
                tool: name.to_string(),
                calls: 1,
                failed: usize::from(failed),
            }),
        };

        for (at, turn) in turns.iter().enumerate() {
            // An older server sends no `seq`; its answer is the whole conversation, so the position
            // is the number. Deliberately not `max(seq, at)` — a real page starts at a seq below its
            // own position and must keep it.
            let seq = if turn.seq == 0 { at } else { turn.seq };
            if turn.queued {
                s.queued += 1;
                continue;
            }
            if turn.role == "user" {
                s.you += 1;
            } else {
                s.agent += 1;
            }
            if turn.at > 0 {
                if s.first_at == 0 {
                    s.first_at = turn.at;
                }
                s.last_at = turn.at;
            }
            if let Some(m) = &turn.metrics {
                s.tokens += m.input_tokens.unwrap_or(0) + m.output_tokens.unwrap_or(0);
                s.cost_micro += m.cost_micro_usd.unwrap_or(0);
                s.work_ms += m.duration_ms.unwrap_or(0);
                if m.is_error {
                    if turn.draws_nothing() {
                        s.errored_silent += 1;
                    } else {
                        s.errored.push(seq);
                    }
                }
                for name in &m.permission_denials {
                    bump(&mut blocked, name, false);
                }
            }
            let mut run_from = 0usize;
            for (i, step) in turn.steps.iter().enumerate() {
                if !step.in_run() {
                    run_from = i + 1;
                }
                match step {
                    AgentStep::Thinking { .. } => s.thinking += 1,
                    // A folded run says how many calls it holds and nothing about any of them —
                    // which is why the server counts before it folds, and why a client falling back
                    // to this can only count what it was sent.
                    AgentStep::Calls { count, .. } => s.tools += count,
                    AgentStep::Tool {
                        name,
                        input,
                        status,
                        ..
                    } => {
                        s.tools += 1;
                        bump(&mut tools, name, *status == AgentToolStatus::Error);
                        let step_ref = || AgentStepRef {
                            turn: seq,
                            step: i,
                            run_from,
                            tool: name.clone(),
                            arg: AgentStep::preview_of(input),
                        };
                        match status {
                            AgentToolStatus::Error if s.failed.len() < Self::MAX_REFS => {
                                s.failed.push(step_ref());
                            }
                            AgentToolStatus::Running if s.running.len() < Self::MAX_REFS => {
                                s.running.push(step_ref());
                            }
                            // Never answered is not a failure to link to: the call is the last line
                            // of an interrupted run, and the rail already says the run is over.
                            _ => {}
                        }
                    }
                    AgentStep::Message { .. } | AgentStep::Event { .. } | AgentStep::Unknown => {}
                }
            }
        }

        s.by_tool = tools;
        s.blocked = blocked;
    }

    /// Put the tool lists in the order the rail reads them: most-used first, ties by name.
    ///
    /// Called once, after the last [`add`](Self::add) — sorting is not something a count can be
    /// left in the middle of, and doing it per turn is the cost this whole arrangement avoids.
    pub fn finish(&mut self) {
        let order = |a: &AgentToolUse, b: &AgentToolUse| {
            b.calls.cmp(&a.calls).then_with(|| a.tool.cmp(&b.tool))
        };
        self.by_tool.sort_by(order);
        self.blocked.sort_by(order);
    }
}

// ---- conversation token analytics --------------------------------------------------
// A turn's metrics say what it cost. These say what it was spent *on* — and, mostly, what was paid
// for twice. Computed by re-reading the transcript through a tokenizer, so it is a request the
// reader makes rather than something folded into the one-second poll.

/// Where a piece of a conversation came from. Mirrors `adi_agents::analytics::Source`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentTokenSource {
    User,
    Agent,
    Thinking,
    ToolInput,
    ToolOutput,
}

/// What a repeated run looks like — which is what decides whether there is a fix to suggest.
/// Mirrors `adi_agents::analytics::Shape`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentRepeatShape {
    Path,
    Url,
    Literal,
    Block,
    Phrase,
}

/// One place a repeat was sent, addressed the way the transcript view already addresses things: a
/// turn, and a step within it. That is what lets a finding in the rail scroll the feed to the exact
/// tool call that carried it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentTokenSite {
    pub turn: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub step: Option<usize>,
    pub source: AgentTokenSource,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub tool: String,
}

/// How many tokens one source accounted for.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentTokenSplit {
    pub source: AgentTokenSource,
    pub tokens: usize,
}

/// A run of text the conversation sent more than once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentRepeat {
    /// The repeated text, collapsed onto one line and cut for display.
    pub preview: String,
    pub tokens: usize,
    pub count: usize,
    /// Tokens spent on every occurrence after the first.
    pub wasted: usize,
    pub shape: AgentRepeatShape,
    /// What to do about it, when the shape implies something. Empty when it does not — a hint that
    /// fires on every row is one nobody reads, so the server sends none rather than a filler.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub hint: String,
    pub sites: Vec<AgentTokenSite>,
}

/// A group of segments that are nearly, but not exactly, the same — the case an exact-repeat search
/// cannot see, and usually the largest single thing a long run spends its context on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentNearDup {
    pub preview: String,
    pub count: usize,
    /// Tokens in the group's largest member: roughly what one copy costs.
    pub tokens: usize,
    /// Tokens in every member after the first.
    pub wasted: usize,
    pub sites: Vec<AgentTokenSite>,
}

/// `POST /api/agents/run/tokens` — the itemization of one conversation's context. Takes a [`RunRef`].
///
/// Not part of [`AgentPeek`]: the peek is polled every second and this costs a tokenizer pass over
/// the whole transcript, so it is fetched once, when a reader opens the panel that shows it.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentTokens {
    pub name: String,
    pub run_id: String,
    /// The encoding the counts are in. Reported because it is a real BPE but not necessarily the
    /// *provider's* — the number is an estimate, and the client says so.
    pub encoding: String,
    pub total: usize,
    pub by_source: Vec<AgentTokenSplit>,
    /// True when only the conversation's recent end was analyzed.
    #[serde(default)]
    pub truncated: bool,
    pub repeats: Vec<AgentRepeat>,
    /// Tokens attributable to exact repetition.
    pub wasted: usize,
    /// Near-identical groups. Counted apart from `wasted`: their overlap with the exact repeats is
    /// real, and summing the two would claim a conversation wasted more than it sent.
    pub near_duplicates: Vec<AgentNearDup>,
}

/// `POST /api/agents/run/trace` request — hierarchical execution timing trace (waterfall / Gantt)
/// for a conversation and its spawned agent tree.
///
/// `name` may be omitted or empty when the caller only knows `run_id` (e.g. a direct URL); the
/// server resolves the owning agent from the session store.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunTraceRequest {
    #[serde(default)]
    pub name: String,
    pub run_id: String,
    /// Walk up to the root ancestor conversation before expanding descendants. Defaults to `true`.
    #[serde(default = "default_true")]
    pub include_ancestors: bool,
    /// Optional cap on the number of conversations expanded in the trace.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_nodes: Option<usize>,
}

// ---- the simulator (a run with a person in the model's seat) ------------------------

/// `POST /api/agents/simulate` request — open a run of `name` with a person in the model's seat.
///
/// Always a fresh run: there is no field for a run to continue, deliberately. A simulated turn in
/// the middle of a real conversation would be indistinguishable from the model's own afterwards.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SimulateAgent {
    pub name: String,
    /// What the run opens with — the first user turn, exactly as a real launch's message.
    pub message: String,
}

/// One token of the prompt, as the server's encoder split it.
///
/// The split is done server-side and shipped as data: the ranks are a megabyte and a half, and a
/// browser has no business carrying them to draw a page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentToken {
    pub id: u32,
    /// The token's exact text — newlines and leading spaces included, which is most of the point.
    pub text: String,
    /// A chat template's own control token rather than content. Always false today; see
    /// `adi_agents::analytics::PromptToken::special` for why that is honest rather than missing.
    #[serde(default)]
    pub special: bool,
}

/// One labelled stretch of the prompt, as a range of [`AgentSimState::tokens`].
///
/// Ranges rather than nested token lists, so the prompt is still one stream to render and the seams
/// are drawn over it. `to` is exclusive, and the ranges are contiguous and cover the whole prompt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSimSection {
    /// `instructions`, `where you are`, `what you know`, `your tools`.
    pub label: String,
    pub from: usize,
    pub to: usize,
}

/// One field of a tool call, decoded from the tool's own JSON Schema.
///
/// Decoded on the server, once, rather than in the browser: the schema is the tool's own
/// description of itself, and a second decoder in wasm is a second thing to keep in step with it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSimField {
    /// The parameter name, exactly as the tool declares it — it is what goes on the wire.
    pub name: String,
    pub kind: AgentSimFieldKind,
    pub required: bool,
    /// The schema's own description, shown as the field's hint.
    #[serde(default)]
    pub hint: String,
}

/// The control a parameter gets, chosen from its declared type.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentSimFieldKind {
    /// A single line — a path, a pattern, a name.
    Line,
    /// Something with body to it: a command, a file's contents, a question.
    Text,
    /// `integer` or `number`.
    Number,
    /// An array, written one entry per line.
    List,
    /// `boolean`.
    Flag,
}

/// One tool the run may call, as it is declared to the model.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSimTool {
    pub name: String,
    /// The sentence the model is given about when to reach for it, verbatim.
    pub description: String,
    /// Its parameters, in the order the tool declares them.
    pub fields: Vec<AgentSimField>,
}

/// The whole state of a simulated run — what every simulator endpoint answers with.
///
/// One shape for all four, so a page that stacks a block, ends a turn, or replies gets the new
/// prompt back in the same round trip rather than having to ask again and render something stale in
/// between.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSimState {
    pub name: String,
    pub run_id: String,
    /// The composed system prompt, exactly as the model receives it.
    pub prompt: String,
    /// The same string, split. Concatenated, the token texts are `prompt`.
    pub tokens: Vec<AgentToken>,
    /// Where each part of the prompt begins and ends, in token indices.
    pub sections: Vec<AgentSimSection>,
    /// The encoding the split is in. Reported beside the count, because a token number without its
    /// encoding is a number nobody can check.
    pub encoding: String,
    /// The tools the run may call.
    pub tools: Vec<AgentSimTool>,
    /// The conversation so far — the same turns the chat view renders.
    pub turns: Vec<AgentTurn>,
    /// How the last turn ended: `tool_use`, `end_turn`, or empty before one has.
    #[serde(default)]
    pub stop_reason: String,
    /// Whether the seat is occupied — false once the run has yielded to a person.
    pub running: bool,
}

/// One block a person emitted into the open turn.
///
/// Tagged rather than a struct with optional halves: a block is one thing or the other, and a wire
/// shape that can carry both at once is a shape somebody eventually sends both in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AgentSimBlock {
    /// Prose. The last one in a turn with no calls is the turn's answer.
    Text { text: String },
    /// A call to one of the agent's tools.
    Call {
        name: String,
        input: serde_json::Value,
    },
}

/// `POST /api/agents/simulate/turn` request — close the open turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SimulateTurn {
    pub name: String,
    pub run_id: String,
    /// Everything emitted this turn, in the order it was written.
    pub blocks: Vec<AgentSimBlock>,
}

/// What one call returned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSimResult {
    pub name: String,
    /// What the model would read next — the tool's output, or its refusal. Both are answers.
    pub output: String,
    /// Whether the tool succeeded. `false` is a result to act on, not a failed request.
    pub ok: bool,
}

/// `POST /api/agents/simulate/turn` response — what the calls returned, and the state after them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentSimTurn {
    /// One entry per call, in the order they ran.
    pub results: Vec<AgentSimResult>,
    /// The run after the turn — including the prompt, which has grown by it.
    pub state: AgentSimState,
}

// ---- meta (the default ADI agent — a single well-known global agent) ----------------

/// Account metadata read from a local provider tool's login state (never secrets or tokens),
/// surfaced on `/setup` so the user sees which account and plan ADI found and where it came from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetectedAccountDto {
    /// Software category slug (`claude-code`, `codex`, `gemini-cli`, …).
    pub category: String,
    /// Human-readable provider company / service name (`Anthropic`, `OpenAI`, `Google`).
    pub provider: String,
    /// Signed-in account email when present in the tool's local metadata.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
    /// Human-readable subscription or plan tier (e.g. `"Max plan"`, `"Plus plan"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
    /// Where ADI found this login (e.g. `"Claude Code login"`, `"Codex login"`).
    pub source: String,
}

/// Prior local usage of another AI coding CLI (Claude Code, Codex) detected on this computer.
/// Only emitted when existing sessions or user-authored config/skills are found — never for a
/// freshly installed CLI with only login credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetectedMigrationSourceDto {
    /// Tool slug (`"claude-code"` or `"codex"`).
    pub tool: String,
    /// Human-readable tool name (`"Claude Code"` or `"Codex"`).
    pub label: String,
    /// Number of prior local session files detected (capped scan).
    #[serde(default)]
    pub session_count: usize,
    /// Number of prior user-authored config/skill/agent items detected.
    #[serde(default)]
    pub config_items: usize,
}

/// `GET /api/meta` — the state of the Meta page, which manages one well-known global agent named
/// `adi-agent`: the default ADI agent (a "meta-agent" that helps set up and operate this
/// environment). The page reuses the agents endpoints (`/api/agents/save`, `/run`, `/peek`) to
/// create and run it, so this endpoint only reports whether it exists, its current definition, and
/// the canonical system prompt to seed a fresh one with.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MetaState {
    /// The well-known agent name this page manages (`adi-agent`).
    pub name: String,
    /// The canonical system prompt a freshly created meta-agent is seeded with — it teaches the
    /// agent how to operate this ADI environment (the store, projects, services, dashboards,
    /// ports, DNS). The setup form opens prefilled with it, still editable.
    pub default_prompt: String,
    /// The tool ids to enable on the meta-agent: **every active tool** in the store. The setup
    /// form saves these (unioned with whatever the agent already has), so the one agent that
    /// operates the whole environment always carries the full tool set — including tools
    /// registered after it was created.
    #[serde(default)]
    pub default_bin_tools: Vec<String>,
    /// The `adi-agent` definition, or `None` when it hasn't been set up yet.
    #[serde(default)]
    pub agent: Option<AgentDto>,
    /// The agent create/edit form schema — its `backends` list drives the setup page's picker.
    pub form: AgentFormSpec,
    /// Local provider logins detected on this computer (identity metadata only, never tokens).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub detected_accounts: Vec<DetectedAccountDto>,
    /// Prior local Claude Code / Codex sessions or custom configs detected on this computer.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub detected_migration_sources: Vec<DetectedMigrationSourceDto>,
}

// ---- triggers (code blocks launched by a webhook or supervised in the background) ----

/// One selectable trigger kind — *how* a trigger launches: `webhook` (an inbound HTTP call) or
/// `background` (a supervised long-lived process). Server-owned so the set can change without a
/// webapp rebuild.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerKindOption {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub hint: String,
}

/// One selectable runtime — what language a code block is written in (`sh`, `ts`) and therefore
/// which interpreter runs it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerRuntimeOption {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub hint: String,
}

/// One setting a preset's code block reads, offered as a labelled input in the editor and
/// exported to the code block as `ADI_<KEY>`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerPresetField {
    pub key: String,
    pub label: String,
    #[serde(default)]
    pub hint: String,
    /// Prefilled when the preset is applied; empty when only the user can supply the value.
    #[serde(default)]
    pub default: String,
}

/// A ready-made trigger definition the editor can apply, prefilling the kind, runtime, code
/// block, and settings in one click. Applying one is a client-side prefill — nothing is stored
/// until the user saves.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerPreset {
    pub id: String,
    pub label: String,
    #[serde(default)]
    pub description: String,
    pub kind: String,
    pub runtime: String,
    #[serde(default)]
    pub code: String,
    #[serde(default)]
    pub fields: Vec<TriggerPresetField>,
    /// For an event preset: the event-name patterns to prefill the subscription with. Empty for
    /// every other kind.
    #[serde(default)]
    pub events: Vec<String>,
}

/// A webhook trigger's hook secret, as far as the wire ever says — never the value itself (not
/// here, and not anywhere `extra` reaches the client: the server drops the literal
/// `secret`/`secret_ref` out of a [`TriggerDto`]'s own `extra` before it ever serializes, see
/// `adi-webapp-api::handlers::triggers::trigger_dto`). `None`/`Inline`/`Ref` only say what *kind*
/// of gate is configured; `RefMissing` is the one state that means "refuses every request" —
/// `secret_ref` names a secret that doesn't currently resolve.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HookSecretStatus {
    /// No secret configured at all — the hook is open.
    #[default]
    None,
    /// A plaintext value is still stored inline on the manifest (`extra.secret`) — the legacy
    /// form kept working, but due to migrate off with `adi-mono triggers migrate-hook-secret`.
    Inline,
    /// `extra.secret_ref` names an `adi-secrets` secret that resolves right now.
    Ref,
    /// `extra.secret_ref` names a secret that isn't set in either of the trigger's scopes — the
    /// hook refuses every request until that's fixed.
    RefMissing,
}

/// One trigger definition, flattened for the wire. `kind` is how it launches, `runtime` is the
/// language of `code`. `last_fired_at` comes from the log's mtime; the `running`/`pid`/
/// `restarts` group describes a *background* trigger's supervised process and is inert for a
/// webhook.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerDto {
    pub name: String,
    pub kind: String,
    #[serde(default)]
    pub runtime: String,
    #[serde(default)]
    pub code: String,
    /// The preset this trigger was created from, if any — tells the editor which settings to
    /// offer when it is reopened.
    #[serde(default)]
    pub preset: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub enabled: bool,
    /// The project this trigger is filed under (its id), or `None` for a global trigger.
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub extra: BTreeMap<String, String>,
    /// For an event trigger: the event-name patterns it subscribes to (`adi.tasks.*`). Empty for
    /// the other kinds.
    #[serde(default)]
    pub events: Vec<String>,
    /// Restrict which projects may fire this trigger — an allowlist of project ids read from the
    /// fire's payload. Empty means unrestricted (fires for every project).
    #[serde(default)]
    pub trigger_on: Vec<String>,
    pub created_at: u64,
    pub updated_at: u64,
    #[serde(default)]
    pub last_fired_at: Option<u64>,
    /// Whether a supervisor is currently keeping this background trigger's process alive.
    #[serde(default)]
    pub running: bool,
    /// The live process's pid, while `running`.
    #[serde(default)]
    pub pid: Option<u32>,
    /// How long the live process has been up, in seconds.
    #[serde(default)]
    pub uptime_secs: Option<u64>,
    /// How many times the supervisor has relaunched it after an exit — non-zero means the code
    /// block keeps dying.
    #[serde(default)]
    pub restarts: u32,
    /// For a webhook trigger: what kind of hook secret (if any) currently gates it. Always
    /// `None` for the other kinds, which have no hook to gate.
    #[serde(default)]
    pub hook_secret_status: HookSecretStatus,
}

/// `GET /api/triggers` — every registered trigger, sorted by name, plus the editor's
/// server-owned vocabulary: the kinds, the runtimes, and the preset catalog. Each mutation
/// endpoint returns a fresh one, so the client refreshes from one round-trip.
// Not `Eq`: `event_types` carries `serde_json::Value` schemas, which are `PartialEq` but not `Eq`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TriggersState {
    pub triggers: Vec<TriggerDto>,
    pub kinds: Vec<TriggerKindOption>,
    #[serde(default)]
    pub runtimes: Vec<TriggerRuntimeOption>,
    #[serde(default)]
    pub presets: Vec<TriggerPreset>,
    /// The catalog of platform events an `event` trigger can subscribe to — name, when it fires,
    /// the JSON Schema of the payload it delivers, and a concrete example. The editor shows these
    /// so a subscriber knows what to catch and exactly what shape to parse.
    #[serde(default)]
    pub event_types: Vec<EventTypeDto>,
}

/// One entry in the platform's event catalog: a concrete event name, when it fires, the JSON Schema
/// of its `ADI_PAYLOAD` body, and a concrete example instance. Mirrors `adi_events::EventType`; the
/// `schema` and `example` are reflected/serialized from the exact Rust type emitted at the source,
/// so they never drift from the real payload. Not `Eq` (the JSON values aren't).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EventTypeDto {
    pub name: String,
    #[serde(default)]
    pub summary: String,
    /// The payload's JSON Schema — the authoritative structure a subscriber will parse.
    #[serde(default)]
    pub schema: serde_json::Value,
    /// A concrete example payload body (a real serialized instance of the schema's type).
    #[serde(default)]
    pub example: serde_json::Value,
}

/// Request body for `POST /api/triggers/save` — create or update a trigger definition (an
/// upsert keyed by `name`). `name` and `kind` are required. Timestamps are owned by the server.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveTrigger {
    pub name: String,
    pub kind: String,
    /// The language of `code` (`sh` / `ts`); omitted or unknown saves a shell block.
    #[serde(default)]
    pub runtime: String,
    #[serde(default)]
    pub code: String,
    /// The preset this was prefilled from, recorded so the editor can re-offer its settings.
    #[serde(default)]
    pub preset: Option<String>,
    #[serde(default)]
    pub description: String,
    #[serde(default = "trigger_enabled_default")]
    pub enabled: bool,
    /// The project to file the trigger under (its id); blank/omitted saves a global trigger.
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub extra: BTreeMap<String, String>,
    /// For an event trigger: the event-name patterns it subscribes to (`adi.tasks.*`). Blank
    /// entries are dropped server-side.
    #[serde(default)]
    pub events: Vec<String>,
    /// Restrict which projects may fire this trigger — an allowlist of project ids read from the
    /// fire's payload. Blank entries are dropped server-side; an empty list saves an unrestricted
    /// trigger (fires for every project).
    #[serde(default)]
    pub trigger_on: Vec<String>,
    /// An explicit "remove the hook secret" action, distinct from simply not mentioning one:
    /// `extra` carrying neither `secret` nor `secret_ref` means "this save never touched the
    /// secret" (the panel can't round-trip a value it was never given) and keeps whatever the
    /// trigger already had; this flag is the one way to actually clear it. Ignored by anything
    /// that isn't a webhook.
    #[serde(default)]
    pub clear_hook_secret: bool,
    /// The `updated_at` of the version that this save was made from, or 0 if there must be no
    /// trigger of this name yet. When the stored one is another by now, or is gone, the save is a
    /// 409 and changes nothing. Without it, whatever is there is replaced.
    ///
    /// A definition written by hand is listed with an `updated_at` of 0 and is there all the same,
    /// so a save made from one has to leave this out. Two changes leave the stamp as it was and are
    /// not noticed: one within the same second as the version it replaced, for stamps count whole
    /// seconds, and the renaming of a project that the trigger names.
    #[serde(default)]
    pub expected_updated_at: Option<u64>,
}

/// serde default for [`SaveTrigger::enabled`] — an omitted flag saves an enabled trigger.
fn trigger_enabled_default() -> bool {
    true
}

/// Request body for `POST /api/events/emit` — publish one platform event by hand, the way task
/// and agent mutations do automatically. Every enabled event trigger whose patterns match fires.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmitEvent {
    /// The dotted event name, e.g. `adi.tasks.created`.
    pub name: String,
    /// The event body handed to matching triggers as `ADI_PAYLOAD` (JSON by convention).
    #[serde(default)]
    pub payload: String,
}

/// Reply to a successful `POST /api/events/emit`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmitAck {
    pub ok: bool,
    pub event: String,
}

/// Request body naming a trigger — `POST /api/triggers/delete`, `/fire`, and `/log`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerRef {
    pub name: String,
}

/// `POST /api/triggers/fire` — the manual-fire outcome: a human-readable message (the spawned
/// pid), plus the fresh triggers state so the client refreshes in the same round-trip.
// Not `Eq`: it embeds `TriggersState`, whose event schemas are `serde_json::Value` (no `Eq`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TriggerFireResult {
    pub message: String,
    pub state: TriggersState,
}

/// `POST /api/triggers/log` — the tail of a trigger's most recent fire log. `fired` is false
/// (with an empty `output`) when the trigger never fired.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerLog {
    pub name: String,
    pub fired: bool,
    #[serde(default)]
    pub output: String,
    #[serde(default)]
    pub fired_at: Option<u64>,
}

/// `GET /api/triggers/relay-key` (ADI-MONO-223) — this node's
/// webhook-relay public signing key, OpenSSH-rendered, for a self-host operator's own
/// `authorized_keys` file. Answered by `adi-app` (never this crate: the key lives in
/// `adi_relay`, a dependency only the binary that actually runs a node takes).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RelayKey {
    pub public_key: String,
}

/// The response an external webhook caller gets from `/api/hooks/<name>`: an acknowledgement
/// that the named trigger's code block was spawned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HookAck {
    pub ok: bool,
    pub trigger: String,
}

// ---- workflows (ADI-MONO-141 §F) ------------------------------------------------------

/// `GET /api/workflows` — every discovered workflow file.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkflowsState {
    pub workflows: Vec<WorkflowDto>,
}

/// One discovered workflow file: its starters (pre-rendered to one line each, the same text the
/// CLI's `show` prints), its declared input/output JSON Schema, and whether it is enabled — a
/// workflow this store has never been told about reads as disabled (spec section E: "a workflow
/// drafted by an agent in chat is saved DISABLED until Igor confirms"); `run` still works on one
/// regardless, which is how a draft is tried before it is trusted with its own triggers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WorkflowDto {
    pub id: String,
    #[serde(default)]
    pub project: Option<String>,
    /// This file's path, relative to the ADI store root — feed it to the existing `/api/fs/read`
    /// store-browser endpoint to show its TypeScript source, or to `/files/<path>` to open it in
    /// the store-file editor. `#[serde(default)]` so an older payload missing it still decodes.
    #[serde(default)]
    pub path: String,
    pub enabled: bool,
    #[serde(default)]
    pub triggers: Vec<String>,
    #[serde(default)]
    pub input_schema: Option<serde_json::Value>,
    #[serde(default)]
    pub output_schema: Option<serde_json::Value>,
    /// Set instead of being describable at all — a syntax error or a bad import in the file.
    #[serde(default)]
    pub describe_error: Option<String>,
}

/// Request body naming a workflow — `POST /api/workflows/enable`, `/disable`, `/run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowRef {
    pub id: String,
}

/// `POST /api/workflows/run` — start a workflow by hand.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunWorkflow {
    pub id: String,
    /// The workflow's own input. Defaults to `{}`.
    #[serde(default)]
    pub input: Option<serde_json::Value>,
    /// Reuse this request id for an idempotent retry — the same id always answers with the same
    /// run. Omit to mint a fresh one.
    #[serde(default)]
    pub request_id: Option<String>,
}

/// Reply to `POST /api/workflows/run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowStarted {
    pub run_key: String,
    pub workflow: String,
}

/// `POST /api/workflows/runs` — runs, newest first, optionally narrowed to one workflow.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RunsQuery {
    /// Only this workflow's runs (oldest first, the audit-trail order). Omit to list across
    /// every workflow (newest first).
    #[serde(default)]
    pub workflow: Option<String>,
    /// How many to show — only applies with no `workflow`. Defaults to 50.
    #[serde(default)]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunsState {
    pub runs: Vec<RunDto>,
}

/// One run, with its status derived fresh server-side every call (never cached) — spec section
/// F: "running / waiting on task|event|sleep|child / done / failed / stuck".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunDto {
    pub run_key: String,
    pub workflow: String,
    pub status: String,
    pub created_at: u64,
    #[serde(default)]
    pub finished_at: Option<u64>,
}

/// Request body naming a run — `POST /api/workflows/run/detail` and `/run/rewind`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowRunRef {
    pub run_key: String,
}

/// `POST /api/workflows/run/detail` — one run's full timeline.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RunDetailDto {
    pub run_key: String,
    pub workflow: String,
    pub status: String,
    pub input: serde_json::Value,
    pub cause: serde_json::Value,
    pub created_at: u64,
    #[serde(default)]
    pub finished_at: Option<u64>,
    pub steps: Vec<StepDto>,
}

/// One journaled checkpoint, in resolution order — "step N" in "rewind to step N" is the Nth
/// entry here (0-indexed from the caller's own list, so `--to 2` keeps the first two shown).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StepDto {
    pub step_key: String,
    /// `step` / `task` / `run` / `wait` / `sleep` / `ask`.
    pub kind: String,
    /// `ok` / `gave_up` / `timed_out`.
    pub outcome: String,
    #[serde(default)]
    pub value: Option<serde_json::Value>,
    #[serde(default)]
    pub task_id: Option<String>,
    #[serde(default)]
    pub ref_key: Option<String>,
}

/// `POST /api/workflows/run/rewind` — discard a run's journal after step `to` (0 discards
/// everything), so the next attempt genuinely redoes the discarded work rather than replaying a
/// stale answer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RewindRun {
    pub run_key: String,
    pub to: usize,
}

// ---- files (a project's own directory, browsed through an isolated jail) --------------

/// One entry in a project directory [`DirListing`]: a file or subdirectory with lightweight
/// stats. `is_dir` follows a symlink (it describes the target); `is_symlink` flags a link.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileEntry {
    /// The entry's name — a single path segment (join it onto the listing's `path`).
    pub name: String,
    /// Whether the entry is (or points at) a directory.
    pub is_dir: bool,
    /// Whether the entry itself is a symbolic link.
    #[serde(default)]
    pub is_symlink: bool,
    /// The file size in bytes (0 for directories).
    pub size: u64,
    /// Last-modified time as Unix epoch seconds, when the platform reports it.
    #[serde(default)]
    pub modified: Option<u64>,
}

/// Request body for browsing/reading within a project's directory — `POST /api/projects/files`
/// and `/api/projects/file/read`. `path` is relative to the project root (`""` is the root);
/// it may never climb out of it (`..`, absolute paths, and symlink escapes are refused).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FilesRef {
    /// The project id (its directory under `~/.adi/mono/projects`).
    pub id: String,
    /// The path within the project, relative to its root.
    #[serde(default)]
    pub path: String,
}

/// `POST /api/projects/files` — a directory listing within a project's own directory, browsed
/// through the isolated [`adi_fs`] jail so nothing outside the project is reachable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DirListing {
    /// The project id this listing belongs to.
    pub id: String,
    /// The listed directory, relative to the project root (`""` is the root).
    pub path: String,
    /// The parent directory (relative to the project root), or `None` at the root — so the UI
    /// can offer an "up" control without re-deriving it.
    #[serde(default)]
    pub parent: Option<String>,
    /// The directory's entries, sorted directories-first then case-insensitively by name.
    pub entries: Vec<FileEntry>,
}

/// `POST /api/projects/file/read` — one text file's contents, read through the project jail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileContent {
    /// The project id the file belongs to.
    pub id: String,
    /// The file path, relative to the project root.
    pub path: String,
    /// The file's UTF-8 text (binary files are rejected rather than returned here).
    pub content: String,
    /// The file size in bytes.
    pub size: u64,
    /// Last-modified time as Unix epoch seconds, when the platform reports it.
    #[serde(default)]
    pub modified: Option<u64>,
    /// Which content this is, for [`WriteFile::base_version`]. A hash of the file's bytes; `None`
    /// from a server too old to answer one.
    #[serde(default)]
    pub version: Option<String>,
}

/// Request body for saving a file — `POST /api/projects/file/write`. Writes are atomic and
/// create any missing parent directories within the project. Same jail rules as [`FilesRef`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteFile {
    /// The project id the file belongs to.
    pub id: String,
    /// The file path to write, relative to the project root.
    pub path: String,
    /// The new UTF-8 text contents.
    pub content: String,
    /// The `version` that the new contents were made from. When the file has another one by now, or
    /// is gone, the save is a 409 and changes nothing. Without it, whatever is there is replaced.
    ///
    /// A file that already has the new contents is no conflict, so that a save whose answer got
    /// lost can be sent again. No lock keeps other programs out: what one of them writes in the
    /// milliseconds between the comparison and the write is still replaced.
    #[serde(default)]
    pub base_version: Option<String>,
}

// ---- the ADI store browser (~/.adi/mono, jailed) ---------------------------------------

/// Request body for the store browser — `POST /api/fs/list` and `/api/fs/read`. `path` is
/// relative to the store root (`~/.adi/mono`); `""` is the root itself. The same [`adi_fs`]
/// jail rules as the project browser apply, so nothing outside the store is reachable.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsRef {
    /// The path within the store, relative to its root.
    #[serde(default)]
    pub path: String,
}

/// `POST /api/fs/list` — a directory listing within the ADI store, browsed through the
/// isolated [`adi_fs`] jail rooted at `~/.adi/mono`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsListing {
    /// The listed directory, relative to the store root (`""` is the root).
    pub path: String,
    /// The parent directory, or `None` at the root — so the UI can offer an "up" control
    /// without re-deriving it.
    #[serde(default)]
    pub parent: Option<String>,
    /// The directory's entries, sorted directories-first then case-insensitively by name.
    pub entries: Vec<FileEntry>,
}

/// `POST /api/fs/read` — one text file's contents, read through the store jail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsContent {
    /// The file path, relative to the store root.
    pub path: String,
    /// The file's UTF-8 text (binary files are rejected rather than returned here).
    pub content: String,
    /// The file size in bytes.
    pub size: u64,
    /// Last-modified time as Unix epoch seconds, when the platform reports it.
    #[serde(default)]
    pub modified: Option<u64>,
    /// Which content this is, for [`FsWrite::base_version`]; see [`FileContent::version`].
    #[serde(default)]
    pub version: Option<String>,
}

/// Request body for `POST /api/fs/git-base` — fetch a text file's contents at a git ref (default
/// `HEAD`) inside a git repository contained within the ADI store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsGitBaseRef {
    /// The file path, relative to the store root.
    pub path: String,
    /// Optional git revision (e.g. `"HEAD"`, `"HEAD~1"`, `"main"`, or a commit SHA). Defaults to `"HEAD"`.
    #[serde(default)]
    pub git_ref: Option<String>,
}

/// `POST /api/fs/git-base` — git baseline contents for diffing a single store file against git.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsGitBaseContent {
    /// The file path, relative to the store root.
    pub path: String,
    /// Whether the file lives inside a git repository within the ADI store.
    pub in_git: bool,
    /// Whether the file existed at `git_ref` (false for untracked / newly added files).
    pub tracked: bool,
    /// The git ref requested (e.g. `"HEAD"`).
    pub git_ref: String,
    /// Short commit hash that `git_ref` resolved to, when available.
    #[serde(default)]
    pub resolved_ref: Option<String>,
    /// UTF-8 file contents at `git_ref` (`Some("")` when untracked, `None` when not in git).
    #[serde(default)]
    pub content: Option<String>,
}

/// Request body for `POST /api/fs/git-log` — list recent git commits for a file in the store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsGitLogRef {
    /// The file path, relative to the store root.
    pub path: String,
    /// Maximum number of commits to return (default 30, capped at 100).
    #[serde(default)]
    pub limit: Option<u32>,
}

/// One commit summary returned by `POST /api/fs/git-log`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsGitCommit {
    /// Full 40-character commit SHA.
    pub sha: String,
    /// Abbreviated commit SHA.
    pub short_sha: String,
    /// First line of the commit message.
    pub subject: String,
    /// Committer ISO-8601 timestamp.
    pub date: String,
}

/// `POST /api/fs/git-log` — recent commits for a file (or its repo) so the UI can pick From/To refs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsGitLog {
    /// The file path, relative to the store root.
    pub path: String,
    /// Whether the file lives inside a git repository within the ADI store.
    pub in_git: bool,
    /// Current branch name, when on a branch (omitted in detached HEAD).
    #[serde(default)]
    pub branch: Option<String>,
    /// Commits ordered newest-first.
    #[serde(default)]
    pub commits: Vec<FsGitCommit>,
}

/// Request body for saving a file in the store — `POST /api/fs/write`. Writes are atomic and
/// create any missing parent directories within the store.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsWrite {
    /// The file path to write, relative to the store root.
    pub path: String,
    /// The new UTF-8 text contents.
    pub content: String,
    /// The `version` that the new contents were made from; see [`WriteFile::base_version`].
    #[serde(default)]
    pub base_version: Option<String>,
}

/// `POST /api/fs/create` — create one empty file or directory within the ADI store. Creates
/// never clobber; an existing path is a 409 rather than an overwrite.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsCreate {
    /// The path to create, relative to the store root.
    pub path: String,
    /// What to create: `"dir"` for a directory, anything else (`"file"`) for an empty file.
    pub kind: String,
}

/// `POST /api/fs/read-binary` — one binary file's raw bytes as base64, read through the store jail.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsBinaryContent {
    /// The file path, relative to the store root.
    pub path: String,
    /// Standard base64-encoded file bytes.
    pub base64: String,
    /// The file size in bytes.
    pub size: u64,
    /// Last-modified time as Unix epoch seconds, when the platform reports it.
    #[serde(default)]
    pub modified: Option<u64>,
    /// Which content this is, for [`FsWriteBinary::base_version`]; see [`FileContent::version`].
    #[serde(default)]
    pub version: Option<String>,
}

/// Request body for `POST /api/fs/write-binary` — atomically save base64-encoded binary bytes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsWriteBinary {
    /// The file path to write, relative to the store root.
    pub path: String,
    /// Standard base64-encoded file bytes.
    pub base64: String,
    /// The `version` that the new contents were made from; see [`WriteFile::base_version`].
    #[serde(default)]
    pub base_version: Option<String>,
}

/// Request body for `POST /api/fs/sqlite/tables` and `POST /api/fs/sqlite/schema`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsSqliteRef {
    /// The SQLite file path, relative to the store root.
    #[serde(default)]
    pub path: String,
    /// Optional table name filter (used by `/schema`).
    #[serde(default)]
    pub table: Option<String>,
}

/// `POST /api/fs/sqlite/tables` — tables/views of an arbitrary jailed SQLite file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsSqliteTables {
    /// The SQLite file path, relative to the store root.
    pub path: String,
    /// The file size in bytes.
    pub size: u64,
    /// Last-modified time as Unix epoch seconds, when the platform reports it.
    #[serde(default)]
    pub modified: Option<u64>,
    /// Tables and views with their columns and live row counts.
    pub tables: Vec<DbTableDto>,
}

/// `POST /api/fs/sqlite/schema` — DDL statements of an arbitrary jailed SQLite file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FsSqliteSchema {
    /// The SQLite file path, relative to the store root.
    pub path: String,
    /// Semicolon-separated `CREATE` statements.
    pub schema: String,
}

/// Request body for `POST /api/fs/sqlite/query` and `POST /api/fs/sqlite/exec`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct FsSqliteQuery {
    /// The SQLite file path, relative to the store root.
    #[serde(default)]
    pub path: String,
    /// The SQL statement (or batch, when `params` is empty on `/exec`).
    #[serde(default)]
    pub sql: String,
    /// Optional positional JSON-typed bind parameters (`?1`, `?2`, ...).
    #[serde(default)]
    pub params: Vec<serde_json::Value>,
}

// ---- project workspaces & hooks (script files under <project>/.adi/hooks + the
// ---- .adi/workspaces.toml registry) ---------------------------------------------------

/// One project hook file (`.adi/hooks/<name>`) decorated with its last-run status, which is
/// derived from the exit marker its runner appends to `.adi/hooks/logs/<name>.log`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectHookDto {
    /// The hook's name — its file name under `.adi/hooks/` (also its editable path in the
    /// project file browser).
    pub name: String,
    /// The script's size in bytes.
    pub size: u64,
    /// The script's mtime as Unix epoch seconds.
    #[serde(default)]
    pub modified: Option<u64>,
    /// The most recent run: `never` | `running` | `ok` | `failed`.
    pub status: String,
    /// The finished run's exit code (`0` for `ok`), or `None` while running / never ran.
    #[serde(default)]
    pub exit_code: Option<i32>,
    /// When the hook last ran, as Unix epoch seconds (the log's mtime).
    #[serde(default)]
    pub last_run_at: Option<u64>,
}

/// One registered workspace (a working copy the project owns) with its live status.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceDto {
    pub name: String,
    /// The workspace's absolute directory.
    pub path: String,
    /// How it came to be: `init` | `workspace` (hook-created) | `local` (linked as-is).
    pub kind: String,
    /// Live status: `local` | `creating` (hook run alive) | `ready` | `failed`.
    pub status: String,
    /// The creating hook run's pid (`None` for local links).
    #[serde(default)]
    pub pid: Option<u32>,
    /// The hook that created it (`None` for local links).
    #[serde(default)]
    pub hook: Option<String>,
    pub created_at: u64,
    /// Whether this is the primary workspace — the first hook-created one, which later
    /// `workspace`-hook runs use as their working directory.
    #[serde(default)]
    pub primary: bool,
}

/// `POST /api/projects/workspaces` — a project's workspaces and hooks in one snapshot. Every
/// mutation endpoint in this family returns a fresh one, so the client refreshes from one
/// round-trip. `next_hook` names the lifecycle hook the next hook-backed create would run
/// (`init` while none exists, `workspace` afterwards).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspacesState {
    pub id: String,
    pub workspaces: Vec<WorkspaceDto>,
    pub hooks: Vec<ProjectHookDto>,
    pub next_hook: String,
    #[serde(default)]
    pub has_init_hook: bool,
    #[serde(default)]
    pub has_workspace_hook: bool,
}

/// Request body naming a project — `POST /api/projects/workspaces`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspacesRef {
    pub id: String,
}

/// Request body for `POST /api/projects/workspaces/create`. Without `path` the workspace is
/// created at `<project>/workspaces/<name>`; with `local` the (absolute) path is linked
/// as-is and no hook runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewWorkspace {
    pub id: String,
    pub name: String,
    /// An absolute directory to use instead of the default location.
    #[serde(default)]
    pub path: Option<String>,
    /// Link an existing directory as-is — run no hook.
    #[serde(default)]
    pub local: bool,
}

/// Request body naming a workspace — `POST /api/projects/workspaces/remove`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceRef {
    pub id: String,
    pub name: String,
}

/// Request body naming a project hook — `POST /api/projects/hook/run` and `/hook/log`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectHookRef {
    pub id: String,
    pub name: String,
}

/// Request body for `POST /api/projects/hook/create` — materialize a hook file from a
/// template (`init` | `workspace` | `blank`, the default). Refused when the file exists;
/// edits go through the project file browser.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewProjectHook {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub template: Option<String>,
}

/// `POST /api/projects/workspaces/create` — a human-readable message (which hook ran, its
/// pid) plus the fresh state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceCreateResult {
    pub message: String,
    pub state: WorkspacesState,
}

/// `POST /api/projects/hook/run` — the manual-run outcome: the spawned pid plus fresh state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectHookRunResult {
    pub message: String,
    pub state: WorkspacesState,
}

/// Request body naming a workspace terminal — `POST /api/projects/workspaces/terminal/open`,
/// `/peek`, and `/kill`. `name` is the workspace name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceTermRef {
    pub id: String,
    pub name: String,
}

/// Request body for `POST /api/projects/workspaces/terminal/send` — type `text` literally
/// into the terminal, then press `key` (a key name). Either part may be empty.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceTermKeys {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub key: String,
}

/// A workspace terminal snapshot: whether its pty session is live and the visible pane text —
/// the workspace twin of `AgentPeek`, polled by the live view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceTerm {
    pub id: String,
    pub name: String,
    /// Whether the terminal's pty session is live; `output` is empty when it isn't.
    pub running: bool,
    /// The visible pane text (trailing whitespace trimmed).
    #[serde(default)]
    pub output: String,
    /// A pty session has no external attach command — it is viewed only in the control panel —
    /// so this is always empty. Kept for wire compatibility.
    #[serde(default)]
    pub attach: String,
}

/// `POST /api/projects/hook/log` — the tail of a hook's most recent run log. `ran` is false
/// (with an empty `output`) when the hook never ran.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProjectHookLog {
    pub id: String,
    pub name: String,
    pub ran: bool,
    #[serde(default)]
    pub output: String,
    /// The most recent run: `never` | `running` | `ok` | `failed`.
    pub status: String,
    #[serde(default)]
    pub exit_code: Option<i32>,
    #[serde(default)]
    pub ran_at: Option<u64>,
}

// ---- hive (every service across all projects + the global front-door) ----------------

/// One service in the aggregated Hive view: where it's declared, its config, and whether it's
/// currently up. Collected from each project's `.adi/hive.yaml` and the global front-door hive.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HiveService {
    /// The project id this service belongs to, or `None` when it comes from the global
    /// `~/.adi/mono/hive/hive.yaml` or from a dashboard (see `dashboard`).
    #[serde(default)]
    pub project: Option<String>,
    /// The dashboard id this service belongs to, for services supervised out of
    /// `~/.adi/mono/dashboards/<id>/.adi/hive.yaml`. Mutually exclusive with `project`; both
    /// `None` means the front-door hive.
    #[serde(default)]
    pub dashboard: Option<String>,
    pub name: String,
    #[serde(default)]
    pub host: Option<String>,
    pub ports: Vec<ServicePort>,
    #[serde(default)]
    pub run: Option<String>,
    #[serde(default)]
    pub restart: Option<String>,
    /// Start policy: `on-demand` — started by a visit to its host and stopped again once nobody has
    /// visited for its idle window, which is what a service with a host means by saying nothing —
    /// or `always`. Already settled by the server, never the file's blank.
    #[serde(default)]
    pub start: Option<String>,
    /// On-demand only: the idle window before the stop (`idle_stop`), as written in the config.
    #[serde(default)]
    pub idle_stop: Option<String>,
    /// The port `running` was decided on (the `http` port, else the sole declared port).
    #[serde(default)]
    pub primary_port: Option<u16>,
    /// Whether `primary_port` is currently listening on the machine.
    pub running: bool,
    /// Running / starting / idle-stopped / stopped — see [`ServiceState`]. `#[serde(default)]` so a
    /// payload from a server that predates the field still deserializes.
    #[serde(default)]
    pub state: ServiceState,
    /// CPU and memory of the process tree behind `primary_port`; `None` while the service is
    /// down or when the host could not sample it.
    #[serde(default)]
    pub usage: Option<ProcessUsage>,
}

/// `GET /api/hive` — every Hive service across all projects plus the global front-door hive,
/// each with a live running/stopped flag and, when it is up, what it costs.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HiveState {
    pub services: Vec<HiveService>,
    /// Whether this machine's front door is a real thing right now — the same two questions
    /// `adi-mono status` and the installers already answer, so the settings page can say the
    /// same thing they do instead of a fourth wording that can drift from it.
    #[serde(default)]
    pub front_door: FrontDoorStatus,
}

/// Why the front-door group of `GET /api/hive` cannot be created, started, or stopped from this
/// panel — shown as the group's read-only reason on the page, and returned by any write endpoint
/// a request aims at it anyway, so the sentence a person reads and the one an API client gets
/// back never drift apart into two different explanations of the same rule.
pub const FRONT_DOOR_READ_ONLY_REASON: &str = "this is generated from your DNS/front-door \
    config and rewritten automatically \u{2014} edit it with `adi-mono dns \u{2026}`, not here";

/// The front door's live install/answering state, as the Hive settings page's empty state and
/// status line read it — see [`HiveState::front_door`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct FrontDoorStatus {
    /// `.adi` names resolve on this machine (the DNS route is installed).
    pub routed: bool,
    /// Something is actually answering on the front door's bind address. Can be true with
    /// `routed` false (reachable by IP but no local name for it) or false with `routed` true (the
    /// route is installed but the daemon behind it is not running).
    pub answering: bool,
}

/// One dashboard under `~/.adi/mono/dashboards/<id>/` — a bun-served frontend + backend pair
/// whose UI is authored as loose `.ts` files by agents.
///
/// **One dashboard is one origin**: both services declare the same
/// `proxy.host`, the frontend owning `/` and the backend `/api`. So [`host`](Self::host) — not a
/// port — is the dashboard's address. The loopback ports remain on the wire because they are what
/// says whether each half is actually *up*, but reaching a dashboard past its front door is what
/// breaks its `/api` calls.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Dashboard {
    /// The directory name, which is also how its hive services are keyed (`<id>/frontend`).
    pub id: String,
    /// The absolute path of that directory. Stated by the server rather than rebuilt client-side
    /// from the id, so anything that has to *point* at a dashboard — the agent embed launching its
    /// chat in it — uses the store's real layout instead of a hardcoded copy of it.
    #[serde(default)]
    pub dir: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The project this dashboard is filed under (its id), or `None` for an unfiled dashboard.
    /// Purely organizational — a dashboard still runs on its own port regardless.
    #[serde(default)]
    pub project: Option<String>,
    /// The hostname both of its services declare (`nosh.adi`) — the dashboard's whole address, and
    /// the only one under which its page's relative `/api` calls route.
    ///
    /// `None` when the dashboard's hive file declares no `proxy.host`, does not parse, or is
    /// missing: it is then running, but has no routable name, and only its loopback ports can
    /// reach it. Optional rather than a blank string so "no name yet" cannot be mistaken for one,
    /// and `#[serde(default)]` so a payload from a server that predates this field still
    /// deserializes — the wasm client and adi-app are versioned apart.
    #[serde(default)]
    pub host: Option<String>,
    /// Ports leased from the ports manager; `None` until the supervisor has allocated them.
    #[serde(default)]
    pub frontend_port: Option<u16>,
    #[serde(default)]
    pub backend_port: Option<u16>,
    pub frontend_running: bool,
    pub backend_running: bool,
    /// Agent-authored UI panels (`frontend/modules/*.ts`), by module id.
    pub modules: Vec<String>,
    /// Agent-authored endpoints (`backend/routes/*.ts`), by route id.
    pub routes: Vec<String>,
    /// When the dashboard was archived (Unix seconds), or `None` while it is live. Archiving
    /// takes both bun services out of the supervisor's import glob (so they stop) and hides the
    /// row behind the Archived disclosure — without deleting any of the dashboard's files.
    #[serde(default)]
    pub archived_at: Option<u64>,
    /// The node this dashboard was **moved** to (its petname here), set by
    /// `POST /api/dashboards/transfer` in `move` mode. Purely a label on the local remains: the
    /// row is archived, so nothing runs here any more, and this says where it went instead of
    /// leaving an operator to guess why a dashboard they were using stopped.
    ///
    /// `None` after a `copy` — both machines run it then, and neither is the one that moved.
    #[serde(default)]
    pub moved_to: Option<String>,
    /// Installed from a marketplace and **never started**.
    ///
    /// Such a dashboard carries `archived_at` like any archived one — that is how it arrives
    /// inert, with its hive file out of the supervisor's glob — but nobody put it away: it has
    /// simply not been run yet. The two need telling apart, because filing a fresh install under
    /// an Archived disclosure is how pressing Install comes to look like nothing happened. The
    /// row belongs in the main list, saying it is not started, offering to start it.
    #[serde(default)]
    pub never_started: bool,
    /// Its picture: a Lucide icon name from its `config.toml` (`icon = "receipt"`), or `None`
    /// when it names none. The client draws it only if the name is in its own icon set.
    #[serde(default)]
    pub icon: Option<String>,
    /// URL of a real image icon for this dashboard (`/api/dashboards/<id>/icon?v=<hash>`,
    /// `https://…`, or `data:image/…`), when an image file or URL is present.
    #[serde(default)]
    pub icon_url: Option<String>,
    /// The template id it was created from — `None` means either the original dependency-free
    /// scaffold or a dashboard created before templates existed. Just the id: `config.toml`'s
    /// `[created_from]` also keeps the exact command, which this DTO does not carry. Purely
    /// informational, same as in `config.toml`: nothing reads this to decide how the dashboard
    /// behaves. `#[serde(default)]` so a payload from a server that predates it still
    /// deserializes.
    #[serde(default)]
    pub created_from: Option<String>,
}

impl Dashboard {
    /// Whether the dashboard is archived (soft-removed from supervision).
    #[must_use]
    pub fn is_archived(&self) -> bool {
        self.archived_at.is_some()
    }

    /// Whether this row belongs behind the Archived disclosure: archived, and not merely an
    /// install nobody has started yet ([`never_started`](Self::never_started)).
    #[must_use]
    pub fn is_put_away(&self) -> bool {
        self.is_archived() && !self.never_started
    }
}

/// `POST /api/dashboards/create` — scaffold a new dashboard. The id is generated, so a name is
/// all a new dashboard needs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewDashboard {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The project to file the new dashboard under (its id), or `None` to leave it unfiled.
    #[serde(default)]
    pub project: Option<String>,
    /// Which template to create from — an id naming a folder under
    /// `~/.adi/mono/templates/`. Absent or empty means `"plain"` (the dependency-free scaffold),
    /// so every caller written before templates existed goes on getting the same dashboard it
    /// always did. An unrecognised value is a 400 naming the templates this machine actually has
    /// — see `GET /api/dashboards/templates`.
    #[serde(default)]
    pub template: Option<String>,
}

/// `GET /api/dashboards` — every dashboard, each with live port and running state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DashboardsState {
    pub dashboards: Vec<Dashboard>,
}

/// `POST /api/dashboards/create`'s response: the dashboard just created, plus the command that
/// created it and what it printed — so a create that visibly worked can still be audited, and a
/// template author can tell a quiet success from one that printed something worth reading.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DashboardCreated {
    pub dashboard: Dashboard,
    pub command: String,
    pub stdout: String,
    pub stderr: String,
}

/// `GET /api/dashboards/templates` — every template under `~/.adi/mono/templates/`, with whether
/// this machine has what its `command` needs. The create form offers these, greying out a
/// template whose `missing_requires` is not empty.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DashboardTemplate {
    pub id: String,
    pub label: String,
    /// Every `requires` CLI this template names that is not on this machine's `PATH`, in the
    /// order the template names them. Empty means every requirement is met.
    pub missing_requires: Vec<String>,
}

/// `GET /api/dashboards/templates`'s response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DashboardTemplatesState {
    pub templates: Vec<DashboardTemplate>,
}

/// Request body naming a dashboard — `POST /api/dashboards/archive` and `/unarchive`. Both
/// return a fresh [`DashboardsState`], so the client refreshes the listing in one round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DashboardRef {
    pub id: String,
}

/// Request body filing a dashboard under a project — `POST /api/dashboards/project`. An empty /
/// absent `project` unfiles it. Returns a fresh [`DashboardsState`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetDashboardProject {
    pub id: String,
    #[serde(default)]
    pub project: Option<String>,
}

// MARK: moving a dashboard to another machine

// The bundle a dashboard travels as lives in `adi-dashboards` beside the rules that confine it;
// re-exported here so the wire contract stays one import away for both halves of the panel.
pub use adi_dashboards::{BundleFile, DashboardBundle};

/// What a transfer does with the copy it leaves behind — `POST /api/dashboards/transfer`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferMode {
    /// Both machines run it afterwards; nothing here changes.
    Copy,
    /// The local dashboard is archived once the node confirms it has the files, so only one copy
    /// is live. Reversible — Restore brings it back — unless
    /// [`delete_local`](TransferDashboard::delete_local) was also asked for.
    Move,
}

/// `POST /api/dashboards/transfer` — send a dashboard to a paired node and, in
/// [`TransferMode::Move`], stand the local copy down.
///
/// The credential is the node's own Basic-auth pair. It is supplied per
/// transfer and **stored nowhere**: this machine holds only a verifier for the node's password,
/// never the password, and a transfer is not a reason to start keeping one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TransferDashboard {
    pub id: String,
    /// The destination node's petname, as this machine files it.
    pub node: String,
    pub mode: TransferMode,
    /// With [`TransferMode::Move`], also delete the local directory once the node has confirmed
    /// the import. Ignored for a copy.
    #[serde(default)]
    pub delete_local: bool,
    /// The Basic-auth user. Defaults to the one pairing mints (`adi`) when absent.
    #[serde(default)]
    pub username: Option<String>,
    pub password: String,
}

/// What a completed transfer reports back.
///
/// It carries the *whole* local listing as well as the remote row, so the page updates in one
/// round-trip exactly like every other dashboards mutation — a move changes what is archived here,
/// and re-fetching to discover that would leave the row stale in between.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DashboardTransferred {
    /// The node it landed on, by petname.
    pub node: String,
    /// The dashboard as the node now reports it — its id, its host *there*, its ports once the
    /// node's supervisor has leased them.
    pub dashboard: Dashboard,
    /// Where to open it from here: `http://<service>.<node>.n.adi/`, or `None` when the node gave
    /// the copy no routable name.
    #[serde(default)]
    pub url: Option<String>,
    /// Whether the node was also asked to let this machine reach the new dashboard
    /// (`http:<service>`), and said yes. `false` means the transfer worked but the link above will
    /// answer *not authorized* until somebody grants it on the node.
    #[serde(default)]
    pub granted: bool,
    /// The local listing after the transfer — archived here after a move, unchanged after a copy.
    pub dashboards: DashboardsState,
}

// MARK: the apps marketplace

/// `GET /api/marketplace` — the configured sources and the cached entries, read from the store
/// with no network: a listing answers offline, and says per source when it was last synced and
/// whether what it shows is a stale copy standing in for a failed fetch.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceState {
    pub sources: Vec<MarketplaceSource>,
    pub apps: Vec<MarketplaceApp>,
}

/// One configured marketplace as the panel sees it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceSource {
    /// The local name the source was added under (`adi-mono marketplace add`).
    pub name: String,
    /// Where its manifest is fetched from.
    pub url: String,
    /// Unix seconds of the last successful sync, or `None` if it never succeeded.
    #[serde(default)]
    pub synced_at: Option<u64>,
    /// Why the sync after the one above failed, when it did — the sentence that says the listing
    /// is stale rather than fresh.
    #[serde(default)]
    pub error: Option<String>,
}

/// One cached entry: the listing text the manifest published, the repository and commit it
/// installs from, and every copy of it on this machine. No counts ride on this DTO or anywhere on
/// the page — under the standing decision an install does not count toward anything, and a number
/// is not the story the page should tell.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceApp {
    /// The source's local name — the first half of `<marketplace>/<slug>`.
    pub marketplace: String,
    /// The entry's published slug — the second half, and how an install is addressed. **Not** the
    /// directory it lands as: that is minted from the name the operator chooses.
    pub slug: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The one-line form of the description the listing card shows in its place, when the
    /// publisher wrote one. Absent is ordinary: the card shows the description clipped to a line.
    #[serde(default)]
    pub summary: Option<String>,
    /// The entry's mark, as its publisher hosts it: an `https://` URL, or a `data:image/…` URI
    /// carried in the manifest itself. Display only — nothing is decided by it, and an entry
    /// without one is ordinary.
    #[serde(default)]
    pub icon: Option<String>,
    /// What the entry says it is about, in the publisher's own words. Trimmed and deduped by the
    /// store, in the order it published them.
    #[serde(default)]
    pub keywords: Vec<String>,
    /// The long form, in Markdown — what the app's own page reads. Absent when the publisher
    /// wrote none, which is what the one-line description is for.
    #[serde(default)]
    pub readme: Option<String>,
    /// Pictures and clips of the app in use, in published order.
    #[serde(default)]
    pub gallery: Vec<MarketplaceMedia>,
    /// As published. Shown, never enforced — the commit is the identity of what installs.
    #[serde(default)]
    pub version: Option<String>,
    /// The repository an install clones.
    pub repo: String,
    /// The commit the manifest pins right now: a full 40-hex object name.
    pub commit: String,
    /// The branch that commit sits on, when the entry names one.
    #[serde(default)]
    pub branch: Option<String>,
    /// Whether this bundle's own `project/config.toml` declares it only installs into a project
    /// (`adi_marketplace::bundle::requires_project`) — best-effort, read off whatever clone
    /// already sits on disk, so a bundle nothing has ever been tried against answers `false`
    /// until the first attempt. The install dialog reads this to decide whether "Globally" is a
    /// destination worth offering at all.
    #[serde(default)]
    pub require_project: bool,
    /// Every copy of this app installed here. Empty is "not installed"; more than one is
    /// ordinary, since each copy is named by whoever installed it.
    #[serde(default)]
    pub installs: Vec<MarketplaceInstall>,
    /// What the manifest's own preview publishes for this bundle — advisory, not authoritative
    ///. Empty for an old-shape entry, or one that
    /// publishes no preview yet; the app-only case v1 shipped looks exactly like that.
    #[serde(default)]
    pub elements: Vec<MarketplaceElementPreview>,
    /// A general bundle's own install status — installed as a fraction of what [`Self::elements`]
    /// declares, which elements landed under what ids, whether it stands behind the manifest's
    /// current pin, and which secret names its installed elements still lack. `None` for the
    /// legacy single-dashboard shape (told through [`Self::installs`] instead, unchanged from v1)
    /// or for one nothing has been installed from yet.
    #[serde(default)]
    pub bundle: Option<MarketplaceBundleStatus>,
    /// Primary Store category slug (e.g. `"news"`, `"finance"`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    /// Additional Store category slugs.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub categories: Vec<String>,
    /// Short noun phrase describing what the bundle is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tagline: Option<String>,
    /// Bullet points of what the bundle does.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub features: Vec<String>,
    /// How the bundle is used once running, in Markdown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<String>,
    /// What the bundle needs beyond ADI itself.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub requirements: Vec<String>,
    /// Publisher-supplied FAQ entries.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub faq: Vec<MarketplaceQuestion>,
    /// Software licence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub license: Option<String>,
    /// Publisher identity.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub publisher: Option<MarketplacePublisher>,
    /// Publication date of the listed version (`YYYY-MM-DD`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub released: Option<String>,
    /// Release history, newest first.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub changelog: Vec<MarketplaceRelease>,
}

/// One publisher FAQ entry on a marketplace listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceQuestion {
    pub q: String,
    pub a: String,
}

/// One release entry in a marketplace listing's changelog.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceRelease {
    pub version: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub date: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub notes: Vec<String>,
}

/// Publisher identity on a marketplace listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplacePublisher {
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
}

/// One element the manifest's preview names, before anything is cloned.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceElementPreview {
    /// One of `agent` | `tool` | `dashboard` | `llm` | `embedding` | `service` | `trigger` |
    /// `project`.
    pub kind: String,
    /// The published name — the third address coordinate, `<marketplace>/<slug>/<kind>/<name>`.
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// A general bundle's status for the listing ("What 'installed'
/// means for a partially-installed bundle").
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceBundleStatus {
    /// How many elements the manifest's own preview lists — `0` when it publishes none.
    pub declared: usize,
    /// Everything this bundle offers, installed or not — the catalogue the item's page draws its
    /// "What's included" list from. Never carries an id: what something landed as is a fact about
    /// one install, and a bundle may have several.
    pub elements: Vec<MarketplaceBundleElement>,
    /// Every install of this bundle on this machine: the global one first, then one per project.
    /// More than one is ordinary — a bundle installed into two projects is two copies, each with
    /// its own pin and its own update.
    #[serde(default)]
    pub installs: Vec<MarketplaceBundleInstall>,
}

/// One install of one bundle: where it is filed, where it stands, and what it landed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceBundleInstall {
    /// The project everything here is filed under, or `None` for the machine's global scope.
    #[serde(default)]
    pub project: Option<String>,
    /// That project's display name, when it has one — the panel says the name and addresses the
    /// id, the way every other project row on the machine does.
    #[serde(default)]
    pub project_name: Option<String>,
    /// The commit this install's own clone stands at.
    pub commit: String,
    /// Whether this install stands behind the manifest's current pin. Per install: one project's
    /// copy may be behind while another's is current.
    pub outdated: bool,
    /// Every secret name an element of this install declares and this machine does not have set,
    /// computed live rather than frozen at install time.
    #[serde(default)]
    pub missing_secrets: Vec<String>,
    /// Every element this install landed, each with the id it landed as.
    pub elements: Vec<MarketplaceBundleElement>,
}

/// One element of a general bundle, whether or not it is installed here.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceBundleElement {
    /// One of the eight repository directory names (`agents`, `tools`, `dashboards`, `llm`,
    /// `embeddings`, `services`, `triggers`, `project`) — the address spelling
    /// (`crate::Kind::dir`), since this is what a row's Install/Uninstall/Start action addresses
    /// it by.
    pub kind: String,
    /// The published name — the third address coordinate.
    pub name: String,
    /// The one line the manifest's preview publishes for it, if it publishes one at all.
    #[serde(default)]
    pub description: Option<String>,
    /// The id it landed as, or `None` when it is declared but not installed here.
    #[serde(default)]
    pub id: Option<String>,
    /// For a service row inside an install: `true` when it is running (its block is live in a
    /// hive), `false` when it is still parked and has never been started. `None` for a non-service
    /// row, and for every catalogue row — "is it running" is a fact about one install.
    #[serde(default)]
    pub started: Option<bool>,
}

/// One picture or clip in an app's gallery. The kind is resolved by the store — off the entry's
/// own `kind`, else off the URL — so the page draws what it is told rather than guessing again.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceMedia {
    /// An `https://` URL, or a `data:image/…` / `data:video/…` URI carried in the manifest.
    pub url: String,
    pub kind: MarketplaceMediaKind,
    /// One line under it, in the publisher's words.
    #[serde(default)]
    pub caption: Option<String>,
    /// The still a clip shows before it is played.
    #[serde(default)]
    pub poster: Option<String>,
    /// Accessible description of what the picture shows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alt: Option<String>,
}

/// Whether a gallery entry is drawn as a picture or given a player.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum MarketplaceMediaKind {
    Image,
    Video,
}

/// One installed copy of a marketplace app — a dashboard like any other, with the pin it stands
/// at and whether the manifest has moved past it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceInstall {
    /// The dashboard id — the directory, and what start and update address.
    pub id: String,
    /// The name the operator gave this copy.
    pub name: String,
    /// The commit this copy stands at.
    pub commit: String,
    /// Whether something is running it — the hive file is in the supervisor's glob.
    pub started: bool,
    /// The hostname it answers on, or will once started.
    #[serde(default)]
    pub host: Option<String>,
    /// Whether the manifest now pins a different commit than this copy stands at.
    pub outdated: bool,
    /// The project this copy is filed under, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The display name of [`Self::project`], if known.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_name: Option<String>,
}

/// `POST /api/marketplace/install` — which entry, what to call the copy, and whether to start it.
///
/// `element`, when given, installs one `<kind>/<name>` of the bundle alone (`project` for the
/// scaffold, no name) rather than the whole thing — `name`/`start` still apply, and still mean
/// something only for the legacy single-dashboard shape: an
/// element of a general bundle always lands under its own published name.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallMarketplaceApp {
    pub marketplace: String,
    pub slug: String,
    #[serde(default)]
    pub element: Option<String>,
    /// File everything under this project, by id — the recommended destination, and the only way
    /// to hold the same bundle twice. Absent, and with
    /// no `new_project` either, installs globally.
    #[serde(default)]
    pub project: Option<String>,
    /// Register a project under this name and install into it. The panel's own default, because
    /// the destination most installs want does not exist yet when the operator presses Install.
    #[serde(default)]
    pub new_project: Option<String>,

    /// What the copy is called here. Empty takes the entry's own name; it is renameable
    /// afterwards like any dashboard's, and the id and hostname are minted from it.
    #[serde(default)]
    pub name: String,
    /// Whether to start it as part of the install. On by default: installing something is asking
    /// for it, so a general bundle's hive services are copied live and a legacy app's servers come
    /// up in the same act. Set it `false` to land everything inert and start it later with
    /// `marketplace start`. Starting an app does run its code — somebody else's TypeScript — here.
    #[serde(default = "default_start_true")]
    pub start: bool,
}

/// `POST /api/marketplace/uninstall` — remove one installed element of a bundle by its own kind's
/// ordinary path ("Uninstall"). There is no whole-bundle uninstall
/// verb, the same as v1 has none for an app — a legacy dashboard install still goes through the
/// Dashboards page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UninstallMarketplaceElement {
    pub marketplace: String,
    pub slug: String,
    /// `<kind>/<name>`, or `project` for the scaffold.
    pub element: String,
    /// Which install this is about — the project it is filed under, or absent for the global one.
    /// Two installs of one bundle are two copies, and every verb has to say which.
    #[serde(default)]
    pub project: Option<String>,
}

/// `POST /api/marketplace/start` — the installed copy to start, by dashboard id.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartMarketplaceApp {
    pub id: String,
}

/// `POST /api/marketplace/start-service` — copy a parked hive service element's block into the
/// live hive.yaml it belongs in, so the supervisor's own periodic re-read picks it up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartMarketplaceService {
    pub marketplace: String,
    pub slug: String,
    /// The service's published name — the third address coordinate.
    pub name: String,
    /// Which install this is about — the project it is filed under, or absent for the global one.
    /// Two installs of one bundle are two copies, and every verb has to say which.
    #[serde(default)]
    pub project: Option<String>,
}

/// `POST /api/marketplace/update` — move an installed copy onto the commit its marketplace now
/// pins. `force` resets onto the pin, throwing away uncommitted work and local commits; without
/// it an update that cannot fast-forward is refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateMarketplaceApp {
    pub id: String,
    #[serde(default)]
    pub force: bool,
}

/// `POST /api/marketplace/bundle/update` — fast-forward a general bundle's own internal clone onto
/// its manifest's current pin, and re-apply every ledgered element, per element rather than
/// all-or-nothing ("Update"). `force` lists the `<kind>/<name>`
/// pairs to overwrite past their own local edit; every other ledgered element fast-forwards, or is
/// left alone and reported.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UpdateMarketplaceBundle {
    pub marketplace: String,
    pub slug: String,
    #[serde(default)]
    pub force: Vec<String>,
    /// Which install this is about — the project it is filed under, or absent for the global one.
    /// Two installs of one bundle are two copies, and every verb has to say which.
    #[serde(default)]
    pub project: Option<String>,
}

/// `POST /api/marketplace/sources/add` — register a new marketplace manifest source and
/// optionally sync it right away so its catalog is immediately browsable.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddMarketplaceSource {
    pub name: String,
    pub url: String,
    #[serde(default)]
    pub sync: bool,
}

/// What a marketplace mutation answers with: the fresh state, and the one line that says what
/// happened — the line the CLI prints, so both doors say the same thing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarketplaceDone {
    pub state: MarketplaceState,
    pub message: String,
}

// MARK: viewing a fleet's dashboards

/// `GET /api/fleet/dashboards` — what every paired node is running, asked node by node.
///
/// One entry per paired node, in the same petname order `/api/fleet` uses, whether or not that
/// node could be reached: a node that is locked, down or refusing is a state to show, not a row
/// to drop. A machine paired with nobody answers an empty list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetDashboards {
    pub nodes: Vec<NodeDashboards>,
}

/// One node's dashboards as this machine may see them — or why it cannot see them.
///
/// The three states are mutually exclusive and each wants a different thing from the operator:
/// `locked` needs the node's password, `error` needs whatever it says, and neither set means the
/// list is real.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeDashboards {
    /// The node's petname, as this machine files it.
    pub node: String,
    /// No credential is stored here for this node, so it was never asked. The password is the
    /// human-scoped half of a node's access control and is enforced *on the node*; without it
    /// there is nothing to ask with.
    pub locked: bool,
    /// Why the node could not be listed — already phrased for an operator. `None` when it was.
    #[serde(default)]
    pub error: Option<String>,
    /// What the node calls *this* machine in its own registry, matched by key (§2). `None` when
    /// its fleet page could not be read, which is also why a grant would fail.
    #[serde(default)]
    pub me: Option<String>,
    /// Its live dashboards, in the order the node's own panel listed them.
    pub dashboards: Vec<NodeDashboard>,
}

impl NodeDashboards {
    /// This node's own control panel — the same `app.<petname>.n.adi` the fleet table links to,
    /// reached from this listing instead of that one. Offered whatever the row's state is: `http:app`
    /// is the one grant pairing always hands out (§8), and it is the address to reach when the rail
    /// is locked, since the browser can ask for the password this machine does not hold.
    #[must_use]
    pub fn app_host(&self) -> String {
        node_app_host(&self.node)
    }
}

/// `app.<petname>.n.adi` — one node's control panel host (§1). The `n.adi` suffix is reserved for
/// remote nodes, so this can never collide with a local `<service>.adi`.
#[must_use]
pub fn node_app_host(petname: &str) -> String {
    format!("app.{petname}.n.adi")
}

/// One dashboard running on a node.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeDashboard {
    /// The dashboard's id on the node — stable, and what its panel keys it by.
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    /// The service name to open, from the single host the dashboard declares (§4) with its local
    /// zone taken off: `nosh.adi` → `nosh`, `app.nosh.adi` → `app.nosh`. `None` when it declares
    /// none, or declares one outside that zone, so there is nothing the mesh could route to.
    #[serde(default)]
    pub service: Option<String>,
    /// Whether the node's supervisor has the page's own server up. A dashboard that is down is
    /// still listed — the failure is then the node's to fix, not a row that vanished.
    pub running: bool,
    /// Whether this machine's grants *on the node* already cover it. `false` means opening it has
    /// to ask for `http:<service>` first (`POST /api/fleet/dashboards/allow`), because pairing
    /// hands out only `http:app` (§8).
    pub allowed: bool,
    /// Where to open it from here: `http://<service>.<node>.n.adi/`. Present whenever there is a
    /// name to route to, even while [`allowed`](Self::allowed) is false — the page decides whether
    /// to offer it as a link or as an ask.
    #[serde(default)]
    pub url: Option<String>,
    /// Its picture, as the node lists it — see [`Dashboard::icon`]. `None` from a node whose
    /// panel predates the field.
    #[serde(default)]
    pub icon: Option<String>,
    /// URL of a real image icon for this remote dashboard (rewritten through `/api/node/<node>/…`
    /// when served by the remote node).
    #[serde(default)]
    pub icon_url: Option<String>,
    /// Local `.adi` host declared by the remote dashboard (e.g. `nosh.adi`), used for App Center
    /// context correlation.
    #[serde(default)]
    pub host: Option<String>,
    /// Project id this remote dashboard belongs to, when assigned.
    #[serde(default)]
    pub project: Option<String>,
}

/// `POST /api/fleet/dashboards/unlock` — hand this machine a node's password so it can ask that
/// node what it runs.
///
/// Unlike a transfer (which asks per transfer and keeps nothing), this one is **stored**: it goes
/// into the encrypted secrets store, because a rail that re-prompted on every refresh would not be
/// a rail. It is the same bargain `apps/ios` makes with the Keychain.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct UnlockNode {
    pub node: String,
    /// The Basic-auth user. Defaults to the one pairing mints (`adi`) when absent.
    #[serde(default)]
    pub username: Option<String>,
    pub password: String,
}

// MARK: driving a node through this panel

/// `GET /api/fleet/nodes` — which paired nodes this machine can *ask* things of.
///
/// The cheap half of [`FleetDashboards`], and the reason it exists separately: that one is a fan-out
/// of one authenticated mesh call per node, which is right for a rail a person opened and wrong for
/// a control that only has to know what to put in a menu. This reads the local registry and the
/// local credential store and leaves the machine not at all, so it is watchable at the same rate as
/// any other list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetNodes {
    pub nodes: Vec<FleetNodeAccess>,
}

/// One paired node, and whether this machine holds the password to drive it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetNodeAccess {
    /// The node's petname, as this machine files it.
    pub node: String,
    /// No credential is stored here, so nothing on this machine can ask that node anything. The
    /// fix is `POST /api/fleet/dashboards/unlock`, not anything on the node.
    pub locked: bool,
}

/// `GET /api/fleet/reach` — whether this machine can reach each paired node right now.
///
/// The outbound half of a node's state. [`FleetNode::active`] is the inbound half — the node made a
/// request *into* this machine lately — and says nothing about whether a call *out* to it would
/// connect: a node that has never opened this machine's panel is still reachable, and one that
/// opened it a minute ago may since have gone to sleep. One mesh dial per node, so this is polled
/// and never watched.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FleetReach {
    pub nodes: Vec<NodeReach>,
}

/// One paired node, and what dialling it just now found.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeReach {
    /// The node's petname, as this machine files it.
    pub node: String,
    pub reach: Reach,
}

/// What a dial to a node found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reach {
    /// The node's control panel answered — whatever it answered, a `401` included: an answer is
    /// the node, up and connected.
    Reachable,
    /// The node was reached and refused: it has not granted this machine its panel, or the panel
    /// there is not running. Connected, but nothing to read.
    Refused,
    /// No answer — asleep, offline, or on no relay this machine can find.
    Unreachable,
    /// This machine's own mesh gateway is not listening, so no node could be dialled at all.
    MeshOff,
}

/// `POST /api/fleet/dashboards/allow` — ask a node to let this machine reach one of its services.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NodeServiceRef {
    pub node: String,
    /// The service to be granted `http:<service>` on — a dashboard's own host minus the local
    /// zone, which is one label (`nosh`) or several (`app.nosh`).
    pub service: String,
}

// MARK: secrets — encrypted global / per-project key-values (~/.adi/mono/secrets)

/// One secret's **metadata** — `GET /api/secrets` returns a list of these across every scope.
/// It never carries the value: the plaintext is only ever returned by an explicit reveal
/// (`POST /api/secrets/reveal` → [`RevealedSecret`]), so listing can't leak it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretDto {
    /// The project this secret is scoped to, or `None` for a global secret.
    #[serde(default)]
    pub project: Option<String>,
    /// The secret's key name (also the env-var name it injects into runs as).
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
    /// Present when the value came from an OAuth flow — provider, lifetime, and whether a refresh
    /// token is held. **Never a token.** `None` for a plain text secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth: Option<OAuthInfoDto>,
}

/// The non-secret OAuth provenance of a secret, for display: provider, token lifetime, and
/// whether a refresh token is held. Never carries a token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthInfoDto {
    pub provider: String,
    pub obtained_at: u64,
    #[serde(default)]
    pub expires_at: Option<u64>,
    #[serde(default)]
    pub scope: Option<String>,
    pub has_refresh: bool,
}

/// Request body storing a secret obtained from an OAuth flow — `POST /api/secrets/set-oauth`.
/// The browser posts the tokens it received in the redirect fragment; the server encrypts the
/// access token as the value, encrypts the refresh token separately, and records the metadata.
/// `expires_in` is the provider's seconds-to-expiry; the server stamps the absolute `expires_at`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetOAuthSecret {
    #[serde(default)]
    pub project: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub provider: String,
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub expires_in: Option<u64>,
    #[serde(default)]
    pub scope: Option<String>,
}

/// `GET /api/secrets` — every secret across all scopes (metadata only). Each mutation endpoint
/// returns a fresh one of these, so the client refreshes from one round-trip.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretsState {
    pub secrets: Vec<SecretDto>,
}

/// Request body setting a secret — `POST /api/secrets/set`. `project` omitted/blank = global.
/// The plaintext `value` travels here (client → server on localhost) to be encrypted at rest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetSecret {
    #[serde(default)]
    pub project: Option<String>,
    pub name: String,
    pub value: String,
    #[serde(default)]
    pub description: Option<String>,
}

/// Request body naming a secret in a scope — `POST /api/secrets/remove` and `/reveal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretRef {
    #[serde(default)]
    pub project: Option<String>,
    pub name: String,
}

/// `POST /api/secrets/reveal` response — the one place a decrypted value crosses the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RevealedSecret {
    #[serde(default)]
    pub project: Option<String>,
    pub name: String,
    pub value: String,
}

// MARK: OAuth via the callback relay (ADI-MONO-248) — a dashboard's own "Connect" button talks
// to these three, never to `adi-secrets` directly: a flow runs in the background on this node
// after `start` returns, so a dashboard is meant to poll `status` rather than hold the
// connection open.

/// `POST /api/oauth/callback-url` — register (idempotently) this node's stable callback URL for
/// `(provider, project, name)` without starting a sign-in, so a human can paste it into the
/// provider's own developer portal before they even have a client id to put in `adi-secrets`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthCallbackUrlRequest {
    pub name: String,
    pub provider: String,
    #[serde(default)]
    pub project: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OAuthCallbackUrlResponse {
    pub callback_url: String,
}

/// `POST /api/oauth/start` — begin a sign-in. The client id/secret for `provider` must already
/// be in `adi-secrets` (`<PROVIDER>_CLIENT_ID`/`_CLIENT_SECRET`, same scope as `project`/global
/// fallback); `scope` overrides the provider's own default scopes, required when it has none
/// (Slack).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartOAuthFlow {
    pub name: String,
    pub provider: String,
    #[serde(default)]
    pub project: Option<String>,
    #[serde(default)]
    pub scope: Option<Vec<String>>,
    #[serde(default)]
    pub description: Option<String>,
}

/// What `POST /api/oauth/start` answers with — `authorize_url` is where to send the browser
/// (a new tab, a popup — the dashboard's own choice); `flow_id` is what `GET /api/oauth/status`
/// polls.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartedOAuthFlow {
    pub flow_id: String,
    pub authorize_url: String,
    pub callback_url: String,
}

/// `GET /api/oauth/status?flow=<id>` — a dashboard polls this until `status` is `done` or
/// `error`. `pending`/`exchanging` both mean "keep polling"; there is deliberately no
/// distinction a caller needs to act on between them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum OAuthFlowStatusDto {
    Pending,
    Exchanging,
    Done {
        name: String,
    },
    Error {
        message: String,
    },
    /// `flow_id` named nothing this node knows about — an unrecognized id, or one whose entry
    /// already aged out after finishing (see `adi_oauth::registry`'s own retention window).
    Unknown,
}

// MARK: a user's own scope — `/api/secrets/mine/*` and `/api/secrets/policy`
//. This scope is write-only: no route here
// ever returns a value, for an admin or for the user themselves.

/// One of a user's own secret names — `GET /api/secrets/mine`'s list entries. No `project`
/// field: `<u>` is never a project id, and nothing here needs
/// one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MySecretDto {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub updated_at: u64,
    /// Still sealed under this device's own DEK — never a plaintext. Present so a device's
    /// unlock path can read its own wraps straight off
    /// this same `GET /api/secrets/mine` without a second route; the "My keys" panel page (§7,
    /// P4.2) simply has nothing to do with these fields.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub nonce: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub ciphertext: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub wraps: Vec<WrapDto>,
}

/// `GET /api/secrets/mine` response: this caller's own names, and the `missing` that would apply
/// to their next turn (the stricter of the server's and their own, §4.2) — the server's own for
/// a caller with no user scope, who has no "mine" to speak of but still reads the one answer
/// that would govern any lease they never get.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MySecretsState {
    pub names: Vec<MySecretDto>,
    pub missing: String,
}

/// `POST /api/secrets/mine/set` — a value already sealed on the caller's own device
///: `ciphertext`/`nonce` are the value
/// sealed under a fresh DEK, and `wraps` is that DEK sealed to the device(s) that may unwrap it
/// (exactly one in v1). The server stores exactly this; it never decrypts any of it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SetMySecret {
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub ciphertext: String,
    #[serde(default)]
    pub nonce: String,
    #[serde(default)]
    pub wraps: Vec<WrapDto>,
}

/// One device's wrapped copy of a user secret's DEK, on the wire — the JSON mirror of
/// `adi_secrets::Wrap` (§8). A separate type, not a re-export, for the same reason every other
/// DTO in this module is its own type: the wire shape is this crate's to keep stable even if the
/// store's internal one changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WrapDto {
    pub kind: String,
    pub nonce: String,
    pub wrapped: String,
}

/// `POST /api/secrets/mine/remove` — names one of the caller's own secrets. No `project`: see
/// [`MySecretDto`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoveMySecret {
    pub name: String,
}

/// `POST /api/secrets/mine/settings` — a user's own `missing` preference
///. `None` clears it back to "no preference: the server's own
/// setting governs outright".
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetMySettings {
    #[serde(default)]
    pub missing: Option<String>,
}

/// `POST /api/secrets/policy` — the server's own `[user_secrets]`.
/// Admin-only — on the member gate's blocked list alongside the global-scope secrets
/// actions.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetSecretsPolicy {
    #[serde(default)]
    pub enabled: bool,
    #[serde(default)]
    pub overridable: Vec<String>,
    #[serde(default)]
    pub missing: String,
    #[serde(default)]
    pub max_lease: Option<String>,
}

/// The state `GET`/`POST /api/secrets/policy` both answer with: the server's policy exactly as
/// stored. A corrupt file reads as these defaults (§4.1) — it is logged server-side on every
/// read, but surfacing that parse error to the panel is phase 4's own work (P4.1), not this one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretsPolicyState {
    pub enabled: bool,
    pub overridable: Vec<String>,
    pub missing: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_lease: Option<String>,
}

// ---- the shared database -------------------------------------------------------------
//
// Mirrors `adi_db`'s types as plain DTOs. The store crate itself compiles SQLite in and so is
// native-only; these travel to the wasm frontend, which is why they're restated here rather
// than re-exported.

/// One database in the store — the global one, or a project's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DbInfoDto {
    /// The project this database belongs to, or `None` for the global database.
    #[serde(default)]
    pub project: Option<String>,
    /// Its absolute path on disk.
    pub path: String,
    /// The size of the main database file in bytes (excluding the `-wal`/`-shm` sidecars).
    pub bytes: u64,
    /// How many tables and views it holds.
    pub tables: usize,
}

/// `GET /api/db` — every database that exists in the store. A scope nothing has written to yet
/// has no file, so it is simply absent.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DbState {
    pub databases: Vec<DbInfoDto>,
}

/// Request body naming a scope — `POST /api/db/tables` and `/schema`. Omitted/blank = global.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct DbScope {
    #[serde(default)]
    pub project: Option<String>,
    /// Narrow a schema read to one table. Ignored by `/tables`.
    #[serde(default)]
    pub table: Option<String>,
}

/// One column of a table or view.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DbColumnDto {
    pub name: String,
    /// The declared type (`TEXT`, `INTEGER`, …) — empty when declared without one.
    pub decl_type: String,
    pub notnull: bool,
    pub pk: bool,
}

/// One table or view, with its shape and current row count.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DbTableDto {
    pub name: String,
    /// `"table"` or `"view"`.
    pub kind: String,
    pub rows: i64,
    pub columns: Vec<DbColumnDto>,
}

/// `POST /api/db/tables` response — a scope's tables and views.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DbTablesState {
    #[serde(default)]
    pub project: Option<String>,
    pub tables: Vec<DbTableDto>,
}

/// `POST /api/db/schema` response — the `create` statements for a scope (or one table).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DbSchema {
    #[serde(default)]
    pub project: Option<String>,
    pub schema: String,
}

/// Request body running SQL — `POST /api/db/query` (read-only) and `/exec` (read-write).
// Not `Eq`: `params` carries `serde_json::Value`, which is `PartialEq` but not `Eq`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct DbQuery {
    #[serde(default)]
    pub project: Option<String>,
    pub sql: String,
    /// Values bound to the statement's `?` placeholders, in order.
    ///
    /// Each binds as the JSON type it already is — `42` an integer, `"007"` text — so a caller
    /// never has to encode its types into strings just to get them across the wire.
    #[serde(default)]
    pub params: Vec<serde_json::Value>,
}

/// `POST /api/db/query` response — a result set. Columns sit beside the rows so a table can be
/// laid out without re-deriving the header, and a zero-row result still reports its shape.
// Not `Eq`: cells carry `serde_json::Value`, which is `PartialEq` but not `Eq`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DbQueryResult {
    pub columns: Vec<String>,
    /// One entry per row, each aligned to `columns`.
    pub rows: Vec<Vec<serde_json::Value>>,
    /// Whether the statement has more rows than these. An answer ends at 1,000 rows or 64 MB.
    #[serde(default)]
    pub truncated: bool,
}

/// `POST /api/db/exec` response — what a statement run for its effect did.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct DbExecResult {
    pub changes: u64,
    pub last_insert_rowid: i64,
}

// ------------------------------------------------------------ llm backends

/// One rule saying what a provider's error means — the wire twin of `adi_agents::llm::LimitRule`.
///
/// `pattern` is a regular expression matched against the error text a run came back with. The
/// first rule that matches decides; a backend with no rules classifies everything as `unknown`,
/// which stops and asks rather than moving down the list.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LimitRuleDto {
    /// The regular expression. Named `match` on the wire and in the TOML, as it reads there.
    #[serde(rename = "match")]
    pub pattern: String,
    /// `quota` · `rate` · `auth` · `transient` · `unknown`. Only `quota` and `rate` reroute
    /// silently; `auth` and `unknown` stop and ask.
    #[serde(default)]
    pub class: String,
    /// `model` (this model is spent) or `login` (the whole subscription is), which decides how
    /// wide the hold reaches.
    #[serde(default)]
    pub scope: String,
    /// Where the wait comes from: `from_message` (read the provider's own words, falling back),
    /// `retry_after` (the header), or `fixed` (always [`fixed`](Self::fixed)).
    #[serde(default)]
    pub resume: String,
    /// The fallback wait, written as people write one — `4h`, `30m`, `90s`, or bare seconds.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixed: Option<String>,
}

/// The tiny request the background prober sends to ask whether a held backend is back — the wire
/// twin of `adi_agents::llm::Probe`. Absent means this backend is never probed automatically, and
/// its hold simply expires.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeDto {
    /// The model to probe with, when the cheapest model on the login is not the configured one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub prompt: String,
}

/// One backend definition on the wire — a complete way to answer a turn, under a name somebody
/// chose. Mirrors `adi_agents::llm::LlmBackendManifest`, with the live state the page shows.
///
/// A single backend is flat: it is **never** built on another single backend. The one exception
/// is [`kind`](Self::kind) `"group"` — an ordered list of other backend ids,
/// [`members`](Self::members), with none of a single backend's own fields. An agent's ordered
/// list may still respell the model and the dials, but never the login, whichever kind the row
/// names.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct LlmBackendDto {
    /// The name it is known by, which is its filename in `llm/backends/`.
    pub id: String,
    /// What to call it in the interface. Blank means show the id.
    #[serde(default)]
    pub label: String,
    /// `"single"` (the default) or `"group"`. A group carries none of the fields below except
    /// [`members`](Self::members); a single backend carries none of `members`.
    #[serde(default)]
    pub kind: String,
    /// Only meaningful when `kind` is `"group"`: the ordered backend ids this one tries, best
    /// first, in place of a login and model of its own.
    #[serde(default)]
    pub members: Vec<String>,
    /// Which groups name this backend as a member — the group-level counterpart of
    /// [`used_by`](Self::used_by). Computed, not stored.
    #[serde(default)]
    pub member_of: Vec<String>,
    /// Which runtime answers the turn — `pty:claude`, `harness:adi`, and the rest. Empty for a
    /// group, which has no runtime of its own.
    #[serde(default)]
    pub runtime: String,
    #[serde(default)]
    pub model: String,
    /// How much history this backend can hold, in tokens. `0` means unstated, and warns about
    /// nothing — see [`LlmBackendsDto::context_warnings`].
    #[serde(default)]
    pub context_tokens: u64,
    /// The login, as the four ways of naming one: a CLI settings file, or a provider/base
    /// URL/API-key variable. Two backends naming the same one share a hold.
    #[serde(default)]
    pub settings: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key_env: String,
    /// Optional Installed Software entry id pinning a specific CLI installation (empty = category
    /// default from Installed Software).
    #[serde(default)]
    pub software: String,
    /// The dials — everything the runtime understands that isn't the model or the login.
    #[serde(default)]
    pub params: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub limit_rules: Vec<LimitRuleDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe: Option<ProbeDto>,
    pub created_at: u64,
    pub updated_at: u64,
    /// What this backend's login and model key a hold under — computed, not stored. Two backends
    /// showing the same `credential` are the same subscription.
    #[serde(default)]
    pub credential: String,
    /// The live hold on this backend right now, or `None` when it is available. Shared across
    /// every agent, so this is the same answer every run gets.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hold: Option<HoldDto>,
    /// The agents whose list names this backend, in order — who a change here reaches.
    #[serde(default)]
    pub used_by: Vec<String>,
    /// Whether a conversation can be replayed into this backend. False for the pty runtimes, which
    /// keep no transcript, so a switch onto one cannot carry the history and is refused.
    #[serde(default)]
    pub replayable: bool,
}

/// A live "this credential is spent until T" mark — the wire twin of `adi_agents::llm::Hold`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct HoldDto {
    pub credential: String,
    /// The model held, or blank for a login-scoped hold that shadows every model on it.
    #[serde(default)]
    pub model: String,
    pub class: String,
    /// When it lifts, in unix seconds.
    pub until: u64,
    /// The provider's own words, as far as they were read — why this is held.
    #[serde(default)]
    pub reason: String,
    /// Which run wrote it down.
    #[serde(default)]
    pub set_by: String,
    /// How many times in a row a probe has found it still spent. Each failure doubles the wait.
    #[serde(default)]
    pub attempts: u32,
    /// One line for the page: `limited until 14:00 UTC`.
    #[serde(default)]
    pub describe: String,
}

/// `GET /api/llm/backends` — the registry, plus everything the page needs to judge it.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct LlmBackendsDto {
    pub backends: Vec<LlmBackendDto>,
    /// The global switches — `llm/settings.toml`.
    pub settings: LlmSettingsDto,
    /// Per agent, the rows whose context is smaller than something earlier in its list. A warning
    /// and never a block: a shorter conversation still fits, and only the switch itself can know.
    #[serde(default)]
    pub context_warnings: Vec<ContextWarningDto>,
    /// Rows naming a backend that no longer exists, as `agent → backend`. A chain skips them, so
    /// this is the page's chance to say so before a run finds out.
    #[serde(default)]
    pub dangling: Vec<DanglingRowDto>,
}

/// One "this row can hold less than the one before it" warning.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextWarningDto {
    pub agent: String,
    pub backend: String,
    /// One line, as the form shows it.
    pub message: String,
}

/// One agent row naming a backend that is not in the registry.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct DanglingRowDto {
    pub agent: String,
    pub backend: String,
}

/// The handful of global switches — `llm/settings.toml`, mirroring `adi_agents::llm::LlmSettings`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmSettingsDto {
    /// Ask before *every* switch, even one the rules say is a plain quota limit. Off by default:
    /// the point of the list is that a limit does not interrupt the chat.
    #[serde(default)]
    pub ask_on_switch: bool,
    /// How often the background prober wakes, in seconds.
    #[serde(default)]
    pub probe_every: u64,
}

/// `POST /api/llm/backends/save` — create or update one backend, keyed by `id`.
///
/// Every field is stated: this is the whole object, and the form always sends all of it. That is
/// deliberate — a backend is a handful of fields on one page, not a manifest edited from four
/// places, so there is no omit-to-keep here.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SaveLlmBackend {
    pub id: String,
    #[serde(default)]
    pub label: String,
    /// `"single"` (the default) or `"group"` — see [`LlmBackendDto::kind`].
    #[serde(default)]
    pub kind: String,
    /// Only for `kind` `"group"`: the ordered member ids. Empty for a single backend.
    #[serde(default)]
    pub members: Vec<String>,
    /// Required for `kind` `"single"`; left empty for a group, which has no runtime of its own.
    #[serde(default)]
    pub runtime: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub context_tokens: u64,
    #[serde(default)]
    pub settings: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key_env: String,
    #[serde(default)]
    pub software: String,
    #[serde(default)]
    pub params: BTreeMap<String, serde_json::Value>,
    #[serde(default)]
    pub limit_rules: Vec<LimitRuleDto>,
    #[serde(default)]
    pub probe: Option<ProbeDto>,
    /// The backend's previous id when an edit renames it. Every agent row naming the old id is
    /// re-pointed, so a rename does not silently strand a chain.
    #[serde(default)]
    pub rename_from: Option<String>,
}

/// One backend named by id — `POST /api/llm/backends/delete`, `/api/llm/holds/release`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmBackendRef {
    pub id: String,
}

/// `POST /api/llm/settings` — the global switches, both stated.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveLlmSettings {
    #[serde(default)]
    pub ask_on_switch: bool,
    #[serde(default)]
    pub probe_every: u64,
}

/// `POST /api/llm/backends/test` — a real, billed request through this backend, right now. Either
/// a saved backend's `id`, tested as it stands in the store, or `draft`: the form as currently
/// edited, tested whether or not it has ever been saved — the point of a "Test" button beside a
/// form is to test the form, not whatever was last written to disk. `draft` wins when both arrive.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TestLlmBackend {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub draft: Option<SaveLlmBackend>,
}

/// The verdict of an on-demand backend test — the shape `/api/llm/backends/test` and
/// `/api/embeddings/backends/test` both answer with. A test that fails is still a `200`: the
/// verdict says so, an HTTP error status would not, and the message carries the provider's own
/// words rather than a generic failure.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct TestResultDto {
    /// `ok` · `rate_limited` (LLM backends only) · `failed`.
    pub verdict: String,
    pub message: String,
    pub elapsed_ms: u64,
    /// The embedded vector's width. Set only by the embeddings test — an LLM backend has no
    /// equivalent number to report.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<u32>,
}

/// `POST /api/llm/backends/models` — query the installed SDK/CLI for its available models.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListBackendModelsRequest {
    pub runtime: String,
    #[serde(default)]
    pub software: String,
    #[serde(default)]
    pub settings: String,
    #[serde(default)]
    pub api_key_env: String,
    #[serde(default)]
    pub refresh: bool,
}

/// One selectable model returned by `/api/llm/backends/models`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackendModelOptionDto {
    pub id: String,
    pub label: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub description: String,
    #[serde(default)]
    pub is_default: bool,
}

/// Response from `POST /api/llm/backends/models`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct BackendModelsDto {
    pub models: Vec<BackendModelOptionDto>,
    /// `"sdk"` when returned live by the installed SDK/CLI, or `"fallback"` when built-in defaults
    /// were used.
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ------------------------------------------------------------ embedding backends

/// One embedding backend definition on the wire — a complete way to turn text into a vector, under
/// a name somebody chose. Mirrors `adi_embeddings::EmbeddingBackendManifest`, with the one piece of
/// live state the page needs: whether this binary can actually build it.
///
/// Flat, like [`LlmBackendDto`]: never built on another backend. The only reuse is a fallback list,
/// and only between backends declaring the same model and width —.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct EmbeddingBackendDto {
    /// The name it is known by, which is its filename in `embeddings/backends/`.
    pub id: String,
    /// What to call it in the interface. Blank means show the id.
    #[serde(default)]
    pub label: String,
    /// `candle` · `ollama` · `openai` · `hash`.
    pub runtime: String,
    /// Every stored vector is recorded against this name — two backends naming different models
    /// are never interchangeable, whatever their width.
    pub model: String,
    pub dimensions: u32,
    /// The `ollama` host or `openai` endpoint base. Unused by `candle` and `hash`.
    #[serde(default)]
    pub base_url: String,
    /// The environment variable an `openai` backend's key is read from — a name, never the key
    /// itself. This surface never displays or accepts a raw key value.
    #[serde(default)]
    pub api_key_env: String,
    /// Prepended verbatim to every document text embedded with this backend.
    #[serde(default)]
    pub doc_prefix: String,
    /// Prepended verbatim to every search query embedded with this backend.
    #[serde(default)]
    pub query_prefix: String,
    /// Other backend ids tried in order if this one fails — only ever backends declaring the same
    /// model and width, refused otherwise by the registry itself.
    #[serde(default)]
    pub fallbacks: Vec<String>,
    pub created_at: u64,
    pub updated_at: u64,
    /// Whether this binary can actually build this runtime — false only for `candle` in a build
    /// without the `candle` cargo feature. Computed, not stored: the manifest on disk says nothing
    /// about which binary is reading it.
    #[serde(default)]
    pub available: bool,
    /// Which consumers (`indexer`, `knowledge`, `facts`) are currently assigned to this backend.
    #[serde(default)]
    pub used_by: Vec<String>,
}

/// `GET /api/embeddings/backends` — the registry, plus the assignment each consumer resolves
/// through.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct EmbeddingBackendsDto {
    pub backends: Vec<EmbeddingBackendDto>,
    /// One row per known consumer, in a fixed order — not a `BTreeMap`, so the page can show
    /// `indexer`/`knowledge`/`facts` in the order an operator thinks of them rather than
    /// alphabetically.
    pub assignments: Vec<ConsumerAssignmentDto>,
}

/// One consumer's assignment, as the page shows it — what `adi_embeddings::resolve` would answer
/// right now, without actually building the embedder to find out (a `candle` build is a model
/// load; this page must not pay that cost just to be looked at).
/// On-disk index status for one consumer, computed cheaply without loading an embedding model.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConsumerIndexStatusDto {
    /// Model name(s) currently stored on vectors (sorted by frequency descending).
    #[serde(default)]
    pub indexed_models: Vec<String>,
    /// Total items (notes, facts, or indexed repositories).
    #[serde(default)]
    pub total: usize,
    /// Items already embedded with the consumer's currently assigned model.
    #[serde(default)]
    pub up_to_date: usize,
    /// Items missing a vector or embedded with a different model than the assigned one. A
    /// repository counts here until this version of the indexer has been through all its files.
    #[serde(default)]
    pub stale: usize,
    /// Last indexed timestamp when recorded on disk (e.g. code indexer's `last_indexed`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_indexed: Option<String>,
    /// True while a re-embed / re-index for this consumer is currently running in this server.
    #[serde(default)]
    pub reembedding: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConsumerAssignmentDto {
    pub consumer: String,
    /// The backend id this consumer is assigned to, or blank when unassigned.
    #[serde(default)]
    pub backend: String,
    /// Whether `backend` names a backend that is both here and available in this binary. False
    /// for an unassigned consumer, a backend that has since been deleted, or a `candle` backend in
    /// a build without the `candle` feature — the three ways this consumer would fail to resolve.
    #[serde(default)]
    pub resolvable: bool,
    /// Current on-disk index status for this consumer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub index_status: Option<ConsumerIndexStatusDto>,
}

/// `POST /api/embeddings/backends/save` — create or update one backend, keyed by `id`. Every field
/// is stated, the same whole-object convention [`SaveLlmBackend`] uses: a backend is a handful of
/// fields on one page, not a manifest edited from several places.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct SaveEmbeddingBackend {
    pub id: String,
    #[serde(default)]
    pub label: String,
    pub runtime: String,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub dimensions: u32,
    #[serde(default)]
    pub base_url: String,
    #[serde(default)]
    pub api_key_env: String,
    #[serde(default)]
    pub doc_prefix: String,
    #[serde(default)]
    pub query_prefix: String,
    #[serde(default)]
    pub fallbacks: Vec<String>,
}

/// One backend named by id — `POST /api/embeddings/backends/delete`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EmbeddingBackendRef {
    pub id: String,
}

/// `POST /api/embeddings/settings` — the consumer → backend assignments, all stated at once: a
/// short, fixed set of consumers rather than a growing collection worth patching one row at a time.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveEmbeddingSettings {
    pub assignments: BTreeMap<String, String>,
}

/// `POST /api/embeddings/backends/test` — embed one short string through this backend, right now.
/// Either a saved backend's `id` or `draft`, the same either/or [`TestLlmBackend`] offers and for
/// the same reason. `draft` wins when both arrive.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct TestEmbeddingBackend {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub draft: Option<SaveEmbeddingBackend>,
}

/// `POST /api/embeddings/reembed` — re-embed every base/project owned by one consumer
/// (`indexer`, `knowledge`, `facts`) with its currently assigned backend.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReembedConsumerRequest {
    pub consumer: String,
    #[serde(default)]
    pub force: bool,
}

/// Result of `POST /api/embeddings/reembed`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReembedConsumerDto {
    pub consumer: String,
    pub model: String,
    pub targets: usize,
    pub embedded: usize,
    pub skipped: usize,
    pub failed: usize,
    pub message: String,
}

// ------------------------------------------------------------- llm gateway

/// Which slice of the gateway journal to read — `POST /api/llm/summary` and `/api/llm/calls`.
///
/// Every field narrows; an empty body is the default view (the last day, everything in it).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LlmQuery {
    /// `1h` · `24h` · `7d` · `30d` · `all` · `custom`. Anything else reads as the default, `24h`.
    #[serde(default)]
    pub window: Option<String>,
    /// Optional custom lower bound (unix milliseconds, inclusive). Overrides `window` when set.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    /// Optional custom upper bound (unix milliseconds, inclusive).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub until: Option<i64>,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    /// Only calls that failed: no status, a 4xx/5xx, or a recorded transport error.
    #[serde(default)]
    pub errors: bool,
    /// Free text, matched against the path, the model and the request body — i.e. the prompts.
    #[serde(default)]
    pub q: Option<String>,
    /// How many calls to read. Clamped server-side; absent takes the endpoint's own default.
    #[serde(default)]
    pub limit: Option<usize>,
}

/// One call named by id — `POST /api/llm/call`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct LlmCallRef {
    pub id: i64,
}

/// What a call spent, in tokens. Read back out of the stored response body — the gateway keeps
/// the wire bytes, so no counter of its own can drift from what the provider actually said.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmTokens {
    /// Fresh input tokens — what was *not* served from the prompt cache.
    pub input: i64,
    /// Input tokens read from the cache, billed at a fraction of `input`.
    pub cached: i64,
    /// Input tokens written into the cache (Anthropic's `cache_creation_input_tokens`).
    pub cache_write: i64,
    pub output: i64,
}

impl LlmTokens {
    /// Add another call's counts to a running total.
    pub fn add(&mut self, other: Self) {
        self.input += other.input;
        self.cached += other.cached;
        self.cache_write += other.cache_write;
        self.output += other.output;
    }

    /// Everything that went *in*, cache or not — the number worth reading beside `output`.
    #[must_use]
    pub const fn prompt(self) -> i64 {
        self.input + self.cached + self.cache_write
    }

    /// What share of the prompt came from the cache, 0–100. `None` when nothing went in.
    #[must_use]
    pub fn cache_hit(self) -> Option<u32> {
        let prompt = self.prompt();
        #[expect(
            clippy::cast_possible_truncation,
            clippy::cast_sign_loss,
            reason = "a percentage of two counts is in 0..=100"
        )]
        (prompt > 0).then(|| (self.cached * 100 / prompt) as u32)
    }
}

/// One row of the call list: everything but the bodies, which `/api/llm/call` has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmCallDto {
    pub id: i64,
    /// When the gateway received it, in milliseconds since the epoch.
    pub started_at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<i64>,
    /// The route the gateway matched — `anthropic`, `openai`, …, or `unrouted`.
    pub provider: String,
    pub method: String,
    /// The path as the client asked for it, query included.
    pub target: String,
    /// The upstream status, or `None` when the call never got one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub streamed: bool,
    /// The caller's address, as the gateway saw it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    /// The caller's `user-agent` — which SDK or CLI made the call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    pub request_bytes: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub response_bytes: Option<i64>,
    /// A transport error, when the call never reached a status at all.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub tokens: LlmTokens,
}

impl LlmCallDto {
    /// Whether this call is a failure: no status, a 4xx/5xx, or a recorded transport error.
    #[must_use]
    pub fn failed(&self) -> bool {
        self.error.is_some() || self.status.is_none_or(|s| s >= 400)
    }
}

/// Traffic rolled up by one dimension — a provider, a model, or a client. Same shape for all
/// three so one table renders any of them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmGroupDto {
    /// The provider name, model name or user-agent this row is about.
    pub name: String,
    pub calls: i64,
    pub failed: i64,
    pub streamed: i64,
    /// Bytes sent up …
    pub request_bytes: i64,
    /// … and bytes that came back.
    pub response_bytes: i64,
    /// The middle call's duration, and the one 95% of calls beat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub median_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p95_ms: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slowest_ms: Option<i64>,
    /// The most recent call in this group, in milliseconds since the epoch.
    pub last_seen: i64,
    pub tokens: LlmTokens,
}

/// `POST /api/llm/summary` — what the traffic looks like over a window, from three angles.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmSummary {
    /// The window this describes, as it was understood.
    pub window: String,
    /// The oldest timestamp included, or `None` for an unbounded window.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since: Option<i64>,
    /// Everything in the window as one row (`name` is `all`).
    pub totals: LlmGroupDto,
    pub providers: Vec<LlmGroupDto>,
    pub models: Vec<LlmGroupDto>,
    /// Who called — by `user-agent`, which is what tells an agent's CLI from a script.
    pub clients: Vec<LlmGroupDto>,
    /// Calls per hour over the window, oldest bucket first — the shape of the traffic.
    pub buckets: Vec<LlmBucketDto>,
    /// Every provider and model among the calls the journal still holds, so a filter can offer one
    /// that has been quiet all day.
    pub known_providers: Vec<String>,
    pub known_models: Vec<String>,
    /// How many calls the journal holds in total, whatever the filter.
    pub total_rows: i64,
    /// How many calls these numbers were computed over, and how many the window actually holds.
    /// They differ when the window is bigger than the read limit, and the page says so rather
    /// than presenting a sample as a total.
    pub read: i64,
    pub matched: i64,
}

/// One bar of the activity histogram.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmBucketDto {
    /// The bucket's start, in milliseconds since the epoch.
    pub at: i64,
    /// How wide it is, in milliseconds.
    pub span_ms: i64,
    pub calls: i64,
    pub failed: i64,
    pub tokens: i64,
}

/// `POST /api/llm/calls` — the filtered call list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmCalls {
    pub calls: Vec<LlmCallDto>,
    /// How many calls match the filter, which may be more than were returned.
    pub matched: i64,
}

/// One header, as a pair the page can lay out. Values arrive as the gateway stored them, which
/// means credentials are already `<redacted>` — this API never sees the key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmHeaderDto {
    pub name: String,
    pub value: String,
}

/// One block of a conversation — a message, part of a message, or something the model produced.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmBlockDto {
    /// `system`, `user`, `assistant`, or `tool` for a result fed back in.
    pub role: String,
    /// What kind of block: `text`, `thinking`, `tool_use`, `tool_result`, `image`, `other`.
    pub kind: String,
    /// The tool's name, for a `tool_use` or `tool_result`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    /// The block's text, truncated for transport — `chars` is its real length.
    pub text: String,
    pub chars: usize,
}

/// `POST /api/llm/call` — one call, read rather than dumped: the prompt as its blocks, the
/// answer reassembled from the stream, the parameters that were set, and both header sets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmCallDetail {
    /// The list row, so a detail view needs no second request to render its header.
    pub call: LlmCallDto,
    /// Where the gateway forwarded it.
    pub upstream: String,
    pub request_headers: Vec<LlmHeaderDto>,
    pub response_headers: Vec<LlmHeaderDto>,
    /// The request's own settings — model, max tokens, temperature, stream, and whatever else
    /// the body set that isn't the conversation itself.
    pub params: Vec<LlmHeaderDto>,
    /// The system prompt, block by block.
    pub system: Vec<LlmBlockDto>,
    /// The conversation as it was sent up.
    pub messages: Vec<LlmBlockDto>,
    /// The tools the request offered, by name.
    pub tools: Vec<String>,
    /// What came back: the answer text, the thinking that preceded it, and any tool calls.
    pub answer: String,
    pub thinking: String,
    pub tool_calls: Vec<LlmBlockDto>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_reason: Option<String>,
    /// For a streamed call, how many of each SSE event arrived — `message_start`, the deltas,
    /// `message_stop`. A stream that stopped early shows it here.
    pub events: Vec<LlmEventCountDto>,
    /// The raw bodies, head-truncated for transport. `*_chars` is the stored length.
    pub request_body: String,
    pub request_chars: usize,
    pub response_body: String,
    pub response_chars: usize,
}

/// How many of one SSE event type a streamed response carried.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LlmEventCountDto {
    pub name: String,
    pub count: i64,
}

/// A JSON error body: `{ "ok": false, "error": "…" }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ApiError {
    pub ok: bool,
    pub error: String,
}

impl ApiError {
    /// A failed-response body carrying `message` (with `ok` fixed to `false`).
    #[must_use]
    pub fn new(message: impl Into<String>) -> Self {
        Self {
            ok: false,
            error: message.into(),
        }
    }
}

// ---------------------------------------------------------------- knowledge

/// One knowledge base, with what it holds. Counts come from the store's own status pass, so a
/// base that cannot be opened (a provider this build has never heard of) still lists — with its
/// error where the counts would be, rather than vanishing from the page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeBaseDto {
    /// The written id: `global/runbooks`, `project:acme/notes`, `agent:solver/memory`.
    pub id: String,
    /// The isolation level: `global`, `project`, or `agent`.
    pub level: String,
    /// The owner id — a project id or an agent name; absent for a global base.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
    /// The base's name within its scope.
    pub name: String,
    /// Which backend provider holds it.
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Whether this is an agent's own memory (`agent:<name>/memory`).
    #[serde(default)]
    pub memory: bool,
    pub notes: usize,
    /// How many notes have current vectors …
    pub embedded: usize,
    /// … and how many need embedding or re-embedding.
    pub stale: usize,
    /// Why the counts are missing, when they are.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// One storage provider a base can be held in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeProviderDto {
    pub name: String,
    pub description: String,
}

/// `GET /api/knowledge` — every base, and what this build can hold one in.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct KnowledgeState {
    pub bases: Vec<KnowledgeBaseDto>,
    pub providers: Vec<KnowledgeProviderDto>,
    /// The embedding model, once one has been loaded. `None` means nothing has needed it yet —
    /// not that none is available, which is why the page says "not loaded" rather than "none".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

/// One note. `body` is the whole note on a single-note read, and a preview in a list — the
/// page never has to ask which, because a list is never long enough to matter and a read is
/// always deliberate.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeNoteDto {
    pub id: String,
    pub base: String,
    pub title: String,
    pub body: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tags: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub source: Option<String>,
    /// Whether its vectors are current — a `false` here is what the page marks as "not embedded".
    #[serde(default)]
    pub embedded: bool,
    #[serde(default)]
    pub chunks: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub created_at: u64,
    pub updated_at: u64,
}

/// `POST /api/knowledge/notes` — the notes in one base.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeNotes {
    pub base: String,
    pub notes: Vec<KnowledgeNoteDto>,
}

/// One search result: the note, how well it matched, and which chunk of it did.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeHitDto {
    #[serde(flatten)]
    pub note: KnowledgeNoteDto,
    pub score: f32,
    #[serde(default)]
    pub chunk: u32,
}

/// `POST /api/knowledge/search` — what was asked, and what came back.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeResults {
    pub query: String,
    /// Whether this ranked by meaning (embeddings) or by words (full text).
    pub semantic: bool,
    /// The bases actually searched, so a result page can say what it covered.
    #[serde(default)]
    pub bases: Vec<String>,
    pub hits: Vec<KnowledgeHitDto>,
}

/// `POST /api/knowledge/search` request. An empty `bases` searches everything readable.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct KnowledgeSearch {
    pub query: String,
    #[serde(default)]
    pub bases: Vec<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    /// Rank by words instead of by meaning — no model, no wait.
    #[serde(default)]
    pub text: bool,
}

/// A base by id — for status, delete, re-embed, and listing its notes.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct KnowledgeBaseRef {
    pub base: String,
    /// Listing only: keep the notes carrying every one of these tags.
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub limit: Option<usize>,
}

/// `POST /api/knowledge/base/create`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct NewKnowledgeBase {
    pub base: String,
    /// Which provider holds it; omitted means the default (sqlite).
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
}

/// `POST /api/knowledge/note/add`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct NewKnowledgeNote {
    pub base: String,
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub source: Option<String>,
}

/// One note by id, within its base.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct KnowledgeNoteRef {
    pub base: String,
    pub id: String,
}

/// What a write to a note answers with: the note, and whether it came back searchable by
/// meaning. An unembedded note is still stored — the reason travels with the result rather than
/// failing the write, so the page can say so instead of the user finding out at search time.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnowledgeSaved {
    pub note: KnowledgeNoteDto,
    pub embedded: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub embed_error: Option<String>,
}

/// What a re-embed pass did.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct KnowledgeReembed {
    pub base: String,
    pub scanned: usize,
    pub embedded: usize,
    pub unchanged: usize,
    pub chunks: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub failed: Vec<String>,
}

/// `POST /api/knowledge/similar` request. An empty `bases` searches every visible base.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct KnowledgeSimilarRequest {
    pub base: String,
    pub id: String,
    #[serde(default)]
    pub bases: Vec<String>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub min_score: Option<f32>,
}

/// `POST /api/knowledge/similar` response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarResponse {
    pub base: String,
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub bases: Vec<String>,
    pub hits: Vec<KnowledgeHitDto>,
}

/// `POST /api/knowledge/similar/pairs` request. An empty `bases` scans every visible base.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct KnowledgeSimilarPairsRequest {
    #[serde(default)]
    pub bases: Vec<String>,
    #[serde(default)]
    pub min_score: Option<f32>,
    #[serde(default)]
    pub limit: Option<usize>,
}

/// One pair of semantically similar notes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarPairDto {
    pub a: KnowledgeNoteDto,
    pub b: KnowledgeNoteDto,
    pub score: f32,
    #[serde(default)]
    pub chunk_a: u32,
    #[serde(default)]
    pub chunk_b: u32,
}

/// `POST /api/knowledge/similar/pairs` response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarPairsResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub bases: Vec<String>,
    pub min_score: f32,
    pub scanned: usize,
    pub total_embedded: usize,
    pub pairs: Vec<KnowledgeSimilarPairDto>,
}

/// `POST /api/knowledge/similar/map` request. An empty `bases` maps every visible base.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct KnowledgeSimilarityMapRequest {
    #[serde(default)]
    pub bases: Vec<String>,
    #[serde(default)]
    pub min_score: Option<f32>,
    #[serde(default)]
    pub max_points: Option<usize>,
}

/// One note positioned on the 2D embedding similarity map.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarityPointDto {
    pub note: KnowledgeNoteDto,
    pub x: f32,
    pub y: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cluster: Option<usize>,
}

/// One edge connecting two notes above the similarity threshold on the 2D map.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarityEdgeDto {
    pub a_base: String,
    pub a_id: String,
    pub b_base: String,
    pub b_id: String,
    pub score: f32,
}

/// `POST /api/knowledge/similar/map` response.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct KnowledgeSimilarityMapResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default)]
    pub bases: Vec<String>,
    pub min_score: f32,
    pub total_embedded: usize,
    pub clusters: usize,
    pub points: Vec<KnowledgeSimilarityPointDto>,
    pub edges: Vec<KnowledgeSimilarityEdgeDto>,
}

/// One way of turning speech into text, as offered to the panel.
///
/// The list is fixed at compile time — these are the services the server knows how to call —
/// but `ready` is not: an engine whose key is missing is still *listed*, because a picker that
/// hides what it cannot do leaves the user with no way to find out what to configure.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct VoiceEngineDto {
    /// Stable identifier, and the value `POST /api/voice/transcribe` takes as `?engine=`.
    pub id: String,
    /// What the picker shows.
    pub label: String,
    /// Whether choosing it right now would work. For the remote engines this means a key was
    /// found; the browser engine is always ready, because the page either has the API or does
    /// not and only the page can tell.
    pub ready: bool,
    /// The browser does the recognition itself and no audio leaves the machine. The panel needs
    /// this to know it must *not* record and upload for this engine.
    pub in_browser: bool,
    /// Said in the picker under the label: the model used, or which secret is missing.
    pub detail: String,
}

/// `GET /api/voice` — what the panel can dictate and talk live through.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct VoiceState {
    pub engines: Vec<VoiceEngineDto>,
    /// Which engine to start on when the user has expressed no preference: the first configured
    /// remote one, else the browser. Only a default — the panel remembers its own choice.
    pub default_engine: String,
    /// Legacy singular voice-agent slot kept for older clients: mirrors the preferred ready agent
    /// in [`Self::agents`] (or the first entry when none is configured).
    #[serde(default)]
    pub agent: VoiceAgentDto,
    /// Real-time **voice agents** (OpenAI Live, Gemini Live, …) — each holds a spoken conversation
    /// and calls `commit_reply` to send a message when asked.
    #[serde(default)]
    pub agents: Vec<VoiceAgentDto>,
    /// Which voice agent to default to when the user picks live voice without a saved provider:
    /// the id of the first ready entry in [`Self::agents`], or empty when none is configured.
    #[serde(default)]
    pub default_agent: String,
}

/// One real-time voice agent provider, in [`VoiceState`].
///
/// Dictation turns speech into text you then edit and send; a voice agent *holds a conversation*
/// — it talks back, asks what it needs, and once the two of you have settled the message it sends
/// it to the chat itself. Reached over WebRTC with a short-lived key/token this server mints (see
/// `POST /api/voice/realtime/session`). The account key never leaves the machine.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct VoiceAgentDto {
    /// Stable provider identifier (`"openai"`, `"gemini"`), sent as `provider` on
    /// `POST /api/voice/realtime/session`.
    #[serde(default)]
    pub id: String,
    /// What the picker shows (e.g. `"OpenAI Live"`, `"Gemini Live"`).
    #[serde(default)]
    pub label: String,
    /// Whether a key was found — the agent cannot run without one, and the picker shows it out
    /// with the reason when it is missing, exactly as an unconfigured engine is.
    pub ready: bool,
    /// The Realtime/Live model it talks through, shown under the label when it is ready.
    pub model: String,
    /// Said in the picker under the label: the model when ready, or which secret to set.
    pub detail: String,
}

/// `POST /api/voice/transcribe` — what the audio turned out to say.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Transcript {
    pub text: String,
    /// The engine that produced it, echoed back so the panel can say where the words came from
    /// even if the choice changed while the clip was in flight.
    pub engine: String,
}

/// `POST /api/voice/realtime/session` — ask for a short-lived key to open a voice-agent call.
///
/// The body carries the *context* the agent should have before it speaks: which agent the chat is
/// with, and a plain-text rendering of the last few turns, plus which live provider (`"openai"` or
/// `"gemini"`) to mint a session for. All fields are optional — an omitted provider selects the
/// first configured one (preferring OpenAI for backwards compatibility).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RealtimeSessionRequest {
    /// Which live voice provider to use (`"openai"` or `"gemini"`). Omitted selects the default.
    #[serde(default)]
    pub provider: Option<String>,
    /// The agent this conversation is with, named to the voice agent so it talks about the right
    /// thing.
    #[serde(default)]
    pub agent: Option<String>,
    /// The recent transcript, already rendered to text by the panel — the voice agent reads it as
    /// the standing context of the chat it is helping answer.
    #[serde(default)]
    pub context: Option<String>,
}

/// `POST /api/voice/realtime/session` — everything the browser needs to open the live call,
/// and nothing it must never hold: the credential here is always short-lived / session-scoped,
/// never the account key.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct RealtimeSessionDto {
    /// Which live voice provider this session belongs to (`"openai"`, `"gemini"`,
    /// `"gemini-duplex"`, `"elevenlabs"`, `"xai"`, `"deepgram"`, `"ultravox"`).
    #[serde(default)]
    pub provider: String,
    /// Transport protocol for the browser: `"webrtc"` (default when omitted) or `"websocket"`.
    #[serde(default)]
    pub transport: String,
    /// The short-lived credential the browser presents during WebRTC signaling or WebSocket auth
    /// (empty when already signed into [`Self::ws_url`], e.g. ElevenLabs / Ultravox).
    pub client_secret: String,
    /// The Realtime/Live model the call runs on — echoed so the browser never hard-codes a model
    /// the server chose.
    pub model: String,
    /// Where the browser POSTs its SDP offer (when `transport == "webrtc"`).
    pub webrtc_url: String,
    /// Where the browser opens its WebSocket (when `transport == "websocket"`).
    #[serde(default)]
    pub ws_url: String,
    /// Optional WebSocket subprotocol entries (`new WebSocket(ws_url, ws_protocols)`), used by
    /// providers that authenticate browser sockets via `Sec-WebSocket-Protocol` (xAI, Deepgram).
    #[serde(default)]
    pub ws_protocols: Vec<String>,
    /// Initial JSON frames the browser should send right after opening the WebSocket (e.g.
    /// Deepgram `Settings`, xAI `session.update`, ElevenLabs `conversation_initiation_client_data`).
    #[serde(default)]
    pub initial_events: Vec<serde_json::Value>,
    /// Input PCM16 sample rate in Hz for WebSocket providers (typically 16000 or 24000).
    #[serde(default)]
    pub input_sample_rate: Option<u32>,
    /// Output PCM16 sample rate in Hz for WebSocket providers (typically 16000 or 24000).
    #[serde(default)]
    pub output_sample_rate: Option<u32>,
    /// Unix seconds the ephemeral key dies at, when the provider says so — the panel can refuse a
    /// call that would outlive its key.
    #[serde(default)]
    pub expires_at: Option<i64>,
}

// ---- channels (Telegram/Slack connections to an agent) ------------------------------

/// What a connection dispatches to — only `agent` is built today; `trigger`/`app_route` are named
/// so a bundle-installed channel never has to widen this type later.
/// Mirrors `adi_channels::connection::Target`, kept as its own plain type here since this module
/// compiles for wasm and `adi-channels` (tokio, reqwest) does not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChannelTargetDto {
    Agent { agent: String },
    Trigger { trigger: String },
    AppRoute { app: String, route: String },
}

/// Who may talk to a connection's target. Mirrors `adi_channels::connection::Allowlist`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChannelAllowlistDto {
    OwnerOnly,
    List { sender_ids: Vec<String> },
    Open,
}

/// One connection, flattened for the wire.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelConnectionDto {
    pub id: String,
    /// `"telegram"`, `"slack"`, …
    pub provider: String,
    /// Empty until the install/link flow binds it.
    #[serde(default)]
    pub routing_key: String,
    pub target: ChannelTargetDto,
    pub allowlist: ChannelAllowlistDto,
    /// Stop delivering to the target without tearing the connection down.
    pub paused: bool,
    /// Whether the install/link flow has bound a routing key yet.
    pub linked: bool,
    pub created_at: u64,
    pub updated_at: u64,
}

/// `GET /api/channels` — every connection this node holds.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ChannelsState {
    pub connections: Vec<ChannelConnectionDto>,
}

/// `POST /api/channels/connect`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ConnectChannel {
    pub provider: String,
    pub target: ChannelTargetDto,
}

/// The answer to a connect: the new, still-unlinked connection, plus the install/link URL to show
/// the operator — `t.me/<bot>?start=<code>` for Telegram. Empty for a provider the router has no
/// way to build one for from a bare code. `install_url_group` (ADI-MONO-125) is Telegram's
/// "add to a group" twin of `install_url`, empty for every other provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelConnected {
    pub connection: ChannelConnectionDto,
    #[serde(default)]
    pub install_url: String,
    #[serde(default)]
    pub install_url_group: String,
}

/// Request body naming one connection — `/pause`, `/disconnect`, and the `GET /api/channels/<id>`
/// poll (the node is just waiting on its own WebSocket for a `linked` frame).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelRef {
    pub id: String,
}

/// `POST /api/channels/route` — change a connection's target.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RouteChannel {
    pub id: String,
    pub target: ChannelTargetDto,
}

/// `POST /api/channels/pause` — stop or resume delivery without disconnecting (§7 "Decisions
/// taken" #5: folded into a flag rather than a new verb).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PauseChannel {
    pub id: String,
    pub paused: bool,
}

/// `POST /api/channels/allow` — change who may talk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AllowChannel {
    pub id: String,
    pub allowlist: ChannelAllowlistDto,
}

/// `POST /api/channels/reply` — the `channel-reply` tool's own local endpoint (§5 "Decisions
/// taken" #4): a mid-run post, routed by `run_id` alone (globally unique, so `agent` is carried
/// for context but not needed to resolve it).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChannelReplyRequest {
    #[serde(default)]
    pub agent: String,
    pub run_id: String,
    pub text: String,
}

/// `GET /api/channels/status` — whether each provider's socket to the router is actually open
/// right now, keyed by provider id. A provider absent from the map has no running client at all
/// (never connected, same as this node holding no connection on it) — the panel's
/// router-connection pill reads `false` either way.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct ChannelProviderStatus {
    pub connected: BTreeMap<String, bool>,
}

// ------------------------------------------------------------ installed software

/// One slugged software category (`claude-code`, `codex`, `antigravity`, `bun`, or a custom slug).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareCategoryDto {
    pub slug: String,
    pub name: String,
    pub group: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub binaries: Vec<String>,
    pub builtin: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_id: Option<String>,
}

/// One detected or manually added installation of a software category.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareInstallDto {
    pub id: String,
    pub category: String,
    pub label: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    pub source: String,
    /// `"detected"` or `"manual"`.
    pub origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    pub available: bool,
    pub is_default: bool,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub version_args: Vec<String>,
    #[serde(default)]
    pub notes: String,
}

/// `GET /api/software` and `POST /api/software/rescan` — full snapshot of installed software.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareStateDto {
    pub categories: Vec<SoftwareCategoryDto>,
    pub installs: Vec<SoftwareInstallDto>,
    pub scanned_at: u64,
}

/// `POST /api/software/save` — create or update a manual software installation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SaveSoftwareRequest {
    #[serde(default)]
    pub id: String,
    pub category: String,
    #[serde(default)]
    pub category_name: String,
    #[serde(default)]
    pub category_description: String,
    #[serde(default)]
    pub label: String,
    pub path: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub version_args: Vec<String>,
    #[serde(default)]
    pub notes: String,
    #[serde(default)]
    pub set_default: bool,
}

/// `POST /api/software/delete` — remove a manual software installation by id.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareRef {
    pub id: String,
}

/// `POST /api/software/default` — choose (or clear) the default installation for a category.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetSoftwareDefaultRequest {
    pub category: String,
    #[serde(default)]
    pub id: Option<String>,
}

/// `POST /api/software/probe` — check whether a candidate executable path exists and get its version.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeSoftwareRequest {
    pub path: String,
    #[serde(default)]
    pub version_args: Vec<String>,
}

/// `POST /api/software/install` — install one of the allowlisted built-in AI CLI tools
/// (`claude-code`, `codex`, `antigravity`), rescan software, and return the updated snapshot.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallSoftwareRequest {
    pub category: String,
}

/// Result of `POST /api/software/install`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallSoftwareResponseDto {
    pub ok: bool,
    pub category: String,
    pub installed: bool,
    #[serde(default)]
    pub output: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub state: SoftwareStateDto,
}

/// `POST /api/software/auth/start` / `POST /api/software/auth/cancel` — start or stop a
/// background PTY sign-in flow for an allowlisted AI CLI (`claude-code`, `codex`, `antigravity`).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartSoftwareAuthRequest {
    pub category: String,
}

/// `POST /api/software/auth/submit` — submit an OAuth authorization code to a running background
/// CLI sign-in session.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubmitSoftwareAuthRequest {
    pub category: String,
    pub code: String,
}

/// Live status of a background CLI sign-in session (`claude setup-token`, `codex login`, `agy login`).
/// Never includes raw secret/token values — captured tokens are persisted directly into the
/// encrypted secrets store and reported only via `token_saved` + `secret_name`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareAuthStatusDto {
    pub category: String,
    /// `"idle"` | `"starting"` | `"waiting_browser"` | `"needs_code"` | `"completed"` | `"failed"`
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auth_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub device_code: Option<String>,
    #[serde(default)]
    pub needs_code: bool,
    #[serde(default)]
    pub token_saved: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub secret_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Result of `POST /api/software/probe`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SoftwareProbeDto {
    pub path: String,
    pub expanded_path: String,
    pub exists: bool,
    pub executable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub resolved_path: Option<String>,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Delivery channels for one notification rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationRule {
    /// Whether matching events appear in the notifications inbox.
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Whether matching events raise a browser / OS desktop notification.
    #[serde(default = "default_true")]
    pub desktop: bool,
    /// Whether matching events play the notification chime.
    #[serde(default = "default_true")]
    pub sound: bool,
}

impl NotificationRule {
    #[must_use]
    pub const fn loud() -> Self {
        Self {
            enabled: true,
            desktop: true,
            sound: true,
        }
    }

    #[must_use]
    pub const fn quiet_desktop() -> Self {
        Self {
            enabled: true,
            desktop: true,
            sound: false,
        }
    }

    #[must_use]
    pub const fn inbox_only() -> Self {
        Self {
            enabled: true,
            desktop: false,
            sound: false,
        }
    }
}

impl Default for NotificationRule {
    fn default() -> Self {
        Self::loud()
    }
}

/// Notification settings for the "Tagged me in chats" category.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaggedInChatsSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Someone (human or agent) explicitly `@mentioned` you in a chat room.
    #[serde(default = "NotificationRule::loud")]
    pub direct_mention: NotificationRule,
    /// Someone tagged `@all` in a chat room you participate in.
    #[serde(default = "NotificationRule::quiet_desktop")]
    pub everyone_mention: NotificationRule,
    /// New message in a direct 1:1 user chat.
    #[serde(default = "NotificationRule::loud")]
    pub direct_message: NotificationRule,
}

impl Default for TaggedInChatsSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            direct_mention: NotificationRule::loud(),
            everyone_mention: NotificationRule::quiet_desktop(),
            direct_message: NotificationRule::loud(),
        }
    }
}

/// Notification settings for the "Started by me chats" category (and explicitly watched chats).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartedByMeSettings {
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// Agent stopped to ask you a question (`pending_question`).
    #[serde(default = "NotificationRule::loud")]
    pub need_answer: NotificationRule,
    /// Agent run finished normally.
    #[serde(default = "NotificationRule::loud")]
    pub finished: NotificationRule,
    /// Agent run failed or ended in error.
    #[serde(default = "NotificationRule::loud")]
    pub failed: NotificationRule,
    /// Agent run paused waiting on a secret lease unlock.
    #[serde(default = "NotificationRule::loud")]
    pub waiting_on_unlock: NotificationRule,
    /// A conversation goal was marked met or given up.
    #[serde(default = "NotificationRule::inbox_only")]
    pub goal_closed: NotificationRule,
    /// Agent sent an interim progress report (`Report` tool).
    #[serde(default = "NotificationRule::inbox_only")]
    pub reported: NotificationRule,
}

impl Default for StartedByMeSettings {
    fn default() -> Self {
        Self {
            enabled: true,
            need_answer: NotificationRule::loud(),
            finished: NotificationRule::loud(),
            failed: NotificationRule::loud(),
            waiting_on_unlock: NotificationRule::loud(),
            goal_closed: NotificationRule::inbox_only(),
            reported: NotificationRule::inbox_only(),
        }
    }
}

/// Complete per-user notification preferences stored server-side.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationSettings {
    /// Master toggle for browser / OS desktop notifications.
    #[serde(default = "default_true")]
    pub desktop_enabled: bool,
    /// Master toggle for chime audio.
    #[serde(default = "default_true")]
    pub sound_enabled: bool,
    /// Suppress desktop/chime alerts for the exact conversation currently open and focused.
    #[serde(default = "default_true")]
    pub suppress_active_thread: bool,
    /// Unix milliseconds until which desktop/chime interruptions are muted (Do Not Disturb).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub muted_until: Option<u64>,
    #[serde(default)]
    pub tagged_in_chats: TaggedInChatsSettings,
    #[serde(default)]
    pub started_by_me: StartedByMeSettings,
}

impl Default for NotificationSettings {
    fn default() -> Self {
        Self {
            desktop_enabled: true,
            sound_enabled: true,
            suppress_active_thread: true,
            muted_until: None,
            tagged_in_chats: TaggedInChatsSettings::default(),
            started_by_me: StartedByMeSettings::default(),
        }
    }
}

/// One notification item in the user's inbox (`GET /api/notifications`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationItem {
    /// Stable deterministic identifier used for deduplication, read/dismiss, and desktop tags.
    pub id: String,
    /// `"tagged_in_chats"` or `"started_by_me"`.
    pub category: String,
    /// Rule key: `"direct_mention"`, `"everyone_mention"`, `"direct_message"`, `"need_answer"`,
    /// `"finished"`, `"failed"`, `"waiting_on_unlock"`, `"goal_closed"`, or `"reported"`.
    pub kind: String,
    /// Visual urgency tier: `"blocking"`, `"error"`, or `"outcome"`.
    pub tier: String,
    /// Short human-readable headline.
    pub title: String,
    /// 1-2 line preview (question headline, message text, result snippet, or locked secret names).
    #[serde(default)]
    pub body: String,
    /// In-app route target (e.g. `"/chats/<run_id>"` or `"/chats/custom/<room_id>"`).
    pub href: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_title: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sender_label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub conversation_title: Option<String>,
    /// Unix milliseconds when this notification occurred.
    pub created_at: u64,
    /// Whether the user has read this notification.
    pub read: bool,
    /// Whether the underlying condition is already settled (`false` for live blockers).
    pub resolved: bool,
    /// Unix milliseconds until which this notification is snoozed, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snoozed_until: Option<u64>,
    /// Effective desktop delivery flag for this item under the user's current settings.
    #[serde(default)]
    pub desktop: bool,
    /// Effective chime delivery flag for this item under the user's current settings.
    #[serde(default)]
    pub sound: bool,
    /// Attached pending question payload for live `need_answer` items (supports inline reply).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ask: Option<AgentAsk>,
}

/// `GET /api/notifications` response.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationsState {
    #[serde(default)]
    pub items: Vec<NotificationItem>,
    #[serde(default)]
    pub unread_count: usize,
    /// Unread blocking + error items (what the quiet topbar badge counts).
    #[serde(default)]
    pub attention_count: usize,
    #[serde(default)]
    pub settings: NotificationSettings,
    /// Thread keys (`"<agent>:<run_id>"`) the user explicitly watches for stop/question alerts.
    #[serde(default)]
    pub watched_threads: Vec<String>,
    /// Thread keys (`"<agent>:<run_id>"`) the user explicitly muted (overrides `started_by_me`).
    #[serde(default)]
    pub muted_threads: Vec<String>,
    /// Server wall clock in Unix milliseconds.
    #[serde(default)]
    pub server_now: u64,
}

/// `POST /api/notifications/ack` request.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationAckRequest {
    /// `"read"`, `"unread"`, `"dismiss"`, `"snooze"`, `"watch"`, `"unwatch"`, `"mute"`, or `"unmute"`.
    pub action: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub ids: Vec<String>,
    /// Snooze duration in milliseconds (defaults to 15 minutes for `"snooze"`).
    #[serde(default)]
    pub snooze_ms: Option<u64>,
    /// Thread key `"<agent>:<run_id>"` for `"watch"` / `"unwatch"`.
    #[serde(default)]
    pub thread_key: Option<String>,
}

/// `GET /api/chats/unread` response — per-viewer unread message counts across custom chats and
/// agent conversations on this server.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatUnreadState {
    /// Whether this viewer has completed initial agent-conversation baseline seeding.
    #[serde(default)]
    pub initialized: bool,
    /// Unread message counts per visible custom chat room id (non-zero entries only).
    #[serde(default)]
    pub rooms: std::collections::BTreeMap<String, usize>,
    /// Unread message counts per visible agent conversation `"<agent>:<run_id>"` (non-zero entries only).
    #[serde(default)]
    pub conversations: std::collections::BTreeMap<String, usize>,
    /// Sum of unread messages across all visible custom chats and agent conversations.
    #[serde(default)]
    pub total: usize,
    /// Server wall clock in Unix milliseconds.
    #[serde(default)]
    pub server_now: u64,
}

/// `POST /api/chats/read` request — marks a single custom chat room or agent conversation read.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarkChatReadRequest {
    /// Custom chat room id to mark read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room_id: Option<String>,
    /// Agent name (paired with `run_id`) to mark an agent conversation read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agent: Option<String>,
    /// Run / session id (paired with `agent`) to mark an agent conversation read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub run_id: Option<String>,
    /// Last read message id for a custom chat (defaults to the room's latest message).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_id: Option<String>,
    /// Last read turn sequence number for an agent conversation (defaults to the latest turn).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<usize>,
    /// Timestamp in Unix milliseconds (defaults to the target message/turn timestamp or server now).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub read_at: Option<u64>,
}

/// `POST /api/chats/read-all` request — marks all chats read or initializes the baseline.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarkAllChatsReadRequest {
    /// `"all"` (default), `"rooms"`, `"conversations"`, or `"init_conversations"`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tool(name: &str, input: &str, status: AgentToolStatus) -> AgentStep {
        AgentStep::Tool {
            name: name.to_string(),
            input: input.to_string(),
            status,
            output: "…".to_string(),
        }
    }

    /// The fold's whole claim: a run becomes the line the transcript already drew for it. The four
    /// fields here are what a closed `adi_ui::Did` renders, so if this is right the screen cannot
    /// tell a folded conversation from an unfolded one.
    #[test]
    fn a_folded_run_carries_what_a_closed_one_shows() {
        let folded = fold_steps(vec![
            tool("Read", r#"{"file_path":"/tmp/a"}"#, AgentToolStatus::Ok),
            AgentStep::Thinking {
                text: "so the retry loop has no backoff".to_string(),
            },
            tool(
                "Bash",
                r#"{"command":"cargo  test\n  --all"}"#,
                AgentToolStatus::Running,
            ),
            tool("Read", r#"{"file_path":"/tmp/b"}"#, AgentToolStatus::Ok),
        ]);
        let [
            AgentStep::Calls {
                from,
                to,
                count,
                tools,
                preview,
                status,
                status_text,
            },
        ] = folded.as_slice()
        else {
            panic!("one run, folded to one header: {folded:?}");
        };
        assert_eq!(
            (*from, *to, *count),
            (0, 4, 4),
            "thinking is in the run, and counts"
        );
        assert_eq!(tools, &["Read", "thinking", "Bash"]);
        // The call still running is the head, not the last one — it is what is happening now.
        assert_eq!(preview, "cargo test --all");
        assert_eq!(*status, AgentToolStatus::Running);
        assert_eq!(*status_text, None);
    }

    /// Text is the divider, and always was: what the agent said mid-turn ends the run before it, so
    /// a turn folds into the same sequence of receipts and paragraphs it drew unfolded.
    #[test]
    fn something_said_mid_turn_breaks_a_run_in_two() {
        let folded = fold_steps(vec![
            tool("Grep", "{}", AgentToolStatus::Ok),
            AgentStep::Message {
                text: "found it".to_string(),
            },
            tool("Edit", "{}", AgentToolStatus::Error),
            tool("Bash", "{}", AgentToolStatus::Ok),
        ]);
        let ranges: Vec<(usize, usize, usize)> = folded
            .iter()
            .filter_map(|s| match s {
                AgentStep::Calls {
                    from, to, count, ..
                } => Some((*from, *to, *count)),
                _ => None,
            })
            .collect();
        assert_eq!(ranges, [(0, 1, 1), (2, 4, 2)]);
        assert!(
            matches!(folded[1], AgentStep::Message { .. }),
            "the words stay where they were said",
        );
    }

    /// A `Write` call's first argument is the whole file it wrote. Unclipped, that preview crossed
    /// the wire in place of the calls it was standing in for — 12 KB to fill a line the box
    /// truncates at a couple of hundred pixels.
    #[test]
    fn a_preview_is_cut_before_it_can_be_bigger_than_what_it_replaced() {
        let long = "x".repeat(10_000);
        let input = serde_json::json!({ "content": long }).to_string();
        let preview = AgentStep::preview_of(&input);
        assert!(
            preview.chars().count() <= AgentStep::PREVIEW + 1,
            "{}",
            preview.len()
        );
        assert!(preview.ends_with('\u{2026}'));
    }

    /// Counts are append-only, which is what lets a server watching a conversation count each turn
    /// once instead of re-counting the lot every second. Adding in two goes must land where adding
    /// in one does, or the incremental path quietly reports a different conversation.
    #[test]
    fn counting_a_transcript_in_two_halves_lands_where_counting_it_whole_does() {
        let turn = |seq: usize, role: &str, steps: Vec<AgentStep>| AgentTurn {
            role: role.to_string(),
            text: "said".to_string(),
            seq,
            at: 1_000 + seq as u64,
            pending: false,
            queued: false,
            mode: QueueMode::Regular,
            images: Vec::new(),
            steps,
            metrics: None,
            markers: Vec::new(),
            reactions: Vec::new(),
        };
        let turns = vec![
            turn(0, "user", Vec::new()),
            turn(
                1,
                "assistant",
                vec![
                    tool("Bash", "{}", AgentToolStatus::Ok),
                    tool("Edit", "{}", AgentToolStatus::Error),
                ],
            ),
            turn(2, "user", Vec::new()),
            turn(
                3,
                "assistant",
                vec![tool("Bash", "{}", AgentToolStatus::Ok)],
            ),
        ];

        let whole = AgentChatStats::of(&turns);
        let mut halves = AgentChatStats::default();
        halves.add(&turns[..2]);
        halves.add(&turns[2..]);
        halves.finish();

        assert_eq!(whole, halves);
        assert_eq!(whole.tools, 3);
        assert_eq!(whole.by_tool[0].tool, "Bash", "most used first");
        assert_eq!(whole.by_tool[0].calls, 2);
        assert_eq!(
            whole.failed.len(),
            1,
            "and the one that failed is somewhere to go"
        );
        assert_eq!((whole.failed[0].turn, whole.failed[0].step), (1, 1));
    }

    /// Everything the grant field shows an operator is a family something enforces.
    ///
    /// Runs without the `server` feature — the wasm frontend builds this crate that way, and this
    /// is the half of the pin that a bare `cargo test -p adi-webapp-api` can still make.
    #[test]
    fn the_grant_placeholder_only_offers_families_that_are_enforced() {
        let offered: Vec<&str> = GRANT_PLACEHOLDER
            .split(|c: char| c.is_whitespace() || c == ',')
            .filter(|word| word.contains(':'))
            .map(|word| word.split(':').next().unwrap_or_default())
            .collect();
        assert!(
            !offered.is_empty(),
            "{GRANT_PLACEHOLDER:?} offers no grant at all"
        );
        for family in &offered {
            assert!(
                ENFORCED_GRANT_FAMILIES.contains(family),
                "the grant field offers `{family}:`, which nothing enforces"
            );
        }
    }

    /// The other half: the list this crate advertises is exactly the list `adi-mesh` acts on.
    ///
    /// Behind the `server` feature because that is where `adi-mesh` is in the graph at all. It
    /// runs under `cargo test --workspace` (adi-app turns the feature on), which is the gate that
    /// matters — a family that starts being enforced, or stops, fails here rather than drifting.
    #[cfg(feature = "server")]
    #[test]
    fn the_advertised_families_are_the_ones_adi_mesh_enforces() {
        use adi_mesh::fleet::Grant;
        use std::str::FromStr as _;

        assert_eq!(
            ENFORCED_GRANT_FAMILIES,
            Grant::ENFORCED_FAMILIES,
            "the operator-facing list and the enforcement path disagree"
        );

        // Not a comparison of two constants that were copied from each other: ask real grants.
        for (raw, enforced) in [
            ("http:*", true),
            ("http:nosh", true),
            ("tcp:127.0.0.1:22", false),
            ("ctl:read", false),
        ] {
            let grant = Grant::from_str(raw).expect("a grant that must still parse");
            assert_eq!(grant.is_enforced(), enforced, "{raw}");
            assert_eq!(
                ENFORCED_GRANT_FAMILIES.contains(&grant.family()),
                enforced,
                "{raw} is advertised out of step with what enforces it"
            );
        }
    }

    #[test]
    fn event_step_serializes_as_kind_event_and_compacts_into_tool_folds() {
        let ev = AgentStep::Event {
            name: "Agent reviewer started".into(),
            event_type: "agent.started".into(),
            metadata: serde_json::json!({ "agent": "reviewer", "run_id": "r1" }),
        };
        let wire = serde_json::to_value(&ev).expect("serialize");
        assert_eq!(wire["kind"], "event");
        assert_eq!(wire["name"], "Agent reviewer started");
        assert_eq!(wire["type"], "agent.started");
        assert_eq!(wire["metadata"]["agent"], "reviewer");
        assert_eq!(wire["metadata"]["run_id"], "r1");
        assert!(
            ev.in_run(),
            "non-hidden events compact into tool runs by default"
        );

        let steps = vec![
            AgentStep::Tool {
                name: "Bash".into(),
                input: "adi-mono agents run reviewer".into(),
                status: AgentToolStatus::Ok,
                output: String::new(),
            },
            ev.clone(),
            AgentStep::Tool {
                name: "Read".into(),
                input: "lib.rs".into(),
                status: AgentToolStatus::Ok,
                output: String::new(),
            },
        ];
        let folded = fold_steps(steps.clone());
        assert_eq!(folded.len(), 1, "single compacted run: {folded:?}");
        assert!(matches!(
            &folded[0],
            AgentStep::Calls { from: 0, to: 3, count: 3, tools, .. }
            if tools == &["Bash", "Agent", "Read"]
        ));

        // Explicit visible rule still splits the run into tool run, event, tool run.
        let split = fold_steps_with(steps, |event_type| event_type == "agent.started");
        assert_eq!(split.len(), 3, "tool run, event, tool run: {split:?}");
        assert!(matches!(split[0], AgentStep::Calls { count: 1, .. }));
        assert_eq!(split[1], ev);
        assert!(matches!(split[2], AgentStep::Calls { count: 1, .. }));
    }

    #[test]
    fn non_hidden_events_compact_into_one_actions_group_by_default() {
        let ev = |name: &str, event_type: &str| AgentStep::Event {
            name: name.into(),
            event_type: event_type.into(),
            metadata: serde_json::Value::Null,
        };
        let turn_started = ev("Turn started", "turn.started");
        let agent_started = ev("Agent reviewer started", "agent.started");
        let task_created = ev("Task T-1 created", "task.created");
        let kb_created = ev("Knowledge note added", "knowledge.created");
        let kb_deleted = ev("Knowledge note deleted", "knowledge.deleted");

        let steps = vec![
            turn_started,
            tool("mcp__adi__PyCode", "{}", AgentToolStatus::Ok),
            tool("mcp__adi__PyCode", "{}", AgentToolStatus::Ok),
            ev("Waiting on adi.agents.run.finished", "await.registered"),
            agent_started,
            tool("Bash", "{}", AgentToolStatus::Ok),
            task_created,
            ev("Workflow nightly started", "workflow.started"),
            kb_created,
            kb_deleted,
        ];

        let folded = fold_steps(steps);
        assert_eq!(folded.len(), 1, "unexpected folded shape: {folded:?}");
        assert!(matches!(
            &folded[0],
            AgentStep::Calls { from: 0, to: 10, count: 10, tools, .. }
            if tools == &["Turn started", "mcp__adi__PyCode", "Waiting", "Agent", "Bash", "Task", "Workflow", "Knowledge"]
        ));
    }

    #[test]
    fn fold_steps_with_honors_custom_visibility_selection() {
        let waiting = AgentStep::Event {
            name: "Waiting on build".into(),
            event_type: "await.registered".into(),
            metadata: serde_json::Value::Null,
        };
        let steps = vec![
            tool("Bash", "{}", AgentToolStatus::Ok),
            waiting.clone(),
            tool("Read", "{}", AgentToolStatus::Ok),
        ];
        // When the caller marks await.registered visible, it breaks the fold instead of compacting.
        let custom = fold_steps_with(steps, |event_type| event_type == "await.registered");
        assert_eq!(custom.len(), 3);
        assert_eq!(custom[1], waiting);

        let rules = vec!["agent.".to_string(), "await.registered".to_string()];
        assert!(matches_visible_events("agent.started", &rules));
        assert!(matches_visible_events("await.registered", &rules));
        assert!(!matches_visible_events("task.created", &rules));
        assert!(!matches_visible_events("await.other", &rules));
    }

    #[test]
    fn hidden_events_are_omitted_without_splitting_runs_or_counting() {
        let ev = |name: &str, event_type: &str| AgentStep::Event {
            name: name.into(),
            event_type: event_type.into(),
            metadata: serde_json::Value::Null,
        };
        assert_eq!(
            default_event_visibility("agent.stopped"),
            EventVisibility::Hidden
        );
        assert_eq!(
            default_event_visibility("agent.updated"),
            EventVisibility::Hidden
        );
        assert_eq!(
            default_event_visibility("agent.started"),
            EventVisibility::Compacted
        );

        let steps = vec![
            ev("Agent helper updated", "agent.updated"),
            tool("mcp__adi__PyCode", "{}", AgentToolStatus::Ok),
            ev("Agent helper stopped", "agent.stopped"),
            tool("Bash", "{}", AgentToolStatus::Ok),
            ev("Agent helper stopped again", "agent.stopped"),
        ];
        let folded = fold_steps(steps);
        assert_eq!(
            folded.len(),
            1,
            "hidden events should not split runs: {folded:?}"
        );
        assert!(matches!(
            &folded[0],
            AgentStep::Calls { from: 1, to: 4, count: 2, tools, .. }
            if tools == &["mcp__adi__PyCode", "Bash"]
        ));

        // A turn containing only hidden events folds to empty.
        assert!(fold_steps(vec![ev("Agent stopped", "agent.stopped")]).is_empty());

        // Tool calls can also be hidden completely or shown standalone via visible/hidden rules.
        let hidden_tools = fold_steps_with_step_visibility(
            vec![
                tool("mcp__adi__PyCode", "{}", AgentToolStatus::Ok),
                ev("Waiting on build", "await.registered"),
            ],
            |step| resolve_step_visibility(step, None, Some(&["tool.call".to_string()])),
        );
        assert!(matches!(
            hidden_tools.as_slice(),
            [AgentStep::Calls { from: 1, to: 2, count: 1, tools, .. }]
            if tools == &["Waiting"]
        ));

        let visible_tools = fold_steps_with_step_visibility(
            vec![tool("Bash", "{}", AgentToolStatus::Ok)],
            |step| resolve_step_visibility(step, Some(&["tool.call".to_string()]), None),
        );
        assert!(
            matches!(visible_tools.as_slice(), [AgentStep::Tool { name, .. }] if name == "Bash")
        );
    }

    #[test]
    fn session_status_labels_folded_actions_without_inflating_count_and_resets_per_group() {
        let status = |text: &str| AgentStep::Event {
            name: text.into(),
            event_type: "session.status".into(),
            metadata: serde_json::Value::Null,
        };
        assert_eq!(
            default_event_visibility("session.status"),
            EventVisibility::Hidden
        );

        let steps = vec![
            status("Читаю код"),
            tool("Read", "{}", AgentToolStatus::Ok),
            status("Собираю adi-app"),
            tool("Bash", "{}", AgentToolStatus::Ok),
            AgentStep::Message {
                text: "Промежуточный ответ".into(),
            },
            tool("Bash", "{}", AgentToolStatus::Ok),
            status("Проверяю"),
            status(""),
            tool("Read", "{}", AgentToolStatus::Ok),
        ];

        let folded = fold_steps(steps);
        assert_eq!(folded.len(), 3, "unexpected folded shape: {folded:?}");
        assert!(matches!(
            &folded[0],
            AgentStep::Calls {
                from: 1,
                to: 4,
                count: 2,
                tools,
                status_text: Some(text),
                ..
            } if tools == &["Read", "Bash"] && text == "Собираю adi-app"
        ));
        assert!(matches!(&folded[1], AgentStep::Message { text } if text == "Промежуточный ответ"));
        assert!(matches!(
            &folded[2],
            AgentStep::Calls {
                from: 5,
                to: 9,
                count: 2,
                tools,
                status_text: None,
                ..
            } if tools == &["Bash", "Read"]
        ));

        // A status event with no preceding actions before a message does not leak past the message.
        let isolated = fold_steps(vec![
            status("Stale"),
            AgentStep::Message { text: "Hi".into() },
            tool("Bash", "{}", AgentToolStatus::Ok),
        ]);
        assert!(matches!(
            &isolated[1],
            AgentStep::Calls {
                status_text: None,
                ..
            }
        ));
    }

    #[test]
    fn reply_to_run_defaults_mode_to_asap_and_honors_explicit_regular() {
        let omitted: ReplyToRun =
            serde_json::from_str(r#"{"name":"agent","run_id":"r1","message":"hi"}"#).unwrap();
        assert_eq!(omitted.mode, QueueMode::Asap);

        let regular: ReplyToRun = serde_json::from_str(
            r#"{"name":"agent","run_id":"r1","message":"hi","mode":"regular"}"#,
        )
        .unwrap();
        assert_eq!(regular.mode, QueueMode::Regular);

        let asap: ReplyToRun =
            serde_json::from_str(r#"{"name":"agent","run_id":"r1","message":"hi","mode":"asap"}"#)
                .unwrap();
        assert_eq!(asap.mode, QueueMode::Asap);
    }
}
