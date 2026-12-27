use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::*;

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
