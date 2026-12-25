//! The backend definition — one flat object holding everything needed to answer a turn.
//!
//! One file per backend, `llm/backends/<id>.toml`, the id taken from the filename the way an
//! agent's name is (there is no `id` field to drift from what the file is called):
//!
//! ```toml
//! label = "Anthropic — my Claude subscription"
//!
//! runtime  = "pty:claude"                          # the existing Backend enum
//! settings = "~/.claude/settings.anthropic.json"   # the credential
//! model    = "claude-opus-5"
//! context_tokens = 200000
//!
//! params = { effort = "high" }     # the dials
//!
//! [[limit_rules]]
//! match  = "(?i)usage limit reached|5-hour limit"
//! class  = "quota"
//! scope  = "model"
//! resume = "from_message"
//! fixed  = "4h"
//!
//! [probe]
//! model  = "claude-haiku-4-5-20251001"
//! prompt = "ok"
//! ```
//!
//! Everything the agent argument structs already carry splits cleanly in two, and the split is the
//! reason this object is flat rather than a login with a configuration on top: the **connection**
//! facts ([`settings`](LlmBackendManifest::settings), `provider`, `base_url`, `api_key_env`) say
//! *who is paying*, and the **dials** ([`params`](LlmBackendManifest::params)) say how hard it
//! thinks. An agent's row may override the dials and the model. It may never override the
//! connection — wanting a different login means wanting a different backend.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use adi_config::{Config, ConfigFile, Module};

use crate::backend::Backend;
use crate::error::{Error, Result};
use crate::llm::{BACKENDS_DIR, LLM_MODULE};
use crate::{Agents, StoredAgentManifest};

/// The argument keys that name *who is paying*. An agent row's overrides may not contain these:
/// changing one would point a row at a different subscription while still calling it the same
/// backend, and the [hold key](crate::llm::holds::HoldKey) — which is derived from exactly these —
/// would then describe a credential nobody is using.
pub const CREDENTIAL_KEYS: [&str; 4] = ["settings", "provider", "base_url", "api_key_env"];

pub const MODEL_KEY: &str = "model";

/// What a matched error means, and therefore what happens next. The classification — not the regex
/// that produced it — is what decides whether a run reroutes silently or stops and asks, so an
/// error nobody wrote a rule for lands in [`Unknown`](LimitClass::Unknown) and is *surfaced*,
/// never quietly routed around.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LimitClass {
    /// The subscription or credit balance is spent. Hold until `T`, move to the next row, tell the
    /// human in one line.
    Quota,
    /// Too many requests too quickly. A short hold, and one in-place retry before moving.
    Rate,
    /// The credential itself is broken — a dead token, a revoked key. Holds the whole login and
    /// **asks**, because waiting out a cooldown would never fix it.
    Auth,
    /// A blip: a 500, a dropped connection. Retried in place; nothing is held.
    Transient,
    /// Nothing matched. No hold, no reroute — the error is shown to the human as it stands.
    #[default]
    Unknown,
}

impl LimitClass {
    /// Whether this class reroutes on its own, with only a notice. The operator's rule: a usage
    /// limit is the machine's problem, anything else is theirs.
    #[must_use]
    pub fn reroutes_silently(self) -> bool {
        matches!(self, Self::Quota | Self::Rate)
    }

    /// Whether this class records a hold at all. `transient` and `unknown` deliberately do not:
    /// holding on an error nobody classified would take a working backend out of every agent's
    /// chain on the strength of a guess.
    #[must_use]
    pub fn holds(self) -> bool {
        matches!(self, Self::Quota | Self::Rate | Self::Auth)
    }
}

/// How wide a hold spreads.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum HoldScope {
    /// This login *on this model*. An Opus quota leaves the Sonnet backend on the same
    /// subscription untouched — which is the whole reason the hold key carries a model.
    #[default]
    Model,
    /// This login, whatever the model. A dead token or an unreachable endpoint.
    Login,
}

/// Where the "available again at" time comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Resume {
    /// Parse it out of the provider's own words — "resets at 14:00", "try again in 3 hours".
    /// Falls back to [`fixed`](LimitRule::fixed) when the message says nothing parseable.
    #[default]
    FromMessage,
    /// Read the `Retry-After` header.
    RetryAfter,
    /// Always wait [`fixed`](LimitRule::fixed).
    Fixed,
}

/// One rule matching a backend's way of saying "I am out", and what that means.
///
/// Rules are tried in order and the first match wins, so a specific rule belongs above a general
/// one. A backend with no rules can still fail — it simply never produces anything but
/// [`LimitClass::Unknown`], which is the safe direction: it stops and asks rather than rerouting on
/// a guess.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LimitRule {
    /// A regular expression tested against the error text (and, where there is one, the status
    /// line). Spelled `match` in the file, which is a Rust keyword — hence the rename.
    #[serde(rename = "match")]
    pub pattern: String,
    #[serde(default)]
    pub class: LimitClass,
    #[serde(default)]
    pub scope: HoldScope,
    #[serde(default)]
    pub resume: Resume,
    /// The wait used when nothing parseable is found — `"4h"`, `"30m"`, `"90s"`. Absent means
    /// [`DEFAULT_HOLD`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fixed: Option<String>,
}

impl LimitRule {
    /// The fallback wait this rule asks for, in seconds.
    #[must_use]
    pub fn fixed_seconds(&self) -> u64 {
        self.fixed
            .as_deref()
            .and_then(parse_duration)
            .unwrap_or(DEFAULT_HOLD)
    }
}

/// How long a hold lasts when neither the provider's message nor the rule says otherwise. Long
/// enough not to re-trip a five-hour cap every few minutes, short enough that a wrong guess costs
/// one afternoon rather than a day.
pub const DEFAULT_HOLD: u64 = 4 * 60 * 60;

/// The cheap request that asks a held backend whether it is back.
///
/// It exists so that **recovery never costs a chat turn**. A run that discovers a backend has
/// recovered has paid for that discovery with a failed turn; the prober pays instead, with a few
/// tokens on the cheapest model the credential can reach.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Probe {
    /// The model to probe on — cheaper than the backend's own, usually. Absent probes the
    /// backend's [`model`](LlmBackendManifest::model).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// The prompt to send. A couple of tokens; the answer is never read, only the fact of one.
    #[serde(default = "default_probe_prompt")]
    pub prompt: String,
}

impl Default for Probe {
    fn default() -> Self {
        Self {
            model: None,
            prompt: default_probe_prompt(),
        }
    }
}

fn default_probe_prompt() -> String {
    "ok".to_string()
}

/// Which of the two shapes a definition takes. [`Single`](Self::Single) is everything above this
/// line always was: a login, a model, the dials. [`Group`](Self::Group) is new — an ordered list
/// of other backends, named by id, with none of a single backend's own fields. A definition is one
/// or the other, never both, and [`LlmBackends::save`] refuses a manifest that disagrees with its
/// own `kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BackendKind {
    /// A login, a model, the dials — everything this file described before groups existed, and
    /// what a definition with no `kind` line is read as.
    #[default]
    Single,
    /// An ordered list of other backends — [`members`](LlmBackendManifest::members) — tried best
    /// first. A member may itself be a group: nesting expands at resolve time, and a cycle is
    /// refused at save time.
    Group,
}

