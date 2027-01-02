//! Agent manifests, storage, and execution adapters for ADI.
//!
//! ```
//! # let tmp = std::env::temp_dir().join(format!("adi-agents-doctest-{}", std::process::id()));
//! # let _ = std::fs::remove_dir_all(&tmp);
//! use adi_agents::{Agents, AgentManifest};
//! use adi_agents::arguments::PtyClaudeArguments;
//!
//! # let store = Agents::with_config(adi_config::Config::with_root(&tmp));
//! // In real code: let store = Agents::open();
//! let spec = AgentManifest {
//!     backend: Some("pty:claude".into()),
//!     arguments: PtyClaudeArguments {
//!         model: Some("opus".into()),
//!         ..Default::default()
//!     },
//!     ..Default::default()
//! };
//! let saved = store.save("athz-solver", spec)?;
//! assert_eq!(saved.name, "athz-solver");
//! assert_eq!(saved.manifest.executor(), "pty");
//! assert!(saved.manifest.created_at > 0);
//!
//! assert_eq!(store.list()?.len(), 1);
//! assert!(store.delete("athz-solver")?);
//! # std::fs::remove_dir_all(&tmp).ok();
//! # Ok::<(), adi_agents::Error>(())
//! ```

mod agent;
pub mod analytics;
pub mod arguments;
mod auto_title;
pub mod avatar;
pub mod awaits;
mod backend;
mod backends;
mod definitions;
mod diagnostics;
pub mod dispatch;
mod error;
mod events;
pub mod feedback;
pub mod goals;
mod knowledge;
mod launch;
pub mod launcher;
mod lease;
mod limits;
pub mod llm;
pub mod marker;
pub mod mcp_client;
mod mcp_servers;
mod memo;
pub mod migrations;
pub(crate) mod notices;
pub mod overrides;
mod prelude;
pub mod progress;
pub mod questions;
pub mod review;
mod run;
pub mod runner;
pub mod spawn;
pub mod store;
mod tool_help;
pub mod trace;
mod workspace;

use std::collections::BTreeMap;
use std::fmt::Write as _;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use adi_config::{Config, ConfigFile, now_unix};
use adi_events::Event as _;

pub use agent::{
    Agent, AgentManifest, CodeOnly, MANIFEST_VERSION, RawAgentArguments, SecretAttachment,
    StoredAgent, StoredAgentManifest, UNVERSIONED, contains_json_null,
};
pub use auto_title::{AutoTitleSettings, clean_adi_refs};
pub use avatar::{AvatarBytes, AvatarError, MAX_AVATAR_BYTES};
pub use backend::Backend;
/// A tool as a model is told about it — see [`Agents::simulated_tools`].
pub use backends::harness::tools::{CodeTools, ToolDeclaration};
pub use error::{Error, Result};
pub use events::{
    AgentDeleted, AgentGoalClosed, AgentGoalGivenUp, AgentGoalMet, AgentGoalNudged, AgentGoalSet,
    AgentQuestionAnswered, AgentQuestionAsked, AgentRunDeleted, AgentRunFinished, AgentRunIdle,
    AgentRunReported, AgentRunStarted, AgentRunStopped, AgentRunWaitingOnUnlock, AgentSaved,
    AgentSpawnRefused, RUN_REPORTED, event_catalog, event_types,
};
pub use feedback::{
    AdiReport, AdiReportsPolicy, EffectiveAdiReports, REPORT_RESOLVED_EVENT, SendOutcome,
    approve_pending_report, decline_pending_report,
};
pub use lease::{
    CAP_ENV as LEASE_CAP_ENV, CAP_URL_ENV as LEASE_CAP_URL_ENV, LeaseCapability, LeaseRef,
    LeaseValues,
};
pub use limits::{DEFAULT_MAX_CONCURRENT_RUNS, RunLimits, RunLoad, SpawnPolicy};
pub use llm::{
    AgentBackendEntry, Classification, Hold, HoldKey, HoldScope, Holds, LimitClass, LimitRule,
    LlmBackend, LlmBackendManifest, LlmSettings, Probe, ResolvedBackend, ResolvedChain, Resume,
};
pub use marker::{Marker, Settled, Woke};
pub use overrides::RunOverrides;
pub use progress::{BackendCapabilities, Step, ToolStatus, TurnContent, TurnMetrics, capabilities};
pub use run::{
    Launch, LaunchOptions, Peek, RunInfo, RunLifecycle, Sent, Turn, capture_pane, is_runnable,
    running_sessions, send_keys, session_name,
};
pub use store::{
    MAX_REACTION_EMOJI_BYTES, MAX_REACTIONS_PER_MESSAGE, TurnReaction, agent_reactor_id,
    valid_reaction_emoji,
};

use agent::validate_name;
use backends::adi_events as turn_events;
use knowledge::rescope_base;
use runner::{
    ImageDelivery, RunEvent, RunSpec, Runner, Session, human::HumanRunner, runner_for, runner_of,
};
use store::{
    Answer, AnsweredBy, Ask, Opening, QueueMode, SessionRecord, SessionRef, SessionStore,
    assistant_turn, now_ms, user_turn,
};
use workspace::CONV_ENV;

const AGENTS_MODULE: &str = "agents";
const SESSIONS_MODULE: &str = "sessions";
const MANIFEST_EXT: &str = "toml";

/// The `terminal_reason` of a run that ended with an engine which could not be started, for its
/// first turn or a later one ([`note_launch_failure`](Agents::note_launch_failure)).
///
/// Deliberately not a word any engine uses: every other value in that field is the engine's own
/// verdict (`completed`, `api_error`, …), and a reader must be able to tell "the model stopped for
/// this reason" from "there was no model — the command could not be spawned".
const LAUNCH_FAILED: &str = "launch_failed";

/// The `terminal_reason` of a run whose launch went silent for longer than it may
/// ([`note_finished`](Agents::note_finished), ADI-MONO-218) — distinct from [`LAUNCH_FAILED`],
/// which is the launcher itself saying why nothing started. This means that it said nothing at
/// all: most likely its process died before the runner's first pid write.
const LAUNCH_LOST: &str = "launch_lost";

/// The `terminal_reason` of a run whose process exited without writing a terminal result/metrics
/// record even though its runner always emits metrics on normal completion (ADI-46) — e.g. killed
/// mid-turn, OOM, or crashed before emitting `"type":"result"`. Ensures `adi.agents.run.finished`
/// reports `is_error: true` rather than looking like a clean completion.
pub(crate) const EXITED_WITHOUT_RESULT: &str = "exited_without_result";

/// The `terminal_reason` [`Agents::reap_abandoned_run`] gives a run whose polling await sat
/// abandoned (ADI-55) long enough that nothing still running could plausibly resolve it — the
/// process behind it had, true to [`run::RunLifecycle::Waiting`]'s own design, long since exited
/// to wait for a wake that was never coming.
const PROCESS_EXITED_WHILE_WAITING: &str = "process_exited_while_waiting";

/// The `terminal_reason` [`Agents::stop_run`] gives a run it found nothing live to signal, but
/// which was still parked on a pending await (ADI-55) — an operator's own way to end one before
/// [`Agents::reap_abandoned_run`] would have judged it abandoned on its own.
const STOPPED_WHILE_WAITING: &str = "stopped_while_waiting";

/// How long a session may sit [`launching`](store::SessionRecord::launching) without a sign of
/// life before [`note_finished`](Agents::note_finished) gives up on it and records
/// [`LAUNCH_LOST`] rather than waiting forever (ADI-MONO-218).
///
/// A launch gives one before each command of its prelude and none while the command runs, so this
/// has to outlast the slowest command there can be and everything between that and the pid. In
/// 1,243 launches the longest silence was 41 s. More than this would only let what a dead launcher
/// left behind keep its place under the [run cap](RunLimits) for longer.
const LAUNCHING_GRACE_MS: u64 = prelude::TIMEOUT_MS + 60_000;

/// The `terminal_reason` of a turn refused because its lease had no live value and the effective
/// `missing` is `"fail"` (ADI-MONO-181 P2.7,
/// [`fail_turn_for_missing_lease`](Agents::fail_turn_for_missing_lease)) — its own word, distinct
/// from [`LAUNCH_FAILED`], because a reader who sees it should learn "the key wasn't there", not
/// "something tried to run and couldn't".
const LEASE_MISSING_FAILED: &str = "lease_missing";

/// How far back [`Agents::spawn_refusals`] looks for a launch to weigh against the caller's
/// current `can_spawn` (ADI-MONO-114) — long enough to catch an agent that only launches another
/// occasionally, short enough that a refusal nobody has repeated in months does not sit on the
/// list forever.
const SPAWN_REFUSAL_WINDOW_MS: u64 = 30 * 24 * 60 * 60 * 1_000;

/// How long a stopped run is given to end itself before it is killed.
///
/// Long enough for a vendor CLI to finish the request it is blocked on and write out what it has;
/// short enough that a human who clicked Stop does not sit watching a run they have already ended.
/// A run that ignores the whole of it was never going to stop cooperatively.
const STOP_GRACE: Duration = Duration::from_secs(5);

/// Serializes "is a turn already running?" with the send that follows it.
///
/// A session has one log slot, so one turn may be in flight at a time. The app server answers
/// requests concurrently and an open chat polls *two* endpoints a second — the run list and the
/// transcript, both of which advance the queue — so without this the check and the send could
/// interleave and start two children into the same slot, each clobbering the other's log. Turn
/// starts are rare, so one gate for all conversations is enough. A start can hold it for seconds,
/// though (a tool sync, a token refresh), so a read never waits for it ([`try_turn_gate`]), and
/// what anybody else read before the wait decides nothing after it.
/// The channels daemon and app now both advance conversations, so the thread mutex is paired
/// with an OS file lock covering the same critical section in every process using this store.
static TURN_GATE: Mutex<()> = Mutex::new(());

struct TurnGuard {
    file: std::fs::File,
    /// `None` when the gate was only [tried](try_turn_gate) for.
    _thread: Option<MutexGuard<'static, ()>>,
}

impl Drop for TurnGuard {
    /// Unlocked, not merely closed: a child that another thread is spawning right now has a copy of
    /// the descriptor until it execs, and that copy would keep the gate taken with nobody behind
    /// it. Ahead of the thread half, so that the next local thread finds the file free.
    fn drop(&mut self) {
        let _ = self.file.unlock();
    }
}

/// Hold the turn gate. A previous panic while holding it says nothing about what is on disk, so a
/// poisoned lock is taken anyway rather than propagating that panic into every later turn.
fn turn_gate(config: &Config) -> Result<TurnGuard> {
    let thread = TURN_GATE.lock().unwrap_or_else(PoisonError::into_inner);
    let file = turn_lock(config)?;
    file.lock()?;
    Ok(TurnGuard {
        file,
        _thread: Some(thread),
    })
}

/// Hold the turn gate, or `None` at once when somebody else does — for a look, which has the rest
/// of its answer to give and comes round again.
///
/// The file half alone, because it belongs to the open file and so keeps the threads of one process
/// apart as well. The thread half is one for every store this process has open, and a look at one
/// of them has no reason to stop for a start in another.
fn try_turn_gate(config: &Config) -> Option<TurnGuard> {
    // What can't be locked now can't be at the next look either, and that is half a second away.
    static WARNED: std::sync::Once = std::sync::Once::new();
    let tried = turn_lock(config).and_then(|file| match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(std::fs::TryLockError::WouldBlock) => Ok(None),
        Err(std::fs::TryLockError::Error(error)) => Err(error.into()),
    });
    match tried {
        Ok(file) => file.map(|file| TurnGuard {
            file,
            _thread: None,
        }),
        Err(error) => {
            WARNED.call_once(|| {
                tracing::warn!(%error, "couldn't lock the agent turn queue; leaving messages queued");
            });
            None
        }
    }
}

/// The file half of the [turn gate](TURN_GATE), open and not yet locked.
///
/// The lock file is permanent: replacing/removing it could give two processes different inodes
/// to lock. Closing the handle (including process exit) releases ownership without stale files.
fn turn_lock(config: &Config) -> Result<std::fs::File> {
    let sessions = config.module("sessions");
    sessions.ensure_dir()?;
    let mut options = std::fs::OpenOptions::new();
    options.read(true).write(true).create(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    Ok(options.open(sessions.raw_path("turn.lock"))?)
}

/// What became of the messages that waited, when a turn was to be [started from
/// them](Agents::start_from_queue).
enum Started {
    /// An engine is answering these.
    Launched(Launch, Vec<store::QueuedMessage>),
    /// No turn was begun, and whatever is in the queue is still there.
    Nothing,
    /// They are in the transcript, with the reason why nobody will answer them.
    Failed(Error),
}

/// What a look did about a conversation's queue ([`Agents::advance_queue`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Advanced {
    /// The messages are in the transcript now, whether or not an engine came up to answer them.
    Started,
    /// Nothing waits, or what waits may not start yet.
    Nothing,
    /// Something waits, and somebody else has the turn gate. The next look tries again.
    Busy,
}

/// An on-disk agent registry.
#[derive(Clone)]
pub struct Agents {
    config: Config,
    /// The store's definitions as last parsed (see [`definitions`]), shared by every clone: the
    /// control panel gives each of its pollers one, and they all read the same files.
    definitions: std::sync::Arc<definitions::Definitions>,
    /// Where a leased turn's live value comes from (P1.8) —
    /// `None` for every `Agents` nothing has called [`Agents::with_lease_values`] on, which today
    /// is all of them: the real source is `adi-app`'s own in-memory `Lease` table, and that table
    /// doesn't exist until phase 2 (P2.3). See [`LeaseValues`] for why a test installs one here
    /// instead of this crate depending on `adi-app`.
    ///
    /// Doubles, from phase 3 on, as *which process this is*: `adi-app`'s own `Agents` is the only
    /// one anything ever calls [`Agents::with_lease_values`] on, so `Some` here also means "this is
    /// the one process §11 says is allowed to start a leased turn" — see `apply_lease_capability`
    /// and the P3.4 gate in `deliver_with`/`advance_queue`.
    lease_values: Option<std::sync::Arc<dyn LeaseValues>>,
    /// Where a child forwards `adi-mono agents run` to reach this lease
    /// (ADI-MONO-182 P3.1) —
    /// `http://127.0.0.1:<adi-app's own port>`, pushed into a leased run's environment as
    /// [`lease::CAP_URL_ENV`] beside its capability. `None` everywhere `lease_values` is `None`,
    /// for the same reason: there is nowhere on loopback for a forwarded request to land.
    lease_url: Option<String>,
}

impl std::fmt::Debug for Agents {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Agents")
            .field("config", &self.config)
            .field("lease_values", &self.lease_values.is_some())
            .field("lease_url", &self.lease_url)
            .finish_non_exhaustive()
    }
}

impl Default for Agents {
    fn default() -> Self {
        Self::open()
    }
}

/// The agent as one conversation runs it: its definition with that session's own
/// [overrides](overrides) laid over it.
///
/// Every turn re-reads the manifest — that is deliberate, and it is what lets an edit to an agent
/// reach a chat already open — so this is the one place the difference between "the agent" and "the
/// agent this run was started as" is restored. Borrowed for a session that overrides nothing, which
/// is nearly all of them.
fn as_run<'a>(agent: &'a StoredAgent, record: &SessionRecord) -> std::borrow::Cow<'a, StoredAgent> {
    use std::borrow::Cow;
    // Weakest to strongest, and this is the whole of the settings order: the backend's own values,
    // then the agent row's overrides — both already folded into the pinned row — and then this
    // run's, laid on top. A conversation opened before chains existed, or by a caller with none to
    // give, has no pin and reads exactly as it always did.
    let on_backend = match record.chain.as_ref().and_then(llm::PinnedChain::current) {
        Some(row) => Cow::Owned(row.apply(agent)),
        None => Cow::Borrowed(agent),
    };
    match &record.overrides {
        Some(overrides) => Cow::Owned(overrides.apply(&on_backend).into_owned()),
        None => on_backend,
    }
}

/// What to say to somebody whose agent cannot be run because nothing says what to run it on.
///
/// One sentence, one fix. Since v3 the runtime comes from the chain, so "no rows" and "rows naming
/// backends that are gone" are the same failure with the same answer: point the agent at a backend
/// that exists.
fn no_runtime(name: &str) -> String {
    format!(
        "agent `{name}` names no LLM backend that exists, so there is no runtime to run it on — \
         give it one with `adi-mono agents save {name} --llm <backend>` (`adi-mono llm backends` \
         lists them)"
    )
}

/// Whether this definition still has to be told what runtime it runs on.
///
/// Two ways it does not: it is an unmigrated file that carries its own (below
/// [`RUNTIME_FROM_CHAIN`](agent::RUNTIME_FROM_CHAIN)), or it names no backend to derive one from —
/// and an agent with no chain has no runtime, which is a thing to say at launch rather than to
/// paper over here.
///
/// A *blank* runtime counts as none, and that is not pedantry. Before v3 the field was a bare
/// `Backend` with no skip: an older adi opening this store reads a v3 file, finds no `backend =`
/// line, defaults it to the empty backend — and writes `backend = ""` the moment anything saves
/// that agent. The file still says version 3, so no migration would offer to look at it again, and
/// a `Some("")` that blocked hydration would leave the agent runtime-less for good. Treating it as
/// absent heals it on the next read, and the save after that drops the line.
fn needs_runtime<Args>(manifest: &AgentManifest<Args>) -> bool {
    manifest.backend.as_ref().is_none_or(Backend::is_unset) && !manifest.backends.is_empty()
}

/// Whether this definition's runtime is the chain's to say, and so must not be written into the
/// file.
///
/// Both conditions matter. Below [`RUNTIME_FROM_CHAIN`](agent::RUNTIME_FROM_CHAIN) the field *is*
/// the file's, and an unmigrated definition has to keep working exactly as it did. At v3 and above
/// it is the head of the chain's — *when there is a chain*: an agent that lists no backends has
/// nothing to derive a runtime from, so the `backend =` line stays what it always was, its own
/// declaration. That is what keeps a `pty:claude` or `process:codex` agent — which drives a CLI and
/// never asks an LLM backend anything — a legal thing to write.
fn derives_runtime<Args>(manifest: &AgentManifest<Args>) -> bool {
    manifest.version >= agent::RUNTIME_FROM_CHAIN && !manifest.backends.is_empty()
}

/// The definition as its file is to have it, or why no save can write it.
///
/// A definition whose runtime is derived does not store it, so whatever the caller is holding —
/// almost always the value [`Agents::get`] derived on the way out — is dropped rather than written
/// back. Saving a *derived* field would put a second answer in the file, and the stale copy is the
/// one that wins the day somebody edits the chain.
fn storable<Args: serde::Serialize>(
    manifest: &mut AgentManifest<Args>,
) -> Result<StoredAgentManifest> {
    if derives_runtime(manifest) {
        manifest.backend = None;
    }
    let stored = manifest.to_stored()?;
    arguments::validate_builtin(&stored)?;
    llm::validate_rows(&stored.backends)?;
    Ok(stored)
}

/// Give a definition the runtime of the backend at the head of its chain.
///
/// The head, and not the row a run ends up on: this is the agent's runtime *as a definition* — what
/// a listing shows and what the argument schema is built from — and a new conversation starts on row
/// 1. A run that fails over to a row on another runtime is patched again by
/// [`ResolvedBackend::apply`](llm::ResolvedBackend::apply), which is the only place a runtime is
/// allowed to differ from this one.
///
/// A row naming a backend that no longer exists leaves the runtime unset rather than skipping to
/// row 2: the agent as written starts on a backend that is gone, and quietly answering with the
/// next one's runtime would hide that.
fn hydrate_runtime<Args>(
    manifest: &mut AgentManifest<Args>,
    catalog: &BTreeMap<String, llm::LlmBackendManifest>,
) {
    manifest.backend = manifest
        .backends
        .first()
        .and_then(|row| catalog.get(&row.backend))
        .map(|backend| backend.runtime.clone());
}

fn chain_for(
    config: &Config,
    agent: &StoredAgent,
    start_at: Option<&llm::StartAt>,
    only: Option<&str>,
) -> Result<Option<llm::PinnedChain>> {
    if agent.manifest.backends.is_empty() {
        return Ok(None);
    }
    let catalog = llm::catalog(llm::LlmBackends::with_config(config.clone()).list()?);
    let chain = llm::ResolvedChain::resolve(&agent.manifest.backends, &catalog, start_at, only)?;
    Ok(Some(chain.pin()))
}

/// The agent's enabled tools, plus the knowledge CLI when it has knowledge to reach.
///
/// Everywhere else in this platform a tool is opt-in and nothing is added on an agent's behalf.
/// This is the single exception, and it is not a convenience: `memory = true` and a ticked base
/// are already the operator saying "this agent works with knowledge", and there is exactly one
/// way for it to do that — `adi-knowledge` on its `PATH`. Leaving the shim out would turn both
/// settings into decorations that read as enabled.
///
/// Idempotent: an agent that already has the tool ticked gets its list back unchanged, in its own
/// order, so the `.bin` does not churn between launches.
fn with_knowledge_tool(bin_tools: &[String], knowledge: &knowledge::RunKnowledge) -> Vec<String> {
    let mut out = bin_tools.to_vec();
    if !knowledge.is_empty() && !out.iter().any(|id| id == adi_tools::SYS_KNOWLEDGE) {
        out.push(adi_tools::SYS_KNOWLEDGE.to_string());
    }
    out
}

/// The agent's enabled tools, plus the agents CLI when its `can_spawn` names anything — the same
/// rule [`with_knowledge_tool`] follows, for the same reason: `can_spawn` is the operator saying
/// this agent's runs may launch others, and there is exactly one way for a run to do that,
/// `adi-agents` (`sys-agents`) on its `PATH`.
///
/// Idempotent, like its sibling: an agent that already has the tool ticked gets its list back
/// unchanged, in its own order.
fn with_spawn_tool(bin_tools: &[String], can_spawn: &[String]) -> Vec<String> {
    let mut out = bin_tools.to_vec();
    if !can_spawn.is_empty() && !out.iter().any(|id| id == adi_tools::SYS_AGENTS) {
        out.push(adi_tools::SYS_AGENTS.to_string());
    }
    out
}

/// Everything that might bring a stopped run back to life on its own, for every run of one agent at
/// once — what [`Agents::note_finished`] gates a run's ending on, and what [`RunLifecycle`] reads to
/// tell "waiting" from "finished". Built once per listing rather than asked per run: nothing is
/// pending in the overwhelming majority of conversations, and asking per row made that the *empty*
/// answer the expensive one (the same reasoning `sessions_with_queue` and the webapp's own
/// `Waiting`/`Awaiting` pay this cost for).
/// Batched liveness and pending-wake snapshot across all agents (used by `GET /api/agents`).
#[derive(Debug, Clone, Default)]
pub struct AgentsStatusSnapshot {
    pub load: RunLoad,
    pub running_agents: std::collections::HashSet<String>,
    pub pending_wake_agents: std::collections::HashSet<String>,
}

/// One stopped headless run whose ending [`Agents::reconcile_unfinished_runs`] just recorded and
/// announced on the event bus.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReconciledRun {
    pub agent: String,
    pub run_id: String,
    pub is_error: bool,
    pub terminal_reason: Option<String>,
}

impl ReconciledRun {
    fn of(agent: &str, run_id: &str, outcome: &store::RunOutcome) -> Self {
        Self {
            agent: agent.to_string(),
            run_id: run_id.to_string(),
            is_error: outcome.is_error,
            terminal_reason: outcome.terminal_reason.clone(),
        }
    }
}

struct Pending {
    /// Conversations with a pending [`awaits::Await`] — a background job is one, since
    /// [`crate::backends::jobs`] registers its wake the same way.
    awaiting: std::collections::HashSet<String>,
    queued: std::collections::HashSet<String>,
    /// Conversations blocked on an unanswered [`store::Ask`].
    asked: std::collections::HashSet<String>,
}

impl Pending {
    fn of(config: &Config, store: &SessionStore, agent: &str) -> Self {
        Self {
            awaiting: awaits::Awaits::with_config(config.clone())
                .list()
                .into_iter()
                .filter(|a| a.agent == agent)
                .map(|a| a.conv)
                .collect(),
            // Before the queue, because that is where a commit of another process moves an answer:
            // read the other way round, one given in between would be seen in neither.
            asked: store
                .all_pending_questions()
                .into_iter()
                .filter(|a| a.agent == agent)
                .map(|a| a.conv)
                .collect(),
            queued: store.sessions_with_queue(agent),
        }
    }

    /// Whether this conversation is going to move again on its own once its turn ends.
    fn blocks(&self, run_id: &str) -> bool {
        self.awaiting.contains(run_id)
            || self.queued.contains(run_id)
            || self.asked.contains(run_id)
    }

    /// Whether *anything* of this agent's is going to move again on its own — the one-agent-row
    /// answer `GET /api/agents` needs without listing every run.
    fn any(&self) -> bool {
        !self.awaiting.is_empty() || !self.queued.is_empty() || !self.asked.is_empty()
    }

    fn state_of(&self, running: bool, run_id: &str) -> RunLifecycle {
        if running {
            RunLifecycle::Running
        } else if self.blocks(run_id) {
            RunLifecycle::Waiting
        } else {
            RunLifecycle::Finished
        }
    }
}

/// Summary of a conversation linked to a task, returned by [`Agents::task_conversations`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TaskSessionSummary {
    pub agent: String,
    pub run_id: String,
    pub title: String,
    pub preview: String,
    pub turn_count: usize,
    pub started_at: u64,
    pub last_activity: u64,
    pub running: bool,
}

/// Linked conversation summary for one task, returned by [`Agents::task_conversation_summaries`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TaskConversationSummary {
    pub count: usize,
    /// Distinct agent names currently running a conversation linked to this task.
    pub running_agents: Vec<String>,
}

