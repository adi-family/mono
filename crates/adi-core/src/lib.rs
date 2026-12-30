//! adi-core — the command surface for the adi platform, shared by every frontend.
//! Clients trigger platform commands through this crate instead of owning
//! launchd/config/route logic. The `adi-mono` CLI is a thin argv adapter over this API.

pub mod app;
pub mod bun;
pub mod channels;
mod commands;
pub mod dashboards;
pub mod diagnose;
pub mod dns;
pub mod install;
pub mod launchd;
pub mod mcp_bridge;
pub mod paths;
mod proc;
pub mod projects;
pub mod service;
pub mod status;
pub mod tools;
pub mod update;
pub mod workflows;

pub use app::App;
pub use commands::{Adi, Report, SetupReport};
pub use diagnose::{Bundle as DiagnosticBundle, Diagnose, Error as DiagnoseError};
pub use dns::Dns;
pub use install::Location;
pub use service::{Action, Service, ServiceReport};
pub use update::{RunOutcome, Update, Updater};

pub use adi_update::{Check as UpdateCheck, Error as UpdateError, State as UpdateState};

/// The version this build was cut from — the release tag, via `scripts/version.sh`. Every
/// frontend reports this one number so `adi-mono --version`, the bundle's `Info.plist` and
/// the published manifest can never drift apart.
pub use adi_update::BUILT_VERSION as VERSION;

pub use adi_agents::arguments::{AgentSummaryArguments, mcp_names_in_allowed_tools};
pub use adi_agents::awaits;
pub use adi_agents::goals;
pub use adi_agents::launcher;
/// The LLM backend registry, the shared holds, and the failover that reads them. Re-exported whole
/// rather than item by item: it is one coherent area (a backend, a chain, a hold, a probe) and a
/// caller that needs any of it needs the vocabulary around it.
pub use adi_agents::llm;
/// Bringing stored agent definitions up to the shape this build writes. Re-exported whole for the
/// same reason as [`llm`]: a caller that runs one step needs the plan, the result and the version
/// constants around it.
pub use adi_agents::migrations;
pub use adi_agents::store::{Ask, Goal, GoalClosed, GoalState, SessionRecord, SessionStore, SetBy};
pub use adi_agents::{
    AdiReportsPolicy, Agent, AgentManifest, AgentQuestionAsked, AgentRunFinished, AgentRunIdle,
    AgentRunReported, Agents, Backend, CodeOnly, DEFAULT_MAX_CONCURRENT_RUNS, Error as AgentsError,
    LEASE_CAP_ENV, LEASE_CAP_URL_ENV, Launch, LaunchOptions, MANIFEST_VERSION, RawAgentArguments,
    RunInfo, RunLifecycle, RunLimits, RunOverrides, SecretAttachment, Sent, SpawnPolicy,
    StoredAgent, StoredAgentManifest, UNVERSIONED, contains_json_null,
};
/// Installed software auto-detection, manual entries, and per-category defaults.
pub use adi_config::software;
/// The embedding backend registry — a named, configurable set of ways to turn text into a vector,
/// parallel to [`llm`] but narrower (no holds, no prober).
/// Re-exported whole under a clean name for the same reason `llm` is: a caller reaching for one
/// part of it (`EmbeddingBackends`, `Runtime`, a `CONSUMER_*` name) needs the vocabulary around it.
pub use adi_embeddings as embeddings;

/// The whole platform event catalog — task + agent + channel + workflow events. `adi-channels`
/// is "the lowest crate that can see every producer" for task/agent/channel (see its own
/// `events` module doc for why); `adi-workflows` sits at the same level (depends on `adi-tasks`/
/// `adi-events`, not on `adi-channels`, and isn't depended on by it either), so neither can see
/// both — this facade is the first crate that depends on both and is where the two halves join.
#[must_use]
pub fn event_catalog() -> Vec<adi_events::EventType> {
    adi_channels::event_catalog()
        .into_iter()
        .chain(adi_workflows::event_types())
        .collect()
}

pub use adi_db::{ColumnInfo, Db, DbInfo, Error as DbError, ExecResult, QueryResult, TableInfo};

pub use adi_knowledge::{
    Access as KnowledgeAccess, Base as KnowledgeBase, BaseId, BaseStatus, Error as KnowledgeError,
    Knowledge, KnowledgePatch, KnowledgeStore, NewKnowledge, Reader as KnowledgeReader,
    Scope as KnowledgeScope, resolve_agent_bases,
};

pub use adi_projects::{Error as ProjectsError, Manifest, Project, Projects, Renamed};

pub use projects::{ProjectRenamed, rename_project};

pub use adi_secrets::{
    Error as SecretsError, Missing, Secret, Secrets, UserSecretsPolicy, UserSettings,
    effective_missing,
};

// Project hooks + workspaces are rooted at a project's directory rather than a global
// store, so there is no `Adi` accessor: compose `projects().project_dir(id)` with
// `ProjectHooks::new(dir)` / `Workspaces::new(dir)`.
pub use adi_hooks::{
    Error as HooksError, HOOK_INIT, HOOK_WORKSPACE, Hook, HookRun, HookRunStatus,
    Hooks as ProjectHooks, WorkspaceEntry, WorkspaceKind, WorkspaceStatus, Workspaces,
    hook_template, is_lifecycle, terminal as workspace_terminal,
};

pub use adi_tasks::{
    EffectiveStatus, Error as TasksError, NewTask, TaskComment, TaskPatch, TaskStatus, TaskView,
    Tasks,
};

pub use adi_tools::{
    Error as ToolsError, Manifest as ToolManifest, RunOutput as ToolRunOutput, Tool, Tools,
};

pub use tools::{ToolRenamed, rename_tool};

pub use adi_mcp::{
    BEARER_PREFIX as MCP_BEARER_PREFIX, Error as McpError, Manifest as McpManifest, McpServer,
    McpServers, Transport as McpTransport, Value as McpValue,
};

pub use adi_events::{
    ENVELOPE as EVENT_ENVELOPE, Error as EventsError, Event, EventRecord, EventType, Events,
    LoggedEvent, matches as event_matches, outbox as event_outbox,
};

pub use adi_triggers::{
    Error as TriggersError, Firing, HOOK_SECRET_EXTRA, HOOK_SECRET_REF_EXTRA, HookSecret,
    KIND_BACKGROUND, KIND_EVENT, KIND_WEBHOOK, MigrateError as HookSecretMigrateError,
    Migrated as HookSecretMigrated, RUNTIME_SH, RUNTIME_TS, RunState,
    SUBSCRIBER as EVENT_DISPATCH_SUBSCRIBER, Trigger, TriggerManifest, Triggers, clean_trigger_on,
    default_secret_name as default_hook_secret_name, presets as trigger_presets,
};

pub use adi_workflows::{
    Engine as WorkflowEngine, Error as WorkflowsError, RanAttempt as WorkflowRanAttempt,
    RunRow as WorkflowRun, StartedRun as WorkflowStartedRun, StepKind as WorkflowStepKind,
    StepOutcome as WorkflowStepOutcome, StepRecord as WorkflowStepRecord, TriggerDef,
    WaitingOn as WorkflowWaitingOn, WorkflowListing, WorkflowShape,
};

pub use workflows::{RunStatus as WorkflowRunStatus, run_status as workflow_run_status};

/// The CLI binary name — the single Rust-side source of truth for user-facing messages.
pub const BIN_NAME: &str = "adi-mono";
