use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use super::*;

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