fn collect_task_id_mentions<'a>(
    text: &str,
    known: &std::collections::HashSet<&'a str>,
    out: &mut std::collections::HashSet<&'a str>,
) {
    for token in text.split(|c: char| !(c.is_ascii_alphanumeric() || c == '-' || c == '_')) {
        if !token.is_empty()
            && let Some(&matched) = known.get(token)
        {
            out.insert(matched);
        }
    }
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

impl Agents {
    #[must_use]
    pub fn open() -> Self {
        Self {
            config: Config::open(),
            definitions: std::sync::Arc::default(),
            lease_values: None,
            lease_url: None,
        }
    }

    #[must_use]
    pub fn with_config(config: Config) -> Self {
        Self {
            config,
            definitions: std::sync::Arc::default(),
            lease_values: None,
            lease_url: None,
        }
    }

    /// Install the live source a leased turn's layer (P1.8) and the
    /// Test button (§5, P1.10) ask for a user's value — a builder, not a setter, since nothing
    /// outside a test has a real one to give before phase 2.
    #[must_use]
    pub fn with_lease_values(mut self, source: std::sync::Arc<dyn LeaseValues>) -> Self {
        self.lease_values = Some(source);
        self
    }

    /// The live lease source installed on this store, or `None` for the ordinary `Agents` every
    /// launch and turn runs on today. Public so a caller building the Test button's own
    /// [`llm::Asker`](llm::ondemand::Asker) — which has no other way to reach it — can ask the
    /// same `Agents` it already holds, rather than this crate growing a second public setter.
    #[must_use]
    pub fn lease_values(&self) -> Option<&dyn LeaseValues> {
        self.lease_values.as_deref()
    }

    /// Install the loopback address a leased run's children forward `adi-mono agents run` to
    /// (ADI-MONO-182 P3.1) — `adi-app` calls this with its own
    /// listener's address; nothing else has anywhere for a forwarded launch to land.
    #[must_use]
    pub fn with_lease_url(mut self, url: String) -> Self {
        self.lease_url = Some(url);
        self
    }

    /// The address installed by [`Self::with_lease_url`], or `None` everywhere nothing has.
    #[must_use]
    pub fn lease_url(&self) -> Option<&str> {
        self.lease_url.as_deref()
    }

    #[must_use]
    pub fn config(&self) -> &Config {
        &self.config
    }

    fn clone_handle(&self) -> Self {
        Self {
            config: self.config.clone(),
            definitions: std::sync::Arc::clone(&self.definitions),
            lease_values: self.lease_values.clone(),
            lease_url: self.lease_url.clone(),
        }
    }

    #[must_use]
    pub fn dir(&self) -> PathBuf {
        self.config.module(AGENTS_MODULE).dir().to_path_buf()
    }

    /// Directory holding uploaded custom agent avatars (`~/.adi/mono/agents/avatars`).
    #[must_use]
    pub fn avatars_dir(&self) -> PathBuf {
        self.dir().join("avatars")
    }

    /// Validate and store an uploaded avatar image, returning `(avatar_value, avatar_url)`.
    ///
    /// # Errors
    /// Returns [`AvatarError`] if the image is invalid or cannot be written.
    pub fn store_avatar(
        &self,
        content_type: &str,
        bytes: &[u8],
    ) -> std::result::Result<(String, String), AvatarError> {
        avatar::store_avatar(&self.avatars_dir(), content_type, bytes)
    }

    /// Read a stored uploaded avatar image by filename (`<hash>.<ext>`).
    #[must_use]
    pub fn read_avatar(&self, filename: &str) -> Option<AvatarBytes> {
        avatar::read_avatar(&self.avatars_dir(), filename)
    }

    fn agent_file(&self, name: &str) -> ConfigFile<StoredAgentManifest> {
        self.config.module(AGENTS_MODULE).manifest_file(name)
    }

    /// Returns registered agents sorted by name.
    ///
    /// # Errors
    /// Returns store I/O or manifest decoding errors.
    pub fn list(&self) -> Result<Vec<StoredAgent>> {
        let entries = match std::fs::read_dir(self.dir()) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(Error::Io(e)),
        };

        let module = self.config.module(AGENTS_MODULE);
        let mut agents = Vec::new();
        // Read once for the whole listing rather than per definition: hydrating 80 agents would
        // otherwise re-read the backend registry 80 times to answer the same question.
        let mut catalog = None;
        for entry in entries {
            let entry = entry?;
            if !entry.file_type()?.is_file() {
                continue;
            }
            let Ok(file_name) = entry.file_name().into_string() else {
                continue;
            };
            let Some(name) = file_name.strip_suffix(&format!(".{MANIFEST_EXT}")) else {
                continue;
            };
            if validate_name(name).is_err() {
                continue;
            }
            let mut manifest = self.definitions.load(&module, name)?;
            if needs_runtime(&manifest) {
                let catalog = match catalog.as_ref() {
                    Some(catalog) => catalog,
                    None => catalog.insert(self.backend_catalog()?),
                };
                hydrate_runtime(&mut manifest, catalog);
            }
            agents.push(Agent {
                name: name.to_string(),
                manifest,
            });
        }
        agents.sort_by(|a, b| a.name.cmp(&b.name));
        self.definitions.keep_only(&agents);
        Ok(agents)
    }

    /// Every agent whose own `can_spawn` would let it launch `agent` — the reverse of everyone's
    /// `can_spawn`, computed by walking the whole store rather than kept a second time anywhere
    /// (see [`AgentManifest::can_spawn`]). Answers a listing's worth of "who can be launched by
    /// whom", not just one row: a caller building a page of agents should call [`Self::list`] once
    /// and pass it to [`spawn::spawned_by`] directly rather than one lookup per row.
    ///
    /// # Errors
    /// Returns whatever [`Self::list`] does.
    pub fn spawned_by(&self, agent: &StoredAgent) -> Result<Vec<String>> {
        Ok(spawn::spawned_by(&self.list()?, agent))
    }

    /// What enforcing `can_spawn` today would have stopped, going back
    /// [`SPAWN_REFUSAL_WINDOW_MS`]: every `agent:<name>` launch on record whose target does not
    /// match that caller's *current* rules, grouped caller → target (ADI-MONO-114).
    ///
    /// Derived fresh from the sessions store on every call — the event bus keeps no readable
    /// history of its own, so this is the only way to answer "what would `enforce` have stopped",
    /// and it is why a row here covers a launch made long before this shipped exactly as well as
    /// one made yesterday. It is also why a row disappears the moment its caller's `can_spawn` is
    /// widened to cover it: the next call re-reads the rule, not a snapshot of the old verdict.
    ///
    /// # Errors
    /// Returns whatever [`Self::list`] does.
    pub fn spawn_refusals(&self) -> Result<Vec<spawn::Refusal>> {
        Ok(self.spawn_refusals_among(&self.list()?))
    }

    /// [`Self::spawn_refusals`] for a caller that already holds [`Self::list`]'s result — a page
    /// of agents does, and reading every definition a second time to answer this was most of
    /// what the page cost.
    #[must_use]
    pub fn spawn_refusals_among(&self, all: &[StoredAgent]) -> Vec<spawn::Refusal> {
        let projects: BTreeMap<&str, Option<&str>> = all
            .iter()
            .map(|a| (a.name.as_str(), a.manifest.project.as_deref()))
            .collect();
        let since = now_ms().saturating_sub(SPAWN_REFUSAL_WINDOW_MS);
        // Collected before handing to `spawn::refusals` rather than streamed straight through it:
        // the pure grouping function borrows `caller`/`target` for the whole call, so the strings
        // it borrows from have to outlive it.
        let launches: Vec<(String, String, Option<String>, u64)> = self
            .sessions()
            .launches_since(since)
            .into_iter()
            .filter_map(|(target, launched_by, started_at)| {
                let caller = launched_by
                    .strip_prefix(launcher::AGENT_PREFIX)?
                    .to_string();
                let project = projects
                    .get(target.as_str())
                    .copied()
                    .flatten()
                    .map(str::to_string);
                Some((caller, target, project, started_at))
            })
            .collect();
        spawn::refusals(
            all,
            launches
                .iter()
                .map(|(caller, target, project, at)| spawn::Launch {
                    caller,
                    target,
                    target_project: project.as_deref(),
                    at: *at,
                }),
        )
    }

    /// Add or remove one rule in a named agent's `can_spawn`, leaving everything else on its
    /// definition untouched (ADI-MONO-114) — what the "would have been refused" list's Allow
    /// button sends, and what editing "Can be launched by" from a target's own page sends (there,
    /// `name` is the *caller* the rule is added to, not the page a person is looking at).
    ///
    /// Deliberately narrower than [`Self::save`], and than the panel's save endpoint, which takes
    /// `can_spawn` as the whole list: a caller holding only a rule and an agent name — never having
    /// loaded the rest of the form — would drop every other rule. This reads the agent, changes
    /// just the one field, and writes the whole manifest back through `save`, which is also where
    /// the human-only guard on `can_spawn` still applies.
    ///
    /// Adding dedups on the exact string; removing drops every rule that equals `rule` exactly — a
    /// caller reached only through a pattern (`dr-*`, `project:<id>`, `*`) is not removable this
    /// way, which is why the panel points at the pattern's own page for that case instead.
    ///
    /// # Errors
    /// [`Error::NotFound`] for an unknown agent, plus whatever [`Self::save`] returns.
    pub fn set_can_spawn_rule(&self, name: &str, rule: &str, add: bool) -> Result<Vec<String>> {
        let rule = rule.trim();
        let mut manifest = self
            .get(name)?
            .ok_or_else(|| Error::NotFound(name.to_string()))?
            .manifest;
        if add {
            if !rule.is_empty() && !manifest.can_spawn.iter().any(|r| r == rule) {
                manifest.can_spawn.push(rule.to_string());
            }
        } else {
            manifest.can_spawn.retain(|r| r != rule);
        }
        let can_spawn = manifest.can_spawn.clone();
        self.save(name, manifest)?;
        Ok(can_spawn)
    }

    /// A definition exactly as the file has it, with nothing derived filled in.
    ///
    /// For the migration runner, which has to know what a file *says* rather than what it means:
    /// the 2→3 step compares the runtime the agent stored against the one its chain implies, and
    /// [`Self::get`] would have already replaced the first with the second.
    pub(crate) fn raw_manifest(&self, name: &str) -> Result<Option<StoredAgentManifest>> {
        validate_name(name)?;
        let file = self.agent_file(name);
        if !file.exists() {
            return Ok(None);
        }
        Ok(Some(file.load()?))
    }

    fn backend_catalog(&self) -> Result<BTreeMap<String, llm::LlmBackendManifest>> {
        Ok(llm::catalog(
            llm::LlmBackends::with_config(self.config.clone()).list()?,
        ))
    }

    /// # Errors
    /// Returns name validation or manifest decoding errors.
    pub fn get(&self, name: &str) -> Result<Option<StoredAgent>> {
        self.get_sharing_catalog(name, &mut None)
    }

    /// [`Self::get`] for a caller reading several definitions in one pass: the backend registry
    /// is read at most once between them — the first time a definition needs it — rather than
    /// once per definition, which is the sharing [`Self::list`] already does for itself.
    /// `catalog` starts as `None` and is the caller's to keep for as long as the pass lasts.
    ///
    /// # Errors
    /// Returns name validation or manifest decoding errors.
    pub(crate) fn get_sharing_catalog(
        &self,
        name: &str,
        catalog: &mut Option<BTreeMap<String, llm::LlmBackendManifest>>,
    ) -> Result<Option<StoredAgent>> {
        validate_name(name)?;
        if !self.agent_file(name).exists() {
            return Ok(None);
        }
        let module = self.config.module(AGENTS_MODULE);
        let mut manifest = self.definitions.load(&module, name)?;
        // The runtime is not in the file from v3 on; it is the one on the backend at the head of
        // the chain, and this is where a definition gets it. Only when it is missing *and* there is
        // a chain to get it from, so an unmigrated definition costs nothing extra to read.
        if needs_runtime(&manifest) {
            let catalog = match catalog.as_ref() {
                Some(catalog) => catalog,
                None => catalog.insert(self.backend_catalog()?),
            };
            hydrate_runtime(&mut manifest, catalog);
        }
        Ok(Some(Agent {
            name: name.to_string(),
            manifest,
        }))
    }

    /// # Errors
    /// Returns errors from [`Self::get`] or argument decoding.
    pub fn get_typed<Args: serde::de::DeserializeOwned>(
        &self,
        name: &str,
    ) -> Result<Option<Agent<Args>>> {
        self.get(name)?.map(StoredAgent::into_typed).transpose()
    }

    /// Upserts an agent, preserving `created_at` and `created_by` and stamping `updated_at`.
    ///
    /// `created_by` is taken from `manifest` only when this call is the one that creates the
    /// definition — an edit's incoming value is ignored, whatever it says, in favour of whatever the
    /// file already has (see [`agent::AgentManifest::created_by`]).
    ///
    /// # Errors
    /// Returns name, argument, or store errors.
    pub fn save<Args: serde::Serialize>(
        &self,
        name: &str,
        manifest: AgentManifest<Args>,
    ) -> Result<Agent<Args>> {
        self.save_as(name, manifest, launcher::by_caller())
    }

    /// [`Self::save`]'s whole body, taking who is calling as a parameter instead of reading
    /// [`launcher::by_caller`] itself — the one seam that lets the `can_spawn` guard below be
    /// exercised without mutating the process environment `by_caller` reads, which every other
    /// test in this module also calls `save`/`launch` through and would otherwise race.
    ///
    /// # Errors
    /// Returns name, argument, or store errors.
    fn save_as<Args: serde::Serialize>(
        &self,
        name: &str,
        mut manifest: AgentManifest<Args>,
        caller: Option<String>,
    ) -> Result<Agent<Args>> {
        validate_name(name)?;
        let file = self.agent_file(name);
        let now = now_unix();
        manifest.created_at = file.carried_created_at(now);
        manifest.updated_at = now;
        // A definition that already exists keeps the shape it was stamped with, whatever the caller
        // passed: a save is an edit, not a migration. A new one is stamped current, because a
        // manifest this binary just built is current-shaped by construction. Only
        // [`Self::save_migrated`] moves the number, which is why the migration runner is the one
        // thing that can claim an agent has been upgraded.
        manifest.version = file
            .load()
            .map_or(agent::MANIFEST_VERSION, |existing: StoredAgentManifest| {
                existing.version
            });
        // The same rule as `version`, immediately above, and for the same reason: only a definition
        // being created for the first time takes what the caller passed, because a save cannot tell
        // an edit from a resave of stale data, and believing a caller-supplied `created_by` on an
        // edit would let any save reassign authorship. `file.load()` failing (no file yet) is what
        // "first time" means here — not whether the loaded value is empty, since an existing
        // definition legitimately carries `""` (unknown) and a save of it must not fill that in.
        manifest.created_by = file.load().map_or(
            manifest.created_by.clone(),
            |existing: StoredAgentManifest| existing.created_by,
        );
        // Only a human may set or change `can_spawn`, on *any* agent's definition — including the
        // one making this very call. `caller` is the same signal `created_by` above is stamped
        // from at the CLI call site; asking it here instead catches every path at once, the API
        // included. Without this a run could simply widen its own allowlist, and the enforcement
        // in `launch_run` would be checking a rule the caller had already rewritten.
        if caller.is_some() {
            manifest.can_spawn = file.load().map_or_else(
                |_| Vec::new(),
                |existing: StoredAgentManifest| existing.can_spawn,
            );
        }
        let stored = storable(&mut manifest)?;
        file.save(&stored)?;
        // Hand back what a *read* would give, not what went to disk. Everything that prints or
        // returns this — the CLI's confirmation line, the panel's save response — asks the manifest
        // what the agent runs on, and "nothing" one moment after a successful save reads as a
        // failure. The file is still the file; only this copy is filled in.
        if needs_runtime(&manifest) {
            hydrate_runtime(&mut manifest, &self.backend_catalog()?);
        }
        self.with_event(|| {
            Ok((
                (),
                Some(AgentSaved {
                    agent: name.to_string(),
                }),
            ))
        })?;
        Ok(Agent {
            name: name.to_string(),
            manifest,
        })
    }

    /// Write a definition **and** the shape it is now in — the one door a migration writes through.
    ///
    /// Ordinary [`save`](Self::save) deliberately cannot do this, so that no edit anywhere in the
    /// panel or the CLI can mark an agent upgraded without the upgrade having happened. This takes
    /// an already-stored manifest because a migration works on the file as it is, not on a typed
    /// view of what it ought to be.
    ///
    /// # Errors
    /// The same validation [`save`](Self::save) does, plus [`Error::Io`] on a write failure.
    pub(crate) fn save_migrated(
        &self,
        name: &str,
        mut manifest: StoredAgentManifest,
        version: u32,
    ) -> Result<()> {
        validate_name(name)?;
        let file = self.agent_file(name);
        let now = now_unix();
        manifest.created_at = file.carried_created_at(now);
        manifest.updated_at = now;
        manifest.version = version;
        file.save(&storable(&mut manifest)?)?;
        self.with_event(|| {
            Ok((
                (),
                Some(AgentSaved {
                    agent: name.to_string(),
                }),
            ))
        })?;
        Ok(())
    }

    /// Log and publish `adi.agents.spawn.refused` (see [`events::AgentSpawnRefused`]) — called once
    /// per refusal [`Self::launch_run`] finds, whether or not `spawn_policy` actually stopped it.
    /// `run_id` is empty for an `enforce`d refusal, which stops the launch before a run exists.
    fn emit_spawn_refused(&self, caller: &str, target: &str, run_id: &str, enforced: bool) {
        tracing::warn!(
            caller,
            target,
            run_id,
            enforced,
            "agent-to-agent launch outside can_spawn"
        );
        let _ = self.with_event(|| {
            Ok((
                (),
                Some(AgentSpawnRefused {
                    caller: caller.to_string(),
                    target: target.to_string(),
                    run_id: run_id.to_string(),
                    enforced,
                }),
            ))
        });
    }

    /// The payload [`AgentQuestionAnswered`] carries for `ask`, settled `by` whoever claimed it.
    fn answered_event(ask: &Ask, by: AnsweredBy) -> AgentQuestionAnswered {
        AgentQuestionAnswered {
            agent: ask.agent.clone(),
            conv: ask.conv.clone(),
            ask: ask.id.clone(),
            by: match by {
                AnsweredBy::Human => "human".to_string(),
                AnsweredBy::Default => "default".to_string(),
            },
        }
    }

    /// This registry's choke point for `adi.agents.*` events (ADI-MONO-149) — the counterpart of
    /// `adi_tasks::Tasks::with_doc`. `f` makes whatever sessions.db write the event it builds
    /// describes (many of these events exist only because some other call already decided to
    /// make one) and hands back the typed event alongside its own result; that event's record is
    /// written into `sessions.db`'s own `event_outbox` table in the SAME transaction as `f`'s
    /// write, via [`SessionStore::with_outbox`](store::SessionStore), before anything commits —
    /// see that method's doc comment for how `f` reaches the same transaction without taking a
    /// connection parameter, and for why an event with no accompanying write still gets the same
    /// durability. `None` from `f` writes no event and still commits whatever it did; a caller
    /// that wants to emit unconditionally returns `Some` unconditionally.
    ///
    /// Relay to the shared log is best-effort and happens after commit, exactly as
    /// `with_doc`'s does: the event is already durable in the outbox row just committed, so a
    /// relay failure here only delays it reaching the shared log — the next relay (this store's
    /// own next write, or the app's periodic sweep) catches up whatever a crash left behind.
    ///
    /// # Errors
    /// Whatever `f` returns, plus any transaction, encoding, or store I/O failure.
    fn with_event<T, E: adi_events::Event>(
        &self,
        f: impl FnOnce() -> Result<(T, Option<E>)>,
    ) -> Result<T> {
        self.with_event_record(|| {
            let (value, event) = f()?;
            let record = event
                .map(|event| event.to_record())
                .transpose()
                .map_err(|e| Error::Session(format!("couldn't build an event record: {e}")))?;
            Ok((value, record))
        })
    }

    /// What [`with_event`](Self::with_event) itself is built on, and the one to reach for
    /// directly when a caller's possible events are not all the same type (so they cannot flow
    /// through `with_event`'s own `E: Event` type parameter) and it still has a plain
    /// [`SessionStore::with_outbox`](store::SessionStore) write to make atomic with them — unlike
    /// `goals`'s `close`, which needs the `_with_outbox` sibling of a self-transacting method
    /// instead (see `SessionStore::ask_with_outbox`'s doc comment). `f` builds the already-encoded
    /// [`EventRecord`](adi_events::EventRecord) itself.
    ///
    /// # Errors
    /// Whatever `f` returns, plus any transaction or store I/O failure.
    fn with_event_record<T>(
        &self,
        f: impl FnOnce() -> Result<(T, Option<adi_events::EventRecord>)>,
    ) -> Result<T> {
        let store = self.sessions();
        let result = store.with_outbox(f)?;
        let _ = store.relay_pending_events(&self.config);
        Ok(result)
    }

    /// Renames an agent and its completed history, keeping the manifest and session ids intact.
    ///
    /// Active or waiting conversations must finish first: a live engine or an outstanding wake
    /// still addresses its agent by the old name. Logs, sidecars, transcripts, questions, goals,
    /// and attachment ownership move with the definition once nothing can resume it on its own.
    ///
    /// # Errors
    /// [`Error::InvalidName`] for either name, [`Error::NotFound`] when `from` isn't registered,
    /// [`Error::Exists`] when `to` owns a manifest or history, [`Error::AlreadyRunning`] when
    /// `from` is live, or [`Error::Busy`] when it has pending work.
    pub fn rename(&self, from: &str, to: &str) -> Result<()> {
        validate_name(from)?;
        validate_name(to)?;
        if from == to {
            return Ok(());
        }
        let _gate = turn_gate(&self.config)?;
        let agent = self
            .get(from)?
            .ok_or_else(|| Error::NotFound(from.to_string()))?;
        if self.agent_file(to).path().exists() {
            return Err(Error::Exists(to.to_string()));
        }
        if self.is_running(&agent) {
            return Err(Error::AlreadyRunning(from.to_string()));
        }
        let sessions = self.sessions();
        if self.has_pending_wake(from)
            || sessions
                .all_open_goals()
                .iter()
                .any(|goal| goal.agent == from)
        {
            return Err(Error::Busy(format!(
                "agent {from} has pending work; finish or cancel it before renaming"
            )));
        }
        sessions.rename_agent(
            from,
            to,
            self.agent_file(from).path(),
            self.agent_file(to).path(),
        )
    }

    /// Follow a project rename into this registry: re-point every agent definition that names
    /// `from` — the agent's own `project`, each attached secret's scope, and every
    /// `project:<from>/…` knowledge base — and carry that project's run limit across with it.
    /// Returns how many definitions changed.
    ///
    /// All four matter at launch, and each fails differently if left behind: the `project` decides
    /// where a run starts and which database it gets, a secret attachment that names a dead scope
    /// silently injects nothing, a knowledge entry pointing at a moved base is dropped as
    /// unreadable, and a stranded limit stops throttling the project it was written for.
    ///
    /// Definitions are written back in place — no `updated_at` bump, no `adi.agents.saved` — since
    /// following a rename is not an edit anybody made to the agent.
    ///
    /// # Errors
    /// [`Error::Config`] if a manifest or the limits file can't be written, plus everything
    /// [`list`](Self::list) can return.
    pub fn rename_project(&self, from: &str, to: &str) -> Result<usize> {
        if from == to {
            return Ok(0);
        }
        let mut changed = 0;
        for mut agent in self.list()? {
            let m = &mut agent.manifest;
            let mut touched = false;
            if m.project.as_deref() == Some(from) {
                m.project = Some(to.to_string());
                touched = true;
            }
            for attachment in &mut m.secrets {
                if attachment.project.as_deref() == Some(from) {
                    attachment.project = Some(to.to_string());
                    touched = true;
                }
            }
            for entry in &mut m.knowledge {
                if let Some(moved) = rescope_base(entry, from, to) {
                    *entry = moved;
                    touched = true;
                }
            }
            if !touched {
                continue;
            }
            self.agent_file(&agent.name).save(m)?;
            changed += 1;
        }

        let mut limits = self.limits();
        if let Some(cap) = limits.projects.remove(from) {
            limits.projects.insert(to.to_string(), cap);
            self.set_limits(limits)?;
        }
        Ok(changed)
    }

    /// Follow a tool rename into every definition that has that tool ticked on: each `bin_tools`
    /// entry naming `from` becomes `to`. Returns how many definitions changed.
    ///
    /// Nothing *breaks* without this — the tools registry keeps resolving the old id through its
    /// alias index, so an untouched definition still gets the same shim. This is about what the
    /// definition costs to read: `bin_tools` is the densest run of ids in the store (one agent
    /// lists 49 of them, 1,764 characters of pure identifier) and it is read on every launch, so
    /// leaving the UUIDs in place would leave the whole reason for the rename on the table.
    ///
    /// Definitions are written back in place — no `updated_at` bump, no `adi.agents.saved` — since
    /// following a rename is not an edit anybody made to the agent, exactly as for
    /// [`rename_project`](Self::rename_project).
    ///
    /// # Errors
    /// [`Error::Config`] if a manifest can't be written, plus everything [`list`](Self::list) can
    /// return.
    pub fn rename_tool(&self, from: &str, to: &str) -> Result<usize> {
        if from == to {
            return Ok(0);
        }
        let mut changed = 0;
        for mut agent in self.list()? {
            let m = &mut agent.manifest;
            let mut touched = false;
            for id in &mut m.bin_tools {
                if id == from {
                    to.clone_into(id);
                    touched = true;
                }
            }
            if !touched {
                continue;
            }
            // A definition that listed both ids (the old and the new) would now list the new one
            // twice. `retain` over a seen-set rather than `dedup`, which only sees neighbours —
            // the two entries need not have been adjacent before the rewrite.
            let mut seen = std::collections::HashSet::new();
            m.bin_tools.retain(|id| seen.insert(id.clone()));
            self.agent_file(&agent.name).save(m)?;
            changed += 1;
        }
        Ok(changed)
    }

    /// How many runs may be live at once — overall and per project — read from
    /// `sessions/settings.toml`. See [`RunLimits`].
    #[must_use]
    pub fn limits(&self) -> RunLimits {
        RunLimits::load(&self.config.module(SESSIONS_MODULE))
    }

    /// Set how many runs may be live at once, returning what was stored.
    ///
    /// # Errors
    /// [`Error::Config`] if the settings file can't be written.
    pub fn set_limits(&self, limits: RunLimits) -> Result<RunLimits> {
        limits.save(&self.config.module(SESSIONS_MODULE))?;
        Ok(limits)
    }

    /// Set (or, with `0`, clear) one project's own cap, leaving the global one alone. Returns the
    /// whole updated set, so a caller sees what it now has.
    ///
    /// # Errors
    /// [`Error::Config`] if the settings file can't be written.
    pub fn set_project_limit(&self, project: &str, max_concurrent_runs: u32) -> Result<RunLimits> {
        let mut limits = self.limits();
        limits.set_project(project, max_concurrent_runs);
        self.set_limits(limits)
    }

    /// Whether a fresh conversation is retitled from its opening message once the local model has a
    /// guess ready — see [`AutoTitleSettings`] and [`Self::launch_run`].
    #[must_use]
    pub fn auto_title_enabled(&self) -> bool {
        AutoTitleSettings::load(&self.config.module(SESSIONS_MODULE)).enabled
    }

    /// Turn the auto-title guesser on or off.
    ///
    /// # Errors
    /// [`Error::Config`] if the settings file can't be written.
    pub fn set_auto_title_enabled(&self, enabled: bool) -> Result<()> {
        AutoTitleSettings { enabled }.save(&self.config.module(SESSIONS_MODULE))
    }

    /// This store's sessions: the record, the queue, the transcript, and the log of every run.
    ///
    /// A path and no cached state, so it is taken per call rather than held — which is only
    /// affordable because opening one does nothing but keep the path. It used to also sweep the
    /// pre-flat layout (`<sessions>/<process|harness>/<agent>/`) forward on every open, since no one
    /// of the app, the CLI, and a trigger's child can be the one that does it once. That sweep is
    /// gone: it is called from the listing path, once per agent and again per idle run, so a single
    /// `/api/agents/runs/all` paid for it four hundred times over — and it could never finish
    /// anyway, because a legacy directory holding a session the new layout already has is left
    /// standing on purpose, and so is rescanned for ever.
    #[must_use]
    pub fn sessions(&self) -> SessionStore {
        SessionStore::new(self.config.module(SESSIONS_MODULE).dir())
    }

    /// Whether `task_id` is stuck per the dispatch tick's own definition (`crate::dispatch`): an
    /// unresolved stuck ask is currently out for it. `false` for a task the dispatcher has never
    /// touched — never dispatched at all, assigned to a person rather than an agent, or dispatched
    /// and still going normally. WF-6's one window into dispatch state from outside this crate: the
    /// workflow engine has no dependency on `adi-agents` (see its own module doc), so a run waiting
    /// on a dispatched task reads this, in `adi-core`, to tell "waiting" from "stuck" without this
    /// crate's own `task_dispatch` table leaking any further than a plain bool.
    #[must_use]
    pub fn task_is_stuck(&self, task_id: &str) -> bool {
        self.sessions()
            .dispatch_row(task_id)
            .ok()
            .flatten()
            .is_some_and(|row| !row.stuck_ask_id.is_empty())
    }

    /// Count distinct conversations linked to each known task id (via dispatch bookkeeping or
    /// mentioning the task id in a session's title or opening message).
    #[must_use]
    pub fn task_conversation_counts(
        &self,
        task_ids: &[String],
    ) -> std::collections::BTreeMap<String, usize> {
        self.task_conversation_summaries(task_ids)
            .into_iter()
            .map(|(task_id, summary)| (task_id, summary.count))
            .collect()
    }

    /// Linked conversation counts and currently running agents for each known task id (via
    /// dispatch bookkeeping or mentioning the task id in a session's title or opening message).
    #[must_use]
    pub fn task_conversation_summaries(
        &self,
        task_ids: &[String],
    ) -> std::collections::BTreeMap<String, TaskConversationSummary> {
        use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

        if task_ids.is_empty() {
            return BTreeMap::new();
        }
        let known: HashSet<&str> = task_ids.iter().map(String::as_str).collect();
        let store = self.sessions();
        let live_sessions: HashSet<(String, String)> = store
            .list_potentially_live()
            .into_iter()
            .filter(|record| Self::session_is_alive(&store, record))
            .map(|record| (record.agent, record.id))
            .collect();
        let mut linked: HashMap<String, HashSet<(String, String)>> = HashMap::new();

        for (task_id, agent, run_id) in store.all_dispatch_links() {
            if known.contains(task_id.as_str()) {
                linked.entry(task_id).or_default().insert((agent, run_id));
            }
        }
        for (agent, run_id, title, agent_title, message, _, _) in store.all_session_headers() {
            let mut matched = HashSet::new();
            if let Some(title) = title.as_deref() {
                collect_task_id_mentions(title, &known, &mut matched);
            }
            if let Some(agent_title) = agent_title.as_deref() {
                collect_task_id_mentions(agent_title, &known, &mut matched);
            }
            collect_task_id_mentions(&message, &known, &mut matched);
            for task_id in matched {
                linked
                    .entry(task_id.to_string())
                    .or_default()
                    .insert((agent.clone(), run_id.clone()));
            }
        }

        linked
            .into_iter()
            .map(|(task_id, sessions)| {
                let count = sessions.len();
                let running_agents: Vec<String> = sessions
                    .into_iter()
                    .filter(|key| live_sessions.contains(key))
                    .map(|(agent, _)| agent)
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect();
                (
                    task_id,
                    TaskConversationSummary {
                        count,
                        running_agents,
                    },
                )
            })
            .collect()
    }

    /// Conversations linked to `task_id`, newest activity first.
    #[must_use]
    pub fn task_conversations(&self, task_id: &str) -> Vec<TaskSessionSummary> {
        use std::collections::HashSet;

        if task_id.trim().is_empty() {
            return Vec::new();
        }
        let store = self.sessions();
        let mut known = HashSet::new();
        known.insert(task_id);

        let mut dispatch_match = HashSet::new();
        if let Ok(Some(row)) = store.dispatch_row(task_id)
            && !row.run_id.is_empty()
        {
            dispatch_match.insert((row.agent, row.run_id));
        }

        let mut seen = HashSet::new();
        let mut results = Vec::new();
        for (agent, run_id, title, agent_title, message, started_at, last_activity) in
            store.all_session_headers()
        {
            let key = (agent.clone(), run_id.clone());
            let mut matched = dispatch_match.contains(&key);
            if !matched {
                let mut found = HashSet::new();
                if let Some(t) = title.as_deref() {
                    collect_task_id_mentions(t, &known, &mut found);
                }
                if found.is_empty()
                    && let Some(t) = agent_title.as_deref()
                {
                    collect_task_id_mentions(t, &known, &mut found);
                }
                if found.is_empty() {
                    collect_task_id_mentions(&message, &known, &mut found);
                }
                matched = !found.is_empty();
            }
            if !matched || !seen.insert(key) {
                continue;
            }
            let running = store
                .get(&agent, &run_id)
                .is_some_and(|record| Self::session_is_alive(&store, &record));
            let clean_message = collapse_whitespace(&clean_adi_refs(&message));
            let display_title = title
                .as_deref()
                .map(|t| collapse_whitespace(&clean_adi_refs(t)))
                .filter(|t| !t.is_empty())
                .or_else(|| {
                    agent_title
                        .as_deref()
                        .map(|t| collapse_whitespace(&clean_adi_refs(t)))
                        .filter(|t| !t.is_empty())
                })
                .unwrap_or_else(|| {
                    let truncated: String = clean_message.chars().take(120).collect();
                    if truncated.is_empty() {
                        format!("{agent} conversation")
                    } else {
                        truncated
                    }
                });
            let preview: String = collapse_whitespace(&message).chars().take(200).collect();
            let turn_count = store.turn_count(&agent, &run_id);
            results.push(TaskSessionSummary {
                agent,
                run_id,
                title: display_title,
                preview,
                turn_count,
                started_at,
                last_activity: if last_activity > 0 {
                    last_activity
                } else {
                    started_at
                },
                running,
            });
        }
        results.sort_by(|a, b| b.last_activity.cmp(&a.last_activity));
        results
    }

    /// The newest `limit` distinct prompts a person sent `agent` — start prompts and replies
    /// alike, newest first — what a composer offers to send again. See
    /// [`SessionStore::recent_prompts`].
    #[must_use]
    pub fn recent_prompts(&self, agent: &str, limit: usize) -> Vec<store::RecentPrompt> {
        self.sessions().recent_prompts(agent, limit)
    }

    /// The runner for this agent's backend, or the honest refusal.
    ///
    /// By *backend*, so this is the question to ask when there is no session yet — a launch about
    /// to open one. Once a session exists it answers for itself: use
    /// [`runner_of`](crate::runner::runner_of) on its record, because a session can be run by
    /// something its agent's current backend does not imply.
    ///
    /// # Errors
    /// [`Error::NotRunnable`] when nothing here runs that backend.
    fn runner_of_agent(agent: &StoredAgent) -> Result<Box<dyn Runner>> {
        // An empty runtime is not a runtime this build cannot run — it is nothing having said what
        // to run at all, and telling somebody "backend `` is not runnable" would send them looking
        // for a runner instead of at the one field that is missing.
        if agent.manifest.runtime().is_unset() {
            return Err(Error::Unsupported(no_runtime(&agent.name)));
        }
        runner_for(agent.manifest.runtime())
            .ok_or_else(|| Error::NotRunnable(agent.manifest.runtime().to_string()))
    }

    /// Whether this session's work is still in flight, asked of whichever runner started it, or it
    /// is still within its grace to get a pid into its state slot at all (ADI-MONO-218).
    ///
    /// Whatever starts, ends or interrupts a conversation asks this and never the runner alone,
    /// which cannot tell an engine that is still coming up from one that is gone.
    ///
    /// The record's own backend, not the agent's current one: re-pointing an agent at another
    /// engine must not make its existing runs unreadable, which is the whole reason the backend is
    /// a field of the session rather than a directory it lives in.
    fn session_is_alive(store: &SessionStore, record: &SessionRecord) -> bool {
        Self::still_launching(record)
            || runner_of(record)
                .is_some_and(|runner| runner.is_alive(&store.session_as_listed(record)))
    }

    /// Whether `record` is marked [`launching`](store::SessionRecord::launching) and has given a
    /// sign of life within [`LAUNCHING_GRACE_MS`] — the window
    /// [`mark_launching`](SessionStore::mark_launching) opens, during which a listing must read a
    /// session as running whatever its runner says, because nothing has been spawned for the
    /// runner to have an opinion about yet (ADI-MONO-218).
    ///
    /// Measured from [`last_activity`](store::SessionRecord::last_activity) — the moment of the turn
    /// just recorded, or of the last time the launch [said that it goes
    /// on](SessionStore::renew_launching) — rather than the session's creation, so it covers the
    /// start of *every* turn and not only the first. A reply records its question and then spends
    /// real time resolving the engine (a Codex login digest can shell out to `codex --version`)
    /// before any child exists to be found alive; keyed to creation, that window read as idle on an
    /// existing conversation, and a poll landing in it let the lazy clock settle the *previous*
    /// turn's answer onto the new question.
    ///
    /// Past the grace this reads `false` even for a still-`launching` record: that is exactly the
    /// case [`note_finished`](Self::note_finished) treats as lost rather than running, and nothing
    /// else should disagree with it about which is which.
    fn still_launching(record: &SessionRecord) -> bool {
        record.launching && now_ms().saturating_sub(record.last_activity) < LAUNCHING_GRACE_MS
    }

    /// What is running right now, totalled and divided between projects — one walk of the session
    /// store, weighed against [`Self::limits`].
    ///
    /// Every agent's sessions are counted, including those of an agent whose definition has since
    /// been deleted: what bounds the machine is the processes that exist, not the manifests that
    /// explain them. The agent list is only read when something is actually running (it is needed
    /// solely to attribute a run to a project), so the common case — an idle machine asking whether
    /// it may start something — costs a directory scan and nothing else.
    #[must_use]
    pub fn run_load(&self) -> RunLoad {
        let store = self.sessions();
        let by_agent = Self::live_counts_by_agent(&store);
        if by_agent.is_empty() {
            return RunLoad::default();
        }
        RunLoad::new(
            &by_agent,
            self.list()
                .unwrap_or_default()
                .into_iter()
                .map(|a| (a.name, a.manifest.project.clone())),
        )
    }

    fn live_counts_by_agent(store: &SessionStore) -> BTreeMap<String, usize> {
        let mut by_agent: BTreeMap<String, usize> = BTreeMap::new();
        for record in store.list_potentially_live() {
            if Self::session_is_alive(store, &record) {
                *by_agent.entry(record.agent).or_insert(0) += 1;
            } else {
                Self::clear_stale_pid(store, &record);
            }
        }
        by_agent
    }

    /// Atomically clear a dead detached child's `pid`/`started` from `runner_state` so historical
    /// or crashed sessions do not stay in `list_potentially_live()` forever.
    ///
    /// Clears exactly the child for which `session_is_alive` returned `false`, so a concurrent new
    /// turn that already wrote a fresh PID is never touched.
    fn clear_stale_pid(store: &SessionStore, record: &SessionRecord) {
        if record.launching {
            return;
        }
        if record
            .runner
            .as_ref()
            .is_some_and(|r| r.as_str() != "detached")
        {
            return;
        }
        let number = |key: &str| record.runner_state.as_ref()?.get(key)?.as_u64();
        let Some(pid) = number("pid").and_then(|pid| u32::try_from(pid).ok()) else {
            return;
        };
        let _ = store.clear_runner_pid(&record.agent, &record.id, pid, number("started"));
    }

    /// Batched liveness and pending-wake snapshot for `GET /api/agents` and `agentsState`.
    ///
    /// Replaces per-agent `is_running` + `has_pending_wake` loops (which previously did N×
    /// session scans, N× await directory scans, N× question scans, and N× queue queries) with a
    /// handful of whole-store queries and O(1) lookups per agent.
    #[must_use]
    pub fn status_snapshot(&self, all: &[StoredAgent]) -> AgentsStatusSnapshot {
        let store = self.sessions();
        let by_agent = Self::live_counts_by_agent(&store);
        let running_agents: std::collections::HashSet<String> = by_agent.keys().cloned().collect();
        let load = if by_agent.is_empty() {
            RunLoad::default()
        } else {
            RunLoad::new(
                &by_agent,
                all.iter()
                    .map(|a| (a.name.clone(), a.manifest.project.clone())),
            )
        };

        let mut pending_wake_agents = store.agents_with_queue();
        for await_entry in awaits::Awaits::with_config(self.config.clone()).list() {
            pending_wake_agents.insert(await_entry.agent);
        }
        for ask in store.all_pending_questions() {
            pending_wake_agents.insert(ask.agent);
        }

        AgentsStatusSnapshot {
            load,
            running_agents,
            pending_wake_agents,
        }
    }

    #[must_use]
    pub fn running_count(&self) -> usize {
        self.run_load().total()
    }

    /// Whether a run of `agent` would be refused right now — the global cap is full, or its
    /// project's is. Best-effort by construction: runs are launched from several processes (the app,
    /// the CLI, a trigger's `adi-agents run`), so two launches racing at the boundary can both see a
    /// free slot. The caps throttle the steady state; they are not semaphores.
    #[must_use]
    pub fn at_capacity_for(&self, agent: &StoredAgent) -> bool {
        self.full_cap_for(agent, &self.limits(), &self.run_load())
            .is_some()
    }

    /// Which cap `agent` is up against, if either — the global one (`None` project) or its own
    /// project's. The single place both gates are decided, so a launch, a reply, and a page render
    /// can never disagree about what is full.
    fn full_cap_for(
        &self,
        agent: &StoredAgent,
        limits: &RunLimits,
        load: &RunLoad,
    ) -> Option<Error> {
        if limits.is_full(load.total()) {
            return Some(Error::TooManyRunning {
                project: None,
                running: load.total(),
                limit: limits.max_concurrent_runs,
            });
        }
        let project = agent.manifest.project.as_deref()?;
        let limit = limits.project_limit(project)?;
        let running = load.in_project(project);
        (running >= limit as usize).then(|| Error::TooManyRunning {
            project: Some(project.to_string()),
            running,
            limit,
        })
    }

    /// # Errors
    /// Returns [`Error::NotFound`], [`Error::TooManyRunning`], or backend launch errors.
    pub fn run(&self, name: &str) -> Result<Launch> {
        self.run_with_message(name, "run")
    }

    /// # Errors
    /// Returns [`Error::NotFound`], [`Error::TooManyRunning`], or backend launch errors.
    pub fn run_with_message(&self, name: &str, message: &str) -> Result<Launch> {
        self.run_in(name, message, None)
    }

    /// Launch a run in a directory chosen for *this* launch, rather than the one its manifest
    /// implies. The answer for an agent whose definition is reused across many targets — a recon
    /// pass, a per-repo reviewer — where the right directory is a property of the run and no stored
    /// field can hold it. `None` behaves exactly like [`Self::run_with_message`]; a harness
    /// conversation pins whatever is resolved here, so its replies re-enter the same directory.
    ///
    /// Subject to the [run cap](RunLimits): with as many runs already live as the store allows, this
    /// refuses rather than adding one more. [`Self::force_run_in`] is the same launch with the cap
    /// waived — what a human who has read the refusal and asked again gets.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`], [`Error::TooManyRunning`], or backend launch errors.
    pub fn run_in(&self, name: &str, message: &str, working_dir: Option<&str>) -> Result<Launch> {
        self.launch_run(
            name,
            message,
            &LaunchOptions {
                working_dir,
                ..LaunchOptions::default()
            },
            &[],
        )
    }

    /// A launch whose opening message carries images — a conversation started from a screenshot.
    ///
    /// `force` is the same override [`force_run_in`](Self::force_run_in) is, taken as a flag here
    /// because the one caller that needs images is the one that already decides it: a person at a
    /// composer, who may have read a refusal and asked again.
    ///
    /// # Errors
    /// As [`run_in`](Self::run_in).
    pub fn run_in_with(
        &self,
        name: &str,
        message: &str,
        working_dir: Option<&str>,
        force: bool,
        image_ids: &[String],
    ) -> Result<Launch> {
        self.launch(
            name,
            message,
            &LaunchOptions {
                working_dir,
                force,
                image_ids,
                ..LaunchOptions::default()
            },
        )
    }

    /// The launch every other launch verb is a shorthand for: everything one run may ask for
    /// beyond its agent's own definition, in one place.
    ///
    /// Reach for this directly when a launch needs something the short forms do not carry —
    /// [`pre_run`](LaunchOptions::pre_run) above all, which is how a caller that already knows the
    /// agent's first tool call hands over its output instead of paying a turn for it.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`], [`Error::TooManyRunning`] (unless `force`),
    /// [`Error::Unsupported`] for images an engine cannot carry, or backend launch errors.
    pub fn launch(&self, name: &str, message: &str, options: &LaunchOptions<'_>) -> Result<Launch> {
        // As in [`reply_with`](Self::reply_with): an engine that cannot carry a picture says so,
        // rather than starting a conversation whose first message is missing half of itself.
        if !options.image_ids.is_empty()
            && !crate::progress::capabilities(&self.backend_of(name, options)?).images
        {
            return Err(images_unsupported());
        }
        let images = self.sessions().resolve_attachments(options.image_ids);
        self.launch_run(name, message, options, &images)
    }

    /// Launch a headless run asynchronously: runs fast validation, creates the session and opening
    /// user turn, marks it launching, and returns immediately with `run_id` while tool-help
    /// capture, `.bin` sync, prelude commands, process spawn, and pruning run on a background
    /// thread. Terminal (PTY) runs fall back to [`Self::launch`].
    ///
    /// # Errors
    /// Returns [`Error::NotFound`], validation, policy, cap, or session-creation errors, and
    /// [`Error::Launch`] when there is no thread to be had.
    pub fn launch_async(
        &self,
        name: &str,
        message: &str,
        options: &LaunchOptions<'_>,
    ) -> Result<Launch> {
        if !options.image_ids.is_empty()
            && !crate::progress::capabilities(&self.backend_of(name, options)?).images
        {
            return Err(images_unsupported());
        }
        let images = self.sessions().resolve_attachments(options.image_ids);
        self.launch_run_async(name, message, options, &images)
    }

    /// The backend a launch of `name` would really answer on — the first row of its chain, or its
    /// manifest's own `backend` when it lists none.
    ///
    /// The row and not the manifest field, because for an agent with a chain that field is whatever
    /// the migration left there and the row is what decides. Asking the wrong one refuses an image
    /// an engine could have carried, or accepts one it cannot.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] for an unknown agent, or the chain's own resolution errors.
    fn backend_of(&self, name: &str, options: &LaunchOptions<'_>) -> Result<Backend> {
        let agent = self
            .get(name)?
            .ok_or_else(|| Error::NotFound(name.to_string()))?;
        let chain = chain_for(&self.config, &agent, options.start_at, options.only)?;
        Ok(chain
            .as_ref()
            .and_then(llm::PinnedChain::current)
            .map_or_else(
                || agent.manifest.runtime().clone(),
                |row| row.runtime.clone(),
            ))
    }

    /// Launch a run whatever else is running — the deliberate override of the [run cap](RunLimits),
    /// for a human who wants this one now. Never taken automatically: a trigger, a queued turn, or
    /// anything else the platform starts on its own goes through [`Self::run_in`] and waits its turn.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] or backend launch errors.
    pub fn force_run_in(
        &self,
        name: &str,
        message: &str,
        working_dir: Option<&str>,
    ) -> Result<Launch> {
        self.launch_run(
            name,
            message,
            &LaunchOptions {
                working_dir,
                force: true,
                ..LaunchOptions::default()
            },
            &[],
        )
    }

    /// Resolve and validate everything common to [`Self::launch_run`] and
    /// [`Self::launch_run_async`]: stored agent lookup, LLM chain pinning, run overrides,
    /// `can_spawn` policy enforcement, concurrency cap, and runner selection.
    fn prepare_launch(&self, name: &str, options: &LaunchOptions<'_>) -> Result<PreparedLaunch> {
        let LaunchOptions {
            force,
            launched_by,
            overrides,
            start_at,
            only,
            ..
        } = *options;
        let stored = self
            .get(name)?
            .ok_or_else(|| Error::NotFound(name.to_string()))?;
        // Resolved before anything reads the agent, because the row decides the runtime the cap, the
        // spec and the session record are all about. Resolved *once*: from here it is pinned to the
        // conversation, and every later turn re-applies this same row rather than asking the store
        // again.
        let chain = chain_for(&self.config, &stored, start_at, only)?;
        // Everything below this line reads the agent *this run* is, not the agent as defined —
        // spec, backend, cap. Applied before the cap check for the reason it is applied before the
        // spec: an override that only reached half the launch would be a run configured two ways.
        let overrides = overrides.filter(|o| !o.is_empty());
        if let Some(key) = overrides.and_then(RunOverrides::credential_key) {
            return Err(Error::Arguments(format!(
                "a run cannot override `{key}`, which names the login — \
                 a different credential means a different backend"
            )));
        }
        let on_backend = match chain.as_ref().and_then(llm::PinnedChain::current) {
            Some(row) => std::borrow::Cow::Owned(row.apply(&stored)),
            None => std::borrow::Cow::Borrowed(&stored),
        };
        let agent = match overrides {
            Some(overrides) => overrides.apply(&on_backend).into_owned(),
            None => on_backend.into_owned(),
        };
        // The same validation an edited agent goes through, and it has to run here: an override is
        // typed into a box like any other setting, and `--set max_turns=lots` should be refused with
        // the engine's own message rather than spawned and left to fail somewhere unreadable.
        if overrides.is_some() {
            arguments::validate_builtin(&agent.manifest)?;
        }
        // Checked before the run cap, and never skipped by `force`: `force` overrides a load
        // throttle, not who a caller is allowed to be (ADI-MONO-113). Only an `agent:<name>`
        // launch is weighed against anyone's `can_spawn` — a human or an automated trigger is
        // never refused by it. A caller naming an agent that no longer exists reads as having no
        // permissions of its own, the same as an empty `can_spawn`.
        let spawn_refusal = launched_by
            .and_then(|by| by.strip_prefix(launcher::AGENT_PREFIX))
            .filter(|caller| {
                !self.get(caller).ok().flatten().is_some_and(|c| {
                    spawn::allows(
                        &c.manifest.can_spawn,
                        &agent.name,
                        agent.manifest.project.as_deref(),
                    )
                })
            })
            .map(str::to_string);
        if let Some(caller) = &spawn_refusal
            && self.limits().spawn_policy.is_enforce()
        {
            self.emit_spawn_refused(caller, &agent.name, "", true);
            return Err(Error::SpawnNotAllowed {
                caller: caller.clone(),
                target: agent.name.clone(),
            });
        }
        if !force && let Some(full) = self.full_cap_for(&agent, &self.limits(), &self.run_load()) {
            return Err(full);
        }
        let runner = Self::runner_of_agent(&agent)?;
        Ok(PreparedLaunch {
            agent,
            chain,
            runner,
            spawn_refusal,
        })
    }

    /// Reject a launch early when a required leased secret is configured as `missing = "fail"` and
    /// is not currently unlocked on this server (ADI-MONO-181 P2.7).
    fn check_lease_unlocked(
        &self,
        agent: &StoredAgent,
        lease: Option<&lease::LeaseRef>,
    ) -> Result<()> {
        if let Some(lease::Readiness::Fail { names, .. }) = lease.map(|l| {
            lease::readiness(
                Some(l),
                &self.config,
                &agent.manifest.secrets,
                self.lease_values(),
            )
        }) {
            return Err(Error::Unsupported(format!(
                "{} isn't unlocked on this server",
                names.join(", ")
            )));
        }
        Ok(())
    }

    /// Attach the pinned chain's qualified credential and Codex home directory (if applicable) to
    /// `spec`.
    fn apply_chain_to_spec(
        &self,
        spec: &mut RunSpec,
        agent: &StoredAgent,
        chain: Option<&llm::PinnedChain>,
        lease: Option<&lease::LeaseRef>,
    ) -> Result<()> {
        spec.credential = chain.and_then(llm::PinnedChain::current).map(|row| {
            let qualifier = row
                .credential_env_name()
                .and_then(|name| self.credential_qualifier(name, lease, &agent.manifest.secrets));
            llm::chain::qualify_credential(&row.credential, qualifier.as_deref())
        });
        if let Some(row) = chain.and_then(llm::PinnedChain::current)
            && matches!(row.runtime, Backend::ProcessCodex | Backend::PtyCodex)
        {
            backends::codex_home::prepare(&self.config, &row.backend, &mut spec.env)?;
        }
        Ok(())
    }

    /// Park a freshly filed session on its queue when `missing = "wait"` finds a required lease
    /// locked. Returns `Ok(Some(launch))` when parked, `Ok(None)` when the launch should proceed.
    fn park_if_waiting_on_unlock(
        &self,
        store: &SessionStore,
        agent: &StoredAgent,
        run_id: &str,
        message: &str,
        options: &LaunchOptions<'_>,
        images: &[store::Attachment],
    ) -> Result<Option<Launch>> {
        let Some(lease::Readiness::Wait { user, names }) = options.lease.as_ref().map(|l| {
            lease::readiness(
                Some(l),
                &self.config,
                &agent.manifest.secrets,
                self.lease_values(),
            )
        }) else {
            return Ok(None);
        };
        store
            .enqueue(
                &agent.name,
                run_id,
                message,
                images,
                options.markers,
                QueueMode::Regular,
            )
            .inspect_err(|err| self.note_launch_failure(store, &agent.name, run_id, err))?;
        let _ = store.clear_launching(&agent.name, run_id);
        self.note_waiting_on_unlock(store, &agent.name, run_id, &user, &names);
        let session = store.session(&agent.name, run_id);
        Ok(Some(Launch::Process {
            command: agent.manifest.runtime().to_string(),
            pid: 0,
            log: session.log_path().to_path_buf(),
            run_id: run_id.to_string(),
        }))
    }

    /// Prune old sessions, publish `AgentRunStarted` in the same outbox transaction, and notify
    /// the spawning caller's transcript if one was recorded.
    fn finish_launch_events(
        &self,
        store: &SessionStore,
        agent: &StoredAgent,
        event_agent_name: &str,
        engine_message: &str,
        launch: &Launch,
        caller: Option<&awaits::Caller>,
    ) -> Result<()> {
        let event = AgentRunStarted::of(event_agent_name, engine_message, launch);
        // Pruning rides in the same outbox transaction as the event (ADI-MONO-149) — not because
        // the two are related, but because this is the last sessions.db write this call makes, and
        // bundling the event with it is what closes the gap between "the write committed" and "the
        // event is durable" rather than leaving the event a direct, droppable publish. Pruning
        // happens only now, with this run's own files in place: doing it any earlier would count
        // this very run as one of the old ones. A run somebody else is still watching is never
        // swept.
        self.with_event(|| {
            store.prune_old(&agent.name, |record| Self::session_is_alive(store, record));
            Ok(((), Some(event)))
        })?;
        if let Some(who) = caller {
            let metadata = match launch {
                Launch::Process { run_id, .. } => serde_json::json!({
                    "agent": agent.name,
                    "run_id": run_id,
                }),
                Launch::Pty { session, .. } => serde_json::json!({
                    "agent": agent.name,
                    "session": session,
                }),
            };
            let _ = self.push_event(
                &who.agent,
                &who.conv,
                format!("Agent {} started", agent.name),
                "agent.started",
                metadata,
            );
        }
        Ok(())
    }

    /// Resolve image attachments to their on-disk paths for the engine's `RunSpec`.
    fn image_paths_of(store: &SessionStore, images: &[store::Attachment]) -> Vec<PathBuf> {
        images
            .iter()
            .filter(|a| store::is_image(&a.media_type))
            .map(|a| store.attachment_path(a))
            .collect()
    }

    /// Emit any deferred observe-mode spawn refusal, kick off background auto-titling for
    /// answerable runs, and freeze owner instructions onto the newly filed session.
    fn initialize_filed_launch(
        &self,
        store: &SessionStore,
        agent: &StoredAgent,
        run_id: &str,
        message: &str,
        spawn_refusal: Option<&str>,
        owner_instructions: Option<&str>,
    ) {
        if let Some(caller) = spawn_refusal {
            self.emit_spawn_refused(caller, &agent.name, run_id, false);
        }
        if capabilities(agent.manifest.runtime()).answerable {
            auto_title::spawn(
                self.config.clone(),
                agent.name.clone(),
                run_id.to_string(),
                message.to_string(),
            );
        }
        freeze_owner_instructions(store, &agent.name, run_id, owner_instructions);
    }

    /// The one launch path: resolve the agent, weigh the cap unless `force`, open a session,
    /// pre-run what the launch already knows to run, send, announce.
    ///
    /// `images` are already resolved from [`LaunchOptions::image_ids`] by the caller — the options
    /// name attachments by id, and only [`Self::launch`] holds the store to resolve them against.
    fn launch_run(
        &self,
        name: &str,
        message: &str,
        options: &LaunchOptions<'_>,
        images: &[store::Attachment],
    ) -> Result<Launch> {
        let LaunchOptions {
            working_dir,
            pre_run,
            owner_instructions,
            markers,
            ref lease,
            ref caller,
            ..
        } = *options;
        let PreparedLaunch {
            agent,
            chain,
            runner,
            spawn_refusal,
        } = self.prepare_launch(name, options)?;
        if runner.as_terminal().is_some() && self.is_running(&agent) {
            return Err(Error::AlreadyRunning(name.to_string()));
        }

        let mut spec = self.spec_in(
            &agent,
            workspace::resolve(&self.config, &agent.manifest, working_dir),
            lease.as_ref(),
        )?;
        self.apply_chain_to_spec(&mut spec, &agent, chain.as_ref(), lease.as_ref())?;
        self.check_lease_unlocked(&agent, lease.as_ref())?;
        // Fail before anything is written down: a mistyped argument should leave no session behind.
        runner.check(&spec)?;
        let store = self.sessions();
        let record = Self::file_launch(
            &store,
            &agent,
            None,
            &spec.cwd,
            message,
            options,
            chain.as_ref(),
        )?;
        let give_up =
            |error: &Error| self.note_launch_failure(&store, &agent.name, &record.id, error);
        self.initialize_filed_launch(
            &store,
            &agent,
            &record.id,
            message,
            spawn_refusal.as_deref(),
            owner_instructions,
        );
        pin_tool_help(&store, &agent.name, &record.id, &mut spec);
        pin_owner_instructions(&store, &agent.name, &record.id, &mut spec);
        name_conversation(&mut spec, &record.id);
        self.apply_lease_capability(&mut spec, &store, &agent.name, &record.id);
        let session = store.session(&agent.name, &record.id);
        if runner.as_terminal().is_none()
            && let Some(parked) = self
                .park_if_waiting_on_unlock(&store, &agent, &record.id, message, options, images)?
        {
            return Ok(parked);
        }
        // Run before the opening turn is recorded, and after `name_conversation` — a pre-run
        // command that calls back into the platform is part of *this* conversation, and must be
        // able to say so. A terminal is skipped for the reason its launch message is: nobody typed
        // anything into it yet, so there is no message for the output to arrive on.
        let (ran, dropped) = if runner.as_terminal().is_none() {
            self.pre_run(&agent, &spec, &record.id, pre_run)
        } else {
            (Vec::new(), 0)
        };

        // The opening question, recorded as a turn so the run reads as a conversation from its
        // first line. Not for a terminal: its launch message is deliberately never typed (the TUI
        // is still drawing its first frame), so recording it as asked would be a lie.
        if runner.as_terminal().is_none() {
            let mut turn = store::user_turn_with(message, images.to_vec());
            // What was run goes on the turn as steps, not into its text: the transcript keeps the
            // message a person actually wrote, exactly as it does for an image's file paths — and,
            // since `marker`, for who wrote it.
            turn.steps = prelude::steps(&ran);
            turn.markers = markers.to_vec();
            store
                .append_turn(&agent.name, &record.id, turn)
                .inspect_err(give_up)?;
        }
        spec.image_paths = Self::image_paths_of(&store, images);
        let message = &with_prelude(
            &for_engine(runner.as_ref(), &store, markers, message, images),
            &ran,
            dropped,
        );
        self.send_or_note_failure(
            runner.as_ref(),
            &spec,
            &store,
            &agent.name,
            &record.id,
            message,
        )?;
        let launch = launch_of(&agent, runner.as_ref(), &session);
        self.finish_launch_events(&store, &agent, name, message, &launch, caller.as_ref())?;
        Ok(launch)
    }

    /// Fast-return counterpart to [`Self::launch_run`] for HTTP/UI launches: performs synchronous
    /// validation, creates the session + opening user turn, marks it launching, and returns
    /// `run_id` immediately while `spec_in`, `pre_run`, `runner.send`, and `prune_old` finish on
    /// a background thread.
    fn launch_run_async(
        &self,
        name: &str,
        message: &str,
        options: &LaunchOptions<'_>,
        images: &[store::Attachment],
    ) -> Result<Launch> {
        let LaunchOptions {
            working_dir,
            pre_run,
            owner_instructions,
            markers,
            ref lease,
            ref caller,
            ..
        } = *options;
        let PreparedLaunch {
            agent,
            chain,
            runner,
            spawn_refusal,
        } = self.prepare_launch(name, options)?;
        if runner.as_terminal().is_some() {
            return self.launch_run(name, message, options, images);
        }
        self.check_lease_unlocked(&agent, lease.as_ref())?;
        let cwd = workspace::resolve(&self.config, &agent.manifest, working_dir);
        let precheck = RunSpec {
            credential: None,
            cwd: cwd.clone(),
            path: String::new(),
            env: Vec::new(),
            inherited_strip: Vec::new(),
            arguments: agent.manifest.arguments_value(),
            tools: Vec::new(),
            tool_help: None,
            system_prompt: None,
            workspace_note: None,
            knowledge_note: None,
            spawn_note: None,
            marker_note: None,
            mcp_servers: mcp_servers::resolve(
                &self.config,
                &agent.name,
                &agent.manifest.mcp,
                &agent.manifest.secrets,
            ),
            code: agent.manifest.code_tools(),
            cli: None,
            image_paths: Vec::new(),
        };
        runner.check(&precheck)?;

        let store = self.sessions();
        let record =
            Self::file_launch(&store, &agent, None, &cwd, message, options, chain.as_ref())?;
        let give_up =
            |error: &Error| self.note_launch_failure(&store, &record.agent, &record.id, error);
        self.initialize_filed_launch(
            &store,
            &agent,
            &record.id,
            message,
            spawn_refusal.as_deref(),
            owner_instructions,
        );
        let session = store.session(&agent.name, &record.id);
        let launch_result = Launch::Process {
            command: agent.manifest.runtime().to_string(),
            pid: 0,
            log: session.log_path().to_path_buf(),
            run_id: record.id.clone(),
        };

        if let Some(parked) =
            self.park_if_waiting_on_unlock(&store, &agent, &record.id, message, options, images)?
        {
            return Ok(parked);
        }

        // Record the opening user turn immediately so `peek` sees the message before the
        // background thread finishes tool-help capture, prelude commands, and process spawn.
        let mut turn = store::user_turn_with(message, images.to_vec());
        turn.markers = markers.to_vec();
        store
            .append_turn(&agent.name, &record.id, turn)
            .inspect_err(give_up)?;

        let bg_agents = self.clone_handle();
        let bg_job = AsyncLaunchJob {
            agent,
            chain,
            runner,
            cwd,
            run_id: record.id.clone(),
            message: message.to_string(),
            images: images.to_vec(),
            pre_run: pre_run.to_vec(),
            markers: markers.to_vec(),
            lease: lease.clone(),
            caller: caller.clone(),
        };
        std::thread::Builder::new()
            .name(format!("adi-launch-{}", record.id))
            .spawn(move || bg_agents.complete_async_launch(bg_job))
            .map_err(|e| Error::Launch(format!("couldn't start a thread for it: {e}")))
            .inspect_err(give_up)?;

        Ok(launch_result)
    }

    /// Background half of [`Self::launch_run_async`]: build the full [`RunSpec`], run preludes,
    /// send to the engine, prune old sessions, and emit start events.
    fn complete_async_launch(&self, job: AsyncLaunchJob) {
        let store = self.sessions();
        let mut spec = match self.spec_in(&job.agent, job.cwd, job.lease.as_ref()) {
            Ok(spec) => spec,
            Err(e) => {
                self.note_launch_failure(&store, &job.agent.name, &job.run_id, &e);
                return;
            }
        };
        if let Err(e) = self.apply_chain_to_spec(
            &mut spec,
            &job.agent,
            job.chain.as_ref(),
            job.lease.as_ref(),
        ) {
            self.note_launch_failure(&store, &job.agent.name, &job.run_id, &e);
            return;
        }
        pin_tool_help(&store, &job.agent.name, &job.run_id, &mut spec);
        pin_owner_instructions(&store, &job.agent.name, &job.run_id, &mut spec);
        name_conversation(&mut spec, &job.run_id);
        self.apply_lease_capability(&mut spec, &store, &job.agent.name, &job.run_id);
        let (ran, dropped) = self.pre_run(&job.agent, &spec, &job.run_id, &job.pre_run);
        spec.image_paths = Self::image_paths_of(&store, &job.images);
        let engine_message = with_prelude(
            &for_engine(
                job.runner.as_ref(),
                &store,
                &job.markers,
                &job.message,
                &job.images,
            ),
            &ran,
            dropped,
        );
        if self
            .send_or_note_failure(
                job.runner.as_ref(),
                &spec,
                &store,
                &job.agent.name,
                &job.run_id,
                &engine_message,
            )
            .is_err()
        {
            return;
        }
        let session = store.session(&job.agent.name, &job.run_id);
        let launch = launch_of(&job.agent, job.runner.as_ref(), &session);
        let _ = self.finish_launch_events(
            &store,
            &job.agent,
            &job.agent.name,
            &engine_message,
            &launch,
            job.caller.as_ref(),
        );
    }

    /// Open the session of a launch: marked as [`launching`](SessionRecord::launching), and with
    /// everything on it that says how the conversation runs.
    ///
    /// One commit, because a look can land between any two, and a launcher can die there. A
    /// session without its mark reads as a run that is over, and gets its ending recorded before
    /// it has begun (ADI-MONO-218). One without its [`overrides`](SessionRecord::overrides), its
    /// [`lease`](SessionRecord::lease) or its [`chain`](SessionRecord::chain) answers its later
    /// messages on other settings than the ones it was launched with, because every turn reads the
    /// agent and its backends afresh.
    ///
    /// `runner` names what drives the run when that is not whatever the agent's backend implies.
    fn file_launch(
        store: &SessionStore,
        agent: &StoredAgent,
        runner: Option<runner::RunnerKind>,
        cwd: &std::path::Path,
        message: &str,
        options: &LaunchOptions<'_>,
        chain: Option<&llm::PinnedChain>,
    ) -> Result<SessionRecord> {
        store.with_outbox(|| {
            let record = store.create_as(
                &agent.name,
                agent.manifest.runtime().clone(),
                runner,
                cwd,
                message,
                options.launched_by.unwrap_or_default(),
            )?;
            store.mark_launching(&agent.name, &record.id)?;
            if let Some(overrides) = options.overrides.filter(|o| !o.is_empty()) {
                store.set_overrides(&agent.name, &record.id, overrides)?;
            }
            if let Some(lease) = &options.lease {
                store.set_lease(&agent.name, &record.id, lease)?;
            }
            if let Some(chain) = chain {
                store.pin_chain(&agent.name, &record.id, chain)?;
            }
            Ok((record, None))
        })
    }

    /// Really run this launch's opening commands, and report what they produced plus how many were
    /// left un-run by the cap.
    ///
    /// The agent's standing prelude first, then the launch's own: an agent that always opens by
    /// reading its brief keeps doing so, and this run's task-specific read follows it — which is
    /// also the order somebody reading the transcript expects them in.
    ///
    /// Before each command the launch says that it is still under way
    /// ([`renew_launching`](SessionStore::renew_launching)), because one alone may take most of
    /// the time that a launch may be silent for. Once its mark is gone nobody waits for the output
    /// any more, and the rest is left un-run.
    ///
    /// Nothing is run when there is nothing to run, so an agent with no prelude never pays for the
    /// shell this would otherwise open.
    fn pre_run(
        &self,
        agent: &StoredAgent,
        spec: &RunSpec,
        conv: &str,
        launch_commands: &[String],
    ) -> (Vec<prelude::Ran>, usize) {
        let commands: Vec<String> = agent
            .manifest
            .prelude
            .iter()
            .chain(launch_commands)
            .filter(|command| !command.trim().is_empty())
            .cloned()
            .collect();
        if commands.is_empty() {
            return (Vec::new(), 0);
        }
        let store = self.sessions();
        let dir = store.agent_dir(&agent.name);
        let ran = commands
            .chunks(1)
            .take(prelude::MAX_COMMANDS)
            // A store that cannot be written to says nothing about whether the launch is wanted.
            .take_while(|_| store.renew_launching(&agent.name, conv).unwrap_or(true))
            .flat_map(|command| prelude::run(command, spec, &dir, conv))
            .collect();
        (ran, commands.len().saturating_sub(prelude::MAX_COMMANDS))
    }

    /// Say something into one of a harness agent's conversations (`run_id` is the conversation id).
    /// One turn runs at a time, so this either starts the next turn or queues the message behind the
    /// answer still in flight — see [`Sent`].
    ///
    /// A full [run cap](RunLimits) queues rather than refuses: the message keeps its place and
    /// starts when a slot frees, which is what a conversation's queue already does for the answer in
    /// flight. Nothing typed into a chat is ever lost to the limit.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] or backend launch errors — including [`Error::NotRunnable`] for a
    /// backend that keeps no conversation.
    pub fn reply(&self, name: &str, conv_id: &str, message: &str) -> Result<Sent> {
        self.reply_with(name, conv_id, message, &[])
    }

    /// [`reply`](Self::reply), said by somebody the conversation has to be told about — a fleet
    /// peer through this machine's panel, most of all — and naming when it wants to be heard.
    ///
    /// The marker is recorded on the turn and rendered in front of the words for the engine; see
    /// [`crate::marker`]. A reply that also settles a pending question carries **both** that and
    /// the ask's own tag, because both are true of it.
    ///
    /// `mode` only ever matters if this queues at all — see [`QueueMode`] for what it does and does
    /// not promise.
    ///
    /// # Errors
    /// As [`reply`](Self::reply).
    pub fn reply_as(
        &self,
        name: &str,
        conv_id: &str,
        message: &str,
        image_ids: &[String],
        markers: &[Marker],
        mode: QueueMode,
    ) -> Result<Sent> {
        self.reply_inner(name, conv_id, message, image_ids, markers, mode)
    }

    /// [`reply`](Self::reply), with images attached — what a message composed with a screenshot
    /// pasted into it sends.
    ///
    /// Attachments a person has already uploaded, named by the ids the store minted. An id that no
    /// longer resolves (swept, or from another machine) is one fewer image rather than a refusal:
    /// the words were typed and are worth asking either way.
    ///
    /// # Errors
    /// As [`reply`](Self::reply).
    pub fn reply_with(
        &self,
        name: &str,
        conv_id: &str,
        message: &str,
        image_ids: &[String],
    ) -> Result<Sent> {
        self.reply_inner(name, conv_id, message, image_ids, &[], QueueMode::Asap)
    }

    /// What both reply verbs are: settle a pending question if this answers one, then deliver.
    fn reply_inner(
        &self,
        name: &str,
        conv_id: &str,
        message: &str,
        image_ids: &[String],
        markers: &[Marker],
        mode: QueueMode,
    ) -> Result<Sent> {
        self.check_deliverable(name, conv_id)?;
        // Refused rather than recorded-and-ignored. The images would sit in the transcript looking
        // sent while an engine that has no way to receive them never saw them, and the person who
        // attached them would have no way to tell.
        if !image_ids.is_empty() {
            let takes = self
                .sessions()
                .get(name, conv_id)
                .as_ref()
                .and_then(runner_of)
                .is_some_and(|runner| runner.takes_images());
            if !takes {
                return Err(images_unsupported());
            }
        }
        let images = self.sessions().resolve_attachments(image_ids);
        let answer = Answer {
            at: now_ms(),
            by: AnsweredBy::Human,
            replies: vec![message.to_string()],
        };
        let settled = self.settle_question(name, conv_id, None, &answer, |ask| {
            // Both tags: which ask this closes, and — on a machine with more than one voice — who
            // closed it. Neither is recoverable from the other, and the person who answered is
            // exactly what a transcript read later cannot work out.
            let mut markers = markers.to_vec();
            markers.push(ask.marker(&answer));
            Some(store::QueuedMessage {
                text: message.to_string(),
                images: images.clone(),
                markers,
                mode,
            })
        })?;
        match settled {
            Some(place) => self.start_settled(name, conv_id, place),
            None => self.deliver_with(name, conv_id, markers, message, &images, mode),
        }
    }

    /// Store an image or a file a message may later carry, and return the reference it is carried
    /// by.
    ///
    /// Uploading is its own act, before any message exists: a screenshot pasted into a composer is
    /// stored while the message is still being typed, and belongs to no conversation until a turn
    /// records it. One that never is gets swept a day later.
    ///
    /// # Errors
    /// Returns [`Error::Arguments`] for an empty body or one over the cap its kind carries
    /// ([`store::MAX_ATTACHMENT_BYTES`], [`store::MAX_ATTACHED_FILE_BYTES`]), plus I/O and database
    /// errors.
    pub fn store_attachment(
        &self,
        name: &str,
        media_type: &str,
        bytes: &[u8],
    ) -> Result<store::Attachment> {
        self.sessions().put_attachment(name, media_type, bytes)
    }

    /// Whether **this run** can be shown an image.
    ///
    /// Asked of the runner that started it rather than of the agent's current backend, because those
    /// disagree exactly where it matters: a simulated run is a person in the model's seat — no model
    /// to show a picture to — whatever engine the agent is pointed at. An unknown run answers
    /// `false`, which is the safe direction: it withholds an offer rather than making one that the
    /// send would refuse.
    #[must_use]
    pub fn run_takes_images(&self, agent: &str, run_id: &str) -> bool {
        self.sessions()
            .get(agent, run_id)
            .as_ref()
            .and_then(runner_of)
            .is_some_and(|runner| runner.takes_images())
    }

    /// The capability profile of **this run**, from the concrete runner recorded on its session.
    ///
    /// The agent definition is only the template for the next run and may have changed since this
    /// one started. A simulated run also records the human runner rather than the engine whose seat
    /// it occupies, and therefore remains an answerable conversation while accepting no images.
    #[must_use]
    pub fn run_capabilities(&self, agent: &str, run_id: &str) -> Option<BackendCapabilities> {
        self.sessions()
            .get(agent, run_id)
            .as_ref()
            .map(session_capabilities)
    }

    /// One stored attachment: what it is, and its bytes. `None` when the id names nothing, or when
    /// the row is there and the file is not.
    #[must_use]
    pub fn attachment(&self, id: &str) -> Option<(store::Attachment, Vec<u8>)> {
        let sessions = self.sessions();
        let attachment = sessions.attachment(id)?;
        let bytes = sessions.attachment_bytes(&attachment).ok()?;
        Some((attachment, bytes))
    }

    /// Resolve stored attachment metadata by id, preserving order and dropping missing ids.
    #[must_use]
    pub fn resolve_attachments(&self, ids: &[String]) -> Vec<store::Attachment> {
        self.sessions().resolve_attachments(ids)
    }

    /// Claim unclaimed attachments for an owner `(owner_kind, owner_id)` so they survive the
    /// unclaimed sweep until explicitly deleted.
    pub fn claim_attachments(&self, owner_kind: &str, owner_id: &str, ids: &[String]) {
        self.sessions().claim_attachments(owner_kind, owner_id, ids);
    }

    /// Delete all attachments owned by `(owner_kind, owner_id)`.
    pub fn delete_attachments_for(&self, owner_kind: &str, owner_id: &str) -> usize {
        self.sessions().delete_attachments_for(owner_kind, owner_id)
    }

    /// Answer a conversation's pending question with one reply per question — what the card in the
    /// chat sends, and what `adi-mono agents answer` sends.
    ///
    /// `ask_id` names the ask being answered so a stale card cannot settle the question that
    /// replaced it; `None` takes whatever is pending. Either way, exactly one caller wins: settling
    /// is a conditional update, and the loser hears [`Error::NotFound`] rather than starting a
    /// second turn on the same question.
    ///
    /// # Errors
    /// [`Error::NotFound`] for an unknown agent, or when there was no such question left to answer.
    /// [`Error::Unsupported`] for a backend that keeps no conversation. Database errors, which leave
    /// the question open. Launch errors, by which time it is settled, and the answer is in the chat
    /// with the reason why nobody took it up.
    pub fn answer(
        &self,
        name: &str,
        conv_id: &str,
        ask_id: Option<&str>,
        replies: &[String],
    ) -> Result<Sent> {
        // Ahead of the settling, which is one-way.
        self.check_deliverable(name, conv_id)?;
        let answer = Answer {
            at: now_ms(),
            by: AnsweredBy::Human,
            replies: replies.to_vec(),
        };
        let place = self
            .settle_question(name, conv_id, ask_id, &answer, |ask| {
                Some(ask.as_message(&answer))
            })?
            .ok_or_else(|| {
                Error::NotFound(format!(
                    "{name}: no question waiting in {conv_id} — it was answered already, or the \
                     deadline took its default"
                ))
            })?;
        self.start_settled(name, conv_id, place)
    }

    /// Settle a question of `conv_id` with `answer`: `ask_id`, or whichever is open. What `told`
    /// makes of it is put into the conversation's queue. Returns the place it has there (0 when it
    /// is nothing), or `None` when there was no such question left to settle.
    ///
    /// The answer, the message and the event that announces the answer are one commit. The open
    /// question is what says that the run will go on, and from then on the message says it: without
    /// either, a look would take the run for finished, and a crash would lose the answer. See
    /// `SessionStore::ask_with_outbox` for why this can't go through
    /// [`with_event`](Self::with_event).
    ///
    /// # Errors
    /// Returns database errors, with the question still open.
    pub(crate) fn settle_question(
        &self,
        name: &str,
        conv_id: &str,
        ask_id: Option<&str>,
        answer: &Answer,
        told: impl FnOnce(&Ask) -> Option<store::QueuedMessage>,
    ) -> Result<Option<usize>> {
        let store = self.sessions();
        let mut place = 0;
        let settled = store.resolve_question_with_outbox(name, conv_id, ask_id, answer, |ask| {
            let Some(ask) = ask else {
                return Ok(None);
            };
            if let Some(message) = told(ask) {
                place = store.queue_row(name, conv_id, &message)?;
            }
            Self::answered_event(ask, answer.by)
                .to_record()
                .map(Some)
                .map_err(|e| Error::Session(format!("couldn't build an event record: {e}")))
        })?;
        let _ = store.relay_pending_events(&self.config);
        Ok(settled.map(|_| place))
    }

    #[must_use]
    pub fn pending_question(&self, name: &str, conv_id: &str) -> Option<Ask> {
        self.sessions().pending_question(name, conv_id)
    }

    /// Every unanswered question anywhere — the "needs you" inbox, in one query over the store.
    #[must_use]
    pub fn pending_questions(&self) -> Vec<Ask> {
        self.sessions().all_pending_questions()
    }

    /// Every ask a conversation has made, oldest first — pending and settled alike, so a reader can
    /// show what was decided and by whom.
    #[must_use]
    pub fn question_history(&self, name: &str, conv_id: &str) -> Vec<Ask> {
        self.sessions().question_history(name, conv_id)
    }

    /// Whether a message could be delivered into this conversation at all — the agent is
    /// registered, its backend keeps a thread, and the conversation exists.
    ///
    /// Everything [`deliver`](Self::deliver) checks before it can *refuse*, asked ahead of settling
    /// a question or claiming an [await](crate::awaits), because neither can be undone. The launch
    /// itself is deliberately not covered: it can fail afterwards, and by then what was to be said is
    /// in the chat, with the reason. Opening the question again instead would ask somebody to answer
    /// it twice.
    fn check_deliverable(&self, name: &str, conv_id: &str) -> Result<()> {
        let agent = self
            .get(name)?
            .ok_or_else(|| Error::NotFound(name.to_string()))?;
        let unanswerable = || {
            Error::Unsupported(format!(
                "backend {} isn't answerable — only a backend that continues the same thread keeps \
                 conversations you can reply to",
                agent.manifest.runtime()
            ))
        };
        // Asked of the runner that started *this* conversation, not of the agent's backend. They
        // disagree for a simulated run — a person always keeps a thread you can answer, whatever
        // engine the agent is pointed at — and answering the wrong one would refuse a reply the
        // conversation can plainly take.
        let Some(record) = self.sessions().get(name, conv_id) else {
            return Err(if answerable(Self::runner_of_agent(&agent)?.as_ref()) {
                Error::NotFound(format!("{name}: no conversation {conv_id}"))
            } else {
                unanswerable()
            });
        };
        let runner =
            runner_of(&record).ok_or_else(|| Error::NotRunnable(record.backend.to_string()))?;
        if !answerable(runner.as_ref()) {
            return Err(unanswerable());
        }
        Ok(())
    }

    /// Why [`check_deliverable`](Self::check_deliverable) refuses a conversation, for a caller that
    /// gives up on one that is refused. That check finds no conversation in a store that can't be
    /// read either. Here that is an error, because nothing has been refused.
    ///
    /// Neither has it when the agent can't be read, which one typo in the file of any backend does
    /// to every agent that runs on a backend chain. The queue takes a message for it, and there it
    /// waits until the file is mended.
    pub(crate) fn refusal(&self, name: &str, conv_id: &str) -> Result<Option<Error>> {
        let refused = match self.check_deliverable(name, conv_id) {
            Ok(()) | Err(Error::Config(_) | Error::Io(_)) => return Ok(None),
            Err(refused) => refused,
        };
        self.sessions().exists(name, conv_id)?;
        Ok(Some(refused))
    }

    /// Say `message` into a conversation without settling anything it may be waiting on.
    ///
    /// The delivery half of [`reply`](Self::reply), split out because the platform speaking must
    /// *not* count as an answer: a person's question stays open until a person answers it. A message
    /// that can't be delivered is gone, so this is for one that is sent again in any case, as a goal
    /// check is. An [await](crate::awaits) that fires has
    /// [`deliver_claimed`](Self::deliver_claimed).
    ///
    /// `markers` is what the platform is stamping on it — never empty here, because everything that
    /// reaches this is the platform speaking and every one of those says which thing it is.
    ///
    /// Always [`QueueMode::Regular`]: nothing that reaches this is a person typing into a busy chat,
    /// so there is nothing here that would ever ask to overtake it.
    pub(crate) fn deliver(
        &self,
        name: &str,
        conv_id: &str,
        markers: &[Marker],
        message: &str,
    ) -> Result<Sent> {
        self.deliver_with(name, conv_id, markers, message, &[], QueueMode::Regular)
    }

    /// [`deliver`](Self::deliver), with images attached to the message.
    ///
    /// The pictures travel with the words wherever the words go — into the turn that starts now, or
    /// into the queue behind the answer still being written. Anything else and a screenshot pasted
    /// mid-answer arrives attached to a message that is not the one it was pasted into. The markers
    /// travel the same road, for the same reason — and `mode` decides only what happens if it *does*
    /// queue: see [`QueueMode`].
    pub(crate) fn deliver_with(
        &self,
        name: &str,
        conv_id: &str,
        markers: &[Marker],
        message: &str,
        images: &[store::Attachment],
        mode: QueueMode,
    ) -> Result<Sent> {
        let store = self.sessions();
        let find = || -> Result<_> {
            let agent = self
                .get(name)?
                .ok_or_else(|| Error::NotFound(name.to_string()))?;
            let (record, runner) = Self::answerable_conversation(&store, &agent, conv_id)?;
            Ok((agent, record, runner))
        };
        find()?;

        let gate = turn_gate(&self.config)?;
        let (agent, record, runner) = find()?;
        if !self.turn_may_start(&gate, &store, &agent, &record)
            || !self.lease_lets_start(&agent, &record)
        {
            let place = store.enqueue(name, conv_id, message, images, markers, mode)?;
            return Ok(Sent::Queued { place });
        }
        // Idle, but with a queue no read has drained yet: join the back of the line and start the
        // line instead, so messages are always answered in the order they were typed — and, since
        // one turn is handed everything waiting, this one is answered with them rather than after.
        if store.queue_len(name, conv_id) > 0 {
            let place = store.enqueue(name, conv_id, message, images, markers, mode)?;
            return self.start_queued(&gate, name, conv_id, place);
        }
        // Alone, it is written down only once its turn could be prepared: whoever typed it is
        // still here to be told why not.
        let spec = self.prepare_turn(&agent, &store, runner.as_ref(), &record)?;
        let own = store::QueuedMessage {
            text: message.to_string(),
            images: images.to_vec(),
            markers: markers.to_vec(),
            mode,
        };
        let asked = store.begin_turn(name, conv_id, Opening::Own(&own))?;
        let launch = self.send_turn(&agent, &store, runner.as_ref(), &record, spec, &asked)?;
        self.announce_start(name, &asked, &launch);
        Ok(Sent::Started(launch))
    }

    /// Deliver the wake of an await, and claim the await once the message is in the queue. `None`
    /// when the await is not there any more, or not as the caller read it.
    ///
    /// The two are not in one database, so one of them has to come first, and in this order a crash
    /// in between repeats the message instead of losing it. `still_current` says whether the await
    /// is as it was read, and `claim` removes it if so, or answers `false`. The turn gate is held
    /// for both, so the second of two that deliver the same await queues nothing.
    ///
    /// An error means that no turn comes of it now. The await is spent when its conversation can
    /// take no message, or it would be refused again at every tick, and when the turn could not
    /// start, with the message in the chat and the reason beside it. Otherwise it is still there,
    /// and nothing is queued.
    pub(crate) fn deliver_claimed(
        &self,
        name: &str,
        conv_id: &str,
        markers: &[Marker],
        message: &str,
        still_current: impl FnOnce() -> bool,
        claim: impl FnOnce() -> Result<bool>,
    ) -> Option<Result<Sent>> {
        match self.refusal(name, conv_id) {
            Ok(None) => {}
            Ok(Some(refused)) => {
                return match claim() {
                    Ok(false) => None,
                    Ok(true) | Err(_) => Some(Err(refused)),
                };
            }
            Err(unread) => return Some(Err(unread)),
        }
        let store = self.sessions();
        let gate = self.gate_if_it_opens();
        if !still_current() {
            return None;
        }
        let wake = store::QueuedMessage {
            markers: markers.to_vec(),
            ..store::QueuedMessage::text(message)
        };
        let (seq, place) = match store.enqueue_row(name, conv_id, &wake) {
            Ok(row) => row,
            Err(error) => return Some(Err(error)),
        };
        let claimed = claim();
        if !matches!(claimed, Ok(true)) {
            if let Err(error) = store.drop_queue_row(name, conv_id, seq, message) {
                tracing::warn!(
                    agent = name, conv = conv_id, %error,
                    "couldn't take back a wake whose await was not claimed"
                );
            }
            return claimed.err().map(Err);
        }
        Some(match gate {
            Some(gate) => self.start_queued(&gate, name, conv_id, place),
            None => Ok(Sent::Queued { place }),
        })
    }

    /// The turn gate, to start what is in a queue or about to be. `None` when it can't be had at
    /// all, and then the message waits there.
    fn gate_if_it_opens(&self) -> Option<TurnGuard> {
        turn_gate(&self.config)
            .inspect_err(|error| {
                tracing::warn!(
                    %error,
                    "couldn't lock the agent turn queue; leaving a message queued"
                );
            })
            .ok()
    }

    /// Start a conversation on the answer that [`settle_question`](Self::settle_question) has put
    /// at `place` in its queue. As [`start_queued`](Self::start_queued), once the turn gate is free.
    pub(crate) fn start_settled(&self, name: &str, conv_id: &str, place: usize) -> Result<Sent> {
        match self.gate_if_it_opens() {
            Some(gate) => self.start_queued(&gate, name, conv_id, place),
            None => Ok(Sent::Queued { place }),
        }
    }

    /// Start a conversation on its queue, for whoever has just put a message at `place` in it. That
    /// message is accepted, so whatever keeps a turn from starting now is no error: it stays
    /// [`Queued`](Sent::Queued) for a later [look](Self::advance_queue).
    ///
    /// Agent and conversation are read here, because the wait for the gate is as long as somebody
    /// else's start.
    ///
    /// # Errors
    /// Returns why the turn could not start. The message is in the chat by then, with the reason.
    fn start_queued(
        &self,
        gate: &TurnGuard,
        name: &str,
        conv_id: &str,
        place: usize,
    ) -> Result<Sent> {
        let store = self.sessions();
        let Ok(Some(agent)) = self.get(name) else {
            return Ok(Sent::Queued { place });
        };
        let Ok((record, runner)) = Self::answerable_conversation(&store, &agent, conv_id) else {
            return Ok(Sent::Queued { place });
        };
        if !self.turn_may_start(gate, &store, &agent, &record)
            || !self.lease_lets_start(&agent, &record)
        {
            return Ok(Sent::Queued { place });
        }
        match self.start_from_queue(gate, &agent, &store, runner.as_ref(), &record) {
            Started::Launched(launch, asked) => {
                self.announce_start(name, &asked, &launch);
                Ok(Sent::Started(launch))
            }
            Started::Nothing => Ok(Sent::Queued { place }),
            Started::Failed(error) => Err(error),
        }
    }

    /// Whether a turn of this conversation may start now: none is in flight, and there is room for
    /// one under the [run cap](RunLimits).
    ///
    /// Asked under the turn gate, because the place that is free ahead of the wait for it is free to
    /// everybody who waits. Whoever had the gate last has [marked](SessionStore::begin_turn) the
    /// conversation it started, so here the count includes it. What it can still miss is a first
    /// launch, which doesn't take the gate.
    fn turn_may_start(
        &self,
        _gate: &TurnGuard,
        store: &SessionStore,
        agent: &StoredAgent,
        record: &SessionRecord,
    ) -> bool {
        !Self::session_is_alive(store, record) && !self.at_capacity_for(agent)
    }

    /// Whether a turn of this conversation may start here as far as its lease goes, asked ahead of
    /// the decision to start or to queue (ADI-MONO-181 P2.7): a session waiting on unlock is "not
    /// startable", exactly like one that is still busy.
    ///
    /// `wait` and `fail` are not told apart — both leave the message in the queue — because
    /// [`advance_queue`](Self::advance_queue) re-asks the same question when their turn comes, in the
    /// order messages were actually typed: writing the `fail` refusal straight into the transcript,
    /// ahead of whatever this session already had queued, would answer a message typed second before
    /// one typed first.
    ///
    /// Stronger than that check, and asked first: a leased session never starts outside `adi-app`'s
    /// own `Agents` at all, whatever `missing` would otherwise say (ADI-MONO-182 P3.4) —
    /// `lease_values().is_none()` does not mean "server values are fine", it means "this process is
    /// not the one allowed to decide that".
    fn lease_lets_start(&self, agent: &StoredAgent, record: &SessionRecord) -> bool {
        (record.lease.is_none() || self.lease_values().is_some())
            && matches!(
                lease::readiness(
                    record.lease.as_ref(),
                    &self.config,
                    &agent.manifest.secrets,
                    self.lease_values(),
                ),
                lease::Readiness::Ready
            )
    }

    /// Announce the turn that has just started on `asked`.
    ///
    /// Not an error of the start when it cannot be written: the engine is running, and a caller
    /// that heard of a failure would send the message again.
    fn announce_start(&self, agent: &str, asked: &[store::QueuedMessage], launch: &Launch) {
        let _ = self.with_event(|| {
            Ok((
                (),
                Some(AgentRunStarted::of(agent, &said_in(asked), launch)),
            ))
        });
    }

    /// The conversation a message can be put to, with the runner that answers in it.
    ///
    /// Whatever starts a turn asks this twice: ahead of the [turn gate](turn_gate), where a refusal
    /// is cheap, and again under it. The wait in between is as long as somebody else's start, and
    /// by the end of it this conversation can be starting, on another backend or deleted, so
    /// nothing may be decided on the first answer.
    fn answerable_conversation(
        store: &SessionStore,
        agent: &StoredAgent,
        conv_id: &str,
    ) -> Result<(SessionRecord, Box<dyn Runner>)> {
        let record = store
            .get(&agent.name, conv_id)
            .ok_or_else(|| Error::NotFound(format!("{}: no conversation {conv_id}", agent.name)))?;
        // The conversation's own runner — see `check_deliverable`.
        let runner =
            runner_of(&record).ok_or_else(|| Error::NotRunnable(record.backend.to_string()))?;
        if !answerable(runner.as_ref()) {
            return Err(Error::Unsupported(format!(
                "backend {} isn't answerable — only a backend that continues the same thread keeps \
                 conversations you can reply to",
                agent.manifest.runtime()
            )));
        }
        Ok((record, runner))
    }

    /// Record a platform event step onto a conversation's timeline (e.g. `"Agent reviewer started"`).
    ///
    /// Mid-turn, the event is held for the answer being written, pinned at how many steps the
    /// engine has emitted so far, and lands inside that answer in place when it settles; with no
    /// turn in flight it is appended to the newest turn. Which of the two is decided inside the
    /// write's own transaction ([`SessionStore::record_event`](store::SessionStore::record_event)):
    /// the position computed here is only *where*, never *whether*.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] when the conversation does not exist, and database errors.
    pub fn push_event(
        &self,
        agent: &str,
        conv_id: &str,
        name: impl Into<String>,
        event_type: impl Into<String>,
        metadata: serde_json::Value,
    ) -> Result<()> {
        let store = self.sessions();
        let Some(record) = store.get(agent, conv_id) else {
            return Err(Error::NotFound(format!("{agent}: no session {conv_id}")));
        };
        let mut metadata = metadata;
        if let serde_json::Value::Object(ref mut map) = metadata {
            map.entry("at".to_string())
                .or_insert_with(|| serde_json::json!(store::now_ms()));
        }
        let step = Step::Event {
            name: name.into(),
            event_type: event_type.into(),
            metadata,
        };
        let answering = store
            .last_turn(agent, conv_id)
            .is_some_and(|t| t.role == store::ROLE_USER);
        let after_step = if answering {
            runner_of(&record).map_or(0, |runner| {
                let session = store.session(agent, conv_id);
                let running = Self::still_launching(&record) || runner.is_alive(&session);
                live_content(&self.config, runner.as_ref(), &session, running)
                    .steps
                    .len()
            })
        } else {
            0
        };
        store.record_event(agent, conv_id, after_step, step)
    }

    /// [`push_event`](Self::push_event) targeting whichever conversation is running this process
    /// (`$ADI_AGENT` / `$ADI_RUN_ID`). A quiet no-op when invoked outside an agent turn.
    pub fn push_event_for_caller(
        &self,
        name: impl Into<String>,
        event_type: impl Into<String>,
        metadata: serde_json::Value,
    ) {
        if let Some(who) = awaits::caller() {
            let _ = self.push_event(&who.agent, &who.conv, name, event_type, metadata);
        }
    }

    /// A harness conversation's transcript, oldest first (empty for backends that keep no
    /// conversation, or for an unknown conversation id). Trailing `queued` turns are the messages
    /// still waiting their place in the queue.
    ///
    /// Reading a conversation also *advances* it: if the last answer has landed and something is
    /// queued behind it, that message's turn starts here. Nothing else moves the queue — the same
    /// lazy clock that settles a finished answer.
    #[must_use]
    /// Toggle an emoji reaction on turn `seq` of a conversation.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] if the agent, session, or turn does not exist, or
    /// [`Error::Session`] if the emoji is invalid or the per-turn reaction cap is reached.
    pub fn toggle_turn_reaction(
        &self,
        agent: &str,
        conv_id: &str,
        seq: usize,
        reactor_id: &str,
        reactor_ids: &[String],
        emoji: &str,
    ) -> Result<Vec<TurnReaction>> {
        self.sessions()
            .toggle_turn_reaction(agent, conv_id, seq, reactor_id, reactor_ids, emoji)
    }

    pub fn transcript(&self, agent: &StoredAgent, conv_id: &str) -> Vec<Turn> {
        self.advance_queue(agent, conv_id);
        let store = self.sessions();
        // The session's own runner, not the agent's current backend's: a simulated run and a real
        // one of the same agent carry the same backend, and only the record tells them apart.
        let Some(record) = store.get(&agent.name, conv_id) else {
            return Vec::new();
        };
        let Some(runner) = runner_of(&record) else {
            return Vec::new();
        };
        let session = store.session(&agent.name, conv_id);
        // The opening question can land before the runner records its pid. Like a run listing,
        // a transcript must keep that launch pending rather than commit an empty answer forever.
        let running = Self::still_launching(&record) || runner.is_alive(&session);
        let live = live_content(&self.config, runner.as_ref(), &session, running);
        if !running {
            settle(&store, &agent.name, conv_id, &live);
        }
        let live = with_live_events(&store, &agent.name, conv_id, live, running);
        store.transcript(&agent.name, conv_id, Some(live), running)
    }

    /// Read a session's transcript and live running status for trace reconstruction, without
    /// requiring the agent's manifest to still exist or advancing queues.
    pub(crate) fn read_session_for_trace(&self, record: &SessionRecord) -> (Vec<Turn>, bool) {
        let store = self.sessions();
        let Some(runner) = runner_of(record) else {
            return (
                store.transcript(&record.agent, &record.id, None, false),
                false,
            );
        };
        let session = store.session(&record.agent, &record.id);
        let running = Self::still_launching(record) || runner.is_alive(&session);
        let live = if running {
            let content = live_content(&self.config, runner.as_ref(), &session, true);
            Some(with_live_events(
                &store,
                &record.agent,
                &record.id,
                content,
                true,
            ))
        } else {
            None
        };
        (
            store.transcript(&record.agent, &record.id, live, running),
            running,
        )
    }

    /// Build a hierarchical execution timing trace (waterfall / Gantt) for a conversation, walking
    /// up to its root ancestor (when `options.include_ancestors` is true) and recursively down to
    /// every spawned child conversation.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] if the requested session does not exist.
    pub fn trace_run(
        &self,
        agent: &str,
        run_id: &str,
        options: trace::TraceOptions,
    ) -> Result<trace::RunTrace> {
        trace::build_trace(self, agent, run_id, options)
    }

    /// One page of that transcript: the newest `limit` turns, or the `limit` turns before `before`.
    ///
    /// Same reading, same advance of the queue — this is [`transcript`](Self::transcript) with the
    /// cut pushed down into SQL, for the reader that draws twenty turns of a conversation holding
    /// four hundred. See [`SessionStore::transcript_page`](store::SessionStore::transcript_page).
    #[must_use]
    pub fn transcript_page(
        &self,
        agent: &StoredAgent,
        conv_id: &str,
        before: Option<usize>,
        limit: usize,
    ) -> store::TranscriptPage {
        self.advance_queue(agent, conv_id);
        let store = self.sessions();
        let Some(record) = store.get(&agent.name, conv_id) else {
            return store::TranscriptPage::default();
        };
        let Some(runner) = runner_of(&record) else {
            return store::TranscriptPage::default();
        };
        let session = store.session(&agent.name, conv_id);
        let running = Self::still_launching(&record) || runner.is_alive(&session);
        // Only the newest page can be showing the answer being written, so only it pays for parsing
        // it — an older page is a read of settled rows and nothing else.
        if before.is_some() {
            return store.transcript_page(&agent.name, conv_id, before, limit, None, running);
        }
        let live = live_content(&self.config, runner.as_ref(), &session, running);
        if !running {
            settle(&store, &agent.name, conv_id, &live);
        }
        let live = with_live_events(&store, &agent.name, conv_id, live, running);
        store.transcript_page(&agent.name, conv_id, None, limit, Some(live), running)
    }

    /// The steps of **one** turn — what a reader asks for when they open a folded run of tool
    /// calls, and the other half of [`transcript_page`](Self::transcript_page).
    ///
    /// One row, decoded, its steps handed back: a page carries each run of calls as a header, so
    /// this is where the calls and their results actually travel. `None` for a turn that is not
    /// there, which is the honest answer for a run whose conversation has since been deleted.
    ///
    /// **The answer being written is addressable here too**, as the turn one past the last recorded
    /// one — it is the turn most likely to be opened and watched, and it is not a row, so it is
    /// re-parsed from the live log instead of read. That is the expensive path, and it is paid only
    /// by a reader who has that run open.
    #[must_use]
    pub fn turn_steps(&self, agent: &StoredAgent, conv_id: &str, turn: usize) -> Option<Vec<Step>> {
        let store = self.sessions();
        let recorded = store.turn_count(&agent.name, conv_id);
        if turn < recorded {
            return store.turn(&agent.name, conv_id, turn).map(|t| t.steps);
        }
        if turn > recorded {
            return None;
        }
        // The pending answer, rebuilt exactly as a page rebuilds it — including the closing of calls
        // nothing is left alive to answer, so an opened run never claims to still be working.
        let record = store.get(&agent.name, conv_id)?;
        let runner = runner_of(&record)?;
        let session = store.session(&agent.name, conv_id);
        let running = Self::still_launching(&record) || runner.is_alive(&session);
        let mut live = live_content(&self.config, runner.as_ref(), &session, running);
        if !running {
            progress::close_open_calls(&mut live.steps);
        }
        let events = store.live_events(&agent.name, conv_id);
        Some(if events.is_empty() {
            live.steps
        } else {
            store::splice_events(live.steps, events)
        })
    }

    /// Where one conversation ran — the directory pinned to it at creation and re-used by every turn
    /// since. `None` for a session that does not exist; the path may since have been deleted, which
    /// is the caller's to check.
    #[must_use]
    pub fn run_cwd(&self, agent: &StoredAgent, conv_id: &str) -> Option<PathBuf> {
        self.sessions().get(&agent.name, conv_id).map(|r| r.cwd)
    }

    /// Write the review dossier for one conversation beside its log, and return the brief that
    /// points a reviewing agent at it.
    ///
    /// This gathers and writes; it launches nothing. **Who** reviews is not a question this crate
    /// can answer — the app's root agent, a reviewer an operator picked, or the same agent looking
    /// at itself are all reasonable, and each caller knows which it means.
    ///
    /// The dossier lands in the session's own `<id>.review.md`, the sidecar namespace beside the log,
    /// so it is deleted with the session it describes and never outlives it.
    ///
    /// # Errors
    /// [`Error::NotFound`] for an unknown conversation, [`Error::Unsupported`] for one that has not
    /// said anything yet (there is nothing to review, and an empty dossier would waste a run), and
    /// [`Error::Io`] if the file cannot be written.
    pub fn review(
        &self,
        agent: &StoredAgent,
        conv_id: &str,
        opts: review::Options,
    ) -> Result<review::Review> {
        let store = self.sessions();
        let Some(record) = store.get(&agent.name, conv_id) else {
            return Err(Error::NotFound(format!("{}/{conv_id}", agent.name)));
        };
        let turns = self.transcript(agent, conv_id);
        if turns.iter().all(|t| t.queued) {
            return Err(Error::Unsupported(
                "This conversation hasn't said anything yet — there's nothing to review."
                    .to_string(),
            ));
        }

        let report = analytics::analyze(&turns, analytics::Options::default());

        // The agent's recent past, newest first. One conversation cannot tell a run that went badly
        // from a tool that always does, which is the whole reason this costs a second read.
        let mut history = review::History::default();
        let sessions = store.list(&agent.name);
        history.sessions_total = sessions.len();
        for record in sessions.iter().take(opts.history_sessions) {
            history.fold(record, &store.turns(&agent.name, &record.id));
        }
        history.settle();

        let (tools_on, tools_off) = self.tool_split(agent);
        let raw_logs = store.raw_logs(&agent.name, conv_id);

        let evidence = review::Evidence {
            agent,
            run_id: conv_id,
            record: &record,
            turns: &turns,
            report: &report,
            history: &history,
            tools_on: &tools_on,
            tools_off: &tools_off,
            raw_logs: &raw_logs,
        };

        let dir = store.agent_dir(&agent.name);
        std::fs::create_dir_all(&dir).map_err(Error::Io)?;
        let path = dir.join(format!("{conv_id}.review.md"));
        let focus = opts.focus.clone();
        std::fs::write(&path, review::document(&evidence, opts)).map_err(Error::Io)?;

        let brief = review::brief(&evidence, &path, focus.as_deref());
        Ok(review::Review { path, brief })
    }

    /// The tool store split by what this agent was given: the tools on its PATH, and the ones it was
    /// not. The second half is what lets a reviewer say "there is already a tool for that".
    ///
    /// Enabled means *ticked on*, system tools included: what an agent can run is the set
    /// [`sync_agent_bin`](adi_tools::Tools::sync_agent_bin) writes shims for, and nothing is
    /// force-fed there. This used to count every system tool as enabled regardless, on the belief
    /// that they were always on the PATH — so a review of an agent holding two of the nine claimed
    /// all nine, and read as an agent that could already do what it was in fact never given.
    /// Overstating capability is the worse error of the two: it sends a reviewer looking for a
    /// reason other than the missing tool.
    fn tool_split(&self, agent: &StoredAgent) -> (Vec<(String, String)>, Vec<(String, String)>) {
        let tools = adi_tools::Tools::with_config(self.config.clone());
        let Ok(all) = tools.list() else {
            return (Vec::new(), Vec::new());
        };
        // Through the alias index, for the same reason `sync_agent_bin` goes through it: a
        // definition may still name a tool by an id it has since given up, and reading that as
        // "not enabled" would report the agent as lacking a tool it does in fact have on its PATH.
        let aliases = tools.aliases().unwrap_or_default();
        let (mut on, mut off) = (Vec::new(), Vec::new());
        for tool in all.into_iter().filter(|t| !t.is_archived()) {
            let enabled = agent
                .manifest
                .bin_tools
                .iter()
                .any(|id| aliases.target(id).unwrap_or(id) == tool.id);
            let entry = (
                tool.manifest.name.clone(),
                tool.manifest.description.clone().unwrap_or_default(),
            );
            if enabled {
                on.push(entry)
            } else {
                off.push(entry)
            }
        }
        on.sort();
        off.sort();
        (on, off)
    }

    /// Drop one message from a conversation's queue by its position, for something you have thought
    /// better of before it was ever asked. Returns whether there was one there to drop.
    ///
    /// # Errors
    /// Returns name validation errors.
    pub fn unqueue(&self, name: &str, conv_id: &str, index: usize) -> Result<bool> {
        validate_name(name)?;
        if self.get(name)?.is_none() {
            return Ok(false);
        }
        // Gated: this is a read-modify-write of the same file a starting turn pops from, and an
        // ungated pair could write back an entry that has just been asked.
        let _gate = turn_gate(&self.config)?;
        self.sessions().unqueue(name, conv_id, index)
    }

    /// Cut a conversation back to just before one of its user messages, returning that message so
    /// its sender can say it again differently.
    ///
    /// The turn numbered `seq` and everything after it leave the transcript, the engine is told to
    /// forget the same stretch ([`Runner::rewind`]), and whatever was queued behind them goes too —
    /// it was written expecting answers that no longer exist. Refused while an answer is in flight:
    /// stop it first.
    ///
    /// Messages asked in one turn are cut together or not at all, so of several sent as a batch
    /// only the first can be the target — it takes the rest of the batch with it, as it takes
    /// everything else after it.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] for an unknown agent, conversation or turn, [`Error::Busy`]
    /// while a turn is running, and [`Error::Unsupported`] for a turn that is not a user message,
    /// one that shared its turn with the message before it, or an engine that cannot be rewound.
    pub fn rewind(&self, name: &str, conv_id: &str, seq: usize) -> Result<Turn> {
        validate_name(name)?;
        if self.get(name)?.is_none() {
            return Err(Error::NotFound(name.to_string()));
        }
        let store = self.sessions();
        // Gated like every other write a starting turn could race: the check for a live turn and
        // the cut it permits have to be one step.
        let _gate = turn_gate(&self.config)?;
        let record = store
            .get(name, conv_id)
            .ok_or_else(|| Error::NotFound(format!("{name}: no conversation {conv_id}")))?;
        let runner =
            runner_of(&record).ok_or_else(|| Error::NotRunnable(record.backend.to_string()))?;
        if !progress::runner_capabilities(runner.as_ref()).rewind {
            return Err(Error::Unsupported(format!(
                "a {} conversation can't be rewound",
                record.backend
            )));
        }
        let session = store.session(name, conv_id);
        if Self::still_launching(&record) || runner.is_alive(&session) {
            return Err(Error::Busy(
                "the agent is still answering — stop it before editing an earlier message".into(),
            ));
        }
        // An answer that finished unread is still only in the log. Committed now, it is dropped
        // with its question; left for later, the next read would file it under whichever question
        // the cut leaves last.
        let live = live_content(&self.config, runner.as_ref(), &session, false);
        settle(&store, name, conv_id, &live);

        let target = store.turn(name, conv_id, seq).ok_or_else(|| {
            Error::NotFound(format!("{name}: conversation {conv_id} has no turn {seq}"))
        })?;
        if target.role != store::ROLE_USER {
            return Err(Error::Unsupported(
                "only a message you sent can be edited".into(),
            ));
        }
        // A message asked in the same turn as the one before it — a queue handed over whole, or
        // something heard mid-answer — has no "just before" to cut back to: the engine was given
        // them as one, so it cannot be made to forget the second and keep the first, and cutting
        // the transcript there would leave the first as a question whose answer the next read
        // files from a turn that also answered what was just removed. The first of them is the
        // one place the cut is clean.
        if seq > 0
            && store
                .turn(name, conv_id, seq - 1)
                .is_some_and(|before| before.role == store::ROLE_USER)
        {
            return Err(Error::Unsupported(
                "this message was sent together with the one before it — edit the first of them \
                 instead"
                    .into(),
            ));
        }
        // What follows the message unanswered was asked in one turn with it.
        let next = (seq + 1..)
            .map_while(|later| store.turn(name, conv_id, later))
            .skip_while(|turn| turn.role == store::ROLE_USER)
            .find(|turn| turn.role == store::ROLE_USER);
        let from = if seq == 0 { 0 } else { target.at };
        runner.rewind(&session, from, next.map(|turn| turn.at))?;
        store.truncate_turns(name, conv_id, seq)?;
        store.clear_queue(name, conv_id)?;
        Ok(target)
    }

    /// Start a conversation's next turn from its queue, if it is idle and anything is waiting. The
    /// cheap gate comes first so an idle poll — which is nearly every poll — costs one `exists`
    /// rather than the tool sync a launch context pays for.
    ///
    /// **The turn is handed everything that was waiting, not the head alone**
    /// ([`Opening::Queue`]). Three messages typed while an answer was being written used to be
    /// three turns, each started only when the one before it had finished — so the agent acted on
    /// the first without having read the correction in the third. Now they are one turn: each still
    /// its own message in the transcript, all of them read before anything is done.
    ///
    /// This is the platform starting a run by itself, so the [run cap](RunLimits) binds absolutely:
    /// at capacity the message stays at the head of its queue and the next poll asks again.
    fn advance_queue(&self, agent: &StoredAgent, conv_id: &str) -> Advanced {
        let store = self.sessions();
        // The cheap gate, taken without the lock and re-taken under it: nothing waiting is nearly
        // every poll, and it must not cost the tool sync a launch spec pays for.
        if store.queue_len(&agent.name, conv_id) == 0 {
            return Advanced::Nothing;
        }
        if Self::answerable_conversation(&store, agent, conv_id).is_err()
            || self.at_capacity_for(agent)
        {
            return Advanced::Nothing;
        }

        let Some(gate) = try_turn_gate(&self.config) else {
            return Advanced::Busy;
        };
        // Since the caller read the agent it can have started other conversations or waited for one
        // to start, seconds each. The agent can be another one by now, or gone.
        let Ok(Some(agent)) = self.get(&agent.name) else {
            return Advanced::Nothing;
        };
        let agent = &agent;
        // Re-decided here, where only one poller can be holding the gate.
        let Ok((record, runner)) = Self::answerable_conversation(&store, agent, conv_id) else {
            return Advanced::Nothing;
        };
        if !self.turn_may_start(&gate, &store, agent, &record) {
            return Advanced::Nothing;
        }
        // Stronger than the unlock check just below, and asked first: a leased session never
        // starts outside `adi-app`'s own `Agents` (ADI-MONO-182 P3.4) — see `lease_lets_start` for
        // why `lease_values().is_none()` is not read as "server values are fine" here.
        if record.lease.is_some() && self.lease_values().is_none() {
            return Advanced::Nothing;
        }
        // The unlock check runs ahead of the start below
        // (ADI-MONO-181 P2.7): a parked turn must not be one of the ones a failed launch already
        // drops from the queue, so a session waiting on unlock is read here, before anything is
        // popped. `missing = "fail"` takes the messages on purpose — they *have* had their turn,
        // the same as at any other failed launch, and the refusal is written where the failure
        // already goes.
        match lease::readiness(
            record.lease.as_ref(),
            &self.config,
            &agent.manifest.secrets,
            self.lease_values(),
        ) {
            lease::Readiness::Ready => {}
            lease::Readiness::Wait { user, names } => {
                self.note_waiting_on_unlock(&store, &agent.name, conv_id, &user, &names);
                return Advanced::Nothing;
            }
            lease::Readiness::Fail { names, .. } => {
                return self.fail_turn_for_missing_lease(&store, runner.as_ref(), &record, &names);
            }
        }
        match self.start_from_queue(&gate, agent, &store, runner.as_ref(), &record) {
            Started::Launched(launch, asked) => {
                self.announce_start(&agent.name, &asked, &launch);
                Advanced::Started
            }
            Started::Nothing => Advanced::Nothing,
            Started::Failed(_) => Advanced::Started,
        }
    }

    /// Start the next turn of an idle conversation on what waits in its queue. The caller has found
    /// `record` idle since it took the gate.
    ///
    /// The messages stay in the queue while the turn is prepared, which takes seconds: until they
    /// are [recorded as its questions](SessionStore::begin_turn), nothing else says that they were
    /// ever sent. They leave it for a turn that cannot be prepared as well. Kept, they would fail
    /// the same way at every look, and nobody would hear why.
    fn start_from_queue(
        &self,
        _gate: &TurnGuard,
        agent: &StoredAgent,
        store: &SessionStore,
        runner: &dyn Runner,
        record: &SessionRecord,
    ) -> Started {
        let conv = &record.id;
        let prepared = self.prepare_turn(agent, store, runner, record);
        let asked = match store.begin_turn(&agent.name, conv, Opening::Queue) {
            Ok(asked) => asked,
            Err(error) => {
                tracing::warn!(
                    agent = %agent.name, conv = %conv, %error,
                    "couldn't record the queued messages as a turn; leaving them queued"
                );
                return Started::Nothing;
            }
        };
        // Whoever stopped the run meanwhile has emptied it.
        if asked.is_empty() {
            return Started::Nothing;
        }
        let sent = match prepared {
            Ok(spec) => self.send_turn(agent, store, runner, record, spec, &asked),
            Err(error) => {
                self.note_launch_failure(store, &agent.name, conv, &error);
                Err(error)
            }
        };
        match sent {
            Ok(launch) => Started::Launched(launch, asked),
            Err(error) => {
                tracing::warn!(
                    agent = %agent.name, conv = %conv, %error,
                    "the turn of the queued messages could not start"
                );
                Started::Failed(error)
            }
        }
    }

    /// Get an idle conversation ready for its next turn: settle whatever the last one left behind,
    /// and put together what the engine is started with. Nothing about the new turn is written yet,
    /// so an error here leaves no trace of it.
    ///
    /// The session's own directory is re-used verbatim — an engine's session store is keyed by the
    /// directory it ran in, so re-resolving on turn five would make the thread unresumable and put
    /// the files earlier turns wrote out of reach.
    fn prepare_turn(
        &self,
        agent: &StoredAgent,
        store: &SessionStore,
        runner: &dyn Runner,
        record: &SessionRecord,
    ) -> Result<RunSpec> {
        self.settle_idle(store, runner, record);

        // The agent as *this conversation* runs it: the definition is re-read every turn, so a run
        // launched on another model would drift back onto the agent's own from message two.
        let as_launched = as_run(agent, record);
        let agent = &*as_launched;
        let mut spec = self.spec_in(
            agent,
            session_dir(&self.config, record),
            record.lease.as_ref(),
        )?;
        spec.credential = record
            .chain
            .as_ref()
            .and_then(llm::PinnedChain::current)
            .map(|row| {
                let qualifier = row.credential_env_name().and_then(|name| {
                    self.credential_qualifier(name, record.lease.as_ref(), &agent.manifest.secrets)
                });
                llm::chain::qualify_credential(&row.credential, qualifier.as_deref())
            });
        if let Some(row) = record.chain.as_ref().and_then(llm::PinnedChain::current)
            && matches!(row.runtime, Backend::ProcessCodex | Backend::PtyCodex)
        {
            backends::codex_home::prepare(&self.config, &row.backend, &mut spec.env)?;
        }
        pin_tool_help(store, &agent.name, &record.id, &mut spec);
        pin_owner_instructions(store, &agent.name, &record.id, &mut spec);
        name_conversation(&mut spec, &record.id);
        self.apply_lease_capability(&mut spec, store, &agent.name, &record.id);
        runner.check(&spec)?;
        Ok(spec)
    }

    /// Put `messages`, which are [recorded](SessionStore::begin_turn) already, to the engine as one
    /// turn. Never none: every caller has either begun the turn with a message in hand or checked
    /// what the queue gave.
    ///
    /// One message is the ordinary case and goes out exactly as it always has. More than one is a
    /// queue being handed over whole: **the transcript still has a turn per message** — each was
    /// said separately, by whoever said it, with its own attachments — and only the engine-facing
    /// copy is one piece ([`for_engine_batch`]).
    fn send_turn(
        &self,
        agent: &StoredAgent,
        store: &SessionStore,
        runner: &dyn Runner,
        record: &SessionRecord,
        mut spec: RunSpec,
        messages: &[store::QueuedMessage],
    ) -> Result<Launch> {
        spec.image_paths = messages
            .iter()
            .flat_map(|m| m.images.iter())
            .filter(|a| store::is_image(&a.media_type))
            .map(|a| store.attachment_path(a))
            .collect();
        let sent = for_engine_batch(runner, store, messages);
        self.send_or_note_failure(runner, &spec, store, &agent.name, &record.id, &sent)?;
        Ok(launch_of(
            &as_run(agent, record),
            runner,
            &store.session(&agent.name, &record.id),
        ))
    }

    /// Commit the last turn's answer before the next question goes in, so the transcript never
    /// files that answer under a question it was not given. For a caller that holds the turn gate
    /// and has found the session idle, which is what makes the answer whole.
    fn settle_idle(&self, store: &SessionStore, runner: &dyn Runner, record: &SessionRecord) {
        let session = store.session(&record.agent, &record.id);
        settle(
            store,
            &record.agent,
            &record.id,
            &live_content(&self.config, runner, &session, false),
        );
    }

    /// Send a turn's message, and when the engine could not be started, say so **in the run** before
    /// the error goes back up.
    ///
    /// Without this a failed launch is the quietest wreck the store can hold. The record exists, the
    /// log file exists and is empty (it is created immediately before the spawn that fails), the
    /// transcript ends on an unanswered question, and [`note_finished`](Self::note_finished) builds
    /// an outcome out of that empty log — which reports nothing, so the run lists as `unknown`, the
    /// word for "stopped before anyone could say how". Nothing reaches the app log either. That is
    /// what a node with no `claude` binary looked like from the panel: three dead runs and not one
    /// sentence between them, while the CLI printed the reason every time.
    ///
    /// So the reason is written where each reader already looks. The transcript gets the answer —
    /// which is also why it goes in *before* the outcome, since a conversation is read far more
    /// often than a run list — and [`settle`] leaves it alone afterwards, because it only answers a
    /// transcript whose last turn is still the question. The outcome gets `is_error`, which is the
    /// one field a listing or a trigger can act on without knowing any engine's vocabulary, under a
    /// `terminal_reason` of our own: no engine said this, ADI did, and `launch_failed` is a word no
    /// engine uses.
    ///
    /// Neither write is allowed to mask the launch error: whatever happens here, the caller gets the
    /// failure it came for.
    fn send_or_note_failure(
        &self,
        runner: &dyn Runner,
        spec: &RunSpec,
        store: &SessionStore,
        agent: &str,
        run_id: &str,
        message: &str,
    ) -> Result<()> {
        let session = store.session_for_launch(agent, run_id);
        if let Err(error) = runner.send(spec, &session, message) {
            self.note_launch_failure(store, agent, run_id, &error);
            return Err(error);
        }
        // Typing into a terminal that was open already leaves no state, and so nothing that took
        // the mark away with it.
        if !session.wrote() {
            let _ = store.clear_launching(agent, run_id);
        }
        Ok(())
    }

    /// Say in the chat that a turn could not start, and end the run with [`LAUNCH_FAILED`] unless it
    /// [waits for something else](Self::fail_turn).
    fn note_launch_failure(&self, store: &SessionStore, agent: &str, run_id: &str, error: &Error) {
        let text = format!("The run could not start: {error}");
        self.fail_turn(store, agent, run_id, &text, LAUNCH_FAILED);
    }

    /// Answer a turn that no engine was given with `text`, and put an error outcome with this
    /// `reason` in the place of the launch mark.
    ///
    /// One commit for all of it. A look that found neither the mark nor the outcome would read an
    /// ending of its own out of the empty log, and one that found the question unanswered would file
    /// the previous answer under it. When the commit cannot be made the mark stays, and the run is
    /// found [lost](LAUNCH_LOST) once its grace is over.
    ///
    /// A run that something else is still going to move has not ended with this turn, so it gets the
    /// answer alone. An outcome is recorded once: whoever waits for the run would hear of a failure
    /// now, and never how it really ended.
    fn fail_turn(&self, store: &SessionStore, agent: &str, run_id: &str, text: &str, reason: &str) {
        let over = !Pending::of(&self.config, store, agent).blocks(run_id);
        let mut outcome =
            store::RunOutcome::of(None, text, store::started_at(run_id), store::now_ms());
        outcome.terminal_reason = Some(reason.to_string());
        outcome.is_error = true;
        // Only the writer announces, as everywhere else an ending is recorded: the record settles
        // the race, so this cannot double up with a watcher that notices the same run. The claim
        // and the event it announces are made atomic here (ADI-MONO-149), inside the one
        // `with_event` transaction, rather than racing a crash between them.
        let written = self.with_event(|| {
            store.add_turn(
                agent,
                run_id,
                assistant_turn(&TurnContent {
                    text: text.to_string(),
                    steps: Vec::new(),
                    metrics: None,
                }),
            )?;
            let recorded = over && store.record_outcome(agent, run_id, &outcome)?;
            store.clear_launching(agent, run_id)?;
            let event = recorded.then(|| AgentRunFinished {
                agent: agent.to_string(),
                run_id: run_id.to_string(),
                terminal_reason: outcome.terminal_reason.clone(),
                is_error: true,
                duration_ms: outcome.duration_ms,
                active_ms: None,
                cost_micro_usd: None,
                result_head: outcome.result_head.clone(),
            });
            Ok(((), event))
        });
        if let Err(error) = written {
            tracing::warn!(
                agent, conv = run_id, %error,
                "couldn't record why a turn did not start: {text}"
            );
        }
    }

    /// Announce once that a turn has parked waiting on a lease's unlock
    /// (ADI-MONO-181 P2.8) — `adi.agents.run.waiting_on_unlock`,
    /// gated through [`SessionStore::note_lease_wait`] the same way [`note_idle_runs`] gates
    /// `adi.agents.run.idle`, so a session left parked for an hour is announced once, not every
    /// poll. The message itself is never touched here: leaving it in the queue (rather than
    /// dequeuing it, the way [`advance_queue`](Self::advance_queue) does for a real failure) is
    /// what makes the run read back as [`RunLifecycle::Waiting`] and resumable by nothing more
    /// than the next unlock.
    fn note_waiting_on_unlock(
        &self,
        store: &SessionStore,
        agent: &str,
        run_id: &str,
        user: &str,
        names: &[String],
    ) {
        let turn = store.turn_count(agent, run_id);
        let _ = self.with_event(|| {
            let noted = store.note_lease_wait(agent, run_id, turn).unwrap_or(false);
            let event = noted.then(|| AgentRunWaitingOnUnlock {
                agent: agent.to_string(),
                run_id: run_id.to_string(),
                user: user.to_string(),
                names: names.to_vec(),
            });
            Ok(((), event))
        });
    }

    /// Refuse a turn whose lease has no live value for a name it needs, under `missing = "fail"`
    /// (ADI-MONO-181 P2.7) — written into the transcript the way
    /// [`note_launch_failure`](Self::note_launch_failure) writes a real launch failure, since
    /// nothing here ever reaches a runner to fail on its own: the user's own messages leave the
    /// queue as the questions of a turn like any other, then comes the refusal as the answer, then
    /// the same [ending](Self::fail_turn) a dead launch gets. Every message that was waiting, because that
    /// is what the turn it refuses would have been handed — one refusal answers them all, rather
    /// than one per poll until the queue runs dry.
    fn fail_turn_for_missing_lease(
        &self,
        store: &SessionStore,
        runner: &dyn Runner,
        record: &SessionRecord,
        names: &[String],
    ) -> Advanced {
        let (agent, run_id) = (record.agent.as_str(), record.id.as_str());
        self.settle_idle(store, runner, record);
        match store.begin_turn(agent, run_id, Opening::Queue) {
            Ok(asked) if !asked.is_empty() => {}
            Ok(_) => return Advanced::Nothing,
            Err(error) => {
                tracing::warn!(
                    agent, conv = run_id, %error,
                    "couldn't record the queued messages as a turn; leaving them queued"
                );
                return Advanced::Nothing;
            }
        }

        let failure = format!("{} isn't unlocked on this server", names.join(", "));
        self.fail_turn(store, agent, run_id, &failure, LEASE_MISSING_FAILED);
        Advanced::Started
    }

    /// Run one turn of a `harness:adi` conversation: read its transcript, call the configured model
    /// provider, and return the answer text. Invoked by the `adi-mono harness-turn` child that an
    /// `adi` turn spawns; that child prints the returned text, which the conversation folds into the
    /// transcript as the assistant's answer.
    ///
    /// This blocks on the provider HTTP call, so it must run in a sync context (the CLI child), never
    /// inside the app server's async runtime.
    ///
    /// The loop's system prompt is **not** assembled here. The runner composed it — the agent's own
    /// instructions, its location, its tools' help — and exported it to this child, which reads it
    /// back in `adi_loop::run_turn`. Re-deriving it here would be a second composition path for the
    /// same prompt, and two paths that have to agree eventually don't.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] for an unknown agent, [`Error::Unsupported`] for a backend with
    /// no loop of its own to run, or argument / provider-configuration / HTTP / decoding errors.
    pub fn run_adi_turn(
        &self,
        agent_name: &str,
        conv_id: &str,
        sink: crate::backends::adi_events::Sink<'_>,
    ) -> Result<String> {
        let agent = self
            .get(agent_name)?
            .ok_or_else(|| Error::NotFound(agent_name.to_string()))?;
        // This child re-reads the agent from the store, so it is also where a conversation's own
        // overrides would otherwise be lost — the model it answers on is read right here.
        let agent = match self.sessions().get(agent_name, conv_id) {
            Some(record) => as_run(&agent, &record).into_owned(),
            None => agent,
        };
        // Asked of the agent *this conversation* is, after the pinned row and the run's overrides
        // have landed — not of the definition. For an agent with a chain the manifest's own backend
        // field is whatever the migration left there, and a conversation that has fallen onto an
        // `adi` row would be refused by its own loop for not looking like one.
        if *agent.manifest.runtime() != Backend::HarnessAdi {
            return Err(Error::Unsupported(format!(
                "backend {} has no adi loop to run",
                agent.manifest.runtime()
            )));
        }
        let sessions_dir = self.config.module(SESSIONS_MODULE).dir().to_path_buf();
        let servers = self.code_only_servers(&agent);
        backends::harness::run_adi_turn(&agent, &sessions_dir, conv_id, servers, sink)
    }

    /// The MCP servers this process must itself be the client of, for `agent`: all of its own
    /// when it is code-only, and none otherwise.
    ///
    /// Every other agent's servers are handed to its engine, which talks to them (see
    /// [`runner::RunSpec::mcp_servers`]). A code-only agent's engine is told about one tool and
    /// nothing else, so the functions its scripts call a server through are answered by whoever
    /// serves that turn's tool calls — and that process resolves them here, by the same rule and
    /// against the same attached secrets a launch does.
    fn code_only_servers(&self, agent: &StoredAgent) -> Vec<mcp_servers::ResolvedMcpServer> {
        if !agent.manifest.code_tools().only {
            return Vec::new();
        }
        mcp_servers::resolve(
            &self.config,
            &agent.name,
            &agent.manifest.mcp,
            &agent.manifest.secrets,
        )
    }

    /// Serve this conversation's ADI tools to a Claude engine over MCP, until the engine's CLI
    /// closes the pipe.
    ///
    /// Invoked by the `adi-mono mcp` child the runner registers on every Claude-engine run (see
    /// [`runner::detached`]). `cwd` is the run's own directory: this process is a *grandchild* of
    /// the runner, so the directory it starts in is the CLI's business rather than a thing to
    /// resolve an agent's relative paths against.
    ///
    /// Reads stdin and writes stdout, which are the transport — so nothing else may print to them
    /// for the lifetime of the call.
    ///
    /// # Errors
    /// [`Error::Process`] if the transport fails. A tool that fails is not an error: its message
    /// travels back as the call's result, exactly as it does in the adi loop.
    pub fn serve_mcp(&self, agent: &str, conv: &str, cwd: &std::path::Path) -> Result<()> {
        let store = self.sessions();
        // A manifest that has gone missing under a running conversation reads as attended: refusing
        // to let it ask would be the more surprising of the two guesses, and the flag is opt-in.
        // The conversation's own answer, not the definition's: a run launched unattended must have
        // its Ask refuse for the whole of that run, and this process is where Ask is served from.
        let record = store.get(agent, conv);
        let definition = self.get(agent).ok().flatten();
        let unattended = definition.as_ref().is_some_and(|a| {
            record
                .as_ref()
                .map_or(a.manifest.unattended, |r| as_run(a, r).manifest.unattended)
        });
        // The definition's own answer, read now: a code tool is a capability, which a run cannot
        // grant itself, and a manifest that has gone missing grants nothing.
        let code = definition
            .as_ref()
            .map(|a| a.manifest.code_tools())
            .unwrap_or_default();
        let adi_reports = feedback::resolve(
            &self.config,
            definition
                .as_ref()
                .map(|a| a.manifest.adi_reports)
                .unwrap_or_default(),
        );
        let allow_escalations = definition
            .as_ref()
            .is_some_and(|a| a.manifest.escalations_enabled())
            || adi_escalations::Escalations::with_config(self.config.clone())
                .store()
                .is_active_handler(agent, conv)
                .unwrap_or(false);
        // A code-only agent's MCP servers are this process's to talk to: its engine was told
        // about none of them (see `backends::mcp`'s module docs).
        let servers = definition
            .as_ref()
            .map(|a| self.code_only_servers(a))
            .unwrap_or_default();
        let stdin = std::io::stdin();
        backends::mcp::serve(
            agent,
            conv,
            cwd,
            &store,
            backends::mcp::Standing {
                unattended,
                code,
                adi_reports,
                allow_escalations,
                mcp: backends::mcp_hub::Hub::new(servers, cwd),
            },
            stdin.lock(),
            std::io::stdout().lock(),
        )
    }

    /// The spec a *fresh* run starts with. `run_dir` is this launch's own working directory, for a
    /// caller pointing one agent at a different target each run; `None` leaves the manifest and the
    /// agent's project to decide (see [`workspace::resolve`] for the full precedence).
    fn launch_spec(&self, agent: &StoredAgent, run_dir: Option<&str>) -> Result<RunSpec> {
        self.spec_in(
            agent,
            workspace::resolve(&self.config, &agent.manifest, run_dir),
            None,
        )
    }

    /// Names to strip from the ambient environment before a child's own [`RunSpec::env`] is laid
    /// over it (ADI-MONO-175): the attached-secret names of whichever agent's run this process is
    /// itself already running inside, if any.
    ///
    /// [`awaits::caller`] answers that question from `$ADI_AGENT`/`$ADI_RUN_ID` — the same pair a
    /// tool an agent runs is handed, and the same pair [`launcher::by_caller`] reads to say who a
    /// fresh launch is `launched_by`. A process with neither set (a human's shell, an automation,
    /// `adi-app` itself) has no caller to strip after, and returns nothing. A caller naming an
    /// agent that no longer exists, or one with no secrets attached, is read the same way.
    ///
    /// Called once per [`spec_in`](Self::spec_in) — every launch and every later turn, since a
    /// turn resumed from inside a different ambient process (a reply typed by a person, a trigger)
    /// is answered by that process's own caller, not whichever launched the session originally.
    fn inherited_strip(&self) -> Vec<String> {
        awaits::caller().map_or_else(Vec::new, |caller| {
            let mut names = self.secret_names_of(&caller.agent);
            names.extend(self.backend_login_names_of(&caller.agent, &caller.conv));
            names
        })
    }

    /// The login variables [`spec_in`](Self::spec_in) put in conversation `conv`'s environment on
    /// its backend's behalf — the other half of [`inherited_strip`](Self::inherited_strip).
    ///
    /// A backend's token is attached to no agent, so [`secret_names_of`](Self::secret_names_of)
    /// never lists it, and without this a run launched from inside another would start on its
    /// caller's account with the token readable in its shell. A caller whose token came from its
    /// own surroundings rather than from here (no pin, no global secret) answers nothing: that is
    /// the machine's login, and a nested run inheriting it is the ordinary case.
    fn backend_login_names_of(&self, agent: &str, conv: &str) -> Vec<String> {
        let Some(record) = self.sessions().get(agent, conv) else {
            return Vec::new();
        };
        let Some(row) = record.chain.as_ref().and_then(llm::PinnedChain::current) else {
            return Vec::new();
        };
        if !matches!(row.runtime, Backend::HarnessClaudeSdk) {
            return Vec::new();
        }
        let argument = |key: &str| row.arguments.get(key).and_then(serde_json::Value::as_str);
        let supplied = llm::ondemand::resolve_login(
            &self.config,
            &row.runtime,
            argument("settings"),
            argument("api_key_env"),
            &|_| None,
        );
        match supplied {
            Ok(llm::ondemand::Credential { env: None, .. }) => Vec::new(),
            Ok(llm::ondemand::Credential {
                env: Some((name, _)),
                ..
            }) => login_names(&name),
            // An unresolvable pin is stripped too: the name is still one a value could sit under.
            Err(_) => login_names(argument("api_key_env").unwrap_or_default()),
        }
    }

    /// `Some(lease.user)` when `name` — the one env var that decides a backend's `credential()`
    /// — is itself live-supplied by `lease` right now (P1.9);
    /// `None` otherwise, which is every call until phase 2 gives [`Self::lease_values`] something
    /// real to answer with. Thin wrapper over [`lease::qualifier_for`] so [`Self::spec_in`] and
    /// [`Self::fail_over`] ask the same question the same way.
    fn credential_qualifier(
        &self,
        name: &str,
        lease: Option<&LeaseRef>,
        attachments: &[SecretAttachment],
    ) -> Option<String> {
        lease::qualifier_for(name, lease, &self.config, attachments, self.lease_values())
    }

    /// Push this session's `ADI_LEASE`/`ADI_LEASE_URL` onto `spec`, after `name_conversation` and
    /// with the same precedence (ADI-MONO-182 P3.1). A no-op for a session with no lease — [`store::SessionStore::lease_capability`]
    /// answers `None` — and for every `Agents` nothing has called [`Self::with_lease_url`] on,
    /// which today is every process but `adi-app`: there is nowhere on loopback for a forwarded
    /// launch to land, so pushing a capability nobody can redeem would be worse than pushing
    /// nothing.
    fn apply_lease_capability(
        &self,
        spec: &mut RunSpec,
        store: &SessionStore,
        agent: &str,
        id: &str,
    ) {
        let Some(url) = self.lease_url() else { return };
        let Ok(Some(capability)) = store.lease_capability(agent, id) else {
            return;
        };
        spec.env.push((lease::CAP_ENV.to_string(), capability));
        spec.env
            .push((lease::CAP_URL_ENV.to_string(), url.to_string()));
    }

    /// What a presented `X-Adi-Lease` capability resolves to: the session that minted it, and the
    /// user whose lease it names (ADI-MONO-182 P3.2). `None` for an
    /// unknown capability, or one a revoke has since voided — `store::SessionStore::find_by_lease_cap`
    /// answers nothing for either, since both read the same way from outside: the caller must
    /// answer `403`, never fall back to the server's own values, because a capability is either
    /// right or a bug/forgery.
    #[must_use]
    pub fn lease_capability_session(&self, capability: &str) -> Option<LeaseCapability> {
        let hash = lease::capability_hash(capability);
        let store = self.sessions();
        let (agent, id) = store.find_by_lease_cap(&hash)?;
        let lease = store.get(&agent, &id)?.lease?;
        Some(LeaseCapability {
            agent,
            run_id: id,
            user: lease.user,
        })
    }

    /// `name`'s own attached-secret names, or nothing for an agent that no longer exists —
    /// [`inherited_strip`](Self::inherited_strip)'s lookup, split out so it is testable without
    /// touching `$ADI_AGENT`.
    fn secret_names_of(&self, name: &str) -> Vec<String> {
        self.get(name)
            .ok()
            .flatten()
            .map(|agent| {
                agent
                    .manifest
                    .secrets
                    .iter()
                    .map(|secret| secret.name.clone())
                    .collect()
            })
            .unwrap_or_default()
    }

    /// Everything a run needs, resolved and already on disk: where it starts, the `PATH` it
    /// resolves commands on, the environment it is launched with, its engine's configuration, and
    /// its tools' own help as data.
    ///
    /// **This is the write path.** Assembling a spec syncs the agent's `.bin` of enabled tools and
    /// asks each of them to describe itself, so it is never built to answer a read — that is what
    /// the cheap gates in front of it exist for.
    ///
    /// Nothing here writes into the agent's prompt. The tools travel as [`ToolHelp`](adi_tools::ToolHelp)
    /// and the prompt travels as the user wrote it, because *where* help belongs — an appended
    /// system prompt, a system message, or nowhere at all for an engine whose "system prompt" is
    /// really its opening user turn — is a fact about the engine, and the runner is the only layer
    /// that knows it.
    ///
    /// # Errors
    /// [`Error::Launch`] when the agent's `harness:claude-sdk` backend names a login secret that
    /// nothing answers to. Refused rather than run: the `claude` CLI would fall back to whatever
    /// login the machine has, which is a run on an account the backend was pinned to avoid.
    fn spec_in(
        &self,
        agent: &StoredAgent,
        cwd: PathBuf,
        lease: Option<&LeaseRef>,
    ) -> Result<RunSpec> {
        let tools = adi_tools::Tools::with_config(self.config.clone());
        let knowledge = knowledge::resolve(&self.config, agent);
        let bin_tools = with_spawn_tool(
            &with_knowledge_tool(&agent.manifest.bin_tools, &knowledge),
            &agent.manifest.can_spawn,
        );
        // Best-effort: a sync failure never blocks a run. When the disk refuses a shim, the others
        // are in the directory all the same, so it stays on `PATH`. A definition that can't be read
        // stops the sync before the tools that were switched off are taken out, so then it does not.
        let bin_dir = match tools.sync_agent_bin(&agent.name, &bin_tools) {
            Ok(dir) => Some(dir),
            Err(error) => {
                tracing::warn!(agent = %agent.name, %error, "couldn't sync the agent's tools");
                matches!(error, adi_tools::Error::Io(_))
                    .then(|| tools.agent_bin_dir(&agent.name))
                    .filter(|dir| dir.is_dir())
            }
        };
        // Allowlist only — nothing pulled in from a scope just for existing. Resolved against this
        // store's Config (test stores stay isolated). Best-effort: a missing/undecryptable secret is skipped.
        let mut env = attached_secret_env(&self.config, &agent.manifest.secrets);
        // The user layer (P1.8): a live value replaces an attached
        // secret of the same name, in its own slot in the ordering, ahead of everything below.
        // A no-op for every launch and turn until phase 2 gives `lease_values()` something real.
        lease::apply(
            &mut env,
            lease,
            &self.config,
            &agent.manifest.secrets,
            self.lease_values(),
        );
        // The `claude` CLI's login for a `harness:claude-sdk` backend, read by the same function
        // as that backend's test and model probe. An attached or leased value of the name wins
        // over the global store, so an agent's own secret still decides when it carries one.
        if matches!(agent.manifest.backend, Some(Backend::HarnessClaudeSdk)) {
            let argument = |key: &str| {
                agent
                    .manifest
                    .arguments
                    .get(key)
                    .and_then(serde_json::Value::as_str)
            };
            let held = |name: &str| {
                env.iter()
                    .rev()
                    .find(|(key, _)| key == name)
                    .map(|(_, value)| llm::ondemand::Credential::held(name, value.clone()))
            };
            let login = llm::ondemand::resolve_login(
                &self.config,
                &Backend::HarnessClaudeSdk,
                argument("settings"),
                argument("api_key_env"),
                &held,
            )
            .map_err(|why| Error::Launch(format!("`{}`'s LLM backend {why}", agent.name)))?;
            if let Some((_, value)) = login.env {
                env.retain(|(key, _)| key != llm::ondemand::CLAUDE_LOGIN_ENV);
                env.push((llm::ondemand::CLAUDE_LOGIN_ENV.to_string(), value));
            }
        }
        // Point the run at its scope's shared database (a project agent gets that project's), so
        // `adi-db` in its shell and `import … from "@adi/db"` in its `ts` code both resolve without
        // the agent being told where the file is. Secrets are listed first, so a secret named
        // `ADI_DB` would be overridden here rather than silently redirecting the run's database.
        env.extend(self.config.db_env(agent.manifest.project.as_deref()));
        env.extend(workspace::env(&self.config, agent, &cwd));
        env.extend(knowledge.env());
        let run_path = launch::run_path(bin_dir.as_deref(), &agent.manifest.path);
        let software_id = agent
            .manifest
            .arguments
            .get("software")
            .and_then(serde_json::Value::as_str);
        let cli = agent.manifest.backend.as_ref().and_then(|backend| {
            backends::resolve_cli_software(&self.config, backend, software_id, Some(&run_path))
        });
        if let Some(resolved) = &cli {
            env.extend(
                resolved
                    .extra_env
                    .iter()
                    .filter(|(key, _)| key.as_str() != "PATH")
                    .map(|(key, value)| (key.clone(), value.clone())),
            );
        }
        // The agent's own declared vars last, so an explicit `[env]` entry wins over a secret or
        // the database pointer it collides with — it is the most specific statement about this
        // agent there is. `PATH` is dropped rather than honoured: it is built from the manifest's
        // `path` below and applied after every var, so a `PATH` here would be silently overridden.
        env.extend(
            agent
                .manifest
                .env
                .iter()
                .filter(|(key, _)| key.as_str() != "PATH")
                .map(|(key, value)| (key.clone(), value.clone())),
        );
        let workspace_note = Some(workspace::block(&self.config, agent, &cwd))
            .filter(|note| !note.trim().is_empty());
        let knowledge_note =
            Some(knowledge::block(&knowledge)).filter(|note| !note.trim().is_empty());
        let spawn_note =
            Some(spawn::block(&agent.manifest.can_spawn)).filter(|note| !note.trim().is_empty());
        let mcp_servers = mcp_servers::resolve(
            &self.config,
            &agent.name,
            &agent.manifest.mcp,
            &agent.manifest.secrets,
        );
        Ok(RunSpec {
            credential: None,
            cwd,
            path: run_path,
            env,
            inherited_strip: self.inherited_strip(),
            arguments: agent.manifest.arguments_value(),
            tools: if bin_tools.is_empty() {
                Vec::new()
            } else {
                tools.help_for(&bin_tools)
            },
            tool_help: None,
            system_prompt: agent.manifest.system_prompt(),
            workspace_note,
            knowledge_note,
            spawn_note,
            // Every run, not only the ones that can be woken: a pre-run block is stamped for all of
            // them, and a section naming all five costs less than one run misreading one of them.
            marker_note: Some(crate::marker::block()),
            mcp_servers,
            code: agent.manifest.code_tools(),
            cli,
            image_paths: Vec::new(),
        })
    }

    #[must_use]
    pub fn is_running(&self, agent: &StoredAgent) -> bool {
        let store = self.sessions();
        store
            .list(&agent.name)
            .iter()
            .any(|record| Self::session_is_alive(&store, record))
    }

    /// Whether any run of `agent` has something that will move it again on its own: a pending
    /// [`awaits::Await`] (a background job is one), a message queued behind its last turn, or a
    /// question it stopped to ask a person. The richer cousin of [`Self::is_running`] for a caller
    /// that shows one row per agent rather than per run — `GET /api/agents`, most of all — where
    /// `running: false` alone cannot tell "genuinely done" from "between turns".
    #[must_use]
    pub fn has_pending_wake(&self, agent: &str) -> bool {
        Pending::of(&self.config, &self.sessions(), agent).any()
    }

    /// A read-only live snapshot of an agent for the live view: a pty screen capture for interactive
    /// backends, or the latest run's log tail for the headless backends.
    #[must_use]
    pub fn peek(&self, agent: &StoredAgent) -> Peek {
        let store = self.sessions();
        let latest = store
            .list(&agent.name)
            .first()
            .map(|record| record.id.clone())
            .unwrap_or_default();
        self.peek_run(agent, &latest)
    }

    /// The run history of a headless agent, newest first (empty for interactive backends, whose
    /// live session is their only "run").
    ///
    /// Like [`Self::transcript`], listing advances any conversation whose answer has landed with
    /// something still queued behind it — so a queue keeps moving while you are reading some *other*
    /// chat, not only the one you have open.
    #[must_use]
    pub fn runs(&self, agent: &StoredAgent) -> Vec<RunInfo> {
        let Some(runner) = runner_for(agent.manifest.runtime()) else {
            return Vec::new();
        };
        if runner.as_terminal().is_some() {
            return Vec::new();
        }
        let store = self.sessions();
        let mut runs = Self::list_runs(&store, agent, runner.as_ref());
        // Everything that might still bring a stopped run back to life on its own, asked once for
        // the whole agent rather than once per run below.
        let mut pending = Pending::of(&self.config, &store, &agent.name);
        // Anything that stopped since the last look — and has nothing left pending — gets its
        // ending written down and published, before the queue below can start a next turn over the
        // top of it. A run still holding an await, a queued message, or an unanswered question is
        // not finished: it is `runs`' `state` column's job to say so, not this one's to end it.
        self.note_finished(agent, &mut runs, &pending);
        let idle: Vec<String> = runs
            .iter()
            .filter(|r| !r.running && pending.queued.contains(&r.run_id))
            .map(|r| r.run_id.clone())
            .collect();
        let mut started = false;
        let mut busy = std::collections::HashSet::new();
        for conv_id in idle {
            match self.advance_queue(agent, &conv_id) {
                Advanced::Started => started = true,
                Advanced::Nothing => {}
                Advanced::Busy => {
                    busy.insert(conv_id);
                }
            }
        }
        if started {
            runs = Self::list_runs(&store, agent, runner.as_ref());
            pending = Pending::of(&self.config, &store, &agent.name);
        }
        for run in &mut runs {
            run.state = pending.state_of(run.running, &run.run_id);
        }
        self.note_idle_runs(agent, &store, &runs, &busy);
        runs
    }

    /// Whether `agent` uses a headless (non-terminal) runner with persisted session run history.
    #[must_use]
    pub fn has_run_history(agent: &StoredAgent) -> bool {
        runner_for(agent.manifest.runtime()).is_some_and(|r| r.as_terminal().is_none())
    }

    /// Hydrate a pre-selected subset of [`store::SessionRecord`]s for `agent` into [`RunInfo`]
    /// rows using the same liveness, finish-noticing, queue-advancing, and idle-noticing logic as
    /// [`Self::runs`], without reading the rest of the agent's session history.
    #[must_use]
    pub fn hydrate_runs(
        &self,
        agent: &StoredAgent,
        records: Vec<store::SessionRecord>,
        awaiting: &std::collections::HashSet<String>,
        asked: &std::collections::HashSet<String>,
        queued: &std::collections::HashSet<String>,
    ) -> Vec<RunInfo> {
        if records.is_empty() {
            return Vec::new();
        }
        let Some(runner) = runner_for(agent.manifest.runtime()) else {
            return Vec::new();
        };
        if runner.as_terminal().is_some() {
            return Vec::new();
        }
        let store = self.sessions();
        let keys: Vec<(String, String)> = records
            .iter()
            .map(|r| (r.agent.clone(), r.id.clone()))
            .collect();
        let mut runs: Vec<RunInfo> = records
            .into_iter()
            .map(|record| Self::record_to_run_info(&store, runner.as_ref(), record))
            .collect();
        let pending = Pending {
            awaiting: awaiting.clone(),
            asked: asked.clone(),
            queued: queued.clone(),
        };
        let _ =
            self.reconcile_agent_runs(agent, &store, runner.as_ref(), &keys, &mut runs, pending);
        runs
    }

    /// Reconcile every headless session whose outcome has not yet been recorded: notice stopped
    /// runs (writing `outcome` and publishing `adi.agents.run.finished`), advance any queued
    /// messages waiting behind an ended turn, and publish `adi.agents.run.idle` for runs parked
    /// on an await, question, or queue.
    ///
    /// Called by `adi-app`'s 1-second background loop so child runs (whose `launched_by` is
    /// excluded by human-only sidebar filters, and whose `pid` may already have been cleared by
    /// `forget_child` or `clear_stale_pid`) and runs on headless machines still finish and wake
    /// their parents promptly instead of waiting for somebody to list that agent's runs.
    ///
    /// Reads only rows where `outcome IS NULL` via the partial `sessions_unfinished` index, so an
    /// idle sweep touches only the handful of active or waiting sessions. Returns only the runs
    /// whose endings this call actually claimed and announced.
    #[must_use]
    pub fn reconcile_unfinished_runs(&self) -> Vec<ReconciledRun> {
        struct Batch {
            agent: StoredAgent,
            runner: Box<dyn Runner>,
            keys: Vec<(String, String)>,
            runs: Vec<RunInfo>,
        }

        let store = self.sessions();
        let records = store.list_unfinished_for_runs();
        if records.is_empty() {
            return Vec::new();
        }
        let mut grouped: std::collections::BTreeMap<String, Vec<store::SessionRecord>> =
            std::collections::BTreeMap::new();
        for rec in records {
            grouped.entry(rec.agent.clone()).or_default().push(rec);
        }

        // Resolve existing headless agents and check liveness BEFORE reading pending state,
        // matching `Self::runs`: a run that registers an await or queue item and exits in the gap
        // is then seen as either still running here or present in `pending` below — never falsely
        // marked finished.
        let mut batches: Vec<Batch> = Vec::new();
        for (agent_name, agent_records) in grouped {
            let Ok(Some(agent)) = self.get(&agent_name) else {
                continue;
            };
            let Some(runner) = runner_for(agent.manifest.runtime()) else {
                continue;
            };
            if runner.as_terminal().is_some() {
                continue;
            }
            let keys = agent_records
                .iter()
                .map(|r| (r.agent.clone(), r.id.clone()))
                .collect();
            let runs = agent_records
                .into_iter()
                .map(|record| Self::record_to_run_info(&store, runner.as_ref(), record))
                .collect();
            batches.push(Batch {
                agent,
                runner,
                keys,
                runs,
            });
        }
        if batches.is_empty() {
            return Vec::new();
        }

        // Read pending state once across all candidate agents in the same safe order `Pending::of`
        // uses: awaits -> questions -> queue, so a transition moving work into the queue is never
        // missed in both snapshots.
        let all_awaiting: std::collections::HashSet<(String, String)> =
            awaits::Awaits::with_config(self.config.clone())
                .list()
                .into_iter()
                .map(|a| (a.agent, a.conv))
                .collect();
        let all_asked: std::collections::HashSet<(String, String)> = store
            .all_pending_questions()
            .into_iter()
            .map(|a| (a.agent, a.conv))
            .collect();
        let all_queued = store.all_sessions_with_queue();

        let for_agent = |set: &std::collections::HashSet<(String, String)>, name: &str| {
            set.iter()
                .filter(|(a, _)| a == name)
                .map(|(_, c)| c.clone())
                .collect()
        };

        let mut reconciled = Vec::new();
        for mut batch in batches {
            let pending = Pending {
                awaiting: for_agent(&all_awaiting, &batch.agent.name),
                asked: for_agent(&all_asked, &batch.agent.name),
                queued: for_agent(&all_queued, &batch.agent.name),
            };
            reconciled.extend(self.reconcile_agent_runs(
                &batch.agent,
                &store,
                batch.runner.as_ref(),
                &batch.keys,
                &mut batch.runs,
                pending,
            ));
        }
        reconciled
    }

    fn reconcile_agent_runs(
        &self,
        agent: &StoredAgent,
        store: &SessionStore,
        runner: &dyn Runner,
        keys: &[(String, String)],
        runs: &mut Vec<RunInfo>,
        mut pending: Pending,
    ) -> Vec<ReconciledRun> {
        let reconciled = self.note_finished(agent, runs, &pending);
        let idle: Vec<String> = runs
            .iter()
            .filter(|r| !r.running && pending.queued.contains(&r.run_id))
            .map(|r| r.run_id.clone())
            .collect();
        let mut started = false;
        let mut busy = std::collections::HashSet::new();
        for conv_id in idle {
            match self.advance_queue(agent, &conv_id) {
                Advanced::Started => started = true,
                Advanced::Nothing => {}
                Advanced::Busy => {
                    busy.insert(conv_id);
                }
            }
        }
        if started {
            *runs = store
                .list_for_runs_by_keys(keys)
                .into_iter()
                .map(|record| Self::record_to_run_info(store, runner, record))
                .collect();
            pending = Pending::of(&self.config, store, &agent.name);
        }
        for run in runs.iter_mut() {
            run.state = pending.state_of(run.running, &run.run_id);
        }
        self.note_idle_runs(agent, store, runs, &busy);
        reconciled
    }

    /// One agent's sessions as run history, newest first — the store's records with each one's
    /// liveness asked of the runner.
    ///
    /// `state` is left `Running` here regardless of what `running` says: [`Self::runs`] is the only
    /// caller with every run's pending awaits, queue and questions in hand at once, and it overwrites
    /// this placeholder immediately after. A caller reading a `RunInfo` straight out of this function
    /// has skipped that pass and must not trust `state`.
    fn list_runs(store: &SessionStore, agent: &StoredAgent, runner: &dyn Runner) -> Vec<RunInfo> {
        store
            .list_for_runs(&agent.name)
            .into_iter()
            .map(|record| Self::record_to_run_info(store, runner, record))
            .collect()
    }

    fn record_to_run_info(
        store: &SessionStore,
        runner: &dyn Runner,
        record: store::SessionRecord,
    ) -> RunInfo {
        // Still within its grace to get a pid written (ADI-MONO-218) reads as running
        // whatever the runner below would otherwise say — there is nothing for it to have
        // an opinion about yet. Otherwise liveness reads the runner's state slot, which is
        // a column the record just listed already carried — and it is asked of the runner
        // that started *this* session, which is not always the one the listing was opened
        // with.
        let running = Self::still_launching(&record)
            || runner_of(&record)
                .as_deref()
                .unwrap_or(runner)
                .is_alive(&store.session_as_listed(&record));
        RunInfo {
            capabilities: session_capabilities(&record),
            running,
            state: RunLifecycle::Running,
            run_id: record.id,
            started_at: record.started_at,
            last_activity: record.last_activity,
            message: record.message,
            title: record.title,
            agent_title: record.agent_title,
            hidden: record.hidden,
            starred: record.starred,
            launched_by: record.launched_by,
            overrides: record
                .overrides
                .as_ref()
                .map(RunOverrides::summary)
                .unwrap_or_default(),
            outcome: record.outcome,
        }
    }

    /// Write down — and announce — the ending of every listed run that has stopped without one.
    ///
    /// This is the whole of the "noticing" machinery, and it hangs off a listing on purpose. There
    /// is no reaper: a detached child's ending is observed by the process that spawned it, and a
    /// run launched from a CLI that has since exited has no such process left. So the ending is
    /// found the first time anybody looks, exactly as a finished turn is folded into the transcript
    /// by the next read of it — and because looking is something the app does twice a second, "the
    /// first time anybody looks" is in practice immediately.
    ///
    /// Reading the log to build the outcome is the expensive part, so it happens once per run ever:
    /// the record's own `outcome` gates it, and [`record_outcome`](SessionStore::record_outcome)
    /// settles the race between watchers so the event goes out exactly once.
    ///
    /// `pending` is the other half of the gate (ADI-MONO-101): a turn ending is not a run ending,
    /// and a run still holding an await, a queued message, or an unanswered question is going to
    /// speak again on its own — recording an outcome and publishing `adi.agents.run.finished` for it
    /// now would tell a launcher the run is done when what actually happened is that its *turn*
    /// stopped. Skipped here, it is simply looked at again on the next listing, exactly like a run
    /// that is still genuinely mid-turn.
    ///
    /// `runs` is a moment old by now, long enough for another process to start a run's next turn or
    /// to record its ending, so each one is judged on its record as it is read here.
    ///
    /// A run that is over by that record and still marked
    /// [`launching`](store::SessionRecord::launching) (ADI-MONO-218) is the one case that is not
    /// read off its log at all: its grace ran out with no pid ever written — nobody is left to
    /// report how it ended, because nothing ever started, and [`LAUNCH_LOST`] says exactly that
    /// instead of whatever an empty log would otherwise be read as.
    fn note_finished(
        &self,
        agent: &StoredAgent,
        runs: &mut [RunInfo],
        pending: &Pending,
    ) -> Vec<ReconciledRun> {
        let store = self.sessions();
        let mut reconciled = Vec::new();
        for run in runs
            .iter_mut()
            .filter(|r| !r.running && r.outcome.is_none() && !pending.blocks(&r.run_id))
        {
            let Some(record) = store.get(&agent.name, &run.run_id) else {
                continue;
            };
            if record.outcome.is_some() {
                run.outcome = record.outcome;
                continue;
            }
            if Self::session_is_alive(&store, &record) {
                run.running = true;
                continue;
            }
            if record.launching {
                let outcome = launch_lost_outcome(record.started_at);
                if self.record_and_announce(&store, &agent.name, &run.run_id, &outcome) {
                    reconciled.push(ReconciledRun::of(&agent.name, &run.run_id, &outcome));
                }
                run.outcome = Some(outcome);
                continue;
            }
            let Some(runner) = runner_of(&record) else {
                continue;
            };
            let session = store.session(&agent.name, &run.run_id);
            let content = live_content(&self.config, runner.as_ref(), &session, false);
            let mut outcome = store::RunOutcome::of(
                content.metrics.as_ref(),
                &content.text,
                run.started_at,
                store::now_ms(),
            );
            // A runner that always emits terminal metrics exiting without any reported outcome
            // died mid-turn (crash, kill, OOM) — never announce that as `is_error: false` (ADI-46).
            if runner.emits().metrics && !outcome.is_reported() {
                outcome.is_error = true;
                outcome.terminal_reason = Some(EXITED_WITHOUT_RESULT.to_string());
            }
            let recorded = self.record_and_announce(&store, &agent.name, &run.run_id, &outcome);
            Self::clear_stale_pid(&store, &record);
            if recorded {
                reconciled.push(ReconciledRun::of(&agent.name, &run.run_id, &outcome));
                // Hung off the same `true`, and that is the point: the one process that recorded the
                // ending is the one that acts on it, so sixteen watchers of a spent backend produce
                // one hold, one switch and one notice rather than sixteen.
                self.fail_over(agent, &store, &run.run_id, &content, &outcome);
            }
            run.outcome = Some(outcome);
        }
        reconciled
    }

    /// Claim the one write of `outcome` onto `run_id` and publish `adi.agents.run.finished` for
    /// it, atomically (ADI-MONO-149) — the common tail [`note_finished`](Self::note_finished)
    /// takes whether the ending it found was read off a live log or is
    /// [`launch_lost_outcome`]'s own. Returns whether this call won the claim, same as
    /// [`record_outcome`](SessionStore::record_outcome): only the writer announces, and a
    /// database error is not a reason to hold a listing up — the run stays outcome-less and the
    /// next look tries again.
    fn record_and_announce(
        &self,
        store: &SessionStore,
        agent: &str,
        run_id: &str,
        outcome: &store::RunOutcome,
    ) -> bool {
        self.with_event(|| {
            let recorded = store
                .record_outcome(agent, run_id, outcome)
                .unwrap_or(false);
            let event = recorded.then(|| AgentRunFinished {
                agent: agent.to_string(),
                run_id: run_id.to_string(),
                terminal_reason: outcome.terminal_reason.clone(),
                is_error: outcome.is_error,
                duration_ms: outcome.duration_ms,
                active_ms: outcome.active_ms,
                cost_micro_usd: outcome.cost_micro_usd,
                result_head: outcome.result_head.clone(),
            });
            Ok((recorded, event))
        })
        .unwrap_or(false)
    }

    /// Publish `adi.agents.run.idle` for every run this listing finds waiting on something of its
    /// own — a pending await, a queued message, or an unanswered question — once per turn it stays
    /// that way (ADI-MONO-129 (1)).
    ///
    /// Hung off the same listing [`note_finished`] is, and for the same reason: there is no reaper,
    /// so a run's idle state is noticed the first time anybody looks, which in practice is within
    /// half a second of the turn that left it there. `adi.agents.run.finished` still only ever means
    /// *really* finished (ADI-MONO-101) — this is the event for the state that distinction otherwise
    /// left a launcher blind to. `agents run`'s auto-registered wake matches both.
    ///
    /// Gated through [`SessionStore::note_idle`] rather than fired for every `Waiting` row on every
    /// listing: the app polls this twice a second, and a run can sit waiting on a 10-minute poll for
    /// a long time without anything about it having changed.
    ///
    /// `busy` are the runs whose queue this look [could not get to](Advanced::Busy). Their message
    /// is about to be asked, and the turn it starts is what a launcher wants to hear about.
    fn note_idle_runs(
        &self,
        agent: &StoredAgent,
        store: &SessionStore,
        runs: &[RunInfo],
        busy: &std::collections::HashSet<String>,
    ) {
        let pending = awaits::Awaits::with_config(self.config.clone());
        for run in runs
            .iter()
            .filter(|r| r.state == RunLifecycle::Waiting && !busy.contains(&r.run_id))
        {
            let turn = store.turn_count(&agent.name, &run.run_id);
            // Read eagerly, whether or not this call turns out to be the one that wins the gate
            // below — the same tradeoff `note_finished`'s `outcome` already makes, so the event can
            // be built *before* the claim and committed in the same transaction as it (ADI-MONO-149)
            // rather than racing a crash between them.
            let pending_awaits: Vec<String> = pending
                .for_conversation(&agent.name, &run.run_id)
                .iter()
                .map(awaits::Await::describe)
                .collect();
            let result_head = store
                .last_turn(&agent.name, &run.run_id)
                .map(|turn| store::head(&turn.text))
                .unwrap_or_default();
            let _ = self.with_event(|| {
                let noted = store
                    .note_idle(&agent.name, &run.run_id, turn)
                    .unwrap_or(false);
                let event = noted.then(|| AgentRunIdle {
                    agent: agent.name.clone(),
                    run_id: run.run_id.clone(),
                    state: "waiting".to_string(),
                    pending_awaits,
                    result_head,
                });
                Ok(((), event))
            });
        }
    }

    /// Act on a turn that ended badly: hold the backend that ran out, move this conversation to the
    /// best row it can still reach, and put the same question again — or say why it did not.
    ///
    /// Called from [`note_finished`](Self::note_finished) on the `true` from `record_outcome`, so
    /// exactly one process does this per ending however many are watching.
    ///
    /// # The one thing this does not do
    ///
    /// It never re-sends the message itself. It settles the failed turn, moves the pin, and puts the
    /// question back on the queue — and the ordinary [`advance_queue`](Self::advance_queue) starts
    /// it, on the next poll, milliseconds later. Everything requirement 2 asks for ("same prompt,
    /// tools, folder, history — the user reconfigures nothing") is then true by construction rather
    /// than by a second copy of the launch path: [`prepare_turn`](Self::prepare_turn) re-uses the
    /// session's own directory, and [`as_run`] re-applies whichever row the pin now names. The run
    /// cap and the turn gate keep
    /// applying too, which a hand-rolled re-send would have quietly escaped.
    fn fail_over(
        &self,
        agent: &StoredAgent,
        store: &SessionStore,
        conv_id: &str,
        content: &TurnContent,
        outcome: &store::RunOutcome,
    ) {
        // A turn that ended cleanly is never classified, and that is a real restriction rather than
        // an oversight: the text is the model's own answer, and an assistant explaining what a usage
        // limit is would otherwise match its own backend's rule and take a working backend out of
        // the chain. `!is_reported()` is in because it is the adi loop's error shape — a provider
        // failure returns before any metrics are written, so the ending nobody described is exactly
        // the ending worth reading.
        if !outcome.is_error && outcome.is_reported() {
            return;
        }
        let Some(record) = store.get(&agent.name, conv_id) else {
            return;
        };
        let Some(chain) = record.chain.clone() else {
            return;
        };
        let Some(current) = chain.current().cloned() else {
            return;
        };
        // Whose value this row's credential ran on for *this* turn
        // (P1.9) — `None` on every server until phase 2, and `None` outright for a settings-file
        // backend, which has no env var to ask about.
        let qualifier = current.credential_env_name().and_then(|name| {
            self.credential_qualifier(name, record.lease.as_ref(), &agent.manifest.secrets)
        });

        // The provider's own words: the answer text is where the adi loop's `⚠ adi loop error:` line
        // lands, and the terminal reason is what the Claude engines say instead.
        let text = match &outcome.terminal_reason {
            Some(reason) => format!("{reason}\n{}", content.text),
            None => content.text.clone(),
        };
        let found = llm::classify(&text, &current.limit_rules, None, store::now_ms() / 1_000);

        let holds = llm::Holds::with_config(&self.config);
        // The question is asked once per row and the answer kept, because `next_available` may ask
        // about the same row twice and a hold lookup is a database open.
        let blocked = |row: &llm::ResolvedBackend| -> Option<String> {
            holds
                .blocking(&row.hold_key())
                .ok()
                .flatten()
                .map(|hold| hold.describe())
        };
        let turns = store.turns(&agent.name, conv_id);
        // A transcript poll may already have committed the failed answer. It is not prior
        // conversation history and must not change which backends can receive the request.
        let question_at = turns.iter().rposition(|turn| turn.role == store::ROLE_USER);
        let retry_context = &turns[..question_at.map_or(0, |at| at + 1)];
        let decision = llm::decide(
            &chain,
            &found,
            &llm::Failure {
                // Include the request, but exclude any answer that merely reports its failure.
                has_history: retry_context.len() > 1,
                history_tokens: retry_context
                    .iter()
                    .map(|turn| llm::failover::estimate_tokens(&turn.text))
                    .sum(),
                ask_on_switch: llm::LlmSettings::open(&self.config).ask_on_switch,
                blocked: &blocked,
            },
        );

        // Written before anything moves, and written whatever the decision was. The hold is the part
        // that serves the other fifteen agents: even a switch this conversation could not make still
        // tells everyone else not to spend a turn discovering the same limit.
        if found.should_hold() {
            let key = match found.scope {
                llm::HoldScope::Login => current.login_key_for(qualifier.as_deref()),
                llm::HoldScope::Model => current.hold_key_for(qualifier.as_deref()),
            };
            let now = store::now_ms() / 1_000;
            let _ = holds.hold(&llm::Hold {
                key,
                class: found.class,
                until: now + found.hold_for,
                reason: found.evidence.clone(),
                set_by: format!("{}/{conv_id}", agent.name),
                attempts: 0,
                created_at: now,
                updated_at: now,
            });
        }

        match decision {
            llm::Decision::Nothing => {}
            // The line the person reads *is* the failed turn's answer. Appending it settles the
            // transcript (`settle` only ever answers a transcript ending on a question, so the next
            // turn leaves it alone) and keeps the chat to the one short sentence requirement 2 asks
            // for — the provider's raw error is still on the run, in its outcome and its log.
            llm::Decision::Ask { reason } => self.say(store, &agent.name, conv_id, &reason),
            llm::Decision::Switch { to, notice } => {
                let Some(next) = chain.entries.get(to).cloned() else {
                    return;
                };
                self.say(store, &agent.name, conv_id, &notice);
                // Order matters here. The pin moves first, because it is what `as_run` reads; the
                // record's backend follows, because it is what picks the runner; and only then is
                // the question re-queued, so the poll that picks it up cannot see a session pointed
                // half at one row and half at another.
                if store.move_chain_to(&agent.name, conv_id, to).is_err() {
                    return;
                }
                if next.runtime != record.backend {
                    let _ = store.set_backend(&agent.name, conv_id, &next.runtime);
                }
                if let Some(question) = retry_context.last() {
                    let _ = store.enqueue(
                        &agent.name,
                        conv_id,
                        &question.text,
                        &question.images,
                        &question.markers,
                        QueueMode::Regular,
                    );
                }
            }
        }
    }

    /// Put one line into a conversation as the assistant, and let it stand as the failed turn's
    /// answer.
    fn say(&self, store: &SessionStore, agent: &str, conv_id: &str, text: &str) {
        let _ = store.append_turn(
            agent,
            conv_id,
            assistant_turn(&TurnContent {
                text: text.to_string(),
                steps: Vec::new(),
                metrics: None,
            }),
        );
    }

    /// Resolve the owning agent name for a run id without knowing the agent up front.
    #[must_use]
    pub fn agent_of_run(&self, run_id: &str) -> Option<String> {
        self.sessions().agent_of(run_id)
    }

    /// A read-only snapshot of one specific run of a headless agent (or the pty screen, for an
    /// interactive backend, where `run_id` is ignored).
    #[must_use]
    pub fn peek_run(&self, agent: &StoredAgent, run_id: &str) -> Peek {
        let store = self.sessions();
        // A terminal has no run list, so `peek` hands this an empty id and there is no record to
        // resolve from — fall back to the agent's backend, which is the only thing that can answer
        // for a pane. Everywhere else the record is the authority.
        let record = store.get(&agent.name, run_id);
        let Some(runner) = record
            .as_ref()
            .and_then(runner_of)
            .or_else(|| runner_for(agent.manifest.runtime()))
        else {
            return empty_peek();
        };
        let session = store.session(&agent.name, run_id);
        if let Some(terminal) = runner.as_terminal() {
            let running = runner.is_alive(&session);
            // A pty has no awaits, queue or questions of its own — Await/Ask are served only to a
            // headless engine's MCP connection — so its lifecycle is exactly what `running` says.
            return Peek {
                running,
                state: if running {
                    RunLifecycle::Running
                } else {
                    RunLifecycle::Finished
                },
                output: terminal.capture(&session).unwrap_or_default(),
                attach: String::new(),
                interactive: true,
            };
        }
        let running =
            record.as_ref().is_some_and(Self::still_launching) || runner.is_alive(&session);
        let log = session.log_path();
        Peek {
            running,
            state: self.run_lifecycle(&agent.name, run_id, running),
            output: backends::detached::tail_of(log, run::MAX_LOG_TAIL).unwrap_or_default(),
            attach: format!("tail -f {}", log.display()),
            interactive: false,
        }
    }

    /// The richer lifecycle behind a single run's `running` flag — see [`RunLifecycle`]. A point
    /// read rather than the batch [`Pending`] a whole-agent listing builds: `peek_run` answers one
    /// conversation at a time, so three small store reads here cost less than building (and
    /// discarding) every other run's awaits, queue and questions to ask about the one that matters.
    fn run_lifecycle(&self, agent: &str, run_id: &str, running: bool) -> RunLifecycle {
        if running {
            return RunLifecycle::Running;
        }
        if run_id.is_empty() {
            return RunLifecycle::Finished;
        }
        let store = self.sessions();
        let blocked = !awaits::Awaits::with_config(self.config.clone())
            .for_conversation(agent, run_id)
            .is_empty()
            // In the order of `Pending::of`, for the reason given there.
            || store.pending_question(agent, run_id).is_some()
            || store.queue_len(agent, run_id) > 0;
        if blocked {
            RunLifecycle::Waiting
        } else {
            RunLifecycle::Finished
        }
    }

    /// Stops one specific run of an agent, returning whether a live run was found — or, finding
    /// none, whether this call is the one that reconciled it instead (ADI-55).
    ///
    /// A run with nothing left to signal is not necessarily a run with nothing wrong: one still
    /// holding a pending [`awaits::Await`] is going to sit `Waiting` forever if whatever was meant
    /// to wake it never does (a stalled scheduler, a check that can never pass). Before this, that
    /// read as "wasn't running" and left the row exactly as it was — true, and useless to whoever
    /// asked to stop it. Now the same call that finds nothing to signal also declares the run dead
    /// on the operator's own say-so: see [`Self::reconcile_dead_run`].
    ///
    /// # Errors
    /// Returns name validation or backend lifecycle errors.
    pub fn stop_run(&self, name: &str, run_id: &str) -> Result<bool> {
        validate_name(name)?;
        // Still gated on the agent existing — a run id under a deleted agent is not a run to stop —
        // but the runner comes from the run's own record, not from that agent's current backend.
        if self.get(name)?.is_none() {
            return Ok(false);
        }
        let store = self.sessions();
        let Some(runner) = store.get(name, run_id).as_ref().and_then(runner_of) else {
            return Ok(false);
        };
        let stopped = runner
            .stop(&store.session(name, run_id), STOP_GRACE)?
            .was_running;
        // Whatever was waiting behind this answer was written expecting it, so it goes with it
        // rather than marching on into a conversation somebody has just interrupted.
        store.clear_queue(name, run_id)?;
        if stopped {
            // `stopped` is a fact about the process `runner.stop` just signaled, not a sessions.db
            // row — there is nothing to bundle this with, so `f` only builds the event; it still
            // gets the same outbox durability every event does (ADI-MONO-149).
            let _ = self.with_event(|| {
                Ok((
                    (),
                    Some(AgentRunStopped {
                        agent: name.to_string(),
                        run_id: Some(run_id.to_string()),
                    }),
                ))
            });
            return Ok(true);
        }
        let awaits_store = awaits::Awaits::with_config(self.config.clone());
        let reconciled =
            self.reconcile_dead_run(&awaits_store, name, run_id, STOPPED_WHILE_WAITING) > 0;
        Ok(reconciled)
    }

    /// Declare `agent`'s run `run_id` dead rather than merely between turns (ADI-55): drop every
    /// pending await it still holds and, if nothing is actually running it and it has no outcome
    /// yet, write one down under `terminal_reason` and announce `adi.agents.run.finished` so a
    /// parent's own wake on it resolves instead of hanging behind a run that was never coming
    /// back. Called both by an operator's own [`Self::stop_run`] and by
    /// [`awaits::tick`]'s own reaper once an await has sat abandoned far longer than a healthy
    /// scheduler would ever leave it.
    ///
    /// Re-checks liveness itself rather than trusting a caller's own read of it a moment earlier:
    /// a run that started a fresh turn in the gap is not dead, it is just running, and is left
    /// exactly as [`Self::note_finished`] already would leave it.
    ///
    /// Returns how many pending awaits were dropped — `0` when the run turned out to be alive
    /// after all, when it already carries an outcome, or when it held none to begin with (a run
    /// merely holding a queued message or an unanswered question is not this function's business;
    /// those resolve on their own through the chat UI and the questions inbox).
    fn reconcile_dead_run(
        &self,
        store: &awaits::Awaits,
        agent: &str,
        run_id: &str,
        terminal_reason: &str,
    ) -> usize {
        let session_store = self.sessions();
        let Some(record) = session_store.get(agent, run_id) else {
            // Nothing left to reconcile against — the agent or the run itself is already gone.
            // Still worth sweeping: an await naming either is otherwise never claimed again.
            return store.forget_conversation(agent, run_id);
        };
        if record.outcome.is_some() || Self::session_is_alive(&session_store, &record) {
            return 0;
        }
        let dropped = store.forget_conversation(agent, run_id);
        if dropped == 0 {
            return 0;
        }
        let _ = session_store.clear_queue(agent, run_id);
        let now = now_ms();
        let outcome = store::RunOutcome {
            terminal_reason: Some(terminal_reason.to_string()),
            is_error: true,
            duration_ms: Some(now.saturating_sub(record.started_at)),
            noted_at: now,
            ..store::RunOutcome::default()
        };
        if self.record_and_announce(&session_store, agent, run_id, &outcome) {
            tracing::warn!(
                agent,
                run_id,
                terminal_reason,
                dropped,
                "declared a run dead that was parked on a pending await nothing was ever going \
                 to resolve"
            );
        }
        dropped
    }

    /// [`Self::reconcile_dead_run`] under [`PROCESS_EXITED_WHILE_WAITING`] — the automatic half,
    /// called by [`awaits::tick`] once one of `agent`'s run `run_id`'s own pending awaits has sat
    /// overdue far longer than a healthy scheduler would ever leave it (ADI-55). Returns how many
    /// pending awaits were dropped, `0` meaning there was nothing to reap after all.
    pub(crate) fn reap_abandoned_run(
        &self,
        store: &awaits::Awaits,
        agent: &str,
        run_id: &str,
    ) -> usize {
        self.reconcile_dead_run(store, agent, run_id, PROCESS_EXITED_WHILE_WAITING)
    }

    /// Stop every live session on `user`'s lease, subagents included, and clear their queues
    /// (ADI-MONO-181 P2.6) — through the same runner
    /// stop [`Self::stop_run`] uses, but without that function's "the agent still exists" gate: a
    /// session on a deleted agent's lease is exactly the one nobody else would ever stop. Also
    /// voids every one of those sessions' `lease_cap` (step 2) — a no-op today since nothing
    /// mints one yet (phase 3's `ADI_LEASE`, P3.1), written now so revoke does not change shape
    /// again once it does.
    ///
    /// Runs whether or not `user` holds a live lease right now: a restarted `adi-app` has lost
    /// its table, but a turn started before the restart may still be running with the old values
    /// in its environment, and that is exactly what this stops. A session that isn't alive —
    /// parked waiting on unlock, or already finished — is left alone, queue and all (§10.1: "a
    /// parked session stays parked").
    ///
    /// Returns the run ids actually stopped, for `adi.secrets.lease.revoked`'s own payload.
    pub fn stop_runs_for_lease_user(&self, user: &str) -> Vec<String> {
        let store = self.sessions();
        let _ = store.void_lease_cap_for_user(user);
        let mut stopped = Vec::new();
        for (agent, run_id) in store.with_lease_user(user) {
            let Some(record) = store.get(&agent, &run_id) else {
                continue;
            };
            if !Self::session_is_alive(&store, &record) {
                continue;
            }
            let Some(runner) = runner_of(&record) else {
                continue;
            };
            let session = store.session(&agent, &run_id);
            let was_running = runner
                .stop(&session, STOP_GRACE)
                .map(|result| result.was_running)
                .unwrap_or(false);
            if !was_running {
                continue;
            }
            let _ = store.clear_queue(&agent, &run_id);
            let _ = self.with_event(|| {
                Ok((
                    (),
                    Some(AgentRunStopped {
                        agent: agent.clone(),
                        run_id: Some(run_id.clone()),
                    }),
                ))
            });
            stopped.push(run_id);
        }
        stopped
    }

    /// Delete one run of an agent outright — for an answerable backend, a whole conversation: its
    /// transcript, its log, its queue, all of it. A live run is stopped first, so nothing is left
    /// writing into a slot that no longer exists. Returns whether there was a run there to delete;
    /// deleting one that is already gone is not an error, so a repeated click settles quietly.
    ///
    /// This is not [`Self::stop_run`]: stopping ends a run but leaves it in the history to read,
    /// while this removes it from the history entirely.
    ///
    /// # Errors
    /// Returns name validation errors, [`Error::Unsupported`] for a backend that keeps no run
    /// history, or lifecycle errors from stopping a live run.
    pub fn delete_run(&self, name: &str, run_id: &str) -> Result<bool> {
        validate_name(name)?;
        // The runner comes from the run's own record, not this agent's backend — see `stop_run`.
        if self.get(name)?.is_none() {
            return Ok(false);
        }
        let store = self.sessions();
        if store.get(name, run_id).is_none() {
            return Ok(false);
        }
        // Stop it first. The store cannot signal anything — that is the runner's half — so a child
        // still running here would outlive its own log and write into a slot nothing is reading.
        if let Some(runner) = store.get(name, run_id).as_ref().and_then(runner_of) {
            runner.stop(&store.session(name, run_id), STOP_GRACE)?;
        }
        // The delete and the event it announces are made atomic here (ADI-MONO-149).
        let deleted = self.with_event(|| {
            let deleted = store.delete(name, run_id)?;
            let event = deleted.then(|| AgentRunDeleted {
                agent: name.to_string(),
                run_id: run_id.to_string(),
            });
            Ok((deleted, event))
        })?;
        if deleted {
            let _ =
                awaits::Awaits::with_config(self.config.clone()).forget_conversation(name, run_id);
        }
        Ok(deleted)
    }

    /// Hide one run from the chat rail, or bring it back (`hidden: false`). Returns whether there was
    /// a run there to flag; flagging one that is already gone is not an error.
    ///
    /// This is not [`Self::delete_run`]: nothing is removed and nothing is stopped. The flag rides in
    /// the run's metadata, so a hidden session stays out of the rail across reloads — and is still
    /// listed by [`Self::runs`], for the views that want the whole history.
    ///
    /// # Errors
    /// Returns name validation errors, or [`Error::Unsupported`] for a backend that keeps no run
    /// history (a pty session is not a run, so there is nothing to mark).
    pub fn set_run_hidden(&self, name: &str, run_id: &str, hidden: bool) -> Result<bool> {
        validate_name(name)?;
        if self.get(name)?.is_none() {
            return Ok(false);
        }
        self.sessions().set_hidden(name, run_id, hidden)
    }

    /// Star one conversation, or unstar it (`starred: false`). Returns whether there was a run there
    /// to flag; flagging one that is already gone is not an error.
    ///
    /// Starring is [`Self::set_run_hidden`]'s opposite number and takes the same shape, but it is not
    /// only a listing preference: a starred session is exempt from the per-agent cap
    /// ([`SessionStore::prune_old`](store::SessionStore::prune_old)), so this is how a conversation
    /// is kept past the fifty that would otherwise age it out.
    ///
    /// # Errors
    /// Returns name validation errors.
    pub fn set_run_starred(&self, name: &str, run_id: &str, starred: bool) -> Result<bool> {
        validate_name(name)?;
        if self.get(name)?.is_none() {
            return Ok(false);
        }
        self.sessions().set_starred(name, run_id, starred)
    }

    /// Give a conversation a name of its own, or (`title: None`) clear it back to the title its
    /// opening message derives. Returns whether there was a run there to rename; renaming one that
    /// is already gone is not an error.
    ///
    /// Unlike [`Self::set_run_hidden`] and [`Self::set_run_starred`] this never touches `message` —
    /// see [`store::SessionRecord::title`] for why the two must stay independent.
    ///
    /// # Errors
    /// Returns name validation errors.
    pub fn set_run_title(&self, name: &str, run_id: &str, title: Option<&str>) -> Result<bool> {
        validate_name(name)?;
        if self.get(name)?.is_none() {
            return Ok(false);
        }
        self.sessions().set_title(name, run_id, title)
    }

    /// Set (or with `None`/blank, clear) the agent's own name for a conversation without touching
    /// any user-set [`store::SessionRecord::title`].
    ///
    /// Returns whether there was a session there to update. Unlike [`Self::set_run_title`], this
    /// works even if the agent's manifest was deleted after the session was opened, as long as the
    /// session row still exists.
    ///
    /// # Errors
    /// Returns name validation or store errors.
    pub fn set_run_agent_title(
        &self,
        name: &str,
        run_id: &str,
        title: Option<&str>,
    ) -> Result<bool> {
        validate_name(name)?;
        self.sessions().set_agent_title(name, run_id, title)
    }

    /// Look up one stored session record by agent name and session id.
    ///
    /// # Errors
    /// Returns name validation errors.
    pub fn session_record(&self, name: &str, run_id: &str) -> Result<Option<store::SessionRecord>> {
        validate_name(name)?;
        Ok(self.sessions().get(name, run_id))
    }

    /// Brief title and latest activity for a conversation watched by an [`awaits::Await`].
    ///
    /// Read-only (never advances queues or settles turns) and memoized on the target log's
    /// size/mtime, so polling an open chat's await bar stays cheap.
    #[must_use]
    pub fn await_target_info(&self, name: &str, run_id: &str) -> Option<AwaitTargetInfo> {
        validate_name(name).ok()?;
        let sessions = self.sessions();
        let record = sessions.get(name, run_id)?;

        let title = record
            .title
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .or_else(|| {
                record
                    .agent_title
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(ToOwned::to_owned)
            })
            .or_else(|| compact_title_from_message(&record.message));

        let last_action = if self.pending_question(name, run_id).is_some() {
            Some("Waiting for answer".to_string())
        } else {
            let runner = runner_of(&record);
            let session = sessions.session(name, run_id);
            let running = Self::still_launching(&record)
                || runner.as_ref().is_some_and(|r| r.is_alive(&session));
            if running {
                let mut steps = runner
                    .as_ref()
                    .map(|r| live_content(&self.config, r.as_ref(), &session, true).steps)
                    .unwrap_or_default();
                let events = sessions.live_events(name, run_id);
                if !events.is_empty() {
                    steps = store::splice_events(steps, events);
                }
                last_action_from_steps(&steps, true).or_else(|| Some("Starting".to_string()))
            } else if let Some(outcome) = record.outcome.as_ref() {
                Some(if outcome.is_error {
                    "Failed".to_string()
                } else {
                    "Finished".to_string()
                })
            } else {
                sessions
                    .last_turn(name, run_id)
                    .and_then(|turn| last_action_from_steps(&turn.steps, false))
                    .or_else(|| Some("Idle".to_string()))
            }
        };

        Some(AwaitTargetInfo { title, last_action })
    }

    /// Stops a run, returning whether one was found.
    ///
    /// # Errors
    /// Returns name validation or backend lifecycle errors.
    pub fn stop(&self, name: &str) -> Result<bool> {
        validate_name(name)?;
        if self.get(name)?.is_none() {
            return Ok(false);
        }
        // Every live session of the agent, not only the ones a run list would show: a terminal
        // keeps no history, and stopping "the agent" has always meant closing its pane too. Each
        // session is stopped by whatever started it — an agent can have a simulated run and a real
        // one open at once, and one runner cannot close the other's.
        let store = self.sessions();
        let mut stopped = false;
        for record in store.list(name) {
            let Some(runner) = runner_of(&record) else {
                continue;
            };
            if runner
                .stop(&store.session(name, &record.id), STOP_GRACE)?
                .was_running
            {
                store.clear_queue(name, &record.id)?;
                stopped = true;
            }
        }
        if stopped {
            // As in `stop_run`: a fact about processes, nothing to bundle this with.
            let _ = self.with_event(|| {
                Ok((
                    (),
                    Some(AgentRunStopped {
                        agent: name.to_string(),
                        run_id: None,
                    }),
                ))
            });
        }
        Ok(stopped)
    }

    /// # Errors
    /// Returns name validation or store errors.
    pub fn delete(&self, name: &str) -> Result<bool> {
        validate_name(name)?;
        let removed = self.config.module(AGENTS_MODULE).remove_manifest(name)?;
        if removed {
            let _ = awaits::Awaits::with_config(self.config.clone()).forget_agent(name);
            // And nothing left to answer. Its transcripts outlive the definition on purpose, so a
            // *settled* question stays where the conversation that explains it is — but a pending
            // one is a thing to do, and there is no longer anything that could read the answer.
            let _ = self.sessions().forget_questions(name);
            // Same rule, same reason: an open goal is a standing instruction to keep asking a
            // conversation something, and there is nothing left to ask. Closed ones stay as
            // history, beside the transcript that shows how they were met.
            let _ = self.sessions().forget_goals(name);
            // The definition this announces is removed above, as a TOML file — there is no
            // sessions.db row to make this atomic with (`forget_questions`/`forget_goals` are
            // unconditional best-effort cleanup, not what this event is about).
            let _ = self.with_event(|| {
                Ok((
                    (),
                    Some(AgentDeleted {
                        agent: name.to_string(),
                    }),
                ))
            });
        }
        Ok(removed)
    }

    // A run of the agent with a person in the model's seat. Everything here goes through the paths
    // a real run goes through — the same spec, the same composer, the same tool table, the same
    // store, the same event log. Where one of these looks like it is doing something itself, read
    // the comment: it is delegating, and the delegation is the point. A simulator that grew its own
    // copy of any of this would be showing somebody a run that never happens.

    /// Open a run of `name` with a person in the model's seat.
    ///
    /// Always a fresh run. Continuing an existing transcript is out of scope on purpose: a
    /// simulated turn in the middle of a real conversation would be indistinguishable from the
    /// model's own afterwards, and the transcript is the record everything else reads.
    ///
    /// The [run cap](RunLimits) is not weighed. It bounds engines the platform is running, and this
    /// starts nothing — the "engine" is a browser, and refusing to let somebody *read a prompt*
    /// because four agents are busy would be the cap answering a question nobody asked it.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] for an unknown agent, or store errors.
    pub fn simulate(&self, name: &str, message: &str) -> Result<Launch> {
        validate_name(name)?;
        let agent = self
            .get(name)?
            .ok_or_else(|| Error::NotFound(name.to_string()))?;
        let runner = HumanRunner::new();
        let mut spec = self.launch_spec(&agent, None)?;
        let store = self.sessions();
        let by_hand = LaunchOptions {
            launched_by: Some(launcher::HUMAN),
            ..LaunchOptions::default()
        };
        let record = Self::file_launch(
            &store,
            &agent,
            Some(runner.kind()),
            &spec.cwd,
            message,
            &by_hand,
            None,
        )?;
        pin_tool_help(&store, &agent.name, &record.id, &mut spec);
        name_conversation(&mut spec, &record.id);
        store
            .append_turn(&agent.name, &record.id, user_turn(message))
            .inspect_err(|error| {
                self.note_launch_failure(&store, &agent.name, &record.id, error);
            })?;
        self.send_or_note_failure(&runner, &spec, &store, &agent.name, &record.id, message)?;

        let launch = launch_of(&agent, &runner, &store.session(&agent.name, &record.id));
        let event = AgentRunStarted::of(name, message, &launch);
        // Pruning rides in the same outbox transaction as the event, exactly as `launch_run` does
        // — see that call site's comment (ADI-MONO-149).
        self.with_event(|| {
            store.prune_old(&agent.name, |record| Self::session_is_alive(&store, record));
            Ok(((), Some(event)))
        })?;
        Ok(launch)
    }
    /// The system prompt a simulated run was composed with — the string the model would receive.
    ///
    /// Read out of what the run froze at its first turn rather than composed again here, for two
    /// reasons: composing means assembling a spec, which is a write path (it syncs the agent's
    /// `.bin`), and this is polled by a page; and the frozen copy is the *true* one — what this run
    /// opened with, not what an identical launch would open with now.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] when there is no such run, or [`Error::Unsupported`] when it is
    /// not a simulated one.
    pub fn simulated_prompt(&self, name: &str, run_id: &str) -> Result<String> {
        validate_name(name)?;
        let store = self.sessions();
        self.require_simulated(&store, name, run_id)?;
        Ok(HumanRunner::prompt_of(&store.session(name, run_id)).unwrap_or_default())
    }

    /// The tools a simulated run of an agent with these code tools may call, exactly as they are
    /// declared to a model.
    ///
    /// Straight off the table [`adi_loop`](crate::backends::harness::adi_loop) builds its provider
    /// payloads from, so a tool added there appears here without anybody remembering to.
    #[must_use]
    pub fn simulated_tools(code: CodeTools) -> Vec<ToolDeclaration> {
        backends::harness::tools::declarations(code)
    }

    /// Close the open turn: run every call in it, in order, and append what each returned.
    ///
    /// The blocks are what the person emitted this turn — prose and calls, in the order written.
    /// Calls really run, in the agent's own directory, through its own shell, against its own
    /// secrets, because they go through the same [`execute`](crate::backends::harness::tools) the
    /// adi loop calls. A failed call comes back as the text the model would have read, not as an
    /// error of this request: that is the tool's *answer*.
    ///
    /// The turn ends one of two ways, and it is the blocks that decide, not the caller. With a call
    /// in it the run stays open and the person is asked again as the model (`tool_use`); with none,
    /// the last thing said is the answer, the run yields, and the seat is empty until somebody
    /// speaks as themselves (`end_turn`).
    ///
    /// # Errors
    /// Returns [`Error::NotFound`] for an unknown agent or run, [`Error::Unsupported`] for a run
    /// that is not simulated, and store or log write errors.
    pub fn simulate_turn(&self, name: &str, run_id: &str, blocks: &[SimBlock]) -> Result<SimTurn> {
        validate_name(name)?;
        let agent = self
            .get(name)?
            .ok_or_else(|| Error::NotFound(name.to_string()))?;
        let store = self.sessions();
        let record = self.require_simulated(&store, name, run_id)?;
        let session = store.session(name, run_id);

        // Appended to, never truncated: the turn's log slot was opened by `send`, and the person
        // may close the turn over several requests as they stack blocks. A `Write::create` here
        // would drop everything said earlier in the same turn.
        let mut log = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(session.log_path())?;

        let cwd = session_dir(&self.config, &record);
        let agent_dir = store.agent_dir(name);
        let allow_escalations = agent.manifest.escalations_enabled()
            || adi_escalations::Escalations::with_config(self.config.clone())
                .store()
                .is_active_handler(name, run_id)
                .unwrap_or(false);
        let ctx = backends::harness::tools::Ctx::for_conversation(
            name,
            agent.manifest.unattended,
            agent.manifest.code_tools(),
            feedback::resolve(&self.config, agent.manifest.adi_reports),
            allow_escalations,
            backends::mcp_hub::Hub::new(self.code_only_servers(&agent), &cwd),
            &cwd,
            run_id,
            &agent_dir,
            store.clone(),
        );

        let mut results = Vec::new();
        let mut answer = String::new();
        for (i, block) in blocks.iter().enumerate() {
            match block {
                SimBlock::Text(text) => {
                    turn_events::message(&mut log, text);
                    answer = text.clone();
                }
                SimBlock::Call { name: tool, input } => {
                    // The provider supplies a call id; a person does not, so one is synthesized
                    // from its place in the turn, exactly as the loop does for the providers that
                    // identify a call only by position.
                    let id = format!("call-{}", i + 1);
                    turn_events::tool_started(&mut log, &id, tool, input);
                    let (output, ok) = match backends::harness::tools::execute(tool, input, &ctx) {
                        Ok(out) => (out, true),
                        Err(err) => (err, false),
                    };
                    turn_events::tool_finished(&mut log, &id, tool, &output, ok);
                    results.push(SimResult {
                        name: tool.clone(),
                        output,
                        ok,
                    });
                }
            }
        }

        let called = blocks.iter().any(|b| matches!(b, SimBlock::Call { .. }));
        if called {
            return Ok(SimTurn {
                stop_reason: STOP_TOOL_USE.to_string(),
                results,
            });
        }

        turn_events::answer(&mut log, &answer);
        turn_events::metrics(
            &mut log,
            &TurnMetrics {
                num_turns: Some(1),
                terminal_reason: Some("simulated".to_string()),
                ..TurnMetrics::default()
            },
        );
        drop(log);
        let runner = HumanRunner::new();
        runner.stop(&session, Duration::ZERO)?;
        Ok(SimTurn {
            stop_reason: STOP_END_TURN.to_string(),
            results,
        })
    }

    /// Answer a simulated run as yourself, once it has yielded.
    ///
    /// Delegates to [`reply`](Self::reply) rather than reimplementing it, so a simulated
    /// conversation queues, settles a pending question, and starts its next turn by the same code
    /// every other conversation does.
    ///
    /// # Errors
    /// Returns [`Error::NotFound`], [`Error::Unsupported`] for a run that is not simulated, or
    /// launch errors.
    pub fn simulate_user(&self, name: &str, run_id: &str, text: &str) -> Result<Sent> {
        validate_name(name)?;
        self.require_simulated(&self.sessions(), name, run_id)?;
        self.reply(name, run_id, text)
    }

    /// This run's record, if it is one a person is driving.
    ///
    /// Every simulator verb starts here. A real run reaching these would be a person writing turns
    /// into a transcript the model is also writing into — two hands on the same conversation, and
    /// nothing downstream could tell which wrote what.
    fn require_simulated(
        &self,
        store: &SessionStore,
        name: &str,
        run_id: &str,
    ) -> Result<SessionRecord> {
        let record = store
            .get(name, run_id)
            .ok_or_else(|| Error::NotFound(format!("{name}: no run {run_id}")))?;
        if record.runner.as_ref().map(runner::RunnerKind::as_str) != Some(runner::human::KIND) {
            return Err(Error::Unsupported(format!(
                "{name}: run {run_id} is not a simulation — only a run started by `simulate` has a \
                 seat for a person"
            )));
        }
        Ok(record)
    }
}

