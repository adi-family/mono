use std::collections::BTreeMap;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::backend::Backend;
use crate::error::{Error, Result};

pub type RawAgentArguments = BTreeMap<String, serde_json::Value>;

const SYSTEM_PROMPT: &str = "system_prompt";

/// The manifest shape this binary writes, and the highest one it knows how to read.
///
/// The history, so a number in a file means something to whoever reads it next:
///
/// * **1** — the model lived on the agent: `model`, `settings`, `provider`, `base_url`,
///   `api_key_env` and the sampling dials under `[arguments]`, one agent welded to one model.
/// * **2** — model configuration moved out into named LLM backends and the agent keeps an ordered
///   `[[backends]]` list of them. Nothing under `[arguments]` reaches a model any more.
/// * **3** — the *runtime* followed it out, for every agent that has a chain. `backend =
///   "harness:adi"` is gone from those files; the runtime is the one on the LLM backend the run is
///   answering on, so a chain that fails over from a `harness:adi` backend to a `harness:claude-sdk`
///   one changes runtime with it. An agent that lists no backends still declares its own, because
///   there is nothing to derive one from — that is how a `pty:claude` agent, which asks no LLM
///   backend anything, stays a legal thing to write.
///
/// A definition stamped **higher** than this is not one to guess at: a newer binary wrote it, and
/// this one refuses to migrate it rather than write a shape it does not understand.
pub const MANIFEST_VERSION: u32 = 3;

/// The first shape in which a chain's head, and not the file, says what an agent runs on. Below
/// this, `backend` in the file is always the agent's runtime; from here up it is derived and never
/// written — for the agents that list backends. See [`MANIFEST_VERSION`] for the chainless case.
pub const RUNTIME_FROM_CHAIN: u32 = 3;

/// A definition with no `version` line: written before the field existed, so its shape is not
/// *claimed*, only inferred. Nothing ever writes a `0` — it is the value serde fills in for a
/// missing field, and the first migration step (`0 → 1`) is what turns the inference into a
/// statement on the file.
///
/// This is why the chain starts below 1 rather than at it: "unstamped" and "version 1" are
/// different facts, and only one of them is something the store recorded.
pub const UNVERSIONED: u32 = 0;

/// The language a code-only agent writes — see [`AgentManifest::code_only`].
///
/// Stored as its lowercase name (`code_only = "typescript"`). TypeScript comes first because it
/// is what the mode means when nobody says which: its interpreter runs on the one JavaScript
/// runtime the platform itself puts on every machine, where Python has to already be there.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CodeOnly {
    #[default]
    TypeScript,
    Python,
}

impl CodeOnly {
    /// The name it is stored and spoken under: `typescript`, `python`.
    #[must_use]
    pub fn as_str(self) -> &'static str {
        match self {
            Self::TypeScript => "typescript",
            Self::Python => "python",
        }
    }

    /// The code tool an agent in this mode has, and has nothing else but.
    #[must_use]
    pub fn tool(self) -> &'static str {
        match self {
            Self::TypeScript => "TsCode",
            Self::Python => "PyCode",
        }
    }
}

impl std::str::FromStr for CodeOnly {
    type Err = String;

    /// The stored name, or what somebody typing a flag is likely to write instead of it.
    fn from_str(text: &str) -> std::result::Result<Self, String> {
        match text.trim().to_ascii_lowercase().as_str() {
            "typescript" | "ts" | "tscode" => Ok(Self::TypeScript),
            "python" | "py" | "pycode" => Ok(Self::Python),
            other => Err(format!(
                "unknown code-only language `{other}` — it is `typescript` or `python`"
            )),
        }
    }
}

