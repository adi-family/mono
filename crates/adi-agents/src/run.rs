//! The vocabulary a run is described in, and the few things askable without one.
//!
//! This used to be the dispatch layer: fourteen `match`es over [`Backend`], one per verb, each a
//! separate place that had to learn every engine. All of it is gone. [`crate::Agents`] goes through
//! the session store and one runner lookup ([`crate::runner::runner_for`]), so what remains here is
//! the shared vocabulary — [`Launch`], [`Sent`], [`Peek`], [`RunInfo`] — plus the handful of
//! questions that are answered *without* a stored session, and so have nowhere else to live.

use std::path::{Path, PathBuf};

use crate::StoredAgentManifest;
use crate::backend::Backend;
use crate::backends::pty;
use crate::error::{Error, Result};
use crate::runner::{RunSpec, Session, runner_for};
use crate::store::RunOutcome;

pub use crate::store::Turn;
pub use pty::{running_sessions, session_name};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Launch {
    Pty {
        command: String,
        session: String,
    },
    Process {
        command: String,
        pid: u32,
        log: PathBuf,
        /// This run's id — its own log/PID slot, independent of every other run of the same agent.
        run_id: String,
    },
}

/// What one launch asks for beyond the agent's own definition — see [`Agents::launch`](crate::Agents::launch).
///
/// A struct rather than four more parameters because the short launch verbs already cover the
/// common cases: this is the form a caller reaches for when it wants something specific, and each
/// field reads as the thing it is at the call site. `Default` is the plain launch, so a caller
/// naming one field says only that one.
#[derive(Debug, Clone, Default)]
pub struct LaunchOptions<'a> {
    /// Where *this* run starts, overriding the directory its manifest implies. `None` leaves the
    /// manifest and the agent's project to decide.
    pub working_dir: Option<&'a str>,
    /// Launch past a full concurrency limit — a human's deliberate "run it anyway". Never set by
    /// anything the platform starts on its own.
    pub force: bool,
    /// Images to attach to the opening message, by the ids the attachment store minted.
    pub image_ids: &'a [String],
    /// Commands to really run before the opening message reaches the model, after the agent's own
    /// [`prelude`](crate::AgentManifest::prelude) and in this order.
    ///
    /// For a launcher that already knows the agent's first tool call. Filing a task and launching
    /// the agent to work it means the filer holds the id — so it can hand over
    /// `adi-mono tasks show <id>`'s real output here instead of writing an instruction the agent
    /// spends a whole turn obeying.
    pub pre_run: &'a [String],
    /// Who asked for this run, in the vocabulary of [`crate::launcher`] — `human`, `agent:<name>`,
    /// `automation`. `None` records nothing, which is what a caller that cannot tell should say:
    /// a listing reads the absence as "unknown", never as a person.
    pub launched_by: Option<&'a str>,
    /// Settings this run replaces in the agent's definition — a different model, a looser permission
    /// mode — for this launch and every later turn of the conversation it opens. See
    /// [`overrides`](crate::overrides), which is also where the "leave it alone" / "unset it"
    /// distinction lives.
    pub overrides: Option<&'a crate::RunOverrides>,
    /// Extra system-prompt instructions spliced in behind the agent's own, for this launch and
    /// every later turn of the conversation it opens — the standing per-node addition a fleet node
    /// carries in this machine's `fleet.toml` when *it* is the one opening the conversation
    /// Read once, here, and never again: a later edit to that node's
    /// instructions must not reach back into a conversation already running under the old ones.
    /// `None` is the ordinary launch — every one not driven by another node over the mesh.
    pub owner_instructions: Option<&'a str>,
    /// What the platform stamps on the opening message — in practice
    /// [`Marker::From`](crate::Marker::From), when this machine has more than one voice and the
    /// conversation has to say which one opened it.
    ///
    /// Recorded on the opening turn and rendered into the text the engine reads; see
    /// [`crate::marker`] for why those are two different things. Empty is every launch nobody
    /// needed to attribute.
    pub markers: &'a [crate::marker::Marker],
    /// Which of the agent's backends this run should begin on. `None` — nearly every launch — starts
    /// on row 1, the agent's own first preference.
    ///
    /// It **rotates** the list rather than cutting it: starting at row 3 runs 3, then 1, then 2. A
    /// run begun on a second choice still has everywhere else to fall. See
    /// [`StartAt`](crate::llm::StartAt).
    pub start_at: Option<&'a crate::llm::StartAt>,
    /// Pin this run to one backend with nothing behind it, by id — the explicit opposite of
    /// [`start_at`](Self::start_at). For asking a specific model a specific question, and for the
    /// prober, which is testing one backend and must not be silently answered by another.
    pub only: Option<&'a str>,
    /// Whose lease this session's turns look for, and which names.
    /// `None` is every launch today: an automation, a local caller, or a mesh peer with no
    /// user scope.
    ///
    /// **No HTTP handler ever fills this from the request body.** It is computed once, by
    /// `run_agent`, from the caller's `FleetSender` and the fleet registry alone
    /// (`adi_mesh`'s `user_scope`) — never from anything the peer sent, because a lease names
    /// whose credential a run may spend and a body field a peer controls is exactly the thing
    /// that must not decide that (§5 Q6's forgery, one layer down).
    pub lease: Option<crate::LeaseRef>,
    /// The parent conversation that asked for this launch, when launched from inside another
    /// agent's turn (`$ADI_AGENT` / `$ADI_RUN_ID`, or a resolved lease capability). When present,
    /// `launch_run` records an `agent.started` platform event onto that parent conversation.
    pub caller: Option<crate::awaits::Caller>,
}