/// The stop reason of a turn that called something: the results append and the loop runs again.
/// Anthropic's spelling, which is the one the runner reads; `OpenAI` calls it `tool_calls`.
pub const STOP_TOOL_USE: &str = "tool_use";
/// The stop reason of a turn that only spoke: the run yields to a person. `OpenAI` calls it `stop`.
pub const STOP_END_TURN: &str = "end_turn";

/// One thing a person emitted into a simulated turn.
///
/// Two kinds, because a model emits two kinds. A result is not one of them — it is what comes back
/// after the turn is closed, and it is never something the seat produces.
#[derive(Debug, Clone, PartialEq)]
pub enum SimBlock {
    /// Prose. The last one in a turn with no calls is the turn's answer.
    Text(String),
    /// A call to one of the agent's tools, with its arguments as the tool's schema declares them.
    Call {
        name: String,
        input: serde_json::Value,
    },
}

#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct SimResult {
    pub name: String,
    /// What the model would read next — the tool's output, or its refusal. Both are answers.
    pub output: String,
    /// Whether the tool succeeded. `false` is a result the model is expected to act on, not an
    /// error of the request that ran it.
    pub ok: bool,
}

/// How a simulated turn ended, and what its calls returned.
#[derive(Debug, Clone, PartialEq, serde::Serialize)]
pub struct SimTurn {
    /// [`STOP_TOOL_USE`] or [`STOP_END_TURN`] — decided by the blocks, never by the caller.
    pub stop_reason: String,
    /// One entry per call, in the order they ran.
    pub results: Vec<SimResult>,
}