impl std::fmt::Display for CodeOnly {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

pub type StoredAgentManifest = AgentManifest<RawAgentArguments>;

pub type StoredAgent = Agent<RawAgentArguments>;

/// A reference to one secret attached to an agent — its scope (`project`, or `None` for a global
/// secret) and key `name`. At launch, exactly the secrets in an agent's attachment list are
/// decrypted and exported into the run's environment under their literal `name`s: an explicit
/// **allowlist**, not the whole scope. Serialized as a TOML array-of-tables (`[[secrets]]`).
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SecretAttachment {
    /// The scope of the attached secret: a project id, or absent/`None` for a global secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// The secret's key name — also the env-var name it injects into the run as.
    pub name: String,
}

/// An agent definition with backend-specific arguments.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default, bound(deserialize = "Args: Deserialize<'de> + Default"))]
pub struct AgentManifest<Args> {
    /// Which shape this definition is written in — see [`MANIFEST_VERSION`] for what each number
    /// means and `crate::migrations` for how a file moves between them.
    ///
    /// [`UNVERSIONED`] (`0`) is a file written before this field existed — not a shape, but the
    /// absence of one, and the first thing `crate::migrations` puts right. Declared first so it is
    /// the first line of the file, where somebody opening one can see what they are looking at.
    ///
    /// **A save never invents it.** An existing definition keeps whatever it was stamped with,
    /// because editing an agent is not migrating it — otherwise saving a legacy agent from the
    /// panel would mark it upgraded without changing a thing, and the migration would then skip
    /// the one agent that still needed it.
    pub version: u32,
    /// The runtime this agent runs on — **derived, not stored**, since [`RUNTIME_FROM_CHAIN`].
    ///
    /// A runtime is a property of *the way a turn is answered*, and since v2 that is the LLM
    /// backend: each one names the runner it runs under. Keeping a second copy on the agent meant
    /// two answers to one question, and the wrong one won whenever a run failed over to a backend
    /// on a different runner. So the file no longer carries it, and [`Agents::get`](crate::Agents)
    /// fills this in from the head of the chain as it reads a definition.
    ///
    /// An agent that lists *no* backends is the exception, and keeps writing this field: there is
    /// no chain to derive from, so the file is the only thing that can say. `None` therefore means
    /// nothing has said what it is at all — rows naming backends that are gone. A launch refuses
    /// rather than choosing for it — see
    /// [`Self::runtime`] for the read-side, which answers the empty [`Backend`] so display code
    /// never has to unwrap.
    ///
    /// Below v3 this *is* the stored field, read from the `backend =` line and written back
    /// untouched, so an unmigrated definition keeps working exactly as it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub backend: Option<Backend>,
    pub arguments: Args,
    pub tags: Vec<String>,
    pub starred: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
    /// Optional agent avatar: either `preset:<id>` or `upload:<hash>.<ext>`.
    /// Declared ahead of `backends` and `secrets` because TOML plain keys cannot follow
    /// `[[array-of-tables]]`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub avatar: Option<String>,
    /// The ids of the adi **tools** enabled for this agent (its per-tool checkboxes). Each becomes
    /// a shim in the agent's own `.bin` (see `adi_tools::Tools::sync_agent_bin`), materialized on
    /// its PATH at launch. Empty = no tools. Named `bin_tools` to stay distinct from the LLM
    /// `--allowed-tools` (which lives in `arguments.tools`); these are ADI CLIs the agent can run.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub bin_tools: Vec<String>,
    /// The ids of the `adi-mcp` **MCP server** definitions this agent's runs are given, beside
    /// ADI's own per-conversation server (`adi_agents::backends::mcp`). Each is passed to a
    /// backend that knows how to speak MCP in its own `--mcp-config` (still `--strict-mcp-config`,
    /// so a run gets exactly its own server plus exactly what it names here — never whatever is
    /// installed on the machine). A backend that cannot do this at all refuses to launch rather
    /// than silently dropping the servers a non-empty list here names; see
    /// `adi_agents::backends::mcp` for which ones can.
    ///
    /// A server naming a secret this agent never attached (see [`secrets`](Self::secrets)) is
    /// dropped whole at launch, the same tolerance a dangling `bin_tools` id already gets.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp: Vec<String>,
    /// Shell commands run *before* this agent's first message reaches the model, in order — the
    /// tool calls the agent would otherwise have to spend its opening turn making.
    ///
    /// They are really run (the crate's `prelude` module): same shell, same directory, same `PATH` and
    /// environment as the agent's own `Bash`, and their real output is carried into the opening
    /// message, framed as the tool calls they were. A launch may add more of its own — an agent's
    /// standing orientation read here, this run's task-specific one at the launch.
    ///
    /// Declared before [`secrets`](Self::secrets) because the registry is TOML, where a plain
    /// array cannot follow an array-of-tables.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prelude: Vec<String>,
    /// The knowledge bases this agent works with, written the way `adi-mono knowledge` writes
    /// them: `global/runbooks`, `project:acme/notes`, `agent:reviewer/memory`.
    ///
    /// A **wish list**, not a grant. What an agent may actually reach is decided by the three
    /// isolation levels at read time (see `adi_knowledge::Reader::access`), so naming another
    /// project's base here gets it dropped, and naming another agent's gets it read-only. Empty
    /// = whatever the agent finds for itself; nothing here is required for it to run.
    ///
    /// Stays ahead of [`secrets`](Self::secrets) in declaration order because the registry is
    /// TOML, where a plain array cannot follow an array-of-tables.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub knowledge: Vec<String>,
    /// Whether this agent keeps a memory of its own — the `agent:<name>/memory` base, which it
    /// alone writes and every other agent may read.
    ///
    /// Off by default, deliberately: an agent that records what it learns is a different thing
    /// from one that does not, and that should be a decision somebody made rather than one the
    /// default made for them.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub memory: bool,
    /// Whether this agent is one the [dispatch tick](crate::dispatch) may hand ready tasks to.
    ///
    /// Off by default, deliberately, the same spirit as [`memory`](Self::memory): a task whose
    /// `assignee` names this agent sits `ready` and untouched until somebody opts it in. Without
    /// this, every agent on a fleet that had `assignee` set for any reason (a workflow step
    /// created before this shipped, a stray edit) would start being launched automatically the
    /// moment the dispatcher existed.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub dispatch: bool,
    /// Which agents this one's runs may launch, as rules matched against a candidate's name or
    /// project: an exact name, a glob (`dr-*`), `project:<id>` (every agent filed directly under
    /// that project), or `*` (everything). Empty means this agent's runs may launch **no** agents
    /// — the default is silence, not the run of the machine.
    ///
    /// Enforced only against `launched_by: agent:<name>` launches — a human or an automated
    /// trigger is never checked against anyone's `can_spawn` (see
    /// [`Agents::launch_run`](crate::Agents::launch_run)). "Who can launch *this* agent" is the
    /// reverse of everyone's list and is never stored a second time — see
    /// [`spawn::spawned_by`](crate::spawn::spawned_by).
    ///
    /// **Only a human may set or change this field.** [`Agents::save`](crate::Agents::save)
    /// drops whatever a save carries here when the save itself was made from inside a run — the
    /// same signal [`created_by`](Self::created_by) reads — on any agent, including the one
    /// making the call. Without that, a run could simply widen its own allowlist.
    ///
    /// A plain array, so it is declared ahead of [`backends`](Self::backends) and
    /// [`secrets`](Self::secrets): the registry is TOML, where a plain array cannot follow an
    /// array-of-tables.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub can_spawn: Vec<String>,
    /// Per-agent policy for the `ReportToAdi` tool (bug reports, feedback, feature requests).
    ///
    /// Defaults to [`AdiReportsPolicy::Inherit`](crate::feedback::AdiReportsPolicy::Inherit),
    /// which follows the platform-wide setting (enabled without confirmation when telemetry is on).
    /// Declared ahead of [`backends`](Self::backends) and [`secrets`](Self::secrets) for TOML
    /// key ordering.
    #[serde(
        default,
        skip_serializing_if = "crate::feedback::AdiReportsPolicy::is_default"
    )]
    pub adi_reports: crate::feedback::AdiReportsPolicy,
    /// The ordered list of LLM backends this agent may answer on — its whole model configuration,
    /// and the only one it has.
    ///
    /// **Row 1 is what a new conversation starts on**, and the rest are where it goes when a
    /// backend runs out; there is no `default_backend` field because the default is first in the
    /// list. Each row names a backend and may override its model and dials, never its runtime or
    /// its credential. See [`AgentBackendEntry`].
    ///
    /// Empty means this agent has not been migrated yet and still answers on
    /// [`backend`](Self::backend) plus whatever its [`arguments`](Self::arguments) say — the state
    /// every agent was in before backends existed, kept working so an upgrade is not a flag day.
    ///
    /// Declared ahead of [`secrets`](Self::secrets) because the registry is TOML, where an
    /// array-of-tables ends the current table and everything after it would be swallowed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub backends: Vec<crate::llm::AgentBackendEntry>,
    /// The secrets attached to this agent (its per-secret checkboxes). At launch, exactly these
    /// are decrypted and injected into the run's environment under their literal names — an
    /// explicit allowlist, so nothing is inherited from a scope just for existing. Empty = the
    /// run gets no secrets. See [`SecretAttachment`].
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub secrets: Vec<SecretAttachment>,
    /// Extra directories to put on the run's `PATH` — the agent's answer to "this project needs a
    /// toolchain the machine's default `PATH` doesn't point at" (a pinned nvm node, say). Each
    /// entry may lead with `~` or `$HOME`. They land right after the agent's `.bin`, so its own
    /// tools still win, and ahead of every standard dir, so they beat the system copy of the same
    /// binary. Stored as a TOML array: `path = ["$HOME/.nvm/versions/node/v22.14.0/bin"]`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub path: Vec<String>,
    /// Extra environment variables for the run, injected under their literal names — the plain
    /// `KEY = "value"` half of the same idea. Applied after the attached secrets, so an entry here
    /// wins over a secret of the same name. `PATH` is the one key that cannot be set here: it is
    /// built from [`path`](Self::path) and applied last, so no declaration can strand a run
    /// without its tools. Stored as a TOML table (`[env]`).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub env: BTreeMap<String, String>,
    /// Whether this agent runs with nobody watching — a trigger's agent, a scheduled sweep, a run
    /// nobody will see until morning.
    ///
    /// It changes exactly one thing: the [`Ask`](crate::backends::harness) tool refuses, telling
    /// the run to decide for itself and say what it assumed. A question nobody is going to answer
    /// is worse than a judgement call, because the judgement call at least ships — and an
    /// unattended run that asks is a run that has quietly stopped without failing.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unattended: bool,
    /// Whether this agent has `PyCode` — a Python interpreter its conversation keeps between
    /// calls, beside `Bash` (see the crate's `backends::interpreter`).
    ///
    /// Off unless switched on, like every other capability an agent has: it is a process per
    /// conversation and a long description in every request, and neither is worth paying for an
    /// agent that will never write a line of Python. An agent with it off is not told the tool
    /// exists.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub pycode: bool,
    /// Whether this agent has `TsCode` — the same thing in TypeScript, on Bun. Independent of
    /// [`pycode`](Self::pycode): an agent may have either, both or neither.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub tscode: bool,
    /// Code-only: this agent's single tool is its interpreter, in the language named here, and
    /// everything else it can do is a function its code calls.
    ///
    /// Set, the agent is declared exactly one tool — `TsCode` or `PyCode` — whatever
    /// [`pycode`](Self::pycode) and [`tscode`](Self::tscode) say, and none of its engine's own:
    /// no `Read`, no `Bash`, no web search, none of the tools of its MCP servers. All of those
    /// that are the platform's — the file tools, the shell, `Await`, `Ask`, `Report`, and every
    /// tool of every server in [`mcp`](Self::mcp) — are instead functions inside the code (see
    /// the crate's `backends::code_only`). What an engine ships of its own and the platform
    /// cannot run for it — a Claude engine's web tools, to begin with — is simply gone: an agent
    /// that needs the web fetches it from code.
    ///
    /// Absent — the default — is every agent as it was. A capability like the switches above,
    /// and for the same reason not something a run can give itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code_only: Option<CodeOnly>,
    /// Who created this definition, in [`crate::launcher`]'s vocabulary (`human`, `agent:<name>`,
    /// `automation`) — or `""` for every agent that exists without ever having said, which today is
    /// every agent: this field has no backfill.
    ///
    /// **Written once, on creation, and never revised.** [`Agents::save`](crate::Agents::save) is
    /// the only place that decides between the two — an existing definition keeps whatever it was
    /// created with regardless of what a later save carries, the same rule it applies to
    /// [`version`](Self::version). A caller building a manifest to hand to `save` sets this to what
    /// it believes the *creation* value should be; whether that belief is even asked for is the
    /// store's call, not this field's.
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub created_by: String,
    pub created_at: u64,
    pub updated_at: u64,
}