/// What became of a message said into a conversation. One turn runs at a time, so a message sent
/// while the agent is still answering is not refused — it takes its place in the queue, and is
/// asked either by the turn in flight (an engine whose loop ADI drives can take it between rounds)
/// or by the turn that starts when the current answer lands.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Sent {
    /// It started a turn of its own, right away.
    Started(Launch),
    /// It is waiting: `place` is its 1-based position in the queue.
    Queued { place: usize },
}

/// How much of a detached run's log the live view tails — the last 64 KiB, enough for the tail of
/// a headless `--print` run without streaming an unbounded file to the browser each poll.
pub(crate) const MAX_LOG_TAIL: u64 = 64 * 1024;

/// The externally visible lifecycle of one run — richer than a plain `running` flag, which only
/// ever answers "is the process behind the *current* turn alive right now". A turn ending is not
/// the same as a run ending: a pending [`Await`](crate::awaits::Await) (a background job is one), a
/// message queued behind the turn that just landed, or a question it stopped to ask a person all
/// mean the conversation is going to speak again on its own, without anybody sending it a fresh
/// message. Reading `running: false` as "done" in any of those cases acts on a report that has not
/// been written yet — see ADI-MONO-101.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunLifecycle {
    /// A turn is in flight.
    Running,
    /// The turn ended, but the conversation is going to move again on its own.
    Waiting,
    /// The turn ended and nothing here will move it again without a fresh message.
    Finished,
}

/// A read-only snapshot of one run for the live view: the visible output (a pty screen capture, or the
/// tail of a detached run's log — which persists after the run ends), whether it is still live, a
/// human attach/tail hint, and whether the backend is interactive (only an interactive one can be
/// typed into).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Peek {
    pub running: bool,
    /// The richer lifecycle `running` alone cannot express — see [`RunLifecycle`].
    pub state: RunLifecycle,
    pub output: String,
    pub attach: String,
    pub interactive: bool,
}

/// One entry in a headless agent's run history. The agent definition is only a template: each Run
/// spawns an independent run from those settings (a fresh dialog, never continuing a prior one),
/// keeps its own log, and several may be live at once. Newest-first ordering is the caller's job.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunInfo {
    pub run_id: String,
    /// What this run can do, derived from the backend stored on its session rather than from the
    /// agent's current definition. An agent may be repointed after a run starts; its old sessions
    /// keep the capabilities of the engines that actually opened them.
    pub capabilities: crate::BackendCapabilities,
    /// Unix milliseconds the run started (encoded in, and recovered from, the run id).
    pub started_at: u64,
    /// Unix milliseconds the run last *said* something — the moment on the last turn of its
    /// transcript. Not the newest change to its files: a run spooling into its log, or a reader
    /// committing an answer that finished hours ago, is not the conversation speaking, and a listing
    /// sorted by this must not reshuffle for either. A run that is still being started keeps moving
    /// it until its engine is up. Never earlier than `started_at`, so a run with no transcript to
    /// read still sorts by when it began.
    pub last_activity: u64,
    /// The task the run was launched with.
    pub message: String,
    /// A reader's own name for this conversation, replacing the title derived from `message` in
    /// any listing. `None` for the overwhelming majority.
    pub title: Option<String>,
    /// The agent's own name for this conversation (`adi-mono sessions self rename` or auto-title),
    /// kept independent of any user-set [`title`](Self::title).
    pub agent_title: Option<String>,
    pub running: bool,
    /// The richer lifecycle `running` alone cannot express — see [`RunLifecycle`]. Set by the
    /// listing that builds this row ([`crate::Agents::runs`]), which is the one place that has
    /// every run of the agent's pending awaits, queue and questions in hand at once.
    pub state: RunLifecycle,
    /// Whether a reader has hidden this session from the chat rail. Purely a listing preference,
    /// kept in the run's metadata so it survives a reload: a hidden run still runs, still keeps its
    /// log and transcript, and is still returned here — it is up to the *view* to leave it out.
    pub hidden: bool,
    /// Whether a reader has starred this conversation — kept deliberately, out of a rail that is
    /// otherwise ordered by recency alone. The mark also exempts it from the per-agent session cap,
    /// so unlike `hidden` this is not purely a view's business.
    pub starred: bool,
    /// Who asked for this run — `human`, `agent:<name>`, `automation`, or empty for a session
    /// opened before anybody wrote it down. See [`crate::launcher`].
    pub launched_by: String,
    /// How this run differs from its agent's definition, on one line — `model=opus`. Empty for the
    /// overwhelming majority, which run the agent as defined.
    ///
    /// A sentence rather than the map itself, because a listing is *read*: what a reader wants from
    /// forty rows is which one was run on something else, and anything that wants the values has the
    /// session to ask. See [`crate::overrides`].
    pub overrides: String,
    /// What became of it, once it has stopped. `None` while it runs, and for runs that ended
    /// before the store began keeping this.
    pub outcome: Option<RunOutcome>,
}