/// Settle what `spec`'s prompt says about its tools: the section this conversation opened with, or
/// — the first time — the one just rendered, kept for every turn after it.
///
/// See [`RunSpec::tool_help`] for why the alternative is expensive. The re-read after writing is
/// not belt-and-braces: the write is gated on `IS NULL`, so a caller that loses the race must go
/// on with the section that actually landed rather than its own.
fn pin_tool_help(store: &SessionStore, agent: &str, id: &str, spec: &mut RunSpec) {
    if let Some(frozen) = store.tool_help(agent, id) {
        spec.tool_help = Some(frozen);
        return;
    }
    let Some(block) = tool_help::block(&spec.tools) else {
        return;
    };
    let _ = store.freeze_tool_help(agent, id, &block);
    spec.tool_help = store.tool_help(agent, id).or(Some(block));
}

/// `spec`'s prompt with this conversation's frozen owner instructions behind it, when it opened
/// under a fleet node that carries any (see [`SessionStore::owner_instructions`]).
///
/// Unlike [`pin_tool_help`] there is nothing to derive here — the text was decided once, at
/// launch, by [`freeze_owner_instructions`] below, and this only ever reads it back. Appended
/// after the agent's own prompt, the same rule [`crate::runner::prompt::compose`] appends every
/// other section by: what the agent was told to be survives, with the addition after it.
fn pin_owner_instructions(store: &SessionStore, agent: &str, id: &str, spec: &mut RunSpec) {
    let Some(instructions) = store.owner_instructions(agent, id) else {
        return;
    };
    spec.system_prompt = Some(match spec.system_prompt.take() {
        Some(prompt) => format!("{prompt}\n\n{instructions}"),
        None => instructions,
    });
}