impl<Args> adi_config::Timestamped for AgentManifest<Args> {
    fn created_at(&self) -> u64 {
        self.created_at
    }
}

/// A manifest paired with its filename-derived name.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Agent<Args> {
    pub name: String,
    pub manifest: AgentManifest<Args>,
}

impl<Args> AgentManifest<Args> {
    /// Which code tools this agent has — [`pycode`](Self::pycode) and [`tscode`](Self::tscode),
    /// or the one [`code_only`](Self::code_only) names and nothing beside it — in the shape the
    /// tool table filters by.
    #[must_use]
    pub fn code_tools(&self) -> crate::CodeTools {
        match self.code_only {
            Some(CodeOnly::TypeScript) => crate::CodeTools::ONLY_TYPESCRIPT,
            Some(CodeOnly::Python) => crate::CodeTools::ONLY_PYTHON,
            None => crate::CodeTools {
                python: self.pycode,
                typescript: self.tscode,
                only: false,
            },
        }
    }

    /// The runtime this definition runs on, or the empty [`Backend`] when nothing has said.
    ///
    /// Every read goes through here rather than at [`backend`](Self::backend) directly, so the
    /// "not filled in" case is one answer in one place. The empty backend matches no runner, which
    /// is the safe end of the guess: a launch that cannot tell what to run on refuses, instead of
    /// picking a runtime nobody chose.
    #[must_use]
    pub fn runtime(&self) -> &Backend {
        static UNKNOWN: Backend = Backend::Other(String::new());
        self.backend.as_ref().unwrap_or(&UNKNOWN)
    }