impl RunInfo {
    /// The display title for this run: the user's custom [`title`](Self::title) first, then the
    /// agent's own [`agent_title`](Self::agent_title), or `None` when neither is set.
    #[must_use]
    pub fn effective_title(&self) -> Option<&str> {
        self.title
            .as_deref()
            .map(str::trim)
            .filter(|t| !t.is_empty())
            .or_else(|| {
                self.agent_title
                    .as_deref()
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
            })
    }
}

/// Whether this agent could run at all: something here runs its backend, and that runner accepts
/// its arguments.
///
/// Asked of the runner rather than matched per backend, and answered with **no side effects** — the
/// spec it checks against carries only the stored arguments, since nothing else bears on "would the
/// Run button work". A real launch builds the full spec (cwd, `.bin`, `PATH`, environment), which
/// writes to disk and has no business happening on a page render.
#[must_use]
pub fn is_runnable(manifest: &StoredAgentManifest) -> bool {
    let Some(runner) = runner_for(manifest.runtime()) else {
        return false;
    };
    // An agent that lists LLM backends is configured by the one it starts on: the model, the login
    // and the provider are laid onto the manifest at launch, before the same runner is asked this
    // same question with the arguments a run will really carry. Asking the engine about the
    // *definition's* arguments would answer about a configuration no run uses — and answer wrongly,
    // since those keys moved off the agent in v2. A runner that exists is the whole of what can be
    // known here; a chain that resolves to nothing is still refused, at the launch that has it.
    if !manifest.backends.is_empty() {
        return true;
    }
    runner
        .check(&RunSpec {
            credential: None,
            cwd: PathBuf::new(),
            path: String::new(),
            env: Vec::new(),
            inherited_strip: Vec::new(),
            arguments: manifest.arguments_value(),
            tools: Vec::new(),
            tool_help: None,
            system_prompt: None,
            workspace_note: None,
            knowledge_note: None,
            spawn_note: None,
            marker_note: None,
            mcp_servers: Vec::new(),
            code: crate::CodeTools::default(),
            cli: None,
            image_paths: Vec::new(),
        })
        .is_ok()
}

/// A live pane, addressed by the agent that owns it and nothing else.
///
/// The terminal half of a runner ([`crate::runner::Terminal`]) is reached through a
/// [`Session`], but a pane is keyed by *name* — one per agent, shared with everything else that
/// lists `adi-agent-*` — so the three free functions below can drive it without a stored session to
/// hand over. Nothing is kept: the name is derived from the agent, so there is no state worth
/// writing down and `set_state` says so by discarding it.
#[derive(Debug)]
struct Pane {
    agent: String,
    /// Unused — a terminal writes no log. It is here because [`Session::log_path`] hands out a
    /// borrow, which has to point at something.
    log: PathBuf,
}

impl Session for Pane {
    // A pane has no session id: it is one per agent, and the store never files it.
    #[allow(clippy::unnecessary_literal_bound)]
    fn id(&self) -> &str {
        ""
    }
    fn agent(&self) -> &str {
        &self.agent
    }
    fn has_started(&self) -> bool {
        false
    }
    fn state(&self) -> Option<serde_json::Value> {
        None
    }
    fn set_state(&self, _value: serde_json::Value) -> Result<()> {
        Ok(())
    }
    fn log_path(&self) -> &Path {
        &self.log
    }
}

