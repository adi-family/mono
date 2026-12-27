use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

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