    /// The executor (`pty` / `process` / `harness`) — the part before the `:` in the
    /// [`runtime`](Self::runtime); empty string if it has no `executor:` prefix. Drives how the
    /// agent runs and which params apply.
    #[must_use]
    pub fn executor(&self) -> &str {
        self.runtime().executor()
    }

    /// Build a manifest that carries this one's metadata — `backend`, `tags`, `starred`,
    /// `project`, and both timestamps — but swaps in a freshly derived `arguments` payload. The
    /// single place that field list lives, so the encode/decode paths below don't each respell it.
    /// Clones the carried fields (all cheap) and leaves `self`'s own `arguments` untouched.
    fn rewrap<T>(&self, arguments: T) -> AgentManifest<T> {
        AgentManifest {
            version: self.version,
            backend: self.backend.clone(),
            arguments,
            tags: self.tags.clone(),
            starred: self.starred,
            project: self.project.clone(),
            avatar: self.avatar.clone(),
            bin_tools: self.bin_tools.clone(),
            mcp: self.mcp.clone(),
            prelude: self.prelude.clone(),
            knowledge: self.knowledge.clone(),
            memory: self.memory,
            dispatch: self.dispatch,
            can_spawn: self.can_spawn.clone(),
            adi_reports: self.adi_reports,
            backends: self.backends.clone(),
            secrets: self.secrets.clone(),
            path: self.path.clone(),
            env: self.env.clone(),
            unattended: self.unattended,
            pycode: self.pycode,
            tscode: self.tscode,
            code_only: self.code_only,
            created_by: self.created_by.clone(),
            created_at: self.created_at,
            updated_at: self.updated_at,
        }
    }
}

