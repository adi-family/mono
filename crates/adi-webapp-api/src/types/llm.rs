use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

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