/// Do something with the pane of `agent_name`, through whichever runner drives terminals.
///
/// The engine is irrelevant here: `pty:claude` and `pty:codex` differ only in the command they open
/// a pane *with*, and typing into one or reading its screen is the same act either way. So this asks
/// one terminal runner and lets [`crate::runner::Runner::as_terminal`] answer for all of them.
fn with_pane<T>(
    agent_name: &str,
    f: impl FnOnce(&dyn crate::runner::Terminal, &Pane) -> T,
) -> Option<T> {
    let runner = runner_for(&Backend::PtyClaude)?;
    let terminal = runner.as_terminal()?;
    let pane = Pane {
        agent: agent_name.to_string(),
        log: PathBuf::new(),
    };
    Some(f(terminal, &pane))
}

/// Type into an agent's live pane.
///
/// # Errors
/// Returns [`Error::NotRunning`] when there is no pane to type into, plus validation and pty errors.
pub fn send_keys(agent_name: &str, text: &str, key: &str) -> Result<()> {
    with_pane(agent_name, |terminal, pane| {
        terminal.send_keys(pane, text, key)
    })
    .unwrap_or_else(|| Err(Error::NotRunning(agent_name.to_string())))
}

/// An agent's visible screen, or `None` when there is nothing to capture.
#[must_use]
pub fn capture_pane(agent_name: &str) -> Option<String> {
    with_pane(agent_name, |terminal, pane| terminal.capture(pane)).flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest(backend: &str) -> StoredAgentManifest {
        StoredAgentManifest {
            backend: Some(Backend::from(backend)),
            ..StoredAgentManifest::default()
        }
    }

    #[test]
    fn only_implemented_backends_are_runnable() {
        assert!(is_runnable(&manifest("pty:claude")));
        assert!(is_runnable(&manifest("pty:codex")));
        assert!(is_runnable(&manifest("pty:antigravity")));
        assert!(is_runnable(&manifest("process:claude")));
        assert!(is_runnable(&manifest("process:codex")));
        assert!(is_runnable(&manifest("process:antigravity")));
        assert!(is_runnable(&manifest("harness:claude-sdk")));
        for backend in [
            "pty:unknown",
            "process:unknown",
            "harness:adi",
            "harness:unknown",
            "wasm:loop-script",
            "",
        ] {
            assert!(
                !is_runnable(&manifest(backend)),
                "{backend} must not be runnable yet"
            );
        }
    }

    /// An agent that starts on an LLM backend is configured by that backend, not by its own file:
    /// the model, the provider and the login are laid on at launch, and the definition sitting in
    /// the store carries none of them. So the question the UI asks about it is only whether a
    /// runner exists — `harness:adi`, unrunnable when an agent declares it bare, is runnable the
    /// moment a chain is there to fill it in. `Agents::run` applies the row before it checks, and
    /// this flag has to agree with it or the panel calls a working agent broken.
    #[test]
    fn an_agent_with_a_chain_is_runnable_on_a_runtime_its_own_arguments_could_not_fill() {
        let bare = manifest("harness:adi");
        assert!(!is_runnable(&bare), "harness:adi alone says too little");

        let chained = StoredAgentManifest {
            backends: vec![crate::llm::AgentBackendEntry::new("anthropic")],
            ..bare
        };
        assert!(is_runnable(&chained), "its backend says the rest");
    }

    /// The same refusal [`is_runnable`] reports to the UI, asked of the verb a launch actually
    /// calls. `Agents::run` checks the spec before it appends a turn or spawns anything, so a
    /// backend that cannot run is rejected with nothing written — the two must not drift apart.
    #[test]
    fn an_unconfigured_engine_is_rejected_before_launch() {
        let manifest = manifest("harness:adi");
        let runner = runner_for(manifest.runtime()).expect("harness:adi has a runner");
        assert!(matches!(
            runner.check(&RunSpec {
                credential: None,
                cwd: PathBuf::new(),
                path: String::new(),
                env: Vec::new(),
                inherited_strip: Vec::new(),
                arguments: manifest.arguments_value(),
                tools: Vec::new(),
                tool_help: None,
                system_prompt: None,
                workspace_note: None,
                knowledge_note: None,
                spawn_note: None,
                marker_note: None,
                mcp_servers: Vec::new(),
                code: crate::CodeTools::default(),
                cli: None,
            image_paths: Vec::new(),
            }),
            Err(Error::NotRunnable(backend)) if backend == "harness:adi"
        ));
    }
}