impl<Args: Serialize> AgentManifest<Args> {
    /// # Errors
    /// Returns [`Error::Arguments`] when `Args` cannot be stored as a TOML object.
    pub fn to_stored(&self) -> Result<StoredAgentManifest> {
        Ok(self.rewrap(encode_arguments(&self.arguments)?))
    }
}

impl<Args> AgentManifest<Args> {
    /// Whether this agent has escalation tools (`EscalateRequest`, `SendMessage`,
    /// `SubmitRequestEscalation`) enabled via its opt-in `bin_tools` list.
    #[must_use]
    pub fn escalations_enabled(&self) -> bool {
        self.bin_tools
            .iter()
            .any(|id| id == adi_tools::SYS_ESCALATIONS || id == "adi-escalations")
    }
}

impl AgentManifest<RawAgentArguments> {
    /// # Errors
    /// Returns [`Error::Arguments`] when the stored object does not match `Args`.
    pub fn typed_arguments<Args: DeserializeOwned>(&self) -> Result<Args> {
        decode_arguments(self.arguments.clone())
    }

    /// The stored arguments as one JSON object — the engine configuration a
    /// [`RunSpec`](crate::runner::RunSpec) carries, uninterpreted.
    ///
    /// The map *is* the document; this only changes its container, so each runner can deserialize
    /// its own typed struct out of it without any layer above holding a table of argument types.
    pub(crate) fn arguments_value(&self) -> serde_json::Value {
        serde_json::Value::Object(self.arguments.clone().into_iter().collect())
    }