/// Freeze `instructions` as this conversation's owner instructions, when the launch carried any —
/// see [`LaunchOptions::owner_instructions`]. A no-op for the ordinary launch, which is nearly
/// every one.
fn freeze_owner_instructions(
    store: &SessionStore,
    agent: &str,
    id: &str,
    instructions: Option<&str>,
) {
    let Some(instructions) = instructions.map(str::trim).filter(|s| !s.is_empty()) else {
        return;
    };
    let _ = store.freeze_owner_instructions(agent, id, instructions);
}

/// Tell the run which conversation it is, by exporting [`CONV_ENV`].
///
/// Applied after the record is minted, alongside [`pin_tool_help`], because until then there is no
/// id to export: a spec is assembled before `store.create` chooses one.
///
/// The agent's own `[env]` still wins — it is applied inside [`Agents::spec_in`] and this pushes
/// after it — which is the same precedence every other platform var has. Nobody sensible overrides
/// this one; the rule is uniform rather than special-cased.
fn name_conversation(spec: &mut RunSpec, conv: &str) {
    spec.env.push((CONV_ENV.to_string(), conv.to_string()));
}

/// Whether this runner keeps a thread a reply can continue — a live pane is typed into, not replied
/// to, however resumable its session is. The same rule [`capabilities`] reports as `answerable`.
fn answerable(runner: &dyn Runner) -> bool {
    runner.resumes() && runner.as_terminal().is_none()
}