/// A backend definition, as stored. The id is the filename, so it cannot drift from what the file
/// is called.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
#[serde(default)]
pub struct LlmBackendManifest {
    /// What a human calls it — "Anthropic — my Claude subscription". Free text, shown in the
    /// panel; the id is what everything else refers to.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub label: String,
    /// `single` (the default) or `group` — see [`BackendKind`]. Absent in every manifest written
    /// before groups existed, which is read as `single`, exactly what it always was.
    #[serde(skip_serializing_if = "is_single")]
    pub kind: BackendKind,
    /// Only meaningful when [`kind`](Self::kind) is [`Group`](BackendKind::Group): the ordered
    /// backend ids this one tries, best first, in place of a login and model of its own.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub members: Vec<String>,
    /// Which runner answers the turn: the existing [`Backend`] enum (`pty:claude`, `harness:adi`,
    /// …). This sits *above* the runner registry and changes nothing under it. Unset — the
    /// default — on a group, which has no runtime of its own.
    pub runtime: Backend,
    /// The model this backend runs. Empty leaves the runtime's own default in place.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub model: String,
    /// How much history this backend can be handed, in tokens. `0` means unknown, and an unknown
    /// window is never used to *refuse* a switch — only a known, too-small one is.
    ///
    /// It is declared here rather than looked up per model because it is the number the
    /// context-shrink warning and the overflow check both read, and a wrong lookup would silently
    /// truncate somebody's conversation.
    #[serde(skip_serializing_if = "is_zero")]
    pub context_tokens: u64,
    /// The engine settings file holding the credential (`~/.claude/settings.glm.json`). One of the
    /// four connection facts; see [`CREDENTIAL_KEYS`].
    #[serde(skip_serializing_if = "Option::is_none")]
    pub settings: Option<String>,
    /// The provider wire for `harness:adi` (`anthropic`, `openai`, `zai`, `ollama`, …).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// The API base URL, when it is not the provider's default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub base_url: Option<String>,
    /// The environment variable the API key is read from.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_key_env: Option<String>,
    /// Optional Installed Software entry id (e.g. `"auto:claude-code:..."` or
    /// `"manual:codex:..."`) pinning a specific CLI installation for CLI-backed runtimes.
    /// Absent means "use the category's default from Installed Software".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub software: Option<String>,
    /// The dials — `effort`, `reasoning_effort`, `thinking`, `max_tokens`, `sandbox`, and their
    /// neighbours — laid onto the run's arguments as they stand. These are what an agent's row may
    /// override.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub params: BTreeMap<String, serde_json::Value>,
    /// How this backend says "I am out", in order, first match winning. See [`LimitRule`].
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub limit_rules: Vec<LimitRule>,
    /// The cheap request that asks whether it is back. Absent means this backend is never probed,
    /// and a hold on it simply expires.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub probe: Option<Probe>,
    pub created_at: u64,
    pub updated_at: u64,
}

#[allow(clippy::trivially_copy_pass_by_ref)] // serde's skip_serializing_if hands us a reference
fn is_zero(value: &u64) -> bool {
    *value == 0
}

#[allow(clippy::trivially_copy_pass_by_ref)] // serde's skip_serializing_if hands us a reference
fn is_single(kind: &BackendKind) -> bool {
    matches!(kind, BackendKind::Single)
}

impl adi_config::Timestamped for LlmBackendManifest {
    fn created_at(&self) -> u64 {
        self.created_at
    }
}

/// A backend definition paired with its filename-derived id.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct LlmBackend {
    pub id: String,
    pub manifest: LlmBackendManifest,
}

/// What a [rename](LlmBackends::rename) did.
#[derive(Debug, Clone, PartialEq)]
pub struct Renamed {
    /// The backend under its new id.
    pub backend: LlmBackend,
    /// How many agents were moved to that id.
    pub agents: usize,
    /// How many groups were.
    pub groups: usize,
}

impl LlmBackendManifest {
    /// Whether this is a [`BackendKind::Group`] — an ordered list of other backends rather than a
    /// login of its own.
    #[must_use]
    pub fn is_group(&self) -> bool {
        self.kind == BackendKind::Group
    }

    /// The key this backend's holds are recorded under: *who is paying*, independent of the model.
    ///
    /// Two backends naming the same settings file are the same subscription and must share a hold —
    /// that is what stops a quota discovered by one agent being rediscovered by fifteen others. The
    /// derivation is deliberately ordered, most specific first, so a backend that names both a
    /// settings file and a provider is keyed on the settings file rather than on the vaguer of the
    /// two.
    ///
    /// A group has no login of its own — each of its members has one — so this answers the empty
    /// string for one rather than the misleading `runtime:` a blank runtime would otherwise read as.
    #[must_use]
    pub fn credential(&self) -> String {
        if self.is_group() {
            return String::new();
        }
        if let Some(settings) = clean(self.settings.as_deref()) {
            return format!("settings:{}", expand_home(&settings));
        }
        let parts: Vec<String> = [
            clean(self.provider.as_deref()),
            clean(self.base_url.as_deref()),
            clean(self.api_key_env.as_deref()),
        ]
        .into_iter()
        .flatten()
        .collect();
        if parts.is_empty() {
            // Nothing names a credential, so the runtime's own ambient login is the credential —
            // the logged-in `claude` CLI, say. Every backend on that runtime shares it, which is
            // exactly right: they are one subscription.
            return format!("runtime:{}", self.runtime);
        }
        parts.join("|")
    }

    /// The arguments this backend contributes to a run: its model, its connection facts, and its
    /// dials, in the same flat `key = value` shape the agent form already uses.
    ///
    /// This is the whole of how a backend reaches the runner — there is no second path. A resolved
    /// row lays this onto the agent's own arguments, so everything downstream (each runner's typed
    /// argument struct, the settings-file expansion, the gateway routing) keeps working untouched.
    #[must_use]
    pub fn arguments(&self) -> BTreeMap<String, serde_json::Value> {
        let mut out = BTreeMap::new();
        if !self.model.is_empty() {
            out.insert(MODEL_KEY.to_string(), self.model.clone().into());
        }
        for (key, value) in [
            ("settings", &self.settings),
            ("provider", &self.provider),
            ("base_url", &self.base_url),
            ("api_key_env", &self.api_key_env),
            ("software", &self.software),
        ] {
            if let Some(value) = clean(value.as_deref()) {
                out.insert(key.to_string(), value.into());
            }
        }
        for (key, value) in &self.params {
            out.insert(key.clone(), value.clone());
        }
        out
    }

    /// Whether this backend's runtime can be handed a conversation that started somewhere else.
    ///
    /// The pty runtimes cannot, and this is a property of the runner rather than of the model: a
    /// pty backend *is* a live terminal session, and ADI keeps no transcript of one
    /// (`runner/pty.rs` writes none, and `.transcript.jsonl` is only ever read). There is therefore
    /// nothing to replay into a second vendor and nothing to replay out of. Requirement 7 — replay
    /// the whole conversation, never truncate it — cannot be met there, so rather than pretend, a
    /// switch touching a pty row stops and asks.
    #[must_use]
    pub fn is_replayable(&self) -> bool {
        self.runtime.executor() != "pty"
    }
}

/// Trim to `None` when a field is absent or blank, so `settings = ""` and no `settings` at all are
/// the same state rather than two.
fn clean(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToString::to_string)
}

/// Expand a leading `~` / `$HOME` so two spellings of one settings file key the same credential.
/// The run path expands these too (a run is spawned without a shell, so a literal `~/…` would
/// reach the CLI as a filename that does not exist).
fn expand_home(value: &str) -> String {
    let home = adi_config::home();
    let home = home.to_string_lossy();
    if let Some(rest) = value.strip_prefix("~/") {
        return format!("{home}/{rest}");
    }
    if let Some(rest) = value.strip_prefix("$HOME/") {
        return format!("{home}/{rest}");
    }
    value.to_string()
}