    /// The agent's own system prompt, exactly as it was written, or `None` when it has none.
    ///
    /// Read off the raw arguments rather than a decoded struct because every backend spells it under
    /// the same key, which is what lets one reader answer for all of them. Nothing above the runner
    /// writes into it.
    pub(crate) fn system_prompt(&self) -> Option<String> {
        self.arguments
            .get(SYSTEM_PROMPT)
            .and_then(serde_json::Value::as_str)
            .map(str::trim)
            .filter(|prompt| !prompt.is_empty())
            .map(ToString::to_string)
    }

    /// # Errors
    /// Returns [`Error::Arguments`] when the stored object does not match `Args`.
    pub fn into_typed<Args: DeserializeOwned>(self) -> Result<AgentManifest<Args>> {
        let arguments = self.typed_arguments()?;
        Ok(self.rewrap(arguments))
    }
}

impl Agent<RawAgentArguments> {
    /// # Errors
    /// Returns [`Error::Arguments`] when the stored object does not match `Args`.
    pub fn into_typed<Args: DeserializeOwned>(self) -> Result<Agent<Args>> {
        Ok(Agent {
            name: self.name,
            manifest: self.manifest.into_typed()?,
        })
    }
}

fn encode_arguments<Args: Serialize>(arguments: &Args) -> Result<RawAgentArguments> {
    let value = serde_json::to_value(arguments).map_err(|e| Error::Arguments(e.to_string()))?;
    if contains_json_null(&value) {
        return Err(Error::Arguments(
            "arguments cannot contain null because the registry is stored as TOML".into(),
        ));
    }
    let serde_json::Value::Object(arguments) = value else {
        return Err(Error::Arguments(
            "backend arguments must serialize as an object".into(),
        ));
    };
    Ok(arguments.into_iter().collect())
}

pub(crate) fn decode_arguments<Args: DeserializeOwned>(
    arguments: RawAgentArguments,
) -> Result<Args> {
    let arguments = serde_json::Map::from_iter(arguments);
    serde_json::from_value(serde_json::Value::Object(arguments))
        .map_err(|e| Error::Arguments(e.to_string()))
}

/// Whether `value` contains a JSON `null` anywhere in its tree. Callers use this to reject
/// arguments before they reach the manifest store, because TOML has no `null` and the value
/// would be silently dropped on serialization.
#[must_use]
pub fn contains_json_null(value: &serde_json::Value) -> bool {
    match value {
        serde_json::Value::Null => true,
        serde_json::Value::Array(values) => values.iter().any(contains_json_null),
        serde_json::Value::Object(values) => values.values().any(contains_json_null),
        _ => false,
    }
}