/// The message as *this engine* has to receive it.
///
/// A message with nothing attached is the words, unchanged — which is every message ever sent
/// before attachments existed, and the overwhelming majority since. What is appended otherwise
/// depends on what was attached and on how this engine takes it:
///
/// - **A file that is not an image** — a PDF, a CSV, a log — never goes into any request body here,
///   whatever the engine. It was uploaded so that it would *be on this machine*, and the message
///   says where, for the agent to open with its own tools. That is the point of attaching one.
/// - **An image, to a path-delivery engine** — named the same way, because that engine is handed
///   its message on a command line where a picture has no representation.
/// - **An image, to an inline engine** — the bytes are already in the request body and the model
///   can see them, but the path is still named: a screenshot is sometimes the thing to *work on*
///   (crop it, run it through a tool) rather than the thing to look at, and an agent that can only
///   see it has no way to reach it.
///
/// The inline engine here — the adi loop — never reads what this returns, because it is handed a
/// conversation rather than a message and rebuilds its own from the store. It applies the same
/// rules through [`with_attachment_paths`], which is why that is a function and not this body.
///
/// # Why the transcript does not get this
///
/// What is recorded is the message a person wrote plus what they attached — see
/// [`begin_turn`](SessionStore::begin_turn), which has committed the turn *before* this is called.
/// The paths are an instruction to one engine about how to reach them, not part of what was said:
/// put them in the
/// transcript and every reader would show a wall of `/Users/…/attachments/…` under a screenshot it
/// is already displaying, and a later turn replayed to a *different* engine would carry directions
/// that mean nothing to it.
fn for_engine(
    runner: &dyn Runner,
    store: &SessionStore,
    markers: &[Marker],
    text: &str,
    attached: &[store::Attachment],
) -> String {
    let text = with_attachment_paths(store, text, attached, runner.image_delivery());
    marked(markers, &text)
}