/// Read `"4h"` / `"30m"` / `"90s"` / `"3600"` as seconds — the platform's one duration spelling,
/// shared from [`adi_config`] because a hive service's idle window is written by the same person
/// in the same units as a backend's cooldown.
pub use adi_config::parse_duration;

/// The on-disk store of backend definitions: `llm/backends/<id>.toml`.
#[derive(Debug, Clone)]
pub struct LlmBackends {
    config: Config,
}

impl LlmBackends {
    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self { config }
    }

    fn module(&self) -> Module {
        self.config.module(&format!("{LLM_MODULE}/{BACKENDS_DIR}"))
    }

    #[must_use]
    pub fn dir(&self) -> std::path::PathBuf {
        self.module().dir().to_path_buf()
    }

    /// Every backend, by id. A store nothing has written to yet is an empty list, not an error.
    ///
    /// # Errors
    /// [`Error::Io`] on a directory read failure, or [`Error::Config`] on an unreadable definition.
    pub fn list(&self) -> Result<Vec<LlmBackend>> {
        let mut out = Vec::new();
        for id in self.ids()? {
            if let Some(backend) = self.get(&id)? {
                out.push(backend);
            }
        }
        out.sort_by(|a, b| a.id.cmp(&b.id));
        Ok(out)
    }

    /// The id of every definition, spelled the way its file is, in no particular order.
    fn ids(&self) -> Result<Vec<String>> {
        let entries = match std::fs::read_dir(self.dir()) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(Error::Io(e)),
        };
        let mut ids = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some(adi_config::MANIFEST_EXT) {
                continue;
            }
            if let Some(id) = path.file_stem().and_then(|s| s.to_str()) {
                ids.push(id.to_string());
            }
        }
        Ok(ids)
    }

    /// Whether a backend goes by exactly this id, which is what an agent's row and a group's
    /// member have to match.
    ///
    /// Finding its file is not enough. The disks of macOS and Windows ignore letter case, so there
    /// the file of `GLM` is found as `glm` too, and [`get`](Self::get) answers to both.
    fn has(&self, id: &str) -> Result<bool> {
        Ok(self.ids()?.iter().any(|known| known == id))
    }

    /// Whose definition a save as `id` would replace, if anyone's. That can be a backend with
    /// another id than `id`, for the reason [`has`](Self::has) gives.
    fn holder(&self, id: &str) -> Result<Option<String>> {
        if !self.file(id).exists() {
            return Ok(None);
        }
        let ids = self.ids()?;
        Ok(ids
            .iter()
            .find(|known| *known == id)
            .or_else(|| ids.iter().find(|known| known.eq_ignore_ascii_case(id)))
            .cloned())
    }

    fn file(&self, id: &str) -> ConfigFile<LlmBackendManifest> {
        self.module().manifest_file(id)
    }

    /// One backend by id, or `None` when there is no such definition.
    ///
    /// # Errors
    /// [`Error::Config`] when the definition exists but cannot be read.
    pub fn get(&self, id: &str) -> Result<Option<LlmBackend>> {
        crate::agent::validate_name(id)?;
        let file = self.file(id);
        if !file.exists() {
            return Ok(None);
        }
        Ok(Some(LlmBackend {
            id: id.to_string(),
            manifest: file.load()?,
        }))
    }

    /// Create or replace a backend definition, stamping the timestamps.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for an id that cannot be a filename, [`Error::Exists`] when the file
    /// it would be saved in is another backend's (`glm` and `GLM` share one where the disk ignores
    /// letter case), [`Error::Arguments`] when the definition is self-contradictory — including a
    /// group whose members are missing or cyclic — or [`Error::Config`] when it cannot be written.
    pub fn save(&self, id: &str, manifest: LlmBackendManifest) -> Result<LlmBackend> {
        crate::agent::validate_name(id)?;
        match self.holder(id)? {
            Some(other) if other != id => Err(Error::Exists(other)),
            _ => self.write(id, manifest),
        }
    }

    /// Give the backend `from` the id `to`, and `manifest` as its definition. Every agent and every
    /// group that names `from` is moved to `to` by an ordinary save, and then `from` is deleted.
    ///
    /// All of them are checked before the first write, so an agent that no save would take refuses
    /// the rename instead of cutting it short. After that only a write can fail. The others are
    /// still moved then, because `from` can be gone already: where the disk ignores letter case,
    /// `glm` and `GLM` are one file. The same rename made again does what is left.
    ///
    /// # Errors
    /// [`Error::NotFound`] when no backend is called `from`, [`Error::Exists`] when another one is
    /// in the way of `to`, [`Error::Arguments`] when the definition is refused or an agent or a
    /// group cannot be saved with the new id, and whatever listing the backends or the agents
    /// returns: nothing has changed then. [`Error::Io`] or [`Error::Config`] when a write failed.
    pub fn rename(
        &self,
        agents: &Agents,
        from: &str,
        to: &str,
        mut manifest: LlmBackendManifest,
    ) -> Result<Renamed> {
        crate::agent::validate_name(from)?;
        crate::agent::validate_name(to)?;
        // Not just a shortcut: the last step of a rename would delete the backend.
        if from == to {
            return Ok(Renamed {
                backend: self.save(to, manifest)?,
                agents: 0,
                groups: 0,
            });
        }
        // A group that names its old id names itself, which has to be refused like any cycle.
        repoint(manifest.members.iter_mut(), from, to);

        let backends = self.list()?;
        let begun = Self::begun(&backends, from, to, &manifest);
        if begun.is_none() {
            if !backends.iter().any(|backend| backend.id == from) {
                return Err(Error::NotFound(from.to_string()));
            }
            if let Some(other) = self.holder(to)?.filter(|other| other != from) {
                return Err(Error::Exists(other));
            }
        }
        let users = self.users(agents, backends, from, to, &manifest)?;
        let backend = match begun {
            Some(backend) => backend,
            None => self.write_as(from, to, manifest)?,
        };
        let renamed = self.move_users(agents, &users, from, backend)?;
        self.delete(from)?;
        Ok(renamed)
    }

    /// The backend `to`, when it is what a rename that was cut short has left: it already has the
    /// definition that is being saved, and `from` is still there, unless the two are one file.
    fn begun(
        backends: &[LlmBackend],
        from: &str,
        to: &str,
        manifest: &LlmBackendManifest,
    ) -> Option<LlmBackend> {
        let find = |id: &str| backends.iter().find(|backend| backend.id == id);
        let written = find(to)?;
        let expected = LlmBackendManifest {
            created_at: written.manifest.created_at,
            updated_at: written.manifest.updated_at,
            ..manifest.clone()
        };
        let cut_short =
            written.manifest == expected && (find(from).is_some() || from.eq_ignore_ascii_case(to));
        cut_short.then(|| written.clone())
    }

    /// Who names `from`, once it is certain that a save takes each of them with `to` instead.
    fn users(
        &self,
        agents: &Agents,
        backends: Vec<LlmBackend>,
        from: &str,
        to: &str,
        manifest: &LlmBackendManifest,
    ) -> Result<Users> {
        // The groups are checked against the registry as it is going to be.
        let find = |id: &str| {
            if id == to {
                Ok(Some(manifest.clone()))
            } else {
                self.definition(id)
            }
        };
        Self::validate(to, manifest, &find)?;

        let refusal = |who: String, e: Error| {
            let why = match e {
                Error::Arguments(why) => why,
                e => e.to_string(),
            };
            Error::Arguments(format!(
                "{who} names `{from}` and cannot be saved with `{to}` instead: {why}"
            ))
        };
        let mut users = Users::default();
        for mut agent in agents.list()? {
            if repoint(row_ids(&mut agent.manifest), from, to) {
                crate::storable(&mut agent.manifest)
                    .map_err(|e| refusal(format!("agent `{}`", agent.name), e))?;
                users.agents.push(agent.name);
            }
        }
        for mut group in backends.into_iter().filter(|b| b.manifest.is_group()) {
            if repoint(group.manifest.members.iter_mut(), from, to) {
                Self::validate(&group.id, &group.manifest, &find)
                    .map_err(|e| refusal(format!("group `{}`", group.id), e))?;
                users.groups.push(group.id);
            }
        }
        Ok(users)
    }

    /// Write `manifest` as the definition of `to`. That goes to the file of `from` when only the
    /// letter case tells the two ids apart and the disk ignores it, and the file is renamed then.
    fn write_as(&self, from: &str, to: &str, manifest: LlmBackendManifest) -> Result<LlmBackend> {
        let written = self.write(to, manifest)?;
        if !self.has(to)? {
            std::fs::rename(self.file(from).path(), self.file(to).path())?;
            // POSIX has a rename between two names of one file succeed and do nothing. `from` would
            // still be there, and the last step of the rename would delete the only definition.
            if !self.has(to)? {
                return Err(Error::Io(std::io::Error::other(format!(
                    "this disk does not let `{from}` be spelled `{to}`"
                ))));
            }
        }
        Ok(written)
    }

    /// Move `users` from `from` to `backend`, going on past the ones that cannot be written.
    fn move_users(
        &self,
        agents: &Agents,
        users: &Users,
        from: &str,
        backend: LlmBackend,
    ) -> Result<Renamed> {
        let to = backend.id.clone();
        let mut renamed = Renamed {
            backend,
            agents: 0,
            groups: 0,
        };
        let mut failed = Vec::new();
        for name in &users.agents {
            match move_agent(agents, name, from, &to) {
                Ok(moved) => renamed.agents += usize::from(moved),
                Err(e) => failed.push((format!("agent `{name}`"), e)),
            }
        }
        for id in &users.groups {
            match self.move_group(id, from, &to) {
                Ok(moved) => renamed.groups += usize::from(moved),
                Err(e) => failed.push((format!("group `{id}`"), e)),
            }
        }
        let Some((_, why)) = failed.first() else {
            return Ok(renamed);
        };
        let who: Vec<&str> = failed.iter().map(|(who, _)| who.as_str()).collect();
        Err(Error::Io(std::io::Error::other(format!(
            "`{to}` is saved, but {} could not be moved to it from `{from}`: {why}. \
             The same rename made again finishes it",
            who.join(", ")
        ))))
    }

    /// Move the members of one group from `from` to `to`, and say whether there were any.
    fn move_group(&self, id: &str, from: &str, to: &str) -> Result<bool> {
        let Some(mut manifest) = self.definition(id)? else {
            return Ok(false);
        };
        let named = repoint(manifest.members.iter_mut(), from, to);
        if named {
            self.save(id, manifest)?;
        }
        Ok(named)
    }

    /// Validate a definition, stamp it and write it to the file of `id`, whoever has that now.
    fn write(&self, id: &str, mut manifest: LlmBackendManifest) -> Result<LlmBackend> {
        Self::validate(id, &manifest, &|id| self.definition(id))?;
        let now = adi_config::now_unix();
        let existing = self.get(id)?;
        manifest.created_at = existing
            .as_ref()
            .map_or(now, |backend| backend.manifest.created_at);
        manifest.updated_at = now;
        self.file(id).save(&manifest)?;
        Ok(LlmBackend {
            id: id.to_string(),
            manifest,
        })
    }

    /// Delete a backend definition, returning whether it existed.
    ///
    /// Refused while a group still names this one as a member — a group that silently lost a
    /// member would not be the ordered list its operator wrote down. The caller is still expected
    /// to have checked which *agents* name it first: this store keeps no record of them,
    /// deliberately, because a backend that knew its users outside its own store would be a login
    /// record and the design has none.
    ///
    /// Only the exact id counts, as it does in those checks. On a disk that ignores letter case
    /// they find nobody using `glm`, and the file it leads to is the one of `GLM`.
    ///
    /// # Errors
    /// [`Error::Arguments`] when a group still lists it. [`Error::Config`] on a removal failure
    /// other than not-found.
    pub fn delete(&self, id: &str) -> Result<bool> {
        crate::agent::validate_name(id)?;
        if !self.has(id)? {
            return Ok(false);
        }
        let groups = self.groups_naming(id)?;
        if !groups.is_empty() {
            return Err(Error::Arguments(format!(
                "`{id}` is still a member of {} — take it out of {} first",
                groups.join(", "),
                if groups.len() == 1 {
                    "that group"
                } else {
                    "those groups"
                }
            )));
        }
        Ok(self.module().remove_manifest(id)?)
    }

    /// Which groups name `id` as a member, directly — not recursively through a group of groups,
    /// since each of those would refuse its own member's deletion in turn before this one is ever
    /// reached.
    ///
    /// # Errors
    /// Whatever [`list`](Self::list) returns.
    pub fn groups_naming(&self, id: &str) -> Result<Vec<String>> {
        Ok(self
            .list()?
            .into_iter()
            .filter(|b| b.manifest.is_group() && b.manifest.members.iter().any(|m| m == id))
            .map(|b| b.id)
            .collect())
    }

    fn definition(&self, id: &str) -> Result<Option<LlmBackendManifest>> {
        Ok(self.get(id)?.map(|backend| backend.manifest))
    }

    /// Reject a definition that cannot mean what it says. Kept small for a single backend: this is
    /// configuration, and a store that argues with the operator about their own dials is worse than
    /// one that lets an odd setting through. A group gets one more check a single backend has no
    /// need of: every member must exist, and none of them, however deep, may lead back to `id`.
    /// `find` is where they are looked up.
    ///
    /// # Errors
    /// [`Error::Arguments`] on any of the above.
    fn validate(id: &str, manifest: &LlmBackendManifest, find: &Find) -> Result<()> {
        match manifest.kind {
            BackendKind::Single => {
                if manifest.runtime.to_string().is_empty() {
                    return Err(Error::Arguments(
                        "a backend needs a runtime (pty:claude, harness:adi, …)".into(),
                    ));
                }
                if !manifest.members.is_empty() {
                    return Err(Error::Arguments(
                        "`members` belongs to a group — set `kind = \"group\"`, or drop \
                         `members` from a single backend"
                            .into(),
                    ));
                }
            }
            BackendKind::Group => {
                if !manifest.runtime.to_string().is_empty() {
                    return Err(Error::Arguments(
                        "a group has no runtime of its own — it names other backends instead, \
                         so leave `runtime` unset or set `kind = \"single\"`"
                            .into(),
                    ));
                }
                if manifest.members.is_empty() {
                    return Err(Error::Arguments(
                        "a group needs at least one member to try".into(),
                    ));
                }
                Self::walk_group(manifest, &mut vec![id.to_string()], find)?;
            }
        }
        for rule in &manifest.limit_rules {
            regex::Regex::new(&rule.pattern)
                .map_err(|e| Error::Arguments(format!("limit rule `{}`: {e}", rule.pattern)))?;
        }
        for key in CREDENTIAL_KEYS {
            if manifest.params.contains_key(key) {
                return Err(Error::Arguments(format!(
                    "`{key}` is a credential, not a dial — set it as a field, not in params"
                )));
            }
        }
        if manifest.params.contains_key(MODEL_KEY) {
            return Err(Error::Arguments(
                "`model` is a field of its own, not a dial in params".into(),
            ));
        }
        Ok(())
    }

    /// Depth-first walk of a group's members, checking each one exists and none of them, however
    /// deep, loops back to a group already on `path` — `path` starts as `[id]`, the save this is
    /// validating, so a direct self-reference is caught the same way a longer loop is.
    ///
    /// # Errors
    /// [`Error::Arguments`] naming a missing member, or the full chain of a cycle.
    fn walk_group(
        manifest: &LlmBackendManifest,
        path: &mut Vec<String>,
        find: &Find,
    ) -> Result<()> {
        for member_id in &manifest.members {
            if path.contains(member_id) {
                let mut cycle = path.clone();
                cycle.push(member_id.clone());
                return Err(Error::Arguments(format!(
                    "group members form a cycle: {}",
                    cycle.join(" -> ")
                )));
            }
            let Some(member) = find(member_id)? else {
                return Err(Error::Arguments(format!(
                    "member `{member_id}` names no such backend"
                )));
            };
            if member.is_group() {
                path.push(member_id.clone());
                Self::walk_group(&member, path, find)?;
                path.pop();
            }
        }
        Ok(())
    }
}

