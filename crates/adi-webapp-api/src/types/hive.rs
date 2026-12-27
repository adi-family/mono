use serde::{Deserialize, Serialize};

use super::*;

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