/// `text` with its markers in front, or `text` unchanged when nothing stamped it.
///
/// The one place a stored marker becomes words, for engines that are *handed* their message; the
/// adi loop rebuilds its own from the store and calls this itself (`words_of` there), exactly as it
/// rebuilds the pre-run block.
///
/// Legacy turns without marker data retain their original text. Explicit markers are authoritative:
/// stamping also escapes marker-shaped body text, which must not impersonate the sender.
pub(crate) fn marked(markers: &[Marker], text: &str) -> String {
    if markers.is_empty() {
        return text.to_string();
    }
    marker::stamp(markers, text)
}

/// Everything one turn is being asked, as *this engine* has to receive it.
///
/// One message is [`for_engine`] and nothing more — byte for byte what it was before a turn could
/// carry several, which is every turn of every conversation nobody typed ahead in. More than one is
/// each message rendered the same way and then framed as a batch ([`marker::batch`]), so the engine
/// can tell where one stops and whose each one is.
///
/// The adi loop never reads this — it replays the transcript, where the same messages sit as turns
/// in a row — and frames them with the same function (`merged` there), so a batch reads the same
/// whichever engine is answering.
fn for_engine_batch(
    runner: &dyn Runner,
    store: &SessionStore,
    messages: &[store::QueuedMessage],
) -> String {
    if let [only] = messages {
        return for_engine(runner, store, &only.markers, &only.text, &only.images);
    }
    let parts: Vec<String> = messages
        .iter()
        .map(|message| {
            let text = with_attachment_paths(
                store,
                &message.text,
                &message.images,
                runner.image_delivery(),
            );
            marker::part(&message.markers, &text)
        })
        .collect();
    marker::batch(&parts)
}