type Find<'a> = dyn Fn(&str) -> Result<Option<LlmBackendManifest>> + 'a;

/// The agents and the groups that name a backend. Only their names, so that each is read again
/// when it is its turn to be written.
#[derive(Debug, Default)]
struct Users {
    agents: Vec<String>,
    groups: Vec<String>,
}

fn row_ids(manifest: &mut StoredAgentManifest) -> impl Iterator<Item = &mut String> {
    manifest.backends.iter_mut().map(|row| &mut row.backend)
}

/// Put `to` in the place of `from`, and say whether `from` was among the ids.
fn repoint<'a>(ids: impl Iterator<Item = &'a mut String>, from: &str, to: &str) -> bool {
    let mut found = false;
    for id in ids.filter(|id| *id == from) {
        to.clone_into(id);
        found = true;
    }
    found
}

/// Move the rows of one agent from `from` to `to`, and say whether there were any. The ordinary
/// save validates them, and `adi.agents.saved` fires: a rename is an edit of the agent.
///
/// The agent is read here and not taken from the listing the rename began with. Moving a lot of
/// agents takes a while, and whatever somebody has saved in that time would be undone.
fn move_agent(agents: &Agents, name: &str, from: &str, to: &str) -> Result<bool> {
    let Some(mut manifest) = agents.raw_manifest(name)? else {
        return Ok(false);
    };
    let named = repoint(row_ids(&mut manifest), from, to);
    if named {
        agents.save(name, manifest)?;
    }
    Ok(named)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::AgentBackendEntry;

    fn scratch(tag: &str) -> LlmBackends {
        let root = std::env::temp_dir().join(format!(
            "adi-agents-llm-backends-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id(),
        ));
        let _ = std::fs::remove_dir_all(&root);
        LlmBackends::with_config(Config::with_root(root))
    }

    fn anthropic() -> LlmBackendManifest {
        LlmBackendManifest {
            label: "Anthropic — my Claude subscription".into(),
            runtime: Backend::PtyClaude,
            model: "claude-opus-5".into(),
            context_tokens: 200_000,
            settings: Some("~/.claude/settings.anthropic.json".into()),
            params: [("effort".to_string(), serde_json::json!("high"))]
                .into_iter()
                .collect(),
            ..Default::default()
        }
    }

    #[test]
    fn a_definition_round_trips_through_the_store() {
        let store = scratch("round-trip");
        store.save("anthropic", anthropic()).expect("save");

        let read = store.get("anthropic").expect("get").expect("present");
        assert_eq!(read.id, "anthropic");
        assert_eq!(read.manifest.model, "claude-opus-5");
        assert_eq!(read.manifest.runtime, Backend::PtyClaude);
        assert_eq!(read.manifest.context_tokens, 200_000);
        assert_eq!(
            read.manifest.params.get("effort"),
            Some(&serde_json::json!("high"))
        );
        assert!(read.manifest.created_at > 0, "timestamps are stamped");
    }

    /// The id is the filename and nothing else, so a definition cannot disagree with what it is
    /// called — the drift an `id` field inside the file would invite.
    #[test]
    fn the_file_carries_no_id_of_its_own() {
        let text = toml::to_string_pretty(&anthropic()).expect("toml");
        assert!(!text.contains("id ="), "{text}");
    }

    #[test]
    fn listing_is_sorted_and_an_empty_store_is_not_an_error() {
        let store = scratch("list");
        assert!(store.list().expect("empty list").is_empty());

        store
            .save(
                "glm",
                LlmBackendManifest {
                    runtime: Backend::HarnessAdi,
                    provider: Some("zai".into()),
                    ..Default::default()
                },
            )
            .expect("save glm");
        store
            .save("anthropic", anthropic())
            .expect("save anthropic");

        let ids: Vec<String> = store
            .list()
            .expect("list")
            .into_iter()
            .map(|b| b.id)
            .collect();
        assert_eq!(ids, vec!["anthropic".to_string(), "glm".to_string()]);
    }

    #[test]
    fn saving_twice_keeps_the_original_created_at() {
        let store = scratch("created-at");
        let first = store.save("anthropic", anthropic()).expect("save");
        let again = store.save("anthropic", anthropic()).expect("save again");
        assert_eq!(again.manifest.created_at, first.manifest.created_at);
    }

    #[test]
    fn deleting_reports_whether_it_was_there() {
        let store = scratch("delete");
        store.save("anthropic", anthropic()).expect("save");
        assert!(store.delete("anthropic").expect("delete"));
        assert!(!store.delete("anthropic").expect("delete again"));
        assert!(store.get("anthropic").expect("get").is_none());
    }

    /// Whoever deletes a backend looks for its users by exact id first, and finds none for `glm`.
    /// Where the disk ignores letter case, the file under that name is the one of `GLM`.
    #[test]
    fn an_id_in_another_letter_case_deletes_nothing() {
        let store = scratch("delete-case");
        store.save("GLM", on_model("glm-5")).expect("save");

        assert!(!store.delete("glm").expect("delete"));
        assert_eq!(ids(&store), ["GLM"]);

        let _ = std::fs::remove_dir_all(store.config.root());
    }

    /// Two backends naming the same settings file are one subscription, and must share a hold —
    /// otherwise a quota found by the Opus row is rediscovered by the Sonnet row beside it.
    #[test]
    fn the_same_settings_file_is_the_same_credential() {
        let opus = anthropic();
        let sonnet = LlmBackendManifest {
            model: "claude-sonnet-5".into(),
            ..anthropic()
        };
        assert_eq!(opus.credential(), sonnet.credential());

        let glm = LlmBackendManifest {
            runtime: Backend::HarnessAdi,
            settings: None,
            provider: Some("zai".into()),
            api_key_env: Some("Z_AI_API_KEY".into()),
            ..Default::default()
        };
        assert_ne!(glm.credential(), opus.credential());
    }

    /// `~/x` and `$HOME/x` are the same file, so they must not key two different credentials.
    #[test]
    fn home_is_expanded_before_keying_a_credential() {
        let tilde = anthropic();
        let dollar = LlmBackendManifest {
            settings: Some("$HOME/.claude/settings.anthropic.json".into()),
            ..anthropic()
        };
        assert_eq!(tilde.credential(), dollar.credential());
        assert!(!tilde.credential().contains('~'), "{}", tilde.credential());
    }

    /// A backend naming no credential at all is keyed on its runtime — the ambient logged-in CLI —
    /// so two such backends on one runtime still share a subscription.
    #[test]
    fn a_backend_with_no_credential_keys_on_its_runtime() {
        let bare = LlmBackendManifest {
            runtime: Backend::PtyCodex,
            ..Default::default()
        };
        assert_eq!(bare.credential(), "runtime:pty:codex");
    }

    #[test]
    fn arguments_carry_the_model_the_connection_and_the_dials() {
        let arguments = anthropic().arguments();
        assert_eq!(arguments["model"], serde_json::json!("claude-opus-5"));
        assert_eq!(
            arguments["settings"],
            serde_json::json!("~/.claude/settings.anthropic.json")
        );
        assert_eq!(arguments["effort"], serde_json::json!("high"));
        assert!(!arguments.contains_key("provider"), "absent stays absent");
    }

    /// The pty runtimes keep no transcript, so nothing can be replayed into or out of one.
    #[test]
    fn only_non_pty_runtimes_are_replayable() {
        for runtime in [Backend::PtyClaude, Backend::PtyCodex] {
            let manifest = LlmBackendManifest {
                runtime,
                ..Default::default()
            };
            assert!(
                !manifest.is_replayable(),
                "{} keeps no transcript",
                manifest.runtime
            );
        }
        for runtime in [
            Backend::HarnessAdi,
            Backend::HarnessClaudeSdk,
            Backend::ProcessClaude,
            Backend::ProcessCodex,
        ] {
            let manifest = LlmBackendManifest {
                runtime,
                ..Default::default()
            };
            assert!(
                manifest.is_replayable(),
                "{} has a transcript",
                manifest.runtime
            );
        }
    }

    #[test]
    fn a_credential_in_params_is_refused() {
        let store = scratch("validate-credential");
        let mut manifest = anthropic();
        manifest
            .params
            .insert("base_url".into(), serde_json::json!("https://example.test"));
        let err = store.save("anthropic", manifest).expect_err("refused");
        assert!(err.to_string().contains("credential"), "{err}");
    }

    #[test]
    fn a_model_in_params_is_refused() {
        let store = scratch("validate-model");
        let mut manifest = anthropic();
        manifest
            .params
            .insert("model".into(), serde_json::json!("sonnet"));
        assert!(store.save("anthropic", manifest).is_err());
    }

    #[test]
    fn an_unparseable_limit_rule_is_refused_at_save_time() {
        let store = scratch("validate-regex");
        let mut manifest = anthropic();
        manifest.limit_rules.push(LimitRule {
            pattern: "([unclosed".into(),
            class: LimitClass::Quota,
            scope: HoldScope::Model,
            resume: Resume::FromMessage,
            fixed: None,
        });
        let err = store.save("anthropic", manifest).expect_err("refused");
        assert!(err.to_string().contains("limit rule"), "{err}");
    }

    #[test]
    fn a_backend_with_no_runtime_is_refused() {
        let store = scratch("validate-runtime");
        let manifest = LlmBackendManifest {
            model: "x".into(),
            ..Default::default()
        };
        assert!(store.save("nowhere", manifest).is_err());
    }

    /// A typo in a cooldown must not be the reason a limit goes unrecorded — an unreadable `fixed`
    /// falls back to the default rather than to nothing.
    #[test]
    fn an_unreadable_fixed_falls_back_to_the_default_hold() {
        let rule = LimitRule {
            pattern: "x".into(),
            class: LimitClass::Quota,
            scope: HoldScope::Model,
            resume: Resume::Fixed,
            fixed: Some("whenever".into()),
        };
        assert_eq!(rule.fixed_seconds(), DEFAULT_HOLD);
    }

    #[test]
    fn classes_split_into_reroute_and_ask() {
        assert!(LimitClass::Quota.reroutes_silently());
        assert!(LimitClass::Rate.reroutes_silently());
        assert!(!LimitClass::Auth.reroutes_silently());
        assert!(!LimitClass::Unknown.reroutes_silently());

        assert!(LimitClass::Auth.holds());
        assert!(!LimitClass::Transient.holds(), "a blip holds nothing");
        assert!(
            !LimitClass::Unknown.holds(),
            "an unclassified error must not take a backend out of every chain on a guess"
        );
    }

    // -- groups (ADI-MONO-206) ---------------------------------------------------------------

    fn group(members: &[&str]) -> LlmBackendManifest {
        LlmBackendManifest {
            kind: BackendKind::Group,
            members: members.iter().map(ToString::to_string).collect(),
            ..Default::default()
        }
    }

    #[test]
    fn a_group_round_trips_through_the_store() {
        let store = scratch("group-round-trip");
        store.save("anthropic", anthropic()).expect("save base");
        store
            .save("team", group(&["anthropic"]))
            .expect("save group");

        let read = store.get("team").expect("get").expect("present");
        assert!(read.manifest.is_group());
        assert_eq!(read.manifest.members, vec!["anthropic".to_string()]);
        assert_eq!(
            read.manifest.runtime,
            Backend::default(),
            "a group has no runtime"
        );
    }

    /// `kind` is absent in the written file for a single backend — exactly the shape every
    /// manifest written before groups existed already has — so an old file keeps reading as
    /// `single` without this ever appearing in it.
    #[test]
    fn a_single_backend_writes_no_kind_line() {
        let text = toml::to_string_pretty(&anthropic()).expect("toml");
        assert!(!text.contains("kind"), "{text}");
        assert!(!text.contains("members"), "{text}");
    }

    #[test]
    fn a_group_needs_at_least_one_member() {
        let store = scratch("group-empty");
        let err = store.save("team", group(&[])).expect_err("refused");
        assert!(err.to_string().contains("at least one member"), "{err}");
    }

    #[test]
    fn a_group_with_a_runtime_set_is_refused() {
        let store = scratch("group-runtime");
        store.save("anthropic", anthropic()).expect("save base");
        let manifest = LlmBackendManifest {
            runtime: Backend::PtyClaude,
            ..group(&["anthropic"])
        };
        let err = store.save("team", manifest).expect_err("refused");
        assert!(err.to_string().contains("no runtime of its own"), "{err}");
    }

    #[test]
    fn a_single_backend_with_members_set_is_refused() {
        let store = scratch("single-members");
        let manifest = LlmBackendManifest {
            members: vec!["anthropic".into()],
            ..anthropic()
        };
        let err = store.save("anthropic", manifest).expect_err("refused");
        assert!(err.to_string().contains("belongs to a group"), "{err}");
    }

    #[test]
    fn a_group_naming_a_missing_member_is_refused() {
        let store = scratch("group-missing");
        let err = store
            .save("team", group(&["nowhere"]))
            .expect_err("refused");
        assert!(err.to_string().contains("names no such backend"), "{err}");
    }

    #[test]
    fn a_group_cannot_name_itself_as_a_member() {
        let store = scratch("group-self");
        let err = store.save("team", group(&["team"])).expect_err("refused");
        assert!(err.to_string().contains("cycle"), "{err}");
    }

    /// The accept case: a group naming another group is composition, not an error.
    #[test]
    fn a_group_may_name_another_group() {
        let store = scratch("group-of-groups");
        store.save("anthropic", anthropic()).expect("save base");
        store
            .save("inner", group(&["anthropic"]))
            .expect("save inner group");
        store.save("outer", group(&["inner"])).expect("accepted");
    }

    /// A two-node cycle, caught however the loop closes: `a` already exists naming `b` as a
    /// member, and saving `b` to name `a` back closes the loop — named in full, both ends.
    #[test]
    fn a_two_group_cycle_is_refused_with_both_ends_named() {
        let store = scratch("group-cycle-2");
        store.save("anthropic", anthropic()).expect("save base");
        // `a` cannot exist yet naming `b`, since `b` would not exist to validate against — so the
        // cycle is built the only way it can be: `a` names a real backend first, then `b` names
        // `a`, then `a` is *resaved* to also name `b`.
        store.save("a", group(&["anthropic"])).expect("save a");
        store.save("b", group(&["a"])).expect("save b");
        let err = store.save("a", group(&["b"])).expect_err("refused");
        let text = err.to_string();
        assert!(text.contains("cycle"), "{text}");
        assert!(text.contains('a') && text.contains('b'), "{text}");
    }

    #[test]
    fn deleting_a_backend_still_named_by_a_group_is_refused() {
        let store = scratch("group-delete-guard");
        store.save("anthropic", anthropic()).expect("save base");
        store
            .save("team", group(&["anthropic"]))
            .expect("save group");
        let err = store.delete("anthropic").expect_err("refused");
        assert!(err.to_string().contains("team"), "{err}");
        // Off the group, it deletes.
        store.delete("team").expect("delete group");
        assert!(store.delete("anthropic").expect("now deletable"));
    }

    #[test]
    fn groups_naming_lists_every_group_that_lists_a_backend() {
        let store = scratch("groups-naming");
        store.save("anthropic", anthropic()).expect("save base");
        store
            .save("fast", group(&["anthropic"]))
            .expect("save fast");
        store
            .save("slow", group(&["anthropic"]))
            .expect("save slow");
        let mut groups = store.groups_naming("anthropic").expect("query");
        groups.sort();
        assert_eq!(groups, vec!["fast".to_string(), "slow".to_string()]);
        assert!(store.groups_naming("nobody").expect("query").is_empty());
    }

    fn on_model(model: &str) -> LlmBackendManifest {
        LlmBackendManifest {
            model: model.into(),
            ..anthropic()
        }
    }

    fn ids(store: &LlmBackends) -> Vec<String> {
        store
            .list()
            .expect("list")
            .into_iter()
            .map(|backend| backend.id)
            .collect()
    }

    /// Whether the disk takes two ids that differ only in letter case for one file. macOS and
    /// Windows do unless told otherwise, Linux does not. Asked with `glm` saved and `GLM` not.
    fn is_one_file(store: &LlmBackends) -> bool {
        store.dir().join("GLM.toml").exists()
    }

    fn agents_of(store: &LlmBackends) -> Agents {
        Agents::with_config(store.config.clone())
    }

    fn save_agent(store: &LlmBackends, name: &str, rows: &[&str]) {
        let manifest = StoredAgentManifest {
            backends: rows.iter().map(|id| AgentBackendEntry::new(*id)).collect(),
            ..Default::default()
        };
        let saved = agents_of(store).save(name, manifest);
        saved.expect("save an agent");
    }

    fn rows(store: &LlmBackends, agent: &str) -> Vec<String> {
        let agent = agents_of(store).get(agent).expect("get").expect("present");
        let rows = agent.manifest.backends.into_iter();
        rows.map(|row| row.backend).collect()
    }

    fn members(store: &LlmBackends, group: &str) -> Vec<String> {
        let group = store.get(group).expect("get").expect("present");
        group.manifest.members
    }

    #[test]
    fn a_rename_moves_every_agent_and_group_that_names_the_old_id() {
        let store = scratch("rename");
        store.save("glm", on_model("glm-4.6")).expect("save glm");
        store.save("opus", anthropic()).expect("save opus");
        for (id, members) in [
            ("solo", &["glm"][..]),
            ("team", &["opus", "glm"]),
            ("other", &["opus"]),
        ] {
            store.save(id, group(members)).expect("save a group");
        }
        save_agent(&store, "reviewer", &["glm", "opus"]);
        save_agent(&store, "scout", &["opus"]);

        let renamed = store
            .rename(&agents_of(&store), "glm", "zai", on_model("glm-5"))
            .expect("rename");
        assert_eq!((renamed.agents, renamed.groups), (1, 2));
        assert_eq!(renamed.backend.id, "zai");
        assert_eq!(renamed.backend.manifest.model, "glm-5");
        assert_eq!(ids(&store), ["opus", "other", "solo", "team", "zai"]);
        assert_eq!(rows(&store, "reviewer"), ["zai", "opus"]);
        assert_eq!(members(&store, "solo"), ["zai"]);
        assert_eq!(members(&store, "team"), ["opus", "zai"]);

        let _ = std::fs::remove_dir_all(store.config.root());
    }

    /// Where the disk ignores letter case, the last step of a rename can delete the file that the
    /// first one has written.
    #[test]
    fn a_rename_that_changes_only_the_letter_case_keeps_the_definition() {
        let store = scratch("rename-case");
        store.save("glm", on_model("glm-4.6")).expect("save");
        store.save("team", group(&["glm"])).expect("save a group");
        save_agent(&store, "reviewer", &["glm"]);

        let renamed = store
            .rename(&agents_of(&store), "glm", "GLM", on_model("glm-5"))
            .expect("rename");
        assert_eq!(renamed.backend.id, "GLM");
        assert_eq!(ids(&store), ["GLM", "team"]);
        let glm = store.get("GLM").expect("get").expect("present");
        assert_eq!(glm.manifest.model, "glm-5");
        assert_eq!(members(&store, "team"), ["GLM"]);
        assert_eq!(rows(&store, "reviewer"), ["GLM"]);

        let _ = std::fs::remove_dir_all(store.config.root());
    }

    /// Every way a rename can be refused, and that none of them changes a definition.
    #[test]
    fn a_rename_that_is_refused_changes_nothing() {
        let store = scratch("rename-refused");
        store.save("a", on_model("one")).expect("save a");
        store.save("b", on_model("two")).expect("save b");
        store.save("team", group(&["b"])).expect("save a group");
        let before = store.list().expect("list");
        let agents = agents_of(&store);

        let onto_another = store.rename(&agents, "a", "b", on_model("three"));
        assert!(matches!(onto_another, Err(Error::Exists(id)) if id == "b"));
        // Only its name in another case is there, and the agents do not go by that.
        let of_no_backend = store.rename(&agents, "A", "c", on_model("three"));
        assert!(matches!(of_no_backend, Err(Error::NotFound(id)) if id == "A"));
        let to_nonsense = store.rename(&agents, "a", "A", LlmBackendManifest::default());
        assert!(matches!(to_nonsense, Err(Error::Arguments(_))));
        let into_itself = store.rename(&agents, "team", "squad", group(&["team"]));
        assert!(matches!(into_itself, Err(Error::Arguments(why)) if why.contains("cycle")));
        assert_eq!(store.list().expect("list"), before);

        let _ = std::fs::remove_dir_all(store.config.root());
    }

    /// Some definitions can be read but not saved: an agent with an argument that no runtime has
    /// any more, a group with a member that was deleted by hand. The rename has to name the one to
    /// mend, and that before anything is on two ids.
    #[test]
    fn a_rename_that_somebody_cannot_follow_is_refused() {
        let store = scratch("rename-unfollowed");
        for id in ["glm", "spare"] {
            store.save(id, on_model(id)).expect("save");
        }
        store.save("alpha", group(&["glm", "spare"])).expect("save");
        store.save("beta", group(&["glm"])).expect("save");
        save_agent(&store, "archivist", &["glm"]);
        save_agent(&store, "reviewer", &["glm"]);
        let agents = agents_of(&store);
        let refused_for = |who: &str, why: &str| {
            let state = || (store.list().expect("list"), agents.list().expect("list"));
            let before = state();
            for to in ["GLM", "zai"] {
                let refused = store.rename(&agents, "glm", to, on_model("glm-5"));
                let text = refused.expect_err("refused").to_string();
                assert!(text.contains(who) && text.contains(why), "{text}");
            }
            assert_eq!(state(), before);
        };

        let archivist = agents.dir().join("archivist.toml");
        let definition = std::fs::read_to_string(&archivist).expect("read");
        let retired = definition.replace("[arguments]", "[arguments]\nretired = true");
        std::fs::write(&archivist, retired).expect("write");
        refused_for("agent `archivist`", "`retired`");
        std::fs::write(&archivist, definition).expect("mend");

        std::fs::remove_file(store.file("spare").path()).expect("remove");
        refused_for("group `alpha`", "`spare`");
        store.save("spare", on_model("spare")).expect("mend");

        let renamed = store.rename(&agents, "glm", "zai", on_model("glm-5"));
        let renamed = renamed.expect("everybody can follow");
        assert_eq!((renamed.agents, renamed.groups), (2, 2));

        let _ = std::fs::remove_dir_all(store.config.root());
    }

    /// After the checks a write can still fail. `from` can be gone by then, so the same rename has
    /// to be accepted once more, although by now `to` is taken: by what it has written itself.
    #[cfg(unix)]
    #[test]
    fn a_rename_that_was_cut_short_is_finished_by_the_next_one() {
        use std::os::unix::fs::PermissionsExt as _;

        for to in ["GLM", "zai"] {
            let store = scratch(&format!("rename-cut-short-{to}"));
            store.save("glm", on_model("glm-4.6")).expect("save");
            store.save("team", group(&["glm"])).expect("save a group");
            save_agent(&store, "archivist", &["glm"]);
            save_agent(&store, "reviewer", &["glm"]);
            let agents = agents_of(&store);
            let rename = |model| store.rename(&agents, "glm", to, on_model(model));
            let chmod = |mode| {
                let mode = std::fs::Permissions::from_mode(mode);
                std::fs::set_permissions(agents.dir(), mode).expect("chmod");
            };

            chmod(0o500);
            let root_writes_anyway = std::fs::write(agents.dir().join("probe"), "").is_ok();
            let cut_short = rename("glm-5");
            chmod(0o700);
            if root_writes_anyway {
                let _ = std::fs::remove_dir_all(store.config.root());
                return;
            }
            let text = cut_short.expect_err("cut short").to_string();
            assert!(text.contains(&format!("`{to}` is saved")), "{text}");
            assert!(text.contains("`archivist`, agent `reviewer`"), "{text}");
            assert_eq!(members(&store, "team"), [to]);
            assert_eq!(rows(&store, "archivist"), ["glm"]);

            let another = rename("glm-6").expect_err("not what was written");
            assert!(
                matches!(&another, Error::Exists(_) | Error::NotFound(_)),
                "{another}"
            );
            let finished = rename("glm-5").expect("finish");
            assert_eq!((finished.agents, finished.groups), (2, 0));
            assert_eq!(finished.backend.manifest.model, "glm-5");
            assert_eq!(rows(&store, "archivist"), [to]);
            assert_eq!(rows(&store, "reviewer"), [to]);
            let mut left = [to, "team"];
            left.sort_unstable();
            assert_eq!(ids(&store), left);

            let _ = std::fs::remove_dir_all(store.config.root());
        }
    }

    /// Moving many agents takes a while, and nobody has to stop working for it.
    #[test]
    fn a_rename_undoes_nothing_that_is_saved_while_it_runs() {
        let store = scratch("rename-meanwhile");
        store.save("glm", on_model("glm-4.6")).expect("save");
        save_agent(&store, "retiree", &["glm"]);
        save_agent(&store, "reviewer", &["glm"]);
        let agents = agents_of(&store);
        let backends = store.list().expect("list");
        let users = store.users(&agents, backends, "glm", "zai", &on_model("glm-5"));
        let users = users.expect("everybody can follow");
        let zai = store.save("zai", on_model("glm-5")).expect("save");

        let mut edited = agents.get("reviewer").expect("get").expect("present");
        let prompt = serde_json::json!("be brief");
        let arguments = &mut edited.manifest.arguments;
        arguments.insert("system_prompt".into(), prompt.clone());
        agents.save("reviewer", edited.manifest).expect("an edit");
        assert!(agents.delete("retiree").expect("delete"));

        let renamed = store.move_users(&agents, &users, "glm", zai);
        assert_eq!(renamed.expect("move").agents, 1);
        assert_eq!(rows(&store, "reviewer"), ["zai"]);
        let reviewer = agents.get("reviewer").expect("get").expect("present");
        assert_eq!(reviewer.manifest.arguments["system_prompt"], prompt);
        assert!(agents.get("retiree").expect("get").is_none());

        let _ = std::fs::remove_dir_all(store.config.root());
    }

    #[test]
    fn a_group_that_cannot_be_saved_does_not_stop_a_rename_for_the_others() {
        let store = scratch("rename-group-fails");
        for id in ["glm", "spare"] {
            store.save(id, on_model(id)).expect("save");
        }
        store.save("alpha", group(&["glm", "spare"])).expect("save");
        store.save("beta", group(&["glm"])).expect("save");
        let agents = agents_of(&store);
        let backends = store.list().expect("list");
        let users = store.users(&agents, backends, "glm", "zai", &on_model("glm-5"));
        let users = users.expect("everybody can follow");
        let zai = store.save("zai", on_model("glm-5")).expect("save");
        std::fs::remove_file(store.file("spare").path()).expect("remove");

        let cut_short = store.move_users(&agents, &users, "glm", zai);
        let text = cut_short.expect_err("cut short").to_string();
        assert!(
            text.contains("group `alpha`") && !text.contains("beta"),
            "{text}"
        );
        assert_eq!(members(&store, "alpha"), ["glm", "spare"]);
        assert_eq!(members(&store, "beta"), ["zai"]);

        let _ = std::fs::remove_dir_all(store.config.root());
    }

    /// On a disk that ignores letter case a new `GLM` would be written over `glm`, which goes on
    /// being called that.
    #[test]
    fn an_id_is_taken_when_its_file_is() {
        let store = scratch("case-taken");
        store.save("glm", on_model("glm-4.6")).expect("save glm");
        store.save("zai", on_model("glm-5")).expect("save zai");
        let before = store.list().expect("list");
        let one_file = is_one_file(&store);

        let renamed = store.rename(&agents_of(&store), "zai", "GLM", on_model("glm-5"));
        let created = store.save("GLM", on_model("glm-5"));
        if one_file {
            assert!(matches!(renamed, Err(Error::Exists(id)) if id == "glm"));
            assert!(matches!(created, Err(Error::Exists(id)) if id == "glm"));
            assert_eq!(store.list().expect("list"), before);
        } else {
            renamed.expect("there is no such file yet");
            created.expect("its own file");
            assert_eq!(ids(&store), ["GLM", "glm"]);
        }

        let _ = std::fs::remove_dir_all(store.config.root());
    }

    /// A group has no login of its own, so its credential is blank rather than the misleading
    /// `runtime:` an unset runtime would otherwise read as.
    #[test]
    fn a_groups_credential_is_blank() {
        assert_eq!(group(&["anthropic"]).credential(), "");
    }
}