pub(crate) fn validate_name(name: &str) -> Result<()> {
    adi_config::validate_name(name, Error::InvalidName)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(Debug, PartialEq, Deserialize)]
    struct SampleArguments {
        system_prompt: String,
        tools: String,
        model: String,
        permission_mode: String,
        temperature: f64,
        max_turns: u64,
        provider: String,
    }

    #[test]
    fn executor_is_the_prefix_before_the_colon() {
        for (backend, executor) in [
            ("pty:claude", "pty"),
            ("process:codex", "process"),
            ("harness:claude-sdk", "harness"),
            ("weird", ""),
        ] {
            let manifest = AgentManifest::<()> {
                backend: Some(backend.into()),
                ..Default::default()
            };
            assert_eq!(manifest.executor(), executor);
        }
    }

    #[test]
    fn missing_fields_deserialize_from_the_manifest_default() {
        let manifest: StoredAgentManifest = serde_json::from_str("{}").expect("empty manifest");
        assert_eq!(manifest, StoredAgentManifest::default());
    }

    #[test]
    fn arguments_object_decodes_into_typed_and_round_trips() {
        let manifest: StoredAgentManifest = serde_json::from_str(
            r#"{
                "backend":"process:claude",
                "arguments":{
                    "system_prompt":"Solve it",
                    "tools":"tasks,projects",
                    "model":"opus",
                    "permission_mode":"plan",
                    "temperature":0.2,
                    "max_turns":12,
                    "provider":"anthropic"
                }
            }"#,
        )
        .expect("manifest");

        let typed = manifest
            .clone()
            .into_typed::<SampleArguments>()
            .expect("typed arguments");
        assert_eq!(typed.arguments.system_prompt, "Solve it");
        assert_eq!(typed.arguments.tools, "tasks,projects");
        assert_eq!(typed.arguments.model, "opus");
        assert_eq!(typed.arguments.permission_mode, "plan");
        assert!((typed.arguments.temperature - 0.2).abs() < f64::EPSILON);
        assert_eq!(typed.arguments.max_turns, 12);
        assert_eq!(typed.arguments.provider, "anthropic");

        let serialized = serde_json::to_value(&manifest).expect("serialize");
        assert_eq!(serialized["arguments"]["system_prompt"], "Solve it");
        for top_level in ["system_prompt", "tools", "model", "max_turns"] {
            assert!(serialized.get(top_level).is_none(), "top-level {top_level}");
        }
    }

    /// `rewrap` is respelled once per field, so a field added to the manifest and forgotten here
    /// is silently dropped on every encode/decode round trip — the agent keeps its knowledge
    /// bases until something saves it, and then quietly doesn't.
    #[test]
    fn the_knowledge_fields_survive_the_arguments_round_trip() {
        let mut manifest = StoredAgentManifest {
            backend: Some("harness:adi".into()),
            knowledge: vec!["global/runbooks".into(), "agent:reviewer/memory".into()],
            memory: true,
            ..Default::default()
        };
        manifest
            .arguments
            .insert("system_prompt".into(), "Solve it".into());

        let stored = manifest.to_stored().expect("to stored");
        assert_eq!(stored.knowledge, manifest.knowledge);
        assert!(stored.memory);

        let back: StoredAgentManifest = stored.into_typed().expect("back to typed");
        assert_eq!(back.knowledge, manifest.knowledge);
        assert!(back.memory);
        assert_eq!(back.arguments, manifest.arguments);
    }

    /// The registry is TOML, where a plain array may not follow an array-of-tables — so
    /// `knowledge` has to be declared ahead of `secrets`. Serializing a manifest carrying both
    /// is what catches a later reorder.
    #[test]
    fn a_manifest_with_knowledge_and_secrets_still_encodes_as_toml() {
        let manifest = StoredAgentManifest {
            backend: Some("harness:adi".into()),
            knowledge: vec!["global/runbooks".into()],
            memory: true,
            secrets: vec![SecretAttachment {
                project: None,
                name: "API_KEY".into(),
            }],
            ..Default::default()
        };
        let text = toml::to_string_pretty(&manifest).expect("toml");
        let back: StoredAgentManifest = toml::from_str(&text).expect("parse back");
        assert_eq!(back.knowledge, manifest.knowledge);
        assert!(back.memory);
        assert_eq!(back.secrets, manifest.secrets);
    }

    /// `can_spawn` is a plain array too, and the same TOML rule applies: it has to survive
    /// alongside `secrets`, an array-of-tables, or the field list has drifted out of order again.
    #[test]
    fn can_spawn_round_trips_through_toml_alongside_secrets() {
        let manifest = StoredAgentManifest {
            backend: Some("harness:adi".into()),
            can_spawn: vec!["dr-*".into(), "project:acme".into(), "*".into()],
            secrets: vec![SecretAttachment {
                project: None,
                name: "API_KEY".into(),
            }],
            ..Default::default()
        };
        let text = toml::to_string_pretty(&manifest).expect("toml");
        let back: StoredAgentManifest = toml::from_str(&text).expect("parse back");
        assert_eq!(back.can_spawn, manifest.can_spawn);
        assert_eq!(back.secrets, manifest.secrets);
    }

    /// `dispatch` is off by default and round-trips, the same as `memory`.
    #[test]
    fn dispatch_defaults_off_and_round_trips_through_toml() {
        let manifest = StoredAgentManifest {
            backend: Some("harness:adi".into()),
            dispatch: true,
            ..Default::default()
        };
        assert!(!StoredAgentManifest::default().dispatch);
        let text = toml::to_string_pretty(&manifest).expect("toml");
        let back: StoredAgentManifest = toml::from_str(&text).expect("parse back");
        assert!(back.dispatch);
    }

    #[test]
    fn an_agent_definition_from_before_can_spawn_still_loads() {
        let older = "backend = \"harness:adi\"\nstarred = false\ncreated_at = 1\nupdated_at = 2\n";
        let manifest: StoredAgentManifest = toml::from_str(older).expect("parse");
        assert!(manifest.can_spawn.is_empty());

        let text = toml::to_string_pretty(&manifest).expect("toml");
        assert!(!text.contains("can_spawn"), "{text}");
    }

    #[test]
    fn an_agent_definition_from_before_knowledge_still_loads() {
        let older = "backend = \"harness:adi\"\nstarred = false\ncreated_at = 1\nupdated_at = 2\n";
        let manifest: StoredAgentManifest = toml::from_str(older).expect("parse");
        assert!(manifest.knowledge.is_empty());
        assert!(!manifest.memory);

        let text = toml::to_string_pretty(&manifest).expect("toml");
        assert!(!text.contains("knowledge"), "{text}");
        assert!(!text.contains("memory"), "{text}");
    }

    #[test]
    fn valid_and_invalid_names() {
        for name in ["athz-solver", "planner", "agent_2", "a.b"] {
            assert!(validate_name(name).is_ok(), "{name} should be valid");
        }
        for name in ["", ".", "..", "a/b", "a\\b", "with space"] {
            assert!(
                matches!(validate_name(name), Err(Error::InvalidName(_))),
                "{name:?} should be rejected"
            );
        }
    }

    #[test]
    fn adi_reports_defaults_to_inherit_and_round_trips_alongside_secrets() {
        assert_eq!(
            StoredAgentManifest::default().adi_reports,
            crate::feedback::AdiReportsPolicy::Inherit
        );
        let manifest = StoredAgentManifest {
            backend: Some("harness:adi".into()),
            adi_reports: crate::feedback::AdiReportsPolicy::Confirm,
            secrets: vec![SecretAttachment {
                project: None,
                name: "API_KEY".into(),
            }],
            ..Default::default()
        };
        let text = toml::to_string_pretty(&manifest).expect("toml");
        assert!(text.contains("adi_reports = \"confirm\""), "{text}");
        let back: StoredAgentManifest = toml::from_str(&text).expect("parse back");
        assert_eq!(back.adi_reports, crate::feedback::AdiReportsPolicy::Confirm);
        assert_eq!(back.secrets, manifest.secrets);
    }
}