/// What was said in a turn, for the event that announces it: the words alone, a blank line between
/// messages when the turn was handed more than one.
///
/// Not the engine-facing copy. A trigger matching on a run's opening message, or a listing showing
/// what a run was asked, wants what people typed — not the frame a batch travels in.
fn said_in(messages: &[store::QueuedMessage]) -> String {
    messages
        .iter()
        .map(|message| message.text.trim())
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n")
}

/// The words with everything attached to them named by path, as one `delivery` needs it.
///
/// Its own function because the two engines that need it are reached differently. A path-delivery
/// engine is *handed* its message, and [`for_engine`] prepares it on the way out. The adi loop is
/// handed an agent and a conversation instead and rebuilds its messages from the store — so it
/// calls this itself while seeding, exactly as it rebuilds the pre-run block (`words_of` there).
/// One renderer, so a PDF is described in the same words whichever engine is answering.
pub(crate) fn with_attachment_paths(
    store: &SessionStore,
    text: &str,
    attached: &[store::Attachment],
    delivery: ImageDelivery,
) -> String {
    if attached.is_empty() {
        return text.to_string();
    }
    let (images, files): (Vec<_>, Vec<_>) = attached
        .iter()
        .partition(|a| store::is_image(&a.media_type));
    let mut out = text.trim().to_string();
    match delivery {
        ImageDelivery::Path => paths_of(&mut out, store, IMAGE_PREAMBLE, &images),
        ImageDelivery::Inline => paths_of(&mut out, store, IMAGE_SAVED_PREAMBLE, &images),
        // An engine that cannot be shown a picture is not told where one is either — it has no
        // tool to open it with. A send never gets here (`takes_images` refuses it first); this is
        // the arm that keeps that true rather than accidentally readable.
        ImageDelivery::None => {}
    }
    // A file, unlike a picture, is never in anybody's request body — so every engine that can open
    // one is told where it is, inline or not.
    if delivery != ImageDelivery::None {
        paths_of(&mut out, store, FILE_PREAMBLE, &files);
    }
    out
}

/// Append one block — a preamble, then a line per attachment naming where its bytes are. Nothing at
/// all when there is nothing of that kind, so a message with only a PDF grows only the PDF's block.
fn paths_of(
    out: &mut String,
    store: &SessionStore,
    preamble: &str,
    attached: &[&store::Attachment],
) {
    if attached.is_empty() {
        return;
    }
    if !out.is_empty() {
        out.push_str("\n\n");
    }
    out.push_str(preamble);
    for item in attached {
        // The original name in brackets after the path: the path is what the tool call needs, the
        // name is what makes the model's reply readable ("in screenshot.png the button is…").
        // Writing into a `String` cannot fail, so the result is dropped rather than unwrapped.
        let _ = write!(
            out,
            "\n- {} ({})",
            store.attachment_path(item).display(),
            item.name,
        );
    }
}

/// The opening message with what was pre-run behind it — or the message unchanged, which is every
/// launch that pre-ran nothing.
///
/// Behind rather than in front: the task is what the run is *for*, and a model that meets six
/// thousand tokens of command output before it is told what to do reads the output without a
/// question in mind. The block says plainly that it is already-executed tool output, so its place
/// is where a tool result belongs — after the ask.
fn with_prelude(message: &str, ran: &[prelude::Ran], dropped: usize) -> String {
    match prelude::block(ran, dropped) {
        Some(block) => format!("{}\n\n{block}", message.trim_end()),
        None => message.to_string(),
    }
}

/// What a path-delivery engine is told about the files above its list.
///
/// Phrased as an instruction rather than a note, because a coding agent that merely *notices* a path
/// tends to reason about the filename instead of opening it. It says images, and it says read,
/// because both of those are what make the model reach for the tool that decodes pictures.
const IMAGE_PREAMBLE: &str = "Images are attached to this message. Read each of these files with your file-reading tool \
     before answering — they are part of what is being asked, not a reference:";

/// What an **inline** engine is told about the pictures it can already see.
///
/// Not an instruction to open anything — the bytes are in the same message, and telling a model to
/// go and read what it is already looking at spends a tool call on nothing. It is an address, for
/// the turns where the picture is the material rather than the question ("crop this", "run it
/// through the resizer"), and the file is the only form of it a tool can take.
const IMAGE_SAVED_PREAMBLE: &str =
    "The images above are also saved on this machine, if you need the files themselves:";

/// What every engine is told about a file that is not an image.
///
/// Phrased as an instruction, and for the same reason [`IMAGE_PREAMBLE`] is: an agent that merely
/// *notices* a path tends to reason about the filename instead of opening it. No provider here
/// takes a PDF in a request body, so this is the only way the contents ever reach the model — and
/// the file being on disk, on this machine, is what the person attaching it was asking for.
const FILE_PREAMBLE: &str = "Files are attached to this message and saved on this machine. Open each one with your own \
     tools before answering — they are part of what is being asked:";

/// The refusal a message with images meets when the engine cannot carry one.
///
/// Named rather than written twice, because the two places that raise it — a reply and a launch —
/// are the same refusal, and a person who reads it in one place should not meet different words for
/// it in the other.
fn images_unsupported() -> Error {
    Error::Unsupported(
        "this engine takes text only — a message with an image or a file attached needs an agent \
         that can be shown one, such as harness:adi"
            .to_string(),
    )
}

/// Where a turn of this session runs: the directory it was opened in, re-entered by every later
/// turn so a thread stays in one place for its whole life.
///
/// A record with no directory — one whose sidecar was lost, or a session from before the field
/// existed — falls back to the store root, which is where every run started back then. Not a fresh
/// resolve: that would now hand a project-scoped agent its project directory and strand the threads
/// it already has.
fn session_dir(config: &Config, record: &SessionRecord) -> PathBuf {
    if record.cwd.as_os_str().is_empty() {
        config.root().to_path_buf()
    } else {
        record.cwd.clone()
    }
}

/// The outcome [`Agents::note_finished`] writes for a run whose grace to get a pid into its state
/// slot ran out with nothing ever having started (ADI-MONO-218) — no log to read, because nothing
/// ever wrote one, so this is built directly rather than through
/// [`RunOutcome::of`](store::RunOutcome::of)'s empty-answer, no-metrics path, which is exactly the
/// shape that used to be misread as a normal, uneventful ending.
fn launch_lost_outcome(started_at: u64) -> store::RunOutcome {
    let mut outcome = store::RunOutcome::of(None, "", started_at, store::now_ms());
    outcome.terminal_reason = Some(LAUNCH_LOST.to_string());
    outcome.is_error = true;
    outcome
}

/// This session's events, folded into one turn's content: its timeline in order, its answer, and
/// whatever telemetry the engine closed with.
///
/// Read from the top (`None` cursor) rather than incrementally, because what a reader wants is the
/// whole turn rather than what changed since it last asked. Memoized on the log, so an open chat
/// polling twice a second does not re-parse a finished turn on every tick.
///
/// `running` only keys the memo — a runner reads a live log differently from a finished one, and
/// the two answers must not be served for each other.
///
/// Only the engine's own steps: the platform events held for this turn live in the database, are
/// folded in by the transaction that settles it, and are added to a still-running view by
/// [`with_live_events`].
fn live_content(
    config: &adi_config::Config,
    runner: &dyn Runner,
    session: &SessionRef<'_>,
    running: bool,
) -> TurnContent {
    let content = memo::folded_events(session.log_path(), !running, || {
        diagnostics::capture(config, session);
        let Ok(batch) = runner.events(session, None) else {
            return TurnContent::default();
        };
        let mut content = TurnContent::default();
        for event in batch.events {
            match event {
                RunEvent::Step(step) => content.steps.push(step),
                RunEvent::Answer { text } => content.text = text,
                RunEvent::Metrics(metrics) => content.metrics = Some(metrics),
                // The turn ending is not part of what it said; liveness is asked of the runner.
                RunEvent::Finished { .. } => {}
            }
        }
        content
    });
    (*content).clone()
}

/// `live`, with the platform events held for it spliced in — paid only while the turn is still
/// running. Once it is not, [`settle`] has already folded them into the recorded answer, and the
/// view no longer shows `live` at all.
fn with_live_events(
    store: &SessionStore,
    agent: &str,
    id: &str,
    mut live: TurnContent,
    running: bool,
) -> TurnContent {
    if running {
        let events = store.live_events(agent, id);
        if !events.is_empty() {
            live.steps = store::splice_events(live.steps, events);
        }
    }
    live
}

/// Commit `content` as this session's answer, if the last thing said was a question.
///
/// The lazy clock the whole conversation machinery runs on: there is no reaper, so a finished turn
/// is folded into the transcript by the next read of it. A no-op when the last turn is already an
/// answer, which is what makes it safe to call before every read and every send.
///
/// The answer is dated **when the engine finished it**, not when this ran. Those are the same
/// moment only when somebody happened to be watching; an agent that answered overnight settles the
/// first time its chat is opened, and stamping that instant would have opening a conversation
/// backdate to nothing and re-date it to now — moving it to the top of every listing sorted by when
/// it last spoke, for no other reason than that it was read.
fn settle(store: &SessionStore, agent: &str, id: &str, content: &TurnContent) {
    // The last turn, not the transcript: this asks one question of it — "was the last thing said a
    // question?" — and it is called before every read, including the once-a-second one behind an
    // open chat. Loading every turn to look at the final one cost ~180ms per read on a 3.4 MB
    // conversation, which was the whole cost of watching one.
    let Some(question) = store
        .last_turn(agent, id)
        .filter(|turn| turn.role == store::ROLE_USER)
    else {
        return;
    };
    let mut turn = assistant_turn(content);
    if let Some(finished) = finished_at(&store.log_path(agent, id)) {
        // Never before the question it answers, and never ahead of the clock reading it: a log
        // stamped by a machine whose time has since moved must not pin a chat to the top for ever.
        let now = turn.at;
        turn.at = finished.max(question.at).min(now);
    }
    let _ = store.answer(agent, id, turn);
}

/// When the engine last wrote to a session's log, as unix millis — how a turn that nobody watched
/// end says when it ended.
///
/// The log is the engine's own output, recreated for each turn and appended to until it stops, so
/// its mtime is the last moment this turn produced anything. `None` when there is no log or the
/// platform reports no mtime, which reads as "no better answer than now".
pub(crate) fn finished_at(log: &std::path::Path) -> Option<u64> {
    let modified = std::fs::metadata(log)
        .and_then(|meta| meta.modified())
        .ok()?;
    let since = modified.duration_since(std::time::UNIX_EPOCH).ok()?;
    u64::try_from(since.as_millis()).ok()
}

/// The launch handle a caller gets back: the pane a terminal opened, or the child a headless runner
/// started.
///
/// `command` is the engine rather than the argv it built. The exact command line is the runner's
/// business now and no longer crosses this boundary — which is the point of the split, and costs a
/// caller only a hint it printed for a human.
fn launch_of(agent: &StoredAgent, runner: &dyn Runner, session: &SessionRef<'_>) -> Launch {
    let command = agent.manifest.runtime().to_string();
    if runner.as_terminal().is_some() {
        return Launch::Pty {
            command,
            session: state_str(session, "session")
                .unwrap_or_else(|| run::session_name(&agent.name)),
        };
    }
    Launch::Process {
        command,
        // A runner whose engine lives elsewhere records no pid, and there is no local process to
        // name: `0` says exactly that, and the run is still addressed by its id.
        pid: state_str(session, "pid")
            .and_then(|pid| pid.parse().ok())
            .unwrap_or(0),
        log: session.log_path().to_path_buf(),
        run_id: session.id().to_string(),
    }
}

/// One conventional field of a runner's state slot, as a string.
///
/// The slot is the runner's own space and this is the one place anything above reads it — for the
/// two handles a launch has always reported: the pane a terminal opened and the pid a local child
/// got. A slot with neither reads as absent rather than as an error.
fn state_str(session: &SessionRef<'_>, key: &str) -> Option<String> {
    let value = session.state()?;
    let field = value.get(key)?;
    field
        .as_str()
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(ToString::to_string)
        .or_else(|| field.as_u64().map(|n| n.to_string()))
}

/// The snapshot of a backend nothing here runs: nothing to show, nothing to attach to.
fn empty_peek() -> Peek {
    Peek {
        running: false,
        state: RunLifecycle::Finished,
        output: String::new(),
        attach: String::new(),
        interactive: false,
    }
}

/// Capabilities belong to the concrete runner stored on the session, not to the mutable agent
/// definition. Usually that is the stored backend's runner; a simulated conversation records the
/// human runner instead and must remain answerable whatever engine's seat the person occupies.
fn session_capabilities(record: &SessionRecord) -> BackendCapabilities {
    runner_of(record).map_or_else(
        || capabilities(&record.backend),
        |runner| progress::runner_capabilities(runner.as_ref()),
    )
}

/// The names a backend login can sit under in a run's environment: the variable the `claude` CLI
/// reads, and the secret's own name when it is a different one.
fn login_names(name: &str) -> Vec<String> {
    let mut names = vec![llm::ondemand::CLAUDE_LOGIN_ENV.to_string()];
    if !name.trim().is_empty() && name != llm::ondemand::CLAUDE_LOGIN_ENV {
        names.push(name.to_string());
    }
    names
}

/// Resolve an agent's attached-secret allowlist into `(env-var, value)` pairs for a run. Only the
/// listed secrets are decrypted — nothing is inherited from a scope for merely existing. A global
/// attachment resolves ahead of a project-scoped one, so a project secret overrides a global of
/// the same name (matching [`adi_secrets::Secrets::resolve`]'s precedence). Best-effort: a secret
/// that is missing or fails to decrypt is skipped rather than aborting the run. An empty allowlist
/// short-circuits, so a secrets-free agent never touches the master key.
fn attached_secret_env(config: &Config, attachments: &[SecretAttachment]) -> Vec<(String, String)> {
    if attachments.is_empty() {
        return Vec::new();
    }
    let secrets = adi_secrets::Secrets::with_config(config.clone());
    // Whichever of these is a due callback-relay OAuth secret (ADI-MONO-248) refreshes here,
    // before the reveal loop below reads it — so the env a run launches with is never a token
    // already dead at the moment of injection. Best-effort, like the reveal loop itself; a long
    // run can still outlive the token it started with. A plain secret or an oauth-router one is
    // untouched.
    adi_oauth::token::refresh_relay_secrets_sync(
        &secrets,
        attachments
            .iter()
            .map(|a| (a.project.clone(), a.name.clone())),
    );
    // Stable sort by scope: globals (`false`) before project-scoped (`true`), so the latter win
    // on a name collision when inserted into the map below.
    let mut ordered: Vec<&SecretAttachment> = attachments.iter().collect();
    ordered.sort_by_key(|a| a.project.is_some());
    let mut env: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    for att in ordered {
        if let Ok(Some(value)) = secrets.reveal(att.project.as_deref(), &att.name) {
            env.insert(att.name.clone(), value);
        }
    }
    env.into_iter().collect()
}

struct PreparedLaunch {
    agent: StoredAgent,
    chain: Option<llm::PinnedChain>,
    runner: Box<dyn Runner>,
    spawn_refusal: Option<String>,
}

struct AsyncLaunchJob {
    agent: StoredAgent,
    chain: Option<llm::PinnedChain>,
    runner: Box<dyn Runner>,
    cwd: PathBuf,
    run_id: String,
    message: String,
    images: Vec<store::Attachment>,
    pre_run: Vec<String>,
    markers: Vec<Marker>,
    lease: Option<lease::LeaseRef>,
    caller: Option<awaits::Caller>,
}

/// Brief identity and live activity of a conversation watched by an [`awaits::Await`].
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct AwaitTargetInfo {
    /// Display title for the target conversation: custom title, else agent title, else the
    /// opening message trimmed to one line.
    pub title: Option<String>,
    /// Short description of what the target run is currently doing (or last did): its live
    /// `session.status` phrase when set, else its current/latest tool or step, or a lifecycle
    /// label (`Starting`, `Waiting for answer`, `Finished`, `Failed`, `Idle`).
    pub last_action: Option<String>,
}

fn compact_title_from_message(message: &str) -> Option<String> {
    const MAX_CHARS: usize = 120;
    let body = marker::split(message).1;
    let first_line = body.lines().map(str::trim).find(|line| !line.is_empty())?;
    let collapsed = first_line.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.is_empty() {
        return None;
    }
    if collapsed.chars().count() <= MAX_CHARS {
        return Some(collapsed);
    }
    let head: String = collapsed.chars().take(MAX_CHARS).collect();
    Some(format!("{}…", head.trim_end()))
}

fn short_tool_name(name: &str) -> String {
    let trimmed = name.trim();
    if trimmed.contains(char::is_whitespace) {
        return trimmed.to_string();
    }
    trimmed
        .split("__")
        .flat_map(|seg| seg.split(['.', ':', '/']))
        .filter(|seg| !seg.is_empty())
        .last()
        .unwrap_or(trimmed)
        .to_string()
}

fn last_action_from_steps(steps: &[progress::Step], running: bool) -> Option<String> {
    let mut live_status: Option<String> = None;
    for step in steps {
        match step {
            progress::Step::Message { .. } => live_status = None,
            progress::Step::Event {
                event_type, name, ..
            } if event_type == "session.status" => {
                let trimmed = name.trim();
                live_status = (!trimmed.is_empty()).then(|| trimmed.to_string());
            }
            _ => {}
        }
    }
    if let Some(status) = live_status {
        return Some(status);
    }

    if running
        && let Some(progress::Step::Tool { name, .. }) = steps.iter().rev().find(|s| {
            matches!(
                s,
                progress::Step::Tool {
                    status: progress::ToolStatus::Running,
                    ..
                }
            )
        })
    {
        let label = short_tool_name(name);
        if !label.is_empty() {
            return Some(label);
        }
    }

    for step in steps.iter().rev() {
        match step {
            progress::Step::Tool { name, .. } => {
                let label = short_tool_name(name);
                if !label.is_empty() {
                    return Some(label);
                }
            }
            progress::Step::Thinking { .. } => return Some("Thinking".to_string()),
            progress::Step::Event {
                event_type, name, ..
            } => {
                if matches!(
                    event_type.as_str(),
                    "session.status" | "message.reaction" | "agent.stopped" | "agent.updated"
                ) {
                    continue;
                }
                let trimmed = name.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
                if !event_type.is_empty() {
                    return Some(event_type.clone());
                }
            }
            progress::Step::Message { .. } => {
                return Some(if running { "Responding" } else { "Replied" }.to_string());
            }
            progress::Step::Unknown => {}
        }
    }
    None
}

#[cfg(test)]
mod tests;
