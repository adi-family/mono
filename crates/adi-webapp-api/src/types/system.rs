use serde::{Deserialize, Serialize};

use super::*;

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
